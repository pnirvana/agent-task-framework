// Shells' layout as data (docs/shells-design.md): your spaces › their tabs › a tree of
// splits › panes, one terminal (a session id) per pane; and the Agents space, laid out
// from the terminal list. Pure functions: the page draws with them, the server checks a
// layout with `sanitize`, the tests run them in node.
//
//   layout = { v: 1, seq, spaces: [space], agents: { ratio: {planKey: 0..1} } }
//   space  = { id, name, tabs: [tab] }
//   tab    = { id, name, root: node }
//   node   = { id, term: sessionId | null }                              a pane
//          | { id, dir: 'row' | 'col', r: 0..1, a: node, b: node }       a split: a beside b (row), a above b (col)
//
// What one window looks at (the space, a tab per space, the focused pane, a zoom) is not
// in it: that is the window's own (client.mjs).

export const LIMITS = { spaces: 40, tabs: 40, panes: 32, depth: 12, name: 60, term: 80 };
const RMIN = 0.08; // a split never makes a side narrower than this

export function emptyLayout() {
  return { v: 1, seq: 0, spaces: [], agents: { ratio: {} } };
}
const nid = (L, p) => `${p}${++L.seq}`;
export const isPane = (n) => !!n && !n.dir;

/** The panes of a tree, in reading order (left to right, top to bottom). */
export function panes(node) {
  if (!node) return [];
  return isPane(node) ? [node] : [...panes(node.a), ...panes(node.b)];
}
export const findSpace = (L, id) => L.spaces.find((s) => s.id === id) || null;
export function findTab(L, tabId) {
  for (const space of L.spaces) {
    const tab = space.tabs.find((t) => t.id === tabId);
    if (tab) return { space, tab };
  }
  return null;
}
export const findPane = (tab, id) => panes(tab?.root).find((p) => p.id === id) || null;
/** The parent split of node `id` (null: it is the root). */
function parentOf(node, id, parent = null) {
  if (!node) return undefined;
  if (node.id === id) return parent;
  if (isPane(node)) return undefined;
  const a = parentOf(node.a, id, node);
  return a !== undefined ? a : parentOf(node.b, id, node);
}

/** A new space of yours, with one tab of one pane (showing `term`). */
export function addSpace(L, { name, term = null } = {}) {
  const space = { id: nid(L, 's'), name: clean(name) || `Space ${L.spaces.length + 1}`, tabs: [] };
  L.spaces.push(space);
  addTab(L, space.id, { term });
  return space;
}
/** A new tab at the end of a space, one pane (showing `term`). */
export function addTab(L, spaceId, { name, term = null } = {}) {
  const space = findSpace(L, spaceId);
  if (!space) throw new Error(`no space ${spaceId}`);
  const tab = { id: nid(L, 't'), name: clean(name), root: { id: nid(L, 'p'), term } }; // no name: called after its terminal
  space.tabs.push(tab);
  return tab;
}
/** Split pane `paneId`: a new pane (showing `term`) on its `where` side (right, down, left, up). Its id. */
export function split(L, tab, paneId, where = 'right', term = null) {
  const old = findPane(tab, paneId);
  if (!old) throw new Error(`no pane ${paneId}`);
  if (panes(tab.root).length >= LIMITS.panes) throw new Error(`a tab holds ${LIMITS.panes} panes at most`);
  const fresh = { id: nid(L, 'p'), term };
  const moved = { id: old.id, term: old.term };
  // the old pane's node becomes the split (its place in the tree), the pane moves into it
  for (const k of Object.keys(old)) delete old[k];
  const first = where === 'left' || where === 'up'; // the new pane before the old one
  Object.assign(old, { id: nid(L, 'n'), dir: where === 'down' || where === 'up' ? 'col' : 'row', r: 0.5, a: first ? fresh : moved, b: first ? moved : fresh });
  return fresh.id;
}
/**
 * Close pane `paneId`: its sibling takes the split's place. → {empty, focus}: `empty` the
 * tab had only it (the caller removes the tab); `focus` the pane to go to.
 */
export function closePane(tab, paneId) {
  if (isPane(tab.root)) return { empty: tab.root.id === paneId, focus: null };
  const parent = parentOf(tab.root, paneId);
  if (!parent) return { empty: false, focus: null };
  const other = parent.a.id === paneId ? parent.b : parent.a;
  for (const k of Object.keys(parent)) delete parent[k];
  Object.assign(parent, other);
  return { empty: false, focus: panes(parent)[0]?.id ?? null };
}
/** Two panes of a tab change terminals (each pane stays where it is). */
export function swap(tab, a, b) {
  const pa = findPane(tab, a);
  const pb = findPane(tab, b);
  if (!pa || !pb || pa === pb) return false;
  [pa.term, pb.term] = [pb.term, pa.term];
  return true;
}

