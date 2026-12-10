// vi keys in the page's text fields ([web] vi_mode in your settings), with the board's own
// vi engine (adapters/herdr/lib/textfield.mjs, served as textfield.mjs). Every textarea and
// text input, workspaces' included; a field opts out with data-vi="off" (and terminals).
// A field starts in insert mode, where the browser edits as usual; esc → normal mode, where
// keys go to the engine. In normal mode ⏎ sends (as ⌘/ctrl+⏎ in a textarea, as ⏎ in an
// input) and esc does what esc does in the field (cancel, close).
import { textField, keyField, fieldText, fieldMode } from './textfield.mjs';

let on = false;
const fields = new WeakMap(); // element → the engine's field (its undo history kept across modes)
const normal = (el) => fields.get(el)?.vim.mode !== undefined && fields.get(el).vim.mode !== 'insert';
let badge = null;

export const viOn = () => on;
export function setVi(v) {
  on = !!v;
  if (!on) for (const el of document.querySelectorAll('.vi-normal, .vi-visual')) toInsert(el);
  showMode(document.activeElement);
}

const TEXT_TYPES = new Set(['text', 'search', 'url', 'email', '']);
function editable(el) {
  if (!el || el.readOnly || el.disabled || el.closest('[data-vi="off"], .xterm')) return false;
  if (el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && TEXT_TYPES.has((el.getAttribute('type') || '').toLowerCase());
}

/** The key as the terminal would send it (the engine's language), or null: not for vi. */
function keyOf(e) {
  if (e.metaKey || e.isComposing) return null;
  const named = { Escape: '\x1b', Enter: '\r', Backspace: '\x7f', Delete: '\x1b[3~', ArrowLeft: '\x1b[D', ArrowRight: '\x1b[C', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', Home: '\x1b[H', End: '\x1b[F' }[e.key];
  if (named) return e.ctrlKey || e.altKey ? null : named;
  if (e.ctrlKey && !e.altKey && /^[a-z]$/i.test(e.key)) return String.fromCharCode(e.key.toLowerCase().charCodeAt(0) - 96);
  if (e.ctrlKey) return null;
  return [...e.key].length === 1 ? e.key : null;
}

/** The field's text into the engine (it may have changed since: typing, a send cleared it). */
function sync(el) {
  let f = fields.get(el);
  const text = el.value;
  if (!f) {
    f = textField(text, { multiline: el.tagName === 'TEXTAREA', vi: true });
    fields.set(el, f);
  } else if (fieldText(f) !== text) {
    // what insert mode typed is one undo step (the engine's own, when vi's i / a / o … began it)
    if (!f.vim.group) f.undo.push({ chars: [...f.chars], pos: f.pos });
    f.redo = [];
    f.chars = [...text];
  }
  // where the browser's cursor is (a click moves it); a block cursor selects one character
  const s = el.selectionStart ?? f.pos;
  const visual = f.vim.mode === 'visual' || f.vim.mode === 'vline';
  if (!visual && !(el.selectionEnd === s + 1 && s === f.pos)) f.pos = Math.min(s, f.chars.length);
  return f;
}

/** The engine's text and cursor back into the field. */
function draw(el, f) {
  const text = fieldText(f);
  // offsets: the engine counts characters, the field UTF-16 units
  const at = (p) => f.chars.slice(0, p).join('').length;
  if (el.value !== text) {
    el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const v = f.vim;
  if (v.mode === 'insert') el.setSelectionRange(at(f.pos), at(f.pos));
  else if (v.mode === 'visual' || v.mode === 'vline') {
    let a = Math.min(v.anchor, f.pos);
    let b = Math.max(v.anchor, f.pos) + 1;
    if (v.mode === 'vline') {
      while (a > 0 && f.chars[a - 1] !== '\n') a--;
      while (b < f.chars.length && f.chars[b - 1] !== '\n') b++;
    }
    el.setSelectionRange(at(a), at(Math.min(b, f.chars.length)), f.pos < v.anchor ? 'backward' : 'forward');
  } else {
    const end = f.pos < f.chars.length && f.chars[f.pos] !== '\n' ? f.pos + 1 : f.pos;
    el.setSelectionRange(at(f.pos), at(end));
  }
  el.classList.toggle('vi-normal', v.mode === 'normal');
  el.classList.toggle('vi-visual', v.mode === 'visual' || v.mode === 'vline');
  showMode(el);
}

/** Back to insert mode (vi off, the field left, esc in normal mode); the undo history stays. */
function toInsert(el) {
  el.classList.remove('vi-normal', 'vi-visual');
  const f = fields.get(el);
  if (f) (f.vim.mode = 'insert'), (f.vim.buf = []);
  showMode(el);
}

/** The mode in a band of its own in the focused field (below a textarea's text, right of an
 *  input's), so it never covers text, and kept there when the page or a panel scrolls. */
function showMode(el) {
  const f = el && fields.get(el);
  const text = on && editable(el) && el === document.activeElement ? (f ? fieldMode(f) : 'INSERT') : null;
  if (!text) return hideMode();
  badge ??= Object.assign(document.createElement('div'), { id: 'vi-mode' });
  badge.textContent = `-- ${text} --`;
  badge.dataset.mode = text.split(' ')[0].toLowerCase();
  if (!badge.isConnected) document.body.append(badge);
  if (shownIn !== el) {
    hideMode(true);
    shownIn = el;
    const cs = getComputedStyle(el);
    if (el.tagName === 'TEXTAREA') el.style.setProperty('--vi-bw', cs.borderBottomWidth), el.style.setProperty('--vi-bc', cs.borderBottomColor);
    else el.style.setProperty('--vi-pr', cs.paddingRight);
    el.classList.add('vi-room');
    (sized ??= new ResizeObserver(() => placeMode())).observe(el);
  }
  el.style.setProperty('--vi-w', `${badge.offsetWidth}px`);
  placeMode();
}
let shownIn = null; // the field with the band
let sized = null;
const BAND = 16; // px below a textarea's text (#vi-mode is 14 high)
function hideMode(keepBadge) {
  if (!keepBadge) badge?.remove();
  if (!shownIn) return;
  shownIn.classList.remove('vi-room');
  for (const v of ['--vi-bw', '--vi-bc', '--vi-pr', '--vi-w']) shownIn.style.removeProperty(v);
  sized?.unobserve(shownIn);
  shownIn = null;
}
function placeMode() {
  const el = shownIn;
  if (!el || !badge?.isConnected) return;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const w = badge.offsetWidth, h = badge.offsetHeight;
  const x = r.right - parseFloat(cs.borderRightWidth) - w - 4;
  const y = el.tagName === 'TEXTAREA' ? r.bottom - parseFloat(cs.getPropertyValue('--vi-bw') || 0) - BAND + (BAND - h) / 2 : r.top + (r.height - h) / 2;
  badge.style.left = `${x}px`;
  badge.style.top = `${y}px`;
  // scrolled out of its panel or under something: not shown
  const at = document.elementFromPoint(x + w / 2, y + h / 2);
  badge.style.visibility = at === el ? '' : 'hidden';
}
addEventListener('scroll', () => placeMode(), { capture: true, passive: true });
addEventListener('resize', () => placeMode());

addEventListener(
  'keydown',
  (e) => {
    const el = e.target;
    if (!on || !e.isTrusted || !editable(el)) return; // (not the ⏎ sent below)
    const k = keyOf(e);
    if (!normal(el)) {
      // insert mode: the browser edits; esc goes to normal mode (and nowhere else)
      if (k !== '\x1b') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const g = sync(el);
      last = { el, f: g };
      keyField(g, '\x1b');
      return draw(el, g);
    }
    if (k === null) {
      // ⌘ keys, Tab, modifiers alone: the browser's (a lone modifier is not a key for vi)
      return;
    }
    const f = sync(el);
    last = { el, f };
    const res = keyField(f, k);
    if (res === 'cancel') return toInsert(el); // the field's own esc follows // esc in normal mode: the field's own esc
    e.preventDefault();
    e.stopImmediatePropagation();
    if (res === 'submit') {
      // as sending is done in this field: ⌘/ctrl+⏎ in a textarea, ⏎ in an input
      const opts = { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, ctrlKey: el.tagName === 'TEXTAREA' };
      return void el.dispatchEvent(new KeyboardEvent('keydown', opts));
    }
    draw(el, f);
    if (f.vim.mode === 'insert') showMode(el);
  },
  true,
);
// typing while in normal mode would replace the block cursor's character: not vi's
addEventListener('beforeinput', (e) => on && normal(e.target) && e.inputType !== 'insertFromPaste' && e.preventDefault(), true);
// A redraw replaces a field with a new one (same text, focus and cursor restored): the new one
// takes over the old one's mode and undo history, else typing would land in insert mode.
let last = null; // the field last used: {el, f}
addEventListener(
  'focusin',
  (e) => {
    if (!on) return;
    const el = e.target;
    if (last && last.el !== el && !last.el.isConnected && !fields.has(el) && editable(el) && el.value === fieldText(last.f)) {
      fields.set(el, last.f);
      last = { el, f: last.f };
      if (normal(el)) return draw(el, last.f);
    }
    showMode(el);
  },
  true,
);
addEventListener(
  'focusout',
  (e) => {
    const el = e.target;
    hideMode();
    if (!fields.has(el)) return;
    // left for good (not replaced by a redraw: then it is gone from the page)
    setTimeout(() => el.isConnected && document.activeElement !== el && toInsert(el));
  },
  true,
);
