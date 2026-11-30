// Runs, Sessions, Memory and Usage views. Everything from the server or a model is
// untrusted: only textContent / createElement here, never innerHTML.
import { request } from './api.js';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const clear = (n) => n.replaceChildren();

const runs = new Map();      // id -> summary
let usage = {};
let openRun = null, refetchTimer = 0;
let view = '', sessionTimer = 0;

const STATUS_TONE = { queued: 'tone-idle', running: 'tone-busy', succeeded: 'tone-ok', failed: 'tone-error', timed_out: 'tone-error', cancelled: 'tone-idle' };
const ACTIVE = new Set(['queued', 'running']);

function dur(ms) { if (!Number.isFinite(ms) || ms < 0) return ''; const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; }
function ago(ts) { if (!ts) return ''; const s = Math.max(0, (Date.now() - ts) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; }
const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0));
function inTime(sec) { const ms = sec * 1000 - Date.now(); if (ms <= 0) return 'now'; const m = Math.round(ms / 60000); return m < 90 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`; }
const toneFor = (u) => (u >= 0.95 ? 'tone-error' : u >= 0.8 ? 'tone-busy' : 'tone-ok');
const note = (parent, text, cls = 'empty') => parent.append(el('p', cls, text));
const fail = (parent, err) => note(parent, `Error: ${err.message}`, 'empty err');

// ---------------- usage ----------------
function renderUsage() {
  const box = $('#usage-body'); clear(box);
  const wins = [['five_hour', '5-HOUR WINDOW'], ['seven_day', '7-DAY WINDOW']].filter(([k]) => usage[k]);
  if (!wins.length) note(box, 'No usage data yet. It arrives with the first Claude request (the CLI reports it on every call).');
  for (const [k, label] of wins) {
    const u = usage[k], v = Math.min(1, Math.max(0, u.utilization || 0));
    const row = el('div', `meter ${toneFor(v)}`);
    const head = el('div', 'meter-head'); head.append(el('span', '', label), el('span', '', `${Math.round(v * 100)}%`));
    const track = el('div', 'bar-track'), fill = el('div', 'bar-fill'); fill.style.setProperty('--w', `${v * 100}%`); track.append(fill);
    row.append(head, track, el('div', 'meter-sub', `resets in ${inTime(u.resetsAt)}   status: ${u.status || 'unknown'}`));
    box.append(row);
  }
  const list = [...runs.values()];
  const tot = list.reduce((a, r) => ({ i: a.i + (r.input_tokens || 0), o: a.o + (r.output_tokens || 0), n: a.n + 1 }), { i: 0, o: 0, n: 0 });
  const stats = el('div', 'meter-sub'); stats.textContent = `Subscription mode: no spend is tracked. Recent runs (${tot.n}): ${fmt(tot.i)} tokens in, ${fmt(tot.o)} out.`;
  box.append(stats);
  // header pill
  const pill = $('#usage-pill');
  if (usage.five_hour) { const v = usage.five_hour.utilization || 0; pill.hidden = false; pill.textContent = `5H ${Math.round(v * 100)}%`; pill.className = `pill small ${toneFor(v)}`; } else pill.hidden = true;
}

// ---------------- runs ----------------
function runRow(r) {
  const row = el('button', `row ${STATUS_TONE[r.status] || 'tone-idle'}${openRun === r.id ? ' open' : ''}`);
  row.type = 'button';
  const top = el('div', 'row-top'); top.append(el('span', 'row-dot'), el('span', 'row-title', `${r.project}  ·  ${r.prompt}`), el('span', 'row-status', r.status.replace('_', ' ')));
  const end = r.ended_at || Date.now();
  row.append(top, el('div', 'row-sub', [r.origin, r.started_at ? dur(end - r.started_at) : ago(r.created_at), r.output_tokens ? `${fmt(r.output_tokens)} tok out` : '', r.outcome && r.outcome !== 'ok' ? r.outcome : ''].filter(Boolean).join('  ·  ')));
  row.onclick = () => showRun(r.id);
  return row;
}
function renderRuns() {
  const box = $('#runs-list'); clear(box);
  const list = [...runs.values()].sort((a, b) => b.created_at - a.created_at);
  if (!list.length) note(box, 'No runs yet. Start one above, or ask Obelisk to.');
  for (const r of list) box.append(runRow(r));
  renderUsage();
}
async function loadRuns() {
  try { const { runs: list } = await request('GET', '/api/runs?limit=40'); for (const r of list) runs.set(r.id, r); renderRuns(); } catch (e) { fail($('#runs-list'), e); }
}
async function loadProjects() {
  const sel = $('#run-project');
  try {
    const { projects } = await request('GET', '/api/projects'); const keep = sel.value; clear(sel);
    for (const p of projects) sel.append(Object.assign(el('option', '', p), { value: p }));
    if (projects.includes(keep)) sel.value = keep;
    $('#run-start').disabled = !projects.length;
    if (!projects.length) sel.append(Object.assign(el('option', '', 'no git projects found'), { value: '' }));
  } catch { /* leave as is */ }
}

async function showRun(id) {
  openRun = id; renderRuns();
  const box = $('#run-detail'); box.hidden = false;
  let d;
  try { d = await request('GET', `/api/runs/${id}`); } catch (e) { clear(box); fail(box, e); return; }
  if (openRun !== id) return;
  const r = d.run; clear(box);
  const head = el('div', 'detail-head');
  head.append(el('span', `badge-status ${STATUS_TONE[r.status]}`, r.status.replace('_', ' ').toUpperCase()), el('span', 'detail-branch', r.branch || ''));
  const close = el('button', 'btn small', 'CLOSE'); close.onclick = () => { openRun = null; box.hidden = true; renderRuns(); };
  head.append(close);
  box.append(head, el('div', 'detail-prompt', r.prompt));
  if (r.error) box.append(el('div', 'detail-error', r.error));
  const actions = el('div', 'detail-actions');
  if (ACTIVE.has(r.status)) { const b = el('button', 'btn small deny', 'CANCEL RUN'); b.onclick = async () => { b.disabled = true; try { await request('POST', `/api/runs/${id}/cancel`); } catch (e) { b.disabled = false; } }; actions.append(b); }
  if (r.branch) { const b = el('button', 'btn small', 'VIEW DIFF'); b.onclick = () => showDiff(id, b); actions.append(b); }
  box.append(actions, el('div', 'diff-slot'));
  const log = el('div', 'runlog'); log.id = 'runlog';
  for (const e of d.events) log.append(logLine(e));
  if (r.result_text) { box.append(el('div', 'detail-label', 'RESULT')); box.append(el('div', 'detail-result', r.result_text)); }
  box.append(el('div', 'detail-label', 'LOG')); box.append(log);
  log.scrollTop = log.scrollHeight;
}
const logLine = (e) => { const l = el('div', `logline k-${e.kind}`); l.append(el('span', 'k', e.kind), el('span', 't', e.text)); return l; };

async function showDiff(id, btn) {
  const slot = $('#run-detail .diff-slot'); clear(slot); btn.disabled = true;
  try {
    const d = await request('GET', `/api/runs/${id}/diff`);
    if (!d.diff.trim()) { note(slot, 'No changes in this run.'); return; }
    slot.append(el('pre', 'diffstat', d.stat));
    const pre = el('pre', 'diff');
    for (const line of d.diff.split('\n')) pre.append(el('span', `d ${line.startsWith('+++') || line.startsWith('---') ? 'meta' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line.startsWith('@@') ? 'hunk' : ''}`, `${line}\n`));
    slot.append(pre); if (d.truncated) note(slot, 'Diff truncated.');
  } catch (e) { fail(slot, e); } finally { btn.disabled = false; }
}

$('#run-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const project = $('#run-project').value, prompt = $('#run-prompt').value.trim(); if (!project || !prompt) return;
  const btn = $('#run-start'); btn.disabled = true;
  try { const model = $('#run-model').value; const { run } = await request('POST', '/api/runs', { project, prompt, ...(model ? { model } : {}) }); $('#run-prompt').value = ''; runs.set(run.id, run); renderRuns(); showRun(run.id); }
  catch (err) { const s = $('#run-error'); s.textContent = err.message; s.hidden = false; setTimeout(() => { s.hidden = true; }, 6000); }
  finally { btn.disabled = false; }
});

// ---------------- sessions ----------------
async function loadSessions() {
  const box = $('#sessions-list');
  try {
    const { sessions, steers } = await request('GET', '/api/sessions'); clear(box);
    if (!sessions.length) note(box, 'No live Claude Code sessions found on this machine.');
    for (const s of sessions) box.append(sessionCard(s));
    const hist = $('#steers-list'); clear(hist);
    for (const st of steers) hist.append(el('div', 'steer', `${ago(st.ts)}  ·  ${st.project || st.session_id.slice(0, 8)}  ·  ${st.outcome}  ·  ${st.origin}: ${st.prompt.slice(0, 120)}`));
  } catch (e) { clear(box); fail(box, e); }
}
function sessionCard(s) {
  const tone = s.status === 'busy' ? 'tone-busy' : s.waitingFor ? 'tone-error' : 'tone-ok';
  const c = el('div', `session ${tone}`);
  const top = el('div', 'row-top'); top.append(el('span', 'row-dot'), el('span', 'row-title', s.name || s.project || s.sessionId.slice(0, 8)), el('span', 'row-status', s.waitingFor ? `waiting: ${s.waitingFor}` : s.status || 'idle'));
  c.append(top, el('div', 'row-sub', [s.project, s.kind, s.entrypoint, s.updatedAt ? ago(s.updatedAt) : ''].filter(Boolean).join('  ·  ')));
  if (s.lastActivity) c.append(el('div', 'session-last', s.lastActivity));
  if (s.steerable) {
    const f = el('form', 'steer-form'); const inp = el('input'); inp.placeholder = s.waitingFor ? 'Cannot answer a permission prompt from here' : 'Message this session'; inp.maxLength = 4000; inp.autocomplete = 'off';
    const b = el('button', 'btn small', 'SEND'); b.type = 'submit'; f.append(inp, b);
    f.onsubmit = async (e) => {
      e.preventDefault(); const prompt = inp.value.trim(); if (!prompt) return; b.disabled = true;
      try { const r = await request('POST', `/api/sessions/${s.sessionId}/steer`, { prompt }); inp.value = ''; inp.placeholder = `${r.outcome}${r.note ? ' (does not confirm it was accepted)' : ''}`; loadSessions(); } catch (err) { inp.placeholder = err.message; } finally { b.disabled = false; }
    };
    c.append(f);
  } else c.append(el('div', 'row-sub', 'not steerable (no inbox socket)'));
  return c;
}

// ---------------- memory ----------------
let memName = null;
const BIG = 2000;
function memoryHint(name, text) {
  const s = $('#memory-status');
  s.textContent = name.startsWith('ai-') ? 'Written by the assistant (max 2 KB per file). Edit freely.' : text.length > BIG ? `${text.length} chars: the assistant reads whole files, so consider splitting this into small <area>-<keyword>.md files.` : 'Tip: many tiny files named <area>-<keyword>.md, with a title on the first line.';
}
async function loadMemory() {
  const list = $('#memory-files');
  try {
    const { files } = await request('GET', '/api/memory'); clear(list);
    if (!files.length) note(list, 'No memory files yet. Create one, or ask Obelisk to remember something (it saves small ai-*.md files).');
    for (const f of files) { const b = el('button', `row${memName === f.name ? ' open' : ''}`); b.type = 'button'; b.append(el('div', 'row-title', f.name), el('div', 'row-sub', `${fmt(f.size)}B  ·  ${ago(f.mtime)}`)); b.onclick = () => openMemory(f.name); list.append(b); }
  } catch (e) { clear(list); fail(list, e); }
}
async function openMemory(name) {
  memName = name; $('#memory-editor').hidden = false; $('#memory-name').textContent = name;
  const ta = $('#memory-text'); ta.value = 'loading…'; ta.disabled = true;
  try { const d = await request('GET', `/api/memory/${encodeURIComponent(name)}`); ta.value = d.content; ta.disabled = false; memoryHint(name, d.content); } catch (e) { ta.value = ''; $('#memory-status').textContent = e.message; }
  loadMemory();
}
$('#memory-save').onclick = async () => { if (!memName) return; try { await request('PUT', `/api/memory/${encodeURIComponent(memName)}`, { content: $('#memory-text').value }); memoryHint(memName, $('#memory-text').value); loadMemory(); } catch (e) { $('#memory-status').textContent = e.message; } };
$('#memory-delete').onclick = async () => { if (!memName || !confirm(`Delete ${memName}?`)) return; try { await request('DELETE', `/api/memory/${encodeURIComponent(memName)}`); memName = null; $('#memory-editor').hidden = true; loadMemory(); } catch (e) { $('#memory-status').textContent = e.message; } };
$('#memory-new').addEventListener('submit', async (e) => {
  e.preventDefault(); const inp = $('#memory-newname'); let n = inp.value.trim().toLowerCase(); if (!n) return; if (!n.endsWith('.md')) n += '.md';
  try { await request('PUT', `/api/memory/${encodeURIComponent(n)}`, { content: '' }); inp.value = ''; openMemory(n); } catch (err) { $('#memory-status').textContent = err.message; $('#memory-editor').hidden = false; }
});

// ---------------- wiring ----------------
export function onSnapshot(state) {
  runs.clear(); for (const r of Object.values(state.runs || {})) runs.set(r.id, r);
  usage = state.usage || {};
  renderRuns(); renderUsage();
  if (openRun && runs.has(openRun)) showRun(openRun);
}
export function onEvent(ev) {
  if (ev.type === 'usage') { usage = ev.usage; renderUsage(); }
  else if (ev.type === 'run') {
    runs.set(ev.run.id, ev.run); renderRuns();
    if (openRun === ev.run.id) { clearTimeout(refetchTimer); refetchTimer = setTimeout(() => showRun(openRun), 250); } // events are hints; reconcile from the API
  } else if (ev.type === 'run.event' && openRun === ev.runId) {
    const log = $('#runlog'); if (log) { const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40; log.append(logLine(ev)); if (stick) log.scrollTop = log.scrollHeight; }
  }
}
export function onView(v) {
  view = v; clearInterval(sessionTimer);
  if (v === 'runs') { loadProjects(); loadRuns(); }
  if (v === 'sessions') { loadSessions(); sessionTimer = setInterval(() => { if (!document.hidden && view === 'sessions') loadSessions(); }, 5000); }
  if (v === 'memory') loadMemory();
  if (v === 'usage') renderUsage();
}
