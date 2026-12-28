#!/usr/bin/env node
// atf-web: ATF in the browser (docs/webui-design.md §4.4). One server per user, on
// 127.0.0.1 only: reach it through one SSH tunnel (ssh -L 7420:localhost:7420 devpod).
//
//   GET  /?token=…          sets the session cookie (the URL atf-web prints)
//   GET  /api/overview      projects, their plans (open plans with their folded state),
//                           what needs the human, the plans' agents
//   GET  /api/plan          ?root&plan   one plan (closed ones too)
//   GET  /api/brief         ?root&plan[&task]   what to know to act on a task / the plan
//   GET  /api/doc           ?root&plan&doc      a plan document
//   GET  /api/written       ?root&plan&path[&version]  a file written outside the code, as
//                           recorded (src/writes.mjs): its content as a download / inline
//   GET  /api/log           ?root&plan[&n]      the plan's last events
//   GET  /api/live          ?root&plan&task     a task's runs (builds, tests, pipelines)
//   GET  /api/live/run      ?root&plan&task&ref[&raw][&item]  one run: its view, output, an item
//   GET  /api/changes       ?root&plan          files each task changed, with line counts
//   GET  /api/diff          ?root&plan[&task][&file]  the patch of a task / the plan / a file
//   GET  /api/file          ?root&path          a file of the project (the file viewer)
//   POST /api/action        {root, plan, action, task?, message?, status?, id?}  as the human (id: a permission request's, a question's)
//   POST /api/coordinator   {root, plan, fresh?, kind?, model?, thinking?, save?}  start / resume /
//                           replace it; save: the harness, model and level are kept on the plan
//   GET  /api/settings      ?scope=user|herdr|project[&root]  a config file: its text, its
//                           data, the settings it can hold (src/settings.mjs)
//   POST /api/settings      {scope, root?, changes: [{path, value|null}]}  checked, then
//                           written with the file's comments kept; {scope, root?, text}: the
//                           whole file (it must parse)
//   GET  /api/newplan       what the New plan page offers: the projects folder
//                           ([web] projects_dir), your places ([web.places]), the projects,
//                           the harnesses
//   GET  /api/folders       ?path   a folder's sub-folders (the New plan page's folder picker)
//   POST /api/plans         {where: {project: name, place?} | {dir} | {root}, how: 'shape' | 'talk' | 'create',
//                           text | title, goal, docs, kind, model, thinking, start}: the folder
//                           made an ATF project if it is none, then a new-plan coordinator to
//                           talk it through, or the plan created (and its coordinator started)
//   GET  /api/disk          a plan's task directories here: size, whether each can go (src/disk.mjs)
//   POST /api/disk/remove   {root, plan, tasks | canGo}: removed, only what can be rebuilt
//   POST /api/repos/add     {root, plan, repo, why?}: the plan uses it (src/planrepos.mjs)
//   GET  /api/backup        backing up your private plans (src/backup.mjs): on, where, the key
//   POST /api/backup        {action: on {passphrase, again} | off | passphrase {current, next,
//                           again} | plan {root, plan, off}}: the person's own (atf-web is theirs)
//   GET  /api/invites       the shared plans you are invited to, not joined (src/invite.mjs;
//                           asked of the team's server at most once a minute; fresh=1: now)
//   POST /api/invite        {root, plan, email, note} | {…, withdraw: true}: yours to do
//   GET  /api/people        the team's people, to invite: [{email, name}] (the server's, kept
//                           five minutes; unreachable: those on your shared plans here)
//   GET  /api/leave         {root, plan}: what leaving the shared plan would do (src/leave.mjs)
//   POST /api/leave         {root, plan, settle: {tasks, questions}}: left, synced, removed here
//   GET  /api/handover      {root, plan, at}: what handing the plan's own clone over would do
//   POST /api/handover      {root, plan, at}: handed over to the shared clone (src/repos.mjs)
//   GET  /api/away          what putting a plan away would do (src/away.mjs)
//   POST /api/away          {root, plan}: put away on this devpod
//   POST /api/continue      {root, plan}: back (a shared plan fetched again)
//   GET  /api/workspaces    the workspaces (docs/workspaces-design.md) besides the cockpit: built
//                           in (./workspaces/<name>) and yours (~/.config/atf/workspaces/<name>);
//                           their files are served at /ws/<name>/<file>
//   *    /api/ws/<name>/<route>  a workspace's own routes (its server.mjs: {'GET tree': fn}),
//                           behind the same sign-in and checks
//   *    /app/<name>/…      a workspace's app of its own (its server.mjs's export `app`):
//                           pages, requests and WebSockets, e.g. proxied to a program it runs
//   GET  /api/search        the closed plans, for the search: their tasks (id, title, status)
//                           and documents (the open ones come with the overview)
//   GET  /api/harness       ?root&plan   what can run its coordinator: the harnesses, their
//                           thinking levels, the config's settings and model menus, the plan's
//   GET  /api/stream        server-sent events: {plans: [key], sessions: bool} on changes
//   GET  /api/overview?only=<key>\t<seq>\n…   only those plans (the rest {key, same}); of each,
//                          the tasks changed since the version (seq) the page has (`delta`)
//   GET  /api/task         one task in full (history, notes, artifacts), for its page
//   POST /api/shell        a new shell (in a plan's project, or home); /api/shell/close ends one
//   WS   /ws                the agents' terminals and the shells, relayed to atf-sessiond
//                           (and herdr's panes, `herdr:<pane>`, mirrored: ./herdr.mjs)
//
// Reads go through store/core, writes through src/actions.mjs (the same events as the
// board and the CLI). The server also runs the supervisor (src/supervisor.mjs).
import os from 'node:os';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { quotaSource } from './quota.mjs';
import { refreshPrices } from '../../src/copilot-prices.mjs';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { knownRoots, listPlanIds, readEvents, eventsPath, readConfig, initRoot, resolveActor } from '../../src/store.mjs';
import { brief, fold, HUMAN, isPersonId } from '../../src/core.mjs';
import { attentionOf, liveAgent } from '../../src/attention.mjs';
import { humanAction, humanActor, ACTIONS, saveCoordinatorHarness } from '../../src/actions.mjs';
import { addPlanRepo, ownClonesOf, takeInFoundQuietly } from '../../src/planrepos.mjs';
import { leavePlan, leaveReport } from '../../src/leave.mjs';
import { invite, invitesFor, withdrawInvite } from '../../src/invite.mjs';
import { mergePeople } from '../../src/remotes/postgres.mjs';
import { answersOf, backupOn, backupSettings, backupStatus, backupTarget, keyPerson, newPassphrase, planBackupState, setBackupSettings, setLeftOut, turnOn } from '../../src/backup.mjs';
import { handOver, handOverReport } from '../../src/repos.mjs';
import { AGENT_KINDS, modelMenu, launcherConfig, launchNewCoordinator, coordinatorName, coordinatorFor } from '../../src/launch.mjs';
import { shapeTask } from './starters.mjs';
import { SETTINGS, SCOPES, harnessAt, readScope, checkChange, applyChanges, checkText, workspaceSettings, workspaceValues } from '../../src/settings.mjs';
import { writeConfigFile } from '../../src/toml.mjs';
import { liveDir, activeRuns, taskLive, liveBadge, liveView, liveItem, hasView, hasItem, readTail, earlierText, loadLiveKinds, enableAutoRefresh } from '../../src/live.mjs';
import { planChanges, changeMode, levelSets, totals, onlyFile, patchText, projectPath } from '../../src/changes.mjs';
import { keyOf, describe } from '../../src/notify.mjs';
import { userConfigDir } from '../../src/config.mjs';
import { sessionsBackend, sessionsLiveness, sessionAgent, socketPath, ensureDaemon, daemonUp, call, connect, sessionsConfig } from '../../src/sessions.mjs';
import { startSupervisor } from '../../src/supervisor.mjs';
import { planCache as newPlanCache } from '../../src/plancache.mjs';
import { wsAccept } from './ws.mjs';
import { proxyTo } from './proxy.mjs';
import { relay } from './relay.mjs';
import { herdrSocket, herdrWatch } from './herdr.mjs';
import { fork } from 'node:child_process';
import { startStats } from './stats.mjs';
import { recordedContent } from '../../src/writes.mjs';
import { isShared, openRemote, pendingOf, remoteConfig, syncState } from '../../src/sync.mjs';
import { recordedBlob } from '../../src/docsync.mjs';
import { currentPerson, forgetPerson, personName, personNames, showPersons } from '../../src/person.mjs';
import { remoteFromArg } from '../../src/share.mjs';
import { syncRunning } from '../../src/syncd.mjs';
import { repositoriesOf, workspacesOf } from '../../src/workspace.mjs';
import { leftOnDisk, planDisk, processCwds, removeTaskDir } from '../../src/disk.mjs';
import { awayOf, awayPlans, continuePlan, putAway, putAwayReport } from '../../src/away.mjs';
import { codeSig } from '../../src/sessiond.mjs';
import { teamEnabled } from '../../src/team.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
/**
 * The page's version: a fingerprint of what it is made of (public/, the text field vi keys use,
 * and the workspaces shown: what of theirs the page loads, /ws/<name>/…), taken at start. Sent to
 * each page when it connects: a page that started on another one reloads (or, something typed in
 * it, offers to), so a restart with changes to the page needs no reload by hand; changes to a
 * server alone (atf-web's, a workspace's server.mjs) leave pages as they are.
 */
export function pageSig(workspaceDirs = []) {
  const h = crypto.createHash('sha1');
  let n = 0;
  const walk = (base, d, depth, ws) => {
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const e of list) {
      if (n > 3000) return; // a workspace folder that is a whole project: enough of it
      const f = path.join(d, e.name);
      const rel = path.relative(base, f);
      if (ws && (e.name.startsWith('.') || e.name === 'node_modules')) continue;
      const st = fs.statSync(f, { throwIfNoEntry: false }); // a link: what it points at
      if (st?.isDirectory()) {
        if (depth < 4) walk(base, f, depth + 1, ws);
      } else if (st?.isFile() && (!ws || (TYPES[path.extname(e.name)] && rel !== 'server.mjs'))) {
        n++;
        try {
          h.update(`${ws ?? ''}/${rel}\n`).update(fs.readFileSync(f));
        } catch {}
      }
    }
  };
  walk(PUBLIC, PUBLIC, 0, null);
  const tf = path.join(HERE, '..', 'herdr', 'lib', 'textfield.mjs');
  if (fs.existsSync(tf)) h.update(fs.readFileSync(tf));
  for (const [name, dir] of [...workspaceDirs].sort((a, b) => a[0].localeCompare(b[0]))) walk(dir, dir, 0, name);
  return h.digest('hex').slice(0, 12);
}
const SESSIONS_CLI = path.resolve(HERE, '../../bin/atf-sessions.mjs');
const ATF_CLI = path.resolve(HERE, '../../bin/atf.mjs');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
const gzipped = new Map(); // a vendor file → {tag, data}: compressed once


/** The token in the URL atf-web prints: ~/.config/atf/web-token (0600), made once. */
/**
 * atf-web's environment with the system's proxy on for Node's fetch: Node uses HTTPS_PROXY /
 * HTTP_PROXY (and NO_PROXY, and a password in the URL) only when started with
 * NODE_USE_ENV_PROXY=1 (Node 24+), read once at its start. So atf-web starts its server with it
 * where a proxy is set (its calls to GitHub: the Copilot allowance, the price list); the server
 * then takes it out of its own environment again (ATF_WEB_ENV_PROXY: it was atf-web's), so the
 * session daemon, its agents and shells start as they would have. Set by you: left as it is.
 * NO_PROXY gets this machine's own names added where missing (they inherit that: never what
 * anyone wants through a proxy). Pure (tested).
 */
export function proxyEnv(env = process.env, version = process.versions.node) {
  const proxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some((k) => env[k]);
  if (!proxy || Number(String(version).split('.')[0]) < 24) return env;
  if (env.NODE_USE_ENV_PROXY != null && env.NODE_USE_ENV_PROXY !== '1') return env; // yours: off
  const add = env.NODE_USE_ENV_PROXY == null ? { NODE_USE_ENV_PROXY: '1', ATF_WEB_ENV_PROXY: '1' } : {};
  // this machine itself never through the proxy (Node's would take even 127.0.0.1 there): its
  // ports atf-web forwards to, its own; NO_PROXY with them (kept: fetch reads it when it asks)
  const k = env.NO_PROXY != null || env.no_proxy == null ? 'NO_PROXY' : 'no_proxy';
  const have = String(env[k] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const local = LOCAL_HOSTS.filter((h) => !have.includes(h));
  if (!local.length && !Object.keys(add).length) return env;
  return { ...env, ...add, ...(local.length ? { [k]: [...have, ...local].join(',') } : {}) };
}
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

export function webToken(file = path.join(userConfigDir(), 'web-token')) {
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t) return t;
  } catch {}
  const t = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const strip = ({ st, ...rest }) => rest; // attention items carry their plan; the client has it
/** An item that needs the human, with what a notification says and its identity. */
const said = (it) => ({ ...strip(it), text: describe(it), nkey: keyOf(it) });

/** Per task with something live: what runs or waits now, else a failed run ({glyph, text, color}). */
function liveBadges(root, id, st, runs = activeRuns(root, id), lives = new Map()) {
  const out = {};
  for (const tid of st.order) {
    const t = st.tasks[tid];
    if (t.children.length || ['todo', 'cancelled'].includes(t.status)) continue;
    const b = liveBadge(liveOf(lives, t, runs));
    if (b) out[tid] = b;
  }
  return out;
}

/**
 * Per task in flight (in progress, blocked, in review): its run at a glance, for the
 * cockpit: the run running or waiting now, else its latest current one; the kind's compact
 * view (what the board shows below a task), at most 7 lines of [text, style] segments.
 */
/** A task's live runs, once per overview (badges and glances share them). */
const liveOf = (lives, t, runs) => {
  if (!lives.has(t.id)) lives.set(t.id, taskLive(t, runs));
  return lives.get(t.id);
};
function liveGlances(root, id, st, runs = activeRuns(root, id), lives = new Map()) {
  const out = {};
  for (const tid of st.order) {
    const t = st.tasks[tid];
    if (t.children.length || !['in_progress', 'blocked', 'review'].includes(t.status)) continue;
    const live = liveOf(lives, t, runs);
    const r = live.now.find((x) => x.waiting) || live.now[0] || live.recorded[0];
    if (!r) continue;
    let lines = [];
    try {
      lines = liveView(r, r.summary, { width: 110, full: false, active: !!r.active })
        .filter((l) => !l.section)
        .slice(0, 7)
        .map((l) => [...l]);
    } catch {}
    out[tid] = { ...runOut(r), lines, runs: live.now.length + live.recorded.length };
  }
  return out;
}

