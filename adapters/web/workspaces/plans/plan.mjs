// Plans workspace: what it makes of a folded plan (docs/plans-workspace-design.md), without
// the page or the server: the index's row, the plan as the workspace reads it, outcomes,
// parts, the timeline and the search, sorting and filtering. Used by both parts; tested in test/atf.test.mjs.

export const OPEN = new Set(['active', 'paused']);
const ENDED = new Set(['done', 'failed', 'cancelled']);
// what is not the plan's work: runs (their logs are the live views'), shown elsewhere
const RUN_KINDS = new Set(['maven', 'tests', 'pipeline', 'build', 'deploy', 'wait', 'log']);

/**
 * A plan's row in the index: enough to compare plans at a glance. `forYou`: its items that
 * wait for the human (the server counts them: src/core.mjs driverInbox).
 */
export function indexRow(st, { root, project, forYou = 0, forYouNamed = 0, away = null }) {
  const c = st.counts ?? {};
  return {
    key: `${root}#${st.id}`,
    root,
    id: st.id,
    title: st.title,
    goal: st.goal ?? '',
    project,
    status: st.status,
    open: OPEN.has(st.status) && !away, // put away (src/away.mjs): with the closed ones, read-only
    away: away ? { at: away.at ?? null, freed: away.freed ?? null } : null,
    total: st.total ?? 0,
    done: c.done ?? 0,
    progress: st.progress ?? 0,
    working: c.in_progress ?? 0,
    blocked: c.blocked ?? 0,
    review: c.review ?? 0,
    forYou,
    forYouNamed, // of them addressed to you by name: what a muted plan counts
    shared: !!st.shared,
    coordinator: st.coordinator ?? null,
    created_at: st.created_at ?? null,
    updated_at: st.updated_at ?? null,
    seq: st.last_seq ?? 0,
    checkpoint: st.checkpoint ? { message: st.checkpoint.message, ts: st.checkpoint.ts } : null,
  };
}

/**
 * The plan as the document reads it: its own parts, and per task what was done and decided
 * (its description, acceptance, steps, notes, status changes, the artifacts that are not
 * runs). What drives agents (sessions, attempts, prompts) stays out. `said(c)`: a conflict
 * in a sentence (the server's: src/core.mjs conflictSaid, as Needs you says it).
 */
export function docPlan(st, { said = null } = {}) {
  const tasks = {};
  for (const id of st.order) {
    const t = st.tasks[id];
    tasks[id] = {
      id,
      title: t.title,
      description: t.description ?? '',
      acceptance: t.acceptance ?? [],
      status: t.status,
      rollup: t.rollup_status ?? null, // a parent's: what its parts' states come to
      parent: t.parent ?? null,
      children: t.children ?? [],
      depth: t.depth ?? 0,
      deps: t.deps ?? [],
      waiting_on: t.waiting_on ?? [],
      blocked_for: t.blocked_for ?? null,
      recommend: t.recommend ?? null,
      assignee: t.assignee ?? null,
      reviewer: t.reviewer ?? null,
      owner_person: t.owner_person ?? null,
      // a shared plan (docs/team-plans.md): whose `human` its question or review is, who holds it
      reviewer_person: t.reviewer_person ?? null,
      blocked_person: t.blocked_person ?? null,
      holder: t.holder ?? null,
      taken: t.taken ?? null,
      steps: (t.steps ?? []).map((s) => ({ n: s.n, title: s.title, status: s.status })),
      notes: (t.notes ?? []).filter((n) => n.kind !== 'seen').map(note),
      history: (t.history ?? []).filter((x) => x.type === 'status').map((x) => ({ seq: x.seq, ts: x.ts, actor: x.actor, ...(x.person ? { person: x.person } : {}), from: x.from, to: x.to, message: x.message ?? null, ...(x.blocked ? { blocked: x.blocked } : {}) })),
      artifacts: (t.artifacts ?? []).filter((a) => !a.live && !a.cmd && !RUN_KINDS.has(a.kind)).map((a) => ({ seq: a.seq, ts: a.ts, actor: a.actor, ...(a.person ? { person: a.person } : {}), kind: a.kind, ref: a.ref, description: a.description ?? null })),
      // (the Lanes: when it showed signs of work, when it changed hands)
      activity: [...(t.history ?? []).filter((x) => x.type === 'progress' || x.type === 'step' || x.type === 'steps'), ...(t.notes ?? []).filter((n) => n.kind !== 'seen'), ...(t.artifacts ?? [])].map((x) => x.ts).filter(Boolean).sort(),
      moves: (t.history ?? []).filter((x) => x.type === 'held' || x.type === 'assigned').map((x) => ({ ts: x.ts, type: x.type, to: x.type === 'held' ? x.holder ?? null : x.assignee ?? null, from: x.from ?? null, actor: x.actor, person: x.person ?? null })),
      changes_requested: !!t.changes_requested,
      created_at: t.created_at ?? null,
      started_at: t.started_at ?? null,
      finished_at: t.finished_at ?? null,
      updated_at: t.updated_at ?? null,
    };
  }
  return {
    id: st.id,
    title: st.title,
    goal: st.goal ?? '',
    description: st.description ?? '',
    status: st.status,
    status_message: st.status_message ?? null, // why it was paused or closed
    shared: !!st.shared, // with a team (docs/team-plans.md)
    coordinator: st.coordinator ?? null,
    created_by: st.created_by ?? null,
    created_at: st.created_at ?? null,
    updated_at: st.updated_at ?? null,
    seq: st.last_seq ?? 0,
    total: st.total ?? 0,
    progress: st.progress ?? 0,
    counts: st.counts ?? {},
    docs: st.documents ?? st.docs ?? [],
    // a shared plan's documents in its folder: how many versions, the last (who, when)
    docvers: Object.fromEntries(Object.entries(st.docvers ?? {}).map(([k, v]) => {
      const l = v.at(-1);
      return [k, { n: v.length, ts: l.ts, actor: l.actor ?? null, person: l.person ?? null, deleted: !!l.deleted }];
    })),
    // who wrote a plan document, for which task (src/writes.mjs, plan.doc_written)
    docwrites: Object.fromEntries(Object.entries(st.docwrites ?? {}).map(([k, v]) => [k, v.map((w) => ({ ts: w.ts, actor: w.actor, person: w.person ?? null, task: w.task ?? null }))])),
    // what agents wrote outside the code (src/writes.mjs, plan.file): who, when (no content)
    written: Object.values(st.files ?? {}).map((f) => ({ path: f.rel ?? f.path, abs: f.path, versions: f.versions.map((v) => ({ ts: v.ts, actor: v.actor, person: v.person ?? null })) })),
    // a coordinator's own questions to its person (not the team's: their conversation)
    asked: (st.forder ?? []).map((id) => st.fquestions?.[id]).filter((q) => q?.own).map((q) => ({ id: q.id, ts: q.ts, actor: q.actor, person: q.person ?? null, message: q.message, answer: q.answer ? { ts: q.answer.ts, actor: q.answer.actor, person: q.answer.person ?? null, message: q.answer.message } : null })),
    notes: (st.notes ?? []).filter((n) => n.kind !== 'seen').map(note),
    // the team's (docs/team-plans.md): plan questions (not a coordinator's own to its person:
    // their conversation), conflicts from writing out of sync
    questions: (st.forder ?? []).map((id) => st.fquestions?.[id]).filter((q) => q && !q.own).map((q) => ({
      id: q.id, seq: q.seq, ts: q.ts, actor: q.actor, person: q.person ?? null, message: q.message, for: q.for ?? null, links: q.links ?? [], status: q.status,
      answer: q.answer ? { seq: q.answer.seq, ts: q.answer.ts, actor: q.answer.actor, person: q.answer.person ?? null, message: q.answer.message } : null,
    })),
    conflicts: Object.values(st.conflicts ?? {}).map((c) => ({ id: c.id, item: c.item, persons: c.persons ?? [], what: c.what ?? null, said: said?.(c) ?? null, seq: c.seq ?? null, ts: c.ts, actor: c.actor, status: c.status })),
    order: st.order,
    tasks,
  };
}
const note = (n) => ({ seq: n.seq, ts: n.ts, actor: n.actor, ...(n.person ? { person: n.person } : {}), kind: n.kind || 'info', message: n.message, ...(n.for ? { for: n.for } : {}) });

