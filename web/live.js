// Live cards: timer, stopwatch, countdown, clock. The core stores absolute times; this
// file only draws them and ticks locally. Buttons call /api/cards/:id/action; the core
// decides the new state and every screen follows from the event stream.

export const LIVE_KINDS = new Set(['timer', 'stopwatch', 'countdown', 'clock', 'todo', 'note', 'counter']);
export const RING_MS = 60_000; // matches server/live.js

const SVG = 'http://www.w3.org/2000/svg';
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (tag, attrs) => { const e = document.createElementNS(SVG, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
const pad = (n) => String(n).padStart(2, '0');

// Duration as H:MM:SS / MM:SS. `up` rounds down (stopwatch), otherwise up (a timer shows 0:00 only at the end).
export function fmtDur(ms, { up = false, tenths = false } = {}) {
  ms = Math.max(0, ms);
  const total = up ? Math.floor(ms / 1000) : Math.ceil(ms / 1000);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const base = h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  return tenths && !h ? `${base}.${Math.floor((ms % 1000) / 100)}` : base;
}
const ago = (ms) => { const m = Math.floor(ms / 60000); return m < 1 ? 'JUST NOW' : m < 60 ? `${m}M AGO` : `${Math.floor(m / 60)}H AGO`; };

export const isRinging = (c, now) => (c.kind === 'timer' || c.kind === 'countdown') && c.state === 'done' && !c.acked && now - c.done_at < RING_MS;

// The dial: 60 ticks (every 5th longer) and a thin inner progress arc.
function dial() {
  const root = svg('svg', { viewBox: '0 0 120 120', class: 'dial-svg', 'aria-hidden': 'true' });
  const g = svg('g', { transform: 'rotate(-90 60 60)' });
  const ticks = [];
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2, major = i % 5 === 0, r1 = 57, r2 = major ? 49 : 52;
    const t = svg('line', { x1: 60 + r1 * Math.cos(a), y1: 60 + r1 * Math.sin(a), x2: 60 + r2 * Math.cos(a), y2: 60 + r2 * Math.sin(a), class: major ? 'tk major' : 'tk' });
    ticks.push(t); g.append(t);
  }
  g.append(svg('circle', { cx: 60, cy: 60, r: 44, class: 'arc-track', pathLength: 1 }));
  const arc = svg('circle', { cx: 60, cy: 60, r: 44, class: 'arc', pathLength: 1, 'stroke-dasharray': '1 1' });
  g.append(arc); root.append(g);
  let lit = -1, head = -1;
  return {
    root,
    // frac 0..1 of ticks lit; `at` = index of a bright "head" tick (-1 for none)
    set(frac, arcFrac, at = -1) {
      const n = Math.round(Math.min(1, Math.max(0, frac)) * 60);
      if (n !== lit || at !== head) { ticks.forEach((t, i) => { t.classList.toggle('on', i < n); t.classList.toggle('head', i === at); }); lit = n; head = at; }
      arc.setAttribute('stroke-dashoffset', String(1 - Math.min(1, Math.max(0, arcFrac))));
    },
  };
}

function controls(buttons, act) {
  const row = el('div', 'live-ctl');
  for (const [label, action, extra] of buttons) {
    const b = el('button', 'btn', label); b.type = 'button';
    b.addEventListener('click', (e) => { e.stopPropagation(); b.disabled = true; act(action, extra).finally(() => { b.disabled = false; }); });
    if (label === '\u2212' || label === '+') b.classList.add('big');
    row.append(b);
  }
  return row;
}

// Fills `body` for a live card. Returns { tick(now, node) } or null. `full` = the expanded view.
export function renderLive(card, body, act, full = false) {
  switch (card.kind) {
    case 'timer': return timer(card, body, act);
    case 'stopwatch': return stopwatch(card, body, act);
    case 'countdown': return countdown(card, body, act);
    case 'clock': return clock(card, body);
    case 'todo': return todo(card, body, act);
    case 'note': return note(card, body, act);
    case 'counter': return counter(card, body, act, full);
  }
  return null;
}
const still = (tone) => ({ tick(now, node) { setState(node, tone === 'ok' ? 'done' : 'running', false); } });

// ---- editable cards: the user and the brain both change them, one small action at a time ----
const editing = new Map(); // card id -> todo item id being edited, or 'note' (survives re-renders)
// Focus a field that just entered edit mode: in the expanded view if it is open, else on the board.
function claim(input) {
  queueMicrotask(() => {
    if (!input.isConnected) return;
    const overlay = document.querySelector('#focus:not([hidden])');
    if (overlay && !overlay.contains(input)) return;
    const a = document.activeElement;
    if (a?.dataset.key === input.dataset.key && (!overlay || overlay.contains(a))) return;
    input.focus({ preventScroll: true });
  });
}

function todo(c, body, act) {
  const list = el('ul', 'td-list');
  for (const it of c.items) {
    const row = el('li', `td-row${it.done ? ' done' : ''}`);
    const check = el('button', 'td-check'); check.type = 'button';
    check.setAttribute('aria-pressed', String(it.done)); check.setAttribute('aria-label', `${it.done ? 'Uncheck' : 'Check'} ${it.text}`);
    check.addEventListener('click', () => act('toggle', { item: it.id }));
    let text;
    if (editing.get(c.id) === it.id) {
      text = el('input', 'td-edit'); text.value = it.text; text.maxLength = 200; text.dataset.key = `edit-${it.id}`; text.enterKeyHint = 'done';
      const save = () => { if (editing.get(c.id) !== it.id) return; editing.delete(c.id); const v = text.value.trim(); if (v && v !== it.text) act('edit', { item: it.id, text: v }); else act(null); };
      text.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') { e.stopPropagation(); editing.delete(c.id); act(null); } });
      text.addEventListener('blur', () => setTimeout(() => { if (text.isConnected) save(); }, 0)); // not when a re-render replaced it
      claim(text);
    } else {
      text = el('button', 'td-text', it.text); text.type = 'button'; text.title = 'Tap to edit';
      text.addEventListener('click', () => { editing.set(c.id, it.id); act(null); });
    }
    const del = el('button', 'td-del', '\u00d7'); del.type = 'button'; del.setAttribute('aria-label', `Delete ${it.text}`);
    del.addEventListener('click', () => act('remove', { item: it.id }));
    row.append(check, text, del); list.append(row);
  }
  if (!c.items.length) list.append(el('li', 'td-empty', 'NOTHING HERE YET'));
  const add = el('form', 'td-add'); add.autocomplete = 'off';
  const input = el('input'); input.placeholder = 'Add item'; input.maxLength = 200; input.dataset.key = 'add'; input.enterKeyHint = 'done';
  const plus = el('button', 'btn', '+'); plus.type = 'submit'; plus.setAttribute('aria-label', 'Add item');
  add.append(input, plus);
  const submit = () => { const v = input.value.trim(); if (!v) return; input.value = ''; act('add', { text: v }); };
  add.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); } }); // any keyboard, any browser
  body.append(list, add);
  const done = c.items.filter((i) => i.done).length;
  if (c.items.length) {
    const foot = el('div', 'td-foot'); foot.append(el('span', '', `${done} / ${c.items.length} DONE`));
    if (done) { const clr = el('button', 'td-clear', 'CLEAR DONE'); clr.type = 'button'; clr.addEventListener('click', () => act('clear_done')); foot.append(clr); }
    body.append(foot);
  }
  return still(c.items.length && done === c.items.length ? 'ok' : '');
}

