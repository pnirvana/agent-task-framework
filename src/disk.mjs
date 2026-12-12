// Disk (docs/team-plans.md, Leaving, putting away, disk): a plan's task directories, with
// their size and whether each can go, and the shared clones. A task directory holds code only
// (a worktree per repository on the task's branch, its build output); what agents and
// coordinators know is the plan's. Removing one is a cleanup, not a state: it comes back
// when someone starts on the task (atf workspace, as on another devpod).
//
// Only what can be rebuilt is removed. Committed work stays on the task's branch in its clone
// (removing a worktree keeps the branch), pushed or not; what holds a directory: changes not
// committed, commits no branch holds (a detached HEAD), a process working in it. Ignored files
// that are not build output (.env, an IDE's settings) and files beside the repositories are
// moved to the plan folder's .atf/kept/<directory>, not lost.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BUILT, sizeOf, storedRepos } from './repos.mjs';
import { workspaceDir } from './workspace.mjs';

const TERMINAL = new Set(['done', 'cancelled', 'failed']);
const tryGit = (cwd, args) => {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  } catch {
    return null;
  }
};
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const built = (rel) => rel.split('/').some((s) => BUILT.has(s));

/**
 * Every process's working directory on this devpod: [{pid, cmd, cwd}] (a session, an agent in
 * any harness, a shell in a terminal). lsof, else /proc; [] when neither answers.
 */
export function processCwds() {
  const out = [];
  try {
    const txt = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fpcn'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, maxBuffer: 64 << 20 }).toString();
    let cur = null;
    for (const l of txt.split('\n')) {
      if (l[0] === 'p') out.push((cur = { pid: Number(l.slice(1)), cmd: '', cwd: '' }));
      else if (cur && l[0] === 'c') cur.cmd = l.slice(1);
      else if (cur && l[0] === 'n') cur.cwd = l.slice(1);
    }
  } catch (e) {
    // lsof exits 1 when some processes cannot be read: what it printed still counts
    const txt = e.stdout?.toString?.() ?? '';
    let cur = null;
    for (const l of txt.split('\n')) {
      if (l[0] === 'p') out.push((cur = { pid: Number(l.slice(1)), cmd: '', cwd: '' }));
      else if (cur && l[0] === 'c') cur.cmd = l.slice(1);
      else if (cur && l[0] === 'n') cur.cwd = l.slice(1);
    }
    if (!out.length && fs.existsSync('/proc'))
      for (const p of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x)))
        try {
          out.push({ pid: Number(p), cmd: fs.readFileSync(`/proc/${p}/comm`, 'utf8').trim(), cwd: fs.readlinkSync(`/proc/${p}/cwd`) });
        } catch {}
  }
  return out.filter((x) => x.cwd && x.pid !== process.pid && x.pid !== process.ppid);
}

/**
 * A task directory: {dir, here, size, repos: [{name, branch, head, dirty, lost, unpushed,
 * ahead, state: merged|pushed|local}], kept: [{path, size}], busy: [{pid, cmd}],
 * holds: [text], canGo}. `cwds`: processCwds(), taken once for many.
 */
