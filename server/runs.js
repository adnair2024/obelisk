// Claude Code runs. Nothing spawns `claude` for coding work except this module.
// Invariants:
//  1. A run always reaches a terminal state (succeeded/failed/timed_out/cancelled).
//  2. Every transition is written to the DB BEFORE it is announced.
// Runs execute in a git worktree on their own branch, never on the main checkout,
// and without --dangerously-skip-permissions: the tool allowlist runs freely, and every other
// tool call becomes an approval on the HUD (server/permit.js); unanswered ones are denied.
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { childEnv, binCommand } from './env.js';
import { permitServer, permitArgs, APPROVAL_TIMEOUT_MS } from './permit.js';
import { RunStatus, TERMINAL, runSummary } from './store.js';
import { parseLine, normalize, resultMetrics, outcomeTracker, STALLED, NO_CHANGES } from './stream.js';

const exec = promisify(execFile);
const MAX_EVENTS = 3000;
const MAX_PROMPT = 20000;

export const DEFAULT_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(npm test:*)', 'Bash(node --test:*)'];

const isRepo = (p) => { try { return statSync(p).isDirectory() && existsSync(join(p, '.git')); } catch { return false; } };

export function listProjects(root) {
  if (!root) return [];
  try { return readdirSync(root).filter((n) => !n.startsWith('.') && isRepo(join(root, n))).sort(); } catch { return []; }
}

// A project is a direct child of the projects root that is a git repo. Nothing else.
export function resolveProject(root, name) {
  if (!root) throw new Error('OBELISK_PROJECTS_ROOT is not set');
  if (typeof name !== 'string' || !/^[\w][\w.-]*$/.test(name)) throw new Error('invalid project name');
  const p = resolve(root, name);
  if (resolve(p, '..') !== resolve(root)) throw new Error('project must be directly under the projects root');
  if (!isRepo(p)) throw new Error(`"${name}" is not a git repository under the projects root`);
  return p;
}

const MODEL_RE = /^[\w][\w.-]{0,63}$/; // alias (haiku/sonnet/opus) or a full model id

