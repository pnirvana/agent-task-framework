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
// (Homebrew postgresql@16, or $ATF_TEST_PG_BIN). A team at work: scripts/demo.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { setupTeam, startWebs, stopOnSignal, tilde } from './team.mjs';

const argv = process.argv.slice(2);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const dir = path.resolve(tilde(flag('dir', '~/atf-devpods')));
const people = flag('people', 'lea,greg').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

if (argv[0] === 'reset') {
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`removed ${dir}`);
  process.exit(0);
}
let team;
try {
  team = await setupTeam({ dir, people, logins: !argv.includes('--no-logins') });
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const webs = startWebs({ homes: team.homes, port0: Number(flag('port', 7421)) });
console.log(`\nthe team's Postgres: 127.0.0.1:${team.pg.port} (admin / admin-secret) · everything in ${dir}`);
for (const x of webs) console.log(`${x.p.padEnd(6)} ${x.url}   (home ${x.home}; a shell as them: HOME=${x.home} XDG_CONFIG_HOME=${x.home}/.config …, or its terminal in atf-web)`);
console.log('Ctrl-C stops them all; started again, everything is as it was.\n');
stopOnSignal({ webs, pg: team.pg });
