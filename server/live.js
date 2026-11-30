// Live cards: timer, stopwatch, countdown, clock.
// State is stored as absolute epoch ms, so every client ticks locally and the core never
// pushes per-second updates. The core alone owns deadlines: it marks a card done, logs it
// and sends an `alert` event, so a finish is recorded even when no screen is open.
//
//   timer     { state: running|paused|done, duration_ms, ends_at, remaining_ms, done_at, acked }
//   stopwatch { state: running|paused, started_at, elapsed_ms, laps: [ms] }
//   countdown { state: running|done, target, created_at, caption, done_at, acked }
//   clock     { zones: [{ label, tz }] }       tz '' = the viewer's own zone
//   todo      { items: [{ id, text, done }] }
//   note      { text }
//   counter   { count, goal (0 = none), unit, daily, day, history: [{ day, count }] }   daily: resets at local midnight
//
// Editable cards (todo, note, counter) change only through small actions (add, check, increment...),
// never by replacing the whole card, so the user and the brain can edit at the same time.
import { randomUUID } from 'node:crypto';

export const LIVE_KINDS = ['timer', 'stopwatch', 'countdown', 'clock', 'todo', 'note', 'counter'];
export const RING_MS = 60_000;              // clients ring this long after a finish unless dismissed
const MAX_TIMER_MS = 7 * 86_400_000;
const MAX_AHEAD_MS = 10 * 365 * 86_400_000;
const MAX_LAPS = 10, MAX_ITEMS = 50, ITEM_LEN = 200, NOTE_LEN = 4000, MAX_COUNT = 1e9, HISTORY = 7;
export const ACTIONS = {
  timer: ['pause', 'resume', 'reset', 'add', 'restart', 'dismiss'], stopwatch: ['pause', 'resume', 'reset', 'lap'], countdown: ['dismiss'], clock: [],
  todo: ['add', 'check', 'uncheck', 'toggle', 'edit', 'remove', 'clear_done'], note: ['set', 'append', 'clear'], counter: ['increment', 'decrement', 'set', 'reset', 'goal'],
};

const bad = (msg, code = 400) => Object.assign(new Error(msg), { code });
const str = (v, n) => String(v ?? '').slice(0, n);
const line = (v) => String(v ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, ITEM_LEN);
const itemId = () => randomUUID().slice(0, 8);
const num = (v, lo, hi) => { const n = Number(v); if (!Number.isFinite(n)) throw bad('value must be a number'); return Math.min(hi, Math.max(lo, Math.round(n))); };
// The core's local calendar day, for daily counters.
export const localDay = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const items = (list) => (Array.isArray(list) ? list : []).map((t) => (typeof t === 'string' ? { text: t } : t)).map((t) => ({ id: itemId(), text: line(t?.text), done: t?.done === true })).filter((t) => t.text).slice(0, MAX_ITEMS);

// An item by id, 1-based position, exact text, or a unique partial text match.
export function findItem(card, ref) {
  const r = String(ref ?? '').trim(); if (!r) throw bad('item required');
  const list = card.items;
  if (/^\d+$/.test(r) && list[Number(r) - 1] && !list.some((i) => i.id === r)) return list[Number(r) - 1];
  const low = r.toLowerCase();
  const hit = list.find((i) => i.id === r) || list.find((i) => i.text.toLowerCase() === low);
  if (hit) return hit;
  const part = list.filter((i) => i.text.toLowerCase().includes(low));
  if (part.length === 1) return part[0];
  throw bad(part.length ? `"${r}" matches ${part.length} items; be more specific` : `no item "${r}"`, 404);
}

// 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM[:SS]' in the core's local time, or epoch ms.
export function parseWhen(v) {
  if (typeof v === 'number') return v > 1e12 ? v : NaN;
  const s = String(v ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(s)) return NaN;
  return Date.parse(s.length === 10 ? `${s}T00:00` : s); // no zone suffix = local time
}

export function validZone(tz) {
  if (!tz) return true;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}

