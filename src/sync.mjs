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
import { needTeam } from './team.mjs';
import crypto from 'node:crypto';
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
  needTeam(); // team mode off (src/team.mjs): no remote is opened, nothing connects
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
 * What changed the same item on two devpods while out of sync (two people, or one on two): `ours` (pushed, now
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
    // ours: written on this devpod while out of sync; theirs: on another one meanwhile. Two
    // people or one person on two devpods (a cancel undone by a start): a conflict either way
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
  let pending = readEvents(root, plan).filter((e) => e.seq > s.synced);
  let fresh;
  const renamed = [];
  try {
    // what this devpod created while out of sync gets ids others may have taken meanwhile
    // (both devpods' T5): what is new there is fetched first, ours renumbered (with every
    // reference to them in our pending events), then pushed only if nobody pushed since;
    // else again
    for (let round = 0; pending.length; round++) {
      const before = await remote.pull(plan, s.synced);
      renamed.push(...withLock(root, plan, () => renumberPending(root, plan, s.synced, before)));
      pending = readEvents(root, plan).filter((e) => e.seq > s.synced);
      const based = before.length ? before.at(-1).seq : s.synced;
      const stored = await remote.push(plan, pending, based, { strict: round < 5 });
      if (stored) break;
    }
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
        // created twice all the same (a remote without the strict push, an older ATF on
        // another devpod): ours, numbered second, is not shown; said, not lost silently
        conflicts.push(...createdTwice(all, mine));
      }
    }
    writeJson(syncFile(root, plan), { synced: last, at: new Date().toISOString(), error: null, since: null });
    return { ok: true, pushed: pending.length, fetched: fresh.filter((e) => !pending.some((p) => p.id === e.id)).length, rewritten: !unchanged, conflicts, renamed };
  });
}

// ---- ids created while out of sync (tasks T5 / T1.2, questions Q3, conflicts C2)

/** The id an event creates, or null. */
export function createdId(e) {
  if (e.type === 'task.created') return e.task ?? null;
  if (e.type === 'question.asked' || e.type === 'plan.conflict') return e.data?.id ?? null;
  return null;
}
/** The next free id like `id` (T5 → T7 when T6 is taken; T1.2 → T1.4): the same prefix, the next number. */
export function nextFreeId(id, taken) {
  const m = /^(.*?)(\d+)$/.exec(id);
  if (!m) {
    let k = 2;
    while (taken.has(`${id}-${k}`)) k++;
    return `${id}-${k}`;
  }
  let n = Number(m[2]);
  for (const t of taken) if (t.startsWith(m[1]) && /^\d+$/.test(t.slice(m[1].length))) n = Math.max(n, Number(t.slice(m[1].length)));
  return `${m[1]}${n + 1}`;
}

/**
 * Under the plan's lock: this devpod's pending events (after `synced`) that create an id
 * the remote has created meanwhile (`before`: what is there after `synced`, in its order)
 * get the next free one, and every reference to it in the pending events with it (a
 * subtask's id, parent, dependencies, the task of a later event, outline ids under it).
 * The local log is rewritten; a note on each says what it was. Returns [{from, to, by}]:
 * `by`, the person whose it was.
 */
function renumberPending(root, plan, synced, before) {
  const local = readEvents(root, plan);
  const pending = local.filter((e) => e.seq > synced);
  if (!pending.length || !before.length) return [];
  const mineIds = new Set(pending.map((e) => e.id));
  const theirs = new Map(); // created there by others: id -> person
  for (const e of [...local.filter((x) => x.seq <= synced), ...before]) {
    const c = createdId(e);
    if (c && !mineIds.has(e.id)) theirs.set(c, e.actor?.person ?? null);
  }
  const already = new Set(before.map((e) => e.id)); // ours pushed before (a repeated push): numbered as they are
  const avoid = new Set([...theirs.keys(), ...pending.map(createdId).filter(Boolean)]);
  const map = new Map();
  const mapId = (v) => {
    if (typeof v !== 'string') return v;
    if (map.has(v)) return map.get(v);
    // under a renumbered one (outline ids): the longest that matches
    const hit = [...map.keys()].filter((from) => v.startsWith(from + '.')).sort((a, b) => b.length - a.length)[0];
    return hit ? map.get(hit) + v.slice(hit.length) : v;
  };
  const renamed = [];
  for (const e of pending) {
    const c = createdId(e);
    if (!c || already.has(e.id)) continue;
    const now = mapId(c);
    if (!theirs.has(now)) continue;
    const to = nextFreeId(now, avoid);
    avoid.add(to);
    map.set(c === now ? c : now, to);
    if (c !== now) map.set(c, to);
    renamed.push({ from: now, to, by: theirs.get(now), type: e.type });
  }
  if (!map.size) return [];
  const deep = (v) => (Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : mapId(v));
  const out = local.map((e) => (e.seq <= synced || already.has(e.id) ? e : { ...e, ...(e.task ? { task: mapId(e.task) } : {}), data: deep(e.data) }));
  // what it was here, for whoever knew it by that id (its person, their coordinator, agents)
  let seq = out.at(-1).seq;
  const ts = new Date().toISOString();
  for (const r of renamed) {
    const message = `${r.from} here, renumbered ${r.to} when synced: ${r.from} was taken meanwhile${r.by ? ` (${String(r.by).split('@')[0]}'s)` : ''}. Whoever knew it as ${r.from}: it is ${r.to}.`;
    const actor = { id: 'atf', role: 'system', ...(pending[0]?.actor?.person ? { person: pending[0].actor.person } : {}) };
    if (r.type === 'task.created') out.push({ v: pending[0].v, seq: ++seq, id: `ev_${crypto.randomBytes(6).toString('hex')}`, ts, plan, type: 'task.note', task: r.to, actor, data: { kind: 'info', message } });
  }
  const file = eventsPath(root, plan);
  fs.writeFileSync(file + '.renum', out.map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.renameSync(file + '.renum', file);
  fs.writeFileSync(path.join(planDir(root, plan), 'state.json'), JSON.stringify(fold(out), null, 2));
  return renamed;
}

/** Ids created twice in `all` where the second creation is ours (`mine`): conflicts, as conflictsOf's. */
function createdTwice(all, mine) {
  const first = new Map();
  const out = [];
  for (const e of all) {
    const c = createdId(e);
    if (!c || e.type === 'plan.conflict') continue;
    const f = first.get(c);
    if (!f) first.set(c, e);
    else if (mine.has(e.id) && f.id !== e.id) out.push({ item: c, events: [f.id, e.id], persons: [...new Set([f.actor?.person, e.actor?.person].filter(Boolean))], what: 'created-twice' });
  }
  return out;
}

/** Wait cursors past `seq` go back to it: events after it may have been numbered anew. */
export function moveCursorsBack(root, plan, seq) {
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