function note(c, body, act) {
  if (editing.get(c.id) === 'note') {
    const ta = el('textarea', 'note-edit'); ta.value = c.text; ta.maxLength = 4000; ta.dataset.key = 'note'; ta.rows = 6;
    const hint = el('p', 'note-hint', 'CHANGED ELSEWHERE \u00b7 SAVE REPLACES IT'); hint.hidden = true;
    const save = el('button', 'btn', 'SAVE'), cancel = el('button', 'btn', 'CANCEL');
    save.type = cancel.type = 'button';
    save.addEventListener('click', () => { const v = ta.value; editing.delete(c.id); noteStart.delete(c.id); act('set', { text: v }); });
    cancel.addEventListener('click', () => { editing.delete(c.id); noteStart.delete(c.id); act(null); });
    const row = el('div', 'live-ctl'); row.append(cancel, save);
    body.append(ta, hint, row);
    claim(ta);
    hint.hidden = !noteStart.has(c.id) || noteStart.get(c.id) === c.text;
    return still('');
  }
  body.append(c.text ? el('div', 'note-text', c.text) : el('div', 'note-text empty', 'EMPTY NOTE'));
  const edit = el('button', 'btn', 'EDIT'); edit.type = 'button';
  edit.addEventListener('click', () => { editing.set(c.id, 'note'); noteStart.set(c.id, c.text); act(null); });
  const row = el('div', 'live-ctl'); row.append(edit); body.append(row);
  return still('');
}
const noteStart = new Map(); // card id -> text when editing began, to warn about edits made elsewhere meanwhile

