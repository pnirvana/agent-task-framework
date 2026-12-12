// Prompts that start ATF agents, shared by all launchers (herdr, atf dispatch, atf-copilot).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { skillInstalled } from './store.mjs';

export const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skill/atf');
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md');

function lastNoteFromOthers(t) {
  return [...t.notes].reverse().find((n) => n.actor && n.actor !== t.owner && n.kind !== 'checkpoint');
}

function wasReopened(t) {
  return t.status === 'todo' && t.history.some((h) => h.type === 'status' && h.to === 'todo' && ['review', 'done', 'failed', 'blocked'].includes(h.from));
}

/** Why the agent is (re)started, in words, for the prompt. */
function situation(s, t) {
  if (t.changes_requested) {
    const fb = t.feedback[t.feedback.length - 1];
    const att = t.attempts ?? [];
    const prev = att[att.length - 2]?.ended;
    const n = att.length || fb.round + 1;
    // how the previous attempt ended decides the wording: reviewed, or failed / stopped
    if (prev && (prev.status === 'failed' || prev.stopped)) {
      const how = prev.status === 'failed' ? `failed${prev.message ? `: "${prev.message}"` : ''}` : `was stopped while ${prev.status}`;
      return `this is attempt ${n}: the previous attempt ${how}. Instructions for this attempt from ${fb.actor ?? 'the coordinator'}: "${fb.message}". Read its checkpoint and notes in \`atf show ${t.id}\`: clean up what it left behind if the instructions say so, do not repeat what went wrong.`;
    }
    return `it came back from review (attempt ${n}) with these instructions from ${fb.actor ?? 'the coordinator'}: "${fb.message}". Address every point, say in an atf note how, then send it to review again.`;
  }
  if (t.can_resume) return `it was blocked on ${t.blocked_on.join(', ')}, which ${t.blocked_on.length > 1 ? 'are' : 'is'} done now.`;
  if (t.answered) {
    const n = lastNoteFromOthers(t);
    return `its question was answered${n ? ` by ${n.actor}: "${n.message}"` : ''}.`;
  }
  if (wasReopened(t)) {
    const h = [...t.history].reverse().find((x) => x.type === 'status' && x.to === 'todo');
    return `it was reopened by ${h?.actor ?? 'the coordinator'}${h?.message ? `: "${h.message}"` : ''}.`;
  }
  return null;
}

/**
 * The prompt that starts a subagent on a task. `inSession`: the agent is a subagent of the
 * coordinator's own harness (atf dispatch), so it shares the coordinator's environment and
 * must name itself on every atf command (`--as <name>`).
 */
export function buildPrompt({ s, t, name, mode, pkg, kindCfg = {}, early = false, inSession = false, dir = null }) {
  // its task's directory (src/workspace.mjs): a worktree of each repository, on the task's branch
  const where = dir ? ` Work in ${dir} (your task's directory: a worktree of each repository it changes, on its branch); do not change files in other checkouts.` : '';
  const p = promptBody({ s, t, name, mode, pkg, kindCfg, early }) + where;
  if (!inSession) return p;
  return (
    `${p.replace(/`atf ([^`]*)`/g, (_, c) => `\`atf ${c} --as ${name}\``)} ` +
    `Your shell has the coordinator's ATF identity: add \`--as ${name}\` to every atf command you run, or your work is recorded as the coordinator's. ` +
    `When you end, reply with one or two sentences: what you did and the task's status.`
  );
}

