// Starting agents and their lifecycle, for any place agents run in (a "backend": herdr
// panes, ATF's session daemon).
//
// ATF core decides *whether* the next agent on a task resumes an earlier session or
// starts fresh (launchPlan). This module decides *how*: which agent kind, which
// arguments, which prompt, what is recorded. Where the agent's terminal lives is the
// backend's:
//
//   name                    'herdr' | 'sessions' (ATF_HARNESS of the agents it starts)
//   stateDir()              where the registry, nudges and wake files live
//   config()                the backend's settings (agent_kind, agents, lifecycle, …)
//   local(actor)            is this actor's agent controllable from here?
//   socket()                identifies this backend instance (recorded with agents)
//   agents(root)            running agents working in the project: Map name -> agent
//                           {name, handle, status, workspace, …}
//   find(s, actor, agents)  the running agent of an ATF actor (by name, else by where it
//                           last wrote from)
//   sessionRef(handle|name, root)  the harness session id of a running agent, if known
//   nameTaken(name)         an agent name is unique per backend instance
//   open(spec)              starts the agent; -> {handle, workspace, created?}
//                           spec: {role, name, label, kind, args, env, cwd, root, place}
//   begin?(handle, text)    starts an opened agent with its first prompt (text may be
//                           null); without it the launcher calls prompt()
//   prompt(handle, text)    gives a running agent a prompt (first one, nudges, handoff)
//   interrupt(handle)       stops what it does (esc)
//   close(handle)           ends it
//   coordinatorPlace?(o)    where a coordinator goes (herdr: its workspace, a leftover pane)
//
// Everything agent-specific is in AGENT_KINDS, which users can extend or override in the
// backend's config ("agents": {...}).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TERMINAL, HUMAN, attentionFor, launchPlan, focusesOf, holdWithParts, partsSaid } from './core.mjs';
import { notBegun } from './attention.mjs';
import { listPlanIds, loadPlan, transact, skillInstalled, resolveActor, hasLiveWaiter } from './store.mjs';
import { resolveAgentDef, piArgsForAgent } from './agents.mjs';
import { SKILL_DIR, buildPrompt, coordinatorPrompt } from './prompts.mjs';
import { ensureWorkspace } from './workspace.mjs';
import { takeInFoundQuietly } from './planrepos.mjs';
import { readConfigFile } from './toml.mjs';
import { userConfigDir } from './config.mjs';
import { currentPerson } from './person.mjs';

/** The coordinators' name when none is given: Hannibal, the planner ("I love it when a plan comes together"). */
export const DEFAULT_COORDINATOR = 'hannibal';
/**
 * What a coordinator ATF starts is called (its actor on the plan): $ATF_ACTOR if the one
 * starting it is given one, else [coordinator] name in your settings, else hannibal. (It
 * was the login name: the coordinator's work then read as yours.)
 */
