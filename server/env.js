// The one place child-process environments are built. Billing rule: Claude Code
// children run on the user's subscription login, never an API key. The CLI
// silently prefers an inherited ANTHROPIC_API_KEY, so every such variable is
// removed here rather than trusting each call site not to pass it. Matching is
// case-insensitive because Windows environment names are.
const CLAUDE_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_'];
const CLAUDE_KEYS = new Set(['CLAUDECODE']);

export function childEnv(base = process.env, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (CLAUDE_PREFIXES.some((p) => k.toUpperCase().startsWith(p)) || CLAUDE_KEYS.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

// [command, args] for spawning a CLI. A `.js` entry point (the test fake) is run
// through node: Windows cannot execute a script file directly (spawn EFTYPE).
export function binCommand(bin, args) {
  return /\.(c|m)?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

// Names of key-like variables present in our own environment (for a startup warning).
export function leftoverKeys(base = process.env) {
  return Object.keys(base).filter((k) => k.toUpperCase().startsWith('ANTHROPIC_') && /KEY|TOKEN|BASE_URL/.test(k));
}
