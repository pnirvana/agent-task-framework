// What needs the human, per plan: every frontend's "needs you" and the notifications read
// it from here, so they always agree. The plan's events say what waits for whom; whether
// agents run, and what they do, comes from the frontend's liveness source (herdr, ATF's
// session daemon), passed in as `lv`:
//
//   lv.known             is liveness available at all (false: no herdr, no sessions)
//   lv.local(actor)      can this actor's agent be seen and controlled from here? (an
//                        actor in another herdr session, on another machine: no)
//   lv.agent(st, id)     the running agent of actor `id` in plan `st`, or null:
//                        { status: 'working'|'idle'|'blocked'|'done', since: ms epoch,
//                          handle: what the backend controls it by (herdr pane, session id),
//                          ...backend fields }
//
// `blocked` means the agent waits for the human in its own terminal (a tool approval, a
// question in its prompt); `idle`/`done` that it finished its turn.
import { teamEnabled } from './team.mjs';
import { TERMINAL, driverInbox, humanTasks, personTasks, pendingPermissions, HUMAN } from './core.mjs';
import { hasLiveWaiter } from './store.mjs';
import { currentPerson, itemForMe, isPerson } from './person.mjs';
import { heldOf } from './docsync.mjs';
import { heldSaid } from './secrets.mjs';

export const STALE_MS = 90_000; // task in_progress but its agent idle for this long => flag
export const WAITING_MS = 8000; // coordinator idle this long while its plan is active => waits for you

export const NOT_BEGUN_MS = 30_000; // an agent idle this long that has not begun its task => look at its terminal

/**
 * The open task an agent was started for, when the agent has written nothing to the plan
 * since `started` (ms epoch; unknown: ever); else null.
 */
export function notBegun(st, actorId, started = null) {
  const seen = Date.parse(st.actors[actorId]?.last_seen ?? '');
  if (seen && !(started && seen < started)) return null;
  return st.order.map((id) => st.tasks[id]).find((t) => (t.owner === actorId || t.assignee === actorId) && !t.children.length && !TERMINAL.has(t.status) && !['in_progress', 'review'].includes(t.status)) ?? null;
}

export const CLOSE_MS = 15_000; // all tasks finished and the coordinator idle this long => ask about closing

/**
 * All tasks are finished: ask the human whether to close the plan now? Often the next tasks
 * depend on the last one's result, and the coordinator is about to add them: not while it
 * works, has only just gone idle (or is about to be woken by that result), has a question
 * open for the human, or has not handled what the human wrote. `live`: the coordinator's
 * agent {status, since}; null: none runs, nobody adds tasks.
 */
export function closeDue(st, live, now = Date.now()) {
  if (!live) return true;
  if (!idle(live) || st.questions?.length || st.human_input?.length || st.order.some((id) => st.tasks[id].human_input?.length)) return false;
  return now - Math.max(live.since ?? 0, Date.parse(st.updated_at) || 0) > CLOSE_MS;
}

/** No liveness source: nothing is known to run, every actor counts as local. */
export const NO_LIVENESS = { known: false, local: () => true, agent: () => null };

const idle = (a) => ['idle', 'done'].includes(a?.status);

/** Does this actor run where we cannot see or control it (another herdr session, machine)? */
export const elsewhere = (lv, st, who) => !!st.actors[who] && !lv.local(st.actors[who]);

/** The running agent of an actor in plan `st` (only for actors seen from here). */
export function liveAgent(lv, st, actorId) {
  if (!actorId) return null;
  const actor = st.actors[actorId];
  if (actor && !lv.local(actor)) return null;
  return lv.agent(st, actorId) || null;
}

/** The agent working on task `t`, flagged `stale` when it idles with the task in progress. */
export function agentFor(lv, st, t) {
  const a = liveAgent(lv, st, t?.owner);
  if (!a) return null;
  const stale = t.status === 'in_progress' && idle(a) && Date.now() - a.since > STALE_MS;
  return { ...a, stale };
}

export function coordinatorOf(lv, st, person = null, named = null) {
  let id = st.coordinator || Object.values(st.actors).find((a) => a.role === 'coordinator' && !a.focus)?.id || null;
  // a shared plan: each person's own coordinator (another's, running on their devpod, does
  // not handle what is yours); none of yours yet: none (its name comes when it starts)
  if (person && st.shared && id && st.actors[id]?.person && st.actors[id].person !== person)
    // (one started but silent so far: by the name it was given, `named`)
    id = Object.values(st.actors).find((a) => a.role === 'coordinator' && !a.focus && a.person === person)?.id ?? named ?? null;
  return { id, live: id ? liveAgent(lv, st, id) : null, away: !!id && elsewhere(lv, st, id) };
}

