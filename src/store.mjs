// ATF file store: locate the .atf root, append events under a lock, read + fold.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfigFile, writeConfigFile } from './toml.mjs';
import { initConfigFile, PROJECT_TEMPLATE } from './config.mjs';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fold, PROTOCOL_VERSION, reviewRefusal, parentTransitions } from './core.mjs';
import { snapshotDrafts } from './changes.mjs';
import { currentPerson, NO_PERSON } from './person.mjs';
import { checkEvents } from './secrets.mjs';
import { usageDrafts } from './usage.mjs';

export const ROOT_NAME = '.atf';

/**
 * Resolve the ATF root directory:
 *  1. $ATF_DIR
 *  2. nearest ancestor containing .atf/
 *  3. main git worktree's .atf/ (so agents in `git worktree`s share the board)
 */
export function findRoot(cwd = process.cwd()) {
  if (process.env.ATF_DIR) return path.resolve(process.env.ATF_DIR);
  let dir = path.resolve(cwd);
  for (;;) {
    const cand = path.join(dir, ROOT_NAME);
    if (fs.existsSync(cand)) return cand;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    const cand = path.join(path.dirname(common), ROOT_NAME);
    if (fs.existsSync(cand)) return cand;
  } catch {}
  return null;
}

export function initRoot(dir = process.cwd()) {
  const root = path.join(path.resolve(dir), ROOT_NAME);
  fs.mkdirSync(path.join(root, 'plans'), { recursive: true });
  registerRoot(root);
  if (!readConfigFile(root).file) initConfigFile({ dir: root, template: PROJECT_TEMPLATE });
  return root;
}

export const planDir = (root, planId) => path.join(root, 'plans', planId);
/**
 * The plan's documents folder (docs/team-plans.md): whatever is written there, in any
 * format and subfolder, is a plan document, with nothing to attach.
 */
export const docsDir = (root, planId) => path.join(planDir(root, planId), 'docs');
/**
 * A plan's scratch folder (docs/team-plans.md): temporary artifacts of the coordinator and
 * its agents. Not a plan document, not recorded, never shared with others on the plan
 * (local to this machine); it lives as long as the plan, cleared only when a person says.
 */
export const scratchDir = (root, planId) => path.join(planDir(root, planId), 'scratch');
const MAX_DOCS = 500;
/** The files in the plan's documents folder: paths relative to the project, sorted. */
export function folderDocs(root, planId) {
  const base = docsDir(root, planId);
  const proj = path.dirname(root);
  const out = [];
  const walk = (dir) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || out.length >= MAX_DOCS) continue;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) out.push(path.relative(proj, f));
    }
  };
  walk(base);
  return out;
}
/**
 * The plan's documents (`documents` on its state): those it lists (`docs`: paths in the
 * project, atf plan update --doc), then every file in its documents folder (`folder`:
 * the folder's files, when already read).
 */
export function withDocuments(root, planId, st, folder = folderDocs(root, planId)) {
  st.documents = [...new Set([...(st.docs ?? []), ...folder])];
  return st;
}
export const eventsPath = (root, planId) => path.join(planDir(root, planId), 'events.jsonl');

export function listPlanIds(root) {
  const dir = path.join(root, 'plans');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((p) => fs.existsSync(eventsPath(root, p)));
}

export function getCurrentPlan(root) {
  if (process.env.ATF_PLAN) return process.env.ATF_PLAN;
  const f = path.join(root, 'current');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() || null : null;
}

export function setCurrentPlan(root, planId) {
  fs.writeFileSync(path.join(root, 'current'), planId + '\n');
}

export function readEvents(root, planId) {
  const p = eventsPath(root, planId);
  if (!fs.existsSync(p)) return [];
  const out = [];
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a torn trailing line from a crashed writer: skip
    }
  }
  return out;
}

/**
 * The events appended to a plan's log since byte `offset` (0: all of them): complete lines
 * only, a line still being written is left for the next read. Returns {events, offset: where
 * the next read starts, size, ino}. A log that shrank or was replaced (another inode than
 * `ino`) is read from the start: {reset: true}.
 */