export function coordinatorName() {
  if (process.env.ATF_ACTOR) return process.env.ATF_ACTOR;
  let n;
  try {
    n = readConfigFile(userConfigDir()).data?.coordinator?.name;
  } catch {}
  return typeof n === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(n.trim()) ? n.trim() : DEFAULT_COORDINATOR;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ATF_BIN = path.resolve(HERE, '../bin');
export { SKILL_DIR, buildPrompt, coordinatorPrompt };
const WAKE_EXT = path.resolve(HERE, '../adapters/pi/atf.ts');
const LIVE_EXT = path.resolve(HERE, '../adapters/pi/atf-live.ts');
const OPENCODE_DIR = path.resolve(HERE, '../adapters/opencode');

/**
 * Your own OPENCODE_CONFIG_CONTENT, as text ('' for none). An opencode coordinator starts its
 * agents from its own environment, where that variable is the one ATF made for it (with its
 * model): yours is kept beside it, in ATF_OPENCODE_CONFIG.
 */
const ownOpencodeConfig = () => process.env.ATF_OPENCODE_CONFIG ?? process.env.OPENCODE_CONFIG_CONTENT ?? '';
/**
 * opencode's extra config for agents ATF starts, merged into your own: the ATF plugin (live
 * view, SPEC §14; the wake). opencode 2: also the model (it has no --model), and its plugins
 * stay loaded however long it idles (after an hour it would unload them, and nothing would
 * wake the coordinator).
 */
function opencodeConfig(v1, { model } = {}) {
  let cfg = {};
  try {
    cfg = JSON.parse(ownOpencodeConfig() || '{}') || {};
  } catch {}
  const add = (list, x) => [...new Set([...(Array.isArray(list) ? list : []), x])];
  if (v1) return JSON.stringify({ ...cfg, plugin: add(cfg.plugin, `file://${OPENCODE_DIR}/atf.mjs`) });
  return JSON.stringify({ ...cfg, plugins: add(cfg.plugins, OPENCODE_DIR), experimental: { ...(cfg.experimental || {}), location_idle_timeout: false }, ...(model ? { model } : {}) });
}
/** A kind's extra environment (`env` in its config), placeholders filled in; `run`: {model, agent}. */
export const kindEnv = (kindCfg, run = {}) =>
  Object.fromEntries(
    Object.entries(kindCfg.env || {}).map(([k, v]) => [
      k,
      String(v).replace(/\{(opencodeConfig|opencode1Config|ownOpencodeConfig|agent)\}/g, (_, x) => (x === 'agent' ? run.agent || '' : x === 'ownOpencodeConfig' ? ownOpencodeConfig() : opencodeConfig(x === 'opencode1Config', run))),
    ]),
  );

/**
 * Per agent kind: extra args to start fresh, args to resume a session, and whether the
 * agent loads the ATF skill natively. `{skill}` and `{session}` are substituted.
 * Kinds without `resume` always start fresh (from checkpoint + task history).
 * `prompt`: how the kind takes its first prompt on the command line (`{prompt}`), for
 * backends that start the agent with it (sessions); herdr types it in once it is ready.
 * `bin`: the command that starts it (default: the kind's name), for backends that start
 * it themselves (sessions; herdr knows its kinds).
 */
export const AGENT_KINDS = {
  // coordinator: extra args for the plan's coordinator only (the wake extension: it waits
  // for the plan in the background, so pi is idle and promptable while nothing needs it)
  // agent: extra args for subagents only (the live extension: what they run and wait for, §14)
  // model / thinking: the flags for the plan's or the config's model and thinking level
  // (docs/harness-settings-design.md); levels: the thinking levels the harness takes
  // agentDef: how it runs a named agent definition (`{agent}`; the harness resolves the name);
  // pi: 'convert' (ATF resolves pi's definitions and converts them, src/agents.mjs)
  pi: { agentDef: 'convert', start: ['--skill', '{skill}'], resume: ['--session', '{session}', '--skill', '{skill}'], coordinator: ['-e', '{wake}'], agent: ['-e', '{live}'], prompt: ['{prompt}'], nativeSkill: true, model: ['--model', '{model}'], thinking: ['--thinking', '{thinking}'], levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  claude: { agentDef: ['--agent', '{agent}'], start: [], resume: ['--resume', '{session}'], prompt: ['{prompt}'], model: ['--model', '{model}'], thinking: ['--effort', '{thinking}'], levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // GitHub Copilot CLI: ATF picks the session id ({newsession}) and records it. The
  // coordinator is woken by the ATF Copilot extension (atf-copilot install), which reads
  // ATF_WAKE from the environment (wakeEnv): an extension cannot set the agent's env.
  // mode / modes (the first is the default) and allowAll: modeArgs below.
  copilot: { agentDef: ['--agent', '{agent}'], start: ['--experimental', '--session-id', '{newsession}'], resume: ['--experimental', '--resume', '{session}'], prompt: ['-i', '{prompt}'], wakeEnv: true, nativeSkill: true, mode: ['--mode', '{mode}'], modes: ['interactive', 'autopilot'], allowAll: ['--allow-all'], model: ['--model', '{model}'], thinking: ['--reasoning-effort', '{thinking}'], levels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  codex: { start: [], resume: ['resume', '{session}'], prompt: ['{prompt}'], model: ['-m', '{model}'], thinking: ['-c', 'model_reasoning_effort={thinking}'], levels: ['minimal', 'low', 'medium', 'high'] },
  // opencode 2: a server of its own (--standalone), so that the ATF plugin and the agent's
  // commands have this agent's environment, not the one of the server all opencodes share. The
  // plugin (live view; the coordinator's wake, which reads ATF_WAKE: wakeEnv) and the model come
  // through its config env, the agent definition through the plugin (ATF_OPENCODE_AGENT): no
  // flags for them. ATF picks the session id (sessionPrefix), as for Copilot. opencode 1: below.
  opencode: { agentDef: [], start: ['--standalone', '--session', '{newsession}'], resume: ['--standalone', '--session', '{session}'], sessionPrefix: 'ses_', env: { OPENCODE_CONFIG_CONTENT: '{opencodeConfig}', ATF_OPENCODE_CONFIG: '{ownOpencodeConfig}', ATF_OPENCODE_AGENT: '{agent}' }, prompt: ['--prompt', '{prompt}'], wakeEnv: true, nativeSkill: true, model: [] },
};

// opencode 1 (until 1.19): its own flags for the agent and the model, its own plugin format;
// session ids are its own, not known at start: agents start fresh from the task's checkpoint
const OPENCODE_1 = { agentDef: ['--agent', '{agent}'], start: [], env: { OPENCODE_CONFIG_CONTENT: '{opencode1Config}', ATF_OPENCODE_CONFIG: '{ownOpencodeConfig}' }, prompt: ['--prompt', '{prompt}'], wakeEnv: true, nativeSkill: true, model: ['--model', '{model}'] };
/** Is the installed opencode a version 1? (`1.19.6`; version 2 says `opencode v2.4.6`) */
function opencode1() {
  const r = spawnSync('opencode', ['--version'], { encoding: 'utf8', timeout: 5000 });
  return /^(?:opencode )?v?1\./m.test(r.stdout || '');
}

export function agentKinds(backend) {
  return { ...AGENT_KINDS, ...(backend.config().agents || {}) };
}
/** How to start `kind`: your config's, else ATF's (for the opencode installed); undefined: unknown. */
export function kindConfig(backend, kind) {
  const own = backend.config().agents?.[kind];
  return own || (kind === 'opencode' && opencode1() ? OPENCODE_1 : AGENT_KINDS[kind]);
}
const defaultKind = (backend, root = null) => process.env.ATF_AGENT_KIND || launcherConfig(backend, root).agent_kind || 'pi';

/**
 * The launcher's config (the session daemon's [sessions], herdr's plugin config) with the
 * project's [harness] over it (<root>/config.toml, docs/harness-settings-design.md): its
 * agent_kind, and per harness its coordinator / agent settings (field by field) and model
 * menu (entry by entry). Without a project: the launcher's as it is.
 */
export function launcherConfig(backend, root = null) {
  const cfg = backend.config() || {};
  const proj = root ? readConfigFile(root).data?.harness : null;
  if (!proj || typeof proj !== 'object') return cfg;
  const out = { ...cfg };
  if (typeof proj.agent_kind === 'string' && proj.agent_kind) out.agent_kind = proj.agent_kind;
  for (const [kind, v] of Object.entries(proj)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const c = cfg[kind] || {};
    out[kind] = { ...c };
    for (const role of ['coordinator', 'agent']) if (v[role]) out[kind][role] = { ...(c[role] || {}), ...v[role] };
    if (v.models) out[kind].models = { ...(c.models || {}), ...v.models };
  }
  return out;
}

// ---------- harness settings: model and thinking level (docs/harness-settings-design.md) ----------
/**
 * The model and thinking level for `role` ('coordinator' | 'agent') when `kind` runs a
 * plan's agent: `over` (a task's choice), else the plan's (`s.harness`, for that kind only:
 * model ids are a harness's own), else the launcher's config ([sessions.<kind>], herdr:
 * [<kind>]). Returns {model, thinking, from}.
 */
export function harnessSettings(backend, s, kind, role, over = {}, root = null) {
  const plan = s?.harness?.kind === kind ? s.harness[role] || {} : {};
  const cfg = (launcherConfig(backend, root)?.[kind] || {})[role] || {};
  const pick = (k) => (over[k] ? [over[k], 'task'] : plan[k] ? [plan[k], 'plan'] : cfg[k] ? [cfg[k], 'config'] : [null, null]);
  const [model, mFrom] = pick('model');
  const [thinking, tFrom] = pick('thinking');
  return { model, thinking, from: { model: mFrom, thinking: tFrom } };
}

/** A harness's arguments for a model and thinking level (none set: none); `say` gets notes. */
export function harnessArgs(kindCfg, kind, { model, thinking }, say = (m) => process.stderr.write(`atf: note: ${m}\n`)) {
  const out = [];
  if (model) {
    if (kindCfg.model) out.push(...kindCfg.model.map((a) => a.replace('{model}', model)));
    else say(`${kind} takes no model setting: "${model}" is not passed`);
  }
  if (thinking) {
    if (kindCfg.levels && !kindCfg.levels.includes(thinking)) throw new Error(`thinking level "${thinking}" is not one ${kind} takes (${kindCfg.levels.join(', ')})`);
    if (kindCfg.thinking) out.push(...kindCfg.thinking.map((a) => a.replace('{thinking}', thinking)));
    else say(`${kind} takes no thinking level: "${thinking}" is not passed`);
  }
  return out;
}

/**
 * A harness's arguments for the mode it runs in and for allowing everything (Copilot), from
 * your config's [sessions.<kind>] (herdr: [<kind>]) coordinator / agent: {mode, allow_all}.
 * The mode is always passed: the harness's own default may be one that opens with a
 * question (Copilot's autopilot asks for the permission policy, and reports idle meanwhile),
 * which nobody answers for an agent. Autopilot therefore needs allow_all. `cfg` is the
 * launcher's own, never the project's: a repository must not switch approvals off.
 */
export function modeArgs(kindCfg, kind, { mode, allow_all } = {}, say = (m) => process.stderr.write(`atf: note: ${m}\n`)) {
  const out = [];
  const all = allow_all === true && !!kindCfg.allowAll;
  if (kindCfg.mode) {
    const dflt = kindCfg.modes[0];
    let m = mode || dflt;
    if (!kindCfg.modes.includes(m)) say(`${kind}: unknown mode "${m}" (${kindCfg.modes.join(', ')}): ${dflt}`), (m = dflt);
    if (m === 'autopilot' && !all) say(`${kind}: autopilot needs allow_all = true (it would stop at a question first): ${dflt}`), (m = dflt);
    out.push(...kindCfg.mode.map((a) => a.replace('{mode}', m)));
  }
  if (all) out.push(...kindCfg.allowAll);
  return out;
}

/** The models the coordinator chooses from for `kind`: [sessions.<kind>.models] (herdr: [<kind>.models]), name -> {model, thinking, use}. */
export const modelMenu = (cfg, kind) => cfg?.[kind]?.models || {};

/**
 * A choice from `kind`'s menu: a menu name and/or a thinking level -> {model, thinking}
 * (the entry's thinking level unless one is given). Names not on the menu and levels the
 * harness does not take are refused.
 */
export function menuChoice(cfg, kind, name, thinking, kindCfg = AGENT_KINDS[kind] || {}) {
  const menu = modelMenu(cfg, kind);
  let model = null;
  let level = thinking || null;
  if (name) {
    const e = menu[name];
    if (!e?.model) throw new Error(`"${name}" is not on ${kind}'s model menu (${Object.keys(menu).join(', ') || `it has none: [sessions.${kind}.models] in ~/.config/atf/config.toml`}; see atf models)`);
    model = e.model;
    level = level || e.thinking || null;
  }
  if (level && kindCfg.levels && !kindCfg.levels.includes(level)) throw new Error(`thinking level "${level}" is not one ${kind} takes (${kindCfg.levels.join(', ')})`);
  return { model, thinking: level };
}

/** The plan's harness, if it names one: what starts its coordinator and agents. */
const planKind = (s) => s?.harness?.kind || null;

export const lifecycle = (backend) => process.env.ATF_LIFECYCLE_MODE || backend.config().lifecycle || 'ephemeral';
const GRACE_MS = 15_000; // idle this long (with nothing in progress) before an agent ATF launched is closed

/**
 * Which backend starts agents here: $ATF_BACKEND (set by the launcher for the agents it
 * starts), else herdr when inside herdr, else ATF's session daemon when it runs
 * (`sessionsUp`), else none (the harness's own subagents through `atf dispatch`).
 */
export function backendName(env = process.env, sessionsUp = () => false) {
  if (env.ATF_BACKEND) return env.ATF_BACKEND;
  if (env.HERDR_ENV === '1') return 'herdr';
  if (sessionsUp()) return 'sessions';
  return null;
}

// ---------- backend state: registry, nudges ----------
const readJson = (backend, f, d = {}) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(backend.stateDir(), f), 'utf8'));
  } catch {
    return d;
  }
};
const writeJson = (backend, f, v) => {
  const p = path.join(backend.stateDir(), f);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  fs.renameSync(tmp, p); // atomic: readers never see a half-written file
};
/** Agents launched by ATF (only these are ever closed or relaunched automatically). */
export const regKey = (root, name) => `${root}#${name}`;
export const readRegistry = (backend) => readJson(backend, 'agents.json');
/**
 * Read-modify-write of the agent registry under a lock, with a fresh read: parallel
 * spawns and sweeps each change their own entries without overwriting each other's.
 */