function counter(c, body, act, full) {
  const big = el('div', 'ct-big'); big.append(el('span', 'ct-num', String(c.count)));
  if (c.goal) big.append(el('span', 'ct-goal', `/ ${c.goal}`));
  if (c.unit) big.append(el('span', 'ct-unit', c.unit));
  body.append(big);
  if (c.goal) {
    const track = el('div', 'bar-track'), fill = el('div', 'cd-fill');
    fill.style.setProperty('--w', `${Math.min(100, Math.max(0, (c.count / c.goal) * 100))}%`);
    track.append(fill); body.append(track);
  }
  if (c.daily) {
    // always 7 slots ending today; days with no record show as empty
    const known = new Map((c.history || []).map((h) => [h.day, h.count]));
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(`${c.day}T12:00`); d.setDate(d.getDate() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      days.push(i ? { day: key, count: known.get(key) ?? 0, none: !known.has(key) } : { day: key, count: c.count, today: true });
    }
    const top = Math.max(1, c.goal || 0, ...days.map((d) => d.count));
    const week = el('div', 'ct-week'); week.setAttribute('aria-label', 'Last 7 days');
    for (const d of days) {
      const col = el('div', `ct-day${d.today ? ' today' : ''}${d.none ? ' none' : ''}${c.goal && d.count >= c.goal ? ' hit' : ''}`);
      const bar = el('div', 'ct-bar'); bar.style.setProperty('--h', `${Math.max(3, (Math.max(0, d.count) / top) * 100)}%`);
      col.title = `${d.day}: ${d.count}`;
      col.append(bar, el('span', '', new Date(`${d.day}T12:00`).toLocaleDateString(undefined, { weekday: 'narrow' })));
      week.append(col);
    }
    body.append(week);
  }
  body.append(controls([['\u2212', 'decrement'], ['+', 'increment']], act));
  if (full) {
    const row = el('form', 'ct-goalset'); row.autocomplete = 'off';
    const g = el('input'); g.type = 'number'; g.min = '0'; g.inputMode = 'numeric'; g.placeholder = 'Goal'; g.value = c.goal || ''; g.dataset.key = 'goal'; g.setAttribute('aria-label', 'Goal');
    const set = el('button', 'btn', 'SET GOAL'); set.type = 'submit';
    const reset = el('button', 'btn', 'RESET'); reset.type = 'button'; reset.addEventListener('click', () => act('reset'));
    row.addEventListener('submit', (e) => { e.preventDefault(); act('goal', { value: g.value === '' ? 0 : Number(g.value) }); });
    row.append(g, set, reset); body.append(row);
  }
  return still(c.goal && c.count >= c.goal ? 'ok' : '');
}

