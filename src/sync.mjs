// A shared plan's local copy, kept in sync with its remote (docs/team-plans.md, Storage):
// local first, synced at once. Each write fetches what is new, appends locally, pushes. A
// private plan has no remote and none of this runs.
//
//   .atf/plans/<id>/remote.json   where the plan is shared: {kind: 'dir', path} (Postgres:
//                                 step 3)
//   .atf/plans/<id>/sync.json     {synced: the last seq the remote numbered, at: the last
//                                 contact, error, since: not synced since}
//
// The local log is the remote's events up to `synced`, then this devpod's pending ones
// (numbered on from there, provisionally). A push says which number it was based on; when
// nobody wrote in between, the remote keeps the numbers and only sync.json changes. Else
// the local log is rewritten in the remote's order (a new file: readers read it again),
// wait cursors are moved back to before the change, and what two people changed on the same
// item meanwhile is a conflict, shown to both (ATF picks no winner).
import fs from 'node:fs';
import path from 'node:path';
import { fold } from './core.mjs';
import { dirRemote } from './remotes/dir.mjs';
import { eventsPath, planDir, readEvents, withLock } from './store.mjs';

const REMOTES = { dir: dirRemote };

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

/** The plan's remote, or null (a private plan). */
export function remoteOf(root, plan) {
  const cfg = readJson(remoteFile(root, plan), null);
  if (!cfg?.kind) return null;
  const make = REMOTES[cfg.kind];
  if (!make) throw new Error(`unknown remote kind ${cfg.kind} (${remoteFile(root, plan)})`);
  return make(cfg);
}

/** Share plan `plan` through a remote: {kind, ...}. (atf plan share: step 3.) */
export function setRemote(root, plan, cfg) {
  writeJson(remoteFile(root, plan), cfg);
}

/** {synced, at, error, since} */
export const syncState = (root, plan) => readJson(syncFile(root, plan), { synced: 0, at: null, error: null, since: null });

/** Events that change an item (not just add to it): what two people doing at once conflicts. */
const CHANGES = new Set(['task.status', 'task.assigned', 'task.updated', 'question.answered', 'question.dropped', 'question.reopened', 'question.updated', 'plan.status', 'plan.updated']);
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
 * Bring a shared plan's local copy in sync: push what is pending, fetch what is new.
 * Never throws: an unreachable remote is recorded (sync.json: error, since) and the plan
 * works on locally. Returns {ok, pushed, fetched, rewritten, conflicts, error}.
 */
export function syncPlan(root, plan, remote = remoteOf(root, plan)) {
  if (!remote) return { ok: true, private: true };
  return withLock(root, plan, () => {
    const s = syncState(root, plan);
    const local = readEvents(root, plan);
    const confirmed = local.filter((e) => e.seq <= s.synced);
    const pending = local.filter((e) => e.seq > s.synced);
    let fresh;
    try {
      if (pending.length) remote.push(plan, pending, s.synced);
      fresh = remote.pull(plan, s.synced);
    } catch (e) {
      writeJson(syncFile(root, plan), { ...s, error: String(e?.message ?? e), since: s.since ?? s.at ?? new Date().toISOString() });
      return { ok: false, error: String(e?.message ?? e), pending: pending.length };
    }
    const unchanged = fresh.length === pending.length && fresh.every((e, i) => e.id === pending[i].id && e.seq === pending[i].seq);
    let conflicts = [];
    if (!unchanged) {
      const all = confirmed.concat(fresh);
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
    const last = fresh.length ? fresh.at(-1).seq : s.synced;
    writeJson(syncFile(root, plan), { synced: last, at: new Date().toISOString(), error: null, since: null });
    return { ok: true, pushed: pending.length, fetched: fresh.length - pending.length, rewritten: !unchanged, conflicts };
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
