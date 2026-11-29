// The settings ATF's config files hold, described once: the cockpit's settings editor draws
// its form from this, atf-web checks what it writes against it. Three files (scopes):
//   user     ~/.config/atf/config.toml          your own: the web UI, diffs, notifications,
//                                               the session daemon's agents ([sessions])
//   herdr    herdr's plugin config (atf.herdr)  the herdr launcher and board
//   project  <project>/.atf/config.toml         the project's: changes, its harness ([harness])
// Harness settings (agent kind, model and thinking level per harness, the model menu) come
// in each: the precedence is plan > project > yours / herdr's > the harness's own
// (docs/harness-settings-design.md, src/launch.mjs launcherConfig).
import fs from 'node:fs';
import path from 'node:path';
import { userConfigDir, pluginConfigDir } from './config.mjs';
import { readConfigFile, parseToml } from './toml.mjs';
import { AGENT_KINDS } from './launch.mjs';

const KINDS = Object.keys(AGENT_KINDS);

/** Where each scope's file is, and where its harness settings sit in it. */
export const SCOPES = {
  user: { label: 'Your settings', dir: () => userConfigDir(), harness: ['sessions'] },
  herdr: { label: 'herdr', dir: () => pluginConfigDir(), harness: [] },
  project: { label: 'Project', dir: (root) => root, harness: ['harness'] },
};

/**
 * The settings: {scope, path, type, label, help, default, choices?, suggest?, group}.
 * type: 'choice' | 'text' | 'bool' | 'number' | 'multi' (a list of choices).
 * A `themes` choice list is filled by the caller (the theme files there are).
 */
