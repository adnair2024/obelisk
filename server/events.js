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
//   approval.request   { id, action, detail }
//   approval.resolved  { id, approved }
//   run                { run }                        run summary upsert (hint: reconcile via /api/runs)
//   run.event          { runId, seq, kind, text }     appended line of a run's log
//   usage              { usage }                      subscription windows { five_hour, seven_day }
//   control            { control }                    { hybrid, mode: auto|claude|local, auto_until: epoch ms or 0, active: claude|local|mock, model }
//
// Card: { id, kind, title, ...kind fields, placeholder? }
//   kind: stat | bars | article | media | link | loading
//   stat    { value, unit?, caption? }
//   bars    { items: [{ label, value }] }          value 0..1
//   article { body, source? }
//   media   { src, caption? }
//   link    { href, summary? }
//   loading {}

export const CARD_KINDS = ['stat', 'bars', 'article', 'media', 'link', 'loading'];

export function emptyState() {
  return { busy: false, messages: [], activity: [], cards: {}, approvals: {}, runs: {}, usage: {}, control: { hybrid: false, mode: 'auto', auto_until: 0, active: 'mock', model: '' } };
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
    case 'control':
      state.control = ev.control;
      break;
  }
}

export function snapshotOf(state) {
  return { type: 'snapshot', state: structuredClone(state) };
}

// Validate and clamp a card that came from an untrusted source (the model).
// Throws on anything malformed; never passes unknown fields through.
export function sanitizeCard(c) {
  if (!c || typeof c !== 'object') throw new Error('card must be an object');
  if (!CARD_KINDS.includes(c.kind)) throw new Error(`kind must be one of ${CARD_KINDS.join(', ')}`);
  if (typeof c.id !== 'string' || !/^[\w.-]{1,64}$/.test(c.id)) throw new Error('id must be 1-64 chars of letters, digits, _ . -');
  const str = (v, n) => String(v ?? '').slice(0, n);
  const url = (v) => { try { const u = new URL(String(v)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''; } catch { return ''; } };
  const out = { id: c.id, kind: c.kind, title: str(c.title, 80) };
  switch (c.kind) {
    case 'stat': Object.assign(out, { value: str(c.value, 40), unit: str(c.unit, 20), caption: str(c.caption, 200) }); break;
    case 'bars':
      if (!Array.isArray(c.items)) throw new Error('bars needs items: [{label, value 0..1}]');
      out.items = c.items.slice(0, 12).map((i) => ({ label: str(i?.label, 40), value: Math.min(1, Math.max(0, Number(i?.value) || 0)) }));
      break;
    case 'article': Object.assign(out, { body: str(c.body, 4000), source: str(c.source, 80) }); break;
    case 'media': {
      const src = url(c.src); if (!src) throw new Error('media needs an http(s) src');
      Object.assign(out, { src, caption: str(c.caption, 200) }); break;
    }
    case 'link': {
      const href = url(c.href); if (!href) throw new Error('link needs an http(s) href');
      Object.assign(out, { href, summary: str(c.summary, 300) }); break;
    }
    default: break; // loading
  }
  return out;
}
