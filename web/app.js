// Obelisk HUD client. Renders the event stream; never runs tools.
// Everything from the agent is untrusted: only textContent and validated URLs.

import { request, auth, getToken, setToken, consumeHashToken } from './api.js';
import * as dash from './dash.js';
import { createVoice } from './voice.js';
import { createOrb } from './orb.js';
import { LIVE_KINDS, renderLive, isRinging, chime } from './live.js';
import { renderChart } from './chart.js';
import { renderMarkdown } from './markdown.js';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeUrl = (u) => {
  try {
    const x = new URL(String(u), location.href);
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null;
  } catch { return null; }
};
const hash = (s) => { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const rng = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const extLink = (href, cls, text) => { const a = el('a', cls, text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; };
// "SOURCE Â· example.com" under a card whose content came from the web
function sourceLink(u) { const href = u ? safeUrl(u) : null; return href ? extLink(href, 'src-link', `SOURCE \u00b7 ${hostOf(href)} \u2197`) : null; }

const app = $('#app'), board = $('#board'), messagesEl = $('#messages'), activityEl = $('#activity');
const approvalsEl = $('#approvals'), connEl = $('#conn'), focusEl = $('#focus'), stage = $('#focus-stage');

// ---- token (see api.js) ----------------------------------------------
consumeHashToken();

// ---- control pill: brain mode + auto-approve countdown (tap while auto-approve is on to stop it) ----
let ctl = null;
function renderControl() {
  const pill = $('#mode-pill'); if (!ctl) return;
  document.documentElement.dataset.brain = ctl.active || '';
  renderBrain();
  const left = ctl.auto_until - Date.now(), parts = [];
  if (ctl.hybrid) parts.push({ auto: 'LOCAL + CLAUDE', claude: 'CLAUDE ONLY', local: 'LOCAL ONLY' }[ctl.mode] || 'HYBRID');
  if (left > 0) parts.push(`AUTO-APPROVE ${Math.ceil(left / 60000)}M \u2715`);
  pill.hidden = !parts.length; pill.textContent = parts.join(' \u00b7 ');
  pill.classList.toggle('live', left > 0); pill.classList.toggle('tone-busy', left > 0); pill.classList.toggle('tone-idle', left <= 0);
  pill.title = left > 0 ? 'Auto-approve is on for coding runs. Tap to turn it off.' : '';
}
// ORB view: which model is answering (orb colour), the brain mode, and background Claude jobs.
function renderBrain() {
  const name = { local: 'LOCAL', claude: 'CLAUDE', mock: 'DEMO' }[ctl.active] || String(ctl.active || '').toUpperCase();
  const m = $('#orb-model'); m.replaceChildren();
  if (ctl.model) m.append(el('span', 'orb-dot'), el('span', 'orb-who', name), el('span', 'orb-which', ctl.model));
  const claudeModel = ctl.models?.claude;
  $('#orb-mode').textContent = !ctl.hybrid ? '' : {
    auto: `LOCAL FIRST · CLAUDE (${claudeModel}) WHEN NEEDED`,
    claude: 'CLAUDE ONLY',
    local: 'LOCAL ONLY · CLAUDE OFF',
  }[ctl.mode] || '';
  const jobs = Array.isArray(ctl.jobs) ? ctl.jobs : [];
  $('#orb-jobs').replaceChildren(...jobs.map((j) => {
    const li = el('li', 'orb-job');
    li.append(el('span', 'orb-job-kind', String(j.kind || 'job').toUpperCase()), el('span', 'orb-job-model', `CLAUDE · ${j.model || '?'}`), el('span', 'orb-job-label', String(j.label || '')));
    li.title = `${j.kind}: ${j.label}`;
    return li;
  }));
}
$('#mode-pill').addEventListener('click', () => { if (ctl && ctl.auto_until > Date.now()) request('POST', '/api/control', { auto_minutes: 0 }).catch(() => {}); });
setInterval(renderControl, 30000);

// ---- status ----------------------------------------------------------
let conn = 'connecting', busy = false;
function renderStatus() {
  let text, tone;
  if (conn !== 'live') {
    text = conn.toUpperCase();
    tone = conn === 'offline' ? 'tone-error' : 'tone-busy';
  } else if (busy) { text = 'WORKING'; tone = 'tone-busy'; }
  else { text = 'ONLINE'; tone = 'tone-ok'; }
  connEl.textContent = text;
  connEl.className = `pill ${tone}`;
}
const setConn = (c) => { conn = c; renderStatus(); };

const bgOrb = createOrb($('#orb-bg'), { fps: 30, size: 0.42 }); // the dimmed orb behind every view; turns with a ring board

// ---- folding sidebars (desktop/tablet; phones use tabs) ----------------
const LAYOUT_KEY = 'obelisk.layout';
let layout = null;
try { layout = JSON.parse(localStorage.getItem(LAYOUT_KEY)); } catch { /* ignore */ }
if (!layout || typeof layout !== 'object') layout = { chat: 'open', act: innerWidth < 1200 ? 'closed' : 'open' }; // tablets start with the activity log folded
const NAMES = { chat: 'comms', act: 'activity' };
function applyLayout() {
  app.dataset.chat = layout.chat; app.dataset.act = layout.act;
  for (const b of document.querySelectorAll('.fold')) {
    const open = layout[b.dataset.fold] !== 'closed';
    b.setAttribute('aria-expanded', String(open));
    b.setAttribute('aria-label', `${open ? 'Collapse' : 'Expand'} ${NAMES[b.dataset.fold]}`);
    if (open) delete b.closest('.panel').dataset.unread;
  }
}
document.querySelectorAll('.fold').forEach((b) => b.addEventListener('click', () => {
  const k = b.dataset.fold;
  layout[k] = layout[k] === 'closed' ? 'open' : 'closed';
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  applyLayout();
}));
applyLayout();
const markUnread = (key, panel) => { if (layout[key] === 'closed' && !matchMedia('(max-width: 760px)').matches) panel.dataset.unread = ''; };

// ---- messages / activity / approvals ---------------------------------
const msgBodies = new Map();
// Replies are Markdown (rendered safely, see markdown.js); your own messages stay plain text.
function addMessage(id, role) {
  const m = el('div', `msg ${role}${role === 'assistant' ? ' streaming' : ''}`);
  const md = role === 'assistant';
  const body = el(md ? 'div' : 'span', md ? 'body md' : 'body');
  m.append(el('span', 'who', role === 'user' ? 'YOU' : 'OBELISK'), body);
  messagesEl.append(m);
  msgBodies.set(id, { m, body, md, raw: '', frame: 0 });
  if (role === 'assistant') markUnread('chat', $('#chat-panel'));
  return body;
}
const stick = (box) => { box.scrollTop = box.scrollHeight; };
function appendText(id, text) {
  const b = msgBodies.get(id); if (!b) return;
  b.raw += text;
  if (!b.md) { const atEnd = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60; b.body.textContent = b.raw; if (atEnd) stick(messagesEl); return; }
  if (b.frame) return; // streaming: re-render at most once a frame
  b.frame = requestAnimationFrame(() => {
    b.frame = 0;
    const atEnd = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
    b.body.replaceChildren(renderMarkdown(b.raw));
    if (atEnd) stick(messagesEl);
  });
}

const activityItems = new Map();
const TONE_OF = { running: 'tone-busy', done: 'tone-ok', error: 'tone-error' };
function upsertActivity({ id, text, status }) {
  let li = activityItems.get(id);
  if (!li) { li = el('li'); activityItems.set(id, li); activityEl.prepend(li); markUnread('act', $('#activity-panel')); }
  li.textContent = text;
  li.className = TONE_OF[status] || 'tone-idle';
}

const approvalItems = new Map();
function addApproval({ id, action, detail }) {
  if (approvalItems.has(id)) return;
  const row = el('div', 'approval');
  const what = el('div', 'what');
  what.append(el('div', 'act', `APPROVAL NEEDED // ${action}`), el('div', 'detail', detail || ''));
  const deny = el('button', 'btn deny', 'DENY'), ok = el('button', 'btn ok', 'APPROVE');
  const answer = async (approved) => {
    deny.disabled = ok.disabled = true;
    try { await post('/api/approve', { id, approved }); } catch { deny.disabled = ok.disabled = false; }
  };
  deny.onclick = () => answer(false); ok.onclick = () => answer(true);
  const btns = el('div', 'btns'); btns.append(deny, ok);
  row.append(what, btns);
  approvalItems.set(id, row);
  approvalsEl.append(row);
  navigator.vibrate?.([70, 40, 70]);
}
function removeApproval(id) { approvalItems.get(id)?.remove(); approvalItems.delete(id); }

// ---- boards: pages of cards; one is on screen on every display -------
const ACCENTS = { amber: '#c9973f', gold: '#d8b25a', orange: '#d4794a', red: '#c4614b', rose: '#cf7896', violet: '#9b86d6', blue: '#6f9bd8', cyan: '#4fb3c9', teal: '#4fa99a', green: '#8fa86a', lime: '#a9c25a', ice: '#a9bed6' }; // matches server/boards.js
let boardList = [{ id: 'main', name: 'Main', accent: ACCENTS.amber }], activeBoard = 'main';
const boardOf = (card) => card.board || 'main';
const tabsEl = $('#board-tabs'), menu = $('#board-menu');
const boardTabs = new Map(); // board id -> tab

function renderBoards() {
  boardTabs.clear();
  tabsEl.replaceChildren(...boardList.map((b) => {
    const t = el('button', `board-tab${b.id === activeBoard ? ' on' : ''}`);
    t.type = 'button'; t.dataset.board = b.id; t.style.setProperty('--dot', b.accent);
    t.title = b.id === activeBoard ? 'Tap to rename, recolour or delete' : `Show ${b.name}`;
    t.append(el('span', 'dot'), el('span', '', b.name));
    boardTabs.set(b.id, t);
    return t;
  }));
  boardTabs.get(activeBoard)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (menu.hidden) applyAccent();
}
const applyAccent = (hex) => document.documentElement.style.setProperty('--accent', hex || boardList.find((b) => b.id === activeBoard)?.accent || ACCENTS.amber);
tabsEl.addEventListener('click', (e) => {
  const t = e.target.closest('.board-tab'); if (!t) return;
  if (t.dataset.board === activeBoard) openBoardMenu(t.dataset.board);
  else request('POST', `/api/boards/${encodeURIComponent(t.dataset.board)}/activate`).catch(() => {});
});
$('#board-add').addEventListener('click', () => openBoardMenu(null));

// one form for "new board" and "edit board"; the accent previews live on the whole HUD
let menuFor = null, menuAccent = '', menuMode = 'ring';
const syncModeSeg = () => { for (const b of $('#bm-mode').querySelectorAll('button')) b.classList.toggle('on', b.dataset.value === menuMode); };
$('#bm-mode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { menuMode = b.dataset.value; syncModeSeg(); } });
function openBoardMenu(id) {
  menuFor = id;
  const b = boardList.find((x) => x.id === id);
  $('#bm-title').textContent = b ? `EDIT BOARD` : 'NEW BOARD';
  $('#bm-name').value = b ? b.name : '';
  $('#bm-save').textContent = b ? 'SAVE' : 'CREATE';
  $('#bm-delete').hidden = !b || b.id === 'main';
  $('#bm-error').hidden = true;
  pickAccent(b ? b.accent : Object.values(ACCENTS)[(boardList.length * 5) % 12]);
  menuMode = b?.mode || 'ring'; syncModeSeg();
  menu.hidden = false;
  if (!matchMedia('(pointer: coarse)').matches || !b) $('#bm-name').focus();
}
function closeBoardMenu() { menu.hidden = true; menuFor = null; applyAccent(); }
function pickAccent(hex) {
  menuAccent = hex.toLowerCase();
  applyAccent(menuAccent);
  for (const s of $('#bm-swatches').querySelectorAll('.swatch')) s.classList.toggle('on', s.dataset.hex === menuAccent || (s.classList.contains('custom') && !Object.values(ACCENTS).includes(menuAccent)));
}
$('#bm-swatches').append(...Object.entries(ACCENTS).map(([name, hex]) => {
  const s = el('button', 'swatch'); s.type = 'button'; s.dataset.hex = hex; s.title = name; s.setAttribute('aria-label', name);
  s.style.setProperty('--sw', hex); s.addEventListener('click', () => pickAccent(hex)); return s;
}), (() => {
  const s = el('label', 'swatch custom'); s.title = 'Custom colour';
  const i = el('input'); i.type = 'color'; i.setAttribute('aria-label', 'Custom colour');
  i.addEventListener('input', () => pickAccent(i.value)); s.append(i); return s;
})());
menu.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#bm-name').value.trim();
  try {
    if (menuFor) await request('PUT', `/api/boards/${encodeURIComponent(menuFor)}`, { name: name || undefined, accent: menuAccent, mode: menuMode });
    else await request('POST', '/api/boards', { name, accent: menuAccent, mode: menuMode });
    closeBoardMenu();
  } catch (err) { $('#bm-error').textContent = err.message; $('#bm-error').hidden = false; }
});
$('#bm-cancel').addEventListener('click', closeBoardMenu);
$('#bm-delete').addEventListener('click', async () => {
  const b = boardList.find((x) => x.id === menuFor); if (!b) return;
  const n = [...cards.values()].filter((c) => boardOf(c.data) === b.id).length;
  if (!confirm(`Delete the ${b.name} board${n ? ` and its ${n} card${n === 1 ? '' : 's'}` : ''}?`)) return;
  try { await request('DELETE', `/api/boards/${encodeURIComponent(b.id)}`); closeBoardMenu(); } catch (err) { $('#bm-error').textContent = err.message; $('#bm-error').hidden = false; }
});
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) closeBoardMenu(); });
addEventListener('pointerdown', (e) => { if (!menu.hidden && !menu.contains(e.target) && !e.target.closest('.board-tab')) closeBoardMenu(); });

