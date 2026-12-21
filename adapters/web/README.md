# ATF web UI

ATF in the browser, as a cockpit: follow plans, answer, review, give direction,
start and replace coordinators, watch every build and test, and type into every agent,
without herdr or a terminal. Design: [docs/webui-design.md](../../docs/webui-design.md).

## Start

Installing, step by step (also for an agent helping you): [INSTALL.md](../../INSTALL.md).

```sh
atf-web                     # starts it in the background; prints http://localhost:7420/?token=…
atf-web status              # what runs (atf-web, its log, the session daemon)
atf-web restart             # after a pull: atf-web and the session daemon (agents end)
atf-web restart --web-only  # only atf-web: the agents go on (it warns if the daemon is out of date)
atf-web stop                # atf-web, the session daemon, its agents, the sync
```

After a restart that changed the page, an open page says "atf-web was updated · reload" at
the top and waits for a click (it never reloads by itself; folds, panels, the lens and the
open details come back). The page includes the workspaces shown (their
files the page loads; a `git pull` in a workspace's checkout counts). A restart that changed
only a server (atf-web's, a workspace's `server.mjs`) leaves it as it is.

A button waits (blinks) while its request runs. With no answer after 15 seconds the page asks
atf-web whether the request arrived: still running (an action may take minutes), it waits on;
lost on the way (a dropped connection), it stops and says nothing was done, try again; atf-web
not answering, it stops and says to reload to see whether it went through.

Open the printed URL once per browser: the token sets a cookie for a year, after which
`http://localhost:7420` is enough. `atf-web url` prints it again. The server listens on
127.0.0.1 only and answers requests addressed to `localhost` only (a web page cannot reach
it under a name of its own).

On a remote machine (a devpod), tunnel the one port and open the URL locally:

```sh
ssh -L 7420:localhost:7420 <devpod>
```

`atf-web` starts ATF's session daemon (`atf-sessiond`) if it is not running (and replaces
one running older code), and runs the supervisor: finished agents are closed, an idle
coordinator is nudged when something needs it. Agents run in the daemon, so they keep
running when you close the page or restart only atf-web (`--web-only`); `atf-web stop`
or a plain restart ends them. Each config folder (`XDG_CONFIG_HOME`) has its own daemon:
a test setup runs beside yours on its own port. Pick the agent kind in the settings (`,`) or in `~/.config/atf/config.toml`:

```toml
[sessions]
agent_kind = "copilot"   # pi | copilot | opencode | claude | codex
```

