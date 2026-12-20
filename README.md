# ATF — Agent Task Framework

A harness-independent way for a **coordinator agent** and its **subagents** to describe
plans, break them into tasks, and report progress, in a format any frontend can visualize.

```
 coordinator ──atf add/assign──┐                     ┌── atf status --watch (TUI)
                               ▼                     │
 subagent ──atf start/progress/done──►  .atf/plans/<id>/events.jsonl  ──► web dashboard
                                        (append-only, source of truth)   └─► herdr plugin, …
```

- **Protocol first** ([SPEC.md](SPEC.md)): an append-only JSONL event log per plan,
  folded into state. Strict writers, lenient readers. JSON Schema in `schema/`.
- **Any agent with a shell can participate** through the `atf` CLI: pi, Claude Code,
  codex, a bash script. No server, no MCP, no dependencies (Node ≥ 18).
- **Frontends are add-ons.** Each one reads `state.json`, tails `events.jsonl`, or
  imports `src/core.mjs` (a pure fold that also runs in the browser).
- **Harness integrations are adapters.** herdr support lives in `adapters/herdr/` and
  is entirely optional.

## Layout

| path | what |
|------|------|
| `SPEC.md` | the protocol: storage, event types, state machine, concurrency, frontend contract |
| `schema/event.schema.json` | JSON Schema for one event line |
| `src/core.mjs` | pure fold: events → plan state (shared by CLI and frontends) |
| `src/store.mjs` | file store: root discovery, locking, transactions, actor identity |
| `src/live.mjs` | live artifacts (SPEC §14): live kinds (built-in and plugins), summaries of builds, tests, pipelines, logs |
| `docs/live-plugins.md` | writing a live plugin (a new kind of command on the board, e.g. GitLab pipeline jobs) |
| `examples/live-plugins/` | plugin template, GitLab sample plugin, fake GitLab server |
| `docs/workspaces.md` | writing a workspace for atf-web (a view of its own next to the cockpit, e.g. merge requests) |
| `examples/workspaces/template/` | workspace template |
| `examples/live-demo/` | a sandbox project (stand-in Maven, CI, app) where agents show the live view at work |
| `bin/atf.mjs` | reference CLI (`bin/atf` is a PATH shim) |
| `skill/atf/SKILL.md` | agent instructions for coordinator and subagent roles (Agent Skills format; `atf skill install`) |
| `adapters/herdr/` | herdr plugin: board TUI, pane labels, sidebar progress, notifications, spawn, agent lifecycle |
| `adapters/pi/atf.ts` | pi extension: wakes the idle coordinator; what waits for you next to the chat |
| `adapters/pi/atf-live.ts` | pi extension for subagents: observes their builds, tests and pipeline watches (SPEC §14) |
| `adapters/opencode/` | opencode plugin (opencode 2 and 1): the same for opencode agents, and the wake for an opencode coordinator |
| `src/live-observer.mjs` | the harness-independent part of those hooks (pi, Copilot, opencode) |
| `adapters/copilot/` | GitHub Copilot CLI: `atf-copilot` launcher and extension (wake, `/peek`) |
| `test/` | `npm test` (fold semantics, transitions, a 12-way concurrent-claim race, wait) |

## Install

**Step by step, for the web cockpit (also on a remote dev machine over SSH): [INSTALL.md](INSTALL.md).**
It is written so that you can point a coding agent at it to walk you through.

No build step and no npm dependencies; Node.js ≥ 18 and `git` are enough for the core.
herdr and pi are only needed for the herdr plugin and agents. The steps below set up
herdr.

```sh
# 1. clone
cd ~/Dev
git clone https://github.com/pnirvana/agent-task-framework.git
cd agent-task-framework
npm test                       # optional sanity check

# 2. put `atf` and `atf-herdr` on PATH (pick one)
npm link
# or in ~/.zshrc:  export PATH="$HOME/Dev/agent-task-framework/bin:$PATH"

# 3. herdr plugin (board, pane labels, notifications, agent lifecycle)
herdr plugin link ~/Dev/agent-task-framework/adapters/herdr
```

4. Keybindings in `~/.config/herdr/config.toml`, then `herdr server reload-config`:

