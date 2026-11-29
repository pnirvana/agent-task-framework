# Workspaces in atf-web

Status: design, agreed in discussion on 2026-11-29; to be built on the `workspaces` branch.

atf-web grows features (files, merge requests, pipelines, …) that would crowd the cockpit.
Like Blender's workspaces (Modeling, Sculpting, Animation), atf-web gets **workspaces**: each
a layout of its own for one kind of work, switched between in the top bar. The **cockpit**
is the first; **Files** the second. Workspaces are **plugins**: others (and their agents)
can add one without changing ATF. What stays central to all of them is ATF itself: plans,
tasks, coordinators, agents, what needs you.

## 1. The shared frame

Every workspace sits in the same frame; only the area between is the workspace's own.

```
┌ top bar: brand · [Cockpit] [Files] [GitLab] · search · Needs you pill · focus · ⚙ ┐
│┌ Needs you ┐                                                    ┌ details ┐ │
││ (slide-in │          the workspace's own layout                │ (slide- │ │
││  outside  │                                                    │  in)    │ │
││  cockpit) │                                                    │         │ │
│└───────────┘                                                    └─────────┘ │
├ terminal panel: coordinators, agents, shells (always the same) ─────────────┤
└──────────────────────────────────────────────────────────────────────────────┘
```