export function readEventsFrom(root, planId, offset = 0, ino = null) {
  const p = eventsPath(root, planId);
  let fd;
  try {
    fd = fs.openSync(p, 'r');
  } catch {
    return { events: [], offset: 0, size: 0, ino: null, reset: offset > 0 };
  }
  try {
    const st = fs.fstatSync(fd);
    const reset = offset > st.size || (ino != null && st.ino !== ino);
    const from = reset ? 0 : offset;
    const len = st.size - from;
    if (len <= 0) return { events: [], offset: from, size: st.size, ino: st.ino, reset };
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, from + got);
      if (!n) break;
      got += n;
    }
    let end = buf.lastIndexOf(10, got - 1) + 1; // after the last complete line
    // a last line without its newline: taken when it is a whole event (an event is an object,
    // and no part of one parses), else left until it is complete
    if (end < got) {
      try {
        const last = JSON.parse(buf.toString('utf8', end, got));
        if (last && typeof last === 'object') end = got;
      } catch {}
    }
    const events = [];
    for (const line of buf.toString('utf8', 0, end).split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // a torn line from a crashed writer: skip (as readEvents)
      }
    }
    return { events, offset: from + end, size: st.size, ino: st.ino, reset };
  } finally {
    fs.closeSync(fd);
  }
}

export function loadPlan(root, planId) {
  return withDocuments(root, planId, fold(readEvents(root, planId)));
}

// ---------- locking ----------
const LOCK_STALE_MS = 30_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLock(root, planId, fn, timeoutMs = 10_000) {
  const lock = path.join(planDir(root, planId), '.lock');
  fs.mkdirSync(planDir(root, planId), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, 'owner'), `${process.pid}@${os.hostname()} ${Date.now()}`);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age > LOCK_STALE_MS) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() - start > timeoutMs) throw new Error(`timeout acquiring lock ${lock}`);
      sleepSync(15 + Math.random() * 35);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Transaction: under the plan lock, fold current state, let `fn(state)` validate
 * and return event drafts ({type, task?, data}), then append them with seq numbers.
 * Also refreshes state.json (a convenience snapshot for frontends).
 */
export function transact(root, planId, actor, fn) {
  // put away on this devpod (src/away.mjs): read-only until continued (a shared plan is not
  // synced meanwhile: a write here would wait unseen, and others' would not come)
  if (fs.existsSync(path.join(planDir(root, planId), 'away.json'))) throw new Error(`${planId} is put away on this devpod: read-only until you continue it (atf plan continue ${planId})`);
  // always local, also for a shared plan: its sync process pushes what is written here
  // (src/syncd.mjs), so a write never waits for the network nor fails with it
  return transactLocal(root, planId, actor, fn);
}

/**
 * Conflicts a sync found (src/sync.mjs): a plan.conflict event each (C1, C2, …), written
 * locally as `actor` (whoever synced; the person is theirs) and pushed with the rest.
 */
export function recordConflicts(root, planId, actor, conflicts) {
  if (!conflicts?.length) return [];
  return transactLocal(root, planId, actor, (st) => {
    let n = Object.keys(st.conflicts ?? {}).length;
    return conflicts.map((c) => ({ type: 'plan.conflict', data: { id: `C${++n}`, ...c } }));
  }).events;
}

