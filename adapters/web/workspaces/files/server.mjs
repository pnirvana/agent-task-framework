// Files workspace, server part: a folder of a known project, its entries (git-ignored ones
// marked). Only inside the project; never .git, .atf, node_modules.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SKIP = new Set(['.git', '.atf', 'node_modules']);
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
