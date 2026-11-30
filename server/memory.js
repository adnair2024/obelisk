// Long-term memory: a folder of plain Markdown files the user can read and edit
// directly. Not a database. Names are validated flat slugs, so no path traversal.
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync, appendFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}\.md$/;
const MAX_BYTES = 200 * 1024;
// Convention: many tiny files named <area>-<keyword>.md (people-alex.md, pref-coffee.md).
// The assistant may only create/append files with the ai- prefix, capped small, so it
// cannot rewrite the user's notes and a bad "remember this" stays in clearly-marked files.
export const AI_PREFIX = 'ai-';
export const AI_MAX_BYTES = 2048;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const titleOf = (text) => (text.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '').slice(0, 70);

export function createMemory(dir) {
  mkdirSync(dir, { recursive: true });
  const path = (name) => { if (!NAME_RE.test(name)) throw new Error('invalid memory name (use lowercase a-z 0-9 . _ - and end in .md)'); return join(dir, name); };

  return {
    list() {
      return readdirSync(dir).filter((n) => NAME_RE.test(n)).map((name) => {
        const s = statSync(join(dir, name));
        return { name, size: s.size, mtime: s.mtimeMs };
      }).sort((a, b) => b.mtime - a.mtime);
    },
    read(name) { return readFileSync(path(name), 'utf8'); },
    write(name, content) {
      const text = String(content);
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('memory file too large');
      const p = path(name), tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, text); renameSync(tmp, p);
    },
    remove(name) { rmSync(path(name), { force: true }); },
    // One-line title (first non-empty line) per file, so the assistant can choose without reading.
    index({ prefix = '', limit = 100 } = {}) {
      const all = this.list().filter((f) => f.name.startsWith(String(prefix)));
      const files = all.slice(0, limit).map((f) => {
        let head = '';
        try { const fd = openSync(join(dir, f.name), 'r'); const b = Buffer.alloc(256); const n = readSync(fd, b, 0, 256, 0); closeSync(fd); head = b.toString('utf8', 0, n); } catch { /* unreadable */ }
        return { name: f.name, title: titleOf(head), bytes: f.size };
      });
      return { total: all.length, files };
    },
    // The assistant's only write path: one short fact into ai-<topic>.md, size-capped.
    remember(text, topic = 'notes') {
      const s = slug(topic); if (!s) throw new Error('topic must contain letters or digits');
      const name = `${AI_PREFIX}${s}.md`, p = path(name);
      const size = statSync(p, { throwIfNoEntry: false })?.size || 0;
      const fact = `- ${new Date().toISOString().slice(0, 10)}  ${String(text).replace(/\s+/g, ' ').trim().slice(0, 500)}\n`;
      const header = size ? '' : `# ${s.replace(/-/g, ' ')}\n`;
      if (size + Buffer.byteLength(header + fact) > AI_MAX_BYTES) throw new Error(`${name} is full (${AI_MAX_BYTES} bytes). Use a more specific topic to start a new small file.`);
      appendFileSync(p, header + fact);
      return name;
    },
    // Names and titles match first (cheap, high signal), then file contents.
    search(query, limit = 12) {
      const needle = String(query).toLowerCase().trim(); if (!needle) return [];
      const hits = [];
      const files = this.index({ limit: 1000 }).files;
      for (const f of files) if (f.name.toLowerCase().includes(needle) || f.title.toLowerCase().includes(needle)) { hits.push({ name: f.name, line: 0, text: f.title }); if (hits.length >= limit) return hits; }
      const named = new Set(hits.map((h) => h.name));
      for (const { name } of files) {
        if (named.has(name)) continue;
        for (const [i, l] of readFileSync(join(dir, name), 'utf8').split('\n').entries()) {
          if (l.toLowerCase().includes(needle)) { hits.push({ name, line: i + 1, text: l.slice(0, 160) }); if (hits.length >= limit) return hits; }
        }
      }
      return hits;
    },
  };
}
