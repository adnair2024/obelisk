// Subscription usage windows. The CLI reports them on `rate_limit_event`s;
// we keep the latest snapshot (persisted) and announce changes.
import { rateLimitWindows } from './stream.js';

export function createUsage({ store, emit }) {
  let current = store.getKV('usage') || {};
  return {
    get: () => current,
    observe(ev) {
      const w = rateLimitWindows(ev);
      if (!w) return;
      current = { ...current, ...w, updatedAt: Date.now() };
      store.setKV('usage', current);
      emit({ type: 'usage', usage: current });
    },
  };
}
