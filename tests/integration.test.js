import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { openStore, TERMINAL } from '../server/store.js';
import { createRunExecutor } from '../server/runs.js';
import { createUsage } from '../server/usage.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = resolve(HERE, 'fixtures/fake-claude.js');
const ROOT = resolve(HERE, '..');
const tmp = () => mkdtempSync(join(tmpdir(), 'obelisk-it-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' });

function makeProjects() {
  const root = tmp(); const repo = join(root, 'demo'); mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  mkdirSync(join(root, 'notarepo'));
  return { root, repo };
}
function harness(opts = {}) {
  const { root, repo } = makeProjects(); const dataDir = tmp(); const events = [];
  const store = openStore(dataDir); const emit = (e) => events.push(e);
  const usage = createUsage({ store, emit });
  const runs = createRunExecutor({ store, emit, usage, projectsRoot: root, dataDir, claudeBin: FAKE, ...opts });
  return { store, runs, events, usage, root, repo, dataDir };
}
async function settle(h, id, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (TERMINAL.has(h.store.getRun(id).status)) return h.store.getRun(id); await sleep(25); }
  throw new Error(`run ${id} never reached a terminal state (${h.store.getRun(id).status})`);
}

test('run: success in a worktree, diff, metrics, usage, key scrub, never on main', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
  const h = harness();
  const r = await h.runs.start({ project: 'demo', prompt: '-rf do the thing' }); // dash-leading prompt must be safe
  const done = await settle(h, r.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.match(done.result_text, /key=absent/); assert.match(done.result_text, /prompt=-rf do the thing/);
  assert.equal(done.model, 'fake-model'); assert.equal(done.cost_usd, 0.01);
  assert.ok(done.branch.startsWith('obelisk/run-')); assert.ok(existsSync(join(done.worktree, 'hello.txt')));
  assert.equal(existsSync(join(h.repo, 'hello.txt')), false, 'main checkout must stay untouched');
  const d = await h.runs.diff(r.id);
  assert.match(d.diff, /hello\.txt/); assert.match(d.stat, /1 file changed/);
  assert.equal(h.usage.get().five_hour.utilization, 0.25);
  const detail = h.runs.detail(r.id);
  assert.ok(detail.events.some((e) => e.kind === 'tool' && e.text.startsWith('Write')));
  // DB write precedes announcement: the last announced run state equals the stored one
  const lastRun = [...h.events].reverse().find((e) => e.type === 'run').run;
  assert.equal(lastRun.status, 'succeeded');
  delete process.env.ANTHROPIC_API_KEY;
});

test('run: model is chosen per run, validated, with a default', async () => {
  const h = harness({ model: 'sonnet' });
  const a = await h.runs.start({ project: 'demo', prompt: 'a', model: 'haiku' });
  const b = await h.runs.start({ project: 'demo', prompt: 'b' });
  assert.match((await settle(h, a.id)).result_text, /model=haiku/);
  assert.match((await settle(h, b.id)).result_text, /model=sonnet/);
  for (const bad of ['--evil', 'a b', 'x'.repeat(80), '../x']) await assert.rejects(h.runs.start({ project: 'demo', prompt: 'x', model: bad }), /invalid model/);
});

test('run: a question with no changes is a stall -> failed with a clear reason', async () => {
  process.env.FAKE_MODE = 'question';
  const h = harness(); const r = await h.runs.start({ project: 'demo', prompt: 'x' });
  const done = await settle(h, r.id); delete process.env.FAKE_MODE;
  assert.equal(done.status, 'failed'); assert.equal(done.outcome, 'stalled'); assert.match(done.error, /question/);
});

