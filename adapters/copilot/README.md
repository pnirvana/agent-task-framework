# ATF for GitHub Copilot CLI

Run an ATF plan's coordinator in [GitHub Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli),
in a plain terminal or in herdr. Protocol details: SPEC §13.7.

## Setup

```sh
atf-copilot install     # writes ~/.copilot/extensions/atf/extension.mjs (or $COPILOT_HOME/…)
```

`bin/` of this repo on your PATH (or `npm link`) gives you `atf` and `atf-copilot`.
The ATF skill must be discoverable by Copilot (`atf skill install`). Copilot loads
extensions only in experimental mode: `atf-copilot` passes `--experimental` (once is enough,
Copilot saves the setting). Approve the `atf` extension when Copilot asks, once.

## Use

```sh
cd my-project
atf-copilot                    # coordinator of the current plan; resumes its Copilot session
atf-copilot --plan P           # another plan
atf-copilot --fresh            # a new Copilot session (the plan checkpoint carries the state)
atf-copilot -- --model gpt-6   # anything after -- goes to copilot
atf-copilot                    # no plan yet: tell Copilot what to plan, it creates it with atf
```

In the coordinator's chat:

- after each turn a transient line says what waits for you: `for you: T5 question · T1 review`;
- `/peek` lists those requests, `/peek T5` shows one in full (question, recommendation,
  who asked originally; for reviews the submission, acceptance criteria and changed files);
  `/peek plan` shows the coordinator's own questions about the plan (answer `plan: …`);
- `/peek tasks` lists all tasks of the plan (also `/peek` when nothing waits); `/peek T3`
  shows any task, with its latest progress;
- answer in the chat: `T5: yes, SQLite`, `T1: looks good` — the coordinator records it as
  your decision (`--relay`). For a question with clear options it may also ask with
  Copilot's question form; your choice is recorded the same way;
- the coordinator idles between decisions (you can always prompt it) and is woken by the
  extension when something needs it.

## Board

The ATF board runs in any terminal, also without herdr: `atf-herdr tui` (in a second
terminal beside Copilot). It shows what needs you across plans and lets you approve,
request changes and answer; starting agents and jumping to their panes need herdr.

## Subagents

Outside herdr the coordinator uses **Copilot's own background subagents**, through ATF:

```sh
atf dispatch T2 --name backend   # assigns T2 to backend, prints the subagent prompt
```

The coordinator starts a background subagent with that prompt. The subagent runs in the
coordinator's session and shell, so it records its work with `--as backend` on every atf
command (the prompt says so; the coordinator's identity is refused on tasks it delegated).
Its tool approvals are asked in the coordinator's chat. It has no session of its own: a
task that comes back gets a fresh subagent, which continues from the task's checkpoint
and notes.

## Live view

The extension also shows on the board what Copilot agents run and wait for (SPEC §14):
builds, tests, pipeline watches, with progress, exit code and output, without changing
any command. It works for a Copilot agent started by `atf-herdr spawn --kind copilot`, and
in a coordinator session for its background subagents: a subagent counts as the ATF name
it was dispatched under (`atf dispatch --name`). Commands Copilot moves to the background
stay "running" until they finish; a command waiting for your approval shows as
"⧖ waiting for your approval".

## Mode and allow all

ATF starts Copilot with `--mode interactive`, whatever `defaultMode` your Copilot settings
have: autopilot opens with a question (which permission policy?), which nobody answers for
an agent. To change it, for the coordinator and the agents apart, in Settings › Yours ›
Harness settings › copilot, or in `~/.config/atf/config.toml` (herdr: its plugin config,
`[copilot]`):

```toml
[sessions.copilot]
agent = { mode = "autopilot", allow_all = true }
```

- `allow_all = true` (off by default): `--allow-all`. Copilot runs every command, changes any
  file and opens any URL without asking; no permission requests come.
- `mode = "autopilot"` needs `allow_all`; without it ATF uses `interactive` and says so.
- Only your own settings count, not a project's `.atf/config.toml`: a repository cannot
  switch approvals off.

`atf-copilot` in your own terminal passes neither: your Copilot settings apply (or `-- --mode …`).
An agent that idles without having begun its task is not closed as finished: it is listed
under Needs you, with its terminal.

## Permission requests

When Copilot asks whether an agent may run a command (write a file, open a URL), the
request also goes through ATF: under Needs you in atf-web (Allow / Deny, with a reason the
agent reads), or to the plan's coordinator first. Allow for session (`atf permission allow
<id> --session`) is Copilot's own "for this session": that command by name (all `npm`
commands), all file changes, or that MCP tool, not asked again until the agent's session
ends; offered where Copilot offers it (not for URLs). Copilot's own prompt in the agent's
terminal stays open: the first answer counts, the other one is withdrawn. Where requests
go is a setting, `[approvals] route` in `~/.config/atf/config.toml` or the project's
`.atf/config.toml` (the project's wins):

```toml
[approvals]
route = "human"        # human (default) | coordinator | terminal
```

- `human`: you, under Needs you (and a notification).
- `coordinator`: the coordinator first (`atf permission allow|deny|human <id>`): it allows
  routine requests, denies with a reason, passes the rest on to you. A coordinator's own
  requests (and its background subagents') always go to you.
- `terminal`: as before ATF asked: only Copilot's prompt.

`atf permission` lists the open requests; each is kept in the plan's log (who asked, who
answered, where). Copilot ends the agent's turn when a request is denied: it waits for
input, and the coordinator sees it as idle with its task in progress. Needs Copilot's
extensions (`atf-copilot install`); in `-p` mode Copilot launches no extensions.

Copilot asks once per folder whether to trust it. In a folder it does not trust yet, an
agent started by `atf-herdr spawn` cannot get past that question: spawn says so; start
`copilot` there once yourself, accept, and spawn again.

## In herdr

The agent kind `copilot` works for the coordinator and for subagents:

```sh
atf-herdr coordinate --kind copilot
```

or `"agent_kind": "copilot"` in the herdr plugin config (subagents in their own panes,
via `atf-herdr spawn`). ATF picks the session ids (`--session-id`) and resumes them
(`--resume`). The extension must be installed (`atf-copilot install`).

## Debugging

`ATF_COPILOT_LOG=/tmp/atf-copilot.log atf-copilot` logs what the extension does (armed
plan, waiter, wakes).
