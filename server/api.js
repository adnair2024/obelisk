// HTTP API routes. Everything here is behind the token + Host/Origin gate.
import { listSessions, publicSession } from './sessions.js';
import { steerSession } from './tools.js';
import { MAX_FILE } from './files.js';
import { randomBytes } from 'node:crypto';
import { sanitizeCard, splitDocSections } from './events.js';

// Kinds a person can add by hand from the HUD (+ CARD). Validated like any model card.
export const MANUAL_KINDS = ['note', 'todo', 'stat', 'link', 'article', 'quote', 'media', 'timer', 'stopwatch', 'countdown', 'counter', 'clock', 'sysmon'];

const MAX_BODY = 256 * 1024;

// The raw request body (file uploads), refused once it passes `max` bytes.
export async function readRaw(req, max) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > max) throw Object.assign(new Error('files can be at most 1 MB'), { code: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}

export async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { code: 413 }); chunks.push(c); }
  const s = Buffer.concat(chunks).toString();
  try { return s ? JSON.parse(s) : {}; } catch { throw Object.assign(new Error('invalid JSON'), { code: 400 }); }
}

export function createApi({ store, memory, runs, usage, runTurn, resolveApproval, emit, setAuto, setBrain, control, live, boards, research, files, analysis, projects, showProjects, cards = () => ({}) }) {
  // [method, regex, handler(ctx) -> { code?, body }, { raw }]  raw: the body is the bytes, not JSON
  const routes = [
    // Upload: the body is the file itself; name and board in the query (?name=notes.md&board=main).
    ['POST', /^\/api\/files$/, async ({ body, query }) => ({ code: 201, body: { card: files.upload({ name: query.get('name'), bytes: body, board: query.get('board') || undefined }) } }), { raw: true }],
    // Contents come back inside JSON and the HUD shows them as text: a file is never served as a page.
    ['GET', /^\/api\/files\/([\w-]{1,40})$/, async ({ m }) => { const { card, text } = files.read(m[1]); return { body: { id: card.id, name: card.name, ftype: card.ftype, text } }; }],
    ['POST', /^\/api\/message$/, async ({ body }) => {
      if (typeof body.text !== 'string' || !body.text.trim()) throw Object.assign(new Error('text required'), { code: 400 });
      runTurn(body.text.trim().slice(0, 8000), { voice: body.voice === true });
      return { code: 202, body: { ok: true } };
    }],
    ['POST', /^\/api\/approve$/, async ({ body }) => {
      if (!resolveApproval(body.id, body.approved === true)) throw Object.assign(new Error('no such approval'), { code: 404 });
      return { body: { ok: true } };
    }],

    ['GET', /^\/api\/runs$/, async ({ query }) => ({ body: { runs: runs.list(Number(query.get('limit')) || 30) } })],
    ['POST', /^\/api\/runs$/, async ({ body }) => ({ code: 201, body: { run: await runs.start({ project: body.project, prompt: body.prompt, model: body.model, origin: 'user' }) } })],
    ['GET', /^\/api\/runs\/([\w-]+)$/, async ({ m, query }) => {
      const d = runs.detail(m[1], Number(query.get('after')) || 0);
      if (!d) throw Object.assign(new Error('no such run'), { code: 404 });
      return { body: d };
    }],
    ['POST', /^\/api\/runs\/([\w-]+)\/cancel$/, async ({ m }) => ({ body: { run: runs.cancel(m[1]) } })],
    ['GET', /^\/api\/runs\/([\w-]+)\/diff$/, async ({ m }) => ({ body: await runs.diff(m[1]) })],
    ['GET', /^\/api\/projects$/, async () => ({ body: { projects: runs.projects() } })],
    // Project cards: names to pick from (+ CARD), and making or refreshing one (board: as given, else on screen).
    ['GET', /^\/api\/repos$/, async () => ({ body: { user: projects.user, token: projects.hasToken, mine: (await projects.myRepos().catch(() => [])).filter((r) => !r.fork).map((r) => r.name), local: projects.locals() } })],
    ['POST', /^\/api\/repos\/cards$/, async ({ body }) => {
      const board = body.board ? boards.target(body.board, null) : undefined;
      const f = body.project ? { source: 'one', refs: [String(body.project)] } : await projects.featured();
      const { made, errors } = await showProjects(f.refs, board || boards.target(undefined, null));
      if (!made.length) throw Object.assign(new Error(errors.join('; ') || 'no projects'), { code: 400 });
      return { code: 201, body: { source: f.source, cards: made.map((c) => c.id), errors } };
    }],

    ['GET', /^\/api\/sessions$/, async () => ({ body: { sessions: listSessions().map(publicSession), steers: store.listSteers(20) } })],
    // A UI tap on "send" IS the user's explicit action; brain-initiated steers go through requestApproval instead.
    ['POST', /^\/api\/sessions\/([\w-]+)\/steer$/, async ({ m, body }) => ({ body: await steerSession({ store, sessionId: m[1], prompt: body.prompt, origin: 'user' }) })],

    ['GET', /^\/api\/memory$/, async () => ({ body: { files: memory.list() } })],
    ['GET', /^\/api\/memory\/([^/]+)$/, async ({ m }) => ({ body: { name: decodeURIComponent(m[1]), content: memory.read(decodeURIComponent(m[1])) } })],
    ['PUT', /^\/api\/memory\/([^/]+)$/, async ({ m, body }) => { memory.write(decodeURIComponent(m[1]), body.content ?? ''); return { body: { ok: true } }; }],
    ['DELETE', /^\/api\/memory\/([^/]+)$/, async ({ m }) => { memory.remove(decodeURIComponent(m[1])); return { body: { ok: true } }; }],

    ['DELETE', /^\/api\/cards\/([\w.-]{1,64})$/, async ({ m }) => { research?.cancelCard(m[1]); analysis?.cancelCard(m[1]); emit({ type: 'card.remove', id: m[1] }); return { body: { ok: true } }; }],
    ['POST', /^\/api\/analysis$/, async ({ body }) => ({ code: 202, body: analysis.start({ question: body.question, board: body.board }) })],
    ['POST', /^\/api\/research$/, async ({ body }) => ({ code: 202, body: research.start({ topic: body.topic, depth: body.depth || 'standard', board: body.board, reddit: body.reddit === true }) })],
    // A card added by hand: a fresh id, the board on screen unless one is given.
    ['POST', /^\/api\/cards$/, async ({ body }) => {
      if (!MANUAL_KINDS.includes(body.kind)) throw Object.assign(new Error(`kind must be one of ${MANUAL_KINDS.join(', ')}`), { code: 400 });
      const id = `m${randomBytes(4).toString('hex')}`;
      let card; try { card = sanitizeCard({ ...body, id, uses: undefined }); } catch (err) { throw Object.assign(err, { code: 400 }); }
      if (!String(card.title || '').trim()) throw Object.assign(new Error('title required'), { code: 400 });
      card.board = boards.target(body.board, id);
      emit({ type: 'card', card });
      return { code: 201, body: { card } };
    }],
    ['POST', /^\/api\/reddit$/, async ({ body }) => ({ body: await research.threads({ query: body.query, count: body.count, board: body.board }) })],
    ['POST', /^\/api\/videos$/, async ({ body }) => ({ body: await research.videos({ query: body.query, count: body.count, board: body.board }) })],
    // Buttons and edits on live cards (pause, +1m, lap, check an item, +1...). The brain does the same through card_control.
    ['POST', /^\/api\/cards\/([\w.-]{1,64})\/action$/, async ({ m, body }) => ({ body: { card: live.act(m[1], String(body.action ?? ''), { seconds: body.seconds, text: body.text, item: body.item, value: body.value }) } })],

    ['POST', /^\/api\/cards\/([\w.-]{1,64})\/split$/, async ({ m }) => { // a doc card -> one card per section, same text, same doc link
      const c = cards()[m[1]];
      if (!c || c.kind !== 'doc') throw Object.assign(new Error('only a doc card can be split'), { code: 400 });
      const parts = splitDocSections(c.body);
      if (parts.length < 2) throw Object.assign(new Error('this card has only one section'), { code: 400 });
      const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'part';
      const base = c.id.slice(0, 30), made = [], used = new Set(Object.keys(cards()));
      for (const p of parts.slice(0, 16)) {
        let id = `${base}-${slug(p.heading)}`; for (let n = 2; used.has(id) && id !== c.id; n++) id = `${base}-${slug(p.heading)}-${n}`;
        used.add(id);
        const card = { ...sanitizeCard({ id, kind: 'doc', title: p.heading, doc_url: c.doc_url, section: p.heading, body: p.body }, c.pulled_at || Date.now()), board: c.board };
        emit({ type: 'card', card }); made.push(id);
      }
      if (!made.includes(c.id)) emit({ type: 'card.remove', id: c.id });
      emit({ type: 'arrange', board: c.board, ids: made });
      return { code: 201, body: { cards: made } };
    }],
    ['POST', /^\/api\/cards\/([\w.-]{1,64})\/move$/, async ({ m, body }) => ({ body: { board: boards.moveCard(m[1], body.board) } })],

    // Boards: create, rename/recolour, delete, put on screen.
    ['POST', /^\/api\/boards$/, async ({ body }) => ({ code: 201, body: { board: boards.create({ name: body.name, accent: body.accent, mode: body.mode || 'ring' }) } })],
    ['PUT', /^\/api\/boards\/([\w-]{1,40})$/, async ({ m, body }) => ({ body: { board: boards.update(m[1], { name: body.name, accent: body.accent, mode: body.mode }) } })],
    ['DELETE', /^\/api\/boards\/([\w-]{1,40})$/, async ({ m }) => ({ body: { removed: boards.remove(m[1]).id } })],
    ['POST', /^\/api\/boards\/([\w-]{1,40})\/activate$/, async ({ m }) => ({ body: { board: boards.switchTo(m[1]) } })],

    // A tap in the UI is the user acting (same authority as typing the phrase). Models have no tool for this.
    ['POST', /^\/api\/control$/, async ({ body }) => {
      if (body.auto_minutes != null) { const n = Number(body.auto_minutes); if (!(n >= 0 && n <= 480)) throw Object.assign(new Error('auto_minutes 0..480'), { code: 400 }); setAuto(n * 60_000); }
      if (body.mode != null) { if (!['auto', 'claude', 'local'].includes(body.mode)) throw Object.assign(new Error('bad mode'), { code: 400 }); setBrain(body.mode); }
      return { body: { control: control() } };
    }],

    ['GET', /^\/api\/usage$/, async () => ({ body: { usage: usage.get() } })],
  ];

  // Returns true if it handled the request.
  return async function handle(req, res, url, json) {
    for (const [method, re, fn, opts] of routes) {
      const m = re.exec(url.pathname);
      if (!m || req.method !== method) continue;
      try {
        const body = opts?.raw ? await readRaw(req, MAX_FILE) : method === 'POST' || method === 'PUT' ? await readJson(req) : {};
        const out = await fn({ m, body, query: url.searchParams });
        json(res, out.code || 200, out.body);
      } catch (err) {
        const enoent = err.code === 'ENOENT';
        const code = enoent ? 404 : Number.isInteger(err.code) ? err.code : 400;
        json(res, code, { error: enoent ? 'not found' : err.message });
      }
      return true;
    }
    return false;
  };
}
