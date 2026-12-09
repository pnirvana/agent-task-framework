#!/usr/bin/env node
// A team at work on one machine (docs/team-plans.md, "Trying it on one machine"): Lea and
// Greg, each with a devpod of their own (scripts/team.mjs: a home, atf-web), share a plan
// for a small library app ("Late fees") that both have cloned.
//
//   node scripts/demo.mjs sim  [--speed 1] [--port 7441] [--dir ~/atf-demo/sim]
//        Simulated agents, cheap: a pretend harness (scripts/demo-agent.mjs) runs as the
//        coordinators and agents, in real sessions through ATF's launcher. Both
//        coordinators start at once; Lea's plans the feature, each starts its person's
//        agents. Answer, review, take things up in atf-web as Lea and Greg; it takes a few
//        minutes (--speed 2: faster).
//   node scripts/demo.mjs real [--kind claude] [--port 7451] [--dir ~/atf-demo/real]
//        Real agents (your harness logins; it costs tokens): the same team, repository and
//        plan (its goal and design document, no tasks), shared and joined. Start Lea's
//        coordinator in her atf-web and plan with it; Greg starts his when he joins in.
//   node scripts/demo.mjs planned [--kind claude] [--port 7471] [--dir ~/atf-demo/planned]
//        Real agents, the plan already shaped (docs/team-plans.md, A coordinator's focus):
//        two topics someone would take and coordinate (T1, T2), an ordinary task one agent
//        does (T3), a large one with two topics of its own (T4: T4.1, T4.2). All nobody's:
//        take one in atf-web, Coordinate it, and work on it as on a plan.
//   node scripts/demo.mjs reset sim|real|planned  start over (everything of that demo gone)
//
// Started again, a demo goes on where it was. Ctrl-C stops it (atf-web, sessions, Postgres).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupTeam, startWebs, stopOnSignal, atfAs, gitAs, tilde } from './team.mjs';
import { call } from '../src/sessions.mjs';