/**
 * What a task came to, in its own words: an ended task's last message (done, failed,
 * cancelled), one in review's hand-in, a blocked one's question; else where it stands (its
 * last checkpoint note). {kind: 'done' | 'failed' | 'cancelled' | 'review' | 'blocked' | 'checkpoint', message, ts} or null.
 */
export function outcome(t) {
  const last = t.history.at(-1);
  if (last && last.to === t.status && ['done', 'failed', 'cancelled', 'review', 'blocked'].includes(t.status) && last.message) return { kind: t.status, message: last.message, ts: last.ts };
  const cp = t.notes.findLast((n) => n.kind === 'checkpoint');
  return cp && !ENDED.has(t.status) ? { kind: 'checkpoint', message: cp.message, ts: cp.ts } : null;
}

/** Tasks and notes changed after `seq` (what the human saw last): {tasks: Set, notes: Set of seq}. */
export function changedSince(doc, seq) {
  const tasks = new Set();
  const notes = new Set();
  if (seq == null) return { tasks, notes };
  for (const id of doc.order) {
    const t = doc.tasks[id];
    const marks = [...t.history, ...t.notes, ...t.artifacts].filter((x) => x.seq > seq);
    if (marks.length) tasks.add(id);
    for (const n of t.notes) if (n.seq > seq) notes.add(n.seq);
  }
  for (const n of doc.notes) if (n.seq > seq) notes.add(n.seq);
  return { tasks, notes };
}

