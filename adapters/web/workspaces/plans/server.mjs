// Plans workspace, server part (docs/plans-workspace-design.md): every plan of every known
// project, closed ones too, as the index's rows; one plan in full for its document (the
// cockpit's overview carries the panels' share of each task only); everything in a plan searched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { driverInbox, conflictSaid } from '../../../../src/core.mjs';
import { planDir, readConfig } from '../../../../src/store.mjs';
import { awayOf } from '../../../../src/away.mjs';
import { summarizeUsage, usageEntries } from '../../../../src/usage.mjs';
import { currentPerson, itemForMe } from '../../../../src/person.mjs';
import { indexRow, docPlan, mentionedPaths, terms, wordsOf, sourceOf, runOf, fileMatches, lineHits, logHits, SOURCES } from './plan.mjs';

const MAX_FILE = 4 << 20; // bigger files are not searched
const MAX_FILES = 200; // files with hits, in all
const MAX_WALK = 30000; // files looked at without rg
const PLACES = ['docs', 'files', 'scratch', 'live/runs']; // in the plan's folder, with its log

// ripgrep, when installed: it lists the files and finds those that hold each word; what
// matches (phrases, every term, the lines) is found here
let rgOk = null;
const run = (cmd, args, opts) =>
  new Promise((resolve) => execFile(cmd, args, { maxBuffer: 64 << 20, timeout: 20000, ...opts }, (err, out) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: String(out ?? '') })));
async function hasRg() {
  if (rgOk === null) rgOk = (await run('rg', ['--version'])).code === 0;
  return rgOk;
}
const RG = ['--no-messages', '--no-ignore', '--hidden', '--max-filesize', String(MAX_FILE), '-g', '!*.baseline.json'];
/** The files under `targets` (relative to `cwd`) that hold every word in their text or their path; null if rg failed. */
async function rgFiles(cwd, targets, ws) {
  const all = await run('rg', ['--files', ...RG, '--', ...targets], { cwd });
  if (all.code !== 0 && all.code !== 1) return null;
  let left = all.out.split('\n').filter(Boolean);
  for (const w of ws) {
    if (!left.length) break;
    const r = await run('rg', ['-l', '-i', '-F', ...RG, '-e', w, '--', ...targets], { cwd });
    if (r.code !== 0 && r.code !== 1) return null;
    const got = new Set(r.out.split('\n').filter(Boolean));
    left = left.filter((f) => got.has(f) || f.toLowerCase().includes(w));
  }
  return left;
}
/** Without rg: every file under `targets`, at most MAX_WALK. */
function walkFiles(cwd, targets) {
  const out = [];
  const walk = (rel) => {
    if (out.length >= MAX_WALK) return;
    let s;
    try {
      s = fs.statSync(path.join(cwd, rel));
    } catch {
      return;
    }
    if (s.isFile()) return void (rel.endsWith('.baseline.json') || out.push(rel));
    if (!s.isDirectory()) return;
    for (const e of fs.readdirSync(path.join(cwd, rel)).sort()) walk(path.join(rel, e));
  };
  targets.forEach(walk);
  return out;
}

/** The lines of the plan's log (any size) that may hold `w`: rg's, else the whole log read here. */
async function logLines(cwd, rel, w) {
  if (await hasRg()) {
    const r = await run('rg', ['-i', '-F', '--no-messages', '--no-ignore', '--hidden', '-e', w, '--', rel], { cwd, maxBuffer: 256 << 20 });
    if (r.code === 0 || r.code === 1) return r.out;
  }
  try {
    return fs.readFileSync(path.join(cwd, rel), 'utf8');
  } catch {
    return null;
  }
}