test('run: non-zero exit, timeout, cancel and spawn failure all end terminal', async () => {
  process.env.FAKE_MODE = 'fail';
  let h = harness(); let r = await h.runs.start({ project: 'demo', prompt: 'x' });
  let done = await settle(h, r.id);
  assert.equal(done.status, 'failed'); assert.match(done.error, /boom/);

  process.env.FAKE_MODE = 'hang';
  h = harness({ timeoutMs: 400 }); r = await h.runs.start({ project: 'demo', prompt: 'x' });
  done = await settle(h, r.id); assert.equal(done.status, 'timed_out');

  h = harness(); r = await h.runs.start({ project: 'demo', prompt: 'x' });
  await sleep(500); h.runs.cancel(r.id);
  done = await settle(h, r.id); assert.equal(done.status, 'cancelled');
  delete process.env.FAKE_MODE;

  h = harness({ claudeBin: '/nonexistent/claude' }); r = await h.runs.start({ project: 'demo', prompt: 'x' });
  done = await settle(h, r.id); assert.equal(done.status, 'failed'); assert.match(done.error, /could not start claude/);
});

test('run: concurrency limit queues, queued runs can be cancelled; bad projects rejected', async () => {
  process.env.FAKE_MODE = 'hang';
  const h = harness({ maxConcurrent: 1 });
  const a = await h.runs.start({ project: 'demo', prompt: 'a' }); const b = await h.runs.start({ project: 'demo', prompt: 'b' });
  await sleep(300);
  assert.equal(h.store.getRun(b.id).status, 'queued'); assert.equal(h.runs.activeCount(), 1);
  h.runs.cancel(b.id); assert.equal(h.store.getRun(b.id).status, 'cancelled');
  h.runs.cancel(a.id); await settle(h, a.id); delete process.env.FAKE_MODE;
  for (const bad of ['../demo', 'notarepo', 'missing', '', 'a/b', '.hidden']) await assert.rejects(h.runs.start({ project: bad, prompt: 'x' }), /project|invalid|git/);
  await assert.rejects(h.runs.start({ project: 'demo', prompt: '   ' }), /prompt required/);
  assert.deepEqual(h.runs.projects(), ['demo']);
});

// ---------------- full server, Claude provider through the real MCP bridge ----------------
function freePort() { return new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function bootServer(env) {
  const child = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  return { child, log: () => log, stop: () => new Promise((r) => { child.once('close', r); child.kill('SIGTERM'); }) };
}
async function waitUp(port) { for (let i = 0; i < 100; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`); if (r.ok) return; } catch { /* retry */ } await sleep(50); } throw new Error('server did not start'); }
function raw(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((res, rej) => { const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (x) => { let s = ''; x.on('data', (c) => { s += c; }); x.on('end', () => res({ status: x.statusCode, body: s })); }); r.on('error', rej); if (body) r.write(body); r.end(); });
}
async function sse(port, token, onEvent) {
  const ac = new AbortController(); const res = await fetch(`http://127.0.0.1:${port}/events`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  (async () => { let buf = ''; try { for await (const c of res.body.pipeThrough(new TextDecoderStream())) { buf += c; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); if (b.startsWith('data: ')) onEvent(JSON.parse(b.slice(6))); } } } catch { /* aborted */ } })();
  return () => ac.abort();
}
const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(25); } throw new Error('timeout waiting'); };

