// New plan, in the details panel: where it goes (one of your places, a project the cockpit
// knows, or any folder, picked from the folders there are), and how it starts: a
// coordinator to talk it through (it creates the plan), or the plan created at once (its
// coordinator started, if you like). Places ([web.places] in your settings) are shortcuts
// only. The form keeps what you typed while the cockpit refreshes.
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
}
const redraw = (v) => ((v.rt.stale = true), ctx.refresh(v));

function build(v) {
  const rt = v.rt;
  if (!rt.info && !rt.loading)
    rt.loading = api('newplan')
      .then((d) => {
        rt.info = d;
        // where: a place if you have some, else the project you are at, else a folder
        const at = ctx.currentRoot();
        rt.f ??= { where: d.places.length ? 'place' : at ? 'project' : 'folder', place: d.places[0]?.name ?? '', name: '', root: at ?? d.projects[0]?.root ?? '', dir: '', how: 'talk', text: '', title: '', goal: '', docs: '', kind: d.harness.default, model: '', thinking: '', start: true };
      })
      .catch((e) => (rt.failed = e.message))
      .finally(() => ((rt.loading = null), redraw(v)));
  if (rt.failed) return h('p', { class: 'meta err' }, rt.failed);
  if (!rt.info) return h('p', { class: 'meta' }, 'loading…');
  const f = rt.f;
  const d = rt.info;
  const set = (k, redrawIt = false) => (e) => ((f[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value), redrawIt && redraw(v));
  const k = d.harness.kinds.find((x) => x.kind === f.kind) ?? d.harness.kinds[0];
  const place = d.places.find((p) => p.name === f.place);
  return [
    h('h1', {}, 'New plan'),
    // ---- where
    h('section', { class: 'sset' }, h('h2', {}, 'Where'),
      h('div', { class: 'choices' },
        choice(f, 'where', 'place', 'In a preconfigured place', d.places.length ? 'a new folder in one of the places from Settings › Yours' : 'none set up yet: Settings › Yours › Places', () => redraw(v), !d.places.length),
        choice(f, 'where', 'project', 'In a project', 'one the cockpit knows', () => redraw(v), !d.projects.length),
        choice(f, 'where', 'folder', 'In any folder', 'made a project if it is none', () => redraw(v)),
      ),
      f.where === 'place'
        ? [
            row('Place', h('select', { class: 'field', onchange: set('place', true) }, d.places.map((p) => h('option', { value: p.name, selected: p.name === f.place ? true : null }, `${p.name} · ${p.shown}`))), place?.about || ''),
            row('Folder name', h('input', { class: 'field', value: f.name, placeholder: 'e.g. refunds', spellcheck: 'false', oninput: (e) => ((f.name = e.target.value), (rt.page.querySelector('.where-path').textContent = place ? `${place.dir}/${f.name || '…'}` : '')) }), h('span', { class: 'mono where-path' }, place ? `${place.dir}/${f.name || '…'}` : '')),
          ]
        : f.where === 'project'
          ? row('Project', h('select', { class: 'field', onchange: set('root') }, d.projects.map((p) => h('option', { value: p.root, selected: p.root === f.root ? true : null }, `${p.name} · ${p.dir}`))), 'A second plan in a project that has one already: they share its folder.')
          : [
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
            ],
      d.places.length ? '' : h('p', { class: 'meta' }, 'Preconfigured places are shortcuts to the folders your projects go in: ', h('a', { onclick: () => ctx.openSettings('user') }, 'set them up in Settings › Yours › Places'), '.'),
    ),
    // ---- how
    h('section', { class: 'sset' }, h('h2', {}, 'How'),
      h('div', { class: 'choices' },
        choice(f, 'how', 'talk', 'Talk it through', 'a coordinator starts with what you write, and creates the plan with you', () => redraw(v)),
        choice(f, 'how', 'create', 'Create it now', 'a title and a goal; its coordinator can start right away', () => redraw(v)),
      ),
      f.how === 'talk'
        ? row('What you want', h('textarea', { class: 'field area', placeholder: 'A few sentences: what it is about, what matters, what you already know. The coordinator asks the rest.', oninput: set('text') }, f.text), 'Its first message. You continue in its terminal.')
        : [
            row('Title', h('input', { class: 'field', value: f.title, placeholder: 'e.g. Refunds', oninput: set('title') }), ''),
            row('Goal', h('textarea', { class: 'field area small', oninput: set('goal') }, f.goal), 'What done looks like (optional).'),
            row('Documents', h('input', { class: 'field', value: f.docs, placeholder: 'docs/brief.md, docs/design.md', spellcheck: 'false', oninput: set('docs') }), 'Paths in the project, comma-separated (optional).'),
            row('Start its coordinator', h('input', { type: 'checkbox', checked: f.start ? true : null, onchange: set('start') }), ''),
          ],
    ),
    // ---- who runs it
    h('section', { class: 'sset' }, h('h2', {}, 'Its coordinator'),
      row('Harness', h('select', { class: 'field', onchange: (e) => ((f.kind = e.target.value), (f.thinking = ''), redraw(v)) }, d.harness.kinds.map((x) => h('option', { value: x.kind, selected: x.kind === f.kind ? true : null }, x.kind + (x.kind === d.harness.default ? ' (yours)' : '')))), ''),
      row('Model', h('input', { class: 'field', value: f.model, disabled: k.model ? null : true, placeholder: k.config.model ? `${k.config.model} (yours)` : `${k.kind}’s own default`, spellcheck: 'false', oninput: set('model') }), ''),
      k.levels.length ? row('Thinking', h('select', { class: 'field', onchange: set('thinking') }, h('option', { value: '' }, k.config.thinking ? `${k.config.thinking} (yours)` : 'default'), k.levels.map((l) => h('option', { value: l, selected: l === f.thinking ? true : null }, l))), '') : '',
    ),
    h('div', { class: 'savebar' }, h('span', {}), h('button', { class: 'btn primary', onclick: () => create(v) }, f.how === 'talk' ? 'Start the coordinator' : 'Create the plan')),
  ];
}

async function create(v) {
  const f = v.rt.f;
  const where = f.where === 'place' ? { place: f.place, name: f.name.trim() } : f.where === 'project' ? { root: f.root } : { dir: f.dir.trim() };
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
