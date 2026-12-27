// Project cards (`repo`): a GitHub repository, and/or a git project under the projects root.
//   GitHub (public API): description, stars, forks, open issues, licence, topics, languages, last
//     push, recent commits; the README's opening when there is no description.
//   Local clone (git, offline): branch, uncommitted changes, ahead/behind, commit counts.
// "My projects" are the user's pinned repos (GraphQL; needs OBELISK_GITHUB_TOKEN, any token works,
// no permissions needed) or, without a token, their most recently pushed repos (not forks).
// Config: OBELISK_GITHUB_USER (whose projects), OBELISK_GITHUB_TOKEN (optional; pinned repos,
// private repos, 5000 lookups/h instead of 60), OBELISK_GITHUB=off (never ask GitHub).
// Only the core makes these cards. Commit messages, descriptions and README text are untrusted:
// clipped here and shown as plain text by the HUD. Remote URLs lose any embedded credentials.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, statSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { listProjects, resolveProject } from './runs.js';

const exec = promisify(execFile);
const s = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const bad = (msg, code = 400) => Object.assign(new Error(msg), { code });
const NAME = /^(?!\.+$)[\w.-]{1,100}$/; // never "." or "..": they would walk the API URL
const FEATURED = 6;

const LANG = {
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript',
  py: 'Python', ipynb: 'Jupyter Notebook', lua: 'Lua', luau: 'Luau', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', rb: 'Ruby', php: 'PHP', html: 'HTML', css: 'CSS', scss: 'SCSS',
  sh: 'Shell', ps1: 'PowerShell', sql: 'SQL', vue: 'Vue', svelte: 'Svelte', dart: 'Dart', r: 'R', md: 'Markdown',
  json: 'JSON', yml: 'YAML', yaml: 'YAML', toml: 'TOML', dockerfile: 'Dockerfile',
};
const DATA_LANGS = new Set(['Markdown', 'JSON', 'YAML', 'TOML']);

// A remote URL without credentials, as an https link; github.com remotes also give owner/repo.
export function cleanRemote(url) {
  const u = String(url ?? '').trim(); if (!u) return null;
  let host, path;
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(u); // git@github.com:owner/repo.git
  if (scp) { host = scp[1]; path = scp[2]; }
  else { try { const x = new URL(u); host = x.hostname; path = x.pathname.replace(/^\/+/, ''); } catch { return null; } }
  path = path.replace(/\.git$/, '').replace(/\/+$/, '');
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(path)) return null;
  const github = host.toLowerCase() === 'github.com' && /^[\w.-]+\/[\w.-]+$/.test(path) ? { owner: path.split('/')[0], repo: path.split('/')[1] } : null;
  return { host, path, url: `https://${host}/${path}`, github };
}

// "## main...origin/main [ahead 1, behind 2]" -> { branch, upstream, ahead, behind }
export function parseBranchLine(line) {
  const m = /^## (?:No commits yet on )?(\S+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(String(line ?? '').trim());
  if (!m) return { branch: '', upstream: '', ahead: 0, behind: 0 };
  const a = /ahead (\d+)/.exec(m[3] || ''), b = /behind (\d+)/.exec(m[3] || '');
  return { branch: m[1] === 'HEAD' ? 'detached' : m[1], upstream: m[2] || '', ahead: a ? +a[1] : 0, behind: b ? +b[1] : 0 };
}