function promptBody({ s, t, name, mode, pkg, kindCfg, early }) {
  const skill = kindCfg.nativeSkill || skillInstalled() ? 'Follow the atf skill (load it if it is not loaded yet).' : `First read ${SKILL_FILE} and follow its subagent section.`;
  // v2: a subagent does its assignment and ends; it never waits
  const end = 'When your assignment is finished (or blocked and nothing else is ready for you), end your turn: do not wait; the coordinator starts a new agent when there is more.';
  const why = situation(s, t);
  if (mode === 'resume')
    return (
      `[ATF] You are resumed in your earlier session for ${t.id} (${t.title})${why ? `: ${why}` : '.'} ` +
      `Run \`atf show ${t.id}\` to see what changed, then \`atf start ${t.id}\` and continue where you left off. ${end} ${skill}`
    );
  if (early && t.waiting_on?.length)
    return (
      `You are subagent "${name}". Your ATF task is ${t.id}: ${t.title}. It is started EARLY: it depends on ${t.waiting_on.join(', ')}, which ${t.waiting_on.length > 1 ? 'are' : 'is'} not done yet. ` +
      `Run \`atf show ${t.id}\`, then \`atf start ${t.id} --early\` and do everything that does not need ${t.waiting_on.join(', ')}. ` +
      `When you reach what does, write a checkpoint (\`atf note ${t.id} --kind checkpoint "done: … left: …"\`) and run \`atf block ${t.id} --on ${t.waiting_on.join(',')} -m "<what you need>"\`. ${end} ${skill}`
    );
  const history = t.started_at
    ? ` This task was worked on before: ${why ? why + ' ' : ''}\`atf show ${t.id}\` has its checkpoint, notes and history. Continue from there instead of starting over.`
    : '';
  if (pkg)
    return (
      `You are subagent "${name}". You own ATF work package ${pkg.id}: ${pkg.title} (the whole subtree); your next task is ${t.id}: ${t.title}.${history} ` +
      `Run \`atf show ${pkg.id}\` and \`atf list --mine\` to see the package. Then loop: \`atf next --package\`, do the task, finish it ` +
      `(done/review/block/fail). You may split a task with \`atf add <title> --parent <id>\`. Questions and decisions go to the coordinator as a block. ${end} ${skill}`
    );
  return (
    `You are subagent "${name}". Your ATF task is ${t.id}: ${t.title}.${history} ` +
    `Run \`atf show ${t.id}\` for details and acceptance criteria, then \`atf start ${t.id}\` and do the work. ${skill} ` +
    (t.review || (t.reviewer && t.reviewer !== 'coordinator')
      ? `Report progress with atf. This task needs review: finish with \`atf review ${t.id} -m "<summary + what to check>"\` (not done), or block/fail. `
      : `Report progress with atf and finish with atf done/review/block/fail. `) +
    `Questions and decisions go to the coordinator: \`atf block ${t.id} -m "<question>"\` after a checkpoint. ${end}`
  );
}

/**
 * The first message of a coordinator restarted after herdr (or the machine) went down:
 * its session is resumed, but every agent it had started is gone.
 */
export function revivedPrompt(s, name, { lastEvent = null, orphaned = [] } = {}) {
  const plan = `--plan ${s.id}`;
  const orph = orphaned.length
    ? ` These tasks were in progress and their agents are gone: ${orphaned.map((t) => `${t.id} (${t.owner})`).join(', ')}. For each, read what it left (\`atf show <id> ${plan}\`: checkpoint, progress, notes) and start a new agent for it (\`atf spawn <id>\`; \`--resume\` when its earlier session is worth continuing), or decide otherwise.`
    : ' No task was in progress.';
  return (
    `[ATF] You were restarted: herdr (or the machine) went down${lastEvent ? `; the plan's last event was at ${lastEvent}` : ''}. You are "${name}", the coordinator of plan "${s.title}" (${plan}), in your earlier session. ` +
    `The agents you had started are gone. Reassess first: \`atf plan show ${plan}\` (the plan checkpoint), \`atf status ${plan}\`, \`atf wait ${plan}\` (what happened since your last wait).${orph} ` +
    `Then continue as usual with \`atf wait ${plan}\` (if it says you will be woken, end your turn). Follow the atf skill (coordinator part).`
  );
}

/**
 * A shared plan (docs/team-plans.md): whose coordinator this is, and that a task is handled
 * by its holder's coordinator alone. Generic: no list of people or coordinators (ATF shows
 * the coordinator what is its person's, and the rest as a summary).
 */
