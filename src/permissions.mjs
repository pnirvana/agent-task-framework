// Permission requests (a harness asks whether its agent may run a command, write a file,
// open a URL) answered through ATF instead of only in the agent's own terminal: the
// cockpit's Needs you, or the coordinator first (`atf permission`). A harness adapter
// (Copilot: adapters/copilot/atf-extension.mjs) writes the request, waits for the answer
// and hands it back to the harness; the harness's own prompt stays open meanwhile, and
// whichever answer comes first counts.
//
// Where requests go: [approvals] route in the project's .atf/config.toml, else in
// ~/.config/atf/config.toml:
//   human        (default) the human, in Needs you (and the terminal, as before)
//   coordinator  the plan's coordinator first: it allows, denies or passes it to the human
//   terminal     not through ATF: only the harness's own prompt
//
// Events: permission.asked {id, task, kind, text, intention, read_only, session, harness, for},
// permission.passed {id, message} (the coordinator hands it to the human),
// permission.answered {id, decision: allow | deny | gone, session (allowed for the session),
// message, source}.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { transact, readConfig, resolveActor, listPlanIds, eventsPath } from './store.mjs';
import { readConfigFile } from './toml.mjs';
import { userConfigDir } from './config.mjs';
import { planCache } from './plancache.mjs';

export const ROUTES = ['human', 'coordinator', 'terminal'];

/** Where this project's permission requests go: the project's setting, else yours, else human. */
export function permissionRoute(root) {
  const pick = (cfg) => (ROUTES.includes(cfg?.approvals?.route) ? cfg.approvals.route : null);
  let project = null;
  let user = null;
  try {
    project = pick(readConfig(root));
  } catch {}
  try {
    user = pick(readConfigFile(userConfigDir()).data);
  } catch {}
  return project ?? user ?? 'human';
}

/**
 * What a harness's request is about, in one line: {kind, text, intention, read_only}.
 * Copilot's: shell {fullCommandText, intention, commands[].readOnly}, write {fileName},
 * read {path}, url {url}, mcp {serverName, toolName}; others by their fields.
 */
export function describeRequest(r = {}) {
  const kind = String(r.kind || 'tool');
  const pick = (...ks) => ks.map((k) => r[k]).find((v) => typeof v === 'string' && v.trim());
  let text;
  if (kind === 'shell') text = `$ ${pick('fullCommandText', 'command') ?? '?'}`;
  else if (kind === 'write') text = `write ${pick('fileName', 'path') ?? '?'}`;
  else if (kind === 'read') text = `read ${pick('path', 'fileName') ?? '?'}`;
  else if (kind === 'url') text = `open ${pick('url') ?? '?'}`;
  else if (kind === 'mcp') text = `${pick('serverName') ?? 'mcp'}: ${pick('toolTitle', 'toolName') ?? '?'}`;
  else text = `${kind}: ${pick('fullCommandText', 'toolName', 'fileName', 'path', 'url') ?? JSON.stringify(r).slice(0, 200)}`;
  const readOnly = kind === 'read' || (Array.isArray(r.commands) && r.commands.length > 0 && r.commands.every((c) => c.readOnly));
  return { kind, text: text.slice(0, 2000), intention: pick('intention') ?? null, read_only: readOnly, session: sessionScope(r) };
}

/** The commands a shell request runs (their names: `npm`, `git`). */
export const commandNames = (r = {}) => [...new Set((Array.isArray(r.commands) ? r.commands : []).map((c) => c?.identifier).filter((x) => typeof x === 'string' && x))];

/**
 * What "allow for this session" would allow from now on, in words, or null when the harness
 * offers no such answer for it: `npm` commands, all file changes, an MCP tool.
 */
export function sessionScope(r = {}) {
  if (r.canOfferSessionApproval === false) return null;
  // opencode: what "always" would allow (its patterns: `npm *`)
  if (Array.isArray(r.always)) return r.always.length ? r.always.join(', ') : null;
  const kind = String(r.kind || '');
  if (kind === 'shell') {
    const names = commandNames(r);
    return names.length ? `${names.join(', ')} commands` : null;
  }
  if (kind === 'write') return 'all file changes';
  if (kind === 'mcp' && r.serverName && r.toolName) return `${r.serverName}: ${r.toolTitle || r.toolName}`;
  return null;
}

const agentActor = (id, role) => ({ ...resolveActor({ id }), id, ...(role ? { role } : {}) });

/**
 * Write a request of `actor` (on `task`, may be null) for `forWhom` ('human' | 'coordinator').
 * `req`: the harness's request (describeRequest). Returns its id.
 */
export function askPermission({ root, plan, actor, role = null, task = null, req, forWhom = 'human', harness = null, id = null }) {
  const pid = id || `p${crypto.randomBytes(3).toString('hex')}`;
  const d = describeRequest(req);
  transact(root, plan, agentActor(actor, role), () => [{ type: 'permission.asked', data: { id: pid, task, ...d, harness, for: forWhom === 'coordinator' ? 'coordinator' : 'human' } }]);
  return pid;
}

