// The inspector: details of one thing (a task, a plan, a run, a file, a diff) in a panel
// that slides in over In flight, with the cockpit staying where it is. One at a time; what
// you open from it goes on top, ‹ (or the browser's back) returns, esc closes. Its views
// keep their state (a draft being written) while you go back and forth.
import { h, store, pressing, afterPress } from './util.js';

/**
 * `host`: the drawer element. `render(view, el)` draws a view into `el`; `head(view)` ->
 * {crumbs: [{label, run?, tip?, cls?}], colour?: the plan's, tabs: [{label, key, on}], tools: [elements], status?: element}
 * (the status: on the tabs' row, at its right); `onChange()`.
 */
export function createDrawer({ host, render, head, onChange = () => {}, storeKey = 'drawer', nav = true }) {
  // nav: false for a second panel beside another (Needs you's details outside the cockpit):
  // not in the browser's history, not remembered, no width toggle
  const views = new Map(); // key -> view {key, kind, ..., rt}; kept while in the stack
  let stack = []; // keys, the last shown
  const body = h('div', { class: 'dbody' });
  const bar = h('div', { class: 'dhead' });
  host.replaceChildren(h('div', { class: 'dgrip', title: 'drag: wider / narrower' }), bar, body);

  const cur = () => (stack.length ? views.get(stack[stack.length - 1]) : null);
  const save = () => nav && store.set(storeKey, stack.map((k) => strip(views.get(k))).filter(Boolean));
  const strip = (v) => {
    if (!v) return null;
    const { rt, ...rest } = v;
    return rest;
  };

  /** Show `desc` ({key, kind, ...}). `replace`: instead of the current one (its tabs). */
  function open(desc, { replace = false, push = true } = {}) {
    const old = cur();
    let v = views.get(desc.key);
    if (v) Object.assign(v, desc);
    else views.set(desc.key, (v = { ...desc, rt: {} }));
    if (old && old.key === v.key) return draw(), v;
    if (old) old.rt.hidden?.();
    if (replace && stack.length) stack[stack.length - 1] = v.key;
    else stack = [...stack.filter((k) => k !== v.key), v.key];
    prune();
    if (push && nav) (replace && old ? history.replaceState : history.pushState).call(history, { atf: stack }, '');
    host.classList.add('on');
    draw(true);
    return v;
  }
  function prune() {
    for (const k of views.keys()) if (!stack.includes(k)) views.get(k).rt.dispose?.(), views.delete(k);
  }
  function back() {
    cur()?.rt.hidden?.();
    stack = stack.slice(0, -1);
    prune();
    stack.length ? draw(true) : hide();
  }
  function close() {
    cur()?.rt.hidden?.();
    stack = [];
    prune();
    hide();
  }
  function hide() {
    host.classList.remove('on');
    body.replaceChildren();
    body.dataset.key = '';
    save();
    onChange();
  }
  // the browser's back and forward go through what the drawer showed
  if (nav) addEventListener('popstate', (e) => {
    const want = e.state?.atf ?? [];
    if (!want.length) return close();
    const top = want[want.length - 1];
    if (views.has(top)) {
      cur()?.rt.hidden?.();
      stack = want.filter((k) => views.has(k));
      host.classList.add('on');
      draw(true);
    }
  });

  function draw(moved = false) {
    const v = cur();
    if (!v) return hide();
    const hd = head(v);
    // what it belongs to: the plan's colour on the panel's edge (as on the plan's box)
    hd.colour ? host.style.setProperty('--pl', hd.colour) : host.style.removeProperty('--pl');
    bar.replaceChildren(
      h('button', { class: 'icon', title: nav ? 'back (the browser’s back too)' : 'back', disabled: stack.length < 2 ? true : null, onclick: () => (nav ? history.back() : back()) }, '‹'),
      h(
        'nav',
        { class: 'crumbs' },
        hd.crumbs.map((c, i) => [
          i ? h('span', { class: 'sep' }, '›') : '',
          c.run ? h('a', { class: c.cls ?? null, onclick: c.run, title: c.tip ?? '' }, c.label) : h('b', { class: c.cls ?? null, title: c.tip ?? '' }, c.label),
          c.after ?? '',
        ]),
      ),
      ...(hd.tools ?? []),
      !nav ? '' : h('button', { class: 'icon', title: document.body.classList.contains('dwide') ? 'back to its width (f)' : 'over all the panels: more room to read; the terminal stays (f)', 'aria-pressed': String(document.body.classList.contains('dwide')), onclick: toggleWide }, '⤢'),
      h('button', { class: 'icon', title: 'close (esc)', onclick: close }, '×'),
      hd.tabs?.length || hd.status
        ? h(
            'div',
            { class: 'drow' },
            h('nav', { class: 'dtabs', role: 'tablist' }, (hd.tabs ?? []).map((t) => h('button', { role: 'tab', 'aria-selected': String(!!t.on), onclick: t.run }, t.label))),
            hd.status ?? '',
          )
        : '',
    );
    if (moved || body.dataset.key !== v.key) {
      body.scrollTop = v.rt.scroll ?? 0;
      body.onscroll = () => (v.rt.scroll = body.scrollTop);
    }
    body.dataset.key = v.key;
    render(v, body);
    save();
    onChange();
  }

  /**
   * Draw the shown view again (its data changed). Not while you work in it: typing in one of
   * its fields, or with text selected in it (a redraw would replace both, and the keys typed
   * on would reach the page as shortcuts); then once you are done (the field left, the
   * selection gone).
   */
  let pending = false;
  const busy = () => {
    if (pressing()) return afterPress(flush), true; // not under a click (util.js)
    const a = document.activeElement;
    // typing (a radio or checkbox chosen is no typing: drawn at once)
    if (a && host.contains(a) && (/^(TEXTAREA|SELECT)$/.test(a.tagName) || (a.tagName === 'INPUT' && !['radio', 'checkbox'].includes(a.type)) || a.isContentEditable)) return true;
    const s = getSelection();
    return !!s && !s.isCollapsed && (host.contains(s.anchorNode) || host.contains(s.focusNode));
  };
  const refresh = (filter = () => true) => {
    const v = cur();
    if (!v || !filter(v)) return;
    if (busy()) return void (pending = true);
    pending = false;
    draw();
  };
  const flush = () => pending && !busy() && cur() && ((pending = false), draw());
  document.addEventListener('selectionchange', () => setTimeout(flush, 0));
  host.addEventListener('focusout', () => setTimeout(flush, 0));

  /** The views shown when the page was left: `valid(view)` keeps it. */
  function restore(valid) {
    const list = store.get('drawer', []).filter(valid);
    for (const d of list) views.set(d.key, { ...d, rt: {} });
    stack = list.map((d) => d.key);
    if (stack.length) {
      history.replaceState({ atf: stack }, '');
      host.classList.add('on');
      draw(true);
    }
  }

  // wide: over all the panels (Plans, Needs you, In flight), not only In flight; the terminal stays; remembered
  if (nav) document.body.classList.toggle('dwide', !!store.get('dwide', false));
  function toggleWide() {
    const on = document.body.classList.toggle('dwide');
    store.set('dwide', on);
    if (cur()) draw();
  }

  // resizing: the grip on its left edge
  const grip = host.querySelector('.dgrip');
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const right = host.getBoundingClientRect().right;
    const parent = host.parentElement.getBoundingClientRect();
    const move = (ev) => {
      const w = Math.round(Math.max(380, Math.min(parent.width - 40, right - ev.clientX)));
      document.documentElement.style.setProperty('--w-drawer', `${w}px`);
      store.set('sizes', { ...store.get('sizes', {}), 'w-drawer': `${w}px` });
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', () => grip.removeEventListener('pointermove', move), { once: true });
  });

  return {
    open,
    back,
    close,
    refresh,
    restore,
    current: cur,
    isOpen: () => !!cur(),
    toggleWide,
    shows: (key) => cur()?.key === key,
    get: (key) => views.get(key),
  };
}
