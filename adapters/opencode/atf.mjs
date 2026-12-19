// ATF for opencode: the live view of what the agent runs (SPEC §14). An opencode plugin; ATF
// loads it into the opencode agents it starts (OPENCODE_CONFIG_CONTENT). This file is opencode
// 1's plugin; opencode 2 loads index.mjs, which translates its events to the ones here.
//
// It translates opencode's tool events to the shared observer (src/live-observer.mjs) and
// never changes a command or its output:
//   message.part.updated, tool "bash", running   → start, then output (metadata.output:
//                                                  the output so far)
//   … completed / error                          → end (metadata.exit; metadata.outputPath:
//                                                  the full output of a long run)
//   … tool "read" of a .log file                 → read
//   permission.asked / permission.replied        → approval: the command waits for the human
//   session.created with parentID                → a child session (a subagent): its
//                                                  commands count for the ATF name it uses
//                                                  in `atf … --as NAME`
//   message.updated (assistant), step-finish part → a model call's usage: its model, tokens,
//                                                  Copilot's credits (src/usage.mjs)
//   session.status / session.idle, permissions    → the agent's status (working, idle,
//                                                  blocked), for backends that cannot see
//                                                  its screen (sessions)
// It does nothing outside an ATF plan (ATF_DIR, ATF_PLAN), and for a coordinator only its
// subagents' commands count (its own have no task).
//
// The coordinator's wake (as pi's and Copilot's extensions): with $ATF_WAKE set (the
// launcher sets it for an opencode coordinator), its own `atf wait` does not block: it
// reports what needs it now or tells it to end its turn. While its session is idle, this
// plugin runs `atf wait --new` in the background and sends the report as a prompt: the
// coordinator idles (promptable, shown as idle) instead of blocking in `atf wait`. Your
// own prompt cancels the background wait; it starts again when the session is idle.
//
// Permission requests (src/permissions.mjs, [approvals] route): opencode's permission.asked
// is also written to the plan (Needs you, or the coordinator first); ATF's answer goes back
// as opencode's reply (allow: once, for the session: always, deny: reject with the reason).
// opencode's own prompt stays open: answered there first, ATF's request closes with it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createObserver } from '../../src/live-observer.mjs';
import { writeAgentStatus } from '../../src/live.mjs';
import { harnessWhere, permissionRoute, askPermission, answerPermission, waitPermission, sessionScope } from '../../src/permissions.mjs';
import { loadPlan, resolveActor } from '../../src/store.mjs';
import { writtenFile, recordWrite } from '../../src/writes.mjs';
import { isCopilot, recordUsage } from '../../src/usage.mjs';
import { usageEnd, usageTick } from '../../src/usage-flush.mjs';

const ATF_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/atf.mjs');
const NODE = 'node'; // (process.execPath is opencode's own binary)

