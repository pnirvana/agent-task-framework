// ATF web UI (docs/webui-design.md §4.5): a cockpit for agent work, every open plan at
// once. Needs you (what waits for you, your tasks) · In flight (per plan: where it
// stands, its coordinator, each task being worked on with its steps and its live run) ·
// the inspector over In flight for details (a task, a plan, a run, a file, a diff) · the
// coordinators' and agents' terminals across the bottom. Everything is grouped by plan:
// task ids are per plan. Plain ES modules, no build step.
//
// Data: /api/overview (projects, open plans with their state, what needs you, live
// glances, health, agents), loaded again when /api/stream says something changed. Writes:
// /api/action as the human, /api/coordinator.
import { $, h, ago, first, mdPlain, store, toast, api, q, menu, closeMenu, pressing, afterPress, docName } from './util.js';
import { createTerms } from './terms.js';
import { createDrawer } from './drawer.js';
import { initPages, renderTab, compose, STATUS_ICON, runGlyph, runClass } from './pages.js';
import { initSettings, settingsPage, SCOPE_TABS } from './settings.js';
import { initNewPlan, newPlanPage } from './newplan.js';
import { markNav, navKey, enterList, leaveList } from './nav.js';
import { createWorkspaces } from './workspaces.js';
import { setVi } from './vi.js';
import { parseKey, keyMatches } from './keys.js';
import { renderMarkdown, codeBlock, langOf, diffBlock, prose } from './viewer.js';

// ---------------------------------------------------------------- what the board says
const NEED = {
  prompt: ['!', 'waits at a prompt in its terminal'],
  permission: ['⧖', 'asks whether it may run something'],
  approval: ['⧖', 'a command waits for your approval'],
  orphan: ['⚠', 'no agent runs it'],
  'no-coordinator': ['⚠', 'no coordinator runs this plan'],
  coordinator: ['?', 'the coordinator waits for you'],
  'your-review': ['◎', 'for you to review'],
  question: ['⊘', 'a question for you'],
  'coordinator-question': ['?', 'your coordinator asks you'],
  'plan-question': ['?', 'a plan question for you'],
  taken: ['⇄', 'taken over by someone else'],
  'team-task': ['□', 'a task for the team: a person’s to do, nobody’s yet'],
  conflict: ['⇄', 'changed by two people at once, out of sync'],
  held: ['⚠', 'not shared with the team: it may hold a secret'],
  'plan-reply': ['↩', 'the coordinator answered you'],
  failed: ['✗', 'failed'],
  review: ['◎', 'for the coordinator to review'],
  stale: ['◌', 'its agent is idle, the task still in progress'],
  finished: ['●', 'all tasks finished: more work, or close the plan?'],
  'your-task': ['☐', 'your task'],
};
const RANK = Object.fromEntries(Object.keys(NEED).map((k, i) => [k, i]));
const QUEUED = { permission: 'asks the coordinator for permission', review: 'waits for the coordinator’s review', question: 'a question for the coordinator', failed: 'failed: for the coordinator', stale: 'its agent idles', 'coordinator-question': 'a question for the coordinator' };
const STEP = { done: '✓', in_progress: '▶', failed: '✗', skipped: '–', todo: '○' };

// ---------------------------------------------------------------- state
const S = {
  ov: null,
  closed: new Map(), // key -> planView of a closed plan
  briefs: new Map(),
  changes: new Map(),
  liveLists: new Map(),
  tasks: new Map(), // tasks in full, for their pages (see taskFull)
  logs: new Map(),
  plansFolded: new Set(store.get('plansFolded', [])),
  pausedOpen: store.get('pausedOpen', false), // the "Paused plans" list unfolded (kept)
  todoFold: store.get('todoFold', {}),
  groupFold: store.get('groupFold', {}), // Tasks (the whole plan, V): a person's group folded ("<plan key>|<who>": true; this browser) // Your tasks: a plan's folded ("<plan key>": true; this browser)
  taskFold: store.get('taskFold', {}), // a task with parts folded or unfolded by you: {"<plan key>#T3": 'folded' | 'open'} (this browser)
  doneOpen: new Set(), // runs of finished tasks unfolded ("<plan key>#<first id>"), until a reload
  hidden: new Set(store.get('hiddenPlans', [])), // plans you hid from your lists (this browser; nobody else's)
  muted: new Set(store.get('mutedPlans', [])), // shared plans you muted (this browser): off Needs you and notifications, but what is addressed to you by name
  hiddenOpen: store.get('hiddenOpen', false), // the "Hidden plans" list unfolded (kept)
  closedOpen: store.get('closedOpen', false), // the "Closed plans" list unfolded (kept)
  awayOpen: store.get('awayOpen', true), // the "Put away" list unfolded (kept)
  away: new Map(), // plan key -> what putting it away would do (shown on its page until done or cancelled)
  leave: new Map(), // plan key -> what leaving it would do, and who takes what is yours (its page, until done or cancelled)
  pane: store.get('pane', null), // the terminal shown: a session, `ph#<plan>` (no coordinator) or null
  compose: null, // the inline composer in Needs you: {nkey, action, p, task, label, button, optional}
  drafts: new Map(),
  busy: false,
  pending: new Map(), // an item's action on its way: nkey -> the button's label (its buttons wait)
  told: new Map(), // orphans the coordinator was told about: nkey -> when (once is enough)
};
/**
 * Focus: one plan only (its id in the URL, ?focus=<plan>: a browser tab per plan). Needs you,
 * Your tasks, In flight, Plans and the terminals show that plan; the top bar still counts
 * what needs you in the others, so nothing waits unseen.
 */
// (?focus=<plan>/<task>: one task you coordinate in it, its card alone, as a plan of its own)
[S.focus = null, S.focusTask = null] = (new URLSearchParams(location.search).get('focus') || '').split('/').map((x) => x || null);
const inFocus = (p) => !S.focus || p.id === S.focus;
function setFocus(p, tid = null) {
  S.focus = p ? p.id : null;
  S.focusTask = p ? tid : null;
  const u = new URL(location.href);
  p ? u.searchParams.set('focus', tid ? `${p.id}/${tid}` : p.id) : u.searchParams.delete('focus');
  history.replaceState(history.state, '', u);
  render();
}
/**
 * The lens: how much of each plan shows. Mine (the default): what needs you. Whole plan:
 * everything open on it, by whom it waits for (you, each other person, nobody yet, the
 * coordinator): others' items to read, nobody's questions to take up. ?lens=plan keeps a
 * browser tab on it; V switches.
 */
S.lens = new URLSearchParams(location.search).get('lens') === 'plan' ? 'plan' : 'mine';
/** Team mode (src/team.mjs): off, the cockpit is one person's: no lens, no sharing, no "who you are". */
const teamOn = () => !!S.ov?.team;
function setLens(l = S.lens === 'plan' ? 'mine' : 'plan') {
  if (!teamOn()) l = 'mine';
  S.lens = l;
  const u = new URL(location.href);
  l === 'plan' ? u.searchParams.set('lens', 'plan') : u.searchParams.delete('lens');
  history.replaceState(history.state, '', u);
  render();
}
/**
 * Themes: one file each (themes/<id>.css: the colours as CSS variables, the terminals'
 * included). The choice is this browser's (localStorage; theme-boot.js sets it before the
 * page paints). bg / fg / accent: the swatch in the list.
 */
const THEMES = [
  { id: 'macchiato', name: 'Catppuccin Macchiato', group: 'Catppuccin', bg: '#24273a', fg: '#cad3f5', accent: '#c6a0f6' },
  { id: 'mocha', name: 'Catppuccin Mocha', group: 'Catppuccin', bg: '#1e1e2e', fg: '#cdd6f4', accent: '#cba6f7' },
  { id: 'frappe', name: 'Catppuccin Frappé', group: 'Catppuccin', bg: '#303446', fg: '#c6d0f5', accent: '#ca9ee6' },
  { id: 'latte', name: 'Catppuccin Latte', group: 'Catppuccin', bg: '#eff1f5', fg: '#4c4f69', accent: '#8839ef', light: true },
  { id: 'intellij-dark', name: 'IntelliJ Dark (New UI)', group: 'IntelliJ IDEA', bg: '#1e1f22', fg: '#dfe1e5', accent: '#548af7' },
  { id: 'intellij-light', name: 'IntelliJ Light (New UI)', group: 'IntelliJ IDEA', bg: '#ffffff', fg: '#1f2024', accent: '#3574f0', light: true },
  { id: 'darcula', name: 'Darcula', group: 'IntelliJ IDEA', bg: '#2b2b2b', fg: '#bbbbbb', accent: '#4a88c7' },
  { id: 'intellij-classic', name: 'IntelliJ Light (classic)', group: 'IntelliJ IDEA', bg: '#ffffff', fg: '#080808', accent: '#2675bf', light: true },
  { id: 'dracula', name: 'Dracula', group: 'Popular', bg: '#282a36', fg: '#f8f8f2', accent: '#bd93f9' },
  { id: 'one-dark', name: 'One Dark', group: 'Popular', bg: '#282c34', fg: '#abb2bf', accent: '#61afef' },
  { id: 'nord', name: 'Nord', group: 'Popular', bg: '#2e3440', fg: '#eceff4', accent: '#88c0d0' },
  { id: 'gruvbox-dark', name: 'Gruvbox Dark', group: 'Popular', bg: '#282828', fg: '#ebdbb2', accent: '#fe8019' },
  { id: 'solarized-dark', name: 'Solarized Dark', group: 'Popular', bg: '#002b36', fg: '#93a1a1', accent: '#268bd2' },
  { id: 'solarized-light', name: 'Solarized Light', group: 'Popular', bg: '#fdf6e3', fg: '#073642', accent: '#268bd2', light: true },
];
/** The theme: yours ([web] theme in your settings; atf-web serves the page with it). */
const themeNow = () => $('#theme').dataset.default || 'macchiato';
/** Show theme `id` (it was saved: Settings › Yours, or the search's Theme: …). */
/**
 * The browser follows the theme: the title bar of atf installed as an app (theme-color: the
 * top bar's colour), and Chrome's own controls light or dark (color-scheme: from how bright
 * the theme's background is).
 */
function syncBrowserTheme() {
  const top = getComputedStyle($('#top')).backgroundColor;
  if (top) $('#theme-color')?.setAttribute('content', top);
  const bg = getComputedStyle(document.body).backgroundColor.match(/\d+(\.\d+)?/g)?.map(Number) ?? [0, 0, 0];
  const dark = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255 < 0.5;
  $('#color-scheme')?.setAttribute('content', dark ? 'dark' : 'light');
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}
if (document.readyState === 'complete') syncBrowserTheme();
else addEventListener('load', syncBrowserTheme);
/** The theme in use, for workspaces (atf.theme()): its id and whether it is dark. */
const themeInfo = () => ({ id: themeNow(), dark: document.documentElement.style.colorScheme !== 'light' });
const wsThemeFns = []; // {ws, fn}: atf.on('theme', fn)
function applyTheme(id) {
  const link = $('#theme');
  link.dataset.default = id;
  if (link.getAttribute('href') === `themes/${id}.css`) return;
  const tellWorkspaces = () => { for (const { ws: n, fn } of wsThemeFns) try { fn(themeInfo()); } catch (e) { console.warn(`atf: workspace ${n} failed on theme`, e); } };
  link.onload = () => (terms.retheme(), render(), drawer.refresh(), peek.refresh(), syncBrowserTheme(), tellWorkspaces());
  link.href = `themes/${id}.css`;
}
/** The search's "Theme: …": the setting saved (Settings › Yours › Theme), and shown at once. */
async function saveTheme(id) {
  const r = await api('settings', { scope: 'user', changes: [{ path: ['web', 'theme'], value: id }] }).catch((e) => ({ error: e.message }));
  if (r.error) return toast(r.error, true);
  applyTheme(id);
  drawer.refresh((v) => v.kind === 'settings' && v.scope === 'user' && ((v.rt.data = r), (v.rt.stale = true)));
}
const swatch = (t) => h('span', { class: 'swatch', style: `background:${t.bg};color:${t.fg};box-shadow: inset -6px 0 0 ${t.accent}` }, 'Aa');
/**
 * This browser's look (Settings › This browser): the terminals' font size and weight, the
 * herdr panes' scale, as CSS variables (theme-boot.js sets them before the page paints).
 */
const LOOK = { fontSize: 13, fontWeight: 200, mirrorScale: 1, gpu: true, pointerX: 0 };
const look = () => ({ ...LOOK, ...store.get('look', {}) });
function setLook(l) {
  store.set('look', l);
  const r = document.documentElement.style;
  r.setProperty('--term-font-size', String(l.fontSize));
  r.setProperty('--term-font-weight', String(l.fontWeight));
  r.setProperty('--term-mirror-scale', String(l.mirrorScale));
  terms.refont();
}
/**
 * The selection check (a drag that starts a cell off): a box over the terminal with its
 * measures, then, after a drag in it, the cell pressed and the cell the selection starts at.
 */
function checkSelection() {
  document.getElementById('selcheck')?.remove();
  const f = (x, d = 2) => (typeof x === 'number' ? x.toFixed(d) : String(x ?? '–'));
  const box = h('div', { id: 'selcheck', class: 'selcheck' });
  const lines = h('div', {});
  box.append(h('button', { class: 'icon close', title: 'close', onclick: () => (terms.watchKeys(null), box.remove()) }, '×'), h('b', {}, 'Terminal selection check'), lines);
  // aiming outside the terminal: is the pointer itself off? (a remote desktop may shift it)
  const aim = h('div', { class: 'aim', title: 'click exactly on the line' }, h('span', { class: 'mark' }));
  const aimOut = h('div', { class: 'meta' }, 'Aiming: click exactly on the thin line above, three times.');
  const shots = []; // how far each click landed from the line (px): three, averaged
  aim.addEventListener('mousedown', (e) => {
    const r = aim.querySelector('.mark').getBoundingClientRect();
    shots.push(e.clientX - (r.left + r.width / 2));
    const side = (d) => `${Math.abs(d).toFixed(1)} px ${d < 0 ? 'left' : 'right'}`;
    if (shots.length < 3) return (aimOut.textContent = `Aiming: click ${shots.length} landed ${side(shots.at(-1))} of the line; ${3 - shots.length} more.`);
    const dx = shots.slice(-3).reduce((a, b) => a + b, 0) / 3;
    const fix = Math.round(-dx * 10) / 10;
    aimOut.replaceChildren(
      `Aiming: ${shots.slice(-3).map(side).join(', ')} → on average ${side(dx)} of the line (pixel ratio ${f(devicePixelRatio)}). `,
      Math.abs(dx) >= 2
        ? h('button', { class: 'btn', title: 'Settings › This browser › Pointer offset (terminals opened after it)', onclick: () => (setLook({ ...look(), pointerX: fix }), toast(`the terminals now correct the pointer by ${fix} px (this browser; reload for terminals already open)`)) }, `Correct by ${fix > 0 ? '+' : ''}${fix} px in the terminals`)
        : 'On target: the pointer is not off.',
    );
    shots.length = 0; // three more for a new measure
  });
  const m = terms.measure((r) =>
    lines.append(
      h('div', {}, `pressed in cell ${f(r.pressedCell)} → selection starts at cell ${r.startCell ?? '–'}`),
      h('div', { class: 'mono' }, 'there: ', r.around.map((x) => h('span', { class: x.cell === Math.floor(r.pressedCell) ? 'hit' : '' }, `${x.cell} '${x.ch}'  `))),
      h('div', { class: 'meta' }, r.startCell == null ? 'no selection' : r.startCell === Math.floor(r.pressedCell) ? 'the cell pressed: right' : r.startCell === Math.floor(r.pressedCell) + 1 ? 'the next cell (pressed in its right half: as intended)' : `off by ${r.startCell - Math.floor(r.pressedCell)} cell(s)`),
    ),
  );
  if (!m) return toast('show a terminal first (the panel at the bottom)', true);
  // keys: what arrives when Ctrl+C / Ctrl+V (⌘C / ⌘V) is pressed in a terminal
  const keysOut = h('div', { class: 'meta' }, 'Keys: select some text in the terminal, press Ctrl+C (⌘C on a Mac), then Ctrl+V (⌘V).');
  const seen = [];
  terms.watchKeys((k) => {
    seen.push(k);
    const mods = (x) => [x.ctrl && 'Ctrl', x.alt && 'Alt', x.altGr && 'AltGr', x.shift && 'Shift', x.meta && 'Meta'].filter(Boolean).join('+');
    keysOut.replaceChildren(
      'Keys: ',
      ...seen.slice(-4).map((x) => h('div', { class: 'mono' }, `${mods(x)} key '${x.key}' code ${x.code}${x.selection ? ' (text selected)' : ''} → ${x.copy ? 'copy' : x.paste ? 'paste' : 'not copy or paste (to the program)'}`)),
    );
  });
  lines.append(
    h('div', {}, `drawn by: ${m.renderer} · pixel ratio ${f(m.dpr)} · font ${m.fontSize}px`),
    h('div', {}, `letter width ${f(m.charW)} px · cell width ${f(m.cellW)} px · padding ${f(m.pad, 0)} px · ${m.cols} columns`),
    h('div', { class: 'meta' }, 'Now drag over a word in this terminal, starting on its first letter.'),
    aim,
    aimOut,
    keysOut,
  );
  document.body.append(box);
}
/**
 * The layout as it comes (a reload): the panels' sizes and what is hidden, the terminal's
 * height, the details' width, what is folded or slid in, and what workspaces keep of theirs
 * (atf.layout.<workspace>.*). Not reset: the theme and the terminals' look, what is open
 * (the details, the tabs of Files), notifications.
 */
const LAYOUT_KEYS = ['sizes', 'panels', 'dwide', 'terms', 'termsMax', 'plansFolded', 'pausedOpen', 'closedOpen', 'needsOpen', 'plansPanel'];
function resetLayout() {
  if (!confirm('Back to the layout as it comes? The sizes of the panels and the terminal, what is hidden, folded or slid in (every workspace). Your theme and what is open stay.')) return;
  for (const k of LAYOUT_KEYS) localStorage.removeItem(`atf.${k}`);
  for (const k of Object.keys(localStorage)) if (k.startsWith('atf.layout.')) localStorage.removeItem(k);
  location.reload();
}
/** New plan (in the details): where it goes, how it starts. */
function openNewPlan(how = null, join = null) {
  drawer.open({ key: 'newplan', kind: 'newplan', ...(how ? { how } : {}), ...(join ? { join } : {}) });
  // open already (what you typed kept): the start asked for, chosen; an invite's plan picked
  const v = drawer.current();
  if (v?.kind !== 'newplan') return;
  if (join) v.join = join;
  if (v.rt?.f && ((how && v.rt.f.how !== how) || (join && v.rt.f.join !== join))) {
    if (how) v.rt.f.how = how;
    if (join) v.rt.f.join = join;
    v.rt.stale = true;
    drawer.refresh((x) => x.key === v.key);
  }
}
// ---------------------------------------------------------------- invites
// The shared plans you are invited to (src/invite.mjs, GET /api/invites): asked of the team's
// server once a minute (the server keeps it a minute too), in Needs you above the plans;
// Not now hides one here (until it is asked again: a new invite).
S.invites = [];
S.notNowInvites = new Set(store.get('notNowInvites', []));
const inviteKey = (x) => `${x.plan}@${x.at}`;
const invitesShown = () => (teamOn() ? S.invites.filter((x) => !S.notNowInvites.has(inviteKey(x))) : []);
async function loadInvites(fresh = false) {
  if (!teamOn()) return;
  const r = await api(`invites${fresh ? '?fresh=1' : ''}`).catch(() => null);
  if (!r) return;
  const before = JSON.stringify(S.invites);
  S.invites = r.invites ?? [];
  if (JSON.stringify(S.invites) !== before) (renderNeeds(), renderRail(), renderSummary());
}
setInterval(() => loadInvites(), 60_000);
setTimeout(() => loadInvites(), 1500);
function notNowInvite(x) {
  S.notNowInvites.add(inviteKey(x));
  store.set('notNowInvites', [...S.notNowInvites].slice(-50));
  renderNeeds();
  renderRail();
  renderSummary();
}
/** Needs you, above the plans: "Lea invites you to join Late fees", Join… / Not now. */
function invitesSection() {
  const xs = invitesShown();
  if (!xs.length) return null;
  return h('section', { class: 'pgrp invites' },
    h('div', { class: 'grp-h' }, h('span', { class: 'tt' }, 'Invited'), h('span', { class: 'n c-red' }, String(xs.length))),
    h('div', { class: 'grp-body' }, xs.map((x) =>
      h('div', { class: 'invite-card' },
        h('div', {}, h('b', {}, x.by ? (x.by.split('@')[0]) : 'Someone'), ' invites you to join ', h('b', {}, x.title), h('span', { class: 'dim' }, ` · ${ago(x.at)} ago`)),
        x.note ? h('div', { class: 'dim' }, `“${x.note}”`) : '',
        h('div', { class: 'acts' },
          h('button', { class: 'btn primary', onclick: () => openNewPlan('join', x.plan) }, 'Join…'),
          h('button', { class: 'btn', title: 'hide it here (it shows again if you are invited again)', onclick: () => notNowInvite(x) }, 'Not now'))))));
}
/**
 * Who `id` is, as you read it: `human` is the writer's person (docs/team-plans.md): you, or
 * on a shared plan someone else's (`person`); an email: you, or their name.
 */
