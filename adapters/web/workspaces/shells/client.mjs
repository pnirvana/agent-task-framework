// Shells (docs/shells-design.md): terminals arranged as in herdr. Spaces on the left (the
// Agents space first, laid out from the cockpit's terminals; then yours), tabs along the top,
// panes in a tab, one terminal each. Keys: a prefix (ctrl+b), then one key. The layout of
// your spaces is kept on the server (server.mjs); what this window looks at (the space, the
// tab, the focused pane, a zoom) is this browser's. Can open in a window of its own.
import * as Lx from './layout.mjs';

/** A tiny element builder (text is never parsed as HTML). */
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false && c !== '') e.append(c instanceof Node ? c : String(c));
  return e;
}
const store = {
  get(k, d) {
    try {
      return JSON.parse(localStorage.getItem(k)) ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
};

// ---------------------------------------------------------------- the prefix key
/** "ctrl+b" -> {ctrl, alt, shift, meta, key}; null if it is not a key with a modifier. */
export function parseKey(s) {
  const parts = String(s || '').toLowerCase().split('+').map((x) => x.trim()).filter(Boolean);
  const key = parts.pop();
  if (!key) return null;
  const k = { ctrl: false, alt: false, shift: false, meta: false, key: key === 'space' ? ' ' : key };
  for (const m of parts) {
    if (m === 'ctrl' || m === 'control') k.ctrl = true;
    else if (m === 'alt' || m === 'option') k.alt = true;
    else if (m === 'shift') k.shift = true;
    else if (m === 'cmd' || m === 'meta' || m === 'super') k.meta = true;
    else return null;
  }
  if (!k.ctrl && !k.alt && !k.meta) return null; // a plain key would be typed all the time
  if ([...k.key].length !== 1 && !/^f\d{1,2}$/.test(k.key)) return null;
  return k;
}
export function keyMatches(e, k) {
  if (!k || e.ctrlKey !== k.ctrl || e.altKey !== k.alt || e.metaKey !== k.meta) return false;
  if (k.shift !== e.shiftKey && /^[a-z]$/.test(k.key)) return false;
  const key = String(e.key || '').toLowerCase();
  return key === k.key || (/^[a-z]$/.test(k.key) && e.code === `Key${k.key.toUpperCase()}`) || (k.key === ' ' && e.code === 'Space');
}
const MODS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);

// ---------------------------------------------------------------- state (one per page)
let A = null; // the `atf` object
let me = null; // the mounted instance (null until mount)
let wantShow = null; // a terminal asked for before mount, or before it was listed

/** Shows terminal `id` in Shells (the frame calls this for what it would show in its terminal panel, which Shells has not). */
export async function showTerminal(atf, id) {
  wantShow = id;
  await atf.switchTo('shells');
  me?.reveal(id);
}

export default async function mount(host, atf) {
  A = atf;
  if (!document.getElementById('ws-shells-css')) document.head.append(Object.assign(document.createElement('link'), { id: 'ws-shells-css', rel: 'stylesheet', href: '/ws/shells/shells.css' }));
  const SOLO = A.window() === 'shells';

  // ---- what is kept
  let L = Lx.emptyLayout(); // your spaces (the server's)
  let rev = 0;
  let pending = []; // changes made since the server last confirmed one: made again on a newer layout
  let saving = false;
  let again = false;
  const VIEW = 'atf.shells.view';
  const view = Object.assign({ space: 'agents', tab: {}, focus: {}, zoom: {} }, store.get(VIEW, {}));
  const saveView = () => store.set(VIEW, view);
  const FOLD = 'atf.layout.shells.folded'; // (a layout key: "Reset the layout" unfolds)
  let folded = store.get(FOLD, false);
  let cfg = { prefix: 'ctrl+b', new_pane_folder: 'follow', agents_tabs: 'plan' };
  let prefixKey = parseKey(cfg.prefix);
  let mode = null; // null | 'prefix' | 'resize'
  let groups = A.terminals();
  const fresh = new Map(); // shells just made (id -> when): not yet in the list, not "gone"
  const promoted = {}; // Agents tab -> ids swapped in from its overflow (this window)
  let renaming = null; // {kind: 'tab' | 'space', id}: an input open in the tab row or the spaces
  let away = 0; // (the main page) when Shells' own window last said it is there

  // ---- the layout on the server
  async function loadLayout() {
    try {
      const r = await A.fetch('layout');
      L = r.layout;
      rev = r.rev;
      for (const fn of pending) {
        try {
          fn(L);
        } catch {}
      }
    } catch (e) {
      A.toast(`Shells: the layout did not load (${e.message})`, true);
    }
  }
  /** A change to your spaces: made, drawn, saved. `fn(L)` must work again on a newer layout. */
  function change(fn) {
    fn(L);
    pending.push(fn);
    draw();
    save();
  }
  async function save() {
    if (saving) return void (again = true);
    saving = true;
    again = false;
    const n = pending.length;
    try {
      const r = await A.fetch('layout', { layout: L, rev });
      if (r.ok) {
        rev = r.rev;
        pending.splice(0, n);
        chan?.postMessage({ t: 'layout', rev });
      } else if (r.conflict) {
        // another window saved first: its layout, with these changes made again on it
        L = r.layout;
        rev = r.rev;
        for (const fn of pending) {
          try {
            fn(L);
          } catch {}
        }
        again = true;
        draw();
      }
    } catch (e) {
      A.toast(`Shells: the layout was not saved (${e.message})`, true);
    } finally {
      saving = false;
    }
    if (again && pending.length) save();
  }

  // ---- windows of this browser: the layout saved elsewhere, Shells' own window (§6)
  let chan = null;
  try {
    chan = new BroadcastChannel('atf-shells');
  } catch {}
  if (chan)
    chan.onmessage = async ({ data: m }) => {
      if (m?.t === 'layout' && m.rev > rev && !pending.length) await loadLayout(), draw();
      if (m?.t === 'settings') await readSettings(), draw(); // changed in another window
      if (SOLO) {
        if (m?.t === 'close') closeWindow();
        else if (m?.t === 'focus') window.focus();
        else if (m?.t === 'show') reveal(m.id);
        else if (m?.t === 'who') chan.postMessage({ t: 'here' });
      } else if (m?.t === 'here') {
        const was = isAway();
        away = Date.now();
        if (!was) draw();
      } else if (m?.t === 'gone') (away = 0), draw();
    };
  const isAway = () => !SOLO && Date.now() - away < 5000;
  if (SOLO && chan) {
    chan.postMessage({ t: 'here' });
    setInterval(() => chan.postMessage({ t: 'here' }), 2000);
    addEventListener('pagehide', () => chan.postMessage({ t: 'gone' }));
  } else if (chan) {
    chan.postMessage({ t: 'who' });
    setInterval(() => away && !isAway() && ((away = 0), draw()), 2000);
  }
  function closeWindow() {
    chan?.postMessage({ t: 'gone' });
    window.close();
    // a window the page did not open cannot close itself
    setTimeout(() => A.toast('Shells shows in the main window again: close this one'), 300);
  }
  function openWindow() {
    if (SOLO) {
      window.open('/?ws=shells', 'atf-main');
      return closeWindow();
    }
    if (isAway()) return chan.postMessage({ t: 'focus' });
    const w = A.openWindow();
    if (!w) A.toast('The browser did not open the window: allow pop-ups for this page, or open /?ws=shells&window=shells', true);
  }

  // ---- the terminals
  const items = () => groups.flatMap((g) => g.items.map((x) => ({ ...x, plan: g.plan })));
  const info = (id) => items().find((x) => x.id === id) || null;
  const agentTabs = () => Lx.agentTabs(groups, cfg.agents_tabs, Lx.termsIn(L));
  const known = (id) => !!info(id) || Date.now() - (fresh.get(id) || 0) < 15000;

  /** A new shell for a pane: in the folder of the terminal `from` (follow) or home. Its id. */
  async function newShell(from) {
    let root = '',
      dir = '';
    const x = from && info(from);
    if (cfg.new_pane_folder === 'follow' && x) {
      if (x.cwd) dir = x.cwd;
      else if (x.plan?.root) root = x.plan.root;
    }
    const r = await A.newShell(root, dir, { show: false });
    if (!r) return null;
    fresh.set(r.id, Date.now());
    groups = A.terminals();
    return r.id;
  }

  // ---- what this window looks at
  const curSpace = () => (view.space !== 'agents' && Lx.findSpace(L, view.space)) || null; // null: Agents
  function curTab() {
    const s = curSpace();
    if (!s) {
      const tabs = agentTabs();
      return tabs.find((t) => t.key === view.tab.agents) || tabs[0];
    }
    return s.tabs.find((t) => t.id === view.tab[s.id]) || s.tabs[0] || null;
  }
  const zkey = (t) => (curSpace() ? t.id : `agents:${t.key}`);
  /** The focused pane of the tab shown: {pane id or terminal id (Agents), term}. */
  function focused() {
    const t = curTab();
    if (!t) return null;
    if (curSpace()) {
      const ps = Lx.panes(t.root);
      const p = ps.find((x) => x.id === view.focus[t.id]) || ps[0];
      return p ? { id: p.id, term: p.term } : null;
    }
    const id = (t.items.find((x) => x.id === view.focus[zkey(t)]) || t.items[0])?.id;
    return id ? { id, term: id } : null;
  }
  function goSpace(id) {
    view.space = id === 'agents' || Lx.findSpace(L, id) ? id : 'agents';
    saveView();
    draw();
    focusTerm();
  }
  function goTab(t) {
    const s = curSpace();
    if (s) view.tab[s.id] = t.id;
    else view.tab.agents = t.key;
    saveView();
    draw();
    focusTerm();
  }
  function setFocus(id, { keys = true } = {}) {
    const t = curTab();
    if (!t) return;
    view.focus[zkey(t)] = id;
    saveView();
    for (const p of area.querySelectorAll('.sh-pane')) p.classList.toggle('focus', p.dataset.id === id);
    if (keys) focusTerm();
  }
  function focusTerm() {
    const f = focused();
    if (f?.term && !isAway()) requestAnimationFrame(() => A.focusTerminal(f.term));
  }
  /** Show terminal `id`: where it is (a pane of yours, or the Agents space). */
  function reveal(id) {
    if (isAway()) return chan.postMessage({ t: 'show', id }), chan.postMessage({ t: 'focus' });
    const at = Lx.paneOf(L, id);
    if (at) {
      view.space = at.space.id;
      view.tab[at.space.id] = at.tab.id;
      view.focus[at.tab.id] = at.pane.id;
      delete view.zoom[at.tab.id];
    } else {
      const tab = agentTabs().find((t) => t.items.some((x) => x.id === id));
      if (!tab) return void (wantShow = id); // not listed yet: once it is
      view.space = 'agents';
      view.tab.agents = tab.key;
      view.focus[`agents:${tab.key}`] = id;
      promoted[tab.key] = [id, ...(promoted[tab.key] || []).filter((x) => x !== id)];
      if (view.zoom[`agents:${tab.key}`] && view.zoom[`agents:${tab.key}`] !== id) delete view.zoom[`agents:${tab.key}`];
    }
    wantShow = null;
    saveView();
    draw();
    // shown in another pane too: here now
    const body = area.querySelector(`.sh-pane[data-term="${CSS.escape(id)}"] .sh-pb`);
    if (body) A.terminal(id, body, { focus: true });
  }

  // ---- the page
  host.classList.add('sh-host');
  const side = el('nav', { class: 'sh-side', 'aria-label': 'spaces' });
  const tabsRow = el('div', { class: 'sh-tabs', role: 'tablist' });
  const area = el('div', { class: 'sh-area' });
  const strip = el('div', { class: 'sh-strip' });
  const stub = el('div', { class: 'sh-away' });
  const rootEl = el('div', { class: 'sh-root' }, side, el('div', { class: 'sh-main' }, tabsRow, area, strip), stub);
  host.append(rootEl);
  const paneEls = new Map(); // key -> pane element (kept while shown)

  function draw() {
    if (A.pressing()) return A.afterPress(draw);
    rootEl.classList.toggle('folded', folded);
    rootEl.classList.toggle('away', isAway());
    if (isAway()) return drawAway();
    if (wantShow && info(wantShow)) reveal(wantShow);
    if (!renaming) drawSide(), drawTabs();
    drawArea();
  }

  function drawAway() {
    stub.replaceChildren(
      el('div', {}, 'Shells are open in their own window.'),
      el('div', { class: 'sh-row' }, el('button', { class: 'btn primary', onclick: () => chan.postMessage({ t: 'focus' }) }, 'Show it'), el('button', { class: 'btn', onclick: () => chan.postMessage({ t: 'close' }) }, 'Bring back here')),
    );
    for (const [k, p] of paneEls) p.remove(), paneEls.delete(k); // their terminals: free for the panel
  }

  function drawSide() {
    const s = curSpace();
    const live = items().filter((x) => x.kind !== 'shell' && !x.exited);
    const working = live.filter((x) => x.status === 'working').length;
    const row = (id, icon, name, on, extra = {}) =>
      el(
        'div',
        { class: `sh-sp${on ? ' on' : ''}`, role: 'button', tabindex: '-1', title: extra.title || name, onclick: () => goSpace(id), ondblclick: extra.rename, oncontextmenu: extra.menu },
        el('span', { class: 'ic' }, icon),
        el('span', { class: 'nm' }, name),
        extra.after || '',
      );
    side.replaceChildren(
      el('div', { class: 'sh-sh' }, el('span', { class: 'nm' }, 'Spaces'), el('button', { class: 'icon', title: folded ? 'unfold the spaces' : 'fold the spaces', onclick: () => ((folded = !folded), store.set(FOLD, folded), draw()) }, folded ? '»' : '«')),
      paneDrop(row('agents', '◉', 'Agents', !s, { title: `Agents: the cockpit's terminals, laid out for you (prefix a)${live.length ? ` · ${live.length} running, ${working} working` : ''}`, after: live.length ? el('span', { class: 'n' }, String(live.length)) : '' }), () => ({ agents: true }), () => goSpace('agents'), (src) => !!src.tabId),
      ...L.spaces.map((sp, i) =>
        renaming?.kind === 'space' && renaming.id === sp.id
          ? el('div', { class: 'sh-sp on' }, el('span', { class: 'ic' }, '▭'), renameInput(sp.name, (v) => change((L) => Lx.rename(Lx.findSpace(L, sp.id) || {}, v))))
          : paneDrop(dragTo(row(sp.id, String(i + 1), sp.name, s?.id === sp.id, {
              title: `${sp.name} · ${sp.tabs.length} tab${sp.tabs.length === 1 ? '' : 's'} (double click: rename)`,
              rename: () => startRename('space', sp.id),
              menu: (e) => (e.preventDefault(), popMenu(e, [{ label: 'Rename', key: 'prefix W', run: () => startRename('space', sp.id) }, { label: 'Close the space', run: () => closeSpace(sp.id) }])),
              after: el('button', { class: 'icon x', title: 'close the space (its shells end)', onclick: (e) => (e.stopPropagation(), closeSpace(sp.id)) }, '×'),
            }), 'space', sp.id, (from) => change((L) => Lx.move(L.spaces, from, L.spaces.findIndex((x) => x.id === sp.id)))), () => ({ spaceId: sp.id }), () => goSpace(sp.id)),
      ),
      paneDrop(el('button', { class: 'sh-add', title: 'a new space (prefix shift+N; a pane dropped here: in a new space)', onclick: () => newSpace() }, '+', el('span', { class: 'nm' }, ' New space')), () => ({})),
    );
  }

  function drawTabs() {
    const s = curSpace();
    const t = curTab();
    const kids = [];
    if (!s) {
      for (const at of agentTabs())
        kids.push(
          el(
            'button',
            { class: `sh-tab${at.key === t?.key ? ' on' : ''}`, role: 'tab', style: at.colour ? `--pc:${at.colour}` : '', title: `${at.label}${at.items.length ? ` · ${at.items.length} terminal${at.items.length === 1 ? '' : 's'}` : ''}${at.needs ? ' · needs you' : ''}`, onclick: () => goTab(at) },
            at.colour ? el('span', { class: 'mk' }) : '',
            at.items[0] && at.main ? el('span', { class: `dot ${at.items[0].status}` }) : '',
            at.label,
            at.needs ? el('span', { class: 'needs', title: 'needs you' }, '●') : '',
            at.key === 'shells' || at.key === 'all' ? el('span', { class: 'n' }, String(at.items.length)) : '',
          ),
        );
      kids.push(el('span', { class: 'grow' }), el('button', { class: 'icon sh-mode', title: cfg.agents_tabs === 'one' ? 'a tab per plan (prefix t)' : 'all in one tab (prefix t)', onclick: () => toggleAgentsTabs() }, cfg.agents_tabs === 'one' ? '⊟' : '⊞'));
    } else {
      // a tab without a name of its own: called after the terminal of its first pane
      const nameOf = (tb) => tb.name || info(Lx.panes(tb.root)[0]?.term)?.label || 'tab';
      s.tabs.forEach((tb, i) =>
        kids.push(
          renaming?.kind === 'tab' && renaming.id === tb.id
            ? el('span', { class: 'sh-tab on' }, renameInput(nameOf(tb), (v) => change((L) => Lx.rename(Lx.findTab(L, tb.id)?.tab || {}, v))))
            : paneDrop(dragTo(el(
                'button',
                {
                  class: `sh-tab${tb.id === t?.id ? ' on' : ''}`,
                  role: 'tab',
                  title: `${nameOf(tb)} (prefix ${i + 1}; double click: rename)`,
                  onclick: () => goTab(tb),
                  ondblclick: () => startRename('tab', tb.id),
                  onauxclick: (e) => e.button === 1 && closeTab(tb.id),
                  oncontextmenu: (e) => (e.preventDefault(), popMenu(e, [{ label: 'Rename', key: 'prefix T', run: () => startRename('tab', tb.id) }, { label: 'Close the tab', key: 'prefix X', run: () => closeTab(tb.id) }])),
                },
                el('span', { class: 'num' }, String(i + 1)),
                nameOf(tb),
                el('span', { class: 'icon x', title: 'close the tab (its shells end)', onclick: (e) => (e.stopPropagation(), closeTab(tb.id)) }, '×'),
              ), 'tab', tb.id, (from) => change((L) => { const sp = Lx.findTab(L, tb.id)?.space; if (sp && sp.tabs.some((x) => x.id === from)) Lx.move(sp.tabs, from, sp.tabs.findIndex((x) => x.id === tb.id)); })), () => ({ tabId: tb.id }), () => goTab(tb)),
        ),
      );
      kids.push(paneDrop(el('button', { class: 'icon sh-plus', title: 'a new tab (prefix c; a pane dropped here: in a tab of its own)', onclick: () => newTab() }, '+'), () => ({ spaceId: s.id })), el('span', { class: 'grow' }));
    }
    kids.push(
      el('span', { class: `sh-prefix${mode ? ' on' : ''}` }, mode === 'prefix' ? `${cfg.prefix} …` : mode === 'resize' ? 'resize: h j k l · esc' : ''),
      el('button', { class: 'icon', title: 'the keys (prefix ?)', onclick: () => help() }, '?'),
      el('button', { class: 'icon', title: SOLO ? 'back into the main window (prefix o)' : 'Shells in a window of its own (prefix o)', onclick: () => openWindow() }, SOLO ? '⧈' : '⧉'),
    );
    tabsRow.replaceChildren(...kids);
  }

  /** A tab or space dragged onto another of its kind: `drop(itsId)` puts it there. */
  function dragTo(node, kind, id, drop) {
    node.draggable = true;
    node.addEventListener('dragstart', (e) => (e.dataTransfer.setData(`text/x-atf-${kind}`, id), (e.dataTransfer.effectAllowed = 'move')));
    node.addEventListener('dragover', (e) => e.dataTransfer.types.includes(`text/x-atf-${kind}`) && (e.preventDefault(), node.classList.add('drop')));
    node.addEventListener('dragleave', () => node.classList.remove('drop'));
    node.addEventListener('drop', (e) => {
      node.classList.remove('drop');
      const from = e.dataTransfer.getData(`text/x-atf-${kind}`);
      if (from && from !== id) e.preventDefault(), drop(from);
    });
    return node;
  }

  // ---- moving panes: by dragging a pane's header, by keys, by the "Move to…" list
  let dragging = null; // the pane dragged: {tabId, pane, term} (yours) or {term} (the Agents space)
  const PANE = 'text/x-atf-pane';
  // a drag ended: also when its pane went meanwhile (a tab switched while dragging: no dragend
  // reaches it), the next pointer move says so (none come during a drag)
  function endDrag() {
    dragging = null;
    rootEl.classList.remove('dragging');
    for (const d of area.querySelectorAll('.sh-drop')) d.remove();
  }
  addEventListener('dragend', endDrag, true);
  addEventListener('drop', () => setTimeout(endDrag), false);
  addEventListener('pointermove', () => dragging && endDrag(), { passive: true });
  /**
   * A place a dragged pane can be dropped on (a tab, a space, +): `dst()` where it goes
   * (as `relocate` takes it); held over it a moment, `open()` shows it (a tab, a space), so
   * the pane can be dropped on a pane there. `ok(src)`: whether this pane may go there.
   */
  function paneDrop(node, dst, open = null, ok = () => true) {
    let timer = null;
    const off = () => (node.classList.remove('drop'), clearTimeout(timer), (timer = null));
    node.addEventListener('dragover', (e) => {
      if (!dragging || !e.dataTransfer.types.includes(PANE) || !ok(dragging)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      node.classList.add('drop');
      if (open && !timer) timer = setTimeout(() => (off(), open()), 700);
    });
    node.addEventListener('dragleave', off);
    node.addEventListener('drop', (e) => {
      off();
      if (!dragging || !e.dataTransfer.types.includes(PANE)) return;
      e.preventDefault();
      const src = dragging;
      dragging = null;
      relocate(src, dst());
    });
    return node;
  }
  /** Where over pane `p` the pointer is: an edge (left, right, up, down: beside it) or the middle (swap). */
  function zoneOf(p, e) {
    const r = p.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width,
      y = (e.clientY - r.top) / r.height;
    const d = { left: x, right: 1 - x, up: y, down: 1 - y };
    const [side, near] = Object.entries(d).sort((a, b) => a[1] - b[1])[0];
    return near < 0.25 ? side : 'middle';
  }
  /** A pane of yours as a drop target: beside it, or (the middle) the two change places. */
  function paneTarget(p) {
    const mark = () => p.querySelector(':scope > .sh-drop') || p.appendChild(el('div', { class: 'sh-drop' }));
    const clear = () => p.querySelector(':scope > .sh-drop')?.remove();
    p.addEventListener('dragover', (e) => {
      const w = p._w;
      if (!dragging || !e.dataTransfer.types.includes(PANE) || !w || w.agents || (dragging.pane === w.id && dragging.tabId === curTab()?.id)) return clear();
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      mark().dataset.zone = zoneOf(p, e);
    });
    p.addEventListener('dragleave', (e) => !p.contains(e.relatedTarget) && clear());
    p.addEventListener('drop', (e) => {
      const w = p._w;
      const zone = p.querySelector(':scope > .sh-drop')?.dataset.zone;
      clear();
      if (!dragging || !zone || !w) return;
      e.preventDefault();
      const src = dragging;
      dragging = null;
      const tabId = curTab()?.id;
      if (zone === 'middle' && src.tabId) return swapPanes(src, { tabId, pane: w.id });
      relocate(src, { tabId, pane: w.id, where: zone === 'middle' ? 'right' : zone });
    });
  }
  /**
   * Move a terminal: `src` {tabId, pane, term} (a pane of yours) or {term} (the Agents space);
   * `dst` {tabId, pane, where} beside a pane, {tabId} into a tab, {spaceId} a new tab there,
   * {} a new space, {agents: true} out of your spaces (it shows in the Agents space again).
   */
  function relocate(src, dst) {
    if (dst.agents) {
      if (!src.tabId) return;
      change((L) => {
        const f = Lx.findTab(L, src.tabId);
        if (!f) return;
        if (Lx.closePane(f.tab, src.pane).empty) Lx.removeTab(L, f.space.id, f.tab.id);
        if (!f.space.tabs.length) Lx.removeSpace(L, f.space.id);
      });
      return src.term ? reveal(src.term) : goSpace('agents');
    }
    let out = null;
    change((L) => {
      out = null;
      const from = src.tabId ? { tab: Lx.findTab(L, src.tabId)?.tab, pane: src.pane } : { term: src.term };
      if (src.tabId && !from.tab) return;
      const to = dst.tabId ? { tab: Lx.findTab(L, dst.tabId)?.tab, pane: dst.pane, where: dst.where } : dst.spaceId ? { space: Lx.findSpace(L, dst.spaceId) } : {};
      if ((dst.tabId && !to.tab) || (dst.spaceId && !to.space)) return;
      out = Lx.movePane(L, from, to);
    });
    if (!out) return draw();
    const f = Lx.findTab(L, out.tab.id);
    if (!f) return draw();
    view.space = f.space.id;
    view.tab[f.space.id] = f.tab.id;
    view.focus[f.tab.id] = out.pane;
    delete view.zoom[f.tab.id];
    saveView();
    draw();
    focusTerm();
  }
  /** Two panes of yours change terminals (in one tab or two); the keys go with the one moved. */
  function swapPanes(a, b) {
    change((L) => {
      const pa = Lx.findPane(Lx.findTab(L, a.tabId)?.tab, a.pane);
      const pb = Lx.findPane(Lx.findTab(L, b.tabId)?.tab, b.pane);
      if (pa && pb && pa !== pb) [pa.term, pb.term] = [pb.term, pa.term];
    });
    const f = Lx.findTab(L, b.tabId);
    if (f) {
      view.space = f.space.id;
      view.tab[f.space.id] = f.tab.id;
      view.focus[f.tab.id] = b.pane;
      saveView();
    }
    draw();
    focusTerm();
  }
  /** The focused pane changes places with its neighbour (left, right, up, down) or the next / previous one. */
  function swapWith(dir) {
    const t = curTab();
    const f = focused();
    if (!curSpace()) return A.toast('The Agents space is laid out for you: move a terminal into a space of yours first (prefix m)');
    if (!t || !f) return;
    const ids = Lx.panes(t.root).map((p) => p.id);
    const i = ids.indexOf(f.id);
    const other = dir === 'next' || dir === 'prev' ? (ids.length > 1 ? ids[(i + (dir === 'next' ? 1 : -1) + ids.length) % ids.length] : null) : Lx.neighbour(t, f.id, dir);
    if (other) swapPanes({ tabId: t.id, pane: f.id }, { tabId: t.id, pane: other });
  }
  /** Where to move the focused pane (or `w`): a list of tabs and spaces. */
  function moveMenu(w = null) {
    const s = curSpace();
    const t = curTab();
    const f = w ? { id: w.id, term: w.term } : focused();
    if (!t || !f?.term) return;
    const src = s ? { tabId: t.id, pane: f.id, term: f.term } : { term: f.term };
    const nameOf = (tb, sp) => tb.name || info(Lx.panes(tb.root)[0]?.term)?.label || `tab ${sp.tabs.indexOf(tb) + 1}`;
    const list = [];
    for (const sp of L.spaces)
      for (const tb of sp.tabs) if (!(s && tb.id === t.id && Lx.isPane(tb.root))) list.push({ label: `${sp.name} › ${nameOf(tb, sp)}`, detail: tb.id === t.id ? 'this tab: beside the others' : `${Lx.panes(tb.root).length} pane${Lx.panes(tb.root).length === 1 ? '' : 's'}`, run: () => relocate(src, { tabId: tb.id }) });
    for (const sp of L.spaces) list.push({ label: `${sp.name} › a new tab`, detail: sp.id === s?.id ? 'this space' : '', run: () => relocate(src, { spaceId: sp.id }) });
    list.push({ label: 'A new space', run: () => relocate(src, {}) });
    if (s) list.push({ label: 'The Agents space', detail: 'out of your spaces (nothing ends)', run: () => relocate(src, { agents: true }) });
    pick(`Move ${info(f.term)?.label ?? 'the pane'} to`, list);
  }

  /** The tab shown: its panes where they go, each with its terminal. */
  function drawArea() {
    const s = curSpace();
    const t = curTab();
    const W = area.clientWidth || 800,
      H = area.clientHeight || 500;
    const want = new Map(); // key -> {box, term, kind, ...}
    const borders = [];
    let overflow = [];
    if (s && t) {
      const R = Lx.rects(t.root);
      const z = view.zoom[t.id] && R.panes.has(view.zoom[t.id]) ? view.zoom[t.id] : null;
      for (const p of Lx.panes(t.root)) want.set(`u:${t.id}:${p.id}`, { id: p.id, term: p.term, box: z ? (z === p.id ? { x: 0, y: 0, w: 1, h: 1 } : null) : R.panes.get(p.id) });
      if (!z) for (const b of R.borders) borders.push({ ...b, set: (r) => change((L) => Lx.setRatio(Lx.findNode(Lx.findTab(L, t.id)?.tab.root, b.id) || { r: 0.5 }, r)) });
    } else if (t) {
      const zk = `agents:${t.key}`;
      const cap = { cols: Math.max(1, Math.floor(W / 460)), rows: Math.max(1, Math.floor(H / 190)) };
      const ratio = (t.plan && L.agents.ratio[t.plan]) || 0.5;
      const at = Lx.autoTiles(t.items, { main: t.main, ratio, cap, first: promoted[t.key] || [] });
      overflow = at.overflow;
      const z = view.zoom[zk] && t.items.some((x) => x.id === view.zoom[zk]) ? view.zoom[zk] : null;
      for (const x of at.tiles) want.set(`a:${x.id}`, { id: x.id, term: x.id, agents: true, box: z ? (z === x.id ? { x: 0, y: 0, w: 1, h: 1 } : null) : x });
      if (z && !at.tiles.some((x) => x.id === z)) want.set(`a:${z}`, { id: z, term: z, agents: true, box: { x: 0, y: 0, w: 1, h: 1 } });
      if (at.border && !z && t.plan) borders.push({ id: 'main', dir: 'row', x: at.border.x, y: 0, w: 0, h: 1, box: { x: 0, y: 0, w: 1, h: 1 }, set: (r) => change((L) => (L.agents.ratio[t.plan] = Math.max(0.1, Math.min(0.9, r)))) });
    }
    const f = focused();
    for (const [k, p] of paneEls)
      if (!want.has(k) || !want.get(k).box) {
        p.remove();
        paneEls.delete(k);
      }
    // a pane whose terminal changed (two swapped) lets go of the old one first, so the other
    // pane can take it (a terminal on screen is not taken from where it shows)
    for (const [k, w] of want) {
      const body = paneEls.get(k)?.lastChild;
      if (body?.dataset.term && body.dataset.term !== w.term) A.terminal(null, body), delete body.dataset.term;
    }
    for (const [k, w] of want) {
      if (!w.box) continue;
      let p = paneEls.get(k);
      if (!p) {
        p = el('div', { class: 'sh-pane' }, el('div', { class: 'sh-ph' }), el('div', { class: 'sh-pb' }));
        p.addEventListener('pointerdown', () => setFocus(p.dataset.id, { keys: false }), true);
        p.addEventListener('focusin', () => setFocus(p.dataset.id, { keys: false }));
        paneTarget(p);
        paneEls.set(k, p);
        area.append(p);
      }
      p.dataset.id = w.id;
      p.dataset.term = w.term || '';
      p.style.cssText = `left:${w.box.x * 100}%;top:${w.box.y * 100}%;width:${w.box.w * 100}%;height:${w.box.h * 100}%`;
      p.classList.toggle('focus', f?.id === w.id);
      p._w = w;
      fillPane(p, w, t);
    }
    for (const b of area.querySelectorAll('.sh-border')) b.remove();
    for (const b of borders) area.append(borderEl(b));
    strip.replaceChildren(
      ...(overflow.length
        ? [el('span', { class: 'meta' }, `${overflow.length} more:`), ...overflow.map((id) => {
            const x = info(id);
            return el('button', { class: 'sh-chip', title: 'show it here (in place of the last one)', onclick: () => ((promoted[t.key] = [id, ...(promoted[t.key] || [])]), setFocus(id, { keys: false }), draw()) }, el('span', { class: `dot ${x?.status ?? 'off'}` }), x?.label ?? id);
          })]
        : []),
    );
    rootEl.classList.toggle('strip', overflow.length > 0);
    if (!want.size) {
      if (!area.querySelector('.sh-empty')) area.append(el('div', { class: 'sh-empty' }));
      area.querySelector('.sh-empty').replaceChildren(
        ...(s
          ? [el('div', {}, 'No tab here.'), el('button', { class: 'btn', onclick: () => newTab() }, 'New tab')]
          : t?.key === 'shells' && items().length
            ? [el('div', {}, 'No shells outside your spaces.'), el('div', { class: 'meta' }, 'Shells opened from the cockpit show here, and any shell not in a pane of yours.')]
            : [el('div', {}, 'No terminals run.'), el('div', { class: 'meta' }, 'Coordinators, agents and shells show here once they run.'), el('div', {}, el('button', { class: 'btn', onclick: () => newSpace() }, 'A space of your own'))]),
      );
    } else area.querySelector('.sh-empty')?.remove();
  }

  function fillPane(p, w, t) {
    const x = w.term ? info(w.term) : null;
    const head = p.firstChild;
    const body = p.lastChild;
    const zk = t ? zkey(t) : '';
    const zoomed = view.zoom[zk] === w.id;
    const btn = (icon, title, run) => el('button', { class: 'icon', title, onclick: (e) => (e.stopPropagation(), run()) }, icon);
    const where = x ? [x.plan ? el('span', { class: 'pl', style: `--pc:${x.plan.colour}`, title: `the plan ${x.plan.title}` }, x.plan.title) : '', x.plan ? el('span', { class: 'sep' }, '›') : ''] : [];
    const detail = x ? (x.kind === 'shell' ? x.state : `${x.name}${x.harness ? ` · ${x.harness}` : ''} · ${x.status}`) : '';
    head.replaceChildren(
      x ? el('span', { class: `dot ${x.status}` }) : '',
      ...where,
      el('b', {}, x ? x.label : w.term ? 'gone' : 'empty'),
      el('span', { class: 'dim' }, detail),
      el('span', { class: 'grow' }),
      el(
        'span',
        { class: 'tools' },
        w.agents ? '' : btn('◫', 'split: a new pane right (prefix v)', () => splitPane('right', w.id)),
        w.agents ? '' : btn('⬓', 'split: a new pane below (prefix -)', () => splitPane('down', w.id)),
        btn(zoomed ? '⤡' : '⤢', zoomed ? 'back (prefix z)' : 'zoom (prefix z)', () => zoom(w.id)),
        !w.agents || x?.kind === 'shell' ? btn('×', w.agents ? 'end this shell' : 'close the pane (prefix x)', () => closePane(w.id)) : '',
      ),
    );
    head.oncontextmenu = (e) => (e.preventDefault(), paneMenu(e, w, x));
    // dragged by its header: onto another pane's edge (beside it) or middle (they change
    // places), a tab, a space, + (a tab of its own), Agents (out of your spaces)
    head.draggable = !!w.term;
    head.ondragstart = (e) => {
      dragging = w.agents ? { term: w.term } : { tabId: t.id, pane: w.id, term: w.term };
      e.dataTransfer.setData(PANE, w.term);
      e.dataTransfer.effectAllowed = 'move';
      rootEl.classList.add('dragging');
    };
    head.ondragend = endDrag;
    head.title = x ? `${x.label}${x.cwd ? ` · ${x.cwd}` : ''} · ${detail}` : '';
    // the body: the terminal, or why not
    const msg = (...kids) => {
      if (w.term) A.terminal(null, body);
      let m = body.querySelector(':scope > .sh-msg');
      if (!m) body.append((m = el('div', { class: 'sh-msg' })));
      m.replaceChildren(...kids);
    };
    if (!w.term) return msg(el('div', {}, 'An empty pane.'), el('div', { class: 'sh-row' }, el('button', { class: 'btn', onclick: () => fillWithShell(w.id) }, 'New shell'), el('button', { class: 'btn', onclick: () => pickTerminal(w.id) }, 'Show a terminal…')));
    if (!known(w.term)) return msg(el('div', {}, 'This terminal is gone (it ended, or the session daemon restarted).'), w.agents ? '' : el('div', { class: 'sh-row' }, el('button', { class: 'btn', onclick: () => fillWithShell(w.id) }, 'New shell here'), el('button', { class: 'btn', onclick: () => closePane(w.id) }, 'Close the pane')));
    if (body.dataset.term === w.term && body.querySelector(':scope > .term.on') && !A.terminalElsewhere(w.term, body)) return; // shown already
    if (A.terminal(w.term, body, { soft: true })) {
      body.dataset.term = w.term;
      body.querySelector(':scope > .sh-msg')?.remove();
      return;
    }
    delete body.dataset.term;
    msg(el('div', {}, 'This terminal shows in another pane.'), el('div', { class: 'sh-row' }, el('button', { class: 'btn', onclick: () => A.terminal(w.term, body, { focus: true }) && ((body.dataset.term = w.term), body.querySelector(':scope > .sh-msg')?.remove()) }, 'Show it here')));
  }

  /** A border between panes: dragged, its split's ratio. */
  function borderEl(b) {
    const d = el('div', { class: `sh-border ${b.dir}`, style: b.dir === 'row' ? `left:${b.x * 100}%;top:${b.y * 100}%;height:${b.h * 100}%` : `left:${b.x * 100}%;top:${b.y * 100}%;width:${b.w * 100}%` });
    d.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      d.setPointerCapture(e.pointerId);
      d.classList.add('drag');
      const r = area.getBoundingClientRect();
      let ratio = null;
      const at = (ev) => (b.dir === 'row' ? ((ev.clientX - r.left) / r.width - b.box.x) / b.box.w : ((ev.clientY - r.top) / r.height - b.box.y) / b.box.h);
      const mv = (ev) => {
        ratio = Math.max(0.08, Math.min(0.92, at(ev)));
        if (b.dir === 'row') d.style.left = `${(b.box.x + b.box.w * ratio) * 100}%`;
        else d.style.top = `${(b.box.y + b.box.h * ratio) * 100}%`;
      };
      d.addEventListener('pointermove', mv);
      d.addEventListener(
        'pointerup',
        () => {
          d.removeEventListener('pointermove', mv);
          d.classList.remove('drag');
          if (ratio != null) A.afterPress(() => b.set(ratio));
        },
        { once: true },
      );
    });
    return d;
  }

  // ---- what you do
  async function newSpace() {
    const id = await newShell(focused()?.term);
    let made = null;
    change((L) => (made = Lx.addSpace(L, { term: id })));
    view.space = made.id;
    view.tab[made.id] = made.tabs[0].id;
    saveView();
    startRename('space', made.id);
    focusTerm();
  }
  async function newTab() {
    let s = curSpace();
    if (!s) {
      // the Agents space is laid out for you: a tab goes into your last space (or a new one)
      s = Lx.findSpace(L, view.lastSpace) || L.spaces[0];
      if (!s) return newSpace();
      view.space = s.id;
    }
    const id = await newShell(focused()?.term);
    let made = null;
    change((L) => (made = Lx.addTab(L, s.id, { term: id })));
    if (made) view.tab[s.id] = made.id;
    saveView();
    draw();
    focusTerm();
  }
  async function splitPane(where, paneId = focused()?.id) {
    const s = curSpace();
    const t = curTab();
    if (!s) return A.toast(`The Agents space is laid out for you: make a space of your own for that (${cfg.prefix} shift+N)`);
    if (!t || !paneId) return;
    const from = Lx.findPane(t, paneId)?.term;
    const id = await newShell(from);
    let made = null;
    try {
      change((L) => (made = Lx.split(L, Lx.findTab(L, t.id).tab, paneId, where, id)));
    } catch (e) {
      return A.toast(e.message, true);
    }
    if (made) setFocus(made);
  }
  async function fillWithShell(paneId) {
    const t = curTab();
    const id = await newShell(focused()?.term);
    if (!id || !t) return;
    change((L) => {
      const p = Lx.findPane(Lx.findTab(L, t.id)?.tab, paneId);
      if (p) p.term = id;
    });
    focusTerm();
  }
  function pickTerminal(paneId) {
    const t = curTab();
    const placed = Lx.termsIn(L);
    pick(
      'Show a terminal here',
      items()
        .filter((x) => !x.exited)
        .map((x) => ({ label: x.label, detail: `${x.plan ? `${x.plan.title} · ` : ''}${x.kind === 'shell' ? x.state : x.name}${placed.has(x.id) ? ' · in a pane of yours' : ''}`, dot: x.status, run: () => change((L) => { const p = Lx.findPane(Lx.findTab(L, t.id)?.tab, paneId); if (p) p.term = x.id; }) })),
    );
  }
  async function closePane(paneId = focused()?.id) {
    const s = curSpace();
    const t = curTab();
    if (!t || !paneId) return;
    if (!s) {
      const x = info(paneId);
      if (x?.kind === 'shell') return A.closeShell(paneId);
      return A.toast('An agent ends from its plan, not here (its pane goes when it does)');
    }
    const term = Lx.findPane(t, paneId)?.term;
    const x = term && info(term);
    if (x?.kind === 'shell' && !(await A.closeShell(term))) return;
    change((L) => {
      const f = Lx.findTab(L, t.id);
      if (!f) return;
      const r = Lx.closePane(f.tab, paneId);
      if (r.empty) Lx.removeTab(L, f.space.id, f.tab.id);
      if (r.focus) view.focus[t.id] = r.focus;
      if (!f.space.tabs.length) Lx.removeSpace(L, f.space.id);
    });
    if (!Lx.findSpace(L, s.id)) view.space = 'agents';
    saveView();
    draw();
    focusTerm();
  }
  /** Close tab or space: its shells end, asked first when a command runs in one. */
  async function endShells(terms, what) {
    const shells = terms.map(info).filter((x) => x?.kind === 'shell' && !x.exited);
    const busy = shells.filter((x) => x.fg);
    if (busy.length && !confirm(`Close ${what}? Its shells end: ${busy.map((x) => `${x.fg} runs in ${x.label}`).join('; ')}.`)) return false;
    for (const x of shells) await A.closeShell(x.id, { ask: false });
    return true;
  }
  async function closeTab(tabId) {
    const f = Lx.findTab(L, tabId);
    if (!f || !(await endShells(Lx.panes(f.tab.root).map((p) => p.term).filter(Boolean), `the tab ${f.tab.name || f.space.tabs.indexOf(f.tab) + 1}`))) return;
    change((L) => {
      const g = Lx.findTab(L, tabId);
      if (!g) return;
      Lx.removeTab(L, g.space.id, tabId);
      if (!g.space.tabs.length) Lx.removeSpace(L, g.space.id);
    });
    if (!Lx.findSpace(L, view.space)) view.space = 'agents';
    saveView();
    draw();
  }
  async function closeSpace(spaceId) {
    const sp = Lx.findSpace(L, spaceId);
    if (!sp || !(await endShells(sp.tabs.flatMap((t) => Lx.panes(t.root).map((p) => p.term)).filter(Boolean), `the space ${sp.name}`))) return;
    change((L) => Lx.removeSpace(L, spaceId));
    if (view.space === spaceId) view.space = 'agents';
    saveView();
    draw();
  }
  function zoom(id = focused()?.id) {
    const t = curTab();
    if (!t || !id) return;
    const k = zkey(t);
    view.zoom[k] === id ? delete view.zoom[k] : (view.zoom[k] = id);
    view.focus[k] = id;
    saveView();
    draw();
    focusTerm();
  }
  /** The pane next to the focused one: by place; in the Agents space by its tiles. */
  function move(dir) {
    const t = curTab();
    const f = focused();
    if (!t || !f) return;
    let next;
    if (curSpace()) next = Lx.neighbour(t, f.id, dir);
    else {
      const m = new Map();
      for (const p of area.querySelectorAll('.sh-pane')) {
        const r = p.style;
        m.set(p.dataset.id, { x: parseFloat(r.left) / 100, y: parseFloat(r.top) / 100, w: parseFloat(r.width) / 100, h: parseFloat(r.height) / 100 });
      }
      next = Lx.neighbourIn(m, f.id, dir);
    }
    if (next) setFocus(next);
  }
  function cycle(step) {
    const ids = [...area.querySelectorAll('.sh-pane')].map((p) => p.dataset.id);
    const i = ids.indexOf(focused()?.id);
    if (ids.length) setFocus(ids[(i + step + ids.length) % ids.length]);
  }
  function tabStep(step) {
    const s = curSpace();
    const list = s ? s.tabs : agentTabs();
    const t = curTab();
    if (!list.length) return;
    const i = list.indexOf(list.find((x) => (s ? x.id === t?.id : x.key === t?.key)));
    goTab(list[(i + step + list.length) % list.length]);
  }
  function tabAt(n) {
    const s = curSpace();
    const list = s ? s.tabs : agentTabs();
    if (list[n]) goTab(list[n]);
  }
  function resizeStep(dir) {
    const s = curSpace();
    const t = curTab();
    const f = focused();
    if (!t || !f) return;
    if (s) {
      change((L) => Lx.resize(Lx.findTab(L, t.id).tab, f.id, dir, 0.03));
    } else if (t.plan && (dir === 'left' || dir === 'right')) {
      const r = (L.agents.ratio[t.plan] || 0.5) + (dir === 'right' ? 0.03 : -0.03);
      change((L) => (L.agents.ratio[t.plan] = Math.max(0.1, Math.min(0.9, r))));
    }
  }
  async function toggleAgentsTabs() {
    cfg.agents_tabs = cfg.agents_tabs === 'one' ? 'plan' : 'one';
    draw();
    await A.setSetting('agents_tabs', cfg.agents_tabs); // (its 'settings' tells the other windows)
  }
  function moveToTab(w) {
    // a pane of yours to a tab of its own, in the same space; a terminal of the Agents space
    // into your last space (it then shows there only)
    const s = curSpace() || Lx.findSpace(L, view.lastSpace) || L.spaces[0];
    if (!s) {
      let made = null;
      change((L) => (made = Lx.addSpace(L, { term: w.term })));
      return goSpace(made.id);
    }
    const t = curTab();
    let made = null;
    change((L) => {
      made = Lx.addTab(L, s.id, { term: w.term });
      if (!w.agents) {
        const f = Lx.findTab(L, t.id);
        const r = f && Lx.closePane(f.tab, w.id);
        if (r?.empty) Lx.removeTab(L, f.space.id, f.tab.id);
      }
    });
    view.space = s.id;
    view.tab[s.id] = made.id;
    saveView();
    draw();
    focusTerm();
  }

  // ---- small popups: a menu, a picker, the keys
  function popMenu(e, list) {
    closePop();
    const m = el('div', { class: 'sh-menu', role: 'menu' }, list.filter(Boolean).map((it) => el('button', { role: 'menuitem', onclick: () => (closePop(), it.run()) }, el('span', {}, it.label), it.key ? el('kbd', {}, it.key) : '')));
    document.body.append(m);
    const r = m.getBoundingClientRect();
    m.style.left = `${Math.min(e.clientX, innerWidth - r.width - 8)}px`;
    m.style.top = `${Math.min(e.clientY, innerHeight - r.height - 8)}px`;
    pop = m;
    setTimeout(() => addEventListener('pointerdown', away1, true), 0);
  }
  let pop = null;
  const away1 = (e) => !pop?.contains(e.target) && closePop();
  function closePop() {
    pop?.remove();
    pop = null;
    removeEventListener('pointerdown', away1, true);
  }
  function paneMenu(e, w, x) {
    popMenu(e, [
      ...(w.agents ? [] : [{ label: 'Split right', key: 'prefix v', run: () => splitPane('right', w.id) }, { label: 'Split down', key: 'prefix -', run: () => splitPane('down', w.id) }]),
      { label: view.zoom[zkey(curTab())] === w.id ? 'Back from zoom' : 'Zoom', key: 'prefix z', run: () => zoom(w.id) },
      w.term ? { label: w.agents ? 'Into a space of yours' : 'Move to a new tab', run: () => moveToTab(w) } : null,
      w.term ? { label: 'Move to…', key: 'prefix m', run: () => moveMenu(w) } : null,
      w.agents ? null : { label: 'Show another terminal here…', run: () => pickTerminal(w.id) },
      w.agents ? (x?.kind === 'shell' ? { label: 'End this shell', run: () => closePane(w.id) } : null) : { label: x?.kind === 'shell' ? 'Close (the shell ends)' : 'Close the pane', key: 'prefix x', run: () => closePane(w.id) },
    ]);
  }
  /** A list to pick from, typed into: [{label, detail, dot?, run}]. */
  function pick(title, list) {
    closePop();
    let sel = 0;
    const input = el('input', { class: 'sh-pin', placeholder: 'type to find · ↑↓ ⏎ · esc', 'data-vi': 'off' });
    const ul = el('div', { class: 'sh-pl' });
    const shown = () => list.filter((x) => `${x.label} ${x.detail || ''}`.toLowerCase().includes(input.value.toLowerCase()));
    const paint = () => {
      const s = shown();
      sel = Math.max(0, Math.min(sel, s.length - 1));
      ul.replaceChildren(...(s.length ? s.map((x, i) => el('div', { class: `sh-pi${i === sel ? ' on' : ''}`, onclick: () => (closePop(), x.run()) }, x.dot ? el('span', { class: `dot ${x.dot}` }) : '', el('span', {}, x.label), el('span', { class: 'dim' }, x.detail || ''))) : [el('div', { class: 'meta', style: 'padding:6px 10px' }, 'nothing')]));
    };
    input.addEventListener('input', () => ((sel = 0), paint()));
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') return closePop(), focusTerm();
      if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) return e.preventDefault(), sel++, paint();
      if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) return e.preventDefault(), sel--, paint();
      if (e.key === 'Enter') {
        const x = shown()[sel];
        closePop();
        x?.run();
      }
    });
    pop = el('div', { class: 'sh-pick' }, el('div', { class: 'sh-pt' }, title), input, ul);
    document.body.append(pop);
    paint();
    input.focus();
    setTimeout(() => addEventListener('pointerdown', away1, true), 0);
  }
  function pickSpace() {
    pick('Spaces', [
      { label: 'Agents', detail: 'the cockpit’s terminals', run: () => goSpace('agents') },
      ...L.spaces.map((s, i) => ({ label: s.name, detail: `${i + 1} · ${s.tabs.length} tab${s.tabs.length === 1 ? '' : 's'}`, run: () => goSpace(s.id) })),
      { label: 'New space', detail: `${cfg.prefix} shift+N`, run: () => newSpace() },
    ]);
  }
  const KEYS = [
    ['c', 'new tab'],
    ['v', 'split: a new pane right'],
    ['-', 'split: a new pane below'],
    ['x', 'close the pane (its shell ends)'],
    ['z', 'zoom the pane / back'],
    ['h j k l, arrows', 'the pane left / below / above / right'],
    ['shift+H J K L', 'change places with the pane left / below / above / right'],
    ['{, }', 'change places with the previous / next pane'],
    ['m', 'move the pane to another tab or space (or drag it by its header)'],
    ['tab, shift+tab', 'next / previous pane'],
    ['n, p, 1…9', 'next / previous tab, tab by number'],
    ['shift+N', 'new space'],
    ['w', 'pick a space'],
    ['a', 'the Agents space'],
    ['t', 'Agents space: a tab per plan / one tab'],
    ['shift+T, shift+W', 'rename the tab, the space'],
    ['r', 'resize mode: h j k l move the border, esc ends'],
    ['o', SOLO ? 'back into the main window' : 'Shells in a window of its own'],
    ['?', 'these keys'],
  ];
  function help() {
    closePop();
    pop = el('div', { class: 'sh-pick sh-help' }, el('div', { class: 'sh-pt' }, `Shells: ${cfg.prefix}, then`), el('table', {}, KEYS.map(([k, d]) => el('tr', {}, el('td', {}, el('kbd', {}, k)), el('td', {}, d)))), el('div', { class: 'meta' }, `${cfg.prefix} twice: the terminal gets it. ctrl+] leaves a terminal (the page's keys). The prefix: Settings › Workspace: Shells.`));
    document.body.append(pop);
    setTimeout(() => addEventListener('pointerdown', away1, true), 0);
  }
  function renameInput(value, done) {
    const i = el('input', { class: 'sh-ren', value, 'data-vi': 'off', size: Math.max(6, value.length + 2) });
    let over = false;
    const end = (ok) => {
      if (over) return;
      over = true;
      renaming = null;
      if (ok && i.value.trim() && i.value !== value) done(i.value);
      else draw();
      focusTerm();
    };
    i.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') end(true);
      if (e.key === 'Escape') end(false);
    });
    i.addEventListener('blur', () => end(true));
    requestAnimationFrame(() => (i.focus(), i.select()));
    return i;
  }
  function startRename(kind, id) {
    renaming = { kind, id };
    drawSide();
    drawTabs();
  }

  // ---- the keys: the prefix, then one key (herdr's); in its terminals and on the page
  function onKey(e) {
    if (e.type !== 'keydown' || isAway()) return false;
    if (MODS.has(e.key)) return !!mode;
    if (mode === 'resize') {
      const d = { h: 'left', ArrowLeft: 'left', l: 'right', ArrowRight: 'right', k: 'up', ArrowUp: 'up', j: 'down', ArrowDown: 'down' }[e.key];
      if (d) return resizeStep(d), true;
      mode = null;
      drawTabs();
      return true;
    }
    if (mode === 'prefix') {
      mode = null;
      drawTabs();
      if (keyMatches(e, prefixKey)) return false; // twice: the terminal gets it
      after(e);
      return true;
    }
    if (keyMatches(e, prefixKey)) {
      mode = 'prefix';
      drawTabs();
      return true;
    }
    return false;
  }
  function after(e) {
    // a letter with shift: the capital (some keyboards and remote clients send the small one)
    const k = e.shiftKey && /^[a-z]$/.test(e.key) ? e.key.toUpperCase() : e.key;
    const dir = { h: 'left', ArrowLeft: 'left', l: 'right', ArrowRight: 'right', k: 'up', ArrowUp: 'up', j: 'down', ArrowDown: 'down' }[k];
    if (dir) return move(dir);
    if (/^[1-9]$/.test(k)) return tabAt(Number(k) - 1);
    const run = {
      c: () => newTab(),
      v: () => splitPane('right'),
      '-': () => splitPane('down'),
      x: () => closePane(),
      z: () => zoom(),
      Tab: () => cycle(e.shiftKey ? -1 : 1),
      n: () => tabStep(1),
      p: () => tabStep(-1),
      N: () => newSpace(),
      w: () => pickSpace(),
      a: () => goSpace('agents'),
      t: () => toggleAgentsTabs(),
      T: () => curSpace() && curTab() && startRename('tab', curTab().id),
      W: () => curSpace() && startRename('space', curSpace().id),
      r: () => ((mode = 'resize'), drawTabs()),
      o: () => openWindow(),
      H: () => swapWith('left'),
      J: () => swapWith('down'),
      K: () => swapWith('up'),
      L: () => swapWith('right'),
      '{': () => swapWith('prev'),
      '}': () => swapWith('next'),
      m: () => moveMenu(),
      '?': () => help(),
      Escape: () => {},
    }[k];
    if (run) return run();
    A.toast(`${cfg.prefix} ${k}: not a key of Shells (${cfg.prefix} ? lists them)`);
  }
  A.onKey(onKey);

  // the plan of the focused pane: the frame's g, asking its coordinator
  A.context(() => {
    const f = focused();
    const x = f?.term && info(f.term);
    return x?.plan ? { plan: x.plan.key } : {};
  });

  // ---- settings, changes, shown again
  async function readSettings() {
    try {
      const s = await A.settings();
      cfg = { ...cfg, ...s };
    } catch {}
    prefixKey = parseKey(cfg.prefix);
    if (!prefixKey) {
      A.toast(`Shells: the prefix “${cfg.prefix}” is not a key with ctrl, alt or cmd: ctrl+b instead`, true);
      cfg.prefix = 'ctrl+b';
      prefixKey = parseKey('ctrl+b');
    }
  }
  A.on('settings', async () => (await readSettings(), draw(), chan?.postMessage({ t: 'settings' })));
  A.on('change', () => {
    groups = A.terminals();
    for (const [id, at] of fresh) if (info(id) || Date.now() - at > 15000) fresh.delete(id);
    listed = true;
    if (!reap()) draw();
  });

  // ---- a terminal that ended closes its panes; a tab without panes, a space without tabs
  // close with it (herdr's way). Ended: its shell exited, or it is not listed any more (an
  // agent done, the session daemon restarted) for a few seconds, once the list has come
  let listed = false;
  const missing = new Map(); // term -> since when it is not listed
  function reap() {
    if (!listed) return false;
    const now = Date.now();
    const dead = [];
    for (const term of Lx.termsIn(L)) {
      const x = info(term);
      if (x?.exited) dead.push(term);
      else if (x || now - (fresh.get(term) || 0) < 15000) missing.delete(term);
      else if (!missing.has(term)) missing.set(term, now);
      else if (now - missing.get(term) >= 5000) dead.push(term);
    }
    if (!dead.length) return false;
    for (const term of dead) {
      missing.delete(term);
      if (info(term)?.kind === 'shell') A.closeShell(term, { ask: false, quiet: true }); // its session goes too
    }
    const was = view.space;
    change((L) => {
      for (const term of dead) Lx.closeTerm(L, term);
    });
    // the space shown closed: your last space, else Agents
    if (was !== 'agents' && !Lx.findSpace(L, was)) {
      view.space = L.spaces.at(-1)?.id ?? 'agents';
      saveView();
      draw();
    }
    focusTerm();
    return true;
  }
  setInterval(reap, 2000);
  A.on('shown', () => (draw(), focusTerm()));
  addEventListener('focus', () => !pending.length && !saving && loadLayout().then(draw));
  new ResizeObserver(() => drawArea()).observe(area);
  // remembered: the space of yours last shown (a new tab from the Agents space goes there)
  const remember = () => curSpace() && (view.lastSpace = curSpace().id);
  setInterval(remember, 1000);

  await readSettings();
  await loadLayout();
  me = { reveal: (id) => (remember(), reveal(id)) };
  draw();
  if (wantShow) reveal(wantShow);
  return {
    unmount() {
      chan?.close();
      host.replaceChildren();
      me = null;
    },
  };
}
