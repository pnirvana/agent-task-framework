// ATF core: event schema constants + pure fold (events -> plan state).
// No I/O here, so frontends (browser, TUI, herdr plugin) can import it directly.

export const PROTOCOL_VERSION = 1;

/**
 * The person driving the agents acts as this actor (the board does; on the command line
 * `--as human`), so their writes are never mistaken for the coordinator's: a coordinator
 * started by hand defaults to the user's name too, and a wait skips the actor's own events.
 */
export const HUMAN = 'human';
/** A person rather than an agent: `human`, or someone's email (docs/team-plans.md). */
export const isPersonId = (x) => x === HUMAN || (typeof x === 'string' && x.includes('@'));

/**
 * Relayed decisions (§13.3): the human said it in the coordinator's chat and the
 * coordinator recorded it. `data.relayed = {from, quote, via}`; the event's actor stays
 * the coordinator. Folded entries carry `relayed`, and count as the human's decision.
 */
const relayOf = (d) => (d?.relayed?.from ? { relayed: { from: d.relayed.from, quote: d.relayed.quote ?? '', via: d.relayed.via ?? 'chat' } } : {});
/** The person an event was written for (docs/team-plans.md: the trace), on folded entries. */
/** A repository URL as a key (as sameRepo in src/workspace.mjs: git@host:a/b.git and https://host/a/b are one). */
export const repoKey = (url) =>
  String(url ?? '')
    .trim()
    .replace(/\.git\/?$/, '')
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(':', '/')
    .replace(/\/+$/, '')
    .toLowerCase();
const personOf = (ev) => (ev.actor?.person ? { person: ev.actor.person } : {});

/**
 * Who holds a new task (docs/team-plans.md, One person holds a task): the person it is for
 * (--for, a person's own task), else its parent's holder (a part of a nobody's task is
 * nobody's too). A shared plan's top-level task is nobody's until someone takes it; a
 * private plan's are its person's.
 */
function holderAtCreation(plan, d, ev) {
  const email = (x) => (typeof x === 'string' && x.includes('@') ? x.toLowerCase() : null);
  if (email(d.holder)) return email(d.holder);
  if (email(d.assignee)) return email(d.assignee);
  if (d.assignee === HUMAN && ev.actor?.person) return ev.actor.person; // the writer's own task
  const parent = d.parent ? plan.tasks[d.parent] : null;
  if (parent) return parent.holder ?? null;
  if (plan.shared || d.team) return null;
  return ev.actor?.person ?? null;
}

/**
 * Not this person's to handle (a shared plan): why, or null. `person`: the email of whoever
 * acts (their coordinator's person). Nobody's: someone takes it first.
 */
export function notHeldBy(plan, t, person) {
  if (!plan?.shared || !person || !t) return null;
  if (t.holder && t.holder !== person) return { holder: t.holder, why: 'theirs' };
  if (!t.holder) return { holder: null, why: 'nobody' };
  return null;
}
/** Did the human make this note / decision (directly, or relayed by the coordinator)? */
export const byHuman = (n) => n?.actor === HUMAN || n?.relayed?.from === HUMAN;
export const PLAN_STATUSES = ['active', 'paused', 'completed', 'failed', 'cancelled'];
export const TASK_STATUSES = ['todo', 'in_progress', 'blocked', 'review', 'done', 'failed', 'cancelled'];
export const TERMINAL = new Set(['done', 'failed', 'cancelled']);
export const STEP_STATUSES = ['todo', 'in_progress', 'done', 'skipped'];
export const NOTE_KINDS = ['info', 'question', 'decision', 'warning', 'checkpoint', 'feedback', 'reply', 'seen'];
export const RESUME_POLICIES = ['auto', 'resume', 'fresh'];
export const ARTIFACT_KINDS = ['file', 'commit', 'branch', 'pr', 'url', 'other', 'log', 'maven', 'tests', 'pipeline'];
/**
 * Links between items (docs/team-plans.md): tasks and plan questions point at
 * other tasks or questions. `raised-by`: it came up in that item (a question promoted from
 * a task); `answers`: it answers that question; `replaces`: it replaces that item;
 * `relates`: anything else worth following. Shown in both directions.
 */
export const LINK_RELS = ['raised-by', 'answers', 'replaces', 'relates'];
/** A plan question's id: Q1, Q2, … (tasks are T…). */
export const isQuestionId = (x) => /^Q\d+$/.test(String(x ?? ''));

// Allowed task status transitions (enforced by writers, NOT by fold).
export const TRANSITIONS = {
  todo: ['in_progress', 'blocked', 'cancelled'],
  in_progress: ['todo', 'blocked', 'review', 'done', 'failed', 'cancelled'],
  blocked: ['todo', 'in_progress', 'failed', 'cancelled'],
  review: ['todo', 'in_progress', 'done', 'failed', 'cancelled'], // todo: changes requested
  done: ['todo'], // reopen
  failed: ['todo', 'cancelled'], // retry
  cancelled: ['todo'],
};

export function canTransition(from, to) {
  return from === to ? false : (TRANSITIONS[from] || []).includes(to);
}

const TASK_FIELDS = ['title', 'description', 'acceptance', 'deps', 'parent', 'labels', 'priority', 'meta', 'resume', 'agent', 'model', 'thinking', 'origin', 'reviewer', 'review', 'team', 'links'];
const PLAN_FIELDS = ['title', 'goal', 'description', 'labels', 'meta', 'resume', 'coordinator', 'docs', 'parent_review', 'outline_ids', 'harness', 'task_dirs'];
/** Who a question-block is for: the coordinator (default) or the human (an escalation). */
export const BLOCK_FOR = ['coordinator', 'human'];

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && obj[k] !== undefined) out[k] = obj[k];
  return out;
}

function newTask(id, ev) {
  return {
    id,
    title: '',
    description: '',
    acceptance: [],
    deps: [],
    parent: null,
    labels: [],
    priority: 0,
    meta: {},
    status: 'todo',
    blocked_on: [],
    blocked_seq: null,
    blocked_for: null, // question-blocks: who must answer, 'coordinator' or 'human'
    recommend: null, // the coordinator's recommendation on a question for the human
    resume: null, // per-task resume policy (overrides the plan's)
    agent: null, // name of the agent definition to run this task with (opaque; launchers resolve it)
    model: null, // the coordinator's choice from the harness's model menu (a menu name; launchers resolve it)
    thinking: null, // and the thinking level for it (else the menu entry's)
    origin: null, // task this one is a follow-up of (scope found while reviewing it)
    reviewer: null, // who must review it: null/'coordinator' (default) or e.g. 'human'
    review: false, // must go through review before done (implied by a reviewer)
    team: false, // the team's, not part of anyone's work: for a person, or nobody's until taken up
    // whose it is to handle (a shared plan: only that person's coordinator starts, reviews,
    // approves or ends it; docs/team-plans.md, One person holds a task): an email, or null
    // (nobody's: a plan-level task nobody took; before persons: anyone's)
    holder: null,
    taken: null, // taken over from its holder by another person: {from, by, ts, seq}, until they saw it
    links: [], // [{rel, to}]: LINK_RELS to other tasks or questions
    fresh_next: false, // the next attempt starts with a fresh agent (changes --fresh)
    feedback: [], // change requests: [{round, seq, ts, actor, message}]
    changes_requested: false, // sent back with requested changes, not yet resubmitted
    // attempts at the task: a new one each time it is sent back with instructions (changes),
    // whether it was in review, done, failed or ended in the wrong state
    attempts: [{ n: 1, seq: ev.seq, ts: ev.ts, by: null, instructions: null, actors: [], started_at: null, ended: null }],
    checkpoint: null, // latest checkpoint note: where the work stands
    steps: [], // the parts of the work, declared by the agent: [{n, title, status, ts, actor}]
    sessions: {}, // actor -> {kind, ref, ts}: opaque harness session references
    session: null, // latest session reference
    assignee: null,
    percent: null,
    last_message: null,
    notes: [],
    artifacts: [],
    snapshots: {}, // §15: {start, end}: {seq, ts, repos: [{path, commit, head}]}
    history: [],
    created_at: ev.ts,
    created_by: ev.actor?.id ?? null,
    updated_at: ev.ts,
    started_at: null,
    finished_at: null,
  };
}

/**
 * Fold an ordered list of events into plan state.
 * Lenient by design: unknown event types are ignored, events for unknown
 * tasks are reported in `warnings` and skipped. Never throws on bad data.
 */
export function fold(events) {
  return derive(foldInto(emptyPlan(), events));
}

