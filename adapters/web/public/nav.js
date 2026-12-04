// Keyboard navigation in the cockpit's lists: Plans, Needs you, Your tasks, In flight (and
// Needs you slid in over another workspace). A cursor marks one row (a plan's head, a task,
// an item); j k / ↓ ↑ move it, h l / ← → go to the list beside, G / End, Home to the last, the
// first (g stays the coordinator), ⏎ opens what is under it (as a click). A list is entered with a click in it, with
// n (Needs you), or with j k when none is (Needs you if it is shown, else the first list).
// The lists are redrawn all the time: the cursor is kept by the row's identity (what it
// opens), else by its place; esc leaves.

const PANELS = ['plans', 'needs', 'todos', 'flight'];
const ROWS = '.grp-h, .item, .trow, .tcard';
const cur = { panel: null, key: null, i: 0 };

const panelEl = (id) => document.getElementById(id);
const shown = (el) => !!el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
/** The lists you can be in now: shown, with rows, in their order on the screen (by column, then top to bottom). */
function lists() {
  return PANELS.map(panelEl)
    .filter((p) => shown(p?.querySelector('.body')) && rowsOf(p).length)
    .sort((a, b) => col(a) - col(b) || a.getBoundingClientRect().top - b.getBoundingClientRect().top);
}
const col = (p) => Math.round(p.getBoundingClientRect().left);
const rowsOf = (panel) => [...(panel?.querySelector('.body')?.querySelectorAll(ROWS) ?? [])].filter((r) => r.offsetParent !== null);
/** A row's identity: what it opens, else its own text (a plan's head: the plan). */
const keyOf = (r) => r.dataset.open || r.dataset.nav || `${r.className.split(' ')[0]}:${r.querySelector('.pname, .t, .tt')?.textContent ?? r.textContent.slice(0, 60)}`;

/** The cursor drawn again (after a redraw of the lists): on its row, else the one at its place. */
export function markNav() {
  for (const r of document.querySelectorAll('.kcur')) r.classList.remove('kcur');
  for (const p of document.querySelectorAll('.panel.kpanel')) p.classList.remove('kpanel');
  if (!cur.panel) return;
  const panel = panelEl(cur.panel);
  if (!shown(panel?.querySelector('.body'))) return;
  panel.classList.add('kpanel');
  const rows = rowsOf(panel);
  if (!rows.length) return;
  let i = rows.findIndex((r) => keyOf(r) === cur.key);
  if (i < 0) i = Math.min(cur.i, rows.length - 1);
  cur.i = i;
  cur.key = keyOf(rows[i]);
  rows[i].classList.add('kcur');
}
function place(panel, i) {
  const rows = rowsOf(panel);
  cur.panel = panel.id;
  if (!rows.length) return (cur.key = null), (cur.i = 0), markNav();
  cur.i = Math.max(0, Math.min(rows.length - 1, i));
  cur.key = keyOf(rows[cur.i]);
  markNav();
  rows[cur.i].scrollIntoView({ block: 'nearest' });
}
/** In a list (a click in it, n for Needs you): the cursor there, on the row clicked if one is. */
export function enterList(id, row = null) {
  const panel = panelEl(id);
  if (!panel) return;
  const rows = rowsOf(panel);
  const i = row ? rows.indexOf(row) : cur.panel === id ? cur.i : 0;
  place(panel, i < 0 ? 0 : i);
}
export const leaveList = () => ((cur.panel = null), markNav());
export const inList = () => !!cur.panel && shown(panelEl(cur.panel)?.querySelector('.body'));

/** A key for the lists: true when it was theirs. */
export function navKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  const k = e.key;
  const move = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[k];
  const side = { l: 1, ArrowRight: 1, h: -1, ArrowLeft: -1 }[k];
  if (!inList()) {
    // j k with no list: the list that matters most (Needs you, if shown)
    if (move == null) return false;
    const ls = lists();
    const start = ls.find((p) => p.id === 'needs') ?? ls[0];
    if (!start) return false;
    place(start, 0);
    return true;
  }
  const panel = panelEl(cur.panel);
  const ls = lists();
  if (move != null) {
    // past the last (first) row: on into the list below (above) in the same column
    const n = rowsOf(panel).length;
    const i = cur.i + move;
    if (i >= 0 && i < n) return place(panel, i), true;
    const same = ls.filter((p) => col(p) === col(panel));
    const next = same[same.indexOf(panel) + move];
    if (next) place(next, move > 0 ? 0 : Infinity);
    return true;
  }
  if (side != null) {
    // the next column to the right (left): its first list
    const cols = [...new Set(ls.map(col))];
    const c = cols[cols.indexOf(col(panel)) + side];
    const next = c == null ? null : ls.find((p) => col(p) === c);
    if (next) enterList(next.id);
    return true;
  }
  if (k === 'G' || k === 'End') return place(panel, Infinity), true;
  if (k === 'Home') return place(panel, 0), true;
  if (k === 'Enter') {
    const row = panel.querySelector('.kcur');
    if (!row) return false;
    (row.querySelector(':scope > .th .tt') ?? row).click(); // (an In flight card: its title opens it)
    return true;
  }
  if (k === 'Escape') return leaveList(), false; // (esc also does what it does: close the details)
  return false;
}

// a click in a list puts the cursor there (on the row clicked)
addEventListener(
  'pointerdown',
  (e) => {
    const panel = e.target.closest?.('.panel');
    if (!panel || !PANELS.includes(panel.id)) return;
    enterList(panel.id, e.target.closest(ROWS));
  },
  true,
);