export function updateRegistry(backend, fn) {
  const lock = path.join(backend.stateDir(), 'agents.lock');
  const t0 = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { recursive: true, force: true });
      } catch {}
      if (Date.now() - t0 > 10_000) break; // give up waiting rather than block an agent
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const reg = readRegistry(backend);
    fn(reg);
    writeJson(backend, 'agents.json', reg);
    return reg;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
/** A registry entry made by another instance of the backend (another herdr server). */
const foreign = (backend, rec) => !!(rec?.socket && backend.socket() && rec.socket !== backend.socket());
const launcherActor = (backend) => ({ id: `atf-${backend.name}`, role: 'launcher', harness: backend.name });

// ---------- arguments ----------
const withoutSkill = (list) => (skillInstalled() ? list.filter((a, i) => a !== '{skill}' && list[i + 1] !== '{skill}') : list);

const note = (m) => process.stderr.write(`atf: note: ${m}\n`);

/**
 * The arguments of an agent definition and of the model and thinking level for `role`.
 * Copilot, Claude Code, opencode: `--agent NAME`, the harness resolves it; pi: ATF converts
 * its definition (src/agents.mjs). The model: the task's choice (`over`), else the
 * definition's own, else the plan's, the config's (docs/harness-settings-design.md).
 */
function runArgs(backend, s, kind, kindCfg, role, agent, cwd, over = {}, root = null) {
  const set = harnessSettings(backend, s, kind, role, over, root);
  const taskModel = set.from.model === 'task';
  let defArgs = [];
  if (agent) {
    const how = kindCfg.agentDef;
    if (!how) throw new Error(`${kind} takes no agent definitions ("${agent}")`);
    const def = resolveAgentDef(agent, cwd, how === 'convert' ? 'pi' : kind);
    if (how === 'convert') {
      if (!def) throw new Error(`unknown agent definition "${agent}" (see \`atf agents --kind ${kind}\`)`);
      const r = piArgsForAgent(def, backend.stateDir(), { model: !taskModel });
      r.notes.forEach(note);
      defArgs = r.args;
    } else {
      if (!def) note(`agent definition "${agent}" is not in ${kind}'s usual places (atf agents --kind ${kind}); passed on: ${kind} resolves it`);
      defArgs = how.map((a) => a.replace('{agent}', agent));
    }
    if (def?.model && !taskModel) set.model = null; // the definition's own model decides
  }
  const own = backend.config()?.[kind]?.[role];
  return { args: [...modeArgs(kindCfg, kind, own), ...harnessArgs(kindCfg, kind, set), ...defArgs], model: set.model, thinking: set.thinking };
}

