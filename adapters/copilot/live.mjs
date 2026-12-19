// ATF live artifacts for GitHub Copilot CLI (SPEC §14): translates the session's tool events
// to the shared observer (src/live-observer.mjs). It never changes a command or its output.
//
//   tool.execution_start (bash)       → start (agentId: a background subagent of this session)
//   tool.shell_output                 → output, appended (live, chunk by chunk)
//   tool.execution_complete           → end with shellExecution.exitCode; a command moved to
//                                       the background (structuredContent.shellId, no exit
//                                       code) keeps running: detach
//   tool.execution_complete read_bash → output of a background shell; its end when the
//                                       result says "<shellId: N completed with exit code X>"
//   system.notification shell_completed → end of a background shell
//   subagent.started                  → the subagent's ATF name: its display name (the
//                                       `--name` of `atf dispatch`), else `--as NAME` in its
//                                       atf commands
//   tool.execution_start view (*.log) → read
//   permission.requested / .completed → approval: the command waits for the human
//   session.usage_record, assistant.usage → a model call's tokens and credits (attachUsage)
//
// Works in any ATF session: a coordinator (its subagents' commands; its own have no task)
// and an agent started by atf-herdr with ATF_ACTOR (its own commands).
import { createObserver } from '../../src/live-observer.mjs';
import { writeAgentStatus } from '../../src/live.mjs';
import { askPermission, answerPermission, waitPermission, permissionRoute, sessionScope, commandNames } from '../../src/permissions.mjs';
import { loadPlan, resolveActor } from '../../src/store.mjs';
import { writtenFile, recordWrite } from '../../src/writes.mjs';
import { recordUsage } from '../../src/usage.mjs';
import { usageEnd, usageTick } from '../../src/usage-flush.mjs';


const SHELL_TOOLS = new Set(['bash', 'shell', 'powershell']);
const DONE_RE = /<shellId: (\S+) completed with exit code (-?\d+)>/;
const clean = (s) => String(s ?? '').replace(/\n?<(?:command with )?shellId: [^>]*>\s*$/, '');

/** Observe a joined Copilot session. Returns the observer (null outside an ATF plan). */
export function attachLive(session, { log = () => {}, root, plan } = {}) {
  const obs = createObserver({ ...(root ? { root } : {}), ...(plan ? { plan } : {}), actor: process.env.ATF_ROLE === 'coordinator' ? null : process.env.ATF_ACTOR || null });
  if (!obs) return null;
  const cwd = process.cwd();
  const reads = new Map(); // read_bash call id -> shell id
  const on = (type, f) => {
    try {
      session.on(type, (e) => {
        try {
          f(e);
        } catch (err) {
          log('live:', type, err?.message ?? err);
        }
      });
    } catch {}
  };

  on('subagent.started', (e) => obs.name(e.agentId, e.data?.agentDisplayName || null));

  on('tool.execution_start', (e) => {
    const d = e.data || {};
    const a = d.arguments || {};
    if (SHELL_TOOLS.has(d.toolName)) obs.start({ id: d.toolCallId, cmd: a.command, cwd, agent: e.agentId ?? null }).catch(() => {});
    else if (d.toolName === 'read_bash' && a.shellId != null) reads.set(d.toolCallId, String(a.shellId));
    else if (d.toolName === 'view' && typeof a.path === 'string') obs.read({ file: a.path, agent: e.agentId ?? null, cwd });
  });

  on('tool.shell_output', (e) => obs.output({ id: e.data?.toolCallId, text: e.data?.text ?? '', append: true }));

  on('tool.execution_complete', (e) => {
    const d = e.data || {};
    const content = d.result?.content ?? '';
    const shell = reads.get(d.toolCallId);
    if (shell != null) {
      // output of a background shell, read by the agent
      reads.delete(d.toolCallId);
      if (!obs.has(shell)) return;
      const m = String(content).match(DONE_RE);
      obs.output({ id: shell, text: clean(content) + '\n', append: true });
      if (m) obs.end({ id: shell, exit: +m[2] });
      return;
    }
    if (!obs.has(d.toolCallId)) return;
    const bg = d.result?.structuredContent?.shellId;
    if (d.shellExecution?.exitCode == null && bg != null && !DONE_RE.test(content)) {
      obs.output({ id: d.toolCallId, text: clean(content), append: true });
      obs.detach({ id: d.toolCallId, shell: bg }); // still running in the background
      return;
    }
    const exit = d.shellExecution?.exitCode ?? +(String(content).match(DONE_RE)?.[2] ?? (d.success ? 0 : 1));
    obs.end({ id: d.toolCallId, exit, text: clean(content) });
  });

  on('system.notification', (e) => {
    const k = e.data?.kind;
    if (k?.type === 'shell_completed' && k.shellId != null) obs.end({ id: String(k.shellId), exit: k.exitCode ?? 0 });
  });

  // Copilot asks the human before a command runs: the board shows it as waiting for them
  on('permission.requested', (e) => {
    const id = e.data?.permissionRequest?.toolCallId;
    if (id) obs.approval({ id, waiting: true });
  });
  on('permission.completed', (e) => {
    if (e.data?.toolCallId) obs.approval({ id: e.data.toolCallId, waiting: false });
  });

  on('session.shutdown', () => obs.shutdown());
  return obs;
}