/** driverInbox plus stalled agents, less a `finished` that is not due yet (needs liveness). p: {root, id, st}. */
export function inboxOf(lv, p) {
  if (p.st.status === 'paused') return [];
  const coord = coordinatorOf(lv, p.st);
  // (a coordinator elsewhere: what it does is unknown, only when the plan last changed)
  const due = closeDue(p.st, coord.live ?? (coord.away ? { status: 'idle', since: 0 } : null));
  const items = driverInbox(p.st).filter((it) => it.kind !== 'finished' || due).map((it) => ({ ...it, root: p.root, plan: p.id, st: p.st }));
  for (const tid of p.st.order) {
    const t = p.st.tasks[tid];
    if (t.status !== 'in_progress' || t.children.length || !t.owner) continue;
    const a = agentFor(lv, p.st, t);
    if (a?.stale) items.push({ kind: 'stale', task: tid, ts: new Date(a.since).toISOString(), actor: t.owner, message: `${t.owner} idle, task still in progress`, root: p.root, plan: p.id, st: p.st });
  }
  return items;
}

/**
 * A plan's attention items, split into what needs the human (`mine`) and what its live
 * coordinator handles (`queued`), plus the human's own tasks (`todos`). Without liveness
 * nothing is known to run: all of it is the human's. p: {root, id, st, key}.
 * `others`: what waits for other people, or for nobody yet (the whole plan's view, not
 * yours to act on): each with `whose`, an email or null (nobody's: a question nobody took up).
 */
