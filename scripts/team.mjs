// A team on one machine (scripts/devpods.mjs, scripts/demo.mjs): a local Postgres as the
// team's server, and per person a devpod of their own (a home folder: their git identity,
// ATF config with [team], projects, registry, sync process, sessions) with its own atf-web
// on its own port. Needs PostgreSQL 16 (Homebrew postgresql@16, or $ATF_TEST_PG_BIN).
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPg } from '../test/pg-server.mjs';
import { schemaSql } from '../src/remotes/postgres.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ATF = path.join(HERE, '..', 'bin', 'atf.mjs');
const WEB = path.join(HERE, '..', 'adapters', 'web', 'server.mjs');
// your harness logins, linked into each home so coordinators and agents can run
const LOGINS = ['.claude', '.claude.json', '.pi', '.copilot', '.config/github-copilot', '.config/opencode', '.local/share/opencode', '.config/gh'];
export const tilde = (p) => p.replace(/^~(?=$|\/)/, os.homedir());
const Cap = (p) => p[0].toUpperCase() + p.slice(1);

/** A person's devpod environment: their home, nothing of yours (ATF_, GIT_, HERDR_, tmux). */
export function envOf(home) {
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_RUNTIME_DIR: path.join(home, '.run') };
  for (const k of Object.keys(env)) if (k.startsWith('ATF_') || k.startsWith('GIT_') || k.startsWith('HERDR_')) delete env[k];
  delete env.TMUX;
  env.USER = env.LOGNAME = path.basename(home); // agents' and coordinators' default names: theirs
  env.ATF_HERDR_SOCKET = ''; // its agents' sessions: this devpod's own (atf-sessions), not your herdr
  return env;
}

/**
 * The team's server and each person's home, made once (again: as they are). `config`: more
 * of each person's ATF config (TOML), written with it the first time. -> {pg, homes}
 */
export async function setupTeam({ dir, people, logins = true, config = () => '' }) {
  for (const p of people) if (!/^[a-z][a-z0-9-]{0,30}$/.test(p)) throw new Error(`a person's name: lowercase letters, digits, dashes (${p})`);
  fs.mkdirSync(dir, { recursive: true });
  const pgPortFile = path.join(dir, 'pg', 'port');
  const pgPort = fs.existsSync(pgPortFile) ? Number(fs.readFileSync(pgPortFile, 'utf8')) : null;
  const pg = await startPg({ keep: path.join(dir, 'pg'), port: pgPort });
  if (!pg) throw new Error('no PostgreSQL to run: brew install postgresql@16 (or set $ATF_TEST_PG_BIN)');
  fs.writeFileSync(pgPortFile, String(pg.port));
  pg.psql(`set client_min_messages = warning;\n${schemaSql()}`); // made once, again harmless (create … if not exists, or replace)
  const pw = (p) => `${p}-pw`;
  const roleOf = (p) => (p === 'greg' ? 'greg-dev' : p); // the test server lets `greg` in only with a plain password over TLS
  for (const p of people)
    pg.psql(`set client_min_messages = warning; do $$ begin if not exists (select from pg_roles where rolname = '${roleOf(p)}') then create role "${roleOf(p)}" login password '${pw(p)}'; end if; end $$; grant atf_team to "${roleOf(p)}";
    insert into atf_people (role, email, name) values ('${roleOf(p)}', '${p}@example.test', '${Cap(p)}') on conflict (role) do nothing;`);
  const homes = {};
  for (const p of people) {
    const home = (homes[p] = path.join(dir, p));
    for (const d of ['.config/atf', '.local/state', '.run', 'projects']) fs.mkdirSync(path.join(home, d), { recursive: true });
    fs.chmodSync(path.join(home, '.run'), 0o700);
    fs.writeFileSync(path.join(home, '.gitconfig'), `[user]\n\temail = ${p}@example.test\n\tname = ${Cap(p)}\n[init]\n\tdefaultBranch = main\n`);
    const cfg = path.join(home, '.config', 'atf', 'config.toml');
    if (!fs.existsSync(cfg))
      fs.writeFileSync(cfg, `# ${Cap(p)}'s devpod (scripts/team.mjs)\n[team]\nenabled = true\nhost = "127.0.0.1"\nport = ${pg.port}\ndatabase = "postgres"\nuser = "${roleOf(p)}"\nssl = "require"\ntoken_command = "echo ${pw(p)}"\n\n[web]\nprojects_dir = "~/projects"\n${config(p, home)}`);
    if (logins)
      for (const l of LOGINS) {
        const from = path.join(os.homedir(), l);
        const to = path.join(home, l);
        if (!fs.existsSync(from) || fs.existsSync(to) || fs.lstatSync(path.dirname(to), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.symlinkSync(from, to);
      }
  }
  return { pg, homes };
}

/** atf as a person, in `cwd`: its JSON (`json`), else its output. */
export function atfAs(home, cwd, args, { json = false, env = {} } = {}) {
  const out = execFileSync(process.execPath, [ATF, ...args, ...(json ? ['--json'] : [])], { cwd, env: { ...envOf(home), ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  return json ? JSON.parse(out) : out;
}
/** git as a person. */
export const gitAs = (home, cwd, args) => execFileSync('git', args, { cwd, env: envOf(home), stdio: ['ignore', 'pipe', 'pipe'] }).toString();

/** Each person's atf-web, on port0, port0 + 1, …: -> [{p, url, w}] (their output, prefixed). */
export function startWebs({ homes, port0, log = console.log }) {
  return Object.entries(homes).map(([p, home], i) => {
    const env = envOf(home);
    const port = port0 + i;
    const url = execFileSync(process.execPath, [WEB, 'url', '--port', String(port)], { env }).toString().trim();
    const w = spawn(process.execPath, [WEB, '--port', String(port), '--no-stats'], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
    const say = (d) => String(d).split('\n').filter(Boolean).forEach((l) => log(`${p.padEnd(6)} ${l}`));
    w.stdout.on('data', say);
    w.stderr.on('data', say);
    w.on('exit', (c) => log(`${p.padEnd(6)} atf-web exited (${c})`));
    return { p, url, w, home, port };
  });
}

/** Ctrl-C (or SIGTERM): atf-webs, then Postgres; `before`: anything else first. */
export function stopOnSignal({ webs, pg, before = async () => {} }) {
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await before();
    for (const x of webs) x.w.kill('SIGTERM');
    await Promise.all(webs.map((x) => new Promise((r) => (x.w.exitCode !== null ? r() : x.w.once('exit', r)))));
    await pg.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return stop;
}