function sharedPart(s, person) {
  if (!s.shared || !person) return '';
  const who = person.split('@')[0];
  return (
    `This plan is shared: several people work on it, each with their own coordinator. Read ${path.join(SKILL_DIR, 'team.md')} (the atf skill's team part) first. You work for ${who} (${person}). Each task is held by one person; only their coordinator starts its agents, reviews, approves or ends it (ATF refuses the rest). ` +
    `\`atf wait\` wakes you for what ${who} holds or says; others' work comes as an "elsewhere" summary, for your judgement. Ask ${who}, not the others. ` +
    `A new top-level task is nobody's until someone takes it. People take tasks themselves (atf-web). Never take one unless ${who} tells you to: then \`atf take <task> --relay "<their words>"\`; likewise \`atf add --for <person>\` only when ${who} said whose it is. Do not ask ${who} which part they want to take on. Parts you add to a task go to its holder; anyone may add parts to a nobody's task (planning it, grooming it), and they stay nobody's. Taking over what someone else holds is ${who}'s own decision, never yours. ` +
    `Something of yours that affects another person's task: tell ${who}, or add a note or a plan question linked to it. If the plan is already being planned or worked on by others, do not plan it again: work on what ${who} holds, and wait. `
  );
}

/**
 * A coordinator with a focus (docs/team-plans.md, A coordinator's focus): a task, at any
 * level, as its implementation plan, the way a coordinator works on a plan; it knows the
 * whole plan and changes it when its person asks.
 */
function focusPart(s, t, person) {
  const plan = `--plan ${s.id}`;
  const who = person ? person.split('@')[0] : 'the human';
  // parts of it someone else holds: theirs (their coordinator runs them), not yours to start
  const theirs = s.shared ? s.order.filter((id) => (s.tasks[id].path ?? []).includes(t.id) && s.tasks[id].holder && s.tasks[id].holder !== t.holder && !['done', 'cancelled'].includes(s.tasks[id].status)) : [];
  const others = theirs.length ? `Inside ${t.id}, ${theirs.map((id) => `${id} is ${s.tasks[id].holder.split('@')[0]}'s`).join(', ')}: their coordinator runs ${theirs.length === 1 ? 'it' : 'them'}; you see how ${theirs.length === 1 ? 'it goes' : 'they go'} and change them only through their holder. ` : '';
  const waits = t.waiting_on?.length ? `${t.id} waits on ${t.waiting_on.join(', ')} (not done yet): its parts cannot start before, so shape and refine it meanwhile (break it down, settle its questions), and start its agents once \`atf wait\` reports them ready. ` : '';
  return (
    waits +
    others +
    `Your focus is ${t.id} "${t.title}": that task is your implementation plan. Work on it as a coordinator works on a plan: shape and refine it (break it down into parts, \`atf add --parent ${t.id}\`, deeper as needed; a simple one needs none: one agent does it), start agents for its parts, review and finish them, and finish ${t.id} itself. ` +
    `You also know the whole plan (\`atf status --all ${plan}\`, \`atf plan show ${plan}\`) and change it whenever ${who} asks: new top-level tasks, with their parts, when something new comes up. Outside your focus you only read and do what ${who} asks; other tasks have their own coordinators. ` +
    `Your checkpoint is ${t.id}'s (\`atf plan checkpoint\` writes it there); your documents folder is ${t.id}'s own (\`atf plan docs ${plan}\`); a document the whole plan needs: \`atf plan docs --promote <file>\`. ` +
    `Questions for ${who} about ${t.id}: \`atf plan ask\` (linked to ${t.id}) or, on a part, \`atf block <part> --for human\`; a question for the team, only when it is theirs to answer: \`atf question ask --link raised-by:${t.id}\`. ${who} talks to you on ${t.id} and its parts. `
  );
}