// The README's first real paragraph as one plain line (no headings, badges, HTML or link syntax).
export function readmeIntro(text) {
  const paras = String(text ?? '').replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '').split(/\n\s*\n/);
  for (const p of paras) {
    const t = p.split('\n').filter((l) => !/^\s*(#|!\[|\[!\[|<|---|===|\||```|>\s*\[!)/.test(l)).join(' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`>#]+/g, '').replace(/\s+/g, ' ').trim();
    if (t.length >= 20) return t.slice(0, 280);
  }
  return '';
}

// { language: bytes } -> [{ label, value 0..1 }] top 5 (data formats only when there is no code)
export function topLanguages(bytes) {
  let list = Object.entries(bytes || {}).filter(([, b]) => +b > 0);
  const code = list.filter(([l]) => !DATA_LANGS.has(l));
  if (code.length) list = code;
  const total = list.reduce((t, [, b]) => t + +b, 0); if (!total) return [];
  return list.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([label, b]) => ({ label: s(label, 30), value: Math.round((+b / total) * 1000) / 1000 })).filter((x) => x.value >= 0.01); // under 1% is noise
}
export function localLanguages(files) { // [{ path, size }] -> same shape, by bytes of tracked files
  const bytes = {};
  for (const f of files) {
    const ext = basename(f.path).toLowerCase() === 'dockerfile' ? 'dockerfile' : extname(f.path).slice(1).toLowerCase();
    if (LANG[ext]) bytes[LANG[ext]] = (bytes[LANG[ext]] || 0) + f.size;
  }
  return topLanguages(bytes);
}