// what files hold, read once per change (mtime, size)
const texts = new Map();
function readText(file) {
  let s;
  try {
    s = fs.statSync(file);
  } catch {
    return null;
  }
  if (!s.isFile() || s.size > MAX_FILE) return null;
  const was = texts.get(file);
  if (was && was.mtime === s.mtimeMs && was.size === s.size) return was;
  const buf = fs.readFileSync(file);
  const x = { mtime: s.mtimeMs, size: s.size, text: buf.subarray(0, 8192).includes(0) ? null : buf.toString('utf8') };
  texts.delete(file);
  texts.set(file, x);
  if (texts.size > 300) texts.delete(texts.keys().next().value);
  return x;
}

const home = (f) => (f.startsWith(os.homedir() + path.sep) ? `~${f.slice(os.homedir().length)}` : f);

/**
 * The Documents view's files (plan.mjs documents): each path the plan has or names, as found
 * on disk: {mtime, size, as: its path in the project (a name in the documents folder, ~/,
 * an absolute path inside the project: the project's)}; null: not there.
 */
function docFiles(root, plan) {
  const proj = path.dirname(root);
  const folder = `.atf/plans/${plan.id}/docs/`;
  const asked = new Set([...plan.docs, ...plan.written.map((w) => w.path), ...Object.keys(plan.docwrites), ...mentionedPaths(plan)]);
  for (const id of plan.order) for (const a of plan.tasks[id].artifacts) if (a.kind === 'file') asked.add(a.ref);
  const out = {};
  for (const p of asked) {
    const tries = p.startsWith('~/') ? [path.join(os.homedir(), p.slice(2))] : path.isAbsolute(p) ? [p] : [path.join(proj, p), path.join(proj, folder, p)];
    out[p] = null;
    for (const abs of tries) {
      let s;
      try {
        s = fs.statSync(abs);
      } catch {
        continue;
      }
      if (!s.isFile()) continue;
      const rel = path.relative(proj, abs);
      out[p] = { mtime: s.mtimeMs, size: s.size, ...(!rel.startsWith('..') && !path.isAbsolute(rel) ? { as: rel.split(path.sep).join('/') } : {}) };
      break;
    }
  }
  return out;
}

