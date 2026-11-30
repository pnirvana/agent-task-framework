// herdr in the cockpit (docs/harness-settings-design.md, step 5): plans whose coordinator and
// agents run in herdr panes show them as alive, and their terminals are mirrored.
//
// herdr's socket API (one JSON request per connection, a JSON line back) has no stream of a
// pane's output, so a mirror polls `pane.read` (the visible screen, with its colours) for
// the panes someone watches, quickly while the pane changes or is typed into, slowly while
// it is quiet. Keystrokes go back with `pane.send_input`: text as text (herdr pastes it),
// keys by name (Enter, arrows, ctrl+…). herdr keeps its own pane size: the browser shows
// the pane at herdr's size, not at its own.
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { worksIn } from '../herdr/lib/herdr.mjs';

/** herdr's socket: $ATF_HERDR_SOCKET ('' turns herdr off), else herdr's own, if it runs. */
export function herdrSocket(env = process.env) {
  if (env.ATF_HERDR_SOCKET !== undefined) return env.ATF_HERDR_SOCKET || null;
  const p = env.HERDR_SOCKET_PATH || path.join(os.homedir(), '.config', 'herdr', 'herdr.sock');
  return fs.existsSync(p) ? p : null;
}

/** One request to herdr: its result, or a rejection (herdr's error, no herdr, a timeout). */
export function herdrCall(socket, method, params = {}, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socket);
    let buf = '';
    const done = (fn, v) => (clearTimeout(timer), c.destroy(), fn(v));
    const timer = setTimeout(() => done(reject, new Error(`herdr: ${method} timed out`)), timeout);
    c.on('error', (e) => done(reject, e));
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      let m;
      try {
        m = JSON.parse(buf.slice(0, i));
      } catch (e) {
        return done(reject, e);
      }
      if (m.error) done(reject, Object.assign(new Error(`herdr: ${m.error.message || m.error.code}`), { code: m.error.code }));
      else done(resolve, m.result);
    });
    c.on('connect', () => c.write(JSON.stringify({ id: '1', method, params }) + '\n'));
  });
}

/**
 * herdr's agents, kept fresh (agent.list every `intervalMs`): a liveness source for
 * src/attention.mjs (`lv`), and the plans' herdr agents for the cockpit's terminal list.
 * `onChange()` after a refresh that changed something.
 */
export function herdrWatch(socket, { intervalMs = 2000, onChange = () => {} } = {}) {
  let agents = [];
  let sig = '';
  const since = new Map(); // pane -> {status, since}
  let timer = null;
  let up = false;
  async function refresh() {
    try {
      const r = await herdrCall(socket, 'agent.list');
      agents = r.agents || [];
      up = true;
    } catch {
      agents = [];
      up = false;
    }
    const now = Date.now();
    for (const a of agents) {
      const prev = since.get(a.pane_id);
      if (!prev || prev.status !== a.agent_status) since.set(a.pane_id, { status: a.agent_status, since: now });
    }
    const next = agents.map((a) => `${a.pane_id}:${a.name || ''}:${a.agent_status}`).join(',');
    if (next !== sig) (sig = next), onChange();
  }
  const loop = async () => {
    await refresh();
    timer = setTimeout(loop, intervalMs);
    timer.unref?.();
  };
  loop();

  /** The herdr agent of an ATF actor in plan `st`: by the pane it wrote from, else by name in the project. */
  function find(st, actorId) {
    const actor = st.actors?.[actorId];
    const here = (a) => !!a && worksIn(a, st.root); // inside the project for sure (names repeat, panes are reused)
    const byPane = actor?.ctx?.herdr_pane && agents.find((a) => a.pane_id === actor.ctx.herdr_pane);
    return [byPane, ...agents.filter((a) => a.name === actorId)].find(here) || null;
  }
  const asAgent = (a, actorId, role = null) => ({
    name: a.name || actorId,
    actor: actorId,
    handle: `herdr:${a.pane_id}`,
    workspace: a.workspace_id,
    role,
    kind: a.agent || null,
    status: a.agent_status,
    since: since.get(a.pane_id)?.since ?? Date.now(),
    herdr: true,
    exited: false,
  });
  /** Is an actor's herdr (if it wrote from one) this herdr? */
  const ours = (actor) => !actor?.ctx?.herdr_socket || actor.ctx.herdr_socket === socket;

  return {
    get up() {
      return up;
    },
    /** Changes when an agent comes, goes or changes its status. */
    get sig() {
      return sig;
    },
    refresh,
    stop: () => clearTimeout(timer),
    /** ATF's sessions' liveness with herdr's agents added (herdr's own when sessions has none). */
    liveness(sessionsLv) {
      return {
        known: true,
        local: (actor) => (actor?.ctx?.herdr_pane || actor?.ctx?.herdr_socket ? up && ours(actor) : sessionsLv.local(actor)),
        agent(st, actorId) {
          const s = sessionsLv.agent(st, actorId);
          if (s) return s;
          const actor = st.actors?.[actorId];
          if (actor && !ours(actor)) return null;
          const a = find(st, actorId);
          return a ? asAgent(a, actorId, st.coordinator === actorId ? 'coordinator' : 'subagent') : null;
        },
      };
    },
    /** The herdr agents of plan `st` (its actors that run in herdr panes), as cockpit agents. */
    agentsOf(st) {
      const out = [];
      for (const id of Object.keys(st.actors || {})) {
        const actor = st.actors[id];
        if (!ours(actor)) continue;
        const a = find(st, id);
        if (!a || out.some((x) => x.handle === `herdr:${a.pane_id}`)) continue;
        const task = st.order?.find((tid) => st.tasks[tid].assignee === id && !st.tasks[tid].children?.length && st.tasks[tid].status === 'in_progress') || null;
        out.push({ ...asAgent(a, id, st.coordinator === id ? 'coordinator' : 'subagent'), plan: st.id, task });
      }
      return out;
    },
  };
}

