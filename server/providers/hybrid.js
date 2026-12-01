// Hybrid brain: the local model does everything it can; Claude (metered, on your
// subscription) is used only when needed. Escalation happens when
//   - the local model calls its ask_claude tool,
//   - you say so ("ask claude: ..."), or the mode is "claude",
//   - the local model server is unreachable (you are told, never silent).
// Modes: auto (local first, escalate when needed), claude (always Claude), local (never Claude).
import { randomUUID } from 'node:crypto';

const EXPLICIT = /^(?:ask|use) claude(?: to)?[:,]?\s+([\s\S]+)$/i;

export function createHybridProvider({ local, claude, getMode, onBrain = () => {} }) {
  const note = (emit, text, status = 'done') => emit({ type: 'activity', id: randomUUID(), text, status });
  return {
    name: 'hybrid',
    detail: `${local.detail}; Claude when needed`,
    capabilities: { tools: true, streaming: true, resume: false },
    turnContext: () => claude.turnContext?.() ?? null, // Claude's tool calls need their turn's approval hook

    async handle(text, ctx) {
      const mode = getMode();
      const { emit } = ctx;
      if (mode === 'claude') { onBrain('claude'); return claude.handle(text, ctx); }
      const ex = mode === 'auto' ? EXPLICIT.exec(text.trim()) : null;
      if (ex) { onBrain('claude'); note(emit, 'Using Claude (you asked)'); return claude.handle(ex[1], ctx); }
      onBrain('local');
      try {
        const r = await local.handle(text, { ...ctx, canEscalate: mode === 'auto' });
        if (r?.escalate) { onBrain('claude'); note(emit, `Escalating to Claude: ${r.escalate}`); return claude.handle(text, ctx); }
      } catch (err) {
        if (!err.unreachable || mode !== 'auto') throw err;
        onBrain('claude'); note(emit, 'Local model unreachable; using Claude for this message', 'error');
        return claude.handle(text, ctx);
      }
    },
    warm() { if (getMode() !== 'local') claude.warm?.(); },
    close() { local.close?.(); claude.close?.(); },
  };
}
