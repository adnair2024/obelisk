// Control phrases the CORE understands directly, before any model sees them. This is
// deliberate: turning on auto-approve or switching brains must come from the user's own
// message (typed or spoken), never from a tool a model can call, so injected text can't flip it.
// Whole-message match only, so a long message that merely contains the words does nothing.
// (Also: "analyze: ..." starts a file analysis; that one just saves a small model a decision.)
const UNITS = { m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000 };
export const MAX_AUTO_MS = 8 * 3_600_000, DEFAULT_AUTO_MS = 3_600_000;

const clean = (t) => t.toLowerCase().replace(/[.!?,]+$/g, '').replace(/^(?:hey |ok |okay )?(?:obelisk,? )?(?:please )?/, '').replace(/\s+/g, ' ').trim();
const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };

export function parseCommand(text) {
  // "analyze: <question>" / "analyse the files: <question>": straight to a file analysis job (Claude
  // reading this board's files), so a small local model never has to decide. Keeps the question's case.
  let m = /^(?:analy[sz]e|analy[sz]is)(?:\s+(?:the\s+|my\s+|these\s+|all\s+(?:the\s+)?)?(?:board\s+)?files?)?\s*[:—-]\s*(\S[\s\S]{2,})$/i.exec(String(text).trim());
  if (m) return { type: 'analyze', question: m[1].trim() };
  const t = clean(String(text));
  m =/^(?:turn on|enable|switch on|start|activate) auto[- ]?approv(?:e|al)(?: mode)?(?: for (\d+(?:\.\d+)?|an?|one|two|three|four|five|six|seven|eight) ?(minutes?|mins?|hours?|hrs?|h|m))?$/.exec(t);
  if (m) {
    const n = m[1] == null ? null : (NUM[m[1]] ?? Number(m[1]));
    const ms = n == null ? DEFAULT_AUTO_MS : n * UNITS[m[2]];
    return { type: 'auto', ms: Math.min(Math.max(ms, 60_000), MAX_AUTO_MS) };
  }
  if (/^(?:turn off|disable|switch off|stop|cancel|deactivate) auto[- ]?approv(?:e|al)(?: mode)?$/.test(t)) return { type: 'auto', ms: 0 };
  if (/^(?:use|switch to|go) claude(?: only| for everything)?$/.test(t)) return { type: 'brain', mode: 'claude' };
  if (/^(?:use|switch to|go) local(?: only| models? only)?$/.test(t)) return { type: 'brain', mode: 'local' };
  if (/^(?:use|switch to|go|back to) (?:hybrid|auto|local first|normal)(?: mode)?$/.test(t)) return { type: 'brain', mode: 'auto' };
  // Project cards (GitHub + local git), optionally "... on the <name> board". The core does it.
  if ((m = /^(?:show|open|list|put up|put|add|get)?\s*(?:me )?(?:all )?(?:of )?(?:my|the) (?:pinned |github |git |open ?source |featured )*(?:projects|repos|repositories)(?: (?:on|to|in) (?:the |my )?(.{1,40}?)(?: board)?)?$/.exec(t))) return { type: 'projects', ...(m[1] ? { board: m[1] } : {}) };
  if ((m = /^(?:show|open|get)(?: me)? (?:the |my )?(?:project|repo|repository) ([\w.-]+(?:\/[\w.-]+)?)(?: (?:on|to|in) (?:the |my )?(.{1,40}?)(?: board)?)?$/.exec(t))) return { type: 'project', name: m[1], ...(m[2] ? { board: m[2] } : {}) };
  // "system status": CPU, RAM, GPU, VRAM and disk cards on the board on screen, no model involved.
  if (/^(?:show(?: me)?|open|check|what(?:'|’)?s|what is|give me|put up)?\s*(?:the |my )?(?:system|sys|pc|computer|host|hardware|machine)\s?(?:status|stats|usage|monitor|health|load)(?: cards?)?$/.test(t)) return { type: 'sysstatus' };
  // Boards. The core checks the name exists; an unknown name falls through to the model.
  if ((m = /^(next|previous|prev|last) board$/.exec(t))) return { type: 'board', step: m[1] === 'next' ? 1 : -1 };
  if ((m = /^(?:(?:switch|go|change|flip|move)(?: back)? to|back to|show(?: me)?|open) (?:the )?(.{1,40}?)(?: board)?$/.exec(t))) return { type: 'board', name: m[1] };
  if ((m = /^(?:the )?((?:\S+ ){0,3}\S+) board$/.exec(t))) return { type: 'board', name: m[1] };
  return null;
}