// ---- research launcher: web research or YouTube-only, onto this board or a new one ----
const rmenu = $('#research-menu');
const rstate = { mode: 'web', depth: 'standard', target: 'current', reddit: 'off' };
function syncResearchMenu() {
  // Reddit controls appear only once the core has Reddit API keys (OBELISK_REDDIT_CLIENT_ID / _SECRET).
  const redditOn = !!ctl?.reddit;
  for (const n of rmenu.querySelectorAll('.needs-reddit')) n.hidden = !redditOn;
  if (!redditOn) { if (rstate.mode === 'reddit') rstate.mode = 'web'; rstate.reddit = 'off'; }
  for (const b of rmenu.querySelectorAll('.seg button')) b.classList.toggle('on', rstate[b.parentElement.dataset.key] === b.dataset.value);
  $('#rm-depth').hidden = rstate.mode !== 'web';
  const fromFiles = rstate.mode === 'files';
  $('#rm-target').hidden = $('#rm-target-head').hidden = fromFiles; // an analysis answers on the board whose files it read
  $('#rm-topic').placeholder = { web: 'Topic, e.g. heat pumps in Europe', videos: 'Search YouTube for...', files: 'Ask about the files, e.g. best vampire build for 300 points', reddit: 'Search Reddit for...' }[rstate.mode];
  $('#rm-go').textContent = { web: 'START RESEARCH', videos: 'FIND VIDEOS', files: 'ANALYSE FILES', reddit: 'FIND THREADS' }[rstate.mode];
  $('#rm-board').textContent = boardList.find((b) => b.id === activeBoard)?.name || 'this board';
  if (fromFiles) {
    const here = [...cards.values()].filter((c) => c.data.kind === 'file' && boardOf(c.data) === activeBoard).length;
    const all = [...cards.values()].filter((c) => c.data.kind === 'file').length;
    const model = ctl?.analysis_model || 'sonnet';
    $('#rm-files-note').textContent = here ? `Claude (${model}) reads the ${here} file${here === 1 ? '' : 's'} on this board and puts the answer here, linked to the files it used.`
      : all ? `No files on this board, so Claude (${model}) will read all ${all} uploaded files.` : 'No files uploaded yet: drop some on the board first.';
  }
  $('#rm-files-note').hidden = !fromFiles;
}
rmenu.addEventListener('click', (e) => {
  const b = e.target.closest('.seg button'); if (!b) return;
  rstate[b.parentElement.dataset.key] = b.dataset.value; syncResearchMenu();
});
$('#research-open').addEventListener('click', () => {
  if (!rmenu.hidden) return closeResearch();
  closeBoardMenu(); closeCardMenu(); $('#rm-error').hidden = true; syncResearchMenu(); rmenu.hidden = false; $('#rm-topic').focus();
});
function closeResearch() { rmenu.hidden = true; }
$('#rm-cancel').addEventListener('click', closeResearch);
rmenu.addEventListener('submit', async (e) => {
  e.preventDefault();
  const topic = $('#rm-topic').value.trim(); if (!topic) return $('#rm-topic').focus();
  const go = $('#rm-go'); go.disabled = true;
  try {
    const board = rstate.target === 'new' ? 'new' : undefined;
    if (rstate.mode === 'web') await request('POST', '/api/research', { topic, depth: rstate.depth, board, reddit: rstate.reddit === 'on' });
    else if (rstate.mode === 'files') await request('POST', '/api/analysis', { question: topic });
    else if (rstate.mode === 'reddit') await request('POST', '/api/reddit', { query: topic, count: 4, board });
    else await request('POST', '/api/videos', { query: topic, count: 4, board });
    $('#rm-topic').value = ''; closeResearch();
  } catch (err) { $('#rm-error').textContent = err.message; $('#rm-error').hidden = false; }
  finally { go.disabled = false; }
});
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !rmenu.hidden) closeResearch(); });
addEventListener('pointerdown', (e) => { if (!rmenu.hidden && !rmenu.contains(e.target) && e.target.id !== 'research-open') closeResearch(); });

// ---- + CARD: add a card by hand, on the board on screen ----
// The core validates it like any other card (POST /api/cards).
const cmenu = $('#card-menu');
const cstate = { kind: 'note' };
const pad2 = (n) => String(n).padStart(2, '0');
const localStamp = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
// Per kind: the fields to show, and how they become the card. Titles left empty get a default.
const CARD_FORMS = {
  note: { fields: [['text', 'textarea', 'Write a note']], title: 'Note', body: (v) => ({ text: v.text }) },
  todo: { fields: [['tasks', 'textarea', 'One item per line']], title: 'List', body: (v) => ({ tasks: v.tasks.split('\n').map((s) => s.trim()).filter(Boolean) }) },
  stat: { fields: [['value', 'text', 'Value, e.g. 72'], ['unit', 'text', 'Unit, e.g. kg (optional)'], ['caption', 'text', 'Caption (optional)']], body: (v) => ({ value: v.value, unit: v.unit, caption: v.caption }) },
  link: { fields: [['href', 'url', 'https://...'], ['summary', 'text', 'What it is (optional)']], title: (v) => hostOf(/^https?:\/\//i.test(v.href) ? v.href : `https://${v.href}`), body: (v) => ({ href: /^https?:\/\//i.test(v.href) ? v.href : `https://${v.href}`, summary: v.summary }) },
  timer: { fields: [['minutes', 'number', 'Minutes, e.g. 25']], title: (v) => `${v.minutes} min timer`, body: (v) => ({ seconds: Math.round(Number(v.minutes) * 60) }) },
  countdown: { fields: [['at', 'datetime-local', ''], ['caption', 'text', 'Caption (optional)']], body: (v) => ({ at: v.at, caption: v.caption }) },
  repo: { fields: [['project', 'repo', 'Repo name or owner/repo; empty = your pinned projects']], title: (v) => v.project || 'projects', body: (v) => ({ project: v.project }) },
  doc: { fields: [['doc', 'text', 'Doc name or claude.ai link'], ['what', 'text', 'Which part (empty = the whole doc)']], title: (v) => v.doc, body: (v) => v },
  sysmon: { fields: [['metric', 'select', [['all', 'All five: CPU, RAM, GPU, VRAM, disk'], ['cpu', 'CPU'], ['ram', 'RAM'], ['gpu', 'GPU'], ['vram', 'VRAM'], ['disk', 'Disk']]]], title: (v) => (v.metric === 'all' ? 'all' : SYS_LABEL[v.metric]), body: (v) => ({ metric: v.metric }) },
  counter: { fields: [['goal', 'number', 'Goal (optional)'], ['unit', 'text', 'Unit, e.g. glasses (optional)'], ['daily', 'checkbox', 'Reset every day']], title: 'Counter', body: (v) => ({ goal: v.goal, unit: v.unit, daily: v.daily }) },
};
function syncCardMenu() {
  for (const b of cmenu.querySelectorAll('.seg button')) b.classList.toggle('on', cstate[b.parentElement.dataset.key] === b.dataset.value);
  $('#cm-where').textContent = `ON ${(boardList.find((b) => b.id === activeBoard)?.name || 'this board').toUpperCase()}`;
  const box = $('#cm-fields'); box.replaceChildren();
  for (const [key, type, ph] of CARD_FORMS[cstate.kind].fields) {
    let input;
    if (type === 'checkbox') {
      const label = el('label', 'cm-check'); input = el('input'); input.type = 'checkbox'; input.dataset.key = key;
      label.append(input, el('span', '', ph)); box.append(label); continue;
    }
    if (type === 'repo') { // free text, with the user's repos as suggestions (fetched when the form opens)
      input = el('input', 'cm-input'); input.setAttribute('list', 'cm-repos'); input.autocapitalize = 'off'; input.spellcheck = false;
      const dl = el('datalist'); dl.id = 'cm-repos'; box.append(dl);
      request('GET', '/api/repos').then((r) => { for (const n of [...new Set([...(r.mine || []), ...(r.local || [])])]) { const o = el('option'); o.value = n; dl.append(o); } }).catch(() => {});
      input.placeholder = ph; input.setAttribute('aria-label', ph); input.dataset.key = key; box.append(input); continue;
    }
    if (type === 'select') { // ph holds the options: [value, label]
      input = el('select', 'cm-input'); for (const [value, label] of ph) { const o = el('option', '', label); o.value = value; input.append(o); }
      input.setAttribute('aria-label', key); input.dataset.key = key; box.append(input); continue;
    }
    if (type === 'textarea') { input = el('textarea', 'cm-input'); input.rows = 4; }
    else {
      input = el('input', 'cm-input'); input.type = type === 'url' ? 'text' : type; // links: "example.com" is fine, https is added
      if (type === 'url') { input.inputMode = 'url'; input.autocapitalize = 'off'; input.spellcheck = false; }
      if (type === 'number') { input.min = '0'; input.step = 'any'; input.inputMode = 'decimal'; }
      if (type === 'datetime-local') { input.value = localStamp(new Date(Date.now() + 24 * 3600_000)); input.min = localStamp(new Date()); }
    }
    input.placeholder = ph; input.setAttribute('aria-label', ph || key); input.dataset.key = key;
    box.append(input);
  }
}
function closeCardMenu() { cmenu.hidden = true; }
cmenu.addEventListener('click', (e) => {
  const b = e.target.closest('.seg button'); if (!b) return;
  cstate[b.parentElement.dataset.key] = b.dataset.value; $('#cm-error').hidden = true; syncCardMenu();
  (cmenu.querySelector('#cm-fields [data-key]') || $('#cm-title')).focus();
});
$('#card-open').addEventListener('click', () => {
  if (!cmenu.hidden) return closeCardMenu();
  closeBoardMenu(); closeResearch(); $('#cm-error').hidden = true; syncCardMenu(); cmenu.hidden = false; $('#cm-title').focus();
});
$('#cm-cancel').addEventListener('click', closeCardMenu);
cmenu.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = CARD_FORMS[cstate.kind], v = {};
  for (const i of cmenu.querySelectorAll('#cm-fields [data-key]')) v[i.dataset.key] = i.type === 'checkbox' ? i.checked : i.value.trim();
  const fail = (msg) => { $('#cm-error').textContent = msg; $('#cm-error').hidden = false; };
  if (cstate.kind === 'stat' && !v.value) return fail('Give it a value.');
  if (cstate.kind === 'link' && !v.href) return fail('Paste a link.');
  if (cstate.kind === 'timer' && !(Number(v.minutes) > 0)) return fail('How many minutes?');
  if (cstate.kind === 'doc' && !v.doc) return fail('Which doc? A name or its claude.ai link.');
  let title = $('#cm-title').value.trim();
  if (!title) title = typeof form.title === 'function' ? form.title(v) : form.title || '';
  if (!title) { $('#cm-title').focus(); return fail('Give it a title.'); }
  const go = $('#cm-go'); go.disabled = true;
  try {
    if (cstate.kind === 'doc') await askDoc(`From my Claude Docs, put ${v.what ? `the "${v.what}" part of ` : ''}"${v.doc}" on this board as a doc card${$('#cm-title').value.trim() ? ` titled "${title}"` : ''}.`);
    else if (cstate.kind === 'repo') await request('POST', '/api/repos/cards', { project: v.project || undefined, board: activeBoard });
    else if (cstate.kind === 'sysmon' && v.metric === 'all') { for (const m of ['cpu', 'ram', 'gpu', 'vram', 'disk']) await request('POST', '/api/cards', { kind: 'sysmon', metric: m, title: SYS_LABEL[m], board: activeBoard }); }
    else await request('POST', '/api/cards', { kind: cstate.kind, title, board: activeBoard, ...form.body(v) });
    $('#cm-title').value = ''; closeCardMenu();
  } catch (err) { fail(err.message); }
  finally { go.disabled = false; }
});
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !cmenu.hidden) closeCardMenu(); });
addEventListener('pointerdown', (e) => { if (!cmenu.hidden && !cmenu.contains(e.target) && e.target.id !== 'card-open') closeCardMenu(); });