// Model input -> canonical live card fields (merged into `out`, which already has id/kind/title).
export function sanitizeLive(c, out, now = Date.now()) {
  switch (c.kind) {
    case 'timer': {
      const ms = Math.round(Number(c.seconds) * 1000);
      if (!(ms >= 1000 && ms <= MAX_TIMER_MS)) throw bad('timer needs seconds between 1 and 604800');
      return Object.assign(out, { state: 'running', duration_ms: ms, ends_at: now + ms, remaining_ms: ms, done_at: 0, acked: false });
    }
    case 'stopwatch':
      return Object.assign(out, { state: 'running', started_at: now, elapsed_ms: 0, laps: [] });
    case 'countdown': {
      const target = c.at != null && c.at !== '' ? parseWhen(c.at) : now + Math.round(Number(c.seconds) * 1000);
      if (!Number.isFinite(target)) throw bad('countdown needs at: "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" (local time)');
      if (target <= now) throw bad('countdown target must be in the future');
      if (target - now > MAX_AHEAD_MS) throw bad('countdown target must be within 10 years');
      return Object.assign(out, { state: 'running', target, created_at: now, caption: str(c.caption, 120), done_at: 0, acked: false });
    }
    case 'todo':
      return Object.assign(out, { items: items(c.tasks ?? c.items) });
    case 'note':
      return Object.assign(out, { text: str(c.text ?? c.body, NOTE_LEN) });
    case 'counter': {
      const goal = c.goal == null || c.goal === '' ? 0 : num(c.goal, 0, MAX_COUNT);
      return Object.assign(out, { count: c.count == null || c.count === '' ? 0 : num(c.count, -MAX_COUNT, MAX_COUNT), goal, unit: str(c.unit, 16), daily: c.daily === true, day: localDay(now), history: [] });
    }
    case 'clock': {
      const zones = (Array.isArray(c.zones) ? c.zones : []).slice(0, 4).map((z) => ({ label: str(z?.label, 24), tz: str(z?.tz, 64) }));
      for (const z of zones) if (!validZone(z.tz)) throw bad(`unknown time zone "${z.tz}" (use an IANA name like "Europe/London")`);
      return Object.assign(out, { zones: zones.length ? zones : [{ label: '', tz: '' }] });
    }
  }
  return out;
}

// A user tap or a brain tool call. Pure: returns a new card or throws.
export function applyAction(card, action, now = Date.now(), opts = {}) {
  const { seconds } = opts;
  if (!LIVE_KINDS.includes(card?.kind)) throw bad('not a live card');
  if (!ACTIONS[card.kind].includes(action)) throw bad(`${card.kind} actions: ${ACTIONS[card.kind].join(', ') || 'none'}`);
  const c = structuredClone(card);
  if (card.kind === 'timer') {
    const left = c.state === 'running' ? Math.max(0, c.ends_at - now) : c.remaining_ms;
    switch (action) {
      case 'pause': if (c.state === 'running') Object.assign(c, { state: 'paused', remaining_ms: left }); break;
      case 'resume': if (c.state === 'paused') Object.assign(c, { state: 'running', ends_at: now + c.remaining_ms }); break;
      case 'reset': Object.assign(c, { state: 'paused', remaining_ms: c.duration_ms, done_at: 0, acked: false }); break;
      case 'restart': Object.assign(c, { state: 'running', ends_at: now + c.duration_ms, remaining_ms: c.duration_ms, done_at: 0, acked: false }); break;
      case 'add': {
        const add = Math.round((Number(seconds) || 60) * 1000);
        if (!(add >= 1000 && add <= MAX_TIMER_MS)) throw bad('seconds must be between 1 and 604800');
        if (c.state === 'done') Object.assign(c, { state: 'running', duration_ms: add, ends_at: now + add, remaining_ms: add, done_at: 0, acked: false });
        else {
          const next = Math.min(MAX_TIMER_MS, left + add);
          c.duration_ms = Math.min(MAX_TIMER_MS, Math.max(c.duration_ms, next));
          if (c.state === 'running') c.ends_at = now + next; else c.remaining_ms = next;
        }
        break;
      }
      case 'dismiss': c.acked = true; break;
    }
  } else if (card.kind === 'stopwatch') {
    const total = c.elapsed_ms + (c.state === 'running' ? now - c.started_at : 0);
    switch (action) {
      case 'pause': if (c.state === 'running') Object.assign(c, { state: 'paused', elapsed_ms: total, started_at: 0 }); break;
      case 'resume': if (c.state === 'paused') Object.assign(c, { state: 'running', started_at: now }); break;
      case 'reset': Object.assign(c, { state: 'paused', elapsed_ms: 0, started_at: 0, laps: [] }); break;
      case 'lap': c.laps = [total, ...c.laps].slice(0, MAX_LAPS); break;
    }
  } else if (card.kind === 'countdown') {
    c.acked = true; // dismiss
  } else if (card.kind === 'todo') {
    const { text, item } = opts;
    switch (action) {
      case 'add': {
        const add = String(text ?? '').split(/\r?\n/).map(line).filter(Boolean); // several lines = several items
        if (!add.length) throw bad('text required');
        if (c.items.length + add.length > MAX_ITEMS) throw bad(`a list holds at most ${MAX_ITEMS} items`);
        c.items.push(...add.map((t) => ({ id: itemId(), text: t, done: false })));
        break;
      }
      case 'check': case 'uncheck': case 'toggle': { const it = findItem(c, item); it.done = action === 'toggle' ? !it.done : action === 'check'; break; }
      case 'edit': { const t = line(text); if (!t) throw bad('text required'); findItem(c, item).text = t; break; }
      case 'remove': { const it = findItem(c, item); c.items = c.items.filter((x) => x.id !== it.id); break; }
      case 'clear_done': c.items = c.items.filter((x) => !x.done); break;
    }
  } else if (card.kind === 'note') {
    const t = String(opts.text ?? '');
    if (action === 'set') c.text = t.slice(0, NOTE_LEN);
    else if (action === 'append') { if (!t.trim()) throw bad('text required'); c.text = (c.text ? `${c.text}\n${t}` : t).slice(0, NOTE_LEN); }
    else c.text = '';
  } else if (card.kind === 'counter') {
    const by = opts.value == null || opts.value === '' ? 1 : num(opts.value, 1, MAX_COUNT);
    switch (action) {
      case 'increment': c.count = Math.min(MAX_COUNT, c.count + by); break;
      case 'decrement': c.count = Math.max(-MAX_COUNT, c.count - by); break;
      case 'set': c.count = num(opts.value, -MAX_COUNT, MAX_COUNT); break;
      case 'reset': c.count = 0; break;
      case 'goal': c.goal = opts.value == null || opts.value === '' ? 0 : num(opts.value, 0, MAX_COUNT); break;
    }
  }
  return c;
}

