// New plan, in the details panel: how it starts, and where it goes. How: by default it is
// made at once with a first task to shape it (requirements, design, implementation plan:
// adapters/web/starters.mjs), its coordinator started on it, so its questions reach you
// through ATF from the start; or a coordinator to talk it through (it creates the plan
// later); or the plan as it is (its coordinator started, if you like). Where: what works best comes first and is picked: a new project, a folder of
// its own in the projects folder ([web] projects_dir, ~/atf/projects) for the plan's
// documents and its agents' worktrees, named after the plan. Else another plan in a project
// there is, or, the exception, any folder. The form keeps what you typed while the cockpit
// refreshes. Or join a plan someone shared (docs/team-plans.md): the team's shared plans
// listed, the same choice of where it goes on this devpod.
import { h, api, toast } from './util.js';
import { folderPicker } from './folders.js';

let ctx = null; // {currentRoot(), openPlan(key), showTerminal(handle), refresh(view), openSettings(scope), load()}
export const initNewPlan = (c) => (ctx = c);

export function newPlanPage(v, el) {
  const rt = v.rt;
  if (rt.page && !rt.stale) {
    if (el.firstChild !== rt.page) el.replaceChildren(rt.page);
    return;
  }
  rt.stale = false;
  rt.page = h('div', { class: 'page settings newplan' }, build(v));
  el.replaceChildren(rt.page);
  if (rt.info) showWhere(v);
}
const redraw = (v) => ((v.rt.stale = true), ctx.refresh(v));