// ---- files: text files on a board, and lines from each file to the cards that use it ----
// A file card is made by an upload only. A card is linked to a file when its `uses` lists the
// file (solid line: it was made from it) or its text names the file (dashed: it mentions it).
const MAX_FILE = 1024 * 1024; // matches server/files.js
const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => { const n = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };

// ---- host status cards (kind sysmon): CPU, RAM, GPU, VRAM, disk of the PC running the core ----
// The core sends a `sys` sample every 2 s while such a card exists; cards redraw in place from it.
let sysHist = []; // recent samples, oldest first (the snapshot brings the last 2 minutes)
const SYS_LABEL = { cpu: 'CPU', ram: 'RAM', gpu: 'GPU', vram: 'VRAM', disk: 'DISK' };
const fmtGB = (b) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)} GB` : `${Math.round((b || 0) / 2 ** 20)} MB`);
function sysDetail(metric, v) {
  if (metric === 'cpu') return `${v.cores} threads · ${v.model}`;
  if (metric === 'gpu') return [v.name, v.temp != null ? `${v.temp}°C` : '', v.power != null ? `${Math.round(v.power)}${v.powerLimit ? ` / ${Math.round(v.powerLimit)}` : ''} W` : '', v.fan != null ? `fan ${v.fan}%` : ''].filter(Boolean).join(' · ');
  const base = `${fmtGB(v.used)} / ${fmtGB(v.total)}`;
  if (metric === 'disk') return `${base} · ${fmtGB(v.total - v.used)} free · ${v.mount || ''}`.replace(/ · $/, '');
  return metric === 'vram' && v.name ? `${base} · ${v.name}` : base;
}
// Same parts in every state (waiting, reading, unavailable), so a card keeps its height and a
// freshly arranged board does not end up overlapping when the first numbers arrive.
function renderSys(body, card) {
  const metric = card.metric, last = sysHist.at(-1), v = last?.[metric], ok = v && !v.error;
  const pct = ok ? clamp(Number(v.pct) || 0, 0, 100) : 0, level = !ok ? '' : pct >= 90 ? 'hot' : pct >= 70 ? 'warm' : '';
  const val = el('div', `stat-val sys-val ${level}${ok ? '' : ' idle'}`, ok ? String(Math.round(pct)) : last ? 'N/A' : '--');
  if (ok) val.append(el('span', 'stat-unit', '%'));
  const bar = el('div', `sys-bar ${level}`), fill = el('div', 'sys-fill'); fill.style.width = `${pct}%`; bar.append(fill);
  const W = 100, Hh = 24;
  const svg = svgEl('svg', { class: 'sys-spark', viewBox: `0 0 ${W} ${Hh}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  svg.append(svgEl('line', { class: 'sys-base', x1: 0, y1: Hh - 0.5, x2: W, y2: Hh - 0.5 }));
  const pts = sysHist.map((s) => s[metric]?.pct).filter((x) => Number.isFinite(x));
  if (pts.length > 1) { // the last couple of minutes, newest at the right
    const step = W / (Math.max(pts.length, 30) - 1), x0 = W - step * (pts.length - 1);
    const line = pts.map((p, i) => `${(x0 + i * step).toFixed(1)},${(Hh - 1 - (p / 100) * (Hh - 2)).toFixed(1)}`).join(' ');
    svg.append(svgEl('polygon', { class: 'sys-area', points: `${x0.toFixed(1)},${Hh} ${line} ${W},${Hh}` }), svgEl('polyline', { class: 'sys-line', points: line }));
  }
  const detail = ok ? sysDetail(metric, v) : !last ? 'Waiting for the first reading…' : (v?.error || `${SYS_LABEL[metric] || metric} reading unavailable`);
  body.replaceChildren(val, bar, svg, el('div', `caption sys-detail${ok ? '' : ' sys-na'}`, detail));
}
function onSys(sample) {
  sysHist = [...sysHist, sample].slice(-60);
  for (const c of cards.values()) if (c.data.kind === 'sysmon' && !c.el.hidden) { const b = c.el.querySelector(':scope > .card-body'); if (b) renderSys(b, c.data); }
  if (focusedId && cards.get(focusedId)?.data.kind === 'sysmon') { const b = stage.querySelector('.card-body'); if (b) renderSys(b, cards.get(focusedId).data); }
}