/**
 * Answer an open request: decision 'allow' | 'deny' | 'gone' (its agent no longer waits).
 * `by`: the actor block that answers; `session`: allowed for the rest of the agent's session
 * (what its `session` names: its harness no longer asks for that). Returns {ok, message}; a
 * request already answered stays as it was.
 */
export function answerPermission(root, plan, id, decision, { by, source = 'atf', message = null, session = false } = {}) {
  if (!['allow', 'deny', 'gone'].includes(decision)) throw new Error(`a decision: allow or deny, not ${decision}`);
  session = !!session && decision === 'allow';
  let res = { ok: true, message: decision === 'allow' ? `${id} allowed${session ? ' for the session' : ''}` : decision === 'deny' ? `${id} denied` : `${id} closed` };
  transact(root, plan, by, (st) => {
    const p = st.permissions?.[id];
    if (!p) return (res = { ok: false, message: `no permission request ${id}` }), [];
    if (p.status !== 'pending') return (res = { ok: false, message: `${id} was already answered (${p.status}${p.answered_by ? ` by ${p.answered_by}` : ''})` }), [];
    if (session && !p.session) return (res = { ok: false, message: `${id} cannot be allowed for the session (its harness offers that only for commands, file changes and MCP tools): allow it once` }), [];
    return [{ type: 'permission.answered', data: { id, decision, source, ...(session ? { session: true } : {}), ...(message ? { message } : {}) } }];
  });
  return res;
}

/** The coordinator hands an open request to the human. */
export function passPermission(root, plan, id, { by, message = null } = {}) {
  let res = { ok: true, message: `${id} passed to the human` };
  transact(root, plan, by, (st) => {
    const p = st.permissions?.[id];
    if (!p) return (res = { ok: false, message: `no permission request ${id}` }), [];
    if (p.status !== 'pending') return (res = { ok: false, message: `${id} was already answered (${p.status})` }), [];
    if (p.for === 'human') return (res = { ok: false, message: `${id} is the human's already` }), [];
    return [{ type: 'permission.passed', data: { id, ...(message ? { message } : {}) } }];
  });
  return res;
}

const plans = planCache();
/**
 * Wait until request `id` is answered: resolves {status: allowed | denied | gone, message,
 * by, source}. Reads only what the plan's log grew by, every `everyMs`. `signal` (an
 * AbortSignal) stops waiting: resolves null.
 */
export function waitPermission(root, plan, id, { everyMs = 400, signal = null } = {}) {
  return new Promise((resolve) => {
    let timer = null;
    const done = (v) => (clearTimeout(timer), signal?.removeEventListener?.('abort', stop), resolve(v));
    const stop = () => done(null);
    if (signal?.aborted) return resolve(null);
    signal?.addEventListener?.('abort', stop);
    const check = () => {
      try {
        const p = plans.get(root, plan).st.permissions?.[id];
        if (p && p.status !== 'pending') return done({ status: p.status, session: !!p.for_session, message: p.message ?? null, by: p.answered_by ?? null, source: p.source ?? null });
      } catch {}
      timer = setTimeout(check, everyMs);
      timer.unref?.(); // what waits on it (a harness's session) keeps the process
    };
    check();
  });
}

/**
 * Where a harness's agent asks from, by its environment (ATF_DIR, ATF_PLAN, ATF_ACTOR,
 * ATF_ROLE): {where() -> {root, plan, actor, role}, coordinator} or null (not in a plan).
 * A coordinator ATF started for a new plan has no ATF_PLAN: the newest plan its actor
 * created since `since` (it creates it in its first turns; found once, kept). Until then
 * `plan` is null: its requests stay in its terminal.
 */
export function harnessWhere(env = process.env, since = Date.now()) {
  const root = env.ATF_DIR;
  const actor = env.ATF_ACTOR;
  if (!root || !actor) return null;
  const coordinator = env.ATF_ROLE === 'coordinator';
  let plan = env.ATF_PLAN || null;
  if (!plan && !coordinator) return null;
  const role = coordinator ? 'coordinator' : env.ATF_ROLE || 'subagent';
  return {
    coordinator,
    where: () => {
      if (!plan) plan = newPlanOf(root, actor, since);
      return { root, plan, actor, role };
    },
  };
}

/** The newest plan in `root` that `actor` created since `since` (a minute's leeway), or null. */
export function newPlanOf(root, actor, since) {
  let best = null;
  for (const id of listPlanIds(root)) {
    try {
      const e = JSON.parse(fs.readFileSync(eventsPath(root, id), 'utf8').split('\n', 1)[0]);
      const ts = Date.parse(e.ts);
      if (e.type === 'plan.created' && e.actor?.id === actor && ts >= since - 60_000 && (!best || ts > best.ts)) best = { id, ts };
    } catch {}
  }
  return best?.id ?? null;
}
