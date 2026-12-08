#!/usr/bin/env node
// A pretend harness for the simulated team demo (scripts/demo.mjs sim): started by ATF's
// launcher like any agent (the "demo" kind), in a real session with a live terminal, it
// writes through the real atf CLI. Only the thinking is scripted: the coordinator plans the
// demo feature, starts its agents (atf spawn), passes their questions to its person and
// their answers back, reviews; an agent works through its steps, writes files, asks, goes
// to review. Its status shows like Copilot's (OSC 7501: working, idle, blocked).
//
// The coordinator of the plan's person (Lea) plans; each task is held by one person (atf add
// --for), and only that person's coordinator starts its agents, reviews and approves it. DEMO_SPEED: faster (2) or slower (0.5).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerWaiter } from '../src/store.mjs';

const ATF = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'atf.mjs');
const SPEED = Math.max(0.1, Number(process.env.DEMO_SPEED) || 1);
const ME = (process.env.USER || 'lea').toLowerCase(); // the devpod's person
const EMAIL = `${ME}@example.test`; // (scripts/team.mjs)
const PLANNER = process.env.DEMO_PLANNER || 'lea';
const ROLE = process.env.ATF_ROLE || 'subagent';
const ACTOR = process.env.ATF_ACTOR || 'agent';
const ROOT = process.env.ATF_DIR || path.join(process.cwd(), '.atf');
const PROJECT = path.dirname(ROOT);

// ---------------------------------------------------------------- the feature
// who: whose devpod runs its agent; ask: a question its agent asks (the coordinator passes it
// to its person, with a recommendation); prompt: a command it asks to run in its terminal;
// end: done, review (the coordinator), review-human (its person)
export const SCENARIO = [
  {
    key: 'fees', title: 'Fee rules', who: 'lea', end: 'done',
    desc: 'Late fees per loan, from the rules in docs/late-fees.md: per day, per item type, capped.',
    accept: ['books, media and reference items', 'the cap per item', 'unit tests'],
    steps: [
      ['Read the rules', [['Read', 'docs/late-fees.md', '31 lines'], ['Read', 'src/loans.js', '24 lines']]],
      ['Fee calculation', [['Write', 'src/fees.js', 'fees']], 'src/fees.js'],
      ['Tests', [['Write', 'test/fees.test.js', 'feesTest'], ['Bash', 'npm test', '✓ 7 tests passed']], 'test/fees.test.js'],
    ],
  },
  {
    key: 'due', title: 'Due dates and grace period', who: 'lea', end: 'review-human',
    desc: 'A loan\'s due date and the grace period before fees start.',
    ask: { q: 'Should the 3-day grace period count weekends and library holidays, or only opening days?', rec: 'Only opening days: it is what the front desk tells members today' },
    steps: [
      ['Due dates', [['Read', 'src/loans.js', '24 lines'], ['Write', 'src/due.js', 'due']], 'src/due.js'],
      ['Grace period', [['Edit', 'src/due.js', 'grace']], 'src/due.js'],
      ['Tests', [['Bash', 'npm test', '✓ 11 tests passed']]],
    ],
  },
  {
    key: 'mail', title: 'Reminder emails', who: 'greg', deps: ['fees'], end: 'review',
    desc: 'An email the day before a loan is due, and one when fees start.',
    prompt: 'npm install nodemailer',
    steps: [
      ['Mail templates', [['Write', 'src/mail/templates.js', 'templates']], 'src/mail/templates.js'],
      ['Sending', [['Bash', 'npm install nodemailer', 'added 1 package'], ['Write', 'src/mail/send.js', 'send']], 'src/mail/send.js'],
      ['Tests', [['Bash', 'npm test', '✓ 15 tests passed']]],
    ],
  },
  {
    key: 'page', title: 'Fee overview for members', who: 'greg', deps: ['fees', 'due'], end: 'review-human',
    desc: 'A page in the member area: open fees per loan, and how they came about.',
    team: { q: 'Do the late fees apply to staff loans too?' },
    steps: [
      ['Page layout', [['Read', 'src/web/member.js', '40 lines'], ['Write', 'src/web/fees-page.js', 'page']], 'src/web/fees-page.js'],
      ['Fee details', [['Edit', 'src/web/fees-page.js', 'pageDetails']], 'src/web/fees-page.js'],
      ['Tests', [['Bash', 'npm test', '✓ 19 tests passed']]],
    ],
  },
  { key: 'bursar', title: 'Ask the bursar for the fee amounts', who: 'lea', person: true, desc: 'The rules have placeholders: 0.20 per day for books, 0.50 for media. The bursar decides.' },
  { key: 'office', title: 'Tell the student office about late fees', feature: true, desc: 'Once the rules are settled: whoever knows the student office best.' },
  {
    key: 'docs', title: 'Docs and changelog', who: 'lea', deps: ['mail', 'page'], end: 'done',
    desc: 'The README\'s loans section and the changelog.',
    steps: [
      ['README', [['Edit', 'README.md', 'readme']], 'README.md'],
      ['Changelog', [['Write', 'CHANGELOG.md', 'changelog']], 'CHANGELOG.md'],
    ],
  },
];
const byTitle = (title) => SCENARIO.find((x) => x.title === title);

