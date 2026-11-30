// Watch (and steer) every Claude Code session on this machine.
// Pure filesystem reading plus one unix-socket write. Files here are written live
// by other processes, so every parse tolerates partial or missing data.
//   process      = one `claude`      (a roster file per pid)
//   conversation = one sessionId     (what we list)
import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, delimiter, isAbsolute } from 'node:path';
import net from 'node:net';

export function configRoots(extra = process.env.OBELISK_CLAUDE_CONFIG_DIRS || '') {
  const roots = [join(homedir(), '.claude')];
  for (const r of extra.split(delimiter).map((x) => x.trim()).filter(Boolean)) {
    const p = r.startsWith('~') ? join(homedir(), r.slice(1)) : r;
    if (!roots.includes(p)) roots.push(p);
  }
  return roots;
}

export function pidAlive(pid) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// The CLI names a project's transcript dir by turning every non-alphanumeric into "-".
export const encodeCwd = (cwd) => String(cwd).replace(/[^a-zA-Z0-9]/g, '-');

function parseEntry(path, root) {
  let d;
  try { d = JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } // unreadable or mid-write
  if (!d || typeof d !== 'object' || !d.sessionId || !d.pid) return null;
  const sock = d.messagingSocketPath || d.socketPath || '';
  return {
    pid: Number(d.pid), sessionId: String(d.sessionId), cwd: String(d.cwd || ''), name: String(d.name || ''),
    status: String(d.status || ''), waitingFor: d.waitingFor ? String(d.waitingFor) : '',
    kind: String(d.kind || ''), entrypoint: String(d.entrypoint || ''), version: String(d.version || ''),
    startedAt: Number(d.startedAt) || null, updatedAt: Number(d.updatedAt || d.statusUpdatedAt) || null,
    socketPath: sock, root,
  };
}

function tailBytes(path, n = 128 * 1024) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = statSync(path).size, len = Math.min(n, size), buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch { return ''; } finally { if (fd != null) try { closeSync(fd); } catch { /* ignore */ } }
}

// Last assistant text from the transcript tail, if findable.
export function lastActivity(entry) {
  const text = tailBytes(join(entry.root, 'projects', encodeCwd(entry.cwd), `${entry.sessionId}.jsonl`));
  const lines = text.split('\n').reverse();
  for (const l of lines) {
    let ev; try { ev = JSON.parse(l); } catch { continue; }
    if (ev?.type !== 'assistant') continue;
    const c = ev.message?.content;
    const t = Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join(' ') : '';
    if (t.trim()) return t.replace(/\s+/g, ' ').trim().slice(0, 240);
  }
  return '';
}

export function listSessions({ roots = configRoots(), alive = pidAlive, withActivity = true } = {}) {
  const byId = new Map();
  for (const root of roots) {
    let files = [];
    try { files = readdirSync(join(root, 'sessions')).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const f of files) {
      const e = parseEntry(join(root, 'sessions', f), root);
      if (!e || !alive(e.pid)) continue;
      const prev = byId.get(e.sessionId);
      if (!prev || (e.updatedAt || 0) > (prev.updatedAt || 0)) byId.set(e.sessionId, e);
    }
  }
  return [...byId.values()]
    .map((e) => ({
      sessionId: e.sessionId, pid: e.pid, name: e.name, project: e.cwd.split(/[\\/]/).filter(Boolean).pop() || '', cwd: e.cwd,
      status: e.status, waitingFor: e.waitingFor, kind: e.kind, entrypoint: e.entrypoint, version: e.version,
      startedAt: e.startedAt, updatedAt: e.updatedAt,
      steerable: !!e.socketPath && existsSync(e.socketPath),
      lastActivity: withActivity ? lastActivity(e) : '',
      _socket: e.socketPath,
    }))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export const publicSession = ({ _socket, ...rest }) => rest;

// Unix: a *.sock file. Windows: Claude Code uses a named pipe (\\.\pipe\LOCAL\cc-msg-<id>).
const isSocketPath = (p) => p.endsWith('.sock') || (process.platform === 'win32' && p.startsWith('\\\\.\\pipe\\'));

export const SENT = 'sent', NOT_LIVE = 'not_live', REFUSED = 'refused', FAILED = 'failed';

// One JSON line on the session's inbox socket. It carries PEER authority: the
// session gets a new turn, but cannot answer a permission prompt. SENT means
// the bytes left this process, NOT that the session accepted them (no reply is read).
export function postToSession(socketPath, prompt, { timeoutMs = 5000, token = process.env.CLAUDE_CODE_MESSAGING_TOKEN || '' } = {}) {
  if (!prompt || !String(prompt).trim()) return Promise.resolve(REFUSED);
  if (!socketPath || !isAbsolute(socketPath) || !isSocketPath(socketPath) || !existsSync(socketPath)) return Promise.resolve(NOT_LIVE);
  const lines = [];
  if (token) lines.push(JSON.stringify({ type: 'auth', token }));
  lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: String(prompt).trim() } }));
  return new Promise((resolve) => {
    const sock = net.createConnection({ path: socketPath });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(FAILED));
    sock.on('error', (e) => done(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? NOT_LIVE : FAILED));
    sock.on('connect', () => sock.end(lines.join('\n') + '\n', () => done(SENT)));
  });
}
