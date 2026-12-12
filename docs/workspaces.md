# Workspaces: adding a view of your own to atf-web

atf-web shows ATF's plans in the **cockpit**. Other kinds of work get a **workspace** of
their own: a tab in the top bar with its own layout, next to the cockpit. **Files** is the
first one (a project's files, with what tasks changed marked). A workspace is a **plugin**:
a folder with a manifest and a JavaScript module, written without changing ATF.

This guide is written so that an agent can build a workspace from it alone. If you are an
agent asked to write one, read it to the end. The checklist in
[Writing a workspace, step by step](#writing-a-workspace-step-by-step) is the procedure.

- Template (every part of the API used once): [`examples/workspaces/template/`](../examples/workspaces/template/)
- Full example: Files, [`adapters/web/workspaces/files/`](../adapters/web/workspaces/files/)
- The design and what is still to come: [`docs/workspaces-design.md`](workspaces-design.md)

## How it fits together

```
┌ top bar: [Cockpit] [Files] [Yours] · search (⌘K) · Needs you · focus · settings ─┐
│ rail │                                                         ┌ details ┐      │
│ ◉ N  │            your workspace's area (mount(host, atf))     │ (slides │      │
│ ▣ ⋯  │                                                         │   in)   │      │
│ ── ▭ │                                                         └─────────┘      │
│      ├ terminal panel: coordinators, agents, shells (the same in every workspace) ┤
└──────┴────────────────────────────────────────────────────────────────────────────┘
```

Every workspace sits in the same **frame**; only the area in the middle is yours.

- **The top bar:** the workspace tabs, the search, the Needs you count, the focus (one plan),
  settings.
- **The rail** on the far left: Needs you (it slides in from the left), your workspace's own
  panels (`atf.panel`), the terminal.
- **The details** slide in from the right: a task, a plan, a file, a diff.
- **The terminal panel:** coordinators, agents and shells, so a coordinator can be answered
  from anywhere.

Your workspace reads ATF's state and acts through the `atf` object it is given; it never
reaches into the cockpit's code. What belongs to ATF (plans, tasks, coordinators, what needs
you) stays the cockpit's: your workspace links to it.

## Where workspaces live and how they load

- **Yours:** `~/.config/atf/workspaces/<name>/` (or `$XDG_CONFIG_HOME/atf/workspaces/`).
  The folder can be a link to one elsewhere, e.g. a workspace you develop in a repository of
  its own: `ln -s ~/dev/my-workspace ~/.config/atf/workspaces/mine`.
- **Built in:** `adapters/web/workspaces/<name>/` (Files, Shells, Kubernetes).
- `<name>`: lowercase letters, digits and `-`, up to 41 characters. It is the workspace's id:
  in the URL (`?ws=<name>`), its routes (`/api/ws/<name>/…`) and its files
  (`/ws/<name>/<file>`).
- atf-web reads the folders when the page loads: after adding or changing a workspace,
  **reload the page**. A `server.mjs` is loaded once: after changing it, **restart atf-web**
  (`atf-web restart --web-only`: the agents keep running).
- A workspace that does not load is listed with the reason in **Settings › Yours ›
  Workspaces** (and a message shows when the page loads). There each workspace has a switch:
  off, it is not loaded at all (its tab, keys, search and routes go). The cockpit is always on.

```
~/.config/atf/workspaces/<name>/
  workspace.json   the manifest
  client.mjs       the page part: export default function mount(host, atf)
  server.mjs       optional: routes on atf-web's server
  *.css, …         optional: any other file, served at /ws/<name>/<file>
```

### `workspace.json`

```json
{ "title": "GitLab", "icon": "◆", "version": "0.1", "api": 1, "search": true }
```

| Field | | |
|---|---|---|
| `api` | required | `1`: the API this guide describes. Another number is refused. |
| `title` | | the tab's name (up to 40 characters; default: the folder's name) |
| `icon` | | one character or emoji for the tab (default `▣`) |
| `version` | | yours, shown in Settings |
| `search` | | `true`: `client.mjs` exports `search(atf, q)` (see [Adding to the search](#adding-to-the-search)) |
| `settings` | | its own settings (see [Settings of its own](#settings-of-its-own)) |
| `terminals` | | `true`: it shows terminals itself (Shells): the frame's terminal panel is not there in it (no rail button, `ctrl+\`` does nothing), and `client.mjs`'s export `showTerminal(atf, id)` shows what the frame would show in the panel (a coordinator's terminal from Needs you, `g`, the search) (see [Terminals in your area](#terminals-in-your-area)) |
| `opens` | | `["file"]`: `client.mjs` exports `openFile(atf, root, path)`; a file shown in the details then offers "Open in <title>"; `"folder"`: `openFolder(atf, root, dir)`, a task directory's name then opens it there (see [Opening what the cockpit shows](#opening-what-the-cockpit-shows)) |

## The page part: `client.mjs`

```js
export default function mount(host, atf) {
  host.append(/* your layout */);
  atf.on('change', draw);          // the plans or agents changed
  return { unmount() { /* … */ } }; // optional
}
```

- `mount` is called **once**, the first time the workspace is shown. Switching away hides
  it; switching back shows it as it was. Keep your state in the closure.
- **Keep your layout as the user leaves it** (sizes, what is shown or folded) in
  `localStorage` under `atf.layout.<name>.<what>` (Files: `atf.layout.files.width`).
  "Reset the layout" (⌘K, Settings › This browser) removes every `atf.layout.` key and
  reloads, so your workspace comes back as it starts. Keep what is open (tabs, a selection)
  under other keys: a reset leaves it.
- `host` fills the area between the rail, the top bar and the terminal panel. Lay it out
  with `position: absolute; inset: 0` or a grid inside it.
- `unmount` is called when the workspace is switched off in Settings.
- It is an ES module loaded by the browser: import other files of your folder with relative
  paths (`import { x } from './lib.mjs'`). There is no bundler and no npm: plain JavaScript.

### Styling

Use the cockpit's theme variables, so your workspace follows the theme the user picked:
`--base` `--mantle` `--crust` (backgrounds, darker to darkest), `--surface0` `--surface1`
`--surface2` (raised, hover, borders), `--fg` `--fg-dim` `--subtext0` `--overlay1` (text),
`--line` (separators), `--accent`, `--blue` `--peach` `--yellow` `--err` (colours),
`--ui` `--mono` (fonts), `--radius`.

The cockpit's classes work too: `btn` (a button), `meta` (dim small text), `meta err`,
`mono`. Your own stylesheet: put it in your folder and add it once, with a prefix of your
own for its classes (Files uses `fx-`):

```js
if (!document.getElementById('ws-mine-css'))
  document.head.append(Object.assign(document.createElement('link'), { id: 'ws-mine-css', rel: 'stylesheet', href: '/ws/mine/mine.css' }));
```

## The client API (`atf`, version 1)

### Reading

| Call | Returns |
|---|---|
| `atf.plans()` | the open plans: `[{key, id, title, root, project: {name, dir}, st, agents, coordinator, tip}]`. `key` identifies a plan in every other call; `st` is its folded state (`st.tasks[id]`: `title`, `status`, `owner`, …; `st.docs`: its documents); `coordinator`: its running coordinator's name, or null (`tip`: why not) |
| `atf.plan(key)` | one plan (the cockpit's own object; read only) |
| `atf.focus()` | the id of the plan in focus, or null: show what belongs to it only |
| `atf.projects()` | the projects: `[{name, dir, root}]` (`root`: its `.atf` folder, what the calls take) |
| `atf.currentPlan()` | the plan in view, as `g` takes it: `{key, title, coordinator, tip}` (`coordinator`: its running coordinator's name, or null; `tip`: why not) |
| `atf.file(root, path)` | a file of a project: `{text, size, truncated}` or `{binary}` (a promise) |
| `atf.changes(key)` | the files each task of a plan changed (a promise) |
| `atf.diff(key, task, file)` | a diff's text (unified): what `task` changed (`null`: the whole plan), in one `file` of the project or (`null`) all (a promise) |
| `atf.on('change', fn)` | `fn()` whenever the plans or agents changed |
| `atf.on('shown', fn)` | `fn()` each time the user switches to your workspace |
| `atf.pressing()` | whether a mouse button is held: a redraw now would replace the element under the pointer and lose the click. A redraw of your own (polling, a timer) waits: `if (atf.pressing()) return atf.afterPress(draw);` (`change` already waits) |
| `atf.afterPress(fn)` | `fn()` once the mouse button is released, after the click (once per `fn`) |
| `atf.settings(root?)` | its own settings' values (a promise); with a project's `root`, that project's for `scope: "project"` ones. Secrets only as `true` / `false` (set or not) |
| `atf.on('settings', fn)` | `fn()` when one of its settings was changed in the settings dialog |

vi keys: with `[web] vi_mode` on, your textareas and text inputs get vi keys too (esc → normal mode; there ⏎ sends as ⌘/ctrl+⏎ in a textarea, ⏎ in an input). A field where that does not fit (a filter that esc closes) opts out with `data-vi="off"`.

### Acting

| Call | Does |
|---|---|
| `atf.openPlan(key)`, `atf.openTask(key, id)` | the plan or task in the details |
| `atf.openFile(key, path)`, `atf.openDiff(key, task, file)` | a file, or what a task changed, in the details |
| `atf.act(key, task, action, message)` | the human's actions, as the cockpit's buttons (`approve`, `request_changes`, `answer`, `note`, …) |
| `atf.askCoordinator(text, {plan}?)` | types `text` into the coordinator of the plan in view (see `atf.context`), or of `plan` (a key: one the user picked), and shows its terminal, so its answer is seen. `true` if sent |
| `atf.goCoordinator(plan?)` | shows that coordinator (the frame's `g`), or `plan`'s; where none runs, its place, to start one |
| `atf.showTerminal(handle)` | a session in the terminal panel |
| `atf.newShell(root, dir, {show})` | a shell in a folder of the project (`root` empty: `dir` an absolute folder, or home), in the terminal panel (`show: false`: not shown there); → `{id, name, cwd}`, or null |
| `atf.setSetting(key, value)` | one of its own settings changed, as in the settings dialog (kept in your config at once; `on('settings')` follows) |
| `atf.edit(root, file, line)` | the user's editor (`$VISUAL` / `$EDITOR`) on a file of the project, at a line, in the terminal panel |
| `atf.switchTo(name)` | another workspace |
| `atf.toast(text, isError)` | a short message at the bottom |
| `atf.render.markdown(text, {onLink})`, `atf.render.code(text, path)`, `atf.render.diff(text)` | the cockpit's viewer: Markdown rendered (sanitized), code with colours and line numbers, a diff in colour (long lines scroll). Return elements |
| `atf.fetch(route, body)` | your own server route (below): GET without `body`, POST with. A promise of its JSON |

### Adding to the frame

| Call | Adds |
|---|---|
| `atf.context(() => ({plan: key}))` | which plan your view shows now (a selected item, an open file). The frame's `g`, `atf.askCoordinator` and `atf.currentPlan` then use that plan. Return `{}` when none |
| `atf.key(key, label, run)` | a key, while your workspace is shown and no field or terminal has the keyboard. One character; not one of the frame's (below). Listed in the search's Keys mode (`?`) |
| `atf.prefixKey(key, label, run)` | a key after the frame's prefix (`ctrl+b` unless changed: `[web] prefix`, one for the page; `atf.prefix()` says which), on your workspace's page outside fields: a character or a key's name (`ArrowLeft`). Files splits its panes with it (`v`, `-`, `x`, `z`, `h j k l`). Yours win over the frame's on your page (its `z`, the terminal panel taller, still works in the panel). Listed in the key help and the search |
| `atf.command({label, run, key?, words?})` | a command in the search (`>`); `key` is shown beside it, `words` help finding it |
| `atf.panel({id, label, icon or svg, shown, toggle})` | a panel of yours on the rail. `shown()` says whether it is shown, `toggle()` shows or hides it (your code does the hiding). `alt+shift+1…4` toggle the first four. `icon`: a character; `svg`: the inside of a 20×20 `<svg>`, drawn with strokes |
| `atf.badge(n)` | a number on your tab (0: none) |

**The frame's keys**, which a workspace cannot take: `n`, `F`, `f`, `C`, `g`, `,`, `?`,
`>`, `s`, `S`, `N`, `c`, `a`, `x`, `r`, `L`, `d`, `o`, `[`, `]`, Escape, and everything with
`ctrl`, `alt` or `⌘`. `atf.key` with one of them is refused (a warning in the browser's
console). Inside an element of your own that has the focus (a list, a viewer), handle any
key in its `keydown` and call `e.stopPropagation()`, so the frame does not act on it too:
Files does this for `j` `k` in its tree and `a` in its file view.

**Focus.** If parts of your workspace take the keyboard, show which one has it (Files draws
an accent line along the top of the focused part, with `:focus-within`), and give them
`tabindex="0"`.

### Adding to the search

With `"search": true` in the manifest, `client.mjs` exports a second function. The search
(⌘K) calls it while the user types, even before your workspace was ever shown:

```js
export async function search(atf, q) {
  return [{ label: 'what it is', detail: 'where, dimmed', icon: '◆', tip: 'all of it', run: () => { /* open it */ } }];
}
```

`label` comes first and tells the item apart (a file's name); `detail` follows it, dimmed
(where it is: its folder, its project). Both are searched. `tip` (optional) is the tooltip
of an item the popup cuts off (default: the label and detail); Files gives a file's full
path.

Return at most a few dozen items, quickly (it is called as the user types). Respect
`atf.focus()`. To show an item in your workspace, `await atf.switchTo('<name>')` in `run`
and then open it there (Files keeps the item until its `mount` ran).

## Terminals in your area

The terminal panel shows one terminal at a time; a workspace can show terminals in its own
area (Shells: panes). A terminal is drawn once per page: shown in your element, it leaves
the panel (or another element), and back.

| Call | Does |
|---|---|
| `atf.terminals()` | the terminals the panel lists, grouped as there: `[{plan: {key, title, colour, project, root, dir, needs} \| null, kind: 'plan' \| 'drafts' \| 'shells', items: [{id, kind: 'coordinator' \| 'agent' \| 'shell' \| 'draft', label, name, status, since, exited, cwd?, fg?, state?, task?, harness?, herdr?}]}]` |
| `atf.terminal(id, el, {focus, soft})` | shows terminal `id` in element `el` (give it `position: relative`); `soft`: not taken from where it is on screen now (then `false`): use it when you redraw, not when the user asked. `atf.terminal(null, el)` empties `el` |
| `atf.terminalElsewhere(id, el)` | whether terminal `id` is on screen somewhere else in this page |
| `atf.focusTerminal(id)` | the keyboard to it |
| `atf.closeShell(id, {ask})` | ends a shell, asking first while a command runs in it (`ask: false`: never); `true` if it ended |
| `atf.onKey(fn)` | `fn(e, id)` for every key while your workspace is shown: pressed in one of your terminals (`id`) or on the page outside fields (`id` null), before anything else. Return `true` to take it: the terminal does not get it, nor the frame (a prefix key, as Shells' `ctrl+b`) |
| `atf.window()` | the workspace this page shows alone (in a window of its own), or null |
| `atf.openWindow()` | your workspace in a window of its own: `/?ws=<name>&window=<name>`, the same address and sign-in, without the rail, the tabs and the terminal panel. The browser's window, or null if it blocked it |

## Opening what the cockpit shows

With `"opens": ["file"]` in the manifest, `client.mjs` exports a function the frame calls
when the user asks to open a file of a project in your workspace (the button "Open in
<title>" on a file in the details, which then close):

```js
export async function openFile(atf, root, path, opts) {
  await atf.switchTo('<name>'); // shows it (mount runs the first time)
  /* then show `path` of project `root` */
}
```

A diff of one file in the details offers the same button; `openFile` then gets a fourth
argument, `{diff: {key, task}}` (the plan's key, the task: `null` for the plan's diff), so
it can show that diff (Files shows it in place of the file). Like `search`, `openFile` can
be called before your workspace was ever shown: keep what to open until `mount` ran
(Files does).

With `"folder"` in `opens` as well, `client.mjs` exports `openFolder(atf, root, dir)`: a
folder of the project (a task's directory, relative to the project folder) to show. The
names in a plan's Task directories are then links to it (the first workspace that opens
folders; Files unfolds and selects it in its tree).

## Settings of its own

Declare them in `workspace.json`; atf-web shows them in its settings dialog (a group
"Workspace: <title>"), checks what is typed, and keeps them in the config files:

```json
"settings": [
  { "key": "url",     "type": "text",   "label": "GitLab URL", "default": "https://gitlab.com" },
  { "key": "token",   "type": "secret", "label": "Token", "help": "read_api is enough" },
  { "key": "poll",    "type": "number", "label": "Refresh (s)", "default": 60, "min": 10, "max": 3600 },
  { "key": "mine",    "type": "bool",   "label": "Only my merge requests", "default": true },
  { "key": "view",    "type": "choice", "label": "Show", "choices": ["list", "board"], "default": "list" },
  { "key": "project", "type": "text",   "label": "GitLab project", "scope": "project" }
]
```

| Field | | |
|---|---|---|
| `key` | required | lowercase letters, digits, `_`; unique in the workspace |
| `type` | required | `text`, `choice` (with `choices`), `bool`, `number` (`min`, `max`), `multi` (several of `choices`), `secret` |
| `label`, `help` | | what the dialog shows |
| `default` | | the value when none is set |
| `scope` | | `user` (default): Settings › Yours, kept in `~/.config/atf/config.toml`. `project`: Settings › Project, kept in the project's `.atf/config.toml` (a project's own value, e.g. its GitLab project id; yours, written by hand in your config, is the fallback) |

Kept as `[web.workspaces.<name>]` in the file: `key = value`. A declaration that is wrong
(an unknown type, a choice without choices) keeps the workspace from loading, and Settings
says why. The settings stay editable while the workspace is switched off.

**Secrets** (`type: "secret"`) never reach the page: `atf.settings()` in the page says only
whether one is set; the server part gets the value. The value is best one of:

- `env:NAME`: an environment variable of atf-web (`env:GITLAB_TOKEN`);
- `file:~/path`: a file holding it (its text, trimmed);
- the secret itself: possible, but then it is plain text in your config file.

Read them where they are used: in the page `await atf.settings()` (again on
`atf.on('settings', …)`), on the server `atf.settings(root)` in a route.

## The server part: `server.mjs` (optional)

For what the browser cannot do: read files, call an API with a token, run a command.

```js
export default function routes(atf) {
  return {
    'GET items': async (query) => ({ items: [] }),             // GET /api/ws/<name>/items?…
    'POST item': async (query, body) => ({ ok: true }),        // POST, body: the JSON sent
  };
}
```

- A route is `'<METHOD> <path>'`; the handler gets the query (an object of strings) and,
  for POST, the JSON body. What it returns is sent as JSON; what it throws is an error
  response. In the page: `atf.fetch('items?x=1')`, `atf.fetch('item', {…})`.
- **A file as the answer** (a download): return `{ $file: '/absolute/path', name: 'shown.txt' }`
  (and `type`, a MIME type, if you know it); atf-web sends the file as an attachment. Link
  to the route from the page (`<a href="/api/ws/<name>/<route>?…">`): the sign-in cookie
  goes along.
- **Files in a request** (an upload): send them base64-encoded in the JSON body; a
  workspace's request may be up to 70 MB. Check names and folders on the server as you
  would any path (Files: `POST upload`).
- The routes sit behind atf-web's sign-in, like the rest of its API.
- `atf` on the server:

| Call | Returns |
|---|---|
| `atf.projects()` | the known projects: `[{root, dir, name}]` |
| `atf.project(root)` | `{root, dir}` of a known project; **throws for any other**: use it to check a `root` from the page |
| `atf.plans(root)` | the plans of a project, folded |
| `atf.settings(root?)` | its own settings' values, secrets resolved (`env:`, `file:`); with `root`, that project's for `scope: "project"` ones |
| `atf.log(message)` | a line in atf-web's log |
| `atf.name` | your workspace's name |
| `atf.user()` | who uses atf-web (one person per server today; keep what is a user's under this name) |
| `atf.stateDir()` | a folder of its own for what it keeps (`$XDG_STATE_HOME/atf/web/ws/<name>/`, made when asked for) |
| `atf.sessions` | programs of your own in a project's folder (below) |

### Sessions of its own

A workspace can run a program in a terminal session of atf-web's session daemon (an agent
it asks questions, a watcher) and type into it. The session is listed under **Shells** in
the terminal panel, where the user sees it and can type into it too; the supervisor leaves
it alone. In the page, `atf.showTerminal(id)` shows it.

| Call | Does |
|---|---|
| `atf.sessions.start({root, name, argv, dir?, env?})` | runs `argv` (the program and its arguments, strings) in the project's folder, or `dir` inside it, with `env` added; `root: null`: of no project, in the home folder (Kubernetes' logs and shells); → `{id, name}` (a promise) |
| `atf.sessions.input(id, text, {paste = true, submit = true})` | types `text` into it: pasted (bracketed, as a terminal pastes), then ⏎. `paste: false` types it as it is. Only into its own sessions |
| `atf.sessions.get(id)` | `{id, name, cwd, started, exited, code}` of one of its sessions, or null |
| `atf.sessions.list()` | its sessions |
| `atf.sessions.remove(id)` | ends it and drops it from the list |

To start an agent with a first prompt, pass the prompt as an argument (most agent CLIs
take one); later prompts go in with `input`. Keep the session's id where your workspace
finds it again (a file of your own), and check it with `get`: a restarted daemon has ended
it.

**Trust.** Your server code runs inside atf-web with the user's rights on the machine.
Check every path you get from the page against the project's folder (resolve it, then make
sure it is still inside `dir`, as Files does), never run what the page sends as a command,
and keep secrets (tokens) on the server: declare them as `secret` settings and read them with
`atf.settings()` in the server part; never send them to the page.

## Writing a workspace, step by step

1. **Decide what it shows and how it links to plans.** A workspace is for one kind of work.
   What a plan or task already records (its project folder, the files its tasks changed,
   branches and merge requests its agents reported) is how your items link to plans: only
   link what is recorded, never guess from titles.
2. **Copy the template:** `cp -r examples/workspaces/template ~/.config/atf/workspaces/<name>`.
   Set `title`, `icon` in `workspace.json`; drop `"search"` and the `search` export if you
   do not add to the search; drop `server.mjs` if you need no server part. Declare what
   the user must or may set (`settings`): a URL, a token (`secret`), per project what
   differs per project.
3. **Draw the view** in `mount`: your layout into `host`, redrawn on `atf.on('change')`
   (keep scroll positions and what is being typed: redraw only what changed).
4. **Link to ATF:** `atf.openTask`, `atf.openPlan` for ATF's things; `atf.context` for the
   plan your view shows, so `g` and asking the coordinator work.
5. **Add keys, commands, panels** where they help (`atf.key`, `atf.command`, `atf.panel`),
   none of the frame's keys.
6. **The server part**, if any: routes that check what they get (`atf.project(root)`), no
   secrets to the page.
7. **Try it:** reload the page (`atf-web restart --web-only` after changing `server.mjs`). The workspace's
   tab shows; if it does not, Settings › Yours › Workspaces says why. The browser's console
   shows errors of `client.mjs`; atf-web's log those of `server.mjs`.
8. **Check:** another theme (Settings › Yours › Theme) still reads well; the terminal panel
   hidden and shown, the window narrow; with the focus on one plan (`F`), only its things
   show; the keys do not fire while typing in a field.

## Not there yet

From the design ([`workspaces-design.md`](workspaces-design.md)), still to come:
Needs you items from a workspace (`atf.needs`, always through a plan), `atf.lookup` (from a
branch, commit or URL to its plan and task) and detail kinds of your own
(`atf.detailKind`). Until then: a badge on your tab
(`atf.badge`) for what waits in your workspace, and `atf.act(key, task, 'note', …)` to tell
a plan's coordinator.
