import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fold, rollupStatus, findCycles, conflictSaid, planSummary } from '../src/core.mjs';

const ATF = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'atf.mjs');

// who "you" are (src/person.mjs: git's user.email): the same in every test, never the
// machine's own git config (and set at all where git has none, e.g. in CI)
const GITCONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atf-git-')), 'gitconfig');
fs.writeFileSync(GITCONFIG, '[user]\n\temail = lead@example.test\n\tname = Lea Lead\n');
process.env.GIT_CONFIG_GLOBAL = GITCONFIG;
process.env.GIT_CONFIG_NOSYSTEM = '1';
// team mode on for the tests in this process (the shared plans' tests); the solo test turns it off
process.env.ATF_TEAM = '1';
// never your own session daemon (or its sync): a throwaway one for this process, unless a
// test sets one of its own; stopped at the end
const TEST_SOCKET = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfd-')), 'sd.sock');
process.env.ATF_SESSIOND_SOCKET = TEST_SOCKET;
// nor your config folder (its projects, team mode, the sync's lock): one of this process's own
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-xdg-'));
// nor your shared clones (~/atf/repos, src/repos.mjs)
process.env.ATF_REPOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-'));
// nor GitHub's docs (Copilot's list prices, src/copilot-prices.mjs): never read in a test
process.env.ATF_COPILOT_PRICES_URL = '';
after(async () => {
  const { call } = await import('../src/sessions.mjs');
  try {
    call({ op: 'shutdown' }, TEST_SOCKET);
  } catch {}
});

function sandbox({ outline = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-test-'));
  // ATF_SESSIOND_SOCKET: never the user's own session daemon (a running one would make
  // `atf spawn` start real agents); the tests that need one start their own
  const env = { ...process.env, ATF_DIR: '', ATF_PLAN: '', ATF_AGENT_KIND: '', ATF_FOCUS: '', ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', NO_COLOR: '1', ATF_REGISTRY: path.join(dir, 'registry.json'), HERDR_PLUGIN_CONFIG_DIR: path.join(dir, 'herdr-config'), XDG_CONFIG_HOME: path.join(dir, 'xdg-config'), XDG_STATE_HOME: path.join(dir, 'xdg-state'), ATF_SESSIOND_SOCKET: path.join(dir, 'no-sessiond.sock'), ATF_SESSIONS_STATE_DIR: path.join(dir, 'sessions-state'), ATF_SECRET_SCAN: 'patterns', ATF_TEAM: '1' };
  delete env.ATF_VI_MODE; // the user's own board settings stay out of the tests
  delete env.ATF_DIFF_TOOL; // and their diff viewer (~/.config/atf/config.json, via XDG_CONFIG_HOME above)
  // nor the user's herdr (atf-web mirrors herdr's panes): tests that need one fake it
  for (const k of ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'HERDR_ENV', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID']) delete env[k];
  env.ATF_HERDR_SOCKET = '';
  const run = (args, extraEnv = {}) =>
    JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: dir, env: { ...env, ...extraEnv } }).toString());
  const runFail = (args, extraEnv = {}) => {
    try {
      execFileSync('node', [ATF, ...args, '--json'], { cwd: dir, env: { ...env, ...extraEnv }, stdio: 'pipe' });
    } catch (e) {
      return JSON.parse(e.stdout.toString());
    }
    throw new Error('expected failure: ' + args.join(' '));
  };
  run(['init']);
  run(['plan', 'new', 'Test plan', ...(outline ? [] : ['--ids', 'flat'])]); // most tests: flat ids (T1, T2, …), as older plans
  return { dir, env, run, runFail };
}

const ev = (seq, type, task, data, actor = 'a') => ({ v: 1, seq, ts: `2026-01-01T00:00:0${seq % 10}Z`, plan: 'p', type, task, actor: { id: actor }, data });

test('fold: lifecycle, readiness, rollup', () => {
  const s = fold([
    ev(1, 'plan.created', undefined, { title: 'P' }),
    ev(2, 'task.created', 'T1', { title: 'a' }),
    ev(3, 'task.created', 'T2', { title: 'parent' }),
    ev(4, 'task.created', 'T3', { title: 'c1', parent: 'T2', deps: ['T1'] }),
    ev(5, 'task.created', 'T4', { title: 'c2', parent: 'T2' }),
    ev(6, 'task.created', 'T5', { title: 'after parent', deps: ['T2'] }),
    ev(7, 'task.status', 'T1', { status: 'in_progress' }),
    ev(8, 'task.progress', 'T1', { percent: 50, message: 'half' }),
  ]);
  assert.equal(s.title, 'P');
  assert.equal(s.tasks.T1.percent, 50);
  assert.equal(s.tasks.T3.ready, false);
  assert.deepEqual(s.tasks.T3.waiting_on, ['T1']);
  assert.equal(s.tasks.T4.ready, true);
  assert.equal(s.tasks.T2.ready, false, 'parents are never ready');
  assert.equal(s.tasks.T2.rollup_status, 'todo');
  assert.equal(s.total, 4, 'the tasks to do are the leaves, not a parent');
  assert.equal(s.counts.todo, 3, 'counts are over leaves');

  const s2 = fold([
    ev(1, 'plan.created', undefined, { title: 'P' }),
    ev(2, 'task.created', 'T1', { title: 'a' }),
    ev(3, 'task.created', 'T2', { title: 'parent' }),
    ev(4, 'task.created', 'T3', { title: 'c1', parent: 'T2' }),
    ev(5, 'task.created', 'T4', { title: 'c2', parent: 'T2' }),
    ev(6, 'task.created', 'T5', { title: 'after', deps: ['T2'] }),
    ev(7, 'task.status', 'T3', { status: 'done', message: 'ok' }),
    ev(8, 'task.status', 'T4', { status: 'cancelled' }),
  ]);
  assert.equal(s2.tasks.T2.rollup_status, 'done');
  assert.equal(s2.tasks.T5.ready, true, 'dep on a finished parent is satisfied');
  assert.deepEqual([s2.counts.done, s2.total, s2.progress], [1, 3, 1 / 3], 'done of the leaves to do: a parent and a cancelled one not counted (as progress)');
  assert.equal(planSummary(s2).total, s2.total);
  assert.equal(s2.tasks.T3.result, 'ok');
});

test('fold is lenient: unknown types and tasks', () => {
  const s = fold([
    ev(1, 'plan.created', undefined, { title: 'P' }),
    ev(2, 'x.vendor.thing', undefined, {}),
    ev(3, 'task.status', 'T9', { status: 'done' }),
    { garbage: true },
  ]);
  assert.equal(s.order.length, 0);
  assert.equal(s.warnings.length, 1);
});

test('rollupStatus', () => {
  assert.equal(rollupStatus(['done', 'todo']), 'in_progress');
  assert.equal(rollupStatus(['blocked', 'in_progress']), 'blocked');
  // blocked --on another task is waiting, not a question: the package is still in progress
  assert.equal(rollupStatus([{ status: 'blocked', waiting: true }, { status: 'in_progress', waiting: false }]), 'in_progress');
  assert.equal(rollupStatus([{ status: 'blocked', waiting: true }, { status: 'todo', waiting: false }]), 'in_progress');
  assert.equal(rollupStatus([{ status: 'blocked', waiting: true }, { status: 'done', waiting: false }]), 'blocked', 'all that is left waits');
  assert.equal(rollupStatus(['done', 'review']), 'review');
  assert.equal(rollupStatus(['todo', 'todo']), 'todo');
});

test('findCycles', () => {
  const s = fold([
    ev(1, 'task.created', 'A', { deps: ['B'] }),
    ev(2, 'task.created', 'B', { deps: [] }),
    ev(3, 'task.updated', 'B', { deps: ['A'] }),
  ]);
  assert.equal(findCycles(s).length, 1);
});

test('cli: a text flag given as - is read from stdin (several lines, nothing expanded)', async () => {
  const { dir, env, runFail } = sandbox();
  const withIn = (args, input) => JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: dir, env, input }).toString());
  const msg = 'Login uses cookies now.\n\n- `src/auth.mjs`: the cookie\n- $HOME stays as written\n\n```sh\nnpm test\n```';
  withIn(['add', 'one', '--desc', '-'], 'First line.\n\nSecond paragraph.\n');
  withIn(['start', 'T1'], '');
  withIn(['done', 'T1', '-m', '-'], `${msg}\n\n`);
  const t = JSON.parse(execFileSync('node', [ATF, 'show', 'T1', '--json'], { cwd: dir, env }).toString());
  assert.equal(t.description ?? t.task?.description, 'First line.\n\nSecond paragraph.');
  assert.ok(JSON.stringify(t).includes(JSON.stringify(msg).slice(1, -1)), 'the message kept as written (trailing blank lines dropped)');
  // - in place of the text: the question, the note read from stdin (not the text "-")
  withIn(['plan', 'ask', '-'], 'Which database?\n\n- SQLite\n- Postgres\n');
  withIn(['note', 'T1', '-'], 'A note.\n\nTwo paragraphs.');
  const log = fs.readFileSync(path.join(dir, '.atf', 'plans', fs.readFileSync(path.join(dir, '.atf', 'current'), 'utf8').trim(), 'events.jsonl'), 'utf8');
  assert.ok(log.includes(JSON.stringify('Which database?\n\n- SQLite\n- Postgres')) && log.includes(JSON.stringify('A note.\n\nTwo paragraphs.')));
  assert.ok(!log.includes('"message":"-"'), 'never the text "-"');
  assert.match(runFail(['note', 'T1', '-m', '-']).error, /nothing came on stdin/);
  assert.match(runFail(['plan', 'ask', '-']).error, /nothing came on stdin: the text - reads the text from stdin, in the same command/);
  assert.match(runFail(['plan', 'update', '--desc', '-', '--goal', '-']).error, /only one flag/);
  // a harness's stdin that stays open with nothing in it: refused after 2 s, never a hang
  const t0 = Date.now();
  const r = await new Promise((res) => {
    const ch = spawn('node', [ATF, 'plan', 'ask', '-', '--json'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    ch.stdout.on('data', (d) => (out += d));
    const kill = setTimeout(() => ch.kill(), 15000);
    ch.on('exit', (code) => (clearTimeout(kill), ch.stdin.destroy(), res({ code, out })));
  });
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.out).error, /nothing came on stdin within 2 seconds/);
  assert.ok(Date.now() - t0 < 10000);
});

test('cli: transitions, ownership, required messages', () => {
  const { run, runFail } = sandbox();
  run(['add', 'one']);
  run(['add', 'two', '--dep', 'T1']);
  assert.match(runFail(['start', 'T2']).error, /waits on T1/);
  run(['start', 'T1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  assert.match(runFail(['start', 'T3']).error, /unknown task/);
  assert.match(runFail(['done', 'T1'], { ATF_ACTOR: 'w1' }).error, /-m/);
  assert.match(runFail(['done', 'T1', '-m', 'x'], { ATF_ACTOR: 'w2', ATF_ROLE: 'subagent' }).error, /assigned to w1/);
  run(['done', 'T1', '-m', 'finished'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  assert.match(runFail(['done', 'T1', '-m', 'again']).error, /cannot move/);
  const t2 = run(['next'], { ATF_ACTOR: 'w2', ATF_ROLE: 'subagent' }).task;
  assert.equal(t2.id, 'T2');
  assert.equal(t2.assignee, 'w2');
  assert.equal(run(['validate']).ok, true);
});

test('cli: concurrent `next` never double-claims', async () => {
  const { dir, env, run } = sandbox();
  for (let i = 0; i < 8; i++) run(['add', `task ${i}`]);
  const workers = Array.from({ length: 12 }, (_, i) =>
    new Promise((resolve, reject) => {
      const p = spawn('node', [ATF, 'next', '--json'], { cwd: dir, env: { ...env, ATF_ACTOR: `w${i}`, ATF_ROLE: 'subagent' } });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(out))));
    }),
  );
  const results = await Promise.all(workers);
  const claimed = results.map((r) => r.task?.id).filter(Boolean);
  assert.equal(claimed.length, 8);
  assert.equal(new Set(claimed).size, 8, 'each task claimed once');
  const state = run(['status']);
  assert.equal(state.counts.in_progress, 8);
  const seqs = fs.readFileSync(path.join(dir, '.atf', 'plans', state.id, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1), 'seq is gapless and ordered');
});

test('cli: wait returns on matching status change', async () => {
  const { dir, env, run } = sandbox();
  run(['add', 'one']);
  run(['start', 'T1']);
  const waiter = new Promise((resolve) => {
    const p = spawn('node', [ATF, 'wait', '--task', 'T1', '--timeout', '5000', '--json'], { cwd: dir, env });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
  await new Promise((r) => setTimeout(r, 400));
  run(['block', 'T1', '-m', 'need input']);
  const { code, out } = await waiter;
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).events[0].data.status, 'blocked');
});

test('hooks: post_write hook runs detached with seq range env', async () => {
  const { dir, run } = sandbox();
  const outFile = path.join(dir, 'hook.out');
  const script = path.join(dir, 'hook.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(outFile)}, [process.env.ATF_PLAN, process.env.ATF_HOOK_FROM_SEQ, process.env.ATF_HOOK_TO_SEQ, process.env.ATF_HOOK_TYPES].join(' ') + '\\n');`);
  const cfgPath = path.join(dir, '.atf', 'config.toml');
  assert.match(fs.readFileSync(cfgPath, 'utf8'), /^protocol = 1$/m, 'atf init writes TOML');
  fs.appendFileSync(cfgPath, `\n[hooks]\npost_write = [\n  [${JSON.stringify(process.execPath)}, ${JSON.stringify(script)}],\n  ['/nonexistent/binary'], # a broken hook never fails a write\n]\n`);
  run(['add', 'one']); // seq 2
  run(['start', 'T1']); // seq 3 (assigned) + 4 (status)
  // hooks run detached: poll (up to 5 s) instead of a fixed sleep, so a busy machine can't flake this
  let lines = [];
  for (let i = 0; i < 50 && lines.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 100));
    lines = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8').trim().split('\n').filter(Boolean).sort() : [];
  }
  const plan = run(['status']).id;
  assert.deepEqual(lines, [`${plan} 2 2 task.created`, `${plan} 3 4 task.assigned,task.status`]);
});

test('fold: work package ownership is inherited down the subtree', () => {
  const s = fold([
    ev(1, 'task.created', 'T1', { title: 'Backend' }),
    ev(2, 'task.created', 'T2', { title: 'API', parent: 'T1' }),
    ev(3, 'task.created', 'T3', { title: 'Endpoint', parent: 'T2' }),
    ev(4, 'task.created', 'T4', { title: 'Carved out', parent: 'T1' }),
    ev(5, 'task.assigned', 'T1', { assignee: 'backend' }),
    ev(6, 'task.assigned', 'T4', { assignee: 'helper' }),
  ]);
  assert.equal(s.tasks.T3.owner, 'backend');
  assert.deepEqual(s.tasks.T3.path, ['T1', 'T2']);
  assert.equal(s.tasks.T4.owner, 'helper', 'explicit assignee overrides the package');
  assert.deepEqual(s.actors.backend.packages, ['T1']);
  assert.deepEqual(s.actors.backend.owned, ['T3']);
  assert.ok(s.actors.backend.inferred, 'assignee without own events is still listed');
});

test('cli: next stays inside work packages; others cannot take package tasks', () => {
  const { run, runFail } = sandbox();
  run(['add', 'Backend']); // T1
  run(['add', 'a', '--parent', 'T1']); // T2
  run(['add', 'b', '--parent', 'T1']); // T3
  run(['add', 'loose task']); // T4 (unowned)
  run(['assign', 'T1', 'backend']);
  const sub = (who) => ({ ATF_ACTOR: who, ATF_ROLE: 'subagent' });
  assert.match(runFail(['start', 'T2'], sub('frontend')).error, /work package owned by backend/);
  assert.equal(run(['next'], sub('frontend')).task.id, 'T4', 'others only get unowned work');
  assert.equal(run(['next', '--package'], sub('backend')).task.id, 'T2');
  run(['done', 'T2', '-m', 'ok'], sub('backend'));
  assert.equal(run(['next', '--package'], sub('backend')).task.id, 'T3');
  run(['done', 'T3', '-m', 'ok'], sub('backend'));
  assert.equal(run(['next', '--package'], sub('backend')).task, null, '--package never leaves the package');
  assert.equal(run(['show', 'T1']).rollup_status, 'done');
});

test('wait: level-triggered, so a review that happened before waiting is not missed', () => {
  const { run } = sandbox();
  run(['add', 'pkg']);
  run(['add', 'a', '--parent', 'T1']);
  run(['add', 'b', '--parent', 'T1', '--dep', 'T2']);
  run(['assign', 'T1', 'fe']);
  const fe = { ATF_ACTOR: 'fe', ATF_ROLE: 'subagent' };
  run(['next', '--package'], fe);
  run(['review', 'T2', '-m', 'ready'], fe);
  // coordinator starts waiting only now: must return immediately with the review
  const r = run(['wait', '--timeout', '3000']);
  assert.deepEqual(r.attention, [{ task: 'T2', reason: 'review' }]);
  run(['done', 'T2', '-m', 'approved']);
  // v2: fe exited after submitting; T3 became ready in its package, so the coordinator is
  // told to start an agent for it (a subagent's wait just tells it to finish)
  assert.deepEqual(run(['wait', '--timeout', '3000']).attention, [{ task: 'T3', reason: 'start' }]);
  assert.match(run(['wait', '--timeout', '3000'], fe).note, /subagents do not wait/);
});

test('block --on: dependency blocks resume when the other task is done', () => {
  const { run } = sandbox();
  run(['add', 'tests']); // T1
  run(['add', 'page']); // T2
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['start', 'T1'], be);
  run(['block', 'T1', '-m', 'needs page', '--on', 'T2'], be);
  let t1 = run(['show', 'T1']);
  assert.deepEqual(t1.blocked_on, ['T2']);
  assert.equal(t1.can_resume, false);
  run(['start', 'T2']);
  run(['done', 'T2', '-m', 'ok']);
  t1 = run(['show', 'T1']);
  assert.equal(t1.can_resume, true);
  // the coordinator starts a new instance for it (be exited when it blocked)
  assert.deepEqual(run(['wait', '--timeout', '3000']).attention, [{ task: 'T1', reason: 'unblocked' }]);
  run(['start', 'T1'], be);
  assert.deepEqual(run(['show', 'T1']).blocked_on, []);
});

test('agent context: checkpoint, session refs, launchPlan, answered', () => {
  const { run } = sandbox();
  run(['add', 'tests']); // T1
  run(['add', 'page']); // T2
  run(['add', 'question']); // T3
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  assert.equal(run(['resume-info', 'T1']).mode, 'fresh', 'never started -> fresh');
  run(['start', 'T1'], be);
  run(['note', 'T1', 'done: x; left: y', '--kind', 'checkpoint'], be);
  run(['block', 'T1', '-m', 'needs page', '--on', 'T2'], be);
  assert.equal(run(['resume-info', 'T1']).mode, 'fresh', 'worked on but no session -> fresh (checkpoint)');
  run(['session', 'T1', '/s/be.jsonl', '--kind', 'pi', '--for', 'be']);
  assert.equal(run(['resume-info', 'T1']).mode, 'fresh', 'v2 default: a new instance starts fresh');
  run(['plan', 'update', '--resume', 'auto']);
  let lp = run(['resume-info', 'T1']);
  assert.equal(lp.mode, 'resume', 'auto: a task already worked on resumes');
  assert.equal(lp.session.ref, '/s/be.jsonl');
  assert.equal(lp.checkpoint.message, 'done: x; left: y');
  run(['edit', 'T1', '--resume', 'fresh']);
  assert.equal(run(['resume-info', 'T1']).mode, 'fresh', 'task policy overrides');
  run(['plan', 'update', '--resume', 'fresh']);
  run(['edit', 'T1', '--resume', 'auto']);
  assert.equal(run(['resume-info', 'T1']).mode, 'resume', 'task policy beats plan policy');
  // question-block answered by the coordinator -> it starts a new instance ('answered')
  run(['start', 'T3'], be);
  run(['block', 'T3', '-m', 'redis or cookies?'], be);
  const t3 = (r) => r.attention.filter((a) => a.task === 'T3'); // T2 is unowned: also 'dispatch'
  assert.deepEqual(t3(run(['wait', '--timeout', '2000'])), [{ task: 'T3', reason: 'blocked' }]);
  run(['note', 'T3', 'cookies', '--kind', 'decision']);
  assert.ok(run(['show', 'T3']).answered);
  assert.deepEqual(t3(run(['wait', '--timeout', '2000'])), [{ task: 'T3', reason: 'answered' }]);
});

test('wait: subagents do not wait, they are told to finish and end', () => {
  const { run } = sandbox();
  run(['add', 'a']);
  run(['add', 'b']);
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['start', 'T1'], be);
  run(['block', 'T1', '-m', 'needs b', '--on', 'T2'], be);
  const r = run(['wait', '--timeout', '3000'], be); // returns at once
  assert.match(r.note, /subagents do not wait: finish your task/);
  assert.deepEqual(r.attention, []);
});

test('registry + plans/inbox across projects', () => {
  const a = sandbox();
  const b = sandbox();
  const reg = path.join(a.dir, 'registry.json');
  const inA = (args) => a.run(args, { ATF_REGISTRY: reg });
  const inB = (args, env = {}) => b.run(args, { ATF_REGISTRY: reg, ...env });
  inA(['projects', 'add']); // a was created before it shared the registry
  inB(['plan', 'new', 'Second plan']); // plan creation registers b
  inB(['add', 'x']);
  inB(['start', 'T1'], { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' });
  inB(['review', 'T1', '-m', 'please check'], { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' });
  inA(['add', 'y']);
  assert.equal(inA(['projects']).length, 2);
  const plans = inA(['plans', '--all']);
  assert.equal(plans.length, 3, 'two plans in b (Test plan + Second plan), one in a');
  const inbox = inA(['inbox', '--all']);
  assert.deepEqual(inbox.map((i) => [i.kind, i.task]), [['review', 'T1']]);
  fs.rmSync(b.dir, { recursive: true, force: true });
  assert.equal(inA(['projects']).length, 1, 'missing projects are pruned');
});

test('herdr layout: planRebuild recovers the split tree from pane rectangles', async () => {
  const { planRebuild } = await import('../adapters/herdr/lib/layout.mjs');
  const P = (id, x, y, w, h) => ({ pane_id: id, rect: { x, y, width: w, height: h } });
  // replay the steps on rectangles and check we get the original layout back
  const replay = (plan, area) => {
    const r = { [plan.anchor]: { ...area } };
    for (const s of plan.steps) {
      const t = r[s.target];
      if (s.dir === 'right') {
        const w = Math.round(t.w * s.ratio);
        r[s.pane] = { x: t.x + w, y: t.y, w: t.w - w, h: t.h };
        t.w = w;
      } else {
        const h = Math.round(t.h * s.ratio);
        r[s.pane] = { x: t.x, y: t.y + h, w: t.w, h: t.h - h };
        t.h = h;
      }
    }
    return r;
  };
  const layouts = [
    [P('c', 0, 0, 320, 41), P('a', 0, 41, 320, 40)],
    [P('1', 0, 0, 80, 41), P('4', 80, 0, 80, 41), P('3', 0, 41, 160, 40), P('2', 160, 0, 160, 81)],
    [P('1', 0, 0, 65, 19), P('2', 0, 19, 65, 19), P('3', 65, 0, 65, 19), P('4', 65, 19, 65, 19), P('5', 130, 0, 50, 38)],
  ];
  for (const panes of layouts) {
    const W = Math.max(...panes.map((p) => p.rect.x + p.rect.width));
    const H = Math.max(...panes.map((p) => p.rect.y + p.rect.height));
    const got = replay(planRebuild(panes), { x: 0, y: 0, w: W, h: H });
    for (const p of panes) assert.deepEqual(got[p.pane_id], { x: p.rect.x, y: p.rect.y, w: p.rect.width, h: p.rect.height }, `pane ${p.pane_id}`);
  }
  assert.throws(() => planRebuild([P('a', 0, 0, 10, 10), P('b', 5, 5, 10, 10)]), /clean split tree/);
});

test('task agent definition: stored, editable, clearable', () => {
  const { run } = sandbox();
  run(['add', 'review it', '--agent', 'reviewer']);
  assert.equal(run(['show', 'T1']).agent, 'reviewer');
  run(['edit', 'T1', '--agent', 'scout']);
  assert.equal(run(['show', 'T1']).agent, 'scout');
  run(['edit', 'T1', '--agent', '-']);
  assert.equal(run(['show', 'T1']).agent, null);
});

test('herdr agents: both definition formats, project overrides user, bash added for atf', async () => {
  const { discoverAgents, piArgsForAgent } = await import('../adapters/herdr/lib/agents.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-agents-'));
  const user = path.join(dir, 'user');
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(path.join(user, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.pi', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(user, 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: user reviewer\ntools: read, grep\n---\nUser prompt.\n');
  fs.writeFileSync(path.join(user, 'agents.json'), JSON.stringify({ agents: [{ id: 'explorer', description: 'json agent', tools: ['read'], model: 'p/m' }] }));
  fs.writeFileSync(path.join(proj, '.pi', 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: project reviewer\ntools: [read, grep, ls]\nmodel: p/x\n---\nProject prompt.\n');
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = user;
  try {
    const defs = discoverAgents(proj);
    assert.equal(defs.get('reviewer').description, 'project reviewer');
    assert.deepEqual(defs.get('reviewer').tools, ['read', 'grep', 'ls']);
    assert.equal(defs.get('explorer').model, 'p/m');
    const { args, notes } = piArgsForAgent(defs.get('reviewer'), dir);
    assert.deepEqual(args.slice(0, 4), ['--model', 'p/x', '--tools', 'read,grep,ls,bash']);
    assert.equal(args[4], '--append-system-prompt');
    assert.equal(fs.readFileSync(args[5], 'utf8'), 'Project prompt.');
    assert.equal(notes.length, 1);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});

test('roles: plan creator is coordinator without ATF_ROLE; wait sees reviews', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-role-'));
  const env = { ...process.env, ATF_DIR: '', ATF_PLAN: '', ATF_AGENT_KIND: '', NO_COLOR: '1', ATF_NO_REGISTRY: '1' };
  delete env.ATF_ACTOR;
  delete env.ATF_ROLE;
  const run = (args, extra = {}) => JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: dir, env: { ...env, ...extra } }).toString());
  run(['init']);
  run(['plan', 'new', 'Roles']);
  run(['add', 'x']);
  assert.equal(run(['whoami']).role, 'coordinator');
  assert.equal(run(['whoami', '--as', 'someone']).role, 'agent');
  const w = { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' };
  run(['start', 'T1'], w);
  run(['review', 'T1', '-m', 'check'], w);
  assert.deepEqual(run(['wait', '--timeout', '3000']).attention, [{ task: 'T1', reason: 'review' }]);
  run(['plan', 'update', '--coordinator', 'lead']);
  assert.equal(run(['whoami'], { ATF_ACTOR: 'lead' }).role, 'coordinator');
});

test('wait: per-actor cursor; tasks finished before the wait are reported once; dispatch', () => {
  const { run } = sandbox();
  run(['add', 'a']); // T1
  run(['add', 'b']); // T2
  run(['add', 'c', '--dep', 'T1']); // T3
  run(['assign', 'T1', 'w1']);
  run(['assign', 'T2', 'w2']);
  const w1 = { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' };
  const w2 = { ATF_ACTOR: 'w2', ATF_ROLE: 'subagent' };
  run(['start', 'T1'], w1);
  run(['done', 'T1', '-m', 'finished early'], w1); // before the coordinator waits
  let r = run(['wait', '--timeout', '2000']);
  assert.deepEqual(r.events.map((e) => [e.task, e.data.status]), [['T1', 'done']]);
  // T2: assigned to w2 who has not started it (start an agent); T3: newly ready, unowned
  assert.deepEqual(r.attention, [{ task: 'T2', reason: 'start' }, { task: 'T3', reason: 'dispatch' }]);
  run(['assign', 'T3', 'w1']);
  run(['start', 'T2'], w2);
  run(['done', 'T2', '-m', 'between waits'], w2);
  r = run(['wait', '--timeout', '2000']);
  assert.deepEqual(r.events.map((e) => [e.task, e.data.status]), [['T2', 'done']], 'only what is new since the last wait');
  assert.deepEqual(r.attention, [{ task: 'T3', reason: 'start' }], 'assigned to w1, nobody started it yet');
});

test('wait: the coordinator is not woken by `block --on`, only by question-blocks', () => {
  const { run, runFail } = sandbox();
  run(['add', 'tests']); // T1
  run(['add', 'page']); // T2
  run(['assign', 'T1', 'be']);
  run(['assign', 'T2', 'fe']);
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['start', 'T2'], { ATF_ACTOR: 'fe', ATF_ROLE: 'subagent' }); // fe is working on the page
  run(['start', 'T1'], be);
  runFail(['wait', '--timeout', '500']); // nothing for the coordinator; sets its cursor
  run(['block', 'T1', '-m', 'needs page', '--on', 'T2'], be);
  assert.equal(runFail(['wait', '--timeout', '800']).timeout, true, 'dependency block is not the coordinator\'s business');
  run(['start', 'T1'], be);
  run(['block', 'T1', '-m', 'which framework?'], be);
  const r = run(['wait', '--timeout', '2000']);
  assert.deepEqual(r.attention, [{ task: 'T1', reason: 'blocked' }]);
  assert.deepEqual(r.events.filter((e) => e.task === 'T1').map((e) => [e.task, e.data.status, e.data.on ?? null]), [['T1', 'blocked', null]]);
});

test('review: request changes, resubmit, approve; follow-up joins the package', () => {
  const { run, runFail } = sandbox();
  run(['add', 'API']); // T1 (package)
  run(['add', 'login', '--parent', 'T1', '--accept', 'returns token']); // T2
  run(['assign', 'T1', 'be']);
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['next', '--package'], be);
  run(['review', 'T2', '-m', 'done'], be);
  assert.match(runFail(['changes', 'T2', '-m', 'x'], be).error, /only the coordinator/);
  run(['changes', 'T2', '-m', '1. return 401 on bad password']);
  let t = run(['show', 'T2']);
  assert.equal(t.status, 'todo');
  assert.equal(t.changes_requested, true);
  assert.equal(t.owner, 'be', 'stays with its owner');
  assert.deepEqual(t.feedback.map((f) => [f.round, f.message]), [[1, '1. return 401 on bad password']]);
  // the coordinator is reminded to start a new instance for it
  assert.deepEqual(run(['wait', '--timeout', '2000']).attention, [{ task: 'T2', reason: 'changes' }]);
  run(['start', 'T2'], be);
  run(['review', 'T2', '-m', 'fixed'], be);
  assert.equal(run(['show', 'T2']).changes_requested, false);
  run(['done', 'T2', '-m', 'approved']);
  run(['add', 'rate limit', '--from', 'T2']); // T3
  t = run(['show', 'T3']);
  assert.equal(t.origin, 'T2');
  assert.equal(t.parent, 'T1', 'follow-up joins the origin package');
  assert.equal(t.owner, 'be');
  assert.deepEqual(run(['show', 'T2']).followups, ['T3']);
  run(['changes', 'T2', '-m', 'wrong approach', '--fresh']);
  assert.equal(run(['resume-info', 'T2']).policy, 'fresh');
  assert.match(runFail(['changes', 'T3', '-m', 'x']).error, /T3 is todo; changes start a new attempt/);
});

test('attempts: a retry with new instructions is a new attempt on the same task, not a new task', () => {
  const { run, runFail, dir, env } = sandbox();
  const w = { ATF_ACTOR: 'deployer', ATF_ROLE: 'subagent' };
  run(['add', 'Deploy the services', '--accept', 'all four deployed', '--assign', 'deployer']); // T1
  run(['add', 'Smoke test', '--dep', 'T1']); // T2
  run(['add', 'Parent']); // T3
  run(['add', 'child', '--parent', 'T3']); // T4
  let t = run(['show', 'T1']);
  assert.equal(t.attempts.length, 1);

  // attempt 1 fails; the coordinator retries it with new instructions
  run(['start', 'T1'], w);
  run(['fail', 'T1', '-m', 'kubectl apply: the charts need helm'], w);
  assert.match(runFail(['changes', 'T1', '-m', 'x'], w).error, /review/i, 'not the agent: it cannot review its own task');
  let c = run(['changes', 'T1', '-m', '1. deploy with helm upgrade --install, not kubectl apply', '--fresh']);
  assert.equal(c.attempt, 2);
  t = run(['show', 'T1']);
  assert.equal(t.status, 'todo');
  assert.equal(t.changes_requested, true);
  assert.deepEqual(t.attempts.map((a) => [a.n, a.ended?.status ?? null, a.instructions]), [
    [1, 'failed', null],
    [2, null, '1. deploy with helm upgrade --install, not kubectl apply'],
  ]);
  assert.deepEqual(t.attempts[0].actors, ['deployer']);
  assert.deepEqual(run(['show', 'T2']).deps, ['T1'], 'dependents still wait on the same task');
  assert.equal(run(['list']).length, 4, 'no new task');

  // the prompt of the next agent says why it is started again
  const d = run(['dispatch', 'T1', '--name', 'deployer2']);
  assert.match(d.prompt, /this is attempt 2: the previous attempt failed: "kubectl apply: the charts need helm"/);
  assert.match(d.prompt, /helm upgrade --install/);

  // attempt 2 goes the wrong way while in progress: the coordinator stops it, attempt 3
  const w2 = { ATF_ACTOR: 'deployer2', ATF_ROLE: 'subagent' };
  run(['start', 'T1'], w2);
  c = run(['changes', 'T1', '-m', '1. deploy to staging first']);
  assert.equal(c.attempt, 3);
  t = run(['show', 'T1']);
  assert.deepEqual(t.attempts[1].ended, { ...t.attempts[1].ended, status: 'in_progress', stopped: true });
  run(['start', 'T1'], w2);
  run(['done', 'T1', '-m', 'all four deployed'], w2);
  t = run(['show', 'T1']);
  assert.deepEqual(t.attempts.map((a) => a.ended?.status), ['failed', 'in_progress', 'done']);
  const text = execFileSync('node', [ATF, 'show', 'T1'], { cwd: dir, env }).toString();
  assert.match(text, /attempts \(3\):/);
  assert.match(text, /1\. deployer failed — kubectl apply: the charts need helm/);
  assert.match(text, /2\. instructions from .*: 1\. deploy with helm/);

  // a parent: send back the subtask instead
  assert.match(runFail(['changes', 'T3', '-m', 'x']).error, /T3 is a parent task/);
});

test('outline ids: a subtask is numbered under its parent; lists follow the outline; no moves', () => {
  const { run, runFail } = sandbox({ outline: true });
  assert.equal(run(['plan', 'show']).outline_ids, true, 'new plans have them');
  run(['add', 'Design']); // T1
  run(['add', 'Build']); // T2
  run(['add', 'api', '--parent', 'T2']); // T2.1
  run(['add', 'ui', '--parent', '2']); // T2.2 (the T is optional)
  run(['add', 'Deploy']); // T3
  run(['add', 'schema', '--parent', 'T2.1']); // T2.1.1
  const late = run(['add', 'docs', '--parent', 'T2', '--dep', '2.1']).task; // added after T3: still T2.3
  assert.equal(late.id, 'T2.3');
  assert.deepEqual(late.deps, ['T2.1']);
  assert.equal(run(['add', 'Release']).task.id, 'T4', 'top-level tasks count among themselves');
  // lists read as the outline does, whatever the order they were added in
  assert.deepEqual(run(['list']).map((t) => t.id), ['T1', 'T2', 'T2.1', 'T2.1.1', 'T2.2', 'T2.3', 'T3', 'T4']);
  assert.equal(run(['show', 't2.2']).title, 'ui');
  // a follow-up lands next to its origin, numbered there
  assert.equal(run(['add', 'more ui', '--from', 'T2.2']).task.id, 'T2.4');
  // the id says where a task sits: it does not move (unless forced)
  assert.match(runFail(['edit', 'T2.2', '--parent', 'T3']).error, /cannot move under T3: cancel it and add it again there/);
  assert.equal(run(['edit', 'T2.2', '--title', 'web ui']).task.title, 'web ui');
  run(['edit', 'T2.2', '--parent', 'T3', '--force']);
  assert.equal(run(['show', 'T2.2']).parent, 'T3');
  assert.match(runFail(['plan', 'new', 'x', '--ids', 'tree']).error, /flat or outline/);
});

test('tasks for the human: theirs to do, apart from what needs them now; a misfiled question is reorganized', () => {
  const { run, runFail } = sandbox({ outline: true });
  const w = { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' };
  const me = { ATF_ACTOR: 'human', ATF_ROLE: '' };
  const wait = () => {
    try {
      return run(['wait', '--timeout', '500']);
    } catch {
      return runFail(['wait', '--timeout', '500']); // nothing for the coordinator
    }
  };
  run(['add', 'Fix the rounding bug', '--assign', 'w']); // T1
  run(['add', 'Release', '--dep', 'T1']); // T2
  // the old way: the agent's question for the human piles up under "needs you"
  run(['start', 'T1'], w);
  run(['block', 'T1', '-m', 'please tell the payments team about the rounding bug'], w);
  run(['block', 'T1', '--for', 'human', '-m', 'please tell the payments team about the rounding bug']);
  assert.ok(run(['inbox', '--for', 'human']).some((i) => i.task === 'T1' && i.kind === 'question'));
  assert.deepEqual(run(['show', 'T1']).history.filter((x) => x.to === 'blocked').map((x) => x.blocked), ['coordinator', 'human'], 'whom each wait was on (the Lanes)');

  // the coordinator reorganizes: a task for the human, the question becomes a wait on it
  const t3 = run(['add', 'Tell the payments team about the rounding bug', '--assign', 'human', '--desc', 'they own the ledger; ask them to check last week\'s refunds']).task;
  assert.equal(t3.id, 'T3');
  run(['block', 'T1', '--on', 'T3', '-m', 'waits for the human: T3']);
  run(['edit', 'T2', '--dep', 'T1,T3']);
  let inbox = run(['inbox', '--for', 'human']);
  assert.deepEqual(inbox.map((i) => [i.task, i.kind]), [['T3', 'your-task']], 'no question any more: a task for the human');
  assert.deepEqual(inbox[0].waiting, ['T1', 'T2']);
  assert.equal(inbox[0].changed, null, 'nothing added since it came');
  // the human asks for more; the coordinator adds it: the task shows it changed
  run(['note', 'T3', 'who is the contact there?'], me);
  assert.equal(run(['inbox', '--for', 'human'])[0].changed, null, 'the human\'s own note is no news to them');
  run(['note', 'T3', 'Ana runs the ledger: ana@example.org']);
  inbox = run(['inbox', '--for', 'human']);
  assert.ok(inbox[0].changed > inbox[0].ts);
  assert.deepEqual(inbox[0].notes.map((n) => n.message), ['Ana runs the ledger: ana@example.org']);
  const noted = inbox[0].changed;
  run(['edit', 'T3', '--desc', 'they own the ledger; ask Ana to check last week\'s refunds']);
  assert.ok(run(['inbox', '--for', 'human'])[0].changed > noted, 'a changed description counts too');
  // nobody starts an agent for it
  const w1 = wait();
  assert.ok(!(w1.attention ?? []).some((a) => a.task === 'T3'), JSON.stringify(w1.attention));

  // the human does it: what waited on it can go on
  run(['start', 'T3'], me);
  run(['done', 'T3', '-m', 'told them, ticket PAY-123'], me);
  assert.deepEqual(run(['inbox', '--for', 'human']), []);
  assert.equal(run(['show', 'T1']).can_resume, true);
  const w2 = wait();
  assert.ok(w2.attention.some((a) => a.task === 'T1' && a.reason === 'unblocked'), JSON.stringify(w2.attention));
});

test('steps: the parts of a task, checked off one by one; percent follows', () => {
  const { run, runFail } = sandbox();
  const w = { ATF_ACTOR: 'd', ATF_ROLE: 'subagent' };
  run(['add', 'Deploy the four services', '--assign', 'd']); // T1
  run(['add', 'other', '--assign', 'x']); // T2
  run(['start', 'T1'], w);
  run(['steps', 'T1', 'deploy gateway', 'deploy refund', 'deploy ledger', 'deploy fx'], w);
  run(['step', 'T1', '1'], w);
  run(['step', 'T1', 'deploy refund', 'start'], w);
  let t = run(['show', 'T1']);
  assert.deepEqual(t.steps.map((x) => x.status), ['done', 'in_progress', 'todo', 'todo']);
  assert.equal(t.percent, 25);
  assert.equal(t.last_message, 'step 2/4 started: deploy refund');
  run(['step', 'T1', '2', 'done', '-m', 'rev 14'], w);
  run(['step', 'T1', '4', 'skip'], w);
  t = run(['show', 'T1']);
  assert.equal(t.percent, 75);
  assert.equal(t.last_message, 'step 4/4 skipped: deploy fx');
  // a new list keeps the state of steps with the same title
  run(['steps', 'T1', 'deploy gateway', 'deploy refund', 'deploy ledger', 'smoke test'], w);
  assert.deepEqual(run(['show', 'T1']).steps.map((x) => x.status), ['done', 'done', 'todo', 'todo']);
  assert.match(runFail(['step', 'T1', '9'], w).error, /T1 has 4 steps/);
  assert.match(runFail(['steps', 'T2', 'a'], w).error, /assigned to x/);
  assert.match(runFail(['step', 'T2', '1'], { ATF_ACTOR: 'x', ATF_ROLE: 'subagent' }).error, /no steps/);
  // --add: work found on the way, after the steps there (their state kept)
  run(['steps', 'T1', '--add', 'fix the flaky test', 'deploy refund'], w);
  assert.deepEqual(run(['show', 'T1']).steps.map((x) => [x.title, x.status]), [['deploy gateway', 'done'], ['deploy refund', 'done'], ['deploy ledger', 'todo'], ['smoke test', 'todo'], ['fix the flaky test', 'todo']]);
  // the last open step done while the task still runs: a reminder (finish, or add a step)
  run(['step', 'T1', '3'], w);
  run(['step', 'T1', '4'], w);
  assert.equal(run(['step', 'T1', '3'], w).all_done, undefined, 'a step still open: no reminder');
  const last = run(['step', 'T1', '5'], w);
  assert.equal(last.all_done, true, 'the last open step done, the task still in progress: the reminder');
});

test('a parent with criteria of its own goes to review when its slices are done', () => {
  const { run, runFail } = sandbox();
  const w = { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' };
  run(['add', 'Deploy refunds', '--accept', 'deployed, end-to-end test green']); // T1: planned, criteria
  run(['add', 'build', '--parent', 'T1', '--assign', 'w']); // T2
  run(['add', 'deploy', '--parent', 'T1', '--dep', 'T2', '--assign', 'w']); // T3: a sequence
  run(['add', 'Container']); // T4: no criteria: rolls up as before
  run(['add', 'part', '--parent', 'T4', '--assign', 'w']); // T5
  run(['add', 'Smoke test', '--dep', 'T1']); // T6
  for (const id of ['T2', 'T3', 'T5']) {
    run(['start', id], w);
    run(['done', id, '-m', 'ok'], w);
  }
  let t = run(['show', 'T1']);
  assert.equal(t.status, 'review', 'written in the same write as the last slice');
  assert.equal(t.rollup_status, 'review');
  assert.equal(run(['show', 'T4']).rollup_status, 'done', 'no criteria: done when its children are');
  assert.deepEqual(run(['show', 'T6']).waiting_on, ['T1'], 'dependents wait for the review');
  assert.ok(run(['wait', '--timeout', '1000']).attention.some((a) => a.task === 'T1' && a.reason === 'review'));
  assert.match(runFail(['done', 'T1', '-m', 'x'], w).error, /only the coordinator/);
  assert.match(runFail(['changes', 'T1', '-m', 'x']).error, /send back the subtask that needs changes, or add one/);

  // the review finds a gap: a new slice puts T1 back to work; done again: review again
  run(['add', 'migrate the schema', '--parent', 'T1', '--assign', 'w']); // T7
  assert.equal(run(['show', 'T1']).status, 'todo');
  run(['start', 'T7'], w);
  run(['done', 'T7', '-m', 'ok'], w);
  assert.equal(run(['show', 'T1']).status, 'review');
  run(['done', 'T1', '-m', 'approved: deployed, e2e green']);
  t = run(['show', 'T1']);
  assert.equal(t.rollup_status, 'done');
  assert.deepEqual(run(['show', 'T6']).waiting_on, []);

  // a reopened slice reopens the approved parent
  run(['changes', 'T3', '-m', '1. redeploy with the new config']);
  assert.equal(run(['show', 'T1']).status, 'todo');
  assert.notEqual(run(['show', 'T1']).rollup_status, 'done');
});

test('parent reviews are a property of the plan: older plans keep parents as containers', () => {
  // an older plan's log (no parent_review): a parent with criteria, done children, a dependent
  const old = fold([
    ev(1, 'plan.created', undefined, { title: 'old' }),
    ev(2, 'task.created', 'T1', { title: 'Backend', acceptance: ['API works'] }),
    ev(3, 'task.created', 'T2', { title: 'endpoint', parent: 'T1' }),
    ev(4, 'task.created', 'T3', { title: 'frontend', deps: ['T1'] }),
    ev(5, 'task.status', 'T2', { status: 'in_progress' }),
    ev(6, 'task.status', 'T2', { status: 'done', message: 'ok' }),
    ev(7, 'plan.status', undefined, { status: 'completed' }),
  ]);
  assert.equal(old.tasks.T1.rollup_status, 'done', 'unchanged: a container');
  assert.deepEqual(old.tasks.T3.waiting_on, []);

  const { run, runFail } = sandbox();
  const w = { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' };
  assert.equal(run(['plan', 'show']).parent_review, true, 'a new plan has them');
  run(['plan', 'update', '--parent-review', 'off']); // as an older plan
  run(['add', 'Backend', '--accept', 'API works']); // T1
  run(['add', 'endpoint', '--parent', 'T1', '--assign', 'w']); // T2
  run(['start', 'T2'], w);
  run(['done', 'T2', '-m', 'ok'], w);
  let t = run(['show', 'T1']);
  assert.equal(t.status, 'todo', 'no review event written');
  assert.equal(t.rollup_status, 'done');
  // a running older plan opts in: its parents whose children are done go to review now
  const u = run(['plan', 'update', '--parent-review', 'on']);
  assert.deepEqual(u.review, ['T1']);
  t = run(['show', 'T1']);
  assert.equal(t.status, 'review');
  assert.match(runFail(['plan', 'update', '--parent-review', 'maybe']).error, /on or off/);
});

test('a parent reviewed by the human waits for the human', () => {
  const { run, runFail } = sandbox();
  const w = { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' };
  run(['add', 'Checkout', '--accept', 'a customer can pay', '--reviewer', 'human']); // T1
  run(['add', 'api', '--parent', 'T1', '--assign', 'w']); // T2
  run(['start', 'T2'], w);
  run(['done', 'T2', '-m', 'ok'], w);
  assert.equal(run(['show', 'T1']).status, 'review');
  assert.ok(!(run(['wait', '--timeout', '500']).attention ?? []).some((a) => a.task === 'T1'), 'not the coordinator\'s to approve');
  assert.ok(run(['inbox', '--for', 'human']).some((i) => i.task === 'T1' && i.kind === 'your-review'));
  assert.match(runFail(['done', 'T1', '-m', 'x']).error, /reviewed by human/);
  run(['done', 'T1', '-m', 'works'], { ATF_ACTOR: 'human' });
  assert.equal(run(['show', 'T1']).rollup_status, 'done');
});

test('reviews: --by human tasks are not for the coordinator; feedback drafts submit in one write', () => {
  const { run, dir } = sandbox();
  run(['add', 'login']); // T1
  run(['add', 'docs']); // T2
  run(['assign', 'T1', 'w1']);
  run(['assign', 'T2', 'w2']);
  const w1 = { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' };
  const w2 = { ATF_ACTOR: 'w2', ATF_ROLE: 'subagent' };
  run(['start', 'T1'], w1);
  run(['review', 'T1', '-m', 'please test login', '--by', 'human'], w1);
  run(['start', 'T2'], w2);
  run(['review', 'T2', '-m', 'docs done'], w2);
  assert.deepEqual(run(['wait', '--timeout', '2000']).attention, [{ task: 'T2', reason: 'review' }], 'T1 waits for the human');
  const me = { ATF_ACTOR: 'human' }; // the human: a distinct actor (the board writes as it too)
  assert.equal(run(['whoami'], me).role, 'human', 'even with $ATF_ROLE=coordinator in the shell');
  run(['feedback', 'change', 'T1', 'error message unclear'], me);
  run(['feedback', 'change', 'T1', 'focus lost', '--file', 'a.tsx', '--line', '4'], me);
  run(['feedback', 'approve', 'T2'], me);
  assert.equal(run(['feedback'], me).length, 3);
  const before = fs.readFileSync(path.join(dir, '.atf', 'plans', run(['status']).id, 'events.jsonl'), 'utf8').trim().split('\n').length;
  run(['feedback', 'submit'], me);
  const lines = fs.readFileSync(path.join(dir, '.atf', 'plans', run(['status']).id, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const batch = lines.slice(before);
  // v2: the human's change requests do not send T1 back; they are one note for the
  // coordinator, which decides. The approval of T2 takes effect directly.
  assert.deepEqual(batch.map((e) => e.type), ['task.note', 'task.status', 'plan.review']);
  assert.equal(new Set(batch.map((e) => e.seq)).size, 3);
  const t1 = run(['show', 'T1']);
  assert.equal(t1.status, 'review', 'stays in review until the coordinator acts');
  assert.equal(t1.changes_requested, false);
  assert.equal(t1.human_input[0].message, 'change request: 1. error message unclear\n2. focus lost (a.tsx:4)');
  assert.equal(run(['show', 'T2']).status, 'done');
  assert.equal(run(['feedback'], me).length, 0, 'drafts cleared');
  const r = run(['wait', '--timeout', '2000']);
  assert.ok(r.events.some((e) => e.type === 'plan.review'), 'coordinator hears about the review once');
  assert.deepEqual(r.attention, [{ task: 'T1', reason: 'human' }]);
  // the coordinator decides: it sends T1 back with its own instructions; handled
  run(['changes', 'T1', '-m', '1. clearer error text 2. keep focus in the form']);
  assert.deepEqual(run(['show', 'T1']).human_input, []);
  assert.equal(run(['show', 'T1']).feedback[0].actor, 'lead');
});

test('start --early: before dependencies, then block --on and resume', () => {
  const { run, runFail } = sandbox();
  run(['add', 'api']); // T1
  run(['add', 'client', '--dep', 'T1']); // T2
  const w = { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' };
  assert.match(runFail(['start', 'T2'], w).error, /--early/);
  run(['start', 'T2', '--early'], w);
  const t = run(['show', 'T2']);
  assert.equal(t.status, 'in_progress');
  assert.match(t.last_message, /started early: T1/);
  run(['block', 'T2', '--on', 'T1', '-m', 'needs the api'], w);
  run(['start', 'T1']);
  run(['done', 'T1', '-m', 'ok']);
  assert.deepEqual(run(['wait', '--timeout', '2000']).attention, [{ task: 'T2', reason: 'unblocked' }]);
  run(['edit', 'T2', '--dep', '']);
  assert.deepEqual(run(['show', 'T2']).deps, [], "--dep '' removes all dependencies");
});

test('wait: no old events for a new agent; events already acted on are not repeated', () => {
  const { run } = sandbox();
  run(['add', 'a']); // T1
  run(['add', 'b']); // T2
  run(['note', 'T1', 'context for whoever does T1']);
  run(['assign', 'T1', 'fresh']);
  const fresh = { ATF_ACTOR: 'fresh', ATF_ROLE: 'subagent' };
  // T1 is assigned but nobody works on it yet: the coordinator is told to start an agent
  let r = run(['wait', '--timeout', '1500']);
  assert.deepEqual(r.attention, [{ task: 'T1', reason: 'start' }, { task: 'T2', reason: 'dispatch' }]);
  // coordinator: T1 goes to review, coordinator acts on it without waiting (woken by a message)
  run(['start', 'T1'], fresh);
  run(['review', 'T1', '-m', 'check'], fresh); // coordinator is NOT waiting now ...
  run(['assign', 'T2', 'other']);
  const other = { ATF_ACTOR: 'other', ATF_ROLE: 'subagent' };
  run(['start', 'T2'], other);
  run(['done', 'T2', '-m', 'finished while the coordinator was busy'], other);
  run(['note', 'T1', 'looked at it']); // ... it is woken by a message and acts on T1
  r = run(['wait', '--timeout', '1500']);
  assert.deepEqual(r.events.map((e) => [e.task, e.data.status]), [['T2', 'done']], 'T1 review event not repeated, T2 still reported');
  assert.deepEqual(r.attention, [{ task: 'T1', reason: 'review' }], 'T1 is still in review: level attention remains');
});

test('herdr sweep (v2): closes finished agents, never relaunches them, nudges the coordinator', async () => {
  const { dir, run } = sandbox(); // coordinator "lead"
  const sub = (who) => ({ ATF_ACTOR: who, ATF_ROLE: 'subagent' });
  run(['add', 'api', '--assign', 'be']); // T1: be finishes it
  run(['add', 'ui', '--assign', 'fe']); // T2: fe submits it, gets changes back, has exited
  run(['add', 'db', '--assign', 'st']); // T3: st stalls (idle, task in progress)
  run(['start', 'T1'], sub('be'));
  run(['done', 'T1', '-m', 'ok'], sub('be'));
  run(['start', 'T2'], sub('fe'));
  run(['review', 'T2', '-m', 'check'], sub('fe'));
  run(['changes', 'T2', '-m', '1. bigger buttons']);
  run(['start', 'T3'], sub('st'));
  const root = path.join(dir, '.atf');
  const { getCurrentPlan } = await import('../src/store.mjs');
  const planId = getCurrentPlan(root);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-state-'));
  const calls = path.join(state, 'calls.log');
  const fake = path.join(state, 'herdr');
  const agents = (coordinator) => [
    ...(coordinator ? [{ name: 'lead', pane_id: 'w1:p1', agent_status: 'idle', cwd: dir }] : []),
    { name: 'be', pane_id: 'w1:p2', agent_status: 'idle', cwd: dir },
    { name: 'st', pane_id: 'w1:p3', agent_status: 'idle', cwd: dir },
  ];
  const script = (list) => `#!/bin/sh\necho "$@" >> '${calls}'\ncase "$1 $2" in\n  "agent list") echo '${JSON.stringify({ result: { agents: list } })}';;\n  "agent prompt") echo '{"result":{}}';;\n  *) echo '{"result":{}}';;\nesac\n`;
  const long = Date.now() - 10 * 60_000; // idle for long: past the grace period and the stall time
  const rec = (name) => ({ name, kind: 'pi', root, plan: planId, launchedAt: long, idleSince: long });
  fs.writeFileSync(path.join(state, 'agents.json'), JSON.stringify({ [`${root}#be`]: rec('be'), [`${root}#fe`]: rec('fe'), [`${root}#st`]: rec('st') }));
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: state, ATF_REGISTRY: path.join(dir, 'registry.json') });
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const { lifecycleSweep, nudgeText } = await import('../adapters/herdr/lib/launch.mjs');
    fs.writeFileSync(fake, script(agents(true)), { mode: 0o755 });
    const r = lifecycleSweep(root);
    const log = fs.readFileSync(calls, 'utf8');
    assert.match(log, /pane close w1:p2/, 'be finished its assignment: closed');
    assert.doesNotMatch(log, /pane close w1:p3/, 'st has a task in progress: not closed');
    assert.doesNotMatch(log, /agent start/, 'fe has work (changes) but is never relaunched by the sweep');
    assert.match(log, /agent prompt w1:p1 \[ATF\][^\n]*T2 changes[^\n]*T3 stalled/, 'the coordinator is told: start an agent for T2; T3 stalled');
    assert.ok(r.actions.some((a) => /closed be/.test(a)));
    // no coordinator running: the sweep only logs it; the human is notified by notify.mjs
    fs.writeFileSync(calls, '');
    fs.writeFileSync(fake, script(agents(false)), { mode: 0o755 });
    assert.ok(lifecycleSweep(root).actions.some((a) => /no coordinator running/.test(a)));
    assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /notification show/);
    const st = { title: 'P', id: 'p1', tasks: { T2: { title: 'ui' } } };
    assert.match(nudgeText(st, { id: 'lead' }, [{ task: 'T2', reason: 'changes' }], [{ id: 'T3', owner: 'st' }]), /T2 changes \(ui\); T3 stalled .*atf spawn <id>/);
  } finally {
    restoreEnv(saved);
  }
});
test('herdr restore: after a restart the coordinator is relaunched in place, stale agents closed, the board reopened', async () => {
  const { dir, run } = sandbox(); // coordinator "lead"
  run(['add', 'api', '--assign', 'be']); // T1: in progress when herdr went down
  run(['add', 'docs']); // T2
  run(['start', 'T1'], { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' });
  const root = path.join(dir, '.atf');
  const { getCurrentPlan, transact } = await import('../src/store.mjs');
  const planId = getCurrentPlan(root);
  transact(root, planId, { id: 'atf-herdr', role: 'launcher' }, () => [{ type: 'plan.session', data: { ref: '/s/lead.jsonl', kind: 'pi', actor: 'lead' } }]);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-state-'));
  const calls = path.join(state, 'calls.log');
  const fake = path.join(state, 'herdr');
  // what herdr restored: the panes with their names, pi resumed in them (under their old
  // agent names), a shell where the board was, and a pane of the user's own
  const panes = [
    { pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1', label: 'lead', agent: 'pi', cwd: dir },
    { pane_id: 'w1:p4', tab_id: 'w1:t1', workspace_id: 'w1', label: 'ATF board', cwd: dir },
    { pane_id: 'w1:p2', tab_id: 'w1:t2', workspace_id: 'w1', label: 'be', agent: 'pi', cwd: dir },
    { pane_id: 'w1:p7', tab_id: 'w1:t3', workspace_id: 'w1', agent: 'pi', cwd: dir },
  ];
  const agents = [
    { name: 'lead', pane_id: 'w1:p1', agent_status: 'idle', cwd: dir, agent_session: { value: '/s/lead.jsonl' } },
    { name: 'be', pane_id: 'w1:p2', agent_status: 'idle', cwd: dir, agent_session: { value: '/s/be.jsonl' } },
    { name: 'mine', pane_id: 'w1:p7', agent_status: 'idle', cwd: dir, agent_session: { value: '/s/mine.jsonl' } },
  ];
  const j = (x) => JSON.stringify({ result: x });
  fs.writeFileSync(
    fake,
    `#!/bin/sh\necho "$@" >> '${calls}'\ncase "$1 $2" in\n  "pane list") echo '${j({ panes })}';;\n  "agent list") echo '${j({ agents })}';;\n  "pane split") echo '${j({ pane: { pane_id: 'w1:p9' } })}';;\n  "agent get") echo '{"result":{}}';;\n  *) echo '{"result":{}}';;\nesac\n`,
    { mode: 0o755 },
  );
  const rec = { launchedAt: Date.now() - 3_600_000, root, plan: planId, kind: 'pi' };
  fs.writeFileSync(
    path.join(state, 'agents.json'),
    JSON.stringify({ [`${root}#lead`]: { ...rec, name: 'lead', actor: 'lead', role: 'coordinator', pane: 'w1:p1' }, [`${root}#be`]: { ...rec, name: 'be', task: 'T1', pane: 'w1:p2' } }),
  );
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: state, ATF_REGISTRY: path.join(dir, 'registry.json'), HERDR_PLUGIN_CONFIG_DIR: path.join(state, 'cfg') });
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const { restore, restoreSummary } = await import('../adapters/herdr/lib/restore.mjs');
    const boards = [];
    const r = await restore({ settleMs: 0, openBoard: (at) => (boards.push(at), null) });
    const log = fs.readFileSync(calls, 'utf8');
    assert.match(log, /pane close w1:p2/, "the subagent's stale pane is closed");
    assert.match(log, /pane split --pane w1:p1 .*--env ATF_PLAN=[^ ]+ .*--env ATF_ROLE=coordinator/, 'the coordinator gets its environment back, in the spot of its old pane');
    assert.match(log, /pane close w1:p1/);
    assert.match(log, /agent start lead --kind pi --pane w1:p9 -- --session \/s\/lead\.jsonl/, 'resuming its session');
    assert.match(log, /agent prompt w1:p9 \[ATF\] You were restarted[^\n]*T1 \(be\)/, 'told to reassess, with the task that lost its agent');
    assert.doesNotMatch(log, /pane close w1:p7/, "the user's own pi is left alone");
    assert.deepEqual(boards, [{ root, target: 'w1:p1', workspace: 'w1', tab: 'w1:t1' }], 'the board comes back beside the coordinator');
    assert.equal(restoreSummary(r), 'coordinator of Test plan restarted; 1 task in progress handed to it; 1 stale agent pane closed; 1 board reopened');
    const reg = JSON.parse(fs.readFileSync(path.join(state, 'agents.json'), 'utf8'));
    assert.equal(reg[`${root}#lead`].pane, 'w1:p9');
    assert.equal(reg[`${root}#be`].pane, null);
  } finally {
    restoreEnv(saved);
  }
});
test('herdr coordinate: in the plan workspace while it exists, else a new one for the project', async () => {
  const { dir } = sandbox(); // coordinator "lead"
  const root = path.join(dir, '.atf');
  const { getCurrentPlan } = await import('../src/store.mjs');
  const planId = getCurrentPlan(root);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-state-'));
  const calls = path.join(state, 'calls.log');
  const fake = path.join(state, 'herdr');
  const j = (x) => JSON.stringify({ result: x });
  const script = (panes) =>
    `#!/bin/sh\necho "$@" >> '${calls}'\ncase "$1 $2" in\n  "pane list") echo '${j({ panes })}';;\n  "workspace list") echo '${j({ workspaces: [{ workspace_id: 'w3', label: path.basename(dir) }] })}';;\n  "workspace create") echo '${j({ workspace: { workspace_id: 'w8' }, tab: { tab_id: 'w8:t1' }, root_pane: { pane_id: 'w8:p1' } })}';;\n  "tab create") echo '${j({ tab: { tab_id: 'w3:t2' }, root_pane: { pane_id: 'w3:p5' } })}';;\n  "pane split") echo '${j({ pane: { pane_id: 'w8:p2' } })}';;\n  "agent get") echo '{"result":{}}';;\n  *) echo '{"result":{}}';;\nesac\n`;
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: state, ATF_REGISTRY: path.join(dir, 'registry.json'), HERDR_PLUGIN_CONFIG_DIR: path.join(state, 'cfg') });
  delete process.env.HERDR_SOCKET_PATH;
  delete process.env.HERDR_WORKSPACE_ID;
  try {
    const { launchCoordinator } = await import('../adapters/herdr/lib/launch.mjs');
    // the project's workspace (named after its folder, a pane working in it): a tab there
    fs.writeFileSync(fake, script([{ pane_id: 'w3:p1', workspace_id: 'w3', cwd: dir }]), { mode: 0o755 });
    assert.equal(launchCoordinator({ root, planId }).created, null);
    assert.match(fs.readFileSync(calls, 'utf8'), /tab create --workspace w3 /);
    // closed: a workspace of its own again, named after the folder
    fs.writeFileSync(calls, '');
    fs.writeFileSync(fake, script([{ pane_id: 'w1:p1', workspace_id: 'w1', cwd: os.tmpdir() }]), { mode: 0o755 });
    const r = launchCoordinator({ root, planId });
    const log = fs.readFileSync(calls, 'utf8');
    assert.match(log, new RegExp(`workspace create --cwd ${dir} --label ${path.basename(dir)} --focus`));
    assert.match(log, /tab rename w8:t1 plan: Test plan/);
    assert.deepEqual([r.pane, r.created?.tab], ['w8:p1', 'w8:t1']);
    // the human quit it, its shell stayed: closed only when asked to (the board asks first)
    fs.writeFileSync(fake, script([{ pane_id: 'w8:p1', workspace_id: 'w8', cwd: dir, label: 'lead' }]), { mode: 0o755 });
    fs.writeFileSync(calls, '');
    const kept = launchCoordinator({ root, planId });
    assert.equal(kept.leftover, 'w8:p1');
    assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /pane close w8:p1/);
    fs.writeFileSync(fake, script([{ pane_id: 'w8:p1', workspace_id: 'w8', cwd: dir, label: 'lead' }]), { mode: 0o755 });
    const reg = JSON.parse(fs.readFileSync(path.join(state, 'agents.json'), 'utf8'));
    for (const v of Object.values(reg)) if (v.actor === 'lead') v.pane = 'w8:p1'; // as before the second start
    fs.writeFileSync(path.join(state, 'agents.json'), JSON.stringify(reg));
    fs.writeFileSync(calls, '');
    const reused = launchCoordinator({ root, planId, reusePane: true });
    const log2 = fs.readFileSync(calls, 'utf8');
    assert.match(log2, /pane split --pane w8:p1 /);
    assert.match(log2, /pane close w8:p1/);
    assert.deepEqual([reused.pane, reused.leftover], ['w8:p2', null]);
  } finally {
    restoreEnv(saved);
  }
});
test('herdr notifications: once per item that needs the human; terminal toast, bell and progress mark', async () => {
  const { dir, run } = sandbox(); // coordinator "lead"
  const sub = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['add', 'api', '--assign', 'be', '--reviewer', 'human']); // T1: the human reviews it
  run(['add', 'db', '--assign', 'be']); // T2
  run(['start', 'T1'], sub);
  const root = path.join(dir, '.atf');
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-state-'));
  const calls = path.join(state, 'calls.log');
  const fake = path.join(state, 'herdr');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${calls}'\necho '{"result":{}}'\n`, { mode: 0o755 });
  const tty = path.join(state, 'tty'); // stands in for the herdr client's terminal
  fs.writeFileSync(tty, '');
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: state, HERDR_ENV: '1', ATF_REGISTRY: path.join(dir, 'registry.json') });
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const { notifyTick, notifyConfig } = await import('../adapters/herdr/lib/notify.mjs');
    // a live coordinator, busy: nothing needs the human yet
    const lead = { name: 'lead', pane_id: 'w1:p1', agent_status: 'working', cwd: dir };
    const idx = (...list) => new Map(list.flatMap((a) => [[`pane:${a.pane_id}`, a], [`name:${a.name}`, a], [`names:${a.name}`, [a]]]));
    const cfg = notifyConfig({ terminal: ['toast', 'bell', 'progress'], settle_seconds: 0 });
    const tick = (agents = idx(lead)) => notifyTick({ agents, roots: [root], ttys: [tty], cfg });
    let r = tick();
    assert.deepEqual([r.count, r.sent], [0, 0]);
    assert.equal(fs.readFileSync(tty, 'utf8'), '', 'nothing waits: no mark either');
    // T1 goes to the human's review: one notification, through herdr and the terminal
    run(['review', 'T1', '-m', 'check the API'], sub);
    r = tick();
    assert.deepEqual([r.count, r.sent], [1, 1]);
    assert.match(fs.readFileSync(calls, 'utf8'), /notification show ATF · Test plan --body T1 waits for your review \(api\) --sound request/);
    assert.equal(fs.readFileSync(tty, 'utf8'), '\x1b]777;notify;ATF · Test plan;T1 waits for your review (api)\x1b\\\x07\x1b]9;4;4;100\x1b\\');
    // ... and only once
    fs.writeFileSync(calls, '');
    fs.writeFileSync(tty, '');
    assert.equal(tick().sent, 0);
    assert.equal(fs.readFileSync(calls, 'utf8') + fs.readFileSync(tty, 'utf8'), '');
    // a T2 review for the coordinator is not the human's, while the coordinator runs
    run(['start', 'T2'], sub);
    run(['review', 'T2', '-m', 'done'], sub);
    assert.deepEqual([tick().count, fs.readFileSync(calls, 'utf8')], [1, '']);
    // the coordinator stops: its items and "no coordinator" become the human's
    r = tick(idx());
    assert.equal(r.count, 3);
    const said = fs.readFileSync(calls, 'utf8');
    assert.match(said, /notification show ATF · 2 things need you · Test plan --body /);
    assert.ok(said.includes('T2 in review (db)') && said.includes('no coordinator running'));
    // the human approves T1, a coordinator is back and approves T2: the mark goes off
    run(['done', 'T1', '-m', 'approved'], { ATF_ACTOR: 'human', ATF_ROLE: 'human' });
    run(['done', 'T2', '-m', 'ok']);
    fs.writeFileSync(tty, '');
    assert.deepEqual(tick().items, [], 'all finished: nothing waits');
    assert.equal(fs.readFileSync(tty, 'utf8'), '\x1b]9;4;0;0\x1b\\', 'nothing waits any more: the mark is cleared');
    fs.writeFileSync(tty, '');
    r = tick(idx()); // none runs
    assert.ok(!r.items.some((i) => /all tasks finished/.test(i.text)), 'all finished: nobody is notified (its coordinator asks whether to close it)');
    run(['plan', 'status', 'completed', '-m', 'done', '--relay', 'close it']);
    fs.writeFileSync(tty, '');
    assert.equal(tick().count, 0);
    assert.equal(fs.readFileSync(tty, 'utf8'), '', 'closed: no mark to clear');
    // an item one caller misses (the board sees its plans, a sweep only the known projects):
    // notified once, not again each time it is seen anew; again only after two minutes gone
    run(['plan', 'status', 'active', '-m', 'again']);
    run(['add', 'Check the dashboard', '--assign', 'human']);
    const t0 = Date.now();
    const at = (ms, rts) => notifyTick({ agents: idx(lead), roots: rts, ttys: [tty], cfg, now: t0 + ms });
    assert.equal(at(0, [root]).sent, 1);
    assert.equal(at(1000, []).sent, 0, 'a tick without the plan');
    assert.equal(at(2000, [root]).sent, 0, 'seen again at once: not notified again');
    at(3000, []);
    assert.equal(at(3000 + 121_000, []).sent, 0);
    assert.equal(at(3000 + 122_000, [root]).sent, 1, 'gone two minutes and back: notified again');
    // a process with older code (a board left open across an update) sits out: it would
    // disagree with the newer one on what needs the human and notify the same item again
    const { CODE_REV } = await import('../adapters/herdr/lib/notify.mjs');
    const sf = path.join(process.env.HERDR_PLUGIN_STATE_DIR, 'attention.json');
    fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, 'utf8')), rev: CODE_REV + 1 }));
    const old = at(200_000, [root]);
    assert.equal(old.outdated, true);
    assert.equal(old.sent, 0);
  } finally {
    restoreEnv(saved);
  }
});


test('--review: the owner must submit for review; the coordinator approves', () => {
  const { run, runFail } = sandbox();
  run(['add', 'migrate', '--review', '--assign', 'be']); // T1
  run(['add', 'docs', '--assign', 'be']); // T2
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  assert.equal(run(['show', 'T1']).review, true);
  run(['start', 'T1'], be);
  assert.match(runFail(['done', 'T1', '-m', 'ok'], be).error, /needs review.*atf review T1/);
  run(['review', 'T1', '-m', 'check the migration'], be);
  assert.match(runFail(['done', 'T1', '-m', 'self-approve'], be).error, /only the coordinator \(or the human\) reviews T1.*wait for the verdict/);
  run(['done', 'T1', '-m', 'approved']); // coordinator
  assert.equal(run(['show', 'T1']).status, 'done');
  run(['start', 'T2'], be);
  run(['done', 'T2', '-m', 'ok'], be); // no --review: done is fine
  run(['edit', 'T2', '--review=false']);
  run(['add', 'ui', '--reviewer', 'human', '--assign', 'be']); // T3: a reviewer implies review
  run(['start', 'T3'], be);
  assert.match(runFail(['done', 'T3', '-m', 'ok'], be).error, /needs review/);
  run(['edit', 'T3', '--review']);
  run(['edit', 'T3', '--review=false', '--reviewer', '-']);
  assert.equal(run(['show', 'T3']).review, false);
  run(['done', 'T3', '-m', 'ok'], be);
});

test('status: agents that have not started yet still show a role', () => {
  const { run } = sandbox();
  run(['add', 'a', '--assign', 'be']);
  const be = run(['status']).actors?.be ?? run(['plan', 'show']).actors?.be;
  assert.equal(be.role, 'subagent');
  assert.equal(be.role_inferred, true);
  assert.equal(run(['whoami'], { ATF_ACTOR: 'be', ATF_ROLE: '' }).role, 'agent', 'inferred display role is not a recorded one');
});

test('herdr board: a restored "ATF board" pane without a running board is not a board', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-board-'));
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_PLUGIN_STATE_DIR: dir, HERDR_SOCKET_PATH: '/tmp/test.sock', HERDR_PLUGIN_ID: 'atf.herdr' });
  try {
    const { isLiveBoard, registerBoardProcess } = await import('../adapters/herdr/lib/herdr.mjs');
    const pane = { pane_id: 'w1:p9', label: 'ATF board' };
    assert.equal(isLiveBoard(pane), false, 'no registration: a restored shell');
    // a running board (any process whose command mentions atf-herdr) registers itself
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', 'atf-herdr'], { stdio: 'ignore' });
    process.env.HERDR_PANE_ID = 'w1:p9';
    registerBoardProcess(); // writes this process's pid; point it at the child instead
    const reg = path.join(dir, 'boards', fs.readdirSync(path.join(dir, 'boards'))[0]);
    fs.writeFileSync(reg, JSON.stringify({ ...JSON.parse(fs.readFileSync(reg, 'utf8')), pid: child.pid }));
    assert.equal(isLiveBoard(pane), true);
    assert.equal(isLiveBoard({ ...pane, label: 'other' }), false);
    child.kill();
    await new Promise((r) => child.on('exit', r));
    assert.equal(isLiveBoard(pane), false, 'board process gone');
  } finally {
    restoreEnv(saved);
  }
});

test('rollup: a package with one task in progress and one blocked --on it is in progress', () => {
  const { run } = sandbox();
  run(['add', 'pkg', '--assign', 'be']); // T1
  run(['add', 'api', '--parent', 'T1']); // T2
  run(['add', 'tests', '--parent', 'T1']); // T3
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['start', 'T2'], be);
  run(['start', 'T3'], be);
  run(['block', 'T3', '-m', 'needs the api', '--on', 'T2'], be);
  assert.equal(run(['show', 'T1']).rollup_status, 'in_progress');
  run(['block', 'T2', '-m', 'which auth scheme?'], be); // a question: now it is blocked
  const t1 = run(['show', 'T1']);
  assert.equal(t1.rollup_status, 'blocked');
  assert.equal(t1.rollup_waiting, false);
});

test('wait: the coordinator is not reminded about work its agents are doing', () => {
  const { run, runFail } = sandbox();
  run(['add', 'a', '--assign', 'be']); // T1
  run(['add', 'b', '--assign', 'be']); // T2
  const be = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['start', 'T1'], be);
  // be works on T1: its other ready task T2 is not the coordinator's business
  assert.equal(runFail(['wait', '--timeout', '800']).timeout, true, 'be is busy: nothing to start');
  run(['review', 'T1', '-m', 'check it'], be); // be finishes and exits
  const r = run(['wait', '--timeout', '2000']);
  assert.deepEqual(r.attention, [{ task: 'T1', reason: 'review' }, { task: 'T2', reason: 'start' }], 'review T1, start an agent for T2');
});

test('herdr sessions: filed on the tasks a launched agent works on, not on a guessed leaf', async () => {
  const { dir, run } = sandbox();
  run(['add', 'pkg', '--assign', 'be']); // T1
  run(['add', 'a', '--parent', 'T1']); // T2
  run(['add', 'b', '--parent', 'T1']); // T3
  const root = path.join(dir, '.atf');
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-state-'));
  const fake = path.join(state, 'herdr');
  fs.writeFileSync(fake, '#!/bin/sh\necho \'{"result":{"agent":{"agent_session":{"value":"sess-1"}}}}\'\n', { mode: 0o755 });
  const { getCurrentPlan, readEvents } = await import('../src/store.mjs');
  const planId = getCurrentPlan(root);
  fs.writeFileSync(path.join(state, 'agents.json'), JSON.stringify({ [`${root}#be`]: { name: 'be', kind: 'pi', root, plan: planId } }));
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: state, ATF_REGISTRY: path.join(dir, 'registry.json') });
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const { recordSessionsForEvents } = await import('../adapters/herdr/lib/launch.mjs');
    run(['start', 'T3'], { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' }); // the agent picked T3
    recordSessionsForEvents(root, planId, readEvents(root, planId));
    assert.equal(run(['show', 'T3']).sessions.be?.ref, 'sess-1');
    assert.equal(run(['show', 'T2']).sessions.be, undefined, 'not on a task it did not touch');
  } finally {
    restoreEnv(saved);
  }
});

test('e2e findings: review permissions, answered questions, fresh is one-shot, plan reopens, cycles', () => {
  const { run, runFail } = sandbox();
  const carol = { ATF_ACTOR: 'carol', ATF_ROLE: 'subagent' };
  const bob = { ATF_ACTOR: 'bob', ATF_ROLE: 'subagent' };
  const human = { ATF_ACTOR: 'human' };
  run(['add', 'ui', '--assign', 'carol', '--reviewer', 'human']); // T1
  run(['add', 'api', '--assign', 'bob']); // T2
  run(['start', 'T1'], carol);
  run(['review', 'T1', '-m', 'please test'], carol);
  // a subagent cannot approve its own task through feedback, nor send back someone else's
  run(['feedback', 'approve', 'T1'], carol);
  assert.match(runFail(['feedback', 'submit'], carol).error, /reviewed by human/);
  run(['feedback', 'drop'], carol);
  // the coordinator does not approve a task for the human either
  assert.match(runFail(['done', 'T1', '-m', 'ok']).error, /reviewed by human/);
  run(['feedback', 'approve', 'T1'], human);
  run(['feedback', 'submit'], human);
  assert.equal(run(['show', 'T1']).status, 'done');
  // others cannot reopen or release a task they don't own
  assert.match(runFail(['reopen', 'T1'], bob).error, /assigned to carol/);
  run(['start', 'T2'], bob);
  assert.match(runFail(['release', 'T2'], carol).error, /only they or the coordinator/);
  // agents add only inside their package
  assert.match(runFail(['add', 'stray'], bob).error, /inside your own work package/);
  // an answered question: the coordinator now starts a new instance with the answer
  run(['block', 'T2', '-m', 'which db?'], bob);
  assert.deepEqual(run(['wait', '--timeout', '1000']).attention, [{ task: 'T2', reason: 'blocked' }]);
  run(['note', 'T2', 'postgres']);
  assert.deepEqual(run(['wait', '--timeout', '1000']).attention, [{ task: 'T2', reason: 'answered' }]);
  run(['plan', 'update', '--resume', 'auto']);
  // --fresh applies to the next attempt only
  run(['start', 'T2'], bob);
  run(['review', 'T2', '-m', 'done'], bob);
  run(['changes', 'T2', '-m', '1. wrong approach', '--fresh']);
  assert.equal(run(['resume-info', 'T2']).mode, 'fresh');
  run(['start', 'T2'], bob);
  run(['review', 'T2', '-m', 'again'], bob);
  run(['changes', 'T2', '-m', '1. small fix']);
  assert.equal(run(['resume-info', 'T2', '--for', 'bob']).policy, 'auto', 'not sticky');
  // sending back a task in a completed plan reopens the plan
  run(['start', 'T2'], bob);
  run(['review', 'T2', '-m', 'ok'], bob);
  run(['done', 'T2', '-m', 'approved']);
  // closing the plan is the human's decision: the coordinator asks, then records their words
  const w = run(['wait', '--timeout', '200']);
  assert.match(w.note, /all tasks are finished: .*add the next tasks now; .*ask the human whether to close the plan/);
  assert.match(runFail(['plan', 'status', 'completed']).error, /closing the plan is the human's decision: ask them/);
  assert.equal(run(['status']).status, 'active');
  run(['plan', 'status', 'completed', '--relay', 'yes, close it']);
  assert.deepEqual([run(['status']).status, run(['status']).status_message], ['completed', 'yes, close it']);
  run(['changes', 'T2', '-m', '1. one more thing']);
  assert.equal(run(['status']).status, 'active');
  // dependency cycles are refused
  run(['add', 'x', '--dep', 'T2']); // T3
  assert.match(runFail(['edit', 'T2', '--dep', 'T3']).error, /dependency cycle/);
  // block --on a finished task is refused
  run(['start', 'T2'], bob);
  assert.match(runFail(['block', 'T2', '-m', 'w', '--on', 'T1'], bob).error, /already done/);
});

test('herdr board: the Overview lists what needs the human and acts on it directly', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'Cart API', '--reviewer', 'human', '--assign', 'api', '--accept', 'tests pass']); // T1
  run(['add', 'Order model', '--assign', 'be']); // T2
  run(['add', 'Docs']); // T3
  run(['start', 'T1'], { ATF_ACTOR: 'api', ATF_ROLE: '' });
  run(['artifact', 'T1', 'feature/cart', '--kind', 'branch'], { ATF_ACTOR: 'api', ATF_ROLE: '' });
  run(['review', 'T1', '-m', 'cart endpoints with 14 tests', '--by', 'human'], { ATF_ACTOR: 'api', ATF_ROLE: '' });
  run(['start', 'T2'], { ATF_ACTOR: 'be', ATF_ROLE: '' });
  run(['progress', 'T2', 'migrations written, now the repository'], { ATF_ACTOR: 'be', ATF_ROLE: '' });
  const render = (keys) =>
    JSON.parse(
      execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '120', '40', JSON.stringify(keys)], {
        cwd: dir,
        env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
      }).toString(),
    );
  const [first, approved] = render(['a']);
  const needs = first.slice(first.indexOf('NEEDS YOU'), first.indexOf('IN FLIGHT'));
  assert.match(needs, /◎ review\s+T1 Cart API/);
  assert.match(needs, /cart endpoints with 14 tests/, 'its message is right under it');
  const flight = first.slice(first.indexOf('IN FLIGHT'));
  assert.match(flight, /T2 Order model\s+migrations written, now the repository/, 'current work with its latest progress');
  assert.doesNotMatch(flight.split('───')[0], /T3 Docs/, 'tasks nobody works on stay out of the overview');
  assert.match(first, /artifacts[\s\S]*branch\s+feature\/cart/, 'context panel shows what to review');
  assert.match(first, /a approve\s+x changes/);
  assert.match(approved, /approved T1: done/);
  assert.equal(run(['show', 'T1']).status, 'done', 'a approves at once, as the human');
  assert.equal(run(['show', 'T1']).history.at(-1).actor, 'human');
});

test('herdr board: the Log can be searched and filtered by plan', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'Stripe adapter', '--assign', 'pay']); // T1
  run(['add', 'Docs']); // T2
  run(['start', 'T1'], { ATF_ACTOR: 'pay', ATF_ROLE: '' });
  run(['block', 'T1', '-m', 'which refund service?'], { ATF_ACTOR: 'pay', ATF_ROLE: '' });
  run(['plan', 'new', 'Other plan']);
  run(['add', 'Unrelated']);
  const frames = JSON.parse(
    execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '120', '30', JSON.stringify(['3', '/', ...'refund', '\r', '\x1b', 'p', ...'other', '\r'])], {
      cwd: dir,
      env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
    }).toString(),
  );
  const log = frames[1];
  assert.match(log, /plan all 2 plans/);
  assert.match(log, /Unrelated/);
  const searched = frames[9]; // start, 3 (Log), /, six letters, ⏎
  assert.match(searched, /search "refund"\s.*1 event/);
  assert.match(searched, /T1 blocked · which refund service\?/);
  assert.doesNotMatch(searched, /Unrelated|Docs/);
  const cleared = frames[10];
  assert.match(cleared, /search —/, 'esc clears the search');
  const picker = frames[11];
  assert.match(picker, /┌─+┐/, 'p opens the plan picker as a popup');
  assert.match(picker, /log of plan\s+2 plans/);
  assert.match(picker, /all plans[\s\S]*(Other plan[\s\S]*Test plan|Test plan[\s\S]*Other plan)/, 'every plan is listed without typing');
  assert.doesNotMatch(frames[16], /Test plan/, 'typing narrows the picker');
  const onePlan = frames[17];
  assert.match(onePlan, /plan Other plan \(p\)/, 'the picked plan filters the log');
  assert.match(onePlan, /Unrelated/);
  assert.doesNotMatch(onePlan, /Docs|refund/, 'only that plan’s events');
});

test('herdr board: the picker claims ctrl+h/j/k/l from pane-navigation plugins only while open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-nav-'));
  const saved = { ...process.env };
  Object.assign(process.env, { XDG_CACHE_HOME: dir, HERDR_PANE_ID: 'w1:p7' });
  try {
    const { claimNavKeys } = await import('../adapters/herdr/lib/herdr.mjs');
    const marker = path.join(dir, 'herdr', 'nvim-panes', 'w1:p7'); // herdr-nvim-nav's "this pane is Neovim" file
    claimNavKeys(true);
    assert.equal(fs.readFileSync(marker, 'utf8'), String(process.pid));
    claimNavKeys(false);
    assert.equal(fs.existsSync(marker), false);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '1'); // a real Neovim's marker is never removed
    claimNavKeys(false);
    assert.equal(fs.readFileSync(marker, 'utf8'), '1');
  } finally {
    restoreEnv(saved);
  }
});

test('herdr board: Tasks groups by agent with v (the former Agents tab)', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'API', '--assign', 'api']); // T1
  run(['add', 'Payments', '--assign', 'pay']); // T2: a package
  run(['add', 'Stripe', '--parent', 'T2']); // T3
  run(['add', 'Docs']); // T4
  run(['start', 'T1'], { ATF_ACTOR: 'api', ATF_ROLE: '' });
  run(['done', 'T1', '-m', 'ok'], { ATF_ACTOR: 'api', ATF_ROLE: '' });
  const [, , tree, byAgent] = JSON.parse(
    execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '110', '30', JSON.stringify(['1', 'l', 'v'])], {
      cwd: dir,
      env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
    }).toString(),
  );
  assert.match(tree, /0 Overview\s+1 Tasks\s+2 Plan\s+3 Log/, 'no Agents tab');
  assert.match(tree, /▾T2 ◐? ?\S* ?Payments/);
  assert.match(byAgent, /api\s.*1\/1/, 'agent heading with tasks done / total');
  assert.match(byAgent, /api[^\n]*\n[^\n]*T1 ● API/);
  assert.match(byAgent, /pay[^\n]*\n[^\n]*▣T2 [^\n]*Payments[^\n]*\n[^\n]*T3 ○ Stripe/, 'the package, then its tasks under it');
  assert.doesNotMatch(byAgent, /▣ pay/, 'the heading names the agent once');
  assert.match(byAgent, /unassigned\s+1 open · 1 ready\n[^\n]*T4 [^\n]*Docs/);
});

test('herdr sweep: never nudges a same-named agent of another project', async () => {
  const { dir, run } = sandbox(); // the plan's coordinator is "lead"
  run(['add', 'api', '--assign', 'be']); // T1
  run(['start', 'T1'], { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' });
  run(['block', 'T1', '-m', 'which db?'], { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' }); // the coordinator has work
  const root = path.join(dir, '.atf');
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-state-'));
  const calls = path.join(state, 'calls.log');
  const fake = path.join(state, 'herdr');
  // herdr knows an idle agent named "lead", but it works in another project's directory
  const list = (cwd) => JSON.stringify({ result: { agents: [{ name: 'lead', pane_id: 'w9:p1', agent_status: 'idle', cwd }] } });
  const script = (cwd) => `#!/bin/sh\necho "$@" >> '${calls}'\ncase "$1 $2" in\n  "agent list") echo '${list(cwd)}';;\n  *) echo '{"result":{}}';;\nesac\n`;
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_BIN_PATH: fake, HERDR_PLUGIN_STATE_DIR: state, ATF_REGISTRY: path.join(dir, 'registry.json') });
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const { lifecycleSweep } = await import('../adapters/herdr/lib/launch.mjs');
    fs.writeFileSync(fake, script('/somewhere/else'), { mode: 0o755 });
    lifecycleSweep(root);
    assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /agent prompt/, 'the other project’s "lead" is left alone');
    // the same agent working in this project is the coordinator and is nudged, by pane
    fs.writeFileSync(fake, script(dir), { mode: 0o755 });
    lifecycleSweep(root);
    assert.match(fs.readFileSync(calls, 'utf8'), /agent prompt w9:p1 \[ATF\][^\n]*T1 blocked/);
  } finally {
    restoreEnv(saved);
  }
});

test('v2: questions are scoped and escalated; the human talks to the coordinator', () => {
  const { run, runFail } = sandbox(); // coordinator "lead"
  const pay = { ATF_ACTOR: 'pay', ATF_ROLE: 'subagent' };
  const human = { ATF_ACTOR: 'human' };
  run(['add', 'Stripe adapter', '--assign', 'pay']); // T1
  run(['start', 'T1'], pay);
  run(['note', 'T1', 'done: client; left: refunds', '--kind', 'checkpoint'], pay);
  // a subagent's question goes to the coordinator; it cannot address the human itself
  assert.match(runFail(['block', 'T1', '--for', 'human', '-m', 'which?'], pay).error, /only the coordinator asks the human/);
  run(['block', 'T1', '-m', 'refunds via the adapter or a separate service?'], pay);
  let t = run(['show', 'T1']);
  assert.equal(t.blocked_for, 'coordinator');
  assert.deepEqual(run(['wait', '--timeout', '1500']).attention, [{ task: 'T1', reason: 'blocked' }]);
  // the coordinator escalates the same task to the human: still blocked, now for the human
  run(['block', 'T1', '--for', 'human', '-m', 'Refunds: adapter or separate service? I would use the adapter.']);
  t = run(['show', 'T1']);
  assert.equal(t.status, 'blocked');
  assert.equal(t.blocked_for, 'human');
  const inbox = run(['inbox']);
  assert.deepEqual(inbox.filter((i) => i.task === 'T1').map((i) => [i.kind, i.for]), [['question', 'human']]);
  runFail(['wait', '--timeout', '700']); // waiting for the human is not the coordinator's to act on
  // a note by an agent does not answer a question for the human; the human's does
  run(['note', 'T1', 'any news?'], pay);
  assert.equal(run(['show', 'T1']).answered, false);
  run(['note', 'T1', 'use the adapter'], human);
  t = run(['show', 'T1']);
  assert.equal(t.answered, true);
  assert.deepEqual(t.human_input.map((n) => n.message), ['use the adapter']);
  // the answer wakes the coordinator, not the subagent
  const r = run(['wait', '--timeout', '1500']);
  assert.ok(r.events.some((e) => e.type === 'task.note' && e.actor.id === 'human'));
  assert.deepEqual(r.attention, [{ task: 'T1', reason: 'human' }]);
  assert.match(run(['wait', '--timeout', '1500'], pay).note, /subagents do not wait/);
  // the coordinator acts (here: a decision note): the human's input counts as handled
  run(['note', 'T1', 'decision: use the adapter for refunds', '--kind', 'decision']);
  assert.deepEqual(run(['show', 'T1']).human_input, []);
  assert.deepEqual(run(['wait', '--timeout', '1500']).attention, [{ task: 'T1', reason: 'answered' }], 'now start a new instance');
});

test('v2: plan questions, checkpoint, documents and the coordinator session', () => {
  const { run, runFail } = sandbox();
  const human = { ATF_ACTOR: 'human' };
  run(['plan', 'update', '--doc', 'design.md', '--doc', 'plan.md']);
  run(['plan', 'checkpoint', 'T1 dispatched; waiting for the API; next: the UI']);
  run(['plan', 'ask', 'Ship behind a feature flag?']);
  run(['plan', 'session', '/s/coord.jsonl', '--kind', 'pi']);
  let p = run(['plan', 'show']);
  assert.deepEqual(p.docs, ['design.md', 'plan.md']);
  assert.equal(p.checkpoint.message, 'T1 dispatched; waiting for the API; next: the UI');
  assert.deepEqual(p.questions.map((q) => q.message), ['Ship behind a feature flag?']);
  assert.deepEqual([p.session.ref, p.session.actor], ['/s/coord.jsonl', 'lead']);
  assert.deepEqual(run(['inbox']).map((i) => [i.kind, i.for]), [['coordinator-question', 'human']]);
  runFail(['wait', '--timeout', '600']); // set the cursor
  run(['plan', 'note', 'yes, behind a flag'], human);
  p = run(['plan', 'show']);
  assert.deepEqual(p.questions, [], 'answered by the human');
  const r = run(['wait', '--timeout', '1500']);
  assert.deepEqual(r.attention, [{ task: null, reason: 'human' }]);
  assert.ok(r.events.some((e) => e.type === 'plan.note' && e.actor.id === 'human'));
  run(['plan', 'note', 'ok: flag ATF_NEW_CHECKOUT', '--kind', 'decision']);
  assert.deepEqual(run(['plan', 'show']).human_input, []);
  run(['plan', 'update', '--doc', '-']);
  assert.deepEqual(run(['plan', 'show']).docs, []);
  // the human's `atf changes` is input for the coordinator, not a send-back
  run(['add', 'x', '--assign', 'w']); // T1
  run(['start', 'T1'], { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' });
  run(['review', 'T1', '-m', 'done'], { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' });
  assert.equal(run(['changes', 'T1', '-m', 'also PATCH'], human).for, 'coordinator');
  const t = run(['show', 'T1']);
  assert.equal(t.status, 'review');
  assert.deepEqual(t.human_input.map((n) => n.message), ['change request: also PATCH']);
});

test('plan reply: the coordinator\'s answer is under "needs you" until read; wait reminds it', async () => {
  const { dir, run, runFail } = sandbox();
  const human = { ATF_ACTOR: 'human' };
  runFail(['plan', 'reply', 'x'], { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' });
  runFail(['wait', '--timeout', '600']); // set the cursor
  run(['plan', 'note', 'is the export nightly?'], human);
  let r = run(['wait', '--timeout', '600']);
  assert.match(r.reminder, /plan reply/, 'the human spoke, no answer yet');
  run(['plan', 'reply', 'first']);
  run(['plan', 'reply', 'Yes: it runs at 02:00']);
  assert.deepEqual(run(['inbox']).filter((i) => i.kind === 'plan-reply').map((i) => [i.message, i.for]), [['Yes: it runs at 02:00', 'human']], 'only the latest');
  r = runFail(['wait', '--timeout', '600']);
  assert.equal(r.reminder, undefined, 'answered');
  // seen: off the list, wakes nobody, answers nothing
  run(['plan', 'ask', 'Ship behind a flag?']);
  const { humanAction } = await import('../src/actions.mjs');
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  assert.equal(humanAction(root, planId, 'plan-seen').ok, true);
  const kinds = run(['inbox']).map((i) => i.kind);
  assert.deepEqual(kinds, ['coordinator-question'], 'the reply is gone, the question stays');
  assert.deepEqual(run(['plan', 'show']).human_input, []);
  runFail(['wait', '--timeout', '600']);
  // anything the human writes clears it too
  run(['plan', 'reply', 'again']);
  run(['plan', 'note', 'thanks'], human);
  assert.ok(!run(['inbox']).some((i) => i.kind === 'plan-reply'));
});

test('a paused plan is set aside: nothing needs anyone; resuming wakes the coordinator', async () => {
  const { dir, run, runFail } = sandbox();
  run(['plan', 'ask', 'Flag?']);
  const { humanAction } = await import('../src/actions.mjs');
  const { attentionOf } = await import('../src/attention.mjs');
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  assert.equal(humanAction(root, planId, 'pause-plan', { message: 'waits for the vendor' }).ok, true);
  assert.equal(humanAction(root, planId, 'pause-plan').ok, false, 'already paused');
  assert.deepEqual(run(['inbox']), []);
  const st = run(['plan', 'show']);
  assert.equal(st.status, 'paused');
  const lv = { known: true, local: () => true, agent: () => null };
  assert.deepEqual(attentionOf(lv, { root, id: planId, st, key: 'k' }).mine, []);
  const r = runFail(['wait', '--timeout', '600']);
  assert.equal(r.timeout, true, 'a paused plan does not wake its coordinator');
  assert.equal(humanAction(root, planId, 'resume-plan').ok, true);
  const w = run(['wait', '--timeout', '1500']);
  assert.ok(w.events.some((e) => e.type === 'plan.status' && e.data.status === 'active'), 'resumed: woken');
  assert.deepEqual(run(['inbox']).map((i) => i.kind), ['coordinator-question']);
});

test('herdr board (v2): an escalated question is for the human; the answer goes to the coordinator', () => {
  const { dir, env, run } = sandbox();
  const pay = { ATF_ACTOR: 'pay', ATF_ROLE: 'subagent' };
  run(['add', 'Stripe adapter', '--assign', 'pay']); // T1
  run(['start', 'T1'], pay);
  run(['block', 'T1', '-m', 'adapter or separate service?'], pay);
  run(['block', 'T1', '--for', 'human', '-m', 'Refunds: adapter or a separate service? I would use the adapter.']);
  const frames = JSON.parse(
    execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '120', '40', JSON.stringify(['r', ...'use the adapter', '\r'])], {
      cwd: dir,
      env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
    }).toString(),
  );
  const first = frames[0];
  assert.match(first, /⊘ question\s+T1 Stripe adapter[^\n]*for you/);
  assert.match(first, /question for you[\s\S]*I would use the adapter[\s\S]*originally asked by pay:[\s\S]*adapter or separate service\?/);
  assert.match(frames[1], /answer on T1, for the coordinator:/);
  assert.match(frames.at(-1), /answer on T1 sent to the coordinator/);
  const t = run(['show', 'T1']);
  assert.deepEqual(t.human_input.map((n) => [n.actor, n.message]), [['human', 'use the adapter']]);
  assert.deepEqual(run(['wait', '--timeout', '1500']).attention, [{ task: 'T1', reason: 'human' }]);
});

test('herdr board: a plan note goes to the plan in scope; N writes one from every view', () => {
  const { dir, env, run } = sandbox();
  const a = run(['plan', 'new', 'Alpha']).plan;
  const b = run(['plan', 'new', 'Beta']).plan;
  const board = (keys) =>
    JSON.parse(
      execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '120', '40', JSON.stringify(keys)], {
        cwd: dir,
        env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
      }).toString(),
    );
  const notes = (id) => run(['plan', 'show', '--plan', id]).notes.filter((n) => n.actor === 'human').map((n) => n.message);
  // the Plan tab of all plans selects "Beta" (the newest); then "Alpha" alone, on its Plan tab:
  // r there was sent to the plan selected before (rows of the wider scope)
  const f = board(['2', 'p', ...'Alpha', '\r', 'r', ...'for alpha', '\r']);
  assert.match(f.at(-2), /note on plan "Alpha", for its coordinator:/);
  assert.deepEqual([notes(a), notes(b)], [['for alpha'], []]);
  // N in the Log view, at all-projects scope with two plans: you pick the plan
  const g = board(['3', 'N', ...'Beta', '\r', ...'from the log', '\r']);
  assert.match(g[2], /note on plan/); // the picker
  assert.deepEqual(notes(b), ['from the log']);
});

test('wait with a waking harness: does not block, arms it; --new wakes once per new item', () => {
  const { dir, run, runFail, env } = sandbox();
  const arm = path.join(dir, 'arm.json');
  const wake = { ATF_WAKE: arm };
  // nothing needs the coordinator: it is told to end its turn, the harness is armed
  let r = run(['wait', '--timeout', '600000'], wake);
  assert.equal(r.armed, true);
  const a = JSON.parse(fs.readFileSync(arm, 'utf8'));
  assert.equal(a.actor, 'lead');
  assert.ok(a.plan && a.root);
  // something needs it: reported at once (and armed again)
  run(['add', 'a']); // T1 dispatch
  fs.rmSync(arm);
  r = run(['wait'], wake);
  assert.deepEqual(r.attention, [{ task: 'T1', reason: 'dispatch' }]);
  assert.ok(fs.existsSync(arm));
  // the harness waits with --new: T1 was reported and left open -> no wake loop
  const t = runFail(['wait', '--new', '--timeout', '1200']);
  assert.equal(t.timeout, true);
  // a new item wakes it, with everything that needs it
  run(['add', 'b']); // T2
  r = run(['wait', '--new', '--timeout', '3000']);
  assert.deepEqual(r.attention.map((x) => x.task), ['T1', 'T2']);
  // the waiter registration is gone when the wait ends
  const cursors = fs.readdirSync(path.join(dir, '.atf', 'plans', a.plan, 'cursors'));
  assert.ok(!cursors.some((f) => f.endsWith('.waiter')), cursors.join(','));  // the agent itself running --new under the waking harness: a plain wait (reports, arms),
  // never a block that keeps its turn going
  fs.rmSync(arm);
  const t0 = Date.now();
  r = run(['wait', '--new', '--timeout', '600000'], wake);
  assert.ok(Date.now() - t0 < 5000, 'returned at once');
  assert.ok(r.armed || r.attention?.length, JSON.stringify(r));
  assert.ok(fs.existsSync(arm), 'the harness armed');
  // all tasks finished: said once, then nothing needs it (the plan may stay open): each
  // report under the harness ends by telling it to end its turn, never to wait itself
  run(['cancel', 'T1', '-m', 'not needed']);
  run(['cancel', 'T2', '-m', 'not needed']);
  const say = (extra) => execFileSync('node', [ATF, 'wait', ...extra], { cwd: dir, env: { ...env, ...wake, NO_COLOR: '1' } }).toString();
  const first = say([]);
  assert.match(first, /all tasks are finished/);
  assert.match(first, /end your turn/i);
  const again = say([]);
  assert.doesNotMatch(again, /all tasks are finished/, 'not repeated');
  assert.match(again, /End your turn/);
});

test('§13: relayed human decisions, --recommend, brief, inbox --for', () => {
  const { dir, run, runFail } = sandbox();
  const w1 = { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' };
  run(['add', 'Order storage', '--accept', 'schema documented']); // T1
  run(['assign', 'T1', 'w1']);
  run(['start', 'T1'], w1);
  run(['block', 'T1', '-m', 'SQLite or Postgres?'], w1);
  // the coordinator escalates with its view
  run(['block', 'T1', '--for', 'human', '-m', 'Approve SQLite for orders?', '--recommend', 'yes: local demo, no server needed']);
  let b = run(['brief', 'T1']);
  assert.equal(b.kind, 'question');
  assert.equal(b.for, 'human');
  assert.equal(b.question.message, 'Approve SQLite for orders?');
  assert.equal(b.question.recommend, 'yes: local demo, no server needed');
  assert.deepEqual([b.question.original.actor, b.question.original.message], ['w1', 'SQLite or Postgres?']);
  assert.deepEqual(b.task.acceptance, ['schema documented']);
  assert.deepEqual(run(['inbox', '--for', 'human']).map((i) => i.task), ['T1']);
  assert.deepEqual(run(['inbox', '--for', 'coordinator']), []);
  // only the coordinator relays
  assert.match(runFail(['note', 'T1', '--relay', 'yes'], w1).error, /only the coordinator relays/);
  // the human answered in the coordinator's chat: recorded as the human's decision
  const r = run(['note', 'T1', '--relay', 'yes, go with SQLite']);
  assert.equal(r.answered, true);
  const t1 = run(['show', 'T1']);
  assert.equal(t1.answered, true);
  const n = t1.notes.at(-1);
  assert.deepEqual([n.actor, n.kind, n.relayed.from, n.relayed.quote, n.relayed.via], ['lead', 'decision', 'human', 'yes, go with SQLite', 'chat']);
  assert.deepEqual(run(['inbox', '--for', 'human']), [], 'answered: no longer waits for the human');
  assert.equal(t1.human_input.length, 0, 'relayed input does not wake the coordinator');

  // a review that waits for the human: the coordinator may approve it only as relayed
  run(['add', 'Cart API']); // T2
  run(['assign', 'T2', 'w1']);
  run(['start', 'T2'], w1);
  fs.writeFileSync(path.join(dir, 'cart.py'), 'a\nb\nc\n');
  run(['artifact', 'T2', 'cart.py'], w1);
  run(['review', 'T2', '--by', 'human', '-m', 'PATCH sets quantity; 18 tests'], w1);
  b = run(['brief', 'T2']);
  assert.equal(b.kind, 'your-review');
  assert.equal(b.review.submitted.message, 'PATCH sets quantity; 18 tests');
  assert.deepEqual(b.files.map((f) => [f.path, f.added]), [['cart.py', 3]]);
  assert.match(runFail(['done', 'T2', '-m', 'ok']).error, /reviewed by human/);
  run(['done', 'T2', '--relay', 'looks good, approve']);
  const t2 = run(['show', 'T2']);
  assert.equal(t2.status, 'done');
  const h = t2.history.at(-1);
  assert.deepEqual([h.to, h.actor, h.relayed.quote], ['done', 'lead', 'looks good, approve']);
  assert.match(runFail(['start', 'T1', '--relay', 'x']).error, /--relay applies to done/);

  // a relayed change request: the human's words plus the coordinator's instructions
  run(['add', 'Docs']); // T3
  run(['assign', 'T3', 'w1']);
  run(['start', 'T3'], w1);
  run(['review', 'T3', '-m', 'written'], w1);
  run(['changes', 'T3', '--relay', 'too long, cut it down', '-m', '1. keep it under one page']);
  const t3 = run(['show', 'T3']);
  assert.equal(t3.changes_requested, true);
  assert.equal(t3.history.at(-1).relayed.quote, 'too long, cut it down');
  assert.equal(t3.feedback.at(-1).message, '1. keep it under one page');

  // a plan question answered in the chat
  run(['plan', 'ask', 'Local demo or production?']);
  assert.equal(run(['brief', 'plan']).questions.length, 1);
  run(['plan', 'note', '--relay', 'local demo for now']);
  assert.equal(run(['brief', 'plan']).questions.length, 0);
  assert.deepEqual(run(['inbox', '--for', 'human']).filter((i) => i.kind === 'coordinator-question'), []);

  // a task that asks nothing (opened from a frontend's task list): where it stands
  run(['add', 'Search']); // T4
  run(['assign', 'T4', 'w1']);
  run(['start', 'T4'], w1);
  run(['progress', 'T4', 'index built', '--pct', '40'], w1);
  b = run(['brief', 'T4']);
  assert.equal(b.kind, 'task');
  assert.deepEqual(b.latest, { message: 'index built', percent: 40 });
  assert.equal(run(['brief', 'T1']).latest, undefined, 'a request shows the request, not the progress');
  // a finished plan: its brief says so
  assert.equal(run(['brief', 'plan']).finished, false);
  run(['done', 'T4', '-m', 'search works'], w1);
  run(['cancel', 'T1', '-m', 'dropped']);
  run(['cancel', 'T3', '-m', 'dropped']);
  assert.equal(run(['brief', 'plan']).finished, true);
});

test('§13.7: atf dispatch for subagents in the coordinator\'s harness (--as)', () => {
  const { run, runFail } = sandbox();
  run(['add', 'Cart API', '--accept', 'tests pass', '--review']);
  run(['add', 'Docs', '--dep', 'T1']);
  assert.match(runFail(['dispatch', 'T2']).error, /not ready/);
  assert.match(runFail(['dispatch', 'T1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' }).error, /only the coordinator/);
  // where ATF starts agents itself, spawn (an agent the coordinator does not wait for)
  assert.match(runFail(['dispatch', 'T1', '--name', 'Backend'], { ATF_BACKEND: 'sessions' }).error, /atf spawn T1 --name Backend is available here \(sessions\)/);
  assert.equal(run(['show', 'T1']).assignee, null, 'nothing assigned');
  const d = run(['dispatch', 'T1', '--name', 'Backend']);
  assert.equal(d.name, 'backend');
  assert.equal(run(['show', 'T1']).assignee, 'backend');
  assert.match(d.prompt, /`atf start T1 --as backend`/);
  assert.match(d.prompt, /`atf review T1 -m "[^`]*" --as backend`/);
  assert.match(d.prompt, /add `--as backend` to every atf command/);
  // the coordinator's identity does not start or submit a delegated task (a subagent that forgot --as)
  assert.match(runFail(['start', 'T1']).error, /if you are backend, add `--as backend`/);
  assert.match(runFail(['note', 'T1', 'half done', '--kind', 'checkpoint']).error, /--as backend/);
  // --as in the coordinator's shell: $ATF_ROLE (the coordinator's) does not apply
  assert.equal(run(['whoami', '--as', 'backend']).role, 'agent');
  run(['start', 'T1', '--as', 'backend']);
  run(['review', 'T1', '-m', 'done, check the tests', '--as', 'backend']);
  const t = run(['show', 'T1']);
  assert.equal(t.status, 'review');
  assert.equal(t.owner, 'backend');
  // dispatching again keeps the assignment; a package names its next leaf
  run(['add', 'Pkg']);
  run(['add', 'Leaf', '--parent', 'T3']);
  const p = run(['dispatch', 'T3', '--name', 'docs']);
  assert.match(p.prompt, /work package T3/);
  assert.match(p.prompt, /next task is T4/);
});

test('--as in another actor\'s shell does not take over its herdr pane', () => {
  const { run, dir, env } = sandbox();
  run(['add', 'A']);
  run(['dispatch', 'T1', '--name', 'w1'], { HERDR_PANE_ID: 'w1:p9' });
  run(['start', 'T1', '--as', 'w1'], { HERDR_PANE_ID: 'w1:p9' });
  const raw = execFileSync('node', [ATF, 'log', '-n', '5', '--json'], { cwd: dir, env }).toString();
  const log = raw.trim().split('\n').map((l) => JSON.parse(l));
  const byW1 = log.filter((e) => e.actor.id === 'w1');
  assert.ok(byW1.length && byW1.every((e) => !e.actor.ctx?.herdr_pane));
  assert.equal(log.find((e) => e.type === 'task.assigned' && e.actor.id === 'lead').actor.ctx.herdr_pane, 'w1:p9');
});

test('§14 live: classify commands, output files, summarizers', async () => {
  const L = await import('../src/live.mjs');
  assert.equal(L.classify('mvn -B test'), 'maven');
  assert.equal(L.classify('cd api && ./mvnw verify'), 'maven');
  assert.equal(L.classify('glab ci status --live'), 'pipeline');
  assert.equal(L.classify('gh run watch 42'), 'pipeline');
  assert.equal(L.classify('until curl -sf localhost:8080/health; do sleep 2; done'), 'wait');
  assert.equal(L.classify('for i in $(seq 1 30); do\n  r=$(curl -fsS "localhost:8765/api/v4/projects/demo/pipelines/$id")\n  sleep 10\ndone'), 'pipeline');
  assert.equal(L.classify('for i in 1 2 3; do\n  test -f done.txt && break\n  sleep 5\ndone'), 'wait');
  assert.equal(L.classify('npm test'), 'tests');
  // deployments: what was deployed and how it ended
  assert.equal(L.classify('helm upgrade --install refund ./charts/refund -n payments --wait'), 'deploy');
  assert.equal(L.classify('kubectl rollout status deployment/ledger -n payments'), 'deploy');
  assert.equal(L.classify('ssh ops sh -c "argocd app sync refund-svc"'), 'deploy');
  assert.equal(L.classify('mvn deploy'), 'maven');
  assert.equal(L.classify('kubectl get pods'), null);
  assert.equal(L.summarizeText('deploy', 'Release "refund" has been upgraded. Happy Helming!\nSTATUS: deployed\n', { cmd: 'helm upgrade --install refund charts/refund -n payments', exit: 0 }).line, 'deployed refund (payments)');
  const rollout = L.summarizeText('deploy', 'error: deployment "ledger" exceeded its progress deadline\n', { cmd: 'kubectl rollout status deploy/ledger', exit: 1 });
  assert.equal(rollout.state, 'failed');
  assert.equal(rollout.line, 'ledger failed: deployment "ledger" exceeded its progress deadline');
  const loop = L.summarizeText('deploy', 'Release "gateway" has been upgraded.\nRelease "refund" has been upgraded.\nRelease "ledger" does not exist. Installing it now.\nRelease "fx" has been upgraded.\n', { cmd: 'for s in gateway refund ledger fx; do helm upgrade --install $s charts/$s; done', exit: 0 });
  assert.equal(loop.line, 'deployed gateway, refund, ledger +1');
  // each target is its own result; a retry of the same one replaces it
  assert.notEqual(L.supersedeKey({ kind: 'deploy', cmd: 'helm upgrade gateway charts/gateway -n s' }), L.supersedeKey({ kind: 'deploy', cmd: 'helm upgrade refund charts/refund -n s' }));
  assert.equal(L.supersedeKey({ kind: 'deploy', cmd: 'kubectl rollout status deploy/ledger -n s' }), L.supersedeKey({ kind: 'deploy', cmd: 'helm upgrade --install ledger charts/ledger -n s' }));
  assert.deepEqual(loop.counts.deployed, ['gateway', 'refund', 'ledger', 'fx']);
  assert.equal(L.summarizeText('deploy', 'Release "gateway" has been upgraded.\n', { cmd: 'helm upgrade gw charts/gw' }).state, 'running');
  assert.equal(L.classify('echo "mvn test"'), null);
  assert.equal(L.classify('ls -la'), null);
  assert.equal(L.cwdOf('cd api && mvn test', '/w'), '/w/api');
  assert.deepEqual(L.outputFiles('nohup mvn test > /tmp/b.log 2>&1 &', '/w').map((f) => f.file), ['/tmp/b.log']);
  assert.deepEqual(L.outputFiles('mvn test | tee build.log', '/w').map((f) => f.file), ['/w/build.log']);
  assert.deepEqual(L.outputFiles('mvn test > out.txt', '/w'), []); // foreground: captured anyway
  assert.deepEqual(L.outputFiles('x > /dev/null &', '/w'), []);
  assert.deepEqual(L.outputFiles('./run-app.sh > app.log 2>&1 &\npid=$!\nprintf "%s" "$pid" > /tmp/app.pid', '/w').map((f) => f.file), ['/w/app.log']);

  const mvn = '[INFO] Building core 1.0 [2/5]\n[INFO] Tests run: 10, Failures: 1, Errors: 0, Skipped: 2, Time elapsed: 0.5 s - in com.x.FooTest\n[ERROR] com.x.FooTest.testBar:42 expected\n[INFO] Tests run: 10, Failures: 1, Errors: 0, Skipped: 2\n';
  const running = L.summarizeText('maven', mvn);
  assert.equal(running.state, 'running');
  assert.equal(running.counts.tests, 10); // the Results: total is not counted twice
  assert.match(running.line, /2\/5 core · 10 tests · 1 ✗/);
  const failed = L.summarizeText('maven', mvn + '[INFO] BUILD FAILURE\n');
  assert.equal(failed.state, 'failed');
  assert.match(failed.line, /^BUILD FAILURE in core/);
  assert.equal(L.summarizeText('tests', 'Tests:       2 failed, 410 passed, 412 total\n').counts.failed, 2);
  assert.equal(L.summarizeText('tests', '# tests 45\n# pass 45\n# fail 0\n').state, 'ok');
  const pipe = L.summarizeText('pipeline', 'https://gitlab.example.com/g/p/-/pipelines/98765\n(running) build\n');
  assert.equal(pipe.state, 'waiting');
  assert.equal(pipe.counts.url, 'https://gitlab.example.com/g/p/-/pipelines/98765');
  assert.equal(L.summarizeText('pipeline', 'Pipeline state: success').state, 'ok');

  // surefire reports beat the log
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-live-'));
  fs.mkdirSync(path.join(dir, 'core', 'target', 'surefire-reports'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'core', 'target', 'surefire-reports', 'TEST-com.x.FooTest.xml'), '<testsuite name="com.x.FooTest" tests="12" failures="1" errors="0" skipped="0"><testcase name="testBar" classname="com.x.FooTest"><failure/></testcase></testsuite>');
  const rep = L.surefire(dir);
  assert.equal(rep.run, 12);
  assert.deepEqual(rep.failing, ['FooTest#testBar']);
  assert.deepEqual(L.summarizeText('maven', '[INFO] Building core 1.0 [1/1]\n[ERROR] com.x.FooTest.testBar  Time elapsed: 0.04 s  <<< FAILURE!\n', { cwd: dir }).details, ['✗ FooTest#testBar']);
});

// the pi extension is TypeScript: node runs it directly from 23.6 (type stripping)
const nodeStripsTypes = +process.versions.node.split('.')[0] > 23 || (+process.versions.node.split('.')[0] === 23 && +process.versions.node.split('.')[1] >= 6);
test('§14 live: artifact --live, the pi hook records runs, show/brief summarize them', { skip: !nodeStripsTypes && 'needs node >= 23.6 to load the .ts extension' }, async () => {
  const { run, dir, env } = sandbox();
  run(['add', 'Build']);
  run(['dispatch', 'T1', '--name', 'w1']);
  run(['start', 'T1', '--as', 'w1']);
  fs.writeFileSync(path.join(dir, 'server.log'), 'started\nERROR boom\n');
  run(['artifact', 'T1', 'server.log', '--live', '--as', 'w1']);
  let t = run(['show', 'T1']);
  run(['artifact', 'T1', 'https://ci.example.com/g/p/-/pipelines/7', '--live', '--as', 'w1']); // a URL: not a live file
  assert.equal(run(['show', 'T1']).artifacts.find((a) => a.ref.startsWith('https:')).kind, 'url');
  run(['artifact', 'T1', 'server.log', '--live', '--as', 'w1']); // again: no second entry
  t = run(['show', 'T1']);
  assert.equal(t.artifacts.filter((a) => a.live).length, 1);
  const live = t.artifacts.find((a) => a.live);
  assert.equal(live.kind, 'log');
  assert.equal(live.ref, fs.realpathSync(path.join(dir, 'server.log')));

  // the pi extension, driven like pi does: start, streamed output, end
  const root = path.join(dir, '.atf');
  const plan = fs.readdirSync(path.join(root, 'plans'))[0];
  const saved = { ...process.env };
  Object.assign(process.env, { ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: 'w1', ATF_ROLE: 'subagent', ATF_REGISTRY: env.ATF_REGISTRY });
  delete globalThis.__atfLiveLoaded;
  try {
    const h = {};
    (await import('../adapters/pi/atf-live.ts')).default({ on: (e, f) => (h[e] = f) });
    const L = await import('../src/live.mjs');
    await h.tool_execution_start({ toolName: 'bash', toolCallId: 'c1', args: { command: 'mvn -B test' } }, { cwd: dir });
    await h.tool_execution_update({ toolCallId: 'c1', partialResult: { content: [{ type: 'text', text: '[INFO] Building core 1.0 [1/2]\n' }] } });
    const now = L.activeRuns(root, plan);
    assert.equal(now.length, 1);
    assert.equal(now[0].task, 'T1');
    assert.equal(L.summarize(now[0]).line, '1/2 core');
    await h.tool_execution_start({ toolName: 'bash', toolCallId: 'c2', args: { command: 'ls' } }, { cwd: dir });
    await h.tool_execution_end({ toolCallId: 'c2', durationMs: 10, isError: false, result: { content: [{ type: 'text', text: 'x' }] } });
    await h.tool_execution_end({ toolCallId: 'c1', durationMs: 4000, isError: true, result: { content: [{ type: 'text', text: '[INFO] BUILD FAILURE\n\nCommand exited with code 1' }] } });
    assert.equal(L.activeRuns(root, plan).length, 0);
    await h.session_shutdown({});
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  t = run(['show', 'T1']);
  const runs = t.artifacts.filter((a) => a.cmd && !a.live);
  assert.equal(runs.length, 1); // the quick `ls` is not recorded
  assert.equal(runs[0].kind, 'maven');
  assert.equal(runs[0].exit, 1);
  assert.match(runs[0].description, /BUILD FAILURE/);
  const text = execFileSync('node', [ATF, 'brief', 'T1'], { cwd: dir, env }).toString();
  assert.match(text, /live:/);
  assert.match(text, /maven BUILD FAILURE .*exit 1/);
  assert.match(text, /log 1 error/);
});

test('§14 live: maven test progress against the previous run (baseline)', async () => {
  const L = await import('../src/live.mjs');
  const log = [
    '[INFO] Reactor Build Order:',
    '[INFO]   demo-core [jar]',
    '[INFO]   demo-api [jar]',
    '[INFO] ',
    '[INFO] --------------------------< com.demo:core >---------------------------',
    '[INFO] Building core 1.0-SNAPSHOT [1/2]',
    '[INFO] Running com.demo.core.MoneyTest',
    '[INFO] Tests run: 14, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 4.1 s - in com.demo.core.MoneyTest',
    '[INFO] Running com.demo.core.RoundingTest',
  ].join('\n');
  const baseline = { classes: { 'com.demo.core.MoneyTest': { module: 'core', tests: 14 }, 'com.demo.core.RoundingTest': { module: 'core', tests: 22 }, 'com.demo.api.PriceTest': { module: 'api', tests: 7 } } };
  const bfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atf-base-')), 'b.json');
  fs.writeFileSync(bfile, JSON.stringify(baseline));
  const s = L.summarizeText('maven', log, { extra: { baseline: bfile }, file: 'x' }); // as the hook's onStart recorded it
  assert.equal(s.line, '1/2 core · 14/~43 tests');
  assert.equal(s.counts.percent, 33);
  const p = s.progress;
  assert.equal(p.running.cls, 'com.demo.core.RoundingTest');
  assert.deepEqual(p.dirs.map((d) => [d.module, d.state, d.classesDone, d.classesTotal, d.testsDone, d.testsTotal]), [
    ['core', 'building', 1, 2, 14, 36],
    ['api', 'pending', 0, 1, 0, 7],
  ]);
  // no previous run: what is done, without a total
  assert.equal(L.summarizeText('maven', log).line, '1/2 core · 14 tests');
  // the Results section names the failure and its message
  const failed = L.summarizeText('maven', log + '\n[ERROR] Failures: \n[ERROR]   RoundingTest.halfUp:12 expected: <3> but was: <2>\n[INFO] BUILD FAILURE\n');
  assert.deepEqual(failed.progress.failures, [{ test: 'RoundingTest#halfUp', id: 'RoundingTest.halfUp', message: 'expected: <3> but was: <2>' }]);
  // the view renders modules and the running class
  const text = L.mavenView(s, { width: 100, active: true }).map((l) => l.map(([x]) => x).join('')).join('\n');
  assert.match(text, /14\/~43 tests/);
  assert.match(text, /▸ running RoundingTest/);
});

test('§14 live: a newer run of the same kind and directory replaces the older one', async () => {
  const L = await import('../src/live.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-sup-'));
  const f = (name, text) => (fs.writeFileSync(path.join(dir, name), text), path.join(dir, name));
  const failed = { kind: 'maven', ref: f('a.log', '[INFO] BUILD FAILURE\n'), cmd: 'mvn verify', cwd: '/w', exit: 1, ts: '2026-01-01T00:00:01Z' };
  const fixed = { kind: 'maven', ref: f('b.log', '[INFO] BUILD SUCCESS\n'), cmd: 'atf progress T1 "x" && mvn verify', cwd: '/w', exit: 0, ts: '2026-01-01T00:00:02Z' };
  const other = { kind: 'maven', ref: f('c.log', '[INFO] BUILD FAILURE\n'), cmd: 'mvn verify', cwd: '/w/other', exit: 1, ts: '2026-01-01T00:00:03Z' };
  let live = L.taskLive({ id: 'T1', artifacts: [failed, fixed] });
  assert.deepEqual(live.recorded.map((a) => a.ref), [fixed.ref]);
  assert.deepEqual(live.earlier.map((a) => a.ref), [failed.ref]);
  assert.equal(L.liveBadge(live), null); // the failure was fixed: no ✗ on the row
  assert.match(L.earlierText(live), /1 earlier run \(1 failed\)/);
  // another directory is another build: its failure stays current
  live = L.taskLive({ id: 'T1', artifacts: [failed, fixed, other] });
  assert.deepEqual(live.recorded.map((a) => a.ref), [other.ref, fixed.ref]);
  assert.equal(L.liveBadge(live).glyph, '✗');
  // generic logs replace each other only for the same command
  const l1 = { kind: 'log', ref: f('d.log', 'x'), cmd: './a.sh', cwd: '/w', exit: 0 };
  const l2 = { kind: 'log', ref: f('e.log', 'y'), cmd: './b.sh', cwd: '/w', exit: 0 };
  assert.equal(L.taskLive({ id: 'T1', artifacts: [l1, l2] }).recorded.length, 2);
});

test('§14 live plugins: load, replace a built-in, broken plugins, live-try', () => {
  const { dir, env } = sandbox();
  const plug = path.join(dir, 'plugins');
  fs.mkdirSync(plug);
  fs.writeFileSync(path.join(plug, 'deploy.mjs'), `export default {
    kind: 'deploy', waiting: true, priority: 5,
    match: (cmd, { unquoted }) => /\\.\\/deploy\\.sh\\b/.test(unquoted),
    summarize: (text) => ({ state: /DONE/.test(text) ? 'ok' : 'waiting', line: 'deploy ' + (text.match(/step (\\d+)/g) || []).length + ' steps', counts: {}, details: [] }),
    view: (s) => [[['  ' + s.line, 'cyan']]],
    open: () => ({ url: 'https://deploy.example.com' }),
  };`);
  fs.writeFileSync(path.join(plug, 'tests.mjs'), `export default { kind: 'tests', summarize: () => ({ state: 'ok', line: 'mine', counts: {}, details: [] }) };`);
  fs.writeFileSync(path.join(plug, 'broken.mjs'), `export default { kind: 'Bad Name', summarize: 1 };`);
  const e = { ...env, ATF_LIVE_PLUGINS: plug, XDG_CONFIG_HOME: path.join(dir, 'cfg') };
  const k = JSON.parse(execFileSync('node', [ATF, 'live-kinds', '--json'], { cwd: dir, env: e }).toString());
  const by = Object.fromEntries(k.kinds.map((x) => [x.kind, x]));
  assert.ok(by.deploy && by.deploy.waiting && by.deploy.has.includes('view'));
  assert.equal(by.tests.source, path.join(plug, 'tests.mjs'));
  assert.equal(by.tests.replaces, 'built-in');
  assert.equal(k.errors.length, 1);
  assert.match(k.errors[0].error, /kind must match/);
  fs.writeFileSync(path.join(dir, 'out.txt'), 'step 1\nstep 2\nDONE\n');
  const t = JSON.parse(execFileSync('node', [ATF, 'live-try', 'deploy', 'out.txt', '--cmd', './deploy.sh prod', '--json'], { cwd: dir, env: e }).toString());
  assert.equal(t.match, 'deploy');
  assert.equal(t.summary.state, 'ok');
  assert.equal(t.summary.line, 'deploy 2 steps');
  assert.equal(t.open.url, 'https://deploy.example.com');
  // a plugin file given directly, without installing it
  const t2 = JSON.parse(execFileSync('node', [ATF, 'live-try', path.join(plug, 'deploy.mjs'), 'out.txt', '--json'], { cwd: dir, env: { ...env, XDG_CONFIG_HOME: path.join(dir, 'cfg') } }).toString());
  assert.equal(t2.kind, 'deploy');
});

test('board: no line wider than the pane (wide characters would wrap and make it flicker)', async () => {
  const { fit, strWidth } = await import('../adapters/herdr/lib/tui.mjs');
  const visible = (s) => strWidth(s.replace(/\x1b\[[0-9;]*m/g, ''));
  assert.equal(strWidth('⏳ 日本 ok'), 10);
  assert.equal(strWidth('é'), 1); // combining accent
  for (const segs of [[['x'.repeat(39) + '⏳', '']], [['⏳'.repeat(30), 'red']], [['ab', ''], ['日本語テキスト', 'cyan'], ['🚀 done', '']]]) assert.ok(visible(fit(segs, 40)) <= 40, JSON.stringify(segs));
  assert.equal(visible(fit([['x'.repeat(39) + '⏳', '']], 40)), 39); // the wide char does not fit: the column stays empty
});

test('board text field: cursor moves, edits, wrapped rows, undo, paste', async () => {
  const { textField, keyField, fieldText, fieldRows } = await import('../adapters/herdr/lib/textfield.mjs');
  const f = textField();
  const type = (s) => [...s].forEach((ch) => keyField(f, ch));
  type('hello world');
  keyField(f, '\x1b\r'); // alt+⏎: a new line
  type('second');
  assert.equal(fieldText(f), 'hello world\nsecond');
  keyField(f, '\x1b[A'); // up: same column on the line above
  assert.equal(f.pos, 6);
  type('!');
  assert.equal(fieldText(f), 'hello !world\nsecond');
  keyField(f, '\x1bb'); // alt+b: a word back
  assert.equal(f.pos, 0);
  keyField(f, '\x05'); // ctrl+e: end of the line
  assert.equal(f.pos, 12);
  keyField(f, '\x1b[D');
  keyField(f, '\x7f'); // backspace in the middle
  assert.equal(fieldText(f), 'hello !word\nsecond');
  keyField(f, '\x1b[3~'); // delete forward
  assert.equal(fieldText(f), 'hello !wor\nsecond');
  keyField(f, '\x17'); // ctrl+w: the word before
  assert.equal(fieldText(f), 'hello !\nsecond');
  keyField(f, '\x1a'); // ctrl+z undoes it
  assert.equal(fieldText(f), 'hello !wor\nsecond');
  keyField(f, '\x1b[B'); // down to the second line
  keyField(f, '\x01'); // ctrl+a: its start
  keyField(f, '\x0b'); // ctrl+k: kill to its end, ctrl+y yanks it back
  assert.equal(fieldText(f), 'hello !wor\n');
  keyField(f, '\x19');
  assert.equal(fieldText(f), 'hello !wor\nsecond');
  // a paste keeps its line breaks; ⏎ outside a paste submits, esc cancels
  for (const ch of 'a\rb') keyField(f, ch, { pasting: true });
  assert.equal(fieldText(f), 'hello !wor\nseconda\nb');
  assert.equal(keyField(f, '\r'), 'submit');
  assert.equal(keyField(f, '\x1b'), 'cancel');
  // wrapped rows: the cursor's row stays visible, up/down follow the wrapped rows
  const g = textField('abcdefghij'.repeat(3));
  const { rows, above } = fieldRows(g, 11, 2); // 10 characters a row (one column for the cursor)
  assert.equal(rows.length, 2);
  assert.ok(above);
  assert.deepEqual(rows[1].at(-1), [' ', 'inverse']); // the cursor at the end
  keyField(g, '\x1b[A');
  assert.equal(g.pos, 19); // the row above ends one short: its end is the next row's start
  // single-line fields turn pasted line breaks into spaces and ignore alt+⏎
  const s = textField('x', { multiline: false });
  keyField(s, '\x1b\r');
  keyField(s, '\r', { pasting: true });
  assert.equal(fieldText(s), 'x ');
});

test('board text field, vi mode: motions, operators, text objects, visual, undo, repeat', async () => {
  const { textField, keyField, fieldText, fieldMode, fieldRows } = await import('../adapters/herdr/lib/textfield.mjs');
  const vi = (start, keys) => {
    const f = textField(start, { vi: true });
    assert.equal(fieldMode(f), 'INSERT'); // starts in insert mode: typing works at once
    keyField(f, '\x1b');
    for (const k of keys.match(/<esc>|<cr>|<c-r>|[\s\S]/g)) keyField(f, { '<esc>': '\x1b', '<cr>': '\r', '<c-r>': '\x12' }[k] ?? k);
    return f;
  };
  const cases = [
    ['hello world foo', '0dw', 'world foo'],
    ['hello world foo', '0cwXY<esc>', 'XY world foo'],
    ['hello world foo', '02dw', 'foo'],
    ['hello world foo', '0wde', 'hello  foo'],
    ['a\nb\nc', 'ggdd', 'b\nc'],
    ['a\nb\nc', 'gg2dd', 'c'],
    ['a\nb\nc', 'ggdj', 'c'],
    ['a\nb\nc', 'ggyyp', 'a\na\nb\nc'],
    ['foo(bar, baz)', '0fbci(x<esc>', 'foo(x)'],
    ['say "hi there" ok', '0fhda"', 'say ok'],
    ['one two three', '0wdaw', 'one three'],
    ['one two three', '0wved', 'one  three'],
    ['a\nb\nc', 'ggVjd', 'c'],
    ['abc', '0x.', 'c'],
    ['abc', '0xu<c-r>', 'bc'],
    ['abc', '0ixy<esc>u', 'abc'], // an insert is one undo step
    ['abc def', '0cwX<esc>w.', 'X X'],
    ['a b', 'onew<esc>', 'a b\nnew'],
    ['a\nb', 'ggJ', 'a b'],
    ['abc def', '0dtf', 'f'],
    ['hello world', '0viwU', 'HELLO world'],
    ['abc', '0rZl~', 'ZBc'],
  ];
  for (const [start, keys, want] of cases) assert.equal(fieldText(vi(start, keys)), want, `${JSON.stringify(start)} ${keys}`);
  // ⏎ in insert mode is a new line; it sends from normal and visual mode (a one-line field: always)
  const ins = textField('a', { vi: true });
  assert.equal(keyField(ins, '\r'), null);
  assert.equal(fieldText(ins), 'a\n');
  assert.equal(keyField(textField('a', { vi: true, multiline: false }), '\r'), 'submit');
  assert.equal(keyField(vi('x', '0'), '\r'), 'submit');
  // esc: insert → normal → cancel
  const f = textField('x', { vi: true });
  assert.equal(keyField(f, '\x1b'), null);
  assert.equal(fieldMode(f), 'NORMAL');
  keyField(f, 'd');
  assert.equal(fieldMode(f), 'NORMAL d'); // a pending operator shows
  assert.equal(keyField(f, '\x1b'), null); // esc drops it first
  assert.equal(keyField(f, '\x1b'), 'cancel');
  assert.equal(keyField(vi('x', 'v'), '\r'), 'submit');
  // visual mode highlights the selection
  const g = vi('hello world', '0vl');
  assert.deepEqual(fieldRows(g, 40, 1).rows[0].slice(0, 2), [['h', 'selected'], ['e', 'inverse']]);
});

/**
 * Puts the environment back as it was (`saved`: a copy, `{ ...process.env }`), in place:
 * never `process.env = saved`. That would make process.env a plain object, and what tests
 * change in it afterwards (PATH: a fake program first) would no longer reach the process's
 * real environment, where a child process's program is looked up (macOS).
 */
function restoreEnv(saved) {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}
/** Run `fn` with ATF env vars set for the in-process adapters, restoring the env after. */
async function withEnv(vars, fn) {
  const saved = { ...process.env };
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    restoreEnv(saved);
  }
}

test('§14 live: Copilot adapter (background subagent, command moved to the background)', async () => {
  const { run, dir, env } = sandbox();
  run(['add', 'Build']);
  run(['dispatch', 'T1', '--name', 'backend']);
  run(['start', 'T1', '--as', 'backend']);
  const root = path.join(dir, '.atf');
  const plan = fs.readdirSync(path.join(root, 'plans'))[0];
  const L = await import('../src/live.mjs');
  await withEnv({ ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_REGISTRY: env.ATF_REGISTRY }, async () => {
    const { attachLive } = await import('../adapters/copilot/live.mjs');
    const h = {};
    const session = { on: (t, f) => (h[t] = f) };
    const obs = attachLive(session);
    await obs.ready;
    const tick = () => new Promise((r) => setTimeout(r, 30));
    h['subagent.started']({ agentId: 'a1', data: { agentDisplayName: 'backend' } });
    h['tool.execution_start']({ agentId: 'a1', data: { toolCallId: 'c1', toolName: 'bash', arguments: { command: 'mvn -B test', mode: 'sync' } } });
    h['tool.execution_start']({ data: { toolCallId: 'c0', toolName: 'bash', arguments: { command: 'mvn -B test' } } }); // the coordinator's own: no task
    h['tool.execution_start']({ agentId: 'zz', data: { toolCallId: 'c9', toolName: 'bash', arguments: { command: 'mvn -B test' } } }); // unknown subagent
    await tick();
    h['tool.shell_output']({ agentId: 'a1', data: { toolCallId: 'c1', text: '[INFO] Building core 1.0 [1/2]\n' } });
    let now = L.activeRuns(root, plan);
    assert.equal(now.length, 1);
    assert.deepEqual([now[0].actor, now[0].task, now[0].kind], ['backend', 'T1', 'maven']);
    // moved to the background: still running
    h['tool.execution_complete']({ agentId: 'a1', data: { toolCallId: 'c1', success: true, result: { content: '<command with shellId: 7 moved to background>', structuredContent: { shellId: '7' } } } });
    assert.equal(L.activeRuns(root, plan).length, 1);
    // the agent reads it; the result says it completed
    h['tool.execution_start']({ agentId: 'a1', data: { toolCallId: 'r1', toolName: 'read_bash', arguments: { shellId: '7' } } });
    h['tool.execution_complete']({ agentId: 'a1', data: { toolCallId: 'r1', success: true, result: { content: '[INFO] BUILD FAILURE\n<shellId: 7 completed with exit code 1>' } } });
    assert.equal(L.activeRuns(root, plan).length, 0);
    // a command Copilot refuses ends before its start is registered: not left running
    h['tool.execution_start']({ agentId: 'a1', data: { toolCallId: 'x1', toolName: 'bash', arguments: { command: 'sleep 20; kill "$pid"' } } });
    h['tool.execution_complete']({ agentId: 'a1', data: { toolCallId: 'x1', success: false, error: { message: 'Command not executed.' } } });
    await new Promise((r) => setTimeout(r, 4500)); // past the delay after which ordinary commands show
    assert.equal(L.activeRuns(root, plan).length, 0);
    // a command waiting for the human's approval: shown as waiting for them, at once
    h['tool.execution_start']({ agentId: 'a1', data: { toolCallId: 'p1', toolName: 'bash', arguments: { command: './run-app.sh > app.log 2>&1 &' } } });
    h['permission.requested']({ data: { requestId: 'q1', permissionRequest: { kind: 'shell', toolCallId: 'p1' } } });
    await tick();
    now = L.activeRuns(root, plan);
    assert.deepEqual([now.length, now[0]?.approval, now[0]?.waiting], [1, true, true]);
    const badge = L.liveBadge(L.taskLive({ id: 'T1', artifacts: [] }, now));
    assert.deepEqual([badge.glyph, badge.text], ['⧖', 'waiting for your approval']);
    h['permission.completed']({ data: { requestId: 'q1', toolCallId: 'p1', result: { kind: 'approved' } } });
    await tick();
    assert.equal(L.activeRuns(root, plan)[0]?.approval, undefined);
    h['tool.execution_complete']({ agentId: 'a1', data: { toolCallId: 'p1', success: true, shellExecution: { exitCode: 0 }, result: { content: '' } } });
    await tick();
    h['session.shutdown']({});
  });
  const t = run(['show', 'T1']);
  const runs = t.artifacts.filter((a) => a.cmd && !a.live);
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].kind, runs[0].exit, runs[0].actor], ['maven', 1, 'backend']);
  assert.match(fs.readFileSync(runs[0].ref, 'utf8'), /Building core[\s\S]*BUILD FAILURE/);
});

test('opencode coordinator: the plugin wakes it (idle: atf wait --new in the background, the report as a prompt)', async () => {
  const { run, dir, env } = sandbox();
  const root = path.join(dir, '.atf');
  const plan = fs.readdirSync(path.join(root, 'plans'))[0];
  const prompts = [];
  const client = { session: { promptAsync: async (o) => (prompts.push(o), {}) } };
  const until = async (f, ms = 8000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (f()) return true;
    return false;
  };
  await withEnv({ ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_WAKE: path.join(dir, 'wake.json'), ATF_REGISTRY: env.ATF_REGISTRY, ATF_SESSIOND_SOCKET: env.ATF_SESSIOND_SOCKET }, async () => {
    const { AtfLivePlugin } = await import('../adapters/opencode/atf.mjs');
    const hooks = await AtfLivePlugin({ directory: dir, client });
    // its turn, then idle: the plugin waits in the background
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses1', status: { type: 'busy' } } } });
    await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'ses1' } } });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(prompts.length, 0, 'nothing needs it yet');
    // something needs the coordinator: it is prompted, in its own session, with the report
    run(['add', 'Build it']);
    assert.ok(await until(() => prompts.length === 1), 'woken');
    assert.equal(prompts[0].path.id, 'ses1');
    assert.match(prompts[0].body.parts[0].text, /T1/);
    // a subagent's session never counts as the coordinator's
    await hooks.event({ event: { type: 'session.created', properties: { info: { id: 'kid', parentID: 'ses1' } } } });
    await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'kid' } } });
    // its turn (handles it), idle again: T1 was reported already, no wake loop
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses1', status: { type: 'busy' } } } });
    await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'ses1' } } });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(prompts.length, 1, 'not again for the same item');
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses1', status: { type: 'busy' } } } }); // (the background wait ends)
  });
});

test('§14 live: opencode plugin (bash parts, exit code, child sessions)', async () => {
  const { run, dir, env } = sandbox();
  run(['add', 'Tests']);
  run(['dispatch', 'T1', '--name', 'oc1']);
  run(['start', 'T1', '--as', 'oc1']);
  const root = path.join(dir, '.atf');
  const plan = fs.readdirSync(path.join(root, 'plans'))[0];
  const L = await import('../src/live.mjs');
  await withEnv({ ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: 'oc1', ATF_ROLE: 'subagent', ATF_REGISTRY: env.ATF_REGISTRY }, async () => {
    const { AtfLivePlugin } = await import('../adapters/opencode/atf.mjs');
    const hooks = await AtfLivePlugin({ directory: dir });
    const part = (status, extra = {}) => ({ type: 'message.part.updated', properties: { part: { type: 'tool', tool: 'bash', callID: 'k1', sessionID: 's-root', state: { status, input: { command: 'npm test' }, time: { start: 1000, end: 4000 }, ...extra } } } });
    await hooks.event({ event: part('pending') });
    await hooks.event({ event: part('running', { metadata: { output: '# tests 3\n' } }) });
    const now = L.activeRuns(root, plan);
    assert.deepEqual([now.length, now[0]?.kind, now[0]?.actor], [1, 'tests', 'oc1']);
    // opencode asks the human first: waiting for them until the reply
    await hooks.event({ event: { type: 'permission.asked', properties: { id: 'per1', sessionID: 's-root', permission: 'bash', patterns: ['npm test'], metadata: {}, always: [], tool: { messageID: 'm1', callID: 'k1' } } } });
    assert.deepEqual(L.activeRuns(root, plan).map((r) => [r.approval, r.waiting]), [[true, true]]);
    await hooks.event({ event: { type: 'permission.replied', properties: { sessionID: 's-root', requestID: 'per1', reply: 'once' } } });
    assert.deepEqual(L.activeRuns(root, plan).map((r) => [r.approval, r.waiting]), [[undefined, false]]);
    await hooks.event({ event: part('completed', { output: '# tests 3\n# fail 1\n', metadata: { output: '# tests 3\n# fail 1\n', exit: 1 } }) });
    assert.equal(L.activeRuns(root, plan).length, 0);
    // a child session (subagent) that never says who it is: ignored
    await hooks.event({ event: { type: 'session.created', properties: { info: { id: 's-child', parentID: 's-root' } } } });
    await hooks.event({ event: { type: 'message.part.updated', properties: { part: { type: 'tool', tool: 'bash', callID: 'k2', sessionID: 's-child', state: { status: 'running', input: { command: 'npm test' } } } } } });
    assert.equal(L.activeRuns(root, plan).length, 0);
  });
  const runs = run(['show', 'T1']).artifacts.filter((a) => a.cmd);
  // duration: the observer's clock (opencode's state.time does not span the command)
  assert.deepEqual(runs.map((a) => [a.kind, a.exit, typeof a.duration_ms]), [['tests', 1, 'number']]);
});

test('opencode 2: its events for the plugin: live view, background commands, permissions, questions, subagents', async () => {
  const { translator, default: plugin } = await import('../adapters/opencode/index.mjs');
  assert.deepEqual([plugin.id, typeof plugin.setup, typeof plugin.server], ['atf.opencode', 'function', 'function'], 'opencode 2 and 1 from one export');
  const { run, dir, env } = sandbox();
  run(['add', 'Tests']);
  run(['dispatch', 'T1', '--name', 'oc2']);
  run(['start', 'T1', '--as', 'oc2']);
  const root = path.join(dir, '.atf');
  const plan = fs.readdirSync(path.join(root, 'plans'))[0];
  const L = await import('../src/live.mjs');
  const status = () => L.readAgentStatus(root, plan, 'oc2')?.status ?? null;
  const out = path.join(dir, 'sh_1.out');
  await withEnv({ ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: 'oc2', ATF_ROLE: 'subagent', ATF_REGISTRY: env.ATF_REGISTRY, ATF_OPENCODE_AGENT: 'careful' }, async () => {
    // the plugin as opencode 2 sets it up: a stream of events, the server's methods
    const queue = [];
    let wakeUp = () => {};
    const calls = [];
    const hooks = {};
    const context = () => ({
      event: {
        async *subscribe({ signal }) {
          for (;;) {
            while (queue.length) yield queue.shift();
            if (signal.aborted) return;
            await new Promise((r) => ((wakeUp = r), signal.addEventListener('abort', r)));
          }
        },
      },
      session: { prompt: async (x) => calls.push(['prompt', x]), hook: async (n, f) => (hooks[n] = f), switchAgent: async (x) => calls.push(['agent', x]), switchModel: async (x) => calls.push(['model', x]) },
      agent: { get: async () => ({ model: { providerID: 'p', id: 'm' } }) },
      permission: { reply: async (x) => calls.push(['reply', x]) },
    });
    const send = async (type, data) => (queue.push({ type, data }), wakeUp(), await new Promise((r) => setTimeout(r, 60)));
    const argv = process.argv;
    process.argv = ['bun', 'opencode', 'serve', '--service'];
    assert.equal(await plugin.setup(context()), undefined, 'the server all opencodes share: nothing');
    process.argv = argv;
    const dispose = await plugin.setup(context());
    const dispose2 = await plugin.setup(context()); // another folder: the events are not read twice
    // the agent definition: before the first prompt, with its model, once
    await hooks.prompt({ sessionID: 'ses_1' });
    await hooks.prompt({ sessionID: 'ses_1' });
    assert.deepEqual(calls.splice(0), [['agent', { sessionID: 'ses_1', agent: 'careful' }], ['model', { sessionID: 'ses_1', model: { providerID: 'p', id: 'm' } }]]);

    await send('session.execution.started', { sessionID: 'ses_1' });
    assert.equal(status(), 'working');
    await send('session.tool.input.started', { sessionID: 'ses_1', id: 'c1', name: 'shell' });
    await send('session.tool.called', { sessionID: 'ses_1', id: 'c1', input: { command: 'npm test' } });
    assert.deepEqual(L.activeRuns(root, plan).map((r) => [r.kind, r.actor]), [['tests', 'oc2']]);
    // it asks first: through ATF too; answered there, opencode gets the reply with the reason
    await send('permission.asked', { id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['npm test'], save: ['npm *', 'npm *'], source: { type: 'tool', messageID: 'm', id: 'c1' } });
    assert.equal(status(), 'blocked');
    const [req] = Object.values((await import('../src/store.mjs')).loadPlan(root, plan).permissions);
    assert.deepEqual([req.text, req.session], ['$ npm test', 'npm *']);
    const { answerPermission } = await import('../src/permissions.mjs');
    answerPermission(root, plan, req.id, 'allow', { by: { id: 'human', role: 'human' } });
    for (let i = 0; i < 50 && !calls.length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(calls.splice(0), [['reply', { sessionID: 'ses_1', requestID: 'per_1', decision: 'once' }]]);
    await send('permission.replied', { sessionID: 'ses_1', requestID: 'per_1', reply: 'once' });
    assert.equal(status(), 'working');
    // it runs, and goes on in the background: the turn ends, the agent still works
    fs.writeFileSync(out, '# tests 3\n# fail 1\n');
    await send('shell.created', { info: { id: 'sh_1', file: out, metadata: { sessionID: 'ses_1', callID: 'c1' } } });
    await send('session.tool.success', { sessionID: 'ses_1', id: 'c1' });
    await send('session.execution.succeeded', { sessionID: 'ses_1' });
    assert.equal(status(), 'working');
    assert.equal(L.activeRuns(root, plan).length, 1);
    await dispose(); // set up anew (a file of it changed): the other one reads on
    await send('shell.exited', { id: 'sh_1', exit: 1, status: 'exited' });
    assert.equal(L.activeRuns(root, plan).length, 0);
    // opencode tells the agent; a question to the human in its terminal
    await send('session.execution.started', { sessionID: 'ses_1' });
    await send('form.created', { form: { id: 'frm_1', sessionID: 'ses_1' } });
    assert.equal(status(), 'blocked');
    await send('form.replied', { id: 'frm_1', sessionID: 'ses_1' });
    await send('session.execution.succeeded', { sessionID: 'ses_1' });
    assert.equal(status(), 'idle', 'nothing runs: it stopped');
    await dispose2();
  });
  assert.deepEqual(run(['show', 'T1']).artifacts.filter((a) => a.cmd).map((a) => [a.kind, a.exit]), [['tests', 1]]);

  // a refused command ends; a coordinator idles whatever runs (that is when it is woken); subagents' turns are not its own
  const seen = [];
  const t = translator((type, p) => seen.push(p.status ? `${p.sessionID} ${p.status.type}` : p.part ? `${p.part.tool} ${p.part.state.status}` : type), { subagent: false });
  const feed = (type, data) => t({ type, data });
  feed('session.execution.started', { sessionID: 'a' });
  feed('session.tool.input.started', { sessionID: 'a', id: 'x', name: 'shell' });
  feed('session.tool.called', { sessionID: 'a', id: 'x', input: { command: 'rm x' } });
  feed('session.tool.failed', { sessionID: 'a', id: 'x' });
  feed('session.created', { sessionID: 'kid', parentID: 'a' });
  feed('session.execution.started', { sessionID: 'kid' });
  feed('session.execution.succeeded', { sessionID: 'a' });
  assert.deepEqual(seen, ['a busy', 'bash running', 'bash error', 'session.created', 'a idle']);
});

test('opencode: started as the installed version takes it (2: its own server, a session id, the model in its config; 1: its flags)', async () => {
  const { dir, run } = sandbox();
  run(['add', 'api']);
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { launchAgent } = await import('../src/launch.mjs');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const version = (v) => fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh\necho "${v}"\n`, { mode: 0o755 });
  const opened = [];
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-oc-'));
  const cfg = { opencode: { agent: { model: 'openai/m#low' } } };
  const backend = { name: 'fake', config: () => cfg, stateDir: () => state, socket: () => null, agents: () => new Map(), local: () => true, find: () => null, nameTaken: () => false, sessionRef: () => null, begin: () => true, prompt: () => true, close: () => {}, interrupt: () => {}, open: (o) => (opened.push(o), { handle: `h${opened.length}` }) };
  // started by an opencode coordinator: its own config env (with its model) is not the agent's; yours is
  const mine = JSON.stringify({ plugins: ['./x'], share: 'disabled' });
  await withEnv({ ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_AGENT_KIND: '', PATH: `${bin}:${process.env.PATH}`, OPENCODE_CONFIG_CONTENT: '{"model":"coordinator/s"}', ATF_OPENCODE_CONFIG: mine }, async () => {
    version('opencode v2.4.6');
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'be', kind: 'opencode', agent: 'careful' });
    let o = opened.at(-1);
    assert.deepEqual(o.args.slice(0, 2), ['--standalone', '--session']);
    assert.match(o.args[2], /^ses_[0-9a-f]{32}$/);
    assert.equal(o.args.length, 3, 'no flags for the model and the agent');
    const c = JSON.parse(o.env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual([c.model, c.share, c.plugins.length, c.plugins[0], c.experimental.location_idle_timeout], ['openai/m#low', 'disabled', 2, './x', false]);
    assert.ok(fs.existsSync(path.join(c.plugins[1], 'index.mjs')), 'a directory opencode 2 loads');
    assert.deepEqual([o.env.ATF_OPENCODE_AGENT, o.env.ATF_OPENCODE_CONFIG], ['careful', mine]);
    assert.equal(Object.values(run(['show', 'T1']).sessions)[0].ref, o.args[2], 'recorded: can be resumed');
    version('1.19.6');
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'be1', kind: 'opencode', agent: 'careful' });
    o = opened.at(-1);
    assert.deepEqual(o.args, ['--model', 'openai/m#low', '--agent', 'careful']);
    assert.match(JSON.parse(o.env.OPENCODE_CONFIG_CONTENT).plugin[0], /^file:.*\/atf\.mjs$/);
  });
});

test('§14 live: background files get their command\'s kind (plugins too), shell -c scripts, glab ci get', async () => {
  const L = await import('../src/live.mjs');
  // a plugin kind for ansible (as a work plugin would add)
  L.registerLiveKind({ kind: 'ansible', match: (c, { unquoted }) => /\bansible-playbook\b/.test(unquoted), summarize: (t) => ({ state: 'running', line: `ansible ${t.split('\n').length}` }) }, 'test');
  // scripts handed to a shell
  assert.equal(L.classify("docker exec app bash -c './mvnw -B verify'"), 'maven');
  assert.equal(L.classify('ssh ci sh -lc "cd api && npm test"'), 'tests');
  assert.equal(L.classify("bash -c 'echo hi'"), null);
  assert.equal(L.classify("echo 'bash -c ./mvnw verify'"), null);

  const { run, dir, env } = sandbox();
  run(['add', 'Deploy']);
  run(['dispatch', 'T1', '--name', 'w1']);
  run(['start', 'T1', '--as', 'w1']);
  const root = path.join(dir, '.atf');
  const plan = fs.readdirSync(path.join(root, 'plans'))[0];
  // reports of a previous Maven run: the baseline a background run gets its total from
  fs.mkdirSync(path.join(dir, 'target', 'surefire-reports'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'target', 'surefire-reports', 'TEST-a.FooTest.xml'), '<testsuite name="a.FooTest" tests="7" failures="0" errors="0" skipped="0" time="1"></testsuite>');
  await withEnv({ ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: 'w1', ATF_ROLE: 'subagent', ATF_REGISTRY: env.ATF_REGISTRY }, async () => {
    const { createObserver } = await import('../src/live-observer.mjs');
    const obs = createObserver();
    await obs.start({ id: 'b1', cmd: 'docker exec ops ansible-playbook site.yml > deploy.log 2>&1 &', cwd: dir });
    await obs.start({ id: 'b2', cmd: 'nohup ./mvnw -B verify > build.log 2>&1 &', cwd: dir });
    obs.shutdown();
  });
  const live = run(['show', 'T1']).artifacts.filter((a) => a.live);
  const by = Object.fromEntries(live.map((a) => [path.basename(a.ref), a]));
  assert.equal(by['deploy.log']?.kind, 'ansible');
  assert.equal(by['build.log']?.kind, 'maven');
  assert.ok(by['build.log'].extra?.baseline, 'the maven onStart ran for the background run');
  assert.ok(by['build.log'].extra.baseline.startsWith(path.join(root, 'plans', plan, 'live')), 'its baseline is kept in the plan, not beside the agent\'s file');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'registry.json'), []);

  // `glab ci get`: the pipeline's status, not the last job's
  const out = '# Pipeline:\nid:\t4711\nstatus:\trunning\nref:\tmain\n\n# Jobs:\ncompile:\tsuccess\nunit:\tfailed\nstaging:\tcreated\n';
  const s = L.summarizeText('pipeline', out);
  assert.deepEqual([s.state, s.line, s.details], ['waiting', 'pipeline #4711 running · 2/3 jobs · 1 ✗', ['✗ unit']]);
  assert.equal(L.summarizeText('pipeline', out + out.replace('running', 'failed')).state, 'failed');

  // live-try: --active and --no-refresh are switches
  fs.writeFileSync(path.join(dir, 'out.txt'), '[INFO] Building core 1.0 [1/1]\n');
  const t = JSON.parse(execFileSync('node', [ATF, 'live-try', 'maven', '--active', '--no-refresh', 'out.txt', '--json'], { cwd: dir, env }).toString());
  assert.equal(t.kind ?? t.summary?.kind ?? 'maven', 'maven');
});

test('live plugin example: GitLab jobs in pipeline order', async () => {
  const g = (await import('../examples/live-plugins/gitlab.mjs')).default;
  // the jobs API lists newest first
  const jobs = [
    { id: 13, name: 'staging', stage: 'deploy', status: 'created' },
    { id: 12, name: 'unit', stage: 'test', status: 'running' },
    { id: 11, name: 'lint', stage: 'build', status: 'success' },
    { id: 10, name: 'compile', stage: 'build', status: 'success' },
  ];
  const s = g.summarize('', { cmd: 'glab ci status', fetched: { pipeline: { status: 'running' }, jobs } });
  assert.deepEqual(s.counts.stages, ['build', 'test', 'deploy']);
  assert.deepEqual(s.counts.jobs.map((j) => j.name), ['compile', 'lint', 'unit', 'staging']);
});

test('herdr spawn: why an agent did not start, from its pane', async () => {
  const { startFailure } = await import('../adapters/herdr/lib/herdr.mjs');
  assert.match(startFailure('copilot', '│ Confirm folder trust │\n│ Do you trust the files in this folder? │\n', '/p'), /copilot asks whether to trust \/p/);
  assert.match(startFailure('opencode', 'line 1\nError: no credits\n', '/p'), /its pane showed:\n {2}line 1\n {2}Error: no credits/);
  assert.equal(startFailure('pi', '', '/p'), '');
});

test('coordinator name: $ATF_ACTOR, else [coordinator] name in your settings, else hannibal', async () => {
  const { coordinatorName, DEFAULT_COORDINATOR } = await import('../src/launch.mjs');
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-coord-'));
  await withEnv({ XDG_CONFIG_HOME: xdg }, async () => {
    delete process.env.ATF_ACTOR; // (put back by withEnv)
    assert.equal(DEFAULT_COORDINATOR, 'hannibal');
    assert.equal(coordinatorName(), 'hannibal', 'not the login name');
    fs.mkdirSync(path.join(xdg, 'atf'));
    fs.writeFileSync(path.join(xdg, 'atf', 'config.toml'), '[coordinator]\nname = "smith"\n');
    assert.equal(coordinatorName(), 'smith');
    fs.writeFileSync(path.join(xdg, 'atf', 'config.toml'), '[coordinator]\nname = "Not A Name!"\n');
    assert.equal(coordinatorName(), 'hannibal', 'an invalid name: the default');
  });
  await withEnv({ XDG_CONFIG_HOME: xdg, ATF_ACTOR: 'lead' }, async () => assert.equal(coordinatorName(), 'lead', 'given by the one starting it'));
  const { checkChange } = await import('../src/settings.mjs');
  assert.equal(checkChange('user', { path: ['coordinator', 'name'], value: 'murdock' }), 'murdock');
  assert.throws(() => checkChange('user', { path: ['coordinator', 'name'], value: 'B.A.' }), /a name/);
  // the prefix key, one for the page: ctrl, alt or cmd with a key
  assert.equal(checkChange('user', { path: ['web', 'prefix'], value: ' Ctrl+S ' }), 'ctrl+s');
  assert.equal(checkChange('user', { path: ['web', 'prefix'], value: 'alt+space' }), 'alt+space');
  assert.equal(checkChange('user', { path: ['web', 'prefix'], value: 'ctrl+shift+f2' }), 'ctrl+shift+f2');
  for (const v of ['b', 'shift+b', 'ctrl+', 'hyper+b', 'ctrl+bb', '<b>']) assert.throws(() => checkChange('user', { path: ['web', 'prefix'], value: v }), /ctrl, alt or cmd/, v);
});

test('your task "updated": by agents, and in a shared plan by another person (each writes as human); your own changes are no news', async () => {
  const { personTasks } = await import('../src/core.mjs');
  const task = (extra) => ({ id: 'T1', title: 'Ask finance', children: [], owner: 'human', owner_person: 'lea@x', status: 'todo', created_at: '2026-01-01T00:00:00Z', history: [{ type: 'assigned', ts: '2026-01-01T00:00:00Z' }], notes: [], artifacts: [], ...extra });
  const changed = (t) => personTasks({ order: ['T1'], tasks: { T1: t } })[0].changed;
  const note = (actor, person, ts) => ({ actor, person, kind: 'info', ts, message: 'more' });
  assert.equal(changed(task({ notes: [note('human', 'lea@x', '2026-01-02T00:00:00Z')] })), null, 'her own note');
  assert.equal(changed(task({ notes: [note('human', 'greg@x', '2026-01-02T00:00:00Z')] })), '2026-01-02T00:00:00Z', "Greg's note: news for Lea");
  assert.equal(changed(task({ notes: [note('w1', null, '2026-01-03T00:00:00Z')] })), '2026-01-03T00:00:00Z', "an agent's");
  assert.equal(changed(task({ edited_by: { 'lea@x': '2026-01-04T00:00:00Z' } })), null, 'her own edit');
  assert.equal(changed(task({ edited_by: { 'lea@x': '2026-01-04T00:00:00Z', 'greg@x': '2026-01-05T00:00:00Z' } })), '2026-01-05T00:00:00Z', "Greg's edit");
});

test('team mode off (solo, the default): nothing shared, joined or synced, no connection; atf team on / off; a shared plan stays usable here', async () => {
  const a = sandbox();
  const solo = { ...a.env, ATF_TEAM: '' }; // as installed: [team] enabled not set
  const root = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const cli = (args, env = solo) => spawnSync('node', [ATF, ...args], { cwd: a.dir, env, encoding: 'utf8' });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  try {
    a.run(['add', 'Build it']);
    // off: sharing, joining, syncing refuse and say how to turn it on
    for (const args of [['plan', 'share', '--to', `dir:${remoteDir}`], ['plan', 'join', plan, '--from', `dir:${remoteDir}`], ['plan', 'sync'], ['sync']]) {
      const r = cli(args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.stderr + r.stdout, /team mode is off: plans are not shared, joined or synced \(atf team on/, args.join(' '));
    }
    assert.deepEqual(fs.readdirSync(remoteDir), [], 'nothing went out');
    // the help: one person's (the agents read it too)
    const help = cli(['help']).stdout;
    for (const x of ['atf plan share', 'atf take', 'atf give', 'atf conflict', 'atf team', '[--team]', '--for PERSON', 'your person', '--allow-secret', 'in a shared']) assert.ok(!help.includes(x), `solo help: no ${x}`);
    assert.match(help, /a question for the human \(Q4/);
    assert.match(help, /atf plan docs \[--path\][^\n]*\n.*\n.*documents \(--path: the folder only\)\n  atf plan show/);
    const teamHelp = cli(['help'], { ...solo, ATF_TEAM: '1' }).stdout;
    for (const x of ['atf plan share', 'atf take', '[--team]']) assert.ok(teamHelp.includes(x), `team help: ${x}`);
    const check = JSON.parse(cli(['team', 'check', '--json']).stdout);
    assert.match(check.steps[0].what, /team mode is off/);
    // atf team on / off: [team] enabled in your config
    assert.equal(JSON.parse(cli(['team', 'on', '--json']).stdout).enabled, true);
    assert.match(fs.readFileSync(path.join(a.env.XDG_CONFIG_HOME, 'atf', 'config.toml'), 'utf8'), /\[team\]\nenabled = true/);
    assert.equal(cli(['plan', 'share', '--to', `dir:${remoteDir}`]).status, 0, 'on: shared');
    assert.equal(JSON.parse(cli(['team', 'off', '--json']).stdout).enabled, false);
    // a shared plan with team mode off: worked on here, said not to sync
    assert.equal(cli(['add', 'Test it']).status, 0);
    assert.match(cli(['plan', 'show']).stdout, /shared · not synced: team mode is off \(atf team on\)/);
    const pushed = () => fs.readFileSync(path.join(remoteDir, plan, 'events.jsonl'), 'utf8').includes('Test it');
    assert.equal(pushed(), false);
    // no remote is opened at all (atf-web's list of shared plans, a document's versions)
    const { openRemote } = await import('../src/sync.mjs');
    await withEnv({ ATF_TEAM: '0' }, () => assert.rejects(() => openRemote({ kind: 'dir', path: remoteDir }), /team mode is off/));
    // the sync process takes no plan while it is off (and so connects nowhere); on again: it does
    const { startSync } = await import('../src/syncd.mjs');
    await withEnv({ ATF_TEAM: '', XDG_CONFIG_HOME: a.env.XDG_CONFIG_HOME }, async () => {
      const s = startSync({ lock: false, roots: () => [root] });
      await s.ready;
      assert.equal(s.entries.size, 0, 'no shared plan synced');
      await s.stop();
    });
    cli(['team', 'on']);
    await withEnv({ ATF_TEAM: '', XDG_CONFIG_HOME: a.env.XDG_CONFIG_HOME }, async () => {
      const s = startSync({ lock: false, roots: () => [root] });
      await s.ready;
      assert.equal(s.entries.size, 1);
      await s.syncNow(root, plan);
      await s.stop();
    });
    assert.equal(pushed(), true, 'what was written meanwhile went out once it was on');
  } finally {
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
  // the settings: the switch first
  const { SETTINGS, checkChange } = await import('../src/settings.mjs');
  assert.deepEqual(SETTINGS.find((s) => s.path.join('.') === 'team.enabled')?.default, false);
  assert.equal(checkChange('user', { path: ['team', 'enabled'], value: true }), true);
});

test('settings: the team (shared plans): its Postgres, the login command, the secret scan, the team\'s own patterns; atf team check says it all', async () => {
  const { checkChange, SETTINGS } = await import('../src/settings.mjs');
  const team = SETTINGS.filter((s) => s.path[0] === 'team').map((s) => s.path[1]);
  assert.deepEqual(team, ['enabled', 'host', 'port', 'database', 'user', 'token_command', 'ssl', 'secret_scan', 'secret_patterns', '$check']);
  assert.equal(checkChange('user', { path: ['team', 'token_command'], value: 'az account get-access-token' }), 'az account get-access-token');
  assert.equal(checkChange('user', { path: ['team', 'secret_scan'], value: 'patterns' }), 'patterns');
  assert.throws(() => checkChange('user', { path: ['team', 'secret_scan'], value: 'none' }), /one of gitleaks, patterns/);
  assert.deepEqual(checkChange('user', { path: ['team', 'secret_patterns'], value: [' corp\\.internal ', 'XYZ-[0-9a-f]{32}', 'corp\\.internal'] }), ['corp\\.internal', 'XYZ-[0-9a-f]{32}']);
  assert.throws(() => checkChange('user', { path: ['team', 'secret_patterns'], value: ['ok', 'broken('] }), /not a regular expression: broken\(/);
  assert.throws(() => checkChange('user', { path: ['team', '$check'], value: 'x' }), /not a setting/);
  // nothing set up yet: atf team check says what is missing, and still how secrets are checked
  const a = sandbox();
  const r = JSON.parse(execFileSync('node', [ATF, 'team', 'check', '--json'], { cwd: a.dir, env: { ...a.env, ATF_GITLEAKS: path.join(a.dir, 'no-gitleaks'), ATF_SECRET_SCAN: '' } }).toString());
  assert.equal(r.ok, false);
  assert.match(r.steps[0].what, /team mode is on/);
  assert.match(r.steps[1].what, /no host/);
  assert.match(r.steps.at(-1).what, /gitleaks is not installed: documents and recorded writes stay on this devpod/);
});

test('atf-web: what it starts gets no herdr variables (atf-web may run in a herdr pane)', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p7', HERDR_SOCKET_PATH: '/tmp/x.sock' });
  try {
    const { childEnv } = await import('../adapters/web/server.mjs');
    const env = childEnv({ ATF_DIR: '/p/.atf' });
    assert.ok(!Object.keys(env).some((k) => k.startsWith('HERDR_')), 'no HERDR_* passed on');
    assert.equal(env.ATF_DIR, '/p/.atf');
    assert.equal(env.PATH, process.env.PATH, 'the rest as it is');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('herdr: a plan\'s coordinator is only an agent known to work in its project (names repeat across projects)', async () => {
  const { dir, env } = sandbox(); // a plan whose coordinator is "lead" (the sandbox's actor), not running
  const root = path.join(dir, '.atf');
  const { loadPlan, listPlanIds } = await import('../src/store.mjs');
  const st = { ...loadPlan(root, listPlanIds(root)[0]), root };
  assert.equal(st.coordinator, 'lead');
  const saved = { ...process.env };
  process.env.HERDR_ENV = '1';
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const { coordinatorOf } = await import('../adapters/herdr/lib/attention.mjs');
    const idx = (...list) => ({ agents: new Map(list.flatMap((a) => [[`pane:${a.pane_id}`, a], [`names:${a.name}`, [a]]])), sinceOf: () => 0 });
    const lead = (cwd) => ({ name: 'lead', pane_id: 'w9:p1', agent_status: 'idle', ...(cwd ? { cwd } : {}) });
    // another project's "lead": next to it, above it, or where herdr does not say: not this plan's
    assert.equal(coordinatorOf(idx(lead(path.join(path.dirname(dir), 'other-project'))), st).live, null, 'a sibling project');
    assert.equal(coordinatorOf(idx(lead(path.dirname(dir))), st).live, null, 'a folder above the project');
    assert.equal(coordinatorOf(idx(lead(null)), st).live, null, 'a folder herdr does not report');
    // its own: in the project, or a folder of it
    assert.equal(coordinatorOf(idx(lead(dir)), st).live?.handle, 'w9:p1');
    assert.equal(coordinatorOf(idx(lead(path.join(dir, 'src'))), st).live?.handle, 'w9:p1');
    // a project inside this one (its own .atf) with a running "lead": that one is the inner
    // project's, not this plan's (the innermost known project wins)
    const inner = path.join(dir, 'inner');
    fs.mkdirSync(inner);
    execFileSync('node', [ATF, 'init', '--json'], { cwd: inner, env });
    process.env.ATF_REGISTRY = env.ATF_REGISTRY;
    const { forgetProjectDirs } = await import('../adapters/herdr/lib/herdr.mjs');
    forgetProjectDirs();
    assert.equal(coordinatorOf(idx(lead(path.join(inner, 'src'))), st).live, null, 'an agent in a nested project');
    assert.equal(coordinatorOf(idx(lead(path.join(dir, 'src'))), st).live?.handle, 'w9:p1', 'beside the nested one: still this project');
    forgetProjectDirs();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('§15 changes: snapshots per task, work package and plan; overlaps; the repo stays untouched', () => {
  const { dir, env, run } = sandbox();
  const app = path.join(dir, 'app');
  const git = (...a) => execFileSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  fs.mkdirSync(app);
  git('init', '-q');
  fs.writeFileSync(path.join(app, 'a.txt'), 'one\ntwo\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  run(['add', 'Backend']); // T1
  run(['add', 'Parse', '--parent', 'T1']); // T2
  run(['add', 'Write', '--parent', 'T1']); // T3
  run(['add', 'Docs']); // T4
  run(['start', 'T2']);
  fs.writeFileSync(path.join(app, 'a.txt'), 'one\nTWO\nthree\n');
  fs.writeFileSync(path.join(app, 'n.txt'), 'new\n');
  // while it runs: against the working tree (new untracked files included)
  let d = run(['diff', 'T2']);
  assert.equal(d.mode, 'snapshots');
  assert.deepEqual(d.sets[0].files.map((f) => [f.status, f.path, f.added, f.removed]), [['M', 'a.txt', 2, 1], ['A', 'n.txt', 1, 0]]);
  assert.equal(d.sets[0].target, null);
  run(['done', 'T2', '-m', 'ok']);
  // T3 and T4 at the same time: T4 reported its file, T3 did not
  run(['start', 'T3']);
  run(['start', 'T4']);
  fs.writeFileSync(path.join(app, 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(app, 'README.md'), '# docs\n');
  run(['artifact', 'T4', 'app/README.md']);
  run(['done', 'T3', '-m', 'ok']);
  run(['done', 'T4', '-m', 'ok']);
  const files = (r) => r.sets.flatMap((s) => s.files.map((f) => f.path));
  d = run(['diff', 'T4']);
  assert.deepEqual(files(d), ['README.md']);
  assert.deepEqual([d.sets[0].overlap, d.sets[0].narrowed], [['T3'], true]);
  d = run(['diff', 'T3']);
  assert.deepEqual(files(d), ['b.txt', 'README.md'], 'no files reported: the whole window, flagged');
  assert.deepEqual(d.sets[0].overlap, ['T4']);
  // the work package: its subtasks combined, from the first start to the last end
  d = run(['diff', 'T1']);
  assert.deepEqual(files(d), ['a.txt', 'b.txt', 'n.txt', 'README.md']);
  assert.deepEqual(d.sets[0].files.find((f) => f.path === 'a.txt').tasks, ['T2']);
  d = run(['diff']);
  assert.deepEqual(d.totals, { files: 4, added: 5, removed: 1 });
  // --file, --patch, and the viewer commands
  assert.deepEqual(files(run(['diff', 'T1', '--file', 'app/n.txt'])), ['n.txt']);
  assert.match(run(['diff', 'T2', '--patch']).patch, /^\+TWO$/m);
  const cmd = (tool, extra = {}) => run(['diff', 'T1', '--open', ...(tool ? ['--tool', tool] : [])], extra).command;
  assert.match(cmd('diffview'), /^nvim -c 'DiffviewOpen -C\S+app [0-9a-f]{40}\.\.[0-9a-f]{40} -- a\.txt b\.txt n\.txt README\.md'/);
  assert.match(cmd(null), /git -C '\S+app' --no-pager diff --stat [0-9a-f]{40} [0-9a-f]{40} -- 'a\.txt'.*\| less -R$/);
  assert.match(cmd(null, { ATF_DIFF_TOOL: 'mytool {repo} {range}' }), /^mytool '\S+app' [0-9a-f]{40}\.\.[0-9a-f]{40}$/);
  // nothing in the repo changed: no staged files, untracked stay untracked, refs only under refs/atf
  assert.equal(git('status', '--porcelain'), ' M a.txt\n?? README.md\n?? b.txt\n?? n.txt\n');
  assert.deepEqual(git('for-each-ref', '--format=%(refname)').trim().split('\n').filter((r) => !r.startsWith('refs/atf/')), ['refs/heads/' + git('branch', '--show-current').trim()]);
  // a second repo: T6 works in web while T5 works in app; T6 reported its file, so the app
  // change T5 made at the same time is not T6's
  const web = path.join(dir, 'web');
  fs.mkdirSync(web);
  execFileSync('git', ['-C', web, 'init', '-q']);
  run(['add', 'App fix']); // T5
  run(['add', 'Web page']); // T6
  run(['start', 'T5']);
  run(['start', 'T6']);
  fs.writeFileSync(path.join(app, 'fix.txt'), 'fix\n');
  fs.writeFileSync(path.join(web, 'index.html'), '<p>hi</p>\n');
  run(['artifact', 'T6', 'web/index.html']);
  run(['done', 'T6', '-m', 'ok']);
  run(['done', 'T5', '-m', 'ok']);
  const t6 = run(['diff', 'T6']);
  assert.deepEqual(t6.sets.map((s) => [s.rel, s.files.map((f) => f.path)]), [['web', ['index.html']]]);
  assert.ok(run(['diff', 'T5']).sets.some((s) => s.rel === 'app' && s.files.some((f) => f.path === 'fix.txt')));
  // the board: 4 Changes, files under their tasks; d on a file opens its diff (outside herdr: the command)
  const frames = JSON.parse(
    execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '400', '40', JSON.stringify(['4', 'x', 'x', 'x', '\x1b[B', '\x1b[B', '\x1b[B', 'd'])], {
      cwd: dir,
      env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
    }).toString(),
  );
  const view = frames.at(-2);
  assert.match(view, /▾ Test plan .*6 files \+7 -1 {2}\(snapshots\)/);
  assert.match(view, /T1 ● Backend +4 files \+5 -1  ⚠ overlaps T4/);
  assert.match(view, /M app\/a\.txt +\+2 -1/);
  assert.match(view, /T3 ● Write .*⚠ overlaps T4/);
  assert.match(frames.at(-1), /run: ATF_DIR=.* 'diff' 'T2' .*'--open' '--file' 'app\/a\.txt'/);
  // a closed plan: the board starts wider than the plan, where it is hidden with a note;
  // f shows it (its changes stay readable)
  run(['plan', 'status', 'completed', '-m', 'finished', '--relay', 'close it']);
  const closed = JSON.parse(
    execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '400', '40', JSON.stringify(['4', 'f', 'x', 'x', 'x'])], {
      cwd: dir,
      env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
    }).toString(),
  );
  assert.match(closed[1], /1 closed plan hidden: f shows them/);
  assert.doesNotMatch(closed[1], /Test plan/);
  assert.match(closed.at(-1), /Test plan .*6 files \+7 -1/);
});

test('§15 changes: "artifacts" takes only what agents report (files, commits)', () => {
  const { dir, env, run } = sandbox();
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  git('init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.atf/\nregistry.json\nherdr-config/\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  fs.appendFileSync(path.join(dir, '.atf', 'config.toml'), 'changes = "artifacts"\n');
  run(['add', 'Work']);
  run(['start', 'T1']);
  fs.writeFileSync(path.join(dir, 'c.txt'), 'c\n');
  git('add', 'c.txt');
  git('commit', '-qm', 'c');
  run(['artifact', 'T1', git('rev-parse', 'HEAD').trim(), '--kind', 'commit']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\nmore\n');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'not reported\n');
  run(['artifact', 'T1', 'a.txt']);
  run(['done', 'T1', '-m', 'ok']);
  const plan = fs.readdirSync(path.join(dir, '.atf', 'plans'))[0];
  assert.ok(!fs.readFileSync(path.join(dir, '.atf', 'plans', plan, 'events.jsonl'), 'utf8').includes('task.snapshot'));
  const d = run(['diff', 'T1']);
  assert.equal(d.mode, 'artifacts');
  assert.deepEqual(d.sets[0].files.map((f) => [f.status, f.path]), [['M', 'a.txt'], ['A', 'c.txt']]);
  // a file reported, then committed: read from HEAD at the report, so it stays in the diff;
  // reported from a subdirectory, it is still found
  run(['add', 'More']);
  run(['start', 'T2']);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'd.txt'), 'd\n');
  execFileSync('node', [ATF, 'artifact', 'T2', 'd.txt'], { cwd: path.join(dir, 'sub'), env: { ...env, ATF_DIR: path.join(dir, '.atf') } });
  git('add', '.');
  git('commit', '-qm', 'everything');
  run(['done', 'T2', '-m', 'ok']);
  assert.deepEqual(run(['diff', 'T2']).sets[0].files.map((f) => [f.status, f.path]), [['A', 'sub/d.txt']]);
});

test('config: TOML files, old config.json still read, atf config [migrate]', async () => {
  const { parseToml, stringifyToml } = await import('../src/toml.mjs');
  const text = `# comment
protocol = 1
changes = "snapshots" # trailing comment
hex = 0x1f
big = 1_000
lit = 'C:\\dir'
multi = '''
two
lines'''
nested = [[1, 2], ["a"]]
inline = { a = 1, "b c" = true }
dotted.key = "v"

[agents.pi]
start = ["--skill", "{skill}"]

[[list]]
n = 1
[[list]]
n = 2
`;
  const data = parseToml(text);
  assert.deepEqual(data, {
    protocol: 1, changes: 'snapshots', hex: 31, big: 1000, lit: 'C:\\dir', multi: 'two\nlines',
    nested: [[1, 2], ['a']], inline: { a: 1, 'b c': true }, dotted: { key: 'v' },
    agents: { pi: { start: ['--skill', '{skill}'] } }, list: [{ n: 1 }, { n: 2 }],
  });
  assert.deepEqual(parseToml(stringifyToml(data)), data, 'what ATF writes reads back the same');
  assert.throws(() => parseToml('tool = diffview'), /line 1: expected a value \(strings need quotes: "diffview"\)/);
  assert.throws(() => parseToml('a = 1\n[x]\nb = 2\n[x]'), /line 4: \[x\] is defined twice/);

  // the files: project (.atf), user (XDG_CONFIG_HOME/atf), herdr plugin; JSON before TOML
  const { dir, env, run } = sandbox();
  const user = path.join(env.XDG_CONFIG_HOME, 'atf');
  const plugin = env.HERDR_PLUGIN_CONFIG_DIR;
  fs.mkdirSync(user, { recursive: true });
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(user, 'config.json'), JSON.stringify({ diff: { tool: 'difftool' } }));
  fs.writeFileSync(path.join(plugin, 'config.toml'), 'vi_mode = yes\n'); // a mistake
  let c = run(['config']);
  const by = (w) => c.files.find((f) => f.what === w);
  assert.equal(by('project').format, 'toml');
  assert.deepEqual([by('user').format, by('user').keys], ['json', ['diff']]);
  assert.match(by('plugin').error, /line 1: expected a value/);
  // the old user file is still used (here: the diff viewer)
  const { diffTool } = await import('../src/changes.mjs');
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  delete process.env.ATF_DIFF_TOOL;
  try {
    assert.equal(diffTool(), 'difftool');
  } finally {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
  }
  c = run(['config', 'migrate']);
  assert.deepEqual(c.migrated.map((m) => m.what), ['user']);
  assert.ok(!fs.existsSync(path.join(user, 'config.json')));
  assert.equal(fs.readFileSync(path.join(user, 'config.toml'), 'utf8'), '# ATF: your own settings (atf config shows the files in use).\n\n[diff]\ntool = "difftool"\n');
  // init: a template with every option commented out; never over an existing file
  assert.equal(run(['config', 'init']).created, false, 'the user file exists now');
  fs.rmSync(path.join(user, 'config.toml'));
  const made = run(['config', 'init']);
  assert.equal(made.created, true);
  const tpl = fs.readFileSync(made.file, 'utf8');
  assert.match(tpl, /^# tool = "git"$/m);
  assert.match(tpl, /^# terminal = \["toast", "bell", "progress"\]/m);
  assert.deepEqual(parseToml(tpl), { person: {}, people: {}, team: {}, web: {}, coordinator: {}, diff: {}, notify: {}, sessions: {} }, 'all defaults: nothing set');
  fs.rmSync(path.join(plugin, 'config.toml'));
  assert.deepEqual(parseToml(fs.readFileSync(run(['config', 'init', 'plugin']).file, 'utf8')), {});
  // the project's: written by atf init, commented; ATF's own changes keep the comments
  const projCfg = path.join(dir, '.atf', 'config.toml');
  let ptext = fs.readFileSync(projCfg, 'utf8');
  assert.match(ptext, /^protocol = 1$/m);
  assert.match(ptext, /^# changes = "snapshots"$/m);
  fs.writeFileSync(projCfg, ptext.replace('# changes = "snapshots"', 'changes = "artifacts" # mine'));
  const { readConfig, writeConfig } = await import('../src/store.mjs');
  const root = path.join(dir, '.atf');
  writeConfig(root, { ...readConfig(root), hooks: { post_write: [['/bin/hook', 'x']] } }); // as enable-sync does
  ptext = fs.readFileSync(projCfg, 'utf8');
  assert.match(ptext, /^changes = "artifacts" # mine$/m, 'comments and layout stay');
  assert.match(ptext, /^# Where a task's changed files come from/m);
  assert.match(ptext, /\n\[hooks\]\npost_write = \[\["\/bin\/hook", "x"\]\]\n$/);
  writeConfig(root, { ...readConfig(root), hooks: { post_write: [] } });
  assert.deepEqual(readConfig(root), { protocol: 1, changes: 'artifacts', hooks: { post_write: [] } });
  assert.equal((fs.readFileSync(projCfg, 'utf8').match(/^\[hooks\]/gm) || []).length, 1, 'the section is replaced, not added again');
  assert.equal(by('plugin').format, 'toml', 'a file with errors is left alone');
  // an old project config.json (no config.toml) is still read
  fs.rmSync(path.join(dir, '.atf', 'config.toml'));
  fs.writeFileSync(path.join(dir, '.atf', 'config.json'), JSON.stringify({ protocol: 1, changes: 'artifacts' }));
  assert.equal(readConfig(path.join(dir, '.atf')).changes, 'artifacts');
});

test('board: notes wrap to the pane width, long words included, nothing cut off', () => {
  const { dir, env, run } = sandbox(); // coordinator "lead"
  run(['add', 'Cart API', '--assign', 'be']);
  run(['start', 'T1'], { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' });
  const long = 'Please keep the session handling: /very/long/path/to/src/services/checkout/session-handling-implementation.ts depends on it. Also cover the empty cart case.';
  run(['note', 'T1', long]);
  const frames = JSON.parse(
    execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '60', '50', JSON.stringify(['\x1b[B', '\r'])], {
      cwd: dir,
      env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
    }).toString(),
  );
  const text = (f) => f.split('\n').map((l) => l.trim()).join(' ').replace(/\s+/g, ' ');
  for (const f of [frames[1], frames[2]]) {
    // the overview's "notes from others", then the task details
    assert.ok(f.split('\n').every((l) => [...l].length <= 60), 'no line wider than the pane');
    assert.match(text(f), /Please keep the session handling:/);
    assert.match(text(f), /Also cover the empty cart case\./, 'the end of the note is there');
    assert.match(f.replace(/\n\s*/g, ''), /session-handling-implementation\.ts/, 'a long path is split, not cut');
  }
  assert.match(frames[1], /notes from others\n\s+lead\s+\d+s ago/);
});

test('board: Neovim-style scrolling in long views (G, gg, ctrl+d / ctrl+u)', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'Cart API', '--assign', 'be']);
  run(['start', 'T1'], { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' });
  for (let i = 1; i <= 6; i++) run(['note', 'T1', `note ${i}: ${'a long remark that wraps over several lines of the narrow board '.repeat(2)}`]);
  // the Overview, T1, ⏏ details; then G, gg, ctrl+d, ctrl+u
  const frames = JSON.parse(
    execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '60', '22', JSON.stringify(['\x1b[B', '\r', 'G', 'g', 'g', '\x04', '\x15'])], {
      cwd: dir,
      env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
    }).toString(),
  );
  const [, , top, end, , gg, half, back] = frames.map((f) => f.replace(/\d+s ago/g, 'Ns ago'));
  assert.match(top, /T1 ◐ in_progress {2}Cart API/);
  assert.doesNotMatch(top, /activity/, 'the details are longer than the pane');
  assert.match(end, /activity\n.*todo → in_progress/, 'G: the end');
  assert.doesNotMatch(end, /T1 ◐ in_progress/);
  assert.equal(gg, top, 'gg: back to the top');
  assert.notEqual(half, top, 'ctrl+d: down');
  assert.doesNotMatch(half, /todo → in_progress/, 'half a page, not to the end');
  assert.equal(back, top, 'ctrl+u: up again');
});

test('§14 live: views in sections with items (plugin contract), compact maven view, a failure in full', async () => {
  const L = await import('../src/live.mjs');
  // a plugin's view: plain segment lines (as before), section headings and items
  L.registerLiveKind({
    kind: 'secttest',
    summarize: () => ({ state: 'ok', line: 'x', counts: {}, details: [] }),
    view: (s, { full }) => (full ? [{ section: 'jobs', note: '2', folded: true }, { segments: [['✗ build', 'red']], item: 'j1' }, [['✓ lint', 'green']], 'not a line'] : [[['2 jobs', 'dim']]]),
    item: (s, id) => [[[`job ${id}`, 'bold']]],
  }, 'test');
  const x = { kind: 'secttest', ref: '/dev/null' };
  const v = L.liveView(x, {}, { full: true });
  assert.equal(v.length, 3, 'what is not a line is dropped');
  assert.deepEqual([v[0].section, v[0].folded, v[0].map((s) => s[0]).join('')], ['jobs', true, 'jobs  2']);
  assert.deepEqual([v[1].item, v[1][0]], ['j1', ['✗ build', 'red']]);
  assert.deepEqual(v[2], [['✓ lint', 'green']], 'plain lines unchanged');
  assert.deepEqual(L.liveItem(x, {}, 'j1'), [[['job j1', 'bold']]]);
  assert.equal(L.liveItem({ kind: 'log', ref: '/dev/null' }, {}, 'a'), null, 'no item function: null');
  assert.match(L.checkKind({ kind: 'bad', summarize() {}, item: 3 }), /item must be a function/);

  // maven: compact however many modules (≤ 8 lines); full: sections, failures as items
  const mods = ['core', 'api', 'web', 'cli', 'db', 'auth'];
  const log = ['[INFO] Reactor Build Order:', ...mods.map((m) => `[INFO]   demo-${m} [jar]`), '[INFO] ',
    ...mods.slice(0, 4).flatMap((m, i) => [`[INFO] --------------------------< com.demo:${m} >---------------------------`, `[INFO] Building ${m} 1.0 [${i + 1}/6]`, `[INFO] Running com.demo.${m}.ATest`, `[INFO] Tests run: 3, Failures: ${m === 'api' ? 1 : 0}, Errors: 0, Skipped: 0, Time elapsed: 1.2 s - in com.demo.${m}.ATest`]),
    '[ERROR] com.demo.api.ATest.refund  Time elapsed: 0.3 s  <<< FAILURE!', 'org.opentest4j.AssertionFailedError: expected: <200> but was: <500>', '\tat com.demo.api.ATest.refund(ATest.java:42)', '',
    '[INFO] Running com.demo.cli.BTest'].join('\n');
  const s = L.summarizeText('maven', log);
  const text = (ls) => ls.map((l) => l.map(([t]) => t).join('')).join('\n');
  const compact = L.liveView({ kind: 'maven', ref: '/dev/null', active: true }, s, { width: 90, active: true });
  assert.ok(compact.length <= 8, `compact: ${compact.length} lines`);
  assert.match(text(compact), /modules {2}3 ✓ {2}1 ⚙ {2}2 ○/);
  assert.doesNotMatch(text(compact), /demo-db/, 'pending modules are counted, not listed');
  const full = L.liveView({ kind: 'maven', ref: '/dev/null' }, s, { width: 90, full: true });
  assert.deepEqual(full.filter((l) => l.section).map((l) => l.section), ['modules', 'failures', 'test classes']);
  assert.deepEqual(full.filter((l) => l.item).map((l) => l.item), ['com.demo.api.ATest.refund']);
  // the failure in full: from the build output without a report …
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-item-'));
  fs.writeFileSync(path.join(dir, 'out.log'), log);
  const fromLog = text(L.mavenFailure('com.demo.api.ATest.refund', { cwd: dir, file: path.join(dir, 'out.log') }));
  assert.match(fromLog, /from the build output/);
  assert.match(fromLog, /at com\.demo\.api\.ATest\.refund\(ATest\.java:42\)/);
  // … and from the run's report, with its stack trace
  const rd = path.join(dir, 'api', 'target', 'surefire-reports');
  fs.mkdirSync(rd, { recursive: true });
  fs.writeFileSync(path.join(rd, 'TEST-com.demo.api.ATest.xml'), '<testsuite name="com.demo.api.ATest" tests="1" failures="1"><testcase name="refund" classname="com.demo.api.ATest" time="0.3"><failure message="expected: &lt;200&gt; but was: &lt;500&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected: <200> but was: <500>\n\tat org.junit.jupiter.api.AssertionUtils.fail(AssertionUtils.java:55)\n\tat com.demo.api.ATest.refund(ATest.java:42)\n]]></failure></testcase></testsuite>');
  const item = L.mavenFailure('com.demo.api.ATest#refund', { cwd: dir });
  assert.match(text(item), /failure · org\.opentest4j\.AssertionFailedError/);
  assert.match(text(item), /expected: <200> but was: <500>/);
  const frame = (re) => item.find((l) => re.test(l.map(([t]) => t).join('')))?.[0][1];
  assert.equal(frame(/AssertionUtils\.fail/), 'gray', "the framework's frames are dim");
  assert.equal(frame(/ATest\.refund\(ATest/), '', "the project's own frames stand out");
  assert.match(text(item), /api\/target\/surefire-reports\/TEST-com\.demo\.api\.ATest\.xml/);
});

test('board: L opens the live view in the board (sections fold, ⏎ a failure in full, t raw output)', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'Build it']);
  const mods = ['core', 'api', 'web', 'cli', 'db', 'auth'];
  const log = ['[INFO] Reactor Build Order:', ...mods.map((m) => `[INFO]   demo-${m} [jar]`), '[INFO] ',
    ...mods.slice(0, 4).flatMap((m, i) => [`[INFO] --------------------------< com.demo:${m} >---------------------------`, `[INFO] Building ${m} 1.0 [${i + 1}/6]`, `[INFO] Running com.demo.${m}.ATest`, `[INFO] Tests run: 3, Failures: ${m === 'api' ? 1 : 0}, Errors: 0, Skipped: 0, Time elapsed: 1.2 s - in com.demo.${m}.ATest`]),
    '[INFO] Running com.demo.cli.BTest'].join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'build.log'), log);
  run(['artifact', 'T1', 'build.log', '--live', '--kind', 'maven', '--cwd', dir]);
  const rd = path.join(dir, 'api', 'target', 'surefire-reports');
  fs.mkdirSync(rd, { recursive: true });
  fs.writeFileSync(path.join(rd, 'TEST-com.demo.api.ATest.xml'), '<testsuite name="com.demo.api.ATest" tests="3" failures="1"><testcase name="refund" classname="com.demo.api.ATest" time="0.3"><failure message="expected: &lt;200&gt; but was: &lt;500&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected: <200> but was: <500>\n\tat com.demo.api.ATest.refund(ATest.java:42)\n]]></failure></testcase></testsuite>');
  const render = (keys) =>
    JSON.parse(
      execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '90', '34', JSON.stringify(keys)], {
        cwd: dir,
        env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
      }).toString(),
    );
  const open = ['\r', '1', '\r', 'L']; // plan scope, Tasks, the task's details, L
  const f = render([...open, '/', ...'refund', '\r', '\r', '\x1b', '\x1b', 'z', 't', '\x1b']);
  const at = (i) => f[open.length + i];
  const lv = at(0);
  assert.match(lv, /T1 Build it/);
  assert.match(lv, /▾ modules {2}3\/6 done/);
  assert.match(lv, /○ demo-auth/, 'every module, not a compact summary');
  assert.match(lv, /▾ failures {2}1/);
  assert.match(lv, /▾ test classes {2}4/);
  assert.match(lv, /G follow/);
  const item = f.at(-6); // ⏎ on the failure the search selected
  assert.match(item, /ATest#refund/);
  assert.match(item, /at com\.demo\.api\.ATest\.refund\(ATest\.java:42\)/);
  assert.match(item, /esc\/← back to the live view/);
  assert.match(f.at(-5), /▾ failures/, 'esc: back in the live view');
  assert.doesNotMatch(f.at(-5), /stack trace\n.*AssertionUtils/);
  const folded = f.at(-3);
  assert.match(folded, /▸ modules {2}3\/6 done {2}\(6 lines\)/, 'z folds every section');
  assert.match(folded, /▸ failures .*\(1 line\)/);
  assert.doesNotMatch(folded, /demo-auth/);
  const raw = f.at(-2);
  assert.match(raw, /\[INFO\] Running com\.demo\.cli\.BTest/, 't: the raw output, from its end');
  assert.match(raw, /t view/);
  assert.match(f.at(-1), /live {2}L live view/, 'esc: back in the task details');
});

test('board: / searches the view; n / N between matches, esc ends it', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'Alpha']);
  run(['add', 'Beta', '--assign', 'be']);
  run(['add', 'Gamma']);
  run(['start', 'T2'], { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' });
  for (let i = 1; i <= 6; i++) run(['note', 'T2', `note ${i}: ${'a remark long enough to wrap over the narrow board '.repeat(2)}`]);
  const render = (keys) =>
    JSON.parse(
      execFileSync('node', [path.join(path.dirname(ATF), '..', 'test', 'render-board.mjs'), '60', '22', JSON.stringify(keys)], {
        cwd: dir,
        env: { ...env, HERDR_ENV: '0', HERDR_PLUGIN_ID: '' },
      }).toString(),
    ).map((f) => f.replace(/\d+[smh] ago/g, 'N ago'));
  // Tasks: the match's row is selected (⏎ then opens it); smartcase: "Gam" is case-sensitive
  let f = render(['1', '/', 'G', 'a', 'm', '\r', '\r']);
  assert.match(f.at(-2), /\/Gam {2}1\/1 {3}n \/ N next \/ previous {3}esc end search/);
  assert.match(f.at(-1), /T3 ○ todo {2}Gamma/);
  // the task details: scrolled to the match; n wraps around; esc ends the search, not the view
  f = render(['1', '/', 'B', 'e', 't', 'a', '\r', '\r', '/', 'n', 'o', 't', 'e', ' ', '6', '\r', 'n', '\x1b', '\x1b']);
  const [found, again, ended, back] = f.slice(-4);
  assert.match(found, /note 6: a remark/);
  assert.doesNotMatch(found, /T2 ◐ in_progress/, 'scrolled down to it');
  assert.match(found, /\/note 6 {2}1\/1/);
  assert.equal(again, found, 'n: the only match again');
  assert.doesNotMatch(ended, /\/note 6/);
  assert.match(ended, /note 6: a remark/, 'esc ends the search where it is');
  assert.doesNotMatch(back, /note 6: a remark/, 'a second esc leaves the details');
  // text only in the selected task's preview (below the rows): ⏎ opens its details at the match
  // (at plan scope, where Tasks shows the selected task's preview: ⏎ on the plan first)
  const toBeta = ['\r', '1', '/', 'B', 'e', 't', 'a', '\r', '\x1b'];
  f = render([...toBeta, '/', 'r', 'e', 'm', 'a', 'r', 'k']);
  assert.match(f.at(-1), /no row matches; 12 in T2's details: ⏎ opens them/);
  f = render([...toBeta, '/', 'r', 'e', 'm', 'a', 'r', 'k', '\r', 'n']);
  assert.match(f.at(-2), /\/remark {2}1\/12/, 'in the details now');
  assert.match(f.at(-1), /\/remark {2}2\/12/, 'n: on to the next match there');
  // two matches on one line are two matches: n / N step between them
  run(['note', 'T3', 'foo and foo again']);
  f = render(['\r', '1', '/', 'G', 'a', 'm', '\r', '\x1b', '\r', '/', 'f', 'o', 'o', '\r', 'n', 'n', 'N']);
  assert.deepEqual(f.slice(-4).map((x) => x.match(/\/foo {2}(\d+\/\d+)/)?.[1]), ['1/2', '2/2', '1/2', '2/2']);
});

test('attention: what needs the human, from any liveness source (src/attention.mjs)', async () => {
  const { attentionOf, NO_LIVENESS, WAITING_MS } = await import('../src/attention.mjs');
  const e = (seq, type, task, data, actor = { id: 'lead', role: 'coordinator' }) => ({ v: 1, seq, ts: new Date(Date.now() - 60_000 + seq).toISOString(), plan: 'p', type, task, actor, data });
  const sub = { id: 'backend', role: 'subagent' };
  const st = fold([
    e(1, 'plan.created', undefined, { title: 'P' }),
    e(2, 'task.created', 'T1', { title: 'schema' }),
    e(3, 'task.created', 'T2', { title: 'api' }),
    e(4, 'task.created', 'T3', { title: 'ui' }),
    e(5, 'task.assigned', 'T1', { assignee: 'backend' }),
    e(6, 'task.status', 'T1', { status: 'in_progress' }, sub),
    e(7, 'task.status', 'T1', { status: 'blocked', message: 'which db?' }, sub), // for the coordinator
    e(8, 'task.status', 'T2', { status: 'in_progress' }),
    e(9, 'task.status', 'T2', { status: 'blocked', for: 'human', message: 'SQLite ok?' }),
  ]);
  st.root = path.join(os.tmpdir(), 'atf-attention-nowhere', '.atf');
  const p = { root: st.root, id: 'p', st, key: 'k' };
  const kinds = (a) => a.mine.map((x) => `${x.kind}:${x.task ?? '-'}`).sort();

  // no liveness (no herdr, no sessions): nothing is known to run, everything is the human's
  let a = attentionOf(NO_LIVENESS, p);
  assert.ok(a.mine.some((x) => x.task === 'T1') && a.mine.some((x) => x.task === 'T2'));
  assert.ok(!a.mine.some((x) => x.kind === 'no-coordinator'), 'without liveness, a missing coordinator is unknown');

  // liveness known, no agent runs: the plan needs a coordinator
  const fake = (agents, local = () => true) => ({ known: true, local, agent: (_st, id) => agents[id] || null });
  a = attentionOf(fake({}), p);
  assert.ok(a.mine.some((x) => x.kind === 'no-coordinator'));
  // a plan without tasks yet too: its coordinator is to plan it
  const empty = fold([e(1, 'plan.created', null, { title: 'new', coordinator: 'lead' })]);
  empty.root = st.root;
  assert.ok(attentionOf(fake({}), { root: st.root, id: 'q', st: empty, key: 'k2' }).mine.some((x) => x.kind === 'no-coordinator'), 'an empty plan needs its coordinator');

  // a working coordinator handles the subagent's question; the human's stays the human's
  const working = { status: 'working', since: Date.now(), handle: 's-lead' };
  a = attentionOf(fake({ lead: working }), p);
  assert.ok(a.queued.some((x) => x.task === 'T1'), 'T1 is queued for the coordinator');
  assert.ok(a.mine.some((x) => x.task === 'T2') && !a.mine.some((x) => x.task === 'T1'));

  // an agent waiting in its own terminal (a tool approval): a prompt item with its handle
  a = attentionOf(fake({ lead: working, backend: { status: 'blocked', since: Date.now(), handle: 's-backend' } }), p);
  const prompt = a.mine.find((x) => x.kind === 'prompt');
  assert.equal(prompt.actor, 'backend');
  assert.equal(prompt.pane, 's-backend');

  // an idle coordinator (no harness waiter) waits for the human
  a = attentionOf(fake({ lead: { status: 'idle', since: Date.now() - WAITING_MS - 1000, handle: 's-lead' } }), p);
  assert.ok(a.mine.some((x) => x.kind === 'coordinator' && x.pane === 's-lead'));

  // a coordinator seen elsewhere (not local) still handles its queue
  a = attentionOf(fake({}, (actor) => actor.id !== 'lead'), p);
  assert.ok(a.coord.away && a.queued.some((x) => x.task === 'T1'));
  assert.deepEqual(kinds(a).filter((k) => k.startsWith('no-')), []);
});

test('attention: a plan whose tasks are all finished needs nobody (its coordinator asks whether to close it)', async () => {
  const { attentionOf, NO_LIVENESS } = await import('../src/attention.mjs');
  const root = path.join(os.tmpdir(), 'atf-attention-nowhere', '.atf');
  const lead = { id: 'lead', role: 'coordinator' };
  const evs = [['plan.created', undefined, { title: 'P', coordinator: 'lead' }], ['task.created', 'T1', { title: 'spike' }], ['task.status', 'T1', { status: 'done' }]];
  const st = fold(evs.map(([type, task, data], i) => ({ v: 1, seq: i + 1, ts: new Date(Date.now() - 60_000 + i).toISOString(), plan: 'p', type, task, actor: lead, data })));
  st.root = root;
  const p = { root, id: 'p', st, key: 'k' };
  const idle = { known: true, local: () => true, agent: () => ({ status: 'idle', since: Date.now() - 60_000, handle: 's' }) };
  assert.deepEqual(attentionOf(idle, p).mine.filter((x) => x.kind === 'finished'), []);
  assert.deepEqual(attentionOf(NO_LIVENESS, p).mine.filter((x) => x.kind === 'finished'), []);
});

test('atf spawn / coordinate: started by the backend that runs agents here, arguments as given', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'api']);
  const atf = (args, extra) => execFileSync('node', [ATF, ...args], { cwd: dir, env: { ...env, HERDR_ENV: '', ATF_BACKEND: '', HERDR_PLUGIN_STATE_DIR: path.join(dir, 'herdr-state'), ...extra }, stdio: 'pipe' }).toString();
  // no backend: the harness's own subagents, through atf dispatch
  assert.throws(() => atf(['spawn', 'T1']), (e) => /atf dispatch/.test(e.stderr.toString()));
  // herdr (inside herdr, or named): atf-herdr's command with its own flags
  assert.match(atf(['spawn', 'T1', '--name', 'be', '--kind', 'copilot', '--dry-run'], { ATF_BACKEND: 'herdr' }), /T1 → be \(copilot\): fresh/);
  assert.match(atf(['coordinate', '--dry-run'], { HERDR_ENV: '1' }), /coordinator lead: would start fresh/);
  assert.throws(() => atf(['spawn', 'T1'], { ATF_BACKEND: 'nope' }), (e) => /unknown backend "nope"/.test(e.stderr.toString()));
});

test('harness settings: the plan’s harness and its model / thinking, else the config; per harness', async () => {
  const { dir, run } = sandbox(); // coordinator "lead"
  run(['add', 'api']);
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { launchCoordinator, launchAgent, harnessArgs, AGENT_KINDS } = await import('../src/launch.mjs');
  const opened = [];
  let cfg = {};
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-hb-'));
  const backend = {
    name: 'fake', config: () => cfg, stateDir: () => state, socket: () => null, agents: () => new Map(), local: () => true, find: () => null,
    nameTaken: () => false, sessionRef: () => null, begin: () => true, prompt: () => true, close: () => {}, interrupt: () => {},
    open: (o) => (opened.push(o), { handle: `h${opened.length}` }),
  };
  const saved = { ...process.env };
  Object.assign(process.env, { ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_AGENT_KIND: '' });
  try {
    // the plan names its harness and settings: they decide, whatever the launcher's default
    run(['plan', 'update', '--harness', 'copilot', '--coordinator-model', 'claude-sonnet-5.5', '--coordinator-thinking', 'high', '--agent-model', 'gpt-5-mini']);
    cfg = { agent_kind: 'pi', pi: { coordinator: { model: 'anthropic/claude-opus-5.5' } }, copilot: { agent: { thinking: 'low' } } };
    launchCoordinator({ backend, root, planId });
    let o = opened.at(-1);
    assert.equal(o.kind, 'copilot');
    assert.ok(o.args.join(' ').includes('--model claude-sonnet-5.5 --reasoning-effort high'), o.args.join(' '));
    assert.equal(o.model, 'claude-sonnet-5.5', 'the session knows what runs in it');
    // this start's own choice (the cockpit's dialog) wins over the plan's
    launchCoordinator({ backend, root, planId, model: 'auto', thinking: 'low' });
    assert.ok(opened.at(-1).args.join(' ').includes('--model auto --reasoning-effort low'), opened.at(-1).args.join(' '));
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'be' });
    o = opened.at(-1);
    assert.equal(o.kind, 'copilot');
    assert.ok(o.args.join(' ').includes('--model gpt-5-mini --reasoning-effort low'), 'the plan’s model, the config’s thinking (copilot’s)');
    // Copilot's mode is always passed (its own default may be autopilot, which opens with a question)
    assert.ok(o.args.join(' ').includes('--mode interactive') && !o.args.includes('--allow-all'), o.args.join(' '));
    cfg = { copilot: { agent: { mode: 'autopilot', allow_all: true } } };
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'be' });
    assert.ok(opened.at(-1).args.join(' ').includes('--mode autopilot --allow-all'), opened.at(-1).args.join(' '));
    launchCoordinator({ backend, root, planId });
    assert.ok(opened.at(-1).args.join(' ').includes('--mode interactive') && !opened.at(-1).args.includes('--allow-all'), 'the agents’ setting is not the coordinator’s');
    const { modeArgs } = await import('../src/launch.mjs');
    const said = [];
    assert.deepEqual(modeArgs(AGENT_KINDS.copilot, 'copilot', { mode: 'autopilot' }, (m) => said.push(m)), ['--mode', 'interactive'], 'autopilot without allow_all would ask');
    assert.match(said[0], /needs allow_all/);
    assert.deepEqual(modeArgs(AGENT_KINDS.pi, 'pi', { mode: 'autopilot', allow_all: true }), []);
    // a project's file does not switch approvals off
    cfg = {};
    fs.writeFileSync(path.join(root, 'config.toml'), '[harness.copilot]\nagent = { mode = "autopilot", allow_all = true }\n');
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'be' });
    assert.ok(opened.at(-1).args.join(' ').includes('--mode interactive') && !opened.at(-1).args.includes('--allow-all'), opened.at(-1).args.join(' '));
    fs.rmSync(path.join(root, 'config.toml'));
    const { checkChange } = await import('../src/settings.mjs');
    assert.equal(checkChange('user', { path: ['sessions', 'copilot', 'agent', 'allow_all'], value: true }), true);
    assert.throws(() => checkChange('user', { path: ['sessions', 'copilot', 'agent', 'mode'], value: 'plan' }), /one of interactive, autopilot/);
    assert.throws(() => checkChange('project', { path: ['harness', 'copilot', 'agent', 'allow_all'], value: true }), /not a setting/);
    cfg = { agent_kind: 'pi', pi: { coordinator: { model: 'anthropic/claude-opus-5.5' } }, copilot: { agent: { thinking: 'low' } } };
    // no plan harness: the launcher's default kind and its config; never another harness's ids
    run(['plan', 'update', '--harness', '-']);
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'be2' });
    o = opened.at(-1);
    assert.equal(o.kind, 'pi');
    assert.ok(!o.args.includes('gpt-5-mini') && !o.args.includes('--reasoning-effort'));
    // a level the harness does not take is refused; a harness without a flag gets a note
    assert.throws(() => harnessArgs(AGENT_KINDS.pi, 'pi', { thinking: 'none' }), /not one pi takes/);
    const notes = [];
    assert.deepEqual(harnessArgs(AGENT_KINDS.opencode, 'opencode', { model: 'm', thinking: 'high' }, (m) => notes.push(m)), [], 'opencode 2: the model goes in its config');
    assert.match(notes[0], /opencode takes no thinking level/);
  } finally {
    restoreEnv(saved);
  }
});

test('agent definitions: the harness’s NAME.agent.md files, passed as --agent NAME; pi’s converted', async () => {
  const { dir, run } = sandbox(); // coordinator "lead"
  run(['add', 'api', '--agent', 'reviewer']);
  run(['add', 'docs', '--agent', 'ghost']);
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-agents-'));
  const put = (f, text) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, text));
  put(path.join(home, 'copilot', 'agents', 'helper.agent.md'), '---\ndescription: helps\n---\nbe helpful\n');
  put(path.join(home, 'copilot', 'agents', 'reviewer.agent.md'), '---\ndescription: the user’s reviewer\n---\n');
  put(path.join(dir, '.github', 'agents', 'reviewer.agent.md'), '---\ndescription: reviews changes\nmodel: claude-opus-5.5\ntools: [read, search]\n---\nreview\n');
  put(path.join(dir, '.claude', 'agents', 'r.md'), '---\nname: rev\ndescription: reviews\nmodel: inherit\n---\n');
  const saved = { ...process.env };
  const homes = { COPILOT_HOME: path.join(home, 'copilot'), CLAUDE_CONFIG_DIR: path.join(home, 'claude') };
  Object.assign(process.env, homes, { ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_AGENT_KIND: '' });
  try {
    const { agentsFor } = await import('../src/agents.mjs');
    const cop = agentsFor(dir, 'copilot');
    assert.deepEqual([...cop.keys()].sort(), ['helper', 'reviewer']);
    assert.equal(cop.get('reviewer').description, 'reviews changes', 'the project’s wins over the user’s');
    assert.equal(cop.get('reviewer').model, 'claude-opus-5.5');
    assert.equal(agentsFor(dir, 'claude').get('rev').model, undefined, 'inherit is no model of its own');
    const listed = run(['agents', '--kind', 'copilot'], homes);
    assert.equal(listed.kind, 'copilot');
    assert.deepEqual(listed.agents.map((a) => a.name).sort(), ['helper', 'reviewer']);

    const { launchAgent } = await import('../src/launch.mjs');
    const opened = [];
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-ab-'));
    const backend = {
      name: 'fake', config: () => ({}), stateDir: () => state, socket: () => null, agents: () => new Map(), local: () => true, find: () => null,
      nameTaken: () => false, sessionRef: () => null, begin: () => true, prompt: () => true, close: () => {}, interrupt: () => {},
      open: (o) => (opened.push(o), { handle: `h${opened.length}` }),
    };
    run(['plan', 'update', '--harness', 'copilot', '--agent-model', 'gpt-5-mini', '--agent-thinking', 'low']);
    assert.equal(run(['agents'], homes).kind, 'copilot', 'the plan’s harness by default');
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'rv' });
    let a = opened.at(-1).args.join(' ');
    assert.ok(a.includes('--agent reviewer'), a);
    assert.ok(!a.includes('gpt-5-mini') && a.includes('--reasoning-effort low'), 'the definition’s own model wins over the plan’s');
    // a name ATF does not find is still passed: the harness may know more places
    launchAgent({ backend, root, planId, taskId: 'T2', name: 'dc' });
    a = opened.at(-1).args.join(' ');
    assert.ok(a.includes('--agent ghost') && a.includes('--model gpt-5-mini'), a);
    // a harness without agent definitions refuses one
    assert.throws(() => launchAgent({ backend, root, planId, taskId: 'T1', name: 'cx', kind: 'codex' }), /codex takes no agent definitions/);
  } finally {
    restoreEnv(saved);
  }
});

test('model menu: the coordinator picks a model per task from the human’s menu; recorded, resolved per harness', async () => {
  const sb = sandbox(); // coordinator "lead"
  const { dir } = sb;
  // the session daemon's config, also when the tests run inside herdr
  const run = (a) => sb.run(a, { ATF_BACKEND: 'sessions' });
  const runFail = (a) => sb.runFail(a, { ATF_BACKEND: 'sessions' });
  const menu = { fast: { model: 'gpt-5-mini', thinking: 'low', use: 'mechanical edits' }, deep: { model: 'claude-opus-5.5', thinking: 'high' } };
  fs.mkdirSync(path.join(dir, 'xdg-config', 'atf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'xdg-config', 'atf', 'config.toml'), '[sessions.copilot.models]\nfast = { model = "gpt-5-mini", thinking = "low", use = "mechanical edits" }\ndeep = { model = "claude-opus-5.5", thinking = "high" }\n');
  run(['plan', 'update', '--harness', 'copilot', '--agent-model', 'gpt-5']);
  const m = run(['models']);
  assert.equal(m.kind, 'copilot');
  assert.deepEqual(m.models.map((x) => x.name), ['fast', 'deep']);
  assert.equal(m.default.model, 'gpt-5');
  run(['add', 'rename things', '--model', 'fast']); // T1
  run(['add', 'design', '--thinking', 'medium']); // T2: only a level
  run(['add', 'plain']); // T3
  assert.equal(run(['show', 'T1']).model, 'fast');
  runFail(['add', 'x', '--model', 'huge']);
  runFail(['add', 'x', '--thinking', 'off']); // pi's, not copilot's
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { launchAgent } = await import('../src/launch.mjs');
  const opened = [];
  let cfg = { copilot: { models: menu } };
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-mm-'));
  const backend = {
    name: 'fake', config: () => cfg, stateDir: () => state, socket: () => null, agents: () => new Map(), local: () => true, find: () => null,
    nameTaken: () => false, sessionRef: () => null, begin: () => true, prompt: () => true, close: () => {}, interrupt: () => {},
    open: (o) => (opened.push(o), { handle: `h${opened.length}` }),
  };
  const saved = { ...process.env };
  Object.assign(process.env, { ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_AGENT_KIND: '' });
  const args = () => opened.at(-1).args.join(' ');
  try {
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'a1' });
    assert.ok(args().includes('--model gpt-5-mini --reasoning-effort low'), args());
    launchAgent({ backend, root, planId, taskId: 'T2', name: 'a2' });
    assert.ok(args().includes('--model gpt-5 --reasoning-effort medium'), 'the plan’s model, the task’s level');
    // chosen at spawn: wins, and is recorded on the task
    const r = launchAgent({ backend, root, planId, taskId: 'T3', name: 'a3', model: 'deep' });
    assert.ok(args().includes('--model claude-opus-5.5 --reasoning-effort high'), args());
    assert.equal(r.model, 'claude-opus-5.5');
    assert.equal(run(['show', 'T3']).model, 'deep');
    assert.throws(() => launchAgent({ backend, root, planId, taskId: 'T3', name: 'a4', model: 'huge' }), /not on copilot's model menu/);
    // another harness: a recorded name its menu lacks is dropped, not fatal
    run(['plan', 'update', '--harness', 'pi']);
    cfg = {};
    launchAgent({ backend, root, planId, taskId: 'T1', name: 'a5' });
    assert.equal(opened.at(-1).kind, 'pi');
    assert.ok(!args().includes('gpt-5-mini'), args());
  } finally {
    restoreEnv(saved);
  }
});

test('updateToml: values changed in place inside their tables, comments kept', async () => {
  const { updateToml, parseToml } = await import('../src/toml.mjs');
  const text = '# mine\n\n[diff]\n# the viewer\ntool = "diffview" # mine\n\n[sessions]\n# daemon agents\nagent_kind = "pi"\n\n# copilot here\n[sessions.copilot]\ncoordinator = { model = "auto" }\nagent = { model = "auto" }\n';
  const d = parseToml(text);
  d.sessions.copilot.agent = { model: 'gpt-5-mini', thinking: 'low' };
  d.sessions.copilot.models = { fast: { model: 'gpt-5-mini' } };
  d.sessions.lifecycle = 'persistent';
  d.web = { theme: 'mocha' };
  delete d.diff.tool;
  const out = updateToml(text, d);
  assert.deepEqual(parseToml(out), d);
  assert.match(out, /# mine\n\n\[diff\]\n# the viewer\n\n\[sessions\]\n# daemon agents\nagent_kind = "pi"\nlifecycle = "persistent"\n\n# copilot here\n\[sessions.copilot\]/, out);
  assert.match(out, /\[sessions.copilot.models\]\nfast = \{ model = "gpt-5-mini" \}/, 'a new small table: inline');
});

test('backendName: $ATF_BACKEND, then herdr, then a running session daemon', async () => {
  const { backendName } = await import('../src/launch.mjs');
  const up = () => true;
  assert.equal(backendName({ ATF_BACKEND: 'herdr' }, up), 'herdr');
  assert.equal(backendName({ HERDR_ENV: '1' }, up), 'herdr');
  assert.equal(backendName({}, up), 'sessions');
  assert.equal(backendName({}), null);
});

test('human actions (src/actions.mjs): what the board and the web UI write', async () => {
  const { dir, run } = sandbox(); // coordinator "lead"
  const sub = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['add', 'api', '--assign', 'be', '--reviewer', 'human']); // T1: the human reviews it
  run(['add', 'schema', '--assign', 'be']); // T2: a question for the human
  run(['add', 'request access', '--assign', 'human']); // T3: the human's own task
  run(['add', 'deploy', '--dep', 'T3']); // T4 waits on it
  run(['start', 'T1'], sub);
  run(['review', 'T1', '-m', 'ready'], sub);
  run(['start', 'T2'], sub);
  run(['block', 'T2', '-m', 'SQLite?'], sub);
  run(['block', 'T2', '--for', 'human', '-m', 'SQLite or Postgres?']);
  const { humanAction } = await import('../src/actions.mjs');
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const show = (id) => run(['show', id]);
  const saved = { ...process.env };
  Object.assign(process.env, { ATF_ACTOR: '', ATF_ROLE: '', ATF_REGISTRY: path.join(dir, 'registry.json') });
  try {
    assert.equal(humanAction(root, planId, 'approve', { task: 'T2' }).ok, false, 'only a task in review is approved');
    assert.equal(humanAction(root, planId, 'approve', { task: 'T1', message: 'nice' }).message, 'approved T1: done');
    assert.equal(show('T1').status, 'done');
    // an answer is a note by the human for the coordinator; the task stays blocked
    assert.match(humanAction(root, planId, 'note', { task: 'T2', message: 'SQLite' }).message, /answer on T2 sent to the coordinator/);
    assert.equal(show('T2').status, 'blocked');
    assert.ok(show('T2').notes.some((n) => n.actor === 'human' && n.message === 'SQLite'));
    // the human's own task: done, and what waited on it can start
    assert.match(humanAction(root, planId, 'finish', { task: 'T3', message: 'ticket 42' }).message, /T3 done: what waited on it can start/);
    assert.equal(show('T4').ready, true);
    assert.equal(humanAction(root, planId, 'changes', { task: 'T1' }).ok, false, 'a change request needs words');
    assert.ok(humanAction(root, planId, 'plan-note', { message: 'demo only' }).ok);
    assert.ok(humanAction(root, planId, 'close-plan', {}).ok);
    assert.equal(humanAction(root, planId, 'close-plan', {}).ok, false, 'already closed');
    // reopened: active again; only a closed plan
    assert.ok(humanAction(root, planId, 'reopen-plan', { message: 'one more thing' }).ok);
    assert.equal((await import('../src/store.mjs')).loadPlan(root, planId).status, 'active');
    assert.equal(humanAction(root, planId, 'reopen-plan', {}).ok, false, 'not closed');
    const evs = fs.readFileSync(path.join(root, 'plans', planId, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(evs.slice(-7).every((e) => e.actor.id === 'human' && e.actor.role === 'human'), 'all written as the human');
  } finally {
    restoreEnv(saved);
  }
});

test('sessions backend: agents in ATF\'s session daemon; spawn, coordinate, prompts, status, supervisor', async () => {
  const { dir, env, run } = sandbox(); // coordinator "lead"
  run(['add', 'api']); // T1
  run(['add', 'docs', '--dep', 'T1']); // T2
  // a stand-in agent kind: does the task named in its prompt, then echoes what it is sent
  const fake = path.join(dir, 'fake-agent.cjs');
  fs.writeFileSync(
    fake,
    `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const prompt = process.argv.slice(2).join(' ');
console.log('fake ' + process.env.ATF_ACTOR + ' ' + process.env.ATF_ROLE + ' in ' + process.env.ATF_BACKEND);
const m = process.env.ATF_ROLE === 'subagent' && prompt.match(/\\b(T\\d+)\\b/);
if (m) { execFileSync('atf', ['start', m[1]]); execFileSync('atf', ['done', m[1], '-m', 'fake done']); console.log('did ' + m[1]); }
process.stdin.setRawMode(true); // a TUI: raw input, bracketed paste
process.stdout.write('\\x1b[?2004h');
process.stdin.on('data', (d) => process.stdout.write('got ' + JSON.stringify(String(d)) + '\\r\\n'));
`,
  );
  fs.chmodSync(fake, 0o755);
  fs.mkdirSync(path.join(env.XDG_CONFIG_HOME, 'atf'), { recursive: true });
  fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, 'atf', 'config.toml'), `[sessions]\nagent_kind = "fake"\n[sessions.agents.fake]\nbin = ${JSON.stringify(fake)}\nstart = []\nprompt = ["{prompt}"]\n`);
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfs-')), 'sd.sock');
  const extra = { ATF_SESSIOND_SOCKET: sock, ATF_SESSIONS_STATE_DIR: path.join(dir, 'sessions-state'), HERDR_ENV: '', ATF_BACKEND: '' };
  const saved = { ...process.env };
  Object.assign(process.env, env, extra);
  delete process.env.HERDR_ENV;
  delete process.env.ATF_BACKEND;
  const { call, connect, ensureDaemon, daemonUp, sessionsBackend } = await import('../src/sessions.mjs');
  const { superviseOnce } = await import('../src/supervisor.mjs');
  const { writeAgentStatus } = await import('../src/live.mjs');
  const { updateRegistry, regKey } = await import('../src/launch.mjs');
  const { loadPlan } = await import('../src/store.mjs');
  const root = fs.realpathSync(path.join(dir, '.atf')); // as the launcher finds it (macOS: /private/var)
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const until = async (f, ms = 8000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (f()) return true;
    return false;
  };
  const atf = (args) => execFileSync('node', [ATF, ...args], { cwd: dir, env: { ...env, ...extra }, stdio: 'pipe' }).toString();
  try {
    assert.equal(daemonUp(), false);
    assert.equal(ensureDaemon(), true, 'started');
    assert.equal(ensureDaemon(), false, 'already running');
    // a second daemon started on the same socket (a race between starters) leaves it alone
    const keep = call({ op: 'create', name: 'keep', argv: ['/bin/sh', '-c', 'sleep 30'], cwd: dir, env: process.env });
    const second = spawn(process.execPath, [path.join(path.dirname(ATF), '..', 'src', 'sessiond.mjs')], { env: process.env, stdio: 'ignore' });
    assert.equal(await new Promise((r) => second.on('exit', r)), 0, 'the second daemon exits');
    assert.ok(call({ op: 'list' }).list.some((x) => x.id === keep.id), 'the first one still serves the socket, with its sessions');
    call({ op: 'remove', id: keep.id });

    // the daemon: a session, replayed to a client attaching later, input, size, end
    const { id } = call({ op: 'create', name: 'sh', argv: ['/bin/sh', '-c', 'echo "hello there"; stty size; printf "\\033]7501;state=blocked:app=x:kind=permission\\007"; read x; echo "read $x"'], cwd: dir, env: process.env, cols: 90, rows: 20, meta: { note: 'x' } });
    assert.ok(await until(() => call({ op: 'list' }).list.find((x) => x.id === id)?.pid));
    let screen = '';
    const ended = new Promise((resolve) => {
      const conn = connect((m) => {
        if ((m.ev === 'replay' || m.ev === 'out') && m.id === id) screen += m.data;
        if (m.ev === 'exit' && m.id === id) conn.close(), resolve(m.code);
      });
      conn.request({ op: 'attach', id }).then(() => conn.send({ op: 'input', id, data: 'abc\r' }));
    });
    assert.equal(await ended, 0);
    assert.match(screen, /hello there/);
    assert.match(screen, /20 90/, 'the terminal has the size asked for');
    assert.match(screen, /read abc/);
    assert.deepEqual((({ at, ...st }) => st)(call({ op: 'list' }).list.find((x) => x.id === id).appState), { state: 'blocked', app: 'x', kind: 'permission' }, 'the state the program reports (OSC 7501)');
    const gone = call({ op: 'list' }).list.find((x) => x.id === id);
    assert.ok(gone.exited && gone.meta.note === 'x');
    call({ op: 'remove', id });
    assert.throws(() => call({ op: 'input', id, data: 'x' }), /no session/);

    // a program asking for the terminal's colours while nobody watches: the cockpit's theme answers
    const { answerColors } = await import('../src/termcolors.mjs');
    const cut = answerColors('x\x1b]11;');
    assert.deepEqual(cut, { answer: '', rest: '\x1b]11;' }, 'a question cut off waits for its end');
    const pal = { background: '112233', red: 'aabbcc' };
    assert.equal(answerColors(`${cut.rest}?\x07\x1b]4;1;?;99;?\x1b\\`, () => pal).answer, '\x1b]11;rgb:1111/2222/3333\x07\x1b]4;1;rgb:aaaa/bbbb/cccc\x1b\\');
    const cfgDir = path.join(process.env.XDG_CONFIG_HOME || env.XDG_CONFIG_HOME, 'atf');
    assert.ok(cfgDir.startsWith(dir), 'never the real config');
    const cfgFile = path.join(cfgDir, 'config.toml');
    const cfgWas = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null;
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(cfgFile, '[web]\ntheme = "latte"\n');
    const asked = path.join(dir, 'asked.txt');
    const q = call({ op: 'create', name: 'ask', argv: ['/bin/sh', '-c', `stty -echo -icanon min 1; printf '\\033]11;?\\007'; dd bs=1 count=24 of='${asked}' 2>/dev/null`], cwd: dir, env: process.env });
    assert.ok(await until(() => call({ op: 'list' }).list.find((x) => x.id === q.id)?.exited), 'it got an answer');
    assert.equal(fs.readFileSync(asked, 'utf8'), '\x1b]11;rgb:efef/f1f1/f5f5\x07');
    call({ op: 'remove', id: q.id });
    cfgWas == null ? fs.rmSync(cfgFile) : fs.writeFileSync(cfgFile, cfgWas);

    // atf spawn: with the daemon running and no herdr, the sessions backend starts the agent
    assert.match(atf(['spawn', 'T1', '--dry-run']), /T1 → w-t1 \(fake\): fresh/);
    assert.match(atf(['spawn', 'T1']), /T1 → w-t1 \(fake, fresh\) in session/);
    assert.ok(await until(() => run(['show', 'T1']).status === 'done'), 'the agent did its task');
    const B = sessionsBackend();
    const agent = B.agents(root).get('w-t1');
    assert.equal(agent.role, 'subagent');
    assert.equal(agent.task, 'T1');
    assert.ok(B.find(loadPlan(root, planId), { id: 'w-t1' }, B.agents(root)));
    assert.equal(B.nameTaken('w-t1'), true);
    assert.equal(run(['show', 'T1']).assignee, 'w-t1');

    // status: what the harness reports wins over the terminal's activity
    writeAgentStatus(root, planId, 'w-t1', 'blocked');
    assert.equal(B.agents(root).get('w-t1').status, 'blocked');
    writeAgentStatus(root, planId, 'w-t1', 'idle');
    assert.equal(B.agents(root).get('w-t1').status, 'idle');

    // the coordinator: its first prompt on the command line, later prompts pasted in
    assert.match(atf(['coordinate']), /coordinator lead \(fresh\) in session/);
    const coord = [...B.agents(root).values()].find((a) => a.role === 'coordinator');
    assert.equal(coord.name, 'lead');
    assert.ok(B.prompt(coord.handle, 'line one\nline two'));
    let replay = '';
    await new Promise((resolve) => {
      const conn = connect((m) => {
        if (m.ev === 'replay') (replay = m.data), conn.close(), resolve();
      });
      setTimeout(() => conn.send({ op: 'attach', id: coord.handle }), 500);
    });
    assert.match(replay, /fake lead coordinator in sessions/);
    assert.match(replay, /got "\\u001b\[200~line one\\nline two\\u001b\[201~"\s+got "\\r"/, 'one bracketed paste, then Enter');
    assert.match(atf(['coordinate']), /is running/);

    // the supervisor: a finished subagent is closed after its grace period
    const seen = new Map();
    superviseOnce(B, seen);
    updateRegistry(B, (reg) => (reg[regKey(root, 'w-t1')].idleSince = Date.now() - 60_000));
    const { actions } = superviseOnce(B, seen);
    assert.ok(actions.includes('closed w-t1 (finished its assignment)'), actions.join('; '));
    assert.ok(await until(() => !B.agents(root).has('w-t1')));
    assert.ok(B.agents(root).has('lead'), 'the coordinator stays');

    // an agent idle without having begun (a question its harness opens with): not closed, needs you
    const { attentionOf } = await import('../src/attention.mjs');
    run(['add', 'stuck', '--assign', 'st']);
    const tid = Object.values(loadPlan(root, planId).tasks).find((t) => t.title === 'stuck').id;
    const { id: sid } = call({ op: 'create', name: 'st', argv: ['/bin/sh', '-c', 'printf "\\033]7501;state=idle:app=copilot\\007"; sleep 60'], cwd: dir, env: process.env, meta: { root, plan: planId, name: 'st', actor: 'st', role: 'subagent', task: tid } });
    updateRegistry(B, (reg) => (reg[regKey(root, 'st')] = { name: 'st', kind: 'fake', root, plan: planId, task: tid, pane: sid, socket: sock, launchedAt: Date.now(), idleSince: Date.now() - 60_000 }));
    assert.ok(await until(() => B.agents(root).get('st')?.status === 'idle'));
    assert.ok(!superviseOnce(B, seen).actions.some((a) => /closed st/.test(a)));
    assert.ok(B.agents(root).has('st'), 'still there, to be answered');
    const needs = (ago) => {
      const st = loadPlan(root, planId);
      const lv = { known: true, local: () => true, agent: (_, who) => (who === 'st' ? { ...B.agents(root).get('st'), since: Date.now() - ago } : null) };
      return attentionOf(lv, { root, id: planId, st, key: 'k' }).mine.filter((x) => x.kind === 'prompt').map((x) => [x.actor, x.task, x.pane]);
    };
    assert.deepEqual(needs(1000), [], 'it may be starting');
    assert.deepEqual(needs(60_000), [['st', tid, sid]]);
    run(['start', tid], { ATF_ACTOR: 'st', ATF_ROLE: 'subagent' });
    assert.deepEqual(needs(60_000), [], 'it began');
  } finally {
    try {
      call({ op: 'shutdown' });
    } catch {}
    restoreEnv(saved);
  }
});

test('atf-web: the page\'s version counts the workspaces\' page files, not their servers', async () => {
  const { pageSig } = await import('../adapters/web/server.mjs');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'atfws-'));
  const put = (f, t) => (fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true }), fs.writeFileSync(path.join(ws, f), t));
  put('client.mjs', 'export default 1');
  put('server.mjs', 'export default {}');
  put('node_modules/x/index.js', '1');
  const v = () => pageSig([['demo', ws]]);
  const v0 = v();
  assert.notEqual(v0, pageSig(), 'a workspace shown: part of the page');
  put('server.mjs', 'export default { changed: 1 }');
  put('node_modules/x/index.js', '2');
  assert.equal(v(), v0, 'its server, its dependencies: no reload');
  put('client.mjs', 'export default 2');
  assert.notEqual(v(), v0, 'its page: the page reloads');
  fs.rmSync(ws, { recursive: true, force: true });
});

test('atf-web: sign-in, overview with what needs you, actions as the human, live updates, terminal relay', async () => {
  const { dir, env, run } = sandbox(); // coordinator "lead"
  const sub = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['add', 'api', '--assign', 'be', '--reviewer', 'human']); // T1: the human reviews it
  run(['add', 'schema', '--assign', 'be']); // T2: a question for the human
  run(['start', 'T1'], sub);
  run(['review', 'T1', '-m', 'ready'], sub);
  run(['start', 'T2'], sub);
  run(['block', 'T2', '-m', 'SQLite?'], sub);
  run(['block', 'T2', '--for', 'human', '-m', 'SQLite or Postgres?']);
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfw-')), 'sd.sock');
  const saved = { ...process.env };
  Object.assign(process.env, env, { ATF_SESSIOND_SOCKET: sock, ATF_SESSIONS_STATE_DIR: path.join(dir, 'sessions-state'), ATF_ACTOR: '', ATF_ROLE: '' });
  delete process.env.HERDR_ENV;
  const { startWebServer } = await import('../adapters/web/server.mjs');
  const { call } = await import('../src/sessions.mjs');
  const w = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150 });
  const base = `http://127.0.0.1:${w.port}`;
  const H = { cookie: 'atf_token=tok' };
  const get = async (p) => (await fetch(base + p, { headers: H })).json();
  const post = (p, body, extra = {}) => fetch(base + p, { method: 'POST', headers: { ...H, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(`${base}/api/overview`)).status, 401, 'no cookie, no data');
    const login = await fetch(`${base}/?token=tok`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    assert.match(login.headers.get('set-cookie'), /atf_token_\d+=tok; HttpOnly; SameSite=Strict/);
    assert.match(login.headers.get('set-cookie'), /Max-Age=31536000/, 'kept: the token URL once per browser');
    const http = await import('node:http');
    const rebound = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: w.port, path: '/api/overview', headers: { ...H, host: `evil.example:${w.port}` } }, (r) => (r.resume(), resolve(r.statusCode))));
    assert.equal(rebound, 421, 'another name for this machine (DNS rebinding) is refused');
    assert.equal((await fetch(`${base}/`, { headers: H })).status, 200, 'the page');

    const ov = await get('/api/overview');
    const pr = ov.projects.find((p) => p.dir === fs.realpathSync(dir));
    const plan = pr.plans[0];
    // you, for the top bar: with the short name others see, not only git's full one
    assert.deepEqual([ov.person.email, ov.person.shown, ov.person.source], ['lead@example.test', 'lea', 'git']);
    assert.equal(plan.open, true);
    const kinds = plan.attention.mine.map((i) => `${i.kind}:${i.task ?? ''}`);
    for (const k of ['your-review:T1', 'question:T2', 'no-coordinator:']) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
    assert.equal(plan.st.tasks.T1.status, 'review', 'open plans come with their state');
    assert.equal((await get(`/api/brief?root=${encodeURIComponent(plan.root)}&plan=${plan.id}&task=T2`)).question.message, 'SQLite or Postgres?');
    assert.equal((await fetch(`${base}/api/plan?root=/etc&plan=x`, { headers: H })).status, 404, 'only known projects');
    // each request with its id: the page asks whether one it has no answer to arrived (lost, running or done)
    await fetch(`${base}/api/overview`, { headers: { ...H, 'X-ATF-Req': 'test-req-0001' } });
    assert.equal((await get('/api/req?id=test-req-0001')).state, 'done');
    assert.equal((await get('/api/req?id=never-sent-01')).state, 'unknown', 'lost on the way: never arrived');

    // writes: JSON from this origin only
    assert.equal((await fetch(`${base}/api/action`, { method: 'POST', headers: { ...H, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await post('/api/action', {}, { origin: 'http://evil.example' })).status, 403);

    // live updates: first the page's version (a page started on another reloads), then an approval is announced
    const ac = new AbortController();
    const stream = await fetch(`${base}/api/stream`, { headers: H, signal: ac.signal });
    const reader = stream.body.getReader();
    const onStream = [];
    const announced = (async () => {
      let text = '';
      for (const t0 = Date.now(); Date.now() - t0 < 5000; ) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
        for (const m of text.matchAll(/data: (.*)\n\n/g)) onStream.push(JSON.parse(m[1]));
        text = text.slice(text.lastIndexOf('\n\n') + 2);
        const found = onStream.find((m) => m.plans);
        if (found) return found;
      }
      return null;
    })();
    await new Promise((r) => setTimeout(r, 400)); // the first poll takes the current state as seen
    const r = await post('/api/action', { root: plan.root, plan: plan.id, action: 'approve', task: 'T1' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).message, 'approved T1: done');
    assert.deepEqual((await announced).plans, [plan.key]);
    assert.match(onStream[0].version ?? '', /^[0-9a-f]{12}$/, 'the page\'s version first');
    ac.abort();
    assert.equal(run(['show', 'T1']).status, 'done');
    const evs = fs.readFileSync(path.join(dir, '.atf', 'plans', plan.id, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(evs.at(-1).actor.id, 'human', 'written as the human');
    assert.equal((await post('/api/action', { root: plan.root, plan: plan.id, action: 'changes', task: 'T2' })).status, 409, 'a change request needs words');
    assert.equal((await get(`/api/log?root=${encodeURIComponent(plan.root)}&plan=${plan.id}`)).events.at(-1).type, 'plan.review');

    // the terminal relay: watch and type, never start commands
    const { id } = call({ op: 'create', name: 'sh', argv: ['/bin/sh', '-c', 'echo ready; read x; echo "got $x"'], cwd: dir, env: process.env });
    for (const t0 = Date.now(); Date.now() - t0 < 5000 && !w.relay().ready; ) await new Promise((res) => setTimeout(res, 50));
    assert.ok(w.relay().pid && w.relay().pid !== process.pid, 'the terminals have a process of their own');
    const ws = new WebSocket(`ws://127.0.0.1:${w.port}/ws`, { headers: { ...H, origin: base } });
    const msgs = [];
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
    ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
    ws.send(JSON.stringify({ op: 'create', rid: 9, argv: ['/bin/echo', 'no'] }));
    ws.send(JSON.stringify({ op: 'attach', id }));
    ws.send(JSON.stringify({ op: 'input', id, data: 'hi\r' }));
    for (const t0 = Date.now(); Date.now() - t0 < 5000 && !msgs.some((m) => m.ev === 'exit'); ) await new Promise((res) => setTimeout(res, 50));
    assert.match(msgs.find((m) => m.ev === 'error' && m.rid === 9)?.message ?? '', /not allowed from the browser: create/);
    assert.match(msgs.filter((m) => m.id === id && (m.ev === 'replay' || m.ev === 'out')).map((m) => m.data).join(''), /got hi/);
    assert.deepEqual([w.relay().handed, w.relay().here], [1, 0], 'relayed by the relay process, not by atf-web');
    ws.close();

    // shells: the user's own terminals, in a plan's project (or home); never an agent of a plan
    const sh = await (await post('/api/shell', { root: plan.root, plan: plan.id, cols: 80, rows: 24 })).json();
    assert.equal(sh.ok, true);
    assert.equal(sh.cwd, path.dirname(plan.root), 'in the plan’s project');
    let sov = await get('/api/overview');
    assert.equal(sov.shells.find((x) => x.id === sh.id)?.pk, plan.key, 'listed with its plan');
    assert.ok(!sov.projects.flatMap((p) => p.plans).some((p) => (p.agents || []).some((a) => a.handle === sh.id)), 'not one of the plan’s agents');
    assert.equal((await post('/api/shell', {}, { origin: 'http://evil.example' })).status, 403, 'not from another site');
    assert.equal((await post('/api/shell', { root: '/nowhere/.atf' })).status, 404, 'only in a known project');
    assert.equal((await post('/api/shell/close', { id })).status, 404, 'an agent’s session is not a shell to end');
    assert.equal((await (await post('/api/shell/close', { id: sh.id })).json()).ok, true);
    sov = await get('/api/overview');
    assert.ok(!sov.shells.some((x) => x.id === sh.id), 'ended and gone');

    // what runs the coordinator: the dialog's choices; a choice kept on the plan
    const hq = `/api/harness?root=${encodeURIComponent(plan.root)}&plan=${plan.id}`;
    let hv = await get(hq);
    assert.equal(hv.plan, null);
    const cop = hv.kinds.find((k) => k.kind === 'copilot');
    assert.ok(cop.levels.includes('high') && cop.model);
    assert.deepEqual(hv.kinds.find((k) => k.kind === 'opencode').levels, [], 'opencode takes no thinking level');
    assert.equal((await post('/api/coordinator', { root: plan.root, plan: plan.id, kind: 'copilot', thinking: 'off' })).status, 400, 'a level copilot does not take');
    assert.equal((await post('/api/coordinator', { root: plan.root, plan: plan.id, kind: 'nope' })).status, 400);
    assert.equal((await post('/api/coordinator', { root: plan.root, plan: plan.id, kind: 'pi', model: 'x; rm -rf /' })).status, 400);
    const { saveCoordinatorHarness } = await import('../src/actions.mjs');
    run(['plan', 'update', '--harness', 'copilot', '--agent-model', 'gpt-5-mini']);
    saveCoordinatorHarness(plan.root, plan.id, { kind: 'copilot', model: 'auto', thinking: null });
    hv = await get(hq);
    assert.deepEqual(hv.plan, { kind: 'copilot', coordinator: { model: 'auto' }, agent: { model: 'gpt-5-mini' } }, 'the agents’ settings stay');
    saveCoordinatorHarness(plan.root, plan.id, { kind: 'pi', model: null, thinking: 'high' });
    assert.deepEqual((await get(hq)).plan, { kind: 'pi', coordinator: { thinking: 'high' }, agent: {} }, 'another harness: its ids go');

    // settings: the files' settings, checked, written with comments kept; the default theme in the page
    const us = await get('/api/settings?scope=user');
    assert.ok(us.settings.some((x) => x.path.join('.') === 'web.theme' && x.choices.includes('mocha')));
    assert.equal((await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'theme'], value: 'nope' }] })).status, 400, 'an unknown theme');
    assert.equal((await post('/api/settings', { scope: 'user', changes: [{ path: ['sessions', 'copilot', 'agent', 'thinking'], value: 'off' }] })).status, 400, 'a level copilot does not take');
    assert.equal((await post('/api/settings', { scope: 'user', changes: [{ path: ['anything'], value: 1 }] })).status, 400, 'not a setting');
    const saved = await (await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'theme'], value: 'mocha' }, { path: ['sessions', 'copilot', 'models', 'fast'], value: { model: 'gpt-5-mini', thinking: 'low', use: 'small things' } }] })).json();
    assert.equal(saved.data.web.theme, 'mocha');
    assert.deepEqual(saved.data.sessions.copilot.models.fast, { model: 'gpt-5-mini', thinking: 'low', use: 'small things' });
    assert.match(await (await fetch(`${base}/`, { headers: H })).text(), /href="themes\/mocha.css" id="theme" data-default="mocha"/, 'the page comes with your theme');
    // the project's: [harness], over yours for its plans
    const ps = await (await post('/api/settings', { scope: 'project', root: plan.root, changes: [{ path: ['harness', 'agent_kind'], value: 'copilot' }, { path: ['harness', 'copilot', 'coordinator', 'model'], value: 'auto' }] })).json();
    assert.equal(ps.data.harness.agent_kind, 'copilot');
    const { launcherConfig } = await import('../src/launch.mjs');
    const merged = launcherConfig({ config: () => ({ agent_kind: 'pi', copilot: { coordinator: { model: 'x', thinking: 'high' }, models: { fast: { model: 'm' } } } }) }, plan.root);
    assert.equal(merged.agent_kind, 'copilot', 'the project’s kind');
    assert.deepEqual(merged.copilot.coordinator, { model: 'auto', thinking: 'high' }, 'field by field');
    assert.deepEqual(merged.copilot.models, { fast: { model: 'm' } }, 'yours kept where the project says nothing');
    // the whole file: it must parse
    assert.equal((await post('/api/settings', { scope: 'project', root: plan.root, text: 'changes = [' })).status, 400);
    assert.equal((await (await post('/api/settings', { scope: 'project', root: plan.root, text: '# mine\nchanges = "artifacts"\n' })).json()).data.changes, 'artifacts');

    // new plans: places are shortcuts; any folder works; the folder becomes a project
    const placeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-place-'));
    assert.equal((await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'places', 'code'], value: { dir: placeDir, about: 'code projects' } }] })).status, 200);
    assert.equal((await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'places', 'bad'], value: { dir: 'relative/x' } }] })).status, 400, 'a place is an absolute folder');
    const np = await get('/api/newplan');
    assert.deepEqual(np.places.map((x) => [x.name, x.dir, x.about]), [['code', placeDir, 'code projects']]);
    fs.mkdirSync(path.join(placeDir, 'existing'));
    assert.deepEqual((await get(`/api/folders?path=${encodeURIComponent(placeDir)}`)).dirs, ['existing']);
    assert.equal((await post('/api/plans', { where: { place: 'code', name: '../escape' }, how: 'create', title: 'x' })).status, 400, 'a folder name, not a path');
    const made = await (await post('/api/plans', { where: { place: 'code', name: 'refunds' }, how: 'create', title: 'Refunds', goal: 'idempotent', kind: 'copilot', model: 'auto', start: false })).json();
    assert.equal(made.ok, true, made.message);
    assert.ok(fs.existsSync(path.join(placeDir, 'refunds', '.atf', 'plans', made.plan)), 'its own folder, an ATF project');
    const ov2 = await get('/api/overview');
    const mine = ov2.projects.find((x) => x.dir === fs.realpathSync(path.join(placeDir, 'refunds')))?.plans[0];
    assert.equal(mine?.st?.title, 'Refunds', 'registered: the cockpit shows it');
    assert.deepEqual(mine.st.harness, { kind: 'copilot', coordinator: { model: 'auto' }, agent: {} });

    // workspaces: yours in ~/.config/atf/workspaces/<name>, listed and served from their folder only
    const wsDir = path.join(dir, 'xdg-config', 'atf', 'workspaces');
    fs.mkdirSync(path.join(wsDir, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'demo', 'workspace.json'), JSON.stringify({ title: 'Demo', icon: 'D', version: '0.1', api: 1 }));
    fs.writeFileSync(path.join(wsDir, 'demo', 'client.mjs'), 'export default (el) => { el.textContent = "demo"; };\n');
    fs.mkdirSync(path.join(wsDir, 'old'));
    fs.writeFileSync(path.join(wsDir, 'old', 'workspace.json'), JSON.stringify({ api: 0 }));
    const wsl = await get('/api/workspaces');
    assert.deepEqual(wsl.workspaces.filter((w) => w.name === 'demo').map((w) => [w.name, w.title, w.source, w.client]), [['demo', 'Demo', '~/.config/atf/workspaces', '/ws/demo/client.mjs']]);
    assert.match(wsl.errors.find((e) => e.name === 'old')?.error ?? '', /api 0/, 'a workspace for another API is refused, and said so');
    const served = await fetch(`${base}/ws/demo/client.mjs`, { headers: H });
    assert.equal(served.status, 200);
    assert.match(served.headers.get('content-type'), /javascript/);
    assert.equal((await fetch(`${base}/ws/demo/workspace.json/../../../../config.toml`, { headers: H })).status, 404, 'nothing outside its folder');
    assert.equal((await fetch(`${base}/ws/nope/client.mjs`, { headers: H })).status, 404);
    // Files (built in): a project's folders through its own route, only inside the project
    assert.ok(wsl.workspaces.some((w) => w.name === 'files' && w.source === 'built in'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'x\n');
    const top = await get(`/api/ws/files/tree?root=${encodeURIComponent(plan.root)}&dir=`);
    assert.ok(top.entries.some((e) => e.name === 'src' && e.dir), JSON.stringify(top));
    assert.ok(!top.entries.some((e) => e.name === '.atf' || e.name === '.git'), 'never .atf, .git');
    assert.deepEqual((await get(`/api/ws/files/tree?root=${encodeURIComponent(plan.root)}&dir=src`)).entries.map((e) => e.name), ['a.js']);
    assert.equal((await fetch(`${base}/api/ws/files/tree?root=${encodeURIComponent(plan.root)}&dir=../..`, { headers: H })).status, 403, 'only inside the project');
    assert.equal((await fetch(`${base}/api/ws/files/nope`, { headers: H })).status, 404);
    const all = await get(`/api/ws/files/files?root=${encodeURIComponent(plan.root)}`);
    assert.ok(all.files.includes('src/a.js') && !all.files.some((f) => f.startsWith('.atf/')), 'every file of the project, for finding one by name');
    // the plan's documents folder (in .atf): at the top of the project, its files found by name; the rest of .atf not
    const docsRel = `.atf/plans/${plan.id}/docs`;
    fs.mkdirSync(path.join(dir, docsRel, 'calls'), { recursive: true });
    fs.writeFileSync(path.join(dir, docsRel, 'calls', 'finance.md'), '# finance\n');
    const top2 = await get(`/api/ws/files/tree?root=${encodeURIComponent(plan.root)}&dir=`);
    assert.deepEqual(top2.entries[0], { name: 'Test plan · plan documents', path: docsRel, dir: true, ignored: false, plan: plan.id });
    assert.deepEqual((await get(`/api/ws/files/tree?root=${encodeURIComponent(plan.root)}&dir=${encodeURIComponent(docsRel)}`)).entries.map((e) => e.path), [`${docsRel}/calls`]);
    const all2 = await get(`/api/ws/files/files?root=${encodeURIComponent(plan.root)}&ignored=0&n=2`);
    assert.ok(all2.files.includes(`${docsRel}/calls/finance.md`), 'found by name');
    assert.ok(!all2.files.some((f) => f.startsWith('.atf/') && !f.startsWith(docsRel)), 'nothing else of .atf');
    const delDocs = await post('/api/ws/files/delete', { root: plan.root, path: docsRel });
    assert.equal(delDocs.status, 403, "a plan's documents folder stays");
    assert.equal((await post('/api/ws/files/delete', { root: plan.root, path: `.atf/plans/${plan.id}/state.json` })).status, 403, "ATF's own files");
    assert.equal((await post('/api/ws/files/delete', { root: plan.root, path: `${docsRel}/calls/finance.md` })).status, 200, 'a document can go');
    const upDoc = await post('/api/ws/files/upload', { root: plan.root, dir: docsRel, name: 'notes.md', data: Buffer.from('# notes\n').toString('base64') });
    assert.equal(upDoc.status, 200, 'uploaded into the documents folder');
    assert.equal(fs.readFileSync(path.join(dir, docsRel, 'notes.md'), 'utf8'), '# notes\n');
    assert.equal((await post('/api/ws/files/upload', { root: plan.root, dir: `.atf/plans/${plan.id}`, name: 'x.md', data: 'eA==' })).status, 403, 'not next to the plan\'s own files');
    // download: the file as it is, as an attachment; only inside the project
    const dl = await fetch(`${base}/api/ws/files/download?root=${encodeURIComponent(plan.root)}&path=src/a.js`, { headers: H });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /attachment; filename="a.js"/);
    assert.equal(await dl.text(), 'x\n');
    assert.equal((await fetch(`${base}/api/ws/files/download?root=${encodeURIComponent(plan.root)}&path=../../etc/passwd`, { headers: H })).status, 403);
    // upload: into a folder; an existing file only replaced when asked; never outside, never .git / .atf
    const up = (b) => post('/api/ws/files/upload', { root: plan.root, ...b }).then((r) => r.json().then((j) => ({ status: r.status, ...j })));
    const data = Buffer.from('hello\n').toString('base64');
    assert.deepEqual(await up({ dir: 'src', name: 'b.txt', data }), { status: 200, ok: true, path: 'src/b.txt', size: 6, replaced: false });
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'b.txt'), 'utf8'), 'hello\n');
    assert.deepEqual(await up({ dir: 'src', name: 'b.txt', data: Buffer.from('new').toString('base64') }), { status: 200, ok: false, exists: true, path: 'src/b.txt' });
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'b.txt'), 'utf8'), 'hello\n', 'not replaced unasked');
    assert.equal((await up({ dir: 'src', name: 'b.txt', data: Buffer.from('new').toString('base64'), replace: true })).replaced, true);
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'b.txt'), 'utf8'), 'new');
    assert.equal((await up({ dir: 'src', name: '../c.txt', data })).status, 400, 'a name, not a path');
    assert.equal((await up({ dir: '../..', name: 'c.txt', data })).status, 403, 'not outside the project');
    assert.equal((await up({ dir: '.atf', name: 'c.txt', data })).status, 403, 'not into .atf');
    assert.ok(!fs.readdirSync(path.join(dir, 'src')).some((f) => f.includes('atf-upload')), 'nothing half-written left');
    // delete: a file or a folder of the project; not .atf, not the project, not a folder with
    // a repository in it, not through a link to elsewhere; dry: what it would delete
    const del = (p, extra = {}) => post('/api/ws/files/delete', { root: plan.root, path: p, ...extra }).then((r) => r.json().then((j) => ({ status: r.status, ...j })));
    assert.deepEqual(await del('src/b.txt'), { status: 200, ok: true, path: 'src/b.txt', dir: false, files: 1, tracked: 0 });
    assert.ok(!fs.existsSync(path.join(dir, 'src', 'b.txt')));
    fs.mkdirSync(path.join(dir, 'old', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'old', 'x.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'old', 'deep', 'y.txt'), 'y');
    assert.deepEqual(await del('old', { dry: true }), { status: 200, ok: true, path: 'old', dir: true, files: 2, tracked: 0 }, 'dry: counted, nothing deleted');
    assert.ok(fs.existsSync(path.join(dir, 'old', 'deep', 'y.txt')));
    assert.equal((await del('old')).files, 2);
    assert.ok(!fs.existsSync(path.join(dir, 'old')), 'the folder and what was in it');
    fs.mkdirSync(path.join(dir, 'wt', '.git'), { recursive: true });
    assert.equal((await del('wt')).status, 400, 'a repository or worktree: git removes it');
    assert.ok(fs.existsSync(path.join(dir, 'wt', '.git')));
    fs.rmSync(path.join(dir, 'wt'), { recursive: true });
    assert.equal((await del('')).status, 400, 'not the project itself');
    assert.equal((await del('.')).status, 403, 'not the project itself');
    assert.equal((await del('src/nope.txt')).status, 404);
    assert.equal((await del('../outside.txt')).status, 403);
    assert.equal((await del('.atf/config.toml')).status, 403);
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-elsewhere-'));
    fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'keep');
    fs.symlinkSync(elsewhere, path.join(dir, 'linked'));
    assert.equal((await del('linked/keep.txt')).status, 403, 'not through a folder linking elsewhere');
    assert.ok(fs.existsSync(path.join(elsewhere, 'keep.txt')));
    fs.unlinkSync(path.join(dir, 'linked'));
    fs.rmSync(elsewhere, { recursive: true });
    // a file's time (the viewer reads a shown file again when it changed); its images, raster only
    fs.writeFileSync(path.join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(dir, 'pic.svg'), '<svg/>');
    const st1 = await get(`/api/ws/files/stat?root=${encodeURIComponent(plan.root)}&path=pic.png`);
    assert.equal(typeof st1.mtime, 'number');
    const img = await fetch(`${base}/api/ws/files/image?root=${encodeURIComponent(plan.root)}&path=pic.png`, { headers: H });
    assert.deepEqual([img.status, img.headers.get('content-type'), img.headers.get('content-disposition')?.split(';')[0]], [200, 'image/png', 'inline']);
    fs.writeFileSync(path.join(dir, 'icon.ico'), Buffer.from([0, 0, 1, 0]));
    const ico = await fetch(`${base}/api/ws/files/image?root=${encodeURIComponent(plan.root)}&path=icon.ico`, { headers: H });
    assert.deepEqual([ico.status, ico.headers.get('content-type')], [200, 'image/x-icon'], 'the file viewer previews the other raster formats too');
    const bin = await get(`/api/file?root=${encodeURIComponent(plan.root)}&path=icon.ico`);
    assert.deepEqual([bin.binary, typeof bin.mtime], [true, 'number'], 'a binary image: its time, by which the preview is loaded again');
    assert.equal((await fetch(`${base}/api/ws/files/image?root=${encodeURIComponent(plan.root)}&path=pic.svg`, { headers: H })).status, 415, 'no SVG (it could run script)');
    assert.equal((await fetch(`${base}/api/ws/files/image?root=${encodeURIComponent(plan.root)}&path=../x.png`, { headers: H })).status, 403);
    // a folder outside projects (browse_anywhere, on by default): the same routes by absolute path
    const loose = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-loose-'));
    fs.mkdirSync(path.join(loose, 'sub'));
    fs.writeFileSync(path.join(loose, 'sub', 'notes.md'), '# notes\n');
    const F = `folder=${encodeURIComponent(loose)}`;
    assert.deepEqual((await get(`/api/ws/files/tree?${F}&dir=`)).entries.map((e) => [e.name, e.dir]), [['sub', true]]);
    assert.equal((await get(`/api/ws/files/file?${F}&path=sub/notes.md`)).text, '# notes\n');
    assert.ok((await get(`/api/ws/files/files?${F}`)).files.includes('sub/notes.md'), 'found by name (fd, git or a walk)');
    assert.equal((await post('/api/ws/files/upload', { folder: loose, dir: 'sub', name: 'up.txt', data: Buffer.from('u').toString('base64') })).status, 200);
    assert.equal(fs.readFileSync(path.join(loose, 'sub', 'up.txt'), 'utf8'), 'u');
    assert.equal((await post('/api/ws/files/delete', { folder: loose, path: 'sub/up.txt' })).status, 200);
    assert.equal((await fetch(`${base}/api/ws/files/tree?folder=relative/path&dir=`, { headers: H })).status, 400, 'an absolute path only');
    assert.equal((await fetch(`${base}/api/ws/files/file?${F}&path=../../etc/passwd`, { headers: H })).status, 403, 'inside the folder only');
    // switched off: no folder outside projects
    await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces', 'files', 'browse_anywhere'], value: false }] });
    assert.equal((await fetch(`${base}/api/ws/files/tree?${F}&dir=`, { headers: H })).status, 403);
    assert.equal((await get('/api/ws/files/places')).browse, false);
    await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces', 'files', 'browse_anywhere'], value: null }] });
    fs.rmSync(loose, { recursive: true });
    // ignored=1: what git ignores too, listed as such (never .git, .atf)
    fs.writeFileSync(path.join(dir, '.gitignore'), 'build/\n');
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build', 'out.js'), 'x\n');
    await new Promise((r) => setTimeout(r, 5100)); // past the route's 5 s cache
    const plain = await get(`/api/ws/files/files?root=${encodeURIComponent(plan.root)}`);
    const withIgn = await get(`/api/ws/files/files?root=${encodeURIComponent(plan.root)}&ignored=1`);
    if (fs.existsSync(path.join(dir, '.git'))) {
      assert.ok(!plain.files.includes('build/out.js'), 'ignored: not found by default');
      assert.ok(withIgn.files.includes('build/out.js') && withIgn.ignored.includes('build/out.js'), 'found with ignored=1, marked');
    } else assert.ok(withIgn.files.includes('build/out.js'), 'no git: a walk finds it');
    assert.ok(!withIgn.files.some((f) => (f.startsWith('.atf/') && !f.startsWith(`.atf/plans/${plan.id}/docs/`)) || f.startsWith('.git/')), 'never .git, nor .atf but for the plan documents');
    assert.ok(wsl.workspaces.find((w) => w.name === 'files').search, 'Files adds to the search');
    // Shells (built in, docs/shells-design.md): shows terminals itself; your layout kept per
    // user in atf-web's state folder, a save on an older version refused with the newer one
    assert.equal(wsl.workspaces.find((w) => w.name === 'shells')?.terminals, true, 'Shells shows terminals itself');
    assert.ok(!wsl.workspaces.find((w) => w.name === 'files').terminals);
    // Kubernetes (built in, docs/k8s-design.md): adds to the search; keeps the terminal panel
    const k8s = wsl.workspaces.find((w) => w.name === 'k8s');
    assert.ok(k8s?.search && !k8s.terminals, 'Kubernetes: in the search, the terminal panel stays');
    assert.ok(k8s.settings.some((x) => x.key === 'confirm_name' && x.default === '*prod*'));
    assert.deepEqual(await get('/api/ws/shells/layout'), { layout: { v: 1, seq: 0, spaces: [], agents: { ratio: {} } }, rev: 0 });
    const lay = { v: 1, seq: 3, spaces: [{ id: 's1', name: 'Work', tabs: [{ id: 't2', name: '', root: { id: 'p3', term: 'sh-abc123' } }] }], agents: { ratio: { 'x#p': 0.6 } } };
    const saved1 = await (await post('/api/ws/shells/layout', { layout: lay, rev: 0 })).json();
    assert.equal(saved1.ok, true);
    assert.equal(saved1.rev, 1);
    const stale = await (await post('/api/ws/shells/layout', { layout: { ...lay, spaces: [] }, rev: 0 })).json();
    assert.deepEqual([stale.ok, stale.conflict, stale.rev, stale.layout.spaces[0].name], [false, true, 1, 'Work'], 'another window saved first: the newer layout back');
    assert.equal((await post('/api/ws/shells/layout', { layout: { v: 1, spaces: [{ id: 's1', tabs: [{ id: 't1', root: { id: 'p1', dir: 'up' } }] }] }, rev: 1 })).status, 400, 'not a layout');
    assert.ok(fs.existsSync(path.join(dir, 'xdg-state', 'atf', 'web', 'ws', 'shells', 'human.json')), 'kept per user, in the state folder');
    assert.equal((await get('/api/ws/shells/layout')).layout.spaces[0].tabs[0].root.term, 'sh-abc123');
    // the guide's template (examples/workspaces/template) works as one of yours; switched off
    // (Settings › Workspaces: [web] workspaces_off), it and its routes are gone
    fs.cpSync(fileURLToPath(new URL('../examples/workspaces/template', import.meta.url)), path.join(wsDir, 'template'), { recursive: true });
    assert.ok((await get('/api/workspaces')).workspaces.some((w) => w.name === 'template' && w.search));
    const topEntries = await get(`/api/ws/template/top?root=${encodeURIComponent(plan.root)}`);
    assert.ok(topEntries.entries.includes('src'), JSON.stringify(topEntries));
    // its own settings: in the settings form (yours, a project's), checked; secrets resolved
    // on the server only (env:, file:); the page sees whether they are set
    const userForm = await get('/api/settings?scope=user');
    assert.deepEqual(userForm.settings.filter((s) => s.ws === 'template').map((s) => s.path.at(-1)), ['counts', 'sort', 'token']);
    assert.deepEqual((await get(`/api/settings?scope=project&root=${encodeURIComponent(plan.root)}`)).settings.filter((s) => s.ws === 'template').map((s) => s.path.at(-1)), ['label']);
    assert.deepEqual(await get('/api/ws-settings?name=template'), { settings: { counts: true, sort: 'title', token: false, label: null } });
    assert.notEqual((await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces', 'template', 'sort'], value: 'size' }] })).status, 200, 'a choice outside its choices');
    process.env.ATF_TEST_TOKEN = 's3cret';
    await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces', 'template', 'sort'], value: 'project' }, { path: ['web', 'workspaces', 'template', 'token'], value: 'env:ATF_TEST_TOKEN' }] });
    await post('/api/settings', { scope: 'project', root: plan.root, changes: [{ path: ['web', 'workspaces', 'template', 'label'], value: 'mine' }] });
    assert.deepEqual((await get(`/api/ws-settings?name=template&root=${encodeURIComponent(plan.root)}`)).settings, { counts: true, sort: 'project', token: true, label: 'mine' });
    assert.equal((await get(`/api/ws/template/top?root=${encodeURIComponent(plan.root)}`)).token, true, 'the server part has the secret');
    await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces', 'template', 'token'], value: 'plain-secret' }] });
    const masked = await get('/api/settings?scope=user');
    assert.equal(masked.data.web.workspaces.template.token, '••••••', 'a secret written in the file: not in the form');
    assert.ok(!JSON.stringify(await get('/api/ws-settings?name=template')).includes('plain-secret'));
    // a bad declaration: the workspace does not load, and says why
    fs.mkdirSync(path.join(wsDir, 'badset'));
    fs.writeFileSync(path.join(wsDir, 'badset', 'workspace.json'), JSON.stringify({ api: 1, settings: [{ key: 'x', type: 'colour' }] }));
    fs.writeFileSync(path.join(wsDir, 'badset', 'client.mjs'), 'export default () => {};\n');
    assert.match((await get('/api/workspaces')).errors.find((e) => e.name === 'badset')?.error ?? '', /type/);
    fs.rmSync(path.join(wsDir, 'badset'), { recursive: true });
    assert.equal((await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces_off'], value: ['template'] }] })).status, 200);
    assert.ok(!(await get('/api/workspaces')).workspaces.some((w) => w.name === 'template'), 'switched off: not listed');
    assert.ok((await get('/api/workspaces?all=1')).workspaces.find((w) => w.name === 'template')?.off, 'all=1 lists it, off');
    assert.equal((await fetch(`${base}/api/ws/template/top?root=${encodeURIComponent(plan.root)}`, { headers: H })).status, 404, 'its routes go too');
    assert.notEqual((await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces_off'], value: ['Bad Name'] }] })).status, 200);
    await post('/api/settings', { scope: 'user', changes: [{ path: ['web', 'workspaces_off'], value: null }] });
    // a workspace's own sessions (atf.sessions on the server): a program in the project, typed into
    fs.mkdirSync(path.join(wsDir, 'sess'));
    fs.writeFileSync(path.join(wsDir, 'sess', 'workspace.json'), JSON.stringify({ api: 1 }));
    fs.writeFileSync(path.join(wsDir, 'sess', 'client.mjs'), 'export default () => {};\n');
    fs.writeFileSync(
      path.join(wsDir, 'sess', 'server.mjs'),
      `export default (atf) => ({
  'POST start': (q, b) => atf.sessions.start(b),
  'POST input': (q, b) => atf.sessions.input(b.id, b.text, b.opts),
  'GET get': (q) => atf.sessions.get(q.id) ?? { none: true },
  'GET list': () => ({ list: atf.sessions.list() }),
  'POST remove': (q, b) => atf.sessions.remove(b.id),
});\n`,
    );
    const inShellId = (await (await post('/api/shell', { root: plan.root, plan: plan.id, cols: 80, rows: 24 })).json()).id;
    const st = await (await post('/api/ws/sess/start', { root: plan.root, name: 'echoer', argv: ['/bin/sh', '-c', 'cat > typed.txt'] })).json();
    assert.match(st.id ?? '', /^ws-/, JSON.stringify(st));
    assert.equal((await get(`/api/ws/sess/get?id=${st.id}`)).name, 'echoer');
    assert.equal((await post('/api/ws/sess/input', { id: st.id, text: 'hello', opts: { paste: false } })).status, 200);
    for (let i = 0; i < 50 && !/hello/.test(fs.readFileSync(path.join(dir, 'typed.txt'), { encoding: 'utf8', flag: 'a+' })); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(fs.readFileSync(path.join(dir, 'typed.txt'), 'utf8'), /^hello\r?\n/, 'typed and submitted');
    assert.ok((await get('/api/overview')).shells.some((x) => x.id === st.id && x.name === 'echoer'), 'listed with the shells');
    assert.deepEqual((await get('/api/ws/sess/list')).list.map((x) => x.id), [st.id]);
    assert.equal((await post('/api/ws/sess/input', { id: inShellId, text: 'x' })).status, 404, 'only into its own sessions');
    assert.notEqual((await post('/api/ws/sess/start', { root: plan.root, argv: ['sh'], dir: '../..' })).status, 200, 'not outside the project');
    assert.notEqual((await post('/api/ws/sess/start', { root: plan.root, argv: 'sh -c x' })).status, 200, 'argv: a list');
    // of no project (Kubernetes' logs and shells): in the home folder, not outside it
    const home = await (await post('/api/ws/sess/start', { root: null, name: 'homeless', argv: ['/bin/sh', '-c', 'sleep 30'] })).json();
    assert.match(home.id ?? '', /^ws-/, JSON.stringify(home));
    assert.equal((await get(`/api/ws/sess/get?id=${home.id}`)).cwd, os.homedir());
    assert.equal((await get('/api/overview')).shells.find((x) => x.id === home.id)?.name, 'homeless', 'listed with the shells');
    assert.equal((await post('/api/ws/sess/start', { root: null, argv: ['sh'], dir: '..' })).status, 403, 'not outside the home folder');
    await post('/api/ws/sess/remove', { id: home.id });
    await post('/api/ws/sess/remove', { id: st.id });
    assert.equal((await get(`/api/ws/sess/get?id=${st.id}`)).none, true);
    await post('/api/shell/close', { id: inShellId });
    fs.rmSync(path.join(wsDir, 'sess'), { recursive: true });
    // a shell in a folder of the project; not outside it
    const inSrc = await (await post('/api/shell', { root: plan.root, plan: plan.id, dir: 'src', cols: 80, rows: 24 })).json();
    assert.equal(inSrc.cwd, fs.realpathSync(path.join(dir, 'src')));
    await post('/api/shell/close', { id: inSrc.id });
    assert.notEqual((await post('/api/shell', { root: plan.root, plan: plan.id, dir: '../..' })).status, 200, 'not outside the project');

    // the search: closed plans' tasks and documents (open ones come with the overview)
    assert.deepEqual((await get('/api/search')).plans, [], 'no closed plans yet');
    run(['plan', 'update', '--doc', 'README.md']);
    assert.equal((await post('/api/action', { root: plan.root, plan: plan.id, action: 'close-plan', message: 'done for now' })).status, 200);
    const found = (await get('/api/search')).plans.find((x) => x.key === plan.key);
    assert.deepEqual(found.tasks.map((t) => t.id), ['T1', 'T2']);
    assert.deepEqual(found.docs, ['README.md', `.atf/plans/${plan.id}/docs/notes.md`], 'the one listed, and the documents folder\'s (uploaded above)');
    assert.notEqual(found.status, 'active');
  } finally {
    await w.close();
    try {
      call({ op: 'shutdown' });
    } catch {}
    restoreEnv(saved);
  }
});

test('atf-web stops ATF: the session daemon (its sessions, the sync) stops with the last atf-web; a daemon per config folder', async () => {
  const { dir, env } = sandbox();
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfl-')), 'sd.sock');
  const saved = { ...process.env };
  Object.assign(process.env, env, { ATF_SESSIOND_SOCKET: sock, ATF_SESSIONS_STATE_DIR: path.join(dir, 'sessions-state'), ATF_ACTOR: '', ATF_ROLE: '' });
  delete process.env.HERDR_ENV;
  const { startWebServer } = await import('../adapters/web/server.mjs');
  const { call, daemonUp } = await import('../src/sessions.mjs');
  const { socketPath, codeSig } = await import('../src/sessiond.mjs');
  let a, b;
  try {
    // a socket per config folder: a test setup's own daemon, never yours
    delete process.env.ATF_SESSIOND_SOCKET;
    const home = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(os.homedir(), '.config');
    const yours = socketPath();
    process.env.XDG_CONFIG_HOME = home;
    assert.equal(path.basename(yours), 'sessiond.sock', 'yours as before');
    assert.match(path.basename(socketPath()), /^sessiond-[0-9a-f]{10}\.sock$/, "another config folder's own");
    assert.notEqual(socketPath(), yours);
    process.env.ATF_SESSIOND_SOCKET = sock;
    // two atf-webs of one instance: the daemon knows both, its code is this checkout's
    const asked = [];
    a = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150, control: (what, o) => asked.push([what, o.webOnly]) });
    b = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150 });
    // atf-web stop | restart [--web-only]: asked of the running one (the command does it), told whether the daemon is older
    const ask = (w, what, body) => fetch(`http://127.0.0.1:${w.port}/api/${what}`, { method: 'POST', headers: { cookie: 'atf_token=tok', 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json().then((j) => ({ status: r.status, ...j })));
    const rr = await ask(a, 'restart', { webOnly: true });
    assert.deepEqual([rr.ok, rr.what, rr.webOnly, rr.daemonStale], [true, 'restart', true, false]);
    assert.equal((await ask(b, 'stop', {})).status, 404, 'not started as the command: nothing to restart');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(asked, [['restart', true]]);
    const hi = call({ op: 'hello' });
    assert.equal(hi.code, codeSig());
    assert.equal(hi.webs.length, 2);
    call({ op: 'create', id: 's1', name: 'sh', argv: ['sh', '-c', 'sleep 30'], cwd: dir, env: {}, meta: {} });
    // only atf-web (--web-only): the daemon and its sessions go on
    const c = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150 });
    assert.equal(call({ op: 'hello' }).webs.length, 3);
    await c.close({ keepDaemon: true });
    assert.equal(call({ op: 'hello' }).sessions, 1);
    // the first stops: the daemon runs on for the other
    const ra = await a.close();
    a = null;
    assert.equal(ra.kept, true);
    assert.ok(daemonUp(), 'still there for the other atf-web');
    // the last stops: the daemon with it, its sessions ended
    const rb = await b.close();
    b = null;
    assert.deepEqual([rb.kept, rb.ended], [false, 1]);
    for (const t0 = Date.now(); daemonUp() && Date.now() - t0 < 3000; ) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!daemonUp(), 'the daemon stopped');
  } finally {
    await a?.close();
    await b?.close();
    try {
      call({ op: 'shutdown' });
    } catch {}
    restoreEnv(saved);
  }
});

test('atf-web: herdr’s agents count as running; their panes are mirrored and typed into', async () => {
  const { inputOf, frameOf } = await import('../adapters/web/herdr.mjs');
  assert.deepEqual(inputOf('ab\r\x1b[A\x03x'), [{ text: 'ab' }, { keys: ['enter', 'up', 'ctrl+c'] }, { text: 'x' }]);
  assert.deepEqual(inputOf('\x1b[200~two\nlines\x1b[201~'), [{ text: 'two\nlines' }], 'a paste as one');
  assert.deepEqual(inputOf('\x1bb\x1b[3~'), [{ keys: ['alt+b'] }], 'keys herdr has no name for are dropped');
  assert.match(frameOf('a\nb\n', 5), /\x1b\[1;1H\x1b\[0ma\x1b\[0m\x1b\[K\x1b\[2;1H/);
  assert.ok(frameOf('a\nb\nprompt', 2).includes('prompt') && !frameOf('a\nb\nprompt', 2).includes('\x1b[0ma\x1b'), 'more lines than rows: the last ones');
  assert.ok(!frameOf('a\nb', 2).includes('\x1b[J'), 'a full screen: nothing cleared after its last row');
  assert.ok(frameOf('a\nb', 5).endsWith('\x1b[5;1H'), 'the cursor ends at the start of the bottom row (typing never scrolls sideways)');

  const { dir, env, run } = sandbox(); // coordinator "lead"
  run(['add', 'api']);
  // a fake herdr: the coordinator "lead" runs in pane w1:p1, in the project's folder
  const hdir = fs.mkdtempSync(path.join('/tmp', 'atfh-'));
  const hsock = path.join(hdir, 'h.sock');
  let screen = 'hello\nworld';
  const inputs = [];
  const net = await import('node:net');
  const fake = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const { method, params } = JSON.parse(buf.slice(0, i));
      const result =
        method === 'agent.list' ? { agents: [{ name: 'lead', pane_id: 'w1:p1', workspace_id: 'w1', agent: 'pi', agent_status: 'idle', cwd: fs.realpathSync(dir) }] }
        : method === 'pane.layout' ? { layout: { panes: [{ pane_id: 'w1:p1', rect: { width: 40, height: 5 } }] } }
        : method === 'pane.get' ? { pane: { pane_id: 'w1:p1', scroll: { viewport_rows: 5 } } }
        : method === 'pane.read' ? { read: { pane_id: 'w1:p1', text: screen, revision: 0 } }
        : method === 'pane.send_input' ? (inputs.push(params), params.text && (screen += `\n${params.text}`), { type: 'ok' })
        : null;
      c.end(JSON.stringify(result ? { id: '1', result } : { id: '1', error: { code: 'unknown', message: method } }) + '\n');
    });
  });
  await new Promise((res) => fake.listen(hsock, res));
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfw-')), 'sd.sock');
  const saved = { ...process.env };
  Object.assign(process.env, env, { ATF_SESSIOND_SOCKET: sock, ATF_SESSIONS_STATE_DIR: path.join(dir, 'sessions-state'), ATF_ACTOR: '', ATF_ROLE: '' });
  const { startWebServer } = await import('../adapters/web/server.mjs');
  const { call } = await import('../src/sessions.mjs');
  const w = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150, herdr: hsock });
  const base = `http://127.0.0.1:${w.port}`;
  const H = { cookie: 'atf_token=tok' };
  const get = async (p) => (await fetch(base + p, { headers: H })).json();
  const until = async (f, ms = 5000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) {
      const v = await f();
      if (v) return v;
    }
    return null;
  };
  try {
    const plan = await until(async () => {
      const p = (await get('/api/overview')).projects.find((x) => x.dir === fs.realpathSync(dir))?.plans[0];
      return p?.coordinator?.live ? p : null;
    });
    assert.ok(plan, 'the coordinator in herdr counts as running');
    assert.ok(!plan.attention.mine.some((i) => i.kind === 'no-coordinator'));
    const a = plan.agents.find((x) => x.handle === 'herdr:w1:p1');
    assert.equal(a?.role, 'coordinator');
    assert.equal(a.herdr, true);

    await until(() => w.relay().ready);
    const ws = new WebSocket(`ws://127.0.0.1:${w.port}/ws`, { headers: { ...H, origin: base } });
    const msgs = [];
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
    ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
    ws.send(JSON.stringify({ op: 'attach', id: 'herdr:w1:p1' }));
    const first = await until(() => msgs.find((m) => m.ev === 'replay'));
    assert.equal(first.mirror, 'herdr');
    assert.deepEqual([first.cols, first.rows], [40, 5], 'at herdr’s size');
    assert.match(first.data, /hello/);
    ws.send(JSON.stringify({ op: 'input', id: 'herdr:w1:p1', data: 'yes\r' }));
    const next = await until(() => msgs.find((m) => m.ev === 'screen' && /yes/.test(m.data)));
    assert.ok(next, 'the typed text shows');
    assert.deepEqual(inputs, [{ pane_id: 'w1:p1', text: 'yes' }, { pane_id: 'w1:p1', keys: ['enter'] }]);
    ws.close();
  } finally {
    await w.close();
    fake.close();
    try {
      call({ op: 'shutdown' });
    } catch {}
    restoreEnv(saved);
  }
});

test('atf-web: live runs, changes without .atf, the file viewer stays in the project, notification texts', async () => {
  const { dir, env, run } = sandbox(); // coordinator "lead"
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' }).toString();
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'app.js'), 'one\n');
  git('add', '-A'); // .atf/ included: a project that keeps it in git
  git('commit', '-qm', 'base');
  const sub = { ATF_ACTOR: 'be', ATF_ROLE: 'subagent' };
  run(['add', 'api', '--assign', 'be', '--reviewer', 'human']);
  run(['start', 'T1'], sub);
  fs.writeFileSync(path.join(dir, 'app.js'), 'one\ntwo\n');
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const log = path.join(root, 'plans', planId, 'live', 'runs', 'T1-tests.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, '[INFO] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0\nERROR boom\n');
  run(['artifact', 'T1', log, '--kind', 'tests'], sub);
  run(['review', 'T1', '-m', 'ready'], sub);
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'outside\n');
  fs.symlinkSync('/etc/hosts', path.join(dir, 'hosts-link'));

  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfw-')), 'sd.sock');
  const saved = { ...process.env };
  Object.assign(process.env, env, { ATF_SESSIOND_SOCKET: sock, ATF_SESSIONS_STATE_DIR: path.join(dir, 'sessions-state'), ATF_ACTOR: '', ATF_ROLE: '' });
  delete process.env.HERDR_ENV;
  const { startWebServer } = await import('../adapters/web/server.mjs');
  const { call } = await import('../src/sessions.mjs');
  const w = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150 });
  const base = `http://127.0.0.1:${w.port}`;
  const get = async (p) => {
    const r = await fetch(base + p, { headers: { cookie: 'atf_token=tok' } });
    return { status: r.status, body: await r.json() };
  };
  try {
    const plan = (await get('/api/overview')).body.projects.find((p) => p.dir === fs.realpathSync(dir)).plans[0];
    const R = `root=${encodeURIComponent(plan.root)}&plan=${plan.id}`;
    // what a notification says, and its identity (src/notify.mjs, as herdr's)
    const review = plan.attention.mine.find((i) => i.kind === 'your-review');
    assert.equal(review.text, 'T1 waits for your review (api)');
    assert.match(review.nkey, /\|your-review\|T1\|/);
    // the cockpit's glance at a task in flight: its run, the kind's compact view
    assert.equal(plan.glance.T1.kind, 'tests');
    assert.ok(Array.isArray(plan.glance.T1.lines));
    assert.deepEqual(plan.health, {}, 'nothing in progress without an agent');
    // the overview carries what the panels show; a task in full comes with its page
    assert.equal(plan.st.tasks.T1.history, undefined, 'no history in the overview');
    assert.ok(plan.st.tasks.T1.history_total > 0);
    const full = (await get(`/api/task?${R}&task=T1`)).body;
    assert.ok(full.history.length > 0 && full.artifacts.length === 0, 'history; runs are read through /api/live');
    // a refresh of some plans: the others are the page's ({key, same})
    const part = (await get(`/api/overview?only=${encodeURIComponent('nothing#here')}`)).body.projects.find((p) => p.dir === fs.realpathSync(dir)).plans[0];
    assert.deepEqual(part, { key: plan.key, root: plan.root, id: plan.id, open: true, same: true });
    // a plan the page has: only the tasks changed since its version
    run(['add', 'another task']);
    const since = (await get(`/api/overview?only=${encodeURIComponent(`${plan.key}\t${plan.st.last_seq}`)}`)).body.projects.find((p) => p.dir === fs.realpathSync(dir)).plans[0];
    assert.equal(since.delta, plan.st.last_seq);
    assert.deepEqual(Object.keys(since.st.tasks), ['T2'], 'T1 did not change: not sent again');
    assert.deepEqual(since.st.order, ['T1', 'T2']);
    const unknown = (await get(`/api/overview?only=${encodeURIComponent(`${plan.key}\t999999`)}`)).body.projects.find((p) => p.dir === fs.realpathSync(dir)).plans[0];
    assert.equal(unknown.delta, undefined, 'a version not kept: the whole plan');
    assert.deepEqual(Object.keys(unknown.st.tasks), ['T1', 'T2']);

    // live: the task's recorded runs; a run's output; only the task's own files
    const live = (await get(`/api/live?${R}&task=T1`)).body;
    assert.equal(live.runs.length, 1);
    assert.equal(live.runs[0].kind, 'tests');
    const out = (await get(`/api/live/run?${R}&task=T1&ref=${encodeURIComponent(live.runs[0].ref)}`)).body;
    assert.match(out.raw, /ERROR boom/);
    assert.equal((await get(`/api/live/run?${R}&task=T1&ref=${encodeURIComponent('/etc/hosts')}`)).status, 404, 'not a run of the task');

    // changes: the task's files, ATF's own bookkeeping left out
    const ch = (await get(`/api/changes?${R}`)).body;
    const files = ch.tasks.T1.sets.flatMap((s) => s.files.map((f) => f.project));
    assert.deepEqual(files, ['app.js'], `only the task's files: ${files}`);
    assert.match((await get(`/api/diff?${R}&task=T1&file=app.js`)).body.text, /\+two/);

    // the file viewer: inside the project only (.. and symlinks out are refused)
    const f = (await get(`/api/file?root=${encodeURIComponent(plan.root)}&path=app.js`)).body;
    assert.deepEqual([f.path, f.text, f.binary], ['app.js', 'one\ntwo\n', false]);
    assert.equal((await get(`/api/file?root=${encodeURIComponent(plan.root)}&path=hosts-link`)).status, 403, 'a symlink out of the project');
    assert.equal((await get(`/api/file?root=${encodeURIComponent(plan.root)}&path=${encodeURIComponent('../' + path.basename(dir) + '/../')}`)).status, 403);
    assert.equal((await get(`/api/file?root=${encodeURIComponent('/etc')}&path=hosts`)).status, 404, 'only known projects');
    // vendored viewer libraries are served
    for (const v of ['vendor/marked/marked.esm.js', 'vendor/highlight/highlight.min.js', 'viewer.js']) assert.equal((await fetch(`${base}/${v}`, { headers: { cookie: 'atf_token=tok' } })).status, 200, v);
  } finally {
    await w.close();
    try {
      call({ op: 'shutdown' });
    } catch {}
    restoreEnv(saved);
  }
});

test('every command of the package runs on its own (npm link: a #!/usr/bin/env node first line)', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const [name, file] of Object.entries(pkg.bin)) {
    const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.ok(text.startsWith('#!/usr/bin/env node\n'), `${name} (${file}) starts with #!/usr/bin/env node`);
  }
});

test('a growing plan log: read from where the last read ended, folded incrementally (atf-web, its supervisor)', async () => {
  const { foldMore } = await import('../src/core.mjs');
  const { readEventsFrom, readEvents, eventsPath, listPlanIds, withDocuments } = await import('../src/store.mjs');
  const { planCache } = await import('../src/plancache.mjs');
  const { superviseOnce } = await import('../src/supervisor.mjs');
  const { dir, run } = sandbox();
  const root = path.join(dir, '.atf');
  const id = listPlanIds(root)[0];
  const file = eventsPath(root, id);
  const cache = planCache();
  const same = (st) => assert.deepEqual(JSON.parse(JSON.stringify(st)), JSON.parse(JSON.stringify(withDocuments(root, id, fold(readEvents(root, id))))));
  // an assignee that has written nothing yet (derive() lists it), then writes: as a full fold
  run(['add', 'one']);
  run(['add', 'two', '--parent', 'T1']);
  run(['assign', 'T2', 'w1']);
  const st = cache.get(root, id).st;
  same(st);
  assert.equal(st.actors.w1.inferred, true);
  run(['start', 'T2'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  run(['note', 'T2', '-m', 'hello'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  assert.equal(cache.get(root, id).st, st, 'updated in place');
  same(st);
  assert.equal(st.actors.w1.inferred, undefined);
  run(['done', 'T2', '-m', 'ok'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  same(cache.get(root, id).st);

  // a line still being written is left for the next read; a whole last event is taken
  const at = fs.statSync(file).size;
  const line = JSON.stringify({ v: 1, seq: 999, ts: '2026-01-01T00:00:00Z', plan: id, type: 'plan.note', actor: { id: 'lead' }, data: { message: 'x' } });
  fs.appendFileSync(file, line.slice(0, 20));
  let r = readEventsFrom(root, id, at);
  assert.deepEqual([r.events.length, r.offset], [0, at]);
  fs.appendFileSync(file, line.slice(20));
  r = readEventsFrom(root, id, at);
  assert.deepEqual([r.events.length, r.offset], [1, at + line.length], 'complete, no newline yet');
  fs.appendFileSync(file, '\n');
  same(cache.get(root, id).st);
  // a log written anew (another file in its place): read again from the start
  const text = fs.readFileSync(file, 'utf8');
  fs.rmSync(file);
  fs.writeFileSync(file, text.split('\n').slice(0, 3).join('\n') + '\n');
  assert.equal(readEventsFrom(root, id, r.offset, r.ino).reset, true);
  same(cache.get(root, id).st);

  // foldMore: event by event, the same state as fold
  const evs = readEvents(root, id);
  const inc = fold([]);
  for (const e of evs) foldMore(inc, [e]);
  assert.deepEqual(JSON.parse(JSON.stringify(inc)), JSON.parse(JSON.stringify(fold(evs))));

  // the supervisor reads only what was appended, with a list of sessions it is given
  const B = { sessions: () => assert.fail('asks the daemon'), stateDir: () => path.join(dir, 'state'), local: () => true, agents: () => new Map(), find: () => null };
  fs.mkdirSync(B.stateDir(), { recursive: true });
  const seen = new Map();
  superviseOnce(B, seen, { sessions: [{ meta: { root } }], load: (rt, p) => cache.get(rt, p).st });
  assert.equal(seen.get(`${root}#${id}`).offset, fs.statSync(file).size);
});

test('permission requests through ATF: for the human or the coordinator first; the first answer counts', async () => {
  const { askPermission, waitPermission, permissionRoute } = await import('../src/permissions.mjs');
  const { humanAction } = await import('../src/actions.mjs');
  const { attentionFor, driverInbox, pendingPermissions } = await import('../src/core.mjs');
  const { loadPlan, listPlanIds } = await import('../src/store.mjs');
  const { permissionsVia } = await import('../adapters/copilot/live.mjs');
  const until = async (f, ms = 5000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) if (f()) return true;
    return false;
  };
  const { dir, env, run, runFail } = sandbox();
  const root = path.join(dir, '.atf');
  const plan = listPlanIds(root)[0];
  run(['add', 'one']);
  run(['assign', 'T1', 'w1']);
  run(['start', 'T1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    assert.equal(permissionRoute(root), 'human', 'the default');
    // for the human: in their inbox, not the coordinator's; the human allows it
    const req = { kind: 'shell', fullCommandText: 'mvn verify', intention: 'run the tests', commands: [{ identifier: 'mvn', readOnly: false }] };
    const id = askPermission({ root, plan, actor: 'w1', task: 'T1', req });
    let st = loadPlan(root, plan);
    assert.deepEqual(driverInbox(st).filter((i) => i.kind === 'permission').map((i) => [i.for, i.actor, i.task, i.message, i.intention]), [['human', 'w1', 'T1', '$ mvn verify', 'run the tests']]);
    assert.ok(!attentionFor(st, 'lead', 'coordinator').some((a) => a.reason === 'permission'));
    assert.match(runFail(['permission', 'allow', id]).error, /for the human/, 'the coordinator does not answer the human’s');
    const waiting = waitPermission(root, plan, id, { everyMs: 50 });
    assert.equal(humanAction(root, plan, 'allow', { id }).ok, true);
    assert.equal((await waiting).status, 'allowed');
    assert.equal(humanAction(root, plan, 'deny', { id }).ok, false, 'answered once');
    assert.equal(pendingPermissions(loadPlan(root, plan)).length, 0);

    // the coordinator first: it is woken for it, passes it on, or decides
    fs.appendFileSync(path.join(root, 'config.toml'), '\n[approvals]\nroute = "coordinator"\n');
    assert.equal(permissionRoute(root), 'coordinator');
    const id2 = askPermission({ root, plan, actor: 'w1', task: 'T1', req, forWhom: 'coordinator' });
    st = loadPlan(root, plan);
    assert.deepEqual(attentionFor(st, 'lead', 'coordinator').filter((a) => a.reason === 'permission'), [{ task: 'T1', reason: 'permission', permission: id2 }]);
    assert.match(execFileSync('node', [ATF, 'wait'], { cwd: dir, env: { ...env, NO_COLOR: '1' } }).toString(), new RegExp(`${id2} permission  w1 on T1 asks to run: \\$ mvn verify`));
    assert.match(runFail(['permission', 'deny', id2]).error, /why not/);
    run(['permission', 'human', id2, '-m', 'touches the shared DB']);
    st = loadPlan(root, plan);
    assert.equal(st.permissions[id2].for, 'human');
    assert.ok(!attentionFor(st, 'lead', 'coordinator').some((a) => a.reason === 'permission'));
    assert.equal(humanAction(root, plan, 'deny', { id: id2, message: 'not on the shared DB' }).ok, true);
    assert.equal(loadPlan(root, plan).permissions[id2].status, 'denied');
    const id3 = askPermission({ root, plan, actor: 'w1', task: 'T1', req: { kind: 'write', fileName: 'a.txt' }, forWhom: 'coordinator' });
    assert.equal(run(['permission', 'allow', id3]).ok, true);
    assert.equal(loadPlan(root, plan).permissions[id3].answered_by, 'lead');

    // Copilot's side (adapters/copilot/live.mjs), with a fake session
    const fake = () => {
      const h = {};
      return { on: (t, f) => (h[t] = f), emit: (t, data) => h[t]?.({ data }) };
    };
    const where = () => ({ root, plan, actor: 'w1', role: 'subagent' });
    const via = permissionsVia(where);
    const s1 = fake();
    via.attach(s1);
    // answered through ATF: Copilot gets it
    const p1 = via.onPermissionRequest(req, { requestId: 'r1' });
    await until(() => pendingPermissions(loadPlan(root, plan)).length === 1);
    const [q1] = pendingPermissions(loadPlan(root, plan));
    assert.equal(q1.for, 'coordinator', 'the route');
    run(['permission', 'deny', q1.id, '-m', 'no']);
    assert.deepEqual(await p1, { kind: 'reject', feedback: 'no' });
    // answered in the terminal first: ATF's request closes with it
    const p2 = via.onPermissionRequest(req, { requestId: 'r2' });
    await until(() => pendingPermissions(loadPlan(root, plan)).length === 1);
    s1.emit('permission.completed', { requestId: 'r2', result: { kind: 'approved' }, decisionSource: 'human_response' });
    assert.deepEqual(await p2, { kind: 'approved' }, 'what the terminal answered')
    const q2 = Object.values(loadPlan(root, plan).permissions).at(-1);
    assert.deepEqual([q2.status, q2.source], ['allowed', 'terminal']);
    // route terminal: no handler at all (Copilot's prompt only)
    fs.appendFileSync(path.join(root, 'config.toml'), '');
    fs.writeFileSync(path.join(root, 'config.toml'), fs.readFileSync(path.join(root, 'config.toml'), 'utf8').replace('route = "coordinator"', 'route = "terminal"'));
    assert.equal(permissionsVia(where), null);
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  }
});

test('board: messages as Markdown (lists, code, line breaks kept), never wider than the pane', async () => {
  const { mdRows } = await import('../adapters/herdr/lib/md.mjs');
  const text = 'Done: the parser.\nSecond line stays.\n\n- one **bold**\n- two `code`\n\n```js\nconst x = 1;\n```\n\n' + 'a long word '.repeat(20);
  const rows = mdRows(text, 30, { indent: '  ', style: 'yellow' });
  const lines = rows.map((r) => r.map(([t]) => t).join(''));
  assert.equal(lines[0].trim(), 'Done: the parser.');
  assert.equal(lines[1].trim(), 'Second line stays.');
  assert.ok(lines.some((l) => l.includes('• one bold')), 'a list item, the marks gone');
  assert.ok(!lines.some((l) => /\*\*|```/.test(l)), 'no Markdown marks left');
  assert.ok(lines.some((l) => l.includes('const x = 1;')));
  const { strWidth } = await import('../adapters/herdr/lib/md/term.mjs');
  for (const l of lines) assert.ok(strWidth(l) <= 30, `wider than 30: ${JSON.stringify(l)}`);
  assert.ok(rows.every((r) => r.slice(1).every(([, s]) => s.startsWith('yellow'))), 'the message colour under the segments');
});

test('a coordinator ATF started for a new plan: the plan it creates is in its harness (ATF_AGENT_KIND)', () => {
  const { dir, run } = sandbox();
  const harnessOf = (id) => JSON.parse(fs.readFileSync(path.join(dir, '.atf', 'plans', id, 'events.jsonl'), 'utf8').split('\n')[0]).data.harness ?? null;
  assert.deepEqual(harnessOf(run(['plan', 'new', 'Copilot plan'], { ATF_AGENT_KIND: 'copilot' }).plan), { kind: 'copilot', coordinator: {}, agent: {} });
  assert.equal(harnessOf(run(['plan', 'new', 'Its own'], { ATF_AGENT_KIND: 'copilot', ATF_ROLE: 'subagent' }).plan), null, 'only a coordinator');
  assert.equal(harnessOf(run(['plan', 'new', 'Pi plan', '--harness', 'pi'], { ATF_AGENT_KIND: 'copilot' }).plan).kind, 'pi', '--harness wins');
  assert.equal(harnessOf(run(['plan', 'new', 'Unknown'], { ATF_AGENT_KIND: 'nope' }).plan), null);
});

test('permission requests: allow for the session (what it names: npm commands, file changes, an MCP tool)', async () => {
  const { askPermission, waitPermission, sessionScope } = await import('../src/permissions.mjs');
  const { humanAction } = await import('../src/actions.mjs');
  const { driverInbox, pendingPermissions } = await import('../src/core.mjs');
  const { loadPlan, listPlanIds } = await import('../src/store.mjs');
  const { sessionApproval } = await import('../adapters/copilot/live.mjs');
  const { dir, run, runFail } = sandbox();
  const root = path.join(dir, '.atf');
  const plan = listPlanIds(root)[0];
  const shell = { kind: 'shell', fullCommandText: 'npm install && npm test', canOfferSessionApproval: true, commands: [{ identifier: 'npm', readOnly: false }, { identifier: 'npm', readOnly: false }] };
  assert.equal(sessionScope(shell), 'npm commands');
  assert.equal(sessionScope({ kind: 'write', fileName: 'a' }), 'all file changes');
  assert.equal(sessionScope({ kind: 'url', url: 'https://example.org' }), null, 'not for URLs');
  assert.equal(sessionScope({ ...shell, canOfferSessionApproval: false }), null, 'not where Copilot offers none');
  assert.deepEqual(sessionApproval(shell), { kind: 'approve-for-session', approval: { kind: 'commands', commandIdentifiers: ['npm'] } });
  assert.deepEqual(sessionApproval({ kind: 'write' }), { kind: 'approve-for-session', approval: { kind: 'write' } });
  assert.equal(sessionApproval({ kind: 'url', url: 'x' }), null);

  const id = askPermission({ root, plan, actor: 'w1', req: shell });
  assert.equal(driverInbox(loadPlan(root, plan)).find((i) => i.permission === id).session, 'npm commands');
  const r = humanAction(root, plan, 'allow', { id, session: true });
  assert.ok(r.ok, r.message);
  assert.deepEqual(await waitPermission(root, plan, id), { status: 'allowed', session: true, message: null, by: 'human', source: 'atf' });
  // not offered: refused, the request stays open; allowed once instead
  const url = askPermission({ root, plan, actor: 'w1', req: { kind: 'url', url: 'https://example.org' } });
  assert.match(runFail(['permission', 'allow', url, '--session'], { ATF_ACTOR: 'human', ATF_ROLE: '' }).error, /cannot be allowed for the session/);
  assert.ok(pendingPermissions(loadPlan(root, plan)).some((p) => p.id === url));
  run(['permission', 'allow', url], { ATF_ACTOR: 'human', ATF_ROLE: '' });
  assert.equal((await waitPermission(root, plan, url)).session, false);
});

test('permission requests from opencode: its request described; where an agent or a new plan\'s coordinator asks from', async () => {
  const { requestOf } = await import('../adapters/opencode/atf.mjs');
  const { describeRequest, harnessWhere } = await import('../src/permissions.mjs');
  const bash = requestOf({ id: 'per_1', sessionID: 's', permission: 'bash', patterns: ['npm install'], always: ['npm *'], metadata: { command: 'npm install', description: 'install deps' } });
  assert.deepEqual(describeRequest(bash), { kind: 'shell', text: '$ npm install', intention: 'install deps', read_only: false, session: 'npm *' });
  assert.equal(describeRequest(requestOf({ permission: 'edit', patterns: ['src/a.js'], always: ['*'], metadata: { filepath: '/p/src/a.js' } })).text, 'write /p/src/a.js');
  assert.equal(describeRequest(requestOf({ permission: 'webfetch', patterns: ['https://example.org'], always: [] })).session, null, 'nothing to allow always');
  assert.equal(describeRequest(requestOf({ permission: 'external_directory', patterns: ['/etc/*'], always: ['/etc/*'] })).text, 'external_directory: /etc/*');

  const { dir, run } = sandbox();
  const root = path.join(dir, '.atf');
  assert.equal(harnessWhere({ ATF_DIR: root, ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' }), null, 'an agent needs its plan');
  const since = Date.now();
  const self = harnessWhere({ ATF_DIR: root, ATF_ACTOR: 'hannibal', ATF_ROLE: 'coordinator' }, since);
  assert.equal(self.coordinator, true);
  assert.equal(self.where().plan, null, 'no plan yet');
  run(['plan', 'new', 'Someone else\'s'], { ATF_ACTOR: 'other' });
  const mine = run(['plan', 'new', 'Mine'], { ATF_ACTOR: 'hannibal' }).plan;
  assert.deepEqual(self.where(), { root, plan: mine, actor: 'hannibal', role: 'coordinator' });
});

test('plan level (docs/team-plans.md): questions with ids, answered on their own; the team\'s tasks; links both ways', () => {
  const { run, runFail } = sandbox();
  run(['add', 'Cancel an order', '--assign', 'tom']);
  run(['add', 'Refunds']);
  // a task's question promoted: asked at the plan level, linked to where it came from
  const q1 = run(['question', 'ask', 'Does a partial cancellation refund the fees?', '--link', 'raised-by:T1']).question;
  assert.equal(q1.id, 'Q1');
  assert.equal(q1.for, null, "nobody's until someone takes it up");
  assert.deepEqual(q1.links, [{ rel: 'raised-by', to: 'T1' }]);
  run(['question', 'ask', 'Which provider API for refunds?']);
  // nobody's: not in anyone's inbox; for a person: in theirs
  let inbox = run(['inbox']);
  assert.ok(!inbox.some((i) => i.kind === 'plan-question'));
  run(['question', 'for', 'q1', 'greg']);
  inbox = run(['inbox']);
  assert.deepEqual(inbox.filter((i) => i.kind === 'plan-question').map((i) => [i.question, i.for]), [['Q1', 'greg']]);

  // a task waits on the question, and can go on once it is answered
  run(['start', 'T1'], { ATF_ACTOR: 'tom', ATF_ROLE: 'subagent' });
  run(['block', 'T1', '-m', 'needs the fee rule', '--on', 'Q1']);
  let t1 = run(['show', 'T1']);
  assert.deepEqual(t1.blocked_on, ['Q1']);
  assert.equal(t1.can_resume, false);
  assert.ok(runFail(['block', 'T2', '-m', 'x', '--on', 'Q9']).error.includes('unknown task or question'));
  const ans = run(['question', 'answer', 'Q1', 'No: fees are kept'], { ATF_ACTOR: 'human', ATF_ROLE: 'human' });
  assert.equal(ans.question.status, 'answered');
  assert.equal(ans.question.answer.actor, 'human');
  assert.deepEqual(ans.unblocks, ['T1']);
  t1 = run(['show', 'T1']);
  assert.equal(t1.can_resume, true);
  assert.deepEqual(t1.linked_from, [{ rel: 'raised-by', from: 'Q1' }], 'links are shown both ways');
  // the other question stays open; one answer settles one question only
  assert.deepEqual(run(['question', 'list']).map((q) => q.id), ['Q2']);
  assert.ok(runFail(['question', 'answer', 'Q1', 'again']).error.includes('already answered'));
  // the coordinator is told, and restarts the task
  const w = run(['wait', '--timeout', '500']);
  assert.ok(w.attention.some((a) => a.task === 'T1' && a.reason === 'unblocked'));
  assert.ok(w.events.some((e) => e.type === 'question.answered'));

  // the team's tasks: never dispatched or picked while nobody's
  run(['add', 'Clarify the fee rules with finance', '--team', '--link', 'raised-by:Q2']);
  assert.equal(run(['show', 'T3']).team, true);
  assert.ok(!run(['wait', '--timeout', '500']).attention.some((a) => a.task === 'T3'), 'not dispatched');
  run(['next'], { ATF_ACTOR: 'w9', ATF_ROLE: 'subagent' });
  assert.equal(run(['show', 'T3']).status, 'todo', 'not picked by atf next');
  assert.deepEqual(run(['list', '--team']).map((t) => t.id), ['T3']);
  assert.deepEqual(run(['question', 'show', 'Q2']).linked_from, [{ rel: 'raised-by', from: 'T3' }]);
  // links: checked, replaced, cleared
  assert.ok(runFail(['add', 'x', '--link', 'causes:T1']).error.includes('rel one of'));
  assert.ok(runFail(['add', 'x', '--link', 'relates:T99']).error.includes('no task or question'));
  run(['edit', 'T3', '--link', 'relates:T2']);
  assert.deepEqual(run(['show', 'T3']).links, [{ rel: 'relates', to: 'T2' }]);
  run(['edit', 'T3', '--link', '-']);
  assert.deepEqual(run(['show', 'T3']).links, []);
  // an agent asks its coordinator, not the team
  assert.ok(runFail(['question', 'ask', 'hm'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' }).error.includes('coordinator'));
  // dropped and reopened
  run(['question', 'drop', 'Q2', '-m', 'we use the existing API']);
  assert.equal(run(['question', 'show', 'Q2']).status, 'dropped');
  run(['question', 'reopen', 'Q2']);
  assert.equal(run(['question', 'show', 'Q2']).status, 'open');
});

test('plan questions on the board: yours under Needs you, answered there; someone else\'s not', async () => {
  const { dir, run } = sandbox();
  const { humanAction } = await import('../src/actions.mjs');
  const { attentionOf } = await import('../src/attention.mjs');
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  run(['add', 'Cancel an order']);
  run(['question', 'ask', 'Fees on partial cancellations?', '--for', 'human', '--link', 'raised-by:T1']);
  run(['question', 'ask', 'Which provider API?', '--for', 'marc']);
  run(['question', 'ask', 'Nobody asked yet']);
  // no coordinator runs (it would take the coordinator's items): still only the human's question
  const lv = { known: true, local: () => true, agent: () => null };
  const mine = attentionOf(lv, { root, id: planId, st: run(['plan', 'show']), key: 'k' }).mine.filter((i) => i.kind === 'plan-question');
  assert.deepEqual(mine.map((i) => i.question), ['Q1']);
  assert.equal(humanAction(root, planId, 'answer-question', { id: 'Q1' }).ok, false, 'an answer needs text');
  assert.equal(humanAction(root, planId, 'answer-question', { id: 'Q1', message: 'kept' }).ok, true);
  assert.equal(humanAction(root, planId, 'answer-question', { id: 'Q1', message: 'again' }).ok, false, 'answered once');
  const q1 = run(['question', 'show', 'Q1']);
  assert.equal(q1.answer.actor, 'human');
  assert.equal(run(['brief', 'Q2']).question.message, 'Which provider API?');
});

test('fold: plan questions, links both ways, a question nobody asked', () => {
  const s = fold([
    ev(1, 'plan.created', undefined, { title: 'P' }),
    ev(2, 'task.created', 'T1', { title: 'a', team: true, links: [{ rel: 'relates', to: 'Q1' }] }),
    ev(3, 'question.asked', undefined, { id: 'Q1', message: 'why?', for: 'greg' }),
    ev(4, 'question.answered', undefined, { id: 'Q7', message: 'x' }),
  ]);
  assert.equal(s.fquestions.Q1.status, 'open');
  assert.deepEqual(s.open_questions, ['Q1']);
  assert.deepEqual(s.fquestions.Q1.linked_from, [{ rel: 'relates', from: 'T1' }]);
  assert.ok(s.warnings.some((w) => w.includes('unknown question Q7')));
  assert.equal(s.tasks.T1.team, true);
});

test('people: two with the same name are told apart; a short name you gave wins', async () => {
  const { personNames } = await import('../src/person.mjs');
  const names = personNames(['tom@a.test', 'tom.b@a.test', 'lea@a.test'], null, { 'tom@a.test': 'Tom', 'tom.b@a.test': 'Tom', 'lea@a.test': 'Lea' }, {});
  assert.deepEqual(names, { 'tom@a.test': 'Tom', 'tom.b@a.test': 'Tom (tom.b)', 'lea@a.test': 'Lea' });
  assert.equal(personNames(['lea@a.test'], null, { 'lea@a.test': 'Lea' }, { boss: 'lea@a.test' })['lea@a.test'], 'boss');
});

test('people (docs/team-plans.md): every event carries its person; git first, else [person]; short names; agents shown with their person once a second one is in', () => {
  const { dir, env, run, runFail } = sandbox();
  const planId = fs.readFileSync(path.join(dir, '.atf', 'current'), 'utf8').trim();
  const events = () => fs.readFileSync(path.join(dir, '.atf', 'plans', planId, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  run(['add', 'Cancel an order']);
  assert.ok(events().every((e) => e.actor.person === 'lead@example.test'), 'git user.email, on every event');
  // nobody known: ATF does not write, and says how to set it
  const noGit = path.join(dir, 'empty-gitconfig');
  fs.writeFileSync(noGit, '');
  assert.match(runFail(['add', 'x'], { GIT_CONFIG_GLOBAL: noGit }).error, /does not know who you are/);
  // [person] in your config, when git has none; [people]: short names
  fs.mkdirSync(path.join(dir, 'xdg-config', 'atf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'xdg-config', 'atf', 'config.toml'), '[person]\nemail = "Tom@Example.test"\nname = "Tommy"\n\n[people]\ngreg = "greg@example.test"\n');
  run(['note', 'T1', 'from tom'], { GIT_CONFIG_GLOBAL: noGit, ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  assert.equal(events().at(-1).actor.person, 'tom@example.test');
  assert.equal(events().at(-1).actor.name, 'Tommy', 'the name he chose goes with what he writes');
  assert.equal(events().at(-2).actor.name, 'lea', "git's first name, when none is chosen");
  const q = run(['question', 'ask', 'Fees?', '--for', 'greg']).question;
  assert.equal(q.for, 'greg@example.test');
  assert.deepEqual(run(['inbox', '--for', 'greg']).map((i) => i.question), ['Q1']);
  assert.deepEqual(run(['inbox', '--for', 'human']), [], "greg's, not yours");
  // a task for a person: theirs to do, never an agent's
  run(['add', 'Ask finance', '--assign', 'greg']);
  assert.equal(run(['show', 'T2']).assignee, 'greg@example.test');
  assert.ok(!run(['wait', '--timeout', '300']).attention.some((a) => a.task === 'T2'));
  run(['add', 'Write the summary', '--assign', 'lead@example.test']);
  assert.deepEqual(run(['inbox', '--for', 'human']).map((i) => [i.kind, i.task]), [['your-task', 'T3']], 'your email is you');
  // shown: with their person, since a second one wrote (tom's agent); the plan's people by name
  const text = (args, extra = {}) => execFileSync('node', [ATF, ...args], { cwd: dir, env: { ...env, ...extra } }).toString();
  const status = text(['status']);
  assert.match(status, /@greg\b/);
  assert.match(status, /greg human/, 'a person with a task is no subagent');
  const log = text(['log']);
  assert.match(log, /Tommy\/w1 task\.note/, 'seen by lea: the name tom chose');
  assert.match(log, /lea\/lead task\.created/);
});

test('people: a plan of yours alone shows its agents as before', () => {
  const { dir, env, run } = sandbox();
  run(['add', 'Cancel an order', '--assign', 'w1']);
  run(['start', 'T1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  const status = execFileSync('node', [ATF, 'status'], { cwd: dir, env }).toString();
  assert.match(status, /@w1\b/);
  assert.doesNotMatch(status, /lea\//);
});

test('a plan\'s documents folder: whatever is written there is a plan document (any format, subfolders); listed ones stay', async () => {
  const { dir, run } = sandbox();
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const folder = run(['plan', 'docs', '--path']).dir;
  assert.equal(fs.realpathSync(folder), fs.realpathSync(path.join(root, 'plans', planId, 'docs')));
  assert.ok(fs.statSync(folder).isDirectory(), 'made with the plan');
  fs.writeFileSync(path.join(dir, 'design.md'), '# design');
  run(['plan', 'update', '--doc', 'design.md']);
  fs.mkdirSync(path.join(folder, 'calls'));
  fs.writeFileSync(path.join(folder, 'requirements.md'), '# what they need');
  fs.writeFileSync(path.join(folder, 'calls', '2026-12-03-team-a.md'), 'notes');
  fs.writeFileSync(path.join(folder, 'estimate.xlsx'), Buffer.from([0x50, 0x4b, 0, 1]));
  fs.writeFileSync(path.join(folder, '.DS_Store'), 'x');
  const rel = (f) => path.join('.atf', 'plans', planId, 'docs', f);
  const expected = ['design.md', rel('calls/2026-12-03-team-a.md'), rel('estimate.xlsx'), rel('requirements.md')];
  assert.deepEqual(run(['plan', 'show']).documents, expected, 'listed first, then the folder; hidden files are not documents');
  assert.deepEqual(run(['plan', 'show']).docs, ['design.md'], 'the listed ones, as before');
  assert.deepEqual(run(['brief', 'plan']).docs, expected);
  const d = run(['plan', 'docs']);
  assert.deepEqual(d.folder, expected.slice(1));
  assert.deepEqual(d.listed, ['design.md']);
  // atf-web's cached plan sees a new document without a new event
  const { planCache } = await import('../src/plancache.mjs');
  const cache = planCache();
  const a = cache.get(root, planId);
  const sigBefore = a.sig;
  assert.equal(a.st.documents.length, 4);
  fs.writeFileSync(path.join(folder, 'summary.md'), 'for the meeting');
  const b = cache.get(root, planId);
  assert.notEqual(b.sig, sigBefore, 'its signature changes');
  assert.ok(b.st.documents.includes(rel('summary.md')));
});

test('what is written outside the code is recorded on the plan, every version, with its content (src/writes.mjs)', async () => {
  const { dir, run, env } = sandbox();
  const root = path.join(dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const text = (args) => execFileSync('node', [ATF, ...args], { cwd: dir, env }).toString();
  const W = await import('../src/writes.mjs');
  // which tool calls write a file, as the harnesses name them
  assert.equal(W.writtenFile('create', { path: 'a.md' }, dir), path.join(dir, 'a.md'));
  assert.equal(W.writtenFile('write', { filePath: '/x/b.md' }), '/x/b.md');
  assert.equal(W.writtenFile('bash', { command: 'echo > c' }), null);
  assert.equal(W.writtenFile('view', { path: 'a.md' }), null);
  // code (a git repository), the plan's own, scratch: not recorded
  fs.mkdirSync(path.join(dir, 'repo'));
  execFileSync('git', ['init', '-q'], { cwd: path.join(dir, 'repo') });
  fs.writeFileSync(path.join(dir, 'repo', 'x.js'), '1');
  fs.writeFileSync(path.join(root, 'plans', plan, 'docs', 'n.md'), 'n');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-scratch-'));
  fs.writeFileSync(path.join(scratch, 's.txt'), 's');
  const who = { root, plan, actor: 'lead', role: 'coordinator' };
  await withEnv({ ATF_REGISTRY: env.ATF_REGISTRY }, async () => {
    assert.equal(W.recordWrite(who, path.join(dir, 'repo', 'x.js')), null, 'code');
    // a plan document: not a recorded file (it is the plan's), only who wrote it, for which task
    const dw = W.recordWrite(who, path.join(root, 'plans', plan, 'docs', 'n.md'));
    assert.deepEqual([dw.path, dw.task, dw.stored], [`.atf/plans/${plan}/docs/n.md`, undefined, undefined], 'a plan document: who wrote it');
    assert.equal(W.recordWrite(who, path.join(root, 'plans', plan, 'docs', 'n.md')), null, 'unchanged: not again');
    fs.writeFileSync(path.join(root, 'plans', plan, 'docs', 'n.md'), 'n2');
    assert.equal(W.recordWrite(who, path.join(root, 'plans', plan, 'docs', 'n.md')), null, 'the same writer within 10 minutes: the same change');
    assert.equal(W.recordWrite(who, path.join(scratch, 's.txt')), null, 'scratch');
    // elsewhere: recorded, each changed version
    const f = path.join(dir, 'notes', 'call.md');
    fs.mkdirSync(path.dirname(f));
    fs.writeFileSync(f, 'first');
    assert.equal(W.recordWrite(who, f, { tool: 'create' })?.rel, path.join('notes', 'call.md'));
    assert.equal(W.recordWrite(who, f), null, 'unchanged: not again');
    fs.writeFileSync(f, 'second');
    W.recordWrite(who, f, { tool: 'edit' });
  });
  fs.rmSync(scratch, { recursive: true, force: true });
  const files = run(['plan', 'files']);
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].versions.map((v) => [v.tool, v.actor, v.person]), [['create', 'lead', 'lead@example.test'], ['edit', 'lead', 'lead@example.test']]);
  assert.equal(run(['plan', 'files', 'notes/call.md']).content, 'second');
  assert.equal(run(['plan', 'files', 'notes/call.md', '--version', '1']).content, 'first');
  assert.equal(text(['plan', 'files', 'notes/call.md']), 'second');
  assert.match(text(['plan', 'show']), /written outside the plan's documents[\s\S]*notes\/call\.md/);
  assert.match(text(['log']), /wrote notes\/call\.md/);
});

test('a plan document written: who wrote it, for which task (src/writes.mjs, plan.doc_written)', async () => {
  const { dir, run, env } = sandbox();
  const root = path.join(dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  // a document the plan lists, in the code (a git repository)
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'design.md'), 'v1');
  fs.writeFileSync(path.join(dir, 'docs', 'other.md'), 'x');
  run(['plan', 'update', '--doc', 'docs/design.md']);
  run(['add', 'design it']);
  run(['start', 'T1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  const W = await import('../src/writes.mjs');
  const { loadPlan } = await import('../src/store.mjs');
  await withEnv({ ATF_REGISTRY: env.ATF_REGISTRY }, async () => {
    assert.equal(W.recordWrite({ root, plan, actor: 'w1', role: 'subagent' }, path.join(dir, 'docs', 'design.md'), { tool: 'edit' })?.task, 'T1', 'its task in progress');
    assert.equal(W.recordWrite({ root, plan, actor: 'w1', role: 'subagent' }, path.join(dir, 'docs', 'other.md')), null, 'not listed: code');
    fs.writeFileSync(path.join(dir, 'docs', 'design.md'), 'v2');
    assert.equal(W.recordWrite({ root, plan, actor: 'lead', role: 'coordinator' }, path.join(dir, 'docs', 'design.md'))?.task, undefined, 'another writer: a change of its own; no task in progress');
  });
  const st = loadPlan(root, plan);
  assert.deepEqual(st.docwrites['docs/design.md'].map((w) => [w.actor, w.task]), [['w1', 'T1'], ['lead', null]]);
  assert.match(execFileSync('node', [ATF, 'log'], { cwd: dir, env }).toString(), /wrote the document docs\/design\.md for T1/);
});

test('opencode: a write the session made outside the code is recorded on its plan', async () => {
  const { dir, run, env } = sandbox();
  const root = path.join(dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  fs.writeFileSync(path.join(dir, 'summary.md'), 'for the meeting');
  await withEnv({ ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_REGISTRY: env.ATF_REGISTRY, ATF_SESSIOND_SOCKET: env.ATF_SESSIOND_SOCKET, ATF_WAKE: path.join(dir, 'wake.json') }, async () => {
    const { AtfLivePlugin } = await import('../adapters/opencode/atf.mjs');
    const hooks = await AtfLivePlugin({ directory: dir });
    const part = (status) => ({ type: 'message.part.updated', properties: { part: { type: 'tool', tool: 'write', callID: 'w1', sessionID: 's', state: { status, input: { filePath: 'summary.md' } } } } });
    await hooks.event({ event: part('running') });
    await hooks.event({ event: part('completed') });
    await hooks.event({ event: part('completed') });
  });
  const files = run(['plan', 'files']);
  assert.deepEqual(files.map((x) => [x.rel, x.versions.length, x.versions[0].tool]), [['summary.md', 1, 'write']]);
});

test('a plan\'s scratch folder: temporary artifacts, not documents, not recorded; kept until a person clears it', async () => {
  const { dir, run, env } = sandbox();
  const root = path.join(dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const folder = run(['plan', 'scratch', '--path']).dir;
  assert.equal(fs.realpathSync(folder), fs.realpathSync(path.join(root, 'plans', plan, 'scratch')));
  assert.ok(fs.statSync(folder).isDirectory(), 'made with the plan');
  fs.mkdirSync(path.join(folder, 'data'));
  fs.writeFileSync(path.join(folder, 'data', 'extract.json'), '{}');
  assert.deepEqual(run(['plan', 'scratch']).files, [path.join('data', 'extract.json')]);
  assert.deepEqual(run(['plan', 'show']).documents, [], 'not a plan document');
  const W = await import('../src/writes.mjs');
  await withEnv({ ATF_REGISTRY: env.ATF_REGISTRY }, async () => {
    assert.equal(W.recordWrite({ root, plan, actor: 'lead', role: 'coordinator' }, path.join(folder, 'data', 'extract.json')), null, 'not recorded');
  });
  assert.deepEqual(run(['plan', 'files']), []);
  assert.equal(run(['plan', 'scratch', '--clear']).cleared, true);
  assert.deepEqual(run(['plan', 'scratch']).files, []);
  assert.ok(fs.statSync(folder).isDirectory(), 'still there, empty');
});

test('a shared plan: local first, synced at once; an outage works on; what two people changed at once is a conflict for both (src/sync.mjs)', async () => {
  const { setRemote, syncState } = await import('../src/sync.mjs');
  const a = sandbox(); // Lea's devpod
  const b = sandbox(); // Greg's devpod: his project is a repository with his own email
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'greg@example.test'], { cwd: b.dir });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const rootA = path.join(a.dir, '.atf');
  const rootB = path.join(b.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  a.run(['add', 'Build it']);
  a.run(['add', 'Test it']);
  // shared: Lea's log goes up; Greg's devpod gets the plan
  setRemote(rootA, plan, { kind: 'dir', path: remoteDir });
  assert.equal(a.run(['plan', 'sync']).ok, true);
  fs.mkdirSync(path.join(rootB, 'plans', plan), { recursive: true });
  setRemote(rootB, plan, { kind: 'dir', path: remoteDir });
  const B = (args) => b.run([...args, '--plan', plan]);
  assert.equal(B(['plan', 'sync']).fetched, 3);
  assert.deepEqual(Object.keys(B(['plan', 'show']).tasks), ['T1', 'T2']);
  // writes are local; a sync pushes them. Greg's first: Lea's note goes after his
  B(['note', 'T1', '-m', 'from greg']);
  a.run(['note', 'T2', '-m', 'from lea']);
  B(['plan', 'sync']);
  const seqs = (root) => fs.readFileSync(path.join(root, 'plans', plan, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
  const lea = a.run(['plan', 'sync']);
  assert.deepEqual([lea.pushed, lea.fetched, lea.rewritten, lea.conflicts.length], [1, 1, true, 0], 'notes add: no conflict');
  assert.deepEqual(seqs(rootA), seqs(rootB).concat(seqs(rootA).slice(-1)), 'Lea has Greg\'s note before her own');
  B(['plan', 'sync']);
  assert.deepEqual(seqs(rootA), seqs(rootB), 'one order everywhere');
  // an outage: both work on, on the same task
  fs.renameSync(remoteDir, remoteDir + '.away');
  a.run(['start', 'T1']);
  B(['assign', 'T1', 'w2']);
  const off = a.run(['plan', 'sync']);
  assert.equal(off.ok, false);
  assert.ok(syncState(rootA, plan).since, 'since when it is not synced');
  assert.match(execFileSync('node', [ATF, 'plan', 'show'], { cwd: a.dir, env: a.env }).toString(), /not synced since/);
  fs.renameSync(remoteDir + '.away', remoteDir);
  assert.equal(a.run(['plan', 'sync']).ok, true, 'Lea first: her events keep their numbers');
  const r = B(['plan', 'sync']);
  assert.equal(r.rewritten, true, 'Greg\'s come after hers: his log is rewritten');
  assert.deepEqual(r.conflicts.map((c) => [c.item, c.persons.sort()]), [['T1', ['greg@example.test', 'lead@example.test']]]);
  a.run(['plan', 'sync']);
  assert.deepEqual(seqs(rootA), seqs(rootB), 'one order again');
  // shown to both, in their Needs you; settled by whoever checks it
  const cA = a.run(['conflict', 'list']);
  assert.deepEqual(cA.map((c) => [c.id, c.item]), [['C1', 'T1']]);
  const inboxFor = (run) => run(['inbox', '--for', 'human']).items ?? run(['inbox', '--for', 'human']);
  assert.ok(JSON.stringify(inboxFor(a.run)).includes('"conflict":"C1"'), 'Lea sees it');
  assert.ok(JSON.stringify(inboxFor(B)).includes('"conflict":"C1"'), 'Greg sees it');
  B(['conflict', 'resolve', 'C1', '-m', 'w2 takes it, Lea agreed']);
  B(['plan', 'sync']);
  a.run(['plan', 'sync']);
  assert.deepEqual(a.run(['conflict', 'list']), []);
  assert.equal(a.run(['conflict', 'list', '--all'])[0].note, 'w2 takes it, Lea agreed');
  fs.rmSync(remoteDir, { recursive: true, force: true });
});

test('a remote numbers a push again only when someone wrote in between; a repeated push keeps its numbers', async () => {
  const { dirRemote } = await import('../src/remotes/dir.mjs');
  const { conflictsOf } = await import('../src/sync.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const r = dirRemote({ path: dir });
  const e = (id, seq, extra = {}) => ({ id, seq, type: 'task.note', task: 'T1', actor: { id: 'x', person: 'p@x' }, data: {}, ...extra });
  assert.deepEqual(r.push('p', [e('a', 1), e('b', 2)], 0).map((x) => x.seq), [1, 2]);
  assert.deepEqual(r.push('p', [e('c', 3)], 1).map((x) => x.seq), [3], 'based on 1, but 2 is there: after it');
  assert.deepEqual(r.push('p', [e('b', 2)], 0).map((x) => x.seq), [2], 'already there');
  assert.deepEqual(r.pull('p', 1).map((x) => x.id), ['b', 'c']);
  // notes add, they do not conflict; status changes on two devpods do: two people's, or one
  // person's on two devpods (ours: this devpod's while out of sync; theirs: another's)
  const st = (id, person) => e(id, 0, { type: 'task.status', actor: { id: 'x', person } });
  assert.deepEqual(conflictsOf([e('n1', 0)], [e('n2', 0)]), []);
  assert.equal(conflictsOf([st('s1', 'p@x')], [st('s2', 'q@x')]).length, 1);
  assert.deepEqual(conflictsOf([st('s1', 'p@x')], [st('s2', 'p@x')]).map((c) => c.persons), [['p@x']]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Postgres: each devpod\'s sync process pushes writes at once and gets others\' by NOTIFY; a new token per connection; an outage, then a conflict for both', async (t) => {
  const { startPg } = await import('./pg-server.mjs');
  const pg = await startPg();
  if (!pg) return t.skip('no PostgreSQL to run (Homebrew postgresql@16, or $ATF_TEST_PG_BIN)');
  const { startSync } = await import('../src/syncd.mjs');
  const { setRemote, syncState } = await import('../src/sync.mjs');
  const { schemaSql } = await import('../src/remotes/postgres.mjs');
  const syncs = [];
  try {
    // the team's setup, once: the schema, two people (Lea: SCRAM; Greg: a token as at work)
    pg.psql(schemaSql());
    pg.psql(`create role lea login password 'lea-pw'; create role greg login password 'tok-1'; grant atf_team to lea, greg;
      insert into atf_people values ('lea', 'lead@example.test', 'Lea'), ('greg', 'greg@example.test', 'Greg');`);
    const a = sandbox();
    const b = sandbox();
    execFileSync('git', ['init', '-q'], { cwd: b.dir });
    execFileSync('git', ['config', 'user.email', 'greg@example.test'], { cwd: b.dir });
    const rootA = path.join(a.dir, '.atf');
    const rootB = path.join(b.dir, '.atf');
    const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
    const tokenFile = path.join(b.dir, 'token');
    fs.writeFileSync(tokenFile, 'tok-1');
    const remote = (user, token_command) => ({ kind: 'postgres', host: '127.0.0.1', port: pg.port, database: 'postgres', user, ssl: 'require', token_command });
    a.run(['add', 'Build it']);
    a.run(['add', 'Test it']);
    setRemote(rootA, plan, remote('lea', 'echo lea-pw'));
    setRemote(rootB, plan, remote('greg', `cat ${JSON.stringify(tokenFile)}`));
    const until = async (f, ms = 15_000) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (f()) return true;
      return false;
    };
    const log = (root) => {
      try {
        return fs.readFileSync(path.join(root, 'plans', plan, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    };
    const ids = (root) => log(root).map((e) => `${e.seq}:${e.id}`).join(' ');
    const opts = { lock: false, maxRetryMs: 500, pgCatchUpMs: 60_000 };
    const sa = startSync({ ...opts, roots: () => [rootA] });
    syncs.push(sa);
    await sa.ready;
    assert.ok(await until(() => syncState(rootA, plan).synced === 3), 'Lea\'s log pushed');
    const sb = startSync({ ...opts, roots: () => [rootB] });
    syncs.push(sb);
    await sb.ready;
    assert.ok(await until(() => ids(rootB) === ids(rootA)), 'Greg\'s devpod has the plan');
    // a write is local; the sync process pushes it, the other gets it by NOTIFY
    const B = (args) => b.run([...args, '--plan', plan]);
    B(['note', 'T1', '-m', 'from greg']);
    assert.ok(await until(() => log(rootA).some((e) => e.data?.message === 'from greg')), 'Lea sees Greg\'s note');
    assert.equal(log(rootA).at(-1).actor.person, 'greg@example.test', 'stamped by the database');
    // an invite (src/invite.mjs): pushed with the rest, found on the server by the invited email
    {
      const { invite, invitesFor } = await import('../src/invite.mjs');
      const { postgresOnce } = await import('../src/remotes/postgres.mjs');
      const { resolveActor } = await import('../src/store.mjs');
      invite(rootA, plan, { email: 'Mia@example.test', note: 'join us', actor: resolveActor({ id: 'human', role: 'human' }) });
      const o = postgresOnce(remote('greg', `cat ${JSON.stringify(tokenFile)}`));
      try {
        let got = [];
        for (const t0 = Date.now(); Date.now() - t0 < 15_000 && !got.length; await new Promise((r) => setTimeout(r, 200))) got = await invitesFor(o.remote, 'mia@example.test');
        assert.deepEqual(got.map((x) => [x.plan, x.note, x.by]), [[plan, 'join us', 'lead@example.test']]);
        assert.deepEqual(await invitesFor(o.remote, 'greg@example.test'), []);
        // atf_unshare (atf plan share --again): never a plan someone else wrote to; one only yours, removed
        await assert.rejects(o.remote.dropPlan(plan), /others wrote to .*lead@example\.test/);
        await o.remote.push('greg-only', [{ id: 'e1', type: 'plan.created', ts: new Date().toISOString(), data: { title: 'Mine' } }], 0);
        assert.equal(await o.remote.dropPlan('greg-only'), 1);
        assert.deepEqual(await o.remote.pull('greg-only', 0), []);
        // the people to invite (/api/people): atf_people, and whoever wrote, by email
        const ppl = await o.remote.listPeople();
        assert.deepEqual(ppl.filter((x) => ['lead@example.test', 'greg@example.test'].includes(x.email)).map((x) => [x.email, x.name]), [['greg@example.test', 'Greg'], ['lead@example.test', 'Lea']]);
      } finally {
        await o.close();
      }
    }
    // Greg's token changes; his connection drops: a new one with a new token
    pg.psql(`alter role greg password 'tok-2'; select pg_terminate_backend(pid) from pg_stat_activity where usename = 'greg';`);
    fs.writeFileSync(tokenFile, 'tok-2');
    B(['note', 'T2', '-m', 'after the new token']);
    assert.ok(await until(() => log(rootA).some((e) => e.data?.message === 'after the new token')), 'reconnected with the new token');
    // an outage: both work on, on the same task
    await pg.pause();
    a.run(['start', 'T1']);
    B(['assign', 'T1', 'w2']);
    assert.ok(await until(() => syncState(rootA, plan).error && syncState(rootB, plan).error), 'not synced, since when: recorded');
    assert.match(execFileSync('node', [ATF, 'plan', 'show'], { cwd: a.dir, env: a.env }).toString(), /not synced since/);
    await pg.resume();
    assert.ok(await until(() => ids(rootA) === ids(rootB) && log(rootA).some((e) => e.type === 'plan.conflict')), 'in sync again, with the conflict');
    const conflicts = a.run(['conflict', 'list']);
    assert.deepEqual(conflicts.map((c) => [c.id, c.item, c.persons.sort()]), [['C1', 'T1', ['greg@example.test', 'lead@example.test']]]);
    assert.deepEqual(B(['conflict', 'list']).map((c) => c.id), ['C1'], 'Greg has it too');
    assert.equal(syncState(rootA, plan).error, null);
    // a document written in the documents folder: saved at once, its content in Postgres (bytea)
    const bin = Buffer.from([0, 1, 2, 0xff, 0x5c, 0x78, 10]);
    fs.mkdirSync(path.join(rootA, 'plans', plan, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(rootA, 'plans', plan, 'docs', 'sketch.bin'), bin);
    const there = path.join(rootB, 'plans', plan, 'docs', 'sketch.bin');
    assert.ok(await until(() => fs.existsSync(there)), 'Greg has Lea\'s document');
    assert.deepEqual([...fs.readFileSync(there)], [...bin]);
  } finally {
    for (const s of syncs) await s.stop();
    await pg.stop();
  }
});

test('backing up: opt-in, a passphrase locks a random key; a new devpod unlocks it; a new passphrase locks the same key; only the person turns it on', async () => {
  const { seal, unseal, nameOf, newKey, unlockKey, lockKey, fingerprint } = await import('../src/backup.mjs');
  // the encryption: what was sealed comes back; changed, or another key: refused
  const k = Buffer.alloc(32, 7);
  const box = seal(k, Buffer.from('the plan'));
  assert.equal(unseal(k, box).toString(), 'the plan');
  assert.notEqual(seal(k, Buffer.from('the plan')).toString('hex'), box.toString('hex'), 'a new nonce each time');
  const bent = Buffer.from(box);
  bent[bent.length - 1] ^= 1;
  assert.throws(() => unseal(k, bent));
  assert.throws(() => unseal(Buffer.alloc(32, 8), box));
  assert.equal(nameOf(k, 'T-plan'), nameOf(k, 'T-plan'), 'a name: the same on any devpod');
  assert.notEqual(nameOf(k, 'T-plan'), nameOf(Buffer.alloc(32, 8), 'T-plan'));
  const made = newKey('correct horse battery');
  assert.deepEqual(unlockKey('correct horse battery', made.rec), made.key);
  assert.throws(() => unlockKey('wrong horse battery', made.rec), /wrong passphrase/);
  const again = lockKey('new words for it', made.key);
  assert.equal(again.fingerprint, made.rec.fingerprint, 'a new passphrase: the same key');
  assert.equal(fingerprint(made.key), made.rec.fingerprint);

  // the command line, against a folder (the tests' target)
  const s = sandbox();
  execFileSync('git', ['init', '-q'], { cwd: s.dir });
  execFileSync('git', ['config', 'user.email', 'lea@example.test'], { cwd: s.dir });
  const remote = path.join(s.dir, 'backups');
  fs.mkdirSync(remote);
  const to = `dir:${remote}`;
  const human = { ...s.env, ATF_ROLE: 'human', ATF_ACTOR: 'human' };
  const devpod2 = { ...human, XDG_CONFIG_HOME: path.join(s.dir, 'xdg-2') };
  const devpod3 = { ...human, XDG_CONFIG_HOME: path.join(s.dir, 'xdg-3') };
  const atf = (args, input, env = human) => {
    const r = spawnSync('node', [ATF, 'backup', ...args, '--json'], { cwd: s.dir, env, input: input ?? '' });
    const j = JSON.parse(r.stdout.toString() || '{}');
    return { code: r.status, ...j, err: j.error ?? r.stderr.toString() };
  };
  // off until turned on: nothing asked, nothing there
  assert.deepEqual([atf(['status', '--to', to]).enabled, fs.existsSync(path.join(remote, 'own'))], [false, false]);
  assert.match(atf(['on', '--to', to], 'too short\ntoo short\n').err, /at least 12/);
  assert.match(atf(['on', '--to', to], 'correct horse battery\nsomething else\n').err, /not the same/);
  assert.match(atf(['on', '--to', to], 'correct horse battery\ncorrect horse battery\n', s.env).err, /your person's own/, 'not an agent\'s, not a coordinator\'s');
  const on = atf(['on', '--to', to], 'correct horse battery\ncorrect horse battery\n');
  assert.deepEqual([on.code, on.first], [0, true]);
  const keyFile = path.join(s.dir, 'xdg-config', 'atf', 'backup.key');
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600, 'only you read the key here');
  const keyOf = (f) => JSON.parse(fs.readFileSync(f, 'utf8')).key;
  const there = fs.readFileSync(path.join(remote, 'own', 'lea@example.test', 'key.json'), 'utf8');
  assert.ok(!there.includes(keyOf(keyFile)), 'the key is not there, only locked');
  assert.deepEqual([atf(['status']).enabled, atf(['status']).matches], [true, true]);
  // a new devpod: the passphrase unlocks the same key
  assert.match(atf(['on', '--to', to], 'not the passphrase\n', devpod2).err, /wrong passphrase/);
  assert.equal(atf(['on', '--to', to], 'correct horse battery\n', devpod2).first, false);
  assert.equal(keyOf(path.join(s.dir, 'xdg-2', 'atf', 'backup.key')), keyOf(keyFile));
  // a new passphrase: the old one no longer unlocks; devpods with the key go on, unasked
  assert.equal(atf(['passphrase'], 'correct horse battery\nnew words for it\nnew words for it\n').code, 0);
  assert.equal(atf(['status'], '', devpod2).matches, true);
  assert.match(atf(['on', '--to', to], 'correct horse battery\n', devpod3).err, /wrong passphrase/);
  assert.equal(atf(['on', '--to', to], 'new words for it\n', devpod3).code, 0);
  // off: nothing more goes; on again here asks nothing
  assert.equal(atf(['off']).enabled, false);
  assert.equal(atf(['on', '--to', to], '').first, false);
  fs.rmSync(s.dir, { recursive: true, force: true });
});

test('backing up a private plan: its log and documents synced encrypted, as a shared plan\'s; left out, shared: not; the same plan on two devpods: renumbered, not forked', async () => {
  const { backupRemote, backupTarget } = await import('../src/backup.mjs');
  const { startSync } = await import('../src/syncd.mjs');
  const { syncState } = await import('../src/sync.mjs');
  const a = sandbox();
  execFileSync('git', ['init', '-q'], { cwd: a.dir });
  execFileSync('git', ['config', 'user.email', 'lea@example.test'], { cwd: a.dir });
  const remote = path.join(a.dir, 'backups');
  fs.mkdirSync(remote);
  const to = `dir:${remote}`;
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  const human = { ...a.env, ATF_ROLE: 'human', ATF_ACTOR: 'human' };
  const atf = (args, input = '', env = human, cwd = a.dir) => {
    const r = spawnSync('node', [ATF, 'backup', ...args, '--json'], { cwd, env, input });
    const j = JSON.parse(r.stdout.toString() || '{}');
    return { code: r.status, ...j, err: j.error ?? r.stderr.toString() };
  };
  a.run(['add', 'A secret-sounding task title']);
  assert.match(atf(['now']).err, /backing up is off/, 'nothing goes until it is on');
  assert.equal(atf(['on', '--to', to], 'correct horse battery\ncorrect horse battery\n').code, 0);
  const now = atf(['now']);
  assert.deepEqual(now.plans.map((p) => [p.plan, p.ok, p.pushed > 0]), [[plan, true, true]]);
  // on the target: no plan id, no title, no event in the clear
  const files = execFileSync('find', [remote, '-type', 'f']).toString().trim().split('\n');
  const stored = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!files.some((f) => f.includes(plan)), 'the plan is not named by its id');
  for (const x of [plan, 'secret-sounding', 'task.created']) assert.ok(!stored.includes(x), `no ${x} in what is stored`);
  // what is there, decrypted with the key: the plan's log
  const key = Buffer.from(JSON.parse(fs.readFileSync(path.join(a.dir, 'xdg-config', 'atf', 'backup.key'), 'utf8')).key, 'base64');
  const target = await backupTarget(to, { person: 'lea@example.test' });
  const back = await backupRemote(target, key).pull(plan, 0);
  const local = fs.readFileSync(path.join(rootA, 'plans', plan, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(back.map((e) => [e.seq, e.id]), local.map((e) => [e.seq, e.id]));
  assert.equal(atf(['status']).plans.find((p) => p.plan === plan).pending, 0);
  // the sync process: a write here goes at once
  // the sync process runs here: with the sandbox's settings (its [backup], its key)
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = a.env.XDG_CONFIG_HOME;
  const sync = startSync({ lock: false, roots: () => [rootA], dirPollMs: 200 });
  try {
    await sync.ready;
    assert.equal(sync.entries.size, 1, 'the private plan, backed up');
    a.run(['add', 'Written while syncing']);
    const until = async (f, ms = 10_000) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (await f()) return true;
      return false;
    };
    assert.ok(await until(async () => (await backupRemote(target, key).pull(plan, 0)).some((e) => e.data?.title === 'Written while syncing')), 'pushed by the sync process');
    assert.ok(await until(() => syncState(rootA, plan).synced === local.length + 1));
  } finally {
    await sync.stop();
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
  }
  // left out: nothing more of it goes; taken in again: it does
  assert.equal(atf(['off', plan]).leftOut, true);
  a.run(['add', 'Not backed up']);
  assert.deepEqual(atf(['now']).plans, []);
  assert.equal(atf(['status']).plans.find((p) => p.plan === plan).leftOut, true);
  assert.equal(atf(['on', plan]).leftOut, false);
  assert.equal(atf(['now']).plans[0].pushed, 1);
  // the same plan on a second devpod (as a restore will make it): both write while apart
  const b = sandbox();
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'lea@example.test'], { cwd: b.dir });
  const rootB = path.join(b.dir, '.atf');
  fs.cpSync(path.join(rootA, 'plans', plan), path.join(rootB, 'plans', plan), { recursive: true });
  const humanB = { ...b.env, ATF_ROLE: 'human', ATF_ACTOR: 'human' };
  assert.equal(atf(['on', '--to', to], 'correct horse battery\n', humanB, b.dir).code, 0);
  a.run(['add', 'On devpod A', '--plan', plan]);
  b.run(['add', 'On devpod B', '--plan', plan]);
  assert.equal(atf(['now', '--plan', plan]).plans[0].ok, true);
  // a plan named by its id without the random end, or as a word; one not here is said so
  assert.equal(atf(['now', plan.replace(/-[0-9a-f]{4}$/, '')]).plans[0].plan, plan);
  assert.match(atf(['now', '--plan', 'no-such-plan']).err, /no plan no-such-plan in this project/);
  const nb = atf(['now', '--plan', plan], '', humanB, b.dir);
  assert.equal(nb.plans[0].ok, true);
  assert.equal(nb.plans[0].fetched, 1, 'B got A\'s');
  atf(['now', '--plan', plan]);
  const tasks = (dir) => JSON.parse(execFileSync('node', [ATF, 'plan', 'show', '--plan', plan, '--json'], { cwd: dir, env: human }).toString()).tasks;
  const ta = tasks(a.dir);
  const tb = tasks(b.dir);
  assert.deepEqual(Object.keys(ta).sort(), Object.keys(tb).sort(), 'one plan, not two');
  const titles = Object.values(ta).map((t) => t.title);
  assert.ok(titles.includes('On devpod A') && titles.includes('On devpod B'), 'both kept: one renumbered');
  // documents: encrypted under a name of their own, on the other devpod written into its
  // folder; what a shared plan would hold back as a secret is backed up (only its person reads it)
  const docsA = path.join(rootA, 'plans', plan, 'docs');
  const docsB = path.join(rootB, 'plans', plan, 'docs');
  fs.mkdirSync(path.join(docsA, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(docsA, 'notes', 'design.md'), '# The fee rules\nlate after 30 days\n');
  fs.writeFileSync(path.join(docsA, 'keys.txt'), 'aws: AKIAZ7Q3M4N5P6R8T2VW\n');
  assert.equal(atf(['now', '--plan', plan]).plans[0].ok, true);
  const blobs = fs.readdirSync(path.join(remote, 'own', 'lea@example.test', 'blobs'));
  assert.equal(blobs.length, 2);
  const shas = ['# The fee rules\nlate after 30 days\n', 'aws: AKIAZ7Q3M4N5P6R8T2VW\n'].map((x) => crypto.createHash('sha256').update(x).digest('hex'));
  assert.ok(!blobs.some((b) => shas.includes(b)), 'not named by their sha256');
  const inBlobs = blobs.map((b) => fs.readFileSync(path.join(remote, 'own', 'lea@example.test', 'blobs', b), 'latin1')).join('');
  assert.ok(!inBlobs.includes('fee rules') && !inBlobs.includes('AKIA'), 'encrypted');
  assert.equal(atf(['now', '--plan', plan], '', humanB, b.dir).plans[0].ok, true);
  assert.equal(fs.readFileSync(path.join(docsB, 'notes', 'design.md'), 'utf8'), '# The fee rules\nlate after 30 days\n');
  assert.equal(fs.readFileSync(path.join(docsB, 'keys.txt'), 'utf8'), 'aws: AKIAZ7Q3M4N5P6R8T2VW\n', 'not held back');
  target.close();
  fs.rmSync(a.dir, { recursive: true, force: true });
  fs.rmSync(b.dir, { recursive: true, force: true });
});

test('sharing a backed-up private plan: its whole log and every document go to the team, not only what came after the backup; its backup stops', async () => {
  const a = sandbox(); // Lea
  const b = sandbox(); // Greg
  for (const [x, email] of [[a, 'lea@example.test'], [b, 'greg@example.test']]) {
    execFileSync('git', ['init', '-q'], { cwd: x.dir });
    execFileSync('git', ['config', 'user.email', email], { cwd: x.dir });
  }
  const backups = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-backups-'));
  const team = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  const human = { ...a.env, ATF_ROLE: 'human', ATF_ACTOR: 'human' };
  const atf = (args, input = '') => JSON.parse(spawnSync('node', [ATF, ...args, '--json'], { cwd: a.dir, env: human, input }).stdout.toString() || '{}');
  // a private plan, backed up: its log and a document
  a.run(['add', 'Fee rules']);
  a.run(['add', 'Reminder emails']);
  const docs = path.join(rootA, 'plans', plan, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'design.md'), '# Late fees\nAfter 30 days.\n');
  assert.ok(atf(['backup', 'on', '--to', `dir:${backups}`], 'correct horse battery\ncorrect horse battery\n').ok);
  assert.ok(atf(['backup', 'now']).plans[0].pushed > 0, 'backed up');
  a.run(['add', 'After the backup']);
  // shared: everything goes to the team, from its first event
  a.run(['plan', 'share', '--to', `dir:${team}`]);
  const local = fs.readFileSync(path.join(rootA, 'plans', plan, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const shared = fs.readFileSync(path.join(team, plan, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(shared[0].type, 'plan.created', 'the shared log begins with the plan');
  assert.deepEqual(shared.map((e) => e.id), local.map((e) => e.id), 'every event, once');
  assert.ok(shared.some((e) => e.type === 'plan.doc_saved' && e.data.path === 'design.md'), 'the document saved to the team');
  assert.ok(fs.readdirSync(path.join(team, 'blobs')).length > 0, 'its content there');
  // its backup stops: shared, the team's server holds it
  assert.equal(atf(['backup', 'status']).plans.find((x) => x.plan === plan)?.backedUp ?? false, false);
  // Greg joins it: the whole plan, the document
  const greg = path.join(b.dir, 'work', 'fees');
  execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${team}`, '--dir', greg], { cwd: b.dir, env: b.env });
  const st = (await import('../src/store.mjs')).loadPlan(path.join(greg, '.atf'), plan);
  assert.deepEqual(st.order.map((id) => st.tasks[id].title), ['Fee rules', 'Reminder emails', 'After the backup']);
  assert.equal(fs.readFileSync(path.join(greg, '.atf', 'plans', plan, 'docs', 'design.md'), 'utf8'), '# Late fees\nAfter 30 days.\n');
});

test('atf plan share --again: a team copy left incomplete by the old share of a backed-up plan, removed and pushed again in full; whoever joined it joins again', async () => {
  const a = sandbox(); // Lea
  const b = sandbox(); // Greg
  for (const [x, email] of [[a, 'lea@example.test'], [b, 'greg@example.test']]) {
    execFileSync('git', ['init', '-q'], { cwd: x.dir });
    execFileSync('git', ['config', 'user.email', email], { cwd: x.dir });
  }
  const backups = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-backups-'));
  const team = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  const human = { ATF_ROLE: 'human', ATF_ACTOR: 'human' };
  const run = (x, args, { input = '', cwd = x.dir } = {}) => JSON.parse(spawnSync('node', [ATF, ...args, '--json'], { cwd, env: { ...x.env, ...human }, input }).stdout.toString() || '{}');
  a.run(['add', 'Fee rules']);
  a.run(['add', 'Reminder emails']);
  const docs = path.join(rootA, 'plans', plan, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'design.md'), '# Late fees\n');
  assert.ok(run(a, ['backup', 'on', '--to', `dir:${backups}`], { input: 'correct horse battery\ncorrect horse battery\n' }).ok);
  assert.ok(run(a, ['backup', 'now']).plans[0].ok);
  a.run(['add', 'After the backup']);
  // shared the old way: the backup's sync state kept, so only what came after it went
  const { setRemote } = await import('../src/sync.mjs');
  setRemote(rootA, plan, { kind: 'dir', path: team });
  a.run(['plan', 'sync']);
  const teamLog = () => fs.readFileSync(path.join(team, plan, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.notEqual(teamLog()[0].type, 'plan.created', 'the incomplete copy, as the bug left it');
  // Greg joined that copy
  const greg = path.join(b.dir, 'work', 'fees');
  execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${team}`, '--dir', greg], { cwd: b.dir, env: b.env });
  // what it found, nothing done; an agent does not do it
  const dry = run(a, ['plan', 'share', '--again']);
  assert.deepEqual([dry.dry, dry.complete, dry.startsRight, dry.missing > 0], [true, false, false, true]);
  assert.notEqual(teamLog()[0].type, 'plan.created', 'nothing done without --yes');
  assert.match(spawnSync('node', [ATF, 'plan', 'share', '--again', '--yes'], { cwd: a.dir, env: { ...a.env, ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator' } }).stderr.toString(), /your person's own decision/);
  // shared again: the whole plan, from its beginning, its document
  const again = run(a, ['plan', 'share', '--again', '--yes']);
  assert.ok(again.ok, again.error);
  const local = fs.readFileSync(path.join(rootA, 'plans', plan, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(teamLog()[0].type, 'plan.created');
  assert.deepEqual(teamLog().map((e) => e.id), local.map((e) => e.id));
  assert.ok(teamLog().some((e) => e.type === 'plan.doc_saved' && e.data.path === 'design.md'));
  assert.equal(run(a, ['plan', 'share', '--again']).complete, true, 'complete now: nothing to do');
  // Greg joins again: his copy put aside, the whole plan
  const j = run(b, ['plan', 'join', plan, '--from', `dir:${team}`, '--again'], { cwd: greg });
  assert.ok(j.ok, j.error);
  const st = (await import('../src/store.mjs')).loadPlan(path.join(greg, '.atf'), plan);
  assert.deepEqual(st.order.map((id) => st.tasks[id].title), ['Fee rules', 'Reminder emails', 'After the backup']);
  assert.ok(fs.readdirSync(path.join(greg, '.atf', 'kept')).some((n) => n.startsWith(plan)), 'his old copy kept aside');
  // someone else wrote to it: not removed (pushed again, their events would become Lea's)
  execFileSync('node', [ATF, 'note', 'T1', '-m', 'from greg', '--plan', plan], { cwd: greg, env: { ...b.env, ...human } });
  execFileSync('node', [ATF, 'plan', 'sync', '--plan', plan], { cwd: greg, env: { ...b.env, ...human } });
  a.run(['plan', 'sync']);
  const { dirRemote } = await import('../src/remotes/dir.mjs');
  assert.throws(() => dirRemote({ path: team }).dropPlan(plan, 'lea@example.test'), /others wrote to .*greg@example\.test/);
  assert.match(run(a, ['plan', 'share', '--again', '--yes']).error ?? '', /complete|others wrote/);
});

test('restoring backed-up plans on a new devpod: listed by title after the passphrase, brought back with log and documents, backed up on from there', async () => {
  const a = sandbox();
  execFileSync('git', ['init', '-q'], { cwd: a.dir });
  execFileSync('git', ['config', 'user.email', 'lea@example.test'], { cwd: a.dir });
  const remote = path.join(a.dir, 'backups');
  fs.mkdirSync(remote);
  const to = `dir:${remote}`;
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  const human = { ...a.env, ATF_ROLE: 'human', ATF_ACTOR: 'human' };
  const atf = (args, input = '', env = human, cwd = a.dir) => {
    const r = spawnSync('node', [ATF, 'backup', ...args, '--json'], { cwd, env, input });
    const j = JSON.parse(r.stdout.toString() || '{}');
    return { code: r.status, ...j, err: j.error ?? r.stderr.toString() };
  };
  a.run(['add', 'Fee rules']);
  a.run(['plan', 'update', '--title', 'Late fees']);
  fs.mkdirSync(path.join(rootA, 'plans', plan, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(rootA, 'plans', plan, 'docs', 'design.md'), 'late after 30 days\n');
  assert.equal(atf(['on', '--to', to], 'correct horse battery\ncorrect horse battery\n').code, 0);
  assert.equal(atf(['now']).plans[0].ok, true);

  // a new devpod: nothing of it here, not even the key
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-test-'));
  fs.writeFileSync(path.join(b, '.gitconfig'), '[user]\n\temail = lea@example.test\n');
  const envB = { ...human, XDG_CONFIG_HOME: path.join(b, 'xdg'), GIT_CONFIG_GLOBAL: path.join(b, '.gitconfig'), ATF_REGISTRY: path.join(b, 'registry.json') };
  const restore = (args, input = '') => atf(['restore', '--to', to, ...args], input, envB, b);
  assert.match(restore([], 'not the passphrase\n').err, /wrong passphrase/);
  assert.match(atf(['restore', '--to', to], 'correct horse battery\n', { ...envB, ATF_ROLE: 'coordinator' }, b).err, /your person's own/);
  const listed = restore([], 'correct horse battery\n');
  assert.deepEqual(listed.plans.map((x) => [x.id, x.title, x.here]), [[plan, 'Late fees', false]], 'by its title now, not as created');
  assert.equal(atf(['status'], '', envB, b).enabled, true, 'the passphrase turned it on here');
  assert.match(restore(['no-such-plan']).err, /no backed-up plan/);
  const proj = path.join(b, 'work');
  const r = restore([plan, '--dir', proj]);
  assert.deepEqual([r.code, r.restored[0].dir], [0, proj]);
  const show = (cwd, env) => JSON.parse(execFileSync('node', [ATF, 'plan', 'show', '--plan', plan, '--json'], { cwd, env }).toString());
  const st = show(proj, envB);
  assert.deepEqual([st.title, Object.values(st.tasks).map((t) => t.title)], ['Late fees', ['Fee rules']]);
  assert.equal(fs.readFileSync(path.join(proj, '.atf', 'plans', plan, 'docs', 'design.md'), 'utf8'), 'late after 30 days\n');
  assert.match(restore([plan, '--dir', proj]).err, /here already/);
  // backed up on from there: B writes, A gets it
  execFileSync('node', [ATF, 'add', 'Written on B', '--plan', plan, '--json'], { cwd: proj, env: envB });
  assert.equal(atf(['now', '--plan', plan], '', envB, proj).plans[0].pushed, 1);
  assert.equal(atf(['now', '--plan', plan]).plans[0].fetched, 1);
  assert.ok(Object.values(show(a.dir, human).tasks).some((t) => t.title === 'Written on B'));
  fs.rmSync(a.dir, { recursive: true, force: true });
  fs.rmSync(b, { recursive: true, force: true });
});

test('a backed-up private plan is put away as a shared one: its documents go, Continue fetches them back; refused while something is only here', async () => {
  const a = sandbox();
  execFileSync('git', ['init', '-q'], { cwd: a.dir });
  execFileSync('git', ['config', 'user.email', 'lea@example.test'], { cwd: a.dir });
  const remote = path.join(a.dir, 'backups');
  fs.mkdirSync(remote);
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  const human = { ...a.env, ATF_ROLE: 'human', ATF_ACTOR: 'human' };
  const atf = (args, input = '') => {
    const r = spawnSync('node', [ATF, ...args, '--json'], { cwd: a.dir, env: human, input });
    const j = JSON.parse(r.stdout.toString() || '{}');
    return { code: r.status, ...j, err: j.error ?? r.stderr.toString() };
  };
  const docs = path.join(rootA, 'plans', plan, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'design.md'), 'late after 30 days\n');
  // not backed up: as before, only its task directories would go
  assert.equal(atf(['plan', 'away', plan]).backedUp, false);
  assert.equal(atf(['backup', 'on', '--to', `dir:${remote}`], 'correct horse battery\ncorrect horse battery\n').code, 0);
  // the backup out of reach, something only here: refused
  fs.renameSync(remote, `${remote}.gone`);
  const no = atf(['plan', 'away', plan, '--yes']);
  assert.notEqual(no.code, 0);
  assert.match(no.blockers.join(' '), /not backed up yet \(not reachable/);
  assert.ok(fs.existsSync(path.join(docs, 'design.md')), 'nothing removed');
  fs.renameSync(`${remote}.gone`, remote);
  // reachable: backed up first, then put away, its documents too
  const r = atf(['plan', 'away', plan, '--yes']);
  assert.deepEqual([r.code, r.done, r.backedUp, r.blockers], [0, true, true, []]);
  assert.ok(!fs.existsSync(docs), 'its documents went');
  assert.ok(fs.existsSync(path.join(rootA, 'plans', plan, 'events.jsonl')), 'its log stays: read-only');
  assert.equal(atf(['add', 'While away', '--plan', plan]).code, 1, 'read-only');
  // continue: the documents back from the backup
  const c = atf(['plan', 'continue', plan]);
  assert.equal(c.code, 0);
  assert.equal(fs.readFileSync(path.join(docs, 'design.md'), 'utf8'), 'late after 30 days\n');
  // put away again, then backing up off: continuing says where its documents are
  assert.equal(atf(['plan', 'away', plan, '--yes']).done, true);
  atf(['backup', 'off']);
  assert.match(atf(['plan', 'continue', plan]).err, /in its backup: atf backup on/);
  assert.ok(fs.existsSync(path.join(rootA, 'plans', plan, 'away.json')), 'still put away');
  atf(['backup', 'on']);
  assert.equal(atf(['plan', 'continue', plan]).code, 0);
  assert.ok(fs.existsSync(path.join(docs, 'design.md')));
  fs.rmSync(a.dir, { recursive: true, force: true });
});

test('Postgres: backups are in tables nobody may read; only the functions reach them, each person their own', async (t) => {
  const { startPg } = await import('./pg-server.mjs');
  const pg = await startPg();
  if (!pg) return t.skip('no PostgreSQL to run (Homebrew postgresql@16, or $ATF_TEST_PG_BIN)');
  const { schemaSql } = await import('../src/remotes/postgres.mjs');
  const { backupTarget, newKey, lockKey, unlockKey } = await import('../src/backup.mjs');
  const targets = [];
  try {
    pg.psql(schemaSql());
    pg.psql(schemaSql()); // safe to run again
    pg.psql(`create role lea login password 'lea-pw'; create role greg login password 'greg-pw'; grant atf_team to lea, greg;
      insert into atf_people values ('lea', 'lea@example.test', 'Lea'), ('greg', 'greg@example.test', 'Greg');`);
    const as = async (user) => {
      const x = await backupTarget('postgres', { pg: { host: '127.0.0.1', port: pg.port, database: 'postgres', user, ssl: 'require', token_command: `echo ${user}-pw` } });
      targets.push(x);
      return x;
    };
    const lea = await as('lea');
    const greg = await as('greg');
    assert.equal(await lea.getKey(), null, 'never set up');
    const made = newKey('correct horse battery');
    assert.equal(await lea.setKey(made.rec, null), true);
    assert.equal(await lea.setKey(newKey('another one here').rec, null), false, 'set up once: not over it');
    assert.deepEqual(unlockKey('correct horse battery', await lea.getKey()), made.key);
    assert.equal(await greg.getKey(), null, 'Greg gets his own, not Lea\'s');
    // a new passphrase: over the one it was, for the same key only
    const re = lockKey('new words for it', made.key);
    assert.equal(await lea.setKey(re, Buffer.from('not it')), false);
    assert.equal(await lea.setKey(lockKey('new words for it', Buffer.alloc(32, 1)), made.rec.locked), false, 'another key: refused');
    assert.equal(await lea.setKey(re, made.rec.locked), true);
    assert.deepEqual(unlockKey('new words for it', await lea.getKey()), made.key);
    const denied = (sql, user) => assert.throws(() => pg.psql(sql, user, `${user}-pw`), /permission denied/, sql);
    // a plan's log through the functions: encrypted, numbered, each person's own
    const { backupRemote } = await import('../src/backup.mjs');
    const ev = (id, title) => ({ id, ts: new Date().toISOString(), plan: 'my-plan', type: 'task.created', task: id, actor: { id: 'human' }, data: { title } });
    const r = backupRemote(lea, made.key);
    const first = await r.push('my-plan', [ev('e1', 'One'), ev('e2', 'Two')], 0, { strict: true });
    assert.deepEqual(first.map((x) => x.seq), [1, 2]);
    assert.deepEqual((await r.push('my-plan', [ev('e2', 'Two'), ev('e3', 'Three')], 2, { strict: true })).map((x) => x.seq), [2, 3], 'a push repeated keeps its number');
    assert.equal(await r.push('my-plan', [ev('e4', 'Four')], 1, { strict: true }), null, 'strict: something was pushed since');
    assert.deepEqual((await r.pull('my-plan', 1)).map((e) => [e.seq, e.id, e.data.title]), [[2, 'e2', 'Two'], [3, 'e3', 'Three']]);
    assert.deepEqual(await backupRemote(greg, made.key).pull('my-plan', 0), [], 'Greg reaches only his own, even with the key');
    const { backedUpPlans } = await import('../src/backup.mjs');
    assert.deepEqual((await backedUpPlans(lea, made.key)).map((x) => [x.id, x.events]), [['my-plan', 3]], 'listed for restoring');
    assert.deepEqual(await backedUpPlans(greg, made.key), []);
    const raw = pg.psql("select plan || ' ' || encode(data, 'escape') from atf_own_events");
    assert.ok(!raw.includes('my-plan') && !raw.includes('Three') && !raw.includes('task.created'), 'an admin sees no plan, no title');
    // documents: encrypted under an HMAC of their sha, each person's own
    await r.putBlob('ab'.repeat(32), Buffer.from('the fee rules'));
    await r.putBlob('ab'.repeat(32), Buffer.from('the fee rules')); // again: nothing changes
    assert.equal((await r.getBlob('ab'.repeat(32))).toString(), 'the fee rules');
    assert.equal(await backupRemote(greg, made.key).getBlob('ab'.repeat(32)), null, 'not Greg\'s');
    const blobRows = pg.psql("select id || ' ' || encode(data, 'escape') from atf_own_blobs");
    assert.ok(!blobRows.includes('ab'.repeat(32)) && !blobRows.includes('fee rules'), 'an admin sees no sha, no content');
    denied('select * from atf_own_blobs', 'greg');
    // the tables themselves: nobody in the team reads or writes them, nor makes objects in public
    denied('select * from atf_own_events', 'greg');
    denied('select * from atf_own_events', 'lea');
    denied('select * from atf_own_keys', 'greg');
    denied("insert into atf_own_keys values ('lea@example.test', '', '', '{}', 'x')", 'greg');
    denied('create function public.atf_person() returns text language sql as $$ select 1::text $$', 'greg');
    denied('create table public.mine (x int)', 'greg');
  } finally {
    for (const x of targets) await x.close();
    await pg.stop();
  }
});

test('atf team check: the token, the connection, who you are, LISTEN/NOTIFY', async (t) => {
  const { startPg } = await import('./pg-server.mjs');
  const pg = await startPg();
  if (!pg) return t.skip('no PostgreSQL to run');
  try {
    const { schemaSql } = await import('../src/remotes/postgres.mjs');
    pg.psql(schemaSql());
    pg.psql(`create role "greg@example.test" login password 'tok'; grant atf_team to "greg@example.test";`);
    const { run } = sandbox();
    const args = ['team', 'check', '--host', '127.0.0.1', '--port', String(pg.port), '--user', 'greg@example.test', '--ssl', 'require'];
    const r = run(args, { ATF_PG_PASSWORD: 'tok' }); // (no token_command: the password from the environment)
    assert.equal(r.ok, true, JSON.stringify(r.steps));
    assert.ok(r.steps.some((x) => /ATF knows you as greg@example\.test/.test(x.what)), 'a role named by email');
    assert.ok(r.steps.some((x) => /LISTEN\/NOTIFY works/.test(x.what)));
  } finally {
    await pg.stop();
  }
});

test('a directory per task: a worktree per repository on one branch, recorded by URL, rebuilt on another devpod; agents work there; older plans unchanged', async () => {
  const W = await import('../src/workspace.mjs');
  const { buildPrompt } = await import('../src/prompts.mjs');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
  // two repositories with an origin each (bare repositories stand in for GitLab)
  const remotes = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-origins-'));
  const clone = (dir, name) => {
    const bare = path.join(remotes, `${name}.git`);
    if (!fs.existsSync(bare)) {
      g(remotes, 'init', '-q', '--bare', '-b', 'main', bare);
      const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
      g(seed, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(seed, 'README'), name);
      g(seed, 'add', '.');
      g(seed, '-c', 'user.email=s@x', '-c', 'user.name=s', 'commit', '-qm', 'seed');
      g(seed, 'push', '-q', bare, 'main');
      fs.rmSync(seed, { recursive: true, force: true });
    }
    g(dir, 'clone', '-q', bare, name);
    return path.join(dir, name);
  };
  const a = sandbox();
  const root = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  assert.equal(a.run(['plan', 'show']).task_dirs, true, 'new plans have task directories');
  const pay = clone(a.dir, 'payment-service');
  clone(a.dir, 'web-app');
  a.run(['add', 'Cancellation fees']);
  a.run(['add', 'Invoice layout']);
  a.run(['add', 'Fee table', '--parent', 'T1']);
  const sub = Object.values(a.run(['plan', 'show']).tasks).find((t) => t.title === 'Fee table').id;
  // T1: two repositories, one branch
  const r = a.run(['workspace', 'T1', '--repo', pay, '--repo', path.join(a.dir, 'web-app')]);
  assert.equal(r.dir, path.join(fs.realpathSync(a.dir), 'T1-cancellation-fees'));
  assert.deepEqual(r.made.map((m) => m.name).sort(), ['payment-service', 'web-app']);
  assert.equal(g(path.join(r.dir, 'web-app'), 'rev-parse', '--abbrev-ref', 'HEAD'), `atf/${plan}/T1`);
  const ws = a.run(['show', 'T1']).workspace;
  assert.deepEqual([ws.name, ws.branch, ws.repos.map((x) => x.name).sort(), ws.person], ['T1-cancellation-fees', `atf/${plan}/T1`, ['payment-service', 'web-app'], 'lead@example.test']);
  assert.ok(ws.repos.every((x) => !x.url.startsWith(a.dir) || x.url.endsWith('.git')), 'by remote URL');
  assert.ok(!JSON.stringify(ws).includes(r.dir), 'no local path in the log');
  // worktrees of the shared clone (one per repository on the devpod: src/repos.mjs), made from Lea's clone
  assert.ok(fs.realpathSync(g(path.join(r.dir, 'web-app'), 'rev-parse', '--path-format=absolute', '--git-common-dir')).startsWith(fs.realpathSync(process.env.ATF_REPOS_DIR)), 'the shared clone');
  // T2 in parallel on payment-service: its own worktree; the coordinator is warned
  const r2 = a.run(['workspace', 'T2', '--repo', pay]);
  assert.equal(g(path.join(a.dir, 'T2-invoice-layout', 'payment-service'), 'rev-parse', '--abbrev-ref', 'HEAD'), `atf/${plan}/T2`);
  assert.match(r2.made[0].how, /a new branch from origin\/main/, 'the default branch, not what a clone has checked out');
  assert.throws(() => g(path.join(a.dir, 'T2-invoice-layout', 'payment-service'), 'rev-parse', '--abbrev-ref', '@{u}'), 'tracking nothing: a plain push never lands on main');
  const show = execFileSync('node', [ATF, 'plan', 'show'], { cwd: a.dir, env: a.env }).toString();
  assert.match(show, /task directories:[\s\S]*T1 T1-cancellation-fees[\s\S]*T2 T2-invoice-layout/);
  assert.match(show, /payment-service: changed by T1.* and T2.* at the same time/);
  // a subtask works in its parent's directory; the agent's prompt names it
  assert.deepEqual([a.run(['workspace', sub]).in, a.run(['workspace', sub]).dir], ['T1', r.dir]);
  const st = a.run(['plan', 'show']);
  assert.equal(W.workspaceOf(st, sub).task, 'T1');
  assert.match(buildPrompt({ s: st, t: st.tasks[sub], name: 'w1', mode: 'fresh', dir: r.dir }), new RegExp(`Work in ${r.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const d = a.run(['dispatch', sub, '--name', 'w1']);
  assert.ok(d.prompt.includes(r.dir), 'dispatch: the prompt names the directory');
  // work pushed on T1's branch; Greg rebuilds T1's directory on his devpod from his clones
  fs.writeFileSync(path.join(r.dir, 'payment-service', 'fees.txt'), 'fees');
  g(path.join(r.dir, 'payment-service'), 'add', '.');
  g(path.join(r.dir, 'payment-service'), '-c', 'user.email=l@x', '-c', 'user.name=l', 'commit', '-qm', 'fees');
  g(path.join(r.dir, 'payment-service'), 'push', '-q', 'origin', `atf/${plan}/T1`);
  const b = sandbox();
  const rootB = path.join(b.dir, '.atf');
  fs.mkdirSync(path.join(rootB, 'plans', plan), { recursive: true });
  fs.copyFileSync(path.join(root, 'plans', plan, 'events.jsonl'), path.join(rootB, 'plans', plan, 'events.jsonl'));
  clone(b.dir, 'payment-service'); // Greg has payment-service, not web-app
  // his devpod: his own shared clones; web-app's remote out of reach for now
  const gregRepos = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-greg-'));
  b.env.ATF_REPOS_DIR = gregRepos;
  const leaRepos = process.env.ATF_REPOS_DIR;
  process.env.ATF_REPOS_DIR = gregRepos;
  fs.renameSync(path.join(remotes, 'web-app.git'), path.join(remotes, 'web-app.away'));
  const rb = b.run(['workspace', 'T1', '--plan', plan]);
  assert.equal(rb.dir, path.join(fs.realpathSync(b.dir), 'T1-cancellation-fees'), 'under Greg\'s own project folder');
  assert.deepEqual(rb.made.map((m) => [m.name, m.how]), [['payment-service', 'the pushed branch']]);
  assert.equal(fs.readFileSync(path.join(rb.dir, 'payment-service', 'fees.txt'), 'utf8'), 'fees', 'Lea\'s pushed work');
  assert.deepEqual(rb.missing.map((m) => m.name), ['web-app']);
  // before an agent (or a task's coordinator) starts: a missing directory made here; refused, naming the clone, when it cannot be
  const stB = b.run(['plan', 'show', '--plan', plan]);
  assert.throws(() => W.ensureWorkspace(rootB, plan, stB, sub), /T1's directory cannot be made on this devpod: web-app/, 'not started in the wrong place');
  // reachable again: cloned from its URL, no clone of Greg's needed
  fs.renameSync(path.join(remotes, 'web-app.away'), path.join(remotes, 'web-app.git'));
  const eb = W.ensureWorkspace(rootB, plan, stB, sub);
  assert.deepEqual([eb.task, fs.realpathSync(eb.dir), eb.made.map((m) => m.name)], ['T1', rb.dir, ['web-app']], 'the missing repository added, for the subtask too');
  assert.deepEqual(W.ensureWorkspace(rootB, plan, stB, 'T1').made, [], 'there already: nothing done');
  assert.equal(W.ensureWorkspace(rootB, plan, { ...stB, tasks: { ...stB.tasks, T3: { id: 'T3', path: [] } } }, 'T3'), null, 'no directory recorded');
  process.env.ATF_REPOS_DIR = leaRepos;
  // an older plan: no setting, nothing said about task directories
  const old = sandbox();
  const oldRoot = path.join(old.dir, '.atf');
  const oldPlan = fs.readFileSync(path.join(oldRoot, 'current'), 'utf8').trim();
  const evf = path.join(oldRoot, 'plans', oldPlan, 'events.jsonl');
  fs.writeFileSync(evf, fs.readFileSync(evf, 'utf8').replace('"task_dirs":true,', ''));
  const oldShow = execFileSync('node', [ATF, 'plan', 'show'], { cwd: old.dir, env: old.env }).toString();
  assert.doesNotMatch(oldShow, /task directories/);
  const { coordinatorPrompt } = await import('../src/prompts.mjs');
  assert.doesNotMatch(coordinatorPrompt(old.run(['plan', 'show']), 'fresh', 'lead'), /task directories/);
  assert.match(coordinatorPrompt(st, 'fresh', 'lead'), /This plan uses task directories/);
  old.run(['plan', 'update', '--task-dirs', 'on']);
  assert.equal(old.run(['plan', 'show']).task_dirs, true, 'opted in');
  fs.rmSync(remotes, { recursive: true, force: true });
});

test('a plan\'s repositories: one clone per devpod, its checkout to read linked (read-only), recorded by URL; clones made behind ATF\'s back found', () => {
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
  const remotes = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-origins-'));
  const origin = (name) => {
    const bare = path.join(remotes, `${name}.git`);
    g(remotes, 'init', '-q', '--bare', '-b', 'main', bare);
    const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
    g(seed, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(seed, 'README'), name);
    g(seed, 'add', '.');
    g(seed, '-c', 'user.email=s@x', '-c', 'user.name=s', 'commit', '-qm', 'seed');
    g(seed, 'push', '-q', bare, 'main');
    fs.rmSync(seed, { recursive: true, force: true });
    return bare;
  };
  const shop = origin('shop');
  const docs = origin('docs-site');
  const a = sandbox();
  const repos = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-lea-'));
  a.env.ATF_REPOS_DIR = repos;
  // by URL: cloned once, its checkout to read linked into the plan's folder, recorded
  const r = a.run(['plan', 'repo', 'add', shop, '--why', 'the fee rules live here']);
  assert.equal(r.registered, true);
  assert.equal(r.link.how, 'linked');
  const link = path.join(a.dir, 'shop');
  assert.equal(fs.readFileSync(path.join(link, 'README'), 'utf8'), 'shop', 'readable in the plan\'s folder');
  assert.ok(fs.realpathSync(link).startsWith(fs.realpathSync(repos)), 'the shared checkout');
  assert.throws(() => fs.writeFileSync(path.join(link, 'README'), 'x'), 'read-only: the same for every plan');
  assert.throws(() => g(link, 'checkout', '-q', '--detach', 'HEAD~0'), 'not moved by git either');
  assert.equal(a.run(['plan', 'repo', 'add', shop]).registered, false, 'once');
  // a clone made behind ATF's back (models use git): taken in when looking (src/planrepos.mjs), marked found
  g(a.dir, 'clone', '-q', docs, 'docs-site');
  const l1 = a.run(['plan', 'repo']);
  assert.deepEqual(l1.taken.map((t) => [t.name, t.at]), [['docs-site', 'docs-site']]);
  assert.deepEqual(l1.repos.map((x) => [x.name, x.here, x.why]), [['shop', 'linked', 'the fee rules live here'], ['docs-site', 'clone', 'found: cloned into docs-site/']]);
  assert.deepEqual(l1.found, [], 'the plan\'s now');
  const r2 = a.run(['plan', 'repo', 'add', path.join(a.dir, 'docs-site')]);
  assert.deepEqual([r2.registered, r2.link.how], [false, 'clone'], 'already the plan\'s; the clone stays under its name');
  assert.deepEqual(a.run(['plan', 'repo']).found, []);
  // a task changing shop: a worktree of the shared clone; removing shop refused while it is open
  a.run(['add', 'Fees']);
  a.run(['workspace', 'T1', '--repo', link]);
  assert.match(a.runFail(['plan', 'repo', 'remove', 'shop']).error, /changed by T1/);
  a.run(['start', 'T1']);
  a.run(['done', 'T1', '-m', 'done']);
  a.run(['plan', 'repo', 'remove', 'shop']);
  assert.ok(!fs.existsSync(link), 'unlinked');
  assert.deepEqual(a.run(['plan', 'repo']).repos.map((x) => x.name), ['docs-site']);
  a.run(['plan', 'repo', 'add', shop]);
  // another devpod: the plan's log, its own clones: sync clones and links what is missing
  const b = sandbox();
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  fs.mkdirSync(path.join(b.dir, '.atf', 'plans', plan), { recursive: true });
  fs.copyFileSync(path.join(a.dir, '.atf', 'plans', plan, 'events.jsonl'), path.join(b.dir, '.atf', 'plans', plan, 'events.jsonl'));
  b.env.ATF_REPOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-greg-'));
  assert.deepEqual(b.run(['plan', 'repo', '--plan', plan]).repos.map((x) => [x.name, x.here]).sort(), [['docs-site', 'missing'], ['shop', 'missing']]);
  const sy = b.run(['plan', 'repo', 'sync', '--plan', plan]);
  assert.deepEqual(sy.links.map((x) => [x.name, x.how]).sort(), [['docs-site', 'linked'], ['shop', 'linked']]);
  assert.equal(fs.readFileSync(path.join(b.dir, 'docs-site', 'README'), 'utf8'), 'docs-site');
  // the plan shows them: read, or changed by its tasks
  const show = execFileSync('node', [ATF, 'plan', 'show', '--plan', plan], { cwd: b.dir, env: b.env }).toString();
  assert.match(show, /repositories:[\s\S]*docs-site[^\n]*read/);
  // the remote moves on: update brings the checkout to its latest
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
  g(seed, 'clone', '-q', shop, 'x');
  fs.writeFileSync(path.join(seed, 'x', 'README'), 'shop v2');
  g(path.join(seed, 'x'), '-c', 'user.email=s@x', '-c', 'user.name=s', 'commit', '-qam', 'v2');
  g(path.join(seed, 'x'), 'push', '-q', 'origin', 'main');
  b.run(['plan', 'repo', 'update', 'shop', '--plan', plan]);
  assert.equal(fs.readFileSync(path.join(b.dir, 'shop', 'README'), 'utf8'), 'shop v2');
  fs.rmSync(remotes, { recursive: true, force: true });
});

test('handing a plan\'s own clone over: its branches, stashes, tags kept in the shared clone, then it goes and its path links the checkout; refused while something would be lost', () => {
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=l@x', '-c', 'user.name=l', ...args], { cwd, stdio: 'pipe' }).toString().trim();
  const remotes = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-origins-'));
  const shop = path.join(remotes, 'shop.git');
  g(remotes, 'init', '-q', '--bare', '-b', 'main', shop);
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README'), 'shop');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n.env\n');
  g(seed, 'add', '.');
  g(seed, 'commit', '-qm', 'seed');
  g(seed, 'push', '-q', shop, 'main');
  const repos = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-'));
  // Lea's plan: her own clone, working on a branch not pushed, a stash, a tag, build output and a .env
  const a = sandbox();
  a.env.ATF_REPOS_DIR = repos;
  g(a.dir, 'clone', '-q', shop, 'shop');
  const mine = path.join(a.dir, 'shop');
  g(mine, 'checkout', '-qb', 'feature/fees');
  fs.writeFileSync(path.join(mine, 'fees.txt'), 'fees');
  g(mine, 'add', '.');
  g(mine, 'commit', '-qm', 'fees');
  const fees = g(mine, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(mine, 'README'), 'half done');
  g(mine, 'stash', '-q');
  g(mine, 'tag', 'v1');
  fs.mkdirSync(path.join(mine, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(mine, 'node_modules', 'x', 'i.js'), 'x'.repeat(5000));
  fs.writeFileSync(path.join(mine, '.env'), 'SECRET=1');
  // what it would do: nothing done
  const dry = a.run(['plan', 'repo', 'hand-over', 'shop']);
  assert.equal(dry.dry, true);
  const rep = dry.clones[0];
  assert.deepEqual(rep.blockers, []);
  assert.deepEqual(rep.branches.map((b) => [b.name, b.how, b.pushed]).sort(), [['feature/fees', 'new', false], ['main', 'new', true]]);
  assert.equal(rep.stashes, 1);
  assert.deepEqual(rep.ignored.map((i) => [i.path, i.built]), [['.env', false], ['node_modules', true]], 'build output rebuilt, .env kept aside: said first');
  assert.ok(fs.statSync(mine).isDirectory() && !fs.lstatSync(mine).isSymbolicLink(), 'nothing done without --yes');
  // not while something would be lost
  fs.writeFileSync(path.join(mine, 'new.txt'), 'x');
  assert.match(a.runFail(['plan', 'repo', 'hand-over', 'shop', '--yes']).clones[0].blockers[0], /changes not committed/);
  fs.rmSync(path.join(mine, 'new.txt'));
  // handed over
  const done = a.run(['plan', 'repo', 'hand-over', 'shop', '--yes']).clones[0];
  assert.equal(done.done, true);
  assert.ok(fs.lstatSync(mine).isSymbolicLink(), 'its path links the checkout to read');
  assert.equal(fs.readFileSync(path.join(mine, 'README'), 'utf8'), 'shop');
  const bare = fs.readdirSync(repos, { recursive: true }).map((f) => path.join(repos, f)).find((f) => f.endsWith('shop.git') && fs.existsSync(path.join(f, 'HEAD')));
  assert.equal(g(bare, 'rev-parse', 'refs/heads/feature/fees'), fees, 'the branch not pushed: kept');
  assert.equal(fs.readFileSync(path.join(a.dir, '.atf', 'kept', 'shop', '.env'), 'utf8'), 'SECRET=1', 'its .env moved aside, not lost');
  assert.ok(g(bare, 'rev-parse', 'refs/atf/stash/shop/0'), 'the stash: kept as a ref');
  assert.ok(g(bare, 'rev-parse', 'refs/tags/v1'), 'the tag');
  assert.deepEqual(a.run(['plan', 'repo']).repos.map((r) => [r.name, r.here]), [['shop', 'linked']], 'the plan\'s now');
  assert.deepEqual(a.run(['plan', 'repo', 'hand-over', '--all']).clones, [], 'nothing left to hand over');
  // a task directory from it carries on the branch
  a.run(['add', 'Fees']);
  const ws = a.run(['workspace', 'T1', '--repo', mine, '--branch', 'feature/fees']);
  assert.equal(fs.readFileSync(path.join(ws.dir, 'shop', 'fees.txt'), 'utf8'), 'fees');
  // Greg's plan on the same devpod (another folder): his clone, a branch of the same name that differs
  const b = sandbox();
  b.env.ATF_REPOS_DIR = repos;
  g(b.dir, 'clone', '-q', shop, 'shop');
  const his = path.join(b.dir, 'shop');
  g(his, 'checkout', '-qb', 'feature/fees');
  fs.writeFileSync(path.join(his, 'other.txt'), 'other');
  g(his, 'add', '.');
  g(his, 'commit', '-qm', 'other');
  assert.match(b.run(['plan', 'repo', 'hand-over', '--all']).clones[0].blockers.join(), /differ from the shared clone's of the same name \(feature\/fees\)/);
  g(his, 'branch', '-qm', 'feature/fees', 'feature/other-fees');
  const hd = b.run(['plan', 'repo', 'hand-over', '--all', '--yes']).clones[0];
  assert.equal(hd.done, true);
  assert.ok(hd.freed > 0, 'its disk freed');
  assert.ok(g(bare, 'rev-parse', 'refs/heads/feature/other-fees'), 'his branch with Lea\'s in the one clone');
  fs.rmSync(remotes, { recursive: true, force: true });
});

test('atf disk: task directories with their size and whether each can go; removed when nothing would be lost, back with atf workspace', async () => {
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=l@x', '-c', 'user.name=l', ...args], { cwd, stdio: 'pipe' }).toString().trim();
  const remotes = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-origins-'));
  const shop = path.join(remotes, 'shop.git');
  g(remotes, 'init', '-q', '--bare', '-b', 'main', shop);
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README'), 'shop');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n.env\n');
  g(seed, 'add', '.');
  g(seed, 'commit', '-qm', 'seed');
  g(seed, 'push', '-q', shop, 'main');
  const a = sandbox();
  a.env.ATF_REPOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-'));
  a.run(['plan', 'repo', 'add', shop]);
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  const link = path.join(a.dir, 'shop');
  for (const t of ['Merged', 'Not pushed', 'Half done']) a.run(['add', t]);
  const dir = {};
  for (const id of ['T1', 'T2', 'T3']) dir[id] = a.run(['workspace', id, '--repo', link]).dir;
  const commit = (id, file) => {
    const at = path.join(dir[id], 'shop');
    fs.writeFileSync(path.join(at, file), id);
    g(at, 'add', '.');
    g(at, 'commit', '-qm', id);
    return at;
  };
  // T1: merged into main, done
  const t1 = commit('T1', 'one.txt');
  g(t1, 'push', '-q', 'origin', 'HEAD:main');
  g(t1, 'fetch', '-q', 'origin');
  a.run(['start', 'T1']);
  a.run(['done', 'T1', '-m', 'merged']);
  // T2: committed, not pushed; its build output, a .env, an agent's notes beside the repository
  const t2 = commit('T2', 'two.txt');
  fs.mkdirSync(path.join(t2, 'node_modules'));
  fs.writeFileSync(path.join(t2, 'node_modules', 'x.js'), 'x'.repeat(4000));
  fs.writeFileSync(path.join(t2, '.env'), 'TOKEN=1');
  fs.writeFileSync(path.join(dir.T2, 'notes.md'), 'what I found');
  // T3: changes not committed
  fs.writeFileSync(path.join(dir.T3, 'shop', 'README'), 'half');
  const d = a.run(['disk']);
  const row = (id) => d.plans[0].dirs.find((x) => x.task === id);
  assert.equal(d.plans[0].dirs[0].task, 'T1', 'a finished task whose work is merged first');
  assert.deepEqual([row('T1').canGo, row('T1').repos[0].state], [true, 'merged']);
  assert.deepEqual([row('T2').canGo, row('T2').finished, row('T2').holds, row('T2').repos[0].state], [false, false, [], 'local'], 'nothing would be lost, but T2 is open: its agent works there');
  assert.deepEqual(row('T2').kept.map((k) => k.path).sort(), ['notes.md', path.join('shop', '.env')], 'build output is rebuilt; the rest kept aside');
  assert.equal(row('T3').canGo, false);
  assert.match(row('T3').holds[0], /changes not committed/);
  assert.ok(row('T2').size > 0);
  // something working in T2's directory keeps it
  const sleeper = spawn('sleep', ['30'], { cwd: dir.T2, stdio: 'ignore' });
  try {
    const busy = a.runFail(['disk', 'remove', 'T2', '--open', '--yes']);
    assert.match(busy.dirs[0].holds.join(), /in use: sleep/);
    assert.ok(fs.existsSync(dir.T2));
  } finally {
    sleeper.kill();
  }
  // without --yes: what it would do
  const dry = a.run(['disk', 'remove', '--can-go']);
  assert.deepEqual(dry.dirs.map((x) => x.task), ['T1'], 'finished tasks only');
  assert.ok(fs.existsSync(dir.T1));
  const done = a.run(['disk', 'remove', '--can-go', '--yes']);
  assert.ok(done.freed > 0);
  assert.ok(!fs.existsSync(dir.T1) && fs.existsSync(dir.T2) && fs.existsSync(dir.T3), 'the open ones stay');
  // an open task's directory by name: refused, unless asked for with --open
  assert.match(execFileSync('node', [ATF, 'disk', 'remove', 'T2'], { cwd: a.dir, env: a.env }).toString(), /open \(todo\): its agent works here; atf disk remove T2 --open/);
  assert.equal(a.runFail(['disk', 'remove', 'T2', '--yes']).dirs[0].finished, false);
  assert.ok(fs.existsSync(dir.T2));
  a.run(['disk', 'remove', 'T2', '--open', '--yes']);
  assert.ok(!fs.existsSync(dir.T2) && fs.existsSync(dir.T3), 'T3 stays: changes not committed');
  assert.equal(fs.readFileSync(path.join(a.dir, '.atf', 'kept', path.basename(dir.T2), 'shop', '.env'), 'utf8'), 'TOKEN=1');
  assert.equal(fs.readFileSync(path.join(a.dir, '.atf', 'kept', path.basename(dir.T2), 'notes.md'), 'utf8'), 'what I found');
  // back when someone starts on it: its branch was kept
  a.run(['workspace', 'T2']);
  assert.equal(fs.readFileSync(path.join(dir.T2, 'shop', 'two.txt'), 'utf8'), 'T2');
  // every plan here, and the shared clones
  const all = a.run(['disk', '--all']);
  assert.equal(all.shared.length, 1);
  assert.equal(all.shared[0].worktrees.length, 2, 'T2 and T3');
  assert.match(execFileSync('node', [ATF, 'disk', '--all'], { cwd: a.dir, env: a.env }).toString(), /shared clones/);
  // atf-web: the plan's task directories with their disk; one removed with its button
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfw-')), 'sd.sock');
  const saved = { ...process.env };
  Object.assign(process.env, a.env, { ATF_SESSIOND_SOCKET: sock, ATF_SESSIONS_STATE_DIR: path.join(a.dir, 'sessions-state'), ATF_ACTOR: '', ATF_ROLE: '' });
  delete process.env.HERDR_ENV;
  const { startWebServer } = await import('../adapters/web/server.mjs');
  const { call } = await import('../src/sessions.mjs');
  const w = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150 });
  const H = { cookie: 'atf_token=tok' };
  const qs = `root=${encodeURIComponent(fs.realpathSync(path.join(a.dir, '.atf')))}&plan=${plan}`;
  try {
    const wd = await (await fetch(`http://127.0.0.1:${w.port}/api/disk?${qs}`, { headers: H })).json();
    assert.deepEqual(wd.dirs.map((x) => [x.task, x.here, x.canGo]), [['T2', true, false], ['T3', true, false], ['T1', false, false]], 'open tasks: no Remove');
    // T2 finished: its Remove
    a.run(['start', 'T2']);
    a.run(['done', 'T2', '-m', 'done']);
    const r = await fetch(`http://127.0.0.1:${w.port}/api/disk/remove`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ root: fs.realpathSync(path.join(a.dir, '.atf')), plan, tasks: ['T2', 'T3'] }) });
    const rr = await r.json();
    assert.equal(r.status, 409, 'not all of them');
    assert.deepEqual(rr.dirs.map((x) => [x.task, x.removed]), [['T2', true], ['T3', false]]);
    assert.match(rr.dirs[1].error, /T3-half-done stays: shop: changes not committed \(1: README\)/, 'what would be lost first; the file named whole');
    assert.ok(!fs.existsSync(dir.T2) && fs.existsSync(dir.T3));
    // closing the plan offers its directories: an open task's too now (T4), not what would be lost (T3)
    a.run(['add', 'Later']);
    dir.T4 = a.run(['workspace', 'T4', '--repo', link]).dir;
    const root = fs.realpathSync(path.join(a.dir, '.atf'));
    const post = (u, b) => fetch(`http://127.0.0.1:${w.port}/api/${u}`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((x) => x.json());
    const closed = await post('action', { root, plan, action: 'close-plan', status: 'cancelled' });
    assert.deepEqual([closed.ok, closed.disk.count, closed.disk.canGo], [true, 2, 1]);
    assert.match(closed.message, /2 task directories still on this devpod: its page offers to remove 1 of them/);
    const after = await (await fetch(`http://127.0.0.1:${w.port}/api/disk?${qs}`, { headers: H })).json();
    assert.deepEqual(after.dirs.filter((x) => x.here).map((x) => [x.task, x.canGo]).sort(), [['T3', false], ['T4', true]]);
    assert.deepEqual((await post('disk/remove', { root, plan, canGo: true })).dirs.map((x) => [x.task, x.removed]), [['T4', true]]);
    assert.ok(!fs.existsSync(dir.T4) && fs.existsSync(dir.T3));
    // reopened: the open tasks' directories removed at closing made again
    const re = a.run(['plan', 'status', 'active']);
    assert.deepEqual([re.restored.map((x) => x.task), re.failed], [['T4'], []]);
    assert.ok(fs.existsSync(path.join(dir.T4, 'shop', 'README')), 'T4 back on its branch');
    // the CLI says the same when it closes
    fs.writeFileSync(path.join(dir.T3, 'shop', 'README'), 'shop');
    const human = { ATF_ACTOR: 'human', ATF_ROLE: 'human' }; // closing: the human's
    const c = a.run(['plan', 'status', 'completed'], human);
    assert.deepEqual([c.disk.count, c.disk.canGo], [2, 2]);
    a.run(['disk', 'remove', 'T4', '--yes']);
    // reopened in atf-web: the same
    const re2 = await post('action', { root, plan, action: 'reopen-plan' });
    assert.match(re2.message, /reopened .*; task directories back: T4/);
    assert.ok(fs.existsSync(dir.T4));
    assert.match(execFileSync('node', [ATF, 'plan', 'status', 'completed'], { cwd: a.dir, env: { ...a.env, ...human } }).toString(), /2 task directories still here .*atf disk remove --can-go frees/);
  } finally {
    await w.close();
    try {
      call({ op: 'shutdown' });
    } catch {}
    process.env = saved;
  }
  fs.rmSync(remotes, { recursive: true, force: true });
});

test('a clone made behind ATF\'s back is taken in (found); atf-web lists the plan\'s own clones, hands one over, adds a repository', async () => {
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=l@x', '-c', 'user.name=l', ...args], { cwd, stdio: 'pipe' }).toString().trim();
  const remotes = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-origins-'));
  const origin = (name) => {
    const bare = path.join(remotes, `${name}.git`);
    g(remotes, 'init', '-q', '--bare', '-b', 'main', bare);
    const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
    g(seed, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(seed, 'README'), name);
    g(seed, 'add', '.');
    g(seed, 'commit', '-qm', 'seed');
    g(seed, 'push', '-q', bare, 'main');
    return bare;
  };
  const shop = origin('shop');
  const mail = origin('mail');
  const a = sandbox();
  a.env.ATF_REPOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-'));
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  // an agent clones the repository into the plan's folder itself, and works on a branch there
  g(a.dir, 'clone', '-q', shop, 'shop-mine');
  const mine = path.join(a.dir, 'shop-mine');
  g(mine, 'checkout', '-qb', 'spike');
  fs.writeFileSync(path.join(mine, 'spike.txt'), 'x');
  g(mine, 'add', '.');
  g(mine, 'commit', '-qm', 'spike');
  // looking at the plan's repositories takes it in: registered by its URL, marked found
  const l = a.run(['plan', 'repo', 'list']);
  assert.deepEqual(l.taken.map((t) => [t.name, t.at]), [['shop', 'shop-mine']]);
  assert.deepEqual([l.repos.length, l.found.length], [1, 0], 'the plan\'s now, not found again');
  assert.equal(a.run(['plan', 'repo', 'list']).taken.length, 0, 'once');
  const st = JSON.parse(fs.readFileSync(path.join(a.dir, '.atf', 'plans', plan, 'state.json'), 'utf8'));
  assert.deepEqual(Object.values(st.repos).map((r) => [r.found, r.at]), [[true, 'shop-mine']]);
  // atf-web
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'atfw-')), 'sd.sock');
  const saved = { ...process.env };
  Object.assign(process.env, a.env, { ATF_SESSIOND_SOCKET: sock, ATF_SESSIONS_STATE_DIR: path.join(a.dir, 'sessions-state'), ATF_ACTOR: '', ATF_ROLE: '' });
  delete process.env.HERDR_ENV;
  const { startWebServer } = await import('../adapters/web/server.mjs');
  const { call } = await import('../src/sessions.mjs');
  const w = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150 });
  const H = { cookie: 'atf_token=tok' };
  const root = fs.realpathSync(path.join(a.dir, '.atf'));
  const qs = (x) => new URLSearchParams({ root, plan, ...x }).toString();
  const post = (u, b) => fetch(`http://127.0.0.1:${w.port}/api/${u}`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ root, plan, ...b }) });
  try {
    const d = await (await fetch(`http://127.0.0.1:${w.port}/api/disk?${qs({})}`, { headers: H })).json();
    assert.deepEqual(d.clones.map((c) => [c.at, c.name, c.found, c.size > 0]), [['shop-mine', 'shop', true, true]]);
    // what handing it over would do, then done: its branch in the shared clone, a link in its place
    const rep = await (await fetch(`http://127.0.0.1:${w.port}/api/handover?${qs({ at: 'shop-mine' })}`, { headers: H })).json();
    assert.deepEqual([rep.ok, rep.blockers, rep.branches.map((b) => b.name).sort()], [true, [], ['main', 'spike']]);
    assert.equal((await post('handover', { at: '../elsewhere' })).status, 404, 'only the plan\'s own clones');
    const done = await (await post('handover', { at: 'shop-mine' })).json();
    assert.equal(done.ok, true);
    assert.ok(fs.lstatSync(mine).isSymbolicLink(), 'a link now');
    const { sharedClone } = await import('../src/repos.mjs');
    assert.ok(execFileSync('git', ['branch', '--list', 'spike'], { cwd: sharedClone(shop) }).toString().includes('spike'), 'its branch kept');
    // Add: a repository by its URL, why with it
    const add = await (await post('repos/add', { repo: mail, why: 'the reminder emails' })).json();
    assert.deepEqual([add.ok, add.registered, add.repo.name], [true, true, 'mail']);
    assert.ok(fs.existsSync(path.join(a.dir, 'mail', 'README')), 'its checkout linked into the plan\'s folder');
    assert.match((await (await post('repos/add', { repo: path.join(a.dir, 'nothing') })).json()).message, /not a git repository|could not/);
    const tm = a.run(['plan', 'repo', 'list']).repos.map((r) => [r.name, r.why]);
    assert.deepEqual(tm.sort(), [['mail', 'the reminder emails'], ['shop', 'found: cloned into shop-mine/']]);
  } finally {
    await w.close();
    try {
      call({ op: 'shutdown' });
    } catch {}
    process.env = saved;
  }
  fs.rmSync(remotes, { recursive: true, force: true });
});

test('leaving a shared plan: what is yours settled first (given, redirected, or to nobody), then left, synced, removed here; joining again undoes it', async () => {
  const a = sandbox(); // Lea
  const b = sandbox(); // Greg
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'greg@example.test'], { cwd: b.dir });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  a.run(['plan', 'share', '--to', `dir:${remoteDir}`]);
  a.run(['add', 'Fees', '--for', 'greg@example.test']); // T1: Greg's
  a.run(['add', 'Emails', '--for', 'greg@example.test']); // T2: Greg's
  a.run(['question', 'ask', 'Which fee for students?', '--for', 'greg@example.test']); // Q1: for Greg
  a.run(['plan', 'sync']);
  const greg = path.join(b.dir, 'work', 'fees');
  execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${remoteDir}`, '--dir', greg], { cwd: b.dir, env: b.env });
  const human = { ATF_ACTOR: 'human', ATF_ROLE: '' };
  const G = (args, env = human) => JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: greg, env: { ...b.env, ...env } }).toString());
  const Gfail = (args, env = human) => {
    try {
      execFileSync('node', [ATF, ...args, '--json'], { cwd: greg, env: { ...b.env, ...env }, stdio: 'pipe' });
    } catch (e) {
      return JSON.parse(e.stdout.toString() || '{}');
    }
    assert.fail('should have failed');
  };
  fs.mkdirSync(path.join(greg, '.atf', 'plans', plan, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(greg, '.atf', 'plans', plan, 'scratch', 'notes.txt'), 'mine');
  // what it would do: his tasks and the question for him, to settle first
  const dry = G(['plan', 'leave']);
  assert.deepEqual([dry.dry, dry.theirs.tasks.map((t) => t.id), dry.theirs.questions.map((q) => q.id), dry.blockers], [true, ['T1', 'T2'], ['Q1'], []]);
  assert.match(execFileSync('node', [ATF, 'plan', 'leave'], { cwd: greg, env: { ...b.env, ...human } }).toString(), /atf give T1 <person\|nobody>[\s\S]*atf question for Q1/);
  // refused while something is not settled; his coordinator does not leave for him
  assert.match(Gfail(['plan', 'leave', '--yes']).error, /first say who takes T1, T2, Q1/);
  assert.match(Gfail(['plan', 'leave', '--yes'], { ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator' }).error ?? '', /your person's own decision/);
  // T1 to Lea, the rest to nobody
  G(['give', 'T1', 'lead@example.test']);
  const left = G(['plan', 'leave', '--yes', '--to-nobody']);
  assert.deepEqual([left.settled.tasks, left.settled.questions], [{ T2: null }, { Q1: null }]);
  assert.ok(!fs.existsSync(path.join(greg, '.atf', 'plans', plan)), 'nothing of it here');
  assert.equal(fs.readFileSync(path.join(left.keptScratch, 'notes.txt'), 'utf8'), 'mine', 'his scratch kept aside');
  // Lea sees it
  a.run(['plan', 'sync']);
  const { loadPlan } = await import('../src/store.mjs');
  let st = loadPlan(rootA, plan);
  assert.deepEqual([st.tasks.T1.holder, st.tasks.T2.holder, st.fquestions.Q1.for, Object.keys(st.left)], ['lead@example.test', null, null, ['greg@example.test']]);
  assert.ok((await import('../src/store.mjs')).readEvents(rootA, plan).some((e) => e.type === 'plan.left' && e.data.message === 'greg@example.test left the plan'));
  // joining again undoes it
  const j = JSON.parse(execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${remoteDir}`, '--dir', greg, '--json'], { cwd: b.dir, env: b.env }).toString());
  assert.equal(j.back, true);
  G(['plan', 'sync']);
  a.run(['plan', 'sync']);
  assert.deepEqual(loadPlan(rootA, plan).left, {});
  // a plan of your own is closed, not left
  a.run(['plan', 'new', 'Solo']);
  assert.match(a.runFail(['plan', 'leave']).error, /not shared: a plan of your own is closed, not left/);
  fs.rmSync(remoteDir, { recursive: true, force: true });
});

test('inviting someone to a shared plan: in its log, found by their email on the team\'s server, taken up by joining, withdrawn', async () => {
  const a = sandbox(); // Lea (lead@example.test)
  const b = sandbox(); // Greg
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'greg@example.test'], { cwd: b.dir });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const from = `dir:${remoteDir}`;
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  const human = { ATF_ACTOR: 'human', ATF_ROLE: '' };
  const run = (x, args, env = human, cwd = x.dir) => {
    try {
      return JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd, env: { ...x.env, ...env }, stdio: 'pipe' }).toString());
    } catch (e) {
      return JSON.parse(e.stdout.toString() || '{}');
    }
  };
  // a private plan: share it first
  assert.match(run(a, ['plan', 'invite', 'greg@example.test']).error, /is not shared: share it first/);
  a.run(['plan', 'share', '--to', from]);
  assert.match(run(a, ['plan', 'invite', 'greg']).error, /an email address/);
  assert.match(run(a, ['plan', 'invite', 'greg@example.test'], { ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator' }).error, /your person's own decision/);
  const inv = run(a, ['plan', 'invite', 'Greg@Example.test', '-m', 'the fee rules need you']);
  assert.deepEqual([inv.ok, inv.email, inv.again], [true, 'greg@example.test', false]);
  run(a, ['plan', 'invite', 'mia@example.test']);
  a.run(['plan', 'sync']);
  const listed = run(a, ['plan', 'invite']);
  assert.deepEqual(listed.invites.map((x) => [x.email, x.note, !!x.joined]), [['greg@example.test', 'the fee rules need you', false], ['mia@example.test', null, false]]);
  // Greg finds it on the server by his email, nothing of the plan on his devpod yet
  const mine = run(b, ['invites', '--from', from]);
  assert.deepEqual(mine.invites.map((x) => [x.plan, x.note]), [[plan, 'the fee rules need you']]);
  // the people to invite, from the folder's logs: whoever wrote to a shared plan
  const { dirRemote } = await import('../src/remotes/dir.mjs');
  assert.ok(dirRemote({ path: remoteDir }).listPeople().some((x) => x.email === 'lead@example.test'));
  assert.ok(mine.invites[0].title);
  // joining takes it up: gone from his invites, Lea sees him joined
  const greg = path.join(b.dir, 'work', 'fees');
  const j = JSON.parse(execFileSync('node', [ATF, 'plan', 'join', plan, '--from', from, '--dir', greg, '--json'], { cwd: b.dir, env: b.env }).toString());
  assert.equal(j.invited, true);
  assert.deepEqual(run(b, ['invites', '--from', from]).invites, [], 'joined: here already');
  execFileSync('node', [ATF, 'plan', 'sync'], { cwd: greg, env: { ...b.env, ...human } });
  a.run(['plan', 'sync']);
  const { loadPlan } = await import('../src/store.mjs');
  assert.ok(loadPlan(rootA, plan).invites['greg@example.test'].joined, 'Lea sees Greg joined');
  assert.match(run(a, ['plan', 'invite', 'greg@example.test']).error, /joined|on .* already/);
  // withdrawn: gone from Mia's invites
  const mia = sandbox();
  execFileSync('git', ['init', '-q'], { cwd: mia.dir });
  execFileSync('git', ['config', 'user.email', 'mia@example.test'], { cwd: mia.dir });
  assert.equal(run(mia, ['invites', '--from', from]).invites.length, 1);
  assert.equal(run(a, ['plan', 'invite', '--withdraw', 'mia@example.test']).withdrawn, true);
  a.run(['plan', 'sync']);
  assert.deepEqual(run(mia, ['invites', '--from', from]).invites, []);
  assert.match(run(a, ['plan', 'invite', '--withdraw', 'mia@example.test']).error, /is not invited/);
});

test('putting a plan away: its task directories go, a shared plan\'s documents too; read-only meanwhile, its log kept to look at; continue syncs it; refused while something would be lost', async () => {
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=l@x', '-c', 'user.name=l', ...args], { cwd, stdio: 'pipe' }).toString().trim();
  const remotes = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-origins-'));
  const shop = path.join(remotes, 'shop.git');
  g(remotes, 'init', '-q', '--bare', '-b', 'main', shop);
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README'), 'shop');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.env\nnode_modules/\n');
  g(seed, 'add', '.');
  g(seed, 'commit', '-qm', 'seed');
  g(seed, 'push', '-q', shop, 'main');
  const a = sandbox();
  a.env.ATF_REPOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-'));
  const root = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  a.run(['plan', 'share', '--to', `dir:${remoteDir}`]);
  a.run(['plan', 'repo', 'add', shop]);
  a.run(['add', 'Fees']);
  a.run(['add', 'Emails']);
  const d1 = a.run(['workspace', 'T1', '--repo', path.join(a.dir, 'shop')]).dir;
  const d2 = a.run(['workspace', 'T2', '--repo', path.join(a.dir, 'shop')]).dir;
  const t2 = path.join(d2, 'shop');
  fs.writeFileSync(path.join(t2, 'emails.txt'), 'x');
  g(t2, 'add', '.');
  g(t2, 'commit', '-qm', 'emails'); // T2 open, its work committed
  fs.writeFileSync(path.join(t2, '.env'), 'K=1'); // ignored, not built: set aside, back on continue
  fs.mkdirSync(path.join(t2, 'node_modules'));
  fs.writeFileSync(path.join(t2, 'node_modules', 'x'), 'built'); // built: just goes
  fs.writeFileSync(path.join(d1, 'NOTES.md'), 'notes'); // beside the repositories: set aside too
  const pd = path.join(root, 'plans', plan);
  fs.writeFileSync(path.join(pd, 'docs', 'notes.md'), '# notes'); // a document, synced on the way
  fs.mkdirSync(path.join(pd, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(pd, 'scratch', 'data.csv'), '1,2'); // only this devpod has it
  // something that would be lost holds it: changes not committed in T1's checkout
  fs.writeFileSync(path.join(d1, 'shop', 'README'), 'half');
  const held = a.runFail(['plan', 'away', '--yes']);
  assert.match(held.blockers.join(), /T1 \(T1-fees\): shop: changes not committed/);
  assert.ok(fs.existsSync(d1) && fs.existsSync(path.join(pd, 'events.jsonl')), 'nothing done');
  g(path.join(d1, 'shop'), 'checkout', '--', 'README');
  // what it would do, then done
  const dry = a.run(['plan', 'away']);
  assert.deepEqual([dry.dry, dry.shared, dry.blockers, dry.dirs.map((x) => x.task).sort()], [true, true, [], ['T1', 'T2']]);
  assert.ok(dry.copy > 0 && dry.scratch > 0);
  const done = a.run(['plan', 'away', '--yes']);
  assert.equal(done.done, true);
  assert.ok(!fs.existsSync(d1) && !fs.existsSync(d2), 'open tasks\' directories too');
  assert.ok(!fs.existsSync(path.join(pd, 'docs')) && fs.existsSync(path.join(pd, 'away.json')), 'its documents gone');
  assert.equal(fs.readFileSync(path.join(pd, 'scratch', 'data.csv'), 'utf8'), '1,2', 'scratch: only this devpod has it');
  // looked at while put away, as it was; not changed
  assert.deepEqual(Object.keys(a.run(['plan', 'show']).tasks), ['T1', 'T2']);
  assert.match(a.runFail(['add', 'More']).error ?? '', /put away on this devpod: read-only until you continue it/);
  // meanwhile another devpod adds a task (pushed to the remote directly, as its sync would)
  const { dirRemote } = await import('../src/remotes/dir.mjs');
  const rem = dirRemote({ kind: 'dir', path: remoteDir });
  const last = (await rem.pull(plan, 0)).at(-1);
  await rem.push(plan, [{ seq: last.seq + 1, ts: new Date().toISOString(), type: 'task.created', task: 'T3', actor: { id: 'greg', role: 'coordinator', person: 'greg@example.test' }, data: { title: 'Reports' } }], last.seq);
  const list = a.run(['plan', 'list']);
  assert.equal(list.find((p) => p.id === plan).away.shared, true, 'listed as put away');
  assert.match(execFileSync('node', [ATF, 'plan', 'list'], { cwd: a.dir, env: a.env }).toString(), /put away .* atf plan continue/);
  // continue: synced (what others did meanwhile), the documents with it; the open tasks' directories made again
  const c = a.run(['plan', 'continue', plan]);
  assert.ok(c.events > 0);
  assert.deepEqual([c.restored.map((x) => x.task).sort(), c.failed], [['T1', 'T2'], []]);
  assert.ok(fs.existsSync(path.join(d1, 'shop', 'README')), 'T1\'s directory back');
  assert.ok(!fs.existsSync(path.join(pd, 'away.json')));
  assert.deepEqual(Object.keys(a.run(['plan', 'show']).tasks), ['T1', 'T2', 'T3'], 'Greg\'s task came');
  a.run(['add', 'More']); // writable again
  assert.equal(fs.readFileSync(path.join(pd, 'docs', 'notes.md'), 'utf8'), '# notes');
  assert.equal(fs.readFileSync(path.join(t2, 'emails.txt'), 'utf8'), 'x', 'T2\'s directory back, its work on its branch');
  assert.deepEqual(Object.fromEntries(c.restored.map((x) => [x.task, x.files])), { T1: ['NOTES.md'], T2: [path.join('shop', '.env')] });
  assert.equal(fs.readFileSync(path.join(t2, '.env'), 'utf8'), 'K=1', 'the .env back');
  assert.equal(fs.readFileSync(path.join(d1, 'NOTES.md'), 'utf8'), 'notes');
  assert.ok(!fs.existsSync(path.join(t2, 'node_modules')), 'build output not');
  assert.ok(!fs.existsSync(path.join(a.dir, '.atf', 'kept', 'T2-emails')), 'nothing left kept');
  // never over a file that is there: left kept, said
  const { restoreKept } = await import('../src/workspace.mjs');
  fs.mkdirSync(path.join(a.dir, '.atf', 'kept', 'T2-emails', 'shop'), { recursive: true });
  fs.writeFileSync(path.join(a.dir, '.atf', 'kept', 'T2-emails', 'shop', '.env'), 'OLD');
  assert.deepEqual(restoreKept(d2, a.dir), { back: [], left: [path.join('shop', '.env')] });
  assert.equal(fs.readFileSync(path.join(t2, '.env'), 'utf8'), 'K=1');
  // a solo plan: its folder stays, only its task directories go
  a.run(['plan', 'new', 'Solo']);
  const solo = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  a.run(['add', 'Thing']);
  const d3 = a.run(['workspace', 'T1', '--repo', path.join(a.dir, 'shop')]).dir;
  const s = a.run(['plan', 'away', '--yes']);
  assert.equal(s.shared, false);
  assert.ok(!fs.existsSync(d3));
  assert.ok(fs.existsSync(path.join(root, 'plans', solo, 'events.jsonl')), 'the log stays');
  assert.equal(a.run(['plan', 'list']).find((p) => p.id === solo).away.shared, false);
  assert.deepEqual(a.run(['plan', 'continue', solo]).restored.map((x) => x.task), ['T1']);
  assert.ok(fs.existsSync(d3), 'the solo plan\'s directory back');
  assert.equal(a.run(['plan', 'list']).find((p) => p.id === solo).away, null);
  fs.rmSync(remotes, { recursive: true, force: true });
});

test('atf spawn: an agent starts in its task\'s directory (its parent\'s for a subtask), else the project folder', async () => {
  const { dir, run } = sandbox();
  const root = path.join(dir, '.atf');
  const planId = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  run(['add', 'Fees']);
  run(['add', 'Fee table', '--parent', 'T1']);
  run(['add', 'Docs only']);
  // a recorded directory (another way it can be there: made, then recorded)
  fs.mkdirSync(path.join(dir, 'T1-fees'));
  const { transact, resolveActor } = await import('../src/store.mjs');
  const { launchAgent } = await import('../src/launch.mjs');
  const saved = { ...process.env };
  Object.assign(process.env, { ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', ATF_AGENT_KIND: '', ATF_REGISTRY: path.join(dir, 'registry.json') });
  const opened = [];
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-hb-'));
  const backend = {
    name: 'fake', config: () => ({ agent_kind: 'pi' }), stateDir: () => state, socket: () => null, agents: () => new Map(), local: () => true, find: () => null,
    nameTaken: () => false, sessionRef: () => null, begin: () => true, prompt: () => true, close: () => {}, interrupt: () => {},
    open: (o) => (opened.push(o), { handle: `h${opened.length}` }),
  };
  try {
    transact(root, planId, resolveActor({ id: 'lead', role: 'coordinator' }), () => [{ type: 'task.workspace', task: 'T1', data: { name: 'T1-fees', branch: `atf/${planId}/T1`, repos: [] } }]);
    launchAgent({ backend, root, planId, taskId: 'T2', name: 'w1' });
    assert.equal(fs.realpathSync(opened.at(-1).cwd), fs.realpathSync(path.join(dir, 'T1-fees')), 'the subtask: in its parent\'s directory');
    launchAgent({ backend, root, planId, taskId: 'T3', name: 'w2' });
    assert.equal(fs.realpathSync(opened.at(-1).cwd), fs.realpathSync(dir), 'no directory: the project folder');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('snapshots: a task with a directory covers only its repositories, others skip task directories; on another devpod its pushed branch stands in', async () => {
  const { planChanges } = await import('../src/changes.mjs');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
  const remotes = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-origins-'));
  const bare = path.join(remotes, 'payment-service.git');
  g(remotes, 'init', '-q', '--bare', '-b', 'main', bare);
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-seed-'));
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README'), 'pay');
  g(seed, 'add', '.');
  g(seed, '-c', 'user.email=s@x', '-c', 'user.name=s', 'commit', '-qm', 'seed');
  g(seed, 'push', '-q', bare, 'main');
  const a = sandbox();
  const root = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  g(a.dir, 'clone', '-q', bare, 'payment-service');
  a.run(['add', 'Fees']);
  a.run(['add', 'Docs']);
  a.run(['workspace', 'T1', '--repo', path.join(a.dir, 'payment-service')]);
  a.run(['start', 'T1']);
  a.run(['start', 'T2']);
  const snaps = (id) => a.run(['show', id]).snapshots.start.repos;
  assert.deepEqual(snaps('T1').map((r) => r.path), [path.join('T1-fees', 'payment-service')], 'only its own directory');
  assert.match(snaps('T1')[0].url, /payment-service\.git$/, 'with its URL');
  assert.deepEqual(snaps('T2').map((r) => r.path), ['payment-service'], 'not T1\'s checkout');
  // T1's work: committed and pushed on its branch
  const wt = path.join(a.dir, 'T1-fees', 'payment-service');
  fs.writeFileSync(path.join(wt, 'fees.txt'), 'fees');
  g(wt, 'add', '.');
  g(wt, '-c', 'user.email=l@x', '-c', 'user.name=l', 'commit', '-qm', 'fees');
  g(wt, 'push', '-q', 'origin', `atf/${plan}/T1`);
  a.run(['done', 'T1', '-m', 'ok']);
  a.run(['done', 'T2', '-m', 'nothing to change']);
  // the plan's repositories: where its tasks worked (T1 changed it; T2 did not touch it)
  const reposA = a.run(['plan', 'show']).repositories;
  assert.deepEqual(reposA.map((r) => [r.name, r.changed, r.tasks.map((x) => [x.task, x.how, x.branch]), r.here]), [['payment-service', true, [['T1', 'changed', `atf/${plan}/T1`]], true]]);
  assert.match(reposA[0].url, /payment-service\.git$/);
  assert.deepEqual(a.run(['show', 'T1']).repositories.map((r) => r.name), ['payment-service']);
  assert.deepEqual(a.run(['show', 'T2']).repositories, [], 'nothing changed there');
  assert.match(execFileSync('node', [ATF, 'show', 'T1'], { cwd: a.dir, env: a.env }).toString(), /worked in: payment-service/);
  const here = await planChanges(a.dir, a.run(['plan', 'show']), { only: 'T1' });
  assert.deepEqual(here.tasks.T1.map((s) => [s.rel, s.elsewhere ?? false, s.files.map((f) => f.path ?? f)]).map((x) => [x[0], x[1]]), [[path.join('T1-fees', 'payment-service'), false]], 'here: its snapshots');
  // Greg's devpod: the plan, his clone; the snapshots' commits are not there
  const b = sandbox();
  const rootB = path.join(b.dir, '.atf');
  fs.mkdirSync(path.join(rootB, 'plans', plan), { recursive: true });
  fs.copyFileSync(path.join(root, 'plans', plan, 'events.jsonl'), path.join(rootB, 'plans', plan, 'events.jsonl'));
  b.env.ATF_REPOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-repos-greg-')); // his devpod's shared clones
  // not cloned here: he still sees where the work was
  assert.deepEqual(b.run(['plan', 'show', '--plan', plan]).repositories.map((r) => [r.name, r.here]), [['payment-service', false]]);
  assert.match(execFileSync('node', [ATF, 'plan', 'show', '--plan', plan], { cwd: b.dir, env: b.env }).toString(), /repositories:[\s\S]*payment-service.*not on this devpod/);
  g(b.dir, 'clone', '-q', bare, 'payment-service');
  assert.equal(b.run(['plan', 'show', '--plan', plan]).repositories[0].here, true);
  const there = await planChanges(b.dir, b.run(['plan', 'show', '--plan', plan]), { only: 'T1' });
  const set = there.tasks.T1?.[0];
  assert.ok(set, 'a changeset from the branch');
  assert.equal(set.elsewhere, true);
  assert.equal(set.branch, `atf/${plan}/T1`);
  assert.ok(JSON.stringify(set.files).includes('fees.txt'), JSON.stringify(set.files));
  fs.rmSync(remotes, { recursive: true, force: true });
  fs.rmSync(seed, { recursive: true, force: true });
});

test('atf plan share / join: the log is the shared plan\'s beginning; listed documents copied; human is the writer\'s person', async () => {
  const a = sandbox(); // Lea
  const b = sandbox(); // Greg: his own repository config says who he is
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'greg@example.test'], { cwd: b.dir });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const rootA = path.join(a.dir, '.atf');
  const plan = fs.readFileSync(path.join(rootA, 'current'), 'utf8').trim();
  // Lea's plan: a listed document; her agent asks her; an event from before people were recorded
  fs.writeFileSync(path.join(a.dir, 'design.md'), '# design');
  a.run(['plan', 'update', '--doc', 'design.md']);
  a.run(['add', 'Fees']);
  a.run(['dispatch', 'T1', '--name', 'w1']);
  a.run(['start', 'T1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  a.run(['block', 'T1', '--for', 'human', '-m', 'which fee for students?']); // (her coordinator escalates)
  const evf = path.join(rootA, 'plans', plan, 'events.jsonl');
  const lines = fs.readFileSync(evf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  delete lines[0].actor.person;
  fs.writeFileSync(evf, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
  // shared
  const r = a.run(['plan', 'share', '--to', `dir:${remoteDir}`]);
  assert.deepEqual(r.copied.map((c) => c.from), ['design.md']);
  assert.ok(fs.existsSync(path.join(rootA, 'plans', plan, 'docs', 'design.md')), 'in the documents folder');
  const st = a.run(['plan', 'show']);
  assert.equal(st.shared.person, 'lead@example.test');
  assert.ok(st.documents.some((d) => d.endsWith(path.join('docs', 'design.md'))));
  assert.equal(JSON.parse(fs.readFileSync(evf, 'utf8').split('\n')[0]).actor.person, 'lead@example.test', 'the old event got its person');
  assert.equal(a.runFail(['plan', 'share', '--to', `dir:${remoteDir}`]).ok, false, 'shared already');
  // a shared plan is not paused (it would be for everyone): neither from the command line nor from atf-web
  const n0 = fs.readFileSync(evf, 'utf8').trim().split('\n').length;
  assert.match(a.runFail(['plan', 'status', 'paused']).error, /is shared: it is not paused/);
  const { humanAction } = await import('../src/actions.mjs');
  const paused = humanAction(rootA, plan, 'pause-plan');
  assert.equal(paused.ok, false);
  assert.match(paused.message, /hide it in atf-web/);
  assert.equal(fs.readFileSync(evf, 'utf8').trim().split('\n').length, n0, 'nothing written');
  // Greg joins, in a folder of his choice
  const greg = path.join(b.dir, 'work', 'fees');
  const j = JSON.parse(execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${remoteDir}`, '--dir', greg, '--json'], { cwd: b.dir, env: b.env }).toString());
  assert.equal(j.dir, greg);
  const G = (args) => JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: greg, env: b.env }).toString());
  assert.deepEqual(Object.keys(G(['plan', 'show']).tasks), ['T1']);
  assert.equal(fs.readFileSync(path.join(greg, '.atf', 'plans', plan, 'docs', 'design.md'), 'utf8'), '# design', 'the documents came with it');
  // Lea's coordinator asked Lea: hers, not Greg's
  const inbox = (run) => run(['inbox', '--for', 'human']).filter((i) => i.plan === plan);
  assert.deepEqual(inbox(a.run).map((i) => [i.kind, i.task, i.person]), [['question', 'T1', 'lead@example.test']]);
  assert.deepEqual(inbox(G), [], 'another person\'s human is theirs');
  assert.match(execFileSync('node', [ATF, 'show', 'T1'], { cwd: greg, env: b.env }).toString(), /question for: lea/);
  // Greg's own task for "human": his
  execFileSync('node', [ATF, 'add', 'Ask the stakeholders', '--assign', 'human'], { cwd: greg, env: b.env });
  const t2 = G(['plan', 'show']).tasks.T2;
  assert.equal(t2.owner_person, 'greg@example.test');
  assert.deepEqual(inbox(G).map((i) => [i.kind, i.task]), [['your-task', 'T2']]);
  // joining again, or a plan that is not there
  assert.throws(() => execFileSync('node', [ATF, 'plan', 'join', 'nope-1234', '--from', `dir:${remoteDir}`, '--dir', path.join(b.dir, 'x')], { cwd: b.dir, env: b.env, stdio: 'pipe' }), /no shared plan/);
  // the default folder: a new project in the projects folder
  const projects = path.join(b.dir, 'projects');
  fs.mkdirSync(path.join(b.dir, 'xdg-config', 'atf'), { recursive: true });
  fs.writeFileSync(path.join(b.dir, 'xdg-config', 'atf', 'config.toml'), `[web]\nprojects_dir = ${JSON.stringify(projects)}\n`);
  const c = sandbox();
  const j2 = JSON.parse(execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${remoteDir}`, '--json'], { cwd: c.dir, env: { ...c.env, XDG_CONFIG_HOME: path.join(b.dir, 'xdg-config') } }).toString());
  assert.equal(j2.dir, path.join(projects, 'test-plan'));
  fs.rmSync(remoteDir, { recursive: true, force: true });
});

test('a shared plan\'s documents: saved, fetched, merged; saved at once in both places both kept and a conflict', async () => {
  const a = sandbox(); // Lea
  const b = sandbox(); // Greg
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'greg@example.test'], { cwd: b.dir });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  a.run(['plan', 'share', '--to', `dir:${remoteDir}`]);
  const greg = path.join(b.dir, 'fees');
  execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${remoteDir}`, '--dir', greg], { cwd: b.dir, env: b.env });
  const G = (args) => JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: greg, env: b.env }).toString());
  const docsA = path.join(a.dir, '.atf', 'plans', plan, 'docs');
  const docsB = path.join(greg, '.atf', 'plans', plan, 'docs');
  const syncA = () => a.run(['plan', 'sync']);
  const syncB = () => G(['plan', 'sync']);
  // Lea writes one (in a subfolder): Greg has it
  fs.mkdirSync(path.join(docsA, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(docsA, 'notes', 'design.md'), 'one\ntwo\nthree\nfour\nfive\n');
  assert.equal(syncA().docs.saved, 1);
  syncB();
  assert.equal(fs.readFileSync(path.join(docsB, 'notes', 'design.md'), 'utf8'), 'one\ntwo\nthree\nfour\nfive\n');
  // both change it, different lines: merged
  fs.writeFileSync(path.join(docsA, 'notes', 'design.md'), 'ONE (lea)\ntwo\nthree\nfour\nfive\n');
  fs.writeFileSync(path.join(docsB, 'notes', 'design.md'), 'one\ntwo\nthree\nfour\nFIVE (greg)\n');
  syncA();
  syncB(); // Greg's version is based on the same one: Lea's devpod (first in the log) merges
  assert.deepEqual(syncA().docs.merged, ['notes/design.md']);
  syncB();
  const merged = 'ONE (lea)\ntwo\nthree\nfour\nFIVE (greg)\n';
  assert.equal(fs.readFileSync(path.join(docsA, 'notes', 'design.md'), 'utf8'), merged);
  assert.equal(fs.readFileSync(path.join(docsB, 'notes', 'design.md'), 'utf8'), merged);
  // both change the same line: both kept, a conflict for both
  fs.writeFileSync(path.join(docsA, 'notes', 'design.md'), merged.replace('two', 'two: lea says'));
  fs.writeFileSync(path.join(docsB, 'notes', 'design.md'), merged.replace('two', 'two: greg disagrees'));
  syncA();
  syncB();
  assert.deepEqual(syncA().docs.kept, ['notes/design.md']);
  syncB();
  for (const d of [docsA, docsB]) {
    assert.match(fs.readFileSync(path.join(d, 'notes', 'design.md'), 'utf8'), /lea says/);
    assert.match(fs.readFileSync(path.join(d, 'notes', 'design (greg).md'), 'utf8'), /greg disagrees/);
  }
  const conflicts = (run) => Object.values(run(['plan', 'show']).conflicts).filter((c) => c.status === 'open').map((c) => c.item);
  assert.deepEqual(conflicts(a.run), ['docs/notes/design.md']);
  assert.deepEqual(conflicts(G), ['docs/notes/design.md']);
  // a delete goes too; a binary file as it is
  fs.rmSync(path.join(docsB, 'notes', 'design (greg).md'));
  fs.writeFileSync(path.join(docsB, 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  syncB();
  syncA();
  assert.ok(!fs.existsSync(path.join(docsA, 'notes', 'design (greg).md')));
  assert.deepEqual([...fs.readFileSync(path.join(docsA, 'diagram.png'))], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
  fs.rmSync(remoteDir, { recursive: true, force: true });
});

test('ids created while out of sync: both devpods\' T2 kept, ours renumbered with its references and a note; created twice all the same: a conflict', async () => {
  const a = sandbox(); // Lea
  const b = sandbox(); // Greg
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'greg@example.test'], { cwd: b.dir });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  a.run(['add', 'Fee rules']); // T1
  a.run(['plan', 'share', '--to', `dir:${remoteDir}`]);
  const greg = path.join(b.dir, 'fees');
  execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${remoteDir}`, '--dir', greg], { cwd: b.dir, env: b.env });
  const G = (args) => JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: greg, env: b.env }).toString());
  // out of sync: both add T2 (Greg also T3 after it, waiting on his T2, and a note on it)
  assert.equal(a.run(['add', 'Lea: the fee page']).task.id, 'T2');
  assert.equal(G(['add', 'Greg: the reminder email']).task.id, 'T2');
  assert.equal(G(['add', 'Greg: the reminder text', '--dep', 'T2']).task.id, 'T3');
  G(['note', 'T2', 'started on the template']);
  a.run(['plan', 'sync']);
  const r = G(['plan', 'sync']);
  assert.deepEqual(r.renamed.map((x) => [x.from, x.to]), [['T2', 'T4']], 'the next free (T3 is his own, not taken)');
  a.run(['plan', 'sync']);
  for (const show of [a.run, G]) {
    const st = show(['plan', 'show']);
    assert.deepEqual(Object.values(st.tasks).map((t) => [t.id, t.title]), [['T1', 'Fee rules'], ['T2', 'Lea: the fee page'], ['T4', 'Greg: the reminder email'], ['T3', 'Greg: the reminder text']]);
    assert.deepEqual(st.tasks.T3.deps, ['T4'], 'its references with it');
    assert.ok(st.tasks.T4.notes.some((n) => n.message === 'started on the template'));
    assert.ok(st.tasks.T4.notes.some((n) => /^T2 here, renumbered T4 when synced: T2 was taken meanwhile \(lead's\)/.test(n.message)), 'whoever knew it as T2 is told');
    assert.deepEqual(Object.values(st.conflicts ?? {}), [], 'nothing lost, no conflict');
    assert.deepEqual(st.warnings ?? [], []);
  }
  // the strict push: refused when someone pushed since
  const { dirRemote } = await import('../src/remotes/dir.mjs');
  const rem = dirRemote({ path: remoteDir });
  const lastSeq = rem.pull(plan, 0).at(-1).seq;
  assert.equal(rem.push(plan, [{ id: 'ev_x1', type: 'x.test', data: {} }], lastSeq - 1, { strict: true }), null);
  // an older ATF (no renumbering) pushed Greg's T5 after Lea's: a conflict for both, not silence
  a.run(['add', 'Lea: T5']);
  a.run(['plan', 'sync']);
  G(['add', 'Greg: T5']);
  const { readEvents } = await import('../src/store.mjs');
  const { syncState } = await import('../src/sync.mjs');
  const rootB = path.join(greg, '.atf');
  const pend = readEvents(rootB, plan).filter((e) => e.seq > syncState(rootB, plan).synced);
  rem.push(plan, pend, syncState(rootB, plan).synced); // as an older ATF would
  G(['plan', 'sync']);
  a.run(['plan', 'sync']);
  const c = Object.values(a.run(['plan', 'show']).conflicts);
  assert.deepEqual(c.map((x) => [x.item, x.what, x.persons.length]), [['T5', 'created-twice', 2]]);
  assert.match(a.run(['inbox', '--for', 'human']).find((i) => i.kind === 'conflict').message, /T5 was added by .* at the same time \(out of sync\), with the same id/);
  fs.rmSync(remoteDir, { recursive: true, force: true });
});

test('atf sync with no shared plan yet keeps running; a plan shared afterwards is synced', async () => {
  const a = sandbox();
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const p = spawn('node', [ATF, 'sync'], { cwd: a.dir, env: { ...a.env, ATF_SYNC_RESCAN_MS: '300' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  p.stdout.on('data', (d) => (said += d));
  let exited = null;
  p.on('exit', (code) => (exited = code));
  const until = async (fn, ms = 8000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (fn()) return true;
    return false;
  };
  try {
    assert.ok(await until(() => /no shared plan yet/.test(said)), said);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(exited, null, 'still running');
    // shared afterwards: what is written from then on is pushed by it
    a.run(['plan', 'share', '--to', `dir:${remoteDir}`]);
    await new Promise((r) => setTimeout(r, 800)); // its next look finds it
    a.run(['plan', 'note', 'written after sharing']);
    const remoteHas = () => {
      try {
        return fs.readFileSync(path.join(remoteDir, plan, 'events.jsonl'), 'utf8').includes('written after sharing');
      } catch {
        return false;
      }
    };
    assert.ok(await until(remoteHas), 'pushed by the sync process');
  } finally {
    p.kill('SIGINT');
    await until(() => exited !== null, 5000);
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
  assert.equal(exited, 0);
});

test('one person on two devpods changing a task out of sync: a conflict for them (a cancel undone by a start)', async () => {
  const a = sandbox(); // Lea's devpod
  const b = sandbox(); // Lea's other devpod
  execFileSync('git', ['init', '-q'], { cwd: b.dir });
  execFileSync('git', ['config', 'user.email', 'lead@example.test'], { cwd: b.dir });
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  a.run(['add', 'Fee rules']); // T1
  a.run(['plan', 'share', '--to', `dir:${remoteDir}`]);
  const other = path.join(b.dir, 'fees');
  execFileSync('node', [ATF, 'plan', 'join', plan, '--from', `dir:${remoteDir}`, '--dir', other], { cwd: b.dir, env: b.env });
  const B = (args) => JSON.parse(execFileSync('node', [ATF, ...args, '--json'], { cwd: other, env: b.env }).toString());
  assert.equal(B(['plan', 'show']).shared.person, 'lead@example.test', 'the same person');
  a.run(['cancel', 'T1', '-m', 'not needed']);
  B(['start', 'T1']);
  a.run(['plan', 'sync']);
  B(['plan', 'sync']);
  a.run(['plan', 'sync']);
  for (const run of [a.run, B]) {
    const c = Object.values(run(['plan', 'show']).conflicts ?? {});
    assert.deepEqual(c.map((x) => [x.item, x.persons]), [['T1', ['lead@example.test']]]);
  }
  const items = a.run(['inbox', '--for', 'human']).filter((i) => i.kind === 'conflict');
  assert.equal(items.length, 1, 'once, for her');
  assert.match(items[0].message, /^T1 was changed on two devpods of lead at the same time \(out of sync\)/);
  fs.rmSync(remoteDir, { recursive: true, force: true });
});

test('secrets: what a shared plan shares is checked first; held back, shared anyway; without gitleaks only when chosen', async () => {
  const S = await import('../src/secrets.mjs');
  const KEY = 'AKIAZ3MHQ7VPLK2XWJ4R'; // made up, the shape of an AWS access key
  // ATF's own patterns: secrets by their shape; placeholders, examples, hashes and prose pass
  assert.deepEqual(S.scanPatterns(`a\naws = ${KEY}`, []).map((f) => [f.rule, f.line]), [['aws-access-key', 2]]);
  assert.deepEqual(S.scanPatterns('postgres://lea:S3cr3tPassw0rd@db.example.test/atf', []).map((f) => f.rule), ['url-password']);
  assert.deepEqual(S.scanPatterns('postgres://lea:<password>@db/atf, AKIAIOSFODNN7EXAMPLE, token_command = "az-account-get-access-token", sha 3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39', []), []);
  assert.deepEqual(S.scanPatterns('internal: build.corp.test', ['corp\\.test']).map((f) => f.rule), ['team-pattern-1'], 'the team\'s own');
  const a = sandbox();
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  // a private plan's log with a secret: not shared (a log is not rewritten), unless allowed
  a.run(['plan', 'note', `the key: ${KEY}`]);
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  assert.match(a.runFail(['plan', 'share', '--to', `dir:${remoteDir}`]).error, /not shared: its log looks like it holds secrets.*aws-access-key/);
  a.run(['plan', 'share', '--to', `dir:${remoteDir}`, '--allow-secret']);
  // shared: an event with a secret is not written; --allow-secret writes it
  assert.match(a.runFail(['plan', 'note', `again ${KEY}`]).error, /not written: it looks like it holds a secret \(aws-access-key/);
  a.run(['plan', 'note', 'the key is in the vault, under fees/aws']);
  // the usage that goes with a write never stops it: here held back as a secret, the note written without it
  const udir = path.join(a.dir, '.atf', 'plans', plan, 'usage');
  fs.mkdirSync(udir, { recursive: true });
  fs.writeFileSync(path.join(udir, 'lead.jsonl'), JSON.stringify({ ts: new Date().toISOString(), provider: `odd-${KEY}`, model: 'gpt-6-luna', input: 10, output: 1, credits: 0.1 }) + '\n');
  a.run(['plan', 'note', 'fees are in the vault too']);
  const evs = fs.readFileSync(path.join(a.dir, '.atf', 'plans', plan, 'events.jsonl'), 'utf8');
  assert.ok(evs.includes('fees are in the vault too') && !evs.includes(`odd-${KEY}`), 'written, without the usage');
  fs.rmSync(udir, { recursive: true, force: true });
  a.run(['plan', 'note', `again ${KEY}`, '--allow-secret']);
  // a document with a secret: held back here, its person told; clean, it is shared
  const docs = path.join(a.dir, '.atf', 'plans', plan, 'docs');
  fs.writeFileSync(path.join(docs, 'setup.md'), `# Setup\n\nkey: ${KEY}\n`);
  fs.writeFileSync(path.join(docs, 'design.md'), '# Design\n');
  assert.equal(a.run(['plan', 'sync']).docs.saved, 1, 'design.md only');
  const held = a.run(['plan', 'docs']).held;
  assert.deepEqual(held.map((h) => [h.path, h.reason, h.findings.map((f) => [f.rule, f.line])[0]]), [['setup.md', 'secret', ['aws-access-key', 3]]]);
  assert.deepEqual(a.run(['inbox', '--for', 'human']).filter((i) => i.kind === 'held').map((i) => i.message.split(':')[0]), ['docs/setup.md not shared']);
  // atf-web: in its person's Needs you; Share anyway (no secret after all), as it is now
  await withEnv({ ...a.env, ATF_ACTOR: '', ATF_ROLE: '' }, async () => {
    const { attentionOf, NO_LIVENESS } = await import('../src/attention.mjs');
    const { humanAction, ACTIONS } = await import('../src/actions.mjs');
    assert.ok(ACTIONS.includes('share-anyway'), 'atf-web may ask for it');
    const { loadPlan } = await import('../src/store.mjs');
    const root = path.join(a.dir, '.atf');
    const it = attentionOf(NO_LIVENESS, { root, id: plan, st: loadPlan(root, plan), key: 'k' }).mine.find((x) => x.kind === 'held');
    assert.deepEqual([it.path, it.doc, it.reason], ['setup.md', true, 'secret']);
    assert.match(it.message, /docs\/setup\.md is not shared with the team: it looks like it holds a secret \(line 3: aws-access-key/);
    assert.equal(humanAction(root, plan, 'share-anyway', { id: 'nope.md' }).ok, false);
    assert.deepEqual(humanAction(root, plan, 'share-anyway', { id: it.path }), { ok: true, message: 'docs/setup.md is shared with the team' });
  });
  assert.equal(a.run(['plan', 'sync']).docs.saved, 1);
  assert.deepEqual(a.run(['plan', 'docs']).held, []);
  // changed (a secret again): checked again
  fs.writeFileSync(path.join(docs, 'setup.md'), `# Setup\n\nkey: ${KEY}\nother: ghp_R8fK2mQx7LpZ3vT9wY1nB4cJ6hD0sA5eG2kM\n`);
  assert.equal(a.run(['plan', 'sync']).docs.saved, 0);
  // taken out: shared, nothing held
  fs.writeFileSync(path.join(docs, 'setup.md'), '# Setup\n\nkey: in the vault\n');
  assert.equal(a.run(['plan', 'sync']).docs.saved, 1);
  assert.deepEqual(a.run(['plan', 'docs']).held, []);
  // no gitleaks here and ATF's patterns not chosen: documents stay here, not on a word either
  const none = { ATF_GITLEAKS: path.join(a.dir, 'no-gitleaks'), ATF_SECRET_SCAN: '' };
  fs.writeFileSync(path.join(docs, 'call.md'), 'call notes\n');
  assert.equal(a.run(['plan', 'sync'], none).docs.saved, 0);
  assert.deepEqual(a.run(['plan', 'docs'], none).held.map((h) => [h.path, h.reason]), [['call.md', 'no-gitleaks']]);
  assert.match(a.runFail(['plan', 'docs', '--share-anyway', 'call.md'], none).error, /not checked at all here: install gitleaks/);
  assert.equal(a.run(['plan', 'sync'], { ATF_GITLEAKS: none.ATF_GITLEAKS }).docs.saved, 1, 'chosen (ATF_SECRET_SCAN / secret_scan = "patterns"): shared');
  // written where secrets live: recorded without its content (not kept, no hash)
  const W = await import('../src/writes.mjs');
  const env = path.join(a.dir, 'svc', '.env');
  fs.mkdirSync(path.dirname(env));
  fs.writeFileSync(env, `AWS_ACCESS_KEY_ID=${KEY}\n`);
  await withEnv({ ATF_REGISTRY: a.env.ATF_REGISTRY, ATF_SECRET_SCAN: 'patterns' }, async () => {
    const r = W.recordWrite({ root: path.join(a.dir, '.atf'), plan, actor: 'lead', role: 'coordinator' }, env);
    assert.deepEqual([r.stored, r.withheld, r.sha], [false, 'secret place', undefined]);
  });
  const f = Object.values(a.run(['plan', 'show']).files ?? {}).find((x) => x.path.endsWith('.env'));
  assert.equal(f.versions[0].withheld, 'secret place');
  assert.ok(!fs.readdirSync(path.join(a.dir, '.atf', 'plans', plan)).includes('files') || !fs.readdirSync(path.join(a.dir, '.atf', 'plans', plan, 'files')).length, 'its content not kept');
  fs.rmSync(remoteDir, { recursive: true, force: true });
});

test('atf-web: share a plan, who is whose, the team\'s shared plans, a document\'s versions and their diff', async () => {
  const a = sandbox();
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-remote-'));
  const plan = fs.readFileSync(path.join(a.dir, '.atf', 'current'), 'utf8').trim();
  a.run(['add', 'Ask the bursar', '--assign', 'human']);
  const saved = { ...process.env };
  Object.assign(process.env, a.env, { ATF_ACTOR: '', ATF_ROLE: '', ATF_HERDR_SOCKET: '' });
  const { startWebServer } = await import('../adapters/web/server.mjs');
  const w = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150, herdr: null });
  const base = `http://127.0.0.1:${w.port}`;
  const H = { cookie: 'atf_token=tok', 'Content-Type': 'application/json' };
  const get = async (p) => (await fetch(base + p, { headers: H })).json();
  const post = async (p, b) => (await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(b) })).json();
  const root = fs.realpathSync(path.join(a.dir, '.atf'));
  const view = () => get(`/api/plan?${new URLSearchParams({ root, plan })}`);
  try {
    let v = await view();
    assert.equal(v.team.me, 'lead@example.test');
    assert.equal(v.team.shared, null, 'private');
    assert.equal(v.st.tasks.T1.owner_person, 'lead@example.test', 'whose human: sent with the task');
    const r = await post('/api/share', { root, plan, to: `dir:${remoteDir}` });
    assert.equal(r.ok, true, r.message);
    v = await view();
    assert.equal(v.team.shared.kind, 'dir');
    assert.equal(v.team.shared.by, 'lead@example.test');
    // the team's shared plans: this one, here already
    const s = await get(`/api/shared?from=${encodeURIComponent(`dir:${remoteDir}`)}`);
    assert.deepEqual(s.plans.map((p) => [p.plan, !!p.here]), [[plan, true]]);
    // what it is, before it is joined (Join a shared plan): from its shared log
    assert.match(s.source, /^the shared folder /);
    assert.equal(s.plans[0].hereRoot, root, 'here already: Open goes to it');
    const sm = s.plans[0].summary;
    assert.deepEqual(sm.people.map((x) => x.email), ['lead@example.test']);
    assert.ok(sm.tasks.some((t) => t.title === 'Ask the bursar' && t.status === 'todo'), JSON.stringify(sm.tasks));
    assert.equal(sm.done, 0);
    assert.equal(sm.total, sm.tasks.length);
    assert.deepEqual([sm.questions, sm.docs], [[], []]);
    // a document, twice: its versions and what changed
    const doc = path.join(root, 'plans', plan, 'docs', 'fees.md');
    fs.writeFileSync(doc, 'one\n');
    a.run(['plan', 'sync']);
    fs.writeFileSync(doc, 'one\ntwo\n');
    a.run(['plan', 'sync']);
    const vers = await get(`/api/docvers?${new URLSearchParams({ root, plan, path: 'fees.md' })}`);
    assert.deepEqual(vers.versions.map((x) => [x.n, x.person]), [[1, 'lead@example.test'], [2, 'lead@example.test']]);
    const d = await get(`/api/docdiff?${new URLSearchParams({ root, plan, path: 'fees.md', b: '2' })}`);
    assert.match(d.text, /^diff --git a\/fees\.md b\/fees\.md/m);
    assert.match(d.text, /^\+two$/m);
    assert.deepEqual((await get(`/api/shared?from=${encodeURIComponent(`dir:${remoteDir}`)}`)).plans[0].summary.docs, ['fees.md'], 'its documents, once synced');
    // shared already: refused
    assert.equal((await post('/api/share', { root, plan, to: `dir:${remoteDir}` })).ok, false);
  } finally {
    await w.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test('the whole plan (atf-web\'s lens): what waits for other people or nobody; questions given, taken, dropped', async () => {
  const { dir, run, env } = sandbox(); // the person: lead@example.test
  run(['add', 'Fees']); // T1
  run(['add', 'Ask finance', '--assign', 'greg@example.test']); // T2: Greg's task
  run(['add', 'Ask the bursar', '--assign', 'human']); // T3: yours
  run(['question', 'ask', 'Do retired staff count as staff?', '--link', 'raised-by:T1']); // Q1: nobody's
  run(['question', 'ask', 'Which payroll export?', '--for', 'greg@example.test']); // Q2: Greg's
  run(['add', 'Ask legal about the retiree rate', '--team']); // T4: a person's to do, nobody's yet
  const root = path.join(dir, '.atf');
  const id = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { attentionOf, NO_LIVENESS } = await import('../src/attention.mjs');
  const { humanAction } = await import('../src/actions.mjs');
  const { loadPlan } = await import('../src/store.mjs');
  const saved = { ...process.env };
  const restore = () => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  };
  Object.assign(process.env, env, { ATF_ACTOR: '', ATF_ROLE: '' });
  try {
    const att = () => attentionOf(NO_LIVENESS, { root, id, st: loadPlan(root, id), key: `${root}#${id}` });
    let a = att();
    assert.deepEqual(a.todos.map((x) => x.task), ['T3'], 'Mine: unchanged');
    assert.ok(!a.mine.some((x) => x.kind === 'plan-question'));
    assert.deepEqual(a.others.map((x) => [x.kind, x.task ?? x.question, x.whose]).sort(), [['plan-question', 'Q1', null], ['plan-question', 'Q2', 'greg@example.test'], ['team-task', 'T4', null], ['your-task', 'T2', 'greg@example.test']]);
    // a nobody's task: taken (your tasks), given to Greg (his), nobody's again; an agent's task is not handed out here
    assert.equal(humanAction(root, id, 'task-for', { task: 'T4', for: 'lead@example.test' }).message, 'T4 is for lead now');
    assert.ok(att().todos.some((x) => x.task === 'T4'), 'yours: in your tasks');
    assert.equal(humanAction(root, id, 'task-for', { task: 'T4', for: 'greg@example.test' }).ok, true);
    assert.deepEqual(att().others.filter((x) => x.task === 'T4').map((x) => [x.kind, x.whose]), [['your-task', 'greg@example.test']]);
    assert.equal(humanAction(root, id, 'task-for', { task: 'T4', for: null }).message, 'T4 is nobody\'s now');
    assert.equal(humanAction(root, id, 'task-for', { task: 'T1', for: 'lead@example.test' }).ok, false, 'an agent\'s task: the coordinator hands it out');
    assert.equal(humanAction(root, id, 'task-for', { task: 'T2', for: null }).ok, false, 'not a team task: someone\'s');
    // nobody's: taken (it moves to Needs you), given back, dropped
    assert.equal(humanAction(root, id, 'question-for', { id: 'Q1', for: 'lead@example.test' }).message, 'Q1 is for lead now');
    a = att();
    assert.ok(a.mine.some((x) => x.question === 'Q1') && !a.others.some((x) => x.question === 'Q1'), 'yours: in Needs you');
    assert.equal(humanAction(root, id, 'question-for', { id: 'Q1', for: null }).message, 'Q1 is nobody\'s now');
    assert.equal(humanAction(root, id, 'question-for', { id: 'Q1', for: 'greg' }).ok, false, 'a person by email');
    assert.equal(humanAction(root, id, 'drop-question', { id: 'Q1' }).ok, false, 'dropping says why');
    assert.equal(humanAction(root, id, 'drop-question', { id: 'Q1', message: 'decided in the meeting' }).message, 'dropped Q1');
    assert.ok(!att().others.some((x) => x.question === 'Q1'), 'dropped: gone');
    assert.equal(humanAction(root, id, 'question-for', { id: 'Q1', for: null }).ok, false, 'no longer open');
  } finally {
    restore();
  }
  // atf-web: the login keeps the rest of the URL (?lens=, ?focus=)
  const { startWebServer } = await import('../adapters/web/server.mjs');
  process.env.ATF_REGISTRY = path.join(dir, 'registry.json');
  const w = await startWebServer({ port: 0, token: 'tok', supervise: false, pollMs: 150 });
  try {
    const login = await fetch(`http://127.0.0.1:${w.port}/?token=tok&lens=plan`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/?lens=plan');
  } finally {
    await w.close();
    restore();
  }
});

test('a shared plan: another person\'s coordinator gets a name of its own (hannibal-greg)', async () => {
  const { coordinatorFor } = await import('../src/launch.mjs');
  const s = { coordinator: 'hannibal', actors: { hannibal: { id: 'hannibal', person: 'lea@example.test' } }, shared: { person: 'lea@example.test' } };
  const as = (email, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-coord-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', email], { cwd: dir });
    return fn(path.join(dir, '.atf'));
  };
  assert.equal(as('lea@example.test', (root) => coordinatorFor(s, root)), 'hannibal', 'its own person: the plan\'s');
  assert.match(as('greg@example.test', (root) => coordinatorFor(s, root)), /-greg$/, 'another person\'s: theirs');
  assert.equal(as('greg@example.test', (root) => coordinatorFor({ ...s, shared: null }, root)), 'hannibal', 'a private plan: as before');
});

test('a shared plan: each person\'s view has their own coordinator, not another person\'s running elsewhere', async () => {
  const { coordinatorOf } = await import('../src/attention.mjs');
  // Greg's devpod: Lea's coordinator runs elsewhere
  const lv = { known: true, local: (a) => a.person === 'greg@example.test', agent: () => null };
  const st = { shared: { ts: '' }, coordinator: 'hannibal', actors: { hannibal: { id: 'hannibal', role: 'coordinator', person: 'lea@example.test' } }, tasks: {}, order: [] };
  assert.equal(coordinatorOf(lv, st, 'lea@example.test').id, 'hannibal', 'its own person: the plan\'s');
  const g = coordinatorOf(lv, st, 'greg@example.test');
  assert.deepEqual([g.id, g.away], [null, false], 'none of Greg\'s yet: nothing handles his items, he can start one');
  st.actors['hannibal-greg'] = { id: 'hannibal-greg', role: 'coordinator', person: 'greg@example.test' };
  assert.equal(coordinatorOf(lv, st, 'greg@example.test').id, 'hannibal-greg', 'his, once it ran');
  assert.deepEqual(Object.values(coordinatorOf(lv, { ...st, shared: null }, 'greg@example.test')), ['hannibal', null, true], 'a private plan: as before');
});

test('a shared plan: one person holds a task; only their coordinator handles it; give, take (told); woken and answered by person', async () => {
  const { dir, run, runFail } = sandbox(); // Lea (lead@example.test), her coordinator `lead`
  const root = path.join(dir, '.atf');
  const id = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { transact, loadPlan } = await import('../src/store.mjs');
  const { attentionFor } = await import('../src/core.mjs');
  const { attentionOf, NO_LIVENESS } = await import('../src/attention.mjs');
  const { humanAction } = await import('../src/actions.mjs');
  transact(root, id, { id: 'lead', role: 'coordinator', person: 'lead@example.test' }, () => [{ type: 'plan.shared', data: { kind: 'test' } }]);
  const gcfg = path.join(dir, 'greg.gitconfig');
  fs.writeFileSync(gcfg, '[user]\n\temail = greg@example.test\n\tname = Greg\n');
  const greg = { GIT_CONFIG_GLOBAL: gcfg, ATF_ACTOR: 'hannibal-greg', ATF_ROLE: 'coordinator' };
  const gregHuman = { GIT_CONFIG_GLOBAL: gcfg, ATF_ACTOR: 'human', ATF_ROLE: '' };
  const leaHuman = { ATF_ACTOR: 'human', ATF_ROLE: '' };
  run(['add', 'Fees']); // T1: nobody's (a top-level task, though Lea's coordinator added it)
  run(['add', 'Emails', '--for', 'greg@example.test']); // T2: Greg's
  run(['add', 'Tell the office', '--team']); // T3: nobody's
  let st = loadPlan(root, id);
  assert.deepEqual(['T1', 'T2', 'T3'].map((x) => st.tasks[x].holder), [null, 'greg@example.test', null]);

  // a nobody's task: someone takes it first; anyone adds parts to it (grooming), nobody's too
  assert.match(runFail(['start', 'T1']).error, /nobody's yet: someone takes it first/);
  const part = run(['add', 'Fee table', '--parent', 'T1'], greg).task.id;
  assert.equal(loadPlan(root, id).tasks[part].holder, null);
  // a coordinator takes a nobody's task for its person, with its parts nobody holds;
  // a part someone took already stays theirs (said)
  const part2 = run(['add', 'Fee rounding', '--parent', 'T1'], greg).task.id;
  run(['take', part, '--relay', 'I do the fee table'], greg);
  assert.equal(loadPlan(root, id).tasks[part].holder, 'greg@example.test');
  assert.match(runFail(['take', 'T1']).error, /only when they told you to/, 'never without being told');
  const took = run(['take', 'T1', '--relay', 'take the fees for me']);
  assert.deepEqual([took.parts, took.others], [[part2], { [part]: 'greg@example.test' }]);
  st = loadPlan(root, id);
  assert.equal(st.tasks.T1.history.findLast((x) => x.type === 'held').relayed?.quote, 'take the fees for me');
  assert.deepEqual([st.tasks.T1.holder, st.tasks[part].holder, st.tasks[part2].holder], ['lead@example.test', 'greg@example.test', 'lead@example.test']);
  assert.equal(st.tasks[part2].history.findLast((x) => x.type === 'held').with, 'T1');
  // T1's coordinator is told whose the parts inside it are that are not its person's
  const { coordinatorPrompt: focusPrompt } = await import('../src/prompts.mjs');
  assert.match(focusPrompt(st, 'new', 'hannibal-t1', 'lead@example.test', 'T1'), new RegExp(`Inside T1, ${part.replace('.', '\\.')} is greg's`));

  // only the holder's coordinator handles it; adding to it stays open
  assert.match(runFail(['start', 'T1'], greg).error, /T1 is .*'s: only their coordinator handles it/);
  assert.match(runFail(['start', 'T3'], greg).error, /nobody's yet: someone takes it first/);
  assert.match(runFail(['add', 'Part', '--parent', 'T1'], greg).error, /only their coordinator adds parts to it/);
  assert.match(runFail(['cancel', 'T2']).error, /T2 is .*'s/, "Lea's coordinator: not Greg's task");
  run(['start', 'T2'], greg);
  run(['reopen', 'T2'], greg);
  assert.ok(run(['note', 'T1', 'a finding about the fees'], greg).ok, 'a note: open to everyone');

  // woken for what its person holds: the ready T2 is Greg's coordinator's to start, not Lea's
  st = loadPlan(root, id);
  assert.ok(!attentionFor(st, 'lead', 'coordinator', 'lead@example.test').some((a) => a.task === 'T2'));
  assert.ok(attentionFor(st, 'hannibal-greg', 'coordinator', 'greg@example.test').some((a) => a.task === 'T2'));
  assert.ok(!attentionFor(st, 'hannibal-greg', 'coordinator', 'greg@example.test').some((a) => a.task === 'T1'));
  // a person's words: for their own coordinator
  run(['plan', 'note', 'Greg here: emails in German too'], gregHuman);
  st = loadPlan(root, id);
  assert.ok(!attentionFor(st, 'lead', 'coordinator', 'lead@example.test').some((a) => a.task === null && a.reason === 'human'), "Greg's note does not wake Lea's coordinator");
  assert.ok(attentionFor(st, 'hannibal-greg', 'coordinator', 'greg@example.test').some((a) => a.task === null && a.reason === 'human'));

  // a coordinator's question: for its person (a Q item of their own), answered by them alone
  const q1 = run(['plan', 'ask', 'Staff loans too?']).question;
  assert.deepEqual([q1.for, q1.own], ['lead@example.test', true]);
  st = loadPlan(root, id);
  const { driverInbox } = await import('../src/core.mjs');
  assert.deepEqual(driverInbox(st).filter((i) => i.kind === 'coordinator-question').map((i) => [i.question, i.person]), [[q1.id, 'lead@example.test']]);
  assert.ok(!driverInbox(st).some((i) => i.kind === 'plan-question'), 'not a question for the team');
  run(['plan', 'note', 'yes'], gregHuman);
  assert.equal(loadPlan(root, id).questions.length, 1, "Greg's yes does not answer Lea's coordinator's question");
  run(['plan', 'note', 'yes, staff too'], leaHuman);
  st = loadPlan(root, id);
  assert.deepEqual([st.questions.length, st.fquestions[q1.id].status, st.fquestions[q1.id].answer.message], [0, 'answered', 'yes, staff too']);
  // asked again: the old one is replaced; dropped by its person with why: an answer for the coordinator
  const q2 = run(['plan', 'ask', 'Which bursar?']).question.id;
  const q3 = run(['plan', 'ask', 'Which bursar, Ann or Bo?', '--instead', q2]).question.id;
  st = loadPlan(root, id);
  assert.deepEqual([st.fquestions[q2].status, st.fquestions[q2].answer.replaced_by], ['dropped', q3]);
  assert.deepEqual(st.questions.map((q) => q.question), [q3]);
  assert.ok(humanAction(root, id, 'drop-question', { id: q3, message: 'Greg decides that' }).ok);
  st = loadPlan(root, id);
  assert.equal(st.questions.length, 0);
  assert.ok(attentionFor(st, 'lead', 'coordinator', 'lead@example.test').some((a) => a.question === q3 && a.reason === 'dropped'), 'its coordinator is told why');
  assert.ok(!attentionFor(st, 'hannibal-greg', 'coordinator', 'greg@example.test').some((a) => a.question));

  // taking over is a person's act; the former holder is told; giving is the holder's
  assert.match(runFail(['take', 'T1', '--relay', 'take T1'], greg).error, /taking it over is greg's own decision/);
  run(['take', 'T1'], gregHuman);
  st = loadPlan(root, id);
  assert.deepEqual([st.tasks.T1.holder, st.tasks.T1.taken?.from], ['greg@example.test', 'lead@example.test']);
  const a = attentionOf(NO_LIVENESS, { root, id, st, key: `${root}#${id}` });
  assert.ok(a.mine.some((x) => x.kind === 'taken' && x.task === 'T1'), 'Lea: T1 taken over, in Needs you');
  assert.ok(humanAction(root, id, 'taken-seen', { task: 'T1' }).ok);
  assert.equal(loadPlan(root, id).tasks.T1.taken, null);
  assert.match(runFail(['give', 'T1', 'lead@example.test']).error, /only its holder gives it away/);
  run(['give', 'T1', 'lead@example.test'], greg);
  st = loadPlan(root, id);
  assert.deepEqual([st.tasks.T1.holder, st.tasks.T1.taken], ['lead@example.test', null], 'given back: nobody to tell');
  // a team task taken up by a person: theirs to hold
  assert.ok(humanAction(root, id, 'task-for', { task: 'T3', for: 'lead@example.test' }).ok);
  assert.equal(loadPlan(root, id).tasks.T3.holder, 'lead@example.test');
  // the coordinator's prompt: whose it is, with no list of people
  const { coordinatorPrompt } = await import('../src/prompts.mjs');
  const pr = coordinatorPrompt(st, 'new', 'hannibal-greg', 'greg@example.test');
  assert.match(pr, /You work for greg \(greg@example\.test\)/);
  assert.match(pr, /nobody's until someone takes it/);
  assert.ok(!/ask greg what they want to take on/.test(pr), 'no allocation question');
  assert.ok(!pr.includes('lead@example.test'), 'no list of the others');
  assert.ok(!coordinatorPrompt({ ...st, shared: null }, 'new', 'lead', 'lead@example.test').includes('This plan is shared'));
  // the skill's team part: named in a shared plan's prompt only; the skill itself says nothing of people
  assert.match(pr, /skill\/atf\/team\.md \(the atf skill's team part\)/);
  assert.ok(!coordinatorPrompt({ ...st, shared: null }, 'new', 'lead', 'lead@example.test').includes('team.md'));
  const skill = fs.readFileSync(path.join(path.dirname(ATF), '..', 'skill', 'atf', 'SKILL.md'), 'utf8');
  assert.ok(!/your person|--team\b|nobody's until/.test(skill), 'the solo skill has no team wording');
  assert.ok(fs.existsSync(path.join(path.dirname(ATF), '..', 'skill', 'atf', 'team.md')));
});

test('the whole plan leaves out another person\'s conversation with their coordinator (its plan questions, replies)', async () => {
  const { dir, run } = sandbox();
  const root = path.join(dir, '.atf');
  const id = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { transact, loadPlan } = await import('../src/store.mjs');
  const { attentionOf, NO_LIVENESS } = await import('../src/attention.mjs');
  transact(root, id, { id: 'lead', role: 'coordinator', person: 'lead@example.test' }, () => [{ type: 'plan.shared', data: { kind: 'test' } }]);
  const gcfg = path.join(dir, 'greg.gitconfig');
  fs.writeFileSync(gcfg, '[user]\n\temail = greg@example.test\n\tname = Greg\n');
  run(['plan', 'note', 'Greg, which part do you take on?', '--kind', 'question', '--for', 'human'], { GIT_CONFIG_GLOBAL: gcfg, ATF_ACTOR: 'hannibal-greg' });
  run(['add', 'Emails', '--for', 'greg@example.test', '--assign', 'greg@example.test']);
  const a = attentionOf(NO_LIVENESS, { root, id, st: loadPlan(root, id), key: `${root}#${id}` });
  assert.ok(!a.mine.some((x) => x.kind === 'coordinator-question'), 'not yours');
  assert.ok(!a.others.some((x) => x.kind === 'coordinator-question'), "not the team's either");
  assert.ok(a.others.some((x) => x.task === 'T1'), 'his work stays in view');
});

test('a plan with open questions for the team is not finished, its tasks all done or not', async () => {
  const { dir, run } = sandbox();
  const root = path.join(dir, '.atf');
  const id = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { loadPlan } = await import('../src/store.mjs');
  const { allFinished, driverInbox } = await import('../src/core.mjs');
  run(['add', 'Requirements']);
  run(['start', 'T1']);
  run(['done', 'T1', '-m', 'gathered']);
  const q = run(['question', 'ask', 'Staff loans too?']).question.id;
  run(['plan', 'ask', 'Close the plan?']); // its coordinator's to its person: does not hold it open
  assert.ok(!allFinished(loadPlan(root, id)), 'an open question: not finished');
  run(['question', 'answer', q, 'no']);
  assert.ok(allFinished(loadPlan(root, id)));
  assert.ok(!driverInbox(loadPlan(root, id)).some((i) => i.kind === 'finished'), 'finished: no item for anyone (its coordinator asks)');
});

test("a coordinator's focus: a task as its implementation plan (its parts, checkpoint, documents, questions), knowing the whole plan", async () => {
  const { dir, run, runFail } = sandbox({ outline: true }); // Lea (lead@example.test), her coordinator `lead`
  const root = path.join(dir, '.atf');
  const id = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { transact, loadPlan } = await import('../src/store.mjs');
  const { attentionFor } = await import('../src/core.mjs');
  const { focusCoordinator } = await import('../src/launch.mjs');
  const { coordinatorPrompt } = await import('../src/prompts.mjs');
  transact(root, id, { id: 'lead', role: 'coordinator', person: 'lead@example.test' }, () => [{ type: 'plan.shared', data: { kind: 'test' } }]);
  run(['add', 'Fees']); // T1: nobody's
  run(['add', 'Emails', '--for', 'lead@example.test']); // T2: Lea's, her plan coordinator's
  run(['take', 'T1', '--relay', 'I take the fees']);
  const name = focusCoordinator(loadPlan(root, id), root, 'T1');
  assert.equal(name, 'lead-t1');
  const fc = { ATF_ACTOR: name, ATF_FOCUS: 'T1' };

  // it shapes its task: parts (its holder's), then deeper; the plan too, when asked
  run(['add', 'Fee table', '--parent', 'T1'], fc);
  run(['add', 'Rates', '--parent', 'T1.1'], fc);
  run(['add', 'Staff loans', '--desc', 'a new topic, found on the way'], fc); // T3: top level, nobody's
  let st = loadPlan(root, id);
  assert.deepEqual(['T1.1', 'T1.1.1', 'T3'].map((x) => st.tasks[x].holder), ['lead@example.test', 'lead@example.test', null]);
  assert.equal(st.actors[name].focus, 'T1');

  // its status: its task; --all: the whole plan
  const s1 = execFileSync('node', [ATF, 'status'], { cwd: dir, env: { ...process.env, ATF_DIR: '', ATF_PLAN: '', NO_COLOR: '1', ATF_ROLE: 'coordinator', ...fc } }).toString();
  assert.match(s1, /T1 Fees.*your focus/);
  assert.ok(s1.includes('T1.1.1') && !s1.includes('Emails'), 'its subtree only');
  assert.match(s1, /the plan: 3 top-level tasks/);

  // its checkpoint is its task's; its documents folder too (promoted: the plan's)
  run(['plan', 'checkpoint', 'rates waiting for the bursar'], fc);
  st = loadPlan(root, id);
  assert.deepEqual([st.tasks.T1.checkpoint?.message, st.checkpoint], ['rates waiting for the bursar', null]);
  const docs = run(['plan', 'docs', '--path'], fc).dir;
  assert.ok(docs.endsWith(path.join('docs', 'T1')));
  fs.writeFileSync(path.join(docs, 'rates.md'), '# Rates\n');
  run(['plan', 'docs', '--promote', 'rates.md'], fc);
  assert.ok(fs.existsSync(path.join(path.dirname(docs), 'rates.md')) && !fs.existsSync(path.join(docs, 'rates.md')));

  // its questions to its person: about its task
  const q = run(['plan', 'ask', 'Which bursar?'], fc).question;
  assert.deepEqual(q.links, [{ rel: 'raised-by', to: 'T1' }]);

  // woken for its focus only; the plan's coordinator for the rest of its person's work
  st = loadPlan(root, id);
  const of = (actor, focus) => attentionFor(st, actor, 'coordinator', 'lead@example.test', focus).map((a) => a.task);
  assert.ok(of(name, 'T1').includes('T1.1.1') && !of(name, 'T1').includes('T2'));
  assert.ok(of('lead').includes('T2') && !of('lead').some((x) => x?.startsWith('T1')), "the plan's coordinator leaves T1 to its own");
  // the person's words on the plan: for the plan's coordinator; on the task: for the task's
  run(['plan', 'note', 'also think of staff'], { ATF_ACTOR: 'human', ATF_ROLE: '' });
  run(['note', 'T1.1', 'rates from the bursar'], { ATF_ACTOR: 'human', ATF_ROLE: '' });
  st = loadPlan(root, id);
  const why = (actor, focus) => attentionFor(st, actor, 'coordinator', 'lead@example.test', focus).filter((a) => a.reason === 'human').map((a) => a.task);
  assert.deepEqual(why(name, 'T1'), ['T1.1']);
  assert.deepEqual(why('lead'), [null]);

  // the prompt: its focus, the plan known
  const pr = coordinatorPrompt(st, 'new', name, 'lead@example.test', 'T1');
  assert.match(pr, /Your focus is T1 "Fees"/);
  assert.match(pr, /ATF_FOCUS=T1/);
  // started on another person's task: refused
  const { launchCoordinator } = await import('../src/launch.mjs');
  run(['add', 'Greg stuff', '--for', 'greg@example.test']);
  assert.throws(() => launchCoordinator({ backend: { agents: () => new Map() }, root, planId: id, focus: 'T4', dryRun: true }), /T4 is greg's/);
});

test("a task's parts wait on its dependencies: ready once they are done", async () => {
  const { dir, run, runFail } = sandbox({ outline: true });
  const root = path.join(dir, '.atf');
  const id = fs.readFileSync(path.join(root, 'current'), 'utf8').trim();
  const { loadPlan } = await import('../src/store.mjs');
  const { attentionFor } = await import('../src/core.mjs');
  run(['add', 'Fee rules']); // T1
  run(['add', 'Fee page', '--dep', 'T1']); // T2: waits on T1
  run(['add', 'Layout', '--parent', 'T2']); // T2.1
  run(['add', 'Totals', '--parent', 'T2', '--dep', 'T2.1']); // T2.2: on T2.1 (inside T2) and T1 (via T2)
  run(['add', 'Rows', '--parent', 'T2.1']); // T2.1.1
  let st = loadPlan(root, id);
  assert.deepEqual([st.tasks['T2.1.1'].waiting_on, st.tasks['T2.1.1'].waiting_via], [['T1'], { T1: 'T2' }]);
  assert.deepEqual([...st.tasks['T2.2'].waiting_on].sort(), ['T1', 'T2.1']);
  assert.ok(!st.tasks['T2.1.1'].ready, 'not ready while T1 is open');
  assert.ok(!attentionFor(st, 'lead', 'coordinator').some((a) => a.task === 'T2.1.1'), 'nothing to start');
  assert.match(runFail(['start', 'T2.1.1'], { ATF_ACTOR: 'w', ATF_ROLE: 'subagent' }).error, /waits on T1/);
  run(['start', 'T1']);
  run(['done', 'T1', '-m', 'rules in']);
  st = loadPlan(root, id);
  assert.ok(st.tasks['T2.1.1'].ready);
  assert.deepEqual(st.tasks['T2.2'].waiting_on, ['T2.1'], 'its own, inside T2, stays');
});

test('Files (adapters/web/workspaces/files): panes, each with its tabs; split, close, move, kept', async () => {
  const Px = await import('../adapters/web/workspaces/files/panes.mjs');
  // one pane from the tabs kept before panes
  const L = Px.freshLayout(['a.js', 'b.md'], 'a.js');
  assert.deepEqual([Px.paneIds(L.root), L.panes.p1, L.focus], [['p1'], { tabs: ['a.js', 'b.md'], tab: 'a.js' }, 'p1']);
  // split right: the new pane shows the same file, and has the focus
  const p2 = Px.split(L, 'p1', 'right');
  assert.deepEqual([Px.paneIds(L.root), L.panes[p2], L.focus], [['p1', p2], { tabs: ['a.js'], tab: 'a.js' }, p2]);
  // below the first: three panes, in reading order
  const p3 = Px.split(L, 'p1', 'down');
  assert.deepEqual(Px.paneIds(L.root), ['p1', p3, p2]);
  const R = Px.rects(L.root);
  assert.deepEqual([R.panes.get('p1'), R.panes.get(p3), R.panes.get(p2)], [{ x: 0, y: 0, w: 0.5, h: 0.5 }, { x: 0, y: 0.5, w: 0.5, h: 0.5 }, { x: 0.5, y: 0, w: 0.5, h: 1 }]);
  assert.equal(R.borders.length, 2);
  // moving: by where the panes are
  assert.deepEqual([Px.neighbour(L, 'p1', 'right'), Px.neighbour(L, 'p1', 'down'), Px.neighbour(L, p2, 'left'), Px.neighbour(L, 'p1', 'left')], [p2, p3, 'p1', null]);
  // a ratio stays inside its limits
  const row = L.root.id;
  assert.ok(Px.setRatio(L, row, 0.99));
  assert.equal(L.root.r, 0.9);
  // closing: the sibling takes its place; the focus moves off a closed pane; the last pane stays
  L.focus = p3;
  L.zoom = p3;
  assert.ok(Px.closePane(L, p3));
  assert.deepEqual([Px.paneIds(L.root), L.focus, L.zoom, L.panes[p3]], [['p1', p2], 'p1', null, undefined]);
  assert.ok(Px.closePane(L, 'p1'));
  assert.deepEqual([Px.paneIds(L.root), L.focus], [[p2], p2]);
  assert.equal(Px.closePane(L, p2), false, 'the last pane stays');
  // kept in this browser: what comes back is checked (anything may be there)
  const K = Px.freshLayout(['x.js']);
  Px.split(K, 'p1', 'down');
  const back = Px.sanitize(JSON.parse(JSON.stringify(K)));
  assert.deepEqual(back, K);
  assert.equal(Px.sanitize({ root: { id: 'p1' }, panes: {} }), null, 'a pane without its tabs');
  assert.equal(Px.sanitize('nonsense'), null);
  const broken = Px.sanitize({ seq: 3, root: { id: 'n3', dir: 'row', r: 7, a: { id: 'p1' }, b: { id: 'p2' } }, panes: { p1: { tabs: ['a', 'a', 3], tab: 'zz' } }, focus: 'p2' });
  assert.deepEqual(broken, { seq: 3, root: { id: 'p1' }, panes: { p1: { tabs: ['a'], tab: 'a' } }, focus: 'p1', zoom: null }, 'a side gone: the other takes its place; tabs cleaned');
  // a new id never repeats a kept one
  const again = Px.split(back, back.focus, 'right');
  assert.ok(!Px.paneIds(K.root).includes(again));
  // dragging a file: into another pane's tabs (before one), out of its own (its last: the pane goes)
  const M = Px.freshLayout(['a', 'b']);
  const q2 = Px.split(M, 'p1', 'right', 'c');
  assert.deepEqual(M.panes[q2], { tabs: ['c'], tab: 'c' });
  assert.equal(Px.moveTab(M, 'a', 'p1', q2, 'tabs', 'c'), q2);
  assert.deepEqual([M.panes.p1, M.panes[q2], M.focus], [{ tabs: ['b'], tab: 'b' }, { tabs: ['a', 'c'], tab: 'a' }, q2]);
  // among its own tabs: reordered
  assert.equal(Px.moveTab(M, 'c', q2, q2, 'tabs', 'a'), q2);
  assert.deepEqual(M.panes[q2].tabs, ['c', 'a']);
  // onto an edge: a new pane on that side (left: before it), the file in it
  const q3 = Px.moveTab(M, 'b', 'p1', q2, 'left');
  assert.deepEqual([Px.paneIds(M.root), M.panes[q3]], [[q3, q2], { tabs: ['b'], tab: 'b' }], 'p1 lost its last tab: gone');
  // up: above
  const q4 = Px.moveTab(M, 'a', q2, q2, 'up');
  assert.deepEqual([Px.paneIds(M.root), M.panes[q2].tabs, M.panes[q4].tabs], [[q3, q4, q2], ['c'], ['a']]);
  // its own pane's edge with its only file: nothing changes
  assert.equal(Px.moveTab(M, 'c', q2, q2, 'right'), q2);
  assert.deepEqual(Px.paneIds(M.root), [q3, q4, q2]);
  // from the tree (no pane): opened there, nothing leaves
  assert.equal(Px.moveTab(M, 'd', null, q3, 'tabs'), q3);
  assert.deepEqual(M.panes[q3].tabs, ['b', 'd']);
  assert.equal(Px.moveTab(M, 'zz', q2, q3, 'tabs'), null, 'a file not in the pane it comes from');
});

test('Shells (adapters/web/workspaces/shells): the layout of spaces, tabs and panes; the prefix key', async () => {
  const Lx = await import('../adapters/web/workspaces/shells/layout.mjs');
  const L = Lx.emptyLayout();
  const sp = Lx.addSpace(L, { name: 'Work', term: 'a' });
  const tab = sp.tabs[0];
  const p1 = tab.root.id;
  const p2 = Lx.split(L, tab, p1, 'right', 'b');
  const p3 = Lx.split(L, tab, p2, 'down', 'c');
  assert.deepEqual(Lx.panes(tab.root).map((p) => p.term), ['a', 'b', 'c'], 'reading order');
  const R = Lx.rects(tab.root);
  assert.deepEqual(R.panes.get(p1), { x: 0, y: 0, w: 0.5, h: 1 });
  assert.deepEqual(R.panes.get(p3), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  assert.equal(R.borders.length, 2);
  // moving by place
  assert.equal(Lx.neighbour(tab, p1, 'right'), p2, 'the upper one: the first that overlaps most (a tie: the first)');
  assert.equal(Lx.neighbour(tab, p3, 'left'), p1);
  assert.equal(Lx.neighbour(tab, p2, 'down'), p3);
  assert.equal(Lx.neighbour(tab, p3, 'up'), p2);
  assert.equal(Lx.neighbour(tab, p1, 'left'), null);
  // resizing: the nearest split that runs that way
  assert.ok(Lx.resize(tab, p3, 'left', 0.1));
  assert.ok(Math.abs(tab.root.r - 0.4) < 1e-9, 'the vertical border moved left');
  assert.ok(Lx.resize(tab, p2, 'down', 0.25));
  assert.ok(Math.abs(tab.root.b.r - 0.75) < 1e-9, 'the inner split, by its own height');
  for (let i = 0; i < 40; i++) Lx.resize(tab, p1, 'left', 0.1);
  assert.ok(tab.root.r >= 0.08, 'never past its limit');
  // closing: the sibling takes the place
  assert.deepEqual(Lx.closePane(tab, p2), { empty: false, focus: p3 });
  assert.deepEqual(Lx.panes(tab.root).map((p) => p.term), ['a', 'c']);
  Lx.closePane(tab, p3);
  assert.equal(tab.root.id, p1, 'one pane left: the root');
  assert.deepEqual(Lx.closePane(tab, p1), { empty: true, focus: null });
  // where terminals are; a layout checked as the server checks it
  const t2 = Lx.addTab(L, sp.id, { term: 'd' });
  Lx.split(L, t2, t2.root.id, 'down', 'e');
  assert.deepEqual([...Lx.termsIn(L)].sort(), ['a', 'd', 'e']);
  assert.equal(Lx.paneOf(L, 'e').tab.id, t2.id);
  const back = Lx.sanitize(JSON.parse(JSON.stringify(L)));
  assert.deepEqual(back, L, 'a good layout comes back as it is');
  assert.throws(() => Lx.sanitize({ ...L, spaces: [{ ...sp, tabs: [{ id: 't9', root: { id: 'p1', term: null } }, { id: 't10', root: { id: 'p1', term: null } }] }] }), /repeated/);
  assert.throws(() => Lx.sanitize({ v: 2, spaces: [] }), /not a Shells layout/);
  assert.equal(Lx.sanitize({ v: 1, spaces: [{ id: 's1', name: 'x', tabs: [{ id: 't1', root: { id: 'p1', term: 'rm -rf /' } }] }] }).spaces[0].tabs[0].root.term, null, 'a terminal id is an id');
  // a terminal that ended: its panes close, then an empty tab, then an empty space (herdr's way)
  const E = Lx.emptyLayout();
  const s1 = Lx.addSpace(E, { term: 'k1' });
  Lx.split(E, s1.tabs[0], s1.tabs[0].root.id, 'right', 'k2');
  Lx.addTab(E, s1.id, { term: 'k2' });
  const s2 = Lx.addSpace(E, { term: 'k3' });
  assert.deepEqual(Lx.closeTerm(E, 'k2'), [], 'its pane, and the tab it was alone in');
  assert.deepEqual([s1.tabs.length, Lx.panes(s1.tabs[0].root).map((p) => p.term)], [1, ['k1']]);
  assert.deepEqual(Lx.closeTerm(E, 'k1'), [s1.id], 'the last pane of the last tab: the space closes');
  assert.deepEqual(E.spaces.map((x) => x.id), [s2.id]);
  assert.deepEqual(Lx.closeTerm(E, 'nope'), []);
  assert.deepEqual(Lx.agentTabs([{ kind: 'shells', items: [{ id: 'z1', kind: 'shell', exited: true }, { id: 'z2', kind: 'shell' }] }])[0].items.map((x) => x.id), ['z2'], 'an exited shell: no pane in the Agents space');
  // rearranging: split on any side, swap, move a pane beside another, into a tab, a space
  const M = Lx.emptyLayout();
  const ms = Lx.addSpace(M, { term: 'm1' });
  const mt = ms.tabs[0];
  const q1 = mt.root.id;
  const q0 = Lx.split(M, mt, q1, 'left', 'm0');
  const qu = Lx.split(M, mt, q1, 'up', 'mu');
  assert.deepEqual(Lx.panes(mt.root).map((p) => p.term), ['m0', 'mu', 'm1'], 'left and up: the new pane first');
  assert.ok(Lx.swap(mt, q0, q1));
  assert.deepEqual(Lx.panes(mt.root).map((p) => p.term), ['m1', 'mu', 'm0'], 'swapped: the panes stay, the terminals change places');
  let at2 = Lx.movePane(M, { tab: mt, pane: q0 }, { tab: mt, pane: qu, where: 'right' });
  assert.deepEqual(Lx.panes(mt.root).map((p) => p.term), ['mu', 'm1', 'm0'], 'm1 beside mu, its old place closed');
  assert.equal(Lx.findPane(mt, at2.pane).term, 'm1');
  assert.equal(Lx.movePane(M, { tab: mt, pane: at2.pane }, { tab: mt, pane: at2.pane, where: 'left' }), null, 'onto itself: nothing');
  const mt2 = Lx.addTab(M, ms.id, { term: 'n1' });
  at2 = Lx.movePane(M, { tab: mt2, pane: mt2.root.id }, { tab: mt });
  assert.deepEqual([ms.tabs.length, Lx.panes(mt.root).map((p) => p.term)], [1, ['mu', 'm1', 'm0', 'n1']], 'into a tab: beside everything; the tab it left (empty) closed');
  at2 = Lx.movePane(M, { tab: mt, pane: at2.pane }, {});
  assert.deepEqual([M.spaces.length, at2.space.tabs[0].root.term], [2, 'n1'], 'a new space');
  at2 = Lx.movePane(M, { tab: at2.tab, pane: at2.pane }, { space: ms });
  assert.deepEqual([M.spaces.length, ms.tabs.length, ms.tabs[1].root.term], [1, 2, 'n1'], 'a new tab in a space; the space it left (empty) closed');
  at2 = Lx.movePane(M, { term: 'agent-7' }, { tab: mt, pane: Lx.panes(mt.root)[0].id, where: 'down' });
  assert.equal(Lx.findPane(mt, at2.pane).term, 'agent-7', 'from the Agents space: placed');
  assert.deepEqual(Lx.sanitize(JSON.parse(JSON.stringify(M))), M, 'still a layout');
  // the Agents space: a tab per plan, or one; what is in a pane of yours left out
  const groups = [
    { kind: 'plan', plan: { key: 'r#p1', title: 'Refunds', colour: '#f00', needs: true }, items: [{ id: 'c1', kind: 'coordinator' }, { id: 'a1', kind: 'agent' }, { id: 's5', kind: 'shell' }] },
    { kind: 'plan', plan: { key: 'r#p2', title: 'Quiet', colour: '#0f0' }, items: [{ id: 's6', kind: 'shell' }] },
    { kind: 'shells', items: [{ id: 's7', kind: 'shell' }] },
  ];
  const per = Lx.agentTabs(groups, 'plan', new Set(['s6']));
  assert.deepEqual(per.map((t) => [t.key, t.items.map((x) => x.id), t.main]), [['plan:r#p1', ['c1', 'a1', 's5'], true], ['shells', ['s7'], false]], 'a plan whose only terminal is in your pane: no tab');
  const one = Lx.agentTabs(groups, 'one');
  assert.deepEqual([one.length, one[0].items.map((x) => x.id), one[0].needs], [1, ['c1', 'a1', 's5', 's6', 's7'], true]);
  // laid out: the coordinator left, the rest on the right; past what fits, overflow
  const at = Lx.autoTiles(per[0].items, { main: true, ratio: 0.6, cap: { cols: 3, rows: 3 } });
  assert.deepEqual(at.tiles[0], { id: 'c1', x: 0, y: 0, w: 0.6, h: 1 });
  assert.deepEqual(at.tiles.slice(1).map((t) => [t.id, t.x, t.y, t.h]), [['a1', 0.6, 0, 0.5], ['s5', 0.6, 0.5, 0.5]]);
  const many = Array.from({ length: 9 }, (_, i) => ({ id: `x${i}` }));
  const small = Lx.autoTiles(many, { cap: { cols: 2, rows: 2 }, first: ['x8'] });
  assert.deepEqual([small.tiles.map((t) => t.id), small.overflow], [['x8', 'x0', 'x1', 'x2'], ['x3', 'x4', 'x5', 'x6', 'x7']], 'one swapped in comes first');
  // the prefix key
  const { parseKey, keyMatches } = await import('../adapters/web/public/keys.js');
  const k = parseKey('ctrl+b');
  assert.deepEqual(k, { ctrl: true, alt: false, shift: false, meta: false, key: 'b' });
  assert.equal(parseKey('b'), null, 'a plain key would be typed');
  assert.equal(parseKey('hyper+b'), null);
  assert.ok(parseKey('alt+space'));
  assert.ok(keyMatches({ key: 'b', code: 'KeyB', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false }, k));
  assert.ok(keyMatches({ key: '∫', code: 'KeyB', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false }, k), 'by the physical key too');
  assert.ok(!keyMatches({ key: 'b', code: 'KeyB', ctrlKey: true, altKey: false, metaKey: false, shiftKey: true }, k));
  assert.ok(!keyMatches({ key: 'b', code: 'KeyB', ctrlKey: false, altKey: false, metaKey: true, shiftKey: false }, k));
});

test('Mermaid diagrams: strict, no HTML labels, the theme\'s colours, CSS that loads nothing, a row says [diagram]', async () => {
  const M = await import('../adapters/web/public/mermaid.js');
  const c = M.mermaidConfig({ base: '#24273a', surface0: '#363a4f', text: '#cad3f5', blue: '#8aadf4' }, 'JetBrains Mono');
  assert.equal(c.securityLevel, 'strict');
  assert.equal(c.htmlLabels, false);
  assert.equal(c.flowchart.htmlLabels, false);
  assert.equal(c.startOnLoad, false);
  assert.equal(c.theme, 'base');
  assert.equal(c.themeVariables.primaryColor, '#363a4f');
  assert.equal(c.themeVariables.primaryTextColor, '#cad3f5');
  assert.equal(c.themeVariables.fontFamily, 'JetBrains Mono');
  assert.equal(c.darkMode, true);
  assert.equal(M.mermaidConfig({ base: '#eff1f5' }).darkMode, false, 'Latte is light');
  assert.equal(M.isDark('#000'), true);
  assert.equal(M.isDark('#fff'), false);
  assert.equal(M.isDark('not a colour'), true);
  const css = M.cleanCss('@import url(http://x/y.css); .a{fill:url(#grad)} .b{background:url( "https://x/leak" )} .c{width:expression(alert(1))} .d{behavior:url(x.htc)}');
  assert.ok(!/@import|http|expression|behavior/i.test(css), css);
  assert.ok(css.includes('url(#grad)'), 'a reference inside the diagram stays');
  globalThis.addEventListener ??= () => {}; // util.js listens in the page
  const { mdPlain } = await import('../adapters/web/public/util.js');
  assert.equal(mdPlain('Which path?\n\n```mermaid\nflowchart LR\n  A-->B\n```\n\nOk?'), 'Which path?\n[diagram]\nOk?');
  assert.equal(mdPlain('```js\nx\n```').trim(), 'x', 'other code keeps its text');
});

test('Plans workspace: the index row, the plan as the workspace reads it, outcomes, marks', async () => {
  const P = await import('../adapters/web/workspaces/plans/plan.mjs');
  const n = (seq, kind, message, actor = 'lead') => ({ seq, ts: `2026-12-12T10:00:${String(seq).padStart(2, '0')}Z`, actor, kind, message });
  const st = {
    id: 'p1', title: 'Checkout', goal: 'One page', description: 'brief', status: 'active', status_message: null, coordinator: 'lead', last_seq: 30,
    created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-12T10:00:30Z', total: 3, progress: 1 / 3,
    counts: { todo: 1, in_progress: 1, blocked: 0, review: 0, done: 1, failed: 0, cancelled: 0 },
    docs: ['.atf/plans/p1/docs/design.md'], order: ['T1', 'T1.1', 'T2'],
    notes: [n(2, 'decision', 'one page'), n(3, 'seen', 'x'), n(20, 'checkpoint', 'half way')],
    checkpoint: n(20, 'checkpoint', 'half way'),
    tasks: {
      T1: { title: 'API', status: 'in_progress', rollup_status: 'in_progress', children: ['T1.1'], depth: 0, notes: [], history: [], artifacts: [], steps: [] },
      'T1.1': {
        title: 'Cart', status: 'done', parent: 'T1', children: [], depth: 1, deps: [], steps: [{ n: 1, title: 'a', status: 'done', ts: 'x' }],
        notes: [n(5, 'decision', 'no cache', 'backend'), n(6, 'checkpoint', 'nearly', 'backend')],
        history: [{ seq: 4, ts: 't', type: 'status', from: 'todo', to: 'in_progress' }, { seq: 7, ts: 't', type: 'step' }, { seq: 8, ts: 't', type: 'status', from: 'in_progress', to: 'done', message: 'GET /checkout works' }],
        artifacts: [{ seq: 9, kind: 'commit', ref: 'a41c9e2' }, { seq: 10, kind: 'maven', ref: '/x.log', cmd: 'mvn' }, { seq: 11, kind: 'log', ref: '/y', live: true }],
      },
      T2: { title: 'Page', status: 'blocked', blocked_for: 'human', children: [], depth: 0, deps: ['T1.1'], notes: [n(25, 'checkpoint', 'so far', 'frontend')], history: [{ seq: 26, ts: 't', type: 'status', from: 'in_progress', to: 'blocked', message: 'which layout?' }], artifacts: [] },
    },
  };
  const row = P.indexRow(st, { root: '/r/.atf', project: 'shop', forYou: 2 });
  assert.equal(row.key, '/r/.atf#p1');
  assert.deepEqual([row.open, row.done, row.working, row.total, row.forYou, row.seq], [true, 1, 1, 3, 2, 30]);
  assert.equal(P.indexRow({ ...st, status: 'completed' }, { root: '/r', project: 'shop' }).open, false, 'completed: closed');
  const away = P.indexRow(st, { root: '/r', project: 'shop', forYou: 2, forYouNamed: 1, away: { at: '2026-12-12T10:00:00Z', freed: 10, dirs: [] } });
  assert.deepEqual([away.open, away.away, away.forYouNamed], [false, { at: '2026-12-12T10:00:00Z', freed: 10 }, 1], 'put away: with the closed ones; what a muted plan counts');

  const d = P.docPlan(st);
  assert.deepEqual(d.notes.map((x) => x.kind), ['decision', 'checkpoint'], 'seen notes are not the plan’s');
  assert.deepEqual(d.tasks['T1.1'].artifacts.map((a) => a.ref), ['a41c9e2'], 'runs and live logs are the live views’');
  assert.deepEqual(d.tasks['T1.1'].history.map((h) => h.to), ['in_progress', 'done'], 'status changes only');
  assert.equal(d.tasks.T1.rollup, 'in_progress');
  assert.equal(d.docs[0], '.atf/plans/p1/docs/design.md');
  assert.equal(d.shared, false, 'a private plan');
  assert.equal(row.shared, false);
  const sh = P.docPlan({ ...st, shared: { ts: 't' }, notes: [{ ...n(2, 'decision', 'one page'), person: 'lea@x.io' }], tasks: { ...st.tasks, T2: { ...st.tasks.T2, holder: 'lea@x.io', blocked_person: 'lea@x.io' } } });
  assert.equal(sh.shared, true);
  assert.deepEqual([sh.tasks.T2.holder, sh.tasks.T2.blocked_person, sh.tasks.T1.holder], ['lea@x.io', 'lea@x.io', null], 'who holds it, whose `human` its question is');
  assert.equal(sh.notes[0].person, 'lea@x.io', 'whose agent wrote it');
  const dv = P.docPlan({ ...st, docvers: { 'design.md': [{ ts: 't1', actor: 'w1' }, { ts: 't2', actor: 'human', person: 'lea@x.io' }] } }).docvers;
  assert.deepEqual(dv, { 'design.md': { n: 2, ts: 't2', actor: 'human', person: 'lea@x.io', deleted: false } }, 'a document\'s versions: how many, the last');
  assert.deepEqual(d.docvers, {}, 'none recorded');
  assert.equal(P.timeline(sh).find((e) => e.kind === 'decision' && !e.task).person, 'lea@x.io', 'the timeline names it too');

  assert.deepEqual(P.outcome(d.tasks['T1.1']), { kind: 'done', message: 'GET /checkout works', ts: 't' }, 'an ended task: its last word, not an earlier checkpoint');
  assert.equal(P.outcome(d.tasks.T2).kind, 'blocked', 'a waiting task: its question');
  assert.equal(P.outcome(d.tasks.T2).message, 'which layout?');
  assert.equal(P.outcome({ status: 'in_progress', history: [], notes: [n(1, 'checkpoint', 'so far')] }).kind, 'checkpoint', 'at work: where it stands');
  assert.equal(P.outcome(d.tasks.T1), null);

  const ch = P.changedSince(d, 9);
  assert.deepEqual([...ch.tasks].sort(), ['T2'], 'only what has news after seq 9 (T1.1’s commit at 9 was seen)');
  assert.deepEqual([...ch.notes].sort((a, b) => a - b), [20, 25]);
  assert.equal(P.changedSince(d, null).tasks.size, 0, 'never read: nothing marked');

  const rows = [
    { key: 'a', title: 'Beta', project: 'x', goal: '', id: 'a', open: true, progress: 0.5, updated_at: '2026-01-02', forYou: 0 },
    { key: 'b', title: 'alpha', project: 'y', goal: 'search speed', id: 'b', open: false, progress: 1, updated_at: '2026-01-03', forYou: 0 },
    { key: 'c', title: 'Gamma', project: 'x', goal: '', id: 'c', open: true, progress: 0.5, updated_at: '2026-01-01', forYou: 3 },
  ];
  assert.deepEqual(P.filterRows(rows).map((r) => r.key), ['a', 'c'], 'open by default');
  assert.deepEqual(P.filterRows(rows, '', 'closed').map((r) => r.key), ['b']);
  assert.deepEqual(P.filterRows(rows, 'SEARCH spe', 'all').map((r) => r.key), ['b'], 'every word, in the goal too, any case');
  assert.deepEqual(P.sortRows(rows, 'activity').map((r) => r.key), ['b', 'a', 'c']);
  assert.deepEqual(P.sortRows(rows, 'title', false).map((r) => r.key), ['b', 'a', 'c'], 'A to Z, case ignored');
  assert.deepEqual(P.sortRows(rows, 'progress').map((r) => r.key), ['b', 'a', 'c'], 'ties keep their order');
  assert.deepEqual(P.sortRows(rows, 'you').map((r) => r.key)[0], 'c');
  // nothing moves on its own: a plan that changes keeps its place, a new one comes last, a gone one goes
  const later = [{ ...rows[2], updated_at: '2026-02-01' }, rows[0], { key: 'd', title: 'Delta', project: 'x', goal: '', id: 'd', open: true, progress: 0, updated_at: '2026-01-05', forYou: 0 }];
  assert.deepEqual(P.keepOrder(['b', 'a', 'c'], later, 'activity', true), ['a', 'c', 'd']);
});

test('Plans workspace: a part’s stats, the state filter, the timeline and the plan’s search', async () => {
  const P = await import('../adapters/web/workspaces/plans/plan.mjs');
  const T = (id, o) => ({ id, title: id, description: '', acceptance: [], children: [], parent: null, deps: [], notes: [], history: [], artifacts: [], ...o });
  const doc = {
    notes: [{ seq: 2, ts: '2026-12-01T09:00:00Z', actor: 'lead', kind: 'decision', message: 'Kafka for events' }],
    order: ['T1', 'T1.1', 'T1.2', 'T1.3', 'T2'],
    tasks: {
      T1: T('T1', { title: 'Data stores', children: ['T1.1', 'T1.2', 'T1.3'], status: 'in_progress' }),
      'T1.1': T('T1.1', { title: 'Session store to Redis', parent: 'T1', status: 'done', description: 'Memcached goes',
        history: [{ seq: 3, ts: '2026-12-02T10:00:00Z', actor: 'dba', from: 'todo', to: 'in_progress', message: null }, { seq: 6, ts: '2026-12-03T10:00:00Z', actor: 'dba', from: 'in_progress', to: 'done', message: 'Sessions in Redis 7' }],
        artifacts: [{ seq: 5, ts: '2026-12-03T09:00:00Z', actor: 'dba', kind: 'commit', ref: 'c4e19a0', description: 'sessions moved' }] }),
      'T1.2': T('T1.2', { title: 'Backups', parent: 'T1', status: 'review', reviewer: 'human', history: [{ seq: 7, ts: '2026-12-04T10:00:00Z', actor: 'dba', from: 'in_progress', to: 'review', message: 'runbook ready' }] }),
      'T1.3': T('T1.3', { title: 'MySQL leftovers', parent: 'T1', status: 'cancelled' }),
      T2: T('T2', { title: 'Payments', status: 'blocked', blocked_for: 'human', notes: [{ seq: 8, ts: '2026-12-05T10:00:00Z', actor: 'pay', kind: 'question', message: 'which IPs?' }] }),
    },
  };
  assert.deepEqual(P.partStats(doc, 'T1'), { total: 2, done: 1, working: 0, waiting: 1, forYou: 1, failed: 0 }, 'its leaves, cancelled ones not counted');
  assert.equal(P.partStats(doc, 'T2').forYou, 1, 'a leaf is its own part');
  assert.deepEqual([...P.keepTasks(doc, 'all')].sort(), ['T1', 'T1.1', 'T1.2', 'T1.3', 'T2']);
  assert.deepEqual([...P.keepTasks(doc, 'left')].sort(), ['T1', 'T1.2', 'T2'], 'what is not done, with the parts above it');
  assert.deepEqual([...P.keepTasks(doc, 'done')].sort(), ['T1', 'T1.1']);
  assert.deepEqual([...P.keepTasks(doc, 'waiting')].sort(), ['T1', 'T1.2', 'T2']);
  assert.deepEqual([...P.keepTasks(doc, 'working')], [], 'nothing at work: nothing, not its parts either');
  assert.deepEqual([...P.keepTasks({ ...doc, tasks: { ...doc.tasks, 'T1.3': { ...doc.tasks['T1.3'], status: 'in_progress' } } }, 'working')].sort(), ['T1', 'T1.3']);

  // a shared plan: whose a question or review is, who holds what
  const me = 'greg@x.io';
  const team = { ...doc, shared: true, tasks: { ...doc.tasks,
    T1: { ...doc.tasks.T1, holder: me },
    'T1.1': { ...doc.tasks['T1.1'], holder: me },
    'T1.2': { ...doc.tasks['T1.2'], holder: 'lea@x.io', reviewer_person: 'lea@x.io' },
    T2: { ...doc.tasks.T2, holder: null, blocked_person: me },
  } };
  assert.equal(P.waitsForMe(team.tasks['T1.2'], me), false, 'another person\'s `human`: theirs, not yours');
  assert.equal(P.waitsForMe(team.tasks['T1.2'], 'lea@x.io'), true);
  assert.equal(P.waitsForMe(team.tasks.T2, me), true);
  assert.equal(P.waitsForMe(team.tasks['T1.2']), true, 'nobody known: as before');
  assert.equal(P.waitsForMe({ status: 'review', reviewer: me }, me), true, 'for your email');
  assert.equal(P.partStats(team, 'T1', me).forYou, 0, 'Lea\'s review is not yours');
  assert.equal(P.partStats(team, 'T1', 'lea@x.io').forYou, 1);
  assert.deepEqual([...P.keepTasks(team, 'mine', me)].sort(), ['T1', 'T1.1'], 'what you hold, with the parts above');
  assert.deepEqual([...P.keepTasks(team, 'mine', null)], [], 'nobody known: nothing is yours');
  assert.deepEqual([...P.keepTasks(team, 'nobody', me)].sort(), ['T2'], 'not held and not ended: open to take (cancelled T1.3 is not)');

  // the Team section: open plan questions, conflicts, your tasks taken over; yours first
  const tq = { ...team,
    questions: [
      { id: 'Q1', seq: 20, ts: '2026-12-06T10:00:00Z', actor: 'w1', person: 'lea@x.io', message: 'fee cap?', for: null, status: 'open', answer: null },
      { id: 'Q2', seq: 21, ts: '2026-12-07T10:00:00Z', actor: 'w2', person: 'lea@x.io', message: 'which bank?', for: me, status: 'open', answer: null },
      { id: 'Q3', seq: 22, ts: '2026-12-07T11:00:00Z', actor: 'w2', person: 'lea@x.io', message: 'old fees?', for: 'lea@x.io', status: 'answered', answer: { seq: 23, ts: '2026-12-08T10:00:00Z', actor: 'human', person: 'lea@x.io', message: 'dropped in 2024' } },
    ],
    conflicts: [{ id: 'C1', item: 'T2', persons: ['lea@x.io', me], what: null, seq: 24, ts: '2026-12-08T11:00:00Z', actor: 'sync', status: 'open' }, { id: 'C2', item: 'T1', persons: [me], seq: 25, ts: 't', status: 'resolved' }],
    tasks: { ...team.tasks, 'T1.1': { ...team.tasks['T1.1'], taken: { from: me, by: 'lea@x.io', ts: '2026-12-09T10:00:00Z' } } },
  };
  const ti = P.teamItems(tq, me);
  assert.deepEqual(ti.map((x) => [x.kind, x.id, x.mine]), [['taken', 'T1.1', true], ['conflict', 'C1', true], ['question', 'Q2', true], ['question', 'Q1', false]], 'open ones only; yours first, newest first');
  assert.equal(ti.find((x) => x.id === 'C1').task, 'T2');
  assert.equal(P.teamItems({ ...tq, conflicts: [{ ...tq.conflicts[0], said: conflictSaid(tq.conflicts[0]) }] }, me).find((x) => x.id === 'C1').text, `T2 was changed by lea and ${me.split('@')[0]} at the same time (out of sync): check it is as it should be`, 'a conflict reads as Needs you says it');
  assert.deepEqual(P.teamItems(tq, 'lea@x.io').map((x) => [x.id, x.mine]), [['C1', true], ['Q2', false], ['Q1', false]], 'Greg\'s question and Greg\'s taken task are not Lea\'s');
  assert.equal(P.teamItems({ ...tq, questions: [{ ...tq.questions[0], for: 'human', person: me }], conflicts: [], tasks: team.tasks }, me)[0].mine, true, '`human`: the asker\'s person');
  const tl2 = P.timeline(tq);
  const team3 = (e) => /^(Q3|C1):/.test(e.text ?? '');
  assert.deepEqual(tl2.filter(team3).map((e) => [e.kind, e.text, e.task]), [['conflict', 'C1: changed at once, out of sync', 'T2'], ['answered', 'Q3: dropped in 2024', null], ['question', 'Q3: old fees?', null]], 'plan questions asked and answered, conflicts (on their task), in the timeline');

  const tl = P.timeline(doc);
  assert.deepEqual(tl.map((e) => [e.task, e.kind]), [['T2', 'question'], ['T1.2', 'review'], ['T1.1', 'done'], ['T1.1', 'commit'], ['T1.1', 'started'], [null, 'decision']], 'newest first; started, ended, notes, commits');
  assert.equal(tl.find((e) => e.kind === 'commit').ref, 'c4e19a0');

  // the plan's full-text search: what a file of its folder is, a run's file, the terms
  assert.deepEqual(['events.jsonl', 'docs/a/b.md', 'files/ab12', 'scratch/x.txt', 'live/runs/T1.2-1796312154165-tests.log', 'live/runs/T1-1-maven.baseline.json', 'state.json', 'live/dba.json'].map(P.sourceOf), ['log', 'docs', 'written', 'scratch', 'runs', null, null, null]);
  assert.deepEqual(P.runOf('T4.3-1796312154165-tests.log'), { task: 'T4.3', ts: new Date(1796312154165).toISOString(), kind: 'tests' });
  assert.equal(P.runOf('notes.log'), null);
  assert.deepEqual(P.terms('Redis  "Session   STORE" redis "'), ['redis', 'session store'], 'words and "phrases", any case, once');
  assert.deepEqual(P.wordsOf(['redis', 'session store']), ['redis', 'session', 'store']);
  // a file: every term in its text or its name, anywhere in it; its lines with a word
  const md = '# Cut-over runbook\n\n## Before\nLower the DNS TTL.\n\nCheck the session\nstore keys.\n';
  assert.ok(P.fileMatches(md, 'runbook.md', P.terms('runbook dns')), 'words far apart: still the file');
  assert.ok(P.fileMatches(md, 'docs/runbook.md', P.terms('runbook ttl')));
  assert.ok(P.fileMatches(md, 'x.md', P.terms('"session store"')), 'a phrase across a line break');
  assert.ok(!P.fileMatches(md, 'x.md', P.terms('dns kafka')), 'every term');
  assert.deepEqual(P.lineHits(md, P.terms('runbook dns')), { lines: [{ line: 1, text: '# Cut-over runbook' }, { line: 4, text: 'Lower the DNS TTL.' }], total: 2 });
  assert.deepEqual(P.lineHits(md, P.terms('"session store"'), { max: 1 }), { lines: [{ line: 6, text: 'Check the session' }], total: 2 }, 'a phrase’s words line by line; at most max, all counted');
  const long = P.lineHits(`${'x '.repeat(200)}needle ${'y '.repeat(200)}`, ['needle'], { width: 40 }).lines[0].text;
  assert.ok(long.startsWith('…') && long.endsWith('…') && long.includes('needle') && long.length <= 42, 'a long line cut around the word');
  // the log: every event, newest first; its data's words (any depth), its task and writer, not its type
  const ev = (seq, type, task, actor, data) => JSON.stringify({ seq, ts: `2026-12-0${seq}T10:00:00Z`, type, task, actor: { id: actor }, data });
  const log = [ev(1, 'task.created', 'T1', 'lead', { title: 'Session store to Redis', acceptance: ['no shopper logged out'] }), ev(2, 'task.note', 'T1', 'dba', { message: 'Redis\ncluster mode', kind: 'decision' }), 'not json', ev(3, 'task.status', 'T2', 'pay', { to: 'done', message: 'IPs listed' }), ''].join('\n');
  assert.deepEqual(P.logHits(log, P.terms('redis')).events.map((e) => [e.seq, e.type, e.task, e.actor, e.text]), [[2, 'task.note', 'T1', 'dba', 'Redis cluster mode'], [1, 'task.created', 'T1', 'lead', 'Session store to Redis']]);
  assert.deepEqual(P.logHits(log, P.terms('logged out shopper')).events.map((e) => e.seq), [1], 'in a list in its data');
  assert.deepEqual(P.logHits(log, P.terms('dba cluster')).events.map((e) => e.seq), [2], 'who wrote it');
  assert.deepEqual(P.logHits(log, P.terms('T2')).events.map((e) => e.seq), [3], 'its task');
  assert.equal(P.logHits(log, P.terms('task')).total, 0, 'not its type');
  assert.deepEqual(P.logHits(log, P.terms('"redis cluster"')).events.map((e) => e.seq), [2], 'a phrase over the words, not the JSON (a line break escaped there)');
  assert.deepEqual(P.logHits(log, P.terms('redis'), { max: 1 }), { events: [P.logHits(log, P.terms('redis')).events[0]], total: 2 });
  assert.deepEqual(P.logHits(log, []), { events: [], total: 0 });
});

test('Plans workspace: the Search finds tasks by id, title, description, people', async () => {
  const P = await import('../adapters/web/workspaces/plans/plan.mjs');
  const t = (id, title, o = {}) => ({ id, title, description: '', acceptance: [], steps: [], history: [], assignee: null, ...o });
  const doc = { order: ['T1', 'T3', 'T3.1', 'T31'], tasks: { T1: t('T1', 'Fee rules', { description: 'the bursar decides', assignee: 'w1' }), T3: t('T3', 'Reminder emails'), 'T3.1': t('T3.1', 'Templates', { acceptance: ['a reminder per loan'] }), T31: t('T31', 'Other') } };
  const f = (q) => P.findTasks(doc, P.terms(q), (x) => [x.assignee === 'w1' ? 'Ada' : '']).map((x) => `${x.id}:${x.on}`);
  assert.deepEqual(f('T3'), ['T3:id', 'T3.1:id'], 'an id: it and its parts, not T31');
  assert.deepEqual(f('reminder'), ['T3:title', 'T3.1:criteria'], 'the title first');
  assert.deepEqual(f('bursar'), ['T1:description']);
  assert.deepEqual(f('ada'), ['T1:people']);
  assert.deepEqual(f('t3 templates'), ['T3.1:id'], 'every term');
  assert.deepEqual(f('"fee rules"'), ['T1:title']);
  assert.deepEqual(f(''), []);
});

test('Plans workspace: the Documents, with the tasks that wrote, changed, attached or named them', async () => {
  const P = await import('../adapters/web/workspaces/plans/plan.mjs');
  const F = '.atf/plans/p1/docs/';
  const task = (id, o = {}) => ({ id, title: id, children: [], assignee: null, history: [], notes: [], artifacts: [], started_at: null, finished_at: null, ...o });
  const doc = {
    id: 'p1',
    order: ['T1', 'T2', 'T3'],
    tasks: {
      T1: task('T1', { assignee: 'w1', history: [{ ts: '2026-12-01T10:00:00Z', actor: 'w1', to: 'done', message: 'Wrote it, see notices.md; tone as in docs/fees.md.' }] }),
      T2: task('T2', { assignee: 'w2', artifacts: [{ ts: '2026-12-01T11:00:00Z', actor: 'w2', kind: 'file', ref: 'CHANGELOG.md', description: null }], history: [{ ts: '2026-12-01T11:05:00Z', actor: 'w2', to: 'review', message: 'Done: `CHANGELOG.md` and nothing.mdx, v1.2' }] }),
      T3: task('T3', { assignee: 'w3' }),
    },
    docs: ['README.md', `${F}notices.md`, `${F}calls/bursar.md`],
    docvers: { 'notices.md': { n: 3 } },
    docwrites: { [`${F}notices.md`]: [{ ts: '2026-12-01T09:00:00Z', actor: 'w1', task: 'T1' }, { ts: '2026-12-02T09:00:00Z', actor: 'w3', task: null }], 'README.md': [{ ts: '2026-12-01T08:00:00Z', actor: 'lead', task: null }] },
    written: [{ path: 'notes/call.md', versions: [{ ts: '2026-12-01T07:00:00Z', actor: 'w3' }] }],
    notes: [{ ts: '2026-12-03T09:00:00Z', actor: 'lead', kind: 'reply', message: 'The call is in calls/bursar.md.' }],
    questions: [{ id: 'Q1', ts: '2026-12-03T10:00:00Z', actor: 'lead', message: 'Is ./docs/fees.md right?', answer: null }],
    asked: [],
  };
  assert.deepEqual(P.mentionedPaths(doc).sort(), ['CHANGELOG.md', 'calls/bursar.md', 'docs/fees.md', 'notices.md']);
  const files = { 'docs/fees.md': { mtime: Date.parse('2026-11-01T00:00:00Z'), size: 9, as: 'docs/fees.md' }, 'CHANGELOG.md': { mtime: 1, size: 1, as: 'CHANGELOG.md' }, 'README.md': { mtime: 1, size: 1, as: 'README.md' } };
  const ds = P.documents(doc, files);
  const by = (p) => ds.find((d) => d.path === p);
  assert.deepEqual(ds.map((d) => [d.group, d.path]), [
    ['plan', `${F}calls/bursar.md`], ['plan', `${F}notices.md`], ['plan', 'README.md'],
    ['written', 'notes/call.md'],
    ['mentioned', 'CHANGELOG.md'], ['mentioned', 'docs/fees.md'],
  ], 'grouped, newest change first; a named file that is no file of the project (nothing.mdx, not found) left out');
  assert.deepEqual(by(`${F}notices.md`).by.map((b) => [b.task, b.how, b.what ?? null]), [['T1', 'created', null], ['T1', 'mentioned', 'done'], ['T3', 'changed', null]], 'w3 wrote it with no task said: its task by who it is');
  assert.equal(by(`${F}notices.md`).versions, 3);
  assert.equal(by(`${F}notices.md`).name, 'notices.md');
  assert.deepEqual(by(`${F}calls/bursar.md`).by.map((b) => [b.task, b.how, b.what]), [[null, 'mentioned', 'coordinator reply']], 'named by its name in the folder');
  assert.deepEqual(by('README.md').listed, true);
  assert.deepEqual(by('notes/call.md').by.map((b) => [b.task, b.how]), [['T3', 'created']]);
  assert.deepEqual(by('docs/fees.md').by.map((b) => [b.task, b.what]), [['T1', 'done'], [null, 'question Q1']]);
  assert.deepEqual(by('CHANGELOG.md').by.map((b) => [b.task, b.how]), [['T2', 'attached'], ['T2', 'mentioned']]);
  assert.equal(by('docs/fees.md').last.ts, '2026-11-01T00:00:00.000Z', 'last changed: the file, nothing wrote it');
  assert.equal(P.taskOfActor(doc, 'w2', 'x'), 'T2');
  assert.equal(P.taskOfActor(doc, 'lead', 'x'), null, 'a coordinator: no task');
  // the filter: by task id and title, people, where it was named
  const txt = P.docText(by(`${F}notices.md`), { tasks: { T1: { title: 'Draft the notices' }, T3: { title: 'Bursar review' } } }, (a) => ({ w1: 'Ada', w3: 'Bob' })[a] ?? a);
  for (const w of ['t1', 'draft the', 'bursar review', 'ada', 'bob', 'done', 'notices.md']) assert.ok(txt.includes(w), w);
});

test('Plans workspace: the Lanes, where the time went', async () => {
  const P = await import('../adapters/web/workspaces/plans/plan.mjs');
  const H = 3600e3;
  const T = (h) => new Date(Date.UTC(2026, 11, 1) + h * H).toISOString();
  const task = (id, x) => ({ id, title: id, status: 'todo', parent: null, children: [], depth: 0, reviewer: null, history: [], activity: [], moves: [], created_at: T(0), ...x });
  const st = (seq, h, from, to, more = {}) => ({ seq, ts: T(h), actor: 'w', from, to, message: null, ...more });
  const doc = {
    status: 'active', created_at: T(0), updated_at: T(9), order: ['P', 'A', 'B', 'C'],
    tasks: {
      P: task('P', { children: ['A', 'B'] }),
      // A: waits 1 h, works 1-3 (nothing written 1-2.5: quiet 1.5 h), blocked on you 3-5, works 5-6, in review by you 6-8, done
      A: task('A', { parent: 'P', depth: 1, reviewer: 'human', history: [st(1, 1, 'todo', 'in_progress'), st(2, 3, 'in_progress', 'blocked', { blocked: 'human' }), st(3, 5, 'blocked', 'in_progress'), st(4, 6, 'in_progress', 'review'), st(5, 8, 'review', 'done')], activity: [T(2.5), T(5.5)], moves: [{ ts: T(0), type: 'assigned', to: 'w' }, { ts: T(4), type: 'held', to: 'greg@x.io', from: 'lea@x.io' }] }),
      // B: still at work since 2, nothing written: quiet until now (10)
      B: task('B', { parent: 'P', depth: 1, history: [st(6, 2, 'todo', 'in_progress')] }),
      // C: never started
      C: task('C', { created_at: T(4) }),
    },
  };
  const L = P.lanes(doc, Date.parse(T(10)));
  const A = L.rows.A;
  assert.deepEqual(A.segs.map((g) => [g.state, g.who, (g.to - g.from) / H]), [['waiting', null, 1], ['working', null, 2], ['blocked', 'human', 2], ['working', null, 1], ['review', 'human', 2]]);
  assert.deepEqual(A.end && [A.end.state, (A.end.at - A.from) / H], ['done', 8], 'ends where it was done');
  assert.deepEqual(A.quiet.map((q) => [(q.from - A.from) / H, (q.to - q.from) / H]), [[1, 1.5]], 'quiet: at work, nothing written for more than 30 min');
  assert.deepEqual({ w: A.stats.working / H, b: A.stats.blocked / H, r: A.stats.review / H, wait: A.stats.waiting / H, lead: A.stats.lead / H, cycle: A.stats.cycle / H }, { w: 3, b: 2, r: 2, wait: 1, lead: 8, cycle: 7 });
  assert.deepEqual(A.moves.map((m) => m.type), ['held'], 'changes of hands, not its first assignee');
  const B = L.rows.B;
  assert.ok(B.segs.at(-1).open && B.quiet.at(-1).open && (B.quiet.at(-1).to - B.quiet.at(-1).from) / H === 8, 'still at work: open to now, quiet to now');
  assert.equal(L.rows.C.stats.started, false);
  assert.equal(L.rows.C.stats.waiting / H, 6, 'not started: waiting until now');
  assert.deepEqual([L.rows.P.group, (L.rows.P.to - L.rows.P.from) / H], [true, 10], 'a part spans its tasks');
  assert.deepEqual(L.top.working.map((x) => [x.id, x.ms / H]), [['B', 8], ['A', 3]], 'longest at work first');
  assert.deepEqual(L.top.waiting.map((x) => x.id), ['C', 'B', 'A']);
  assert.equal(L.totals['blocked-human'] / H, 2);
  assert.equal(L.totals['review-human'] / H, 2);
  // a closed plan ends when it was last written to, not now
  assert.equal(P.lanes({ ...doc, status: 'completed' }, Date.parse(T(50))).end, Date.parse(T(9)));
  assert.equal(P.span(3 * H + 5 * 60e3), '3 h 05');
  assert.equal(P.span(50 * H), '2 d 2 h');
});

test('atf.proxy: atf-web\'s cookie and authorization never reach the app, its Set-Cookie and Service-Worker-Allowed never reach the browser', async () => {
  const http = await import('node:http');
  const { proxyTo } = await import('../adapters/web/proxy.mjs');
  let seen = null;
  const target = http.createServer((req, res) => {
    seen = req.headers;
    res.writeHead(200, { 'Set-Cookie': 'x=1; Path=/', 'Service-Worker-Allowed': '/', 'X-Ok': 'yes', 'Content-Type': 'text/plain' });
    res.end(`path ${req.url}`);
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  let used = 0;
  const proxy = proxyTo({ port: () => target.address().port, headers: { 'x-app-token': () => 'secret' }, onUse: () => used++ });
  const front = http.createServer((req, res) => proxy.request(req, res, req.url.replace(/^\/app\/demo/, '')));
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${front.address().port}/app/demo/page?q=1`, { headers: { cookie: 'atf_token_7420=tok', authorization: 'Bearer tok' } });
    assert.equal(await r.text(), 'path /page?q=1');
    assert.equal(r.headers.get('x-ok'), 'yes');
    assert.equal(r.headers.get('set-cookie'), null, 'the target\'s cookies would be atf-web\'s');
    assert.equal(r.headers.get('service-worker-allowed'), null, 'no service worker scoped above /app/<name>/');
    assert.equal(seen.cookie, undefined);
    assert.equal(seen.authorization, undefined);
    assert.equal(seen['x-app-token'], 'secret');
    assert.equal(used, 1);
  } finally {
    front.close();
    target.close();
  }
});


// a piece of GitHub's page "Models and pricing for GitHub Copilot", as its markdown is
const PRICE_PAGE = `## Pricing tables

All prices are **per 1 million tokens**.

### OpenAI

<div class="table-nowrap-first-column" role="region" aria-label="OpenAI model pricing" tabindex="0">

| Model         | Release status | Category    | Tier         | Threshold (input tokens) |  Input | Cached input |    Cache write | Output |
| ------------- | -------------- | ----------- | ------------ | ------------------------ | -----: | -----------: | -------------: | -----: |
|               |                |             |              |                          |        |              |                |        |
| GPT-5.3-Codex | GA             | Powerful    | Default      | Not applicable           |  $1.75 |       $0.175 | Not applicable | $14.00 |
|               |                |             |              |                          |        |              |                |        |
| GPT-6 Luna    | GA             | Lightweight | Default      | ≤ 272K                   |  $0.10 |        $0.01 |         $0.125 |  $0.50 |
|               |                |             |              |                          |        |              |                |        |
| GPT-6 Luna    | GA             | Lightweight | Long context | > 272K                   |  $0.20 |        $0.02 |          $0.25 |  $0.75 |

</div>

### Microsoft

<div class="table-nowrap-first-column" role="region" aria-label="Microsoft model pricing" tabindex="0">

| Model                                     | Release status | Category    | Input | Cached input | Output |
| ----------------------------------------- | -------------- | ----------- | ----: | -----------: | -----: |
| MAI Code 2[^mai-code-2-promo]             | GA             | Powerful    | $0.50 |       $0.025 |  $2.50 |

</div>

### Image generation models

| Model               | Release status | Text input | Cached text input | Image input | Cached image input | Image output |
| ------------------- | -------------- | ---------- | ----------------- | ----------- | ------------------ | ------------ |
| GPT Image 3         | GA             | $5.00      | $1.25             | $8.00       | $2.00              | $32.00       |

## Pricing and usage cost considerations for Copilot code review

| Review effort level | Typical range per review | Approximate average per review |
| ------------------- | ------------------------ | ------------------------------ |
| Low                 | $0.10 - $0.30            | $0.20                          |
`;

test('Copilot list prices: GitHub’s page parsed (tiers by input size, no cache-write price, footnotes; not the image or code-review tables), model ids matched to its names, read again once a day, the copy kept when a read fails', async () => {
  const P = await import('../src/copilot-prices.mjs');
  const { models } = P.parsePriceList(PRICE_PAGE);
  assert.deepEqual(Object.keys(models), ['gpt-5-3-codex', 'gpt-6-luna', 'mai-code-2']);
  assert.deepEqual(models['gpt-6-luna'].tiers, [
    { max: 272000, input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
    { over: 272000, input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 0.75 },
  ]);
  assert.deepEqual([models['gpt-5-3-codex'].tiers[0].cacheWrite, models['mai-code-2'].name, models['mai-code-2'].provider], [null, 'MAI Code 2', 'Microsoft']);
  // ids as the harnesses say them
  const list = { models };
  for (const id of ['gpt-6-luna', 'GPT-6 Luna', 'copilot/gpt-6-luna', 'gpt-6-luna-2026-05-01', 'gpt-6-luna-preview']) assert.equal(P.priceOf(list, id)?.name, 'GPT-6 Luna', id);
  assert.equal(P.priceOf(list, 'gpt-5.3-codex')?.name, 'GPT-5.3-Codex');
  assert.equal(P.priceOf(list, 'gpt-6'), null, 'not a prefix');
  // a call: its tier by all its input (cached too); a cache write at the input price where none
  const L = models['gpt-6-luna'];
  assert.equal(+P.creditsAt(L, { input: 1000, cacheRead: 10000, output: 100 }).toFixed(6), ((1000 * 0.1 + 10000 * 0.01 + 100 * 0.5) / 1e6) * 100);
  assert.equal(+P.creditsAt(L, { input: 100000, cacheRead: 200000, output: 0 }).toFixed(6), ((100000 * 0.2 + 200000 * 0.02) / 1e6) * 100, 'over 272K: long context');
  assert.equal(+P.creditsAt(models['gpt-5-3-codex'], { cacheWrite: 1e6 }).toFixed(6), 175, 'no cache-write price: as input');
  // read once a day; a failed read keeps the copy, tried again after an hour
  const env = { XDG_STATE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'atf-prices-')), ATF_COPILOT_PRICES_URL: 'https://mirror.example/prices.md' };
  let reads = 0;
  const ok = async () => (reads++, { ok: true, text: async () => PRICE_PAGE });
  const fail = async () => (reads++, { ok: false, status: 503 });
  const t0 = Date.parse('2026-12-18T06:00:00Z');
  assert.equal(await P.refreshPrices({ env, fetchFn: ok, now: t0 }), 'read');
  assert.equal(P.loadPrices(env).fetched, '2026-12-18T06:00:00.000Z');
  assert.equal(await P.refreshPrices({ env, fetchFn: ok, now: t0 + 23 * 3600e3 }), 'fresh');
  assert.equal(await P.refreshPrices({ env, fetchFn: fail, now: t0 + 25 * 3600e3 }), 'failed');
  assert.equal(await P.refreshPrices({ env, fetchFn: ok, now: t0 + 25.5 * 3600e3 }), 'failed', 'not again within the hour');
  assert.equal(reads, 2);
  assert.deepEqual([P.loadPrices(env).fetched, Object.keys(P.loadPrices(env).models).length], ['2026-12-18T06:00:00.000Z', 3], 'the day before’s copy kept');
  assert.equal(await P.refreshPrices({ env, fetchFn: async () => ({ ok: true, text: async () => '# moved' }), now: t0 + 27 * 3600e3 }), 'failed', 'a page without its tables: the copy kept');
  assert.equal(Object.keys(P.loadPrices(env).models).length, 3);
  assert.equal(await P.refreshPrices({ env, fetchFn: ok, now: t0 + 29 * 3600e3 }), 'read');
  assert.equal(await P.refreshPrices({ env: { ...env, ATF_COPILOT_PRICES_URL: '' }, fetchFn: ok }), 'off');
  // why a read failed, kept with the copy; in words to act on (Node says only "fetch failed")
  const failed = (code, message) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });
  await P.refreshPrices({ env, fetchFn: async () => { throw failed('ENOTFOUND', 'getaddrinfo ENOTFOUND docs.github.com'); }, now: t0 + 60 * 3600e3 });
  assert.match(P.loadPrices(env).error, /^ENOTFOUND: getaddrinfo ENOTFOUND docs\.github\.com — no way to the host/);
  assert.equal(Object.keys(P.loadPrices(env).models).length, 3, 'the copy kept');
  assert.match(P.fetchError(failed('ECONNREFUSED', 'connect ECONNREFUSED'), { HTTPS_PROXY: 'http://proxy:3128' }), /HTTPS_PROXY is set, and (this process was started without the proxy|Node v\d+ cannot)/);
  assert.match(P.fetchError(failed('ECONNREFUSED', 'connect ECONNREFUSED'), { HTTPS_PROXY: 'http://proxy:3128', NODE_USE_ENV_PROXY: '1' }), /through the proxy \(HTTPS_PROXY\), which did not let it through/, 'on: not told to turn it on');
  assert.match(P.fetchError(failed('UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'unable to get local issuer certificate'), {}), /a certificate Node does not trust .*NODE_EXTRA_CA_CERTS/);
  assert.equal(P.fetchError(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'no answer in time');
  // a call costs its credits as Copilot counted them; else at the list; a model not on it: no price
  const U = await import('../src/usage.mjs');
  const prices = P.loadPrices(env);
  const counted = U.costOf({ provider: 'github-copilot', model: 'gpt-6-luna', credits: 2, input: 1e6 }, { prices });
  assert.deepEqual([counted.amount, counted.estimated, counted.at.total], [2, false, 20], 'Copilot’s count; the list’s beside it');
  assert.equal(U.costOf({ provider: 'github-copilot', model: 'gpt-6-luna', credits: null, input: 1e5 }, { prices }).amount, 1);
  assert.equal(U.costOf({ provider: 'github-copilot', model: 'claude-nope', credits: null, input: 1e6 }, { prices }), null);
  const pm = U.perModel([{ provider: 'github-copilot', model: 'claude-nope', input: 5, credits: null }], { prices });
  assert.equal(pm['claude-nope'].unpriced, 1);
});

test('usage: the harnesses record each call; the plan log gets what an agent used on its step and status changes, a coordinator’s whenever it writes; tokens always, a cost in each provider’s unit', { skip: !nodeStripsTypes && 'needs node >= 23.6 to load the .ts extension' }, async () => {
  const U = await import('../src/usage.mjs');
  const { run, dir } = sandbox();
  const root = path.join(dir, '.atf');
  run(['add', 'Build']);
  run(['add', 'Docs']);
  run(['dispatch', 'T1', '--name', 'w1']);
  run(['start', 'T1', '--as', 'w1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  run(['steps', 'T1', 'Plan', 'Code', '--as', 'w1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
  const plan = fs.readdirSync(path.join(root, 'plans'))[0];
  const state = () => JSON.parse(fs.readFileSync(path.join(root, 'plans', plan, 'state.json'), 'utf8'));
  const xdg = path.join(dir, 'xdg-state');
  const saved = { ...process.env };
  const as = (actor, role) => Object.assign(process.env, { ATF_DIR: root, ATF_PLAN: plan, ATF_ACTOR: actor, ATF_ROLE: role, XDG_STATE_HOME: xdg, XDG_CONFIG_HOME: path.join(dir, 'xdg-config') });
  delete globalThis.__atfLiveLoaded;
  try {
    as('w1', 'subagent');
    // Copilot CLI: its usage record (as in its session log): input counts the cached part too
    const { copilotUsage, attachUsage } = await import('../adapters/copilot/live.mjs');
    const rec = { accounting: { usageId: 'u1' }, model: 'gpt-6-luna', provider: { id: 'copilot' }, copilotUsage: { tokenDetails: [{ batchSize: 1e6, costPerBatch: 1e10, tokenCount: 3, tokenType: 'input' }, { batchSize: 1e6, costPerBatch: 1e9, tokenCount: 0, tokenType: 'cache_read' }, { batchSize: 1e6, costPerBatch: 1.25e10, tokenCount: 15500, tokenType: 'cache_write' }, { batchSize: 1e6, costPerBatch: 5e10, tokenCount: 185, tokenType: 'output' }], totalNanoAiu: 203030000 }, cost: 1, inputTokens: 15503, outputTokens: 185, cacheReadTokens: 0, cacheWriteTokens: 15500, reasoningTokens: 165 };
    const c = copilotUsage(rec);
    assert.deepEqual([c.tokens.input, c.tokens.cacheWrite, c.tokens.output, c.nanoAiu, c.premium], [3, 15500, 185, 203030000, 1]);
    const on = {};
    attachUsage({ on: (t, f) => (on[t] = f) }, () => ({ root, plan, actor: 'w1' }));
    on['assistant.usage']({ data: rec });
    on['session.usage_record']({ data: { usage: rec } }); // the same call again, from its log: once
    assert.equal(U.pendingCalls(root, plan, 'w1').calls.length, 1, 'in its own file, not in the log yet');
    assert.equal(state().usage.length, 0);

    // its step starts: what it used before goes in the log with it (its steps declared: step 1's)
    run(['step', 'T1', '1', 'start', '--as', 'w1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
    let st = state();
    assert.equal(st.usage.length, 1);
    assert.deepEqual([st.usage[0].actor, st.usage[0].task, st.usage[0].step, st.usage[0].models['gpt-6-luna'].credits], ['w1', 'T1', 1, 0.20303], 'its steps declared: the first one not done');
    assert.equal(U.pendingCalls(root, plan, 'w1').calls.length, 0, 'marked as written');

    // GitHub's list prices as read on this machine (src/copilot-prices.mjs)
    const P = await import('../src/copilot-prices.mjs');
    fs.mkdirSync(path.join(xdg, 'atf'), { recursive: true });
    fs.writeFileSync(path.join(xdg, 'atf', 'copilot-prices.json'), JSON.stringify({ url: P.PRICES_URL, fetched: '2026-12-18T06:00:00.000Z', ...P.parsePriceList(PRICE_PAGE) }));
    // pi: through Copilot (credits in its stream; one without: estimated at the list prices),
    // through a flat subscription (ChatGPT: pi's own price is no cost), through an API key
    const h = {};
    (await import('../adapters/pi/atf-live.ts')).default({ on: (e, f) => (h[e] = f) });
    // its model time from the request going out: a proxy holding the response back makes its start and end one moment
    assert.equal(h.before_provider_request({ type: 'before_provider_request', payload: { model: 'x' } }), undefined, 'the request as it is');
    await new Promise((r) => setTimeout(r, 30));
    h.message_start({ message: { role: 'assistant' } });
    h.provider_stream_event({ provider: 'github-copilot', data: { choices: [], copilot_usage: { total_nano_aiu: 5e8 } } });
    await h.message_end({ message: { role: 'assistant', provider: 'github-copilot', model: 'gpt-6-luna', usage: { input: 100, output: 10, cacheRead: 1000, cacheWrite: 0, cost: { total: 0.5 } } } });
    h.message_start({ message: { role: 'assistant' } });
    await h.message_end({ message: { role: 'assistant', provider: 'github-copilot', model: 'gpt-6-luna', usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } } });
    await h.message_end({ message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.1-sol', usage: { input: 140, output: 26, cacheRead: 1577, cacheWrite: 0, cost: { total: 0.0007 } } } });
    await h.message_end({ message: { role: 'assistant', provider: 'anthropic', model: 'claude-opus-5', usage: { input: 2000, output: 300, cacheRead: 0, cacheWrite: 0, cost: { total: 0.042 } } } });
    await h.message_end({ message: { role: 'assistant', provider: 'github-copilot', model: 'gpt-5.5', usage: { input: 0, output: 0 }, stopReason: 'error' } }); // failed: nothing used
    await h.message_end({ message: { role: 'user', content: 'hi' } });
    run(['step', 'T1', '1', 'done', '--as', 'w1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
    st = state();
    const s1 = st.usage.at(-1);
    assert.equal(s1.step, 1, 'step 1 was going on');
    assert.deepEqual(Object.keys(s1.models).sort(), ['claude-opus-5', 'gpt-6-luna', 'gpt-6.1-sol']);
    assert.equal(s1.models['gpt-6-luna'].credits, 0.5);
    assert.equal(+s1.models['gpt-6-luna'].creditsEst.toFixed(6), ((1000 * 0.1 + 100 * 0.5) / 1e6) * 100, 'estimated when written, at the list prices ($ per 1M tokens; 100 credits a dollar)');
    assert.equal(s1.models['gpt-6-luna'].listed, '2026-12-18', 'of that day');
    assert.ok(U.pendingCalls(root, plan, 'w1').calls.length === 0 && s1.models['gpt-6-luna'].ms >= 30, `from the request (${s1.models['gpt-6-luna'].ms} ms), not 0`);
    // how it was worked out, kept with it: per kind tokens × price; Copilot's count beside the list's
    const [est, exact] = [...s1.models['gpt-6-luna'].priced].sort((a, b) => a.exact - b.exact);
    assert.deepEqual([est.calls, est.tokens.input, est.prices.input, est.prices.output, +est.credits.output.toFixed(6), est.tier], [1, 1000, 0.1, 0.5, ((100 * 0.5) / 1e6) * 100, { max: 272000 }]);
    assert.deepEqual([exact.exact, exact.reported, exact.tokens.cacheRead], [true, 0.5, 1000], 'Copilot counted it: its count, and the list’s per kind beside it');
    assert.equal(s1.models['gpt-6.1-sol'].usd, undefined, 'a flat subscription: tokens only');
    assert.equal(s1.models['gpt-6.1-sol'].input, 140);
    assert.equal(s1.models['claude-opus-5'].usd, 0.042, 'paid per use: dollars');

    // opencode 2: its step events, translated to opencode 1's, then the plugin records them
    run(['step', 'T1', '2', 'start', '--as', 'w1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
    const { stepUsage } = await import('../adapters/opencode/atf.mjs');
    assert.equal(stepUsage({ tokens: {}, cost: { usd: 0.004, source: 'provider' } }, 'github-copilot').nanoAiu, 4e8, 'usd = nano-AIU / 1e11');
    assert.equal(stepUsage({ tokens: {}, cost: 0 }, 'github-copilot').nanoAiu, undefined, 'opencode 1 without a cost: estimated later');
    assert.equal(stepUsage({ tokens: {}, cost: 0.02 }, 'openai').usd, 0.02);
    const { translator } = await import('../adapters/opencode/index.mjs');
    const { AtfLivePlugin } = await import('../adapters/opencode/atf.mjs');
    const hooks = await AtfLivePlugin({ directory: dir });
    const take = translator((type, properties) => hooks.event({ event: { type, properties } }), { subagent: false });
    take({ type: 'session.step.started', data: { sessionID: 's1', assistantMessageID: 'm1', model: { id: 'claude-sonnet-5', providerID: 'github-copilot' } } });
    take({ type: 'session.step.ended', data: { sessionID: 's1', assistantMessageID: 'm1', tokens: { input: 458, output: 36, reasoning: 0, cache: { write: 0, read: 31232 } }, cost: { usd: 0.004, source: 'provider' } } });
    take({ type: 'session.usage.recorded', data: { sessionID: 's1', source: 'title', tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: { usd: 0.0001, source: 'provider' } } });
    await new Promise((r) => setTimeout(r, 50));
    run(['review', 'T1', '-m', 'built', '--as', 'w1'], { ATF_ACTOR: 'w1', ATF_ROLE: 'subagent' });
    st = state();
    assert.deepEqual([st.usage.at(-1).step, st.usage.at(-1).models['claude-sonnet-5'].calls, +st.usage.at(-1).models['claude-sonnet-5'].credits.toFixed(4)], [2, 2, 0.41], 'its status change: step 2’s');

    // the coordinator: its calls go in the log whenever it writes, about that write's task
    as('lead', 'coordinator');
    U.recordUsage({ harness: 'pi', provider: 'github-copilot', model: 'claude-sonnet-5', tokens: { input: 1800, output: 400, cacheRead: 60000 }, nanoAiu: 3e8 });
    U.recordUsage({ harness: 'pi', provider: 'github-copilot', model: 'claude-sonnet-5', tokens: { input: 100, output: 10 }, nanoAiu: 1e7 }, { ...process.env, ATF_ACTOR: 'w1' }); // w1 again meanwhile
    run(['done', 'T1', '-m', 'good']);
    st = state();
    const lead = st.usage.find((e) => e.actor === 'lead');
    assert.deepEqual([lead.role, lead.task, lead.step], ['coordinator', 'T1', null], 'about the task it reviewed');
    assert.equal(st.usage.at(-1).actor, 'w1', 'its task moved by the coordinator: the worker’s calls go too');
    U.recordUsage({ harness: 'pi', provider: 'github-copilot', model: 'claude-sonnet-5', tokens: { input: 500, output: 50 }, nanoAiu: 5e7 });
    run(['plan', 'note', 'next: the docs']);
    st = state();
    assert.equal(st.usage.at(-1).actor, 'lead');
    assert.equal(st.usage.at(-1).task, null, 'a plan note: about no task');

    // the fallback: its session ends
    as('w2', 'subagent');
    U.recordUsage({ harness: 'pi', provider: 'openai', model: 'gpt-6', tokens: { input: 10, output: 1 }, usd: 0.001 });
    const { usageEnd } = await import('../src/usage-flush.mjs');
    assert.equal(usageEnd(), true);
    assert.equal(state().usage.at(-1).actor, 'w2');
    assert.equal(usageEnd(), false, 'nothing left');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }

  // billing: Copilot credits, a priced call usd, a known subscription none; the config says otherwise
  assert.equal(U.billingOf('github-copilot'), 'credits');
  assert.equal(U.billingOf('anthropic', { usd: 0.01 }), 'usd');
  assert.equal(U.billingOf('anthropic'), null);
  assert.equal(U.billingOf('openai-codex', { usd: 0.01 }), null);
  assert.equal(U.billingOf('anthropic', { usd: 0.01, providers: { anthropic: 'subscription' } }), null);

  // added up: per task (its agents' work; the coordination about it apart), step, model, agent
  const st = JSON.parse(fs.readFileSync(path.join(root, 'plans', plan, 'state.json'), 'utf8'));
  const sum = U.summarizeUsage(U.usageEntries(root, st), st);
  const t1 = sum.tasks.T1;
  assert.deepEqual(Object.keys(t1.steps).sort(), ['1', '2'], 'step 1 (from its steps declared), step 2');
  assert.equal(t1.steps['1'].calls, 5);
  // the step going on when a call ended: one started (not finished), else the first not done yet
  // (the skill's way: each checked off, none started); none before its steps were declared, or after the last
  const h = (...xs) => ({ steps: [{ n: 1 }, { n: 2 }, { n: 3 }], history: xs.map(([ts, type, step, status]) => ({ ts: `2026-12-20T10:0${ts}:00Z`, type, step, status })) });
  const at = (m) => `2026-12-20T10:0${m}:30Z`;
  const ticked = h([1, 'steps'], [3, 'step', 1, 'done'], [5, 'step', 2, 'done'], [7, 'step', 3, 'done']);
  assert.deepEqual([0, 2, 4, 6, 8].map((m) => U.stepAt(ticked, at(m))), [null, 1, 2, 3, null]);
  const started = h([1, 'steps'], [2, 'step', 2, 'in_progress'], [4, 'step', 2, 'done'], [6, 'step', 1, 'todo']);
  assert.deepEqual([1, 3, 5, 7].map((m) => U.stepAt(started, at(m))), [1, 2, 1, 1], 'started: that one; done: back to the first not done');
  assert.equal(U.stepAt({ steps: [], history: [] }, at(1)), null, 'no steps');
  // an entry written without its step (before this rule): worked out from the history when added up
  const was = (m) => ({ actor: 'w', role: 'agent', task: 'T9', step: null, from: at(m), to: at(m), models: { m: { calls: 1, input: 5, output: 1 } } });
  const old = U.summarizeUsage([was(4), was(6)], { order: ['T9'], tasks: { T9: { ...ticked, id: 'T9', children: [] } } });
  assert.deepEqual(Object.keys(old.tasks.T9.steps), ['2', '3']);
  // steps checked off together (no call between the ticks): one row, their work cannot be told apart
  const batch = { id: 'T7', children: [], steps: [{ n: 1 }, { n: 2 }, { n: 3 }], history: [[1, 'steps'], [5, 'step', 1, 'done'], [5, 'step', 2, 'done'], [5, 'step', 3, 'done']].map(([m, type, step, status]) => ({ ts: `2026-12-20T10:0${m}:00Z`, type, step, status })) };
  const use = (m, step) => ({ actor: 'w', role: 'agent', task: 'T7', step, from: at(m), to: at(m), models: { m: { calls: 2, input: 5, output: 1 } } });
  assert.deepEqual(U.stepGroups(batch, [use(4, 1)]), { 1: '1..3', 2: '1..3', 3: '1..3' });
  const sb = U.summarizeUsage([use(4, 1), use(6, null)], { order: ['T7'], tasks: { T7: batch } });
  assert.deepEqual(Object.keys(sb.tasks.T7.steps).sort(), ['-', '1..3']);
  // a call between two ticks: apart
  const apart = { ...batch, history: batch.history.map((h, i) => (i === 3 ? { ...h, ts: '2026-12-20T10:08:00Z' } : h)) };
  assert.deepEqual(U.stepGroups(apart, [use(4, 1), use(7, 3)]), { 1: '1..2', 2: '1..2' }, 'step 3 had its own work');
  assert.deepEqual(U.stepGroups(ticked, [use(2, 1), use(4, 2), use(6, 3)]), {}, 'each with its own work: none');
  // the Usage view's row for them sorts with the steps
  const { usageRows: rowsOf } = await import('../adapters/web/workspaces/plans/plan.mjs');
  assert.deepEqual(rowsOf(sb, { order: ['T7'], tasks: { T7: batch } }, { open: new Set(['T7']) }).rows.filter((r) => r.kind === 'step').map((r) => r.n), ['-', '1..3']);
  assert.equal(t1.agents.w1.calls, 1 + 4 + 2 + 1);
  assert.equal(sum.coordination.T1.calls, 1, 'the coordinator’s about T1: apart');
  assert.equal(sum.plan.calls, 1, 'about no task: the coordinator’s plan note');
  assert.equal(sum.loose.calls, 1, 'w2: an agent on no task, not coordination');
  assert.equal(+sum.total.usd.toFixed(4), 0.043);
  assert.equal(sum.models['gpt-6.1-sol'].usd, 0);
  assert.equal(sum.agents.lead.role, 'coordinator');
  assert.ok(sum.total.credits > 0 && sum.total.creditsEst > 0);
  // atf usage: the plan per task; a task per step, with its timeline (step events and usage entries in time order, which step each went to)
  const all = run(['usage']);
  assert.equal(all.usage.total.calls, sum.total.calls, 'the same sums as the Usage view');
  const one = run(['usage', 'T1']);
  const kinds = one.timeline.map((e) => (e.kind === 'usage' ? `usage:${e.coord ? 'coord' : e.step}` : e.kind === 'step' ? `step${e.step}:${e.status}` : e.kind));
  assert.deepEqual(kinds.filter((k) => !k.startsWith('usage:coord')).slice(0, 6), ['steps', 'usage:1', 'step1:in_progress', 'usage:1', 'step1:done', 'step2:in_progress'], 'in time order: usage written with a step event comes first');
  assert.ok(one.timeline.some((e) => e.kind === 'usage' && e.coord), 'the coordination about it too');
  const txt = execFileSync('node', [ATF, 'usage', 'T1'], { cwd: dir, env: { ...process.env, ATF_DIR: '', ATF_PLAN: '', ATF_ACTOR: 'lead', ATF_ROLE: 'coordinator', XDG_STATE_HOME: path.join(dir, 'xdg-state'), XDG_CONFIG_HOME: path.join(dir, 'xdg-config'), ATF_HERDR_SOCKET: '', NO_COLOR: '1' } }).toString();
  assert.match(txt, /^T1 Build · 2 steps · \d+ model calls/);
  assert.match(txt, /\n {2}step 1 Plan +\S+/);
  assert.match(txt, /timeline\n[\s\S]*steps declared \(2\)[\s\S]*→ step 1[\s\S]*step 1 done/);
  // the cockpit's payload leaves it out (the Plans workspace reads it)
  assert.match(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../adapters/web/server.mjs'), 'utf8'), /PLAN_DROP = new Set\([^)]*'usage'/);
});

test('top bar quota: Copilot’s allowance as GitHub tells its editors (a limit, pooled, used up), asked with a harness’s saved login every 5 minutes, the token never in the answer', async () => {
  const { copilotMeter, quotaSource } = await import('../adapters/web/quota.mjs');
  // the free plan (token-based billing): no premium allowance, its chat allowance counts
  const free = { copilot_plan: 'individual', access_type_sku: 'free_limited_copilot', quota_reset_date: '2027-01-01', token_based_billing: true, quota_snapshots: { chat: { entitlement: 200, remaining: 185, quota_remaining: 185, credits_used: 14, percent_remaining: 92.5, unlimited: false, has_quota: true, quota_id: 'chat' }, completions: { entitlement: 2000, remaining: 1998, credits_used: 2, unlimited: false }, premium_interactions: { entitlement: 0, remaining: 0, credits_used: 0, percent_remaining: 0, unlimited: false, has_quota: false, quota_id: 'premium_interactions' } } };
  let m = copilotMeter(free);
  assert.deepEqual([m.quota, m.used, m.limit, m.unit, m.exhausted, m.reset], ['chat', 14, 200, 'credits', false, '2027-01-01']);
  // a Business seat with a budget of its own; one pooled (no limit of its own); one used up
  const seat = (s) => ({ access_type_sku: 'copilot_business_seat', token_based_billing: true, quota_snapshots: { premium_interactions: { quota_id: 'premium_interactions', ...s }, chat: { unlimited: true } } });
  m = copilotMeter(seat({ entitlement: 1900, credits_used: 1520, quota_remaining: 380, percent_remaining: 20, unlimited: false, has_quota: true }));
  assert.deepEqual([m.used, m.limit, m.percentLeft, m.unlimited], [1520, 1900, 20, false]);
  m = copilotMeter(seat({ unlimited: true, credits_used: 412, has_quota: true }));
  assert.deepEqual([m.used, m.limit, m.unlimited], [412, null, true]);
  m = copilotMeter(seat({ entitlement: 1900, remaining: 0, unlimited: false, has_quota: false, overage_permitted: true }));
  assert.deepEqual([m.used, m.exhausted, m.overage], [1900, true, true], 'no credits_used: what is not left');
  assert.equal(copilotMeter({}), null);

  // asked with pi's saved login, cached; the token goes to GitHub only
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-quota-'));
  fs.mkdirSync(path.join(dir, 'pi'));
  fs.writeFileSync(path.join(dir, 'pi', 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'ghu_fake123', access: 'tid=1;exp=2' }, openai: { refresh: 'other' } }));
  const env = { PI_CODING_AGENT_DIR: path.join(dir, 'pi'), XDG_DATA_HOME: path.join(dir, 'data') };
  const asked = [];
  const fetchFn = async (url, o) => (asked.push([url, o.headers.Authorization]), { ok: true, json: async () => free });
  let on = true;
  const get = quotaSource({ env, fetchFn, enabled: () => on });
  const a = await get();
  assert.deepEqual(asked, [['https://api.github.com/copilot_internal/user', 'token ghu_fake123']]);
  assert.equal(a.meters[0].used, 14);
  assert.doesNotMatch(JSON.stringify(a), /ghu_|tid=/, 'the page gets the numbers only');
  await get();
  assert.equal(asked.length, 1, 'cached for 5 minutes');
  await get({ force: true });
  assert.equal(asked.length, 2, 'a click asks again');
  on = false;
  assert.deepEqual(await get(), { off: true, meters: [] }, '[web] quota = false: not asked');
  // [web] quota_view: bar unless pie; a change applies without asking GitHub again
  let view;
  let n = 0;
  const shown = quotaSource({ env, fetchFn: async () => (n++, { ok: true, json: async () => free }), view: () => view });
  assert.equal((await shown()).view, 'bar');
  view = 'pie';
  assert.equal((await shown()).view, 'pie');
  view = 'round';
  assert.equal((await shown()).view, 'bar', 'an unknown one: the bar');
  assert.equal(n, 1);
  // no login on this machine: nothing asked; GitHub refusing: said
  assert.match((await quotaSource({ env: { PI_CODING_AGENT_DIR: path.join(dir, 'none'), XDG_DATA_HOME: path.join(dir, 'none') }, fetchFn })()).none, /no Copilot login/);
  assert.equal(asked.length, 2);
  assert.match((await quotaSource({ env, fetchFn: async () => ({ ok: false, status: 401 }) })()).error, /401/);
  // atf-web behind a proxy: its server started with Node's proxy on (NODE_USE_ENV_PROXY, Node 24+), this machine's own names never through it
  const { proxyEnv } = await import('../adapters/web/server.mjs');
  const pe = proxyEnv({ HTTPS_PROXY: 'http://lea:pw@proxy.corp.test:3128', no_proxy: 'corp.test,localhost' }, '26.1.0');
  assert.deepEqual([pe.NODE_USE_ENV_PROXY, pe.ATF_WEB_ENV_PROXY, pe.no_proxy, pe.NO_PROXY], ['1', '1', 'corp.test,localhost,127.0.0.1,::1', undefined]);
  assert.equal(proxyEnv(pe, '26.1.0'), pe, 'once is enough: no change, no start again');
  const none = { PATH: '/bin' };
  assert.equal(proxyEnv(none, '26.1.0'), none, 'no proxy: as it is');
  const old = { HTTPS_PROXY: 'http://proxy:3128' };
  assert.equal(proxyEnv(old, '22.12.0'), old, 'a Node without it: as it is');
  const off = { HTTPS_PROXY: 'http://proxy:3128', NODE_USE_ENV_PROXY: '0' };
  assert.equal(proxyEnv(off, '26.1.0'), off, 'turned off by you: left off');
  assert.equal(proxyEnv({ HTTPS_PROXY: 'x', NODE_USE_ENV_PROXY: '1' }, '26.1.0').ATF_WEB_ENV_PROXY, undefined, 'on by you: yours (only NO_PROXY added to)');
});

test('usage rows: model time recorded and added up; a task its steps (each with its models and agents), a part its tasks; sorted within each part by cost (one unit), tokens or model time', async () => {
  const { usageRecord, perModel, summarizeUsage } = await import('../src/usage.mjs');
  const { usageRows, usageUnit, usageValue, USAGE_SORTS } = await import('../adapters/web/workspaces/plans/plan.mjs');
  const { copilotUsage } = await import('../adapters/copilot/live.mjs');
  assert.equal(usageRecord({ model: 'm', tokens: { input: 1 }, ms: 1234.4 }).ms, 1234);
  assert.equal('ms' in usageRecord({ model: 'm', tokens: { input: 1 }, ms: null }), false, 'no time: none, not 0');
  assert.equal(copilotUsage({ model: 'm', inputTokens: 5, outputTokens: 1, duration: 900 }).ms, 900);
  const pm = perModel([usageRecord({ model: 'a', tokens: { input: 10 }, ms: 1000 }), usageRecord({ model: 'a', tokens: { input: 5 } })]);
  assert.deepEqual([pm.a.calls, pm.a.ms, pm.a.timed], [2, 1000, 1]);
  // calls after a pause (5+ min since the actor's previous call ended): their cache writes apart
  const call = (min, cw, ms = 0) => usageRecord({ model: 'a', ts: new Date(Date.UTC(2026, 11, 20, 10, 0) + min * 60e3).toISOString(), tokens: { input: 10, cacheWrite: cw }, ms });
  const pz = perModel([call(1, 100), call(2, 10), call(9, 5000, 30e3), call(10, 20)], { prev: new Date(Date.UTC(2026, 11, 20, 9, 50)).toISOString() });
  assert.deepEqual([pz.a.paused.calls, pz.a.paused.cacheWrite, Math.round(pz.a.paused.longest / 60e3)], [2, 5100, 11], 'the first (11 min after its previous entry) and the one at 10:09 (6.5 min: its start, not its end)');
  assert.equal(perModel([call(1, 100), call(3, 10)]).a.paused, undefined, 'no previous: not a pause; 2 min: not one');
  const PU = (await import('../src/usage.mjs')).summarizeUsage([{ actor: 'c', role: 'coordinator', models: pz }, { actor: 'c', role: 'coordinator', models: pz }]);
  assert.deepEqual([PU.plan.paused.calls, PU.plan.models.a.paused.cacheWrite, PU.models.a.paused.calls], [4, 10200, 4], 'added up: the plan’s, its models’, per model');

  // P1 (part) with T1 (steps 1, 2) and T2; T3 on its own
  const task = (id, o = {}) => ({ id, title: id, parent: null, children: [], status: 'done', ...o });
  const p = {
    order: ['P1', 'T1', 'T2', 'T3'],
    tasks: { P1: task('P1', { children: ['T1', 'T2'] }), T1: task('T1', { parent: 'P1', steps: [{ title: 'a' }, { title: 'b' }] }), T2: task('T2', { parent: 'P1' }), T3: task('T3') },
  };
  const m = (model, input, o = {}) => ({ [model]: { provider: 'github-copilot', harness: 'pi', calls: 1, input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, ...o } });
  const entries = [
    { actor: 'w1', role: 'agent', task: 'T1', models: m('luna', 100, { credits: 1, ms: 60e3, timed: 1 }) },
    { actor: 'w1', role: 'agent', task: 'T1', step: 1, models: m('luna', 200, { credits: 2, ms: 120e3, timed: 1 }) },
    { actor: 'w2', role: 'agent', task: 'T1', step: 2, models: { ...m('luna', 300, { creditsEst: 3, ms: 30e3, timed: 1 }), ...m('sonnet', 50, { credits: 5, ms: 10e3, timed: 1 }) } },
    { actor: 'w3', role: 'agent', task: 'T2', models: m('luna', 1000, { credits: 0.5, ms: 600e3, timed: 1 }) },
    { actor: 'w4', role: 'agent', task: 'T3', models: m('gpt', 400, { usd: 0.4, ms: 5e3, timed: 1 }) },
    { actor: 'lead', role: 'coordinator', task: 'T2', models: m('sonnet', 70, { credits: 0.7 }) },
  ];
  const U = summarizeUsage(entries, p);
  const t1 = U.tasks.T1;
  const sum = (o, k) => Object.values(o).reduce((a, x) => a + (x[k] || 0), 0);
  for (const k of ['calls', 'tokens', 'ms', 'credits', 'creditsEst']) {
    assert.equal(sum(t1.steps, k), t1[k], `T1's steps add up to it: ${k}`);
    assert.equal(U.tasks.P1[k], U.tasks.T1[k] + U.tasks.T2[k], `P1 is its tasks: ${k}`);
  }
  assert.deepEqual(Object.keys(t1.steps).sort(), ['-', '1', '2'], "'-': outside its steps");
  assert.deepEqual([t1.steps['2'].models.sonnet.tokens, t1.steps['2'].agents.w2.calls], [50, 2], 'a step: its models and agents');
  assert.equal(U.tasks.T2.calls, 1, 'coordination not added to the task…');
  assert.equal(U.coordination.P1.calls, 1, '…but into its part’s coordination');
  assert.equal(U.total.ms, 825e3);

  assert.equal(usageUnit(U.total), 'credits');
  assert.equal(usageUnit({ usd: 1 }), 'usd');
  assert.equal(usageUnit({}), 'tokens');
  assert.equal(usageValue(U.tasks.T3, 'cost', 'credits'), 0, 'dollars are not credits: never compared');
  assert.equal(usageValue(t1, 'cost', 'credits'), 11);
  assert.equal(USAGE_SORTS[0], 'order');

  const ids = (r) => r.rows.filter((x) => x.kind === 'task').map((x) => x.id);
  assert.deepEqual(ids(usageRows(U, p)), ['P1', 'T1', 'T2', 'T3'], 'the plan’s order, parts open');
  assert.deepEqual(ids(usageRows(U, p, { sort: 'cost-desc' })), ['P1', 'T1', 'T2', 'T3']);
  assert.deepEqual(ids(usageRows(U, p, { sort: 'cost-asc' })), ['T3', 'P1', 'T2', 'T1'], 'within each part: a task never leaves its part');
  assert.deepEqual(ids(usageRows(U, p, { sort: 'time-desc' })), ['P1', 'T2', 'T1', 'T3']);
  assert.deepEqual(ids(usageRows(U, p, { sort: 'tokens-asc' })), ['T3', 'P1', 'T1', 'T2']);
  assert.deepEqual(ids(usageRows(U, p, { folded: new Set(['P1']) })), ['P1', 'T3'], 'a folded part: its tasks hidden');
  const kinds = (r) => r.rows.map((x) => x.kind + (x.n ?? x.name ?? x.id ?? ''));
  assert.deepEqual(kinds(usageRows(U, p, { open: new Set(['T1', 'T1#2']) })).slice(0, 10),
    ['taskP1', 'taskT1', 'step-', 'step1', 'step2', 'modelluna', 'modelsonnet', 'agentw2', 'modelluna', 'modelsonnet'], 'an open task: its steps, an open step: its models and agents; then the task’s');
  assert.deepEqual(kinds(usageRows(U, p, { open: new Set(['T1', 'T1#2', 'T1#2@luna', 'T1@sonnet']) })).slice(5, 13),
    ['modelluna', 'priceluna', 'modelsonnet', 'agentw2', 'modelluna', 'modelsonnet', 'pricesonnet', 'agentw2'], 'an open model: how its cost was worked out, under it (a step’s and the task’s apart)');
  assert.ok(kinds(usageRows(U, p)).includes('coordT2'), 'the coordination about a task under it');
  assert.ok(!kinds(usageRows(U, p)).includes('coordP1'), 'an open part: its tasks’ coordination under them, not again');
  assert.equal(usageRows(U, p, { folded: new Set(['P1']) }).rows.find((x) => x.kind === 'coord').sum.calls, 1, 'a folded part: all of it');
  // the coordination (about a task, the plan) and agents on no task: open to their models and agents
  const U2 = summarizeUsage([...entries, { actor: 'lead', role: 'coordinator', models: m('opus', 90, { credits: 2 }) }, { actor: 'w9', role: 'agent', models: m('luna', 10) }], p);
  assert.deepEqual([U2.coordination.T2.models.sonnet.calls, U2.coordination.T2.agents.lead.calls, U2.plan.models.opus.tokens, U2.loose.agents.w9.calls], [1, 1, 90, 1]);
  const co = usageRows(U2, p).rows.find((x) => x.kind === 'coord' && x.id === 'T2');
  assert.deepEqual([co.key, co.can, co.open], ['T2~c', true, false]);
  const k2 = kinds(usageRows(U2, p, { open: new Set(['T2~c', 'T2~c@sonnet', '~plan', '~loose']) }));
  assert.deepEqual(k2.slice(k2.indexOf('coordT2'), k2.indexOf('coordT2') + 4), ['coordT2', 'modelsonnet', 'pricesonnet', 'agentlead'], 'open: its models (a model: its cost worked out) and coordinators');
  assert.deepEqual(k2.slice(-6), ['plan', 'modelopus', 'agentlead', 'loose', 'modelluna', 'agentw9']);
  assert.equal(usageRows(U2, p, { folded: new Set(['P1']), open: new Set(['P1~c']) }).rows.find((x) => x.kind === 'coord').can, false, 'a part’s added up: not opened');
});

test('usage over time: each entry spread over the bins its span covers (round sizes, local hours), agents’ work and coordination apart; the scatter: tasks by model time and cost in one unit', async () => {
  const { usageSeries, usageScatter } = await import('../adapters/web/workspaces/plans/plan.mjs');
  const { summarizeUsage } = await import('../src/usage.mjs');
  const h = (n) => new Date(Date.UTC(2026, 11, 18, 0, 0) + n * 3600e3).toISOString();
  const pt = (from, to, credits, coord = false) => ({ from, to, coord, credits, creditsEst: 0, usd: 0, tokens: 100, ms: 0 });
  // 0:00-2:00 (2 cr, half in each hour), 2:30 (1 cr, a moment), coordination at 5:00
  const sr = usageSeries([pt(h(0), h(2), 2), pt(h(2.5), h(2.5), 1), pt(h(5), h(5), 0.5, true)], { unit: 'credits', want: 6, tz: 0 });
  assert.equal(sr.size, 3600e3, 'about 6 bins over 5 hours: an hour each');
  assert.equal(sr.bins.length, 6);
  assert.deepEqual(sr.bins.map((b) => [b.work, b.coord]), [[1, 0], [1, 0], [1, 0], [0, 0], [0, 0], [0, 0.5]]);
  assert.equal(sr.total, 3.5);
  assert.equal(usageSeries([pt(h(0), h(0), 1), pt(h(30), h(30), 1)], { unit: 'credits', want: 24, tz: 0 }).size, 2 * 3600e3, 'a longer plan: bigger bins');
  assert.equal(usageSeries([], {}), null);
  assert.equal(usageSeries([pt(h(0), h(1), 0)], { unit: 'credits', tz: 0 }).total, 0);

  // a summary carries its entries' spans
  const U = summarizeUsage([
    { actor: 'a', role: 'agent', task: 'T1', from: h(0), to: h(1), models: { m: { calls: 2, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, credits: 2, ms: 60e3, timed: 2 } } },
    { actor: 'b', role: 'agent', task: 'T2', from: h(1), to: h(2), models: { m: { calls: 1, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, credits: 1, ms: 120e3, timed: 1 } } },
    { actor: 'c', role: 'agent', task: 'T3', from: h(1), to: h(2), models: { g: { calls: 1, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, usd: 0.1, ms: 30e3, timed: 1 } } },
    { actor: 'lead', role: 'coordinator', from: h(2), to: h(2), models: { m: { calls: 1, input: 5, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, credits: 0.5 } } },
  ]);
  assert.deepEqual(U.points.map((x) => [x.coord, x.credits, x.tokens]), [[false, 2, 10], [false, 1, 10], [false, 0, 10], [true, 0.5, 5]]);
  const p = { order: ['T1', 'T2', 'T3'], tasks: { T1: { children: [] }, T2: { children: [] }, T3: { children: [] } } };
  const sc = usageScatter(U, p, { unit: 'credits' });
  assert.deepEqual(sc.dots.map((d) => [d.id, d.ms, d.value]), [['T1', 60e3, 2], ['T2', 120e3, 1]]);
  assert.equal(sc.other, 1, 'T3 in dollars: not a dot at 0 credits');
  assert.equal(sc.rate, 3 / 180e3, 'the plan’s rate over its dots');
  assert.equal(usageScatter(U, p, { unit: 'tokens' }).dots.length, 3);
});
