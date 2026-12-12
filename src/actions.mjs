// The human's actions, as every frontend writes them (the herdr board, the web UI): the
// same events through the same transaction, so what the coordinator sees does not depend
// on where the human clicked. v2 (SPEC §12): what the human writes goes to the
// coordinator, which decides; only approving a review and finishing the human's own
// tasks take effect directly.
import { HUMAN, TERMINAL, holdWithParts, partsSaid } from './core.mjs';
import { transact, resolveActor, reviewEvents, loadPlan } from './store.mjs';
import { answerPermission } from './permissions.mjs';
import { currentPerson } from './person.mjs';
import { shareAnyway } from './docsync.mjs';
import { remadeText, remakeTaskDirs } from './workspace.mjs';

/** The human's identity for writes (frontends write as the human, never as an agent). */
export const humanActor = () => resolveActor({ id: HUMAN, role: 'human' });

/**
 * The human's choice of what runs the plan's coordinator, kept on the plan (`harness`): the
 * harness, its model and thinking level. The agents' settings stay when the harness does
 * (model ids are a harness's own: another harness clears them). Empty values: the config's.
 */
export function saveCoordinatorHarness(root, planId, { kind, model, thinking }, actor = humanActor()) {
  transact(root, planId, actor, (s) => {
    const cur = s.harness || {};
    const coordinator = Object.fromEntries(Object.entries({ model, thinking }).filter(([, v]) => v));
    const harness = { kind: kind || null, coordinator, agent: cur.kind === kind ? cur.agent || {} : {} };
    return [{ type: 'plan.updated', data: { harness: kind ? harness : null } }];
  });
}

/** Why a shared plan is not paused (atf-web, the board, atf plan status). */
export const SHARED_NO_PAUSE = (title) => `"${title}" is shared: it is not paused (that would be for everyone). Out of your way: hide it in atf-web (yours only); on hold for the team: say so in a note`;

export const ACTIONS = ['approve', 'changes', 'note', 'plan-note', 'plan-seen', 'finish', 'close-plan', 'reopen-plan', 'pause-plan', 'resume-plan', 'allow', 'deny', 'answer-question', 'question-for', 'drop-question', 'task-for', 'hold', 'taken-seen', 'resolve-conflict', 'share-anyway'];

/**
 * Do `action` on plan `planId` as the human. Returns {ok, message} (message: what to tell
 * the human); throws on errors from the store (lock, unknown plan).
 *   approve    {task, message?}  a task in review: done
 *   changes    {task, message}   a change request on a task, for the coordinator
 *   note       {task, message}   an answer (a question) or a message on a task, for the coordinator
 *   plan-note  {message}         on the plan (answers the plan's questions), for the coordinator
 *   plan-seen  {}                the coordinator's reply is read: off "needs you" (wakes nobody)
 *   finish     {task, message?}  a task of the human's own: done (what waited on it can start)
 *   close-plan {message?, status?}  completed (default), failed or cancelled
 *   pause-plan {message?}        set aside: off "needs you", its coordinator stops (resume-plan: back); not a shared plan
 *   reopen-plan {message?}       a closed plan (completed, failed, cancelled): active again
 *   allow      {id, session?}    an agent's permission request (src/permissions.mjs): it may run it
 *                                 (session: what the request names, for the rest of its session)
 *   deny       {id, message?}    it may not (the message: why, for the record)
 *   answer-question {id, message}  a plan question (Q2): answered (docs/team-plans.md)
 *   question-for {id, for}       who it is for: an email, `human` (you), or null (nobody's)
 *   drop-question {id, message}  it no longer needs an answer (the message: why)
 *   task-for   {task, for}       a team task (atf add --team), or a person's: for a
 *                                 person (email, `human`), or nobody's again (null; team ones)
 *   hold       {task, for}       a shared plan: who holds the task (only their coordinator
 *                                 handles it): `me` (take it over), a person's email (give
 *                                 it), or null (nobody's)
 *   taken-seen {task}            you saw that someone took your task over: off "needs you"
 *   resolve-conflict {id, message?}  a conflict (C1, src/sync.mjs): checked, settled
 *   share-anyway {id}            a document or recorded write held back as a possible secret
 *                                 (src/secrets.mjs; id: its path): no secret, shared as it is
 */
