// Files: the projects' files, with what the plans know about them. Built only on `atf`
// (docs/workspaces-design.md §7): if something cannot be done through it, the API is not
// right yet. Left: a project (its plans'; in focus, the focused plan's) and its folders;
// right: the files you opened, as tabs, in the cockpit's viewer. A file a task changed
// carries the task's id (a click: the task; "diff": its change to that file); a plan's
// documents are marked.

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

export default function mount(host, atf) {
  if (!document.getElementById('ws-files-css')) document.head.append(el('link', { id: 'ws-files-css', rel: 'stylesheet', href: '/ws/files/files.css' }));
  const S = {
    root: null, // the project shown
    picked: false, // chosen by hand (the focus no longer decides)
    dirs: new Map(), // folder (project-relative, '' the top) -> {entries} | 'loading' | {error}
    open: new Set(['']), // expanded folders
    filter: '',
    tabs: [], // [{path}]
    tab: null, // the path shown
    files: new Map(), // path -> {text, binary, size, truncated} | 'loading' | {error}
    mode: new Map(), // path -> 'rendered' | 'source' (Markdown)
    marks: new Map(), // path -> [{key, task, title}] (what changed it)
    docs: new Map(), // path -> [{key, title}] (a plan's documents)
  };
  const side = el('aside', { class: 'fx-side' });
  const main = el('main', { class: 'fx-main' });
  host.append(el('div', { class: 'fx' }, side, main));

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
  function pickDefault() {
    const ps = projects();
    if (!S.picked || !ps.some((p) => p.root === S.root)) setRoot(ps[0]?.root ?? null, false);
  }
  function setRoot(root, byHand = true) {
    if (root === S.root) return;
    S.root = root;
    S.picked = byHand;
    S.dirs.clear();
    S.open = new Set(['']);
    S.tabs = [];
    S.tab = null;
    S.files.clear();
    loadDir('');
    loadMarks();
    draw();
  }

  // ---- folders
  async function loadDir(dir) {
    if (!S.root) return;
    S.dirs.set(dir, 'loading');
    try {
      S.dirs.set(dir, await atf.fetch(`tree?root=${encodeURIComponent(S.root)}&dir=${encodeURIComponent(dir)}`));
    } catch (e) {
      S.dirs.set(dir, { error: e.message });
    }
    drawSide();
  }
  function toggle(dir) {
    if (S.open.has(dir)) S.open.delete(dir);
    else {
      S.open.add(dir);
      if (!S.dirs.has(dir)) loadDir(dir);
    }
    drawSide();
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
    S.marks = marks;
    S.docs = docs;
    draw();
  }
  // folders holding changed files: a dot
  const changedUnder = (dir) => [...S.marks.keys()].some((p) => p.startsWith(dir + '/'));

  // ---- files
  async function openFile(path) {
    if (!S.tabs.some((t) => t.path === path)) S.tabs.push({ path });
    S.tab = path;
    if (!S.files.has(path)) {
      S.files.set(path, 'loading');
      drawMain();
      try {
        const f = await atf.file(S.root, path);
        S.files.set(path, f);
        if (/\.(md|markdown)$/i.test(path) && !S.mode.has(path)) S.mode.set(path, 'rendered');
      } catch (e) {
        S.files.set(path, { error: e.message });
      }
    }
    draw();
  }
  function closeTab(path) {
    S.tabs = S.tabs.filter((t) => t.path !== path);
    if (S.tab === path) S.tab = S.tabs.at(-1)?.path ?? null;
    drawMain();
  }

  // ---- drawing
  function draw() {
    drawSide();
    drawMain();
  }
  function drawSide() {
    const ps = projects();
    const pick = el(
      'select',
      { class: 'fx-field', title: 'the project', onchange: (e) => setRoot(e.target.value) },
      ps.length ? '' : el('option', { value: '' }, 'no projects'),
      ps.map((p) => el('option', { value: p.root, selected: p.root === S.root }, `${p.name} · ${p.dir}`)),
    );
    const filter = el('input', { class: 'fx-field', placeholder: 'filter the loaded folders…', value: S.filter, spellcheck: 'false', oninput: (e) => ((S.filter = e.target.value), drawTree()) });
    side.replaceChildren(el('div', { class: 'fx-top' }, pick, filter), (tree = el('div', { class: 'fx-tree' })));
    drawTree();
  }
  let tree = null;
  function drawTree() {
    if (!tree) return;
    if (!S.root) return tree.replaceChildren(el('p', { class: 'fx-meta' }, 'No project: open a plan, or create one.'));
    const q = S.filter.trim().toLowerCase();
    if (q) {
      // a flat list of what matches among the folders loaded so far
      const hits = [];
      for (const d of S.dirs.values()) if (d?.entries) for (const e of d.entries) if (!e.dir && e.path.toLowerCase().includes(q)) hits.push(e);
      return tree.replaceChildren(...hits.slice(0, 300).map((e) => fileRow(e, 0, true)), hits.length ? '' : el('p', { class: 'fx-meta' }, 'Nothing among the folders opened so far.'));
    }
    tree.replaceChildren(...rows('', 0));
  }
  function rows(dir, depth) {
    const d = S.dirs.get(dir);
    if (d === 'loading' || !d) return [el('div', { class: 'fx-meta', style: `padding-left:${12 + depth * 14}px` }, 'loading…')];
    if (d.error) return [el('div', { class: 'fx-meta err', style: `padding-left:${12 + depth * 14}px` }, d.error)];
    const out = [];
    for (const e of d.entries) {
      if (e.dir) {
        const open = S.open.has(e.path);
        out.push(el('div', { class: `fx-row dir${e.ignored ? ' ign' : ''}`, style: `padding-left:${8 + depth * 14}px`, title: e.path, onclick: () => toggle(e.path) }, el('span', { class: 'tw' }, open ? '▾' : '▸'), el('span', { class: 'nm' }, e.name), changedUnder(e.path) ? el('span', { class: 'dot', title: 'tasks changed files in here' }) : ''));
        if (open) out.push(...rows(e.path, depth + 1));
      } else out.push(fileRow(e, depth));
    }
    if (d.more) out.push(el('div', { class: 'fx-meta', style: `padding-left:${12 + depth * 14}px` }, 'more files than shown'));
    return out;
  }
  function fileRow(e, depth, full = false) {
    const marks = S.marks.get(e.path) || [];
    const doc = S.docs.get(e.path);
    return el(
      'div',
      { class: `fx-row file${e.ignored ? ' ign' : ''}${S.tab === e.path ? ' on' : ''}`, style: `padding-left:${22 + depth * 14}px`, title: e.path, onclick: () => openFile(e.path) },
      el('span', { class: 'nm' }, full ? e.path : e.name),
      doc ? el('span', { class: 'tag doc', title: `a document of ${doc.map((x) => x.title).join(', ')}` }, 'doc') : '',
      marks.slice(0, 3).map((m) => el('span', { class: 'tag task', title: `${m.task} of ${m.title} changed it` }, m.task)),
    );
  }

  function drawMain() {
    const tabs = el(
      'div',
      { class: 'fx-tabs' },
      S.tabs.map((t) => el('span', { class: `fx-tab${t.path === S.tab ? ' on' : ''}`, title: t.path, onclick: () => ((S.tab = t.path), draw()) }, t.path.split('/').pop(), el('button', { class: 'x', title: 'close', onclick: (ev) => (ev.stopPropagation(), closeTab(t.path)) }, '×'))),
    );
    if (!S.tab) return main.replaceChildren(tabs, el('div', { class: 'fx-empty' }, S.root ? 'Pick a file on the left.' : ''));
    const f = S.files.get(S.tab);
    const path = S.tab;
    const marks = S.marks.get(path) || [];
    const md = /\.(md|markdown)$/i.test(path);
    const head = el(
      'div',
      { class: 'fx-head' },
      el('b', { class: 'mono' }, path),
      f?.size != null ? el('span', { class: 'fx-meta' }, `${(f.size / 1024).toFixed(f.size < 10240 ? 1 : 0)} KB${f.truncated ? ' · first 2 MB' : ''}`) : '',
      el('span', { class: 'grow' }),
      marks.map((m) => [el('a', { class: 'tag task', title: `${m.task} of ${m.title}: open the task`, onclick: () => atf.openTask(m.key, m.task) }, m.task), el('a', { class: 'fx-link', title: `what ${m.task} changed in this file`, onclick: () => atf.openDiff(m.key, m.task, path) }, 'diff')]),
      md ? el('button', { class: 'btn', onclick: () => (S.mode.set(path, S.mode.get(path) === 'rendered' ? 'source' : 'rendered'), drawMain()) }, S.mode.get(path) === 'rendered' ? 'Source' : 'Rendered') : '',
      el('button', { class: 'btn', title: 'copy its path (in the project)', onclick: () => navigator.clipboard?.writeText(path).then(() => atf.toast(`copied: ${path}`)) }, 'Copy path'),
      el('button', { class: 'btn', title: 'read it again', onclick: () => (S.files.delete(path), openFile(path)) }, '↻'),
    );
    let body;
    if (f === 'loading' || !f) body = el('p', { class: 'fx-meta' }, 'loading…');
    else if (f.error) body = el('p', { class: 'fx-meta err' }, f.error);
    else if (f.binary) body = el('p', { class: 'fx-meta' }, 'A binary file: not shown.');
    else if (md && S.mode.get(path) === 'rendered')
      body = atf.render.markdown(f.text, {
        onLink: (href) => {
          if (/^[a-z]+:/i.test(href)) return window.open(href, '_blank', 'noopener');
          const parts = path.split('/').slice(0, -1);
          for (const x of href.split('#')[0].split('/')) x === '..' ? parts.pop() : x && x !== '.' && parts.push(x);
          openFile(parts.join('/'));
        },
      });
    else body = atf.render.code(f.text, path);
    main.replaceChildren(tabs, head, el('div', { class: 'fx-body' }, body));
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
  atf.command({ label: 'Files: copy the path of the file shown', words: 'copy path file', run: () => S.tab && navigator.clipboard?.writeText(S.tab) });
  pickDefault();
  draw();
}
