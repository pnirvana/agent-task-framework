#!/usr/bin/env node
// ATF's session daemon (docs/webui-design.md §4.1): holds the agents' terminals, so they
// outlive the browser and the terminal that started them. One per ATF instance (a config
// folder: yours, or a test setup's own XDG_CONFIG_HOME), a Unix socket only its owner can
// open, newline-delimited JSON. It runs the sync of shared plans (src/syncd.mjs). Stopping
// atf-web stops it, its sessions and the sync (unless another atf-web of the instance is
// connected); atf-web replaces one that runs older code.
//
// A terminal per session, without native modules:
//   Linux:  util-linux `script` (accepts a pipe on stdin, >= 2.35)
//   macOS:  python3's pty module (development: macOS `script` needs a tty on stdin)
// The session first prints its tty and pid in a private OSC sequence (stripped here), so
// it can be resized from outside with `stty -F <tty>`: the kernel then sends SIGWINCH.
//
// Requests carry an optional `rid`; every request with one gets {ev:'ok', rid, …} or
// {ev:'error', rid, message} back.
//   {op:'list'}                                   -> ok {list}
//   {op:'create', id?, name, argv | cmd, cwd, env, cols, rows, meta, attach?}  -> ok {id}
//   {op:'attach', id} -> replay {id, data, cols, rows, exited, code}, then out events
//   {op:'detach', id} {op:'input', id, data} {op:'resize', id, cols, rows}: the size of the
//   client that typed last (others watching keep their wish until they type)
//   {op:'resizes', id} -> ok {list}: its last resizes, who asked and why
//   {op:'kill', id}    hang up (the session stays listed, exited)
//   {op:'remove', id}  hang up and forget it
//   {op:'hello', web?: {port, pid}} -> ok {pid, started, code, sessions, webs}: what runs
//                      (web: the connection is an atf-web's, until it closes)
//   {op:'shutdown', ifLastWeb?} hang up every session and exit -> ok {ended}; ifLastWeb: only
//                      when no other atf-web is connected, else ok {kept: true, webs}
// Events (to every client): {ev:'sessions', list}, {ev:'exit', id, code};
// to attached clients: {ev:'replay', …}, {ev:'out', id, data}, {ev:'size', id, cols, rows}
// (another client resized it).
// A session's `meta` (root, plan, actor, task, role, kind, session) is the launcher's:
// it finds a task's agent by it, without a registry of its own.
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { answerColors } from './termcolors.mjs';

/**
 * The daemon's socket: $ATF_SESSIOND_SOCKET, else in $XDG_RUNTIME_DIR (or the temp dir),
 * owner only: sessiond.sock for your config folder (~/.config/atf), one of its own for
 * another (a test setup's XDG_CONFIG_HOME: its own daemon, its own sync).
 */