function readout(d) {
  const wrap = el('div', 'dial'), read = el('div', 'dial-read'), val = el('div', 'dial-val'), sub = el('div', 'dial-sub');
  read.append(val, sub); wrap.append(d.root, read);
  let last = '';
  return { wrap, sub, setVal(t) { if (t !== last) { val.textContent = t; val.classList.toggle('long', t.length > 6); last = t; } } };
}

function timer(c, body, act) {
  const d = dial(), r = readout(d);
  body.append(r.wrap);
  const btns = c.state === 'running' ? [['PAUSE', 'pause'], ['+1M', 'add', { seconds: 60 }], ['RESET', 'reset']]
    : c.state === 'paused' ? [[c.remaining_ms === c.duration_ms ? 'START' : 'RESUME', 'resume'], ['+1M', 'add', { seconds: 60 }], ['RESET', 'reset']]
    : [['RESTART', 'restart'], ['+1M', 'add', { seconds: 60 }]];
  body.append(controls(btns, act));
  return {
    tick(now, node) {
      const left = c.state === 'running' ? c.ends_at - now : c.state === 'paused' ? c.remaining_ms : 0;
      const frac = c.duration_ms ? left / c.duration_ms : 0;
      r.setVal(fmtDur(left));
      d.set(frac, frac);
      const ringing = isRinging(c, now);
      r.sub.textContent = c.state === 'running' ? `OF ${fmtDur(c.duration_ms)}` : c.state === 'paused' ? 'PAUSED' : ringing ? 'TIME’S UP' : `DONE · ${ago(now - c.done_at)}`;
      setState(node, c.state, ringing);
    },
  };
}

function stopwatch(c, body, act) {
  const d = dial(), r = readout(d);
  body.append(r.wrap);
  if (c.laps?.length) {
    const laps = el('ol', 'laps');
    c.laps.slice(0, 3).forEach((ms, i) => { const li = el('li'); li.append(el('span', '', `LAP ${c.laps.length - i}`), el('span', '', fmtDur(ms, { up: true, tenths: true }))); laps.append(li); });
    body.append(laps);
  }
  const btns = c.state === 'running' ? [['PAUSE', 'pause'], ['LAP', 'lap']]
    : [[c.elapsed_ms ? 'RESUME' : 'START', 'resume'], ['RESET', 'reset']];
  body.append(controls(btns, act));
  return {
    tick(now, node) {
      const total = c.elapsed_ms + (c.state === 'running' ? now - c.started_at : 0);
      r.setVal(fmtDur(total, { up: true, tenths: true }));
      const inMin = (total % 60000) / 60000;
      d.set(inMin, inMin, Math.floor(inMin * 60));
      r.sub.textContent = c.state === 'running' ? 'RUNNING' : total ? 'PAUSED' : 'READY';
      setState(node, c.state, false);
    },
  };
}

function countdown(c, body, act) {
  const big = el('div', 'cd-big'), num = el('span', 'cd-num'), unit = el('span', 'cd-unit');
  big.append(num, unit);
  const hms = el('div', 'cd-hms'), track = el('div', 'bar-track'), fill = el('div', 'cd-fill');
  track.append(fill);
  const when = new Date(c.target);
  const target = el('div', 'cd-target', when.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: when.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined, hour: '2-digit', minute: '2-digit' }).toUpperCase());
  body.append(big, hms, track, target);
  if (c.caption) body.append(el('div', 'caption', c.caption));
  if (c.state === 'done' && !c.acked) body.append(controls([['DISMISS', 'dismiss']], act));
  return {
    tick(now, node) {
      const left = Math.max(0, c.target - now), days = Math.floor(left / 86_400_000);
      if (c.state === 'done' || left === 0) { num.textContent = 'NOW'; unit.textContent = ''; hms.textContent = ago(now - c.target); }
      else if (days) { num.textContent = String(days); unit.textContent = days === 1 ? 'DAY' : 'DAYS'; hms.textContent = fmtDur(left % 86_400_000); }
      else { num.textContent = fmtDur(left); unit.textContent = ''; hms.textContent = 'TODAY'; }
      num.classList.toggle('long', num.textContent.length > 6);
      const span = c.target - c.created_at;
      fill.style.setProperty('--w', `${span > 0 ? Math.min(100, ((now - c.created_at) / span) * 100) : 100}%`);
      setState(node, c.state, isRinging(c, now));
    },
  };
}

