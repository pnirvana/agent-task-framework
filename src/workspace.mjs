// A directory per task (docs/team-plans.md): a task someone implements gets a folder of its
// own in the plan's project folder, with a worktree per repository it touches and one
// branch for the task in all of them. The log records the folder's name, the branch and the
// repositories by remote URL (task.workspace), never a path: each devpod resolves it
// against its own project folder (where the plan lives there), and rebuilds it from its
// own clones and the pushed branch.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
    const source = r.source ?? findClone(projDir, r.url)[0];
    if (!source) {
      missing.push({ name: r.name, url: r.url });
      continue;
    }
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
    git(source, ['worktree', 'add', '-b', branch, at, ...(base ? [base] : [])]);
    made.push({ name: r.name, at, how: `a new branch from ${base ?? tryGit(source, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'HEAD'}` });
  }
  const record = { name, branch, repos: [...want.values()].map(({ name: n, url }) => ({ name: n, url })) };
  return { dir, made, missing, record };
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
