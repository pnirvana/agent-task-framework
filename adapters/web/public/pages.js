// The inspector's views: a task, a plan, a task's live view, a file, a diff. Each renders
// into the inspector's body from the page's state (ctx, from app.js) and keeps its own
// runtime state in view.rt (a draft being written, the live view's data, …).
import { h, ago, first, api, q, toast, docName, menu } from './util.js';
import { renderMarkdown, codeBlock, diffBlock, langOf, prose } from './viewer.js';

export const STATUS_ICON = { todo: '○', in_progress: '◐', blocked: '⊘', review: '◎', done: '●', failed: '✗', cancelled: '–' };
const RUN_STATE = { ok: ['✓', 'c-green'], failed: ['✗', 'c-red'], waiting: ['⧖', 'c-yellow'], running: ['⚙', 'c-cyan'], gone: ['–', 'dim'], unknown: ['·', ''] };
const runState = (x) => (x.active ? (x.waiting || x.approval ? RUN_STATE.waiting : RUN_STATE.running) : RUN_STATE[x.summary.state] || RUN_STATE.unknown);
export const runGlyph = (x) => runState(x)[0];
export const runClass = (x) => runState(x)[1];
const isMd = (f) => /\.(md|markdown|mdx)$/i.test(f);
const base = (p) => String(p).split('/').pop();

let ctx = null;
export const initPages = (c) => (ctx = c);

/** What a tab shows in its title: {label, icon, cls, tip}. */
export function tabTitle(t) {
  const p = ctx.planByKey(t.pk);
  switch (t.kind) {
    case 'task': {
      const task = p?.st?.tasks[t.task];
      return { label: `${t.task} ${task?.title ?? ''}`, icon: h('span', { class: `s-${task?.status}` }, STATUS_ICON[task?.status] ?? '○'), tip: `${t.task} ${task?.title ?? ''} · ${ctx.planTitle(p)}` };
    }
    case 'plan':
      return { label: ctx.planTitle(p) || t.plan, icon: '▣', tip: `plan ${ctx.planTitle(p)} · ${p?.project?.name ?? ''}` };
    case 'live':
      return { label: `${t.task} live`, icon: h('span', { class: 'c-cyan' }, '⚙'), tip: `live: ${t.task} ${p?.st?.tasks[t.task]?.title ?? ''}` };
    case 'file':
      return { label: base(t.path), icon: '📄', tip: t.path };
    case 'docvers':
      return { label: `${base(t.path)} versions`, icon: '🕘', tip: `the versions of ${t.path}` };
    case 'diff':
      return { label: t.file ? base(t.file) : `${t.task ?? 'plan'} changes`, icon: h('span', { class: 'c-green' }, '±'), tip: `changes: ${t.file ?? t.task ?? ctx.planTitle(p)}` };
    case 'term':
      return { label: t.name, icon: h('span', { class: `dot ${ctx.agentStatus(t.session)}` }), tip: `terminal: ${t.name} (${ctx.planTitle(p)})` };
    default:
      return { label: t.key };
  }
}

/** Draw tab `t` into `el`. */
export function renderTab(t, el) {
  const p = ctx.planByKey(t.pk);
  if (t.kind === 'term') return renderTerm(t, el, p);
  el.classList.remove('term-doc');
  // keep what is being written (a composer) across redraws
  const ta = el.querySelector('textarea');
  const typing = ta && document.activeElement === ta ? [ta.selectionStart, ta.selectionEnd] : null;
  let page;
  if (!p) page = h('div', { class: 'page' }, h('p', { class: 'meta' }, 'This plan is gone (its project was removed?).'));
  else if (!p.st) {
    ctx.loadClosed(p);
    page = h('div', { class: 'page' }, h('p', { class: 'meta' }, 'loading…'));
  } else if (t.kind === 'task') page = taskPage(t, p);
  else if (t.kind === 'plan') page = planPage(t, p);
  else if (t.kind === 'live') page = livePage(t, p);
  else if (t.kind === 'file') page = filePage(t, p);
  else if (t.kind === 'diff') page = diffPage(t, p);
  else if (t.kind === 'docvers') page = docVersPage(t, p);
  el.replaceChildren(page);
  if (typing) {
    const nta = el.querySelector('textarea');
    if (nta) (nta.focus(), nta.setSelectionRange(...typing));
  }
}

// ---------------------------------------------------------------- shared pieces
const sec = (title, ...kids) => h('section', { class: 'sec' }, h('h3', {}, title), ...kids);
// an action that takes a while (it returns a promise): the button waits, a second press does nothing
const btn = (a) =>
  h(
    'button',
    {
      class: `btn${a.primary ? ' primary' : ''}${a.danger ? ' danger' : ''}`,
      title: a.tip ?? '',
      onclick: (e) => {
        const el = e.currentTarget;
        if (el.disabled) return;
        const r = a.run(e);
        if (r?.then) (el.disabled = true), el.classList.add('working'), r.finally(() => ((el.disabled = false), el.classList.remove('working')));
      },
    },
    a.label,
    a.key ? h('kbd', {}, a.key) : '',
  );
const notes = (p, list, max = 12) =>
  [...list]
    .reverse()
    .slice(0, max)
    .map((n) => h('div', { class: 'note' }, h('div', { class: 'who' }, `${ctx.whoOf(p, n.actor, n.person)} · ${n.kind} · ${ago(n.ts)} ago`), prose(n.message, `msg kind-${n.kind}`)));

/** The composer for a tab's pending action (answer, change request, note, …). */
function composer(t) {
  const c = t.rt.compose;
  if (!c) return '';
  const optional = ['finish', 'close-plan', 'reopen-plan', 'pause-plan'].includes(c.action);
  const send = () => {
    document.activeElement?.blur?.(); // the field let go: the panel redraws (it waits while you type)
    const text = t.rt.draft ?? '';
    if (!optional && !text.trim()) return toast('nothing to send', true);
    if (c.sending) return; // once: a second press waits for the first
    c.sending = true;
    ctx.refreshTab(t);
    ctx.act(c.action, c.p, c.task, c.context ? `${c.context}\n\n${text}` : text, c.status, c.id).then((ok) => ((c.sending = false), ok && ((t.rt.compose = null), (t.rt.draft = '')), ctx.refreshTab(t)));
  };
  const ta = h('textarea', {
    placeholder: c.placeholder ?? '',
    oninput: (e) => (t.rt.draft = e.target.value),
    onkeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.preventDefault(), send());
      if (e.key === 'Escape') (e.preventDefault(), e.target.blur(), (t.rt.compose = null), ctx.refreshTab(t));
    },
  });
  ta.value = t.rt.draft ?? '';
  requestAnimationFrame(() => t.rt.compose === c && !c.focused && ((c.focused = true), ta.focus()));
  return h(
    'div',
    { class: 'composer' },
    h('label', {}, c.label),
    ta,
    h('div', { class: 'row' }, h('button', { class: `btn primary${c.sending ? ' working' : ''}`, disabled: c.sending ? true : null, onclick: send }, `${c.button ?? 'Send'}${c.sending ? '…' : ''}`), h('button', { class: 'btn', disabled: c.sending ? true : null, onclick: () => ((t.rt.compose = null), ctx.refreshTab(t)) }, 'Cancel'), h('span', { class: 'hint' }, '⌘/ctrl+⏎ sends · esc cancels')),
  );
}
export function compose(t, action, p, task, label, extra = {}) {
  t.rt.compose = { action, p, task, label, ...extra };
  t.rt.draft = t.rt.draft ?? '';
  ctx.refreshTab(t);
}

// ---------------------------------------------------------------- the task page
/** The model a task runs on: its running agent's, else the coordinator's choice for it. */
function modelFact(t, agent) {
  const lv = (x) => (x ? ` · thinking ${x}` : '');
  if (agent?.model || agent?.thinking) return h('span', { class: 'mono', title: `${agent.kind || 'the agent'} runs on it${t.model ? ` (chosen: ${t.model})` : ''}` }, `${agent.model || `${agent.kind}’s default`}${lv(agent.thinking)}`);
  if (t.agent || t.model || t.thinking) return h('span', { class: 'mono', title: 'the coordinator’s choice for it: the agent definition, the model menu entry' }, [t.agent && `agent ${t.agent}`, t.model && `model ${t.model}`].filter(Boolean).join(' · ') + lv(t.thinking));
  return '';
}

/**
 * A shared plan: who holds the task (only their coordinator handles it: starts its agents,
 * reviews, approves, ends it). Yours: give it to someone or nobody; another's: take it over
 * (they are told). docs/team-plans.md, One person holds a task.
 */
function heldFact(p, t, tab) {
  if (!p.st.shared || !p.team?.me) return '';
  const me = p.team.me;
  const done = ['done', 'cancelled', 'failed'].includes(t.status);
  const hold = (who) => ctx.act('hold', p, t.id, null, null, null, { for: who }).then((ok) => ok && ctx.refreshTab(tab));
  const people = Object.keys(p.team.names ?? {}).filter((e) => e !== me && e !== t.holder);
  const title = 'whose coordinator handles it: starts its agents, reviews, approves, ends it';
  // (taking one that waits: yours to prepare, not to start yet)
  const waits = !done && t.waiting_on?.length ? h('span', { class: 'dim', title: 'taking it is fine: you can shape it now; its agents start once these are done' }, ` · waits on ${t.waiting_on.join(', ')}`) : '';
  if (!t.holder) return h('span', { title }, "nobody's yet", waits); // (How it gets done: hand it to your coordinator)
  if (t.holder === me)
    return h('span', { class: 'held mine', title }, 'yours', done ? '' : [' · give to ', ...people.flatMap((e, i) => [i ? ', ' : '', h('a', { onclick: () => hold(e) }, ctx.whoOf(p, e))]), people.length ? ' or ' : '', h('a', { onclick: () => hold(null) }, 'nobody')]);
  return h('span', { class: 'held', title }, `${ctx.whoOf(p, t.holder)}'s`, done ? '' : [' · ', h('a', { title: `yours then: your plan's coordinator handles it; ${ctx.whoOf(p, t.holder)} is told`, onclick: () => hold('me') }, 'Take over for my coordinator')]);
}

/**
 * Its own coordinator (docs/team-plans.md, A coordinator's focus): the task as its
 * implementation plan, as a plan's coordinator works on a plan. Running: its terminal;
 * else, yours (or nobody's: taken then) and open: Coordinate it.
 */
function focusFact(p, t) {
  const a = ctx.focusAgentOf(p, t.id);
  if (a) return h('span', { title: 'its own coordinator: the task is its implementation plan' }, 'coordinator ', h('a', { onclick: () => ctx.showTerminal(a.handle, true, p) }, h('span', { class: `dot ${a.status}` }), ' ', a.actor ?? a.name));
  return '';
}