export function socketPath() {
  if (process.env.ATF_SESSIOND_SOCKET) return process.env.ATF_SESSIOND_SOCKET;
  const dir = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `atf-${process.getuid()}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cfg = path.resolve(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
  const own = cfg === path.join(os.homedir(), '.config') ? '' : `-${crypto.createHash('sha1').update(cfg).digest('hex').slice(0, 10)}`;
  return path.join(dir, `sessiond${own}.sock`);
}

/**
 * The code this checkout runs: its src files' sizes and times (a pull changes it). The
 * daemon keeps the one it started with; atf-web replaces a daemon whose code differs.
 */
export function codeSig() {
  const src = path.dirname(new URL(import.meta.url).pathname);
  const h = crypto.createHash('sha1').update(src);
  for (const d of [src, path.join(src, 'remotes')])
    for (const f of (fs.existsSync(d) ? fs.readdirSync(d) : []).sort()) {
      if (!/\.(mjs|sql)$/.test(f)) continue;
      const st = fs.statSync(path.join(d, f));
      h.update(`${f}:${st.size}:${st.mtimeMs}\n`);
    }
  return h.digest('hex').slice(0, 12);
}
const CODE = codeSig();
const STARTED = Date.now();

const MAX_BUF = 2 << 20; // characters of output kept per session for replay
const MARK = /\x1b\]6973;tty;([^;\x07]*);(\d+)\x07/;
const sessions = new Map();
const clients = new Set();
const log = (...a) => process.env.ATF_SESSIOND_LOG && fs.appendFileSync(process.env.ATF_SESSIOND_LOG, `${new Date().toISOString()} ${a.join(' ')}\n`);

/** Shell quoting, for a session started from an argument list. */
export const sq = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);

function startPty({ cmd, cwd, env, cols, rows }) {
  const userShell = env.SHELL || '/bin/sh';
  const inner = `printf '\\033]6973;tty;%s;%s\\007' "$(tty)" "$$"; stty rows ${rows} cols ${cols}; export SHELL=${sq(userShell)}; exec ${cmd}`;
  const e = { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', SHELL: '/bin/sh' };
  if (process.platform === 'linux') return spawn('script', ['-qfec', inner, '/dev/null'], { cwd, env: e });
  const py = 'import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))';
  return spawn('python3', ['-c', py, '/bin/sh', '-c', inner], { cwd, env: e });
}

const info = (s) => ({ id: s.id, name: s.name, cmd: s.cmd, cwd: s.cwd, cols: s.cols, rows: s.rows, pid: s.pid ?? null, started: s.started, lastOutput: s.lastOutput, lastInput: s.lastInput, exited: s.exited, code: s.code, bracketedPaste: !!s.bracketedPaste, appState: s.appState || null, clients: s.clients.size, meta: s.meta });
const list = () => [...sessions.values()].map(info);
const send = (c, msg) => c.writable && c.write(JSON.stringify(msg) + '\n');
const broadcastList = () => clients.forEach((c) => send(c, { ev: 'sessions', list: list() }));

/** What a reattaching terminal needs: from the last switch to the alternate screen, if still on it. */
export function replayText(buf) {
  const on = buf.lastIndexOf('\x1b[?1049h');
  if (on >= 0 && on > buf.lastIndexOf('\x1b[?1049l')) return buf.slice(on);
  return buf;
}

function create(req) {
  const id = req.id || crypto.randomBytes(4).toString('hex');
  if (sessions.has(id)) throw new Error(`session ${id} exists`);
  const cols = req.cols || 120,
    rows = req.rows || 32;
  const cwd = req.cwd ? req.cwd.replace(/^~(?=\/|$)/, os.homedir()) : os.homedir();
  const cmd = req.argv?.length ? req.argv.map(sq).join(' ') : req.cmd || '$SHELL -l';
  // the client's environment as given (it knows what the agent needs), else the daemon's
  const proc = startPty({ cmd, cwd, env: req.env || process.env, cols, rows });
  const s = { id, name: req.name || req.argv?.[0] || req.cmd || 'shell', cmd, cwd, cols, rows, proc, tty: null, buf: '', pending: '', started: Date.now(), lastOutput: Date.now(), lastInput: null, exited: false, code: null, clients: new Set(), meta: req.meta || {} };
  const dec = new StringDecoder('utf8');
  proc.stdout.on('data', (d) => {
    let text = dec.write(d);
    if (!s.tty) {
      // the marker comes first; hold output back until it is complete
      s.pending += text;
      const m = s.pending.match(MARK);
      if (!m) return s.pending.length > 4096 && ((text = s.pending), (s.pending = ''), (s.tty = '?'), out(s, text));
      s.tty = m[1];
      s.pid = Number(m[2]); // the agent: leader of the terminal's session and process group
      text = s.pending.replace(MARK, '');
      s.pending = '';
      if (s.cols !== cols || s.rows !== rows) resize(s, s.cols, s.rows);
      broadcastList();
    }
    out(s, text);
  });
  proc.stderr.on('data', (d) => out(s, d.toString()));
  proc.on('error', (e) => out(s, `\r\n[atf-sessiond] ${e.message}\r\n`));
  proc.on('exit', (code, sig) => {
    s.exited = true;
    s.code = code ?? sig;
    log('exit', id, s.code);
    for (const c of clients) send(c, { ev: 'exit', id, code: s.code });
    broadcastList();
  });
  sessions.set(id, s);
  log('create', id, cmd, cwd);
  broadcastList();
  return s;
}

function out(s, text) {
  if (!text) return;
  s.lastOutput = Date.now();
  // does the program take bracketed paste (CSI ?2004 h/l)? Clients paste prompts that way
  const on = text.lastIndexOf('\x1b[?2004h'),
    off = text.lastIndexOf('\x1b[?2004l');
  if (on > off) s.bracketedPaste = true;
  else if (off > on) s.bracketedPaste = false;
  // the program's own state report (Copilot: OSC 7501;state=idle|working|blocked[:app=…][:kind=…])
  const scan = (s.oscTail || '') + text;
  let st = null;
  for (const m of scan.matchAll(/\x1b\]7501;state=(\w+)((?::[\w-]+=[^:\x07\x1b]*)*)/g)) st = m;
  if (st) s.appState = { state: st[1], ...Object.fromEntries([...st[2].matchAll(/:([\w-]+)=([^:]*)/g)].map((x) => [x[1], x[2]])), at: Date.now() };
  s.oscTail = scan.slice(-256);
  // it asks for the terminal's colours and no terminal shows it: the cockpit's theme answers
  const { answer, rest } = answerColors((s.askTail || '') + text);
  s.askTail = rest;
  if (answer && !s.clients.size && !s.exited) s.proc.stdin.write(answer);
  s.buf += text;
  if (s.buf.length > MAX_BUF) {
    const cut = s.buf.indexOf('\n', s.buf.length - MAX_BUF / 2);
    s.buf = s.buf.slice(cut + 1);
  }
  for (const c of s.clients) send(c, { ev: 'out', id: s.id, data: text });
}

/** Like closing a terminal window: hang up the agent's process group (util-linux script ignores SIGHUP). */
function hangup(s) {
  if (s.exited) return;
  try {
    if (s.pid) process.kill(-s.pid, 'SIGHUP');
    else s.proc.kill('SIGTERM');
  } catch {
    s.proc.kill('SIGTERM');
  }
  setTimeout(() => s.exited || s.proc.kill('SIGKILL'), 5000).unref();
}

function resize(s, cols, rows) {
  s.cols = cols;
  s.rows = rows;
  if (!s.tty || s.tty === '?' || s.exited) return;
  execFile('stty', [process.platform === 'linux' ? '-F' : '-f', s.tty, 'cols', String(cols), 'rows', String(rows)], (err) => err && log('resize', s.id, err.message));
}

/** Session `s` at a size asked by client `c`; the others watching it learn it. */
function sized(s, c, cols, rows) {
  resize(s, cols, rows);
  for (const o of s.clients) if (o !== c) send(o, { ev: 'size', id: s.id, cols, rows });
}
/** Client `c` stopped watching `s`. */
function forget(s, c) {
  s.wants?.delete(c);
  if (s.driver === c) s.driver = null;
}

function handle(c, req) {
  const s = req.id && sessions.get(req.id);
  const need = () => {
    if (!s) throw new Error(`no session ${req.id}`);
    return s;
  };
  const ok = (extra = {}) => req.rid != null && send(c, { ev: 'ok', rid: req.rid, ...extra });
  switch (req.op) {
    case 'list':
      if (req.rid != null) return ok({ list: list() });
      return send(c, { ev: 'sessions', list: list() });
    case 'create': {
      const n = create(req);
      if (req.attach) n.clients.add(c), send(c, { ev: 'replay', id: n.id, data: '', cols: n.cols, rows: n.rows });
      return ok({ id: n.id });
    }
    case 'attach': {
      need().clients.add(c);
      send(c, { ev: 'replay', id: s.id, data: replayText(s.buf), cols: s.cols, rows: s.rows, exited: s.exited, code: s.code });
      broadcastList();
      return ok({ id: s.id });
    }
    case 'detach':
      need().clients.delete(c);
      forget(s, c);
      broadcastList();
      return ok();
    case 'input':
      if (!need().exited) s.proc.stdin.write(req.data), (s.lastInput = Date.now());
      // the viewer typing drives: its size, if it is not the one in effect
      if (s.driver !== c) {
        s.driver = c;
        const w = s.wants?.get(c);
        if (w && (w[0] !== s.cols || w[1] !== s.rows)) sized(s, c, ...w);
      }
      return ok();
    case 'resize': {
      const w = [Math.max(10, req.cols | 0), Math.max(4, req.rows | 0)];
      (need().wants ??= new Map()).set(c, w);
      // the viewer you last typed in decides the size; others watching (a terminal attached
      // somewhere, another page) keep their wish until you type there
      const applied = !s.driver || s.driver === c || !s.clients.has(s.driver);
      if (applied) sized(s, c, ...w);
      // who resized it and why, the last 20 (atf-sessions sizes)
      (s.resizes ??= []).push({ at: Date.now(), cols: w[0], rows: w[1], from: String(req.from || 'unknown').slice(0, 80), why: req.why ? String(req.why).slice(0, 40) : null, panel: req.panel ? String(req.panel).slice(0, 20) : null, applied });
      if (s.resizes.length > 20) s.resizes.shift();
      return ok();
    }
    case 'resizes':
      return ok({ list: need().resizes || [] });
    case 'kill':
      hangup(need());
      return ok();
    case 'remove':
      hangup(need());
      sessions.delete(s.id);
      broadcastList();
      return ok();
    case 'hello': {
      if (req.web) c.web = { port: req.web.port ?? null, pid: req.web.pid ?? null };
      return ok({ pid: process.pid, started: STARTED, code: CODE, sessions: [...sessions.values()].filter((x) => !x.exited).length, webs: [...clients].filter((x) => x.web).map((x) => x.web) });
    }
    case 'shutdown': {
      const others = [...clients].filter((x) => x !== c && x.web).map((x) => x.web);
      if (req.ifLastWeb && others.length) return ok({ kept: true, webs: others });
      const ended = [...sessions.values()].filter((x) => !x.exited).length;
      for (const x of sessions.values()) hangup(x);
      ok({ ended });
      log('shutdown');
      setTimeout(() => process.exit(0), 300);
      return;
    }
    default:
      throw new Error(`unknown op ${req.op}`);
  }
}

/**
 * One daemon per socket: whoever starts it (atf-web, atf-sessions, a launcher) may race
 * another starting at the same moment; the second one must not take the socket over (the
 * first one's clients and sessions would be cut off from new ones). A lock file next to
 * the socket holds the running daemon's pid; a lock of a process that is gone is taken.
 */
function claim(file) {
  const lock = `${file}.lock`;
  for (let i = 0; i < 3; i++) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      process.on('exit', () => {
        try {
          if (fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.rmSync(lock, { force: true });
        } catch {}
      });
      return true;
    } catch {
      let pid = 0;
      try {
        pid = Number(fs.readFileSync(lock, 'utf8'));
      } catch {}
      let alive = false;
      try {
        alive = !!pid && (process.kill(pid, 0), true);
      } catch (e) {
        alive = e.code === 'EPERM';
      }
      if (alive) return false;
      fs.rmSync(lock, { force: true }); // its daemon is gone
    }
  }
  return false;
}

/** Serve on `file`; null when another daemon already serves it (this one should exit). */
export function serve(file = socketPath()) {
  // sun_path: 104 bytes on macOS, 108 on Linux
  if (Buffer.byteLength(file) > 103) throw new Error(`socket path too long for a Unix socket (${Buffer.byteLength(file)} bytes): ${file}; set ATF_SESSIOND_SOCKET to a shorter one`);
  if (!claim(file)) {
    log('another daemon serves', file);
    return null;
  }
  // shared plans kept in sync while the daemon runs (src/syncd.mjs; one per machine)
  import('./syncd.mjs').then(({ startSync }) => startSync({ log: (m) => log('sync:', m) })).catch((e) => log('sync:', e.message));
  try {
    fs.unlinkSync(file);
  } catch {}
  const server = net.createServer((c) => {
    clients.add(c);
    let rest = '';
    c.setEncoding('utf8');
    c.on('data', (d) => {
      rest += d;
      let i;
      while ((i = rest.indexOf('\n')) >= 0) {
        const line = rest.slice(0, i);
        rest = rest.slice(i + 1);
        if (!line.trim()) continue;
        let req = {};
        try {
          req = JSON.parse(line);
          handle(c, req);
        } catch (e) {
          send(c, { ev: 'error', rid: req.rid, message: e.message });
        }
      }
    });
    const gone = () => {
      clients.delete(c);
      for (const s of sessions.values()) s.clients.delete(c), forget(s, c);
    };
    c.on('close', gone);
    c.on('error', gone);
  });
  server.listen(file, () => {
    fs.chmodSync(file, 0o600);
    log('listening', file, process.pid);
  });
  return server;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  process.on('SIGHUP', () => {}); // survive the terminal that started us
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0)); // the lock goes with it
  if (!serve()) process.exit(0);
}
