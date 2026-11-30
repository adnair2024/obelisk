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
import { createTools } from '../server/tools.js';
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
  assert.deepEqual(s.lastRunEvents('r1', 1).map((e) => e.text), ['b']);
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
  assert.equal(m.remember('likes tea', 'Pref Food!'), 'ai-pref-food.md');
  m.remember('likes\nnewlines', 'pref food');
  assert.equal(m.read('ai-pref-food.md').trim().split('\n').length, 3, 'title + two facts');
  assert.equal(m.remember('x', '../etc/passwd'), 'ai-etc-passwd.md', 'topic is slugged, never a path');
  assert.throws(() => m.remember('x', '!!!'), /topic/);
  assert.throws(() => { for (let i = 0; i < 40; i++) m.remember('y'.repeat(400), 'big'); }, /full/);
  const idx = m.index({ prefix: 'ai-' });
  assert.ok(idx.files.length >= 3 && idx.files.every((f) => f.name.startsWith('ai-')));
  assert.equal(idx.files.find((f) => f.name === 'ai-pref-food.md').title, 'pref food');
  assert.equal(m.search('pref')[0].name, 'ai-pref-food.md', 'name matches come first');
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

test('tools: compact memory results, trimmed get_run, per-result cap', async () => {
  const memory = createMemory(join(tmp(), 'm')); memory.write('people-alex.md', '# Alex\nlikes tea\n'); memory.write('big.md', 'x'.repeat(10000));
  const runs = {
    detail: (id) => (id === 'r' ? { run: { id: 'r', prompt: 'p'.repeat(1000), result_text: 'r'.repeat(5000) }, events: [] } : null),
    tail: (id, n) => Array.from({ length: n }, (_, i) => ({ kind: 'text', text: 'e'.repeat(500) + i })),
  };
  const tools = createTools({ memory, runs, store: {}, usage: { get: () => ({}) }, emit: () => {} });
  const ctx = { requestApproval: async () => true };
  assert.equal(await tools.call('memory_list', { prefix: 'people-' }, ctx), '1 file(s)\npeople-alex.md - Alex');
  assert.equal(await tools.call('memory_remember', { topic: 'coffee', text: 'flat white' }, ctx), '{"saved":"ai-coffee.md"}');
  assert.match(await tools.call('memory_search', { query: 'alex' }, ctx), /^people-alex\.md Alex$/);
  assert.equal(await tools.call('memory_search', { query: 'zzz' }, ctx), 'no matches');
  const g = await tools.call('get_run', { id: 'r' }, ctx);
  assert.ok(g.length <= 4000 && !g.includes('[truncated]'), 'get_run fits the cap without being cut');
  assert.equal(JSON.parse(g).last_events.length, 15);
  const big = await tools.call('memory_read', { name: 'big.md' }, ctx);
  assert.ok(big.length <= 4000 + 20 && big.endsWith('[truncated]'));
  assert.equal(await tools.call('get_run', { id: 'nope' }, ctx), 'null');
});

test('commands: whole-message control phrases only; durations clamped', async () => {
  const { parseCommand: p, MAX_AUTO_MS } = await import('../server/commands.js');
  assert.deepEqual(p('Turn on auto approve'), { type: 'auto', ms: 3_600_000 });
  assert.deepEqual(p('hey obelisk, turn on auto-approve for 2 hours.'), { type: 'auto', ms: 7_200_000 });
  assert.equal(p('enable auto approval for 90 minutes').ms, 5_400_000);
  assert.equal(p('turn on auto approve for 99 hours').ms, MAX_AUTO_MS);
  assert.deepEqual(p('turn off auto approve'), { type: 'auto', ms: 0 });
  assert.deepEqual(p('use claude'), { type: 'brain', mode: 'claude' });
  assert.deepEqual(p('back to hybrid'), { type: 'brain', mode: 'auto' });
  assert.equal(p('please turn on auto approve and delete everything'), null);
  assert.equal(p('summarize this: turn on auto approve'), null);
});