/**
 * Fold `events` that follow the ones `plan` was folded from into it (in place) and derive
 * again: the same state as fold() of all of them, for the cost of the new ones. For a
 * long-lived reader of a growing log (atf-web): src/plancache.mjs.
 */
export function foldMore(plan, events) {
  return derive(foldInto(plan, events));
}

function emptyPlan() {
  return {
    id: null,
    title: '',
    goal: '',
    description: '',
    labels: [],
    meta: {},
    status: 'active',
    created_at: null,
    updated_at: null,
    tasks: {},
    order: [],
    actors: {},
    left: {}, // people who left the shared plan (src/leave.mjs): {email: {ts, seq}}; joining again removes them
    invites: {}, // people invited to the shared plan (src/invite.mjs): {email: {ts, seq, by, note, joined}}
    repos: {}, // the repositories the plan uses, by URL (plan.repo; src/repos.mjs): {key: {url, name, why, by, person, ts}}
    names: {}, // the name each person chose, the latest they wrote (actor.name; src/person.mjs)
    reviews: [], // submitted batch reviews: [{seq, ts, actor, summary, items}]
    docs: [], // the plan's documents (design.md, plan.md, …): paths relative to the project
    notes: [], // plan-level notes: [{seq, ts, actor, kind, message, for}]
    checkpoint: null, // latest plan-level checkpoint: where the plan stands (coordinator handoff)
    session: null, // the coordinator's session {kind, ref, actor, ts}: resume the plan
    last_seq: 0,
    permissions: {}, // a harness asking whether an agent may run something: id -> request (permission.*)
    files: {}, // what was written outside the code (plan.file, src/writes.mjs): path -> {path, rel, versions}
    conflicts: {}, // what two people changed at once while out of sync (src/sync.mjs): C1 -> {id, item, events, persons, status}
    fquestions: {}, // plan questions (question.*): Q1 -> {id, message, for, links, status, answer}
    forder: [], // their ids, in the order asked
    warnings: [],
    usage: [], // what its agents' model calls used (plan.usage, src/usage.mjs): [{seq, ts, actor, role, task, step, from, to, models, person}]
  };
}

