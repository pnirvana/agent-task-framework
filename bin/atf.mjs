#!/usr/bin/env node
// atf — reference CLI for the Agent Task Framework protocol.
import fs from 'node:fs';
import path from 'node:path';
import {
  TASK_STATUSES,
  PLAN_STATUSES,
  TERMINAL,
  NOTE_KINDS,
  ARTIFACT_KINDS,
  canTransition,
  findCycles,
  attentionFor,
  inferRole,
  launchPlan,
  RESUME_POLICIES,
  driverInbox,
  pendingPermissions,
  humanTasks,
  planSummary,
  reviewRefusal,
  HUMAN,
  BLOCK_FOR,
  brief,
  LINK_RELS,
  isQuestionId,
  notHeldBy,
  inFocus,
  focusesOf,
  holdWithParts,
  partsSaid,
  repoKey,
} from '../src/core.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { backendName, AGENT_KINDS, modelMenu, menuChoice, launcherConfig } from '../src/launch.mjs';
import { daemonUp as sessionsDaemonUp } from '../src/sessions.mjs';
import { answerPermission, passPermission, permissionRoute } from '../src/permissions.mjs';
import { buildPrompt } from '../src/prompts.mjs';
import { planChanges, levelSets, totals, onlyFile, projectPath, viewerCommand, patchText, changeMode, diffTool, fileOrigin } from '../src/changes.mjs';
import { activeRuns, taskLive, elapsed, readTail, earlierText, liveView, liveItem, loadLiveKinds, liveKinds, liveKind, refreshLive, refreshError, enableAutoRefresh, summarizeText, classify, registerLiveKind, STYLES } from '../src/live.mjs';
import {
  findRoot,
  initRoot,
  listPlanIds,
  getCurrentPlan,
  setCurrentPlan,
  docsDir,
  recordConflicts,
  scratchDir,
  loadPlan,
  readEvents,
  transact,
  resolveActor,
  newPlanId,
  eventsPath,
  readCursor,
  writeCursor,
  readSeen,
  writeSeen,
  registerWaiter,
  readDrafts,
  writeDrafts,
  reviewEvents,
  knownRoots,
  registerRoot,
  projectName,
  skillStatus,
  SKILL_SRC,
  readConfig,
} from '../src/store.mjs';
import { readConfigFile, writeConfigFile } from '../src/toml.mjs';
import { summarizeUsage, taskTimeline, usageEntries } from '../src/usage.mjs';
import { configPlaces, initConfigFile, pluginConfigDir, userConfigDir } from '../src/config.mjs';
import { agentsFor, agentsText } from '../src/agents.mjs';
import { currentPerson, resolvePerson, personName, showPersons } from '../src/person.mjs';
import { recordedContent } from '../src/writes.mjs';
import { isShared, remoteConfig, openRemote, syncPlan, syncState, pendingOf } from '../src/sync.mjs';
import { startSync, syncRunning } from '../src/syncd.mjs';
import { findClone, makeWorkspace, remadeText, remakeTaskDirs, repoInfo, repositoriesOf, taskRepositories, workspaceDir, workspaceOf, workspacesOf } from '../src/workspace.mjs';
import { addPlanRepo, takeInFoundQuietly } from '../src/planrepos.mjs';
import { leavePlan, leaveReport } from '../src/leave.mjs';
import { invite, invitesFor, openInvites, withdrawInvite } from '../src/invite.mjs';
import { foundRepos, handOver, handOverReport, isRepoLink, linkRepo, ownClones, reposDir, sizeOf, updateReading } from '../src/repos.mjs';
import { leftOnDisk, planDisk, processCwds, removeTaskDir, sharedDisk } from '../src/disk.mjs';
import { awayOf, awayPlans, continuePlan, isAway, putAway, putAwayReport } from '../src/away.mjs';
import { sharePlan, shareAgain, joinPlan, remoteFromArg } from '../src/share.mjs';
import { teamEnabled, TEAM_OFF, teamSettings } from '../src/team.mjs';
import { backedUp, backedUpPlans, backupOn, backupRemote, backupSettings, backupTarget, fingerprint, keyFile, keyHere, keyPerson, leftOut, restorePlan, newPassphrase, setBackupSettings, setLeftOut, turnOn } from '../src/backup.mjs';
import { syncShared, recordedBlob, heldOf, shareAnyway } from '../src/docsync.mjs';
import { heldSaid, scanMode, gitleaksVersion, scanPatterns } from '../src/secrets.mjs';
import { humanAction, SHARED_NO_PAUSE } from '../src/actions.mjs';

/**
 * The help with team mode off (src/team.mjs): without what only a team uses (sharing,
 * syncing, conflicts, holders, team tasks), worded for one person, as before.
 */
function soloHelp(text) {
  const TEAM = [/^  atf plan (share|join|sync|leave|invite)\b/, /^  atf (sync|invites)\b/, /^  atf team\b/, /^  atf conflict\b/, /^  atf plan docs --share-anyway/, /^ {18}\[--(team|for PERSON)\]/, /^  atf (give|take)\b/, /^  --allow-secret\b/];
  const out = [];
  let skipping = false;
  for (const line of text.split('\n')) {
    const lead = line.length - line.trimStart().length;
    if (skipping && lead >= 30) continue; // the dropped entry's own lines
    skipping = TEAM.some((r) => r.test(line));
    if (!skipping) out.push(line);
  }
  return out
    .join('\n')
    .replace('Plan questions (the team\'s, docs/team-plans.md; each answered on its own)', 'Plan questions (each answered on its own)')
    .replace(/a question for the team: for a person, or nobody's\n {40}until someone takes it up \(Q1, Q2, …\)/, 'a question at the plan level (Q1, Q2, …)')
    .replace(/your person/g, 'the human')
    .replace(/ and, in a shared\n {40}plan, what is held back as a possible secret/, '')
    .replace(' [--assignee WHO] [--team]', ' [--assignee WHO]')
    .replace("(-: nobody's)", '(-: nobody)');
}

const HELP = `atf — Agent Task Framework

Setup / plans
  atf init                              create .atf/ in the current directory (the project root)
  atf plan new <title> [--goal G] [--desc D] [--doc design.md]... [--ids outline|flat]
                                        create plan, make it current; subtask ids are
                                        numbered under their parent (T6.2), unless --ids flat
                                        (--doc: the plan's documents, read by every new coordinator)
  atf plan list | use <id>
  atf plan files [<path> [--version N]]  what coordinators and agents wrote outside the code
                                        and the documents folder (recorded by their harness),
                                        or one of them in full
  atf plan repo [add <url or clone> [--name N] [--why "…"] | remove <name> | sync | update [<name>]
                | hand-over <clone> | --all [--yes]]
                                        the repositories the plan uses: one clone each on this
                                        devpod (~/atf/repos, ATF_REPOS_DIR), its checkout to read
                                        (read-only) linked into the plan's folder, recorded by URL
                                        for everyone. No subcommand: them, and clones in the
                                        plan's folder it does not list (made behind ATF's back).
                                        sync: clone and link the missing ones (another devpod);
                                        update: their checkouts to the default branch's latest;
                                        hand-over: a plan's own clone given to the shared one (its
                                        branches, unpushed too, stashes, tags kept there; ignored
                                        files not build output moved to .atf/kept), then its path
                                        links the checkout: disk freed. Without --yes: what it
                                        would do. Refused with changes not committed, worktrees
                                        of it, or a branch that differs from the shared one's
  atf workspace [<task> [--repo <repository>]… [--branch B] [--base REF] [--path]]
                                        a task's directory: a worktree of each repository on one
                                        branch (atf/<plan>/<task>), in the project folder; its
                                        agents start there. Worktrees of the shared clone; a new
                                        branch from --base (a branch here or on the remote), else
                                        the default branch, tracking nothing. Without --repo:
                                        rebuilds a recorded one here (another devpod's task) from
                                        the pushed branch. No task: the plan's task directories
  atf disk [--all]                      what the plan takes on this devpod: its task directories
                                        (size, whether each can go: merged, pushed, or what holds
                                        it), its own clones; --all (or no plan): every plan here
                                        and the shared clones
  atf disk remove <task>… [--open] | --can-go [--yes]
                                        remove finished tasks' directories (without --yes: what
                                        it would do; --open: an open task's too, named). Their
                                        branches stay in the clones; changes not committed or a
                                        process working there keep one; ignored files that are
                                        not build output go to .atf/kept. Comes back with
                                        atf workspace <task>
  atf plan away [<plan>] [--yes]       put the plan away on this devpod (without --yes: what it
                                        would do): its task directories go (open tasks' too, only
                                        what can be rebuilt), a shared plan's documents too; read-
                                        only meanwhile (its log kept to look at); refused while
                                        something would be lost (changes not committed, not
                                        synced) or it runs
  atf plan leave [<plan>] [--to-nobody] [--yes]
                                        leave a shared plan (without --yes: what it would do):
                                        your open tasks and questions for you settled first
                                        (atf give, atf question for; --to-nobody: the rest),
                                        then left (others see it), synced, removed here;
                                        atf plan join brings you back
  atf plan continue <plan>              work on it again: a shared plan synced (what others did
                                        meanwhile, its documents); its open tasks' directories
                                        made again, on their branches
  atf plan share [--to postgres|dir:<path>]  share this plan with your team ([team] in your
                                        config): its log is the shared plan's beginning
  atf plan join <id> [--dir <folder>] [--from postgres|dir:<path>] [--again]
                                        take part in a shared plan: where it lives here is
                                        yours (default: a new project in your projects folder);
                                        --again: your copy here put aside, joined anew (after
                                        its person shared it again)
  atf plan share --again [--yes]        the team's copy of this plan incomplete (shared after
                                        a backup, before ATF fixed that): removed there and
                                        the whole plan pushed again; first what it found
  atf plan invite [<email> [-m "…"] | --withdraw <email>]
                                        ask someone to join this shared plan (by their email;
                                        nothing is sent: their atf-web and atf invites show
                                        it); without an email: who is invited, who joined
  atf invites [--from postgres|dir:<path>]
                                        the shared plans you are invited to, not joined yet
  atf plan sync                         a shared plan, now: push what is pending, fetch what is
                                        new (the sync process does it all along)
  atf sync                              the sync process in the foreground (atf-web and
                                        atf-sessions run it): pushes what is written here at once,
                                        writes in what others push
  atf team check                        the team's Postgres ([team] in your config): the token,
                                        the connection, who you are there, LISTEN/NOTIFY, and
                                        how what you share is checked for secrets (gitleaks)
  atf team setup                        the SQL to run once per team (tables, atf_push)
  atf backup [status] | on | off | passphrase
                                        back up your private plans (opt-in): encrypted here
                                        with your passphrase, to the team's database; no reset
  atf backup restore [<plan> | --all] [--dir <folder>]
                                        your backed-up plans (on a new devpod: your passphrase
                                        first); one or all brought back as private plans
  atf backup now [<plan>] | off <plan> | on <plan>
                                        back up now (the sync process does it all along); a
                                        plan left out, or taken in again
  atf conflict list [--all] | show <C> | resolve <C> [-m "…"]
                                        what two people changed at once while out of sync: both
                                        kept, shown to both; whoever checks it settles it
  atf plan scratch [--path | --clear]   the plan's scratch folder: temporary artifacts, not plan
                                        documents, not recorded, never shared; kept until cleared
  atf plan docs [--path]               the plan's documents folder: whatever is written there
                                        (any format, subfolders) is a plan document; with its
                                        documents (--path: the folder only) and, in a shared
                                        plan, what is held back as a possible secret
  atf plan docs --share-anyway <file>   held back, and no secret: shared as it is now
  atf plan show [id]                    plan overview: structure, ownership, decisions, artifacts
  atf plan new <title> ... [--coordinator NAME]   (default: you become its coordinator)
  atf plan new <title> ... [--harness KIND] [--coordinator-model M] …   as for plan update
  atf plan update [--title T] [--goal G] [--desc D] [--doc PATH]... [--resume fresh|auto|resume]
                  [--task-dirs on|off]       a directory per task implemented (new plans: on)
                  [--parent-review on|off]   parents with criteria are reviewed when their
                                        subtasks are done (new plans: on; older plans: off)
                  [--coordinator NAME]    (--doc replaces the list; --doc - clears it)
                  [--harness KIND]        the agent kind that runs this plan's coordinator and
                                        agents (pi, copilot, claude, codex, opencode), whoever
                                        starts them; --harness - clears it (the launcher's default)
                  [--coordinator-model M] [--coordinator-thinking L]   for that harness only
                  [--agent-model M] [--agent-thinking L]               (- clears one); else the
                                        launcher's config [sessions.<kind>] (herdr: [<kind>])
  atf plan checkpoint "<where the plan stands, what you wait for, what is next>"
                                        (coordinator) handoff to the next coordinator session
  atf plan ask "<question>" [--instead Q3]
                                        (coordinator) a question for your person (Q4: theirs
                                        alone); answered, or by their next plan note; no
                                        longer needed: atf question drop; asking again:
                                        --instead the old one (dropped, replaced)
  atf plan reply "<answer or result>"   (coordinator) your answer to the human, in a sentence or
                                        two: for their information, shown with the plan until
                                        they read it (a turn the human started that ends with
                                        a result; a question: atf plan ask / atf block)
  atf plan note "<text>" [--kind K] [--for human]   a plan-level note
  atf plan session <ref> [--kind K]     record the coordinator's session (launchers)
  atf whoami                            who ATF thinks you are: identity, role and why, plan
  atf plan status <${PLAN_STATUSES.join('|')}> [-m msg] [--relay "<the human's words>"]  (closing: the human's decision)

Tasks (coordinator)
  atf add <title> [--desc D] [--accept A]... [--dep T1]... [--parent T1]
                  [--label L]... [--priority N] [--assign WHO] [--resume fresh|auto|resume]
                  [--agent NAME]   agent definition to run the task with (e.g. reviewer)
                  [--model NAME] [--thinking L]  a model from the harness's menu (atf models)
                                   and a thinking level for it (- clears one)
                  [--from T3]      follow-up of T3 (scope found in review); placed under T3's
                                   parent; copies nothing else from T3 (not its assignee,
                                   --agent, --review, labels): pass what it needs
                  [--review]       must go to review before done (--review=false clears it)
                  [--reviewer human]  who must review it (default: the coordinator; implies --review)
                  [--team]         the team's, not part of anyone's work (docs/team-plans.md):
                                   for a person (--assign), or nobody's until someone takes it
                                   up; never dispatched or picked by \`atf next\` while nobody's
                  [--for PERSON]   a shared plan: the person who holds it (only their
                                   coordinator handles it; default: whoever's adds it)
                  [--link rel:ID]...  links to tasks or questions: ${LINK_RELS.join(', ')}
                                   (e.g. --link raised-by:T7); on edit they replace the
                                   links, --link - clears them
  atf edit <task> [same flags as add; --dep/--accept/--label replace lists]
  atf assign <task> <who|->            assign / unassign. Assigning a parent task hands the
                                        whole subtree (work package) to that agent
  atf give <task> <person|nobody>       a shared plan: who holds the task (only their
                                        coordinator starts, reviews, approves or ends it).
                                        A coordinator gives only what its person holds
  atf take <task> [--relay "<their words>"]
                                        you hold it now (taken from someone: they are told),
                                        with its parts nobody holds (others' stay theirs;
                                        giving it gives them too).
                                        A coordinator: only when its person told it to
                                        (--relay, required), and only a nobody's task

Tasks (worker)
  atf next [--package] [-m msg]         start next ready task: assigned to you, then inside your
                                        work packages, then unowned (--package: never unowned)
  atf start <task> [-m msg] [--early]   -> in_progress (claims it if unassigned); --early:
                                        before its dependencies are done (do what you can,
                                        then block --on them)
  atf progress <task> <msg> [--pct N]   heartbeat / milestone
  atf steps <task> [--add] "<step>" …   the parts of the task's work (e.g. one per service
                                        to deploy); its percent follows them; --add: more
                                        steps after the ones there (work found on the way)
  atf step <task> <n|title> [done|start|skip] [-m note]   check a step off
  atf note <task> <msg> [--kind ${NOTE_KINDS.join('|')}]
  atf artifact <task> <ref> [--kind ${ARTIFACT_KINDS.join('|')}] [--desc D]
  atf artifact <task> <file> --live [--kind log|maven|tests|pipeline] [--cwd DIR]
                                        a file you watch (background build, server log):
                                        the board shows it while the task runs (--cwd: where
                                        a maven build runs, for its test reports)
  atf diff [task] [--file F] [--patch | --open [--tool T]]
                                        files a task changed (a parent: its subtree; none:
                                        the plan) with line counts; --patch the combined
                                        diff, --open it in your diff viewer (SPEC §15)
  atf note <task> "<done / left / how to verify>" --kind checkpoint
                                        where the work stands (write one before you block or stop)
  atf session <task> <ref> [--kind K] [--for WHO]
                                        record an agent session reference (for resuming)
  atf resume-info <task> [--for WHO]    resume or fresh? (used by launchers)
  atf agents [--kind K]                 agent definitions the plan's harness offers (Copilot:
                                        .github/agents, ~/.copilot/agents; Claude Code: .claude/agents;
                                        opencode: .opencode/agent; pi: .pi/agents): for --agent
  atf models [--kind K]                 the models the human offers for the plan's harness
                                        ([sessions.<kind>.models]): for --model
  atf spawn <task> [--name N] [--kind K] [--agent A] [--model M] [--thinking L]
                   [--early] [--fresh|--resume]
                                        coordinator: start a new agent for the task in its own
                                        session (herdr pane, or ATF's sessions); it is assigned
                                        the task and given its prompt
  atf coordinate [plan] [--focus T3] [--fresh] [--kind K]
                                        start the plan's coordinator (resumes its session;
                                        --fresh: a new one, after a checkpoint handoff).
                                        --focus: a coordinator of its own for that task, its
                                        implementation plan (one per task, as per plan)
  atf dispatch <task> [--name N] [--early]  coordinator: assign it and print the prompt for a
                                        subagent of your own harness (it adds --as N to atf commands)
  atf block <task> -m <reason> [--on T8,T9]
                                        needs a decision: a question for the coordinator (write
                                        a checkpoint first, then end). --on: blocked on other
                                        tasks; the coordinator restarts it when they are done
  atf block <task> -m <reason> --on Q4  waits on a plan question; can go on once
                                        it is answered (or dropped)
  atf block <task> --for human -m "<question>" [--recommend "<your view>"]
                                        (coordinator) escalate a question (or a failed task) to
                                        the human; their answer comes back to you
  atf done <task> -m <summary>          criteria met and verified by you (the normal ending)
  atf review <task> -m <summary>        someone must check it first: required for --review
                                        tasks; else for unverifiable criteria, deviations,
                                        risky changes, proposals
  atf fail <task> -m <reason>
  atf feedback approve|change|note <task> ["text"] [--file F --line N]
                                        draft review feedback (nothing is sent yet)
  atf feedback [list] | drop [task] | submit
                                        submit applies all drafts in one write: approvals,
                                        tasks sent back with all their points, notes
  atf review <task> -m "what to check" --by human
                                        ask a specific reviewer (e.g. the human) instead
                                        of the coordinator
  atf changes <task> -m "1. … 2. …" [--fresh]
                                        (coordinator) a new attempt with instructions: a
                                        task in review or done sent back, or one that
                                        failed, is blocked or went the wrong way; then
                                        start an agent for it.
                                        As the human: a change request for the coordinator
  atf cancel | reopen | release <task> [-m msg]

Plan questions (the team's, docs/team-plans.md; each answered on its own)
  atf question ask "<question>" [--for WHO] [--link raised-by:T7]... [--instead Q3]
                                        a question for the team: for a person, or nobody's
                                        until someone takes it up (Q1, Q2, …). Promoting a
                                        task's question: ask it here, linked raised-by the task
  atf question answer <Q> "<answer>" [--relay "<their words>"]
  atf question for <Q> <who|->          who it is for (-: nobody's)
  atf question link <Q> --link rel:ID...  replaces its links (--link -: none)
  atf question drop <Q> -m "<why>" | reopen <Q> [-m "<why>"]
  atf question list [--all] | show <Q>  (atf brief Q2 too)

Relaying the human's decisions (coordinator; the human said it in your chat)
  atf note <task> --relay "<their words>"        an answer / decision, verbatim
  atf done <task> --relay "<their words>"        their approval (also of a review for the human)
  atf changes <task> --relay "<their words>" -m "1. …"   their change request, your instructions
  atf plan note --relay "<their words>"           on the plan (answers a plan question)
  atf plan status completed --relay "<their words>" -m "<summary>"   they agreed to close the plan

Permissions (an agent's harness asks whether it may run something; [approvals] route)
  atf permission                        the open requests: for you (route coordinator) and the human's
  atf permission allow <id> [--session] it may run it (--session: what it asks, e.g. npm
                                        commands, for the rest of its session)
  atf permission deny <id> -m "<why>"   it may not
  atf permission human <id> [-m "<note>"]   not yours to decide: the human answers it

Viewing
  atf status [--watch]                  board summary (--watch: live-updating)
  atf list [--status S] [--ready] [--mine] [--assignee WHO] [--team]   (--mine includes your packages)
  atf show <task>
  atf usage [<task>]                    what the model calls used: per task; a task per step, with its
                                        timeline (step events, usage entries: which step each went to)
  atf log [-n N] [--follow]
  atf plans [--all] [--closed]          active plans in this project / all known projects
  atf inbox [--all] [--for human]       what needs a decision, and for whom (human / coordinator)
  atf live <task> [--watch] [--run F] [--all]
                                        what the task's agent runs: Maven test progress, outputs
                                        (--all: also runs replaced by newer ones)
  atf live-kinds                        live kinds: built-in and from plugins (~/.config/atf/live)
  atf live-try <kind|plugin.mjs> <output-file> [--cmd C] [--cwd D] [--exit N] [--active]
                                        try a kind on a saved output: match, refresh, summary,
                                        view, open (writing plugins: docs/live-plugins.md)
  atf brief <task>|plan                 what the human needs to act on a request: the question
                                        (who asked, the recommendation) or the review (submission,
                                        acceptance, changed files)
  atf projects [add [dir]]              known projects (registered on init / plan creation)
  atf config [migrate | init [user|plugin|project]]
                                        the config files in use (project .atf/config.toml, your
                                        ~/.config/atf/config.toml, the herdr plugin's) and errors
                                        in them; init writes one with every option commented out
                                        (default: yours); migrate converts old config.json files
  atf skill [status|install|uninstall]  link the agent skill into ~/.agents/skills (and
                                        ~/.claude/skills) so agents discover it automatically
  atf wait [--timeout MS] [--since SEQ] (coordinator) block until something needs you: tasks to
                                        dispatch or restart, reviews, questions, finished or failed
                                        tasks, the human's input. Reports everything since your last
                                        wait (per-actor cursor), so nothing between waits is missed.
                                        Subagents do not wait: they finish and end.
                                        With $ATF_WAKE set (a harness wakes the agent, e.g. the
                                        pi extension), it does not block: it reports what needs
                                        you now, else tells you to end your turn.
  atf wait --new                        (harness only: the pi, Copilot and opencode extensions
                                        run it for an idle coordinator) block until something
                                        not reported yet needs the actor. Never run it yourself:
                                        when atf wait says to end your turn, end it
  atf wait --task T1,T2 [--status S,..] wait for specific tasks to reach a status
  atf validate

Global flags
  --plan ID     plan to act on      (default: $ATF_PLAN, then .atf/current)
  --as WHO      actor id            (default: $ATF_ACTOR, then $USER); a subagent in its
                coordinator's shell (atf dispatch) adds it to every command
  --role R      actor role          (default: $ATF_ROLE, e.g. coordinator|subagent)
  --json        machine-readable output
  --force       bypass transition/ownership checks
  --allow-secret  a shared plan: write it though it looks like a secret (it is none)

Text from stdin
  -m -, --relay -, --desc -, --goal -, --recommend -, or - as the text (atf plan ask -,
  atf note T3 -, atf question answer Q2 -): the text read from stdin: several
                lines of Markdown, nothing expanded by the shell:
                  atf done T3 -m - <<'EOF'
                  Login uses cookies now; tests pass.

                  - \`src/auth.mjs\`: the session cookie
                  EOF
`;

// ---------- args ----------
const BOOL = new Set(['add', 'again', 'json', 'yes', 'can-go', 'to-nobody', 'force', 'follow', 'ready', 'mine', 'help', 'all', 'watch', 'package', 'closed', 'fresh', 'early', 'review', 'new', 'live', 'active', 'no-refresh', 'open', 'patch', 'session', 'team', 'path', 'clear', 'allow-secret']);
const MULTI = new Set(['accept', 'dep', 'label', 'doc', 'link', 'repo']);
const SHORT = { m: 'message', n: 'limit', h: 'help', j: 'json' };

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    let key = null;
    let val;
    if (a.startsWith('--')) {
      key = a.slice(2);
      const eq = key.indexOf('=');
      if (eq >= 0) [key, val] = [key.slice(0, eq), key.slice(eq + 1)];
    } else if (/^-[a-z]$/i.test(a)) {
      key = SHORT[a[1]] || a[1];
    } else {
      pos.push(a);
      continue;
    }
    if (BOOL.has(key)) {
      flags[key] = val === undefined ? true : val !== 'false';
      continue;
    }
    if (val === undefined) {
      if (i + 1 >= argv.length) die(`flag --${key} needs a value`);
      val = argv[++i];
    }
    if (MULTI.has(key)) (flags[key] ??= []).push(val);
    else flags[key] = val;
  }
  return { pos, flags };
}
/**
 * A text flag given as `-` (-m -, --relay -, --desc -, --goal -, --recommend -) is read from
 * stdin: several lines of Markdown passed through a quoted heredoc (<<'EOF'), with nothing
 * expanded by the shell (backticks, $). One flag only: stdin is read once.
 */
const STDIN_FLAGS = ['message', 'relay', 'desc', 'goal', 'recommend'];
let stdinTaken = null; // what read stdin already: it is read once
const STDIN_READER = `let got = false; const b = [];
process.stdin.on('data', (d) => ((got = true), b.push(d)));
process.stdin.on('end', () => process.stdout.write(Buffer.concat(b), () => process.exit(0)));
process.stdin.on('error', () => process.exit(4));
setTimeout(() => got || process.exit(3), 2000);`;
function readStdin(what) {
  if (stdinTaken) die(`${what} and ${stdinTaken} both read stdin (-): only one can`);
  stdinTaken = what;
  // nothing piped in: refused, never taken as the text "-"
  const how = `${what} reads the text from stdin, in the same command: a quoted heredoc (atf plan ask - <<'EOF', the text, EOF); or give the text itself`;
  if (process.stdin.isTTY) die(`nothing came on stdin: ${how}`);
  // read by a child with a time limit: a harness (pi, opencode, Copilot, …) may hand its
  // commands a stdin that stays open with nothing in it; a plain read would wait forever.
  // Nothing within 2 s: refused; once text comes, until its end (30 s at most).
  const r = spawnSync(process.execPath, ['-e', STDIN_READER], { stdio: ['inherit', 'pipe', 'ignore'], timeout: 30000, maxBuffer: 16 << 20 });
  if (r.status === 3) die(`nothing came on stdin within 2 seconds: ${how}`);
  if (r.status !== 0) die(`${what}: stdin could not be read${r.error ? ` (${r.error.code ?? r.error.message})` : ''}`);
  const text = r.stdout.toString('utf8').replace(/\s+$/, '');
  if (!text.trim()) die(`nothing came on stdin: ${how}`);
  return text;
}
function fromStdin(flags) {
  const keys = STDIN_FLAGS.filter((k) => flags[k] === '-');
  if (keys.length > 1) die(`only one flag can be read from stdin (-): ${keys.map((k) => `--${k}`).join(', ')}`);
  if (keys.length) flags[keys[0]] = readStdin(`--${keys[0]} -`);
}
/** A message given as words (atf plan ask "<question>"): a lone `-` reads it from stdin, as `-m -` does. */
const textArg = (words) => (words.length === 1 && words[0] === '-' ? readStdin('the text -') : words.join(' '));

// ---------- output helpers ----------
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2), bold = c(1), inverse = c(7), red = c(31), green = c(32), yellow = c(33), blue = c(34), magenta = c(35), cyan = c(36);
const STATUS_STYLE = {
  todo: [dim, '○'],
  in_progress: [blue, '◐'],
  blocked: [red, '⊘'],
  review: [magenta, '◎'],
  done: [green, '●'],
  failed: [red, '✗'],
  cancelled: [dim, '–'],
};
const badge = (s) => {
  const [f, g] = STATUS_STYLE[s] || [String, '?'];
  return f(`${g} ${s}`);
};