/**
 * Move a terminal to another place. `from`: {tab, pane} (a pane of yours: it closes there,
 * then its tab and space if left empty) or {term} (one of the Agents space). `to`: {tab,
 * pane, where} beside that pane (right, down, left, up), {tab} beside everything in that
 * tab, {space} a new tab at its end, or {} a new space. → {tab, pane}: where it is now,
 * or null if nothing moved.
 */
export function movePane(L, from, to) {
  let term = from.term ?? null;
  if (from.tab) {
    const p = findPane(from.tab, from.pane);
    if (!p) return null;
    term = p.term;
    const alone = isPane(from.tab.root);
    if (to.tab === from.tab && (to.pane === from.pane || alone)) return null; // onto itself
  }
  // the target first (its ids stay when the source closes: closing keeps the sibling's id)
  const target = to.tab ? findTab(L, to.tab.id) : null;
  if (to.tab && !target) return null;
  if (from.tab) {
    const f = findTab(L, from.tab.id);
    if (closePane(from.tab, from.pane).empty) f.space.tabs = f.space.tabs.filter((t) => t !== from.tab);
  }
  let out;
  if (to.tab && to.pane && findPane(to.tab, to.pane)) out = { tab: to.tab, pane: split(L, to.tab, to.pane, to.where || 'right', term) };
  else if (to.tab) {
    const fresh = { id: nid(L, 'p'), term };
    to.tab.root = { id: nid(L, 'n'), dir: 'row', r: 0.5, a: to.tab.root, b: fresh };
    out = { tab: to.tab, pane: fresh.id };
  } else if (to.space && findSpace(L, to.space.id)) {
    const tab = addTab(L, to.space.id, { term });
    out = { tab, pane: tab.root.id };
  } else {
    const space = addSpace(L, { term });
    out = { tab: space.tabs[0], pane: space.tabs[0].root.id, space };
  }
  for (const s of [...L.spaces]) if (!s.tabs.length) removeSpace(L, s.id); // a space its last tab left
  return out;
}
export function removeTab(L, spaceId, tabId) {
  const space = findSpace(L, spaceId);
  if (space) space.tabs = space.tabs.filter((t) => t.id !== tabId);
  return space;
}
export function removeSpace(L, spaceId) {
  L.spaces = L.spaces.filter((s) => s.id !== spaceId);
}
/** Move item `id` of `arr` (tabs, spaces) to index `to`. */
export function move(arr, id, to) {
  const i = arr.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [x] = arr.splice(i, 1);
  arr.splice(Math.max(0, Math.min(arr.length, to)), 0, x);
}
export function rename(x, name) {
  const n = clean(name);
  if (n) x.name = n;
}
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, LIMITS.name);

/**
 * Terminal `term` ended: every pane of yours showing it closes, a tab left without panes
 * closes, a space left without tabs closes (herdr's way). → the ids of the spaces closed.
 */
export function closeTerm(L, term) {
  const gone = [];
  for (const space of [...L.spaces]) {
    for (const tab of [...space.tabs])
      for (const p of panes(tab.root).filter((x) => x.term === term)) {
        if (closePane(tab, p.id).empty) space.tabs = space.tabs.filter((t) => t !== tab);
      }
    if (!space.tabs.length) removeSpace(L, space.id), gone.push(space.id);
  }
  return gone;
}
/** Every terminal placed in a pane of yours. */
export function termsIn(L) {
  return new Set(L.spaces.flatMap((s) => s.tabs.flatMap((t) => panes(t.root).map((p) => p.term))).filter(Boolean));
}
/** Where terminal `term` shows in your spaces: {space, tab, pane} (the first), or null. */
export function paneOf(L, term) {
  for (const space of L.spaces) for (const tab of space.tabs) for (const pane of panes(tab.root)) if (pane.term === term) return { space, tab, pane };
  return null;
}

/**
 * Where each pane and border goes, as fractions of the area: {panes: Map(id -> {x, y, w, h}),
 * borders: [{id (the split's), dir, x, y, w, h, box}]} (a border: a line; `box` its split's area).
 */
