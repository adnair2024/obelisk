// The orb: a particle sphere on a plain 2D canvas (no dependencies). Colour is the
// answering model's (--orb); states change spin and how hard it pulses. setLevel(0..1) drives it from
// the microphone (listening) or a speech envelope (speaking).
const N = 460;

export function createOrb(canvas, { fps = 0, size = 0.34 } = {}) {
  const ctx = canvas.getContext('2d');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Fibonacci sphere + each point's 3 nearest neighbours, computed once.
  const pts = [];
  for (let i = 0; i < N; i++) { const y = 1 - (2 * (i + 0.5)) / N, r = Math.sqrt(1 - y * y), th = i * 2.399963; pts.push([Math.cos(th) * r, y, Math.sin(th) * r]); }
  const edges = [];
  for (let i = 0; i < N; i++) {
    const d = [];
    for (let j = 0; j < N; j++) if (j !== i) { const dx = pts[i][0] - pts[j][0], dy = pts[i][1] - pts[j][1], dz = pts[i][2] - pts[j][2]; d.push([dx * dx + dy * dy + dz * dz, j]); }
    d.sort((a, b) => a[0] - b[0]);
    for (let k = 0; k < 3; k++) if (i < d[k][1]) edges.push([i, d[k][1]]);
  }
  const phase = pts.map(() => Math.random() * 6.28);
  const proj = new Float32Array(N * 3);

  let yaw = 0, yawTarget = 0; // view angle: turns with a ring board
  let lastBrain, state = 'idle', level = 0, smooth = 0, spin = 0, t = 0, raf = 0, color = '#c9973f', frame = 0, w = 0, h = 0, visible = true;
  const P = {
    idle:      { spin: 0.12, pulse: 0.03, jitter: 0.01, alpha: 0.80, lines: 0.20 },
    listening: { spin: 0.20, pulse: 0.20, jitter: 0.02, alpha: 0.85, lines: 0.16 },
    thinking:  { spin: 0.90, pulse: 0.05, jitter: 0.07, alpha: 0.75, lines: 0.22 },
    speaking:  { spin: 0.30, pulse: 0.24, jitter: 0.03, alpha: 0.90, lines: 0.20 },
  };

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2), r = canvas.getBoundingClientRect();
    w = Math.max(1, r.width); h = Math.max(1, r.height);
    canvas.width = w * dpr; canvas.height = h * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  const ro = new ResizeObserver(resize); ro.observe(canvas); resize();
  const io = new IntersectionObserver((e) => { visible = e[0].isIntersecting; if (visible && !raf) raf = requestAnimationFrame(draw); }); io.observe(canvas);

  function draw(now) {
    raf = 0;
    if (!visible || document.hidden) return;
    if (fps && now - (draw.shown || 0) < 1000 / fps - 2) { raf = requestAnimationFrame(draw); return; } // ambient orbs run slower
    draw.shown = now;
    const dt = Math.min(0.05, (now - (draw.last || now)) / 1000); draw.last = now;
    t += dt;
    const p = P[state] || P.idle;
    smooth += (level - smooth) * Math.min(1, dt * 14);
    spin += dt * p.spin * (reduce ? 0.2 : 1);
    yaw += (yawTarget - yaw) * Math.min(1, dt * 12);
    const brain = document.documentElement.dataset.brain;
    if (brain !== lastBrain || (frame++ & 15) === 0) { lastBrain = brain; color = getComputedStyle(canvas).getPropertyValue('--orb').trim() || getComputedStyle(canvas).getPropertyValue('--tone').trim() || color; }

    ctx.clearRect(0, 0, w, h);
    const R = Math.min(w, h) * size, cx = w / 2, cy = h / 2;
    const breathe = 1 + Math.sin(t * 1.2) * p.pulse * 0.3 + smooth * p.pulse * 2.2;
    const cs = Math.cos(spin + yaw), sn = Math.sin(spin + yaw), tilt = 0.35, ct = Math.cos(tilt), st = Math.sin(tilt);
    for (let i = 0; i < N; i++) {
      const [x0, y0, z0] = pts[i];
      const k = 1 + Math.sin(t * 2 + phase[i]) * p.jitter + smooth * 0.18 * Math.sin(t * 9 + phase[i] * 3);
      let x = x0 * k, y = y0 * k, z = z0 * k;
      const x1 = x * cs + z * sn, z1 = -x * sn + z * cs;          // spin about Y
      const y2 = y * ct - z1 * st, z2 = y * st + z1 * ct;         // fixed tilt about X
      const persp = 1 / (1 - z2 * 0.35);
      proj[i * 3] = cx + x1 * R * breathe * persp; proj[i * 3 + 1] = cy + y2 * R * breathe * persp; proj[i * 3 + 2] = z2;
    }
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = color; ctx.lineWidth = 0.6;
    for (const [a, b] of edges) {
      const depth = (proj[a * 3 + 2] + proj[b * 3 + 2]) * 0.5 + 1;
      ctx.globalAlpha = p.lines * depth * 0.5; ctx.beginPath(); ctx.moveTo(proj[a * 3], proj[a * 3 + 1]); ctx.lineTo(proj[b * 3], proj[b * 3 + 1]); ctx.stroke();
    }
    ctx.fillStyle = color;
    for (let i = 0; i < N; i++) {
      const depth = (proj[i * 3 + 2] + 1) / 2;
      ctx.globalAlpha = p.alpha * (0.25 + 0.75 * depth); const s = 0.7 + depth * 1.5;
      ctx.fillRect(proj[i * 3] - s / 2, proj[i * 3 + 1] - s / 2, s, s);
    }
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    raf = requestAnimationFrame(draw);
  }
  raf = requestAnimationFrame(draw);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !raf) raf = requestAnimationFrame(draw); });

  return {
    setState(s) { state = P[s] ? s : 'idle'; },
    setLevel(v) { level = Math.max(0, Math.min(1, v)); },
    setYaw(v) { yawTarget = Number(v) || 0; },
    destroy() { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); },
  };
}