function transactLocal(root, planId, actor, fn) {
  // the trace (docs/team-plans.md): every event carries the email of the person it was
  // written for, whoever wrote it (they, their coordinator, their agents)
  if (!actor.person) {
    const me = currentPerson(root);
    if (!me) throw new Error(NO_PERSON);
    actor = { ...actor, person: me.email };
  }
  // and the name they chose (src/person.mjs): everyone sees it, the latest wins
  if (!actor.name) {
    const me = currentPerson(root);
    if (me?.shown && me.email === actor.person) actor = { ...actor, name: me.shown };
  }
  const res = withLock(root, planId, () => {
    const events = readEvents(root, planId);
    const state = fold(events);
    // §15: snapshots of the project's repos when a leaf task starts or leaves in_progress
    const own0 = fn(state) || [];
    // what the agents concerned used since they last said (src/usage.mjs): a worker's on its
    // step or status change, a coordinator's whenever it writes; marked once written. Never in
    // the way of the write: if it fails, the write goes without it (its calls go the next time)
    const shared = fs.existsSync(path.join(planDir(root, planId), 'remote.json'));
    // a shared plan's log goes to everyone: its text checked for secrets first (src/secrets.mjs)
    if (own0.length && shared) checkEvents(own0);
    let use = { drafts: [], commit: () => {} };
    try {
      use = usageDrafts({ root, planId, state, actor, drafts: own0, config: readConfig(root) });
      if (use.drafts.length && shared) checkEvents(use.drafts);
    } catch {
      use = { drafts: [], commit: () => {} };
    }
    const own = [...use.drafts, ...own0];
    const drafts = snapshotDrafts({ root, planId, state, drafts: own, cfg: readConfig(root) });
    let seq = state.last_seq;
    const written = drafts.map((d) => {
      const ev = {
        v: PROTOCOL_VERSION,
        seq: ++seq,
        id: 'ev_' + crypto.randomBytes(6).toString('hex'),
        ts: new Date().toISOString(),
        plan: planId,
        type: d.type,
        ...(d.task ? { task: d.task } : {}),
        actor,
        data: d.data || {},
      };
      return ev;
    });
    if (written.length) {
      // parents that keep their criteria (§5.2): their review follows from their children
      for (const d of parentTransitions(fold(events.concat(written))))
        written.push({ v: PROTOCOL_VERSION, seq: ++seq, id: 'ev_' + crypto.randomBytes(6).toString('hex'), ts: new Date().toISOString(), plan: planId, type: d.type, task: d.task, actor, data: d.data });
      fs.mkdirSync(planDir(root, planId), { recursive: true });
      fs.appendFileSync(eventsPath(root, planId), written.map((e) => JSON.stringify(e)).join('\n') + '\n');
      const next = fold(events.concat(written));
      const snap = path.join(planDir(root, planId), 'state.json');
      fs.writeFileSync(snap + '.tmp', JSON.stringify(next, null, 2));
      fs.renameSync(snap + '.tmp', snap);
      try {
        use.commit();
      } catch {} // not marked: its calls go again (in the log twice, at worst)
      return { events: written, state: next };
    }
    return { events: [], state };
  });
  if (res.events.length) {
    if (res.events.some((e) => e.type === 'plan.created')) registerRoot(root);
    runHooks(root, planId, res.events);
  }
  return res;
}

// ---------- hooks ----------
/** The project's config: .atf/config.toml (or, before TOML, config.json). */
export function readConfig(root) {
  return readConfigFile(root).data;
}

/** Change the project's config; comments in it stay where they can (toml.mjs updateToml). */
export function writeConfig(root, cfg) {
  writeConfigFile(root, cfg, 'config', '# ATF project config (atf config shows the files in use)\n\n');
}

/**
 * Post-write hooks: config.toml `hooks.post_write` is a list of argv arrays.
 * Each runs detached and fire-and-forget after a transaction commits, so a slow
 * or broken hook can never block or fail an agent's `atf` call.
 * Env: ATF_DIR, ATF_PLAN, ATF_HOOK_FROM_SEQ, ATF_HOOK_TO_SEQ, ATF_HOOK_TYPES.
 * Set ATF_NO_HOOKS=1 to disable.
 */
export function runHooks(root, planId, events) {
  if (process.env.ATF_NO_HOOKS === '1') return;
  const hooks = readConfig(root).hooks?.post_write;
  if (!Array.isArray(hooks)) return;
  const env = {
    ...process.env,
    ATF_DIR: root,
    ATF_PLAN: planId,
    ATF_HOOK_FROM_SEQ: String(events[0].seq),
    ATF_HOOK_TO_SEQ: String(events[events.length - 1].seq),
    ATF_HOOK_TYPES: [...new Set(events.map((e) => e.type))].join(','),
  };
  for (const argv of hooks) {
    if (!Array.isArray(argv) || !argv.length) continue;
    try {
      const child = spawn(argv[0], argv.slice(1), { env, cwd: path.dirname(root), detached: true, stdio: 'ignore' });
      child.on('error', () => {}); // e.g. ENOENT: never crash the writer
      child.unref();
    } catch {}
  }
}

// ---------- actor identity ----------
/**
 * Build the actor block. Generic env first; harness context is optional
 * enrichment picked up from well-known env vars (herdr, tmux) or ATF_CTX_*.
 */
