// Uploaded files: text files the user drops on a board. Each file is one card (kind `file`).
// The bytes live in <dataDir>/files/<card id>; the card carries the name, type, size, a
// one-line summary and a short preview, so boards render without fetching the file.
//
//   file  { name, ext, ftype, size, lines, summary, preview }
//         ftype: json | markdown | csv | yaml | xml | html | code | config | text
//
// Contents are untrusted data: never served as a page (the API returns them inside JSON and
// the HUD shows them as plain text), and the brain reads them as data. Removing the card
// deletes the file. Only uploads create file cards; a model cannot make or overwrite one.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_FILE = 1024 * 1024; // 1 MB
const MAX_FILES = 200, PREVIEW = 700, NAME_LEN = 80;
const TYPES = {
  json: 'json', md: 'markdown', markdown: 'markdown', csv: 'csv', tsv: 'csv', yaml: 'yaml', yml: 'yaml',
  xml: 'xml', svg: 'xml', html: 'html', htm: 'html', toml: 'config', ini: 'config', cfg: 'config', conf: 'config',
  js: 'code', mjs: 'code', cjs: 'code', ts: 'code', tsx: 'code', jsx: 'code', py: 'code', rb: 'code', go: 'code',
  rs: 'code', java: 'code', c: 'code', h: 'code', cpp: 'code', cs: 'code', css: 'code', sh: 'code', ps1: 'code', sql: 'code',
};
export const FILE_ID = /^file-[0-9a-f]{8}$/;

const bad = (msg, code = 400) => Object.assign(new Error(msg), { code });

// A display name: the last path segment, no control characters, at most 80 chars.
export function cleanFileName(v) {
  const base = String(v ?? '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return base.slice(0, NAME_LEN);
}
const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,10})$/.exec(name); return m ? m[1].toLowerCase() : ''; };

// UTF-8 text with no NUL bytes, or an error: binary files are refused.
export function decodeText(buf) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw bad('only text files (UTF-8) can be uploaded'); }
  if (text.includes('\u0000')) throw bad('only text files (UTF-8) can be uploaded');
  return text.replace(/^﻿/, '');
}

// Summary and preview for a file card: what kind of data it is at a glance.
export function describeText(text, ftype) {
  const lines = text ? text.split(/\r?\n/).length - (/\r?\n$/.test(text) ? 1 : 0) : 0; // a final newline ends a line, it does not start one
  let summary = '', preview = text;
  if (ftype === 'json') {
    try {
      const v = JSON.parse(text);
      preview = JSON.stringify(v, null, 2);
      if (Array.isArray(v)) summary = `array · ${v.length} item${v.length === 1 ? '' : 's'}`;
      else if (v && typeof v === 'object') { const k = Object.keys(v); summary = `object · ${k.length} key${k.length === 1 ? '' : 's'}${k.length ? `: ${k.slice(0, 4).join(', ')}${k.length > 4 ? ', …' : ''}` : ''}`; }
      else summary = typeof v;
    } catch { summary = 'not valid JSON'; }
  } else if (ftype === 'markdown') {
    const h = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/m.exec(text);
    if (h) summary = h[1];
  } else if (ftype === 'csv') {
    const rows = text.split(/\r?\n/).filter((l) => l.trim());
    const sep = text.includes('\t') && !text.includes(',') ? '\t' : ',';
    if (rows.length) summary = `${Math.max(0, rows.length - 1)} row${rows.length === 2 ? '' : 's'} · ${rows[0].split(sep).length} columns: ${rows[0].split(sep).slice(0, 4).map((s) => s.trim()).join(', ')}`;
  }
  return { lines, summary: summary.slice(0, 160), preview: preview.slice(0, PREVIEW) };
}

export function createFiles({ dataDir, state, emit, boards }) {
  const dir = join(dataDir, 'files');
  mkdirSync(dir, { recursive: true });
  const isFileCard = (c) => c?.kind === 'file';
  const all = () => Object.values(state.cards).filter(isFileCard);
  const pathOf = (id) => { if (!FILE_ID.test(id)) throw bad('no such file', 404); return join(dir, id); };

  // Files whose card is gone (removed while the core was down, or a crash mid-upload).
  for (const f of readdirSync(dir)) if (!isFileCard(state.cards[f])) rmSync(join(dir, f), { force: true });

  // By card id, or by name (any case) when that is unique.
  function find(ref) {
    const r = String(ref ?? '').trim(); if (!r) throw bad('file required');
    if (isFileCard(state.cards[r])) return state.cards[r];
    const hits = all().filter((c) => c.name.toLowerCase() === r.toLowerCase());
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw bad(`several files are called "${r}"; use the id: ${hits.map((c) => c.id).join(', ')}`);
    throw bad(`no file "${r}". Files: ${all().map((c) => `${c.id} ${c.name}`).join('; ') || 'none'}`, 404);
  }

  return {
    find, all, isFileCard,
    upload({ name, bytes, board }) {
      const n = cleanFileName(name); if (!n) throw bad('file name required');
      if (bytes.length > MAX_FILE) throw bad('files can be at most 1 MB', 413);
      if (all().length >= MAX_FILES) throw bad(`at most ${MAX_FILES} files; remove some first`);
      const text = decodeText(bytes);
      const ext = extOf(n), ftype = TYPES[ext] || 'text';
      const id = `file-${randomUUID().slice(0, 8)}`;
      writeFileSync(pathOf(id), text);
      const card = { id, kind: 'file', title: n, name: n, ext, ftype, size: Buffer.byteLength(text), ...describeText(text, ftype), board: boards.target(board, id) };
      emit({ type: 'card', card });
      return card;
    },
    read(ref) { const c = find(ref); return { card: c, text: readFileSync(pathOf(c.id), 'utf8') }; },
    // Called when a file card is removed (by the user, the brain, or with its board).
    forget(id) { if (FILE_ID.test(id)) rmSync(join(dir, id), { force: true }); },
  };
}
