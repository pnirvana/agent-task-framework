// Kubernetes (docs/k8s-design.md §2): the live table. Rows by uid, applied in place: a
// changed row keeps its place (even when sorted by what changed) until the user sorts again;
// a new row goes to its sorted place while the row at the top of the view stays where it is
// on screen; a deleted row stays a moment, dimmed and struck through, then goes. The cursor
// is a resource (its uid), not an index.

import { age } from './kinds.mjs';

const h = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const GONE_MS = 1500;

/**
 * callbacks: onOpen(uid) (double click), onMenu(uid, x, y) (right click), onSort(colId)
 * (a header clicked), onCursor(uid), onWidths({colId: px}) (a column's width dragged).
 * widths: the columns' widths as kept ({colId: px}); a column not in it fits its content.
 */
let tables = 0;
export function createTable({ onOpen = () => {}, onMenu = () => {}, onSort = () => {}, onCursor = () => {}, onWidths = () => {}, widths: w0 = null } = {}) {
  const wrap = h('div', 'k8-table');
  wrap.tabIndex = 0;
  wrap.dataset.t = String(++tables);
  const sizes = h('style'); // the widths set by dragging: a rule per column of this table
  const table = h('table');
  const thead = h('thead');
  const tbody = h('tbody');
  table.append(thead, tbody);
  const empty = h('div', 'k8-empty', '');
  wrap.append(sizes, table, empty);

  const rows = new Map(); // uid -> {row, tr, gone}
  let cols = [];
  let sort = { col: 'name', desc: false };
  let filter = null; // row -> bool
  let cursor = null;
  const marked = new Set();
  let emptyText = 'Nothing here.';
  let widths = { ...(w0 || {}) }; // colId -> px

  // ---- widths: the right edge of a header dragged; a double click on it fits the content again
  const MIN_W = 24;
  function drawWidths() {
    const sel = `.k8-table[data-t="${wrap.dataset.t}"]`;
    sizes.textContent = cols
      .map((c, i) => {
        const px = widths[c.id];
        if (!(px > 0) || i === cols.length - 1) return ''; // the last one takes the spare width
        const n = i + 1;
        return `${sel} th:nth-child(${n}), ${sel} td:nth-child(${n}) { width: ${px}px; min-width: ${px}px; max-width: ${px}px; box-sizing: border-box; overflow: hidden; text-overflow: ellipsis; }`;
      })
      .join('\n');
  }
  function grip(th, c) {
    const g = h('span', 'grip');
    g.title = 'drag to resize; double click: fit the content';
    g.addEventListener('click', (e) => e.stopPropagation());
    g.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (!(c.id in widths)) return;
      delete widths[c.id];
      drawWidths();
      onWidths({ ...widths });
    });
    g.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      g.setPointerCapture(e.pointerId);
      const x0 = e.clientX;
      const w = th.getBoundingClientRect().width;
      let moved = false;
      wrap.classList.add('sizing');
      g.classList.add('on');
      const move = (ev) => {
        moved = true;
        widths[c.id] = Math.max(MIN_W, Math.round(w + ev.clientX - x0));
        drawWidths();
      };
      const up = () => {
        g.removeEventListener('pointermove', move);
        g.removeEventListener('pointerup', up);
        g.removeEventListener('pointercancel', up);
        wrap.classList.remove('sizing');
        g.classList.remove('on');
        if (moved) onWidths({ ...widths });
      };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up);
      g.addEventListener('pointercancel', up);
    });
    return g;
  }

  // ---- comparing, by the sort column
  const colIndex = () => Math.max(0, cols.findIndex((c) => c.id === sort.col));
  function cmp(a, b) {
    const i = colIndex();
    const c = cols[i];
    let x = a.cells[i];
    let y = b.cells[i];
    let r;
    if (c?.type === 'age') r = (Number(y) || 0) - (Number(x) || 0); // youngest first
    else if (c?.type === 'num') r = (Number(x) || 0) - (Number(y) || 0);
    else r = String(x ?? '').localeCompare(String(y ?? ''), undefined, { numeric: true, sensitivity: 'base' });
    if (!r) r = String(a.ns || '').localeCompare(String(b.ns || '')) || String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });
    return sort.desc ? -r : r;
  }

  // ---- drawing
  const cellText = (c, v) => (c?.type === 'age' ? (Number.isFinite(v) && v > 0 ? age(Date.now() - v) : '') : v == null ? '' : String(v));
  function head() {
    const tr = h('tr');
    cols.forEach((c, i) => {
      const th = h('th', c.type === 'num' ? 'num' : '');
      th.append(h('span', '', c.label));
      if (c.id === sort.col) th.append(h('span', 'arr', sort.desc ? ' ▼' : ' ▲'));
      th.title = c.letter ? `sort by ${c.label} (shift+${c.letter})` : `sort by ${c.label}`;
      th.addEventListener('click', () => onSort(c.id));
      if (i < cols.length - 1) th.append(grip(th, c));
      tr.append(th);
    });
    thead.replaceChildren(tr);
    drawWidths();
  }
  function fill(tr, row, flash) {
    const old = [...tr.children].map((td) => td.textContent);
    tr.replaceChildren(
      ...cols.map((c, i) => {
        const t = cellText(c, row.cells[i]);
        const td = h('td', [c.type === 'num' ? 'num' : '', c.type === 'age' ? 'age' : '', flash && old.length && old[i] !== t ? 'flash' : ''].filter(Boolean).join(' '), t);
        if (c.type === 'age') td.dataset.t = row.cells[i];
        return td;
      }),
    );
    tr.className = `st-${row.state || 'ok'}${marked.has(row.uid) ? ' mark' : ''}${row.uid === cursor ? ' cur' : ''}${filter && !filter(row) ? ' hide' : ''}`;
  }
  function mkRow(row) {
    const tr = h('tr');
    tr.dataset.uid = row.uid;
    fill(tr, row, false);
    return tr;
  }
  tbody.addEventListener('click', (e) => {
    const tr = e.target.closest('tr');
    if (tr) setCursor(tr.dataset.uid), wrap.focus({ preventScroll: true });
  });
  // what does not fit shows whole on hover
  tbody.addEventListener('mouseover', (e) => {
    const td = e.target.closest('td');
    if (td) td.title = td.scrollWidth > td.clientWidth ? td.textContent : '';
  });
  tbody.addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr');
    if (tr) onOpen(tr.dataset.uid);
  });
  tbody.addEventListener('contextmenu', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    e.preventDefault();
    setCursor(tr.dataset.uid);
    onMenu(tr.dataset.uid, e.clientX, e.clientY);
  });

  /** The row at the top of the view and how far it is from the top: kept there across changes. */
  const anchor = () => {
    const top = wrap.scrollTop + thead.offsetHeight;
    for (const tr of tbody.children) if (tr.offsetHeight && tr.offsetTop + tr.offsetHeight > top) return { tr, d: tr.offsetTop - wrap.scrollTop };
    return null;
  };
  const restore = (a) => {
    if (a && a.tr.isConnected && a.tr.offsetHeight) wrap.scrollTop = a.tr.offsetTop - a.d;
  };

  /** Everything again, sorted (a new table, or the user sorted). */
  function resort() {
    const list = [...rows.values()].filter((x) => !x.gone).map((x) => x.row);
    list.sort(cmp);
    for (const r of list) tbody.append(rows.get(r.uid).tr);
    for (const x of rows.values()) if (x.gone) tbody.append(x.tr);
    head();
  }

  /** What changed ({reset, upsert, remove}, from the server): applied in place. */
  function apply({ reset = false, upsert = [], remove = [] }) {
    const a = anchor();
    const fresh = !rows.size;
    if (reset) {
      const keep = new Set(upsert.map((r) => r.uid));
      for (const uid of rows.keys()) if (!keep.has(uid)) remove = [...remove, uid];
    }
    for (const row of upsert) {
      const x = rows.get(row.uid);
      if (x) {
        x.gone = false;
        x.row = row;
        fill(x.tr, row, true);
        continue;
      }
      const tr = mkRow(row);
      rows.set(row.uid, { row, tr, gone: false });
      if (fresh) continue;
      // its sorted place among the rows as they are (which may not be sorted any more)
      let before = null;
      for (const el of tbody.children) {
        const y = rows.get(el.dataset.uid);
        if (y && !y.gone && cmp(row, y.row) < 0) {
          before = el;
          break;
        }
      }
      tbody.insertBefore(tr, before);
    }
    for (const uid of remove) {
      const x = rows.get(uid);
      if (!x || x.gone) continue;
      x.gone = true;
      x.tr.classList.add('gone');
      setTimeout(() => {
        const y = rows.get(uid);
        if (!y?.gone) return; // it came back
        const a2 = anchor();
        if (cursor === uid) setCursor(neighbour(uid), { scroll: false });
        y.tr.remove();
        rows.delete(uid);
        marked.delete(uid);
        restore(a2);
        showEmpty();
      }, GONE_MS);
    }
    if (fresh) resort();
    else restore(a);
    if (!cursor || !rows.has(cursor)) setCursor(first(), { scroll: false });
    showEmpty();
  }
  const visible = () => [...tbody.children].filter((tr) => !tr.classList.contains('hide') && !rows.get(tr.dataset.uid)?.gone);
  const first = () => visible()[0]?.dataset.uid || null;
  function neighbour(uid) {
    const v = [...tbody.children].filter((tr) => !tr.classList.contains('hide'));
    const i = v.findIndex((tr) => tr.dataset.uid === uid);
    const pick = v.slice(i + 1).find((tr) => !rows.get(tr.dataset.uid)?.gone) || v.slice(0, Math.max(0, i)).reverse().find((tr) => !rows.get(tr.dataset.uid)?.gone);
    return pick?.dataset.uid || null;
  }
  function showEmpty() {
    const n = visible().length;
    empty.textContent = n ? '' : rows.size ? 'Nothing matches the filter.' : emptyText;
    empty.hidden = !!n;
  }
  function setCursor(uid, { scroll = true } = {}) {
    if (cursor && rows.get(cursor)) rows.get(cursor).tr.classList.remove('cur');
    cursor = uid && rows.has(uid) ? uid : null;
    const x = cursor && rows.get(cursor);
    if (x) {
      x.tr.classList.add('cur');
      if (scroll) {
        // keep it in view, below the sticky header
        const top = x.tr.offsetTop - thead.offsetHeight;
        const bottom = x.tr.offsetTop + x.tr.offsetHeight;
        if (top < wrap.scrollTop) wrap.scrollTop = top;
        else if (bottom > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = bottom - wrap.clientHeight;
      }
    }
    onCursor(cursor);
  }
  function move(d) {
    const v = visible();
    if (!v.length) return;
    let i = v.findIndex((tr) => tr.dataset.uid === cursor);
    if (d === 'home') i = 0;
    else if (d === 'end') i = v.length - 1;
    else if (d === 'page' || d === '-page') {
      const per = Math.max(1, Math.floor(wrap.clientHeight / (v[0].offsetHeight || 20)) - 1);
      i = Math.max(0, Math.min(v.length - 1, (i < 0 ? 0 : i) + (d === 'page' ? per : -per)));
    } else i = Math.max(0, Math.min(v.length - 1, (i < 0 ? 0 : i) + d));
    setCursor(v[i].dataset.uid);
  }

  // ages count here, not on the server
  const tick = setInterval(() => {
    if (!wrap.isConnected) return;
    for (const td of tbody.querySelectorAll('td.age')) {
      const t = Number(td.dataset.t);
      td.textContent = Number.isFinite(t) && t > 0 ? age(Date.now() - t) : '';
    }
  }, 5000);

  return {
    el: wrap,
    /** The columns and the sort (a new table: rows cleared when the columns differ). */
    setColumns(c, s) {
      const same = JSON.stringify(c) === JSON.stringify(cols);
      cols = c;
      if (s) sort = s;
      if (!same) for (const x of rows.values()) fill(x.tr, x.row, false);
      head();
    },
    sortBy(colId) {
      if (!cols.some((c) => c.id === colId)) return false;
      sort = sort.col === colId ? { col: colId, desc: !sort.desc } : { col: colId, desc: false };
      resort();
      if (cursor) setCursor(cursor);
      return true;
    },
    sort: () => ({ ...sort }),
    /** The widths as kept ({colId: px}): replaces those set. */
    setWidths(w) {
      widths = { ...(w || {}) };
      drawWidths();
    },
    columns: () => cols,
    apply,
    setFilter(fn) {
      filter = fn;
      for (const x of rows.values()) x.tr.classList.toggle('hide', !!filter && !filter(x.row));
      if (!cursor || rows.get(cursor)?.tr.classList.contains('hide')) setCursor(first());
      showEmpty();
    },
    setEmpty(t) {
      emptyText = t;
      showEmpty();
    },
    clear() {
      rows.clear();
      tbody.replaceChildren();
      cursor = null;
      marked.clear();
      showEmpty();
    },
    move,
    cursor: () => cursor,
    setCursor,
    row: (uid) => rows.get(uid)?.row || null,
    rows: () => visible().map((tr) => rows.get(tr.dataset.uid).row),
    count: () => [...rows.values()].filter((x) => !x.gone).length,
    shown: () => visible().length,
    toggleMark(uid = cursor) {
      if (!uid || !rows.has(uid)) return;
      marked.has(uid) ? marked.delete(uid) : marked.add(uid);
      rows.get(uid).tr.classList.toggle('mark', marked.has(uid));
    },
    marked: () => [...marked].filter((u) => rows.has(u) && !rows.get(u).gone),
    clearMarks() {
      for (const u of marked) rows.get(u)?.tr.classList.remove('mark');
      marked.clear();
    },
    destroy: () => clearInterval(tick),
  };
}
