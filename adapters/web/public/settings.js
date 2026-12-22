// Settings, in the details panel: this browser's (kept in the browser), yours
// (~/.config/atf/config.toml), herdr's plugin config, and a project's (.atf/config.toml).
// The form comes from the server's description of each file's settings (src/settings.mjs).
// As in a usual settings dialog, a change applies at once: a choice when made, a text when
// you leave the field (or press Enter); atf-web checks it and writes it with the file's
// comments kept. "Edit the file" edits it as text (saved with its button). A view keeps its
// form while the cockpit refreshes; it is drawn anew when it loads or a change is saved.
import { h, api, q, toast } from './util.js';
import { folderPicker } from './folders.js';
import { setVi } from './vi.js';

let ctx = null; // {projects(), themes, applyTheme(id), look(), setLook(look), openScope(), refresh(view), resetLayout()}
export const initSettings = (c) => (ctx = c);

/** The views' tabs: [scope, label]. */
export const SCOPE_TABS = [
  ['browser', 'This browser'],
  ['user', 'Yours'],
  ['herdr', 'herdr'],
  ['project', 'Project'],
];

/** Draw settings view `v` ({scope, root?}) into `el`: its form as it was, unless stale. */
export function settingsPage(v, el) {
  const rt = v.rt;
  if (rt.page && !rt.stale) {
    if (el.firstChild !== rt.page) el.replaceChildren(rt.page);
    return;
  }
  rt.stale = false;
  // the field being worked in keeps the focus across the redraw
  const k = document.activeElement?.dataset?.k;
  rt.page = h('div', { class: 'page settings' }, build(v));
  el.replaceChildren(rt.page);
  if (k) rt.page.querySelector(`[data-k="${CSS.escape(k)}"]`)?.focus();
}
const redraw = (v) => ((v.rt.stale = true), ctx.refresh(v));

function build(v) {
  if (v.scope === 'browser') return browserForm(v);
  if (v.scope === 'project' && !v.root) {
    const ps = ctx.projects();
    return [h('h1', {}, 'Project settings'), ps.length ? projectPicker(v) : h('p', { class: 'meta' }, 'No projects known yet.')];
  }
  const rt = v.rt;
  if (!rt.data && !rt.loading) {
    rt.loading = api(`settings?${q({ scope: v.scope, root: v.root })}`)
      .then((d) => (rt.data = d))
      .catch((e) => (rt.failed = e.message))
      .finally(() => ((rt.loading = null), redraw(v)));
  }
  if (rt.failed) return h('p', { class: 'meta err' }, rt.failed);
  if (!rt.data) return h('p', { class: 'meta' }, 'loading…');
  return rt.fileMode ? fileForm(v) : fileSettings(v);
}

// ---------------------------------------------------------------- this browser
function browserForm(v) {
  const look = ctx.look();
  const set = (k, val) => (ctx.setLook({ ...ctx.look(), [k]: val }), redraw(v));
  return [
    h('h1', {}, 'This browser'),
    h('p', { class: 'meta' }, 'Kept in this browser only (the theme is in Yours: every browser). Changes apply at once.'),
    section('Terminals', [
      row('Terminal font size', number(look.fontSize, 9, 24, 1, (x) => set('fontSize', x)), look.fontSize === 13 ? 'default' : 'this browser’s', 'The terminals’ font, in pixels (default 13).'),
      row(
        'Terminal font weight',
        h('select', { class: 'field', onchange: (e) => set('fontWeight', Number(e.target.value)) }, [200, 300, 400].map((w) => h('option', { value: w, selected: look.fontWeight === w ? true : null }, { 200: 'ExtraLight (200)', 300: 'Light (300)', 400: 'Regular (400)' }[w]))),
        look.fontWeight === 200 ? 'default' : 'this browser’s',
        'Light themes may read better with Light or Regular.',
      ),
      row(
        'Terminal drawing',
        h('select', { class: 'field', onchange: (e) => set('gpu', e.target.value === 'gpu') }, h('option', { value: 'gpu', selected: look.gpu !== false ? true : null }, 'GPU (WebGL)'), h('option', { value: 'dom', selected: look.gpu === false ? true : null }, 'the browser (DOM)')),
        look.gpu === false ? 'this browser’s' : 'default',
        'Who draws the terminals. The browser: slower with a lot of output; try it if a selection starts a letter off. For terminals opened after the change (reload the page for all).',
      ),
      row(
        'Pointer offset (px)',
        number(look.pointerX ?? 0, -40, 40, 0.1, (x) => set('pointerX', x)),
        look.pointerX ? 'this browser’s' : 'default',
        'Where a remote desktop shifts clicks off the arrow: added to the mouse position in the terminals (selection). Measure it with ⌘K › Terminal: check the selection. 0: none.',
      ),
      row('herdr panes, scale', number(look.mirrorScale, 0.5, 1.5, 0.05, (x) => set('mirrorScale', x)), look.mirrorScale === 1 ? 'default' : 'this browser’s', 'Mirrored herdr panes: their font, times the terminals’ (they scroll when bigger).'),
    ]),
    windowSection(),
    section('Layout', [row('Panels', h('button', { class: 'btn', onclick: () => ctx.resetLayout() }, 'Reset the layout'), '', 'Back to the layout as it comes: the sizes of the panels and the terminal, what is hidden, folded or slid in, in every workspace (also ⌘K › Reset the layout). Kept as you leave it otherwise. Your theme and what is open stay.')]),
  ];
}
/**
 * atf in a window of its own (no tabs, no address bar): installed as an app where the browser
 * allows it; else (a company policy: WebAppInstallByUserEnabled) Chrome in app mode, from a
 * shortcut the user makes (the steps shown).
 */