/** The index's rows that `q` finds (every word in title, project, goal or id) and `show` keeps ('open' | 'closed' | 'all'). */
export function filterRows(rows, q = '', show = 'open') {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (show === 'open' && !r.open) return false;
    if (show === 'closed' && r.open) return false;
    const hay = `${r.title} ${r.project} ${r.goal} ${r.id}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export const SORTS = {
  title: (r) => r.title.toLowerCase(),
  project: (r) => `${r.project.toLowerCase()} ${r.title.toLowerCase()}`,
  progress: (r) => r.progress,
  activity: (r) => r.updated_at ?? '',
  you: (r) => r.forYou,
  created: (r) => r.created_at ?? '',
};
/** Rows in the order of column `by` (`desc`: highest first); ties keep the order they had. */
export function sortRows(rows, by = 'activity', desc = true) {
  const f = SORTS[by] ?? SORTS.activity;
  return rows
    .map((r, i) => [r, i])
    .sort(([a, i], [b, j]) => {
      const x = f(a),
        y = f(b);
      return (x < y ? -1 : x > y ? 1 : 0) * (desc ? -1 : 1) || i - j;
    })
    .map(([r]) => r);
}

/**
 * The index's order kept while plans change: the keys in `prev` stay where they were, new
 * ones come at the end (sorted among themselves), gone ones go. Nothing moves on its own;
 * sorting again is the human's (a column's header). The keys, in that order.
 */
export function keepOrder(prev, rows, by, desc) {
  const at = new Map(rows.map((r) => [r.key, r]));
  const seen = new Set(prev);
  return [...prev.filter((k) => at.has(k)), ...sortRows(rows.filter((r) => !seen.has(r.key)), by, desc).map((r) => r.key)];
}

// ---------------------------------------------------------------- overview and timeline

const LEAF_STATES = { left: (s) => !['done', 'cancelled'].includes(s), done: (s) => s === 'done', working: (s) => s === 'in_progress', waiting: (s) => s === 'blocked' || s === 'review' };
/** A task's leaves (itself when it has no parts). */
function leavesOf(doc, id) {
  const t = doc.tasks[id];
  return t.children.length ? t.children.flatMap((c) => (doc.tasks[c] ? leavesOf(doc, c) : [])) : [id];
}
/**
 * Whether task `t` waits for you (`me`: your email, null when unknown): its question or review
 * is for `human` (on a shared plan the writer's person: yours only when that is you) or for your email.
 */
export function waitsForMe(t, me = null) {
  const mine = (whom, person) => (whom === 'human' ? !person || !me || person === me : !!me && whom === me);
  return (t.status === 'blocked' && mine(t.blocked_for, t.blocked_person)) || (t.status === 'review' && mine(t.reviewer, t.reviewer_person));
}
/**
 * What a part comes to: over its leaves, how many are done, at work, waiting (a question or a
 * review), waiting for you (`me`: your email); of how many (cancelled ones not counted).
 */
export function partStats(doc, id, me = null) {
  const out = { total: 0, done: 0, working: 0, waiting: 0, forYou: 0, failed: 0 };
  for (const l of leavesOf(doc, id)) {
    const t = doc.tasks[l];
    if (t.status === 'cancelled') continue;
    out.total++;
    if (t.status === 'done') out.done++;
    else if (t.status === 'in_progress') out.working++;
    else if (t.status === 'failed') out.failed++;
    else if (t.status === 'blocked' || t.status === 'review') {
      out.waiting++;
      if (waitsForMe(t, me)) out.forYou++;
    }
  }
  return out;
}
/**
 * The tasks a filter keeps: a leaf in that state ('all' | 'left' | 'working' | 'waiting' |
 * 'done'), or (a shared plan) held by you (`mine`, `me`: your email) or by nobody yet and not
 * ended (`nobody`: open to take); and the parts above it.
 */
export function keepTasks(doc, filter = 'all', me = null) {
  const keep = new Set();
  const want = filter === 'mine' ? (s, t) => !!me && t.holder === me : filter === 'nobody' ? (s, t) => !t.holder && !['done', 'cancelled', 'failed'].includes(s) : LEAF_STATES[filter];
  for (const id of doc.order) {
    const t = doc.tasks[id];
    if (t.children.length) continue;
    if (want && !want(t.status, t)) continue;
    for (let x = id; x; x = doc.tasks[x]?.parent) keep.add(x);
  }
  return keep;
}

/**
 * A shared plan's open team items, for its Team section: plan questions (for whom; nobody's
 * yet), conflicts, tasks taken over from you. `mine`: for you to act on. Yours first, then
 * newest first. [{kind: 'question' | 'conflict' | 'taken', id, task, text, whose, persons, by, ts, actor, person, mine}]
 */
export function teamItems(doc, me = null) {
  const out = [];
  const isMe = (x, person) => (x === 'human' ? !!me && (!person || person === me) : !!me && x === me);
  for (const q of doc.questions ?? [])
    if (q.status === 'open') out.push({ kind: 'question', id: q.id, task: null, text: q.message, whose: q.for, ts: q.ts, actor: q.actor, person: q.person, mine: isMe(q.for, q.person) });
  for (const c of doc.conflicts ?? [])
    if (c.status === 'open') out.push({ kind: 'conflict', id: c.id, task: doc.tasks[c.item] ? c.item : null, text: c.said ?? c.what ?? 'changed at once, out of sync', persons: c.persons, ts: c.ts, actor: c.actor, person: null, mine: !!me && c.persons.includes(me) });
  for (const id of doc.order) {
    const k = doc.tasks[id].taken;
    if (k && me && k.from === me) out.push({ kind: 'taken', id, task: id, text: doc.tasks[id].title, by: k.by, ts: k.ts, actor: null, person: null, mine: true });
  }
  return out.sort((a, b) => b.mine - a.mine || String(b.ts ?? '').localeCompare(String(a.ts ?? '')));
}

/**
 * What happened in the plan, as a reader wants it (not the raw log: no steps, no progress
 * beats): tasks started, handed in, waiting, done, failed, cancelled (with their words);
 * decisions, questions, warnings, checkpoints and other notes, the plan's and its tasks';
 * what tasks left (commits, branches, links). Newest first: {seq, ts, task, kind, text, actor, person, ref?}.
 */
export function timeline(doc) {
  const out = [];
  const add = (x) => x.ts && out.push(x);
  // the team's: plan questions asked and answered (or dropped), conflicts
  for (const q of doc.questions ?? []) {
    add({ seq: q.seq, ts: q.ts, task: null, kind: 'question', text: `${q.id}: ${q.message}`, actor: q.actor, person: q.person });
    if (q.answer) add({ seq: q.answer.seq, ts: q.answer.ts, task: null, kind: q.status === 'dropped' ? 'dropped' : 'answered', text: `${q.id}: ${q.answer.message}`, actor: q.answer.actor, person: q.answer.person });
  }
  for (const c of doc.conflicts ?? []) if (c.seq != null) add({ seq: c.seq, ts: c.ts, task: /^T\d/.test(c.item ?? '') ? c.item : null, kind: 'conflict', text: `${c.id}: ${c.said ?? c.what ?? 'changed at once, out of sync'}`, actor: c.actor, person: null });
  for (const n of doc.notes) add({ seq: n.seq, ts: n.ts, task: null, kind: n.kind, text: n.message, actor: n.actor, person: n.person ?? null });
  for (const id of doc.order) {
    const t = doc.tasks[id];
    for (const h of t.history) {
      const kind = { in_progress: h.from === 'todo' || h.from == null ? 'started' : 'resumed', review: 'review', blocked: 'blocked', done: 'done', failed: 'failed', cancelled: 'cancelled' }[h.to];
      if (kind && !(kind === 'resumed' && !h.message)) add({ seq: h.seq, ts: h.ts, task: id, kind, text: h.message ?? '', actor: h.actor, person: h.person ?? null });
    }
    for (const n of t.notes) add({ seq: n.seq, ts: n.ts, task: id, kind: n.kind, text: n.message, actor: n.actor, person: n.person ?? null });
    for (const a of t.artifacts) add({ seq: a.seq, ts: a.ts, task: id, kind: a.kind, text: a.description ?? '', ref: a.ref, actor: a.actor, person: a.person ?? null });
  }
  return out.sort((a, b) => b.ts.localeCompare(a.ts) || b.seq - a.seq);
}

/** A stretch at work with nothing written to the plan longer than this is quiet (Lanes). */
export const QUIET_MS = 30 * 60_000;
const LANE_STATES = { todo: 'waiting', in_progress: 'working', blocked: 'blocked', review: 'review' };

/**
 * Where the time went (the Lanes, docs/plans-workspace-design.md): per task its time in each
 * state, from the status changes in its history: waiting to start (`todo`), working
 * (`in_progress`), blocked (on whom: `human`, `coordinator`, `tasks`), in review (whose:
 * `human` or `agent`); quiet stretches while working (nothing written to the plan for
 * `quietMs`: progress, steps, notes, artifacts); when it changed hands. Open stretches end at
 * `now` (a closed plan's: when it closed). Parents span their parts. Plus the plan's totals per
 * state and the tasks that took longest in each. Time in ms since the epoch.
 */
export function lanes(doc, now = Date.now(), quietMs = QUIET_MS) {
  const ms = (ts) => (ts ? Date.parse(ts) : NaN);
  const ok = Number.isFinite;
  const open = OPEN.has(doc.status);
  // a closed plan ends when it was last written to, not now
  let last = ms(doc.created_at);
  for (const id of doc.order) for (const h of doc.tasks[id].history) if (ok(ms(h.ts))) last = ok(last) ? Math.max(last, ms(h.ts)) : ms(h.ts);
  const end = open ? now : Math.max(ok(ms(doc.updated_at)) ? ms(doc.updated_at) : 0, ok(last) ? last : 0) || now;
  let start = ms(doc.created_at);
  const rows = {};
  const totals = { waiting: 0, working: 0, quiet: 0, 'blocked-human': 0, 'blocked-coordinator': 0, 'blocked-tasks': 0, 'review-human': 0, 'review-agent': 0 };
  for (const id of doc.order) {
    const t = doc.tasks[id];
    if (t.children.length) continue;
    const created = ok(ms(t.created_at)) ? ms(t.created_at) : ok(ms(t.history[0]?.ts)) ? ms(t.history[0].ts) : ms(doc.created_at);
    if (!ok(created)) continue;
    if (!ok(start) || created < start) start = created;
    const segs = [];
    let cur = { state: 'todo', from: created, who: null, by: null, person: null };
    let endMark = null;
    const close = (to) => {
      if (LANE_STATES[cur.state] && to >= cur.from) segs.push({ ...cur, state: LANE_STATES[cur.state], to });
    };
    for (const h of [...t.history].sort((a, b) => a.seq - b.seq)) {
      const at = ms(h.ts);
      if (!ok(at)) continue;
      close(at);
      cur = { state: h.to, from: at, who: h.to === 'blocked' ? h.blocked ?? null : h.to === 'review' ? (t.reviewer === 'human' ? 'human' : 'agent') : null, by: h.actor ?? null, person: h.person ?? null };
      endMark = ENDED.has(h.to) ? { state: h.to, at, by: h.actor ?? null, person: h.person ?? null } : null;
    }
    if (!endMark) close(Math.max(end, cur.from));
    if (segs.length && !endMark) segs[segs.length - 1].open = true;
    const acts = t.activity.map(ms).filter(ok);
    // quiet: at work with nothing written for longer than quietMs (to now, if still at work)
    const quiet = [];
    for (const g of segs.filter((x) => x.state === 'working')) {
      let prev = g.from;
      for (const a of [...acts.filter((x) => x > g.from && x < g.to), g.to]) {
        if (a - prev > quietMs) quiet.push({ from: prev, to: a, open: a === g.to && !!g.open });
        prev = a;
      }
    }
    const sum = (f) => segs.filter(f).reduce((n, x) => n + (x.to - x.from), 0);
    const firstStart = segs.find((x) => x.state === 'working')?.from ?? null;
    const st = {
      waiting: sum((x) => x.state === 'waiting' && (firstStart == null || x.from < firstStart)),
      working: sum((x) => x.state === 'working'),
      blocked: sum((x) => x.state === 'blocked'),
      review: sum((x) => x.state === 'review'),
      quiet: quiet.reduce((n, x) => Math.max(n, x.to - x.from), 0),
      blockedOn: { human: sum((x) => x.state === 'blocked' && x.who === 'human'), coordinator: sum((x) => x.state === 'blocked' && (x.who ?? 'coordinator') === 'coordinator'), tasks: sum((x) => x.state === 'blocked' && x.who === 'tasks') },
      quietAll: quiet.reduce((n, x) => n + (x.to - x.from), 0),
      stretches: segs.filter((x) => x.state === 'working').length, // started, then resumed
      sentBack: t.history.filter((h) => h.from === 'review' && (h.to === 'in_progress' || h.to === 'todo')).length,
      writes: acts.length,
      age: (endMark?.at ?? Math.max(end, created)) - created, // added to its end, or to now
      lead: endMark ? endMark.at - created : null,
      cycle: endMark && firstStart != null ? endMark.at - firstStart : null,
      started: firstStart != null,
    };
    for (const x of segs) {
      const k = x.state === 'blocked' ? `blocked-${x.who ?? 'coordinator'}` : x.state === 'review' ? `review-${x.who}` : x.state;
      totals[k] = (totals[k] ?? 0) + (x.to - x.from);
    }
    totals.quiet += quiet.reduce((n, x) => n + (x.to - x.from), 0);
    rows[id] = { id, from: created, to: endMark?.at ?? end, segs, end: endMark, quiet, activity: acts, moves: t.moves.map((m) => ({ ...m, at: ms(m.ts) })).filter((m, i, all) => ok(m.at) && (m.type === 'held' || all.slice(0, i).some((x) => x.type === 'assigned'))), stats: st };
  }
  // parents: from their first part's start to their last's end
  for (const id of [...doc.order].reverse()) {
    const t = doc.tasks[id];
    if (!t.children.length) continue;
    const kids = t.children.map((c) => rows[c]).filter(Boolean);
    if (kids.length) rows[id] = { id, group: true, from: Math.min(...kids.map((k) => k.from)), to: Math.max(...kids.map((k) => k.to)), open: kids.some((k) => !k.end) };
  }
  const leaves = Object.values(rows).filter((r) => !r.group);
  const top = (f, n = 3) => leaves.map((r) => ({ id: r.id, ms: f(r) })).filter((x) => x.ms > 0).sort((a, b) => b.ms - a.ms).slice(0, n);
  return {
    start: ok(start) ? start : end,
    end,
    open,
    rows,
    totals,
    top: {
      working: top((r) => r.stats.working),
      blocked: top((r) => r.stats.blocked),
      review: top((r) => r.stats.review),
      quiet: top((r) => r.stats.quiet),
      waiting: top((r) => r.stats.waiting),
    },
  };
}

/** A duration as people say it: 40 s, 12 min, 3 h 05, 2 d 4 h. */
export function span(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${String(m % 60).padStart(2, '0')}`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/**
 * What a search looks for: its words and "quoted phrases", in lower case (any case matches).
 * `a "b c" d` -> ['a', 'b c', 'd'].
 */
export function terms(q) {
  const out = [];
  for (const m of String(q ?? '').matchAll(/"([^"]*)"?|(\S+)/g)) {
    const t = (m[1] ?? m[2]).toLowerCase().replace(/\s+/g, ' ').trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}
const hasAll = (ts) => (s) => {
  const x = String(s).toLowerCase().replace(/\s+/g, ' ');
  return ts.every((w) => x.includes(w));
};
// ---------------------------------------------------------------- the plan's full-text search
// Everything in a plan's folder (.atf/plans/<id>/) and the documents it lists, by where it
// is: its log (every event), its documents, the files its agents wrote (recorded, each
// version), its scratch folder, its runs' output. The server finds the files (rg when
// installed), these say what matches and where.

/** The sources, in the order shown, and their names. */
export const SOURCES = { log: 'Plan log', docs: 'Documents', written: 'Written files', scratch: 'Scratch', runs: 'Run output' };
/** What a file of the plan's folder is (`rel`: its path in the folder), or null: not searched (the plan's state, locks, live views' state). */
export function sourceOf(rel) {
  const r = String(rel).split(/[\\/]/).join('/');
  if (r === 'events.jsonl') return 'log';
  if (r.startsWith('docs/')) return 'docs';
  if (r.startsWith('files/')) return 'written';
  if (r.startsWith('scratch/')) return 'scratch';
  if (r.startsWith('live/runs/') && !r.endsWith('.baseline.json')) return 'runs';
  return null;
}
/** A run's output file (live/runs/<task>-<ms>-<kind>.log): {task, ts, kind}, or null. */
export function runOf(name) {
  const m = String(name).match(/^(.+)-(\d{12,})-([^/]+?)\.(?:log|txt|out)$/);
  return m ? { task: m[1], ts: new Date(Number(m[2])).toISOString(), kind: m[3] } : null;
}

/** The words of `ts` (a phrase's words one by one). */
export const wordsOf = (ts) => [...new Set(ts.flatMap((t) => t.split(' ')))];
/** Does a file match: every term in its text or its name (`label`: the path shown). */
export const fileMatches = (text, label, ts) => ts.length > 0 && hasAll(ts)(`${label}\n${text}`);

/**
 * The lines of a file that hold a word of the search (1-based, cut to about `width`
 * characters around it), at most `max`; `total`: how many there are.
 * {lines: [{line, text}], total}.
 */
export function lineHits(text, ts, { max = 20, width = 240 } = {}) {
  const ws = wordsOf(ts);
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let total = 0;
  lines.forEach((l, i) => {
    const x = l.toLowerCase();
    if (!ws.some((w) => x.includes(w))) return;
    total++;
    if (out.length < max) out.push({ line: i + 1, text: cut(l.trim(), ws, width) });
  });
  return { lines: out, total };
}

/** An event's words: the strings in its data (any depth), its task, who wrote it. */
export function eventStrings(ev) {
  const out = [];
  const walk = (v) => {
    if (typeof v === 'string') v.trim() && out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(ev.data);
  return out;
}
/**
 * The plan's log searched (events.jsonl's text): the events that hold every term (in their
 * data's words, task or writer), newest first, at most `max`; `total`: how many.
 * (its type is not searched: every event has one). Per event its words that hold the most terms. {events: [{seq, ts, type, task, actor, person, text, line}], total}.
 */
export function logHits(text, ts, { max = 500, width = 320 } = {}) {
  if (!ts.length) return { events: [], total: 0 };
  const ws = wordsOf(ts);
  const has = hasAll(ts);
  const lines = String(text).split('\n');
  const out = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i];
    const low = raw.toLowerCase();
    if (!raw || !ws.every((w) => low.includes(w))) continue; // what cannot hold them all (JSON's escapes aside)
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    const strs = eventStrings(ev);
    if (!has([ev.task ?? '', ev.actor?.id ?? '', ...strs].join('\n'))) continue;
    total++;
    if (out.length >= max) continue;
    let best = strs[0] ?? '';
    let n = -1;
    for (const s of strs) {
      const x = s.toLowerCase();
      const k = ws.filter((w) => x.includes(w)).length;
      if (k > n) (n = k), (best = s);
    }
    out.push({ seq: ev.seq ?? null, ts: ev.ts ?? null, type: ev.type ?? '', task: ev.task ?? null, actor: ev.actor?.id ?? null, person: ev.actor?.person ?? null, text: cut(best.replace(/\s+/g, ' ').trim(), ws, width), line: i + 1 });
  }
  return { events: out, total };
}
function cut(s, ts, width) {
  if (s.length <= width) return s;
  const x = s.toLowerCase();
  const at = Math.min(...ts.map((w) => x.indexOf(w)).filter((i) => i >= 0), s.length);
  const from = Math.max(0, Math.min(at - Math.floor(width / 3), s.length - width));
  return `${from > 0 ? '…' : ''}${s.slice(from, from + width)}${from + width < s.length ? '…' : ''}`;
}