/** A session id ATF picks: a UUID, or what the kind takes (`sessionPrefix`: opencode's ses_…). */
const newSessionId = (kindCfg) => (kindCfg.sessionPrefix ? kindCfg.sessionPrefix + crypto.randomUUID().replaceAll('-', '') : crypto.randomUUID());

/** Fill a kind's placeholders. */
const fill = (list, vals) => list.map((a) => a.replace(/\{(skill|session|newsession|wake|live)\}/g, (_, k) => vals[k] ?? ''));

/** The base environment of an agent ATF starts. */
// (ATF_FOCUS: a coordinator's own; its agents, started from its shell, do not inherit it)
const agentEnv = (backend, root, extra) => ({ ATF_DIR: root, ATF_HARNESS: backend.name, ATF_BACKEND: backend.name, ATF_FOCUS: '', PATH: `${ATF_BIN}:${process.env.PATH}`, ...extra });

// ---------- launching ----------
/** An opened agent's first prompt: the backend starts it with it (sessions), or it is typed in (herdr). */
const firstPrompt = (backend, handle, text) => (backend.begin ? backend.begin(handle, text) : text ? backend.prompt(handle, text) : true);

/**
 * What `spawn <task>` starts, checked: the task, its agent definition and the agent's
 * name (--name, else the assignee, else <agent>-T3 / w-T3). Throws when it cannot start.
 */
export function spawnTarget(s, taskArg, { name, agent, early = false } = {}) {
  const t = s.tasks[taskArg];
  if (!t) throw new Error(`unknown task ${taskArg}`);
  const eff = t.rollup_status ?? t.status;
  if (['done', 'cancelled'].includes(eff)) throw new Error(`${t.id} is already ${eff}`);
  // a parent task is a work package: the agent owns the whole subtree and works through it
  if (!t.children.length && t.status === 'todo' && !t.ready && !early) throw new Error(`${t.id} is not ready (waits on ${t.waiting_on.join(', ')}); --early starts it anyway for work that does not need them yet`);
  const agentName = agent || t.agent || [...t.path].reverse().map((id) => s.tasks[id].agent).find(Boolean) || null;
  const n = (name || t.assignee || (agentName ? `${agentName}-${t.id}` : `w-${t.id}`))
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^[^a-z]+/, 'w-')
    .slice(0, 32);
  return { t, name: n, agent: agentName };
}

export function recordSession(backend, root, planId, taskIds, name, kind, handle = null, known = null) {
  // the harness's session reference (by handle when known: names repeat across projects),
  // else the one ATF chose at launch ({newsession})
  const seen = backend.sessionRef(handle || name, root);
  if (seen === false) return null; // that agent works in another project
  const ref = seen || known;
  if (!ref || !taskIds.length) return null;
  const state = loadPlan(root, planId);
  const fresh = taskIds.filter((id) => state.tasks[id] && state.tasks[id].sessions[name]?.ref !== ref);
  if (fresh.length) transact(root, planId, launcherActor(backend), () => fresh.map((id) => ({ type: 'task.session', task: id, data: { ref, kind, actor: name } })));
  return ref;
}

/**
 * Start an agent for `taskId` (a leaf or a work package). Mode comes from ATF's
 * launchPlan unless forced. `place` is the backend's placement (herdr: refPane,
 * direction, workspace, placement). Returns {name, pane, mode, kind, agent, leaf, reason}.
 */
export function launchAgent({ backend, root, planId, taskId, name, kind, agent, model, thinking, early = false, place = {}, force, extraArgs = [], assign = true }) {
  const s = loadPlan(root, planId);
  const target = s.tasks[taskId];
  if (!target) throw new Error(`unknown task ${taskId}`);
  // one agent per owner at a time: a running one continues with its work (it finishes,
  // then the coordinator starts the next)
  const running = backend.agents(root).get(name);
  if (running) throw new Error(`agent "${name}" is still running (${running.handle}, ${running.status}); wait until it ends, or pass another --name`);
  kind = kind || planKind(s) || defaultKind(backend, root);
  const kindCfg = kindConfig(backend, kind) || { start: [] };
  const isPackage = target.children.length > 0;
  // the leaf the agent starts on: the task itself, or the next ready leaf of the package
  const leaf = isPackage
    ? s.order.map((id) => s.tasks[id]).find((t) => !t.children.length && t.path.includes(target.id) && (t.ready || t.can_resume || t.answered)) || target
    : target;
  // agent definition: explicit, else the task's, else its work package's
  agent = agent || leaf.agent || target.agent || [...leaf.path].reverse().map((id) => s.tasks[id].agent).find(Boolean) || null;
  const lp = launchPlan(s, leaf.id, name);
  let mode = force || lp.mode;
  if (mode === 'resume' && !lp.session && !force) mode = 'fresh';
  const session = lp.session?.ref;
  if (mode === 'resume' && (!kindCfg.resume || !session)) mode = 'fresh'; // agent kind can't resume: fresh + checkpoint
  if (mode === 'resume' && lp.session?.kind && lp.session.kind !== kind && !force) mode = 'fresh'; // another harness's session
  // the coordinator's model choice: given now (recorded on the task), else the task's, its package's
  let over = {};
  const chosen = model || thinking;
  if (chosen) over = menuChoice(launcherConfig(backend, root), kind, model, thinking, kindCfg);
  else {
    const pick = (k) => leaf[k] || target[k] || null;
    try {
      over = menuChoice(launcherConfig(backend, root), kind, pick('model'), pick('thinking'), kindCfg);
    } catch (e) {
      note(`${leaf.id}: ${e.message}; the plan's or the config's setting is used`);
    }
  }
  // where it works: its task's directory (the nearest up the tree; made here first when this
  // devpod lacks it: refused when a repository has no clone here), else the project folder
  const ws = ensureWorkspace(root, planId, s, leaf.id);
  let cwd = path.dirname(root);
  if (ws) {
    for (const m of ws.made) note(`${ws.task}'s directory made on this devpod: ${m.name} from ${m.how}`);
    if (fs.existsSync(ws.dir)) cwd = ws.dir;
  } else if (s.task_dirs) note(`${target.id} has no task directory: its agent starts in the project folder. If it changes code: atf workspace ${target.id} --repo <repository>`);
  const run = runArgs(backend, s, kind, kindCfg, 'agent', agent, cwd, over, root);

  const env = agentEnv(backend, root, { ATF_PLAN: planId, ATF_ACTOR: name, ATF_ROLE: 'subagent', ATF_LIFECYCLE: lifecycle(backend), ...kindEnv(kindCfg, { model: run.model, agent }) });
  const newSession = newSessionId(kindCfg);
  const kindArgs = [...withoutSkill(mode === 'resume' ? kindCfg.resume : kindCfg.start || []), ...(kindCfg.agent || [])];
  const known = mode === 'resume' ? session : kindArgs.includes('{newsession}') ? newSession : null;
  const args = [...fill(kindArgs, { skill: SKILL_DIR, session, newsession: newSession, live: LIVE_EXT }), ...run.args, ...extraArgs];
  const opened = backend.open({ role: 'subagent', name, label: name, kind, kindCfg, model: run.model, thinking: run.thinking, args, env, cwd, root, task: target.id, place });
  // register before anything writes to the plan: hooks fired by the assignment below
  // must already know this agent was just launched (no duplicate kickoff nudge)
  updateRegistry(backend, (reg) => {
    reg[regKey(root, name)] = { name, kind, agent, root, plan: planId, task: target.id, pane: opened.handle, workspace: opened.workspace ?? null, socket: backend.socket(), launchedAt: Date.now(), idleSince: null, session: known };
  });
  if (chosen && (target.model !== (model || null) || target.thinking !== (thinking || null)))
    transact(root, planId, { ...resolveActor(), role: 'coordinator' }, () => [{ type: 'task.updated', task: target.id, data: { model: model || null, thinking: thinking || null } }]);
  if (assign && target.assignee !== name && !(target.owner === name && !isPackage)) {
    // write as whoever called spawn, with the same identity the atf CLI uses for them
    // (ATF_ACTOR, else the user name), so the coordinator appears under one name
    transact(root, planId, { ...resolveActor(), role: 'coordinator' }, () => [{ type: 'task.assigned', task: target.id, data: { assignee: name } }]);
  }
  const fresh = loadPlan(root, planId);
  firstPrompt(backend, opened.handle, buildPrompt({ s: fresh, t: fresh.tasks[leaf.id], name, mode, pkg: isPackage ? fresh.tasks[target.id] : null, kindCfg, early, dir: cwd !== path.dirname(root) ? cwd : null }));
  // file the session on what was spawned (the package or the task), not on a guess of
  // which leaf the agent will pick: leaves get it when the agent works on them (hook)
  recordSession(backend, root, planId, [target.id], name, kind, opened.handle, known);
  return { name, pane: opened.handle, mode, kind, agent, model: over.model || null, thinking: over.thinking || null, leaf: leaf.id, reason: lp.reason };
}