// ---- project cards (kind repo): a GitHub repo and/or local clone, made by the core (projects.js) ----
const LANG_COLOR = { JavaScript: '#f1e05a', TypeScript: '#3178c6', Python: '#3572a5', Go: '#00add8', Lua: '#6b7ee0', Luau: '#00a2ff', Rust: '#dea584', HTML: '#e34c26', CSS: '#8a63d2', SCSS: '#c6538c', Shell: '#89e051', PowerShell: '#4f8bc9', C: '#8a8a8a', 'C++': '#f34b7d', 'C#': '#4aa85a', Java: '#b07219', Kotlin: '#a97bff', Swift: '#f05138', Ruby: '#cc342d', PHP: '#7a86b8', Vue: '#41b883', Svelte: '#ff3e00', Dart: '#00b4ab', 'Jupyter Notebook': '#da5b0b', Dockerfile: '#5b8fc7', Markdown: '#9aa4b2', JSON: '#9aa4b2', YAML: '#cb171e', TOML: '#9c4221' };
const langColor = (l) => LANG_COLOR[l] || 'var(--ink-faint)';
const agoShort = (ts) => { if (!ts) return ''; const s = Math.max(0, (Date.now() - ts) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : s < 86400 * 60 ? `${Math.floor(s / 86400)}d ago` : new Date(ts).toISOString().slice(0, 10); };
const fmtCount = (n) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
// ---- Claude Doc cards (kind doc): part of one of the user's Claude Docs, pulled by the brain ----
// The core cannot read Claude Docs itself (only the brain has the connector), so REFRESH asks the brain.
const askDoc = (text) => request('POST', '/api/message', { text });
function renderDoc(body, card, full) {
  if (card.section) { const chips = el('div', 'repo-chips doc-section'); chips.append(el('span', 'repo-chip', `§ ${card.section}`)); body.append(chips); }
  const md = el('div', `doc-body md${full ? ' full' : ''}`); md.append(renderMarkdown(card.body || '')); body.append(md);
  const foot = el('div', 'repo-foot');
  const url = safeUrl(card.doc_url); if (url) foot.append(extLink(url, 'src-link', 'OPEN DOC ↗'));
  const refresh = el('button', 'btn small repo-refresh', 'REFRESH'); refresh.type = 'button';
  refresh.addEventListener('pointerdown', (e) => e.stopPropagation());
  refresh.addEventListener('click', async (e) => {
    e.stopPropagation(); refresh.disabled = true; refresh.textContent = 'ASKED';
    const part = card.section ? ` (the "${card.section}" part)` : '';
    try { await askDoc(`Refresh the doc card "${card.id}" from ${card.doc_url}${part}.`); }
    catch (err) { refresh.textContent = 'FAILED'; refresh.title = err.message; }
    setTimeout(() => { refresh.disabled = false; refresh.textContent = 'REFRESH'; }, 4000);
  });
  if ((String(card.body || '').match(/^#{1,4}\s+\S/gm) || []).length >= 2) {
    const split = el('button', 'btn small repo-refresh', 'SPLIT'); split.type = 'button'; split.title = 'One card per section';
    split.addEventListener('pointerdown', (e) => e.stopPropagation());
    split.addEventListener('click', async (e) => {
      e.stopPropagation(); split.disabled = true;
      try { await request('POST', `/api/cards/${encodeURIComponent(card.id)}/split`); }
      catch (err) { split.textContent = 'FAILED'; split.title = err.message; setTimeout(() => { split.disabled = false; split.textContent = 'SPLIT'; }, 2500); }
    });
    foot.append(split);
  }
  foot.append(el('span', 'repo-updated', `pulled ${agoShort(card.pulled_at)}`), refresh);
  body.append(foot);
}
function renderRepo(body, card, full) {
  const g = card.github, l = card.local;
  if (card.description) body.append(el('div', 'repo-desc', card.description));
  const chips = el('div', 'repo-chips');
  const chip = (text, cls = '') => chips.append(el('span', `repo-chip ${cls}`, text));
  const branch = l?.branch || g?.branch; if (branch) chip(`⎇ ${branch}`);
  if (l) {
    if (l.ahead) chip(`↑${l.ahead}`, 'warn');
    if (l.behind) chip(`↓${l.behind}`, 'warn');
    chip(l.changed ? `${l.changed} changed` : 'clean', l.changed ? 'warn' : 'ok');
  }
  if (g?.private) chip('private'); if (g?.fork) chip('fork'); if (g?.archived) chip('archived', 'warn');
  if (g?.license) chip(g.license);
  if (!g && !card.github_error && l) chip('local only');
  if (chips.childElementCount) body.append(chips);
  if (g) {
    const stats = el('div', 'repo-stats');
    const stat = (n, label) => { const s = el('span', 'repo-stat'); s.append(el('b', '', fmtCount(n)), ` ${label}`); stats.append(s); };
    stat(g.stars, g.stars === 1 ? 'star' : 'stars'); stat(g.forks, g.forks === 1 ? 'fork' : 'forks'); stat(g.issues, g.issues === 1 ? 'open issue' : 'open issues');
    if (g.pushed_at) stats.append(el('span', 'repo-stat dim', `pushed ${agoShort(g.pushed_at)}`));
    body.append(stats);
  } else if (l) body.append(el('div', 'repo-stats', `${l.commits_total} commits · ${l.commits_week} this week`));
  if (card.github_error) body.append(el('div', 'caption repo-warn', `GitHub: ${card.github_error}`));
  if (Array.isArray(card.langs) && card.langs.length) {
    const bar = el('div', 'repo-langbar'), legend = el('div', 'repo-langs');
    for (const x of card.langs) {
      const seg = el('span'); seg.style.width = `${Math.max(1.5, x.value * 100)}%`; seg.style.background = langColor(x.label); seg.title = `${x.label} ${Math.round(x.value * 100)}%`; bar.append(seg);
    }
    for (const x of card.langs.slice(0, full ? 5 : 3)) { const it = el('span', 'repo-lang'); const dot = el('i'); dot.style.background = langColor(x.label); it.append(dot, `${x.label} ${Math.round(x.value * 100)}%`); legend.append(it); }
    body.append(bar, legend);
  }
  const commits = Array.isArray(card.recent) ? card.recent.slice(0, full ? 5 : 1) : [];
  if (commits.length) {
    const box = el('div', 'repo-commits');
    if (full) box.append(el('div', 'repo-head', 'RECENT COMMITS'));
    for (const c of commits) { const row = el('div', 'repo-commit'); row.append(el('span', 'repo-msg', c.msg || '(no message)'), el('span', 'repo-when', [agoShort(c.at), c.author].filter(Boolean).join(' · '))); box.append(row); }
    body.append(box);
  }
  if (full && g?.topics?.length) { const t = el('div', 'repo-chips'); for (const x of g.topics) t.append(el('span', 'repo-chip topic', x)); body.append(t); }
  const foot = el('div', 'repo-foot');
  const url = safeUrl(g?.url); if (url) foot.append(extLink(url, 'src-link', 'GITHUB ↗'));
  const home = safeUrl(g?.homepage); if (full && home) foot.append(extLink(home, 'src-link', `${hostOf(home).toUpperCase()} ↗`));
  const refresh = el('button', 'btn small repo-refresh', 'REFRESH'); refresh.type = 'button';
  refresh.addEventListener('pointerdown', (e) => e.stopPropagation());
  refresh.addEventListener('click', async (e) => {
    e.stopPropagation(); refresh.disabled = true; refresh.textContent = 'REFRESHING…';
    try { await request('POST', '/api/repos/cards', { project: card.ref, board: card.board }); }
    catch (err) { refresh.textContent = 'FAILED'; refresh.title = err.message; setTimeout(() => { refresh.disabled = false; refresh.textContent = 'REFRESH'; }, 2500); }
  });
  foot.append(el('span', 'repo-updated', `updated ${agoShort(card.updated_at)}`), refresh);
  body.append(foot);
}
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n || 0} B`);

// A page with a folded corner and the extension on it; colour from the file type (tokens.css).
function fileIcon(card) {
  const s = svgEl('svg', { viewBox: '0 0 40 48', class: 'file-icon', 'aria-hidden': 'true' });
  s.append(svgEl('path', { class: 'fi-page', d: 'M5 2h21l11 11v31a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z' }), svgEl('path', { class: 'fi-fold', d: 'M26 2v11h11' }));
  const t = svgEl('text', { class: 'fi-ext', x: '20', y: '36' }); t.textContent = String(card.ext || 'txt').slice(0, 4).toUpperCase();
  s.append(t);
  return s;
}

// Full view: the whole file as plain text (JSON pretty-printed), with a download button.
const fileText = new Map(); // card id -> Promise<text>, while the card exists
const SHOW_CHARS = 200_000;
function renderFileFull(card, body) {
  const pre = el('pre', 'file-full', 'Loading…');
  const dl = el('button', 'btn small', 'DOWNLOAD'); dl.type = 'button'; dl.disabled = true;
  const bar = el('div', 'file-actions'); bar.append(dl);
  body.append(pre, bar);
  if (!fileText.has(card.id)) fileText.set(card.id, request('GET', `/api/files/${encodeURIComponent(card.id)}`).then((d) => String(d.text ?? '')));
  fileText.get(card.id).then((text) => {
    let shown = text;
    if (card.ftype === 'json') { try { shown = JSON.stringify(JSON.parse(text), null, 2); } catch { /* show as is */ } }
    pre.textContent = shown.length > SHOW_CHARS ? `${shown.slice(0, SHOW_CHARS)}\n\n[showing the first ${SHOW_CHARS.toLocaleString()} characters; download for the rest]` : shown;
    dl.disabled = false;
    dl.onclick = () => { // a text/plain blob saved under the file's name: never opened as a page
      const a = el('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = card.name || 'file.txt';
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    };
  }).catch((err) => { fileText.delete(card.id); pre.textContent = `Could not load the file: ${err.message}`; });
}

// Searchable text of a card, for "does it name this file?".
const textOf = (c) => [c.title, c.value, c.caption, c.body, c.summary, c.text, c.source, c.author, c.unit,
  ...(c.items || []).map((i) => i?.label ?? i?.text), ...(c.links || []).map((l) => l?.title), ...(c.points || []).map((p) => p?.label)]
  .filter((v) => v != null && v !== '').join('\n').toLowerCase();
// [{ from: file id, to: card id, how: uses | mentions }] among these cards
function fileLinks(list) {
  const fileCards = list.filter((c) => c.kind === 'file'); if (!fileCards.length) return [];
  const out = [];
  for (const c of list) {
    if (c.kind === 'file') continue;
    let text = null;
    for (const f of fileCards) {
      if (Array.isArray(c.uses) && c.uses.includes(f.id)) out.push({ from: f.id, to: c.id, how: 'uses' });
      else if (String(f.name || '').length >= 3 && (text ??= textOf(c)).includes(String(f.name).toLowerCase())) out.push({ from: f.id, to: c.id, how: 'mentions' });
    }
  }
  return out;
}
// In a card's full view: the cards made from this file, or the files this card uses. Tap to open.
function linkedList(card) {
  const edges = fileLinks([...cards.values()].map((c) => c.data)).filter((e) => e.from === card.id || e.to === card.id);
  if (!edges.length) return null;
  const box = el('div', 'file-links');
  box.append(el('div', 'file-links-label', card.kind === 'file' ? 'USED BY' : 'FILES'));
  for (const e of edges) {
    const other = cards.get(e.from === card.id ? e.to : e.from)?.data; if (!other) continue;
    const b = el('button', `file-link ${e.how}`, other.title || other.kind); b.type = 'button';
    b.title = e.how === 'uses' ? 'Made from this file' : 'Mentions this file';
    b.addEventListener('click', () => openFocus(other.id));
    box.append(b);
  }
  return box;
}

// The lines: one SVG behind the cards, in board (scroll) coordinates, redrawn on the next frame
// whenever a card moves, and every frame for `ms` while something animates.
const linkLayer = svgEl('svg', { id: 'links', 'aria-hidden': 'true' });
board.prepend(linkLayer);
let linkFrame = 0, linkUntil = 0, hotId = null;
function scheduleLinks(ms = 0) {
  linkUntil = Math.max(linkUntil, performance.now() + ms);
  if (!linkFrame) linkFrame = requestAnimationFrame(drawLinks);
}
// Where the line from a box's centre towards (tx, ty) leaves the box.
function exitPoint(b, tx, ty) {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, dx = tx - cx, dy = ty - cy;
  const s = Math.min(dx ? Math.abs(b.w / 2 / dx) : Infinity, dy ? Math.abs(b.h / 2 / dy) : Infinity);
  return { x: cx + dx * s, y: cy + dy * s, s };
}
// Which cards are linked changes only when cards change (syncArrange clears this), not per
// frame: recomputing it every frame (every card's text against every file name) made busy
// boards lag while anything animated.
let linkEdges = null;
function drawLinks() {
  linkFrame = 0;
  const edges = linkEdges ??= fileLinks([...cards.values()].filter((c) => !c.el.hidden).map((c) => c.data));
  if (!edges.length) { if (linkLayer.firstChild) linkLayer.replaceChildren(); return; } // nothing to follow: no per-frame work
  const parts = [];
  if (edges.length) {
    const br = board.getBoundingClientRect(), boxes = new Map();
    const box = (id) => {
      if (!boxes.has(id)) { const r = cards.get(id).el.getBoundingClientRect(); boxes.set(id, { x: r.left - br.left + board.scrollLeft, y: r.top - br.top + board.scrollTop, w: r.width, h: r.height }); }
      return boxes.get(id);
    };
    for (const e of edges) {
      const f = cards.get(e.from), t = cards.get(e.to), a = box(e.from), b = box(e.to);
      const p = exitPoint(a, b.x + b.w / 2, b.y + b.h / 2), q = exitPoint(b, a.x + a.w / 2, a.y + a.h / 2);
      if (p.s >= 1 || q.s >= 1) continue; // overlapping cards: nothing to draw between them
      const dx = q.x - p.x, dy = q.y - p.y, len = Math.hypot(dx, dy) || 1, bow = Math.min(60, len * 0.12);
      const mx = (p.x + q.x) / 2 - (dy / len) * bow, my = (p.y + q.y) / 2 + (dx / len) * bow; // a gentle curve
      const cls = `link ${e.how}${hotId && (hotId === e.from || hotId === e.to) ? ' hot' : ''}${f.el.classList.contains('behind') || t.el.classList.contains('behind') ? ' dim' : ''}`;
      const g = svgEl('g', { class: cls, 'data-ftype': f.data.ftype || 'text' });
      g.append(svgEl('path', { d: `M${p.x.toFixed(1)} ${p.y.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${q.x.toFixed(1)} ${q.y.toFixed(1)}` }),
        svgEl('circle', { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: '3.5' }), svgEl('circle', { cx: q.x.toFixed(1), cy: q.y.toFixed(1), r: '3.5' }));
      parts.push(g);
    }
  }
  linkLayer.replaceChildren(...parts);
  if (performance.now() < linkUntil) linkFrame = requestAnimationFrame(drawLinks);
}
// Anything that animates a card (arrange, hover tilt, entry) keeps the lines following it.
board.addEventListener('transitionrun', () => scheduleLinks(700));
board.addEventListener('animationstart', () => scheduleLinks(900));
board.addEventListener('load', () => scheduleLinks(), true); // an image changed a card's height
board.addEventListener('scroll', () => scheduleLinks(), { passive: true });
// Hovering a card lights up its lines.
board.addEventListener('pointerover', (e) => { const id = e.target.closest?.('.card')?.dataset.id || null; if (id !== hotId) { hotId = id; scheduleLinks(); } });
board.addEventListener('pointerleave', () => { if (hotId) { hotId = null; scheduleLinks(); } });

// Upload: the FILE button, or drop files anywhere on the board panel (they land where dropped).
const fileInput = $('#file-input'), boardPanel = $('#board-panel');
$('#file-open').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { uploadFiles([...fileInput.files]); fileInput.value = ''; });
async function uploadFiles(list, at = null) {
  let k = 0;
  for (const f of list) {
    const id = `upload-${Date.now()}-${k}`;
    if (f.size > MAX_FILE) { upsertActivity({ id, text: `${f.name}: files can be at most 1 MB`, status: 'error' }); continue; }
    upsertActivity({ id, text: `Adding ${f.name}`, status: 'running' });
    try {
      const res = await fetch(`/api/files?name=${encodeURIComponent(f.name)}&board=${encodeURIComponent(activeBoard)}`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/octet-stream' }, body: f });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      upsertActivity({ id, text: `Added ${f.name}`, status: 'done' });
      const c = cards.get(data.card?.id);
      if (c && at && !c.el.hidden) { // put it where it was dropped (fanned out a little for several files)
        setPos(c, clamp(at.x - c.el.offsetWidth / 2 + k * 24, 0, Math.max(0, board.clientWidth - c.el.offsetWidth)), Math.max(0, at.y - 30 + k * 24));
        savePos(); applyPos(c);
      }
      k++;
    } catch (err) { upsertActivity({ id, text: `${f.name}: ${err.message}`, status: 'error' }); }
  }
}
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
let dropDepth = 0;
const endDrop = () => { dropDepth = 0; boardPanel.classList.remove('file-over'); };
boardPanel.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dropDepth++; boardPanel.classList.add('file-over'); });
boardPanel.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
boardPanel.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dropDepth <= 0) endDrop(); });
boardPanel.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); endDrop();
  const r = board.getBoundingClientRect();
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  uploadFiles([...e.dataTransfer.files], inside ? { x: e.clientX - r.left, y: e.clientY - r.top + board.scrollTop } : null);
});
// A file dropped anywhere else must not make the browser navigate away from the HUD.
addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', (e) => { if (hasFiles(e)) { e.preventDefault(); endDrop(); } });

// ---- cards -----------------------------------------------------------
const cards = new Map();            // id -> { el, data }
const POS_KEY = 'obelisk.pos';
let positions = {};
try { positions = JSON.parse(localStorage.getItem(POS_KEY) || '{}'); } catch { /* ignore */ }
const savePos = () => localStorage.setItem(POS_KEY, JSON.stringify(positions));
let zTop = 1, enterIndex = 0;

// Phones: the board is one scrolling column (no free positions, no 3D ring). Each board's card
// order is kept per device; hold a card to move it up or down, or onto another board's tab.
const phoneMQ = matchMedia('(max-width: 760px)');
const isStack = () => phoneMQ.matches;
const STACK_KEY = 'obelisk.stack';
let stackOrder = {};
try { stackOrder = JSON.parse(localStorage.getItem(STACK_KEY) || '{}'); } catch { /* ignore */ }
const saveStack = () => localStorage.setItem(STACK_KEY, JSON.stringify(stackOrder));
let lastNew = { id: null, at: 0 }; // cards that arrive together (a research report) keep their order

// Live cards tick locally against the core's clock (skew measured at each snapshot).
let skew = 0;
const nowMs = () => Date.now() + skew;
const tickers = new Map(); // card node -> tick(now, node)
// act(null) only re-draws the card (e.g. entering edit mode); every real change goes to the core.
const cardAction = (id, action, opts) => request('POST', `/api/cards/${encodeURIComponent(id)}/action`, { action, ...opts }).catch(() => {});

function fillCard(node, card, full = false) {
  node.dataset.kind = card.kind;
  if (card.kind === 'file') node.dataset.ftype = card.ftype || 'text'; else delete node.dataset.ftype;
  node.classList.remove('tone-idle', 'tone-ok', 'tone-error', 'ringing', 'paused'); delete node.dataset.tone;
  node.classList.toggle('tone-busy', card.kind === 'loading');
  tickers.delete(node);
  const head = el('header', 'card-head');
  const redundant = String(card.title || '').toLowerCase().includes(card.kind);
  const tag = { todo: 'list', thread: 'reddit', sysmon: 'system', repo: 'project', doc: 'claude doc' }[card.kind] || card.kind;
  head.append(el('span', 'card-title', card.title || card.kind), card.placeholder ? el('span', 'card-tag mock', 'MOCK') : el('span', 'card-tag', redundant || String(card.title || '').toLowerCase().includes(tag) ? '' : tag));
  const body = el('div', 'card-body');
  node.classList.forEach((c) => c.startsWith('kind-') && node.classList.remove(c));
  node.classList.add(`kind-${card.kind}`);

  switch (card.kind) {
    case 'stat': {
      const text = String(card.value ?? '');
      const v = el('div', `stat-val${text.length > 14 ? ' len-l' : text.length > 7 ? ' len-m' : ''}`, text);
      if (card.unit) v.append(el('span', 'stat-unit', String(card.unit)));
      body.append(v);
      if (card.caption) body.append(el('div', 'caption', String(card.caption)));
      { const s = sourceLink(card.source_url); if (s) body.append(s); }
      break;
    }
    case 'bars':
      for (const it of Array.isArray(card.items) ? card.items : []) {
        const v = clamp(Number(it.value) || 0, 0, 1);
        const row = el('div', 'bar-row');
        const lbl = el('div', 'lbl'); lbl.append(el('span', '', String(it.label ?? '')), el('span', '', `${Math.round(v * 100)}%`));
        const track = el('div', 'bar-track'), fill = el('div', 'bar-fill');
        fill.style.setProperty('--w', `${v * 100}%`);
        track.append(fill); row.append(lbl, track); body.append(row);
      }
      break;
    case 'article':
      body.append(el('div', 'article-body', String(card.body ?? '')));
      if (card.source) body.append(el('div', 'article-src', String(card.source)));
      { const s = sourceLink(card.source_url); if (s) body.append(s); }
      break;
    case 'quote': {
      body.append(el('blockquote', 'quote-text', `\u201c${card.text}\u201d`));
      if (card.author || card.role) { const who = el('div', 'quote-by'); who.append(el('span', 'quote-author', card.author || ''), card.role ? el('span', 'quote-role', card.role) : ''); body.append(who); }
      const s = sourceLink(card.source_url); if (s) body.append(s);
      break;
    }
    case 'video': {
      const href = safeUrl(card.href);
      if (card.yt && /^[\w-]{11}$/.test(card.yt)) {
        if (full) {
          const frame = el('iframe', 'video-frame');
          frame.src = `https://www.youtube-nocookie.com/embed/${card.yt}?autoplay=1&rel=0&playsinline=1`;
          frame.title = card.title || 'Video'; frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen'; frame.allowFullscreen = true;
          frame.referrerPolicy = 'strict-origin-when-cross-origin';
          body.append(frame);
        } else {
          const thumb = el('div', 'video-thumb');
          const img = el('img'); img.src = `https://i.ytimg.com/vi/${card.yt}/hqdefault.jpg`; img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.draggable = false;
          thumb.append(img, el('span', 'video-play', '\u25b6'));
          body.append(thumb);
        }
      }
      if (card.channel) body.append(el('div', 'caption', card.channel));
      if (href) body.append(extLink(href, 'src-link', `${card.yt ? 'OPEN ON YOUTUBE' : hostOf(href).toUpperCase()} \u2197`));
      break;
    }
    case 'sources': {
      const list = el('ol', 'src-list');
      for (const l of card.links || []) {
        const href = safeUrl(l.href); if (!href) continue;
        const li = el('li'); li.append(extLink(href, 'src-title', l.title || hostOf(href)), el('span', 'src-host', hostOf(href)));
        list.append(li);
      }
      body.append(list);
      break;
    }
    case 'thread': { // a Reddit thread found by research: what people there say
      const href = safeUrl(card.href);
      const meta = el('div', 'thread-meta');
      meta.append(el('span', 'thread-sub', `r/${card.sub || 'reddit'}`));
      if (card.comments) meta.append(el('span', 'thread-count', String(card.comments)));
      body.append(meta);
      if (card.summary) body.append(el('div', 'thread-sum', String(card.summary)));
      if (Array.isArray(card.top) && card.top.length) {
        body.append(el('div', 'thread-head', 'TOP COMMENTS'));
        const ul = el('ul', 'thread-points');
        for (const t of card.top) ul.append(el('li', '', String(t)));
        body.append(ul);
      }
      if (href) body.append(extLink(href, 'src-link', 'OPEN ON REDDIT ↗'));
      break;
    }
    case 'chart':
      renderChart(card, body, full);
      if (card.caption) body.append(el('div', 'caption', card.caption));
      { const s = sourceLink(card.source_url); if (s) body.append(s); }
      break;
    case 'media': {
      const src = safeUrl(card.src);
      if (src) {
        const img = el('img', 'media-img'); img.src = src; img.alt = String(card.caption || card.title || '');
        img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.draggable = false;
        body.append(img);
      }
      if (card.caption) body.append(el('div', 'caption', String(card.caption)));
      break;
    }
    case 'link': {
      const href = safeUrl(card.href);
      if (href) {
        const a = el('a', 'link-a', new URL(href).host); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
        body.append(a);
      }
      if (card.summary) body.append(el('div', 'caption', String(card.summary)));
      break;
    }
    case 'sysmon': renderSys(body, card); break;
    case 'repo': renderRepo(body, card, full); break;
    case 'doc': renderDoc(body, card, full); break;
    case 'loading':
      body.append(el('div', 'sk'), el('div', 'sk'), el('div', 'sk'));
      if (card.body) body.append(el('div', 'loading-steps', card.body));
      break;
    case 'file': {
      const top = el('div', 'file-top'), meta = el('div', 'file-meta');
      meta.append(el('div', 'file-info', `${String(card.ftype || 'text').toUpperCase()} · ${fmtSize(card.size)} · ${card.lines || 0} line${card.lines === 1 ? '' : 's'}`));
      if (card.summary) meta.append(el('div', 'file-sum', card.summary));
      top.append(fileIcon(card), meta); body.append(top);
      if (full) renderFileFull(card, body);
      else if (card.preview) body.append(el('pre', 'file-preview', String(card.preview).split('\n').slice(0, 6).join('\n')));
      break;
    }
    default: {
      const act = (action, opts) => { if (action) return cardAction(card.id, action, opts); redraw(card.id); return Promise.resolve(); };
      const live = LIVE_KINDS.has(card.kind) && renderLive(card, body, act, full);
      if (live) { tickers.set(node, live.tick); live.tick(nowMs(), node); }
      else body.append(el('div', 'caption', 'This page is older than the core: reload to show this card.'));
    }
  }
  if (full) { const rel = linkedList(card); if (rel) body.append(rel); }
  const x = el('button', 'card-x', '\u00d7'); x.type = 'button'; x.setAttribute('aria-label', 'Remove card');
  x.addEventListener('click', (e) => { e.stopPropagation(); request('DELETE', `/api/cards/${encodeURIComponent(card.id)}`).catch(() => {}); });
  head.append(x);
  const keep = keepField(node);
  if (full) node.replaceChildren(head, body);
  else {
    const grip = el('span', 'card-resize'); grip.title = 'Drag to resize. Double-click to reset.'; grip.setAttribute('aria-hidden', 'true');
    node.replaceChildren(head, body, grip);
  }
  restoreField(node, keep);
  if (!full) requestAnimationFrame(() => fitBody(node));
}