test('server e2e: claude provider -> MCP bridge -> card, approvals, persistence, web boundary', async () => {
  const port = await freePort(); const dataDir = tmp(); const { root } = makeProjects();
  const env = { OBELISK_PORT: String(port), OBELISK_TOKEN: 'tok', OBELISK_PROVIDER: 'claude', OBELISK_CLAUDE_BIN: FAKE, OBELISK_DATA_DIR: dataDir, OBELISK_PROJECTS_ROOT: root };
  let srv = bootServer(env); await waitUp(port);
  const auth = { authorization: 'Bearer tok', 'content-type': 'application/json', host: `127.0.0.1:${port}` };
  try {
    // web boundary
    assert.equal((await raw(port, { headers: { host: 'evil.example' } })).status, 421);
    assert.equal((await raw(port, { path: '/', headers: { host: `127.0.0.1:${port}` } })).status, 200, 'the root serves index.html');
    assert.equal((await raw(port, { path: '/api/runs', headers: { host: `127.0.0.1:${port}` } })).status, 401);
    assert.equal((await raw(port, { method: 'POST', path: '/api/message', body: '{"text":"x"}', headers: { ...auth, origin: 'https://evil.example' } })).status, 403);
    assert.equal((await raw(port, { path: '/internal/tools', headers: { host: `127.0.0.1:${port}`, authorization: 'Bearer tok' } })).status, 401, 'user token must not open the internal channel');

    const events = []; const stop = await sse(port, 'tok', (e) => events.push(e));
    await raw(port, { method: 'POST', path: '/api/message', headers: auth, body: JSON.stringify({ text: 'hello brain' }) });
    await waitFor(() => events.find((e) => e.type === 'card' && e.card.id === 'fake'));
    await waitFor(() => events.filter((e) => e.type === 'status').at(-1)?.busy === false && events.some((e) => e.type === 'message.end'));
    // cards can be removed via the API (and the removal is persisted)
    await raw(port, { method: 'POST', path: '/api/message', headers: auth, body: JSON.stringify({ text: 'again' }) });
    await waitFor(() => events.filter((e) => e.type === 'status').at(-1)?.busy === false);
    assert.equal((await raw(port, { method: 'DELETE', path: '/api/cards/fake', headers: auth })).status, 200);
    await waitFor(() => events.some((e) => e.type === 'card.remove' && e.id === 'fake'));
    const act = await raw(port, { method: 'POST', path: '/api/cards/nope/action', headers: auth, body: '{"action":"pause"}' });
    assert.equal(act.status, 404, 'card actions are routed to the live-card module');
    await raw(port, { method: 'POST', path: '/api/message', headers: auth, body: JSON.stringify({ text: 'hello brain' }) });
    await waitFor(() => events.filter((e) => e.type === 'card' && e.card.id === 'fake').length >= 2);
    const text = events.filter((e) => e.type === 'message.delta').map((e) => e.text).join('');
    assert.match(text, /echo: hello brain\s+\[Board on screen: "Main", \d+ cards?\. New cards go there unless I name another board\.\] \[\d+ tools\]/, 'the model is told which board is on screen');
    assert.ok(events.some((e) => e.type === 'activity' && e.id === 'tu1' && e.status === 'done'));
    assert.equal(events.find((e) => e.type === 'usage').usage.five_hour.utilization, 0.25);

    // approval-gated tool: start_run blocks until a tap
    await raw(port, { method: 'POST', path: '/api/message', headers: auth, body: JSON.stringify({ text: 'please approve this' }) });
    const req = await waitFor(() => events.find((e) => e.type === 'approval.request'));
    assert.equal(req.action, 'run.start');
    assert.equal((await raw(port, { method: 'POST', path: '/api/approve', headers: auth, body: JSON.stringify({ id: req.id, approved: false }) })).status, 200);
    await waitFor(() => events.some((e) => e.type === 'activity' && e.id === 'tu2' && e.status === 'done'));
    assert.equal(events.some((e) => e.type === 'run'), false, 'a denied approval must not start a run');
    await waitFor(() => events.filter((e) => e.type === 'status').at(-1)?.busy === false);
    stop();

    // user-initiated run + memory via the API
    const mk = await raw(port, { method: 'POST', path: '/api/memory/n.md', headers: auth, body: '{}' }); assert.equal(mk.status, 404); // POST is not a memory route
    assert.equal((await raw(port, { method: 'PUT', path: '/api/memory/n.md', headers: auth, body: JSON.stringify({ content: 'remember me' }) })).status, 200);
    assert.equal((await raw(port, { method: 'PUT', path: '/api/memory/..%2Fx.md', headers: auth, body: '{"content":"x"}' })).status, 400);
    assert.match((await raw(port, { path: '/api/memory/n.md', headers: auth })).body, /remember me/);
    const rr = JSON.parse((await raw(port, { method: 'POST', path: '/api/runs', headers: auth, body: JSON.stringify({ project: 'demo', prompt: 'make a file' }) })).body).run;
    await waitFor(() => JSON.parse(execFileSync('curl', ['-s', '-H', 'authorization: Bearer tok', `http://127.0.0.1:${port}/api/runs/${rr.id}`]).toString()).run.status === 'succeeded');

    // restart: state survives
    await srv.stop(); srv = bootServer(env); await waitUp(port);
    const snap = await new Promise(async (res) => { const s = await sse(port, 'tok', (e) => { if (e.type === 'snapshot') { s(); res(e.state); } }); });
    assert.ok(snap.cards.fake, 'card survived restart'); assert.ok(snap.messages.some((m) => m.text === 'hello brain'));
    assert.ok(Object.values(snap.runs).some((r) => r.id === rr.id && r.status === 'succeeded')); assert.equal(snap.usage.five_hour.utilization, 0.25);
  } finally { await srv.stop(); }
});

