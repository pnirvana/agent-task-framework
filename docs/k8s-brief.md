# Brief: a Kubernetes workspace in atf-web

Branch `k8s-workspace`, worktree `~/Dev/agent-task-framework-k8s`. `main` lives in
`~/Dev/agent-task-framework` and goes on in parallel (the Shells workspace is being
built there too); merge `main` in when needed.

## What the user wants

A new atf-web workspace for Kubernetes that feels like k9s:

- **Browse resources** of a cluster: contexts, namespaces, and the usual kinds (pods,
  deployments, statefulsets, services, ingresses, configmaps, secrets, jobs, events,
  nodes, …), as live tables that update in place (nothing jumps), filterable.
- **Keyboard first like k9s** (`:pods`, `/filter`, `d` describe, `y` yaml, `l` logs,
  `s` shell, `ctrl-d` delete, `esc` back, …); the mouse works too.
- **Drill down**: deployment → pods → containers; describe, YAML, events, logs
  (follow, previous, container pick), exec a shell into a container.
- Logs and shells are **terminals**: use the workspace terminal API the Shells
  workspace added (`"terminals": true`, `atf.terminals`, `atf.terminal`, …; see
  `docs/shells-design.md` and `docs/workspaces.md`), so they can also land in Shells.
- Destructive actions (delete, scale, restart, edit) always ask first.
- Ties to ATF where it helps: e.g. ask a plan's coordinator about a resource
  (as the Files workspace asks about a line), attach a describe/log excerpt to a task.

Design it first (in `docs/`, as `docs/shells-design.md` and `docs/workspaces-design.md`
do), show the user, then build it.

## Where to start reading

- `docs/workspaces.md`: how a workspace is written (client.mjs, server.mjs, the `atf`
  client API, settings of its own, sessions of its own). `docs/workspaces-design.md`.
- `adapters/web/workspaces/files/` and `adapters/web/workspaces/shells/`: the built-in
  examples. `examples/workspaces/template`.
- `docs/shells-design.md`: the terminal API for workspaces.
- `adapters/web/server.mjs`, `relay.mjs`, `ws.mjs`: sessions, the terminal relay.
- `adapters/web/README.md`, `docs/webui-design.md`.

## Context and rules

- Users run atf-web on their own Linux devpod and reach it **only through an SSH
  tunnel** to one port. Everything goes through atf-web's server (it runs `kubectl` or
  talks to the API with the user's kubeconfig there): no second port, no other host.
- A Kubernetes-hosted atf-web may come later (then in-cluster config / a service
  account): do not hard-wire local single-user assumptions; keep the cluster access
  behind one small module.
- Prefer `kubectl` (present wherever users have a kubeconfig) over a new heavy
  dependency, unless the design shows a good reason; watch with `kubectl get -w -o json`
  or the API's watch, not polling every second.
- Settings behave like a usual settings dialog: one place per setting, applied at once,
  never a redraw that disturbs what the user is doing (an open dropdown).
- Themes: the `[web] theme` setting (default Catppuccin Macchiato), JetBrains Mono.
  Terminals use the theme's `--term-*` colours.
- **Never name the users' employer anywhere in the repo** (code, docs, commits).
- In docs, every harness other than pi is called experimental.
- Commit and push only when the user asks.
- `npm test` takes about 3 minutes: run it with a long timeout. Add tests for what you
  build (fake `kubectl` on PATH for tests, no cluster needed).
- A local cluster exists on this Mac for trying things: kubectl context
  `rancher-desktop`. Never act on any other context; create your own test namespace
  and delete only what you created.
- **Do not stop or restart the user's real atf-web or session daemon** (`atf-web stop`,
  `atf-web restart` and `atf-sessions stop` end every running agent and shell). To try
  things, start a separate atf-web on its own port with its own `XDG_CONFIG_HOME` (it
  then has a session daemon of its own) and `XDG_STATE_HOME`, and `ATF_HERDR_SOCKET=`
  (empty) so it does not take herdr's agents; `atf-web stop --port N` in that environment
  stops it.
- This instance runs inside herdr: unset `HERDR_*` for test servers and agents.