// A position is { x: 0..1 of the free width, a: angle around the orb (ring boards), py: px from
// the top }. Width follows the screen; height does not, so a full board scrolls instead of piling up.
function applyPos(c) {
  if (isStack()) return stackPlace(c);
  const p = positions[c.data.id]; if (!p) return;
  scheduleLinks();
  applySize(c.el, p);
  if (p.py == null) p.py = (p.y || 0) * Math.max(0, board.clientHeight - c.el.offsetHeight); // older saved format
  if (isRing()) {
    if (p.a == null) p.a = angleAt(c, (p.x || 0) * Math.max(0, board.clientWidth - c.el.offsetWidth));
    return ringPlace(c);
  }
  flatStyle(c.el);
  c.el.style.left = `${p.x * Math.max(0, board.clientWidth - c.el.offsetWidth)}px`;
  c.el.style.top = `${p.py}px`;
}
// Stack (phone) layout: the card's place in the column comes from its board's order list.
const stackList = (b = activeBoard) => (stackOrder[b] ||= []);
function stackPlace(c) {
  const list = stackList(boardOf(c.data));
  let i = list.indexOf(c.data.id);
  if (i < 0) { list.push(c.data.id); i = list.length - 1; saveStack(); }
  flatStyle(c.el);
  const s = c.el.style; s.left = ''; s.top = ''; s.width = ''; s.height = '';
  c.el.classList.remove('sized');
  s.order = String(i);
  scheduleLinks();
}
// A new card goes on top, or just after the card that arrived a moment before it.
function stackAdd(c) {
  const id = c.data.id;
  if (stackList(boardOf(c.data)).includes(id)) return stackPlace(c);
  for (const b of Object.keys(stackOrder)) stackOrder[b] = stackOrder[b].filter((x) => x !== id); // moved from another board
  const list = stackList(boardOf(c.data));
  const now = performance.now(), after = now - lastNew.at < 3000 ? list.indexOf(lastNew.id) : -1;
  list.splice(after + 1, 0, id);
  stackOrder[boardOf(c.data)] = list; saveStack();
  lastNew = { id, at: now };
  list.forEach((x, i) => { const o = cards.get(x); if (o) o.el.style.order = String(i); });
  stackPlace(c);
}
const setPos = (c, left, top) => {
  const o = positions[c.data.id] || {};
  positions[c.data.id] = { ...o, x: left / Math.max(1, board.clientWidth - c.el.offsetWidth), py: Math.max(0, top), ...(isRing() ? { a: angleAt(c, left) } : {}) };
};

