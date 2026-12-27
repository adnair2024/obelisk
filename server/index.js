// Obelisk core: zero-dependency HTTP + SSE server. Owns the agent, tools, memory,
// runs and approvals. Clients only render events and send input.
import http from 'node:http';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEvent, emptyState, snapshotOf, sanitizeCard } from './events.js';
import { createSysmon, METRICS, METRIC_NAMES } from './sysmon.js';
import { createProjects } from './projects.js';
import { createMockProvider } from './agent.js';
import { createClaudeProvider } from './providers/claude.js';
import { createLocalProvider } from './providers/local.js';
import { createHybridProvider } from './providers/hybrid.js';
import { parseCommand } from './commands.js';
import { leftoverKeys } from './env.js';
import { openStore, runSummary, TERMINAL } from './store.js';
import { decide, APPROVAL_TIMEOUT_MS } from './permit.js';
import { createGate, safeEqual } from './security.js';
import { createMemory } from './memory.js';
import { createUsage } from './usage.js';
import { createRunExecutor } from './runs.js';
import { createTools } from './tools.js';
import { createLive } from './live.js';
import { createBoards } from './boards.js';
import { createResearch } from './research.js';
import { createReddit } from './reddit.js';
import { createFiles } from './files.js';
import { createAnalysis } from './analysis.js';
import { createApi, readJson } from './api.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = process.env.OBELISK_HOST || '127.0.0.1';
const PORT = Number(process.env.OBELISK_PORT || 8787);
const WEB_DIR = join(ROOT, 'web');
// A fingerprint of the page files this core serves. Sent with every snapshot: a page that
// reconnects to a core serving different files (it was updated and restarted) reloads itself,
// instead of drawing new card kinds with old code.
const WEB_VERSION = (() => {
  const h = createHash('sha256');
  try { for (const f of readdirSync(WEB_DIR).sort()) { try { h.update(f).update(readFileSync(join(WEB_DIR, f))); } catch { /* a folder */ } } } catch { /* no web dir */ }
  return h.digest('hex').slice(0, 12);
})();
const dataDir = resolve(process.env.OBELISK_DATA_DIR || join(ROOT, 'data'));
const projectsRoot = resolve(process.env.OBELISK_PROJECTS_ROOT || join(ROOT, '..'));

// --provider=x works in every shell (inline VAR=x does not on Windows); the env var is the fallback.
const providerName = process.argv.find((a) => a.startsWith('--provider='))?.slice(11) || process.env.OBELISK_PROVIDER || 'mock';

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
let files = null; // created once boards exist; emit() needs it for removals
let sysmon = null; // host status sampler (sysmon.js); emit() pokes it when a status card appears