export function resolveActor(overrides = {}) {
  const env = process.env;
  const ctx = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('ATF_CTX_') && v) ctx[k.slice(8).toLowerCase()] = v;
  }
  // the pane belongs to $ATF_ACTOR: an actor named with --as in someone else's shell (a
  // subagent of the coordinator's harness, atf dispatch) does not take it over
  const own = !overrides.id || !env.ATF_ACTOR || overrides.id === env.ATF_ACTOR;
  if (own && env.HERDR_PANE_ID) ctx.herdr_pane ??= env.HERDR_PANE_ID;
  if (env.HERDR_WORKSPACE_ID) ctx.herdr_workspace ??= env.HERDR_WORKSPACE_ID;
  if (env.HERDR_SOCKET_PATH) ctx.herdr_socket ??= env.HERDR_SOCKET_PATH; // identifies the herdr server/session
  if (own && env.TMUX_PANE) ctx.tmux_pane ??= env.TMUX_PANE;
  const harness =
    overrides.harness || env.ATF_HARNESS || (env.HERDR_ENV === '1' ? 'herdr' : env.TMUX ? 'tmux' : 'shell');
  const actor = {
    id: overrides.id || env.ATF_ACTOR || `${os.userInfo().username}`,
    role: overrides.role || env.ATF_ROLE || 'agent',
    harness,
  };
  if (Object.keys(ctx).length) actor.ctx = ctx;
  // a coordinator's focus: the task it coordinates as its implementation plan (its own)
  if (own && env.ATF_FOCUS) actor.focus = env.ATF_FOCUS;
  return actor;
}

export function newPlanId(title) {
  const slug = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 32)
    .replace(/^-+|-+$/g, '');
  return `${slug || 'plan'}-${crypto.randomBytes(2).toString('hex')}`;
}

// ---------- project registry ----------
// A user-level list of known .atf roots, so frontends can show plans across projects.
// Maintained automatically (atf init, plan creation); harnesses may add roots they
// discover. Missing roots are pruned on read.
export function registryPath() {
  if (process.env.ATF_REGISTRY) return process.env.ATF_REGISTRY;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'atf', 'roots.json');
}

function readRegistryFile() {
  try {
    const j = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
    return Array.isArray(j.roots) ? j : { roots: [] };
  } catch {
    return { roots: [] };
  }
}

export function registerRoot(root) {
  if (process.env.ATF_NO_REGISTRY === '1') return;
  try {
    root = path.resolve(root);
    const reg = readRegistryFile();
    const now = new Date().toISOString();
    const hit = reg.roots.find((r) => r.path === root);
    if (hit) {
      if (Date.now() - Date.parse(hit.seen || 0) < 60_000) return; // avoid rewriting on every call
      hit.seen = now;
    } else reg.roots.push({ path: root, added: now, seen: now });
    fs.mkdirSync(path.dirname(registryPath()), { recursive: true });
    const tmp = registryPath() + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
    fs.renameSync(tmp, registryPath());
  } catch {
    // the registry is a convenience; never fail a write because of it
  }
}

/** Known roots that still exist (pruned in place when `prune` is set). */
export function knownRoots({ prune = true } = {}) {
  const reg = readRegistryFile();
  const alive = reg.roots.filter((r) => fs.existsSync(path.join(r.path, 'plans')));
  if (prune && alive.length !== reg.roots.length) {
    try {
      fs.writeFileSync(registryPath(), JSON.stringify({ ...reg, roots: alive }, null, 2));
    } catch {}
  }
  return alive.map((r) => r.path);
}

/** Project display name for a root: the directory containing .atf. */
export const projectName = (root) => path.basename(path.dirname(root));

// ---------- skill installation ----------
// The agent skill (skill/atf/SKILL.md) is installed by symlinking it into the skill
// directories agents discover automatically: ~/.agents/skills (Agent Skills standard;
// pi and others) and ~/.claude/skills (Claude Code) when ~/.claude exists. A symlink
// keeps it current with the checkout.
export const SKILL_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skill', 'atf');

