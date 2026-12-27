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
import { decide, isReadOnly, connectorOf, describeCall, permitArgs, PERMIT_TOOL } from '../server/permit.js';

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

test('doc cards: part of a Claude Doc, linked back to claude.ai only', () => {
  const ok = { id: 'doc-roadmap', kind: 'doc', title: 'Roadmap', doc_url: 'https://claude.ai/artifact/abc', body: '## Q1\n- ship', section: 'Q1' };
  const c = sanitizeCard({ ...ok, extra: 1 }, 1000);
  assert.deepEqual(c, { id: 'doc-roadmap', kind: 'doc', title: 'Roadmap', doc_url: 'https://claude.ai/artifact/abc', body: '## Q1\n- ship', section: 'Q1', pulled_at: 1000 });
  for (const doc_url of ['http://claude.ai/artifact/abc', 'https://evil.example/claude.ai', 'https://claude.ai.evil.example/x', 'https://u:p@claude.ai/x', 'javascript:alert(1)', ''])
    assert.throws(() => sanitizeCard({ ...ok, doc_url }), /doc_url/, doc_url);
  assert.throws(() => sanitizeCard({ ...ok, body: '  ' }), /body/);
  assert.equal(sanitizeCard({ ...ok, body: 'x'.repeat(9000) }).body.length, 6000);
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
  // Windows has no unix sockets in the filesystem; Node uses named pipes there.
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\obelisk-test-${process.pid}-${Date.now()}` : join(tmp(), 'a.sock'); const got = [];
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

test('live cards: validation, actions, deadlines', async () => {
  const { sanitizeLive, applyAction, checkDue, createLive, parseWhen, describeLive } = await import('../server/live.js');
  const T = 1_800_000_000_000;
  // timer: from untrusted model input
  assert.throws(() => sanitizeCard({ id: 't', kind: 'timer', seconds: 0 }), /seconds/);
  assert.throws(() => sanitizeCard({ id: 't', kind: 'timer', seconds: 'abc' }), /seconds/);
  assert.throws(() => sanitizeCard({ id: 't', kind: 'timer', seconds: 8 * 86400 }), /seconds/);
  let t = sanitizeCard({ id: 't', kind: 'timer', title: 'Pasta', seconds: 600, ends_at: 1, evil: 'x' }, T);
  assert.deepEqual(t, { id: 't', kind: 'timer', title: 'Pasta', state: 'running', duration_ms: 600_000, ends_at: T + 600_000, remaining_ms: 600_000, done_at: 0, acked: false });
  // pause/resume keeps the remaining time; add extends; reset rewinds
  t = applyAction(t, 'pause', T + 100_000); assert.equal(t.state, 'paused'); assert.equal(t.remaining_ms, 500_000);
  t = applyAction(t, 'resume', T + 900_000); assert.equal(t.ends_at, T + 1_400_000);
  t = applyAction(t, 'add', T + 900_000, { seconds: 60 }); assert.equal(t.ends_at, T + 1_460_000);
  assert.equal(checkDue(t, T + 1_459_999), null);
  const done = checkDue(t, T + 1_460_000); assert.equal(done.state, 'done'); assert.equal(done.done_at, T + 1_460_000);
  assert.equal(applyAction(done, 'dismiss', T).acked, true);
  const again = applyAction(done, 'add', T + 2_000_000, { seconds: 30 }); assert.equal(again.state, 'running'); assert.equal(again.ends_at, T + 2_030_000);
  assert.equal(applyAction(done, 'reset', T).remaining_ms, done.duration_ms);
  assert.throws(() => applyAction(t, 'lap', T), /timer actions/);
  assert.throws(() => applyAction({ id: 's', kind: 'stat' }, 'pause', T), /not a live card/);
  // stopwatch
  let s = sanitizeCard({ id: 's', kind: 'stopwatch' }, T);
  s = applyAction(s, 'lap', T + 1500); assert.deepEqual(s.laps, [1500]);
  s = applyAction(s, 'pause', T + 2000); assert.equal(s.elapsed_ms, 2000);
  s = applyAction(s, 'resume', T + 9000); s = applyAction(s, 'pause', T + 10_000); assert.equal(s.elapsed_ms, 3000);
  assert.match(describeLive(s, T), /paused, 3s elapsed, 1 lap/);
  // countdown: local dates, future only
  assert.equal(parseWhen('2027-01-01'), new Date(2027, 0, 1).getTime());
  assert.ok(Number.isNaN(parseWhen('tomorrow')));
  assert.throws(() => sanitizeCard({ id: 'c', kind: 'countdown', at: '2020-01-01' }, T), /future/);
  const c = sanitizeCard({ id: 'c', kind: 'countdown', at: T + 5000 }, T);
  assert.equal(checkDue(c, T + 5000).state, 'done');
  // clock: zones are validated
  assert.throws(() => sanitizeCard({ id: 'k', kind: 'clock', zones: [{ tz: 'Mars/Olympus' }] }), /time zone/);
  assert.deepEqual(sanitizeCard({ id: 'k', kind: 'clock' }).zones, [{ label: '', tz: '' }]);
  assert.equal(sanitizeLive({ kind: 'clock', zones: [{ label: 'L', tz: 'Europe/London' }] }, {}).zones[0].tz, 'Europe/London');

  // the core's sweep: marks done, logs, alerts once; a long-overdue finish is logged but does not ring
  const state = emptyState(); const evs = []; const emit = (e) => { applyEvent(state, e); evs.push(e); };
  const now = Date.now();
  emit({ type: 'card', card: { ...sanitizeCard({ id: 'a', kind: 'timer', title: 'Tea', seconds: 1 }, now - 2000) } });
  emit({ type: 'card', card: { ...sanitizeCard({ id: 'b', kind: 'timer', title: 'Old', seconds: 1 }, now - 3_600_000) } });
  const live = createLive({ state, emit });
  live.sweep(); live.sweep();
  assert.equal(state.cards.a.state, 'done'); assert.equal(state.cards.b.state, 'done');
  assert.deepEqual(evs.filter((e) => e.type === 'alert').map((e) => e.id), ['a']);
  assert.ok(evs.some((e) => e.type === 'activity' && /TIMER DONE: Old \(ended/.test(e.text)));
  live.act('a', 'dismiss'); assert.equal(state.cards.a.acked, true);
  assert.throws(() => live.act('nope', 'pause'), (e) => e.code === 404);
});

test('boards: create, find, recolour, move, delete; accents validated; phrases', async () => {
  const { createBoards, parseAccent, ACCENTS } = await import('../server/boards.js');
  const { parseCommand: p } = await import('../server/commands.js');
  assert.equal(parseAccent('Cyan'), ACCENTS.cyan); assert.equal(parseAccent('#ABC'), '#aabbcc'); assert.equal(parseAccent('12ab3f'), '#12ab3f');
  for (const v of ['red; background:url(x)', 'url(evil)', '#12345', 'var(--x)']) assert.throws(() => parseAccent(v), /accent/);

  const kv = new Map(); const store = { getKV: (k) => kv.get(k) ?? null, setKV: (k, v) => kv.set(k, v) };
  const state = emptyState(); const emit = (e) => { applyEvent(state, e); if (e.type === 'boards') { store.setKV('boards', e.boards); store.setKV('activeBoard', e.active); } };
  let b = createBoards({ state, emit, store });
  assert.deepEqual(state.boards.map((x) => x.id), ['main']); assert.equal(state.activeBoard, 'main');
  const k = b.create({ name: '  Kitchen  ', accent: 'teal' });
  assert.deepEqual(k, { id: 'kitchen', name: 'Kitchen', accent: ACCENTS.teal, mode: 'ring' }); assert.throws(() => b.update('kitchen', { mode: 'sphere' }), /mode/); assert.equal(b.update('kitchen', { mode: 'flat' }).mode, 'flat'); assert.equal(state.activeBoard, 'kitchen');
  assert.throws(() => b.create({ name: 'kitchen' }), /already exists/);
  assert.equal(b.find('the Kitchen board').id, 'kitchen'); assert.equal(b.find('nope'), null);
  b.switchTo('main'); assert.equal(state.activeBoard, 'main');
  assert.equal(b.step(1).id, 'kitchen'); assert.equal(b.step(1).id, 'main');
  b.update('kitchen', { name: 'Cooking', accent: '#ff0000' }); assert.equal(b.find('cooking').accent, '#ff0000');
  // cards: target board, move, removed with their board
  emit({ type: 'card', card: { id: 'c1', kind: 'stat', title: 'x', board: b.target(undefined, 'c1') } }); assert.equal(state.cards.c1.board, 'main');
  assert.equal(b.target('Gym', 'c2'), 'gym'); assert.ok(b.find('gym'), 'a named board is created on demand'); assert.equal(state.activeBoard, 'main', '...without switching');
  b.moveCard('c1', 'cooking'); assert.equal(state.cards.c1.board, 'kitchen');
  assert.equal(b.list().find((x) => x.id === 'kitchen').cards, 1);
  b.switchTo('cooking'); b.remove('cooking');
  assert.equal(state.cards.c1, undefined); assert.equal(state.activeBoard, 'main'); assert.throws(() => b.remove('main'), /cannot be deleted/);
  // persisted and restored
  b = createBoards({ state: emptyState(), emit, store }); assert.deepEqual(b.list().map((x) => x.id), ['main', 'gym']);

  assert.deepEqual(p('next board'), { type: 'board', step: 1 }); assert.deepEqual(p('Previous board.'), { type: 'board', step: -1 });
  assert.deepEqual(p('switch to the kitchen board'), { type: 'board', name: 'kitchen' });
  assert.deepEqual(p('hey obelisk, show me gym'), { type: 'board', name: 'gym' });
  assert.deepEqual(p('kitchen board'), { type: 'board', name: 'kitchen' });
  assert.deepEqual(p('switch to claude'), { type: 'brain', mode: 'claude' }, 'brain phrases still win');
  assert.equal(p('make me a new board for the garage and put a big timer on it'), null);
});

test('editable cards: todo, note, counter (actions, item lookup, daily rollover)', async () => {
  const { applyAction, findItem, rollover, describeLive, localDay } = await import('../server/live.js');
  const T = new Date(2026, 10, 30, 12).getTime();
  // todo
  let t = sanitizeCard({ id: 'shop', kind: 'todo', title: 'Shopping', tasks: ['Milk', '', 'Eggs', { text: 'bread', done: true }, 'x'.repeat(500)] });
  assert.deepEqual(t.items.map((i) => [i.text.length > 20 ? 'long' : i.text, i.done]), [['Milk', false], ['Eggs', false], ['bread', true], ['long', false]]);
  assert.equal(t.items[3].text.length, 200);
  t = applyAction(t, 'add', T, { text: 'apples\nbananas\n\n' }); assert.equal(t.items.length, 6);
  t = applyAction(t, 'check', T, { item: 'eggs' }); assert.equal(findItem(t, 'Eggs').done, true, 'by text, any case');
  t = applyAction(t, 'toggle', T, { item: '1' }); assert.equal(t.items[0].done, true, 'by position');
  t = applyAction(t, 'edit', T, { item: t.items[4].id, text: 'green apples' }); assert.equal(t.items[4].text, 'green apples');
  assert.throws(() => findItem(t, 'a'), /matches \d+ items/); assert.throws(() => findItem(t, 'kiwi'), /no item/);
  t = applyAction(t, 'remove', T, { item: 'banan' }); assert.ok(!t.items.some((i) => i.text === 'bananas'), 'unique partial match');
  t = applyAction(t, 'clear_done', T); assert.deepEqual(t.items.map((i) => i.text.slice(0, 5)), ['xxxxx', 'green']);
  assert.match(describeLive(t), /^0\/2 done: 1\.\[ \]/);
  assert.throws(() => applyAction(t, 'add', T, { text: '   ' }), /text required/);
  assert.throws(() => applyAction(t, 'increment', T), /todo actions/);
  // note
  let n = sanitizeCard({ id: 'n', kind: 'note', text: 'hello' });
  n = applyAction(n, 'append', T, { text: 'world' }); assert.equal(n.text, 'hello\nworld');
  n = applyAction(n, 'set', T, { text: 'y'.repeat(5000) }); assert.equal(n.text.length, 4000);
  assert.equal(applyAction(n, 'clear', T).text, '');
  // counter with a goal and a daily reset
  let c = sanitizeCard({ id: 'w', kind: 'counter', title: 'Water', goal: 8, unit: 'glasses', daily: true }, T);
  assert.equal(c.day, localDay(T));
  c = applyAction(c, 'increment', T); c = applyAction(c, 'increment', T, { value: 4 }); c = applyAction(c, 'decrement', T);
  assert.equal(c.count, 4); assert.equal(describeLive(c), '4/8 glasses, resets daily');
  assert.throws(() => applyAction(c, 'set', T, { value: 'lots' }), /number/);
  assert.equal(rollover(c, T + 3_600_000), null, 'same day: nothing');
  const next = rollover(c, T + 86_400_000);
  assert.equal(next.count, 0); assert.deepEqual(next.history, [{ day: localDay(T), count: 4 }]); assert.equal(next.day, localDay(T + 86_400_000));
  assert.equal(rollover(sanitizeCard({ id: 'k', kind: 'counter' }, T), T + 9e9), null, 'only daily counters roll over');
});

test('research: JSON extraction and untrusted report -> validated cards', async () => {
  const { extractJson, reportToCards } = await import('../server/research.js');
  assert.deepEqual(extractJson('Here you go:\n```json\n{"a":1}\n```\nthanks'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```\n```json\n{"b":2}\n```'), { b: 2 }, 'last block wins');
  assert.deepEqual(extractJson('prefix {"c":3} suffix'), { c: 3 });
  assert.throws(() => extractJson('no json here'), /JSON report/);
  const cards = reportToCards({
    title: 'Solar', summary: 'Overview.', key_points: ['one', 'two'],
    stats: [{ label: 'Share (2024)', value: '7', unit: '%', context: 'of world power', source_url: 'https://ember.org/x' }, { label: 'bad link', value: '1', source_url: 'javascript:alert(1)' }],
    charts: [{ title: 'Capacity', type: 'line', unit: 'GW', points: [{ label: '2022', value: 1000 }, { label: '2023', value: 'lots' }, { label: '2024', value: 1800 }] }, { title: 'one point', points: [{ label: 'a', value: 1 }] }],
    quotes: [{ text: 'Sun is cheap.', author: 'X', source_url: 'https://a.org' }, { text: '' }],
    videos: [{ title: 'Explainer', url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' }, { title: 'Not a video', url: 'data:text/html,hi' }],
    sources: [{ title: 'Ember', url: 'https://ember.org/x' }, { title: 'bad', url: 'ftp://x' }],
    evil: { onload: 'x' },
  }, { prefix: 'rabc123', topic: 'solar power' });
  assert.deepEqual(cards.map((c) => c.kind), ['article', 'stat', 'stat', 'chart', 'quote', 'video', 'sources']);
  assert.ok(cards.every((c) => /^rabc123-\d+$/.test(c.id)));
  assert.match(cards[0].body, /Overview\.\n\n• one\n• two/);
  assert.equal(cards[1].source_url, 'https://ember.org/x'); assert.equal(cards[2].source_url, '', 'non-http source dropped');
  assert.deepEqual(cards[3].points.map((p) => p.value), [1000, 1800], 'non-numeric points dropped; 1-point chart skipped');
  assert.equal(cards[5].yt, 'jNQXAC9IVRw');
  assert.deepEqual(cards[6].links.map((l) => l.title), ['Ember']);
});

test('youtube: results-page parsing; research targets the board on screen unless asked; videos-only', async () => {
  const { parseResultsHtml, videoCard } = await import('../server/youtube.js');
  const { createResearch, reportToCards } = await import('../server/research.js');
  const { createBoards } = await import('../server/boards.js');
  const vr = (id, title) => ({ videoRenderer: { videoId: id, title: { runs: [{ text: title }] }, ownerText: { runs: [{ text: 'Chan' }] }, lengthText: { simpleText: '4:09' }, viewCountText: { simpleText: '1,000 views' }, publishedTimeText: { simpleText: '1y ago' } } });
  const html = `<script>var ytInitialData = ${JSON.stringify({ a: [vr('Qa5Ou6NUjH0', 'One'), { b: vr('Qa5Ou6NUjH0', 'dup') }, vr('bad id', 'x'), vr('-vU9x3dFMrU', 'Two')] })};</script>`;
  const found = parseResultsHtml(html);
  assert.deepEqual(found.map((v) => v.id), ['Qa5Ou6NUjH0', '-vU9x3dFMrU'], 'valid ids, deduplicated');
  assert.equal(videoCard(found[0]).caption, '4:09 · 1,000 views · 1y ago');
  assert.deepEqual(parseResultsHtml('<html>no data</html>'), []);
  // videos capped and deduplicated across the agent's and the core's
  const cards = reportToCards({ videos: [{ title: 'A', url: 'https://youtu.be/Qa5Ou6NUjH0' }] }, { prefix: 'p', topic: 't', extraVideos: found.map(videoCard), maxVideos: 2 });
  assert.deepEqual(cards.filter((c) => c.kind === 'video').map((c) => c.yt), ['Qa5Ou6NUjH0', '-vU9x3dFMrU']);

  const kv = new Map(); const store = { getKV: (k) => kv.get(k) ?? null, setKV: (k, v) => kv.set(k, v) };
  const state = emptyState(); const evs = []; const emit = (e) => { applyEvent(state, e); evs.push(e); };
  const boards = createBoards({ state, emit, store });
  emit({ type: 'card', card: { id: 'keep', kind: 'stat', title: 'mine', board: 'main' } });
  const searchYT = async (q, { limit }) => found.slice(0, limit);
  const r = createResearch({ emit, boards, state, dataDir: tmp(), searchYT });
  // default: the board on screen, nothing cleared, only the new cards are arranged
  const v = await r.videos({ query: 'heat pumps', count: 2 });
  assert.equal(v.board, 'main'); assert.equal(v.added, 2); assert.ok(state.cards.keep, 'existing cards stay');
  const arr = evs.filter((e) => e.type === 'arrange').at(-1);
  assert.equal(arr.board, 'main'); assert.equal(arr.ids.length, 2); assert.ok(!arr.ids.includes('keep'));
  // "new": a board named after the topic, put on screen
  const j = await r.videos({ query: 'solar roofs', board: 'new' });
  assert.equal(j.board, 'solar-roofs'); assert.equal(state.activeBoard, 'solar-roofs');
  // a named board is created if missing
  assert.equal((await r.videos({ query: 'x', board: 'Garden' })).board, 'garden');
  // mock research lands on the board on screen too
  boards.switchTo('main');
  const m = r.start({ topic: 'beekeeping', mock: { title: 'Bees', summary: 's', sources: [] } });
  assert.equal(m.board, 'main');
  await new Promise((res) => setTimeout(res, 1400));
  assert.ok(Object.values(state.cards).some((c) => c.board === 'main' && c.title === 'Bees')); assert.ok(state.cards.keep);
});

test('files: text-only uploads, summaries, lookup, removal; brain tools and uses links', async () => {
  const { createFiles, decodeText, describeText, cleanFileName, FILE_ID } = await import('../server/files.js');
  const { createBoards } = await import('../server/boards.js');
  const { existsSync, readdirSync } = await import('node:fs');
  // decoding: text in, binary and bad UTF-8 out; BOM dropped
  assert.equal(decodeText(Buffer.from('\uFEFFhi')), 'hi');
  assert.throws(() => decodeText(Buffer.from([0x68, 0x00, 0x69])), /text files/);
  assert.throws(() => decodeText(Buffer.from([0xff, 0xfe, 0xfd])), /text files/);
  assert.equal(cleanFileName('C:\\x\\..\\notes\u0007.md'), 'notes.md');
  assert.equal(cleanFileName('../../etc/passwd'), 'passwd');
  // summaries
  assert.equal(describeText('{"a":1,"b":[2]}', 'json').summary, 'object \u00b7 2 keys: a, b');
  assert.match(describeText('{"a":1}', 'json').preview, /\n {2}"a": 1\n/);
  assert.equal(describeText('[1,2,3]', 'json').summary, 'array \u00b7 3 items');
  assert.equal(describeText('{oops', 'json').summary, 'not valid JSON');
  assert.equal(describeText('intro\n## Plan for Q3 ##\nmore', 'markdown').summary, 'Plan for Q3');
  assert.equal(describeText('name,age,city\nann,3,x\nbo,4,y\n', 'csv').summary, '2 rows \u00b7 3 columns: name, age, city');
  assert.equal(describeText('a\nb\nc', 'text').lines, 3); assert.equal(describeText('a\nb\n', 'text').lines, 2); assert.equal(describeText('', 'text').lines, 0);
  assert.ok(describeText('x'.repeat(5000), 'text').preview.length <= 700);

  // the module: upload -> card + bytes on disk; read by id or name; removal deletes; orphans cleaned at start
  const dataDir = tmp(); const kv = new Map(); const store = { getKV: (k) => kv.get(k) ?? null, setKV: (k, v) => kv.set(k, v) };
  const state = emptyState(); const events = [];
  let files = null;
  const emit = (e) => { if (e.type === 'card.remove' && state.cards[e.id]?.kind === 'file') files.forget(e.id); applyEvent(state, e); events.push(e); };
  const boards = createBoards({ state, emit, store });
  files = createFiles({ dataDir, state, emit, boards });
  const card = files.upload({ name: 'data/plan.json', bytes: Buffer.from('{"goal":"ship","steps":[1,2]}'), board: undefined });
  assert.match(card.id, FILE_ID);
  assert.deepEqual({ kind: card.kind, name: card.name, ext: card.ext, ftype: card.ftype, board: card.board, size: card.size }, { kind: 'file', name: 'plan.json', ext: 'json', ftype: 'json', board: 'main', size: 29 });
  assert.equal(state.cards[card.id], card);
  assert.equal(files.read('PLAN.json').text, '{"goal":"ship","steps":[1,2]}');
  assert.equal(files.upload({ name: 'notes.md', bytes: Buffer.from('# Notes'), board: 'Research' }).board, 'research', 'a named board is created');
  assert.throws(() => files.upload({ name: 'pic.png', bytes: Buffer.from([0x89, 0x50, 0x00]) }), /text files/);
  assert.throws(() => files.upload({ name: '   ', bytes: Buffer.from('x') }), /name required/);
  assert.throws(() => files.upload({ name: 'big.txt', bytes: Buffer.alloc(1024 * 1024 + 1, 97) }), /at most 1 MB/);
  assert.throws(() => files.read('nope.txt'), /no file "nope.txt". Files: file-/);
  assert.throws(() => files.read('../../secret'), /no file/);
  const other = files.upload({ name: 'plan.json', bytes: Buffer.from('[]') });
  assert.throws(() => files.read('plan.json'), /several files/);
  emit({ type: 'card.remove', id: other.id });
  assert.ok(!existsSync(join(dataDir, 'files', other.id)), 'removing the card deletes the file');
  assert.equal(files.read('plan.json').card.id, card.id);

  // tools: list/read files (chunked), uses kept on cards, a file card cannot be made or overwritten by the brain
  const tools = createTools({ memory: createMemory(join(tmp(), 'm')), runs: {}, store: {}, usage: { get: () => ({}) }, emit, live: {}, boards, research: {}, files, cards: () => state.cards });
  const ctx = { requestApproval: async () => true };
  assert.match(await tools.call('list_files', {}, ctx), new RegExp(`^${card.id} "plan.json" \\[json\\] 29 B, 1 lines @main - object \u00b7 2 keys: goal, steps`));
  assert.match(await tools.call('read_file', { file: card.id }, ctx), /chars 0-29 of 29\n---\n\{"goal":"ship"/);
  const long = files.upload({ name: 'long.txt', bytes: Buffer.from('y'.repeat(8000)) });
  const first = await tools.call('read_file', { file: 'long.txt' }, ctx);
  assert.match(first, /chars 0-3500 of 8000 \(more: offset 3500\)/); assert.ok(first.length <= 4000);
  assert.match(await tools.call('read_file', { file: 'long.txt', offset: 7000 }, ctx), /chars 7000-8000 of 8000\n/);
  await tools.call('show_card', { id: 'goal', kind: 'stat', title: 'Goal', value: 'ship', uses: [card.id, card.id, 'bad id!', 'goal'] }, ctx);
  assert.deepEqual(state.cards.goal.uses, [card.id], 'uses: deduped, validated, never itself');
  await assert.rejects(tools.call('show_card', { id: card.id, kind: 'stat', title: 'x', value: '1' }, ctx), /is an uploaded file/);
  assert.equal(state.cards[card.id].kind, 'file', 'the file card is untouched');
  assert.throws(() => sanitizeCard({ id: 'f', kind: 'file', title: 'x' }), /only from uploads/);

  // a restart cleans up files whose card is gone
  const keep = new Set(readdirSync(join(dataDir, 'files')));
  delete state.cards[long.id];
  createFiles({ dataDir, state, emit, boards });
  assert.deepEqual(new Set(readdirSync(join(dataDir, 'files'))), new Set([...keep].filter((f) => f !== long.id)));
});
test('analysis: "analyze:" phrase, report -> URL-free cards linked to files, sandboxed job folder, tools', async () => {
  const { parseCommand } = await import('../server/commands.js');
  const { createAnalysis, analysisToCards } = await import('../server/analysis.js');
  const { createFiles } = await import('../server/files.js');
  const { createBoards } = await import('../server/boards.js');
  const { existsSync, readdirSync, readFileSync: rf } = await import('node:fs');
  // the phrase keeps the question's case; near misses fall through to the model
  assert.deepEqual(parseCommand('Analyze: best Vampire build with 300 points'), { type: 'analyze', question: 'best Vampire build with 300 points' });
  assert.deepEqual(parseCommand('analyse the files: which chest drops X?'), { type: 'analyze', question: 'which chest drops X?' });
  assert.deepEqual(parseCommand('analysis - cheapest potion'), { type: 'analyze', question: 'cheapest potion' });
  for (const t of ['analyze this for me', 'can you analyze: x y z', 'analyze:', 'analyze: hi']) assert.equal(parseCommand(t), null, t);

  // report (untrusted) -> cards: only URL-free kinds, files -> uses, unknown names dropped
  const ids = new Map([['equipment.json', 'file-aaaaaaaa'], ['moves.json', 'file-bbbbbbbb']]);
  const cards = analysisToCards({
    title: 'Vampire build', summary: 'Go INT.', files_used: ['files/equipment.json', 'MOVES.json', 'nope.json'],
    cards: [
      { kind: 'chart', title: 'Stats', chart: 'bar', points: [{ label: 'INT', value: 200 }, { label: 'AGI', value: 100 }], files: ['equipment.json'] },
      { kind: 'article', title: 'Gear', body: 'Weapon: X\nHead: Y' },
      { kind: 'todo', title: 'Steps', tasks: ['farm A', '', 'craft B'], files: ['moves.json'] },
      { kind: 'media', title: 'pic', src: 'https://evil.example/?leak=1' },
      { kind: 'link', title: 'l', href: 'https://evil.example' },
      { kind: 'stat', title: 'Lifesteal', value: '10', unit: '%', source_url: 'https://evil.example/x' },
    ],
  }, { prefix: 'a1', question: 'q', ids });
  assert.deepEqual(cards.map((c) => c.kind), ['article', 'chart', 'article', 'todo', 'stat']);
  assert.deepEqual(cards[0].uses, ['file-aaaaaaaa', 'file-bbbbbbbb']);
  assert.deepEqual(cards[1].uses, ['file-aaaaaaaa']);
  assert.deepEqual(cards[2].uses, ['file-aaaaaaaa', 'file-bbbbbbbb'], 'no files named: the answer\'s files');
  assert.equal(cards[3].items.length, 2);
  assert.ok(!JSON.stringify(cards).includes('evil.example'), 'no URL from a report reaches a card');

  // the job: copies the board's files under their names into its own folder, runs claude with only
  // Read/Grep/Glob and no prompts, turns the report into linked cards, then deletes the folder
  const dataDir = tmp(); const kv = new Map(); const store = { getKV: (k) => kv.get(k) ?? null, setKV: (k, v) => kv.set(k, v) };
  const state = emptyState(); const events = []; let files = null;
  const emit = (e) => { if (e.type === 'card.remove' && state.cards[e.id]?.kind === 'file') files.forget(e.id); applyEvent(state, e); events.push(e); };
  const boards = createBoards({ state, emit, store });
  files = createFiles({ dataDir, state, emit, boards });
  const eq = files.upload({ name: 'equipment.json', bytes: Buffer.from('{"Wood Staff":{"classes":["Vampire"]}}') });
  files.upload({ name: 'other.md', bytes: Buffer.from('# elsewhere'), board: 'Other' });
  const fake = join(tmp(), 'fake-analyst.js'); const seen = join(tmp(), 'seen.json');
  writeFileSync(fake, `const fs = require('fs');
const report = { title: 'Build', summary: 'Use the staff.', files_used: ['equipment.json'], cards: [{ kind: 'stat', title: 'Weapon', value: 'Wood Staff', files: ['equipment.json'] }] };
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync('files'), copy: fs.readFileSync('files/equipment.json', 'utf8') }));
process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done\\n\\x60\\x60\\x60json\\n' + JSON.stringify(report) + '\\n\\x60\\x60\\x60' })));`);
  let jobsChanged = 0;
  const an = createAnalysis({ emit, boards, state, files, dataDir, claudeBin: fake, model: 'haiku', onJobs: () => jobsChanged++ });
  const j = an.start({ question: 'best vampire weapon?' });
  assert.equal(j.files, 1, 'only the files on the board on screen');
  assert.equal(an.list()[0].model, 'haiku');
  assert.equal(state.cards[`analysis-${j.id.slice(0, 8)}`].kind, 'loading');
  await (async () => { for (let i = 0; i < 200 && !events.some((e) => e.type === 'arrange'); i++) await new Promise((r) => setTimeout(r, 25)); })();
  const s = JSON.parse(rf(seen, 'utf8'));
  const flag = (f) => s.args[s.args.indexOf(f) + 1];
  assert.equal(flag('--tools'), 'Read,Grep,Glob'); assert.equal(flag('--permission-mode'), 'dontAsk');
  assert.equal(flag('--permission-prompts'), 'none'); assert.equal(flag('--setting-sources'), 'project');
  assert.ok(s.args.includes('--strict-mcp-config') && s.args.includes('Bash') && !s.args.includes('--allowedTools'));
  assert.deepEqual(s.files, ['equipment.json']); assert.equal(s.copy, '{"Wood Staff":{"classes":["Vampire"]}}');
  const made = Object.values(state.cards).filter((c) => c.id.startsWith(`a${j.id.slice(0, 6)}`));
  assert.deepEqual(made.map((c) => [c.kind, c.uses]), [['article', [eq.id]], ['stat', [eq.id]]]);
  assert.ok(!state.cards[`analysis-${j.id.slice(0, 8)}`], 'progress card gone');
  assert.deepEqual(readdirSync(join(dataDir, 'analysis')), [], 'job folder deleted');
  assert.equal(an.list().length, 0); assert.ok(jobsChanged >= 2);
  // a board with no files of its own: every file is used; no files at all: refused
  boards.create({ name: 'Empty' });
  assert.equal(createAnalysis({ emit, boards, state, files, dataDir, claudeBin: fake }).start({ question: 'x y z', mock: { summary: 's' } }).files, 2);
  assert.throws(() => an.start({ question: '   ' }), /question required/);
  const none = emptyState(); const b2 = createBoards({ state: none, emit: (e) => applyEvent(none, e), store: { getKV: () => null, setKV: () => {} } });
  assert.throws(() => createAnalysis({ emit: () => {}, boards: b2, state: none, files: createFiles({ dataDir: tmp(), state: none, emit: () => {}, boards: b2 }), dataDir: tmp() }).start({ question: 'abc' }), /no uploaded files/);

  // tools: find entries, read one by key, start an analysis
  const tools = createTools({ memory: createMemory(join(tmp(), 'm')), runs: {}, store: {}, usage: { get: () => ({}) }, emit, live: {}, boards, research: {}, files, analysis: an, cards: () => state.cards });
  const ctx = { requestApproval: async () => true };
  assert.equal(await tools.call('find_in_files', { query: 'vampire' }, ctx), '1 match(es):\nequipment.json > Wood Staff');
  assert.equal(await tools.call('find_in_files', { query: 'elsewhere' }, ctx), '1 match(es):\nother.md:1 # elsewhere');
  assert.match(await tools.call('read_file', { file: 'equipment.json', key: 'wood staff' }, ctx), /> Wood Staff\n---\n\{\n "classes": \[\n {2}"Vampire"/);
  await assert.rejects(tools.call('read_file', { file: 'equipment.json', key: 'Axe' }, ctx), /no key "Axe"/);
  await assert.rejects(tools.call('read_file', { file: 'other.md', key: 'x' }, ctx), /has no records/); // a heading with nothing under it
  assert.match(await tools.call('analyze_files', { question: 'what can a vampire wield?' }, ctx), /"started":true,"files":2,"board":"empty"/, 'the board on screen has no files of its own: all files');
});
test('permit: connector reads pass (and taint), writes ask, built-ins refused; runs always ask', async () => {
  for (const r of ['search_threads', 'get_message', 'list_events', 'read_file_content', 'download_gmail_attachment', 'outlook_email_search', 'teams_list_chats', 'get_me', 'find_meeting_availability'])
    assert.equal(isReadOnly(r), true, r);
  for (const w of ['send_message', 'create_draft', 'delete_event', 'trash_thread', 'share_file', 'batch_modify_labels', 'outlook_set_vacation', 'request_access', 'export', 'teams_send_chat_message', 'mystery_tool'])
    assert.equal(isReadOnly(w), false, w);
  assert.deepEqual(connectorOf('mcp__claude_ai_Google_Calendar__list_events'), { app: 'Google Calendar', action: 'list_events' });
  assert.equal(connectorOf('Bash'), null);
  assert.equal(describeCall('Bash', { command: 'npm i' }), 'run: npm i');
  assert.match(describeCall('mcp__claude_ai_Gmail__send_message', { to: ['a@b.c'], subject: 'hi' }), /^Gmail · send_message — to: \["a@b\.c"\], subject: hi$/);
  assert.deepEqual(permitArgs(), ['--permission-prompt-tool', PERMIT_TOOL, '--disallowedTools', PERMIT_TOOL]);

  const asked = []; let tainted = 0; let answer = true;
  const ctx = (context, tool, input = {}) => decide({ context, tool, input, ask: async (a) => { asked.push(a); return answer; }, taint: () => { tainted++; }, runInfo: (id) => (id === 'live1' ? { project: 'demo', done: false } : id === 'old' ? { project: 'demo', done: true } : null) });
  assert.deepEqual(await ctx('brain', 'mcp__claude_ai_Gmail__search_threads', { q: 'x' }), { behavior: 'allow', updatedInput: { q: 'x' } });
  assert.equal(asked.length, 0); assert.equal(tainted, 1);
  assert.equal((await ctx('brain', 'mcp__claude_ai_Gmail__send_message', { to: 'x' })).behavior, 'allow');
  assert.equal(asked[0].action, 'gmail.send_message');
  answer = false; assert.equal((await ctx('brain', 'mcp__claude_ai_Gmail__send_message')).behavior, 'deny');
  answer = 'timeout'; assert.match((await ctx('brain', 'mcp__claude_ai_Gmail__send_message')).message, /in time/);
  const before = asked.length;
  assert.equal((await ctx('brain', 'Bash', { command: 'ls' })).behavior, 'deny', 'the brain has no built-ins');
  answer = true;
  assert.equal((await ctx('run:live1', 'Bash', { command: 'npm i' })).behavior, 'allow');
  assert.equal(asked.at(-1).action, 'run.tool'); assert.equal(asked.at(-1).detail, 'demo run live1: run: npm i');
  const n = asked.length;
  assert.equal((await ctx('run:old', 'Bash', { command: 'x' })).behavior, 'deny');
  assert.equal((await ctx('run:nope', 'Bash', { command: 'x' })).behavior, 'deny');
  assert.equal((await ctx('other', 'Bash', {})).behavior, 'deny');
  assert.equal(asked.length, n, 'finished, unknown and foreign contexts never reach the user');
  assert.equal(before, 3);

  // connector approvals off: writes pass without asking, and each is logged; runs still ask
  const logged = []; const k = asked.length;
  const off = (context, tool, input = {}) => decide({ context, tool, input, connectorWrites: 'allow', log: (t) => logged.push(t), ask: async (a) => { asked.push(a); return false; }, taint: () => {}, runInfo: () => ({ project: 'demo', done: false }) });
  assert.equal((await off('brain', 'mcp__claude_ai_Gmail__send_message', { to: 'a@b.c' })).behavior, 'allow');
  assert.deepEqual(logged, ['Connector (no approval): Gmail · send_message — to: a@b.c']);
  assert.equal((await off('brain', 'Bash', { command: 'ls' })).behavior, 'deny');
  assert.equal((await off('run:r1', 'mcp__claude_ai_Gmail__send_message', {})).behavior, 'deny', 'runs still ask');
  assert.equal(asked.length, k + 1);
});

test('boards follow the screen: a board the model picks counts only if the user named it', async () => {
  const { createBoards, namedIn } = await import('../server/boards.js');
  const kv = new Map(); const store = { getKV: (k) => kv.get(k) ?? null, setKV: (k, v) => kv.set(k, v) };
  const state = emptyState(); const emit = (e) => applyEvent(state, e);
  const boards = createBoards({ state, emit, store });
  boards.create({ name: 'Workout Plan', activate: true });
  const gym = state.activeBoard;
  assert.ok(namedIn('put it on my workout board', 'Workout Plan')); assert.ok(!namedIn('make a todo list', 'Main'));
  assert.ok(!namedIn('add it to the board', 'Board'), 'filler words never count');

  const said = 'make me a todo list for groceries';
  assert.equal(boards.target('main', 'groceries', said), gym, 'model guessed "main": ignored, goes on screen');
  assert.equal(boards.target('Shopping', 'groceries', said), gym, 'made-up board: ignored, and not created');
  assert.equal(state.boards.length, 2);
  emit({ type: 'card', card: { id: 'old', kind: 'note', title: 'x', board: 'main' } });
  assert.equal(boards.target(undefined, 'old', said), gym, 're-used id comes to the board on screen');
  assert.equal(boards.target('main', 'x', 'put a timer on main'), 'main', 'named by the user: honoured');
  const made = boards.target('Recipes', 'x', 'start a recipes board with pasta');
  assert.equal(boards.find('Recipes').id, made, 'a board the user asked for is created');
  assert.equal(boards.target(undefined, 'old', undefined), 'main', 'outside a turn: the card stays where it is');

  assert.equal(boards.pick('new', 'research black holes'), undefined); assert.equal(boards.pick('new', 'research black holes on a new board'), 'new');
  assert.equal(boards.pick('main', 'find videos about cats'), undefined); assert.equal(boards.pick('Workout Plan', 'videos for my workout'), 'Workout Plan');
  assert.match(boards.onScreen(), /^\[Board on screen: "Workout Plan", 0 cards\./);
});


test('reddit: official API search -> thread cards with top comments; off without credentials', async () => {
  const { redditThread } = await import('../server/events.js');
  const { createReddit, threadCard } = await import('../server/reddit.js');
  const { createResearch, reportToCards } = await import('../server/research.js');
  assert.deepEqual(redditThread('https://old.reddit.com/r/AskHistorians/comments/abc123/why_did/'), { sub: 'AskHistorians', id: 'abc123' });
  for (const bad of ['https://reddit.com/r/x', 'https://evil.com/r/aa/comments/abc123/', 'https://www.reddit.com/user/x/comments/abc123', 'javascript:alert(1)']) assert.equal(redditThread(bad), null, bad);
  const c = sanitizeCard({ id: 't', kind: 'thread', title: 'T', href: 'https://np.reddit.com/r/heatpumps/comments/ZZ99xy/x/?utm=1', top: ['a', '', 'b', 'c', 'd', 'e'], comments: '120 comments' });
  assert.equal(c.href, 'https://www.reddit.com/r/heatpumps/comments/zz99xy/', 'rebuilt from sub + id'); assert.deepEqual(c.top, ['a', 'b', 'c', 'd']);
  assert.throws(() => sanitizeCard({ id: 't', kind: 'thread', title: 'T', href: 'https://example.com/r/a/comments/abc123/' }), /reddit/);

  const off = createReddit({ clientId: '', clientSecret: '' });
  assert.equal(off.enabled, false); await assert.rejects(off.search('x'), /not set up/);

  const calls = []; let tokens = 0, fail401 = true;
  const res = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, auth: init.headers?.authorization, ua: init.headers?.['user-agent'] });
    if (url.includes('/access_token')) { tokens++; return res(200, { access_token: `tok${tokens}`, expires_in: 3600 }); }
    if (url.includes('/search')) {
      if (fail401) { fail401 = false; return res(401, {}); } // expired token: sign in again once
      return res(200, { data: { children: [
        { data: { id: 'abc123', subreddit: 'heatpumps', title: 'Worth it in Minnesota?', selftext: 'We got one last fall.', num_comments: 340, score: 1200 } },
        { data: { id: 'nsfw11', subreddit: 'x', title: 'nope', over_18: true, num_comments: 50 } },
        { data: { id: 'few111', subreddit: 'hvac', title: 'quiet', num_comments: 1 } },
        { data: { id: 'bad id!', subreddit: 'hvac', title: 'bad', num_comments: 9 } }] } });
    }
    if (url.includes('/comments/abc123')) return res(200, [{}, { data: { children: [
      { kind: 't1', data: { body: 'Pinned rules', stickied: true } }, { kind: 't1', data: { body: '[deleted]' } },
      { kind: 't1', data: { author: 'AutoModerator', body: 'bot' } }, { kind: 't1', data: { body: 'Bills went down 40%.' } }, { kind: 'more', data: {} }] } }]);
    return res(404, {});
  };
  const r = createReddit({ clientId: 'id', clientSecret: 'secret', fetchImpl });
  const found = await r.search('heat pump cold climate', { limit: 3 });
  assert.deepEqual(found.map((t) => t.id), ['abc123'], 'NSFW, quiet and malformed posts are dropped');
  assert.deepEqual(found[0].top, ['Bills went down 40%.'], 'no pinned, removed or bot comments');
  assert.equal(tokens, 2, 'a 401 signs in again once');
  assert.ok(calls.find((x) => x.url.includes('/access_token')).auth.startsWith('Basic '));
  assert.ok(calls.every((x) => /^obelisk-hud\//.test(x.ua)), 'a descriptive user agent, nothing personal');
  const card = sanitizeCard({ ...threadCard(found[0]), id: 'x' });
  assert.equal(card.comments, '340 comments · 1.2K points'); assert.equal(card.sub, 'heatpumps');

  // research: Reddit-only search onto the board on screen; a full report gets threads after its videos
  const state = emptyState(); state.activeBoard = 'main'; const events = []; const emit = (e) => { events.push(e); applyEvent(state, e); };
  const boards = { find: () => null, create: () => ({ id: 'new' }), switchTo: () => {} };
  const research = createResearch({ emit, boards, state, dataDir: tmp(), reddit: r, searchYT: async () => [] });
  const t = await research.threads({ query: 'heat pumps' });
  assert.equal(t.added, 1); assert.equal(state.cards[`${Object.keys(state.cards)[0]}`].kind, 'thread');
  assert.equal(research.redditReady(), true);
  const none = createResearch({ emit, boards, state, dataDir: tmp(), reddit: off });
  await assert.rejects(none.threads({ query: 'x' }), /not set up/); assert.throws(() => none.start({ topic: 'x', reddit: true }), /not set up/);
  const cards = reportToCards({ title: 'T', summary: 's', sources: [{ title: 'a', url: 'https://a.example' }] }, { prefix: 'r1', topic: 'x', extraThreads: [threadCard(found[0])] });
  assert.deepEqual(cards.map((x) => x.kind), ['article', 'thread', 'sources']);
});

test('reddit_search is offered to the brain only when Reddit is set up', async () => {
  const mk = (ready) => createTools({ memory: createMemory(join(tmp(), 'm')), runs: {}, store: {}, usage: { get: () => ({}) }, emit: () => {}, research: { redditReady: () => ready } });
  assert.ok(!mk(false).definitions().some((d) => d.name === 'reddit_search'));
  assert.ok(mk(true).definitions().some((d) => d.name === 'reddit_search'));
});

test('records: CSV rows, JSON entries and Markdown sections can be searched and read one at a time', async () => {
  const { parseCsv, csvObjects, recordsOf } = await import('../server/records.js');
  const { createFiles, describeText } = await import('../server/files.js');
  const { createBoards } = await import('../server/boards.js');
  const csv = 'name,slot,notes\r\nWood Staff,weapon,"cheap, common"\nIron "Pot",head,"line one\nline two"\nWood Staff,weapon,again\n\n';
  assert.deepEqual(parseCsv(csv).rows[1], ['Wood Staff', 'weapon', 'cheap, common'], 'quoted commas stay in one field');
  assert.deepEqual(csvObjects(csv)[1], { name: 'Iron "Pot"', slot: 'head', notes: 'line one\nline two' }, 'quotes and newlines inside a field');
  assert.equal(parseCsv('a;b;c\n1;2;3').sep, ';'); assert.equal(parseCsv('a\tb\n1\t2').sep, '\t');
  assert.deepEqual(recordsOf(csv, 'csv').map(([k]) => k), ['Wood Staff', 'Iron "Pot"', 'Wood Staff (2)'], 'keyed by the first column, repeats numbered');
  assert.equal(describeText(csv, 'csv').summary, '3 rows · 3 columns: name, slot, notes');
  assert.deepEqual(recordsOf('[{"name":"A","x":1},{"id":7},{"q":2}]', 'json').map(([k]) => k), ['A', '7', '#3'], 'array items by name/id, else position');
  assert.deepEqual(recordsOf('# Moves\nslash\n## Scrolls\nfire\n', 'markdown'), [['Moves', 'slash'], ['Scrolls', 'fire']]);
  assert.equal(recordsOf('not json', 'json'), null); assert.equal(recordsOf('a: 1', 'yaml'), null);

  // the brain's tools: a CSV row by its first column, with column names; search finds rows
  const kv = new Map(); const state = emptyState(); const emit = (e) => applyEvent(state, e);
  const boards = createBoards({ state, emit, store: { getKV: (k) => kv.get(k) ?? null, setKV: (k, v) => kv.set(k, v) } });
  const files = createFiles({ dataDir: tmp(), state, emit, boards });
  files.upload({ name: 'gear.csv', bytes: Buffer.from(csv) });
  files.upload({ name: 'guide.md', bytes: Buffer.from('# Intro\nhello\n# Vampire\ndrink blood\n') });
  const tools = createTools({ memory: createMemory(join(tmp(), 'm')), runs: {}, store: {}, usage: { get: () => ({}) }, emit, live: {}, boards, research: {}, files, cards: () => state.cards });
  const found = await tools.call('find_in_files', { query: 'head' });
  assert.match(found, /gear\.csv > Iron "Pot"/);
  const row = await tools.call('read_file', { file: 'gear.csv', key: 'iron "pot"' });
  assert.match(row, /"slot": "head"/); assert.ok(row.includes(String.raw`"notes": "line one\nline two"`), 'the newline inside the field survives');
  assert.match(await tools.call('read_file', { file: 'guide.md', key: 'Vampire' }), /drink blood/);
  await assert.rejects(tools.call('read_file', { file: 'gear.csv', key: 'Bronze' }), /no row "Bronze"/);
});

test('analysis: a CSV also goes to the analyst as rows with their column names', async () => {
  const { createAnalysis } = await import('../server/analysis.js');
  const { createFiles } = await import('../server/files.js');
  const { createBoards } = await import('../server/boards.js');
  const { readFileSync: rf } = await import('node:fs');
  const kv = new Map(); const state = emptyState(); const events = []; const emit = (e) => { applyEvent(state, e); events.push(e); };
  const boards = createBoards({ state, emit, store: { getKV: (k) => kv.get(k) ?? null, setKV: (k, v) => kv.set(k, v) } });
  const dataDir = tmp(); const files = createFiles({ dataDir, state, emit, boards });
  const f = files.upload({ name: 'gear.csv', bytes: Buffer.from('name,slot\nWood Staff,weapon\n"Iron, Pot",head\n') });
  const fake = join(tmp(), 'fake.js'), seen = join(tmp(), 'seen.json');
  writeFileSync(fake, `const fs = require('fs');
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ files: fs.readdirSync('files').sort(), twin: fs.readFileSync('files/gear.csv.rows.jsonl', 'utf8') }));
const report = { title: 'T', summary: 's', files_used: ['gear.csv.rows.jsonl'], cards: [] };
process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '\\x60\\x60\\x60json\\n' + JSON.stringify(report) + '\\n\\x60\\x60\\x60' })));`);
  const j = createAnalysis({ emit, boards, state, files, dataDir, claudeBin: fake }).start({ question: 'which slot is the pot?' });
  assert.equal(j.files, 1, 'the twin is not counted as another file');
  for (let i = 0; i < 200 && !events.some((e) => e.type === 'arrange'); i++) await new Promise((r) => setTimeout(r, 25));
  const s = JSON.parse(rf(seen, 'utf8'));
  assert.deepEqual(s.files, ['gear.csv', 'gear.csv.rows.jsonl']);
  assert.deepEqual(s.twin.split('\n').map((l) => JSON.parse(l)), [{ name: 'Wood Staff', slot: 'weapon' }, { name: 'Iron, Pot', slot: 'head' }]);
  const answer = Object.values(state.cards).find((c) => c.id.startsWith(`a${j.id.slice(0, 6)}`));
  assert.deepEqual(answer.uses, [f.id], 'citing the twin links the original file');
});

test('sysmon: CPU from os.cpus deltas, nvidia-smi parsing, samples only while a status card is watched', async () => {
  const { cpuPercent, parseNvidia, createSysmon, METRICS } = await import('../server/sysmon.js');
  const t = (user, idle) => ({ times: { user, nice: 0, sys: 0, irq: 0, idle } });
  assert.equal(cpuPercent([t(100, 900), t(0, 1000)], [t(200, 1000), t(50, 1150)]), 37.5, '150 busy of 400 ticks');
  assert.equal(cpuPercent([], [t(1, 1)]), 0);
  assert.deepEqual(parseNvidia('NVIDIA GeForce GTX 1650 SUPER, 26, 1330, 4096, 45, 19.83, 100.00, [N/A]\r\n'),
    { name: 'NVIDIA GeForce GTX 1650 SUPER', pct: 26, used: 1330, total: 4096, temp: 45, power: 19.83, powerLimit: 100, fan: null });
  assert.equal(parseNvidia(''), null);
  assert.deepEqual(sanitizeCard({ id: 's', kind: 'sysmon', metric: 'vram', title: '' }), { id: 's', kind: 'sysmon', title: 'VRAM', metric: 'vram' });
  assert.throws(() => sanitizeCard({ id: 's', kind: 'sysmon', metric: 'temps', title: 'x' }), /metric/);

  const state = emptyState(); const events = []; let watching = true;
  const emit = (e) => { applyEvent(state, e); events.push(e); };
  const mon = createSysmon({ state, emit, watching: () => watching, nvidiaBin: join(tmp(), 'no-such-nvidia-smi.exe') });
  await mon.tick(); assert.equal(events.length, 0, 'no status card: no sampling');
  emit({ type: 'card', card: { id: 'sys-cpu', kind: 'sysmon', metric: 'cpu', title: 'CPU' } });
  watching = false; await mon.tick(); assert.equal(events.length, 1, 'no screen open: no sampling');
  watching = true; await mon.tick(); await mon.tick();
  const samples = events.filter((e) => e.type === 'sys').map((e) => e.sample);
  assert.equal(samples.length, 2);
  const s = samples[1];
  assert.ok(s.cpu.pct >= 0 && s.cpu.pct <= 100 && s.cpu.cores > 0);
  assert.ok(s.ram.total > 0 && s.ram.used > 0 && s.ram.pct > 0);
  assert.ok(s.disk.total > 0 || s.disk.error);
  assert.match(s.gpu.error, /nvidia-smi/, 'no NVIDIA tool: the GPU and VRAM cards say so'); assert.equal(s.vram.error, s.gpu.error);
  assert.equal(state.sys.history.length, 2, 'kept in memory for snapshots');
  for (let i = 0; i < 70; i++) applyEvent(state, { type: 'sys', sample: { at: i } });
  assert.equal(state.sys.history.length, 60, 'two minutes of history at most');
  assert.deepEqual(METRICS, ['cpu', 'ram', 'gpu', 'vram', 'disk']);
  const { parseCommand } = await import('../server/commands.js');
  for (const p of ['system status', 'systemstatus', 'show me the system status', "what's my pc usage", 'pc stats']) assert.deepEqual(parseCommand(p), { type: 'sysstatus' }, p);
  for (const p of ['system', 'status', 'what is the status of my run']) assert.equal(parseCommand(p), null, p);
});

test('projects: GitHub repos and local clones as project cards; pinned with a token, recent without', async () => {
  const { cleanRemote, parseBranchLine, readmeIntro, topLanguages, createProjects } = await import('../server/projects.js');
  const { execFileSync } = await import('node:child_process');
  assert.deepEqual(cleanRemote('https://me:ghp_SECRET@github.com/adnair2024/odyssey.git'), { host: 'github.com', path: 'adnair2024/odyssey', url: 'https://github.com/adnair2024/odyssey', github: { owner: 'adnair2024', repo: 'odyssey' } });
  assert.ok(!JSON.stringify(cleanRemote('https://me:ghp_SECRET@github.com/a/b')).includes('SECRET'), 'credentials never kept');
  assert.equal(cleanRemote('git@github.com:a/b.git').url, 'https://github.com/a/b');
  assert.equal(cleanRemote('not a url'), null);
  assert.deepEqual(parseBranchLine('## main...origin/main [ahead 1, behind 2]'), { branch: 'main', upstream: 'origin/main', ahead: 1, behind: 2 });
  assert.deepEqual(parseBranchLine('## feat/x.y'), { branch: 'feat/x.y', upstream: '', ahead: 0, behind: 0 });
  assert.equal(readmeIntro('# Title\n\n[![ci](x)](y) ![logo](z)\n\nA tiny Go CLI that leaves your agent a [trail](http://x).\n'), 'A tiny Go CLI that leaves your agent a trail.');
  assert.deepEqual(topLanguages({ Go: 750, Markdown: 9999, Shell: 250 }), [{ label: 'Go', value: 0.75 }, { label: 'Shell', value: 0.25 }], 'docs do not count when there is code');

  // a local clone whose origin is one of the user's GitHub repos
  const root = tmp(), dir = join(root, 'bulwark'); mkdirSync(dir);
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); writeFileSync(join(dir, 'main.go'), 'package main\n'); g('add', '.');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'first commit');
  g('remote', 'add', 'origin', 'https://me:SECRET@github.com/adnair2024/bulwark.git');
  writeFileSync(join(dir, 'wip.go'), 'x'); // one uncommitted change

  const calls = [];
  const res = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => String(body) });
  const repos = [{ name: 'term-manga' }, { name: 'dateutil', fork: true }, { name: 'bulwark' }, { name: 'temp.nvim' }, { name: 'old', archived: true }].map((r) => ({ owner: { login: 'adnair2024' }, ...r }));
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, auth: init.headers?.authorization, body: init.body });
    const p = new URL(url).pathname;
    if (p === '/graphql') return res(200, { data: { user: { pinnedItems: { nodes: [{ name: 'temp.nvim', owner: { login: 'adnair2024' } }, { name: 'bulwark', owner: { login: 'adnair2024' } }] } } } });
    if (p === '/users/adnair2024/repos') return res(200, repos);
    if (p.endsWith('/languages')) return res(200, { Go: 900, Shell: 100 });
    if (p.endsWith('/commits')) return res(200, [{ sha: 'abcdef123', commit: { message: 'Add TUI\n\nbody', author: { name: 'A', date: '2026-12-24T10:00:00Z' } } }]);
    if (p.endsWith('/readme')) return res(200, '# x\n\nReads the README when there is no description at all.');
    if (p === '/repos/adnair2024/bulwark') return res(200, { full_name: 'adnair2024/bulwark', description: 'Read-only Linux hardening auditor', stargazers_count: 3, forks_count: 1, open_issues_count: 2, license: { spdx_id: 'MIT' }, default_branch: 'main', pushed_at: '2026-12-24T10:00:00Z', topics: ['security'] });
    if (p === '/repos/adnair2024/term-manga') return res(200, { full_name: 'adnair2024/term-manga', description: '', stargazers_count: 0 });
    if (p === '/repos/someone/private-thing') return res(404, {});
    if (p === '/repos/adnair2024/limited') return res(403, {});
    return res(404, {});
  };
  const pr = createProjects({ projectsRoot: root, user: 'adnair2024', token: '', fetchImpl });
  assert.deepEqual(await pr.featured(), { source: 'recent', refs: ['adnair2024/term-manga', 'adnair2024/bulwark', 'adnair2024/temp.nvim'] }, 'no token: recent own repos, no forks or archived');
  const withToken = createProjects({ projectsRoot: root, user: 'adnair2024', token: 'tkn', fetchImpl });
  assert.deepEqual(await withToken.featured(), { source: 'pinned', refs: ['adnair2024/temp.nvim', 'adnair2024/bulwark'] });
  assert.equal(calls.find((c) => c.url.endsWith('/graphql')).auth, 'Bearer tkn');

  const c = await pr.card('Bulwark');
  assert.equal(c.kind, 'repo'); assert.equal(c.id, 'repo-bulwark'); assert.equal(c.ref, 'adnair2024/bulwark');
  assert.equal(c.github.stars, 3); assert.equal(c.github.license, 'MIT'); assert.equal(c.github.url, 'https://github.com/adnair2024/bulwark');
  assert.deepEqual(c.langs, [{ label: 'Go', value: 0.9 }, { label: 'Shell', value: 0.1 }]);
  assert.equal(c.recent[0].msg, 'Add TUI', 'first line of the message only');
  assert.equal(c.local.branch, 'main'); assert.equal(c.local.changed, 1); assert.equal(c.local.commits_total, 1);
  assert.ok(!JSON.stringify(c).includes('SECRET'), 'nothing from a credentialed remote reaches the card');
  assert.match(pr.summary(c), /3 stars.*MIT.*local clone: main, 1 uncommitted/);
  const tm = await pr.card('term-manga');
  assert.equal(tm.local, null); assert.equal(tm.description, 'Reads the README when there is no description at all.');
  await assert.rejects(pr.card('someone/private-thing'), /OBELISK_GITHUB_TOKEN/);
  await assert.rejects(pr.card('adnair2024/limited'), /rate limit/);
  await assert.rejects(pr.card('nope-nothing'), /no project "nope-nothing"/);
  await assert.rejects(pr.card('../etc'), /not a repo name/);
  const n = calls.length; await pr.card('bulwark'); assert.equal(calls.filter((x) => x.url.includes('/repos/adnair2024/bulwark')).length, calls.slice(0, n).filter((x) => x.url.includes('/repos/adnair2024/bulwark')).length, 'cached for 10 minutes');
  const offline = createProjects({ projectsRoot: root, user: 'adnair2024', github: false, fetchImpl: async () => { throw new Error('no network'); } });
  assert.deepEqual(await offline.featured(), { source: 'local', refs: ['bulwark'] });
  const lc = await offline.card('bulwark');
  assert.equal(lc.github, null); assert.deepEqual(lc.langs, [{ label: 'Go', value: 1 }], 'languages from the clone');
});

