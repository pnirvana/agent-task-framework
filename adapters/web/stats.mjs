// What the machine atf-web runs on goes through, written down every half minute: when a
// devpod is killed (out of memory, a liveness probe not answered), its last lines say how
// it stood before. Kept where a pod's restart does not take it (your home):
// ~/.local/state/atf/web-stats.log, a line per sample, two files of 5 MB at most.
//
//   ts  rss/heap of atf-web, its CPU %, how long its event loop was held up (max, p99)
//   the container (cgroup v2, else v1): memory used / limit, OOM kills so far, CPU
//   limit and how often it was throttled since the last line; load; the 5 biggest processes
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const read = (f) => {
  try {
    return fs.readFileSync(f, 'utf8').trim();
  } catch {
    return null;
  }
};
const kv = (text) => Object.fromEntries((text || '').split('\n').map((l) => l.split(/\s+/)).filter((p) => p.length === 2).map(([k, v]) => [k, Number(v)]));
const mb = (b) => (b == null || !Number.isFinite(b) ? '?' : `${Math.round(b / 1048576)}M`);

/** The container's memory and CPU as its cgroup counts them (null outside one). */
export function cgroup() {
  const v2 = '/sys/fs/cgroup';
  if (read(path.join(v2, 'memory.current')) != null) {
    const max = read(path.join(v2, 'memory.max'));
    const ev = kv(read(path.join(v2, 'memory.events')));
    const cpu = kv(read(path.join(v2, 'cpu.stat')));
    const [quota, period] = (read(path.join(v2, 'cpu.max')) || 'max 100000').split(' ');
    return {
      mem: Number(read(path.join(v2, 'memory.current'))),
      memMax: max === 'max' ? null : Number(max),
      memPeak: Number(read(path.join(v2, 'memory.peak'))) || null,
      oomKills: ev.oom_kill ?? null,
      memHigh: ev.high ?? null,
      cpus: quota === 'max' ? null : Number(quota) / Number(period),
      throttled: cpu.nr_throttled ?? null,
      throttledMs: cpu.throttled_usec != null ? cpu.throttled_usec / 1000 : null,
    };
  }
  const v1 = '/sys/fs/cgroup/memory';
  if (read(path.join(v1, 'memory.usage_in_bytes')) != null) {
    const limit = Number(read(path.join(v1, 'memory.limit_in_bytes')));
    const quota = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'));
    const period = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_period_us'));
    const cpu = kv(read('/sys/fs/cgroup/cpu/cpu.stat'));
    return {
      mem: Number(read(path.join(v1, 'memory.usage_in_bytes'))),
      memMax: limit > 2 ** 60 ? null : limit,
      memPeak: Number(read(path.join(v1, 'memory.max_usage_in_bytes'))) || null,
      oomKills: kv(read(path.join(v1, 'memory.oom_control'))).oom_kill ?? null,
      memHigh: null,
      cpus: quota > 0 ? quota / period : null,
      throttled: cpu.nr_throttled ?? null,
      throttledMs: cpu.throttled_time != null ? cpu.throttled_time / 1e6 : null,
    };
  }
  return null;
}

const topProcesses = () =>
  new Promise((resolve) =>
    execFile('ps', ['-eo', 'rss=,comm='], { timeout: 2000 }, (err, out) => {
      if (err) return resolve('');
      const rows = out
        .split('\n')
        .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
        .filter(Boolean)
        .map((m) => [Number(m[1]) * 1024, path.basename(m[2])]);
      rows.sort((a, b) => b[0] - a[0]);
      resolve(rows.slice(0, 5).map(([b, c]) => `${c}=${mb(b)}`).join(' '));
    }),
  );

/** Start sampling: returns stop(). `file`: where to write (rotated at `maxBytes`). */
export function startStats({ file = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'atf', 'web-stats.log'), everyMs = 30_000, maxBytes = 5 << 20 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (line) => {
    try {
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    } catch {}
  };
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let cpu = process.cpuUsage();
  let at = performance.now();
  let prev = cgroup();
  const c0 = prev;
  write(`start pid=${process.pid} node=${process.version} cpus=${os.cpus().length}${c0 ? ` limit: mem=${mb(c0.memMax)} cpus=${c0.cpus ?? 'max'} oom_kills=${c0.oomKills ?? '?'}` : ' (no cgroup)'}`);
  const sample = async () => {
    const now = performance.now();
    const used = process.cpuUsage(cpu);
    const pct = ((used.user + used.system) / 1000 / (now - at)) * 100;
    cpu = process.cpuUsage();
    at = now;
    const m = process.memoryUsage();
    const parts = [`web rss=${mb(m.rss)} heap=${mb(m.heapUsed)} cpu=${pct.toFixed(0)}% loop max=${Math.round(lag.max / 1e6)}ms p99=${Math.round(lag.percentile(99) / 1e6)}ms`];
    lag.reset();
    const c = cgroup();
    if (c) {
      const thr = prev && c.throttled != null ? c.throttled - prev.throttled : null;
      const thrMs = prev && c.throttledMs != null ? Math.round(c.throttledMs - prev.throttledMs) : null;
      parts.push(`pod mem=${mb(c.mem)}/${mb(c.memMax)}${c.memMax ? ` (${Math.round((c.mem / c.memMax) * 100)}%)` : ''} peak=${mb(c.memPeak)} oom_kills=${c.oomKills ?? '?'} high=${c.memHigh ?? '?'} throttled=${thr ?? '?'}x/${thrMs ?? '?'}ms`);
      prev = c;
    }
    parts.push(`load=${os.loadavg().map((x) => x.toFixed(1)).join(',')}`);
    parts.push(`top: ${await topProcesses()}`);
    write(parts.join(' | '));
  };
  const timer = setInterval(() => sample().catch(() => {}), everyMs);
  timer.unref();
  return () => (clearInterval(timer), lag.disable());
}