export function skillTargets() {
  const home = os.homedir();
  const t = [{ id: 'agents', dir: path.join(home, '.agents', 'skills') }];
  if (fs.existsSync(path.join(home, '.claude'))) t.push({ id: 'claude', dir: path.join(home, '.claude', 'skills') });
  return t;
}

/** Status per target: installed (our symlink), other (something else named atf), missing. */
export function skillStatus() {
  return skillTargets().map((t) => {
    const link = path.join(t.dir, 'atf');
    let state = 'missing';
    try {
      const st = fs.lstatSync(link);
      state = st.isSymbolicLink() && path.resolve(t.dir, fs.readlinkSync(link)) === SKILL_SRC ? 'installed' : 'other';
    } catch {}
    return { ...t, link, state };
  });
}

/** Is the skill discoverable without passing its path (any target installed)? */
export const skillInstalled = () => skillStatus().some((t) => t.state === 'installed');

// ---------- wait cursors ----------
// Per actor and plan: the last event seq that actor's `atf wait` has reported up to.
// The next wait reports everything relevant after it, so events that happen between two
// waits (e.g. a task finishing before the coordinator calls wait again) are not lost.
const cursorFile = (root, planId, actorId) => path.join(planDir(root, planId), 'cursors', `${String(actorId).replace(/[^A-Za-z0-9_.-]/g, '_')}.seq`);

