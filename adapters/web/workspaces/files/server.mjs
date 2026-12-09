// Files workspace, server part: the files of a place, a known project (root) or, where the
// setting allows it (browse_anywhere), any folder (folder: an absolute path). Only inside
// the place; never into .git or .atf, but for each open plan's documents folder
// (.atf/plans/<id>/docs: shown at the top of the project as "<title> · plan documents").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SKIP = new Set(['.git', '.atf', 'node_modules']);
const MAX_UPLOAD = 50 << 20;
/** Not to be written or deleted here: .git, and .atf but for what is in a plan's documents folder. */
const guarded = (rel) => {
  const parts = rel.split(path.sep);
  if (parts.includes('.git')) return true;
  return parts.includes('.atf') && !(parts[0] === '.atf' && parts.length > 4 && parts[1] === 'plans' && parts[3] === 'docs');
};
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

/** fd, if installed (fdfind on Debian / Ubuntu): its name, or null. */
let fdName;
function fdTool() {
  if (fdName !== undefined) return fdName;
  fdName = null;
  for (const n of ['fd', 'fdfind'])
    try {
      execFileSync(n, ['--version'], { stdio: 'ignore' });
      return (fdName = n);
    } catch {}
  return fdName;
}
const MAX_FILE = 2 << 20;

