// Markdown for chat replies, built from DOM nodes and text only (never innerHTML): replies can
// quote web pages, email or files, so nothing in them can become markup or script. Covers what
// models write: headings, **bold**, *italic*, ~~strike~~, `code`, fenced code, lists (nested),
// > quotes, tables, --- rules and links (http/https only, opened in a new tab).

const h = (tag, cls) => { const n = document.createElement(tag); if (cls) n.className = cls; return n; };
const safeHref = (u) => { try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : ''; } catch { return ''; } };

// Inline: code spans first (their insides are literal), then links, bold, italic, strike, bare URLs.
const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\[([^\]\n]+)\]\((\S+?)(?:\s+"[^"]*")?\)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([^*\n]*?[^\s*])\*|(?<![\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]])/g;
function inline(parent, text) {
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1]) { const c = h('code', 'md-code'); c.textContent = m[2].replace(/^ (.*) $/, '$1'); parent.append(c); }
    else if (m[3] != null) {
      const href = safeHref(m[4]);
      if (!href) { parent.append(m[0]); continue; }
      const a = h('a', 'md-link'); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; inline(a, m[3]); parent.append(a);
    } else if (m[5] != null || m[6] != null) { const b = h('strong'); inline(b, m[5] ?? m[6]); parent.append(b); }
    else if (m[7] != null) { const s = h('s'); inline(s, m[7]); parent.append(s); }
    else if (m[8] != null || m[9] != null) { const i = h('em'); inline(i, m[8] ?? m[9]); parent.append(i); }
    else if (m[10]) { const a = h('a', 'md-link'); a.href = m[10]; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = m[10]; parent.append(a); }
  }
  if (last < text.length) parent.append(text.slice(last));
}
// Lines of one paragraph: single newlines stay as line breaks (chat text is written that way).
function para(lines) {
  const p = h('p', 'md-p');
  lines.forEach((l, i) => { if (i) p.append(h('br')); inline(p, l); });
  return p;
}

const FENCE = /^\s{0,3}(```+|~~~+)\s*([\w+-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ROW = /^\s*\|?(.+?)\|?\s*$/;
const SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (line) => ROW.exec(line)[1].split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

// A run of list lines -> nested <ul>/<ol> by indentation.
function list(items) {
  const root = { el: null, indent: -1, children: [] };
  const stack = [root];
  for (const it of items) {
    while (stack.length > 1 && it.indent <= stack.at(-1).indent) stack.pop();
    const node = { ...it, children: [] };
    stack.at(-1).children.push(node); stack.push(node);
  }
  const build = (nodes) => {
    const ordered = /\d/.test(nodes[0].marker);
    const l = h(ordered ? 'ol' : 'ul', 'md-list');
    if (ordered) { const n = parseInt(nodes[0].marker, 10); if (n > 1) l.start = n; }
    for (const n of nodes) {
      const li = h('li');
      const task = /^\[([ xX])\]\s+(.*)$/.exec(n.text);
      if (task) { li.className = `md-task${task[1] !== ' ' ? ' done' : ''}`; li.append(task[1] !== ' ' ? '☑ ' : '☐ '); inline(li, task[2]); }
      else inline(li, n.text);
      for (const extra of n.more) { li.append(h('br')); inline(li, extra); }
      if (n.children.length) li.append(build(n.children));
      l.append(li);
    }
    return l;
  };
  return build(root.children);
}

export function renderMarkdown(text) {
  const out = document.createDocumentFragment();
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let buf = [];
  const flush = () => { if (buf.length) { out.append(para(buf)); buf = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = FENCE.exec(line))) { // fenced code; an unclosed fence (still streaming) runs to the end
      flush();
      const body = [];
      for (i++; i < lines.length && !(FENCE.exec(lines[i]) && lines[i].trim().startsWith(m[1][0].repeat(3))); i++) body.push(lines[i]);
      const pre = h('pre', 'md-pre'), code = h('code'); code.textContent = body.join('\n');
      if (m[2]) pre.dataset.lang = m[2];
      pre.append(code); out.append(pre);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if ((m = HEADING.exec(line))) { flush(); const el = h('div', `md-h md-h${m[1].length}`); inline(el, m[2]); out.append(el); continue; }
    if (RULE.test(line)) { flush(); out.append(h('hr', 'md-hr')); continue; }
    if (QUOTE.test(line)) {
      flush();
      const inner = [];
      for (; i < lines.length && (m = QUOTE.exec(lines[i])); i++) inner.push(m[1]);
      i--;
      const q = h('blockquote', 'md-quote'); q.append(renderMarkdown(inner.join('\n'))); out.append(q);
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && SEP.test(lines[i + 1])) { // table: header, separator, rows
      flush();
      const t = h('table', 'md-table'), head = h('tr');
      for (const c of cells(line)) { const th = h('th'); inline(th, c); head.append(th); }
      const thead = h('thead'); thead.append(head); t.append(thead);
      const tbody = h('tbody');
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) {
        const tr = h('tr'); for (const c of cells(lines[i])) { const td = h('td'); inline(td, c); tr.append(td); } tbody.append(tr);
      }
      i--;
      t.append(tbody);
      const wrap = h('div', 'md-table-wrap'); wrap.append(t); out.append(wrap);
      continue;
    }
    if (ITEM.test(line)) { // a list: items, their continuation lines and nested items
      flush();
      const items = [];
      for (; i < lines.length; i++) {
        const l = lines[i];
        if ((m = ITEM.exec(l))) { items.push({ indent: m[1].replace(/\t/g, '    ').length, marker: m[2], text: m[3], more: [] }); continue; }
        if (l.trim() && /^\s+\S/.test(l) && items.length) { items.at(-1).more.push(l.trim()); continue; }
        if (!l.trim() && i + 1 < lines.length && ITEM.test(lines[i + 1])) continue; // a blank line between items
        break;
      }
      i--;
      out.append(list(items));
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}