export const SETTINGS = [
  // ---- yours
  { scope: 'user', group: 'The web UI', path: ['web', 'theme'], type: 'choice', choices: 'themes', default: 'macchiato', label: 'Theme', help: 'The cockpit’s colours, in every browser. Applies at once.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'places'], type: 'places', default: null, label: 'Places for new plans', help: 'Shortcuts on the “New plan” page: a new plan gets a folder of its own in one of these (any other folder can be picked too). atf-web’s only.' },
  { scope: 'user', group: 'Changes', path: ['diff', 'tool'], type: 'text', suggest: ['git', 'diffview', 'difftool'], default: 'git', label: 'Diff viewer', help: 'For atf diff --open and the board’s d / D: git (in less), diffview (Neovim), difftool, or a command with {repo} {base} {target} {range} {files}.' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'herdr'], type: 'bool', default: true, label: 'herdr’s notification', help: 'When something needs you: herdr’s own notification ([ui.toast] in herdr’s config).' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'terminal'], type: 'multi', choices: ['toast', 'bell', 'progress'], default: [], label: 'In the terminal herdr runs in', help: 'toast: OSC 777 (Windows Terminal 1.26+), bell, progress: a mark on the tab / taskbar. Also over SSH.' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'command'], type: 'text', default: '', label: 'Command', help: 'Run for each notification, with $ATF_NOTIFY_TITLE, $ATF_NOTIFY_BODY, $ATF_NOTIFY_COUNT (e.g. curl to ntfy.sh).' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'settle_seconds'], type: 'number', default: 5, min: 0, max: 600, label: 'Settle (seconds)', help: 'An agent waiting, or no coordinator, must hold this long before it is notified.' },
  { scope: 'user', group: 'Agents (the session daemon: atf-web, atf spawn outside herdr)', path: ['sessions', 'agent_kind'], type: 'choice', choices: KINDS, default: 'pi', label: 'Harness', help: 'What runs coordinators and agents, unless the plan or the project names one.' },
  { scope: 'user', group: 'Agents (the session daemon: atf-web, atf spawn outside herdr)', path: ['sessions', 'lifecycle'], type: 'choice', choices: ['ephemeral', 'persistent'], default: 'ephemeral', label: 'Finished agents', help: 'ephemeral: their sessions close once they finished; persistent: they stay.' },
  // ---- herdr's plugin
  { scope: 'herdr', group: 'Agents', path: ['agent_kind'], type: 'choice', choices: KINDS, default: 'pi', label: 'Harness', help: 'What atf-herdr spawn / coordinate start, unless the plan or the project names one.' },
  { scope: 'herdr', group: 'Agents', path: ['agent_placement'], type: 'choice', choices: ['tab', 'split'], default: 'tab', label: 'Where agents go', help: 'tab: the workspace’s “agents” tab; split: beside the coordinator.' },
  { scope: 'herdr', group: 'Agents', path: ['lifecycle'], type: 'choice', choices: ['ephemeral', 'persistent'], default: 'ephemeral', label: 'Finished agents', help: 'ephemeral: their panes close once they finished; persistent: they stay.' },
  { scope: 'herdr', group: 'Agents', path: ['restore'], type: 'choice', choices: ['auto', 'off'], default: 'auto', label: 'When herdr starts', help: 'auto: restore coordinators and boards; off: nothing.' },
  { scope: 'herdr', group: 'New plans', path: ['plans_dir'], type: 'text', default: '~/plans', label: 'Plans folder', help: 'atf-herdr new <name> creates the plan’s folder here.' },
  { scope: 'herdr', group: 'New plans', path: ['new_plan_agent'], type: 'text', default: '', label: 'Coordinator’s definition', help: 'An agent definition for a new plan’s coordinator (atf agents lists them).' },
  { scope: 'herdr', group: 'New plans', path: ['new_plan_prompt'], type: 'text', default: '', label: 'First message', help: 'A new plan’s coordinator gets this first (empty: you start the discussion).' },
  { scope: 'herdr', group: 'The board', path: ['board_placement'], type: 'choice', choices: ['auto', 'beside', 'tab'], default: 'auto', label: 'Where the board opens', help: 'auto: a full-height right column; beside: split a pane; tab.' },
  { scope: 'herdr', group: 'The board', path: ['board_start'], type: 'choice', choices: ['overview', 'plan'], default: 'overview', label: 'Board starts with', help: 'overview: all projects; plan: this project’s plan.' },
  { scope: 'herdr', group: 'The board', path: ['vi_mode'], type: 'bool', default: false, label: 'vi keys', help: 'vi keys in the board’s text fields.' },
  // ---- the project's
  { scope: 'project', group: 'Agents', path: ['harness', 'agent_kind'], type: 'choice', choices: KINDS, default: null, label: 'Harness', help: 'What runs this project’s coordinators and agents, over yours and herdr’s (a plan can name its own).' },
  { scope: 'project', group: 'Changes', path: ['changes'], type: 'choice', choices: ['snapshots', 'artifacts'], default: 'snapshots', label: 'A task’s changed files', help: 'snapshots: git snapshots when a task starts and ends; artifacts: only what agents report.' },
];

/** The harness settings' path in a scope: [...at, kind, role, field] and [...at, kind, 'models', name]. */
export const harnessAt = (scope) => SCOPES[scope].harness;

/** A scope's file: {file, dir, exists, text, data, error}. */
export function readScope(scope, root = null) {
  const s = SCOPES[scope];
  if (!s) throw Object.assign(new Error(`unknown settings scope ${scope}`), { status: 400 });
  if (scope === 'project' && !root) throw Object.assign(new Error('which project?'), { status: 400 });
  const dir = s.dir(root);
  const r = readConfigFile(dir);
  const file = r.file || path.join(dir, 'config.toml');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {}
  return { scope, dir, file, exists: !!r.file, format: r.format, text, data: r.data || {}, error: r.error };
}

const get = (o, p) => p.reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);

/**
 * Check one change {path, value} for `scope` (value null: back to the default, i.e. the
 * key goes). Returns the value to write, or throws with what is wrong.
 */