// ---- ring boards: cards on a cylinder around the orb. Drag empty space sideways to spin. ----
// yaw is the angle facing the viewer (per board, per device). A card at angle a sits at
// a - yaw: in front at 0, at the sides near +-90deg, behind the orb near 180deg (dim, blurred).
const YAW_KEY = 'obelisk.yaw';
let yaws = {};
try { yaws = JSON.parse(localStorage.getItem(YAW_KEY) || '{}'); } catch { /* ignore */ }
let yaw = 0, ringFrame = 0;
const isRing = () => !isStack() && (boardList.find((b) => b.id === activeBoard)?.mode || 'ring') === 'ring';
const ringR = () => clamp((board.clientWidth - 270) / 2, 150, 900); // a card at the side still fits on the board
const norm = (a) => Math.atan2(Math.sin(a), Math.cos(a));
// The angle that puts a card's centre at this left offset (front half of the ring).
const angleAt = (c, left) => yaw + Math.asin(clamp((left + c.el.offsetWidth / 2 - board.clientWidth / 2) / ringR(), -1, 1));
function ringPlace(c) {
  if (c.el.classList.contains('dragging')) return;
  scheduleLinks();
  const p = positions[c.data.id], R = ringR(), al = norm(p.a - yaw), cos = Math.cos(al), sin = Math.sin(al);
  const s = c.el.style;
  s.left = `${board.clientWidth / 2 + R * sin - c.el.offsetWidth / 2}px`;
  s.top = `${p.py}px`;
  s.setProperty('--tz', `${((cos - 1) * R * 0.9).toFixed(1)}px`);
  s.setProperty('--ry', `${(-sin * 22).toFixed(1)}deg`);
  s.opacity = cos < 0 ? (0.28 + 0.72 * (1 + cos)).toFixed(2) : '';
  s.filter = cos < -0.3 ? `blur(${((-cos - 0.3) * 3).toFixed(1)}px)` : '';
  s.zIndex = String(500 + Math.round(cos * 400));
  c.el.classList.toggle('behind', cos < -0.15); // behind the orb: not clickable until spun round
}
function flatStyle(node) {
  const s = node.style; s.removeProperty('--tz'); s.removeProperty('--ry'); s.opacity = ''; s.filter = '';
  node.classList.remove('behind');
}
function setYaw(v, save = false) {
  yaw = v; yaws[activeBoard] = v;
  bgOrb.setYaw(-v);
  if (!ringFrame) ringFrame = requestAnimationFrame(() => { ringFrame = 0; for (const c of cards.values()) if (!c.el.hidden && positions[c.data.id]?.a != null) ringPlace(c); });
  if (save) localStorage.setItem(YAW_KEY, JSON.stringify(yaws));
}
// Animate the view to an angle (shortest way round).
let spinAnim = 0;
function spinTo(target) {
  cancelAnimationFrame(spinAnim);
  const from = yaw, delta = norm(target - from), t0 = performance.now(), dur = 420;
  board.classList.add('spinning');
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur), e = 1 - (1 - k) ** 3;
    setYaw(from + delta * e, k === 1);
    if (k < 1) spinAnim = requestAnimationFrame(step); else board.classList.remove('spinning');
  };
  spinAnim = requestAnimationFrame(step);
}
// Drag empty space to spin, with a little momentum when let go.
let spinDrag = null;
board.addEventListener('pointerdown', (e) => {
  if (!isRing() || e.button > 0 || e.target.closest('.card')) return;
  cancelAnimationFrame(spinAnim);
  spinDrag = { x: e.clientX, y: e.clientY, yaw0: yaw, lastX: e.clientX, lastT: performance.now(), v: 0, moved: false, id: e.pointerId };
});
board.addEventListener('pointermove', (e) => {
  if (!spinDrag || e.pointerId !== spinDrag.id) return;
  const dx = e.clientX - spinDrag.x;
  if (!spinDrag.moved) {
    if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(e.clientY - spinDrag.y)) return; // vertical: let the board scroll
    spinDrag.moved = true; board.classList.add('spinning'); board.setPointerCapture(e.pointerId);
  }
  const now = performance.now(), dt = Math.max(1, now - spinDrag.lastT);
  spinDrag.v = 0.7 * spinDrag.v + 0.3 * (-(e.clientX - spinDrag.lastX) / ringR() / dt);
  spinDrag.lastX = e.clientX; spinDrag.lastT = now;
  setYaw(spinDrag.yaw0 - dx / ringR());
});
const endSpin = (e) => {
  if (!spinDrag || e.pointerId !== spinDrag.id) return;
  const { moved } = spinDrag; let v = spinDrag.v; spinDrag = null;
  if (!moved) return;
  let last = performance.now();
  const coast = (now) => { // momentum
    const dt = now - last; last = now; v *= 0.94 ** (dt / 16);
    setYaw(yaw + v * dt);
    if (Math.abs(v) > 0.00004) spinAnim = requestAnimationFrame(coast); else { board.classList.remove('spinning'); setYaw(yaw, true); }
  };
  spinAnim = requestAnimationFrame(coast);
};
board.addEventListener('pointerup', endSpin);
board.addEventListener('pointercancel', endSpin);
// Trackpad sideways swipe or Shift+wheel spins; plain vertical wheel scrolls.
board.addEventListener('wheel', (e) => {
  if (!isRing()) return;
  const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
  if (!dx) return;
  e.preventDefault(); cancelAnimationFrame(spinAnim); setYaw(yaw + dx / ringR(), true);
}, { passive: false });
// Arrow keys turn the ring by one card.
addEventListener('keydown', (e) => {
  if (!isRing() || focusedId || app.dataset.view !== 'board' || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  e.preventDefault(); spinTo(yaw + (e.key === 'ArrowRight' ? 1 : -1) * (260 / ringR()));
});

// ---- card sizes: { w, h } in px, saved with the position (per device). No size = the default. ----
const MIN_W = 150, MIN_H = 90;
function applySize(node, p) {
  const w = p?.w ? Math.min(p.w, board.clientWidth) : 0;
  node.style.width = w ? `${w}px` : '';
  node.style.height = p?.h ? `${p.h}px` : '';
  node.classList.toggle('sized', !!p?.h);
  fitBody(node);
}
// A card made shorter than its content scrolls inside; on touch it is then dragged by its title bar.
function fitBody(node) {
  const body = node.querySelector(':scope > .card-body'); if (!body) return;
  body.classList.toggle('scrolls', node.classList.contains('sized') && body.scrollHeight > body.clientHeight + 1);
}

// Scatter, don't grid: sample candidates in the visible part of the board, keep the one overlapping least.
function place(c) {
  if (isStack()) return stackAdd(c);
  const W = board.clientWidth, H = board.clientHeight, w = c.el.offsetWidth, h = c.el.offsetHeight;
  const maxX = Math.max(0, W - w), maxY = Math.max(0, H - h), top = board.scrollTop;
  // ring: only the front arc (where the viewer is looking) and only the cards in it count
  const ring = isRing(), arc = ring ? Math.min(maxX / 2, ringR() * Math.sin(0.8)) : maxX / 2;
  const r = rng(hash(c.data.id) ^ cards.size);
  const others = [...cards.values()].filter((o) => o !== c && !o.el.hidden && !o.el.classList.contains('behind') && o.el.style.left).map((o) => ({ x: o.el.offsetLeft, y: o.el.offsetTop, w: o.el.offsetWidth, h: o.el.offsetHeight }));
  let best = null;
  for (let i = 0; i < 60; i++) {
    const spread = Math.min(1, 0.2 + i / 30); // start near the centre, widen the search as it fails
    const x = clamp(maxX / 2 + (r() - 0.5) * 2 * arc * spread, 0, maxX), y = top + maxY * clamp(0.5 + (r() - 0.5) * spread, 0, 1);
    const overlap = others.reduce((s, o) => s + Math.max(0, Math.min(x + w, o.x + o.w) - Math.max(x, o.x)) * Math.max(0, Math.min(y + h, o.y + o.h) - Math.max(y, o.y)), 0);
    const score = overlap + 0.002 * ((x - maxX / 2) ** 2 + (y - top - maxY / 2) ** 2); // overlap dominates; distance breaks ties
    if (!best || score < best.score) best = { x, y, score };
    if (overlap === 0 && i >= 6) break;
  }
  setPos(c, best.x, best.y);
  savePos();
  applyPos(c);
}

function upsertCard(card) {
  let c = cards.get(card.id);
  const isNew = !c;
  if (isNew) {
    const node = el('article', 'card');
    const r = rng(hash(card.id));
    node.style.setProperty('--kx', (r() * 2 - 1).toFixed(2));
    node.style.setProperty('--ky', (r() * 2 - 1).toFixed(2));
    node.style.setProperty('--kz', (r() * 2 - 1).toFixed(2));
    node.style.setProperty('--i', String(enterIndex++ % 8));
    node.style.zIndex = String(++zTop);
    node.dataset.id = card.id;
    c = { el: node, data: card };
    cards.set(card.id, c);
    board.append(node);
  }
  c.data = card;
  fillCard(c.el, card);
  const onBoard = boardOf(card) === activeBoard;
  c.el.hidden = !onBoard;
  if (onBoard) { if (positions[card.id]) applyPos(c); else place(c); }
  if (!isNew && !LIVE_KINDS.has(card.kind)) { c.el.classList.remove('resolved'); void c.el.offsetWidth; c.el.classList.add('resolved'); }
  if (focusedId === card.id) renderFocus();
  syncArrange();
  scheduleLinks(900); // its entry animation moves it; a new card may also be a new link end
}
// One clock for every live card on screen. While a finished timer is unacknowledged
// (and for at most a minute), chime every few seconds on this screen.
let lastChime = 0;
setInterval(() => {
  const now = nowMs();
  for (const [node, tick] of tickers) node.isConnected ? tick(now, node) : tickers.delete(node);
  const ringing = new Set([...cards.values()].filter((c) => isRinging(c.data, now)).map((c) => boardOf(c.data)));
  for (const [id, t] of boardTabs) t.classList.toggle('ringing', ringing.has(id) && id !== activeBoard);
  if (now - lastChime > 3000 && ringing.size) { lastChime = now; chime(); navigator.vibrate?.([180, 90, 180]); }
}, 100);
const announced = new Set();
function onAlert({ id, text }) {
  lastChime = nowMs(); chime(); navigator.vibrate?.([180, 90, 180]);
  if (!announced.has(id + text)) { announced.add(id + text); voice.announce(text); }
}

// Tidy the visible cards into centred columns: each card (in reading order) drops into the
// shortest column, which packs cards of different heights better than rows.
// byArrival: keep the order the cards arrived in (a research report's order) instead of reading order.
// only: lay out just these cards (new results) in their own block below the board's other cards.
function arrange(byArrival = false, only = null) {
  if (isStack()) return; // a column is already tidy
  let list = [...cards.values()].filter((c) => !c.el.hidden);
  let below = null;
  if (only) {
    const rest = list.filter((c) => !only.has(c.data.id));
    list = list.filter((c) => only.has(c.data.id));
    if (rest.length) below = Math.max(...rest.map((c) => c.el.offsetTop + c.el.offsetHeight)) + 36;
  }
  if (byArrival !== true) list.sort((a, b) => (a.el.offsetTop - b.el.offsetTop) || (a.el.offsetLeft - b.el.offsetLeft));
  if (!list.length) return;
  if (isRing()) return arrangeRing(list, only);
  const W = board.clientWidth, H = board.clientHeight, gap = 20;
  const cw = Math.max(...list.map((c) => c.el.offsetWidth));
  const cols = Math.max(1, Math.min(list.length, Math.floor((W - gap) / (cw + gap))));
  const left = Math.max(0, (W - (cols * cw + (cols - 1) * gap)) / 2);
  const heights = new Array(cols).fill(0), slots = [];
  for (const c of list) {
    const i = heights.indexOf(Math.min(...heights));
    slots.push({ c, x: left + i * (cw + gap) + (cw - c.el.offsetWidth) / 2, y: heights[i] });
    heights[i] += c.el.offsetHeight + gap;
  }
  const top = below ?? Math.max(gap, (H - (Math.max(...heights) - gap)) / 2); // centred when it fits, else from the top (the board scrolls)
  board.classList.add('arranging');
  for (const { c, x, y } of slots) {
    setPos(c, x, top + y);
    applyPos(c);
  }
  savePos();
  // scroll once the cards have finished moving (until then the board is not yet tall enough)
  setTimeout(() => { board.classList.remove('arranging'); board.scrollTo({ top: below == null ? 0 : Math.max(0, top - 24), behavior: 'smooth' }); }, 620);
}
// Ring: columns spaced one card apart around the orb, the first in front of the viewer, then
// alternately right and left, so a few cards sit in view and many wrap all the way round.
function arrangeRing(list, only) {
  const H = board.clientHeight, gap = 20, R = ringR();
  const cw = Math.max(...list.map((c) => c.el.offsetWidth)), step = ((cw + gap) * 1.1) / R;
  const cols = Math.max(1, Math.min(list.length, Math.floor((2 * Math.PI) / step)));
  const order = [0]; for (let k = 1; order.length < cols; k++) { order.push(k); if (order.length < cols) order.push(-k); }
  let below = null;
  if (only) { // new results: below whatever is already in the front arc
    const front = [...cards.values()].filter((c) => !c.el.hidden && !only.has(c.data.id) && positions[c.data.id]?.a != null && Math.abs(norm(positions[c.data.id].a - yaw)) < step * (cols / 2 + 0.5));
    if (front.length) below = Math.max(...front.map((c) => c.el.offsetTop + c.el.offsetHeight)) + 36;
  }
  const heights = new Array(cols).fill(0), slots = [];
  for (const c of list) {
    const i = heights.indexOf(Math.min(...heights));
    slots.push({ c, a: yaw + order[i] * step, y: heights[i] });
    heights[i] += c.el.offsetHeight + gap;
  }
  const top = below ?? Math.max(gap, (H - (Math.max(...heights) - gap)) / 2);
  board.classList.add('arranging');
  for (const { c, a, y } of slots) { positions[c.data.id] = { ...(positions[c.data.id] || {}), a, py: top + y }; applyPos(c); }
  savePos();
  setTimeout(() => { board.classList.remove('arranging'); board.scrollTo({ top: below == null ? 0 : Math.max(0, top - 24), behavior: 'smooth' }); }, 620);
}
const arrangeBtn = $('#arrange');
arrangeBtn.addEventListener('click', () => arrange());
// A board with many files draws them as icons (name under the icon, no glow, no preview) until
// hovered or focused: dozens of full file cards with shadows and previews make the board lag.
const COMPACT_FILES = 10;
function syncArrange() {
  linkEdges = null; // cards changed: links are worked out again on the next draw
  const shown = [...cards.values()].filter((c) => !c.el.hidden);
  arrangeBtn.hidden = isStack() || shown.length < 2; $('#board-empty').hidden = shown.length > 0;
  const compact = !isStack() && shown.filter((c) => c.data.kind === 'file').length > COMPACT_FILES;
  if (board.classList.contains('files-compact') !== compact) { board.classList.toggle('files-compact', compact); scheduleLinks(); }
}
// Show the active board's cards. A board nobody has arranged yet starts tidy.
function showBoard(fresh) {
  const ring = isRing();
  board.classList.toggle('ring', ring);
  board.classList.toggle('stack', isStack());
  yaw = ring ? (yaws[activeBoard] || 0) : 0; bgOrb.setYaw(-yaw);
  const vis = [];
  for (const c of cards.values()) { c.el.hidden = boardOf(c.data) !== activeBoard; if (!c.el.hidden) vis.push(c); }
  fresh ??= !vis.some((c) => positions[c.data.id]);
  for (const c of vis) { if (positions[c.data.id]) applyPos(c); else place(c); }
  if (fresh && vis.length > 1) requestAnimationFrame(arrange);
  if (focusedId && cards.get(focusedId)?.el.hidden) closeFocus();
  syncArrange();
  scheduleLinks(900);
}

// re-draw one card (board and expanded view) from the data we already have
function redraw(id) {
  const c = cards.get(id); if (!c) return;
  fillCard(c.el, c.data);
  if (focusedId === id) renderFocus();
}

function removeCard(id) {
  cards.get(id)?.el.remove(); cards.delete(id); delete positions[id]; savePos(); syncArrange(); scheduleLinks();
  for (const b of Object.keys(stackOrder)) stackOrder[b] = stackOrder[b].filter((x) => x !== id);
  saveStack();
  fileText.delete(id);
  if (focusedId === id) closeFocus();
}

// drag to rearrange; a click without movement expands the card
let drag = null;
board.addEventListener('pointerdown', (e) => {
  const node = e.target.closest('.card');
  if (!node || e.button > 0) return;
  if (e.target.closest('.card-resize')) return startResize(e, node);
  if (e.target.closest('a, button, input, textarea, select, label, .card-body.scrolls')) return;
  if (isStack()) { // a finger that moves scrolls the column; one held still for a moment picks the card up
    drag = { node, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, id: e.pointerId, stack: true, armed: false, moved: false };
    drag.timer = setTimeout(armStack, 380);
    return;
  }
  node.style.zIndex = String(++zTop);
  node.setPointerCapture(e.pointerId);
  drag = { node, x: e.clientX, y: e.clientY, left: node.offsetLeft, top: node.offsetTop, scroll: board.scrollTop, moved: false };
});
// While dragging near the top or bottom edge, scroll the board so a card can go anywhere on it.
let edgeTimer = 0;
function edgeScroll(clientY) {
  clearInterval(edgeTimer); edgeTimer = 0;
  const r = board.getBoundingClientRect(), zone = 48;
  const dir = clientY > r.bottom - zone ? 1 : clientY < r.top + zone && board.scrollTop > 0 ? -1 : 0;
  const side = isRing() && drag ? (drag.lastX > r.right - zone ? 1 : drag.lastX < r.left + zone ? -1 : 0) : 0;
  if (dir || side) edgeTimer = setInterval(() => {
    if (!drag) return clearInterval(edgeTimer);
    if (dir) board.scrollTop += dir * 14;
    if (side) setYaw(yaw + side * 0.025);
    moveDrag(drag.lastX, drag.lastY);
  }, 16);
}
function moveDrag(cx, cy) {
  const dx = cx - drag.x, dy = cy - drag.y + (board.scrollTop - drag.scroll);
  drag.node.style.left = `${clamp(drag.left + dx, 0, Math.max(0, board.clientWidth - drag.node.offsetWidth))}px`;
  drag.node.style.top = `${clamp(drag.top + dy, 0, Math.max(board.clientHeight, board.scrollHeight) - drag.node.offsetHeight + 60)}px`;
  scheduleLinks();
}
// ---- stack (phone) reordering ----
function armStack() {
  if (!drag?.stack) return;
  const { node } = drag;
  drag.armed = true;
  try { node.setPointerCapture(drag.id); } catch { /* the pointer is gone */ }
  node.classList.add('lifting');
  navigator.vibrate?.(12);
  drag.grabY = drag.y - node.getBoundingClientRect().top;
}
// Put the card in the slot under the finger, and keep it drawn under the finger.
function stackMove() {
  const node = drag.node, id = node.dataset.id;
  const others = [...cards.values()].filter((c) => !c.el.hidden && c.el !== node).sort((a, b) => Number(a.el.style.order) - Number(b.el.style.order));
  node.style.translate = '';
  let i = others.findIndex((c) => { const r = c.el.getBoundingClientRect(); return drag.lastY < r.top + r.height / 2; });
  if (i < 0) i = others.length;
  const ids = others.map((c) => c.data.id); ids.splice(i, 0, id);
  if (ids.join() !== drag.ids?.join()) { drag.ids = ids; ids.forEach((x, k) => { cards.get(x).el.style.order = String(k); }); }
  node.style.translate = `0 ${drag.lastY - drag.grabY - node.getBoundingClientRect().top}px`;
  scheduleLinks();
}
function stackEdge() {
  clearInterval(edgeTimer); edgeTimer = 0;
  const r = board.getBoundingClientRect(), zone = 56;
  const dir = drag.lastY > r.bottom - zone ? 1 : drag.lastY < r.top + zone && board.scrollTop > 0 ? -1 : 0;
  if (dir) edgeTimer = setInterval(() => { if (!drag?.armed) return clearInterval(edgeTimer); board.scrollTop += dir * 12; stackMove(); }, 16);
}
function endStack(e) {
  const { node, armed, tab, ids } = drag; clearTimeout(drag.timer); clearInterval(edgeTimer); drag = null;
  node.classList.remove('lifting'); node.style.translate = ''; tab?.classList.remove('drop');
  const id = node.dataset.id, up = e.type === 'pointerup';
  if (!armed) { if (up) tapCard(id); return; }
  if (up && tab) { // dropped on another board's tab
    request('POST', `/api/cards/${encodeURIComponent(id)}/move`, { board: tab.dataset.board }).catch(() => {});
    return;
  }
  if (up && ids) { const rest = stackList().filter((x) => !ids.includes(x)); stackOrder[activeBoard] = [...ids, ...rest]; saveStack(); }
  for (const c of cards.values()) if (!c.el.hidden) stackPlace(c); // a cancelled drag goes back
}
// While a card is held, the finger moves the card, not the page (iOS needs this on touchmove).
board.addEventListener('touchmove', (e) => { if (drag?.armed) e.preventDefault(); }, { passive: false });
board.addEventListener('contextmenu', (e) => { if (drag?.stack) e.preventDefault(); });
function tapCard(id) {
  const c = cards.get(id), p = positions[id];
  if (c && isRinging(c.data, nowMs())) cardAction(id, 'dismiss'); // tap a ringing card to silence it everywhere
  else if (isRing() && p?.a != null && Math.abs(norm(p.a - yaw)) > 0.35) spinTo(p.a); // at the side: bring it round first
  else openFocus(id);
}

board.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (drag.stack) {
    if (!drag.armed) { if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 8) { clearTimeout(drag.timer); drag = null; } return; }
    drag.moved = true; drag.lastX = e.clientX; drag.lastY = e.clientY;
    stackMove(); stackEdge();
    const tab = document.elementFromPoint(e.clientX, e.clientY)?.closest('.board-tab:not(.on):not(.add)');
    if (tab !== drag.tab) { drag.tab?.classList.remove('drop'); tab?.classList.add('drop'); drag.tab = tab; }
    return;
  }
  if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
  drag.moved = true; drag.node.classList.add('dragging');
  drag.lastX = e.clientX; drag.lastY = e.clientY;
  moveDrag(e.clientX, e.clientY);
  edgeScroll(e.clientY);
  const tab = document.elementFromPoint(e.clientX, e.clientY)?.closest('.board-tab:not(.on):not(.add)');
  if (tab !== drag.tab) { drag.tab?.classList.remove('drop'); tab?.classList.add('drop'); drag.tab = tab; }
});
const endDrag = (e) => {
  if (!drag) return;
  if (drag.stack) return endStack(e);
  const { node, moved, tab } = drag; drag = null; clearInterval(edgeTimer);
  node.classList.remove('dragging'); tab?.classList.remove('drop');
  const id = node.dataset.id;
  if (moved && tab && e.type === 'pointerup') { // dropped on another board's tab
    delete positions[id]; savePos();
    request('POST', `/api/cards/${encodeURIComponent(id)}/move`, { board: tab.dataset.board }).catch(() => applyPos(cards.get(id)));
  } else if (moved && e.type === 'pointerup') {
    const c = cards.get(id); if (c) { setPos(c, node.offsetLeft, node.offsetTop); savePos(); applyPos(c); }
  } else if (!moved && e.type === 'pointerup') {
    tapCard(id);
  }
};
board.addEventListener('pointerup', endDrag);
board.addEventListener('pointercancel', endDrag);
new ResizeObserver(() => cards.forEach(applyPos)).observe(board);

