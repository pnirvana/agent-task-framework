// Plans workspace (docs/plans-workspace-design.md): every plan in an index on the left
// (closed ones too, sorted by a column you pick, filtered); the one picked in the middle, made
// for big plans: an overview (the tree folded to its parts, each with its progress, a state
// filter), its timeline (what happened, by day) and a search over all of it (when was X
// done?); the details docked on the right as an inspector, following the cursor. What
// changed since you last read a plan is marked in place; nothing moves on its own.
import { QUIET_MS as QUIET, outcome, changedSince, filterRows, sortRows, keepOrder, partStats, keepTasks, teamItems, timeline, lanes, span, terms, SOURCES, documents, findTasks, docText, usageRows, usageValue, USAGE_SORTS, usageSeries, usageScatter } from './plan.mjs';

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false && c !== '') e.append(c instanceof Node ? c : String(c));
  return e;
}

// a plan's colour, as the cockpit's (public/app.js colourOf): the same plan, the same colour
const COLOURS = ['blue', 'mauve', 'teal', 'peach', 'flamingo', 'sapphire', 'green', 'yellow'];
function colourOf(key) {
  let x = 0;
  for (const ch of key) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  return `color-mix(in srgb, var(--${COLOURS[x % COLOURS.length]}) 70%, transparent)`;
}
const STATE = { todo: 'to do', in_progress: 'at work', review: 'in review', blocked: 'waiting', done: 'done', failed: 'failed', cancelled: 'cancelled' };
const PLAN_STATE = { active: 'active', paused: 'paused', completed: 'completed', failed: 'failed', cancelled: 'cancelled' };
function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - Date.parse(ts)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString();
}
const when = (ts) => (ts ? new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const LAYOUT = (k) => `atf.layout.plans.${k}`;
const SEEN = 'atf.plans.seen'; // plan key -> the last seq read
const seenAll = () => {
  try {
    return JSON.parse(localStorage.getItem(SEEN) || '{}');
  } catch {
    return {};
  }
};
const seenOf = (key) => seenAll()[key];
function setSeen(key, seq) {
  const all = seenAll();
  all[key] = seq;
  localStorage.setItem(SEEN, JSON.stringify(all));
}

export async function search(atf, q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const r = await atf.fetch('index').catch(() => ({ rows: [] }));
  return r.rows
    .filter((x) => words.every((w) => `${x.title} ${x.project} ${x.goal}`.toLowerCase().includes(w)))
    .slice(0, 8)
    .map((x) => ({ label: x.title, detail: `read the plan · ${x.project}${x.open ? '' : ` · ${x.status}`}`, icon: '▦', run: async () => (await atf.switchTo('plans'), PICK?.(x.key)) }));
}
let PICK = null; // the mounted workspace's pick(key), for the search
let OPEN = null; // the mounted workspace's: what openPlan asked for, shown
let pendingOpen = null; // {key, task}: asked before it was mounted (or while loading)
/** A plan shown here, a task of it marked (the details' "In Plans"; "opens": ["plan"]). */
export async function openPlan(atf, key, opts = {}) {
  pendingOpen = { key, task: opts.task ?? null };
  await atf.switchTo('plans');
  await OPEN?.();
}

export default function mount(host, atf) {
  if (!document.getElementById('ws-plans-css')) document.head.append(el('link', { id: 'ws-plans-css', rel: 'stylesheet', href: '/ws/plans/plans.css' }));
  const S = {
    rows: [], // the index's rows, as the server sent them
    order: [], // their keys in the order shown (kept while plans change)
    sort: localStorage.getItem(LAYOUT('sort')) || 'activity',
    desc: localStorage.getItem(LAYOUT('desc')) !== 'false',
    show: localStorage.getItem(LAYOUT('show')) || 'open',
    q: '',
    sel: localStorage.getItem(LAYOUT('sel')) || null, // the plan read
    doc: null, // {root, project, plan} of the plan read
    loading: false,
    error: null,
    seen: null, // what had been read of the plan shown, when it was opened (its marks)
    shownTask: null, // the task the inspector shows (of the plan read)
    range: localStorage.getItem(LAYOUT('range')) || 'all', // the Lanes' time shown: the whole plan, or its last 7 d, 24 h, 3 h
    mode: localStorage.getItem(LAYOUT('mode')) || 'tree', // the plan as 'tree' (Overview) or 'time' (Timeline)
    filter: 'all', // the overview's state filter: all | left | working | waiting | done
    unfold: new Set(), // the parts unfolded in the overview
    q2: '', // the Search's words (kept from plan to plan)
    src: 'all', // the Search's source shown: all | log | docs | written | scratch | runs
    dq: '', // the Documents view's filter (their names, paths)
    dgroup: 'all', // the Documents view's group shown: all | plan | written | mentioned
    usage: null, // the Usage view's last answer: {key (plan), at, data, rated} | {key, at, error} | {key, loading}
    uopen: new Set(), // Usage: the tasks whose steps show, the steps (T3#2) whose models and agents
    ufold: new Set(), // Usage: the parts whose tasks do not show
    usort: 'order', // Usage: the plan's order, or cost|tokens|time-desc|asc (plan.mjs USAGE_SORTS)
    found: null, // the Search's last answer: {for: plan key|words, plan, q, seq (the plan's then), log, files, counts, by, ms, more} | {…, error}
    finding: null, // the plan key|words asked for and not answered yet
    curKey: null, // the row under the cursor (data-key)
    more: false, // the timeline past its first rows
    insp: Number(localStorage.getItem(LAYOUT('insp'))) || 560, // the inspector's width
    docked: false, // the details docked in the inspector column (room for three columns)
    side: localStorage.getItem(LAYOUT('side')) !== 'hidden',
    width: Number(localStorage.getItem(LAYOUT('width'))) || 340,
  };

  // ---------------------------------------------------------------- layout
  const filter = el('input', { class: 'px-field', type: 'search', placeholder: 'Filter plans  i', spellcheck: 'false', oninput: () => ((S.q = filter.value), drawIndex()), onkeydown: (e) => {
    if (e.key === 'Escape') (filter.value ? ((filter.value = ''), (S.q = ''), drawIndex()) : filter.blur()), e.stopPropagation();
    if (e.key === 'Enter' || e.key === 'ArrowDown') e.preventDefault(), filter.blur(), move(0);
  } });
  const shows = el('div', { class: 'px-seg', role: 'tablist' });
  const sorts = el('div', { class: 'px-sorts' });
  const list = el('div', { class: 'px-list', tabindex: '-1' });
  const side = el('aside', { class: 'px-side' }, el('div', { class: 'px-top' }, filter, shows, sorts), list);
  const grip = el('div', { class: 'px-grip g1', title: 'drag: the index wider or narrower' });
  const main = el('main', { class: 'px-main' });
  // the inspector: the details docked here (atf.inspector), beside the document
  const grip2 = el('div', { class: 'px-grip g2', title: 'drag: the inspector wider or narrower' });
  const insp = el('section', { class: 'px-insp' }, el('div', { class: 'px-insp-empty' }, 'Click a task to inspect it here: its actions, live runs and changes.', el('br'), el('span', { class: 'dim' }, 'j k: the next and previous task')));
  const root = el('div', { class: 'px' }, side, grip, main, grip2, insp);
  host.append(root);
  const DOC_MIN = 420; // the document's narrowest beside the inspector
  const INSP_MIN = 380;
  const applySide = () => {
    root.style.setProperty('--px-side', `${S.width}px`);
    root.classList.toggle('noside', !S.side);
    fit();
  };
  /** Three columns where there is room (the details docked beside the document), else the details slide in as elsewhere. */
  function fit() {
    if (!root.clientWidth) return; // not shown: as it was
    const room = root.clientWidth - (S.side ? S.width + 5 : 0) - 5;
    const dock = room >= DOC_MIN + INSP_MIN;
    if (dock) root.style.setProperty('--px-insp', `${Math.round(Math.max(INSP_MIN, Math.min(S.insp, room - DOC_MIN)))}px`);
    root.classList.toggle('noinsp', !dock);
    if (dock === S.docked) return;
    S.docked = dock;
    atf.inspector(dock ? insp : null);
    if (dock && S.sel && !atf.details()) atf.openPlan(S.sel, { replace: false }); // nothing shown yet: the plan read
  }
  new ResizeObserver(fit).observe(root);
  grip2.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip2.setPointerCapture(e.pointerId);
    grip2.classList.add('drag');
    const x0 = e.clientX, w0 = insp.offsetWidth;
    const mv = (ev) => ((S.insp = Math.round(Math.max(INSP_MIN, w0 + x0 - ev.clientX))), fit());
    const up = () => (grip2.removeEventListener('pointermove', mv), grip2.classList.remove('drag'), localStorage.setItem(LAYOUT('insp'), String(S.insp)));
    grip2.addEventListener('pointermove', mv);
    grip2.addEventListener('pointerup', up, { once: true });
  });
  applySide();
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('drag');
    const x0 = e.clientX, w0 = S.width; // by how far it moved: the same with the page zoomed
    const mv = (ev) => ((S.width = Math.round(Math.min(Math.max(w0 + ev.clientX - x0, 220), root.clientWidth - DOC_MIN))), applySide());
    const up = () => (grip.removeEventListener('pointermove', mv), grip.classList.remove('drag'), localStorage.setItem(LAYOUT('width'), String(S.width)));
    grip.addEventListener('pointermove', mv);
    grip.addEventListener('pointerup', up, { once: true });
  });

  // ---------------------------------------------------------------- the index
  const SORT_LABELS = [['activity', 'Activity', 'last change first'], ['progress', 'Progress', 'furthest first'], ['you', 'For you', 'most waiting for you first'], ['title', 'Title', 'A to Z'], ['project', 'Project', 'by project, A to Z']];
  function sortBy(by) {
    if (S.sort === by) S.desc = !S.desc;
    else (S.sort = by), (S.desc = ['activity', 'progress', 'you'].includes(by));
    localStorage.setItem(LAYOUT('sort'), S.sort);
    localStorage.setItem(LAYOUT('desc'), String(S.desc));
    S.order = sortRows(S.rows, S.sort, S.desc).map((r) => r.key);
    drawIndex();
  }
  function setShow(v) {
    S.show = v;
    localStorage.setItem(LAYOUT('show'), v);
    drawIndex();
  }
  const visible = () => {
    const at = new Map(S.rows.map((r) => [r.key, r]));
    return filterRows(S.order.map((k) => at.get(k)).filter(Boolean), S.q, S.show);
  };
  function drawIndex() {
    const counts = { open: S.rows.filter((r) => r.open).length, closed: S.rows.filter((r) => !r.open).length, all: S.rows.length };
    shows.replaceChildren(
      ...[['open', 'Open'], ['closed', 'Closed'], ['all', 'All']].map(([v, label]) => el('button', { role: 'tab', 'aria-selected': String(S.show === v), title: v === 'open' ? 'active and paused plans' : v === 'closed' ? 'completed, failed and cancelled plans, and those put away' : 'every plan', onclick: () => setShow(v) }, label, el('span', { class: 'n' }, String(counts[v])))),
    );
    sorts.replaceChildren(
      el('span', { class: 'dim' }, 'Sort'),
      ...SORT_LABELS.map(([by, label, tip]) => el('button', { class: S.sort === by ? 'on' : null, title: `${tip} (again: the other way)`, onclick: () => sortBy(by) }, label, S.sort === by ? (S.desc ? ' ↓' : ' ↑') : '')),
    );
    const rows = visible();
    if (!S.rows.length) return list.replaceChildren(el('p', { class: 'px-meta' }, S.error ? S.error : 'Loading the plans…'));
    if (!rows.length) return list.replaceChildren(el('p', { class: 'px-meta' }, S.q ? 'No plan matches.' : S.show === 'closed' ? 'No closed plans.' : 'No open plans.'));
    list.replaceChildren(...rows.map(rowOf));
  }
  function rowOf(r) {
    const seen = seenOf(r.key);
    const changed = seen != null && r.seq > seen && r.key !== S.sel;
    const pct = Math.round(r.progress * 100);
    return el(
      'div',
      { class: `px-row${r.key === S.sel ? ' on' : ''}${r.open ? '' : ' closed'}`, 'data-key': r.key, style: { '--pc': colourOf(r.key) }, onclick: () => pick(r.key) },
      el('div', { class: 'l1' },
        el('span', { class: 'mk' }),
        el('span', { class: 'tt' }, r.title),
        sharedMark(r.key, r.shared),
        r.muted ? el('span', { class: 'mut', title: 'muted (yours only): only what is addressed to you by name counts' }, '🔕') : '',
        changed ? el('span', { class: 'chg', title: `changed since you last read it` }) : '',
        r.forYou ? el('span', { class: 'you', title: `${r.forYou} waiting for you` }, String(r.forYou)) : '',
      ),
      el('div', { class: 'l2' },
        el('span', { class: 'pj' }, r.project),
        r.away ? el('span', { class: 'ps away', title: `put away on this devpod${r.away.at ? ` ${ago(r.away.at)}` : ''}: read-only, as it was; Continue in its details brings it back` }, 'put away') : r.status !== 'active' ? el('span', { class: `ps ${r.status}` }, PLAN_STATE[r.status] ?? r.status) : '',
        el('span', { class: 'bar', title: `${r.done} of ${r.total} tasks done` }, el('i', { style: { width: `${pct}%` } })),
        el('span', { class: 'nums' }, `${r.done}/${r.total}`),
        r.working ? el('span', { class: 'wk', title: 'tasks at work' }, `${r.working} at work`) : '',
        el('span', { class: 'ag', title: when(r.updated_at) }, ago(r.updated_at)),
      ),
    );
  }

  // ---------------------------------------------------------------- picking a plan
  function leave() {
    if (S.doc) setSeen(S.sel, S.doc.plan.seq);
  }
  async function pick(key, { keepMarks = false } = {}) {
    if (key !== S.sel) {
      leave();
      S.sel = key;
      localStorage.setItem(LAYOUT('sel'), key);
      S.doc = null;
      S.shownTask = null;
      S.unfold = new Set();
      S.filter = 'all';
      S.curKey = null;
      S.more = false;
      body.scrollTop = 0;
    }
    if (!keepMarks) S.seen = seenOf(key) ?? null;
    // the inspector shows the plan until a task is picked (in place of another plan's: no step back to it)
    if (S.docked && atf.details()?.plan !== key) atf.openPlan(key, { replace: !!atf.details() });
    drawIndex();
    list.querySelector('.px-row.on')?.scrollIntoView({ block: 'nearest' });
    await loadDoc();
  }
  PICK = (key) => (S.show !== 'all' && !S.rows.find((r) => r.key === key && (S.show === 'open') === r.open) && setShow('all'), pick(key));
  OPEN = async () => {
    const o = pendingOpen;
    if (!o) return;
    pendingOpen = null;
    if (!S.rows.length) await loadIndex();
    if (!S.rows.some((r) => r.key === o.key)) return atf.toast('that plan is not in the list', true);
    if (o.key !== S.sel || !S.doc) await PICK(o.key);
    if (o.task && S.doc?.plan.tasks[o.task]) reveal(o.task), (S.shownTask = o.task), markShown();
  };
  function move(d) {
    const rows = visible();
    if (!rows.length) return;
    const i = rows.findIndex((r) => r.key === S.sel);
    const n = i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + d));
    if (rows[n].key !== S.sel || !S.doc) pick(rows[n].key);
  }
  /** Who `a` is, as the cockpit names people (a shared plan: `human` is the writer's person, `person`). */
  const who = (a, person = null) => (a ? (atf.who?.(S.sel, a, person, S.doc?.team ?? null) ?? (a === 'human' ? 'you' : a)) : '');
  /** A shared plan's ⇄ (who is on it, its sync on hover: the cockpit's own); a closed one's, plain. */
  const sharedMark = (key, shared, team = null) => (shared ? (atf.sharedChip?.(key, team) ?? el('span', { class: 'shchip', title: 'shared with your team' }, '⇄')) : '');
  async function loadDoc() {
    const r = S.rows.find((x) => x.key === S.sel);
    if (!r) return drawDoc();
    S.loading = true;
    drawDoc();
    try {
      const d = await atf.fetch(`plan?root=${encodeURIComponent(r.root)}&id=${encodeURIComponent(r.id)}`);
      if (S.sel !== r.key) return;
      S.doc = d;
      S.error = null;
    } catch (e) {
      S.error = e.message;
    } finally {
      S.loading = false;
    }
    if (S.seen == null) S.seen = S.doc?.plan.seq ?? null; // never read before: nothing marked
    redrawDoc();
    if (atf.details()?.kind === 'page' && atf.details()?.plan === S.sel) atf.refreshPage?.(); // a lane's page: its numbers as they are now
  }

  // ---------------------------------------------------------------- the plan (middle)
  // its head (what it is, where it stands), the tools (Overview | Timeline, the state
  // filter, the plan's search: kept while typing), then the tree or the timeline, scrolling
  const dInfo = el('div', { class: 'px-dinfo' });
  const modes = el('div', { class: 'px-seg px-modes', role: 'tablist' });
  const chips = el('div', { class: 'px-chips' });
  const q2 = el('input', { class: 'px-field px-q2', type: 'search', placeholder: 'Search everything in this plan: its log, documents, written files, scratch, run output', spellcheck: 'false',
    oninput: () => ((S.q2 = q2.value), (S.src = 'all'), (S.curKey = null), (body.scrollTop = 0), drawBody(), drawChips()),
    onkeydown: (e) => {
      if (e.key === 'Escape') (q2.value ? ((q2.value = ''), (S.q2 = ''), drawBody()) : q2.blur()), e.stopPropagation();
      if (e.key === 'Enter' || e.key === 'ArrowDown') e.preventDefault(), q2.blur(), cursor(0, true);
    } });
  const dq = el('input', { class: 'px-field px-q2 px-dq', type: 'search', placeholder: 'Filter by name, path, task (T3, its title) or person (Enter: search their content)', spellcheck: 'false',
    oninput: () => ((S.dq = dq.value), (S.curKey = null), (body.scrollTop = 0), drawBody()),
    onkeydown: (e) => {
      if (e.key === 'Escape') (dq.value ? ((dq.value = ''), (S.dq = ''), drawBody()) : dq.blur()), e.stopPropagation();
      if (e.key === 'Enter' && dq.value.trim()) e.preventDefault(), searchDocs(dq.value);
      if (e.key === 'ArrowDown') e.preventDefault(), dq.blur(), cursor(0, true);
    } });
  /** The Search, on the documents' content (its Documents and Written files sources). */
  function searchDocs(words) {
    S.q2 = q2.value = words;
    S.src = 'docs';
    setMode('find');
    drawChips();
  }
  const dTools = el('div', { class: 'px-dtools' }, modes, chips, q2, dq);
  const body = el('div', { class: 'px-body' });
  main.append(el('div', { class: 'px-dhead' }, dInfo, dTools), body);

  let pendingRedraw = false;
  document.addEventListener('selectionchange', () => pendingRedraw && getSelection()?.isCollapsed && redrawDoc());
  /** Redraw keeping what is read where it was (the first row in view stays at its place), not under a click or a selection. */
  function redrawDoc() {
    if (atf.pressing()) return atf.afterPress(redrawDoc);
    const sel = getSelection();
    if (sel && !sel.isCollapsed && main.contains(sel.anchorNode)) return void (pendingRedraw = true);
    pendingRedraw = false;
    const top = body.getBoundingClientRect().top;
    const anchor = [...body.querySelectorAll('[data-key]')].find((x) => x.getBoundingClientRect().bottom > top + 4);
    const name = anchor?.dataset.key;
    const off = anchor ? anchor.getBoundingClientRect().top - top : 0;
    drawDoc();
    const again = name && body.querySelector(`[data-key="${CSS.escape(name)}"]`);
    if (again) body.scrollTop += again.getBoundingClientRect().top - top - off;
  }

  function drawDoc() {
    const r = S.rows.find((x) => x.key === S.sel);
    main.classList.toggle('empty', !r || !S.doc);
    if (!r || !S.doc) {
      dInfo.replaceChildren();
      return body.replaceChildren(el('div', { class: 'px-empty' }, !r ? (S.rows.length ? 'Pick a plan on the left to read it here.' : '') : S.error ? S.error : 'Loading the plan…'));
    }
    main.style.setProperty('--pc', colourOf(r.key));
    if (!S.doc.plan.shared && (S.filter === 'mine' || S.filter === 'nobody')) S.filter = 'all'; // only a shared plan has them
    drawInfo(r, S.doc.plan, S.doc.project);
    drawBody();
  }
  function drawInfo(r, p, project) {
    const c = p.counts;
    const seg = (n, cls, label) => (n ? el('i', { class: cls, style: { flexGrow: String(n) }, title: `${n} ${label}` }) : '');
    const cp = p.notes.findLast((n) => n.kind === 'checkpoint');
    const why = p.status !== 'active' && p.status_message ? p.status_message : null;
    dInfo.replaceChildren(
      el('div', { class: 'crumbs' }, el('span', { class: 'mk' }), project, ' · ', el('span', { class: 'mono' }, p.id), ' ', sharedMark(r.key, p.shared, S.doc.team), el('span', { class: 'grow' }),
        r.open ? el('button', { class: 'btn', title: 'ask its coordinator, in its terminal', onclick: () => atf.askCoordinator('Where does this plan stand, in a few sentences?', { plan: r.key }) }, 'Ask the coordinator') : ''),
      el('h1', {}, p.title, ' ', r.away ? el('span', { class: 'ps away', title: `put away on this devpod: read-only, as it was when put away (${PLAN_STATE[p.status] ?? p.status})` }, 'put away') : el('span', { class: `ps ${p.status}` }, PLAN_STATE[p.status] ?? p.status)),
      el('div', { class: 'sbar', title: ['done', 'review', 'in_progress', 'blocked', 'todo'].filter((k) => c[k]).map((k) => `${c[k]} ${STATE[k]}`).join(' · ') + ` · of ${p.total}` },
        seg(c.done, 'done', 'done'), seg(c.review, 'review', 'in review'), seg(c.in_progress, 'in_progress', 'at work'), seg(c.blocked, 'blocked', 'waiting'), seg(c.todo, 'todo', 'to do'), seg((c.failed ?? 0) + (c.cancelled ?? 0), 'failed', 'failed or cancelled')),
      why || cp ? el('div', { class: 'stand', title: 'where it stands (click: all of it)', onclick: (e) => e.currentTarget.classList.toggle('all') },
        why ? el('b', {}, `${PLAN_STATE[p.status]}: `) : '', why ?? cp.message, !why && cp ? el('span', { class: 'by' }, ` · ${who(cp.actor, cp.person)} ${ago(cp.ts)}`) : '') : '',
    );
    const tl = timeline(p);
    modes.replaceChildren(
      el('button', { role: 'tab', 'aria-selected': String(S.mode === 'tree'), title: 'the tasks as a tree, folded to its parts (t)', onclick: () => setMode('tree') }, 'Overview'),
      el('button', { role: 'tab', 'aria-selected': String(S.mode === 'time'), title: 'what happened, newest first (t)', onclick: () => setMode('time') }, 'Timeline', el('span', { class: 'n' }, String(tl.length))),
      el('button', { role: 'tab', 'aria-selected': String(S.mode === 'lanes'), title: 'where the time went: each task’s time at work, waiting, blocked, in review, quiet (w)', onclick: () => setMode('lanes') }, 'Lanes'),
      el('button', { role: 'tab', 'aria-selected': String(S.mode === 'docs'), title: 'its documents: what each task wrote, changed, attached or named (D)', onclick: () => setMode('docs') }, 'Documents', el('span', { class: 'n' }, String(docList().length))),
      el('button', { role: 'tab', 'aria-selected': String(S.mode === 'usage'), title: 'what its agents’ model calls cost: AI credits, tokens, per task and step, model, agent ($)', onclick: () => setMode('usage') }, 'Usage'),
      el('button', { role: 'tab', 'aria-selected': String(S.mode === 'find'), title: 'everything in the plan, its files too, searched (/)', onclick: () => setMode('find') }, 'Search'),
    );
    const n = (f) => (f === 'all' ? p.order.filter((id) => !p.tasks[id].children.length).length : [...keepTasks(p, f, S.doc.me)].filter((id) => !p.tasks[id].children.length).length);
    // a shared plan: also whose (yours, nobody's yet: open to take)
    const FILTERS = [['all', 'All', 'every task'], ['left', 'Left', 'what is not done yet'], ['working', 'At work', 'what agents work on now'], ['waiting', 'Waiting', 'questions and reviews'], ['done', 'Done', 'what is done'],
      ...(p.shared ? [['mine', 'Mine', 'the tasks you hold: your coordinator handles them'], ['nobody', 'Nobody’s', 'not held by anyone yet: open to take']] : [])];
    if (S.mode === 'find') return drawChips();
    if (S.mode === 'docs') {
      const all = docList();
      const G = [['all', 'All', 'every document'], ['plan', 'Plan documents', 'its documents folder and the ones it lists'], ['written', 'Written elsewhere', 'what agents wrote outside the code: kept, not plan documents'], ['mentioned', 'Only named', 'files of the project named in what was said, not plan documents']];
      return void chips.replaceChildren(...G.filter(([g]) => g === 'all' || all.some((d) => d.group === g)).map(([g, label, title]) => el('button', { class: S.dgroup === g ? 'on' : null, title, onclick: () => ((S.dgroup = g), (S.curKey = null), redrawDoc(), drawInfo(r, p, project)) }, label, el('span', { class: 'n' }, String(g === 'all' ? all.length : all.filter((d) => d.group === g).length)))));
    }
    if (S.mode === 'usage') return void chips.replaceChildren();
    if (S.mode === 'lanes') return void chips.replaceChildren(...RANGES.map(([k, label, title]) => el('button', { class: S.range === k ? 'on' : null, title, onclick: () => ((S.range = k), localStorage.setItem(LAYOUT('range'), k), redrawDoc(), drawInfo(r, p, project)) }, label)));
    chips.replaceChildren(...(S.mode === 'tree' ? FILTERS.map(([f, label, title]) => el('button', { class: S.filter === f ? 'on' : null, title, onclick: () => ((S.filter = f), redrawDoc(), drawInfo(r, p, project)) }, label, el('span', { class: 'n' }, String(n(f))))) : []));
  }
  function setMode(m) {
    if (S.mode === m) return;
    S.mode = m;
    localStorage.setItem(LAYOUT('mode'), m);
    S.curKey = null;
    body.scrollTop = 0;
    drawDoc();
  }
  /** The Search's sources, each with how many places it has (a click: that one only). */
  function drawChips() {
    if (S.mode !== 'find') return;
    const f = shownFound();
    const c = f?.counts ?? {};
    const all = Object.values(c).reduce((a, b) => a + b, 0) + taskHits().length;
    const chip = (k, label, n) => el('button', { class: S.src === k ? 'on' : null, onclick: () => ((S.src = k), (S.curKey = null), (body.scrollTop = 0), drawBody(), drawChips()) }, label, f?.counts ? el('span', { class: 'n' }, String(n ?? 0)) : '');
    chips.replaceChildren(...(S.q2.trim() ? [chip('all', 'All', all), chip('tasks', 'Tasks', taskHits().length), ...Object.entries(SOURCES).map(([k, label]) => chip(k, label, c[k]))] : []));
  }

  function drawBody() {
    if (!S.doc) return;
    const r = S.rows.find((x) => x.key === S.sel);
    const p = S.doc.plan;
    const ch = changedSince(p, S.seen);
    let kids;
    if (S.mode === 'find') {
      if (S.q2.trim()) found();
      // the plan changing redraws only the line on top: the hits stay as they are (rows, cursor, scroll)
      const sig = [S.sel, S.q2.trim(), S.src, S.found, S.finding];
      if (findSig && sig.every((x, i) => x === findSig[i]) && body.firstChild?.classList.contains('px-fhead')) return void body.firstChild.replaceWith(findHead(shownFound()));
      findSig = sig;
      kids = findOf(p);
    } else {
      findSig = null;
      kids = S.mode === 'time' ? timeOf(p, timeline(p), ch) : S.mode === 'lanes' ? lanesOf(p) : S.mode === 'docs' ? docsView(p) : S.mode === 'usage' ? usageOf(r, p) : treeOf(r, p, ch);
    }
    body.replaceChildren(...kids);
    markShown();
    if (S.curKey) body.querySelector(`[data-key="${CSS.escape(S.curKey)}"]`)?.classList.add('cur');
    chips.style.display = S.mode === 'time' || S.mode === 'usage' ? 'none' : '';
    q2.style.display = S.mode === 'find' ? '' : 'none';
    dq.style.display = S.mode === 'docs' ? '' : 'none';
    main.classList.toggle('finding', S.mode === 'find');
  }

  // ---- the overview: the tree, folded to its parts
  function treeOf(r, p, ch) {
    const keep = keepTasks(p, S.filter, S.doc.me);
    const shownIds = p.order.filter((id) => {
      if (!keep.has(id)) return false;
      for (let x = p.tasks[id].parent; x; x = p.tasks[x]?.parent) if (!S.unfold.has(x)) return false;
      return true;
    });
    // above the tasks: the team's open items, the documents; then a heading for the tasks
    const above = [...teamOf(p), ...docsHint(p)];
    if (above.length) above.push(el('div', { class: 'px-day px-sect' }, 'Tasks'));
    if (!shownIds.length) return [...above, el('div', { class: 'px-empty' }, S.filter === 'all' ? 'No tasks yet.' : 'No task is in that state.')];
    const out = [...above, ...shownIds.map((id) => rowOf2(p, p.tasks[id], ch))];
    const parts = p.order.filter((id) => p.tasks[id].children.length && keep.has(id));
    if (parts.length) out.splice(out.findIndex((x) => x.classList.contains('px-task')), 0, el('div', { class: 'px-meta px-hint' }, `${parts.length} part${parts.length === 1 ? '' : 's'} with tasks inside: `, el('a', { onclick: () => foldAll(S.unfold.size < parts.length) }, S.unfold.size < parts.length ? 'unfold all' : 'fold all'), ' (e) · h l fold and unfold the one at the cursor'));
    return out;
  }
  function foldAll(open) {
    S.unfold = open ? new Set(S.doc.plan.order.filter((id) => S.doc.plan.tasks[id].children.length)) : new Set();
    redrawDoc();
  }
  function rowOf2(p, t, ch) {
    const parent = t.children.length > 0;
    const shown = parent && t.rollup && !['done', 'failed', 'cancelled', 'review'].includes(t.status) ? t.rollup : t.status;
    const open = S.unfold.has(t.id);
    const o = !parent ? outcome(t) : null;
    const deps = t.deps.filter((d) => p.tasks[d]);
    let right;
    if (parent) {
      const s = partStats(p, t.id, S.doc.me);
      right = [
        s.forYou ? el('span', { class: 'you', title: `${s.forYou} waiting for you` }, String(s.forYou)) : '',
        s.working ? el('span', { class: 'wk' }, `${s.working} at work`) : '',
        s.waiting - s.forYou > 0 ? el('span', { class: 'wt' }, `${s.waiting - s.forYou} waiting`) : '',
        el('span', { class: 'bar', title: `${s.done} of ${s.total} done` }, el('i', { style: { width: `${s.total ? Math.round((s.done / s.total) * 100) : 0}%` } })),
        el('span', { class: 'nums' }, `${s.done}/${s.total}`),
      ];
    } else
      right = [
        deps.length ? el('span', { class: 'after' }, 'after ', deps.map((d, i) => [i ? ', ' : '', el('a', { class: 'mono', title: p.tasks[d].title, onclick: (e) => (e.stopPropagation(), reveal(d)) }, d)])) : '',
        // (a person's own task on a shared plan: its holder says whose)
        t.assignee && !(p.shared && t.holder && who(t.assignee, t.owner_person) === who(t.holder)) ? el('span', { class: 'who' }, who(t.assignee, t.owner_person)) : '',
        el('span', { class: `chip ${shown}` }, STATE[shown] ?? shown),
      ];
    return el('div', { class: `px-task d${Math.min(t.depth, 4)} ${shown}${parent ? ' parent' : ''}${ch.tasks.has(t.id) ? ' new' : ''}`, 'data-key': `t-${t.id}`, 'data-pick': t.id, onclick: () => pickRow(`t-${t.id}`) },
      el('div', { class: 'th' },
        el('span', { class: 'tw', title: parent ? (open ? 'fold (h)' : 'unfold (l)') : null, onclick: parent ? (e) => (e.stopPropagation(), toggleFold(t.id)) : null }, parent ? (open ? '▾' : '▸') : ''),
        el('span', { class: 'mono id' }, t.id),
        el('span', { class: 'tt' }, t.title),
        ch.tasks.has(t.id) ? el('span', { class: 'chg', title: 'changed since you last read it' }) : '',
        el('span', { class: 'grow' }),
        holdOf(p, t),
        right),
      o ? el('div', { class: `out1 ${o.kind}` }, el('span', { class: 'k' }, OUT[o.kind]), o.message) : '');
  }
  /** The plan's documents, as the Documents view lists them (cached per plan load). */
  let docCache = null;
  function docList() {
    if (!S.doc) return [];
    if (docCache?.doc !== S.doc) docCache = { doc: S.doc, list: documents(S.doc.plan, S.doc.files ?? {}) };
    return docCache.list;
  }
  /** Above the tasks: how many documents, a way to them. */
  function docsHint(p) {
    const n = docList().filter((d) => d.group === 'plan').length;
    if (!n) return [];
    return [el('div', { class: 'px-meta px-hint px-docs-hint' }, `📄 ${n} plan document${n === 1 ? '' : 's'}: `, el('a', { onclick: () => setMode('docs') }, 'the Documents view'), ' (D), with the tasks that wrote them')];
  }
  /**
   * The Documents view: every document of the plan, grouped (its own, written elsewhere, only
   * named), newest change first; each with the tasks that created, changed, attached or named
   * it. A row opens the document; a task opens in the details; one only named can be made a
   * plan document.
   */
  function docsView(p) {
    const all = docList();
    // its name and path, and who did what to it: task ids and titles, people, where it was named
    const words = terms(S.dq);
    const list = all.filter((d) => (S.dgroup === 'all' || d.group === S.dgroup) && (!words.length || ((x) => words.every((w) => x.includes(w)))(docText(d, p, who))));
    if (!all.length) return [el('div', { class: 'px-empty' }, 'No documents yet. A plan has the ones in its documents folder (atf plan docs names it) and the ones it lists (atf plan update --doc).')];
    const HEAD = { plan: 'Plan documents', written: 'Written elsewhere: kept, not plan documents', mentioned: 'Only named in what was said: files of the project, not plan documents' };
    const out = [];
    if (words.length) out.push(el('div', { class: 'px-meta px-hint' }, `${list.length} of ${all.length} by name, task or person · `, el('a', { onclick: () => searchDocs(S.dq) }, `search their content for “${S.dq.trim()}”`), ' (Enter)'));
    if (!list.length) return [...out, el('div', { class: 'px-empty' }, 'No document by that name, task or person.')];
    let g = null;
    for (const d of list) {
      if (d.group !== g && S.dgroup === 'all') out.push(el('div', { class: 'px-day px-sect' }, HEAD[(g = d.group)], el('span', { class: 'n' }, ` ${list.filter((x) => x.group === g).length}`)));
      out.push(docRow(p, d, words));
    }
    return out;
  }
  const HOW = { created: 'wrote', changed: 'changed', attached: 'attached', mentioned: 'named' };
  function docRow(p, d, words = []) {
    const key = `d-${d.path}`;
    const dir = d.folder ? (d.name.includes('/') ? d.name.slice(0, d.name.lastIndexOf('/') + 1) : '') : d.path.slice(0, d.path.lastIndexOf('/') + 1);
    const file = d.folder ? d.name.split('/').pop() : d.path.split('/').pop();
    // who did what to it: per task (or the coordinator's, a question's), each kind once, in order
    const seen = new Map();
    for (const b of d.by) {
      const k = `${b.task ?? b.q ?? b.what ?? who(b.actor, b.person)}|${b.how}`;
      if (!seen.has(k)) seen.set(k, { ...b, n: 0 });
      seen.get(k).n++;
    }
    // a chip the filter matched (its task, title, person, where): marked
    const hit = (b) => words.length && words.some((w) => [b.task, b.task ? p.tasks[b.task]?.title : '', who(b.actor, b.person), b.what, b.q].filter(Boolean).join(' ').toLowerCase().includes(w));
    const chip0 = (b) => {
      const c = chip(b);
      if (hit(b)) c.classList.add('hit');
      return c;
    };
    const chip = (b) => {
      const tip = `${HOW[b.how]} ${b.what ? `in ${b.task ? `${b.task}'s ` : ''}${b.what}` : ''} · ${who(b.actor, b.person)} · ${when(b.ts)}${b.n > 1 ? ` (${b.n} times)` : ''}`;
      // T3 wrote · T3 named it (hand-in) · named in question Q4 · named in a coordinator reply · lea wrote
      if (b.task) return el('a', { class: `dc ${b.how}`, title: tip, onclick: (e) => (e.stopPropagation(), inspect(b.task)) }, el('span', { class: 'mono' }, b.task), b.how === 'mentioned' ? [' named it', b.what ? el('span', { class: 'dim' }, ` (${b.what})`) : ''] : ` ${HOW[b.how]}`);
      if (b.q) return el('a', { class: `dc ${b.how}`, title: tip, onclick: (e) => (e.stopPropagation(), atf.openNeed?.(S.sel, { question: b.q }) || atf.openPlan(S.sel)) }, `named in ${b.what}`);
      if (b.how === 'mentioned') return el('span', { class: `dc ${b.how}`, title: tip }, `named in ${b.what ? (/^[aeiou]/.test(b.what) ? 'an ' : 'a ') + b.what : 'the plan'}`);
      return el('span', { class: `dc ${b.how}`, title: tip }, `${who(b.actor, b.person) || 'someone'} ${HOW[b.how]}`);
    };
    const last = d.last;
    return el('div', { class: `px-docrow ${d.group}${d.file ? '' : ' gone'}`, 'data-key': key, 'data-pick': '', 'data-file': d.path, onclick: () => pickRow(key), title: d.file ? d.path : `${d.path}: not on this devpod` },
      el('div', { class: 'th' },
        el('span', { class: 'ic' }, '📄'),
        el('span', { class: 'nm' }, dir ? el('span', { class: 'dir' }, marked(dir, words)) : '', el('b', {}, marked(file, words))),
        d.listed ? el('span', { class: 'tag', title: 'listed by the plan (atf plan update --doc): in the project' }, 'listed') : '',
        d.file ? '' : el('span', { class: 'tag gone' }, 'not here'),
        el('span', { class: 'grow' }),
        d.versions ? el('span', { class: 'dim', title: 'versions shared with the team' }, `${d.versions} version${d.versions === 1 ? '' : 's'} · `) : '',
        last ? el('span', { class: 'dim', title: when(last.ts) }, `${last.actor ? `${who(last.actor, last.person)} ` : ''}${ago(last.ts)}`) : '',
        d.group === 'mentioned' && r0(p)?.open ? el('button', { class: 'btn small', title: 'list it as a plan document: read by every new coordinator', onclick: (e) => (e.stopPropagation(), listDoc(d.path)) }, 'Make it a plan document') : ''),
      seen.size ? el('div', { class: 'dcs' }, ...[...seen.values()].map(chip0)) : '');
  }
  const r0 = () => S.rows.find((x) => x.key === S.sel);
  async function listDoc(path) {
    try {
      const r = await atf.act(S.sel, null, 'list-doc', path);
      atf.toast(r.message, !r.ok);
    } catch (e) {
      atf.toast(e.message, true);
    }
    loadDoc();
  }
  /**
   * A shared plan's Team section, above its tasks: what is open for the team (plan questions,
   * for whom or nobody's yet; conflicts; your tasks taken over), yours first. A row opens it
   * as Needs you does (Answer, Take it, Settled, Seen). Nothing open: nothing shown.
   */
  function teamOf(p) {
    if (!p.shared) return [];
    const items = teamItems(p, S.doc.me);
    if (!items.length) return [];
    const ICON = { question: '?', conflict: '⇆', taken: '↷' };
    const whose = (x) => {
      if (x.kind === 'question') return x.mine ? el('span', { class: 'hold mine' }, 'for you') : x.whose ? el('span', { class: 'hold' }, `for ${who(x.whose, x.whose === 'human' ? x.person : null)}`) : el('span', { class: 'hold none', title: 'nobody took it up yet: Take it, in its details' }, 'nobody’s yet');
      if (x.kind === 'conflict') return el('span', { class: `hold${x.mine ? ' mine' : ''}` }, x.persons.map((e) => who(e)).join(', '));
      return el('span', { class: 'hold mine' }, `taken by ${who(x.by)}`);
    };
    const n = items.filter((x) => x.mine).length;
    return [
      el('div', { class: 'px-day px-sect px-team-h' }, 'Team', el('span', { class: 'n' }, ` ${items.length} open${n ? ` · ${n} for you` : ''}`)),
      ...items.map((x) => {
        const key = `n-${x.kind}-${x.id}`;
        return el('div', { class: `px-team ${x.kind}${x.mine ? ' mine' : ''}`, 'data-key': key, 'data-pick': '', 'data-need': x.kind, 'data-id': x.id, onclick: () => pickRow(key), title: x.text },
          el('span', { class: 'ic' }, ICON[x.kind]),
          el('span', { class: 'mono id' }, x.kind === 'conflict' && x.task ? `${x.id} · ${x.task}` : x.id),
          el('span', { class: 'tt' }, x.kind === 'taken' ? `${x.text}: taken over from you` : x.text),
          el('span', { class: 'grow' }),
          whose(x),
          x.kind === 'question' && x.actor ? el('span', { class: 'by dim' }, `asked by ${who(x.actor, x.person)}`) : '',
          el('span', { class: 'ago dim', title: when(x.ts) }, ago(x.ts)));
      }),
    ];
  }
  /**
   * A shared plan: who holds task `t` (only their coordinator handles it: docs/team-plans.md),
   * where it differs from the part above it; nothing on a private plan (all of it is yours).
   */
  function holdOf(p, t) {
    if (!p.shared) return '';
    const up = t.parent ? p.tasks[t.parent] : null;
    if (up && up.holder === t.holder) return '';
    const me = S.doc.me;
    const ended = ['done', 'cancelled', 'failed'].includes(t.status);
    if (!t.holder) return ended ? '' : el('span', { class: 'hold none', title: 'nobody holds it yet: open to take (Take, in its details)' }, 'nobody’s');
    const taken = t.taken && t.taken.from === me ? ` · taken over from you by ${who(t.taken.by)}` : '';
    return el('span', { class: `hold${t.holder === me ? ' mine' : ''}`, title: `${t.holder === me ? 'yours: your coordinator handles it' : `${who(t.holder)} holds it: their coordinator handles it`}${taken}` }, t.holder === me ? 'yours' : `${who(t.holder)}’s`);
  }
  const OUT = { done: 'Done', failed: 'Failed', cancelled: 'Cancelled', review: 'Handed in', blocked: 'Asks', checkpoint: 'So far' };
  function toggleFold(id, open = !S.unfold.has(id)) {
    open ? S.unfold.add(id) : S.unfold.delete(id);
    redrawDoc();
  }
  /** Task `id` in view in the overview (its parts unfolded, the filter off if it hides it), the cursor on it. */
  function reveal(id) {
    const p = S.doc.plan;
    S.mode = 'tree';
    if (!keepTasks(p, S.filter, S.doc.me).has(id)) S.filter = 'all';
    for (let x = p.tasks[id]?.parent; x; x = p.tasks[x]?.parent) S.unfold.add(x);
    S.curKey = `t-${id}`;
    drawDoc();
    const at = body.querySelector(`[data-key="t-${CSS.escape(id)}"]`);
    at?.scrollIntoView({ block: 'center' });
    at?.classList.add('flash');
    setTimeout(() => at?.classList.remove('flash'), 1200);
    inspect(id);
  }

  // ---- the timeline, and the search's results
  const KIND = { started: 'started', resumed: 'resumed', review: 'handed in', blocked: 'waiting', done: 'done', failed: 'failed', cancelled: 'cancelled', decision: 'decision', question: 'question', answered: 'answered', dropped: 'dropped', conflict: 'conflict', warning: 'warning', checkpoint: 'checkpoint', info: 'note', feedback: 'feedback', reply: 'reply', commit: 'commit', branch: 'branch', pr: 'merge request', url: 'link', file: 'file', task: 'task' };
  const dayOf = (ts) => {
    const d = new Date(ts);
    const today = new Date();
    const y = new Date(Date.now() - 86400000);
    return d.toDateString() === today.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  };
  /** `text` with the words of the search marked. */
  function marked(text, ws) {
    if (!ws.length || !text) return text ?? '';
    const re = new RegExp(`(${ws.map((w) => w.split(' ').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')).join('|')})`, 'gi');
    return text.split(re).map((part, i) => (i % 2 ? el('mark', {}, part) : part));
  }
  const MAX = 400;
  function timeOf(p, evs, ch, ws = []) {
    if (!evs.length) return [el('div', { class: 'px-empty' }, ws.length ? 'Nothing in this plan matches.' : 'Nothing happened yet.')];
    const out = [];
    let day = null;
    for (const e of evs.slice(0, S.more ? undefined : MAX)) {
      const d = e.ts ? dayOf(e.ts) : 'Undated';
      if (d !== day) out.push(el('div', { class: 'px-day', 'data-key': `d-${d}` }, (day = d)));
      const t = e.task ? p.tasks[e.task] : null;
      const key = e.hit === 'task' ? `k-${e.task}` : e.hit === 'plan' ? 'pl' : `e-${e.seq}`;
      out.push(el('div', { class: `px-ev ${e.kind}${S.seen != null && e.seq > S.seen ? ' new' : ''}`, 'data-key': key, 'data-pick': e.task ?? '', onclick: () => pickRow(key) },
        el('span', { class: 'tm', title: when(e.ts) }, e.ts ? new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''),
        el('span', { class: `kd ${e.kind}` }, KIND[e.kind] ?? e.kind),
        el('div', { class: 'what' },
          el('div', { class: 'on' }, t ? [el('span', { class: 'mono id' }, marked(e.task, ws)), ' ', el('span', { class: 'tt' }, marked(t.title, ws))] : el('span', { class: 'dim' }, 'the plan'), e.actor ? el('span', { class: 'by' }, ` · ${who(e.actor, e.person)}`) : ''),
          e.text ? el('div', { class: 'tx' }, marked(e.text, ws)) : '',
          e.ref ? el('div', { class: 'ref mono' }, /^https?:\/\//.test(e.ref) ? el('a', { href: e.ref, target: '_blank', rel: 'noopener noreferrer', onclick: (ev) => ev.stopPropagation() }, marked(e.ref, ws)) : marked(e.ref, ws)) : '')));
    }
    if (evs.length > MAX && !S.more) out.push(el('div', { class: 'px-meta px-hint' }, `${evs.length - MAX} older: `, el('a', { onclick: () => ((S.more = true), redrawDoc()) }, 'show them')));
    return out;
  }
  // ---- the Lanes: where the time went (plan.mjs lanes), one lane per task in the plan's order
  const RANGES = [['all', 'Whole plan', 'from its start to now (or its end)'], ['7d', '7 days', 'the last 7 days'], ['24h', '24 h', 'the last 24 hours'], ['3h', '3 h', 'the last 3 hours']];
  const RANGE_MS = { '7d': 7 * 86400e3, '24h': 86400e3, '3h': 3 * 3600e3 };
  const LANE = { waiting: 'waiting to start', working: 'at work', blocked: 'blocked', review: 'in review' };
  const WHO_WAITS = { human: 'on you', coordinator: 'on the coordinator', tasks: 'on other tasks', agent: 'by an agent' };
  const whoOfSeg = (g) => (g.who ? ` ${g.state === 'review' && g.who === 'human' ? 'by you' : WHO_WAITS[g.who]}` : '');
  const ENDS = { done: 'done', failed: 'failed', cancelled: 'cancelled' };
  const TICKS = [60e3, 5 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3, 2 * 86400e3, 7 * 86400e3, 14 * 86400e3, 30 * 86400e3];
  const hm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const at = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  // ---- Usage: what its agents' model calls used (src/usage.mjs, GET usage): tokens always;
  // a cost in each provider's own unit (Copilot's AI credits, ≈ estimated; dollars where paid
  // per use), never added to each other; per task and step, the coordination about each task
  // apart, per model, per agent. Read again when shown and the plan redraws, at most every 10 s
  const fmtC = (n) => (n >= 100 ? Math.round(n).toLocaleString() : n >= 10 ? n.toFixed(1) : n >= 0.01 || !n ? n.toFixed(2) : '<0.01');
  const fmtT = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));
  const dollars = (d) => (d >= 0.01 || !d ? `$${d.toFixed(2)}` : d >= 0.001 ? `$${d.toFixed(3)}` : '<$0.001');
  const creditsOf = (s) => (s.credits || 0) + (s.creditsEst || 0);
  // ---- how a cost was worked out (src/usage.mjs `priced`): per list, tier and prices, the
  // tokens of each kind × its price = its credits; Copilot's own count beside what the list gives
  const KIND_NAME = { input: 'input', cacheRead: 'cached input', cacheWrite: 'cache write', output: 'output' };
  const perM = (d) => `$${d < 0.1 ? d.toFixed(3).replace(/0$/, '') : d.toFixed(2)}/M`;
  const tierName = (t) => (t?.over != null ? `long context (> ${fmtT(t.over)} input)` : t?.max != null ? `default tier (≤ ${fmtT(t.max)} input)` : '');
  const listDay = (d) => (d ? new Date(d).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : 'a day not kept');
  const fmtP = (n) => (n >= 10 ? fmtC(n) : n.toFixed(3)); // a breakdown's: its lines add up to its sum
  const crSum = (o) => Object.values(o ?? {}).reduce((a, v) => a + (v || 0), 0);
  /** Its credits per token kind at the list, for a tooltip: "input 0.88 · cached input 0.60 · output 0.62 cr". */
  const kindsLine = (s) => {
    if (!s?.priced?.length) return '';
    const by = {};
    for (const x of s.priced) for (const k of Object.keys(KIND_NAME)) by[k] = (by[k] ?? 0) + (x.credits[k] || 0);
    const xs = Object.entries(by).filter(([, v]) => v > 0);
    return xs.length ? `at GitHub’s list prices, by kind: ${xs.map(([k, v]) => `${KIND_NAME[k]} ${fmtC(v)}`).join(' · ')} cr` : '';
  };
  function priceEl(s, depth, style) {
    const pad = { paddingLeft: `${depth * 14}px` };
    const blocks = [];
    const lines = [...(s.priced ?? [])].sort((a, b) => a.exact - b.exact || String(b.listed).localeCompare(String(a.listed)));
    for (const x of lines) {
      const head = x.exact
        ? `${x.calls} call${x.calls > 1 ? 's' : ''} GitHub counted (its response said): ${fmtC(x.reported ?? 0)} cr · GitHub’s list (${listDay(x.listed)}) would give ≈${fmtC(crSum(x.credits))} cr`
        : `${x.calls} call${x.calls > 1 ? 's' : ''} ≈ estimated at GitHub’s list prices of ${listDay(x.listed)}`;
      blocks.push(el('div', { class: 'ph' }, head, tierName(x.tier) ? el('span', { class: 'dim' }, ` · ${tierName(x.tier)}`) : ''));
      for (const k of Object.keys(KIND_NAME)) {
        const n = x.tokens[k] || 0;
        if (!n && k === 'cacheWrite') continue;
        blocks.push(el('div', { class: `pl${x.exact ? ' dim' : ''}` }, el('span', {}, KIND_NAME[k]), el('span', { class: 'num' }, n.toLocaleString()), el('span', { class: 'num dim' }, `× ${perM(x.prices[k])}`), el('span', { class: 'num' }, `= ${fmtP(x.credits[k] || 0)} cr`)));
      }
      if (!x.exact) blocks.push(el('div', { class: 'pl sum' }, el('span', {}), el('span', {}), el('span', {}), el('span', { class: 'num' }, `≈${fmtP(crSum(x.credits))} cr`)));
    }
    // calls after a pause (5+ min since the previous: the cache likely gone, written again)
    const q = s.paused;
    if (q?.calls) {
      const share = s.cacheWrite ? ` (${Math.round((q.cacheWrite / s.cacheWrite) * 100)}% of its cache writes)` : '';
      blocks.push(el('div', { class: 'ph', title: 'calls 5 minutes or more after the previous one of the same agent or coordinator ended: the model’s cache of the conversation is likely gone by then (Anthropic’s lasts about 5 minutes unused), and the call writes all of it again. Recorded since this was added' },
        `after a pause of 5+ min: ${q.calls} call${q.calls > 1 ? 's' : ''} · ${fmtT(q.cacheWrite)} cache-write tokens${q.credits ? ` · ≈${fmtC(q.credits)} cr` : ''}${share}`,
        el('span', { class: 'dim' }, ` · longest pause ${pauseText(q.longest)}`)));
    }
    // what the lines do not cover
    const covered = lines.reduce((a, x) => a + x.calls, 0);
    const rest = s.calls - covered - (s.unpriced || 0);
    const est = lines.filter((x) => !x.exact).reduce((a, x) => a + crSum(x.credits), 0);
    const rep = lines.filter((x) => x.exact).reduce((a, x) => a + (x.reported || 0), 0);
    const note = (t) => blocks.push(el('div', { class: 'ph dim' }, t));
    if (s.unpriced) note(`${s.unpriced} call${s.unpriced > 1 ? 's' : ''} without a price: the model not on GitHub’s price list (tokens only)`);
    if (rest > 0) {
      if (s.usd) note(`${dollars(s.usd)}: as the harness priced the calls (paid per use; nothing to break down)`);
      if ((s.credits || 0) - rep > 1e-6) note(`${fmtC(s.credits - rep)} cr as GitHub counted them, its response said (the model not on the list then)`);
      if ((s.creditsEst || 0) - est > 1e-6) note(`≈${fmtC(s.creditsEst - est)} cr priced before breakdowns were kept: tokens ${fmtT(s.tokens)}`);
      if (!s.usd && !s.credits && !s.creditsEst) note('a flat subscription (or a provider without a price): tokens only');
    }
    return el('div', { class: 'px-uprice', style }, el('div', { style: pad }, ...blocks));
  }
  const pauseText = (ms) => (ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${Math.floor(ms / 3600e3)} h ${String(Math.round((ms % 3600e3) / 60e3)).padStart(2, '0')}`);
  const unlisted = (s) => {
    const ms = Object.entries(s.models ?? {}).filter(([, m]) => m.unpriced).map(([k]) => k);
    return ms.length ? `: ${ms.join(', ')}` : '';
  };
  /** Its cost, each unit apart: "≈4.1 cr · $0.02"; — when it has none (tokens only). */
  function costEl(s, pre = null) {
    if (!s?.calls) return '';
    const cr = creditsOf(s);
    const parts = [];
    const tip = [];
    if (cr) {
      parts.push(el('span', { class: 'cr' }, `${s.creditsEst ? '≈' : ''}${fmtC(cr)} cr`));
      tip.push(`${cr.toFixed(2)} AI credits (${dollars(cr / 100)})${s.creditsEst ? `, ${s.credits ? `${fmtC(s.creditsEst)} of it ` : ''}estimated from the tokens at GitHub’s list prices${s.listed ? ` of ${new Date(s.listed).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}` : ', as GitHub counted them (its response to the harness said)'}`);
    }
    if (cr && kindsLine(s)) tip.push(kindsLine(s));
    if (s.usd) parts.push(el('span', { class: 'usd' }, dollars(s.usd))), tip.push(`${dollars(s.usd)} as the harness priced the calls (paid per use)`);
    if (s.unpriced) tip.push(`${s.unpriced} call${s.unpriced > 1 ? 's' : ''} of a paid provider without a price (a model not on GitHub’s price list${unlisted(s)})`);
    if (!parts.length) return el('span', { class: 'dim', title: s.unpriced ? tip.join('\n') : 'a flat subscription (or a provider without a price): tokens only' }, '—');
    if (pre) parts[0].prepend(pre); // Σ: with the first amount, on its line
    return el('span', { title: tip.join('\n') }, ...parts.flatMap((x, k) => (k ? [el('span', { class: 'dim' }, ' · '), x] : [x])), s.unpriced ? el('sup', {}, '+') : '');
  }
  const tokensEl = (s) => (s?.calls ? el('span', { title: `input ${s.input.toLocaleString()} · output ${s.output.toLocaleString()} · cache read ${s.cacheRead.toLocaleString()} · cache write ${s.cacheWrite.toLocaleString()}${s.reasoning ? ` · of the output reasoning ${s.reasoning.toLocaleString()}` : ''}` }, fmtT(s.tokens)) : '');
  const byUse = (o) => Object.entries(o ?? {}).sort((a, b) => b[1].tokens - a[1].tokens);
  function loadUsage(r) {
    const key = r.key;
    const u = S.usage?.key === key ? S.usage : null;
    if (u && (u.loading || Date.now() - u.at < 10e3)) return;
    S.usage = { ...(u ?? {}), key, loading: true, at: Date.now() };
    atf.fetch(`usage?root=${encodeURIComponent(r.root)}&id=${encodeURIComponent(r.id)}`).then(
      (got) => S.usage?.key === key && ((S.usage = { key, at: Date.now(), data: got.usage, pending: got.pending }), S.mode === 'usage' && redrawDoc()),
      (e) => S.usage?.key === key && ((S.usage = { key, at: Date.now(), error: e.message }), S.mode === 'usage' && redrawDoc()),
    );
  }
  function toggleSteps(id) {
    S.uopen.has(id) ? S.uopen.delete(id) : S.uopen.add(id);
    redrawDoc();
  }
  function toggleUPart(id) {
    S.ufold.has(id) ? S.ufold.delete(id) : S.ufold.add(id);
    redrawDoc();
  }
  const SORT_LABEL = { order: 'Task order', cost: 'Cost', tokens: 'Tokens', time: 'Model time' };
  /** Sort the Usage view: by `by` (null: the plan's order), high→low first, again: low→high, again: the plan's order. */
  function setUSort(by) {
    const [b, d] = S.usort.split('-');
    S.usort = !by ? 'order' : b !== by ? `${by}-desc` : d === 'desc' ? `${by}-asc` : 'order';
    redrawDoc();
  }
  const cycleUSort = () => ((S.usort = USAGE_SORTS[(USAGE_SORTS.indexOf(S.usort) + 1) % USAGE_SORTS.length]), redrawDoc());
  const UNIT_NAME = { credits: 'AI credits', usd: 'dollars', tokens: 'tokens' };
  /** Model time: "12 min", ≈ when some calls did not say theirs; — none did. */
  const timeEl = (s, t = null) => {
    if (!s?.calls) return '';
    if (!s.timed) return el('span', { class: 'dim', title: 'no call said how long it took (recorded before ATF measured it)' }, '—');
    const hours = s.ms / 3600e3;
    const cr = creditsOf(s);
    const tip = [
      `model time: ${span(s.ms)}, the calls’ own time added up (start to end of each)${s.timed < s.calls ? `; ${s.calls - s.timed} of ${s.calls} calls did not say theirs` : ''}`,
      hours > 0 ? `per model-hour: ${fmtT(Math.round(s.tokens / hours))} tokens${cr ? ` · ${fmtC(cr / hours)} cr` : ''}${s.usd ? ` · ${dollars(s.usd / hours)}` : ''}` : '',
      t?.started_at ? `the task: ${span((t.finished_at ? Date.parse(t.finished_at) : Date.now()) - Date.parse(t.started_at))} from started to ${t.finished_at ? t.status : 'now'} (elapsed, not model time)` : '',
    ].filter(Boolean);
    return el('span', { title: tip.join('\n') }, `${s.timed < s.calls ? '≈' : ''}${span(s.ms)}`);
  };
  // ---- Usage › Time and cost: model time against cost per task (a dot each), and what the
  // plan used over its days (agents' work and coordination, stacked). SVG drawn from the data;
  // colours: agents' work blue, coordination orange (validated for colour blindness on the
  // dark surface); text in the text colours; a tooltip on every mark; a click picks the task
  const SVGNS = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs = {}, ...kids) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) n.setAttribute(k, v);
    for (const k of kids.flat()) if (k != null && k !== '') n.append(typeof k === 'string' ? document.createTextNode(k) : k);
    return n;
  };
  const tipOf = (text) => svg('title', {}, text);
  /** A round step for about `n` gridlines up to `max`. */
  const niceStep = (max, n = 3) => {
    const raw = max / n || 1;
    const p = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw;
  };
  const TIME_STEPS = [5e3, 10e3, 30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 2 * 3600e3, 6 * 3600e3];
  const valueText = (v, unit) => (unit === 'credits' ? `${fmtC(v)} cr` : unit === 'usd' ? dollars(v) : `${fmtT(Math.round(v))} tokens`);
  const unitShort = (unit) => (unit === 'credits' ? 'cr' : unit === 'usd' ? '$' : 'tokens');
  function scatterChart(U, p, unit) {
    const { dots, rate, other } = usageScatter(U, p, { unit });
    if (dots.length < 2) return null;
    const W = 460, H = 230, L = 52, R = 14, T = 14, B = 30;
    const pw = W - L - R, ph = H - T - B;
    const xMax = Math.max(...dots.map((d) => d.ms)) * 1.08 || 1;
    const yMax = Math.max(...dots.map((d) => d.value)) * 1.12 || 1;
    const x = (v) => L + (v / xMax) * pw;
    const y = (v) => T + ph - (v / yMax) * ph;
    const g = [];
    const ys = niceStep(yMax);
    for (let v = 0; v <= yMax; v += ys) g.push(svg('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: 'grid' }), svg('text', { x: L - 6, y: y(v) + 4, class: 'ax', 'text-anchor': 'end' }, unit === 'tokens' ? fmtT(v) : unit === 'usd' ? `$${+v.toFixed(2)}` : String(+v.toFixed(2))));
    const xs = TIME_STEPS.find((s) => xMax / s <= 5) ?? 3600e3;
    for (let v = 0; v <= xMax; v += xs) g.push(svg('text', { x: x(v), y: H - 10, class: 'ax', 'text-anchor': v ? 'middle' : 'start' }, v ? span(v) : '0'));
    g.push(svg('line', { x1: L, x2: W - R, y1: T + ph, y2: T + ph, class: 'base' }));
    // the plan's rate: a task above the line used more for its model time than the plan does
    if (rate > 0) {
      const xe = Math.min(xMax, yMax / rate);
      const perH = rate * 3600e3;
      g.push(svg('line', { x1: x(0), y1: y(0), x2: x(xe), y2: y(rate * xe), class: 'rate' }, tipOf(`the plan’s rate: ${valueText(perH, unit)} per model-hour. Above the line: more for its time than the plan; below: less`)));
      g.push(svg('text', { x: x(xe) + (xe < xMax ? 6 : -4), y: y(rate * xe) + (xe < xMax ? 10 : -6), class: 'ax rl', 'text-anchor': xe < xMax ? 'start' : 'end' }, `plan: ${valueText(perH, unit)}/h`));
    }
    // the dots: labelled where few, else the ones that stand out; a label too near one already
    // placed: none (its tooltip has it)
    const cur = S.curKey?.startsWith('t-') ? S.curKey.slice(2) : null;
    const want = dots.length <= 10 ? dots : [...[...dots].sort((a, b) => b.value - a.value).slice(0, 5), ...[...dots].sort((a, b) => b.ms - a.ms).slice(0, 3)];
    const placed = [];
    const shown = new Set();
    for (const d of [...dots.filter((q) => q.id === cur), ...want]) {
      const px = x(d.ms), py = y(d.value);
      if (shown.has(d.id) || placed.some((q) => Math.abs(q[0] - px) < 34 && Math.abs(q[1] - py) < 13)) continue;
      placed.push([px, py]);
      shown.add(d.id);
    }
    for (const d of dots) {
      const t = p.tasks[d.id];
      const tip = `${d.id} ${t?.title ?? ''}\n${valueText(d.value, unit)} in ${span(d.ms)} model time${d.timed < d.calls ? ` (${d.calls - d.timed} of ${d.calls} calls without a time)` : ''}\n${fmtT(d.tokens)} tokens · ${d.calls} calls${d.ms ? `\n${valueText((d.value / d.ms) * 3600e3, unit)} per model-hour` : ''}`;
      g.push(svg('g', { class: `dot${d.id === cur ? ' on' : ''}`, onclick: null },
        svg('circle', { cx: x(d.ms), cy: y(d.value), r: d.id === cur ? 7 : 5, class: 'mk' }),
        shown.has(d.id) || d.id === cur ? svg('text', { x: x(d.ms) + 9, y: y(d.value) + 4, class: 'lb' }, d.id) : null,
        svg('circle', { cx: x(d.ms), cy: y(d.value), r: 12, class: 'hit' }, tipOf(tip))));
      g.at(-1).addEventListener('click', () => pickRow(`t-${d.id}`));
    }
    return el('div', { class: 'px-uchart' },
      el('h4', {}, `Model time and ${unit === 'tokens' ? 'tokens' : 'cost'} per task`, el('span', { class: 'dim' }, ` · ${unit === 'tokens' ? 'tokens' : UNIT_NAME[unit]} up, model time across · a click picks it${other ? ` · ${other} task${other === 1 ? '' : 's'} priced otherwise (dollars, a subscription) not shown` : ''}`)),
      svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'px-usvg', role: 'img', 'aria-label': `the tasks’ model time against their ${unit === 'tokens' ? 'tokens' : 'cost'}` }, g));
  }
  function timeChart(U, unit) {
    const sr = usageSeries(U.points, { by: 'cost', unit });
    if (!sr || sr.bins.length < 2) return null;
    const W = 460, H = 236, L = 52, R = 14, T = 14, B = 36;
    const pw = W - L - R, ph = H - T - B;
    const n = sr.bins.length;
    const yMax = Math.max(...sr.bins.map((b) => b.work + b.coord)) * 1.1 || 1;
    const y = (v) => T + ph - (v / yMax) * ph;
    const bw = pw / n;
    const g = [];
    const ys = niceStep(yMax);
    for (let v = 0; v <= yMax; v += ys) g.push(svg('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: 'grid' }), svg('text', { x: L - 6, y: y(v) + 4, class: 'ax', 'text-anchor': 'end' }, unit === 'tokens' ? fmtT(v) : unit === 'usd' ? `$${+v.toFixed(2)}` : String(+v.toFixed(2))));
    g.push(svg('line', { x1: L, x2: W - R, y1: T + ph, y2: T + ph, class: 'base' }));
    const day = sr.size >= 86400e3;
    const lbl = (t) => (day ? new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }) : hm(t));
    const every = Math.max(1, Math.ceil(n / 6));
    let sum = 0;
    let lastDay = null;
    sr.bins.forEach((b, i) => {
      const x0 = L + i * bw + 1;
      const w = Math.max(1, bw - 2); // a 2px gap between bars
      sum += b.work + b.coord;
      const tip = `${at(b.t)} – ${sr.size >= 86400e3 ? at(b.t + sr.size) : hm(b.t + sr.size)}\nagents’ work ${valueText(b.work, unit)} · coordination ${valueText(b.coord, unit)}\nso far ${valueText(sum, unit)} of ${valueText(sr.total, unit)}`;
      const hw = b.work ? Math.max(1, (b.work / yMax) * ph) : 0;
      const hc = b.coord ? Math.max(1, (b.coord / yMax) * ph) : 0;
      const parts = [];
      if (hw) parts.push(svg('rect', { x: x0, y: T + ph - hw, width: w, height: hw, rx: Math.min(2, w / 2), class: 'work' }));
      if (hc) parts.push(svg('rect', { x: x0, y: T + ph - hw - (hw ? 2 : 0) - hc, width: w, height: hc, rx: Math.min(2, w / 2), class: 'coord' })); // 2px apart
      g.push(svg('g', {}, parts, svg('rect', { x: L + i * bw, y: T, width: bw, height: ph, class: 'hit' }, tipOf(tip))));
      // a time; under it the day where it starts (the first, and on a new day)
      if (i % every === 0) {
        const d = new Date(b.t).toDateString();
        const newDay = !day && d !== lastDay;
        lastDay = d;
        g.push(svg('text', { x: x0 + w / 2, y: H - 16, class: 'ax', 'text-anchor': 'middle' }, lbl(b.t), newDay ? svg('tspan', { x: x0 + w / 2, dy: 12, class: 'dd' }, new Date(b.t).toLocaleDateString([], { day: 'numeric', month: 'short' })) : null));
      }
    });
    const per = { [15 * 60e3]: '15 minutes', [30 * 60e3]: '30 minutes', [3600e3]: 'hour', [2 * 3600e3]: '2 hours', [3 * 3600e3]: '3 hours', [6 * 3600e3]: '6 hours', [12 * 3600e3]: '12 hours', [86400e3]: 'day', [2 * 86400e3]: '2 days', [7 * 86400e3]: 'week' }[sr.size];
    return el('div', { class: 'px-uchart' },
      el('h4', {}, `${unit === 'tokens' ? 'Tokens' : UNIT_NAME[unit][0].toUpperCase() + UNIT_NAME[unit].slice(1)} per ${per}`, el('span', { class: 'dim' }, ` · ${valueText(sr.total, unit)} in all`)),
      el('div', { class: 'px-uleg' }, el('span', {}, el('i', { class: 'work' }), 'agents’ work'), el('span', {}, el('i', { class: 'coord' }), 'coordination')),
      svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'px-usvg', role: 'img', 'aria-label': `what the plan used per ${per}` }, g));
  }
  function usageOf(r, p) {
    loadUsage(r);
    const u = S.usage?.key === r.key ? S.usage : null;
    if (!u?.data) return [el('div', { class: 'px-empty' }, u?.error ? `The usage could not be read: ${u.error}` : 'Reading the usage…')];
    const U = u.data;
    const T = U.total;
    if (!T.calls)
      return [el('div', { class: 'px-empty' }, 'No model calls recorded for this plan yet.', el('div', { class: 'dim px-unote' }, 'The agents ATF starts (pi, opencode, Copilot CLI) record each call: its tokens, how long it took, and a cost where the subscription has one. Runs from before were not recorded.'))];
    const { unit, by, dir, rows } = usageRows(U, p, { sort: S.usort, open: S.uopen, folded: S.ufold });
    // the share bar: of the plan's total, in what it is sorted by (the plan's order: the cost)
    const shareBy = by ?? 'cost';
    const whole = usageValue(T, shareBy, unit) || 1;
    const shareName = shareBy === 'cost' ? UNIT_NAME[unit] : shareBy === 'time' ? 'model time' : 'tokens';
    const cell = (cls, ...k) => el('span', { class: cls }, ...k);
    const sortHd = (key, label) => {
      const on = by === key;
      return el('span', { class: `num sh${on ? ' on' : ''}`, title: `sort by ${key === 'time' ? 'model time' : label.toLowerCase()}${key === 'cost' ? ` (in ${UNIT_NAME[unit]})` : ''}: high→low, again low→high, again the plan’s order (u cycles)`, onclick: () => setUSort(key) }, label, on ? (dir === 'desc' ? ' ↓' : ' ↑') : '');
    };
    const head = (first, last) => el('div', { class: 'px-urow hd' }, cell('id'), cell('tt', first), sortHd('tokens', 'Tokens'), sortHd('cost', 'Cost'), sortHd('time', 'Time'), cell('num', 'Calls'), cell('bar', ''), cell('who', last));
    const bar = (s) => {
      const v = usageValue(s, shareBy, unit);
      if (!v) return cell('bar');
      const pc = (v / whole) * 100;
      return el('span', { class: 'bar', title: `${pc < 1 ? '<1' : Math.round(pc)}% of the plan’s ${shareName}` }, el('i', { style: { width: `${Math.max(1, Math.min(100, pc)).toFixed(1)}%` } }));
    };
    const sig = (x) => (x ? [el('span', { class: 'sig' }, 'Σ '), x] : x); // a part's: its tasks added up
    const line = (s, what, t, sum = false) => [cell('num', ...[tokensEl(s)].flatMap((x) => (sum ? sig(x) : [x]))), cell('num cost', costEl(s, sum ? el('span', { class: 'sig' }, 'Σ ') : null)), cell('num', ...[timeEl(s, t)].flatMap((x) => (sum ? sig(x) : [x]))), cell('num dim', String(s.calls)), bar(s), cell('who dim', what)];
    // the guides: a line down from each part through its tasks (where a row is, which part it is in)
    const guides = (depth) => (depth > 0 ? { backgroundImage: Array(depth).fill('linear-gradient(var(--surface2), var(--surface2))').join(', '), backgroundRepeat: 'no-repeat', backgroundSize: '1px 100%', backgroundPosition: Array.from({ length: depth }, (_, l) => `${13 + l * 14}px 0`).join(', ') } : {});
    const none = () => [cell('num dim', '—'), cell('num'), cell('num'), cell('num'), cell('bar'), cell('who')];
    const out = [];
    const span0 = U.first && U.last ? `${at(Date.parse(U.first))} → ${at(Date.parse(U.last))}` : '';
    out.push(el('div', { class: 'px-day px-sect' }, 'What it used ', el('span', { class: 'n' }, `${T.calls} model call${T.calls === 1 ? '' : 's'} · ${span0}`)));
    const big = (label, v, sub) => el('div', { class: 'px-ubig' }, el('h4', {}, label), el('div', { class: 'v' }, v), el('div', { class: 'dim' }, sub));
    const cr = creditsOf(T);
    const coordAll = Object.entries(U.coordination).reduce((a, [id, x]) => (p.tasks[id]?.parent ? a : a + x.tokens), 0) + U.plan.tokens; // a part's: in its parent's already
    out.push(el('div', { class: 'px-ubigs' },
      big('Tokens', tokensEl(T), `${fmtT(T.input)} in · ${fmtT(T.output)} out · ${fmtT(T.cacheRead)} cache read`),
      cr ? big('AI credits', `${T.creditsEst ? '≈' : ''}${fmtC(cr)}`, `${dollars(cr / 100)} · Copilot${T.creditsEst ? ` · ≈${fmtC(T.creditsEst)} estimated` : ''}`) : '',
      T.usd ? big('Paid per use', dollars(T.usd), 'as the harnesses priced the calls') : '',
      T.timed ? big('Model time', timeEl(T), T.timed < T.calls ? `${T.calls - T.timed} calls without a time` : 'the calls’ own time, added up') : '',
      coordAll ? big('Coordination', fmtT(coordAll), 'tokens: the coordinators’, about the tasks and the plan') : ''));

    // time and cost: per task, and over the plan's days (where there is enough to draw)
    const sc = scatterChart(U, p, unit);
    const tc = timeChart(U, unit);
    if (sc || tc) out.push(el('div', { class: 'px-day px-sect' }, 'Time and cost'), el('div', { class: 'px-ucharts' }, sc ?? '', tc ?? ''));

    // per task: the plan's tree, each level its parts added up
    out.push(el('div', { class: 'px-usort' }, el('span', { class: 'dim' }, 'Sort '),
      ...['order', 'cost', 'tokens', 'time'].map((k) => {
        const on = k === 'order' ? !by : by === k;
        return el('button', { class: on ? 'on' : '', title: k === 'order' ? 'as the plan orders its tasks' : `high→low, again low→high${k === 'cost' ? ` (in ${UNIT_NAME[unit]}: other units are not compared)` : ''} · u cycles`, onclick: () => setUSort(k === 'order' ? null : k) }, SORT_LABEL[k], on && k !== 'order' ? (dir === 'desc' ? ' ↓' : ' ↑') : '');
      }),
      el('span', { class: 'dim n' }, by ? ' · within each part' : '')));
    out.push(el('div', { class: 'px-day px-sect' }, 'Per task ', el('span', { class: 'n' }, 'Σ a part: its tasks added up · a task: its steps added up · the coordination about it apart, not added')), head('Task', 'Models · agents'));
    for (const row of rows) {
      const pad = { paddingLeft: `${row.depth * 14}px` };
      const t = row.id ? p.tasks[row.id] : null;
      const s = row.sum;
      if (row.kind === 'task') {
        const id = row.id;
        const what = !s ? '' : row.parent ? `Σ of ${t.children.join(' + ')}` : [byUse(s.models).map(([k]) => k).join(', '), byUse(s.agents).map(([k]) => k).join(', ')].filter(Boolean).join(' · ');
        const can = row.parent || s;
        const tw = !can ? cell('tw') : el('span', { class: 'tw', title: row.parent ? 'its tasks (l, h)' : 'its steps, models and agents (l, h)', onclick: (e) => (e.stopPropagation(), row.parent ? toggleUPart(id) : toggleSteps(id)) }, row.open ? '▾' : '▸');
        out.push(el('div', { class: `px-urow t${row.parent ? ' parent' : ''}`, style: guides(row.depth), title: row.parent ? `${id}: its tasks added up (${t.children.join(', ')}); its own agents’ work: none. The coordination about it: apart` : '', 'data-key': `t-${id}`, 'data-pick': id, onclick: () => pickRow(`t-${id}`) },
          el('span', { class: 'id mono', style: pad }, tw, id), cell('tt', t.title), ...(s ? line(s, what, row.parent ? null : t, row.parent) : none())));
      } else if (row.kind === 'coord') {
        const tw = row.can ? el('span', { class: 'tw', title: 'its models and coordinators' }, row.open ? '▾' : '▸') : '';
        out.push(el('div', { class: 'px-urow sub co', style: guides(row.depth), ...(row.can ? { onclick: () => toggleSteps(row.key) } : {}) }, cell('id'), cell('tt', el('span', { style: pad }, tw, '↳ coordination about it')), ...line(s, row.can ? byUse(s.models).map(([k]) => k).join(', ') : '')));
      } else if (row.kind === 'step') {
        const k = `${row.id}#${row.n}`;
        const [a, z] = String(row.n).split('..');
        const label = row.n === '-' ? (t.steps?.length ? 'outside its steps' : 'its work (no steps)') : z ? `steps ${a}–${z} together` : `step ${row.n} · ${t.steps?.[row.n - 1]?.title ?? ''}`;
        const tw = el('span', { class: 'tw', title: 'its models and agents', onclick: (e) => (e.stopPropagation(), toggleSteps(k)) }, row.open ? '▾' : '▸');
        const why = z ? `steps ${a}–${z} were checked off together, with no model call between them: their work cannot be told apart (the agent checked them off at the end)` : '';
        out.push(el('div', { class: 'px-urow sub st', style: guides(row.depth), title: why, onclick: () => toggleSteps(k) }, cell('id'), cell('tt', el('span', { style: pad }, tw, label)), ...line(s, Object.keys(s.models ?? {}).join(', '))));
      } else if (row.kind === 'model') {
        const tw = el('span', { class: 'tw', title: 'how its cost was worked out' }, row.open ? '▾' : '▸');
        out.push(el('div', { class: 'px-urow sub md', style: guides(row.depth), onclick: () => toggleSteps(row.key) }, cell('id'), cell('tt', el('span', { style: pad }, tw, el('span', { class: 'dim' }, 'model '), row.name)), ...line(s, '')));
      } else if (row.kind === 'price') {
        out.push(priceEl(s, row.depth, guides(row.depth)));
      } else if (row.kind === 'agent') {
        out.push(el('div', { class: 'px-urow sub', style: guides(row.depth) }, cell('id'), cell('tt', el('span', { style: pad }, el('span', { class: 'dim' }, 'agent '), row.name)), ...line(s, s.harness ?? '')));
      } else {
        const tw = row.can ? el('span', { class: 'tw', title: row.kind === 'plan' ? 'its models and coordinators' : 'their models and agents' }, row.open ? '▾' : '▸') : cell('tw');
        out.push(el('div', { class: 'px-urow t none', ...(row.can ? { onclick: () => toggleSteps(row.key) } : {}) }, el('span', { class: 'id mono' }, tw), cell('tt dim', row.kind === 'plan' ? 'the plan: coordination about no task' : 'agents, on no task (none started)'), ...line(s, row.can ? [byUse(s.models).map(([k]) => k).join(', '), byUse(s.agents).map(([k]) => k).join(', ')].filter(Boolean).join(' · ') : '')));
      }
    }
    if (!rows.length) out.push(el('div', { class: 'dim px-unote' }, 'None on a task.'));

    const val = (x) => usageValue(x, by ?? 'tokens', unit);
    const ranked = (o) => Object.entries(o ?? {}).sort((a, b) => (by && dir === 'asc' ? 1 : -1) * (val(a[1]) - val(b[1])));
    out.push(el('div', { class: 'px-day px-sect' }, 'Per model'), head('Model', 'Provider'));
    for (const [m, x] of ranked(U.models)) {
      const k = `@${m}`;
      out.push(el('div', { class: 'px-urow md', onclick: () => toggleSteps(k) }, cell('id'), cell('tt', el('span', { class: 'tw', title: 'how its cost was worked out' }, S.uopen.has(k) ? '▾' : '▸'), m), ...line(x, x.provider ?? '')));
      if (S.uopen.has(k)) out.push(priceEl(x, 1, {}));
    }
    out.push(el('div', { class: 'px-day px-sect' }, 'Per agent'), head('Agent', 'Harness · models · tasks'));
    for (const [a, x] of ranked(U.agents))
      out.push(el('div', { class: 'px-urow' }, cell('id'), cell('tt', a, x.role === 'coordinator' ? el('span', { class: 'dim' }, ' coordinator') : '', x.person && x.person !== S.doc.me ? el('span', { class: 'dim', title: x.person }, ` · ${String(x.person).split('@')[0]}’s`) : ''), ...line(x, [x.harness, byUse(x.models).map(([k]) => k).join(', '), x.tasks?.length ? x.tasks.join(', ') : ''].filter(Boolean).join(' · '))));
    out.push(el('div', { class: 'dim px-unote' },
      'Tokens for every model. A cost where the subscription has one, in its unit: Copilot’s AI credits (cr; 1 credit = $0.01; ≈ estimated from the tokens at GitHub’s list prices where GitHub’s response did not say them), dollars where a provider is paid per use; a flat subscription: tokens only. ',
      'Model time: how long the calls took, added up (not how long the task was open: that is in its tooltip). The bars: each row’s share of the plan’s total in what it is sorted by. ',
      'Agents write what they used to the plan when a step or their task’s status changes, coordinators whenever they write to it: a shared plan shows everyone’s.',
      u.pending ? ` Includes ${u.pending} agent${u.pending > 1 ? 's’' : '’s'} calls on this machine not written to the plan yet.` : ''));
    return out;
  }

  function lanesOf(p) {
    const L = lanes(p);
    const leaves = Object.values(L.rows).filter((x) => !x.group);
    if (!leaves.length) return [el('div', { class: 'px-empty' }, 'No tasks yet.')];
    // the time shown: the whole plan, or its last stretch (what is before it is cut at its edge)
    const t0 = RANGE_MS[S.range] ? Math.max(L.start, L.end - RANGE_MS[S.range]) : L.start;
    const len = Math.max(L.end - t0, 60e3);
    const cl = (t) => Math.max(t0, t);
    const x = (t) => `${(((cl(t) - t0) / len) * 100).toFixed(3)}%`;
    const w = (a, b) => `max(2px, ${(((b - cl(a)) / len) * 100).toFixed(3)}%)`;
    const shown = (a, b) => b >= t0;
    const go = (id) => {
      pickRow(`t-${id}`);
      body.querySelector(`[data-key="t-${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    const out = [];
    // where the time went: the plan's task time per state, and the tasks that took longest in each
    const T = L.totals;
    const parts = [
      ['working', 'at work', T.working],
      ['blocked human', 'blocked on you', T['blocked-human']],
      ['review human', 'in review by you', T['review-human']],
      ['blocked', 'blocked on the coordinator', T['blocked-coordinator']],
      ['blocked tasks', 'blocked on other tasks', T['blocked-tasks']],
      ['review', 'in review by an agent', T['review-agent']],
    ].filter((q) => q[2] > 0);
    const all = parts.reduce((n, q) => n + q[2], 0) || 1;
    const top = (k, label, title) =>
      el('div', { class: 'px-ltop' }, el('h4', { title }, label),
        L.top[k].length ? L.top[k].map((q) => el('a', { class: 'px-ltr', title: p.tasks[q.id].title, onclick: () => go(q.id) }, el('span', { class: 'mono id' }, q.id), el('span', { class: 'tt' }, p.tasks[q.id].title), el('span', { class: 'du' }, span(q.ms), L.rows[q.id].stats.started || k !== 'waiting' ? '' : ' …'))) : el('div', { class: 'dim' }, 'none'));
    out.push(el('div', { class: 'px-lsum' },
      el('div', { class: 'px-day px-sect' }, 'Where the time went ', el('span', { class: 'n' }, `the whole plan: ${span(L.end - L.start)} ${L.open ? 'so far' : 'in all'} · the tasks’ time added up, once started`)),
      el('div', { class: 'px-lbar' }, parts.map(([c, label, v]) => el('span', { class: `sg ${c}`, style: { width: `${(v / all) * 100}%` }, title: `${label}: ${span(v)} (${Math.round((v / all) * 100)}%)` }))),
      el('div', { class: 'px-lleg' }, parts.map(([c, label, v]) => el('span', {}, el('i', { class: `sg ${c}` }), `${label} `, el('b', {}, span(v)))), T.waiting ? el('span', { title: 'from added to first started (those not started yet: until now), not in the bar' }, el('i', { class: 'sg waiting' }), 'and waiting to start ', el('b', {}, span(T.waiting))) : '', T.quiet ? el('span', { title: `at work with nothing written to the plan for ${span(QUIET)} or more` }, el('i', { class: 'qt' }), 'of it quiet ', el('b', {}, span(T.quiet))) : ''),
      el('div', { class: 'px-ltops' },
        top('working', 'Longest at work', 'time in progress, all its stretches added up'),
        top('blocked', 'Longest blocked', 'waiting on you, the coordinator or other tasks'),
        top('review', 'Longest in review', 'handed in, until accepted or sent back'),
        top('quiet', 'Longest quiet at work', 'in progress with nothing written to the plan (progress, steps, notes, artifacts): its agent may have worked in its terminal'),
        top('waiting', 'Longest waiting to start', 'from added to first started (…: still waiting)'))));
    // the time axis: about six ticks
    const step = TICKS.find((s) => len / s <= 7) ?? TICKS[TICKS.length - 1];
    const ticks = [];
    for (let t = Math.ceil(t0 / step) * step; t <= L.end; t += step) ticks.push(t);
    const days = len > 20 * 3600e3;
    out.push(el('div', { class: 'px-lane px-laxis' }, el('div', { class: 'lb dim' }, `${at(t0)} → ${L.open ? 'now' : at(L.end)}`), el('div', { class: 'tr' }, ticks.map((t) => el('span', { class: 'tk', style: { left: x(t) } }, days ? at(t) : hm(t))))));
    const nowLine = L.open ? el('span', { class: 'now', style: { left: '100%' }, title: 'now' }) : '';
    for (const id of p.order) {
      const r = L.rows[id];
      if (!r) continue;
      const t = p.tasks[id];
      const lb = el('div', { class: 'lb', style: { paddingLeft: `${4 + t.depth * 14}px` } }, el('span', { class: 'mono id' }, id), ' ', el('span', { class: 'tt' }, t.title));
      if (r.group) {
        out.push(el('div', { class: 'px-lane group', 'data-key': `t-${id}`, 'data-pick': id, onclick: () => pickRow(`t-${id}`) }, lb, el('div', { class: 'tr' }, shown(r.from, r.to) && el('span', { class: 'gs', style: { left: x(r.from), width: w(r.from, r.to) }, title: `${id}: ${at(r.from)} → ${r.open ? 'now' : at(r.to)} · ${span(r.to - r.from)}` }), nowLine)));
        continue;
      }
      const s = r.stats;
      const tip = [`${id} ${t.title}`, s.lead != null ? `${span(s.lead)} from added to ${ENDS[r.end.state]}` : '', s.working ? `${span(s.working)} at work` : '', s.blocked ? `${span(s.blocked)} blocked` : '', s.review ? `${span(s.review)} in review` : '', s.quiet ? `longest quiet ${span(s.quiet)}` : ''].filter(Boolean).join('\n');
      out.push(el('div', { class: 'px-lane', 'data-key': `t-${id}`, 'data-pick': id, title: tip, onclick: () => pickRow(`t-${id}`) },
        lb,
        el('div', { class: 'tr' },
          r.segs.filter((g) => shown(g.from, g.to)).map((g) => el('span', { class: `sg ${g.state}${g.who ? ` ${g.who}` : ''}${g.open ? ' open' : ''}`, style: { left: x(g.from), width: w(g.from, g.to) }, title: `${LANE[g.state]}${whoOfSeg(g)}\n${at(g.from)} → ${g.open ? 'now' : at(g.to)} · ${span(g.to - g.from)}${g.by ? `\nby ${who(g.by, g.person)}` : ''}` })),
          r.quiet.filter((q) => shown(q.from, q.to)).map((q) => el('span', { class: 'qt', style: { left: x(q.from), width: w(q.from, q.to) }, title: `quiet: nothing written to the plan for ${span(q.to - q.from)}${q.open ? ', until now' : ''}\n${at(q.from)} → ${q.open ? 'now' : at(q.to)}` })),
          r.activity.filter((a) => a >= t0).map((a) => el('span', { class: 'dt', style: { left: x(a) } })),
          r.moves.filter((m) => m.at >= t0).map((m) => el('span', { class: `mv ${m.type}`, style: { left: x(m.at) }, title: m.type === 'held' ? `${m.from && m.to ? `taken from ${who(m.from)} by ${who(m.to)}` : m.to ? `held by ${who(m.to)}` : `let go by ${who(m.from)}`} · ${at(m.at)}` : `assigned to ${m.to ? who(m.to) : 'nobody'} · ${at(m.at)}` }, m.type === 'held' ? '↷' : '›')),
          r.end && r.end.at >= t0 ? el('span', { class: `em ${r.end.state}`, style: { left: x(r.end.at) }, title: `${ENDS[r.end.state]} · ${at(r.end.at)}${r.end.by ? ` by ${who(r.end.by, r.end.person)}` : ''}` }) : '',
          nowLine)));
    }
    out.push(el('div', { class: 'px-meta px-hint' }, 'Each bar: waiting to start, at work, blocked, in review; hatched: quiet at work (nothing written to the plan), dots: progress, steps, notes, artifacts; ↷ changed hands. Hover for times. j k to move, a lane opens its task.'));
    return out;
  }
  // ---- a lane's page, in the details: its numbers first (each with its rank in the plan), its stretches, then the task in brief
  const ORD = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
  function showLane(id, { replace = false } = {}) {
    S.shownTask = id;
    markShown();
    const key = S.sel;
    atf.openPage(key, { id: `lane-${id}`, task: id, title: 'Its time', replace: replace || undefined, render: (host) => lanePage(host, key, id) });
  }
  function lanePage(host, key, id) {
    const p = S.sel === key ? S.doc?.plan : null;
    const t = p?.tasks[id];
    if (!t) return void host.replaceChildren(el('div', { class: 'px-lp' }, el('p', { class: 'dim' }, 'Open the plan in Plans to see this again.')));
    const L = lanes(p);
    const r = L.rows[id];
    const leaves = Object.values(L.rows).filter((x) => !x.group);
    const kids = r?.group ? leaves.filter((x) => { for (let y = p.tasks[x.id].parent; y; y = p.tasks[y]?.parent) if (y === id) return true; return false; }) : [];
    const add = (f) => kids.reduce((n, k) => n + f(k.stats), 0);
    const s = !r ? null : r.group ? { working: add((x) => x.working), blocked: add((x) => x.blocked), review: add((x) => x.review), waiting: add((x) => x.waiting), quiet: Math.max(0, ...kids.map((k) => k.stats.quiet)), quietAll: add((x) => x.quietAll), writes: add((x) => x.writes), sentBack: add((x) => x.sentBack), age: r.to - r.from, blockedOn: { human: add((x) => x.blockedOn.human), coordinator: add((x) => x.blockedOn.coordinator), tasks: add((x) => x.blockedOn.tasks) } } : r.stats;
    // its rank among the plan's tasks (longest first), where it has some
    const rank = (f, v) => {
      if (r?.group || !v) return '';
      const n = leaves.filter((x) => f(x.stats) > v).length + 1;
      return `${ORD(n)} longest of ${leaves.length}`;
    };
    const tile = (label, v, sub, cls = '', tip = '') => el('div', { class: `px-lt ${cls}`, title: tip || null }, el('div', { class: 'lab' }, label), el('div', { class: 'val' }, v && v !== '0 s' ? v : '—'), sub ? el('div', { class: 'sub' }, sub) : '');
    const ended = r?.end;
    const out = [];
    out.push(el('div', { class: 'px-lp-h' }, el('span', { class: 'mono id' }, id), ' ', el('b', {}, t.title), ' ', el('span', { class: `st ${t.status}` }, STATE[t.status] ?? t.status)));
    const by = [t.holder ? `held by ${who(t.holder)}` : '', t.assignee ? `assigned to ${who(t.assignee, t.owner_person)}` : '', t.deps.length ? `after ${t.deps.join(', ')}` : ''].filter(Boolean).join(' · ');
    if (by || r) out.push(el('div', { class: 'px-lp-m dim' }, [by, r ? `${when(new Date(r.from).toISOString())} → ${ended ? `${STATE[ended.state]} ${when(new Date(ended.at).toISOString())}` : r.group ? (r.open ? 'now' : when(new Date(r.to).toISOString())) : 'now'}` : ''].filter(Boolean).join(' · ')));
    if (!r) out.push(el('p', { class: 'dim' }, 'No times recorded for it.'));
    else {
      const bo = s.blockedOn;
      out.push(el('div', { class: 'px-lts' },
        tile(r.group ? 'Span' : ended ? 'Lead time' : 'Age', span(s.age), r.group ? `${kids.length} tasks, first added to ${r.open ? 'now' : 'last finished'}` : ended ? `added to ${STATE[ended.state]}` : 'added to now, not finished', 'lead', 'from added to finished'),
        r.group ? '' : tile('Cycle time', span(s.cycle), s.cycle != null ? 'first started to finished' : s.started ? 'started, not finished' : 'not started', 'cycle'),
        tile('At work', span(s.working), [r.group ? '' : rank((x) => x.working, s.working), !r.group && s.stretches > 1 ? `in ${s.stretches} stretches` : ''].filter(Boolean).join(' · '), 'working'),
        tile('Blocked', span(s.blocked), [rank((x) => x.blocked, s.blocked), [bo.human ? `on you ${span(bo.human)}` : '', bo.coordinator ? `on the coordinator ${span(bo.coordinator)}` : '', bo.tasks ? `on other tasks ${span(bo.tasks)}` : ''].filter(Boolean).join(', ')].filter(Boolean).join(' · '), 'blocked'),
        tile('In review', span(s.review), [rank((x) => x.review, s.review), s.sentBack ? `sent back ${s.sentBack}×` : ''].filter(Boolean).join(' · '), 'review'),
        tile('Waiting to start', span(s.waiting), [rank((x) => x.waiting, s.waiting), r.group || s.started ? '' : 'still waiting'].filter(Boolean).join(' · '), 'waiting'),
        tile('Quiet at work', span(s.quiet), [s.quiet ? 'the longest' : '', s.quietAll > s.quiet ? `${span(s.quietAll)} in all` : '', rank((x) => x.quiet, s.quiet)].filter(Boolean).join(' · '), 'quiet', `in progress with nothing written to the plan for ${span(QUIET)} or more: its agent may have worked in its terminal`),
        tile('Written to the plan', String(s.writes), 'progress, steps, notes, artifacts', 'writes'),
        r.group ? '' : tile('Changed hands', String(r.moves.length), r.moves.length ? r.moves.map((m) => (m.type === 'held' ? `${m.from ? `${who(m.from)} → ` : ''}${m.to ? who(m.to) : 'nobody'}` : `→ ${m.to ? who(m.to) : 'nobody'}`)).join(', ') : '', 'moves')));
      // where its own time went, on its own scale
      if (!r.group && r.segs.length) {
        const a = r.from;
        const len = Math.max((ended?.at ?? r.segs.at(-1).to) - a, 1);
        out.push(el('div', { class: 'px-lp-bar' }, r.segs.map((g) => el('span', { class: `sg ${g.state}${g.who ? ` ${g.who}` : ''}`, style: { left: `${((g.from - a) / len) * 100}%`, width: `max(2px, ${((g.to - g.from) / len) * 100}%)` }, title: `${LANE[g.state]}${whoOfSeg(g)} · ${span(g.to - g.from)}` })), r.quiet.map((q) => el('span', { class: 'qt', style: { left: `${((q.from - a) / len) * 100}%`, width: `${((q.to - q.from) / len) * 100}%` } }))));
        out.push(el('h3', { class: 'px-lp-s' }, 'Its stretches'));
        out.push(el('table', { class: 'px-lp-t' }, el('tbody', {}, r.segs.map((g) => el('tr', {}, el('td', {}, el('i', { class: `sg ${g.state}${g.who ? ` ${g.who}` : ''}` }), LANE[g.state], whoOfSeg(g)), el('td', { class: 'dim' }, at(g.from)), el('td', { class: 'num' }, span(g.to - g.from), g.open ? ' …' : ''), el('td', { class: 'dim' }, g.by ? who(g.by, g.person) : ''))))));
      }
      if (r.group) {
        out.push(el('h3', { class: 'px-lp-s' }, 'Its tasks'));
        out.push(el('table', { class: 'px-lp-t' }, el('thead', {}, el('tr', {}, el('th', {}, ''), el('th', { class: 'num' }, 'at work'), el('th', { class: 'num' }, 'blocked'), el('th', { class: 'num' }, 'review'), el('th', { class: 'num' }, 'lead'))),
          el('tbody', {}, kids.map((k) => el('tr', { class: 'go', onclick: () => pickRow(`t-${k.id}`) }, el('td', {}, el('span', { class: 'mono id' }, k.id), ' ', p.tasks[k.id].title), el('td', { class: 'num' }, k.stats.working ? span(k.stats.working) : '—'), el('td', { class: 'num' }, k.stats.blocked ? span(k.stats.blocked) : '—'), el('td', { class: 'num' }, k.stats.review ? span(k.stats.review) : '—'), el('td', { class: 'num' }, span(k.stats.lead ?? k.stats.age), k.end ? '' : ' …'))))));
      }
    }
    // the task in brief: the whole of it one click away
    const desc = (t.description || '').replace(/\s+/g, ' ').trim();
    out.push(el('h3', { class: 'px-lp-s' }, 'The task'));
    out.push(el('div', { class: 'px-lp-brief' }, desc ? el('p', {}, desc.length > 280 ? `${desc.slice(0, 280)}…` : desc) : el('p', { class: 'dim' }, 'No description.'),
      t.acceptance.length ? el('p', { class: 'dim' }, `${t.acceptance.length} criteria to be done`) : '',
      el('a', { onclick: () => atf.openTask(key, id, { replace: false }) }, 'The whole task →')));
    host.replaceChildren(el('div', { class: 'px-lp' }, out));
  }
  // ---- the Search: everything in the plan (server.mjs find), by source; a hit opens at its place
  const TYPE = (t) => String(t).replace(/^(task|plan|question)\./, '').replace(/_/g, ' ');
  // What is shown stays until the next answer is there (no blank “searching…” between two keys),
  // and a plan that changes does not search again on its own: the page says so, a click searches
  const wantOf = () => `${S.sel}|${S.q2.trim()}`;
  let findTimer = 0;
  /** The last answer, if it is this plan's (for other words maybe: the next is on its way). */
  const shownFound = () => (S.found?.plan === S.sel ? S.found : null);
  /** Asks the server for the words typed (a moment after typing) unless it answered them already; redraws when it does. */
  function found() {
    const want = wantOf();
    if ((S.found?.for === want && !S.found.again) || S.finding === want) return;
    const r = S.rows.find((x) => x.key === S.sel);
    const q = S.q2.trim();
    const seq = S.doc?.plan.seq ?? null;
    S.finding = want;
    clearTimeout(findTimer);
    findTimer = setTimeout(async () => {
      let got;
      try {
        got = await atf.fetch(`find?root=${encodeURIComponent(r.root)}&id=${encodeURIComponent(r.id)}&q=${encodeURIComponent(q)}`);
      } catch (e) {
        got = { error: e.message };
      }
      if (S.finding !== want) return;
      S.finding = null;
      S.found = { for: want, plan: r.key, q, seq, ...got };
      if (S.mode === 'find') redrawDoc(), drawChips();
    }, 200);
  }
  let findSig = null;
  /** The line on top of the hits: how many, how fast, whether the plan changed since. */
  /** The tasks the Search's words match (ids, titles, descriptions, people: here, at once). */
  let taskFind = null;
  function taskHits() {
    if (!S.doc || !S.q2.trim()) return [];
    if (taskFind?.doc !== S.doc || taskFind.q !== S.q2) {
      const p = S.doc.plan;
      taskFind = { doc: S.doc, q: S.q2, hits: findTasks(p, terms(S.q2), (t) => [who(t.assignee, t.owner_person), t.holder ? who(t.holder) : '', t.reviewer ? who(t.reviewer, t.reviewer_person) : '']) };
    }
    return taskFind.hits;
  }
  function findHead(f) {
    const all = Object.values(f.counts).reduce((a, b) => a + b, 0) + taskHits().length;
    const again = () => ((f.again = true), drawBody());
    return el('div', { class: 'px-meta px-hint px-fhead' },
      S.finding ? 'searching…' : [all ? `${all} found` : 'Nothing found', ` · ${f.by === 'rg' ? 'ripgrep' : 'read here'}, ${f.ms} ms`, f.more ? ' · the first 200 files shown' : ''],
      !S.finding && S.doc.plan.seq !== f.seq ? [' · the plan changed since: ', el('a', { onclick: again }, 'search again')] : '');
  }
  function findOf(p) {
    if (!S.q2.trim())
      return [el('div', { class: 'px-find-help' },
        el('p', {}, 'Search everything in this plan:'),
        el('ul', {}, ...[['Tasks', 'their ids (T3: and its parts), titles, descriptions, criteria, steps, who works on them'], ['Plan log', 'every event: what was created, said, decided, asked and answered, handed in, done'], ['Documents', 'its documents folder and the documents it lists'], ['Written files', 'what its agents wrote outside the code, each version'], ['Scratch', 'its agents’ temporary files'], ['Run output', 'what its builds, tests and commands printed']].map(([a, b]) => el('li', {}, el('b', {}, a), ` · ${b}`))),
        el('p', { class: 'dim' }, 'Every word must be there (any case); "quotes" for a phrase. ⏎ goes to the hits, j k through them, a hit opens on the right at its place.'))];
    const f = shownFound();
    const tk = taskHits();
    const show = (k) => S.src === 'all' || S.src === k;
    const head = (k, n) => el('div', { class: 'px-day px-sect' }, k === 'tasks' ? 'Tasks' : SOURCES[k], el('span', { class: 'n' }, ` ${n}`));
    // the tasks first, at once (the plan is here): by id, title, description, criteria, people
    const tasksOf = () => {
      if (!show('tasks') || !tk.length) return [];
      const ts = terms(S.q2);
      const ON = { title: '', description: 'in its description', criteria: 'in its criteria', steps: 'in its steps', people: 'by who works on it', outcome: 'in what it came to' };
      return [head('tasks', tk.length), ...tk.map(({ id, on }) => {
        const t = p.tasks[id];
        const shown = t.children.length && t.rollup && !['done', 'failed', 'cancelled', 'review'].includes(t.status) ? t.rollup : t.status;
        return el('div', { class: `px-task d0 ${shown}${t.children.length ? ' parent' : ''}`, 'data-key': `ft-${id}`, 'data-pick': id, onclick: () => pickRow(`ft-${id}`) },
          el('div', { class: 'th' },
            el('span', { class: 'tw' }, ''),
            el('span', { class: 'mono id' }, marked(id, ts)),
            el('span', { class: 'tt' }, marked(t.title, ts)),
            ON[on] ? el('span', { class: 'dim', style: { fontSize: '11.5px' } }, ` · ${ON[on]}`) : '',
            el('span', { class: 'grow' }),
            t.assignee ? el('span', { class: 'who' }, marked(who(t.assignee, t.owner_person), ts)) : '',
            el('span', { class: `chip ${shown}` }, STATE[shown] ?? shown)));
      })];
    };
    if (!f) return [...tasksOf(), el('div', { class: 'px-meta px-hint' }, 'searching…')];
    if (f.error) return [...tasksOf(), el('div', { class: 'px-meta px-hint c-red' }, f.error), S.finding ? el('div', { class: 'px-meta px-hint' }, 'searching…') : ''];
    const ts = terms(f.q);
    const all = Object.values(f.counts).reduce((a, b) => a + b, 0) + tk.length;
    const mine = S.src === 'all' ? all : S.src === 'tasks' ? tk.length : (f.counts[S.src] ?? 0);
    const out = [findHead(f)];
    if (!S.finding && all && !mine) out.push(el('div', { class: 'px-meta px-hint' }, `Nothing in ${S.src === 'tasks' ? 'Tasks' : SOURCES[S.src]}, ${all} elsewhere: `, el('a', { onclick: () => ((S.src = 'all'), drawBody(), drawChips()) }, 'show all')));
    out.push(...tasksOf());
    if (show('log') && f.log.total) {
      out.push(head('log', f.log.total));
      let day = null;
      for (const e of f.log.events) {
        const d = e.ts ? dayOf(e.ts) : 'Undated';
        if (d !== day) out.push(el('div', { class: 'px-day px-sub', 'data-key': `d-${d}` }, (day = d)));
        const t = e.task ? p.tasks[e.task] : null;
        out.push(el('div', { class: 'px-ev', 'data-key': `e-${e.seq ?? e.line}`, 'data-pick': e.task ?? '', onclick: () => pickRow(`e-${e.seq ?? e.line}`) },
          el('span', { class: 'tm', title: when(e.ts) }, e.ts ? new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''),
          el('span', { class: 'kd' }, TYPE(e.type)),
          el('div', { class: 'what' },
            el('div', { class: 'on' }, e.task ? [el('span', { class: 'mono id' }, marked(e.task, ts)), ' ', el('span', { class: 'tt' }, t?.title ?? '')] : el('span', { class: 'dim' }, 'the plan'), e.actor ? el('span', { class: 'by' }, ` · ${who(e.actor, e.person)}`) : ''),
            e.text ? el('div', { class: 'tx' }, marked(e.text, ts)) : '')));
      }
      if (f.log.total > f.log.events.length) out.push(el('div', { class: 'px-meta px-hint' }, `${f.log.total - f.log.events.length} older events not shown: more words narrow it`));
    }
    let src = null;
    for (const x of f.files) {
      if (!show(x.src)) continue;
      if (x.src !== src) out.push(head((src = x.src), f.counts[src] ?? 0));
      const dir = x.label.split('/').slice(0, -1).join('/');
      const fk = `f-${x.path}`;
      out.push(el('div', { class: 'px-doc', 'data-key': fk, 'data-pick': '', 'data-file': x.path, onclick: () => pickRow(fk), title: `${x.path}\n${when(x.ts ?? x.mtime)}` },
        el('span', { class: 'nm' }, marked(x.name, ts)), dir ? el('span', { class: 'dir dim' }, marked(dir, ts)) : '',
        x.task ? el('span', { class: 'mono id' }, x.task) : '', el('span', { class: 'grow' }),
        el('span', { class: 'cnt dim' }, x.total ? `${x.total} line${x.total > 1 ? 's' : ''}` : 'by its name'), el('span', { class: 'ago dim' }, ago(x.ts ?? x.mtime))));
      for (const l of x.lines)
        out.push(el('div', { class: 'px-hit', 'data-key': `${fk}:${l.line}`, 'data-pick': '', 'data-file': x.path, 'data-line': l.line, onclick: () => pickRow(`${fk}:${l.line}`) },
          el('span', { class: 'tm mono' }, String(l.line)), el('div', { class: 'tx' }, marked(l.text, ts))));
      if (x.total > x.lines.length) out.push(el('div', { class: 'px-hit more dim' }, el('span'), el('span', {}, `${x.total - x.lines.length} more lines in it`)));
    }
    return out;
  }

  // ---- the cursor (j k), the inspector following it
  /** Task `id` in the inspector (`replace`: in place of what it shows: stepping with j k). */
  function inspect(id, { replace = false } = {}) {
    if (!id) return;
    S.shownTask = id;
    markShown();
    atf.openTask(S.sel, id, { replace });
  }
  function markShown() {
    for (const x of body.querySelectorAll('.sel')) x.classList.remove('sel');
    if (!S.shownTask) return;
    // One row marked: the one picked if it is the task shown, else the task's first (a search or the timeline lists a task many times)
    const mine = S.curKey && body.querySelector(`[data-key="${CSS.escape(S.curKey)}"]`);
    (mine?.dataset.pick === S.shownTask ? mine : body.querySelector(`[data-pick="${CSS.escape(S.shownTask)}"]`))?.classList.add('sel');
  }
  function pickRow(key, { replace = false } = {}) {
    S.curKey = key;
    for (const x of body.querySelectorAll('.cur')) x.classList.remove('cur');
    const row = body.querySelector(`[data-key="${CSS.escape(key)}"]`);
    row?.classList.add('cur');
    const id = row?.dataset.pick;
    if (row?.dataset.need) {
      // a team item: as Needs you opens it; one no longer open (or a closed plan's): what it is about
      const k = row.dataset.need;
      const shown = atf.openNeed?.(S.sel, { [k === 'question' ? 'question' : k === 'conflict' ? 'conflict' : 'taken']: row.dataset.id });
      const t = k === 'taken' ? row.dataset.id : null;
      if (!shown) t ? inspect(t, { replace }) : atf.openPlan(S.sel, { replace: true });
    } else if (row?.dataset.file != null) {
      // a file: at the hit's line, its words marked (the file itself: at its first)
      const line = Number(row.dataset.line) || 0;
      const text = row.querySelector('.tx')?.textContent ?? '';
      atf.openFile(S.sel, row.dataset.file, { replace, find: S.mode === 'find' ? { terms: terms(S.q2), line, text: line ? text : '' } : null });
    } else if (id && S.mode === 'lanes' && atf.openPage) showLane(id, { replace });
    else if (id) inspect(id, { replace });
    else if (S.sel) atf.openPlan(S.sel, { replace: true });
  }
  /** The cursor `d` rows down (up: negative); `first`: to the first row. */
  function cursor(d, first = false) {
    const rows = [...body.querySelectorAll('[data-pick]')];
    if (!rows.length) return;
    const i = first ? -1 : rows.findIndex((x) => x.dataset.key === S.curKey);
    const n = i < 0 ? (d < 0 ? rows.length - 1 : 0) : Math.max(0, Math.min(rows.length - 1, i + d));
    const row = rows[n];
    if (row.dataset.key === S.curKey && i >= 0) return;
    pickRow(row.dataset.key, { replace: !!atf.details() });
    row.scrollIntoView({ block: 'nearest' });
  }
  function foldAtCursor(open) {
    const id = S.curKey?.startsWith('t-') ? S.curKey.slice(2) : null;
    const t = id && S.doc?.plan.tasks[id];
    if (!t) return;
    if (S.mode === 'usage') {
      // a part: its tasks; a task: its steps, again: each step's models and agents (h: back)
      if (t.children.length) return void (open === S.ufold.has(id) && toggleUPart(id));
      // again: each model's cost worked out
      const T = S.usage?.data?.tasks?.[id];
      // the coordination about it opens with the steps, its models' costs with theirs
      const C = S.usage?.data?.coordination?.[id];
      const steps = [...Object.keys(T?.steps ?? {}).map((n) => `${id}#${n}`), ...(C?.models ? [`${id}~c`] : [])];
      const models = [...Object.keys(T?.models ?? {}).map((m) => `${id}@${m}`), ...Object.entries(T?.steps ?? {}).flatMap(([n, x]) => Object.keys(x.models ?? {}).map((m) => `${id}#${n}@${m}`)), ...Object.keys(C?.models ?? {}).map((m) => `${id}~c@${m}`)];
      const any = (ks) => ks.some((k) => S.uopen.has(k));
      const shut = (ks) => ks.forEach((k) => S.uopen.delete(k));
      if (open) !S.uopen.has(id) ? S.uopen.add(id) : !any(steps) ? steps.forEach((k) => S.uopen.add(k)) : models.forEach((k) => S.uopen.add(k));
      else any(models) ? shut(models) : any(steps) ? shut(steps) : S.uopen.delete(id);
      return redrawDoc();
    }
    if (t.children.length && open !== S.unfold.has(id)) return toggleFold(id, open);
    if (!open && t.parent) {
      S.unfold.delete(t.parent);
      redrawDoc();
      pickRow(`t-${t.parent}`, { replace: true }); // the inspector follows the cursor up
      body.querySelector(`[data-key="${CSS.escape(S.curKey)}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }

  // ---------------------------------------------------------------- loading and changes
  async function loadIndex() {
    try {
      const { rows } = await atf.fetch('index');
      // muted in the cockpit (yours, this browser): counted as there, only what is addressed to you by name
      for (const r of rows) if ((r.muted = !!atf.muted?.(r.key))) r.forYou = r.forYouNamed;
      S.rows = rows;
      S.error = null;
    } catch (e) {
      S.error = e.message;
    }
    S.order = S.order.length ? keepOrder(S.order, S.rows, S.sort, S.desc) : sortRows(S.rows, S.sort, S.desc).map((r) => r.key);
    if (!S.sel || !S.rows.some((r) => r.key === S.sel)) S.sel = visible()[0]?.key ?? null;
    drawIndex();
    const r = S.rows.find((x) => x.key === S.sel);
    if (r && (!S.doc || S.doc.plan.seq !== r.seq || S.doc.plan.id !== r.id)) {
      if (!S.doc) pick(r.key);
      else loadDoc();
    } else if (!r) drawDoc();
  }
  let timer = null;
  atf.on('change', () => (clearTimeout(timer), (timer = setTimeout(loadIndex, 400))));
  atf.on('shown', loadIndex);
  addEventListener('pagehide', leave);
  const hidden = new MutationObserver(() => host.offsetParent === null && leave());
  hidden.observe(host.parentElement ?? host, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });

  // ---------------------------------------------------------------- the frame
  atf.context(() => (S.sel && S.rows.find((r) => r.key === S.sel)?.open ? { plan: S.sel } : {}));
  atf.key('j', 'Plans: down the plan (the inspector follows)', () => cursor(1));
  atf.key('k', 'Plans: up the plan (the inspector follows)', () => cursor(-1));
  atf.key('l', 'Plans: unfold the part at the cursor', () => foldAtCursor(true));
  atf.key('h', 'Plans: fold the part at the cursor (or the one it is in)', () => foldAtCursor(false));
  atf.key('e', 'Plans: unfold or fold every part', () => S.doc && foldAll(S.unfold.size === 0));
  atf.key('t', 'Plans: Overview or Timeline', () => setMode(S.mode === 'tree' ? 'time' : 'tree'));
  atf.key('w', 'Plans: Lanes, where the time went', () => setMode(S.mode === 'lanes' ? 'tree' : 'lanes'));
  atf.key('D', 'Plans: the plan’s documents', () => setMode(S.mode === 'docs' ? 'tree' : 'docs'));
  atf.key('$', 'Plans: Usage, what its model calls cost', () => setMode(S.mode === 'usage' ? 'tree' : 'usage'));
  atf.key('u', 'Plans › Usage: sort by the plan’s order, cost, tokens, model time (high→low, low→high)', () => S.mode === 'usage' && cycleUSort());
  atf.key('/', 'Plans: search everything in this plan', () => (setMode('find'), q2.focus(), q2.select()));
  atf.key('i', 'Plans: filter the list of plans', () => (S.side || toggleSide(), filter.focus(), filter.select()));
  atf.key('J', 'Plans: the next plan', () => move(1));
  atf.key('K', 'Plans: the previous plan', () => move(-1));
  atf.key('p', 'Plans: open, closed or all plans', () => setShow({ open: 'closed', closed: 'all', all: 'open' }[S.show]));
  // what the details show: its task marked in the document (a task opened from elsewhere too)
  atf.on('details', (d) => {
    S.shownTask = d && d.plan === S.sel && d.task ? d.task : null;
    markShown();
  });
  function toggleSide() {
    S.side = !S.side;
    localStorage.setItem(LAYOUT('side'), S.side ? 'shown' : 'hidden');
    applySide();
  }
  atf.panel({ id: 'index', label: 'the plans', svg: '<rect x="3" y="4" width="14" height="12" rx="1.5"/><path d="M8 4v12M4.5 7.5h2M4.5 10h2M4.5 12.5h2"/>', shown: () => S.side, toggle: toggleSide });
  atf.command({ label: 'Plans: show closed plans too', run: () => setShow('all'), words: 'completed cancelled finished archive' });
  drawIndex();
  drawDoc();
  loadIndex();
  return { unmount: () => (leave(), hidden.disconnect(), atf.inspector(null), (PICK = null), (OPEN = null)) };
}