/**
 * How it gets done (not started, nobody works on it, not another person's): the two ways,
 * side by side. Its own coordinator plans its implementation (docs/team-plans.md, A
 * coordinator's focus); or your plan's coordinator handles it with the rest (a shared plan,
 * nobody's: you hand it to it; else it does anyway).
 */
function howCard(p, t, tab) {
  if (['done', 'cancelled', 'failed'].includes(t.status) || t.owner || ctx.focusAgentOf(p, t.id)) return '';
  const me = p.st.shared ? p.team?.me : null;
  if (p.st.shared && (!me || (t.holder && t.holder !== me))) return '';
  const opt = (b, text) => h('div', { class: 'how-opt' }, btn(b), h('p', {}, text));
  const own = opt(
    { label: '▶ Plan its implementation', primary: true, tip: `a coordinator of its own for ${t.id}`, run: () => ctx.coordinate(p, t.id) },
    `A coordinator of its own for ${t.id}, as for a plan: it shapes it with you, breaks it into subtasks, starts their agents and reviews them, knowing the whole plan.${me && !t.holder ? ' The task becomes yours.' : ''}`,
  );
  const plan = me && !t.holder
    ? opt(
        { label: '⇢ Hand to my coordinator', tip: `${t.id} becomes yours: your plan's coordinator handles it`, run: () => ctx.act('hold', p, t.id, null, null, null, { for: 'me' }).then((ok) => ok && ctx.refreshTab(tab)) },
        `Your plan's coordinator handles ${t.id} along with the rest of your part of the plan: it starts an agent on it, reviews and approves it.`,
      )
    : h('div', { class: 'how-opt' }, h('p', { class: 'dim' }, `Otherwise ${me ? 'your' : 'the'} plan's coordinator handles it along with the rest of the plan.`));
  return h('div', { class: 'card how' }, h('h3', {}, 'How it gets done'), h('div', { class: 'how-opts' }, own, plan));
}

function taskPage(tab, p) {
  // long lists show their newest first; "show all N" shows the rest (kept while the page is open)
  tab.all ??= {};
  const shown = (list, key, n) => (tab.all[key] ? list : list.slice(0, n));
  const more = (total, key, n) => (total > n && !tab.all[key] ? h('p', { class: 'meta' }, h('a', { onclick: () => ((tab.all[key] = true), ctx.refreshTab(tab)) }, `show all ${total}`)) : '');
  const st = p.st;
  const t = ctx.taskFull(p, tab.task); // with its history, notes, artifacts
  if (!t) return h('div', { class: 'page' }, h('h1', {}, tab.task), h('p', { class: 'meta' }, 'This task is gone from the plan.'));
  const b = ctx.briefOf(p, t.id);
  const agent = ctx.agentOf(p, t.owner);
  const facts = h(
    'div',
    { class: 'facts' },
    h('span', { class: `chip s-${t.rollup_status ?? t.status}` }, `${STATUS_ICON[t.rollup_status ?? t.status] ?? ''} ${(t.rollup_status ?? t.status).replace('_', ' ')}`),
    h('a', { onclick: () => ctx.openPlan(p, { preview: false }) }, `▣ ${ctx.planTitle(p)}`),
    t.owner ? h('span', {}, 'owner ', agent ? h('a', { onclick: () => ctx.showTerminal(agent.handle, true, p) }, h('span', { class: `dot ${agent.status}` }), ' ', t.owner) : ctx.whoOf(p, t.owner, t.owner_person)) : t.children.length ? '' : h('span', {}, t.ready ? 'ready, not started' : 'not started'),
    t.reviewer ? h('span', {}, `reviewer ${ctx.whoOf(p, t.reviewer, t.reviewer_person)}`) : '',
    heldFact(p, t, tab),
    focusFact(p, t),
    t.workspace ? h('span', { class: 'mono', title: `its directory: ${t.workspace.name}, on branch ${t.workspace.branch}` }, `⎇ ${t.workspace.branch}`) : '',
    t.workspace ? folderOpen(p.root, t.workspace.name, { key: p.key, task: t.id, repos: (t.workspace.repos || []).map((r) => r.name) }) : '',
    modelFact(t, agent),
    t.status === 'in_progress' && t.percent != null ? h('span', {}, `${t.percent}%`) : '',
    h('span', {}, `updated ${ago(t.updated_at)} ago`),
  );
  const out = [h('h1', {}, h('span', { class: 'id' }, t.id), t.title), facts];
  if (t.path.length) out.push(h('div', { class: 'facts' }, 'part of ', t.path.map((id, i) => [i ? ' › ' : '', h('a', { onclick: () => ctx.openTask(p, id) }, `${id} ${st.tasks[id]?.title ?? ''}`)])));
  out.push(howCard(p, t, tab));
  out.push(h('div', { class: 'toolbar' }, ctx.actionsFor({ p, task: t.id, tab }).map(btn)));
  out.push(composer(tab));
  if (b?.question)
    out.push(h('div', { class: 'card ask' }, h('h3', {}, b.question.for === ctx.human ? `Question for ${ctx.whoOf(p, ctx.human, t.blocked_person)}` : 'Question for the coordinator'), prose(b.question.message), h('p', { class: 'meta' }, `asked by ${b.question.asked_by ? ctx.whoOf(p, b.question.asked_by) : '?'} · ${ago(b.question.ts)} ago`), b.question.recommend ? h('p', {}, h('b', {}, 'Recommended: '), b.question.recommend) : '', b.question.original ? h('p', { class: 'meta' }, `originally from ${ctx.whoOf(p, b.question.original.actor)}: ${b.question.original.message}`) : ''));
  if (b?.review)
    out.push(h('div', { class: 'card review' }, h('h3', {}, `Submitted for review${b.review.round > 1 ? ` · round ${b.review.round}` : ''}`), prose(b.review.submitted?.message), h('p', { class: 'meta' }, b.review.submitted ? `by ${ctx.whoOf(p, b.review.submitted.actor)} · ${ago(b.review.submitted.ts)} ago` : ''), ...b.review.notes.map((n) => h('p', {}, h('span', { class: 'dim' }, `${n.kind}: `), n.message)), b.review.assessment ? h('p', {}, h('b', {}, 'Coordinator: '), b.review.assessment) : ''));
  if (b?.failure) out.push(h('div', { class: 'card fail' }, h('h3', {}, 'Failed'), prose(b.failure.message)));
  if (t.description && t.description !== t.title) out.push(sec('Description', prose(t.description)));
  if (t.acceptance?.length) out.push(sec('Acceptance', h('ul', {}, t.acceptance.map((a) => h('li', {}, a)))));
  if (b?.latest) out.push(sec(t.status === 'in_progress' ? 'Latest' : 'Result', prose(b.latest.message)));
  if (b?.checkpoint) out.push(sec('Checkpoint', prose(b.checkpoint.message)));
  if (t.steps?.length) out.push(sec('Steps', h('ul', {}, t.steps.map((s) => h('li', { class: `step s-${s.status}` }, h('span', { class: 'si' }, STATUS_ICON[s.status] ?? ''), ` ${s.title}`)))));
  if (t.waiting_on?.length) out.push(sec('Waits on', h('div', { class: 'rows' }, t.waiting_on.map((id) => h('div', { class: 'r click', onclick: () => ctx.openTask(p, id) }, h('span', { class: `s-${st.tasks[id]?.status}` }, STATUS_ICON[st.tasks[id]?.status] ?? ''), h('span', { class: 'm' }, `${id} ${st.tasks[id]?.title ?? ''}`), t.waiting_via?.[id] ? h('span', { class: 'dim' }, `via ${t.waiting_via[id]}`) : '')))));
  // where it worked, its parts' included (docs/team-plans.md, Repositories)
  const mine = (id) => id === t.id || (st.tasks[id]?.path ?? []).includes(t.id);
  const worked = (p.team?.repositories ?? []).map((r) => ({ ...r, tasks: r.tasks.filter((x) => mine(x.task)) })).filter((r) => r.tasks.length);
  if (worked.length) out.push(sec('Worked in', reposRows(p, worked, { tasks: !!t.children?.length })));
  // live runs
  const lv = ctx.liveListOf(p, t.id);
  if (lv?.runs.length)
    out.push(
      sec(
        'Live',
        h('div', { class: 'rows' }, lv.runs.slice(0, 10).map((x) => h('div', { class: 'r click', title: x.cmd ?? x.ref, onclick: () => ctx.openLive(p, t.id, x.ref) }, h('span', { class: runClass(x) }, `${runGlyph(x)} ${x.kind}`), h('span', { class: `m ${runClass(x)}` }, first(x.summary.line || x.cmd || '', 120)), h('span', { class: 'dim' }, x.active ? 'now' : ago(x.ts))))),
        lv.earlierText ? h('p', { class: 'meta' }, lv.earlierText) : '',
      ),
    );
  // changes
  const c = ctx.changesOf(p);
  const ch = c?.tasks?.[t.id];
  if (ch?.totals.files)
    out.push(
      sec(
        `Changes · ${ch.totals.files} file${ch.totals.files === 1 ? '' : 's'}`,
        elsewhereNote(ch.sets),
        h('div', { class: 'rows' }, ch.sets.flatMap((s) => s.files.map((f) => h('div', { class: 'r click', onclick: () => ctx.openDiff(p, t.id, f.project) }, h('span', { class: 'dim mono' }, f.status ?? ''), h('span', { class: 'm mono' }, f.project), h('span', { class: 'mono' }, h('span', { class: 'c-green' }, `+${f.added ?? 0}`), ' ', h('span', { class: 'c-red' }, `−${f.removed ?? 0}`)))))),
        h('p', {}, h('a', { onclick: () => ctx.openDiff(p, t.id) }, 'all changes of the task')),
      ),
    );
  // artifacts (runs are under Live, as src/live.mjs taskLive picks them)
  const projDir = p.project?.dir;
  const inProject = (ref) => (ref.startsWith('/') ? (projDir && ref.startsWith(projDir + '/') ? ref.slice(projDir.length + 1) : null) : ref);
  const arts = (t.artifacts ?? []).filter((a) => !a.live && !a.cmd && !['maven', 'tests', 'pipeline', 'build', 'deploy', 'wait'].includes(a.kind));
  if (arts.length)
    out.push(
      sec(
        'Artifacts',
        h('div', { class: 'rows' }, shown([...arts].reverse(), 'arts', 12).map((a) => {
          const rel = ['file', 'log'].includes(a.kind) ? inProject(a.git?.path ?? a.ref) : null;
          const link = a.kind === 'url' || a.kind === 'pr' ? h('a', { href: a.ref, target: '_blank', rel: 'noopener' }, a.ref) : rel ? h('a', { onclick: () => ctx.openFile(p, rel) }, a.ref) : a.ref;
          return h('div', { class: 'r' }, h('span', { class: 'dim' }, a.kind), h('span', { class: 'm' }, link, a.description ? h('span', { class: 'dim' }, ` — ${first(a.description, 100)}`) : ''), h('span', { class: 'dim' }, ago(a.ts)));
        })),
        more(arts.length, 'arts', 12),
      ),
    );
  if (t.notes?.length) out.push(sec('Notes', ...notes(p, t.notes)));
  const hist = shown([...(t.history ?? [])].reverse(), 'hist', 15);
  if (hist.length)
    out.push(
      sec(
        'History',
        h('div', { class: 'rows' }, hist.map((x) => h('div', { class: 'r' }, h('span', { class: 'dim mono' }, new Date(x.ts).toLocaleTimeString()), h('span', { class: 'm' }, h('b', {}, ctx.whoOf(p, x.actor, x.person)), ' ', x.type === 'status' ? h('span', { class: `s-${x.to}` }, `→ ${String(x.to).replace('_', ' ')}`) : x.type, x.message ? h('span', { class: 'dim' }, `  ${first(x.message, 140)}`) : x.percent != null ? h('span', { class: 'dim' }, `  ${x.percent}%`) : x.assignee ? h('span', { class: 'dim' }, `  ${x.assignee}`) : ''), h('span', { class: 'dim' }, `${ago(x.ts)} ago`)))),
        more(t.history?.length ?? 0, 'hist', 15),
      ),
    );
  return h('div', { class: 'page' }, out);
}

