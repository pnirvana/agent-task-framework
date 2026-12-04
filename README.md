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
| `adapters/opencode/atf.mjs` | opencode plugin: the same for opencode agents, and the wake for an opencode coordinator |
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
atf block T2 --for human -m "Provider: GitHub only, or Google too? I'd start with GitHub."
atf plan ask "Ship behind a feature flag?"          # a question about the whole plan
atf plan reply "Done: the export runs nightly now"    # an answer for the human: under "needs you" until read
atf plan status paused -m "waits for the vendor"     # set aside: off "needs you", no notifications (active: resume)
atf plan checkpoint "T1 done, T2 waits for the human; next: the login button"
```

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

Start the coordinator with `atf-herdr coordinate` (or `s` on the board): a tab with pi as
the plan's coordinator (right identity, kickoff prompt), resuming its last session;
`--fresh` (`S`) starts a new session after the running one wrote its checkpoint. You can
also start pi yourself (then `atf` must be on its PATH, see Install); it writes as
`$ATF_ACTOR`, else your user name, and the adapter finds its pane by that name or by the
pane its ATF commands come from, to nudge it when something needs it.

**pi extension** (`adapters/pi/atf.ts`): the coordinator does not block in `atf wait`.
It ends its turn, so pi is idle (and shown as idle in herdr) and you can prompt it any
time; the extension waits for the plan in the background and wakes it with the report as
soon as something new needs it. You work with the coordinator in its chat (SPEC §13):
what you decide there it records as yours (`--relay`). Above the input, a widget lists
what waits for you in the plan (questions, reviews), one line each; type a request's id
at the start of the input (`T5`) to expand it in place, press `alt+1…9` (or `/atf T5`)
for a read-only peek with its full brief, the diff (`d`) and the files (`o`); `r` there
puts `T5: ` into the input to answer. The coordinator's own questions about the plan are
the entry `plan` (`/atf plan`, answer with `plan: …`). `/atf tasks` (or `t` in the peek)
lists all tasks of the plan; `⏎` opens one. `/atf todo` (or `m` there) lists only your own
tasks (things only you can do, with what waits on each); tell the coordinator in the chat
when one is done. Nothing of this goes into the chat or the model's
context. If pi's screen flickers, `/atf render` records what pi redraws for 60 s and
prints a summary: full redraws (a cleared screen) with the size changes behind them, and
the rows rewritten most often. `atf-herdr coordinate` loads the extension; for a pi you start yourself use
`pi -e <repo>/adapters/pi/atf.ts`, or install the repo as a pi package
(`pi install git:github.com/pnirvana/agent-task-framework`).

```sh
# inside herdr, in the project dir
atf-herdr coordinate                         # the plan's coordinator (resumes its session)
# the coordinator then starts subagents:
atf-herdr spawn T1 --name worker-1           # pane + pi + kickoff prompt for task T1
atf-herdr spawn T2 --name backend            # T2 is a parent task: a whole work package
atf-herdr spawn T3 --agent reviewer           # run it as a named agent definition
atf-herdr spawn T5 --early                    # before its dependencies are done (then blocks --on them)
atf-herdr spawn T4 --name worker-2 --kind claude
```

`spawn` places a pane in the workspace's `agents` tab, so the tab you work in keeps its
layout (`"agent_placement": "split"` in the plugin config: beside the coordinator),
starts the agent with `ATF_DIR/ATF_PLAN/ATF_ACTOR/ATF_ROLE` and `atf` on PATH, assigns the
task or package and sends the kickoff prompt. With `atf skill install` agents discover the
skill themselves; otherwise pi gets `--skill` and other kinds are told to read
`skill/atf/SKILL.md`. `--agent NAME` (or `atf add … --agent NAME` on the task) runs it as one
of your agent definitions: Copilot, Claude Code and opencode get `--agent NAME` and resolve
it themselves (`NAME.agent.md` in `.github/agents`, `~/.copilot/agents`; `.claude/agents`;
`.opencode/agent`), pi's are converted by ATF (`~/.pi/agent/agents/*.md`, `.pi/agents/*.md`,
`agents.json`). `atf agents` lists what the plan's harness offers. Subagents start fresh by default (`--resume` resumes the
session that worked on the task before) and their panes are closed once they finished.
They are never relaunched: the coordinator starts a new agent when a task comes back.
Details: [adapters/herdr/README.md](adapters/herdr/README.md).

**What agents run and wait for** (SPEC §14): agents observe their own shell commands
without changing them: pi (`adapters/pi/atf-live.ts`) and opencode (`adapters/opencode/`)
agents started by `spawn`, and Copilot sessions with the ATF extension, also the
coordinator's background subagents.
The board shows what an agent runs right now (`⚙ 2/5 core · 40 tests`), what it waits for
(`⧖ pipeline #555 running`), and the result of each build, test run and pipeline watch
(exit code, summary, failing tests; `L` opens a live view of it in the board: the full
view with foldable sections, a failed test's stack trace on ⏎, the raw output on `t`). Agents can register
files the hook cannot see: `atf artifact T3 server.log --live`. Plugins add kinds of
commands (e.g. your CI's pipeline jobs): one `.mjs` file in `~/.config/atf/live/`, see
[docs/live-plugins.md](docs/live-plugins.md); `atf live-kinds` lists what is loaded.

**herdr plugin** (`herdr plugin link <repo>/adapters/herdr`): a task board (`prefix+t`, a
full-height side column; `prefix+alt+t`, a popup) with one scope for all tabs
(all projects › project › plan), an Overview of what needs you and what is being worked on
(approve, request changes, answer and open the review artifact right there),
agent panes labelled with their task, plan progress in the sidebar, notifications, stalled-agent
detection and the agent lifecycle. See [adapters/herdr/README.md](adapters/herdr/README.md).

Events written from herdr panes automatically carry `actor.ctx.herdr_pane`, which is how
the plugin maps tasks to panes. Any `ATF_CTX_<KEY>` env var gets recorded the same way
in other harnesses.

## Using it with GitHub Copilot CLI

No herdr needed. In the project directory:

```sh
atf-copilot install            # once: the ATF extension for Copilot (approve it once in Copilot)
atf-copilot                    # the current plan's coordinator, in this terminal (resumes its session)
atf-copilot --plan P --fresh   # another plan; a new Copilot session
```

The coordinator is Copilot with the atf skill. How it starts subagents depends on where it
runs. Where ATF can start agents (atf-web, herdr, or ATF's session daemon running), it uses
`atf spawn`: each agent is a new Copilot in a terminal session of its own, shown in
atf-web or herdr (`atf dispatch` refuses there). In a plain terminal without any of them,
it uses Copilot's own background subagents: `atf dispatch T2 --name backend` assigns the
task and prints the prompt it gives the subagent, which records its work as `backend`
(`--as backend`). The extension wakes the idle coordinator when something needs it, prints one line after each
turn with what waits for you (`for you: T5 question · T1 review`) and adds `/peek` (list),
`/peek T5` or `/peek plan` (the full request) and `/peek tasks` (all tasks). Answer in
the chat (`T5: yes, SQLite`); the coordinator records it as your decision. Copilot's experimental mode is required (`atf-copilot`
passes `--experimental`). Without herdr, `atf-herdr tui` in a second terminal shows the
board. In herdr, use the agent kind `copilot` (`atf-herdr coordinate
--kind copilot`, or `"agent_kind": "copilot"` in the plugin config). Details:
[adapters/copilot/README.md](adapters/copilot/README.md).

## In the browser

`atf-web` serves ATF as a cockpit in the browser: what needs you, what is in flight, every
plan's tasks, the details of any task or run, and every agent's terminal; new plans,
settings and themes. Agents run in ATF's session daemon (no herdr needed; plans running in herdr
show too): the coordinator (pi, Copilot, opencode, Claude Code, …) and every agent it starts
with `atf spawn` each in a terminal session of their own. On a remote dev machine, tunnel one port over SSH. Install: [INSTALL.md](INSTALL.md);
use: [adapters/web/README.md](adapters/web/README.md).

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
| `ATF_WAKE` | set for a coordinator whose harness wakes it when idle (pi's and Copilot's ATF extensions, the opencode plugin): its `atf wait` does not block (SPEC §9) |
| `ATF_HARNESS` | set by launchers (`herdr`, `sessions`, `copilot`) |
| `ATF_BACKEND` | where `atf spawn` starts agents (`herdr`, `sessions`: ATF's session daemon, e.g. from atf-web); without one (nor herdr, nor a running daemon) the coordinator uses its harness's own subagents with `atf dispatch` |
| `ATF_LIFECYCLE` | set by launchers: `ephemeral` makes `atf wait` tell idle agents to end their turn |

## License

MIT, see [LICENSE](LICENSE).