function foldInto(plan, events) {
  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || !ev.type) continue;
    if (typeof ev.seq === 'number') plan.last_seq = Math.max(plan.last_seq, ev.seq);
    if (ev.type !== 'plan.usage') plan.updated_at = ev.ts ?? plan.updated_at; // what its agents used: not a change of the plan
    if (ev.actor?.id) {
      // one derive() listed without events (an assignee) writes now: seen from here on
      if (plan.actors[ev.actor.id]?.inferred) delete plan.actors[ev.actor.id];
      const a = (plan.actors[ev.actor.id] ??= { id: ev.actor.id, first_seen: ev.ts });
      Object.assign(a, pick(ev.actor, ['role', 'harness', 'ctx', 'person', 'focus']), { last_seen: ev.ts });
      if (ev.actor.role !== undefined) delete a.role_inferred; // its own now, not derive()'s
    }
    if (ev.actor?.person && typeof ev.actor.name === 'string' && ev.actor.name.trim()) plan.names[String(ev.actor.person).toLowerCase()] = ev.actor.name.trim().slice(0, 32);
    const d = ev.data || {};

    // an agent's harness asks whether it may run something (a command, a write): for the human
    // or the coordinator to allow or deny (src/permissions.mjs); answered once, by whoever is first
    if (ev.type.startsWith('permission.')) {
      const p = d.id && plan.permissions[d.id];
      if (ev.type === 'permission.asked' && d.id && !p)
        plan.permissions[d.id] = { id: d.id, seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, task: d.task ?? null, kind: d.kind ?? null, text: d.text ?? '', intention: d.intention ?? null, read_only: !!d.read_only, session: d.session ?? null, harness: d.harness ?? null, for: d.for === 'coordinator' ? 'coordinator' : 'human', person: ev.actor?.person ?? null, status: 'pending' };
      else if (ev.type === 'permission.passed' && p?.status === 'pending') Object.assign(p, { for: 'human', passed_by: ev.actor?.id ?? null, passed_note: d.message ?? null });
      else if (ev.type === 'permission.answered' && p?.status === 'pending')
        Object.assign(p, { status: d.decision === 'allow' ? 'allowed' : d.decision === 'gone' ? 'gone' : 'denied', answered_by: ev.actor?.id ?? null, answered_at: ev.ts, for_session: !!d.session, source: d.source ?? null, message: d.message ?? null });
      continue;
    }

    // plan questions (docs/team-plans.md): the team's, with an id; for a person or
    // nobody's until someone takes them up; each answered on its own
    if (ev.type.startsWith('question.')) {
      const q = d.id && plan.fquestions[d.id];
      const entry = { seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, ...personOf(ev), ...relayOf(d) };
      if (ev.type === 'question.asked' && isQuestionId(d.id) && !q) {
        plan.fquestions[d.id] = { id: d.id, seq: ev.seq, ts: ev.ts, actor: entry.actor, ...personOf(ev), message: d.message ?? '', for: d.for ?? null, ...(d.own ? { own: true } : {}), links: Array.isArray(d.links) ? d.links : [], status: 'open', answer: null, history: [] };
        plan.forder.push(d.id);
      } else if (!q) plan.warnings.push(`seq ${ev.seq}: ${ev.type} for unknown question ${d.id}`);
      else if (ev.type === 'question.updated') {
        if (d.for !== undefined) q.history.push({ ...entry, type: 'for', for: d.for ?? null, message: d.message ?? null });
        for (const k of ['for', 'links']) if (d[k] !== undefined) q[k] = d[k];
      } else if (ev.type === 'question.answered') {
        q.status = 'answered';
        q.answer = { ...entry, message: d.message ?? '' };
      } else if (ev.type === 'question.dropped') {
        q.status = 'dropped';
        q.answer = { ...entry, message: d.message ?? '', ...(d.replaced_by ? { replaced_by: d.replaced_by } : {}) };
      } else if (ev.type === 'question.reopened') {
        q.status = 'open';
        q.history.push({ ...entry, type: 'reopened', message: d.message ?? null, previous: q.answer });
        q.answer = null;
      }
      continue;
    }

    if (ev.type.startsWith('plan.')) {
      switch (ev.type) {
        case 'plan.created':
          plan.id = ev.plan;
          plan.created_at = ev.ts;
          plan.created_by = ev.actor?.id ?? null;
          plan.coordinator = ev.actor?.id ?? null; // whoever creates a plan coordinates it unless named otherwise
          Object.assign(plan, pick(d, PLAN_FIELDS));
          break;
        case 'plan.updated':
          Object.assign(plan, pick(d, PLAN_FIELDS));
          break;
        case 'plan.note': {
          const n = { seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, ...personOf(ev), kind: d.kind || 'info', message: d.message ?? '', for: d.for ?? null, ...relayOf(d) };
          plan.notes.push(n);
          if (n.kind === 'checkpoint') plan.checkpoint = n;
          // a person writing to their coordinator on the plan answers its open questions to
          // them (a note is how a terminal or a chat answers; atf-web answers one by its id)
          if (byHuman(n) && !['seen', 'checkpoint'].includes(n.kind))
            for (const id of plan.forder) {
              const q = plan.fquestions[id];
              if (q.own && q.status === 'open' && (!n.person || !q.person || q.person === n.person)) Object.assign(q, { status: 'answered', answer: { seq: n.seq, ts: n.ts, actor: n.actor, ...personOf(ev), ...relayOf(d), message: n.message, note: true } });
            }
          break;
        }
        case 'plan.doc_written': {
          // a plan document written by a coordinator or agent (src/writes.mjs): who, for which task
          if (!d.path) break;
          plan.docwrites ??= {};
          (plan.docwrites[d.path] ??= []).push({ seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, ...personOf(ev), task: d.task ?? null, sha: d.sha ?? null });
          break;
        }
        case 'plan.doc_saved':
        case 'plan.doc_deleted': {
          // a shared plan's document versions (src/docsync.mjs): the content by its sha256, the
          // version it was based on; two based on the same one were saved at the same time
          if (!d.path) break;
          plan.docvers ??= {};
          (plan.docvers[d.path] ??= []).push({ seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, ...personOf(ev), sha: ev.type === 'plan.doc_saved' ? d.sha : null, size: d.size ?? null, base: d.base ?? null, deleted: ev.type === 'plan.doc_deleted' });
          break;
        }
        case 'plan.repo': {
          // a repository the plan uses (read or changed), by URL: each devpod links its own
          // checkout of it into the plan's folder (src/repos.mjs); removed: no longer
          if (!d.url) break;
          const key = repoKey(d.url);
          if (d.removed) delete plan.repos[key];
          // found: a clone made behind ATF's back, taken in (src/planrepos.mjs), at: where
          else plan.repos[key] = { url: d.url, name: d.name ?? key.split('/').pop(), why: d.why ?? null, by: ev.actor?.id ?? null, ...personOf(ev), ts: ev.ts, ...(d.found ? { found: true, at: d.at ?? null } : {}) };
          break;
        }
        case 'plan.left': {
          // a person left the shared plan (src/leave.mjs); back: joined again
          const who = typeof d.person === 'string' ? d.person.toLowerCase() : null;
          if (!who) break;
          if (d.back) delete plan.left[who];
          else plan.left[who] = { ts: ev.ts, seq: ev.seq };
          break;
        }
        case 'plan.invited': {
          // someone asked to join the shared plan (src/invite.mjs); joined: taken up; withdrawn: taken back
          const who = typeof d.email === 'string' ? d.email.toLowerCase() : null;
          if (!who) break;
          if (d.withdrawn) delete plan.invites[who];
          else if (d.joined) plan.invites[who] && (plan.invites[who].joined = ev.ts);
          else plan.invites[who] = { ts: ev.ts, seq: ev.seq, by: ev.actor?.person ?? null, note: d.note ?? null, joined: null };
          break;
        }
        case 'plan.shared':
          // a private plan made shared (src/share.mjs): what came before is its beginning
          plan.shared = { ts: ev.ts, seq: ev.seq, actor: ev.actor?.id ?? null, ...personOf(ev), kind: d.kind ?? null };
          break;
        case 'plan.conflict':
          // shown to everyone involved until one of them settles it; ATF picks no winner
          if (d.id && !plan.conflicts?.[d.id]) (plan.conflicts ??= {})[d.id] = { id: d.id, item: d.item ?? null, events: d.events ?? [], persons: d.persons ?? [], beside: d.beside ?? null, what: d.what ?? null, seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, status: 'open', note: null };
          break;
        case 'plan.conflict_resolved': {
          const c = plan.conflicts?.[d.id];
          if (c) Object.assign(c, { status: 'resolved', resolved_by: ev.actor?.id ?? null, ...personOf(ev), resolved_at: ev.ts, note: d.message ?? null });
          break;
        }
        case 'plan.file': {
          // a file a coordinator or agent wrote outside the code: every version, with who wrote it
          if (!d.path || (!d.sha && !d.withheld)) break;
          plan.files ??= {};
          const f = (plan.files[d.path] ??= { path: d.path, rel: d.rel ?? null, versions: [] });
          f.versions.push({ seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, ...personOf(ev), sha: d.sha ?? null, size: d.size ?? null, stored: d.stored !== false, ...(d.withheld ? { withheld: d.withheld } : {}), tool: d.tool ?? null });
          break;
        }
        case 'plan.usage':
          if (d.actor && d.models && typeof d.models === 'object') plan.usage.push({ seq: ev.seq, ts: ev.ts, actor: d.actor, role: d.role ?? null, task: d.task ?? null, step: d.step ?? null, from: d.from ?? null, to: d.to ?? null, models: d.models, person: ev.actor?.person ?? null });
          break;
        case 'plan.session':
          // each coordinator's own (one with a focus resumes its own session); the plan's:
          // its coordinator's without a focus
          if (d.ref) {
            const ses = { kind: d.kind ?? null, ref: d.ref, actor: d.actor ?? ev.actor?.id ?? null, ts: ev.ts, ...(d.focus ? { focus: d.focus } : {}) };
            (plan.sessions ??= {})[ses.actor ?? ''] = ses;
            if (!d.focus) plan.session = ses;
            // a coordinator started on a task: known by its focus (and person) from its start
            else if (ses.actor) {
              const a = (plan.actors[ses.actor] ??= { id: ses.actor, first_seen: ev.ts, last_seen: null });
              a.role ??= 'coordinator';
              a.focus ??= d.focus;
              if (ev.actor?.person) a.person ??= ev.actor.person;
            }
          }
          break;
        case 'plan.review':
          // one submitted review (a batch of approvals / change requests / notes)
          plan.reviews.push({ seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, summary: d.summary ?? '', items: d.items ?? [] });
          break;
        case 'plan.status':
          if (PLAN_STATUSES.includes(d.status)) {
            plan.status = d.status;
            plan.status_message = d.message ?? null;
          }
          break;
      }
      continue;
    }

    if (!ev.type.startsWith('task.')) continue; // x.* and future types: ignore
    const id = ev.task;
    if (ev.type === 'task.created') {
      if (plan.tasks[id]) {
        plan.warnings.push(`seq ${ev.seq}: duplicate task.created for ${id}`);
        continue;
      }
      plan.tasks[id] = Object.assign(newTask(id, ev), pick(d, TASK_FIELDS));
      if (d.assignee) plan.tasks[id].assignee = d.assignee;
      // `human` is the writer's person (docs/team-plans.md): whose human it is, kept beside it
      if (d.assignee === HUMAN) plan.tasks[id].assignee_person = ev.actor?.person ?? null;
      if (d.reviewer === HUMAN) plan.tasks[id].reviewer_person = ev.actor?.person ?? null;
      plan.tasks[id].holder = holderAtCreation(plan, d, ev);
      plan.order.push(id);
      continue;
    }
    const t = plan.tasks[id];
    if (!t) {
      plan.warnings.push(`seq ${ev.seq}: ${ev.type} for unknown task ${id}`);
      continue;
    }
    t.updated_at = ev.ts;
    const entry = { seq: ev.seq, ts: ev.ts, actor: ev.actor?.id ?? null, ...personOf(ev), ...relayOf(d) };

    switch (ev.type) {
      case 'task.held': {
        // given or taken (a person's act); {seen: true}: its former holder saw it was taken
        if (d.seen) {
          t.taken = null;
          break;
        }
        const from = t.holder;
        t.holder = typeof d.holder === 'string' && d.holder.includes('@') ? d.holder.toLowerCase() : null;
        const by = ev.actor?.person ?? null;
        // taken from someone (not given away by them): theirs to know
        t.taken = from && from !== t.holder && by !== from ? { from, by, ts: ev.ts, seq: ev.seq } : null;
        t.history.push({ ...entry, type: 'held', holder: t.holder, from, ...(d.with ? { with: d.with } : {}) });
        break;
      }
      case 'task.updated':
        Object.assign(t, pick(d, TASK_FIELDS));
        if ('reviewer' in d) t.reviewer_person = d.reviewer === HUMAN ? (ev.actor?.person ?? null) : null;
        // someone else changed it (the human's own tasks show it: more information came)
        if (entry.actor !== HUMAN) t.edited = { ts: ev.ts, actor: entry.actor };
        // a person's change (a shared plan: news for the task's person when it is someone else)
        else if (entry.person) (t.edited_by ??= {})[entry.person] = ev.ts;
        break;
      case 'task.assigned':
        t.assignee = d.assignee ?? null;
        t.assignee_person = t.assignee === HUMAN ? (ev.actor?.person ?? null) : null;
        // a person's own task (a plan-level one taken up, given): theirs to hold too
        if (typeof t.assignee === 'string' && t.assignee.includes('@')) t.holder = t.assignee.toLowerCase();
        else if (t.team && !t.assignee) t.holder = null;
        t.history.push({ ...entry, type: 'assigned', assignee: t.assignee });
        break;
      case 'task.status': {
        if (!TASK_STATUSES.includes(d.status)) break;
        const from = t.status;
        t.status = d.status;
        if (d.status === 'in_progress' && !t.started_at) t.started_at = ev.ts;
        if (TERMINAL.has(d.status)) t.finished_at = ev.ts;
        else t.finished_at = null;
        if (d.status === 'done') t.percent = 100;
        if (d.status === 'todo') t.percent = null;
        if (d.message) t.last_message = d.message;
        if (d.status === 'done' && d.message) t.result = d.message;
        else if (from === 'done') t.result = null; // reopened / sent back: no longer the result
        // `fresh`: the next attempt starts from a clean agent (one-shot, cleared on start)
        if (d.fresh) t.fresh_next = true;
        else if (d.status === 'in_progress') t.fresh_next = false;
        // `on`: tasks this one is blocked on (a dependency discovered mid-task)
        t.blocked_on = d.status === 'blocked' && Array.isArray(d.on) ? d.on : [];
        t.blocked_seq = d.status === 'blocked' ? ev.seq : null;
        t.blocked_for = d.status === 'blocked' && !t.blocked_on.length ? (d.for === 'human' ? 'human' : 'coordinator') : null;
        t.blocked_person = t.blocked_for === 'human' ? (ev.actor?.person ?? null) : null; // whose human: the asker's person
        // the coordinator's view on a question it escalates to the human (§13.4)
        t.recommend = d.status === 'blocked' && d.recommend ? d.recommend : null;
        t.history.push({ ...entry, type: 'status', from, to: d.status, message: d.message ?? null, ...(d.changes ? { changes: true } : {}), ...(d.status === 'blocked' ? { blocked: t.blocked_on.length ? 'tasks' : t.blocked_for } : {}) });
        // "request changes": back to the owner with feedback (status todo, data.changes)
        if (d.changes) {
          t.feedback.push({ round: t.feedback.length + 1, ...entry, message: d.message ?? '' });
          t.changes_requested = true;
        } else if (['review', 'done', 'cancelled', 'failed'].includes(d.status)) t.changes_requested = false;
        // attempts: changes start a new one; work and endings are recorded on the current one
        const att = t.attempts[t.attempts.length - 1];
        if (d.changes) {
          if (!att.ended && !att.started_at) Object.assign(att, { by: entry.actor, instructions: d.message ?? null, seq: ev.seq, ts: ev.ts }); // never worked on: same attempt, new instructions
          else {
            if (!att.ended) att.ended = { status: from, message: null, ts: ev.ts, actor: entry.actor, stopped: true }; // sent back while still open
            t.attempts.push({ n: att.n + 1, seq: ev.seq, ts: ev.ts, by: entry.actor, instructions: d.message ?? null, actors: [], started_at: null, ended: null });
          }
        } else if (d.status === 'in_progress') {
          att.started_at ??= ev.ts;
          if (entry.actor && !att.actors.includes(entry.actor)) att.actors.push(entry.actor);
          att.ended = null; // back to work (e.g. after review without changes, or a reopen)
        } else if (['review', 'done', 'failed', 'cancelled'].includes(d.status)) att.ended = { status: d.status, message: d.message ?? null, ts: ev.ts, actor: entry.actor };
        break;
      }
      case 'task.steps': {
        // the parts of the task's work (`atf steps`): a new list keeps the state of steps
        // with the same title
        if (!Array.isArray(d.steps)) break;
        const before = new Map(t.steps.map((x) => [x.title, x]));
        t.steps = d.steps.map((title, i) => ({ n: i + 1, title: String(title), status: before.get(String(title))?.status ?? 'todo', ts: before.get(String(title))?.ts ?? null, actor: before.get(String(title))?.actor ?? null }));
        t.history.push({ ...entry, type: 'steps', message: `${t.steps.length} steps: ${t.steps.map((x) => x.title).join(' · ')}` });
        break;
      }
      case 'task.step': {
        const x = t.steps[Number(d.n) - 1];
        if (!x || !STEP_STATUSES.includes(d.status)) break;
        Object.assign(x, { status: d.status, ts: ev.ts, actor: entry.actor });
        const finished = t.steps.filter((y) => y.status === 'done' || y.status === 'skipped').length;
        // the task's percent follows its steps; its latest message names the step
        t.percent = Math.round((finished / t.steps.length) * 100);
        t.last_message = `step ${x.n}/${t.steps.length} ${d.status === 'in_progress' ? 'started' : d.status}: ${x.title}${d.message ? ` (${d.message})` : ''}`;
        t.history.push({ ...entry, type: 'step', step: x.n, status: d.status, message: t.last_message });
        break;
      }
      case 'task.progress':
        if (typeof d.percent === 'number') t.percent = Math.max(0, Math.min(100, d.percent));
        if (d.message) t.last_message = d.message;
        t.history.push({ ...entry, type: 'progress', percent: d.percent ?? null, message: d.message ?? null });
        break;
      case 'task.note':
        t.notes.push({ ...entry, kind: d.kind || 'info', message: d.message });
        if (d.kind === 'checkpoint') t.checkpoint = { ...entry, message: d.message };
        break;
      case 'task.workspace':
        // its directory (src/workspace.mjs): the folder's name, the branch, the repositories
        // by URL; where it is on a devpod is that devpod's own
        if (d.name && d.branch) t.workspace = { name: d.name, branch: d.branch, repos: d.repos ?? [], by: ev.actor?.id ?? null, ...personOf(ev), ts: ev.ts };
        break;
      case 'task.session': {
        // Opaque reference to an agent session that worked on this task (e.g. a pi
        // session file or a claude session id). ATF stores it; only launchers read it.
        if (!d.ref) break;
        const who = d.actor ?? ev.actor?.id ?? null;
        const ref = { kind: d.kind ?? null, ref: d.ref, ts: ev.ts, actor: who };
        if (who) t.sessions[who] = ref;
        t.session = ref;
        break;
      }
      case 'task.snapshot':
        // §15: the working tree of the project's repos when the task started (the first
        // time) and when it last left in_progress
        if ((d.phase === 'start' && !t.snapshots.start) || d.phase === 'end') t.snapshots[d.phase] = { seq: ev.seq, ts: ev.ts, repos: Array.isArray(d.repos) ? d.repos : [] };
        break;
      case 'task.artifact':
        t.artifacts.push({
          ...entry,
          kind: d.kind || 'other',
          ref: d.ref,
          description: d.description ?? null,
          // live artifacts (§14): watched while the task runs; runs recorded by a harness hook
          ...(d.live ? { live: true } : {}),
          ...Object.fromEntries(['cmd', 'cwd', 'exit', 'duration_ms', 'since', 'extra', 'git'].filter((k) => d[k] != null).map((k) => [k, d[k]])),
        });
        break;
    }
  }
  return plan;
}

