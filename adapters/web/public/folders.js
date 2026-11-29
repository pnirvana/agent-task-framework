// A folder browser (the New plan page, the places in Settings): the folder shown as a path you
// can type in or paste (Enter, or a pause, goes there), its sub-folders to click into, ‹ ..
// to go up, "Use this folder" to pick the one shown. Its own element with its own state: the
// page around it can be drawn again without closing it.
import { h, api, q } from './util.js';

/**
 * A browser starting at `start` (default: home). `onUse(path)` when a folder is picked,
 * `onClose()` when it is closed. Returns {el, go(path)}.
 */
export function folderPicker({ start = '~', onUse, onClose }) {
  let seq = 0;
  let timer = null;
  let shown = null; // the folder listed: {path, parent, dirs, atf}
  const input = h('input', { class: 'field mono path-in', spellcheck: 'false', title: 'type or paste a path: Enter (or a pause) goes there' });
  const tag = h('span', { class: 'tag' });
  const list = h('div', { class: 'pl' });
  const use = h('button', { class: 'btn primary', onclick: () => onUse(shown && !shown.missing ? shown.path : input.value.trim()) }, 'Use this folder');
  const el = h(
    'div',
    { class: 'picker-box' },
    h('div', { class: 'ph' }, input, tag, use, h('button', { class: 'icon', title: 'close', onclick: () => onClose() }, '×')),
    list,
  );

  /** Show folder `p`; `typed`: it comes from the path field (what is being typed there stays). */
  async function go(p, typed = false) {
    const ask = String(p || '').trim() || '~';
    const my = ++seq;
    if (!typed) input.value = ask;
    try {
      const d = await api(`folders?${q({ path: ask })}`);
      if (my !== seq) return;
      shown = d;
      if (!typed) input.value = d.path; // what is typed stays as typed (a trailing / included)
      draw();
    } catch (e) {
      if (my !== seq) return;
      // not there (yet): it can still be used, and is created then
      shown = { path: ask, missing: true, error: e.message };
      draw();
    }
  }
  function draw() {
    tag.textContent = shown.missing ? 'not there yet: it will be created' : shown.atf ? 'an ATF project' : '';
    tag.className = `tag${shown.missing ? ' warn' : ''}`;
    if (shown.missing) return list.replaceChildren(h('span', { class: 'meta' }, /cannot read/.test(shown.error || '') && !/ENOENT/.test(shown.error) ? shown.error : 'No such folder.'));
    list.replaceChildren(
      shown.parent ? h('a', { class: 'pd', onclick: () => go(shown.parent) }, '‹ ..') : '',
      ...shown.dirs.map((n) => h('a', { class: `pd${n.startsWith('.') ? ' dim' : ''}`, title: `${shown.path}/${n}`, onclick: () => go(`${shown.path}/${n}`) }, `📁 ${n}`)),
      !shown.dirs.length ? h('span', { class: 'meta' }, 'no folders here') : '',
    );
  }
  // typing a path: there on Enter, or after a pause
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault(), clearTimeout(timer), go(input.value, true);
    if (e.key === 'Escape') e.stopPropagation(), onClose();
  });
  input.addEventListener('input', () => (clearTimeout(timer), (timer = setTimeout(() => go(input.value, true), 450))));
  go(start);
  return { el, go };
}
