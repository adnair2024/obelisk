// Token handling and authenticated requests. The token travels in a header, never a URL.
const KEY = 'obelisk.token';
let token = localStorage.getItem(KEY);

export function consumeHashToken() {
  const m = /(?:^#|&)token=([^&]+)/.exec(location.hash);
  if (!m) return;
  setToken(decodeURIComponent(m[1]));
  history.replaceState(null, '', location.pathname + location.search); // keep it out of history
}
export const getToken = () => token;
export function setToken(t) { token = t; localStorage.setItem(KEY, t); }
export function clearToken() { token = null; localStorage.removeItem(KEY); }
export const auth = () => ({ authorization: `Bearer ${token}` });

export async function request(method, path, body) {
  const res = await fetch(path, { method, headers: { ...auth(), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}