- **Top bar:** the workspace tabs (each with a badge of its own, e.g. "2" failed pipelines),
  the search (its commands include every workspace's), the Needs you pill, the focus chip,
  settings.
- **Needs you:** one list, shared. In the cockpit a panel, as now; in every other
  workspace it **slides in from the left** over the workspace (the details' mirror
  image), with the same items, inline answers and actions. Opened with the Needs you pill,
  a key that works everywhere (`n`, see §6), or a notification (it opens at that item). It
  never opens by itself: a new item pulses the pill and counts on the tab title. Answering
  in place removes the item; the slide-in closes when nothing is left. "Open" on an item
  shows it in the details, so both slide-ins can be open at once.
- **Details:** the panel that slides in from the right (a task, a plan, a run, a file, a
  diff, settings, new plan), shared; a workspace can add kinds of its own (§3).
- **Terminal panel:** shared and always the same across workspaces, so a coordinator can
  be answered from anywhere.
- **The rail** (the icons on the far left): the shown workspace's own panels (the cockpit's
  Plans, Needs you, Your tasks; Files' explorer), then Needs you (the slide-in) and the
  terminal, always. `alt+shift+1…4` toggle the workspace's panels.
- **Focus** (one plan) applies to every workspace: each shows what belongs to the focused
  plan, and the search says so (as today).

## 2. Switching

- Tabs in the top bar; `ctrl+alt+1` … `9` (the workspace's place in the tabs; `ctrl+1` … `9` are the browser's); the search
  (`>workspace files`).
- Each workspace remembers its own state (layout, scroll, what it shows); the details,
  Needs you and the terminal panel are the frame's and stay as they are when switching.
- The URL carries the workspace (`?ws=files`), like the focus: a browser tab per workspace
  works, and the focus menu's "new tab / window" opens the workspace you are in.
- A workspace can be hidden (Settings › Workspaces); the cockpit cannot.

## 3. A workspace: the plugin contract

A workspace is a folder with a manifest, a client module and, optionally, a server module.

```
<workspace>/
  workspace.json     {name, title, icon, version, api: 1, needs?: [kinds], settings?: [...]}
  client.mjs         export default function mount(el, atf) { …; return { unmount() } }
  server.mjs         optional: export default function routes(atf) { return { 'GET /…': handler } }
```

Where they come from (only these, never fetched or discovered elsewhere):

- built in: `adapters/web/workspaces/<name>/` (the cockpit, Files);
- yours: `~/.config/atf/workspaces/<name>/` (as live plugins, `docs/live-plugins.md`);
- later, possibly a project's.

Settings › Workspaces lists what is loaded (where from, its version), with a switch each.

### The client API (`atf`, versioned: `api: 1`)

- **Read:** `atf.plans()` (open plans with their folded state), `atf.plan(key)`,
  `atf.task(plan, id)`, `atf.agents(plan)`, `atf.projects()`, `atf.focus()`,
  `atf.on('change', fn)` (the plans or agents changed).
- **Act:** `atf.openTask(plan, id)`, `atf.openPlan(plan)`, `atf.openDetails(kind, args)`
  (its own detail kinds), `atf.showTerminal(handle)`, `atf.act(plan, task, action, message)`
  (the human's actions: approve, request changes, answer, note: the same as the cockpit's).
- **Add to the frame:** `atf.command({label, key?, run, words?})` (search commands),
  `atf.key(key, label, run)` (a single key, in this workspace only, never the frame's),
  `atf.panel({id, label, svg | icon, shown, toggle, badge?})` (a panel of its own on the
  rail; the workspace hides and shows it), `atf.badge(n)` (its tab's badge), `atf.detailKind(name, render)`,
  settings of its own: declared in `workspace.json` (`settings`), in the settings editor,
  stored in `[web.workspaces.<name>]` of your config or a project's; secrets (`env:`,
  `file:`) for the server part only (built: `docs/workspaces.md`).
- **Server:** `atf.fetch(path, opts)` calls its own server routes.

### The server API

`server.mjs` gets routes under `/api/ws/<name>/…` (the same sign-in and checks as the rest),
and `atf` with: the plans (read), the project folders, its own settings (secrets such as a
GitLab token stay on the server), `atf.lookup(ref)` (§5), and `atf.needs(items)` (§4).

**Trust:** a workspace's server code runs with your rights on the machine, terminals
included. Only workspaces you installed load; each is listed, with an off switch.

## 4. Needs you items from a workspace

A workspace reports items; the cockpit decides how they show.

```js
atf.needs([
  { id: 'mr-42-pipeline',               // stable: the same id is the same item
    plan: 'refunds-510d',               // required: Needs you items belong to a plan
    task: 'T4',                         // optional: shown on the task's card and details too
    kind: 'pipeline-failed',            // declared in workspace.json: label, urgency
    title: 'Pipeline failed: !42 Idempotent refunds',
    detail: 'job test:unit: 3 tests failed',
    since: '2026-11-29T10:12:00Z',
    actions: [{ label: 'Open in GitLab', url: '…' }, { label: 'Show', view: 'mr/42' }] },
]);
```

- **Always through a plan.** An item without a plan is refused (the workspace's log says
  so). What does not belong to a plan never reaches Needs you: it stays in the workspace,
  counted on its tab's badge. If it matters to your work, it belongs to a plan.
- **Shown like the cockpit's own:** in its plan's box, ranked by its declared urgency,
  marked with the workspace's icon; it counts in the top bar, the tab title, notifications;
  focus filters it with its plan.
- **They come and go with their cause:** the workspace reports its current list; an item
  not reported any more is gone (as a question once answered). A workspace that stops
  answering drops its items, and the top bar says so.
- **You decide, per workspace and kind** (Settings › Workspaces): show / show without
  notifying / off.
- **Limits:** a number of items per workspace; always labelled with their source; actions
  are links and "show it in the workspace" only (what changes things happens in its view).
- **To the coordinator (optional, per kind, off by default):** an item of a plan also goes
  to its coordinator (a plan note that wakes it: "pipeline failed for T4's MR"), so it can
  act without you relaying it. Off by default: it spends tokens and acts on your behalf.

## 5. Linking to plans and tasks

Workspaces link their things to plans with what plans already record:

- `atf.lookup({branch} | {commit} | {url} | {path})` -> `{plan, task}` or null: a task's
  artifacts (branches, commits, merge request URLs agents reported), the files a task
  changed (§15 changes), the plan's project folder (its git remotes).
- Only recorded facts link; no guessing from titles.
- Later: "Link to a plan…" in a workspace's view (e.g. a colleague's merge request to your
  plan), recorded in the plan as an artifact, so the link is visible and stays.

## 6. Keys

- `ctrl+alt+1` … `9`: workspaces. `n`: Needs you (slide-in outside the cockpit); `n` as
  "message" in a task's details moves to the details' buttons (and `r` answers, as now).
- A workspace's own keys work in it only, and must not take the frame's (`⌘K`, `F`, `f`,
  `C`, `g`, `,`, `?`, `>`, `ctrl+\``, `alt+…`); the switcher refuses a workspace that does.

## 7. Files: the first workspace, built through the API

The test of the API: Files uses only `atf.*`, no shortcuts into the core. If it cannot,
the API is not right yet.

- **Left:** the projects (of the plans; in focus, the focused plan's), each a file tree
  (git-ignored files dimmed or hidden; a filter box).
- **Middle:** the file (the cockpit's viewer: syntax colours, Markdown rendered), several
  open as tabs.
- **Marks from the plans:** files a task changed carry its id (`T4`); a click on it opens
  the task in the details; the plan's documents marked as such.
- **Actions:** open the file's diff for a task; "copy path"; open a shell in its folder
  (the terminal panel). Editing: not in the first version (agents edit; you review).

## 8. Steps

1. The frame and the switcher, the cockpit as the first workspace (in the same frame and
   switcher; it stays the page's own code, not a plugin: it is the plans view itself);
   Needs you as a slide-in outside the cockpit.
2. Files, through the API.
3. The workspace guide (`docs/workspaces.md`, agent-friendly, like `docs/live-plugins.md`;
   template in `examples/workspaces/template/`); Settings › Workspaces (a switch each,
   `[web] workspaces_off`). Done.
4. A sample workspace from the guide: GitLab merge requests and pipelines linked to plans
   and tasks (built by an agent from the guide, as the guide's test).

## Open

- Panels a user can rearrange (docking, as in Blender): not now; each workspace has a
  fixed layout.
- Workspaces of a project (`.atf/workspaces/`): later, if needed.