// ---------------------------------------------------------------- the plan page
function planPage(tab, p) {
  const st = p.st;
  const awayCard = awayView(p);
  const leaveCard = leaveView(p);
  const c = p.coordinator || {};
  const coordAgent = (p.agents || []).find((a) => a.role === 'coordinator' && !a.focus && !a.exited);
  const facts = h(
    'div',
    { class: 'facts' },
    h('span', { class: `chip ${p.open ? 's-in_progress' : 's-done'}` }, st.status),
    h('span', {}, st.id),
    h('span', {}, `${Math.round((st.progress || 0) * 100)}% · ${st.counts?.done ?? 0}/${st.total ?? 0} done`),
    h('span', {}, `updated ${ago(st.updated_at)} ago`),
  );
  // the project: its name and folder (copy: for a terminal)
  const dir = p.project?.dir ?? '';
  const copy = h('button', { class: 'btn small', title: 'copy the full path', onclick: () => navigator.clipboard.writeText(dir).then(() => toast(`copied ${dir}`), () => toast('could not copy', true)) }, 'Copy path');
  const proj = h('div', { class: 'facts proj-path' }, h('span', {}, 'project ', h('b', {}, p.project?.name ?? '')), h('span', { class: 'mono path', title: dir }, ctx.shortPath(dir)), dir ? copy : '');
  const out = [h('h1', {}, st.title, ' ', ctx.sharedChip?.(p) ?? ''), facts, proj, h('div', { class: 'progress', style: 'max-width:420px' }, h('i', { style: `width:${Math.round((st.progress || 0) * 100)}%` }))];
  out.push(h('div', { class: 'toolbar' }, ctx.actionsFor({ p, tab }).map(btn)));
  out.push(composer(tab));
  if (awayCard) out.push(awayCard);
  if (leaveCard) out.push(leaveCard);
  if (p.away) out.push(h('div', { class: 'card' }, h('h3', {}, 'Put away on this devpod'), h('p', {}, `As it was ${ago(p.away.at)} ago, read-only: its task directories were removed${p.away.shared ? ', its documents too, and it is not synced meanwhile (what others did shows when you continue)' : p.away.backedUp ? ', its documents too (they are in your backup, fetched again when you continue)' : ''}. Continue to work on it again: its open tasks’ directories are made again, on their branches.`)));
  if (st.status === 'paused') out.push(h('div', { class: 'card' }, h('h3', {}, '⏸ Paused'), h('p', {}, st.status_message && st.status_message !== 'paused by the human' ? st.status_message : 'Set aside: nothing of it shows under Needs you, no notifications, its coordinator starts nothing.'), h('p', { class: 'meta' }, 'Resume it (above) to go on.')));
  for (const it of p.attention?.mine ?? []) {
    if (it.kind === 'coordinator-question') out.push(h('div', { class: 'card ask' }, h('h3', {}, 'Question for you'), prose(it.message), h('p', { class: 'meta' }, `${ctx.whoOf(p, it.actor)} · ${ago(it.ts)} ago`), h('div', { class: 'toolbar' }, btn({ label: 'Answer', primary: true, run: () => compose(tab, it.question ? 'answer-question' : 'plan-note', p, null, 'Your answer, for the coordinator', { button: 'Send answer', id: it.question }) }), it.question ? btn({ label: 'Drop', run: () => compose(tab, 'drop-question', p, null, 'Drop it: why does it no longer need an answer? (for the coordinator)', { button: 'Drop', id: it.question }) }) : '')));
    if (it.kind === 'plan-reply') out.push(h('div', { class: 'card review' }, h('h3', {}, 'The coordinator answered'), prose(it.message), h('p', { class: 'meta' }, `${ctx.whoOf(p, it.actor)} · ${ago(it.ts)} ago`), h('div', { class: 'toolbar' }, btn({ label: 'Seen', primary: true, run: () => ctx.act('plan-seen', p).then((ok) => ok && ctx.refreshTab(tab)) }), btn({ label: 'Reply', run: () => compose(tab, 'plan-note', p, null, 'Your message, for the coordinator', { button: 'Send' }) }))));
    if (it.kind === 'no-coordinator') out.push(h('div', { class: 'card fail' }, h('h3', {}, 'No coordinator runs'), h('p', {}, 'Nobody decides or starts anything for this plan. Start its coordinator: it resumes its last session, or starts fresh from the plan checkpoint.')));
  }
  if (p.open)
    out.push(
      sec(
        'Coordinator',
        h('div', { class: 'rows' }, h('div', { class: `r${coordAgent ? ' click' : ''}`, onclick: coordAgent ? () => ctx.showTerminal(coordAgent.handle, true, p) : null }, h('span', { class: `dot ${c.live?.status ?? 'off'}` }), h('span', { class: 'm' }, c.id ?? 'none', '  ', h('span', { class: 'dim' }, c.away ? 'runs elsewhere (herdr, another machine)' : c.live ? c.live.status : 'not running')), coordAgent ? h('span', { class: 'dim' }, 'open its terminal') : '')),
        p.attention?.queued.length ? h('p', { class: 'meta' }, `waiting on it: ${p.attention.queued.map((i) => `${i.task ?? 'plan'} ${i.kind}`).join(', ')}`) : '',
      ),
    );
  if (st.checkpoint) out.push(sec('Where it stands', prose(st.checkpoint.message), h('p', { class: 'meta' }, `${ctx.whoOf(p, st.checkpoint.actor, st.checkpoint.person)} · ${ago(st.checkpoint.ts)} ago`)));
  if (st.goal) out.push(sec('Goal', h('p', {}, st.goal)));
  if (st.description) out.push(sec('Description', prose(st.description)));
  // what coordinators and agents wrote outside the code and the documents folder (src/writes.mjs)
  const written = Object.values(st.files ?? {});
  if (written.length)
    out.push(
      sec(
        'Written outside the plan',
        h('p', { class: 'meta' }, 'Recorded by the harness: kept, but not plan documents unless moved into its documents folder.'),
        h('div', { class: 'rows' }, written.map((f) => {
          const v = f.versions.at(-1);
          const href = `/api/written?${q({ root: p.root, plan: p.id, path: f.path })}`;
          return h('div', { class: 'r click', onclick: () => window.open(href, '_blank', 'noopener') }, h('span', {}, '✎'), h('span', { class: 'm' }, f.rel ?? f.path), h('span', { class: 'dim' }, `${v.actor ? ctx.whoOf(p, v.actor) : '?'} · ${ago(v.ts)} ago${f.versions.length > 1 ? ` · ${f.versions.length} versions` : ''}${v.withheld ? ' · where secrets live: content not kept' : ''}`));
        })),
      ),
    );
  const docs = st.documents ?? st.docs ?? [];
  // a shared plan's document in its folder: its versions (who, when), a diff between them
  const inFolder = `.atf/plans/${p.id}/docs/`;
  const versOf = (d) => (d.startsWith(inFolder) ? st.docvers?.[d.slice(inFolder.length)] : null);
  if (docs.length)
    out.push(
      sec(
        'Documents',
        h('div', { class: 'rows' }, docs.map((d) => {
          const vers = versOf(d);
          const last = vers?.at(-1);
          return h(
            'div',
            { class: 'r click', onclick: () => ctx.openFile(p, d) },
            h('span', {}, '📄'),
            h('span', { class: 'm' }, docName(d)),
            vers?.length
              ? h('a', { class: 'dim', title: 'its versions, and what changed', onclick: (e) => (e.stopPropagation(), ctx.openDocVers(p, d.slice(inFolder.length))) }, `${vers.length} version${vers.length === 1 ? '' : 's'} · ${ctx.whoOf(p, last.person ?? last.actor)} ${ago(last.ts)} ago`)
              : h('span', { class: 'dim' }, 'open'),
          );
        })),
      ),
    );
  out.push(...teamSections(p, tab));
  out.push(
    sec(
      'Tasks',
      // the Plans panel's rows (status, the dot of what is worked on right now, owner), and
      // more where there is room: what its live run says
      h('div', { class: 'tree in-page' }, ctx.treeRows(p, st.order.map((id) => st.tasks[id]), {
        more: (t) => {
          const badge = p.live?.[t.id];
          return badge ? h('span', { class: `live c-${badge.color}`, title: badge.text }, `  ${badge.glyph} ${first(badge.text, 60)}`) : null;
        },
      })),
    ),
  );
  if (st.notes.length) out.push(sec('Notes', ...notes(p, st.notes, 15)));
  return h('div', { class: 'page' }, out);
}

/**
 * A private plan's backup (src/backup.mjs; with backing up on): when, what is only here, or
 * left out; Leave out / Back up again. Settings › Yours › Backup turns it on.
 */
function backupSection(p) {
  const b = p.backup;
  if (!b) return null;
  const when = (t) => (t ? `${ago(t)} ago` : '');
  const line = b.leftOut
    ? h('p', { class: 'meta' }, 'Left out: nothing of it is backed up from now on (what was stays).')
    : p.away
      ? h('p', { class: 'meta' }, 'Backed up; its documents are in the backup while it is put away (Continue fetches them).')
      : b.error
        ? h('p', { class: 'c-yellow' }, `Not backed up since ${String(b.since ?? '').slice(0, 16).replace('T', ' ')}: ${b.error}.${b.pending ? ` ${b.pending} change${b.pending > 1 ? 's' : ''} only on this devpod.` : ''}`)
        : h('p', { class: 'meta' }, b.at ? `Encrypted, backed up ${when(b.at)}${b.pending ? ` · ${b.pending} to go` : ''}.` : 'Encrypted; not backed up yet (the sync process does it).');
  return sec('Backup', line, p.away ? '' : h('div', { class: 'toolbar' }, btn({ label: b.leftOut ? 'Back it up again' : 'Leave it out', run: () => ctx.backupPlan(p, !b.leftOut) })));
}

