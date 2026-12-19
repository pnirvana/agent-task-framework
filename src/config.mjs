// ATF's config files (TOML, see toml.mjs): where they are, and the commented templates
// `atf config init` writes (every option, at its default, commented out).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from './core.mjs';

/** Your own settings: ~/.config/atf (or $XDG_CONFIG_HOME/atf). */
export const userConfigDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'atf');
/** The herdr plugin's settings: $HERDR_PLUGIN_CONFIG_DIR, as herdr sets it for the plugin. */
export const pluginConfigDir = () => process.env.HERDR_PLUGIN_CONFIG_DIR || path.join(os.homedir(), '.config/herdr/plugins/config/atf.herdr');

export const PROJECT_TEMPLATE = `# ATF project config (atf config shows the files in use)
protocol = ${PROTOCOL_VERSION}

# Where a task's changed files come from (atf diff, the board's Changes tab):
# "snapshots" (default: git snapshots when a task starts and when it ends) or
# "artifacts" (only the file, commit and branch artifacts agents report)
# changes = "snapshots"

# This project's harness, over yours and herdr's for its plans (a plan's own still wins):
# [harness]
# agent_kind = "copilot"
# [harness.copilot]
# coordinator = { model = "auto" }
# agent = { model = "auto" }
# [harness.copilot.models]
# fast = { model = "gpt-5-mini", thinking = "low", use = "mechanical edits" }

# How a model provider bills, where the default is wrong (Plans › Usage: a cost in its unit).
# Default: Copilot credits; a call the harness priced, dollars; ChatGPT (openai-codex), none.
# [usage.providers]
# anthropic = "subscription"   # credits | usd | subscription (tokens only)

# [hooks] is written by atf-herdr enable-sync / disable-sync
`;

export const USER_TEMPLATE = `# ATF: your own settings (atf config shows the files in use).
# Everything is optional: uncomment what you want to change. The cockpit edits this file
# too (Settings: the , key in atf-web), keeping your comments.

[person]
# Who you are: every event of a plan records your email (what you, your coordinator and
# your agents did). git's user.email / user.name come first; these only when git has none.
# email = "you@example.com"
# name = "Your Name"

[people]
# Short names for others, for --for and --assign (until a shared plan's store holds them):
# greg = "greg@example.com"

[team]
# Team mode (atf team on / off): off, ATF is yours alone; nothing is shared or synced.
# enabled = true
# The team's Postgres, for shared plans (atf team check tries it; the sync process uses it).
# host = "atf-team.postgres.database.azure.com"
# database = "atf"
# user = "you@example.com"        # at work: your Entra login
# token_command = "az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv"
#                                 # prints the password: run again for every connection
# ssl = "verify-full"             # or "require" (TLS without checking the certificate)
# What you share is checked for secrets first, by gitleaks (required) and ATF's own patterns;
# without gitleaks, documents and recorded writes stay on this devpod unless you choose:
# secret_scan = "patterns"        # ATF's own patterns alone (fewer secrets recognised)
# secret_patterns = ['corp\\.internal', 'XYZ-[0-9a-f]{32}']   # the team's own, on top (regexes)

[web]
# theme = "macchiato"   # the cockpit's default (a browser can pick its own): macchiato, mocha,
#                       # frappe, latte, intellij-dark, intellij-light, darcula, intellij-classic,
#                       # dracula, one-dark, nord, gruvbox-dark, solarized-dark, solarized-light
# vi_mode = false       # vi keys in the page's text fields (the board's: vi_mode in herdr's)
# prefix = "ctrl+b"     # pressed before a key: Shells', Files' panes, ctrl+b z the terminal taller
# projects_dir = "~/atf/projects"   # where New plan makes a project per plan: a folder for
#                       # its documents and its worktrees

[coordinator]
# name = "hannibal"     # what the coordinators ATF starts are called (atf-web, atf coordinate):
#                       # their name on the plan and in its log ("I love it when a plan comes together")

[diff]
# The viewer for atf diff --open and the board's d / D: "git" (git diff in less),
# "diffview" (Neovim's diffview.nvim), "difftool" (git difftool --dir-diff), or a command
# with {repo} {base} {target} {range} {files}. $ATF_DIFF_TOOL overrides it.
# tool = "git"

[notify]
# Notifications when you are needed (what the board shows as "needs you").
# herdr = true                               # herdr's own notification ([ui.toast] in herdr's config)
# terminal = ["toast", "bell", "progress"]   # written to the terminal herdr runs in, also over SSH:
#                                            # toast = OSC 777 (Windows Terminal 1.26+), bell = BEL,
#                                            # progress = OSC 9;4 tab/taskbar mark (default: none)
# command = 'curl -d "$ATF_NOTIFY_BODY" ntfy.sh/<topic>'   # also $ATF_NOTIFY_TITLE, $ATF_NOTIFY_COUNT
# settle_seconds = 5                         # an agent waiting / no coordinator must hold this long

[sessions]
# Agents started by ATF's session daemon (atf-web, atf spawn outside herdr).
# agent_kind = "copilot"                     # pi | copilot | claude | codex | opencode (a plan's
#                                            # --harness overrides it for that plan)
# Model and thinking level per harness (model ids are each harness's own); a plan's
# --coordinator-model / --agent-thinking … override them for that plan.
# [sessions.copilot]
# coordinator = { model = "claude-sonnet-5.5", thinking = "high" }
# agent = { model = "gpt-5-mini", thinking = "low" }
# Copilot also takes, for each: mode = "interactive" (default) | "autopilot" (needs allow_all),
# and allow_all = true: it runs everything without asking (--allow-all), e.g.
# agent = { model = "gpt-5-mini", mode = "autopilot", allow_all = true }
# The models the coordinator may choose per task (atf models; atf add|spawn --model NAME):
# [sessions.copilot.models]
# fast = { model = "gpt-5-mini", thinking = "low", use = "mechanical edits, renames, docs" }
# deep = { model = "claude-opus-5.5", thinking = "high", use = "design, tricky bugs, reviews" }
# [sessions.opencode]                        # opencode 2: a model's variant (thinking) after #
# agent = { model = "openai/gpt-6.1-sol#high" }
# [sessions.pi]
# coordinator = { model = "anthropic/claude-opus-5.5", thinking = "high" }
`;

