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
  const send = (m) => (m.op !== 'input' && m.op !== 'list' && note(m.op, m.id, m.cols ? `${m.cols}x${m.rows}` : ''), ws?.readyState === 1 && ws.send(JSON.stringify(m)));
  // what the terminals did, the last 200 (for a hiccup: atfTerms() in the browser's console)
  const trail = [];
  const note = (what, id, more = '') => (trail.push(`${new Date().toISOString().slice(11, 23)} ${what} ${id ?? ''} ${more}`), trail.length > 200 && trail.shift());
  window.atfTerms = () => console.log(trail.join('\n'));

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => {
      onState(true);
      // the terminals shown attach again now, the others once shown (each replays its
      // history: all at once over a slow connection made the one you look at wait)
      for (const [id, t] of open) {
        t.el.querySelector('.banner')?.remove();
        t.attached = false;
        t.asked = false;
        if (shown(t)) attach(id, t);
      }
    };
    ws.onmessage = (e) => onEvent(JSON.parse(e.data));
    ws.onclose = () => {
      note('disconnected');
      onState(false);
      for (const t of open.values()) if (!t.el.querySelector('.banner')) t.el.insertAdjacentHTML('beforeend', '<div class="banner">reconnecting…</div>');
      setTimeout(connect, 1000);
    };
  }

  const shown = (t) => t.el.isConnected && t.el.classList.contains('on');
  function attach(id, t) {
    if (t.asked) return;
    t.asked = true;
    send({ op: 'attach', id });
  }

  function onEvent(m) {
    // the sessions' real sizes (asked by the check below)
    if (m.ev === 'sessions') {
      for (const x of m.list || []) {
        const u = open.get(x.id);
        if (u && x.cols) u.remote = `${x.cols}x${x.rows}`;
      }
      return;
    }
    const t = open.get(m.id);
    if (!t) return;
    if (m.mirror) return mirrored(m.id, t, m);
    if (m.ev === 'replay') {
      note('replay', m.id, `${m.cols}x${m.rows} ${m.data.length} chars`);
      t.term.reset();
      t.cause = `its history re-loaded at the session's ${m.cols}x${m.rows}`;
      if (m.cols && m.rows) t.term.resize(m.cols, m.rows), (t.remote = `${m.cols}x${m.rows}`); // replay at the size it was written
      t.term.write(m.data, () => {
        t.attached = true;
        fit(m.id, true);
      });
      if (m.exited) t.term.write(`\r\n\x1b[2m[session ended: exit ${m.code}]\x1b[0m\r\n`);
    } else if (m.ev === 'out') t.term.write(m.data);
    else if (m.ev === 'size') t.remote = `${m.cols}x${m.rows}`; // another browser resized it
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
    note('new', id);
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
    term.onResize(({ cols }) => {
      if (t.prevCols && cols < t.prevCols - 1 && !t.mirror) narrowed(id, t, t.prevCols, cols);
      t.prevCols = cols;
    });
    term.onData((data) => (claim(id, t), send({ op: 'input', id, data })));
    term.onBinary((data) => send({ op: 'input', id, data }));
    term.textarea?.addEventListener?.('focus', () => onFocus(id));
    // a layout that changes (a panel sliding in, a window dragged) resizes the program once,
    // when it settles, not at every step (each step made the agent redraw, narrow for a moment)
    let settle = null;
    new ResizeObserver(() => (clearTimeout(settle), (settle = setTimeout(() => fit(id), 120)))).observe(el);
    return t;
  }

  /** xterm opens once it is in the document (it measures its cells there). */
  function realize(t, id) {
    if (t.opened) return;
    t.term.open(t.el);
    t.opened = true;
    // the characters measured anew (narrower or wider) without a change of columns: the grid's
    // width changes with them. Said on the terminal, as a narrower one is.
    const rs = t.term._core?._renderService;
    rs?.onDimensionsChange?.((d) => {
      const w = d?.css?.cell?.width;
      if (!w) return;
      if (t.cellW && Math.abs(w - t.cellW) > 0.05) {
        const fonts = ['JetBrains Mono', 'Symbols Nerd Font Mono'].map((f) => `${f}: ${document.fonts.check(`${t.term.options.fontSize}px '${f}'`) ? 'loaded' : 'not loaded'}`).join(', ');
        const why = `characters measured ${w < t.cellW ? 'narrower' : 'wider'} ${t.cellW.toFixed(2)} → ${w.toFixed(2)} px, ${t.term.cols} columns (${fonts}; renderer ${t.gl ? 'GPU' : 'browser'})`;
        note('cells', id, why);
        say(t, why);
      }
      t.cellW = w;
    });
    // the grid's own width against its element's: smaller with the columns unchanged
    const screen = t.el.querySelector('.xterm-screen');
    if (screen)
      new ResizeObserver(() => {
        const sw = screen.getBoundingClientRect().width;
        if (t.screenW && sw < t.screenW - 8 && t.term.cols === t.screenCols && t.el.offsetWidth) {
          const why = `the grid ${Math.round(t.screenW)} → ${Math.round(sw)} px with ${t.term.cols} columns (cells ${cellW(t).toFixed(2)} px)`;
          note('grid', id, why);
          say(t, why);
        }
        if (sw) (t.screenW = sw), (t.screenCols = t.term.cols);
      }).observe(screen);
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
    t.cause = narrowedBy(t);
    t.fit.fit();
    t.cause = null;
    const size = `${t.term.cols}x${t.term.rows}`;
    if (t.term.cols >= (t.widest ?? 0)) (t.widest = t.term.cols), (t.good = layoutOf(t));
    // only the window in use sets the session's size: another page showing it (a tab, a window
    // in the background, a browser elsewhere) would else resize it to its own, in turns
    if ((force || size !== t.size) && size !== t.remote && document.hasFocus()) (t.size = t.remote = size), send({ op: 'resize', id, cols: t.term.cols, rows: t.term.rows });
    else t.size = size;
  }
  // ---- why a terminal got narrower: said on the terminal itself for a while (a hiccup at
  // work cannot be copied out: a few words to read beat a log)
  const nameOf = (e) => e.tagName.toLowerCase() + (e.id ? `#${e.id}` : '') + (e.classList[0] ? `.${e.classList[0]}` : '');
  const cellW = (t) => t.term._core?._renderService?.dimensions?.css?.cell?.width ?? 0;
  /** The widths of the terminal's element and the elements around it, and its cells' width. */
  function layoutOf(t) {
    const chain = [];
    for (let e = t.el; e && e !== document.body; e = e.parentElement) chain.push([nameOf(e), Math.round(e.getBoundingClientRect().width)]);
    return { chain, cell: cellW(t), win: innerWidth };
  }
  /** What is narrower now than when the terminal last had its full width. */
  function narrowedBy(t) {
    const g = t.good;
    if (!g) return null;
    const now = layoutOf(t);
    if (now.win !== g.win) {
      if (Date.now() - winAt < 2000 && now.win < g.win) return `the window ${g.win} → ${now.win} px`;
      // the window changed a while ago: widths from before it say nothing now
      t.good = now;
      t.widest = 0;
      return null;
    }
    // the outermost element that got narrower (the ones inside follow it)
    for (let i = now.chain.length - 1; i >= 0; i--) {
      const was = g.chain[i];
      if (was && was[0] === now.chain[i][0] && now.chain[i][1] < was[1] - 2) return `${now.chain[i][0]} ${was[1]} → ${now.chain[i][1]} px`;
    }
    if (now.cell > g.cell + 0.01) return `the characters measured wider ${g.cell.toFixed(2)} → ${now.cell.toFixed(2)} px`;
    return null;
  }
    // back in this window: the terminals shown take its size again
  addEventListener('focus', () => {
    for (const [id, t] of open) if (shown(t) && !t.mirror) claim(id, t);
  });
  let winAt = 0; // when the window's size last changed
  addEventListener('resize', () => (winAt = Date.now()));
  function narrowed(id, t, from, to) {
    const why = t.cause || narrowedBy(t) || 'not a layout change, a history re-load or wider characters';
    note('narrower', id, `${from} → ${to} cols: ${why}`);
    say(t, `narrower (${from} → ${to} columns): ${why}`);
  }
  /** A line on the terminal, for 30 s. */
  function say(t, text) {
    let el = t.el.querySelector(':scope > .why');
    if (!el) t.el.append((el = Object.assign(document.createElement('div'), { className: 'why' })));
    el.textContent = text;
    clearTimeout(t.whyT);
    t.whyT = setTimeout(() => el.remove(), 30000);
  }

  /**
   * Every few seconds, the terminal shown: the width it has against the panel's, the size its
   * session has against the one it shows (asked from the daemon). A difference, whatever made
   * it, is put right: a terminal does not stay narrow.
   */
  setInterval(() => {
    if (document.hidden || ws?.readyState !== 1) return;
    for (const [id, t] of open) {
      if (t.mirror || !t.attached || !shown(t) || !t.el.offsetWidth) continue;
      const d = t.fit.proposeDimensions();
      const want = d && `${d.cols}x${d.rows}`;
      if (want && want !== `${t.term.cols}x${t.term.rows}`) note('heal', id, `${t.term.cols}x${t.term.rows} → ${want}`), fit(id, true);
      else if (t.size && t.remote && t.size !== t.remote && document.hasFocus()) note('heal', id, `session ${t.remote} → ${t.size}`), (t.remote = null), fit(id, true);
    }
    send({ op: 'list' });
  }, 3000);

  /**
   * Typing into a terminal another browser resized (its own width): it takes this one's size
   * again. Only then: two browsers showing one agent no longer resize it in turns.
   */
  function claim(id, t) {
    if (t.mirror || !t.attached || t.size === t.remote || !t.size) return;
    const [cols, rows] = t.size.split('x').map(Number);
    t.remote = t.size;
    send({ op: 'resize', id, cols, rows });
  }

  return {
    connect,
    /** Show session `id` in `host` (the panel, or an editor tab's page): moved there if it was elsewhere. */
    place(id, host, { focus = false } = {}) {
      const t = ensure(id);
      if (t.el.parentNode !== host) host.append(t.el);
      for (const el of host.querySelectorAll(':scope > .term')) el.classList.toggle('on', el === t.el);
      realize(t, id);
      attach(id, t);
      requestAnimationFrame(() => {
        // not attached yet (its history on the way): the panel's width already, not xterm's 80
        if (!t.attached && !t.mirror && t.el.offsetWidth) t.fit.fit();
        fit(id);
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
      // gone from the plans' data for a minute: a moment's gap in it (a refresh) would else
      // throw the terminal away, and showing it again re-load its whole history
      const now = Date.now();
      for (const [id, t] of open) {
        if (ids.has(id)) {
          t.missing = 0;
          continue;
        }
        t.missing ||= now;
        if (now - t.missing < 60000 && t.el.isConnected) continue;
        send({ op: 'detach', id });
        note('dropped', id);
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