function persist(ev) {
  switch (ev.type) {
    case 'message.end': { const m = state.messages.find((x) => x.id === ev.id); if (m) store.saveMessage(m); break; }
    case 'card': store.saveCard(ev.card); break;
    case 'card.remove': store.removeCard(ev.id); break;
    case 'activity': store.saveActivity(ev); break;
    case 'boards': store.setKV('boards', ev.boards); store.setKV('activeBoard', ev.active); break;
  }
}
function emit(ev) {
  // a card stays on its board when replaced; a new one lands on the board on screen
  if (ev.type === 'card' && !ev.card.board) ev = { ...ev, card: { ...ev.card, board: state.cards[ev.card.id]?.board || state.activeBoard || 'main' } };
  if (ev.type === 'card.remove' && state.cards[ev.id]?.kind === 'file') files?.forget(ev.id); // the file goes with its card
  if (ev.type === 'card' && ev.card.kind === 'sysmon') setTimeout(() => sysmon?.tick(), 50); // a new status card: numbers now, not in 2 s
  applyEvent(state, ev);
  try { persist(ev); } catch (err) { console.error('persist failed:', err.message); }
  const frame = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(frame);
}
// --- control: brain mode + time-boxed auto-approve. Changed ONLY by the user (typed/spoken phrase or the UI), never by a tool. ---
const AUTO_CAP = 5;      // auto-approvals per enabling
const AUTO_ACTIONS = new Set(['run.start']); // never steer_session or anything that sends/pushes/deletes
let autoUntil = 0, autoUsed = 0, brainMode = store.getKV('brainMode') || 'auto';
let activeBrain = providerName === 'hybrid' ? (brainMode === 'claude' ? 'claude' : 'local') : providerName; // who is answering: drives the orb colour
const modelOf = { claude: process.env.OBELISK_CLAUDE_MODEL || 'haiku', local: process.env.OBELISK_LOCAL_MODEL || 'qwen3:8b', mock: 'demo', analysis: process.env.OBELISK_ANALYSIS_MODEL || 'sonnet' };
// jobs: background Claude work (research, file analysis) and the model each uses, for the ORB view.
const backgroundJobs = () => [...research.list(), ...analysis.list()];
const control = () => ({ hybrid: providerName === 'hybrid', mode: brainMode, auto_until: autoUntil > Date.now() ? autoUntil : 0, active: activeBrain, model: modelOf[activeBrain] || '', models: providerName === 'hybrid' ? { local: modelOf.local, claude: modelOf.claude } : { [providerName]: modelOf[providerName] || '' }, analysis_model: modelOf.analysis, jobs: backgroundJobs(), reddit: reddit.enabled });
function setActive(b) { if (b !== activeBrain) { activeBrain = b; pushControl(); } }
function pushControl() { emit({ type: 'control', control: control() }); }
function setAuto(ms) {
  autoUntil = ms > 0 ? Date.now() + ms : 0; autoUsed = 0; pushControl();
  if (ms > 0) setTimeout(pushControl, ms + 250).unref();
}
function setBrain(mode) { brainMode = mode; store.setKV('brainMode', mode); activeBrain = mode === 'claude' ? 'claude' : 'local'; pushControl(); }

// timeoutMs/signal (permission prompts from Claude Code children): the approval resolves
// 'timeout' when nobody answers, and is withdrawn (false) when the asker goes away.
function requestApproval({ action, detail, timeoutMs = 0, signal = null }) {
  if (AUTO_ACTIONS.has(action) && Date.now() < autoUntil && !turnTaint.tainted && autoUsed < AUTO_CAP) {
    autoUsed++;
    emit({ type: 'activity', id: randomUUID(), text: `AUTO-APPROVED (${autoUsed}/${AUTO_CAP}): ${detail.slice(0, 160)}`, status: 'done' });
    return Promise.resolve(true);
  }
  const id = randomUUID();
  return new Promise((done) => {
    let timer = null;
    const finish = (v) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); done(v); };
    const onAbort = () => { if (pending.delete(id)) { emit({ type: 'approval.resolved', id, approved: false }); finish(false); } };
    pending.set(id, finish);
    emit({ type: 'approval.request', id, action, detail });
    if (timeoutMs) timer = setTimeout(() => { if (pending.delete(id)) { emit({ type: 'approval.resolved', id, approved: false }); finish('timeout'); } }, timeoutMs);
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort); }
  });
}
function resolveApproval(id, approved) {
  const done = pending.get(id); if (!done) return false;
  pending.delete(id); emit({ type: 'approval.resolved', id, approved }); done(approved); return true;
}