// what the agents write: plausible, small
const CODE = {
  fees: `// Late fees (docs/late-fees.md)\nconst PER_DAY = { book: 0.2, media: 0.5, reference: 1 };\nconst CAP = { book: 10, media: 20, reference: 30 };\n\nexport function lateFee(loan, today = new Date()) {\n  const days = Math.max(0, Math.floor((today - loan.feesFrom) / 86400000));\n  return Math.min(days * PER_DAY[loan.item.type], CAP[loan.item.type]);\n}\n`,
  feesTest: `import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { lateFee } from '../src/fees.js';\n\ntest('a book, 3 days late', () => assert.equal(lateFee(loan('book', 3)), 0.6));\ntest('capped', () => assert.equal(lateFee(loan('media', 90)), 20));\n`,
  due: `// Due dates\nexport const LOAN_DAYS = { book: 28, media: 7, reference: 2 };\n\nexport function dueDate(loan) {\n  const d = new Date(loan.start);\n  d.setDate(d.getDate() + LOAN_DAYS[loan.item.type]);\n  return d;\n}\n`,
  grace: `\n// fees start after the grace period: 3 opening days after the due date\nexport function feesFrom(loan, isOpen) {\n  let d = dueDate(loan), n = 0;\n  while (n < 3) { d = new Date(d.getTime() + 86400000); if (isOpen(d)) n++; }\n  return d;\n}\n`,
  templates: `export const dueTomorrow = (m, loan) => \`Hello \${m.name}, "\${loan.item.title}" is due tomorrow.\`;\nexport const feesStarted = (m, loan, fee) => \`Hello \${m.name}, "\${loan.item.title}" is overdue: \${fee.toFixed(2)} so far.\`;\n`,
  send: `import nodemailer from 'nodemailer';\nimport * as t from './templates.js';\n\nexport async function remind(transport, member, loan, fee) {\n  const text = fee ? t.feesStarted(member, loan, fee) : t.dueTomorrow(member, loan);\n  await transport.sendMail({ to: member.email, subject: 'Your loan', text });\n}\n`,
  page: `import { lateFee } from '../fees.js';\n\nexport function feesPage(member) {\n  const rows = member.loans.filter((l) => lateFee(l) > 0).map((l) => \`<tr><td>\${l.item.title}</td><td>\${lateFee(l).toFixed(2)}</td></tr>\`);\n  return \`<h1>Your fees</h1><table>\${rows.join('')}</table>\`;\n}\n`,
  pageDetails: `\n// how a fee came about: due date, grace period, days late\nexport const feeDetail = (l) => \`due \${l.due.toDateString()}, fees from \${l.feesFrom.toDateString()}\`;\n`,
  readme: `\n## Late fees\n\nFees start 3 opening days after the due date; see docs/late-fees.md. Members see theirs under *Your fees*; reminders go out the day before a loan is due.\n`,
  changelog: `# Changelog\n\n## Unreleased\n\n- Late fees per item type, capped (src/fees.js)\n- Due dates and a grace period of 3 opening days\n- Reminder emails\n- Fee overview for members\n`,
};