class AtfError extends Error {}
// Throw (never exit) so locks held by transact() are always released.
function die(msg) {
  throw new AtfError(msg);
}
function report(msg) {
  if (FLAGS?.json) process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
  else process.stderr.write(`atf: ${msg}\n`);
  process.exit(1);
}
/** Bytes as people say them: 1.4 GB, 320 MB, 12 KB. */
const humanSize = (n) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${Math.round(n / (1 << 20))} MB` : `${Math.max(n ? 1 : 0, Math.round(n / 1024))} KB`);
function out(json, human) {
  if (FLAGS.json) process.stdout.write(JSON.stringify(json, null, 2) + '\n');
  else if (human !== undefined) process.stdout.write(human + (human.endsWith('\n') ? '' : '\n'));
}
const ago = (ts) => {
  if (!ts) return '';
  const s = Math.round((Date.now() - Date.parse(ts)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

// ---------- context ----------
/** Roots in scope: all known projects with --all, else the current one. */
function scopeRoots() {
  if (FLAGS.all) {
    const cur = findRoot();
    const roots = knownRoots();
    if (cur && !roots.includes(cur)) roots.unshift(cur);
    return roots;
  }
  const r = findRoot();
  if (!r) die('no .atf directory found (use --all for all known projects)');
  return [r];
}

let FLAGS;
// ---------- people (docs/team-plans.md) ----------
let ROOT = null; // the project ctx() found: who "you" are is asked there (git config)
let VIEW = null; // the plan being shown: whether agents carry their person
const meHere = () => currentPerson(ROOT ?? process.cwd());

/**
 * A secret asked for (a passphrase): typed without echo on a terminal; else the next line of
 * stdin (piped, the tests).
 */
let stdinLines = null;
async function askSecret(question) {
  if (!process.stdin.isTTY) {
    if (!stdinLines) {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      stdinLines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
    }
    if (!stdinLines.length || (stdinLines.length === 1 && stdinLines[0] === '')) throw new Error('no passphrase given (stdin ended)');
    return stdinLines.shift();
  }
  process.stderr.write(question);
  return new Promise((res, rej) => {
    const s = process.stdin;
    s.setRawMode(true);
    s.resume();
    let got = '';
    const done = (f) => (s.setRawMode(false), s.pause(), s.off('data', on), process.stderr.write('\n'), f());
    const on = (b) => {
      for (const ch of b.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(() => res(got));
        if (ch === '\u0003') return done(() => rej(new Error('cancelled')));
        if (ch === '\u007f' || ch === '\b') got = got.slice(0, -1);
        else got += ch;
      }
    };
    s.on('data', on);
  });
}
const view = (state) => (state && (VIEW = state), state);
/**
 * An actor or person as shown: a person by email as their short name (greg), an agent
 * with its person (greg/w1) once the plan has another person than you in it (or is not
 * yours), else as written.
 */
function shown(id, person = null) {
  if (!id) return id ?? '?';
  if (String(id).includes('@')) return personName(id, meHere(), undefined, VIEW?.names ?? {});
  person ??= VIEW?.actors?.[id]?.person ?? null;
  if (!person || !VIEW || !showPersons(VIEW, meHere())) return id;
  const n = personName(person, meHere(), undefined, VIEW?.names ?? {});
  return id === HUMAN ? n : `${n}/${id}`;
}

function ctx({ needPlan = true } = {}) {
  const root = findRoot();
  if (!root) die('no .atf directory found (run `atf init`, or set ATF_DIR)');
  ROOT = root;
  const planId = FLAGS.plan || getCurrentPlan(root);
  if (needPlan) {
    if (!planId) die('no current plan (use --plan, $ATF_PLAN, or `atf plan new`)');
    if (!fs.existsSync(eventsPath(root, planId)) && !isShared(root, planId)) die(`plan not found: ${planId}`); // (a shared plan not fetched yet: atf plan sync)
  }
  const actor = resolveActor({ id: FLAGS.as, role: FLAGS.role });
  if (actor.id === HUMAN && !FLAGS.role) actor.role = 'human'; // whatever $ATF_ROLE the shell has
  // $ATF_ROLE belongs to $ATF_ACTOR: `--as <other>` (a subagent in the coordinator's shell,
  // atf dispatch) does not inherit it
  const envRole = process.env.ATF_ROLE && (!FLAGS.as || FLAGS.as === process.env.ATF_ACTOR) ? process.env.ATF_ROLE : null;
  // No explicit role (--role / $ATF_ROLE): infer it from the plan, so a coordinator that
  // was started by hand (no ATF env) is still treated as the coordinator.
  actor.role_source = FLAGS.role ? '--role' : envRole ? '$ATF_ROLE' : null;
  if (!actor.role_source) {
    if (planId && fs.existsSync(eventsPath(root, planId))) {
      const r = inferRole(loadPlan(root, planId), actor.id);
      actor.role = r.role;
      actor.role_source = r.source;
    } else actor.role_source = 'default';
  }
  const { role_source, ...written } = actor; // role_source is for whoami only, not stored
  return { root, planId, actor: written, roleSource: role_source };
}

/** The current plan's state, if there is one. */
function currentPlanState(root) {
  const planId = root && (FLAGS.plan || getCurrentPlan(root));
  return planId && fs.existsSync(eventsPath(root, planId)) ? loadPlan(root, planId) : null;
}

/**
 * The harness that runs plan `s`'s agents and its launcher's settings: --kind, else the
 * plan's harness, else the launcher's default (herdr's plugin config inside herdr, else the
 * session daemon's [sessions]). -> {kind, cfg, why}
 */
function harnessHere(s) {
  const own = (backendName(process.env) === 'herdr' ? readConfigFile(pluginConfigDir()).data : readConfigFile(userConfigDir()).data?.sessions) || {};
  const cfg = launcherConfig({ config: () => own }, findRoot()); // the project's [harness] over it
  const kind = FLAGS.kind || s?.harness?.kind || process.env.ATF_AGENT_KIND || cfg.agent_kind || 'pi';
  return { kind, cfg, why: FLAGS.kind ? '' : s?.harness?.kind ? ' (the plan’s harness)' : ' (the default)' };
}

/** Refuse writes that would create a dependency cycle (it would deadlock the tasks in it). */
function rejectCycles(st, evs) {
  if (FLAGS.force) return;
  const tasks = { ...st.tasks };
  const order = [...st.order];
  for (const e of evs) {
    if (!e.task || !e.data?.deps) continue;
    if (!tasks[e.task]) order.push(e.task);
    tasks[e.task] = { ...(tasks[e.task] || {}), deps: e.data.deps };
  }
  const cyc = findCycles({ tasks, order });
  if (cyc.length) die(`dependency cycle ${cyc[0].join(' → ')}: the tasks in it would wait on each other forever (use --force)`);
}

const needsReview = (t) => !!(t.review || (t.reviewer && t.reviewer !== 'coordinator'));

function requireTask(state, id) {
  if (!id) die('task id required');
  const t = state.tasks[id] || state.tasks[id.toUpperCase()] || state.tasks['T' + id];
  if (!t) die(`unknown task: ${id}`);
  return t;
}

function nextTaskId(state, parent = null) {
  // outline ids (new plans): a subtask is numbered under its parent, T6 → T6.1, T6.2, …
  if (state.outline_ids && parent) {
    const prefix = parent + '.';
    const re = { exec: (id) => (id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)) ? [id, id.slice(prefix.length)] : null) };
    let k = 0;
    for (const id of state.order) {
      const m = re.exec(id);
      if (m) k = Math.max(k, +m[1]);
    }
    return `${parent}.${k + 1}`;
  }
  let n = 0;
  for (const id of state.order) {
    const m = /^T(\d+)$/.exec(id);
    if (m) n = Math.max(n, +m[1]);
  }
  return `T${n + 1}`;
}

/** An id as written by a person ("6.2", "t6") → the task's id, if there is one. */
const canonId = (state, x) => (x && !state.tasks[x] ? [String(x).toUpperCase(), 'T' + x].find((y) => state.tasks[y]) ?? x : x);
/** A task or a plan question (q4 → Q4). */
const canonItem = (state, x) => (x && /^q\d+$/i.test(String(x)) ? String(x).toUpperCase() : canonId(state, x));
/** --instead Q3 (asking again): drops Q3, replaced by the new question `id`. */
function insteadOf(state, id) {
  if (FLAGS.instead === undefined) return [];
  const q = state.fquestions[canonItem(state, String(FLAGS.instead))] ?? die(`--instead: unknown question ${FLAGS.instead}`);
  if (q.status !== 'open') die(`--instead: ${q.id} is already ${q.status}`);
  return [{ type: 'question.dropped', data: { id: q.id, message: `asked again as ${id}`, replaced_by: id } }];
}
/**
 * --link rel:ID ... (LINK_RELS; ID a task or a question): [{rel, to}]. `--link -` clears
 * them. `self`: the item being written (it links to nothing of its own).
 */
function linksFromFlags(state, self = null) {
  if (FLAGS.link === undefined) return undefined;
  if (FLAGS.link.length === 1 && FLAGS.link[0] === '-') return [];
  return FLAGS.link.flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = x.match(/^([a-z-]+):(.+)$/);
    if (!m || !LINK_RELS.includes(m[1])) die(`--link ${x}: give rel:ID, rel one of ${LINK_RELS.join(', ')} (e.g. --link raised-by:T7)`);
    const to = canonItem(state, m[2].trim());
    if (!state.tasks[to] && !state.fquestions[to]) die(`--link ${x}: no task or question ${to}`);
    if (to === self) die(`--link ${x}: an item does not link to itself`);
    return { rel: m[1], to };
  });
}

function taskFieldsFromFlags(f, state, selfId) {
  f = { ...f };
  if (f.parent) f.parent = canonId(state, f.parent);
  if (f.from) f.from = canonId(state, f.from);
  if (f.dep) f.dep = f.dep.flatMap((x) => String(x).split(',')).map((x) => canonId(state, x.trim()));
  const d = {};
  if (f.title !== undefined) d.title = f.title;
  if (f.desc !== undefined) d.description = f.desc;
  if (f.accept) d.acceptance = f.accept;
  if (f.label) d.labels = f.label.flatMap((l) => l.split(',')).map((s) => s.trim()).filter(Boolean);
  if (f.agent !== undefined) d.agent = f.agent === '-' || f.agent === '' ? null : f.agent;
  // a model from the harness's menu (atf models), checked against the menu of the harness here
  for (const k of ['model', 'thinking']) if (f[k] !== undefined) d[k] = f[k] === '-' || f[k] === '' || f[k] === true ? null : String(f[k]);
  if (d.model || d.thinking) {
    const { kind, cfg } = harnessHere(state);
    try {
      menuChoice(cfg, kind, d.model, d.thinking);
    } catch (e) {
      die(`--${d.model ? 'model' : 'thinking'}: ${e.message}`);
    }
  }
  if (f.reviewer !== undefined) d.reviewer = f.reviewer === '-' || f.reviewer === '' ? null : f.reviewer;
  if (f.review !== undefined) d.review = !!f.review;
  // the team's (docs/team-plans.md), not part of anyone's work: --team=false takes it back
  if (f.team !== undefined) d.team = !!f.team;
  const links = linksFromFlags(state, selfId);
  if (links) d.links = links;
  if (f.from !== undefined) {
    if (!state.tasks[f.from]) die(`unknown task in --from: ${f.from}`);
    d.origin = f.from;
    // a follow-up lands where its origin lives (same work package) unless placed explicitly
    if (f.parent === undefined && state.tasks[f.from].parent) d.parent = state.tasks[f.from].parent;
  }
  if (f.resume !== undefined) {
    if (!RESUME_POLICIES.includes(f.resume)) die(`--resume must be one of ${RESUME_POLICIES.join(', ')}`);
    d.resume = f.resume;
  }
  if (f.priority !== undefined) {
    d.priority = Number(f.priority);
    if (!Number.isFinite(d.priority)) die('--priority must be a number');
  }
  if (f.dep) {
    d.deps = f.dep.flatMap((x) => x.split(',')).map((s) => s.trim()).filter(Boolean);
    for (const dep of d.deps) {
      if (!state.tasks[dep]) die(`unknown dependency: ${dep}`);
      if (dep === selfId) die('task cannot depend on itself');
    }
  }
  if (f.parent !== undefined) {
    if (f.parent && !state.tasks[f.parent]) die(`unknown parent: ${f.parent}`);
    for (let p = f.parent; p; p = state.tasks[p]?.parent)
      if (p === selfId) die('parent would create a cycle');
    d.parent = f.parent || null;
  }
  return d;
}

// ---------- rendering ----------
/** Tree prefix with connectors: "│  ├─ ". `lastFlags[i]` = ancestor i is the last child. */
function treeRows(state) {
  const rows = [];
  const visit = (id, prefix, isLast, depth) => {
    rows.push({ id, prefix: depth ? prefix + (isLast ? '└─ ' : '├─ ') : '' });
    const kids = state.tasks[id].children;
    kids.forEach((c, i) => visit(c, depth ? prefix + (isLast ? '   ' : '│  ') : '', i === kids.length - 1, depth + 1));
  };
  const roots = state.order.filter((id) => !state.tasks[id].parent || !state.tasks[state.tasks[id].parent]);
  roots.forEach((id, i) => visit(id, '', i === roots.length - 1, 0));
  return rows;
}
function treeOrder(state) {
  return treeRows(state).map((r) => r.id);
}
function ownerLabel(t) {
  if (t.assignee) return cyan(`@${shown(t.assignee)}`);
  if (t.owner) return dim(cyan(`@${shown(t.owner)}`)); // inherited from the work package
  return '';
}
function renderTaskLine(t, state, prefix = '') {
  const st = t.rollup_status ?? t.status;
  const bits = [];
  if (t.children.length) {
    const leaves = t.children.length;
    const done = t.children.filter((c) => (state.tasks[c].rollup_status ?? state.tasks[c].status) === 'done').length;
    bits.push(dim(`[${done}/${leaves}${t.rollup_percent != null ? ` · ${t.rollup_percent}%` : ''}]`));
  }
  if (t.team) bits.push(yellow(t.owner ? 'team' : "team · nobody's yet"));
  const who = ownerLabel(t);
  if (who) bits.push(t.children.length && t.assignee ? `${who}${dim(' (package)')}` : who);
  if (t.status === 'in_progress' && t.percent != null) bits.push(yellow(`${t.percent}%`));
  if (t.changes_requested) bits.push(magenta(`↺ attempt ${t.attempts?.length ?? t.feedback.length + 1}`));
  else if ((t.attempts?.length ?? 1) > 1) bits.push(dim(`attempt ${t.attempts.length}`));
  else if (t.ready) bits.push(green('ready'));
  if (t.status === 'todo' && t.waiting_on.length) bits.push(dim(`waits on ${t.waiting_on.map((d) => (t.waiting_via?.[d] ? `${d} (via ${t.waiting_via[d]})` : d)).join(',')}`));
  if (t.status === 'blocked' && t.blocked_on.length) bits.push(t.can_resume ? green(`can resume (${t.blocked_on.join(',')} ${t.blocked_on.some(isQuestionId) ? 'settled' : 'done'})`) : dim(`blocked on ${t.blocked_on.join(',')}`));
  return `${dim(prefix)}${bold(t.id)} ${badge(st)}  ${t.children.length ? bold(t.title) : t.title}  ${bits.join(' ')}`;
}
function breadcrumb(t, state) {
  return t.path.map((id) => `${id} ${state.tasks[id].title}`).join(' › ');
}
function renderStatus(state, focus = null) {
  view(state);
  const ft = focus && state.tasks[focus];
  if (ft) return renderFocusStatus(state, ft);
  const pct = Math.round(state.progress * 100);
  const width = 24;
  const fill = Math.round((pct / 100) * width);
  const bar = green('█'.repeat(fill)) + dim('░'.repeat(width - fill));
  const counts = TASK_STATUSES.filter((s) => state.counts[s]).map((s) => `${s} ${state.counts[s]}`).join(' · ');
  const lines = [
    `${bold(state.title)} ${dim(`[${state.id}]`)} ${state.status !== 'active' ? yellow(state.status) : ''}`,
    state.goal ? dim(`goal: ${state.goal}`) : null,
    `${bar} ${pct}%  ${dim(counts || 'no tasks')}`,
    '',
    ...treeRows(state).map((r) => renderTaskLine(state.tasks[r.id], state, r.prefix)),
  ].filter((l) => l !== null);
  lines.push(...planLines(state));
  const attention = state.order
    .map((id) => state.tasks[id])
    // a task blocked --on other tasks just waits for them: not a matter for anyone
    .filter((t) => (t.status === 'blocked' && !t.blocked_on.length && !t.answered) || t.status === 'review' || t.human_input?.length);
  if (attention.length || state.questions?.length || state.human_input?.length) {
    lines.push('', bold('needs attention:'));
    for (const q of state.questions ?? []) lines.push(`  ${bold('plan')} ${red('question')}${magenta(' for human')} ${q.message}`);
    for (const n of state.human_input ?? []) lines.push(`  ${bold('plan')} ${magenta('human input')}${dim(' for coordinator')} ${n.message}`);
    for (const t of attention) {
      if (t.status === 'review' || (t.status === 'blocked' && !t.blocked_on.length && !t.answered)) {
        const who = t.status === 'review' ? (t.reviewer && t.reviewer !== 'coordinator' ? t.reviewer : 'coordinator') : t.blocked_for ?? 'coordinator';
        lines.push(`  ${t.id} ${badge(t.status)}${who === 'coordinator' ? dim(' for coordinator') : magenta(` for ${who}`)} ${t.last_message || ''}`);
      }
      if (t.human_input?.length) lines.push(`  ${t.id} ${magenta('human input')}${dim(' for coordinator')} ${t.human_input.map((n) => n.message).join(' | ')}`);
    }
  }
  const actors = Object.values(state.actors).filter((a) => a.owned.some((id) => !TERMINAL.has(state.tasks[id].status)));
  if (actors.length) {
    lines.push('', bold('agents:'));
    for (const a of actors) lines.push(renderActorLine(a, state));
  }
  return lines.join('\n');
}
/**
 * A coordinator's focus (docs/team-plans.md): its task as its implementation plan, the
 * task's subtree and what needs attention in it, then the rest of the plan in a line (--all: it all).
 */
function renderFocusStatus(state, ft) {
  const ids = new Set(state.order.filter((id) => inFocus(state, id, ft.id)));
  const leaves = [...ids].filter((id) => !state.tasks[id].children.length);
  const done = leaves.filter((id) => state.tasks[id].status === 'done').length;
  const lines = [
    `${bold(`${ft.id} ${ft.title}`)} ${dim(`your focus, in plan "${state.title}" [${state.id}]`)} ${badge(ft.rollup_status ?? ft.status)}`,
    ft.description && ft.description !== ft.title ? dim(`goal: ${ft.description.split('\n')[0].slice(0, 200)}`) : null,
    ft.checkpoint?.message ? dim(`checkpoint: ${ft.checkpoint.message.split('\n')[0].slice(0, 200)}`) : null,
    ft.waiting_on?.length ? yellow(`waits on ${ft.waiting_on.join(', ')}: its parts start once ${ft.waiting_on.length === 1 ? 'it is' : 'they are'} done; shape it meanwhile`) : null,
    `${done} of ${leaves.length} done`,
    '',
    ...treeRows(state).filter((r) => ids.has(r.id)).map((r) => renderTaskLine(state.tasks[r.id], state, r.prefix)),
  ].filter((l) => l !== null);
  const attention = [...ids].map((id) => state.tasks[id]).filter((t) => (t.status === 'blocked' && !t.blocked_on.length && !t.answered) || t.status === 'review' || t.human_input?.length);
  const asked = (state.questions ?? []).filter((q) => q.question && state.fquestions[q.question]?.links?.some((l) => l.to === ft.id));
  if (attention.length || asked.length) {
    lines.push('', bold('needs attention:'));
    for (const q of asked) lines.push(`  ${bold(q.question)} ${red('question')}${magenta(' for your person')} ${q.message}`);
    for (const t of attention) lines.push(`  ${t.id} ${badge(t.status)} ${t.human_input?.length ? magenta(`human input: ${t.human_input.map((n) => n.message).join(' | ')}`) : t.last_message || ''}`);
  }
  const top = state.order.filter((id) => !state.tasks[id].parent);
  const open = (state.open_team_questions ?? []).length;
  lines.push('', dim(`the plan: ${top.length} top-level task${top.length === 1 ? '' : 's'}${open ? `, ${open} open question${open === 1 ? '' : 's'}` : ''} (atf status --all)`));
  return lines.join('\n');
}
/**
 * The plan level (docs/team-plans.md): its open questions (its tasks are in the tree,
 * marked `team`; atf list --team lists them).
 */
function planLines(state) {
  const qs = (state.open_questions ?? []).map((id) => state.fquestions[id]);
  if (!qs.length) return [];
  return ['', bold('open questions (plan level):'), ...qs.map((q) => '  ' + renderQuestionLine(q))];
}
function renderActorLine(a, state) {
  const owned = a.owned.map((id) => state.tasks[id]);
  const done = owned.filter((t) => t.status === 'done').length;
  const active = owned.filter((t) => !TERMINAL.has(t.status) && t.status !== 'todo').map((t) => `${t.id}(${t.status})`);
  const pk = a.packages.length ? ` packages ${a.packages.join(',')}` : '';
  return `  ${cyan(shown(a.id, a.person))} ${dim(a.role || '')}${pk} · ${done}/${owned.length} done${active.length ? ' · ' + active.join(' ') : ''} ${a.last_seen ? dim(`seen ${ago(a.last_seen)}`) : dim('not started')}`;
}
/**
 * The plan's harness after --harness / --coordinator-model / --coordinator-thinking /
 * --agent-model / --agent-thinking (docs/harness-settings-design.md), onto `cur`; '' or -
 * clears a value (--harness -: all of it). Null: no such flag given.
 */
function harnessFromFlags(cur = null) {
  const keys = ['harness', 'coordinator-model', 'coordinator-thinking', 'agent-model', 'agent-thinking'];
  if (!keys.some((k) => FLAGS[k] !== undefined)) return null;
  const clear = (v) => v === '-' || v === '' || v === true;
  if (FLAGS.harness !== undefined && clear(FLAGS.harness)) return {};
  const h = { kind: cur?.kind ?? null, coordinator: { ...(cur?.coordinator || {}) }, agent: { ...(cur?.agent || {}) } };
  if (FLAGS.harness !== undefined) {
    if (!/^[a-z][\w-]*$/.test(FLAGS.harness)) die(`--harness: an agent kind such as ${Object.keys(AGENT_KINDS).join(', ')}`);
    // another harness: the model settings were the old one's (model ids are a harness's own)
    if (h.kind && h.kind !== FLAGS.harness) (h.coordinator = {}), (h.agent = {});
    h.kind = FLAGS.harness;
  }
  for (const [flag, role, key] of [['coordinator-model', 'coordinator', 'model'], ['coordinator-thinking', 'coordinator', 'thinking'], ['agent-model', 'agent', 'model'], ['agent-thinking', 'agent', 'thinking']]) {
    if (FLAGS[flag] === undefined) continue;
    if (clear(FLAGS[flag])) delete h[role][key];
    else h[role][key] = String(FLAGS[flag]);
  }
  if ((Object.keys(h.coordinator).length || Object.keys(h.agent).length) && !h.kind) die('model and thinking settings belong to a harness: --harness <kind> (model ids are a harness\'s own)');
  const levels = AGENT_KINDS[h.kind]?.levels;
  for (const role of ['coordinator', 'agent']) if (levels && h[role].thinking && !levels.includes(h[role].thinking)) die(`--${role}-thinking: ${h.kind} takes ${levels.join(', ')}`);
  return h;
}
const harnessText = (h) =>
  !h?.kind
    ? ''
    : [h.kind, ...['coordinator', 'agent'].map((r) => (h[r] && Object.keys(h[r]).length ? `${r}: ${[h[r].model, h[r].thinking && `thinking ${h[r].thinking}`].filter(Boolean).join(', ')}` : null))].filter(Boolean).join(' · ');

/** A plan question in one line: Q2 open for greg · the question · its links. */
function renderQuestionLine(q) {
  const st = { open: yellow('open'), answered: green('answered'), dropped: dim('dropped') }[q.status];
  const links = (q.links ?? []).map((l) => `${l.rel} ${l.to}`).join(', ');
  const by = (a) => (a.relayed ? `${magenta(shown(a.relayed.from, a.person))} ${dim('via ' + shown(a.actor, a.person))}` : cyan(shown(a.actor, a.person)));
  return `${bold(q.id)} ${st}${q.for ? magenta(` for ${shown(q.for)}`) : dim(" nobody's yet")}  ${q.message}${links ? dim(`  (${links})`) : ''}${q.answer ? `\n   ${dim(q.status === 'dropped' ? 'dropped by' : 'answered by')} ${by(q.answer)}: ${q.answer.message}` : ''}`;
}
/** Links of an item, both ways: "raised-by T7 …", "T9 answers this …". */
function linkLines(item, state) {
  const title = (id) => state.tasks[id]?.title ?? state.fquestions?.[id]?.message ?? '';
  const status = (id) => (state.tasks[id] ? state.tasks[id].rollup_status ?? state.tasks[id].status : state.fquestions?.[id]?.status ?? '?');
  return [
    ...(item.links ?? []).map((l) => `  ${l.rel} ${bold(l.to)} ${dim(`${status(l.to)} · ${title(l.to).slice(0, 80)}`)}`),
    ...(item.linked_from ?? []).map((l) => `  ${bold(l.from)} ${l.rel} this ${dim(`${status(l.from)} · ${title(l.from).slice(0, 80)}`)}`),
  ];
}
function renderQuestion(q, state) {
  view(state);
  const L = [renderQuestionLine(q), dim(`asked by ${shown(q.actor, q.person)}, ${ago(q.ts)}`)];
  const ll = linkLines(q, state);
  if (ll.length) L.push('', bold('links:'), ...ll);
  const waiting = state.order.filter((id) => state.tasks[id].blocked_on.includes(q.id));
  if (waiting.length) L.push('', `${bold('waiting on it:')} ${waiting.join(', ')}`);
  if (q.history.length) L.push('', bold('history:'), ...q.history.map((h) => `  ${dim(h.ts.slice(0, 16).replace('T', ' '))} ${cyan(shown(h.actor, h.person))} ${h.type === 'for' ? `for ${h.for ? shown(h.for) : 'nobody'}` : 'reopened'}${h.message ? dim(' — ' + h.message) : ''}`));
  return L.join('\n');
}

/** Repositories (src/workspace.mjs, repositoriesOf): one line each, its tasks, whether it is here. */
function renderRepos(repos, { tasksToo = true } = {}) {
  return repos.map((r) => {
    const tasks = r.tasks.map((x) => `${x.task}${x.how === 'changed' ? '' : ' (directory)'}${x.person && VIEW && showPersons(VIEW, meHere()) ? ` ${shown(x.person)}` : ''}${x.branch ? dim(` ⎇ ${x.branch}`) : ''}`).join(', ');
    return `  ${bold(r.name)}${r.url ? dim(` ${r.url}`) : ''}${tasksToo ? ` · ${tasks || dim('read')}` : ''}${r.why ? dim(` · ${r.why}`) : ''}${r.here === false ? yellow(' · not on this devpod (atf plan repo sync)') : ''}`;
  });
}

/** The plan's task directories, and repositories several open tasks change. */
function renderWorkspaces(state, root) {
  const { list, shared } = workspacesOf(state, root);
  if (!list.length) return '';
  return [
    ...list.map((w) => `  ${bold(w.task)} ${w.name} ${dim(`· ${w.branch} · ${w.repos.map((r) => r.name).join(', ') || 'no repositories'} · ${shown(w.by, w.person)}${w.here === false ? ' · not on this devpod (atf workspace ' + w.task + ')' : ''}${TERMINAL.has(w.status) ? ' · ' + w.status : ''}`)}`),
    ...shared.map((x) => yellow(`  ${x.repo}: changed by ${x.tasks.map((t) => `${t.task}${t.person ? ` (${shown(null, t.person)})` : ''}`).join(' and ')} at the same time`)),
  ].join('\n');
}

function renderPlan(state) {
  view(state);
  const L = [renderStatus(state).split('\n').slice(0, 3).join('\n')];
  L.push(dim(`created ${state.created_at?.slice(0, 16).replace('T', ' ')} by ${state.created_by ?? '?'} · updated ${ago(state.updated_at)} · ${state.parent_review ? 'parent_review: parents with criteria are reviewed when their subtasks are done' : 'parents are containers (atf plan update --parent-review on)'}`));
  // a shared plan (src/sync.mjs): since when it is not synced, and conflicts to check
  if (ROOT && state.id && isShared(ROOT, state.id)) {
    const s = syncState(ROOT, state.id);
    if (state.shared) L.push(dim(`shared ${state.shared.ts.slice(0, 10)} by ${shown(state.shared.actor, state.shared.person)}`));
    const waiting = pendingOf(ROOT, state.id).length;
    if (!teamEnabled()) L.push(yellow('shared · not synced: team mode is off (atf team on)'));
    else L.push(
      s.error
        ? yellow(`shared · not synced since ${s.since?.slice(0, 16).replace('T', ' ')}: ${s.error}`)
        : dim(`shared · synced up to #${s.synced}${s.at ? ` ${ago(s.at)}` : ''}${waiting ? ` · ${waiting} to push` : ''}`),
    );
    if (teamEnabled() && !syncRunning()) L.push(yellow('the sync process is not running: what you write stays here, what others write does not come in') + dim(' (atf sync, or atf-web / atf-sessions start)'));
  }
  const dirs = renderWorkspaces(state, ROOT);
  if (state.task_dirs || dirs) L.push('', bold('task directories:') + dim(state.task_dirs ? ' (a task you implement gets one: atf workspace <task> --repo …; its agents start there)' : ' (atf plan update --task-dirs on: for every task implemented)'), dirs || dim('  none yet'));
  // where its tasks worked (docs/team-plans.md, Repositories), here or not
  const repos = repositoriesOf(state, ROOT);
  if (repos.length) L.push('', bold('repositories:') + dim(' (the plan\'s: atf plan repo; where its tasks worked: changed, or a task directory with it)'), ...renderRepos(repos));
  const openConflicts = Object.values(state.conflicts ?? {}).filter((c) => c.status === 'open');
  if (openConflicts.length) L.push(yellow(`conflicts: ${openConflicts.map((c) => `${c.id} ${c.item}`).join(', ')}`) + dim(' (changed by two people at once: atf conflict show <C>)'));
  if (state.status_message) L.push('', bold('status: ') + state.status_message);
  if (state.description) L.push('', state.description);
  const docs = state.documents ?? state.docs ?? [];
  if (docs.length) L.push('', bold('documents:') + dim(' (read these first: the plan\'s design and approach; atf plan docs: its documents folder)'), ...docs.map((d) => `  ${d}`));
  const written = Object.values(state.files ?? {});
  if (written.length) L.push('', bold('written outside the plan\'s documents:') + dim(' (atf plan files: they are not plan documents unless moved into its documents folder)'), ...written.slice(-10).map((f) => `  ${f.rel ?? f.path}${dim(` · ${shown(f.versions.at(-1).actor, f.versions.at(-1).person)} · ${ago(f.versions.at(-1).ts)}`)}`));
  if (state.checkpoint) L.push('', bold('plan checkpoint') + dim(` (${state.checkpoint.actor ?? '?'}, ${ago(state.checkpoint.ts)}):`), state.checkpoint.message);
  if (state.questions?.length) L.push('', bold('open questions for the human:'), ...state.questions.map((q) => `  ${q.message}`));
  const pnotes = state.notes.filter((n) => n.kind !== 'checkpoint' && !(state.questions ?? []).includes(n));
  if (pnotes.length) L.push('', bold('plan notes:'), ...pnotes.slice(-10).map((n) => `  ${n.kind !== 'info' ? yellow(`[${n.kind}] `) : ''}${cyan(shown(n.actor, n.person))}: ${n.message}`));
  if (state.harness?.kind) L.push('', `${bold('harness:')} ${harnessText(state.harness)}`);
  if (state.session) L.push('', `${bold('coordinator session:')} ${cyan(shown(state.session.actor))} ${state.session.kind ?? ''} ${dim(state.session.ref)}`);
  L.push(...planLines(state));
  const settled = (state.forder ?? []).map((id) => state.fquestions[id]).filter((q) => q.status !== 'open');
  if (settled.length) L.push('', bold('settled questions:'), ...settled.map((q) => '  ' + renderQuestionLine(q)));
  L.push('', bold('structure:'), ...treeRows(state).map((r) => '  ' + renderTaskLine(state.tasks[r.id], state, r.prefix)));
  const actors = Object.values(state.actors).filter((a) => a.owned.length || a.packages.length);
  if (actors.length) L.push('', bold('ownership:'), ...actors.map((a) => renderActorLine(a, state)));
  const notes = state.order.flatMap((id) => state.tasks[id].notes.map((n) => ({ ...n, task: id })));
  for (const [kind, title] of [['decision', 'decisions'], ['question', 'open questions'], ['warning', 'warnings']]) {
    const ns = notes.filter((n) => n.kind === kind);
    if (ns.length) L.push('', bold(title + ':'), ...ns.map((n) => `  ${n.task} ${cyan(shown(n.actor, n.person))}: ${n.message}`));
  }
  const arts = state.order.flatMap((id) => state.tasks[id].artifacts.map((x) => ({ ...x, task: id })));
  if (arts.length) L.push('', bold('artifacts:'), ...arts.map((x) => `  ${x.task} ${x.kind}: ${x.ref}${x.description ? dim(' — ' + x.description) : ''}`));
  return L.join('\n');
}
/** `atf live --watch`: redraw every second until q / ctrl+c / esc. */
function watchLive(render) {
  const draw = () => process.stdout.write('\x1b[H\x1b[2J' + render() + '\n\n' + dim('watching · q quits'));
  process.stdout.write('\x1b[?25l');
  const quit = () => (process.stdout.write('\x1b[?25h\n'), process.exit(0));
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.on('data', (d) => /[q\x03\x1b]/.test(String(d)) && quit());
  }
  process.on('SIGINT', quit);
  draw();
  setInterval(draw, 1000);
}

