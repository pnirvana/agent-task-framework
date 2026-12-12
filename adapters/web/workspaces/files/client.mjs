// Files: the projects' files, with what the plans know about them. Built only on `atf`
// (docs/workspaces-design.md §7): if something cannot be done through it, the API is not
// right yet. Left: a project (its plans'; in focus, the focused plan's) and its folders;
// right: the files you opened, as tabs, in the cockpit's viewer, in panes split right or down
// (each pane its own tabs; the prefix's keys, as in Shells). A file a task changed
// carries the task's id (a click: the task; "diff": its change to that file); a plan's
// documents are marked.

import * as Px from './panes.mjs';

/** A tiny element builder (text is never parsed as HTML). */
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false && c !== '') e.append(c instanceof Node ? c : String(c));
  return e;
}

// ---- every file of a project (for finding one by name), shared by the workspace and its search
const lists = new Map(); // root -> {at, files} | Promise
// A place: a project (its root, the .atf folder) or a folder outside projects ("dir:" + its
// absolute path). Each keeps its own tabs, cursors, open folders (keyed by this string).
const isFolder = (r) => typeof r === 'string' && r.startsWith('dir:');
const folderOf = (r) => r.slice(4);
const placeQ = (r) => (isFolder(r) ? `folder=${encodeURIComponent(folderOf(r))}` : `root=${encodeURIComponent(r)}`);
// raster images (what GET image serves): shown as a picture, in a document and on their own
const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
const placeB = (r) => (isFolder(r) ? { folder: folderOf(r) } : { root: r });
const joinAbs = (dir, rel) => (rel ? `${dir.replace(/\/$/, '')}/${rel}` : dir);

async function filesOf(atf, root, withIgnored = false) {
  return (await listOf(atf, root, withIgnored)).files;
}
/** A project's files ({files, ignored: Set}); with what git ignores too, if asked. Kept 10 s. */
async function listOf(atf, root, withIgnored = false) {
  const key = `${root}\0${withIgnored}`;
  const hit = lists.get(key);
  if (hit && !(hit instanceof Promise) && Date.now() - hit.at < 10_000) return hit.list;
  if (hit instanceof Promise) return hit;
  const p = atf
    .fetch(`files?${placeQ(root)}${withIgnored ? '&ignored=1' : ''}`)
    .then((r) => {
      const list = { files: r.files, ignored: new Set(r.ignored || []), more: !!r.more };
      lists.set(key, { at: Date.now(), list });
      return list;
    })
    .catch(() => (lists.delete(key), { files: [], ignored: new Set() }));
  lists.set(key, p);
  return p;
}
/**
 * A fuzzy match of `q` in `path`: its characters in order -> {score, pos: matched indexes}, or
 * null. Inside the file name if it matches there (then it ranks higher), else anywhere.
 */
function match(path, q) {
  const l = path.toLowerCase();
  const chars = [...q.toLowerCase()].filter((c) => c !== ' ');
  if (!chars.length) return null;
  const name = l.lastIndexOf('/') + 1;
  const run = (from) => {
    const pos = [];
    let i = from;
    for (const ch of chars) {
      const j = l.indexOf(ch, i);
      if (j < 0) return null;
      pos.push(j);
      i = j + 1;
    }
    return pos;
  };
  // a name only (as nvim's explorer: only what matches shows); a query with "/" across the
  // path (web/pub), from its last folder on
  const pos = q.includes('/') ? run(0) : run(name);
  if (!pos) return null;
  let s = 0;
  pos.forEach((j, k) => (s += (k && j === pos[k - 1] + 1 ? 3 : 1) + (j >= name ? 2 : 0) + (j === 0 || '/._-'.includes(l[j - 1]) ? 2 : 0)));
  return { score: s - l.length / 200, pos };
}
/**
 * Files and folders to find among: the files, and every folder holding one (empty folders
 * are not in the list). A query ending in "/": folders only. [{path, dir}]
 */
function candidates(files, foldersOnly) {
  const dirs = new Set();
  for (const f of files) for (let i = f.indexOf('/'); i > 0; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i));
  return [...(foldersOnly ? [] : files.map((path) => ({ path, dir: false }))), ...[...dirs].map((path) => ({ path, dir: true }))];
}
/** The best `n` matches of `q` among `items` ({path, dir}): [{path, dir, pos}]. */
const findItems = (items, q, n) =>
  items
    .map((x) => ({ ...x, m: match(x.path, q) }))
    .filter((x) => x.m)
    .sort((a, b) => b.m.score - a.m.score)
    .slice(0, n)
    .map((x) => ({ path: x.path, dir: x.dir, pos: x.m.pos }));
/** The best `n` matches of `q` among `files`: [{path, pos}]. */
const find = (files, q, n) =>
  files
    .map((path) => ({ path, m: match(path, q) }))
    .filter((x) => x.m)
    .sort((a, b) => b.m.score - a.m.score)
    .slice(0, n)
    .map((x) => ({ path: x.path, pos: x.m.pos }));

// the mounted workspace (the search's results open their file in it)
let instance = null;
let pending = null;

/**
 * The cockpit's search (⌘K, all or /): files of the projects of the open plans (in focus,
 * the focused plan's) by name; Enter opens one here.
 */
export async function search(atf, q) {
  const f = atf.focus();
  const roots = [...new Set(atf.plans().filter((p) => !f || p.id === f).map((p) => p.root))];
  const names = new Map(atf.projects().map((p) => [p.root, p.name]));
  const out = [];
  for (const root of roots) for (const { path: file } of find(await filesOf(atf, root), q, 12)) out.push(fileHit(file, names.get(root) ?? root, () => openIn(atf, root, file)));
  return out.slice(0, 30);
}
/** A file in the search: its name first (what tells it apart), then its folder and project. */
function fileHit(file, project, run) {
  const i = file.lastIndexOf('/');
  return { label: file.slice(i + 1), detail: `${i < 0 ? '' : `${file.slice(0, i)}/ · `}${project}`, tip: `${file}\nproject ${project}`, icon: '▤', run };
}
/**
 * Open a file of a project here (the details' "Open in Files"; "opens": ["file"]).
 * opts.diff {key, task}: with that task's diff of it shown (task null: the plan's).
 */
export const openFile = (atf, root, file, opts) => openIn(atf, root, file, opts);
async function openIn(atf, root, file, opts = null) {
  pending = { root, file, opts };
  await atf.switchTo('files');
  if (instance && pending) instance.openAt(root, file, opts), (pending = null);
}
/** A folder of a project shown in the tree, unfolded and selected ("opens": ["folder"]: a task's directory). */
export const openFolder = (atf, root, dir) => openIn(atf, root, dir, { folder: true });

// the layout (the explorer's width, shown or hidden): atf.layout.files.*, what "Reset the
// layout" resets (the keys before it: atf.files.width / .side, taken over once)
const LAYOUT = (k) => `atf.layout.files.${k}`;
function layoutGet(k) {
  const old = localStorage.getItem(`atf.files.${k}`);
  if (old != null) localStorage.setItem(LAYOUT(k), old), localStorage.removeItem(`atf.files.${k}`);
  return localStorage.getItem(LAYOUT(k));
}

