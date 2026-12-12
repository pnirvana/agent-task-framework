// Putting a plan away and continuing it (docs/team-plans.md, Leaving, putting away, disk):
// a person's relation to a plan on this devpod, not the plan's state (the log does not
// change; others see nothing). Put away frees the disk: the plan's task directories go, open
// tasks' too (made again on Continue, on their branches), under the same
// checks as removing one (only what can be rebuilt); a shared plan's documents go as well
// (they are in the database), its log stays:
//
//   .atf/plans/<id>/away.json     {at, title, shared, person, dirs, freed}: put away here
//   .atf/plans/<id>/events.jsonl  its log, kept (small): the plan can be looked at as it was
//                                 when put away, read-only (src/store.mjs refuses writes)
//   .atf/plans/<id>/remote.json   where it syncs (kept: Continue syncs it from there)
//   .atf/plans/<id>/scratch/      kept: never shared, only this devpod has it
//   (gone: docs/ and docsync.json, the documents: fetched again on Continue)
//
// A solo plan has nothing to fetch it back from: its folder stays (the log and documents
// are small), only its task directories go. While put away a plan is read-only (looked at
// as it was). Continue: a shared plan synced (what others did meanwhile, its documents),
// the stub gone; a solo plan's stub gone. The sync process leaves a plan put away alone
// (src/syncd.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { loadPlan, planDir, readEvents } from './store.mjs';
import { isShared, openRemote, pendingOf, remoteConfig } from './sync.mjs';
import { planDisk, processCwds, removeTaskDir, sizeOfPlanCopy } from './disk.mjs';
import { syncShared, unsyncedDocs } from './docsync.mjs';
import { call, daemonUp } from './sessions.mjs';
import { ensureWorkspace } from './workspace.mjs';

const awayFile = (root, id) => path.join(planDir(root, id), 'away.json');
// what a shared plan's local copy loses: its documents (any size, any format); the rest
// (log, state, sync position) is small and lets it be looked at while put away
const DROP = new Set(['docs', 'docsync.json']);

/** Put away on this devpod: its stub ({at, title, shared, person, dirs, freed}), or null. */
export function awayOf(root, id) {
  try {
    return JSON.parse(fs.readFileSync(awayFile(root, id), 'utf8'));
  } catch {
    return null;
  }
}
export const isAway = (root, id) => fs.existsSync(awayFile(root, id));

