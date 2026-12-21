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
  { scope: 'user', group: 'You', path: ['person', 'email'], type: 'text', default: '', label: 'Your email', help: 'Recorded on every event of your plans: what you, your coordinator and your agents did. Only used when git has no user.email.' },
  { scope: 'user', group: 'You', path: ['person', 'name'], type: 'text', default: '', label: 'Your name', help: 'The name others see for you, on shared plans too (it goes with what you write). Empty: the first word of git\'s user.name. A short name someone gave you in their [people] still wins on their screen.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'theme'], type: 'choice', choices: 'themes', default: 'macchiato', label: 'Theme', help: 'The cockpit’s colours, in every browser. Applies at once.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'vi_mode'], type: 'bool', default: false, label: 'vi keys', help: 'vi keys in the page’s text fields (esc → normal mode; there ⏎ sends, esc cancels). Applies at once. The board’s own: herdr’s vi keys.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'quota'], type: 'bool', default: true, label: 'Copilot allowance in the top bar', help: 'How much of your Copilot allowance this month is used (AI credits), as GitHub tells its editors: asked every 5 minutes with the Copilot login pi or opencode saved on this machine (sent to GitHub only). Off: not asked.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'quota_view'], type: 'choice', choices: ['bar', 'pie'], default: 'bar', label: 'The allowance as', help: 'bar: a bar with the numbers (165 / 300 cr); pie: a small pie with the share used (55%), the numbers when hovered. Without a limit of your own (pooled) there is no share: what you used, either way. Applies at once.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'prefix'], type: 'text', default: 'ctrl+b', label: 'Prefix key', help: 'Pressed before a key, as in herdr and tmux: Shells’ keys (ctrl+b v splits a pane), Files’ panes, the terminal panel taller (ctrl+b z). ctrl, alt or cmd with a key, e.g. ctrl+b, ctrl+s, alt+a. Pressed twice, the terminal gets it. Applies at once.' },
  { scope: 'user', group: 'New plans', path: ['coordinator', 'name'], type: 'text', default: 'hannibal', label: 'Coordinators’ name', help: 'What the coordinators ATF starts are called: their name on the plan, in its log and in the terminals (lowercase letters, digits, - _). For plans from now on; a plan keeps the coordinator it has.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'projects_dir'], type: 'text', default: '~/atf/projects', label: 'Projects folder', help: 'Where “New plan” makes a new project: a folder of its own per plan, for its documents and the worktrees its agents work in. An absolute path or one starting with ~.' },
  { scope: 'user', group: 'The web UI', path: ['web', 'places'], type: 'places', default: null, label: 'More places for new projects', help: 'Other folders a new project can go in, besides the Projects folder (picked on the “New plan” page). atf-web’s only.' },
  { scope: 'user', group: 'Workspaces', path: ['web', 'workspaces_off'], type: 'workspaces', default: [], label: 'Workspaces', help: 'The workspaces atf-web found (built in, and yours in ~/.config/atf/workspaces): switched off, a workspace is not loaded (its tab, keys, search and server routes go). The cockpit is always on. How to write one: docs/workspaces.md.' },
  { scope: 'user', group: 'Changes', path: ['diff', 'tool'], type: 'text', suggest: ['git', 'diffview', 'difftool'], default: 'git', label: 'Diff viewer', help: 'For atf diff --open and the board’s d / D: git (in less), diffview (Neovim), difftool, or a command with {repo} {base} {target} {range} {files}.' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'herdr'], type: 'bool', default: true, label: 'herdr’s notification', help: 'When something needs you: herdr’s own notification ([ui.toast] in herdr’s config).' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'terminal'], type: 'multi', choices: ['toast', 'bell', 'progress'], default: [], label: 'In the terminal herdr runs in', help: 'toast: OSC 777 (Windows Terminal 1.26+), bell, progress: a mark on the tab / taskbar. Also over SSH.' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'command'], type: 'text', default: '', label: 'Command', help: 'Run for each notification, with $ATF_NOTIFY_TITLE, $ATF_NOTIFY_BODY, $ATF_NOTIFY_COUNT (e.g. curl to ntfy.sh).' },
  { scope: 'user', group: 'Notifications', path: ['notify', 'settle_seconds'], type: 'number', default: 5, min: 0, max: 600, label: 'Settle (seconds)', help: 'An agent waiting, or no coordinator, must hold this long before it is notified.' },
  { scope: 'user', group: 'Agents (the session daemon: atf-web, atf spawn outside herdr)', path: ['sessions', 'agent_kind'], type: 'choice', choices: KINDS, default: 'pi', label: 'Harness', help: 'What runs coordinators and agents, unless the plan or the project names one.' },
  { scope: 'user', group: 'Agents (the session daemon: atf-web, atf spawn outside herdr)', path: ['approvals', 'route'], type: 'choice', choices: ['human', 'coordinator', 'terminal'], default: 'human', label: 'Permission requests', help: 'When an agent’s harness asks whether it may run something (Copilot): human: you, under Needs you; coordinator: the plan’s coordinator first, which allows, denies or passes it to you; terminal: only the harness’s own prompt. The terminal’s prompt stays open either way: the first answer counts. For agents started from now on.' },
  // the team's Postgres, for shared plans (docs/team-plans.md, Storage; atf team check), and
  // how what you share is checked for secrets (Secrets; src/secrets.mjs)
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'enabled'], type: 'bool', default: false, label: 'Team mode', help: 'Off: ATF is for you alone, as it always was: no plan is shared, joined or synced, nothing connects to a database, nothing of teams shows. On: plans can be shared with your team (its Postgres server, below) and sync. Applies at once (atf team on / off).' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'host'], type: 'text', default: '', label: 'Postgres host', help: 'The team’s Postgres server for shared plans (at work: the Azure server, e.g. atf-team.postgres.database.azure.com).' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'port'], type: 'number', default: 5432, min: 1, max: 65535, label: 'Port', help: 'Its port.' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'database'], type: 'text', default: 'postgres', label: 'Database', help: 'The database the ATF tables are in (atf team setup, once per team).' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'user'], type: 'text', default: '', label: 'Your login', help: 'Who you log in as: at work your Entra login (your email). The database stamps every event you push with it.' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'token_command'], type: 'text', suggest: ['az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv'], default: '', label: 'Login command', help: 'A command that prints the password: run again for every connection (an Entra token expires; at work: az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv). Not set: $ATF_PG_PASSWORD.' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'ssl'], type: 'choice', choices: ['verify-full', 'require'], default: 'verify-full', label: 'TLS', help: 'verify-full: TLS, the server’s certificate checked; require: TLS without checking it.' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'secret_scan'], type: 'choice', choices: ['gitleaks', 'patterns'], labels: { gitleaks: 'nothing shared (gitleaks)', patterns: 'ATF’s own patterns (patterns)' }, default: 'gitleaks', label: 'Without gitleaks', help: 'Your shared plans’ documents and recorded files are checked for secrets before they go to the team: with gitleaks installed by gitleaks and ATF’s own patterns, whatever this says. Without it — gitleaks: they stay on this devpod until gitleaks is installed; patterns: they are checked by ATF’s own patterns alone and shared (fewer secrets recognised). Events are always checked.' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', 'secret_patterns'], type: 'lines', regex: true, default: [], label: 'Your team’s own secrets', help: 'Regular expressions, one per line, checked on top: what only your team knows is secret (an internal host name, a token format). E.g. corp\\.internal or XYZ-[0-9a-f]{32}.' },
  { scope: 'user', group: 'Backup (your private plans)', path: ['backup', '$panel'], type: 'backup', default: null, label: 'Backup', help: 'Your private plans’ logs and documents, encrypted here with your passphrase, to the team’s database (the server under Team): off until you turn it on. Only you can read them, not a teammate, not an admin. There is no reset: a lost passphrase cannot be recovered; keep it in a password manager. A plan can be left out on its page. atf backup restore brings them back on a new devpod.' },
  { scope: 'user', group: 'Team (shared plans)', path: ['team', '$check'], type: 'teamcheck', default: null, label: 'Check', help: 'atf team check: the login command, the connection, who you are there, the ATF tables, notifications, and how what you share is checked for secrets.' },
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
  { scope: 'project', group: 'Agents', path: ['approvals', 'route'], type: 'choice', choices: ['human', 'coordinator', 'terminal'], default: null, label: 'Permission requests', help: 'Where this project’s agents’ permission requests go, over yours: human (Needs you), coordinator (it decides first, or passes them to you), terminal (only the harness’s own prompt).' },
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

