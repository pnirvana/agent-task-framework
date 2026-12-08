// A shared plan's local copy, kept in sync with its remote (docs/team-plans.md, Storage):
// local first, synced at once. Writes are local only (the store never waits for the
// network); a sync process on each devpod (src/syncd.mjs) pushes them the moment they are
// written and writes in what others pushed as soon as the remote tells. A private plan has
// no remote and none of this runs.
//
//   .atf/plans/<id>/remote.json   where the plan is shared: {kind: 'postgres', host, …}
//                                 (src/remotes/postgres.mjs) or {kind: 'dir', path} (a
//                                 shared folder: tests)
//   .atf/plans/<id>/sync.json     {synced: the last seq the remote numbered, at: the last
//                                 contact, error, since: not synced since}
//
// The local log is the remote's events up to `synced`, then this devpod's pending ones
// (numbered on from there, provisionally). A push lands after the remote's last event;
// when nobody pushed in between, those are the numbers it had, and only sync.json changes.
// Else the local log is rewritten in the remote's order (a new file: readers read it
// again), events written locally meanwhile numbered after it, wait cursors moved back to
// before the change; what two people changed on the same item meanwhile is a conflict,
// shown to both (ATF picks no winner).
import fs from 'node:fs';
import path from 'node:path';
import { fold } from './core.mjs';
import { dirRemote } from './remotes/dir.mjs';
import { eventsPath, planDir, readEvents, withLock } from './store.mjs';

const remoteFile = (root, plan) => path.join(planDir(root, plan), 'remote.json');
const syncFile = (root, plan) => path.join(planDir(root, plan), 'sync.json');
const readJson = (f, dflt) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return dflt;
  }
};
const writeJson = (f, v) => {
  fs.writeFileSync(f + '.' + process.pid, JSON.stringify(v, null, 2));
  fs.renameSync(f + '.' + process.pid, f);
};

/** Where plan `plan` is shared ({kind, …}), or null: a private plan. */
export function remoteConfig(root, plan) {
  const cfg = readJson(remoteFile(root, plan), null);
  return cfg?.kind ? cfg : null;
}
/** A shared plan? */
export const isShared = (root, plan) => !!remoteConfig(root, plan);

/** Share plan `plan` through a remote: {kind, ...} (atf plan share). */
export function setRemote(root, plan, cfg) {
  fs.mkdirSync(planDir(root, plan), { recursive: true });
  writeJson(remoteFile(root, plan), cfg);
}

/**
 * A remote for a one-off sync (`atf plan sync`): {remote, close()}. The sync process keeps
 * its own connections (src/syncd.mjs).
 */
export async function openRemote(cfg) {
  if (cfg.kind === 'dir') return { remote: dirRemote(cfg), close: () => {} };
  if (cfg.kind === 'postgres') return (await import('./remotes/postgres.mjs')).postgresOnce(cfg);
  throw new Error(`unknown remote kind ${cfg.kind}`);
}

/** {synced, at, error, since} */
export const syncState = (root, plan) => readJson(syncFile(root, plan), { synced: 0, at: null, error: null, since: null });
/** Not reachable: recorded, with since when (the first failure after the last contact). */
export function syncFailed(root, plan, err) {
  const s = syncState(root, plan);
  writeJson(syncFile(root, plan), { ...s, error: String(err?.message ?? err), since: s.since ?? new Date().toISOString() });
}
/** Events written here, not pushed yet. */
export const pendingOf = (root, plan) => readEvents(root, plan).filter((e) => e.seq > syncState(root, plan).synced);

/** Events that change an item (not just add to it): what two people doing at once conflicts. */
const CHANGES = new Set(['task.status', 'task.assigned', 'task.held', 'task.updated', 'question.answered', 'question.dropped', 'question.reopened', 'question.updated', 'plan.status', 'plan.updated']);
const itemOf = (e) => (e.type.startsWith('question.') ? e.data?.id : e.type.startsWith('plan.') ? 'plan' : e.task) ?? null;

/**
 * What changed the same item from two people while out of sync: `ours` (pushed, now
 * numbered) and `theirs` (numbered meanwhile). [{item, events: [ids], persons: [emails]}]
 */