/** A plan's people side: shared or private (Share), its task directories. */
function teamSections(p, tab = null) {
  const tm = p.team;
  const bk = backupSection(p);
  if (!tm) return bk ? [bk] : [];
  const out = [];
  const s = tm.shared;
  if (s)
    out.push(
      sec(
        'Shared',
        h('p', {}, `With your team${s.kind === 'dir' ? ` (a shared folder: ${s.where})` : ` (${s.where})`}${s.by ? `, by ${ctx.whoOf(p, s.by)}` : ''}${s.at ? ` on ${String(s.at).slice(0, 10)}` : ''}.`),
        s.off
          ? h('p', { class: 'c-yellow' }, 'Not synced: team mode is off (Settings › Yours › Team). You work on it here; what you write is pushed once it is on again.')
          : s.error
          ? h('p', { class: 'c-yellow' }, `Not synced since ${String(s.since ?? '').slice(0, 16).replace('T', ' ')}: ${s.error}. You work on as before; it is pushed when the server is back.`)
          : h('p', { class: 'meta' }, `synced up to #${s.synced}${s.syncedAt ? ` ${ago(s.syncedAt)} ago` : ''}${s.pending ? ` · ${s.pending} to push` : ''}`),
        p.away ? h('p', { class: 'dim' }, 'Not synced while put away: Continue syncs it.') : s.running || s.off ? '' : h('p', { class: 'c-yellow' }, 'The sync process does not run: what you write stays here, what others write does not come in (atf sync, or restart atf-web).'),
        Object.keys(tm.names ?? {}).length > 1 ? h('p', { class: 'meta' }, `people: ${Object.keys(tm.names).map((e) => (e === tm.me ? `${tm.names[e]} (you)` : tm.names[e])).join(', ')}`) : '',
        invitesRows(p, tab),
        p.away || !tab?.rt ? '' : inviteView(p, tab),
      ),
    );
  else if (!ctx.teamOn()) {
    // team mode off: one person's plan, nothing to share
  } else if (p.open && ctx.shareAsked(p))
    out.push(
      h('div', { class: 'card ask' }, h('h3', {}, `Share “${ctx.planTitle(p)}” with your team?`),
        h('p', {}, 'Its log, its documents folder and the documents it lists go to the team’s server. Everyone on the team can join it and work on it with you; what you and your agents write from then on is theirs to see. Live output, terminals and sessions stay here.'),
        h('p', { class: 'meta' }, 'Sharing is not undone.'),
        h('div', { class: 'toolbar' }, btn({ label: 'Share it', primary: true, run: () => ctx.sharePlan(p) }), btn({ label: 'Not now', run: () => ctx.shareNot(p) }))),
    );
  else if (p.open) out.push(sec('Private', h('p', { class: 'meta' }, 'Only on this devpod. Share it, and your team can join it and work on it with you (its log and documents go to the team’s server).'), h('div', { class: 'toolbar' }, btn({ label: 'Share with your team…', run: () => ctx.askShare(p) }))));
  if (bk) out.push(bk);
  // the plan's (atf plan repo add) and where its tasks worked, whether each is on this devpod (docs/team-plans.md, Repositories)
  const ws = tm.workspaces ?? [];
  // their disk (src/disk.mjs, /api/disk): measured after the page draws (a second or so), again
  // after a minute or a removal; a directory goes only when nothing would be lost. With it the
  // plan's own clones (found ones taken in first: src/planrepos.mjs)
  const disk = tab?.rt ? diskOf(tab, p, ws) : null;
  const clones = disk?.clones ?? [];
  if (tm.repositories?.length || clones.length || (p.open && tab?.rt))
    out.push(
      sec(
        'Repositories',
        tm.repositories?.length ? reposRows(p, tm.repositories) : h('p', { class: 'meta' }, 'The plan lists no repositories yet. Add the ones its tasks change or read: each devpod links a checkout of each into the plan’s folder, and task directories are made from one shared clone.'),
        tm.repositories?.some((r) => r.here === false) ? h('p', { class: 'meta' }, 'Not on this devpod yet: atf plan repo sync clones and links the plan’s repositories; an agent of yours that needs one gets it with its task directory.') : '',
        clones.length ? ownClonesView(p, tab, clones) : '',
        p.open && tab?.rt ? addRepoView(p, tab) : '',
      ),
    );
  const dk = (task) => disk?.dirs?.find((x) => x.task === task);
  const goes = (disk?.dirs ?? []).filter((x) => x.here && x.canGo);
  // closed (src/disk.mjs planDisk): every directory can go, open tasks' too; offered first
  const closed = ['completed', 'failed', 'cancelled'].includes(p.st?.status);
  const here = (disk?.dirs ?? []).filter((x) => x.here);
  // closed: only what is still here (a directory gone stays gone)
  const rows = closed ? ws.filter((w) => w.here !== false && (!disk || here.some((x) => x.task === w.task))) : ws;
  const remove = (body, what) =>
    api('disk/remove', { root: p.root, plan: p.id, ...body })
      .then((r) => toast(`${what} removed, ${size(r.freed)} freed${closed ? '' : ': back when someone starts on its task'}`))
      .catch((e) => toast(e.message))
      .finally(() => ((tab.rt.disk = null), ctx.refreshTab(tab)));
  if (rows.length)
    out.push(
      sec(
        'Task directories',
        closed && here.length
          ? h('div', { class: 'card' },
              h('p', {}, (() => {
                const n = here.length;
                const stay = n - goes.length;
                const one = n === 1;
                return `The plan is closed: nobody works in ${one ? 'its task directory' : `its ${n} task directories`} any more (what was committed is on the branches), and ${one ? 'it is' : 'they are'} still on this devpod (${size(here.reduce((k, x) => k + x.size, 0))}).${stay ? ` ${stay === n ? (one ? 'It stays' : 'They stay') : `${stay} stay${stay > 1 ? '' : 's'}`} for now: hover ${stay > 1 ? 'a' : 'its'} size for why.` : ''}`;
              })()),
              goes.length ? h('div', { class: 'toolbar' }, btn({ label: `Remove ${goes.length === here.length ? (goes.length > 1 ? 'them' : 'it') : goes.length} (${size(goes.reduce((n, x) => n + x.size, 0))} freed)`, primary: true, run: () => remove({ canGo: true }, goes.length > 1 ? `${goes.length} task directories` : goes[0].name) })) : '')
          : '',
        h('div', { class: 'rows' }, rows.map((w) => {
          const d = dk(w.task);
          return h('div', { class: 'r click wsdir', onclick: () => ctx.openTask(p, w.task) },
            h('span', { class: `s-${w.status}` }, STATUS_ICON[w.status] ?? ''),
            h('span', { class: 'm' },
              h('b', {}, w.task), ' ', dirLink(p, w), h('span', { class: 'dim mono' }, `  ⎇ ${w.branch}`),
              // its checkouts, one per repository it changes (worktrees on its branch), each on a line
              h('span', { class: 'wsrepos' }, ...(w.repos.length
                ? w.repos.map((r) => h('span', { class: 'wsrepo', title: `${w.task}'s checkout of ${r.name} (${r.url ?? ''}) on ${w.branch}` }, w.here === false ? r.name : folderLink(p, `${w.name}/${r.name}`, r.name, `${w.task}'s checkout of ${r.name}`)))
                : [h('span', { class: 'wsrepo dim' }, 'no repositories')]))),
            h('span', { class: 'diskcell' },
              h('span', { class: w.here === false ? 'c-yellow' : 'dim' }, `${w.person ? ctx.whoOf(p, w.person) : ''}${w.here === false ? ' · not on this devpod' : ''}`),
              h('span', { class: 'dsize' }, d?.here ? h('span', { class: !(d.finished || closed) || d.canGo ? 'dim' : 'c-yellow', title: d.canGo ? `can go: ${diskWhy(d)}${d.kept.length ? ` · kept aside in .atf/kept: ${d.kept.map((k) => k.path).join(', ')}` : ''}` : d.finished || closed ? `${d.finished ? 'finished' : 'the plan is closed'}, but it stays: ${d.holds.join('; ')}` : `open (${w.status}): its agent works here; it can go when the task is finished (or the plan is put away)${d.holds.length ? ` · now: ${d.holds.join('; ')}` : ''}` }, `${size(d.size)}${(d.finished || closed) && !d.canGo ? ' · stays' : ''}`) : ''),
              // the button's place kept when there is none: the sizes stay in one column
              h('span', { class: 'dbtn', onclick: (e) => e.stopPropagation() }, d?.here && d.canGo ? btn({ label: 'Remove', tip: `remove ${w.name} (${size(d.size)}): ${diskWhy(d)}; back with atf workspace ${w.task}`, run: () => remove({ tasks: [w.task] }, w.name) }) : ''),
            ),
          );
        })),
        goes.length > 1 && !closed ? h('p', {}, btn({ label: `Remove all that can go (${goes.length}, ${size(goes.reduce((n, x) => n + x.size, 0))})`, run: () => remove({ canGo: true }, `${goes.length} task directories`) })) : '',
        ...(closed ? [] : tm.sameRepo ?? []).map((x) => h('p', { class: 'c-yellow' }, `${x.repo}: changed by ${x.tasks.map((t) => `${t.task}${t.person ? ` (${ctx.whoOf(p, t.person)})` : ''}`).join(' and ')} at the same time`)),
        rows.some((w) => w.here === false) ? h('p', { class: 'meta' }, 'Not on this devpod: `atf workspace <task>` makes it here from the pushed branch.') : '',
      ),
    );
  return out;
}
/**
 * "Open in <workspace>" for a folder of a project (`dir`: relative to its folder), from the
 * workspaces that open folders ("opens": ["folder"]): none installed, nothing shown. With
 * several, the one picked last is the button and ▾ offers the others. Tasks name no workspace.
 */
