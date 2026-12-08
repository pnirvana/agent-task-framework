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
import { TERMINAL, driverInbox, humanTasks, pendingPermissions, HUMAN } from './core.mjs';
import { hasLiveWaiter } from './store.mjs';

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

export function coordinatorOf(lv, st) {
  const id = st.coordinator || Object.values(st.actors).find((a) => a.role === 'coordinator')?.id || null;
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
 */
export function attentionOf(lv, p) {
  const st = p.st;
  // a paused plan is set aside: nothing of it needs anyone until it is resumed
  if (st.status === 'paused') return { mine: [], queued: [], coord: coordinatorOf(lv, st), todos: [] };
  const mine = [];
  const queued = [];
  const at = (x) => ({ ...x, root: p.root, plan: p.id, st, key: p.key });
  const coord = coordinatorOf(lv, st);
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
  const finished = st.order.some((id) => !st.tasks[id].children.length) && st.order.every((id) => st.tasks[id].children.length || TERMINAL.has(st.tasks[id].status));
  // an idle coordinator waits for the human, unless its harness wakes it (a live `atf wait
  // --new` waiter: the pi extension, Copilot): then idling is how it waits for the plan
  if (st.status === 'active' && !finished && coord.live && idle(coord.live) && Date.now() - coord.live.since > WAITING_MS && !hasLiveWaiter(p.root, p.id, coord.id))
    mine.push(at({ kind: 'coordinator', actor: coord.id, pane: coord.live.handle, task: null, ts: new Date(coord.live.since).toISOString() }));
  for (const it of inboxOf(lv, p)) {
    // items for the human, and the coordinator's own when no coordinator handles them
    const human = it.for === HUMAN || !handles;
    (human ? mine : queued).push(at(it));
  }
  // the human's own tasks: listed apart from what needs them now (and notified once)
  const todos = humanTasks(st).map(at);
  return { mine, queued, coord, todos };
}
