// Host status: CPU, RAM, GPU, VRAM and disk usage of the PC the core runs on, for `sysmon` cards.
// Sampled every few seconds, and only while a sysmon card exists and a screen is connected.
// Samples go out as `sys` events (kept in memory for snapshots, never written to the DB).
// GPU and VRAM come from nvidia-smi (NVIDIA only); without it those cards say so.
import os from 'node:os';
import { execFile } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { parse } from 'node:path';

export const METRICS = ['cpu', 'ram', 'gpu', 'vram', 'disk'];
export const METRIC_NAMES = { cpu: 'CPU', ram: 'RAM', gpu: 'GPU', vram: 'VRAM', disk: 'Disk' };
export const HISTORY = 60; // samples kept for the sparkline (2 min at 2 s)
const r1 = (n) => Math.round(n * 10) / 10;

// CPU busy share between two os.cpus() readings, 0..100.
export function cpuPercent(prev, next) {
  let idle = 0, total = 0;
  next.forEach((c, i) => {
    const p = prev[i]?.times; if (!p) return;
    const t = c.times;
    const dt = (t.user - p.user) + (t.nice - p.nice) + (t.sys - p.sys) + (t.irq - p.irq) + (t.idle - p.idle);
    idle += t.idle - p.idle; total += dt;
  });
  return total > 0 ? r1(Math.min(100, Math.max(0, 100 * (1 - idle / total)))) : 0;
}

// nvidia-smi CSV (no header, no units) -> { name, pct, used, total, temp, power, powerLimit, fan } (MB, °C, W, %).
export function parseNvidia(out) {
  const line = String(out).split(/\r?\n/).find((l) => l.trim()); if (!line) return null;
  const [name, pct, used, total, temp, power, limit, fan] = line.split(',').map((s) => s.trim());
  const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; }; // "[N/A]" -> null
  if (!name || n(total) == null) return null;
  return { name: name.slice(0, 60), pct: n(pct), used: n(used), total: n(total), temp: n(temp), power: n(power), powerLimit: n(limit), fan: n(fan) };
}

const NVIDIA_QUERY = ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed', '--format=csv,noheader,nounits'];
function readNvidia(bin) {
  return new Promise((resolve) => {
    execFile(bin, NVIDIA_QUERY, { timeout: 4000, windowsHide: true }, (err, stdout) => resolve(err ? { error: err.code === 'ENOENT' ? 'no NVIDIA GPU found (nvidia-smi is not installed)' : 'nvidia-smi did not answer' } : (parseNvidia(stdout) || { error: 'nvidia-smi returned nothing' })));
  });
}

export function createSysmon({ state, emit, watching = () => true, intervalMs = 2000, nvidiaBin = process.env.OBELISK_NVIDIA_SMI || 'nvidia-smi', diskPath = parse(process.cwd()).root }) {
  state.sys = { history: [] };
  let prevCpu = os.cpus(), timer = null, busy = false, gpuRetryAt = 0, gpuError = '';
  const cpuModel = (os.cpus()[0]?.model || 'CPU').replace(/\s+/g, ' ').trim();

  let lastAt = 0;
  async function sample() {
    // The CPU share is measured between two readings. After a pause (startup, no card shown for a
    // while) the old reading would average over all that time, so take a fresh quarter-second one.
    if (Date.now() - lastAt > intervalMs * 2) { prevCpu = os.cpus(); await new Promise((r) => setTimeout(r, 250)); }
    lastAt = Date.now();
    const cpus = os.cpus();
    const cpu = { pct: cpuPercent(prevCpu, cpus), cores: cpus.length, model: cpuModel };
    prevCpu = cpus;
    const total = os.totalmem(), free = os.freemem();
    const ram = { used: total - free, total, pct: r1(100 * (total - free) / total) };
    let disk = null;
    try { const s = statfsSync(diskPath); const tot = s.blocks * s.bsize, avail = s.bavail * s.bsize; disk = { used: tot - avail, total: tot, pct: r1(100 * (tot - avail) / tot), mount: diskPath }; }
    catch { disk = { error: 'disk size unavailable' }; }
    let gpu, vram;
    if (Date.now() < gpuRetryAt) gpu = vram = { error: gpuError }; // no nvidia-smi: ask again in a minute, not every tick
    else {
      const g = await readNvidia(nvidiaBin);
      if (g.error) { gpuError = g.error; gpuRetryAt = Date.now() + 60_000; gpu = vram = { error: g.error }; }
      else {
        gpu = { pct: g.pct ?? 0, name: g.name, temp: g.temp, power: g.power, powerLimit: g.powerLimit, fan: g.fan };
        vram = { used: g.used * 2 ** 20, total: g.total * 2 ** 20, pct: r1(100 * g.used / g.total), name: g.name };
      }
    }
    return { at: Date.now(), cpu, ram, gpu, vram, disk };
  }

  const wanted = () => watching() && Object.values(state.cards).some((c) => c.kind === 'sysmon');
  async function tick() {
    if (busy || !wanted()) return;
    busy = true;
    try { emit({ type: 'sys', sample: await sample() }); } catch { /* next tick */ } finally { busy = false; }
  }

  return {
    start() { if (!timer) { timer = setInterval(tick, intervalMs); timer.unref?.(); } },
    stop() { clearInterval(timer); timer = null; },
    tick, // a new card: show numbers now rather than at the next interval
    sample,
  };
}