export function rects(node, box = { x: 0, y: 0, w: 1, h: 1 }, out = { panes: new Map(), borders: [] }) {
  if (!node) return out;
  if (isPane(node)) return out.panes.set(node.id, box), out;
  if (node.dir === 'row') {
    const wa = box.w * node.r;
    rects(node.a, { x: box.x, y: box.y, w: wa, h: box.h }, out);
    rects(node.b, { x: box.x + wa, y: box.y, w: box.w - wa, h: box.h }, out);
    out.borders.push({ id: node.id, dir: 'row', x: box.x + wa, y: box.y, w: 0, h: box.h, box });
  } else {
    const ha = box.h * node.r;
    rects(node.a, { x: box.x, y: box.y, w: box.w, h: ha }, out);
    rects(node.b, { x: box.x, y: box.y + ha, w: box.w, h: box.h - ha }, out);
    out.borders.push({ id: node.id, dir: 'col', x: box.x, y: box.y + ha, w: box.w, h: 0, box });
  }
  return out;
}

/**
 * The pane next to `from` in direction `dir` (left, right, up, down), by where they are:
 * the nearest that overlaps it across; of those, the one overlapping most. null: none.
 */
export function neighbour(tab, from, dir) {
  return neighbourIn(rects(tab.root).panes, from, dir);
}
export function neighbourIn(all, from, dir) {
  const c = all.get(from);
  if (!c) return null;
  const E = 1e-6;
  let best = null;
  for (const [id, r] of all) {
    if (id === from) continue;
    let gap, overlap;
    if (dir === 'left' || dir === 'right') {
      gap = dir === 'left' ? c.x - (r.x + r.w) : r.x - (c.x + c.w);
      overlap = Math.min(c.y + c.h, r.y + r.h) - Math.max(c.y, r.y);
    } else {
      gap = dir === 'up' ? c.y - (r.y + r.h) : r.y - (c.y + c.h);
      overlap = Math.min(c.x + c.w, r.x + r.w) - Math.max(c.x, r.x);
    }
    if (gap < -E || overlap <= E) continue;
    if (!best || gap < best.gap - E || (Math.abs(gap - best.gap) <= E && overlap > best.overlap)) best = { id, gap, overlap };
  }
  return best?.id ?? null;
}

/**
 * Move the border of pane `paneId` in direction `dir` by `step` (a fraction of the area):
 * the nearest split around it that runs that way. true if something moved.
 */
export function resize(tab, paneId, dir, step = 0.05) {
  const axis = dir === 'left' || dir === 'right' ? 'row' : 'col';
  const sign = dir === 'right' || dir === 'down' ? 1 : -1;
  const all = rects(tab.root);
  let id = paneId;
  for (;;) {
    const parent = parentOf(tab.root, id);
    if (!parent) return false;
    if (parent.dir === axis) {
      const b = all.borders.find((x) => x.id === parent.id)?.box ?? { w: 1, h: 1 };
      const size = axis === 'row' ? b.w : b.h;
      return setRatio(parent, parent.r + (sign * step) / (size || 1));
    }
    id = parent.id;
  }
}
/** A split's ratio, kept inside its limits. true if it changed. */
export function setRatio(node, r) {
  const v = Math.max(RMIN, Math.min(1 - RMIN, Number(r) || 0.5));
  if (Math.abs(v - node.r) < 1e-9) return false;
  node.r = v;
  return true;
}
export function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  return isPane(node) ? null : findNode(node.a, id) || findNode(node.b, id);
}

// ---------------------------------------------------------------- the Agents space

/**
 * The Agents space's tabs from the terminal list (atf.terminals()): `mode` 'plan' a tab per
 * plan (then New plans, then Shells), 'one' a single tab. Terminals placed in a pane of
 * yours (`placed`) are left out: each shows in one place. Shells always has a tab.
 */
export function agentTabs(groups, mode = 'plan', placed = new Set()) {
  const keep = (items) => items.filter((x) => !placed.has(x.id) && !x.exited); // an ended shell: its pane goes
  const tabs = [];
  for (const g of groups) {
    const items = keep(g.items);
    if (g.kind === 'plan') {
      if (items.length) tabs.push({ key: `plan:${g.plan.key}`, plan: g.plan.key, label: g.plan.title, colour: g.plan.colour, needs: !!g.plan.needs, items, main: items[0]?.kind === 'coordinator' });
    } else if (g.kind === 'drafts') {
      if (items.length) tabs.push({ key: 'drafts', label: 'New plans', items, main: false });
    } else tabs.push({ key: 'shells', label: 'Shells', items, main: false });
  }
  if (!tabs.some((t) => t.key === 'shells')) tabs.push({ key: 'shells', label: 'Shells', items: [], main: false });
  if (mode !== 'one') return tabs;
  const items = tabs.flatMap((t) => t.items.map((x) => ({ ...x, group: t.label, colour: t.colour })));
  return [{ key: 'all', label: 'All', items, main: false, needs: tabs.some((t) => t.needs) }];
}