// Resize from the bottom-right grip. Sideways sets the width; down/up sets a height only once it
// has really moved (a sideways drag keeps the height following the content).
let rs = null;
function startResize(e, node) {
  e.preventDefault(); e.stopPropagation();
  const id = node.dataset.id, c = cards.get(id); if (!c) return;
  const now = performance.now();
  if (rs?.id === id && now - rs.at < 350) { rs = null; resetSize(c); return; } // double-click / double-tap
  node.style.zIndex = String(++zTop);
  node.setPointerCapture(e.pointerId);
  const p = positions[id] || {};
  rs = { id, c, at: now, x: e.clientX, y: e.clientY, w: node.offsetWidth, h: node.offsetHeight, hadH: !!p.h, active: true };
  node.classList.add('resizing');
}
function resetSize(c) {
  const p = positions[c.data.id]; if (!p) return;
  const left = c.el.offsetLeft; delete p.w; delete p.h;
  applySize(c.el, p); setPos(c, left, c.el.offsetTop); savePos(); applyPos(c);
}
board.addEventListener('pointermove', (e) => {
  if (!rs?.active) return;
  const dx = e.clientX - rs.x, dy = e.clientY - rs.y, node = rs.c.el;
  const w = clamp(rs.w + dx, MIN_W, board.clientWidth - node.offsetLeft);
  node.style.width = `${w}px`;
  if (rs.hadH || Math.abs(dy) > 8) {
    node.style.height = `${Math.max(MIN_H, rs.h + dy)}px`; node.classList.add('sized'); rs.sizedH = true;
  }
  fitBody(node); scheduleLinks();
});
const endResize = () => {
  if (!rs?.active) return;
  const { c } = rs; rs.active = false; c.el.classList.remove('resizing');
  const p = positions[c.data.id] || {};
  p.w = c.el.offsetWidth; if (rs.sizedH) p.h = c.el.offsetHeight;
  positions[c.data.id] = p;
  setPos(c, c.el.offsetLeft, c.el.offsetTop); savePos(); fitBody(c.el);
};
board.addEventListener('pointerup', endResize);
board.addEventListener('pointercancel', endResize);

