// SQLite persistence (node:sqlite, no dependency). Every state transition is
// written here BEFORE it is announced; clients treat events as hints and can
// always reconcile against this data.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const RunStatus = {
  QUEUED: 'queued', RUNNING: 'running', SUCCEEDED: 'succeeded', FAILED: 'failed', TIMED_OUT: 'timed_out', CANCELLED: 'cancelled',
};
export const TERMINAL = new Set(['succeeded', 'failed', 'timed_out', 'cancelled']);

const RUN_UPDATABLE = new Set(['status', 'result_text', 'summary', 'error', 'exit_code', 'cost_usd', 'input_tokens', 'output_tokens', 'num_turns', 'model', 'started_at', 'ended_at', 'worktree', 'branch', 'outcome']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, json TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS activity (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, project_path TEXT NOT NULL, worktree TEXT, branch TEXT,
  prompt TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT,
  result_text TEXT DEFAULT '', summary TEXT DEFAULT '', error TEXT DEFAULT '', exit_code INTEGER,
  cost_usd REAL DEFAULT 0, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, num_turns INTEGER DEFAULT 0,
  model TEXT DEFAULT '', created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);
CREATE TABLE IF NOT EXISTS run_events (run_id TEXT NOT NULL REFERENCES runs(id), seq INTEGER NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (run_id, seq));
CREATE TABLE IF NOT EXISTS steers (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project TEXT NOT NULL, prompt TEXT NOT NULL, outcome TEXT NOT NULL, origin TEXT NOT NULL, ts INTEGER NOT NULL);
`;

export function runSummary(r) {
  if (!r) return null;
  return {
    id: r.id, project: r.project, branch: r.branch || '', prompt: String(r.prompt).slice(0, 200), origin: r.origin,
    status: r.status, outcome: r.outcome || '', summary: r.summary || '', error: r.error || '',
    cost_usd: r.cost_usd, input_tokens: r.input_tokens, output_tokens: r.output_tokens, num_turns: r.num_turns,
    model: r.model || '', created_at: r.created_at, started_at: r.started_at, ended_at: r.ended_at,
  };
}

export function openStore(dir) {
  if (dir !== ':memory:') mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dir === ':memory:' ? ':memory:' : join(dir, 'obelisk.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  const q = (sql) => db.prepare(sql);
  const now = () => Date.now();

  const st = {
    saveMessage: q('INSERT INTO messages(id,role,text,ts) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET text=excluded.text'),
    saveCard: q('INSERT INTO cards(id,json,ts) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json, ts=excluded.ts'),
    delCard: q('DELETE FROM cards WHERE id=?'),
    saveActivity: q('INSERT INTO activity(id,text,status,ts) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET text=excluded.text, status=excluded.status'),
    insRun: q('INSERT INTO runs(id,project,project_path,prompt,origin,status,created_at) VALUES(?,?,?,?,?,?,?)'),
    getRun: q('SELECT * FROM runs WHERE id=?'),
    listRuns: q('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?'),
    insEvent: q('INSERT OR IGNORE INTO run_events(run_id,seq,ts,kind,text) VALUES(?,?,?,?,?)'),
    events: q('SELECT seq,ts,kind,text FROM run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?'),
    lastEvents: q('SELECT seq,ts,kind,text FROM run_events WHERE run_id=? ORDER BY seq DESC LIMIT ?'),
    stale: q("UPDATE runs SET status='failed', error='Server restarted while this run was active.', ended_at=? WHERE status IN ('queued','running')"),
    insSteer: q('INSERT INTO steers(session_id,project,prompt,outcome,origin,ts) VALUES(?,?,?,?,?,?)'),
    listSteers: q('SELECT * FROM steers ORDER BY ts DESC LIMIT ?'),
    getKV: q('SELECT value FROM kv WHERE key=?'),
    setKV: q('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
  };

  return {
    db,
    close: () => db.close(),

    // --- HUD state (restored on boot so a restart does not wipe the board) ---
    saveMessage: (m) => st.saveMessage.run(m.id, m.role, m.text, now()),
    saveCard: (c) => st.saveCard.run(c.id, JSON.stringify(c), now()),
    removeCard: (id) => st.delCard.run(id),
    saveActivity: (a) => st.saveActivity.run(a.id, a.text, a.status, now()),
    loadHud({ messages = 200, activity = 100 } = {}) {
      const msgs = q('SELECT id,role,text FROM messages ORDER BY seq DESC LIMIT ?').all(messages).reverse();
      const act = q('SELECT id,text,status FROM activity ORDER BY seq DESC LIMIT ?').all(activity).reverse();
      const cards = {};
      for (const r of q('SELECT json FROM cards ORDER BY ts').all()) { try { const c = JSON.parse(r.json); cards[c.id] = c; } catch { /* skip corrupt row */ } }
      return { messages: msgs, activity: act, cards };
    },

    // --- runs ---
    createRun({ id, project, projectPath, prompt, origin }) {
      st.insRun.run(id, project, projectPath, prompt, origin, RunStatus.QUEUED, now());
      return this.getRun(id);
    },
    getRun: (id) => st.getRun.get(id) ?? null,
    listRuns: (limit = 30) => st.listRuns.all(Math.min(Math.max(1, limit | 0), 200)),
    updateRun(id, fields) {
      const keys = Object.keys(fields).filter((k) => RUN_UPDATABLE.has(k));
      if (!keys.length) return this.getRun(id);
      db.prepare(`UPDATE runs SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...keys.map((k) => fields[k] ?? null), id);
      return this.getRun(id);
    },
    addRunEvent: (runId, seq, kind, text) => st.insEvent.run(runId, seq, now(), kind, String(text).slice(0, 8000)),
    runEvents: (runId, after = 0, limit = 500) => st.events.all(runId, after, Math.min(limit, 2000)),
    lastRunEvents: (runId, n = 20) => st.lastEvents.all(runId, Math.min(Math.max(1, n | 0), 200)).reverse(),
    failStaleRuns: () => Number(st.stale.run(now()).changes),

    // --- steers (audit trail) ---
    addSteer: (s) => st.insSteer.run(s.sessionId, s.project || '', String(s.prompt).slice(0, 4000), s.outcome, s.origin, now()),
    listSteers: (limit = 50) => st.listSteers.all(limit),

    // --- kv ---
    getKV(key) { const r = st.getKV.get(key); if (!r) return null; try { return JSON.parse(r.value); } catch { return null; } },
    setKV: (key, value) => st.setKV.run(key, JSON.stringify(value)),
  };
}