// ---------------------------------------------------------------- the library app
const APP = {
  '.gitignore': '.atf/\nnode_modules/\n',
  'README.md': '# Library\n\nThe library\'s lending system: members, items, loans.\n\n## Loans\n\nA member borrows an item for a loan period (books 28 days, media 7, reference 2).\n',
  'package.json': JSON.stringify({ name: 'library', version: '0.4.0', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  'src/loans.js': "// Loans: who has which item, since when\nexport function lend(member, item, start = new Date()) {\n  if (member.loans.length >= 10) throw new Error('at most 10 loans');\n  const loan = { member: member.id, item, start };\n  member.loans.push(loan);\n  return loan;\n}\n\nexport function giveBack(member, loan) {\n  member.loans = member.loans.filter((l) => l !== loan);\n}\n",
  'src/web/member.js': "// The member area\nexport function memberPage(member) {\n  const rows = member.loans.map((l) => `<tr><td>${l.item.title}</td></tr>`);\n  return `<h1>Your loans</h1><table>${rows.join('')}</table>`;\n}\n",
  'docs/late-fees.md': '# Late fees\n\nMembers who bring an item back late pay a fee, so that popular items come back.\n\n## Rules\n\n- A fee per day late, per item type: books 0.20, media 0.50, reference 1.00 (placeholders: the bursar decides the amounts).\n- At most: books 10, media 20, reference 30 per item.\n- A grace period of 3 days after the due date before fees start.\n\n## Members\n\n- Their fees on a page in the member area: per loan, and how the fee came about.\n- An email the day before a loan is due, and one when fees start.\n\n## Open\n\n- Do the fees apply to staff loans?\n- Who tells the student office?\n',
};

// planned: the plan shaped already (Lea added them, after sharing: nobody's), outline ids
const PLANNED = [
  { title: 'Fee rules', desc: 'How a late fee comes about: per item type a fee per day late (books 0.20, media 0.50, reference 1.00: placeholders until the bursar decides), a cap per item (10, 20, 30), a grace period of 3 days after the due date. A module computing the fee for a loan on a given day, with tests. Open: do the fees apply to staff loans? See docs/late-fees.md.' },
  { title: "The member's fee page", desc: "In the member area, a page listing each loan's fee and how it came about (days late, rate, cap, grace period), and the total owed. Uses the fee rules (T1). See docs/late-fees.md, Members.", deps: ['T1'] },
  { title: 'Late fees in the README', desc: 'A short section in README.md: what late fees are, the rates and caps, the grace period, where members see them. Small: one agent.' },
  { title: 'Reminders', desc: 'Members are told before and when fees start, by email: two parts, each a topic of its own. Needs a way to send email (there is none yet) and a daily job that finds the loans concerned.' },
  { parent: 'T4', title: 'Due-date email', desc: 'An email the day before a loan is due: which items, the due date, what a day late costs. The daily job and the email sending start here.' },
  { parent: 'T4', title: 'Fee-start notice', desc: 'An email when fees start (the grace period over): the items, the fee so far, how it grows, the cap. Uses the fee rules (T1).', deps: ['T1'] },
];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const resetting = argv[0] === 'reset';
const mode = resetting ? argv[1] : argv[0];
if (!['sim', 'real', 'planned'].includes(mode)) {
  console.error('usage: node scripts/demo.mjs sim|real|planned [--port P] [--dir D] [--speed N] [--kind K]\n       node scripts/demo.mjs reset sim|real|planned');
  process.exit(2);
}
const dir = path.resolve(tilde(flag('dir', `~/atf-demo/${mode}`)));
const people = ['lea', 'greg'];
const socketOf = (home) => path.join(home, '.run', `atf-${process.getuid()}`, 'sessiond.sock');
const shutdownSessions = (homes) => {
  for (const home of Object.values(homes))
    try {
      call({ op: 'shutdown' }, socketOf(home));
    } catch {}
};
if (resetting) {
  shutdownSessions(Object.fromEntries(people.map((p) => [p, path.join(dir, p)])));
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`removed ${dir}`);
  process.exit(0);
}

// ---- the team: in sim, the pretend harness is everyone's agent kind
const kind = mode === 'sim' ? 'demo' : flag('kind', 'claude');
const speed = Number(flag('speed', 1)) || 1;
const config = () =>
  mode === 'sim'
    ? `\n[sessions]\nagent_kind = "demo"\n\n[sessions.agents.demo]\nbin = ${JSON.stringify(process.execPath)}\nstart = [${JSON.stringify(path.join(HERE, 'demo-agent.mjs'))}]\nprompt = ["{prompt}"]\n\n[sessions.agents.demo.env]\nDEMO_SPEED = "${speed}"\n`
    : `\n[sessions]\nagent_kind = "${kind}"\n`;
let team;
try {
  team = await setupTeam({ dir, people, config });
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const { homes } = team;
// a speed given again: this run's
if (mode === 'sim')
  for (const home of Object.values(homes)) {
    const f = path.join(home, '.config', 'atf', 'config.toml');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/DEMO_SPEED = "[^"]*"/, `DEMO_SPEED = "${speed}"`));
  }

// ---- the library app, cloned by both; the plan, shared by Lea, joined by Greg
const origin = path.join(dir, 'library.git');
const clone = (p) => path.join(homes[p], 'projects', 'library');
const stateFile = path.join(dir, 'demo.json');
let demo = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
if (!demo) {
  console.log('setting up the demo: the library app, the plan, shared and joined…');
  fs.rmSync(origin, { recursive: true, force: true });
  gitAs(homes.lea, dir, ['init', '-q', '--bare', origin]);
  const seed = path.join(dir, 'seed');
  fs.rmSync(seed, { recursive: true, force: true });
  for (const [f, text] of Object.entries(APP)) {
    fs.mkdirSync(path.dirname(path.join(seed, f)), { recursive: true });
    fs.writeFileSync(path.join(seed, f), text);
  }
  gitAs(homes.lea, seed, ['init', '-q']);
  gitAs(homes.lea, seed, ['add', '.']);
  gitAs(homes.lea, seed, ['commit', '-q', '-m', 'The library app']);
  gitAs(homes.lea, seed, ['push', '-q', origin, 'HEAD:main']);
  fs.rmSync(seed, { recursive: true, force: true });
  for (const p of people) {
    fs.rmSync(clone(p), { recursive: true, force: true });
    gitAs(homes[p], path.dirname(clone(p)), ['clone', '-q', origin, clone(p)]);
  }
  // Lea's coordinator-to-be makes the plan (hannibal: Lea's); Lea shares it
  atfAs(homes.lea, clone('lea'), ['init']);
  const coord = { ATF_ACTOR: 'hannibal', ATF_ROLE: 'coordinator' };
  const made = atfAs(homes.lea, clone('lea'), ['plan', 'new', 'Late fees', '--goal', 'Members pay late fees for overdue loans, see what they owe and why, and are reminded before it happens', '--doc', 'docs/late-fees.md'], { json: true, env: coord });
  const plan = made.plan;
  if (mode === 'sim') atfAs(homes.lea, clone('lea'), ['plan', 'update', '--harness', 'demo'], { env: coord });
  atfAs(homes.lea, clone('lea'), ['plan', 'share']);
  // planned: the plan already shaped (after sharing: its top-level tasks are nobody's)
  if (mode === 'planned') {
    const lea = { ATF_ACTOR: 'human', ATF_ROLE: 'human' };
    for (const t of PLANNED) atfAs(homes.lea, clone('lea'), ['add', t.title, '--desc', t.desc, ...(t.parent ? ['--parent', t.parent] : []), ...(t.deps ?? []).flatMap((d) => ['--dep', d])], { env: lea });
  }
  atfAs(homes.greg, path.dirname(clone('greg')), ['plan', 'join', plan, '--dir', clone('greg')]);
  demo = { plan, mode, at: new Date().toISOString() };
  fs.writeFileSync(stateFile, JSON.stringify(demo, null, 2));
}

// ---- their atf-webs; in sim, both coordinators at work
const port0 = Number(flag('port', { sim: 7441, real: 7451, planned: 7471 }[mode]));
// a port taken (another demo, an atf-web left running): said, not a crash later
const free = (port) => new Promise((r) => { const srv = net.createServer().once('error', () => r(false)).once('listening', () => srv.close(() => r(true))).listen(port, '127.0.0.1'); });
for (const [i, p] of people.entries())
  if (!(await free(port0 + i))) {
    console.error(`port ${port0 + i} (${p}'s atf-web) is in use: another demo or atf-web runs there. Stop it, or choose others: --port <first port>`);
    await team.pg.stop();
    process.exit(1);
  }
const quiet = new Set(); // atf-web's own lines: only its errors
const webs = startWebs({ homes, port0, log: (l) => /error|exited|warn/i.test(l) && !quiet.has(l) && (quiet.add(l), console.log(l)) });
const up = async (port) => {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);
      return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
};
for (const w of webs) await up(w.port);
if (mode === 'sim')
  for (const p of people) {
    try {
      console.log(`${p.padEnd(6)} ${atfAs(homes[p], clone(p), ['coordinate', demo.plan]).trim().split('\n')[0]}`);
    } catch (e) {
      console.log(`${p.padEnd(6)} coordinator not started: ${(e.stderr?.toString() || e.message).trim().split('\n')[0]}`);
    }
  }

