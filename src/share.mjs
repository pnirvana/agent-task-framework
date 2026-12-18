// Sharing a plan, and joining a shared one (docs/team-plans.md, Private plans, and sharing
// one). A plan is private until its person shares it: its log goes to the remote in its
// order and is the shared plan's beginning; nothing in it is rewritten but the person on
// events from before people were recorded (the sharer's). `human` stays `human`: it is the
// writer's person. Others join it, choosing where it lives on their devpod.
import { inviteTakenUp } from './invite.mjs';
import { needTeam } from './team.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userConfigDir } from './config.mjs';
import { readConfigFile } from './toml.mjs';
import { currentPerson, NO_PERSON } from './person.mjs';
import { docsDir, eventsPath, initRoot, loadPlan, planDir, readEvents, registerRoot, resolveActor, scratchDir, setCurrentPlan, transact, withLock, ROOT_NAME } from './store.mjs';
import { moveCursorsBack, openRemote, remoteConfig, setRemote } from './sync.mjs';
import { fold } from './core.mjs';
import { syncFromScratch, syncShared } from './docsync.mjs';
import { eventsText, scanPatterns, scanSecrets } from './secrets.mjs';

/** Throws when a plan's log looks like it holds a secret: which events (seq), which rules. */
function checkLog(events) {
  if (process.env.ATF_ALLOW_SECRET === '1') return;
  // one scan of the whole log (gitleaks once), each line mapped back to its event
  const lines = [];
  const of = [];
  for (const e of events)
    for (const l of eventsText([e]).split('\n'))
      if (l) (lines.push(l), of.push(e));
  if (!lines.length) return;
  let found;
  try {
    found = scanSecrets(lines.join('\n'));
  } catch {
    found = scanPatterns(lines.join('\n'));
  }
  const by = new Map();
  for (const f of found) {
    const e = of[f.line - 1];
    if (e) by.set(e, new Set([...(by.get(e) ?? []), f.rule]));
  }
  const hits = [...by].map(([e, rules]) => `#${e.seq}${e.task ? ` (${e.task})` : ''}: ${[...rules].join(', ')}`);
  if (hits.length) throw new Error(`not shared: its log looks like it holds secrets, which would go to the team: ${hits.slice(0, 10).join('; ')}${hits.length > 10 ? ` and ${hits.length - 10} more` : ''}. A log is not rewritten: if they are secrets, rotate them first; then (or if they are none) again with --allow-secret`);
}

/** A remote named on the command line: `dir:<path>`, else the team's Postgres ([team]). */
export async function remoteFromArg(arg) {
  if (arg && String(arg).startsWith('dir:')) return { kind: 'dir', path: path.resolve(String(arg).slice(4)) };
  if (arg && arg !== 'postgres' && arg !== true) throw new Error(`where to share: postgres (the team's: [team] in your config) or dir:<path>`);
  const { pgSettings } = await import('./remotes/postgres.mjs');
  const s = pgSettings({}); // checks [team] has what it needs
  // where the plan is: pinned on the plan; who you are and your token stay in your config
  return { kind: 'postgres', host: s.host, ...(s.port ? { port: s.port } : {}), ...(s.database ? { database: s.database } : {}), ...(s.ssl ? { ssl: s.ssl } : {}) };
}