export default function routes(atf) {
  const projectOf = (root) => atf.projects().find((p) => p.root === root);
  const planOf = (q) => {
    atf.project(q.root); // a known project, or it throws
    const st = atf.plans(q.root).find((x) => x.id === q.id);
    if (!st) throw Object.assign(new Error(`no plan ${q.id} there`), { status: 404 });
    return st;
  };
  return {
    'GET index': async () => {
      const rows = [];
      for (const pr of atf.projects())
        for (const st of atf.plans(pr.root)) {
          // yours as in Needs you: `human` on a shared plan is the writer's person (another's, not yours)
          const me = currentPerson(pr.root);
          // put away on this devpod (src/away.mjs): read-only, nothing of it waits for you
          const away = awayOf(pr.root, st.id);
          const mine = st.status === 'active' && !away ? driverInbox(st).filter((i) => itemForMe(i, me)) : [];
          // what is addressed to you by name: what a muted plan still counts (public/app.js byName)
          const named = mine.filter((i) => String(i.for ?? '').includes('@') || i.kind === 'your-review' || i.kind === 'conflict').length;
          rows.push(indexRow(st, { root: pr.root, project: pr.name, forYou: mine.length, forYouNamed: named, away }));
        }
      return { rows };
    },
    'GET plan': async (q) => {
      const st = planOf(q);
      // its people (names, whose each agent is, its sync): a closed plan's too, which the cockpit's page does not hold
      let team = null;
      try {
        team = atf.team ? atf.team(q.root, q.id) : null;
      } catch {}
      const plan = docPlan(st, { said: conflictSaid });
      return { root: q.root, project: projectOf(q.root)?.name ?? '', me: team?.me ?? currentPerson(q.root)?.email ?? null, team, plan, files: docFiles(q.root, plan) };
    },
    // what its agents' model calls used (src/usage.mjs): its plan.usage events (everyone's,
    // in a shared plan) and this machine's calls not in its log yet; tokens, a cost in each
    // provider's unit; per task (parents: their parts), step, coordination, model, agent
    'GET usage': async (q) => {
      const st = planOf(q);
      let config = {};
      try {
        config = readConfig(q.root) ?? {};
      } catch {}
      const entries = usageEntries(q.root, st, { config });
      return { usage: summarizeUsage(entries, st), pending: entries.filter((e) => e.pending).length };
    },
    // everything in the plan searched (docs/plans-workspace-design.md, Search): every term
    // of q (words, "phrases", any case). {log: {events, total}, files: [{src, path, label,
    // name, task, ts, mtime, size, total, lines}], counts: {src: n}, by: 'rg' | 'node', ms, more}
    'GET find': async (q) => {
      const t0 = Date.now();
      const st = planOf(q);
      const ts = terms(q.q);
      const proj = path.dirname(q.root);
      const dir = path.relative(proj, planDir(q.root, st.id));
      const empty = { log: { events: [], total: 0 }, files: [], counts: {}, by: null, ms: 0, more: false };
      if (!ts.length) return empty;
      const ws = wordsOf(ts).sort((a, b) => b.length - a.length);
      // the plan's log: every event
      const log = logHits((await logLines(proj, path.join(dir, 'events.jsonl'), ws[0])) ?? '', ts);
      // its files: the places in its folder, the documents it lists in the project
      const inProj = (f) => {
        const abs = path.resolve(proj, f);
        return abs.startsWith(proj + path.sep) ? path.relative(proj, abs) : null;
      };
      const listed = (st.docs ?? []).map(inProj).filter((f) => f && !f.startsWith(dir + path.sep));
      const targets = [...PLACES.map((p) => path.join(dir, p)).filter((p) => fs.existsSync(path.join(proj, p))), ...listed.filter((f) => fs.existsSync(path.join(proj, f)))];
      let by = 'node';
      let files = null;
      if (targets.length && (await hasRg())) files = await rgFiles(proj, targets, ws);
      if (files) by = 'rg';
      else files = targets.length ? walkFiles(proj, targets) : [];
      // what the recorded files were (files/<sha>: a path written, which version)
      const written = new Map();
      for (const f of Object.values(st.files ?? {}))
        f.versions.forEach((v, i) => v.sha && written.set(v.sha, { label: f.rel ?? f.path, ts: v.ts, actor: v.actor, latest: i === f.versions.length - 1, n: i + 1 }));
      const found = [];
      const counts = { log: log.total };
      let more = false;
      for (const f of files) {
        const inPlan = f.startsWith(dir + path.sep);
        const src = inPlan ? sourceOf(path.relative(dir, f)) : 'docs';
        if (!src || src === 'log') continue;
        let label = inPlan && src === 'docs' ? path.relative(path.join(dir, 'docs'), f) : f;
        let task = null;
        let when = null;
        if (src === 'written') {
          const w = written.get(path.basename(f));
          if (w) (label = `${home(w.label)}${w.latest ? '' : ` (version ${w.n})`}`), (when = w.ts);
        } else if (src === 'scratch') label = path.relative(path.join(dir, 'scratch'), f);
        else if (src === 'runs') {
          const r = runOf(path.basename(f));
          if (r) (task = r.task), (when = r.ts), (label = `${r.kind} run`);
        }
        const x = readText(path.join(proj, f));
        if (!x?.text || !fileMatches(x.text, label, ts)) continue;
        counts[src] = (counts[src] ?? 0) + 1;
        if (found.length >= MAX_FILES) {
          more = true;
          continue;
        }
        const { lines, total } = lineHits(x.text, ts);
        found.push({ src, path: f, label, name: path.basename(label.replace(/ \(version \d+\)$/, '')), task, ts: when, mtime: new Date(x.mtime).toISOString(), size: x.size, total, lines });
      }
      const order = Object.keys(SOURCES);
      found.sort((a, b) => order.indexOf(a.src) - order.indexOf(b.src) || (b.ts ?? b.mtime).localeCompare(a.ts ?? a.mtime));
      return { log, files: found, counts, by, ms: Date.now() - t0, more };
    },
  };
}