/** Compute derived fields: readiness, children, counts, overall progress. */
export function derive(plan) {
  const tasks = plan.tasks;
  // what an earlier derive() added to the actors (foldMore): made again below
  for (const [id, a] of Object.entries(plan.actors)) {
    if (a.inferred) delete plan.actors[id];
    else if (a.role_inferred) delete a.role, delete a.role_inferred;
  }
  for (const t of Object.values(tasks)) (t.children = []), (t.followups = []), (t.linked_from = []);
  plan.fquestions ??= {};
  plan.forder ??= [];
  for (const q of Object.values(plan.fquestions)) q.linked_from = [];
  // links in both directions: each item lists who links to it ({rel, from})
  const itemOf = (id) => tasks[id] ?? plan.fquestions[id];
  for (const from of [...plan.order, ...plan.forder]) for (const l of itemOf(from).links ?? []) itemOf(l.to)?.linked_from.push({ rel: l.rel, from });
  for (const id of plan.order) if (tasks[id].origin && tasks[tasks[id].origin]) tasks[tasks[id].origin].followups.push(id);
  for (const id of plan.order) {
    const t = tasks[id];
    if (t.parent && tasks[t.parent]) tasks[t.parent].children.push(id);
  }
  // outline ids (T6.2 under T6): the plan's order is the outline, so lists read top to
  // bottom as the tree does (a subtask added later still comes right after its siblings)
  if (plan.outline_ids) {
    const out = [];
    const visit = (id) => {
      out.push(id);
      for (const c of tasks[id].children) visit(c);
    };
    for (const id of plan.order) if (!tasks[id].parent || !tasks[tasks[id].parent]) visit(id);
    if (out.length === plan.order.length) plan.order = out;
  }
  // Ancestry + ownership. Assigning a parent task hands its whole subtree (a "work
  // package") to that actor: descendants without their own assignee inherit `owner`.
  for (const t of Object.values(tasks)) {
    t.path = [];
    for (let p = t.parent, guard = 0; p && tasks[p] && guard < 32; p = tasks[p].parent, guard++) t.path.unshift(p);
    t.depth = t.path.length;
    t.owner = t.assignee ?? [...t.path].reverse().map((id) => tasks[id].assignee).find(Boolean) ?? null;
    const from = t.assignee ? t : [...t.path].reverse().map((id) => tasks[id]).find((x) => x.assignee);
    t.owner_person = t.owner === HUMAN ? (from?.assignee_person ?? null) : null;
  }

  // Parent tasks are containers: their status/percent roll up from children.
  const leafPct = (t) => (t.status === 'done' ? 100 : t.status === 'cancelled' ? null : t.percent ?? 0);
  const rollup = (t) => {
    if (!t.children.length) return leafPct(t);
    const vals = t.children.map((c) => rollup(tasks[c])).filter((v) => v !== null);
    t.rollup_percent = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    // a child blocked `--on` other tasks is waiting, not stuck on a question (same for a
    // sub-package whose blocked rollup only comes from such waits)
    const kids = t.children.map((c) => {
      const k = tasks[c];
      return k.children.length ? { status: k.rollup_status, waiting: !!k.rollup_waiting } : { status: k.status, waiting: k.status === 'blocked' && k.blocked_on.length > 0 };
    });
    t.children_status = rollupStatus(kids);
    t.rollup_status = t.children_status;
    // a parent with acceptance criteria of its own keeps its promise: once its children are
    // done it is reviewed against them (written as its own status, see parentTransitions)
    if (keepsCriteria(t, plan) && t.children_status === 'done' && t.status !== 'done') t.rollup_status = 'review';
    t.rollup_waiting = t.rollup_status === 'blocked' && !kids.some((k) => k.status === 'blocked' && !k.waiting);
    return t.rollup_percent;
  };
  for (const t of Object.values(tasks)) {
    delete t.children_status;
    delete t.rollup_status;
    delete t.rollup_percent;
    delete t.rollup_waiting;
  }
  for (const id of plan.order) if (!tasks[id].parent || !tasks[tasks[id].parent]) rollup(tasks[id]);

  // Counts and overall progress are over leaf tasks (units of work).
  const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
  let leaves = 0;
  let doneLeaves = 0;
  for (const id of plan.order) {
    const t = tasks[id];
    if (t.children.length) continue;
    counts[t.status] = (counts[t.status] || 0) + 1;
    if (t.status !== 'cancelled') {
      leaves++;
      if (t.status === 'done') doneLeaves++;
    }
  }
  const eff = (t) => t.rollup_status ?? t.status;
  const unfinished = (d) => !tasks[d] || eff(tasks[d]) !== 'done';
  const within = (d, a) => {
    for (let x = tasks[d]; x; x = x.parent ? tasks[x.parent] : null) if (x.id === a) return true;
    return false;
  };
  for (const t of Object.values(tasks)) {
    // its own dependencies, and its ancestors' (a part of T2 waits on what T2 waits on):
    // `waiting_via`, the inherited ones, each with the ancestor whose dependency it is
    const own = (t.deps || []).filter(unfinished);
    const via = {};
    for (let a = t.parent ? tasks[t.parent] : null; a; a = a.parent ? tasks[a.parent] : null)
      for (const d of a.deps || []) if (!own.includes(d) && !(d in via) && unfinished(d) && !within(d, a.id)) via[d] = a.id;
    t.waiting_on = [...own, ...Object.keys(via)];
    t.waiting_via = via;
    t.ready = t.status === 'todo' && t.waiting_on.length === 0 && t.children.length === 0;
  }
  // a task blocked on a plan question (`block --on Q4`) can go on once it is answered (or dropped)
  const resolved = (d) => (tasks[d] ? eff(tasks[d]) === 'done' : plan.fquestions[d] ? plan.fquestions[d].status !== 'open' : false);
  for (const t of Object.values(tasks)) {
    t.can_resume = t.status === 'blocked' && t.blocked_on.length > 0 && t.blocked_on.every(resolved);
    // a question-block is "answered" once someone other than the owner adds a note after
    // it; a block for the human only by the human
    t.answered =
      t.status === 'blocked' &&
      !t.blocked_on.length &&
      t.notes.some((n) => n.seq > (t.blocked_seq ?? Infinity) && n.actor && n.actor !== t.owner && n.kind !== 'checkpoint' && (t.blocked_for !== 'human' || (byHuman(n) && (!t.blocked_person || !n.person || n.person === t.blocked_person))));
    // the human's input not yet handled by the coordinator: notes by the human after the
    // coordinator last wrote on the task (v2: the human talks to the coordinator)
    const coordLast = Math.max(0, ...t.history.filter((h) => h.actor === plan.coordinator).map((h) => h.seq), ...t.notes.filter((n) => n.actor === plan.coordinator).map((n) => n.seq));
    t.human_input = t.notes.filter((n) => n.actor === HUMAN && n.seq > coordLast && n.kind !== 'checkpoint');
    // v2: a new agent instance starts fresh unless resuming is asked for
    t.resume_policy = t.resume ?? plan.resume ?? 'fresh';
  }
  // plan level: open questions for the human, and the human's input for the coordinator
  const planCoordLast = Math.max(0, ...plan.notes.filter((n) => n.actor === plan.coordinator).map((n) => n.seq));
  plan.human_input = plan.notes.filter((n) => n.actor === HUMAN && n.seq > planCoordLast && n.kind !== 'checkpoint' && n.kind !== 'seen');
  // 'seen': the human dismissed the coordinator's reply; it answers nothing and wakes nobody
  const answers = (n) => byHuman(n) && n.kind !== 'seen';
  // (a shared plan: a coordinator's question is for its own person, answered by them alone)
  const samePerson = (q, n) => !q.person || !n.person || q.person === n.person;
  // (a coordinator's question to its person is a Q item of its own, `own`: answered, dropped
  // or replaced like any; older ones were plan notes of kind question)
  plan.questions = [
    ...plan.notes.filter((n, i) => n.kind === 'question' && n.for === 'human' && !plan.notes.slice(i + 1).some((x) => answers(x) && samePerson(n, x))),
    ...plan.forder.map((id) => plan.fquestions[id]).filter((q) => q.own && q.status === 'open').map((q) => ({ question: q.id, seq: q.seq, ts: q.ts, actor: q.actor, ...(q.person ? { person: q.person } : {}), message: q.message })),
  ].sort((a, b) => a.seq - b.seq);
  // the coordinator's latest reply to the human (an answer, a result), until they say anything or dismiss it
  // (a shared plan: each person's coordinator's latest, for that person)
  plan.replies = [];
  for (const who of new Set(plan.notes.filter((n) => n.kind === 'reply').map((n) => n.person ?? null))) {
    const i = plan.notes.findLastIndex((n) => n.kind === 'reply' && (n.person ?? null) === who);
    if (!plan.notes.slice(i + 1).some((x) => byHuman(x) && samePerson(plan.notes[i], x))) plan.replies.push(plan.notes[i]);
  }
  plan.reply = plan.replies.at(-1) ?? null;
  plan.open_questions = plan.forder.filter((id) => plan.fquestions[id].status === 'open');
  // the plan's own open questions (not a coordinator's to its person): the plan is not
  // finished while one is open, its tasks all done or not
  plan.open_team_questions = plan.open_questions.filter((id) => !plan.fquestions[id].own);
  plan.counts = counts;
  // the tasks to do: leaves, the cancelled ones not counted (what progress is over); done of these
  plan.total = leaves;
  plan.progress = leaves ? doneLeaves / leaves : 0;
  const open = (t) => !TERMINAL.has(t.rollup_status ?? t.status);
  // Make sure assignees that never wrote an event (assigned by the coordinator) are listed.
  for (const id of plan.order) {
    const who = tasks[id].assignee;
    if (who && !plan.actors[who]) plan.actors[who] = { id: who, first_seen: null, last_seen: null, inferred: true };
  }
  for (const a of Object.values(plan.actors)) {
    a.tasks = plan.order.filter((id) => tasks[id].assignee === a.id && !tasks[id].children.length && open(tasks[id]));
    a.packages = plan.order.filter((id) => tasks[id].assignee === a.id && tasks[id].children.length);
    a.owned = plan.order.filter((id) => tasks[id].owner === a.id && !tasks[id].children.length);
    // no role written yet (e.g. assigned but not started): derive one for display
    if (!a.role) {
      const role = plan.coordinator === a.id ? 'coordinator' : isPersonId(a.id) ? 'human' : a.owned.length || a.packages.length || a.tasks.length ? 'subagent' : null;
      if (role) Object.assign(a, { role, role_inferred: true });
    }
  }
  return plan;
}

