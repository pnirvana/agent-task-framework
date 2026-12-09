// A remote plan store in a shared folder (src/sync.mjs): <dir>/<plan>/events.jsonl, numbered
// here. For tests and for a folder several devpods mount; Postgres is the team's remote
// (docs/team-plans.md). Synchronous, like the store.
import fs from 'node:fs';
import path from 'node:path';

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function dirRemote({ path: base }) {
  if (!base) throw new Error('a dir remote needs a path');
  const file = (plan) => path.join(base, plan, 'events.jsonl');
  const read = (plan) => {
    try {
      return fs
        .readFileSync(file(plan), 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  };
  const locked = (plan, fn) => {
    if (!fs.existsSync(base)) throw new Error(`remote not reachable: ${base}`);
    const lock = path.join(base, plan, '.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    for (const t0 = Date.now(); ; ) {
      try {
        fs.mkdirSync(lock);
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.rmSync(lock, { recursive: true, force: true });
        } catch {}
        if (Date.now() - t0 > 10_000) throw new Error(`remote busy: ${lock}`);
        sleep(10 + Math.random() * 20);
      }
    }
    try {
      return fn();
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  };
  return {
    kind: 'dir',
    where: base,
    /** The shared plans: [{plan, title, by, at, events}]. */
    listPlans() {
      if (!fs.existsSync(base)) throw new Error(`remote not reachable: ${base}`);
      return fs
        .readdirSync(base)
        .filter((p) => p !== 'blobs' && fs.existsSync(file(p)))
        .map((p) => {
          const evs = read(p);
          const f = evs[0] ?? {};
          return { plan: p, title: f.data?.title ?? p, by: f.actor?.person ?? null, at: f.ts ?? null, events: evs.length };
        })
        .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    },
    /** Content by its sha256 (documents, recorded files). */
    putBlob(sha, buf) {
      if (!fs.existsSync(base)) throw new Error(`remote not reachable: ${base}`);
      const f = path.join(base, 'blobs', sha);
      if (fs.existsSync(f)) return;
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f + '.' + process.pid, buf);
      fs.renameSync(f + '.' + process.pid, f);
    },
    getBlob(sha) {
      if (!fs.existsSync(base)) throw new Error(`remote not reachable: ${base}`);
      try {
        return fs.readFileSync(path.join(base, 'blobs', sha));
      } catch {
        return null;
      }
    },
    /** The plan's events numbered after `after`, in order. */
    pull(plan, after = 0) {
      if (!fs.existsSync(base)) throw new Error(`remote not reachable: ${base}`);
      return read(plan).filter((e) => e.seq > after);
    },
    /**
     * Number `events` (a devpod's pending ones, in its order): kept as they are when nothing
     * was numbered after `basedOn`, else after the last. An event already here (by its id:
     * a push repeated after a crash) keeps its number. Returns them as numbered.
     */
    push(plan, events, basedOn, { strict = false } = {}) {
      return locked(plan, () => {
        const have = read(plan);
        const byId = new Map(have.map((e) => [e.id, e]));
        let last = have.length ? have.at(-1).seq : 0;
        // strict: only when nobody pushed since basedOn (or it is all here: a push repeated)
        if (strict && last !== basedOn && events.some((e) => !byId.has(e.id))) return null;
        const out = [];
        const add = [];
        for (const e of events) {
          if (byId.has(e.id)) {
            out.push(byId.get(e.id));
            continue;
          }
          const n = { ...e, seq: ++last }; // after the last: the same numbers when nobody pushed since basedOn
          add.push(n);
          out.push(n);
        }
        if (add.length) fs.appendFileSync(file(plan), add.map((e) => JSON.stringify(e)).join('\n') + '\n');
        return out;
      });
    },
  };
}