/** Share a private plan. Returns {copied, missing, pushed}; throws when it cannot. */
export async function sharePlan({ root, planId, remoteCfg, actor = resolveActor() }) {
  needTeam('not shared');
  if (remoteConfig(root, planId)) throw new Error(`${planId} is shared already (atf plan sync)`);
  const me = currentPerson(root);
  if (!me) throw new Error(NO_PERSON);
  // its whole log goes to the team: checked for secrets first, as every event of a shared
  // plan is when written (src/secrets.mjs); its documents are checked as they are synced
  checkLog(readEvents(root, planId));
  const { remote, close } = await openRemote(remoteCfg);
  try {
    if ((await remote.pull(planId, 0)).length) throw new Error(`a shared plan ${planId} is there already: join it (atf plan join ${planId}), or share another`);
    // events from before people were recorded: the sharer's
    withLock(root, planId, () => {
      const evs = readEvents(root, planId);
      if (evs.every((e) => e.actor?.person)) return;
      const file = eventsPath(root, planId);
      const out = evs.map((e) => (e.actor?.person ? e : { ...e, actor: { ...(e.actor ?? {}), person: me.email } }));
      fs.writeFileSync(file + '.share', out.map((e) => JSON.stringify(e)).join('\n') + '\n');
      fs.renameSync(file + '.share', file);
    });
    // listed documents (paths into this project): copied into the plan's documents folder
    const st = loadPlan(root, planId);
    const proj = path.dirname(root);
    const docs = docsDir(root, planId);
    fs.mkdirSync(docs, { recursive: true });
    const copied = [];
    const missing = [];
    for (const d of st.docs ?? []) {
      const src = path.resolve(proj, d);
      if (src.startsWith(docs + path.sep)) continue;
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
        missing.push(d);
        continue;
      }
      const rel = src.startsWith(proj + path.sep) ? path.relative(proj, src) : path.basename(src);
      const dest = path.join(docs, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) fs.copyFileSync(src, dest);
      copied.push({ from: d, to: path.relative(proj, dest) });
    }
    transact(root, planId, actor, () => [
      ...((st.docs ?? []).length ? [{ type: 'plan.updated', data: { docs: missing } }] : []),
      { type: 'plan.shared', data: { kind: remoteCfg.kind, ...(copied.length ? { copied } : {}) } },
    ]);
    // backed up before (src/backup.mjs syncs through the same sync.json and docsync.json):
    // the team's server has none of it, so all of it goes, from its first event. Its backup
    // stops with this: a shared plan is not backed up
    syncFromScratch(root, planId);
    setRemote(root, planId, remoteCfg);
    const r = await syncShared(root, planId, remote, actor, me); // the log and the documents
    if (!r.ok) throw new Error(`shared, but not pushed yet: ${r.error} (the sync process pushes it when it can)`);
    return { copied, missing, pushed: r.pushed };
  } finally {
    close();
  }
}

/**
 * What the team's server has of shared plan `planId` against this devpod's log: complete (the
 * same events, from plan.created), or what is missing there, what only it has.
 */
export function compareShared(local, there) {
  const ids = new Set(there.map((e) => e.id));
  const mine = new Set(local.map((e) => e.id));
  const missing = local.filter((e) => !ids.has(e.id));
  const onlyThere = there.filter((e) => !mine.has(e.id));
  const startsRight = there[0]?.type === 'plan.created';
  return { complete: !missing.length && !onlyThere.length && startsRight, missing: missing.length, onlyThere, startsRight, there: there.length, here: local.length };
}

/**
 * Share plan `planId` again, in full: its copy on the team's server was left incomplete (a
 * backed-up plan shared before ATF synced it from scratch: only what came after the
 * backup). This devpod's log is the plan: the copy there is removed (only while nobody else
 * wrote to it: pushed again, their events would become yours) and the whole log pushed again,
 * its documents too. A log the faulty sync left out of order is put back in the order it
 * was written. Refused while the server has events this devpod has not. `dry`: only what it
 * would do. Returns {complete, missing, there, here, reordered, removed, pushed}.
 */
export async function shareAgain({ root, planId, actor = resolveActor(), dry = false }) {
  needTeam('not shared again');
  const cfg = remoteConfig(root, planId);
  if (!cfg) throw new Error(`${planId} is not shared: atf plan share`);
  const me = currentPerson(root);
  if (!me) throw new Error(NO_PERSON);
  const { remote, close } = await openRemote(cfg);
  try {
    const there = await remote.pull(planId, 0);
    const c = compareShared(readEvents(root, planId), there);
    const others = [...new Set(there.map((e) => e.actor?.person).filter((p) => p && p !== me.email))];
    const r = { complete: c.complete, missing: c.missing, there: c.there, here: c.here, startsRight: c.startsRight, others };
    if (c.onlyThere.length) throw Object.assign(new Error(`the team's copy of ${planId} has ${c.onlyThere.length} event(s) this devpod has not (${[...new Set(c.onlyThere.map((e) => e.actor?.person ?? '?'))].join(', ')}): atf plan sync first; it is not shared again`), { report: r });
    if (others.length) throw Object.assign(new Error(`others wrote to ${planId} (${others.join(', ')}): it is not shared again (their events would become yours)`), { report: r });
    if (c.complete || dry) return r;
    // the log in the order it was written (the faulty sync could append what it had pushed
    // after what it had not): this devpod's own events, by their time
    const reordered = withLock(root, planId, () => {
      const evs = readEvents(root, planId);
      const sorted = evs.map((e, i) => ({ e, i })).sort((a, b) => String(a.e.ts).localeCompare(String(b.e.ts)) || a.i - b.i).map((x, i) => ({ ...x.e, seq: i + 1 }));
      if (sorted.every((e, i) => e.id === evs[i].id && e.seq === evs[i].seq)) return false;
      const file = eventsPath(root, planId);
      fs.writeFileSync(file + '.again', sorted.map((e) => JSON.stringify(e)).join('\n') + '\n');
      fs.renameSync(file + '.again', file);
      fs.writeFileSync(path.join(planDir(root, planId), 'state.json'), JSON.stringify(fold(sorted), null, 2));
      moveCursorsBack(root, planId, 0);
      return true;
    });
    const removed = await remote.dropPlan(planId, me.email);
    syncFromScratch(root, planId);
    const s = await syncShared(root, planId, remote, actor, me);
    if (!s.ok) throw new Error(`its copy was removed, but not pushed again yet: ${s.error} (atf plan share --again once more, or the sync process pushes it)`);
    return { ...r, reordered, removed, pushed: s.pushed ?? 0 };
  } finally {
    close();
  }
}