// ---------- the coordinator ----------
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The running agent of the plan's coordinator, if any. */
function runningCoordinator(backend, root, s, name) {
  const agents = backend.agents(root);
  const actor = s.actors[name];
  return actor && backend.local(actor) ? backend.find(s, actor, agents) : agents.get(name) || null;
}

/**
 * Start (or resume) the coordinator of a plan (SPEC §12.6). By default the plan's recorded
 * coordinator session is resumed; `fresh` starts a new session, and a coordinator that is
 * still running is first asked for a plan checkpoint, then replaced. `place` is the
 * backend's (herdr: workspace, inPlaceOf, reusePane). Returns {name, hname, pane, mode,
 * created, leftover}; mode 'running' if one runs already (nothing started).
 */
export function launchCoordinator({ backend, root, planId, fresh = false, kind, agent, model, thinking, handoffMs = 180_000, say = () => {}, dryRun = false, place = {}, prompt = null, focus = null }) {
  let s = loadPlan(root, planId);
  // a focus (docs/team-plans.md, A coordinator's focus): a coordinator of its own for that
  // task, as for a plan today; a shared plan's: the person's to hold (nobody's: taken now)
  const ft = focus ? s.tasks[focus] ?? null : null;
  if (focus && !ft) throw new Error(`no task ${focus} in this plan`);
  if (ft && TERMINAL.has(ft.status)) throw new Error(`${ft.id} is already ${ft.status}`);
  const me = currentPerson(root)?.email ?? null;
  if (ft && s.shared && ft.holder && ft.holder !== me) throw new Error(`${ft.id} is ${ft.holder.split('@')[0]}'s: only their coordinator works on it (take it over first)`);
  const name = ft ? focusCoordinator(s, root, ft.id) : coordinatorFor(s, root);
  // the task's directory: made here first when this devpod lacks it (its agents start there)
  if (ft && !dryRun) {
    const ws = ensureWorkspace(root, planId, s, ft.id);
    for (const m of ws?.made ?? []) say(`${ws.task}'s directory made on this devpod: ${m.name} from ${m.how}`);
  }
  if (ft && s.shared && !ft.holder && !dryRun) {
    if (!me) throw new Error('ATF does not know who you are (git user.email): a shared plan\'s task is taken by a person');
    // with its parts nobody holds: coordinating it is running all of it
    const held = holdWithParts(s, ft.id, me);
    transact(root, planId, { id: HUMAN, role: 'human' }, () => held.events);
    say(`${ft.id} is yours now${partsSaid(held)}`);
    s = loadPlan(root, planId);
  }
  const ses = ft ? s.sessions?.[name] ?? null : s.session;
  const checkpointSeq = (x) => (ft ? x.tasks[ft.id]?.checkpoint?.seq : x.checkpoint?.seq) ?? 0;
  const prev = readRegistry(backend)[regKey(root, name)];
  kind = kind || planKind(s) || (prev?.plan === planId && prev?.kind) || defaultKind(backend, root);
  // the agent definition it ran with last time, unless another is asked for (none: '')
  agent = agent ?? (prev?.plan === planId ? prev.agent : null) ?? null;
  const kindCfg = kindConfig(backend, kind) || { start: [] };
  let running = runningCoordinator(backend, root, s, name);
  // the backend decides where it goes (herdr: the plan's workspace, a pane left over)
  const where = backend.coordinatorPlace ? backend.coordinatorPlace({ root, planId, s, name, prev, running, place }) : { running };
  running = where.running;
  // (a session of another harness is not resumed: fresh, from the checkpoint)
  const mode = !fresh && ses?.ref && kindCfg.resume && (!ses.kind || ses.kind === kind) ? 'resume' : 'fresh';
  // model / thinking: this start's own (the cockpit's), else the plan's, the config's
  const run = runArgs(backend, s, kind, kindCfg, 'coordinator', agent, path.dirname(root), { model, thinking }, root);
  if (dryRun) return { name, pane: running?.handle ?? null, mode: running && !fresh ? 'running' : mode, session: mode === 'resume' ? ses.ref : null, leftover: where.leftover ?? null };
  if (running) {
    if (!fresh) return { name, pane: running.handle, mode: 'running' };
    where.workspace = running.workspace || where.workspace;
    // hand over: interrupt it (it may sit in `atf wait`), ask for the plan checkpoint, replace it
    const before = checkpointSeq(s);
    if (running.status === 'working') backend.interrupt(running.handle), sleepMs(1500);
    backend.prompt(running.handle, `[ATF] A new coordinator session takes over ${ft ? `${ft.id} "${ft.title}" of plan` : 'plan'} "${s.title}" (--plan ${s.id}). Write the handoff now: \`atf plan checkpoint --plan ${s.id} "<where ${ft ? 'the task' : 'the plan'} stands, what you are waiting for, what comes next, decisions not yet in the documents>"\`, then end your turn.`);
    say(`asked ${name} for a plan checkpoint…`);
    let got = false;
    for (const t0 = Date.now(); Date.now() - t0 < handoffMs; sleepMs(1000))
      if (checkpointSeq(loadPlan(root, planId)) > before) {
        got = true;
        break;
      }
    if (!got) say(`warning: ${name} wrote no checkpoint within ${Math.round(handoffMs / 1000)} s; the new session starts from the last one${checkpointSeq(s) ? '' : ' (there is none)'}`);
    sleepMs(2000); // let it end its turn
    backend.close(running.handle);
  }
  // clones made in the plan's folder behind ATF's back: the plan's from now (src/planrepos.mjs)
  for (const t of takeInFoundQuietly(root, planId, { ...resolveActor(), role: 'coordinator' })) say(`taken in: ${t.name}, found cloned into ${t.at}/ (atf plan repo hand-over ${t.at} gives it to the shared clone)`);
  const env = agentEnv(backend, root, { ATF_PLAN: planId, ATF_ACTOR: name, ATF_ROLE: 'coordinator', ATF_AGENT_KIND: kind, ...(ft ? { ATF_FOCUS: ft.id } : {}), ...kindEnv(kindCfg, { model: run.model, agent }) }); // its agents: in its harness when the plan names none
  // a harness whose wake extension cannot set the agent's env (Copilot): the arm file is set here
  if (kindCfg.wakeEnv) env.ATF_WAKE = path.join(backend.stateDir(), `wake-${planId}.json`);
  // agent names are unique per backend instance: another project may have a "coordinator"
  const hname = backend.nameTaken(name) ? `${name}-${s.id.slice(-4)}` : name;
  const newSession = newSessionId(kindCfg);
  const kindArgs = [...withoutSkill(mode === 'resume' ? kindCfg.resume : kindCfg.start || []), ...(kindCfg.coordinator || [])];
  const args = [...fill(kindArgs, { skill: SKILL_DIR, session: mode === 'resume' ? ses.ref : '', newsession: newSession, wake: WAKE_EXT }), ...run.args];
  const opened = backend.open({ role: 'coordinator', name: hname, actor: name, label: ft ? `${ft.id}: ${ft.title}` : `plan: ${s.title}`, kind, kindCfg, model: run.model, thinking: run.thinking, args, env, cwd: path.dirname(root), root, place: where, ...(ft ? { focus: ft.id } : {}) });
  updateRegistry(backend, (reg) => {
    reg[regKey(root, name)] = { name: hname, actor: name, role: 'coordinator', kind, agent: agent || null, root, plan: planId, ...(ft ? { focus: ft.id } : {}), pane: opened.handle, workspace: opened.workspace ?? null, socket: backend.socket(), launchedAt: Date.now() };
  });
  firstPrompt(backend, opened.handle, prompt ?? coordinatorPrompt(s, mode, name, me, ft?.id ?? null));
  // its session: what resuming it starts next time (the plan's, or its focus's)
  const ref = backend.sessionRef(opened.handle, root) || (kindArgs.includes('{newsession}') ? newSession : null);
  if (ref && ref !== ses?.ref) transact(root, planId, launcherActor(backend), () => [{ type: 'plan.session', data: { ref, kind, actor: name, ...(ft ? { focus: ft.id } : {}) } }]);
  return { name, hname, pane: opened.handle, mode, created: opened.created ?? null, leftover: where.inPlaceOf === where.leftover ? null : where.leftover ?? null };
}

