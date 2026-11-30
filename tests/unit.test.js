import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { childEnv, leftoverKeys } from '../server/env.js';
import { parseLine, normalize, rateLimitWindows, outcomeTracker, STALLED, NO_CHANGES, OK } from '../server/stream.js';
import { openStore, RunStatus } from '../server/store.js';
import { createGate } from '../server/security.js';
import { createMemory } from '../server/memory.js';
import { sanitizeCard, emptyState, applyEvent } from '../server/events.js';
import { listSessions, postToSession, encodeCwd, SENT, NOT_LIVE, REFUSED } from '../server/sessions.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'obelisk-'));

test('childEnv strips ANTHROPIC_*, CLAUDE_CODE_*, CLAUDECODE and keeps the rest', () => {
  const e = childEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_FOO: '1', CLAUDECODE: '1', PATH: '/bin', HOME: '/h' }, { X: 'y' });
  assert.deepEqual(e, { PATH: '/bin', HOME: '/h', X: 'y' });
  assert.deepEqual(leftoverKeys({ ANTHROPIC_API_KEY: 'k', PATH: 'p' }), ['ANTHROPIC_API_KEY']);
});

test('stream parsing is defensive and normalizes events', () => {
  assert.equal(parseLine('not json'), null);
  assert.equal(parseLine('[1]'), null);
  assert.deepEqual(normalize({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } }, { type: 'text', text: 'hi' }] } }), [{ kind: 'tool', text: 'Read: a.js' }, { kind: 'text', text: 'hi' }]);
  assert.deepEqual(normalize({ type: 'assistant', message: 'garbage' }), []);
  assert.equal(normalize({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'bad' }] } })[0].kind, 'tool_error');
});

test('rate limit windows come from the real event shape', () => {
  const w = rateLimitWindows({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 1796014800, status: 'allowed' }, seven_day: { utilization: 0.21, resetsAt: 1796198400, status: 'allowed' } } } });
  assert.equal(w.five_hour.utilization, 0.05);
  assert.equal(w.seven_day.resetsAt, 1796198400);
  assert.equal(rateLimitWindows({ type: 'assistant' }), null);
  assert.equal(rateLimitWindows({ type: 'rate_limit_event', rate_limit_info: {} }), null);
});

test('outcome tracker: stalled only on positive evidence of no change', () => {
  const read = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }, { type: 'text', text: 'Which one?' }] } };
  const t = outcomeTracker(); t.observe(read);
  assert.equal(t.assess('Which one?'), STALLED);
  assert.equal(t.assess('All good.'), NO_CHANGES);
  t.observe({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__x__do', input: {} }] } });
  assert.equal(t.assess('Which one?'), OK); // unknown tools count as work
});

test('store: runs, events, stale reconciliation, HUD persistence', () => {
  const dir = tmp(); let s = openStore(dir);
  s.createRun({ id: 'r1', project: 'p', projectPath: '/x', prompt: 'do it', origin: 'user' });
  s.createRun({ id: 'r2', project: 'p', projectPath: '/x', prompt: 'again', origin: 'brain' });
  s.updateRun('r1', { status: RunStatus.RUNNING, evil_column: 'x', cost_usd: 1.5 });
  s.updateRun('r2', { status: RunStatus.SUCCEEDED });
  s.addRunEvent('r1', 1, 'text', 'a'); s.addRunEvent('r1', 2, 'tool', 'b'); s.addRunEvent('r1', 2, 'tool', 'dup');
  assert.deepEqual(s.runEvents('r1', 1).map((e) => e.text), ['b']);
  s.saveMessage({ id: 'm1', role: 'user', text: 'hello' }); s.saveCard({ id: 'c1', kind: 'stat' }); s.saveActivity({ id: 'a1', text: 't', status: 'done' });
  s.setKV('usage', { five_hour: { utilization: 0.1 } });
  s.close();
  s = openStore(dir); // "restart"
  assert.equal(s.failStaleRuns(), 1);
  assert.equal(s.getRun('r1').status, 'failed');
  assert.match(s.getRun('r1').error, /restarted/);
  assert.equal(s.getRun('r2').status, 'succeeded');
  assert.equal(s.getRun('r1').cost_usd, 1.5);
  const hud = s.loadHud();
  assert.equal(hud.messages[0].text, 'hello'); assert.ok(hud.cards.c1); assert.equal(hud.activity[0].id, 'a1');
  assert.equal(s.getKV('usage').five_hour.utilization, 0.1);
});