export function createProjects({ projectsRoot, user = process.env.OBELISK_GITHUB_USER || '', token = process.env.OBELISK_GITHUB_TOKEN || '', github = !/^(off|false|0|no)$/i.test(process.env.OBELISK_GITHUB || ''), fetchImpl = fetch, now = () => Date.now() }) {
  user = NAME.test(user) ? user : '';
  const cache = new Map(); // url -> { at, value } (10 min: GitHub allows 60 lookups an hour without a token)
  const git = async (dir, args) => (await exec('git', ['-C', dir, ...args], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true })).stdout;
  const headers = (extra = {}) => ({ accept: 'application/vnd.github+json', 'user-agent': 'obelisk-hud', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra });

  async function gh(path, { raw = false, method = 'GET', body } = {}) {
    if (!github) throw bad('GitHub lookups are off (OBELISK_GITHUB=off)');
    const key = `${method} ${path} ${body ? JSON.stringify(body) : ''}`, hit = cache.get(key);
    if (hit && now() - hit.at < 10 * 60_000) return hit.value;
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 10_000);
    try {
      const r = await fetchImpl(`https://api.github.com${path}`, { method, signal: ac.signal, headers: headers(raw ? { accept: 'application/vnd.github.raw+json' } : body ? { 'content-type': 'application/json' } : {}), ...(body ? { body: JSON.stringify(body) } : {}) });
      if (r.status === 404) throw bad('not found on GitHub (a private repo needs OBELISK_GITHUB_TOKEN)', 404);
      if (r.status === 403 || r.status === 429) throw bad(token ? 'GitHub rate limit reached; try again later' : 'GitHub rate limit reached (60 lookups an hour without OBELISK_GITHUB_TOKEN); try again later', 429);
      if (r.status === 401) throw bad('GitHub refused OBELISK_GITHUB_TOKEN', 401);
      if (!r.ok) throw bad(`GitHub ${r.status}`, 502);
      const value = raw ? await r.text() : await r.json();
      cache.set(key, { at: now(), value });
      return value;
    } catch (err) {
      if (err.code) throw err;
      throw bad(err.name === 'AbortError' ? 'GitHub timed out' : 'GitHub unreachable', 504);
    } finally { clearTimeout(t); }
  }

  const locals = () => listProjects(projectsRoot);
  async function localRemote(name) { try { return cleanRemote(await git(resolveProject(projectsRoot, name), ['remote', 'get-url', 'origin'])); } catch { return null; } }

  // "odyssey", "adnair2024/bulwark", "https://github.com/x/y" -> { owner, repo, local }
  async function resolve(ref) {
    const r = String(ref ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
    if (!r) throw bad('which project?');
    let owner = '', repo = r;
    if (r.includes('/')) { [owner, repo] = r.split('/'); if (!NAME.test(owner) || !NAME.test(repo)) throw bad(`"${s(r, 60)}" is not a repo name`); }
    else if (!NAME.test(repo)) throw bad(`"${s(r, 60)}" is not a repo name`);
    // a local project with that name (or whose remote is that repo)
    let local = locals().find((n) => n.toLowerCase() === repo.toLowerCase()) || null;
    if (local && !owner) { const rem = await localRemote(local); if (rem?.github) ({ owner, repo } = rem.github); }
    if (!owner && user && github) { // one of the user's repos, matched case-insensitively
      try { const list = await myRepos(); const hit = list.find((x) => x.name.toLowerCase() === repo.toLowerCase()); if (hit) { owner = hit.owner; repo = hit.name; } } catch { /* fall through */ }
    }
    if (!owner && !local) throw bad(user ? `no project "${s(r, 60)}" (not one of ${user}'s repos, nor a local project)` : `no local project "${s(r, 60)}"; set OBELISK_GITHUB_USER to show GitHub repos`, 404);
    if (owner && !local) for (const n of locals()) { const rem = await localRemote(n); if (rem?.github && rem.github.owner.toLowerCase() === owner.toLowerCase() && rem.github.repo.toLowerCase() === repo.toLowerCase()) { local = n; break; } }
    return { owner, repo, local };
  }

  // The user's own repos, most recently pushed first: [{ owner, name, fork }]
  async function myRepos() {
    if (!user) throw bad('set OBELISK_GITHUB_USER to your GitHub username');
    const list = await gh(`/users/${encodeURIComponent(user)}/repos?sort=pushed&per_page=100&type=owner`);
    return (Array.isArray(list) ? list : []).map((x) => ({ owner: x.owner?.login || user, name: x.name, fork: !!x.fork, archived: !!x.archived }));
  }

  // "My projects": pinned repos (needs a token), else the most recently pushed own, non-fork repos.
  async function featured() {
    if (!user || !github) return { source: 'local', refs: locals() };
    if (token) {
      try {
        const q = 'query($login:String!){user(login:$login){pinnedItems(first:6,types:REPOSITORY){nodes{... on Repository{name owner{login}}}}}}';
        const j = await gh('/graphql', { method: 'POST', body: { query: q, variables: { login: user } } });
        const nodes = j?.data?.user?.pinnedItems?.nodes || [];
        if (nodes.length) return { source: 'pinned', refs: nodes.filter((n) => n?.name).map((n) => `${n.owner?.login || user}/${n.name}`) };
      } catch { /* fall back to recent */ }
    }
    const list = (await myRepos()).filter((x) => !x.fork && !x.archived).slice(0, FEATURED);
    return { source: 'recent', refs: list.map((x) => `${x.owner}/${x.name}`) };
  }

  async function githubPart(owner, repo) {
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const meta = await gh(base);
    const [langs, commits] = await Promise.all([gh(`${base}/languages`).catch(() => ({})), gh(`${base}/commits?per_page=15`).catch(() => [])]);
    let readme = '';
    if (!meta.description) readme = readmeIntro(String(await gh(`${base}/readme`, { raw: true }).catch(() => '')).slice(0, 20_000));
    return {
      url: `https://github.com/${s(meta.full_name || `${owner}/${repo}`, 140)}`,
      stars: +meta.stargazers_count || 0, forks: +meta.forks_count || 0, issues: +meta.open_issues_count || 0,
      description: s(meta.description, 220) || readme, license: s(meta.license?.spdx_id && meta.license.spdx_id !== 'NOASSERTION' ? meta.license.spdx_id : '', 30),
      topics: (Array.isArray(meta.topics) ? meta.topics : []).slice(0, 5).map((x) => s(x, 30)), private: !!meta.private, fork: !!meta.fork, archived: !!meta.archived,
      branch: s(meta.default_branch, 60), pushed_at: Date.parse(meta.pushed_at) || 0, homepage: /^https?:\/\//.test(meta.homepage || '') ? s(meta.homepage, 200) : '',
      langs: topLanguages(langs),
      recent: (Array.isArray(commits) ? commits : []).filter((c) => !(c.parents?.length > 1) && !/^Merge (pull request|branch|remote-tracking)/.test(c.commit?.message || '')).slice(0, 5).map((c) => ({ hash: s(c.sha, 7), at: Date.parse(c.commit?.author?.date) || 0, author: s(c.commit?.author?.name || c.author?.login, 40), msg: s(String(c.commit?.message || '').split('\n')[0], 120) })),
    };
  }

  async function localPart(name) {
    const dir = resolveProject(projectsRoot, name);
    const [status, log, total, week, ls] = await Promise.all([
      git(dir, ['status', '--porcelain=v1', '-b']).catch(() => ''),
      git(dir, ['log', '-n', '5', '--no-merges', '--format=%h%x09%ct%x09%an%x09%s']).catch(() => ''),
      git(dir, ['rev-list', '--count', 'HEAD']).catch(() => '0'),
      git(dir, ['rev-list', '--count', '--since=7.days', 'HEAD']).catch(() => '0'),
      git(dir, ['ls-files', '-z']).catch(() => ''),
    ]);
    const lines = status.split('\n').filter(Boolean), br = parseBranchLine(lines[0]);
    const files = ls.split('\0').filter(Boolean).slice(0, 20_000).map((p) => { try { return { path: p, size: statSync(join(dir, p)).size }; } catch { return { path: p, size: 0 }; } });
    let readme = '';
    for (const r of ['README.md', 'readme.md', 'README', 'README.txt']) { try { readme = readmeIntro(readFileSync(join(dir, r), 'utf8').slice(0, 20_000)); if (readme) break; } catch { /* next */ } }
    return {
      name, branch: s(br.branch, 60), ahead: br.ahead, behind: br.behind, changed: lines.length - 1 < 0 ? 0 : lines.length - 1,
      commits_total: +String(total).trim() || 0, commits_week: +String(week).trim() || 0, readme, langs: localLanguages(files),
      recent: log.split('\n').filter(Boolean).map((l) => { const [hash, ct, author, ...msg] = l.split('\t'); return { hash: s(hash, 7), at: (+ct || 0) * 1000, author: s(author, 40), msg: s(msg.join('\t'), 120) }; }),
    };
  }

  const cardId = (owner, repo) => `repo-${`${owner ? `${owner}-` : ''}${repo}`.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').slice(0, 59)}`;
  // A repo card for one project. GitHub problems are shown on the card, not thrown, when there is
  // still a local clone to show.
  async function card(ref) {
    const { owner, repo, local } = await resolve(ref);
    let remote = null, ghErr = '';
    if (owner) { try { remote = await githubPart(owner, repo); } catch (err) { if (!local) throw err; ghErr = err.message; } }
    const loc = local ? await localPart(local) : null;
    return {
      id: cardId(owner && (!user || owner.toLowerCase() !== user.toLowerCase()) ? owner : '', repo), kind: 'repo', title: s(repo, 80),
      ref: owner ? `${owner}/${repo}` : local, owner: s(owner, 60),
      github: remote, github_error: ghErr, local: loc,
      description: remote?.description || loc?.readme || '',
      langs: remote?.langs?.length ? remote.langs : loc?.langs || [],
      recent: remote?.recent?.length ? remote.recent : loc?.recent || [],
      updated_at: now(),
    };
  }

  // One line per project for the brain: facts it can answer from (all of it untrusted text).
  function summary(c) {
    const g = c.github, l = c.local;
    return [`${c.ref}${c.description ? ` - ${c.description}` : ''}`,
      g ? `GitHub: ${g.stars} stars, ${g.forks} forks, ${g.issues} open issues${g.license ? `, ${g.license}` : ''}${g.pushed_at ? `, last push ${new Date(g.pushed_at).toISOString().slice(0, 10)}` : ''}` : c.github_error ? `GitHub: ${c.github_error}` : '',
      l ? `local clone: ${l.branch}${l.ahead || l.behind ? ` (ahead ${l.ahead}, behind ${l.behind})` : ''}, ${l.changed ? `${l.changed} uncommitted change(s)` : 'clean'}, ${l.commits_week} commits this week` : '',
      c.langs.length ? `languages: ${c.langs.map((x) => `${x.label} ${Math.round(x.value * 100)}%`).join(', ')}` : '',
      c.recent[0] ? `last commit: "${c.recent[0].msg}"` : ''].filter(Boolean).join('; ');
  }

  return { user, hasToken: !!token, locals, myRepos, featured, card, summary, cardId, resolve };
}
