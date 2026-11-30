// Minimal stdio MCP server (JSON-RPC, newline-delimited). The brain's only way to
// act: every tools/call is forwarded to the core over loopback HTTP, bearing a
// per-process token. It holds no logic of its own.
import http from 'node:http';
import { createInterface } from 'node:readline';

const base = new URL(process.env.OBELISK_INTERNAL_URL || 'http://127.0.0.1:8787');
const token = process.env.OBELISK_INTERNAL_TOKEN || '';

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
