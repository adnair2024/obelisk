// Long-term memory: a folder of plain Markdown files the user can read and edit
// directly. Not a database. Names are validated flat slugs, so no path traversal.
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}\.md$/;
const MAX_BYTES = 200 * 1024;
export const AGENT_NOTES = 'agent-notes.md';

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
    // The brain only ever appends to one file; it never rewrites the user's notes.
    remember(text) {
      const line = `- ${new Date().toISOString().slice(0, 16).replace('T', ' ')}  ${String(text).replace(/\s+/g, ' ').trim().slice(0, 1000)}\n`;
      const p = path(AGENT_NOTES);
      if (statSync(p, { throwIfNoEntry: false })?.size > MAX_BYTES) throw new Error('agent-notes.md is full; ask the user to trim it');
      appendFileSync(p, line);
    },
    search(query, limit = 20) {
      const needle = String(query).toLowerCase().trim(); if (!needle) return [];
      const hits = [];
      for (const { name } of this.list()) {
        for (const [i, l] of readFileSync(join(dir, name), 'utf8').split('\n').entries()) {
          if (l.toLowerCase().includes(needle)) { hits.push({ name, line: i + 1, text: l.slice(0, 300) }); if (hits.length >= limit) return hits; }
        }
      }
      return hits;
    },
  };
}