/**
 * What the session writes outside the code, recorded on the plan (src/writes.mjs): every
 * successful write tool call (create, edit; its background subagents' too). `where()`
 * gives {root, plan, actor, role} now, or null outside a plan.
 */
export function attachWrites(session, where, { log = () => {} } = {}) {
  const pending = new Map(); // tool call id -> {file, tool}
  const cwd = process.cwd();
  try {
    session.on('tool.execution_start', (e) => {
      const d = e.data || {};
      const file = writtenFile(d.toolName, d.arguments, cwd);
      if (file) pending.set(d.toolCallId, { file, tool: d.toolName });
    });
    session.on('tool.execution_complete', (e) => {
      const d = e.data || {};
      const w = pending.get(d.toolCallId);
      if (!w) return;
      pending.delete(d.toolCallId);
      const at = where();
      if (d.success !== false && at?.plan) {
        const r = recordWrite(at, w.file, { tool: w.tool });
        if (r) log('recorded write', r.path);
      }
    });
  } catch {}
}

/**
 * A Copilot usage record (session.usage_record's usage, or assistant.usage's data) for
 * recordUsage: its tokens (input without the cached part, as the other harnesses count it),
 * credits (copilotUsage.totalNanoAiu), premium requests, its duration. Pure (tested).
 */
export function copilotUsage(u = {}) {
  const det = u.copilotUsage?.tokenDetails;
  const count = (k) => (Array.isArray(det) ? det.find((d) => d?.tokenType === k)?.tokenCount : undefined);
  const cacheRead = count('cache_read') ?? u.cacheReadTokens ?? 0;
  const cacheWrite = count('cache_write') ?? u.cacheWriteTokens ?? 0;
  const input = count('input') ?? Math.max(0, (u.inputTokens ?? 0) - cacheRead - cacheWrite);
  return {
    provider: u.provider?.id ?? (typeof u.provider === 'string' ? u.provider : 'copilot'),
    model: u.model ?? null,
    tokens: { input, output: count('output') ?? u.outputTokens, cacheRead, cacheWrite, reasoning: u.reasoningTokens },
    nanoAiu: Number.isFinite(u.copilotUsage?.totalNanoAiu) ? u.copilotUsage.totalNanoAiu : undefined,
    premium: Number.isFinite(u.cost) ? u.cost : undefined,
    ms: Number.isFinite(u.duration) ? u.duration : undefined, // the call's model time (ms), as Copilot says it
  };
}

/**
 * What each model call of the session cost (src/usage.mjs), for the plan `where()` names
 * ({root, plan, actor, role}). Copilot says it twice (assistant.usage as it happens,
 * session.usage_record in its log): counted once, by its usage id.
 */
