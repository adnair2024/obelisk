// Mock agent. PLACEHOLDER: all output is demo data, no API key, no network.
// Provider interface: handle(text, { emit, requestApproval }) -> Promise<void>
import { randomUUID } from 'node:crypto';
import { sanitizeCard } from './events.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Live cards are real (not placeholder data), so the mock can make them for trying the UI:
// "timer 5m", "10 second timer", "stopwatch", "clock", "countdown 2026-12-25",
// "todo: a, b", "shopping list: milk, eggs", "note: text", "counter", "water".
const UNIT = { s: 1, sec: 1, second: 1, m: 60, min: 60, minute: 60, h: 3600, hr: 3600, hour: 3600 };
function liveDemo(text) {
  const t = text.toLowerCase();
  if (/\btimer\b/.test(t)) {
    const m = /(\d+(?:\.\d+)?)\s*(s|sec|second|m|min|minute|h|hr|hour)s?\b/.exec(t);
    const seconds = m ? Number(m[1]) * UNIT[m[2]] : 300;
    return { id: `timer-${Date.now().toString(36)}`, kind: 'timer', title: m ? `${m[1]}${m[2][0]} timer` : '5m timer', seconds };
  }
  if (/\bstopwatch\b/.test(t)) return { id: 'stopwatch', kind: 'stopwatch', title: 'Stopwatch' };
  if (/\bcountdown\b/.test(t)) {
    const at = /\d{4}-\d{2}-\d{2}(t\d{2}:\d{2})?/.exec(t)?.[0].toUpperCase() || `${new Date().getFullYear() + 1}-01-01`;
    return { id: `countdown-${at.replace(/[^\w.-]/g, '')}`, kind: 'countdown', title: `Until ${at}`, at };
  }
  if (/\b(todo|to-do|to do|shopping|checklist)\b/.test(t)) {
    const tasks = (/:(.*)$/.exec(text)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const shop = /shopping/.test(t);
    return { id: shop ? 'shopping' : 'todo', kind: 'todo', title: shop ? 'Shopping' : 'To do', tasks };
  }
  if (/\bnote\b/.test(t)) return { id: 'note', kind: 'note', title: 'Note', text: /:(.*)$/s.exec(text)?.[1]?.trim() || '' };
  if (/\b(counter|tally|water)\b/.test(t)) return /water/.test(t) ? { id: 'water', kind: 'counter', title: 'Water', unit: 'glasses', goal: 8, daily: true } : { id: 'counter', kind: 'counter', title: 'Counter' };
  if (/\bclock\b/.test(t)) return { id: 'clock', kind: 'clock', title: 'World clock', zones: [{ label: 'Here', tz: '' }, { label: 'London', tz: 'Europe/London' }, { label: 'Tokyo', tz: 'Asia/Tokyo' }] };
  return null;
}

// A sample report (clearly placeholder data) so the research layout can be tried without Claude.
function sampleReport(topic) {
  return {
    title: topic, summary: `Placeholder research on "${topic}". With the claude brain, a research job searches the web, reads several sources and fills these cards with real, cited figures, quotes and videos.`,
    key_points: ['Statistics come from the pages the agent opened', 'Charts only use numbers found in sources', 'Every card links to where it came from'],
    stats: [{ label: 'Sample figure (2025)', value: '42', unit: '%', context: 'Placeholder number', source_url: 'https://example.com/report' }, { label: 'Sample count', value: '1.8M', unit: 'people', context: 'Placeholder number', source_url: 'https://example.org/data' }],
    charts: [{ title: 'Sample trend', type: 'line', unit: '%', points: [{ label: '2019', value: 21 }, { label: '2020', value: 24 }, { label: '2021', value: 23 }, { label: '2022', value: 30 }, { label: '2023', value: 35 }, { label: '2024', value: 39 }, { label: '2025', value: 42 }], caption: 'Placeholder series', source_url: 'https://example.com/report' },
      { title: 'Sample comparison', type: 'bar', unit: 'M', points: [{ label: 'North', value: 4.2 }, { label: 'South', value: 3.1 }, { label: 'East', value: 2.4 }, { label: 'West', value: 1.6 }], caption: 'Placeholder values', source_url: 'https://example.org/data' }],
    quotes: [{ text: 'This is where a real quote from a source would appear, word for word.', author: 'A. Person', role: 'Placeholder', source_url: 'https://example.com/interview' }],
    videos: [{ title: 'Me at the zoo (the first YouTube video)', url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', channel: 'jawed' }],
    sources: [{ title: 'Example report', url: 'https://example.com/report' }, { title: 'Example data', url: 'https://example.org/data' }, { title: 'Example interview', url: 'https://example.com/interview' }],
  };
}

export function createMockProvider({ research } = {}) {
  return {
    name: 'mock',
    capabilities: { tools: false, streaming: true, resume: false },

    async handle(text, { emit, requestApproval }) {
      const topic = /^(?:please )?(?:research|look into|find out about)\s+(.{2,120})$/i.exec(text.trim())?.[1];
      if (topic && research) {
        const id = randomUUID();
        let reply;
        const where = /\b(on|in) (a )?new board\b/i.test(topic) ? 'new' : undefined;
        const clean = topic.replace(/\s*\b(on|in) (a )?new board\b/i, '').trim();
        try { research.start({ topic: clean, board: where, mock: sampleReport(clean) }); reply = `Researching "${clean}" (placeholder data from the mock brain).`; } catch (err) { reply = err.message; }
        emit({ type: 'message.start', id, role: 'assistant' }); emit({ type: 'message.delta', id, text: reply }); emit({ type: 'message.end', id });
        return;
      }
      const live = liveDemo(text);
      if (live) {
        emit({ type: 'card', card: sanitizeCard(live) });
        const id = randomUUID();
        emit({ type: 'message.start', id, role: 'assistant' });
        emit({ type: 'message.delta', id, text: `${live.title} is on the board.` });
        emit({ type: 'message.end', id });
        return;
      }
      const msgId = randomUUID();
      // A sample stat card only on request ("demo card"), not on every message.
      if (/\bdemo\b/i.test(text)) {
        const actId = randomUUID(), cardId = 'demo-result';
        emit({ type: 'activity', id: actId, text: 'Searching (placeholder)', status: 'running' });
        emit({ type: 'card', card: { id: cardId, kind: 'loading', title: 'Searching...', placeholder: true } });
        await sleep(700);
        emit({ type: 'card', card: { id: cardId, kind: 'stat', title: 'Message length', value: String(text.length), unit: 'chars', caption: 'Mock data from the placeholder brain.', placeholder: true } });
        emit({ type: 'activity', id: actId, text: 'Searching (placeholder)', status: 'done' });
      }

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