const usage = createUsage({ store, emit });
state.usage = usage.get();
// Connector writes (send, create, delete...) from the brain: ask on the HUD (default), or "off" to let them through, logged.
const CONNECTOR_WRITES = /^(off|false|0|no)$/i.test(process.env.OBELISK_CONNECTOR_APPROVAL || '') ? 'allow' : 'ask';
const internalUrl = `http://127.0.0.1:${PORT}`; // Claude Code children call back here (MCP tools, permission prompts)
const runs = createRunExecutor({
  store, emit, usage, projectsRoot, dataDir, internalUrl, internalToken,
  claudeBin: process.env.OBELISK_CLAUDE_BIN || 'claude',
  model: process.env.OBELISK_RUN_MODEL || 'sonnet', // coding runs: stronger default; override per run
  timeoutMs: Number(process.env.OBELISK_RUN_TIMEOUT_MIN || 30) * 60_000,
  tools: process.env.OBELISK_RUN_TOOLS ? process.env.OBELISK_RUN_TOOLS.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
});
const projects = createProjects({ projectsRoot });
// Project cards onto a board, laid out together; errors per project are returned, not thrown.
async function showProjects(refs, board) {
  const made = [], errors = [];
  for (const ref of refs) {
    try { const c = await projects.card(ref); emit({ type: 'card', card: { ...c, board } }); made.push(c); }
    catch (err) { errors.push(`${ref}: ${err.message}`); }
  }
  if (made.length) emit({ type: 'arrange', board, ids: made.map((c) => c.id) });
  return { made, errors };
}
const live = createLive({ state, emit });
live.start(); // marks anything that ended while the core was off, then watches deadlines
const boards = createBoards({ state, emit, store });
const reddit = createReddit(); // off unless OBELISK_REDDIT_CLIENT_ID / _SECRET are set
const research = createResearch({ emit, boards, state, usage, dataDir, reddit, claudeBin: process.env.OBELISK_CLAUDE_BIN || 'claude', model: process.env.OBELISK_RESEARCH_MODEL || 'sonnet', timeoutMs: Number(process.env.OBELISK_RESEARCH_TIMEOUT_MIN || 15) * 60_000, onJobs: () => pushControl() });
files = createFiles({ dataDir, state, emit, boards });
sysmon = createSysmon({ state, emit, watching: () => clients.size > 0 }); // samples only while a status card exists and a screen is open
sysmon.start();
const analysis = createAnalysis({ emit, boards, state, files, usage, dataDir, claudeBin: process.env.OBELISK_CLAUDE_BIN || 'claude', model: process.env.OBELISK_ANALYSIS_MODEL || 'sonnet', timeoutMs: Number(process.env.OBELISK_ANALYSIS_TIMEOUT_MIN || 15) * 60_000, onJobs: () => pushControl() });
const rawTools = createTools({ memory, runs, store, usage, emit, live, boards, research, files, analysis, cards: () => state.cards, said: () => turnText, projects, showProjects });

// --- taint: has this turn read anything an outsider could have written? ------------------
// Auto-approve is refused for the rest of a turn once it has. Only tools that return nothing
// external (or only our own data) leave a turn clean.
const CLEAN_TOOLS = new Set(['show_card', 'remove_card', 'card_control', 'board_control', 'research', 'analyze_files', 'usage', 'list_projects', 'memory_remember', 'ask_claude']);
let turnTaint = { tainted: false };
let turnText; // the user's message for the turn running now: board arguments must come from it
const tools = {
  definitions: () => rawTools.definitions(),
  async call(name, args, ctx) { const r = await rawTools.call(name, args, ctx); if (!CLEAN_TOOLS.has(name)) turnTaint.tainted = true; return r; },
};

