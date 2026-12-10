# Brief: a Shells workspace in atf-web

Branch `shells-workspace`, worktree `~/Dev/agent-task-framework-shells`. `main` lives in
`~/Dev/agent-task-framework` and goes on in parallel; merge `main` in when needed.

## What the user wants

A new atf-web workspace for shells that feels a bit like herdr:

- **Panes and tabs** to organise shells: split a tab into panes, open new tabs, move
  between them (keyboard first, like herdr; the mouse works too).
- **The agents' shells come first**: the terminals the cockpit already shows (the
  coordinators and agents, and the shells opened from the cockpit) are there from the
  start, as the first workspace in it, which stays (sticky, cannot be closed). The
  user's own tabs and panes come after it.
- **Detachable**: the whole workspace can open in its own browser window or tab, apart
  from the cockpit, and keeps working there.

Design it first (in `docs/`, as `docs/webui-design.md` and `docs/workspaces-design.md`
do), show the user, then build it.

## Where to start reading

- `docs/workspaces.md`: how a workspace is written (client.mjs, server.mjs, the `atf`
  client API, settings of its own, sessions of its own). `docs/workspaces-design.md`.
- `adapters/web/workspaces/files/`: the Files workspace, the one built-in example.
- `adapters/web/server.mjs`: sessions and shells (`newShell`, `isShell`, role `shell`,
  the workspace sessions near `ws:`), the terminal relay (`relay.mjs`, `ws.mjs`).
- `adapters/web/public/app.js`: the cockpit's terminals across the bottom
  (`showTerminal`), xterm in `public/vendor/xterm`.
- `src/sessiond.mjs`, `src/sessions.mjs`: the session daemon all terminals run in.
- `adapters/web/README.md`, `docs/webui-design.md`.

## Context and rules

- Users run atf-web on their own Linux devpod and reach it **only through an SSH
  tunnel** to one port. A detached window must work through that same address and
  sign-in token: no second port, no other host.
- Single user per server today, but a Kubernetes-hosted version may come: do not
  hard-wire local single-user assumptions.
- Settings behave like a usual settings dialog: one place per setting, applied at once,
  never a redraw that disturbs what the user is doing (an open dropdown).
- Themes: the `[web] theme` setting (default Catppuccin Macchiato), JetBrains Mono.
  Terminals use the theme's `--term-*` colours.
- **Never name the users' employer anywhere in the repo** (code, docs, commits).
- In docs, every harness other than pi is called experimental.
- Commit and push only when the user asks.
- `npm test` takes about 3 minutes: run it with a long timeout. Add tests for what you
  build.
- **Do not stop or restart the user's real atf-web or session daemon** (`atf-web stop`,
  `atf-web restart` and `atf-sessions stop` end every running agent and shell). To try
  things, start a separate atf-web on its own port with its own `XDG_CONFIG_HOME` (it
  then has a session daemon of its own) and `XDG_STATE_HOME`, and `ATF_HERDR_SOCKET=`
  (empty) so it does not take herdr's agents; `atf-web stop --port N` in that environment
  stops it.
- This instance runs inside herdr: unset `HERDR_*` for test servers and agents.
