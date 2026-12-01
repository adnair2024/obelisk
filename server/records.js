// Records: the entries of a structured text file, whatever its format, so one entry can be
// found and read without the whole file.
//   json      object -> its keys; array -> its items, keyed by name/id/title (else #1, #2...)
//   csv/tsv   rows -> objects { column: value }, keyed by the first column (header row required)
//   markdown  sections -> keyed by heading, value = the section text
// Anything else (or a file that does not parse) has no records: search falls back to lines.

const MAX_ROWS = 50_000;

// RFC 4180-ish CSV: quoted fields, "" escapes, newlines inside quotes, CRLF. The delimiter is
// the one (comma, tab, semicolon, pipe) that appears most in the header line.
export function parseCsv(text) {
  const head = String(text).split(/\r?\n/, 1)[0] || '';
  const count = (ch) => head.split(ch).length - 1;
  const sep = [',', '\t', ';', '|'].reduce((best, ch) => (count(ch) > count(best) ? ch : best), ',');
  const rows = []; let row = [], field = '', quoted = false;
  const s = String(text);
  for (let i = 0; i < s.length && rows.length < MAX_ROWS; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === sep) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some((f) => f.trim() !== '')) rows.push(row); }
  return { sep, rows };
}

// CSV text -> [{ column: value }] (header row = column names; blank or repeated names get a suffix).
export function csvObjects(text) {
  const { rows } = parseCsv(text);
  if (rows.length < 2) return [];
  const seen = new Map();
  const cols = rows[0].map((h, i) => {
    let name = h.trim() || `column ${i + 1}`;
    const n = seen.get(name.toLowerCase()) || 0; seen.set(name.toLowerCase(), n + 1);
    return n ? `${name} (${n + 1})` : name;
  });
  return rows.slice(1).map((r) => Object.fromEntries(cols.map((c, i) => [c, (r[i] ?? '').trim()])));
}

const labelOf = (v, i) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) for (const k of ['name', 'id', 'title', 'key', 'label']) if (typeof v[k] === 'string' || typeof v[k] === 'number') return String(v[k]);
  return `#${i + 1}`;
};
// Unique keys: a repeated label gets " (2)", " (3)"...
const unique = (pairs) => {
  const seen = new Map();
  return pairs.map(([k, v]) => { const n = seen.get(k.toLowerCase()) || 0; seen.set(k.toLowerCase(), n + 1); return [n ? `${k} (${n + 1})` : k, v]; });
};

// -> [[key, value], ...] or null when the file has no records.
export function recordsOf(text, ftype) {
  if (ftype === 'json') {
    let v; try { v = JSON.parse(text); } catch { return null; }
    if (Array.isArray(v)) return unique(v.map((x, i) => [labelOf(x, i), x]));
    return v && typeof v === 'object' ? Object.entries(v) : null;
  }
  if (ftype === 'csv') {
    const objs = csvObjects(text);
    if (!objs.length) return null;
    const first = Object.keys(objs[0])[0];
    return unique(objs.map((o, i) => [String(o[first] || `row ${i + 1}`), o]));
  }
  if (ftype === 'markdown') {
    const out = []; let key = null, buf = [];
    const flush = () => { if (key != null && buf.join('').trim()) out.push([key, buf.join('\n').trim()]); };
    for (const line of String(text).split(/\r?\n/)) {
      const h = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      if (h) { flush(); key = h[1]; buf = []; } else if (key != null) buf.push(line);
    }
    flush();
    return out.length ? unique(out) : null;
  }
  return null;
}

// What one record is called, for messages: "key", "row", "section".
export const recordWord = (ftype) => ({ json: 'key', csv: 'row', markdown: 'section' }[ftype] || 'entry');
// One record as text.
export const recordText = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 1));