/** The page's icon (icon.svg) as a Windows icon file (PNG images in an .ico), downloaded. */
async function downloadIco() {
  try {
    const img = new Image();
    img.src = 'icon.svg';
    await img.decode();
    const sizes = [16, 24, 32, 48, 64, 256];
    const pngs = await Promise.all(
      sizes.map(async (n) => {
        const c = Object.assign(document.createElement('canvas'), { width: n, height: n });
        c.getContext('2d').drawImage(img, 0, 0, n, n);
        return new Uint8Array(await (await new Promise((r) => c.toBlob(r, 'image/png'))).arrayBuffer());
      }),
    );
    // ICONDIR (6 bytes), an ICONDIRENTRY (16) per image, then the PNGs
    const head = new DataView(new ArrayBuffer(6 + 16 * sizes.length));
    head.setUint16(2, 1, true); // type: icon
    head.setUint16(4, sizes.length, true);
    let off = head.byteLength;
    sizes.forEach((n, i) => {
      const e = 6 + 16 * i;
      head.setUint8(e, n >= 256 ? 0 : n);
      head.setUint8(e + 1, n >= 256 ? 0 : n);
      head.setUint16(e + 4, 1, true); // planes
      head.setUint16(e + 6, 32, true); // bits per pixel
      head.setUint32(e + 8, pngs[i].length, true);
      head.setUint32(e + 12, off, true);
      off += pngs[i].length;
    });
    const a = h('a', { href: URL.createObjectURL(new Blob([head, ...pngs], { type: 'image/x-icon' })), download: 'ATF.ico' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } catch (e) {
    toast(`could not make the icon: ${e.message}`, true);
  }
}
function windowSection() {
  const url = `${location.origin}/`;
  const standalone = matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches;
  const target = `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --app=${url}`;
  const rows = [];
  const overlay = matchMedia('(display-mode: window-controls-overlay)').matches;
  if (standalone)
    return section('A window of its own', [
      row('Now', h('span', {}, overlay ? 'atf runs in a window of its own, its top bar in the title bar.' : 'atf runs in a window of its own.'), '', 'Chrome’s ⌄ (or ⌃) in the title bar switches between atf’s top bar in the title bar and a title bar of its own. ⛶ in the top bar: the whole screen.'),
    ]);
  if (ctx.installPrompt?.()) rows.push(row('Install', h('button', { class: 'btn', onclick: () => ctx.install() }, 'Install atf as an app'), '', 'A window of its own, its own icon; the title bar in the theme’s colour.'));
  else
    rows.push(
      row(
        'Install',
        h('span', { class: 'meta' }, 'Not offered here: atf is already installed in this browser, or the browser does not allow it.'),
        '',
        'Chrome offers it (its menu › Cast, save and share › Install page as app) on localhost or https, unless a company policy turns it off (chrome://policy: WebAppInstallByUserEnabled false). Then a shortcut, below.',
      ),
    );
  rows.push(
    row(
      'A shortcut (Windows)',
      h(
        'ol',
        { class: 'steps' },
        h('li', {}, 'Right-click the desktop › New › Shortcut.'),
        h('li', {}, 'As the location, type (Chrome’s path may differ: check it in the properties of your Chrome shortcut):', h('code', { class: 'mono', style: 'user-select:all' }, target)),
        h('li', {}, 'Next, name it ATF, Finish.'),
        h('li', {}, 'Its icon: ', h('button', { class: 'btn', onclick: downloadIco }, 'Download the ATF icon (.ico)'), ', then right-click the shortcut › Properties › Change Icon… › Browse… › the downloaded ATF.ico.'),
        h('li', {}, 'To pin it: right-click the shortcut › Show more options › Pin to taskbar. (Started, it groups under Chrome’s icon: only an installed app has its own.)'),
      ),
      '',
      'It opens atf in Chrome without tabs and address bar (app mode), even where installing is turned off.',
    ),
    row('Other systems', h('code', { class: 'mono', style: 'user-select:all' }, `chrome --app=${url}`), '', 'A shortcut or launcher that runs Chrome with this argument opens atf the same way.'),
  );
  return section('A window of its own', rows);
}
function number(val, min, max, step, onset) {
  return h('input', { class: 'field num', type: 'number', min, max, step, value: val, onchange: (e) => { const x = Number(e.target.value); if (Number.isFinite(x) && x >= min && x <= max) onset(x); } });
}

// ---------------------------------------------------------------- a file's settings
const keyOf = (p) => p.join('.');
const at = (o, p) => p.reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);
/** The value in the file; undefined when it is not there (the default holds). */
const valueOf = (rt, p) => at(rt.data.data, p);
/** A change, applied at once: saved (checked by atf-web), then shown; a refusal shows on its row. */
async function edit(v, p, value) {
  const rt = v.rt;
  const k = keyOf(p);
  if (JSON.stringify(value ?? null) === JSON.stringify(at(rt.data.data, p) ?? null)) return;
  try {
    const r = await api('settings', { scope: v.scope, root: v.root, changes: [{ path: p, value }] });
    if (r.error) throw new Error(r.error);
    rt.data = r;
    rt.err = null;
    rt.flash = k;
    clearTimeout(rt.flashT);
    // "saved ✓" back to where the value comes from: on the label alone, not a redraw (an open
    // dropdown elsewhere in the form would close)
    rt.flashT = setTimeout(() => {
      if (rt.flash !== k) return;
      rt.flash = null;
      for (const el of rt.page?.querySelectorAll('.src[data-after]') ?? []) (el.textContent = el.dataset.after), (el.className = `src ${srcClass(el.dataset.after)}`), el.removeAttribute('data-after');
    }, 1600);
    if (v.scope === 'user' && k === 'web.theme') ctx.applyTheme(value || 'macchiato');
    if (v.scope === 'user' && k === 'web.vi_mode') setVi(value === true);
    if (v.scope === 'user' && (k === 'web.quota' || k === 'web.quota_view')) ctx.quotaChanged?.();
    if (v.scope === 'user' && k === 'web.prefix') ctx.prefixChanged?.(value);
    if (v.scope === 'user' && k === 'web.workspaces_off') ctx.workspacesChanged?.();
    if (p[0] === 'web' && p[1] === 'workspaces' && p.length === 4) ctx.workspaceSettingsChanged?.(p[2]);
  } catch (e) {
    rt.err = { k, msg: e.message.replace(/^.*?: /, '') };
  }
  redraw(v);
}
/** A row's state: just saved, refused (why), or where its value comes from. */
function state(rt, p, fallback) {
  const k = keyOf(p);
  if (rt.err?.k === k) return { src: 'refused', err: rt.err.msg };
  if (rt.flash === k) return { src: 'saved ✓', after: fallback };
  return { src: fallback };
}

const ABOUT = {
  user: 'Yours: the session daemon (atf-web, atf spawn outside herdr), the CLI, notifications, the web UI.',
  herdr: 'herdr’s ATF plugin: atf-herdr spawn / coordinate, the board in herdr.',
  project: 'This project’s, over yours and herdr’s for its plans (a plan’s own settings still win).',
};
function fileSettings(v) {
  const rt = v.rt;
  const d = rt.data;
  const groups = [...new Set(d.settings.map((s) => s.group))];
  return [
    v.scope === 'project' ? projectPicker(v) : '',
    h('h1', {}, { user: 'Your settings', herdr: 'herdr', project: `Project: ${ctx.projects().find((x) => x.root === v.root)?.name ?? v.root}` }[v.scope]),
    h(
      'p',
      { class: 'meta' },
      h('span', { class: 'mono' }, d.file),
      d.exists ? '' : ' — not there yet: saving creates it',
      ' · ',
      h('a', { onclick: () => ((rt.fileMode = true), redraw(v)) }, 'Edit the file'),
    ),
    d.error ? h('p', { class: 'meta err' }, `This file does not read as TOML (${d.error}): fix it with “Edit the file”.`) : '',
    h('p', { class: 'meta' }, ABOUT[v.scope]),
    groups.map((g) => section(g, d.settings.filter((s) => s.group === g).map((s) => settingRow(v, s)))),
    harnessSection(v),
  ];
}

function settingRow(v, s) {
  if (s.type === 'places') return placesEditor(v, s);
  if (s.type === 'workspaces') return workspacesEditor(v, s);
  // team mode off: of the Team section only its switch
  if (s.path[0] === 'team' && s.path[1] !== 'enabled' && v.scope === 'user' && valueOf(v.rt, ['team', 'enabled']) !== true) return '';
  if (s.type === 'teamcheck') return teamCheck(v, s);
  if (s.type === 'backup') return backupPanel(v, s);
  const rt = v.rt;
  const cur = valueOf(rt, s.path);
  const shown = cur === undefined ? s.default : cur;
  const st = state(rt, s.path, cur === undefined ? (s.default == null || s.default === '' ? 'not set' : 'default') : 'set');
  const set = (x) => edit(v, s.path, x === '' || (Array.isArray(x) && !x.length) ? null : x);
  const k = keyOf(s.path);
  let ctl;
  if (s.type === 'choice')
    ctl = h(
      'select',
      { class: 'field', 'data-k': k, onchange: (e) => set(e.target.value === '' ? null : e.target.value) },
      h('option', { value: '', selected: cur === undefined ? true : null }, s.default == null ? '(not set)' : `default: ${label(s, s.default)}`),
      isTheme(s) ? themeOptions(s, cur) : s.choices.map((c) => h('option', { value: c, selected: cur === c ? true : null }, label(s, c))),
    );
  else if (s.type === 'bool')
    ctl = h('select', { class: 'field', 'data-k': k, onchange: (e) => set(e.target.value === '' ? null : e.target.value === 'true') }, h('option', { value: '', selected: cur === undefined ? true : null }, `default: ${s.default ? 'on' : 'off'}`), h('option', { value: 'true', selected: cur === true ? true : null }, 'on'), h('option', { value: 'false', selected: cur === false ? true : null }, 'off'));
  else if (s.type === 'secret') {
    // written in the file: masked (the page never gets it); env:NAME and file:path shown as they are
    const hidden = cur === '••••••';
    ctl = h('span', { class: 'tx' }, h('input', { class: 'field', 'data-k': k, type: hidden ? 'password' : 'text', value: hidden ? '' : cur ?? '', placeholder: hidden ? 'set, in the file: type to replace' : 'env:NAME, file:~/path, or the value', spellcheck: 'false', autocomplete: 'off', onchange: (e) => e.target.value.trim() !== '' && set(e.target.value.trim()) }));
  } else if (s.type === 'number') ctl = h('input', { class: 'field num', 'data-k': k, type: 'number', min: s.min, max: s.max, value: cur ?? '', placeholder: String(s.default), onchange: (e) => set(e.target.value === '' ? null : Number(e.target.value)) });
  else if (s.type === 'lines')
    // one per line; saved when the field is left
    ctl = h('textarea', { class: 'field lines', 'data-k': k, rows: Math.max(2, Math.min(8, (cur ?? []).length + 1)), spellcheck: 'false', placeholder: 'one per line', onchange: (e) => set(e.target.value.split('\n').map((x) => x.trim()).filter(Boolean)) }, (cur ?? []).join('\n'));
  else if (s.type === 'multi')
    ctl = h(
      'span',
      { class: 'multi' },
      s.choices.map((c) => h('label', {}, h('input', { type: 'checkbox', checked: (shown || []).includes(c) ? true : null, onchange: (e) => set(e.target.checked ? [...new Set([...(shown || []), c])] : (shown || []).filter((x) => x !== c)) }), ` ${c}`)),
    );
  else {
    const list = s.suggest ? h('datalist', { id: `dl-${keyOf(s.path)}` }, s.suggest.map((x) => h('option', { value: x }))) : '';
    ctl = h('span', { class: 'tx' }, h('input', { class: 'field', 'data-k': k, value: cur ?? '', placeholder: s.default ? `default: ${s.default}` : '', list: s.suggest ? `dl-${keyOf(s.path)}` : null, spellcheck: 'false', onchange: (e) => set(e.target.value.trim() === '' ? null : e.target.value) }), list);
  }
  return row(s.label, ctl, st, st.err ?? s.help, cur !== undefined ? () => edit(v, s.path, null) : null, !!st.err);
}
/** Settings › Team › Check: atf team check, its steps as they came out (saved settings: save first). */
function teamCheck(v, s) {
  const rt = v.rt;
  const r = rt.teamCheck;
  const run = () => {
    rt.teamCheck = 'running';
    redraw(v);
    api('team-check')
      .then((x) => ((rt.teamCheck = x), redraw(v)))
      .catch((e) => ((rt.teamCheck = { ok: false, steps: [{ ok: false, what: e.message }] }), redraw(v)));
  };
  const ctl = h('span', { class: 'tx' }, h('button', { class: 'btn', disabled: r === 'running' ? true : null, onclick: run }, r === 'running' ? 'Checking…' : 'Check'));
  const steps = r && r !== 'running' ? h('ul', { class: 'checks' }, r.steps.map((x) => h('li', { class: x.ok ? 'ok' : 'err' }, `${x.ok ? '✓' : '✗'} ${x.what}`))) : '';
  return h('div', {}, row(s.label, ctl, { src: r && r !== 'running' ? (r.ok ? 'all good' : 'see below') : '' }, s.help, null, false), steps);
}
/**
 * Settings › Backup (src/backup.mjs): off until turned on; the passphrase asked only then
 * (twice the first time; once to unlock the key on a new devpod), never kept by the page.
 */
function backupPanel(v, s) {
  const rt = v.rt;
  const load = () => {
    rt.backup = 'loading';
    api('backup')
      .then((x) => ((rt.backup = x), redraw(v)))
      .catch((e) => ((rt.backup = { ok: false, error: e.message }), redraw(v)));
  };
  if (rt.backup === undefined) load();
  const b = rt.backup === 'loading' || !rt.backup ? null : rt.backup;
  const say = (msg, err = false) => ((rt.backupSaid = { msg, err }), redraw(v));
  const act = (body, done) => {
    rt.backupBusy = true;
    redraw(v);
    api('backup', body)
      .then((x) => {
        rt.backupBusy = false;
        if (x.ok === false) return say(x.message, true);
        say(done(x));
        load();
      })
      .catch((e) => ((rt.backupBusy = false), say(e.message, true)));
  };
  const pw = (cls, ph) => h('input', { class: `field ${cls}`, type: 'password', placeholder: ph, autocomplete: 'off', spellcheck: 'false' });
  const val = (box, cls) => box.querySelector(`.${cls}`)?.value ?? '';
  let body;
  if (!b) body = h('p', { class: 'meta' }, 'looking…');
  else if (b.error && !b.keyHere) body = h('p', { class: 'meta err' }, `The team’s server is not reachable: ${b.error}. Set it up under Team first.`);
  else if (b.enabled && b.keyHere && b.matches !== false) {
    // on: off, or a new passphrase
    const box = h('div', { class: 'bkchange' }, pw('bk-cur', 'current passphrase'), pw('bk-new', 'new passphrase'), pw('bk-again', 'the same again'), h('button', { class: 'btn', onclick: () => act({ action: 'passphrase', current: val(box, 'bk-cur'), next: val(box, 'bk-new'), again: val(box, 'bk-again') }, () => 'A new passphrase: the same key, locked again.') }, 'Change passphrase'));
    body = h('div', {},
      h('p', {}, h('b', { class: 'c-green' }, 'On'), ` · ${b.where ?? b.to}${b.error ? ` · not reachable now: ${b.error}` : ''}`),
      h('div', { class: 'toolbar' }, h('button', { class: 'btn', disabled: rt.backupBusy ? true : null, onclick: () => act({ action: 'off' }, () => 'Backing up is off: nothing more goes; what is backed up stays.') }, 'Turn off'), h('button', { class: 'btn', onclick: () => ((rt.backupChange = !rt.backupChange), redraw(v)) }, 'Change passphrase…')),
      rt.backupChange ? box : '');
  } else if (b.keyThere && (!b.keyHere || b.matches === false)) {
    // set up before (another devpod): the passphrase unlocks the key here
    const box = h('div', { class: 'bkchange' }, pw('bk-pass', 'your backup passphrase'), h('button', { class: 'btn primary', disabled: rt.backupBusy ? true : null, onclick: () => act({ action: 'on', passphrase: val(box, 'bk-pass') }, () => 'Backing up is on, with the key set up before.') }, 'Unlock and turn on'));
    body = h('div', {}, h('p', {}, 'Set up before (on another devpod): your passphrase unlocks the key here.'), box);
  } else if (b.keyThere || b.keyHere) {
    body = h('div', {}, h('p', {}, 'Off. The key is here: turning it on asks nothing.'), h('button', { class: 'btn primary', disabled: rt.backupBusy ? true : null, onclick: () => act({ action: 'on' }, () => 'Backing up is on.') }, 'Turn on'));
  } else {
    // the first time: a passphrase, twice
    const box = h('div', { class: 'bkchange' }, pw('bk-pass', 'a passphrase (12 characters or more)'), pw('bk-again', 'the same again'), h('button', { class: 'btn primary', disabled: rt.backupBusy ? true : null, onclick: () => act({ action: 'on', passphrase: val(box, 'bk-pass'), again: val(box, 'bk-again') }, () => 'Backing up is on. Keep the passphrase in a password manager: there is no reset.') }, 'Turn on'));
    body = h('div', {}, h('p', {}, 'Off. Turning it on asks for a passphrase: it locks the key your backups are encrypted with. ', h('b', {}, 'There is no reset'), ': a lost passphrase cannot be recovered, by ATF or by anyone.'), box);
  }
  const said = rt.backupSaid ? h('p', { class: `meta${rt.backupSaid.err ? ' err' : ''}` }, rt.backupSaid.msg) : '';
  return h('div', { class: 'srow wide' }, h('div', { class: 'lab' }, s.label), h('div', {}, body, said), h('div', { class: 'help' }, s.help));
}
/** Settings › Workspaces: each one found (where from, its version), a switch each; what did not load, and why. */
function workspacesEditor(v, s) {
  const rt = v.rt;
  const off = valueOf(rt, s.path) || [];
  if (!rt.wsList) {
    rt.wsList = 'loading';
    api('workspaces?all=1')
      .then((r) => ((rt.wsList = r), redraw(v)))
      .catch((e) => ((rt.wsList = { workspaces: [], errors: [{ name: '?', error: e.message }] }), redraw(v)));
  }
  const L = rt.wsList === 'loading' ? { workspaces: [], errors: [] } : rt.wsList;
  const set = (name, on) => {
    const next = on ? off.filter((x) => x !== name) : [...off, name];
    edit(v, s.path, next.length ? next : null); // all on: the key goes
  };
  const err = rt.err?.k === keyOf(s.path) ? rt.err.msg : null;
  const row = (w, fixed) =>
    h(
      'label',
      { class: 'wsrow' },
      h('input', { type: 'checkbox', checked: fixed || !off.includes(w.name) ? true : null, disabled: fixed ? true : null, onchange: (e) => set(w.name, e.target.checked) }),
      h('span', { class: 'wsicon' }, w.icon || '▣'),
      h('b', {}, w.title),
      h('span', { class: 'meta' }, [fixed ? 'always on' : w.source, w.version && `v${w.version}`, w.search && 'adds to the search'].filter(Boolean).join(' · ')),
    );
  return h(
    'div',
    { class: 'srow wide' },
    h('div', { class: 'lab' }, s.label),
    h('div', { class: 'wslist' }, row({ name: 'cockpit', title: 'Cockpit', icon: '◫' }, true), rt.wsList === 'loading' ? h('p', { class: 'meta' }, 'loading…') : L.workspaces.map((w) => row(w, false)), (L.errors || []).map((e) => h('p', { class: 'meta err' }, `${e.name}: did not load (${e.error})`))),
    err ? h('div', { class: 'help err' }, err) : '',
    h('div', { class: 'help' }, s.help),
  );
}

/**
 * [web.places]: the folders new plans get a folder of their own in (the New plan page's
 * shortcuts). Each folder can be typed or picked with the folder browser (folders.js); a
 * new place is added in the row under the list.
 */
function placesEditor(v, s) {
  const rt = v.rt;
  const places = valueOf(rt, s.path) || {};
  const err = rt.err?.k?.startsWith(`${keyOf(s.path)}.`) ? rt.err.msg : null;
  const put = (name, e) => edit(v, [...s.path, name], e);
  const np = (rt.newPlace ??= { name: '', dir: '', about: '' });
  // the folder browser, for one place's folder (its name) or the new one ('+')
  const browse = (key, start) => {
    rt.placePicker = {
      key,
      picker: folderPicker({
        start: start || '~',
        onUse: (dir) => {
          rt.placePicker = null;
          if (key === '+') ((np.dir = dir), redraw(v));
          else put(key, { ...places[key], dir });
        },
        onClose: () => ((rt.placePicker = null), redraw(v)),
      }),
    };
    redraw(v);
  };
  const pickerFor = (key) => (rt.placePicker?.key === key ? rt.placePicker.picker.el : '');
  const add = () => {
    const name = np.name.trim();
    if (!/^[\w.-]{1,40}$/.test(name)) return toast('a name for the place: letters, digits, . - _', true);
    if (places[name]) return toast(`there is a place ${name} already`, true);
    if (!np.dir.trim()) return toast('its folder: type it, or Browse…', true);
    put(name, { dir: np.dir.trim(), about: np.about.trim() || undefined });
    rt.newPlace = null;
  };
  // a place: its name (and ×), its folder (Browse…), what goes there; each line the full width
  const block = (key, head, dirInput, aboutInput) =>
    h('div', { class: `place${key === '+' ? ' new' : ''}` }, h('div', { class: 'pl-h' }, head), h('div', { class: 'tx' }, dirInput, h('button', { class: 'btn', onclick: () => browse(key, dirInput.value) }, 'Browse…')), pickerFor(key), aboutInput);
  return h(
    'div',
    { class: 'srow wide' },
    h('label', {}, s.label),
    h(
      'div',
      { class: 'ctl col places' },
      Object.entries(places).map(([name, p]) =>
        block(
          name,
          [h('b', { class: 'mono' }, name), h('button', { class: 'icon', title: 'remove it (its folder stays)', onclick: () => put(name, null) }, '×')],
          h('input', { class: 'field', 'data-k': `place.${name}.dir`, value: p.dir ?? '', placeholder: 'its folder', spellcheck: 'false', onchange: (e) => put(name, { ...p, dir: e.target.value.trim() }) }),
          h('input', { class: 'field', 'data-k': `place.${name}.about`, value: p.about ?? '', placeholder: 'what goes there (optional)', onchange: (e) => put(name, { ...p, about: e.target.value }) }),
        ),
      ),
      block(
        '+',
        [h('input', { class: 'field name', 'data-k': 'place.+.name', value: np.name, placeholder: 'a new place: its name, e.g. code', spellcheck: 'false', oninput: (e) => (np.name = e.target.value) }), h('button', { class: 'btn primary', onclick: add }, 'Add')],
        h('input', { class: 'field', 'data-k': 'place.+.dir', value: np.dir, placeholder: 'its folder, e.g. ~/dev/projects', spellcheck: 'false', oninput: (e) => (np.dir = e.target.value) }),
        h('input', { class: 'field', 'data-k': 'place.+.about', value: np.about, placeholder: 'what goes there (optional)', oninput: (e) => (np.about = e.target.value), onkeydown: (e) => e.key === 'Enter' && add() }),
      ),
      err ? h('span', { class: 'err' }, err) : '',
    ),
    h('span', { class: 'src' }),
    h('div', { class: 'help' }, s.help),
  );
}
const isTheme = (s) => s.path.join('.') === 'web.theme';
/** The themes in their order and groups (Catppuccin, IntelliJ IDEA, Popular), as the cockpit lists them; others after. */
function themeOptions(s, cur) {
  const known = ctx.themes.filter((t) => s.choices.includes(t.id));
  const groups = [...new Set(known.map((t) => t.group))];
  const rest = s.choices.filter((c) => !known.some((t) => t.id === c)).sort();
  return [
    ...groups.map((g) => h('optgroup', { label: g }, known.filter((t) => t.group === g).map((t) => h('option', { value: t.id, selected: cur === t.id ? true : null }, t.name)))),
    rest.length ? h('optgroup', { label: 'Other' }, rest.map((c) => h('option', { value: c, selected: cur === c ? true : null }, c))) : '',
  ];
}
function label(s, c) {
  if (s.choices === 'themes' || s.path.at(-1) === 'theme') return ctx.themes.find((t) => t.id === c)?.name ?? c;
  return s.labels?.[c] ?? String(c);
}

// ---- the harness settings: per harness, the coordinator's and agents' model and thinking level, the model menu
function harnessSection(v) {
  const rt = v.rt;
  const hs = rt.data.harness;
  // the harness shown: the one picked, else the file's agent kind, else pi
  const kind = rt.kind ?? valueOf(rt, [...hs.at, 'agent_kind']) ?? 'pi';
  rt.kind = hs.kinds.some((k) => k.kind === kind) ? kind : hs.kinds[0].kind;
  const k = hs.kinds.find((x) => x.kind === rt.kind);
  const base = [...hs.at, rt.kind];
  const lv = (p, title) => {
    const cur = valueOf(rt, p);
    const st = state(rt, p, cur === undefined ? 'not set' : 'set');
    return row(title, h('select', { class: 'field', 'data-k': keyOf(p), disabled: k.levels.length ? null : true, onchange: (e) => edit(v, p, e.target.value || null) }, h('option', { value: '' }, k.levels.length ? '(not set)' : `${rt.kind} takes none`), k.levels.map((l) => h('option', { value: l, selected: cur === l ? true : null }, l))), st, st.err ?? '', cur !== undefined ? () => edit(v, p, null) : null, !!st.err);
  };
  const md = (p, title) => {
    const cur = valueOf(rt, p);
    const st = state(rt, p, cur === undefined ? 'not set' : 'set');
    return row(title, h('input', { class: 'field', 'data-k': keyOf(p), value: cur ?? '', placeholder: `${rt.kind}’s own default`, disabled: k.model ? null : true, spellcheck: 'false', onchange: (e) => edit(v, p, e.target.value.trim() || null) }), st, st.err ?? '', cur !== undefined ? () => edit(v, p, null) : null, !!st.err);
  };
  // the mode it runs in, and allowing everything (Copilot; yours and herdr's, not a project's)
  const pick = (p, title, dflt, opts, help) => {
    const cur = valueOf(rt, p);
    const st = state(rt, p, cur === undefined ? 'default' : 'set');
    return row(title, h('select', { class: 'field', 'data-k': keyOf(p), onchange: (e) => edit(v, p, opts.find(([x]) => String(x) === e.target.value)?.[0] ?? null) }, h('option', { value: '' }, `default: ${dflt}`), opts.map(([x, l]) => h('option', { value: String(x), selected: cur === x ? true : null }, l))), st, st.err ?? help, cur !== undefined ? () => edit(v, p, null) : null, !!st.err);
  };
  const how = (role, title) => [
    k.modes.length ? pick([...base, role, 'mode'], `${title}: mode`, k.modes[0], k.modes.map((m) => [m, m]), `Passed to ${rt.kind} at every start, over its own default mode. autopilot needs Allow all (else it would stop at a question first): without it, ${k.modes[0]} is used.`) : '',
    k.allowAll ? pick([...base, role, 'allow_all'], `${title}: allow all`, 'off', [[true, 'on'], [false, 'off']], 'on: it runs every command, changes any file and opens any URL without asking you (--allow-all). Off: what it asks goes where Permission requests says.') : '',
  ];
  const menu = { ...(at(rt.data.data, [...base, 'models']) || {}) };
  const menuErr = rt.err?.k?.startsWith(`${keyOf([...base, 'models'])}.`) ? rt.err.msg : null;
  return section('Harness settings', [
    h('p', { class: 'meta' }, 'Model ids are each harness’s own. Precedence: the plan’s › the project’s › yours / herdr’s › the harness’s own. They apply to the next coordinator or agent ATF starts (running ones keep theirs).'),
    h('div', { class: 'kinds' }, hs.kinds.map((x) => h('button', { class: `btn${x.kind === rt.kind ? ' on' : ''}`, onclick: () => ((rt.kind = x.kind), redraw(v)) }, x.kind, Object.keys(at(rt.data.data, [...hs.at, x.kind]) || {}).length ? ' •' : ''))),
    md([...base, 'coordinator', 'model'], 'Coordinator: model'),
    lv([...base, 'coordinator', 'thinking'], 'Coordinator: thinking'),
    how('coordinator', 'Coordinator'),
    md([...base, 'agent', 'model'], 'Agents: model'),
    lv([...base, 'agent', 'thinking'], 'Agents: thinking'),
    how('agent', 'Agents'),
    h('h3', {}, 'Model menu ', h('span', { class: 'meta' }, '(the coordinator picks one per task: atf models, --model NAME)')),
    h(
      'table',
      { class: 'menu-t' },
      h('tr', {}, ['name', 'model', 'thinking', 'when to use it', ''].map((x) => h('th', {}, x))),
      Object.entries(menu).map(([name, e]) =>
        h(
          'tr',
          {},
          h('td', { class: 'mono' }, name),
          h('td', {}, h('input', { class: 'field', 'data-k': `${name}.model`, value: e.model ?? '', spellcheck: 'false', onchange: (ev) => edit(v, [...base, 'models', name], { ...e, model: ev.target.value.trim() }) })),
          h('td', {}, h('select', { class: 'field', 'data-k': `${name}.thinking`, disabled: k.levels.length ? null : true, onchange: (ev) => edit(v, [...base, 'models', name], { ...e, thinking: ev.target.value || undefined }) }, h('option', { value: '' }, '—'), k.levels.map((l) => h('option', { value: l, selected: e.thinking === l ? true : null }, l)))),
          h('td', {}, h('input', { class: 'field', 'data-k': `${name}.use`, value: e.use ?? '', onchange: (ev) => edit(v, [...base, 'models', name], { ...e, use: ev.target.value }) })),
          h('td', {}, h('button', { class: 'icon', title: 'remove it', onclick: () => edit(v, [...base, 'models', name], null) }, '×')),
        ),
      ),
    ),
    menuErr ? h('p', { class: 'meta err' }, menuErr) : '',
    h(
      'div',
      { class: 'add' },
      h(
        'button',
        {
          class: 'btn',
          disabled: k.model ? null : true,
          onclick: () => {
            const name = prompt('A name for it (e.g. fast, deep):')?.trim();
            if (!name) return;
            if (!/^[\w.-]{1,40}$/.test(name)) return toast('a name: letters, digits, . - _', true);
            const model = prompt(`${rt.kind}’s model id for “${name}”:`)?.trim();
            if (model) edit(v, [...base, 'models', name], { model });
          },
        },
        '+ add a model',
      ),
    ),
  ]);
}

/** "Edit the file": the whole text, saved with its button (it must read as TOML). */
async function save(v, text) {
  const rt = v.rt;
  try {
    const r = await api('settings', { scope: v.scope, root: v.root, text });
    if (r.error) return toast(r.error, true);
    const themeWas = at(rt.data.data, ['web', 'theme']);
    rt.data = r;
    rt.fileMode = false;
    toast(`saved: ${r.file}`);
    if (v.scope === 'user' && at(r.data, ['web', 'theme']) !== themeWas) ctx.applyTheme(at(r.data, ['web', 'theme']) || 'macchiato');
    if (v.scope === 'user') ctx.quotaChanged?.();
    redraw(v);
  } catch (e) {
    toast(e.message, true);
  }
}

// ---- the file as text
function fileForm(v) {
  const rt = v.rt;
  const ta = h('textarea', { class: 'filetext', spellcheck: 'false' });
  ta.value = rt.data.text || `# ${rt.data.scope === 'project' ? 'This project’s' : 'Your'} ATF settings\n`;
  return [
    v.scope === 'project' ? projectPicker(v) : '',
    h('h1', {}, 'Edit the file'),
    h('p', { class: 'meta' }, h('span', { class: 'mono' }, rt.data.file), rt.data.exists ? '' : ' — not there yet: saving creates it', '. It must read as TOML; saving checks it.'),
    ta,
    h('div', { class: 'savebar' }, h('button', { class: 'btn', onclick: () => ((rt.fileMode = false), redraw(v)) }, 'Back to the form'), h('button', { class: 'btn primary', onclick: () => save(v, ta.value) }, 'Save the file')),
  ];
}

// ---- shared bits
function projectPicker(v) {
  const ps = ctx.projects();
  return h(
    'div',
    { class: 'picker' },
    'Project ',
    h('select', { class: 'field', onchange: (e) => ctx.openScope('project', e.target.value) }, !v.root ? h('option', { value: '' }, 'pick one…') : '', ps.map((p) => h('option', { value: p.root, selected: p.root === v.root ? true : null }, `${p.name} · ${p.dir}`))),
  );
}
function section(title, rows) {
  return h('section', { class: 'sset' }, h('h2', {}, title), rows);
}
const srcClass = (src) => `s-${String(src).replace(/\W+/g, '-')}`;
function row(title, ctl, src, help, reset = null, refused = false) {
  return h(
    'div',
    { class: `srow${refused ? ' refused' : ''}` },
    h('label', {}, title),
    h('div', { class: 'ctl' }, ctl, reset ? h('button', { class: 'icon', title: 'back to the default (removes it from the file)', onclick: reset }, '↺') : ''),
    h('span', { class: `src ${srcClass(typeof src === 'object' ? src.src : src)}`, 'data-after': typeof src === 'object' ? src.after ?? null : null }, typeof src === 'object' ? src.src : src),
    help ? h('div', { class: 'help' }, help) : '',
  );
}
