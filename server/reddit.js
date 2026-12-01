// Reddit search, done by the core through Reddit's official API (application-only OAuth), so every
// thread is real. Reddit refuses anonymous clients and web search engines do not index it, so this
// needs a free personal "script" app: OBELISK_REDDIT_CLIENT_ID and OBELISK_REDDIT_CLIENT_SECRET.
// Without them Reddit is simply off. Only the search query goes to Reddit. Post and comment text is
// untrusted: it is clipped, validated as a card (sanitizeCard) and rendered as plain text.

const UA = 'obelisk-hud/0.2 (personal dashboard; app-only search)';
const SUB = /^[A-Za-z0-9_]{2,21}$/;
const ID = /^[a-z0-9]{4,10}$/;
const s = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const compact = (n) => new Intl.NumberFormat('en', { notation: 'compact' }).format(Number(n) || 0);
const GONE = new Set(['[deleted]', '[removed]', '']);

export function createReddit({ clientId = process.env.OBELISK_REDDIT_CLIENT_ID || '', clientSecret = process.env.OBELISK_REDDIT_CLIENT_SECRET || '', fetchImpl = fetch, timeoutMs = 12_000 } = {}) {
  const enabled = Boolean(clientId && clientSecret);
  let token = '', expires = 0;

  async function timed(url, init) {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
    try { return await fetchImpl(url, { ...init, signal: ac.signal }); }
    catch (err) { throw new Error(err.name === 'AbortError' ? 'Reddit timed out' : `Reddit unreachable: ${err.message}`); }
    finally { clearTimeout(t); }
  }

  async function getToken() {
    if (token && Date.now() < expires - 60_000) return token;
    const r = await timed('https://www.reddit.com/api/v1/access_token', {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
      body: 'grant_type=client_credentials',
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(r.status === 401 ? 'Reddit refused the app credentials (check OBELISK_REDDIT_CLIENT_ID / _SECRET)' : `Reddit sign-in failed (${r.status}${j.error ? `: ${j.error}` : ''})`);
    token = String(j.access_token); expires = Date.now() + (Number(j.expires_in) || 3600) * 1000;
    return token;
  }

  async function api(path, params, retry = true) {
    const r = await timed(`https://oauth.reddit.com${path}?${new URLSearchParams(params)}`, { headers: { authorization: `bearer ${await getToken()}`, 'user-agent': UA } });
    if (r.status === 401 && retry) { token = ''; return api(path, params, false); }
    if (!r.ok) throw new Error(r.status === 429 ? 'Reddit rate limit reached; try again in a minute' : `Reddit ${r.status}`);
    return r.json();
  }

  // The best few comments under a thread (top-level, not removed, no bots or pinned mod notes).
  async function topComments(id, n) {
    try {
      const j = await api(`/comments/${id}`, { sort: 'top', limit: '10', depth: '1', raw_json: '1' });
      return (j?.[1]?.data?.children || []).filter((c) => c?.kind === 't1').map((c) => c.data)
        .filter((d) => d && !d.stickied && !GONE.has(s(d.body, 20)) && d.author !== 'AutoModerator')
        .slice(0, n).map((d) => s(d.body, 240));
    } catch { return []; } // a thread without its comments is still worth showing
  }

  // -> [{ id, sub, title, text, comments, score, top: [comment text] }]
  async function search(query, { limit = 4, comments = 3 } = {}) {
    if (!enabled) throw new Error('Reddit is not set up: add OBELISK_REDDIT_CLIENT_ID and OBELISK_REDDIT_CLIENT_SECRET to .env (see README)');
    query = s(query, 150); if (!query) throw new Error('query required');
    limit = Math.min(8, Math.max(1, Number(limit) || 4));
    const j = await api('/search', { q: query, type: 'link', sort: 'relevance', t: 'all', limit: String(Math.min(25, limit * 4)), raw_json: '1', include_over_18: 'off' });
    const posts = (j?.data?.children || []).map((c) => c?.data)
      .filter((d) => d && ID.test(d.id) && SUB.test(d.subreddit) && !d.over_18 && !d.stickied && (Number(d.num_comments) || 0) >= 3)
      .slice(0, limit);
    const out = [];
    for (const d of posts) out.push({ id: d.id, sub: d.subreddit, title: s(d.title, 120), text: s(d.selftext, 500), comments: Number(d.num_comments) || 0, score: Number(d.score) || 0, top: await topComments(d.id, comments) });
    return out;
  }

  return { enabled, search };
}

// A search result -> a thread card (validated later by sanitizeCard like any other card).
export const threadCard = (t) => ({
  kind: 'thread', title: t.title || `r/${t.sub}`, href: `https://www.reddit.com/r/${t.sub}/comments/${t.id}/`,
  summary: t.text, top: t.top, comments: `${compact(t.comments)} comments · ${compact(t.score)} points`,
});