export function readCursor(root, planId, actorId) {
  try {
    const n = Number(fs.readFileSync(cursorFile(root, planId, actorId), 'utf8'));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function writeCursor(root, planId, actorId, seq) {
  const f = cursorFile(root, planId, actorId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.' + process.pid, String(seq));
  fs.renameSync(f + '.' + process.pid, f);
}

// What the actor's last wait reported as needing it (attention keys "T3:review"), so
// `atf wait --new` wakes only for something not reported yet (a harness that wakes an
// idle agent must not wake it again and again for an item it chose to leave for now).
const seenFile = (root, planId, actorId) => cursorFile(root, planId, actorId).replace(/\.seq$/, '.seen');
export function readSeen(root, planId, actorId) {
  try {
    return new Set(JSON.parse(fs.readFileSync(seenFile(root, planId, actorId), 'utf8')));
  } catch {
    return new Set();
  }
}
export function writeSeen(root, planId, actorId, keys) {
  const f = seenFile(root, planId, actorId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.' + process.pid, JSON.stringify([...keys]));
  fs.renameSync(f + '.' + process.pid, f);
}

// A harness-side waiter (`atf wait --new` run in the background for an idle agent): while
// it runs, the agent is taken care of and needs no other nudge.
const waiterFile = (root, planId, actorId) => cursorFile(root, planId, actorId).replace(/\.seq$/, '.waiter');
export function registerWaiter(root, planId, actorId) {
  const f = waiterFile(root, planId, actorId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  process.on('exit', () => {
    try {
      if (JSON.parse(fs.readFileSync(f, 'utf8')).pid === process.pid) fs.rmSync(f, { force: true });
    } catch {}
  });
}
export function hasLiveWaiter(root, planId, actorId) {
  try {
    const { pid } = JSON.parse(fs.readFileSync(waiterFile(root, planId, actorId), 'utf8'));
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

// ---------- review drafts ----------
// Feedback items collected before they are sent (per plan and actor): any tool (CLI,
// board, an editor plugin) adds drafts; `atf feedback submit` applies them in one write.
const draftsFile = (root, planId, actorId) => path.join(planDir(root, planId), 'drafts', `${String(actorId).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);

export function readDrafts(root, planId, actorId) {
  try {
    return JSON.parse(fs.readFileSync(draftsFile(root, planId, actorId), 'utf8')).items || [];
  } catch {
    return [];
  }
}

export function writeDrafts(root, planId, actorId, items) {
  const f = draftsFile(root, planId, actorId);
  if (!items.length) return fs.rmSync(f, { force: true });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.' + process.pid, JSON.stringify({ items }, null, 2));
  fs.renameSync(f + '.' + process.pid, f);
}

/**
 * Turn drafts into one transaction's events. Per task: change requests (and notes)
 * on a task in review/done send it back with all points numbered; on other tasks they
 * become feedback notes. The human's change requests never send a task back: they
 * become one feedback note for the coordinator, which decides what to do (§12.5). Approvals mark a task in review done. One plan.review event
 * summarizes the batch, so a coordinator waiting on the plan wakes once.
 */
export function reviewEvents(state, items, actorOrId, { force = false } = {}) {
  const actor = typeof actorOrId === 'string' ? { id: actorOrId, role: 'human' } : actorOrId;
  const actorId = actor.id;
  const byTask = new Map();
  const refused = [];
  for (const it of items) {
    if (!state.tasks[it.task]) continue;
    // approving or sending back is a review decision; notes anyone may leave. The human's
    // change requests are input for the coordinator (a note), so they need no permission.
    const humanInput = actor.role === 'human' && it.action === 'change';
    if (it.action !== 'note' && !humanInput && !force) {
      const why = reviewRefusal(state.tasks[it.task], actor);
      if (why) {
        refused.push({ task: it.task, action: it.action, why });
        continue;
      }
    }
    if (!byTask.has(it.task)) byTask.set(it.task, []);
    byTask.get(it.task).push(it);
  }
  const loc = (it) => (it.file ? ` (${it.file}${it.line ? ':' + it.line : ''})` : '');
  const evs = [];
  const summary = { approved: [], changes: [], notes: [], input: [] };
  for (const [id, its] of byTask) {
    const t = state.tasks[id];
    const changes = its.filter((i) => i.action === 'change');
    const notes = its.filter((i) => i.action === 'note');
    const approve = its.find((i) => i.action === 'approve');
    if (changes.length && actor.role === 'human') {
      // v2: the human does not send work back; the coordinator reads this and decides
      // (send it back with its own instructions, a follow-up task, a plan change, …)
      const points = [...changes.map((i, n) => `${n + 1}. ${i.message}${loc(i)}`), ...notes.map((i) => `(note) ${i.message}${loc(i)}`)].join('\n');
      evs.push({ type: 'task.note', task: id, data: { kind: 'feedback', message: `change request: ${points}` } });
      summary.input.push(id);
    } else if (changes.length && ['review', 'done'].includes(t.status)) {
      // change requests are the numbered points to address; notes ride along unnumbered
      const points = [...changes.map((i, n) => `${n + 1}. ${i.message}${loc(i)}`), ...notes.map((i) => `(note) ${i.message}${loc(i)}`)].join('\n');
      evs.push({ type: 'task.status', task: id, data: { status: 'todo', changes: true, message: points } });
      summary.changes.push(id);
    } else {
      for (const i of [...changes, ...notes]) evs.push({ type: 'task.note', task: id, data: { kind: 'feedback', message: `${i.action === 'change' ? 'change: ' : ''}${i.message}${loc(i)}` } });
      if (changes.length || notes.length) summary.notes.push(id);
      if (approve && !changes.length && !summary.input.includes(id)) {
        if (t.status === 'review') {
          evs.push({ type: 'task.status', task: id, data: { status: 'done', message: `approved by ${actorId}${approve.message ? ': ' + approve.message : ''}` } });
          summary.approved.push(id);
        } else evs.push({ type: 'task.note', task: id, data: { kind: 'feedback', message: `approved by ${actorId}${approve.message ? ': ' + approve.message : ''} (task was ${t.status})` } });
      }
    }
  }
  // sending work back in a finished plan reopens the plan (else nothing would pick it up)
  const sentBack = [...summary.changes, ...summary.input];
  if (sentBack.length && state.status !== 'active')
    evs.push({ type: 'plan.status', data: { status: 'active', message: `reopened: changes requested on ${sentBack.join(',')}` } });
  const parts = [summary.approved.length && `${summary.approved.length} approved (${summary.approved.join(',')})`, summary.changes.length && `${summary.changes.length} sent back with changes (${summary.changes.join(',')})`, summary.input.length && `change requests for the coordinator on ${summary.input.join(',')}`, summary.notes.length && `notes on ${summary.notes.join(',')}`].filter(Boolean);
  const text = `review by ${actorId}: ${parts.join('; ') || 'nothing applicable'}`;
  evs.push({ type: 'plan.review', data: { summary: text, items: items.map(({ task, action, message, file, line }) => ({ task, action, message, ...(file ? { file } : {}), ...(line ? { line } : {}) })) } });
  return { events: evs, summary: text, refused };
}