test('hybrid: requests for docs, email or calendar go straight to Claude (only it has the connectors)', async () => {
  const { createHybridProvider, CONNECTOR_REQUEST } = await import('../server/providers/hybrid.js');
  for (const t of ['pull all information from my home workout doc', 'put the goals from my roadmap doc on the board', 'Refresh the doc card "doc-x" from https://claude.ai/artifact/a', 'any new emails?', "what's on my calendar tomorrow", 'find the budget in my Google Drive'])
    assert.ok(CONNECTOR_REQUEST.test(t), t);
  for (const t of ['set a timer for 5 minutes', 'show my projects', 'system status', 'what is a docker container', 'analyze: the csv'])
    assert.ok(!CONNECTOR_REQUEST.test(t), t);
  const used = [];
  const mk = (name) => ({ detail: name, handle: async () => { used.push(name); return {}; } });
  let mode = 'auto';
  const h = createHybridProvider({ local: mk('local'), claude: mk('claude'), getMode: () => mode });
  const ctx = { emit: () => {} };
  await h.handle('pull everything from my home workout doc', ctx); await h.handle('set a timer for 5 minutes', ctx);
  mode = 'local'; await h.handle('pull everything from my home workout doc', ctx);
  assert.deepEqual(used, ['claude', 'local', 'local']); // "local" mode never uses Claude
});