test('local provider: streams, runs a tool call, strips <think>, keeps history, survives a dead server', async () => {
  const { createLocalProvider } = await import('../server/providers/local.js');
  const seen = [];
  const sse = (res, objs) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const o of objs) res.write(`data: ${JSON.stringify(o)}\n\n`); res.end('data: [DONE]\n\n'); };
  const server = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c; const body = JSON.parse(b); seen.push(body);
    const last = body.messages.at(-1);
    if (last.role === 'user') return sse(res, [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'usage', arguments: '{' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }] }]);
    sse(res, [{ choices: [{ delta: { content: '<thi' } }] }, { choices: [{ delta: { content: 'nk>secret</think>All ' } }] }, { choices: [{ delta: { content: 'done.' } }] }]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const calls = []; const events = [];
  const tools = { definitions: () => [{ name: 'usage', description: 'u', inputSchema: { type: 'object', properties: {} } }], call: async (n, a) => { calls.push([n, a]); return 'ok-result'; } };
  const p = createLocalProvider({ tools, baseUrl: base, model: 'm' });
  await p.handle('hello', { emit: (e) => events.push(e), requestApproval: async () => true });
  assert.deepEqual(calls, [['usage', {}]]);
  const said = events.filter((e) => e.type === 'message.delta').map((e) => e.text).join('');
  assert.equal(said, 'All done.'); assert.ok(!said.includes('secret'));
  assert.equal(events.filter((e) => e.type === 'activity').at(-1).status, 'done');
  assert.equal(seen[1].messages.at(-1).role, 'tool'); assert.equal(seen[1].tools[0].function.name, 'usage');
  await p.handle('again', { emit: () => {}, requestApproval: async () => true });
  assert.ok(seen.at(-1).messages.filter((m) => m.role === 'user').length >= 2, 'history carries over');
  server.close();
  await assert.rejects(p.handle('x', { emit: () => {}, requestApproval: async () => true }), /could not reach the local model server/);
});