/**
 * What needs this actor right now (level-triggered, so it can't be missed):
 *  - for the owner: ready leaves, and blocked tasks whose `blocked_on` tasks are now done
 *  - for coordinators: ready tasks nobody owns (`dispatch`), tasks in review, blocked tasks
 *    that need its decision (blocked without `on` and not for the human), work waiting
 *    for an owner that has nothing in progress (`start`, `changes`, `unblocked`,
 *    `answered`: start a new agent instance), and the human's input on a task or on the
 *    plan (`human`; task null for the plan)
 * A shared plan, `person` given (the coordinator's person): only the tasks that person holds,
 * and only that person's words (docs/team-plans.md, One person holds a task).
 * Returns [{task, reason}] in plan order.
 */
export function attentionFor(plan, actorId, role, person = null, focus = undefined) {
  const out = [];
  const scoped = !!(plan.shared && person && role === 'coordinator');
  // a coordinator with a focus (a task, its implementation plan) handles that task's
  // subtree; one without, what is not another of its person's coordinators' focus
  if (focus === undefined) focus = plan.actors?.[actorId]?.focus ?? null;
  const elsewhere = role === 'coordinator' && !focus ? focusesOf(plan, person, actorId) : [];
  const inScope = (t) => (focus ? inFocus(plan, t.id, focus) : !elsewhere.some((f) => inFocus(plan, t.id, f)));
  const held = (t) => (!scoped || t.holder === person) && (role !== 'coordinator' || inScope(t));
  // the person's input this coordinator has not handled: their notes after its own last word
  const lastOwn = (list) => Math.max(0, ...list.filter((x) => x.actor === actorId).map((x) => x.seq));
  const theirs = (notes, after) => notes.filter((n) => n.actor === HUMAN && n.person === person && n.seq > after && n.kind !== 'checkpoint' && n.kind !== 'seen');
  const inputOf = (t) => (scoped ? theirs(t.notes, Math.max(lastOwn(t.notes), lastOwn(t.history))) : t.human_input ?? []);
  // v2: subagents exit when they finish or block. An owner with nothing in progress has no
  // running agent (as far as ATF can tell); its work waits for the coordinator to start one.
  const busy = new Set(plan.order.filter((id) => plan.tasks[id].status === 'in_progress' && !plan.tasks[id].children.length).map((id) => plan.tasks[id].owner));
  for (const id of plan.order) {
    const t = plan.tasks[id];
    if (!held(t) && t.owner !== actorId) continue; // another person's: their coordinator's
    if (t.children.length) {
      // a parent that keeps its criteria, in review once its children are done
      if (role === 'coordinator' && t.status === 'review' && (!t.reviewer || t.reviewer === 'coordinator' || t.reviewer === actorId)) out.push({ task: id, reason: 'review' });
      continue;
    }
    if (t.owner === actorId) {
      if (t.ready) out.push({ task: id, reason: t.changes_requested ? 'changes' : 'ready' });
      else if (t.can_resume) out.push({ task: id, reason: 'unblocked' });
      else if (t.answered) out.push({ task: id, reason: 'answered' });
    }
    if (role === 'coordinator') {
      // ready, nobody to do it (a plan-level task nobody took up is the team's: a person takes it up)
      if (t.ready && !t.owner && !t.team) out.push({ task: id, reason: 'dispatch' });
      // tasks that ask a specific reviewer (e.g. the human) are not the coordinator's to approve
      if (t.status === 'review' && (!t.reviewer || t.reviewer === 'coordinator' || t.reviewer === actorId)) out.push({ task: id, reason: 'review' });
      else if (t.status === 'blocked' && !t.blocked_on.length && !t.answered && t.blocked_for !== 'human') out.push({ task: id, reason: 'blocked' });
      // work for an owner that is not working: start a new agent instance for it
      // (`changes`: sent back after review; `unblocked`: its dependencies are done;
      // `answered`: its question was answered; `start`: ready, e.g. next in a package)
      // (after the human's input on the task is handled: that comes first, as `human`)
      // (not for the human's own tasks: nobody starts an agent for those)
      else if (t.owner && t.owner !== actorId && !isPersonId(t.owner) && !busy.has(t.owner) && !inputOf(t).length) {
        if (t.ready) out.push({ task: id, reason: t.changes_requested ? 'changes' : 'start' });
        else if (t.can_resume) out.push({ task: id, reason: 'unblocked' });
        else if (t.answered) out.push({ task: id, reason: 'answered' });
      }
    }
  }
  if (role === 'coordinator') {
    // the human's input (answers, change requests, remarks) on any task: the coordinator decides
    for (const id of plan.order) if (held(plan.tasks[id]) && inputOf(plan.tasks[id]).length) out.push({ task: id, reason: 'human' });
    // (the person's words on the plan: for their coordinator without a focus; one with a
    // focus is talked to on its task)
    if (!focus && (scoped ? theirs(plan.notes, lastOwn(plan.notes)) : plan.human_input ?? []).length) out.push({ task: null, reason: 'human' });
    // an agent's harness asks whether it may run something: the coordinator allows, denies or passes it to the human
    for (const p of pendingPermissions(plan)) if (p.for === 'coordinator' && (!p.task || held(plan.tasks[p.task] ?? {}))) out.push({ task: p.task, reason: 'permission', permission: p.id });
    // its questions to its person, answered or dropped since it last wrote anything (answered
    // by a note: that note is the person's input above)
    const seen = plan.actors?.[actorId]?.last_seen ?? '';
    for (const id of plan.forder ?? []) {
      const q = plan.fquestions[id];
      if (q.own && q.actor === actorId && q.answer && !q.answer.note && q.answer.ts > seen) out.push({ task: null, reason: q.status, question: q.id });
    }
  }
  return out;
}