export function attachUsage(session, where, { log = () => {} } = {}) {
  const seen = new Set();
  const take = (e) => {
    try {
      const u = e?.data?.usage ?? e?.data;
      if (!u || (!u.model && !u.copilotUsage)) return;
      const id = u.accounting?.usageId ?? u.apiCallId ?? u.id ?? `${u.model}|${u.inputTokens}|${u.outputTokens}|${u.duration}`;
      if (seen.has(id)) return;
      seen.add(id);
      const w = where();
      if (!w?.root || !w?.plan || !w?.actor) return;
      recordUsage({ harness: 'copilot', root: w.root, plan: w.plan, actor: w.actor, ...copilotUsage(u) });
      usageTick(w);
    } catch (err) {
      log('usage:', err?.message ?? err);
    }
  };
  for (const type of ['session.usage_record', 'assistant.usage'])
    try {
      session.on(type, take);
    } catch {}
  try {
    session.on('session.shutdown', () => {
      const w = where();
      if (w?.root && w?.plan && w?.actor) usageEnd(w);
    });
  } catch {}
}

/**
 * Report what the agent does (working, idle, blocked on an approval) for backends that
 * cannot see its screen (docs/webui-design.md §4.3). `where()` gives {root, plan, actor}
 * now (a coordinator's plan can change: what `atf wait` armed), or null outside a plan.
 */
export function attachStatus(session, where) {
  let last = null,
    idleTimer = null,
    approvals = 0;
  const report = (status) => {
    const w = where();
    if (!w?.root || !w?.plan || !w?.actor) return;
    const key = `${w.root}#${w.plan}#${w.actor}`;
    if (last && last.key !== key) writeAgentStatus(last.root, last.plan, last.actor, null); // moved on to another plan
    last = { key, ...w };
    writeAgentStatus(w.root, w.plan, w.actor, status);
  };
  const on = (type, f) => {
    try {
      session.on(type, () => {
        try {
          f();
        } catch {}
      });
    } catch {}
  };
  const working = () => (clearTimeout(idleTimer), report(approvals > 0 ? 'blocked' : 'working'));
  on('assistant.turn_start', working);
  on('user.message', working);
  // session.idle fires more than once per idle: settle first
  on('session.idle', () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ((approvals = 0), report('idle')), 300);
  });
  on('permission.requested', () => (approvals++, report('blocked')));
  on('permission.completed', () => ((approvals = Math.max(0, approvals - 1)), report(approvals ? 'blocked' : 'working')));
  on('session.shutdown', () => last && writeAgentStatus(last.root, last.plan, last.actor, null));
}

/**
 * Copilot's "allow for this session" for a request (as its own prompt offers it), or null:
 * shell: its commands by name; write: all file changes; mcp: that tool.
 */
export function sessionApproval(req = {}) {
  if (!sessionScope(req)) return null;
  if (req.kind === 'shell') return { kind: 'approve-for-session', approval: { kind: 'commands', commandIdentifiers: commandNames(req) } };
  if (req.kind === 'write') return { kind: 'approve-for-session', approval: { kind: 'write' } };
  if (req.kind === 'mcp') return { kind: 'approve-for-session', approval: { kind: 'mcp', serverName: req.serverName, toolName: req.toolName } };
  return null;
}

/**
 * Copilot's permission requests answered through ATF too (src/permissions.mjs): Needs you,
 * or the coordinator first ([approvals] route). Returns {onPermissionRequest, attach(session)}
 * for joinSession, or null when the route is `terminal` (Copilot's own prompt only).
 * `where()` gives {root, plan, actor, role} now, or null. The terminal's prompt stays open
 * while ATF is asked: the first answer counts, the other is withdrawn.
 *
 * `coordinator`: the requests of a coordinator's session (its own, its background subagents')
 * go to the human whatever the route: nobody decides for the coordinator.
 */