export function humanAction(root, planId, action, opts = {}, actor = humanActor()) {
  const text = String(opts.message ?? '').trim();
  const st = loadPlan(root, planId);
  const task = opts.task ? st.tasks[opts.task] : null;
  const needTask = () => {
    if (!task) throw new Error(opts.task ? `unknown task ${opts.task}` : 'which task?');
    return task;
  };
  const write = (events, message) => {
    transact(root, planId, actor, () => events);
    return { ok: true, message };
  };
  switch (action) {
    case 'approve':
    case 'changes': {
      const t = needTask();
      if (action === 'approve' && t.status !== 'review') return { ok: false, message: `${t.id} is not in review` };
      if (action === 'changes' && !text) return { ok: false, message: 'what should change?' };
      let res;
      transact(root, planId, actor, (s) => {
        res = reviewEvents(s, [{ task: t.id, action: action === 'approve' ? 'approve' : 'change', message: text }], actor);
        return res.events;
      });
      if (res.refused.length) return { ok: false, message: `not sent: ${res.refused[0].why}` };
      return { ok: true, message: action === 'approve' ? `approved ${t.id}: done` : `change request for ${t.id} sent to the coordinator (it decides what happens)` };
    }
    case 'note': {
      const t = needTask();
      if (!text) return { ok: false, message: 'nothing to send' };
      const question = t.status === 'blocked' && !t.blocked_on.length;
      return write([{ type: 'task.note', task: t.id, data: { message: text, kind: 'info' } }], `${question ? 'answer' : 'message'} on ${t.id} sent to the coordinator`);
    }
    case 'plan-note':
      if (!text) return { ok: false, message: 'nothing to send' };
      return write([{ type: 'plan.note', data: { message: text, kind: 'info' } }], `sent to the coordinator of "${st.title}"`);
    case 'allow':
    case 'deny':
      if (!opts.id) return { ok: false, message: 'which request?' };
      return answerPermission(root, planId, String(opts.id), action, { by: actor, source: 'atf', message: text || null, session: action === 'allow' && !!opts.session });
    case 'answer-question': {
      const q = st.fquestions?.[String(opts.id ?? '')];
      if (!q) return { ok: false, message: opts.id ? `unknown question ${opts.id}` : 'which question?' };
      if (q.status !== 'open') return { ok: false, message: `${q.id} is already ${q.status}` };
      if (!text) return { ok: false, message: 'what is the answer?' };
      const waiting = st.order.filter((x) => st.tasks[x].status === 'blocked' && st.tasks[x].blocked_on.includes(q.id));
      return write([{ type: 'question.answered', data: { id: q.id, message: text } }], `answered ${q.id}${waiting.length ? `: ${waiting.join(', ')} can go on` : ''}`);
    }
    case 'hold': {
      const t = needTask();
      if (!st.shared) return { ok: false, message: 'only a shared plan has holders' };
      if (TERMINAL.has(t.status)) return { ok: false, message: `${t.id} is already ${t.status}` };
      const me = currentPerson(root)?.email ?? null;
      const raw = opts.for == null || opts.for === '' ? null : String(opts.for).trim().toLowerCase();
      const who = raw === 'me' ? me : raw;
      if (raw === 'me' && !me) return { ok: false, message: 'ATF does not know who you are (git user.email)' };
      if (who && !who.includes('@')) return { ok: false, message: `to whom? a person's email, not ${who}` };
      if (who === t.holder) return { ok: true, message: `${t.id} is already ${who ? (who === me ? 'yours' : `${who.split('@')[0]}'s`) : "nobody's"}` };
      // with its parts nobody holds (docs/team-plans.md): its holder shapes and runs all of it
      const held = holdWithParts(st, t.id, who);
      const said = partsSaid(held);
      return write(held.events, who === me ? `${t.id} is yours now${said}${t.holder ? ` (${t.holder.split('@')[0]} is told)` : ''}` : who ? `${t.id} is ${who.split('@')[0]}'s now${said}` : `${t.id} is nobody's now`);
    }
    case 'share-anyway': {
      // its person looked: no secret. Shared as it is now (changed, it is checked again)
      const h = shareAnyway(root, planId, String(opts.id ?? ''));
      if (!h) return { ok: false, message: `nothing held back as ${opts.id}` };
      if (h.reason === 'no-gitleaks') return { ok: false, message: 'not checked at all here: install gitleaks (or choose ATF\'s own checks: [team] secret_scan = "patterns")' };
      return { ok: true, message: `${h.kind === 'doc' ? `docs/${h.path}` : h.rel ?? h.path} is shared with the team` };
    }
    case 'taken-seen': {
      const t = needTask();
      if (!t.taken) return { ok: true, message: 'nothing to dismiss' };
      return write([{ type: 'task.held', task: t.id, data: { seen: true } }], 'seen');
    }
    case 'question-for':
    case 'drop-question': {
      const q = st.fquestions?.[String(opts.id ?? '')];
      if (!q) return { ok: false, message: opts.id ? `unknown question ${opts.id}` : 'which question?' };
      if (q.status !== 'open') return { ok: false, message: `${q.id} is already ${q.status}` };
      if (action === 'drop-question') {
        if (!text) return { ok: false, message: 'why does it no longer need an answer?' };
        return write([{ type: 'question.dropped', data: { id: q.id, message: text } }], `dropped ${q.id}`);
      }
      const who = opts.for ? String(opts.for).trim().toLowerCase() : null;
      if (who && who !== HUMAN && !who.includes('@')) return { ok: false, message: `for whom? a person's email, not ${who}` };
      return write([{ type: 'question.updated', data: { id: q.id, for: who } }], who ? `${q.id} is ${who === HUMAN ? 'yours' : `for ${who.split('@')[0]}`} now` : `${q.id} is nobody's now`);
    }
    case 'task-for': {
      const t = needTask();
      if (TERMINAL.has(t.status)) return { ok: false, message: `${t.id} is already ${t.status}` };
      const person = (x) => x === HUMAN || (typeof x === 'string' && x.includes('@'));
      // a person's work only: an agent's task is the coordinator's to hand out
      if (!t.team && !person(t.owner)) return { ok: false, message: `${t.id} is not a person's task (the coordinator hands it out)` };
      const who = opts.for ? String(opts.for).trim().toLowerCase() : null;
      if (who && !person(who)) return { ok: false, message: `for whom? a person's email, not ${who}` };
      if (!who && !t.team) return { ok: false, message: `${t.id} is not a team task: it cannot be nobody's` };
      return write([{ type: 'task.assigned', task: t.id, data: { assignee: who } }], who ? `${t.id} is ${who === HUMAN ? 'yours' : `for ${who.split('@')[0]}`} now` : `${t.id} is nobody's now`);
    }
    case 'resolve-conflict': {
      const c = st.conflicts?.[String(opts.id ?? '')];
      if (!c) return { ok: false, message: opts.id ? `unknown conflict ${opts.id}` : 'which conflict?' };
      if (c.status !== 'open') return { ok: false, message: `${c.id} is already settled` };
      return write([{ type: 'plan.conflict_resolved', data: { id: c.id, ...(text ? { message: text } : {}) } }], `${c.id} settled`);
    }
    case 'plan-seen':
      if (!st.reply) return { ok: true, message: 'nothing to dismiss' };
      return write([{ type: 'plan.note', data: { message: 'seen', kind: 'seen' } }], 'reply marked as seen');
    case 'finish': {
      const t = needTask();
      if (TERMINAL.has(t.status)) return { ok: false, message: `${t.id} is already ${t.status}` };
      const evs = [];
      if (t.status === 'todo' || t.status === 'blocked') evs.push({ type: 'task.status', task: t.id, data: { status: 'in_progress' } });
      evs.push({ type: 'task.status', task: t.id, data: { status: 'done', message: text || 'done' } });
      const waited = st.order.some((x) => st.tasks[x].waiting_on?.includes(t.id));
      return write(evs, `${t.id} done${waited ? ': what waited on it can start' : ''}`);
    }
    case 'close-plan': {
      const status = opts.status || 'completed';
      if (!['completed', 'failed', 'cancelled'].includes(status)) return { ok: false, message: `a plan closes as completed, failed or cancelled, not ${status}` };
      if (!['active', 'paused'].includes(st.status)) return { ok: false, message: `${st.title} is already ${st.status}` };
      return write([{ type: 'plan.status', data: { status, message: text || 'closed by the human' } }], `closed "${st.title}"`);
    }
    case 'pause-plan':
      if (st.status !== 'active') return { ok: false, message: `${st.title} is ${st.status}, not active` };
      // a shared plan lives until it is closed: paused, it would be for everyone (docs/team-plans.md)
      if (st.shared) return { ok: false, message: SHARED_NO_PAUSE(st.title) };
      return write([{ type: 'plan.status', data: { status: 'paused', message: text || 'paused by the human' } }], `paused "${st.title}": set aside until you resume it`);
    case 'resume-plan':
      if (st.status !== 'paused') return { ok: false, message: `${st.title} is not paused (${st.status})` };
      return write([{ type: 'plan.status', data: { status: 'active', message: text || 'resumed by the human' } }], `resumed "${st.title}"`);
    case 'reopen-plan': {
      // as atf plan status active: its tasks as they were; a coordinator is started anew
      if (!['completed', 'failed', 'cancelled'].includes(st.status)) return { ok: false, message: `${st.title} is not closed (${st.status})` };
      const r = write([{ type: 'plan.status', data: { status: 'active', message: text || 'reopened by the human' } }], `reopened "${st.title}": start its coordinator to go on`);
      // its open tasks' directories removed at closing: back, as before it closed
      const back = remakeTaskDirs(root, planId, loadPlan(root, planId), { email: currentPerson(root)?.email ?? null });
      return { ...r, ...back, message: [r.message, remadeText(back)].filter(Boolean).join('; ') };
    }
    default:
      throw new Error(`unknown action ${action} (${ACTIONS.join(', ')})`);
  }
}
