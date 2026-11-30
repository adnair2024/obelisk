// Obelisk HUD client. Renders the event stream; never runs tools.
// Everything from the agent is untrusted: only textContent and validated URLs.

import { request, auth, getToken, setToken, clearToken, consumeHashToken } from './api.js';
import * as dash from './dash.js';
import { createVoice } from './voice.js';
import { createOrb } from './orb.js';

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

const app = $('#app'), board = $('#board'), messagesEl = $('#messages'), activityEl = $('#activity');
const approvalsEl = $('#approvals'), connEl = $('#conn'), focusEl = $('#focus'), stage = $('#focus-stage');

// ---- token (see api.js) ----------------------------------------------
consumeHashToken();

// ---- control pill: brain mode + auto-approve countdown (tap while auto-approve is on to stop it) ----
let ctl = null;
function renderControl() {
  const pill = $('#mode-pill'); if (!ctl) return;
  document.documentElement.dataset.brain = ctl.active || '';
  $('#orb-model').textContent = ctl.model ? `${ctl.active.toUpperCase()} \u00b7 ${ctl.model}` : '';
  const left = ctl.auto_until - Date.now(), parts = [];
  if (ctl.hybrid) parts.push({ auto: 'LOCAL + CLAUDE', claude: 'CLAUDE ONLY', local: 'LOCAL ONLY' }[ctl.mode] || 'HYBRID');
  if (left > 0) parts.push(`AUTO-APPROVE ${Math.ceil(left / 60000)}M \u2715`);
  pill.hidden = !parts.length; pill.textContent = parts.join(' \u00b7 ');
  pill.classList.toggle('live', left > 0); pill.classList.toggle('tone-busy', left > 0); pill.classList.toggle('tone-idle', left <= 0);
  pill.title = left > 0 ? 'Auto-approve is on for coding runs. Tap to turn it off.' : '';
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

// ---- messages / activity / approvals ---------------------------------
const msgBodies = new Map();
function addMessage(id, role) {
  const m = el('div', `msg ${role}${role === 'assistant' ? ' streaming' : ''}`);
  const body = el('span', 'body');
  m.append(el('span', 'who', role === 'user' ? 'YOU' : 'OBELISK'), body);
  messagesEl.append(m);
  msgBodies.set(id, { m, body });
  return body;
}
const stick = (box) => { box.scrollTop = box.scrollHeight; };
function appendText(id, text) {
  const b = msgBodies.get(id); if (!b) return;
  const atEnd = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
  b.body.textContent += text;
  if (atEnd) stick(messagesEl);
}

const activityItems = new Map();
const TONE_OF = { running: 'tone-busy', done: 'tone-ok', error: 'tone-error' };
function upsertActivity({ id, text, status }) {
  let li = activityItems.get(id);
  if (!li) { li = el('li'); activityItems.set(id, li); activityEl.prepend(li); }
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

// ---- cards -----------------------------------------------------------
const cards = new Map();            // id -> { el, data }
const POS_KEY = 'obelisk.pos';
let positions = {};
try { positions = JSON.parse(localStorage.getItem(POS_KEY) || '{}'); } catch { /* ignore */ }
const savePos = () => localStorage.setItem(POS_KEY, JSON.stringify(positions));
let zTop = 1, enterIndex = 0;

function fillCard(node, card, full = false) {
  node.dataset.kind = card.kind;
  node.classList.toggle('tone-busy', card.kind === 'loading');
  const head = el('header', 'card-head');
  head.append(el('span', 'card-title', card.title || card.kind), el('span', 'card-tag', card.kind));
  const body = el('div', 'card-body');
  node.classList.forEach((c) => c.startsWith('kind-') && node.classList.remove(c));
  node.classList.add(`kind-${card.kind}`);

  switch (card.kind) {
    case 'stat': {
      const v = el('div', 'stat-val', String(card.value ?? ''));
      if (card.unit) v.append(el('span', 'stat-unit', String(card.unit)));
      body.append(v);
      if (card.caption) body.append(el('div', 'caption', String(card.caption)));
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
    case 'loading':
      body.append(el('div', 'sk'), el('div', 'sk'), el('div', 'sk'));
      break;
    default:
      body.append(el('div', 'caption', 'Unsupported card kind.'));
  }
  const x = el('button', 'card-x', '\u00d7'); x.type = 'button'; x.setAttribute('aria-label', 'Remove card');
  x.addEventListener('click', (e) => { e.stopPropagation(); request('DELETE', `/api/cards/${encodeURIComponent(card.id)}`).catch(() => {}); });
  head.append(x);
  const kids = [head, body];
  if (card.placeholder) kids.push(el('span', 'badge', 'PLACEHOLDER DATA'));
  node.replaceChildren(...kids);
}

function applyPos(c) {
  const p = positions[c.data.id]; if (!p) return;
  const maxX = Math.max(0, board.clientWidth - c.el.offsetWidth);
  const maxY = Math.max(0, board.clientHeight - c.el.offsetHeight);
  c.el.style.left = `${p.x * maxX}px`;
  c.el.style.top = `${p.y * maxY}px`;
}

// Scatter, don't grid: sample candidates, keep the one overlapping least.
function place(c) {
  const W = board.clientWidth, H = board.clientHeight, w = c.el.offsetWidth, h = c.el.offsetHeight;
  const maxX = Math.max(0, W - w), maxY = Math.max(0, H - h);
  const r = rng(hash(c.data.id) ^ cards.size);
  const others = [...cards.values()].filter((o) => o !== c && o.el.style.left).map((o) => ({ x: o.el.offsetLeft, y: o.el.offsetTop, w: o.el.offsetWidth, h: o.el.offsetHeight }));
  let best = null;
  for (let i = 0; i < 40; i++) {
    const x = r() * maxX, y = r() * maxY;
    const overlap = others.reduce((s, o) => s + Math.max(0, Math.min(x + w, o.x + o.w) - Math.max(x, o.x)) * Math.max(0, Math.min(y + h, o.y + o.h) - Math.max(y, o.y)), 0);
    if (!best || overlap < best.overlap) best = { x, y, overlap };
    if (overlap === 0) break;
  }
  positions[c.data.id] = { x: maxX ? best.x / maxX : 0, y: maxY ? best.y / maxY : 0 };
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
  if (isNew && !positions[card.id]) place(c); else applyPos(c);
  if (!isNew) { c.el.classList.remove('resolved'); void c.el.offsetWidth; c.el.classList.add('resolved'); }
  if (focusedId === card.id) renderFocus();
}
function removeCard(id) {
  cards.get(id)?.el.remove(); cards.delete(id); delete positions[id]; savePos();
  if (focusedId === id) closeFocus();
}

// drag to rearrange; a click without movement expands the card
let drag = null;
board.addEventListener('pointerdown', (e) => {
  const node = e.target.closest('.card');
  if (!node || e.button > 0 || e.target.closest('a, .card-x')) return;
  node.style.zIndex = String(++zTop);
  node.setPointerCapture(e.pointerId);
  drag = { node, x: e.clientX, y: e.clientY, left: node.offsetLeft, top: node.offsetTop, moved: false };
});
board.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 6) return;
  drag.moved = true; drag.node.classList.add('dragging');
  drag.node.style.left = `${clamp(drag.left + dx, 0, Math.max(0, board.clientWidth - drag.node.offsetWidth))}px`;
  drag.node.style.top = `${clamp(drag.top + dy, 0, Math.max(0, board.clientHeight - drag.node.offsetHeight))}px`;
});
const endDrag = (e) => {
  if (!drag) return;
  const { node, moved } = drag; drag = null;
  node.classList.remove('dragging');
  const id = node.dataset.id;
  if (moved && e.type === 'pointerup') {
    const maxX = Math.max(1, board.clientWidth - node.offsetWidth), maxY = Math.max(1, board.clientHeight - node.offsetHeight);
    positions[id] = { x: node.offsetLeft / maxX, y: node.offsetTop / maxY };
    savePos();
  } else if (!moved && e.type === 'pointerup') openFocus(id);
};
board.addEventListener('pointerup', endDrag);
board.addEventListener('pointercancel', endDrag);
new ResizeObserver(() => cards.forEach(applyPos)).observe(board);