```toml
[[keys.command]]
key = "prefix+t"
type = "plugin_action"
command = "atf.herdr.board"
description = "ATF: task board (this project)"

[[keys.command]]
key = "prefix+alt+t"
type = "plugin_action"
command = "atf.herdr.board-popup"
description = "ATF: overview of all plans"
```

5. Install the agent skill, so agents discover it on their own (no `--skill` needed):

```sh
atf skill install    # symlinks skill/atf into ~/.agents/skills (pi and other Agent Skills
                     # agents) and ~/.claude/skills (Claude Code, if ~/.claude exists)
atf skill            # status;  atf skill uninstall  removes the links
```

   The links point into the checkout, so `git pull` keeps the skill current. Without it,
   start the coordinator with `pi --skill ~/Dev/agent-task-framework/skill/atf`
   (`atf-herdr spawn` then passes `--skill` to subagents itself).

6. Once per project:

```sh
cd ~/Dev/myproject
atf init                       # creates .atf/ and registers the project
atf-herdr enable-sync          # pane labels, notifications, agent lifecycle
```

(or press `prefix+t` in a pane without a project and `i` to create one).

Machine-local state starts empty on a new machine and fills itself: the project registry
(`~/.config/atf/roots.json`), plugin state (`~/.local/state/herdr/plugins/atf.herdr/`)
and optional plugin config (`$(herdr plugin config-dir atf.herdr)/config.toml`; defaults:
pi agents, ephemeral lifecycle, full-height board). Plans live in each project's `.atf/`
and move with the project only if you copy or commit that directory.

## The model

- **The coordinator** is the brain of a plan: it plans (ideally with the human first, in
  `design.md` / `plan.md`, linked with `atf plan new … --doc`), starts every subagent,
  reviews, answers and decides. It runs as long as the plan is active and can be
  restarted with a fresh context from the plan checkpoint and documents.
- **Subagents** do one assignment (a task or a work package), report, finish and end. If
  a task comes back, the coordinator starts a new agent for it with precise instructions.
- **The human** supervises: questions for them are scoped to a task or the plan, and
  what they write goes to the coordinator, which decides what happens.

Details: [SPEC.md §12](SPEC.md#12-interaction-model-v2-the-coordinator-decides).

## Quick start

```sh
cd ~/code/myproject
atf init
atf plan new "Add OAuth login" --goal "Users can sign in with GitHub"
atf add "Design auth flow" --accept "sequence diagram in docs/auth.md"
atf add "Token endpoint" --dep T1 --accept "POST /auth/callback returns a session"
atf status
```

A subagent (with `ATF_ACTOR=worker-1 ATF_ROLE=subagent ATF_PLAN=<id>` in its env) does its
task and ends:

```sh
atf next                                   # claims + starts the next ready task
atf progress T1 "draft done" --pct 60
atf artifact T1 docs/auth.md
atf done T1 -m "Flow documented in docs/auth.md; reviewed against RFC 6749"
atf block T2 -m "which provider?"          # a decision it cannot make: to the coordinator
```

The coordinator waits for anything that needs it, decides, and hands over between sessions:

```sh
atf wait --timeout 600000     # what needs you: dispatch/start agents, reviews, questions, the human's input
atf status                    # board + "needs attention" + active agents
atf usage                     # what the agents' model calls used, per task (tokens; a cost in each provider's unit)
atf usage T3                  # T3 per step, with its timeline: step events and usage entries, which step each went to
atf block T2 --for human -m "Provider: GitHub only, or Google too? I'd start with GitHub."
atf plan ask "Ship behind a feature flag?"          # a question about the whole plan
atf plan reply "Done: the export runs nightly now"    # an answer for the human: under "needs you" until read
atf plan status paused -m "waits for the vendor"     # set aside: off "needs you", no notifications (active: resume); not a shared plan
atf plan checkpoint "T1 done, T2 waits for the human; next: the login button"
atf plan repo add git@gitlab.example:shop/payment-service.git --why "the fee rules"   # cloned once, linked, recorded
atf workspace T3 --repo payment-service --base origin/release-2   # T3's directory: a worktree of it on atf/<plan>/T3
```

A plan's repositories are cloned once per devpod (`~/atf/repos`, `[repos] dir` in your
config): a plan's folder links a read-only checkout of each (to read and search), and a
task's directory has worktrees of the shared clone for what it changes, so a repository
used in five plans is on disk once. A plan's older clones are given over with
`atf plan repo hand-over --all` (first what it would do; `--yes` to do it): their branches,
unpushed ones too, stashes and tags go into the shared clone, and the disk is freed.
`atf disk` shows what a plan takes (`--all`: every plan and the shared clones) and
`atf disk remove --can-go` removes finished tasks' directories whose work is committed
(their branches stay; one comes back with `atf workspace <task>`); atf-web has a Remove
button for each. A clone made in a plan's folder behind ATF's back is taken in (registered, marked found)
and atf-web offers to hand it over; atf-web's Repositories also adds one (Add a
repository…). Closing a plan offers to remove its task directories (open tasks' too; atf-web: on its
page); reopening it makes the open tasks' directories again. A shared plan can be muted in atf-web (Mute on its page): off your Needs you and notifications
but what is addressed to you by name. `atf plan leave` leaves a shared plan (what is yours given to someone or to nobody first;
atf-web: Leave…), `atf plan join` brings you back. `atf plan invite <email>` asks a teammate to join a shared plan
(atf-web: Invite… on its page; nothing is sent: their atf-web shows it in Needs you, `atf invites` lists theirs). `atf plan away` puts a plan away on this devpod (its task directories,
and a shared plan's documents, freed; first what it would do; read-only meanwhile) and
`atf plan continue` brings it back, its open tasks' directories made again (a `.env` set
aside moved back); atf-web lists those under Plans › Put away.