// ---------------------------------------------------------------- helpers
const sleep = (s) => new Promise((r) => setTimeout(r, (s * 1000) / SPEED));
const state = (s) => process.stdout.write(`\x1b]7501;state=${s}\x07`);
const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m`, magenta: (s) => `\x1b[35m${s}\x1b[0m` };
const say = (s = '') => process.stdout.write(s + '\r\n');
async function type(s) {
  for (const ch of s) {
    process.stdout.write(ch);
    await sleep(0.012);
  }
  process.stdout.write('\r\n');
}
function atf(args, json = false) {
  try {
    const out = execFileSync(process.execPath, [ATF, ...args, ...(json ? ['--json'] : [])], { cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    return json ? JSON.parse(out) : out.trim();
  } catch (e) {
    const msg = (e.stderr?.toString() || e.message).trim().split('\n')[0];
    say(C.yellow(`  ⎿  atf ${args[0]}: ${msg}`));
    return null;
  }
}
const show = () => atf(['plan', 'show'], true);
async function tool(kind, what, result) {
  await type(`${C.green('⏺')} ${C.bold(kind)}(${what})`);
  await sleep(1 + Math.random() * 1.5);
  say(C.dim(`  ⎿  ${result}`));
}
async function think(lines) {
  state('working');
  process.stdout.write(C.magenta('✻ Thinking…'));
  await sleep(1.5 + Math.random());
  process.stdout.write('\r\x1b[K');
  for (const l of lines) await type(l);
}
/** A line of what it does, through atf (shown as its command). */
async function run(args, json = false) {
  await type(`${C.green('⏺')} ${C.bold('Bash')}(atf ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')})`);
  const r = atf(args, json);
  if (r != null && !json) say(C.dim(`  ⎿  ${String(r).split('\n')[0].slice(0, 110)}`));
  await sleep(0.6);
  return r;
}
function write(file, key, append = false) {
  const f = path.join(PROJECT, file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  (append ? fs.appendFileSync : fs.writeFileSync)(f, CODE[key] ?? `// ${key}\n`);
  return CODE[key]?.split('\n').length ?? 1;
}
/** Wait in its terminal for the human: y/n (its status: blocked, as an agent asking for approval). */
function askInTerminal(question) {
  return new Promise((resolve) => {
    say();
    say(C.yellow('╭─ Permission ' + '─'.repeat(50)));
    say(C.yellow('│ ') + question);
    say(C.yellow('│ ') + C.dim('Allow? press y to allow, n to deny'));
    say(C.yellow('╰' + '─'.repeat(63)));
    state('blocked');
    if (!process.stdin.isTTY) return resolve(true);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', function on(d) {
      const k = d.toString().toLowerCase();
      if (k !== 'y' && k !== 'n') return;
      process.stdin.off('data', on);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      state('working');
      say(k === 'y' ? C.green('  allowed') : C.yellow('  denied'));
      resolve(k === 'y');
    });
  });
}

// ---------------------------------------------------------------- an agent
async function agent() {
  say(C.cyan(`demo agent ${ACTOR} · ${path.basename(PROJECT)}`));
  state('working');
  const st = show();
  const t = st && Object.values(st.tasks).find((x) => x.owner === ACTOR && !['done', 'cancelled', 'failed', 'review'].includes(x.status));
  if (!t) return say('no task of mine: ending'), await sleep(3);
  const sc = byTitle(t.title) ?? { steps: [['The work', []]], end: 'done' };
  // sent back from review: a short second round
  if (t.changes_requested || (t.status === 'todo' && t.steps?.length && t.steps.every((x) => x.status === 'done'))) {
    const why = [...t.notes].reverse().find((n) => n.actor !== ACTOR && n.kind !== 'checkpoint')?.message;
    await think([`I am on ${C.bold(t.id)} again: ${t.title}.`, `What should change: ${C.bold(why ?? t.last_message ?? 'see the task')}`]);
    await run(['start', t.id]);
    await tool('Edit', sc.steps.at(-2)?.[2] ?? 'src', 'applied the change request');
    await tool('Bash', 'npm test', '✓ all tests passed');
    return finish(t, sc, `Changes applied (${why ?? 'as asked'}), tests pass`);
  }
  // an answer it waited for: read, then on from where the work stands
  const answered = t.status === 'blocked' && (t.answered || t.can_resume);
  const doneSteps = new Set((t.steps ?? []).filter((x) => x.status === 'done').map((x) => x.n));
  if (answered) {
    const a = [...t.notes].reverse().find((n) => n.actor !== ACTOR && n.kind !== 'checkpoint');
    await think([`I am on ${C.bold(t.id)}: ${t.title}, where the last session stopped (${doneSteps.size} of ${sc.steps.length} steps).`, `The answer to my question: ${C.bold(a?.message ?? '(none)')}`, 'Going on with that.']);
  } else await think([`I am on ${C.bold(t.id)}: ${t.title}.`, C.dim(t.description || '')]);
  if (t.status !== 'in_progress') await run(['start', t.id]);
  if (!t.steps?.length) await run(['steps', t.id, ...sc.steps.map((x) => x[0])]);
  for (const [i, [, tools]] of sc.steps.entries()) {
    if (doneSteps.has(i + 1)) continue;
    await run(['step', t.id, String(i + 1), 'start']);
    for (const [kind, what, res] of tools) {
      if (kind === 'Bash' && sc.prompt && what === sc.prompt && !(await askInTerminal(`Run ${C.bold(what)}?`))) {
        say(C.dim('  ⎿  not run: going on without it'));
        continue;
      }
      if (kind === 'Write' || kind === 'Edit') await tool(kind, what, `${kind === 'Write' ? 'Wrote' : 'Added'} ${write(what, res, kind === 'Edit')} lines`);
      else await tool(kind, what, res);
    }
    await run(['step', t.id, String(i + 1), 'done']);
    // its question, after the first step: for the coordinator (who asks its person); this
    // session ends, a new one goes on once it is answered (as with a real harness)
    if (i === 0 && sc.ask && !answered) {
      await think([`Before I go on: ${sc.ask.q}`]);
      await run(['note', t.id, `Step 1 done; the rest waits for a decision: ${sc.ask.q}`, '--kind', 'checkpoint']);
      await run(['block', t.id, '-m', sc.ask.q]);
      state('done');
      say(C.dim('  asked: ending this session (the coordinator starts a new one with the answer)'));
      return sleep(4);
    }
  }
  return finish(t, sc);
}
async function finish(t, sc, summary = null) {
  const what = summary ?? `${t.title}: ${sc.steps.map((s) => s[0].toLowerCase()).join(', ')}; tests pass`;
  if (sc.end === 'review-human') await run(['review', t.id, '-m', `${what}. Please check the behaviour in ${sc.steps.at(-2)?.[2] ?? 'the code'}.`, '--by', 'human']);
  else if (sc.end === 'review') await run(['review', t.id, '-m', `${what}. Please review.`]);
  else await run(['done', t.id, '-m', what]);
  state('done');
  say(C.green(`✓ ${t.id} ${sc.end === 'done' ? 'done' : 'in review'}: ending this session`));
  await sleep(4);
}

// ---------------------------------------------------------------- a coordinator
async function coordinator() {
  say(C.cyan(`demo coordinator ${ACTOR} · ${ME}'s devpod · ${path.basename(PROJECT)}`));
  // it waits for the plan as a harness with ATF's wake extension does (not nudged, not "waiting for you")
  if (process.env.ATF_PLAN) registerWaiter(ROOT, process.env.ATF_PLAN, ACTOR);
  // what is typed or pasted into its terminal (its person, ATF): shown on a line of its own
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    let line = '';
    process.stdin.on('data', (d) => {
      const s = d.toString().replace(/\x1b\[20[01]~/g, '');
      if (s === '\x03') process.exit(0);
      line += s;
      if (!/[\r\n]/.test(s)) return;
      const text = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
      line = '';
      if (text) say(C.dim(`› ${text.length > 160 ? text.slice(0, 159) + '…' : text}`)), say(C.dim('  (a demo coordinator: it follows its script; atf-web is where you answer)'));
    });
  }
  const done = new Set(); // what it has handled (one action per thing)
  let st = show();
  if (ME === PLANNER && st && !st.order.length) {
    await think(['A new plan. I read the design document and break it down.']);
    await tool('Read', 'docs/late-fees.md', '31 lines');
    await think([`${SCENARIO.length} tasks: the rules and due dates on ${PLANNER}'s devpod, emails and the member page on greg's, and two for people.`]);
    await run(['plan', 'update', '--task-dirs', 'off']);
    const ids = {};
    for (const sc of SCENARIO) {
      const a = ['add', sc.title, '--desc', sc.desc];
      for (const x of sc.accept ?? []) a.push('--accept', x);
      for (const d of sc.deps ?? []) a.push('--dep', ids[d]);
      if (sc.person) a.push('--assign', 'human');
      if (sc.feature) a.push('--feature');
      if (sc.who && !sc.person) a.push('--for', `${sc.who}@example.test`); // who holds it
      if (sc.end === 'review' || sc.end === 'review-human') a.push('--review');
      const r = await run(a, true);
      ids[sc.key] = r?.task?.id;
    }
    await run(['plan', 'checkpoint', `Planned ${SCENARIO.length} tasks. Each task is held by one person; their coordinator starts its agents. Waiting for: the bursar's fee amounts (${PLANNER}).`]);
  }
  // the demo started again: its tasks that were in progress get a new agent (where they stood)
  for (const t of Object.values(st?.tasks ?? {}))
    if (t.holder === EMAIL && !t.children.length && t.status === 'in_progress' && !String(t.owner).includes('@') && t.owner !== 'human') {
      await think([`${t.id} was in progress when the demo stopped: a new agent goes on with it.`]);
      await run(['spawn', t.id]);
    }
  for (;;) {
    state('idle');
    await sleep(3);
    st = show();
    if (!st) continue;
    const tasks = st.order.map((id) => st.tasks[id]);
    // what this devpod's person holds (an agent's work: not a person's own task)
    const mine = (t) => t.holder === EMAIL && !t.children.length && !(byTitle(t.title) ?? {}).person && !t.feature;
    const busy = tasks.filter((t) => mine(t) && t.status === 'in_progress').length;
    for (const t of tasks.filter(mine)) {
      const sc = byTitle(t.title) ?? {};
      // start its agent: ready, nobody on it (or sent back), two at a time
      if (t.status === 'todo' && t.ready && busy < 2 && !done.has(`spawn${t.id}#${t.attempts ?? 0}`) && (!t.owner || t.changes_requested)) {
        done.add(`spawn${t.id}#${t.attempts ?? 0}`);
        await think([`${t.id} is ready: starting an agent for it.`]);
        await run(['spawn', t.id]);
      }
      // an agent asks: passed to its person, with a recommendation
      if (t.status === 'blocked' && t.blocked_for !== 'human' && !t.blocked_on.length && !done.has(`ask${t.id}`)) {
        done.add(`ask${t.id}`);
        await think([`${t.owner} asks: ${C.bold(t.last_message ?? '')}`, `That is ${ME}'s to decide.`]);
        await run(['block', t.id, '--for', 'human', '-m', t.last_message ?? 'a decision', '--recommend', sc.ask?.rec ?? 'go on as planned']);
      }
      // the person answered: passed on (the agent goes on)
      if (t.status === 'blocked' && t.blocked_for === 'human' && t.answered && !done.has(`relay${t.id}`)) {
        done.add(`relay${t.id}`);
        const a = [...t.notes].reverse().find((n) => n.actor === 'human');
        await think([`${ME} answered on ${t.id}: ${C.bold(a?.message ?? '')}`]);
        await run(['note', t.id, `Decided by ${ME}: ${String(a?.message ?? '').replace(/[.\s]+$/, '')}. Go on with that.`, '--kind', 'decision']);
        await run(['spawn', t.id]);
      }
      // its person asked for changes (a review): a new attempt with their words, a new agent
      // (after it went to review: what its person said about the work)
      const inReview = t.history?.findLast((x) => x.type === 'status' && x.to === 'review')?.seq ?? Infinity;
      const said = t.notes?.filter((n) => n.actor === 'human' && n.person === EMAIL && n.kind !== 'seen' && n.seq > inReview).at(-1);
      if (said && t.status === 'review' && !done.has(`changes${said.seq}`)) {
        done.add(`changes${said.seq}`);
        await think([`${ME} wants changes on ${t.id}: ${C.bold(said.message)}`]);
        await run(['changes', t.id, '-m', said.message]); // (its agent: started below, as any ready task's)
        continue;
      }
      // its review: read, approved
      if (t.status === 'review' && (!t.reviewer || t.reviewer === 'coordinator') && !done.has(`review${t.id}#${t.attempts ?? 0}`)) {
        done.add(`review${t.id}#${t.attempts ?? 0}`);
        await think([`${t.id} is in review. Reading the changes.`]);
        await run(['diff', t.id]);
        await run(['feedback', 'approve', t.id, 'Reads well; the templates are easy to change.']);
        await run(['feedback', 'submit']);
      }
      // a question for the team, raised by the work (asked once, by the devpod that runs it)
      if (sc.team && t.status === 'in_progress' && !done.has(`team${t.id}`) && !Object.values(st.fquestions ?? {}).some((q) => q.message === sc.team.q)) {
        done.add(`team${t.id}`);
        await think([`${t.id} raises a question that is the team's, not mine: ${sc.team.q}`]);
        await run(['question', 'ask', sc.team.q, '--link', `raised-by:${t.id}`]);
      }
    }
    // the plan finished (the agents' part): said once, by the planner
    const agents = tasks.filter((t) => !t.children.length && (byTitle(t.title) ?? {}).who && !(byTitle(t.title) ?? {}).person && !t.feature);
    if (ME === PLANNER && agents.length && agents.every((t) => t.status === 'done') && !done.has('finished')) {
      done.add('finished');
      await think(['All agent work is done.']);
      await run(['plan', 'reply', `All agent work is done (${agents.length} tasks). Left for people: the bursar's fee amounts, and telling the student office (nobody's yet).`]);
    }
    // what its person said on the plan: acknowledged
    // (its own person's words only: another person talks to their own coordinator)
    const said = st.notes.filter((n) => n.actor === 'human' && n.person === EMAIL && n.kind !== 'seen' && n.kind !== 'checkpoint').at(-1);
    const answered = said && st.notes.some((n) => n.seq > said.seq && n.kind === 'reply' && n.person === EMAIL);
    if (said && !answered && !done.has(`plan${said.seq}`)) {
      done.add(`plan${said.seq}`);
      await think([`${ME} writes: ${C.bold(said.message)}`]);
      await run(['plan', 'reply', `Noted: "${said.message}". This demo coordinator only follows its script, but a real one would act on it now.`]);
    }
  }
}

process.on('SIGTERM', () => process.exit(0));
(ROLE === 'coordinator' ? coordinator() : agent()).then(
  () => process.exit(0),
  (e) => (say(C.yellow(String(e?.stack ?? e))), setTimeout(() => process.exit(1), 30_000)),
);
