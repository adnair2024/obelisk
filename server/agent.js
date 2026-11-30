// Mock agent. PLACEHOLDER: all output is demo data, no API key, no network.
// Provider interface: handle(text, { emit, requestApproval }) -> Promise<void>
import { randomUUID } from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createMockProvider() {
  return {
    name: 'mock',
    capabilities: { tools: false, streaming: true, resume: false },

    async handle(text, { emit, requestApproval }) {
      const msgId = randomUUID();
      const actId = randomUUID();
      const cardId = 'demo-result'; // fixed: each message replaces the previous demo card

      emit({ type: 'activity', id: actId, text: 'Searching (placeholder)', status: 'running' });
      emit({ type: 'card', card: { id: cardId, kind: 'loading', title: 'Searching...', placeholder: true } });
      await sleep(700);

      emit({
        type: 'card',
        card: {
          id: cardId,
          kind: 'stat',
          title: 'PLACEHOLDER RESULT',
          value: String(text.length),
          unit: 'chars',
          caption: 'Mock data. Length of your message.',
          placeholder: true,
        },
      });
      emit({ type: 'activity', id: actId, text: 'Searching (placeholder)', status: 'done' });

      if (/send|delete|push/i.test(text)) {
        const ok = await requestApproval({
          action: 'mock.outward',
          detail: 'Placeholder outward action requested by the mock agent.',
        });
        emit({ type: 'activity', id: randomUUID(), text: ok ? 'Approved (mock)' : 'Denied (mock)', status: ok ? 'done' : 'error' });
      }

      emit({ type: 'message.start', id: msgId, role: 'assistant' });
      for (const word of `Mock agent here. You said: "${text}"`.split(' ')) {
        emit({ type: 'message.delta', id: msgId, text: word + ' ' });
        await sleep(40);
      }
      emit({ type: 'message.end', id: msgId });
    },
  };
}