function whoOf(p, id, person = null) {
  const tm = p?.team ?? {};
  const name = (e) => (e && e !== tm.me ? tm.names?.[e] ?? String(e).split('@')[0] : 'you');
  if (id === (S.ov?.human ?? 'human')) return person ? name(person) : 'you';
  if (typeof id === 'string' && id.includes('@')) return name(id);
  // a coordinator or agent of another person (a shared plan): with their name (hannibal · lea)
  const theirs = person ?? tm.persons?.[id];
  if (id && theirs && tm.me && theirs !== tm.me && Object.keys(tm.names ?? {}).length > 1) return `${id} · ${name(theirs)}`;
  return id;
}
/** Asking to share: the plan page, its Share card open (sharing is not undone: said there first). */
let shareAsked = null;
function askShare(p) {
  shareAsked = p.key;
  openPlan(p);
  refreshTab({ key: `plan#${p.key}` });
}
/** Share a private plan with the team (as `atf plan share`). */
async function sharePlan(p) {
  shareAsked = null;
  toast('sharing…');
  try {
    const r = await api('share', { root: p.root, plan: p.id });
    if (!r.ok) return toast(r.message || 'it did not work', true);
    toast(`shared: ${r.pushed} events pushed${r.copied?.length ? `, ${r.copied.length} documents copied into its folder` : ''}${r.missing?.length ? ` (not found: ${r.missing.join(', ')})` : ''}`);
    await freshLoad();
  } catch (e) {
    toast(e.message, true);
  }
}
/** Settings (in the details): `scope` browser | user | herdr | project (`root`: the project's). */
function openSettings(scope = 'user', root = null) {
  if (scope === 'project' && !root) root = currentPlan()?.root ?? projects()[0]?.root ?? null;
  const cur = drawer.current();
  drawer.open({ key: `settings#${scope}${root ? `#${root}` : ''}`, kind: 'settings', scope, root }, { replace: cur?.kind === 'settings' });
}
/** The plan focused, in a browser tab of its own (a window: `win`, e.g. for a second screen). */
function planInTab(p, win = false) {
  const u = new URL(location.pathname, location.origin);
  u.searchParams.set('focus', p.id);
  if (win) return void window.open(u, `atf-${p.id}`, 'popup,width=1400,height=900');
  // a tab: a link's click (window.open with any features opens a window in Safari)
  h('a', { href: u.href, target: '_blank', rel: 'noopener' }).click();
}
/**
 * F: the focus menu, one key for all of it: F again (or Enter) focuses here / shows all
 * plans again, T a new tab, W a new window; Esc cancels. `p`: the plan (default: the one
 * you are at); `anchor`: the element it opens at (default: the top bar's summary).
 */
function focusMenu(p = currentPlan(), anchor = null) {
  if (!p) return toast('no open plan', true);
  closeMenu();
  const focused = S.focus === p.id;
  const items = [
    { key: 'F', label: focused ? 'Show all plans again' : 'Focus here: only this plan shows', run: () => setFocus(focused ? null : p) },
    { key: 't', label: 'In a new browser tab, focused', run: () => planInTab(p) },
    { key: 'w', label: 'In a new window, focused (a second screen)', run: () => planInTab(p, true) },
    ...(teamOn() && p.team && !p.team.shared && p.open ? [{ key: 's', label: 'Share with your team…', run: () => askShare(p) }] : []),
    ...(p.open ? [{ key: 'h', label: S.hidden.has(p.key) ? 'Show in my lists again' : 'Hide from my lists (yours only)', run: () => setHidden(p, !S.hidden.has(p.key)) }] : []),
    ...(p.open && p.team?.shared ? [{ key: 'u', label: S.muted.has(p.key) ? 'Unmute' : 'Mute (yours only)', run: () => setMuted(p, !S.muted.has(p.key)) }] : []),
  ];
  const done = () => (closeMenu(), document.removeEventListener('keydown', onKey, true), removeEventListener('pointerdown', onAway, true));
  const onKey = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const it = e.key === 'Enter' ? items[0] : items.find((x) => x.key.toLowerCase() === e.key.toLowerCase());
    if (e.key === 'Escape' || it) e.preventDefault(), e.stopPropagation(), done();
    if (it) it.run();
  };
  const onAway = (e) => !e.target.closest?.('.fmenu') && done();
  const m = h(
    'div',
    { class: 'menu fmenu', role: 'menu', style: `--pc:${colourOf(p)}` },
    h('div', { class: 'fh' }, h('span', { class: 'mk' }), planTitle(p)),
    items.map((it) => h('button', { role: 'menuitem', onclick: () => (done(), it.run()) }, h('kbd', {}, it.key), it.label)),
    h('div', { class: 'ff' }, 'Esc cancel'),
  );
  document.body.append(m);
  const r = (anchor ?? $('#summary')).getBoundingClientRect();
  const w = m.getBoundingClientRect().width;
  m.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  m.style.top = `${r.bottom + 6}px`;
  document.addEventListener('keydown', onKey, true);
  setTimeout(() => addEventListener('pointerdown', onAway, true), 0);
}
const projects = () => S.ov?.projects ?? [];
const allPlans = () => projects().flatMap((pr) => pr.plans.map((p) => ({ ...p, project: pr })));
const openPlans = () => allPlans().filter((p) => p.open);
function planByKey(key) {
  const p = allPlans().find((x) => x.key === key);
  if (p && !p.open && S.closed.has(key)) {
    const c = S.closed.get(key);
    // put away (src/away.mjs): looked at as it was, read-only: not open, nothing of it needs you
    return p.away ? { ...c, project: p.project, away: p.away, open: false, attention: { mine: [], queued: [], todos: [], others: [] } } : { ...c, project: p.project };
  }
  return p ?? null;
}
const planTitle = (p) => p?.st?.title ?? p?.summary?.title ?? p?.id ?? '';
/**
 * A closed plan in full (the overview has its summary only): loaded once, again only when it
 * changed (its summary's updated_at); the copy there is shown meanwhile (no flicker).
 */
async function loadClosed(p) {
  const at = p.summary?.updated_at ?? '';
  if ((S.closed.has(p.key) && S.closed.get(p.key).__at === at) || S.closed.has(`loading#${p.key}`)) return;
  S.closed.set(`loading#${p.key}`, true);
  try {
    S.closed.set(p.key, { ...(await api(`plan?${q({ root: p.root, plan: p.id })}`)), __at: at });
    drawer.refresh();
  } catch (e) {
    toast(e.message, true);
  } finally {
    S.closed.delete(`loading#${p.key}`);
  }
}

/** A plan's colour: a second hint beside its name (muted, from a few in rotation). */
const COLOURS = ['blue', 'mauve', 'teal', 'peach', 'flamingo', 'sapphire', 'green', 'yellow'];
function colourOf(p) {
  let x = 0;
  for (const ch of p.key) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  return `color-mix(in srgb, var(--${COLOURS[x % COLOURS.length]}) 70%, transparent)`;
}

/** The open plans in the cockpit's order: those that need you, then those at work, then the quiet ones. */
const paused = (p) => p.st?.status === 'paused';
/** Every task finished, none in review (src/core.mjs allFinished): Close plan is its main action. */
const allFinished = (st) => {
  const leaves = st.order.filter((id) => !st.tasks[id].children.length);
  return st.status === 'active' && leaves.length > 0 && leaves.every((id) => ['done', 'failed', 'cancelled'].includes(st.tasks[id].status)) && !st.order.some((id) => st.tasks[id].status === 'review');
};
/** Hidden by you (◎ menu, its header's hide, ⌘K): out of Plans, In flight, Your tasks; Needs you still shows it. */
const hiddenPlan = (p) => S.hidden.has(p.key) && S.focus !== p.id;
/**
 * Muted (docs/team-plans.md, Leaving, putting away, disk): a shared plan off your Needs you
 * and notifications, but what is addressed to you by name (a question or a permission for
 * you, a review of yours, a conflict of yours). Nothing is removed; yours only (this browser).
 */
const muted = (p) => S.muted.has(p.key);
/** A line icon (16×16, the current colour) from its paths: the header's bell, eye. */
function lineIcon(...paths) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '13', height: '13', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  for (const d of paths) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
const BELL = ['M3.5 11.5h9l-1.25-1.75V7a3.25 3.25 0 0 0-6.5 0v2.75z', 'M6.75 13.25a1.4 1.4 0 0 0 2.5 0'];
const SLASH = 'M2.5 2.5l11 11';
const EYE = ['M1.5 8s2.4-4.25 6.5-4.25S14.5 8 14.5 8s-2.4 4.25-6.5 4.25S1.5 8 1.5 8z', 'M8 9.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5z'];
/** 🔔 on a shared plan's header: mute (shown on hover); muted: the bell crossed out, always, a click unmutes. */
function muteButton(p) {
  if (!p.team?.shared || !p.open) return '';
  const on = muted(p);
  return h('button', {
    class: `icon muteb${on ? ' on' : ''}`,
    title: on ? 'muted (yours only): off your Needs you and notifications, but what is addressed to you by name · click: unmute' : 'mute this plan (yours only): off your Needs you and notifications, but what is addressed to you by name',
    onclick: (e) => (e.stopPropagation(), setMuted(p, !on)),
  }, on ? lineIcon(...BELL, SLASH) : lineIcon(...BELL));
}
const byName = (it) => String(it.for ?? '').includes('@') || it.kind === 'your-review' || it.kind === 'conflict';
const mutedOut = (p, it) => muted(p) && !byName(it);
function setMuted(p, on) {
  on ? S.muted.add(p.key) : S.muted.delete(p.key);
  store.set('mutedPlans', [...S.muted]);
  toast(on ? `${planTitle(p)} muted: off Needs you and notifications, but what is addressed to you by name (yours only; others see nothing)` : `${planTitle(p)} unmuted`);
  render();
}
function setHidden(p, hide) {
  hide ? S.hidden.add(p.key) : S.hidden.delete(p.key);
  store.set('hiddenPlans', [...S.hidden]);
  toast(hide ? `${planTitle(p)} hidden: under Hidden plans, at the end of Plans (what needs you from it still shows)` : `${planTitle(p)} shows again`);
  render();
}
function planOrder({ withPaused = false, withHidden = false } = {}) {
  const rank = (p) => (actOf(p).length ? 0 : currentWork(p.st).length ? 1 : 2);
  // a paused plan is set aside: out of the lists, unless it is in focus (or asked for); a hidden one too
  return openPlans().filter((p) => inFocus(p) && (withPaused || S.focus === p.id || !paused(p)) && (withHidden || !hiddenPlan(p))).sort((a, b) => rank(a) - rank(b) || planTitle(a).localeCompare(planTitle(b)));
}

/** A subtask's parents, outermost first: its id alone says little, its parents' titles do. */
const parentsOf = (p, t) => (t?.path || []).map((id) => p.st.tasks[id]).filter(Boolean); // path: its ancestors
const parentPath = (p, t) => {
  const ps = parentsOf(p, t);
  return ps.length ? h('span', { class: 'path', title: ps.map((x) => `${x.id} ${x.title}`).join(' › ') }, ps.map((x) => `${x.title} › `)) : '';
};

// ---------------------------------------------------------------- cached reads
const refreshIf = (f) => (drawer.refresh(f), peek.refresh(f));
/**
 * Data of a plan's version (`last_seq`) fetched from the server, one entry per `base`: while
 * a newer version loads, the last one stays shown (no section disappearing for a moment
 * each time the plan changes). null until the first answer.
 */
function versioned(map, base, seq, url, onLoaded, onError = () => {}) {
  const e = map.get(base) ?? {};
  if (e.seq !== seq && e.loading !== seq) {
    map.set(base, { ...e, loading: seq });
    api(url)
      .then((r) => {
        const cur = map.get(base) ?? {};
        if (cur.seq == null || cur.seq <= seq) map.set(base, { ...cur, seq, value: r, loading: cur.loading === seq ? null : cur.loading });
        onLoaded();
      })
      .catch((err) => {
        const cur = map.get(base) ?? {};
        map.set(base, { ...cur, loading: cur.loading === seq ? null : cur.loading, seq: cur.seq ?? null });
        onError(err);
      });
  }
  return e.value ?? null;
}
function briefOf(p, task) {
  return versioned(S.briefs, `${p.key}#${task ?? ''}`, p.st.last_seq, `brief?${q({ root: p.root, plan: p.id, task })}`, () => refreshIf((v) => v.pk === p.key && v.task === task));
}
/**
 * A task with its long parts (history, notes, artifacts, the whole description), for its
 * page: the overview carries only what the panels show. The current state stays the
 * overview's (newer); until the full one arrives, the overview's alone.
 */
function taskFull(p, id) {
  const lite = p.st.tasks[id];
  if (!lite) return null;
  const full = versioned(S.tasks, `${p.key}#${id}`, p.st.last_seq, `task?${q({ root: p.root, plan: p.id, task: id })}`, () => refreshIf((v) => v.pk === p.key && v.task === id));
  return full ? { ...full, ...lite, description: full.description } : lite;
}
function changesOf(p) {
  return versioned(S.changes, p.key, p.st.last_seq, `changes?${q({ root: p.root, plan: p.id })}`, () => refreshIf((v) => v.pk === p.key), (e) => toast(e.message, true));
}
function liveListOf(p, task) {
  const key = `${p.key}#${task}`;
  const c = S.liveLists.get(key);
  const t = p.st.tasks[task];
  const worth = t && !t.children.length && (t.status !== 'todo' || (t.artifacts_total ?? t.artifacts?.length ?? 0));
  if (worth && (!c || (Date.now() - c.at > 4000 && !c.loading))) {
    S.liveLists.set(key, { runs: [], ...(c || {}), loading: true, at: c?.at ?? 0 });
    api(`live?${q({ root: p.root, plan: p.id, task })}`)
      .then((r) => (S.liveLists.set(key, { ...r, at: Date.now() }), refreshIf((v) => v.pk === p.key && v.task === task && v.kind === 'task')))
      .catch(() => S.liveLists.set(key, { runs: [], ...(S.liveLists.get(key) || {}), loading: false, at: Date.now() }));
  }
  return c;
}

// ---------------------------------------------------------------- loading, live updates
let loading = null;
let again = false;
/** A load that starts after now (one in flight may predate what just changed). */
async function freshLoad() {
  await (loading ?? Promise.resolve()).catch(() => {});
  await load();
}
/**
 * Load the overview. `plans`: the keys of the plans that changed (from the stream): only
 * those come again, the others are kept. Without it (start, sessions changed, every half
 * minute: what depends on time), all of them.
 */
let pending = { all: false, plans: new Set() };
async function load(plans = null) {
  if (plans) plans.forEach((k) => pending.plans.add(k));
  else pending.all = true;
  if (loading) return (again = true), loading;
  loading = (async () => {
    try {
      const want = pending;
      pending = { all: false, plans: new Set() };
      const partial = S.ov && !want.all;
      const prev = new Map(allPlans().map((p) => [p.key, p]));
      // each plan with the version the page has: the server sends the tasks changed since
      const only = [...want.plans].map((k) => (prev.get(k)?.st ? `${k}\t${prev.get(k).st.last_seq}` : k)).join('\n') || '\n';
      const ov = await api(partial ? `overview?${q({ only })}` : 'overview');
      let missing = false;
      for (const pr of ov.projects)
        pr.plans = pr.plans.map((p) => {
          // unchanged, but its backup said again (it changes without the log: src/backup.mjs)
          if (p.same) return prev.has(p.key) ? { ...prev.get(p.key), backup: p.backup } : ((missing = true), p);
          if (p.delta == null) return p;
          // the changed tasks, onto the version the page has
          const old = prev.get(p.key);
          if (!old?.st || old.st.last_seq !== p.delta) return (missing = true), old ?? p;
          const tasks = { ...old.st.tasks, ...p.st.tasks };
          for (const tid of p.removed) delete tasks[tid];
          return { ...p, st: { ...p.st, tasks } };
        });
      if (missing) (pending.all = true), (again = true); // a plan the page lacked or had another version of
      S.ov = ov;
      const v = drawer.current();
      const p = v && allPlans().find((x) => x.key === v.pk);
      if (p && !p.open) loadClosed(p); // again only if it changed
      render();
    } catch (e) {
      toast(`could not load: ${e.message}`, true);
    } finally {
      loading = null;
      if (again) (again = false), load(pending.all ? null : [...pending.plans]);
    }
  })();
  return loading;
}
setInterval(() => load(), 30_000); // what depends on time (ages, an orphan after 10 minutes)
/**
 * atf-web restarted with changes to the page (its version, sent on connecting, is not the one
 * this page started on): a notice in the top of the page, a click reloads (never by itself: you
 * reload when it suits you). Folds, panels, the lens and the open details come back (this
 * browser keeps them).
 */
let pageVersion = null;
function pageUpdated() {
  if ($('#updated')) return;
  document.body.append(h('button', { id: 'updated', class: 'updated', title: 'atf-web restarted with changes to this page: reload it (what you are typing is not kept)', onclick: () => location.reload() }, 'atf-web was updated · reload'));
}
function stream() {
  const es = new EventSource('/api/stream');
  let t = null;
  let acc = { all: false, plans: new Set() };
  es.onmessage = (e) => {
    let m = {};
    try {
      m = JSON.parse(e.data);
    } catch {}
    if (m.version) {
      if (pageVersion && m.version !== pageVersion) pageUpdated();
      pageVersion ??= m.version;
      return;
    }
    if (m.sessions || !Array.isArray(m.plans)) acc.all = true;
    else m.plans.forEach((k) => acc.plans.add(k));
    clearTimeout(t);
    t = setTimeout(() => {
      const a = acc;
      acc = { all: false, plans: new Set() };
      load(a.all ? null : [...a.plans]);
    }, 150);
  };
  es.onopen = () => ($('#conn').classList.add('up'), load());
  es.onerror = () => $('#conn').classList.remove('up');
}

// ---------------------------------------------------------------- the inspector
const taskKinds = (v) => ['task', 'live'].includes(v.kind) || (v.kind === 'diff' && v.task && !v.file);
const planKinds = (v) => ['plan', 'planlog', 'planchanges'].includes(v.kind) || (v.kind === 'diff' && !v.task && !v.file);
// what is opened from inside Needs you's details (beside the slide-in) stays there
let fromPeek = false;
document.addEventListener('pointerdown', (e) => (fromPeek = !!e.target.closest?.('#needs-peek')), true);
const insp = () => (fromPeek && peek.isOpen() ? peek : drawer);
const openTask = (p, task, o = {}) => insp().open({ key: `task#${p.key}#${task}`, kind: 'task', pk: p.key, task }, { replace: o.replace ?? (taskKinds(insp().current() ?? {}) && insp().current()?.task === task) });
const openPlan = (p, kind = 'plan', o = {}) => insp().open({ key: `${kind}#${p.key}`, kind, pk: p.key }, { replace: o.replace ?? (planKinds(insp().current() ?? {}) && insp().current()?.pk === p.key) });
const openLive = (p, task, ref = null) => {
  const cur = insp().current();
  const v = insp().open({ key: `live#${p.key}#${task}`, kind: 'live', pk: p.key, task, ...(ref ? { ref } : {}) }, { replace: !!cur && taskKinds(cur) && cur.task === task && cur.pk === p.key });
  if (ref && v.ref !== ref) (v.ref = ref), (v.rt.item = null), insp().refresh();
  return v;
};
// a workspace's own page about a plan (or one of its tasks): `render(el)` draws it, again on each refresh;
// one page in place of another (stepping through rows with keys), not a step each
const openPage = (p, o) => insp().open({ key: `page#${p.key}#${o.id}`, kind: 'page', pk: p.key, task: o.task ?? null, title: o.title ?? '', render: o.render }, { replace: o.replace ?? insp().current()?.kind === 'page' });
// {find: {terms, line, text}}: shown at that place (a search's hit), its terms marked
let findN = 0;
const openFile = (p, path, o = {}) => insp().open({ key: `file#${p.root}#${path}`, kind: 'file', pk: p.key, path, find: o.find ? { ...o.find, n: ++findN } : null }, { replace: !!o.replace });
const openDiff = (p, task, file) => {
  const cur = insp().current();
  const tabbed = !file && cur && cur.pk === p.key && (task ? taskKinds(cur) && cur.task === task : planKinds(cur));
  return insp().open({ key: `diff#${p.key}#${task ?? ''}#${file ?? ''}`, kind: 'diff', pk: p.key, task: task ?? null, file: file ?? null }, { replace: !!tabbed });
};

/** The inspector's head for a view: where it is (plan › task) and its tabs. */
function headOf(v) {
  if (v.kind === 'newplan') return { crumbs: [{ label: 'New plan' }], tabs: [], tools: [] };
  if (v.kind === 'settings')
    return {
      crumbs: [{ label: 'Settings' }],
      tabs: SCOPE_TABS.map(([scope, label]) => ({ label, on: v.scope === scope, run: () => openSettings(scope, scope === 'project' ? v.root : null) })),
      tools: [],
    };
  const p = planByKey(v.pk);
  const crumbs = [{ label: planTitle(p) || 'plan', run: v.kind === 'plan' ? null : () => openPlan(p), tip: `the plan ${planTitle(p)}${p?.project?.name ? ` · ${p.project.name}` : ''}`, cls: 'pchip', after: sharedChip(p) }];
  const t = v.task ? p?.st?.tasks[v.task] : null;
  if (t) for (const x of parentsOf(p, t)) crumbs.push({ label: `${x.id} ${x.title}`, run: () => openTask(p, x.id) });
  if (v.task) crumbs.push({ label: `${v.task} ${t?.title ?? ''}`, run: v.kind === 'task' ? null : () => openTask(p, v.task) });
  if (v.kind === 'need') crumbs.push({ label: v.snap ? needTitle(v, v.snap, p) : 'Needs you' });
  if (v.kind === 'page' && v.title) crumbs.push({ label: v.title });
  if (v.kind === 'file') crumbs.push({ label: v.path });
  if (v.kind === 'diff' && v.file) crumbs.push({ label: v.file });
  if (v.kind === 'docvers') crumbs.push({ label: `${v.path} · versions` });
  if (crumbs.length > 1) crumbs[crumbs.length - 1].run = null;
  // a Needs-you item's tabs are its task's (or plan's) with the item first: they stay while
  // you go through them (the task's views remember the item, `via`), This item goes back to it
  const box = [drawer, peek].find((d) => d.get(v.key) === v) ?? drawer;
  const item = v.kind === 'need' ? v : v.via ? box.get(v.via) : null;
  const viaItem = (open) => () => asTabOf(item, open);
  let tabs = [];
  if (p?.st && (v.kind === 'need' ? t : taskKinds(v)))
    tabs = [
      { label: item ? 'Task' : 'Overview', on: v.kind === 'task', run: viaItem(() => openTask(p, t?.id ?? v.task)) },
      ...(t && !t.children.length ? [{ label: 'Live', on: v.kind === 'live', run: viaItem(() => openLive(p, t.id)) }] : []),
      { label: 'Changes', on: v.kind === 'diff', run: viaItem(() => openDiff(p, t?.id ?? v.task)) },
    ];
  else if (p?.st && (v.kind === 'need' || planKinds(v)))
    tabs = [
      { label: item ? 'Plan' : 'Overview', on: v.kind === 'plan', run: viaItem(() => openPlan(p, 'plan')) },
      { label: 'Log', on: v.kind === 'planlog', run: viaItem(() => openPlan(p, 'planlog')) },
      { label: 'Changes', on: v.kind === 'planchanges', run: viaItem(() => openPlan(p, 'planchanges')) },
      { label: 'Diff', on: v.kind === 'diff', run: viaItem(() => openDiff(p, null)) },
    ];
  if (v.kind === 'page' && p?.st && t)
    tabs = [
      { label: v.title || 'Page', on: true, run: () => {} },
      { label: 'Task', on: false, run: () => openTask(p, t.id, { replace: false }) },
      ...(!t.children.length ? [{ label: 'Live', on: false, run: () => openLive(p, t.id) }] : []),
      { label: 'Changes', on: false, run: () => openDiff(p, t.id) },
    ];
  if (item) tabs.unshift({ label: 'This item', on: v.kind === 'need', run: () => v.kind !== 'need' && box.toItem(item.key) });
  const agent = p && t ? agentOf(p, t.owner) : null;
  const tools = agent && agent.role !== 'coordinator' ? [h('button', { class: 'btn', title: 'its agent’s terminal (g)', onclick: () => showTerminal(agent.handle, true) }, h('span', { class: `dot ${agent.status}` }), ` ${agent.name}`)] : [];
  // the other tabs of a task or plan (live, changes, log): ask from here (m); its overview has it among its actions
  if (p?.st && p.open && (taskKinds(v) || planKinds(v)) && !['task', 'plan'].includes(v.kind)) tools.unshift(h('button', { class: 'btn', title: 'ask the coordinator about what you look at here (m)', onclick: () => askFrom(p, v) }, 'Ask the coordinator'));
  // the plan (its task) in a workspace that shows plans (Plans: "opens": ["plan"]); the details
  // stay where that workspace docks them beside it, else they close (they would cover it)
  if (p?.st && (planKinds(v) || taskKinds(v) || v.kind === 'need'))
    for (const o of ws.openers('plan').filter((o) => o.name !== ws.current()))
      tools.unshift(h('button', { class: 'btn', title: `${v.task ? `${v.task} in its plan` : 'the plan'} in the ${o.title} workspace: its overview, timeline, lanes, documents`, onclick: () => Promise.resolve(o.fn(p.key, { task: v.task ?? null })).then(() => drawer.docked() || drawer.close()) }, `${o.icon || '▣'} In ${o.title}`));
  if (p?.st && p.open) {
    const c = coordState(p);
    tools.push(h('button', { class: `btn coord-btn${c.cls === 'blocked' ? ' waits' : ''}`, title: `${c.tip} (C)`, onclick: () => openCoordinator(p) }, h('span', { class: `dot ${c.cls}` }), c.ca ? ` Coordinator` : ' Coordinator…'));
  }
  let status = null;
  if (t) {
    const so = statusOf(p, t);
    status = h('span', { class: `dstat st-${so.cls}`, title: so.text }, h('span', { class: `adot ${so.cls}` }), so.text);
  }
  return { crumbs, tabs, tools, status, colour: p ? colourOf(p) : null };
}
function renderView(v, el) {
  if (v.kind === 'settings') return settingsPage(v, el);
  if (v.kind === 'newplan') return newPlanPage(v, el);
  const p = planByKey(v.pk);
  if (v.kind === 'need') return needPage(v, el);
  if (v.kind === 'page') {
    if (!v.render) return void el.replaceChildren(h('div', { class: 'empty' }, 'Open it again from its workspace.'));
    try {
      return void v.render(el);
    } catch (e) {
      return void el.replaceChildren(h('div', { class: 'empty' }, `This page failed: ${e.message}`));
    }
  }
  if ((v.kind === 'planlog' || v.kind === 'planchanges') && p?.st) {
    el.replaceChildren(h('div', { class: 'list' }, v.kind === 'planlog' ? logList(p) : changesList(p)));
    return;
  }
  renderTab(v, el);
}
// the details open beside the list they were opened from: a click in Plans, in Needs you /
// Your tasks (the left column) or In flight says which (⏎ in a list is a click too)
let clickedIn = null;
document.addEventListener('click', (e) => {
  const el = e.target.closest?.('#plans, #leftcol, #flight');
  clickedIn = { from: { plans: 'plans', leftcol: 'left', flight: 'right' }[el?.id], t: performance.now() };
}, true);
const openedFrom = () => (clickedIn && performance.now() - clickedIn.t < 1500 ? clickedIn.from : undefined);
/** The left edge beside a list (in #main), or null: not in the cockpit, the list hidden, under 520px left beside it. */
function besideList(from) {
  const el = !document.body.classList.contains('ws-other') && $(from === 'plans' ? '#plans' : from === 'left' ? '#leftcol' : null);
  if (!el || el.offsetWidth < 40) return null;
  // after the list's border (it stays to drag), in layout px (#cockpit holds the lists, at #main's left)
  const gutter = el.nextElementSibling?.classList.contains('gutter') ? el.nextElementSibling.offsetWidth : 0;
  const left = el.offsetLeft + el.offsetWidth + gutter;
  return $('#main').clientWidth - left >= 520 ? left : null;
}
// what a Needs-you item's tab opens is a tab of that item (drawer.js: via)
let openingVia;
function asTabOf(item, open) {
  openingVia = item?.key;
  try {
    return open();
  } finally {
    openingVia = undefined;
  }
}
const drawer = createDrawer({ host: $('#drawer'), render: renderView, head: headOf, onChange: () => (markOpen(), sawCurrent(), tellDetails()), origin: openedFrom, beside: besideList, via: () => openingVia });
// a list's width changed (its border dragged, a panel hidden, the window): the details stay beside it
new ResizeObserver(() => drawer.place()).observe($('#cockpit'));
for (const id of ['#plans', '#leftcol']) new ResizeObserver(() => drawer.place()).observe($(id));
/** j k in the list the details stand beside: they show the row under the cursor. */
function followCursor() {
  const v = drawer.current();
  if (!v?.from || v.from === 'right' || !$('#drawer').dataset.side || peek.isOpen()) return;
  const row = $('.kcur');
  if (!row?.dataset.open || row.classList.contains('open')) return;
  const list = row.closest('#plans, #leftcol');
  if (list && (list.id === 'plans' ? 'plans' : 'left') === v.from) row.click();
}
// an item of Needs you (or Your tasks) zoomed in: it grows from its row into a card over the
// dimmed page, everywhere (the details, the workspace, stay as they are under it); what is opened
// from it (its task, live, changes) stays in it; esc, a click on the dimmed page, shrinks it back
let zoomed = null; // the nkey of the item zoomed in (to shrink back into its row)
const peek = createDrawer({ host: $('#needs-peek'), render: renderView, head: headOf, nav: false, onChange: () => (markOpen(), sawCurrent(), zoomChanged()), via: () => openingVia, leave: zoomLeave });
const zoomRow = (nkey) => [...document.querySelectorAll(`[data-open="need#${CSS.escape(nkey ?? '')}"]`)].find((el) => el.offsetWidth && !el.closest('#needs-peek'));
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const ZOOM_W = 900;
/** Where the card stands: from the left edge of the list the item is in, as wide as a page reads (shifted left if the window is short of room), all the height. */
function zoomPlace() {
  const host = $('#needs-peek');
  const box = host.parentElement.getBoundingClientRect();
  const col = (zoomRow(zoomed)?.closest('#leftcol, #needs-slide') ?? ($('#leftcol').offsetWidth ? $('#leftcol') : null))?.getBoundingClientRect();
  const w = Math.round(Math.min(box.width - 24, Math.max(col?.width ?? 0, ZOOM_W)));
  const left = Math.round(Math.max(12, Math.min((col?.left ?? box.left) - box.left, box.width - 12 - w)));
  Object.assign(host.style, { left: `${left}px`, width: `${w}px`, top: '10px', maxHeight: `${box.height - 20}px` });
  // downwards from its row, as far as it fits (else up as much as it needs, else all the height)
  const row = zoomRow(zoomed)?.getBoundingClientRect();
  const need = host.offsetHeight;
  const top = Math.round(Math.max(10, Math.min(row ? row.top - box.top - 6 : 10, box.height * 0.4, box.height - 10 - need)));
  Object.assign(host.style, { top: `${top}px`, maxHeight: `${box.height - top - 10}px` });
}
addEventListener('resize', () => peek.isOpen() && zoomPlace());
/** The card's clip as the row's rectangle (or a small one in its middle: no row to grow from). */
function rowClip(row) {
  const c = $('#needs-peek').getBoundingClientRect();
  const r = row?.getBoundingClientRect();
  if (!r?.width) return `inset(${c.height * 0.4}px ${c.width * 0.3}px ${c.height * 0.4}px ${c.width * 0.3}px round 8px)`;
  const px = (n) => `${Math.max(0, Math.round(n))}px`;
  return `inset(${px(r.top - c.top)} ${px(c.right - r.right)} ${px(c.bottom - r.bottom)} ${px(r.left - c.left)} round 6px)`;
}
function zoomChanged() {
  const v = peek.current();
  const open = !!v;
  $('#needs-veil').classList.toggle('on', open);
  if (!open) return;
  const was = zoomed;
  if (v.kind === 'need') zoomed = v.nkey;
  if (was === zoomed && $('#needs-peek').dataset.z === '1') return;
  $('#needs-peek').dataset.z = '1';
  zoomPlace();
  const host = $('#needs-peek');
  for (const a of host.getAnimations()) a.cancel();
  if (calm()) return;
  host.animate([{ clipPath: rowClip(zoomRow(zoomed)), opacity: 0.5 }, { clipPath: 'inset(0px 0px 0px 0px round 8px)', opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
}
/** Shrinking back into its row (if it is still there), then gone. */
function zoomLeave(done) {
  const host = $('#needs-peek');
  delete host.dataset.z;
  for (const a of host.getAnimations()) a.cancel();
  // an answer started in it and left empty: not left open in the list (a draft stays, as everywhere)
  if (S.compose?.nkey === zoomed && !(S.drafts.get(zoomed) ?? '').trim()) (S.compose = null), renderNeeds(), renderTodos?.();
  const row = zoomRow(zoomed);
  if (calm()) return done();
  const a = host.animate([{ clipPath: 'inset(0px 0px 0px 0px round 8px)', opacity: 1 }, { clipPath: rowClip(row), opacity: row ? 0.6 : 0 }], { duration: 160, easing: 'cubic-bezier(.4,0,.6,1)' });
  a.onfinish = done;
  // the row it was: the cursor there (j k go on from it)
  if (row) for (const el of document.querySelectorAll('.kcur')) el !== row && el.classList.remove('kcur');
  row?.classList.add('kcur');
}
/** The plan of what the details show now: looked at (its news read). */
/** The shown workspace's atf.on('details') hears what the details show now (once per change). */
let toldDetails = '';
function tellDetails() {
  const d = detailsNow();
  const sig = JSON.stringify(d);
  if (sig === toldDetails) return;
  toldDetails = sig;
  for (const w of wsDetailsFns) if (w.ws === ws.current()) try { w.fn(d); } catch (e) { console.warn(`atf: workspace ${w.ws} failed on details`, e); }
}
function sawCurrent() {
  if (!S.ov) return;
  const v = (peek.isOpen() && peek.current()) || (drawer.isOpen() && drawer.current());
  if (v?.pk) sawPlan(planByKey(v.pk));
}
const refreshTab = (v) => (drawer.refresh((x) => x.key === v.key), peek.refresh((x) => x.key === v.key));

// ---------------------------------------------------------------- workspaces
// (docs/workspaces-design.md) the cockpit is the first; a workspace plugin gets `atf`:
const wsCommands = []; // search commands workspaces added: {ws, label, run, key?, words?}
const wsKeys = []; // keys workspaces bound: {ws, key, label, run} (in that workspace only)
const wsPrefixKeys = []; // keys after the prefix workspaces bound: {ws, key, label, run} (on its page)
const wsContext = new Map(); // workspace -> fn() -> {plan?: key}: what it shows (g, the coordinator of that plan)
const editedFrom = new Map(); // an editor's session -> the session shown before it opened
const wsPanels = [];
const wsKeyHooks = new Map(); // workspace -> fn(e): atf.onKey (its prefix key: in its terminals, and on the page while it is shown)
const wsInspector = new Map(); // workspace -> the element the details are docked in while it is shown (atf.inspector)
const wsDetailsFns = []; // {ws, fn}: atf.on('details', fn): what the details show changed
/** The details docked in the shown workspace's inspector column, or sliding in as everywhere else. */
function syncDock() {
  const el = wsInspector.get(ws.current());
  drawer.dock(el?.isConnected ? el : null);
}
/** What the details show, for a workspace: {plan: key, task, kind} or null. */
function detailsNow() {
  const v = drawer.current();
  return v ? { plan: v.pk ?? null, task: v.task ?? null, kind: v.kind } : null;
}
const wsSettingsFns = []; // {ws, fn}: atf.on('settings', fn) // panels workspaces declared, for the rail: {ws, id, label, svg|icon, shown(), toggle(), badge?()}
// the frame's own keys: a workspace cannot take them
const FRAME_KEYS = new Set(['n', 'F', 'V', 'f', 'C', 'g', ',', '?', '>', 's', 'S', 'N', 'm', 'c', 'a', 'x', 'r', 'L', 'd', 'o', '[', ']', 'Escape']);
const ws = createWorkspaces({
  onSwitch: () => (syncDock(), render(), terms.refit()),
  // the terminal panel as it was left in that workspace (docs/shells-design.md §1)
  onShown: (name) => termsFor(name),
  onNeeds: () => (ws.needsOpen() || peek.close(), store.set('needsOpen', ws.needsOpen()), renderRail()),
  // a workspace switched off: its keys, commands, panels and context go
  forget: (n) => {
    for (const arr of [wsKeys, wsPrefixKeys, wsCommands, wsPanels, wsSettingsFns, wsDetailsFns]) for (let i = arr.length - 1; i >= 0; i--) if (arr[i].ws === n) arr.splice(i, 1);
    wsContext.delete(n);
    wsKeyHooks.delete(n);
    if (wsInspector.delete(n)) syncDock();
    renderRail();
  },
  api: (name) => ({
    version: 1,
    // read: the open plans (folded state), one plan, the focus, the projects
    plans: () =>
      openPlans().map((p) => {
        const c = coordState(p);
        return { key: p.key, id: p.id, title: planTitle(p), root: p.root, project: { name: p.project.name, dir: p.project.dir }, st: p.st, agents: p.agents || [], coordinator: c.ca?.name ?? null, tip: c.tip };
      }),
    plan: (key) => planByKey(key),
    focus: () => S.focus,
    projects: () => projects().map((pr) => ({ name: pr.name, dir: pr.dir, root: pr.root })),
    // a redraw of its own (polling, a timer) waits while a mouse button is held: one between
    // press and release replaces the element and the click is lost ('change' already waits)
    pressing,
    afterPress,
    // 'change': the plans or agents changed; 'settings': one of its settings; 'shown': switched to it
    on: (ev, fn) => (ev === 'change' ? ws.on(name, fn) : ev === 'shown' ? typeof fn === 'function' && ws.onShown(name, fn) : ev === 'theme' ? typeof fn === 'function' && wsThemeFns.push({ ws: name, fn }) : ev === 'details' ? typeof fn === 'function' && wsDetailsFns.push({ ws: name, fn }) : ev === 'settings' && typeof fn === 'function' && wsSettingsFns.push({ ws: name, fn })),
    // the theme in use: {id, dark}; its colours are the CSS variables on the page (### Styling)
    theme: () => themeInfo(),
    // its own settings (workspace.json "settings"): a project's for `scope: project` ones; secrets only true / false (set or not)
    settings: (root) => api(`ws-settings?${q({ name, ...(root ? { root } : {}) })}`).then((r) => r.settings),
    // act: the cockpit's own ways
    // {replace: true}: in place of what the details show, not a step back to it (stepping through tasks)
    openTask: (key, id, o) => planByKey(key) && openTask(planByKey(key), id, o),
    openPlan: (key, o) => planByKey(key) && openPlan(planByKey(key), 'plan', o),
    // the details docked in `el` (a column of yours) while your workspace is shown; null: sliding in again
    inspector: (el) => (el ? wsInspector.set(name, el) : wsInspector.delete(name), syncDock()),
    // what the details show: {plan: key, task, kind} or null (atf.on('details', fn) when it changes)
    details: detailsNow,
    showTerminal: (handle) => showTerminal(handle, true),
    act: (key, task, action, message) => api('action', { root: planByKey(key)?.root, plan: planByKey(key)?.id, action, task, message }),
    // add to the frame: search commands, its tab's badge
    command: (c) => typeof c?.label === 'string' && typeof c.run === 'function' && wsCommands.push({ ...c, ws: name }),
    badge: (n) => ws.badge(name, n),
    toast,
    // files: read one (in a known project), the files each task of a plan changed, open in the details
    file: (root, path) => api(`file?${q({ root, path })}`),
    changes: (key) => {
      const p = planByKey(key);
      return p ? api(`changes?${q({ root: p.root, plan: p.id })}`) : Promise.resolve(null);
    },
    // {find: {terms, line, text}}: at a search's hit (its terms marked, scrolled to it); {replace}
    openFile: (key, path, o) => planByKey(key) && openFile(planByKey(key), path, o),
    // people, as the cockpit names them (docs/team-plans.md): `human` is the writer's person
    // (`person`: whose), an email their name, another person's agent `lea/…`; a shared plan's ⇄ chip
    // (`team`: the plan's people when the page does not hold them, a closed plan's: atf.team on the server)
    who: (key, id, person = null, team = null) => whoOf(planByKey(key)?.team ? planByKey(key) : { team }, id, person),
    // a Needs-you item of the plan in the details, as Needs you opens it (its Answer, Take it,
    // Settled…): {question: 'Q2'} | {conflict: 'C1'} | {taken: 'T4'}; the whole plan's (another
    // person's, nobody's) too. false: none such (handled, or a plan the page does not hold)
    openNeed: (key, m = {}) => {
      const p = planByKey(key);
      const it = p && [...itemsOf(p), ...(p.attention?.others ?? [])].find((x) => (m.question ? x.kind === 'plan-question' && x.question === m.question : m.conflict ? x.kind === 'conflict' && x.conflict === m.conflict : m.taken ? x.kind === 'taken' && x.task === m.taken : false));
      return it ? (openItem(it, p), true) : false;
    },
    // muted by you (a shared plan, this browser): only what is addressed to you by name counts
    muted: (key) => S.muted?.has(key) ?? false,
    sharedChip: (key, team = null) => sharedChip(planByKey(key)?.team ? planByKey(key) : { team }) || null,
    openDiff: (key, task, file) => planByKey(key) && openDiff(planByKey(key), task, file),
    // a page of the workspace's own in the details: {id, title, task?, render(el), replace?}; drawn again on each refresh, and on refreshPage()
    openPage: (key, o) => planByKey(key) && (openPage(planByKey(key), o), true),
    refreshPage: () => refreshIf((v) => v.kind === 'page'),
    // the cockpit's viewer: Markdown rendered (sanitized), code highlighted
    render: {
      markdown: (text, opts) => renderMarkdown(text, opts),
      code: (text, path) => codeBlock(text, langOf(path), h),
      diff: (text) => diffBlock(text, h),
    },
    // a diff's text (unified): what a task (or the plan, task null) changed, in one file or all
    diff: (key, task = null, file = null) => {
      const p = planByKey(key);
      return p ? api(`diff?${q({ root: p.root, plan: p.id, task, file })}`).then((r) => r.text) : Promise.resolve('');
    },
    // its own server routes (server.mjs): /api/ws/<name>/<route>
    fetch: (route, body) => api(`ws/${name}/${route}`, body),
    // a shell in a project's folder (`dir`: in the project), shown in the terminal panel
    // ({show: false}: not shown in the panel; its {id, name, cwd} either way, null if it failed)
    newShell: async (root, dir = '', { show = true } = {}) => {
      const p = root ? openPlans().find((x) => x.root === root) : null;
      const r = await api('shell', { ...(root ? { root, plan: p?.id } : {}), dir }).catch((e) => ({ ok: false, message: e.message }));
      if (!r.ok) return toast(r.message || r.error || 'could not open a shell', true), null;
      await freshLoad();
      if (show) showTerminal(r.id, true);
      return { id: r.id, name: r.name, cwd: r.cwd };
    },
    // your editor on a file of the project, at a line, in the terminal panel (it has the keys): its session id
    edit: async (root, file, line = 1) => {
      const p = openPlans().find((x) => x.root === root);
      const r = await api('shell', { root, plan: p?.id, edit: { file, line } }).catch((e) => ({ ok: false, message: e.message }));
      if (!r.ok) return toast(r.message || r.error || 'could not open the editor', true), null;
      if (S.pane) editedFrom.set(r.id, S.pane);
      await freshLoad();
      document.body.classList.remove('terms-max');
      showTerminal(r.id, true);
      return r.id;
    },
    // another workspace
    switchTo: (w) => ws.switchTo(w),
    // what it shows belongs to a plan: fn() -> {plan: key} (g then goes to that plan's coordinator)
    context: (fn) => typeof fn === 'function' && wsContext.set(name, fn),
    // the plan in view (as g takes it): {key, title, coordinator: its name | null, tip}
    currentPlan: () => {
      const p = currentPlan();
      if (!p) return null;
      const c = coordState(p);
      return { key: p.key, title: planTitle(p), coordinator: c.ca?.name ?? null, tip: c.tip };
    },
    // a message to the coordinator of the plan in view, typed into its terminal (shown, so its
    // answer is seen): true if sent
    askCoordinator: (text, { plan } = {}) => {
      const p = plan ? planByKey(plan) : currentPlan();
      if (!p) return toast('no open plan', true), false;
      const c = coordState(p);
      if (!c.ca) return toast(`${planTitle(p)}: ${c.tip}`, true), false;
      showTerminal(c.ca.handle);
      if (document.body.classList.contains('terms-max')) document.body.classList.remove('terms-max');
      terms.input(c.ca.handle, `\x1b[200~${text}\x1b[201~`);
      setTimeout(() => terms.input(c.ca.handle, '\r'), 200);
      toast(`asked ${c.ca.name} (${planTitle(p)}): its answer comes in the terminal below`);
      return true;
    },
    // the frame's g: the coordinator of the plan in view
    goCoordinator: (plan) => {
      const p = plan ? planByKey(plan) : currentPlan();
      return p ? openCoordinator(p) : toast('no open plan', true);
    },
    // a panel of its own on the rail (hidden and shown by the workspace: toggle()), alt+shift+1…
    panel: (p) => typeof p?.id === 'string' && typeof p.toggle === 'function' && typeof p.shown === 'function' && (wsPanels.push({ ...p, ws: name }), renderRail()),
    // a key of its own (a single character, no modifiers): only while it is shown, never the frame's
    key: (key, label, run) => {
      if (typeof key !== 'string' || key.length !== 1 || FRAME_KEYS.has(key) || typeof run !== 'function') return console.warn(`atf: workspace ${name}: the key ${JSON.stringify(key)} is not one it can take`);
      wsKeys.push({ ws: name, key, label: String(label || key), run });
    },
    // a key after the frame's prefix (ctrl+b unless changed), on its page (a field or a
    // terminal of the panel do not count): a character or a key's name (ArrowLeft)
    // the prefix key's text (ctrl+b unless changed: [web] prefix); a change: the 'settings' event
    prefix: () => prefix.text,
    prefixKey: (key, label, run) => {
      if (typeof key !== 'string' || !key || typeof run !== 'function') return console.warn(`atf: workspace ${name}: the prefix key ${JSON.stringify(key)} is not one it can take`);
      wsPrefixKeys.push({ ws: name, key, label: String(label || key), run });
    },
    // ---- terminals in the workspace's own area (docs/shells-design.md §5)
    // the terminals the panel lists, grouped as it groups them
    terminals: () => terminalsForWs(),
    // show terminal `id` in element `el` (moved there from wherever it shows in this window);
    // null empties `el`. `soft`: not taken from where it is on screen now (false then)
    terminal: (id, el, { focus = false, soft = false } = {}) => {
      if (!el) return false;
      if (!id) return terms.clear(el), true;
      const ok = terms.place(id, el, { focus, soft });
      if (ok && focus) requestAnimationFrame(() => terms.focus(id));
      if (ok) sawTerminal(id);
      return ok;
    },
    // whether terminal `id` is on screen somewhere else than `el` (the panel, another pane)
    terminalElsewhere: (id, el) => terms.elsewhere(id, el),
    focusTerminal: (id) => terms.focus(id),
    // end a shell: asked first while a command runs in it (ask: false, never). true if ended
    // (quiet: no message when it is gone already, e.g. another window removed it)
    closeShell: async (id, { ask = true, quiet = false } = {}) => {
      const sh = shells().find((x) => x.id === id);
      if (!sh) return false;
      if (ask && !sh.exited && sh.fg && !confirm(`End ${sh.name} (${shortPath(sh.cwd)})? ${sh.fg} runs in it and stops.`)) return false;
      const r = await api('shell/close', { id }).catch((e) => ({ ok: false, message: e.message }));
      if (!r.ok) return quiet || toast(r.message || 'could not end the shell', true), false;
      await freshLoad();
      return true;
    },
    // every key while it is shown (in its terminals, and on the page outside fields), before
    // anything else: fn(e) returns true to take it (a prefix key, as herdr's)
    onKey: (fn) => typeof fn === 'function' && wsKeyHooks.set(name, fn),
    // a window of its own (docs/shells-design.md §6): this page is one (its name), or not (null)
    window: () => ws.solo(),
    // a popup window (no tabs, bookmarks or toolbar: what a page can ask for), this window's
    // size, a little offset; atf-web installed as an app opens it as an app window (no bars at all)
    openWindow: () => window.open(`/?ws=${encodeURIComponent(name)}&window=${encodeURIComponent(name)}`, `atf-ws-${name}`, `popup,width=${Math.round(outerWidth * 0.9)},height=${Math.round(outerHeight * 0.9)},left=${screenX + 40},top=${screenY + 40}`),
    // one of its own settings, changed (as in the settings dialog: kept in your config, at once)
    setSetting: async (key, value) => {
      const r = await api('settings', { scope: 'user', changes: [{ path: ['web', 'workspaces', name, key], value }] }).catch((e) => ({ ok: false, message: e.message }));
      if (r?.ok === false || r?.error) return toast(r.message || r.error || 'could not save the setting', true), false;
      for (const x of wsSettingsFns.filter((y) => y.ws === name)) {
        try {
          x.fn();
        } catch {}
      }
      return true;
    },
  }),
});
if (ws.solo()) document.body.classList.add('solo'); // (before anything draws: no rail, no panel)

// ---------------------------------------------------------------- actions
const agentOf = (p, actor) => (actor ? (p.agents || []).find((a) => !a.exited && (a.actor === actor || a.name === actor)) : null);
// the plan's coordinator (not one with a focus: a task's); focusAgentOf: task `tid`'s
const coordAgentOf = (p) => (p.agents || []).find((a) => a.role === 'coordinator' && !a.focus && !a.exited);
const focusAgentOf = (p, tid) => (p.agents || []).find((a) => a.role === 'coordinator' && a.focus === tid && !a.exited);
async function act(action, p, task, message, status, id, more = {}) {
  if (S.busy) return false;
  S.busy = true;
  try {
    const r = await api('action', { root: p.root, plan: p.id, action, task, message, status, id, ...more });
    toast(r.message, !r.ok);
    await load();
    return r.ok;
  } catch (e) {
    toast(e.message, true);
    return false;
  } finally {
    S.busy = false;
  }
}
/**
 * Start / replace the plan's coordinator: a dialog for what runs it (the harness, its model
 * and thinking level), prefilled with the plan's choice; the config's shows as the default.
 * "Keep for this plan" saves the choice on the plan (its agents' settings stay).
 */
function coordinatorDialog(p, fresh) {
  return new Promise(async (resolve) => {
    let hv;
    try {
      hv = await api(`harness?${q({ root: p.root, plan: p.id })}`);
    } catch (e) {
      toast(e.message, true);
      return resolve(null);
    }
    const d = $('#coord-dlg');
    const kindOf = (k) => hv.kinds.find((x) => x.kind === k) || { kind: k, model: true, levels: [], config: { coordinator: {} }, models: [] };
    const start = hv.plan?.kind || hv.running || hv.default;
    const sel = h('select', { class: 'btn' }, hv.kinds.map((k) => h('option', { value: k.kind, selected: k.kind === start ? true : null }, k.kind + (k.kind === hv.default ? '  (default)' : ''))));
    const model = h('input', { class: 'field mono', list: 'coord-models', spellcheck: 'false', autocomplete: 'off' });
    const models = h('datalist', { id: 'coord-models' });
    const think = h('select', { class: 'btn' });
    const keep = h('input', { type: 'checkbox' });
    const note = h('p', { class: 'dim', style: 'margin:6px 0 0;min-height:1.4em' });
    const thinkRow = h('label', { class: 'row' }, h('span', {}, 'Thinking'), think);
    const fill = () => {
      const k = kindOf(sel.value);
      const mine = hv.plan?.kind === k.kind ? hv.plan.coordinator || {} : {};
      const cfg = k.config.coordinator || {};
      model.value = mine.model || '';
      model.placeholder = cfg.model ? `${cfg.model}  (the config’s)` : `${k.kind}’s own default`;
      model.disabled = !k.model;
      models.replaceChildren(...[...new Set([cfg.model, ...k.models.map((m) => m.model)].filter(Boolean))].map((m) => h('option', { value: m })));
      think.replaceChildren(h('option', { value: '' }, cfg.thinking ? `${cfg.thinking}  (the config’s)` : 'default'), ...k.levels.map((l) => h('option', { value: l, selected: l === mine.thinking ? true : null }, l)));
      thinkRow.hidden = !k.levels.length;
      keep.checked = hv.plan?.kind === k.kind && !!hv.plan;
      note.textContent = hv.running && hv.running !== k.kind ? `Its last session ran in ${hv.running}: ${k.kind} starts a new one from the plan checkpoint.` : '';
    };
    sel.onchange = fill;
    fill();
    const done = (v) => (d.close(), resolve(v));
    const go = () => done({ kind: sel.value, model: model.value.trim() || null, thinking: think.value || null, save: keep.checked });
    d.replaceChildren(
      h('h2', { style: 'margin:0 0 4px;font-size:16px' }, `${fresh ? 'Replace' : 'Start'} the coordinator`),
      h('p', { class: 'dim', style: 'margin:0 0 12px' }, fresh ? `"${planTitle(p)}": it writes a checkpoint first; a new session takes over.` : `"${planTitle(p)}": resumes its last session, or starts fresh from the plan checkpoint.`),
      h('div', { class: 'form' }, h('label', { class: 'row' }, h('span', {}, 'Harness'), sel), h('label', { class: 'row' }, h('span', {}, 'Model'), model, models), thinkRow, h('label', { class: 'row' }, h('span', {}, ''), h('span', {}, keep, ' Keep for this plan'))),
      note,
      h('div', { style: 'margin-top:14px;display:flex;gap:8px;justify-content:flex-end' }, h('button', { class: 'btn', onclick: () => done(null) }, 'Cancel'), h('button', { class: 'btn primary', onclick: go }, fresh ? 'Replace' : 'Start', h('kbd', {}, '↵'))),
    );
    d.onkeydown = (e) => {
      if (e.key === 'Enter' && e.target.tagName !== 'SELECT') e.preventDefault(), go();
    };
    d.oncancel = (e) => (e.preventDefault(), done(null));
    d.showModal();
    model.focus();
  });
}

async function coordinator(p, fresh, focus = null) {
  const how = await coordinatorDialog(p, fresh);
  if (!how) return false;
  toast(fresh ? 'asking the coordinator for a checkpoint, then starting a new one… (up to a few minutes)' : focus ? `starting a coordinator for ${focus}…` : 'starting the coordinator…');
  try {
    const r = await api('coordinator', { root: p.root, plan: p.id, fresh, ...how, ...(focus ? { focus } : {}) });
    toast(r.ok ? (/running/.test(r.message) ? 'the coordinator is already running' : `coordinator ${fresh ? 'replaced' : 'started'}${focus ? ` for ${focus}` : ''}`) : r.message.split('\n').pop(), !r.ok);
    await load();
    const np = planByKey(p.key);
    const c = np && (focus ? focusAgentOf(np, focus) : coordAgentOf(np));
    if (c) showTerminal(c.handle, false);
    return r.ok;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

/**
 * What can be done on a task or a plan: [{key, label, run, primary?, danger?, tip?}]. The
 * inspector shows them as buttons; their keys work while it shows the task or plan.
 */
function actionsFor({ p, task, tab }) {
  const st = p.st;
  const out = [];
  const human = S.ov.human;
  const page = tab ?? drawer.current();
  const c = (action, label, extra) => () => page && compose(page, action, p, task ?? null, label, extra);
  if (task) {
    const t = st.tasks[task];
    if (!t) return [];
    if (t.status === 'review' && t.reviewer && t.reviewer !== 'coordinator') {
      out.push({ key: 'a', label: 'Approve', primary: true, run: () => act('approve', p, t.id) });
      out.push({ key: 'x', label: 'Request changes', run: c('changes', `What should change in ${t.id}?`, { button: 'Send change request' }) });
    } else if (t.status === 'review') out.push({ key: 'x', label: 'Comment for the coordinator', run: c('changes', `Your view on ${t.id}, for the coordinator`) });
    if (t.owner === human && !['done', 'failed', 'cancelled', 'review'].includes(t.status)) out.push({ key: 'a', label: 'Mark done', primary: true, run: c('finish', `${t.id} done: anything to say? (optional)`, { button: 'Mark done' }) });
    const question = t.status === 'blocked' && !t.blocked_on.length;
    // a question waits: answer it; else ask the coordinator about the task (the answer comes under Needs you)
    if (question) out.push({ key: 'r', label: 'Answer', primary: true, run: c('note', `Your answer on ${t.id}`, { button: 'Send answer' }) });
    else out.push({ key: 'm', label: 'Ask the coordinator', run: c('note', `Ask the coordinator about ${t.id}`, ASK) });
    const agent = agentOf(p, t.owner);
    if (agent) out.push({ key: 'g', label: `Terminal: ${agent.name}`, run: () => showTerminal(agent.handle, true) });
    return dedupe(out);
  }
  if (p.open) {
    const co = p.coordinator;
    const agent = coordAgentOf(p);
    if (!co?.away) {
      if (!co?.live && !paused(p)) out.push({ key: 's', label: 'Start coordinator', primary: !!p.attention?.mine.some((i) => i.kind === 'no-coordinator'), run: () => coordinator(p, false), tip: 'resumes its last session, or starts fresh from the plan checkpoint' });
      else out.push({ key: 'S', label: 'Replace coordinator', run: () => coordinator(p, true), tip: 'it writes a checkpoint, then a new session takes over' });
    }
    if (agent) out.push({ key: 'g', label: 'Coordinator terminal', run: () => showTerminal(agent.handle, true) });
    if (paused(p)) out.unshift({ label: 'Resume plan', primary: true, run: () => act('resume-plan', p), tip: 'back in the lists; its coordinator is woken to go on' });
    else if (!p.st.shared) out.push({ label: 'Pause plan', run: c('pause-plan', `Pause "${planTitle(p)}": why? (optional, shown with it)`, { button: 'Pause plan' }), tip: 'set it aside: off Needs you and the lists, no notifications, its coordinator stops until you resume it' });
    out.push({ key: 'm', label: 'Ask the coordinator', run: c('plan-note', `Ask the coordinator about “${planTitle(p)}”`, ASK) });
    const finished = allFinished(p.st);
    out.push({ key: 'c', label: 'Close plan', primary: finished, danger: !finished, run: c('close-plan', `Close "${planTitle(p)}": a closing note (optional)`, { button: 'Close plan' }) });
  } else if (p.away) out.push({ label: 'Continue', primary: true, run: () => continueAway(p), tip: 'work on it again: a shared plan synced (what others did meanwhile, its documents); its open tasks\' directories made again, on their branches' });
  else out.push({ label: 'Reopen plan', primary: true, run: c('reopen-plan', `Reopen "${planTitle(p)}": why? (optional, for its coordinator)`, { button: 'Reopen plan' }), tip: 'active again, its tasks as they were; then start its coordinator' });
  if (p.st?.shared && p.open) out.push({ label: muted(p) ? 'Unmute' : 'Mute', run: () => setMuted(p, !muted(p)), tip: muted(p) ? 'back on your Needs you and notifications' : 'yours only (this browser): off your Needs you and notifications, but what is addressed to you by name; nothing is removed, others see nothing' });
  if (p.st?.shared && !p.away) out.push({ label: 'Leave…', danger: true, run: () => askLeave(p), tip: 'no longer on this shared plan: what is yours goes to whom you say (or nobody), others see you left, it goes from this devpod. First what it would do; atf plan join brings you back' });
  if (!p.away) out.push({ label: 'Put away…', run: () => askAway(p), tip: 'free its disk on this devpod: its task directories (open tasks\' too), a shared plan\'s documents; read-only until you continue it; others see nothing. First what it would do' });
  return dedupe(out);
}
/** Putting a plan away (src/away.mjs): what it would do, shown on its page, then done there. */
async function askAway(p) {
  S.away.set(p.key, { loading: true });
  openPlan(p);
  refreshTab({ key: `plan#${p.key}` });
  try {
    S.away.set(p.key, await api(`away?${q({ root: p.root, plan: p.id })}`));
  } catch (e) {
    S.away.set(p.key, { error: e.message, blockers: [e.message], dirs: [] });
  }
  refreshTab({ key: `plan#${p.key}` });
}
async function doAway(p) {
  try {
    const r = await api('away', { root: p.root, plan: p.id });
    S.away.delete(p.key);
    toast(`${planTitle(p)} put away: ${sizeText(r.freed)} freed. Continue brings it back (Plans › Put away)`);
    drawer.close();
    await load();
  } catch (e) {
    toast(e.message, true);
    askAway(p);
  }
}
/** Leaving a shared plan (src/leave.mjs): what is yours and who takes it, on its page, then done. */
async function askLeave(p) {
  const old = S.leave.get(p.key);
  S.leave.set(p.key, { loading: true });
  openPlan(p);
  refreshTab({ key: `plan#${p.key}` });
  let r;
  try {
    r = await api(`leave?${q({ root: p.root, plan: p.id })}`);
  } catch (e) {
    r = { ok: false, message: e.message };
  }
  if (r.ok === false) S.leave.set(p.key, { error: r.message });
  else {
    // nobody, unless said otherwise (kept across Check again)
    const settle = { tasks: Object.fromEntries(r.theirs.tasks.map((t) => [t.id, old?.settle?.tasks?.[t.id] ?? ''])), questions: Object.fromEntries(r.theirs.questions.map((x) => [x.id, old?.settle?.questions?.[x.id] ?? ''])) };
    S.leave.set(p.key, { ...r, settle });
  }
  refreshTab({ key: `plan#${p.key}` });
}
async function doLeave(p) {
  const st = S.leave.get(p.key);
  if (!st || st.working) return;
  st.working = true;
  refreshTab({ key: `plan#${p.key}` });
  let r;
  try {
    r = await api('leave', { root: p.root, plan: p.id, settle: st.settle });
  } catch (e) {
    r = { ok: false, message: e.message };
  }
  if (r.ok === false) {
    toast(r.message, true);
    st.working = false;
    return askLeave(p);
  }
  S.leave.delete(p.key);
  toast(`you left ${planTitle(p)}: others see it; it is gone from this devpod${r.keptScratch ? ` (its scratch folder kept aside: ${r.keptScratch})` : ''}. atf plan join ${p.id} brings you back`);
  drawer.close();
  await load();
}
async function continueAway(p) {
  try {
    const r = await api('continue', { root: p.root, plan: p.id });
    toast(`${p.summary?.title ?? p.id} continued${r.restored?.length ? `: task directories back (${r.restored.map((x) => `${x.task}${x.files?.length ? ` with ${x.files.join(', ')}` : ''}`).join(', ')})` : ''}${r.failed?.length ? `; not made: ${r.failed.map((x) => `${x.task} (${x.error})`).join('; ')}` : ''}`);
    await load();
  } catch (e) {
    toast(e.message, true);
  }
}
const sizeText = (n) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${Math.round(n / (1 << 20))} MB` : `${Math.max(n ? 1 : 0, Math.round(n / 1024))} KB`);
/** The composer of "Ask the coordinator": what it says, where the answer comes. */
const ASK = { button: 'Ask', placeholder: 'Your question or what you want. The coordinator is woken; its answer comes under Needs you.' };
/**
 * Ask the coordinator from where you are (a run's live view, the changes, the plan's log):
 * the task's (or plan's) overview with the composer open; what you were looking at goes
 * with the question.
 */
function askFrom(p, v) {
  const t = v.task ? p.st.tasks[v.task] : null;
  const about =
    v.kind === 'live' ? `${v.task}’s run${v.ref ? ` ${String(v.ref).split('/').pop()}` : ''}, in its live view`
    : v.kind === 'diff' ? `${t ? `${t.id}’s` : 'the plan’s'} changes${v.file ? ` to ${v.file}` : ''}`
    : v.kind === 'planlog' ? 'the plan’s log'
    : v.kind === 'planchanges' ? 'the plan’s changes'
    : null;
  const page = t ? openTask(p, t.id) : openPlan(p, 'plan');
  compose(page, t ? 'note' : 'plan-note', p, t?.id ?? null, `Ask the coordinator about ${t ? t.id : `“${planTitle(p)}”`}${about ? `: ${about}` : ''}`, { ...ASK, context: about ? `About ${about}:` : null });
}
// one action per key (a key's second one: dropped); those without a key all stay
const dedupe = (list) => {
  const seen = new Set();
  return list.filter((a) => !a.key || (!seen.has(a.key) && seen.add(a.key)));
};

// ---------------------------------------------------------------- terminals
const terms = createTerms({
  gpu: () => look().gpu !== false,
  pointerX: () => Number(look().pointerX) || 0,
  onLeave: () => document.activeElement?.blur(),
  // a key in a terminal of a workspace that took the keys (atf.onKey: Shells' prefix)
  onKey: (e, id) => {
    const w = terms.hostOf(id)?.closest?.('#ws-host > .ws')?.dataset.ws;
    const fn = w && wsKeyHooks.get(w);
    if (fn) return fn(e, id) === true;
    return !w && framePrefix(e, true); // the terminal panel: the prefix (prefix z)
  },
  onFocus: (id) => {
    if (!id) return;
    if (terms.hostOf(id)?.closest?.('#ws-host')) return; // a workspace's pane: it shows which has the keys
    const a = allAgents().find((x) => x.handle === id);
    toast(`typing into ${a?.name ?? 'the terminal'} · ctrl+] back to the page`);
  },
});
const allAgents = () => openPlans().flatMap((p) => (p.agents || []).map((a) => ({ ...a, p })));
const agentStatus = (handle) => allAgents().find((a) => a.handle === handle)?.status ?? 'off';
const sessionExists = (handle) => allAgents().some((a) => a.handle === handle && !a.exited);

/** The terminals, per plan (in the cockpit's order): its coordinator first (or a placeholder), then its agents. */
/**
 * The terminals, per plan: its coordinator (or a placeholder), its agents, the shells opened
 * in its project; then the shells of no plan. A shell is an item {id, a, sh}: `a` the
 * agent-like part the panel draws (name, status), `sh` the shell.
 */
const shells = () => S.ov?.shells ?? [];
const shellItem = (sh) => ({ id: sh.id, sh, a: { name: sh.name, handle: sh.id, status: sh.status, since: sh.since, exited: sh.exited, kind: 'shell' } });
/** A shell's state in words: the command running in it, or at its prompt. */
const shellState = (sh) => (sh.exited ? `exited${sh.code != null ? ` (${sh.code})` : ''}` : sh.fg ? `running ${sh.fg} · ${ago(sh.since)}` : `at its prompt · ${ago(sh.since)}`);
function termGroups() {
  const groups = planOrder({ withPaused: true, withHidden: true }).filter((p) => !(paused(p) || hiddenPlan(p)) || S.focus === p.id || (p.agents || []).some((a) => !a.exited) || shells().some((x) => x.pk === p.key)).map((p) => {
    const agents = (p.agents || []).filter((a) => !a.exited);
    const coord = agents.find((a) => a.role === 'coordinator' && !a.focus);
    // the tasks you coordinate: a group each (its coordinator, its agents), under the plan's
    const fs = focusesOf(p);
    const unitOfA = (a) => (a.role === 'coordinator' ? (fs.includes(a.focus) ? a.focus : null) : a.task ? unitOf(p, a.task, fs) : null);
    const items = [coord ? { id: coord.handle, a: coord } : { id: `ph#${p.key}`, a: null }];
    for (const a of agents.filter((x) => x.role === 'coordinator' && x.focus && !unitOfA(x))) items.push({ id: a.handle, a });
    for (const a of agents.filter((x) => x.role !== 'coordinator' && !unitOfA(x))) items.push({ id: a.handle, a });
    for (const sh of shells().filter((x) => x.pk === p.key)) items.push(shellItem(sh));
    const units = fs.map((tid) => {
      const fc = agents.find((a) => a.role === 'coordinator' && a.focus === tid);
      return { p, unit: tid, items: [fc ? { id: fc.handle, a: fc } : { id: `ph#${p.key}#${tid}`, a: null }, ...agents.filter((a) => a.role !== 'coordinator' && unitOfA(a) === tid).map((a) => ({ id: a.handle, a }))] };
    });
    if (S.focusTask && S.focus === p.id) return units.filter((g) => g.unit === S.focusTask);
    return [{ p, items }, ...units];
  }).flat();
  const keys = new Set(openPlans().map((p) => p.key)); // (a plan out of focus keeps its shells)
  const own = shells().filter((x) => !x.pk || !keys.has(x.pk));
  // coordinators started for a new plan that does not exist yet (New plan › Talk it through)
  const drafts = S.ov?.drafts ?? [];
  if (drafts.length) groups.push({ p: null, drafts: true, items: drafts.map((a) => ({ id: a.handle, a: { ...a, role: 'coordinator' }, draft: a })) });
  groups.push({ p: null, items: own.map(shellItem) });
  return groups;
}
/** What a terminal is, in words: the coordinator, the task its agent works on, or a shell and its folder. */
const termLabel = (x, p) => (x.unit && (!x.a || x.a.role === 'coordinator') ? 'Coordinator' : x.draft ? `New plan · ${x.draft.dir.split('/').pop()}` : x.sh ? `${x.sh.name[0].toUpperCase()}${x.sh.name.slice(1)} · ${p ? x.sh.cwd.split('/').pop() : shortPath(x.sh.cwd)}` : x.a?.role === 'coordinator' && x.a.focus ? `Coordinator · ${x.a.focus} ${p?.st.tasks[x.a.focus]?.title ?? ''}` : !x.a || x.a.role === 'coordinator' ? 'Coordinator' : x.a.task ? `${x.a.task} ${p.st.tasks[x.a.task]?.title ?? ''}` : x.a.name);
/**
 * The terminals for a workspace (atf.terminals(), Shells): the panel's groups, each
 * {plan: {key, title, colour, project, needs} | null, kind: 'plan' | 'drafts' | 'shells', items}, an
 * item {id, kind: coordinator | agent | shell | draft, label, name, status, since, exited,
 * cwd?, fg?, task?, herdr?}. A plan without a running terminal is left out.
 */
function terminalsForWs() {
  return termGroups()
    .map((g) => ({
      plan: g.p ? { key: g.p.key, title: planTitle(g.p), colour: colourOf(g.p), project: g.p.project?.name ?? '', root: g.p.root, dir: g.p.project?.dir ?? null, needs: !!needsOf(g.p) } : null,
      kind: g.p ? 'plan' : g.drafts ? 'drafts' : 'shells',
      items: g.items
        .filter((x) => x.a)
        .map((x) => ({
          id: x.id,
          kind: x.sh ? 'shell' : x.draft ? 'draft' : x.a.role === 'coordinator' ? 'coordinator' : 'agent',
          label: termLabel(x, g.p),
          name: x.a.name,
          status: x.a.status ?? 'off',
          since: x.a.since ?? null,
          exited: !!x.a.exited,
          ...(x.sh ? { cwd: x.sh.cwd, fg: x.sh.fg ?? null, state: shellState(x.sh) } : {}),
          ...(x.draft ? { cwd: x.draft.dir } : {}),
          ...(x.a.task ? { task: x.a.task } : {}),
          ...(x.a.kind && !x.sh ? { harness: x.a.kind } : {}),
          ...(x.a.herdr ? { herdr: true } : {}),
        })),
    }))
    .filter((g) => g.items.length || g.kind === 'shells');
}
/** A new shell on this machine: in the plan's project folder, or home. */
async function newShell(p = null) {
  const r = await api('shell', p ? { root: p.root, plan: p.id } : {}).catch((e) => ({ ok: false, message: e.message }));
  if (!r.ok) return toast(r.message || 'could not open a shell', true);
  await freshLoad();
  showTerminal(r.id, true);
}
async function closeShell(sh) {
  if (!sh.exited && !confirm(`End ${sh.name} (${shortPath(sh.cwd)})? What runs in it stops.`)) return;
  const r = await api('shell/close', { id: sh.id }).catch((e) => ({ ok: false, message: e.message }));
  if (!r.ok) return toast(r.message || 'could not end the shell', true);
  await freshLoad();
}
/**
 * The terminal panel: the terminal shown, under a title saying whose it is (plan ›
 * coordinator or task · agent); beside it the list of all terminals, per plan.
 */
function renderTerminals() {
  const groups = termGroups();
  const items = groups.flatMap((g) => g.items.map((x) => ({ ...x, p: g.p, unit: g.unit ?? null })));
  terms.keep(new Set([...allAgents().filter((a) => !a.exited).map((a) => a.handle), ...shells().map((x) => x.id), ...(S.ov?.drafts ?? []).map((a) => a.handle)]));
  if (!items.some((x) => x.id === S.pane)) {
    // an editor (Files' Edit) closed: back to what was shown before it (through editors closed too)
    let back = S.pane;
    const seen = new Set();
    while (back && !items.some((x) => x.id === back) && editedFrom.has(back) && !seen.has(back)) seen.add(back), (back = editedFrom.get(back));
    for (const id of seen) if (!items.some((x) => x.id === id)) editedFrom.delete(id);
    S.pane = items.some((x) => x.id === back) ? back : (items.find((x) => x.a) || items[0])?.id ?? null;
  }
  store.set('pane', S.pane);
  const plus = (title, run) => h('button', { class: 'icon tl-add', title, onclick: (e) => (e.stopPropagation(), run()) }, '+');
  $('#term-list').replaceChildren(
    ...groups.map((g) =>
      h(
        'div',
        { class: `tl-grp${g.p ? '' : ' shells'}${g.unit ? ' unit' : ''}`, style: g.p ? `--pc:${colourOf(g.p)}` : '' },
        g.unit
          ? h('div', { class: 'tl-h tl-unit', title: `${g.unit} ${g.p.st.tasks[g.unit]?.title ?? ''}: a task you coordinate in ${planTitle(g.p)} · open it`, onclick: () => openTask(g.p, g.unit) }, h('span', { class: 'mk' }), h('span', { class: 'sup' }, `${planTitle(g.p)} ›`), h('span', { class: 'tid' }, g.unit), h('span', { class: 'pname' }, g.p.st.tasks[g.unit]?.title ?? ''))
          : g.p
          ? h('div', { class: 'tl-h', title: `${planTitle(g.p)} · ${g.p.project.name} · open the plan`, onclick: () => openPlan(g.p) }, h('span', { class: 'mk' }), h('span', { class: 'pname' }, planTitle(g.p)), sharedChip(g.p), plus(`a new shell in ${shortPath(g.p.project.dir)}`, () => newShell(g.p)))
          : g.drafts
            ? h('div', { class: 'tl-h', title: 'coordinators talking a new plan through with you: the plan shows once they create it' }, h('span', { class: 'pname' }, 'New plans'), plus('another new plan', () => openNewPlan()))
            : h('div', { class: 'tl-h', title: 'shells of no plan' }, h('span', { class: 'pname' }, 'Shells'), plus('a new shell in your home folder (ctrl+shift+`)', () => newShell())),
        g.items.map((x) =>
          h(
            'div',
            { class: `tl-item${x.id === S.pane ? ' on' : ''}${x.a ? '' : ' off'}${x.sh ? ' sh' : ''}`, title: x.sh ? `${x.sh.name} · ${x.sh.cwd} · ${shellState(x.sh)}` : x.a ? `${x.a.name} · ${x.a.kind ?? ''}${x.a.herdr ? ` · herdr pane ${x.a.handle.slice(6)}` : ''} · ${x.a.status} ${ago(x.a.since)}` : 'no coordinator runs this plan', onclick: () => showTerminal(x.id, !!x.a && !x.a.exited) },
            h('span', { class: `dot ${x.a?.status ?? 'off'}` }),
            h('span', { class: 'l' }, termLabel({ ...x, unit: g.unit }, g.p)),
            x.sh ? h('span', { class: 'who' }, x.sh.fg ? h('span', { class: 'fg' }, x.sh.fg) : '', h('button', { class: 'icon tl-x', title: x.sh.exited ? 'remove it' : 'end this shell', onclick: (e) => (e.stopPropagation(), closeShell(x.sh)) }, '×')) : h('span', { class: 'who' }, x.a ? [x.a.name, x.a.herdr ? h('span', { class: 'hd', title: 'runs in a herdr pane: mirrored here (herdr keeps its size)' }, ' herdr') : ''] : g.p.coordinator?.away ? 'elsewhere' : 'not running'),
          ),
        ),
        !g.p && !g.drafts && !g.items.length ? h('div', { class: 'tl-empty' }, h('a', { onclick: () => newShell() }, '+ new shell'), ' in your home folder') : '',
      ),
    ),
  );
  const x = items.find((y) => y.id === S.pane);
  const head = $('#term-title');
  const body = $('#tbody');
  let ph = body.querySelector(':scope > .placeholder');
  const sep = () => h('span', { class: 'sep' }, '›');
  // a task you coordinate: its crumb after the plan's
  const unitCrumb = (y) => (y?.unit && y.p ? [h('span', { class: 'click', title: 'open the task', onclick: () => openTask(y.p, y.unit) }, `${y.unit} ${y.p.st.tasks[y.unit]?.title ?? ''}`), sep()] : []);
  if (x && !x.a && x.unit) {
    terms.clear(body);
    setTermPlan(x.p);
    head.replaceChildren(h('span', { class: 'pchip click', title: `the plan ${planTitle(x.p)} · open it`, onclick: () => openPlan(x.p) }, planTitle(x.p)), sharedChip(x.p), sep(), ...unitCrumb(x), h('b', {}, 'Coordinator'), h('span', { class: 'dim' }, '  not running'));
    if (!ph) body.append((ph = h('div', { class: 'placeholder' })));
    ph.replaceChildren(h('div', {}, `No coordinator runs for ${x.unit}.`), h('div', {}, h('button', { class: 'btn primary', onclick: () => coordinator(x.p, false, x.unit) }, 'Start coordinator')));
    ph.style.display = '';
    return;
  }
  if (!x || !x.a) {
    terms.clear(body);
    const p = x?.p;
    setTermPlan(p);
    head.replaceChildren(...(p ? [h('span', { class: 'pchip click', title: `the plan ${planTitle(p)} · ${p.project?.name ?? ''} · open it`, onclick: () => openPlan(p) }, planTitle(p)), sharedChip(p), sep(), h('b', {}, 'Coordinator'), h('span', { class: 'dim' }, '  not running')] : ['No terminal']));
    if (!ph) body.append((ph = h('div', { class: 'placeholder' })));
    const exited = p?.agents?.find((a) => a.role === 'coordinator' && !a.focus && a.exited);
    ph.replaceChildren(
      ...(p
        ? [h('div', {}, p.coordinator?.away ? `${p.coordinator.id} runs elsewhere (herdr, another machine).` : exited ? `The coordinator’s session ended (exit ${exited.code}).` : 'No coordinator runs for this plan.'), p.coordinator?.away ? '' : h('div', {}, h('button', { class: 'btn primary', onclick: () => coordinator(p, false) }, 'Start coordinator'))]
        : [h('div', {}, 'No agents run. Start a plan’s coordinator from In flight.')]),
    );
    ph.style.display = '';
    return;
  }
  if (ph) ph.style.display = 'none';
  setTermPlan(x.p);
  if (x.draft) {
    setTermPlan(null);
    head.replaceChildren(h('b', {}, 'New plan'), h('span', { class: 'mono path', title: x.draft.dir }, `  ${shortPath(x.draft.dir)}`), h('span', { class: 'dim' }, `   ${x.a.name}${x.a.kind ? ` · ${x.a.kind}` : ''} · `), h('span', { class: `dot ${x.a.status}` }), h('span', { class: 'dim' }, ` ${x.a.status} · the plan shows once it is created`));
    return placeInPanel(x.id, body);
  }
  if (x.sh) {
    head.replaceChildren(
      ...(x.p ? [h('span', { class: 'pchip click', title: `the plan ${planTitle(x.p)} · ${x.p.project?.name ?? ''} · open it`, onclick: () => openPlan(x.p) }, planTitle(x.p)), sharedChip(x.p), sep()] : []),
      h('b', {}, 'Shell'),
      h('span', { class: 'mono path', title: x.sh.cwd }, `  ${shortPath(x.sh.cwd)}`),
      h('span', { class: 'dim' }, `   ${x.sh.name} · `),
      h('span', { class: `dot ${x.sh.status}` }),
      h('span', { class: 'dim' }, ` ${shellState(x.sh)}`),
    );
    return placeInPanel(x.id, body);
  }
  head.replaceChildren(
    h('span', { class: 'pchip click', title: `the plan ${planTitle(x.p)} · ${x.p.project?.name ?? ''} · open it`, onclick: () => openPlan(x.p) }, planTitle(x.p)), sharedChip(x.p),
    sep(),
    ...unitCrumb(x),
    x.a.task ? h('b', { class: 'click', title: 'open the task', onclick: () => openTask(x.p, x.a.task) }, termLabel(x, x.p)) : h('b', {}, termLabel(x, x.p)),
    h('span', { class: 'dim' }, `   ${x.a.name}${x.a.kind ? ` · ${x.a.kind}` : ''} · `),
    h('span', { class: `dot ${x.a.status}` }),
    h('span', { class: 'dim' }, ` ${x.a.status} ${ago(x.a.since)}`),
  );
  placeInPanel(x.id, body);
}
/**
 * The panel's terminal: placed, unless a workspace shows it on screen now (Shells' pane) and
 * this is a redraw; showTerminal takes it (S.steal). Else a line saying where it is.
 */
function placeInPanel(id, body) {
  const steal = S.steal === id;
  S.steal = null;
  let ph = body.querySelector(':scope > .term-elsewhere');
  if (terms.place(id, body, { soft: !steal })) return ph?.remove();
  terms.clear(body);
  if (!ph) body.append((ph = h('div', { class: 'term-elsewhere' })));
  ph.replaceChildren(h('div', {}, 'This terminal shows in a workspace now.'), h('div', {}, h('button', { class: 'btn', onclick: () => showTerminal(id, true, { here: true }) }, 'Show it here')));
}
/** The plan of the terminal shown: its colour on the terminal's left edge (as on its boxes and the details). */
function setTermPlan(p) {
  const el = $('#term-main');
  p ? el.style.setProperty('--pl', colourOf(p)) : el.style.removeProperty('--pl');
}
/**
 * Show a terminal in the panel; in a workspace that shows terminals itself ("terminals":
 * true, Shells: no panel there), in that workspace.
 */
function showTerminal(id, focus = false, { here = false } = {}) {
  if (!id) return toast('no terminal for this', true);
  const own = !here && !id.startsWith('ph#') && ws.shower(ws.current());
  if (own) return void Promise.resolve(own(id)).catch((e) => toast(e.message, true));
  if (document.body.classList.contains('terms-hidden')) toggleTerminals(true);
  S.pane = id;
  S.steal = id;
  renderTerminals();
  // a coordinator's terminal: its plan looked at
  sawTerminal(id);
  if (focus && !id.startsWith('ph#')) requestAnimationFrame(() => terms.focus(id));
}
/** A coordinator's terminal looked at (shown, clicked into): its plan's news are read. */
function sawTerminal(id) {
  const p = S.ov && id ? openPlans().find((x) => coordAgentOf(x)?.handle === id) : null;
  if (p) sawPlan(p);
}
// a click into the terminal shown (it may have been on screen already: that is not looking)
$('#terminals').addEventListener('pointerdown', (e) => e.target.closest?.('.xterm') && sawTerminal(S.pane), true);
// typing in it, too (you were in it already when the news came)
$('#terminals').addEventListener('keydown', (e) => e.target.closest?.('.xterm') && sawTerminal(S.pane), true);
/**
 * The terminal panel shown or hidden, remembered per workspace (docs/shells-design.md §1); a
 * workspace that shows terminals itself starts without it. `save: false`: not remembered.
 */
function toggleTerminals(show = document.body.classList.contains('terms-hidden'), { save = true } = {}) {
  if (ws.solo() || ownTerminals()) show = false; // a workspace in a window of its own, or one that shows terminals itself: no panel
  if (ownTerminals()) save = false;
  document.body.classList.toggle('terms-hidden', !show);
  document.body.classList.remove('terms-max');
  if (save && !ws.solo()) store.set('termsWs', { ...store.get('termsWs', {}), [ws.current()]: show ? 'shown' : 'hidden' });
  if ($('#rail')) renderRail();
  if (show && S.ov) renderTerminals(); // what it shows now (a workspace may have shown its terminal meanwhile)
  requestAnimationFrame(() => terms.refit());
}

/** A workspace that shows terminals itself ("terminals": true, Shells): the frame's terminal panel is not there. */
const ownTerminals = (name = ws.current()) => !!ws.list().find((x) => x.name === name)?.terminals;
/** The terminal panel as it was left in workspace `name`; none where the workspace shows terminals itself. */
function termsFor(name) {
  const m = store.get('termsWs', {});
  const pref = m[name] ?? (store.get('terms', '') === 'hidden' ? 'hidden' : 'shown');
  const show = pref !== 'hidden' && !ws.solo() && !ownTerminals(name);
  if (show === document.body.classList.contains('terms-hidden')) toggleTerminals(show, { save: false });
}

// ---------------------------------------------------------------- the panels
function render() {
  if (!S.ov) return;
  if (pressing()) return void afterPress(render); // not under a click (util.js)
  trackTurns(); // first: what is new from the coordinators (seen already if you are there), before anything shows it
  renderNeeds();
  renderPlans();
  renderFlight();
  renderTerminals();
  renderRail();
  drawer.refresh();
  peek.refresh();
  renderSummary();
  notifyCheck();
  ws.changed();
  if (ws.needsOpen() && !openPlans().filter(inFocus).some(needsOf)) ws.toggleNeeds(false);
}
/**
 * The top bar: what needs you (in front, in colour), what is in progress, the plans; in focus
 * the focused plan, and what needs you in the others (a click: which, and go there).
 */
// ---------------------------------------------------------------- news from the coordinators
// A plan has news when its coordinator answered you (atf plan reply) or ended a turn (busy at
// least NEWS_TURN_MS, then idle) since you last looked at the plan: its details, its
// coordinator's terminal, the reply. Shown in the top bar (every workspace) and on its head
// in In flight; nothing to switch on or off.
/** What a plan's news says, a reply or not (the reply is what it opens): its coordinator ended its turn. */
const NEWS_WHAT = { reply: 'ended its turn', turn: 'ended its turn' };
const NEWS_TURN_MS = 2_000; // (a quick answer counts: opencode's take a few seconds; shorter is status flicker)
const seenAt = new Map(Object.entries(store.get('planSeen', {}))); // plan key -> when you last looked (ms)
const turnEnd = new Map(Object.entries(store.get('turnEnded', {}))); // plan key -> when its coordinator last ended a turn
const busy = new Map(); // plan key -> since when its coordinator works (this page saw it)
const toldNews = new Set(); // news already toasted (key|ts)
function newsOf(p) {
  const r = repliesOf(p)[0];
  const rts = r ? Date.parse(r.ts) : 0;
  const tts = turnEnd.get(p.key) || 0;
  const ts = Math.max(rts, tts);
  if (!ts || ts <= (seenAt.get(p.key) || 0)) return null;
  return { kind: rts >= tts ? 'reply' : 'turn', ts, reply: r ?? null };
}
/** You looked at the plan: its news are read. */
function sawPlan(p) {
  if (!p?.key || !p.attention) return; // a closed plan (its summary only until loaded): no news
  const had = newsOf(p);
  seenAt.set(p.key, Date.now());
  store.set('planSeen', Object.fromEntries(seenAt));
  if (had) renderSummary(), renderFlight();
}
/**
 * You look at the plan right now: its details open in this page, the page in front. (Not its
 * coordinator's terminal merely shown in the terminal panel: that is there in every workspace.)
 */
const lookingAt = (p) => !document.hidden && document.hasFocus() && ((drawer.isOpen() && drawer.current()?.pk === p.key) || (peek.isOpen() && peek.current()?.pk === p.key) || inCoordTerminal(p));
/** Your keys go to the plan's coordinator's terminal (you are in it, not merely shown it). */
const inCoordTerminal = (p) => !!coordAgentOf(p) && S.pane === coordAgentOf(p).handle && !!document.activeElement?.closest?.('#terminals .xterm');
/** The coordinators' turns, from their live status (working, then not): a turn ended. */
function trackTurns() {
  const now = Date.now();
  for (const p of openPlans()) {
    const st = coordAgentOf(p)?.status ?? 'off';
    if (st === 'working') {
      if (!busy.has(p.key)) busy.set(p.key, now);
    } else {
      const since = busy.get(p.key);
      busy.delete(p.key);
      if (since && now - since >= NEWS_TURN_MS) {
        turnEnd.set(p.key, now);
        store.set('turnEnded', Object.fromEntries(turnEnd));
      }
    }
    // (also while it works: its reply comes in before its turn ends)
    // news as it comes: seen if you are looking at the plan then, else said; after that it
    // stays until you look (open its details, its reply, its coordinator's terminal)
    const n = newsOf(p);
    const k = n && `${p.key}|${n.ts}`;
    if (n && !toldNews.has(k)) {
      toldNews.add(k);
      if (S.ovLoaded && lookingAt(p)) seenAt.set(p.key, now), store.set('planSeen', Object.fromEntries(seenAt));
      else if (S.ovLoaded) toast(`${planTitle(p)}: its coordinator ${NEWS_WHAT[n.kind]}`);
    }
  }
  S.ovLoaded = true;
}
/** A plan's news shown: the reply, else its coordinator's terminal. */
function openNews(p) {
  const n = newsOf(p);
  if (n?.reply && n.kind === 'reply') openItem(n.reply, p, { float: true });
  else openCoordinator(p);
  sawPlan(p);
}
/** The top bar: ↩ N while coordinators have news; a click lists them. */
function newsButton() {
  const ps = openPlans().filter(inFocus).map((p) => ({ p, n: newsOf(p) })).filter((x) => x.n).sort((a, b) => b.n.ts - a.n.ts);
  if (!ps.length) return '';
  return h(
    'button',
    { class: 'pill news', title: 'coordinators that ended their turn since you last looked at their plan: click to see (its reply, if it wrote one, else its terminal)' },
    h('b', {}, '↩ ', String(ps.length)),
    ` new from coordinator${ps.length === 1 ? '' : 's'}`,
    // (onclick below: the menu needs the event)
  );
}
addEventListener('click', (e) => {
  if (!e.target.closest?.('.pill.news')) return;
  const ps = openPlans().filter(inFocus).map((p) => ({ p, n: newsOf(p) })).filter((x) => x.n).sort((a, b) => b.n.ts - a.n.ts);
  if (ps.length === 1) return openNews(ps[0].p); // one: straight to it
  menu(e, [...ps.map(({ p, n }) => ({ label: `${planTitle(p)} · ${NEWS_WHAT[n.kind]} ${ago(n.ts)} ago`, run: () => openNews(p) })), null, { label: 'Mark all as seen', run: () => ps.forEach(({ p }) => sawPlan(p)) }]);
});
function renderSummary() {
  trackTurns(); // (also redrawn on its own, e.g. as a reply comes in: the news checked first, you may be there)
  const all = openPlans();
  const n = all.reduce((a, p) => a + needsOf(p), 0);
  const what = ws.solo() ? `${ws.list().find((w) => w.name === ws.solo())?.title ?? ws.solo()} · ATF` : 'ATF';
  document.title = n ? `(${n}) ${what}` : what;
  const fp = S.focus ? all.find((p) => p.id === S.focus) ?? null : null;
  const vis = all.filter(inFocus);
  // focused on a task you coordinate: what is its, here; the rest of the plan's, elsewhere
  const here = vis.reduce((a, p) => a + needsShown(p).length, 0) + (S.focus ? 0 : invitesShown().length); // invites to shared plans too
  const others = all.filter((p) => (!inFocus(p) && needsOf(p)) || (inFocus(p) && needsShown(p).length < needsOf(p)));
  const outside = (p) => needsOf(p) - (inFocus(p) ? needsShown(p).length : 0);
  const running = vis.reduce((a, p) => a + workOf(p).length, 0);
  const showNeeds = () => (ws.current() !== 'cockpit' ? ws.toggleNeeds(true) : (shown('needs') || togglePanel('needs', true), $('#needs .body').scrollTo({ top: 0 })));
  // who you are (what ATF records your work as)
  const you = S.ov?.person;
  if (!teamOn() && S.lens !== 'mine') S.lens = 'mine';
  renderMe(teamOn(), you);
  // the lens: the whole view, yours or the whole plan (V)
  $('#lens').replaceChildren(...(teamOn() ? ['mine', 'plan'] : []).map((l) => h('button', { class: S.lens === l ? 'on' : '', title: l === 'mine' ? 'Mine: what is yours (V)' : 'Whole plan: everything open on it, by whom it waits for (V)', onclick: () => S.lens !== l && setLens(l) }, l === 'mine' ? 'Mine' : 'Whole plan')));
  $('#summary').replaceChildren(
    S.focus
      ? h('span', { class: 'focus', style: fp ? `--pc:${colourOf(fp)}` : '', title: 'only this plan shows: click for the focus menu (F): all plans, a new tab, a window', onclick: (e) => fp && focusMenu(fp, e.currentTarget) }, h('span', { class: 'mk' }), h('span', { class: 'fl' }, 'Focus'), h('b', {}, fp ? planTitle(fp) : `${S.focus} (not open)`), fp && S.focusTask ? h('span', { class: 'ftask' }, ` › ${S.focusTask} ${fp.st.tasks[S.focusTask]?.title ?? ''}`) : '', h('button', { class: 'icon', title: 'show all plans (F F)', onclick: (e) => (e.stopPropagation(), setFocus(null)) }, '×'))
      : '',
    h('button', { class: `pill needs${here ? ' hot' : ''}`, title: here ? 'what needs you: Needs you' : 'nothing waits for you', onclick: showNeeds }, h('b', {}, here || '✓'), h('span', { class: 'lbl' }, here ? ` need${here === 1 ? 's' : ''} you${S.focus ? ' here' : ''}` : S.focus ? ' nothing needs you here' : ' nothing needs you')),
    newsButton(),
    others.length
      ? h('button', { class: 'pill other', title: 'what needs you in the plans out of focus: go there', onclick: (e) => menu(e, [...others.map((p) => ({ label: `${planTitle(p)}${inFocus(p) ? ` (outside ${S.focusTask})` : ''}: ${outside(p)} need${outside(p) === 1 ? 's' : ''} you`, run: () => setFocus(p) })), null, { label: 'Show all plans', key: 'F', run: () => setFocus(null) }]) }, h('b', {}, others.reduce((a, p) => a + outside(p), 0)), h('span', { class: 'lbl' }, ' in other plans'))
      : '',
    h('span', { class: 'stat', title: `${running} in progress` }, h('span', { class: `dot ${running ? 'working' : 'off'}` }), h('b', {}, running), h('span', { class: 'lbl' }, ' in progress')),
    S.focus ? '' : h('span', { class: 'stat dim', title: `${all.filter((p) => !paused(p)).length} open plan${all.filter((p) => !paused(p)).length === 1 ? '' : 's'}${all.some(paused) ? `, ${all.filter(paused).length} paused` : ''}` }, h('b', {}, all.filter((p) => !paused(p)).length), h('span', { class: 'lbl' }, ` open plan${all.filter((p) => !paused(p)).length === 1 ? '' : 's'}`, all.some(paused) ? ` · ${all.filter(paused).length} paused` : '')),
    ...quotaMeters(),
  );
}
// ---------- the top bar's meters: how much of your subscription's allowance is used ----------
// (quota.mjs: Copilot's, as GitHub tells its editors). Asked on load and every 5 minutes (the
// server asks GitHub at most as often); a click asks again. Nothing when there is none.
async function loadQuota(force = false) {
  try {
    S.quota = await api(`quota${force ? '?force=1' : ''}`);
  } catch {
    S.quota = null;
  }
  if (S.ov) renderSummary();
}
setTimeout(() => loadQuota(), 1500);
setInterval(() => loadQuota(), 5 * 60e3);
function quotaMeters() {
  const q = S.quota;
  if (!q || q.off) return [];
  if (q.error) return [h('button', { class: 'pill meter dim', title: `Copilot allowance: ${q.error} (a click: ask again)`, onclick: () => loadQuota(true) }, 'Copilot ?')];
  const n = (x) => (x >= 10 ? Math.round(x).toLocaleString() : (Math.round(x * 10) / 10).toString());
  return (q.meters ?? []).map((m) => {
    const unit = m.unit === 'credits' ? 'cr' : 'req';
    const share = m.limit ? Math.min(1, (m.used ?? 0) / m.limit) : null;
    const level = m.exhausted || (share ?? 0) >= 0.9 ? 'hot' : (share ?? 0) >= 0.75 ? 'warm' : '';
    const reset = m.reset ? new Date(m.reset).toLocaleDateString([], { day: 'numeric', month: 'short' }) : null;
    const title = [
      `${m.label}${m.plan ? ` (${m.plan})` : ''}: ${m.used != null ? n(m.used) : '?'} ${m.unit}${m.limit ? ` of ${n(m.limit)} used${m.percentLeft != null ? `, ${Math.round(m.percentLeft)}% left` : ''}` : m.unlimited ? ' used: no limit of your own (your organisation’s pool)' : ' used'}`,
      m.exhausted ? 'the allowance is used up' + (m.overage ? ': more is billed as overage' : '') : m.overage ? 'more than the allowance: billed as overage' : '',
      reset ? `starts again ${reset}` : '',
      `as GitHub tells its editors${m.at ? `, at ${new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''} · a click: ask again`,
    ].filter(Boolean).join('\n');
    // as a pie ([web] quota_view): the share used, short; the numbers are in the tooltip
    if (q.view === 'pie' && share != null) {
      const pct = share > 0 && share < 0.01 ? '<1%' : `${share < 1 ? Math.min(99, Math.round(share * 100)) : 100}%`;
      return h('button', { class: `pill meter ${level}`, title, onclick: () => loadQuota(true) },
        h('span', { class: 'mpie', style: `--used:${(share * 100).toFixed(1)}%` }),
        h('b', {}, m.exhausted ? 'used up' : pct));
    }
    return h('button', { class: `pill meter ${level}`, title, onclick: () => loadQuota(true) },
      h('span', { class: 'lbl' }, m.label),
      share != null ? h('span', { class: 'mbar' }, h('i', { style: `width:${(share * 100).toFixed(1)}%` })) : '',
      m.exhausted ? h('b', {}, 'used up') : [h('b', {}, m.used != null ? n(m.used) : '?'), m.limit ? ` / ${n(m.limit)} ${unit}` : ` ${unit}${m.unlimited ? ' · pooled' : ''}`]);
  });
}
/** The cockpit's rows show what the inspector shows. */
function markOpen() {
  const v = (peek.isOpen() && peek.current()) || drawer.current();
  const keys = new Set(v ? [v.key, v.task ? `task#${v.pk}#${v.task}` : `plan#${v.pk}`] : []);
  for (const el of document.querySelectorAll('[data-open]')) el.classList.toggle('open', keys.has(el.dataset.open));
}
/** A plan's section header: its name and project, first. */
/** A project's folder for people: the home directory as ~. */
function shortPath(dir) {
  const home = S.ov?.home;
  return dir && home && (dir === home || dir.startsWith(home + '/')) ? '~' + dir.slice(home.length) : dir ?? '';
}
function planHead(p, extra = []) {
  return h(
    'div',
    { class: 'grp-h', title: `${planTitle(p)} · open the plan`, onclick: () => openPlan(p) },
    h('span', { class: 'mk' }),
    h('span', { class: 'pname' }, planTitle(p)),
    h('span', { class: 'proj', title: `project ${p.project.name}: ${shortPath(p.project.dir)}` }, p.project.name),
    sharedChip(p),
    h('span', { class: 'right' }, coordChip(p), extra, muteButton(p), focusButton(p)),
  );
}
/** ⇄ on a shared plan's header: how many people are on it; who shared it, when, its sync, on hover. */
function sharedChip(p) {
  const sh = p?.team?.shared;
  if (!sh) return '';
  const tm = p.team;
  const name = (e) => (e ? tm.names?.[e] ?? e : '?');
  const left = new Set(tm.left ?? []); // left the plan (src/leave.mjs): named, not counted
  const people = Object.keys(tm.names ?? {}).filter((e) => !left.has(e));
  const sync = sh.error ? `sync failing: ${sh.error}` : sh.syncedAt ? `synced ${ago(sh.syncedAt)} ago` : 'not synced yet';
  const tip = [`shared with your team · by ${sh.by === tm.me ? 'you' : name(sh.by)}${sh.at ? `, ${ago(sh.at)} ago` : ''}`, `people: ${people.map(name).join(', ') || '—'}`, ...(left.size ? [`left: ${[...left].map(name).join(', ')}`] : []), sync].join('\n');
  return h('span', { class: `shchip${sh.error ? ' err' : ''}`, title: tip }, '⇄', people.length > 1 ? ` ${people.length}` : '');
}
/** In flight's plan head: with news from its coordinator, its part of the border lit and the chip saying what. */
function flightHead(p, extra) {
  const head = planHead(p, extra);
  const n = newsOf(p);
  if (n) {
    head.classList.add('news');
    head.querySelector('.cchip')?.replaceWith(newsChip(p, n));
  }
  return head;
}
/** ◎ on a plan's header: only this plan (again: all of them). */
const focusButton = (p) =>
  h('button', { class: `icon focusb${S.focus === p.id && !S.focusTask ? ' on' : ''}`, title: `${S.focus === p.id ? 'show all plans again' : 'focus on this plan: the others out of sight'} · shift+click: the focus menu (a new tab, a window) · F`, onclick: (e) => (e.stopPropagation(), e.shiftKey ? focusMenu(p, e.currentTarget) : setFocus(S.focus === p.id ? null : p)) }, '◎');
/** ◎ on a task you coordinate: it alone (its card, its needs, its terminals), as a plan today. */
const unitFocusButton = (p, tid) => {
  const on = S.focus === p.id && S.focusTask === tid;
  return h('button', { class: `icon focusb${on ? ' on' : ''}`, title: on ? 'show everything again' : `focus on ${tid}: only it shows, as a plan of its own`, onclick: (e) => (e.stopPropagation(), setFocus(on ? null : p, on ? null : tid)) }, '◎');
};
/**
 * The plan's coordinator, one click away wherever the plan shows: its dot and name; a
 * click opens its terminal (none running: the terminal's place for it, with "Start").
 */
function coordState(p) {
  const ca = coordAgentOf(p);
  const waits = (p.attention?.mine ?? []).some((it) => it.kind === 'coordinator' || (it.kind === 'prompt' && it.actor === p.coordinator?.id));
  if (ca) return { ca, cls: waits ? 'blocked' : ca.status, text: ca.name, tip: `coordinator ${ca.name} · ${waits ? 'waits for you' : `${ca.status} ${ago(ca.since)}`}` };
  if (p.coordinator?.away) return { cls: 'idle', text: `${p.coordinator.id} elsewhere`, tip: `coordinator ${p.coordinator.id} runs elsewhere (herdr, another machine)` };
  return { cls: 'off', text: 'no coordinator', tip: 'no coordinator runs this plan: open its place in the terminal to start one' };
}
function openCoordinator(p) {
  const c = coordState(p);
  if (p.coordinator?.away && !c.ca) return toast(c.tip, true);
  showTerminal(c.ca ? c.ca.handle : `ph#${p.key}`, !!c.ca);
}
function coordChip(p) {
  const c = coordState(p);
  // none running: the dot alone (the plan's name keeps the room; the tooltip says it)
  return h('span', { class: `cchip${c.ca ? '' : ' off'}${c.cls === 'blocked' ? ' waits' : ''}`, title: `${c.tip} (C)`, onclick: (e) => (e.stopPropagation(), openCoordinator(p)) }, h('span', { class: `dot ${c.cls}` }), c.ca ? c.text : '');
}
/** In flight's chip while the coordinator has news for you: what it is, in place of its name; a click shows it. */
function newsChip(p, n) {
  const what = NEWS_WHAT[n.kind];
  return h('span', { class: 'cchip cnews', title: `its coordinator ${what} ${ago(n.ts)} ago, since you last looked at this plan: click to see${n.reply ? ` (${first(mdPlain(n.reply.message), 120)})` : ''}`, onclick: (e) => (e.stopPropagation(), openNews(p)) }, '↩ ', what);
}
/** The plan you are at: the details', else the one in focus, else the shown terminal's, else the first that needs you. */
function currentPlan() {
  const v = drawer.current();
  if (v?.pk) return planByKey(v.pk);
  if (ws.current() !== 'cockpit') {
    let key = null;
    try {
      key = wsContext.get(ws.current())?.()?.plan;
    } catch {}
    const p = key && planByKey(key);
    if (p) return p;
  }
  if (S.focus) {
    const f = openPlans().find((p) => p.id === S.focus);
    if (f) return f;
  }
  const x = termGroups().find((g) => g.p && g.items.some((i) => i.id === S.pane));
  return x?.p ?? planOrder()[0] ?? null;
}
/** Draw a panel's body again, keeping its scroll and what is being typed in it. */
function redraw(body, kids) {
  const ta = document.activeElement?.tagName === 'TEXTAREA' && body.contains(document.activeElement) ? document.activeElement : null;
  const sel = ta ? [ta.dataset.k, ta.selectionStart, ta.selectionEnd] : null;
  const top = body.scrollTop;
  body.replaceChildren(...kids);
  body.scrollTop = top;
  markNav(); // the keyboard's cursor in the lists, again on its row
  if (sel) {
    const nta = body.querySelector(`textarea[data-k="${CSS.escape(sel[0])}"]`);
    if (nta) (nta.focus(), nta.setSelectionRange(sel[1], sel[2]));
  }
}

// ---------------------------------------------------------------- Needs you
function needLabel(it, p) {
  const t = it.task ? p.st.tasks[it.task] : null;
  if (it.kind === 'coordinator' || it.kind === 'prompt') return [h('b', {}, it.actor), it.task ? `on ${it.task} ` : '', h('span', { class: 'dim' }, NEED[it.kind][1])];
  // a question: who asks you (the question itself below, in full: needItem); the task it is on after it
  if (it.kind === 'question') return [h('b', {}, it.task), h('span', { class: 'asks' }, 'asks you'), t ? h('span', { class: 'dim' }, ` · ${t.title}`) : ''];
  if (it.kind === 'permission') return [h('b', {}, it.actor), it.task ? `on ${it.task} ` : '', h('span', { class: 'asks' }, 'asks to run')];
  if (it.kind === 'coordinator-question') return [h('span', { class: 'asks' }, 'The coordinator asks you')];
  if (it.kind === 'plan-question') return [h('b', {}, it.question), h('span', { class: 'asks' }, 'for you'), h('span', { class: 'dim' }, ` · asked by ${askerOf(p, it)}`)];
  if (it.kind === 'taken') return [h('b', {}, it.task), h('span', { class: 'asks' }, `taken over by ${whoOf(p, it.by)}`), t ? h('span', { class: 'dim' }, ` · ${t.title}`) : ''];
  if (it.kind === 'held') return [h('b', {}, it.doc ? `docs/${it.path}` : it.path), h('span', { class: 'asks' }, 'not shared'), h('span', { class: 'dim' }, it.reason === 'no-gitleaks' ? ' · gitleaks is not installed' : ' · it may hold a secret')];
  if (it.kind === 'conflict') return [h('b', {}, it.conflict), ' ', it.task ? h('b', {}, it.task) : '', h('span', { class: 'dim' }, ' changed at once, out of sync')];
  // a reply (in the replies, below what needs you): whose
  if (it.kind === 'plan-reply') return [h('b', {}, it.actor ?? 'the coordinator'), h('span', { class: 'dim' }, `answered you · coordinator of ${planTitle(p)}`)];
  if (t) return [h('b', {}, t.id), parentPath(p, t), t.title];
  return [NEED[it.kind]?.[1] ?? it.kind];
}
/** Write right here: an answer, a change request, a closing note. */
function inline(it, p, action, label, button, optional = false) {
  return () => {
    S.compose = { nkey: it.nkey, action, p, task: it.task ?? null, label, button, optional };
    renderNeeds();
    (drawer.refresh((v) => v.kind === 'need'), peek.refresh((v) => v.kind === 'need'));
    requestAnimationFrame(() => ($(`#needs-peek.on textarea[data-k="${CSS.escape(it.nkey)}"]`) ?? $(`#drawer.on textarea[data-k="${CSS.escape(it.nkey)}"]`) ?? $(`#needs textarea[data-k="${CSS.escape(it.nkey)}"]`))?.focus());
  };
}
function actionsOfNeed(it, p, { inDetails = false } = {}) {
  // while one of its actions is on its way: its buttons wait, the pressed one says so
  const wait = S.pending.get(it.nkey);
  // in its details, what its tabs open (its task or plan, Live) is no button of its own
  const b = (label, run, primary = false) =>
    inDetails && ['Open', 'Open the plan', 'Live'].includes(label) ? '' : h(
      'button',
      { class: `${inDetails ? 'btn' : ''}${primary ? (inDetails ? ' primary' : 'primary') : ''}${wait === label ? ' working' : ''}`, disabled: wait ? true : null, onclick: (e) => (e.stopPropagation(), run()) },
      wait === label ? `${label}…` : label,
    );
  const once = (label, fn) => () => pendingRun(it, label, fn);
  const open = () => openItem(it, p);
  switch (it.kind) {
    case 'your-review':
      return [b('Approve', once('Approve', () => act('approve', p, it.task).then((ok) => ok && settled(it))), true), b('Request changes', inline(it, p, 'changes', `What should change in ${it.task}?`, 'Send change request')), b('Open', open)];
    case 'your-task':
      return [b('Done', inline(it, p, 'finish', `${it.task} done: anything to say? (optional)`, 'Mark done', true), true), b('Open', open)];
    case 'question':
      return [b('Answer', inline(it, p, 'note', `Your answer on ${it.task}`, 'Send answer'), true), b('Open', open)];
    case 'permission': {
      // answered here or in its terminal: the first answer counts
      const a = agentOf(p, it.actor);
      // for the session: what it names (`npm` commands, all file changes) is not asked again
      const allow = (session) => () => act('allow', p, it.task, null, null, it.permission, session ? { session: true } : {}).then((ok) => ok && settled(it));
      return [b('Allow', once('Allow', allow(false)), true), ...(it.session ? [b('Allow for session', once('Allow for session', allow(true)))] : []), b('Deny', inline(it, p, 'deny', `Deny: why not? (optional; for the record)`, 'Deny', true)), ...(a ? [b('Terminal', () => showTerminal(a.handle, true))] : [])];
    }
    case 'plan-reply':
      return [b('Seen', once('Seen', () => act('plan-seen', p).then((ok) => ok && settled(it))), true), b('Reply', inline(it, p, 'plan-note', 'Your message, for the coordinator', 'Send')), b('Open the plan', open)];
    case 'coordinator-question':
      // its coordinator's question to you (Q4): answered, or dropped with why (for it, as an answer)
      if (it.question) return [b('Answer', inline(it, p, 'answer-question', 'Your answer, for the coordinator', 'Send answer'), true), b('Drop', inline(it, p, 'drop-question', `Drop it: why does it no longer need an answer? (for the coordinator)`, 'Drop')), b('Open the plan', open)];
      return [b('Answer', inline(it, p, 'plan-note', 'Your answer, for the coordinator', 'Send answer'), true), b('Open the plan', open)];
    case 'plan-question':
      // nobody's yet (from the whole plan): take it up, or answer it right away
      if (!it.whose && String(it.nkey).startsWith('o|')) return [b('Take it', once('Take it', () => act('question-for', p, null, null, undefined, it.question, { for: p.team?.me ?? S.ov.human ?? 'human' }).then((ok) => ok && settled(it))), true), b('Answer', inline(it, p, 'answer-question', `Your answer to ${it.question}`, 'Send answer')), b('Drop', inline(it, p, 'drop-question', `Drop ${it.question}: why does it no longer need an answer?`, 'Drop')), b('Open the plan', open)];
      return [b('Answer', inline(it, p, 'answer-question', `Your answer to ${it.question}`, 'Send answer'), true), b('Drop', inline(it, p, 'drop-question', `Drop ${it.question}: why does it no longer need an answer?`, 'Drop')), b('Open the plan', open)];
    case 'conflict':
      return [b('Settled', inline(it, p, 'resolve-conflict', `${it.conflict}: what you checked or changed (optional)`, 'Mark settled', true), true), ...(it.task ? [b('Open', () => openTask(p, it.task))] : [b('Open the plan', open)])];
    case 'held': {
      // the file itself (a document in the folder; a recorded write as it was recorded)
      const see = () => (it.doc ? openFile(p, `.atf/plans/${p.id}/docs/${it.path}`) : window.open(`/api/written?${new URLSearchParams({ root: p.root, plan: p.id, path: Object.values(p.st.files ?? {}).find((f) => f.rel === it.path || f.path === it.path)?.path ?? it.path })}`, '_blank', 'noopener'));
      return [...(it.reason === 'no-gitleaks' ? [] : [b('Share anyway', once('Share anyway', () => act('share-anyway', p, null, null, undefined, it.path).then((ok) => ok && settled(it))))]), b('Open it', see, it.reason === 'no-gitleaks')];
    }
    case 'taken':
      return [b('Seen', once('Seen', () => act('taken-seen', p, it.task).then((ok) => ok && settled(it))), true), b('Open', open)];
    case 'no-coordinator':
      return [b('Start coordinator', once('Start coordinator', () => coordinator(p, false).then((ok) => ok && settled(it))), true)];
    case 'coordinator':
    case 'prompt':
      return [b('Terminal', () => showTerminal(it.pane, true), true), ...(it.task ? [b('Open', () => openTask(p, it.task))] : [])];
    case 'failed':
      return [b('Ask the coordinator', inline(it, p, 'note', `Ask the coordinator about ${it.task}`, 'Ask')), b('Open', open)];
    case 'approval': {
      const a = agentOf(p, it.actor);
      return [...(a ? [b('Terminal', () => showTerminal(a.handle, true), true)] : []), b('Live', () => openLive(p, it.task)), b('Open', open)];
    }
    case 'orphan':
      // a note does not end the item (the coordinator does): once told, it says so
      if (S.told.has(it.nkey)) return [h('span', { class: 'told', title: 'the coordinator has the note; the item goes once it restarts or reassigns the task' }, `✓ told the coordinator ${ago(S.told.get(it.nkey))} ago`), b('Open', open)];
      return [b('Tell the coordinator', once('Tell the coordinator', () => act('note', p, it.task, `No agent is running ${it.task} any more (${it.actor}'s session is gone): restart or reassign it.`).then((ok) => ok && (S.told.set(it.nkey, new Date().toISOString()), settled(it)))), true), b('Open', open)];
    case 'stale': {
      const a = agentOf(p, it.actor);
      return [...(a ? [b('Terminal', () => showTerminal(a.handle, true), true)] : []), b('Open', open)];
    }
    default:
      return [b('Open', open)];
  }
}
/** What a Needs-you item opens: the item itself in the details, or the waiting agent's terminal. */
function openItem(it, p) {
  if (it.kind === 'coordinator' || it.kind === 'prompt') return showTerminal(it.pane, true);
  sawTodo(it);
  const { st, root, plan, key, ...snap } = it; // a copy, shown greyed once it no longer needs you
  // zoomed in, from its row (in the cockpit, in Needs you slid in, or none: a reply from the top bar)
  // instead of the item zoomed in (with the tab of it shown: one step)
  const d = peek;
  return d.open({ key: `need#${it.nkey}`, kind: 'need', pk: p.key, nkey: it.nkey, task: it.task ?? null, snap }, { replace: d.current()?.kind === 'need' || !!d.current()?.via });
}
/** The items of a plan that a details view of an item looks up (they change with the plan). */
const itemsOf = (p) => [...(p.attention?.mine ?? []), ...orphansOf(p), ...(p.attention?.todos ?? [])];
const NEED_TITLE = {
  permission: 'An agent asks whether it may run this',
  approval: 'A command waits for your approval',
  orphan: 'No agent runs this task',
  'no-coordinator': 'No coordinator runs this plan',
  'your-review': 'For you to review',
  question: 'A question for you',
  'coordinator-question': 'Your coordinator asks you',
  'plan-question': 'A plan question for you',
  conflict: 'Changed at once, out of sync',
  held: 'Not shared with the team',
  'plan-reply': 'The coordinator answered',
  taken: 'Your task was taken over',
  failed: 'Failed',
  review: 'For the coordinator to review',
  stale: 'Its agent is idle',
  finished: 'All tasks finished',
  'your-task': 'Your task',
};
/** A Needs-you item's title (its page's heading and its crumb): another person's or nobody's plan question says whose. */
const needTitle = (v, it, p) =>
  String(v.nkey).startsWith('o|') && it.kind === 'plan-question' ? (it.whose ? `A question for ${whoOf(p, it.whose)}` : 'A question for the team, nobody’s yet') : NEED_TITLE[it.kind] ?? it.kind;
/** The details of a Needs-you item: what it is about, in full, with its actions. */
function needPage(v, el) {
  const p = planByKey(v.pk);
  // (a question of the whole plan, from its list: the team's or another person's)
  const other = String(v.nkey).startsWith('o|');
  const live = p?.st ? (other ? p.attention?.others ?? [] : itemsOf(p)).find((x) => x.nkey === v.nkey) : null;
  // beside Needs you (outside the cockpit): handled, it goes, as it went from the list
  if (!live && peek.current() === v) setTimeout(() => peek.current() === v && peek.back());
  const it = live ?? v.snap;
  const t = it.task && p?.st ? taskFull(p, it.task) : null;
  const b = t ? briefOf(p, t.id) : null;
  const out = [];
  const sec = (title, ...kids) => h('section', { class: 'sec' }, h('h3', {}, title), ...kids);
  out.push(h('h1', { class: 'need-h' }, h('span', { class: `ic k-${it.kind}` }, NEED[it.kind]?.[0] ?? '·'), needTitle(v, it, p)));
  out.push(
    h(
      'div',
      { class: 'facts' },
      // (what it is about: the tabs open it, Task or Plan)
      t ? h('span', {}, h('b', { class: 'mono' }, t.id), ' ', parentPath(p, t), t.title) : h('span', {}, `▣ ${planTitle(p)}`),
      // (a shared plan: as the cockpit names people: `human` is the writer's person, a plan question's asker's)
      it.actor ? h('span', {}, `from ${whoOf(p, it.actor, it.person ?? (it.kind === 'plan-question' ? p?.st?.fquestions?.[it.question]?.person : null) ?? null)}`) : '',
      it.ts ? h('span', {}, `${ago(it.ts)} ago`) : '',
    ),
  );
  if (!live) out.push(h('div', { class: 'card gone' }, h('p', {}, '✓ This no longer needs you: it was handled or changed.')));
  const c = live && S.compose?.nkey === it.nkey ? S.compose : null;
  // (another person's: theirs to answer; to read here)
  if (live) out.push(h('div', { class: 'toolbar need-acts' }, c ? composerFor(it, c) : other && it.whose ? [h('button', { onclick: () => asTabOf(v, () => openPlan(p)) }, 'Open the plan')] : actionsOfNeed(it, p, { inDetails: true })));
  // what it is about, in full
  const q = b?.question;
  if (it.kind === 'plan-question') {
    const fq = p?.st?.fquestions?.[it.question];
    const ref = (id) => (p.st.tasks[id] ? h('a', { onclick: () => openTask(p, id) }, h('b', { class: 'mono' }, id), ' ', p.st.tasks[id].title) : h('span', {}, h('b', { class: 'mono' }, id), ' ', p.st.fquestions?.[id]?.message ?? ''));
    const links = [...(fq?.links ?? []).map((l) => [l.rel, l.to]), ...(fq?.linked_from ?? []).map((l) => [`${l.rel} this:`, l.from])];
    out.push(h('div', { class: 'card ask' }, prose(it.message, 'big'), h('p', { class: 'meta' }, `${it.question} · asked by ${it.actor ? whoOf(p, it.actor, fq?.person ?? null) : '?'} · ${ago(fq?.ts ?? it.ts)} ago`)));
    if (links.length) out.push(sec('Links', h('div', { class: 'rows' }, links.map(([rel, id]) => h('div', { class: 'r' }, h('span', { class: 'dim' }, `${rel} `), ref(id))))));
  } else if ((it.kind === 'question' || it.kind === 'coordinator-question') && (q || it.message))
    out.push(h('div', { class: 'card ask' }, prose(q?.message ?? it.message, 'big'), q?.recommend ? h('p', {}, h('b', {}, 'Recommended: '), q.recommend) : '', q?.original ? h('p', { class: 'meta' }, `originally from ${q.original.actor}: ${q.original.message}`) : '', q ? h('p', { class: 'meta' }, `asked by ${q.asked_by ?? '?'} · ${ago(q.ts)} ago`) : ''));
  else if ((it.kind === 'your-review' || it.kind === 'review') && b?.review)
    out.push(h('div', { class: 'card review' }, prose(b.review.submitted?.message ?? it.message, 'big'), h('p', { class: 'meta' }, b.review.submitted ? `submitted by ${b.review.submitted.actor} · ${ago(b.review.submitted.ts)} ago${b.review.round > 1 ? ` · round ${b.review.round}` : ''}` : ''), ...b.review.notes.map((n) => h('p', {}, h('span', { class: 'dim' }, `${n.kind}: `), n.message)), b.review.assessment ? h('p', {}, h('b', {}, 'Coordinator: '), b.review.assessment) : '', h('p', {}, h('a', { onclick: () => openDiff(p, t.id) }, 'its changes'))));
  else if (it.kind === 'failed') out.push(h('div', { class: 'card fail' }, prose(b?.failure?.message ?? it.message, 'big')));
  else if (it.kind === 'permission')
    out.push(h('div', { class: 'card ask' }, h('pre', { class: 'mono perm' }, it.message ?? ''), it.intention ? h('p', {}, h('b', {}, 'Why: '), it.intention) : '', it.session ? h('p', { class: 'meta' }, `Allow for session: ${it.session} without asking again, for the rest of this agent’s session`) : '', h('p', { class: 'meta' }, `asked by ${it.actor} through its harness · its terminal asks too: the first answer counts`)));
  else if (it.message && !(it.kind === 'your-task' && it.message === t?.description)) out.push(h('div', { class: `card k-${it.kind}` }, prose(it.message, 'big')));
  // its context
  if (t) {
    const g = p.glance?.[t.id];
    if (it.kind === 'approval' || it.kind === 'permission' || it.kind === 'failed' || it.kind === 'orphan' || it.kind === 'stale') {
      if (t.steps?.length) out.push(sec('Steps', h('div', { class: 'tcard flat' }, h('div', { class: 'steps' }, stepTrack(t.steps, t.steps.findIndex((x) => x.status === 'in_progress'))))));
      if (g) out.push(sec(it.kind === 'approval' ? 'The command' : 'Its last run', glanceOf(p, t)));
      if (t.owner) {
        const a = agentOf(p, t.owner);
        out.push(sec('Its agent', h('p', {}, h('b', {}, t.owner), a ? ` · ${a.status} ${ago(a.since)}` : ' · no session here', t.last_message ? h('span', { class: 'dim' }, ` · last: ${first(mdPlain(t.last_message), 160)}`) : ''), a ? h('p', {}, h('a', { onclick: () => showTerminal(a.handle, true) }, 'its terminal')) : ''));
      }
    }
    if (it.kind === 'your-task') {
      if (t.description && t.description !== t.title) out.push(sec('Description', prose(t.description)));
      if (t.acceptance?.length) out.push(sec('Done when', h('ul', {}, t.acceptance.map((a) => h('li', {}, a)))));
      // what others added to it (more information, asked for or not): newest first
      if (it.notes?.length) out.push(sec('Notes', h('div', { class: 'rows' }, [...it.notes].reverse().map((n) => h('div', { class: 'note' }, h('p', { class: 'meta' }, `${n.actor ?? '?'} · ${ago(n.ts)} ago`), prose(n.message))))));
      const waiting = p.st.order.filter((x) => p.st.tasks[x].waiting_on?.includes(t.id));
      if (waiting.length) out.push(sec('Waiting on it', h('div', { class: 'rows' }, waiting.map((x) => h('div', { class: 'r click', onclick: () => openTask(p, x) }, h('span', { class: 'mono' }, x), h('span', { class: 'm' }, p.st.tasks[x].title), h('span', { class: 'dim' }, p.st.tasks[x].owner ?? ''))))));
    }
  }
  if (it.kind === 'no-coordinator' || it.kind === 'coordinator-question' || it.kind === 'plan-reply') {
    out.push(sec('The plan', h('p', {}, `${planDone(p.st).replace('/', ' of ')} tasks done`), p.st.checkpoint?.message ? prose(p.st.checkpoint.message) : ''));
  }
  el.replaceChildren(h('div', { class: 'page' }, out));
}
function needItem(it, p) {
  const msg = ['your-review', 'question', 'failed', 'review', 'coordinator-question', 'plan-question', 'conflict', 'held', 'plan-reply', 'stale', 'orphan', 'approval', 'permission'].includes(it.kind) ? mdPlain(it.message) : it.kind === 'your-task' && it.waiting?.length ? `${it.waiting.join(', ')} wait${it.waiting.length === 1 ? 's' : ''} on it` : '';
  const target = it.kind === 'coordinator' || it.kind === 'prompt' ? null : `need#${it.nkey}`;
  const c = S.compose?.nkey === it.nkey && !drawer.shows(`need#${it.nkey}`) && !peek.shows(`need#${it.nkey}`) ? S.compose : null;
  return h(
    'div',
    { class: `item${isNewTodo(it) ? ' new' : ''}`, dataset: target ? { open: target } : {}, title: NEED[it.kind]?.[1], onclick: (e) => !e.target.closest('.icompose') && openItem(it, p) },
    h('span', { class: `ic k-${it.kind}` }, NEED[it.kind]?.[0] ?? '·'),
    h('span', { class: 't' }, needLabel(it, p)),
    h('span', { class: 'side' }, isNewTodo(it) ? h('span', { class: 'new-tag' }, `${todoNews(it)} `) : '', ago(todoNews(it) === 'updated' ? it.changed : it.ts)),
    msg ? h('span', { class: `sub${['question', 'coordinator-question', 'plan-question'].includes(it.kind) ? ' q ask' : ''}`, title: msg }, msg) : '',
    c ? '' : h('span', { class: 'act' }, actionsOfNeed(it, p)),
    c ? composerFor(it, c) : '',
  );
}
/** An item answered or acted on: its details (if shown) close; the list shows what is left. */
/** Run an item's action once: a second press (or the other buttons) waits until it is done. */
async function pendingRun(it, label, fn) {
  if (S.pending.has(it.nkey)) return;
  const redraw = () => (renderNeeds(), renderTodos?.(), drawer.refresh((v) => v.kind === 'need'), peek.refresh((v) => v.kind === 'need'));
  S.pending.set(it.nkey, label);
  redraw();
  try {
    return await fn();
  } finally {
    S.pending.delete(it.nkey);
    redraw();
  }
}
function settled(it) {
  if (drawer.shows(`need#${it.nkey}`)) drawer.close();
  if (peek.shows(`need#${it.nkey}`)) peek.close();
}
function composerFor(it, c) {
  // the field let go first: the details panel waits with redrawing while a field there is typed in
  const close = () => (document.activeElement?.blur?.(), (S.compose = null), renderNeeds(), (drawer.refresh((v) => v.kind === 'need'), peek.refresh((v) => v.kind === 'need')));
  const send = () => {
    document.activeElement?.blur?.();
    const text = S.drafts.get(it.nkey) ?? '';
    if (!c.optional && !text.trim()) return toast('nothing to send', true);
    if (S.pending.has(it.nkey)) return;
    pendingRun(it, c.button, () => act(c.action, c.p, c.task, text, undefined, it.permission ?? it.question ?? it.conflict).then((ok) => ok && (S.drafts.delete(it.nkey), S.compose?.nkey === it.nkey && close(), settled(it))));
  };
  const wait = S.pending.get(it.nkey);
  const ta = h('textarea', {
    'data-k': it.nkey,
    placeholder: c.label,
    oninput: (e) => S.drafts.set(it.nkey, e.target.value),
    onkeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.preventDefault(), send());
      if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), close());
    },
  });
  ta.value = S.drafts.get(it.nkey) ?? '';
  return h('div', { class: 'icompose' }, ta, h('div', { class: 'row' }, h('button', { class: `btn primary${wait ? ' working' : ''}`, disabled: wait ? true : null, onclick: send }, wait ? `${c.button}…` : c.button), h('button', { class: 'btn', disabled: wait ? true : null, onclick: close }, 'Cancel'), h('span', { class: 'hint' }, '⌘/ctrl+⏎ sends · esc cancels')));
}
/**
 * What needs the human beyond the plan's attention: tasks in progress that no agent runs
 * (the server's health), commands held for the human's approval (the live glance).
 */
function orphansOf(p) {
  if (paused(p) || muted(p)) return [];
  const out = Object.entries(p.health || {})
    .filter(([, v]) => v === 'orphan')
    .map(([tid]) => {
      const t = p.st.tasks[tid];
      return { kind: 'orphan', task: tid, actor: t.owner, ts: t.updated_at, nkey: `orphan|${p.key}|${tid}`, message: `${t.owner}’s session is gone and nothing happened for ${ago(t.updated_at)}` };
    });
  // a command waiting for approval: shown by its request when its harness asked through ATF
  const asked = new Set([...(p.attention?.mine ?? []), ...(p.attention?.queued ?? [])].filter((x) => x.kind === 'permission').map((x) => x.task));
  for (const [tid, g] of Object.entries(p.glance || {}))
    if (g.active && g.approval && !asked.has(tid)) out.push({ kind: 'approval', task: tid, actor: p.st.tasks[tid]?.owner, ts: g.since ? new Date(g.since).toISOString() : null, nkey: `approval|${p.key}|${tid}|${g.ref}`, message: `$ ${String(g.cmd ?? '').split('\n')[0]}` });
  return out;
}
/**
 * What only informs you (a coordinator's reply): not in Needs you, not counted; a ↩ on the
 * plan's coordinator chip (every plan head) opens it, until you mark it seen.
 */
const isInfo = (it) => it.kind === 'plan-reply';
// a hidden plan: what asks something of you (questions, reviews, …), not that no coordinator runs
const actOf = (p) => p.attention.mine.filter((it) => !isInfo(it) && !(it.kind === 'no-coordinator' && hiddenPlan(p)) && !mutedOut(p, it));
/** What Needs you shows of a plan: all that needs you; focused on a task you coordinate, its own. */
const needsShown = (p) => {
  const items = [...actOf(p), ...orphansOf(p)];
  if (!S.focusTask || S.focus !== p.id) return items;
  const fs = focusesOf(p);
  return items.filter((it) => itemUnit(p, it, fs) === S.focusTask);
};
const repliesOf = (p) => p.attention.mine.filter(isInfo);
/** How many need you in a plan: the one count for the list, the top bar and the rail. */
const needsOf = (p) => actOf(p).length + orphansOf(p).length;
function renderNeeds() {
  const kids = [];
  const plans = planOrder({ withHidden: true }); // a hidden plan: what needs you from it still shows
  let n = 0;
  // invites to shared plans (not in a plan here yet): first, not in a plan's focus
  const inv = S.focus ? null : invitesSection();
  if (inv) (kids.push(inv), (n += invitesShown().length));
  for (const p of plans) {
    const items = [...actOf(p), ...orphansOf(p)].sort((a, b) => RANK[a.kind] - RANK[b.kind] || (a.ts || '').localeCompare(b.ts || ''));
    const fs = focusesOf(p);
    const only = S.focusTask && S.focus === p.id ? S.focusTask : null;
    const shown = only ? items.filter((it) => itemUnit(p, it, fs) === only) : items;
    n += shown.length;
    if (S.lens === 'plan') {
      const g = planGroups(p, items);
      if (g) kids.push(g);
      continue;
    }
    // what nobody has taken up yet on the plan: not yours, but not to be missed (V shows it)
    if (!shown.length) continue;
    // the tasks you coordinate: a part each, as a plan; the rest under the plan
    const body = fs.length
      ? [...fs, null].flatMap((u) => {
          const its = shown.filter((it) => itemUnit(p, it, fs) === u);
          if (!its.length) return [];
          const t = u ? p.st.tasks[u] : null;
          return [h('div', { class: 'unit-g' }, h('div', { class: 'unit-gh', title: t ? 'open the task' : 'open the plan', onclick: () => (t ? openTask(p, u) : openPlan(p)) }, t ? [h('span', { class: 'tid' }, u), t.title] : 'The plan', h('span', { class: 'n' }, String(its.length))), its.map((it) => needItem(it, p)))];
        })
      : shown.map((it) => needItem(it, p));
    kids.push(h('section', { class: 'pgrp', style: `--pc:${colourOf(p)}` }, planHead(p, [h('span', { class: 'n c-red' }, String(shown.length))]), h('div', { class: 'grp-body' }, body)));
  }
  $('#needs-n').textContent = n || '';
  // what nobody has taken up yet, in the open plans: in the header (Mine; V: the whole plan)
  const nobody = plans.flatMap((p) => othersNow(p).filter((x) => !x.whose).map((x) => ({ ...x, p })));
  $('#needs-nobody').replaceChildren(S.lens === 'plan' ? '' : nobodyChip(nobody, (x) => `${x.question ?? x.task}: ${first(mdPlain(x.message ?? ''), 80)}${plans.length > 1 ? ` (${planTitle(x.p)})` : ''}`) || '');
  if (S.lens === 'plan' && kids.length) n = -1; // (the groups say it)
  if (!n) kids.push(h('div', { class: 'empty' }, S.focus ? (plans.length ? `Nothing needs you in ${planTitle(plans[0])}.` : 'The plan in focus is not open.') : plans.length ? 'Nothing needs you: every plan is moving on its own.' : 'No open plans.'));
  redraw($('#needs .body'), kids);
  renderTodos();
  markOpen();
}
/**
 * A plan in the whole plan's lens: what waits for you (as in Mine), for each other person,
 * for nobody yet, for the coordinator. null: nothing open at all.
 */
/** "2 nobody's yet": what nobody has taken up, a click away (the whole plan); null: none. */
const nobodyChip = (items, line) =>
  items.length ? h('button', { class: 'nobody-chip', title: `nobody has taken these up yet: the whole plan shows them (V)\n${items.map(line).join('\n')}`, onclick: (e) => (e.stopPropagation(), setLens('plan')) }, `${items.length} nobody’s yet`) : null;
const isTask = (it) => it.kind === 'your-task' || it.kind === 'team-task';
/** What waits on others now (Needs you), apart from tasks: theirs to do eventually (Your tasks). */
const othersNow = (p) => (p.attention.others ?? []).filter((x) => !isTask(x));
const othersTasks = (p) => (p.attention.others ?? []).filter(isTask);
function planGroups(p, mine, others = othersNow(p), queued = p.attention.queued ?? [], { red = true, tasks = false } = {}) {
  // Tasks (V): your tasks a line each, the plan and each person's group folding (the plan's fold shared with Mine)
  const folded = tasks && !!S.todoFold[p.key];
  const mineItem = tasks ? (it, pp) => (S.compose?.nkey === it.nkey ? needItem(it, pp) : todoRow(it, pp)) : needItem;
  const byWhom = new Map();
  for (const it of others) {
    const w = it.whose ?? '';
    byWhom.set(w, [...(byWhom.get(w) ?? []), it]);
  }
  const people = [...byWhom.keys()].filter(Boolean).sort((a, b) => whoOf(p, a).localeCompare(whoOf(p, b)));
  const groups = [];
  // each item with the top-level task it is about (T4 for a review of T4.1): where in the plan
  const tagged = (item) => (it) => {
    const el = item(it, p);
    const tid = it.task ?? focusOfActor(p, it.actor);
    const top = tid && p.st.tasks[tid] ? p.st.tasks[(p.st.tasks[tid].path ?? [])[0] ?? tid] : null;
    // (not when it is that task, nor on a line of yours: it names its parent)
    if (top && teamPlan(p) && top.id !== tid && !el.classList.contains('todo-row')) (el.querySelector('.t') ?? el).prepend(h('span', { class: 'ttag', title: `${top.id} ${top.title}` }, top.id));
    return el;
  };
  const grp = (title, items, item, cls = '') => {
    if (!tasks) return grpFull(title, items, item, cls);
    const k = `${p.key}|${title}`;
    const shut = !!S.groupFold[k];
    const toggle = () => (shut ? delete S.groupFold[k] : (S.groupFold[k] = true), store.set('groupFold', S.groupFold), renderTodos());
    groups.push(h('div', { class: `lens-g${cls}${shut ? ' shut' : ''}` }, h('div', { class: 'lens-h click', title: shut ? `show ${title}’s` : 'fold', onclick: toggle }, h('span', {}, h('span', { class: 'gfold' }, shut ? '▸ ' : '▾ '), title), h('span', { class: 'n' }, String(items.length))), shut ? '' : items.map((it) => tagged(item)(it))));
  };
  const grpFull = (title, items, item, cls = '') => groups.push(h('div', { class: `lens-g${cls}` }, h('div', { class: 'lens-h' }, h('span', {}, title), h('span', { class: 'n' }, String(items.length))), items.map((it) => tagged(item)(it))));
  if (mine.length) grp('You', tasks ? [...mine].sort((a, b) => (a.waiting?.length ? 0 : isNewTodo(a) ? 1 : 2) - (b.waiting?.length ? 0 : isNewTodo(b) ? 1 : 2)) : mine, mineItem, ' you');
  for (const w of people) grp(whoOf(p, w), byWhom.get(w), otherItem);
  if (byWhom.has('')) grp('Nobody yet', byWhom.get(''), otherItem, ' nobody');
  if (queued.length) grp(p.coordinator?.id ? `The coordinator (${p.coordinator.id})` : 'The coordinator', queued, otherItem);
  if (!groups.length) return null;
  const total = mine.length + others.length + queued.length;
  const head = planHead(p, [h('span', { class: `n${mine.length && red ? ' c-red' : ''}`, title: `${mine.length} for you, ${total} open on the plan` }, mine.length ? `${mine.length} / ${total}` : String(total))]);
  if (tasks)
    head.prepend(h('span', { class: 'fold', title: folded ? 'show its tasks' : 'fold its tasks', onclick: (e) => (e.stopPropagation(), folded ? delete S.todoFold[p.key] : (S.todoFold[p.key] = true), store.set('todoFold', S.todoFold), renderTodos()) }, folded ? '▸' : '▾'));
  return h('section', { class: `pgrp${folded ? ' folded' : ''}`, style: `--pc:${colourOf(p)}` }, head, folded ? '' : h('div', { class: 'grp-body' }, groups));
}
/** Who asked a plan question: their person's name when recorded (you: you), else the actor. */
const askerOf = (p, it) => {
  const q = p.st.fquestions?.[it.question];
  // a person's own question: their name; a coordinator's or agent's: its name
  if (q?.actor && q.actor !== (S.ov?.human ?? 'human')) return q.person ? `${q.actor} (${whoOf(p, q.person) === 'you' ? 'yours' : `${whoOf(p, q.person)}’s`})` : q.actor;
  return q?.person ? whoOf(p, q.person) : it.actor ?? '?';
};
/** An item that waits for someone else (or nobody yet): to read; a question nobody took up, to take up. */
function otherItem(it, p) {
  const t = it.task ? p.st.tasks[it.task] : null;
  const fq = it.kind === 'plan-question';
  const label = fq
    ? [h('b', {}, it.question), h('span', { class: 'asks' }, it.whose ? `for ${whoOf(p, it.whose)}` : 'nobody’s yet'), h('span', { class: 'dim' }, ` · asked by ${askerOf(p, it)}`)]
    : it.kind === 'question' ? [h('b', {}, it.task), h('span', { class: 'asks' }, `asks ${it.whose ? whoOf(p, it.whose) : it.for}`), t ? h('span', { class: 'dim' }, ` · ${t.title}`) : '']
    : it.kind === 'team-task' && t ? [h('b', {}, t.id), h('span', { class: 'asks' }, 'nobody’s yet'), ' ', parentPath(p, t), t.title]
    : t ? [h('b', {}, t.id), parentPath(p, t), t.title] : [NEED[it.kind]?.[1] ?? it.kind];
  const msg = it.kind === 'team-task' ? (it.message !== t?.title ? mdPlain(it.message ?? '') : '') : it.kind === 'your-task' ? (it.waiting?.length ? `${it.waiting.join(', ')} wait${it.waiting.length === 1 ? 's' : ''} on it` : '') : mdPlain(it.message ?? '');
  const c = S.compose?.nkey === it.nkey ? S.compose : null;
  const wait = S.pending.get(it.nkey);
  const b = (label, run, primary = false) => h('button', { class: `${primary ? 'primary' : ''}${wait === label ? ' working' : ''}`, disabled: wait ? true : null, onclick: (e) => (e.stopPropagation(), run(e)) }, wait === label ? `${label}…` : label);
  const open = () => (fq ? openItem(it, p) : t ? openTask(p, t.id) : openPlan(p));
  const tm = p.team ?? {};
  const giveTo = (who) => pendingRun(it, 'Give to…', () => (fq ? act('question-for', p, null, null, undefined, it.question, { for: who }) : act('task-for', p, it.task, null, undefined, null, { for: who })));
  const me = tm.me ?? S.ov.human ?? 'human';
  const people = Object.keys(tm.names ?? {}).filter((x) => x !== tm.me && x !== it.whose);
  const acts = it.kind === 'team-task'
    ? [b('Hand to my coordinator', () => pendingRun(it, 'Hand to my coordinator', () => act('task-for', p, it.task, null, undefined, null, { for: me })), true), b('Plan its implementation', () => pendingRun(it, 'Plan its implementation', () => coordinator(p, false, it.task))), ...(people.length ? [b('Give to…', (e) => menu(e, people.map((x) => ({ label: whoOf(p, x), run: () => giveTo(x) }))))] : []), b('Open', open)]
    : fq
    ? [
        b('Take it', () => pendingRun(it, 'Take it', () => act('question-for', p, null, null, undefined, it.question, { for: tm.me ?? S.ov.human ?? 'human' })), !it.whose),
        b('Give to…', (e) => menu(e, [...Object.keys(tm.names ?? {}).filter((x) => x !== tm.me && x !== it.whose).map((x) => ({ label: whoOf(p, x), run: () => giveTo(x) })), ...(it.whose ? [null, { label: 'Nobody (the team’s again)', run: () => giveTo(null) }] : [])])),
        ...(it.whose ? [] : [b('Answer', inline(it, p, 'answer-question', `Your answer to ${it.question}`, 'Send answer')), b('Drop', inline(it, p, 'drop-question', `Drop ${it.question}: why does it no longer need an answer?`, 'Drop'))]),
      ]
    : [b(t ? 'Open' : 'Open the plan', open)];
  return h(
    'div',
    { class: `item other${it.whose ? '' : ' nobody'}`, title: it.whose ? `waits for ${whoOf(p, it.whose)}: theirs to act on` : NEED[it.kind]?.[1], onclick: (e) => !e.target.closest('.icompose') && open() },
    h('span', { class: `ic k-${it.kind}` }, NEED[it.kind]?.[0] ?? '·'),
    h('span', { class: 't' }, label),
    h('span', { class: 'side' }, ago(it.ts)),
    msg ? h('span', { class: `sub${fq || it.kind === 'question' ? ' q' : ''}`, title: msg }, msg) : '',
    c ? '' : h('span', { class: 'act' }, acts),
    c ? composerFor(it, c) : '',
  );
}
/**
 * Your tasks that came, or were changed by others (more information: a note, its description),
 * since you last looked (in this browser): marked "new" / "updated" in their place (nothing
 * moves), counted in the panel's header and on the rail. One is seen once you open it; "all
 * seen" in the header for the rest. The first visit counts everything as seen.
 */
const todoSeen = store.get('todoSeen', null) ?? { since: Date.now(), opened: {} };
if (!store.get('todoSeen', null)) store.set('todoSeen', todoSeen);
const openedTodos = new Map(Array.isArray(todoSeen.opened) ? [] : Object.entries(todoSeen.opened ?? {})); // nkey -> when you opened it (ms)
const saveTodoSeen = () => store.set('todoSeen', { since: todoSeen.since, opened: Object.fromEntries(openedTodos) });
/** 'new', 'updated' or null: what is unseen of a task of yours. */
function todoNews(it) {
  if (it.kind !== 'your-task') return null;
  const seen = Math.max(todoSeen.since, openedTodos.get(it.nkey) ?? 0);
  if (Date.parse(it.ts) > seen) return 'new';
  return it.changed && Date.parse(it.changed) > seen ? 'updated' : null;
}
const isNewTodo = (it) => !!todoNews(it);
const newTodos = (plans) => plans.flatMap((p) => p.attention.todos.filter(isNewTodo));
function sawTodo(it) {
  if (!isNewTodo(it)) return;
  openedTodos.set(it.nkey, Date.now());
  saveTodoSeen();
  renderTodos();
  renderRail();
}
function sawAllTodos() {
  todoSeen.since = Date.now();
  openedTodos.clear();
  saveTodoSeen();
  renderTodos();
  renderRail();
}
/**
 * A plan's tasks of yours (Your tasks): a line each, what blocks others first, then what is
 * new or updated, then the rest (plan order within each); folded by you, its header says
 * what matters: how many, new, blocking others.
 */
function todoGroup(p) {
  const its = p.attention.todos;
  const rank = (it) => (it.waiting?.length ? 0 : isNewTodo(it) ? 1 : 2);
  const sorted = its.map((it, i) => [it, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([it]) => it);
  const folded = !!S.todoFold[p.key];
  const fresh = its.filter(isNewTodo).length;
  const blocking = its.filter((it) => it.waiting?.length).length;
  const fold = (e) => {
    e.stopPropagation();
    folded ? delete S.todoFold[p.key] : (S.todoFold[p.key] = true);
    store.set('todoFold', S.todoFold);
    renderTodos();
  };
  const head = planHead(p, [
    fresh ? h('span', { class: 'new-tag', title: 'came or changed since you last looked' }, `${fresh} new`) : '',
    blocking ? h('span', { class: 'c-yellow', title: 'others wait on these' }, `${blocking} block${blocking === 1 ? 's' : ''} others`) : '',
    h('span', { class: 'n' }, String(its.length)),
  ]);
  head.prepend(h('span', { class: 'fold', title: folded ? 'show its tasks' : 'fold its tasks', onclick: fold }, folded ? '▸' : '▾'));
  return h('section', { class: `pgrp${folded ? ' folded' : ''}`, style: `--pc:${colourOf(p)}` }, head, folded ? '' : h('div', { class: 'grp-body todo-rows' }, sorted.map((it) => (S.compose?.nkey === it.nkey ? needItem(it, p) : todoRow(it, p)))));
}
/** A task of yours on one line: its parent's title (dim), id, title, what is new, whom it blocks; hover: its description; a click: its details, with its actions. */
function todoRow(it, p) {
  const t = p.st.tasks[it.task];
  const parent = t?.parent ? p.st.tasks[t.parent] : null;
  const news = todoNews(it);
  const desc = t?.description ? mdPlain(t.description) : '';
  return h(
    'div',
    { class: `item todo-row${news ? ' new' : ''}`, dataset: { open: `need#${it.nkey}` }, title: [`${it.task} ${t?.title ?? ''}`, desc, it.waiting?.length ? `${it.waiting.join(', ')} wait${it.waiting.length === 1 ? 's' : ''} on it` : ''].filter(Boolean).join('\n\n'), onclick: () => openItem(it, p) },
    h('span', { class: `ic k-${it.kind}` }, NEED[it.kind]?.[0] ?? '·'),
    h('span', { class: 't' }, parent ? h('span', { class: 'dim par' }, `${parent.title} › `) : '', h('b', {}, it.task), ' ', t?.title ?? ''),
    h(
      'span',
      { class: 'side' },
      news ? h('span', { class: 'new-tag' }, `${news} `) : '',
      it.waiting?.length ? h('span', { class: 'c-yellow', title: `${it.waiting.join(', ')} wait on it` }, `blocks ${it.waiting.slice(0, 3).join(', ')}${it.waiting.length > 3 ? '…' : ''} `) : '',
      ago(news === 'updated' ? it.changed : it.ts),
    ),
  );
}
function foldAllTodos(fold) {
  for (const p of planOrder()) if (p.attention.todos.length) fold ? (S.todoFold[p.key] = true) : delete S.todoFold[p.key];
  store.set('todoFold', S.todoFold);
  renderTodos();
}
/** Your tasks: what you will have to do eventually (Needs you: what needs you now). */
function renderTodos() {
  const whole = S.lens === 'plan';
  $('#todos-title').textContent = whole ? 'Tasks' : 'Your tasks';
  const plans = planOrder().filter((p) => p.attention.todos.length || (whole && othersTasks(p).length));
  const n = plans.reduce((a, p) => a + p.attention.todos.length, 0);
  $('#todos-n').textContent = n || '';
  // what came since you last looked: the chip shows the next new one; "all seen" clears them
  const fresh = newTodos(plans);
  for (const k of openedTodos.keys()) if (!plans.some((p) => p.attention.todos.some((it) => it.nkey === k))) openedTodos.delete(k); // done or gone
  $('#todos-new').replaceChildren(
    ...(fresh.length
      ? [
          h('span', { class: 'chip-new', title: 'came or changed since you last looked: show the next one', onclick: () => $('#todos .item.new')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) }, `● ${[['new', fresh.filter((it) => todoNews(it) === 'new').length], ['updated', fresh.filter((it) => todoNews(it) === 'updated').length]].filter(([, n]) => n).map(([w, n]) => `${n} ${w}`).join(', ')}`),
          h('button', { class: 'linkish', title: 'mark them all as seen', onclick: sawAllTodos }, 'all seen'),
        ]
      : []),
  );
  // what nobody has taken up yet, in the open plans: in the header (Mine; V: the whole plan)
  const nobody = planOrder().flatMap((p) => othersTasks(p).filter((x) => !x.whose).map((x) => ({ ...x, p })));
  const many = plans.length > 1;
  const allFolded = many && plans.every((p) => S.todoFold[p.key]);
  $('#todos-fold')?.replaceChildren(many ? h('button', { class: 'linkish', title: allFolded ? 'show every plan’s tasks' : 'fold every plan: its header still says what is new and what blocks others', onclick: () => foldAllTodos(!allFolded) }, allFolded ? 'unfold all' : 'fold all') : '');
  $('#todos-nobody').replaceChildren(whole ? '' : nobodyChip(nobody, (x) => `${x.task}: ${x.p.st.tasks[x.task]?.title ?? ''}${planOrder().length > 1 ? ` (${planTitle(x.p)})` : ''}`) || '');
  if (whole) {
    const kids = plans.map((p) => planGroups(p, p.attention.todos, othersTasks(p), [], { red: false, tasks: true })).filter(Boolean);
    return redraw($('#todos .body'), kids.length ? kids : [h('div', { class: 'empty' }, S.focus ? 'No open tasks for people in this plan.' : 'No open tasks for people in the open plans.')]);
  }
  redraw($('#todos .body'), n ? plans.map((p) => todoGroup(p)) : [h('div', { class: 'empty' }, S.focus ? 'No tasks of yours in this plan.' : 'No tasks of yours in the open plans.')]);
}

// ---------------------------------------------------------------- Plans: every plan with its tasks
/**
 * Whether a task in progress is being worked on right now: `working` (its agent works or a
 * command of it runs), `approval` (a command waits for you), `idle` (its agent waits),
 * `orphan` (no agent runs it), `elsewhere`, `quiet` (in progress, nothing running); null when
 * it is not in progress.
 */
function activityOf(p, t) {
  if (t.children.length || t.status !== 'in_progress') return null;
  const agent = agentOf(p, t.owner);
  const g = p.glance?.[t.id];
  const hv = p.health?.[t.id];
  if (hv === 'orphan') return { cls: 'orphan', tip: 'no agent runs it' };
  if (g?.active && g.approval) return { cls: 'approval', tip: 'a command waits for your approval' };
  if (agent?.status === 'working' || g?.active) return { cls: 'working', tip: g?.active ? `working: ${g.kind} running` : 'working' };
  if (agent) return { cls: 'idle', tip: `its agent is ${agent.status}` };
  if (hv === 'elsewhere') return { cls: 'idle', tip: 'its agent runs elsewhere' };
  return { cls: 'quiet', tip: 'in progress, nothing running' };
}
const ACT_ORDER = ['orphan', 'approval', 'working', 'idle', 'quiet'];
/**
 * A task's state for the details' header: the dot of the Plans view (whether it is worked
 * on right now) with the status in words; a parent its tasks in progress and parts done.
 */
function statusOf(p, t) {
  const s = t.rollup_status ?? t.status;
  const label = s.replace('_', ' ');
  if (t.children.length) {
    const kids = t.children.map((id) => p.st.tasks[id]).filter(Boolean);
    const parts = `${kids.filter((x) => ['done', 'cancelled'].includes(x.rollup_status ?? x.status)).length}/${kids.length} parts done`;
    const acts = leavesOf(p.st, t).map((x) => activityOf(p, x)).filter(Boolean).sort((a, b) => ACT_ORDER.indexOf(a.cls) - ACT_ORDER.indexOf(b.cls));
    if (acts.length) return { cls: acts[0].cls, text: `${label} · ${acts.length} ${acts[0].cls === 'working' ? 'working' : `task${acts.length === 1 ? '' : 's'} in progress`} · ${parts}` };
    return { cls: s, text: `${label} · ${parts}` };
  }
  const a = activityOf(p, t);
  if (a) return { cls: a.cls, text: `${label} · ${a.cls === 'quiet' ? 'nothing running' : a.tip}` };
  if (s === 'todo' && t.waiting_on?.length) return { cls: 'todo', text: `todo · waits on ${t.waiting_on.join(', ')}` };
  if (s === 'todo' && t.ready) return { cls: 'ready', text: t.owner ? 'ready' : 'ready · nobody assigned' };
  if (s === 'blocked' && t.blocked_on?.length) return { cls: 'blocked', text: `blocked on ${t.blocked_on.join(', ')}` };
  return { cls: s, text: label };
}
/** A task's row in the Plans panel; `more`: what a wider view adds after its title (the details). */
function treeRow(p, t, more = null, rel = 0) {
  const s = t.rollup_status ?? t.status;
  const kids = t.children.length;
  const fin = kids ? t.children.filter((id) => ['done', 'cancelled'].includes(p.st.tasks[id]?.rollup_status ?? p.st.tasks[id]?.status)).length : 0;
  const who = t.owner ? whoOf(p, t.owner, t.owner_person) : t.ready ? 'ready' : '';
  const shut = kids ? taskFolded(p, t) : false;
  // a leaf: its own activity; a parent: how many of its leaves are in progress, the most urgent first
  let act = activityOf(p, t);
  let side = kids ? `${fin}/${kids}` : who;
  if (kids) {
    const leaves = leavesOf(p.st, t);
    const acts = leaves.map((x) => activityOf(p, x)).filter(Boolean);
    if (acts.length) {
      act = acts.sort((a, b) => ACT_ORDER.indexOf(a.cls) - ACT_ORDER.indexOf(b.cls))[0];
      act = { ...act, tip: `${acts.length} in progress below, ${fin} of ${kids} parts done` };
      side = `${acts.length} ${act.cls === 'working' ? 'working' : 'in progress'}`;
    } else if (shut) {
      // folded: how much is still open below it (any depth)
      const open = leaves.filter((x) => !['done', 'cancelled'].includes(x.status)).length;
      side = open ? `${open} open · ${fin}/${kids}` : `${fin}/${kids}`;
    }
  }
  const twisty = kids
    ? h('span', { class: 'twisty', title: shut ? `show its ${kids} part${kids === 1 ? '' : 's'}` : 'fold its parts', onclick: (e) => (e.stopPropagation(), foldTask(p, t, !shut)) }, shut ? '▸' : '▾')
    : h('span', { class: 'twisty' })
  // a shared plan: whose it is (where it changes from its parent's), its coordinator (a task
  // someone coordinates), Take it while nobody's; a task you coordinate: a click brings its card
  const team = teamPlan(p);
  const fin_ = ['done', 'cancelled'].includes(s);
  const parent = t.parent ? p.st.tasks[t.parent] : null;
  const whose = team && (!parent || parent.holder !== t.holder) ? (t.holder ? whoOf(p, t.holder) : 'nobody’s') : null;
  const coord = (p.coordinators ?? []).find((c) => c.focus === t.id);
  const fc = coord ? focusAgentOf(p, t.id) : null;
  const yours = focusesOf(p).includes(t.id);
  const waits = s === 'todo' && t.waiting_on?.length ? `waits on ${t.waiting_on.map((x) => (t.waiting_via?.[x] ? `${x} (via ${t.waiting_via[x]})` : x)).join(', ')}` : '';
  const tip = [`${t.id} ${t.title}: ${s.replace('_', ' ')}${act ? ` · ${act.tip}` : ''}`, team ? (t.holder ? `${whoOf(p, t.holder) === 'you' ? 'yours' : `${whoOf(p, t.holder)}’s`}` : 'nobody’s yet') : '', coord ? `coordinated by ${coord.id}${fc ? ` (${fc.status})` : ''}` : '', waits, yours ? 'click: its card in In flight' : ''].filter(Boolean).join('\n');
  const open = () => {
    if (!yours) return openTask(p, t.id);
    if (S.lens === 'plan') setLens('mine');
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-unit="${CSS.escape(`${p.key}#${t.id}`)}"]`);
      if (!el) return openTask(p, t.id);
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
    });
  };
  return h(
    'div',
    { class: `trow tw${fin_ ? ' fin' : ''}${kids ? ' parent' : ''}${act ? ` act-${act.cls}` : ''}${yours ? ' coordinated' : ''}`, dataset: { open: `task#${p.key}#${t.id}` }, style: `padding-left:${12 + ((t.depth ?? 0) - rel) * 16}px`, title: tip, onclick: open },
    twisty,
    h('span', { class: `s-${s}` }, STATUS_ICON[s] ?? ''),
    h('span', { class: 'tid' }, t.id),
    h('span', { class: 'tt' }, t.title, more ?? ''),
    h(
      'span',
      { class: 'side' },
      coord ? h('span', { class: `cmark${fc ? ` ${fc.status}` : ''}${yours ? ' yours' : ''}`, title: `coordinated by ${coord.id}` }, '◆') : '',
      whose ? h('span', { class: `whose${t.holder ? '' : ' nobody'}` }, whose) : '',
      team && !t.holder && !fin_ && !(t.depth ?? 0) ? h('button', { class: 'take', title: `${t.id} becomes yours: your plan's coordinator handles it (or open it: plan its implementation with a coordinator of its own)`, onclick: (e) => (e.stopPropagation(), act('task-for', p, t.id, null, undefined, null, { for: p.team?.me ?? S.ov.human ?? 'human' })) }, '⇢ my coordinator') : '',
      act ? h('span', { class: `adot ${act.cls}` }) : '',
      side,
    ),
  );
}
/** A task with parts folded: as you left it, else folded once all of it is finished. */
function taskFolded(p, t) {
  const mine = S.taskFold[`${p.key}#${t.id}`];
  return mine ? mine === 'folded' : ['done', 'cancelled'].includes(t.rollup_status ?? t.status);
}
function foldTask(p, t, fold) {
  const k = `${p.key}#${t.id}`;
  const auto = ['done', 'cancelled'].includes(t.rollup_status ?? t.status);
  if (fold === auto) delete S.taskFold[k]; // as it would be anyway: nothing to remember
  else S.taskFold[k] = fold ? 'folded' : 'open';
  store.set('taskFold', S.taskFold);
  renderPlans();
  drawer.refresh((v) => v.kind === 'plan' && v.pk === p.key);
}
const DONE_RUN = 3; // this many finished tasks side by side: one row
/**
 * A plan's task rows (Plans, the plan page): the parts of a folded task left out, and a run
 * of finished siblings (DONE_RUN or more) as one row, "✓ 12 done", unfolded by a click.
 * `more(t)`: what a row adds after its title; `rel`: the depth shown as the left edge.
 */