test('hybrid: local first; escalates on ask_claude, on request, and when the server is down (never when local-only)', async () => {
  const { createHybridProvider } = await import('../server/providers/hybrid.js');
  const { createLocalProvider } = await import('../server/providers/local.js');
  const sse = (res, objs) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const o of objs) res.write(`data: ${JSON.stringify(o)}\n\n`); res.end('data: [DONE]\n\n'); };
  let behaviour = 'answer'; const offered = [];
  const server = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c; offered.push(JSON.parse(b).tools.map((t) => t.function.name));
    if (behaviour === 'escalate') return sse(res, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'e1', function: { name: 'ask_claude', arguments: '{"reason":"hard"}' } }] } }] }]);
    sse(res, [{ choices: [{ delta: { content: 'local answer' } }] }]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tools = { definitions: () => [{ name: 'usage', description: 'u', inputSchema: { type: 'object', properties: {} } }, { name: 'steer_session', description: 's', inputSchema: { type: 'object', properties: {} } }], call: async () => 'x' };
  const local = createLocalProvider({ tools, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm', allow: ['usage'] });
  const asked = []; const claude = { handle: async (t) => { asked.push(t); }, turnContext: () => null };
  let mode = 'auto'; const brains = []; const h = createHybridProvider({ local, claude, getMode: () => mode, onBrain: (b) => brains.push(b) });
  const ctx = () => ({ emit: () => {}, requestApproval: async () => true });

  await h.handle('hi', ctx()); assert.deepEqual(asked, []); assert.deepEqual(brains, ['local']);
  assert.deepEqual(offered.at(-1), ['usage', 'ask_claude'], 'small tool set plus the escalation tool; steer_session withheld');
  behaviour = 'escalate'; await h.handle('prove p != np', ctx()); assert.deepEqual(asked, ['prove p != np']); assert.deepEqual(brains.slice(-2), ['local', 'claude'], 'orb colour follows the escalation');
  behaviour = 'answer'; await h.handle('ask claude: plan my week', ctx()); assert.equal(asked.at(-1), 'plan my week');
  mode = 'local'; behaviour = 'answer'; offered.length = 0; await h.handle('hard thing', ctx());
  assert.equal(asked.length, 2, 'local-only never calls Claude'); assert.ok(!offered.at(-1).includes('ask_claude'), 'no escalation tool offered');
  mode = 'claude'; await h.handle('x', ctx()); assert.equal(asked.at(-1), 'x');
  server.close(); server.closeAllConnections(); mode = 'auto'; await h.handle('down?', ctx()); assert.equal(asked.at(-1), 'down?', 'unreachable local falls back, visibly');
  mode = 'local'; await assert.rejects(h.handle('down', ctx()), /could not reach/);
});

test('files over HTTP: upload, read back as JSON, limits, auth, survives a restart, deleted with its card', async () => {
  const port = await freePort(); const dataDir = tmp();
  const env = { OBELISK_PORT: String(port), OBELISK_TOKEN: 'tok', OBELISK_PROVIDER: 'mock', OBELISK_DATA_DIR: dataDir };
  let srv = bootServer(env); await waitUp(port);
  const host = `127.0.0.1:${port}`, auth = { authorization: 'Bearer tok', host };
  const up = (name, body, headers = auth) => raw(port, { method: 'POST', path: `/api/files?name=${encodeURIComponent(name)}`, headers: { ...headers, 'content-type': 'application/octet-stream', 'content-length': String(Buffer.byteLength(body)) }, body });
  try {
    const r = await up('todo.md', '# Todo\n- ship it\n');
    assert.equal(r.status, 201, r.body);
    const card = JSON.parse(r.body).card;
    assert.equal(card.kind, 'file'); assert.equal(card.summary, 'Todo'); assert.equal(card.board, 'main');
    const got = await raw(port, { path: `/api/files/${card.id}`, headers: auth });
    assert.equal(got.status, 200); assert.match(got.body, /^\{/, 'contents come back inside JSON, never as a page');
    assert.equal(JSON.parse(got.body).text, '# Todo\n- ship it\n');
    assert.equal((await up('x.md', 'hi', { host })).status, 401, 'needs the token');
    assert.equal((await up('x.md', 'hi', { ...auth, origin: 'https://evil.example' })).status, 403, 'cross-origin upload refused');
    assert.equal((await up('a.bin', '\u0000\u0001')).status, 400);
    assert.equal((await up('big.txt', 'z'.repeat(1024 * 1024 + 10))).status, 413);
    assert.equal((await raw(port, { path: '/api/files/..%2F..%2Fobelisk.db', headers: auth })).status, 404);
    assert.ok(existsSync(join(dataDir, 'files', card.id)));

    await srv.stop(); srv = bootServer(env); await waitUp(port);
    assert.equal(JSON.parse((await raw(port, { path: `/api/files/${card.id}`, headers: auth })).body).text, '# Todo\n- ship it\n', 'kept across a restart');

    assert.equal((await raw(port, { method: 'DELETE', path: `/api/cards/${card.id}`, headers: auth })).status, 200);
    assert.equal((await raw(port, { path: `/api/files/${card.id}`, headers: auth })).status, 404);
    assert.ok(!existsSync(join(dataDir, 'files', card.id)), 'the file goes with its card');
  } finally { await srv.stop(); }
});
test('run approvals: tool calls outside the allowlist ask on the HUD; approve, deny, withdrawn on cancel', async () => {
  const port = await freePort(); const dataDir = tmp(); const { root } = makeProjects();
  const env = { OBELISK_PORT: String(port), OBELISK_TOKEN: 'tok', OBELISK_PROVIDER: 'mock', OBELISK_CLAUDE_BIN: FAKE, OBELISK_DATA_DIR: dataDir, OBELISK_PROJECTS_ROOT: root, FAKE_MODE: 'permit' };
  const srv = bootServer(env); await waitUp(port);
  const auth = { authorization: 'Bearer tok', 'content-type': 'application/json', host: `127.0.0.1:${port}` };
  const events = []; const stop = await sse(port, 'tok', (e) => events.push(e));
  const answer = (id, approved) => raw(port, { method: 'POST', path: '/api/approve', headers: auth, body: JSON.stringify({ id, approved }) });
  const runOf = (id) => JSON.parse(execFileSync('curl', ['-s', '-H', 'authorization: Bearer tok', `http://127.0.0.1:${port}/api/runs/${id}`]).toString()).run;
  try {
    const r = JSON.parse((await raw(port, { method: 'POST', path: '/api/runs', headers: auth, body: JSON.stringify({ project: 'demo', prompt: 'cmd: npm install left-pad | cmd: rm -rf build' }) })).body).run;
    const a1 = await waitFor(() => events.find((e) => e.type === 'approval.request'));
    assert.equal(a1.action, 'run.tool'); assert.match(a1.detail, /^demo run [0-9a-f]{8}: run: npm install left-pad$/);
    await answer(a1.id, true);
    const a2 = await waitFor(() => events.filter((e) => e.type === 'approval.request')[1]);
    assert.match(a2.detail, /rm -rf build/);
    await answer(a2.id, false);
    await waitFor(() => runOf(r.id).status === 'succeeded');
    assert.match(runOf(r.id).result_text, /decisions=allow,deny/);

    // an approval nobody answered is withdrawn when its run is cancelled
    const w = JSON.parse((await raw(port, { method: 'POST', path: '/api/runs', headers: auth, body: JSON.stringify({ project: 'demo', prompt: 'cmd: make deploy' }) })).body).run;
    const a3 = await waitFor(() => events.filter((e) => e.type === 'approval.request')[2]);
    await raw(port, { method: 'POST', path: `/api/runs/${w.id}/cancel`, headers: auth });
    await waitFor(() => events.some((e) => e.type === 'approval.resolved' && e.id === a3.id && e.approved === false));
    await waitFor(() => runOf(w.id).status === 'cancelled');
  } finally { stop(); await srv.stop(); }
});

test('cards by hand: validated, fresh ids, the board on screen, only hand-made kinds', async () => {
  const port = await freePort(); const dataDir = tmp();
  const srv = bootServer({ OBELISK_PORT: String(port), OBELISK_TOKEN: 'tok', OBELISK_PROVIDER: 'mock', OBELISK_DATA_DIR: dataDir });
  await waitUp(port);
  const auth = { authorization: 'Bearer tok', 'content-type': 'application/json', host: `127.0.0.1:${port}` };
  const add = (card, headers = auth) => raw(port, { method: 'POST', path: '/api/cards', headers, body: JSON.stringify(card) });
  try {
    await raw(port, { method: 'POST', path: '/api/boards', headers: auth, body: JSON.stringify({ name: 'Gym' }) });
    await raw(port, { method: 'POST', path: '/api/boards/gym/activate', headers: auth });
    const r = await add({ kind: 'todo', title: 'Groceries', tasks: ['eggs', 'milk'] });
    assert.equal(r.status, 201, r.body);
    const c = JSON.parse(r.body).card;
    assert.match(c.id, /^m[0-9a-f]{8}$/); assert.equal(c.board, 'gym', 'lands on the board on screen'); assert.deepEqual(c.items.map((i) => i.text), ['eggs', 'milk']);
    assert.equal(JSON.parse((await add({ kind: 'timer', title: 'Tea', seconds: 180 })).body).card.state, 'running');
    assert.equal(JSON.parse((await add({ kind: 'note', title: 'N', text: 'hi', board: 'main', id: 'evil', uses: ['x'] })).body).card.board, 'main');
    const n = JSON.parse((await add({ kind: 'note', title: 'N2', id: 'evil' })).body).card; assert.notEqual(n.id, 'evil', 'the id is always fresh');
    for (const bad of [{ kind: 'file', title: 'x' }, { kind: 'loading', title: 'x' }, { kind: 'thread', title: 'x', href: 'https://www.reddit.com/r/aa/comments/abc123/' }, { kind: 'note', title: '' }, { kind: 'link', title: 'x', href: 'javascript:alert(1)' }, { kind: 'timer', title: 't', seconds: 0 }])
      assert.equal((await add(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await add({ kind: 'note', title: 'x' }, { ...auth, authorization: 'Bearer nope' })).status, 401);
    assert.equal((await add({ kind: 'note', title: 'x' }, { ...auth, origin: 'https://evil.example' })).status, 403);
  } finally { await srv.stop(); }
});

test('"system status": five live host cards on the board on screen, then samples stream in', async () => {
  const port = await freePort(); const dataDir = tmp();
  const srv = bootServer({ OBELISK_PORT: String(port), OBELISK_TOKEN: 'tok', OBELISK_PROVIDER: 'mock', OBELISK_DATA_DIR: dataDir });
  await waitUp(port);
  const auth = { authorization: 'Bearer tok', 'content-type': 'application/json', host: `127.0.0.1:${port}` };
  const events = []; const stop = await sse(port, 'tok', (e) => events.push(e));
  try {
    await raw(port, { method: 'POST', path: '/api/boards', headers: auth, body: JSON.stringify({ name: 'Rig' }) });
    await raw(port, { method: 'POST', path: '/api/boards/rig/activate', headers: auth });
    await raw(port, { method: 'POST', path: '/api/message', headers: auth, body: JSON.stringify({ text: 'system status' }) });
    assert.match(events.find((e) => e.type === 'snapshot').web, /^[0-9a-f]{12}$/, 'snapshots carry the page files\' fingerprint');
    const made = await waitFor(() => { const c = events.filter((e) => e.type === 'card' && e.card.kind === 'sysmon'); return c.length >= 5 && c; });
    assert.deepEqual(made.map((e) => e.card.metric), ['cpu', 'ram', 'gpu', 'vram', 'disk']);
    assert.ok(made.every((e) => e.card.board === 'rig' && e.card.id === `sys-${e.card.metric}`));
    const sample = (await waitFor(() => events.find((e) => e.type === 'sys'), 10000)).sample;
    assert.ok(sample.cpu.cores > 0 && sample.ram.total > 0);
    assert.ok(sample.gpu.name || sample.gpu.error, 'a GPU reading, or why there is none');
    // by hand: one metric
    const r = await raw(port, { method: 'POST', path: '/api/cards', headers: auth, body: JSON.stringify({ kind: 'sysmon', metric: 'ram', title: 'RAM' }) });
    assert.equal(r.status, 201); assert.equal(JSON.parse(r.body).card.metric, 'ram');
    assert.equal((await raw(port, { method: 'POST', path: '/api/cards', headers: auth, body: JSON.stringify({ kind: 'sysmon', metric: 'nope', title: 'x' }) })).status, 400);
  } finally { stop(); await srv.stop(); }
});