/**
 * The name of this person's coordinator of plan `s`: the plan's, or in a shared plan whose
 * coordinator is another person's, one of their own (hannibal-greg: docs/team-plans.md, each
 * person has their own coordinator).
 */
export function coordinatorFor(s, root) {
  return baseCoordinator(s, root);
}

/** The name of this person's coordinator of task `taskId` (its focus): hannibal-t3, hannibal-greg-t3.1. */
export function focusCoordinator(s, root, taskId) {
  return `${baseCoordinator(s, root)}-${String(taskId).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

function baseCoordinator(s, root) {
  const theirs = s.coordinator ? s.actors?.[s.coordinator]?.person : null;
  const me = currentPerson(root)?.email;
  if (!s.coordinator) return coordinatorName();
  if (!s.shared || !theirs || !me || theirs === me) return s.coordinator;
  return `${coordinatorName()}-${me.split('@')[0].replace(/[^a-z0-9_-]/g, '').slice(0, 16) || 'you'}`;
}

/**
 * A coordinator for a project without a plan yet: it starts the design discussion with
 * the human and creates the plan itself (`atf plan new`); the hook then ties that plan to
 * this coordinator (linkNewPlan). `place` is the backend's (herdr: {pane} to start in).
 */
export function launchNewCoordinator({ backend, root, place = {}, kind, agent, model, thinking, prompt = null }) {
  const name = coordinatorName();
  kind = kind || defaultKind(backend, root);
  const kindCfg = kindConfig(backend, kind) || { start: [] };
  const newSession = newSessionId(kindCfg);
  const kindArgs = withoutSkill([...(kindCfg.start || []), ...(kindCfg.coordinator || [])]);
  const run = runArgs(backend, null, kind, kindCfg, 'coordinator', agent, path.dirname(root), { model, thinking }, root);
  const args = [...fill(kindArgs, { skill: SKILL_DIR, newsession: newSession, wake: WAKE_EXT }), ...run.args];
  const hname = backend.nameTaken(name) ? `${name}-${crypto.randomUUID().slice(0, 4)}` : name;
  const env = newCoordinatorEnv(backend, root, kind, { model: run.model, agent });
  // as a plan's coordinator (launchCoordinator): its arm file, which its `atf wait` arms with
  // the plan it creates (a harness whose extension cannot set the agent's env: Copilot)
  if (kindCfg.wakeEnv) env.ATF_WAKE = path.join(backend.stateDir(), `wake-new-${newSession}.json`);
  const opened = backend.open({ role: 'new', name: hname, actor: name, label: 'new plan', kind, kindCfg, model: run.model, thinking: run.thinking, args, env, cwd: path.dirname(root), root, place });
  updateRegistry(backend, (reg) => {
    reg[regKey(root, name)] = { name: hname, actor: name, role: 'coordinator', kind, agent: agent || null, root, plan: null, pane: opened.handle, workspace: opened.workspace ?? null, socket: backend.socket(), launchedAt: Date.now(), session: kindArgs.includes('{newsession}') ? newSession : null };
  });
  firstPrompt(backend, opened.handle, prompt);
  return { name, hname, pane: opened.handle, kind };
}

/**
 * Its environment: a coordinator of whatever plan it creates in `root`. ATF_AGENT_KIND: its
 * harness, so the plan it creates is one (`atf plan new`) and its agents run in it.
 */
export const newCoordinatorEnv = (backend, root, kind, run = {}) => {
  kind = kind || defaultKind(backend, root);
  run = { model: harnessSettings(backend, null, kind, 'coordinator', {}, root).model, ...run };
  const kindCfg = kindConfig(backend, kind) || {};
  return agentEnv(backend, root, { ATF_ACTOR: coordinatorName(), ATF_ROLE: 'coordinator', ATF_AGENT_KIND: kind, ...kindEnv(kindCfg, run) });
};

/**
 * A plan was created (from the hook): the coordinator ATF started for the project
 * without a plan (launchNewCoordinator) is now this plan's: its record and the plan's
 * session, so resuming, a sweep and a restore find it.
 */
export function linkNewPlan(backend, root, planId, events) {
  const created = events.find((e) => e.type === 'plan.created');
  if (!created) return;
  const key = regKey(root, created.actor?.id);
  const rec = readRegistry(backend)[key];
  if (!rec || rec.role !== 'coordinator' || rec.plan) return;
  updateRegistry(backend, (reg) => {
    if (reg[key] && !reg[key].plan) reg[key].plan = planId;
  });
  const ref = (rec.pane && backend.sessionRef(rec.pane, root)) || rec.session || null;
  if (ref) transact(root, planId, launcherActor(backend), () => [{ type: 'plan.session', data: { ref, kind: rec.kind, actor: rec.actor } }]);
}

/**
 * Called from the ATF hook for each write: when an agent ATF launched changes the status
 * of a task (starts, blocks, submits, finishes it), file its session on that task, so a
 * later relaunch of that task resumes the session that actually worked on it.
 */
export function recordSessionsForEvents(backend, root, planId, events) {
  const reg = readRegistry(backend);
  const byActor = new Map();
  // a coordinator ATF started: keep the plan's session current (resuming the plan uses it)
  const coordRec = Object.values(reg).find((r) => r.role === 'coordinator' && r.root === root && r.plan === planId && events.some((e) => e.actor?.id === r.actor));
  if (coordRec && coordRec.pane && !foreign(backend, coordRec)) {
    const ref = backend.sessionRef(coordRec.pane, root);
    if (ref && loadPlan(root, planId).session?.ref !== ref) transact(root, planId, launcherActor(backend), () => [{ type: 'plan.session', data: { ref, kind: coordRec.kind, actor: coordRec.actor } }]);
  }
  for (const e of events) {
    if (reg[regKey(root, e.actor?.id)]?.role === 'coordinator') continue;
    if (e.type !== 'task.status' || !e.task || !e.actor?.id) continue;
    const rec = reg[regKey(root, e.actor.id)];
    if (!rec || foreign(backend, rec)) continue;
    if (!byActor.has(rec)) byActor.set(rec, new Set());
    byActor.get(rec).add(e.task);
  }
  for (const [rec, tasks] of byActor) recordSession(backend, root, planId, [...tasks], rec.name, rec.kind, rec.pane, rec.session);
}

// ---------- lifecycle sweep ----------
/** The prompt that wakes an idle coordinator: what needs it, and how to go on. */
export function nudgeText(s, actor, att, stalled = []) {
  const items = [
    ...att.map((a) =>
      a.reason === 'permission'
        ? `${s.permissions?.[a.permission]?.actor ?? 'an agent'} asks to run ${JSON.stringify(s.permissions?.[a.permission]?.text ?? '?')} (atf permission allow|deny|human ${a.permission})`
        : a.task
          ? `${a.task} ${a.reason} (${s.tasks[a.task]?.title ?? ''})`
          : `plan: ${a.reason}`,
    ),
    ...stalled.map((t) => `${t.id} stalled (its agent ${t.owner} is idle but the task is still in progress)`),
  ].join('; ');
  return `[ATF] Plan "${s.title}" (--plan ${s.id}) needs you: ${items}. Handle these (atf show <id> --plan ${s.id}; spawn agents with atf spawn <id>), then continue with \`atf wait --plan ${s.id}\`.`;
}