/** §14: what runs for a task now and its recorded runs / live files, one line each. */
function liveLines(t, runs, indent = '  ') {
  const live = taskLive(t, runs);
  const col = { ok: green, failed: red, waiting: yellow, running: cyan, gone: dim, unknown: String };
  const L = [];
  for (const r of live.now) L.push(`${indent}${(r.waiting ? yellow : cyan)(r.waiting ? '⧖ waiting' : '⚙ running')} ${dim(elapsed(r.since))} ${r.kind ?? 'cmd'}: ${r.summary.line}${dim('  $ ' + String(r.cmd).split('\n')[0].slice(0, 70))}`);
  for (const a of live.recorded.slice(0, 6)) {
    const s = a.summary;
    const when = a.exit != null ? `exit ${a.exit}${a.duration_ms ? ', ' + elapsed(0, a.duration_ms) : ''}` : a.live ? 'live' : '';
    const rel = path.relative(process.cwd(), a.ref);
    const where = a.cmd && !a.live ? '$ ' + String(a.cmd).split('\n')[0].slice(0, 60) : rel.startsWith('../..') ? a.ref : rel; // the output file: atf show --json
    L.push(`${indent}${(col[s.state] || String)(a.kind)} ${s.line}${when ? dim(' (' + when + ')') : ''}${dim('  ' + where)}`);
    for (const d of s.details.slice(0, 4)) L.push(`${indent}    ${dim(d)}`);
  }
  if (live.earlier.length) L.push(`${indent}${dim(earlierText(live) + ` (atf live ${t.id} --all)`)}`);
  return L;
}
function renderTask(t, state) {
  view(state);
  const L = [];
  if (t.path.length) L.push(dim(breadcrumb(t, state) + ' ›'));
  L.push(`${bold(t.id)} ${badge(t.rollup_status ?? t.status)}  ${bold(t.title)}`);
  if (t.assignee) L.push(`assignee: ${cyan(shown(t.assignee))}${t.children.length ? dim(' (owns this work package)') : ''}`);
  if (t.agent) L.push(`agent:    ${magenta(t.agent)} ${dim('(agent definition to run it with)')}`);
  if (t.model || t.thinking) L.push(`model:    ${magenta([t.model, t.thinking && `thinking ${t.thinking}`].filter(Boolean).join(', '))} ${dim('(from the model menu: atf models)')}`);
  if (t.reviewer) L.push(`reviewer: ${magenta(t.reviewer)} ${dim('(must approve it, not the coordinator)')}`);
  else if (t.review) L.push(`review:   ${magenta('required')} ${dim(`(finish with atf review ${t.id} -m "what to check", not done)`)}`);
  if (t.team) L.push(`team:     ${yellow(t.owner ? 'the team\'s' : 'the team\'s, nobody\'s yet')} ${dim('(a person\'s to do, not part of anyone\'s work)')}`);
  if (t.origin) L.push(`follow-up of: ${t.origin} ${dim(state.tasks[t.origin]?.title ?? '')}`);
  if (!t.assignee && t.owner) L.push(`owner:    ${cyan(shown(t.owner))} ${dim(`(via package ${[...t.path].reverse().find((id) => state.tasks[id].assignee)})`)}`);
  if (t.followups?.length) L.push(`follow-ups:   ${t.followups.map((id) => `${id}(${state.tasks[id].status})`).join(', ')}`);
  if (t.children.length)
    L.push(`subtasks: ${t.children.map((id) => `${id}(${state.tasks[id].rollup_status ?? state.tasks[id].status}${state.tasks[id].owner && state.tasks[id].owner !== t.owner ? ' @' + state.tasks[id].owner : ''})`).join(', ')}`);
  if (t.status === 'blocked' && !t.blocked_on.length) L.push(`question for: ${t.blocked_for === 'human' ? magenta(t.blocked_person && VIEW && showPersons(VIEW, meHere()) ? shown(HUMAN, t.blocked_person) : 'the human') : 'the coordinator'}${t.answered ? green('  (answered)') : ''}`);
  if (t.recommend) L.push(`recommended: ${t.recommend} ${dim('(the coordinator)')}`);
  if (t.human_input?.length) L.push(`human input: ${magenta(t.human_input.map((n) => n.message).join(' | '))} ${dim('(for the coordinator, not handled yet)')}`);
  if (t.blocked_on.length) L.push(`blocked on: ${t.blocked_on.map((d) => `${d}(${state.tasks[d]?.rollup_status ?? state.tasks[d]?.status ?? state.fquestions?.[d]?.status ?? '?'})`).join(', ')}${t.can_resume ? green('  → can resume') : ''}`);
  if (t.deps.length) L.push(`deps:     ${t.deps.map((d) => `${d}(${state.tasks[d]?.rollup_status ?? state.tasks[d]?.status ?? '?'})`).join(', ')}`);
  if (t.labels.length) L.push(`labels:   ${t.labels.join(', ')}`);
  // where it worked (its parts' included): docs/team-plans.md, Repositories
  const repos = taskRepositories(state, t.id, ROOT);
  if (repos.length) L.push(`worked in: ${repos.map((r) => `${r.name}${r.changed ? '' : dim(' (directory)')}${t.children.length ? dim(` (${r.tasks.map((x) => x.task).join(', ')})`) : ''}${r.here === false ? yellow(' not on this devpod') : ''}`).join(', ')}${(() => { const b = [...new Set(repos.flatMap((r) => r.tasks.map((x) => x.branch)).filter(Boolean))]; return b.length ? dim(` · ${b.join(', ')}`) : ''; })()}`);
  if (t.percent != null && !t.children.length) L.push(`progress: ${t.percent}%`);
  if (t.rollup_percent != null) L.push(`progress: ${t.rollup_percent}% (rolled up)`);
  if (t.attempts?.length > 1 || t.attempts?.[0]?.instructions) {
    // every earlier attempt: who worked on it, how it ended, and the instructions that followed
    L.push('', bold(`attempts (${t.attempts.length}):`));
    for (const a of t.attempts) {
      const cur = a === t.attempts[t.attempts.length - 1];
      if (a.instructions) L.push(`  ${bold(`${a.n}.`)} ${dim(`instructions from ${a.by ?? '?'}:`)} ${cur && t.changes_requested ? magenta(a.instructions) : a.instructions}`);
      const who = a.actors.length ? a.actors.map((x) => shown(x)).join(', ') : null;
      const end = a.ended ? (a.ended.stopped ? `stopped while ${a.ended.status}` : a.ended.status) : a.started_at ? 'in progress' : 'not started';
      L.push(`  ${a.instructions ? '   ' : bold(`${a.n}.`) + ' '}${who ? cyan(who) + ' ' : ''}${end === 'failed' ? red(end) : dim(end)}${a.ended?.message ? dim(' — ') + a.ended.message : ''}`);
    }
  }
  const ll0 = linkLines(t, state);
  if (ll0.length) L.push('', bold('links:'), ...ll0);
  if (t.steps?.length) L.push('', ...stepsText(t).split('\n').map((l, i) => (i ? l : bold('steps') + dim(l.slice(t.id.length + 6)))));
  if (t.description) L.push('', t.description);
  if (t.acceptance.length) L.push('', bold('acceptance criteria:'), ...t.acceptance.map((a) => `  - [${t.status === 'done' ? 'x' : ' '}] ${a}`));
  if (t.checkpoint && !TERMINAL.has(t.status))
    L.push('', bold('checkpoint') + dim(` (${t.checkpoint.actor ?? '?'}, ${ago(t.checkpoint.ts)}):`), t.checkpoint.message);
  if (t.result) L.push('', bold('result:'), t.result);
  const sess = Object.values(t.sessions || {});
  if (sess.length || t.resume) L.push('', bold('agent context:') + dim(` resume policy ${t.resume_policy}`), ...sess.map((x) => `  ${cyan(shown(x.actor))} ${x.kind ?? ''} session ${dim(x.ref)}`));
  const outputs = t.artifacts.filter((a) => !a.live && !a.cmd); // live files and runs: under live
  if (outputs.length) L.push('', bold('artifacts:'), ...outputs.map((a) => `  ${a.kind}: ${a.ref}${a.description ? dim(' — ' + a.description) : ''}`));
  const ll = liveLines(t, state.runs || []);
  if (ll.length) L.push('', bold('live:'), ...ll);
  if (t.notes.length) L.push('', bold('notes:'), ...t.notes.map((n) => `  ${dim(n.ts.slice(11, 19))} ${n.kind !== 'info' ? yellow(`[${n.kind}] `) : ''}${n.relayed ? quoteOf(n.relayed) + (n.message !== n.relayed.quote ? dim(' → ') + n.message : '') : (n.actor ? cyan(shown(n.actor, n.person)) + ': ' : '') + n.message}`));
  const hist = t.history.slice(-8);
  if (hist.length) {
    L.push('', bold('recent activity:'));
    for (const h of hist) {
      const what =
        h.type === 'status' ? `${h.from} → ${h.to}` : h.type === 'assigned' ? `assigned ${h.assignee ?? '(none)'}` : h.type === 'step' || h.type === 'steps' ? h.type : `progress${h.percent != null ? ` ${h.percent}%` : ''}`;
      L.push(`  ${dim(h.ts.slice(11, 19))} ${h.relayed ? magenta(shown(HUMAN, h.person)) + dim(' via ') + cyan(shown(h.actor, h.person)) + ' ' : h.actor ? cyan(shown(h.actor, h.person)) + ' ' : ''}${what}${h.relayed ? dim(` — “${h.relayed.quote}”`) : ''}${h.message && h.message !== h.relayed?.quote ? dim(' — ' + h.message) : ''}`);
    }
  }
  return L.join('\n');
}
function renderEvent(e) {
  const d = e.data || {};
  if (e.type.startsWith('question.')) return `${dim(`#${e.seq} ${e.ts.slice(11, 19)}`)} ${cyan(shown(e.actor?.id, e.actor?.person))} ${bold(e.type)} ${d.id} ${[d.for !== undefined ? `for ${d.for ? shown(d.for) : 'nobody'}` : null, d.links?.length ? d.links.map((l) => `${l.rel} ${l.to}`).join(', ') : null, d.relayed ? `the human: “${d.relayed.quote}”` : null, d.message].filter(Boolean).join(' · ')}`;
  if (e.type === 'plan.doc_written') return `${dim(`#${e.seq} ${e.ts.slice(11, 19)}`)} ${cyan(shown(e.actor?.id, e.actor?.person))} ${bold('wrote the document')} ${d.path}${d.task ? ` ${dim(`for ${d.task}`)}` : ''}`;
  if (e.type === 'plan.file') return `${dim(`#${e.seq} ${e.ts.slice(11, 19)}`)} ${cyan(shown(e.actor?.id, e.actor?.person))} ${bold('wrote')} ${d.rel ?? d.path} ${dim(`${d.size} bytes${d.tool ? ' · ' + d.tool : ''}`)}`;
  if (e.type === 'plan.review') return `${dim(`#${e.seq} ${e.ts.slice(11, 19)}`)} ${cyan(shown(e.actor?.id, e.actor?.person))} ${bold('review submitted')} ${d.summary ?? ''}`;
  const upd = e.type === 'task.updated' ? Object.entries(d).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : typeof v === 'object' && v ? JSON.stringify(v) : v}`).join(' ') : null;
  const bits = [
    d.status,
    d.on?.length ? `on ${d.on.join(',')}` : null,
    d.for ? `for ${d.for}` : null,
    d.relayed ? `decided by the human: “${d.relayed.quote}”` : null,
    d.recommend ? `recommends: ${d.recommend}` : null,
    d.changes ? 'changes requested' : null,
    d.fresh ? 'fresh' : null,
    d.early?.length ? `early (${d.early.join(',')} not done)` : null,
    d.percent != null ? `${d.percent}%` : null,
    d.assignee !== undefined ? `→ ${d.assignee ? shown(d.assignee) : '(none)'}` : null,
    upd,
    e.type === 'task.updated' ? null : d.title,
    d.phase ? `snapshot ${d.phase}: ${(d.repos || []).map((r) => r.path).join(', ')}` : null,
    d.kind,
    d.ref,
    d.message,
  ]
    .filter((x) => x !== undefined && x !== null && x !== '');
  return `${dim(`#${e.seq} ${e.ts.slice(11, 19)}`)} ${cyan(shown(e.actor?.id, e.actor?.person))} ${bold(e.type)}${e.task ? ' ' + e.task : ''} ${bits.join(' · ')}`;
}

// ---------- briefs (§13.5) ----------
/** Changed lines per file artifact: from git when the file is in a repo, else its length. */
function fileStats(dir, artifacts) {
  const git = (cwd, args) => {
    try {
      return execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString();
    } catch {
      return null;
    }
  };
  const stats = [];
  const seen = new Set();
  for (const a of artifacts.filter((x) => x.kind === 'file' && !seen.has(x.ref) && seen.add(x.ref))) {
    const abs = path.resolve(dir, a.ref);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      stats.push({ path: a.ref, state: fs.existsSync(abs) ? 'dir' : 'missing' });
      continue;
    }
    const cwd = path.dirname(abs);
    const tracked = git(cwd, ['ls-files', '--error-unmatch', abs]) !== null;
    const lines = () => {
      const txt = fs.readFileSync(abs, 'utf8');
      return txt ? txt.split('\n').length - (txt.endsWith('\n') ? 1 : 0) : 0;
    };
    if (!tracked) {
      stats.push({ path: a.ref, state: git(cwd, ['rev-parse', '--git-dir']) !== null ? 'new' : 'file', added: lines(), removed: 0 });
      continue;
    }
    const [add, del] = (git(cwd, ['diff', '--numstat', 'HEAD', '--', abs]) || '').trim().split(/\s+/);
    stats.push({ path: a.ref, state: add ? 'modified' : 'committed', added: Number(add) || 0, removed: Number(del) || 0 });
  }
  return stats;
}

function renderBrief(b) {
  const L = [];
  const ind = (s) => String(s ?? '').split('\n').map((x) => '  ' + x).join('\n');
  if (b.kind === 'plan') {
    L.push(`${bold('plan')} ${bold(b.title)}`);
    if (b.goal) L.push(dim('goal: ') + b.goal);
    if (b.docs.length) L.push(dim('documents: ') + b.docs.join(', '));
    if (b.finished) L.push('', magenta('finished') + ': all tasks are finished; the plan can be closed (tell the coordinator)');
    else if (!b.questions.length) L.push(dim('no open questions for the human'));
    for (const q of b.questions) L.push('', magenta('question for you') + dim(` (${q.actor ?? '?'}, ${ago(q.ts)})`), ind(q.message));
    return L.join('\n');
  }
  const t = b.task;
  const label = { question: 'question', review: 'review', 'your-review': 'review for you', failed: 'failed', 'coordinator-question': 'your coordinator asks', 'plan-reply': 'the coordinator answered', finished: 'finished', task: t.status }[b.kind] ?? b.kind;
  L.push(`${t.path.length ? dim(t.path.join(' › ') + ' › ') : ''}${bold(t.id)} ${bold(t.title)}  ${magenta(label)}${b.for ? dim(' for ' + b.for) : ''}`);
  if (b.question) {
    const q = b.question;
    L.push('', ind(q.message), dim(`  asked by ${q.asked_by ?? '?'}${q.ts ? ', ' + ago(q.ts) : ''}`));
    if (q.original) L.push(dim(`  originally asked by ${q.original.actor}: `) + q.original.message);
    if (q.recommend) L.push(green('  recommended: ') + q.recommend);
  }
  if (b.review) {
    const r = b.review;
    if (r.submitted) L.push('', dim(`  submitted by ${r.submitted.actor ?? '?'}${r.round > 1 ? ` (round ${r.round})` : ''}: `) + r.submitted.message);
    for (const n of r.notes) L.push(dim(`  ${n.kind}: `) + n.message);
    if (r.assessment) L.push(green('  coordinator: ') + r.assessment);
  }
  if (b.failure) L.push('', red('  failed: ') + (b.failure.message ?? ''));
  if (b.latest) L.push('', dim(`  latest${b.latest.percent != null ? ` (${b.latest.percent}%)` : ''}: `) + b.latest.message);
  if (b.checkpoint) L.push(dim('  checkpoint: ') + b.checkpoint.message);
  if (b.live?.length) L.push('', dim('  live:'), ...b.live);
  if (t.acceptance.length) L.push('', dim('  acceptance:'), ...t.acceptance.map((a) => `    - ${a}`));
  else if (t.description) L.push('', dim('  goal: ') + t.description);
  if (b.files?.length) L.push('', dim('  files: ') + b.files.map((f) => `${f.path}${f.added != null ? ` (+${f.added}${f.removed ? ` -${f.removed}` : ''}${f.state === 'new' ? ', new' : ''})` : ` (${f.state})`}`).join('  '));
  const other = b.artifacts.filter((a) => a.kind !== 'file' && !a.live && !a.cmd);
  if (other.length) L.push(dim('  artifacts: ') + other.map((a) => `${a.kind}: ${a.ref}`).join('  '));
  return L.join('\n');
}

// ---------- relayed decisions (§13.3) ----------
// `--relay "<the human's words>"`: the coordinator records what the human decided in its
// chat. The event stays the coordinator's; data.relayed marks it as the human's decision.
function relayed(actor) {
  if (FLAGS.relay === undefined) return null;
  const quote = String(FLAGS.relay).trim();
  if (!quote) die('--relay needs the human\'s words, verbatim');
  if (actor.role !== 'coordinator' && !FLAGS.force) die('only the coordinator relays the human\'s decisions (the human writes directly as `human`)');
  return { from: HUMAN, quote, via: FLAGS.via || 'chat' };
}
const quoteOf = (r) => (r ? `${magenta('human')} ${dim('(via coordinator)')}: “${r.quote}”` : '');

// ---------- status transitions ----------
function statusCmd(target, msgRequired) {
  return (pos) => {
    const { root, planId, actor } = ctx();
    const relay = relayed(actor);
    if (relay && !['done', 'cancelled', 'todo'].includes(target)) die('--relay applies to done, cancel and reopen (the human\'s decisions), and to note and changes');
    const msg = FLAGS.message || (relay ? relay.quote : undefined);
    if (msgRequired && !msg) die(`-m <message> is required for ${target}`);
    if (FLAGS.recommend !== undefined && target !== 'blocked') die('--recommend only applies to block');
    // a relayed decision is checked as the human's (e.g. approving a review that waits for the human)
    const decider = relay ? { ...actor, id: HUMAN, role: 'human' } : actor;
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      if (FLAGS.for !== undefined && target !== 'blocked') die('--for only applies to block');
      if (FLAGS.for !== undefined && !BLOCK_FOR.includes(FLAGS.for)) die(`--for must be one of ${BLOCK_FOR.join(', ')}`);
      if (FLAGS.for && FLAGS.on) die('--for is for questions; a block --on other tasks waits for them');
      // re-addressing a question or escalating a failure to the human: the coordinator
      // turns a task already blocked (or failed) into a question for the human
      // … or turns a question into a wait on other tasks (e.g. a task for the human: T4
      // asked "please tell the payments team", which is the human's T9 to do; T4 waits on it)
      const readdress = target === 'blocked' && ((FLAGS.for && ['blocked', 'failed'].includes(t.status)) || (FLAGS.on && t.status === 'blocked' && actor.role === 'coordinator'));
      if (!FLAGS.force) {
        if (!readdress && !canTransition(t.status, target)) die(`cannot move ${t.id} from ${t.status} to ${target} (use --force)`);
        if (FLAGS.for === 'human' && actor.role !== 'coordinator' && actor.role !== 'human')
          die('only the coordinator asks the human (block without --for: your question goes to the coordinator, who escalates if needed)');
        if (target === 'in_progress' && t.waiting_on.length && !FLAGS.early)
          die(`${t.id} waits on ${t.waiting_on.join(', ')} (--early starts it anyway, for work that does not need them yet)`);
        if (target === 'in_progress' && t.children.length) die(`${t.id} has subtasks; start those instead (use --force)`);
        // the coordinator does not work on tasks it delegated: this is usually a subagent that
        // shares the coordinator's shell (atf dispatch) and forgot to name itself
        if (['in_progress', 'review'].includes(target) && actor.role === 'coordinator' && t.owner && t.owner !== actor.id)
          die(`${t.id} is ${t.assignee ? 'assigned to' : 'in a work package owned by'} ${t.owner}: if you are ${t.owner}, add \`--as ${t.owner}\` to every atf command (use --force)`);
        // decisions on a task in review (approve = done, reopen) belong to its reviewer
        const reviewing = t.status === 'review' && ['done', 'todo'].includes(target);
        if (reviewing) {
          const why = reviewRefusal(t, decider);
          if (why) die(`${why}${target === 'done' && actor.id === t.owner ? ' (you submitted it; wait for the verdict)' : ''} (use --force)`);
        } else {
          const boss = actor.role === 'coordinator' || actor.role === 'human';
          if (t.owner && t.owner !== actor.id && !boss)
            die(`${t.id} is ${t.assignee ? 'assigned to' : 'in a work package owned by'} ${t.owner} (use --force)`);
          // a task marked for review is approved by its reviewer, not finished by its worker
          if (target === 'done' && needsReview(t) && reviewRefusal(t, decider))
            die(
              actor.id === t.owner || !boss
                ? `${t.id} needs review: finish it with \`atf review ${t.id} -m "what to check"\` instead of done`
                : `${reviewRefusal(t, decider)} (use --force)`,
            );
        }
        if (target === 'blocked' && FLAGS.on)
          for (const d of String(FLAGS.on).split(',').map((x) => x.trim()).filter(Boolean))
            if (st.tasks[d] && TERMINAL.has(st.tasks[d].rollup_status ?? st.tasks[d].status))
              die(`${d} is already ${st.tasks[d].rollup_status ?? st.tasks[d].status}: nothing to wait for (use --force)`);
            else if (st.fquestions[d] && st.fquestions[d].status !== 'open') die(`${d} is already ${st.fquestions[d].status}: nothing to wait for (use --force)`);
      }
      const evs = [];
      if (target === 'in_progress' && t.assignee !== actor.id && (!t.assignee || FLAGS.force || t.owner === actor.id))
        evs.push({ type: 'task.assigned', task: t.id, data: { assignee: actor.id } });
      if (FLAGS.by !== undefined) {
        if (target !== 'review') die('--by only applies to review');
        evs.push({ type: 'task.updated', task: t.id, data: { reviewer: FLAGS.by === '-' ? null : FLAGS.by } });
      }
      const early = target === 'in_progress' && FLAGS.early && t.waiting_on.length;
      const data = { status: target, ...(msg || early ? { message: msg || `started early: ${t.waiting_on.join(', ')} not done yet` } : {}), ...(early ? { early: t.waiting_on } : {}) };
      if (FLAGS.for) data.for = FLAGS.for;
      if (FLAGS.recommend) data.recommend = String(FLAGS.recommend);
      if (relay) data.relayed = relay;
      if (FLAGS.on) {
        if (target !== 'blocked') die('--on only applies to block');
        data.on = FLAGS.on.split(',').map((x) => canonItem(st, x.trim())).filter(Boolean);
        for (const d of data.on) if (!st.tasks[d] && !st.fquestions[d]) die(`unknown task or question in --on: ${d}`);
      }
      evs.push({ type: 'task.status', task: t.id, data });
      return evs;
    });
    const t = requireTask(state, pos[0]);
    out({ ok: true, task: t }, `${t.id} ${badge(t.status)}${t.blocked_for === 'human' ? magenta(' for the human') : ''}${t.assignee ? ' ' + cyan('@' + t.assignee) : ''}${relay ? dim(' · decided by the human (relayed)') : ''}`);
  };
}

/** Steps are the owner's (or the coordinator's) to declare and check off. */
function stepGuard(t, actor) {
  if (FLAGS.force) return;
  const boss = actor.role === 'coordinator' || actor.role === 'human';
  if (t.owner && t.owner !== actor.id && !boss) die(`${t.id} is ${t.assignee ? 'assigned to' : 'in a work package owned by'} ${t.owner} (use --force)`);
}

const STEP_MARK = { todo: '○', in_progress: '◐', done: '✓', skipped: '–' };
/** A task's steps, one per line. */
function stepsText(t) {
  const fin = t.steps.filter((x) => x.status === 'done' || x.status === 'skipped').length;
  return [`${t.id} steps ${fin}/${t.steps.length}`, ...t.steps.map((x) => `  ${x.status === 'done' ? green(STEP_MARK.done) : x.status === 'in_progress' ? yellow(STEP_MARK.in_progress) : dim(STEP_MARK[x.status])} ${x.n}. ${x.status === 'done' || x.status === 'skipped' ? dim(x.title) : x.title}`)].join('\n');
}

