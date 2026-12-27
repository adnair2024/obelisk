// Event schema: the contract between core and clients.
// Every event is { type, ...payload }. Clients render events however they like.
//
//   snapshot           { state }                      sent once on connect
//   status             { busy }                       agent working / idle
//   message.start      { id, role }                   role: user | assistant
//   message.delta      { id, text }                   append text to message
//   message.end        { id }
//   activity           { id, text, status }           status: running | done | error
//   card               { card }                       upsert by card.id
//   card.remove        { id }
//   arrange            { board, ids? }                lay out those new cards below the board's others (or all); not kept in state
//   alert              { id, text }                   a live card finished (not kept in state): ring, vibrate, speak
//   approval.request   { id, action, detail }
//   approval.resolved  { id, approved }
//   run                { run }                        run summary upsert (hint: reconcile via /api/runs)
//   run.event          { runId, seq, kind, text }     appended line of a run's log
//   usage              { usage }                      subscription windows { five_hour, seven_day }
//   boards             { boards: [{ id, name, accent }], active }   see boards.js
//   control            { control }                    { hybrid, mode: auto|claude|local, auto_until: epoch ms or 0, active: claude|local|mock, model }
//
// Card: { id, kind, title, board?, ...kind fields, placeholder? }   board: a board id (default main)
//   kind: stat | bars | article | media | link | loading | timer | stopwatch | countdown | clock
//   stat    { value, unit?, caption? }
//   bars    { items: [{ label, value }] }          value 0..1
//   article { body, source? }
//   media   { src, caption? }
//   link    { href, summary? }
//   loading { body? }                                 body: progress lines
//   quote   { text, author?, role?, source_url? }
//   video   { href, channel?, caption? }               YouTube links get yt (the video id): thumbnail + inline player
//   sources { links: [{ title, href }] }
//   chart   { chart: bar|line, points: [{ label, value }], unit?, caption?, source_url? }
//   sysmon  { metric: cpu|ram|gpu|vram|disk }       live usage of the host PC; numbers come from sys events (sysmon.js)
//   thread  { href, sub, summary?, top?: [comment text], comments? }   a Reddit thread (reddit.js); href is rebuilt from sub + id
//   doc     { doc_url, body, section?, pulled_at }       part of a Claude Doc (Markdown), read through the Claude Docs connector; doc_url is https://claude.ai/... only
//   stat, article also take source_url
//   live kinds (timer, stopwatch, countdown, clock): see live.js
//   file    { name, ext, ftype, size, lines, summary, preview }   uploads only (files.js), never from a model
//   any kind may carry uses: [file card ids] - the files it was built from; the HUD draws a line to each

import { LIVE_KINDS, sanitizeLive } from './live.js';
import { METRICS, METRIC_NAMES, HISTORY } from './sysmon.js';

export const CARD_KINDS = ['stat', 'bars', 'article', 'media', 'link', 'loading', 'quote', 'video', 'sources', 'chart', 'thread', 'sysmon', 'doc', ...LIVE_KINDS];

// A doc card's Markdown split at its top heading level: [{ heading, body }], text kept verbatim.
// Text before the first heading becomes "Overview". Headings inside code fences do not count.
export function splitDocSections(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  let fence = false; const heads = [];
  lines.forEach((l, i) => { if (/^\s*(```|~~~)/.test(l)) fence = !fence; else if (!fence) { const m = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(l); if (m) heads.push({ i, level: m[1].length, text: m[2] }); } });
  if (!heads.length) return [];
  const top = Math.min(...heads.map((h) => h.level)), cuts = heads.filter((h) => h.level === top);
  const out = [], pre = lines.slice(0, cuts[0].i).join('\n').trim();
  if (pre) out.push({ heading: 'Overview', body: pre });
  cuts.forEach((h, k) => { const body = lines.slice(h.i + 1, k + 1 < cuts.length ? cuts[k + 1].i : lines.length).join('\n').trim(); if (body) out.push({ heading: h.text.replace(/[*_`]/g, ''), body }); });
  return out;
}

// A Claude Docs link: https on claude.ai only (the doc card's link back), or ''.
export function claudeDocUrl(href) {
  try {
    const u = new URL(String(href));
    if (u.protocol !== 'https:' || u.hostname !== 'claude.ai' || u.username || u.password) return '';
    return u.href;
  } catch { return ''; }
}