function treeRows(p, tasks, { rel = 0, more = null } = {}) {
  const st = p.st;
  // as the tree reads, each task's parts right under it (a plan with outline ids is in that
  // order already; older ones list tasks as they were added: a part added later came last)
  if (!st.outline_ids) {
    const among = new Set(tasks);
    const out = [];
    const visit = (t) => {
      out.push(t);
      for (const c of t.children) if (among.has(st.tasks[c])) visit(st.tasks[c]);
    };
    for (const t of tasks) if (!among.has(st.tasks[t.parent])) visit(t);
    if (out.length === tasks.length) tasks = out;
  }
  const shown = [];
  for (const t of tasks) {
    if ((t.path ?? []).some((a) => st.tasks[a]?.children.length && taskFolded(p, st.tasks[a]) && tasks.includes(st.tasks[a]))) continue;
    shown.push(t);
  }
  const fin = (t) => ['done', 'cancelled'].includes(t.rollup_status ?? t.status) && (!t.children.length || taskFolded(p, t));
  const out = [];
  for (let i = 0; i < shown.length; ) {
    const t = shown[i];
    let j = i;
    while (j < shown.length && fin(shown[j]) && shown[j].parent === t.parent && (shown[j].depth ?? 0) === (t.depth ?? 0)) j++;
    const run = shown.slice(i, j);
    const k = `${p.key}#${t.id}`;
    if (run.length >= DONE_RUN && !S.doneOpen.has(k)) {
      out.push(h('div', { class: 'trow tw fin donerun', style: `padding-left:${12 + ((t.depth ?? 0) - rel) * 16}px`, title: run.map((x) => `${x.id} ${x.title}`).join('\n'), onclick: () => (S.doneOpen.add(k), renderPlans(), drawer.refresh((v) => v.kind === 'plan' && v.pk === p.key)) },
        h('span', { class: 'twisty' }, '▸'), h('span', { class: 's-done' }, '✓'), h('span', { class: 'tt' }, `${run.length} done`, h('span', { class: 'dim' }, ` · ${run[0].id}–${run[run.length - 1].id}`)), h('span', { class: 'side' })));
      i = j;
      continue;
    }
    const n = Math.max(1, run.length);
    if (run.length >= DONE_RUN)
      // unfolded: its head folds it again
      out.push(h('div', { class: 'trow tw fin donerun open', style: `padding-left:${12 + ((t.depth ?? 0) - rel) * 16}px`, title: 'fold them again', onclick: () => (S.doneOpen.delete(k), renderPlans(), drawer.refresh((v) => v.kind === 'plan' && v.pk === p.key)) },
        h('span', { class: 'twisty' }, '▾'), h('span', { class: 's-done' }, '✓'), h('span', { class: 'tt' }, `${run.length} done`), h('span', { class: 'side' })));
    for (const x of shown.slice(i, i + n)) out.push(treeRow(p, x, more ? more(x) : null, rel));
    i += n;
  }
  return out;
}
/**
 * Mine, a plan where you coordinate tasks: only your part of it in the Plans panel (a big
 * plan's whole tree is the whole plan's, V): each task you coordinate with its parts, then
 * what else is yours there (taken, not coordinated yet), then the way to the whole plan.
 * null: the plan as a whole (none coordinated, or the whole plan's view).
 */