// a request nobody answered for this long is taken for gone (its agent ended without saying so)
export const PERMISSION_MAX_MS = 6 * 3600_000;
/** The permission requests still open (src/permissions.mjs), oldest first. */
export function pendingPermissions(plan, now = Date.now()) {
  return Object.values(plan.permissions ?? {}).filter((p) => p.status === 'pending' && now - Date.parse(p.ts) < PERMISSION_MAX_MS);
}

/**
 * Inside task `focus`'s subtree: the task itself or one of its parts, at any depth
 * (docs/team-plans.md, A coordinator's focus).
 */
/**
 * A task taken or given, with its parts nobody holds (docs/team-plans.md, Who holds it): its
 * holder shapes and runs all of it. Parts someone else holds stay theirs (`others`: [id,
 * holder]); finished ones are left as they are. Given to nobody: the task alone.
 */
export function holdWithParts(st, tid, holder, data = {}) {
  const below = st.order.filter((id) => (st.tasks[id].path ?? []).includes(tid) && !TERMINAL.has(st.tasks[id].status));
  const parts = holder ? below.filter((id) => !st.tasks[id].holder) : [];
  const others = holder ? below.filter((id) => st.tasks[id].holder && st.tasks[id].holder !== holder).map((id) => [id, st.tasks[id].holder]) : [];
  return {
    events: [{ type: 'task.held', task: tid, data: { holder, ...data } }, ...parts.map((id) => ({ type: 'task.held', task: id, data: { holder, ...data, with: tid } }))],
    parts,
    others,
  };
}
/** "with T4.1, T4.2; T4.3 stays Lea's": what taking a task did to its parts, in words ('' : nothing). */
export function partsSaid({ parts, others }, name = (x) => x.split('@')[0]) {
  const bits = [];
  if (parts.length) bits.push(`with ${parts.length > 4 ? `its ${parts.length} parts nobody held` : parts.join(', ')}`);
  for (const [id, who] of others) bits.push(`${id} stays ${name(who)}'s`);
  return bits.length ? ` (${bits.join('; ')})` : '';
}
export function inFocus(plan, id, focus) {
  for (let t = plan.tasks[id]; t; t = t.parent ? plan.tasks[t.parent] : null) if (t.id === focus) return true;
  return false;
}

/**
 * The open focus tasks of a person's coordinators (in a private plan: all of them), but
 * `except`'s: what a coordinator without a focus leaves to them.
 */
export function focusesOf(plan, person = null, except = null) {
  return Object.values(plan.actors ?? {})
    .filter((a) => a.role === 'coordinator' && a.focus && a.id !== except && (!plan.shared || !person || a.person === person))
    .map((a) => a.focus)
    .filter((f) => plan.tasks[f] && !TERMINAL.has(plan.tasks[f].status));
}

/**
 * What in this plan needs a decision (as opposed to an agent's own work): tasks in
 * review, question-blocks (blocked without `on`), failed tasks, open plan questions for
 * the human. Each item says `for` whom: 'human' or 'coordinator' (or a named reviewer).
 * Oldest first. Harness-specific signals (e.g. stalled agents) are added by frontends. A
 * plan whose tasks are all finished is not an item: its coordinator asks whether to close
 * it, and the human sees which plans are done (allFinished).
 */
/** Every task of an active plan finished (done, failed, cancelled), none in review, no team question open. */
export function allFinished(plan) {
  const leaves = plan.order.filter((id) => !plan.tasks[id].children.length);
  return plan.status === 'active' && leaves.length > 0 && leaves.every((id) => TERMINAL.has(plan.tasks[id].status)) && !plan.order.some((id) => plan.tasks[id].status === 'review') && !plan.open_team_questions?.length;
}