export function checkChange(scope, { path: p, value }, { themes = [] } = {}) {
  if (!Array.isArray(p) || !p.length || !p.every((x) => typeof x === 'string' && x)) throw new Error('bad path');
  const bad = (m) => Object.assign(new Error(`${p.join('.')}: ${m}`), { status: 400 });
  if (value === null) return null;
  // [web.places]: name -> {dir, about}
  if (scope === 'user' && p.length === 3 && p[0] === 'web' && p[1] === 'places') {
    if (!/^[\w.-]{1,40}$/.test(p[2])) throw bad('a name: letters, digits, . - _');
    if (!value || typeof value !== 'object' || typeof value.dir !== 'string' || !/^(~|\/)/.test(value.dir.trim())) throw bad('a folder: an absolute path, or one starting with ~');
    if (value.about != null && (typeof value.about !== 'string' || value.about.length > 300)) throw bad('about: text');
    return Object.fromEntries(Object.entries({ dir: value.dir.trim(), about: value.about?.trim() || null }).filter(([, v]) => v != null));
  }
  const s = SETTINGS.find((x) => x.scope === scope && x.path.join('.') === p.join('.'));
  if (s) {
    const choices = s.choices === 'themes' ? themes : s.choices;
    if (s.type === 'choice' && !choices.includes(value)) throw bad(`one of ${choices.join(', ')}`);
    if (s.type === 'text' && (typeof value !== 'string' || value.length > 2000)) throw bad('text');
    if (s.type === 'bool' && typeof value !== 'boolean') throw bad('true or false');
    if (s.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || (s.min != null && value < s.min) || (s.max != null && value > s.max))) throw bad(`a number${s.min != null ? ` from ${s.min} to ${s.max}` : ''}`);
    if (s.type === 'multi' && (!Array.isArray(value) || !value.every((x) => choices.includes(x)))) throw bad(`some of ${choices.join(', ')}`);
    return value;
  }
  // harness settings: [...at, kind, role, model|thinking] or [...at, kind, 'models', name]
  const at = harnessAt(scope);
  if (p.length < at.length + 3 || !at.every((x, i) => p[i] === x)) throw bad('not a setting');
  const [kind, role, field, ...rest] = p.slice(at.length);
  const k = AGENT_KINDS[kind];
  if (!k) throw bad(`unknown harness ${kind}`);
  const level = (l) => {
    if (l == null || l === '') return;
    if (!k.thinking) throw bad(`${kind} takes no thinking level`);
    if (!k.levels.includes(l)) throw bad(`thinking: one of ${k.levels.join(', ')}`);
  };
  const id = (x, what) => {
    if (typeof x !== 'string' || !/^[\w.:/@+-]{1,100}$/.test(x)) throw bad(`${what}: letters, digits and . : / @ + - only`);
  };
  if ((role === 'coordinator' || role === 'agent') && !rest.length && (field === 'model' || field === 'thinking')) {
    if (field === 'model') id(value, 'model');
    else level(value);
    return value;
  }
  if (role === 'models' && !rest.length) {
    id(field, 'menu name');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('a menu entry: {model, thinking, use}');
    id(value.model, 'model');
    level(value.thinking);
    if (value.use != null && (typeof value.use !== 'string' || value.use.length > 300)) throw bad('use: text');
    return Object.fromEntries(Object.entries({ model: value.model, thinking: value.thinking || null, use: value.use || null }).filter(([, v]) => v != null));
  }
  throw bad('not a setting');
}

/** `data` with the checked changes applied (a null value removes the key; emptied tables go). */
export function applyChanges(data, changes) {
  const out = structuredClone(data || {});
  for (const { path: p, value } of changes) {
    let o = out;
    for (const k of p.slice(0, -1)) o = o[k] && typeof o[k] === 'object' && !Array.isArray(o[k]) ? o[k] : (o[k] = {});
    if (value == null) delete o[p.at(-1)];
    else o[p.at(-1)] = value;
  }
  // tables emptied by removals go too
  const prune = (o) => {
    for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object' && !Array.isArray(v)) (prune(v), !Object.keys(v).length && delete o[k]);
    return o;
  };
  return prune(out);
}

/** A whole file's text, checked: its data, or throws with the parse error (line). */
export function checkText(text) {
  if (typeof text !== 'string' || text.length > 200_000) throw Object.assign(new Error('not a config file'), { status: 400 });
  try {
    return parseToml(text);
  } catch (e) {
    throw Object.assign(new Error(e.message), { status: 400 });
  }
}

export { get as valueAt, KINDS };