export default function routes(atf) {
  const lists = new Map(); // place folder -> {at, files}
  /**
   * The place of a request: {dir (its folder, resolved), folder (not a project)}. A project:
   * root (known to atf-web); else folder, an absolute path, where browse_anywhere is on.
   */
  const place = (p = {}) => {
    if (p.root) return { dir: atf.project(p.root).dir, folder: false };
    if (!p.folder) throw Object.assign(new Error('which project or folder?'), { status: 400 });
    if (atf.settings().browse_anywhere === false) throw Object.assign(new Error('folders outside projects are switched off (Settings › Workspace: Files)'), { status: 403 });
    const f = String(p.folder).replace(/^~(?=\/|$)/, os.homedir());
    if (!path.isAbsolute(f)) throw Object.assign(new Error('a folder: an absolute path'), { status: 400 });
    let dir;
    try {
      dir = fs.realpathSync(f);
    } catch {
      throw Object.assign(new Error(`no folder ${p.folder}`), { status: 404 });
    }
    if (!fs.statSync(dir).isDirectory()) throw Object.assign(new Error(`${p.folder} is not a folder`), { status: 400 });
    return { dir, folder: true };
  };
  /**
   * A project's open plans' documents folders (docs/team-plans.md, Documents), those there
   * are: [{id, title, rel}], rel from the project folder.
   */
  const planDocs = (root) => {
    if (!root) return [];
    let plans = [];
    try {
      plans = atf.plans(root);
    } catch {
      return [];
    }
    const dir = atf.project(root).dir;
    return plans
      .filter((p) => p && !['completed', 'cancelled'].includes(p.status))
      .map((p) => ({ id: p.id, title: p.title || p.id, rel: path.join('.atf', 'plans', p.id, 'docs') }))
      .filter((p) => isDir(path.join(dir, p.rel)));
  };
  return {
    /** GET places: what can be browsed besides the projects (home; switched off: browse false). */
    'GET places': () => {
      const set = atf.settings();
      const start = String(set.start_folder || '~').trim().replace(/^~(?=\/|$)/, os.homedir());
      return { browse: set.browse_anywhere !== false, home: os.homedir(), start: path.isAbsolute(start) && isDir(start) ? start : os.homedir(), fd: !!fdTool() };
    },
    /** GET file?folder&path: a file's content for the viewer (a folder outside projects; projects: atf.file). */
    'GET file': (q) => {
      const { dir } = place(q);
      const file = inside(dir, q.path);
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (!st?.isFile()) throw Object.assign(new Error(`no file ${q.path}`), { status: 404 });
      const out = { path: path.relative(dir, file), size: st.size, mtime: st.mtimeMs, truncated: st.size > MAX_FILE };
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, MAX_FILE));
        fs.readSync(fd, buf, 0, buf.length, 0);
        if (buf.subarray(0, 8192).includes(0)) return { ...out, binary: true, text: null };
        return { ...out, text: buf.toString('utf8') };
      } finally {
        fs.closeSync(fd);
      }
    },
    /**
     * GET image?root|folder&path: an image of the project, shown in a rendered document and
     * as the preview of an image file. Raster images only (an SVG opened on its own could run
     * script in the page).
     */
    'GET image': (q) => {
      const { dir: proj } = place(q);
      const real = inside(proj, q.path);
      const type = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' }[path.extname(real).slice(1).toLowerCase()];
      if (!type) throw Object.assign(new Error('not an image (png, jpg, gif, webp, avif, bmp, ico)'), { status: 415 });
      if (!fs.statSync(real, { throwIfNoEntry: false })?.isFile()) throw Object.assign(new Error(`no file ${q.path}`), { status: 404 });
      return { $file: real, name: path.basename(real), type, inline: true };
    },
    /** GET stat?root|folder&path: {mtime, size} of a file (the viewer reads a shown file again when it changed). */
    'GET stat': (q) => {
      const { dir } = place(q);
      const st = fs.statSync(inside(dir, q.path), { throwIfNoEntry: false });
      if (!st?.isFile()) throw Object.assign(new Error(`no file ${q.path}`), { status: 404 });
      return { mtime: st.mtimeMs, size: st.size };
    },
    /**
     * GET files?root[&ignored=1]: every file of the project (git's: tracked and untracked, not
     * ignored; elsewhere a walk), for finding one by name. ignored=1: what git ignores too
     * (node_modules included; never .git, .atf), listed in `ignored`. Kept 5 s.
     */
    'GET files': (q) => {
      const withIgnored = q.ignored;
      const { dir: proj, folder } = place(q);
      const all = withIgnored === '1';
      const key = `${proj}\0${all}`;
      const hit = lists.get(key);
      // the open plans' documents (in .atf, skipped otherwise): looked at each time, not kept
      const withDocs = (out) => {
        const docs = folder ? [] : planDocs(q.root).flatMap((d) => walk(path.join(proj, d.rel), proj, [], true).slice(0, 5000));
        return docs.length ? { ...out, files: [...docs, ...out.files] } : out;
      };
      if (hit && Date.now() - hit.at < 5000) return withDocs(hit.out);
      const git = (args) => execFileSync('git', ['-C', proj, 'ls-files', '-z', ...args], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 << 20 }).toString().split('\0').filter(Boolean);
      const skip = (f) => f.split('/').some((x) => (all ? x === '.git' || x === '.atf' : SKIP.has(x)));
      let files;
      let ign = [];
      // a folder outside projects: fd where installed (fast, minds .gitignore; ignored=1: all),
      // else as a project: git's list, else a walk
      const fd = folder && fdTool();
      if (fd) {
        try {
          files = execFileSync(fd, ['--type', 'f', '--hidden', '--exclude', '.git', '--max-results', '100000', ...(all ? ['--no-ignore'] : []), '--print0', '.'], { cwd: proj, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 << 20, timeout: 20_000 })
            .toString()
            .split('\0')
            .filter(Boolean)
            .map((f) => f.replace(/^\.\//, ''));
        } catch (e) {
          files = (e.stdout?.toString() || '').split('\0').filter(Boolean).map((f) => f.replace(/^\.\//, ''));
        }
      } else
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
      return withDocs(out);
    },
    /** GET download?root&path: a file of the project, as a download (inside the project only). */
    'GET download': (q) => {
      const rel = q.path;
      const { dir: proj } = place(q);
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
      const { dir: proj } = place(b);
      const name = String(b.name || '');
      if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name) || name.length > 255) throw Object.assign(new Error(`not a file name: ${name}`), { status: 400 });
      const folder = inside(proj, b.dir || '');
      if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error(`no folder ${b.dir}`), { status: 404 });
      const rel = path.relative(proj, path.join(folder, name));
      if (guarded(rel)) throw Object.assign(new Error("not into .git or .atf (a plan's documents folder excepted)"), { status: 403 });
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
     * POST delete {root, path, dry?}: a file or a folder of the project (not the project
     * itself, not in .git or .atf; not a folder with a git repository or worktree in it: git
     * removes those). {ok, path, dir, files, tracked}: how many files (a folder's, all of
     * them), how many of them git tracks (git restore brings those back). dry: only that.
     */
    'POST delete': (_q, b = {}) => {
      const { dir: proj } = place(b);
      const rel = String(b.path || '');
      if (!rel) throw Object.assign(new Error('which file?'), { status: 400 });
      const file = path.resolve(fs.realpathSync(proj), rel); // the link itself, not what it points to
      const base = fs.realpathSync(proj);
      if (!file.startsWith(base + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
      // in .atf only what is in a plan's documents folder, not the folder itself
      const inAtf = path.relative(base, file).split(path.sep);
      if (inAtf[0] === '.atf' && !(inAtf.length > 4 && inAtf[1] === 'plans' && inAtf[3] === 'docs')) throw Object.assign(new Error(inAtf.length === 4 && inAtf[3] === 'docs' ? "a plan's documents folder stays: delete what is in it" : "ATF's own files are not deleted here"), { status: 403 });
      // its folder resolved (a symlinked folder pointing elsewhere): still inside the project
      let parent;
      try {
        parent = fs.realpathSync(path.dirname(file));
      } catch {
        throw Object.assign(new Error(`no file ${rel}`), { status: 404 });
      }
      if (parent !== base && !parent.startsWith(base + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
      const inProj = path.relative(base, file);
      if (guarded(inProj)) throw Object.assign(new Error("not in .git or .atf (a plan's documents folder excepted)"), { status: 403 });
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st) throw Object.assign(new Error(`no file ${rel}`), { status: 404 });
      const dir = st.isDirectory();
      // a folder: its files counted; one holding a repository or a worktree is git's to remove
      let files = 1;
      if (dir) {
        files = 0;
        const walk = (d) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (e.name === '.git') throw Object.assign(new Error(`${path.relative(base, d) || rel} holds a git repository or worktree: remove it with git (git worktree remove)`), { status: 400 });
            if (e.isDirectory()) walk(path.join(d, e.name));
            else files++;
          }
        };
        walk(file);
      }
      let tracked = 0;
      try {
        tracked = execFileSync('git', ['-C', base, 'ls-files', '-z', '--', inProj], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean).length;
      } catch {}
      if (b.dry) return { ok: true, path: inProj, dir, files, tracked };
      if (dir) fs.rmSync(file, { recursive: true });
      else fs.unlinkSync(file);
      lists.clear();
      atf.log(`files: deleted ${inProj}${dir ? ` (a folder, ${files} files)` : ''}`);
      return { ok: true, path: inProj, dir, files, tracked };
    },
    /** GET tree?root&dir: {dir, entries: [{name, path, dir, ignored}]}, folders first. */
    'GET tree': (q) => {
      const dir = q.dir || '';
      const { dir: proj } = place(q);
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
      // a project's top: each open plan's documents folder first (in .atf, which is not listed)
      const docs = !dir && q.root ? planDocs(q.root).map((d) => ({ name: `${d.title} · plan documents`, path: d.rel, dir: true, ignored: false, plan: d.id })) : [];
      return { dir: path.relative(proj, abs), entries: [...docs, ...entries], more: ents.length >= MAX };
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