// A Reddit thread from any common link form: { sub, id } or null. Only real thread paths count.
export function redditThread(href) {
  try {
    const u = new URL(String(href));
    if (!/^((www|old|new|np|m)\.)?reddit\.com$/i.test(u.hostname)) return null;
    const m = /^\/r\/([A-Za-z0-9_]{2,21})\/comments\/([a-z0-9]{4,10})(?:\/|$)/i.exec(u.pathname);
    return m ? { sub: m[1], id: m[2].toLowerCase() } : null;
  } catch { return null; }
}

// A YouTube video id from any common link form, or ''.
export function youtubeId(href) {
  try {
    const u = new URL(href); const h = u.hostname.replace(/^(www|m|music)\./, '');
    const id = h === 'youtu.be' ? u.pathname.slice(1) : h === 'youtube.com' || h === 'youtube-nocookie.com' ? (u.searchParams.get('v') || /^\/(?:shorts|embed|live)\/([^/]+)/.exec(u.pathname)?.[1] || '') : '';
    return /^[\w-]{11}$/.test(id) ? id : '';
  } catch { return ''; }
}

export function emptyState() {
  return { busy: false, messages: [], activity: [], cards: {}, boards: [], activeBoard: 'main', approvals: {}, runs: {}, usage: {}, control: { hybrid: false, mode: 'auto', auto_until: 0, active: 'mock', model: '' } };
}

// Reducer: keeps the state needed to build a snapshot for late joiners.
export function applyEvent(state, ev) {
  switch (ev.type) {
    case 'status':
      state.busy = ev.busy;
      break;
    case 'message.start':
      state.messages.push({ id: ev.id, role: ev.role, text: '' });
      break;
    case 'message.delta': {
      const m = state.messages.find((x) => x.id === ev.id);
      if (m) m.text += ev.text;
      break;
    }
    case 'activity': {
      const i = state.activity.findIndex((a) => a.id === ev.id);
      const a = { id: ev.id, text: ev.text, status: ev.status };
      if (i >= 0) state.activity[i] = a;
      else state.activity.push(a);
      if (state.activity.length > 100) state.activity.shift();
      break;
    }
    case 'card':
      state.cards[ev.card.id] = ev.card; // same id replaces: loading -> real card
      break;
    case 'card.remove':
      delete state.cards[ev.id];
      break;
    case 'approval.request':
      state.approvals[ev.id] = { id: ev.id, action: ev.action, detail: ev.detail };
      break;
    case 'approval.resolved':
      delete state.approvals[ev.id];
      break;
    case 'run': {
      state.runs[ev.run.id] = ev.run;
      const ids = Object.keys(state.runs);
      if (ids.length > 40) {
        ids.sort((a, b) => state.runs[a].created_at - state.runs[b].created_at);
        for (const id of ids.slice(0, ids.length - 40)) delete state.runs[id];
      }
      break;
    }
    case 'usage':
      state.usage = ev.usage;
      break;
    case 'sys': { // host status sample: the last few minutes, in memory only
      const h = state.sys?.history || [];
      state.sys = { history: [...h, ev.sample].slice(-HISTORY) };
      break;
    }
    case 'control':
      state.control = ev.control;
      break;
    case 'boards':
      state.boards = ev.boards; state.activeBoard = ev.active;
      break;
  }
}

// `now` lets clients correct for clock skew when ticking live cards.
export function snapshotOf(state) {
  return { type: 'snapshot', state: structuredClone(state), now: Date.now() };
}