// --- provider --------------------------------------------------------------
const providers = {
  mock: () => createMockProvider({ research }),
  claude: () => createClaudeProvider({ internalUrl, internalToken, dataDir, usage }),
  local: () => makeLocal(),
  hybrid: () => createHybridProvider({ local: makeLocal(HYBRID_TOOLS), claude: providers.claude(), getMode: () => brainMode, onBrain: setActive }),
};
// A small model does better with fewer tools; the rest is reached by escalating to Claude.
const HYBRID_TOOLS = ['show_card', 'remove_card', 'card_control', 'board_control', 'research', 'youtube_search', 'reddit_search', 'project_info', 'analyze_files', 'list_files', 'find_in_files', 'read_file', 'memory_list', 'memory_read', 'memory_search', 'memory_remember', 'list_runs', 'list_projects', 'start_run', 'usage'];
function makeLocal(defaultAllow) {
  const env = process.env.OBELISK_LOCAL_TOOLS;
  return createLocalProvider({
    tools, baseUrl: process.env.OBELISK_LOCAL_URL || undefined, model: process.env.OBELISK_LOCAL_MODEL || undefined,
    apiKey: process.env.OBELISK_LOCAL_API_KEY || '', timeoutMs: Number(process.env.OBELISK_LOCAL_TIMEOUT_MIN || 10) * 60_000,
    allow: env ? env.split(',').map((x) => x.trim()).filter(Boolean) : defaultAllow,
  });
}
if (!providers[providerName]) { console.error(`Unknown or not-yet-implemented OBELISK_PROVIDER "${providerName}". Available: ${Object.keys(providers).join(', ')}`); process.exit(1); }
const provider = providers[providerName]();
state.control = control();

let queue = Promise.resolve();
function runTurn(text, { voice = false } = {}) {
  const id = randomUUID();
  emit({ type: 'message.start', id, role: 'user' });
  emit({ type: 'message.delta', id, text });
  emit({ type: 'message.end', id });
  queue = queue.then(async () => {
    emit({ type: 'status', busy: true });
    turnTaint = { tainted: false }; turnText = text;
    let cmd = parseCommand(text);
    if (cmd?.type === 'board' && cmd.name && !boards.find(cmd.name)) cmd = null; // not a board we have: the model decides what was meant
    if (cmd) { // handled by the core itself; no model sees it
      const say = (t) => { const mid = randomUUID(); emit({ type: 'message.start', id: mid, role: 'assistant' }); emit({ type: 'message.delta', id: mid, text: t }); emit({ type: 'message.end', id: mid }); };
      if (cmd.type === 'board') { const b = cmd.step ? boards.step(cmd.step) : boards.switchTo(cmd.name); say(`${b.name} board.`); }
      else if (cmd.type === 'projects' || cmd.type === 'project') {
        const board = cmd.board ? boards.target(cmd.board, null, text) : state.activeBoard;
        try {
          const f = cmd.type === 'projects' ? await projects.featured() : { source: 'one', refs: [cmd.name] };
          const { made, errors } = await showProjects(f.refs, board);
          const which = { pinned: 'your pinned projects', recent: 'your most recently pushed projects (set OBELISK_GITHUB_TOKEN to show your pinned ones)', local: 'your local projects (set OBELISK_GITHUB_USER for GitHub)', one: '' }[f.source];
          say(made.length ? `${cmd.type === 'projects' ? `Showing ${which}: ${made.map((c) => c.title).join(', ')}.` : `${made[0].title} is on the board.`}${errors.length ? ` Could not show ${errors.join('; ')}.` : ''}` : `Could not show ${errors.join('; ') || 'any projects'}.`);
        } catch (err) { say(`Could not list projects: ${err.message}`); }
      }
      else if (cmd.type === 'sysstatus') { // one card per metric, on the board on screen (moved here if they exist)
        const board = state.activeBoard, ids = METRICS.map((m) => 'sys-' + m);
        for (const m of METRICS) emit({ type: 'card', card: { ...sanitizeCard({ id: 'sys-' + m, kind: 'sysmon', metric: m, title: METRIC_NAMES[m] }), board } });
        emit({ type: 'arrange', board, ids });
        say('System status is on the board: CPU, RAM, GPU, VRAM and disk, updating every 2 seconds.');
      }
      else if (cmd.type === 'analyze') {
        try { const j = analysis.start({ question: cmd.question }); say(`Analysing ${j.files} file${j.files === 1 ? '' : 's'} with Claude (${modelOf.analysis}). The answer will appear on the board in a minute or two.`); }
        catch (err) { say(`Could not start the analysis: ${err.message}`); }
      }
      else if (cmd.type === 'auto') { setAuto(cmd.ms); say(cmd.ms ? `Auto-approve is on for ${Math.round(cmd.ms / 60_000)} minutes: only coding runs, only when this conversation has read nothing external, at most ${AUTO_CAP}. Say "turn off auto approve" to stop.` : 'Auto-approve is off.'); }
      else if (provider.name !== 'hybrid') say('That needs the hybrid brain (npm run start:hybrid).');
      else { setBrain(cmd.mode); say({ auto: 'Local first, Claude when needed.', claude: 'Everything goes to Claude now.', local: 'Local only: I will not use Claude.' }[cmd.mode]); }
      emit({ type: 'status', busy: false }); return;
    }
    // The model is told which board is on screen (the user sees only their own words).
    try { await provider.handle(`${text}\n\n${boards.onScreen()}`, { emit, requestApproval, voice }); }
    catch (err) { emit({ type: 'activity', id: randomUUID(), text: `Agent error: ${err.message}`, status: 'error' }); }
    emit({ type: 'status', busy: false });
  });
}