// ---- the Documents view (docs/plans-workspace-design.md): every document of a plan, with
// the tasks that wrote or changed it, attached it, or named it in what they said

export const DOC_EXT = 'md|markdown|txt|adoc|asciidoc|rst|org|html?|pdf|docx?|odt|pptx?|xlsx?|csv|drawio|svg|puml|mmd';
const PATH_RE = new RegExp(`(?:^|[\\s\`'"(\\[<])((?:~|\\.{1,2})?(?:/?[\\w.@+-]+/)*[\\w@+-][\\w.@+-]*\\.(?:${DOC_EXT}))(?=$|[\\s\`'")\\]>,;:!?]|\\.(?:\\s|$))`, 'gi');

/** Where something was said in the plan: its text, the task it belongs to (or null), who and when, what it is. */
export function sayings(doc) {
  const out = [];
  const HOW = { review: 'hand-in', done: 'done', failed: 'failure', cancelled: 'cancelled', blocked: 'question' };
  for (const id of doc.order) {
    const t = doc.tasks[id];
    for (const h of t.history) if (h.message) out.push({ text: h.message, task: id, ts: h.ts, actor: h.actor, person: h.person ?? null, what: HOW[h.to] ?? 'status' });
    for (const n of t.notes) out.push({ text: n.message, task: id, ts: n.ts, actor: n.actor, person: n.person ?? null, what: n.kind === 'decision' ? 'decision' : n.kind === 'checkpoint' ? 'checkpoint' : 'note' });
    for (const a of t.artifacts) if (a.description) out.push({ text: a.description, task: id, ts: a.ts, actor: a.actor, person: a.person ?? null, what: 'artifact' });
  }
  const PLAN = { reply: 'coordinator reply', checkpoint: 'checkpoint', decision: 'decision' };
  for (const n of doc.notes) out.push({ text: n.message, task: null, ts: n.ts, actor: n.actor, person: n.person ?? null, what: PLAN[n.kind] ?? 'plan note' });
  for (const q of [...(doc.questions ?? []), ...(doc.asked ?? [])]) {
    out.push({ text: q.message, task: null, ts: q.ts, actor: q.actor, person: q.person ?? null, what: `question ${q.id}`, q: q.id });
    if (q.answer) out.push({ text: q.answer.message, task: null, ts: q.answer.ts, actor: q.answer.actor, person: q.answer.person ?? null, what: `answer to ${q.id}`, q: q.id });
  }
  return out.filter((x) => x.text);
}

