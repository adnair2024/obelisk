// Minimal stdio MCP server (JSON-RPC, newline-delimited). The brain's only way to
// act: every tools/call is forwarded to the core over loopback HTTP, bearing a
// per-process token. It holds no logic of its own.
import http from 'node:http';
import { createInterface } from 'node:readline';

const base = new URL(process.env.OBELISK_INTERNAL_URL || 'http://127.0.0.1:8787');
const token = process.env.OBELISK_INTERNAL_TOKEN || '';
// Role "permit": the only tool is the permission-prompt tool (server/permit.js). Claude Code
// calls it for every tool call that is not already allowed; the core asks the user on the HUD.
const role = process.env.OBELISK_MCP_ROLE || 'tools';
const context = process.env.OBELISK_PERMIT_CONTEXT || '';
const APPROVE = { name: 'approve', description: 'Permission prompt (called by Claude Code, not the model).', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] } };

// node:http (no overall timeout): an approval-gated call may wait on a human tap.
function core(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: base.hostname, port: base.port, path, method, headers: { authorization: `Bearer ${token}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let s = ''; res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(s) }); } catch { reject(new Error(`bad response (${res.statusCode})`)); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') return ok(id, { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'obelisk', version: '0.1.0' } });
    if (method === 'ping') return ok(id, {});
    if (role === 'permit') {
      if (method === 'tools/list') return ok(id, { tools: [APPROVE] });
      if (method === 'tools/call') {
        let decision;
        try {
          const r = await core('POST', '/internal/permit', { context, tool_name: params?.arguments?.tool_name, input: params?.arguments?.input || {} });
          decision = r.body?.behavior ? r.body : { behavior: 'deny', message: r.body?.error || 'approval failed' };
        } catch (err) { decision = { behavior: 'deny', message: `approval failed: ${err.message}` }; }
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(decision) }] });
      }
    }
    if (method === 'tools/list') { const r = await core('GET', '/internal/tools'); return ok(id, { tools: r.body.tools || [] }); }
    if (method === 'tools/call') {
      const r = await core('POST', '/internal/tool', { name: params?.name, arguments: params?.arguments || {} });
      const text = r.body.ok ? r.body.result : `Error: ${r.body.error || 'failed'}`;
      return ok(id, { content: [{ type: 'text', text }], isError: !r.body.ok });
    }
    fail(id, -32601, `method not found: ${method}`);
  } catch (err) { fail(id, -32000, String(err.message || err)); }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => { try { handle(JSON.parse(line)); } catch { /* ignore garbage */ } });
rl.on('close', () => process.exit(0));
