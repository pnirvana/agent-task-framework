// The inspector: details of one thing (a task, a plan, a run, a file, a diff) in a panel
// that slides in over the cockpit, with the cockpit staying where it is: beside the list it
// was opened from (Plans, Needs you / Your tasks), else from the right over In flight. One at a time; what
// you open from it goes on top, ‹ (or the browser's back) returns, esc closes. Its views
// keep their state (a draft being written) while you go back and forth.
import { h, store, pressing, afterPress } from './util.js';

/**
 * `host`: the drawer element. `render(view, el)` draws a view into `el`; `head(view)` ->
 * {crumbs: [{label, run?, tip?, cls?}], colour?: the plan's, tabs: [{label, key, on}], tools: [elements], status?: element}
 * (the status: on the tabs' row, at its right); `onChange()`.
 * `origin()`: where what is being opened was opened from ('plans', 'left', 'right'), or
 * undefined (from inside the details, a key, the search: where the details are already);
 * `beside(from)`: the left edge (px, in the host's parent) to open at beside that list, or
 * null (the list hidden, no room left beside it: from the right, as from In flight).
 * `via()`: the key of the item (a view in the stack) that what is being opened is a tab of
 * (a Needs-you item's task, its live runs, …), or undefined. An item and its tabs are one
 * step: switching between them is not a step back, ‹ leaves them for what was before.
 */
export function createDrawer({ host, render, head, onChange = () => {}, storeKey = 'drawer', nav = true, origin = () => undefined, beside = () => null, via = () => undefined }) {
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

  /** How many keys at the top of `st` the shown step takes: 2 for a tab of the item under it. */
  const stepLen = (st = stack) => {
    const top = views.get(st[st.length - 1]);
    return top?.via && st.length > 1 && st[st.length - 2] === top.via ? 2 : 1;
  };

  /** Show `desc` ({key, kind, ...}). `replace`: instead of the current one (its tabs). */
  function open(desc, { replace = false, push = true } = {}) {
    const old = cur();
    let v = views.get(desc.key);
    if (v) Object.assign(v, desc);
    else views.set(desc.key, (v = { ...desc, rt: {} }));
    const from = origin();
    v.from = from !== undefined ? from : (old?.from ?? null);
    if (old && old.key === v.key) return draw(), v;
    // a tab of an item: named by via(), or another tab (replace: Live, Changes, by their keys
    // too) of the same task or plan as the tab shown
    const sameThing = replace && old?.via && desc.kind !== 'need' && v.pk === old.pk && (v.task ?? null) === (old.task ?? null);
    const of = via() ?? (sameThing ? old.via : undefined);
    if (of && of !== v.key && stack.includes(of)) v.via = of;
    else delete v.via;
    if (old) old.rt.hidden?.();
    // within one item (it and its tabs): the item, then the tab shown, in the same step
    const base = v.via ?? v.key;
    const same = !!old && (old.key === base || old.via === base) && stack.includes(base);
    if (same && v.via) {
      const rest = stack.filter((k) => k !== v.key);
      stack = [...rest.slice(0, rest.lastIndexOf(base) + 1), v.key];
    } else if (same) stack = stack.slice(0, stack.lastIndexOf(base) + 1);
    else if (replace && stack.length) stack = [...stack.slice(0, stack.length - stepLen()).filter((k) => k !== v.key), v.key];
    else stack = [...stack.filter((k) => k !== v.key), v.key];
    prune();
    if (push && nav) ((same || replace) && old ? history.replaceState : history.pushState).call(history, { atf: stack }, '');
    host.classList.add('on');
    draw(true);
    return v;
  }
  function prune() {
    for (const k of views.keys()) if (!stack.includes(k)) views.get(k).rt.dispose?.(), views.delete(k);
  }
  function back() {
    cur()?.rt.hidden?.();
    stack = stack.slice(0, -stepLen());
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
      prune();
      host.classList.add('on');
      draw(true);
    }
  });

  /** Where the panel stands: beside the list it came from (`data-side=left`, `--d-left`), else on the right. */
  function place() {
    const v = cur();
    const left = v?.from && v.from !== 'right' ? beside(v.from) : null;
    if (left == null) return void (delete host.dataset.side, delete host.dataset.from);
    host.dataset.side = 'left';
    host.dataset.from = v.from;
    host.style.setProperty('--d-left', `${left}px`);
  }
  function draw(moved = false) {
    const v = cur();
    if (!v) return hide();
    place();
    const hd = head(v);
    // what it belongs to: the plan's colour on the panel's edge (as on the plan's box)
    hd.colour ? host.style.setProperty('--pl', hd.colour) : host.style.removeProperty('--pl');
    bar.replaceChildren(
      h('button', { class: 'icon', title: nav ? 'back (the browser’s back too)' : 'back', disabled: stack.length - stepLen() < 1 ? true : null, onclick: () => (nav ? history.back() : back()) }, '‹'),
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
      !nav ? '' : h('button', { class: 'icon', title: document.body.classList.contains('dwide') ? 'back to its width (f)' : host.dataset.side ? 'wider: over everything right of the list; the terminal stays (f)' : 'over all the panels: more room to read; the terminal stays (f)', 'aria-pressed': String(document.body.classList.contains('dwide')), onclick: toggleWide }, '⤢'),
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

  // resizing: the grip on its free edge (the left one; the right one beside a list)
  const grip = host.querySelector('.dgrip');
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const { left, right } = host.getBoundingClientRect();
    const parent = host.parentElement.getBoundingClientRect();
    const side = host.dataset.side === 'left';
    const move = (ev) => {
      const w = Math.round(Math.max(380, side ? Math.min(parent.right - left, ev.clientX - left) : Math.min(parent.width - 40, right - ev.clientX)));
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
    /** Back to the item a tab is of (its first tab): the same step. */
    toItem: (key) => views.has(key) && open(views.get(key)),
    place: () => cur() && place(),
    shows: (key) => cur()?.key === key,
    get: (key) => views.get(key),
  };
}
