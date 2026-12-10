# Installing ATF

This guide installs ATF (Agent Task Framework) and its web cockpit (`atf-web`). It is
written so that a coding agent can walk a person through it: each step has the commands,
a check that it worked, and what to do when it did not. Steps that need the person's
decision or their own hands are marked **Ask** or **The person does this**.

> **For an agent helping with this:** go step by step and run each check before the next
> step. Never print, paste or store the web token anywhere but the person's own browser
> (it gives full access to their agents' terminals). Do not edit files outside
> `~/.config/atf`, `~/.copilot`, the ATF checkout and the person's shell profile without
> asking. Do not start coordinators or agents (they spend the person's model tokens)
> unless the person asks.

## Which setup?

**Ask** which one fits; most people want the first.

| Setup | What it is | Sections |
|---|---|---|
| **A. Cockpit in the browser, agents on a remote dev machine** (a devpod, reached over SSH) | `atf-web` and the agents run on the dev machine; the browser on your own computer shows the cockpit through an SSH tunnel | 1, 2, 3, 4, 5, 6 |
| **B. Cockpit in the browser, all on one machine** | as A, without the tunnel | 1, 2, 3, 4, 5 (open `http://localhost:7420` directly) |
| **C. herdr** (a terminal workspace) with pi or other agents in panes | the board inside herdr | 1, 2, then [README › Install](README.md#install) steps 3–6 |

Agents can be GitHub Copilot CLI, pi, Claude Code, opencode or codex. This guide uses
**Copilot** for the examples; the others work the same way (section 3 says where they differ).

## 1. Prerequisites (on the machine the agents run on)

```sh
node --version     # v18 or newer
git --version
```

- **Node.js 18+** and **git**. No other dependencies, no build step.
- **The agent CLI**, installed and logged in. Copilot: `copilot --version`; if it is not
  logged in, **the person does this**: run `copilot`, then `/login`, and follow the prompts.
- **Setup A:** the person can SSH to the dev machine from their own computer (an SSH key in
  their profile there). Note the host name they use (`ssh <host>`): it is needed in section 6.

If `node` is missing or older than 18: install it the way the machine is managed (ask; e.g.
the distribution's package, or `nvm`). Do not upgrade a system Node without asking.

## 2. Get ATF and put its commands on PATH

```sh
mkdir -p ~/dev && cd ~/dev           # Ask: where should the checkout go? (any folder works)
git clone https://github.com/pnirvana/agent-task-framework.git
cd agent-task-framework
npm test                             # optional: about 90 tests, a minute or two
npm link                             # atf, atf-web, atf-sessions, atf-copilot, atf-herdr on PATH
```

**Check:** `atf --help` and `atf-web --help` print their help.

**If `npm link` fails with EACCES** (no rights to the global npm folder): use a folder of
your own for npm's global commands, then link again:

```sh
npm config set prefix ~/.local
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc    # or ~/.zshrc: Ask which shell
export PATH="$HOME/.local/bin:$PATH"
npm link
```

Alternative without npm: `export PATH="$HOME/dev/agent-task-framework/bin:$PATH"` in the
shell profile (the same commands, from the checkout).

## 3. Teach the agents ATF

```sh
atf skill install        # links the ATF skill where agents find it (~/.agents/skills, ~/.claude/skills)
atf skill                # Check: shows the links
```

**Copilot** also needs ATF's extension (it wakes an idle coordinator when something needs it
and shows what each agent runs):

```sh
atf-copilot install      # writes ~/.copilot/extensions/atf/extension.mjs
```

**The person does this, once:** start Copilot in experimental mode in any project folder
(`copilot --experimental`), approve the `atf` extension when Copilot asks, and trust the
folder. Copilot remembers both.

pi, Claude Code and opencode need nothing more (pi and opencode get ATF's extensions when
ATF starts them). codex works without extras.

## 4. Settings: which agent, which models

```sh
atf config init          # writes ~/.config/atf/config.toml, every option commented out
```

Set at least the agent kind: in the file's existing `[sessions]` section, uncomment
`agent_kind` and set it (do not add a second `[sessions]` header: the file would not read).
Everything here can also be changed later in the cockpit (**Settings**, the `,` key), which
keeps the file's comments. What it should look like:

```toml
[sessions]
agent_kind = "copilot"          # pi | copilot | claude | codex | opencode

[sessions.copilot]              # optional (a new section, at the end): model and thinking level
coordinator = { model = "…", thinking = "high" }
agent = { model = "…", thinking = "low" }
```

**Ask** which models the person can use: in Copilot, `/model` lists them. Use exactly the
ids it shows; do not guess. With a Copilot subscription that offers only automatic model choice, use
`model = "auto"` and leave `thinking` out. More: the model menu the coordinator chooses from
per task (`[sessions.copilot.models]`, `atf models`), see the comments in the file.

**Check:** `atf config` lists the file without an error, and `atf models --kind copilot`
shows what the agents would get.

Optional, in the same file: `[web.places]`, the folders new projects usually go in (offered
as shortcuts on the cockpit's New plan page; any folder still works):

```toml
[web.places.code]
dir = "~/dev/projects"
about = "code projects"
```

## 5. Start the cockpit

```sh
atf-web                  # starts it in the background; prints: atf-web: http://localhost:7420/?token=…
atf-web status           # what runs: atf-web (its URL, its log), the session daemon
atf-web stop             # stops it, with the session daemon and its agents
```

It runs in the background (its output in `~/.local/state/atf/atf-web-7420.log`) and keeps
running when the SSH session or the terminal ends. It also starts ATF's session daemon,
where the agents run: they keep running when the browser closes, and stop with `atf-web
stop`. `atf-web url` prints the address again; `--port N` uses another port (default 7420);
`atf-web --foreground` runs it in the terminal instead (ctrl-c stops it).

**Started with the machine** (optional; **ask** the person): as a systemd user service, if
the machine has one (`systemctl --user status` works). Under systemd, atf-web does not
detach: systemd keeps it running and stops it (`systemctl --user stop atf-web`).

```ini
# ~/.config/systemd/user/atf-web.service
[Unit]
Description=ATF web cockpit
[Service]
ExecStart=%h/.local/bin/atf-web
Restart=on-failure
[Install]
WantedBy=default.target
```

then `systemctl --user daemon-reload && systemctl --user enable --now atf-web`
(`which atf-web` gives the path for `ExecStart`; `loginctl enable-linger $USER` keeps it
running without a login, if the machine allows it).

**Check:** `curl -s -o /dev/null -w '%{http_code}\n' http://localhost:7420/` prints `401`
(it runs; the browser signs in with the token, next).

**Setup B:** open the printed URL in the browser now. Done; skip section 6.

## 6. Setup A: open it from your own computer

The cockpit listens on the dev machine's `localhost` only. An SSH tunnel brings that one
port to your computer.

**The person does this** on their own computer (Windows: PowerShell or Windows Terminal;
OpenSSH is built in):

```sh
ssh -L 7420:localhost:7420 <host>
```

or permanently, in `~/.ssh/config` (Windows: `%USERPROFILE%\.ssh\config`), so that a plain
`ssh <host>` opens the tunnel:

```
Host <host>
  LocalForward 7420 localhost:7420
```

Then, **once per browser**, open the URL `atf-web` printed (with `?token=…`) in the browser
on your own computer: it signs the browser in for a year. After that,
`http://localhost:7420` is enough, while the tunnel is open.

**Check:** the cockpit shows (Needs you, In flight, the terminal panel below).

## 7. First steps in the cockpit

- **A plan:** `+` on the Plans panel (or `⌘K` / `ctrl+K`, then `new plan`): pick where it goes
  (a preconfigured place, a project, any folder) and either *Talk it through* (a coordinator
  starts with what you write and creates the plan with you) or *Create it now*.
- **An existing project:** `cd` there on the dev machine and `atf init`; it appears in the cockpit.
- **Settings and themes:** `,` (or ⚙ in the top bar).
- **Keys:** `?`. Everything else: [adapters/web/README.md](adapters/web/README.md).

## Updating

```sh
cd ~/dev/agent-task-framework && git pull
```

Then `atf-web restart` (or `systemctl --user restart atf-web`). An open page reloads
itself when the update changed it (when something is being typed in it, it shows "atf-web
was updated · reload" at the top instead, and keeps the text until you click it). It
restarts the session daemon too, so the new code applies everywhere: running agents and
shells end, and resume when started again. `atf-web restart --web-only` restarts only
atf-web and keeps the agents running; it warns when the update also needs the daemon
restarted (then a plain `atf-web restart` when it suits you). The skill and the Copilot
extension point into the checkout, so they are current after the pull (no reinstall).

## Troubleshooting

| Symptom | Cause, and what to do |
|---|---|
| The page says *Open the URL with the token…* (401) | This browser is not signed in yet: open the `?token=…` URL once (`atf-web url` prints it). |
| *atf-web answers to localhost only* (421) | The page was opened under another name; use `http://localhost:7420`. |
| *port 7420 is in use* | Another `atf-web` runs (`atf-web status` says; `atf-web url` still works), or another program: `atf-web --port 7421` (and tunnel that port). |
| `atf-web` does not start | Its log says why: `~/.local/state/atf/atf-web-7420.log` (or run `atf-web --foreground`). |
| The page does not load at all (setup A) | The tunnel is not open: is the `ssh -L …` session running? Does `curl http://localhost:7420/` on the dev machine print `401`? |
| A Copilot agent hangs at its start | Copilot asks to trust the folder: start `copilot` there once yourself and accept; or approve the `atf` extension (`copilot --experimental`). |
| The coordinator is not woken when something needs it (Copilot) | The extension is missing or not approved: `atf-copilot install`, then approve it in Copilot. |
| Agents use the wrong model, or fail at start with a model error | The model id is not one the harness knows: check with the harness (`/model` in Copilot) and fix it in Settings › Yours › Harness settings. |
| `atf: command not found` | PATH: see section 2 (`npm link`, or `~/.local/bin` on PATH). |

More: [README.md](README.md) (the model, the CLI), [SPEC.md](SPEC.md) (the protocol),
[adapters/copilot/README.md](adapters/copilot/README.md), [adapters/herdr/README.md](adapters/herdr/README.md).