Every 30 s atf-web writes down how the machine stands in `~/.local/state/atf/web-stats.log`
(kept across a devpod's restart, 2 × 5 MB at most): its own memory, CPU and how long its
event loop was held up; the container's memory against its limit, OOM kills, CPU
throttling; the biggest processes. When a devpod is killed and you cannot ask Kubernetes
why, its last lines before the next `start` say how it stood. `--no-stats` turns it off.

Plans that run in **herdr** show here too: their coordinators and agents count as running,
and their panes are mirrored in the terminal panel (typed into as well; herdr keeps the
pane's size).

## Demos

```sh
node examples/live-views.mjs     # simulated agents: every live view, steps, a task tree, your tasks
node examples/real-demo.mjs      # a real coordinator and agents (agent_kind above), a small project
```

The real demo sets up `~/Dev/atf-real-demo`: a small Node library and a plan, "Coupons and
receipts", with a brief and no tasks. Start its coordinator in the cockpit (Needs you): it
plans the work, starts agents on it in parallel, asks you whether coupons may be combined
(left open on purpose) and sends you the receipt's layout to review. Real models, real
tokens; `--fresh` starts over. With Copilot, `atf-copilot install` once, so an idle
coordinator is woken when something needs it.

## The layout: a cockpit

```
┌ Needs you ─────────────────┐┌ In flight ────────────────────────────────────────────────┐
│┌ Checkout service  demo  2┐││┌ Checkout service  demo                      ▰▰▱▱ 2/4 done┐│
││ ? T4 which token TTL?     ││││ ● coordinator lead working 12s           changed 3m ago  ││
││   [Answer] [Open]         ││││ ┌ T3 Backend API    ● be working ┐ ┌ T5 Frontend ──────┐ ││
││ ⚠ T6 no agent runs it     ││││ │ step 2/4 ✓ schema ▶ endpoints  │ │ step 1/3 ▶ coupon │ ││
││   [Tell the coordinator]  ││││ │ ⚙ maven 4/6 shop-api 40/~71 … │ │ ⚙ tests 212 ✓     │ ││
│└───────────────────────────┘│││ └────────────────────────────────┘ └───────────────────┘ ││
│ YOUR TASKS …                │└───────────────────────────────────────────────────────────┘│
└─────────────────────────────┘└────────────────────────────────────────────────────────────┘
┌ Checkout service › Coordinator   lead · copilot · ● working ────┐┌ Checkout service ──┐
│ (the terminal)                                                  ││ ● Coordinator  lead│
│                                                                 ││ ● T3 Backend API be│
│                                                                 ││ Shop release       │
└─────────────────────────────────────────────────────────────────┘│ ○ Coordinator  not…│
```

Every open plan at once, each in a box under its name: task ids are per plan, so nothing
appears without its plan. A small marker in the plan's colour is only a second hint.
Plans that need you come first, then those at work, then the quiet ones.

- **The rail** (the narrow strip on the far left): an icon per panel (Plans, Needs you,
  Your tasks, Terminal), lit when it shows; a click (or `alt+shift+1` … `4`) shows or
  hides it, and `–` in a panel's header hides it too. A hidden panel's icon keeps a badge:
  how many need you, your tasks, a dot when a coordinator waits. In flight always stays.
- **The coordinator, from anywhere:** every plan's header (in every panel) has a chip with
  its coordinator's dot and name: a click opens its terminal (none running: its place,
  with Start). The details have a Coordinator button; `C` opens the coordinator of the plan
  you are at; the search lists them.
- **Plans** (left; shown on wide windows): every open plan with
  its task tree (subtasks under their parents, the done ones dimmed); closed plans below.
  A dot by the owner says whether a task in progress is being worked on right now: green
  (its agent works or a command of it runs), yellow (a command waits for your approval),
  grey (its agent waits), hollow (nothing running), red (no agent runs it); a parent shows
  how many of its tasks are in progress, with the most urgent dot.
  A task with parts folds (▸ / ▾ in front of it): finished ones start folded, the rest open,
  and what you choose is kept (this browser); folded, it says how many parts are still open,
  or how many are in progress with their dot. Three or more finished tasks side by side are
  one row, `✓ 12 done · T1–T12`: a click shows them, `▾ 12 done` folds them again. The plan
  page's task list folds the same way.
- **Needs you:** what needs you now, per plan, with its action at hand:
  questions, reviews, a coordinator waiting, a command waiting for your approval, a plan
  without a coordinator, a task in progress that no agent runs any more (no session and
  nothing happening for 10 minutes), an idle agent, failures. Answers, change requests
  and closing notes are written right there (`⌘/ctrl+⏎` sends). Clicking an item
  (or one of Your tasks) **zooms it in**: it grows from its row into a card over the dimmed
  page, as wide as a page reads: the question, review, failure or command in full, its
  context (the task's steps, its last run, its agent; who waits on a task of yours) and its
  actions; tabs in it lead on to the task, its live runs and changes (or the plan, its log,
  changes, diff), the item staying the first tab (`‹` back to it). `esc`, a click on the
  dimmed page or `×` shrinks it back into its row (the row keeps the cursor); handled, it
  goes by itself. The details under it stay as they were. A coordinator waiting at its prompt
  opens its terminal.
- **Permission requests**: an agent's harness (Copilot, opencode) asks whether it may run something:
  Allow, Allow for session (that command, e.g. all `npm` commands, or all file changes, not
  asked again in that agent's session) or Deny (a reason, which the agent reads) right
  there; its terminal asks too, the first answer counts. `[approvals] route` sends them to the coordinator first, or keeps
  them in the terminal only (adapters/copilot/README.md).
- **Your tasks**, below it: what you will have to do eventually, per plan, a line each (its
  parent's title, id, title; hover: its description; a click: its details, with its
  actions). What others wait on comes first (`blocks T5`), then what is new or updated, then
  the rest. Each plan folds (▸ / ▾, kept in this browser; `fold all` with several plans),
  its header still saying how many, how many are new and how many block others. In the
  whole plan (V) the panel is Tasks: per plan, a group each for you, every other person,
  nobody yet and the coordinator; yours as the same lines, each group folding, the plans'
  folds the same as in Mine.
- **In flight:** what is being worked on and how it goes. Per plan: progress, its
  coordinator, how many things wait for the coordinator, when it last changed, its
  parts (its top-level tasks that have parts, each with its state: in progress, done, or what it waits
  on; they run side by side unless one depends on another) and where it stands; a card per task in progress, all of one size and in the
  plan's order (only their content changes), subtasks nested under their parent tasks as in the
  plan's tree, any depth (a subtask's own id says little): its agent, its steps (a track, a segment per step, then the current step and the next one), its run at a glance
  (the kind's compact view: modules, tests, failures, a pipeline's jobs, a deployment).
  A plan where nothing is in progress is one line (its name, progress, coordinator chip; a
  click opens it): in Mine nothing of yours, in the whole plan (V) nothing of anyone's.
- **Details** (a task, a plan, a run, a file, a diff) open beside the list you opened them
  from: from Needs you or Your tasks right of that column, from Plans right of Plans, the
  list staying in sight with the row shown marked on its edge (`j k` in it shows the next
  row's); from In flight, the search or a key on the right, over In flight. Too little room
  beside the list (under 520px): on the right too. With
  tabs: a task's Overview, Live, Changes; a plan's Overview, Log, Changes, Diff. A task's
  state is beside its tabs: the dot of the Plans view with its status in words ("in
  progress · no agent runs it", "todo · waits on T13.1.1", "2 working · 0/2 parts done"). `esc`
  closes them, `‹` and the browser's back go to what they showed before.
- **Diagrams:** a ```` ```mermaid ```` block (a flowchart, a sequence diagram …) is drawn
  wherever Markdown is shown: documents, files, Needs-you items, notes, descriptions. It
  fits the width ("actual size" shows it at its size, scrolled sideways), "source" shows
  its text, one that cannot be drawn shows its source and why. In the theme's colours;
  nothing in a diagram can run script or load anything.
- **Terminal**, across the bottom: the terminal shown, under a title saying whose it is
  (plan › Coordinator, or plan › task · agent); beside it the list of all terminals, per
  plan, its coordinator first (or "not running"). Big enough to follow a conversation and
  answer (40% of the window; dragged smaller it keeps about ten rows). `⤢` taller,
  `–` (or `ctrl+\``) hides it; its icon on the rail brings it back.
- **Shells**: your own terminals on the machine `atf-web` runs on (the devpod), beside the
  coordinators and agents: `+` on a plan in the terminal list opens your login shell in
  its project's folder, listed under the plan; `+` on "Shells" (or `ctrl+shift+\``) one
  in your home folder. They run in the session daemon too, so they outlive the page and
  `atf-web`; `×` ends one. Its dot is green while a command runs in it (its name beside
  it: `vim`, `mvn`, `ssh`), grey while it waits at its prompt. Prompt icons (Nerd Font symbols) are drawn. The terminals are
  relayed by a process of their own, so typing stays quick when the board is busy.

Panel sizes are dragged on the lines between them and remembered, as are the details
shown and the terminal.

- **Focus on one plan** (`F`, then `F`; or ◎ on a plan's header): every panel and the
  terminal list show that plan only; the top bar still counts what needs you in the others
  and takes you there. `F` then `t` / `w` opens the plan, focused, in a new browser tab or
  window (a second screen). In focus, `g` and `C` bring up its coordinator.
- **Hide a plan** (hide on its header in Plans, the ◎ menu's `h`, or the search): it leaves
  Plans, In flight and Your tasks for Hidden plans, at the end of Plans (show brings it
  back). Yours only (this browser), nobody else's on a shared plan; what it asks of you
  still shows under Needs you (not that no coordinator runs). Pausing a plan sets it aside
  for everyone; hiding only takes it out of your sight.
- **New plan** (`+` on Plans, or the search): where it goes (by default a new project: a
  folder of its own in the projects folder, `~/atf/projects` unless Settings › Yours says
  otherwise, for the plan's documents and worktrees, named after the plan; else another plan
  in an existing project, or any folder you pick) and how it starts (by default the plan now, its first task shaping
  it with its coordinator: requirements, design, implementation plan, the questions under Needs
  you; or a coordinator to talk it through first; or the plan as it is), with the coordinator's harness, model and thinking level.
- **Settings** (`,` or ⚙): this browser's (terminal font, herdr panes' scale, layout), yours
  (`~/.config/atf/config.toml`: theme, projects folder, places, diff viewer, notifications, harness and models),
  herdr's, and a project's (its harness). A change applies at once; the file keeps its comments.
- **Themes:** Catppuccin (four flavours), IntelliJ IDEA's (Dark, Light, Darcula, classic Light),
  Dracula, One Dark, Nord, Gruvbox, Solarized; Settings › Yours › Theme, or `>theme` in the search.
  An agent that asks its terminal for its colours when it starts (opencode) gets the theme's, also
  when nobody has its terminal open.
- **The details, wider** (`f` or ⤢): over all the panels, or beside a list over everything
  right of it (the list stays); the terminal stays.

## Workspaces: Files, Shells, Kubernetes, Plans, and your own

Next to the cockpit, the top bar has **workspaces**, each a view of its own (`ctrl+alt+1…9`,
or `?ws=<name>` in the URL); the top bar, the rail on the left, Needs you, the details and
the terminal panel stay the same in each (Shells has no terminal panel: it is all terminals).
The terminal panel is shown or hidden per workspace (the rail's button, `ctrl+\``): as you
leave it in each.

- **Files:** a project's files as a tree (`/` find a file by name, `e` the tree, `j k h l`;
  hidden files and folders shown or not: the `.hidden` switch; a file or a folder deleted with
  🗑 or `Delete`, after a question that says how many files and what git can bring back;
  the full path of either copied with ⧉ or `y`),
  the file with a line cursor (`j k`, `gg G`; in rendered Markdown it moves over paragraphs,
  headings, items); what tasks changed it marked; `a` asks the plan's coordinator about the
  part of the file you point at: what you selected, else the lines or blocks marked (`J K`,
  shift+↓ ↑, shift+click; `esc` ends the range), else the cursor line. It is told the lines
  (numbered, the marked ones with `>`), in rendered Markdown the text, its section and the
  line in the source. `E` edits it in your `$EDITOR` in the terminal panel, `g` its plan's
  coordinator. Images (png, jpg, gif, webp, avif, bmp, ico) are shown as a picture, fitted to
  the view on a checkerboard, with their size in pixels; a click shows one at its own size.
  Two modes: **Projects** (those with an active plan; the list's
  switch, or `a` in it, adds the ones whose plans are all paused or closed) and **Folders** (any folder: a path to click
  up or type with ✎; it starts in your start folder, then where you left it; Settings ›
  Workspace: Files): the same tree, viewer, download, upload, delete, editor and shells,
  without the plans' marks and the coordinator. **Panes:** the view splits right or down
  (◫ ⬓ on a pane's tabs, or the prefix as in Shells: `ctrl+b v`, `ctrl+b -`), each pane with
  its own tabs; a file from the tree opens in the pane you were in last. `ctrl+b h j k l`
  (or arrows) goes to the pane beside, `ctrl+b z` zooms one (again: back), `ctrl+b x` closes
  it (its last tab closed closes it too); drag a border to resize it, a double click evens
  it. A file's tab dragged onto another pane moves it there: onto its tabs (before the one
  marked) or its middle, or near an edge for a new pane on that side (a pane left without
  tabs closes); a file dragged from the tree opens where it is dropped. Kept per project or folder, in this browser.
- **Plans:** for plans too big to keep in your head ([docs/plans-workspace-design.md](../../docs/plans-workspace-design.md)).
  Left, every plan (open, closed or all; `i` filters; sorted by activity, progress, what
  waits for you, title or project, as you pick: a plan that changes keeps its place, a dot
  marks what changed since you last read it). Middle, the plan picked: its state and where
  it stands, then the **Overview**, its tasks folded to their parts, each with its progress
  and what is at work or waiting (`l` / `h` unfold and fold, `e` all; All / Left / At work / Waiting /
  Done; a shared plan also Mine / Nobody's, each task saying who holds it, people named as
  everywhere in the cockpit, and above its tasks a Team section: open plan questions,
  conflicts, your tasks taken over, each opening as in Needs you), or the **Timeline** (`t`): what happened by day, newest first (started, handed in,
  done with its words, decisions, questions, commits), or the **Lanes** (`w`): where the time went, each task's time waiting to start, at work, blocked (on whom), in review and quiet at work on a time axis, with the longest of each above (the whole plan or its last 7 days, 24 h, 3 h), or the **Documents** (`D`): every
  document of the plan (its own, written elsewhere, files only named in a hand-in, a
  question or a reply), each with the tasks that wrote, changed, attached or named it, a
  filter on their names (Enter: their content), and one only named made a plan document
  with a click, or **Usage** (`$`): what its agents' model calls used (pi's, opencode's and Copilot CLI's; not Claude Code's): tokens, and a cost in each subscription's unit (Copilot's AI credits, exact or ≈ estimated at GitHub's list prices, read once a day; dollars where paid per use; none for a flat subscription), per task and step, the coordination apart, per model and agent; a shared plan's from everyone (in its log), or **Search** (`/`): its tasks (by id, title, description, people) and everything in
  the plan, full text: its log (every event), its documents, the files its agents wrote,
  its scratch folder and its runs' output, by source with counts; every word in a file or
  an event, any case, `"quotes"` for a phrase; a hit opens on the right at its line, the
  words marked. ripgrep (`rg`) is used when installed. Right, the **inspector**: the details
  docked there, following the cursor (`j k`, a click); drag its edge to size it. Without room
  for three columns the details slide in as elsewhere. `J K` the plans, `p` open / closed / all.
- **Shells:** terminals arranged as in herdr ([docs/shells-design.md](../../docs/shells-design.md)):
  spaces on the left, tabs along the top, panes in a tab, a terminal in each. The **Agents**
  space comes first and stays: the cockpit's terminals laid out for you, a tab per plan (its
  coordinator left, its agents and shells on the right) or all in one tab (prefix `t`, or
  Settings › Workspace: Shells); the shells of no plan, and any shell not in a pane of yours,
  in its Shells tab. Your own spaces after it: a new tab or split opens a shell in the folder
  of the pane it comes from; closing a pane ends its shell (asked first while a command
  runs). Keys: the **prefix** `ctrl+b` (as in herdr; changeable in Settings › The web UI, one for
  the page), then `c` new
  tab, `v` / `-` split right / down, `x` close, `z` zoom, `h j k l` move, `n p 1…9` tabs,
  `shift+N` new space, `w` pick a space, `a` Agents, `r` resize, `shift+H J K L` and `{ }` change
  places with a neighbour, `m` move the pane (to a tab, a space, Agents), `o` its own window, `?` all
  of them; the prefix twice sends it to the terminal. Shells has no terminal panel: a
  terminal you show (Needs you, `g`, the search) goes to its pane instead. **Its own window** (`⧉`, prefix `o`):
  a popup window on the same address and sign-in (`/?ws=shells&window=shells`), so it works
  through the SSH tunnel; meanwhile the main window's Shells tab says so, with "Bring back
  here". A browser leaves a thin address line on it; installed as an app (the browser's
  Install), atf-web's windows have no bars at all, and the app's menu (its dock or taskbar
  icon) opens Shells in its own window directly. A pane dragged by its header goes beside another (its edge), changes places with it (its
  middle), or into a tab, a space, a new tab or space, or back to Agents. A shell that exits closes its pane; the
  last pane closes the tab, the last tab the space (as in herdr). Your
  spaces are kept on the server, per user (`$XDG_STATE_HOME/atf/web/ws/shells/`): the same
  from every browser.
- **Kubernetes:** a cluster's resources as k9s shows them ([docs/k8s-design.md](../../docs/k8s-design.md)),
  through atf-web's server (it runs `kubectl` with your kubeconfig: nothing but the one
  tunnel port). The trail on top: context › namespace › what you drilled through › the kind
  (each a menu or a link back). **Live tables**: watched, not polled; a row keeps its place
  when it changes, a new one slides into its sorted place without moving what you read, a
  deleted one stays a moment struck through. Keys (in the table): `:` a kind (`:pods`,
  `:deploy kube-system`, `:svc`, `:ev`, `:ctx`, `:ns kube-system` straight into it, any kind or CRD;
  Tab completes the kind, then its namespace or the context; `-A` all
  namespaces), `/` a filter (`!text` without, `-l a=b` a label selector, `failing`), `⏎`
  drill down (deployment › pods › containers › logs), `esc` up the trail, `[` / `]` back /
  forward through what was shown (as k9s), `:helm` the Helm releases (live, from their
  secrets: `⏎` history, `d` status, `v` values, `m` manifest; `r` roll back and `ctrl+d`
  uninstall run helm), `d` describe, `y` YAML (`m`
  managedFields, `x` a secret decoded), `l` / `p` logs / the previous run's, `s` a shell (pods)
  or scale (deployments), `r` restart, `e` edit, `ctrl+d` delete (`space` marks several),
  `shift`+letter sort, `0` / `1…9` all or a recent namespace, `a` ask a coordinator (of the plan you choose: the workspace belongs to none), `t` a
  note on a task, `?` all of them; the mouse works too (right click: a row's actions).
  **Logs, shells, edits are terminals** of the session daemon: shown here, listed in the
  terminal panel, `→ Shells` / `→ panel` to move one there. **Asked first**: delete, scale,
  restart, edit say the context and the command; in contexts matching Settings › Kubernetes ›
  "Type the name to confirm in" (`*prod*`) you type the name; "Read-only contexts" never
  change; what your role does not allow (`kubectl auth can-i`) is dimmed. Switching context
  here never changes your kubeconfig. **Several contexts at once**: tabs, one per context
  (`:tab <context>`, `+`, the context menu; `{ }` previous / next, `:close`), each with its
  own views, sign-in and failing pods (the workspace's badge: their sum), kept per user; or
  side by side, a window of its own on one context (the context menu, `/?ws=k8s&ctx=<name>`).
  **Signing in** (AKS with kubelogin, other exec plugins): kubelogin's device code shows in
  a bar (open the link on your laptop, enter the code); `azurecli` mode works after one `az
  login --use-device-code` (**Sign in in a terminal** runs it); `interactive` mode cannot
  work over SSH and the context says so. Settings › Kubernetes › "Folders for kubectl's
  helpers" when atf-web's PATH lacks kubelogin or az. Where you were (context, namespace,
  kind) is kept on the server, per user.
- **Yours:** a folder in `~/.config/atf/workspaces/`; how to write one (an agent can, from
  the guide alone): [docs/workspaces.md](../../docs/workspaces.md). Settings › Yours ›
  Workspaces lists them, with a switch each; a workspace's own settings (a URL, a token, …)
  show in the same dialog, in a group of their own (Settings › Project for what differs per
  project).

## Keys

| key | |
|---|---|
| `⌘K` / `ctrl+K` | search everything; `>` commands, `#` plans and tasks, `/` documents, `:` terminals, `?` keys (Tab: the next) |
| `>` | search the commands (each with its key where it works) |
| `alt+1` … `alt+9` | the coordinators' terminals, in the order of the plans |
| `C` | the coordinator of the plan you are at (the details', else the one in focus, else the terminal's); `g` too with no details open |
| `F` | the focus menu: `F` focus here / all plans again, `t` a new tab, `w` a new window |
| `f` | the details over all the panels (beside a list: everything right of it), or back |
| `,` | settings |
| `ctrl+\`` | hide / show the terminal |
| `ctrl+shift+\`` | a new shell (in the shown plan's project, else your home folder) |
| `alt+shift+1` … `4` | show / hide Plans, Needs you, Your tasks, the terminal |
| `ctrl+]` | leave a terminal |
| `esc` | close the details · cancel what you write |
| `?` | the keys |
| `j k` `↓ ↑` · `h l` `← →` | move in the lists (Plans, Needs you, Your tasks, In flight) · to the list beside; `⏎` opens the row, `Home` `G` the first, the last, `esc` leaves; `n` starts in Needs you |
| details of a task | `a` approve / mark done · `x` request changes · `r` answer · `m` ask the coordinator · `L` live · `d` changes · `g` its agent's terminal |
| details of a plan | `s` / `S` start / replace the coordinator · `m` ask the coordinator · `c` close · `g` the coordinator's terminal |
| a live view | `[` `]` other runs · `o` raw output / view · `m` ask the coordinator about it |
| changes, the plan's log | `m` ask the coordinator about them |
| writing | `⌘/ctrl+⏎` sends · `esc` cancels |

Everything you do is written as the human (`human`) through the same functions as the
board and the CLI (`src/actions.mjs`); the coordinator decides what follows, as with the
board. Copilot's allowance: the top bar shows how much of it is used (as GitHub tells its
editors, asked with the Copilot login pi or opencode saved on this machine; `[web] quota =
false` turns it off; `[web] quota_view = "pie"` shows a small pie with the share used, e.g.
55%, instead of the bar). Notifications: the bell in the top bar turns on the browser's notifications for
what needs you while the page is in the background; the tab title counts it.

## Not yet

A file browser for the projects, reviews on diffs, several users (a login in front of a
shared server).