test('doc cards split into one card per section, text verbatim', async () => {
  const { splitDocSections } = await import('../server/events.js');
  const md = 'Intro line.\n\n## Goal\n| a | b |\n|---|---|\n| 1 | 2 |\n\n### Sub\n- x\n\n## Steps\n```\n## not a heading\n```\n- walk\n\n## Empty\n';
  const parts = splitDocSections(md);
  assert.deepEqual(parts.map((p) => p.heading), ['Overview', 'Goal', 'Steps']);
  assert.equal(parts[1].body, '| a | b |\n|---|---|\n| 1 | 2 |\n\n### Sub\n- x');
  assert.ok(parts[2].body.includes('## not a heading'));
  assert.deepEqual(splitDocSections('no headings'), []);
  const { createApi } = await import('../server/api.js');
  const cards = { d: { id: 'd', kind: 'doc', title: 'Plan', doc_url: 'https://claude.ai/artifact/x', body: md, pulled_at: 5, board: 'health' }, n: { id: 'n', kind: 'note', text: 'x' } };
  const events = []; const emit = (e) => { events.push(e); if (e.type === 'card') cards[e.card.id] = e.card; if (e.type === 'card.remove') delete cards[e.id]; };
  const handle = createApi({ emit, cards: () => cards });
  const call = async (path) => { let out; const req = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from('{}'); } }; await handle(req, {}, new URL('http://x' + path), (_res, code, body) => { out = { code, body }; }); return out; };
  const r = await call('/api/cards/d/split');
  assert.equal(r.code, 201); assert.deepEqual(r.body.cards, ['d-overview', 'd-goal', 'd-steps']);
  assert.equal(cards.d, undefined);
  assert.equal(cards['d-goal'].doc_url, 'https://claude.ai/artifact/x'); assert.equal(cards['d-goal'].board, 'health'); assert.equal(cards['d-goal'].pulled_at, 5); assert.equal(cards['d-goal'].section, 'Goal');
  assert.equal((await call('/api/cards/n/split')).code, 400);
  assert.equal((await call('/api/cards/d-steps/split')).code, 400); // one section (its fenced '##' is not a heading): nothing to split
});