// ---------- commands ----------
const commands = {
  config(pos) {
    // TOML config files (src/toml.mjs, src/config.mjs); config.json is still read where no .toml exists
    const sub = pos[0] || 'show';
    if (!['show', 'migrate', 'init'].includes(sub)) die('usage: atf config [migrate | init [user|plugin|project]]');
    const root = process.env.ATF_DIR || findRoot(process.cwd());
    const places = configPlaces(root);
    if (sub === 'init') {
      const what = pos[1] || 'user';
      const place = places.find((p) => p.what === what);
      if (!place) die(what === 'project' ? 'no ATF project here (atf init creates one, with its config)' : `atf config init [user|plugin|project], not ${what}`);
      const old = readConfigFile(place.dir);
      if (old.format === 'json') die(`${old.file} exists in the old format: atf config migrate converts it`);
      const r = initConfigFile(place);
      return out({ ok: true, what, ...r }, r.created ? `created ${r.file}: every option, commented out; uncomment what you want to change` : `${r.file} exists; left as it is`);
    }
    const res = places.map((p) => ({ ...p, ...readConfigFile(p.dir) }));
    const migrated = [];
    if (sub === 'migrate')
      for (const r of res)
        if (r.format === 'json' && !r.error) {
          const file = writeConfigFile(r.dir, r.data, 'config', r.header);
          migrated.push({ what: r.what, from: r.file, to: file });
          Object.assign(r, readConfigFile(r.dir));
        }
    const rows = res.map((r) => ({ what: r.what, file: r.file, format: r.format, error: r.error, keys: Object.keys(r.data) }));
    const line = (r) =>
      `${r.what.padEnd(8)} ${r.file ? r.file : dim(`none: atf config init ${r.what} (${path.join(r.dir, 'config.toml')})`)}` +
      (r.error ? red(`\n         error: ${r.error}`) : r.file ? dim(`  ${Object.keys(r.data).join(', ') || 'empty'}`) : '') +
      (r.format === 'json' && !r.error ? yellow('  (old format: atf config migrate)') : '');
    out(
      { files: rows, ...(sub === 'migrate' ? { migrated } : {}) },
      [...(sub === 'migrate' ? [migrated.length ? migrated.map((m) => green(`migrated ${m.from} → ${m.to}`)).join('\n') : 'nothing to migrate', ''] : []), ...res.map(line)].join('\n'),
    );
  },

  init() {
    // The project is the directory you coordinate from (it may hold several repos, or none).
    const here = path.join(process.cwd(), '.atf');
    if (fs.existsSync(path.join(here, 'plans'))) return out({ ok: true, root: here, existed: true }, `already initialized: ${here}`);
    const parent = findRoot(path.dirname(process.cwd()));
    const root = initRoot(process.cwd());
    const note = parent ? `\nnote: ${parent} is also an ATF project; this directory and everything below it now uses its own` : '';
    out({ ok: true, root, ...(parent ? { parent } : {}) }, `initialized ${root}${note}`);
  },

  plan(pos) {
    const sub = pos.shift() || 'show';
    if (sub === 'new' || sub === 'create') {
      const { root, actor: a0 } = ctx({ needPlan: false });
      // creating a plan makes you its coordinator, unless your role is set explicitly
      const actor = FLAGS.role || process.env.ATF_ROLE ? a0 : { ...a0, role: 'coordinator' };
      const title = pos.join(' ');
      if (!title) die('plan title required');
      const id = FLAGS.id || newPlanId(title);
      if (fs.existsSync(eventsPath(root, id))) die(`plan exists: ${id}`);
      const data = { title };
      if (FLAGS.goal) data.goal = FLAGS.goal;
      if (FLAGS.desc) data.description = FLAGS.desc;
      if (FLAGS.coordinator) data.coordinator = FLAGS.coordinator;
      if (FLAGS.doc) data.docs = FLAGS.doc;
      const harness = harnessFromFlags();
      if (harness?.kind) data.harness = harness;
      // a coordinator ATF started for a new plan (ATF_AGENT_KIND: its harness): the plan is in it
      else if (!harness && process.env.ATF_ROLE === 'coordinator' && AGENT_KINDS[process.env.ATF_AGENT_KIND]) data.harness = { kind: process.env.ATF_AGENT_KIND, coordinator: {}, agent: {} };
      data.parent_review = true; // §5.2: parents with criteria of their own are reviewed against them
      data.task_dirs = true; // a directory per task implemented (src/workspace.mjs); older plans: off
      // §5.3: a subtask's id is numbered under its parent (T6.2); --ids flat: T1, T2, … as before
      if (FLAGS.ids !== undefined && !['flat', 'outline'].includes(FLAGS.ids)) die('--ids must be flat or outline');
      data.outline_ids = FLAGS.ids !== 'flat';
      transact(root, id, actor, () => [{ type: 'plan.created', data }]);
      fs.mkdirSync(docsDir(root, id), { recursive: true }); // its documents folder
      fs.mkdirSync(scratchDir(root, id), { recursive: true }); // and its scratch folder
      setCurrentPlan(root, id);
      return out({ ok: true, plan: id }, `created plan ${bold(id)} (now current)\n${dim(`export ATF_PLAN=${id}`)}`);
    }
    // sharing, joining, syncing: team mode's (src/team.mjs)
    if (['share', 'join', 'sync'].includes(sub) && !teamEnabled()) die(`atf plan ${sub}: ${TEAM_OFF}`);
    if (sub === 'share') {
      // a private plan made shared (docs/team-plans.md): with the team's Postgres, or dir:<path>
      if (pos[0]) FLAGS.plan = pos[0];
      const { root, planId, actor } = ctx();
      if (FLAGS.again) {
        // its copy on the team's server incomplete (src/share.mjs shareAgain): removed and
        // pushed again in full; without --yes: what it found, what it would do
        if (actor.role !== 'human' && actor.id !== HUMAN) die('sharing a plan again is your person\'s own decision: they do it (atf plan share --again in their shell)');
        return (async () => {
          let r;
          try {
            r = await shareAgain({ root, planId, actor, dry: !FLAGS.yes });
          } catch (e) {
            if (FLAGS.json && e.report) return out({ ok: false, error: e.message, ...e.report }, '');
            die(e.message);
          }
          const what = `the team's copy has ${r.there} of the ${r.here} events here${r.startsRight ? '' : ', not from the plan\'s beginning'}`;
          if (r.complete) return out({ ok: true, plan: planId, ...r }, `${planId}: the team's copy is complete (${r.there} events): nothing to do`);
          if (!FLAGS.yes) return out({ ok: true, dry: true, plan: planId, ...r }, `${planId}: ${what}.\natf plan share --again --yes removes it there and pushes the whole plan again (its documents too); whoever joined it joins again: atf plan join ${planId} --again`);
          return out({ ok: true, plan: planId, ...r }, `${bold(planId)} shared again: ${r.removed} events removed there, ${r.pushed} pushed${r.reordered ? ' (its log put back in the order it was written)' : ''}. Whoever joined it: ${bold(`atf plan join ${planId} --again`)}`);
        })();
      }
      return (async () => {
        let r;
        try {
          r = await sharePlan({ root, planId, remoteCfg: await remoteFromArg(FLAGS.to), actor });
        } catch (e) {
          die(e.message);
        }
        return out(
          { ok: true, plan: planId, ...r },
          [
            `${bold(planId)} is shared: ${r.pushed} events pushed. Others join it with ${bold(`atf plan join ${planId}`)}.`,
            ...r.copied.map((c) => dim(`  ${c.from} copied into its documents folder: ${c.to}`)),
            ...r.missing.map((m) => yellow(`  ${m}: listed, but not found here: not copied`)),
            syncRunning() ? '' : yellow('the sync process is not running: what you write now stays here (atf sync, or atf-web / atf-sessions start)'),
          ]
            .filter(Boolean)
            .join('\n'),
        );
      })();
    }
    if (sub === 'repo' || sub === 'repos') {
      // the repositories the plan uses (docs/team-plans.md, Leaving, putting away, disk): one
      // clone per repository on this devpod (src/repos.mjs), its checkout to read linked into
      // the plan's folder; recorded by URL, so everyone (and another devpod) gets them
      const what = pos.shift() || 'list';
      const { root, planId, actor } = ctx();
      // clones made behind ATF's back: taken in first when looking (src/planrepos.mjs)
      const taken = ['list', 'hand-over', 'handover'].includes(what) ? takeInFoundQuietly(root, planId, actor) : [];
      const st = loadPlan(root, planId);
      view(st);
      const projDir = path.dirname(root);
      const entries = Object.values(st.repos ?? {});
      const say = (l) => `  ${l.how === 'linked' || l.how === 'there' ? green('✓') : yellow('!')} ${l.name} ${dim(
        { linked: `linked: ${l.read}`, there: l.read, clone: 'a clone of yours is here under that name: it stays (task directories use the shared clone)', taken: `the name is taken in ${projDir}: read it in ${l.read}` }[l.how],
      )}`;
      if (what === 'add') {
        const arg = pos[0] ?? die('atf plan repo add <url or a clone of it> [--name <folder>] [--why "…"]');
        let r;
        try {
          r = addPlanRepo(root, planId, actor, arg, { name: FLAGS.name || null, why: FLAGS.why ?? null });
        } catch (e) {
          die(e.message);
        }
        return out({ ok: true, ...r }, `${r.registered ? 'the plan’s now' : 'already the plan’s'}: ${bold(r.repo.name)} ${dim(r.repo.url)}\n${say(r.link)}`);
      }
      if (what === 'remove' || what === 'rm') {
        const arg = pos[0] ?? die('atf plan repo remove <name or url>');
        const e = entries.find((x) => x.name === arg || repoKey(x.url) === repoKey(arg)) ?? die(`not one of the plan's repositories: ${arg} (atf plan repo)`);
        const key = repoKey(e.url);
        const using = st.order.filter((id) => !['done', 'cancelled', 'failed'].includes(st.tasks[id].status) && (st.tasks[id].workspace?.repos ?? []).some((r) => repoKey(r.url) === key));
        if (using.length) die(`${e.name} is changed by ${using.join(', ')} (a worktree in their directories): not removed while they are open`);
        const at = path.join(projDir, e.name);
        if (isRepoLink(at)) fs.unlinkSync(at);
        transact(root, planId, actor, () => [{ type: 'plan.repo', data: { url: e.url, name: e.name, removed: true } }]);
        return out({ ok: true, removed: e }, `${e.name}: no longer the plan’s ${dim('(its shared clone stays on this devpod)')}`);
      }
      if (what === 'sync') {
        // each of the plan's repositories cloned (if missing) and linked here: after joining, on another devpod
        const links = [];
        const failed = [];
        for (const e of entries) {
          try {
            links.push(linkRepo(projDir, e, { from: findClone(projDir, e.url)[0] ?? null }));
          } catch (err) {
            failed.push({ name: e.name, url: e.url, error: err.message });
          }
        }
        return out({ ok: !failed.length, links, failed }, [...links.map(say), ...failed.map((f) => `  ${red('✗')} ${f.name} ${dim(f.error)}`)].join('\n') || dim('the plan lists no repositories (atf plan repo add <url>)'));
      }
      if (what === 'update') {
        const list = pos[0] ? [entries.find((x) => x.name === pos[0] || repoKey(x.url) === repoKey(pos[0])) ?? die(`not one of the plan's repositories: ${pos[0]}`)] : entries;
        const done = [];
        for (const e of list) {
          try {
            done.push({ name: e.name, ...updateReading(e.url) });
          } catch (err) {
            done.push({ name: e.name, error: err.message });
          }
        }
        return out({ ok: done.every((d) => !d.error), updated: done }, done.map((d) => (d.error ? `  ${red('✗')} ${d.name} ${dim(d.error)}` : `  ${green('✓')} ${d.name} ${dim(d.from === d.to ? `at ${d.to}, the latest` : `${d.from} → ${d.to}`)}`)).join('\n') || dim('no repositories'));
      }
      if (what === 'hand-over' || what === 'handover') {
        // a plan's own clones handed over to the shared one: what they hold kept there, then
        // they go and their paths link the checkout to read. Without --yes: what it would do.
        const mine = ownClones(projDir, st);
        let targets;
        if (FLAGS.all) targets = mine;
        else {
          const arg = pos[0] ?? die('atf plan repo hand-over <clone> | --all [--yes]  (without --yes: what it would do)');
          const p = [path.resolve(arg), path.resolve(projDir, arg)].find((x) => fs.existsSync(x));
          const hit = mine.find((c) => c.at === p || c.name === arg || path.relative(projDir, c.at) === arg);
          targets = [hit ?? (p ? { at: p } : die(`no clone of the plan's here: ${arg} (atf plan repo lists them)`))];
        }
        if (!targets.length) return out({ ok: true, clones: [] }, dim(`no clones of its own in ${projDir}`));
        const human = humanSize;
        const results = [];
        const lines = [];
        for (const c of targets) {
          let r;
          try {
            r = FLAGS.yes ? handOver(c.at, { projDir }) : handOverReport(c.at, { projDir });
          } catch (e) {
            r = { ...handOverReport(c.at, { projDir }), error: e.message };
          }
          const rel = path.relative(projDir, r.at) || r.name;
          if (r.done) {
            const key = repoKey(r.url);
            if (!(st.repos ?? {})[key]) transact(root, planId, actor, () => [{ type: 'plan.repo', data: { url: r.url, name: rel } }]);
            st.repos = { ...(st.repos ?? {}), [key]: { url: r.url, name: rel } };
          }
          results.push(r);
          const br = r.branches.map((b) => `${b.name}${b.how === 'same' || b.how === 'behind' ? '' : b.how === 'new' ? ` (${b.pushed ? 'copied' : 'not pushed: kept in the shared clone'})` : ` (${b.how})`}`);
          const lost = r.ignored.filter((i) => !i.built);
          lines.push(
            `${r.done ? green('✓') : r.blockers.length || r.error ? red('✗') : yellow('·')} ${bold(rel)} ${dim(`${r.url ?? 'no origin'} · ${human(r.size)}`)}`,
            `    branches: ${br.join(', ') || 'none'}${r.stashes ? ` · ${r.stashes} stash${r.stashes > 1 ? 'es' : ''} (kept as refs/atf/stash/${r.name}/…)` : ''}${r.tags ? ` · ${r.tags} tags` : ''}${r.current ? dim(` · checked out: ${r.current}`) : ''}`,
            ...(r.ignored.length ? [`    ignored: ${r.ignored.map((i) => `${i.path} ${human(i.size)}${i.built ? dim(' (rebuilt)') : yellow(' (kept aside)')}`).join(', ')}`] : []),
            ...r.blockers.map((b) => red(`    ${b}`)),
            ...(r.error && !r.blockers.length ? [red(`    ${r.error}`)] : []),
            r.done
              ? green(`    handed over: ${human(r.freed)} freed; ${rel} links the checkout to read now${r.kept ? `; ${lost.map((i) => i.path).join(', ')} in ${path.relative(projDir, r.kept)}` : ''}`) + (r.current && r.branches.find((b) => b.name === r.current && b.how === 'new') ? dim(` (your ${r.current} is in the shared clone: continue it in a task directory, atf workspace <task> --repo ${rel} --branch ${r.current})`) : '')
              : !r.blockers.length && !r.error
                ? dim(`    with --yes: copied into the shared clone, then removed${lost.length ? ` (${lost.map((i) => i.path).join(', ')} moved to .atf/kept/${rel} first)` : ''}; up to ${human(r.size)} freed`)
                : '',
          );
        }
        const ok = results.every((r) => !r.blockers.length && !r.error);
        if (FLAGS.yes && !ok) process.exitCode = 1; // asked to, and one was not handed over
        return out({ ok, dry: !FLAGS.yes, clones: results }, lines.filter(Boolean).join('\n'));
      }
      if (what !== 'list') die(`atf plan repo [list|add|remove|sync|update|hand-over]: not ${what}`);
      const found = foundRepos(projDir, st);
      const rows = entries.map((e) => {
        const at = path.join(projDir, e.name);
        const here = isRepoLink(at) ? 'linked' : fs.existsSync(path.join(at, '.git')) ? 'clone' : 'missing';
        return { ...e, key: repoKey(e.url), here };
      });
      return out(
        { repos: rows, found, taken },
        [
          ...taken.map((t) => yellow(`  taken in: ${t.name}, found cloned into ${t.at}/ (the plan's now; atf plan repo hand-over ${t.at} gives it to the shared clone)`)),
          ...rows.map((r) => `  ${r.here === 'missing' ? yellow('○') : green('●')} ${bold(r.name)} ${dim(r.url)}${r.why ? dim(` · ${r.why}`) : ''}${r.here === 'missing' ? yellow(' not here: atf plan repo sync') : ''}`),
          ...found.map((f) => `  ${yellow('?')} ${f.name} ${dim(`${f.at}: cloned here, not the plan's (atf plan repo add ${path.relative(process.cwd(), f.at) || '.'})`)}`),
        ].join('\n') || dim('the plan lists no repositories (atf plan repo add <url or a clone>)'),
      );
    }
    if (sub === 'join') {
      // a shared plan, here: in --dir (a project), else a new project in your projects folder
      const id = pos[0] ?? die('atf plan join <plan id> [--dir <folder>] [--from dir:<path>]');
      return (async () => {
        let r;
        try {
          // again: where it is here already (its copy from an incomplete one: put aside, joined anew)
          let dir = FLAGS.dir ?? null;
          if (FLAGS.again && !dir) {
            const at = knownRoots().find((r) => listPlanIds(r).includes(id));
            if (!at) die(`${id} is not here: atf plan join ${id}`);
            dir = path.dirname(at);
          }
          r = await joinPlan({ planId: id, remoteCfg: await remoteFromArg(FLAGS.from), dir, again: !!FLAGS.again });
        } catch (e) {
          die(e.message);
        }
        // its repositories: cloned here if missing, their checkouts to read linked into its folder
        const repos = [];
        try {
          for (const e of Object.values(loadPlan(path.join(r.dir, '.atf'), id).repos ?? {}))
            try {
              repos.push(linkRepo(r.dir, e));
            } catch (err) {
              repos.push({ name: e.name, how: 'failed', error: err.message });
            }
        } catch {}
        r.repos = repos;
        if (repos.some((x) => x.how === 'failed')) r.note = `some of its repositories could not be cloned: ${repos.filter((x) => x.how === 'failed').map((x) => `${x.name} (${x.error})`).join('; ')}; atf plan repo sync tries again`;
        return out({ ok: true, plan: id, ...r }, `joined ${bold(r.title)} (${id})${r.back ? ' again: on it again (others see it)' : ''}: ${r.events} events, in ${r.dir}\n${dim(`cd ${r.dir}; the sync process keeps it current (atf sync, or atf-web / atf-sessions start)`)}`);
      })();
    }
    if (sub === 'sync') {
      // a shared plan, now: push what is pending, fetch what is new (the sync process does
      // this all along: src/syncd.mjs)
      if (pos[0]) FLAGS.plan = pos[0];
      const { root, planId, actor } = ctx();
      const cfg = remoteConfig(root, planId);
      if (!cfg) return out({ ok: true, private: true }, dim('a private plan: nothing to sync'));
      return (async () => {
        let r;
        const { remote, close } = await openRemote(cfg).catch((e) => ({ remote: { push: () => Promise.reject(e), pull: () => Promise.reject(e) }, close: () => {} }));
        try {
          r = await syncShared(root, planId, remote, actor, currentPerson(root)); // the log and the documents
        } finally {
          close();
        }
        const s = syncState(root, planId);
      if (!r.ok) return out({ ...r, since: s.since }, yellow(`not synced since ${s.since}: ${r.error}`) + (r.pending ? dim(` (${r.pending} events wait to be pushed)`) : ''));
      return out({ ...r, synced: s.synced }, `synced up to #${s.synced}${r.pushed ? ` · pushed ${r.pushed}` : ''}${r.fetched ? ` · fetched ${r.fetched}` : ''}${r.conflicts?.length ? yellow(` · ${r.conflicts.length} conflict(s): atf conflict list`) : ''}`);
      })();
    }
    if (sub === 'scratch') {
      // temporary artifacts: not documents, not recorded, local to this machine (docs/team-plans.md)
      if (pos[0]) FLAGS.plan = pos[0];
      const { root, planId } = ctx();
      const dir = scratchDir(root, planId);
      if (FLAGS.clear) {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        return out({ dir, cleared: true }, `cleared ${dir}`);
      }
      fs.mkdirSync(dir, { recursive: true });
      if (FLAGS.path) return out({ dir }, dir);
      const files = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else files.push(path.relative(dir, p));
        }
      };
      walk(dir);
      files.sort();
      return out(
        { dir, files },
        [
          `${bold('scratch folder:')} ${dir}`,
          dim('  temporary artifacts: not plan documents, not recorded, not shared; kept until cleared (atf plan scratch --clear)'),
          ...(files.length ? files.slice(0, 50).map((f) => `  ${f}`) : [dim('  (empty)')]),
          ...(files.length > 50 ? [dim(`  … ${files.length - 50} more`)] : []),
        ].join('\n'),
      );
    }
    if (sub === 'files') {
      // what coordinators and agents wrote outside the code (src/writes.mjs), with its content
      const { root, planId } = ctx();
      const st = loadPlan(root, planId);
      const files = Object.values(st.files ?? {});
      if (pos[0]) {
        const want = path.resolve(pos[0]);
        const f = files.find((x) => x.path === want || x.rel === pos[0] || x.path.endsWith(path.sep + pos[0])) ?? die(`not recorded: ${pos[0]} (atf plan files lists what is)`);
        const n = FLAGS.version !== undefined ? Number(FLAGS.version) : f.versions.length;
        const v = f.versions[n - 1] ?? die(`${f.rel ?? f.path} has versions 1–${f.versions.length}`);
        let buf = v.stored ? recordedContent(root, planId, v.sha) : null;
        if (v.stored && !buf && remoteConfig(root, planId)) {
          // written on another devpod: its content from the shared plan's remote (kept here)
          return (async () => {
            const { remote, close } = await openRemote(remoteConfig(root, planId));
            try {
              buf = await recordedBlob(root, planId, v.sha, remote);
            } finally {
              close();
            }
            if (!buf) die(`${f.rel ?? f.path} version ${n}: its content is not here (written on another devpod: not synced yet, or held back there as a possible secret)`);
            if (FLAGS.json) return out({ ...f, version: n, content: buf.subarray(0, 8192).includes(0) ? null : buf.toString('utf8') });
            return process.stdout.write(buf.toString('utf8'));
          })();
        }
        if (FLAGS.json) return out({ ...f, version: n, content: buf && !buf.subarray(0, 8192).includes(0) ? buf.toString('utf8') : null });
        if (!buf) return out(null, dim(`${f.rel ?? f.path} version ${n}: ${v.size} bytes, not kept (${v.withheld ? 'where secrets live: what was written is neither kept nor shared' : 'too big'})`));
        if (buf.subarray(0, 8192).includes(0)) return out(null, dim(`${f.rel ?? f.path} version ${n}: a binary file of ${v.size} bytes`));
        return process.stdout.write(buf.toString('utf8'));
      }
      view(st);
      return out(
        files,
        files.length
          ? [
              bold('written outside the code and the documents folder') + dim(' (atf plan files <path> shows one; --version N an earlier one)'),
              ...files.map((f) => {
                const v = f.versions.at(-1);
                return `  ${f.rel ?? f.path}  ${dim(`${f.versions.length > 1 ? `${f.versions.length} versions · ` : ''}${v.size} bytes · ${shown(v.actor, v.person)} · ${ago(v.ts)}`)}`;
              }),
            ].join('\n')
          : dim('nothing written outside the code and the documents folder'),
      );
    }
    if (sub === 'docs') {
      // the plan's documents folder (docs/team-plans.md): whatever is written there is a plan document
      if (pos[0]) FLAGS.plan = pos[0];
      const { root, planId, actor } = ctx();
      const top = docsDir(root, planId);
      // a coordinator with a focus: its task's own folder (docs/T3/); --all: the plan's.
      // --promote <file>: one of the task's documents moved up to the plan's
      const focus = !FLAGS.all && actor.focus ? actor.focus : FLAGS.task ? String(FLAGS.task) : null;
      const dir = focus ? path.join(top, focus) : top;
      fs.mkdirSync(dir, { recursive: true });
      if (FLAGS.promote) {
        if (!focus) die('--promote: a document of a task (your focus, or --task T3) moves up to the plan');
        const from = path.resolve(dir, String(FLAGS.promote));
        if (!from.startsWith(dir + path.sep) || !fs.existsSync(from)) die(`--promote: no ${FLAGS.promote} in ${dir}`);
        const to = path.join(top, path.relative(dir, from));
        if (fs.existsSync(to)) die(`--promote: the plan already has ${path.relative(top, to)}`);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
        return out({ ok: true, from, to }, `${path.relative(top, from)} → ${path.relative(top, to)} ${dim('(a document of the plan now)')}`);
      }
      if (FLAGS.path) return out({ dir }, dir);
      // held back from the team (a possible secret; no gitleaks here): --share-anyway <file>
      // when it is none (src/secrets.mjs)
      if (FLAGS['share-anyway']) {
        const h = shareAnyway(root, planId, String(FLAGS['share-anyway']));
        if (!h) die(`--share-anyway: nothing held back as ${FLAGS['share-anyway']} (atf plan docs lists what is)`);
        if (h.reason === 'no-gitleaks') die('--share-anyway: not checked at all here: install gitleaks (or choose ATF\'s own checks: [team] secret_scan = "patterns" in your config)');
        return out({ ok: true, ...h }, `${h.kind === 'doc' ? `docs/${h.path}` : h.rel ?? h.path} is shared with the team ${dim('(as it is now: changed, it is checked again)')}`);
      }
      const held = remoteConfig(root, planId) ? heldOf(root, planId) : [];
      const heldLines = held.length ? ['', bold('not shared with the team') + dim(' (take the secret out, or atf plan docs --share-anyway <file> if it is none):'), ...held.map((h) => `  ${h.kind === 'doc' ? h.path : h.rel ?? h.path}  ${dim(heldSaid(h))}`)] : [];
      const st = loadPlan(root, planId);
      const proj = path.dirname(root);
      const listed = (st.docs ?? []).filter((d) => !path.resolve(proj, d).startsWith(dir + path.sep));
      const inFolder = st.documents.filter((d) => path.resolve(proj, d).startsWith(dir + path.sep));
      return out(
        { dir, documents: st.documents, listed, folder: inFolder, held },
        [
          `${bold('documents folder:')} ${dir}`,
          dim('  write the plan\'s documents here (any format, subfolders as you like): everything in it is a plan document'),
          ...(inFolder.length ? inFolder.map((d) => `  ${path.relative(dir, path.resolve(proj, d))}`) : [dim('  (empty)')]),
          ...(listed.length ? ['', bold('listed documents') + dim(' (atf plan update --doc):'), ...listed.map((d) => `  ${d}`)] : []),
          ...heldLines,
        ].join('\n'),
      );
    }
    if (sub === 'invite') {
      // someone asked to join this shared plan (src/invite.mjs): their atf-web shows it
      const { root, planId, actor } = ctx();
      const st = loadPlan(root, planId);
      const email = FLAGS.withdraw ?? pos[0];
      if (!email || email === true) {
        const all = Object.entries(st.invites ?? {}).map(([e, x]) => ({ email: e, ...x }));
        return out(
          { plan: planId, invites: all },
          all.map((x) => `${x.email}  ${x.joined ? green(`joined ${ago(x.joined)}`) : yellow('not joined yet')}  ${dim(`invited ${ago(x.ts)}${x.by ? ` by ${x.by}` : ''}${x.note ? ` · ${x.note}` : ''}`)}`).join('\n') || dim(`nobody invited to ${planId} (atf plan invite <email>)`),
        );
      }
      if (actor.role !== 'human' && actor.id !== HUMAN) die('inviting someone is your person\'s own decision: they invite (atf plan invite in their shell, or atf-web: Invite…)');
      const me = currentPerson(root)?.email ?? null;
      try {
        if (FLAGS.withdraw) {
          const r = withdrawInvite(root, planId, { email, actor });
          return out({ ok: true, ...r }, `the invite of ${r.email} to ${planId} is withdrawn`);
        }
        const r = invite(root, planId, { email, note: FLAGS.message ?? null, actor, me });
        return out({ ok: true, ...r, open: openInvites(loadPlan(root, planId)).length }, `${r.email} ${r.again ? 'invited again' : 'invited'} to ${bold(st.title)} (${planId}): their atf-web shows it (Needs you, Join a shared plan), as does atf invites; nothing is sent, tell them\n${dim('the sync process pushes it to the team\'s server')}`);
      } catch (e) {
        die(e.message);
      }
    }
    if (sub === 'leave') {
      // leave a shared plan (src/leave.mjs): what is yours settled first (each task given, each
      // question redirected: atf give, atf question for; --to-nobody: the rest to nobody),
      // then left, synced and removed here; without --yes: what it would do
      if (pos[0]) FLAGS.plan = pos[0];
      const { root, planId, actor } = ctx();
      if (FLAGS.yes && actor.role !== 'human' && actor.id !== HUMAN) die('leaving a plan is your person\'s own decision: they leave it (atf plan leave in their shell, or atf-web: Leave…)');
      const email = currentPerson(root)?.email ?? null;
      return (async () => {
        const cwds = processCwds();
        let r;
        let done = null;
        try {
          if (FLAGS.yes) done = await leavePlan(root, planId, { actor, email, toNobody: !!FLAGS['to-nobody'], cwds });
          else r = await leaveReport(root, planId, { email, cwds });
        } catch (e) {
          if (!e.report) die(e.message);
          r = { ...e.report, error: e.message };
          process.exitCode = 1;
        }
        if (done)
          return out({ ok: true, ...done }, [
            `${green('✓ left')} ${bold(planId)} ${dim(done.title ?? '')}`,
            ...Object.entries(done.settled.tasks).map(([t, who]) => dim(`  ${t}: ${who ? shown(who) : 'nobody'}'s now`)),
            ...Object.entries(done.settled.questions).map(([q, who]) => dim(`  ${q}: for ${who ? shown(who) : 'anyone'} now`)),
            ...(done.removed.length ? [dim(`  task directories removed: ${done.removed.join(', ')}`)] : []),
            ...(done.keptScratch ? [dim(`  its scratch folder kept aside: ${done.keptScratch}`)] : []),
            dim(`others see you left; atf plan join ${planId} brings you back`),
          ].join('\n'));
        const n = r.theirs.tasks.length + r.theirs.questions.length;
        const L = [
          `${r.error ? red('✗ not left') : yellow('· leave')} ${bold(planId)} ${dim(r.title ?? '')}`,
          ...(n ? [`  yours, to settle first (someone takes each, or nobody):`] : [dim('  nothing of yours is open in it')]),
          ...r.theirs.tasks.map((t) => `    ${bold(t.id)} ${t.title} ${dim(`· ${t.status} · atf give ${t.id} <person|nobody>`)}`),
          ...r.theirs.questions.map((q) => `    ${bold(q.id)} ${String(q.message).split('\n')[0].slice(0, 80)} ${dim(`· atf question for ${q.id} <person|->`)}`),
          ...(r.dirs.length ? [dim(`  its task directories here go: ${r.dirs.map((x) => x.task).join(', ')}`)] : []),
          ...r.blockers.map((b) => red(`  ${b}`)),
          ...(r.error && !r.blockers.length ? [red(`  ${r.error}`)] : []),
          !r.blockers.length ? dim(`with --yes: left (others see it), synced, removed here${n ? '; --to-nobody: what is not settled goes to nobody' : ''}`) : '',
        ];
        return out({ ok: !r.blockers.length && !r.error, dry: !FLAGS.yes, ...r, dirs: r.dirs.map(({ dir, ...x }) => x) }, L.filter(Boolean).join('\n'));
      })();
    }
    if (sub === 'away') {
      // put away on this devpod (src/away.mjs): its task directories go (open tasks' too, only
      // what can be rebuilt), a shared plan's local copy too but a stub; without --yes: what
      // it would do
      if (pos[0]) FLAGS.plan = pos[0];
      const { root, planId } = ctx();
      return (async () => {
        const cwds = processCwds();
        let r;
        try {
          r = FLAGS.yes ? await putAway(root, planId, { cwds, person: currentPerson(root)?.email ?? null }) : await putAwayReport(root, planId, { cwds });
        } catch (e) {
          r = e.report ?? { plan: planId, blockers: [e.message], dirs: [] };
          process.exitCode = 1;
        }
        const L = [
          `${r.done ? green('✓ put away') : r.blockers.length ? red('✗ stays') : yellow('· put away')} ${bold(planId)} ${dim(r.title ?? '')}`,
          ...r.dirs.map((x) => `  ${bold(x.task)} ${x.name} ${dim(`· ${x.status} · ${humanSize(x.size)}${x.kept.length ? ` · kept aside: ${x.kept.map((k) => k.path).join(', ')}` : ''}`)}`),
          ...(r.shared || r.backedUp ? [dim(`  its documents (${r.shared ? 'in the database' : 'in your backup'}, fetched again on continue) · ${humanSize(r.copy ?? 0)}`)] : []),
          dim('  read-only until continued (atf plan show still works)'),
          ...(r.scratch ? [dim(`  scratch kept (only this devpod has it) · ${humanSize(r.scratch)}`)] : []),
          ...r.blockers.map((b) => red(`  ${b}`)),
          r.done
            ? green(`${humanSize(r.freed)} freed. atf plan continue ${planId} brings it back, its open tasks' directories too`)
            : !r.blockers.length
              ? dim(`with --yes: put away, up to ${humanSize(r.freed)} freed (atf plan continue ${planId} brings it back)`)
              : '',
        ];
        return out({ ok: !r.blockers.length, dry: !FLAGS.yes, ...r, dirs: r.dirs.map(({ dir, ...x }) => x) }, L.filter(Boolean).join('\n'));
      })();
    }
    if (sub === 'continue') {
      // back from put away: a shared plan fetched again, the stub gone
      const { root, actor } = ctx({ needPlan: false });
      const id = pos[0] || FLAGS.plan || die('atf plan continue <plan>  (atf plan list shows those put away)');
      if (!isAway(root, id)) die(`${id} is not put away here`);
      return (async () => {
        const r = await continuePlan(root, id, { actor, person: currentPerson(root) }).catch((e) => die(e.message));
        setCurrentPlan(root, id);
        return out({ ok: true, ...r }, [`${green('✓')} ${bold(id)} continued${r.shared ? ` · ${r.events} events` : ''}${r.restored.length ? ` · task directories back: ${r.restored.map((x) => x.task).join(', ')}` : ''}`, ...r.restored.filter((x) => x.files.length).map((x) => dim(`  ${x.task}: set aside before, back: ${x.files.join(', ')}`)), ...r.restored.filter((x) => x.stillKept.length).map((x) => yellow(`  ${x.task}: still kept aside (there already): ${x.stillKept.join(', ')}`)), ...r.failed.map((x) => yellow(`  ${x.task}: ${x.error}`))].join('\n'));
      })();
    }
    if (sub === 'list') {
      const { root } = ctx({ needPlan: false });
      const cur = getCurrentPlan(root);
      const plans = listPlanIds(root).map((id) => {
        const s = loadPlan(root, id);
        return { id, title: s.title, status: s.status, progress: s.progress, total: s.total, updated_at: s.updated_at, current: id === cur, away: awayOf(root, id) };
      });
      // shared plans put away: only their stub here
      for (const a of awayPlans(root)) if (!plans.some((p) => p.id === a.id)) plans.push({ id: a.id, title: a.title, status: null, progress: 0, total: 0, updated_at: a.at, current: a.id === cur, away: a });
      plans.sort((a, b) => !!a.away - !!b.away || (b.updated_at || '').localeCompare(a.updated_at || ''));
      return out(
        plans,
        plans
          .map((p) => (p.away ? dim(`  ${p.id} ${p.title} · put away ${ago(p.away.at)}${p.away.shared ? ' (shared: fetched again on continue)' : p.away.backedUp ? ' (backed up: its documents fetched again on continue)' : ''} · atf plan continue ${p.id}`) : `${p.current ? green('*') : ' '} ${bold(p.id)} ${p.title} ${dim(`${p.status} · ${Math.round(p.progress * 100)}% of ${p.total} · ${ago(p.updated_at)}`)}`))
          .join('\n') || 'no plans',
      );
    }
    if (sub === 'use') {
      const { root } = ctx({ needPlan: false });
      if (!pos[0] || !fs.existsSync(eventsPath(root, pos[0]))) die(`plan not found: ${pos[0]}`);
      setCurrentPlan(root, pos[0]);
      return out({ ok: true, plan: pos[0] }, `current plan: ${pos[0]}`);
    }
    if (sub === 'show') {
      if (pos[0]) FLAGS.plan = pos[0];
      const { root, planId } = ctx();
      const state = loadPlan(root, planId);
      return out({ ...state, repositories: repositoriesOf(state, root) }, renderPlan(state));
    }
    if (sub === 'update') {
      const { root, planId, actor } = ctx();
      const data = {};
      if (FLAGS.title) data.title = FLAGS.title;
      if (FLAGS.goal) data.goal = FLAGS.goal;
      if (FLAGS.desc) data.description = FLAGS.desc;
      if (FLAGS.coordinator) data.coordinator = FLAGS.coordinator;
      if (FLAGS.doc) data.docs = FLAGS.doc[0] === '-' ? [] : FLAGS.doc; // replaces the list; --doc - clears it
      if (FLAGS.resume) {
        if (!RESUME_POLICIES.includes(FLAGS.resume)) die(`--resume must be one of ${RESUME_POLICIES.join(', ')}`);
        data.resume = FLAGS.resume;
      }
      if (FLAGS['task-dirs'] !== undefined) {
        // a plan made before task directories opts in (src/workspace.mjs)
        if (!['on', 'off'].includes(FLAGS['task-dirs'])) die('--task-dirs must be on or off');
        data.task_dirs = FLAGS['task-dirs'] === 'on';
      }
      if (FLAGS['parent-review'] !== undefined) {
        // §5.2: an older plan (its parents are containers) opts in to parent reviews
        if (!['on', 'off'].includes(FLAGS['parent-review'])) die('--parent-review must be on or off');
        data.parent_review = FLAGS['parent-review'] === 'on';
      }
      const hasHarness = ['harness', 'coordinator-model', 'coordinator-thinking', 'agent-model', 'agent-thinking'].some((k) => FLAGS[k] !== undefined);
      if (!Object.keys(data).length && !hasHarness) die('nothing to update');
      let before;
      const { state } = transact(root, planId, actor, (st) => {
        if (data.parent_review && st.status !== 'active' && !FLAGS.force) die(`the plan is ${st.status}: parent reviews are for a plan still running (use --force)`);
        before = st;
        if (hasHarness) data.harness = harnessFromFlags(st.harness); // onto what the plan has
        return [{ type: 'plan.updated', data }];
      });
      const toReview = state.order.filter((id) => state.tasks[id].children.length && state.tasks[id].status === 'review' && before.tasks[id].status !== 'review');
      return out({ ok: true, review: toReview, ...(data.harness ? { harness: state.harness } : {}) }, `plan updated${data.harness ? ` · harness: ${harnessText(state.harness) || 'none (the launcher’s default)'}` : ''}${toReview.length ? `; in review now (their subtasks are done): ${toReview.join(', ')}` : ''}`);
    }
    if (sub === 'ask') {
      // a coordinator's question to its person (docs/team-plans.md): a Q item of its own, for
      // them alone; answered (or by their next note on the plan), dropped with a reason, or
      // replaced (--instead Q3: that one is dropped)
      const { root, planId, actor } = ctx();
      const message = textArg(pos) || FLAGS.message;
      if (!message) die('usage: atf plan ask "<question>" [--instead Q3]');
      if (!['coordinator', 'human'].includes(actor.role) && !FLAGS.force) die('atf plan ask is the coordinator\'s (as an agent: atf block <task> --for human -m "…")');
      let id;
      const { state } = transact(root, planId, actor, (st) => {
        id = `Q${st.forder.length + 1}`;
        const me = st.shared ? currentPerson(root)?.email ?? null : null;
        // (a coordinator with a focus: about its task, linked to it)
        const links = actor.focus && st.tasks[actor.focus] ? [{ rel: 'raised-by', to: actor.focus }] : [];
        return [...insteadOf(st, id), { type: 'question.asked', data: { id, message, for: me ?? HUMAN, own: true, links } }];
      });
      const q = state.fquestions[id];
      return out({ ok: true, question: q }, `${bold(id)} asked ${q.for === HUMAN ? 'the human' : shown(q.for)} ${dim(`(shown under "needs you"; their answer wakes you. No longer needed: atf question drop ${id} -m "<why>"; asking again: atf plan ask "…" --instead ${id})`)}`);
    }
    if (sub === 'note' || sub === 'reply' || sub === 'checkpoint') {
      // plan-level notes: `ask` = a question for the human about the whole plan;
      // `checkpoint` = where the plan stands (the coordinator's handoff to its next session)
      const { root, planId, actor } = ctx();
      if (sub === 'reply' && actor.role !== 'coordinator') die('atf plan reply is for the coordinator');
      const relay = sub === 'note' ? relayed(actor) : FLAGS.relay !== undefined ? die('--relay applies to plan note') : null;
      const message = textArg(pos) || FLAGS.message || relay?.quote;
      if (!message) die(`usage: atf plan ${sub} "<text>"${sub === 'note' ? ' [--kind info|question|decision|warning|checkpoint] [--for human] [--relay "<the human\'s words>"]' : ''}`);
      const kind = sub === 'reply' ? 'reply' : sub === 'checkpoint' ? 'checkpoint' : FLAGS.kind || (relay ? 'decision' : 'info');
      if (!NOTE_KINDS.includes(kind)) die(`--kind must be one of ${NOTE_KINDS.join(', ')}`);
      const forWho = sub === 'reply' ? 'human' : FLAGS.for;
      if (forWho && !BLOCK_FOR.includes(forWho)) die(`--for must be one of ${BLOCK_FOR.join(', ')}`);
      // a coordinator with a focus: its checkpoint is its task's (its implementation plan)
      if (sub === 'checkpoint' && actor.focus) {
        const st = loadPlan(root, planId);
        if (st.tasks[actor.focus]) {
          transact(root, planId, actor, () => [{ type: 'task.note', task: actor.focus, data: { kind: 'checkpoint', message } }]);
          return out({ ok: true, task: actor.focus }, dim(`checkpoint on ${actor.focus} (your focus)`));
        }
      }
      transact(root, planId, actor, () => [{ type: 'plan.note', data: { kind, message, ...(forWho ? { for: forWho } : {}), ...(relay ? { relayed: relay } : {}) } }]);
      return out({ ok: true }, sub === 'reply' ? `told the human ${dim('(for their information, shown with the plan until they read it)')}` : dim('ok'));
    }
    if (sub === 'session') {
      // the coordinator's session, so the plan can be resumed with it (launchers record it)
      const { root, planId, actor } = ctx();
      if (!pos[0]) die('usage: atf plan session <ref> [--kind K] [--for ACTOR]');
      transact(root, planId, actor, () => [{ type: 'plan.session', data: { ref: pos[0], ...(FLAGS.kind ? { kind: FLAGS.kind } : {}), ...(FLAGS.for ? { actor: FLAGS.for } : {}) } }]);
      return out({ ok: true }, dim('ok'));
    }
    if (sub === 'status') {
      const { root, planId, actor } = ctx();
      if (!PLAN_STATUSES.includes(pos[0])) die(`plan status must be one of ${PLAN_STATUSES.join(', ')}`);
      // closing a plan is the human's decision: an agent (the coordinator) records theirs
      const relay = relayed(actor);
      const closing = !['active', 'paused'].includes(pos[0]);
      const reopening = pos[0] === 'active' && ['completed', 'failed', 'cancelled'].includes(loadPlan(root, planId).status);
      if (pos[0] === 'paused' && loadPlan(root, planId).shared) die(SHARED_NO_PAUSE(loadPlan(root, planId).title));
      if (closing && !relay && actor.id !== HUMAN && actor.role !== 'human' && !FLAGS.force)
        die(`closing the plan is the human's decision: ask them (in your chat) whether to set it ${pos[0]}; when they agree, record it: atf plan status ${pos[0]} --relay "<their words>" -m "<summary>". They can also close it themselves (the board: c).`);
      transact(root, planId, actor, () => [{ type: 'plan.status', data: { status: pos[0], ...(FLAGS.message || relay ? { message: FLAGS.message || relay.quote } : {}), ...(relay ? { relayed: relay } : {}) } }]);
      // closed: its task directories here are offered (they can all go now, open tasks' too)
      const left = closing ? leftOnDisk(root, loadPlan(root, planId)) : null;
      // reopened: its open tasks' directories removed at closing made again (src/workspace.mjs)
      const back = reopening ? remakeTaskDirs(root, planId, loadPlan(root, planId), { email: currentPerson(root)?.email ?? null }) : null;
      if (back) return out({ ok: true, ...back }, [`plan ${planId}: ${pos[0]}`, ...(remadeText(back) ? [dim(remadeText(back))] : [])].join('\n'));
      return out({ ok: true, ...(left ? { disk: left } : {}) }, [`plan ${planId}: ${pos[0]}`, ...(left ? [dim(`${left.count} task director${left.count > 1 ? 'ies' : 'y'} still here (${humanSize(left.size)}): ${left.canGo ? `atf disk remove --can-go frees ${humanSize(left.goes)}${left.canGo < left.count ? ` (${left.count - left.canGo} stay${left.count - left.canGo > 1 ? '' : 's'}: atf disk says why)` : ''}` : 'they stay for now (atf disk says why)'}`)] : [])].join('\n'));
    }
    die(`unknown plan subcommand: ${sub}`);
  },

  disk(pos) {
    // what a plan takes on this devpod (docs/team-plans.md, Leaving, putting away, disk): its
    // task directories with their size and whether each can go; --all: every plan here and
    // the shared clones. remove: task directories, only what can be rebuilt (without --yes:
    // what it would do)
    const [what = 'list', ...rest] = pos;
    const cwds = processCwds();
    const stateOf = (x) => (!x.here ? dim('not on this devpod') : !x.finished && !x.closed && !x.canGo ? dim(`open (${x.status}): its agent works here${x.holds.length ? ` (${x.holds.join('; ')})` : `; atf disk remove ${x.task} --open, or put the plan away`}`) : x.canGo ? green(`can go${x.repos.length ? ` (${[...new Set(x.repos.map((r) => ({ merged: 'merged', pushed: 'pushed', local: 'committed, not pushed: kept on its branch' })[r.state]))].join(', ')})` : ''}`) : red(`stays: ${x.holds.join('; ')}`));
    const rowOf = (x) => `  ${bold(x.task)} ${x.name} ${dim(`· ${x.status} · ${x.here ? humanSize(x.size) : '-'}`)} · ${stateOf(x)}${x.kept.length ? dim(` · kept aside when removed: ${x.kept.map((k) => k.path).join(', ')}`) : ''}`;
    if (what === 'remove') {
      const { root, planId, actor } = ctx();
      takeInFoundQuietly(root, planId, actor); // before any cleanup: what was cloned behind ATF's back is known
      const st = loadPlan(root, planId);
      const all = planDisk(root, st, { cwds, open: !!FLAGS.open }).filter((x) => x.here);
      const ids = rest.map((p) => canonItem(st, p) ?? die(`unknown task: ${p}`));
      // a task's parts work in its directory: the directory is the unit, named by its task
      const targets = FLAGS['can-go'] ? all.filter((x) => x.canGo) : ids.map((id) => all.find((x) => x.task === id) ?? die(`${id} has no task directory on this devpod`));
      if (!targets.length) return out({ ok: true, dirs: [] }, dim(FLAGS['can-go'] ? 'no task directories that can go (finished tasks; an open one: by name, with --open)' : 'atf disk remove <task>… [--open] | --can-go [--yes]'));
      const res = [];
      for (const x of targets) {
        if (!FLAGS.yes || !x.canGo) {
          res.push(x);
          continue;
        }
        try {
          res.push({ ...x, ...removeTaskDir(x.dir, { projDir: path.dirname(root), cwds }) });
        } catch (e) {
          res.push({ ...x, error: e.message });
        }
      }
      const ok = res.every((x) => x.canGo && !x.error);
      if (FLAGS.yes && !ok) process.exitCode = 1;
      const freed = res.reduce((n, x) => n + (x.removed ? x.freed : 0), 0);
      return out(
        { ok, dry: !FLAGS.yes, dirs: res, freed },
        [
          ...res.map((x) => (x.removed ? `  ${green('✓')} ${bold(x.task)} ${x.name} ${dim(`removed, ${humanSize(x.freed)} freed${x.keptAt ? `; ${x.kept.map((k) => k.path).join(', ')} in ${path.relative(path.dirname(root), x.keptAt)}` : ''}`)}` : rowOf(x))),
          FLAGS.yes ? (freed ? green(`${humanSize(freed)} freed. ${['completed', 'failed', 'cancelled'].includes(st.status) ? 'Reopening the plan brings its open tasks\' back' : 'A directory comes back when someone starts on its task (atf workspace <task>)'}`) : '') : dim('with --yes: removed (their branches stay in the clones; atf workspace <task> makes one again)'),
        ].filter(Boolean).join('\n'),
      );
    }
    if (what !== 'list') die(`atf disk [--all] | atf disk remove <task>… | --can-go [--yes]: not ${what}`);
    // the plans: this one, or every plan on this devpod
    const plans = [];
    const here = (() => {
      try {
        return FLAGS.all ? null : ctx();
      } catch {
        return null;
      }
    })();
    if (here?.planId) takeInFoundQuietly(here.root, here.planId, here.actor);
    if (here?.planId) plans.push({ root: here.root, id: here.planId, st: loadPlan(here.root, here.planId) });
    else
      for (const root of knownRoots())
        for (const id of listPlanIds(root))
          try {
            plans.push({ root, id, st: loadPlan(root, id) });
          } catch {}
    const json = { plans: [], shared: null };
    const L = [];
    for (const p of plans) {
      const dirs = planDisk(p.root, p.st, { cwds });
      const clones = ownClones(path.dirname(p.root), p.st).map((c) => ({ ...c, size: sizeOf(c.at) }));
      json.plans.push({ root: p.root, plan: p.id, title: p.st.meta?.title ?? null, dirs, clones });
      if (!dirs.length && !clones.length && plans.length > 1) continue;
      const total = dirs.reduce((n, x) => n + x.size, 0) + clones.reduce((n, c) => n + c.size, 0);
      L.push(`${bold(p.id)} ${dim(`${p.st.meta?.title ?? ''} · ${path.dirname(p.root)} · ${humanSize(total)}`)}`);
      if (dirs.length) L.push(...dirs.map(rowOf));
      else L.push(dim('  no task directories'));
      if (clones.length) L.push(...clones.map((c) => `  ${yellow('clone')} ${path.relative(path.dirname(p.root), c.at)} ${dim(`· ${humanSize(c.size)} · its own: atf plan repo hand-over gives it to the shared one`)}`));
    }
    if (FLAGS.all || !here?.planId) {
      json.shared = sharedDisk();
      if (json.shared.length) {
        L.push('', `${bold('shared clones')} ${dim(`${reposDir()} · ${humanSize(json.shared.reduce((n, s) => n + s.size, 0))}`)}`);
        for (const s of json.shared) L.push(`  ${s.key} ${dim(`· ${humanSize(s.size)} · ${s.worktrees.length} task director${s.worktrees.length === 1 ? 'y' : 'ies'}${s.fetched ? ` · fetched ${ago(new Date(s.fetched).toISOString())}` : ''}`)}`);
      }
    }
    const canGo = json.plans.flatMap((p) => p.dirs).filter((x) => x.here && x.canGo);
    if (canGo.length) L.push('', dim(`${canGo.length} task director${canGo.length === 1 ? 'y' : 'ies'} can go (${humanSize(canGo.reduce((n, x) => n + x.size, 0))}): atf disk remove <task>… | --can-go`));
    return out(json, L.join('\n') || dim('nothing on this devpod'));
  },
  workspace(pos) {
    // a directory per task (docs/team-plans.md): a worktree per repository, one branch
    const { root, planId, actor } = ctx();
    const st = loadPlan(root, planId);
    view(st);
    const id = pos[0] ? canonItem(st, pos[0]) : null;
    if (!id) {
      const { list, shared } = workspacesOf(st, root);
      return out({ workspaces: list, shared }, renderWorkspaces(st, root) || dim('no task directories (atf workspace <task> --repo <repository>)'));
    }
    const t = st.tasks[id] ?? die(`unknown task: ${pos[0]}`);
    const repos = FLAGS.repo ? (Array.isArray(FLAGS.repo) ? FLAGS.repo : [FLAGS.repo]) : [];
    const own = t.workspace;
    if (!own) {
      const up = workspaceOf(st, id);
      if (up && !repos.length) return out({ task: id, in: up.task, dir: workspaceDir(root, up) }, FLAGS.path ? workspaceDir(root, up) : `${id} works in ${up.task}'s directory: ${workspaceDir(root, up)}`);
      if (!repos.length) die(`${id} has no directory: atf workspace ${id} --repo <repository> [--repo …] (a worktree of each, on one branch)`);
    }
    if (FLAGS.path && !repos.length) return out({ dir: workspaceDir(root, own) }, workspaceDir(root, own));
    let r;
    try {
      r = makeWorkspace({ root, planId, task: t, recorded: own ?? null, repos, branch: FLAGS.branch ?? null, base: FLAGS.base ?? null });
    } catch (e) {
      die(String(e.message).split('\n')[0]);
    }
    const changed = JSON.stringify(own ? { name: own.name, branch: own.branch, repos: own.repos } : null) !== JSON.stringify(r.record);
    if (changed) transact(root, planId, actor, () => [{ type: 'task.workspace', task: id, data: r.record }]);
    return out(
      { task: id, ...r },
      [
        `${bold(id)} ${r.dir} ${dim(`branch ${r.record.branch}`)}`,
        ...r.made.map((m) => `  ${green('✓')} ${m.name} ${dim(m.how)}`),
        ...(r.restored.length ? [`  ${green('✓')} set aside before, back: ${r.restored.join(', ')}`] : []),
        ...(r.stillKept.length ? [yellow(`  still in ${path.join(path.dirname(root), '.atf', 'kept', path.basename(r.dir))} (there already, or its repository not made): ${r.stillKept.join(', ')}`)] : []),
        ...r.missing.map((m) => `  ${yellow('✗')} ${m.name} ${dim(`${m.url} could not be cloned (${m.error ?? "no access"}): check you can reach it, or atf workspace ${id} --repo <a clone of it>`)}`),
        dim(`agents for ${id} and its subtasks start here`),
      ].join('\n'),
    );
  },

  async sync() {
    // the sync process in the foreground (atf-web and the session daemon run it themselves)
    if (!teamEnabled()) die(`atf sync: ${TEAM_OFF}`);
    const other = syncRunning();
    if (other) return out({ ok: false, running: other }, `the sync process runs already (pid ${other})`);
    const say = (m) => process.stdout.write(`${new Date().toLocaleTimeString()} ${m}\n`);
    const s = startSync({ log: say, ...(process.env.ATF_SYNC_RESCAN_MS ? { rescanMs: Number(process.env.ATF_SYNC_RESCAN_MS) } : {}) });
    if (!s) return out({ ok: false }, 'the sync process runs already');
    // it runs until ctrl-c, shared plans or not: its timers do not keep a process alive (atf-web
    // runs it too), and a plan shared or joined later is picked up by its next look (10 s)
    const alive = setInterval(() => {}, 1 << 30);
    await s.ready;
    say(s.entries.size ? `syncing ${s.entries.size} shared plan(s); ctrl-c ends` : 'no shared plan yet: one shared or joined is synced from then on; ctrl-c ends');
    await new Promise((res) => process.once('SIGINT', res).once('SIGTERM', res));
    clearInterval(alive);
    await s.stop();
    process.exit(0);
  },

  async backup(pos) {
    // backing up your private plans (docs/team-plans.md, src/backup.mjs): opt-in, encrypted
    // here for the team's database; the passphrase is asked only when you turn it on
    const sub = pos.shift() || 'status';
    const agent = process.env.ATF_ROLE && process.env.ATF_ROLE !== 'human';
    if (agent && ['on', 'off', 'passphrase', 'restore'].includes(sub)) die(`backing up, what is left out of it, and its passphrase are your person's own: they run atf backup ${sub} in their shell`);
    const to = FLAGS.to || backupSettings().to || 'postgres';
    const person = keyPerson(to) ?? currentPerson(process.cwd())?.email ?? null; // as turned on, else you here
    const root = findRoot();
    // a plan as named: its id, or its id without the random end when only one has it
    const planHere = (name) => {
      const ids = listPlanIds(root);
      if (ids.includes(name)) return name;
      const like = ids.filter((id) => id.replace(/-[0-9a-f]{4}$/, '') === name);
      if (like.length === 1) return like[0];
      die(like.length ? `${name}: more than one plan (${like.join(', ')}): name one by its id` : `no plan ${name} in this project (${root}): ${ids.length ? `its plans: ${ids.join(', ')}` : 'it has none'}`);
    };
    // a plan named: left out, or taken in again (its own backup.json)
    if ((sub === 'on' || sub === 'off') && pos[0]) {
      if (!root) die('not in an ATF project');
      const id = planHere(pos[0]);
      if (isShared(root, id)) die(`${id} is shared: the team's database holds it already, it is not backed up`);
      setLeftOut(root, id, sub === 'off');
      return out({ ok: true, plan: id, leftOut: sub === 'off' }, sub === 'off' ? `${id} is left out of backing up: nothing more of it goes (what is backed up stays)` : `${id} is backed up again${backupOn() ? '' : ' (when backing up is on: atf backup on)'}`);
    }
    if (sub === 'restore') {
      // your backed-up plans on this devpod (a new one): listed by title; one, or --all,
      // brought back as private plans; the passphrase first when the key is not here
      const target = await backupTarget(to, { person }).catch((e) => die(e.message));
      try {
        const rec = await target.getKey();
        if (!rec) die('nothing is backed up: backing up was never turned on (atf backup on)');
        let key = keyHere(to);
        if (!key || fingerprint(key) !== rec.fingerprint) {
          await turnOn(target, askSecret); // unlocks the key (asks for the passphrase), on from here
          key = keyHere(to);
        }
        const plans = await backedUpPlans(target, key);
        const here = (id) => (root && listPlanIds(root).includes(id) ? root : null);
        const want = FLAGS.all ? plans.filter((x) => !here(x.id)) : pos[0] ? plans.filter((x) => x.id === pos[0]) : null;
        if (!want) {
          const rows = plans.map((x) => ({ ...x, here: !!here(x.id) }));
          return out(
            { ok: true, plans: rows },
            rows.length
              ? [bold('backed up') + dim(' (atf backup restore <plan> | --all [--dir <folder>])'), ...rows.map((x) => `  ${x.id}  ${x.title}${dim(` · ${x.status ?? '?'} · ${x.events} events${x.at ? ` · ${x.at}` : ''}`)}${x.here ? green(' · here') : ''}`)].join('\n')
              : 'nothing backed up yet',
          );
        }
        if (pos[0] && !want.length) die(`no backed-up plan ${pos[0]} (atf backup restore: the list)`);
        const done = [];
        for (const x of want) done.push(await restorePlan(target, key, { id: x.id, title: x.title, dir: FLAGS.dir ?? null, current: want.length === 1 }));
        return out(
          { ok: true, restored: done },
          done.length
            ? done.map((r) => `${r.title} (${r.id}) is back in ${r.dir}: its log and documents; backing it up goes on. Task directories come with \`atf workspace <task>\``).join('\n')
            : 'all of them are here already',
        );
      } catch (e) {
        die(e.message);
      } finally {
        await target.close();
      }
    }
    if (sub === 'now') {
      // the private plans here, synced now (the sync process does it all along)
      if (!backupOn()) die('backing up is off: atf backup on');
      const key = keyHere(to);
      if (!key) die('no key on this devpod: atf backup on (asks for your passphrase)');
      if (!root) die('not in an ATF project');
      const named = FLAGS.plan || pos[0];
      const ids = named ? [planHere(named)] : listPlanIds(root).filter((id) => backedUp(root, id));
      const target = await backupTarget(to, { person }).catch((e) => die(e.message));
      const remote = backupRemote(target, key);
      const res = [];
      try {
        for (const id of ids) {
          if (!backedUp(root, id)) {
            res.push({ plan: id, ok: false, error: isShared(root, id) ? 'shared: not backed up' : 'left out, or put away' });
            continue;
          }
          const r = await syncShared(root, id, remote, resolveActor({ id: 'human', role: 'human' }), currentPerson(root));
          res.push({ plan: id, ok: r.ok, pushed: r.pushed ?? 0, fetched: r.fetched ?? 0, error: r.error ?? null });
        }
      } finally {
        await target.close();
      }
      return out({ ok: res.every((r) => r.ok), plans: res }, res.length ? res.map((r) => (r.ok ? `${r.plan}: backed up${r.pushed ? ` (${r.pushed} new)` : ''}${r.fetched ? `, ${r.fetched} from another devpod` : ''}` : red(`${r.plan}: ${r.error}`))).join('\n') : 'no private plan here to back up');
    }
    if (sub === 'on' || sub === 'passphrase') {
      const target = await backupTarget(to, { person }).catch((e) => die(e.message));
      try {
        const r = sub === 'on' ? await turnOn(target, askSecret) : await newPassphrase(target, askSecret);
        if (sub === 'passphrase') return out({ ok: true, ...r }, `a new passphrase for your backups (${r.where}): the same key, locked again; nothing re-encrypted`);
        return out(
          { ok: true, ...r, keyFile: keyFile() },
          r.first
            ? `backing up is on (${r.where}): your private plans' logs and documents, encrypted here; the key is kept in ${keyFile()} (only you can read it). There is no reset: a lost passphrase cannot be recovered, by ATF or by anyone; keep it in a password manager.`
            : `backing up is on (${r.where}), with the key set up before; it is kept in ${keyFile()}`,
        );
      } catch (e) {
        die(e.message);
      } finally {
        await target.close();
      }
    }
    if (sub === 'off') {
      // your private plans are no longer backed up; what is backed up stays, and the key here
      // (on again: no passphrase)
      setBackupSettings({ enabled: false });
      return out({ ok: true, enabled: false }, 'backing up is off: nothing more goes; what is backed up stays (atf backup on again: no passphrase asked on this devpod)');
    }
    if (sub === 'status') {
      const set = backupSettings();
      const r = { enabled: set.enabled === true, to, keyHere: !!keyHere(to), keyThere: null, matches: null, error: null };
      if (r.enabled || r.keyHere) {
        const target = await backupTarget(to, { person }).catch((e) => ((r.error = e.message), null));
        try {
          const rec = target && (await target.getKey());
          r.keyThere = target ? !!rec : null;
          r.where = target?.where;
          if (rec && r.keyHere) r.matches = fingerprint(keyHere(to)) === rec.fingerprint;
        } catch (e) {
          r.error = e.message;
        } finally {
          await target?.close();
        }
      }
      const lines = [
        r.enabled ? `${green('backing up is on')} (${r.where ?? to})` : `backing up is off${r.keyThere || r.keyHere ? ' (set up before: atf backup on)' : ' (atf backup on: your private plans, encrypted, to the team\'s database)'}`,
        ...(r.error ? [red(`not reachable: ${r.error}`)] : []),
        ...(r.matches === false ? [red('the key here is not the one there: atf backup on (asks for your passphrase)')] : []),
        ...(r.enabled && !r.keyHere ? [yellow('no key on this devpod: atf backup on (asks for your passphrase)')] : []),
      ];
      // the private plans here: backed up up to when, what is still only here
      const plans = root
        ? listPlanIds(root)
            .filter((id) => !isShared(root, id))
            .map((id) => {
              const st = syncState(root, id);
              return { plan: id, backedUp: backedUp(root, id), leftOut: leftOut(root, id), at: st.at, pending: backedUp(root, id) ? pendingOf(root, id).length : null, error: st.error, since: st.since };
            })
        : [];
      r.plans = plans;
      if (r.enabled)
        for (const x of plans)
          lines.push(
            x.leftOut
              ? dim(`  ${x.plan}: left out`)
              : !x.backedUp
                ? dim(`  ${x.plan}: put away here`)
                : x.error
                  ? yellow(`  ${x.plan}: not backed up since ${x.since} (${x.error})${x.pending ? `; ${x.pending} only here` : ''}`)
                  : `  ${x.plan}: ${x.at ? `backed up ${x.at}` : 'not yet'}${x.pending ? yellow(`; ${x.pending} only here`) : ''}`,
          );
      return out({ ok: true, ...r }, lines.join('\n'));
    }
    die('atf backup [status] | on [<plan>] [--to postgres] | off [<plan>] | now [--plan <id>] | restore [<plan> | --all] [--dir <folder>] | passphrase');
  },

  async team(pos) {
    // the team's Postgres (docs/team-plans.md, Storage): [team] in your config
    const sub = pos.shift() || 'check';
    if (sub === 'on' || sub === 'off') {
      // team mode (src/team.mjs): [team] enabled in your config
      const r = readConfigFile(userConfigDir());
      if (r.error) die(`${r.file}: ${r.error}`);
      const data = r.data ?? {};
      data.team = { ...(data.team ?? {}), enabled: sub === 'on' };
      const file = writeConfigFile(userConfigDir(), data, 'config', r.file ? '' : "# Your settings (atf config shows the files in use)\n\n");
      const env = process.env.ATF_TEAM ? ` (ATF_TEAM=${process.env.ATF_TEAM} in this shell is over it)` : '';
      return out({ ok: true, enabled: sub === 'on', file }, sub === 'on' ? `team mode on (${file})${env}: shared plans sync; atf team check tries the team's server` : `team mode off (${file})${env}: nothing is shared, joined or synced; shared plans stay here as they are`);
    }
    const pg = await import('../src/remotes/postgres.mjs');
    if (sub === 'setup') {
      // what someone allowed to create tables runs once per team (psql -f, or paste it)
      return process.stdout.write(pg.schemaSql());
    }
    if (sub === 'check') {
      // the first contact: who the database says you are, how far it is, whether it tells of new events
      const steps = [];
      const step = (ok, what) => (steps.push({ ok, what }), process.stdout.write(FLAGS.json ? '' : `${ok ? green('✓') : red('✗')} ${what}\n`));
      step(teamEnabled(), teamEnabled() ? 'team mode is on' : TEAM_OFF);
      let s = null;
      try {
        s = pg.pgSettings({ host: FLAGS.host, port: FLAGS.port, database: FLAGS.database, user: FLAGS.user, ssl: FLAGS.ssl });
      } catch (e) {
        step(false, e.message); // not set up yet: the secret scan is still said below
      }
      let c = null;
      if (s) try {
        let t0 = Date.now();
        const token = await pg.fetchToken(s);
        step(true, `token_command printed a token (${token.length} characters, ${Date.now() - t0} ms)`);
        t0 = Date.now();
        let heard = null;
        const { connect } = await import('../src/pg/client.mjs');
        c = await connect({ host: s.host, port: Number(s.port ?? 5432), user: s.user, database: s.database ?? 'postgres', password: token, ssl: s.ssl, ...(s.ca ? { ca: fs.readFileSync(s.ca) } : {}), onNotify: (ch, p) => (heard = p) });
        step(true, `connected to ${s.host} as ${s.user} (${s.ssl ?? 'verify-full'}, ${Date.now() - t0} ms)`);
        t0 = Date.now();
        await c.query('select 1');
        step(true, `a round trip: ${Date.now() - t0} ms`);
        const who = (await c.query("select session_user::text as role, (select atf_person()) as person, to_regclass('atf_events') is not null as schema")).rows[0];
        step(!!who.person, who.person ? `ATF knows you as ${who.person}` : `the database does not know who ${who.role} is in ATF: atf_people, or a role named by email`);
        step(who.schema, who.schema ? 'the ATF tables are there' : 'no ATF tables yet: atf team setup (once per team)');
        await c.listen('atf_check');
        await c.query("select pg_notify('atf_check', 'hello')");
        await new Promise((r) => setTimeout(r, 300));
        step(heard === 'hello', heard === 'hello' ? 'LISTEN/NOTIFY works: new events arrive at once' : 'no notification arrived: events would only come in by catching up');
      } catch (e) {
        step(false, e.message);
      } finally {
        c?.close();
      }
      // what this devpod shares is checked for secrets first (src/secrets.mjs)
      const mode = scanMode();
      if (mode === 'gitleaks') step(true, `gitleaks ${gitleaksVersion()}: documents, recorded writes and events are checked for secrets (gitleaks and ATF's own patterns)`);
      else if (mode === 'patterns') step(true, `no gitleaks; you chose ATF's own patterns alone (secret_scan = "patterns"): fewer secrets are recognised`);
      else step(false, 'gitleaks is not installed: documents and recorded writes stay on this devpod, not shared (install gitleaks, or choose ATF\'s own patterns alone: [team] secret_scan = "patterns")');
      const own = pg.teamConfig().secret_patterns;
      const bad = (Array.isArray(own) ? own : []).filter((x) => {
        try {
          new RegExp(x);
          return false;
        } catch {
          return true;
        }
      });
      if (bad.length) step(false, `[team] secret_patterns: not a regular expression: ${bad.join(', ')}`);
      if (Array.isArray(own) && own.length - bad.length > 0) step(true, `your team's own patterns: ${own.length - bad.length}, checked too`);
      if (FLAGS.json) return out({ ok: steps.every((x) => x.ok), steps });
      process.exitCode = steps.every((x) => x.ok) ? 0 : 1;
      return;
    }
    die('atf team check | setup');
  },

  conflict(pos) {
    // what two people changed at once while out of sync (src/sync.mjs): shown, never resolved by ATF
    const sub = pos.shift() || 'list';
    const { root, planId, actor } = ctx();
    const st = loadPlan(root, planId);
    view(st);
    const all = Object.values(st.conflicts ?? {});
    if (sub === 'list') {
      const open = FLAGS.all ? all : all.filter((c) => c.status === 'open');
      return out(
        open,
        open.length
          ? open.map((c) => `${bold(c.id)} ${c.item} ${dim(`${c.persons.map((p) => shown(p)).join(' and ')} · ${ago(c.ts)}${c.status === 'open' ? '' : ' · settled'}`)}${c.note ? `\n  ${c.note}` : ''}`).join('\n')
          : dim('no conflicts'),
      );
    }
    if (sub === 'show') {
      const c = st.conflicts?.[String(pos[0] ?? '').toUpperCase()] ?? die(`unknown conflict: ${pos[0] ?? '(none given)'} (atf conflict list)`);
      const evs = readEvents(root, planId).filter((e) => c.events.includes(e.id));
      return out({ ...c, events: evs }, [`${bold(c.id)} ${c.item}: changed by ${c.persons.map((p) => shown(p)).join(' and ')} at the same time, out of sync`, ...evs.map((e) => '  ' + renderEvent(e)), c.status === 'open' ? dim('check it is as it should be, then: atf conflict resolve ' + c.id + ' [-m "what you did"]') : dim(`settled${c.note ? ': ' + c.note : ''}`)].join('\n'));
    }
    if (sub === 'resolve') {
      const id = String(pos[0] ?? '').toUpperCase();
      const r = humanAction(root, planId, 'resolve-conflict', { id, message: FLAGS.message }, actor);
      if (!r.ok) die(r.message);
      return out({ ok: true, id }, r.message);
    }
    die(`atf conflict list [--all] | show <C> | resolve <C> [-m "…"]`);
  },

  question(pos) {
    // plan questions (docs/team-plans.md): the team's, with an id (Q1); for a person
    // or nobody's until someone takes them up; each answered on its own
    const sub = pos.shift() || 'list';
    const { root, planId, actor } = ctx();
    const qOf = (st, id) => st.fquestions[canonItem(st, id)] ?? die(`unknown question: ${id ?? '(none given)'} (atf question list)`);
    // a person: an email, a short name you gave ([people] in your config), or human (you)
    const forArg = (v) => (v === undefined ? undefined : v === '-' || v === '' || v === true ? null : resolvePerson(String(v)));
    if (sub === 'list') {
      const st = loadPlan(root, planId);
      const qs = st.forder.map((id) => st.fquestions[id]).filter((q) => FLAGS.all || q.status === 'open');
      return out(qs, qs.length ? qs.map((q) => renderQuestionLine(q)).join('\n') : dim(FLAGS.all ? 'no questions' : 'no open questions (--all: answered ones too)'));
    }
    if (sub === 'show') {
      const st = loadPlan(root, planId);
      const q = qOf(st, pos[0]);
      return out(q, renderQuestion(q, st));
    }
    if (sub === 'ask') {
      const message = textArg(pos) || FLAGS.message;
      if (!message) die('usage: atf question ask "<question>" [--for WHO] [--link raised-by:T7]...');
      if (!['coordinator', 'human'].includes(actor.role) && !FLAGS.force) die('plan questions are asked by a coordinator or a person (as an agent: ask your coordinator, atf block <task> -m "…")');
      let id;
      const { state } = transact(root, planId, actor, (st) => {
        id = `Q${st.forder.length + 1}`;
        const links = linksFromFlags(st) ?? [];
        const who = forArg(FLAGS.for);
        return [...insteadOf(st, id), { type: 'question.asked', data: { id, message, ...(who ? { for: who } : {}), links } }];
      });
      return out({ ok: true, question: state.fquestions[id] }, renderQuestionLine(state.fquestions[id]));
    }
    let qid;
    const { state } = transact(root, planId, actor, (st) => {
      const q = qOf(st, pos.shift());
      qid = q.id;
      const relay = relayed(actor);
      const msg = textArg(pos) || FLAGS.message || relay?.quote;
      const extra = relay ? { relayed: relay } : {};
      if (sub === 'answer') {
        if (!msg) die('usage: atf question answer Q1 "<answer>" [--relay "<their words>"]');
        if (q.status !== 'open') die(`${q.id} is already ${q.status} (atf question reopen ${q.id})`);
        return [{ type: 'question.answered', data: { id: q.id, message: msg, ...extra } }];
      }
      if (sub === 'drop') {
        if (!msg) die(`usage: atf question drop ${q.id} -m "<why it no longer needs an answer>"`);
        if (q.status !== 'open') die(`${q.id} is already ${q.status}`);
        return [{ type: 'question.dropped', data: { id: q.id, message: msg, ...extra } }];
      }
      if (sub === 'reopen') {
        if (q.status === 'open') die(`${q.id} is open`);
        return [{ type: 'question.reopened', data: { id: q.id, ...(msg ? { message: msg } : {}), ...extra } }];
      }
      if (sub === 'for') {
        // who it is for: a person, or nobody (-): the team's until someone takes it up
        const who = forArg(pos[0] ?? FLAGS.for);
        if (who === undefined) die(`usage: atf question for ${q.id} <who|->`);
        return [{ type: 'question.updated', data: { id: q.id, for: who, ...(FLAGS.message ? { message: FLAGS.message } : {}) } }];
      }
      if (sub === 'link') {
        const links = linksFromFlags(st, q.id);
        if (!links) die(`usage: atf question link ${q.id} --link rel:ID... (replaces its links; --link - clears them)`);
        return [{ type: 'question.updated', data: { id: q.id, links } }];
      }
      die(`unknown question subcommand: ${sub} (ask, answer, for, link, drop, reopen, list, show)`);
    });
    const q = state.fquestions[qid];
    const waiting = state.order.filter((id) => state.tasks[id].status === 'blocked' && state.tasks[id].blocked_on.includes(q.id));
    out({ ok: true, question: q, ...(waiting.length && q.status !== 'open' ? { unblocks: waiting } : {}) }, renderQuestionLine(q) + (waiting.length && q.status !== 'open' ? dim(`\n${waiting.join(', ')} waited on it: can go on now`) : ''));
  },

  add(pos) {
    const { root, planId, actor } = ctx();
    const title = pos.join(' ');
    if (!title) die('task title required');
    let id;
    const { state } = transact(root, planId, actor, (st) => {
      const fields = taskFieldsFromFlags(FLAGS, st, FLAGS.id ?? null);
      id = FLAGS.id || nextTaskId(st, fields.parent ?? null);
      if (st.tasks[id]) die(`task exists: ${id}`);
      if (fields.deps?.includes(id)) die('task cannot depend on itself');
      const data = { title, ...fields };
      if (FLAGS.assign) data.assignee = resolvePerson(FLAGS.assign); // greg (a short name you gave) → greg@…
      if (FLAGS.for) {
        const who = resolvePerson(FLAGS.for);
        if (!String(who).includes('@')) die(`--for: a person (an email, or a name ATF knows), not ${FLAGS.for}`);
        data.holder = who;
      }
      // agents add tasks inside their own work package (to split work), not elsewhere
      if (!FLAGS.force && actor.role !== 'coordinator' && actor.role !== 'human') {
        const parent = data.parent && st.tasks[data.parent];
        if (!parent || parent.owner !== actor.id)
          die(`as ${actor.role} you can add tasks only inside your own work package (--parent <a task you own>); ask the coordinator for others, e.g. with a note (use --force)`);
      }
      const evs = [{ type: 'task.created', task: id, data }];
      rejectCycles(st, evs);
      return evs;
    });
    out({ ok: true, task: state.tasks[id] }, renderTaskLine(state.tasks[id], state));
  },

  edit(pos) {
    const { root, planId, actor } = ctx();
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      const data = taskFieldsFromFlags(FLAGS, st, t.id);
      if (!Object.keys(data).length) die('nothing to update');
      // outline ids: a task's id says where it sits; moving it would make the id lie
      if (st.outline_ids && data.parent !== undefined && (data.parent ?? null) !== (t.parent ?? null) && !FLAGS.force)
        die(`${t.id}'s id says where it sits in the plan, so it cannot move${data.parent ? ` under ${data.parent}` : ' to the top level'}: cancel it and add it again there (atf cancel ${t.id} -m "moved"; atf add "${t.title}" ${data.parent ? `--parent ${data.parent}` : ''} …), or --force to move it and keep its id`);
      const evs = [{ type: 'task.updated', task: t.id, data }];
      rejectCycles(st, evs);
      return evs;
    });
    const t = requireTask(state, pos[0]);
    out({ ok: true, task: t }, renderTaskLine(t, state));
  },

  assign(pos) {
    const { root, planId, actor } = ctx();
    const who = pos[1] === '-' || pos[1] === undefined ? null : resolvePerson(pos[1]);
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      return [{ type: 'task.assigned', task: t.id, data: { assignee: who } }];
    });
    const t = requireTask(state, pos[0]);
    view(state);
    out({ ok: true, task: t }, `${t.id} → ${who ? shown(who) : '(unassigned)'}`);
  },

  give(pos) {
    const { root, planId, actor } = ctx();
    if (!pos[0] || !pos[1]) die('usage: atf give <task> <person|nobody>');
    const to = pos[1] === 'nobody' || pos[1] === '-' ? null : resolvePerson(pos[1]);
    if (to && !String(to).includes('@')) die(`a person (an email, or a name ATF knows), not ${pos[1]}`);
    const me = currentPerson(root)?.email ?? null;
    let gave = { parts: [], others: [] };
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      if (!st.shared) die('only a shared plan has holders: everything here is yours');
      if (actor.role !== 'human' && t.holder !== me) die(`${t.id} is not your person's (${t.holder ? shown(t.holder) : 'nobody'}'s): only its holder gives it away`);
      if (t.holder === to) die(`${t.id} is already ${to ? shown(to) : 'nobody'}'s`);
      // with its parts nobody holds, as taking it
      gave = holdWithParts(st, t.id, to);
      return gave.events;
    });
    view(state);
    out({ ok: true, task: state.tasks[pos[0]], parts: gave.parts }, `${pos[0]} is ${to ? `${shown(to)}'s` : "nobody's"} now${partsSaid(gave, shown)}`);
  },

  take(pos) {
    const { root, planId, actor } = ctx();
    if (!pos[0]) die('usage: atf take <task>');
    // a person takes a task, or their coordinator when they told it to (--relay: their words;
    // nobody's only: taking one over from someone is the person's own act)
    if (!['human', 'coordinator'].includes(actor.role)) die('a task is taken by a person or their coordinator: ask your coordinator');
    const relay = relayed(actor);
    if (actor.role === 'coordinator' && !relay) die(`taking a task is your person's decision: only when they told you to, with their words (\`atf take ${pos[0]} --relay "<their words>"\`); else leave it open (they take it in atf-web)`);
    const me = currentPerson(root)?.email;
    if (!me) die('ATF does not know who you are: set git user.email, or [person] in your ATF config');
    // with its parts nobody holds: its holder shapes and runs all of it (others' stay theirs)
    let took = { parts: [], others: [] };
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      if (!st.shared) die('only a shared plan has holders: everything here is yours');
      if (t.holder === me) die(`${t.id} is already ${actor.role === 'human' ? 'yours' : `${shown(me)}'s`}`);
      if (TERMINAL.has(t.status)) die(`${t.id} is already ${t.status}`);
      if (t.holder && actor.role !== 'human') die(`${t.id} is ${shown(t.holder)}'s: taking it over is ${shown(me)}'s own decision (atf-web: Take over, or \`atf take ${t.id}\` in their shell); or ask ${shown(t.holder)} to give it (atf give)`);
      took = holdWithParts(st, t.id, me, relay ? { relayed: relay } : {});
      return took.events;
    });
    view(state);
    const t = state.tasks[pos[0]];
    out({ ok: true, task: t, parts: took.parts, others: Object.fromEntries(took.others) }, `${t.id} is ${actor.role === 'human' ? 'yours' : `${shown(me)}'s`} now${partsSaid(took, shown)}${t.taken ? ` (${shown(t.taken.from)} is told)` : ''}`);
  },

  next() {
    const { root, planId, actor } = ctx();
    let picked;
    const { state } = transact(root, planId, actor, (st) => {
      const ready = st.order.map((id) => st.tasks[id]).filter((t) => t.ready);
      // 1. tasks assigned to me, 2. unassigned tasks inside my work packages, 3. unowned tasks
      const mine = ready.filter((t) => t.assignee === actor.id);
      const pkg = ready.filter((t) => !t.assignee && t.owner === actor.id);
      const free = ready.filter((t) => !t.owner && !t.team); // the team's: taken up by a person, not picked
      const pool = (mine.length ? mine : pkg.length ? pkg : FLAGS.package ? [] : free).sort((a, b) => (b.priority || 0) - (a.priority || 0));
      picked = pool[0];
      if (!picked) return [];
      const evs = [];
      if (picked.assignee !== actor.id) evs.push({ type: 'task.assigned', task: picked.id, data: { assignee: actor.id } });
      evs.push({ type: 'task.status', task: picked.id, data: { status: 'in_progress', ...(FLAGS.message ? { message: FLAGS.message } : {}) } });
      return evs;
    });
    if (!picked) {
      const active = state.order.filter((id) => !TERMINAL.has(state.tasks[id].status));
      return out({ ok: true, task: null, remaining: active.length }, active.length ? 'no ready task for you right now' : 'all tasks finished');
    }
    const t = state.tasks[picked.id];
    out({ ok: true, task: t }, renderTask(t, state));
  },

  start: statusCmd('in_progress', false),
  block: statusCmd('blocked', true),
  review: statusCmd('review', true),
  done: statusCmd('done', true),
  fail: statusCmd('failed', true),
  cancel: statusCmd('cancelled', false),
  reopen: statusCmd('todo', false),

  feedback(pos) {
    // Review drafts: collect approvals / change requests / notes, then submit them in one go.
    const { root, planId, actor } = ctx();
    const sub = pos[0] || 'list';
    let items = readDrafts(root, planId, actor.id);
    const state = loadPlan(root, planId);
    if (['approve', 'change', 'note'].includes(sub)) {
      const t = requireTask(state, pos[1]);
      const message = textArg(pos.slice(2)) || FLAGS.message || '';
      if (sub !== 'approve' && !message) die(`usage: atf feedback ${sub} <task> "<text>" [--file F --line N]`);
      items.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), task: t.id, action: sub, message, ...(FLAGS.file ? { file: FLAGS.file } : {}), ...(FLAGS.line ? { line: Number(FLAGS.line) } : {}), ts: new Date().toISOString() });
      writeDrafts(root, planId, actor.id, items);
      return out({ ok: true, drafts: items }, `${dim('draft')} ${sub} ${t.id}${message ? ': ' + message : ''}  ${dim(`(${items.length} draft${items.length === 1 ? '' : 's'}; atf feedback submit sends them)`)}`);
    }
    if (sub === 'drop') {
      const keep = pos[1] ? items.filter((i) => i.task !== requireTask(state, pos[1]).id) : [];
      writeDrafts(root, planId, actor.id, keep);
      return out({ ok: true, dropped: items.length - keep.length }, `dropped ${items.length - keep.length} draft(s)`);
    }
    if (sub === 'submit') {
      if (!items.length) return out({ ok: true, submitted: 0 }, 'no drafts to submit');
      let summary = '';
      transact(root, planId, actor, (st) => {
        const r = reviewEvents(st, items, actor, { force: !!FLAGS.force });
        if (r.refused.length)
          die(`not submitted (drafts kept): ${r.refused.map((x) => `${x.action} ${x.task}: ${x.why}`).join('; ')}. Drop those drafts (atf feedback drop <task>) or use --force.`);
        summary = r.summary;
        return r.events;
      });
      writeDrafts(root, planId, actor.id, []);
      return out({ ok: true, submitted: items.length, summary }, summary);
    }
    if (sub !== 'list') die('usage: atf feedback [list|approve|change|note|drop|submit]');
    out(items, items.map((i) => `${dim(i.ts.slice(11, 16))} ${i.task.padEnd(4)} ${i.action === 'change' ? magenta('change ') : i.action === 'approve' ? green('approve') : 'note   '} ${i.message}${i.file ? dim(` ${i.file}${i.line ? ':' + i.line : ''}`) : ''}`).join('\n') || 'no drafts');
  },

  changes(pos) {
    // Request changes: send a task in review (or done) back to its owner with feedback.
    const { root, planId, actor } = ctx();
    const relay = relayed(actor);
    const msg = FLAGS.message;
    if (!msg) die(`-m "<what to change>" is required (be concrete; number the points)${relay ? ': your instructions to the next agent; the human\'s words go in --relay' : ''}`);
    if (actor.role === 'human' && !FLAGS.force) {
      // v2: the human's change request goes to the coordinator, which decides what happens
      transact(root, planId, actor, (st) => {
        const t = requireTask(st, pos[0]);
        const evs = [{ type: 'task.note', task: t.id, data: { kind: 'feedback', message: `change request: ${msg}` } }];
        if (st.status !== 'active') evs.push({ type: 'plan.status', data: { status: 'active', message: `reopened: changes requested on ${t.id}` } });
        return evs;
      });
      return out({ ok: true, for: 'coordinator' }, `${pos[0]} change request sent to the coordinator ${dim('(it decides: send it back, a follow-up task, or a plan change)')}`);
    }
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      // a new attempt with new instructions: after review, after done, and after an attempt
      // that failed or went the wrong way (blocked, or in progress with its agent gone)
      if (t.children.length && !FLAGS.force) die(`${t.id} is a parent task: send back the subtask that needs changes, or add one (\`atf add "…" --parent ${t.id}\`); either puts ${t.id} back to work (use --force)`);
      if (!['review', 'done', 'failed', 'blocked', 'in_progress'].includes(t.status) && !FLAGS.force) die(`${t.id} is ${t.status}; changes start a new attempt on a task in review, done, failed, blocked or in progress (use --force)`);
      if (t.status === 'in_progress' && actor.role !== 'coordinator' && !FLAGS.force) die(`${t.id} is in progress; only the coordinator stops an attempt that went the wrong way (use --force)`);
      // v2: the coordinator sends work back, also on behalf of another reviewer (the human
      // tells the coordinator what to change); approving stays the reviewer's
      const why = actor.role === 'coordinator' ? null : reviewRefusal(t, actor);
      if (why && !FLAGS.force) die(`${why} (use --force)`);
      // --fresh: the next attempt (only) starts from a clean agent
      const evs = [{ type: 'task.status', task: t.id, data: { status: 'todo', message: msg, changes: true, ...(FLAGS.fresh ? { fresh: true } : {}), ...(relay ? { relayed: relay } : {}) } }];
      if (st.status !== 'active') evs.push({ type: 'plan.status', data: { status: 'active', message: `reopened: changes requested on ${t.id}` } });
      return evs;
    });
    const t = requireTask(state, pos[0]);
    const prev = t.attempts[t.attempts.length - 2];
    out(
      { ok: true, task: t, attempt: t.attempts.length },
      `${t.id} ${magenta('↺ changes requested')}: attempt ${t.attempts.length}${prev?.ended ? dim(` (attempt ${prev.n} ${prev.ended.stopped ? `stopped while ${prev.ended.status}` : prev.ended.status})`) : ''}${t.owner ? ` → back to ${cyan(t.owner)}` : ''}${FLAGS.fresh ? dim(' · starts fresh') : ''}${t.status === 'todo' && prev?.ended?.stopped && prev.ended.status === 'in_progress' ? dim(' · its agent may still be running: stop it') : ''}`,
    );
  },

  release(pos) {
    const { root, planId, actor } = ctx();
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      if (!FLAGS.force && t.owner && t.owner !== actor.id && actor.role !== 'coordinator' && actor.role !== 'human')
        die(`${t.id} is ${t.assignee ? 'assigned to' : 'in a work package owned by'} ${t.owner}; only they or the coordinator can release it (use --force)`);
      const evs = [];
      if (t.status !== 'todo') evs.push({ type: 'task.status', task: t.id, data: { status: 'todo', ...(FLAGS.message ? { message: FLAGS.message } : {}) } });
      evs.push({ type: 'task.assigned', task: t.id, data: { assignee: null } });
      return evs;
    });
    out({ ok: true, task: requireTask(state, pos[0]) }, `${pos[0]} released`);
  },

  steps(pos) {
    // the parts of a task's work, declared when it starts (a new list replaces the old one;
    // steps with the same title keep their state); --add: more steps after the ones there
    // (work found while working: a step before it is done)
    const { root, planId, actor } = ctx();
    const titles = pos.slice(1).map((x) => String(x).trim()).filter(Boolean);
    if (!pos[0] || !titles.length) die('usage: atf steps <task> [--add] "<step>" "<step>" …');
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      if (t.children.length) die(`${t.id} has subtasks: steps are the parts of one task's work`);
      stepGuard(t, actor);
      const have = t.steps.map((x) => x.title);
      const list = FLAGS.add ? [...have, ...titles.filter((x) => !have.includes(x))] : titles;
      return [{ type: 'task.steps', task: t.id, data: { steps: list } }];
    });
    const t = requireTask(state, pos[0]);
    out({ ok: true, steps: t.steps }, stepsText(t));
  },

  step(pos) {
    // check a step off: atf step T3 2 [done|start|skip|todo] [-m note]
    const { root, planId, actor } = ctx();
    const word = { done: 'done', start: 'in_progress', started: 'in_progress', skip: 'skipped', skipped: 'skipped', todo: 'todo' };
    const status = word[pos[2] ?? 'done'];
    if (!pos[0] || !pos[1] || !status) die('usage: atf step <task> <n|title> [done|start|skip|todo] [-m note]');
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      stepGuard(t, actor);
      if (!t.steps.length) die(`${t.id} has no steps: declare them with atf steps ${t.id} "<step>" …`);
      const n = /^\d+$/.test(pos[1]) ? Number(pos[1]) : t.steps.findIndex((x) => x.title.toLowerCase() === String(pos[1]).toLowerCase()) + 1;
      if (!t.steps[n - 1]) die(`${t.id} has ${t.steps.length} steps: ${t.steps.map((x) => `${x.n}. ${x.title}`).join(', ')}`);
      return [{ type: 'task.step', task: t.id, data: { n, status, ...(FLAGS.message ? { message: FLAGS.message } : {}) } }];
    });
    const t = requireTask(state, pos[0]);
    // the last open step checked off while the task still runs: the work is either done, or
    // goes on in a step not declared yet (the board would show it all done)
    const open = t.steps.some((x) => x.status === 'todo' || x.status === 'in_progress');
    const hint =
      !open && t.status === 'in_progress'
        ? `\nAll steps of ${t.id} are done. Finished: atf done ${t.id} (or atf review ${t.id}). More to do: add it first, atf steps ${t.id} --add "<what you do now>".`
        : '';
    out({ ok: true, steps: t.steps, ...(hint ? { all_done: true } : {}) }, stepsText(t) + hint);
  },

  progress(pos) {
    const { root, planId, actor } = ctx();
    const message = textArg(pos.slice(1)) || FLAGS.message;
    const data = {};
    if (message) data.message = message;
    if (FLAGS.pct !== undefined) {
      data.percent = Number(FLAGS.pct);
      if (!Number.isFinite(data.percent)) die('--pct must be a number');
    }
    if (!Object.keys(data).length) die('progress needs a message and/or --pct');
    transact(root, planId, actor, (st) => [{ type: 'task.progress', task: requireTask(st, pos[0]).id, data }]);
    out({ ok: true }, dim('ok'));
  },

  note(pos) {
    const { root, planId, actor } = ctx();
    const relay = relayed(actor);
    const message = textArg(pos.slice(1)) || FLAGS.message || relay?.quote;
    if (!message) die('note message required');
    const kind = FLAGS.kind || (relay ? 'decision' : 'info');
    if (!NOTE_KINDS.includes(kind)) die(`--kind must be one of ${NOTE_KINDS.join(', ')}`);
    const { state } = transact(root, planId, actor, (st) => {
      const t = requireTask(st, pos[0]);
      // a checkpoint is the worker's: see statusCmd (a subagent in the coordinator's shell)
      if (kind === 'checkpoint' && actor.role === 'coordinator' && t.owner && t.owner !== actor.id && !FLAGS.force)
        die(`${t.id} is owned by ${t.owner}: if you are ${t.owner}, add \`--as ${t.owner}\` to every atf command (use --force)`);
      return [{ type: 'task.note', task: t.id, data: { message, kind, ...(relay ? { relayed: relay } : {}) } }];
    });
    const t = state.tasks[pos[0]];
    out({ ok: true, ...(relay ? { answered: !!t?.answered } : {}) }, relay ? `${pos[0]} ${dim('decision recorded as the human\'s (relayed)')}${t?.answered ? green(' · question answered') : ''}` : dim('ok'));
  },

  artifact(pos) {
    const { root, planId, actor } = ctx();
    if (!pos[1]) die('artifact ref required');
    const kind = FLAGS.kind || (fs.existsSync(pos[1]) ? 'file' : /^https?:/.test(pos[1]) ? 'url' : 'other');
    if (!ARTIFACT_KINDS.includes(kind) && !liveKind(kind)) die(`--kind must be one of ${ARTIFACT_KINDS.join(', ')}, or a live kind (atf live-kinds)`);
    // --live: a file the board watches while the task runs (§14); a relative path is
    // made absolute, so every frontend finds it whatever its own directory
    // a URL is not a file to watch (agents register pipeline pages so): an ordinary url artifact
    if (FLAGS.live && /^[a-z]+:\/\//.test(pos[1])) (FLAGS.live = false), (FLAGS.kind ||= 'url');
    const ref = FLAGS.live ? path.resolve(pos[1]) : pos[1];
    const data = { kind: FLAGS.live && !FLAGS.kind ? 'log' : kind, ref, ...(FLAGS.desc ? { description: FLAGS.desc } : {}), ...(FLAGS.live ? { live: true, since: new Date().toISOString() } : {}), ...(FLAGS.cwd ? { cwd: path.resolve(FLAGS.cwd) } : {}) };
    // a file: its repo and HEAD now, so its change can be read from here (§15, artifacts)
    if (data.kind === 'file' && !data.live) {
      const git = fileOrigin(pos[1]);
      if (git) data.git = git;
    }
    // a live file already registered on the task (e.g. by the harness hook): nothing to add
    transact(root, planId, actor, (st) => (data.live && requireTask(st, pos[0]).artifacts.some((a) => a.live && a.ref === ref) ? [] : [{ type: 'task.artifact', task: requireTask(st, pos[0]).id, data }]));
    out({ ok: true }, dim('ok'));
  },

  live(pos) {
    // §14: the live view of a task. Maven: test progress (modules, classes, failures)
    // against the previous run; other kinds: their output. --watch redraws every second
    // (q quits); --run <file> shows one recorded run.
    const { root, planId } = ctx();
    const STY = { bold, dim, red, green, yellow, cyan, magenta, gray: dim, 'bold red': (x) => bold(red(x)), 'bold green': (x) => bold(green(x)), 'bold yellow': (x) => bold(yellow(x)), 'bold cyan': (x) => bold(cyan(x)) };
    const seg = (l) => l.map(([x, st]) => (st && STY[st] ? STY[st](x) : x)).join('');
    const render = () => {
      const state = loadPlan(root, planId);
      const t = requireTask(state, pos[0]);
      const live = taskLive(t, activeRuns(root, planId));
      const W = process.stdout.columns || 100;
      const L = [`${bold(t.id)} ${t.title}  ${dim(t.status)}`];
      const pick = FLAGS.run ? live.all.find((a) => a.ref === path.resolve(FLAGS.run)) : null;
      const runs = pick ? [] : live.now;
      // every run is headed by its kind and whether it runs now or already ran: finished
      // runs stay in view, so it must be clear which is which
      const tag = (k, col) => col(inverse(` ${k} `.padEnd(Math.max(...[...live.now, ...live.recorded].map((a) => a.kind.length), 0) + 2)));
      const STATE = { ok: [green, '✓'], failed: [red, '✗'], waiting: [yellow, '⧖'], running: [cyan, '⚙'], gone: [dim, '–'], unknown: [String, '·'] };
      const ranHead = (a) => {
        const s = a.summary;
        const [col, g] = STATE[s.state] || STATE.unknown;
        const when = a.exit != null ? `finished ${ago(a.ts)} · took ${elapsed(0, a.duration_ms || 0)} · exit ${a.exit}` : a.live ? `live file${s.mtime ? `, written ${ago(new Date(s.mtime).toISOString())}` : ''}` : '';
        return `${col(g)} ${tag(a.kind, col)} ${dim(when)}\n  ${col(s.line)}`;
      };
      if (runs.length) L.push('', bold('now'));
      for (const r of runs) {
        const col = r.waiting ? yellow : cyan;
        L.push(`${col(r.waiting ? '⧖' : '⚙')} ${tag(r.kind, col)} ${dim(`${r.approval ? 'waiting for your approval' : r.waiting ? 'waiting' : 'running'} ${elapsed(r.since)}`)}`, `  ${r.summary.line}`, dim('  $ ' + String(r.cmd).split('\n')[0].slice(0, W - 6)));
        if (liveKind(r.kind)?.view) L.push(...liveView(r, r.summary, { width: W, full: true, active: true }).map(seg));
        else L.push(...(readTail(r.out, 16384) || '').split('\n').filter((x) => x.trim()).slice(-15).map((x) => dim('  │ ') + x.slice(0, W - 4)));
      }
      // nothing running: the chosen run, else the latest maven run, else the latest run
      const rec = pick || (!runs.length && (live.recorded.find((a) => a.kind !== 'log' && !a.live) || live.recorded[0])); // the newest build/tests/pipeline run (newest first), else the newest of all
      if (rec) {
        const s = rec.summary;
        L.push('', bold(rec.exit != null ? 'last run' : 'watched'), ranHead(rec));
        if (rec.cmd) L.push(dim('  $ ' + String(rec.cmd).split('\n')[0].slice(0, W - 6)));
        if (liveKind(rec.kind)?.view) L.push(...liveView(rec, s, { width: W, full: true }).map(seg));
        else L.push(...(readTail(rec.ref, 16384) || '').split('\n').filter((x) => x.trim()).slice(-15).map((x) => dim('  │ ') + x.slice(0, W - 4)));
        L.push('', dim(`output: ${rec.ref}`));
      }
      if (!runs.length && !rec) L.push('', dim('nothing live on this task yet: builds, tests and pipelines its agent runs show here'));
      // the other current runs, then (--all) the history: one line each
      const line = (a) => {
        const [col, g] = STATE[a.summary.state] || STATE.unknown;
        return `${col(g)} ${tag(a.kind, col)} ${a.summary.line}${a.exit != null ? dim(`  exit ${a.exit} · ${ago(a.ts)}`) : a.live ? dim('  live file') : ''}${dim('  --run ' + path.relative(process.cwd(), a.ref))}`;
      };
      const others = live.recorded.filter((a) => a !== rec);
      if (others.length) L.push('', bold('other runs and files'), ...others.map(line));
      if (FLAGS.all && live.earlier.length) L.push('', bold('earlier runs') + dim('  replaced by newer ones'), ...live.earlier.map(line));
      else if (live.earlier.length) L.push('', dim(`${earlierText(live)} (--all lists them)`));
      return L.join('\n');
    };
    // kinds that fetch data (refresh): fetch it before the one-shot view
    const first = taskLive(requireTask(loadPlan(root, planId), pos[0]), activeRuns(root, planId));
    return Promise.all([...first.now, ...first.all].map((x) => refreshLive(x).catch(() => null))).then(() => {
      if (!FLAGS.watch || FLAGS.json) return out(taskLive(requireTask(loadPlan(root, planId), pos[0]), activeRuns(root, planId)), render());
      enableAutoRefresh(); // redraws pick up new data as it arrives
      watchLive(render);
    });
  },

  agents() {
    // the agent definitions the plan's harness offers (docs/harness-settings-design.md): for
    // the coordinator to pick one per task (atf add|spawn --agent NAME)
    const root = findRoot();
    const { kind, why } = harnessHere(currentPlanState(root));
    const defs = [...agentsFor(root ? path.dirname(root) : process.cwd(), kind).values()].map(({ systemPrompt, ...d }) => d);
    out({ kind, agents: defs }, `${dim(`${kind}${why}:`)}\n${agentsText(defs, kind)}`);
  },

  models() {
    // the models the human offers the coordinator for the plan's harness: for it to pick one
    // per task (atf add|spawn --model NAME [--thinking L]); without one, the plan's or config's
    const s = currentPlanState(findRoot());
    const { kind, cfg, why } = harnessHere(s);
    const menu = modelMenu(cfg, kind);
    const levels = AGENT_KINDS[kind]?.levels || [];
    const plan = s?.harness?.kind === kind ? s.harness.agent || {} : {};
    const dflt = { model: plan.model || cfg[kind]?.agent?.model || null, thinking: plan.thinking || cfg[kind]?.agent?.thinking || null };
    const models = Object.entries(menu).map(([name, e]) => ({ name, model: e.model, thinking: e.thinking || null, use: e.use || '' }));
    const fmt = (m) => [m.model || '(the harness’s own)', m.thinking && `thinking ${m.thinking}`].filter(Boolean).join(', ');
    out({ kind, models, levels, default: dflt }, [
      dim(`${kind}${why}:`),
      ...(models.length ? models.map((m) => `${bold(m.name.padEnd(12))} ${fmt(m)}${m.use ? `\n${' '.repeat(13)}${m.use}` : ''}`) : [`no model menu for ${kind}: [sessions.${kind}.models] in ~/.config/atf/config.toml (herdr: [${kind}.models] in its plugin config)`]),
      '',
      dim(`without a choice: ${fmt(dflt)}${levels.length ? `  ·  thinking levels: ${levels.join(', ')}` : '  ·  no thinking levels'}`),
    ].join('\n'));
  },

  'live-kinds'() {
    // the live kinds: built-in and from plugins (~/.config/atf/live, $ATF_LIVE_PLUGINS)
    const k = liveKinds();
    out(k, [
      ...k.kinds.map((d) => `${bold(d.kind.padEnd(10))} ${d.source === 'built-in' ? dim('built-in') : cyan(d.source)}${d.replaces ? yellow(` (replaces ${d.replaces === 'built-in' ? 'the built-in' : d.replaces})`) : ''}${d.waiting ? yellow('  waiting') : ''}${d.record ? dim(`  recorded as ${d.record}`) : ''}\n           ${dim(d.has.join(' · '))}${d.description ? '\n           ' + d.description : ''}`),
      ...(k.errors.length ? ['', red('plugins that failed to load:'), ...k.errors.map((e) => `  ${e.file}: ${e.error}`)] : []),
      '',
      dim(`plugins: $ATF_LIVE_PLUGINS, ~/.config/atf/live/*.mjs  ·  trying one: atf live-try <kind|file.mjs> <output>`),
      dim(`writing one (a guide for agents too): ${path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'live-plugins.md')}`),
      dim(`examples: ${path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'live-plugins')}`),
    ].join('\n'));
  },

  async 'live-try'(pos) {
    // try a kind (or a plugin file) on a saved output, without an agent: match, summarize,
    // refresh, view, open, as the board would. For writing plugins (docs/live-plugins.md).
    if (!pos[0] || !pos[1]) die('usage: atf live-try <kind|plugin.mjs> <output-file> [--cmd C] [--cwd D] [--exit N] [--active] [--no-refresh] [--width W]');
    let kind = pos[0];
    if (/\.(mjs|js)$/.test(kind)) {
      const before = new Set(liveKinds().kinds.map((d) => `${d.kind}|${d.source}`));
      const res = await loadLiveKinds({ files: [path.resolve(kind)] });
      const err = res.errors.find((e) => e.file === path.resolve(kind));
      if (err) die(`${kind}: ${err.error}`);
      kind = res.kinds.find((d) => d.source === path.resolve(kind) && !before.has(`${d.kind}|${d.source}`))?.kind ?? res.kinds.find((d) => d.source === path.resolve(kind))?.kind;
      if (!kind) die(`${pos[0]}: no kind registered`);
    } else await loadLiveKinds();
    if (!liveKind(kind)) die(`unknown kind ${kind} (atf live-kinds)`);
    const file = path.resolve(pos[1]);
    if (!fs.existsSync(file)) die(`no such file: ${pos[1]}`);
    const x = { kind, ref: file, cwd: FLAGS.cwd ? path.resolve(FLAGS.cwd) : process.cwd(), cmd: FLAGS.cmd ?? null, exit: FLAGS.exit != null ? Number(FLAGS.exit) : null, active: !!FLAGS.active, since: new Date(fs.statSync(file).mtimeMs - 3600_000).toISOString() };
    const W = Number(FLAGS.width) || process.stdout.columns || 100;
    const L = [];
    if (FLAGS.cmd) {
      const got = classify(FLAGS.cmd, x.cwd);
      L.push(`${bold('match')}    ${got === kind ? green('✓ ' + kind) : red(`✗ the command is classified as ${got ?? 'an ordinary command'}`)}  ${dim('$ ' + FLAGS.cmd)}`);
    }
    let fetched = null;
    if (liveKind(kind).refresh && !FLAGS['no-refresh']) {
      const t0 = Date.now();
      fetched = await refreshLive(x, { force: true });
      const err = refreshError(x);
      L.push(`${bold('refresh')}  ${err ? red('failed: ' + err) : fetched == null ? yellow('no data (refresh returned nothing)') : green('ok')} ${dim(`${Date.now() - t0} ms`)}${fetched != null ? dim('  ' + JSON.stringify(fetched).slice(0, W - 30)) : ''}`);
    }
    const sum = summarizeText(kind, readTail(file, liveKind(kind).tailBytes ?? 256 << 10) ?? '', { cwd: x.cwd, cmd: x.cmd, exit: x.exit, active: x.active, file, since: 0, until: Infinity, extra: {}, fetched });
    const STY = { bold, dim, red, green, yellow, cyan, magenta, gray: dim, 'bold red': (s) => bold(red(s)), 'bold green': (s) => bold(green(s)), 'bold yellow': (s) => bold(yellow(s)), 'bold cyan': (s) => bold(cyan(s)) };
    const seg = (l) => l.map(([t, st]) => (st && STY[st] ? STY[st](t) : t)).join('');
    L.push(`${bold('summary')}  ${sum.state.padEnd(8)} ${sum.line}`, dim(`         counts ${JSON.stringify(sum.counts).slice(0, W - 20)}`));
    for (const d of sum.details) L.push(dim('         · ') + d);
    const full = liveView(x, sum, { width: W, full: true, active: x.active });
    L.push('', bold('view') + dim(liveKind(kind).view ? '' : '  (no view: the board shows the details)'), ...full.map(seg));
    if (liveKind(kind).view) L.push('', bold('compact') + dim('  (the board\'s task details; aim for ≤ 8 lines)'), ...liveView(x, sum, { width: W, full: false, active: x.active }).map(seg));
    const items = full.filter((l) => l.item != null).map((l) => l.item);
    if (items.length) L.push('', bold('item') + dim(`  ${items[0]} (⏎ on it in the live view; ${items.length} item${items.length === 1 ? '' : 's'})`), ...(liveItem(x, sum, items[0], { width: W }) || [[['  (no item function)', 'dim']]]).map(seg));
    const op = liveKind(kind).open ? liveKind(kind).open(sum, { cwd: x.cwd, cmd: x.cmd, file, exit: x.exit, extra: {} }) : null;
    L.push('', `${bold('open')}     ${op?.url ? 'browser ' + op.url : op?.file ? 'file ' + op.file : dim(liveKind(kind).view ? 'o in the live view opens the viewer (atf live)' : 'o in the live view opens the output')}`);
    out({ kind, match: FLAGS.cmd ? classify(FLAGS.cmd, x.cwd) : null, fetched, summary: sum, open: op }, L.join('\n'));
  },

  session(pos) {
    // Record an opaque harness session reference for a task (launchers resume from it).
    const { root, planId, actor } = ctx();
    if (!pos[1]) die('usage: atf session <task> <ref> [--kind K] [--for ACTOR]');
    transact(root, planId, actor, (st) => [
      { type: 'task.session', task: requireTask(st, pos[0]).id, data: { ref: pos[1], ...(FLAGS.kind ? { kind: FLAGS.kind } : {}), ...(FLAGS.for ? { actor: FLAGS.for } : {}) } },
    ]);
    out({ ok: true }, dim('ok'));
  },

  'resume-info'(pos) {
    // For launchers in any language: should the next agent on this task resume or start fresh?
    const { root, planId } = ctx();
    const state = loadPlan(root, planId);
    const t = requireTask(state, pos[0]);
    const lp = launchPlan(state, t.id, FLAGS.for || t.owner);
    out(lp, `${t.id}: ${bold(lp.mode)} (${lp.reason})${lp.session ? `\nsession: ${lp.session.kind ?? ''} ${lp.session.ref}` : ''}${lp.checkpoint ? `\ncheckpoint: ${lp.checkpoint.message}` : ''}`);
  },

  spawn() {
    return viaBackend('spawn');
  },
  coordinate() {
    return viaBackend('coordinate');
  },
  dispatch(pos) {
    // Delegate a task to a subagent of the coordinator's own harness (Copilot's or Claude
    // Code's background subagents): assign it and print the prompt to give that subagent.
    // The subagent shares the coordinator's environment, so the prompt has it name itself
    // (`--as`) on every atf command. In herdr use `atf-herdr spawn` instead.
    const { root, planId, actor } = ctx();
    if (actor.role !== 'coordinator' && !FLAGS.force) die('only the coordinator dispatches tasks (use --force)');
    const s = loadPlan(root, planId);
    const t = requireTask(s, pos[0]);
    // where ATF starts agents itself (herdr, its session daemon), spawn: a fresh agent in its
    // own session that the coordinator does not wait for. A harness's own subagent runs
    // inside the coordinator's turn (opencode's task tool: in the foreground, the
    // coordinator busy until it is done) and is not shown as an agent of the plan
    const backend = backendName(process.env, sessionsDaemonUp);
    if (backend && !FLAGS.force) die(`atf spawn ${t.id}${FLAGS.name ? ` --name ${FLAGS.name}` : ''} is available here (${backend}): use it. It starts a fresh agent in its own session, and you do not wait for it. atf dispatch is only for where atf spawn is not (--force to dispatch anyway)`);
    const eff = t.rollup_status ?? t.status;
    if (['done', 'cancelled'].includes(eff)) die(`${t.id} is already ${eff}`);
    if (!t.children.length && t.status === 'todo' && !t.ready && !FLAGS.early)
      die(`${t.id} is not ready (waits on ${t.waiting_on.join(', ')}); --early starts it anyway for work that does not need them yet`);
    const name = String(FLAGS.name || t.assignee || `w-${t.id}`)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/^[^a-z]+/, 'w-')
      .slice(0, 32);
    if (name === actor.id || name === HUMAN) die(`--name ${name}: pick a name for the subagent`);
    const isPackage = t.children.length > 0;
    if (t.assignee !== name && !(t.owner === name && !isPackage))
      transact(root, planId, actor, () => [{ type: 'task.assigned', task: t.id, data: { assignee: name } }]);
    const fresh = loadPlan(root, planId);
    const leaf = isPackage
      ? fresh.order.map((id) => fresh.tasks[id]).find((x) => !x.children.length && x.path.includes(t.id) && (x.ready || x.can_resume || x.answered)) || fresh.tasks[t.id]
      : fresh.tasks[t.id];
    // its task's directory: the subagent shares the coordinator's shell, so the prompt names it
    const ws = workspaceOf(fresh, leaf.id);
    const wsDir = ws && fs.existsSync(workspaceDir(root, ws)) ? workspaceDir(root, ws) : null;
    if (!ws && fresh.task_dirs) process.stderr.write(dim(`note: ${t.id} has no task directory. If it changes code: atf workspace ${t.id} --repo <repository>\n`));
    const prompt = buildPrompt({ s: fresh, t: leaf, name, mode: 'fresh', pkg: isPackage ? fresh.tasks[t.id] : null, kindCfg: { nativeSkill: true }, early: !!FLAGS.early, inSession: true, dir: wsDir });
    out(
      { ok: true, task: t.id, name, prompt },
      `${dim(`${t.id} assigned to ${name}. Start a background subagent named ${name} with this prompt, unchanged:`)}\n\n${prompt}`,
    );
  },

  async invites() {
    // the shared plans you are invited to (src/invite.mjs), on the team's server, not joined yet
    const me = currentPerson(process.cwd())?.email ?? null;
    if (!me) die('ATF does not know who you are: set git user.email, or [person] in your ATF config');
    const cfg = await remoteFromArg(FLAGS.from).catch((e) => die(e.message));
    let list;
    const { remote, close } = await openRemote(cfg).catch((e) => die(e.message));
    try {
      list = await invitesFor(remote, me);
    } catch (e) {
      die(e.message);
    } finally {
      await close();
    }
    // here already (joined, its taking up not pushed yet): not asked again
    const here = new Set(knownRoots().flatMap((r) => listPlanIds(r)));
    list = list.filter((x) => !here.has(x.plan));
    return out(
      { ok: true, email: me, invites: list },
      list.map((x) => `${bold(x.title)} ${dim(`(${x.plan})`)}  ${x.by ? `${x.by} invited you` : 'invited'} ${dim(ago(x.at))}${x.note ? `\n  ${x.note}` : ''}\n  ${dim(`atf plan join ${x.plan}`)}`).join('\n') || dim(`no invites for ${me}`),
    );
  },
  plans() {
    // Active plans in this project, or across all known projects (--all).
    const roots = scopeRoots();
    const rows = [];
    for (const root of roots)
      for (const id of listPlanIds(root)) {
        const st = loadPlan(root, id);
        if (!FLAGS.closed && !['active', 'paused'].includes(st.status)) continue;
        rows.push({ project: projectName(root), root, ...planSummary(st) });
      }
    rows.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
    const human = rows.map((r) => {
      const pct = Math.round(r.progress * 100);
      const bits = [`${r.counts.done}/${r.total} done`, r.agents.length ? `agents ${r.agents.join(',')}` : null, r.ready_unowned ? green(`${r.ready_unowned} ready unassigned`) : null, r.inbox ? red(`${r.inbox} need you`) : null].filter(Boolean);
      return `${dim(r.project.padEnd(18))} ${bold(r.title)} ${dim(`[${r.id}]`)} ${pct}%  ${bits.join(' · ')} ${dim(ago(r.updated_at))}`;
    });
    out(rows, human.join('\n') || 'no active plans');
  },

  permission(pos) {
    const { root, planId, actor } = ctx();
    const [verb, id] = pos;
    const st = loadPlan(root, planId);
    if (!verb || verb === 'list') {
      const open = pendingPermissions(st);
      const line = (p) => `${bold(p.id)} ${(p.for === 'human' ? magenta : yellow)(('for ' + p.for).padEnd(16))} ${p.actor}${p.task ? ' on ' + p.task : ''}: ${p.text}${p.intention ? dim(` — ${p.intention}`) : ''} ${dim(ago(p.ts))}${p.session ? dim(`  (--session: ${p.session})`) : ''}`;
      return out({ route: permissionRoute(root), open }, open.length ? open.map(line).join('\n') : dim(`no open permission requests (route: ${permissionRoute(root)})`));
    }
    if (!id) die(`atf permission ${verb} <id>`);
    const p = st.permissions?.[id];
    if (!p) die(`no permission request ${id}`);
    // the human's requests are theirs: the coordinator may pass them on, never answer them
    if (['allow', 'deny', 'human'].includes(verb) && p.for === 'human' && actor.id !== HUMAN) die(`${id} is for the human to answer (they see it under Needs you)`);
    let r;
    if (verb === 'allow' || verb === 'deny') {
      if (verb === 'deny' && !FLAGS.message) die('why not? -m "<reason>" (for the record)');
      r = answerPermission(root, planId, id, verb, { by: actor, source: 'atf', message: FLAGS.message || null, session: verb === 'allow' && !!FLAGS.session });
    } else if (verb === 'human') r = passPermission(root, planId, id, { by: actor, message: FLAGS.message || null });
    else die(`atf permission allow|deny|human <id>, not ${verb}`);
    if (!r.ok) die(r.message);
    out({ ok: true, id, verb }, r.message);
  },

  inbox() {
    // Everything across plans that needs the human driving the agents, oldest first.
    const items = [];
    for (const root of scopeRoots())
      for (const id of listPlanIds(root)) {
        const st = loadPlan(root, id);
        if (st.status !== 'active') continue;
        // what needs someone now, then the human's own tasks (theirs to do, listed after)
        const me = currentPerson(root)?.email;
        // --for human: yours (`human` or your email); --for greg: theirs
        // --for human: yours (`human` is the writer's person: another person's is theirs)
        const wanted = (it) => !FLAGS.for || (FLAGS.for === HUMAN ? (it.for === HUMAN && (!it.person || !me || it.person === me)) || (me && it.for === me) : it.for === resolvePerson(FLAGS.for) || (it.for === HUMAN && it.person === resolvePerson(FLAGS.for)));
        // held back from the team on this devpod (src/secrets.mjs): yours
        const held = st.shared ? heldOf(root, id).map((h) => ({ kind: 'held', for: HUMAN, task: null, ts: h.ts, message: `${h.kind === 'doc' ? `docs/${h.path}` : h.rel ?? h.path} not shared: ${heldSaid(h)}` })) : [];
        for (const it of [...driverInbox(st), ...held, ...humanTasks(st, me)]) if (wanted(it)) items.push({ project: projectName(root), root, plan: id, plan_title: st.title, title: it.task ? st.tasks[it.task].title : null, ...it });
      }
    items.sort((a, b) => (a.kind === 'your-task') - (b.kind === 'your-task') || (a.ts || '').localeCompare(b.ts || ''));
    const color = { permission: yellow, review: magenta, 'your-review': magenta, question: red, 'coordinator-question': red, 'plan-question': red, 'plan-reply': cyan, failed: red, held: yellow, finished: green, 'your-task': cyan };
    const line = (i) => `${(color[i.kind] || String)(i.kind.padEnd(16))} ${(i.for === 'coordinator' ? dim : magenta)(('for ' + (i.for === HUMAN && i.person && i.person !== currentPerson(i.root)?.email ? personName(i.person, meHere()) : String(i.for).includes('@') ? personName(i.for, meHere()) : i.for)).padEnd(16))} ${dim(i.project + ' / ' + i.plan_title)}  ${i.task ? bold(i.task) + ' ' + i.title : i.question ? bold(i.question) : ''}${i.kind === 'your-task' ? (i.waiting.length ? dim(` — ${i.waiting.join(', ')} wait${i.waiting.length === 1 ? 's' : ''} on it`) : '') : i.message ? dim(' — ' + i.message) : ''} ${dim(ago(i.ts))}`;
    out(items, items.map(line).join('\n') || 'inbox empty');
  },

  brief(pos) {
    // §13.5: what a human needs to act on one request (a task, or `plan` for the plan's
    // open questions): the same content for every frontend (pi peek, Copilot /atf, …)
    const { root, planId } = ctx();
    const state = loadPlan(root, planId);
    if (pos[0] && isQuestionId(canonItem(state, pos[0]))) {
      const q = state.fquestions[canonItem(state, pos[0])] ?? die(`unknown question: ${pos[0]}`);
      return out({ kind: 'plan-question', question: q }, renderQuestion(q, state));
    }
    const which = pos[0] && pos[0] !== 'plan' ? requireTask(state, pos[0]).id : null;
    const b = brief(state, which);
    if (b.artifacts) b.files = fileStats(path.dirname(root), b.artifacts);
    if (which) b.live = liveLines(state.tasks[which], activeRuns(root, planId), '    ');
    out(b, renderBrief(b));
  },

  async diff(pos) {
    // §15: the changed files of a task, a work package or the plan, and their combined diff
    const { root, planId } = ctx();
    const state = loadPlan(root, planId);
    const id = pos[0] && pos[0] !== 'plan' ? requireTask(state, pos[0]).id : null;
    const proj = path.dirname(root);
    const mode = changeMode(readConfig(root));
    const changes = await planChanges(proj, state, { mode });
    let sets = levelSets(changes, id);
    if (FLAGS.file) sets = onlyFile(sets, proj, FLAGS.file);
    const what = id ? `${id} ${state.tasks[id].title}` : `plan ${state.title}`;
    if (FLAGS.open) {
      const cmd = viewerCommand(sets, FLAGS.tool || diffTool());
      if (!cmd) die(`no changes for ${what}`);
      if (FLAGS.json) return out({ ok: true, command: cmd, sets });
      const r = spawnSync('sh', ['-c', cmd], { stdio: 'inherit', cwd: proj });
      process.exit(r.status ?? 1);
    }
    if (FLAGS.patch) {
      const p = await patchText(sets, { color: tty });
      return out({ ok: true, patch: p }, p || `no changes for ${what}`);
    }
    const tot = totals(sets);
    const L = [`${bold(what)}  ${dim(`${tot.files} file${tot.files === 1 ? '' : 's'}`)} ${green('+' + tot.added)} ${red('-' + tot.removed)}  ${dim(`(${mode})`)}`];
    if (!sets.length) L.push(dim(mode === 'snapshots' ? '  no changes recorded (snapshots are taken when a task starts and when it is finished)' : '  no changes reported (file, commit and branch artifacts)'));
    for (const s of sets) {
      L.push(dim(`  ${s.rel === '.' ? path.basename(s.repo) : s.rel}: ${s.base.slice(0, 8)}..${s.target ? s.target.slice(0, 8) : 'working tree'}${s.branch ? ` (branch ${s.branch})` : ''}`));
      for (const f of s.files) L.push(`    ${f.status} ${projectPath(s, f)} ${f.binary ? dim('binary') : `${green('+' + f.added)} ${red('-' + f.removed)}`}${(!id || state.tasks[id].children.length) && f.tasks?.length ? dim('  ' + f.tasks.join(',')) : ''}`);
      if (s.overlap?.length) L.push(yellow(`    overlaps ${s.overlap.join(', ')} in time: ${s.narrowed ? 'narrowed to the files it reported' : 'may include their changes'}`));
      if (s.elsewhere) L.push(dim(`    worked on another devpod: its pushed branch ${s.branch} (not the start and end of each subtask)`));
    }
    out({ ok: true, mode, task: id, totals: tot, sets }, L.join('\n'));
  },

  whoami() {
    // who ATF thinks you are, and why: identity, role (and its source), plan, harness
    const { root, planId, actor, roleSource } = ctx({ needPlan: false });
    const st = planId && fs.existsSync(eventsPath(root, planId)) ? loadPlan(root, planId) : null;
    const info = { actor: actor.id, role: actor.role, role_source: roleSource, plan: planId ?? null, plan_title: st?.title ?? null, coordinator: st?.coordinator ?? null, root, harness: actor.harness, ctx: actor.ctx ?? {} };
    out(info, [
      `you are   ${bold(actor.id)} ${dim(process.env.ATF_ACTOR || FLAGS.as ? '' : '(default: $USER; set $ATF_ACTOR or --as to change)')}`,
      `role      ${actor.role === 'coordinator' ? green(actor.role) : bold(actor.role)} ${dim('(' + roleSource + ')')}`,
      `plan      ${planId ? `${planId}${st ? ` "${st.title}" · coordinator ${st.coordinator ?? '?'}` : ' (not found)'}` : dim('none (set $ATF_PLAN, --plan, or atf plan new)')}`,
      `harness   ${actor.harness}${Object.keys(actor.ctx || {}).length ? dim('  ' + Object.entries(actor.ctx).map(([k, v]) => `${k}=${v}`).join(' ')) : ''}`,
    ].join('\n'));
  },

  skill(pos) {
    const sub = pos[0] || 'status';
    if (sub === 'install' || sub === 'uninstall') {
      const done = [];
      for (const t of skillStatus()) {
        if (sub === 'install') {
          if (t.state === 'installed') continue;
          if (t.state === 'other') die(`${t.link} exists and is not this skill; remove it first`);
          fs.mkdirSync(t.dir, { recursive: true });
          fs.symlinkSync(SKILL_SRC, t.link);
          done.push(`linked ${t.link} -> ${SKILL_SRC}`);
        } else if (t.state === 'installed') {
          fs.unlinkSync(t.link);
          done.push(`removed ${t.link}`);
        }
      }
      return out({ ok: true, changes: done, status: skillStatus() }, done.join('\n') || `nothing to ${sub}`);
    }
    if (sub !== 'status') die('usage: atf skill [status|install|uninstall]');
    const st = skillStatus();
    out(st, st.map((t) => `${t.state === 'installed' ? green('✓') : t.state === 'other' ? yellow('!') : dim('·')} ${t.id.padEnd(7)} ${t.link} ${dim(t.state)}`).join('\n'));
  },

  projects(pos) {
    if (pos[0] === 'add') {
      const r = findRoot(pos[1] || process.cwd());
      if (!r) die('no .atf found there');
      registerRoot(r);
      return out({ ok: true, root: r }, `registered ${r}`);
    }
    const roots = knownRoots();
    out(roots, roots.map((r) => `${projectName(r).padEnd(20)} ${dim(r)}`).join('\n') || 'no known projects');
  },

  status() {
    const { root, planId, actor } = ctx();
    const state = loadPlan(root, planId);
    // a coordinator with a focus: its task (--all: the whole plan)
    const focus = !FLAGS.all && actor.focus && state.tasks[actor.focus] ? actor.focus : null;
    if (!FLAGS.watch) return out(state, renderStatus(state, focus));
    const draw = () => process.stdout.write('\x1b[H\x1b[2J' + renderStatus(loadPlan(root, planId)) + '\n' + dim(`\nwatching ${planId} · ctrl+c to exit`) + '\n');
    draw();
    fs.watchFile(eventsPath(root, planId), { interval: 300 }, draw);
    setInterval(draw, 15_000); // refresh relative times
  },

  list() {
    const { root, planId, actor } = ctx();
    const state = loadPlan(root, planId);
    let ts = treeOrder(state).map((id) => state.tasks[id]);
    if (FLAGS.status) {
      const ss = FLAGS.status.split(',');
      ts = ts.filter((t) => ss.includes(t.status));
    }
    if (FLAGS.ready) ts = ts.filter((t) => t.ready);
    if (FLAGS.mine) ts = ts.filter((t) => t.owner === actor.id);
    if (FLAGS.assignee) ts = ts.filter((t) => t.assignee === resolvePerson(FLAGS.assignee));
    if (FLAGS.team) ts = ts.filter((t) => t.team);
    const filtered = FLAGS.status || FLAGS.ready || FLAGS.mine || FLAGS.assignee || FLAGS.team;
    const prefixes = Object.fromEntries(treeRows(state).map((r) => [r.id, r.prefix]));
    // filtered lists lose the tree shape, so show each task's path instead
    const line = (t) => (filtered ? renderTaskLine(t, state) + (t.path.length ? dim(`  in ${t.path.join(' › ')}`) : '') : renderTaskLine(t, state, prefixes[t.id]));
    out(ts, ts.map(line).join('\n') || 'no tasks');
  },

  // what the agents' model calls used (src/usage.mjs; atf-web: the plan's Usage): the plan per
  // task, or a task per step with its timeline (its step events and usage entries, in time order:
  // which step each went to, and why). Tokens always; a cost in each provider's own unit
  usage(pos) {
    const { root, planId } = ctx();
    const st = loadPlan(root, planId);
    let config = {};
    try {
      config = readConfig(root) ?? {};
    } catch {}
    const entries = usageEntries(root, st, { config });
    const U = summarizeUsage(entries, st);
    const pending = entries.filter((e) => e.pending).length;
    const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n || 0));
    const cr = (n) => (n >= 100 ? Math.round(n).toLocaleString('en') : n >= 10 ? n.toFixed(1) : n.toFixed(2));
    const cost = (x) => [(x.credits || 0) + (x.creditsEst || 0) ? `${x.creditsEst ? '≈' : ''}${cr((x.credits || 0) + (x.creditsEst || 0))} cr` : '', x.usd ? `$${x.usd.toFixed(x.usd >= 0.01 ? 2 : 4)}` : ''].filter(Boolean).join(' · ') || '—';
    const time = (x) => (!x.timed ? '—' : `${x.timed < x.calls ? '≈' : ''}${span(x.ms)}`);
    const span = (ms) => (ms < 60e3 ? `${Math.round(ms / 1000)} s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${Math.floor(ms / 3600e3)} h ${String(Math.round((ms % 3600e3) / 60e3)).padStart(2, '0')}`);
    const row = (label, x, who = '') => `  ${label.padEnd(30).slice(0, 30)} ${tok(x.tokens).padStart(6)}  ${cost(x).padEnd(16)} ${time(x).padStart(7)}  ${String(x.calls).padStart(4)} call${x.calls === 1 ? ' ' : 's'}${who ? `  ${dim(who)}` : ''}`;
    // calls after a pause (5+ min since the actor's previous: its cache likely gone, written again)
    const pausedLine = (x, indent = '    ') => {
      const q = x?.paused;
      if (!q?.calls) return [];
      return [dim(`${indent}after a pause of 5+ min: ${q.calls} call${q.calls > 1 ? 's' : ''} · ${tok(q.cacheWrite)} cache-write tokens${q.credits ? ` · ≈${cr(q.credits)} cr` : ''}${x.cacheWrite ? ` (${Math.round((q.cacheWrite / x.cacheWrite) * 100)}% of its cache writes)` : ''} · longest pause ${span(q.longest)}`)];
    };
    const names = (o) => Object.entries(o ?? {}).sort((a, b) => b[1].tokens - a[1].tokens).map(([k]) => k).join(', ');
    const pend = pending ? dim(`\n(includes ${pending} agent${pending > 1 ? 's’' : '’s'} calls on this machine not in the log yet)`) : '';
    if (!pos[0]) {
      const lines = [`${bold(st.title)} · ${U.total.calls} model call${U.total.calls === 1 ? '' : 's'} · ${tok(U.total.tokens)} tokens · ${time(U.total)} model time · ${cost(U.total)}`];
      const walk = (parent, depth) => {
        for (const id of st.order.filter((k) => (st.tasks[k]?.parent ?? null) === parent)) {
          const x = U.tasks[id];
          const c = U.coordination[id];
          if (!x && !c) continue;
          const t = st.tasks[id];
          if (x) lines.push(row(`${'  '.repeat(depth)}${id} ${t.title}`, x, t.children?.length ? `Σ of ${t.children.join(' + ')}` : [names(x.models), names(x.agents)].filter(Boolean).join(' · ')));
          if (c && !t.children?.length) lines.push(row(`${'  '.repeat(depth)}  ↳ coordination`, c, [names(c.models), names(c.agents)].filter(Boolean).join(' · ')), ...pausedLine(c, `      ${'  '.repeat(depth)}`));
          walk(id, depth + 1);
        }
      };
      walk(null, 0);
      if (U.plan.calls) lines.push(row('the plan (coordination)', U.plan, [names(U.plan.models), names(U.plan.agents)].filter(Boolean).join(' · ')), ...pausedLine(U.plan));
      if (U.loose.calls) lines.push(row('agents on no task', U.loose, [names(U.loose.models), names(U.loose.agents)].filter(Boolean).join(' · ')));
      if (U.total.calls) lines.push('', dim('per model'), ...Object.entries(U.models).sort((a, b) => b[1].tokens - a[1].tokens).flatMap(([m, x]) => [row(m, x, x.provider ?? ''), ...pausedLine(x)]));
      else lines.push(dim('  no model calls recorded'));
      return out({ usage: U, pending }, lines.join('\n') + pend);
    }
    const t = requireTask(st, pos[0]);
    const x = U.tasks[t.id];
    const timeline = taskTimeline(st, entries, t.id);
    const lines = [`${bold(`${t.id} ${t.title}`)}${t.steps?.length ? ` · ${t.steps.length} steps` : ''}${x ? ` · ${x.calls} model call${x.calls === 1 ? '' : 's'} · ${tok(x.tokens)} tokens · ${time(x)} · ${cost(x)}` : ' · no model calls on it'}`];
    if (x?.steps) {
      const order = Object.keys(x.steps).sort((a, b) => (a === '-' ? 1 : b === '-' ? -1 : parseInt(a) - parseInt(b)));
      const label = (n) => {
        const [a, z] = n.split('..');
        return n === '-' ? (t.steps?.length ? 'outside its steps' : 'its work (no steps)') : z ? `steps ${a}–${z} together` : `step ${n} ${t.steps?.[n - 1]?.title ?? ''}`;
      };
      for (const n of order) lines.push(row(label(n), x.steps[n], names(x.steps[n].models)));
      if (order.some((n) => n.includes('..'))) lines.push(dim('  (steps checked off together, no call between them: their work cannot be told apart)'));
    }
    if (U.coordination[t.id]) lines.push(row('coordination about it', U.coordination[t.id], [names(U.coordination[t.id].models), names(U.coordination[t.id].agents)].filter(Boolean).join(' · ')), ...pausedLine(U.coordination[t.id]));
    if (timeline.length) {
      const when = (ts) => {
        const d = new Date(ts);
        return Number.isNaN(+d) ? '?' : d.toLocaleTimeString('en-GB', { hour12: false });
      };
      lines.push('', dim('timeline'));
      let day = null;
      for (const e of timeline) {
        const d = e.ts ? new Date(e.ts).toDateString() : null;
        if (d && d !== day) lines.push(dim(`  ${new Date(e.ts).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}`)), (day = d);
        if (e.kind === 'steps') lines.push(`  ${when(e.ts)}           ${cyan(`steps declared${e.count ? ` (${e.count})` : ''}`)}${e.actor ? dim(` by ${e.actor}`) : ''}`);
        else if (e.kind === 'step') lines.push(`  ${when(e.ts)}           ${cyan(`step ${e.step} ${e.status === 'in_progress' ? 'started' : e.status === 'todo' ? 'open again' : e.status}`)}${e.title ? dim(` ${e.title}`) : ''}`);
        else {
          const to = e.step == null ? (e.coord ? 'coordination' : 'outside its steps') : `${e.together ? `steps ${e.together.replace('..', '–')} (checked off together)` : `step ${e.step}`}${e.derived ? dim(' (worked out: written without one)') : ''}`;
          const spanTxt = e.from && e.from !== e.to ? `${when(e.from)}–${when(e.to)}` : `${when(e.to)}         `;
          const after = e.paused?.calls ? yellow(` (after a pause of ${span(e.paused.longest)}: ${tok(e.paused.cacheWrite)} cache writes)`) : '';
          lines.push(`  ${spanTxt}  ${(e.actor ?? '?').padEnd(10)} ${String(e.calls).padStart(3)} call${e.calls === 1 ? ' ' : 's'} ${tok(e.tokens).padStart(6)} ${(e.ms != null ? span(e.ms) : '—').padStart(6)}  → ${to}${after}${e.pending ? yellow(' (on this machine, not in the log yet)') : ''}`);
        }
      }
    }
    out({ task: t.id, usage: x ?? null, coordination: U.coordination[t.id] ?? null, timeline }, lines.join('\n'));
  },

  show(pos) {
    const { root, planId } = ctx();
    const state = loadPlan(root, planId);
    const t = requireTask(state, pos[0]);
    state.runs = activeRuns(root, planId);
    out({ ...t, repositories: taskRepositories(state, t.id, root) }, renderTask(t, state));
  },

  log() {
    const { root, planId } = ctx();
    const n = Number(FLAGS.limit || 30);
    const p = eventsPath(root, planId);
    const evs = readEvents(root, planId);
    view(loadPlan(root, planId));
    const print = (list) => {
      for (const e of list) process.stdout.write((FLAGS.json ? JSON.stringify(e) : renderEvent(e)) + '\n');
    };
    print(evs.slice(-n));
    if (!FLAGS.follow) return;
    let last = evs.length ? evs[evs.length - 1].seq : 0;
    fs.watchFile(p, { interval: 300 }, () => {
      const fresh = readEvents(root, planId).filter((e) => e.seq > last);
      if (fresh.length) {
        last = fresh[fresh.length - 1].seq;
        print(fresh);
      }
    });
  },

  wait() {
    const { root, planId, actor } = ctx();
    const p = eventsPath(root, planId);
    const explicit = !!(FLAGS.task || FLAGS.status);
    const tasks = FLAGS.task ? FLAGS.task.split(',') : null;
    const statuses = (FLAGS.status || 'done,failed,blocked,review').split(',');
    const timeout = FLAGS.timeout ? Number(FLAGS.timeout) : 0;
    // --new: a harness waits for the agent while it is idle and wakes it with the report;
    // only what the last report did not contain counts (no wake loop on an item left open)
    // (the harness's own: it runs it with ATF_WAKE taken away. An agent in a waking harness
    // that runs it itself would block its turn, shown as working: it is a plain wait then,
    // which reports, arms the harness and tells it to end its turn)
    const onlyNew = !!FLAGS.new && !explicit && !process.env.ATF_WAKE;
    // $ATF_WAKE (set by such a harness, naming its arm file): the agent's own wait does not
    // block; it reports what is there and arms the harness, which wakes the agent later
    const wake = !onlyNew && !FLAGS.since && process.env.ATF_WAKE && actor.role === 'coordinator' ? process.env.ATF_WAKE : null;
    const armWake = () => {
      try {
        fs.writeFileSync(wake, JSON.stringify({ root, plan: planId, actor: actor.id, role: actor.role, at: new Date().toISOString() }));
      } catch {}
    };
    const seen = onlyNew || wake ? readSeen(root, planId, actor.id) : null;
    const now0 = loadPlan(root, planId);
    // a coordinator with a focus (docs/team-plans.md): its task is its plan
    const focus = actor.role === 'coordinator' && actor.focus && now0.tasks[actor.focus] ? actor.focus : null;
    const ALL_DONE = focus
      ? `all of ${focus}'s work is finished: check ${focus} against its goal, finish it (its review, or \`atf done ${focus}\`) and tell your person`
      : 'all tasks are finished: if the results call for more work in this plan, add the next tasks now; if what comes next is the human\'s choice, ask them (atf plan ask); else ask the human whether to close the plan (closing is their decision)';
    if (onlyNew) registerWaiter(root, planId, actor.id);
    // a shared plan: this coordinator is its person's (docs/team-plans.md, One person holds a
    // task); woken for what that person holds and says, told the rest as a summary
    const me = actor.role === 'coordinator' && now0.shared ? currentPerson(root)?.email ?? null : null;
    const heldHere = (st, id) => {
      const t = id && st.tasks[id];
      if (!t) return true;
      if (me && t.holder !== me) return false;
      // its focus's subtree; without one, what is not another of its person's coordinators' focus
      if (actor.role !== 'coordinator') return true;
      return focus ? inFocus(st, id, focus) : !focusesOf(st, me, actor.id).some((f) => inFocus(st, id, f));
    };
    const ownWords = (e) => !me || e.actor?.person === me;
    // what others did meanwhile (not waking it): a line each, about people, not coordinators
    const elsewhereOf = (st, evs) => {
      if (!me) return [];
      const who = (e) => shown(e.actor?.person ?? e.actor?.id ?? '?');
      const lines = [];
      for (const e of evs) {
        if (e.actor?.person === me) continue;
        const t = e.task && st.tasks[e.task];
        if (e.type === 'task.created') lines.push(`${who(e)} added ${e.task} ${t?.title ?? ''}${t?.holder && t.holder !== e.actor?.person ? ` (for ${shown(t.holder)})` : ''}`);
        else if (e.type === 'task.status' && ['done', 'failed', 'cancelled', 'review', 'blocked'].includes(e.data?.status) && !heldHere(st, e.task)) lines.push(`${shown(t?.holder ?? e.actor?.person)}'s ${e.task} ${e.data.status}`);
        else if (e.type === 'task.held') lines.push(`${who(e)}: ${e.task} is ${e.data?.holder ? `${shown(e.data.holder)}'s` : "nobody's"} now`);
        else if (e.type === 'question.asked') lines.push(`${who(e)} asked ${e.data?.id ?? 'a question'}: ${String(e.data?.message ?? '').slice(0, 100)}`);
        else if (e.type === 'question.answered') lines.push(`${who(e)} answered ${e.data?.id}`);
        else if (e.type === 'plan.note' && e.actor?.id === HUMAN && e.data?.kind !== 'seen') lines.push(`${who(e)} wrote on the plan (to their coordinator)`);
      }
      return lines.length ? [dim(`elsewhere (others' work, for your judgement; not yours to handle):`), ...lines.slice(-12).map((l) => dim(`  ${l}`))] : [];
    };
    // Where to report from. Explicit --since wins. Otherwise (default mode) from this
    // actor's cursor, i.e. where its previous wait left off, so nothing that happened
    // between two waits is lost; first time: from the actor's own last action.
    // Where to report from: --since; else this actor's cursor (where its previous wait
    // left off); else its own last action; a brand-new actor (no cursor, no own events)
    // starts now: it has nothing to catch up on (attention is level-triggered anyway).
    const lastOwn = () => readEvents(root, planId).reduce((m, e) => (e.actor?.id === actor.id ? e.seq : m), 0);
    const startSeq = FLAGS.since !== undefined ? Number(FLAGS.since) : explicit ? now0.last_seq : (readCursor(root, planId, actor.id) ?? (lastOwn() || now0.last_seq));
    const leaves = (st) => st.order.map((id) => st.tasks[id]).filter((t) => !t.children.length);

    const keyOf = (a) => `${a.task ?? 'plan'}:${a.reason}${a.permission ? ':' + a.permission : ''}`;
    // The human spoke to the coordinator (relayed from its chat, or written on the board) and
    // the coordinator has not answered through ATF since: remind it, so the answer shows
    // under "needs you" and does not wait in a chat the human may not be watching.
    const replyReminder = (() => {
      if (actor.role !== 'coordinator' || explicit) return null;
      let spoke = 0, answered = 0;
      for (const e of readEvents(root, planId)) {
        const human = (e.actor?.id === HUMAN || e.data?.relayed?.from === HUMAN) && ownWords(e) && (!focus || (e.task && inFocus(now0, e.task, focus)));
        if (human && ['task.note', 'plan.note', 'task.status', 'plan.status'].includes(e.type) && e.data?.kind !== 'seen') spoke = e.seq;
        else if (e.actor?.id === actor.id && ((e.type === 'plan.note' && ['reply', 'question'].includes(e.data?.kind)) || (e.type === 'task.status' && e.data?.status === 'blocked' && e.data?.for === 'human'))) answered = e.seq;
      }
      return spoke > answered ? 'the human spoke to you and has no answer through ATF yet: before you end your turn, `atf plan reply "<your answer or result, in a sentence or two>"`, or, for a question, ask (`atf block <task> --for human` / `atf plan ask`): your chat alone is easily missed' : null;
    })();
    const finish = (st, attention, events, note) => {
      view(st);
      fs.unwatchFile(p);
      if (!explicit) {
        writeCursor(root, planId, actor.id, st.last_seq); // seen up to here
        writeSeen(root, planId, actor.id, [...attention.map(keyOf), ...(note ? [`note:${note}`] : [])]);
      }
      if (wake && !explicit) armWake();
      // under a waking harness the report ends by saying what to do next: handle it, then end
      // the turn (an agent told only "all tasks are finished" went looking for a blocking wait)
      const next = wake && !explicit ? dim('Handle what is above, then end your turn: you will be woken when something new needs you. Do not wait yourself.') : null;
      const human = [
        replyReminder && yellow(`reminder: ${replyReminder}`),
        note,
        ...attention.map((a) =>
          a.reason === 'permission'
            ? (({ actor: who, text, intention, session } = st.permissions[a.permission]) => `${bold(a.permission)} ${yellow('permission')}  ${who}${a.task ? ` on ${a.task}` : ''} asks to run: ${text}${intention ? dim(` (${intention})`) : ''} ${dim(`— atf permission allow ${a.permission}${session ? ` [--session: ${session}]` : ''} | deny ${a.permission} -m "<why>" | human ${a.permission} (not yours to decide)`)}`)()
            : a.question
            ? `${bold(a.question)} ${magenta(a.reason)}  ${st.fquestions[a.question]?.message?.slice(0, 120) ?? ''} ${dim(`— ${a.reason}: ${st.fquestions[a.question]?.answer?.message ?? ''}`)}`
            : a.reason === 'human' && !a.task
            ? `${bold('plan')} ${magenta('human')}  ${st.notes.filter((n) => n.actor === HUMAN && (!me || n.person === me)).slice(-3).map((n) => n.message).join(' | ')} ${dim(`(${me ? shown(me) : 'the human'} wrote on the plan)`)}`
            : `${bold(a.task)} ${['ready', 'unblocked', 'dispatch'].includes(a.reason) ? green(a.reason) : magenta(a.reason)}${a.reason === 'changes' ? dim(' (see atf show: feedback)') : ''}  ${st.tasks[a.task]?.title ?? ''}${a.reason === 'unblocked' ? dim(` (was blocked on ${st.tasks[a.task].blocked_on.join(',')}: start a new agent for it)`) : ''}${a.reason === 'human' ? dim(` (the human wrote: ${st.tasks[a.task].human_input.map((n) => n.message).join(' | ').slice(0, 200)}; decide and act, then reply or note on the task)`) : ''}`,
        ),
        ...events.map(renderEvent),
        ...(explicit ? [] : elsewhereOf(st, readEvents(root, planId).filter((e) => e.seq > startSeq))),
        next,
      ].filter(Boolean);
      out({ ok: true, attention, events, cursor: st.last_seq, ...(note ? { note } : {}), ...(replyReminder ? { reminder: replyReminder } : {}), ...(wake && !explicit ? { armed: true } : {}) }, human.join('\n'));
      process.exit(0);
    };

    const evaluate = () => {
      const st = loadPlan(root, planId);
      const evs = readEvents(root, planId).filter((e) => e.seq > startSeq);
      if (explicit) {
        // level: requested tasks already in a requested status; edge: matching status events
        const level = (tasks || []).filter((id) => statuses.includes(st.tasks[id]?.rollup_status ?? st.tasks[id]?.status)).map((id) => ({ task: id, reason: st.tasks[id].rollup_status ?? st.tasks[id].status }));
        const hits = evs.filter((e) => e.type === 'task.status' && statuses.includes(e.data?.status) && (!tasks || tasks.includes(e.task)));
        if (level.length || hits.length) finish(st, level, hits);
        return;
      }
      // Default: level-triggered on what needs *this* actor, so a wakeup can never be missed.
      const isCoord = actor.role === 'coordinator';
      // v2: only the coordinator waits; a subagent finishes and exits, and the coordinator
      // starts a new instance when there is more for its task
      if (!isCoord)
        return finish(st, [], [], 'subagents do not wait: finish your task with `atf done`, `atf review` or `atf block` (write a checkpoint note first if work is left), then end. The coordinator starts a new agent when there is more to do.');
      // paused by the human: nothing to do until it is resumed (that event wakes it)
      if (st.status === 'paused') return;
      const attention = attentionFor(st, actor.id, actor.role, me, focus);
      // An event about a task counts as handled once this actor wrote anything about that
      // task afterwards (e.g. it was woken by a message and acted): do not repeat it.
      const ownLastOnTask = {};
      for (const e of readEvents(root, planId)) if (e.actor?.id === actor.id && e.task) ownLastOnTask[e.task] = e.seq;
      const hits = evs.filter((e) => !(e.task && (ownLastOnTask[e.task] ?? 0) > e.seq)).filter(
        (e) =>
          e.actor?.id !== actor.id &&
          // a shared plan: another person's task, or another person's words, do not wake it
          (!e.task || heldHere(st, e.task) || st.tasks[e.task]?.owner === actor.id) &&
          (e.actor?.id !== HUMAN || ownWords(e)) &&
          // a plan question: its asker's, or one its person is to answer
          (!me || !e.type.startsWith('question.') || [st.actors[st.fquestions[e.data?.id]?.actor]?.person, st.fquestions[e.data?.id]?.for].includes(me) || e.data?.id === undefined) &&
          // a dependency block (`block --on`) is the owner's business, not a decision for the coordinator
          ((isCoord && e.type === 'task.status' && ['done', 'failed'].includes(e.data?.status)) ||
            // reviews for someone else (e.g. the human) are not the coordinator's to handle
            (isCoord && e.type === 'task.status' && e.data?.status === 'review' && !reviewRefusal(st.tasks[e.task] ?? { id: e.task }, actor)) ||
            (isCoord && e.type === 'task.status' && e.data?.status === 'blocked' && !e.data?.on?.length && e.data?.for !== 'human') ||
            (isCoord && e.type === 'plan.review') ||
            // plan questions settled by someone else (a task may wait on one)
            (isCoord && ['question.answered', 'question.dropped', 'question.reopened'].includes(e.type)) ||
            (isCoord && e.type === 'plan.status' && e.data?.status === 'active') ||
            // the human talks to the coordinator: answers, change requests, remarks (§12.5)
            // (one with a focus is talked to on its task, not on the plan)
            (isCoord && e.actor?.id === HUMAN && ['task.note', 'plan.note'].includes(e.type) && e.data?.kind !== 'seen' && !(focus && e.type === 'plan.note')) ||
            // events on tasks this actor owns; an approval (done by someone else) leaves it
            // nothing to do, so it is not reported (cancel/fail by others are: stop working)
            (e.task && st.tasks[e.task]?.owner === actor.id && ['task.status', 'task.note', 'task.assigned', 'task.updated'].includes(e.type) && !(e.type === 'task.status' && e.data?.status === 'done'))),
      );
      // only the latest status change per task: "T8 review" then "T8 done" reports just done
      const lastStatus = {};
      for (const e of hits) if (e.type === 'task.status') lastStatus[e.task] = e.seq;
      const news = hits.filter((e) => e.type !== 'task.status' || lastStatus[e.task] === e.seq);
      const mine = focus ? leaves(st).filter((t) => inFocus(st, t.id, focus)) : leaves(st);
      const allDone = isCoord && mine.length && mine.every((t) => TERMINAL.has(t.status)) && (focus ? st.tasks[focus].status !== 'done' : !st.open_team_questions?.length);
      if (onlyNew) {
        // wake for news, or for an attention item the last report did not have; the report
        // then lists everything that needs the actor, old and new
        const fresh = attention.filter((a) => !seen.has(keyOf(a)));
        if (news.length || fresh.length) return finish(st, attention, news);
        if (allDone && !seen.has(`note:${ALL_DONE}`)) return finish(st, attention, [], ALL_DONE);
        return;
      }
      if (attention.length || news.length) return finish(st, attention, news);
      // said once under a waking harness (it was asked; the plan may stay open): after that,
      // nothing needs the agent, which ends its turn (repeated, it kept the agent busy)
      if (allDone && !(wake && seen.has(`note:${ALL_DONE}`))) return finish(st, [], [], ALL_DONE);
    };

    evaluate(); // return at once if something already needs you
    if (wake) {
      // nothing right now: do not block the agent (it stays promptable and shows as idle)
      armWake();
      const paused = loadPlan(root, planId).status === 'paused';
      out({ ok: true, armed: true, attention: [], events: [], ...(paused ? { paused: true } : {}), ...(replyReminder ? { reminder: replyReminder } : {}) }, (replyReminder ? yellow(`reminder: ${replyReminder}`) + '\n' : '') + (paused ? 'the human paused this plan: start no agents and do nothing for it. End your turn: you will be woken when it is resumed.' : 'nothing needs you right now. End your turn: you will be woken with the report when something does (the human can still prompt you meanwhile).'));
      process.exit(0);
    }
    fs.watchFile(p, { interval: 300 }, evaluate);
    if (timeout)
      setTimeout(() => {
        fs.unwatchFile(p);
        const st = loadPlan(root, planId);
        if (!explicit) writeCursor(root, planId, actor.id, st.last_seq); // nothing relevant up to here
        const mine = leaves(st).filter((t) => t.owner === actor.id && !TERMINAL.has(t.status));
        const why = mine.map((t) => `${t.id} ${t.status}${t.waiting_on.length ? ` (waits on ${t.waiting_on.join(',')})` : t.blocked_on.length ? ` (blocked on ${t.blocked_on.join(',')})` : ''}`);
        out({ ok: false, timeout: true, open: why, ...(replyReminder ? { reminder: replyReminder } : {}) }, (replyReminder ? yellow(`reminder: ${replyReminder}`) + '\n' : '') + `timeout: nothing needs you yet${why.length ? '. Your open tasks: ' + why.join('; ') : ''}. Run atf wait again.`);
        process.exit(2);
      }, timeout);
  },

  validate() {
    const { root, planId } = ctx();
    const evs = readEvents(root, planId);
    const state = loadPlan(root, planId);
    const problems = [...state.warnings];
    let prev = 0;
    for (const e of evs) {
      if (e.seq <= prev) problems.push(`seq not increasing at #${e.seq}`);
      prev = e.seq;
      if (e.plan !== planId) problems.push(`#${e.seq}: plan field ${e.plan} != ${planId}`);
    }
    for (const cyc of findCycles(state)) problems.push(`dependency cycle: ${cyc.join(' → ')}`);
    for (const t of Object.values(state.tasks)) {
      for (const d of t.deps) if (!state.tasks[d]) problems.push(`${t.id}: unknown dep ${d}`);
      if (t.status === 'done' && t.waiting_on.length) {
        // only a problem if the dep was unfinished when this task was done; a dep that was
        // finished then and sent back later (review) is normal
        const doneSeq = [...t.history].reverse().find((h) => h.type === 'status' && h.to === 'done')?.seq ?? Infinity;
        const finishedBefore = (d) => (state.tasks[d]?.children.length ? true : state.tasks[d]?.history.some((h) => h.type === 'status' && TERMINAL.has(h.to) && h.seq < doneSeq));
        const bad = t.waiting_on.filter((d) => !t.waiting_via?.[d] && !finishedBefore(d));
        if (bad.length) problems.push(`${t.id}: done while deps unfinished (${bad.join(',')})`);
      }
    }
    out({ ok: problems.length === 0, problems }, problems.length ? problems.map((x) => red('✗ ') + x).join('\n') : green('✓ valid'));
    if (problems.length) process.exitCode = 1;
  },
};