const OPENER = 'atf.open.folder';
function folderOpen(root, dir, opts = {}) {
  const all = ctx.folderOpeners?.() || [];
  if (!all.length) return '';
  const last = localStorage.getItem(OPENER);
  const list = [...all].sort((a, b) => (b.name === last) - (a.name === last));
  const run = (o) => (e) => (e?.stopPropagation?.(), localStorage.setItem(OPENER, o.name), o.run(root, dir, opts));
  const main = list[0];
  return h('span', { class: 'opener', onclick: (e) => e.stopPropagation() },
    h('button', { class: 'btn', title: `open ${dir || 'the project folder'} in the ${main.title} workspace (the details close)`, onclick: run(main) }, `${main.icon || '▣'} Open in ${main.title}`),
    list.length > 1 ? h('button', { class: 'btn', title: 'open it in another workspace', onclick: (e) => (e.stopPropagation(), menu(e, list.slice(1).map((o) => ({ label: `${o.icon || '▣'} Open in ${o.title}`, run: () => run(o)() })))) }, '▾') : '');
}
/** A task directory's name: a click shows it in Files (a workspace that opens folders), when it is on this devpod. */
function dirLink(p, w) {
  return folderLink(p, w.here !== false ? w.name : null, h('span', { class: 'mono' }, w.name), w.name, { key: p.key, task: w.task, repos: w.repos.map((r) => r.name) });
}
/**
 * A name, and after it the icon of the workspace that opens folders (Files): a click shows
 * `dir` (relative to the project folder) there. The name alone when it is not here (dir null)
 * or nothing opens folders.
 */
function folderLink(p, dir, label, what = dir, opts = { key: p.key }) {
  // the workspace picked last ("Open in … ▾", folderOpen), else the first
  const all = dir ? ctx.folderOpeners?.() || [] : [];
  const o = all.find((x) => x.name === localStorage.getItem(OPENER)) ?? all[0];
  const name = typeof label === 'string' ? h('span', {}, label) : label;
  if (!o) return name;
  return h('span', { class: 'withdir' }, name,
    h('button', { class: 'diropen', title: `show ${what ? `${what} ` : ''}in ${o.title} (${dir})`, 'aria-label': `show ${dir} in ${o.title}`, onclick: (e) => (e.stopPropagation(), o.run(p.root, dir, opts)) }, folderIcon()));
}
/** A small folder (an outline, the text's colour). */
function folderIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '13', height: '13', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M1.75 4.25v8a1 1 0 0 0 1 1h10.5a1 1 0 0 0 1-1v-6.5a1 1 0 0 0-1-1H8L6.5 3.25H2.75a1 1 0 0 0-1 1z');
  svg.append(path);
  return svg;
}
/**
 * Putting the plan away (src/away.mjs, ctx.awayOf): what would go and what stays, what stands
 * in the way, and the button that does it. Null when not asked for.
 */
/**
 * Leaving a shared plan (ctx.leaveOf: /api/leave, src/leave.mjs): what is yours, each with who
 * takes it (someone on the plan, or nobody), what goes from this devpod; then Leave.
 */