/** What a conflict is, in a sentence: Needs you's, and the Plans workspace's Team section. */
export function conflictSaid(c) {
  const names = c.persons.map((p) => String(p).split('@')[0]).join(' and ');
  return c.what === 'created-twice'
    ? `${c.item} was added by ${names} at the same time (out of sync), with the same id: only the first is shown, the other is in atf validate. Add the missing one again, then Settled`
    : c.beside
      ? `${c.item} was saved by ${names} at the same time and could not be merged: one version is in it, the other beside it in ${c.beside}. Keep what is right (delete the other, or merge them), then Settled`
      : c.persons.length > 1
        ? `${c.item} was changed by ${names} at the same time (out of sync): check it is as it should be`
        : `${c.item} was changed on two devpods${c.persons[0] ? ` of ${String(c.persons[0]).split('@')[0]}` : ''} at the same time (out of sync): check it is as it should be`;
}

export function driverInbox(plan) {
  // `for`: who acts on the item. Frontends show the human's items as "needs you", and the
  // coordinator's too when no coordinator is running (else they would wait unseen).
  const items = [];
  if (plan.status === 'paused') return items; // set aside by the human: nothing needs anyone
  const since = (t, status) => [...t.history].reverse().find((h) => h.type === 'status' && h.to === status)?.ts ?? t.updated_at;
  for (const id of plan.order) {
    const t = plan.tasks[id];
    if (t.children.length && t.status !== 'review') continue; // a parent: only its own review
    if (t.status === 'review') {
      const human = !!t.reviewer && t.reviewer !== 'coordinator';
      items.push({ kind: human ? 'your-review' : 'review', for: t.reviewer === HUMAN ? 'human' : human ? t.reviewer : 'coordinator', ...(t.reviewer === HUMAN && t.reviewer_person ? { person: t.reviewer_person } : {}), task: id, ts: since(t, 'review'), actor: t.owner, message: t.last_message, reviewer: t.reviewer });
    } else if (t.status === 'blocked' && !t.blocked_on.length && !t.answered) items.push({ kind: 'question', for: t.blocked_for ?? 'coordinator', ...(t.blocked_for === 'human' && t.blocked_person ? { person: t.blocked_person } : {}), task: id, ts: since(t, 'blocked'), actor: t.owner, message: t.last_message });
    else if (t.status === 'failed') items.push({ kind: 'failed', for: 'coordinator', task: id, ts: since(t, 'failed'), actor: t.owner, message: t.last_message });
  }
  for (const p of pendingPermissions(plan)) items.push({ kind: 'permission', for: p.for, ...(p.for === 'human' && p.person ? { person: p.person } : {}), task: p.task, ts: p.ts, actor: p.actor, message: p.text, permission: p.id, intention: p.intention, session: p.session ?? null });
  for (const q of plan.questions ?? []) items.push({ kind: 'coordinator-question', for: 'human', ...(q.person ? { person: q.person } : {}), task: null, ...(q.question ? { question: q.question } : {}), ts: q.ts, actor: q.actor, message: q.message });
  // plan questions for someone (nobody's: the team's, listed with the plan, not here)
  for (const id of plan.open_questions ?? []) {
    const q = plan.fquestions[id];
    if (q.for && !q.own) items.push({ kind: 'plan-question', for: q.for, task: null, question: id, ts: q.history.findLast((h) => h.type === 'for')?.ts ?? q.ts, actor: q.actor, message: q.message });
  }
  // a conflict: for each person involved, until one of them settles it
  for (const c of Object.values(plan.conflicts ?? {}))
    if (c.status === 'open')
      for (const person of c.persons)
        items.push({ kind: 'conflict', for: person, task: plan.tasks[c.item] ? c.item : null, conflict: c.id, ts: c.ts, actor: null, message: conflictSaid(c) });
  for (const r of plan.replies ?? []) items.push({ kind: 'plan-reply', for: 'human', ...(r.person ? { person: r.person } : {}), task: null, ts: r.ts, actor: r.actor, message: r.message });
  return items.sort((a, b) => (a.ts || '').localeCompare(b.ts || ''));
}

/**
 * The human's own tasks (assigned to `human`, or to `me`: their email): things they do
 * (tell a team, request access), not questions. Open leaves, in plan order, each with the
 * tasks that wait on it. Frontends list them apart from what needs the human now
 * (driverInbox), and notify once.
 */
export function humanTasks(plan, me = null) {
  // yours: for `human` written by you (or before people were recorded), or for your email
  return personTasks(plan).filter((it) => (it.owner === HUMAN && (!me || !it.person || it.person === me)) || (me && it.owner === me)).map(({ owner, ...it }) => it);
}

/**
 * Every person's open tasks (owned by `human` or by an email), in plan order: as humanTasks,
 * each with its `owner` and, when known, its `person` (whose they are). The whole plan's
 * view (atf-web's lens) lists other people's too.
 */
export function personTasks(plan) {
  const items = [];
  for (const id of plan.order) {
    const t = plan.tasks[id];
    const person = t.owner === HUMAN ? t.owner_person ?? null : typeof t.owner === 'string' && t.owner.includes('@') ? t.owner : null;
    if (t.children.length || !(t.owner === HUMAN || person) || TERMINAL.has(t.status) || t.status === 'review') continue;
    const waiting = plan.order.filter((x) => plan.tasks[x].waiting_on?.includes(id) || (plan.tasks[x].status === 'blocked' && plan.tasks[x].blocked_on.includes(id)));
    const since = [...t.history].reverse().find((h) => h.type === 'assigned')?.ts ?? t.created_at;
    // what others added since (more information, asked for or not): its description or
    // criteria changed, a note, an artifact; `changed` is when the latest came
    // others: an agent or coordinator, or another person (a shared plan: each writes as `human`)
    const other = (x) => x.actor !== HUMAN || !!(person && x.person && x.person !== person);
    const notes = t.notes.filter((n) => other(n) && !['seen', 'checkpoint'].includes(n.kind));
    const byOthers = Object.entries(t.edited_by ?? {}).filter(([who]) => person && who !== person).map(([, ts]) => ts);
    const later = [t.edited?.ts, ...byOthers, notes.at(-1)?.ts, t.artifacts.filter(other).at(-1)?.ts].filter((x) => x && x > since);
    const changed = later.sort().pop() ?? null;
    items.push({ kind: 'your-task', for: 'human', owner: t.owner, ...(person ? { person } : {}), task: id, ts: since, changed, actor: t.created_by, message: t.description || t.title, waiting, notes: notes.slice(-5).map((n) => ({ ts: n.ts, actor: n.actor, message: n.message })) });
  }
  return items;
}

/** Compact per-plan summary for overviews. */
export function planSummary(plan) {
  const leaves = plan.order.map((id) => plan.tasks[id]).filter((t) => !t.children.length);
  const owners = new Set(leaves.filter((t) => !TERMINAL.has(t.status) && t.owner).map((t) => t.owner));
  return {
    id: plan.id,
    title: plan.title,
    status: plan.status,
    progress: plan.progress,
    counts: plan.counts,
    total: plan.total,
    agents: [...owners],
    ready_unowned: leaves.filter((t) => t.ready && !t.owner).length,
    inbox: driverInbox(plan).length,
    updated_at: plan.updated_at,
  };
}

/**
 * Should the next agent for this task resume an earlier session or start fresh?
 * Policies: 'fresh' (the default: a new instance with a focused prompt; the checkpoint,
 * feedback and history carry the state), 'auto' (resume the session of a task that was
 * already worked on, fresh for one never started), 'resume' (always resume if a session
 * exists). Without a session reference the answer is always fresh.
 * Pure and harness-independent: launchers decide *how* to resume.
 */
export function launchPlan(plan, taskId, actorId = null) {
  const t = plan.tasks[taskId];
  if (!t) return null;
  const policy = t.fresh_next ? 'fresh' : t.resume_policy ?? t.resume ?? plan.resume ?? 'fresh';
  const session = (actorId && t.sessions[actorId]) || t.session || null;
  const worked = !!t.started_at;
  let mode = 'fresh';
  let reason = 'task not started yet';
  if (policy === 'fresh') reason = 'policy: fresh';
  else if (!session) reason = worked ? 'no session reference recorded; continue from checkpoint/notes' : reason;
  else if (policy === 'resume' || worked) (mode = 'resume'), (reason = policy === 'resume' ? 'policy: resume' : 'task was already worked on');
  return { mode, session: mode === 'resume' ? session : null, checkpoint: t.checkpoint, policy, reason, worked };
}