// An agent that wrote this recently and is busy is most likely just finishing its turn:
// check again soon instead of at the normal cadence.
const WRAP_UP_MS = 60_000;
const STALL_MS = 90_000; // a subagent idle this long with a task in progress has stalled
const idle = (a) => ['idle', 'done'].includes(a.status);

/**
 * One pass over the plans in `root` (v2: the coordinator decides, SPEC §12):
 *  - subagents ATF launched that are idle with nothing in progress -> after a grace
 *    period: record their session, close them (they finished or blocked)
 *  - an idle coordinator with something to handle (or stalled subagents) -> nudge it,
 *    once per situation
 *  - an active plan without a running coordinator -> logged once (frontends notify)
 * Subagents are never relaunched, resumed or nudged: the coordinator starts new ones.
 * Returns {actions, pending, soon}: pending = sweep again at the normal cadence; soon =
 * the coordinator is about to need a nudge (or another sweep held the lock): in seconds.
 */
export function lifecycleSweep(backend, root, { load = loadPlan } = {}) {
  // one sweep at a time per machine; a concurrent one is skipped (and rescheduled)
  const lock = path.join(backend.stateDir(), 'sweep.lock');
  try {
    fs.mkdirSync(lock);
  } catch {
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs < 120_000) return { actions: [], pending: true, soon: true, busy: true };
      fs.rmSync(lock, { recursive: true, force: true });
      fs.mkdirSync(lock);
    } catch {
      return { actions: [], pending: true, soon: true, busy: true };
    }
  }
  try {
    const res = sweepLocked(backend, root, load);
    if (res.actions.length) fs.appendFileSync(path.join(backend.stateDir(), 'lifecycle.log'), res.actions.map((a) => `${new Date().toISOString()} ${path.basename(path.dirname(root))} ${a}\n`).join(''));
    return res;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

// `load(root, id)`: a plan's state (a long-lived caller passes its cache: src/plancache.mjs)
function sweepLocked(backend, root, load) {
  const actions = [];
  let pending = false;
  let soon = false;
  const reg = readRegistry(backend); // snapshot; changes are written back per entry at the end
  const touched = new Set();
  const nudges = readJson(backend, 'nudges.json');
  const agents = backend.agents(root); // this project's agents only: names repeat across projects
  const now = Date.now();
  const closed = new Set(); // actors closed in this pass (an actor may appear in several plans)

  for (const id of listPlanIds(root)) {
    const s = load(root, id);
    const planOpen = s.status === 'active';
    // a shared plan: this devpod's person's coordinator (docs/team-plans.md), not the plan's first
    const me = s.shared ? currentPerson(root)?.email ?? null : null;
    const first = s.coordinator || Object.values(s.actors).find((a) => a.role === 'coordinator')?.id || null;
    const coordId = me && first && s.actors[first]?.person && s.actors[first].person !== me ? Object.values(s.actors).find((a) => a.role === 'coordinator' && !a.focus && a.person === me)?.id ?? null : first;
    const stalled = [];

    // ---- subagents ATF launched: close the ones that are done
    for (const actor of Object.values(s.actors)) {
      if (!backend.local(actor) || actor.id === coordId || actor.focus || closed.has(actor.id)) continue;
      let rec = reg[regKey(root, actor.id)];
      if (foreign(backend, rec)) rec = undefined;
      if (rec?.role === 'coordinator') continue;
      const agent = backend.find(s, actor, agents);
      if (!agent) continue;
      const working = s.order.some((tid) => s.tasks[tid].owner === actor.id && s.tasks[tid].status === 'in_progress' && !s.tasks[tid].children.length);
      if (rec) touched.add(regKey(root, actor.id));
      if (!idle(agent)) {
        if (rec) (rec.idleSince = null), (pending = true);
        continue;
      }
      if (working) {
        // idle with a task in progress: it stopped without reporting; the coordinator decides
        if (!rec || !rec.idleSince) {
          if (rec) rec.idleSince = now;
          pending = true;
        } else if (now - rec.idleSince > STALL_MS) {
          for (const tid of s.order) if (s.tasks[tid].owner === actor.id && s.tasks[tid].status === 'in_progress' && !s.tasks[tid].children.length) stalled.push(s.tasks[tid]);
        } else pending = true;
        continue;
      }
      // finished, blocked or submitted: it ends; only agents ATF launched are closed
      if (!rec || lifecycle(backend) !== 'ephemeral') continue;
      // idle without having begun: not finished, it waits for something in its terminal (a
      // question its harness opens with); it stays, and is listed under Needs you (attention.mjs)
      if (notBegun(s, actor.id, rec.launchedAt)) {
        rec.idleSince = null;
        pending = true;
        continue;
      }
      if (!rec.idleSince) {
        rec.idleSince = now;
        pending = true;
        continue;
      }
      if (now - rec.idleSince < GRACE_MS) {
        pending = true;
        continue;
      }
      recordSession(backend, root, s.id, workedThisLaunch(s, actor, rec), actor.id, rec.kind, agent.handle, rec.session);
      backend.close(agent.handle);
      rec.pane = null;
      rec.idleSince = null;
      rec.closedAt = now;
      closed.add(actor.id);
      actions.push(`closed ${actor.id} (finished its assignment)`);
    }

    if (!planOpen) continue;
    // ---- the coordinators: the plan's (this person's) and those with a focus (a task each,
    // docs/team-plans.md); one with a focus that is not running is simply not started
    const focused = Object.values(s.actors).filter((a) => a.role === 'coordinator' && a.focus && a.id !== coordId && (!s.shared || a.person === me) && s.tasks[a.focus] && !TERMINAL.has(s.tasks[a.focus].status)).map((a) => a.id);
    for (const cid of [...(coordId ? [coordId] : []), ...focused]) {
    const coord = s.actors[cid];
    if (coord && !backend.local(coord)) continue; // runs elsewhere (another herdr session)
    const agent = coord && backend.find(s, coord, agents);
    const nkey = `${root}#${s.id}#${cid}`;
    if (!agent && cid !== coordId) continue;
    if (!agent) {
      // nobody decides for this plan: the human is notified (frontends: "no-coordinator")
      // and offered to start one. Logged once here.
      const open = s.order.some((tid) => !s.tasks[tid].children.length && !TERMINAL.has(s.tasks[tid].status));
      if (open && nudges[`${nkey}#absent`] !== true) {
        nudges[`${nkey}#absent`] = true;
        actions.push(`no coordinator running for ${s.id}`);
      }
      continue;
    }
    delete nudges[`${nkey}#absent`];
    const att = attentionFor(s, cid, 'coordinator', me);
    const attKey = [...att.map((a) => `${a.task}:${a.reason}${a.permission ? ':' + a.permission : ''}`), ...stalled.map((t) => `${t.id}:stalled`)].join(',');
    if (!attKey) {
      delete nudges[nkey];
      continue;
    }
    // an idle coordinator with a background waiter (the pi extension's `atf wait --new`) is
    // woken by it when something needs it: no nudge on top
    if (hasLiveWaiter(root, s.id, cid)) {
      delete nudges[nkey];
      continue;
    }
    if (!idle(agent)) {
      // busy (e.g. in `atf wait`, which reports it): if it wrote just now it is probably
      // wrapping up its turn, so look again in seconds
      if (nudges[nkey] !== attKey && coord.last_seen && now - Date.parse(coord.last_seen) < WRAP_UP_MS) soon = true;
      pending = true;
      continue;
    }
    if (nudges[nkey] !== attKey && backend.prompt(agent.handle, nudgeText(s, coord, att, stalled))) {
      nudges[nkey] = attKey;
      actions.push(`nudged ${cid}: ${attKey}`);
    }
    }
  }
  updateRegistry(backend, (fresh) => {
    for (const k of touched) {
      if (!fresh[k] || !reg[k]) continue;
      if (fresh[k].launchedAt !== reg[k].launchedAt) continue; // relaunched meanwhile: keep the newer entry
      for (const f of ['idleSince', 'pane', 'closedAt']) fresh[k][f] = reg[k][f];
    }
  });
  writeJson(backend, 'nudges.json', nudges);
  return { actions, pending, soon };
}

/** Leaves this actor changed during its current launch (to file that launch's session on). */
function workedThisLaunch(s, actor, rec) {
  const since = rec?.launchedAt ?? 0;
  return s.order.filter((tid) => {
    const t = s.tasks[tid];
    return t.owner === actor.id && !t.children.length && t.history.some((h) => h.actor === actor.id && Date.parse(h.ts) >= since - 1000);
  });
}
