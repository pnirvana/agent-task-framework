// Files workspace, server part: a folder of a known project, its entries (git-ignored ones
// marked). Only inside the project; never .git, .atf, node_modules.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SKIP = new Set(['.git', '.atf', 'node_modules']);
const MAX_UPLOAD = 50 << 20;
/** A path of the project, symlinks resolved; never outside it. */
function inside(proj, rel) {
  const base = fs.realpathSync(proj);
  let p = path.resolve(base, String(rel ?? ''));
  try {
    p = fs.realpathSync(p);
  } catch {}
  if (p !== base && !p.startsWith(base + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
  return p;
}
const MAX = 3000;

export default function routes(atf) {
  const lists = new Map(); // project folder -> {at, files}
  return {
    /**
     * GET files?root[&ignored=1]: every file of the project (git's: tracked and untracked, not
     * ignored; elsewhere a walk), for finding one by name. ignored=1: what git ignores too
     * (node_modules included; never .git, .atf), listed in `ignored`. Kept 5 s.
     */
    'GET files': ({ root, ignored: withIgnored }) => {
      const { dir: proj } = atf.project(root);
      const all = withIgnored === '1';
      const key = `${proj}\0${all}`;
      const hit = lists.get(key);
      if (hit && Date.now() - hit.at < 5000) return hit.out;
      const git = (args) => execFileSync('git', ['-C', proj, 'ls-files', '-z', ...args], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 << 20 }).toString().split('\0').filter(Boolean);
      const skip = (f) => f.split('/').some((x) => (all ? x === '.git' || x === '.atf' : SKIP.has(x)));
      let files;
      let ign = [];
      try {
        files = git(['--cached', '--others', '--exclude-standard']);
        if (all) ign = git(['--others', '--ignored', '--exclude-standard']).filter((f) => !skip(f));
      } catch {
        files = walk(proj, proj, [], all);
      }
      files = [...new Set(files)].filter((f) => !skip(f)).slice(0, 50000);
      ign = ign.slice(0, Math.max(0, 100000 - files.length));
      const out = { files: [...files, ...ign], ignored: ign, more: ign.length + files.length >= 100000 };
      lists.set(key, { at: Date.now(), out });
      return out;
    },
    /** GET download?root&path: a file of the project, as a download (inside the project only). */
    'GET download': ({ root, path: rel }) => {
      const { dir: proj } = atf.project(root);
      const real = inside(proj, rel);
      if (!fs.statSync(real, { throwIfNoEntry: false })?.isFile()) throw Object.assign(new Error(`no file ${rel}`), { status: 404 });
      return { $file: real, name: path.basename(real) };
    },
    /**
     * POST upload {root, dir, name, data (base64), replace?}: a file into a folder of the
     * project (not .git, .atf); an existing one only with replace (else 409 {exists}).
     * Written beside it first, then renamed: a broken upload leaves nothing half-written.
     */
    'POST upload': (_q, b = {}) => {
      const { dir: proj } = atf.project(b.root);
      const name = String(b.name || '');
      if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name) || name.length > 255) throw Object.assign(new Error(`not a file name: ${name}`), { status: 400 });
      const folder = inside(proj, b.dir || '');
      if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error(`no folder ${b.dir}`), { status: 404 });
      const rel = path.relative(proj, path.join(folder, name));
      if (rel.split(path.sep).some((x) => x === '.git' || x === '.atf')) throw Object.assign(new Error('not into .git or .atf'), { status: 403 });
      const data = Buffer.from(String(b.data || ''), 'base64');
      if (data.length > MAX_UPLOAD) throw Object.assign(new Error(`larger than ${MAX_UPLOAD >> 20} MB`), { status: 413 });
      const file = path.join(folder, name);
      const there = fs.statSync(file, { throwIfNoEntry: false });
      if (there?.isDirectory()) throw Object.assign(new Error(`${rel} is a folder`), { status: 409 });
      if (there && !b.replace) return { ok: false, exists: true, path: rel };
      const tmp = path.join(folder, `.${name}.atf-upload-${process.pid}`);
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, file);
      lists.clear(); // the file list for finding files: again
      atf.log(`files: uploaded ${rel} (${data.length} bytes)`);
      return { ok: true, path: rel, size: data.length, replaced: !!there };
    },
    /**
     * POST delete {root, path}: a file of the project (not a folder, not in .git or .atf).
     * {ok, path, tracked}: tracked by git (git restore brings it back).
     */
    'POST delete': (_q, b = {}) => {
      const { dir: proj } = atf.project(b.root);
      const rel = String(b.path || '');
      if (!rel) throw Object.assign(new Error('which file?'), { status: 400 });
      const file = path.resolve(fs.realpathSync(proj), rel); // the link itself, not what it points to
      const base = fs.realpathSync(proj);
      if (!file.startsWith(base + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
      // its folder resolved (a symlinked folder pointing elsewhere): still inside the project
      let parent;
      try {
        parent = fs.realpathSync(path.dirname(file));
      } catch {
        throw Object.assign(new Error(`no file ${rel}`), { status: 404 });
      }
      if (parent !== base && !parent.startsWith(base + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
      const inProj = path.relative(base, file);
      if (inProj.split(path.sep).some((x) => x === '.git' || x === '.atf')) throw Object.assign(new Error('not in .git or .atf'), { status: 403 });
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st) throw Object.assign(new Error(`no file ${rel}`), { status: 404 });
      if (st.isDirectory()) throw Object.assign(new Error(`${rel} is a folder: only files are deleted here`), { status: 400 });
      let tracked = false;
      try {
        execFileSync('git', ['-C', base, 'ls-files', '--error-unmatch', '--', inProj], { stdio: 'ignore' });
        tracked = true;
      } catch {}
      fs.unlinkSync(file);
      lists.clear();
      atf.log(`files: deleted ${inProj}`);
      return { ok: true, path: inProj, tracked };
    },
    /** GET tree?root&dir: {dir, entries: [{name, path, dir, ignored}]}, folders first. */
    'GET tree': ({ root, dir = '' }) => {
      const { dir: proj } = atf.project(root);
      const abs = path.resolve(proj, dir);
      if (abs !== proj && !abs.startsWith(proj + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
      const ents = fs.readdirSync(abs, { withFileTypes: true }).filter((d) => !SKIP.has(d.name)).slice(0, MAX);
      const rel = (n) => path.relative(proj, path.join(abs, n));
      // what git ignores (exit 1 when nothing is: its output is then empty)
      let out = '';
      try {
        out = execFileSync('git', ['-C', proj, 'check-ignore', '--stdin', '-z'], { input: ents.map((d) => rel(d.name)).join('\0'), stdio: ['pipe', 'pipe', 'ignore'] }).toString();
      } catch (e) {
        out = e.stdout?.toString() || '';
      }
      const ignored = new Set(out.split('\0').filter(Boolean));
      const entries = ents
        .map((d) => ({ name: d.name, path: rel(d.name), dir: d.isDirectory() || (d.isSymbolicLink() && isDir(path.join(abs, d.name))), ignored: ignored.has(rel(d.name)) }))
        .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
      return { dir: path.relative(proj, abs), entries, more: ents.length >= MAX };
    },
  };
}
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Not a git repository: the files under `dir` (up to 20000), without .git, .atf, node_modules. */
function walk(dir, base = dir, out = [], all = false) {
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of ents) {
    if (out.length >= 20000) break;
    if (all ? d.name === '.git' || d.name === '.atf' : SKIP.has(d.name)) continue;
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, base, out, all);
    else out.push(path.relative(base, p));
  }
  return out;
}
