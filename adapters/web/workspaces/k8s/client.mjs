// Kubernetes (docs/k8s-design.md): a workspace for clusters, as k9s. Live tables of a
// context's resources (`:pods`, `/filter`), drilling down (deployment › pods › containers ›
// logs), describe, YAML, logs and shells (terminals of atf-web's session daemon, shown here
// and movable to Shells or the panel), what changes the cluster asked first; asking a plan's
// coordinator about a resource, a resource's excerpt as a note on a task.

import { createTable } from './table.mjs';
import { resolveKind, kindWords, resKey, matchGlobs } from './kinds.mjs';

const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat().filter((x) => x != null && x !== false && x !== ''));
  return e;
};
const qs = (o) =>
  Object.entries(o)
    .filter(([, v]) => v !== '' && v != null && v !== false)
    .map(([k, v]) => `${k}=${encodeURIComponent(v === true ? '1' : v)}`)
    .join('&');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pid = () => Math.random().toString(36).slice(2, 10);

// what the search (⌘K) asked to open before the workspace was mounted
let opener = null;
let pending = null;
const shared = { contexts: null, ctx: null, resources: null };

/** The search: contexts, kinds of the current context, resources in the tables being watched. */
export async function search(atf, q) {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  const out = [];
  if (!shared.contexts) shared.contexts = (await atf.fetch('contexts').catch(() => ({ contexts: [] }))).contexts;
  const go = (what) => async () => {
    await atf.switchTo('k8s');
    if (opener) opener(what);
    else pending = what;
  };
  for (const c of shared.contexts || []) if (c.name.toLowerCase().includes(s)) out.push({ label: c.name, detail: 'Kubernetes context', icon: '☸', run: go({ ctx: c.name }) });
  if (shared.resources) {
    const seen = new Set();
    for (const [w, r] of kindWords(shared.resources)) {
      if (!w.startsWith(s) || seen.has(resKey(r))) continue;
      seen.add(resKey(r));
      out.push({ label: r.name, detail: `Kubernetes kind · ${r.kind}${r.group ? ` · ${r.group}` : ''}`, icon: '☸', run: go({ kind: resKey(r) }) });
      if (seen.size >= 8) break;
    }
  }
  const found = await atf.fetch(`search?${qs({ q: s })}`).catch(() => ({ items: [] }));
  for (const x of found.items || []) out.push({ label: x.name, detail: `${x.kind}${x.ns ? ` · ${x.ns}` : ''} · ${x.ctx}`, icon: '☸', run: go({ ctx: x.ctx, kind: x.res, ns: x.ns, name: x.name }) });
  return out.slice(0, 40);
}

