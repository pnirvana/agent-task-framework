// Files' panes as data: the view split right or down into panes (as Shells' tabs are), each
// pane with its own tabs of files, as editor groups are. Pure functions: the page draws with
// them, the tests run them in node. Kept per place (a project, a folder), in this browser.
//
//   layout = { seq, root: node, panes: {id: {tabs: [path], tab: path | null}}, focus: id, zoom: id | null }
//   node   = { id }                                                   a pane
//          | { id, dir: 'row' | 'col', r: 0..1, a: node, b: node }   a split: a beside b (row), a above b (col)

export const MAX_PANES = 16;
const RMIN = 0.1; // a split never makes a side narrower than this

export const isPane = (n) => !!n && !n.dir;
/** One pane, with these tabs (paths), `tab` shown. */
export function freshLayout(tabs = [], tab = null) {
  return { seq: 1, root: { id: 'p1' }, panes: { p1: { tabs: [...tabs], tab: tabs.includes(tab) ? tab : tabs.at(-1) ?? null } }, focus: 'p1', zoom: null };
}
/** The pane ids, in reading order (left to right, top to bottom). */
export function paneIds(node) {
  if (!node) return [];
  return isPane(node) ? [node.id] : [...paneIds(node.a), ...paneIds(node.b)];
}
function parentOf(node, id, parent = null) {
  if (!node || isPane(node)) return node?.id === id ? parent : undefined;
  if (node.id === id) return parent;
  const a = parentOf(node.a, id, node);
  return a !== undefined ? a : parentOf(node.b, id, node);
}
function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  return isPane(node) ? null : findNode(node.a, id) || findNode(node.b, id);
}

/**
 * Split pane `id` (right, down, left, up: where the new pane goes): the new pane shows `tab`
 * (by default the file pane `id` shows: its own tab of it), and has the focus. → the new
 * pane's id, or null (the limit reached, no such pane).
 */
export function split(L, id, where = 'right', tab = L.panes[id]?.tab ?? null) {
  const old = findNode(L.root, id);
  if (!old || !isPane(old) || paneIds(L.root).length >= MAX_PANES) return null;
  const nid = `p${++L.seq}`;
  L.panes[nid] = { tabs: tab ? [tab] : [], tab };
  // the old pane's node becomes the split (its place in the tree), the pane moves into it
  const first = where === 'left' || where === 'up'; // the new pane before the old one
  delete old.id;
  Object.assign(old, { id: `n${++L.seq}`, dir: where === 'down' || where === 'up' ? 'col' : 'row', r: 0.5, a: first ? { id: nid } : { id }, b: first ? { id } : { id: nid } });
  L.focus = nid;
  L.zoom = null;
  return nid;
}
/**
 * Move file `path` (dragged): from pane `from` (null: from the tree, nothing leaves) to pane
 * `to`: `where` 'tabs' (among its tabs, before `before`, else at the end) or an edge (left,
 * right, up, down: a new pane there, the file in it). The source pane loses its tab, and goes
 * if that was its last (not the last pane). The file is shown where it went, that pane has
 * the focus. → the pane it is in, or null (nothing done).
 */
export function moveTab(L, path, from, to, where = 'tabs', before = null) {
  if (!path || !L.panes[to] || (from != null && !L.panes[from]?.tabs.includes(path))) return null;
  let at = to;
  if (where === 'tabs') {
    const p = L.panes[to];
    const tabs = p.tabs.filter((t) => t !== path);
    const i = before && before !== path ? tabs.indexOf(before) : -1;
    tabs.splice(i < 0 ? tabs.length : i, 0, path);
    p.tabs = tabs;
    p.tab = path;
  } else {
    // (its own pane's edge, the file its only one: nothing changes)
    if (from === to && L.panes[from].tabs.length === 1) return to;
    at = split(L, to, where, path);
    if (!at) return null;
  }
  if (from != null && from !== at && !(from === to && where === 'tabs')) {
    const p = L.panes[from];
    p.tabs = p.tabs.filter((t) => t !== path);
    if (p.tab === path) p.tab = p.tabs.at(-1) ?? null;
    if (!p.tabs.length) closePane(L, from);
  }
  L.focus = at;
  L.zoom = null;
  return at;
}
/** Close pane `id` (its sibling takes the split's place, the focus goes there). The last pane stays: false. */
export function closePane(L, id) {
  if (isPane(L.root) || !L.panes[id]) return false;
  const parent = parentOf(L.root, id);
  if (!parent) return false;
  const other = parent.a.id === id ? parent.b : parent.a;
  for (const k of Object.keys(parent)) delete parent[k];
  Object.assign(parent, other);
  delete L.panes[id];
  if (L.zoom === id) L.zoom = null;
  if (L.focus === id || !L.panes[L.focus]) L.focus = paneIds(parent)[0];
  return true;
}

/** Where each pane is, as fractions of the area, and the borders between them (to drag). */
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
/** The pane next to `from` towards `dir` (left, right, up, down): the nearest overlapping it across. null: none. */
export function neighbour(L, from, dir) {
  const all = rects(L.root).panes;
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
/** A split's ratio (its node `id`), kept inside its limits. true if it changed. */
export function setRatio(L, id, r) {
  const node = findNode(L.root, id);
  if (!node || isPane(node)) return false;
  const v = Math.max(RMIN, Math.min(1 - RMIN, Number(r) || 0.5));
  if (Math.abs(v - node.r) < 1e-9) return false;
  node.r = v;
  return true;
}

/** A kept layout made safe (this browser's storage may hold anything): a layout, or null. */
export function sanitize(x) {
  if (!x || typeof x !== 'object' || !x.root || !x.panes || typeof x.panes !== 'object') return null;
  const seen = new Set();
  let depth = 0;
  const node = (n, d) => {
    if (!n || typeof n !== 'object' || typeof n.id !== 'string' || seen.has(n.id) || d > 12) return null;
    seen.add(n.id);
    depth = Math.max(depth, d);
    if (!n.dir) return x.panes[n.id] ? { id: n.id } : null;
    if (n.dir !== 'row' && n.dir !== 'col') return null;
    const a = node(n.a, d + 1);
    const b = node(n.b, d + 1);
    if (!a || !b) return a || b; // a side gone: the other takes its place
    return { id: n.id, dir: n.dir, r: Math.max(RMIN, Math.min(1 - RMIN, Number(n.r) || 0.5)), a, b };
  };
  const root = node(x.root, 0);
  if (!root) return null;
  const ids = paneIds(root).slice(0, MAX_PANES);
  if (ids.length < paneIds(root).length) return null;
  const panes = {};
  for (const id of ids) {
    const p = x.panes[id];
    const tabs = Array.isArray(p?.tabs) ? [...new Set(p.tabs.filter((t) => typeof t === 'string' && t))].slice(0, 100) : [];
    panes[id] = { tabs, tab: tabs.includes(p?.tab) ? p.tab : tabs.at(-1) ?? null };
  }
  const nums = [...seen].map((id) => Number(id.slice(1)) || 0);
  return { seq: Math.max(Number(x.seq) || 0, ...nums), root, panes, focus: ids.includes(x.focus) ? x.focus : ids[0], zoom: ids.includes(x.zoom) ? x.zoom : null };
}
