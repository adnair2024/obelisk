// Pure parsing of `claude -p --output-format stream-json` output. No I/O.
// The CLI's event vocabulary is not a stable contract: read defensively, never throw.

const SUMMARY_MAX = 160;
const asNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const oneLine = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export function parseLine(line) {
  const t = String(line).trim();
  if (!t) return null;
  try { const v = JSON.parse(t); return asObj(v) === v ? v : null; } catch { return null; }
}

export function contentBlocks(ev) {
  const c = asObj(ev.message).content;
  return Array.isArray(c) ? c.filter((b) => b && typeof b === 'object') : [];
}

export function toolTarget(input) {
  const i = asObj(input);
  return oneLine(i.file_path || i.command || i.pattern || i.path || i.query || '', SUMMARY_MAX);
}

// Normalize one CLI event into zero or more display events { kind, text }.
export function normalize(ev) {
  const out = [];
  if (ev.type === 'assistant') {
    for (const b of contentBlocks(ev)) {
      if (b.type === 'text' && oneLine(b.text, 1)) out.push({ kind: 'text', text: String(b.text).slice(0, 4000) });
      else if (b.type === 'tool_use') out.push({ kind: 'tool', text: `${b.name || 'tool'}: ${toolTarget(b.input)}`.replace(/: $/, '') });
    }
  } else if (ev.type === 'user') {
    for (const b of contentBlocks(ev)) {
      if (b.type !== 'tool_result') continue;
      const body = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text ?? '').join(' ') : '';
      out.push({ kind: b.is_error ? 'tool_error' : 'tool_result', text: oneLine(body, 400) });
    }
  } else if (ev.type === 'result') {
    out.push({ kind: 'result', text: oneLine(ev.result, 2000) });
  }
  return out;
}

export function resultMetrics(ev) {
  const u = asObj(ev.usage);
  return {
    cost_usd: asNum(ev.total_cost_usd),
    input_tokens: asNum(u.input_tokens),
    output_tokens: asNum(u.output_tokens),
    num_turns: asNum(ev.num_turns),
    result_text: typeof ev.result === 'string' ? ev.result : '',
    is_error: ev.is_error === true,
  };
}

// Subscription windows, if the CLI reports them: { five_hour:{utilization,resetsAt,status}, seven_day:{...} }
export function rateLimitWindows(ev) {
  if (ev.type !== 'rate_limit_event') return null;
  const info = asObj(ev.rate_limit_info);
  const w = asObj(info.unifiedWindows);
  const out = {};
  for (const name of ['five_hour', 'seven_day']) {
    const x = asObj(w[name]);
    if (x.utilization == null && x.resetsAt == null) continue;
    out[name] = { utilization: asNum(x.utilization), resetsAt: asNum(x.resetsAt), status: String(x.status || info.status || '') };
  }
  return Object.keys(out).length ? out : null;
}

// Did the run actually do anything, or stop to ask a question nobody can answer?
// Downgrades only on positive evidence of "changed nothing".
const READ_ONLY = new Set(['read', 'glob', 'grep', 'ls', 'todowrite', 'todoread', 'websearch', 'webfetch', 'skill', 'notebookread', 'exitplanmode', 'askuserquestion', 'bashoutput', 'killshell']);
export const OK = 'ok', STALLED = 'stalled', NO_CHANGES = 'no_changes';

export function outcomeTracker() {
  let changed = false, lastText = '';
  return {
    observe(ev) {
      if (ev.type !== 'assistant') return;
      const texts = [];
      for (const b of contentBlocks(ev)) {
        if (b.type === 'text') texts.push(String(b.text || ''));
        else if (b.type === 'tool_use' && !READ_ONLY.has(String(b.name || '').toLowerCase())) changed = true;
      }
      if (texts.length) lastText = texts.join('\n');
    },
    assess(resultText = '') {
      if (changed) return OK;
      const last = (resultText || lastText).replace(/[\s*_`"')\]>]+$/u, '');
      return last.endsWith('?') ? STALLED : NO_CHANGES;
    },
  };
}