export const PLUGIN_TEMPLATE = `# ATF herdr plugin settings (atf config shows the files in use).
# Everything is optional: uncomment what you want to change.

# agent_kind = "pi"          # pi | copilot | opencode | claude | codex (spawn / coordinate --kind)
# agent_placement = "tab"    # tab: agents in the workspace's "agents" tab | split: beside the coordinator
# lifecycle = "ephemeral"    # ephemeral: close agents once they finished | persistent: keep them open
# board_placement = "auto"   # auto: full-height right column | beside: split a pane | tab
# board_start = "overview"   # overview: all projects | plan: this project's plan
# vi_mode = false            # vi keys in the board's text fields
# plans_dir = "~/plans"      # atf-herdr new <name>: the plan's folder is created here
# new_plan_agent = ""        # agent definition for a new plan's coordinator (atf-herdr agents)
# new_plan_prompt = ""       # its first message (empty: you start the discussion)
# restore = "auto"           # auto: restore coordinators and boards when herdr starts | off

# Agent kinds, to override or add. Arguments with {skill} are dropped once the skill is
# installed (atf skill install); {session} is the session to resume.
# [agents]
# pi = { start = ["--skill", "{skill}"], resume = ["--session", "{session}", "--skill", "{skill}"], nativeSkill = true }
# claude = { start = [], resume = ["--resume", "{session}"] }
`;

/** The config places: what, directory, template (header lines for a file ATF writes). */
export function configPlaces(projectRoot = null) {
  return [
    ...(projectRoot ? [{ what: 'project', dir: projectRoot, template: PROJECT_TEMPLATE }] : []),
    { what: 'user', dir: userConfigDir(), template: USER_TEMPLATE },
    { what: 'plugin', dir: pluginConfigDir(), template: PLUGIN_TEMPLATE },
  ].map((p) => ({ ...p, header: p.template.split('\n').filter((l) => l.startsWith('# ')).slice(0, 1).join('\n') + '\n\n' }));
}

/** Write a place's template as <dir>/config.toml; never over an existing file. */
export function initConfigFile(place) {
  const file = path.join(place.dir, 'config.toml');
  if (fs.existsSync(file)) return { file, created: false };
  fs.mkdirSync(place.dir, { recursive: true });
  fs.writeFileSync(file, place.template, { flag: 'wx' });
  return { file, created: true };
}