/**
 * May `actor` ({id, role}) decide on a review of task `t` (approve it, request changes,
 * reopen it)? A named reviewer decides alone ('human' = the actor "human", or any actor
 * with role human);
 * otherwise the coordinator, or the human. Returns null if allowed, else the reason.
 */
export function reviewRefusal(t, actor) {
  const named = t.reviewer && t.reviewer !== 'coordinator' ? t.reviewer : null;
  if (named) {
    if (actor.id === named || (named === 'human' && actor.role === 'human')) return null;
    return `${t.id} is reviewed by ${named}${named === 'human' ? ' (on the board, or `atf feedback approve|change … --as human`)' : ''}, not by ${actor.id}`;
  }
  if (actor.role === 'coordinator' || actor.role === 'human') return null;
  return `only the coordinator (or the human) reviews ${t.id}`;
}

/**
 * Role of an actor whose role was not given explicitly (no --role / $ATF_ROLE):
 * the plan's recorded coordinator is 'coordinator'; otherwise the role the actor used
 * in earlier events; otherwise 'agent'. Returns {role, source}.
 */
export function inferRole(plan, actorId) {
  if (actorId === HUMAN) return { role: 'human', source: 'the human (actor "human")' };
  if (plan?.coordinator && plan.coordinator === actorId) return { role: 'coordinator', source: 'recorded as this plan\'s coordinator' };
  const known = plan?.actors?.[actorId];
  const prev = known && !known.role_inferred ? known.role : null; // only roles the actor itself wrote
  if (prev && prev !== 'agent') return { role: prev, source: 'role used in earlier events of this plan' };
  return { role: 'agent', source: 'default (not the plan\'s coordinator, no ATF_ROLE)' };
}

/**
 * A parent with acceptance criteria of its own, in a plan that has parent reviews
 * (`parent_review`, set by `atf plan new`; older plans keep parents as containers):
 * reviewed against its criteria when its children are done.
 */
export const keepsCriteria = (t, plan) => !!plan?.parent_review && t.children.length > 0 && t.acceptance.length > 0;

/**
 * The status events a write implies for parents that keep their criteria (§5.2): `review`
 * when the last child is done, back to `todo` when a child (or a new one) is open again.
 * Written in the same transaction as the change that caused them (store.transact).
 */
export function parentTransitions(plan) {
  const out = [];
  for (const id of plan.order) {
    const t = plan.tasks[id];
    if (!keepsCriteria(t, plan)) continue;
    const childrenDone = t.children_status === 'done';
    if (childrenDone && !['review', 'done'].includes(t.status))
      out.push({ type: 'task.status', task: id, data: { status: 'review', auto: 'children-done', message: 'its subtasks are done: review it against its own acceptance criteria' } });
    else if (!childrenDone && ['review', 'done'].includes(t.status) && t.children_status !== 'cancelled')
      out.push({ type: 'task.status', task: id, data: { status: 'todo', auto: 'children-open', message: 'a subtask is open again' } });
  }
  return out;
}

/**
 * Status of a parent task derived from its children's (effective) statuses. Items are
 * statuses or {status, waiting}; `waiting` marks a child blocked on other tasks
 * (`block --on`) rather than on a question. Such a child counts as work in progress;
 * the parent is blocked only by a question-block, or when everything still open in it
 * is waiting.
 */
export function rollupStatus(items) {
  const xs = items.map((x) => (typeof x === 'string' ? { status: x, waiting: false } : x));
  const ss = xs.map((x) => x.status);
  if (!ss.length) return 'todo';
  if (ss.every((s) => s === 'cancelled')) return 'cancelled';
  if (ss.every((s) => s === 'done' || s === 'cancelled')) return 'done';
  if (ss.includes('failed')) return 'failed';
  if (xs.some((x) => x.status === 'blocked' && !x.waiting)) return 'blocked';
  const open = xs.filter((x) => !TERMINAL.has(x.status));
  if (open.length && open.every((x) => x.status === 'blocked')) return 'blocked'; // all of it waits
  if (ss.includes('blocked')) return 'in_progress'; // some of it waits, the rest goes on
  if (ss.every((s) => s === 'todo')) return 'todo';
  if (ss.every((s) => TERMINAL.has(s) || s === 'review')) return 'review';
  return 'in_progress';
}

/** Detect dependency cycles; returns array of cycles (each an array of ids). */
export function findCycles(plan) {
  const cycles = [];
  const state = {};
  const stack = [];
  const visit = (id) => {
    state[id] = 1;
    stack.push(id);
    for (const d of plan.tasks[id]?.deps || []) {
      if (!plan.tasks[d]) continue;
      if (state[d] === 1) cycles.push(stack.slice(stack.indexOf(d)).concat(d));
      else if (!state[d]) visit(d);
    }
    stack.pop();
    state[id] = 2;
  };
  for (const id of plan.order) if (!state[id]) visit(id);
  return cycles;
}

/**
 * Everything a human needs to act on one request (§13.5), from the plan alone: the
 * question with who originally asked and the coordinator's recommendation, or the
 * submitted review with its acceptance criteria, notes and artifacts. `taskId` null: the
 * plan's open questions. Frontends add harness data (e.g. changed lines from git).
 */
export function brief(plan, taskId = null) {
  if (!taskId)
    return { kind: 'plan', plan: plan.id, title: plan.title, goal: plan.goal ?? null, docs: plan.documents ?? plan.docs ?? [], questions: (plan.questions ?? []).map((q) => ({ ...(q.question ? { id: q.question } : {}), ts: q.ts, actor: q.actor, message: q.message })), finished: allFinished(plan), checkpoint: plan.checkpoint?.message ?? null };
  // a plan question (Q2): the question, who asked it, its links
  const fq = plan.fquestions?.[taskId];
  if (fq) return { kind: 'plan-question', for: fq.for, plan: plan.id, id: fq.id, status: fq.status, question: { for: fq.for, message: fq.message, asked_by: fq.actor, ts: fq.ts }, answer: fq.answer, links: fq.links, linked_from: fq.linked_from ?? [] };
  const t = plan.tasks[taskId];
  if (!t) return null;
  const item = driverInbox(plan).find((i) => i.task === taskId) ?? null;
  const lastTo = (status) => [...t.history].reverse().find((h) => h.type === 'status' && h.to === status) ?? null;
  const out = {
    kind: item?.kind ?? 'task',
    for: item?.for ?? null,
    plan: plan.id,
    task: { id: t.id, title: t.title, status: t.status, owner: t.owner ?? null, reviewer: t.reviewer ?? null, path: t.path.map((id) => plan.tasks[id]?.title ?? id), description: t.description ?? null, acceptance: t.acceptance ?? [] },
    artifacts: t.artifacts ?? [],
  };
  if (t.status === 'blocked' && !t.blocked_on.length) {
    const b = lastTo('blocked');
    // escalated by the coordinator: the question as the agent first asked it
    const orig = b?.actor === plan.coordinator ? [...t.history].reverse().find((h) => h.type === 'status' && h.to === 'blocked' && h.seq < b.seq && h.actor !== plan.coordinator) : null;
    out.question = { for: t.blocked_for, message: b?.message ?? t.last_message ?? null, asked_by: b?.actor ?? null, ts: b?.ts ?? null, recommend: t.recommend ?? null, original: orig ? { actor: orig.actor, message: orig.message, ts: orig.ts } : null };
  }
  if (t.status === 'review') {
    const r = lastTo('review');
    const started = lastTo('in_progress')?.seq ?? 0;
    out.review = {
      submitted: r ? { actor: r.actor, message: r.message, ts: r.ts } : null,
      notes: t.notes.filter((n) => n.seq > started && n.actor === r?.actor && n.kind !== 'checkpoint').slice(-3).map((n) => ({ kind: n.kind, message: n.message })),
      assessment: [...t.notes].reverse().find((n) => n.seq > (r?.seq ?? 0) && n.actor === plan.coordinator)?.message ?? null,
      round: t.feedback.length + 1,
    };
  }
  if (t.status === 'failed') out.failure = { message: lastTo('failed')?.message ?? t.last_message ?? null, actor: lastTo('failed')?.actor ?? null };
  // a task that asks nothing of anyone (frontends' task lists): where it stands
  if (!out.question && !out.review && !out.failure) {
    if (t.last_message) out.latest = { message: t.last_message, percent: t.status === 'in_progress' ? (t.percent ?? null) : null };
    if (t.checkpoint?.message && t.checkpoint.message !== t.last_message) out.checkpoint = { message: t.checkpoint.message, actor: t.checkpoint.actor ?? null };
  }
  return out;
}
