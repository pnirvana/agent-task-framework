// The sync process (docs/team-plans.md, Storage): keeps every shared plan on this devpod in
// sync with its remote. Writes stay local and instant (src/store.mjs); this pushes them the
// moment they land in a plan's log, and writes in what others pushed as soon as the remote
// tells (Postgres: LISTEN/NOTIFY on one connection per server). Runs inside ATF's session
// daemon and atf-web, or alone (`atf sync`); one per machine and user (the others see the
// lock and leave it). When it does not run, shared plans work locally and show since when
// they are not synced.
import { teamEnabled } from './team.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { eventsPath, knownRoots, listPlanIds, registryPath, resolveActor } from './store.mjs';
import { pendingOf, remoteConfig, syncFailed } from './sync.mjs';
import { docsSignature, syncShared } from './docsync.mjs';
import { currentPerson } from './person.mjs';
import { dirRemote } from './remotes/dir.mjs';

const lockFile = () => path.join(path.dirname(registryPath()), 'sync.pid');
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
/** The running sync process's pid, or null. */
export function syncRunning() {
  try {
    const pid = Number(fs.readFileSync(lockFile(), 'utf8'));
    return pid && alive(pid) ? pid : null;
  } catch {
    return null;
  }
}
function takeLock() {
  const f = lockFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(f, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const other = syncRunning();
      if (other && other !== process.pid) return false;
      fs.rmSync(f, { force: true }); // left by a process that is gone
    }
  }
  return false;
}

/**
 * Start syncing: {stop(), syncNow(root, plan) -> result, entries}, or null when another
 * process syncs already. `roots()`: the projects to look in (the registry's).
 */