/** The coordinator's wake: {event} hooks, or null (not an ATF coordinator, no client to prompt with). */
function wakeOf(ctx) {
  const E = process.env;
  // (no ATF_PLAN: a coordinator ATF started for a new plan; its `atf wait` arms the file with it)
  if (E.ATF_ROLE !== 'coordinator' || !E.ATF_DIR || !E.ATF_ACTOR || !E.ATF_WAKE) return null;
  // an opencode too old to prompt a session from a plugin: nobody would wake the coordinator,
  // so its own atf wait must block again (as without the plugin): ATF_WAKE away for its commands
  if (!ctx.client?.session?.promptAsync) return delete process.env.ATF_WAKE, null;
  const armFile = E.ATF_WAKE;
  const envArm = E.ATF_PLAN ? { root: E.ATF_DIR, plan: E.ATF_PLAN, actor: E.ATF_ACTOR, role: 'coordinator' } : null;
  const readArm = () => {
    try {
      const a = JSON.parse(fs.readFileSync(armFile, 'utf8'));
      return a?.root && a?.plan && a?.actor ? a : envArm;
    } catch {
      return envArm;
    }
  };
  let child = null;
  let main = null; // the coordinator's session (not a subagent's)
  let idle = false;
  const children = new Set();
  const stop = () => {
    if (child) child.removeAllListeners('close'), child.kill('SIGTERM');
    child = null;
  };
  const start = () => {
    if (child || !idle || !main) return;
    const arm = readArm();
    if (!arm) return; // no plan yet: its `atf wait` arms one
    const env = { ...process.env, ATF_DIR: arm.root, ATF_PLAN: arm.plan, ATF_ACTOR: arm.actor, ATF_ROLE: arm.role || 'coordinator', NO_COLOR: '1' };
    delete env.ATF_WAKE; // this one blocks
    let out = '';
    const c = spawn(NODE, [ATF_CLI, 'wait', '--new', '--plan', arm.plan], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child = c;
    c.stdout?.on('data', (d) => (out += d));
    c.stderr?.on('data', (d) => (out += d));
    c.on('error', () => child === c && (child = null));
    c.on('close', (code) => {
      if (child !== c) return;
      child = null;
      const report = out.trim();
      if (code !== 0 || !report || !idle || !main) return; // e.g. the plan is gone: again on the next idle
      ctx.client.session
        .promptAsync({ path: { id: main }, body: { parts: [{ type: 'text', text: `[ATF] Something needs you in plan ${arm.plan}:\n\n${report}\n\nHandle it (atf skill, coordinator part). When you are done, run \`atf wait\`, then end your turn with your message for the human (what you did, what waits for them).` }] } })
        .catch(() => {});
    });
  };
  process.once('exit', stop);
  return {
    event: ({ event }) => {
      const p = event?.properties ?? {};
      if ((event.type === 'session.created' || event.type === 'session.updated') && p.info?.parentID) children.add(p.info.id);
      const sid = p.sessionID;
      if (!sid || children.has(sid)) return;
      const nowIdle = event.type === 'session.idle' || (event.type === 'session.status' && p.status?.type === 'idle');
      const busy = event.type === 'session.status' && p.status?.type && p.status.type !== 'idle';
      if (nowIdle) (main = sid), (idle = true), start();
      else if (busy) (main = sid), (idle = false), stop();
    },
  };
}

export const AtfLivePlugin = async (ctx = {}) => {
  if (!process.env.ATF_DIR) return {};
  const perms = permissionsOf(ctx);
  const writes = writesOf(ctx);
  // a coordinator ATF started for a new plan (no ATF_PLAN yet): its wake and permission
  // requests, no live view
  const live = process.env.ATF_PLAN ? await livePlugin(ctx) : {};
  const wake = wakeOf(ctx);
  if (!wake && !perms && !writes) return live;
  return {
    ...live,
    event: async (x) => {
      try {
        wake?.event(x);
      } catch {}
      try {
        writes?.event(x);
      } catch {}
      try {
        perms?.event(x);
      } catch {}
      return live.event?.(x);
    },
  };
};

/**
 * A step-finish part's usage for recordUsage: tokens; through Copilot, its credits from the
 * cost opencode took from Copilot's response (opencode 2: {usd, source: "provider"}, usd =
 * nano-AIU / 1e11; opencode 1: a number, 0 when it did not know). Another provider's cost: as
 * it is (dollars). Pure (tested).
 */
export function stepUsage(part = {}, provider = null) {
  const t = part.tokens ?? {};
  const c = part.cost;
  const usd = typeof c === 'number' ? c : Number.isFinite(c?.usd) ? c.usd : null;
  const fromCopilot = isCopilot(provider) && usd > 0 && (typeof c === 'number' || c?.source === 'provider');
  return {
    tokens: { input: t.input, output: t.output, reasoning: t.reasoning, cacheRead: t.cache?.read, cacheWrite: t.cache?.write },
    ...(fromCopilot ? { nanoAiu: Math.round(usd * 1e11) } : isCopilot(provider) ? {} : { usd }),
  };
}

/**
 * What opencode asks, as src/permissions.mjs describes requests: bash → shell, edit → write,
 * webfetch → url, others by their name and patterns; `always`: what "always" would allow.
 */
export function requestOf(p = {}) {
  const m = p.metadata ?? {};
  const pats = Array.isArray(p.patterns) ? p.patterns.filter((x) => typeof x === 'string') : [];
  const base = { always: Array.isArray(p.always) ? p.always.filter((x) => typeof x === 'string') : [], intention: typeof m.description === 'string' ? m.description : undefined };
  if (p.permission === 'bash') return { ...base, kind: 'shell', fullCommandText: typeof m.command === 'string' ? m.command : pats.join(' ') };
  if (p.permission === 'edit' || p.permission === 'write') return { ...base, kind: 'write', fileName: m.filepath ?? m.filePath ?? pats.join(', ') };
  if (p.permission === 'webfetch') return { ...base, kind: 'url', url: m.url ?? pats[0] };
  if (p.permission === 'read') return { ...base, kind: 'read', path: m.filepath ?? m.filePath ?? pats.join(', ') };
  return { ...base, kind: String(p.permission || 'tool'), toolName: pats.join(', ') || String(p.permission || '?') };
}

/**
 * What the session writes outside the code, recorded on its plan (src/writes.mjs): each
 * write / edit tool call that completed (a subagent's too). {event} or null outside a plan.
 */
function writesOf(ctx) {
  const self = harnessWhere();
  if (!self) return null;
  const dir = ctx.directory || process.cwd();
  const done = new Set();
  return {
    event: ({ event }) => {
      if (event?.type !== 'message.part.updated') return;
      const part = event.properties?.part;
      if (part?.type !== 'tool' || part.state?.status !== 'completed' || done.has(part.callID)) return;
      const file = writtenFile(part.tool, part.state.input, dir);
      if (!file) return;
      done.add(part.callID);
      const w = self.where();
      if (w?.plan) recordWrite(w, file, { tool: part.tool });
    },
  };
}

/** opencode's permission requests through ATF too: {event} or null (not in a plan, route terminal). */
function permissionsOf(ctx) {
  const self = harnessWhere();
  if (!self) return null;
  const w0 = self.where();
  if (permissionRoute(w0.root) === 'terminal') return null;
  const open = new Map(); // opencode's request id -> {root, plan, id, ac, mine}
  const by = () => ({ ...resolveActor({ id: self.where().actor }), id: self.where().actor });
  /** The task its actor works on: its leaf in progress, the latest started. */
  const taskOf = (w) => {
    try {
      const mine = Object.values(loadPlan(w.root, w.plan).tasks).filter((t) => t.status === 'in_progress' && t.owner === w.actor && !t.children?.length);
      mine.sort((a, b) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? '')));
      return mine[0]?.id ?? null;
    } catch {
      return null;
    }
  };
  /** opencode's reply: the v2 route (with the reason), else the older one (without). */
  const reply = async (requestID, sessionID, answer, message) => {
    const c = ctx.client;
    if (ctx.reply)
      try {
        await ctx.reply({ requestID, sessionID, answer, message }); // opencode 2 (index.mjs)
        return true;
      } catch {
        return false;
      }
    try {
      const r = await c?._client?.post?.({ url: '/permission/{requestID}/reply', path: { requestID }, body: { reply: answer, ...(message ? { message } : {}) }, headers: { 'Content-Type': 'application/json' } });
      if (r && !r.error) return true;
    } catch {}
    try {
      const r = await c?.postSessionIdPermissionsPermissionId?.({ path: { id: sessionID, permissionID: requestID }, body: { response: answer } });
      return !!r && !r.error;
    } catch {
      return false;
    }
  };
  const asked = async (p) => {
    const w = self.where();
    if (!w.plan || !p.id || open.has(p.id) || permissionRoute(w.root) === 'terminal') return;
    const req = requestOf(p);
    const route = permissionRoute(w.root);
    const id = askPermission({ root: w.root, plan: w.plan, actor: w.actor, role: w.role, task: taskOf(w), req, forWhom: route === 'coordinator' && !self.coordinator ? 'coordinator' : 'human', harness: 'opencode' });
    const ac = new AbortController();
    const o = { root: w.root, plan: w.plan, id, ac, mine: false, session: !!sessionScope(req) };
    open.set(p.id, o);
    const r = await waitPermission(w.root, w.plan, id, { signal: ac.signal });
    if (!r || open.get(p.id) !== o) return; // answered in opencode's prompt
    o.mine = true;
    await reply(p.id, p.sessionID, r.status === 'allowed' ? (r.session && o.session ? 'always' : 'once') : 'reject', r.status === 'allowed' ? null : r.message);
    open.delete(p.id);
  };
  const replied = (p) => {
    const o = open.get(p.requestID);
    if (!o) return;
    open.delete(p.requestID);
    o.ac.abort();
    if (o.mine) return;
    const answer = p.reply ?? p.response;
    try {
      answerPermission(o.root, o.plan, o.id, answer === 'reject' ? 'deny' : 'allow', { by: by(), source: 'terminal', session: answer === 'always' && o.session });
    } catch {}
  };
  // opencode ends (or the agent is stopped): its open requests wait for nobody
  process.once('exit', () => {
    for (const o of open.values())
      try {
        answerPermission(o.root, o.plan, o.id, 'gone', { by: by(), source: 'opencode' });
      } catch {}
  });
  return {
    event: ({ event }) => {
      const p = event?.properties ?? {};
      if (event?.type === 'permission.asked') asked(p).catch(() => {});
      else if (event?.type === 'permission.replied') replied(p);
    },
  };
}

