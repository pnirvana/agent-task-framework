// One clone per repository per devpod (docs/team-plans.md, Leaving, putting away, disk):
// what fills a devpod is clones, one per plan of the same repository. ATF keeps one, by
// remote URL, under ~/atf/repos (ATF_REPOS_DIR, [repos] dir): a bare clone (<key>.git),
// written by ATF only (cloning, fetching, adding worktrees), and beside it a checkout of the
// default branch to read (<key>), read-only on disk and shared by every plan: a `git checkout`
// or a commit there would change it for all of them, so it fails. A plan links the reading
// checkout of each repository it uses into its folder; a task's directory has worktrees of
// the bare clone for what the task changes.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigFile } from './toml.mjs';
import { userConfigDir } from './config.mjs';
import { sameRepo } from './workspace.mjs';

const git = (cwd, args, opts = {}) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000, ...opts }).toString().trim();
const tryGit = (cwd, args, opts) => {
  try {
    return git(cwd, args, opts);
  } catch {
    return null;
  }
};

/** Where the shared clones are: ATF_REPOS_DIR, [repos] dir in your config, ~/atf/repos. */
export function reposDir() {
  let d = process.env.ATF_REPOS_DIR || '';
  if (!d)
    try {
      d = readConfigFile(userConfigDir()).data?.repos?.dir || '';
    } catch {}
  return path.resolve((d || '~/atf/repos').replace(/^~(?=$|\/)/, os.homedir()));
}

/** A repository's place in the store: its URL as host/path (sameRepo), no way out of the folder. */
export function storeOf(url, dir = reposDir()) {
  const key = sameRepo(url)
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
  if (!key) throw new Error(`not a repository URL: ${url}`);
  return { key, bare: path.join(dir, `${key}.git`), read: path.join(dir, key) };
}

/** The bare clone of `url` if this devpod has it (else null). */
export const sharedClone = (url) => {
  const { bare } = storeOf(url);
  return fs.existsSync(path.join(bare, 'HEAD')) ? bare : null;
};

/** Fetch the shared clone (all branches, as origin/*); false when the remote cannot be reached. */
export function fetchClone(bare) {
  return tryGit(bare, ['fetch', '--quiet', '--prune', 'origin']) !== null;
}

/**
 * The shared clone of `url`, made if missing. `from`: a clone of it on this devpod: copied
 * locally (its objects hardlinked: no download, no second copy on disk), then fetched from
 * `url`. Returns {bare, made}.
 */
export function ensureClone(url, { from = null } = {}) {
  const { bare } = storeOf(url);
  if (fs.existsSync(path.join(bare, 'HEAD'))) return { bare, made: false };
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  const tmp = `${bare}.making-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    if (from) {
      git(path.dirname(bare), ['clone', '--quiet', '--bare', '--local', from, tmp]);
      git(tmp, ['remote', 'set-url', 'origin', url]);
    } else git(path.dirname(bare), ['clone', '--quiet', '--bare', url, tmp]);
    // a bare clone keeps the remote's branches as its own: origin/* besides, for bases and tracking
    git(tmp, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    if (from) {
      // what the clone knew of the remote, then the remote itself (may be out of reach: later)
      tryGit(tmp, ['fetch', '--quiet', from, '+refs/remotes/origin/*:refs/remotes/origin/*']);
      const head = tryGit(from, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
      if (head) tryGit(tmp, ['symbolic-ref', 'refs/remotes/origin/HEAD', head]);
    }
    fetchClone(tmp);
    if (!tryGit(tmp, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])) {
      if (tryGit(tmp, ['remote', 'set-head', 'origin', '--auto']) === null) {
        // out of reach: the branch the bare clone has as HEAD
        const b = tryGit(tmp, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        if (b && tryGit(tmp, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`])) git(tmp, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${b}`]);
      }
    }
    fs.renameSync(tmp, bare);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`could not clone ${url}${from ? ` (from ${from})` : ''}: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
  }
  return { bare, made: true };
}

/** The default branch's ref in a shared clone (origin/HEAD's target, e.g. origin/main). */
export function defaultRef(bare) {
  return tryGit(bare, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']) ?? (tryGit(bare, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']) ? 'origin/main' : null);
}

/** Make a folder's files and folders read-only (or writable again), its .git link left alone. */
function setWritable(dir, on) {
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (d === dir && e.name === '.git') continue;
      const f = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (on) fs.chmodSync(f, fs.statSync(f).mode | 0o200);
        walk(f);
        if (!on) fs.chmodSync(f, fs.statSync(f).mode & ~0o222);
      } else fs.chmodSync(f, on ? fs.statSync(f).mode | 0o200 : fs.statSync(f).mode & ~0o222);
    }
  };
  if (on) fs.chmodSync(dir, fs.statSync(dir).mode | 0o200);
  walk(dir);
  if (!on) fs.chmodSync(dir, fs.statSync(dir).mode & ~0o222);
}
/**
 * The reading checkout locked (or open again for ATF): its files, and its own part of the
 * shared clone (HEAD, index: worktrees/<name>), so `git checkout` or a commit there fails
 * rather than moving it for every plan.
 */