function leaveView(p) {
  const r = ctx.leaveOf?.(p);
  if (!r) return null;
  const cancel = h('button', { class: 'btn', onclick: () => ctx.cancelLeave(p) }, 'Cancel');
  if (r.loading) return h('div', { class: 'card' }, h('h3', {}, 'Leave the plan?'), h('p', { class: 'meta' }, 'syncing it first, then looking at what is yours…'), cancel);
  if (r.error) return h('div', { class: 'card fail' }, h('h3', {}, 'It cannot be left'), h('p', {}, r.error), cancel);
  const tm = p.team ?? {};
  const others = Object.entries(tm.names ?? {}).filter(([e]) => e !== tm.me && !(tm.left ?? []).includes(e));
  const pick = (kind, id, none) =>
    h('select', { onchange: (e) => ctx.settleLeave(p, kind, id, e.target.value), title: 'who takes it' },
      h('option', { value: '', selected: !r.settle[kind][id] ? true : null }, none),
      ...others.map(([e, n]) => h('option', { value: e, selected: r.settle[kind][id] === e ? true : null }, n)));
  const blocked = (r.blockers ?? []).length > 0;
  const n = r.theirs.tasks.length + r.theirs.questions.length;
  return h('div', { class: `card${blocked ? ' fail' : ''}` },
    h('h3', {}, blocked ? 'It cannot be left yet' : `Leave “${r.title ?? p.id}”?`),
    h('p', {}, `After leaving you are no longer on the plan: others see you left, and it goes from this devpod (${r.dirs.length ? `its task directories ${r.dirs.map((x) => x.task).join(', ')}, ` : ''}its folder; its scratch folder is kept aside). Your trace stays in its log; atf plan join brings you back.`),
    n ? h('p', {}, 'Yours, and who takes each:') : h('p', { class: 'meta' }, 'Nothing of yours is open in it.'),
    n
      ? h('div', { class: 'rows' },
          ...r.theirs.tasks.map((t) => h('div', { class: 'r' }, h('span', { class: `s-${t.status}` }, STATUS_ICON[t.status] ?? ''), h('span', { class: 'm' }, h('b', {}, t.id), ' ', t.title), pick('tasks', t.id, 'nobody'))),
          ...r.theirs.questions.map((x) => h('div', { class: 'r' }, h('span', {}, '?'), h('span', { class: 'm' }, h('b', {}, x.id), ' ', String(x.message).split('\n')[0]), pick('questions', x.id, 'anyone'))))
      : '',
    blocked ? h('p', {}, ...r.blockers.map((b) => h('span', { class: 'c-yellow' }, b, h('br')))) : '',
    h('div', { class: 'toolbar' },
      blocked ? h('button', { class: 'btn', onclick: () => ctx.askLeave(p) }, 'Check again') : h('button', { class: `btn danger${r.working ? ' working' : ''}`, disabled: r.working ? true : null, onclick: () => ctx.doLeave(p) }, r.working ? 'Leaving…' : 'Leave the plan'),
      cancel));
}
function awayView(p) {
  const r = ctx.awayOf?.(p);
  if (!r) return null;
  const cancel = h('button', { class: 'btn', onclick: () => ctx.cancelAway(p) }, 'Cancel');
  if (r.loading) return h('div', { class: 'card' }, h('h3', {}, 'Put away?'), h('p', { class: 'meta' }, p.st?.shared ? 'syncing it first, then measuring…' : 'backing it up first if it is backed up, then measuring…'), cancel);
  const blocked = (r.blockers ?? []).length > 0;
  const rows = [
    ...(r.dirs ?? []).map((x) => h('div', { class: 'r' }, h('span', { class: `s-${x.status}` }, STATUS_ICON[x.status] ?? ''), h('span', { class: 'm' }, h('b', {}, x.task), ' ', h('span', { class: 'mono' }, x.name), x.kept?.length ? h('span', { class: 'dim' }, ` · kept aside in .atf/kept: ${x.kept.map((k) => k.path).join(', ')}`) : ''), h('span', { class: 'dim' }, size(x.size)))),
    r.shared || r.backedUp ? h('div', { class: 'r' }, h('span', {}, r.shared ? '⇄' : '▣'), h('span', { class: 'm' }, 'its documents ', h('span', { class: 'dim' }, r.shared ? '(in the database, fetched again on Continue)' : '(in your backup, fetched again on Continue)')), h('span', { class: 'dim' }, size(r.copy ?? 0))) : '',
  ];
  return h('div', { class: `card${blocked ? ' fail' : ''}` },
    h('h3', {}, blocked ? 'It cannot be put away yet' : `Put away “${r.title ?? p.id}”?`),
    h('p', {}, r.shared
      ? 'Frees its disk on this devpod: its task directories (open tasks’ too: their work is on their branches) and its documents. You can still look at it, read-only, as it is now; it is not synced until you continue (questions for you wait). Others on the plan see nothing.'
      : r.backedUp
        ? 'Frees its disk on this devpod: its task directories (open tasks’ too: their work is on their branches) and its documents (they are in your backup). You can still look at it, read-only, as it is now, until you continue it.'
        : 'Frees its task directories on this devpod (open tasks’ too: their work is on their branches). You can still look at it, read-only, until you continue it.'),
    rows.some(Boolean) ? h('div', { class: 'rows' }, rows) : h('p', { class: 'meta' }, 'no task directories here'),
    r.scratch ? h('p', { class: 'meta' }, `Its scratch folder stays (${size(r.scratch)}): only this devpod has it.`) : '',
    ...(r.blockers ?? []).map((b) => h('p', { class: 'c-red' }, b)),
    h('div', { class: 'toolbar' },
      blocked ? '' : btn({ label: `Put away (${size(r.freed ?? 0)} freed)`, primary: true, run: () => ctx.doAway(p) }),
      blocked ? btn({ label: 'Check again', run: () => ctx.askAway?.(p) }) : '',
      cancel),
  );
}
/** Bytes as people say them. */
const size = (n) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${Math.round(n / (1 << 20))} MB` : `${Math.max(n ? 1 : 0, Math.round(n / 1024))} KB`);
/** Why a task directory can go: its repositories' work merged, pushed, or committed (kept on its branch). */
const diskWhy = (d) => [...new Set(d.repos.map((r) => ({ merged: 'merged', pushed: 'pushed', local: 'committed, not pushed: kept on its branch' })[r.state]))].join(', ') || 'no repositories';
/** The plan's task directories' disk, loaded into the tab (again after a minute); null until it comes. */
function diskOf(tab, p, ws) {
  const rt = tab.rt;
  const fresh = rt.disk && rt.diskFor === p.id && Date.now() - rt.diskAt < 60_000;
  if (!fresh && !rt.diskLoading && (ws.some((w) => w.here) || p.open)) {
    rt.diskLoading = true;
    api(`disk?${q({ root: p.root, plan: p.id })}`)
      .then((r) => Object.assign(rt, { disk: r, diskFor: p.id, diskAt: Date.now() }))
      .catch(() => Object.assign(rt, { disk: { dirs: [] }, diskFor: p.id, diskAt: Date.now() }))
      .finally(() => ((rt.diskLoading = false), ctx.refreshTab(tab)));
  }
  return rt.diskFor === p.id ? rt.disk : null;
}
/**
 * The plan's own clones in its folder (/api/disk clones): their size and Hand over… (what it
 * would do first, then done: src/repos.mjs handOver). Task directories use the shared clone,
 * so one of its own only takes space; handing it over leaves a link in its place.
 */
function ownClonesView(p, tab, clones) {
  const one = clones.length === 1;
  return h('div', {},
    h('p', { class: 'meta' }, `${one ? 'A clone' : `${clones.length} clones`} of the plan’s own in its folder (${size(clones.reduce((n, c) => n + c.size, 0))}). Task directories are made from the shared clone, so ${one ? 'it only takes' : 'they only take'} space; handing one over copies its branches, stashes and tags into the shared clone and leaves a link in its place.`),
    h('div', { class: 'rows' }, clones.map((c) =>
      h('div', { class: 'r' },
        h('span', { class: 'dim' }, '⎇'),
        h('span', { class: 'm' }, folderLink(p, c.at, h('b', { class: 'mono' }, `${c.at}/`), c.url ?? c.at), c.found ? h('span', { class: 'dim' }, ' · found: cloned behind ATF’s back') : '', !c.url ? h('span', { class: 'c-yellow' }, ' · no remote "origin": it cannot be handed over') : ''),
        h('span', { class: 'diskcell' },
          h('span', { class: 'dsize dim' }, size(c.size)),
          h('span', { class: 'dbtn' }, c.url ? btn({ label: 'Hand over…', tip: 'what it would do first: its branches, stashes and tags into the shared clone, a link in its place', run: () => askHandOver(p, tab, c.at) }) : ''))))),
    handOverView(p, tab),
  );
}
/** An answer of api() that says {ok: false, message} (api resolves those): thrown, as a failure. */
const must = (r) => {
  if (r?.ok === false) throw new Error(r.message || r.error || 'failed');
  return r;
};
/** What handing the clone at `at` over would do (GET /api/handover), shown by handOverView. */
function askHandOver(p, tab, at) {
  const rt = tab.rt;
  rt.ho = { at, loading: true };
  ctx.refreshTab(tab);
  api(`handover?${q({ root: p.root, plan: p.id, at })}`)
    .then(must)
    .then((r) => rt.ho?.at === at && (rt.ho = { at, report: r }))
    .catch((e) => rt.ho?.at === at && (rt.ho = { at, error: e.message }))
    .finally(() => ctx.refreshTab(tab));
}
function handOverView(p, tab) {
  const rt = tab.rt;
  const ho = rt.ho;
  if (!ho) return '';
  const cancel = btn({ label: 'Cancel', run: () => ((rt.ho = null), ctx.refreshTab(tab)) });
  if (ho.loading) return h('div', { class: 'card' }, h('h3', {}, `Hand ${ho.at}/ over?`), h('p', { class: 'meta' }, 'looking at its branches, stashes and ignored files…'), cancel);
  if (ho.error) return h('div', { class: 'card fail' }, h('h3', {}, `${ho.at}/ cannot be handed over`), h('p', {}, ho.error), cancel);
  const r = ho.report;
  const blocked = (r.blockers ?? []).length > 0;
  const hows = {};
  for (const b of r.branches ?? []) hows[b.how] = (hows[b.how] ?? 0) + 1;
  const kept = (r.ignored ?? []).filter((x) => !x.built);
  const lines = [
    `${(r.branches ?? []).length} branch${(r.branches ?? []).length === 1 ? '' : 'es'}${Object.keys(hows).length ? ` (${Object.entries(hows).map(([k, n]) => `${n} ${{ new: 'only here', same: 'the same there', ahead: 'ahead of the shared clone', behind: 'behind it', diverged: 'diverged' }[k] ?? k}`).join(', ')})` : ''} into the shared clone`,
    r.stashes ? `${r.stashes} stash${r.stashes > 1 ? 'es' : ''}, kept as refs (refs/atf/stash/…)` : '',
    r.tags ? `${r.tags} tag${r.tags > 1 ? 's' : ''}` : '',
    kept.length ? `kept aside in .atf/kept: ${kept.map((x) => x.path).join(', ')}` : '',
    `${ho.at}/ becomes a link to the shared clone’s checkout to read`,
  ].filter(Boolean);
  const go = () => {
    rt.ho = { ...ho, working: true };
    ctx.refreshTab(tab);
    api('handover', { root: p.root, plan: p.id, at: ho.at })
      .then(must)
      .then((x) => ((rt.ho = null), toast(`${ho.at}/ handed over: ${size(x.freed ?? r.size)} freed; it is a link to the shared clone now`)))
      .catch((e) => ((rt.ho = { at: ho.at, error: e.message }), toast(e.message)))
      .finally(() => ((rt.disk = null), ctx.refreshTab(tab)));
  };
  return h('div', { class: `card${blocked ? ' fail' : ''}` },
    h('h3', {}, blocked ? `${ho.at}/ cannot be handed over yet` : `Hand ${ho.at}/ over to the shared clone?`),
    h('ul', {}, ...lines.map((l) => h('li', {}, l))),
    blocked ? h('p', {}, ...r.blockers.map((b) => h('span', { class: 'c-yellow' }, b, h('br')))) : '',
    h('div', { class: 'toolbar' },
      blocked ? btn({ label: 'Check again', run: () => askHandOver(p, tab, ho.at) }) : btn({ label: ho.working ? 'Handing over…' : `Hand over (${size(r.size)} freed)`, primary: true, run: ho.working ? () => {} : go }),
      cancel));
}
/** Who was invited to the shared plan (src/invite.mjs): joined, or not yet (Withdraw). */
function invitesRows(p, tab) {
  const all = p.team?.invites ?? [];
  if (!all.length) return '';
  const withdraw = (x) =>
    api('invite', { root: p.root, plan: p.id, email: x.email, withdraw: true })
      .then(must)
      .then(() => toast(`the invite of ${x.email} is withdrawn`))
      .catch((e) => toast(e.message, true))
      .finally(() => ctx.refreshTab(tab));
  return h('div', { class: 'rows invites' }, h('div', { class: 'meta' }, 'Invited'),
    all.map((x) =>
      h('div', { class: 'r' },
        h('span', {}, x.email),
        x.joined ? h('span', { class: 'c-green' }, `joined ${ago(x.joined)} ago`) : h('span', { class: 'c-yellow' }, 'not joined yet'),
        h('span', { class: 'dim' }, `invited ${ago(x.ts)} ago${x.by ? ` by ${ctx.whoOf(p, x.by)}` : ''}${x.note ? ` · “${x.note}”` : ''}`),
        x.joined || p.away ? '' : h('a', { class: 'dim', title: 'take the invite back: it leaves their invites', onclick: () => withdraw(x) }, 'Withdraw'))));
}
/**
 * Invite someone to the shared plan (/api/invite, src/invite.mjs): by their email, a line for
 * them. Nothing is sent: their atf-web shows it (Needs you, Join a shared plan); you tell them.
 */
function inviteView(p, tab) {
  const rt = tab.rt;
  if (!rt.invite) return h('div', { class: 'toolbar' }, btn({ label: 'Invite…', tip: 'ask someone on your team to join this plan: their atf-web shows it', run: () => ((rt.invite = { email: '', note: '' }), ctx.refreshTab(tab), setTimeout(() => document.querySelector('.invite-email')?.focus(), 0)) }));
  const send = () => {
    if (!rt.invite || rt.invite.working) return;
    document.activeElement?.blur?.(); // the field let go first: the page waits with redrawing while a field there is typed in
    if (!rt.invite.email.trim()) return toast('their email, as their ATF knows them (git user.email)', true);
    rt.invite.working = true;
    ctx.refreshTab(tab);
    api('invite', { root: p.root, plan: p.id, email: rt.invite.email.trim(), note: rt.invite.note.trim() || null })
      .then(must)
      .then((r) => ((rt.invite = null), toast(`${r.email} ${r.again ? 'invited again' : 'invited'}: their atf-web shows it; tell them`)))
      .catch((e) => (rt.invite && (rt.invite.working = false), toast(e.message, true)))
      .finally(() => ctx.refreshTab(tab));
  };
  const keys = (e) => {
    if (e.key === 'Enter' && (e.target.tagName === 'INPUT' || e.ctrlKey || e.metaKey)) (e.preventDefault(), send());
    if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), e.target.blur(), (rt.invite = null), ctx.refreshTab(tab));
  };
  // the team's people as you type (/api/people), less those on the plan or invited already
  const taken = new Set([...Object.keys(p.team?.names ?? {}), ...(p.team?.invites ?? []).filter((x) => !x.joined).map((x) => x.email)].map((e) => e.toLowerCase()));
  const listId = `invite-people-${p.id}`;
  const options = () => (rt.invite?.people ?? []).filter((x) => !taken.has(x.email)).map((x) => h('option', { value: x.email, label: x.name ? `${x.name} <${x.email}>` : x.email }, x.name ?? ''));
  if (!rt.invite.people) {
    rt.invite.people = [];
    // filled in place: the page does not redraw while the field is typed in
    api('people')
      .then((r) => rt.invite && ((rt.invite.people = r.people ?? []), document.getElementById(listId)?.replaceChildren(...options())))
      .catch(() => {});
  }
  const people = h('datalist', { id: listId }, options());
  const email = h('input', { class: 'field invite-email', type: 'email', list: listId, placeholder: 'their name or email', spellcheck: 'false', autocomplete: 'off', oninput: (e) => (rt.invite.email = e.target.value), onkeydown: keys });
  email.value = rt.invite.email;
  const note = h('textarea', { class: 'addrepo', rows: 2, placeholder: 'a line for them (optional): why, what you would like them to look at', oninput: (e) => (rt.invite.note = e.target.value), onkeydown: keys });
  note.value = rt.invite.note;
  return h('div', { class: 'icompose' }, email, people, note,
    h('div', { class: 'row' },
      h('button', { class: `btn primary${rt.invite.working ? ' working' : ''}`, disabled: rt.invite.working ? true : null, onclick: send }, rt.invite.working ? 'Inviting…' : 'Invite'),
      h('button', { class: 'btn', onclick: () => ((rt.invite = null), ctx.refreshTab(tab)) }, 'Cancel'),
      h('span', { class: 'hint' }, 'nothing is sent: their atf-web shows it, you tell them · ⏎ invites · esc cancels')));
}
/** Add a repository the plan uses (/api/repos/add, src/planrepos.mjs): its URL or a clone of it, why on the next line. */
function addRepoView(p, tab) {
  const rt = tab.rt;
  if (!rt.addRepo) return h('div', { class: 'toolbar' }, btn({ label: 'Add a repository…', tip: 'one the plan’s tasks change or read: by its URL, or a clone of it here', run: () => ((rt.addRepo = { text: '' }), ctx.refreshTab(tab), setTimeout(() => document.querySelector('textarea.addrepo')?.focus(), 0)) }));
  const send = () => {
    if (!rt.addRepo || rt.addRepo.working) return;
    document.activeElement?.blur?.(); // the field let go first: the page waits with redrawing while a field there is typed in
    const [first, ...rest] = (rt.addRepo.text ?? '').split('\n');
    if (!first.trim()) return toast('its URL, or a clone of it (a folder in the project)', true);
    rt.addRepo.working = true;
    ctx.refreshTab(tab);
    api('repos/add', { root: p.root, plan: p.id, repo: first.trim(), why: rest.join(' ').trim() || null })
      .then(must)
      .then((r) => ((rt.addRepo = null), toast(`${r.registered ? 'the plan’s now' : 'already the plan’s'}: ${r.repo.name} (${r.link?.how === 'linked' ? 'its checkout linked into the plan’s folder' : r.link?.how === 'clone' ? 'a clone of it is there already' : r.link?.how ?? ''})`)))
      .catch((e) => (rt.addRepo && (rt.addRepo.working = false), toast(e.message, true)))
      .finally(() => ((rt.disk = null), ctx.refreshTab(tab)));
  };
  const ta = h('textarea', {
    class: 'addrepo',
    rows: 2,
    placeholder: 'its URL (git@…, https://…) or a clone of it here (a folder in the project)\nwhy the plan uses it (optional)',
    oninput: (e) => (rt.addRepo.text = e.target.value),
    onkeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.preventDefault(), send());
      if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), e.target.blur(), (rt.addRepo = null), ctx.refreshTab(tab));
    },
  });
  ta.value = rt.addRepo.text ?? '';
  return h('div', { class: 'icompose' }, ta,
    h('div', { class: 'row' },
      h('button', { class: `btn primary${rt.addRepo.working ? ' working' : ''}`, disabled: rt.addRepo.working ? true : null, onclick: send }, rt.addRepo.working ? 'Adding…' : 'Add'),
      h('button', { class: 'btn', onclick: () => ((rt.addRepo = null), ctx.refreshTab(tab)) }, 'Cancel'),
      h('span', { class: 'hint' }, 'cloned here if this devpod has none · ⌘/ctrl+⏎ adds · esc cancels')));
}
/** Repositories (src/workspace.mjs, repositoriesOf) as rows: name, where it is, its tasks (each opens), here or not. */
function reposRows(p, repos, { tasks = true } = {}) {
  return h('div', { class: 'rows' }, repos.map((r) => {
    const branches = [...new Set(r.tasks.map((x) => x.branch).filter(Boolean))];
    return h('div', { class: 'r repo' },
      h('span', { class: 'dim' }, '⎇'),
      h('span', { class: 'm' },
        folderLink(p, r.at, h('b', {}, r.name), `${r.url ?? r.path ?? ''}`),
        // one the plan lists that no task changes: read (atf plan repo add); why it was added
        tasks && !r.tasks.length ? h('span', { class: 'dim' }, '  read') : '',
        r.found ? h('span', { class: 'c-yellow', title: `cloned into ${r.foundAt ?? 'the plan’s folder'}/ behind ATF’s back (a person, an agent running git clone); taken in by its remote URL` }, '  found') : '',
        r.why && !r.found ? h('span', { class: 'dim' }, ` · ${r.why}`) : '',
        // its tasks, one per line under its name
        tasks ? h('span', { class: 'rtasks' }, ...r.tasks.map((x) => h('a', { class: 'rtask', title: `${x.title}${x.how === 'changed' ? '' : ' · its checkout of it, in its task directory; no changes ended there yet'}`, onclick: (e) => (e.stopPropagation(), ctx.openTask(p, x.task)) }, x.task, x.how === 'changed' ? '' : h('span', { class: 'dim' }, ' (checkout)'), x.person && p.st.shared ? h('span', { class: 'dim' }, ` ${ctx.whoOf(p, x.person)}`) : '', x.branch ? h('span', { class: 'dim mono' }, ' ', folderLink(p, x.dir, `⎇ ${x.branch}`, `${x.task}'s worktree of ${r.name}`)) : ''))) : '',
        !tasks && branches.length ? h('span', { class: 'dim mono' }, `  ⎇ ${branches.join(', ')}`) : ''),
      h('span', { class: r.here === false ? 'c-yellow' : 'dim' }, r.here === false ? 'not on this devpod' : r.here ? 'here' : ''),
    );
  }));
}
/** Changes taken from a task's pushed branch (its snapshots were made on another devpod). */
function elsewhereNote(sets) {
  const away = (sets ?? []).filter((x) => x.elsewhere);
  if (!away.length) return '';
  return h('p', { class: 'meta' }, `Worked on another devpod: ${away.map((x) => `${x.rel || x.repo} from its pushed branch ${x.branch}`).join(', ')} (what it pushed, not what is there now).`);
}

