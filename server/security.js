// The web boundary. One gate in front of everything:
//  - Host header is checked on EVERY request (this is what stops DNS rebinding,
//    since we send no CORS headers and a rebinding page is "same-origin").
//  - Origin, when a browser sends one, must be an origin we serve from, on
//    every state-changing request.
// Allowed hosts: loopback on our port, plus OBELISK_ALLOWED_HOSTS (comma-separated
// host or host:port, e.g. the tailnet name when served via `tailscale serve`).
import { timingSafeEqual, createHash } from 'node:crypto';

const digest = (s) => createHash('sha256').update(String(s)).digest();
export const safeEqual = (a, b) => timingSafeEqual(digest(a), digest(b));

export function createGate({ port, extraHosts = '' }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  for (const h of String(extraHosts).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) hosts.add(h);
  const hostOk = (h) => typeof h === 'string' && hosts.has(h.toLowerCase());

  return {
    hosts,
    // Returns null if fine, else { code, error }.
    check(req) {
      if (!hostOk(req.headers.host)) return { code: 421, error: 'host not allowed' };
      const origin = req.headers.origin;
      const safeMethod = req.method === 'GET' || req.method === 'HEAD';
      if (origin && !safeMethod) {
        let h;
        try { h = new URL(origin).host; } catch { return { code: 403, error: 'bad origin' }; }
        if (!hostOk(h)) return { code: 403, error: 'origin not allowed' };
      }
      return null;
    },
  };
}