function setLocked(read, locked) {
  const meta = tryGit(read, ['rev-parse', '--absolute-git-dir']);
  if (!locked && meta) setWritable(meta, true);
  setWritable(read, !locked);
  if (locked && meta) setWritable(meta, false);
}

/**
 * The checkout to read of `url`'s default branch, made if missing (with the shared clone:
 * `from` as for ensureClone). Read-only on disk. Returns {read, bare, made}.
 */
export function ensureReading(url, { from = null } = {}) {
  const { read } = storeOf(url);
  const { bare } = ensureClone(url, { from });
  if (fs.existsSync(path.join(read, '.git'))) return { read, bare, made: false };
  const ref = defaultRef(bare);
  if (!ref) throw new Error(`${url}: its default branch is not known (origin/HEAD): fetch it once it can be reached`);
  git(bare, ['worktree', 'add', '--quiet', '--detach', read, ref]);
  setLocked(read, true);
  return { read, bare, made: true };
}

/**
 * The reading checkout brought up to date (fetched, the default branch's latest): when asked.
 * Returns {read, from, to} (commits), or throws when the remote cannot be reached.
 */
export function updateReading(url) {
  const { read, bare } = ensureReading(url);
  if (!fetchClone(bare)) throw new Error(`${url}: the remote cannot be reached; the checkout stays at what it has`);
  const from = tryGit(read, ['rev-parse', '--short', 'HEAD']);
  const ref = defaultRef(bare);
  setLocked(read, false);
  try {
    git(read, ['checkout', '--quiet', '--detach', '--force', ref]);
  } finally {
    setLocked(read, true);
  }
  return { read, from, to: tryGit(read, ['rev-parse', '--short', 'HEAD']) };
}

/** Open a reading checkout again, so it (and the store) can be removed. */
export const unlockReading = (read) => setLocked(read, false);

/** The repositories in the store: [{key, bare, read, url}]. */
export function storedRepos(dir = reposDir()) {
  const out = [];
  const walk = (d, depth) => {
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (!e.isDirectory()) continue;
      const f = path.join(d, e.name);
      if (e.name.endsWith('.git') && fs.existsSync(path.join(f, 'HEAD'))) {
        const read = f.slice(0, -4);
        out.push({ key: path.relative(dir, read), bare: f, read: fs.existsSync(path.join(read, '.git')) ? read : null, url: tryGit(f, ['remote', 'get-url', 'origin']) });
      } else if (depth < 12 && !e.name.includes('.making-')) walk(f, depth + 1);
    }
  };
  walk(dir, 0);
  return out;
}

// ---- a plan's repositories: linked into its folder, found when made behind ATF's back

const isRepo = (d) => fs.existsSync(path.join(d, '.git'));
const originOf = (d) => tryGit(d, ['remote', 'get-url', 'origin']);

/**
 * Link the reading checkout of a plan's repository `entry` ({url, name}) into the plan's
 * folder `projDir` (cloned first if this devpod has no clone; `from`: a clone of it here).
 * Returns {name, at, read, how}: linked, there (linked already), clone (a clone of it is at
 * that name: it stays; task directories use the shared clone), taken (something else is).
 */
export function linkRepo(projDir, entry, { from = null } = {}) {
  const { read } = ensureReading(entry.url, { from });
  const at = path.join(projDir, entry.name);
  const st = fs.lstatSync(at, { throwIfNoEntry: false });
  if (!st) {
    fs.symlinkSync(read, at);
    return { name: entry.name, at, read, how: 'linked' };
  }
  if (st.isSymbolicLink()) return { name: entry.name, at, read, how: fs.realpathSync(at) === fs.realpathSync(read) ? 'there' : 'taken' };
  if (isRepo(at) && sameRepo(originOf(at)) === sameRepo(entry.url)) return { name: entry.name, at, read, how: 'clone' };
  return { name: entry.name, at, read, how: 'taken' };
}

/** Is `at` a link of ours (to a reading checkout in the store)? */
export function isRepoLink(at, dir = reposDir()) {
  const st = fs.lstatSync(at, { throwIfNoEntry: false });
  if (!st?.isSymbolicLink()) return false;
  const to = path.resolve(path.dirname(at), fs.readlinkSync(at));
  return to.startsWith(dir + path.sep);
}

/**
 * Repositories in the plan's folder (two levels deep) the plan does not list: cloned by a
 * person or an agent behind ATF's back (models use git). Not the task directories, not our
 * links. [{at, url, name}] (url null: no origin).
 */
export function foundRepos(projDir, plan) {
  const listed = new Set(Object.keys(plan.repos ?? {}));
  const taskDirs = new Set(Object.values(plan.tasks ?? {}).map((t) => t.workspace?.name).filter(Boolean));
  const out = [];
  const look = (dir, depth) => {
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      if (dir === projDir && taskDirs.has(e.name)) continue;
      const d = path.join(dir, e.name);
      if (isRepo(d)) {
        const url = originOf(d);
        if (!url || !listed.has(sameRepo(url))) out.push({ at: d, url, name: path.basename(sameRepo(url) || d) });
      } else if (depth > 1) look(d, depth - 1);
    }
  };
  look(projDir, 2);
  return out;
}
