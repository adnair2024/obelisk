#!/usr/bin/env node
// Stand-in for the `claude` CLI. Run mode (prompt on stdin) and brain mode
// (--input-format stream-json, talks to the MCP server named in --mcp-config).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const mode = process.env.FAKE_MODE || 'ok';
const limits = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1900000000, status: 'allowed' }, seven_day: { utilization: 0.5, resetsAt: 1900100000, status: 'allowed' } } } };
const result = (text, extra = {}) => out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.01, num_turns: 1, usage: { input_tokens: 5, output_tokens: 7 }, ...extra });
const assistant = (...content) => out({ type: 'assistant', message: { content } });

if (args.includes('--input-format')) {
  const cfg = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.obelisk;
  const mcp = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiters = new Map(); let nextId = 1;
  createInterface({ input: mcp.stdout }).on('line', (l) => { const m = JSON.parse(l); waiters.get(m.id)?.(m); });
  const rpc = (method, params) => new Promise((res) => { const id = nextId++; waiters.set(id, res); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  await rpc('initialize', { protocolVersion: '2024-11-05' });
  createInterface({ input: process.stdin }).on('line', async (l) => {
    const msg = JSON.parse(l); const text = msg.message.content;
    const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
    if (text.includes('approve')) {
      assistant({ type: 'tool_use', id: 'tu2', name: 'mcp__obelisk__start_run', input: { project: 'nope', prompt: 'x' } });
      const r = await rpc('tools/call', { name: 'start_run', arguments: { project: 'nope', prompt: 'x' } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: r.result.content[0].text, is_error: r.result.isError }] } });
    } else {
      const input = { id: 'fake', kind: 'stat', title: 'FROM BRAIN', value: '42' };
      assistant({ type: 'tool_use', id: 'tu1', name: 'mcp__obelisk__show_card', input });
      const r = await rpc('tools/call', { name: 'show_card', arguments: input });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: r.result.content[0].text }] } });
    }
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `echo: ${text} [${tools.length} tools]` } } });
    out({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } });
    out(limits); result('done');
  });
} else {
  // FAKE_MODE=permit: ask the permission-prompt tool (as Claude Code does for a tool call outside
  // the allowlist) for each command in the prompt ("cmd: a | cmd: b"), and report the decisions.
  async function permitMode(prompt) {
    const tool = args[args.indexOf('--permission-prompt-tool') + 1];
    const server = /^mcp__(.+)__approve$/.exec(tool || '')?.[1];
    const cfg = server && JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers[server];
    if (!cfg || !args.includes('--disallowedTools')) { result('no permission prompt tool'); return; }
    const mcp = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] });
    const waiters = new Map(); let nextId = 1;
    createInterface({ input: mcp.stdout }).on('line', (l) => { const m = JSON.parse(l); waiters.get(m.id)?.(m); });
    const rpc = (method, params) => new Promise((res) => { const id = nextId++; waiters.set(id, res); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}
`); });
    await rpc('initialize', { protocolVersion: '2024-11-05' });
    const decisions = [];
    for (const command of [...prompt.matchAll(/cmd: ([^|]+)/g)].map((m) => m[1].trim())) {
      const r = await rpc('tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command }, tool_use_id: `t${decisions.length}` } });
      decisions.push(JSON.parse(r.result.content[0].text).behavior);
    }
    mcp.kill(); out(limits); result(`decisions=${decisions.join(',')}`);
  }
  let prompt = '';
  process.stdin.on('data', (d) => { prompt += d; });
  process.stdin.on('end', () => {
    out({ type: 'system', subtype: 'init', model: 'fake-model' });
    if (mode === 'fail') { process.stderr.write('boom: simulated failure'); process.exit(2); }
    if (mode === 'hang') { setInterval(() => {}, 1000); return; }
    if (mode === 'permit') return permitMode(prompt);
    if (mode === 'question') { assistant({ type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }); assistant({ type: 'text', text: 'Which file should I edit?' }); out(limits); return result('Which file should I edit?'); }
    assistant({ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'hello.txt' } });
    writeFileSync('hello.txt', 'hi\n');
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
    out(limits);
    const mi = args.indexOf('--model');
    result(`Created hello.txt. key=${process.env.ANTHROPIC_API_KEY ? 'present' : 'absent'} model=${mi >= 0 ? args[mi + 1] : 'none'} prompt=${prompt.trim()}`);
  });
}
