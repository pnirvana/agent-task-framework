# Harness, models and agent definitions

Decided 2026-11-28. Which harness (agent kind: pi, copilot, claude, codex, opencode) runs a
plan's coordinator and agents, with which model and thinking level, and with which agent
definitions.

## Settings per harness

Model ids are a harness's own (`claude-sonnet-5.5` in Copilot, `anthropic/claude-sonnet-5.5`
in pi, `sonnet` in Claude Code): every model setting belongs to one harness.

- **Config** of the launcher, per harness: the session daemon's in `~/.config/atf/config.toml`
  (`[sessions.<kind>]`), herdr's in its plugin config (`[<kind>]`):

  ```toml
  [sessions.copilot]
  coordinator = { model = "claude-sonnet-5.5", thinking = "high" }
  agent       = { model = "gpt-5-mini", thinking = "low" }
  ```

- **Per plan** (`plan.updated` `harness`, so every launcher sees it): the plan's harness and
  its settings, `{kind, coordinator: {model, thinking}, agent: {model, thinking}}`
  (`atf plan update --harness copilot --coordinator-model … --agent-thinking low`). The kind
  decides what starts the plan's coordinator and agents, whichever launcher starts them;
  its settings apply only when that kind runs (a Copilot id never reaches pi).

- **Per project** (`<project>/.atf/config.toml`, `[harness]`: `agent_kind`, `[harness.<kind>]`
  coordinator / agent, `[harness.<kind>.models]`): over the launcher's config for that
  project's plans, field by field and menu entry by entry (`launcherConfig`).

- **Which wins**, coordinator: the plan's, the project's, the config's, the harness's default. Task agent:
  the coordinator's choice for the task (step 3), the agent definition's `model`, the
  plan's, the project's, the config's, the harness's.

- **Flags** per harness (`AGENT_KINDS`, overridable in config like the rest): model
  `--model` (codex `-m`); thinking pi `--thinking`, Copilot `--reasoning-effort`, Claude
  Code `--effort`, codex `-c model_reasoning_effort=…`; opencode has none (ignored, with a
  note). Levels are checked against the harness's list. Applied on fresh starts and resumes.

- **Mode and allow all** (Copilot: `mode`, `allow_all`, per role; `modeArgs`): from the
  launcher's config only, not the project's or the plan's. `--mode interactive` is always
  passed unless set otherwise: with autopilot as Copilot's own default an agent stopped at
  its opening question, idle, and was closed as finished.

- A recorded session of another harness is not resumed: the agent starts fresh (from the
  checkpoint), as for a harness that cannot resume.

## Agent definitions (step 2)

The standard `NAME.agent.md` files, resolved by the harness itself: ATF passes
`--agent NAME` (Copilot, Claude Code, opencode). pi keeps its own folders and ATF's
conversion (`src/agents.mjs`). `atf agents` lists what the plan's harness offers (name,
description, model) from the harness's usual places, for the coordinator to choose. A name ATF
does not find there is still passed on (with a note): the harness may know more places. A
definition's own `model` wins over the plan's and the config's (ATF then passes no
`--model`); a task's choice from the menu (step 3) wins over it. codex takes none.

## The coordinator's model menu (step 3)

The coordinator chooses a model per task from a menu the human defines per harness
(`[sessions.<kind>.models]`: name -> model, thinking, a note on when to use it):
`atf models`, `atf add|spawn --model NAME [--thinking L]`; outside the menu is refused.
The choice is recorded on the task (`model`: the menu name, `thinking`) and resolved by the
launcher against the menu of the harness that runs it; a recorded name that menu lacks is
dropped with a note (the plan's or the config's model runs), a name given to `spawn` is
refused. A work package's choice applies to its leaves unless they have their own. Its own
model is the human's (plan, else config). herdr: `[<kind>.models]` in its plugin config.

## Then

4. The cockpit (built): Start / Replace coordinator asks for the harness, model and thinking
   level, prefilled with the plan's (the config's shows as the default); "Keep for this
   plan" saves them on the plan (`POST /api/coordinator` `save`), otherwise they apply to
   that start only. Sessions record the model and level they run with; a task's page shows
   its agent's, else the coordinator's choice for it.
5. herdr (built): atf-web finds herdr's socket (`$HERDR_SOCKET_PATH`, else
   `~/.config/herdr/herdr.sock`; `$ATF_HERDR_SOCKET` overrides it, `''` turns it off) and
   reads its agents (`agent.list` every 2 s): a plan's coordinator or agent running in a
   herdr pane counts as running (needs you, In flight) and is listed with the terminals
   ("herdr"). Its pane is mirrored (adapters/web/herdr.mjs): herdr's API has no output
   stream (`events.wait` takes agent status only), so the relay polls `pane.read` (the
   visible screen, ANSI) for the panes on screen, every 120 ms while they change or are
   typed into, 800 ms while quiet (about 20 ms a read), and draws each screen in place.
   Keystrokes go back with `pane.send_input`: text as text, keys by name; Home, End,
   Delete, Page Up/Down have no herdr name and are dropped. The pane keeps herdr's size,
   at the terminals' font size times `--term-mirror-scale` (app.css, default 1); a bigger
   pane scrolls and stays at its bottom unless scrolled away.
