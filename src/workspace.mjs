// A directory per task (docs/team-plans.md): a task someone implements gets a folder of its
// own in the plan's project folder, with a worktree per repository it touches and one
// branch for the task in all of them. The log records the folder's name, the branch and the
// repositories by remote URL (task.workspace), never a path: each devpod resolves it
// against its own project folder (where the plan lives there), and rebuilds it from its
// own clones and the pushed branch.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defaultRef, ensureClone, fetchClone, sharedClone } from './repos.mjs';
// (repos.mjs imports sameRepo from here: only called, never used while loading)

const git = (cwd, args, opts = {}) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, ...opts }).toString().trim();
const tryGit = (cwd, args) => {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
};

/** The folder's name for a task: its id and a short form of its title (T3-cancellation-fees). */
export function workspaceName(t) {
  const slug = String(t.title ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 4)
    .join('-')
    .slice(0, 32)
    .replace(/-+$/, '');
  return slug ? `${t.id}-${slug}` : t.id;
}
/** The task's branch: the same in every repository it touches. */
export const workspaceBranch = (planId, t) => `atf/${planId}/${t.id}`;

/** A remote URL in a form to compare (git@host:a/b.git and https://host/a/b are one). */
export function sameRepo(url) {
  return String(url ?? '')
    .trim()
    .replace(/\.git\/?$/, '')
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(':', '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** A local repository: {top, url, name}; null when `dir` is not in one (or it has no origin). */
export function repoInfo(dir) {
  const top = tryGit(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const url = tryGit(top, ['remote', 'get-url', 'origin']);
  return { top, url, name: path.basename(sameRepo(url) || top) };
}

/** The task directory on this devpod (whether it exists or not). */
export const workspaceDir = (root, ws) => path.join(path.dirname(root), ws.name);

/** The nearest task up the tree (itself first) with a directory: {task, ...workspace} or null. */
export function workspaceOf(plan, taskId) {
  const t = plan.tasks[taskId];
  if (!t) return null;
  for (const id of [...(t.path ?? []), t.id].reverse()) { // (path: its ancestors, not itself)
    const ws = plan.tasks[id]?.workspace;
    if (ws) return { task: id, ...ws };
  }
  return null;
}

/** Clones of the repository `url` in the project folder (two levels deep), the first is used. */
export function findClone(projDir, url) {
  const want = sameRepo(url);
  const out = [];
  const look = (dir, depth) => {
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const d = path.join(dir, e.name);
      if (fs.existsSync(path.join(d, '.git'))) {
        if (sameRepo(tryGit(d, ['remote', 'get-url', 'origin'])) === want) out.push(d);
      } else if (depth > 1) look(d, depth - 1);
    }
  };
  look(projDir, 2);
  return out;
}

/**
 * Make (or complete) a task's directory: a worktree per repository on the task's branch.
 * `repos`: local repositories to add (paths: any clone of it on this devpod); the recorded
 * ones missing here are rebuilt from a clone in the project folder. Returns {dir, made:
 * [{name, at, how}], missing: [{name, url}], record: {name, branch, repos}}; `record` is
 * what the log keeps.
 */
export function makeWorkspace({ root, planId, task, recorded = null, repos = [], branch = null, base = null }) {
  const name = recorded?.name ?? workspaceName(task);
  branch = recorded?.branch ?? branch ?? workspaceBranch(planId, task);
  const dir = workspaceDir(root, { name });
  const projDir = path.dirname(root);
  const want = new Map((recorded?.repos ?? []).map((r) => [sameRepo(r.url), { ...r, source: null }]));
  for (const p of repos) {
    const info = repoInfo(path.resolve(p));
    if (!info) throw new Error(`not a git repository: ${p}`);
    if (!info.url) throw new Error(`${info.top} has no remote "origin": a task's repositories are recorded by their URL (git remote add origin …)`);
    const key = sameRepo(info.url);
    want.set(key, { name: want.get(key)?.name ?? info.name, url: info.url, source: info.top });
  }
  const made = [];
  const missing = [];
  for (const r of want.values()) {
    const at = path.join(dir, r.name);
    if (fs.existsSync(at)) {
      made.push({ name: r.name, at, how: 'there' });
      continue;
    }
    // the clone it is made from: the shared one (src/repos.mjs: one per repository on this
    // devpod, made from a clone of it here when there is one, else from its URL); a clone in
    // the project folder only when it has the task's branch and the shared one not (work of
    // an older plan, not pushed)
    const own = r.source ?? findClone(projDir, r.url)[0] ?? null;
    let source = sharedClone(r.url);
    const hasBranch = (c) => !!tryGit(c, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (own && hasBranch(own) && !(source && hasBranch(source))) source = own;
    else if (!source) {
      try {
        source = ensureClone(r.url, { from: own }).bare;
      } catch (e) {
        if (!own) {
          missing.push({ name: r.name, url: r.url, error: e.message });
          continue;
        }
        source = own; // the remote out of reach: the clone here, as before
      }
    }
    const shared = source !== own;
    if (shared) fetchClone(source);
    tryGit(source, ['worktree', 'prune']); // a task directory removed by hand: its branch free again
    fs.mkdirSync(dir, { recursive: true });
    const local = tryGit(source, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (local) {
      git(source, ['worktree', 'add', at, branch]);
      made.push({ name: r.name, at, how: 'its branch' });
      continue;
    }
    // pushed by whoever worked on it before (another devpod): carried on from there
    tryGit(source, ['fetch', '--quiet', 'origin', `${branch}:refs/remotes/origin/${branch}`]);
    if (tryGit(source, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])) {
      git(source, ['worktree', 'add', '--track', '-b', branch, at, `origin/${branch}`]);
      made.push({ name: r.name, at, how: 'the pushed branch' });
      continue;
    }
    // a new branch from the base the coordinator gave (a branch here or on the remote), else
    // the repository's default branch (origin/HEAD): never what a clone happens to have checked
    // out (a shared clone's is nobody's); not tracking it, so a plain push never lands on main
    let from = base;
    if (from && !tryGit(source, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`]) && tryGit(source, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${from}`])) from = `origin/${from}`;
    if (!from && shared) from = defaultRef(source);
    git(source, ['worktree', 'add', '--no-track', '-b', branch, at, ...(from ? [from] : [])]);
    made.push({ name: r.name, at, how: `a new branch from ${from ?? tryGit(source, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'HEAD'}` });
  }
  const record = { name, branch, repos: [...want.values()].map(({ name: n, url }) => ({ name: n, url })) };
  const restored = restoreKept(dir, projDir, missing.map((m) => m.name));
  return { dir, made, missing, record, restored: restored.back, stillKept: restored.left };
}

/**
 * Files set aside when task directory `dir` was removed (src/disk.mjs: ignored, not build
 * output: a .env, editor settings, an agent's notes; in <projDir>/.atf/kept/<dir name>)
 * moved back now it is made again. File by file, never over one that is there (left kept,
 * reported); not into a repository not made (`skip`: its checkout's place stays free).
 * {back: [path], left: [path]} relative to `dir`; the kept folder goes once empty.
 */
export function restoreKept(dir, projDir, skip = []) {
  const from = path.join(projDir, '.atf', 'kept', path.basename(dir));
  const r = { back: [], left: [] };
  if (!fs.existsSync(from)) return r;
  const walk = (rel) => {
    const at = path.join(from, rel);
    const st = fs.lstatSync(at);
    if (st.isDirectory()) {
      for (const n of fs.readdirSync(at)) walk(path.join(rel, n));
      if (rel && !fs.readdirSync(at).length) fs.rmdirSync(at);
      return;
    }
    const to = path.join(dir, rel);
    if (skip.includes(rel.split(path.sep)[0]) || fs.existsSync(to)) return void r.left.push(rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(at, to);
    r.back.push(rel);
  };
  walk('');
  if (!fs.readdirSync(from).length) fs.rmdirSync(from);
  return r;
}

/**
 * Before an agent or a task's coordinator starts: the task's directory (the nearest up the
 * tree) made here when the plan records it but this devpod lacks it, or some of its
 * repositories (another person's devpod, a fresh one): from a clone in the project folder and
 * the pushed branch. null: no directory recorded. {task, dir, made}: made, what was made now.
 * Throws when a repository has no clone here, naming it: not to work in the wrong place.
 */
export function ensureWorkspace(root, planId, plan, taskId) {
  const ws = workspaceOf(plan, taskId);
  if (!ws) return null;
  const dir = workspaceDir(root, ws);
  if ((ws.repos ?? []).every((r) => fs.existsSync(path.join(dir, r.name)))) return { task: ws.task, dir, made: [] };
  const r = makeWorkspace({ root, planId, task: plan.tasks[ws.task], recorded: ws });
  if (r.missing.length) {
    const names = r.missing.map((m) => `${m.name} (${m.url})`).join(', ');
    throw new Error(`${ws.task}'s directory cannot be made on this devpod: ${names} could not be cloned (${r.missing[0].error ?? 'no access'}). Check you can reach it (or clone it into ${path.dirname(root)}), then start again (atf workspace ${ws.task} makes the directory)`);
  }
  return { task: ws.task, dir, made: r.made.filter((m) => m.how !== 'there'), restored: r.restored, stillKept: r.stillKept };
}

/**
 * The task directories of a plan coming back to work (continued: src/away.mjs; reopened:
 * src/actions.mjs, atf plan status active) made again here: the open tasks' recorded ones
 * missing on this devpod, each on its branch, with what was set aside from it. `only`: those
 * tasks (put away here); else, in a shared plan, the ones `email` made (or nobody's): a
 * teammate's belongs on their devpod. {restored: [{task, dir, files, stillKept}], failed:
 * [{task, error}]}: a failure is said, not fatal (atf workspace <task> makes it later).
 */
export function remakeTaskDirs(root, planId, plan, { only = null, email = null } = {}) {
  const TERMINAL = new Set(['done', 'cancelled', 'failed']);
  const restored = [];
  const failed = [];
  for (const id of only ?? plan.order) {
    const t = plan.tasks[id];
    if (!t?.workspace || TERMINAL.has(t.status) || fs.existsSync(workspaceDir(root, t.workspace))) continue;
    if (!only && plan.shared && t.workspace.person && t.workspace.person !== email) continue;
    try {
      const w = ensureWorkspace(root, planId, plan, id);
      if (w) restored.push({ task: id, dir: w.dir, files: w.restored ?? [], stillKept: w.stillKept ?? [] });
    } catch (e) {
      failed.push({ task: id, error: e.message });
    }
  }
  return { restored, failed };
}

/** What remakeTaskDirs did, said in a line ('' when nothing): after "reopened" or "continued". */
export function remadeText({ restored, failed }) {
  const parts = [];
  if (restored.length) parts.push(`task directories back: ${restored.map((x) => `${x.task}${x.files.length ? ` (with ${x.files.join(', ')})` : ''}`).join(', ')}`);
  if (failed.length) parts.push(`not made: ${failed.map((x) => `${x.task} (${x.error})`).join('; ')}`);
  return parts.join('; ');
}

/**
 * The plan's task directories as the coordinator sees them: [{task, title, status, name,
 * branch, repos, person, here}], and repositories that more than one open task changes:
 * [{repo, tasks: [{task, person}]}].
 */
export function workspacesOf(plan, root = null) {
  const TERMINAL = new Set(['done', 'cancelled', 'failed']);
  const list = [];
  for (const id of plan.order) {
    const t = plan.tasks[id];
    if (!t.workspace) continue;
    list.push({ task: id, title: t.title, status: t.status, ...t.workspace, here: root ? fs.existsSync(workspaceDir(root, t.workspace)) : null });
  }
  const byRepo = new Map();
  for (const w of list) {
    if (TERMINAL.has(w.status)) continue;
    for (const r of w.repos) {
      const k = sameRepo(r.url);
      byRepo.set(k, [...(byRepo.get(k) ?? []), { task: w.task, person: w.person ?? null, repo: r.name }]);
    }
  }
  const shared = [...byRepo.values()].filter((x) => x.length > 1).map((x) => ({ repo: x[0].repo, tasks: x.map(({ task, person }) => ({ task, person })) }));
  return { list, shared };
}

// ---- the plan's repositories (docs/team-plans.md, Repositories): where its tasks worked

const localCache = new Map(); // project folder -> {at, urls: Set(sameRepo)}
/** The repositories on this devpod in the project folder (two levels deep, task directories included), as sameRepo keys. */
export function localRepos(projDir) {
  const hit = localCache.get(projDir);
  if (hit && Date.now() - hit.at < 30_000) return hit.urls;
  const urls = new Set();
  const add = (d) => {
    const u = tryGit(d, ['remote', 'get-url', 'origin']);
    if (u) urls.add(sameRepo(u));
  };
  if (fs.existsSync(path.join(projDir, '.git'))) add(projDir);
  const look = (dir, depth) => {
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const d = path.join(dir, e.name);
      if (fs.existsSync(path.join(d, '.git'))) add(d);
      else if (depth > 1) look(d, depth - 1);
    }
  };
  look(projDir, 2);
  localCache.set(projDir, { at: Date.now(), urls });
  return urls;
}

/**
 * The repositories the plan's tasks worked in: [{key, name, url, path, changed, tasks:
 * [{task, title, status, person, branch, how}], here}], changed ones first. A task worked
 * in one when its snapshots differ there (how: 'changed'), or it has a task directory with
 * it (how: 'directory': its work not ended yet, or nothing changed). A task still at work
 * without a directory is known once it leaves in_progress. `root`: this devpod's `.atf`,
 * for `here` (a clone of it in the project folder).
 */
export function repositoriesOf(plan, root = null) {
  const repos = new Map();
  const keyOf = (r) => (r.url ? sameRepo(r.url) : `path:${r.path}`);
  const entry = (r) => {
    const key = keyOf(r);
    let e = repos.get(key);
    if (!e) repos.set(key, (e = { key, name: r.url ? path.basename(sameRepo(r.url)) : r.name ?? (r.path === '.' ? 'the project folder' : r.path), url: r.url ?? null, path: r.path ?? null, changed: false, tasks: [] }));
    return e;
  };
  const note = (e, t, how, branch = null) => {
    const had = e.tasks.find((x) => x.task === t.id);
    if (had) {
      if (how === 'changed') had.how = 'changed';
      had.branch ??= branch;
    } else e.tasks.push({ task: t.id, title: t.title, status: t.status, person: t.holder ?? t.workspace?.person ?? t.owner_person ?? null, branch, how, dir: null });
    // its worktree of it, in its task directory (relative to the project folder)
    const wr = t.workspace?.repos?.find((r) => keyOf(r) === e.key);
    const it = e.tasks.find((x) => x.task === t.id);
    if (wr && !it.dir) it.dir = `${t.workspace.name}/${wr.name}`;
    if (how === 'changed') e.changed = true;
  };
  for (const id of plan.order) {
    const t = plan.tasks[id];
    if (t.workspace) for (const r of t.workspace.repos ?? []) note(entry(r), t, 'directory', t.workspace.branch);
    const { start, end } = t.snapshots ?? {};
    if (!end) continue; // still at work (or never started)
    const before = new Map((start?.repos ?? []).map((r) => [keyOf(r), r]));
    for (const r of end.repos ?? []) {
      const s = before.get(keyOf(r));
      // there, untouched: the same commit checked out and the same files (the tree; older
      // snapshots have none: the same commit only)
      if (s && s.head === r.head && (s.tree && r.tree ? s.tree === r.tree : true)) continue;
      note(entry(r), t, 'changed', workspaceOf(plan, id)?.branch ?? null);
    }
  }
  // the ones the plan lists (atf plan repo add): read, or changed by its tasks
  for (const r of Object.values(plan.repos ?? {})) {
    const e = entry({ url: r.url });
    e.registered = true;
    e.why = r.why ?? null;
    e.link = r.name ?? null;
    if (r.found) (e.found = true), (e.foundAt = r.at ?? null); // cloned behind ATF's back, taken in (src/planrepos.mjs)
  }
  const projDir = root ? path.dirname(root) : null;
  const here = projDir ? localRepos(projDir) : null;
  const taskDirs = new Set(Object.values(plan.tasks).map((t) => t.workspace?.name).filter(Boolean));
  /** Where a repository is in the project folder (relative): its link (atf plan repo), a clone of its own, its path. */
  const atOf = (e) => {
    if (!projDir) return null;
    if (e.link && fs.existsSync(path.join(projDir, e.link))) return e.link;
    if (!e.url) return e.path && fs.existsSync(path.resolve(projDir, e.path)) ? e.path : null;
    const own = findClone(projDir, e.url).find((d) => fs.statSync(path.join(d, '.git')).isDirectory() && !taskDirs.has(path.relative(projDir, d).split(path.sep)[0]));
    return own ? path.relative(projDir, own) : null;
  };
  return [...repos.values()]
    .map((e) => ({ ...e, at: atOf(e), tasks: e.tasks.map((x) => ({ ...x, dir: x.dir && projDir && fs.existsSync(path.join(projDir, x.dir)) ? x.dir : null })), here: !here ? null : e.url ? here.has(e.key) || !!sharedClone(e.url) || !!(e.foundAt && fs.existsSync(path.join(projDir, e.foundAt))) : fs.existsSync(path.resolve(projDir, e.path ?? '.')) }))
    .sort((a, b) => b.changed - a.changed || b.tasks.length - a.tasks.length || a.name.localeCompare(b.name));
}

/** The repositories a task worked in, its parts' included (as repositoriesOf, with only its own tasks). */
export function taskRepositories(plan, taskId, root = null, all = repositoriesOf(plan, root)) {
  const mine = (id) => id === taskId || (plan.tasks[id]?.path ?? []).includes(taskId);
  return all
    .map((r) => ({ ...r, tasks: r.tasks.filter((x) => mine(x.task)) }))
    .filter((r) => r.tasks.length)
    .map((r) => ({ ...r, changed: r.tasks.some((x) => x.how === 'changed') }));
}