function mineTree(p) {
  if (S.lens === 'plan') return null;
  const st = p.st;
  const fs = focusesOf(p);
  if (!fs.length) return null;
  const inside = (t, root) => t.id === root || (t.path ?? []).includes(root);
  // the outermost ones (T4.1 shows inside T4 when both are yours); focused on one: it alone
  let roots = fs.filter((id) => !fs.some((o) => o !== id && (st.tasks[id].path ?? []).includes(o)));
  if (S.focusTask && S.focus === p.id) roots = [S.focusTask];
  const rows = [];
  for (const r of roots) {
    const base = st.tasks[r].depth ?? 0;
    rows.push(h('div', { class: 'mine-g' }, treeRows(p, st.order.map((id) => st.tasks[id]).filter((t) => inside(t, r)), { rel: base })));
  }
  if (!(S.focusTask && S.focus === p.id)) {
    // yours, not coordinated (yet): the outermost of them
    const me = p.team?.me;
    const covered = (t) => fs.some((f) => inside(t, f));
    const held = me ? st.order.map((id) => st.tasks[id]).filter((t) => t.holder === me && !covered(t) && !['done', 'cancelled'].includes(t.rollup_status ?? t.status) && !(t.parent && st.tasks[t.parent]?.holder === me)) : [];
    if (held.length) rows.push(h('div', { class: 'mine-sub' }, 'Also yours'), ...held.map((t) => treeRow(p, t, null, t.depth ?? 0)));
  }
  const n = st.order.length;
  rows.push(h('div', { class: 'mine-all', title: 'the whole plan: all its tasks, whose each is (V)', onclick: () => setLens('plan') }, `The whole plan · ${n} task${n === 1 ? '' : 's'} ›`));
  return rows;
}
function renderPlans() {
  if (document.body.classList.contains('hide-plans')) return;
  const kids = [];
  const open = openPlans().filter((p) => inFocus(p) && (!paused(p) || S.focus === p.id) && !hiddenPlan(p)).sort((a, b) => a.project.name.localeCompare(b.project.name) || planTitle(a).localeCompare(planTitle(b)));
  for (const p of open) {
    const st = p.st;
    const folded = S.plansFolded.has(p.key);
    const fold = (e) => {
      e.stopPropagation();
      folded ? S.plansFolded.delete(p.key) : S.plansFolded.add(p.key);
      store.set('plansFolded', [...S.plansFolded]);
      renderPlans();
    };
    const head = planHead(p, [planDone(st)]);
    head.prepend(h('span', { class: 'fold', title: folded ? 'show its tasks' : 'hide its tasks', onclick: fold }, folded ? '▸' : '▾'));
    if (S.focus !== p.id) head.querySelector('.muteb, .focusb')?.before(h('button', { class: 'icon hideb', title: 'hide this plan from your lists (yours only; under Hidden plans, at the end; what needs you from it still shows)', onclick: (e) => (e.stopPropagation(), setHidden(p, true)) }, lineIcon(...EYE, SLASH)));
    kids.push(h('section', { class: 'pgrp', style: `--pc:${colourOf(p)}` }, head, folded ? '' : h('div', { class: 'tree' }, mineTree(p) ?? (st.order.length ? treeRows(p, st.order.map((id) => st.tasks[id])) : h('div', { class: 'empty' }, 'no tasks yet')))));
  }
  if (!open.length) kids.push(h('div', { class: 'empty' }, 'No open plans. ', h('a', { onclick: () => openNewPlan() }, '+ New plan')));
  const held = S.focus ? [] : openPlans().filter(paused).sort((a, b) => planTitle(a).localeCompare(planTitle(b)));
  if (held.length) {
    kids.push(h('div', { class: 'sub-h', title: 'set aside: nothing of them needs you until you resume them', onclick: () => ((S.pausedOpen = !S.pausedOpen), store.set('pausedOpen', S.pausedOpen), renderPlans()) }, S.pausedOpen ? '▾' : '▸', 'Paused plans', h('span', { class: 'n' }, held.length)));
    if (S.pausedOpen) for (const p of held) kids.push(h('div', { class: 'trow fin', dataset: { open: `plan#${p.key}` }, title: p.st.status_message ?? '', onclick: () => openPlan(p) }, h('span', {}, '⏸'), h('span', { class: 'tt' }, planTitle(p)), h('span', { class: 'side' }, p.st.status_message && !/^paused by the human$/.test(p.st.status_message) ? p.st.status_message : p.project.name)));
  }
  const hid = S.focus ? [] : openPlans().filter(hiddenPlan).sort((a, b) => planTitle(a).localeCompare(planTitle(b)));
  if (hid.length) {
    kids.push(h('div', { class: 'sub-h', title: 'hidden by you (this browser): what needs you from them still shows', onclick: () => ((S.hiddenOpen = !S.hiddenOpen), store.set('hiddenOpen', S.hiddenOpen), renderPlans()) }, S.hiddenOpen ? '▾' : '▸', 'Hidden plans', h('span', { class: 'n' }, hid.length)));
    if (S.hiddenOpen)
      for (const p of hid)
        kids.push(h('div', { class: 'trow fin', dataset: { open: `plan#${p.key}` }, onclick: () => openPlan(p) }, h('span', {}, p.team?.shared ? '⇄' : '▣'), h('span', { class: 'tt' }, planTitle(p)), h('span', { class: 'side' }, p.project.name, ' ', h('a', { class: 'unhide', title: 'show it in your lists again', onclick: (e) => (e.stopPropagation(), setHidden(p, false)) }, 'show'))));
  }
  // put away on this devpod (src/away.mjs): Continue brings one back
  const away = S.focus ? [] : allPlans().filter((p) => p.away);
  if (away.length) {
    kids.push(h('div', { class: 'sub-h', title: 'put away on this devpod: their task directories (and a shared plan\'s documents) freed; read-only until you continue one', onclick: () => ((S.awayOpen = !S.awayOpen), store.set('awayOpen', S.awayOpen), renderPlans()) }, S.awayOpen ? '▾' : '▸', 'Put away', h('span', { class: 'n' }, away.length)));
    if (S.awayOpen)
      for (const p of away)
        kids.push(
          h('div', { class: 'trow fin', dataset: { open: `plan#${p.key}` }, title: `put away ${new Date(p.away.at).toLocaleString()}: read-only as it was then; Continue to work on it`, onclick: () => openPlan(p) },
            h('span', {}, p.away.shared ? '⇄' : '▣'),
            h('span', { class: 'tt' }, p.summary?.title ?? p.id),
            h('span', { class: 'side' }, p.project.name, ' ', h('a', { class: 'continueb', title: 'continue it here', onclick: (e) => (e.stopPropagation(), continueAway(p)) }, 'Continue')),
          ),
        );
  }
  const closed = S.focus ? [] : allPlans().filter((p) => !p.open && !p.away);
  if (closed.length) {
    kids.push(h('div', { class: 'sub-h', onclick: () => ((S.closedOpen = !S.closedOpen), store.set('closedOpen', S.closedOpen), renderPlans()) }, S.closedOpen ? '▾' : '▸', 'Closed plans', h('span', { class: 'n' }, closed.length)));
    if (S.closedOpen) for (const p of closed) kids.push(h('div', { class: 'trow fin', dataset: { open: `plan#${p.key}` }, onclick: () => openPlan(p) }, h('span', {}, '▣'), h('span', { class: 'tt' }, planTitle(p)), h('span', { class: 'side' }, p.project.name)));
  }
  redraw($('#plans .body'), kids);
}
// ---------------------------------------------------------------- panels: shown and hidden
// Every panel but In flight can be hidden (its header's –, its icon on the rail, alt+shift+1…4);
// the rail on the left brings it back, its badge saying what it holds meanwhile.
const PANELS = [
  // icons: 20×20, drawn with the text colour
  { id: 'plans', label: 'Plans', svg: '<path d="M3 4.5h14M6 10h11M9 15.5h8"/><circle cx="3.5" cy="10" r=".6"/><circle cx="6.5" cy="15.5" r=".6"/>' },
  { id: 'needs', label: 'Needs you', svg: '<circle cx="10" cy="10" r="7.2"/><path d="M10 6v5"/><circle cx="10" cy="14" r=".7"/>' },
  { id: 'todos', label: 'Your tasks', svg: '<rect x="3" y="3" width="14" height="14" rx="2.5"/><path d="M6.5 10.2l2.3 2.3 4.7-5"/>' },
  { id: 'terms', label: 'Terminal', svg: '<rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="M5.5 8l2.5 2-2.5 2M10 13h4"/>' },
];
const railIcon = (x) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 20 20');
  el.innerHTML = x.svg; // constant markup above
  return el;
};
const shown = (id) => (id === 'terms' ? !document.body.classList.contains('terms-hidden') : !document.body.classList.contains(`hide-${id}`));
function togglePanel(id, show = !shown(id)) {
  if (id === 'terms') toggleTerminals(show);
  else {
    document.body.classList.toggle(`hide-${id}`, !show);
    store.set('panels', { ...store.get('panels', {}), [id]: show ? 'shown' : 'hidden' });
    if (show) id === 'plans' ? renderPlans() : renderNeeds();
  }
  renderRail();
  requestAnimationFrame(() => terms.refit());
}
function renderRail() {
  const plans = S.ov ? openPlans().filter(inFocus) : [];
  const needs = plans.reduce((a, p) => a + needsShown(p).length, 0) + (S.focus ? 0 : invitesShown().length);
  const todos = plans.reduce((a, p) => a + p.attention.todos.length, 0);
  const freshTodos = newTodos(plans).length;
  const waiting = plans.some((p) => p.attention.mine.some((it) => it.kind === 'coordinator' || it.kind === 'prompt'));
  const badge = { needs: needs ? h('span', { class: 'badge hot' }, String(needs)) : '', todos: todos ? h('span', { class: `badge todo${freshTodos ? ' new' : ''}`, title: freshTodos ? `${freshTodos} new` : '' }, String(todos)) : '', terms: waiting ? h('span', { class: 'badge dot', title: 'a coordinator or agent waits for you' }) : '' };
  const tip = { needs: needs ? ` · ${needs} need${needs === 1 ? 's' : ''} you` : '', todos: todos ? ` · ${todos}${freshTodos ? ` (${freshTodos} new)` : ''}` : '', terms: waiting ? ' · one waits for you' : '' };
  if (ws.current() !== 'cockpit') {
    // another workspace: its own panels, then Needs you (the slide-in), the terminal
    const mine = wsPanels.filter((p) => p.ws === ws.current());
    const icon = (p) => (p.svg ? railIcon(p) : h('span', { class: 'ricon' }, p.icon || '▣'));
    $('#rail').replaceChildren(
      h('button', { 'aria-pressed': String(ws.needsOpen()), title: `Needs you${tip.needs} (n)`, onclick: () => (ws.toggleNeeds(), renderRail()) }, railIcon(PANELS[1]), badge.needs),
      ...mine.map((p, i) => {
        const on = !!p.shown();
        const b = p.badge?.();
        return h('button', { 'aria-pressed': String(on), title: `${on ? 'hide' : 'show'} ${p.label}${i < 4 ? ` (alt+shift+${i + 1})` : ''}`, onclick: () => (p.toggle(), renderRail()) }, icon(p), b ? h('span', { class: 'badge' }, String(b)) : '');
      }),
      // (a workspace that shows terminals itself has no terminal panel)
      ...(ownTerminals() ? [] : [h('span', { class: 'sep' }), h('button', { 'aria-pressed': String(shown('terms')), title: `${shown('terms') ? 'hide' : 'show'} the terminal${tip.terms} (ctrl+\`)`, onclick: () => togglePanel('terms') }, railIcon(PANELS[3]), badge.terms)]),
    );
    return;
  }
  $('#rail').replaceChildren(
    ...PANELS.flatMap((x, i) => [
      ...(x.id === 'terms' ? [h('span', { class: 'sep' })] : []),
      h('button', { 'aria-pressed': String(shown(x.id)), title: `${shown(x.id) ? 'hide' : 'show'} ${x.label}${tip[x.id] ?? ''} (alt+shift+${i + 1})`, onclick: () => togglePanel(x.id) }, railIcon(x), badge[x.id] ?? ''),
    ]),
  );
}

