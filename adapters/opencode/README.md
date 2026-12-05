# ATF for opencode

`atf.mjs` is an opencode plugin: it shows on the ATF board what an opencode agent runs
and waits for (SPEC §14): builds, tests, pipeline watches, with progress, exit code and
output. It only observes; commands and their output are not changed.

## As a subagent in herdr

```sh
atf-herdr spawn T3 --kind opencode        # or "agent_kind": "opencode" in the plugin config
```

`spawn` starts opencode with the ATF environment and loads the plugin through
`OPENCODE_CONFIG_CONTENT` (merged with yours, if set); nothing to install. opencode finds
the atf skill once it is installed (`atf skill install`). Each agent starts fresh from
the task's checkpoint (opencode's session ids are not known at start, so ATF does not
resume them).

## Elsewhere

Add the plugin to your opencode config (`~/.config/opencode/opencode.json`):

```json
{ "plugin": ["file:///<path to the repo>/adapters/opencode/atf.mjs"] }
```

It does nothing outside an ATF plan (`ATF_DIR`, `ATF_PLAN` in the environment). In a
coordinator session, the commands of opencode subagents (child sessions) count for the
ATF name they use in `atf … --as NAME`; the coordinator's own commands have no task.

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

```json
{ "permission": { "bash": { "*": "ask", "git status*": "allow", "ls*": "allow" }, "edit": "ask" } }
```

A coordinator's own requests (and its subagents', child sessions) go to you, whatever the
route.

Not yet: a peek at what waits for you next to the chat (pi has one); use atf-web or the
board for that.
