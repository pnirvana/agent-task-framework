// Sharing a plan, and joining a shared one (docs/team-plans.md, Private plans, and sharing
// one). A plan is private until its person shares it: its log goes to the remote in its
// order and is the shared plan's beginning; nothing in it is rewritten but the person on
// events from before people were recorded (the sharer's). `human` stays `human`: it is the
// writer's person. Others join it, choosing where it lives on their devpod.
import { needTeam } from './team.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userConfigDir } from './config.mjs';
import { readConfigFile } from './toml.mjs';
import { currentPerson, NO_PERSON } from './person.mjs';
import { docsDir, eventsPath, initRoot, loadPlan, planDir, readEvents, registerRoot, resolveActor, scratchDir, setCurrentPlan, transact, withLock, ROOT_NAME } from './store.mjs';
import { openRemote, remoteConfig, setRemote } from './sync.mjs';
import { syncShared } from './docsync.mjs';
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
    setRemote(root, planId, remoteCfg);
    const r = await syncShared(root, planId, remote, actor, me); // the log and the documents
    if (!r.ok) throw new Error(`shared, but not pushed yet: ${r.error} (the sync process pushes it when it can)`);
    return { copied, missing, pushed: r.pushed };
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
const slug = (t) =>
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
export async function joinPlan({ planId, remoteCfg, dir = null }) {
  needTeam('not joined');
  const { remote, close } = await openRemote(remoteCfg);
  try {
    const evs = await remote.pull(planId, 0);
    if (!evs.length) throw new Error(`there is no shared plan ${planId}`);
    const title = evs.find((e) => e.type === 'plan.created')?.data?.title ?? planId;
    const folder = path.resolve(dir ?? path.join(projectsDir(), slug(title) || planId));
    fs.mkdirSync(folder, { recursive: true });
    const root = fs.existsSync(path.join(folder, ROOT_NAME)) ? path.join(folder, ROOT_NAME) : initRoot(folder);
    if (fs.existsSync(eventsPath(root, planId))) throw new Error(`${planId} is here already: ${planDir(root, planId)}`);
    setRemote(root, planId, remoteCfg);
    fs.mkdirSync(docsDir(root, planId), { recursive: true });
    const r = await syncShared(root, planId, remote, resolveActor({ id: 'human', role: 'human' }), currentPerson(root)); // the log and the documents
    if (!r.ok) throw new Error(r.error);
    fs.mkdirSync(scratchDir(root, planId), { recursive: true });
    registerRoot(root);
    setCurrentPlan(root, planId);
    return { root, dir: folder, title, events: evs.length };
  } finally {
    close();
  }
}
