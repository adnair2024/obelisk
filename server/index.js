// Obelisk core: zero-dependency HTTP + SSE server. Owns the agent, tools, memory,
// runs and approvals. Clients only render events and send input.
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEvent, emptyState, snapshotOf } from './events.js';
import { createMockProvider } from './agent.js';
import { createClaudeProvider } from './providers/claude.js';
import { leftoverKeys } from './env.js';
import { openStore, runSummary } from './store.js';
import { createGate, safeEqual } from './security.js';
import { createMemory } from './memory.js';
import { createUsage } from './usage.js';
import { createRunExecutor } from './runs.js';
import { createTools } from './tools.js';
import { createApi, readJson } from './api.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = process.env.OBELISK_HOST || '127.0.0.1';
const PORT = Number(process.env.OBELISK_PORT || 8787);
const WEB_DIR = join(ROOT, 'web');
const dataDir = resolve(process.env.OBELISK_DATA_DIR || join(ROOT, 'data'));
const projectsRoot = resolve(process.env.OBELISK_PROJECTS_ROOT || join(ROOT, '..'));

// --- auth + web boundary ---------------------------------------------------
let token = process.env.OBELISK_TOKEN, generated = false;
if (!token) { token = randomBytes(24).toString('base64url'); generated = true; }
const internalToken = randomBytes(24).toString('base64url'); // MCP child -> core, per process
const bearer = (req) => /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
const authorized = (req) => safeEqual(bearer(req), token);
const gate = createGate({ port: PORT, extraHosts: process.env.OBELISK_ALLOWED_HOSTS });

// --- persistence + state ---------------------------------------------------
const store = openStore(dataDir);
const staleRuns = store.failStaleRuns(); // a run can never be left "running" across a restart
const memory = createMemory(join(dataDir, 'memory'));
const state = emptyState();
Object.assign(state, store.loadHud());
for (const r of store.listRuns(40).reverse()) state.runs[r.id] = runSummary(r);
const clients = new Set();
const pending = new Map();

function persist(ev) {
  switch (ev.type) {
    case 'message.end': { const m = state.messages.find((x) => x.id === ev.id); if (m) store.saveMessage(m); break; }
    case 'card': store.saveCard(ev.card); break;
    case 'card.remove': store.removeCard(ev.id); break;
    case 'activity': store.saveActivity(ev); break;
  }
}
function emit(ev) {
  applyEvent(state, ev);
  try { persist(ev); } catch (err) { console.error('persist failed:', err.message); }
  const frame = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(frame);
}
function requestApproval({ action, detail }) {
  const id = randomUUID();
  return new Promise((done) => { pending.set(id, done); emit({ type: 'approval.request', id, action, detail }); });
}
function resolveApproval(id, approved) {
  const done = pending.get(id); if (!done) return false;
  pending.delete(id); emit({ type: 'approval.resolved', id, approved }); done(approved); return true;
}

const usage = createUsage({ store, emit });
state.usage = usage.get();
const runs = createRunExecutor({
  store, emit, usage, projectsRoot, dataDir,
  claudeBin: process.env.OBELISK_CLAUDE_BIN || 'claude',
  model: process.env.OBELISK_RUN_MODEL || 'sonnet', // coding runs: stronger default; override per run
  timeoutMs: Number(process.env.OBELISK_RUN_TIMEOUT_MIN || 30) * 60_000,
  tools: process.env.OBELISK_RUN_TOOLS ? process.env.OBELISK_RUN_TOOLS.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
});
const tools = createTools({ memory, runs, store, usage, emit });

// --- provider --------------------------------------------------------------
const providers = {
  mock: () => createMockProvider(),
  claude: () => createClaudeProvider({ internalUrl: `http://127.0.0.1:${PORT}`, internalToken, dataDir, usage }),
};
const providerName = process.env.OBELISK_PROVIDER || 'mock';
if (!providers[providerName]) { console.error(`Unknown or not-yet-implemented OBELISK_PROVIDER "${providerName}". Available: ${Object.keys(providers).join(', ')}`); process.exit(1); }
const provider = providers[providerName]();

let queue = Promise.resolve();
function runTurn(text, { voice = false } = {}) {
  const id = randomUUID();
  emit({ type: 'message.start', id, role: 'user' });
  emit({ type: 'message.delta', id, text });
  emit({ type: 'message.end', id });
  queue = queue.then(async () => {
    emit({ type: 'status', busy: true });
    try { await provider.handle(text, { emit, requestApproval, voice }); }
    catch (err) { emit({ type: 'activity', id: randomUUID(), text: `Agent error: ${err.message}`, status: 'error' }); }
    emit({ type: 'status', busy: false });
  });
}

const api = createApi({ store, memory, runs, usage, runTurn, resolveApproval, emit });

// --- http ------------------------------------------------------------------
function json(res, code, body) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); }
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

async function serveStatic(req, res) {
  let path;
  try { path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)); } catch { return json(res, 400, { error: 'bad path' }); }
  const file = join(WEB_DIR, path === '/' ? 'index.html' : path);
  if (!file.startsWith(WEB_DIR)) return json(res, 403, { error: 'forbidden' });
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    res.end(data);
  } catch { json(res, 404, { error: 'not found' }); }
}

async function internal(req, res, url) {
  if (!safeEqual(bearer(req), internalToken)) return json(res, 401, { error: 'unauthorized' });
  if (url.pathname === '/internal/tools' && req.method === 'GET') return json(res, 200, { tools: tools.definitions() });
  if (url.pathname === '/internal/tool' && req.method === 'POST') {
    const { name, arguments: args } = await readJson(req);
    const ctx = provider.turnContext?.();
    if (!ctx) return json(res, 200, { ok: false, error: 'no active turn' });
    try { return json(res, 200, { ok: true, result: await tools.call(name, args, ctx) }); }
    catch (err) { return json(res, 200, { ok: false, error: err.message }); }
  }
  json(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const blocked = gate.check(req);
    if (blocked) return json(res, blocked.code, { error: blocked.error });
    const url = new URL(req.url, 'http://x');
    const { pathname } = url;

    if (pathname.startsWith('/internal/')) return await internal(req, res, url);
    const isApi = pathname === '/events' || pathname.startsWith('/api/');
    if (!isApi) {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      return serveStatic(req, res); // the shell itself holds no secrets
    }
    if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

    if (pathname === '/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(snapshotOf(state))}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (!(await api(req, res, url, json))) json(res, 404, { error: 'not found' });
  } catch (err) {
    if (!res.headersSent) json(res, Number.isInteger(err.code) ? err.code : 500, { error: Number.isInteger(err.code) ? err.message : 'server error' });
    else console.error(err);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Obelisk core [${provider.name}] listening on http://${HOST}:${PORT}/#token=${token}`);
  console.log(`data: ${dataDir}   projects: ${projectsRoot}`);
  if (generated) console.log('OBELISK_TOKEN not set: generated a temporary token for this run.');
  if (staleRuns) console.log(`marked ${staleRuns} interrupted run(s) as failed.`);
  if (HOST !== '127.0.0.1') console.warn(`WARNING: bound to ${HOST}. Expose only via the tailnet; set OBELISK_ALLOWED_HOSTS.`);
  const keys = leftoverKeys();
  if (keys.length) console.warn(`NOTE: ${keys.join(', ')} set in this environment. Claude children never receive it (scrubbed), so billing stays on your subscription.`);
});

function shutdown() {
  runs.shutdown(); provider.close?.();
  server.close(); store.close(); process.exit(0);
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