// ---------------------------------------------------------------- In flight
// What is being worked on now and how its runs go: per plan (a box under its name), a card
// per task in progress. Cards keep their size and place (the plan's order): only their
// content changes. What waits for someone is in Needs you, not here.
const currentWork = (st) => st.order.map((id) => st.tasks[id]).filter((t) => !t.children.length && t.status === 'in_progress');
/**
 * Whose a task's work is: its holder (a shared plan: the person whose coordinator handles it), else its owner's person (an agent's or coordinator's, from what it wrote;
 * a person's own), null when unknown. Yours: yours, or a plan without other people.
 */
const personOfTask = (p, t) => {
  return t.holder ?? p.team?.persons?.[t.owner] ?? (typeof t.owner === 'string' && t.owner.includes('@') ? t.owner : t.owner === (S.ov?.human ?? 'human') ? t.owner_person ?? null : null);
};
const teamPlan = (p) => !!p.team?.me && Object.keys(p.team?.names ?? {}).length > 1;
/**
 * The tasks you coordinate in a plan (a coordinator set to each, its focus: docs/team-plans.md),
 * still open, in the plan's order: each the cockpit's own card, as a plan is, under the plan's
 * band. None: the plan is one card, as it always was.
 */
function focusesOf(p) {
  const st = p.st;
  const ids = new Set();
  const mine = (person) => !teamPlan(p) || !person || person === p.team.me;
  for (const c of p.coordinators ?? []) if (c.focus && mine(c.person)) ids.add(c.focus);
  for (const a of p.agents ?? []) if (a.role === 'coordinator' && a.focus && !a.exited) ids.add(a.focus);
  return st.order.filter((id) => ids.has(id) && st.tasks[id] && !['done', 'cancelled'].includes(st.tasks[id].rollup_status ?? st.tasks[id].status));
}
/** The task you coordinate that a task is in (the nearest: a part of T4.1 is T4.1's, not T4's), or null. */
function unitOf(p, tid, fs = focusesOf(p)) {
  for (let t = p.st.tasks[tid]; t; t = t.parent ? p.st.tasks[t.parent] : null) if (fs.includes(t.id)) return t.id;
  return null;
}
/** The task a coordinator is set to (its focus), by its id. */
const focusOfActor = (p, id) => (id ? (p.coordinators ?? []).find((c) => c.id === id)?.focus ?? (p.agents ?? []).find((a) => a.name === id || a.id === id)?.focus ?? null : null);
/** Which task you coordinate an item of Needs you belongs to: its task's, else its coordinator's (a question it asked you), else none. */
function itemUnit(p, it, fs = focusesOf(p)) {
  const tid = it.task ?? focusOfActor(p, it.actor) ?? (it.question ? focusOfActor(p, p.st.fquestions?.[it.question]?.actor) : null);
  return tid ? unitOf(p, tid, fs) : null;
}
const yoursToo = (p, t) => !teamPlan(p) || (personOfTask(p, t) ?? p.team.me) === p.team.me;
/** The work in progress the lens shows: Mine, yours (your coordinator's and agents'); the whole plan, all of it. */
const workOf = (p) => currentWork(p.st).filter((t) => S.lens === 'plan' || yoursToo(p, t));
const othersWork = (p) => currentWork(p.st).filter((t) => !yoursToo(p, t));
function idleReason(st, of = null, coord = null) {
  const leaves = of ?? st.order.map((id) => st.tasks[id]).filter((t) => !t.children.length);
  if (!leaves.length) return 'no tasks yet';
  if (leaves.every((t) => ['done', 'failed', 'cancelled'].includes(t.status))) return st.open_team_questions?.length ? `all tasks finished · ${st.open_team_questions.length} open question${st.open_team_questions.length === 1 ? '' : 's'}` : `all tasks finished${st.status === 'active' && coord === 'working' ? ': the coordinator is at work on what comes next' : ''}`;
  if (st.status === 'paused') return 'paused';
  const n = (f) => leaves.filter(f).length;
  const bits = [];
  if (n((t) => t.status === 'review')) bits.push(`${n((t) => t.status === 'review')} in review`);
  if (n((t) => t.status === 'blocked')) bits.push(`${n((t) => t.status === 'blocked')} blocked`);
  if (n((t) => t.ready && !t.owner)) bits.push(`${n((t) => t.ready && !t.owner)} ready, not started`);
  if (n((t) => t.status === 'todo' && t.waiting_on.length)) bits.push(`${n((t) => t.status === 'todo' && t.waiting_on.length)} waiting on dependencies`);
  return 'Nothing in progress' + (bits.length ? ': ' + bits.join(', ') : '');
}
const segs = (list) => list.map(([text, style]) => h('span', { class: style ? style.split(' ').map((x) => `st-${x}`).join(' ') : '' }, text));
/** The leaves under a task (itself when it has no parts). */
function leavesOf(st, t) {
  return t.children.length ? t.children.flatMap((id) => (st.tasks[id] ? leavesOf(st, st.tasks[id]) : [])) : [t];
}
/**
 * The parts of a plan: its top-level tasks that have parts, each with its own state.
 * Not a sequence: parts run side by side unless one depends on another, so there is no one
 * "current" part; every part with work in progress is marked, and one that waits says on what.
 */