function build(v) {
  const rt = v.rt;
  if (!rt.info && !rt.loading)
    rt.loading = api('newplan')
      .then((d) => {
        rt.info = d;
        // where: a new project in the projects folder (the project you are at: for "another plan")
        const at = ctx.currentRoot();
        rt.f ??= { where: 'new', place: '', name: '', named: false, root: at ?? d.projects[0]?.root ?? '', dir: '', how: v.how === 'join' && ctx.teamOn?.() ? 'join' : 'shape', text: '', title: '', goal: '', docs: '', kind: d.harness.default, model: '', thinking: '', start: true, join: null };
      })
      .catch((e) => (rt.failed = e.message))
      .finally(() => ((rt.loading = null), redraw(v)));
  if (rt.failed) return h('p', { class: 'meta err' }, rt.failed);
  if (!rt.info) return h('p', { class: 'meta' }, 'loading…');
  // a server older than this page: it does not know every start (restart atf-web)
  if (!(rt.info.hows || []).includes('shape')) return h('p', { class: 'meta err' }, 'This page is newer than the atf-web server it talks to: restart atf-web, then open New plan again.');
  const f = rt.f;
  const d = rt.info;
  const set = (k, redrawIt = false) => (e) => ((f[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value), redrawIt && redraw(v));
  const k = d.harness.kinds.find((x) => x.kind === f.kind) ?? d.harness.kinds[0];
  const join = f.how === 'join';
  if (join && !rt.shared && !rt.sharedLoading)
    rt.sharedLoading = api('shared')
      .then((r) => (rt.shared = r))
      .catch((e) => (rt.shared = { ok: false, message: e.message, plans: [] }))
      .finally(() => ((rt.sharedLoading = null), redraw(v)));
  return [
    h('h1', {}, join ? 'Join a shared plan' : 'New plan'),
    // ---- how
    h('section', { class: 'sset' }, h('h2', {}, 'How'),
      h('div', { class: 'choices' },
        choice(f, 'how', 'shape', 'Start by shaping it (recommended)', 'the plan now, its first task: requirements, design and the implementation plan, with its coordinator; its questions come under Needs you', () => redraw(v)),
        choice(f, 'how', 'talk', 'Talk it through first', 'a coordinator in a terminal; it creates the plan once you agree', () => redraw(v)),
        choice(f, 'how', 'create', 'Create it as it is', 'a title and a goal, you know what it takes; its coordinator can start right away', () => redraw(v)),
        !ctx.teamOn?.() ? '' : choice(f, 'how', 'join', 'Join a shared plan', 'one someone on your team shared: its log and documents, here; you work on it with them', () => ((rt.shared = null), redraw(v))),
      ),
      join
        ? sharedList(v)
        : f.how === 'shape'
        ? [
            row('Title', h('input', { class: 'field', value: f.title, placeholder: 'e.g. Refunds', oninput: (e) => ((f.title = e.target.value), showWhere(v)) }), ''),
            row('What it is about', h('textarea', { class: 'field area', placeholder: 'A few sentences: what it is about, what matters, what you already know. The coordinator asks the rest, through ATF.', oninput: set('text') }, f.text), 'The plan’s description. T1 then shapes it with you: requirements, design, implementation plan, written into the plan’s documents; you approve it, then the work starts.'),
          ]
        : f.how === 'talk'
        ? row('What you want', h('textarea', { class: 'field area', placeholder: 'A few sentences: what it is about, what matters, what you already know. The coordinator asks the rest.', oninput: (e) => ((f.text = e.target.value), showWhere(v)) }, f.text), 'Its first message. You continue in its terminal.')
        : [
            row('Title', h('input', { class: 'field', value: f.title, placeholder: 'e.g. Refunds', oninput: (e) => ((f.title = e.target.value), showWhere(v)) }), ''),
            row('Goal', h('textarea', { class: 'field area small', oninput: set('goal') }, f.goal), 'What done looks like (optional).'),
            row('Documents', h('input', { class: 'field', value: f.docs, placeholder: 'docs/brief.md, docs/design.md', spellcheck: 'false', oninput: set('docs') }), 'Paths in the project, comma-separated (optional).'),
            row('Start its coordinator', h('input', { type: 'checkbox', checked: f.start ? true : null, onchange: set('start') }), ''),
          ],
    ),
    // ---- where
    h('section', { class: 'sset' }, h('h2', {}, 'Where'),
      f.where === 'folder'
        ? [
            h('p', { class: 'meta' }, 'A folder you pick: the exception. ', h('a', { onclick: () => ((f.where = 'new'), redraw(v)) }, '← back to a new project (recommended)')),
            row(
              'Folder',
              h(
                'span',
                { class: 'tx' },
                // the browser below follows what is typed here
                h('input', { class: 'field', value: f.dir, placeholder: `e.g. ${d.home}/dev/refunds`, spellcheck: 'false', oninput: (e) => ((f.dir = e.target.value), rt.picker && (clearTimeout(rt.syncT), (rt.syncT = setTimeout(() => rt.picker?.go(f.dir), 400)))) }),
                h('button', { class: 'btn', onclick: () => openPicker(v) }, 'Browse…'),
              ),
              'Created if it does not exist; ATF sets it up (atf init) if it is not a project yet.',
            ),
            rt.picker ? rt.picker.el : '',
          ]
        : [
            h('div', { class: 'choices' },
              choice(f, 'where', 'new', 'A new project (recommended)', 'a folder of its own for this plan: its documents, and the worktrees its agents work in', () => redraw(v)),
              choice(f, 'where', 'project', 'Another plan in an existing project', d.projects.length ? 'it shares that project’s folder and documents' : 'no projects yet', () => redraw(v), !d.projects.length),
            ),
            f.where === 'new'
              ? [
                  row('Name', h('input', { class: 'field np-name', value: f.name, placeholder: 'e.g. refunds', spellcheck: 'false', oninput: (e) => ((f.name = e.target.value), (f.named = !!f.name), showWhere(v)) }), h('span', {}, h('span', { class: 'mono np-path' }), h('span', { class: 'np-warn err' }))),
                  // where the new project's folder goes: the projects folder, or one of your places
                  row(
                    'In',
                    h('div', { class: 'np-bases' },
                      [{ name: '', title: 'Projects folder', shown: d.projectsDir.shown, about: 'the default' }, ...d.places.map((p) => ({ name: p.name, title: p.name, shown: p.shown, about: p.about }))].map((b) =>
                        h('label', { class: `np-base${f.place === b.name ? ' on' : ''}` },
                          h('input', { type: 'radio', name: 'np-base', checked: f.place === b.name ? true : null, onchange: () => ((f.place = b.name), redraw(v)) }),
                          h('b', {}, b.title), h('span', { class: 'mono' }, b.shown), b.about ? h('span', { class: 'dim' }, b.about) : '',
                        ),
                      ),
                    ),
                    h('span', {}, 'The projects folder and your places: ', h('a', { onclick: () => ctx.openSettings('user') }, 'Settings › Yours'), '.'),
                  ),
                ]
              : row('Project', h('select', { class: 'field', onchange: set('root') }, d.projects.map((p) => h('option', { value: p.root, selected: p.root === f.root ? true : null }, `${p.name} · ${p.dir}`))), 'Its folder holds the plans’ documents and worktrees together.'),
            h('p', { class: 'meta np-else' }, h('a', { onclick: () => ((f.where = 'folder'), redraw(v)) }, 'Somewhere else: a folder you pick…')),
          ],
    ),
    // ---- who runs it (joined: your coordinator is started from the plan, as for any plan)
    join ? '' : h('section', { class: 'sset' }, h('h2', {}, 'Its coordinator'),
      row('Harness', h('select', { class: 'field', onchange: (e) => ((f.kind = e.target.value), (f.thinking = ''), redraw(v)) }, d.harness.kinds.map((x) => h('option', { value: x.kind, selected: x.kind === f.kind ? true : null }, x.kind + (x.kind === d.harness.default ? ' (yours)' : '')))), ''),
      row('Model', h('input', { class: 'field', value: f.model, disabled: k.model ? null : true, placeholder: k.config.model ? `${k.config.model} (yours)` : `${k.kind}’s own default`, spellcheck: 'false', oninput: set('model') }), ''),
      k.levels.length ? row('Thinking', h('select', { class: 'field', onchange: set('thinking') }, h('option', { value: '' }, k.config.thinking ? `${k.config.thinking} (yours)` : 'default'), k.levels.map((l) => h('option', { value: l, selected: l === f.thinking ? true : null }, l))), '') : '',
    ),
    h('div', { class: 'savebar' }, h('span', {}), h('button', { class: 'btn primary', onclick: () => (join ? joinIt(v) : create(v)) }, join ? 'Join the plan' : f.how === 'talk' ? 'Start the coordinator' : f.how === 'shape' ? 'Create the plan and start shaping it' : 'Create the plan')),
  ];
}

/** The team's shared plans ([team]: Postgres), to pick one; those here already say where. */
function sharedList(v) {
  const { rt } = v;
  const f = rt.f;
  const s = rt.shared;
  if (!s) return h('p', { class: 'meta' }, 'asking the team’s server…');
  if (!s.ok) return h('p', { class: 'meta err' }, s.message, ' ', h('a', { onclick: () => ((rt.shared = null), redraw(v)) }, 'again'));
  if (!s.plans.length) return h('p', { class: 'meta' }, 'Nobody on your team has shared a plan yet.');
  return h('div', { class: 'choices np-shared' }, s.plans.map((p) =>
    h('label', { class: `choice${f.join === p.plan ? ' on' : ''}${p.here ? ' off' : ''}` },
      h('input', { type: 'radio', name: 'np-join', checked: f.join === p.plan ? true : null, disabled: p.here ? true : null, onchange: () => ((f.join = p.plan), (f.title = p.title), showWhere(v), redraw(v)) }),
      h('b', {}, p.title),
      h('span', {}, `${p.plan} · shared by ${p.by ?? '?'}${p.at ? ` · ${String(p.at).slice(0, 10)}` : ''} · ${p.events} events${p.here ? ` · here already: ${p.here}` : ''}`),
    ),
  ));
}

async function joinIt(v) {
  const f = v.rt.f;
  if (!f.join) return toast('which plan?', true);
  if (f.where === 'new' && !f.name.trim()) return toast('a name for the project’s folder', true);
  const where = f.where === 'new' ? { project: f.name.trim(), ...(f.place ? { place: f.place } : {}) } : f.where === 'project' ? { root: f.root } : { dir: f.dir.trim() };
  toast('joining…');
  try {
    const r = await api('join', { plan: f.join, where });
    if (!r.ok) return toast(r.message || 'it did not work', true);
    toast(`joined ${r.title}: ${r.events} events, in ${r.dir}`);
    // its plan page, once the cockpit has it (the server's next look at the projects)
    for (let i = 0; i < 20; i++) {
      await ctx.load();
      if (ctx.openPlan(`${r.root}#${f.join}`)) return;
      await new Promise((res) => setTimeout(res, 300));
    }
    console.warn('atf: joined, but its plan did not show', `${r.root}#${f.join}`);
    ctx.close(v);
  } catch (e) {
    toast(e.message, true);
  }
}

/** A folder name from what the plan is about: its first words, lowercase, with dashes. */
const slug = (t) =>
  String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, 4)
    .join('-')
    .slice(0, 40);
