// Single-series charts for research cards: horizontal bars or a line.
// One measure per chart, so no legend (the card title names it). Marks use the board's
// accent (--tone); every label and value uses text inks. Only the extremes are labelled
// on the chart; each mark has a hover/tap tooltip, and the expanded view adds a table.

const SVG = 'http://www.w3.org/2000/svg';
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (tag, attrs, text) => { const e = document.createElementNS(SVG, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; return e; };

export function fmtValue(v, unit = '') {
  const n = new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.abs(v) < 10 ? 2 : 1, notation: Math.abs(v) >= 1e5 ? 'compact' : 'standard' }).format(v);
  return unit ? (/^[%°]/.test(unit) ? `${n}${unit}` : `${n} ${unit}`) : n;
}

export function renderChart(card, body, full = false) {
  const wrap = el('div', `chart chart-${card.chart}`);
  const tip = el('div', 'chart-tip'); tip.hidden = true;
  const show = (text, xPct, yPct) => { tip.textContent = text; tip.hidden = false; tip.style.setProperty('--x', `${xPct}%`); tip.style.setProperty('--y', `${yPct}%`); };
  const hide = () => { tip.hidden = true; };
  (card.chart === 'line' ? line : bars)(card, wrap, show, hide, full);
  wrap.append(tip);
  wrap.addEventListener('pointerleave', hide);
  body.append(wrap);
  if (full) {
    const t = el('table', 'chart-table');
    const head = el('tr'); head.append(el('th', '', 'Label'), el('th', '', card.unit ? `Value (${card.unit})` : 'Value')); t.append(head);
    for (const p of card.points) { const r = el('tr'); r.append(el('td', '', p.label), el('td', '', fmtValue(p.value))); t.append(r); }
    body.append(t);
  }
}

function bars(card, wrap, show, hide) {
  const vals = card.points.map((p) => p.value);
  const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals), span = hi - lo || 1;
  const top = vals.indexOf(Math.max(...vals));
  card.points.forEach((p, i) => {
    const row = el('div', 'cb-row');
    const track = el('div', 'cb-track'), bar = el('div', `cb-bar${p.value < 0 ? ' neg' : ''}`);
    bar.style.setProperty('--l', `${((Math.min(p.value, 0) - lo) / span) * 100}%`);
    bar.style.setProperty('--w', `${Math.max(0.5, (Math.abs(p.value) / span) * 100)}%`);
    track.append(bar);
    if (i === top) track.append(el('span', 'cb-val', fmtValue(p.value, card.unit)));
    row.append(el('span', 'cb-label', p.label), track);
    const tell = () => show(`${p.label}: ${fmtValue(p.value, card.unit)}`, 50, ((i + 0.5) / card.points.length) * 100);
    row.addEventListener('pointerenter', tell); row.addEventListener('click', tell);
    wrap.append(row);
  });
  wrap.addEventListener('pointerleave', hide);
}

function line(card, wrap, show, hide, full) {
  const W = full ? 520 : 240, H = full ? 220 : 130, pl = full ? 46 : 34, pr = full ? 56 : 40, pt = 14, pb = 20;
  const vals = card.points.map((p) => p.value);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo || Math.abs(hi) || 1) * 0.12; lo -= pad; hi += pad;
  const x = (i) => pl + (i / (card.points.length - 1)) * (W - pl - pr);
  const y = (v) => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'cl-svg', role: 'img', 'aria-label': `${card.title}: line chart, ${card.points.length} points` });
  // recessive grid: min, middle and max of the data, labelled at the left
  const [mn, mx] = [Math.min(...vals), Math.max(...vals)];
  for (const v of [...new Set([mn, (mn + mx) / 2, mx])]) {
    root.append(svg('line', { x1: pl, x2: W - pr, y1: y(v), y2: y(v), class: 'cl-grid' }));
    root.append(svg('text', { x: pl - 6, y: y(v) + 3.5, class: 'cl-axis', 'text-anchor': 'end' }, fmtValue(v)));
  }
  const n = card.points.length, idx = [...new Set([0, n > 4 ? Math.floor((n - 1) / 2) : -1, n - 1])].filter((i) => i >= 0);
  for (const i of idx) root.append(svg('text', { x: x(i), y: H - 5, class: 'cl-axis', 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle' }, card.points[i].label));
  root.append(svg('polyline', { points: card.points.map((p, i) => `${x(i)},${y(p.value)}`).join(' '), class: 'cl-line' }));
  card.points.forEach((p, i) => { if (n <= 12 || i === n - 1) root.append(svg('circle', { cx: x(i), cy: y(p.value), r: 4, class: 'cl-dot' })); });
  // direct labels: the latest value, and the peak if it is elsewhere
  const peak = vals.indexOf(mx);
  root.append(svg('text', { x: x(n - 1) + 7, y: y(vals[n - 1]) + 3.5, class: 'cl-val' }, fmtValue(vals[n - 1], card.unit)));
  if (peak !== n - 1) root.append(svg('text', { x: x(peak), y: y(mx) - 8, class: 'cl-val', 'text-anchor': 'middle' }, fmtValue(mx, card.unit)));
  // crosshair + tooltip on the nearest point
  const cross = svg('line', { y1: pt, y2: H - pb, class: 'cl-cross', visibility: 'hidden' });
  const ring = svg('circle', { r: 5, class: 'cl-hot', visibility: 'hidden' });
  root.append(cross, ring);
  const hit = svg('rect', { x: pl, y: 0, width: W - pl - pr, height: H, class: 'cl-hit' });
  const near = (e) => {
    const r = root.getBoundingClientRect(); const vx = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(n - 1, Math.round(((vx - pl) / (W - pl - pr)) * (n - 1))));
    const p = card.points[i];
    for (const [a, v] of [['x1', x(i)], ['x2', x(i)]]) cross.setAttribute(a, v);
    ring.setAttribute('cx', x(i)); ring.setAttribute('cy', y(p.value));
    cross.setAttribute('visibility', 'visible'); ring.setAttribute('visibility', 'visible');
    show(`${p.label}: ${fmtValue(p.value, card.unit)}`, (x(i) / W) * 100, (y(p.value) / H) * 100);
  };
  hit.addEventListener('pointermove', near); hit.addEventListener('click', near);
  root.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); ring.setAttribute('visibility', 'hidden'); hide(); });
  root.append(hit);
  wrap.append(root);
}