// Validate and clamp a card that came from an untrusted source (the model).
// Throws on anything malformed; never passes unknown fields through.
export function sanitizeCard(c, now = Date.now()) {
  if (!c || typeof c !== 'object') throw new Error('card must be an object');
  if (c.kind === 'file') throw new Error('file cards come only from uploads; use another kind and pass the file id in uses');
  if (!CARD_KINDS.includes(c.kind)) throw new Error(`kind must be one of ${CARD_KINDS.join(', ')}`);
  if (typeof c.id !== 'string' || !/^[\w.-]{1,64}$/.test(c.id)) throw new Error('id must be 1-64 chars of letters, digits, _ . -');
  const str = (v, n) => String(v ?? '').slice(0, n);
  const url = (v) => { try { const u = new URL(String(v)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''; } catch { return ''; } };
  const out = { id: c.id, kind: c.kind, title: str(c.title, 80) };
  switch (c.kind) {
    case 'stat': Object.assign(out, { value: str(c.value, 40), unit: str(c.unit, 20), caption: str(c.caption, 200), source_url: url(c.source_url) }); break;
    case 'bars':
      if (!Array.isArray(c.items)) throw new Error('bars needs items: [{label, value 0..1}]');
      out.items = c.items.slice(0, 12).map((i) => ({ label: str(i?.label, 40), value: Math.min(1, Math.max(0, Number(i?.value) || 0)) }));
      break;
    case 'article': Object.assign(out, { body: str(c.body, 4000), source: str(c.source, 80), source_url: url(c.source_url) }); break;
    case 'quote':
      if (!str(c.text, 1).trim()) throw new Error('quote needs text');
      Object.assign(out, { text: str(c.text, 600), author: str(c.author, 80), role: str(c.role, 100), source_url: url(c.source_url) }); break;
    case 'video': {
      const href = url(c.href); if (!href) throw new Error('video needs an http(s) href');
      Object.assign(out, { href, yt: youtubeId(href), channel: str(c.channel, 80), caption: str(c.caption, 200) }); break;
    }
    case 'sources':
      out.links = (Array.isArray(c.links) ? c.links : []).map((l) => ({ title: str(l?.title, 120), href: url(l?.href) })).filter((l) => l.href).slice(0, 16);
      break;
    case 'chart': {
      const points = (Array.isArray(c.points) ? c.points : []).map((p) => ({ label: str(p?.label, 32), value: Number(p?.value) })).filter((p) => Number.isFinite(p.value)).slice(0, 24);
      if (points.length < 2) throw new Error('chart needs at least 2 points with numeric values');
      Object.assign(out, { chart: c.chart === 'line' ? 'line' : 'bar', points, unit: str(c.unit, 16), caption: str(c.caption, 240), source_url: url(c.source_url) }); break;
    }
    case 'media': {
      const src = url(c.src); if (!src) throw new Error('media needs an http(s) src');
      Object.assign(out, { src, caption: str(c.caption, 200) }); break;
    }
    case 'link': {
      const href = url(c.href); if (!href) throw new Error('link needs an http(s) href');
      Object.assign(out, { href, summary: str(c.summary, 300) }); break;
    }
    case 'thread': {
      const t = redditThread(c.href); if (!t) throw new Error('thread needs a reddit.com/r/<sub>/comments/<id> link');
      const top = (Array.isArray(c.top) ? c.top : []).map((x) => str(x, 240).trim()).filter(Boolean).slice(0, 4);
      Object.assign(out, { href: `https://www.reddit.com/r/${t.sub}/comments/${t.id}/`, sub: t.sub, summary: str(c.summary, 600), top, comments: str(c.comments, 40) }); break;
    }
    case 'doc': { // part of one of the user's Claude Docs, read by the brain through the Claude Docs connector
      const href = claudeDocUrl(c.doc_url); if (!href) throw new Error('doc needs doc_url: the doc\'s https://claude.ai/... link');
      if (!str(c.body, 1).trim()) throw new Error('doc needs body: the part of the doc to show (Markdown)');
      Object.assign(out, { doc_url: href, body: str(c.body, 6000), section: str(c.section, 120), pulled_at: now }); break;
    }
    case 'sysmon':
      if (!METRICS.includes(c.metric)) throw new Error(`sysmon needs metric: one of ${METRICS.join(', ')}`);
      out.metric = c.metric; if (!out.title.trim()) out.title = METRIC_NAMES[c.metric]; break;
    case 'loading': out.body = str(c.body, 600); break;
    default: sanitizeLive(c, out, now);
  }
  const uses = [...new Set((Array.isArray(c.uses) ? c.uses : []).map(String).filter((u) => /^[\w.-]{1,64}$/.test(u) && u !== c.id))].slice(0, 8);
  if (uses.length) out.uses = uses;
  return out;
}
