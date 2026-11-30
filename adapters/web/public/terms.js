// Agent terminals: xterm.js on the agents' sessions in atf-sessiond, through one WebSocket
// to atf-web (which relays to the daemon). A terminal shows in the bottom panel or as an
// editor tab (it moves between them); several can be visible at once. Closing it, the
// tab or the browser leaves the agent running; reconnecting replays its screen.
import { Terminal } from './vendor/xterm/xterm.mjs';
import { FitAddon } from './vendor/xterm/addon-fit.mjs';
import { WebglAddon } from './vendor/xterm/addon-webgl.mjs';
import { menu, toast } from './util.js';

const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/**
 * Copy: ⌘C on a Mac; elsewhere ctrl+shift+C, or ctrl+C while text is selected (as Windows
 * Terminal: without a selection ctrl+C stays the interrupt). Paste: ⌘V; ctrl+V or ctrl+shift+V.
 */
// the key by its character or, where a remote client sends another one (a layout, a control
// character), by the physical key; Alt along with it only when it is not AltGr (Ctrl+Alt on Windows)
const keyIs = (e, ch) => e.key?.toLowerCase() === ch || e.code === `Key${ch.toUpperCase()}`;
const noAltGr = (e) => !e.altKey || !(e.getModifierState?.('AltGraph') ?? false);
const isCopy = (e, sel) => keyIs(e, 'c') && noAltGr(e) && (MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && (e.shiftKey || sel));
const isPaste = (e) => keyIs(e, 'v') && noAltGr(e) && (MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey);
let keyWatch = null; // the selection check: what keys with a modifier arrive in a terminal
/** Text to the clipboard: the clipboard API, else (http on another host: no API) the old copy command. */
function writeClipboard(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    const back = document.activeElement;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    ta.remove();
    back?.focus?.();
    ok ? resolve() : reject(new Error('copy refused'));
  });
}
function copyFrom(term) {
  const text = term.getSelection();
  if (!text) return false;
  writeClipboard(text).then(
    () => toast(`copied ${text.length < 60 ? `“${text.trim()}”` : `${text.split('\n').length} line${text.includes('\n') ? 's' : ''}`}`),
    () => toast('could not copy: the browser did not allow it', true),
  );
  return true;
}
function pasteInto(term) {
  if (!navigator.clipboard?.readText) return toast('pasting: this browser does not let the page read the clipboard (use its own Paste)', true);
  navigator.clipboard.readText().then(
    (t) => t && term.paste(t), // bracketed paste when the program asked for it
    () => toast('could not paste: the browser did not allow reading the clipboard', true),
  );
}