/**
 * `atf spawn` / `atf coordinate`: started by the backend that runs agents here (src/launch.mjs
 * backendName). herdr: its adapter's command, with every argument as given.
 */
function viaBackend(cmd) {
  const backend = backendName(process.env, sessionsDaemonUp);
  const bins = { herdr: '../adapters/herdr/atf-herdr.mjs', sessions: './atf-sessions.mjs' };
  if (bins[backend]) {
    const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), bins[backend]);
    try {
      execFileSync(process.execPath, [bin, cmd, ...process.argv.slice(3)], { stdio: 'inherit' });
      process.exit(0);
    } catch (e) {
      process.exit(e.status ?? 1);
    }
  }
  if (backend) die(`atf ${cmd}: unknown backend "${backend}" ($ATF_BACKEND)`);
  die(`atf ${cmd} needs a place to run agents in: herdr (run inside herdr) or ATF's session daemon (atf-sessions start). Without either, delegate to your harness's own subagents: atf dispatch <task> --name <agent>`);
}

/**
 * A shared plan: a coordinator handles only the tasks its person holds (docs/team-plans.md,
 * One person holds a task). Refuses the rest, saying whose it is and what to do instead.
 * Adding to a task (notes, questions) stays open to everyone.
 */
const HANDLING = new Set(['start', 'block', 'review', 'done', 'fail', 'cancel', 'reopen', 'changes', 'feedback', 'release', 'assign', 'edit', 'dispatch', 'spawn', 'steps', 'step', 'progress']);
function onlyWhatIsHeld(cmd, pos) {
  if (!HANDLING.has(cmd) && !(cmd === 'add' && FLAGS.parent)) return;
  const root = findRoot();
  const planId = root && (FLAGS.plan || getCurrentPlan(root));
  if (!planId || !fs.existsSync(eventsPath(root, planId))) return;
  const actor = resolveActor({ id: FLAGS.as, role: FLAGS.role });
  const st = loadPlan(root, planId);
  const role = FLAGS.role || (process.env.ATF_ROLE && (!FLAGS.as || FLAGS.as === process.env.ATF_ACTOR) ? process.env.ATF_ROLE : inferRole(st, actor.id).role);
  if (role !== 'coordinator' || !st.shared) return;
  const id = cmd === 'add' ? FLAGS.parent : cmd === 'feedback' ? (['approve', 'change', 'note'].includes(pos[0]) ? pos[1] : null) : pos[0];
  const t = id && st.tasks[id];
  const me = currentPerson(root)?.email ?? null;
  const no = notHeldBy(st, t, me);
  if (!no || (cmd === 'add' && no.why === 'nobody')) return; // a nobody's task: anyone adds parts (nobody's too)
  ROOT = root;
  VIEW = st;
  if (no.why === 'nobody') die(`${t.id} is nobody's yet: someone takes it first. ${shown(me)} takes it (atf-web: Take), or tells you to (\`atf take ${t.id} --relay "<their words>"\`). Until then it is the team's: you may add notes, questions and parts to it.`);
  die(`${t.id} is ${shown(no.holder)}'s: only their coordinator ${cmd === 'add' ? 'adds parts to it' : 'handles it'}. Add a note or a question to it, tell your person, or raise a plan question (atf question ask --link raised-by:${t.id}); ${shown(no.holder)} can give it away (atf give), or your person can take it over.`);
}