/** The plans put away in a project: [{id, ...stub}], latest first. */
export function awayPlans(root) {
  const dir = path.join(root, 'plans');
  let ids = [];
  try {
    ids = fs.readdirSync(dir);
  } catch {}
  return ids
    .map((id) => ({ id, ...awayOf(root, id) }))
    .filter((x) => x.at)
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** The plan's sessions running in the session daemon (its coordinator, its agents): [{id, name, role}]. */
function liveSessions(root, id) {
  try {
    if (!daemonUp()) return [];
    const list = call({ op: 'list', rid: 1 }).list ?? [];
    const r = fs.realpathSync(root);
    const same = (x) => {
      try {
        return fs.realpathSync(x) === r;
      } catch {
        return false;
      }
    };
    return list.filter((s) => !s.exited && s.meta?.plan === id && (!s.meta.root || same(s.meta.root))).map((s) => ({ id: s.id, name: s.meta?.name ?? s.name, role: s.meta?.role ?? null }));
  } catch {
    return [];
  }
}

/**
 * What putting plan `id` away would do: {plan, title, shared, dirs (planDisk, open tasks
 * too), copy (bytes of a shared plan's local copy that would go), scratch (bytes kept),
 * blockers: [text], freed}. Blockers: a task directory that holds something (changes not
 * committed, commits on no branch, a process working there), its coordinator or agents
 * running, and for a shared plan what only this devpod has (events not synced, documents
 * changed here or held). `syncFirst`: a shared plan synced before (what can go up, goes).
 */
export async function putAwayReport(root, id, { cwds = processCwds(), syncFirst = true } = {}) {
  const st = loadPlan(root, id);
  const shared = isShared(root, id);
  const r = { plan: id, title: st.title ?? st.meta?.title ?? id, shared, dirs: [], copy: 0, scratch: 0, blockers: [], freed: 0, synced: null };
  if (isAway(root, id)) r.blockers.push('put away already (atf plan continue)');
  if (shared && syncFirst) {
    try {
      const { remote, close } = await openRemote(remoteConfig(root, id));
      try {
        const s = await syncShared(root, id, remote, { id: 'human', role: 'human' });
        r.synced = s.ok ? true : s.error;
      } finally {
        close();
      }
    } catch (e) {
      r.synced = e.message;
    }
  }
  r.dirs = planDisk(root, loadPlan(root, id), { cwds, open: true }).filter((x) => x.here);
  for (const x of r.dirs) if (x.holds.length) r.blockers.push(`${x.task} (${x.name}): ${x.holds.join('; ')}`);
  const live = liveSessions(root, id);
  if (live.length) r.blockers.push(`running: ${live.map((s) => s.name).join(', ')} (stop ${live.length > 1 ? 'them' : 'it'} first)`);
  if (shared) {
    const pending = pendingOf(root, id).length;
    if (pending) r.blockers.push(`${pending} change${pending > 1 ? 's' : ''} not synced yet${typeof r.synced === 'string' ? ` (${r.synced})` : ''}: only this devpod has ${pending > 1 ? 'them' : 'it'}`);
    for (const d of unsyncedDocs(root, id)) r.blockers.push(`document ${d.path}: ${d.why}`);
    r.copy = sizeOfPlanCopy(planDir(root, id), new Set(fs.readdirSync(planDir(root, id)).filter((f) => !DROP.has(f))));
  }
  r.scratch = sizeOfPlanCopy(path.join(planDir(root, id), 'scratch'));
  r.freed = r.dirs.reduce((n, x) => n + x.size - x.kept.reduce((k, y) => k + y.size, 0), 0) + r.copy;
  return r;
}

/**
 * Put plan `id` away (putAwayReport first; refused while it has blockers): its task
 * directories removed, a shared plan's local copy too but the stub. Returns the report with
 * {done: true, removed: [task], keptAt: [paths]}.
 */
export async function putAway(root, id, { cwds = processCwds(), person = null } = {}) {
  const r = await putAwayReport(root, id, { cwds });
  if (r.blockers.length) throw Object.assign(new Error(`${id} not put away: ${r.blockers.join('; ')}`), { report: r });
  const projDir = path.dirname(root);
  const removed = [];
  const keptAt = [];
  for (const x of r.dirs) {
    const d = removeTaskDir(x.dir, { projDir, cwds });
    removed.push(x.task);
    if (d.keptAt) keptAt.push(d.keptAt);
  }
  const stub = { at: new Date().toISOString(), title: r.title, shared: r.shared, person, dirs: removed, freed: r.freed };
  fs.writeFileSync(awayFile(root, id), JSON.stringify(stub, null, 2));
  if (r.shared) for (const f of DROP) fs.rmSync(path.join(planDir(root, id), f), { recursive: true, force: true });
  return { ...r, done: true, removed, keptAt };
}

/**
 * Continue plan `id` here: a shared plan synced (what others did meanwhile, its documents),
 * then the stub goes; a solo plan's stub goes. The task directories put away are made again
 * for the tasks still open (each on its branch, from the shared clone; finished meanwhile:
 * not), with the files set aside from them (a .env: src/workspace.mjs restoreKept). Returns
 * {plan, shared, events, restored: [{task, dir, files, stillKept}], failed: [{task, error}]}.
 */
export async function continuePlan(root, id, { actor = { id: 'human', role: 'human' }, person = null } = {}) {
  const stub = awayOf(root, id);
  if (!stub) throw new Error(`${id} is not put away here`);
  // writable again first (syncing writes conflicts, if any); put back if it fails
  fs.rmSync(awayFile(root, id), { force: true });
  if (stub.shared || remoteConfig(root, id)) {
    try {
      const { remote, close } = await openRemote(remoteConfig(root, id));
      try {
        fs.mkdirSync(path.join(planDir(root, id), 'docs'), { recursive: true });
        const s = await syncShared(root, id, remote, actor, person); // what others did meanwhile, the documents
        if (!s.ok) throw new Error(`${id} could not be synced: ${s.error}`);
      } finally {
        close();
      }
    } catch (e) {
      fs.writeFileSync(awayFile(root, id), JSON.stringify(stub, null, 2));
      throw e;
    }
  }
  // the task directories back, for what is still open (a failure is reported, not fatal:
  // the plan is back; `atf workspace <task>` makes one later)
  const TERMINAL = new Set(['done', 'cancelled', 'failed']);
  const plan = loadPlan(root, id);
  const restored = [];
  const failed = [];
  for (const task of stub.dirs ?? []) {
    if (!plan.tasks[task] || TERMINAL.has(plan.tasks[task].status)) continue;
    try {
      const w = ensureWorkspace(root, id, plan, task);
      if (w) restored.push({ task, dir: w.dir, files: w.restored ?? [], stillKept: w.stillKept ?? [] });
    } catch (e) {
      failed.push({ task, error: e.message });
    }
  }
  return { plan: id, shared: !!stub.shared, events: readEvents(root, id).length, restored, failed };
}
