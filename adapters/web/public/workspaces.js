// Workspaces (docs/workspaces-design.md): the cockpit is the first; the others are plugins
// (a folder with workspace.json and client.mjs: built in, or yours in ~/.config/atf/workspaces).
// A workspace gets its own area under the top bar; the frame stays: the top bar, Needs you
// (in the cockpit a panel, elsewhere slid in from the left), the details, the terminal panel.
// The URL carries the workspace (?ws=name): a browser tab per workspace works.
import { h, api, toast, store } from './util.js';

/**
 * `ctx`: {api(name) -> the `atf` object a workspace gets, onSwitch(name)}. Returns
 * {current(), list(), load(), switchTo(name), toggleNeeds(open?), needsOpen(), changed()}.
 */
export function createWorkspaces(ctx) {
  const COCKPIT = { name: 'cockpit', title: 'Cockpit', icon: '◫', builtin: true };
  let list = [COCKPIT];
  const mounted = new Map(); // name -> {el, inst, badge}
  // a workspace in a window of its own (?window=<name>, docs/shells-design.md §6): only it
  const solo = new URLSearchParams(location.search).get('window') || null;
  let cur = solo || new URLSearchParams(location.search).get('ws') || store.get('ws', 'cockpit');
  const listeners = new Map(); // name -> [fn] ('change')
  const shownFns = new Map(); // name -> [fn] ('shown': switched to it)
  const showers = new Map(); // name -> fn(id): workspaces with "terminals": true (an export showTerminal)
  const searchers = []; // [{name, title, fn(query) -> items}]: workspaces with "search": true
  const openers = []; // [{name, title, kind, fn(...)}]: workspaces with "opens": ["file"] (an export openFile), ["folder"] (openFolder), ["plan"] (openPlan)

  async function load() {
    // again (Settings › Workspaces): what was switched off goes, its search too
    searchers.length = 0;
    openers.length = 0;
    showers.clear();
    try {
      const r = await api('workspaces');
      list = [COCKPIT, ...r.workspaces.filter((w) => w.name !== 'cockpit')];
      for (const e of r.errors || []) toast(`workspace ${e.name}: ${e.error}`, true);
    } catch (e) {
      toast(`workspaces: ${e.message}`, true);
    }
    if (solo && !list.some((w) => w.name === solo)) toast(`no workspace ${solo} to show in this window`, true);
    if (!list.some((w) => w.name === cur)) cur = 'cockpit';
    for (const [n, m] of mounted)
      if (!list.some((w) => w.name === n)) {
        try {
          m.inst?.unmount?.();
        } catch {}
        m.el.remove();
        mounted.delete(n);
        listeners.delete(n);
        shownFns.delete(n);
        ctx.forget?.(n);
      }
    // workspaces that add to the search: their module now (mounted only when opened)
    for (const w of list.filter((x) => x.search || x.opens?.length || x.terminals))
      try {
        const mod = await import(w.client);
        if (w.search && typeof mod.search === 'function') searchers.push({ name: w.name, title: w.title, fn: (q) => mod.search(ctx.api(w.name), q) });
        if (w.terminals && typeof mod.showTerminal === 'function') showers.set(w.name, (id) => mod.showTerminal(ctx.api(w.name), id));
        if (w.opens?.includes('plan') && typeof mod.openPlan === 'function') openers.push({ name: w.name, title: w.title, icon: w.icon, kind: 'plan', fn: (key, opts) => mod.openPlan(ctx.api(w.name), key, opts) });
        if (w.opens?.includes('file') && typeof mod.openFile === 'function') openers.push({ name: w.name, title: w.title, icon: w.icon, kind: 'file', fn: (root, path, opts) => mod.openFile(ctx.api(w.name), root, path, opts) });
        if (w.opens?.includes('folder') && typeof mod.openFolder === 'function') openers.push({ name: w.name, title: w.title, icon: w.icon, kind: 'folder', fn: (root, dir, opts) => mod.openFolder(ctx.api(w.name), root, dir, opts) });
      } catch (e) {
        toast(`workspace ${w.name}: its search did not load (${e.message})`, true);
      }
    drawTabs();
    await switchTo(cur, { quiet: true });
  }

  function drawTabs() {
    const tabs = document.getElementById('ws-tabs');
    if (list.length < 2 || solo) return tabs.replaceChildren();
    tabs.replaceChildren(
      ...list.map((w, i) => {
        const b = mounted.get(w.name)?.badge;
        return h('button', { role: 'tab', 'aria-selected': String(w.name === cur), title: `${w.title}${i < 9 ? ` (ctrl+alt+${i + 1})` : ''}${w.source && !w.builtin ? ` · ${w.source}` : ''}`, onclick: () => switchTo(w.name) }, h('span', {}, w.icon || '▣'), h('span', { class: 't' }, w.title), b ? h('span', { class: 'badge' }, String(b)) : '');
      }),
    );
  }

  async function switchTo(name, { quiet = false } = {}) {
    const w = list.find((x) => x.name === name);
    if (!w) return toast(`no workspace ${name}`, true);
    // this window shows one workspace: another one opens in atf-web's main window
    if (solo && name !== solo) return void window.open(name === 'cockpit' ? '/' : `/?ws=${encodeURIComponent(name)}`, 'atf-main');
    cur = name;
    if (!solo) store.set('ws', name);
    const u = new URL(location.href);
    name === 'cockpit' ? u.searchParams.delete('ws') : u.searchParams.set('ws', name);
    history.replaceState(history.state, '', u);
    if (name === 'cockpit') {
      document.body.classList.remove('ws-other');
      toggleNeeds(false);
    } else {
      document.body.classList.add('ws-other');
      const host = document.getElementById('ws-host');
      for (const el of host.children) el.classList.toggle('on', el.dataset.ws === name);
      if (!mounted.has(name)) {
        const el = h('div', { class: 'ws on', dataset: { ws: name } }, h('p', { class: 'meta', style: 'padding:16px' }, 'loading…'));
        host.append(el);
        mounted.set(name, { el, inst: null, badge: 0 });
        try {
          const mod = await import(w.client);
          el.replaceChildren();
          mounted.get(name).inst = (await mod.default(el, ctx.api(name))) || null;
        } catch (e) {
          console.error(`atf: workspace ${w.name} did not load`, e); // (its stack, for whoever fixes it)
          el.replaceChildren(h('p', { class: 'meta err', style: 'padding:16px' }, `This workspace did not load: ${e.message}`));
        }
      }
    }
    drawTabs();
    for (const fn of shownFns.get(name) || []) {
      try {
        fn();
      } catch (e) {
        console.warn('atf: a workspace failed on shown', e);
      }
    }
    if (!quiet) ctx.onSwitch(name);
    ctx.onShown?.(name);
  }

  // ---- Needs you outside the cockpit: the cockpit's own panel, moved into the slide-in
  const slide = document.getElementById('needs-slide');
  const needs = document.getElementById('needs');
  const home = document.getElementById('leftcol');
  slide.append(h('button', { class: 'icon close', title: 'close (esc, n)', onclick: () => toggleNeeds(false) }, '×'));
  function toggleNeeds(open = !slide.classList.contains('on')) {
    if (open && cur !== 'cockpit') {
      if (needs.parentNode !== slide) slide.append(needs);
      slide.classList.add('on');
    } else {
      slide.classList.remove('on');
      if (needs.parentNode !== home) home.prepend(needs);
    }
    // (the lens, in the top bar, applies to it: shown while it is open)
    document.body.classList.toggle('needs-slide', slide.classList.contains('on'));
    ctx.onNeeds?.();
  }

  return {
    current: () => cur,
    /** The workspace this window shows alone (?window=), or null. */
    solo: () => solo,
    /** fn(id) of a workspace that shows terminals itself ("terminals": true), or null. */
    shower: (name) => showers.get(name) || null,
    onShown: (name, fn) => shownFns.set(name, [...(shownFns.get(name) || []), fn]),
    searchers: () => searchers,
    /** Workspaces that open a kind of thing ('file'): [{name, title, icon, fn}]. */
    openers: (kind) => openers.filter((o) => o.kind === kind),
    list: () => list,
    load,
    switchTo,
    toggleNeeds,
    needsOpen: () => slide.classList.contains('on'),
    /** The plans or agents changed: tell the workspaces that asked (atf.on('change')). */
    changed() {
      for (const fns of listeners.values()) for (const fn of fns) {
        try {
          fn();
        } catch (e) {
          console.warn('atf: a workspace failed on change', e);
        }
      }
    },
    on: (name, fn) => listeners.set(name, [...(listeners.get(name) || []), fn]),
    badge(name, n) {
      const m = mounted.get(name);
      if (m) (m.badge = Number(n) || 0), drawTabs();
    },
  };
}
