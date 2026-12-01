// Permission prompts from Claude Code children, answered on the HUD.
// A child started with --permission-prompt-tool mcp__obelisk_permit__approve sends every
// tool call that is not already allowed to that MCP tool (server/mcp.js, role "permit"),
// which forwards it here. The model never sees that tool (--disallowedTools hides it), so
// it cannot raise approvals of its own. Unanswered approvals are denied after a while.
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MCP_PATH = join(dirname(fileURLToPath(import.meta.url)), 'mcp.js');
export const PERMIT_SERVER = 'obelisk_permit';
export const PERMIT_TOOL = `mcp__${PERMIT_SERVER}__approve`;
export const APPROVAL_TIMEOUT_MS = 15 * 60_000;

// The --mcp-config entry for a child whose permission prompts belong to `context`
// ("brain", or "run:<id>"). Extra servers (the brain's own obelisk tools) can be merged in.
export function permitServer({ internalUrl, internalToken, context }) {
  return { [PERMIT_SERVER]: { command: process.execPath, args: [MCP_PATH], env: { OBELISK_INTERNAL_URL: internalUrl, OBELISK_INTERNAL_TOKEN: internalToken, OBELISK_MCP_ROLE: 'permit', OBELISK_PERMIT_CONTEXT: context } } };
}
// CLI flags that route prompts to the HUD and keep the tool away from the model.
export const permitArgs = () => ['--permission-prompt-tool', PERMIT_TOOL, '--disallowedTools', PERMIT_TOOL];

// Connector tools: "mcp__claude_ai_Gmail__send_message" -> { app: 'Gmail', action: 'send_message' }.
export function connectorOf(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name));
  if (!m) return null;
  return { app: m[1].replace(/^claude_ai_/, '').replace(/_/g, ' '), action: m[2] };
}

// Read-only by name. Anything that sends, creates, changes, shares or deletes, or that we
// cannot classify, is a write and needs the user. Writes win over reads ("batch_modify").
const WRITE_WORDS = new Set(['send', 'create', 'update', 'delete', 'trash', 'untrash', 'forward', 'reply', 'share', 'move', 'rename', 'copy', 'upload', 'label', 'unlabel', 'mark', 'unmark', 'apply', 'respond', 'modify', 'set', 'request', 'batch', 'refresh', 'export', 'post', 'add', 'remove', 'edit', 'write', 'insert', 'archive', 'invite', 'cancel', 'accept', 'decline', 'submit', 'publish', 'run', 'execute']);
const READ_WORDS = new Set(['get', 'list', 'search', 'read', 'find', 'query', 'fetch', 'download', 'suggest', 'guide', 'me', 'lookup', 'view', 'show']);
export function isReadOnly(action) {
  const words = String(action).toLowerCase().split(/[_\W]+/).filter(Boolean);
  if (words.some((w) => WRITE_WORDS.has(w))) return false;
  return words.some((w) => READ_WORDS.has(w));
}

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
// One readable line for the approval card.
export function describeCall(tool, input = {}) {
  if (tool === 'Bash') return `run: ${clip(input.command, 400)}`;
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) return `${tool.toLowerCase()} ${clip(input.file_path || input.notebook_path, 200)}`;
  if (tool === 'WebFetch') return `fetch ${clip(input.url, 300)}`;
  if (tool === 'WebSearch') return `web search: ${clip(input.query, 200)}`;
  const c = connectorOf(tool);
  const args = Object.entries(input || {}).map(([k, v]) => `${k}: ${clip(typeof v === 'string' ? v : JSON.stringify(v), 120)}`).join(', ');
  return `${c ? `${c.app} · ${c.action}` : tool}${args ? ` — ${clip(args, 400)}` : ''}`;
}

// The core's answer to one prompt. Returns the JSON the CLI expects:
// { behavior: 'allow', updatedInput } or { behavior: 'deny', message }.
//  - brain: only connector/MCP tools (built-ins are off); reads pass and mark the turn
//    untrusted, everything else asks the user (never auto-approved), unless the user turned
//    connector approvals off (OBELISK_CONNECTOR_APPROVAL=off): then writes pass too, and each
//    one is logged.
//  - run:<id>: every tool outside the run's allowlist asks the user.
export async function decide({ context, tool, input, ask, taint, runInfo, connectorWrites = 'ask', log = () => {} }) {
  const allow = { behavior: 'allow', updatedInput: input || {} };
  const deny = (message) => ({ behavior: 'deny', message });
  if (context === 'brain') {
    const c = connectorOf(tool);
    if (!c) return deny(`${tool} is not available to Obelisk.`);
    taint(); // anything a connector returns was written by someone else
    if (isReadOnly(c.action)) return allow;
    if (connectorWrites === 'allow') { log(`Connector (no approval): ${describeCall(tool, input)}`); return allow; }
    const ok = await ask({ action: `${c.app.toLowerCase()}.${c.action}`, detail: describeCall(tool, input) });
    return ok === true ? allow : deny(ok === 'timeout' ? 'Nobody answered the approval in time. Do not retry; tell the user.' : 'The user denied this. Do not retry; tell the user.');
  }
  const m = /^run:([\w-]+)$/.exec(String(context));
  if (m) {
    const run = runInfo(m[1]);
    if (!run || run.done) return deny('This run is no longer active.');
    const ok = await ask({ action: 'run.tool', detail: `${run.project} run ${m[1].slice(0, 8)}: ${describeCall(tool, input)}` });
    return ok === true ? allow : deny(ok === 'timeout' ? 'Nobody answered the approval in time (15 min).' : 'The user denied this tool call. Work around it or stop and explain what you needed.');
  }
  return deny('unknown permission context');
}