console.log(`\n${mode === 'sim' ? 'Simulated' : mode === 'planned' ? 'Real-agent, planned' : 'Real-agent'} team demo · plan "Late fees" (${demo.plan}) · everything in ${dir}\n`);
for (const x of webs) console.log(`  ${x.p.padEnd(5)} ${x.url}&lens=plan`);
console.log(
  mode === 'sim'
    ? `\nOpen each in its own browser window. Lea's coordinator plans 7 tasks; agents start on both devpods.
What waits for people:
  · Lea: the question on T2 (the grace period), her review of T2, her task T5 (the bursar)
  · Greg: an agent asking in its terminal to run npm install (Needs you → Terminal → y), his review of T4
  · Nobody yet: Q1 (staff loans) and T6 (the student office): take them up, give them to someone
Ctrl-C stops the demo; started again it goes on. Start over: node scripts/demo.mjs reset sim`
    : mode === 'planned'
      ? `\nOpen each in its own browser window. The plan is shaped, every task nobody's yet:
  T1 Fee rules · T2 The member's fee page        topics to take and coordinate
  T3 Late fees in the README                     an ordinary task: one agent does it
  T4 Reminders: T4.1 Due-date email, T4.2 Fee-start notice   a large one, two topics in it
Take one (its page: Take it), then Coordinate it: a coordinator of its own works on it as on
a plan, knowing the whole plan. The plan's coordinator (Start coordinator) adds topics, or
T3 for one agent. Agents: ${kind} (--kind), with your logins; it costs tokens.
Ctrl-C stops the demo; started again it goes on. Start over: node scripts/demo.mjs reset planned`
      : `\nOpen each in its own browser window. In Lea's: the plan → Start coordinator, and plan the
feature with it (the design document is docs/late-fees.md). Greg: Start coordinator in his
when there is work for him. Agents: ${kind} (--kind), with your logins; it costs tokens.
Ctrl-C stops the demo; started again it goes on. Start over: node scripts/demo.mjs reset real`,
);
stopOnSignal({ webs, pg: team.pg, before: async () => shutdownSessions(homes) });