// A daily counter on a new day: yesterday's count goes into the history, today starts at 0.
export function rollover(card, now = Date.now()) {
  if (card.kind !== 'counter' || !card.daily) return null;
  const today = localDay(now);
  if (card.day === today) return null;
  return { ...card, count: 0, day: today, history: [{ day: card.day, count: card.count }, ...(card.history || [])].slice(0, HISTORY) };
}

// Returns the finished card if this card's deadline has passed, else null.
export function checkDue(card, now = Date.now()) {
  if (card.kind === 'timer' && card.state === 'running' && card.ends_at <= now) return { ...card, state: 'done', remaining_ms: 0, done_at: card.ends_at, acked: false };
  if (card.kind === 'countdown' && card.state === 'running' && card.target <= now) return { ...card, state: 'done', done_at: card.target, acked: false };
  return null;
}

const fmt = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}h ` : ''}${h || m ? `${m}m ` : ''}${s % 60}s`;
};

// One line for the model: compact, no untrusted text beyond the brain's own title.
export function describeLive(c, now = Date.now()) {
  switch (c.kind) {
    case 'timer': return c.state === 'running' ? `running, ${fmt(c.ends_at - now)} left of ${fmt(c.duration_ms)}` : c.state === 'paused' ? `paused, ${fmt(c.remaining_ms)} left` : 'done';
    case 'stopwatch': return `${c.state}, ${fmt(c.elapsed_ms + (c.state === 'running' ? now - c.started_at : 0))} elapsed${c.laps.length ? `, ${c.laps.length} lap(s)` : ''}`;
    case 'countdown': return c.state === 'done' ? `done (target ${new Date(c.target).toString().slice(0, 21)})` : `target ${new Date(c.target).toString().slice(0, 21)} local, ${fmt(c.target - now)} to go`;
    case 'clock': return c.zones.map((z) => z.tz || 'viewer local').join(', ');
    case 'todo': return `${c.items.filter((i) => i.done).length}/${c.items.length} done${c.items.length ? ': ' : ''}${c.items.map((i, n) => `${n + 1}.[${i.done ? 'x' : ' '}] ${i.text}`).join('; ')}`;
    case 'note': return c.text ? `${c.text.length} chars: ${c.text.slice(0, 300)}${c.text.length > 300 ? '...' : ''}` : 'empty';
    case 'counter': return `${c.count}${c.goal ? `/${c.goal}` : ''}${c.unit ? ` ${c.unit}` : ''}${c.daily ? ', resets daily' : ''}`;
  }
  return '';
}

export function createLive({ state, emit, intervalMs = 1000 }) {
  const label = (c) => c.title || c.kind;
  function sweep(now = Date.now()) {
    for (const card of Object.values(state.cards)) {
      const next = rollover(card, now); if (next) emit({ type: 'card', card: next });
      const done = checkDue(card, now); if (!done) continue;
      const late = now - done.done_at > RING_MS; // e.g. it ended while the core was off: log it, don't ring
      emit({ type: 'card', card: done });
      const text = card.kind === 'timer' ? `${label(card)}: time's up` : `${label(card)}: countdown reached`;
      emit({ type: 'activity', id: randomUUID(), text: `${card.kind.toUpperCase()} DONE: ${label(card)}${late ? ` (ended ${fmt(now - done.done_at)} ago)` : ''}`, status: 'done' });
      if (!late) emit({ type: 'alert', id: card.id, text });
    }
  }
  return {
    start() { sweep(); const t = setInterval(sweep, intervalMs); t.unref?.(); return () => clearInterval(t); },
    sweep,
    act(id, action, opts) {
      const card = state.cards[id]; if (!card) throw bad('no such card', 404);
      const next = applyAction(card, String(action), Date.now(), opts);
      emit({ type: 'card', card: next });
      return next;
    },
  };
}