/** The paths of documents named in what was said (as written: relative, ./, ~/ or absolute), each once. */
export function mentionedPaths(doc) {
  const seen = new Set();
  for (const s of sayings(doc)) for (const m of String(s.text).matchAll(PATH_RE)) seen.add(m[1].replace(/^\.\//, ''));
  return [...seen];
}

/**
 * The task an actor worked on at `ts`: the one leaf assigned to it, or of several the one it
 * worked on then (started before, not finished before). null: a coordinator, a person.
 */
export function taskOfActor(doc, actor, ts) {
  if (!actor) return null;
  const mine = doc.order.map((id) => doc.tasks[id]).filter((t) => !t.children.length && t.assignee === actor);
  if (mine.length <= 1) return mine[0]?.id ?? null;
  const at = mine.filter((t) => (!t.started_at || t.started_at <= ts) && (!t.finished_at || t.finished_at >= ts));
  return (at.length ? at : mine).at(-1).id;
}

/**
 * Every document of the plan, newest change first: {path, name, group: plan | written |
 * mentioned, listed, folder, files: the server's {path: {mtime, size}} (what exists), last:
 * {ts, actor, person}, versions (a shared plan's), by: [{task, how: created | changed |
 * attached | mentioned, what?, ts, actor, person}]}. `files[p]`: the file as found on disk
 * (null: not there); a mentioned path that is no file of the project is left out.
 */
export function documents(doc, files = {}) {
  const folder = `.atf/plans/${doc.id}/docs/`;
  const map = new Map();
  const add = (path, group) => {
    if (!map.has(path)) map.set(path, { path, name: path.startsWith(folder) ? path.slice(folder.length) : path, group, listed: false, folder: path.startsWith(folder), file: files[path] ?? null, versions: 0, by: [], last: null });
    return map.get(path);
  };
  for (const d of doc.docs ?? []) add(d, 'plan').listed = !d.startsWith(folder);
  for (const w of doc.written ?? []) {
    const e = add(w.path, map.has(w.path) ? map.get(w.path).group : 'written');
    w.versions.forEach((v, i) => e.by.push({ task: taskOfActor(doc, v.actor, v.ts), how: i ? 'changed' : 'created', ts: v.ts, actor: v.actor, person: v.person }));
  }
  for (const [p, ws] of Object.entries(doc.docwrites ?? {})) {
    const e = map.get(p) ?? add(p, 'plan');
    ws.forEach((w, i) => e.by.push({ task: w.task ?? taskOfActor(doc, w.actor, w.ts), how: i || e.by.length ? 'changed' : 'created', ts: w.ts, actor: w.actor, person: w.person }));
  }
  for (const [name, v] of Object.entries(doc.docvers ?? {})) {
    const e = map.get(folder + name);
    if (e) e.versions = v.n;
  }
  // attached (atf artifact T3 docs/x.md): by its path
  const known = () => [...map.values()];
  const find = (ref) => {
    const r = String(ref).replace(/^\.\//, '');
    return map.get(r) ?? known().find((e) => e.name === r || e.path.endsWith('/' + r) || (files[r]?.as && e.path === files[r].as)) ?? null;
  };
  for (const id of doc.order)
    for (const a of doc.tasks[id].artifacts)
      if (a.kind === 'file' && new RegExp(`\\.(?:${DOC_EXT})$`, 'i').test(a.ref)) {
        const e = find(a.ref) ?? (files[a.ref]?.as ? map.get(files[a.ref].as) ?? Object.assign(add(files[a.ref].as, 'mentioned'), { file: files[a.ref] }) : null);
        if (e) e.by.push({ task: id, how: 'attached', ts: a.ts, actor: a.actor, person: a.person ?? null });
      }
  // named in what was said: by path, by its name in the folder, by a file name only one document has
  const base = (p) => p.split('/').pop();
  const bases = new Map();
  for (const e of known()) bases.set(base(e.path), bases.has(base(e.path)) ? null : e);
  for (const s of sayings(doc)) {
    const hits = new Set();
    for (const m of String(s.text).matchAll(PATH_RE)) {
      const r = m[1].replace(/^\.\//, '');
      let e = find(r) ?? (base(r).length >= 6 ? bases.get(base(r)) : null);
      if (!e && files[r]?.as) e = map.get(files[r].as) ?? Object.assign(add(files[r].as, 'mentioned'), { file: files[r] });
      if (e) hits.add(e);
    }
    for (const e of hits) e.by.push({ task: s.task, how: 'mentioned', what: s.what, ts: s.ts, actor: s.actor, person: s.person, ...(s.q ? { q: s.q } : {}) });
  }
  for (const e of map.values()) {
    e.file = files[e.path] ?? e.file;
    e.by.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    const w = e.by.filter((b) => b.how !== 'mentioned').at(-1);
    const mt = e.file?.mtime ? new Date(e.file.mtime).toISOString() : null;
    e.last = w && (!mt || w.ts >= mt) ? { ts: w.ts, actor: w.actor, person: w.person } : mt ? { ts: mt, actor: null, person: null } : e.by.at(-1) ? { ts: e.by.at(-1).ts, actor: null, person: null } : null;
  }
  const order = { plan: 0, written: 1, mentioned: 2 };
  return [...map.values()].sort((a, b) => order[a.group] - order[b.group] || String(b.last?.ts ?? '').localeCompare(String(a.last?.ts ?? '')) || a.name.localeCompare(b.name));
}

/**
 * The plan's tasks that every term of `ts` (terms()) matches: its id (T3: T3 and its parts
 * T3.1…, not T31), title, description, criteria, steps, who works on it or holds it
 * (`names(t)`: how people are named), what it came to. Best first: an id, then the title.
 * [{id, on: 'id' | 'title' | 'description' | 'criteria' | 'steps' | 'people' | 'outcome'}].
 */
export function findTasks(doc, ts, names = () => []) {
  if (!ts.length) return [];
  const idTerm = (w) => /^t\d+(\.\d+)*$/.test(w);
  const out = [];
  for (const id of doc.order) {
    const t = doc.tasks[id];
    const lid = id.toLowerCase();
    const parts = {
      title: t.title,
      description: t.description,
      criteria: (t.acceptance ?? []).map((a) => (typeof a === 'string' ? a : a.text ?? a.title ?? '')).join(' '),
      steps: (t.steps ?? []).map((s) => s.title).join(' '),
      people: names(t).filter(Boolean).join(' '),
      outcome: t.history?.at(-1)?.message ?? '',
    };
    const low = Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, String(v ?? '').toLowerCase().replace(/\s+/g, ' ')]));
    let byId = false;
    const ok = ts.every((w) => {
      if (idTerm(w)) return (lid === w || lid.startsWith(w + '.')) && (byId = true);
      return Object.values(low).some((x) => x.includes(w));
    });
    if (!ok) continue;
    const on = byId ? 'id' : ['title', 'description', 'criteria', 'steps', 'people', 'outcome'].find((k) => ts.some((w) => !idTerm(w) && low[k].includes(w)));
    out.push({ id, on });
  }
  const rank = { id: 0, title: 1, people: 2, description: 3, criteria: 4, steps: 5, outcome: 6 };
  return out.sort((a, b) => rank[a.on] - rank[b.on]);
}

/** What a document's filter matches: its path, and who did what to it (task ids and titles, people, where it was named). */
export function docText(d, doc, whoOf = (a) => a ?? '') {
  return [d.path, d.listed ? 'listed' : '', ...d.by.flatMap((b) => [b.task, b.task ? doc.tasks[b.task]?.title : '', whoOf(b.actor, b.person), b.what, b.how, b.q])].filter(Boolean).join(' ').toLowerCase();
}

// ---- Usage: the rows of the Usage view (pure, tested)

/** The unit a plan's costs are compared in: AI credits if any call has them, else dollars, else tokens (units never mixed). */
export const usageUnit = (total) => ((total?.credits || 0) + (total?.creditsEst || 0) > 0 ? 'credits' : total?.usd > 0 ? 'usd' : 'tokens');

/** A sum's value for a sort or share: cost (in `unit`), tokens, or model time (ms). */
export function usageValue(sum, by, unit) {
  if (!sum) return 0;
  if (by === 'time') return sum.ms || 0;
  if (by === 'tokens' || unit === 'tokens') return sum.tokens || 0;
  return unit === 'credits' ? (sum.credits || 0) + (sum.creditsEst || 0) : sum.usd || 0;
}

/** A sum less its parts' (numbers only): what is its own. */
const less = (sum, parts) => {
  if (!sum) return null;
  const out = {};
  for (const [k, v] of Object.entries(sum)) if (typeof v === 'number') out[k] = v - parts.reduce((a, x) => a + (x?.[k] || 0), 0);
  return out;
};

/** The sorts, in the order a key cycles them: the plan's order, then each value high→low and low→high. */
export const USAGE_SORTS = ['order', 'cost-desc', 'cost-asc', 'tokens-desc', 'tokens-asc', 'time-desc', 'time-asc'];

/**
 * The Usage view's rows (src/usage.mjs summarizeUsage's `U`, plan `p`): every task with usage
 * (its own agents' work or coordination about it) in a tree as the plan has it; siblings in
 * the plan's order or by a value (`sort` from USAGE_SORTS), never out of their parent; under a
 * task the coordination about it (not added to it; an open part: about itself only, its tasks'
 * under them); a part's tasks unless it is `folded`; a
 * task `open`: its steps ('-': outside them), each `open` as `${id}#${n}`: its models and
 * agents; then the task's models and agents. Last: coordination about no task, agents' calls
 * on no task. A model's row `open` (its key `${id}@${model}`, a step's `${id}#${n}@${model}`):
 * a price row under it, how its cost was worked out. [{kind: task|coord|step|model|price|agent|plan|loose, id, depth, sum, ...}]
 */
export function usageRows(U, p, { sort = 'order', open = new Set(), folded = new Set() } = {}) {
  const unit = usageUnit(U.total);
  const [by, dir] = sort === 'order' ? [null, null] : sort.split('-');
  const order = (xs, val) => (by ? [...xs].sort((a, b) => (dir === 'asc' ? 1 : -1) * (val(a) - val(b)) || 0) : xs);
  const has = (id) => !!(U.tasks[id] || U.coordination[id]);
  const kids = (id) => p.order.filter((k) => (p.tasks[k]?.parent ?? null) === id && has(k));
  const rows = [];
  // a model's row opens to how its cost was worked out (its key: `${where}@${model}`)
  const named = (map, depth, kind, id, where = id) => {
    const xs = Object.entries(map ?? {});
    for (const [name, sum] of order(xs.sort((a, b) => b[1].tokens - a[1].tokens), (x) => usageValue(x[1], by, unit))) {
      const key = kind === 'model' ? `${where}@${name}` : null;
      rows.push({ kind, id, name, depth, sum, ...(key ? { key, open: open.has(key) } : {}) });
      if (key && open.has(key)) rows.push({ kind: 'price', id, name, depth: depth + 1, sum });
    }
  };
  // coordination (about a task, the plan) and agents on no task: open to their models and agents
  // (key `${id}~c`, `~plan`, `~loose`; a part's added up from its tasks: without them, not opened)
  const apart = (kind, id, depth, sum) => {
    const key = kind === 'coord' ? `${id}~c` : `~${kind}`;
    const can = !!sum.models;
    rows.push({ kind, id, depth, sum, key, can, open: can && open.has(key) });
    if (!can || !open.has(key)) return;
    named(sum.models, depth + 1, 'model', id, key);
    named(sum.agents, depth + 1, 'agent', id);
  };
  const walk = (ids, depth) => {
    for (const id of order(ids, (k) => usageValue(U.tasks[k], by, unit))) {
      const s = U.tasks[id] ?? null;
      const parent = !!p.tasks[id]?.children?.length;
      rows.push({ kind: 'task', id, depth, sum: s, parent, open: parent ? !folded.has(id) : open.has(id) });
      // the coordination about it; an open part's: about the part itself (its tasks' show under them)
      const c = parent && !folded.has(id) ? less(U.coordination[id], p.tasks[id].children.map((k) => U.coordination[k])) : U.coordination[id];
      if (c?.calls > 0) apart('coord', id, depth, c);
      if (parent) {
        if (!folded.has(id)) walk(kids(id), depth + 1);
        continue;
      }
      if (!s || !open.has(id)) continue;
      const steps = Object.entries(s.steps ?? {}).sort((a, b) => (a[0] === '-' ? -1 : b[0] === '-' ? 1 : parseInt(a[0]) - parseInt(b[0]))); // '2..4': steps checked off together
      for (const [n, x] of order(steps, (q) => usageValue(q[1], by, unit))) {
        const k = `${id}#${n}`;
        rows.push({ kind: 'step', id, n, depth: depth + 1, sum: x, open: open.has(k) });
        if (!open.has(k)) continue;
        named(x.models, depth + 2, 'model', id, k);
        named(x.agents, depth + 2, 'agent', id);
      }
      named(s.models, depth + 1, 'model', id);
      named(s.agents, depth + 1, 'agent', id);
    }
  };
  walk(kids(null), 0);
  if (U.plan?.calls) apart('plan', null, 0, U.plan);
  if (U.loose?.calls) apart('loose', null, 0, U.loose);
  return { unit, by, dir, rows };
}

const BIN_SIZES = [15 * 60e3, 30 * 60e3, 3600e3, 2 * 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3, 2 * 86400e3, 7 * 86400e3];

/**
 * What a plan used over time (pure, tested): its usage points (summarizeUsage's `points`:
 * {from, to, coord, ...sums}) in bins of a round size (about `want` of them, aligned to the
 * hour, the day in local time), each point spread over the bins its [from, to] covers in
 * proportion (none long: all at `to`). The value: usageValue(…, by, unit). {size, start, end,
 * bins: [{t, work, coord}], total}; null without points.
 */
export function usageSeries(points, { by = 'cost', unit = 'tokens', want = 24, tz = new Date().getTimezoneOffset() * 60e3 } = {}) {
  const pts = (points ?? []).map((x) => ({ ...x, a: Date.parse(x.from ?? x.to), b: Date.parse(x.to ?? x.from) })).filter((x) => Number.isFinite(x.b));
  if (!pts.length) return null;
  const lo = Math.min(...pts.map((x) => Math.min(x.a, x.b)));
  const hi = Math.max(...pts.map((x) => x.b));
  const size = BIN_SIZES.find((s) => (hi - lo) / s <= want) ?? BIN_SIZES.at(-1);
  const floor = (t) => Math.floor((t - tz) / size) * size + tz; // local hours and days
  const start = floor(lo);
  const n = Math.floor((hi - start) / size) + 1;
  const bins = Array.from({ length: n }, (_, i) => ({ t: start + i * size, work: 0, coord: 0 }));
  let total = 0;
  for (const x of pts) {
    const v = usageValue(x, by, unit);
    if (!v) continue;
    total += v;
    const k = x.coord ? 'coord' : 'work';
    const a = Math.min(x.a, x.b);
    const len = x.b - a;
    if (len < 60e3) {
      bins[Math.min(n - 1, Math.floor((x.b - start) / size))][k] += v;
      continue;
    }
    for (let i = Math.floor((a - start) / size); i <= Math.min(n - 1, Math.floor((x.b - start) / size)); i++) {
      const b0 = start + i * size;
      const part = Math.max(0, Math.min(x.b, b0 + size) - Math.max(a, b0)) / len;
      bins[i][k] += v * part;
    }
  }
  return { size, start, end: start + n * size, bins, total };
}

/**
 * The plan's tasks as points of model time and cost (pure, tested): each task that did work
 * (a part's tasks, not the part) with its model time (ms, of the calls that said it) and its
 * value (cost in `unit`, or tokens); and the plan's rate (value per ms over them), the line
 * through the middle: above it, dear for its time; below, cheap. A task with no cost in
 * `unit` (priced in another, or a flat subscription): not a dot (it is not 0), counted in `other`.
 */
export function usageScatter(U, p, { unit = 'tokens' } = {}) {
  const dots = [];
  let other = 0;
  for (const id of p.order) {
    const s = U.tasks[id];
    if (!s || p.tasks[id]?.children?.length || !s.timed) continue;
    if (unit !== 'tokens' && !usageValue(s, 'cost', unit)) {
      other++;
      continue;
    }
    dots.push({ id, ms: s.ms, value: usageValue(s, 'cost', unit), tokens: s.tokens, calls: s.calls, timed: s.timed });
  }
  const ms = dots.reduce((a, d) => a + d.ms, 0);
  const value = dots.reduce((a, d) => a + d.value, 0);
  return { dots, rate: ms ? value / ms : 0, other };
}