function partsOf(p) {
  const st = p.st;
  const top = st.order.map((id) => st.tasks[id]).filter((t) => !(t.depth ?? 0) && t.children.length);
  if (!top.length) return null;
  return h(
    'div',
    { class: 'stages' },
    h('span', { class: 'lbl' }, 'Parts'),
    top.map((t) => {
      const s = t.rollup_status ?? t.status;
      const leaves = leavesOf(st, t);
      const running = leaves.filter((x) => x.status === 'in_progress').length;
      const fin = leaves.filter((x) => ['done', 'cancelled'].includes(x.status)).length;
      const waits = [...new Set(leaves.flatMap((x) => (x.status === 'todo' ? x.waiting_on : [])).filter((d) => !leaves.some((x) => x.id === d)))];
      const note = running ? `${running} in progress` : waits.length && s === 'todo' ? `after ${waits.join(', ')}` : leaves.length > 1 && fin < leaves.length ? `${fin}/${leaves.length}` : '';
      return h(
        'span',
        { class: `s-${s}${running ? ' on' : ''}`, title: `${t.id} ${t.title}: ${s.replace('_', ' ')}${note ? `, ${note}` : ''}`, onclick: () => openTask(p, t.id) },
        `${STATUS_ICON[s] ?? ''} ${t.title}`,
        note ? h('span', { class: 'dim' }, ` ${note}`) : '',
      );
    }),
  );
}
/** A task's run at a glance: a box of fixed height (the kind's compact view). */
function glanceOf(p, t) {
  const g = p.glance?.[t.id];
  if (!g) return h('div', { class: 'glance none' }, h('div', { class: 'gh dim' }, 'no command running'));
  const when = g.active ? `${g.approval ? 'waits for your approval' : g.waiting ? 'waiting' : 'running'} ${ago(g.since)}` : g.exit != null ? `exit ${g.exit} · ${ago(g.ts)} ago` : ago(g.ts);
  return h(
    'div',
    { class: 'glance', title: `${g.cmd ?? g.ref}\nopen the live view`, onclick: () => openLive(p, t.id, g.ref) },
    h('div', { class: 'gh' }, h('span', { class: runClass(g) }, `${runGlyph(g)} ${g.kind}`), h('span', { class: `gl ${runClass(g)}` }, g.summary.line || first(g.cmd ?? '', 80)), h('span', { class: 'gw' }, when, g.runs > 1 ? ` · ${g.runs} runs` : '')),
    g.lines.map((l) => h('div', { class: 'ln' }, segs(l))),
  );
}
/**
 * A task's steps in one line of fixed height, whatever its width: a track (a segment per
 * step: done, current, to do, failed; its title on hover), then where it is, the current
 * step first so it is never what gets cut, then the next one if there is room.
 */
function stepTrack(steps, at, done) {
  const failed = steps.findIndex((s) => s.status === 'failed');
  const cur = at >= 0 ? at : failed >= 0 ? failed : steps.findIndex((s) => s.status === 'todo');
  const all = steps.map((s) => `${STEP[s.status] ?? '○'} ${s.n}. ${s.title}`).join('\n');
  const track = h('span', { class: 'track', title: all }, steps.map((s) => h('i', { class: s.status, title: `${s.n}. ${s.title}: ${s.status.replace('_', ' ')}` })));
  if (cur < 0) return [track, h('span', { class: 'n' }, `${steps.length}/${steps.length}`), h('span', { class: 'done', title: all }, `✓ all ${steps.length} steps done`)];
  const c = steps[cur];
  const next = steps.slice(cur + 1).find((s) => s.status === 'todo');
  return [
    track,
    h('span', { class: 'n' }, `${cur + 1}/${steps.length}`),
    h('span', { class: `cur ${c.status}`, title: all }, `${STEP[c.status] ?? '○'} ${c.title}`),
    next ? h('span', { class: 'next', title: all }, `next: ${next.title}`) : '',
  ];
}
function taskCard(p, t, { small = false } = {}) {
  const agent = agentOf(p, t.owner);
  const hv = p.health?.[t.id];
  // (small: under its person's heading, the agent alone)
  const who = t.owner ? (small ? t.owner : whoOf(p, t.owner, t.owner_person)) : '';
  const steps = t.steps || [];
  const at = steps.findIndex((s) => s.status === 'in_progress');
  const done = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const tool = (label, run) => h('button', { onclick: (e) => (e.stopPropagation(), run()) }, label);
  const state = agent ? `${agent.status} ${ago(agent.since)}` : hv === 'elsewhere' ? 'elsewhere' : t.owner === S.ov.human ? '' : 'no session';
  return h(
    'div',
    { class: `tcard${small ? ' small' : ''}`, dataset: { open: `task#${p.key}#${t.id}` } },
    h(
      'div',
      { class: 'th' },
      h('span', { class: 'tid', onclick: () => openTask(p, t.id) }, t.id),
      h('span', { class: 'tt', title: `${t.title}: open the task`, onclick: () => openTask(p, t.id) }, t.title),
      h('span', { class: 'tools' }, tool('Live', () => openLive(p, t.id)), tool('Ask', () => compose(openTask(p, t.id), 'note', p, t.id, `Ask the coordinator about ${t.id}`, ASK)), tool('Changes', () => openDiff(p, t.id))),
      h('span', { class: `who${hv === 'orphan' ? ' c-red' : ''}`, title: agent ? 'its terminal' : '', onclick: () => agent && showTerminal(agent.handle, true) }, h('span', { class: `dot ${agent?.status ?? 'off'}` }), h('b', {}, who), ` ${state}`),
    ),
    h(
      'div',
      { class: 'steps' },
      steps.length ? stepTrack(steps, at, done) : h('span', { class: 'dim', title: t.last_message ?? '' }, t.last_message ?? 'no steps'),
    ),
    // another person's: what it is at, no live view (the task's page has it)
    small ? '' : glanceOf(p, t),
  );
}
/**
 * The cards of a plan, nested under their parent tasks as the plan's tree is (subtask ids
 * say little; their parents do): a parent's own cards first, then its parts that have work,
 * each a box of its own. Siblings run side by side; nothing here implies an order.
 */
function workGroups(p, work, small = false, base = null) {
  const st = p.st;
  const node = (task) => ({ task, cards: [], kids: new Map() });
  const root = node(null);
  for (const t of work) {
    let n = root;
    const ps = parentsOf(p, t);
    for (const a of t.id === base ? [] : ps.slice(base ? ps.findIndex((x) => x.id === base) + 1 : 0)) {
      if (!n.kids.has(a.id)) n.kids.set(a.id, node(a));
      n = n.kids.get(a.id);
    }
    n.cards.push(t);
  }
  const draw = (n) => {
    const cards = n.cards.length ? h('div', { class: 'cards' }, n.cards.map((t) => taskCard(p, t, { small }))) : '';
    const subs = [...n.kids.values()].sort((a, b) => st.order.indexOf(a.task.id) - st.order.indexOf(b.task.id)).map(draw);
    if (!n.task) return [cards, ...subs];
    const kids = n.task.children.map((id) => st.tasks[id]).filter(Boolean);
    const fin = kids.filter((x) => ['done', 'cancelled'].includes(x.rollup_status ?? x.status)).length;
    return h(
      'div',
      { class: 'subgrp' },
      h('div', { class: 'subgrp-h', title: 'open the task', onclick: () => openTask(p, n.task.id) }, h('span', { class: 'tid' }, n.task.id), h('span', { class: 'pt' }, n.task.title), h('span', { class: 'right' }, `${fin}/${kids.length} parts done`)),
      cards,
      ...subs,
    );
  };
  return draw(root);
}
/**
 * A plan's work in progress. The whole plan of a shared plan: yours first, as cards with
 * their live view; then others', by person, smaller (where each is; the task has the rest).
 */
