/**
 * Lightweight live hardware telemetry (CPU %, RAM, GPU %, GPU Memory / VRAM).
 *
 * - CPU % & RAM are read directly in Node (`os.cpus()` delta + `os.totalmem()` / `os.freemem()`).
 * - GPU & VRAM use:
 *   1. `nvidia-smi` when available (NVIDIA on Windows/Linux),
 *   2. Persistent `gpuTelemetry.py` (Windows DXGI + PDH — works for AMD Radeon, Intel, NVIDIA
 *      without spawning PowerShell on every poll; auto-stops when idle for 45s).
 * - Results are cached for 1500ms and deduplicated across concurrent callers.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IS_WINDOWS = process.platform === 'win32';
const GPU_HELPER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'gpuTelemetry.py');
const CACHE_TTL_MS = 1500;
const IDLE_STOP_MS = 45000;

let prevCpuSnap = null;
let lastMetrics = null;
let lastSampleAt = 0;
let inflight = null;

// ── CPU & RAM (pure Node) ──
function takeCpuTotals() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total, cores: cpus.length, model: (cpus[0]?.model || '').trim() };
}

async function sampleCpuAndRam() {
  let snap1 = prevCpuSnap;
  if (!snap1) {
    snap1 = takeCpuTotals();
    await new Promise((r) => setTimeout(r, 100));
  }
  const snap2 = takeCpuTotals();
  prevCpuSnap = snap2;
  const dTotal = Math.max(1, snap2.total - snap1.total);
  const dIdle = Math.max(0, snap2.idle - snap1.idle);
  const cpuPct = Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100));

  const totalRam = os.totalmem();
  const freeRam = os.freemem();
  const usedRam = Math.max(0, totalRam - freeRam);
  const ramPct = totalRam > 0 ? Math.min(100, (usedRam / totalRam) * 100) : 0;

  return {
    cpu: {
      percent: Math.round(cpuPct * 10) / 10,
      cores: snap2.cores,
      model: snap2.model
    },
    ram: {
      used_bytes: usedRam,
      total_bytes: totalRam,
      percent: Math.round(ramPct * 10) / 10
    }
  };
}

function shortenGpuName(name) {
  const s = String(name || '').trim();
  if (!s) return 'GPU';
  return s
    .replace(/\(TM\)|\(R\)|®|™/gi, '')
    .replace(/\bNVIDIA GeForce\b/i, '')
    .replace(/\bAMD\b/i, '')
    .replace(/\bGraphics\b/i, '')
    .replace(/\s+/g, ' ')
    .trim() || s;
}

// ── NVIDIA SMI probe (cached binary path lookup) ──
let nvidiaSmiPath = undefined;
function findNvidiaSmi() {
  if (nvidiaSmiPath !== undefined) return nvidiaSmiPath;
  const candidates = IS_WINDOWS
    ? [
        'C:\\Windows\\System32\\nvidia-smi.exe',
        'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe'
      ]
    : ['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi'];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      nvidiaSmiPath = c;
      return nvidiaSmiPath;
    }
  }
  nvidiaSmiPath = null;
  return null;
}

function sampleNvidiaSmi() {
  const exe = findNvidiaSmi();
  if (!exe) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      exe,
      ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
      { timeout: 2500, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const firstLine = stdout.trim().split(/\r?\n/)[0];
        if (!firstLine) return resolve(null);
        const parts = firstLine.split(',').map((s) => s.trim());
        if (parts.length < 4) return resolve(null);
        const name = parts[0] || 'NVIDIA GPU';
        const util = Number(parts[1]);
        const usedMiB = Number(parts[2]);
        const totalMiB = Number(parts[3]);
        const temp = parts[4] !== undefined ? Number(parts[4]) : null;
        if (!Number.isFinite(totalMiB) || totalMiB <= 0) return resolve(null);
        const usedBytes = Math.round(Math.max(0, usedMiB) * 1024 * 1024);
        const totalBytes = Math.round(totalMiB * 1024 * 1024);
        resolve({
          available: true,
          name,
          short_name: shortenGpuName(name),
          utilization_percent: Number.isFinite(util) ? Math.round(Math.max(0, Math.min(100, util)) * 10) / 10 : 0,
          vram_used_bytes: usedBytes,
          vram_total_bytes: totalBytes,
          vram_percent: Math.round(Math.min(100, (usedBytes / totalBytes) * 100) * 10) / 10,
          ...(Number.isFinite(temp) ? { temperature_c: Math.round(temp) } : {}),
          source: 'nvidia-smi'
        });
      }
    );
  });
}

// ── Persistent Windows DXGI + PDH Python helper ──
let helperChild = null;
let helperBuf = '';
let helperWaiters = [];
let helperIdleTimer = null;
let helperDisabled = false;

function scheduleHelperIdleStop() {
  if (helperIdleTimer) clearTimeout(helperIdleTimer);
  helperIdleTimer = setTimeout(() => {
    stopSystemMetrics();
  }, IDLE_STOP_MS);
  helperIdleTimer.unref?.();
}

function flushHelperWaiters(val) {
  const list = helperWaiters;
  helperWaiters = [];
  for (const w of list) {
    clearTimeout(w.timer);
    w.resolve(val);
  }
}

function ensureWindowsGpuHelper() {
  if (!IS_WINDOWS || helperDisabled || !fs.existsSync(GPU_HELPER_SCRIPT)) return null;
  if (helperChild && helperChild.exitCode === null && !helperChild.killed) return helperChild;

  const pyExe = process.env.RISRIGPT_PYTHON || 'python';
  try {
    const child = spawn(pyExe, ['-u', GPU_HELPER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true
    });
    helperChild = child;
    helperBuf = '';
    child.stdout.on('data', (chunk) => {
      helperBuf += chunk.toString('utf8');
      let nl;
      while ((nl = helperBuf.indexOf('\n')) >= 0) {
        const line = helperBuf.slice(0, nl).trim();
        helperBuf = helperBuf.slice(nl + 1);
        if (!line) continue;
        let parsed = null;
        try { parsed = JSON.parse(line); } catch {}
        const waiter = helperWaiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(parsed);
        }
      }
    });
    child.on('error', () => {
      helperDisabled = true;
      helperChild = null;
      flushHelperWaiters(null);
    });
    child.on('exit', () => {
      if (helperChild === child) helperChild = null;
      flushHelperWaiters(null);
    });
    return child;
  } catch {
    helperDisabled = true;
    return null;
  }
}

function sampleWindowsPdhGpu() {
  const child = ensureWindowsGpuHelper();
  if (!child || !child.stdin?.writable) return Promise.resolve(null);
  scheduleHelperIdleStop();
  return new Promise((resolve) => {
    const waiter = {
      resolve: (data) => {
        if (!data || !data.available) return resolve(null);
        resolve({
          ...data,
          short_name: shortenGpuName(data.name)
        });
      },
      timer: setTimeout(() => {
        const idx = helperWaiters.indexOf(waiter);
        if (idx >= 0) helperWaiters.splice(idx, 1);
        resolve(null);
      }, 3000)
    };
    waiter.timer.unref?.();
    helperWaiters.push(waiter);
    try {
      child.stdin.write('sample\n');
    } catch {
      const idx = helperWaiters.indexOf(waiter);
      if (idx >= 0) helperWaiters.splice(idx, 1);
      clearTimeout(waiter.timer);
      resolve(null);
    }
  });
}

function sampleLinuxCpuTemp() {
  if (IS_WINDOWS) return null;
  try {
    const base = '/sys/class/thermal';
    if (!fs.existsSync(base)) return null;
    const zones = fs.readdirSync(base).filter((d) => d.startsWith('thermal_zone'));
    const preferred = [];
    const fallback = [];
    for (const z of zones) {
      try {
        const raw = Number(fs.readFileSync(path.join(base, z, 'temp'), 'utf8').trim());
        if (!Number.isFinite(raw)) continue;
        const c = raw > 1000 ? raw / 1000 : raw;
        if (c <= 0 || c >= 135) continue;
        const type = fs.existsSync(path.join(base, z, 'type'))
          ? fs.readFileSync(path.join(base, z, 'type'), 'utf8').trim().toLowerCase()
          : '';
        if (/pkg|cpu|core|tctl|k10|soc|acpitz/.test(type)) preferred.push(c);
        else fallback.push(c);
      } catch {}
    }
    const list = preferred.length ? preferred : fallback;
    return list.length ? Math.round(Math.max(...list)) : null;
  } catch {
    return null;
  }
}

async function sampleGpuAndTemps() {
  const [nv, win] = await Promise.all([
    sampleNvidiaSmi(),
    IS_WINDOWS ? sampleWindowsPdhGpu() : Promise.resolve(null)
  ]);
  let cpuTemp = null;
  if (win && Number.isFinite(Number(win.cpu_temperature_c))) {
    cpuTemp = Math.round(Number(win.cpu_temperature_c));
  } else if (!IS_WINDOWS) {
    cpuTemp = sampleLinuxCpuTemp();
  }
  if (nv) {
    return { gpu: nv, cpuTemp };
  }
  if (win) {
    const { cpu_temperature_c: _drop, ...gpuOnly } = win;
    return { gpu: gpuOnly, cpuTemp };
  }
  return { gpu: { available: false }, cpuTemp };
}

/** Return cached or freshly sampled CPU / RAM / GPU / VRAM telemetry. */
export async function getSystemMetrics({ force = false } = {}) {
  const now = Date.now();
  if (!force && lastMetrics && now - lastSampleAt < CACHE_TTL_MS) {
    return lastMetrics;
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const [cpuRam, { gpu, cpuTemp }] = await Promise.all([sampleCpuAndRam(), sampleGpuAndTemps()]);
      if (cpuTemp != null) cpuRam.cpu.temperature_c = cpuTemp;
      const snap = {
        ts: Date.now(),
        ...cpuRam,
        gpu
      };
      lastMetrics = snap;
      lastSampleAt = Date.now();
      return snap;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Stop any persistent telemetry helper cleanly (called on server shutdown or idle). */
export function stopSystemMetrics() {
  if (helperIdleTimer) {
    clearTimeout(helperIdleTimer);
    helperIdleTimer = null;
  }
  const child = helperChild;
  helperChild = null;
  flushHelperWaiters(null);
  if (child && child.exitCode === null) {
    try { child.stdin?.write('quit\n'); } catch {}
    try { child.stdin?.end(); } catch {}
    try { child.kill(); } catch {}
  }
}