/**
 * Where an Agents tab's terminals go: {tiles: [{id, x, y, w, h}], overflow: [ids], border}
 * (fractions of the area). `main`: the first (the coordinator) on the left at `ratio`, the
 * others in a grid on the right (four to a column), else all in a grid. At most `cap`
 * {cols, rows} tiles fit (the area's size over a terminal's least); the rest overflow,
 * `first` (ids swapped in by the user) before the others.
 */
export function autoTiles(items, { main = false, ratio = 0.5, cap = { cols: 4, rows: 4 }, first = [] } = {}) {
  const ids = items.map((x) => x.id);
  if (!ids.length) return { tiles: [], overflow: [], border: null };
  const lead = main && ids.length > 1 ? ids[0] : null;
  let rest = lead ? ids.slice(1) : ids;
  rest = [...first.filter((id) => rest.includes(id)), ...rest.filter((id) => !first.includes(id))];
  const tiles = [];
  let area = { x: 0, y: 0, w: 1, h: 1 };
  let border = null;
  let cols = Math.max(1, cap.cols);
  if (lead) {
    const r = Math.max(RMIN, Math.min(1 - RMIN, ratio));
    tiles.push({ id: lead, x: 0, y: 0, w: r, h: 1 });
    area = { x: r, y: 0, w: 1 - r, h: 1 };
    border = { x: r };
    cols = Math.max(1, cap.cols - 1);
  }
  const room = cols * Math.max(1, cap.rows);
  const shown = rest.slice(0, room);
  const overflow = rest.slice(room);
  const n = shown.length;
  if (n) {
    const c = lead ? Math.min(cols, Math.ceil(n / 4)) : Math.min(cols, Math.ceil(Math.sqrt(n)));
    const r = Math.ceil(n / c);
    shown.forEach((id, i) => {
      const col = Math.floor(i / r);
      const row = i % r;
      // the last column holds what is left, its tiles taller
      const inCol = col === c - 1 ? n - r * (c - 1) : r;
      tiles.push({ id, x: area.x + (area.w * col) / c, y: area.y + (area.h * row) / inCol, w: area.w / c, h: area.h / inCol });
    });
  }
  return { tiles, overflow, border };
}

// ---------------------------------------------------------------- checking one (the server)

/** A layout sent by a page, checked and cleaned: what is kept. Throws for what is not one. */
export function sanitize(x) {
  if (!x || typeof x !== 'object' || x.v !== 1 || !Array.isArray(x.spaces)) throw new Error('not a Shells layout');
  if (x.spaces.length > LIMITS.spaces) throw new Error(`${LIMITS.spaces} spaces at most`);
  const ids = new Set();
  const id = (v, p) => {
    const s = String(v ?? '');
    if (!new RegExp(`^${p}\\d{1,9}$`).test(s) || ids.has(s)) throw new Error(`a bad or repeated id: ${s.slice(0, 20)}`);
    ids.add(s);
    return s;
  };
  const term = (v) => (v == null ? null : /^[\w:#.@-]{1,80}$/.test(String(v)) ? String(v) : null);
  const node = (n, depth) => {
    if (depth > LIMITS.depth) throw new Error('splits too deep');
    if (!n || typeof n !== 'object') throw new Error('a bad pane');
    if (n.dir === undefined) return { id: id(n.id, 'p'), term: term(n.term) };
    if (n.dir !== 'row' && n.dir !== 'col') throw new Error('a bad split');
    return { id: id(n.id, 'n'), dir: n.dir, r: Math.max(RMIN, Math.min(1 - RMIN, Number(n.r) || 0.5)), a: node(n.a, depth + 1), b: node(n.b, depth + 1) };
  };
  const spaces = x.spaces.map((s) => {
    if (!Array.isArray(s?.tabs) || s.tabs.length > LIMITS.tabs) throw new Error('a bad space');
    return {
      id: id(s.id, 's'),
      name: clean(s.name) || 'Space',
      tabs: s.tabs.map((t) => {
        const root = node(t?.root, 0);
        if (panes(root).length > LIMITS.panes) throw new Error(`a tab holds ${LIMITS.panes} panes at most`);
        return { id: id(t.id, 't'), name: clean(t.name), root };
      }),
    };
  });
  const ratio = {};
  for (const [k, v] of Object.entries(x.agents?.ratio || {}).slice(0, 200)) if (typeof k === 'string' && k.length < 300 && Number.isFinite(Number(v))) ratio[k] = Math.max(RMIN, Math.min(1 - RMIN, Number(v)));
  const most = Math.max(0, ...[...ids].map((s) => Number(s.slice(1))));
  return { v: 1, seq: Math.max(Number(x.seq) || 0, most), spaces, agents: { ratio } };
}