// ---- a workspace's own settings (atf-web, docs/workspaces.md): declared in its workspace.json,
// kept in [web.workspaces.<name>] of your config or of a project's (`scope: "project"`)
const WS_TYPES = ['text', 'choice', 'bool', 'number', 'multi', 'secret'];
/**
 * A workspace's declared settings, checked, as settings of the editor (SETTINGS' shape, with
 * `ws`). Throws with what is wrong in the declaration.
 */
export function workspaceSettings(name, title, decl) {
  if (decl == null) return [];
  if (!Array.isArray(decl) || decl.length > 40) throw new Error('"settings": a list (at most 40)');
  const seen = new Set();
  return decl.map((d, i) => {
    const at = `settings[${i}]`;
    if (!d || typeof d !== 'object') throw new Error(`${at}: an object`);
    if (typeof d.key !== 'string' || !/^[a-z][a-z0-9_]{0,40}$/.test(d.key)) throw new Error(`${at}.key: lowercase letters, digits, _`);
    if (seen.has(d.key)) throw new Error(`${at}.key: ${d.key} twice`);
    seen.add(d.key);
    if (!WS_TYPES.includes(d.type)) throw new Error(`${at}.type: one of ${WS_TYPES.join(', ')}`);
    if ((d.type === 'choice' || d.type === 'multi') && !(Array.isArray(d.choices) && d.choices.length && d.choices.every((c) => typeof c === 'string'))) throw new Error(`${at}.choices: a list of texts`);
    const scope = d.scope ?? 'user';
    if (scope !== 'user' && scope !== 'project') throw new Error(`${at}.scope: user or project`);
    return {
      scope,
      ws: name,
      group: `Workspace: ${title}`,
      path: ['web', 'workspaces', name, d.key],
      type: d.type,
      label: String(d.label || d.key).slice(0, 60),
      help: String(d.help || '').slice(0, 400) + (d.type === 'secret' ? `${d.help ? ' ' : ''}Best as env:NAME (an environment variable of atf-web) or file:~/path (a file with it): written here, it is plain text in the file.` : ''),
      default: d.type === 'secret' ? null : d.default ?? (d.type === 'multi' ? [] : d.type === 'bool' ? false : null),
      ...(d.choices ? { choices: d.choices } : {}),
      ...(d.type === 'number' ? { min: Number.isFinite(d.min) ? d.min : null, max: Number.isFinite(d.max) ? d.max : null } : {}),
    };
  });
}
/** env:NAME, file:path, or the value itself. */
export function resolveSecret(v) {
  if (typeof v !== 'string') return null;
  if (v.startsWith('env:')) return process.env[v.slice(4)] ?? null;
  if (v.startsWith('file:')) {
    const f = v.slice(5).replace(/^~(?=\/|$)/, process.env.HOME || '');
    try {
      return fs.readFileSync(f, 'utf8').trim();
    } catch {
      return null;
    }
  }
  return v;
}
/**
 * A workspace's settings' values: the project's (for `scope: project` ones), else yours, else
 * the default. `secrets`: their values (the server); else only whether each is set (the page).
 */
