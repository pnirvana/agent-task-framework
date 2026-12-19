// ATF for opencode 2 (and 1: `server`). opencode 2 takes a plugin as a directory: this one,
// handed to the opencode agents ATF starts through OPENCODE_CONFIG_CONTENT (src/launch.mjs).
//
// What the plugin does is in atf.mjs, written against opencode 1's events; here opencode 2's
// are translated to them:
//   session.execution.started / succeeded, failed, interrupted   → session.status busy / idle
//   session.tool.called (shell, read)                            → a tool part, running
//   shell.created, shell.exited                                  → its output file; its end, exit code
//   permission.asked / replied (action, resources, save)         → permission, patterns, always
//   form.created / replied / cancelled                           → as they are (a question in the terminal)
//   session.step.started / ended (failed), session.usage.recorded → message.updated (its model),
//                                                                   a step-finish part (tokens, cost)
//
// ATF starts opencode with --standalone: a server of its own, with the agent's environment
// (who it is: ATF_PLAN, ATF_ACTOR). The server all other opencodes of a user share has the
// environment of whoever started it first: there the plugin does nothing.
import { loadPlan } from '../../src/store.mjs';
import { AtfLivePlugin } from './atf.mjs';

const SETTLE_MS = 3000; // a background command ended: opencode tells the agent, which goes on
const ACTIONS = { shell: 'bash' }; // opencode 2's names for what it asks, where they differ

/** An opencode server others share: not this agent's. */
const shared = (argv = process.argv) => argv.includes('serve') && !argv.includes('--stdio');

/** Does this agent have a task in progress? */
function hasTask() {
  try {
    const { ATF_DIR, ATF_PLAN, ATF_ACTOR } = process.env;
    return Object.values(loadPlan(ATF_DIR, ATF_PLAN).tasks).some((t) => t.status === 'in_progress' && t.owner === ATF_ACTOR && !t.children?.length);
  } catch {
    return false;
  }
}

/**
 * opencode 2's events for atf.mjs' hooks: returns a function taking one event. `emit(type,
 * properties)` gets opencode 1's.
 */
export function translator(emit, { subagent = process.env.ATF_ROLE !== 'coordinator', busy = hasTask, settleMs = SETTLE_MS } = {}) {
  const children = new Set(); // sessions of opencode's own subagents
  const calls = new Map(); // tool call -> {tool, sessionID, input}
  const shells = new Map(); // running shell -> its tool call
  const active = new Set(); // sessions working
  let main = null;
  let timer = null;

  const part = (id, status, metadata = {}) => {
    const c = calls.get(id);
    return emit('message.part.updated', { part: { type: 'tool', tool: c.tool, callID: id, sessionID: c.sessionID, state: { status, input: c.input, metadata } } });
  };
  /**
   * The agent's turn ended. A command that takes long (over two minutes) goes on in the
   * background and wakes the agent when it ends: until then a subagent with a task in
   * progress works, it has not stopped. (A coordinator idles: that is when ATF wakes it.)
   */
  const settle = () => {
    if (!main || active.has(main)) return;
    if (subagent && (shells.size || active.size) && busy()) return;
    emit('session.status', { sessionID: main, status: { type: 'idle' } });
  };
  const later = () => (clearTimeout(timer), (timer = setTimeout(settle, settleMs)), timer.unref?.());

  // a model call: its message (the model) and its step-finish part (tokens, cost), as opencode 1's
  const lastModel = new Map(); // session -> its model, for calls of its own (a title, compaction)
  let steps = 0;
  const step = (messageID, sessionID, x) => emit('message.part.updated', { part: { id: `${messageID}:${++steps}`, type: 'step-finish', messageID, sessionID, tokens: x.tokens, cost: x.cost } });

  return ({ type, data: d = {} }) => {
    switch (type) {
      case 'session.step.started':
        lastModel.set(d.sessionID, d.model);
        emit('message.part.updated', { part: { id: `${d.assistantMessageID}:start`, type: 'step-start', messageID: d.assistantMessageID, sessionID: d.sessionID } }); // its start: model time
        return emit('message.updated', { info: { id: d.assistantMessageID, role: 'assistant', sessionID: d.sessionID, providerID: d.model?.providerID ?? null, modelID: d.model?.id ?? null } });
      case 'session.step.ended':
      case 'session.step.failed':
        return d.tokens ? step(d.assistantMessageID, d.sessionID, d) : undefined;
      case 'session.usage.recorded': {
        const m = lastModel.get(d.sessionID);
        const id = `${d.sessionID}:${d.source ?? 'usage'}`;
        emit('message.updated', { info: { id, role: 'assistant', sessionID: d.sessionID, providerID: m?.providerID ?? null, modelID: m?.id ?? null } });
        return d.tokens ? step(id, d.sessionID, d) : undefined;
      }
      case 'session.created':
        if (d.parentID) children.add(d.sessionID);
        return emit(type, { info: { id: d.sessionID, parentID: d.parentID } });
      case 'session.execution.started':
        active.add(d.sessionID);
        if (children.has(d.sessionID)) return;
        clearTimeout(timer);
        main = d.sessionID;
        return emit('session.status', { sessionID: main, status: { type: 'busy' } });
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        active.delete(d.sessionID);
        return children.has(d.sessionID) ? later() : settle();
      case 'session.tool.input.started':
        if (d.name === 'shell' || d.name === 'read') calls.set(d.id, { tool: d.name === 'shell' ? 'bash' : 'read', sessionID: d.sessionID, input: {} });
        return;
      case 'session.tool.called': {
        const c = calls.get(d.id);
        if (!c) return;
        c.input = c.tool === 'read' ? { filePath: d.input?.path } : d.input ?? {};
        return part(d.id, 'running');
      }
      case 'shell.created': {
        const id = d.info?.metadata?.callID;
        if (!calls.has(id)) return; // a command you ran yourself
        shells.set(d.info.id, id);
        return part(id, 'running', { outputPath: d.info.file });
      }
      case 'shell.exited': {
        const id = shells.get(d.id);
        if (!id) return;
        shells.delete(d.id);
        part(id, 'completed', { exit: d.exit ?? 1 }); // (no exit code: killed)
        calls.delete(id);
        return later();
      }
      case 'session.tool.success':
      case 'session.tool.failed':
        // its command goes on in the background, or ends with shell.exited; none: refused, or a read
        if (!calls.has(d.id) || [...shells.values()].includes(d.id)) return;
        if (calls.get(d.id).tool === 'bash') part(d.id, 'error', {});
        calls.delete(d.id);
        return;
      case 'permission.asked': {
        const call = d.source?.id;
        const input = calls.get(call)?.input ?? {};
        return emit(type, {
          id: d.id,
          sessionID: d.sessionID,
          permission: ACTIONS[d.action] ?? d.action,
          patterns: d.resources ?? [],
          always: [...new Set(d.save ?? [])],
          metadata: { ...(d.metadata ?? {}), ...(d.action === 'shell' && input.command ? { command: input.command } : {}) },
          ...(call ? { tool: { callID: call } } : {}),
        });
      }
      case 'permission.replied':
      case 'form.created':
      case 'form.replied':
      case 'form.cancelled':
        return emit(type, d);
    }
  };
}