export function permissionsVia(where, { coordinator = false, log = () => {} } = {}) {
  const w0 = where();
  if (w0?.root && permissionRoute(w0.root) === 'terminal') return null;
  const open = new Map(); // Copilot's requestId -> {root, plan, id, ac, done}
  let session = null;
  // Copilot 1.0.121 takes approve-once | approve-for-session | approve-for-location | reject |
  // user-not-available | approved (not the SDK docs' denied-interactively-by-user)
  const toCopilot = (r, req) => (r.status === 'allowed' ? (r.session && sessionApproval(req)) || { kind: 'approve-once' } : { kind: 'reject', ...(r.message ? { feedback: r.message } : {}) });
  /** The task an actor works on: its leaf in progress, the latest started. */
  const taskOf = (root, plan, actor) => {
    try {
      const st = loadPlan(root, plan);
      const mine = Object.values(st.tasks).filter((t) => t.status === 'in_progress' && t.owner === actor && !t.children?.length);
      mine.sort((a, b) => String(b.started_at ?? '').localeCompare(String(a.started_at ?? '')));
      return mine[0]?.id ?? null;
    } catch {
      return null;
    }
  };
  async function onPermissionRequest(req, inv) {
    const rid = inv?.requestId ?? null;
    const w = where();
    // the terminal's answer, whatever ATF does: Copilot takes the first
    const fromTerminal = new Promise((resolve) => rid && open.set(rid, { ...(open.get(rid) || {}), terminal: resolve }));
    if (!w?.root || !w?.plan || !w?.actor || permissionRoute(w.root) === 'terminal') return fromTerminal;
    let id;
    try {
      const route = permissionRoute(w.root);
      id = askPermission({ root: w.root, plan: w.plan, actor: w.actor, role: w.role ?? null, task: taskOf(w.root, w.plan, w.actor), req, forWhom: route === 'coordinator' && !coordinator ? 'coordinator' : 'human', harness: 'copilot', id: null });
    } catch (e) {
      log('permission: could not ask through ATF:', e.message);
      return fromTerminal;
    }
    const ac = new AbortController();
    if (rid) open.set(rid, { ...open.get(rid), root: w.root, plan: w.plan, id, ac, session: !!sessionScope(req) });
    log('permission', id, 'asked for', rid);
    const r = await Promise.race([waitPermission(w.root, w.plan, id, { signal: ac.signal }), fromTerminal.then((x) => ({ terminal: x }))]);
    if (rid) open.delete(rid);
    ac.abort();
    if (!r) return fromTerminal;
    if (r.terminal) return r.terminal;
    log('permission', id, r.status, 'by', r.by);
    return toCopilot(r, req);
  }
  function attach(s) {
    session = s;
    try {
      // answered in the terminal (or by Copilot's own rules): ATF's request closes with it
      s.on('permission.completed', (e) => {
        const o = open.get(e.data?.requestId);
        if (!o) return;
        open.delete(e.data.requestId);
        const result = e.data?.result ?? { kind: 'reject' };
        o.terminal?.(result);
        if (o.id && e.data?.decisionSource !== 'extension') {
          const ok = /^approve/.test(String(result.kind || ''));
          // approve-for-session / -for-location / -permanently: it no longer asks for that
          const lasting = ok && result.kind !== 'approve-once';
          try {
            answerPermission(o.root, o.plan, o.id, ok ? 'allow' : 'deny', { by: { ...resolveActor({ id: where()?.actor }), id: where()?.actor }, source: 'terminal', session: lasting && !!o.session });
          } catch {}
        }
      });
      // the agent ends: what it still asked for waits for nobody
      s.on('session.shutdown', () => {
        for (const o of open.values()) if (o.id) try {
          answerPermission(o.root, o.plan, o.id, 'gone', { by: { ...resolveActor({ id: where()?.actor }), id: where()?.actor }, source: 'harness' });
        } catch {}
      });
    } catch {}
  }
  return { onPermissionRequest, attach };
}