export function conflictsOf(ours, theirs) {
  const by = new Map();
  for (const [side, evs] of [['ours', ours], ['theirs', theirs]])
    for (const e of evs) {
      if (!CHANGES.has(e.type)) continue;
      const item = itemOf(e);
      if (!item) continue;
      const c = by.get(item) ?? { item, ours: [], theirs: [] };
      c[side].push(e);
      by.set(item, c);
    }
  const out = [];
  for (const c of by.values()) {
    if (!c.ours.length || !c.theirs.length) continue;
    const persons = [...new Set([...c.ours, ...c.theirs].map((e) => e.actor?.person).filter(Boolean))];
    if (persons.length < 2) continue; // one person's own concurrent writes: theirs to sort out
    out.push({ item: c.item, events: [...c.ours, ...c.theirs].sort((a, b) => a.seq - b.seq).map((e) => e.id), persons });
  }
  return out;
}

/**
 * Bring a shared plan's local copy in sync: push what is pending, fetch what is new. The
 * network part runs outside the plan's lock (writes go on meanwhile); the local log is
 * merged under it. Never throws: an unreachable remote is recorded (sync.json: error,
 * since) and the plan works on locally. Returns {ok, pushed, fetched, rewritten, conflicts}.
 */
export async function syncPlan(root, plan, remote) {
  const s = syncState(root, plan);
  const pending = readEvents(root, plan).filter((e) => e.seq > s.synced);
  let fresh;
  try {
    if (pending.length) await remote.push(plan, pending, s.synced);
    fresh = await remote.pull(plan, s.synced);
  } catch (e) {
    syncFailed(root, plan, e);
    return { ok: false, error: String(e?.message ?? e), pending: pending.length };
  }
  return withLock(root, plan, () => {
    if (syncState(root, plan).synced !== s.synced) return { ok: true, raced: true }; // another sync merged first
    const local = readEvents(root, plan);
    const confirmed = local.filter((e) => e.seq <= s.synced);
    const tail = local.filter((e) => e.seq > s.synced);
    const got = new Set(fresh.map((e) => e.id));
    const last = fresh.length ? fresh.at(-1).seq : s.synced;
    // written here while this sync was on the network: still pending, numbered after
    const later = tail.filter((e) => !got.has(e.id)).map((e, i) => ({ ...e, seq: last + 1 + i }));
    const next = fresh.concat(later);
    const unchanged = next.length === tail.length && next.every((e, i) => e.id === tail[i].id && e.seq === tail[i].seq && e.actor?.person === tail[i].actor?.person);
    let conflicts = [];
    if (!unchanged) {
      const all = confirmed.concat(next);
      const file = eventsPath(root, plan);
      fs.writeFileSync(file + '.sync', all.map((e) => JSON.stringify(e)).join('\n') + (all.length ? '\n' : ''));
      fs.renameSync(file + '.sync', file); // a new file: readers (atf-web, wait) read it again
      fs.writeFileSync(path.join(planDir(root, plan), 'state.json'), JSON.stringify(fold(all), null, 2));
      moveCursorsBack(root, plan, s.synced);
      if (pending.length) {
        const mine = new Set(pending.map((e) => e.id));
        conflicts = conflictsOf(
          fresh.filter((e) => mine.has(e.id)),
          fresh.filter((e) => !mine.has(e.id)),
        );
      }
    }
    writeJson(syncFile(root, plan), { synced: last, at: new Date().toISOString(), error: null, since: null });
    return { ok: true, pushed: pending.length, fetched: fresh.filter((e) => !pending.some((p) => p.id === e.id)).length, rewritten: !unchanged, conflicts };
  });
}

/** Wait cursors past `seq` go back to it: events after it may have been numbered anew. */
function moveCursorsBack(root, plan, seq) {
  const dir = path.join(planDir(root, plan), 'cursors');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.seq'));
  } catch {
    return;
  }
  for (const n of names) {
    const f = path.join(dir, n);
    const v = Number(fs.readFileSync(f, 'utf8'));
    if (Number.isFinite(v) && v > seq) fs.writeFileSync(f, String(seq));
  }
}
