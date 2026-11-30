// YouTube search, done by the core (not by a model), so every video id is real.
// With OBELISK_YOUTUBE_API_KEY it uses the YouTube Data API; without one it reads the public
// results page (ytInitialData). Either way the output is validated: 11-char ids, short strings.
// The query goes to YouTube (Google); nothing else does.

const ID = /^[\w-]{11}$/;
const s = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// Results page HTML -> [{ id, title, channel, duration, views, published }]
export function parseResultsHtml(html) {
  const m = /var ytInitialData = (\{.*?\});<\/script>/s.exec(String(html));
  if (!m) return [];
  let data; try { data = JSON.parse(m[1]); } catch { return []; }
  const out = [], seen = new Set();
  (function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 40) return;
    const v = o.videoRenderer;
    if (v && ID.test(v.videoId) && !seen.has(v.videoId) && !v.upcomingEventData) {
      seen.add(v.videoId);
      out.push({ id: v.videoId, title: s(v.title?.runs?.map((r) => r.text).join(''), 120), channel: s(v.ownerText?.runs?.[0]?.text, 80), duration: s(v.lengthText?.simpleText, 12), views: s(v.viewCountText?.simpleText, 32), published: s(v.publishedTimeText?.simpleText, 24) });
    }
    for (const k in o) walk(o[k], depth + 1);
  })(data, 0);
  return out;
}

const isoDuration = (d) => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(d)); if (!m) return '';
  const [h, mi, se] = [m[1], m[2], m[3]].map((x) => Number(x || 0));
  return h ? `${h}:${String(mi).padStart(2, '0')}:${String(se).padStart(2, '0')}` : `${mi}:${String(se).padStart(2, '0')}`;
};
const compact = (n) => new Intl.NumberFormat('en', { notation: 'compact' }).format(Number(n));

async function viaApi(query, limit, key, fetchImpl, signal) {
  const q = new URLSearchParams({ part: 'snippet', type: 'video', maxResults: String(limit), q: query, key, safeSearch: 'moderate' });
  const r = await fetchImpl(`https://www.googleapis.com/youtube/v3/search?${q}`, { signal });
  if (!r.ok) throw new Error(`YouTube API ${r.status}`);
  const items = ((await r.json()).items || []).filter((i) => ID.test(i?.id?.videoId));
  if (!items.length) return [];
  const d = await fetchImpl(`https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({ part: 'contentDetails,statistics', id: items.map((i) => i.id.videoId).join(','), key })}`, { signal }).then((x) => (x.ok ? x.json() : {})).catch(() => ({}));
  const extra = new Map((d.items || []).map((v) => [v.id, v]));
  return items.map((i) => {
    const e = extra.get(i.id.videoId);
    return { id: i.id.videoId, title: s(i.snippet?.title, 120), channel: s(i.snippet?.channelTitle, 80), duration: isoDuration(e?.contentDetails?.duration), views: e?.statistics?.viewCount ? `${compact(e.statistics.viewCount)} views` : '', published: s(i.snippet?.publishedAt, 10) };
  });
}

export async function searchYouTube(query, { limit = 4, apiKey = process.env.OBELISK_YOUTUBE_API_KEY || '', fetchImpl = fetch, timeoutMs = 12_000 } = {}) {
  query = s(query, 150); if (!query) throw new Error('query required');
  limit = Math.min(10, Math.max(1, Number(limit) || 4));
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    if (apiKey) return (await viaApi(query, limit, apiKey, fetchImpl, ac.signal)).slice(0, limit);
    const r = await fetchImpl(`https://www.youtube.com/results?${new URLSearchParams({ search_query: query, hl: 'en', gl: 'US' })}`, {
      signal: ac.signal, headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', cookie: 'CONSENT=YES+1; SOCS=CAI' }, // skip the EU consent interstitial
    });
    if (!r.ok) throw new Error(`YouTube ${r.status}`);
    return parseResultsHtml(await r.text()).slice(0, limit);
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? 'YouTube search timed out' : `YouTube search failed: ${err.message}`);
  } finally { clearTimeout(t); }
}

// A search result -> a video card (validated later by sanitizeCard like any other card).
export const videoCard = (v) => ({ kind: 'video', title: v.title || 'Video', href: `https://www.youtube.com/watch?v=${v.id}`, channel: v.channel, caption: [v.duration, v.views, v.published].filter(Boolean).join(' · ') });