export function createRunExecutor({ store, emit, usage, projectsRoot, dataDir, internalUrl = '', internalToken = '', claudeBin = 'claude', timeoutMs = 30 * 60_000, maxConcurrent = 2, tools = DEFAULT_TOOLS, model: defaultModel = '' }) {
  const runModels = new Map(); // run id -> requested model (this process only)
  const worktreesDir = resolve(dataDir, 'worktrees');
  const active = new Map(); // id -> { child, cancel }
  const queue = [];

  const publish = (id) => emit({ type: 'run', run: runSummary(store.getRun(id)) });
  const update = (id, fields) => { store.updateRun(id, fields); publish(id); }; // DB first, then announce

  async function start({ project, prompt, origin = 'user', model = '' }) {
    if (model && !MODEL_RE.test(String(model))) throw new Error('invalid model');
    prompt = String(prompt ?? '').trim();
    if (!prompt) throw new Error('prompt required');
    if (prompt.length > MAX_PROMPT) throw new Error('prompt too long');
    const projectPath = resolveProject(projectsRoot, project);
    const id = randomUUID();
    store.createRun({ id, project, projectPath, prompt, origin });
    if (model) runModels.set(id, String(model));
    publish(id);
    queue.push(id);
    pump();
    return runSummary(store.getRun(id));
  }

  function pump() {
    while (active.size < maxConcurrent && queue.length) {
      const id = queue.shift();
      active.set(id, {});
      drive(id)
        .catch((err) => { if (!TERMINAL.has(store.getRun(id)?.status)) update(id, { status: RunStatus.FAILED, error: String(err?.message || err), ended_at: Date.now() }); })
        .finally(() => { active.delete(id); pump(); });
    }
  }

  async function drive(id) {
    const run = store.getRun(id);
    const slot = active.get(id);
    let seq = 0, terminal = false, timedOut = false, cancelled = false;
    const finish = (status, fields = {}) => { if (terminal) return; terminal = true; update(id, { status, ended_at: Date.now(), ...fields }); };
    slot.cancel = () => { cancelled = true; slot.child?.kill('SIGTERM'); setTimeout(() => slot.child?.kill('SIGKILL'), 5000).unref(); };

    try {
      update(id, { status: RunStatus.RUNNING, started_at: Date.now() });
      const short = id.slice(0, 8), branch = `obelisk/run-${short}`, worktree = join(worktreesDir, `${run.project}-${short}`);
      mkdirSync(worktreesDir, { recursive: true });
      await exec('git', ['-C', run.project_path, 'worktree', 'add', '-b', branch, worktree, 'HEAD'], { timeout: 60_000 });
      store.updateRun(id, { worktree, branch });
      if (cancelled) return finish(RunStatus.CANCELLED);

      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits'];
      const model = runModels.get(id) || defaultModel;
      runModels.delete(id);
      if (model) args.push('--model', model);
      if (internalUrl) args.push('--mcp-config', JSON.stringify({ mcpServers: permitServer({ internalUrl, internalToken, context: `run:${id}` }) }), ...permitArgs());
      args.push('--allowedTools', ...tools); // variadic: keep last

      const tracker = outcomeTracker();
      let final = null;
      const addEvent = (kind, text) => {
        if (seq >= MAX_EVENTS) return;
        seq += 1; store.addRunEvent(id, seq, kind, text);
        emit({ type: 'run.event', runId: id, seq, kind, text: String(text).slice(0, 8000) });
      };
      const onLine = (line) => {
        const ev = parseLine(line); if (!ev) return;
        tracker.observe(ev);
        usage?.observe(ev);
        if (ev.type === 'system' && ev.subtype === 'init' && ev.model) store.updateRun(id, { model: String(ev.model) });
        for (const e of normalize(ev)) addEvent(e.kind, e.text);
        if (ev.type === 'result') final = resultMetrics(ev);
      };

      const out = await new Promise((done) => {
        const child = spawn(...binCommand(claudeBin, args), { cwd: worktree, env: childEnv(process.env, { MCP_TOOL_TIMEOUT: String(APPROVAL_TIMEOUT_MS + 60_000) }), stdio: ['pipe', 'pipe', 'pipe'] });
        slot.child = child;
        let stderr = '';
        child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
        child.on('error', (err) => done({ spawnError: err }));
        child.stdin.on('error', () => {});
        child.stdin.end(run.prompt); // prompt on stdin: never parsed as a flag
        const timer = setTimeout(() => { timedOut = true; slot.cancel(); }, timeoutMs);
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', onLine);
        child.on('close', (code, signal) => { clearTimeout(timer); done({ code, signal, stderr }); });
      });

      const metrics = final ? { cost_usd: final.cost_usd, input_tokens: final.input_tokens, output_tokens: final.output_tokens, num_turns: final.num_turns } : {};
      const text = final?.result_text || '';
      const base = { ...metrics, result_text: text.slice(0, 20000), summary: text.replace(/\s+/g, ' ').trim().slice(0, 160), exit_code: out.code ?? null };

      if (out.spawnError) return finish(RunStatus.FAILED, { error: `could not start claude: ${out.spawnError.message}` });
      if (timedOut) return finish(RunStatus.TIMED_OUT, { ...base, error: `Timed out after ${Math.round(timeoutMs / 60000)} min` });
      if (cancelled) return finish(RunStatus.CANCELLED, base);
      if (out.code !== 0) return finish(RunStatus.FAILED, { ...base, error: (out.stderr || `claude exited with code ${out.code}`).trim().slice(0, 1000) });
      if (!final) return finish(RunStatus.FAILED, { ...base, error: 'claude exited without a result' });
      if (final.is_error) return finish(RunStatus.FAILED, { ...base, error: text.slice(0, 1000) || 'run reported an error' });
      const outcome = tracker.assess(text);
      if (outcome === STALLED) return finish(RunStatus.FAILED, { ...base, outcome, error: 'The run stopped to ask a question and changed nothing. Nobody can answer a one-shot run; restate the task with the missing details.' });
      return finish(RunStatus.SUCCEEDED, { ...base, outcome: outcome === NO_CHANGES ? NO_CHANGES : 'ok' });
    } catch (err) {
      finish(RunStatus.FAILED, { error: String(err?.message || err).slice(0, 1000) });
    } finally {
      if (!terminal) finish(RunStatus.FAILED, { error: 'run ended without a terminal state' }); // invariant 1
    }
  }

  function cancel(id) {
    const run = store.getRun(id);
    if (!run) throw new Error('no such run');
    if (TERMINAL.has(run.status)) return runSummary(run);
    const qi = queue.indexOf(id);
    if (qi >= 0) { queue.splice(qi, 1); update(id, { status: RunStatus.CANCELLED, ended_at: Date.now() }); }
    else active.get(id)?.cancel?.();
    return runSummary(store.getRun(id));
  }

  async function diff(id) {
    const run = store.getRun(id);
    if (!run?.worktree) throw new Error('run has no worktree');
    const wt = resolve(run.worktree);
    if (!wt.startsWith(worktreesDir + sep) || !existsSync(wt)) throw new Error('worktree is gone');
    await exec('git', ['-C', wt, 'add', '-A'], { timeout: 30_000 });
    const opts = { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 };
    const [{ stdout: stat }, { stdout: patch }] = await Promise.all([
      exec('git', ['-C', wt, 'diff', '--cached', '--stat'], opts),
      exec('git', ['-C', wt, 'diff', '--cached'], opts),
    ]);
    const CAP = 200_000;
    return { branch: run.branch, stat, diff: patch.slice(0, CAP), truncated: patch.length > CAP };
  }

  function detail(id, afterSeq = 0, limit = 500) {
    const run = store.getRun(id);
    if (!run) return null;
    return { run: { ...runSummary(run), prompt: run.prompt, result_text: run.result_text }, events: limit ? store.runEvents(id, afterSeq, limit) : [] };
  }

  return {
    start, cancel, diff, detail,
    tail: (id, n) => store.lastRunEvents(id, n),
    list: (limit) => store.listRuns(limit).map(runSummary),
    projects: () => listProjects(projectsRoot),
    activeCount: () => active.size,
    shutdown() { for (const id of [...queue]) cancel(id); for (const s of active.values()) s.cancel?.(); },
  };
}