export function workspaceValues(decls, root = null, { secrets = false } = {}) {
  const mine = get(readScope('user').data, ['web', 'workspaces', decls[0]?.ws ?? '']) || {};
  let proj = {};
  if (root) proj = get(readScope('project', root).data, ['web', 'workspaces', decls[0]?.ws ?? '']) || {};
  const out = {};
  for (const d of decls) {
    const k = d.path[3];
    const v = d.scope === 'project' && proj[k] !== undefined ? proj[k] : mine[k];
    if (d.type === 'secret') out[k] = secrets ? resolveSecret(v) : v != null && resolveSecret(v) != null;
    else out[k] = v ?? d.default;
  }
  return out;
}

/**
 * Check one change {path, value} for `scope` (value null: back to the default, i.e. the
 * key goes). Returns the value to write, or throws with what is wrong.
 */
export function checkChange(scope, { path: p, value }, { themes = [], extra = [] } = {}) {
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
  if (scope === 'user' && p.join('.') === 'coordinator.name' && (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.trim()))) throw bad('a name: lowercase letters, digits, - _ (it starts with a letter)');
  // the prefix: ctrl, alt or cmd (shift too) with one key (a character, space, F1…F12)
  if (scope === 'user' && p.join('.') === 'web.prefix') {
    const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const m = /^((?:(?:ctrl|control|alt|option|shift|cmd|meta|super)\+)+)(space|f\d{1,2}|[^\s+])$/.exec(v);
    if (!m || !/ctrl|control|alt|option|cmd|meta|super/.test(m[1])) throw bad('ctrl, alt or cmd with a key, e.g. ctrl+b, ctrl+s, alt+a');
    return v;
  }
  if (scope === 'user' && p.join('.') === 'web.projects_dir' && (typeof value !== 'string' || !/^(~|\/)/.test(value.trim()))) throw bad('a folder: an absolute path, or one starting with ~');
  const s = [...SETTINGS, ...extra].find((x) => x.scope === scope && x.path.join('.') === p.join('.'));
  if (s?.type === 'secret') {
    if (typeof value !== 'string' || !value.trim() || value.length > 4000) throw bad('text: the secret, env:NAME or file:path');
    return value.trim();
  }
  if (s?.type === 'lines') {
    // a list of text, one per line (regular expressions: each must compile)
    if (!Array.isArray(value) || value.length > 200 || !value.every((x) => typeof x === 'string' && x.trim() && x.length <= 500)) throw bad('a list of lines');
    const lines = [...new Set(value.map((x) => x.trim()))];
    if (s.regex)
      for (const x of lines)
        try {
          new RegExp(x);
        } catch (e) {
          throw bad(`not a regular expression: ${x} (${e.message.replace(/^Invalid regular expression: /, '')})`);
        }
    return lines;
  }
  if (s?.type === 'teamcheck' || s?.type === 'backup') throw bad('not a setting');
  if (s?.type === 'workspaces') {
    if (!Array.isArray(value) || !value.every((x) => typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(x))) throw bad('a list of workspace names');
    return [...new Set(value)].sort();
  }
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
    if (typeof x !== 'string' || !/^[\w.:/@+#-]{1,100}$/.test(x)) throw bad(`${what}: letters, digits and . : / @ + # - only`);
  };
  if ((role === 'coordinator' || role === 'agent') && !rest.length && (field === 'model' || field === 'thinking')) {
    if (field === 'model') id(value, 'model');
    else level(value);
    return value;
  }
  // yours and herdr's only: a project's file must not switch approvals off
  if (scope !== 'project' && (role === 'coordinator' || role === 'agent') && !rest.length && (field === 'mode' || field === 'allow_all')) {
    if (field === 'mode' && !k.mode) throw bad(`${kind} takes no mode`);
    if (field === 'mode' && !k.modes.includes(value)) throw bad(`mode: one of ${k.modes.join(', ')}`);
    if (field === 'allow_all' && !k.allowAll) throw bad(`${kind} takes no allow_all`);
    if (field === 'allow_all' && typeof value !== 'boolean') throw bad('true or false');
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