/**
 * One per process: opencode sets a plugin up once per project folder it opens, and again when
 * a file of it changes (ATF updated while the agent runs). The events are the whole server's:
 * one setup reads them, the next takes over when that one is disposed of.
 */
async function engine() {
  const ctxs = [];
  const ctx = () => ctxs[0];
  const hooks = await AtfLivePlugin({
    client: { session: { promptAsync: async ({ path, body }) => ctx().session.prompt({ sessionID: path.id, text: body.parts.map((p) => p.text).join('\n') }) } },
    reply: async ({ requestID, sessionID, answer, message }) => ctx().permission.reply({ sessionID, requestID, decision: answer, ...(message ? { message } : {}) }),
  });
  const take = translator((type, properties) => hooks.event?.({ event: { type, properties } }));
  let ac = null;
  const pump = async () => {
    if (ac || !ctx()) return;
    const mine = (ac = new AbortController());
    try {
      for await (const e of ctx().event.subscribe({ signal: mine.signal }))
        try {
          take(e);
        } catch {} // never disturb opencode
    } catch {}
  };
  let agent = process.env.ATF_OPENCODE_AGENT || null;
  return {
    async add(c) {
      ctxs.push(c);
      pump();
      // the agent definition to run as: opencode 2 has no --agent, and its terminal UI picks its
      // own default; switched to before the first prompt goes in (with the definition's model)
      if (agent)
        await c.session.hook('prompt', async (e) => {
          const name = agent;
          agent = null;
          if (!name) return;
          try {
            await c.session.switchAgent({ sessionID: e.sessionID, agent: name });
            const def = await c.agent.get({ agentID: name });
            const model = (def?.data ?? def)?.model;
            if (model) await c.session.switchModel({ sessionID: e.sessionID, model });
          } catch (err) {
            console.error(`atf: agent "${name}": ${err?.message ?? err}`);
          }
        });
      return () => {
        const first = ctxs[0] === c;
        ctxs.splice(ctxs.indexOf(c), 1);
        if (!first) return;
        ac?.abort();
        ac = null;
        pump();
      };
    },
  };
}

const KEY = Symbol.for('atf.opencode');

export default {
  id: 'atf.opencode',
  server: AtfLivePlugin,
  async setup(ctx) {
    if (!process.env.ATF_DIR || shared()) return;
    const e = await (globalThis[KEY] ??= engine());
    return e.add(ctx);
  },
};
