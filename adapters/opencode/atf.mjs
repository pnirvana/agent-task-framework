// ATF for opencode: the live view of what the agent runs (SPEC §14). An opencode plugin;
// atf-herdr loads it into the opencode agents it starts (OPENCODE_CONFIG_CONTENT), or add
// it to your opencode config: "plugin": ["file:///<repo>/adapters/opencode/atf.mjs"].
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
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createObserver } from '../../src/live-observer.mjs';
import { writeAgentStatus } from '../../src/live.mjs';

const ATF_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/atf.mjs');
const NODE = 'node'; // (process.execPath is opencode's own binary)

/** The coordinator's wake: {event} hooks, or null (not an ATF coordinator, no client to prompt with). */
function wakeOf(ctx) {
  const E = process.env;
  if (E.ATF_ROLE !== 'coordinator' || !E.ATF_DIR || !E.ATF_PLAN || !E.ATF_ACTOR || !E.ATF_WAKE) return null;
  // an opencode too old to prompt a session from a plugin: nobody would wake the coordinator,
  // so its own atf wait must block again (as without the plugin): ATF_WAKE away for its commands
  if (!ctx.client?.session?.promptAsync) return delete process.env.ATF_WAKE, null;
  const armFile = E.ATF_WAKE;
  const envArm = { root: E.ATF_DIR, plan: E.ATF_PLAN, actor: E.ATF_ACTOR, role: 'coordinator' };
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
  if (!process.env.ATF_DIR || !process.env.ATF_PLAN) return {};
  const live = await livePlugin(ctx);
  const wake = wakeOf(ctx);
  if (!wake) return live;
  return {
    ...live,
    event: async (x) => {
      try {
        wake.event(x);
      } catch {}
      return live.event?.(x);
    },
  };
};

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
  process.once('exit', () => status(null));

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
        // opencode asks the human before a command runs: the board shows it as waiting for them
        if (event.type === 'permission.asked' && p.tool?.callID) {
          asked.set(p.id, p.tool.callID);
          obs.approval({ id: p.tool.callID, waiting: true });
        }
        if (event.type === 'permission.replied' && asked.has(p.requestID)) {
          obs.approval({ id: asked.get(p.requestID), waiting: false });
          asked.delete(p.requestID);
        }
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
            obs.output({ id, text: String(st.metadata?.output ?? '') });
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
