// Files workspace, server part: a folder of a known project, its entries (git-ignored ones
// marked). Only inside the project; never .git, .atf, node_modules.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SKIP = new Set(['.git', '.atf', 'node_modules']);
const MAX = 3000;

export default function routes(atf) {
  return {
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