// Keep the focused field, its text and caret when a card re-renders under the user's fingers.
function keepField(root) {
  const a = document.activeElement;
  return a && root.contains(a) && a.dataset.key ? { key: a.dataset.key, value: a.value, s: a.selectionStart, e: a.selectionEnd } : null;
}
function restoreField(root, keep) {
  if (!keep) return;
  const n = root.querySelector(`[data-key="${CSS.escape(keep.key)}"]`); if (!n) return;
  n.value = keep.value; n.focus({ preventScroll: true });
  try { n.setSelectionRange(keep.s, keep.e); } catch { /* number inputs have no selection */ }
}

// ---- focus -----------------------------------------------------------
let focusedId = null;
function renderFocus() {
  const c = cards.get(focusedId); if (!c) return closeFocus();
  const node = el('article', 'card');
  node.dataset.kind = c.data.kind;
  const keep = keepField(stage);
  fillCard(node, c.data, true);
  stage.replaceChildren(node);
  restoreField(stage, keep);
}
let focusOpenedAt = 0;
function openFocus(id) { focusedId = id; focusEl.hidden = false; focusOpenedAt = performance.now(); renderFocus(); }
function closeFocus() { focusedId = null; focusEl.hidden = true; stage.replaceChildren(); }
// On touch, the click that follows the opening tap lands on whatever is now under the finger, often
// the backdrop: ignore backdrop taps for a moment so the card does not close as it opens.
focusEl.addEventListener('click', (e) => { if ((e.target === focusEl || e.target === stage) && performance.now() - focusOpenedAt > 450) closeFocus(); });
$('#focus-close').addEventListener('click', closeFocus);
addEventListener('keydown', (e) => { if (e.key === 'Escape' && focusedId) closeFocus(); });

// ---- event handling --------------------------------------------------
function handle(ev) {
  switch (ev.type) {
    case 'snapshot': {
      // The core now serves different page files (updated and restarted): load them, once.
      if (ev.web) {
        if (pageVersion && ev.web !== pageVersion && sessionStorage.getItem('obelisk.reloadedFor') !== ev.web) { sessionStorage.setItem('obelisk.reloadedFor', ev.web); location.reload(); return; }
        pageVersion ||= ev.web;
      }
      const s = ev.state;
      sysHist = Array.isArray(s.sys?.history) ? s.sys.history.slice(-60) : [];
      if (Number.isFinite(ev.now)) skew = ev.now - Date.now();
      busy = !!s.busy; renderStatus();
      messagesEl.replaceChildren(); msgBodies.clear();
      for (const m of s.messages) { addMessage(m.id, m.role); appendText(m.id, m.text); msgBodies.get(m.id).m.classList.remove('streaming'); }
      activityEl.replaceChildren(); activityItems.clear();
      for (const a of s.activity) upsertActivity(a);
      approvalsEl.replaceChildren(); approvalItems.clear();
      for (const a of Object.values(s.approvals)) addApproval(a);
      for (const id of [...cards.keys()]) if (!s.cards[id]) removeCard(id);
      if (s.boards?.length) { boardList = s.boards; activeBoard = s.activeBoard || 'main'; }
      renderBoards();
      // decide before upserting: upsertCard gives each new card a position
      const fresh = !Object.values(s.cards).some((c) => boardOf(c) === activeBoard && positions[c.id]);
      for (const card of Object.values(s.cards)) upsertCard(card);
      showBoard(fresh);
      stick(messagesEl);
      dash.onSnapshot(s);
      ctl = s.control; renderControl();
      break;
    }
    case 'status': busy = ev.busy; renderStatus(); voice.setBusy(busy); break;
    case 'message.start': addMessage(ev.id, ev.role); if (ev.role === 'assistant') spoken.add(ev.id); stick(messagesEl); break;
    case 'message.delta': appendText(ev.id, ev.text); if (spoken.has(ev.id)) voice.messageDelta(ev.id, ev.text); break;
    case 'message.end': msgBodies.get(ev.id)?.m.classList.remove('streaming'); if (spoken.delete(ev.id)) voice.messageEnd(ev.id); break;
    case 'control': ctl = ev.control; renderControl(); break;
    case 'boards': {
      const prev = activeBoard, wasRing = isRing();
      boardList = ev.boards; activeBoard = ev.active;
      const switched = prev !== activeBoard || wasRing !== isRing(); // another board, or this one changed layout
      if (menuFor && !boardList.some((b) => b.id === menuFor)) closeBoardMenu();
      renderBoards(); if (switched) showBoard();
      break;
    }
    case 'activity': upsertActivity(ev); break;
    case 'card': upsertCard(ev.card); break;
    case 'card.remove': removeCard(ev.id); break;
    case 'alert': onAlert(ev); break;
    case 'arrange': if (ev.board === activeBoard) requestAnimationFrame(() => requestAnimationFrame(() => arrange(true, Array.isArray(ev.ids) ? new Set(ev.ids) : null))); break;
    case 'approval.request': addApproval(ev); break;
    case 'approval.resolved': removeApproval(ev.id); break;
    case 'run': case 'run.event': case 'usage': dash.onEvent(ev); break;
    case 'sys': onSys(ev.sample); break;
  }
}

// ---- transport: SSE over fetch (keeps the token in a header, not a URL) ----
let running = false;
let pageVersion = ''; // the page files' fingerprint from the first snapshot (see server WEB_VERSION)
let wake = null; // ends the 401 back-off early when a new token is entered
async function connect() {
  if (running) return;
  running = true;
  let delay = 1000;
  for (;;) {
    if (!getToken()) { running = false; return showGate(); }
    const ac = new AbortController();
    let last = Date.now();
    const watchdog = setInterval(() => { if (Date.now() - last > 70000) ac.abort(); }, 10000); // server pings every 25s
    try {
      setConn('connecting');
      const res = await fetch('/events', { headers: auth(), signal: ac.signal });
      if (res.status === 401) {
        // Keep the saved token: a 401 usually means a core with a different token is running
        // for now. Ask, but keep retrying, so the device reconnects by itself when the right core is back.
        clearInterval(watchdog);
        showGate('Token rejected. If the core restarted with a different token, enter it; otherwise this reconnects by itself.');
        await new Promise((r) => { wake = r; setTimeout(r, 15000); }); wake = null; continue;
      }
      if (!res.ok) throw new Error(String(res.status));
      gate.hidden = true;
      setConn('live'); delay = 1000;
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        last = Date.now(); buf += value;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try { handle(JSON.parse(line.slice(6))); } catch (err) { console.error('bad event', err); }
          }
        }
      }
    } catch { /* fall through to reconnect */ }
    clearInterval(watchdog);
    setConn(navigator.onLine ? 'reconnecting' : 'offline');
    await sleep(delay); delay = Math.min(delay * 2, 15000);
  }
}
addEventListener('online', () => { if (conn !== 'live') setConn('reconnecting'); });
addEventListener('offline', () => setConn('offline'));

const post = (path, body) => request('POST', path, body);

// ---- composer, tabs, gate --------------------------------------------
const input = $('#input');
const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; };
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); } });
const sendMessage = (text, viaVoice = false) => post('/api/message', { text, voice: viaVoice });
$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = input.value.trim(); if (!text) return;
  input.value = ''; autosize();
  try { await sendMessage(text); } catch { input.value = text; autosize(); }
});

// voice + orb
const spoken = new Set();
const voice = createVoice({
  mirror: bgOrb, canvas: $('#orb-canvas'), micButtons: [$('#mic'), $('#orb-mic')], speakToggle: $('#orb-speak'),
  labelEl: $('#orb-state'), transcriptEl: $('#orb-transcript'), hintEl: $('#orb-hint'), toneEl: $('#orb-panel'),
  send: (text) => sendMessage(text, true).catch((err) => { $('#orb-hint').hidden = false; $('#orb-hint').textContent = `Could not send: ${err.message}`; }),
});

// views: one component set, two layouts (desktop shows chat + activity beside the centre view)
const phone = phoneMQ;
// Phones: a bottom bar with the four main views; the rest sit under MORE.
const moreSheet = $('#more-sheet'), moreBtn = $('#more-btn');
const MORE_VIEWS = new Set([...moreSheet.querySelectorAll('button')].map((b) => b.dataset.view));
const setMore = (open) => { moreSheet.hidden = !open; moreBtn.setAttribute('aria-expanded', String(open)); };
function setView(v) {
  if (!phone.matches && (v === 'chat' || v === 'activity')) v = 'board';
  app.dataset.view = v;
  document.querySelectorAll('#tabs button, #phone-nav button[data-view], #more-sheet button').forEach((x) => x.classList.toggle('on', x.dataset.view === v));
  moreBtn.classList.toggle('on', MORE_VIEWS.has(v));
  setMore(false);
  if (v === 'chat') stick(messagesEl);
  dash.onView(v);
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setView(b.dataset.view); });
$('#phone-nav').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b === moreBtn) setMore(moreSheet.hidden); else setView(b.dataset.view);
});
addEventListener('pointerdown', (e) => { if (!moreSheet.hidden && !e.target.closest('#phone-nav')) setMore(false); });
// Phones: RESEARCH, + CARD, FILE and NEW BOARD sit under one + ADD menu.
const addMenu = $('#add-menu'), addOpen = $('#add-open');
const setAdd = (open) => { addMenu.hidden = !open; addOpen.setAttribute('aria-expanded', String(open)); };
addOpen.addEventListener('click', () => setAdd(addMenu.hidden));
addMenu.addEventListener('click', (e) => { const b = e.target.closest('button[data-open]'); if (!b) return; setAdd(false); $(`#${b.dataset.open}`).click(); });
addEventListener('pointerdown', (e) => { if (!addMenu.hidden && !addMenu.contains(e.target) && e.target !== addOpen) setAdd(false); });
phone.addEventListener('change', () => { setMore(false); setAdd(false); setView(app.dataset.view); showBoard(); });

// Phones: the on-screen keyboard. iOS slides the page up under the keyboard and leaves the layout
// height alone, so size the app to the part of the screen still showing and hide the tab bar while typing.
const vv = window.visualViewport;
if (vv) {
  const root = document.documentElement;
  const fit = () => {
    if (!phone.matches) { root.style.removeProperty('--vvh'); root.classList.remove('kb'); return; }
    const kb = vv.height < root.clientHeight - 120; // the keyboard, not the URL bar, is taking the space
    const atEnd = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
    root.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    root.classList.toggle('kb', kb);
    if (kb && window.scrollY) window.scrollTo(0, 0); // undo iOS scrolling the whole page
    if (atEnd) stick(messagesEl);
  };
  vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit);
  phone.addEventListener('change', fit); fit();
}

const gate = $('#gate');
function showGate(msg) { if (msg) $('#gate-msg').textContent = msg; gate.hidden = false; $('#gate-token').focus(); setConn('offline'); }
gate.addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#gate-token').value.trim(); if (!v) return;
  setToken(v); $('#gate-token').value = ''; gate.hidden = true; wake?.(); connect();
});

// ---- go --------------------------------------------------------------
renderStatus();
connect();
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('service worker not registered', err));
}