/** A run or artifact for the client: what the list and the view's head show. */
const runOut = (x) => ({
  ref: x.out || x.ref,
  kind: x.kind,
  cmd: x.cmd ?? null,
  cwd: x.cwd ?? null,
  since: x.since ?? null,
  ts: x.ts ?? null,
  exit: x.exit ?? null,
  duration_ms: x.duration_ms ?? null,
  active: !!x.active,
  waiting: !!x.waiting,
  approval: !!x.approval,
  live: !!x.live,
  superseded: !!x.superseded,
  actor: x.actor ?? null,
  description: x.description ?? null,
  summary: { state: x.summary.state, line: x.summary.line, counts: x.summary.counts, mtime: x.summary.mtime ?? null },
  view: hasView(x.kind),
  items: hasItem(x.kind),
});
/** The runs of a task, in the order the board's live view goes through them. */
function liveRunsOf(root, id, st, task) {
  const t = st.tasks[task];
  if (!t) throw Object.assign(new Error(`unknown task ${task}`), { status: 404 });
  const live = taskLive(t, activeRuns(root, id));
  return { live, runs: [...live.now.filter((n) => n.waiting), ...live.now.filter((n) => !n.waiting), ...live.recorded] };
}
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ORPHAN_MS = 10 * 60_000; // a task in progress without an agent and without activity this long: flagged
const MAX_FILE = 2 << 20; // the file viewer shows at most this much of a file

/**
 * Start the server. Returns {server, url, port, close()}. Options: port (0: any free),
 * token, supervise (run the supervisor; default true), pollMs (change detection).
 */
/**
 * The environment of what atf-web starts (shells, coordinators, atf commands): its own,
 * without herdr's variables. atf-web may itself run in a herdr pane; what it starts runs in
 * its session daemon, not in herdr: it must not take that pane for its own (HERDR_PANE_ID),
 * nor place agents in herdr (HERDR_ENV).
 */
export function childEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('HERDR_')) delete env[k];
  return { ...env, ...extra };
}

/**
 * Does the session daemon run older code than this checkout has now (an update since it
 * started)? {stale, pid, started}; null: no daemon (or no answer).
 */
export function daemonCode(socket = socketPath()) {
  try {
    const hi = call({ op: 'hello' }, socket);
    return { stale: hi.code !== codeSig(), pid: hi.pid, started: hi.started };
  } catch (e) {
    // a daemon from before `hello`: older code for sure
    return /unknown op hello/.test(e.message) ? { stale: true, pid: null, started: null } : null;
  }
}
/**
 * What Join a shared plan shows of a plan before it is joined, from its shared log: its
 * goal, who is on it, its tasks (top level: whose, how far), open plan questions, documents.
 */
export function sharedSummary(events) {
  const st = fold(events);
  const people = new Set();
  const docs = new Map();
  for (const ev of events) {
    if (ev.actor?.person) people.add(String(ev.actor.person).toLowerCase());
    if (ev.type === 'plan.doc_saved' && ev.data?.path) docs.set(ev.data.path, ev.ts);
    if (ev.type === 'plan.doc_deleted' && ev.data?.path) docs.delete(ev.data.path);
  }
  const all = st.order.map((id) => st.tasks[id]);
  for (const t of all) if (t.holder) people.add(t.holder);
  const statusOf = (t) => (t.children?.length ? t.rollup_status : t.status) ?? t.status;
  const top = all.filter((t) => !t.parent);
  const leaves = all.filter((t) => !t.children?.length);
  return {
    goal: st.goal || null,
    status: st.status ?? null,
    people: [...people].map((e) => ({ email: e, name: personName(e, null, undefined, st.names ?? {}) })),
    tasks: top.map((t) => ({ id: t.id, title: t.title, status: statusOf(t), holder: t.holder ? personName(t.holder, null, undefined, st.names ?? {}) : null })),
    done: leaves.filter((t) => t.status === 'done').length,
    total: leaves.filter((t) => t.status !== 'cancelled').length,
    questions: Object.values(st.fquestions ?? {})
      .filter((q) => q.status === 'open')
      .map((q) => ({ id: q.id, message: q.message, for: q.for ? personName(q.for, null, undefined, st.names ?? {}) : null })),
    docs: [...docs.keys()].sort(),
  };
}

export const STALE_DAEMON = 'the session daemon runs older code than this checkout (an update since it started): atf-web restart (without --web-only) applies it; its agents and shells end then';

/**
 * `webOnly`: a daemon of older code is kept (its agents go on), and said; `control(what,
 * {webOnly})`: POST /api/stop | /api/restart (atf-web stop | restart) asked for it.
 */