test('gate: Host on every request, Origin on state-changing ones', () => {
  const g = createGate({ port: 8787, extraHosts: 'box.tail.ts.net' });
  const req = (method, headers) => ({ method, headers });
  assert.equal(g.check(req('GET', { host: '127.0.0.1:8787' })), null);
  assert.equal(g.check(req('GET', { host: 'localhost:8787' })), null);
  assert.equal(g.check(req('GET', { host: 'BOX.tail.ts.net' })), null);
  assert.equal(g.check(req('GET', { host: 'evil.example:8787' })).code, 421); // DNS rebinding
  assert.equal(g.check(req('GET', {})).code, 421);
  assert.equal(g.check(req('POST', { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' })), null);
  assert.equal(g.check(req('POST', { host: '127.0.0.1:8787', origin: 'https://evil.example' })).code, 403);
  assert.equal(g.check(req('POST', { host: '127.0.0.1:8787', origin: 'null' })).code, 403);
  assert.equal(g.check(req('POST', { host: '127.0.0.1:8787' })), null); // non-browser client; token still required
});

test('memory: flat validated names, atomic write, append-only remember, search', () => {
  const m = createMemory(join(tmp(), 'mem'));
  for (const bad of ['../x.md', 'a/b.md', '.hidden.md', 'UPPER.md', 'x.txt', '']) assert.throws(() => m.write(bad, 'x'), /invalid memory name/);
  m.write('notes.md', 'alpha\nbeta needle\n');
  assert.equal(m.read('notes.md'), 'alpha\nbeta needle\n');
  m.remember('likes tea'); m.remember('likes\nnewlines');
  assert.equal(m.read('agent-notes.md').trim().split('\n').length, 2);
  assert.deepEqual(m.search('NEEDLE').map((h) => [h.name, h.line]), [['notes.md', 2]]);
  assert.throws(() => m.write('big.md', 'x'.repeat(300 * 1024)), /too large/);
  m.remove('notes.md'); assert.equal(m.list().some((f) => f.name === 'notes.md'), false);
});

test('sanitizeCard clamps and rejects untrusted card input', () => {
  assert.throws(() => sanitizeCard({ id: 'x', kind: 'evil' }));
  assert.throws(() => sanitizeCard({ id: 'a b', kind: 'stat' }));
  assert.throws(() => sanitizeCard({ id: 'x', kind: 'media', src: 'javascript:alert(1)' }));
  assert.throws(() => sanitizeCard({ id: 'x', kind: 'link', href: 'data:text/html,hi' }));
  const c = sanitizeCard({ id: 'x', kind: 'bars', title: 't'.repeat(500), items: [{ label: 'a', value: 9 }, { label: 'b', value: -1 }], onclick: 'x' });
  assert.equal(c.title.length, 80); assert.deepEqual(c.items.map((i) => i.value), [1, 0]); assert.equal(c.onclick, undefined);
  assert.equal(sanitizeCard({ id: 'l', kind: 'link', href: 'https://example.com/a' }).href, 'https://example.com/a');
});

test('reducer keeps runs and usage for snapshots', () => {
  const s = emptyState();
  applyEvent(s, { type: 'run', run: { id: 'r', created_at: 1 } }); applyEvent(s, { type: 'usage', usage: { five_hour: {} } });
  assert.ok(s.runs.r); assert.ok(s.usage.five_hour);
  for (let i = 0; i < 50; i++) applyEvent(s, { type: 'run', run: { id: `x${i}`, created_at: 10 + i } });
  assert.ok(Object.keys(s.runs).length <= 40);
});

test('sessions: roster parsing, dedupe, dead pids dropped; steering over a unix socket', async () => {
  const root = tmp(); mkdirSync(join(root, 'sessions')); const proj = join(root, 'projects', encodeCwd('/w/my.proj')); mkdirSync(proj, { recursive: true });
  const sock = join(tmp(), 'a.sock'); const got = [];
  const srv = net.createServer((c) => c.on('data', (d) => got.push(d.toString()))); await new Promise((r) => srv.listen(sock, r));
  const entry = (pid, extra = {}) => JSON.stringify({ pid, sessionId: 's1', cwd: '/w/my.proj', name: 'n', status: 'busy', updatedAt: pid, messagingSocketPath: sock, ...extra });
  writeFileSync(join(root, 'sessions', '10.json'), entry(10));
  writeFileSync(join(root, 'sessions', '11.json'), entry(11));      // same conversation, newer
  writeFileSync(join(root, 'sessions', '12.json'), entry(12, { sessionId: 's2' })); // dead
  writeFileSync(join(root, 'sessions', '13.json'), '{ half written');
  writeFileSync(join(proj, 's1.jsonl'), [JSON.stringify({ type: 'user' }), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working on   it' }] } })].join('\n'));
  const list = listSessions({ roots: [root], alive: (p) => p !== 12 });
  assert.equal(list.length, 1); assert.equal(list[0].pid, 11); assert.equal(list[0].steerable, true);
  assert.equal(list[0].project, 'my.proj'); assert.equal(list[0].lastActivity, 'working on it');
  assert.equal(await postToSession(sock, 'hello there', { token: '' }), SENT);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(JSON.parse(got.join('').trim()), { type: 'user', message: { role: 'user', content: 'hello there' } });
  assert.equal(await postToSession(sock, '   '), REFUSED);
  assert.equal(await postToSession('/nonexistent/x.sock', 'hi'), NOT_LIVE);
  assert.equal(await postToSession('relative.sock', 'hi'), NOT_LIVE);
  srv.close();
});