/**
 * The new project's folder, as you type: its name follows the title (or what you want)
 * until you name it yourself; where it goes, and whether that folder is there already.
 */
function showWhere(v) {
  const { f, info: d, page } = v.rt;
  if (!f.named) f.name = slug(f.how === 'talk' ? f.text : f.title);
  const input = page?.querySelector('.np-name');
  if (!input) return;
  if (document.activeElement !== input) input.value = f.name;
  // as you wrote it in the settings (~/atf/projects), not the absolute path
  const base = f.place ? d.places.find((p) => p.name === f.place)?.shown : d.projectsDir.shown;
  page.querySelector('.np-path').textContent = `${base}/${f.name || '…'}`;
  page.querySelector('.np-warn').textContent = !f.place && f.name && d.projectsDir.taken.includes(f.name) ? ' exists already: another name' : '';
}

async function create(v) {
  const f = v.rt.f;
  // what is missing, said before anything is sent
  if (f.how !== 'talk' && !f.title.trim()) return toast('a title for the plan', true);
  if (f.where === 'new' && !f.name.trim()) return toast('a name for the project’s folder', true);
  const where = f.where === 'new' ? { project: f.name.trim(), ...(f.place ? { place: f.place } : {}) } : f.where === 'project' ? { root: f.root } : { dir: f.dir.trim() };
  const body = { where, how: f.how, text: f.text, title: f.title, goal: f.goal, docs: f.docs.split(',').map((x) => x.trim()).filter(Boolean), kind: f.kind, model: f.model.trim(), thinking: f.thinking, start: f.start };
  toast(f.how === 'talk' ? 'starting the coordinator…' : 'creating the plan…');
  try {
    const r = await api('plans', body);
    if (!r.ok) return toast(r.message || 'it did not work', true);
    toast(r.message);
    await ctx.load();
    if (r.handle) ctx.showTerminal(r.handle);
    if (r.key) ctx.openPlan(r.key);
    else ctx.close(v);
  } catch (e) {
    toast(e.message, true);
  }
}

/** The folder browser (folders.js), kept across redraws; what it picks goes into the Folder field. */
function openPicker(v) {
  const rt = v.rt;
  rt.picker = folderPicker({
    start: rt.f.dir.trim() || rt.info.home,
    onUse: (p) => ((rt.f.dir = p), (rt.picker = null), redraw(v)),
    onClose: () => ((rt.picker = null), redraw(v)),
  });
  redraw(v);
}

function choice(f, key, val, title, sub, onpick, disabled = false) {
  return h('label', { class: `choice${f[key] === val ? ' on' : ''}${disabled ? ' off' : ''}` }, h('input', { type: 'radio', name: key, checked: f[key] === val ? true : null, disabled: disabled ? true : null, onchange: () => ((f[key] = val), onpick()) }), h('b', {}, title), h('span', {}, sub));
}
function row(title, ctl, help) {
  return h('div', { class: 'srow' }, h('label', {}, title), h('div', { class: 'ctl' }, ctl), h('span', { class: 'src' }), help ? h('div', { class: 'help' }, help) : '');
}