// ---------- main ----------
try {
  // their arguments are the backend's (atf-herdr's flags): passed on as given, not parsed here
  if (['spawn', 'coordinate'].includes(process.argv[2]) && !['--help', '-h'].includes(process.argv[3])) {
    // (the backend's flags are not ours: only --plan / --as / --role and the task are read)
    if (process.argv[2] === 'spawn') {
      const a = process.argv.slice(3);
      const val = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : undefined);
      FLAGS = { plan: val('--plan'), as: val('--as'), role: val('--role') };
      onlyWhatIsHeld('spawn', [a.find((x) => !x.startsWith('-'))]);
    }
    viaBackend(process.argv[2]);
  }
  const { pos, flags } = parseArgs(process.argv.slice(2));
  FLAGS = flags;
  fromStdin(flags);
  // a shared plan's events are checked for secrets (src/secrets.mjs): not one, written anyway
  if (flags['allow-secret']) process.env.ATF_ALLOW_SECRET = '1';
  const cmd = pos.shift();
  if (commands[cmd]) onlyWhatIsHeld(cmd, pos);
  if (!cmd || flags.help || cmd === 'help') {
    process.stdout.write(teamEnabled() ? HELP : soloHelp(HELP));
    process.exit(0);
  }
  const handler = commands[cmd];
  if (!handler) die(`unknown command: ${cmd} (see atf help)`);
  // live kinds from plugins (docs/live-plugins.md) for the commands that show or record them
  if (['show', 'brief', 'live', 'live-kinds', 'artifact'].includes(cmd)) await loadLiveKinds();
  await handler(pos);
} catch (e) {
  report(e.message);
}