export async function startWebServer({ port = 7420, host = '127.0.0.1', token = webToken(), supervise = true, pollMs = 1000, herdr = herdrSocket(), log = () => {}, webOnly = false, control = null } = {}) {
  let PAGE = null; // the page's version (pageSig), taken below before listening
  const socket = socketPath();
  ensureDaemon(socket);
  // a daemon of older code (started before a pull, or from another checkout): replaced, its
  // sessions ended (the agents resume when started again); only atf-web restarted: kept, said
  try {
    const dc = daemonCode(socket);
    if (dc?.stale && webOnly) log(`warning: ${STALE_DAEMON}`);
    else if (dc?.stale) {
      const r = call({ op: 'shutdown' }, socket);
      for (const t0 = Date.now(); daemonUp(socket) && Date.now() - t0 < 5000; ) await new Promise((res) => setTimeout(res, 100));
      ensureDaemon(socket);
      log(`the session daemon ran older code${dc.pid ? ` (pid ${dc.pid})` : ''}: started again${r.ended ? `, its ${r.ended} session${r.ended === 1 ? '' : 's'} ended` : ''}`);
    }
  } catch (e) {
    log(`session daemon: ${e.message}`);
  }
  // live kinds from plugins (docs/live-plugins.md); their refresh (e.g. a CI API) runs in
  // the background for what is looked at
  enableAutoRefresh();
  await loadLiveKinds().catch((e) => log(`live plugins: ${e.message}`));
  let invitesCache = null; // GET /api/invites: {at, ok, message, list}, asked of the server once a minute
  let peopleCache = null; // GET /api/people: {at, list}, asked of the server every five minutes
  // ---------- sessions: one connection, a current list ----------
  let sessions = [];
  // the supervisor's backend looks at that list (a second old at most): no process started
  // and waited for per question, which held up every request while it ran
  const backend = sessionsBackend({ socket, list: () => sessions });
  let daemon = null;
  const refreshSessions = async () => {
    try {
      if (!daemon) {
        daemon = connect((m) => {
          if (m.ev === 'sessions') sessions = m.list;
          // an editor's session (Files' Edit) is gone with the editor: nothing left to show
          if (m.ev === 'exit' && sessions.find((x) => x.id === m.id)?.meta?.edit) daemon?.request({ op: 'remove', id: m.id }).catch(() => {});
          if (m.ev === 'closed') daemon = null;
        }, socket);
        // this connection is an atf-web's: the daemon stops with the last one (close below)
        // (a daemon of older code does not know it: kept with --web-only, nothing to tell it)
        await daemon.request({ op: 'hello', web: { port, pid: process.pid } }).catch(() => {});
      }
      sessions = (await daemon.request({ op: 'list' })).list;
    } catch (e) {
      daemon = null;
      try {
        ensureDaemon(socket); // it ended (atf-sessions stop): start a new one
      } catch {}
    }
  };
  await refreshSessions();

  // ---------- herdr: plans whose agents run in herdr panes (adapters/web/herdr.mjs) ----------
  const hw = herdr ? herdrWatch(herdr) : null;
  if (hw) log(`herdr: ${herdr}`);
  /** Who runs: ATF's sessions, and herdr's agents. */
  const liveness = () => (hw ? hw.liveness(sessionsLiveness(sessions, socket)) : sessionsLiveness(sessions, socket));

  // ---------- plans: folded once, then only what their log grew by (src/plancache.mjs) ----------
  const plans = newPlanCache(); // shared with the supervisor
  const planCache = new Map(); // key -> {sig, st, slim}: what the cockpit gets, per version
  const repoCache = new Map(); // root -> git common dir (worktrees of one repository group under it)
  const roots = () => {
    const seen = new Map();
    for (const r of [...knownRoots(), ...sessions.map((x) => x.meta?.root).filter(Boolean)]) {
      const k = real(r);
      if (!seen.has(k) && fs.existsSync(path.join(k, 'plans'))) seen.set(k, k);
    }
    return [...seen.values()];
  };
  const sigOf = (root, id) => {
    try {
      const s = fs.statSync(eventsPath(root, id));
      return `${s.size}:${s.mtimeMs}`;
    } catch {
      return 'none';
    }
  };
  function plan(root, id) {
    return entry(root, id).st;
  }
  function entry(root, id) {
    const key = `${root}#${id}`;
    const { sig, st } = plans.get(root, id);
    const hit = planCache.get(key);
    if (hit?.sig === sig && hit.st === st) return hit;
    st.root = root;
    const e = { sig, st, slim: null };
    planCache.set(key, e);
    return e;
  }
  /**
   * A plan as the cockpit gets it: per task what the panels show (state, owner, tree, steps,
   * dependencies, acceptance), its long parts (history, notes, artifacts, attempts, the
   * description beyond a line) left to /api/task when a task is opened; the plan's last
   * notes. A big plan is a few KB per task less on every refresh.
   */
  const LITE = ['id', 'title', 'status', 'rollup_status', 'owner', 'assignee', 'reviewer', 'agent', 'parent', 'depth', 'path', 'children', 'deps', 'waiting_on', 'waiting_via', 'blocked_on', 'blocked_for', 'ready', 'steps', 'percent', 'last_message', 'acceptance', 'priority', 'labels', 'changes_requested', 'created_at', 'started_at', 'updated_at', 'finished_at', 'owner_person', 'reviewer_person', 'blocked_person', 'workspace', 'holder', 'taken', 'team'];
  const RUN_KINDS = new Set(['maven', 'tests', 'pipeline', 'build', 'deploy', 'wait']);
  const PLAN_DROP = new Set(['tasks', 'actors', 'reviews', 'questions', 'human_input', 'meta', 'session', 'notes', 'permissions', 'usage']); // permissions: open ones come as attention; usage: the Plans workspace's (GET usage)
  function slimPlan(root, id) {
    const e = entry(root, id);
    if (!e.slim) {
      const tasks = {};
      for (const [tid, t] of Object.entries(e.st.tasks)) {
        const x = {};
        for (const k of LITE) if (t[k] !== undefined) x[k] = t[k];
        x.description = t.description && t.description.length > 300 ? t.description.slice(0, 300) + '…' : t.description;
        // where a task stands (a coordinator's checkpoint on its focus: the cockpit's card for it)
        if (t.checkpoint) x.checkpoint = { message: t.checkpoint.message.slice(0, 600), ts: t.checkpoint.ts, actor: t.checkpoint.actor };
        x.artifacts_total = t.artifacts.length;
        x.history_total = t.history.length;
        tasks[tid] = x;
      }
      const plan = {};
      for (const [k, v] of Object.entries(e.st)) if (!PLAN_DROP.has(k)) plan[k] = v;
      e.slim = { ...plan, notes: (e.st.notes || []).slice(-15), tasks };
      // this version's tasks as sent, to send a page that has it only what changed since
      const v = versionsOf(`${root}#${id}`);
      v.set(e.st.last_seq, Object.fromEntries(Object.entries(tasks).map(([tid, x]) => [tid, JSON.stringify(x)])));
      while (v.size > VERSIONS) v.delete(v.keys().next().value);
    }
    return e.slim;
  }
  // per plan, its last versions' tasks (seq -> {task id: JSON}); a page names the version it has
  const VERSIONS = 30;
  const versions = new Map();
  const versionsOf = (key) => (versions.has(key) || versions.set(key, new Map()), versions.get(key));
  /**
   * The plan for a page that has version `seq`: its tasks that differ from that version
   * (`delta`: seq, `removed`: ids gone); everything when that version is not kept.
   */
  function planSince(root, id, seq) {
    const st = slimPlan(root, id);
    const old = seq != null ? versionsOf(`${root}#${id}`).get(seq) : null;
    if (!old || seq === st.last_seq) return old ? { st: { ...st, tasks: {} }, delta: seq, removed: [] } : { st };
    const now = versionsOf(`${root}#${id}`).get(st.last_seq);
    const tasks = {};
    for (const [tid, j] of Object.entries(now)) if (old[tid] !== j) tasks[tid] = st.tasks[tid];
    return { st: { ...st, tasks }, delta: seq, removed: Object.keys(old).filter((tid) => !(tid in now)) };
  }
  /** One task in full, for its page: all its history and artifacts (runs: /api/live). */
  function fullTask(root, id, tid) {
    const t = plan(root, id).tasks[tid];
    if (!t) return null;
    return { ...t, history_total: t.history.length, artifacts: t.artifacts.filter((a) => !a.live && !a.cmd && !RUN_KINDS.has(a.kind)), artifacts_total: t.artifacts.length };
  }
  function repoOf(root) {
    if (!repoCache.has(root)) {
      let repo = null;
      try {
        repo = real(path.resolve(path.dirname(root), execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: path.dirname(root), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()));
        repo = path.basename(repo) === '.git' ? path.dirname(repo) : repo;
      } catch {}
      repoCache.set(root, repo);
    }
    return repoCache.get(root);
  }

  /**
   * A coordinator started for a new plan (no plan yet) is the coordinator of the plan it then
   * created there: the first one of its project with it as coordinator, created after it started.
   */
  const newPlanOf = (x) => {
    if (x.meta?.role !== 'new' || x.meta.plan || !x.meta.root) return null;
    const root = real(x.meta.root);
    let best = null;
    for (const id of listPlanIds(root)) {
      const st = plan(root, id);
      const at = Date.parse(st.created_at);
      if (st.coordinator === x.meta.actor && at >= (x.started ?? 0) - 5000 && (!best || at < best.at)) best = { id, at };
    }
    return best?.id ?? null;
  };
  const newFor = (x, root, st) => real(x.meta?.root ?? '') === root && newPlanOf(x) === st?.id;
  const agentsOf = (root, id) => [
    ...sessions
      .filter((x) => x.meta?.root && real(x.meta.root) === root && (x.meta.plan === id || (!x.meta.plan && x.meta.role === 'coordinator') || newFor(x, root, plan(root, id))))
      .map((x) => ({ ...sessionAgent(x), ...(x.meta.role === 'new' ? { role: 'coordinator' } : {}) })),
    ...(hw ? hw.agentsOf({ ...plan(root, id), root }) : []),
  ];

  /**
   * Per task in progress with an agent owner and no session of it here: `elsewhere` when
   * its writes came from herdr or another daemon; `orphan` when nothing happened on it for
   * ORPHAN_MS either (no command running, no update): work nobody does, which the cockpit
   * flags. An agent ATF did not start (a subagent of your own harness) is active, not lost.
   */
  function healthOf(lv, root, id, st) {
    const out = {};
    const runs = activeRuns(root, id);
    for (const tid of st.order) {
      const t = st.tasks[tid];
      if (t.status !== 'in_progress' || t.children.length || !t.owner || isPersonId(t.owner)) continue;
      if (liveAgent(lv, { ...st, root }, t.owner)) continue;
      const actor = st.actors[t.owner];
      if (actor && !lv.local(actor)) out[tid] = 'elsewhere';
      else if (!runs.some((r) => r.task === tid) && Date.now() - Date.parse(t.updated_at) > ORPHAN_MS) out[tid] = 'orphan';
    }
    return out;
  }

  /** One plan for the client: its state, attention, agents. Closed plans: no attention. */
  function planView(root, id, lv = liveness(), seq = null) {
    const st = plan(root, id);
    const key = `${root}#${id}`;
    const open = ['active', 'paused'].includes(st.status);
    const att = open ? attentionOf(lv, { root, id, st, key, person: currentPerson(root)?.email ?? null, coordName: st.shared ? coordinatorFor(st, root) : null }) : { mine: [], queued: [], todos: [], others: [], coord: { id: st.coordinator || null, live: null, away: false } };
    const runs = open ? activeRuns(root, id) : [];
    const lives = new Map();
    return {
      key,
      root,
      id,
      ...(open ? planSince(root, id, seq) : { st: slimPlan(root, id) }),
      open,
      attention: { mine: att.mine.map(said), queued: att.queued.map(strip), todos: att.todos.map(said), others: att.others.map((it) => ({ ...strip(it), nkey: `o|${keyOf(it)}${it.whose ? `|${it.whose}` : ''}` })) },
      live: open ? liveBadges(root, id, st, runs, lives) : {},
      glance: open ? liveGlances(root, id, st, runs, lives) : {},
      health: open ? healthOf(lv, root, id, st) : {},
      coordinator: { id: att.coord.id, live: att.coord.live, away: att.coord.away },
      agents: agentsOf(root, id),
      // its coordinators, with the task each is set to (its focus) and whose each is
      coordinators: Object.values(st.actors ?? {}).filter((a) => a.role === 'coordinator').map((a) => ({ id: a.id, focus: a.focus ?? null, person: a.person ?? null })),
      team: teamOf(root, id, st),
    };
  }

  /**
   * The people side of a plan (docs/team-plans.md): you, how to name the others (when it has
   * any), whether and how it is shared, its task directories.
   */
  function teamOf(root, id, st) {
    const me = currentPerson(root);
    const emails = new Set();
    for (const a of Object.values(st.actors ?? {})) if (a.person) emails.add(a.person);
    for (const t of Object.values(st.tasks ?? {})) for (const k of ['owner_person', 'reviewer_person', 'blocked_person', 'holder']) if (t[k]) emails.add(t[k]);
    for (const c of Object.values(st.conflicts ?? {})) for (const p of c.persons ?? []) emails.add(p);
    if (me?.email) emails.add(me.email);
    const names = personNames(emails, me, st.names ?? {});
    const cfg = isShared(root, id) ? remoteConfig(root, id) : null;
    let shared = null;
    if (cfg) {
      const s = syncState(root, id);
      shared = { kind: cfg.kind, where: cfg.kind === 'dir' ? cfg.path : cfg.host, by: st.shared?.person ?? null, at: st.shared?.ts ?? null, synced: s.synced ?? 0, syncedAt: s.at ?? null, error: s.error ?? null, since: s.since ?? null, pending: pendingOf(root, id).length, running: !!syncRunning(), off: !teamEnabled() };
    }
    const ws = workspacesOf(st, root);
    // whose each actor is (an agent's, a coordinator's: the person it wrote as): whose work a task is
    const persons = Object.fromEntries(Object.values(st.actors ?? {}).filter((x) => x.person).map((x) => [x.id, x.person]));
    // where its tasks worked (docs/team-plans.md, Repositories), whether each is on this devpod
    const repositories = repositoriesOf(st, root).map(({ key, ...r }) => r);
    // who left it (src/leave.mjs): still named in its log, not offered as someone to give to
    // who was invited (src/invite.mjs): [{email, by, ts, note, joined}]
    const invites = shared ? Object.entries(st.invites ?? {}).map(([email, x]) => ({ email, ...x })) : [];
    return { me: me?.email ?? null, names, show: showPersons(st, me), shared, workspaces: ws.list, sameRepo: ws.shared, persons, repositories, left: Object.keys(st.left ?? {}), invites };
  }

  /** `only`: the keys of the plans to send (the others the page has: {key, same: true}). */
  function overview(only = null) {
    const lv = liveness();
    const projects = roots().map((root) => {
      const plans = listPlanIds(root).map((id) => {
        const key = `${root}#${id}`;
        // put away on this devpod (src/away.mjs): listed as such, off what needs you
        const away = awayOf(root, id);
        if (away) {
          const st = plan(root, id);
          return { key, root, id, open: false, away, summary: { title: st.title, status: st.status, progress: st.progress, total: st.total, updated_at: st.updated_at } };
        }
        // a private plan's backup (src/backup.mjs): when, what is only here; null: shared, or off
        const backup = backupOn() ? planBackupState(root, id) : null;
        if (only && !only.has(key)) {
          const st = plan(root, id);
          if (['active', 'paused'].includes(st.status)) return { key, root, id, open: true, same: true, ...(backup ? { backup } : {}) };
        }
        const v = planView(root, id, lv, only?.get(key) ?? null);
        if (v.open) return backup ? { ...v, backup } : v;
        // a closed plan: enough to list it
        const { st } = v;
        return { key: v.key, root, id, open: false, summary: { title: st.title, status: st.status, progress: st.progress, total: st.total, updated_at: st.updated_at } };
      });
      // shared plans put away: only their stub here (no log)
      for (const a of awayPlans(root)) if (!plans.some((x) => x.id === a.id)) plans.push({ key: `${root}#${a.id}`, root, id: a.id, open: false, away: a, summary: { title: a.title, status: null, progress: 0, total: 0, updated_at: a.at } });
      return { root, dir: path.dirname(root), name: path.basename(path.dirname(root)), repo: repoOf(root), plans };
    });
    // coordinators started for a new plan that has not been created yet: their terminals
    const drafts = sessions
      .filter((x) => !x.exited && x.meta?.role === 'new' && !x.meta.plan && x.meta.root)
      .filter((x) => !newPlanOf(x))
      .map((x) => ({ ...sessionAgent(x), dir: path.dirname(x.meta.root), root: real(x.meta.root) }));
    // who you are here (git's user.email / user.name, else [person] in your ATF config)
    const you = currentPerson(os.homedir());
    return { human: HUMAN, now: Date.now(), home: os.homedir(), team: teamEnabled(), person: you ? { email: you.email, name: you.name ?? null, shown: you.shown ?? null, source: you.source } : null, projects, shells: shellsOf(), drafts, sessions: sessions.length };
  }

  // ---------- shells: the user's own terminals on this machine, in the daemon too ----------
  // (role 'shell' in their meta: not an agent, never found as one, left alone by the supervisor)
  const isShell = (x) => x.meta?.role === 'shell';
  /**
   * A shell's state: a command running (its terminal's foreground process is not the shell:
   * `working`, with the command's name) or the shell at its prompt (`idle`); `since` when
   * that last changed. Its output says nothing here: typing echoes, prompts redraw.
   */
  const shellsOf = () =>
    sessions.filter(isShell).map((x) => {
      const f = shellFg.get(x.id);
      return { id: x.id, name: x.meta.name, cwd: x.cwd, pk: x.meta.pk ?? null, project: x.meta.project ?? null, started: x.started, exited: !!x.exited, code: x.code ?? null, status: x.exited ? 'exited' : f?.fg ? 'working' : 'idle', fg: x.exited ? null : f?.fg ?? null, since: x.exited ? x.lastOutput : f?.since ?? x.started };
    });
  // per shell: what runs in its foreground ({fg: command name | null, since}), every poll
  const shellFg = new Map();
  const ps = (args) => new Promise((resolve) => execFile('ps', args, { timeout: 2000 }, (err, out) => resolve(err ? '' : out)));
  async function pollShells() {
    const live = sessions.filter((x) => isShell(x) && !x.exited && x.pid);
    for (const id of shellFg.keys()) if (!live.some((x) => x.id === id)) shellFg.delete(id);
    if (!live.length) return;
    const tp = new Map();
    for (const l of (await ps(['-o', 'pid=,tpgid=', '-p', live.map((x) => x.pid).join(',')])).split('\n')) {
      const [pid, tpgid] = l.trim().split(/\s+/).map(Number);
      if (pid) tp.set(pid, tpgid);
    }
    const fgPids = [...new Set(live.map((x) => tp.get(x.pid)).filter((g) => g > 0 && !live.some((x) => x.pid === g)))];
    const names = new Map();
    if (fgPids.length)
      for (const l of (await ps(['-o', 'pid=,comm=', '-p', fgPids.join(',')])).split('\n')) {
        const m = l.trim().match(/^(\d+)\s+(.*)$/);
        if (m) names.set(Number(m[1]), path.basename(m[2]).replace(/^-/, ''));
      }
    for (const x of live) {
      const g = tp.get(x.pid);
      const fg = g > 0 && g !== x.pid ? names.get(g) ?? 'a command' : null;
      const prev = shellFg.get(x.id);
      if (!prev || prev.fg !== fg) shellFg.set(x.id, { fg, since: Date.now() });
    }
  }
  /** A new shell: the user's login shell, in a plan's project folder (or home). */
  async function newShell({ root, plan, cols, rows, dir, edit }) {
    const r = root ? known(root, plan) : null;
    let cwd = r ? path.dirname(r) : os.homedir();
    // a folder of the project (Files: a shell in a file's folder): inside the project only
    if (r && typeof dir === 'string' && dir) {
      const d = path.resolve(cwd, dir);
      if (d !== cwd && !d.startsWith(cwd + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
      if (!fs.statSync(d, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error(`no folder ${dir}`), { status: 404 });
      cwd = d;
    }
    // no project: an absolute folder (Files browsing a folder outside projects)
    if (!r && typeof dir === 'string' && path.isAbsolute(dir)) {
      if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error(`no folder ${dir}`), { status: 404 });
      cwd = dir;
    }
    // edit: {file, line}: the shell runs your editor ($VISUAL, $EDITOR, else vi) on that file of
    // the project, at that line; it ends with the editor
    let argv = [process.env.SHELL || '/bin/sh', '-l'];
    const extra = {};
    if (edit) {
      // a file of the project; without one, an absolute path (a folder outside projects)
      if (!r && !path.isAbsolute(String(edit.file || ''))) throw Object.assign(new Error('a file to edit: of a project, or an absolute path'), { status: 400 });
      const base = r ? path.dirname(r) : '/';
      const f = path.resolve(base, String(edit.file || ''));
      if (r && !f.startsWith(base + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
      if (!fs.statSync(f, { throwIfNoEntry: false })?.isFile()) throw Object.assign(new Error(`no file ${edit.file}`), { status: 404 });
      cwd = path.dirname(f);
      Object.assign(extra, { ATF_EDIT_FILE: f, ATF_EDIT_LINE: String(Math.max(1, Number(edit.line) || 1)) });
      argv = [argv[0], '-lc', 'exec ${VISUAL:-${EDITOR:-vi}} +"$ATF_EDIT_LINE" "$ATF_EDIT_FILE"'];
    }
    const n = sessions.filter(isShell).length + 1;
    const id = `sh-${crypto.randomBytes(3).toString('hex')}`;
    const name = edit ? `edit ${path.basename(extra.ATF_EDIT_FILE)}` : `shell ${n}`;
    const env = childEnv(extra);
    for (const k of Object.keys(env)) if (/^ATF_(PLAN|ACTOR|ROLE|DIR)$/.test(k)) delete env[k]; // not an agent of a plan
    await daemon.request({ op: 'create', id, name, argv, cwd, env, cols: cols || 120, rows: rows || 32, meta: { role: 'shell', name, actor: `shell:${id}`, ...(edit ? { edit: true } : {}), pk: r && plan ? `${r}#${plan}` : null, project: r ? path.basename(cwd) : null } });
    await refreshSessions();
    return { ok: true, id, name, cwd };
  }

  const known = (root, id) => {
    const r = root && real(root);
    if (!r || !roots().includes(r)) throw Object.assign(new Error(`unknown project ${root}`), { status: 404 });
    if (id && !listPlanIds(r).includes(id)) throw Object.assign(new Error(`unknown plan ${id}`), { status: 404 });
    return r;
  };

  // ---------- changes (git): per plan, again when it changed or after a while ----------
  const changesCache = new Map(); // key -> {seq, at, promise}
  /** A plan's changes; `only`: one task's level (its diff: the plan's and other parents' not combined). */
  function changesOf(root, id, only = null) {
    const key = `${root}#${id}#${only ?? ''}`;
    const st = plan(root, id);
    const hit = changesCache.get(key);
    // the working tree changes without events (an agent edits): at most 10 s old
    if (hit && hit.seq === st.last_seq && Date.now() - hit.at < 10_000) return hit.promise;
    const promise = planChanges(path.dirname(root), st, { mode: changeMode(readConfig(root)), only });
    changesCache.set(key, { seq: st.last_seq, at: Date.now(), promise });
    promise.catch(() => changesCache.delete(key));
    return promise;
  }

  /** A file inside the project, for the file viewer: never outside it (symlinks resolved). */
  function readProjectFile(root, rel) {
    if (!rel) throw Object.assign(new Error('which file?'), { status: 400 });
    const dir = real(path.dirname(root));
    let file;
    try {
      file = fs.realpathSync(path.resolve(dir, rel));
    } catch {
      throw Object.assign(new Error(`no file ${rel}`), { status: 404 });
    }
    if (file !== dir && !file.startsWith(dir + path.sep)) throw Object.assign(new Error('outside the project'), { status: 403 });
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw Object.assign(new Error(`${rel} is not a file`), { status: 400 });
    const out = { path: path.relative(dir, file), size: stat.size, mtime: stat.mtimeMs, truncated: stat.size > MAX_FILE };
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(stat.size, MAX_FILE));
      fs.readSync(fd, buf, 0, buf.length, 0);
      if (buf.subarray(0, 8192).includes(0)) return { ...out, binary: true, text: null };
      return { ...out, binary: false, text: buf.toString('utf8') };
    } finally {
      fs.closeSync(fd);
    }
  }

  // ---------- change detection, server-sent events ----------
  const streams = new Set();
  let lastSigs = new Map();
  let lastSessions = '';
  const liveSig = (root, id) => {
    const d = liveDir(root, id);
    const parts = [];
    // what running commands write (a build's progress changes the task's badge)
    for (const r of activeRuns(root, id)) {
      try {
        parts.push(`${r.out}:${fs.statSync(r.out).size}`);
      } catch {}
    }
    for (const sub of ['', 'status']) {
      try {
        for (const f of fs.readdirSync(path.join(d, sub))) if (f.endsWith('.json')) parts.push(`${sub}/${f}:${fs.statSync(path.join(d, sub, f)).mtimeMs}`);
      } catch {}
    }
    return parts.join(',');
  };
  async function poll() {
    await refreshSessions();
    const changed = [];
    const sigs = new Map();
    for (const root of roots())
      for (const id of listPlanIds(root)) {
        const key = `${root}#${id}`;
        const sig = `${sigOf(root, id)}|${liveSig(root, id)}`;
        sigs.set(key, sig);
        if (lastSigs.get(key) !== sig) changed.push(key);
      }
    // sessions: which exist, and what their agents do
    await pollShells();
    // (a shell: whether a command runs, not its output)
    const sSig = sessions.map((x) => `${x.id}:${x.exited}:${isShell(x) ? shellFg.get(x.id)?.fg ?? '' : sessionAgent(x).status}`).join(',') + (hw ? `|${hw.sig}` : '');
    const sChanged = sSig !== lastSessions;
    lastSessions = sSig;
    const first = !lastSigs.size;
    lastSigs = sigs;
    if (!first && (changed.length || sChanged)) for (const s of streams) s.write(`data: ${JSON.stringify({ plans: changed, sessions: sChanged })}\n\n`);
  }
  let polling = false;
  const pollTimer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      await poll();
    } catch (e) {
      log(`poll: ${e.message}`);
    } finally {
      polling = false;
    }
  }, pollMs);
  const keepAlive = setInterval(() => streams.forEach((s) => s.write(': keep-alive\n\n')), 25_000);

  // shared plans are kept in sync by the session daemon (src/syncd.mjs): one place, stopped with it
  const stopSupervisor = supervise ? startSupervisor(backend, { load: (root, id) => plans.get(real(root), id).st, onActions: (a) => a.forEach((x) => log(`supervisor: ${x}`)), onError: (e) => log(`supervisor: ${e.message}`) }) : () => {};

  // ---------- HTTP ----------
  // only requests addressed to this machine (localhost, 127.0.0.1, ::1) when atf-web listens on
  // loopback: a web page in your browser cannot reach it through a name of its own that
  // resolves to 127.0.0.1 (DNS rebinding); an SSH tunnel's localhost:<port> is fine
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  const hostOk = (req) => {
    if (!loopback) return true;
    const h = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    return ['localhost', '127.0.0.1', '::1'].includes(h) || h.endsWith('.localhost');
  };
  // the cookie is named after the port: browsers keep cookies per host, not per port, and two
  // atf-webs on one machine (scripts/devpods.mjs) must not log each other out
  const COOKIE = `atf_token_${port}`;
  const cookieOk = (req) => (req.headers.cookie || '').split(/;\s*/).some((c) => c === `${COOKIE}=${token}` || c === `atf_token=${token}`);
  const sameOrigin = (req) => {
    const o = req.headers.origin;
    if (!o) return true;
    try {
      return new URL(o).host === req.headers.host;
    } catch {
      return false;
    }
  };
  const json = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req, max = 1 << 20) =>
    new Promise((resolve, reject) => {
      let b = '';
      req.on('data', (d) => {
        b += d;
        if (b.length > max) reject(Object.assign(new Error('too large'), { status: 413 })), req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(b ? JSON.parse(b) : {});
        } catch {
          reject(Object.assign(new Error('not JSON'), { status: 400 }));
        }
      });
    });

  /** Start / resume / replace a coordinator: in a child process (a handoff can take minutes). */
  const coordinate = (root, id, { fresh, kind, model, thinking, focus }) =>
    new Promise((resolve) => {
      const opt = (flag, v) => (v ? [flag, String(v)] : []);
      // (focus: a coordinator of that task, its implementation plan)
      const args = [SESSIONS_CLI, 'coordinate', '--plan', id, ...(fresh ? ['--fresh'] : []), ...opt('--kind', kind), ...opt('--model', model), ...opt('--thinking', thinking), ...(typeof focus === 'string' && /^[\w.-]{1,40}$/.test(focus) ? ['--focus', focus] : [])];
      const env = childEnv({ ATF_DIR: root, ATF_SESSIOND_SOCKET: socket });
      for (const k of ['ATF_PLAN', 'ATF_ACTOR', 'ATF_ROLE', 'ATF_BACKEND']) delete env[k];
      execFile(process.execPath, args, { cwd: path.dirname(root), env, timeout: 300_000 }, (err, stdout, stderr) => {
        resolve(err ? { ok: false, message: String(stderr || err.message).trim().replace(/^atf-sessions: /, '') } : { ok: true, message: stdout.trim() });
      });
    });

  // ---------- workspaces (docs/workspaces-design.md) ----------
  // only these two places: never fetched or discovered elsewhere
  const WS_PLACES = () => [
    { dir: path.join(HERE, 'workspaces'), source: 'built in' },
    { dir: path.join(userConfigDir(), 'workspaces'), source: '~/.config/atf/workspaces' },
  ];
  /** The workspaces there are: {workspaces: [{name, title, icon, version, source, client}], errors}. */
  function workspaces({ all = false } = {}) {
    const out = new Map();
    const decls = new Map(); // name -> its settings (switched off too: they stay editable)
    let off = [];
    try {
      off = readScope('user').data?.web?.workspaces_off || [];
    } catch {}
    const errors = [];
    for (const place of WS_PLACES()) {
      let names = [];
      try {
        // folders, or links to one (a workspace developed elsewhere)
        names = fs.readdirSync(place.dir).filter((n) => fs.statSync(path.join(place.dir, n), { throwIfNoEntry: false })?.isDirectory());
      } catch {
        continue;
      }
      for (const name of names) {
        const dir = path.join(place.dir, name);
        try {
          if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new Error('its folder name: lowercase letters, digits, -');
          const m = JSON.parse(fs.readFileSync(path.join(dir, 'workspace.json'), 'utf8'));
          if (m.api !== 1) throw new Error(`api ${m.api}: this atf-web speaks api 1`);
          if (!fs.existsSync(path.join(dir, 'client.mjs'))) throw new Error('no client.mjs');
          const settings = workspaceSettings(name, String(m.title || name).slice(0, 40), m.settings);
          decls.set(name, settings);
          if (!all && off.includes(name)) continue;
          out.set(name, { name, dir, order: Number.isFinite(m.order) ? m.order : 100, off: off.includes(name), search: !!m.search, terminals: !!m.terminals, opens: Array.isArray(m.opens) ? m.opens.filter((k) => ['file', 'folder', 'plan'].includes(k)) : [], settings: settings.map(({ ws, group, path: _p, ...d }) => ({ key: _p[3], ...d })), server: fs.existsSync(path.join(dir, 'server.mjs')) ? path.join(dir, 'server.mjs') : null, title: String(m.title || name).slice(0, 40), icon: String(m.icon || '▣').slice(0, 4), version: String(m.version || ''), source: place.source, client: `/ws/${name}/client.mjs` });
        } catch (e) {
          errors.push({ name, error: e.message });
        }
      }
    }
    // their tabs: by `order` (lower first, 100 if none), then as found (built in first, by folder name)
    const found = [...out.values()];
    found.sort((a, b) => a.order - b.order || found.indexOf(a) - found.indexOf(b));
    return { decls, workspaces: found.map(({ dir, server, order, ...w }) => w), errors, dirs: new Map([...out].map(([n, w]) => [n, w.dir])), servers: new Map([...out].filter(([, w]) => w.server).map(([n, w]) => [n, w.server])) };
  }
  /**
   * A workspace's routes (its server.mjs: export default function routes(atf) -> {'GET tree':
   * async (query, body) => data}), loaded once. `atf` gives what the server knows: the known
   * projects, a project's folder (checked), its plans.
   */
  const wsRoutes = new Map();
  const wsApps = new Map(); // a workspace's app (its server.mjs's export `app`): {request, upgrade}
  const serverApi = {
    version: 1,
    projects: () => roots().map((r) => ({ root: r, dir: path.dirname(r), name: path.basename(path.dirname(r)) })),
    project: (root) => {
      const r = known(root);
      return { root: r, dir: path.dirname(r) };
    },
    plans: (root) => listPlanIds(known(root)).map((id) => plan(known(root), id)),
    // a plan's people (docs/team-plans.md), as the cockpit has them: {me, names, persons, shared (its sync), …}
    team: (root, id) => teamOf(known(root), id, plan(known(root), id)),
    log: (m) => log(m),
    // a reverse proxy to a server on this machine, for `app` (./proxy.mjs)
    proxy: (o) => proxyTo(o),
    // the atf CLI in a known project, as the human (what they could type): its --json answer;
    // a failure throws with atf's message. E.g. cli(root, ['add', 'Fix it'], {plan})
    cli: async (root, args, { plan = null } = {}) => {
      const r0 = known(root);
      if (!Array.isArray(args) || !args.every((x) => typeof x === 'string')) throw Object.assign(new Error('cli: args must be strings'), { status: 400 });
      const r = await atfCli(args, { cwd: path.dirname(r0), env: { ATF_DIR: r0, ...(plan ? { ATF_PLAN: String(plan) } : {}), ATF_ACTOR: HUMAN, ATF_ROLE: 'human' } });
      if (r?.error) throw Object.assign(new Error(r.error), { status: 400 });
      return r;
    },
  };
  /**
   * A workspace's own sessions (docs/workspaces.md, `atf.sessions` on the server): a
   * program it runs in a project's folder (an agent it asks, a watcher), in the daemon like
   * a shell: listed under Shells in the terminal panel, left alone by the supervisor. It
   * types only into the sessions it started.
   */
  const wsSessions = (ws) => {
    const own = (id) => {
      const x = sessions.find((y) => y.id === id);
      return x && x.meta?.ws === ws ? x : null;
    };
    const view = (x) => ({ id: x.id, name: x.meta.name, cwd: x.cwd, started: x.started, exited: !!x.exited, code: x.code ?? null });
    return {
      /**
       * start({root, name, argv, dir?, env?}) → {id, name}: argv run in the project's folder (or
       * `dir` inside it); `root` null: of no project, in the home folder (Kubernetes' logs and shells).
       */
      async start({ root, name, argv, dir = '', env = {}, cols = 120, rows = 32 } = {}) {
        const r = root == null || root === '' ? null : known(root);
        const base = r ? path.dirname(r) : os.homedir();
        if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string')) throw Object.assign(new Error('argv: the program and its arguments, as strings'), { status: 400 });
        const cwd = path.resolve(base, String(dir || ''));
        if (cwd !== base && !cwd.startsWith(base + path.sep)) throw Object.assign(new Error(r ? 'outside the project' : 'outside the home folder'), { status: 403 });
        if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error(`no folder ${dir}`), { status: 404 });
        const label = String(name || argv[0]).slice(0, 60);
        const id = `ws-${crypto.randomBytes(3).toString('hex')}`;
        const extra = Object.fromEntries(Object.entries(env || {}).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string'));
        const e = childEnv(extra);
        for (const k of Object.keys(e)) if (/^ATF_(PLAN|ACTOR|ROLE|DIR)$/.test(k)) delete e[k]; // not an agent of a plan
        await daemon.request({ op: 'create', id, name: label, argv, cwd, env: e, cols, rows, meta: { role: 'shell', name: label, actor: `ws:${ws}:${id}`, ws, pk: null, project: r ? path.basename(base) : null } });
        await refreshSessions();
        poll().catch(() => {});
        return { id, name: label };
      },
      /** input(id, text, {paste = true, submit = true}): typed into it, pasted (bracketed) and submitted (⏎), as a person would. */
      async input(id, text, { paste = true, submit = true } = {}) {
        const x = own(id);
        if (!x) throw Object.assign(new Error(`no session ${id} of this workspace`), { status: 404 });
        if (x.exited) throw Object.assign(new Error(`${x.meta.name} has ended`), { status: 409 });
        await daemon.request({ op: 'input', id, data: paste ? `\x1b[200~${text}\x1b[201~` : String(text) });
        if (submit) {
          await new Promise((r) => setTimeout(r, 200)); // a program reads the paste before the ⏎
          await daemon.request({ op: 'input', id, data: '\r' });
        }
        return { ok: true };
      },
      /** get(id) → {id, name, cwd, started, exited, code} of one of its sessions, or null. */
      get: (id) => {
        const x = own(id);
        return x ? view(x) : null;
      },
      /** list() → its sessions. */
      list: () => sessions.filter((x) => x.meta?.ws === ws).map(view),
      /** remove(id): ends it and takes it from the list. */
      async remove(id) {
        if (!own(id)) return { ok: false };
        await daemon.request({ op: 'remove', id });
        await refreshSessions();
        poll().catch(() => {});
        return { ok: true };
      },
    };
  };

  const wsLoading = new Map(); // name → the promise of its routes, while its server.mjs loads
  async function routesOf(name) {
    if (!workspaces().servers.has(name)) return null; // none, or switched off
    if (wsRoutes.has(name)) return wsRoutes.get(name);
    // loaded once, also when several requests come at once (an app's page loads many files)
    if (!wsLoading.has(name)) wsLoading.set(name, loadRoutes(name).finally(() => wsLoading.delete(name)));
    return wsLoading.get(name);
  }
  async function loadRoutes(name) {
    const file = workspaces().servers.get(name);
    let routes = null;
    if (file) {
      const mod = await import(new URL(`file://${file}`).href);
      const api = {
          ...serverApi,
          name,
          sessions: wsSessions(name),
          // who uses atf-web (one person per server today; a hosted atf-web: the signed-in one)
          user: () => HUMAN,
          // a folder of its own for what it keeps (made when first asked for)
          stateDir: () => {
            const d = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'atf', 'web', 'ws', name);
            fs.mkdirSync(d, { recursive: true });
            return d;
          },
          // its settings, secrets resolved (env:, file:); a project's for `scope: project` ones
          settings: (root) => {
            const d = workspaces({ all: true }).decls.get(name) || [];
            return d.length ? workspaceValues(d, root ? known(root) : null, { secrets: true }) : {};
          },
        };
      routes = (typeof mod.default === 'function' && (await mod.default(api))) || {};
      if (typeof mod.app === 'function') wsApps.set(name, (await mod.app(api)) || null);
    }
    wsRoutes.set(name, routes);
    return routes;
  }
  /** A workspace's app ({request, upgrade}), or null: none, or the workspace is off. */
  async function appOf(name) {
    if (!(await routesOf(name))) return null;
    return wsApps.get(name) || null;
  }
  /** /app/<name>/<rest> → [name, rest with the query], or null. */
  const appPath = (u) => {
    const m = /^\/app\/([a-z0-9-]+)(\/.*)?$/.exec(u.pathname);
    return m ? [m[1], (m[2] || '/') + u.search] : null;
  };

  // ---------- new plans (the New plan page) ----------
  const tilde = (p) => (p === '~' ? os.homedir() : String(p).startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
  const HOWS = ['shape', 'talk', 'create']; // how New plan starts one (newPlan)
  /** A folder in use: anything in it but an ATF setup without plans (what a failed try leaves). */
  const inUse = (dir) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return false;
    }
    if (names.some((n) => n !== '.atf')) return true;
    try {
      return fs.readdirSync(path.join(dir, '.atf', 'plans')).length > 0;
    } catch {
      return false;
    }
  };
  /** Where New plan makes a project per plan ([web] projects_dir; ~/atf/projects). */
  const projectsDir = () => path.resolve(tilde(readScope('user').data?.web?.projects_dir || '~/atf/projects'));
  /**
   * A new plan: the folder (a place's sub-folder, any folder, a known project's), made an
   * ATF project if it is none; then a coordinator to talk it through (it creates the plan)
   * or the plan created (and its coordinator started).
   */
  /** Where a plan goes (New plan, Join plan): {dir} or {message}. */
  function whereOf(w = {}) {
    w ??= {};
    const name = w.project ?? w.name;
    if (w.project != null || w.place) {
      // a new project: a folder of its own, in the projects folder (or one of your places)
      const p = w.place ? readScope('user').data?.web?.places?.[w.place] : { dir: projectsDir() };
      if (!p) return { message: `no place ${w.place}` };
      if (!/^[\w][\w.-]{0,80}$/.test(name || '')) return { message: 'a name for the project’s folder: letters, digits, . - _' };
      const dir = path.join(path.resolve(tilde(p.dir)), name);
      // a new one: never into a folder that is there already (that is "another plan in a project", or "somewhere else")
      if (inUse(dir)) return { message: `${dir} exists already: pick another name, or “Another plan in an existing project”` };
      return { dir };
    }
    if (w.root) return { dir: path.dirname(known(w.root)) };
    if (typeof w.dir === 'string' && /^(~|\/)/.test(w.dir.trim())) return { dir: path.resolve(tilde(w.dir.trim())) };
    return { message: 'where should it go? a place and a name, a project, or a folder' };
  }
  /** The CLI, for this server's own writes (share, join): its JSON, or {error}. */
  const atfCli = (args, { cwd, env = {} } = {}) =>
    new Promise((resolve) => {
      const e = childEnv(env);
      for (const k of ['ATF_PLAN', 'ATF_BACKEND', 'ATF_DIR']) if (!(k in env)) delete e[k];
      execFile(process.execPath, [ATF_CLI, ...args, '--json'], { cwd, env: e, timeout: 120_000 }, (err, out, errOut) => {
        if (err) return resolve({ error: String(errOut || err.message).trim().replace(/^atf: /, '') });
        try {
          resolve(JSON.parse(out));
        } catch {
          resolve({ error: String(out).trim() });
        }
      });
    });

  async function newPlan(b) {
    // a start this server does not know (a page newer than the server: restart atf-web) is refused, never guessed
    if (!HOWS.includes(b.how)) return { ok: false, message: `this atf-web does not know how to start a plan “${b.how}”: restart it (the page is newer than the server)` };
    const where = whereOf(b.where);
    if (where.message) return { ok: false, message: where.message };
    const { dir } = where;
    const kind = b.kind && AGENT_KINDS[b.kind] ? b.kind : null;
    const clean = (v) => (typeof v === 'string' && /^[\w.:/@+#-]{1,100}$/.test(v) ? v : null);
    const levels = kind ? AGENT_KINDS[kind].levels : null;
    if (b.thinking && levels && !levels.includes(b.thinking)) return { ok: false, message: `${kind} takes no thinking level ${b.thinking}` };
    // everything checked before anything is made: a refused form leaves no folder behind
    const title = String(b.title || '').trim();
    if (b.how !== 'talk' && !title) return { ok: false, message: 'a title for the plan' };
    const made0 = !fs.existsSync(dir); // made here: taken away again if the plan is not
    const undo = () => {
      if (made0) fs.rmSync(dir, { recursive: true, force: true });
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      return { ok: false, message: `cannot create ${dir}: ${e.code || e.message}` };
    }
    const root = fs.existsSync(path.join(dir, '.atf', 'plans')) ? real(path.join(dir, '.atf')) : real(initRoot(dir));
    if (b.how === 'talk') {
      const text = String(b.text || '').trim();
      const prompt = `${text ? `${text}\n\n` : ''}[ATF] This is a new plan, in ${dir}. Talk it through with me first; when we agree, create it (atf plan new: title, goal, documents) and coordinate it (the atf skill).`;
      try {
        const c = launchNewCoordinator({ backend, root, kind, model: clean(b.model), thinking: clean(b.thinking), prompt });
        log(`new plan: a coordinator in ${dir} (${c.kind})`);
        return { ok: true, root, dir, handle: c.pane, message: `a coordinator in ${dir}: talk it through in its terminal` };
      } catch (e) {
        undo();
        return { ok: false, message: e.message };
      }
    }
    // shape: what it is about is the plan's description; it starts with T1, shaping it
    const shape = b.how === 'shape';
    const about = String(b.text || '').trim();
    const desc = shape ? `${about ? `${about}\n\n` : ''}It starts with T1: shaping it with the coordinator (requirements, design, implementation plan).` : null;
    const args = [ATF_CLI, 'plan', 'new', title, '--json', ...(b.goal ? ['--goal', String(b.goal)] : []), ...(desc ? ['--desc', desc] : []), ...(Array.isArray(b.docs) ? b.docs.filter((d) => typeof d === 'string' && d.trim()).flatMap((d) => ['--doc', d.trim()]) : [])];
    if (kind) args.push('--harness', kind, ...(clean(b.model) ? ['--coordinator-model', clean(b.model)] : []), ...(clean(b.thinking) ? ['--coordinator-thinking', clean(b.thinking)] : []));
    const env = childEnv({ ATF_DIR: root, ATF_ACTOR: coordinatorName(), ATF_ROLE: 'coordinator' });
    for (const k of ['ATF_PLAN', 'ATF_BACKEND']) delete env[k];
    const made = await new Promise((resolve) => execFile(process.execPath, args, { cwd: dir, env, timeout: 30_000 }, (err, out, errOut) => resolve(err ? { error: String(errOut || err.message).trim() } : JSON.parse(out))));
    if (made.error) return undo(), { ok: false, message: made.error };
    const id = made.plan;
    if (shape) {
      // T1, assigned to the coordinator (it does it itself), reviewed by the human
      const coord = coordinatorName();
      const t = shapeTask(coord);
      const cli = (a) => new Promise((resolve) => execFile(process.execPath, [ATF_CLI, ...a], { cwd: dir, env: { ...env, ATF_PLAN: id }, timeout: 30_000 }, (err, _o, errOut) => resolve(err ? String(errOut || err.message).trim() : null)));
      const err = (await cli(['add', t.title, '--desc', t.desc, '--assign', coord, '--reviewer', 'human'])) || (await cli(['steps', 'T1', ...t.steps]));
      if (err) return { ok: false, message: `plan ${title} created, but not its first task: ${err}` };
    }
    let started = null;
    if (b.start || shape) started = await coordinate(root, id, { kind, model: clean(b.model), thinking: clean(b.thinking) });
    log(`new plan: ${id} in ${dir}`);
    return { ok: true, root, dir, plan: id, key: `${root}#${id}`, message: started && !started.ok ? `plan created; its coordinator did not start: ${started.message}` : shape ? `plan ${title} created: its coordinator starts shaping it (T1); its questions come under Needs you` : `plan ${title} created` };
  }

  // ---------- settings (src/settings.mjs) ----------
  const themeIds = () => {
    try {
      return fs.readdirSync(path.join(PUBLIC, 'themes')).filter((f) => f.endsWith('.css')).map((f) => f.slice(0, -4));
    } catch {
      return [];
    }
  };
  function settingsView(scope, root) {
    const r = readScope(scope, root);
    const themes = themeIds();
    const mine = wsDecls(scope);
    const data = structuredClone(r.data);
    for (const d of mine.filter((x) => x.type === 'secret')) {
      const o = data.web?.workspaces?.[d.ws];
      if (typeof o?.[d.path[3]] === 'string' && !/^(env|file):/.test(o[d.path[3]])) o[d.path[3]] = '••••••';
    }
    return {
      ...r,
      data,
      settings: [...SETTINGS.filter((s) => s.scope === scope).map((s) => ({ ...s, choices: s.choices === 'themes' ? themes : s.choices })), ...mine],
      harness: { at: harnessAt(scope), kinds: Object.entries(AGENT_KINDS).map(([kind, k]) => ({ kind, model: !!k.model, levels: k.thinking ? k.levels || [] : [], modes: (scope !== 'project' && k.modes) || [], allowAll: scope !== 'project' && !!k.allowAll })) },
    };
  }
  /** The settings workspaces declared, of a scope (user | project). */
  const wsDecls = (scope) => [...workspaces({ all: true }).decls.values()].flat().filter((d) => d.scope === scope);
  /** The default theme (yours: [web] theme), for the page as it is served. */
  const pageTheme = () => {
    const t = readScope('user').data?.web?.theme;
    if (!t) return 'macchiato';
    if (themeIds().includes(t)) return t;
    log(`settings: unknown theme "${t}" ([web] theme in ${readScope('user').file}): macchiato`);
    return 'macchiato';
  };

  /**
   * The page's requests, by the id each carries (X-ATF-Req): running or done, for 10 minutes.
   * A request with no answer after a while: the page asks (GET /api/req?id=) whether it arrived,
   * so a request lost on the way (a dropped connection) ends instead of waiting for ever, and a
   * slow one (an action taking minutes) is waited for.
   */
  const reqs = new Map();
  function track(req, res) {
    const id = String(req.headers['x-atf-req'] || '');
    if (!/^[\w-]{8,64}$/.test(id)) return;
    const now = Date.now();
    for (const [k, v] of reqs) if (now - v.at > 600_000) reqs.delete(k);
    reqs.set(id, { state: 'running', at: now });
    res.on('close', () => reqs.has(id) && (reqs.get(id).state = 'done'));
  }

  // the top bar's meters ([web] quota: on unless false; quota_view: bar or pie)
  const quota = quotaSource({ enabled: () => readScope('user').data?.web?.quota !== false, view: () => readScope('user').data?.web?.quota_view });
  // GitHub's list prices, for the credits Copilot did not count (src/copilot-prices.mjs): read
  // again once a day; looked at every hour, so a read that failed is tried again
  refreshPrices().catch(() => {});
  setInterval(() => refreshPrices().catch(() => {}), 3600e3).unref();
  async function api(req, res, url) {
    const q = Object.fromEntries(url.searchParams);
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'POST' && !/^application\/json\b/.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'JSON only' });
    if (route === 'GET /api/req') return json(res, 200, { state: reqs.get(q.id)?.state ?? 'unknown' });
    // the top bar's meters: your subscription's allowance used (quota.mjs)
    if (route === 'GET /api/quota') return json(res, 200, await quota({ force: q.force === '1' }));
    track(req, res);
    // a workspace's own routes
    const wsr = /^\/api\/ws\/([a-z0-9-]+)\/([\w/.-]+)$/.exec(url.pathname);
    if (wsr) {
      let routes;
      try {
        routes = await routesOf(wsr[1]);
      } catch (e) {
        log(`workspace ${wsr[1]}: its server.mjs failed: ${e.message}`);
        return json(res, 500, { error: `workspace ${wsr[1]}: ${e.message}` });
      }
      const fn = routes?.[`${req.method} ${wsr[2]}`];
      if (!fn) return json(res, 404, { error: `no ${req.method} ${wsr[2]} in workspace ${wsr[1]}` });
      // a workspace's request may carry files (an upload, base64 in JSON): up to 70 MB
      const body = req.method === 'POST' ? await readBody(req, 70 << 20) : null;
      const out = await fn(q, body);
      // a route may answer with a file: {$file: its path, name} (a download; inline: shown in
      // the page, e.g. an image, with its type)
      if (out && typeof out.$file === 'string') {
        const st = fs.statSync(out.$file, { throwIfNoEntry: false });
        if (!st?.isFile()) return json(res, 404, { error: 'no such file' });
        const name = String(out.name || path.basename(out.$file)).replace(/["\\\r\n]/g, '_');
        res.writeHead(200, { 'Content-Type': out.type || 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': `${out.inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': out.inline ? 'private, max-age=300' : 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return fs.createReadStream(out.$file).pipe(res);
      }
      return json(res, 200, out);
    }
    switch (route) {
      case 'GET /api/overview': {
        // only=<key>\t<the version the page has>, a line per plan
        const only = url.searchParams.get('only');
        const want = only == null ? null : new Map(only.split('\n').filter(Boolean).map((l) => { const [k, v] = l.split('\t'); return [k, v ? Number(v) : null]; }));
        return json(res, 200, overview(want));
      }
      case 'GET /api/task': {
        const root = known(url.searchParams.get('root'), url.searchParams.get('plan'));
        const t = fullTask(root, url.searchParams.get('plan'), url.searchParams.get('task'));
        return t ? json(res, 200, t) : json(res, 404, { error: 'no such task' });
      }
      case 'POST /api/stop':
      case 'POST /api/restart': {
        // atf-web stop | restart [--web-only]: answered first, then done (the process's own)
        const b = await readBody(req);
        if (!control) return json(res, 404, { error: 'not here: atf-web was not started as a command' });
        const what = route.endsWith('restart') ? 'restart' : 'stop';
        const dc = daemonCode(socket);
        json(res, 200, { ok: true, what, webOnly: !!b.webOnly, port: server.address()?.port, daemonStale: !!dc?.stale });
        setTimeout(() => control(what, { webOnly: !!b.webOnly }), 50);
        return;
      }
      case 'GET /api/team-check': {
        // Settings › Team › Check: atf team check, as it says (the saved settings)
        const r = await new Promise((resolve) =>
          execFile(process.execPath, [ATF_CLI, 'team', 'check', '--json'], { env: process.env, timeout: 90_000 }, (err, out, errOut) => {
            try {
              resolve(JSON.parse(out));
            } catch {
              resolve({ ok: false, steps: [{ ok: false, what: String(errOut || err?.message || 'no answer').trim().replace(/^atf: /, '') }] });
            }
          }),
        );
        return json(res, 200, r);
      }
      case 'GET /api/settings': {
        const root = q.scope === 'project' ? known(q.root) : null;
        return json(res, 200, settingsView(q.scope, root));
      }
      case 'POST /api/settings': {
        const b = await readBody(req);
        const root = b.scope === 'project' ? known(b.root) : null;
        const cur = readScope(b.scope, root);
        if (typeof b.text === 'string') {
          checkText(b.text);
          fs.mkdirSync(cur.dir, { recursive: true });
          fs.writeFileSync(cur.file + '.tmp', b.text.endsWith('\n') ? b.text : b.text + '\n');
          fs.renameSync(cur.file + '.tmp', cur.file);
        } else {
          if (!Array.isArray(b.changes) || !b.changes.length) return json(res, 400, { error: 'no changes' });
          if (cur.error) return json(res, 409, { error: `the file does not parse (${cur.error}): fix it in the File tab first` });
          const changes = b.changes.map((c) => ({ path: c.path, value: checkChange(b.scope, c, { themes: themeIds(), extra: wsDecls(b.scope) }) }));
          writeConfigFile(cur.dir, applyChanges(cur.data, changes), 'config', cur.exists ? '' : `# ${SCOPES[b.scope].label}: written by the cockpit's settings (atf config shows the files in use)\n\n`);
        }
        forgetPerson(); // your name, your email: from now on
        log(`settings: ${b.scope}${root ? ` (${path.dirname(root)})` : ''} changed`);
        return json(res, 200, settingsView(b.scope, root));
      }
      case 'GET /api/newplan': {
        const cfg = launcherConfig({ config: sessionsConfig }, null);
        const pd = projectsDir();
        const places = Object.entries(readScope('user').data?.web?.places || {}).map(([name, p]) => ({ name, dir: tilde(p.dir), shown: p.dir, about: p.about || '', exists: fs.existsSync(tilde(p.dir)) }));
        return json(res, 200, {
          hows: HOWS,
          projectsDir: { dir: pd, shown: readScope('user').data?.web?.projects_dir || '~/atf/projects', taken: fs.existsSync(pd) ? fs.readdirSync(pd).filter((n) => inUse(path.join(pd, n))) : [] },
          places,
          home: os.homedir(),
          projects: roots().map((r) => ({ root: r, dir: path.dirname(r), name: path.basename(path.dirname(r)) })),
          harness: { default: cfg.agent_kind || 'pi', kinds: Object.entries(AGENT_KINDS).map(([kind, k]) => ({ kind, model: !!k.model, levels: k.thinking ? k.levels || [] : [], config: cfg[kind]?.coordinator || {} })) },
        });
      }
      case 'GET /api/folders': {
        // a folder's sub-folders, for picking where a new plan goes (your own machine: any folder)
        const dir = path.resolve(tilde(q.path || os.homedir()));
        let names = [];
        try {
          names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !['.git', '.atf', 'node_modules'].includes(d.name)).map((d) => d.name);
        } catch (e) {
          return json(res, 404, { error: `cannot read ${dir}: ${e.code || e.message}` });
        }
        names.sort((a, b) => (a.startsWith('.') - b.startsWith('.')) || a.localeCompare(b));
        return json(res, 200, { path: dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir), dirs: names.slice(0, 500), atf: fs.existsSync(path.join(dir, '.atf', 'plans')) });
      }
      case 'POST /api/share': {
        // a private plan shared with the team ([team]: Postgres), as `atf plan share`
        const b = await readBody(req);
        const root = known(b.root, b.plan);
        const r = await atfCli(['plan', 'share', ...(typeof b.to === 'string' && b.to ? ['--to', b.to] : [])], { cwd: path.dirname(root), env: { ATF_DIR: root, ATF_PLAN: b.plan, ATF_ACTOR: HUMAN, ATF_ROLE: 'human' } });
        poll().catch(() => {});
        return json(res, r.error ? 400 : 200, r.error ? { ok: false, message: r.error } : { ok: true, ...r });
      }
      case 'GET /api/shared': {
        const remoteLabel = (r) => (r.kind === 'postgres' ? `the team's Postgres${r.where ? ` (${r.where})` : ''}` : r.kind === 'dir' ? `the shared folder${r.where ? ` ${r.where}` : ''}` : r.kind ?? 'the team');
        // the team's shared plans, and whether each is here already (Join plan)
        let remote, close;
        try {
          ({ remote, close } = await openRemote(await remoteFromArg(q.from || undefined)));
        } catch (e) {
          return json(res, 200, { ok: false, message: e.message, plans: [] });
        }
        try {
          const here = new Map();
          for (const root of roots()) for (const id of listPlanIds(root)) here.set(id, { dir: path.dirname(root), root: real(root) });
          const list = await remote.listPlans();
          // each with what it is (its log read once: goal, people, tasks, questions, documents)
          const plans = await Promise.all(
            list.slice(0, 100).map(async (p) => {
              let summary = null;
              try {
                summary = sharedSummary(await remote.pull(p.plan, 0));
              } catch {}
              return { ...p, by: p.by ? (summary?.people.find((x) => x.email === String(p.by).toLowerCase())?.name ?? personName(p.by)) : null, here: here.get(p.plan)?.dir ?? null, hereRoot: here.get(p.plan)?.root ?? null, summary };
            }),
          );
          return json(res, 200, { ok: true, source: remoteLabel(remote), plans });
        } catch (e) {
          return json(res, 200, { ok: false, message: e.message, plans: [] });
        } finally {
          close();
        }
      }
      case 'POST /api/join': {
        // a shared plan, here: the folder chosen as for New plan
        const b = await readBody(req);
        if (!/^[\w.-]{1,120}$/.test(String(b.plan || ''))) return json(res, 400, { ok: false, message: 'which plan?' });
        const where = whereOf(b.where);
        if (where.message) return json(res, 400, { ok: false, message: where.message });
        const r = await atfCli(['plan', 'join', b.plan, '--dir', where.dir, ...(typeof b.from === 'string' && b.from ? ['--from', b.from] : [])], { cwd: os.homedir() });
        if (r.error) return json(res, 400, { ok: false, message: r.error });
        await poll().catch(() => {});
        return json(res, 200, { ok: true, ...r, root: real(r.root) });
      }
      case 'GET /api/docvers': {
        // a shared plan's document: its versions (who, when), newest last
        const root = known(q.root, q.plan);
        const vers = plan(root, q.plan).docvers?.[q.path] ?? [];
        return json(res, 200, { path: q.path, versions: vers.map((v, i) => ({ n: i + 1, ...v })) });
      }
      case 'GET /api/docdiff': {
        // between two versions of a document (b: a version, a: the one before it by default)
        const root = known(q.root, q.plan);
        const vers = plan(root, q.plan).docvers?.[q.path] ?? [];
        const nb = Number(q.b) || vers.length;
        const vb = vers[nb - 1];
        if (!vb) return json(res, 404, { error: 'no such version' });
        const va = vers[(q.a ? Number(q.a) : nb - 1) - 1] ?? null;
        const cfg = remoteConfig(root, q.plan);
        const { remote, close } = cfg ? await openRemote(cfg).catch(() => ({ remote: null, close: () => {} })) : { remote: null, close: () => {} };
        try {
          const get = async (v) => (v?.sha ? await recordedBlob(root, q.plan, v.sha, remote).catch(() => null) : Buffer.alloc(0));
          const A = await get(va);
          const B = await get(vb);
          if (!A || !B) return json(res, 404, { error: 'its content is not here yet (not synced)' });
          if ([A, B].some((x) => x.subarray(0, 8192).includes(0))) return json(res, 200, { binary: true, text: '', a: va?.size ?? 0, b: vb.size ?? 0 });
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-docdiff-'));
          try {
            const fa = path.join(tmp, 'a');
            const fb = path.join(tmp, 'b');
            fs.writeFileSync(fa, A);
            fs.writeFileSync(fb, B);
            const r = spawnSync('git', ['diff', '--no-index', '--no-color', fa, fb], { encoding: 'utf8' });
            const text = String(r.stdout || '').split(`a${fa}`).join(`a/${q.path}`).split(`b${fb}`).join(`b/${q.path}`).split(fa).join(q.path).split(fb).join(q.path);
            return json(res, 200, { text });
          } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
          }
        } finally {
          close();
        }
      }
      case 'POST /api/plans': {
        const b = await readBody(req);
        const r = await newPlan(b);
        poll().catch(() => {});
        return json(res, r.ok ? 200 : 400, r);
      }
      case 'GET /api/ws-settings': {
        // a workspace's settings for its page: secrets only as set / not set
        const d = workspaces({ all: true }).decls.get(q.name);
        if (!d) return json(res, 404, { error: `no workspace ${q.name}` });
        return json(res, 200, { settings: d.length ? workspaceValues(d, q.root ? known(q.root) : null) : {} });
      }
      case 'GET /api/workspaces': {
        const { workspaces: list, errors } = workspaces({ all: url.searchParams.get('all') === '1' });
        return json(res, 200, { workspaces: list, errors });
      }
      case 'GET /api/search': {
        // closed plans in brief, cached with their log (they rarely change)
        const out = [];
        for (const root of roots())
          for (const id of listPlanIds(root)) {
            const e = entry(root, id);
            if (['active', 'paused'].includes(e.st.status)) continue;
            e.search ??= { key: `${root}#${id}`, title: e.st.title, status: e.st.status, docs: e.st.documents ?? e.st.docs ?? [], tasks: e.st.order.map((tid) => ({ id: tid, title: e.st.tasks[tid].title, status: e.st.tasks[tid].status })) };
            out.push(e.search);
          }
        return json(res, 200, { plans: out });
      }
      case 'GET /api/plan':
        return json(res, 200, planView(known(q.root, q.plan), q.plan));
      case 'GET /api/brief': {
        const st = plan(known(q.root, q.plan), q.plan);
        const b = brief(st, q.task || null);
        return b ? json(res, 200, b) : json(res, 404, { error: `unknown task ${q.task}` });
      }
      case 'GET /api/log': {
        // the plan's events, newest last (the Log view): the last `n` (default 400)
        const root = known(q.root, q.plan);
        const evs = readEvents(root, q.plan);
        const n = Math.min(Number(q.n) || 400, 5000);
        return json(res, 200, { total: evs.length, events: evs.slice(-n) });
      }
      case 'GET /api/live': {
        const root = known(q.root, q.plan);
        const { live, runs } = liveRunsOf(root, q.plan, plan(root, q.plan), q.task);
        return json(res, 200, { runs: runs.map(runOut), earlier: live.earlier.map(runOut), earlierText: earlierText(live) });
      }
      case 'GET /api/live/run': {
        // only runs ATF recorded for the task: the view reads their files, nothing else
        const root = known(q.root, q.plan);
        const st = plan(root, q.plan);
        const { live, runs } = liveRunsOf(root, q.plan, st, q.task);
        const x = [...runs, ...live.earlier].find((y) => (y.out || y.ref) === q.ref);
        if (!x) return json(res, 404, { error: 'no such run on this task (it may have ended: reload the list)' });
        const out = { run: runOut(x) };
        if (q.item != null) out.item = liveItem(x, x.summary, q.item, { width: 140 }) || [[['(no details for this item)', 'dim']]];
        else if (q.raw != null || !hasView(x.kind)) {
          const file = x.out || x.ref;
          const text = readTail(file, 512 << 10);
          out.raw = text == null ? null : text.replace(ANSI, '').replace(/\r(?!\n)/g, '\n');
        } else out.lines = liveView(x, x.summary, { width: 140, full: true, active: !!x.active }).map((l) => ({ segs: [...l], section: l.section ?? null, folded: !!l.folded, item: l.item ?? null }));
        return json(res, 200, out);
      }
      case 'GET /api/changes': {
        const root = known(q.root, q.plan);
        const c = await changesOf(root, q.plan);
        const sets = (list) => list.map((x) => ({ repo: x.repo, rel: x.rel, branch: x.branch ?? null, live: !!x.live && !x.target, elsewhere: !!x.elsewhere, files: x.files.map((f) => ({ ...f, project: projectPath(x, f) })) }));
        const per = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { sets: sets(v), totals: totals(v) }]));
        return json(res, 200, { mode: c.mode, tasks: per(c.tasks), groups: per(c.groups), plan: { sets: sets(c.plan), totals: totals(c.plan) } });
      }
      case 'GET /api/diff': {
        const root = known(q.root, q.plan);
        const c = await changesOf(root, q.plan, q.task || null);
        let sets = levelSets(c, q.task || null);
        if (q.file) sets = onlyFile(sets, path.dirname(root), q.file);
        return json(res, 200, { text: sets.length ? await patchText(sets) : '' });
      }
      case 'GET /api/disk': {
        // the plan's task directories on this devpod: size, whether each can go (src/disk.mjs);
        // its own clones (found ones taken in first: src/planrepos.mjs), what handing over frees
        const root = known(q.root, q.plan);
        takeInFoundQuietly(root, q.plan, humanActor());
        const st = plan(root, q.plan);
        return json(res, 200, { dirs: planDisk(root, st).map(({ dir, ...x }) => x), clones: ownClonesOf(root, st) });
      }
      case 'POST /api/repos/add': {
        const b = await readBody(req);
        const root = known(b.root, b.plan);
        try {
          const r = addPlanRepo(root, b.plan, humanActor(), b.repo, { why: b.why || null, name: b.name || null });
          poll().catch(() => {});
          return json(res, 200, { ok: true, ...r });
        } catch (e) {
          return json(res, 409, { ok: false, message: e.message });
        }
      }
      case 'GET /api/backup':
        return json(res, 200, { ok: true, ...(await backupStatus({ person: currentPerson(process.cwd())?.email ?? null })) });
      case 'POST /api/backup': {
        // the passphrase comes through the page (yours, over its tunnel) to here: never kept, never logged
        const b = await readBody(req);
        try {
          if (b.action === 'plan') {
            const root = known(b.root, b.plan);
            setLeftOut(root, b.plan, !!b.off);
            poll().catch(() => {});
            return json(res, 200, { ok: true, plan: b.plan, leftOut: !!b.off });
          }
          if (b.action === 'off') {
            setBackupSettings({ enabled: false });
            poll().catch(() => {});
            return json(res, 200, { ok: true, enabled: false });
          }
          const to = backupSettings().to || 'postgres';
          const target = await backupTarget(to, { person: keyPerson(to) ?? currentPerson(process.cwd())?.email ?? null });
          try {
            if (b.action === 'on') {
              const r = await turnOn(target, answersOf(b.passphrase, b.again));
              poll().catch(() => {});
              return json(res, 200, { ok: true, ...r });
            }
            if (b.action === 'passphrase') return json(res, 200, { ok: true, ...(await newPassphrase(target, answersOf(b.current, b.next, b.again))) });
          } finally {
            await target.close();
          }
          return json(res, 400, { ok: false, message: `no such action: ${b.action}` });
        } catch (e) {
          return json(res, 409, { ok: false, message: e.message });
        }
      }
      case 'GET /api/invites': {
        if (!teamEnabled()) return json(res, 200, { ok: true, invites: [] });
        const me = currentPerson(process.cwd())?.email ?? null;
        if (!me) return json(res, 200, { ok: false, message: 'ATF does not know who you are (git user.email)', invites: [] });
        if (q.fresh || !invitesCache || Date.now() - invitesCache.at > 60_000) {
          try {
            const { remote, close } = await openRemote(await remoteFromArg());
            try {
              invitesCache = { at: Date.now(), ok: true, list: await invitesFor(remote, me) };
            } finally {
              await close();
            }
          } catch (e) {
            invitesCache = { at: Date.now(), ok: false, message: e.message, list: invitesCache?.list ?? [] };
          }
        }
        // joined already (its taking up not pushed yet): not shown
        const here = new Set(roots().flatMap((r) => listPlanIds(r)));
        return json(res, 200, { ok: invitesCache.ok, message: invitesCache.message ?? null, invites: invitesCache.list.filter((x) => !here.has(x.plan)) });
      }
      case 'GET /api/people': {
        if (!teamEnabled()) return json(res, 200, { ok: true, people: [] });
        // on your shared plans here: always (the server may not be reachable)
        const here = [];
        for (const r of roots())
          for (const id of listPlanIds(r)) {
            if (!isShared(r, id)) continue;
            for (const [email, name] of Object.entries(plan(r, id).names ?? {})) here.push({ email, name });
          }
        if (!peopleCache || Date.now() - peopleCache.at > 300_000) {
          try {
            const { remote, close } = await openRemote(await remoteFromArg());
            try {
              peopleCache = { at: Date.now(), list: remote.listPeople ? await remote.listPeople() : [] };
            } finally {
              await close();
            }
          } catch {
            peopleCache = { at: Date.now() - 240_000, list: peopleCache?.list ?? [] }; // again in a minute
          }
        }
        const me = currentPerson(process.cwd())?.email?.toLowerCase() ?? null;
        return json(res, 200, { ok: true, people: mergePeople(peopleCache.list, here).filter((x) => x.email !== me) });
      }
      case 'POST /api/invite': {
        // the person's own act (atf-web is theirs): someone asked to join, or the invite taken back
        const b = await readBody(req);
        const root = known(b.root, b.plan);
        try {
          const r = b.withdraw ? withdrawInvite(root, b.plan, { email: b.email, actor: humanActor() }) : invite(root, b.plan, { email: b.email, note: b.note ?? null, actor: humanActor(), me: currentPerson(root)?.email ?? null });
          poll().catch(() => {});
          return json(res, 200, { ok: true, ...r });
        } catch (e) {
          return json(res, 409, { ok: false, message: e.message });
        }
      }
      case 'GET /api/leave': {
        const root = known(q.root, q.plan);
        try {
          const r = await leaveReport(root, q.plan, { email: currentPerson(root)?.email ?? null });
          return json(res, 200, { ok: true, ...r, dirs: r.dirs.map(({ dir, ...x }) => x) });
        } catch (e) {
          return json(res, 409, { ok: false, message: e.message });
        }
      }
      case 'POST /api/leave': {
        // the person's own act (atf-web is theirs): what is theirs as they said, then left
        const b = await readBody(req);
        const root = known(b.root, b.plan);
        try {
          const r = await leavePlan(root, b.plan, { actor: humanActor(), email: currentPerson(root)?.email ?? null, settle: b.settle ?? {} });
          poll().catch(() => {});
          return json(res, 200, { ok: true, ...r });
        } catch (e) {
          return json(res, 409, { ok: false, message: e.message, ...(e.report ? { report: { ...e.report, dirs: e.report.dirs.map(({ dir, ...x }) => x) } } : {}) });
        }
      }
      case 'GET /api/handover':
      case 'POST /api/handover': {
        // one of the plan's own clones (ownClonesOf: only those) given to the shared clone
        const b = req.method === 'POST' ? await readBody(req) : q;
        const root = known(b.root, b.plan);
        const projDir = path.dirname(root);
        const c = ownClonesOf(root, plan(root, b.plan)).find((x) => x.at === b.at);
        if (!c) return json(res, 404, { ok: false, message: `${b.at}: not a clone of the plan's own here` });
        try {
          const r = req.method === 'POST' ? handOver(path.join(projDir, c.at), { projDir }) : handOverReport(path.join(projDir, c.at), { projDir });
          if (req.method === 'POST') poll().catch(() => {});
          return json(res, 200, { ok: true, ...r, size: r.size ?? c.size });
        } catch (e) {
          return json(res, 409, { ok: false, message: e.message, ...(e.report ?? {}) });
        }
      }
      case 'POST /api/disk/remove': {
        // finished tasks' directories removed, only what can be rebuilt; {tasks: [...]} or {canGo: true}
        const b = await readBody(req);
        const root = known(b.root, b.plan);
        const cwds = processCwds();
        const all = planDisk(root, plan(root, b.plan), { cwds }).filter((x) => x.here);
        const targets = all.filter((x) => (b.canGo ? x.canGo : (b.tasks ?? []).includes(x.task)));
        const done = targets.map((x) => {
          if (!x.canGo && !x.holds.length) return { task: x.task, removed: false, error: `${x.task} is open (${x.status}): its directory goes when it is finished, or with the plan put away` };
          try {
            const r = removeTaskDir(x.dir, { projDir: path.dirname(root), cwds });
            return { task: x.task, removed: true, freed: r.freed, keptAt: r.keptAt };
          } catch (e) {
            return { task: x.task, removed: false, error: e.message };
          }
        });
        poll().catch(() => {});
        return json(res, done.every((x) => x.removed) ? 200 : 409, { dirs: done, freed: done.reduce((n, x) => n + (x.freed ?? 0), 0) });
      }
      case 'GET /api/away': {
        // what putting the plan away would do (src/away.mjs): a shared plan synced first
        const root = known(q.root, q.plan);
        const r = await putAwayReport(root, q.plan);
        return json(res, 200, { ...r, dirs: r.dirs.map(({ dir, ...x }) => x) });
      }
      case 'POST /api/away': {
        const b = await readBody(req);
        const root = known(b.root, b.plan);
        try {
          const r = await putAway(root, b.plan, { person: currentPerson(root)?.email ?? null });
          poll().catch(() => {});
          return json(res, 200, { ok: true, freed: r.freed, removed: r.removed, shared: r.shared });
        } catch (e) {
          return json(res, 409, { ok: false, error: e.message, blockers: e.report?.blockers ?? [e.message] });
        }
      }
      case 'POST /api/continue': {
        const b = await readBody(req);
        const r0 = known(b.root); // the project (a shared plan put away has no log here to check by)
        const r = await continuePlan(r0, b.plan, { person: currentPerson(r0) });
        poll().catch(() => {});
        return json(res, 200, { ok: true, ...r });
      }
      case 'GET /api/file': {
        const root = known(q.root);
        return json(res, 200, readProjectFile(root, q.path));
      }
      case 'GET /api/written': {
        // only what the plan recorded, by its path; the content from the plan's own store
        const root = known(q.root, q.plan);
        const f = plan(root, q.plan).files?.[q.path];
        if (!f) return json(res, 404, { error: 'not recorded on this plan' });
        const v = f.versions[(q.version ? Number(q.version) : f.versions.length) - 1];
        let buf = v?.stored ? recordedContent(root, q.plan, v.sha) : null;
        if (v?.stored && !buf && remoteConfig(root, q.plan)) {
          // written on another devpod: from the shared plan's remote (kept here from then on)
          const { remote, close } = await openRemote(remoteConfig(root, q.plan)).catch(() => ({ remote: null, close: () => {} }));
          try {
            buf = remote ? await recordedBlob(root, q.plan, v.sha, remote).catch(() => null) : null;
          } finally {
            close();
          }
          if (!buf) return json(res, 404, { error: 'written on another devpod; its content is not here (not synced yet, or held back there as a possible secret)' });
        }
        if (!buf) return json(res, 404, { error: !v ? 'no such version' : v.withheld ? 'written where secrets live: its content was neither kept nor shared' : 'too big: its content was not kept' });
        const binary = buf.subarray(0, 8192).includes(0);
        const name = path.basename(f.path);
        res.writeHead(200, { 'Content-Type': binary ? 'application/octet-stream' : 'text/plain; charset=utf-8', 'Content-Length': buf.length, 'Content-Disposition': `${binary ? 'attachment' : 'inline'}; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(buf);
      }
      case 'GET /api/doc': {
        const root = known(q.root, q.plan);
        const st = plan(root, q.plan);
        // only the plan's own documents, inside the project
        if (!(st.documents ?? st.docs).includes(q.doc)) return json(res, 404, { error: 'not a document of this plan' });
        const file = path.resolve(path.dirname(root), q.doc);
        if (!file.startsWith(path.dirname(root) + path.sep)) return json(res, 403, { error: 'outside the project' });
        return json(res, 200, { doc: q.doc, text: fs.readFileSync(file, 'utf8') });
      }
      case 'POST /api/action': {
        const b = await readBody(req);
        if (!ACTIONS.includes(b.action)) return json(res, 400, { error: `unknown action ${b.action}` });
        const root = known(b.root, b.plan);
        const r = humanAction(root, b.plan, b.action, { task: b.task, message: b.message, status: b.status, id: b.id, session: b.session === true, for: b.for ?? null });
        // closed: its task directories here offered (the plan's page: Remove them)
        if (r.ok && b.action === 'close-plan') {
          const left = leftOnDisk(root, plan(root, b.plan));
          if (left) Object.assign(r, { disk: left, message: `${r.message}. ${left.count} task director${left.count > 1 ? 'ies' : 'y'} still on this devpod: its page offers to remove ${left.canGo === left.count ? 'them' : `${left.canGo} of them`}` });
        }
        poll().catch(() => {});
        return json(res, r.ok ? 200 : 409, r);
      }
      case 'POST /api/shell': {
        const b = await readBody(req);
        try {
          const r = await newShell(b);
          poll().catch(() => {});
          return json(res, 200, r);
        } catch (e) {
          return json(res, e.status || 500, { ok: false, message: e.message });
        }
      }
      case 'POST /api/shell/close': {
        const b = await readBody(req);
        const x = sessions.find((y) => y.id === b.id);
        if (!x || !isShell(x)) return json(res, 404, { ok: false, message: 'no such shell' });
        await daemon.request({ op: 'remove', id: x.id });
        await refreshSessions();
        poll().catch(() => {});
        return json(res, 200, { ok: true });
      }
      case 'GET /api/harness': {
        // what the Start / Replace coordinator dialog offers
        const root = known(q.root, q.plan);
        const st = plan(root, q.plan);
        const cfg = launcherConfig({ config: sessionsConfig }, root); // the project's [harness] over yours
        const kinds = { ...AGENT_KINDS, ...(cfg.agents || {}) };
        return json(res, 200, {
          default: cfg.agent_kind || 'pi',
          plan: st.harness || null,
          running: st.session?.kind || null,
          kinds: Object.entries(kinds).map(([kind, k]) => ({
            kind,
            model: !!k.model,
            levels: k.thinking ? k.levels || [] : [],
            config: { coordinator: cfg[kind]?.coordinator || {}, agent: cfg[kind]?.agent || {} },
            models: Object.entries(modelMenu(cfg, kind)).map(([name, e]) => ({ name, model: e.model, thinking: e.thinking || null, use: e.use || '' })),
          })),
        });
      }
      case 'POST /api/coordinator': {
        const b = await readBody(req);
        const root = known(b.root, b.plan);
        const clean = (v) => (typeof v === 'string' && /^[\w.:/@+#-]{1,100}$/.test(v) ? v : null);
        for (const k of ['kind', 'model', 'thinking']) if (b[k] != null && b[k] !== '' && !clean(b[k])) return json(res, 400, { ok: false, message: `bad ${k}` });
        if (b.kind && !(b.kind in { ...AGENT_KINDS, ...(sessionsConfig().agents || {}) })) return json(res, 400, { ok: false, message: `unknown harness ${b.kind}` });
        const levels = (AGENT_KINDS[b.kind || ''] || {}).levels;
        if (b.thinking && levels && !levels.includes(b.thinking)) return json(res, 400, { ok: false, message: `${b.kind} takes no thinking level ${b.thinking} (${levels.join(', ')})` });
        if (b.save) saveCoordinatorHarness(root, b.plan, { kind: b.kind || null, model: clean(b.model), thinking: clean(b.thinking) });
        const r = await coordinate(root, b.plan, b);
        poll().catch(() => {});
        return json(res, r.ok ? 200 : 409, r);
      }
      case 'GET /api/stream': {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': hello\n\n');
        res.write(`data: ${JSON.stringify({ version: PAGE })}\n\n`);
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }
      default:
        return json(res, 404, { error: `no ${route}` });
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL('http://x' + (req.url.startsWith('/') ? req.url : '/' + req.url)); // never throws on '//…'
    if (!hostOk(req)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('atf-web answers to localhost only (open it as http://localhost:<port>).\n');
    }
    if (url.searchParams.get('token') === token) {
      // a year: the token URL once per browser, then http://localhost:<port> is enough
      // (the rest of the URL kept: ?focus=, ?lens=)
      url.searchParams.delete('token');
      res.writeHead(302, { 'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, Location: `/${url.search}` });
      return res.end();
    }
    if (!cookieOk(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Open the URL with the token that atf-web printed (atf-web url shows it again).\n');
    }
    const ap = appPath(url);
    if (ap) {
      if (!sameOrigin(req)) return json(res, 403, { error: 'cross-origin request' });
      try {
        const a = await appOf(ap[0]);
        if (!a?.request) return json(res, 404, { error: `no app in workspace ${ap[0]}` });
        return await a.request(req, res, ap[1]);
      } catch (e) {
        log(`workspace ${ap[0]}: its app failed: ${e.message}`);
        if (!res.headersSent) return json(res, e.status || 500, { error: e.message });
        return res.end();
      }
    }
    if (url.pathname.startsWith('/api/')) {
      if (!sameOrigin(req)) return json(res, 403, { error: 'cross-origin request' });
      try {
        return await api(req, res, url);
      } catch (e) {
        return json(res, e.status || 500, { error: e.message });
      }
    }
    let rel;
    try {
      rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    } catch {
      return res.writeHead(400).end();
    }
    // a workspace's files: /ws/<name>/<file>, from its own folder only
    let file = path.join(PUBLIC, rel);
    // the board's text field, for vi keys in the page (vi.js)
    if (rel === 'textfield.mjs') file = path.join(HERE, '..', 'herdr', 'lib', 'textfield.mjs');
    const wsm = /^ws\/([a-z0-9-]+)\/(.+)$/.exec(rel);
    if (wsm) {
      const dir = workspaces().dirs.get(wsm[1]);
      file = dir ? path.join(dir, wsm[2]) : '';
      if (!dir || !file.startsWith(dir + path.sep) || !TYPES[path.extname(file)]) return res.writeHead(404).end();
    } else if (rel !== 'textfield.mjs' && !file.startsWith(PUBLIC + path.sep)) return res.writeHead(404).end();
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404).end();
      // the page: with your default theme (a browser's own choice still wins: theme-boot.js)
      if (rel === 'index.html') {
        const t = pageTheme();
        data = data.toString().replace('href="themes/macchiato.css" id="theme"', `href="themes/${t}.css" id="theme" data-default="${t}"`);
        // vi keys, the prefix key ([web] prefix; before it, Shells' own setting)
        const web = readScope('user').data?.web ?? {};
        const pre = [web.prefix, web.workspaces?.shells?.prefix].find((x) => typeof x === 'string' && /^[\w+\-=;,./`'\[\]]{1,40}$/.test(x));
        const attrs = `${web.vi_mode === true ? ' data-vi="on"' : ''}${pre ? ` data-prefix="${pre}"` : ''}`;
        if (attrs) data = data.replace('<body>', `<body${attrs}>`);
      }
      const head = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
      // third-party files (vendor/): unchanged ones not sent again (ETag), large ones
      // compressed (mermaid: 6 MB through the tunnel otherwise)
      if (rel.startsWith('vendor/')) {
        const st = fs.statSync(file, { throwIfNoEntry: false });
        const tag = st && `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
        if (tag) head.ETag = tag;
        if (tag && req.headers['if-none-match'] === tag) return res.writeHead(304, head).end();
        if (data.length > 64 << 10 && /\bgzip\b/.test(req.headers['accept-encoding'] || '') && /\.(m?js|css)$/.test(file)) {
          let z = gzipped.get(file);
          if (z?.tag !== tag) gzipped.set(file, (z = { tag, data: zlib.gzipSync(data) }));
          head['Content-Encoding'] = 'gzip';
          head.Vary = 'Accept-Encoding';
          data = z.data;
        }
      }
      res.writeHead(200, head);
      res.end(data);
    });
  });

  // ---------- the terminals: relayed in a process of their own (relay.mjs) ----------
  // atf-web checks a connection, then hands it to the relay: typing and output never wait
  // for this process (a refresh of the board). Without the relay (it ended): relayed here.
  const relayStats = { handed: 0, here: 0 }; // connections relayed by the relay process / here
  let relayProc = null;
  let relayReady = false;
  let closing = false;
  const startRelay = () => {
    relayReady = false;
    relayProc = fork(path.join(HERE, 'relay.mjs'), [socket, herdr || ''], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'json' });
    relayProc.on('message', (m) => m?.type === 'ready' && (relayReady = true));
    relayProc.on('exit', (code) => {
      relayReady = false;
      relayProc = null;
      if (closing) return;
      log(`relay ended (${code}): restarting`);
      setTimeout(() => !closing && startRelay(), 1000).unref();
    });
  };
  startRelay();
  // every socket, upgraded ones (terminals) included: close() ends them all
  const sockets = new Set();
  server.on('connection', (sk) => (sockets.add(sk), sk.on('close', () => sockets.delete(sk))));
  server.on('upgrade', async (req, sock, head) => {
    if (!hostOk(req) || !cookieOk(req) || !sameOrigin(req)) return sock.destroy();
    if (req.url !== '/ws') {
      // a workspace's app (a WebSocket of its own, under /app/<name>/)
      let ap = null;
      try {
        ap = appPath(new URL('http://x' + (req.url.startsWith('/') ? req.url : '/' + req.url)));
      } catch {}
      if (!ap) return sock.destroy();
      try {
        const a = await appOf(ap[0]);
        if (!a?.upgrade) return sock.destroy();
        return a.upgrade(req, sock, head, ap[1]);
      } catch (e) {
        log(`workspace ${ap[0]}: its app failed: ${e.message}`);
        return sock.destroy();
      }
    }
    if (relayReady && relayProc?.connected) {
      sock.pause();
      relayStats.handed++;
      return relayProc.send({ type: 'ws', headers: { 'sec-websocket-key': req.headers['sec-websocket-key'] } }, sock, (err) => err && sock.destroy());
    }
    relayStats.here++;
    relay(wsAccept(req, sock), socket, herdr);
  });

  // the page's version (pageSig): atf-web's page and the workspaces shown, as they are now
  let wsDirs = [];
  try {
    wsDirs = [...workspaces().dirs];
  } catch {}
  PAGE = pageSig(wsDirs);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actual = server.address().port;
  return {
    server,
    port: actual,
    url: `http://localhost:${actual}/?token=${token}`,
    overview,
    relay: () => ({ ...relayStats, ready: relayReady, pid: relayProc?.pid ?? null }),
    /**
     * Stop: the server and, unless another atf-web of this instance is connected or
     * keepDaemon, the session daemon (its sessions, the sync). → {ended, kept}
     */
    close: async ({ keepDaemon = false } = {}) => {
      closing = true;
      relayProc?.kill();
      clearInterval(pollTimer);
      hw?.stop();
      clearInterval(keepAlive);
      stopSupervisor();
      let stopped = { ended: 0, kept: true };
      if (!keepDaemon)
        try {
          const c = daemon ?? connect(() => {}, socket);
          const r = await Promise.race([c.request({ op: 'shutdown', ifLastWeb: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('no answer')), 3000))]);
          stopped = { ended: r.ended ?? 0, kept: !!r.kept, webs: r.webs ?? [] };
          if (c !== daemon) c.close();
          // gone before this returns (a restart's new atf-web would find it still answering)
          if (!stopped.kept) for (const t0 = Date.now(); Date.now() - t0 < 3000 && fs.existsSync(socket) && daemonUp(socket); ) await new Promise((res) => setTimeout(res, 50));
        } catch {}
      daemon?.close();
      for (const s of streams) s.end();
      server.closeAllConnections?.();
      for (const sk of sockets) sk.destroy();
      // at most half a second: terminals handed to the relay stay counted until it says they
      // closed, and it was just ended (server.close would wait for ever)
      await Promise.race([new Promise((resolve) => server.close(() => resolve())), new Promise((resolve) => setTimeout(resolve, 500).unref())]);
      return stopped;
    },
  };
}