function flightWork(p, work) {
  if (S.lens !== 'plan' || !teamPlan(p)) return workGroups(p, work);
  const mine = work.filter((t) => yoursToo(p, t));
  const by = new Map();
  for (const t of work.filter((x) => !yoursToo(p, x))) {
    const who = personOfTask(p, t) ?? '';
    by.set(who, [...(by.get(who) ?? []), t]);
  }
  if (!by.size) return workGroups(p, work);
  return [
    h('div', { class: 'flight-part' }, h('span', { class: 'lbl' }, 'Yours'), h('span', { class: 'dim' }, mine.length ? `${mine.length} in progress` : 'nothing in progress')),
    mine.length ? workGroups(p, mine) : '',
    ...[...by].flatMap(([who, ts]) => [
      h('div', { class: 'flight-part others' }, h('span', { class: 'lbl' }, who ? `${whoOf(p, who)}’s` : 'Others’'), h('span', { class: 'dim' }, `${ts.length} in progress · on their devpod`)),
      workGroups(p, ts, true),
    ]),
  ];
}
function renderFlight() {
  trackTurns(); // (as renderSummary)
  const kids = [];
  const plans = planOrder();
  let running = 0;
  for (const p of plans) {
    const st = p.st;
    const c = p.coordinator || {};
    const ca = coordAgentOf(p);
    const work = workOf(p);
    running += work.length;
    // Mine: the tasks you coordinate, a card each under the plan's line
    const fs = S.lens === 'plan' ? [] : focusesOf(p);
    if (fs.length) {
      kids.push(...flightBand(p, fs, work));
      continue;
    }
    // nothing in progress in it (Mine: of yours; the whole plan, V: of anyone's): its line alone
    if (!work.length && !(S.focus === p.id)) {
      kids.push(planLine(p));
      continue;
    }
    const pct = Math.round((st.progress || 0) * 100);
    const queued = p.attention.queued || [];
    // your coordinator when it runs here (in a shared plan: yours, not the plan's first one's)
    const coordEl = ca
      ? h('span', { class: 'coord click', title: 'its terminal', onclick: (e) => (e.stopPropagation(), showTerminal(ca.handle, true)) }, h('span', { class: `dot ${ca.status}` }), `coordinator ${ca.name} ${ca.status} ${ago(ca.since)}`)
      : c.away
        ? h('span', { class: 'coord' }, h('span', { class: 'dot idle' }), `coordinator ${whoOf(p, c.id)} elsewhere`)
        : h('span', { class: 'coord c-red' }, h('span', { class: 'dot off' }), 'no coordinator');
    kids.push(
      h(
        'section',
        { class: 'pgrp', style: `--pc:${colourOf(p)}` },
        flightHead(p, [h('span', { class: 'bar', title: `${pct}%` }, h('i', { style: `width:${pct}%` })), `${planDone(st)} done`]),
        h(
          'div',
          { class: 'pfacts' },
          coordEl,
          queued.length ? h('span', { class: 'click', title: queued.map((it) => `${it.task ?? 'plan'}: ${QUEUED[it.kind] ?? it.kind}`).join('\n'), onclick: () => openPlan(p) }, `${queued.length} waiting for the coordinator`) : '',
          h('span', { class: 'grow' }),
          h('span', { title: 'the plan’s last change' }, `changed ${ago(st.updated_at)} ago`),
        ),
        partsOf(p) ?? '',
        st.checkpoint?.message ? h('div', { class: 'stand', title: `${st.checkpoint.message}\n— ${st.checkpoint.actor}, ${ago(st.checkpoint.ts)} ago` }, h('span', { class: 'lbl' }, 'Where it stands'), first(mdPlain(st.checkpoint.message), 240)) : '',
        work.length ? flightWork(p, work) : h('div', { class: 'why' }, S.lens !== 'plan' && othersWork(p).length ? `Nothing of yours in progress: ${othersWork(p).length} of others’ (the whole plan, V)` : idleReason(st, null, ca?.status)),
      ),
    );
  }
  if (!plans.length) kids.push(h('div', { class: 'empty' }, 'No open plans. Start one with your coordinator (atf coordinate), or `atf init` in a project.'));
  $('#flight-sum').textContent = plans.length ? `${running} task${running === 1 ? '' : 's'} ${S.lens === 'plan' ? '' : 'of yours '}in progress · ${plans.length} plan${plans.length === 1 ? '' : 's'}` : '';
  // others' work in progress (Mine): a click away, as what is nobody's yet
  const elsewhere = S.lens === 'plan' ? [] : plans.flatMap((p) => othersWork(p).map((t) => ({ t, p })));
  $('#flight-others').replaceChildren(
    elsewhere.length ? h('button', { class: 'nobody-chip others', title: `in progress for others: the whole plan shows it (V)\n${elsewhere.map(({ t, p }) => `${t.id} ${t.title} · ${whoOf(p, personOfTask(p, t) ?? '?')}`).join('\n')}`, onclick: () => setLens('plan') }, `${elsewhere.length} of others`) : '',
  );
  redraw($('#flight .body'), kids);
  markOpen();
}

/** A plan's coordinator in In flight's facts: yours here, elsewhere, or none. */
function coordFact(p) {
  const c = p.coordinator || {};
  const ca = coordAgentOf(p);
  return ca
    ? h('span', { class: 'coord click', title: 'its terminal', onclick: (e) => (e.stopPropagation(), showTerminal(ca.handle, true)) }, h('span', { class: `dot ${ca.status}` }), `coordinator ${ca.name} ${ca.status} ${ago(ca.since)}`)
    : c.away
      ? h('span', { class: 'coord' }, h('span', { class: 'dot idle' }), `coordinator ${whoOf(p, c.id)} elsewhere`)
      : h('span', { class: 'coord dim' }, h('span', { class: 'dot off' }), 'no plan coordinator');
}
/** A plan's tasks done of those to do (its leaves, cancelled ones not counted: what its progress is over). */
const planDone = (st) => `${st.counts?.done ?? 0}/${st.total ?? 0}`;
const planProgress = (p) => {
  const st = p.st;
  const pct = Math.round((st.progress || 0) * 100);
  return [h('span', { class: 'bar', title: `${pct}%` }, h('i', { style: `width:${pct}%` })), `${planDone(st)} done`];
};
/**
 * A plan where you coordinate tasks (Mine): its line (its name, how far it is, its
 * coordinator, what is for it: a click opens it), then a card per task you coordinate, as a
 * plan's, in the plan's colour; your work outside them last. Focused on one task: its card alone.
 */
function flightBand(p, fs, work) {
  const by = new Map(fs.map((id) => [id, []]));
  const rest = [];
  for (const t of work) {
    const u = unitOf(p, t.id, fs);
    u ? by.get(u).push(t) : rest.push(t);
  }
  const only = S.focusTask && S.focus === p.id ? S.focusTask : null;
  const cards = (only ? [only] : fs).filter((id) => by.has(id)).map((id) => unitCard(p, id, by.get(id), fs));
  if (only) return cards;
  return [
    planLine(p),
    ...cards,
    rest.length ? h('div', { class: 'unit rest', style: `--pl:${colourOf(p)}` }, h('div', { class: 'unit-h' }, h('span', { class: 'pt' }, 'The rest of the plan'), h('span', { class: 'right' }, `${rest.length} in progress`)), h('div', { class: 'unit-b' }, workGroups(p, rest))) : '',
  ];
}
/** A plan in In flight as one line: its name, what waits for a coordinator, how far it is (a click opens it). */
function planLine(p) {
  const queued = p.attention.queued || [];
  const line = flightHead(p, [queued.length ? h('span', { title: queued.map((it) => `${it.task ?? 'plan'}: ${QUEUED[it.kind] ?? it.kind}`).join('\n') }, `${queued.length} waiting for a coordinator`) : '', ...planProgress(p)]);
  line.classList.add('plan-line');
  line.style.setProperty('--pc', colourOf(p));
  return line;
}
/** A task you coordinate: a plan of its own in In flight. */
function unitCard(p, tid, work, fs) {
  const st = p.st;
  const t = st.tasks[tid];
  const fc = focusAgentOf(p, tid);
  const waits = (p.attention?.mine ?? []).some((it) => (it.kind === 'coordinator' || it.kind === 'prompt') && fc && it.actor === fc.name);
  // its leaves, less those of the tasks you coordinate inside it (their own cards)
  const leaves = leavesOf(st, t).filter((x) => unitOf(p, x.id, fs) === tid);
  const fin = leaves.filter((x) => ['done', 'cancelled'].includes(x.status)).length;
  const coordEl = fc
    ? h('span', { class: `cchip${waits ? ' waits' : ''}`, title: `its coordinator ${fc.name} · ${waits ? 'waits for you' : `${fc.status} ${ago(fc.since)}`} · its terminal`, onclick: (e) => (e.stopPropagation(), showTerminal(fc.handle, true)) }, h('span', { class: `dot ${waits ? 'blocked' : fc.status}` }), fc.name)
    : h('span', { class: 'cchip off', title: `no coordinator runs for ${tid}: start its coordinator again (it carries on with the task's implementation plan)`, onclick: (e) => (e.stopPropagation(), coordinator(p, false, tid)) }, h('span', { class: 'dot off' }), '▶ Continue its implementation plan');
  const inner = parentsOf(p, t);
  return h(
    'div',
    { class: 'unit', style: `--pl:${colourOf(p)}`, dataset: { unit: `${p.key}#${tid}` } },
    h(
      'div',
      { class: 'unit-h', title: 'open the task', onclick: () => openTask(p, tid) },
      h('span', { class: 'tid' }, tid),
      inner.length ? h('span', { class: 'sup' }, inner.map((x) => `${x.title} › `)) : '',
      h('span', { class: 'pt' }, t.title),
      h('span', { class: 'right' }, t.waiting_on?.length ? h('span', { class: 'c-yellow', title: 'its parts start once these are done: shape it meanwhile' }, `waits on ${t.waiting_on.join(', ')}`) : '', coordEl, leaves.length > 1 || t.children.length ? `${fin}/${leaves.length} done` : '', unitFocusButton(p, tid)),
    ),
    t.checkpoint?.message ? h('div', { class: 'stand', title: `${t.checkpoint.message}\n— ${t.checkpoint.actor}, ${ago(t.checkpoint.ts)} ago` }, h('span', { class: 'lbl' }, 'Where it stands'), first(mdPlain(t.checkpoint.message), 240)) : '',
    work.length ? h('div', { class: 'unit-b' }, workGroups(p, work, false, tid)) : h('div', { class: 'why' }, t.waiting_on?.length && !t.children.length ? `Waits on ${t.waiting_on.join(', ')}: shape it meanwhile` : !t.children.length && t.status === 'todo' ? 'Not broken down yet: its coordinator shapes it' : idleReason(st, leaves)),
  );
}
// ---------------------------------------------------------------- a plan's log and changes (inspector)
const LOG_HIDDEN = new Set(['task.snapshot', 'task.session', 'plan.session']);
/** The plan's last events (the previous ones stay shown while a newer version loads). */
function logOf(p) {
  return versioned(S.logs, p.key, p.st.last_seq, `log?${q({ root: p.root, plan: p.id, n: 300 })}`, () => refreshIf((v) => v.kind === 'planlog' && v.pk === p.key), (e) => toast(e.message, true))?.events ?? null;
}
function logList(p) {
  const evs = logOf(p);
  if (!evs) return [h('div', { class: 'empty' }, 'loading…')];
  const all = evs.filter((e) => !LOG_HIDDEN.has(e.type)).sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));
  if (!all.length) return [h('div', { class: 'empty' }, 'No events.')];
  return all.slice(0, 400).map((e) => {
    const d = e.data || {};
    const status = e.type.endsWith('.status');
    let what = status ? `→ ${String(d.status).replace('_', ' ')}${d.message ? `  ${d.message}` : ''}` : d.message ?? d.title ?? d.assignee ?? d.ref ?? d.summary ?? (d.percent != null ? `${d.percent}%` : '');
    if (typeof what !== 'string') what = JSON.stringify(what);
    return h(
      'div',
      { class: 'item', title: `${e.ts} · ${e.type}`, onclick: () => (e.task ? openTask(p, e.task) : null) },
      h('span', { class: `ic ${status ? `s-${d.status}` : 'dim'}` }, status ? STATUS_ICON[d.status] ?? '·' : '·'),
      h('span', { class: 't' }, h('b', {}, e.actor?.id ?? ''), e.task ? `${e.task} ` : '', h('span', { class: 'dim' }, e.type.replace(/^(task|plan)\./, ''))),
      h('span', { class: 'side' }, new Date(e.ts).toLocaleTimeString()),
      what ? h('span', { class: `sub${status ? ` s-${d.status}` : ''}` }, first(mdPlain(what), 300)) : '',
    );
  });
}
function changesList(p) {
  const c = changesOf(p);
  if (!c) return [h('div', { class: 'empty' }, 'reading the changes (git)…')];
  if (!c.plan.totals.files) return [h('div', { class: 'empty' }, 'No changes recorded yet.')];
  const out = [h('div', { class: 'empty' }, `${c.plan.totals.files} files · `, h('span', { class: 'c-green' }, `+${c.plan.totals.added}`), ' ', h('span', { class: 'c-red' }, `−${c.plan.totals.removed}`))];
  for (const id of p.st.order) {
    const ch = c.tasks[id];
    if (!ch) continue;
    const t = p.st.tasks[id];
    const away = ch.sets.find((x) => x.elsewhere);
    out.push(h('div', { class: 'item', onclick: () => openDiff(p, id), title: away ? `worked on another devpod: its pushed branch ${away.branch}` : null }, h('span', { class: `ic s-${t.status}` }, STATUS_ICON[t.status] ?? ''), h('span', { class: 't' }, h('b', {}, id), t.title, away ? h('span', { class: 'dim' }, `  · another devpod: ${away.branch}`) : ''), h('span', { class: 'side mono' }, h('span', { class: 'c-green' }, `+${ch.totals.added}`), ' ', h('span', { class: 'c-red' }, `−${ch.totals.removed}`))));
    for (const set of ch.sets)
      for (const f of set.files) {
        const also = (f.tasks || []).filter((x) => x !== id);
        out.push(
          h(
            'div',
            { class: 'item', title: f.project, onclick: () => openDiff(p, id, f.project), oncontextmenu: (e) => menu(e, [{ label: 'Diff', run: () => openDiff(p, id, f.project) }, { label: 'Open the file', run: () => openFile(p, f.project) }]) },
            h('span', { class: 'ic dim mono' }, f.status ?? ''),
            h('span', { class: 't mono', style: 'font-size:12px' }, '  ', f.project, also.length ? h('span', { class: 'c-yellow' }, `  also ${also.join(', ')}`) : ''),
            h('span', { class: 'side mono' }, h('span', { class: 'c-green' }, `+${f.added ?? 0}`), ' ', h('span', { class: 'c-red' }, `−${f.removed ?? 0}`)),
          ),
        );
      }
  }
  return out;
}

// ---------------------------------------------------------------- the command palette
/**
 * What the search finds: {kind, icon, label, detail, key?, run, rank?}. kind: 'command',
 * 'plan', 'task', 'doc', 'terminal'. A command's key is shown only where it works now.
 */
function paletteItems(wide = false) {
  const out = [];
  const inFocus = (p) => wide || !S.focus || p.id === S.focus; // (wide: this search over all plans)
  const v = drawer.current();
  const here = currentPlan();
  const cmd = (label, detail, run, key = null, rank = 2, icon = '›', words = '') => out.push({ kind: 'command', icon, label, detail, key, run, rank, words: `${words} ${WORDS(label)}` });
  // commands: the details' task or plan first (their keys work), then the plan you are at, then the rest
  if (v?.kind === 'task') {
    const p = planByKey(v.pk);
    if (p?.open) for (const a of actionsFor({ p, task: v.task, tab: v })) cmd(`${a.label}: ${v.task}`, `${p.st.tasks[v.task]?.title ?? ''} · ${planTitle(p)}`, a.run, a.key, 0);
  }
  for (const p of openPlans().filter(inFocus)) {
    const shownHere = v?.kind === 'plan' && v.pk === p.key;
    for (const a of actionsFor({ p, tab: shownHere ? v : undefined }).filter((x) => shownHere || !['m', 'c'].includes(x.key))) cmd(`${a.label}: ${planTitle(p)}`, p.project.name, a.run, shownHere ? a.key : null, shownHere ? 0 : p === here ? 1 : 2);
    const c = coordState(p);
    cmd(`Coordinator of ${planTitle(p)}`, c.tip, () => openCoordinator(p), here?.key === p.key ? 'C' : null, here?.key === p.key ? 1 : 2, h('span', { class: `dot ${c.cls}` }), 'open go to jump switch show terminal chat talk');
  }
  if (S.focus) cmd('Show all plans', 'end the focus', () => setFocus(null), 'F F', 1, '◎');
  if (here?.open && !S.hidden.has(here.key)) cmd(`Hide ${planTitle(here)}`, 'from your lists (yours only; what needs you still shows)', () => setHidden(here, true), null, 2, '◌', 'hide plan remove declutter list');
  for (const p of openPlans().filter((x) => S.hidden.has(x.key))) cmd(`Show ${planTitle(p)} again`, 'a plan you hid', () => setHidden(p, false), null, 2, '◌', 'unhide hidden plan show');
  if (teamOn() && (ws.current() === 'cockpit' || ws.needsOpen())) cmd(S.lens === 'plan' ? 'Lens: Mine' : 'Lens: Whole plan', S.lens === 'plan' ? 'only what needs you' : 'everything open on the plan, by whom it waits for', () => setLens(), 'V', 1, '◐', 'lens view everything unfiltered all people team whole plan mine filter');
  cmd(document.fullscreenElement ? 'Leave full screen' : 'Full screen', 'atf over the whole screen: no title bar, tabs or address bar (hold esc to leave)', toggleFullscreen, null, 3, '⛶', 'fullscreen maximize maximise whole screen hide toolbar address bar tabs title bar kiosk space room');
  cmd('atf in a window of its own', 'install as an app, or a shortcut that opens it without tabs', () => openSettings('browser'), null, 3, '▣', 'install app window shortcut pwa desktop taskbar standalone');
  cmd('Reset the layout', 'panel sizes, what is hidden or folded: as it comes (this browser)', resetLayout, null, 3, '↺', 'restore factory default layout panels sizes');
  cmd('Terminal: check the selection', 'measures of the terminal shown, then where a drag starts', checkSelection, null, 3, '⌖', 'select selection drag offset mouse diagnose debug');
  for (const p of openPlans()) {
    const at = p.key === here?.key;
    cmd(`Open ${planTitle(p)} in a new tab`, `focused · ${p.project.name}`, () => planInTab(p), at ? 'F t' : null, at ? 1 : 2, '↗', 'break out separate browser tab focus');
    cmd(`Open ${planTitle(p)} in a new window`, `focused · ${p.project.name} · a second screen`, () => planInTab(p, true), at ? 'F w' : null, 2, '↗', 'break out separate browser window popup monitor screen focus');
  }
  for (const p of openPlans()) if (S.focus !== p.id) cmd(`Focus on ${planTitle(p)}`, `only this plan · ${p.project.name}`, () => setFocus(p), here?.key === p.key && !S.focus ? 'F F' : null, here?.key === p.key ? 1 : 2, '◎');
  if (v) cmd(document.body.classList.contains('dwide') ? 'Details back to their width' : 'Details over all the panels', 'more room to read', () => drawer.toggleWide(), 'f', 1);
  PANELS.forEach((x, i) => cmd(`Show / hide ${x.label}`, 'panel', () => togglePanel(x.id), x.id === 'terms' ? 'ctrl+`' : `alt+shift+${i + 1}`));
  if (!ws.solo() && !ownTerminals()) cmd(document.body.classList.contains('terms-max') ? 'Terminal back to its height' : 'Terminal taller', 'over the panels above it', toggleTermsMax, `${prefix.text} z`, 2, '⤢', 'expand maximize enlarge bigger taller full zoom terminal panel console more room');
  cmd('New shell', 'in your home folder', () => newShell(), 'ctrl+shift+`');
  const dirs = new Set(); // one per project (its plans share its folder)
  for (const p of openPlans().filter(inFocus)) if (!dirs.has(p.project.dir)) dirs.add(p.project.dir), cmd(`New shell in ${p.project.name}`, shortPath(p.project.dir), () => newShell(p));
  cmd(notifyOn() ? 'Turn off notifications' : 'Turn on notifications', 'system notifications when something needs you (this browser)', () => $('#bell').click());
  for (const t of THEMES) if (t.id !== themeNow()) cmd(`Theme: ${t.name}`, `${t.group} · ${t.light ? 'light' : 'dark'} · saved in your settings`, () => saveTheme(t.id), null, 3, swatch(t), 'theme colours colors scheme appearance look dark light');
  cmd('New plan', 'in one of your places, a project, any folder', () => openNewPlan(), null, 1, '+', 'create start begin project folder');
  if (teamOn()) cmd('Join a shared plan', 'one your team shared: here, in a folder you choose', () => openNewPlan('join'), null, 1, '⇄', 'join shared team plan');
  if (teamOn() && here?.team && !here.team.shared && here.open) cmd('Share this plan with your team', planTitle(here), () => askShare(here), null, 1, '⇄', 'share team publish');
  ws.list().forEach((w, i) => w.name !== ws.current() && cmd(`Workspace: ${w.title}`, w.builtin ? 'built in' : w.source || 'a workspace', () => ws.switchTo(w.name), i < 9 ? `ctrl+alt+${i + 1}` : null, 2, w.icon || '▣', 'workspace switch layout'));
  for (const c of wsCommands) {
    const at = c.ws === ws.current();
    cmd(c.label, ws.list().find((w) => w.name === c.ws)?.title ?? c.ws, () => (at ? c.run() : ws.switchTo(c.ws).then(c.run)), at ? (c.key ?? null) : null, at ? 0 : 2, '›', c.words || '');
    out[out.length - 1].ws = c.ws; // (a workspace's own: found from there, or with "all workspaces")
  }
  cmd('Keys and help', 'every shortcut', () => help(), '?');
  cmd('Settings', 'yours: ~/.config/atf/config.toml', () => openSettings('user'), ',', 2, '⚙', 'preferences config configuration options');
  cmd('Settings: this browser', 'theme, terminal font, layout', () => openSettings('browser'), null, 2, '⚙', 'preferences font size weight layout reset');
  cmd('Settings: herdr', 'herdr’s ATF plugin config', () => openSettings('herdr'), null, 2, '⚙', 'preferences config plugin');
  for (const pr of projects()) cmd(`Settings: project ${pr.name}`, `${shortPath(pr.dir)}/.atf/config.toml`, () => openSettings('project', pr.root), null, 2, '⚙', 'preferences config project harness');
  // content
  for (const p of allPlans().filter(inFocus)) {
    out.push({ kind: 'plan', icon: '▣', label: planTitle(p), detail: `plan · ${p.project.name}${p.open ? '' : ' · closed'}`, run: () => openPlan(p), closed: !p.open });
    if (!p.open) {
      // a closed plan: its tasks and documents from the search's index (/api/search)
      const x = S.search?.plans.get(p.key);
      if (!x) continue;
      for (const t of x.tasks) out.push({ kind: 'task', icon: STATUS_ICON[t.status] ?? '·', label: `${t.id} ${t.title}`, detail: `${planTitle(p)} · closed`, run: () => openTask(p, t.id), closed: true });
      for (const d of x.docs) out.push({ kind: 'doc', icon: '📄', label: docName(d), detail: `document · ${planTitle(p)} · closed`, run: () => openFile(p, d), closed: true });
      continue;
    }
    if (!p.st) continue;
    for (const id of p.st.order) {
      const t = p.st.tasks[id];
      out.push({ kind: 'task', icon: STATUS_ICON[t.status] ?? '·', label: `${id} ${t.title}`, detail: planTitle(p), run: () => openTask(p, id) });
    }
    for (const d of p.st.documents ?? p.st.docs ?? []) out.push({ kind: 'doc', icon: '📄', label: docName(d), detail: `document · ${planTitle(p)}`, run: () => openFile(p, d) });
    for (const a of (p.agents || []).filter((x) => !x.exited)) out.push({ kind: 'terminal', icon: '⌨', label: a.name, detail: `terminal · ${a.task ?? a.role ?? ''} · ${planTitle(p)}`, run: () => showTerminal(a.handle, true) });
  }
  for (const sh of shells()) out.push({ kind: 'terminal', icon: '▭', label: `${sh.name} · ${shortPath(sh.cwd)}`, detail: sh.exited ? 'shell, exited' : 'shell', run: () => showTerminal(sh.id, !sh.exited) });
  // the keys (the help's table): Enter runs what the key does here, if anything; else the help
  const byKey = new Map(out.filter((x) => x.kind === 'command' && x.key).map((x) => [x.key, x]));
  for (const k of wsKeys) {
    const w = ws.list().find((x) => x.name === k.ws);
    const at = k.ws === ws.current();
    out.push({ kind: 'key', ws: k.ws, rank: at ? 0 : 2, icon: '⌨', label: k.label, detail: at ? `${w?.title ?? k.ws} (here)` : `${w?.title ?? k.ws} (that workspace)`, key: k.key, run: () => (ws.current() !== k.ws ? ws.switchTo(k.ws).then(k.run) : k.run()) });
  }
  for (const k of wsPrefixKeys) {
    const w = ws.list().find((x) => x.name === k.ws);
    const at = k.ws === ws.current();
    out.push({ kind: 'key', ws: k.ws, rank: at ? 0 : 2, icon: '⌨', label: k.label, detail: at ? `${w?.title ?? k.ws} (here)` : `${w?.title ?? k.ws} (that workspace)`, key: `${prefix.text} ${k.key}`, run: () => (ws.current() !== k.ws ? ws.switchTo(k.ws).then(k.run) : k.run()) });
  }
  for (const [section, rows] of HELP) {
    if (section === 'Mouse') continue;
    for (const [k, what, words] of rows) {
      const cmd = keyParts(k).map((x) => byKey.get(x)).find(Boolean);
      out.push({ kind: 'key', icon: '⌨', label: what, detail: section, key: k, words, run: cmd ? cmd.run : () => help() });
    }
  }
  return out;
}
/** More words a command is found by, from what it does (people search for what they want to do). */
const WORDS = (label) =>
  [
    [/^Start coordinator|^Replace coordinator/, 'run launch begin restart new session'],
    [/^Approve|^Mark done/, 'accept ok lgtm confirm finish complete'],
    [/^Request changes|^Comment/, 'reject decline send back rework fix'],
    [/^Answer|^Ask|^Message|^Note/, 'reply respond write tell send chat'],
    [/terminal|Terminal/, 'open go to jump switch show chat talk console'],
    [/^Focus on|^Show all plans/, 'filter only one plan hide others isolate concentrate'],
    [/^Details /, 'wide wider expand enlarge maximize fullscreen full width bigger more room'],
    [/^Show \/ hide/, 'toggle open close panel'],
    [/^New shell/, 'new create start terminal console shell bash zsh'],
    [/^Close plan/, 'finish complete end done archive'],
    [/^Keys and help/, 'shortcuts keyboard hotkeys'],
    [/^Turn (on|off) notifications/, 'alerts bell notify sound mute quiet silence'],
  ]
    .filter(([re]) => re.test(label))
    .map(([, w]) => w)
    .join(' ');
/** The search's modes: a prefix picks one (as in VS Code); Tab cycles them. */
const MODES = [
  { prefix: '', label: 'All', kinds: null, hint: 'Search plans, tasks, documents, terminals, commands…' },
  { prefix: '>', label: 'Commands', kinds: ['command'], hint: 'A command…' },
  { prefix: '#', label: 'Plans & tasks', kinds: ['plan', 'task'], hint: 'A plan or a task…' },
  { prefix: '/', label: 'Documents', kinds: ['doc'], hint: 'A document of a plan…' },
  { prefix: ':', label: 'Terminals', kinds: ['terminal'], hint: 'A terminal or a shell…' },
  { prefix: '?', label: 'Keys', kinds: ['key'], hint: 'A key (F, alt+shift+1 …) or what it does…' },
];
/** The keys of a help row: 'r · n' -> ['r', 'n'], '⌘K / ctrl+K' -> ['⌘K', 'ctrl+K']. */
const keyParts = (k) => String(k).split(/ · | \/ /).map((x) => x.trim()).filter(Boolean);
const modeOf = (text) => MODES.find((m) => m.prefix && text.startsWith(m.prefix)) ?? MODES[0];
/**
 * A match of a query: every word of it found (in any order: "coordinator open" finds what
 * "open coordinator" finds), each fuzzily (fuzzy, below); -1 when a word is not found.
 */
function score(text, query) {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return fuzzy(text, query);
  let s = 0;
  for (const w of words) {
    const x = fuzzy(text, w);
    if (x < 0) return -1;
    s += x;
  }
  return s + fuzzy(text, query) * 0.5; // in the order typed: better
}
/** A fuzzy match: the query's characters in order; better when together and at word starts. */
function fuzzy(label, query) {
  const l = label.toLowerCase();
  let s = 0,
    i = 0,
    last = -2;
  for (const ch of query.toLowerCase()) {
    if (ch === ' ') continue;
    const j = l.indexOf(ch, i);
    if (j < 0) return -1;
    s += j === last + 1 ? 3 : 1;
    if (j === 0 || /[\s/·-]/.test(l[j - 1])) s += 2;
    last = j;
    i = j + 1;
  }
  return s - l.length / 100;
}
/**
 * The closed plans' tasks and documents, for the search (fetched once, again when the
 * closed plans change). S.search: {sig, plans: Map key -> {tasks, docs}}.
 */
async function searchIndex() {
  const sig = allPlans().filter((p) => !p.open).map((p) => p.key).join('\n');
  if (S.search?.sig === sig) return false;
  const r = await api('search').catch(() => null);
  if (!r) return false;
  S.search = { sig, plans: new Map(r.plans.map((x) => [x.key, x])) };
  return true;
}
/**
 * Why a search shows nothing: nothing of that kind at all, or nothing that matches. In focus
 * (`focusName`) only that plan is searched (closed plans not at all): said so, with the way out.
 */
function emptyText(mode, qy, any, focusName) {
  const other = focusName ? ' To search the other plans: “search all plans” above.' : '';
  const noun = { '/': 'document', '#': 'plan or task', ':': 'terminal or shell', '>': 'command' }[mode.prefix] ?? 'result';
  if (qy && any) return `No ${noun} matches “${qy}”${focusName ? ` in ${focusName}` : ''}.${other}`;
  if (mode.prefix === '/') {
    const how = ' A plan lists its documents with --doc (atf plan update --doc FILE).';
    if (focusName) return `${focusName} has no documents.${how}${other}`;
    return qy ? `No plan has documents, open or closed.${how}` : `The open plans have no documents. Type to search the closed plans too.${how}`;
  }
  if (mode.prefix === ':') return focusName ? `No terminal or shell of ${focusName} is running.${other}` : 'No terminal or shell is running.';
  if (mode.prefix === '#') return focusName ? `${focusName} has no tasks.${other}` : 'No open plans. Type to search the closed plans too.';
  return `Nothing matches${focusName ? ` in ${focusName}` : ''}.${other}`;
}
/** ⌘K: everything; `start` a mode's prefix ('>' commands …). */
function palette(start = '') {
  const el = $('#palette');
  let wide = false; // in focus: this search over all plans
  let allWs = false; // in a workspace: also the other workspaces' commands and keys
  let items = paletteItems();
  // what workspaces find while you type (Files: files by name), in All and / (documents)
  let extra = [];
  let askT = null;
  const ask = (mode, qy) => {
    clearTimeout(askT);
    if (!ws.searchers().length || qy.length < 2 || (mode.prefix && mode.prefix !== '/')) return extra.length && ((extra = []), draw(true));
    askT = setTimeout(async () => {
      const got = [];
      for (const s of ws.searchers())
        try {
          for (const it of (await s.fn(qy)) || []) if (it && typeof it.label === 'string' && typeof it.run === 'function') got.push({ kind: 'doc', icon: it.icon || '📄', label: it.label, detail: it.detail || s.title, tip: typeof it.tip === 'string' ? it.tip : undefined, run: it.run });
        } catch {}
      if (el.hidden || modeOf(input.value).prefix !== mode.prefix || input.value.slice(mode.prefix.length).trim() !== qy) return;
      extra = got;
      draw(true);
    }, 150);
  };
  let sel = 0;
  let shown = [];
  const input = h('input', { spellcheck: 'false', value: start, 'data-vi': 'off' }); // esc closes at once
  const tabs = h('div', { class: 'modes', role: 'tablist' });
  const list = h('div', { class: 'list' });
  const scope = h('div', { class: 'scope' });
  const foot = h('div', { class: 'foot' }, MODES.filter((m) => m.prefix).map((m) => h('span', {}, h('kbd', {}, m.prefix), ` ${m.label.toLowerCase()}`)), h('span', {}, h('kbd', {}, 'Tab'), ' next mode'));
  const close = () => ((el.hidden = true), el.replaceChildren());
  const setMode = (m) => {
    const rest = input.value.slice(modeOf(input.value).prefix.length).trimStart();
    input.value = m.prefix + rest;
    sel = 0;
    draw();
    input.focus();
  };
  const draw = (fromAsk = false) => {
    const mode = modeOf(input.value);
    const qy = input.value.slice(mode.prefix.length).trim();
    if (!fromAsk) ask(mode, qy);
    input.placeholder = mode.hint;
    tabs.replaceChildren(...MODES.map((m) => h('button', { role: 'tab', 'aria-selected': String(m === mode), onclick: () => setMode(m) }, m.label, m.prefix ? h('kbd', {}, m.prefix) : '')));
    // in focus: say so (results are only the focused plan's), and offer all plans for this search
    const fp = S.focus ? openPlans().find((p) => p.id === S.focus) : null;
    const fname = fp ? planTitle(fp) : S.focus;
    const here = ws.current();
    const wsTitle = ws.list().find((w) => w.name === here)?.title ?? here;
    const others = items.some((it) => it.ws && it.ws !== here);
    scope.hidden = !S.focus && !others;
    if (!S.focus && others)
      scope.replaceChildren(
        h('span', {}, allWs ? ['Commands and keys of ', h('b', {}, 'all workspaces')] : ['Commands and keys of ', h('b', {}, wsTitle), ' and the frame']),
        h('a', { onclick: () => ((allWs = !allWs), (sel = 0), draw(), input.focus()) }, allWs ? `only ${wsTitle}` : 'all workspaces'),
      );
    if (S.focus)
      scope.replaceChildren(
        h('span', { class: 'mk', style: fp ? `--pc:${colourOf(fp)}` : '' }),
        h('span', {}, wide ? ['Searching ', h('b', {}, 'all plans'), ' (your focus stays on ', fname, ')'] : ['Only ', h('b', {}, fname), ' is searched: your focus']),
        h('a', { onclick: () => ((wide = !wide), (items = paletteItems(wide)), (sel = 0), draw(), input.focus()) }, wide ? `only ${fname}` : 'search all plans'),
      );
    // closed plans' items only when something is typed (the start list: the open plans)
    const pool = [...items, ...(qy ? extra : [])].filter((it) => (allWs || !it.ws || it.ws === here) && (mode.kinds ? mode.kinds.includes(it.kind) : it.kind !== 'key') && (qy || !it.closed));
    // a key typed as it is written (case matters: F is not f) comes first; keys are searched too
    const keyHit = (it) => !!it.key && keyParts(it.key).includes(qy);
    shown = qy
      ? pool
          .map((it) => ({ it, s: (keyHit(it) ? 100 : 0) + score(`${it.label} ${it.detail}${it.key ? ` ${it.key}` : ''}${it.words ? ` ${it.words}` : ''}`, qy) - (it.rank ?? 1) * 0.5 - (it.closed ? 1.5 : 0) }))
          .filter((x) => x.s > -1)
          .sort((a, b) => b.s - a.s)
          .slice(0, 80)
          .map((x) => x.it)
      : // nothing typed: commands by what is at hand; the rest in their order
        [...pool].sort((a, b) => (mode.kinds?.includes('command') || mode.kinds?.includes('key') ? (a.rank ?? 1) - (b.rank ?? 1) : 0)).slice(0, 80);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.replaceChildren(
      ...(shown.length
        ? shown.map((it, i) =>
            h('div', {
              class: `opt${i === sel ? ' on' : ''}`,
              onmousemove: () => sel !== i && ((sel = i), draw()),
              onclick: () => (close(), it.run()),
            }, h('span', {}, it.icon), h('span', { class: 'l' }, it.label), h('span', { class: 'd' }, it.detail), it.key ? h('kbd', { class: 'k', title: 'its key, where you are now' }, it.key) : h('span')),
          )
        : [h('div', { class: 'empty' }, emptyText(mode, qy, pool.length, S.focus && !wide ? fname : null))]),
    );
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
    // a row cut off (a long path): all of it in its tooltip (its tip, else the name and where)
    [...list.querySelectorAll('.opt')].forEach((row, i) => {
      const it = shown[i];
      if (it && [...row.querySelectorAll('.l, .d')].some((x) => x.scrollWidth > x.clientWidth + 1)) row.title = it.tip || `${it.label}\n${it.detail ?? ''}`;
    });
  };
  input.oninput = () => ((sel = 0), draw());
  input.onkeydown = (e) => {
    if (e.key === 'ArrowDown') (e.preventDefault(), (sel = Math.min(shown.length - 1, sel + 1)), draw());
    else if (e.key === 'ArrowUp') (e.preventDefault(), (sel = Math.max(0, sel - 1)), draw());
    else if (e.key === 'Enter') (e.preventDefault(), shown[sel] && (close(), shown[sel].run()));
    else if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), close());
    else if (e.key === 'Tab') {
      e.preventDefault();
      const i = MODES.indexOf(modeOf(input.value));
      setMode(MODES[(i + (e.shiftKey ? MODES.length - 1 : 1)) % MODES.length]);
    }
  };
  el.onclick = (e) => e.target === el && close();
  el.replaceChildren(h('div', { class: 'box' }, input, tabs, scope, list, foot));
  el.hidden = false;
  draw();
  // the closed plans join once their index is here
  searchIndex().then((got) => got && !el.hidden && ((items = paletteItems(wide)), draw()));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// ---------------------------------------------------------------- notifications