export default function mount(host, atf) {
  if (!document.getElementById('ws-k8s-css')) document.head.append(el('link', { id: 'ws-k8s-css', rel: 'stylesheet', href: '/ws/k8s/k8s.css' }));
  host.classList.add('k8-host');

  const S = {
    contexts: [],
    ctxError: null,
    ctx: null,
    info: null, // the context's {readOnly, confirmName, warn, exec}
    status: null, // {status, signin, error, kind, warn}
    resources: null,
    words: new Map(),
    stack: [], // views: table, text, term
    kept: {}, // per user, on the server: {ctx, ns: {ctx: ns}, recent: {ctx: [ns]}, kind: {ctx: key}}
    settings: {},
    can: {}, // what the user may do on the shown table's kind
    gen: 0, // the table poller's generation
    hist: { list: [], i: -1 }, // the views shown ([ back, ] forward, as k9s): per tab
    restoring: false,
    tabs: [], // contexts open at once: {ctx, status, resources, words, stack, can, badge}; the shown one's fields are S's own
    ti: 0,
  };
  // a window of its own on one context (?ctx=<name>): its tabs are neither restored nor kept
  const solo = new URLSearchParams(location.search).get('ctx') || null;

  // ---------------------------------------------------------------- the layout
  const tabsRow = el('div', { class: 'k8-tabs', hidden: true });
  const trail = el('div', { class: 'k8-trail' });
  const live = el('span', { class: 'k8-live' });
  const top = el('div', { class: 'k8-top' }, trail, live);
  const cmdIn = el('input', { class: 'k8-cmd-in', spellcheck: 'false', autocomplete: 'off', 'data-vi': 'off' });
  const cmdHint = el('span', { class: 'k8-cmd-hint' });
  const cmdList = el('div', { class: 'k8-cmd-list', hidden: true });
  const cmd = el('div', { class: 'k8-cmd' }, el('span', { class: 'k8-cmd-p' }), cmdIn, cmdHint, cmdList);
  const bar = el('div', { class: 'k8-bar', hidden: true }); // signing in, an error of the context
  const main = el('div', { class: 'k8-main' });
  const ask = el('div', { class: 'k8-ask', hidden: true });
  const hints = el('div', { class: 'k8-hints' });
  const root = el('div', { class: 'k8-root' }, tabsRow, top, cmd, bar, main, ask, hints);
  host.append(root);

  const view = () => S.stack.at(-1) || null;
  const tableView = () => [...S.stack].reverse().find((v) => v.type === 'table') || null;
  const ctxInfo = () => S.contexts.find((c) => c.name === S.ctx) || null;
  const nsFor = (ctx) => (ctx ? (S.kept.ns?.[ctx] ?? S.contexts.find((c) => c.name === ctx)?.namespace ?? 'default') : 'default');
  const nsOf = () => nsFor(S.ctx);

  // ---------------------------------------------------------------- what is kept (per user, on the server)
  let saveT = null;
  const save = () => {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      const { tabs, tab, ctx, ...rest } = S.kept;
      // a window of its own sends neither tabs nor the last context: the server keeps the main window's
      atf.fetch('state', { state: solo ? rest : S.kept }).catch(() => {});
    }, 800);
  };

  /** A table's column widths, as dragged: kept per kind (and view), for every context and tab
   * (a table of that kind shown again takes them, see show()). */
  const widthsOf = (key) => ({
    widths: S.kept.widths?.[key],
    onWidths: (w) => {
      const all = { ...(S.kept.widths || {}) };
      delete all[key]; // the most recently sized last: 60 kinds at most
      S.kept.widths = Object.fromEntries(Object.entries(all).concat(Object.keys(w).length ? [[key, w]] : []).slice(-60));
      save();
    },
  });

  // ---------------------------------------------------------------- tabs: contexts open at once
  const TAB = ['ctx', 'status', 'resources', 'words', 'stack', 'can', 'hist'];
  const newTabOf = (ctx) => ({ ctx, status: null, resources: null, words: new Map(), stack: [], can: {}, hist: { list: [], i: -1 }, badge: { gen: 0, n: 0 } });
  const tabOf = (ctx) => S.tabs.findIndex((t) => t.ctx === ctx);
  /** The shown tab's fields back into it (its views stay, their pollers stop). */
  function park() {
    const t = S.tabs[S.ti];
    if (!t) return;
    for (const x of S.stack) if (x.type === 'table' && x.table.el.isConnected) x.scroll = x.table.el.scrollTop;
    const v = view();
    if (v?.type === 'term') atf.terminal(null, v.box);
    S.gen++;
    closeAsk();
    closeMenu();
    for (const f of TAB) t[f] = S[f];
  }
  function load(i) {
    S.ti = i;
    const t = S.tabs[i];
    for (const f of TAB) S[f] = t[f];
    shared.ctx = S.ctx;
    shared.resources = S.resources;
  }
  function keepTabs() {
    if (solo) return;
    S.kept.tabs = S.tabs.map((t) => t.ctx);
    S.kept.tab = S.ctx;
    save();
  }
  /** Show another tab, as it was left: its views, its cursor, its terminals. */
  function activate(i, opts = {}) {
    if (i < 0 || i >= S.tabs.length) return;
    if (i !== S.ti) {
      park();
      load(i);
      S.kept.ctx = S.ctx;
      keepTabs();
    }
    drawTabs();
    drawBar();
    if (!S.stack.length || !S.resources) return useContext(S.ctx, opts);
    const t = tableView();
    if (t) pollTable(t);
    show();
    if (opts.kind) openNamed({ kind: opts.kind, ns: opts.ns, name: opts.open?.name });
  }
  /** A context: its tab when it has one, else in this tab (as k9s switches). */
  function goContext(name, opts = {}) {
    const i = tabOf(name);
    if (i >= 0 && i !== S.ti) return activate(i, opts);
    return useContext(name, opts);
  }
  /** A context in a tab of its own (its tab when it has one). */
  function newTab(name, opts = {}) {
    if (!S.contexts.some((c) => c.name === name)) return atf.toast(`no context ${name}`, true);
    const i = tabOf(name);
    if (i >= 0) return activate(i, opts);
    park();
    S.tabs.push(newTabOf(name));
    load(S.tabs.length - 1);
    keepTabs();
    drawTabs();
    useContext(name, opts);
  }
  function closeTab(i = S.ti) {
    if (S.tabs.length < 2) return atf.toast('the last tab stays: switch its context instead', true);
    const t = S.tabs[i];
    t.badge.gen++;
    if (i === S.ti) {
      leaveAll();
      S.tabs.splice(i, 1);
      load(Math.min(i, S.tabs.length - 1));
      S.kept.ctx = S.ctx;
      keepTabs();
      drawTabs();
      drawBar();
      if (!S.stack.length || !S.resources) return useContext(S.ctx);
      const tv = tableView();
      if (tv) pollTable(tv);
      return show();
    }
    while (t.stack.length) leave(t.stack.pop());
    S.tabs.splice(i, 1);
    if (i < S.ti) S.ti--;
    keepTabs();
    drawTabs();
    sumBadge();
  }
  function drawTabs() {
    tabsRow.hidden = S.tabs.length < 2;
    if (tabsRow.hidden) return tabsRow.replaceChildren();
    tabsRow.replaceChildren(
      ...S.tabs.map((t, i) => {
        const info = S.contexts.find((c) => c.name === t.ctx);
        const b = el(
          'button',
          { class: `k8-tab${i === S.ti ? ' cur' : ''}${info?.readOnly ? ' ro' : ''}`, title: `${t.ctx}${info?.readOnly ? ' (read-only)' : ''}${i < 9 ? ` · { } previous / next` : ''}`, onclick: () => activate(i), onauxclick: (e) => e.button === 1 && closeTab(i) },
          t.ctx,
          t.badge.n ? el('span', { class: 'k8-tab-n', title: 'failing pods' }, String(t.badge.n)) : null,
          el('span', { class: 'k8-tab-x', title: 'close the tab (:close)', onclick: (e) => (e.stopPropagation(), closeTab(i)) }, '×'),
        );
        return b;
      }),
      el('button', { class: 'k8-tab add', title: 'a context in a new tab (:tab <context>)', onclick: (e) => ctxMenu(e.currentTarget, 'tab') }, '+'),
    );
  }
  function setNs(ns) {
    S.kept.ns = { ...(S.kept.ns || {}), [S.ctx]: ns };
    if (ns) {
      const r = (S.kept.recent?.[S.ctx] || []).filter((x) => x !== ns);
      S.kept.recent = { ...(S.kept.recent || {}), [S.ctx]: [ns, ...r].slice(0, 9) };
    }
    save();
  }

  // ---------------------------------------------------------------- contexts, signing in
  async function loadContexts(fresh = false) {
    const r = await atf.fetch(`contexts${fresh ? '?fresh=1' : ''}`).catch((e) => ({ contexts: [], error: e.message }));
    S.contexts = r.contexts || [];
    S.current = r.current || null;
    shared.contexts = S.contexts;
    S.ctxError = r.error || (S.contexts.length ? null : 'No contexts: kubectl lists none in the kubeconfig (or Settings › Kubernetes › Contexts shown leaves none).');
    return r;
  }
  /** Open a context: sign in if it must (the bar shows the code), then its kinds, then a table. */
  async function useContext(name, { kind = null, ns = undefined, open = null } = {}) {
    if (!S.contexts.some((c) => c.name === name)) return atf.toast(`no context ${name}`, true);
    const other = tabOf(name);
    if (other >= 0 && other !== S.ti) return activate(other, { kind, ns, open });
    if (name !== S.ctx) S.hist = { list: [], i: -1 };
    leaveAll();
    S.ctx = name;
    shared.ctx = name;
    S.kept.ctx = name;
    if (!S.tabs.length) S.tabs.push(newTabOf(name));
    S.tabs[S.ti].ctx = name;
    keepTabs();
    drawTabs();
    if (ns !== undefined) setNs(ns);
    save();
    S.resources = null;
    S.can = {};
    drawTrail();
    main.replaceChildren(el('div', { class: 'k8-empty' }, `Opening ${name}…`));
    drawLive();
    drawHints();
    const my = ++S.gen;
    for (let first = true; ; first = false) {
      const st = await atf.fetch(`status?${qs({ ctx: name, wait: first ? 300 : 2000 })}`).catch((e) => ({ status: 'error', error: e.message }));
      if (S.ctx !== name || my !== S.gen) return;
      S.status = st;
      drawBar();
      if (st.status === 'ready') break;
      if (st.status === 'error') {
        main.replaceChildren(el('div', { class: 'k8-empty' }, `${name}: ${st.error || 'cannot be opened'}`));
        return;
      }
    }
    const r = await atf.fetch(`resources?${qs({ ctx: name })}`).catch((e) => ({ error: e.message }));
    if (S.ctx !== name || my !== S.gen) return;
    if (!r.resources) return main.replaceChildren(el('div', { class: 'k8-empty' }, `${name}: ${r.error || 'its kinds could not be read'}`));
    S.resources = r.resources;
    shared.resources = r.resources;
    S.words = kindWords(r.resources);
    S.status = { status: 'ready' };
    drawBar();
    S.tabs[S.ti].resources = r.resources;
    startBadge();
    const k = resolveKind(S.resources, kind || S.kept.kind?.[name] || 'pods') || resolveKind(S.resources, 'pods');
    openTable(k, { ns: nsOf(), root: true });
    if (open) openNamed(open);
  }
  function drawBar() {
    const st = S.status || {};
    const info = ctxInfo();
    bar.replaceChildren();
    if (st.signin) {
      bar.append(
        el('span', { class: 'k8-bar-t' }, `Sign in to ${S.ctx}: open `),
        el('a', { href: st.signin.url, target: '_blank', rel: 'noopener' }, st.signin.url.replace(/^https?:\/\//, '')),
        el('span', {}, ', enter the code '),
        el('button', { class: 'k8-code', title: 'copy the code', onclick: () => (navigator.clipboard?.writeText(st.signin.code), atf.toast('code copied')) }, st.signin.code),
        el('span', { class: 'meta' }, ' · waiting for you to sign in…'),
      );
    } else if (st.status === 'error') {
      bar.append(el('span', { class: 'k8-bar-t err' }, `${S.ctx}: ${st.error || 'cannot be opened'}`));
      if (['unauthorized', 'az', 'error', 'unreachable'].includes(st.kind)) bar.append(el('button', { class: 'btn', onclick: signIn }, 'Sign in in a terminal'));
      bar.append(el('button', { class: 'btn', onclick: () => (atf.fetch(`status?${qs({ ctx: S.ctx, retry: 1 })}`).catch(() => {}), useContext(S.ctx)) }, 'Try again'));
    } else if (st.status === 'pending') bar.append(el('span', { class: 'meta' }, `Opening ${S.ctx}…`));
    if (info?.warn) bar.append(el('div', { class: 'k8-bar-w' }, info.warn));
    bar.hidden = !bar.childNodes.length;
  }
  async function signIn() {
    const r = await atf.fetch('signin', { ctx: S.ctx }).catch((e) => (atf.toast(e.message, true), null));
    if (!r) return;
    pushTerm({ what: 'signin', sid: r.id, title: `sign in to ${S.ctx}`, onEnd: () => useContext(S.ctx) });
  }

  // ---------------------------------------------------------------- tables
  /**
   * A table of a kind: `ns` ('' all namespaces), a selector (`sel`, `fsel`), an owner, the
   * containers of a pod (`view`); `root`: replaces what is shown (`:pods`), else pushed (⏎).
   */
  function openTable(res, { ns = nsOf(), sel = '', fsel = '', owner = '', view: vw = '', title = '', root = false, filter = '' } = {}) {
    if (!res) return atf.toast('no such kind here', true);
    if (!S.restoring) noteHere(); // the view left: its filter, its cursor, as they are now
    if (root) leaveAll();
    const V = { type: 'table', res, key: resKey(res), ns: res.namespaced ? ns : '', sel, fsel, owner, view: vw, title, filter: '', rev: 0, state: 'starting', error: null, since: Date.now(), scroll: 0, poller: tablePoller };
    if (root && !vw) {
      S.kept.kind = { ...(S.kept.kind || {}), [S.ctx]: V.key };
      save();
    }
    V.table = createTable({
      onOpen: (uid) => (V.table.setCursor(uid), enter()),
      onMenu: (uid, x, y) => rowMenu(V, x, y),
      onSort: (col) => V.table.sortBy(col),
      onCursor: () => (view() === V ? drawHints() : null),
      ...widthsOf((V.wkey = V.key + (vw ? `:${vw}` : ''))),
    });
    V.empty = `No ${res.name}${V.ns ? ` in ${V.ns}` : ''}${sel ? ` matching ${sel}` : ''}${fsel ? ` (${fsel})` : ''}.`;
    V.table.setEmpty('Loading…');
    V.table.el.addEventListener('keydown', (e) => tableKey(e, V));
    S.stack.push(V);
    if (filter) setFilter(V, filter);
    if (!S.restoring) remember();
    show();
    pollTable(V);
    loadCan(V);
  }

  // One table is shown at a time: one poller id for this page, so a new table's poll answers
  // the one of the table left at once (a browser has 6 connections to a server: polls left
  // waiting, of tables left quickly, would take them all)
  const tablePoller = `t-${pid()}`;

  // ---------------------------------------------------------------- history: [ back, ] forward
  // An entry: the tables of the trail (the kind opened, then what was drilled into), each
  // with its filter and cursor. esc goes up the trail; [ ] go through what was shown.
  const specOf = (V) => ({ key: V.key, ns: V.ns, sel: V.sel, fsel: V.fsel, owner: V.owner, view: V.view, title: V.title, filter: V.filter, cursor: V.table.cursor() });
  const here = () => S.stack.filter((v) => v.type === 'table' && !v.res.local).map(specOf);
  function noteHere() {
    const h = S.hist;
    const now = here();
    if (h.i >= 0 && now.length) h.list[h.i] = now;
  }
  function remember() {
    const h = S.hist;
    const now = here();
    if (!now.length) return;
    h.list = [...h.list.slice(0, h.i + 1), now].slice(-50);
    h.i = h.list.length - 1;
  }
  function travel(d) {
    const h = S.hist;
    noteHere();
    const j = h.i + d;
    if (j < 0 || j >= h.list.length) return atf.toast(d < 0 ? 'nothing before this ([)' : 'nothing after this (])', true);
    if (!S.resources) return;
    h.i = j;
    S.restoring = true;
    try {
      h.list[j].forEach((sp, n) => {
        const res = S.resources.find((x) => resKey(x) === sp.key);
        if (!res) return;
        openTable(res, { ns: sp.ns, sel: sp.sel, fsel: sp.fsel, owner: sp.owner, view: sp.view, title: sp.title, filter: sp.filter, root: n === 0 });
        const V = S.stack.at(-1);
        V.wantCursor = sp.cursor;
      });
    } finally {
      S.restoring = false;
    }
    drawTrail();
  }
  /** The shown table's rows, live: a long poll (one at a time per table). */
  async function pollTable(V) {
    const my = ++S.gen;
    let errors = 0;
    while (my === S.gen && S.stack.includes(V)) {
      let r;
      try {
        r = await atf.fetch(`rows?${qs({ ctx: S.ctx, res: V.key, ns: V.ns, sel: V.sel, fsel: V.fsel, owner: V.owner, view: V.view, since: V.rev, poller: V.poller })}`);
        errors = 0;
      } catch (e) {
        if (my !== S.gen) return;
        V.state = 'error';
        V.error = e.message;
        drawLive();
        await sleep(Math.min(30_000, 1000 * 2 ** errors++));
        continue;
      }
      if (my !== S.gen || !S.stack.includes(V)) return;
      if (r.rev < V.rev) V.rev = 0; // the server started again
      if (!V.cols && r.cols) {
        V.cols = r.cols;
        V.table.setColumns(r.cols, V.sort || defaultSortOf(V));
      }
      const wait = () => atf.pressing() || document.querySelector('.k8-menu, .k8-modal');
      while (wait() && my === S.gen) await new Promise((res) => (atf.pressing() ? atf.afterPress(res) : setTimeout(res, 300)));
      if (!V.rev) V.table.setEmpty(r.state === 'live' ? V.empty : r.error || 'Loading…');
      V.table.apply(r);
      if (V.wantCursor && V.table.row(V.wantCursor)) (V.table.setCursor(V.wantCursor), (V.wantCursor = null));
      V.rev = r.rev;
      if (r.state !== V.state) V.since = Date.now();
      V.state = r.state;
      V.error = r.error;
      // a text view of one of these rows: shown again when the row changed
      const t = view();
      const nr = t?.type === 'text' && t.uid ? r.upsert.find((x) => x.uid === t.uid) : null;
      if (nr) (nr.rev && (t.rev = nr.rev), refreshText(t)); // a release's row: its newest revision
      if (view() === V || t?.type === 'text') drawLive();
      if (view() === V) drawTrail();
    }
  }
  const defaultSortOf = (V) => (V.res.kind === 'Event' && !V.view ? { col: 'last', desc: false } : V.view === 'history' ? { col: 'rev', desc: true } : { col: 'name', desc: false });
  async function loadCan(V) {
    const r = await atf.fetch(`can?${qs({ ctx: S.ctx, res: V.key, ns: V.ns })}`).catch(() => null);
    if (r) V.can = r;
    if (view() === V) drawHints();
  }
  const allowed = (V, what) => {
    const info = ctxInfo();
    if (['delete', 'patch', 'exec', 'edit'].includes(what) && info?.readOnly) return false;
    const c = V?.can || {};
    if (what === 'edit') return c.patch !== false;
    return c[what] !== false;
  };
  function setFilter(V, f) {
    V.filter = f;
    let fn = null;
    const s = f.trim();
    if (s === 'failing') fn = (r) => !!r.failing;
    else if (s.startsWith('!')) {
      const t = s.slice(1).toLowerCase();
      fn = t ? (r) => !r.cells.join(' ').toLowerCase().includes(t) : null;
    } else if (s) {
      const t = s.toLowerCase();
      fn = (r) => r.cells.join(' ').toLowerCase().includes(t) || (r.labels && Object.entries(r.labels).some(([k, v]) => `${k}=${v}`.includes(t)));
    }
    V.table.setFilter(fn);
    drawTrail();
  }

  // ---------------------------------------------------------------- the stack of views
  function show() {
    const v = view();
    for (const x of S.stack) if (x.type === 'table' && x !== v && x.table.el.isConnected) x.scroll = x.table.el.scrollTop;
    main.replaceChildren();
    closeAsk();
    if (!v) return drawTrail(), drawHints();
    if (v.type === 'table') {
      if (v.wkey) v.table.setWidths(S.kept.widths?.[v.wkey]);
      main.append(v.table.el);
      v.table.el.scrollTop = v.scroll || 0;
      if (!root.querySelector('.k8-modal') && document.activeElement !== cmdIn) v.table.el.focus({ preventScroll: true }); // at once: a quick second key (esc esc) lands here
    } else if (v.type === 'text') {
      main.append(v.el);
      v.body.focus({ preventScroll: true });
    } else if (v.type === 'term') {
      main.append(v.el);
      requestAnimationFrame(() => atf.terminal(v.sid, v.box, { focus: v.what !== 'logs' }));
    }
    drawTrail();
    drawLive();
    drawHints();
  }
  /** Back one view (esc). A logs terminal left ends, unless it was moved. */
  function back() {
    if (S.stack.length <= 1) return false;
    const v = S.stack.pop();
    leave(v);
    const t = tableView();
    if (t && v.type === 'table') pollTable(t);
    show();
    return true;
  }
  function leave(v) {
    if (v.type === 'table') v.table.destroy();
    if (v.type === 'term') {
      atf.terminal(null, v.box);
      // a logs terminal left ends (unless moved); a shell that ended goes too
      if ((v.what === 'logs' || v.exited) && !v.kept) atf.fetch('end', { id: v.sid }).catch(() => {});
      clearInterval(v.check);
    }
  }
  function leaveAll() {
    S.gen++;
    while (S.stack.length) leave(S.stack.pop());
  }
  /** Back to a step of the trail. */
  function backTo(i) {
    while (S.stack.length > i + 1) {
      const v = S.stack.pop();
      leave(v);
    }
    const t = tableView();
    if (t) pollTable(t);
    show();
  }

  // ---------------------------------------------------------------- the trail, the hints
  function drawTrail() {
    const info = ctxInfo();
    const parts = [];
    parts.push(el('button', { class: `k8-crumb ctx${info?.readOnly ? ' ro' : ''}`, title: 'the context (:ctx)', onclick: (e) => ctxMenu(e.currentTarget) }, S.ctx || 'no context', info?.readOnly ? ' · read-only' : '', ' ▾'));
    const t0 = S.stack[0];
    if (S.ctx && (!t0 || t0.res?.namespaced !== false)) parts.push(el('span', { class: 'sep' }, '›'), el('button', { class: 'k8-crumb', title: 'the namespace (:ns, 0 all, 1…9 recent)', onclick: (e) => nsMenu(e.currentTarget) }, (t0 ? t0.ns : nsOf()) || 'all namespaces', ' ▾'));
    S.stack.forEach((v, i) => {
      const last = i === S.stack.length - 1;
      let label;
      if (v.type === 'table') label = v.view === 'containers' ? 'containers' : v.view === 'history' ? 'history' : v.res.kind === 'Event' ? 'Events' : `${v.res.name[0].toUpperCase()}${v.res.name.slice(1)}`;
      else label = v.title;
      if (v.type === 'table' && v.title && i > 0) parts.push(el('span', { class: 'sep' }, '›'), el('span', { class: 'k8-crumb-t' }, v.title));
      const n = v.type === 'table' && last ? ` (${v.table.shown()}${v.filter ? ` of ${v.table.count()}` : ''})` : '';
      parts.push(el('span', { class: 'sep' }, '›'), last ? el('span', { class: 'k8-crumb cur' }, label + n) : el('button', { class: 'k8-crumb', onclick: () => backTo(i) }, label));
    });
    trail.replaceChildren(...parts);
    const v = view();
    const p = cmd.querySelector('.k8-cmd-p');
    if (document.activeElement !== cmdIn) {
      p.textContent = '';
      cmdIn.value = '';
      cmdHint.textContent = v?.type === 'table' ? [v.filter ? `/${v.filter}` : '', v.sel && v.view !== 'history' ? `-l ${v.sel}` : '', v.fsel || '', `by ${v.table.sort().col}${v.table.sort().desc ? ' ▼' : ''}`].filter(Boolean).join(' · ') : '';
      cmdIn.placeholder = ': a kind (pods, deploy, svc, ctx, ns) · / a filter';
    }
  }
  function drawLive() {
    const v = tableView();
    if (!v) return (live.textContent = ''), (live.className = 'k8-live');
    const slow = v.state !== 'live' && Date.now() - v.since > 3000;
    live.className = `k8-live ${v.state === 'live' ? 'ok' : v.state === 'error' ? 'err' : slow ? 'warn' : ''}`;
    live.textContent = v.state === 'live' ? '● live' : v.state === 'error' ? `✕ ${v.error || 'error'}` : slow ? `◌ ${v.error ? `reconnecting: ${v.error}` : 'reconnecting'}` : '◌';
    live.title = v.error || '';
    if (v.state !== 'live' && !slow) setTimeout(drawLive, 3100);
  }
  /** The keys that work here, each a button. */
  function actions(v = view()) {
    const out = [];
    if (!v) return out;
    const add = (key, label, run, ok = true, tip = '') => out.push({ key, label, run, ok, tip });
    const no = (what) => `not allowed in ${S.ctx}${ctxInfo()?.readOnly && what !== 'logs' ? ' (read-only here)' : ''}`;
    if (v.type === 'table') {
      const k = v.res.kind;
      const r = v.table.row(v.table.cursor());
      if (v.res.virtual === 'helm') {
        // Helm releases (as k9s): their history, status, values, manifest; rollback, uninstall (helm)
        const hist = v.view === 'history';
        if (!hist) add('⏎', 'history', enter);
        add('d', 'status', () => text('describe'));
        add('v', 'values', () => text('values'));
        add('m', 'manifest', () => text('manifest'));
        add('r', hist ? `roll back to ${r?.rev ?? 'it'}` : 'roll back', () => rollback(v), allowed(v, 'patch'), no('patch'));
        if (!hist) add('⌃d', 'uninstall', () => uninstall(v), allowed(v, 'delete'), no('delete'));
        if (!hist) add('␣', 'mark', () => v.table.toggleMark());
        add('a', 'ask', () => openAsk());
        add('t', 'to a task', () => toTask());
      } else if (v.view === 'containers') {
        add('⏎', 'logs', () => logs(v), allowed(v, 'logs'), no('logs'));
        add('p', 'previous logs', () => logs(v, { previous: true }), allowed(v, 'logs'), no('logs'));
        add('s', 'shell', () => shell(v), allowed(v, 'exec'), no('exec'));
      } else {
        if (r?.drill || k === 'Namespace') add('⏎', k === 'Namespace' ? 'use' : k === 'Pod' ? 'containers' : 'pods', enter);
        else if (v.res.local) add('⏎', 'use', enter);
        if (!v.res.local) {
          add('d', 'describe', () => text('describe'));
          add('y', 'yaml', () => text('yaml'));
        }
        if (k === 'Pod') {
          add('l', 'logs', () => logs(v), allowed(v, 'logs'), no('logs'));
          add('p', 'previous', () => logs(v, { previous: true }), allowed(v, 'logs'), no('logs'));
          add('s', 'shell', () => shell(v), allowed(v, 'exec'), no('exec'));
        }
        if (['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job'].includes(k)) add('l', 'logs', () => logs(v));
        if (['Deployment', 'StatefulSet', 'ReplicaSet'].includes(k)) add('s', 'scale', () => scale(v), allowed(v, 'patch'), no('patch'));
        if (['Deployment', 'StatefulSet', 'DaemonSet'].includes(k)) add('r', 'restart', () => restart(v), allowed(v, 'patch'), no('patch'));
        if (!v.res.local) {
          add('e', 'edit', () => edit(v), allowed(v, 'edit'), no('edit'));
          add('⌃d', 'delete', () => remove(v), allowed(v, 'delete'), no('delete'));
          add('␣', 'mark', () => v.table.toggleMark());
          add('a', 'ask', () => openAsk());
          add('t', 'to a task', () => toTask());
        }
      }
    } else if (v.type === 'text') {
      add('/', 'find', () => openCmd('/'));
      add('c', 'copy', () => (navigator.clipboard?.writeText(v.text || ''), atf.toast('copied')));
      if (v.mode === 'yaml') add('m', v.managed ? 'hide managedFields' : 'managedFields', () => ((v.managed = !v.managed), refreshText(v)));
      if (v.mode === 'yaml' && v.res.kind === 'Secret') add('x', v.reveal ? 'hide values' : 'decode values', () => ((v.reveal = !v.reveal), refreshText(v)));
      if (v.mode === 'values') add('x', v.reveal ? 'hide secret-like values' : 'show secret-like values', () => ((v.reveal = !v.reveal), refreshText(v)));
      add('a', 'ask', () => openAsk());
      add('t', 'to a task', () => toTask());
    } else if (v.type === 'term') {
      if (v.what === 'logs') add('esc', 'back', back);
      else add('ctrl+] esc', 'back', back);
      add('', '→ Shells', () => moveTerm(v, 'shells'));
      add('', '→ panel', () => moveTerm(v, 'panel'));
      if (v.what === 'logs') add('', 'ask', () => openAsk());
      if (v.what === 'logs') add('', 'to a task', () => toTask());
    }
    if (S.stack.length > 1 && v.type !== 'term') add('esc', 'back', back);
    add('?', 'keys', help);
    return out;
  }
  function drawHints() {
    hints.replaceChildren(
      ...actions().map((a) =>
        el(
          'button',
          { class: `k8-hint${a.ok ? '' : ' no'}`, title: a.ok ? '' : a.tip, onclick: () => (a.ok ? a.run() : atf.toast(a.tip, true)) },
          a.key ? el('kbd', {}, a.key) : null,
          ` ${a.label}`,
        ),
      ),
    );
  }

  // ---------------------------------------------------------------- menus
  let menuEl = null;
  function closeMenu() {
    menuEl?.remove();
    menuEl = null;
  }
  function menu(items, x, y) {
    closeMenu();
    menuEl = el(
      'div',
      { class: 'k8-menu', tabindex: '-1' },
      items.map((it) => (it === '-' ? el('div', { class: 'sep' }) : el('button', { class: `${it.cur ? 'cur' : ''}${it.ok === false ? ' no' : ''}`, title: it.tip || '', onclick: () => (closeMenu(), it.ok === false ? atf.toast(it.tip, true) : it.run()) }, it.label, it.key ? el('kbd', {}, it.key) : null))),
    );
    root.append(menuEl);
    const r = root.getBoundingClientRect();
    menuEl.style.left = `${Math.min(x - r.left, r.width - 260)}px`;
    menuEl.style.top = `${Math.min(y - r.top, r.height - menuEl.offsetHeight - 8)}px`;
    menuEl.addEventListener('keydown', (e) => {
      e.stopPropagation();
      const bs = [...menuEl.querySelectorAll('button')];
      const i = bs.indexOf(document.activeElement);
      if (e.key === 'Escape') closeMenu(), view()?.type === 'table' && view().table.el.focus();
      else if (e.key === 'ArrowDown' || e.key === 'j') e.preventDefault(), bs[(i + 1) % bs.length]?.focus();
      else if (e.key === 'ArrowUp' || e.key === 'k') e.preventDefault(), bs[(i - 1 + bs.length) % bs.length]?.focus();
    });
    (menuEl.querySelector('button.cur') || menuEl.querySelector('button'))?.focus();
    setTimeout(() => addEventListener('pointerdown', away, true), 0);
  }
  const away = (e) => {
    if (menuEl && !menuEl.contains(e.target)) closeMenu();
    if (!menuEl) removeEventListener('pointerdown', away, true);
  };
  const at = (b) => {
    const r = b.getBoundingClientRect();
    return [r.left, r.bottom + 2];
  };
  /** The contexts: used here (a context open in a tab: that tab), in a new tab, in a window of its own. */
  function ctxMenu(b, mode = 'here') {
    const label = (c) => `${c.name}${c.readOnly ? ' · read-only' : ''}${tabOf(c.name) >= 0 && c.name !== S.ctx ? ' · open in a tab' : ''}`;
    const run = (c) => (mode === 'tab' ? () => newTab(c.name) : mode === 'window' ? () => ownWindow(c.name) : () => goContext(c.name));
    const list = S.contexts.filter((c) => mode !== 'tab' || tabOf(c.name) < 0).map((c) => ({ label: label(c), cur: mode === 'here' && c.name === S.ctx, run: run(c) }));
    if (mode === 'tab' && !list.length) return atf.toast('every context is open in a tab', true);
    const more = mode === 'here' ? ['-', { label: 'In a new tab…', key: ':tab', run: () => ctxMenu(b, 'tab') }, { label: 'In a window of its own…', run: () => ctxMenu(b, 'window') }] : [];
    if (mode === 'here' && S.tabs.length > 1) more.push({ label: `Close this tab (${S.ctx})`, key: ':close', run: () => closeTab() });
    menu([...list, ...more], ...at(b));
  }
  /** A browser window on one context, beside this one (the same address and sign-in). */
  function ownWindow(name) {
    const u = new URL(location.pathname, location.origin);
    u.searchParams.set('ws', 'k8s');
    u.searchParams.set('ctx', name);
    window.open(u, `atf-k8s-${name}`, 'popup,width=1400,height=900');
  }
  function nsMenu(b) {
    const recent = S.kept.recent?.[S.ctx] || [];
    menu(
      [
        { label: 'all namespaces', key: '0', cur: !nsOf(), run: () => switchNs('') },
        ...recent.map((n, i) => ({ label: n, key: String(i + 1), cur: n === nsOf(), run: () => switchNs(n) })),
        '-',
        { label: 'all of them… (:ns)', run: () => openTable(resolveKind(S.resources || [], 'namespaces'), { root: false, ns: '' }) },
      ],
      ...at(b),
    );
  }
  function switchNs(ns) {
    setNs(ns);
    const root0 = S.stack[0];
    if (root0?.type === 'table') openTable(root0.res, { ns, root: true });
    startBadge();
  }
  function rowMenu(V, x, y) {
    menu(
      actions(V)
        .filter((a) => !['?', 'esc'].includes(a.key))
        .map((a) => ({ label: a.label, key: a.key, ok: a.ok, tip: a.tip, run: a.run })),
      x,
      y,
    );
  }

  // ---------------------------------------------------------------- the command line (: and /)
  let cmdMode = null;
  function openCmd(mode) {
    cmdMode = mode;
    cmd.querySelector('.k8-cmd-p').textContent = mode;
    cmdHint.textContent = mode === ':' ? 'a kind, ctx, ns; then a namespace (all: -A) · tab completes' : view()?.type === 'table' ? 'text · !text: without · -l a=b: label selector · failing' : 'find in the text (⏎ next)';
    cmdIn.value = mode === '/' && view()?.type === 'table' ? view().filter : '';
    cmdIn.placeholder = '';
    cmd.classList.add('on');
    cmdIn.focus();
    complete();
  }
  function closeCmd() {
    cmdMode = null;
    cmd.classList.remove('on');
    cmdList.hidden = true;
    drawTrail();
    const v = view();
    if (v?.type === 'table') v.table.el.focus({ preventScroll: true });
    else if (v?.type === 'text') v.body.focus({ preventScroll: true });
  }
  let picks = []; // [{value, meta}]
  let pick = 0;
  // the namespaces of a context, for completing `:pods kube-` (listed if the role may; 30 s)
  const nsNames = new Map();
  async function namespacesOf(ctx) {
    const c = nsNames.get(ctx);
    if (c && Date.now() - c.at < 30_000) return c.names;
    const r = await atf.fetch(`rows?${qs({ ctx, res: 'namespaces', ns: '', since: 0, wait: 0 })}`).catch(() => null);
    let names = r?.state === 'live' || r?.upsert?.length ? r.upsert.map((x) => x.name) : null;
    // a watch just started answers empty: once more, a moment later
    if (r && !names?.length && r.state !== 'error') {
      await sleep(600);
      const r2 = await atf.fetch(`rows?${qs({ ctx, res: 'namespaces', ns: '', since: 0, wait: 0 })}`).catch(() => null);
      names = r2?.upsert?.map((x) => x.name) || null;
    }
    nsNames.set(ctx, { at: Date.now(), names: names || [] });
    return names || [];
  }
  const CTX_WORDS = ['ctx', 'context', 'contexts'];
  /** What the word after `:<kind> ` can be: namespaces (recent first, -A), or contexts. */
  async function argChoices(w) {
    if (CTX_WORDS.includes(w)) return S.contexts.map((c) => ({ value: c.name, meta: c.readOnly ? 'context · read-only' : 'context' }));
    if (w === 'tab') return S.contexts.filter((c) => tabOf(c.name) < 0).map((c) => ({ value: c.name, meta: 'context, in a new tab' }));
    const r = S.resources && resolveKind(S.resources, w);
    if (!r || (r.namespaced === false && r.kind !== 'Namespace')) return [];
    const recent = S.kept.recent?.[S.ctx] || [];
    const all = await namespacesOf(S.ctx);
    const names = [...new Set([...recent, ...all.sort()])];
    return [...(r.kind === 'Namespace' ? [] : [{ value: '-A', meta: 'all namespaces' }]), ...names.map((n) => ({ value: n, meta: recent.includes(n) ? 'namespace · recent' : 'namespace' }))];
  }
  let completeGen = 0;
  async function complete() {
    const my = ++completeGen;
    let next = [];
    if (cmdMode === ':') {
      const raw = cmdIn.value.replace(/^\s+/, '').toLowerCase();
      const m = raw.match(/^(\S+)\s+(\S*)$/);
      if (!/\s/.test(raw)) {
        const extra = [...CTX_WORDS.slice(0, 2), 'ns', 'namespaces', 'tab', 'close'];
        const words = [...new Set([...extra, ...S.words.keys()])].filter((x) => x.startsWith(raw)).sort((a, b) => a.length - b.length || a.localeCompare(b));
        next = words.slice(0, 8).map((x) => ({ value: x, meta: S.words.get(x) ? `${S.words.get(x).kind}${S.words.get(x).group ? ` · ${S.words.get(x).group}` : ''}` : CTX_WORDS.includes(x) ? 'contexts' : x === 'tab' ? 'a context in a new tab' : x === 'close' ? 'close this tab' : 'namespaces' }));
      } else if (m) {
        const [, w, a] = m;
        const choices = await argChoices(w);
        if (my !== completeGen) return; // typed on meanwhile
        next = choices
          .filter((c) => c.value.toLowerCase().startsWith(a) || (a && c.value.toLowerCase().includes(a)))
          .sort((x, y) => (y.value.toLowerCase().startsWith(a) ? 1 : 0) - (x.value.toLowerCase().startsWith(a) ? 1 : 0))
          .slice(0, 10)
          .map((c) => ({ ...c, value: `${w} ${c.value}` }));
        if (next.length === 1 && next[0].value.toLowerCase() === raw.trim()) next = [];
      }
    }
    picks = next;
    pick = 0;
    cmdList.replaceChildren(...picks.map((p, i) => el('button', { class: i === pick ? 'cur' : '', onmousedown: (e) => (e.preventDefault(), (cmdIn.value = p.value), runCmd()) }, p.value.split(' ').at(-1), el('span', { class: 'meta' }, ` ${p.meta}`))));
    cmdList.hidden = !picks.length || !cmdIn.value.trim();
    if (cmdMode === '/' && view()?.type === 'table') setFilter(view(), cmdIn.value.startsWith('-l') ? view().filter : cmdIn.value);
  }
  cmdIn.addEventListener('input', complete);
  cmdIn.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (cmdMode === '/' && view()?.type === 'table' && !view().filter) setFilter(view(), '');
      return closeCmd();
    }
    if (e.key === 'Tab' && picks.length) {
      e.preventDefault();
      const v = picks[pick].value;
      cmdIn.value = v.includes(' ') ? v : `${v} `; // a kind: then its namespace
      return complete();
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && picks.length) {
      e.preventDefault();
      pick = (pick + (e.key === 'ArrowDown' ? 1 : picks.length - 1)) % picks.length;
      [...cmdList.children].forEach((b, i) => b.classList.toggle('cur', i === pick));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      // a word not complete: the one picked (`:depl` deployments, `:ns kube-` kube-system)
      const typed = cmdIn.value.trim();
      const exact = picks.some((p) => p.value.toLowerCase() === typed.toLowerCase()) || (!typed.includes(' ') && (S.words.has(typed) || ['ctx', 'contexts', 'context', 'ns', 'namespaces', 'tab', 'close'].includes(typed)));
      // (picks of as many words: typed on quickly, `:helm -A` keeps its -A while the picks are still the kind's)
      const same = picks[pick] && picks[pick].value.split(' ').length === typed.split(/\s+/).length;
      if (picks.length && cmdMode === ':' && !exact && same) cmdIn.value = picks[pick].value;
      runCmd();
    }
  });
  cmdIn.addEventListener('blur', () => setTimeout(() => document.activeElement !== cmdIn && cmdMode && closeCmd(), 100));
  function runCmd() {
    const v = cmdIn.value.trim();
    const mode = cmdMode;
    if (mode === '/') {
      const t = view();
      if (t?.type === 'table') {
        if (v.startsWith('-l ')) {
          // a label selector: a table of its own, from the cluster
          closeCmd();
          return openTable(t.res, { ns: t.ns, sel: v.slice(3).trim(), title: `-l ${v.slice(3).trim()}` });
        }
        setFilter(t, v);
        return closeCmd();
      }
      if (t?.type === 'text') {
        find(t, v);
        return; // stays open: ⏎ again finds the next
      }
      return closeCmd();
    }
    closeCmd();
    const [w, arg] = v.split(/\s+/);
    if (!w) return;
    if (['ctx', 'context', 'contexts'].includes(w)) return arg ? goContext(arg) : openContexts();
    if (w === 'tab') return arg ? newTab(arg) : ctxMenu(trail.firstChild || trail, 'tab');
    if (w === 'close') return closeTab();
    if (!S.resources) return atf.toast(`${S.ctx || 'no context'} is not open yet`, true);
    const r = resolveKind(S.resources, w);
    if (!r) return atf.toast(`no kind ${w} in ${S.ctx}`, true);
    // :ns xyz goes into it (as k9s): the kind shown before, there (pods after the namespaces' list)
    if (r.kind === 'Namespace' && arg) {
      const before = S.stack[0]?.type === 'table' && !S.stack[0].res.local && S.stack[0].res.namespaced !== false ? S.stack[0].res : resolveKind(S.resources, S.kept.kind?.[S.ctx] || 'pods');
      const k = before && before.kind !== 'Namespace' && before.namespaced !== false ? before : resolveKind(S.resources, 'pods');
      const ns = arg === '-A' || arg === 'all' ? '' : arg;
      setNs(ns);
      startBadge();
      return openTable(k, { ns, root: true });
    }
    let ns = nsOf();
    if (arg) {
      ns = arg === '-A' || arg === 'all' ? '' : arg;
      setNs(ns);
      startBadge();
    }
    openTable(r, { ns, root: true });
  }
  /** The contexts as a table (`:ctx`): ⏎ uses one. */
  function openContexts() {
    leaveAll();
    const res = { kind: 'Context', name: 'contexts', namespaced: false, local: true };
    const V = { type: 'table', res, key: 'contexts', ns: '', title: '', filter: '', state: 'live', since: Date.now(), scroll: 0 };
    V.table = createTable({ onOpen: (uid) => (V.table.setCursor(uid), enter()), onMenu: () => {}, onSort: (c) => V.table.sortBy(c), onCursor: () => drawHints(), ...widthsOf((V.wkey = 'contexts')) });
    V.table.setColumns(
      [
        { id: 'name', label: 'NAME', type: 'text', letter: 'N' },
        { id: 'cluster', label: 'CLUSTER', type: 'text', letter: 'C' },
        { id: 'user', label: 'USER', type: 'text', letter: 'U' },
        { id: 'ns', label: 'NAMESPACE', type: 'text', letter: 'P' },
        { id: 'login', label: 'SIGN-IN', type: 'text', letter: 'I' },
      ],
      { col: 'name', desc: false },
    );
    V.table.apply({ reset: true, upsert: S.contexts.map((c) => ({ uid: c.name, name: c.name, ns: '', cells: [c.name + (c.name === S.ctx ? ' *' : '') + (c.readOnly ? ' (read-only)' : ''), c.cluster, c.user, c.namespace, c.exec ? `${c.exec.command}${c.exec.login ? ` ${c.exec.login}` : ''}` : ''], state: c.warn ? 'warn' : 'ok' })) });
    V.table.setCursor(S.ctx);
    V.table.el.addEventListener('keydown', (e) => tableKey(e, V));
    S.stack.push(V);
    show();
  }

  // ---------------------------------------------------------------- drilling down, opening
  function enter() {
    const v = view();
    if (v?.type !== 'table') return;
    const r = v.table.row(v.table.cursor());
    if (!r) return;
    if (v.res.local) return goContext(r.uid);
    if (v.view === 'containers') return logs(v);
    const d = r.drill;
    if (v.res.kind === 'Namespace') {
      setNs(r.name);
      startBadge();
      return openTable(resolveKind(S.resources, 'pods'), { ns: r.name, root: true });
    }
    if (!d) return text('describe');
    const target = d.res === 'pods' ? resolveKind(S.resources, 'pods') : S.resources.find((x) => resKey(x) === d.res) || resolveKind(S.resources, d.res);
    openTable(target, { ns: d.ns ?? v.ns, sel: d.sel || '', fsel: d.fsel || '', owner: d.owner || '', view: d.view || '', title: d.title || r.name });
  }
  /** From the search: a context, a kind, a resource (its table, the cursor on it). */
  async function openNamed(what) {
    if (what.ctx && what.ctx !== S.ctx) return goContext(what.ctx, { kind: what.kind, ns: what.ns, open: what.name ? what : null });
    if (what.kind && S.resources) {
      const r = S.resources.find((x) => resKey(x) === what.kind) || resolveKind(S.resources, what.kind);
      if (what.ns !== undefined && r?.namespaced) setNs(what.ns);
      openTable(r, { ns: r?.namespaced ? (what.ns ?? nsOf()) : '', root: true, filter: what.name || '' });
    }
  }

  // ---------------------------------------------------------------- describe, yaml
  function text(mode) {
    const v = view();
    if (v?.type !== 'table') return;
    const r = v.table.row(v.table.cursor());
    if (!r) return;
    const T = { type: 'text', mode, res: v.res, key: v.key, ns: r.ns, name: r.name, uid: r.uid, rev: r.rev || 0, title: `${r.name}${v.view === 'history' ? ` (${r.rev})` : ''} · ${v.res.virtual === 'helm' && mode === 'describe' ? 'status' : mode}`, managed: false, reveal: false, text: '' };
    T.body = el('div', { class: 'k8-text', tabindex: '0' }, el('div', { class: 'k8-empty' }, 'Loading…'));
    T.el = el('div', { class: 'k8-textwrap' }, T.body);
    T.body.addEventListener('keydown', (e) => textKey(e, T));
    S.stack.push(T);
    show();
    refreshText(T);
  }
  let textT = null;
  async function refreshText(T) {
    clearTimeout(textT);
    textT = setTimeout(async () => {
      const r = await atf.fetch(`text?${qs({ ctx: S.ctx, res: T.key, ns: T.ns, name: T.name, mode: T.mode, managed: T.managed, reveal: T.reveal, rev: T.rev || '' })}`).catch((e) => ({ error: e.message }));
      if (!S.stack.includes(T)) return;
      const y = T.body.scrollTop;
      if (r.error) return T.body.replaceChildren(el('div', { class: 'k8-empty err' }, r.error));
      T.text = r.text;
      T.body.replaceChildren(['yaml', 'values', 'manifest'].includes(T.mode) ? atf.render.code(r.text, `${T.name}.yaml`) : el('pre', { class: 'k8-pre' }, r.text));
      T.body.scrollTop = y;
      if (view() === T) drawHints();
    }, T.text ? 600 : 0);
  }
  function find(T, q) {
    if (!q) return;
    // the browser's own find, from the selection on (⏎ again: the next)
    const sel = getSelection();
    if (!sel.rangeCount || !T.body.contains(sel.anchorNode)) {
      const r = document.createRange();
      r.setStart(T.body, 0);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    if (!window.find?.(q, false, false, true) || !T.body.contains(getSelection().anchorNode)) atf.toast(`${q}: not found`);
  }

  // ---------------------------------------------------------------- terminals: logs, shells, edit
  function pushTerm({ what, sid, title, logsOf = null, onEnd = null }) {
    const T = { type: 'term', what, sid, title, logsOf, onEnd, kept: false };
    T.box = el('div', { class: 'k8-termbox' });
    T.head = el('div', { class: 'k8-termhead' });
    T.el = el('div', { class: 'k8-term' }, T.head, T.box);
    S.stack.push(T);
    drawTermHead(T);
    show();
    // ended (an edit saved, a sign-in done): back, and what follows
    T.check = setInterval(async () => {
      const s = await atf.fetch(`session?${qs({ id: T.sid })}`).catch(() => null);
      if (!s || !(s.exited || s.gone)) return;
      clearInterval(T.check);
      T.exited = true;
      if (T.what === 'edit' || T.what === 'signin') {
        if (view() === T) back();
        else S.stack.splice(S.stack.indexOf(T), 1);
        atf.fetch('end', { id: T.sid }).catch(() => {});
        T.onEnd?.();
      } else if (view() === T) drawTermHead(T, s.exited ? `ended${s.code != null ? ` (${s.code})` : ''}` : '');
    }, 2000);
  }
  function drawTermHead(T, ended = '') {
    const kids = [el('span', { class: 'k8-termt' }, T.title)];
    const L = T.logsOf;
    if (L && L.containers?.length > 1) {
      const sel = el('select', { class: 'k8-sel', title: 'the container (c)', onchange: () => restartLogs(T, { container: sel.value === '*' ? '' : sel.value, all: sel.value === '*' }) }, el('option', { value: '*' }, 'all containers'), ...L.containers.map((c) => el('option', { value: c }, c)));
      sel.value = L.all ? '*' : L.container || '*';
      kids.push(sel);
    }
    if (L) {
      kids.push(
        el('label', { class: 'k8-chk', title: "the container's last run (after a crash)" }, el('input', { type: 'checkbox', checked: L.previous || null, onchange: (e) => restartLogs(T, { previous: e.target.checked }) }), ' previous'),
        el('label', { class: 'k8-chk' }, el('input', { type: 'checkbox', checked: L.timestamps || null, onchange: (e) => restartLogs(T, { timestamps: e.target.checked }) }), ' timestamps'),
      );
    }
    if (ended) kids.push(el('span', { class: 'meta' }, ` · ${ended}`));
    kids.push(el('span', { class: 'sp' }), el('button', { class: 'btn', title: 'show it in Shells (then it is yours there)', onclick: () => moveTerm(T, 'shells') }, '→ Shells'), el('button', { class: 'btn', title: 'show it in the terminal panel', onclick: () => moveTerm(T, 'panel') }, '→ panel'), el('button', { class: 'btn', title: T.what === 'shell' ? 'back (the shell keeps running: s shows it again)' : 'back', onclick: back }, T.what === 'shell' ? 'back' : '✕'));
    T.head.replaceChildren(...kids);
  }
  async function moveTerm(T, where) {
    T.kept = true;
    const i = S.stack.indexOf(T);
    if (i >= 0) {
      S.stack.splice(i, 1);
      atf.terminal(null, T.box);
      clearInterval(T.check);
    }
    show();
    if (where === 'shells') {
      await atf.switchTo('shells');
      atf.showTerminal(T.sid);
    } else atf.showTerminal(T.sid);
  }
  async function logs(V, { previous = false } = {}) {
    const r = V.table.row(V.table.cursor());
    if (!r) return;
    let L;
    if (V.view === 'containers') {
      const pod = V.table.rows()[0]?.pod || r.pod;
      L = { ns: r.ns, res: 'pods', name: r.pod || pod, container: r.container, containers: V.table.rows().map((x) => x.container), previous, timestamps: false, all: false };
    } else if (V.res.kind === 'Pod') {
      const containers = await containersOf(r);
      L = { ns: r.ns, res: 'pods', name: r.name, container: containers[0] || '', containers, previous, timestamps: false, all: false };
    } else L = { ns: r.ns, res: V.key, name: r.name, containers: [], previous, timestamps: false, all: true };
    const s = await atf.fetch('logs', { ctx: S.ctx, ...L }).catch((e) => (atf.toast(e.message, true), null));
    if (!s) return;
    pushTerm({ what: 'logs', sid: s.id, title: `logs ${L.name}${L.container ? `/${L.container}` : ''}${previous ? ' (previous)' : ''}`, logsOf: L });
  }
  /** A pod's containers' names (not its init containers). */
  async function containersOf(r) {
    return (await atf.fetch(`containers?${qs({ ctx: S.ctx, ns: r.ns, pod: r.name })}`).catch(() => ({ containers: [] }))).containers;
  }
  async function restartLogs(T, change) {
    Object.assign(T.logsOf, change);
    const L = T.logsOf;
    const s = await atf.fetch('logs', { ctx: S.ctx, ...L }).catch((e) => (atf.toast(e.message, true), null));
    if (!s) return;
    atf.terminal(null, T.box);
    atf.fetch('end', { id: T.sid }).catch(() => {});
    T.sid = s.id;
    T.title = `logs ${L.name}${L.all ? '' : L.container ? `/${L.container}` : ''}${L.previous ? ' (previous)' : ''}`;
    drawTermHead(T);
    atf.terminal(T.sid, T.box, { focus: false });
  }
  async function shell(V) {
    const r = V.table.row(V.table.cursor());
    if (!r) return;
    let pod = r.name;
    let container = '';
    if (V.view === 'containers') (pod = r.pod), (container = r.container);
    else {
      const cs = await containersOf(r);
      if (cs.length > 1) {
        // which one: asked, the last one picked first
        const last = S.kept.container?.[`${r.ns}/${pod.replace(/-[a-z0-9]+-[a-z0-9]{5}$/, '')}`];
        container = await choose(`A shell in which container of ${pod}?`, cs, last && cs.includes(last) ? last : cs[0]);
        if (!container) return;
        S.kept.container = { ...(S.kept.container || {}), [`${r.ns}/${pod.replace(/-[a-z0-9]+-[a-z0-9]{5}$/, '')}`]: container };
        save();
      } else container = cs[0] || '';
    }
    const s = await atf.fetch('shell', { ctx: S.ctx, ns: r.ns, pod, container }).catch((e) => (atf.toast(e.message, true), null));
    if (!s) return;
    pushTerm({ what: 'shell', sid: s.id, title: `shell ${pod}${container ? `/${container}` : ''}` });
  }

  // ---------------------------------------------------------------- what changes the cluster: asked first
  /**
   * A question before a change: what, where (the context, coloured), the command; Cancel has
   * the focus. In contexts that ask for it (confirm_name), the name (or the count) is typed.
   */
  function confirmChange({ title, lines = [], command, danger = true, typed = null, extra = null, okLabel = 'Do it' }) {
    return new Promise((resolve) => {
      const info = ctxInfo();
      const needType = typed && info?.confirmName;
      const input = needType ? el('input', { class: 'k8-in', placeholder: typed, spellcheck: 'false', autocomplete: 'off', 'data-vi': 'off' }) : null;
      const ok = el('button', { class: `btn ${danger ? 'danger' : 'primary'}`, disabled: needType || null }, okLabel);
      const cancel = el('button', { class: 'btn' }, 'Cancel');
      const box = el(
        'div',
        { class: 'k8-modal' },
        el(
          'div',
          { class: 'k8-dialog', role: 'dialog' },
          el('div', { class: 'k8-dt' }, title),
          el('div', { class: `k8-where${info?.confirmName ? ' care' : ''}` }, 'context ', el('b', {}, S.ctx)),
          ...lines.map((l) => el('div', { class: 'k8-dl' }, l)),
          extra?.el || null,
          command ? el('pre', { class: 'k8-dcmd' }, command) : null,
          needType ? el('div', { class: 'k8-dl' }, 'Type ', el('b', {}, typed), ' to confirm:') : null,
          input,
          el('div', { class: 'k8-dbtns' }, cancel, ok),
        ),
      );
      const done = (v) => (box.remove(), resolve(v), view()?.type === 'table' && view().table.el.focus({ preventScroll: true }));
      cancel.onclick = () => done(null);
      ok.onclick = () => done(extra?.value ? extra.value() : true);
      input?.addEventListener('input', () => (ok.disabled = input.value.trim() !== typed));
      box.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') e.preventDefault(), done(null);
        else if (e.key === 'Enter' && e.target === input && !ok.disabled) e.preventDefault(), ok.click();
        else if (e.key === 'Tab') {
          const f = [...box.querySelectorAll('input, button:not([disabled])')];
          const i = f.indexOf(document.activeElement);
          e.preventDefault();
          f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length]?.focus();
        }
      });
      root.append(box);
      (extra?.focus || input || cancel).focus();
    });
  }
  /** One of several (the container of a shell). */
  function choose(title, options, cur) {
    return new Promise((resolve) => {
      const done = (v) => (closeMenu(), resolve(v));
      const r = main.getBoundingClientRect();
      menu([{ label: title, ok: false, tip: '', run: () => {} }, '-', ...options.map((o) => ({ label: o, cur: o === cur, run: () => done(o) }))], r.left + 40, r.top + 40);
      const m = menuEl;
      const obs = new MutationObserver(() => !m.isConnected && (obs.disconnect(), resolve(null)));
      obs.observe(root, { childList: true });
    });
  }
  const targets = (V) => {
    const marked = V.table.marked();
    const uids = marked.length ? marked : [V.table.cursor()].filter(Boolean);
    return uids.map((u) => V.table.row(u)).filter(Boolean);
  };
  async function remove(V) {
    if (!allowed(V, 'delete')) return atf.toast(`delete: not allowed in ${S.ctx}`, true);
    const rs = targets(V);
    if (!rs.length) return;
    const ns = rs[0].ns;
    if (rs.some((r) => r.ns !== ns)) return atf.toast('marked rows in several namespaces: delete them per namespace', true);
    const force = el('input', { type: 'checkbox' });
    const what = rs.length === 1 ? `${V.res.kind.toLowerCase()} ${rs[0].name}` : `${rs.length} ${V.res.name}`;
    const extra = { el: el('label', { class: 'k8-dl k8-chk' }, force, ' at once, without the grace period (kill)'), value: () => ({ force: force.checked }) };
    const ok = await confirmChange({
      title: `Delete ${what}?`,
      lines: [rs.length > 1 ? rs.map((r) => r.name).join(', ') : null, V.res.namespaced ? `namespace ${ns}` : null].filter(Boolean),
      command: `kubectl --context=${S.ctx} delete ${V.key} ${rs.map((r) => r.name).join(' ')}${V.res.namespaced ? ` -n ${ns}` : ''}`,
      typed: rs.length === 1 ? rs[0].name : String(rs.length),
      extra,
      okLabel: 'Delete',
    });
    if (!ok) return;
    const r = await atf.fetch('delete', { ctx: S.ctx, res: V.key, ns, names: rs.map((x) => x.name), force: ok.force }).catch((e) => (atf.toast(e.message, true), null));
    if (r) atf.toast(r.message || `deleted ${what}`), V.table.clearMarks();
  }
  async function scale(V) {
    const r = V.table.row(V.table.cursor());
    if (!r) return;
    const cur = Number(String(r.cells[V.table.columns().findIndex((c) => c.id === 'ready' || c.id === 'desired')] ?? '').split('/').at(-1)) || 0;
    const n = el('input', { class: 'k8-in', type: 'number', min: '0', value: String(cur), 'data-vi': 'off' });
    const ok = await confirmChange({ title: `Scale ${V.res.kind.toLowerCase()} ${r.name}`, lines: [`namespace ${r.ns}`, `now ${cur} replicas; how many?`], extra: { el: n, focus: n, value: () => ({ n: Number(n.value) }) }, command: `kubectl --context=${S.ctx} scale ${V.key} ${r.name} -n ${r.ns} --replicas=…`, typed: r.name, danger: false, okLabel: 'Scale' });
    if (!ok) return;
    const res = await atf.fetch('scale', { ctx: S.ctx, res: V.key, ns: r.ns, name: r.name, replicas: ok.n }).catch((e) => (atf.toast(e.message, true), null));
    if (res) atf.toast(res.message || `scaled ${r.name} to ${ok.n}`);
  }
  async function restart(V) {
    const r = V.table.row(V.table.cursor());
    if (!r) return;
    const ok = await confirmChange({ title: `Restart ${V.res.kind.toLowerCase()} ${r.name}?`, lines: [`namespace ${r.ns}`, 'its pods are replaced, one after the other (a rollout)'], command: `kubectl --context=${S.ctx} rollout restart ${V.key}/${r.name} -n ${r.ns}`, typed: r.name, okLabel: 'Restart' });
    if (!ok) return;
    const res = await atf.fetch('restart', { ctx: S.ctx, res: V.key, ns: r.ns, name: r.name }).catch((e) => (atf.toast(e.message, true), null));
    if (res) atf.toast(res.message || `restarted ${r.name}`);
  }
  /** Helm: back to a revision (the history's row; the releases' table: the one before). */
  async function rollback(V) {
    if (!allowed(V, 'patch')) return atf.toast(`roll back: not allowed in ${S.ctx}`, true);
    const r = V.table.row(V.table.cursor());
    if (!r) return;
    const hist = V.view === 'history';
    const rev = hist ? r.rev : 0;
    const name = hist ? V.title || r.name : r.name;
    if (hist && V.table.rows().every((x) => x.rev <= r.rev) && r.state === 'ok') return atf.toast(`${r.rev} is the newest revision`, true);
    const ok = await confirmChange({
      title: `Roll back helm release ${name}${rev ? ` to revision ${rev}` : ''}?`,
      lines: [`namespace ${r.ns}`, hist ? `${r.cells[3] || ''}${r.cells[4] ? `, app ${r.cells[4]}` : ''}` : `now revision ${r.rev}: back to the one before`, 'a new revision, with that revision’s chart and values; its hooks run'].filter(Boolean),
      command: `helm --kube-context=${S.ctx} rollback ${name}${rev ? ` ${rev}` : ''} -n ${r.ns}`,
      typed: name,
      okLabel: 'Roll back',
    });
    if (!ok) return;
    const res = await atf.fetch('helm', { ctx: S.ctx, op: 'rollback', ns: r.ns, name, rev }).catch((e) => (atf.toast(e.message, true), null));
    if (res) atf.toast(res.message || `rolled back ${name}`);
  }
  /** Helm: uninstall the marked releases, or the one under the cursor. */
  async function uninstall(V) {
    if (!allowed(V, 'delete')) return atf.toast(`uninstall: not allowed in ${S.ctx}`, true);
    const rs = targets(V);
    if (!rs.length) return;
    const ns = rs[0].ns;
    if (rs.some((r) => r.ns !== ns)) return atf.toast('marked releases in several namespaces: uninstall them per namespace', true);
    const names = rs.map((r) => r.name);
    const what = rs.length === 1 ? `helm release ${names[0]}` : `${rs.length} helm releases`;
    const ok = await confirmChange({
      title: `Uninstall ${what}?`,
      lines: [rs.length > 1 ? names.join(', ') : null, `namespace ${ns}`, 'what the chart made is deleted, and the release’s history'].filter(Boolean),
      command: `helm --kube-context=${S.ctx} uninstall ${names.join(' ')} -n ${ns}`,
      typed: rs.length === 1 ? names[0] : String(rs.length),
      okLabel: 'Uninstall',
    });
    if (!ok) return;
    const r = await atf.fetch('helm', { ctx: S.ctx, op: 'uninstall', ns, names }).catch((e) => (atf.toast(e.message, true), null));
    if (r) atf.toast(r.message || `uninstalled ${what}`), V.table.clearMarks();
  }
  async function edit(V) {
    const r = V.table.row(V.table.cursor());
    if (!r) return;
    const ok = await confirmChange({ title: `Edit ${V.res.kind.toLowerCase()} ${r.name}?`, lines: [V.res.namespaced ? `namespace ${r.ns}` : null, 'your editor opens here, in a terminal; saving applies it to the cluster, closing without saving changes nothing'].filter(Boolean), command: `kubectl --context=${S.ctx} edit ${V.key}/${r.name}${V.res.namespaced ? ` -n ${r.ns}` : ''}`, typed: r.name, danger: false, okLabel: 'Edit' });
    if (!ok) return;
    const s = await atf.fetch('edit', { ctx: S.ctx, res: V.key, ns: r.ns, name: r.name }).catch((e) => (atf.toast(e.message, true), null));
    if (s) pushTerm({ what: 'edit', sid: s.id, title: `edit ${V.res.kind.toLowerCase()}/${r.name}` });
  }

  // ---------------------------------------------------------------- ATF: ask the coordinator, a note on a task
  /** What is shown, as {about, excerpt}: the selection, else the resource's state and warnings (logs: its last lines). */
  const kindWord = (res) => (res.virtual === 'helm' ? 'helm release' : res.kind.toLowerCase());
  async function excerpt() {
    const v = view();
    const sel = String(getSelection() || '').trim();
    let about = '';
    let q = null;
    if (v?.type === 'table') {
      const r = v.table.row(v.table.cursor());
      if (!r) return null;
      if (v.view === 'containers') {
        about = `container ${r.container} of pod ${r.ns}/${r.pod}`;
        q = { res: 'pods', ns: r.ns, name: r.pod, container: r.container, logs: 1 };
      } else {
        about = `${kindWord(v.res)} ${r.ns ? `${r.ns}/` : ''}${r.name}`;
        q = { res: v.key, ns: r.ns, name: r.name, rev: r.rev || '' };
        const cols = v.table.columns().map((c) => c.label);
        about += `\n  (${cols.map((c, i) => `${c} ${v.table.columns()[i].type === 'age' ? '' : (r.cells[i] ?? '')}`.trim()).filter((x) => !/^AGE|^LAST SEEN/.test(x)).join(', ')})`;
      }
    } else if (v?.type === 'text') {
      about = `${kindWord(v.res)} ${v.ns ? `${v.ns}/` : ''}${v.name}${v.rev && v.res.virtual ? `, revision ${v.rev}` : ''} (its ${{ yaml: 'YAML', values: 'values', manifest: 'manifest' }[v.mode] || (v.res.virtual ? 'helm status' : 'kubectl describe')})`;
      if (!sel) q = { res: v.key, ns: v.ns, name: v.name, rev: v.rev || '' };
    } else if (v?.type === 'term' && v.logsOf) {
      const L = v.logsOf;
      about = `the log of ${L.res === 'pods' ? 'pod' : L.res} ${L.ns}/${L.name}${L.container && !L.all ? `, container ${L.container}` : ''}`;
      if (L.res === 'pods') q = { res: 'pods', ns: L.ns, name: L.name, container: L.all ? '' : L.container, logs: 1, previous: L.previous };
    } else return null;
    let text = sel;
    if (!text && q) text = (await atf.fetch(`excerpt?${qs({ ctx: S.ctx, ...q })}`).catch(() => ({ text: '' }))).text;
    return { about: `${about}, context ${S.ctx}`, excerpt: text || '' };
  }
  function closeAsk() {
    ask.hidden = true;
    ask.replaceChildren();
  }
  /** Ask a coordinator about what is in view. The workspace belongs to no plan: the box lists
   *  the open plans to choose from (Tab / shift+Tab, or a click), starting on the frame's plan
   *  in view, or the one picked last while this page is open. */
  let askPick = null;
  async function openAsk() {
    const ex = await excerpt();
    if (!ex) return;
    const plans = atf.plans();
    if (!plans.length) return atf.toast('no open plan: a coordinator answers for its plan', true);
    let cur = plans.find((p) => p.key === askPick) || plans.find((p) => p.key === atf.currentPlan()?.key) || plans.find((p) => p.coordinator) || plans[0];
    const box = el('textarea', { class: 'k8-ask-in', rows: '3' });
    const chips = el('div', { class: 'k8-ask-plans' });
    const status = el('div', { class: 'k8-ask-st meta' });
    const draw = () => {
      askPick = cur.key;
      chips.replaceChildren(
        ...plans.map((p) =>
          el('button', { class: `k8-ask-plan${p === cur ? ' cur' : ''}${p.coordinator ? '' : ' off'}`, title: p.tip || '', onclick: () => ((cur = p), draw(), box.focus()) }, p.title, el('span', { class: 'meta' }, ` · ${p.coordinator || 'no coordinator'}`)),
        ),
      );
      box.placeholder = cur.coordinator ? `your question for ${cur.coordinator} (${cur.title})… ⏎ sends${plans.length > 1 ? ', tab another plan' : ''}, esc closes` : `${cur.title}: no coordinator runs${plans.length > 1 ? ' (tab: another plan)' : ''}`;
      status.replaceChildren(...(cur.coordinator ? [] : [`${cur.tip} `, el('button', { class: 'btn', onclick: () => (closeAsk(), atf.goCoordinator(cur.key)) }, 'Open its place')]));
      status.hidden = !!cur.coordinator;
    };
    const send = () => {
      const qtext = box.value.trim();
      if (!qtext || !cur.coordinator) return;
      let msg = `About the Kubernetes ${ex.about}`;
      msg += ex.excerpt ? `:\n\n${ex.excerpt.trimEnd()}\n\n` : ':\n\n';
      msg += qtext;
      if (atf.askCoordinator(msg, { plan: cur.key })) closeAsk(), focusView();
    };
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) e.preventDefault(), send();
      else if (e.key === 'Escape') e.preventDefault(), closeAsk(), focusView();
      else if (e.key === 'Tab' && plans.length > 1) {
        e.preventDefault();
        cur = plans[(plans.indexOf(cur) + (e.shiftKey ? plans.length - 1 : 1)) % plans.length];
        draw();
      }
    });
    ask.replaceChildren(
      ...[
        el('div', { class: 'k8-ask-h' }, el('b', {}, 'Ask a coordinator'), el('span', { class: 'meta' }, ` · about ${ex.about.split('\n')[0]}`), el('span', { class: 'sp' }), el('button', { class: 'btn', onclick: () => (closeAsk(), focusView()) }, '✕')),
        chips,
        ex.excerpt ? el('pre', { class: 'k8-ask-ex' }, ex.excerpt.split('\n').slice(0, 12).join('\n') + (ex.excerpt.split('\n').length > 12 ? '\n…' : '')) : null,
        status,
        box,
      ].filter(Boolean),
    );
    draw();
    ask.hidden = false;
    box.focus();
  }
  /** The excerpt as a note on a task, picked from a list (the focused plan's tasks first). */
  async function toTask() {
    const ex = await excerpt();
    if (!ex) return;
    const plans = atf.plans();
    const focus = atf.focus();
    const tasks = [];
    for (const p of plans.sort((a, b) => (b.id === focus) - (a.id === focus))) for (const t of Object.values(p.st?.tasks || {})) if (t.status !== 'done' && t.status !== 'cancelled') tasks.push({ p, t });
    if (!tasks.length) return atf.toast('no open tasks', true);
    const input = el('input', { class: 'k8-in', placeholder: 'a task: type to find it', 'data-vi': 'off', spellcheck: 'false' });
    const note = el('input', { class: 'k8-in', placeholder: 'a line of your own (optional)', 'data-vi': 'off' });
    const list = el('div', { class: 'k8-picklist' });
    let shown = [];
    let cur = 0;
    const draw = () => {
      const s = input.value.toLowerCase();
      shown = tasks.filter(({ p, t }) => `${t.id} ${t.title} ${p.title}`.toLowerCase().includes(s)).slice(0, 50);
      cur = Math.min(cur, Math.max(0, shown.length - 1));
      list.replaceChildren(...shown.map(({ p, t }, i) => el('button', { class: i === cur ? 'cur' : '', onclick: () => go(i) }, el('b', {}, t.id), ` ${t.title}`, el('span', { class: 'meta' }, ` · ${p.title}`))));
    };
    const box = el('div', { class: 'k8-modal' }, el('div', { class: 'k8-dialog wide' }, el('div', { class: 'k8-dt' }, 'Put on a task, as a note'), el('div', { class: 'k8-dl meta' }, ex.about.split('\n')[0]), ex.excerpt ? el('pre', { class: 'k8-ask-ex' }, ex.excerpt.split('\n').slice(0, 8).join('\n')) : null, note, input, list));
    const done = () => (box.remove(), focusView());
    const go = async (i) => {
      const it = shown[i];
      if (!it) return;
      const body = `${note.value.trim() ? `${note.value.trim()}\n\n` : ''}From Kubernetes: ${ex.about}${ex.excerpt ? `\n\n\`\`\`\n${ex.excerpt.trimEnd()}\n\`\`\`` : ''}`;
      done();
      const r = await atf.act(it.p.key, it.t.id, 'note', body).catch((e) => (atf.toast(e.message, true), null));
      if (r) atf.toast(`noted on ${it.t.id} (${it.p.title})`);
    };
    input.addEventListener('input', () => ((cur = 0), draw()));
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') e.preventDefault(), done();
      else if (e.key === 'ArrowDown') e.preventDefault(), (cur = Math.min(shown.length - 1, cur + 1)), draw();
      else if (e.key === 'ArrowUp') e.preventDefault(), (cur = Math.max(0, cur - 1)), draw();
      else if (e.key === 'Enter') e.preventDefault(), go(cur);
    });
    root.append(box);
    draw();
    input.focus();
  }
  const focusView = () => {
    const v = view();
    if (v?.type === 'table') v.table.el.focus({ preventScroll: true });
    else if (v?.type === 'text') v.body.focus({ preventScroll: true });
    else if (v?.type === 'term') atf.focusTerminal(v.sid);
  };

  // ---------------------------------------------------------------- the badge: failing pods
  // one per tab: its context's failing pods where it looks; the workspace's badge: their sum
  function sumBadge() {
    atf.badge(S.tabs.reduce((n, t) => n + (t.badge.n || 0), 0));
  }
  async function startBadge(t = S.tabs[S.ti]) {
    if (!t) return;
    const b = t.badge;
    const my = ++b.gen;
    const set = new Set();
    b.n = 0;
    sumBadge();
    drawTabs();
    const res = t === S.tabs[S.ti] ? S.resources : t.resources;
    if ((S.settings.badge || 'failing') === 'off' || !res) return;
    const ctx = t.ctx;
    const ns = nsFor(ctx);
    let rev = 0;
    // asked every 5 s, answered at once (wait=0): a badge per tab holds no connection
    for (let first = true; my === b.gen; first = false) {
      if (!first) await sleep(5000);
      if (my !== b.gen) return;
      const r = await atf.fetch(`rows?${qs({ ctx, res: 'pods', ns, filter: 'failing', since: rev, wait: 0 })}`).catch(() => null);
      if (my !== b.gen) return;
      if (!r) {
        await sleep(5000);
        continue;
      }
      if (r.reset) set.clear();
      for (const x of r.upsert) set.add(x.uid);
      for (const u of r.remove) set.delete(u);
      rev = r.rev;
      if (set.size !== b.n) {
        b.n = set.size;
        sumBadge();
        drawTabs();
      }
    }
  }

  // ---------------------------------------------------------------- keys
  function tableKey(e, V) {
    if (e.metaKey || e.altKey) return;
    const k = e.key;
    const take = () => (e.preventDefault(), e.stopPropagation());
    if (e.ctrlKey) {
      if (k === 'd') return take(), V.res.local || (V.res.virtual === 'helm' ? V.view !== 'history' && uninstall(V) : remove(V));
      return; // the frame's (ctrl+k, ctrl+`, …)
    }
    if (k === 'ArrowDown' || k === 'j') return take(), V.table.move(1);
    if (k === 'ArrowUp' || k === 'k') return take(), V.table.move(-1);
    if (k === 'PageDown') return take(), V.table.move('page');
    if (k === 'PageUp') return take(), V.table.move('-page');
    if (k === 'Home') return take(), V.table.move('home');
    if (k === 'End') return take(), V.table.move('end');
    if (k === 'Enter') return take(), enter();
    if (k === 'Escape') {
      if (V.filter) return take(), setFilter(V, '');
      if (V.table.marked().length) return take(), V.table.clearMarks();
      if (S.stack.length > 1) return take(), back();
      return; // the frame's esc
    }
    if (k === ':' || k === '/') return take(), openCmd(k);
    if (k === '?') return take(), help();
    if ((k === '{' || k === '}') && S.tabs.length > 1) return take(), activate((S.ti + (k === '}' ? 1 : S.tabs.length - 1)) % S.tabs.length);
    if (k === '[' || k === ']') return take(), travel(k === ']' ? 1 : -1);
    if (/^[0-9]$/.test(k) && V.res.namespaced !== false && !V.res.local) {
      if (k === '0') return take(), switchNs('');
      const n = S.kept.recent?.[S.ctx]?.[Number(k) - 1];
      if (n) return take(), switchNs(n);
      return take();
    }
    // shift + a column's letter: sort by it
    if (e.shiftKey && /^[A-Z]$/.test(k)) {
      const c = V.table.columns().find((x) => x.letter === k);
      if (c) return take(), V.table.sortBy(c.id), drawTrail();
      return;
    }
    if (k === ' ') return take(), V.table.toggleMark(), V.table.move(1);
    if (k === 'c' && !V.res.local) {
      const r = V.table.row(V.table.cursor());
      if (r) navigator.clipboard?.writeText(r.name), atf.toast(`copied ${r.name}`);
      return take();
    }
    const a = actions(V).find((x) => x.key === k);
    if (a) return take(), a.ok ? a.run() : atf.toast(a.tip, true);
  }
  function textKey(e, T) {
    if (e.metaKey || e.altKey || e.ctrlKey) return;
    const take = () => (e.preventDefault(), e.stopPropagation());
    if (e.key === 'Escape') return take(), back();
    if (e.key === '/') return take(), openCmd('/');
    if (e.key === 'n' && cmdIn.value) return take(), find(T, cmdIn.value);
    if (e.key === 'j' || e.key === 'k') return take(), T.body.scrollBy({ top: e.key === 'j' ? 40 : -40 });
    if (e.key === '?') return take(), help();
    if ((e.key === '{' || e.key === '}') && S.tabs.length > 1) return take(), activate((S.ti + (e.key === '}' ? 1 : S.tabs.length - 1)) % S.tabs.length);
    if (e.key === '[' || e.key === ']') return take(), travel(e.key === ']' ? 1 : -1);
    const a = actions(T).find((x) => x.key === e.key);
    if (a) return take(), a.run();
  }
  // in our terminals: esc leaves a logs terminal (it takes no typing); on the page (after
  // ctrl+] left a shell), esc goes back
  atf.onKey((e, id) => {
    const v = view();
    if (e.type !== 'keydown' || e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (v?.type !== 'term') return false;
    if (id && id === v.sid && v.what === 'logs') return back(), true;
    if (!id && root.contains(document.activeElement) === false && !document.querySelector('.k8-modal')) return back(), true;
    return false;
  });
  function help() {
    const rows = [
      [':', 'a kind (pods, deploy, svc, ing, cm, sec, ev, no, crd, … any kind), ctx, ns; then a namespace or -A (tab completes them: :ns kube-⇥, :deploy -A, :ctx name)'],
      ['/', 'a filter: text · !text (without it) · -l a=b (a label selector) · failing'],
      ['j k ↑ ↓ pgup pgdn home end', 'move'],
      ['⏎', 'drill down: workload › pods › containers › logs; a namespace, a context: use it'],
      ['esc', 'up the trail (a filter first)'],
      ['[ / ]', 'back / forward through what was shown (kinds, namespaces, drilled down; as k9s)'],
      ['d / y', 'describe / YAML (m: managedFields, x: a secret decoded)'],
      ['l / p', 'logs / the previous run’s logs (a pod, a container, a workload’s pods)'],
      ['s', 'a shell (pods, containers) · scale (deployments, statefulsets, replicasets)'],
      ['r', 'rollout restart (deployments, statefulsets, daemonsets)'],
      ['e', 'edit (kubectl edit, your editor)'],
      [':helm', 'Helm releases (their secrets read; ⏎ the history) · d status · v values (x: what looks secret) · m manifest · r roll back · ctrl+d uninstall (helm)'],
      ['ctrl+d', 'delete (the marked rows, or the one under the cursor)'],
      ['space', 'mark'],
      ['shift + letter', 'sort by that column (N name, A age, S status, R ready, T restarts, P namespace)'],
      ['0, 1…9', 'all namespaces, a recent one'],
      ['a / t', 'ask a coordinator (of a plan you choose) / put on a task as a note'],
      [':tab ctx · :close · { }', 'a context in a new tab · close this tab · the previous / next tab (also: the context menu, +, a middle click)'],
      ['c', 'copy the name'],
      ['in a logs terminal: esc', 'back; in a shell: ctrl+] then esc'],
    ];
    const box = el(
      'div',
      { class: 'k8-modal', onclick: (e) => e.target === box && done() },
      el('div', { class: 'k8-dialog wide' }, el('div', { class: 'k8-dt' }, 'Kubernetes: keys'), el('table', { class: 'k8-keys' }, rows.map(([k, d]) => el('tr', {}, el('td', {}, el('kbd', {}, k)), el('td', {}, d)))), el('div', { class: 'k8-dbtns' }, el('button', { class: 'btn', onclick: () => done() }, 'Close'))),
    );
    const done = () => (box.remove(), focusView());
    box.addEventListener('keydown', (e) => (e.stopPropagation(), (e.key === 'Escape' || e.key === '?') && (e.preventDefault(), done())));
    root.append(box);
    box.querySelector('button').focus();
  }

  // ---------------------------------------------------------------- commands in the search, settings
  atf.command({ label: 'Kubernetes: switch context', words: 'k8s ctx kubectl', run: async () => (await atf.switchTo('k8s'), openContexts()) });
  atf.command({ label: 'Kubernetes: failing pods', words: 'k8s crash', run: async () => (await atf.switchTo('k8s'), S.resources && openTable(resolveKind(S.resources, 'pods'), { root: true, filter: 'failing' })) });
  atf.command({ label: 'Kubernetes: events', words: 'k8s warnings', run: async () => (await atf.switchTo('k8s'), S.resources && openTable(resolveKind(S.resources, 'events'), { root: true })) });
  atf.on('settings', async () => {
    const before = JSON.stringify(S.settings);
    S.settings = await atf.settings().catch(() => S.settings);
    if (JSON.stringify(S.settings) === before) return;
    await loadContexts(true);
    // only what changed is drawn again: the trail, the hints, the badge (never the table under the cursor)
    if (S.ctx && !S.contexts.some((c) => c.name === S.ctx)) {
      if (S.contexts[0]) useContext(S.contexts[0].name);
    } else {
      drawTrail();
      drawHints();
      drawBar();
    }
    for (const t of S.tabs) startBadge(t);
  });
  atf.on('shown', () => requestAnimationFrame(focusView));

  // ---------------------------------------------------------------- start
  (async () => {
    S.settings = await atf.settings().catch(() => ({}));
    S.kept = (await atf.fetch('state').catch(() => ({ state: {} }))).state || {};
    await loadContexts();
    if (S.ctxError && !S.contexts.length) {
      main.replaceChildren(el('div', { class: 'k8-empty err' }, S.ctxError));
      drawTrail();
      return;
    }
    // the one asked for (a window of its own, the search), else the last one used, else the kubeconfig's current one, else the first
    const has = (n) => n && S.contexts.some((c) => c.name === n);
    const first = [solo, pending?.ctx, S.kept.tab, S.kept.ctx, S.current].find(has) || S.contexts[0].name;
    // the tabs left open (not in a window of its own); each opens (signs in) once shown
    const names = solo ? [] : (S.kept.tabs || []).filter(has);
    S.tabs = [...new Set([...names, first])].map(newTabOf);
    S.ti = tabOf(first);
    load(S.ti);
    drawTabs();
    const p = pending;
    pending = null;
    await useContext(first, p ? { kind: p.kind, ns: p.ns, open: p.name ? p : null } : {});
  })();
  opener = (what) => openNamed(what);

  return {
    unmount() {
      park();
      for (const t of S.tabs) {
        t.badge.gen++;
        while (t.stack.length) leave(t.stack.pop());
      }
      opener = null;
      root.remove();
    },
  };
}