Backing up your private plans (opt-in): `atf backup on` (atf-web: Settings › Yours › Backup)
asks for a passphrase that locks the key their logs and documents are encrypted with on your
devpod, for the team's database; the sync process backs them up from then on. A plan can be
left out (`atf backup off <plan>`, or on its page); a backed-up plan is put away with its
documents; `atf backup restore` brings them back on a new devpod. There is no reset: keep the
passphrase in a password manager.

Reviewing a task in `review`:

```sh
atf done T2 -m "approved: tests pass, edge cases covered"       # meets its criteria
atf changes T2 -m "1. return 401 on bad password 2. add a test"  # send back; then start an agent for it
atf add "Rate-limit /login" --from T2 --accept "5/min per IP"    # extra scope found in review
#   (placed under T2's parent; nothing else is copied: add --assign, --agent, --review as needed)
```

As the human (the board does this for you): you act as the actor `human`. On the command
line `export ATF_ACTOR=human` in your own shell (not the coordinator's), or add `--as human`.
Approving a task that waits for your review takes effect directly; everything else you
write goes to the coordinator, which decides what happens:

```sh
export ATF_ACTOR=human
atf done T2 -m "works on mobile"                     # approve (a task with --reviewer human)
atf changes T1 -m "the error says 'undefined'"       # a change request, for the coordinator
atf note T3 "use the adapter"                        # an answer or remark, for the coordinator
atf plan note "yes, behind a flag"                   # answers the plan's question
```

Tasks the coordinator wants to check before they count as done: `atf add … --review`
(the owner must finish with `atf review`; `atf done` refuses).
Tasks that need the human to test something: `atf add … --reviewer human`, or a subagent's
`atf review T3 -m "please test …" --by human`. The coordinator leaves those to you.

## Using it with pi + herdr

### Starting the coordinator

```sh
# inside herdr, in the project dir
atf-herdr coordinate           # the plan's coordinator (resumes its last session)
atf-herdr coordinate --fresh   # a new session, after the running one wrote its checkpoint
```

On the board, `s` and `S` do the same. The coordinator gets a tab of its own, with pi
under the right identity and a kickoff prompt.

You can also start pi yourself:

- `atf` must be on its PATH (see Install).
- It writes as `$ATF_ACTOR`, else your user name.
- Load the extension with `pi -e <repo>/adapters/pi/atf.ts`, or install the repo as a pi
  package: `pi install git:github.com/pnirvana/agent-task-framework`.

### The pi extension

`adapters/pi/atf.ts`, loaded by `atf-herdr coordinate`.

**Waking.** The coordinator doesn't block in `atf wait`: it ends its turn, so pi is idle
and you can prompt it any time. The extension waits for the plan in the background and
wakes the coordinator with the report as soon as something new needs it.

**Working with the coordinator in its chat** (SPEC §13). What you decide there, it records
as yours (`--relay`).

**What waits for you**, above the input, one line per question or review:

- Type a request's id at the start of the input (`T5`) to expand it in place.
- `alt+1…9` or `/atf T5`: a read-only peek with its full brief. In the peek, `d` shows
  the diff, `o` the files, and `r` puts `T5: ` into the input to answer.
- The coordinator's questions about the whole plan are the entry `plan`: `/atf plan`,
  answer with `plan: …`.
- `/atf tasks` (or `t` in the peek): all tasks of the plan; `⏎` opens one.
- `/atf todo` (or `m`): only your own tasks. Tell the coordinator in the chat when one is
  done.

None of this goes into the chat or the model's context.

**If pi's screen flickers:** `/atf render` records what pi redraws for 60 s, then prints a
summary: full redraws with the size changes behind them, and the rows rewritten most often.

### Starting agents

The coordinator starts its agents with `spawn`:

```sh
atf-herdr spawn T1 --name worker-1   # pane + pi + kickoff prompt for task T1
atf-herdr spawn T2 --name backend    # T2 is a parent task: a whole work package
atf-herdr spawn T3 --agent reviewer  # run it as one of your agent definitions
atf-herdr spawn T5 --early           # before its dependencies are done (then blocks --on them)
atf-herdr spawn T4 --kind claude     # another harness
```

What `spawn` does:

- It places a pane in the workspace's `agents` tab, so the tab you work in keeps its
  layout. With `"agent_placement": "split"` in the plugin config, the pane goes beside the
  coordinator instead.
- It starts the agent with `ATF_DIR`, `ATF_PLAN`, `ATF_ACTOR`, `ATF_ROLE` set and `atf`
  on its PATH.
- It assigns the task or package and sends the kickoff prompt.

**The skill:** with `atf skill install`, agents find it themselves. Otherwise pi gets
`--skill`, and other harnesses are told to read `skill/atf/SKILL.md`.

**An agent's life:**

- It starts fresh; `--resume` resumes the session that worked on the task before.
- Its pane is closed once it has finished.
- It is never started again: when a task comes back, the coordinator starts a new agent.

### Agent definitions

`--agent NAME` (or `atf add … --agent NAME` on the task) runs a task as one of your agent
definitions. `atf agents` lists what the plan's harness offers.

- **Copilot, Claude Code, opencode** get `--agent NAME` and find the definition themselves:
  `NAME.agent.md` in `.github/agents` or `~/.copilot/agents`; `.claude/agents`;
  `.opencode/agent`.
- **pi** has no such option, so ATF converts the definition: from `~/.pi/agent/agents/*.md`,
  `.pi/agents/*.md` or `agents.json`.

### What agents run and wait for

(SPEC §14.) Agents report the commands they run, without changing them. This works for:

- pi agents (`adapters/pi/atf-live.ts`) and opencode agents (`adapters/opencode/`) started
  by `spawn`;
- Copilot sessions with the ATF extension, including the coordinator's background
  subagents.

The board then shows:

- what an agent runs right now, e.g. `⚙ 2/5 core · 40 tests`;
- what it waits for, e.g. `⧖ pipeline #555 running`;
- the result of each build, test run and pipeline watch: exit code, summary, failing tests.

`L` opens a live view of a run in the board: foldable sections, a failed test's stack
trace on `⏎`, the raw output on `t`.

- Files the agent's commands don't show can be registered by hand:
  `atf artifact T3 server.log --live`.
- Plugins add kinds of commands, e.g. your CI's pipeline jobs: one `.mjs` file in
  `~/.config/atf/live/`. See [docs/live-plugins.md](docs/live-plugins.md);
  `atf live-kinds` lists what is loaded.

### The herdr plugin

Install it with `herdr plugin link <repo>/adapters/herdr`. It adds:

- a task board: `prefix+t` as a full-height side column, `prefix+alt+t` as a popup. One
  scope for all tabs: all projects › project › plan;
- an Overview of what needs you and what is being worked on, where you can approve,
  request changes, answer, and open the review;
- agent panes labelled with their task, plan progress in the sidebar, notifications;
- detection of stalled agents, and the agents' lifecycle.

Events written from herdr panes carry `actor.ctx.herdr_pane`; that's how the plugin maps
tasks to panes. In other harnesses, any `ATF_CTX_<KEY>` variable is recorded the same way.

Details: [adapters/herdr/README.md](adapters/herdr/README.md).

## Using it with GitHub Copilot CLI

No herdr needed. In the project directory:

```sh
atf-copilot install            # once: the ATF extension for Copilot (approve it once in Copilot)
atf-copilot                    # the current plan's coordinator, in this terminal (resumes its session)
atf-copilot --plan P --fresh   # another plan; a new Copilot session
```

The coordinator is Copilot with the atf skill. Copilot's experimental mode is required;
`atf-copilot` passes `--experimental`.

**How it starts its agents** depends on where it runs:

- **Where ATF can start agents** (atf-web, herdr, or ATF's session daemon running): with
  `atf spawn`. Each agent is a new Copilot in a terminal session of its own, which you see
  in atf-web or herdr.
- **In a plain terminal without any of these:** with Copilot's own background subagents.
  `atf dispatch T2 --name backend` assigns the task and prints the prompt for the
  subagent, which records its work as `backend` (`--as backend`).

**What the ATF extension adds** to the coordinator's Copilot:

- It wakes the idle coordinator when something needs it.
- After each turn it prints one line with what waits for you, e.g.
  `for you: T5 question · T1 review`.
- `/peek` lists those items; `/peek T5` or `/peek plan` shows one in full; `/peek tasks`
  shows all tasks.

Answer in the chat (`T5: yes, SQLite`): the coordinator records it as your decision.

**Seeing the board:** without herdr, run `atf-herdr tui` in a second terminal, or use
atf-web. In herdr, use the agent kind `copilot` (`atf-herdr coordinate --kind copilot`, or
`"agent_kind": "copilot"` in the plugin config).

Details: [adapters/copilot/README.md](adapters/copilot/README.md).

## Using it with opencode

Nothing to install: ATF hands its plugin (`adapters/opencode/`) to every opencode it
starts, opencode 2 or 1. Pick opencode as the harness: for a plan in atf-web (Start coordinator), with
`--kind opencode`, or as your default harness in the settings.

**As the coordinator**, the plugin wakes it as pi's and Copilot's extensions do:

- Its own `atf wait` doesn't block: it ends its turn and stays promptable.
- While it is idle, the plugin waits for the plan in the background and sends it the
  report when something needs it.

**As an agent**, the plugin reports the commands it runs (builds, tests, pipeline watches)
to the board and atf-web.

opencode's own subagents are not used for plan tasks: where ATF can start agents, the
coordinator uses `atf spawn`, so each agent gets a terminal session of its own.

Details: [adapters/opencode/README.md](adapters/opencode/README.md).

## In the browser

`atf-web` is a cockpit for all your plans in the browser. It shows what needs you, what
is being worked on, and every agent's terminal, and you can act on all of it right there.

```sh
atf-web            # starts it in the background and prints the address to open (with its sign-in token)
atf-web url        # the address again
atf-web restart    # after an update (--web-only: atf-web alone, the agents go on)
atf-web stop       # stops it, with the agents it runs
```

![The cockpit: plans, what needs you, what is in flight, and the coordinator's terminal](docs/images/web-cockpit.jpg)

**At a glance:**

- **Plans:** every plan with its tasks and who works on them.
- **Needs you:** questions, reviews and approvals, with the buttons to answer them.
- **Your tasks:** what only you can do, apart from what needs you now.
- **In flight:** what each agent is doing right now, its progress and its last run.
- **Terminals:** the coordinator and every agent in a terminal of their own. Type into
  them as into any terminal.

### Questions come to you

When an agent or the coordinator needs a decision, it shows under Needs you, with a
notification. Open it to read it in full, with the coordinator's recommendation, and
answer right there.

![A question for you, with the coordinator's recommendation](docs/images/web-question.jpg)

### New plans start with you and the coordinator

**New plan** makes a project folder for the plan and starts its coordinator on a first
task: shaping the plan with you (requirements, design, implementation plan). Its
questions reach you under Needs you from the first minute.

![New plan: start by shaping it, in a new project of its own](docs/images/web-new-plan.jpg)

### Made to stay open all day

- **Keyboard first:** `⌘K` searches everything, `j k` moves through the lists, `?` shows
  every key. Text fields can have vi keys.
- **News from the coordinators:** when one ends its turn, the top bar says so, in every
  workspace, unless you're already in its terminal.
- **Workspaces:** besides the cockpit, e.g. Files, to browse a project and ask the
  coordinator about the lines you point at.
- **Themes:** a dozen dark and light ones.

![The cockpit in a light theme](docs/images/web-cockpit-light.jpg)

Agents run in ATF's session daemon, so no herdr is needed; plans running in herdr show
too. On a remote dev machine, tunnel one port over SSH.

- Install: [INSTALL.md](INSTALL.md)
- Use: [adapters/web/README.md](adapters/web/README.md)

## Building a frontend

See [SPEC.md §7](SPEC.md#7-consuming-the-protocol-frontends). Minimal browser example:

```js
import { fold } from 'agent-task-framework';           // src/core.mjs
const events = text.trim().split('\n').map(JSON.parse); // events.jsonl
const plan = fold(events);
// plan.tasks[id].{status, rollup_status, ready, waiting_on, percent, assignee, notes, artifacts, history}
// plan.{progress, counts, actors, order}
```

## Many plans, many projects

```sh
atf plans --all      # active plans across all known projects (progress, agents, inbox count)
atf inbox --all      # what needs you: reviews, questions, failed tasks, finished plans
atf projects         # known projects (registered automatically on init / plan creation)
```

In herdr, the board's **Overview** tab (`0`) shows the same across projects, including
stalled agents, and jumps into any plan, task or agent (see `adapters/herdr/README.md`).

## With a team

ATF is yours alone unless you switch **team mode** on (`atf team on`, or atf-web: Settings ›
Yours › Team). Then a plan can be shared with your team (`atf plan share`) and joined on
another devpod (`atf plan join <id>`): each person has their own coordinator, a task is
held by one person, plan questions go to whoever takes them, and documents sync, checked
for secrets first. Plans are shared through the team's Postgres (`[team]` in your config;
`atf team setup` prints the SQL to run once, `atf team check` tries the connection) or a
shared folder. Off, nothing is shared, synced or connected, and nothing of it shows.

Details: [docs/team-plans.md](docs/team-plans.md).

## Configuration (env)

| var | meaning |
|-----|---------|
| `ATF_DIR` | `.atf` root (else found upward from cwd, or next to the main git worktree) |
| `ATF_PLAN` | plan id (else `.atf/current`) |
| `ATF_ACTOR` | actor id (else `$USER`) |
| `ATF_ROLE` | `coordinator` \| `subagent` \| … (coordinators may change any task). Unset: the plan's creator is its coordinator, others are agents; `atf whoami` shows the result |
| `ATF_HARNESS` | harness label (auto: `herdr` / `tmux` / `shell`) |
| `ATF_CTX_*` | extra harness context recorded on every event |
| `ATF_REGISTRY` | project registry file (default `~/.config/atf/roots.json`); `ATF_NO_REGISTRY=1` disables updates |
| `ATF_WAKE` | set for a coordinator whose harness wakes it (pi, Copilot, opencode): its `atf wait` does not block (SPEC §9) |
| `ATF_HARNESS` | set by launchers (`herdr`, `sessions`, `copilot`) |
| `ATF_BACKEND` | where `atf spawn` starts agents: `herdr`, or `sessions` (ATF's session daemon, e.g. from atf-web). Without one: `atf dispatch` |
| `ATF_LIFECYCLE` | set by launchers: `ephemeral` makes `atf wait` tell idle agents to end their turn |

## License

MIT, see [LICENSE](LICENSE).