export function attentionOf(lv, p) {
  const st = p.st;
  // a paused plan is set aside: nothing of it needs anyone until it is resumed
  if (st.status === 'paused') return { mine: [], queued: [], coord: coordinatorOf(lv, st, p.person, p.coordName), todos: [], others: [] };
  const mine = [];
  const others = [];
  const queued = [];
  const at = (x) => ({ ...x, root: p.root, plan: p.id, st, key: p.key });
  const coord = coordinatorOf(lv, st, p.person, p.coordName);
  // an agent waiting for the human in its own terminal (an approval, a question); one whose
  // harness asked through ATF (a permission request) is listed as that request instead
  const asking = new Set(pendingPermissions(st).map((x) => x.actor));
  for (const a of Object.values(st.actors)) {
    const la = liveAgent(lv, st, a.id);
    if (!la || asking.has(a.id)) continue;
    // idle without having begun its task: its harness asks something before it starts
    const stuck = a.id !== coord.id && idle(la) && !la.exited && Date.now() - la.since > NOT_BEGUN_MS ? notBegun(st, a.id, la.started) : null;
    if (la.status !== 'blocked' && !stuck) continue;
    const t = stuck || st.order.map((id) => st.tasks[id]).find((x) => x.owner === a.id && x.status === 'in_progress' && !x.children.length);
    mine.push(at({ kind: 'prompt', actor: a.id, pane: la.handle, task: t?.id ?? null, ts: new Date(la.since).toISOString() }));
  }
  const handles = (!!coord.live && coord.live.status !== 'blocked') || coord.away;
  // nobody decides or starts anything for this plan: the human must start a coordinator
  // (a plan without tasks yet has work too: its coordinator is to plan it)
  const openWork = !st.order.length || st.order.some((id) => !st.tasks[id].children.length && !TERMINAL.has(st.tasks[id].status));
  if (lv.known && st.status === 'active' && openWork && !coord.live && !coord.away) mine.push(at({ kind: 'no-coordinator', actor: null, task: null, ts: st.updated_at }));
  const finished = st.order.some((id) => !st.tasks[id].children.length) && st.order.every((id) => st.tasks[id].children.length || TERMINAL.has(st.tasks[id].status)) && !st.open_team_questions?.length;
  // an idle coordinator waits for the human, unless its harness wakes it (a live `atf wait
  // --new` waiter: the pi extension, Copilot): then idling is how it waits for the plan
  if (st.status === 'active' && !finished && coord.live && idle(coord.live) && Date.now() - coord.live.since > WAITING_MS && !hasLiveWaiter(p.root, p.id, coord.id))
    mine.push(at({ kind: 'coordinator', actor: coord.id, pane: coord.live.handle, task: null, ts: new Date(coord.live.since).toISOString() }));
  const me = currentPerson(p.root);
  // your coordinators with a focus (a task each, docs/team-plans.md): idle, they wait for you too
  for (const a of Object.values(st.actors)) {
    if (a.role !== 'coordinator' || !a.focus || a.id === coord.id || (st.shared && a.person !== me?.email)) continue;
    const la = liveAgent(lv, st, a.id);
    if (st.status === 'active' && la && idle(la) && Date.now() - la.since > WAITING_MS && !TERMINAL.has(st.tasks[a.focus]?.status) && !hasLiveWaiter(p.root, p.id, a.id))
      mine.push(at({ kind: 'coordinator', actor: a.id, pane: la.handle, task: a.focus, ts: new Date(la.since).toISOString() }));
  }
  for (const it of inboxOf(lv, p)) {
    // for you: `human`, or your email; for another person: theirs, neither yours nor the coordinator's
    const yours = itemForMe(it, me);
    // a shared plan: what another person's coordinator handles (their task's review, block)
    const holder = st.shared && me?.email && it.task && it.for === 'coordinator' ? st.tasks[it.task]?.holder : null;
    if (holder && holder !== me.email) {
      others.push(at({ ...it, whose: holder }));
      continue;
    }
    // (a plan question is always for a person, by whatever name it was given;
    // another person's `human` is theirs)
    if (!yours && (isPerson(it.for) || it.kind === 'plan-question' || it.kind === 'conflict' || it.for === 'human')) {
      // another person's coordinator talking with them about the plan (its questions to
      // them, its replies): their conversation, not the team's; the work stays in view
      if (it.kind === 'coordinator-question' || it.kind === 'plan-reply') continue;
      others.push(at({ ...it, whose: it.for === HUMAN ? it.person ?? null : isPerson(it.for) ? it.for : null }));
      continue;
    }
    // items for the human, and the coordinator's own when no coordinator handles them
    const human = yours || !handles;
    (human ? mine : queued).push(at(it));
  }
  // your task taken over by someone else: yours to know (until you have seen it)
  for (const tid of st.order) {
    const k = st.tasks[tid].taken;
    if (k && me?.email && k.from === me.email) mine.push(at({ kind: 'taken', for: HUMAN, task: tid, ts: k.ts, actor: null, by: k.by, message: `${(k.by ?? 'someone').split('@')[0]} took over ${tid}` }));
  }
  // held back from the team here (a possible secret, no gitleaks): its person's to settle
  if (st.shared && teamEnabled()) for (const h of heldOf(p.root, p.id)) mine.push(at({ kind: 'held', for: HUMAN, task: null, ts: h.ts, actor: null, path: h.kind === 'doc' ? h.path : h.rel ?? h.path, doc: h.kind === 'doc', reason: h.reason, message: `${h.kind === 'doc' ? `docs/${h.path}` : h.rel ?? h.path} is not shared with the team: ${heldSaid(h)}. Take the secret out (it is shared once it is clean)${h.reason === 'no-gitleaks' ? '' : ', or share it anyway if it is none'}.` }));
  // the human's own tasks: listed apart from what needs them now (and notified once)
  const todos = humanTasks(st, me?.email).map(at);
  // the whole plan: other people's tasks, and the questions nobody has taken up yet (a
  // conflict of yours and theirs: once, with yours)
  const mineC = new Set(mine.map((x) => x.conflict).filter(Boolean));
  for (let i = others.length - 1; i >= 0; i--) if (others[i].conflict && mineC.has(others[i].conflict)) others.splice(i, 1);
  const mineT = new Set(todos.map((x) => x.task));
  for (const { owner, ...it } of personTasks(st)) if (!mineT.has(it.task)) others.push(at({ ...it, whose: it.person ?? null }));
  // team tasks nobody has taken up (atf add --team): a person's to do, not an agent's
  for (const tid of st.order) {
    const t = st.tasks[tid];
    if (t.team && !t.owner && !t.children.length && !TERMINAL.has(t.status)) others.push(at({ kind: 'team-task', for: null, whose: null, task: tid, ts: t.created_at, actor: t.created_by, message: t.description || t.title }));
  }
  for (const id of st.open_questions ?? []) {
    const q = st.fquestions[id];
    if (!q.for) others.push(at({ kind: 'plan-question', for: null, whose: null, task: null, question: id, ts: q.ts, actor: q.actor, message: q.message }));
  }
  return { mine, queued, coord, todos, others };
}