/** Where New plan makes projects ([web] projects_dir, ~/atf/projects). */
export function projectsDir() {
  let d = '~/atf/projects';
  try {
    d = readConfigFile(userConfigDir()).data?.web?.projects_dir || d;
  } catch {}
  return path.resolve(d.replace(/^~(?=$|\/)/, os.homedir()));
}
/** A folder name from a plan's title (its first words). */
export const slug = (t) =>
  String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, 4)
    .join('-');

/**
 * Join a shared plan: its log fetched into `dir` (a project: made an ATF project if it is
 * not one), else a new project named after the plan in your projects folder. Returns
 * {root, dir, title, events}.
 */
export async function joinPlan({ planId, remoteCfg, dir = null, again = false }) {
  needTeam('not joined');
  const { remote, close } = await openRemote(remoteCfg);
  try {
    const evs = await remote.pull(planId, 0);
    if (!evs.length) throw new Error(`there is no shared plan ${planId}`);
    // again (its copy here made from an incomplete one, shared again since): this copy put
    // aside in .atf/kept, unless it has what the team's has not (yours, not pushed yet)
    if (again && dir && fs.existsSync(eventsPath(path.join(path.resolve(dir), ROOT_NAME), planId))) {
      const root = path.join(path.resolve(dir), ROOT_NAME);
      const there = new Set(evs.map((e) => e.id));
      const only = readEvents(root, planId).filter((e) => !there.has(e.id));
      if (only.length) throw new Error(`${planId} here has ${only.length} event(s) the team's copy has not: atf plan sync first (or put them aside yourself: ${planDir(root, planId)})`);
      const kept = path.join(root, 'kept', `${planId}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.renameSync(planDir(root, planId), kept);
    }
    const title = evs.find((e) => e.type === 'plan.created')?.data?.title ?? planId;
    const folder = path.resolve(dir ?? path.join(projectsDir(), slug(title) || planId));
    fs.mkdirSync(folder, { recursive: true });
    const root = fs.existsSync(path.join(folder, ROOT_NAME)) ? path.join(folder, ROOT_NAME) : initRoot(folder);
    if (fs.existsSync(eventsPath(root, planId))) throw new Error(`${planId} is here already: ${planDir(root, planId)} (its copy from an incomplete one: atf plan join ${planId} --again)`);
    setRemote(root, planId, remoteCfg);
    fs.mkdirSync(docsDir(root, planId), { recursive: true });
    const r = await syncShared(root, planId, remote, resolveActor({ id: 'human', role: 'human' }), currentPerson(root)); // the log and the documents
    if (!r.ok) throw new Error(r.error);
    fs.mkdirSync(scratchDir(root, planId), { recursive: true });
    registerRoot(root);
    setCurrentPlan(root, planId);
    // left it before (src/leave.mjs): on it again; the sync process pushes it
    const me = currentPerson(root)?.email ?? null;
    const back = !!(me && loadPlan(root, planId).left?.[me]);
    if (back) transact(root, planId, resolveActor({ id: 'human', role: 'human' }), () => [{ type: 'plan.left', data: { person: me, back: true, message: `${me} joined again` } }]);
    // invited (src/invite.mjs): taken up, so the others see it and it leaves your invites
    const invited = me ? inviteTakenUp(root, planId, { email: me, actor: resolveActor({ id: 'human', role: 'human' }) }) : false;
    return { root, dir: folder, title, events: evs.length, back, invited };
  } finally {
    close();
  }
}