// ---------- input: what the browser's terminal sends -> herdr's text and key names ----------
const SEQ = {
  '\r': 'enter',
  '\n': 'enter',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\t': 'tab',
  '\x1b': 'esc',
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
  '\x1b[Z': 'shift+tab',
};

/**
 * What a terminal sent (`data`, as xterm.js gives it) as herdr input: [{text} | {keys}], in
 * order. Keys herdr has no name for (Home, End, Delete, Page Up/Down, F-keys) are dropped.
 */
export function inputOf(data) {
  const out = [];
  const text = (s) => (out.at(-1)?.text !== undefined ? (out.at(-1).text += s) : out.push({ text: s }));
  const key = (k) => (out.at(-1)?.keys ? out.at(-1).keys.push(k) : out.push({ keys: [k] }));
  // a paste (bracketed): its text as one
  const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
  if (paste) return [{ text: paste[1] }];
  for (let i = 0; i < data.length; ) {
    const rest = data.slice(i);
    if (rest[0] === '\x1b') {
      const csi = /^\x1b(\[[0-9;?]*[ -/]*[@-~]|O[A-Za-z])/.exec(rest);
      if (csi) {
        if (SEQ[csi[0]]) key(SEQ[csi[0]]);
        i += csi[0].length;
        continue;
      }
      // alt+<char>
      if (rest.length > 1 && rest[1] >= ' ' && rest[1] !== '\x7f') {
        key(`alt+${rest[1].toLowerCase()}`);
        i += 2;
        continue;
      }
      key('esc');
      i += 1;
      continue;
    }
    const c = rest[0];
    if (SEQ[c]) key(SEQ[c]);
    else if (c < ' ') key(`ctrl+${String.fromCharCode(c.charCodeAt(0) + 96)}`);
    else {
      text(c);
    }
    i += c.length;
  }
  return out;
}

// ---------- the mirror of one pane ----------
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, '');

/** A frame that draws a screen over the last one in place (no clearing: no flicker). */
export function frameOf(text, rows) {
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  // more lines than rows (herdr's read can have one more): the last ones, where the prompt is
  const shown = rows && lines.length > rows ? lines.slice(-rows) : lines;
  let out = '\x1b[?25l';
  for (let i = 0; i < shown.length; i++) out += `\x1b[${i + 1};1H\x1b[0m${shown[i]}\x1b[0m\x1b[K`;
  // clear what is below (a full screen has nothing below: moving past the last row would
  // land on it, and clear it)
  if (!rows || shown.length < rows) out += `\x1b[${shown.length + 1};1H\x1b[0m\x1b[J`;
  // the cursor (hidden) to the start of the bottom row: the browser's input field follows it,
  // and typing scrolls it into view: there, never sideways off the left (where prompts are)
  out += `\x1b[${rows || Math.max(1, shown.length)};1H`;
  return out;
}

/**
 * Mirror herdr pane `pane` to `send` ({ev, id, ...} as the session daemon's terminal
 * events): 'screen' frames while it changes, 'exit' when the pane is gone. Returns
 * {input(data), stop()}.
 */
export function mirrorPane(socket, pane, id, send, { fastMs = 120, slowMs = 800 } = {}) {
  let stopped = false;
  let last = '';
  let size = '';
  let lastChange = Date.now();
  let lastInput = 0;
  let timer = null;
  let queue = Promise.resolve();
  let sizeAt = 0;
  let cols = 0;
  let rows = 0;
  async function size_() {
    const [l, g] = await Promise.all([herdrCall(socket, 'pane.layout', { pane_id: pane }), herdrCall(socket, 'pane.get', { pane_id: pane })]);
    const rect = l.layout?.panes?.find((p) => p.pane_id === pane)?.rect;
    rows = g.pane?.scroll?.viewport_rows || rect?.height || 24;
    cols = rect?.width || 80;
  }
  async function tick() {
    if (stopped) return;
    try {
      if (Date.now() - sizeAt > 3000) (sizeAt = Date.now()), await size_();
      const r = await herdrCall(socket, 'pane.read', { pane_id: pane, source: 'visible', format: 'ansi', strip_ansi: false });
      const text = r.read?.text ?? '';
      const sz = `${cols}x${rows}`;
      if (text !== last || sz !== size) {
        // the widest line, if herdr's layout under-reports (borders): never cut a line
        const width = Math.max(cols, ...text.split('\n').map((l) => stripAnsi(l).length));
        send({ ev: last ? 'screen' : 'replay', id, cols: width, rows, data: frameOf(text, rows), mirror: 'herdr' });
        last = text;
        size = sz;
        lastChange = Date.now();
      }
    } catch (e) {
      if (/pane_not_found|not found|unknown pane/i.test(`${e.code} ${e.message}`)) {
        stopped = true;
        return send({ ev: 'exit', id, code: 0 });
      }
    }
    if (stopped) return;
    const busy = Date.now() - Math.max(lastChange, lastInput) < 3000;
    timer = setTimeout(tick, busy ? fastMs : slowMs);
  }
  tick();
  return {
    input(data) {
      lastInput = Date.now();
      clearTimeout(timer);
      // in order, one after the other: herdr writes each request as it gets it
      for (const part of inputOf(String(data))) queue = queue.then(() => herdrCall(socket, 'pane.send_input', { pane_id: pane, ...part }).catch(() => {}));
      queue = queue.then(() => !stopped && (clearTimeout(timer), (timer = setTimeout(tick, 30))));
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
