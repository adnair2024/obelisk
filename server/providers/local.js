// Local-model provider: any OpenAI-compatible chat server (Ollama, llama.cpp's
// llama-server, LM Studio, vLLM). No account, no key, nothing leaves the machine you
// point it at. The model calls the same tool registry as the Claude brain; approvals
// still gate anything that acts (they live inside the tools, not in the provider).
import { randomUUID } from 'node:crypto';
import { SYSTEM } from './claude.js';

const ASK_CLAUDE = {
  name: 'ask_claude',
  description: 'Hand this request to Claude, a much stronger but metered model. Use ONLY when you cannot do it well yourself: careful multi-step reasoning, long or careful writing, code, runs/sessions beyond simply starting one, or after you have failed. Never for lookups, memory or cards.',
  inputSchema: { type: 'object', properties: { reason: { type: 'string', description: 'why you cannot do this yourself' } }, required: ['reason'], additionalProperties: false },
};
const LOCAL_NOTE = '\nYou are a small local model. Keep answers short. Cards: several small focused cards (one idea each, a few lines) rather than one big one. If a request needs careful reasoning, long writing or code, call ask_claude instead of guessing.' +
  '\nUploaded files: you CAN use them. For any question answered from the files (builds, best items, comparisons, using many entries), call analyze_files with the full question. To look up one entry, use find_in_files then read_file with key. If a tool fails, say what the error said; never claim the files are restricted or blocked.' +
  '\nEmail, calendar, Google Drive, Microsoft 365 or Claude Docs: you cannot reach them, but Claude can (the user\'s connectors). Call ask_claude for any such request; never say they are unavailable.';
const MAX_ROUNDS = 6;        // model <-> tool round trips per user message
// The one argument that says what a tool call is about, for the activity line.
function argTarget(json) {
  let a; try { a = JSON.parse(json || '{}'); } catch { return ''; }
  const v = a?.file ?? a?.query ?? a?.question ?? a?.topic ?? a?.name ?? a?.id ?? a?.board;
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').slice(0, 60) : '';
}
const KEEP_MESSAGES = 24;    // rolling history sent each turn; small models get lost in long context

// Qwen3, DeepSeek-R1 and friends can emit <think>...</think>. Not for the chat or the voice.
function thinkFilter() {
  let inThink = false, buf = '';
  const tail = (s, tag) => { for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) if (tag.startsWith(s.slice(-k))) return k; return 0; };
  return {
    feed(chunk) {
      buf += chunk; let out = '';
      for (;;) {
        if (inThink) {
          const i = buf.indexOf('</think>');
          if (i < 0) { buf = buf.slice(buf.length - tail(buf, '</think>')); return out; }
          buf = buf.slice(i + 8); inThink = false;
        } else {
          const i = buf.indexOf('<think>');
          if (i >= 0) { out += buf.slice(0, i); buf = buf.slice(i + 7); inThink = true; continue; }
          const keep = tail(buf, '<think>'); out += buf.slice(0, buf.length - keep); buf = buf.slice(buf.length - keep);
          return out;
        }
      }
    },
    flush() { const r = inThink ? '' : buf; buf = ''; return r; },
  };
}

