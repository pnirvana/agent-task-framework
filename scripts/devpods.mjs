#!/usr/bin/env node
// A team on one machine, to try shared plans (docs/team-plans.md) without devpods: a local
// Postgres as the team's server, and per person a devpod of their own (a home folder: their
// git identity, ATF config with [team], projects, registry, sync process, sessions) with its
// own atf-web on its own port. Open each URL in its own browser window.
//
//   node scripts/devpods.mjs [--people lea,greg] [--port 7421] [--dir ~/atf-devpods]
//                            [--no-logins]
//   node scripts/devpods.mjs reset [--dir …]     everything gone (Postgres, homes, plans)
//
// The folder stays: start it again and everyone's plans are where they were. --no-logins:
// the devpods do not see your harness logins (~/.claude, ~/.pi, ~/.copilot, opencode),
// linked into each home by default so coordinators and agents can run. Needs PostgreSQL 16
// (Homebrew postgresql@16, or $ATF_TEST_PG_BIN).
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPg } from '../test/pg-server.mjs';
import { schemaSql } from '../src/remotes/postgres.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, '..', 'adapters', 'web', 'server.mjs');
const argv = process.argv.slice(2);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const tilde = (p) => p.replace(/^~(?=$|\/)/, os.homedir());
const dir = path.resolve(tilde(flag('dir', '~/atf-devpods')));
const people = flag('people', 'lea,greg').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const port0 = Number(flag('port', 7421));
const LOGINS = ['.claude', '.claude.json', '.pi', '.copilot', '.config/github-copilot', '.config/opencode', '.local/share/opencode', '.config/gh'];

if (argv[0] === 'reset') {
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`removed ${dir}`);
  process.exit(0);
}
for (const p of people) if (!/^[a-z][a-z0-9-]{0,30}$/.test(p)) throw new Error(`a person's name: lowercase letters, digits, dashes (${p})`);

// ---- the team's server
const pgPortFile = path.join(dir, 'pg', 'port');
const pgPort = fs.existsSync(pgPortFile) ? Number(fs.readFileSync(pgPortFile, 'utf8')) : null;
const pg = await startPg({ keep: path.join(dir, 'pg'), port: pgPort });
if (!pg) {
  console.error('no PostgreSQL to run: brew install postgresql@16 (or set $ATF_TEST_PG_BIN)');
  process.exit(1);
}
fs.writeFileSync(pgPortFile, String(pg.port));
pg.psql(`set client_min_messages = warning;\n${schemaSql()}`); // made once, again harmless (create … if not exists, or replace)
const pw = (p) => `${p}-pw`;
for (const p of people) {
  const role = p === 'greg' ? 'greg-dev' : p; // the test server lets `greg` in only with a plain password over TLS
  pg.psql(`set client_min_messages = warning; do $$ begin if not exists (select from pg_roles where rolname = '${role}') then create role "${role}" login password '${pw(p)}'; end if; end $$; grant atf_team to "${role}";
    insert into atf_people (role, email, name) values ('${role}', '${p}@example.test', '${p[0].toUpperCase() + p.slice(1)}') on conflict (role) do nothing;`);
}

// ---- a devpod per person
const webs = [];
const envOf = (home) => {
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_RUNTIME_DIR: path.join(home, '.run') };
  for (const k of Object.keys(env)) if (k.startsWith('ATF_') || k.startsWith('GIT_') || k.startsWith('HERDR_')) delete env[k];
  delete env.TMUX;
  env.USER = env.LOGNAME = path.basename(home); // agents' and coordinators' default names: theirs
  env.ATF_HERDR_SOCKET = ''; // its agents' sessions: this devpod's own (atf-sessions), not your herdr
  return env;
};
for (const [i, p] of people.entries()) {
  const home = path.join(dir, p);
  const role = p === 'greg' ? 'greg-dev' : p;
  for (const d of ['.config/atf', '.local/state', '.run', 'projects']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.chmodSync(path.join(home, '.run'), 0o700);
  const Name = p[0].toUpperCase() + p.slice(1);
  fs.writeFileSync(path.join(home, '.gitconfig'), `[user]\n\temail = ${p}@example.test\n\tname = ${Name}\n[init]\n\tdefaultBranch = main\n`);
  const cfg = path.join(home, '.config', 'atf', 'config.toml');
  if (!fs.existsSync(cfg))
    fs.writeFileSync(
      cfg,
      `# ${Name}'s devpod (scripts/devpods.mjs)\n[team]\nhost = "127.0.0.1"\nport = ${pg.port}\ndatabase = "postgres"\nuser = "${role}"\nssl = "require"\ntoken_command = "echo ${pw(p)}"\n\n[web]\nprojects_dir = "~/projects"\n`,
    );
  if (!argv.includes('--no-logins'))
    for (const l of LOGINS) {
      const from = path.join(os.homedir(), l);
      const to = path.join(home, l);
      if (!fs.existsSync(from) || fs.existsSync(to) || fs.lstatSync(path.dirname(to), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.symlinkSync(from, to);
    }
  const env = envOf(home);
  const port = port0 + i;
  const url = execFileSync(process.execPath, [WEB, 'url', '--port', String(port)], { env }).toString().trim();
  const w = spawn(process.execPath, [WEB, '--port', String(port), '--no-stats'], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
  const say = (d) => String(d).split('\n').filter(Boolean).forEach((l) => console.log(`${p.padEnd(6)} ${l}`));
  w.stdout.on('data', say);
  w.stderr.on('data', say);
  w.on('exit', (c) => console.log(`${p.padEnd(6)} atf-web exited (${c})`));
  webs.push({ p, w, url, home });
}
console.log(`\nthe team's Postgres: 127.0.0.1:${pg.port} (admin / admin-secret) · everything in ${dir}`);
for (const x of webs) console.log(`${x.p.padEnd(6)} ${x.url}   (home ${x.home}; a shell as them: HOME=${x.home} XDG_CONFIG_HOME=${x.home}/.config …, or its terminal in atf-web)`);
console.log('Ctrl-C stops them all; started again, everything is as it was.\n');

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  for (const x of webs) x.w.kill('SIGTERM');
  await Promise.all(webs.map((x) => new Promise((r) => (x.w.exitCode !== null ? r() : x.w.once('exit', r)))));
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