export default function mount(host, atf) {
  if (!document.getElementById('ws-files-css')) document.head.append(el('link', { id: 'ws-files-css', rel: 'stylesheet', href: '/ws/files/files.css' }));
  const S = {
    root: null, // the project shown
    picked: false, // chosen by hand (the focus no longer decides)
    dirs: new Map(), // folder (project-relative, '' the top) -> {entries} | 'loading' | {error}
    open: new Set(['']), // expanded folders
    filter: '',
    view: [], // the tree's rows as drawn
    sel: null, // the selected row (keyboard)
    folded: new Set(), // folders folded in the search's results
    L: Px.freshLayout(), // the panes (panes.mjs): each its tabs (paths) and the one shown; the focused one
    files: new Map(), // path -> {text, binary, size, truncated} | 'loading' | {error}
    actual: new Set(), // images shown at their own size, not fitted to the view
    mode: new Map(), // path -> 'rendered' | 'source' (Markdown)
    diff: new Map(), // path -> {key, task, title, text}: a task's diff shown in place of the file
    editing: new Set(), // files opened in your editor (read again while shown)
    cursor: new Map(), // path -> the line the cursor is on (1-based; the coordinator will be told it)
    anchor: new Map(), // path -> where a range of lines began (shift+j/k, shift+click), while there is one
    block: new Map(), // path -> the block the cursor is on in rendered Markdown (its index)
    banchor: new Map(), // path -> where a range of blocks began
    marks: new Map(), // path -> [{key, task, title}] (what changed it)
    docs: new Map(), // path -> [{key, title}] (a plan's documents)
  };
  const side = el('aside', { class: 'fx-side' });
  const main = el('main', { class: 'fx-main' });
  host.append(el('div', { class: 'fx' }, side, main));
  // the panes: the focused one's tabs and file; every file shown (in any pane); every one open
  const cur = () => S.L.panes[S.L.focus];
  const curTab = () => cur()?.tab ?? null;
  const shownPaths = () => new Set(Object.values(S.L.panes).map((p) => p.tab).filter(Boolean));
  const openPaths = () => new Set(Object.values(S.L.panes).flatMap((p) => p.tabs));
  const paneEls = new Map(); // pane id -> its element
  const box = () => paneEls.get(S.L.focus) ?? main; // the focused pane's element

  // ---- which project
  const projects = () => {
    // the projects of open plans first (in focus: the focused plan's), then the others
    const plans = atf.plans();
    const f = atf.focus();
    const mine = plans.filter((p) => !f || p.id === f);
    const seen = new Map();
    for (const p of mine) if (!seen.has(p.root)) seen.set(p.root, { root: p.root, name: p.project.name, dir: p.project.dir });
    if (!f) for (const pr of atf.projects()) if (!seen.has(pr.root)) seen.set(pr.root, pr);
    return [...seen.values()];
  };
  // the ones offered: with an active plan (open, not paused; in focus: the focused one's); the
  // others with the list's switch (kept, this browser). The project shown stays, whatever its plans do
  const paused = (p) => p.st?.status === 'paused';
  const activeRoots = () => new Set(atf.plans().filter((p) => !paused(p) || p.id === atf.focus()).map((p) => p.root));
  let withInactive = localStorage.getItem('atf.files.inactive') === '1';
  const offered = () => {
    const act = activeRoots();
    return projects().filter((p) => withInactive || act.has(p.root));
  };
  const firstProject = () => (projects().find((p) => activeRoots().has(p.root)) ?? projects()[0])?.root ?? null; // (none active: the first)
  function pickDefault() {
    if (isFolder(S.root)) return; // a folder chosen: stays
    if (!projects().some((p) => p.root === S.root)) setRoot(firstProject(), false);
  }
  function setRoot(root, byHand = true) {
    if (root === S.root) return;
    if (isFolder(root)) localStorage.setItem('atf.files.folder', folderOf(root)); // Folders comes back here
    S.root = root;
    S.picked = byHand;
    if (byHand && root && !isFolder(root)) localStorage.setItem('atf.files.root', root);
    S.dirs.clear();
    S.files.clear();
    // what was open in this project last time (this browser)
    const kept = (() => {
      try {
        return JSON.parse(localStorage.getItem(`atf.files.${root}`)) || {};
      } catch {
        return {};
      }
    })();
    S.open = new Set(['', ...(kept.open || [])]);
    S.cursor = new Map(Object.entries(kept.cursor || {}));
    // (kept before panes: its tabs, one pane)
    S.L = Px.sanitize(kept.panes) || Px.freshLayout(kept.tabs || [], kept.tab);
    for (const d of S.open) loadDir(d);
    for (const path of shownPaths()) loadFile(path);
    loadMarks();
    draw();
  }
  /** Remember what is open in this project (this browser). */
  function keep() {
    const open = openPaths();
    if (S.root) localStorage.setItem(`atf.files.${S.root}`, JSON.stringify({ panes: S.L, open: [...S.open].filter(Boolean), cursor: Object.fromEntries([...S.cursor].filter(([p]) => open.has(p))) }));
  }

  // ---- folders
  // reading, a shell, the editor: through atf for a project, by absolute path for a folder
  const readFile = (path) => (isFolder(S.root) ? atf.fetch(`file?${placeQ(S.root)}&path=${encodeURIComponent(path)}`) : atf.file(S.root, path));
  const shellIn = (dir) => (isFolder(S.root) ? atf.newShell(null, joinAbs(folderOf(S.root), dir)) : atf.newShell(S.root, dir));
  const editAt = (path, line) => (isFolder(S.root) ? atf.edit(null, joinAbs(folderOf(S.root), path), line) : atf.edit(S.root, path, line));
  async function loadDir(dir) {
    if (!S.root) return;
    S.dirs.set(dir, 'loading');
    try {
      S.dirs.set(dir, await atf.fetch(`tree?${placeQ(S.root)}&dir=${encodeURIComponent(dir)}`));
    } catch (e) {
      S.dirs.set(dir, { error: e.message });
    }
    drawTree();
  }
  function toggle(dir) {
    if (S.open.has(dir)) S.open.delete(dir);
    else {
      S.open.add(dir);
      if (!S.dirs.has(dir)) loadDir(dir);
    }
    keep();
    drawTree();
  }
  /** A file from elsewhere (the search): its project, its folders opened, the file shown. */
  function openAt(root, path, opts = null) {
    if (root !== S.root) setRoot(root, true);
    if (opts?.folder) {
      // a folder: it and the ones above it unfolded, it selected and in view
      const parts = path.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        if (!S.open.has(d)) (S.open.add(d), S.dirs.has(d) || loadDir(d));
      }
      S.sel = path;
      S.reveal = true;
      showSide();
      return drawTree();
    }
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      if (!S.open.has(d)) (S.open.add(d), S.dirs.has(d) || loadDir(d));
    }
    S.sel = path;
    S.reveal = true;
    openFile(path);
    if (opts?.diff) showDiff(path, { key: opts.diff.key, task: opts.diff.task ?? null, title: atf.plans().find((p) => p.key === opts.diff.key)?.title ?? '' });
    else S.diff.delete(path), drawMain();
  }

  // ---- what the plans know about the files: changed by a task, a plan's document
  let marksT = null;
  async function loadMarks() {
    const root = S.root;
    const plans = atf.plans().filter((p) => p.root === root);
    const marks = new Map();
    const docs = new Map();
    for (const p of plans) {
      for (const d of p.st.docs || []) docs.set(d, [...(docs.get(d) || []), { key: p.key, title: p.title }]);
      try {
        const c = await atf.changes(p.key);
        for (const [task, v] of Object.entries(c?.tasks || {}))
          for (const set of v.sets) for (const f of set.files) if (f.project) marks.set(f.project, [...(marks.get(f.project) || []).filter((m) => !(m.key === p.key && m.task === task)), { key: p.key, task, title: p.title }]);
      } catch {}
    }
    if (root !== S.root) return;
    // drawn again only when they changed (a plan changes all the time; a redraw of the file
    // shown would move it)
    const sig = JSON.stringify([[...marks], [...docs]]);
    if (sig === marksSig) return;
    marksSig = sig;
    S.marks = marks;
    S.docs = docs;
    draw();
  }
  let marksSig = '';
  // folders holding changed files: a dot
  const changedUnder = (dir) => [...S.marks.keys()].some((p) => p.startsWith(dir + '/'));

  // ---- files
  /** Open a file in the focused pane (a tab of its own there, shown). */
  async function openFile(path) {
    const p = cur();
    if (!p.tabs.includes(path)) p.tabs.push(path);
    p.tab = path;
    keep();
    await loadFile(path);
  }
  /** Read a file (if not read yet), then draw. */
  async function loadFile(path) {
    if (!S.files.has(path)) {
      S.files.set(path, 'loading');
      drawMain();
      try {
        const f = await readFile(path);
        S.files.set(path, f);
        if (/\.(md|markdown)$/i.test(path) && !S.mode.has(path)) S.mode.set(path, 'rendered');
      } catch (e) {
        S.files.set(path, { error: e.message });
      }
    }
    draw();
  }
  /** Close a file's tab in a pane (the focused one); its last tab closes the pane (not the last pane). */
  function closeTab(path, id = S.L.focus) {
    const p = S.L.panes[id];
    if (!p) return;
    p.tabs = p.tabs.filter((t) => t !== path);
    if (p.tab === path) p.tab = p.tabs.at(-1) ?? null;
    if (!p.tabs.length) Px.closePane(S.L, id);
    keep();
    drawMain();
  }

  // ---- panes: split, close, zoom, move between them (the prefix's keys, the buttons on a pane's tabs)
  function focusPane(id, { focusView = false } = {}) {
    if (!S.L.panes[id]) return;
    if (S.L.focus !== id) {
      S.L.focus = id;
      keep();
      for (const [pid, b] of paneEls) b.classList.toggle('on', pid === id && paneEls.size > 1);
      drawTree(); // (the tree marks the focused pane's file)
    }
    if (focusView) paneEls.get(id)?.querySelector('.fx-body')?.focus({ preventScroll: true });
  }
  function splitPane(where, id = S.L.focus) {
    const nid = Px.split(S.L, id, where);
    if (!nid) return atf.toast(`Files: ${Px.MAX_PANES} panes at most`, true);
    keep();
    drawMain();
    focusPane(nid, { focusView: true });
  }
  function closePaneAt(id = S.L.focus) {
    if (!Px.closePane(S.L, id)) return atf.toast('Files: the last pane stays (close its tabs instead)');
    keep();
    drawMain();
    focusPane(S.L.focus, { focusView: true });
  }
  function zoomPane(id = S.L.focus) {
    if (Px.paneIds(S.L.root).length < 2) return;
    S.L.zoom = S.L.zoom === id ? null : id;
    S.L.focus = id;
    keep();
    drawMain();
    focusPane(id, { focusView: true });
  }
  function movePane(dir) {
    if (S.L.zoom) S.L.zoom = null; // (as in Shells: moving leaves the zoom)
    const to = Px.neighbour(S.L, S.L.focus, dir);
    if (!to) return drawMain();
    focusPane(to, { focusView: true });
    drawMain();
  }

  // ---- drawing
  function draw() {
    drawSide();
    drawMain();
  }
  // the side: the project, the search field, the tree; made once (the tree keeps its focus)
  // the project: a dropdown of two lines a project (its open plans' titles, else its name;
  // its folder, cut, in full in the tooltip)
  const pick = el('div', { class: 'fx-pick' });
  const pickBtn = el('button', { class: 'fx-field fx-pickbtn', 'aria-haspopup': 'listbox' });
  const pickList = el('div', { class: 'fx-picklist', role: 'listbox', hidden: '' });
  pick.append(pickBtn, pickList);
  const planTitles = (root) => {
    // its active plans' titles; without one, the paused ones'
    const ps = atf.plans().filter((p) => p.root === root);
    const act = ps.filter((p) => !paused(p));
    return (act.length ? act : ps).map((p) => p.title);
  };
  const tipOf = (pr) => {
    const t = planTitles(pr.root);
    return `${pr.dir}\nproject ${pr.name}${t.length ? `\nplans: ${t.join(', ')}` : ''}`;
  };
  // other places (folders outside projects, where the setting allows): home, the recent ones
  // the two modes: Projects (the plans' projects) and Folders (any folder: where the setting
  // allows it; it starts in the start folder, then where it was left)
  const places = { browse: false, home: null, start: null };
  atf.fetch('places').then(
    (r) => {
      Object.assign(places, r);
      if (!places.browse && isFolder(S.root)) setMode('projects');
      drawSide();
    },
    () => {},
  );
  /** What the dropdown offers (Projects): those with an active plan, the one shown, with the switch all; active ones first. */
  function options() {
    const act = activeRoots();
    const held = new Set(atf.plans().filter(paused).map((p) => p.root));
    const on = new Set(offered().map((p) => p.root));
    return projects()
      .filter((pr) => on.has(pr.root) || pr.root === S.root)
      .sort((a, b) => act.has(b.root) - act.has(a.root))
      .map((pr) => ({ key: pr.root, l1: planTitles(pr.root).join(', ') || pr.name, l2: pr.dir, tip: tipOf(pr), state: act.has(pr.root) ? '' : held.has(pr.root) ? 'paused' : 'no open plan' }));
  }
  /** Projects or Folders: each comes back to where it was left. */
  function setMode(mode) {
    if (mode === 'folders') {
      if (isFolder(S.root)) return drawSide();
      const last = localStorage.getItem('atf.files.folder');
      setRoot(`dir:${last || places.start || places.home || '/'}`);
    } else {
      if (!isFolder(S.root)) return drawSide();
      const last = localStorage.getItem('atf.files.root');
      setRoot(last && !isFolder(last) && projects().some((p) => p.root === last) ? last : firstProject());
    }
  }
  const optLines = (o) => [el('span', { class: 'l1' }, o.state ? el('span', { class: 'tag' }, o.state) : '', o.l1), el('span', { class: 'l2' }, `\u200e${o.l2}\u200e`)];
  let pickAt = -1;
  const openPick = (on = pickList.hidden) => {
    pickList.hidden = !on;
    pickBtn.setAttribute('aria-expanded', String(on));
    if (on) {
      pickAt = Math.max(0, options().findIndex((o) => o.key === S.root));
      drawPickList();
      setTimeout(() => addEventListener('pointerdown', away, { once: true }), 0);
    }
  };
  /** Browse a folder (typed, or picked): it must be there. */
  async function goFolder(dir) {
    dir = String(dir || '').trim();
    if (!dir) return;
    try {
      const r = await atf.fetch(`tree?folder=${encodeURIComponent(dir)}&dir=`);
      if (r.error) throw new Error(r.error);
    } catch (e) {
      return atf.toast(`${dir}: ${e.message}`, true);
    }
    openPick(false);
    setRoot(`dir:${dir.replace(/^~(?=\/|$)/, places.home || '~').replace(/(.)\/$/, '$1')}`);
  }
  const modes = el('div', { class: 'fx-modes', role: 'tablist' });
  function drawModes() {
    modes.hidden = !places.browse;
    const btn = (m, label, tip) => el('button', { role: 'tab', 'aria-selected': String((m === 'folders') === isFolder(S.root)), title: tip, onclick: () => setMode(m) }, label);
    modes.replaceChildren(btn('projects', 'Projects', 'the plans’ projects: what tasks changed, diffs, the coordinator'), btn('folders', 'Folders', 'any folder: starts in your start folder (Settings › Workspace: Files), then where you left it'));
  }
  const away = (e) => (pick.contains(e.target) ? addEventListener('pointerdown', away, { once: true }) : openPick(false));
  function drawPickList() {
    const os = options();
    pickList.replaceChildren(...os.map((o, i) => el('div', { class: `fx-opt${o.key === S.root ? ' cur' : ''}${i === pickAt ? ' at' : ''}`, role: 'option', title: o.tip, onclick: () => (openPick(false), setRoot(o.key), pickBtn.focus()) }, optLines(o))));
    // the switch: the projects without an active plan too
    const act = activeRoots();
    const n = projects().filter((p) => !act.has(p.root)).length;
    if (n) pickList.append(el('button', { class: 'fx-ignbtn fx-inactive', 'aria-pressed': String(withInactive), title: 'also the projects whose plans are all paused or closed (a)', onclick: toggleInactive }, `paused and closed (${n})`));
    pickList.querySelector('.at')?.scrollIntoView({ block: 'nearest' });
  }
  function toggleInactive() {
    const at = options()[pickAt]?.key;
    withInactive = !withInactive;
    localStorage.setItem('atf.files.inactive', withInactive ? '1' : '');
    pickAt = Math.max(0, options().findIndex((o) => o.key === at));
    drawPickList();
    pickBtn.focus(); // (the list's keys)
  }
  pickBtn.addEventListener('click', () => openPick());
  pickBtn.addEventListener('keydown', (e) => {
    const ps = options().map((o) => ({ root: o.key }));
    if (pickList.hidden) {
      if (['ArrowDown', 'Enter', ' '].includes(e.key)) e.preventDefault(), e.stopPropagation(), openPick(true);
      return;
    }
    e.stopPropagation();
    if (e.key === 'ArrowDown' || e.key === 'j') e.preventDefault(), (pickAt = Math.min(ps.length - 1, pickAt + 1)), drawPickList();
    else if (e.key === 'ArrowUp' || e.key === 'k') e.preventDefault(), (pickAt = Math.max(0, pickAt - 1)), drawPickList();
    else if (e.key === 'Enter' || e.key === ' ') e.preventDefault(), openPick(false), ps[pickAt] && setRoot(ps[pickAt].root);
    else if (e.key === 'a') e.preventDefault(), toggleInactive();
    else if (e.key === 'Escape' || e.key === 'Tab') openPick(false);
  });
  const filterEl = el('input', { class: 'fx-field', placeholder: 'find a file or folder…  (↓↑ ⏎ · name/: folders)', spellcheck: 'false' });
  // the search in what git ignores too (node_modules, build output): a switch, kept in this browser
  const ignBtn = el('button', { class: 'fx-ignbtn', title: 'also search what git ignores (node_modules, build output, …)' }, 'ignored');
  const setIgn = (on) => {
    S.withIgnored = on;
    ignBtn.setAttribute('aria-pressed', String(on));
    localStorage.setItem('atf.files.ignored', on ? '1' : '');
  };
  setIgn(localStorage.getItem('atf.files.ignored') === '1');
  ignBtn.addEventListener('click', () => (setIgn(!S.withIgnored), (S.folded = new Set()), drawTree(), filterEl.focus()));
  // hidden files and folders (a name starting with a dot): shown, or not (in the tree and the search), kept in this browser
  const dotBtn = el('button', { class: 'fx-ignbtn', title: 'show hidden files and folders (names starting with a dot)' }, '.hidden');
  const setDot = (on) => {
    S.withHidden = on;
    dotBtn.setAttribute('aria-pressed', String(on));
    localStorage.setItem('atf.files.hidden', on ? '' : 'off');
  };
  setDot(localStorage.getItem('atf.files.hidden') !== 'off');
  dotBtn.addEventListener('click', () => (setDot(!S.withHidden), drawTree(), tree.focus()));
  const tree = el('div', { class: 'fx-tree', tabindex: '0', title: '↑↓ / j k  move · → l unfold · ← h fold, up · ⏎ o open · / find' });
  const upBtn = el('button', { class: 'fx-upbtn', title: 'upload files from this computer into the selected folder (or drop them on a folder)', onclick: () => pickUpload(targetDir()) }, '⤒ Upload files…');
  const crumb = el('div', { class: 'fx-crumb', hidden: '' });
  side.append(el('div', { class: 'fx-top' }, modes, pick, crumb, el('div', { class: 'fx-findrow' }, filterEl, ignBtn, dotBtn), upBtn), tree);
  /** A folder place: its path, each part a way up; inside a project, a way to it as a project. */
  function drawCrumb() {
    if (!isFolder(S.root)) return (crumb.hidden = true);
    crumb.hidden = false;
    const dir = folderOf(S.root);
    const parts = dir.split('/').filter(Boolean);
    const proj = projects().find((p) => dir === p.dir || dir.startsWith(`${p.dir}/`));
    // ✎: the path as text, to type another (⏎ goes, esc back)
    const typeIt = () => {
      const f = el('input', { class: 'fx-field fx-typed', value: dir, spellcheck: 'false' });
      f.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') goFolder(f.value);
        else if (e.key === 'Escape') drawCrumb();
      });
      f.addEventListener('blur', () => setTimeout(() => crumb.contains(f) && drawCrumb(), 150));
      crumb.replaceChildren(f);
      f.focus();
      f.select();
    };
    crumb.replaceChildren(
      el('a', { title: '/', onclick: () => setRoot('dir:/') }, '/'),
      ...parts.flatMap((x, i) => [i ? el('span', { class: 'sep' }, '›') : '', i === parts.length - 1 ? el('b', {}, x) : el('a', { title: `/${parts.slice(0, i + 1).join('/')}`, onclick: () => setRoot(`dir:/${parts.slice(0, i + 1).join('/')}`) }, x)]),
      el('button', { class: 'fx-edit', title: 'type a folder (⏎ goes, esc back)', onclick: typeIt }, '✎'),
      proj ? el('a', { class: 'asproj', title: `${proj.dir}: with its tasks' marks, diffs, the coordinator`, onclick: () => (setMode('projects'), setRoot(proj.root)) }, 'open as project') : '',
    );
  }
  // the explorer's width: dragged at its right edge (kept, this browser); a double-click: back to the default
  const setWidth = (w) => {
    if (w) host.querySelector('.fx').style.setProperty('--fx-side', `${w}px`);
    else host.querySelector('.fx').style.removeProperty('--fx-side');
  };
  const grip = el('div', { class: 'fx-grip', title: 'drag to resize · double-click: back to the default' });
  side.append(grip);
  setWidth(Number(layoutGet('width')) || null);
  grip.addEventListener('dblclick', () => (setWidth(null), localStorage.removeItem(LAYOUT('width'))));
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const left = side.getBoundingClientRect().left;
    const max = () => Math.max(180, host.clientWidth - 240); // the file keeps 240px
    const move = (ev) => setWidth(Math.round(Math.min(max(), Math.max(160, ev.clientX - left))));
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      document.body.classList.remove('fx-resizing');
      const w = parseInt(host.querySelector('.fx').style.getPropertyValue('--fx-side'));
      if (w) localStorage.setItem(LAYOUT('width'), String(w));
    };
    document.body.classList.add('fx-resizing');
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
  filterEl.addEventListener('input', () => ((S.filter = filterEl.value), (S.sel = null), (S.follow = true), (S.folded = new Set()), drawTree()));
  // in the search field: ↓ ↑ (ctrl+n / ctrl+p) move through the hits, typing goes on; ⏎ opens
  // the selected one (a folder: shows it in the tree); tab into the tree (j k there)
  const hitRows = () => S.view.filter((r) => r.path && r.hit);
  const stepHit = (d) => {
    const hs = hitRows();
    if (!hs.length) return;
    const i = hs.findIndex((r) => r.path === S.sel);
    select(hs[Math.max(0, Math.min(hs.length - 1, i < 0 ? 0 : i + d))].path);
  };
  filterEl.addEventListener('keydown', (e) => {
    const down = e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n');
    const up = e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p');
    if (S.filter && (down || up)) e.preventDefault(), e.stopPropagation(), stepHit(down ? 1 : -1);
    else if (e.key === 'ArrowDown') e.preventDefault(), tree.focus(), S.sel || select(firstRow()?.path);
    else if (e.key === 'Tab' && !e.shiftKey && S.filter) e.preventDefault(), tree.focus(), S.sel || select(hitRows()[0]?.path);
    else if (e.key === 'Enter') e.preventDefault(), openSelected();
    // Esc leaves the search: its text cleared (if any), back to the tree
    else if (e.key === 'Escape') e.preventDefault(), e.stopPropagation(), S.filter ? clearFilter() : (tree.focus(), S.sel ? select(S.sel) : select(firstRow()?.path));
  });
  function drawSide() {
    const ps = projects();
    const cur = options().find((o) => o.key === S.root);
    pickBtn.replaceChildren(...(cur ? optLines(cur) : [el('span', { class: 'l1' }, ps.length ? 'pick a project' : 'no projects')]), el('span', { class: 'chev' }, '▾'));
    pickBtn.title = cur ? cur.tip : '';
    pick.hidden = isFolder(S.root); // Folders: the path instead
    drawModes();
    drawCrumb();
    if (!pickList.hidden) drawPickList();
    drawTree();
  }
  const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const firstRow = () => S.view.find((r) => r.path && (S.filter ? !r.dir : true));
  /** Back to the tree: the folders on the way to what was selected are opened, it stays selected. */
  function clearFilter() {
    S.filter = '';
    filterEl.value = '';
    if (S.sel) {
      const parts = S.sel.split('/');
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        if (!S.open.has(d)) (S.open.add(d), S.dirs.has(d) || loadDir(d));
      }
      keep();
      S.reveal = true; // centred once its folders are there
    }
    drawTree();
    tree.focus();
  }
  /** ⏎ in the search field: the selected hit (else the first): a file opens, a folder shows in the tree. */
  function openSelected() {
    const r = S.view.find((x) => x.path === S.sel && x.hit) || S.view.find((x) => x.path && x.hit);
    if (!r) return;
    if (r.dir) return revealDir(r.path);
    select(r.path), openFile(r.path);
  }
  /** A folder found: the search ends, the folder shows in the tree, unfolded and selected. */
  function revealDir(path) {
    S.sel = path;
    if (!S.open.has(path)) (S.open.add(path), S.dirs.has(path) || loadDir(path));
    clearFilter();
  }

  /**
   * The tree's rows (S.view): the folders as opened; while searching, the matching files and
   * their folders (all open), the matched letters highlighted (as LazyVim's explorer).
   */
  function drawTree() {
    if (!S.root) return (S.view = []), tree.replaceChildren(el('p', { class: 'fx-meta' }, 'No project: open a plan, or create one.'));
    const q = S.filter.trim();
    if (q) {
      const root = S.root;
      if (!S.view.some((r) => r.filtered)) tree.replaceChildren(el('p', { class: 'fx-meta' }, 'finding…'));
      const withIgn = S.withIgnored;
      listOf(atf, root, withIgn).then(({ files, ignored }) => {
        if (S.filter.trim() !== q || S.root !== root || S.withIgnored !== withIgn) return;
        // files and folders whose name matches (a folder is a hit of its own: ⏎ shows it in the
        // tree); "name/": folders only
        const foldersOnly = q.endsWith('/') && q.replace(/\/+$/, '').length > 0;
        const qm = foldersOnly ? q.replace(/\/+$/, '') : q;
        const nodes = new Map(); // path -> {path, name, dir, hit, hl: matched letters of its name, ignored}
        const shown = S.withHidden ? files : files.filter((f) => !/(^|\/)\./.test(f));
        for (const { path, dir: isDirHit, pos } of findItems(candidates(shown, foldersOnly), qm, 300)) {
          const parts = path.split('/');
          const ign = !isDirHit && ignored.has(path);
          let off = 0;
          parts.forEach((name, i) => {
            const p = parts.slice(0, i + 1).join('/');
            const last = i === parts.length - 1;
            if (!nodes.has(p)) nodes.set(p, { path: p, name, dir: !last || isDirHit, hl: new Set(), ignored: true });
            if (last) nodes.get(p).hit = true;
            if (!ign) nodes.get(p).ignored = false; // a folder: dimmed when all found in it is ignored
            for (const j of pos) if (j >= off && j < off + name.length) nodes.get(p).hl.add(j - off);
            off += name.length + 1;
          });
        }
        const out = [];
        const walk = (dir, depth) => {
          const kids = [...nodes.values()].filter((n) => parentOf(n.path) === dir).sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
          for (const n of kids) {
            // a folder folded by hand (kept until the search changes): its hits counted on it
            const folded = n.dir && S.folded.has(n.path);
            const hits = folded ? [...nodes.values()].filter((x) => x.hit && x.path.startsWith(`${n.path}/`)).length : 0;
            out.push({ ...n, depth, open: n.dir && !folded, filtered: true, hits });
            if (n.dir && !folded) walk(n.path, depth + 1);
          }
        };
        walk('', 0);
        S.view = out;
        if (!out.some((r) => r.path === S.sel)) S.sel = out.find((r) => r.hit)?.path ?? null;
        render(out.length ? '' : foldersOnly ? 'No folder matches.' : 'Nothing matches.');
      });
      return;
    }
    const out = [];
    const walk = (dir, depth) => {
      const d = S.dirs.get(dir);
      if (d === 'loading' || !d) return out.push({ meta: 'loading…', depth });
      if (d.error) return out.push({ meta: d.error, err: true, depth });
      for (const e of d.entries) {
        if (!S.withHidden && e.name.startsWith('.')) continue;
        const open = e.dir && S.open.has(e.path);
        out.push({ path: e.path, name: e.name, dir: e.dir, ignored: e.ignored, ...(e.plan ? { plan: e.plan } : {}), depth, open });
        if (open) walk(e.path, depth + 1);
      }
      if (d.more) out.push({ meta: 'more files than shown', depth });
    };
    walk('', 0);
    S.view = out;
    render();
  }
  // no redraw between a press and its release: it would lose the click (atf.pressing)
  function later(fn) {
    return atf.pressing() ? (atf.afterPress(fn), true) : false;
  }
  var treeLater = ''; // (var: render may run before this line, at mount)
  function renderLater() {
    render(treeLater);
  }
  function render(empty = '') {
    if (later(renderLater)) return void (treeLater = empty);
    // a redraw (the refresh) keeps where you scrolled to; only what you did moves it: a new
    // search (its first match), Esc (the file found, centred); the keys scroll in select()
    const top = tree.scrollTop;
    tree.replaceChildren(...S.view.map(rowEl), empty ? el('p', { class: 'fx-meta' }, empty) : '');
    tree.scrollTop = top;
    const sel = tree.querySelector('.fx-row.sel');
    if (sel && S.reveal && !S.view.some((r) => r.meta === 'loading…')) (sel.scrollIntoView({ block: 'center' }), (S.reveal = false));
    else if (S.follow) (sel?.scrollIntoView({ block: 'nearest' }), (S.follow = false));
  }
  /**
   * Its icon (the symbol font the terminals use): a folder, open or closed; a file by its kind,
   * one quiet colour for all (files.css).
   */
  const ICONS = [
    [/\.(m?[jt]sx?|cjs)$/i, '\ue60c'], [/\.ts$/i, '\ue628'], [/\.json5?$/i, '\ue60b'], [/\.(md|markdown)$/i, '\ue609'],
    [/\.html?$/i, '\ue60e'], [/\.(s?css|less)$/i, '\ue614'], [/\.py$/i, '\ue606'], [/\.(java|kt|kts|groovy|gradle)$/i, '\ue738'],
    [/\.go$/i, '\ue627'], [/\.rs$/i, '\ue7a8'], [/\.(sh|bash|zsh|fish|ps1|bat|cmd)$/i, '\uf489'],
    [/\.(ya?ml|toml|ini|conf|cfg|properties|env)$/i, '\ue615'], [/(^|\/)(Dockerfile|Containerfile)$/i, '\uf308'], [/(^|\/)\.git(ignore|attributes|modules)$/i, '\ue702'],
    [/\.(png|jpe?g|gif|svg|webp|ico|bmp)$/i, '\uf1c5'], [/\.lock$|(^|\/)package-lock\.json$/i, '\uf023'], [/\.(txt|log|csv)$/i, '\uf15c'], [/\.(pdf)$/i, '\uf1c1'], [/\.(zip|tar|gz|tgz|jar)$/i, '\uf1c6'],
  ];
  const iconEl = (r) => el('span', { class: `ic${r.dir ? ' dir' : ''}`, 'aria-hidden': 'true' }, r.dir ? (r.open ? '\ue5fe' : '\ue5ff') : ICONS.find(([re]) => re.test(r.name))?.[1] ?? '\uf15b');
  /** A name, its matched letters marked. */
  function nameEl(name, hl) {
    if (!hl?.size) return el('span', { class: 'nm' }, name);
    const parts = [];
    let run = '';
    let inHl = false;
    [...name].forEach((c, i) => {
      if (hl.has(i) !== inHl) (run && parts.push(inHl ? el('mark', {}, run) : run), (run = ''), (inHl = hl.has(i)));
      run += c;
    });
    if (run) parts.push(inHl ? el('mark', {}, run) : run);
    return el('span', { class: 'nm' }, parts);
  }
  function rowEl(r) {
    const pad = (n) => `padding-left:${n + r.depth * 14}px`;
    if (r.meta) return el('div', { class: `fx-meta${r.err ? ' err' : ''}`, style: pad(12) }, r.meta);
    const sel = r.path === S.sel ? ' sel' : '';
    if (r.dir)
      return el(
        'div',
        { class: `fx-row dir${r.ignored ? ' ign' : ''}${sel}`, style: pad(8), title: r.path, 'data-path': r.path, onclick: () => (select(r.path), r.filtered && r.hit ? revealDir(r.path) : fold(r)) },
        el('span', { class: 'tw' }, r.open ? '▾' : '▸'),
        iconEl(r),
        nameEl(r.name, r.hl),
        r.hits ? el('span', { class: 'hits', title: `${r.hits} file${r.hits === 1 ? '' : 's'} found in here` }, String(r.hits)) : '',
        changedUnder(r.path) ? el('span', { class: 'dot', title: 'tasks changed files in here' }) : '',
        el('button', { class: 'sh', title: `copy the full path of ${r.path} (y)`, onclick: (ev) => (ev.stopPropagation(), copyPath(r.path)) }, '⧉'),
        el('button', { class: 'sh', title: `upload files into ${r.path}`, onclick: (ev) => (ev.stopPropagation(), pickUpload(r.path)) }, '⤒'),
        el('button', { class: 'sh', title: `a shell in ${r.path}`, onclick: (ev) => (ev.stopPropagation(), shellIn(r.path)) }, '>_'),
        // a plan's documents folder itself stays (what is in it can go)
        r.plan ? '' : el('button', { class: 'sh del', title: `delete the folder ${r.path} and what is in it (Delete; asks first)`, onclick: (ev) => (ev.stopPropagation(), deleteFile(r.path)) }, '🗑'),
      );
    const marks = S.marks.get(r.path) || [];
    const doc = S.docs.get(r.path);
    return el(
      'div',
      { class: `fx-row file${r.ignored ? ' ign' : ''}${curTab() === r.path ? ' on' : ''}${sel}`, style: pad(24), title: `${r.path} · drag it onto the desktop or a folder to save it there`, 'data-path': r.path, draggable: 'true', ondragstart: (e) => dragOut(e, r.path), onclick: () => (select(r.path), openFile(r.path)) },
      iconEl(r),
      nameEl(r.name, r.hl),
      doc ? el('span', { class: 'tag doc', title: `a document of ${doc.map((x) => x.title).join(', ')}` }, 'doc') : '',
      marks.slice(0, 3).map((m) => el('span', { class: 'tag task', title: `${m.task} of ${m.title} changed it` }, m.task)),
      el('button', { class: 'sh', title: `copy the full path of ${r.path} (y)`, onclick: (ev) => (ev.stopPropagation(), copyPath(r.path)) }, '⧉'),
      el('button', { class: 'sh', title: `download ${r.path}`, onclick: (ev) => (ev.stopPropagation(), download(r.path)) }, '⤓'),
      el('button', { class: 'sh del', title: `delete ${r.path} (Delete)`, onclick: (ev) => (ev.stopPropagation(), deleteFile(r.path)) }, '🗑'),
    );
  }
  // ---- download, upload (a button, a folder's ⤒, files dropped from this computer)
  const enc = encodeURIComponent;
  function download(path) {
    const a = el('a', { href: `/api/ws/files/download?${placeQ(S.root)}&path=${enc(path)}`, download: path.split('/').pop() });
    document.body.append(a);
    a.click();
    a.remove();
  }
  /**
   * Dragged out of the page onto the desktop or a folder (Chrome, Edge): DownloadURL makes the
   * browser download it there, under its name (the sign-in goes along). One file a drag.
   */
  function dragOut(e, path, from = null) {
    const name = path.split('/').pop();
    const url = `${location.origin}/api/ws/files/download?${placeQ(S.root)}&path=${enc(path)}`;
    e.dataTransfer.setData('DownloadURL', `application/octet-stream:${name}:${url}`);
    e.dataTransfer.setData('text/plain', path); // elsewhere (a text field): its path
    // onto a pane: opened there (from a tab: moved there)
    e.dataTransfer.setData(FILE_T, path);
    e.dataTransfer.effectAllowed = from ? 'copyMove' : 'copy';
    dragging = { path, from };
    main.classList.add('dragging');
  }
  // ---- a file dragged onto a pane (a tab: moved; a row of the tree, the file's name: opened
  // there): onto its tabs (before the one under it), its middle (at the end of its tabs), an
  // edge (a new pane on that side, the file in it), as in Shells
  const FILE_T = 'text/x-atf-file';
  let dragging = null; // {path, from: the pane of the tab dragged | null}
  function endDrag() {
    dragging = null;
    main.classList.remove('dragging');
    for (const d of main.querySelectorAll('.fx-drop')) d.remove();
    for (const t of main.querySelectorAll('.fx-tab.drop')) t.classList.remove('drop');
  }
  addEventListener('dragend', endDrag, true);
  addEventListener('drop', () => setTimeout(endDrag), false);
  /** Where over pane `b` the pointer is: an edge (a quarter of it) or the middle. */
  function zoneOf(b, e) {
    const r = b.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    const [side, near] = Object.entries({ left: x, right: 1 - x, up: y, down: 1 - y }).sort((a, c) => a[1] - c[1])[0];
    return near < 0.25 ? side : 'middle';
  }
  function dropTarget(b, id) {
    const clear = () => {
      b.querySelector(':scope > .fx-drop')?.remove();
      for (const t of b.querySelectorAll('.fx-tab.drop')) t.classList.remove('drop');
    };
    const where = (e) => {
      if (e.target.closest?.('.fx-tabs')) {
        const t = e.target.closest('.fx-tab');
        return { where: 'tabs', before: t?.dataset.path ?? null, tabEl: t };
      }
      const z = zoneOf(b, e);
      return { where: z === 'middle' ? 'tabs' : z, before: null };
    };
    const ours = (e) => dragging && e.dataTransfer.types.includes(FILE_T);
    b.addEventListener('dragover', (e) => {
      if (!ours(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = dragging.from ? 'move' : 'copy';
      clear();
      const w = where(e);
      if (w.tabEl) return w.tabEl.classList.add('drop');
      const m = el('div', { class: 'fx-drop' });
      m.dataset.zone = w.where === 'tabs' ? 'middle' : w.where;
      b.append(m);
    });
    b.addEventListener('dragleave', (e) => !b.contains(e.relatedTarget) && clear());
    b.addEventListener('drop', (e) => {
      if (!ours(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const w = where(e);
      const src = dragging;
      endDrag();
      const at = Px.moveTab(S.L, src.path, src.from, id, w.where, w.before);
      if (!at) return;
      keep();
      loadFile(src.path).then(() => focusPane(at, { focusView: true }));
    });
  }
  /**
   * Delete a file or a folder of the project, after asking: what it holds (a folder: how many
   * files), what git can bring back, a task working on it.
   */
  async function deleteFile(path) {
    if (!S.root || !path) return;
    let info;
    try {
      info = await atf.fetch('delete', { ...placeB(S.root), path, dry: true });
    } catch (e) {
      return atf.toast(`${path}: ${e.message}`, true);
    }
    const under = (p) => p === path || p.startsWith(`${path}/`);
    const working = [...S.marks.keys()].filter(under).flatMap((p) => busy(p));
    const warn = working.length ? `\n\n${[...new Set(working.map((m) => m.task))].join(', ')} in progress changed ${info.dir ? 'files in it' : 'it'}: an agent may be working on ${info.dir ? 'them' : 'it'}.` : '';
    const what = info.dir ? `the folder ${path} and the ${info.files} file${info.files === 1 ? '' : 's'} in it` : path;
    const back = info.dir ? (info.tracked ? ` (${info.tracked} of them tracked by git: git restore brings those back, not the others)` : ' (none of them tracked by git)') : info.tracked ? ' (git tracks it: git restore brings it back)' : '';
    if (!confirm(`Delete ${what}?\n\nThis cannot be undone here${back}.${warn}`)) return;
    try {
      const r = await atf.fetch('delete', { ...placeB(S.root), path });
      atf.toast(`deleted ${r.path}${r.dir ? ` (${r.files} file${r.files === 1 ? '' : 's'})` : ''}${r.tracked ? ' (git restore brings back what git tracked)' : ''}`);
    } catch (e) {
      return atf.toast(`${path}: ${e.message}`, true);
    }
    for (const [id, p] of Object.entries(S.L.panes)) for (const t of p.tabs.filter(under)) closeTab(t, id);
    for (const m of [S.files, S.diff]) for (const k of [...m.keys()]) if (under(k)) m.delete(k);
    for (const k of [...S.open]) if (under(k)) S.open.delete(k);
    for (const k of [...S.dirs.keys()]) if (k && under(k)) S.dirs.delete(k);
    const dir = parentOf(path);
    const rows = S.view.filter((x) => x.path && !x.dir);
    const i = rows.findIndex((x) => x.path === path);
    S.sel = rows[i + 1]?.path ?? rows[i - 1]?.path ?? (dir || null);
    S.dirs.delete(dir);
    await loadDir(dir);
  }
  /** Where an upload goes without a target: the selected folder, else the selected file's, else the top. */
  function targetDir() {
    const r = S.view.find((x) => x.path === S.sel);
    return r ? (r.dir ? r.path : parentOf(r.path)) : '';
  }
  function pickUpload(dir) {
    if (!S.root) return atf.toast('no project', true);
    const input = el('input', { type: 'file', multiple: '' });
    input.addEventListener('change', () => upload([...input.files], dir));
    input.click();
  }
  const b64 = (buf) => {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  /** Files into a folder of the project; an existing one replaced only when confirmed. */
  async function upload(files, dir) {
    if (!files.length || !S.root) return;
    const root = S.root;
    let done = 0;
    let last = null;
    for (const f of files) {
      if (f.size > 50 << 20) {
        atf.toast(`${f.name}: larger than 50 MB, not uploaded`, true);
        continue;
      }
      try {
        const data = b64(await f.arrayBuffer());
        const send = (replace) => atf.fetch('upload', { ...placeB(root), dir, name: f.name, data, replace });
        let r = await send(false);
        if (r.exists) {
          if (!confirm(`${r.path} exists. Replace it with the uploaded ${f.name}?`)) continue;
          r = await send(true);
        }
        if (r.ok) (done++, (last = r.path));
      } catch (e) {
        atf.toast(`${f.name}: ${e.message}`, true);
      }
    }
    if (!done) return;
    atf.toast(`uploaded ${done === 1 ? last : `${done} files`} into ${dir || 'the project'}`);
    if (S.root !== root) return;
    // the folder again, open, the (last) file selected
    for (let i = 0, parts = dir ? dir.split('/') : []; i <= parts.length; i++) S.open.add(parts.slice(0, i).join('/'));
    S.dirs.delete(dir);
    S.sel = last;
    S.reveal = true;
    await loadDir(dir);
    if (S.files.has(last)) S.files.delete(last), shownPaths().has(last) && loadFile(last);
  }
  // dropped from this computer: onto a folder (into it), a file (its folder), the tree's empty
  // part (the top), the open file (its folder); the target marked while dragging
  const isFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const dropDir = (e) => {
    const row = e.target.closest?.('.fx-row');
    if (row) return row.classList.contains('dir') ? row.dataset.path : parentOf(row.dataset.path);
    const shown = S.L.panes[e.target.closest?.('.fx-pane')?.dataset.pane]?.tab;
    if (main.contains(e.target) && shown) return parentOf(shown);
    return '';
  };
  const mark = (dir) => {
    for (const x of host.querySelectorAll('.drop')) x.classList.remove('drop');
    if (dir == null) return;
    const row = dir ? tree.querySelector(`.fx-row.dir[data-path="${CSS.escape(dir)}"]`) : null;
    (row || tree).classList.add('drop');
  };
  host.addEventListener('dragover', (e) => {
    if (!isFiles(e) || !S.root) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    mark(dropDir(e));
  });
  host.addEventListener('dragleave', (e) => !host.contains(e.relatedTarget) && mark(null));
  host.addEventListener('drop', (e) => {
    if (!isFiles(e) || !S.root) return;
    e.preventDefault();
    const dir = dropDir(e);
    mark(null);
    // folders dropped: not uploaded (the browser tells them apart by their entries)
    const items = [...(e.dataTransfer.items || [])].filter((it) => it.kind === 'file');
    const files = items.length ? items.filter((it) => !it.webkitGetAsEntry?.()?.isDirectory).map((it) => it.getAsFile()).filter(Boolean) : [...e.dataTransfer.files];
    if (items.length && files.length < items.length) atf.toast('folders are not uploaded: only files', true);
    upload(files, dir);
  });

  /** Fold / unfold a folder: in the tree, or in the search's results (kept until the search changes). */
  function fold(r) {
    if (!r.filtered) return toggle(r.path);
    S.folded.has(r.path) ? S.folded.delete(r.path) : S.folded.add(r.path);
    drawTree();
  }
  /** The selected row (keyboard), marked in place (no redraw). */
  function select(path) {
    if (!path) return;
    S.sel = path;
    for (const x of tree.querySelectorAll('.fx-row')) x.classList.toggle('sel', x.dataset.path === path);
    tree.querySelector('.fx-row.sel')?.scrollIntoView({ block: 'nearest' });
  }
  // the keys, while the tree has the focus (they do not reach the cockpit's)
  tree.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const rows = S.view.filter((r) => r.path);
    const i = rows.findIndex((r) => r.path === S.sel);
    const r = rows[i];
    const go = (k) => rows[Math.max(0, Math.min(rows.length - 1, k))] && select(rows[Math.max(0, Math.min(rows.length - 1, k))].path);
    switch (e.key) {
      case 'ArrowDown':
      case 'j':
        go(i < 0 ? 0 : i + 1);
        break;
      case 'ArrowUp':
      case 'k':
        if (i <= 0 && S.filter) filterEl.focus();
        else go(i - 1);
        break;
      case 'ArrowRight':
      case 'l':
        if (r?.dir) r.open ? go(i + 1) : fold(r);
        break;
      case 'ArrowLeft':
      case 'h':
        if (r?.dir && r.open) fold(r);
        else if (r && parentOf(r.path)) select(parentOf(r.path));
        break;
      case 'Enter':
      case 'o':
        if (r) r.dir ? (r.filtered && r.hit ? revealDir(r.path) : fold(r)) : openFile(r.path);
        break;
      case 'y':
        if (r?.path) copyPath(r.path);
        break;
      case 'Delete':
        if (r?.path) deleteFile(r.path);
        break;
      case '/':
        filterEl.focus();
        filterEl.select();
        break;
      case 'Escape':
        if (!S.filter) return;
        clearFilter();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  });

  /**
   * The line cursor in the source view: a highlighted line over the code (the line numbers
   * too), moved with ↑ ↓ / j k, Page Up / Down, Home / End, or a click. Where it is shows in the
   * header and is kept per file (S.cursor).
   */
  function cursorOn(view, code, path, count, posEl) {
    if (!code || !count) {
      if (posEl) posEl.textContent = S.mode.get(path) === 'rendered' ? 'the line cursor: in Source' : '';
      return;
    }
    const src = code.querySelector('pre.src');
    const bar = el('div', { class: 'fx-cursor' });
    code.style.position = 'relative';
    code.prepend(bar);
    const lh = () => parseFloat(getComputedStyle(src).lineHeight) || 18;
    const top0 = () => src.offsetTop + (parseFloat(getComputedStyle(src).paddingTop) || 0);
    const place = (line, scroll = true, extend = false) => {
      line = Math.max(1, Math.min(count, line));
      if (extend && !S.anchor.has(path)) S.anchor.set(path, S.cursor.get(path) || 1);
      if (!extend) S.anchor.delete(path);
      S.cursor.set(path, line);
      const [a, b] = lineRange(path);
      bar.style.top = `${top0() + (a - 1) * lh()}px`;
      bar.style.height = `${(b - a + 1) * lh()}px`;
      if (posEl) posEl.textContent = a === b ? `Ln ${line} / ${count}` : `Ln ${a}–${b} (${b - a + 1} lines) / ${count}`;
      if (scroll) {
        const y = top0() + (line - 1) * lh();
        if (y < view.scrollTop + lh()) view.scrollTop = Math.max(0, y - lh() * 2);
        else if (y + lh() * 2 > view.scrollTop + view.clientHeight) view.scrollTop = y - view.clientHeight + lh() * 3;
      }
      keep();
    };
    requestAnimationFrame(() => place(S.cursor.get(path) || 1, !!S.cursor.get(path), S.anchor.has(path)));
    code.addEventListener('click', (e) => {
      if (!getSelection().isCollapsed && !e.shiftKey) return; // a selection made: it is the marker
      const y = e.clientY - code.getBoundingClientRect().top - top0();
      if (e.shiftKey) getSelection().removeAllRanges();
      place(Math.floor(y / lh()) + 1, false, e.shiftKey);
    });
    let gTimer = null;
    view.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const cur = S.cursor.get(path) || 1;
      const page = Math.max(1, Math.floor(view.clientHeight / lh()) - 2);
      if (e.key === 'a') return e.preventDefault(), e.stopPropagation(), ask(path);
      if (e.key === 'E') return e.preventDefault(), e.stopPropagation(), editFile(path);
      if (e.key === 'g') {
        e.preventDefault();
        e.stopPropagation();
        // gg: the first line; g alone (no second within 400 ms): the coordinator, as everywhere
        if (gTimer) (clearTimeout(gTimer), (gTimer = null), place(1));
        else gTimer = setTimeout(() => ((gTimer = null), atf.goCoordinator()), 400);
        return;
      }
      if (e.key === 'Escape' && S.anchor.has(path)) return e.preventDefault(), e.stopPropagation(), place(cur, false);
      // J K, shift+↓ ↑: a range of lines (from where the cursor was)
      const ext = { J: cur + 1, K: cur - 1 }[e.key] ?? (e.shiftKey ? { ArrowDown: cur + 1, ArrowUp: cur - 1 }[e.key] : undefined);
      if (ext != null) return e.preventDefault(), e.stopPropagation(), place(ext, true, true);
      const to = { ArrowDown: cur + 1, j: cur + 1, ArrowUp: cur - 1, k: cur - 1, PageDown: cur + page, PageUp: cur - page, Home: 1, End: count, G: count }[e.key];
      if (to == null) return;
      e.preventDefault();
      e.stopPropagation();
      place(to);
    });
  }
  /** The lines marked in the source view: [first, last] (one line: the cursor's). */
  function lineRange(path) {
    const c = S.cursor.get(path) || 1;
    const a = S.anchor.get(path) ?? c;
    return [Math.min(a, c), Math.max(a, c)];
  }

  // the blocks of rendered Markdown the cursor moves over: headings, paragraphs, items, code, rows
  const BLOCKS = 'h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,tr';
  const blocksOf = (body) => [...body.querySelectorAll(BLOCKS)].filter((x) => !x.querySelector(BLOCKS) || (x.tagName === 'LI' && [...x.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())));
  /**
   * The cursor in rendered Markdown: a block (a paragraph, a heading, an item …) marked, moved
   * with j k / ↓ ↑, gg G, a click; J K, shift+click: a range of blocks. Ask (a) tells the
   * coordinator its text and its section.
   */
  function blockCursor(view, body, path, posEl) {
    const bs = blocksOf(body);
    if (!bs.length) return;
    const range = () => {
      const c = S.block.get(path) ?? 0;
      const a = S.banchor.get(path) ?? c;
      return [Math.min(a, c), Math.max(a, c)];
    };
    const place = (i, scroll = true, extend = false) => {
      i = Math.max(0, Math.min(bs.length - 1, i));
      if (extend && !S.banchor.has(path)) S.banchor.set(path, S.block.get(path) ?? 0);
      if (!extend) S.banchor.delete(path);
      S.block.set(path, i);
      const [a, b] = range();
      bs.forEach((x, j) => x.classList.toggle('fx-bcur', j >= a && j <= b));
      if (posEl) posEl.textContent = `${chapter(body, bs[a]) || 'the start'}${a === b ? '' : ` · ${b - a + 1} blocks`}`;
      if (scroll) bs[i].scrollIntoView({ block: 'nearest' });
    };
    requestAnimationFrame(() => place(S.block.get(path) ?? 0, S.block.has(path), S.banchor.has(path)));
    body.addEventListener('click', (e) => {
      if (!getSelection().isCollapsed && !e.shiftKey) return;
      const b = e.target.closest?.(BLOCKS);
      let i = bs.indexOf(b);
      for (let x = b; i < 0 && x && x !== body; x = x.parentElement) i = bs.indexOf(x);
      if (i < 0) i = bs.findIndex((x) => b?.contains(x));
      if (i < 0) return;
      if (e.shiftKey) getSelection().removeAllRanges();
      place(i, false, e.shiftKey);
    });
    let gTimer = null;
    view.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const cur = S.block.get(path) ?? 0;
      if (e.key === 'a') return e.preventDefault(), e.stopPropagation(), ask(path);
      if (e.key === 'E') return e.preventDefault(), e.stopPropagation(), editFile(path);
      if (e.key === 'g') {
        e.preventDefault();
        e.stopPropagation();
        if (gTimer) (clearTimeout(gTimer), (gTimer = null), place(0));
        else gTimer = setTimeout(() => ((gTimer = null), atf.goCoordinator()), 400);
        return;
      }
      if (e.key === 'Escape' && S.banchor.has(path)) return e.preventDefault(), e.stopPropagation(), place(cur, false);
      const ext = { J: cur + 1, K: cur - 1 }[e.key] ?? (e.shiftKey ? { ArrowDown: cur + 1, ArrowUp: cur - 1 }[e.key] : undefined);
      if (ext != null) return e.preventDefault(), e.stopPropagation(), place(ext, true, true);
      const to = { ArrowDown: cur + 1, j: cur + 1, ArrowUp: cur - 1, k: cur - 1, Home: 0, End: bs.length - 1, G: bs.length - 1 }[e.key];
      if (to == null) return;
      e.preventDefault();
      e.stopPropagation();
      place(to);
    });
  }
  /** The section a node of rendered Markdown is in: its headings, "Install › On macOS" (a heading: itself). */
  function chapter(body, node) {
    if (!node) return '';
    const path = [];
    for (const hd of body.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
      if (hd !== node && !(hd.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      const lv = Number(hd.tagName[1]);
      while (path.length && path.at(-1).lv >= lv) path.pop();
      path.push({ lv, t: hd.textContent.trim() });
    }
    return path.map((x) => x.t).join(' › ');
  }
  /** Where a text of rendered Markdown is in the source: the line its first words are on (or null). */
  function sourceLine(lines, text) {
    const norm = (x) => x.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
    const key = norm(text.split('\n').find((l) => norm(l)) ?? '').split(' ').slice(0, 6).join(' ');
    if (!key) return null;
    const i = lines.findIndex((l) => norm(l).includes(key));
    return i < 0 ? null : i + 1;
  }

  /**
   * Ask the coordinator about the file shown: a box under the header; what is sent names the
   * file, the cursor line and the lines around it, then the question. The answer comes in the
   * coordinator's terminal (the frame shows it).
   */
  function ask(path) {
    if (isFolder(S.root)) return atf.toast('a folder outside projects: no coordinator to ask (open it as a project, if it is one)', true);
    if (box().querySelector('.fx-ask')) return box().querySelector('.fx-ask textarea').focus();
    const to = atf.currentPlan();
    if (!to) return atf.toast('no open plan to ask', true);
    if (!to.coordinator) return atf.toast(`${to.title}: ${to.tip}`, true);
    const f = S.files.get(path);
    const text = typeof f?.text === 'string' ? f.text : '';
    const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
    const source = S.mode.get(path) !== 'rendered' || !/\.(md|markdown)$/i.test(path);
    const dv = S.diff.get(path);
    const drow = dv?.rows?.[dv.cur ?? 0];
    const line = dv ? (drow ? drow.nw ?? drow.old ?? null : null) : source && text ? S.cursor.get(path) || 1 : null;
    const at = marked(path, lines, source, !!dv); // a selection, a range of lines, blocks of rendered Markdown
    const box = el('textarea', { class: 'fx-field', rows: '3', placeholder: 'your question…' });
    const send = () => {
      const q = box.value.trim();
      if (!q) return;
      let msg = `About the file ${path} (in ${S.root})`;
      if (at) msg += at.msg;
      else if (dv && drow) {
        // in a task's diff: the diff lines around the cursor (new | old line numbers)
        const i = dv.cur ?? 0;
        const snip = dv.rows.slice(Math.max(0, i - 3), i + 4).map((r) => `${r === drow ? '>' : ' '} ${String(r.old ?? '').padStart(4)} ${String(r.nw ?? '').padStart(4)}  ${r.text}`).join('\n');
        msg += `, in ${dv.task ? `what ${dv.task} changed` : "the plan's changes"} (a diff; old and new line numbers), at line ${line} (the cursor, marked >):\n\n${snip}\n\n`;
      } else if (line) {
        const a = Math.max(1, line - 3);
        const b = Math.min(lines.length, line + 3);
        const w = String(b).length;
        const snip = lines.slice(a - 1, b).map((l, i) => `${a + i === line ? '>' : ' '} ${String(a + i).padStart(w)}  ${l}`).join('\n');
        msg += `, line ${line} (the cursor, marked >):\n\n${snip}\n\n`;
      } else msg += ':\n\n';
      msg += q;
      if (atf.askCoordinator(msg)) close();
    };
    const at0 = box();
    const close = () => (wrap.remove(), at0.querySelector('.fx-body')?.focus({ preventScroll: true }));
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) e.preventDefault(), send();
      else if (e.key === 'Escape') e.preventDefault(), close();
    });
    const wrap = el(
      'div',
      { class: 'fx-ask' },
      el('div', { class: 'fx-meta' }, `Ask ${to.coordinator} (${to.title}) about ${path}${at ? `, ${at.label}` : line ? `, line ${line}` : ''}`, el('span', { class: 'grow' }), '⏎ send · shift+⏎ new line · esc cancel'),
      box,
    );
    box().querySelector('.fx-head').after(wrap);
    box.focus();
  }

  /**
   * What is marked in the file shown, for the coordinator: {label, msg}, or null (then the
   * cursor line). The selection first (in any view), then a range of lines (Source), then the
   * blocks under the cursor (rendered Markdown), with their section and line in the source.
   */
  function marked(path, lines, source, inDiff) {
    const view = box().querySelector('.fx-body');
    if (!view) return null;
    const quote = (t) => (t.length > 4000 ? `${t.slice(0, 4000)}…` : t).split('\n').map((l) => `> ${l}`).join('\n');
    const numbered = (a, b) => {
      const w = String(b + 2).length;
      const last = Math.min(b, a + 79);
      const from = Math.max(1, a - 2);
      const to = Math.min(lines.length, last + 2);
      const snip = lines.slice(from - 1, to).map((l, i) => `${from + i >= a && from + i <= last ? '>' : ' '} ${String(from + i).padStart(w)}  ${l}`).join('\n');
      return `${snip}${last < b ? `\n  … (${b - last} more lines marked, to line ${b})` : ''}`;
    };
    const sel = getSelection();
    const r = !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null;
    if (r && view.contains(r.commonAncestorContainer) && sel.toString().trim()) {
      const raw = sel.toString();
      const lead = raw.match(/^\s*/)[0].split('\n').length - 1; // (whole lines of nothing before it: not part of it)
      const t = raw.replace(/\s+$/, '').replace(/^\s*\n/, '');
      const src = view.querySelector('pre.src');
      if (src && src.contains(r.startContainer)) {
        // the lines it covers, from where it starts and ends in the code
        const lineAt = (node, off) => {
          const x = document.createRange();
          x.setStart(src, 0);
          x.setEnd(node, off);
          return x.toString().split('\n').length;
        };
        const a = lineAt(r.startContainer, r.startOffset) + lead;
        const b = a + t.split('\n').length - 1; // (to its last character that is not a blank)
        return { label: a === b ? `line ${a} (selected)` : `lines ${a}–${b} (selected)`, msg: `, ${a === b ? `line ${a}` : `lines ${a}–${b}`} (marked >); what is selected:\n\n${quote(t)}\n\nThe lines:\n\n${numbered(a, b)}\n\n` };
      }
      if (inDiff) return { label: 'the selection', msg: ", in a task's changes (a diff); what is selected:\n\n" + `${quote(t)}\n\n` };
      const node = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
      const ch = chapter(view, node);
      const ln = sourceLine(lines, t);
      return { label: `${ch ? `“${ch}”, ` : ''}the selection`, msg: `${ch ? `, in the section “${ch}”` : ''}${ln ? ` (near line ${ln} of the source)` : ''}; what is selected (as rendered):\n\n${quote(t)}\n\n` };
    }
    if (inDiff) return null;
    if (source) {
      const [a, b] = lineRange(path);
      return a === b ? null : { label: `lines ${a}–${b}`, msg: `, lines ${a}–${b} (marked >):\n\n${numbered(a, b)}\n\n` };
    }
    const bs = blocksOf(view);
    if (!bs.length || !S.block.has(path)) return null;
    const c = S.block.get(path);
    const a = Math.min(c, S.banchor.get(path) ?? c);
    const b = Math.max(c, S.banchor.get(path) ?? c);
    const t = bs.slice(a, b + 1).map((x) => x.innerText.trim()).join('\n\n');
    const ch = chapter(view, bs[a]);
    const ln = sourceLine(lines, t);
    const what = a === b ? `the ${{ P: 'paragraph', LI: 'item', PRE: 'code block', TR: 'table row', BLOCKQUOTE: 'quote' }[bs[a].tagName] ?? 'heading'}` : `${b - a + 1} blocks`;
    return { label: `${ch ? `“${ch}”, ` : ''}${what}`, msg: `${ch ? `, in the section “${ch}”` : ''}${ln ? ` (near line ${ln} of the source)` : ''}; ${what} meant (as rendered):\n\n${quote(t)}\n\n` };
  }

  /** Tasks in progress that changed this file (an agent may be editing it). */
  function busy(path) {
    return (S.marks.get(path) || []).filter((m) => atf.plan(m.key)?.st?.tasks?.[m.task]?.status === 'in_progress');
  }
  /**
   * Edit in your editor: a terminal session runs it at the cursor line; while it is open the
   * file shown is read again every 2 s (what you save shows here).
   */
  async function editFile(path) {
    const b = busy(path);
    if (b.length) atf.toast(`careful: ${b.map((m) => m.task).join(', ')} in progress changed this file`, true);
    const md = /\.(md|markdown)$/i.test(path) && S.mode.get(path) === 'rendered';
    const dv = S.diff.get(path);
    const drow = dv?.rows?.[dv.cur ?? 0];
    const id = await editAt(path, dv ? drow?.nw ?? drow?.old ?? 1 : md ? 1 : S.cursor.get(path) || 1);
    if (id) S.editing.add(path);
  }
  // the open folders read again every few seconds while Files is shown: what a shell, an
  // agent or another program changed shows; redrawn only when a folder's entries changed
  // (the scroll, the selection, what is folded stay)
  let rereading = false;
  setInterval(async () => {
    if (rereading || !S.root || document.hidden || !host.offsetParent) return;
    rereading = true;
    const root = S.root;
    try {
      let changed = false;
      for (const dir of [...S.open].slice(0, 40)) {
        const before = S.dirs.get(dir);
        if (!before || before === 'loading' || before.error) continue;
        const now = await atf.fetch(`tree?${placeQ(root)}&dir=${encodeURIComponent(dir)}`).catch(() => null);
        if (!now || S.root !== root) return;
        const sig = (d) => JSON.stringify(d.entries.map((e) => [e.name, e.dir, e.ignored]));
        if (sig(now) !== sig(before)) (S.dirs.set(dir, now), (changed = true));
      }
      if (changed) {
        lists.delete(`${root}\0false`), lists.delete(`${root}\0true`); // finding by name: the new list
        drawTree();
        // the file shown: drawn again only if it is gone (its tab says so); else it stays as it is
        if ([...shownPaths()].some(goneFromDisk)) drawMain();
      }
    } finally {
      rereading = false;
    }
  }, 4000);
  /** Is a file gone from its folder (as last read)? */
  const goneFromDisk = (p) => {
    const d = S.dirs.get(parentOf(p));
    return !!d?.entries && !d.more && !d.entries.some((e) => e.path === p);
  };

  // the file shown, changed on disk (an agent, your editor, git): read again. Opened in your
  // editor: read every 2 s; else when its time changed (a stat, cheap). Not while you select
  // text in it (a redraw would take the selection away): after
  const stats = new Map(); // path -> mtime seen
  const readLater = new Set(); // changed while you selected in it: read when you are done
  let watching = false;
  setInterval(async () => {
    if (watching || !S.root || document.hidden || !host.offsetParent) return;
    watching = true;
    try {
      for (const path of shownPaths()) await reread(path);
    } finally {
      watching = false;
    }
  }, 2000);
  async function reread(path) {
    const f = S.files.get(path);
    if (!f || f === 'loading' || f.error || (f.binary && !IMAGE.test(path))) return;
    if (!S.editing.has(path)) {
      const st = await atf.fetch(`stat?${placeQ(S.root)}&path=${encodeURIComponent(path)}`).catch(() => null);
      if (!st || !shownPaths().has(path)) return;
      const seen = stats.get(path);
      stats.set(path, st.mtime);
      if (!readLater.has(path) && (seen == null || seen === st.mtime)) return;
    }
    const sel = getSelection();
    if (sel && !sel.isCollapsed && main.contains(sel.anchorNode)) return void readLater.add(path);
    readLater.delete(path);
    const now = await readFile(path).catch(() => null);
    if (!now || !shownPaths().has(path)) return;
    // an image: its time (the picture is loaded again, by its new time); else its text
    if (IMAGE.test(path) ? now.mtime === f.mtime : typeof now.text !== 'string' || now.text === f.text) return;
    S.files.set(path, now);
    drawMain();
  }

  /**
   * An image file, as a picture: fitted to the view, a click shows it at its own size and back. Its time in the address, so a changed file is loaded again. The header says its pixels.
   */
  function imageView(path, f, posEl) {
    const src = `/api/ws/files/image?${placeQ(S.root)}&path=${encodeURIComponent(path)}&t=${encodeURIComponent(f.mtime ?? '')}`;
    const img = el('img', { src, alt: path.split('/').at(-1), draggable: 'false' });
    const box = el('div', { class: `fx-image${S.actual.has(path) ? ' actual' : ''}`, title: 'a click: its own size, or fitted to the view' }, img);
    const toggle = () => {
      S.actual.has(path) ? S.actual.delete(path) : S.actual.add(path);
      box.classList.toggle('actual', S.actual.has(path));
    };
    box.addEventListener('click', toggle);
    img.addEventListener('load', () => posEl && (posEl.textContent = `${img.naturalWidth} × ${img.naturalHeight} px`));
    img.addEventListener('error', () => box.replaceChildren(el('p', { class: 'fx-meta err' }, 'This image could not be shown (an unknown or broken format).')));
    return box;
  }

  /** What task `m` changed in the file, shown in the file view (← File, or Esc, back). */
  function showDiff(path, m) {
    const dv = { key: m.key, task: m.task, title: m.title, text: null };
    S.diff.set(path, dv);
    drawMain();
    atf.diff(m.key, m.task, path).then(
      (t) => ((dv.text = t), S.diff.get(path) === dv && shownPaths().has(path) && drawMain()),
      (e) => ((dv.error = e.message), (dv.text = ''), S.diff.get(path) === dv && shownPaths().has(path) && drawMain()),
    );
  }

  /** A unified diff of one file as rows: {cls, old, nw (line numbers), text}. */
  function diffRows(text) {
    const rows = [];
    let o = 0;
    let n = 0;
    for (const line of text.split('\n')) {
      if (/^(diff --git |index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) continue;
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        o = Number(m[1]);
        n = Number(m[2]);
        rows.push({ cls: 'dhunk', old: null, nw: null, text: line });
      } else if (line.startsWith('+')) rows.push({ cls: 'dadd', old: null, nw: n++, text: line });
      else if (line.startsWith('-')) rows.push({ cls: 'ddel', old: o++, nw: null, text: line });
      else if (line.startsWith('\\')) rows.push({ cls: 'dmeta', old: null, nw: null, text: line });
      else if (line || rows.length) rows.push({ cls: '', old: o++, nw: n++, text: line });
    }
    while (rows.length && !rows.at(-1).text && rows.at(-1).cls === '') rows.pop();
    return rows;
  }
  /** The diff: old and new line numbers, the line; the cursor's row marked. */
  function diffEl(dv) {
    dv.rows ??= diffRows(dv.text);
    dv.cur = Math.min(dv.cur ?? 0, Math.max(0, dv.rows.length - 1));
    return el(
      'div',
      { class: 'fx-diff' },
      el(
        'div',
        { class: 'fx-dlines' },
        dv.rows.map((r, i) => el('div', { class: `fx-drow ${r.cls}${i === dv.cur ? ' cur' : ''}`, 'data-i': String(i) }, el('span', { class: 'no' }, r.old ?? ''), el('span', { class: 'no' }, r.nw ?? ''), el('span', { class: 'tx' }, r.text || ' '))),
      ),
    );
  }
  /** The cursor in the diff: the keys of the file view (j k, arrows, Page, Home/End, gg G), a click; Esc back to the file. */
  function diffCursor(view, dv, path, posEl) {
    const pos = () => {
      const r = dv.rows?.[dv.cur];
      if (posEl) posEl.textContent = r ? `${r.nw != null ? `Ln ${r.nw}` : r.old != null ? `old Ln ${r.old}` : '—'} · row ${dv.cur + 1} / ${dv.rows.length}` : '';
    };
    const place = (i, scroll = true) => {
      if (!dv.rows?.length) return;
      dv.cur = Math.max(0, Math.min(dv.rows.length - 1, i));
      for (const x of view.querySelectorAll('.fx-drow.cur')) x.classList.remove('cur');
      const row = view.querySelector(`.fx-drow[data-i="${dv.cur}"]`);
      row?.classList.add('cur');
      if (scroll) row?.scrollIntoView({ block: 'nearest' });
      pos();
    };
    pos();
    view.addEventListener('click', (e) => {
      const row = e.target.closest('.fx-drow');
      if (row) place(Number(row.dataset.i), false);
    });
    let gTimer = null;
    view.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') return e.preventDefault(), e.stopPropagation(), getSelection().removeAllRanges(), S.diff.delete(path), drawMain();
      if (e.key === 'a') return e.preventDefault(), e.stopPropagation(), ask(path);
      if (e.key === 'E') return e.preventDefault(), e.stopPropagation(), editFile(path);
      const rowH = view.querySelector('.fx-drow')?.offsetHeight || 18;
      const page = Math.max(1, Math.floor(view.clientHeight / rowH) - 2);
      if (e.key === 'g') {
        e.preventDefault();
        e.stopPropagation();
        if (gTimer) (clearTimeout(gTimer), (gTimer = null), place(0));
        else gTimer = setTimeout(() => ((gTimer = null), atf.goCoordinator()), 400);
        return;
      }
      const to = { ArrowDown: dv.cur + 1, j: dv.cur + 1, ArrowUp: dv.cur - 1, k: dv.cur - 1, PageDown: dv.cur + page, PageUp: dv.cur - page, Home: 0, End: Infinity, G: Infinity }[e.key];
      if (to == null) return;
      e.preventDefault();
      e.stopPropagation();
      place(to === Infinity ? dv.rows.length - 1 : to);
    });
  }

  /** The full path of a file or a folder (its project's folder, then the path in it; '': that folder itself), to the clipboard. */
  function copyPath(path) {
    const dir = (isFolder(S.root) ? folderOf(S.root) : projects().find((p) => p.root === S.root)?.dir || S.root.replace(/\/\.atf\/?$/, '')).replace(/\/$/, '');
    const full = path ? `${dir}/${path}` : dir || '/';
    navigator.clipboard?.writeText(full).then(
      () => atf.toast(`copied: ${full}`),
      () => atf.toast('could not copy (the browser did not allow it)', true),
    );
  }

  // the file view waits with a redraw (the plans' refresh, the disk read again) while text in
  // it is selected or one of its fields is typed in; it comes once that is done
  let mainPending = false;
  const mainBusy = () => {
    if (later(flushMain)) return true;
    const a = document.activeElement;
    if (a && main.contains(a) && /^(TEXTAREA|INPUT|SELECT)$/.test(a.tagName)) return true;
    const sel = getSelection();
    return !!sel && !sel.isCollapsed && (main.contains(sel.anchorNode) || main.contains(sel.focusNode));
  };
  const flushMain = () => mainPending && !mainBusy() && ((mainPending = false), drawMain());
  document.addEventListener('selectionchange', () => setTimeout(flushMain, 0));
  main.addEventListener('focusout', () => setTimeout(flushMain, 0));
  /** Every pane, in its place (the panes' tree), each drawn; the borders between them dragged. */
  function drawMain() {
    if (mainBusy()) return void (mainPending = true);
    mainPending = false;
    const ids = Px.paneIds(S.L.root);
    for (const [id, b] of paneEls) if (!ids.includes(id)) b.remove(), paneEls.delete(id);
    for (const id of ids) {
      if (paneEls.has(id)) continue;
      const b = el('section', { class: 'fx-pane', 'data-pane': id });
      // a click or the keyboard in a pane: it has the focus (a file from the tree opens there)
      b.addEventListener('pointerdown', () => focusPane(id), true);
      b.addEventListener('focusin', () => focusPane(id));
      dropTarget(b, id);
      paneEls.set(id, b);
      main.append(b);
    }
    for (const id of ids) drawPane(paneEls.get(id), id);
    placePanes();
  }
  /** The panes' places and the borders between them (a zoomed pane: the whole area). */
  function placePanes() {
    const ids = Px.paneIds(S.L.root);
    const many = ids.length > 1;
    const zoom = many && ids.includes(S.L.zoom) ? S.L.zoom : null;
    const R = Px.rects(S.L.root);
    const pct = (v) => `${(v * 100).toFixed(3)}%`;
    for (const id of ids) {
      const b = paneEls.get(id);
      const r = zoom ? (zoom === id ? { x: 0, y: 0, w: 1, h: 1 } : null) : R.panes.get(id);
      b.hidden = !r;
      if (r) Object.assign(b.style, { left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) });
      b.classList.toggle('on', many && id === S.L.focus);
      b.classList.toggle('edge-l', r ? r.x > 0 : false);
      b.classList.toggle('edge-t', r ? r.y > 0 : false);
    }
    // the borders: kept (by their split), moved; one being dragged must stay (its pointer capture)
    const want = new Map(zoom ? [] : R.borders.map((bd) => [bd.id, bd]));
    for (const [id, g] of splitEls) if (!want.has(id)) g.remove(), splitEls.delete(id);
    for (const [id, bd] of want) {
      let g = splitEls.get(id);
      if (!g || g.dataset.dir !== bd.dir) {
        g?.remove();
        g = splitEl(id);
        splitEls.set(id, g);
        main.append(g);
      }
      g._bd = bd;
      g.dataset.dir = bd.dir;
      g.className = `fx-split ${bd.dir}`;
      Object.assign(g.style, bd.dir === 'row' ? { left: pct(bd.x), top: pct(bd.y), height: pct(bd.h), width: '' } : { left: pct(bd.x), top: pct(bd.y), width: pct(bd.w), height: '' });
    }
  }
  const splitEls = new Map(); // split node id -> its border element
  /** A border between panes: dragged, it moves its split (as long as the pointer is held); a double click evens it. */
  function splitEl(id) {
    const g = el('div', { class: 'fx-split', title: 'drag: resize · double click: even' });
    g.addEventListener('dblclick', () => Px.setRatio(S.L, id, 0.5) && (keep(), placePanes()));
    g.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      // followed through the window (not by pointer capture alone: where it is not given, the
      // moves would go to the file under the pointer)
      try {
        g.setPointerCapture(e.pointerId);
      } catch {}
      g.classList.add('drag');
      const m = main.getBoundingClientRect();
      const move = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        const bd = g._bd;
        const r = bd.dir === 'row' ? ((ev.clientX - m.left) / m.width - bd.box.x) / bd.box.w : ((ev.clientY - m.top) / m.height - bd.box.y) / bd.box.h;
        if (Px.setRatio(S.L, id, r)) placePanes();
      };
      const up = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        removeEventListener('pointermove', move, true);
        removeEventListener('pointerup', up, true);
        removeEventListener('pointercancel', up, true);
        g.classList.remove('drag');
        keep();
      };
      addEventListener('pointermove', move, true);
      addEventListener('pointerup', up, true);
      addEventListener('pointercancel', up, true);
    });
    return g;
  }
  const pfx = 'prefix'; // (the frame's prefix key: ctrl+b unless changed, Settings › The web UI)
  /** One pane: its tabs (and the pane's buttons), the file it shows. (`main`: the pane's element, below as it was the view's.) */
  function drawPane(main, id) {
    const pn = S.L.panes[id];
    const many = Px.paneIds(S.L.root).length > 1;
    const pbtn = (label, title, run) => el('button', { class: 'icon', title, onclick: (ev) => (ev.stopPropagation(), run()) }, label);
    // the tabs in a strip of their own (scrolled sideways: the wheel, the shown one kept in
    // view), the pane's buttons beside it: a tab never goes under them
    const strip = el(
      'div',
      { class: 'fx-tabl' },
      pn.tabs.map((t) => el('span', { class: `fx-tab${t === pn.tab ? ' on' : ''}`, title: `${t} · middle click closes it · drag it onto another pane (its edge: a new pane there), or onto the desktop to save it`, 'data-path': t, draggable: 'true', ondragstart: (e) => dragOut(e, t, id), onclick: () => ((pn.tab = t), focusPane(id), keep(), loadFile(t)), onmousedown: (e) => e.button === 1 && e.preventDefault(), onauxclick: (e) => e.button === 1 && (e.preventDefault(), closeTab(t, id)) }, t.split('/').pop(), el('button', { class: 'x', title: 'close', onclick: (ev) => (ev.stopPropagation(), closeTab(t, id)) }, '×'))),
    );
    strip.addEventListener('wheel', (e) => Math.abs(e.deltaY) > Math.abs(e.deltaX) && strip.scrollWidth > strip.clientWidth && (e.preventDefault(), (strip.scrollLeft += e.deltaY)), { passive: false });
    requestAnimationFrame(() => {
      const t = strip.querySelector('.fx-tab.on');
      if (!t) return;
      if (t.offsetLeft < strip.scrollLeft) strip.scrollLeft = t.offsetLeft;
      else if (t.offsetLeft + t.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = t.offsetLeft + t.offsetWidth - strip.clientWidth;
    });
    const tabs = el(
      'div',
      { class: 'fx-tabs' },
      strip,
      el(
        'span',
        { class: 'fx-pbtns' },
        pbtn('◫', `split: a new pane right (${pfx} v)`, () => splitPane('right', id)),
        pbtn('⬓', `split: a new pane below (${pfx} -)`, () => splitPane('down', id)),
        many ? pbtn(S.L.zoom === id ? '⤡' : '⤢', S.L.zoom === id ? `back (${pfx} z)` : `zoom: this pane only (${pfx} z)`, () => zoomPane(id)) : '',
        many ? pbtn('×', `close the pane and its tabs (${pfx} x)`, () => closePaneAt(id)) : '',
      ),
    );
    if (!pn.tab) return void (main.replaceChildren(tabs, el('div', { class: 'fx-empty' }, S.root ? (many ? 'Pick a file on the left: it opens in the pane you clicked last.' : 'Pick a file on the left.') : '')), delete main.dataset.shown);
    const f = S.files.get(pn.tab);
    const path = pn.tab;
    const marks = S.marks.get(path) || [];
    const md = /\.(md|markdown)$/i.test(path);
    const head = el(
      'div',
      { class: 'fx-head' },
      el('b', { class: 'mono fx-dragname', draggable: 'true', title: 'drag it onto the desktop or a folder to save it there', ondragstart: (e) => dragOut(e, path) }, path),
      el('span', { class: 'fx-meta fx-pos' }),
      goneFromDisk(path) ? el('span', { class: 'tag busy', title: 'it is not in its folder any more (deleted or moved): what shows is what was read before' }, 'deleted on disk') : '',
      f?.size != null ? el('span', { class: 'fx-meta' }, `${(f.size / 1024).toFixed(f.size < 10240 ? 1 : 0)} KB${f.truncated ? ' · first 2 MB' : ''}`) : '',
      el('span', { class: 'grow' }),
      // the tasks that changed it (a click: the task in the details); per plan one "diff": what all
      // its tasks changed in the file together (the final change); in a diff, a switcher: all · T1 · …
      marks.map((m) => el('a', { class: 'tag task', title: `${m.task} of ${m.title}: open the task`, onclick: () => atf.openTask(m.key, m.task) }, m.task)),
      [...new Map(marks.map((m) => [m.key, m])).values()].map((m) => {
        const dv = S.diff.get(path);
        const many = new Set(marks.map((x) => x.key)).size > 1;
        if (!dv || dv.key !== m.key)
          return el('a', { class: 'fx-link', title: `what ${m.title}'s tasks changed in this file (together)`, onclick: () => showDiff(path, { key: m.key, task: null, title: m.title }) }, many ? `diff (${m.title})` : 'diff');
        const mine = marks.filter((x) => x.key === m.key);
        const opt = (label, task, title) => el('button', { class: `fx-seg${dv.task === task ? ' on' : ''}`, title, onclick: () => dv.task !== task && showDiff(path, { key: m.key, task, title: m.title }) }, label);
        return el('span', { class: 'fx-segs' }, opt('all', null, `what all tasks of ${m.title} changed in this file together`), mine.map((x) => opt(x.task, x.task, `what ${x.task} changed in this file`)));
      }),
      S.diff.has(path) ? el('button', { class: 'btn', title: 'back to the file (esc)', onclick: () => (S.diff.delete(path), drawMain()) }, '← File') : '',
      md ? el('button', { class: 'btn', onclick: () => (S.mode.set(path, S.mode.get(path) === 'rendered' ? 'source' : 'rendered'), drawMain()) }, S.mode.get(path) === 'rendered' ? 'Source' : 'Rendered') : '',
      busy(path).length ? el('span', { class: 'tag busy', title: `${busy(path).map((m) => `${m.task} (${m.title})`).join(', ')}: in progress, it changed this file; an agent may be editing it` }, `${busy(path).map((m) => m.task).join(', ')} working`) : '',
      IMAGE.test(path) ? '' : el('button', { class: 'btn', title: 'edit it in your editor ($EDITOR), at the cursor line, in the terminal panel (E)', onclick: () => editFile(path) }, 'Edit'),
      isFolder(S.root) ? '' : el('button', { class: 'btn', title: 'ask the coordinator about this file: what is selected, else the lines or blocks marked (J K, shift+click), else the cursor line (a)', onmousedown: (e) => e.preventDefault(), onclick: () => ask(path) }, 'Ask the coordinator'),
      el('button', { class: 'btn', title: 'download it (to this computer)', onclick: () => download(path) }, '⤓ Download'),
      el('button', { class: 'btn', title: 'delete it (asks first)', onclick: () => deleteFile(path) }, '🗑 Delete'),
      el('button', { class: 'btn', title: 'copy its full path', onclick: () => copyPath(path) }, 'Copy path'),
      el('button', { class: 'btn', title: 'a shell in its folder (the terminal panel)', onclick: () => shellIn(path.split('/').slice(0, -1).join('/')) }, '>_ Shell here'),
      el('button', { class: 'btn', title: 'read it again', onclick: () => (S.files.delete(path), openFile(path)) }, '↻'),
    );
    let body;
    if (f === 'loading' || !f) body = el('p', { class: 'fx-meta' }, 'loading…');
    else if (f.error) body = el('p', { class: 'fx-meta err' }, f.error);
    else if (IMAGE.test(path)) body = imageView(path, f, head.querySelector('.fx-pos'));
    else if (f.binary) body = el('p', { class: 'fx-meta' }, 'A binary file: not shown.');
    else if (md && S.mode.get(path) === 'rendered')
      body = atf.render.markdown(f.text, {
        // the document's own images (relative paths in the project): shown
        image: (src) => {
          const parts = path.split('/').slice(0, -1);
          for (const x of decodeURIComponent(src.split(/[?#]/)[0]).split('/')) x === '..' ? parts.pop() : x && x !== '.' && parts.push(x);
          return IMAGE.test(parts.at(-1) || '') ? `/api/ws/files/image?${placeQ(S.root)}&path=${encodeURIComponent(parts.join('/'))}` : null;
        },
        onLink: (href) => {
          if (/^[a-z]+:/i.test(href)) return window.open(href, '_blank', 'noopener');
          const parts = path.split('/').slice(0, -1);
          for (const x of href.split('#')[0].split('/')) x === '..' ? parts.pop() : x && x !== '.' && parts.push(x);
          openFile(parts.join('/'));
        },
      });
    else body = atf.render.code(f.text, path);
    // a task's diff of this file, in place of the file (the diff link by its task)
    const dv = S.diff.get(path);
    const who = dv && (dv.task ? `${dv.task} (${dv.title})` : `the plan ${dv.title}`);
    if (dv) body = dv.text == null ? el('p', { class: 'fx-meta' }, `the changes of ${who}: loading…`) : dv.error ? el('p', { class: 'fx-meta err' }, dv.error) : el('div', {}, el('p', { class: 'fx-meta' }, `What ${who} changed in this file`), dv.text.trim() ? diffEl(dv) : el('p', { class: 'fx-meta' }, 'No changes.'));
    const lineCount = f && typeof f.text === 'string' ? (f.text.endsWith('\n') ? f.text.slice(0, -1) : f.text).split('\n').length : 0;
    const codeEl = body?.classList?.contains('code') ? body : null; // the source view (a cursor there)
    // focusable: a click into it gives it the focus (marked), the keys scroll it
    const keepFocus = main.contains(document.activeElement);
    const view = el('div', { class: 'fx-body', tabindex: '0' }, body);
    // the same file, in the same way, drawn again (it changed on disk, the tree changed): where
    // you were reading stays
    const was = main.querySelector('.fx-body');
    const same = was && main.dataset.shown === `${path}|${S.mode.get(path) ?? ''}|${S.diff.has(path)}`;
    const top = same ? was.scrollTop : 0;
    main.dataset.shown = `${path}|${S.mode.get(path) ?? ''}|${S.diff.has(path)}`;
    main.replaceChildren(tabs, head, view);
    if (top) view.scrollTop = top;
    if (keepFocus) view.focus({ preventScroll: true });
    if (dv) diffCursor(view, dv, path, head.querySelector('.fx-pos'));
    else if (md && S.mode.get(path) === 'rendered' && f?.text != null) blockCursor(view, body, path, head.querySelector('.fx-pos'));
    else cursorOn(view, codeEl, path, lineCount, head.querySelector('.fx-pos'));
    // (the cursor shows its line in the next frame: then back to where you were reading; an
    // image that loads later makes the page longer: there again, if not reached yet)
    if (top) {
      requestAnimationFrame(() => view.isConnected && (view.scrollTop = top));
      for (const img of view.querySelectorAll('img')) if (!img.complete) img.addEventListener('load', () => view.isConnected && view.scrollTop < top && (view.scrollTop = top), { once: true });
    }
  }

  // ---- the plans changed: the focus may pick another project; what tasks changed, again (at most every 5 s)
  atf.on('change', () => {
    const before = S.root;
    pickDefault();
    if (S.root === before) {
      drawSide();
      clearTimeout(marksT);
      marksT = setTimeout(loadMarks, 5000);
    }
  });
  // the explorer, a panel on the rail: hidden, the file takes the whole width (kept, this browser)
  const fx = host.querySelector('.fx');
  const setSide = (on) => {
    fx.classList.toggle('noside', !on);
    localStorage.setItem(LAYOUT('side'), on ? '' : 'hidden');
    if (!on && side.contains(document.activeElement)) box().querySelector('.fx-body')?.focus();
  };
  setSide(layoutGet('side') !== 'hidden');
  atf.panel({
    id: 'explorer',
    label: 'the explorer (the file tree)',
    svg: '<path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3.5l1.5 2h7a1.5 1.5 0 0 1 1.5 1.5v7.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z"/>',
    shown: () => !fx.classList.contains('noside'),
    toggle: () => setSide(fx.classList.contains('noside')),
  });
  // the plan of the file shown (a plan's document, else the plan whose task changed it): g goes to its coordinator
  atf.context(() => {
    const t = curTab();
    const p = t && ((S.docs.get(t) || [])[0] || (S.marks.get(t) || [])[0]);
    return p ? { plan: p.key } : {};
  });
  // keys anywhere in this workspace: / find a file, e the explorer (at the selected row)
  const showSide = () => fx.classList.contains('noside') && setSide(true);
  atf.key('/', 'Files: find a file by name', () => (showSide(), filterEl.focus(), filterEl.select()));
  // the panes: the frame's prefix (as in Shells), then a key
  if (atf.prefixKey) {
    atf.prefixKey('v', 'Files: split, a new pane right', () => splitPane('right'));
    atf.prefixKey('-', 'Files: split, a new pane below', () => splitPane('down'));
    atf.prefixKey('x', 'Files: close the pane (and its tabs)', () => closePaneAt());
    atf.prefixKey('z', 'Files: zoom the pane (again: back)', () => zoomPane());
    for (const [k, d] of [['h', 'left'], ['j', 'down'], ['k', 'up'], ['l', 'right'], ['ArrowLeft', 'left'], ['ArrowDown', 'down'], ['ArrowUp', 'up'], ['ArrowRight', 'right']])
      atf.prefixKey(k, `Files: the pane ${{ left: 'left', down: 'below', up: 'above', right: 'right' }[d]}`, () => movePane(d));
  }
  atf.key('e', 'Files: the explorer (the file tree)', () => (showSide(), tree.focus(), S.sel ? select(S.sel) : select(firstRow()?.path)));
  atf.command({ label: 'Files: copy the full path of the file shown', words: 'copy path file absolute', run: () => curTab() && copyPath(curTab()) });
  atf.command({ label: 'Files: copy the full path of the row selected in the tree', words: 'copy path folder directory file absolute', run: () => S.sel && copyPath(S.sel) });
  atf.command({ label: 'Files: copy the full path of the folder the tree shows', words: 'copy path project root folder directory absolute', run: () => S.root && copyPath('') });
  instance = { openAt };
  const last = localStorage.getItem('atf.files.root');
  if (pending) setRoot(pending.root, true), openAt(pending.root, pending.file, pending.opts), (pending = null);
  // a page load opens Projects (the default); Folders comes back to its last folder when switched to
  else if (last && !isFolder(last) && offered().some((p) => p.root === last)) setRoot(last, true);
  else pickDefault();
  draw();
}