/** The live view (above): what the agent runs, its status. */
async function livePlugin(ctx) {
  const obs = createObserver({ actor: process.env.ATF_ROLE === 'coordinator' ? null : process.env.ATF_ACTOR || null });
  if (!obs) return {};
  const children = new Set(); // child sessions (subagents)
  const seen = new Set(); // tool calls already started
  const asked = new Map(); // permission request id -> tool call id
  const agentOf = (sessionID) => (children.has(sessionID) ? sessionID : null);
  const dir = ctx.directory || process.cwd();
  // who this agent is, as it was started (read once: not whatever the environment holds at exit)
  const env = { ATF_DIR: process.env.ATF_DIR, ATF_PLAN: process.env.ATF_PLAN, ATF_ACTOR: process.env.ATF_ACTOR };
  let waiting = 0;
  const status = (st) => env.ATF_ACTOR && writeAgentStatus(env.ATF_DIR, env.ATF_PLAN, env.ATF_ACTOR, st === 'working' && waiting > 0 ? 'blocked' : st);
  process.once('exit', () => (status(null), usageEnd({}, { ...process.env, ...env })));

  // what each model call cost (src/usage.mjs): a step-finish part is one call, its message
  // says the model; through Copilot its cost is Copilot's (usd = nano-AIU / 1e11)
  const models = new Map(); // assistant message id -> {provider, model}
  const counted = new Set(); // step-finish parts recorded
  const began = new Map(); // assistant message id -> its step's start (a step-start part): model time
  const usage = (type, p) => {
    if (type === 'message.updated' && p.info?.role === 'assistant' && p.info.id) models.set(p.info.id, { provider: p.info.providerID ?? null, model: p.info.modelID ?? null });
    const part = p.part;
    if (type === 'message.part.updated' && part?.type === 'step-start' && part.messageID) return void began.set(part.messageID, Date.now());
    if (type !== 'message.part.updated' || part?.type !== 'step-finish' || counted.has(part.id)) return;
    counted.add(part.id);
    const m = models.get(part.messageID) ?? {};
    const t0 = began.get(part.messageID);
    began.delete(part.messageID);
    recordUsage({ harness: 'opencode', ...stepUsage(part, m.provider), provider: m.provider ?? null, model: m.model ?? null, ms: t0 ? Date.now() - t0 : null }, { ...process.env, ...env });
    usageTick({}, { ...process.env, ...env });
  };

  return {
    event: async ({ event }) => {
      try {
        const p = event?.properties ?? {};
        if ((event.type === 'session.created' || event.type === 'session.updated') && p.info?.parentID) children.add(p.info.id);
        // the main session's status (a child's turn is part of the main session's work)
        if (event.type === 'session.status' && p.sessionID && !children.has(p.sessionID)) status(p.status?.type === 'idle' ? ((waiting = 0), 'idle') : 'working');
        if (event.type === 'session.idle' && p.sessionID && !children.has(p.sessionID)) (waiting = 0), status('idle');
        if (event.type === 'permission.asked') waiting++, status('blocked');
        if (event.type === 'permission.replied') (waiting = Math.max(0, waiting - 1)), status('working');
        // opencode 2: the agent asks you something in its terminal (its question tool)
        if (event.type === 'form.created') waiting++, status('blocked');
        if (event.type === 'form.replied' || event.type === 'form.cancelled') (waiting = Math.max(0, waiting - 1)), status('working');
        // opencode asks the human before a command runs: the board shows it as waiting for them
        if (event.type === 'permission.asked' && p.tool?.callID) {
          asked.set(p.id, p.tool.callID);
          obs.approval({ id: p.tool.callID, waiting: true });
        }
        if (event.type === 'permission.replied' && asked.has(p.requestID)) {
          obs.approval({ id: asked.get(p.requestID), waiting: false });
          asked.delete(p.requestID);
        }
        usage(event.type, p);
        if (event.type !== 'message.part.updated' || p.part?.type !== 'tool') return;
        const part = p.part;
        const st = part.state ?? {};
        const id = part.callID;
        const agent = agentOf(part.sessionID);
        if (part.tool === 'bash') {
          if (st.status === 'running') {
            if (!seen.has(id)) {
              seen.add(id);
              await obs.start({ id, cmd: st.input?.command, cwd: st.input?.workdir || dir, agent });
            }
            // opencode 2 writes the output to a file as it comes
            obs.output(st.metadata?.outputPath ? { id, file: st.metadata.outputPath } : { id, text: String(st.metadata?.output ?? '') });
          } else if ((st.status === 'completed' || st.status === 'error') && seen.has(id)) {
            seen.delete(id);
            const m = st.metadata ?? {};
            if (m.outputPath) obs.output({ id, file: m.outputPath }); // the full output of a long run
            const exit = typeof m.exit === 'number' ? m.exit : st.status === 'error' ? 1 : 0;
            // the observer's own clock: opencode's state.time does not span the command
            // (a 50 s build came out as 2 ms)
            obs.end({ id, exit, text: m.outputPath ? null : String(st.output ?? m.output ?? st.error ?? '') });
          }
        } else if (part.tool === 'read' && st.status === 'running' && !seen.has(id)) {
          seen.add(id);
          const file = st.input?.filePath ?? st.input?.path;
          if (file) obs.read({ file, agent, cwd: dir });
        }
      } catch {} // never disturb opencode
    },
  };
};

export default { id: 'atf.opencode', server: AtfLivePlugin };
