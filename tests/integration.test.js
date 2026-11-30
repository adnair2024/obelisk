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
    await raw(port, { method: 'POST', path: '/api/message', headers: auth, body: JSON.stringify({ text: 'hello brain' }) });
    await waitFor(() => events.filter((e) => e.type === 'card' && e.card.id === 'fake').length >= 2);
    const text = events.filter((e) => e.type === 'message.delta').map((e) => e.text).join('');
    assert.match(text, /echo: hello brain \[\d+ tools\]/);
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
