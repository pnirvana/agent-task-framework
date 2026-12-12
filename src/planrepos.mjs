// A plan's repositories as the person and atf-web change them (docs/team-plans.md,
// Repositories; the clone store: src/repos.mjs):
//
//   addPlanRepo    a repository the plan uses, by URL or a clone of it: registered (a
//                  plan.repo event) and its reading checkout linked into the plan's folder
//                  (atf plan repo add, atf-web's Add)
//   takeInFound    clones in the plan's folder it does not list (made behind ATF's back: a
//                  person, an agent running git clone) registered by their remote URL,
//                  marked found: when a coordinator starts and before any cleanup (atf disk,
//                  putting away), and when the person looks (atf plan repo, atf-web)
//   ownClonesOf    the plan's own clones here (found or not), with their size: what can be
//                  handed over to the shared clone (atf plan repo hand-over; atf-web offers it)
//
// Taking in only records; handing a clone over changes the folder, so it stays the person's
// decision (offered, never done by itself).
import fs from 'node:fs';
import path from 'node:path';
import { repoKey } from './core.mjs';
import { loadPlan, transact } from './store.mjs';
import { findClone, repoInfo } from './workspace.mjs';
import { foundRepos, linkRepo, ownClones, sizeOf } from './repos.mjs';

const CLOSED = new Set(['completed', 'failed', 'cancelled']);

/**
 * Plan `planId` uses the repository `arg` (a URL, or a clone of it: its origin). Registered
 * when it is new, its reading checkout linked into the plan's folder (cloned first when this
 * devpod has none). {repo: {url, name, key}, link, registered}. Throws, saying why.
 */
export function addPlanRepo(root, planId, actor, arg, { name = null, why = null } = {}) {
  const projDir = path.dirname(root);
  const st = loadPlan(root, planId);
  let url = String(arg ?? '').trim();
  if (!url) throw new Error('which repository? its URL, or a clone of it');
  let from = null;
  // a clone here (a folder with a work tree): its origin; anything else is the URL (a bare repository's path too)
  const local = path.resolve(projDir, url);
  const info = fs.existsSync(local) && !fs.existsSync(path.join(local, 'HEAD')) ? repoInfo(local) : null;
  if (fs.existsSync(local) && !fs.existsSync(path.join(local, 'HEAD')) && !info) throw new Error(`not a git repository: ${url}`);
  if (info) {
    if (!info.url) throw new Error(`${info.top} has no remote "origin": a plan's repositories are recorded by their URL (git remote add origin …)`);
    url = info.url;
    from = info.top;
  } else from = findClone(projDir, url)[0] ?? null;
  const key = repoKey(url);
  const entry = { url, name: name || st.repos?.[key]?.name || path.basename(key) };
  const link = linkRepo(projDir, entry, { from });
  const registered = !st.repos?.[key];
  if (registered) transact(root, planId, actor, () => [{ type: 'plan.repo', data: { url, name: entry.name, ...(why ? { why: String(why) } : {}) } }]);
  return { repo: { ...entry, key }, link, registered };
}

/**
 * Clones in the plan's folder it does not list, registered by their remote URL and marked
 * found (where: `at`, relative to the plan's folder). Not for a closed or put-away plan
 * (nobody works there), nor a clone without a remote (nothing to record it by).
 * [{name, url, at}]: taken in now.
 */
export function takeInFound(root, planId, actor) {
  const st = loadPlan(root, planId);
  if (CLOSED.has(st.status) || fs.existsSync(path.join(root, 'plans', planId, 'away.json'))) return [];
  const projDir = path.dirname(root);
  const seen = new Set();
  const found = foundRepos(projDir, st).filter((f) => f.url && !seen.has(repoKey(f.url)) && seen.add(repoKey(f.url)));
  if (!found.length) return [];
  const taken = found.map((f) => ({ name: f.name, url: f.url, at: path.relative(projDir, f.at) }));
  transact(root, planId, actor, () =>
    taken.map((f) => ({ type: 'plan.repo', data: { url: f.url, name: f.name, found: true, at: f.at, why: `found: cloned into ${f.at}/` } })),
  );
  return taken;
}

/** takeInFound that never fails its caller (a start, a cleanup): what was taken in, or []. */
export function takeInFoundQuietly(root, planId, actor) {
  try {
    return takeInFound(root, planId, actor);
  } catch {
    return [];
  }
}

/**
 * The plan's own clones in its folder (registered or not; not our links, not task
 * directories) with their size and whether the plan records them as found: what handing
 * over would free. [{at (relative), name, url, size, found}]
 */
export function ownClonesOf(root, plan) {
  const projDir = path.dirname(root);
  return ownClones(projDir, plan).map((c) => ({
    at: path.relative(projDir, c.at),
    name: c.name,
    url: c.url,
    size: sizeOf(c.at),
    found: !!(c.url && plan.repos?.[repoKey(c.url)]?.found),
  }));
}
