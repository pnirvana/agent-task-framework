// A workspace template (docs/workspaces.md): the open plans, each with its task counts and
// its project's top-level entries (from this workspace's own server route). It shows each
// part of the client API once; copy the folder and change what it shows.
//
//   ~/.config/atf/workspaces/<name>/   workspace.json, client.mjs, server.mjs (optional)

const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k.startsWith('on') ? e.addEventListener(k.slice(2), v) : v != null && e.setAttribute(k, v);
  e.append(...kids.flat().filter((x) => x != null && x !== ''));
  return e;
};

/** The search (⌘K) asks this while you type ("search": true in workspace.json). */
export async function search(atf, q) {
  const s = q.toLowerCase();
  return atf
    .plans()
    .filter((p) => p.title.toLowerCase().includes(s))
    .map((p) => ({ label: p.title, detail: `plan · ${p.project.name}`, icon: '◇', run: () => atf.openPlan(p.key) }));
}

/** Called once, when the workspace is first shown: draw into `host`, keep your own state. */
export default function mount(host, atf) {
  let selected = null; // the plan picked (its key): the frame's g and "ask" go to its coordinator
  let showCounts = true;
  let settings = {}; // yours (workspace.json "settings"; Settings › Yours › Workspace: Template)
  const labels = new Map(); // project -> its label (a `scope: project` setting)
  async function loadSettings() {
    settings = await atf.settings();
    showCounts = settings.counts;
    for (const p of atf.projects()) labels.set(p.root, (await atf.settings(p.root)).label);
    draw();
  }

  const list = el('div', { style: 'padding:12px 16px; overflow:auto; height:100%; box-sizing:border-box' });
  host.append(list);

  async function draw() {
    const plans = atf.plans().sort((a, b) => (settings.sort === 'project' ? a.project.name.localeCompare(b.project.name) : 0) || a.title.localeCompare(b.title));
    if (!plans.length) return list.replaceChildren(el('p', { class: 'meta' }, 'No open plans.'));
    list.replaceChildren(
      ...plans.map((p) => {
        const tasks = Object.values(p.st.tasks || {});
        const done = tasks.filter((t) => t.status === 'done').length;
        const row = el(
          'div',
          { style: `padding:8px; border-radius:6px; cursor:pointer; ${p.key === selected ? 'background:var(--surface0)' : ''}`, onclick: () => ((selected = p.key), draw()) },
          el('b', {}, p.title),
          ' ',
          el('span', { class: 'meta' }, p.project.name, labels.get(p.root) ? ` · ${labels.get(p.root)}` : ''),
          showCounts ? el('div', { class: 'meta' }, `${done} of ${tasks.length} tasks done`) : '',
          el('div', { class: 'meta top' }, '…'),
          el('button', { class: 'btn', onclick: (e) => (e.stopPropagation(), atf.openPlan(p.key)) }, 'Open the plan'),
        );
        // the server part: this workspace's own route (server.mjs)
        atf.fetch(`top?root=${encodeURIComponent(p.root)}`).then(
          (r) => (row.querySelector('.top').textContent = `${r.entries.length} entries at the top of ${p.project.dir}${r.token ? ' · token set' : ''}`),
          (e) => (row.querySelector('.top').textContent = e.message),
        );
        return row;
      }),
    );
  }

  // the frame's hooks
  atf.on('change', draw); // the plans or agents changed
  atf.on('settings', loadSettings); // its settings changed (in the settings dialog)
  atf.context(() => (selected ? { plan: selected } : {})); // g: the selected plan's coordinator
  atf.key('t', 'Template: show / hide the task counts', () => ((showCounts = !showCounts), draw()));
  atf.command({ label: 'Template: ask the selected plan’s coordinator for a status', run: () => atf.askCoordinator('A short status of this plan, please.') });
  atf.panel({
    id: 'counts',
    label: 'the task counts',
    icon: '#',
    shown: () => showCounts,
    toggle: () => ((showCounts = !showCounts), draw()),
  });
  atf.badge(0);
  loadSettings();
  return { unmount: () => list.remove() };
}