/** A shared plan's document: its versions, newest first; one opened shows what it changed. */
function docVersPage(tab, p) {
  const rt = tab.rt;
  const vers = [...(p.st.docvers?.[tab.path] ?? [])].map((v, i) => ({ ...v, n: i + 1 }));
  rt.n ??= vers.length;
  const want = `${rt.n}`;
  if (rt.for !== want && !rt.loading && vers.length) {
    rt.loading = true;
    api(`docdiff?${q({ root: p.root, plan: p.id, path: tab.path, b: rt.n })}`)
      .then((r) => Object.assign(rt, { diff: r, for: want, error: null }))
      .catch((e) => Object.assign(rt, { error: e.message, for: want }))
      .finally(() => ((rt.loading = false), ctx.refreshTab(tab)));
  }
  const head = h('div', { class: 'vhead' }, h('div', { class: 'vtitle' }, h('span', { class: 'dim' }, 'versions  '), h('b', {}, tab.path)), h('div', { class: 'vtools' }, h('button', { class: 'btn', onclick: () => ctx.openFile(p, `.atf/plans/${p.id}/docs/${tab.path}`) }, 'Open it')));
  const list = h('div', { class: 'rows' }, [...vers].reverse().map((v) =>
    h('div', { class: `r click${v.n === rt.n ? ' on' : ''}`, onclick: () => ((rt.n = v.n), ctx.refreshTab(tab)) },
      h('span', { class: 'dim mono' }, `#${v.n}`),
      h('span', { class: 'm' }, v.deleted ? h('span', { class: 'c-red' }, 'deleted') : `${v.size ?? '?'} bytes`, v.base === null && v.n > 1 && !v.deleted ? h('span', { class: 'dim' }, ' · new') : ''),
      h('span', { class: 'dim' }, `${ctx.whoOf(p, v.person ?? v.actor)} · ${ago(v.ts)} ago`),
    ),
  ));
  const body = h('div', { class: 'vbody' });
  if (!vers.length) body.append(h('p', { class: 'meta' }, 'No versions recorded: it is not shared yet, or was never changed since.'));
  else if (rt.error) body.append(h('p', { class: 'c-red' }, rt.error));
  else if (!rt.diff || rt.for !== want) body.append(h('p', { class: 'meta' }, 'loading…'));
  else if (rt.diff.binary) body.append(h('p', { class: 'meta' }, `A binary file: ${rt.diff.a} → ${rt.diff.b} bytes.`));
  else body.append(h('p', { class: 'meta' }, `#${rt.n}${rt.n > 1 ? ` against #${rt.n - 1}` : ', the first'}`), rt.diff.text ? diffBlock(rt.diff.text, h) : h('p', { class: 'meta' }, 'no change in content'));
  return h('div', {}, head, list, body);
}

// ---------------------------------------------------------------- files and diffs
function filePage(tab, p) {
  const rt = tab.rt;
  if (!rt.file && !rt.loading) {
    rt.loading = true;
    api(`file?${q({ root: p.root, path: tab.path })}`)
      .then((f) => Object.assign(rt, { file: f, mode: rt.mode ?? (isMd(f.path) ? 'rendered' : 'source') }))
      .catch((e) => (rt.error = e.message))
      .finally(() => ((rt.loading = false), ctx.refreshTab(tab)));
  }
  const f = rt.file;
  const md = f && isMd(f.path);
  const head = h(
    'div',
    { class: 'vhead' },
    h('div', { class: 'vtitle' }, h('b', {}, tab.path), f ? h('span', { class: 'dim' }, `  ${(f.size / 1024).toFixed(f.size < 10240 ? 1 : 0)} KB${f.truncated ? ' · first 2 MB' : ''}`) : ''),
    h(
      'div',
      { class: 'vtools' },
      (ctx.fileOpeners?.() || []).map((o) => h('button', { class: 'btn', title: `open it in the ${o.title} workspace (the details close)`, onclick: () => o.run(p.root, tab.path) }, `${o.icon || '▣'} Open in ${o.title}`)),
      md ? h('button', { class: 'btn', onclick: () => ((rt.mode = rt.mode === 'rendered' ? 'source' : 'rendered'), ctx.refreshTab(tab)) }, rt.mode === 'rendered' ? 'Source' : 'Rendered') : '',
      h('button', { class: 'btn', title: 'read it again', onclick: () => ((rt.file = null), ctx.refreshTab(tab)) }, '↻'),
    ),
  );
  // the file drawn once: a redraw (the plan changed) keeps it as it is, drawn again only
  // when the file was read again, shown otherwise (rendered, source), the theme or a search changed
  const key = f && !rt.error ? [rt.mode, document.getElementById('theme')?.getAttribute('href'), tab.find?.n ?? ''].join('\n') : null;
  if (key && rt.drawn?.f === f && rt.drawn.key === key) return h('div', {}, head, rt.drawn.body);
  const body = h('div', { class: 'vbody' });
  if (rt.error) body.append(h('p', { class: 'c-red' }, rt.error));
  else if (!f) body.append(h('p', { class: 'meta' }, 'loading…'));
  else if (f.binary) body.append(h('p', { class: 'meta' }, 'A binary file: not shown.'));
  else if (md && rt.mode === 'rendered') body.append(renderMarkdown(f.text, { onLink: (href) => ctx.openFile(p, joinPath(tab.path, href)) }));
  else body.append(codeBlock(f.text, langOf(f.path), h));
  // a search's hit (openFile's find): its terms marked; scrolled to it once (a redraw leaves the scroll as it is)
  if (tab.find?.terms?.length && f?.text != null && !f.binary) {
    markTerms(body, tab.find.terms);
    if (rt.foundN !== tab.find.n) {
      rt.foundN = tab.find.n;
      requestAnimationFrame(() => goToHit(body, tab.find));
    }
  }
  rt.drawn = key ? { f, key, body } : null;
  return h('div', {}, head, body);
}
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Every occurrence of `terms` (any case) in `root`'s text, in a <mark class="find">. */
function markTerms(root, terms) {
  const re = new RegExp(terms.map((t) => t.split(' ').map(reEsc).join('\\s+')).join('|'), 'gi');
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n = walk.nextNode(); n && nodes.length < 5000; n = walk.nextNode()) if (n.nodeValue.trim()) nodes.push(n);
  let marks = 0;
  for (const n of nodes) {
    const v = n.nodeValue;
    re.lastIndex = 0;
    if (!re.test(v) || marks > 2000) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let at = 0;
    for (const m of v.matchAll(re)) {
      if (!m[0]) break;
      frag.append(v.slice(at, m.index), h('mark', { class: 'find' }, m[0]));
      at = m.index + m[0].length;
      marks++;
    }
    frag.append(v.slice(at));
    n.replaceWith(frag);
  }
}
/** The hit `find` ({terms, line, text}) scrolled into the middle and flashed: in rendered Markdown the block that holds its line's words, in source its line. */
function goToHit(body, find) {
  const norm = (s) => s.toLowerCase().replace(/\]\([^)]*\)/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
  const all = (s) => find.terms.every((t) => s.toLowerCase().replace(/\s+/g, ' ').includes(t));
  let at = null;
  const pre = body.querySelector('.code .src');
  if (pre) {
    const lh = parseFloat(getComputedStyle(pre).lineHeight) || 18;
    const top = (find.line - 1) * lh - lh / 2;
    at = [...pre.querySelectorAll('mark.find')].find((m) => m.offsetTop - pre.offsetTop >= top) ?? null;
  } else {
    const want = norm(String(find.text ?? '').replace(/…/g, '')).slice(0, 80);
    const blocks = [...body.querySelectorAll('p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote, dt, dd')];
    const leaf = (xs) => xs.sort((a, b) => a.textContent.length - b.textContent.length)[0] ?? null;
    at = (want && leaf(blocks.filter((b) => norm(b.textContent).includes(want)))) || blocks.find((b) => all(b.textContent)) || null;
  }
  at ??= body.querySelector('mark.find');
  if (!at) return;
  at.scrollIntoView({ block: 'center' });
  at.classList.add('found');
  setTimeout(() => at.classList.remove('found'), 1600);
}
/** A link in document `from` (project-relative) to `href`: the project-relative path. */
export function joinPath(from, href) {
  const parts = from.split('/').slice(0, -1);
  for (const seg of href.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

function diffPage(tab, p) {
  const rt = tab.rt;
  if (rt.text == null && !rt.loading) {
    rt.loading = true;
    api(`diff?${q({ root: p.root, plan: p.id, task: tab.task, file: tab.file })}`)
      .then((r) => (rt.text = r.text))
      .catch((e) => (rt.error = e.message))
      .finally(() => ((rt.loading = false), ctx.refreshTab(tab)));
  }
  const label = tab.file ?? (tab.task ? `${tab.task} ${p.st.tasks[tab.task]?.title ?? ''}` : ctx.planTitle(p));
  const head = h('div', { class: 'vhead' }, h('div', { class: 'vtitle' }, h('span', { class: 'dim' }, 'changes  '), h('b', {}, label)), h(
      'div',
      { class: 'vtools' },
      // one file's diff: open it in a workspace (Files) with this diff shown there
      tab.file ? (ctx.fileOpeners?.() || []).map((o) => h('button', { class: 'btn', title: `this diff in the ${o.title} workspace (the details close)`, onclick: () => o.run(p.root, tab.file, { diff: { key: p.key, task: tab.task ?? null } }) }, `${o.icon || '▣'} Open in ${o.title}`)) : '',
      tab.file ? h('button', { class: 'btn', onclick: () => ctx.openFile(p, tab.file, { preview: false }) }, 'Open file') : '', h('button', { class: 'btn', title: 'again', onclick: () => ((rt.text = null), ctx.refreshTab(tab)) }, '↻')));
  const body = h('div', { class: 'vbody' });
  const c = ctx.changesOf(p);
  const level = tab.task ? c?.tasks?.[tab.task] : c?.plan;
  body.append(elsewhereNote(level?.sets) || '');
  if (rt.error) body.append(h('p', { class: 'c-red' }, rt.error));
  else if (rt.text == null) body.append(h('p', { class: 'meta' }, 'loading…'));
  else body.append(diffBlock(rt.text, h));
  return h('div', {}, head, body);
}

// ---------------------------------------------------------------- live
const segs = (list) => list.map(([text, style]) => h('span', { class: style ? style.split(' ').map((x) => `st-${x}`).join(' ') : '' }, text));

/** A task's live view: polled while shown (every 1.5 s while a run is active). */
async function liveTick(tab) {
  const rt = tab.rt;
  clearTimeout(rt.timer);
  rt.timer = null;
  const p = ctx.planByKey(tab.pk);
  if (!p?.st || rt.stopped) return;
  try {
    const list = await api(`live?${q({ root: p.root, plan: p.id, task: tab.task })}`);
    rt.runs = list.runs;
    rt.earlierText = list.earlierText;
    const x = rt.runs.find((r) => r.ref === tab.ref) || rt.runs[0];
    if (x) {
      tab.ref = x.ref;
      const raw = rt.raw || !x.view;
      rt.data = await api(`live/run?${q({ root: p.root, plan: p.id, task: tab.task, ref: x.ref, ...(raw ? { raw: 1 } : {}), ...(rt.item != null ? { item: rt.item } : {}) })}`);
      rt.error = null;
    } else rt.data = null;
  } catch (e) {
    rt.error = e.message;
  }
  if (rt.stopped) return;
  ctx.refreshTab(tab);
  rt.timer = setTimeout(() => liveTick(tab), rt.runs?.some((r) => r.active) ? 1500 : 5000);
}
function livePage(tab, p) {
  const rt = tab.rt;
  // polling: while the tab is shown; stopped when it is hidden or closed
  rt.hidden ??= () => ((rt.stopped = true), clearTimeout(rt.timer), (rt.timer = null));
  rt.dispose ??= rt.hidden;
  if (rt.stopped || (!rt.timer && !rt.started)) {
    rt.stopped = false;
    rt.started = true;
    rt.follow = true;
    liveTick(tab);
  }
  const t = p.st.tasks[tab.task];
  const runs = rt.runs || [];
  const x = runs.find((r) => r.ref === tab.ref);
  const i = runs.indexOf(x);
  const when = !x ? '' : x.active ? `${x.approval ? 'waiting for your approval' : x.waiting ? 'waiting' : 'running'} ${ago(x.since)}` : x.exit != null ? `exit ${x.exit}${x.duration_ms ? ` · took ${Math.round(x.duration_ms / 1000)}s` : ''} · ${ago(x.ts)} ago` : x.live ? 'live file' : '';
  const raw = rt.raw || (x && !x.view);
  const step = (d) => {
    if (!runs.length) return;
    tab.ref = runs[(i + d + runs.length) % runs.length].ref;
    rt.item = null;
    rt.follow = true;
    liveTick(tab);
  };
  rt.step = step;
  rt.toggleRaw = () => ((rt.raw = !rt.raw), (rt.item = null), (rt.follow = true), liveTick(tab));
  const head = h(
    'div',
    { class: 'vhead' },
    h('div', { class: 'vtitle' }, h('a', { onclick: () => ctx.openTask(p, tab.task, { preview: false }) }, h('b', {}, `${tab.task} `), t?.title ?? ''), runs.length > 1 ? h('span', { class: 'dim' }, `   run ${i + 1} of ${runs.length}`) : ''),
    h(
      'div',
      { class: 'vtools' },
      runs.length > 1 ? h('button', { class: 'btn', title: 'previous run ([)', onclick: () => step(-1) }, '‹') : '',
      runs.length > 1 ? h('select', { class: 'btn', onchange: (e) => ((tab.ref = e.target.value), (rt.item = null), (rt.follow = true), liveTick(tab)) }, runs.map((r) => h('option', { value: r.ref, selected: r.ref === tab.ref ? true : null }, `${runGlyph(r)} ${r.kind} · ${r.active ? 'now' : ago(r.ts) + ' ago'}`))) : '',
      runs.length > 1 ? h('button', { class: 'btn', title: 'next run (])', onclick: () => step(1) }, '›') : '',
      x?.view ? h('button', { class: 'btn', onclick: rt.toggleRaw }, rt.raw ? 'View' : 'Output') : '',
      rt.item != null ? h('button', { class: 'btn', onclick: () => ((rt.item = null), liveTick(tab)) }, '← back') : '',
    ),
    x ? h('div', { class: 'vrun' }, h('span', { class: runClass(x) }, `${runGlyph(x)} ${x.kind}`), h('span', { class: 'dim' }, `  ${when}  `), h('span', { class: runClass(x) }, x.summary.line || '')) : '',
    x ? h('div', { class: 'vcmd dim' }, x.cmd ? `$ ${String(x.cmd).split('\n')[0]}` : x.ref) : '',
  );
  const body = h('div', { class: 'vbody' });
  if (!rt.runs) body.append(h('p', { class: 'meta' }, 'loading…'));
  else if (!runs.length) body.append(h('p', { class: 'meta' }, `Nothing live on ${tab.task} yet: the builds, tests and pipelines its agent runs show here.`));
  else if (rt.error) body.append(h('p', { class: 'c-red' }, rt.error));
  else if (rt.data?.item) body.append(h('div', { class: 'lines' }, rt.data.item.map((l) => h('div', { class: 'ln' }, segs(l)))));
  else if (raw) {
    const text = rt.data?.raw;
    if (text == null) body.append(h('p', { class: 'meta' }, 'no output (yet)'));
    else body.append(h('pre', { class: 'raw' }, text.split('\n').slice(-4000).map((l) => h('div', { class: /\b(ERROR|FAIL(ED|URE)?)\b/.test(l) ? 'c-red' : /\bWARN(ING)?\b/.test(l) ? 'c-yellow' : '' }, l || ' '))));
  } else if (rt.data?.lines) {
    rt.folded ??= new Map();
    const box = h('div', { class: 'lines' });
    let folded = false;
    for (const l of rt.data.lines) {
      if (l.section) {
        const s = l.section;
        folded = rt.folded.has(s) ? rt.folded.get(s) : l.folded;
        const f = folded;
        box.append(h('div', { class: 'ln sechead', onclick: () => (rt.folded.set(s, !f), ctx.refreshTab(tab)) }, h('span', { class: 'c-cyan' }, f ? '▸ ' : '▾ '), segs(l.segs)));
        continue;
      }
      if (folded) continue;
      box.append(h('div', { class: `ln${l.item != null ? ' it' : ''}`, title: l.item != null ? 'details' : null, onclick: l.item != null ? () => ((rt.item = l.item), liveTick(tab)) : null }, segs(l.segs)));
    }
    body.append(box);
  }
  const page = h('div', {}, head, body);
  // the output of a running command: follow its end while you are at its end
  requestAnimationFrame(() => {
    const doc = page.parentElement;
    if (!doc || !raw) return;
    const atEnd = rt.atEnd ?? true;
    if (rt.follow || atEnd) doc.scrollTop = doc.scrollHeight;
    rt.follow = false;
    doc.onscroll = () => ((tab.rt.scroll = doc.scrollTop), (rt.atEnd = doc.scrollHeight - doc.scrollTop - doc.clientHeight < 40));
  });
  return page;
}

// ---------------------------------------------------------------- a terminal as a tab
function renderTerm(tab, el, p) {
  el.classList.add('term-doc');
  if (!ctx.sessionExists(tab.session)) {
    el.replaceChildren(h('div', { class: 'placeholder' }, h('div', {}, `${tab.name}'s session has ended.`), p?.open ? h('div', {}, h('button', { class: 'btn', onclick: () => ctx.openPlan(p, { preview: false }) }, 'Open the plan')) : ''));
    return;
  }
  for (const c of [...el.children]) if (!c.classList.contains('term')) c.remove();
  ctx.placeTerminal(tab.session, el, tab);
}
