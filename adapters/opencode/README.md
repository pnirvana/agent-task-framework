# ATF for opencode

`atf.mjs` is an opencode plugin: it shows on the ATF board what an opencode agent runs
and waits for (SPEC §14): builds, tests, pipeline watches, with progress, exit code and
output. It only observes; commands and their output are not changed.

## Versions

Made for **opencode 2** (tried with 2.4.6); opencode 1 still works. ATF asks the installed
`opencode --version` when it starts an agent. `index.mjs` is what opencode 2 loads: it
translates opencode 2's events to those of `atf.mjs`, the plugin itself, which opencode 1
loads directly.

How ATF starts opencode 2:

- `--standalone`: a server of its own for each agent. Normally all opencodes of a user share
  one background server, with the environment of whoever started it; the plugin and the
  agent's commands need this agent's (`ATF_PLAN`, `ATF_ACTOR`).
- `--session ses_…`: ATF picks the session's id and records it, so a task or a plan can
  resume its session (opencode 1: agents always start fresh).
- `OPENCODE_CONFIG_CONTENT` (merged with yours, if set): the plugin, the model, and
  `experimental.location_idle_timeout: false`. Without that, opencode unloads its plugins
  after an hour without activity, and nothing would wake the coordinator.
- The agent definition (`--agent` of `atf spawn`): the plugin switches to it before the first
  prompt; opencode 2 has no flag for it.

A model's variant (its thinking level) goes after a `#`: `openai/gpt-6.1-sol#high`.

## As a subagent

```sh
atf spawn T3 --kind opencode        # or agent_kind = "opencode" in the settings
```

Nothing to install but the atf skill (`atf skill install`). A command that runs over two
minutes goes on in the background in opencode 2: the agent ends its turn and goes on when the
command ends. ATF counts it as working meanwhile, not as stopped.

## Elsewhere

The plugin is for the opencodes ATF starts. In one you start yourself it does nothing.

## As the coordinator

The same plugin wakes an opencode coordinator, as pi's and Copilot's extensions do. ATF
starts it with `ATF_WAKE` set (atf-web's Start coordinator, `atf coordinate`), so the
coordinator's own `atf wait` does not block: it reports what needs it now, or tells it to
end its turn. While its session is idle, the plugin runs `atf wait --new` in the
background and sends the report to the session as a prompt. The coordinator therefore
idles between rounds (you can prompt it; atf-web sees its turns end) instead of sitting
in `atf wait`. Your own prompt stops the background wait; it starts again when the
session is idle.

## Permission requests

When opencode asks whether an agent may run something (its `permission` config says
`"ask"`), the request also goes through ATF, as Copilot's do (adapters/copilot/README.md):
under Needs you in atf-web, or to the plan's coordinator first (`[approvals] route`).
opencode's own prompt stays open; the first answer counts. ATF's answer becomes opencode's
reply: Allow → once, Allow for session → always (what opencode would allow from then on,
e.g. `npm *`, until the agent's session ends), Deny → reject, with the reason, which the
agent reads.

opencode asks for little by default (`bash` and edits are allowed): to be asked, set what
should ask in your opencode config, e.g.

```jsonc
// opencode 2 (the last rule that matches counts)
{ "permissions": [
  { "action": "shell", "resource": "*", "effect": "ask" },
  { "action": "shell", "resource": "git status*", "effect": "allow" },
  { "action": "edit", "resource": "*", "effect": "ask" } ] }
// opencode 1 (opencode 2 reads it too)
{ "permission": { "bash": { "*": "ask", "git status*": "allow", "ls*": "allow" }, "edit": "ask" } }
```

A coordinator's own requests (and its subagents', child sessions) go to you, whatever the
route.

Not yet: a peek at what waits for you next to the chat (pi has one); use atf-web or the
board for that.