export function startSync({ log = () => {}, roots = () => knownRoots(), rescanMs = 10_000, dirPollMs = 1000, pgCatchUpMs = 30_000, maxRetryMs = 60_000, lock = true } = {}) {
  if (lock && !takeLock()) return null;
  const entries = new Map(); // root#plan -> {root, plan, cfg, remote, running, again, last}
  const links = new Map(); // a Postgres server and login -> {s, conn, plans, wait, timer}
  const actor = resolveActor({ id: 'human', role: 'human' }); // conflicts are noticed for this devpod's person
  let stopped = false;
  let pg = null; // ./remotes/postgres.mjs, loaded with the first Postgres plan

  const run = async (e) => {
    if (stopped) return null;
    if (fs.existsSync(path.join(e.root, 'plans', e.plan, 'away.json'))) return null; // put away meanwhile
    if (e.running) {
      e.again = true;
      return e.running;
    }
    e.running = (async () => {
      try {
        // the log and the documents folder (src/docsync.mjs); conflicts recorded and pushed
        const r = await syncShared(e.root, e.plan, e.remote, actor, currentPerson(e.root));
        e.last = Date.now();
        e.docsig = docsSignature(e.root, e.plan);
        if (r.ok && r.conflicts?.length) log(`${e.plan}: ${r.conflicts.length} conflict(s)`);
        if (r.docs?.big?.length) log(`${e.plan}: too large to share, kept here: ${r.docs.big.join(', ')}`);
        if (!r.ok) log(`${e.plan}: not synced: ${r.error}`);
        return r;
      } catch (err) {
        log(`${e.plan}: ${err.message}`);
        return { ok: false, error: err.message };
      } finally {
        e.running = null;
        if (e.again && !stopped) {
          e.again = false;
          run(e);
        }
      }
    })();
    return e.running;
  };

  // ---- Postgres: one connection per server and login, LISTEN atf_events
  const linkOf = (cfg) => {
    const s = pg.pgSettings(cfg);
    const key = [s.host, s.port ?? 5432, s.database ?? 'postgres', s.user].join('|');
    let l = links.get(key);
    if (l) return l;
    l = { s, conn: null, connecting: null, plans: new Set(), wait: 1000, timer: null };
    l.get = () =>
      l.conn ??
      (l.connecting ??= pg
        .pgConnect(s, {
          onNotify: (_ch, payload) => {
            const plan = payload.slice(0, payload.lastIndexOf(':'));
            for (const e of entries.values()) if (e.link === l && e.plan === plan) run(e);
          },
          onClose: (err) => {
            l.conn = null;
            if (!stopped) log(`postgres ${s.host}: ${err.message}; reconnecting`), retry(l);
          },
        })
        .then(async (c) => {
          await c.listen('atf_events');
          l.conn = c;
          l.wait = 1000;
          for (const e of entries.values()) if (e.link === l) run(e); // catch up
          return c;
        })
        .catch((err) => {
          for (const e of entries.values()) if (e.link === l) syncFailed(e.root, e.plan, err);
          retry(l);
          throw err;
        })
        .finally(() => (l.connecting = null)));
    links.set(key, l);
    return l;
  };
  const retry = (l) => {
    if (stopped || l.timer) return;
    l.timer = setTimeout(() => {
      l.timer = null;
      l.get().catch(() => {});
    }, l.wait);
    l.wait = Math.min(l.wait * 2, maxRetryMs);
  };

  // ---- the shared plans on this machine
  const scan = async () => {
    const seen = new Set();
    // team mode off (src/team.mjs): nothing synced, nothing connected; looked at again each scan
    const on = teamEnabled();
    for (const root of on ? roots() : []) {
      let ids = [];
      try {
        // with a log, or shared and not fetched yet (only its remote.json)
        ids = [...new Set([...listPlanIds(root), ...fs.readdirSync(path.join(root, 'plans')).filter((p) => remoteConfig(root, p))])];
      } catch {
        continue;
      }
      for (const plan of ids) {
        const cfg = remoteConfig(root, plan);
        if (!cfg) continue;
        // put away here (src/away.mjs): its stub only, nothing fetched until Continue
        if (fs.existsSync(path.join(root, 'plans', plan, 'away.json'))) continue;
        const key = `${root}#${plan}`;
        seen.add(key);
        const sig = JSON.stringify(cfg);
        let e = entries.get(key);
        if (e && e.sig === sig) continue;
        if (e) unwatch(e);
        e = { root, plan, sig, cfg, running: null, again: false, last: 0 };
        try {
          if (cfg.kind === 'dir') e.remote = dirRemote(cfg);
          else if (cfg.kind === 'postgres') {
            pg ??= await import('./remotes/postgres.mjs');
            e.link = linkOf(cfg);
            e.remote = pg.postgresRemote(cfg, () => e.link.get());
          } else throw new Error(`unknown remote kind ${cfg.kind}`);
        } catch (err) {
          syncFailed(root, plan, err);
          log(`${plan}: ${err.message}`);
          continue;
        }
        entries.set(key, e);
        // a write here: pushed at once
        e.watch = () => pendingOf(root, plan).length && run(e);
        fs.watchFile(eventsPath(root, plan), { interval: 300 }, e.watch);
        run(e);
      }
    }
    for (const [key, e] of entries) if (!seen.has(key)) unwatch(e), entries.delete(key);
    // a server no plan needs any more (team mode turned off): its connection goes
    for (const [key, l] of links)
      if (![...entries.values()].some((e) => e.link === l)) {
        clearTimeout(l.timer);
        l.conn?.close();
        links.delete(key);
      }
  };
  const unwatch = (e) => e.watch && fs.unwatchFile(eventsPath(e.root, e.plan), e.watch);

  // a shared folder tells nobody: looked at often; Postgres notifies, a catch-up now and then
  const tick = () => {
    const now = Date.now();
    for (const e of entries.values()) {
      if (now - e.last >= (e.cfg.kind === 'dir' ? dirPollMs : pgCatchUpMs)) run(e);
      // a document written in the plan's documents folder: saved at once
      else if (!e.running && e.docsig !== undefined && docsSignature(e.root, e.plan) !== e.docsig) run(e);
    }
  };
  const timers = [setInterval(() => scan().catch((e) => log(e.message)), rescanMs), setInterval(tick, Math.min(dirPollMs, 1000))];
  timers.forEach((t) => t.unref?.());
  const ready = scan().catch((e) => log(e.message));

  return {
    ready,
    entries,
    /** Sync one plan now (`atf plan sync` asks the running process through the file; tests call it). */
    async syncNow(root, plan) {
      await ready;
      const e = entries.get(`${root}#${plan}`);
      return e ? run(e) : null;
    },
    async stop() {
      stopped = true;
      timers.forEach(clearInterval);
      for (const e of entries.values()) unwatch(e);
      await Promise.all([...entries.values()].map((e) => e.running).filter(Boolean));
      for (const l of links.values()) {
        clearTimeout(l.timer);
        l.conn?.close();
      }
      if (lock) {
        try {
          if (Number(fs.readFileSync(lockFile(), 'utf8')) === process.pid) fs.rmSync(lockFile(), { force: true });
        } catch {}
      }
    },
  };
}