// ---------- the command ----------
const HELP = `atf-web — ATF in the browser

  atf-web [start] [--port 7420]   start in the background (prints the URL to open, with its
                            token; its output: ~/.local/state/atf/atf-web-<port>.log)
  atf-web --foreground      run in this terminal instead (ctrl-c stops it); under systemd
                            (a service) it does not detach either
  atf-web stop              stop it, with the session daemon, its agents and the sync
  atf-web restart           start it again (from the code on disk: after a pull), with the
                            session daemon (its agents and shells end, the sync restarts);
                            started when it does not run
  atf-web restart --web-only  only atf-web: the session daemon and its agents go on; it
                            warns when the daemon runs older code (then a plain restart)
  atf-web stop --web-only   only atf-web
  atf-web status            what runs: atf-web (port, URL, log), the session daemon
  atf-web url               the URL again
  atf-web --web-only        start, keeping a session daemon of older code (warned)
  atf-web --no-supervise    without the supervisor (when atf-sessions supervise runs)
  atf-web --no-stats        without ~/.local/state/atf/web-stats.log (memory, CPU, every 30 s)

From another machine: ssh -L 7420:localhost:7420 <host>, then open the URL there.
Agents run in ATF's session daemon, which also syncs shared plans: atf-web starts it (anew
when it runs older code: after a pull) and stopping atf-web stops it, its agents and the
sync, unless another atf-web of the same config folder runs (or --web-only). Each config
folder (XDG_CONFIG_HOME) has a daemon of its own: test setups run beside yours, on their
own port.
`;

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const flag = (n) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] ?? true : undefined;
  };
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const SELF = fileURLToPath(import.meta.url);
  const sub = ['start', 'stop', 'restart', 'status', 'url'].includes(argv[0]) ? argv[0] : null;
  const webOnly = argv.includes('--web-only');
  const port = Number(flag('port') || process.env.ATF_WEB_PORT || 7420);
  const url = (p) => `http://localhost:${p}/?token=${webToken()}`;
  // what a background atf-web prints: a log per port, in your state folder
  const logOf = (p) => path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'atf', `atf-web-${p}.log`);
  const answers = (p) =>
    fetch(`http://127.0.0.1:${p}/`, { redirect: 'manual', signal: AbortSignal.timeout(1500) })
      .then(() => true)
      .catch(() => false);
  // the options a server is started with (the command's word left out)
  const serveArgs = (only) => [...argv.filter((a, i) => !(i === 0 && sub) && !['--web-only', '--foreground', '--detached'].includes(a)), ...(only ? ['--web-only'] : [])];
  /** Start atf-web in the background (its own session, output to its log); wait until it answers. */
  const startDetached = async (p, only) => {
    const log = logOf(p);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const fd = fs.openSync(log, 'a');
    const child = spawn(process.execPath, [SELF, ...serveArgs(only), '--foreground', '--detached'], { detached: true, stdio: ['ignore', fd, fd], env: proxyEnv() });
    child.unref();
    let exited = null;
    child.on('exit', (code) => (exited = code ?? 1));
    for (let i = 0; i < 150 && exited === null; i++) {
      if (await answers(p)) return { ok: true, log, pid: child.pid };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, log, exited };
  };
  const lastLines = (f, n = 5) => {
    try {
      return fs.readFileSync(f, 'utf8').trim().split('\n').slice(-n).join('\n');
    } catch {
      return '';
    }
  };
  const runningWebs = () => {
    try {
      return call({ op: 'hello' }).webs ?? [];
    } catch {
      return [];
    }
  };
  const say = (m) => process.stdout.write(`${m}\n`);
  const fail = (m) => (process.stderr.write(`atf-web: ${m}\n`), process.exit(1));
  if (sub === 'url') {
    say(url(port));
    process.exit(0);
  }
  if (sub === 'status') {
    const webs = flag('port') ? ((await answers(port)) ? [{ port }] : []) : runningWebs();
    if (!webs.length) say(`atf-web is not running${!flag('port') && (await answers(port)) ? ` (something answers on port ${port}: an older atf-web?)` : ''}`);
    for (const x of webs) say(`atf-web runs on port ${x.port}${x.pid ? ` (pid ${x.pid})` : ''}: ${url(x.port)}\n  log (in the background): ${logOf(x.port)}`);
    const dc = daemonCode();
    say(dc ? `session daemon: pid ${dc.pid}, since ${new Date(dc.started).toLocaleString()}${dc.stale ? ` — ${STALE_DAEMON}` : ''}` : 'session daemon: not running');
    process.exit(0);
  }
  if (sub === 'stop' || sub === 'restart') {
    // the running atf-web of this config folder (the daemon knows it), or --port's
    let target = flag('port') ? port : null;
    if (!target) {
      const webs = runningWebs();
      if (webs.length > 1) fail(`atf-web runs on ports ${webs.map((x) => x.port).join(', ')}: which one? (--port N)`);
      target = webs[0]?.port ?? port;
    }
    const r = await fetch(`http://127.0.0.1:${target}/api/${sub}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `atf_token_${target}=${webToken()}` }, body: JSON.stringify({ webOnly }) })
      .then((x) => x.json().then((j) => ({ status: x.status, ...j })))
      .catch(() => null);
    if (!r) {
      if (sub === 'stop') {
        say(`atf-web is not running (port ${target})`);
        process.exit(0);
      }
      // nothing to restart: started
      const st = await startDetached(target, webOnly);
      if (!st.ok) fail(`did not start (log ${st.log}):\n${lastLines(st.log)}`);
      say(`atf-web was not running; started in the background: ${url(target)}\n  log: ${st.log} · atf-web stop ends it`);
      process.exit(0);
    }
    if (!r.ok) fail(`${sub}: ${r.error ?? `the atf-web on port ${target} does not know ${sub} (an older version: stop it with ctrl-c, then atf-web start)`}`);
    // gone (then back)
    for (let i = 0; i < 50 && (await answers(target)); i++) await new Promise((res) => setTimeout(res, 100));
    if (sub === 'stop') say(webOnly ? `atf-web on port ${target} stopped; the session daemon and its agents go on` : `atf-web on port ${target} stopped, with the session daemon, its agents and the sync`);
    else {
      let up = false;
      for (let i = 0; i < 150 && !(up = await answers(target)); i++) await new Promise((res) => setTimeout(res, 100));
      if (!up) fail(`restarted, but nothing answers on port ${target} yet (log ${logOf(target)})`);
      say(webOnly ? `atf-web on port ${target} restarted; the session daemon and its agents went on: ${url(target)}` : `atf-web on port ${target} restarted, with the session daemon (its agents and shells ended; they resume when started again) and the sync: ${url(target)}`);
    }
    if (webOnly && r.daemonStale) say(`warning: ${STALE_DAEMON}`);
    process.exit(0);
  }
  // start: in the background, unless --foreground (the background process itself is that),
  // or a service manager keeps it in the background (systemd sets INVOCATION_ID for a
  // service: it watches this very process, which must not detach)
  if (!argv.includes('--foreground') && !process.env.INVOCATION_ID) {
    if (await answers(port)) {
      say(`atf-web runs already on port ${port}: ${url(port)} (atf-web restart, atf-web stop)`);
      process.exit(0);
    }
    const st = await startDetached(port, webOnly);
    if (!st.ok) fail(`did not start (log ${st.log}):\n${lastLines(st.log)}`);
    say(`atf-web: ${url(port)}\n  in the background (pid ${st.pid}); log: ${st.log}\n  atf-web stop ends it (with the session daemon and its agents); atf-web restart after a pull`);
    const dc = daemonCode();
    if (dc?.stale) say(`warning: ${STALE_DAEMON}`);
    process.exit(0);
  }
  const detached = argv.includes('--detached');
  process.on('SIGHUP', () => {}); // survive the terminal that started it
  if (proxyEnv() !== process.env) {
    // a proxy, and this server started without NODE_USE_ENV_PROXY (by hand, systemd, an older
    // atf-web's restart): this command again with it, this process waiting for it (signals passed on)
    const child = spawn(process.execPath, [SELF, ...argv], { stdio: 'inherit', env: proxyEnv() });
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
    child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
    await new Promise(() => {});
  }
  if (process.env.ATF_WEB_ENV_PROXY) {
    // on for this process (read when it started); not for the session daemon, agents and shells it starts
    delete process.env.NODE_USE_ENV_PROXY;
    delete process.env.ATF_WEB_ENV_PROXY;
  }
  const stopStats = argv.includes('--no-stats') ? () => {} : startStats(); // ~/.local/state/atf/web-stats.log (./stats.mjs)
  const stamp = () => new Date().toLocaleTimeString();
  let w = null;
  let stopping = false;
  /**
   * Stop (ctrl-c, atf-web stop): with the session daemon, its agents and the sync, unless
   * webOnly or another atf-web of this config folder is connected. Restart: then this
   * command again, from the code on disk now: in the background, a new background process;
   * in a terminal, in it (this process waits for it, ctrl-c reaching it).
   */
  const finish = async (what, { webOnly: only = false } = {}) => {
    if (stopping) process.exit(0); // a second ctrl-c: now
    stopping = true;
    const r = await Promise.race([w.close({ keepDaemon: only }), new Promise((res) => setTimeout(() => res(null), 5000))]);
    const said = !r ? 'atf-web stopped' : only ? 'atf-web stopped; the session daemon and its agents go on' : r.kept ? `atf-web stopped; the session daemon runs on for another atf-web (port ${r.webs?.map((x) => x.port).join(', ')})` : `atf-web stopped, with the session daemon${r.ended ? ` (${r.ended} session${r.ended === 1 ? '' : 's'} ended)` : ''} and the sync`;
    process.stdout.write(`${stamp()} ${said}\n`);
    if (what !== 'restart') process.exit(0);
    stopStats();
    process.stdout.write(`${stamp()} atf-web: starting again${only ? ' (atf-web only)' : ''}\n`);
    const args = [SELF, ...serveArgs(only), '--foreground', ...(detached ? ['--detached'] : [])];
    if (detached) {
      const fd = fs.openSync(logOf(port), 'a');
      spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], env: proxyEnv() }).unref();
      process.exit(0);
    }
    const child = spawn(process.execPath, args, { stdio: 'inherit', env: proxyEnv() });
    // ctrl-c reaches it too (the terminal's process group); a TERM sent here is passed on
    process.removeAllListeners('SIGINT').on('SIGINT', () => {});
    process.removeAllListeners('SIGTERM').on('SIGTERM', () => child.kill('SIGTERM'));
    child.on('exit', (code) => process.exit(code ?? 0));
  };
  startWebServer({ port, webOnly, supervise: !argv.includes('--no-supervise'), log: (m) => process.stdout.write(`${stamp()} ${m}\n`), control: (what, o) => finish(what, o) })
    .then((x) => {
      w = x;
      process.stdout.write(`atf-web: ${w.url}\n`);
      process.on('SIGINT', () => finish('stop'));
      process.on('SIGTERM', () => finish('stop'));
    })
    .catch((e) => {
      process.stderr.write(`atf-web: ${e.code === 'EADDRINUSE' ? `port ${port} is in use (another atf-web? --port N)` : e.message}\n`);
      process.exit(1);
    });
}