const api = createApi({ store, memory, runs, usage, runTurn, resolveApproval, emit, setAuto, setBrain, control, live, boards, research, files, analysis, projects, showProjects, cards: () => state.cards });

// --- http ------------------------------------------------------------------
function json(res, code, body) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); }
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

async function serveStatic(req, res) {
  let path;
  try { path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)); } catch { return json(res, 400, { error: 'bad path' }); }
  const file = join(WEB_DIR, path === '/' || path === sep ? 'index.html' : path); // normalize() turns '/' into '\' on Windows
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + sep)) return json(res, 403, { error: 'forbidden' });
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
  if (url.pathname === '/internal/permit' && req.method === 'POST') {
    const { context, tool_name: tool, input } = await readJson(req);
    const gone = new AbortController(); // the child exited (run ended or was cancelled): withdraw the card
    res.on('close', () => { if (!res.writableEnded) gone.abort(); });
    const args = input && typeof input === 'object' ? input : {};
    const decision = await decide({
      context: String(context || ''), tool: String(tool || ''), input: args,
      ask: ({ action, detail }) => requestApproval({ action, detail, timeoutMs: APPROVAL_TIMEOUT_MS, signal: gone.signal }),
      taint: () => { turnTaint.tainted = true; },
      connectorWrites: CONNECTOR_WRITES,
      log: (text) => emit({ type: 'activity', id: randomUUID(), text: text.slice(0, 300), status: 'done' }),
      runInfo: (id) => { const r = store.getRun(id); return r && { project: r.project, done: TERMINAL.has(r.status) }; },
    });
    return json(res, 200, decision);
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
      res.write(`data: ${JSON.stringify({ ...snapshotOf(state), web: WEB_VERSION })}\n\n`);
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
  if (provider.detail) console.log(`model: ${provider.detail}`);
  if (providerName === 'local') {
    const h = new URL(process.env.OBELISK_LOCAL_URL || 'http://127.0.0.1').hostname;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(h)) console.warn(`NOTE: your messages go to ${h}, which is not this machine.`);
  }
  if (CONNECTOR_WRITES === 'allow') console.log('connector approvals: off (sends, creates and deletes through your connectors run without asking; each is logged)');
  provider.warm?.(); // Claude brain: started now so connectors are connected before the first message
  if (staleRuns) console.log(`marked ${staleRuns} interrupted run(s) as failed.`);
  if (HOST !== '127.0.0.1') console.warn(`WARNING: bound to ${HOST}. Expose only via the tailnet; set OBELISK_ALLOWED_HOSTS.`);
  const keys = leftoverKeys();
  if (keys.length) console.warn(`NOTE: ${keys.join(', ')} set in this environment. Claude children never receive it (scrubbed), so billing stays on your subscription.`);
});

function shutdown() {
  runs.shutdown(); research.shutdown(); analysis.shutdown(); sysmon.stop(); provider.close?.();
  server.close(); store.close(); process.exit(0);
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