export function checkTaskDir(dir, { cwds = processCwds() } = {}) {
  const r = { dir, here: fs.existsSync(dir), size: 0, repos: [], kept: [], busy: [], holds: [], canGo: false };
  if (!r.here) return r;
  const rd = real(dir);
  r.busy = cwds.filter((p) => real(p.cwd) === rd || real(p.cwd).startsWith(rd + path.sep)).map(({ pid, cmd }) => ({ pid, cmd }));
  // a shell in a terminal, an agent, an editor: its working directory is in there
  if (r.busy.length) r.holds.push(`in use: ${r.busy.map((b) => `${b.cmd} (pid ${b.pid})`).join(', ')} ${r.busy.length > 1 ? 'are' : 'is'} working in this folder (a terminal that cd'd there: cd out of it or close it; an agent: stop it)`);
  r.size = sizeOf(dir);
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, e.name);
    if (e.isDirectory() && fs.existsSync(path.join(at, '.git'))) {
      const branch = tryGit(at, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const head = tryGit(at, ['rev-parse', 'HEAD']);
      const dirty = (tryGit(at, ['status', '--porcelain']) ?? '').split('\n').filter(Boolean);
      const count = (args) => Number(tryGit(at, ['rev-list', '--count', ...args]) ?? 0);
      // commits only this worktree holds: a detached HEAD no branch reaches
      const lost = !branch && head ? count(['HEAD', '--not', '--branches', '--remotes', '--tags']) : 0;
      const unpushed = head ? count(['HEAD', '--not', '--remotes']) : 0;
      const base = tryGit(at, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD']) ? 'refs/remotes/origin/HEAD' : null;
      const ahead = head && base ? count(['HEAD', '--not', base]) : null;
      // merged: all of it in the default branch (or nothing done); local: commits only on this devpod (on the branch, kept)
      const state = ahead === 0 ? 'merged' : unpushed ? 'local' : 'pushed';
      const repo = { name: e.name, branch, head, dirty: dirty.length, lost, unpushed, ahead, state };
      r.repos.push(repo);
      if (dirty.length) r.holds.push(`${e.name}: changes not committed (${dirty.length}: ${dirty.slice(0, 3).map((l) => l.replace(/^\s*\S{1,2}\s+/, '')).join(', ')}${dirty.length > 3 ? ', …' : ''})`);
      if (lost) r.holds.push(`${e.name}: ${lost} commit${lost > 1 ? 's' : ''} on no branch (a detached HEAD): make a branch of ${head.slice(0, 8)} first`);
      for (const p of (tryGit(at, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']) ?? '').split('\n').filter(Boolean)) {
        const rel = p.replace(/\/$/, '');
        if (!built(rel)) r.kept.push({ path: path.join(e.name, rel), size: sizeOf(path.join(at, rel)) });
      }
    } else if (!BUILT.has(e.name)) r.kept.push({ path: e.name, size: sizeOf(at) }); // beside the repositories: an agent's notes
  }
  r.canGo = !r.holds.length;
  return r;
}

/**
 * Remove a task directory (checkTaskDir first; refused while it holds something): what is
 * kept moved to <projDir>/.atf/kept/<directory name>, each worktree removed through its
 * clone (the branch stays there), then the directory. {..., removed: true, freed, keptAt}.
 */
export function removeTaskDir(dir, { projDir = path.dirname(dir), cwds = processCwds() } = {}) {
  // (whether its task is finished: planDisk's, the callers'; this checks only what would be lost)
  const r = checkTaskDir(dir, { cwds });
  if (!r.here) return { ...r, removed: false, freed: 0 };
  if (!r.canGo) throw new Error(`${path.basename(dir)} stays: ${r.holds.join('; ')}`);
  const keptAt = r.kept.length ? path.join(projDir, '.atf', 'kept', path.basename(dir)) : null;
  for (const k of r.kept) {
    const to = path.join(keptAt, k.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.rmSync(to, { recursive: true, force: true });
    fs.renameSync(path.join(dir, k.path), to);
  }
  for (const repo of r.repos) {
    const at = path.join(dir, repo.name);
    const common = tryGit(at, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    // clean (checked): --force only lets its ignored build output go with it
    if (common && tryGit(common, ['worktree', 'remove', '--force', at]) === null) tryGit(common, ['worktree', 'prune']);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...r, removed: true, freed: r.size - r.kept.reduce((n, k) => n + k.size, 0), keptAt };
}

/**
 * A plan's disk: its task directories, finished ones whose work is merged first:
 * [{task, title, status, name, branch, finished, ...checkTaskDir}]. Directories of tasks on
 * another devpod (here: false) included, size 0. Only a finished task's directory can go
 * (done, cancelled, failed): an open task's is where its agent works, or will (one starting
 * later, a person back after lunch); `open: true` lets an open one go too (asked for by name).
 * Freeing a whole plan, open tasks included, is putting it away.
 */
const TERMINAL_PLAN = new Set(['completed', 'failed', 'cancelled']);

export function planDisk(root, plan, { cwds = processCwds(), open = false } = {}) {
  const closed = TERMINAL_PLAN.has(plan.status);
  const out = [];
  for (const id of plan.order ?? Object.keys(plan.tasks)) {
    const t = plan.tasks[id];
    if (!t?.workspace) continue;
    const dir = workspaceDir(root, t.workspace);
    const x = { task: id, title: t.title, status: t.status, name: t.workspace.name, branch: t.workspace.branch, finished: TERMINAL.has(t.status), closed, ...checkTaskDir(dir, { cwds }) };
    // nothing would be lost (checkTaskDir), and the task is finished (or asked for, or the
    // plan closed: nobody works on it any more, an open task's work is on its branch)
    x.canGo = x.canGo && (x.finished || open || closed);
    out.push(x);
  }
  const rank = (x) => (!x.here ? 3 : TERMINAL.has(x.status) && x.repos.every((r) => r.state === 'merged') ? 0 : TERMINAL.has(x.status) ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || b.size - a.size);
}

/**
 * What a plan just closed leaves on this devpod: {count, size, canGo, goes} of its task
 * directories here, or null when none (the offer after closing: atf plan status, atf-web).
 */
export function leftOnDisk(root, plan) {
  const here = planDisk(root, plan).filter((x) => x.here);
  if (!here.length) return null;
  const goes = here.filter((x) => x.canGo);
  return { count: here.length, size: here.reduce((n, x) => n + x.size, 0), canGo: goes.length, goes: goes.reduce((n, x) => n + x.size, 0) };
}

/** The shared clones: [{key, url, bare, read, size, worktrees: [paths], fetched: ms|null}]. */
export function sharedDisk() {
  return storedRepos().map((s) => {
    const worktrees = (tryGit(s.bare, ['worktree', 'list', '--porcelain']) ?? '')
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice(9))
      .filter((w) => real(w) !== real(s.bare) && real(w) !== real(s.read ?? ''));
    const fh = fs.statSync(path.join(s.bare, 'FETCH_HEAD'), { throwIfNoEntry: false });
    return { ...s, size: sizeOf([s.bare, s.read].filter(Boolean)), worktrees, fetched: fh ? fh.mtimeMs : null };
  });
}

/** Bytes of a folder (its entries but the ones in `skip`, by name); 0 when it is not there. */
export function sizeOfPlanCopy(dir, skip = new Set()) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const paths = names.filter((n) => !skip.has(n)).map((n) => path.join(dir, n));
  return paths.length ? sizeOf(paths) : 0;
}