export function coordinatorPrompt(s, mode, name, person = null, focus = null) {
  const plan = `--plan ${s.id}`;
  const ft = focus ? s.tasks?.[focus] : null;
  if (ft) {
    if (mode === 'resume')
      return `[ATF] You are resumed as "${name}", the coordinator of ${ft.id} "${ft.title}" in plan "${s.title}" (${plan}). ${focusPart(s, ft, person)}${sharedPart(s, person)}Catch up: \`atf wait ${plan}\` reports what happened since your last wait, \`atf status ${plan}\` shows where ${ft.id} stands. Handle what needs you, then run \`atf wait ${plan}\` again (if it says you will be woken, end your turn). Follow the atf skill (coordinator part).`;
    return (
      `You are "${name}", the coordinator of task ${ft.id} "${ft.title}" in ATF plan "${s.title}" (${plan}), in a new session. Follow the atf skill, coordinator part: you make the decisions and start every subagent. ` +
      focusPart(s, ft, person) +
      sharedPart(s, person) +
      `Get up to speed first: \`atf show ${ft.id} ${plan}\` (its goal, its checkpoint from your previous session), \`atf plan docs ${plan}\` (its documents), \`atf plan show ${plan}\` (the whole plan: goal, documents), then \`atf status ${plan}\`. ` +
      (s.task_dirs ? `This plan uses task directories: a task you implement gets one, \`atf workspace <task> --repo <repository> ${plan}\`; agents for it and its subtasks start there. A repository the plan needs (to read or to change): \`atf plan repo add <url or a clone> ${plan}\` (cloned once on this devpod, linked into the plan's folder, recorded for everyone; \`atf plan repo\` lists them); do not \`git clone\` into the plan's folder. A task's branch starts from the repository's default branch, or from what you give (\`--base origin/<branch>\`, \`--base <another task's branch>\` to build on it); how it is merged is yours to organise. ` : '') +
      `Temporary artifacts go in the plan's scratch folder (\`atf plan scratch ${plan} --path\`). Then handle what needs attention and run \`atf wait ${plan}\` (if it says you will be woken, end your turn; otherwise keep waiting in a loop). Your identity is set (ATF_ACTOR=${name}, ATF_ROLE=coordinator, ATF_FOCUS=${ft.id}).`
    );
  }
  if (mode === 'resume')
    return `[ATF] You are resumed as the coordinator of plan "${s.title}" (${plan}). ${sharedPart(s, person)}Catch up: \`atf wait ${plan}\` reports what happened since your last wait, \`atf status ${plan}\` shows where things stand. Handle what needs you, then run \`atf wait ${plan}\` again (if it says you will be woken, end your turn). Follow the atf skill (coordinator part).`;
  const listed = s.documents ?? s.docs ?? [];
  const docs = listed.length ? ` its documents (${listed.join(', ')}),` : '';
  return (
    `You are "${name}", the coordinator of ATF plan "${s.title}" (${plan}), in a new session. Follow the atf skill, coordinator part: you make the decisions and start every subagent. ` +
    sharedPart(s, person) +
    `Get up to speed first: \`atf plan show ${plan}\` (goal, documents, the plan checkpoint from the previous session),${docs} then \`atf status ${plan}\`. ` +
    (s.task_dirs
      ? `This plan uses task directories: a task you implement (it changes code, in any number of repositories) gets one, \`atf workspace <task> --repo <repository> ${plan}\` (a worktree of each on one branch); agents for it and its subtasks start there, never in another task's. \`atf plan show\` lists them and warns when two open tasks change one repository. A repository the plan needs (to read or to change): \`atf plan repo add <url or a clone> ${plan}\` (cloned once on this devpod, linked into the plan's folder, recorded for everyone; \`atf plan repo\` lists them); do not \`git clone\` into the plan's folder. A task's branch starts from the repository's default branch, or from what you give (\`--base origin/<branch>\`, \`--base <another task's branch>\` to build on it); how it is merged is yours to organise. `
      : '') +
    `The plan's documents (notes, summaries, requirements, approaches, design, decisions) go in its documents folder (\`atf plan docs ${plan}\` names it; subfolders as you like): whatever is there is a plan document, nothing to attach. Temporary artifacts go in its scratch folder (\`atf plan scratch ${plan} --path\`): not documents, not recorded, not shared. ` +
    `Then handle what needs attention and run \`atf wait ${plan}\` (if it says you will be woken, end your turn; otherwise keep waiting in a loop). Your identity is set (ATF_ACTOR=${name}, ATF_ROLE=coordinator).`
  );
}