export function createLocalProvider({ tools, baseUrl = 'http://127.0.0.1:11434/v1', model = 'qwen3:8b', apiKey = '', timeoutMs = 10 * 60_000, allow = null, fetchImpl = fetch }) {
  const base = baseUrl.replace(/\/+$/, '');
  let history = [], ctl = null;
  const allowed = allow ? new Set(allow) : null;
  const toolDefs = (canEscalate) => [...tools.definitions().filter((d) => !allowed || allowed.has(d.name)), ...(canEscalate ? [ASK_CLAUDE] : [])].map((d) => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.inputSchema } }));

  // One streamed completion. Emits text as it arrives; returns { text, calls }.
  async function complete(messages, emit, canEscalate) {
    ctl = new AbortController();
    const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(timeoutMs)]);
    let res;
    try {
      res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, messages, tools: toolDefs(canEscalate), stream: true, temperature: 0.3 }),
      });
    } catch (err) {
      throw Object.assign(new Error(`could not reach the local model server at ${base} (${err.cause?.code || err.message}). Is it running? For Ollama: "ollama serve".`), { unreachable: true });
    }
    if (!res.ok) throw new Error(`local model server said ${res.status}: ${(await res.text()).slice(0, 200)}`);

    const filter = thinkFilter(), calls = [];
    let text = '', msgId = null;
    const show = (s) => {
      if (!s) return;
      if (!msgId) { msgId = randomUUID(); emit({ type: 'message.start', id: msgId, role: 'assistant' }); }
      text += s; emit({ type: 'message.delta', id: msgId, text: s });
    };
    const onData = (data) => {
      let j; try { j = JSON.parse(data); } catch { return; }
      const d = j.choices?.[0]?.delta; if (!d) return;
      if (typeof d.content === 'string') show(filter.feed(d.content));
      for (const tc of d.tool_calls || []) {
        const c = (calls[tc.index ?? calls.length] ||= { id: '', name: '', args: '' });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.name += tc.function.name;
        const a = tc.function?.arguments; if (a != null) c.args += typeof a === 'string' ? a : JSON.stringify(a);
      }
    };
    const dec = new TextDecoder(); let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (line.startsWith('data:')) { const data = line.slice(5).trim(); if (data && data !== '[DONE]') onData(data); }
        }
      }
    } catch (err) { throw new Error(`local model stream failed: ${err.message}`); }
    show(filter.flush());
    if (msgId) emit({ type: 'message.end', id: msgId });
    return { text, calls: calls.filter(Boolean) };
  }

  async function runTool(c, ctx, canEscalate) {
    let args = {};
    try { args = c.args.trim() ? JSON.parse(c.args) : {}; } catch { return { ok: false, text: 'Error: arguments were not valid JSON.' }; }
    if (c.name === 'ask_claude' && canEscalate) return { ok: true, text: 'Handing over to Claude.', escalate: String(args.reason || '').slice(0, 200) || 'needs a stronger model' };
    if (allowed && !allowed.has(c.name)) return { ok: false, text: `Error: unknown tool ${c.name}` };
    try { return { ok: true, text: await tools.call(c.name, args, ctx) }; }
    catch (err) { return { ok: false, text: `Error: ${err.message}` }; }
  }

  return {
    name: 'local',
    detail: `${model} @ ${base}`,
    capabilities: { tools: true, streaming: true, resume: false },

    // Returns { escalate: reason } when the model asked to hand the turn to Claude (hybrid only).
    async handle(text, { emit, requestApproval, voice, canEscalate = false }) {
      const mark = history.length;
      history.push({ role: 'user', content: voice ? `${text}\n\n(Spoken reply: answer in one or two short sentences.)` : text });
      try {
        for (let round = 0; ; round++) {
          if (round >= MAX_ROUNDS) throw new Error('stopped after too many tool rounds');
          const { text: reply, calls } = await complete([{ role: 'system', content: SYSTEM + (canEscalate ? LOCAL_NOTE : '') }, ...history], emit, canEscalate);
          if (!calls.length) { history.push({ role: 'assistant', content: reply }); break; }
          for (const c of calls) c.id ||= `call_${randomUUID().slice(0, 8)}`;
          history.push({ role: 'assistant', content: reply || null, tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })) });
          let escalate = null;
          for (const c of calls) {
            const label = `${c.name}${argTarget(c.args) ? `: ${argTarget(c.args)}` : ''}`; // e.g. "read_file: equipment.json"
            emit({ type: 'activity', id: c.id, text: label, status: 'running' });
            const r = await runTool(c, { requestApproval, emit }, canEscalate);
            if (r.escalate) escalate = r.escalate;
            // a failure shows why, so a wrong file name is visible instead of a bare "error"
            emit({ type: 'activity', id: c.id, text: r.ok ? label : `${label} — ${String(r.text).replace(/^Error:\s*/, '').slice(0, 160)}`, status: r.ok ? 'done' : 'error' });
            history.push({ role: 'tool', tool_call_id: c.id, content: r.text });
          }
          if (escalate) { history.length = mark; return { escalate }; } // Claude answers this one; keep our history clean
        }
      } catch (err) { history.length = mark; throw err; } // never leave a dangling tool call in the history
      finally { ctl = null; }
      // keep the window small and start it on a user message so no tool result is orphaned
      if (history.length > KEEP_MESSAGES) {
        history = history.slice(-KEEP_MESSAGES);
        const i = history.findIndex((m) => m.role === 'user'); history = i > 0 ? history.slice(i) : history;
      }
    },
    close() { ctl?.abort(); },
  };
}