function clock(c, body) {
  const rows = (c.zones?.length ? c.zones : [{ label: '', tz: '' }]).map((z) => {
    const row = el('div', 'clk-row'), left = el('div', 'clk-l'), lbl = el('div', 'clk-lbl'), date = el('div', 'clk-date');
    const time = el('div', 'clk-time'), hm = el('span', 'clk-hm'), sec = el('span', 'clk-s'), per = el('span', 'clk-p');
    left.append(lbl, date); time.append(hm, sec, per); row.append(left, time); body.append(row);
    let fmt, dfmt;
    try {
      const o = z.tz ? { timeZone: z.tz } : {};
      fmt = new Intl.DateTimeFormat(undefined, { ...o, hour: '2-digit', minute: '2-digit', second: '2-digit' });
      dfmt = new Intl.DateTimeFormat(undefined, { ...o, weekday: 'short', day: 'numeric', month: 'short' });
    } catch { fmt = dfmt = null; }
    lbl.textContent = (z.label || (z.tz ? z.tz.split('/').pop().replace(/_/g, ' ') : 'Local')).toUpperCase();
    return (now) => {
      if (!fmt) { hm.textContent = '--:--'; return; }
      const p = Object.fromEntries(fmt.formatToParts(now).map((x) => [x.type, x.value]));
      hm.textContent = `${p.hour}:${p.minute}`;
      sec.textContent = p.second ? `:${p.second}` : '';
      per.textContent = p.dayPeriod || '';
      date.textContent = dfmt.format(now).toUpperCase();
    };
  });
  body.classList.toggle('clk-single', rows.length === 1);
  return { tick(now, node) { for (const f of rows) f(now); setState(node, 'running', false); } };
}

// State drives the card's tone (the only colour mechanism): running = accent, paused = dim,
// ringing = busy + pulse, done = ok.
function setState(node, state, ringing) {
  const tone = ringing ? 'tone-busy' : state === 'done' ? 'tone-ok' : 'tone-idle';
  if (node.dataset.tone !== tone) {
    node.classList.remove('tone-idle', 'tone-busy', 'tone-ok', 'tone-error');
    node.classList.add(tone); node.dataset.tone = tone;
  }
  node.classList.toggle('ringing', ringing);
  node.classList.toggle('paused', state === 'paused');
}

// ---- alert sound: a two-note chime made with WebAudio (no files) ----
let actx = null;
function audio() {
  if (!actx) { try { actx = new AudioContext(); } catch { return null; } }
  if (actx.state === 'suspended') actx.resume().catch(() => {});
  return actx;
}
// Browsers only allow sound after a gesture: unlock on the first tap or key.
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => audio(), { once: true, capture: true });

export function chime() {
  const a = audio(); if (!a) return;
  const t = a.currentTime;
  for (const [f, d] of [[880, 0], [1318.5, 0.16], [880, 0.6], [1318.5, 0.76]]) {
    const o = a.createOscillator(), g = a.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t + d);
    g.gain.exponentialRampToValueAtTime(0.22, t + d + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.45);
    o.connect(g).connect(a.destination); o.start(t + d); o.stop(t + d + 0.5);
  }
}