const css = getComputedStyle(document.documentElement);
const v = (n) => css.getPropertyValue(`--term-${n}`).trim();
const THEME_KEYS = ['background', 'foreground', 'cursor', 'selection', 'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
const theme = () => Object.fromEntries(THEME_KEYS.map((k) => [k === 'selection' ? 'selectionBackground' : k, v(k)]));

/** `onLeave()`: ctrl+] left a terminal. `onState(up)`: the connection. `onFocus(id|null)`. */
export function createTerms({ onLeave = () => {}, onState = () => {}, onFocus = () => {}, gpu = () => true, pointerX = () => 0 } = {}) {
  let ws = null;
  const open = new Map(); // session id -> {term, fit, el, attached, size}
  const send = (m) => ws?.readyState === 1 && ws.send(JSON.stringify(m));

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => {
      onState(true);
      for (const [id, t] of open) {
        t.el.querySelector('.banner')?.remove();
        t.attached = false;
        send({ op: 'attach', id });
      }
    };
    ws.onmessage = (e) => onEvent(JSON.parse(e.data));
    ws.onclose = () => {
      onState(false);
      for (const t of open.values()) if (!t.el.querySelector('.banner')) t.el.insertAdjacentHTML('beforeend', '<div class="banner">reconnecting…</div>');
      setTimeout(connect, 1000);
    };
  }

  function onEvent(m) {
    const t = open.get(m.id);
    if (!t) return;
    if (m.mirror) return mirrored(m.id, t, m);
    if (m.ev === 'replay') {
      t.term.reset();
      if (m.cols && m.rows) t.term.resize(m.cols, m.rows); // replay at the size it was written
      t.term.write(m.data, () => {
        t.attached = true;
        fit(m.id, true);
      });
      if (m.exited) t.term.write(`\r\n\x1b[2m[session ended: exit ${m.code}]\x1b[0m\r\n`);
    } else if (m.ev === 'out') t.term.write(m.data);
    else if (m.ev === 'exit') t.term.write(`\r\n\x1b[2m[session ended: exit ${m.code}]\x1b[0m\r\n`);
  }

  /**
   * A herdr pane (adapters/web/herdr.mjs): whole screens at herdr's size, drawn in place.
   * The browser does not size it (herdr does). Its font is the terminals' font size times
   * --term-mirror-scale (app.css); a pane bigger than the panel scrolls, and stays at its
   * bottom (where agents prompt) unless you scrolled away.
   */
  function mirrored(id, t, m) {
    const first = m.ev === 'replay' || !t.mirror;
    t.mirror = { cols: m.cols, rows: m.rows };
    if (first) {
      t.el.classList.add('mirror');
      t.term.reset();
      t.stick = true;
      t.el.onscroll = () => (t.stick = t.el.scrollTop + t.el.clientHeight >= t.el.scrollHeight - 4);
    }
    if (t.term.cols !== m.cols || t.term.rows !== m.rows) t.term.resize(m.cols, m.rows), fit(id, true);
    t.term.write(m.data, () => t.stick && (t.el.scrollTop = t.el.scrollHeight));
    t.attached = true;
  }

  // the symbols of shell prompts (Nerd Font icons) come from a font of their own, after it
  const FONT = "'JetBrains Mono', 'Symbols Nerd Font Mono', monospace";
  // weight and size from the stylesheet (--term-font-weight, --term-font-weight-bold, --term-font-size)
  const css = (name, dflt) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || dflt;
  const fontOpts = () => ({ fontFamily: FONT, fontWeight: css('--term-font-weight', '400'), fontWeightBold: css('--term-font-weight-bold', '700'), fontSize: Number(css('--term-font-size', '13')) });
  const fontReady = (() => {
    const o = fontOpts();
    return Promise.all([...[`${o.fontWeight} ${o.fontSize}px`, `${o.fontWeightBold} ${o.fontSize}px`, `italic ${o.fontWeight} ${o.fontSize}px`].map((f) => document.fonts.load(`${f} 'JetBrains Mono'`)), document.fonts.load(`${o.fontSize}px 'Symbols Nerd Font Mono'`, '\ue0b0')]).catch(() => {});
  })();

  function ensure(id) {
    if (open.has(id)) return open.get(id);
    const el = document.createElement('div');
    el.className = 'term';
    // macOptionClickForcesSelection: option+drag selects even while the program takes the mouse
    // (agents do); elsewhere xterm's own shift+drag does
    const term = new Terminal({ ...fontOpts(), theme: theme(), cursorBlink: true, scrollback: 10000, allowProposedApi: true, macOptionClickForcesSelection: true, altClickMovesCursor: false });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    const t = { term, fit: fitAddon, el, attached: false, size: '', opened: false };
    open.set(id, t);
    // ctrl+] leaves the terminal (as atf-sessions attach detaches): the page has the keys again
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && e.ctrlKey && (e.key === ']' || e.code === 'BracketRight')) {
        term.blur();
        onLeave(id);
        return false;
      }
      if (keyWatch && e.type === 'keydown' && (e.ctrlKey || e.metaKey || e.altKey) && !['Control', 'Meta', 'Alt', 'Shift', 'AltGraph'].includes(e.key))
        keyWatch({ key: e.key, code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, altGr: e.getModifierState?.('AltGraph') ?? false, copy: isCopy(e, term.hasSelection()), paste: isPaste(e), selection: term.hasSelection() });
      // copy and paste, ours: the selection to the clipboard, the clipboard in (no double paste)
      if (isCopy(e, term.hasSelection())) {
        if (e.type === 'keydown' && term.hasSelection()) (e.preventDefault(), copyFrom(term));
        return false; // never to the program (ctrl+C alone stays its interrupt)
      }
      // paste: the browser's own paste event (no clipboard permission needed) reaches xterm's
      // input, which pastes it (bracketed when the program asked); the key itself is not sent
      if (isPaste(e)) return false;
      return true;
    });
    // OSC 52: a program copies (pi selects with the mouse and copies itself): to the clipboard,
    // as a native terminal does; reading the clipboard this way ('?') is not answered
    term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(';') + 1);
      if (!b64 || b64 === '?') return true;
      try {
        const text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        if (text) writeClipboard(text).then(() => toast(`copied ${text.length < 60 ? `“${text.trim()}”` : `${text.split('\n').length} lines`}`), () => toast('the program copied, but the browser did not allow the clipboard', true));
      } catch {}
      return true;
    });
    // a right click: copy (with a selection) and paste
    el.addEventListener('contextmenu', (e) =>
      menu(e, [
        { label: 'Copy', key: MAC ? '⌘C' : 'ctrl+C', run: () => copyFrom(term) || toast(`nothing selected: drag, or ${MAC ? 'option' : 'shift'}+drag over a program that takes the mouse (pi copies what you drag itself)`, true) },
        { label: 'Paste', key: MAC ? '⌘V' : 'ctrl+V', run: () => (pasteInto(term), term.focus()) },
      ]),
    );
    term.onData((data) => send({ op: 'input', id, data }));
    term.onBinary((data) => send({ op: 'input', id, data }));
    term.textarea?.addEventListener?.('focus', () => onFocus(id));
    new ResizeObserver(() => fit(id)).observe(el);
    send({ op: 'attach', id });
    return t;
  }

  /** xterm opens once it is in the document (it measures its cells there). */
  function realize(t, id) {
    if (t.opened) return;
    t.term.open(t.el);
    t.opened = true;
    // a pointer shifted by the desktop (a remote session: clicks land a few pixels off the
    // arrow): this browser's offset is added where xterm reads the mouse (selection, mouse
    // reports to programs). Settings › This browser › Pointer offset; the selection check measures it.
    const ms = t.term._core?._mouseService;
    if (ms && !ms.__atfShifted) {
      const shift = (e) => (pointerX() ? { clientX: e.clientX + pointerX(), clientY: e.clientY } : e);
      const gc = ms.getCoords.bind(ms);
      const gr = ms.getMouseReportCoords.bind(ms);
      ms.getCoords = (e, ...rest) => gc(shift(e), ...rest);
      ms.getMouseReportCoords = (e, ...rest) => gr(shift(e), ...rest);
      ms.__atfShifted = true;
    }
    // drawn by the GPU (WebGL: box-drawing characters without gaps), unless this browser's
    // settings say the browser draws them (Settings › This browser › Terminal drawing)
    if (gpu())
    try {
      const gl = new WebglAddon(); // draws box-drawing characters itself: lines without gaps
      gl.onContextLoss(() => gl.dispose());
      t.term.loadAddon(gl);
      t.gl = true;
    } catch (e) {
      console.warn('atf: WebGL renderer unavailable, using the DOM renderer', e);
    }
    t.term.textarea?.addEventListener('focus', () => onFocus(id));
    t.term.textarea?.addEventListener('blur', () => onFocus(null));
    // a terminal opened before the font arrived measured and drew a fallback font: once it is
    // loaded, set the font again (xterm measures anew, the renderer redraws its glyphs)
    fontReady.then(() => {
      t.term.options.fontFamily = 'monospace';
      t.term.options.fontFamily = FONT;
      fit(id, true);
    });
  }

  function fit(id, force = false) {
    const t = open.get(id);
    if (!t || !t.attached || !t.el.isConnected || !t.el.offsetWidth || !t.el.offsetHeight) return;
    if (t.mirror) {
      // herdr's size, the terminals' font times --term-mirror-scale; the panel scrolls
      const scale = Number(css('--term-mirror-scale', '1')) || 1;
      const size = Math.max(6, Math.round(fontOpts().fontSize * scale));
      if (size !== t.term.options.fontSize) t.term.options.fontSize = size;
      if (t.stick) t.el.scrollTop = t.el.scrollHeight;
      return;
    }
    t.fit.fit();
    const size = `${t.term.cols}x${t.term.rows}`;
    if (force || size !== t.size) (t.size = size), send({ op: 'resize', id, cols: t.term.cols, rows: t.term.rows });
  }

  return {
    connect,
    /** Show session `id` in `host` (the panel, or an editor tab's page): moved there if it was elsewhere. */
    place(id, host, { focus = false } = {}) {
      const t = ensure(id);
      if (t.el.parentNode !== host) host.append(t.el);
      for (const el of host.querySelectorAll(':scope > .term')) el.classList.toggle('on', el === t.el);
      realize(t, id);
      requestAnimationFrame(() => {
        fit(id, true);
        t.term.refresh(0, t.term.rows - 1);
        if (focus) t.term.focus();
      });
    },
    /** Hide whatever shows in `host`. */
    clear(host) {
      for (const el of host.querySelectorAll(':scope > .term')) el.classList.remove('on');
    },
    focus: (id) => open.get(id)?.term.focus(),
    /** The selection check: fn(key) for each key with a modifier pressed in a terminal (null: stop). */
    watchKeys: (fn) => (keyWatch = fn),
    /**
     * The shown terminal's measures (the selection check): {renderer, dpr, fontSize, charW,
     * cellW, cols}; onDrag({pressedCell, startCell}) after the next mouse press in it.
     */
    measure(onDrag) {
      const t = [...open.values()].find((x) => x.el.classList.contains('on') && x.el.isConnected);
      if (!t) return null;
      const core = t.term._core;
      const cell = core._renderService?.dimensions?.css?.cell || {};
      const scr = t.el.querySelector('.xterm-screen');
      const pad = scr ? parseFloat(getComputedStyle(scr).paddingLeft) || 0 : 0;
      if (onDrag && scr)
        t.el.addEventListener(
          'mousedown',
          (e) => {
            const at = (e.clientX + pointerX() - scr.getBoundingClientRect().left - pad) / cell.width;
            const row = Math.floor((e.clientY - scr.getBoundingClientRect().top) / cell.height);
            const buf = t.term.buffer.active;
            const line = buf.getLine(buf.viewportY + row)?.translateToString(false) ?? '';
            const c = Math.floor(at);
            const around = [-2, -1, 0, 1, 2].map((d) => ({ cell: c + d, ch: line[c + d] ?? '' })).filter((x) => x.cell >= 0);
            const up = () => (removeEventListener('mouseup', up), setTimeout(() => onDrag({ pressedCell: at, startCell: t.term.getSelectionPosition()?.start?.x ?? null, around }), 50));
            addEventListener('mouseup', up);
          },
          { once: true, capture: true },
        );
      return { renderer: t.gl ? 'GPU (WebGL)' : 'browser (DOM)', dpr: devicePixelRatio, fontSize: t.term.options.fontSize, charW: core._charSizeService?.width, cellW: cell.width, pad, cols: t.term.cols };
    },
    /** Type `data` into session `id` (as if typed in its terminal). */
    input: (id, data) => (ensure(id), send({ op: 'input', id, data })),
    /** Where session `id` shows now (its element's parent), or null. */
    hostOf: (id) => open.get(id)?.el.parentNode ?? null,
    /** Stop watching sessions that are gone (detaches from them). */
    keep(ids) {
      for (const [id, t] of open)
        if (!ids.has(id)) {
          send({ op: 'detach', id });
          t.term.dispose();
          t.el.remove();
          open.delete(id);
        }
    },
    refit() {
      for (const id of open.keys()) fit(id, true);
    },
    /** This browser's terminal font changed (--term-font-size / -weight): the terminals take it. */
    refont() {
      const o = fontOpts();
      for (const [id, t] of open) {
        t.term.options.fontWeight = o.fontWeight;
        t.term.options.fontWeightBold = o.fontWeightBold;
        if (!t.mirror) t.term.options.fontSize = o.fontSize;
        fit(id, true);
      }
    },
    /** The theme changed: the terminals take its colours (--term-*). */
    retheme() {
      for (const t of open.values()) t.term.options.theme = theme();
    },
  };
}