// ---- focus -----------------------------------------------------------
let focusedId = null;
function renderFocus() {
  const c = cards.get(focusedId); if (!c) return closeFocus();
  const node = el('article', 'card');
  node.dataset.kind = c.data.kind;
  fillCard(node, c.data, true);
  stage.replaceChildren(node);
}
function openFocus(id) { focusedId = id; focusEl.hidden = false; renderFocus(); }
function closeFocus() { focusedId = null; focusEl.hidden = true; stage.replaceChildren(); }
focusEl.addEventListener('click', (e) => { if (e.target === focusEl || e.target === stage) closeFocus(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && focusedId) closeFocus(); });

// ---- event handling --------------------------------------------------
function handle(ev) {
  switch (ev.type) {
    case 'snapshot': {
      const s = ev.state;
      busy = !!s.busy; renderStatus();
      messagesEl.replaceChildren(); msgBodies.clear();
      for (const m of s.messages) { addMessage(m.id, m.role); appendText(m.id, m.text); msgBodies.get(m.id).m.classList.remove('streaming'); }
      activityEl.replaceChildren(); activityItems.clear();
      for (const a of s.activity) upsertActivity(a);
      approvalsEl.replaceChildren(); approvalItems.clear();
      for (const a of Object.values(s.approvals)) addApproval(a);
      for (const id of [...cards.keys()]) if (!s.cards[id]) removeCard(id);
      for (const card of Object.values(s.cards)) upsertCard(card);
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
    case 'activity': upsertActivity(ev); break;
    case 'card': upsertCard(ev.card); break;
    case 'card.remove': removeCard(ev.id); break;
    case 'approval.request': addApproval(ev); break;
    case 'approval.resolved': removeApproval(ev.id); break;
    case 'run': case 'run.event': case 'usage': dash.onEvent(ev); break;
  }
}

// ---- transport: SSE over fetch (keeps the token in a header, not a URL) ----
let running = false;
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
        clearInterval(watchdog); clearToken();
        running = false; return showGate('Token rejected. Try again.');
      }
      if (!res.ok) throw new Error(String(res.status));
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
  mirror: createOrb($('#orb-bg'), { fps: 24, size: 0.42 }), canvas: $('#orb-canvas'), micButtons: [$('#mic'), $('#orb-mic')], speakToggle: $('#orb-speak'),
  labelEl: $('#orb-state'), transcriptEl: $('#orb-transcript'), hintEl: $('#orb-hint'), toneEl: $('#orb-panel'),
  send: (text) => sendMessage(text, true).catch((err) => { $('#orb-hint').hidden = false; $('#orb-hint').textContent = `Could not send: ${err.message}`; }),
});

// views: one component set, two layouts (desktop shows chat + activity beside the centre view)
const phone = matchMedia('(max-width: 760px)');
function setView(v) {
  if (!phone.matches && (v === 'chat' || v === 'activity')) v = 'board';
  app.dataset.view = v;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.view === v));
  if (v === 'chat') stick(messagesEl);
  dash.onView(v);
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setView(b.dataset.view); });
phone.addEventListener('change', () => setView(app.dataset.view));

const gate = $('#gate');
function showGate(msg) { if (msg) $('#gate-msg').textContent = msg; gate.hidden = false; $('#gate-token').focus(); setConn('offline'); }
gate.addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#gate-token').value.trim(); if (!v) return;
  setToken(v); $('#gate-token').value = ''; gate.hidden = true; connect();
});

// ---- go --------------------------------------------------------------
renderStatus();
connect();
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('service worker not registered', err));
}