// The browser's own (after you allow them once), for what needs you: the same items and
// texts as herdr's notifications (src/notify.mjs). Each is notified once, when it appears;
// again only after it went away and came back. What comes from agents' live state must
// hold a few seconds first. While this page has the focus: a toast instead.
const LIVE_N = new Set(['prompt', 'no-coordinator', 'coordinator', 'stale']);
const SETTLE_MS = 5000;
const FORGET_MS = 120_000; // an item gone this long is notified again when it comes back (not one that flickers)
const firstSeen = new Map();
const goneSince = new Map(); // nkey -> when it was last missing (notified ones)
let notifyTimer = null;
function notifyCheck() {
  const fresh = store.get('notified', null) === null;
  const notified = new Set(store.get('notified', []));
  const now = Date.now();
  const present = new Set();
  const due = [];
  let later = false;
  for (const p of openPlans())
    // (a coordinator's reply: said by the news, trackTurns, which knows whether you are there)
    for (const it of [...p.attention.mine.filter((x) => !isInfo(x)), ...p.attention.todos].filter((x) => !mutedOut(p, x))) {
      present.add(it.nkey);
      if (!firstSeen.has(it.nkey)) firstSeen.set(it.nkey, now);
      if (notified.has(it.nkey)) continue;
      if (!fresh && LIVE_N.has(it.kind) && now - firstSeen.get(it.nkey) < SETTLE_MS) {
        later = true;
        continue;
      }
      notified.add(it.nkey);
      if (!fresh) due.push({ it, p });
    }
  // forget a notified item only after it has been gone a while: one that flickers (an agent's
  // state from herdr dropping out for a refresh) is not notified again and again
  for (const k of notified) {
    if (present.has(k)) goneSince.delete(k);
    else if (!goneSince.has(k)) goneSince.set(k, now);
    else if (now - goneSince.get(k) > FORGET_MS) notified.delete(k), goneSince.delete(k);
  }
  for (const k of firstSeen.keys()) if (!present.has(k)) firstSeen.delete(k);
  store.set('notified', [...notified]);
  clearTimeout(notifyTimer);
  if (later) notifyTimer = setTimeout(notifyCheck, SETTLE_MS);
  if (!due.length) return;
  const plans = new Set(due.map((d) => planTitle(d.p)));
  const head = due.length === 1 ? `ATF · ${planTitle(due[0].p)}` : `ATF · ${due.length} new${plans.size === 1 ? ` · ${[...plans][0]}` : ''}`;
  const body = due.map((d) => (plans.size > 1 ? `${planTitle(d.p)}: ` : '') + d.it.text).join(' · ');
  // only replies (for your information): said in the page, no system notification
  const quiet = due.every((d) => isInfo(d.it));
  if (!quiet && notifyOn() && (document.hidden || !document.hasFocus())) {
    const n = new Notification(head, { body, tag: due.length === 1 ? due[0].it.nkey : 'atf' });
    n.onclick = () => (window.focus(), openItem(due[0].it, due[0].p), n.close());
  } else toast(body);
}
/** System notifications: allowed by the browser and not switched off here (this browser). */
const notifyOn = () => window.Notification?.permission === 'granted' && store.get('notify', true) !== false;
function bell() {
  const b = $('#bell');
  const perm = window.Notification?.permission;
  b.textContent = notifyOn() ? '🔔' : '🔕';
  b.title = !window.Notification ? 'this browser has no notifications' : perm === 'denied' ? 'notifications are blocked: allow them in the browser’s site settings' : notifyOn() ? 'notifications on (while this page is in the background): click to turn them off' : perm === 'granted' ? 'notifications off: click to turn them on' : 'turn on notifications';
}
// the bell: the first click asks the browser and turns them on; once allowed, a click switches
$('#bell').onclick = async () => {
  if (!window.Notification) return toast('this browser has no notifications', true);
  let on;
  if (Notification.permission === 'default') {
    await Notification.requestPermission();
    on = true;
  } else on = !notifyOn();
  if (Notification.permission === 'denied') toast('notifications are blocked: allow them in the browser’s site settings', true);
  else if (Notification.permission === 'granted') {
    store.set('notify', on);
    toast(on ? 'notifications on: you hear when something needs you (while this page is in the background)' : 'notifications off: what needs you shows in the page only');
  }
  bell();
};
bell();

// ---------------------------------------------------------------- layout: sizes
(() => {
  const root = document.documentElement;
  for (const [k, v] of Object.entries(store.get('sizes', {}))) if (['w-plans', 'w-needs', 'h-needs', 'w-drawer', 'h-terms'].includes(k)) root.style.setProperty(`--${k}`, v);
  // the Plans panel: shown when the window is wide enough, unless you hid it
  const panels = store.get('panels', {});
  const plansPref = panels.plans ?? store.get('plansPanel', null); // (plansPanel: before the rail)
  if (plansPref === 'hidden' || (plansPref == null && innerWidth < 1700)) document.body.classList.add('hide-plans');
  for (const id of ['needs', 'todos']) if (panels[id] === 'hidden') document.body.classList.add(`hide-${id}`);
  if (store.get('terms', '') === 'hidden') toggleTerminals(false, { save: false });
  else if (store.get('termsMax', false)) document.body.classList.add('terms-max');
  // the terminal taller (⤢, a double click on its edge): kept, whoever toggles it
  new MutationObserver(() => {
    const max = document.body.classList.contains('terms-max');
    if (max !== store.get('termsMax', false)) store.set('termsMax', max);
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  const save = (k, v) => {
    root.style.setProperty(`--${k}`, v);
    store.set('sizes', { ...store.get('sizes', {}), [k]: v });
  };
  for (const g of document.querySelectorAll('.gutter')) {
    g.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      g.setPointerCapture(e.pointerId);
      g.classList.add('drag');
      const col = g.dataset.col;
      const row = g.dataset.row;
      const target = col === 'plans' ? $('#plans') : col ? $('#leftcol') : row === 'needs' ? $('#needs') : $('#terminals');
      const start = target.getBoundingClientRect();
      const x0 = e.clientX;
      const y0 = e.clientY;
      const move = (ev) => {
        if (col) save(col === 'plans' ? 'w-plans' : 'w-needs', `${Math.round(Math.max(220, Math.min(innerWidth * 0.4, start.width + (ev.clientX - x0))))}px`);
        else if (row === 'needs') save('h-needs', `${Math.round(Math.max(90, Math.min($('#leftcol').getBoundingClientRect().height - 90, start.height + (ev.clientY - y0))))}px`);
        // the terminals never get too small to follow a conversation (about 10 rows)
        else save('h-terms', `${Math.round(Math.max(210, Math.min(innerHeight - 163, start.height - (ev.clientY - y0))))}px`);
      };
      const up = () => {
        g.classList.remove('drag');
        g.removeEventListener('pointermove', move);
        terms.refit();
      };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up, { once: true });
    });
    g.addEventListener('dblclick', () => {
      if (g.dataset.row === 'terminals') document.body.classList.toggle('terms-max');
      requestAnimationFrame(() => terms.refit());
    });
  }
})();
$('#palette-open').onclick = () => palette();
for (const b of document.querySelectorAll('.panel > header .hide')) b.onclick = (e) => (e.stopPropagation(), togglePanel(b.dataset.hide, false));
renderRail();
$('#term-hide').onclick = () => toggleTerminals(false);
/** The terminal taller (over the panels above it), or back; a hidden one is shown taller. */
function toggleTermsMax() {
  if (ws.solo() || ownTerminals()) return toast('this workspace shows its terminals itself: no terminal panel here', true);
  if (document.body.classList.contains('terms-hidden')) toggleTerminals(true); // (shown at its height: taller below)
  document.body.classList.toggle('terms-max');
  requestAnimationFrame(() => terms.refit());
}
$('#term-max').onclick = () => toggleTermsMax();

// The prefix ([web] prefix, one for the page: ctrl+b unless changed), then a key, in the
// terminal panel and on the page: z the terminal taller / back, a workspace's (atf.prefixKey;
// Shells takes it itself, atf.prefix). Twice: the terminal gets it.
const PREFIX0 = 'ctrl+b';
let prefix = { text: PREFIX0, key: parseKey(PREFIX0) };
let prefixWaits = false;
function readPrefix(text = document.body.dataset.prefix) {
  const k = parseKey(text);
  if (text && !k) toast(`the prefix “${text}” is not a key with ctrl, alt or cmd: ctrl+b instead`, true);
  prefix = k ? { text: String(text).trim().toLowerCase(), key: k } : { text: PREFIX0, key: parseKey(PREFIX0) };
  $('#term-max').title = `terminal taller / back (${prefix.text} z)`;
}
function prefixWaiting(on) {
  prefixWaits = on;
  $('#term-prefix').textContent = on ? `${prefix.text} …` : '';
  $('#term-prefix').classList.toggle('on', on);
}
/**
 * A key for the frame's prefix: true if it took it. On the page, the workspace's prefix keys
 * (atf.prefixKey) come first; in the terminal panel, the frame's (z).
 */
function framePrefix(e, inTerminal = false) {
  if (e.type !== 'keydown') return false;
  if (['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'].includes(e.key)) return prefixWaits;
  if (prefixWaits) {
    prefixWaiting(false);
    if (keyMatches(e, prefix.key)) return false; // twice: the terminal gets it
    const k = e.shiftKey && /^[a-z]$/.test(e.key) ? e.key.toUpperCase() : e.key;
    const wk = !inTerminal && wsPrefixKeys.find((x) => x.ws === ws.current() && x.key === k);
    if (wk) {
      try {
        wk.run();
      } catch (err) {
        console.warn(`atf: workspace ${wk.ws} failed on ${prefix.text} ${k}`, err);
      }
    } else if (k === 'z') toggleTermsMax();
    else if (k !== 'Escape') toast(`${prefix.text} ${k}: not a key here (${prefix.text} z: the terminal taller${wsPrefixKeys.some((x) => x.ws === ws.current()) ? '; this workspace’s: ? lists them' : ''})`, true);
    return true;
  }
  if (!keyMatches(e, prefix.key)) return false;
  prefixWaiting(true);
  return true;
}
readPrefix();
// on the page, where the workspace takes no keys itself (atf.onKey: Shells'): before anything
// else (a workspace's view with j k of its own would take the key after the prefix); in a
// terminal: terms' onKey
document.addEventListener(
  'keydown',
  (e) => {
    if (wsKeyHooks.get(ws.current()) && ws.current() !== 'cockpit') return;
    if (e.target.closest?.('.xterm, dialog, #palette') || ['TEXTAREA', 'INPUT', 'SELECT'].includes(e.target.tagName) || !$('#palette').hidden) return;
    if (framePrefix(e)) e.preventDefault(), e.stopPropagation();
  },
  true,
);
addEventListener('resize', () => terms.refit());

// ---------------------------------------------------------------- keys
/**
 * The keys: [key, what it does (a verb first: people search for what they want to do),
 * more words the search finds it by (not shown)].
 */
const HELP = [
  ['Everywhere', [
    ['⌘K / ctrl+K', 'Search everything; > commands, # plans and tasks, / documents, : terminals, ? keys (Tab: the next)', 'find look up palette go to jump open'],
    ['>', 'Search the commands (each with its key, where it works)', 'find run do action palette'],
    ['? (in the search)', 'Search the keys: a key, or what it does', 'find shortcut keyboard hotkey binding'],
    ['alt+1 … 9', 'Open a coordinator’s terminal, in the order of the plans', 'go to jump switch show coordinator chat talk'],
    ['C', 'Open the coordinator of the plan you are at (the details’, else the one in focus, else the terminal’s); g too when no details are open', 'go to jump switch show coordinator terminal chat talk'],
    ['ctrl+`', 'Hide / show the terminal', 'toggle open close terminal panel console'],
    ['prefix z', 'Make the terminal taller (over the panels above it), or back (⤢ in its header; shows a hidden one). The prefix: ctrl+b unless changed (Settings › The web UI); twice: the terminal gets it', 'expand maximize enlarge bigger taller full zoom terminal panel console more room ctrl+b'],
    ['ctrl+shift+`', 'Open a new shell (in the shown plan’s project, else your home folder)', 'new create start terminal console shell bash zsh'],
    ['alt+shift+1 … 4', 'Hide / show Plans, Needs you, Your tasks, the terminal (or the rail on the left)', 'toggle open close panel sidebar'],
    ['ctrl+]', 'Leave a terminal (the page has the keys again)', 'exit unfocus escape back detach'],
    ['esc', 'Close the details · cancel what you write', 'escape dismiss cancel exit'],
    ['f', 'Widen the details over all the panels (the terminal stays), or back (⤢ in their header)', 'wide wider expand enlarge maximize fullscreen full width bigger more room'],
    ['n', 'Show what needs you (outside the cockpit: slides in from the left; n or esc closes it)', 'needs you inbox attention questions reviews'],
    ['ctrl+alt+1 … 9', 'Switch workspaces (the cockpit is the first)', 'workspace switch files layout'],
    ['F', 'The focus menu for the plan you are at: F focus here (F F) · t a new tab · w a new window; in focus F F shows all plans again', 'filter only one plan hide others isolate concentrate break out separate browser tab window popup monitor second screen'],
    [',', 'Open the settings (this browser, yours, herdr’s, a project’s)', 'settings preferences config configuration options setup'],
    ['?', 'Show this help', 'keys shortcuts keyboard hotkeys'],
    ['j k · ↓ ↑', 'Move in a list (Plans, Needs you, Your tasks, In flight); ⏎ opens the row', 'navigate down up next previous select cursor vim'],
    ['h l · ← →', 'The list beside; Home · G / End: the first, the last row; esc: out of the lists', 'navigate left right panel switch vim'],
  ]],
  ['The details of a task', [
    ['a', 'Approve a review · mark your task done', 'accept ok lgtm confirm finish complete'],
    ['x', 'Request changes', 'reject decline send back rework fix comment'],
    ['r', 'Answer a question (a message to the coordinator: its button)', 'reply respond write tell note chat'],
    ['L · d', 'Open its live view · its changes', 'go to show runs output logs build test diff changes files'],
    ['g', 'Open its agent’s terminal', 'go to jump switch show agent terminal chat talk'],
  ]],
  ['The details of a plan', [
    ['s · S', 'Start · replace the coordinator', 'run launch begin restart new session'],
    ['m', 'Ask the coordinator (the answer comes under Needs you)', 'message note tell send comment question ask'],
    ['c', 'Close the plan', 'finish complete end done archive'],
    ['g', 'Open the coordinator’s terminal', 'go to jump switch show coordinator chat talk'],
  ]],
  ['A live view', [
    ['[ ]', 'Go to the previous · next run', 'back forward prior earlier later step'],
    ['o', 'Switch between the raw output and the view', 'toggle show log text'],
  ]],
  ['Mouse', [
    ['click', 'A task, a run, a plan: its details, over In flight'],
    ['‹ / browser back', 'What the details showed before'],
    ['a terminal in the list', 'Show it (the list beside the terminal, per plan)'],
    ['drag', 'The lines between the panels; double-click the one above the terminals: taller'],
  ]],
];
function help() {
  const d = $('#help');
  // (replaceChildren takes nodes only: the lists flattened, as h does)
  d.replaceChildren(...[
    h('h2', { style: 'margin:0 0 6px;font-size:16px' }, 'Agent Task Framework'),
    h('p', { class: 'dim', style: 'margin:0' }, 'Agents keep running when you close this page.'),
    [...wsKeys, ...wsPrefixKeys].some((k) => k.ws === ws.current()) && [
      h('h3', {}, `${ws.list().find((w) => w.name === ws.current())?.title ?? ws.current()} (this workspace)`),
      h('table', {}, [...wsKeys.filter((k) => k.ws === ws.current()).map((k) => [k.key, k.label]), ...wsPrefixKeys.filter((k) => k.ws === ws.current()).map((k) => [`${prefix.text} ${k.key}`, k.label])].map(([k, v]) => h('tr', {}, h('td', {}, h('kbd', {}, k)), h('td', {}, v)))),
    ],
    HELP.flatMap(([title, rows]) => [h('h3', {}, title), h('table', {}, rows.map(([k, v]) => h('tr', {}, h('td', {}, h('kbd', {}, k)), h('td', {}, v))))]),
    h('form', { method: 'dialog', style: 'margin-top:14px' }, h('button', { class: 'btn' }, 'Close')),
  ].flat(Infinity).filter(Boolean));
  d.showModal();
}
setVi(document.body.dataset.vi === 'on');
$('#help-open').onclick = help;
$('#settings-open').onclick = () => openSettings();
// ---------------------------------------------------------------- full screen
// The whole screen for atf. Esc stays atf's (it closes details, menus, the IDE's dialogs): the
// keyboard lock keeps it from leaving full screen, holding esc leaves (Chrome, Edge); where
// there is no keyboard lock, esc leaves as usual.
async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) return void (await document.exitFullscreen());
    await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    const locked = await navigator.keyboard?.lock?.(['Escape']).then(() => true, () => false);
    toast(locked ? 'full screen: hold esc to leave (or ⛶ again)' : 'full screen: esc leaves');
  } catch (e) {
    toast(`full screen not possible here: ${e.message}`, true);
  }
}
$('#fullscreen').onclick = toggleFullscreen;
document.addEventListener('fullscreenchange', () => {
  const on = !!document.fullscreenElement;
  if (!on) navigator.keyboard?.unlock?.();
  $('#fullscreen').classList.toggle('on', on);
  $('#fullscreen').title = on ? 'leave full screen (or hold esc)' : 'full screen: no title bar, tabs or address bar (hold esc to leave)';
});
$('#newplan-open').onclick = () => openNewPlan();
// a click outside "Needs you" (slid in over a workspace) closes it, with its details beside it;
// not a click in them, on the rail or the top bar's count (they toggle it), in a menu, a dialog,
// the search or a message
addEventListener(
  'pointerdown',
  (e) => {
    if (e.button !== 0) return;
    // an item zoomed in: a click on the dimmed page shrinks it back (and only that)
    if (peek.isOpen() && e.target.closest?.('#needs-veil')) return e.preventDefault(), e.stopPropagation(), peek.close();
    if (!ws.needsOpen()) return;
    if (e.target.closest?.('#needs-slide, #needs-peek, #rail, #summary, .menu, dialog, #palette, #toast')) return;
    ws.toggleNeeds(false);
  },
  true,
);
document.addEventListener('keydown', (e) => {
  // the workspace shown takes its keys first (atf.onKey: Shells' prefix), outside fields and
  // terminals (in its terminals, terms.js asked it already)
  const hook = wsKeyHooks.get(ws.current());
  if (hook && ws.current() !== 'cockpit' && !e.target.closest?.('.xterm, dialog, #palette, #drawer, #needs-slide, #needs-peek') && !['TEXTAREA', 'INPUT', 'SELECT'].includes(e.target.tagName) && $('#palette').hidden) {
    try {
      if (hook(e, null) === true) return e.preventDefault(), e.stopPropagation();
    } catch (err) {
      console.warn('atf: a workspace key hook failed', err);
    }
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') return e.preventDefault(), palette();
  if (e.ctrlKey && e.shiftKey && e.code === 'Backquote') return e.preventDefault(), newShell(drawer.current() ? planByKey(drawer.current().pk) : null);
  if (e.ctrlKey && (e.key === '`' || e.code === 'Backquote')) return e.preventDefault(), ws.solo() || toggleTerminals();
  if (e.altKey && e.shiftKey && /^Digit[1-4]$/.test(e.code)) {
    e.preventDefault();
    const n = Number(e.code.slice(5)) - 1;
    if (ws.current() === 'cockpit') return togglePanel(PANELS[n].id);
    const p = wsPanels.filter((x) => x.ws === ws.current())[n];
    return p && (p.toggle(), renderRail());
  }
  if (e.altKey && !e.ctrlKey && /^Digit[1-9]$/.test(e.code)) {
    const g = termGroups().filter((x) => x.p)[Number(e.code.slice(5)) - 1];
    if (g) (e.preventDefault(), showTerminal(g.items[0].id, true));
    return;
  }
  const tag = e.target.tagName;
  if (e.ctrlKey && e.altKey && /^Digit[1-9]$/.test(e.code)) {
    const w = ws.list()[Number(e.code.slice(5)) - 1];
    if (w) return e.preventDefault(), ws.switchTo(w.name);
  }
  if (e.key === 'Escape' && peek.isOpen() && tag !== 'TEXTAREA' && !e.target.closest?.('.xterm')) return closeMenu(), peek.close();
  if (e.key === 'Escape' && ws.needsOpen() && tag !== 'TEXTAREA' && !e.target.closest?.('.xterm')) return closeMenu(), ws.toggleNeeds(false);
  if (e.key === 'Escape') {
    closeMenu();
    if (!drawer.isOpen() && !peek.isOpen()) leaveList(); // esc: out of the lists once the details are closed
    if (tag !== 'TEXTAREA' && !e.target.closest?.('.xterm') && $('#palette').hidden && !$('#help').open && drawer.isOpen()) return drawer.close();
  }
  if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || e.target.closest?.('.xterm') || e.metaKey || e.ctrlKey || e.altKey || !$('#palette').hidden) return;
  if (navKey(e)) return e.preventDefault(), /^(j|k|ArrowDown|ArrowUp|G|End|Home)$/.test(e.key) && followCursor();
  if (e.key === '?') return help();
  if (e.key === '>') return e.preventDefault(), palette('>');
  const wk = wsKeys.find((k) => k.ws === ws.current() && k.key === e.key);
  if (wk) return e.preventDefault(), wk.run();
  if (e.key === 'F') return e.preventDefault(), focusMenu();
  // the lens: the cockpit's (and Needs you's, open over another workspace)
  if (e.key === 'V') return e.preventDefault(), !teamOn() ? toast('Mine / Whole plan is for shared plans: team mode is off (Settings › Yours › Team)') : ws.current() === 'cockpit' || ws.needsOpen() ? setLens() : toast('the lens (Mine / Whole plan) is the cockpit’s: open Needs you (n) or the cockpit', true);
  if (e.key === 'n') {
    e.preventDefault();
    // Needs you, and the keyboard in it (j k ⏎)
    if (ws.current() !== 'cockpit') return ws.toggleNeeds(), ws.needsOpen() ? enterList('needs') : leaveList();
    return togglePanel('needs', true), $('#needs .body').scrollTo({ top: 0 }), enterList('needs');
  }
  if (e.key === ',') return e.preventDefault(), openSettings();
  if (e.key === 'C') {
    const p = currentPlan();
    return p ? openCoordinator(p) : toast('no open plan', true);
  }
  const v = drawer.current();
  // no details open: g is the coordinator of the plan you are at (the one in focus), as C
  if (!v && e.key === 'g') {
    const p = currentPlan();
    return p ? openCoordinator(p) : toast('no open plan', true);
  }
  if (!v) return;
  if (e.key === 'f') return e.preventDefault(), drawer.toggleWide();
  const p = planByKey(v.pk);
  if (!p?.st) return;
  if (v.kind === 'live') {
    if (e.key === '[') return v.rt.step?.(-1);
    if (e.key === ']') return v.rt.step?.(1);
    if (e.key === 'o') return v.rt.toggleRaw?.();
  }
  if (e.key === 'm' && p.open && (taskKinds(v) || planKinds(v)) && !['task', 'plan'].includes(v.kind)) return e.preventDefault(), askFrom(p, v);
  if (v.task && taskKinds(v)) {
    if (e.key === 'L') return openLive(p, v.task);
    if (e.key === 'd') return openDiff(p, v.task);
  }
  const acts = v.kind === 'task' ? actionsFor({ p, task: v.task, tab: v }) : v.kind === 'plan' ? actionsFor({ p, tab: v }) : [];
  const a = acts.find((x) => x.key === (e.key === 'N' ? 'm' : e.key)); // (N: what it was, a note for the coordinator)
  if (a) (e.preventDefault(), a.run());
});

// ---------------------------------------------------------------- start
initNewPlan({
  teamOn,
  invites: () => S.invites,
  invitesNow: () => loadInvites(true),
  currentRoot: () => currentPlan()?.root ?? null,
  openPlan: (key) => {
    const p = planByKey(key);
    if (p) openPlan(p);
    return !!p;
  },
  showTerminal: (handle) => showTerminal(handle, true),
  refresh: (v) => drawer.refresh((x) => x.key === v.key),
  openSettings: (scope) => openSettings(scope),
  load: () => freshLoad(),
  close: () => drawer.close(),
});
// installing as an app, where the browser offers it (its event, kept for the button in Settings)
let installEvent = null;
addEventListener('beforeinstallprompt', (e) => (e.preventDefault(), (installEvent = e)));
addEventListener('appinstalled', () => ((installEvent = null), toast('installed: atf has a window of its own now')));
initSettings({
  installPrompt: () => !!installEvent,
  install: async () => {
    if (!installEvent) return toast('this browser does not offer installing it here', true);
    installEvent.prompt();
    await installEvent.userChoice.catch(() => null);
    installEvent = null;
  },
  projects: () => projects().map((pr) => ({ root: pr.root, name: pr.name, dir: shortPath(pr.dir) })),
  themes: THEMES,
  applyTheme,
  quotaChanged: () => loadQuota(), // the allowance on or off, a bar or a pie
  look,
  setLook,
  openScope: (scope, root) => openSettings(scope, root),
  workspacesChanged: () => ws.load(),
  // the prefix changed: the frame's, and the workspaces' (their settings event: Shells reads it again)
  prefixChanged: (v) => {
    readPrefix(v || PREFIX0);
    for (const x of wsSettingsFns)
      try {
        x.fn();
      } catch (e) {
        console.warn(`atf: workspace ${x.ws} failed on the prefix`, e);
      }
  },
  workspaceSettingsChanged: (n) => {
    for (const x of wsSettingsFns.filter((x) => x.ws === n))
      try {
        x.fn();
      } catch (e) {
        console.warn(`atf: workspace ${n} failed on its settings`, e);
      }
  },
  refresh: (v) => drawer.refresh((x) => x.key === v.key),
  resetLayout,
});
initPages({
  treeRows,
  sharedChip,
  // workspaces that open a file of a project (Files): its view in the details offers them
  awayOf: (p) => S.away.get(p.key) ?? null,
  // a private plan left out of backing up, or taken in again (src/backup.mjs)
  backupPlan: async (p, off) => {
    const r = await api('backup', { action: 'plan', root: p.root, plan: p.id, off }).catch((e) => ({ ok: false, message: e.message }));
    if (r.ok === false) return toast(r.message, true);
    toast(off ? `${planTitle(p)} is left out of backing up` : `${planTitle(p)} is backed up again`);
    await load();
  },
  leaveOf: (p) => S.leave.get(p.key) ?? null,
  askLeave,
  doLeave,
  cancelLeave: (p) => (S.leave.delete(p.key), refreshTab({ key: `plan#${p.key}` })),
  // who takes something of yours when you leave ('' : nobody)
  settleLeave: (p, kind, id, who) => {
    const st = S.leave.get(p.key);
    if (st?.settle) (st.settle[kind][id] = who), refreshTab({ key: `plan#${p.key}` });
  },
  doAway,
  askAway,
  cancelAway: (p) => (S.away.delete(p.key), refreshTab({ key: `plan#${p.key}` })),
  fileOpeners: () => ws.openers('file').map((o) => ({ title: o.title, icon: o.icon, run: (root, path, opts) => (drawer.close(), o.fn(root, path, opts)) })),
  // workspaces that open a folder of a project (a task directory, a repository): "opens": ["folder"]
  folderOpeners: () => ws.openers('folder').map((o) => ({ name: o.name, title: o.title, icon: o.icon, run: (root, dir, opts) => (drawer.close(), o.fn(root, dir, opts)) })),
  treeRow,
  shortPath,
  taskFull,
  get human() {
    return S.ov?.human ?? 'human';
  },
  planByKey,
  planTitle,
  loadClosed,
  briefOf,
  changesOf,
  liveListOf,
  agentOf,
  agentStatus,
  sessionExists,
  actionsFor,
  act,
  refreshTab,
  openTask,
  openPlan: (p) => openPlan(p),
  openLive,
  openFile,
  openDiff,
  openDocVers: (p, path) => insp().open({ key: `docvers#${p.key}#${path}`, kind: 'docvers', pk: p.key, path }),
  whoOf,
  sharePlan,
  askShare,
  shareAsked: (p) => shareAsked === p.key,
  teamOn,
  shareNot: (p) => ((shareAsked = null), refreshTab({ key: `plan#${p.key}` })),
  showTerminal: (handle, focus) => showTerminal(handle, focus),
  placeTerminal: () => {},
  // a task's own coordinator (its focus: the task as its implementation plan)
  focusAgentOf,
  coordinate: (p, focus) => coordinator(p, false, focus),
});
setInterval(() => S.ov && !pressing() && (renderNeeds(), renderFlight()), 15_000); // relative times
/**
 * Who you are, in the top bar: a person and your initial; the mouse on it (or the keyboard's focus) opens
 * your name and email over the bar, nothing beside it moves. A click: Settings › You, where the
 * name is chosen. Drawn again only when it changed: it stays open while the bar is redrawn.
 */
function renderMe(on, you) {
  const box = $('#me');
  const key = JSON.stringify([on, you]);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  if (!on) return box.replaceChildren();
  if (!you) return box.replaceChildren(h('span', { class: 'c-red', title: 'ATF does not know who you are: set git user.email (and user.name), or [person] in ~/.config/atf/config.toml' }, 'who are you?'));
  const name = you.shown ?? you.email.split('@')[0]; // as others see it: the one you chose, else git's first word
  const first = [...name][0];
  const full = you.name && you.name.toLowerCase() !== name.toLowerCase() ? you.name : null;
  box.replaceChildren(
    h('button', { class: 'me-b', 'aria-label': `you: ${[name, full, you.email].filter(Boolean).join(', ')}`, title: `what ATF records your work as (${you.source === 'git' ? 'git’s user.email' : '[person] in your ATF config'}); click: your settings, with the name others see`, onclick: () => openSettings('user') },
      // a person, and the name's first letter: the rest of it follows when open
      h('span', { class: 'person', 'aria-hidden': 'true' }),
      h('b', { class: 'first' }, first),
      h('span', { class: 'who' }, h('b', {}, name.slice(first.length)), full ? h('span', {}, full) : '', h('span', { class: 'mail' }, you.email))));
}
/**
 * The top bar fits the window: when it does not, it gives way step by step (the classes c1…c7,
 * app.css: the mark without the name, the summary's numbers alone, the tabs as icons, …).
 * Nothing moves on its own: when what the bar shows changes (a count, a tab), it only gives way
 * further if it must and never takes a step back; the steps come back only when the window gets
 * wider (`fromScratch`: fit again from no step at all). After counts shrink a lot it may stay
 * more compact than needed until then, or a reload.
 */
function fitTop(fromScratch = false) {
  const top = $('#top');
  const steps = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
  if (fromScratch) top.classList.remove(...steps);
  for (const c of steps) {
    if (top.scrollWidth <= top.clientWidth) break;
    top.classList.add(c); // a step already there stays
  }
  // the tabs scroll: the one shown stays in view
  if (top.classList.contains('c7')) $('#ws-tabs [aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
{
  let queued = false;
  let scratch = true; // the first fit starts from nothing
  let lastWidth = 0;
  const later = (fromScratch = false) => {
    scratch ||= fromScratch;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const s = scratch;
      scratch = false;
      fitTop(s);
    });
  };
  // the window: wider → fit again from the start; narrower → only further steps
  new ResizeObserver(() => {
    const w = $('#top').clientWidth;
    const wider = w > lastWidth;
    lastWidth = w;
    later(wider);
  }).observe($('#top'));
  // what the bar shows: only further steps
  new MutationObserver(() => later()).observe($('#top'), { childList: true, subtree: true, characterData: true });
  document.fonts.ready.then(() => later());
}
// xterm measures the cell size when a terminal opens: load the font first
Promise.all([document.fonts.load("13px 'JetBrains Mono'"), document.fonts.load("bold 13px 'JetBrains Mono'")])
  .catch(() => {})
  .finally(async () => {
    terms.connect();
    stream();
    await load();
    await ws.load();
    if (ws.solo()) {
      $('#top .brand').dataset.solo = ws.list().find((w) => w.name === ws.solo())?.title ?? ws.solo();
    }
    termsFor(ws.current());
    if (store.get('needsOpen', false) && ws.current() !== 'cockpit') ws.toggleNeeds(true); // the Needs you slide-in, as left
    // what the details showed: if its plan still exists
    drawer.restore((v) => v.kind === 'settings' || v.kind === 'newplan' || !!allPlans().find((p) => p.key === v.pk));
    render();
  });
