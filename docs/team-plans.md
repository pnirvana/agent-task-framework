# Team plans: one feature, several people

Status: idea, discussed 2026-12-06. Nothing built yet. The model and the storage below are
agreed; the questions at the end are open.

Today a plan belongs to one person: their coordinator, their devpod, their cockpit. This
note is about sharing one plan for a feature among the 3–5 people of a team, from the
first stakeholder request to the last line of code. Programs across several teams and
systems are out of scope.

**Terms.** *The plan* is the whole shared thing (a feature in the examples here, or
bigger): its goal, documents and questions, and its tasks. *A task* stays a task at any
level, with its *parts* (subtasks); a coordinator may work on one as on a plan (its
*focus*), but it is not called a plan. *Plan level*: what belongs to the whole plan, not
to a task (plan questions Q1, Q2; the plan's documents; team tasks, a person's to do).

## Team mode: one ATF, solo or with a team

One version of ATF, with a switch: `[team] enabled` in your config (`atf team on` / `off`,
atf-web: Settings › Yours › Team; `ATF_TEAM=1` / `0` over it). **Off, the default**, ATF is
one person's, as before: no plan is shared, joined or synced, the sync process takes no
plan and connects to no database, nothing is scanned for secrets or held back, and atf-web
shows nothing of teams (no Mine / Whole plan, no sharing, no "who you are", of Settings ›
Team only the switch). `atf plan share | join | sync` and `atf sync` refuse and say how to
turn it on. **On**: everything below. Turned off with a shared plan here, the plan stays
usable on this devpod and says it is not synced; what is written meanwhile is pushed once
it is on again.

What is not about other people is the same in both: plan questions with a lifecycle, a
coordinator per task (its focus), a task's parts waiting on what it waits on, where a
plan's tasks worked (Repositories), "plan" for the top level. The agents get the skill's
team part (`skill/atf/team.md`: people, holders, nobody's tasks, conflicts, secrets) only
on a shared plan: its coordinator's prompt names the file; the skill itself
(`skill/atf/SKILL.md`) is one person's.

## What makes ATF work, and must stay

- **The coordinator knows everything about the plan**, including the ongoing work, and
  is the one partner its person talks to. In a team, every person's coordinator knows the
  whole plan. Nothing is hidden from it.
- **Humans drive.** The coordinator suggests, the human decides. People talk to each other
  directly when something changes ("Greg called: approach A is off"); ATF does not
  replace that.
- **No fixed roles.** People wear different hats depending on the topic. Who answers a
  question, who decides, who integrates something is up to the team, case by case. ATF
  does not route by role, assign deciders or escalate.
- **No locked-in workflow.** The coordinator and its person decide how to organise the
  work (user tasks for calls with other teams, notes of what was discussed, tasks
  adjusted to what is left), as today.
- **ATF relieves people of the tedious work** and makes sure information is kept and
  always available.

## A typical feature

1. **Discovery.** Greg, the product owner, creates the feature because stakeholders asked
   for it. He talks to several teams and people to understand what they need. That work
   is planned like any other: "talk to team A about B", "prepare a summary of X for the
   meeting with Z". His coordinator helps as it sees fit: user tasks, notes, adjusting
   what is left. Stakeholders ask what it will cost.
2. **Grooming with the lead engineers.** Greg presents it to Pascal and Marc. They build a
   common understanding and discuss possible approaches with rough estimates; some change
   the requirements. Their coordinators read code to judge what an approach would take.
   Greg goes back to the stakeholders; this repeats until an approach is chosen.
3. **Team grooming.** Greg presents the feature to the team. A concrete design is found
   together. Someone may prepare proposals with their coordinator beforehand, or a
   coordinator is asked during the session ("does the payment service already have this
   API?", "what would change in service X?").
4. **Implementation.** Usually one person drives it. Gaps come up: requirement questions
   for Greg (answered at once, or after days with the stakeholders), technical ones for
   Pascal, Marc or both.
5. **Throughout.** Anyone may want to know what was decided earlier, which conclusions were
   accepted, and why.

Tasks run through all of it. What changes over a plan's life is who does them and what
they produce: understanding and answers early, code later.

## The model

What is new compared with today:

1. **Several people on one plan.** Each has their own coordinator, which knows the whole
   plan. Tasks and questions can be for a named person, not only for "the human".
2. **Plan-level tasks and questions.** Besides the task-level ones (part of someone's
   work, as today), a plan has tasks and questions that belong to the team: unassigned
   ("someone needs to clarify the fee rules") until somebody takes them up, or for a named
   person. Everything is visible to everyone at both levels.
3. **Links between items.** "Raised by T7", "answers the question in T7", "replaces T3".
   Promotion needs no command of its own: a coordinator turns a task-level question or
   task into a plan-level item and links it to where it came from, when its person
   asks for it or agrees to its suggestion. Links let anyone follow a thread later (the
   fee rule was clarified because of Tom's cancellation task). They are useful in solo
   plans too.
4. **One shared plan.** Stored so that everyone's ATF reads and writes the same plan.
   Coordinators run on their person's devpod, as today.

What stays as today: tasks (agents' and people's own), questions, documents, checkpoints,
reviews; a coordinator restarts from the plan alone (`plan show`, `status`, the
checkpoint), which is also how it gets on top of everybody else's work. A solo plan is a
team plan with one person.

### People: trace, not ownership

- **A person is their email**, set once (as for git; possibly taken from the git config).
  The email is what identifies them. **Their name is their own choice:** Settings › You ›
  Your name (else the first word of git's `user.name`) goes with what they write, and the
  plan shows the latest each person wrote, to everyone. A short name you gave someone
  (`[people]` in your config, also for `--for greg`) wins on your screen; two people with
  the same name get their email's part before the @ added (Tom, Tom (tom.b)).
- **Trace:** every agent carries its person (shown as `tom/earn`), and so does every entry
  in the plan's log: who asked, who answered, who noted, whose agent ran what. A trace says who
  did something, not who owns it. A task Lea continues after Tom shows both: what
  `tom/earn` did and what `lea/…` did after it.
- **Ownership only where it is needed.** A plan-level item can be for a named person or
  taken up by someone; many have no owner. A task has no owner: anyone can continue it,
  picking it up from the plan as a restarted coordinator does (checkpoint, notes, what is
  left). An agent's questions and permission requests go to the person whose agent it is.
- **Finished work stays reachable:** when a task is finished, its uncommitted work is stashed
  somewhere others can reach (e.g. ATF's change snapshot as a git ref in the remote), so
  whoever continues it finds the code. Hard to enforce otherwise. Work in between is cheap
  to recreate and not worth stashing.
- **What a coordinator writes itself is recorded, not left to rules.** Coordinators cannot
  be relied on to attach documents or to put their own changes into a task. The harness
  adapters already see every file the coordinator and its agents write; ATF records those
  outside the code in the plan's trace, with their content. Nothing is lost, everyone's
  coordinator can find it ("Tom's coordinator wrote a summary of the call with team A"),
  and making it a proper plan document is still something a human asks for.

### One person holds a task

Every coordinator knowing the whole plan is not enough: with nothing saying whose a task is,
every coordinator handles every task. Tried with two real coordinators on one plan, both
planned the feature, both took every answer as theirs (Greg's "yes" answered Lea's
coordinator's question too) and both reviewed the same task. So each task is **held by one
person**, and only that person's coordinator handles it.

- **Who holds it:** a top-level task, nobody until someone takes it (the plan's work is
  open to the team, not its planner's), unless it is created for someone (`atf add --for
  lea`). A part of a task, its parent's holder: only the holder's coordinator adds parts
  to a held task; anyone adds parts to a nobody's task (planning it, grooming it into
  pieces), and they are nobody's too. Taking a task (Take, `atf take`, or starting its
  coordinator) takes its parts nobody holds with it, and so does giving it: its holder
  shapes and runs all of it. A part someone else holds stays theirs, and ATF says so ("T4.2
  stays Lea's"); a focus coordinator is told which parts inside its task are others'.
  (A private plan: everything is its person's.)
- **Handling is the holder's coordinator's alone:** starting its agents, reviewing,
  approving, requesting changes, blocking, cancelling, adding parts. ATF refuses another
  coordinator and says whose it is and what to do instead (a note, a plan
  question, telling its person); a nobody's task, someone takes it first. Adding to a task
  (notes, questions, findings) stays open to everyone.
- **Taking:** people take tasks (Take in atf-web, `atf take T1`). A coordinator takes a
  nobody's task only when its person tells it to, with their words (`atf take T1 --relay
  "…"`, refused without), and creates one for someone (`--for`) only when told whose it
  is. It never asks its person which part they want: who takes what is decided between
  people, on the plan's tasks. Taking over what
  someone else holds is a person's act alone; they are told (in their Needs you, until
  seen). `atf give T1 lea` (a coordinator gives only what its person holds). Two people
  taking it at once is a conflict, as any other.
- **People, not coordinators:** coordinators never address each other. A coordinator's
  question is for its own person and answered by them alone; a person's words are for
  their own coordinator. The coordinator's prompt says only whose it is (no list of the
  others): ATF scopes what it sees.
- **A coordinator's question to its person has a lifecycle**, as any plan
  question: `atf plan ask` makes it a Q item for that person alone (Q4). They answer it (or
  their next note on the plan does), or drop it with a reason, which goes back to the
  coordinator as their answer. Its coordinator drops it when it no longer applies, or asks
  again `--instead Q4` (replacing it). Tried without: a question asked at the start ("which
  part do you take on?") stayed in Lea's Needs you after the plan had moved on, with a
  second one beside it, and the only way out was to answer.
- This is responsibility, not a lock (see Considered and dropped): nothing stops anyone
  writing; what is handled, and by whom, is clear.

### A coordinator's focus

A team's plan is a project plan: its top-level tasks are topics, each a person's to shape
once they take it. Shaping a topic is what one person does with ATF today for a plan, one
level down: refine it, break it into parts, start agents for them. So a coordinator can be
started **on a task**, at any level, as its implementation plan: **one coordinator per
focus**, as there is one per plan today (Greg working on two topics runs two).

- **Its focus is its plan:** it shapes the task (parts, deeper as needed; a simple one
  needs none: one agent does it), starts agents for its parts, reviews and finishes them.
  `atf status` shows its task (`--all`: the whole plan). Its checkpoint is the task's (`atf
  plan checkpoint` writes it there, a new session starts from it); its documents folder is
  the task's own (`docs/T3/`; a document the whole plan needs: `atf plan docs --promote
  <file>`); its questions to its person are about the task (`atf plan ask`, linked to it).
- **It knows the whole plan** (`atf status --all`, `atf plan show`) and changes it
  whenever its person asks: a new top-level topic with its parts, found on the way, is
  added then and there (nobody's, unless the person says whose). The plan is shaped at
  any time, by anyone's coordinator, not only by grooming.
- **Woken for its focus:** its task's subtree and its person's words on it (talking to it
  happens on the task). Everything else is an "elsewhere" summary, as before. A coordinator
  without a focus (the plan's) handles the rest of its person's work and their words on the
  plan.
- **A task that waits** (T2 on T1) can be taken and coordinated: its holder shapes it
  meanwhile. Its parts wait on what it waits on (T2.1 on T1, via T2), so no agent starts on
  them before; taking it says so ("waits on T1"), and so do its coordinator's prompt and
  status.
- **Started** from a task in atf-web (How it gets done › Plan its implementation) or `atf coordinate --focus T3`; only
  on a task its person holds, or a nobody's one, taken then. It is named after the task
  (hannibal-t3, hannibal-greg-t3) and resumes its own session.
- **In the cockpit** (Mine), a task you coordinate looks like a plan does today: a card of
  its own in In flight (its coordinator, where it stands, its work), in its plan's colour
  under a one-line header for the plan (how far it is, its coordinator: a click opens it);
  your work outside them last ("the rest of the plan"). Needs you and the terminals are
  grouped the same way, and ◎ on the card focuses on that task alone
  (`?focus=<plan>/T1`). A plan where you coordinate no task stays one card, as a private
  plan always is. The Plans panel in Mine shows only your part of such a plan: each task
  you coordinate with its parts, what else you hold there ("Also yours"), and the way to
  the whole plan. The plan's structure is the Plans panel's in the whole plan: in a shared
  plan it says whose each task is, ◆ marks a task someone coordinates (yours: a click
  brings its card), Take on a top-level one nobody has. In flight is what happens now:
  yours (Mine), or everyone's by person (the whole plan, V), where Needs you tags each item
  with its top-level task.

### Coordinators kept current

As today, `atf wait` wakes a coordinator only for what concerns it, and it reads the rest
when it needs it. In a team, what concerns Tom's coordinator is what is addressed to Tom
or said by him, what is about the tasks he holds, and what is linked to them (Greg's answer to
the promoted question). Other people's progress, notes and finished tasks do not wake it;
whenever it is woken or Tom talks to it, it gets a short summary of what changed in the
plan since it last looked (Lea took over T9, Greg answered Q4, Marc wrote a design note)
and judges what matters, as it reads code partially today.

What matters to Tom's work but is linked to nothing (Marc chose a different API in a design
note) is handled by people: Marc tells Tom. Or Marc's coordinator, knowing the whole plan,
notices the impact on Tom's task and suggests a plan-level item linked to it; Marc
decides.

### A directory per task

What used to be a sub-plan is a task with parts, the same kind of work as a plan today
(any number of repositories). A person's coordinator works at plan level, or has a task as
its focus (see A coordinator's focus). Each task someone implements
gets what a plan gets today: a directory of its own in the plan's project folder, with
a worktree per repository it touches, one branch name for the task in all of them
(`~/atf/projects/fee-rules/T3-cancellation/payment-service`, branch `atf/fee-rules/T3`).
Its agents start there, so tasks done in parallel (by one person or several) never share
files. The task records its branch and repositories (by remote URL, not local path), so
whoever continues it on another devpod gets the directory rebuilt from the pushed branches,
from their own clones in the project folder: starting an agent, or a coordinator with the
task as its focus, does it first (or `atf workspace T3`); with no clone of one of its
repositories there it is refused, naming it, rather than started in the project folder. The
directories stay local. A command makes and records it (`atf workspace T3 --repo …`):
branch names and the record do not depend on a coordinator following the skill. The
plan's `.atf/plans/<id>/` (log, documents, scratch) stays the plan's.

**Where things are is each devpod's own.** The log never relies on a local path: plan
settings are events (the same for everyone), a task records its branch and repositories
by remote URL. Each person chooses where a plan lives on their devpod, when creating it
(as today) or when joining a shared one (`atf plan join <id> [--dir …]`, or atf-web's
**Join a shared plan**, the second tab of New plan: the team's shared plans as a table,
the one picked shown before joining (its goal, people, tasks and whose they are, open
questions, documents, read from its shared log), then the same choice of where as for a
new plan); their ATF finds it there (its registry, `.atf` up
from where they are) and resolves everything against that folder (T3's directory:
`<their folder>/T3-cancellation`). Nothing is filtered by person: no event says where
anything is. Paths in the trace (recorded writes, snapshots) say where it happened, and
are never used to find a file on another devpod.

**Plans made before this keep working as they do.** Task directories are a plan setting
(`task_dirs`): new plans have it, older ones not unless a person turns it on (`atf plan
update --task-dirs on`). What the coordinator is told about them comes from ATF for
plans that have it (its prompt, `plan show`), not from the skill, which only says to
follow that; an agent starts in a task directory only when one is recorded.

The coordinator coordinates all of this, so it must be very aware of it; as with
documents, being told is not enough:

- **ATF does the mechanics.** `atf spawn` / `atf dispatch` start an agent in its task's
  directory (the nearest task up the tree that has one: T3.2 runs in T3's); the
  coordinator passes no path. Starting an agent for a task being implemented without a
  directory is flagged, with the command to make one.
- **The coordinator always sees the layout.** Its prompt and `atf plan show` list the
  task directories: task, branch, repositories, whose devpod ("T3 · atf/fee-rules/T3 ·
  payment-service, web-app · Pascal"); a restarted coordinator has it from the plan alone.
  Another task touching the same repository at the same time is shown too (the earliest
  warning of a merge to come).
- **The skill covers judgment only:** which level it works at (shaping the plan or
  implementing a task), when work deserves a directory of its own rather than being a
  subtask, and that two tasks changing one repository in parallel is worth telling its
  person.

**Which repositories the plan worked in** is shown to everyone, cloned or not (`atf plan
show`, atf-web's plan page: Repositories; a task: "worked in", its parts' included). A
task worked in a repository when its snapshots differ there (when it started and when it
last left in_progress: the commit checked out and its files), or its task directory has
it. Each with its URL, its tasks and whose, the branch, and "not on this devpod" where this
devpod has no clone of it: an agent that needs it gets it with its task directory. Known
only from snapshots (the change mode `snapshots`) and task directories: a task at work
without a directory shows once it leaves in_progress; a repository without a remote URL is
named by its path, which means nothing on another devpod.

### The cockpit

- **Needs you:** what is addressed to you, and what your own coordinator and agents ask
  (permission requests included). Other people's agents never show up there.
- **The plan:** everyone's tasks, agents shown with their person (`tom/earn`). Nothing is
  filtered by ownership.
- **Plan-level items:** the open ones, with or without an owner, visible to everyone
  (whether in an area of their own is a detail for later).
- **What changed since you last looked:** the summary the coordinator gets too.

### Storage: Postgres, directly from the devpods

- **Each devpod keeps a local copy** of the plan (`.atf/plans/<id>/events.jsonl`, as
  today) and syncs it: sends its new events, fetches everyone else's. Fold, the plan cache,
  `atf wait` and atf-web stay as they are. Storage is an adapter: local only (a solo plan)
  or Postgres; an ATF service in front of Postgres would be another adapter later.
- **Postgres (Azure), which every devpod can already reach.** The database numbers the
  events of a plan; a devpod's own events are pending until numbered. Most events add
  something, so concurrent writes are just two events in some order. `LISTEN/NOTIFY` tells
  `atf wait` of new events at once.
- **Local first, synced at once** (not written straight to Postgres: a database outage
  must not stop the team's work). A write fetches what is new first, checks against it,
  appends locally and pushes right away; a push says which number it was based on, so an
  event keeps its place unless someone wrote in between (the same moment, or an outage).
  Then the local log is rewritten in the database's order (readers already cope with a
  log replaced). During an outage ATF works on, showing since when it is not synced, and
  pushes when the server is back.
- **A sync process per devpod** (in ATF's session daemon and atf-web, or `atf sync`; one
  per machine) does the network part: writes stay local and instant, it pushes them the
  moment they land and writes in what others push as soon as Postgres notifies (one
  connection per server, `LISTEN`). Not running: shared plans work locally and say so.
- **Login: an Entra token as the password**, printed by `token_command` ([team] in the
  person's config, e.g. `az account get-access-token --resource-type oss-rdbms`), run
  again for every connection (an open one outlives the token). The role is the person's
  email, so the database knows who pushed without a mapping (`atf_people` for others).
- **ATF's own small Postgres client** (TLS, password / SCRAM, statements, `LISTEN`): no
  dependency to fetch through the company's npm repository; one connection and a few
  statements need none of a library's optimizations. A push is one round trip
  (`atf_push`: lock, number, stamp the person, store, notify). `atf team setup` prints
  the schema (once per team), `atf team check` tries a devpod's access. atf-web has
  it all under Settings › Yours › Team (shared plans): the server, the login, the login
  command, TLS, what happens without gitleaks, the team's own secret patterns, and a
  Check button that runs `atf team check`.
- **Conflicts are shown, not resolved:** two devpods changing the same item while out of
  sync (both start T4; one marks done what the other just blocked), two people's or one
  person's on two devpods (a cancel undone by a start), keep both events in the
  database's order; the plan shows the conflict and it is in Needs you for each. ATF
  picks no winner.
- **Ids made while out of sync** (T5, a subtask's T1.3, Q4, C2) are made on the devpod:
  two devpods can both make T5. Before it pushes, a devpod fetches what is new and gives
  what it created meanwhile, whose id was taken, the next free one (T5 → T6), with every
  reference to it in its own pending events (parent, dependencies, notes on it, outline ids
  under it); a note on the task says it was T5 here, for whoever knew it by that id. The
  push goes through only when nobody pushed since (`atf_push_strict`; else it fetches and
  renumbers again). A server without it (`atf team setup` not run again) or another devpod
  on an older ATF can still store both: the second is not shown, and it is a conflict for
  both people (not silence). A task directory's folder and branch keep the name they had.
- **A database user per person**, created by a script run against Azure when the team
  feature is installed on a devpod. The database maps its users to emails and emails to
  names, and stamps each event with the email of the user who wrote it: the trace cannot
  claim to be someone else.
- **What coordinators write elsewhere, and stashes** are stored in Postgres too, for now.
  Documents: Postgres or git on GitLab (open, below).
- **Stays local:** live command output, terminals, harness sessions, open permission
  requests.

### Private plans, and sharing one

Plans stay private (local) unless shared: experiments, spikes, anything personal. A plan
can be created shared, or shared later by its person (asking the coordinator, or `atf plan
share`): its event log moves in its order and becomes the shared plan's beginning, marked
as imported; events from before people were recorded get the person (`w1` →
`greg/w1`); its listed documents are copied into the plan's document folder, finished
tasks' stashes with them. Others take part with `atf plan join`, choosing where the plan
lives on their devpod. In atf-web a shared plan's header says so everywhere (`⇄ 3`: how
many people are on it; who shared it, when, and its sync on hover, red while the sync
fails).

**`human` is the writer's person.** Agents, coordinators and atf-web go on writing
`human` ("for the human", a review or a task for the human, a permission request, the
human's own actions); in the log it means the person of whoever wrote the event (Greg's
agent asks the human: Greg). A question or task for someone else names them (`--for
greg`). Nothing is rewritten when a plan is shared, and a private plan is unchanged (every
event's person is you); Needs you, your tasks and notifications show a `human` item only
to its person, and the views name them. Live output, terminals and sessions stay local. The local plan
is the synced copy from then on; the coordinator carries on. Sharing is not undone.

### Leaving, putting away, disk (designed 2026-12-11; built: no pause for a shared plan, one clone per repository, handing clones over, the disk view, put away and continue, closing offers the directories, found clones taken in)

A shared plan lives in the database until it is closed. What a person needs is not to
stop it for everyone but to have it out of their way, or off their disk, and back when
they continue; and sometimes to leave it.

**No pause for a shared plan.** Pausing writes the plan's status, so it paused the plan for
everyone (off everyone's Needs you, no notifications) while its agents went on; "on hold"
is said with a note or a question. A solo plan keeps Pause.

**Each person's relation to a shared plan:**

| | Kept on this devpod | Others see | Back with |
|---|---|---|---|
| **Active** | everything | them | |
| **Muted** | everything | them | Unmute |
| **Put away** | a stub: the plan's id, where it syncs, where it lived | them | Continue |
| **Left** | nothing | "Lea left" | Join again |

- **Muted:** off their Needs you and notifications, except what is addressed to them by
  name (a question `--for lea`, a review of theirs). Nothing is removed. Their own choice,
  on their devpod only (as Hide: in the browser's or the devpod's settings, not the log).
- **Put away** frees the disk: the plan's task directories and its local folder go (the
  log and documents are in the database; its scratch folder is never shared, so it stays in
  the stub). **Continue** pulls them back; task
  directories come back when the person or an agent starts on a task (`atf workspace`, as
  on another devpod). They stay on the plan: questions for them still reach them, their
  tasks stay theirs, the plan is listed under Put away.
- **Left:** as Put away, and no longer on the plan. People are derived from the events
  today, so leaving is an event (`plan.left`, the person); before it, what is theirs is
  settled, walked through rather than refused: tasks they hold handed to someone or
  released to nobody, questions for them redirected or dropped. Their trace stays. Joining
  again undoes it.

**A task can be put away on its own.** A task directory holds code only (a worktree per
repository on the task's branch, its build output); what agents and coordinators know is
the plan's (log, notes, checkpoints, documents, scratch) and stays. No other task works in
it (each has its own), code building on it comes from its pushed branch, and its changes
show from that branch against its base. So removing T3's directory is a cleanup, not a
state: it comes back when an agent or a coordinator with T3 as its focus starts
(`atf workspace T3`, as on another devpod). The unit is the directory: a task's parts work
in it (T3.2 in T3's), so T3 goes with its parts, never T3.2 alone. Refused while a session
runs in it, naming it. A task nobody started has no directory. Putting a plan away is the
same for all its task directories, and for a shared plan its folder besides.

**Clones: one per repository per devpod.** What takes the space is the repositories:
today each plan's project folder has its own clones (cloned by the person; task
directories are worktrees of them), so a repository worked on in three plans is on the
devpod three times, with a checkout and build output per task besides. Instead ATF keeps one
clone per repository (by remote URL) in a folder of its own (`~/atf/repos/<host>/<path>`):
written by ATF only (cloning, fetching, adding worktrees), possibly bare. Branch names are
per plan and task (`atf/fee-rules/T3`), so plans never collide in one clone. A repository's
objects are on disk once. Existing plans keep their clones; a person can hand one over
(ATF moves it into the shared place when no other one is there, and makes the plan's
folder use it). A very large repository mostly read can be cloned partially
(`--filter=blob:none`: contents fetched when needed), an option, not the default.

**Reading and changing are apart.** A plan often reads many repositories and changes a
few, or changes many:

- **Reading:** beside each shared clone, one checkout of its default branch, read-only on
  disk, shared by every plan; a plan's folder links it for each repository the plan uses
  (`fee-rules/payment-service`), so its coordinator and agents look and search across them
  as today. Exploring twenty repositories costs a plan nothing. Read-only, because a
  `git checkout` or a commit there would change it for every plan: it fails, and the agent
  asks. Brought up to date when asked or when a coordinator starts, while nothing reads it
  (a plan reading at a commit of its own until it updates: later, if needed). Reading
  another branch (a release, a colleague's) gets a read-only worktree of its own, removable
  at any time.
- **Changing:** a task's directory has a worktree only for the repositories it changes, on
  the task's branch: one repository, one checkout; twelve, twelve; the history never twice.
  A repository a task starts to change is added to it (`atf workspace T3 --repo …`).

**Which repositories a plan uses** is the plan's, by URL (an event, the same for everyone):
someone joining or continuing on another devpod gets the missing ones cloned and linked;
Repositories shows each as read or changed (by T3, T5); the cleanup knows which shared
clones are in use. Getting one and registering it are one step, `atf plan repo add <url or
clone>` (cloned into the shared place if missing, linked, recorded: who, why), run by the
coordinator when it needs one (its prompt and the skill say so, and there is no other way
into the plan's folder) or by a person (atf-web: Repositories › Add). Automatic as well: a
repository a task changes (`atf workspace --repo`, as today); a plan's older clones offered
once ("these 7 clones are here: register them with the plan?", and hand them over).
`atf plan repo remove` unlinks and unrecords; refused while a task directory has a worktree
of it; the shared clone stays while another plan uses it.

**Agents use git, not ATF, and that is fine.** Models are trained on git: they will
`git clone` into the plan's folder, make branches, `git worktree add`. Nothing relies on
them going through ATF; git's state is the truth, ATF's records follow it:

- **Found and taken in:** on a coordinator's start, on sync and before any cleanup, ATF
  looks for repositories and worktrees in the plan's folder it does not know: one is
  registered by its remote URL (marked found, shown in Repositories) and offered to be
  handed over ("payment-service was cloned into fee-rules/ by w2 (1.4 GB): use the shared
  clone?"). Adapters that see shell commands (src/permissions.mjs reads them) can take a
  `git clone` in when it runs; not needed.
- **Branches as git has them:** a task's branch and base are read from git, not only from
  the record.
- **The shared part guarded:** reading checkouts read-only, shared clones written by ATF
  only; agents work in their task's worktrees.
- **Cleanup trusts git only** (below): a clone made behind ATF's back is protected by the
  same checks.
- Not blocking `git clone` through a harness's hooks: possible in some (Claude Code), not
  in others (Copilot), and it fights the model; finding and taking in works everywhere.

**A task's base is explicit; merging is the coordinator's.** A task's branch starts from
what the coordinator gives when its directory is made (`atf workspace T3 --base
origin/main`, `--base atf/fee-rules/T2` to build on T2, a release branch); without one,
from the plan's default if it has one (optional: "this plan works against
`feature/late-fees`"), else the repository's default branch (`origin/HEAD`), freshly
fetched: never what a shared clone happens to have checked out. Where a task goes when done
is the coordinator's to organise, per task and changeable: a merge request to `main`, into a
plan branch merged once at the end, stacked on another task, or left to a person. ATF
prescribes none of it; it records each task's branch and base (a restarted coordinator,
another person sees how the work is organised) and reads from git whether a branch is
merged and where. People merge (merge requests, review); a coordinator can say a task's
merge request can go, a workspace (GitLab) can open it. A branch merged into its target: its
task's directory can go without asking.

**Only what can be rebuilt is removed.** Before a task directory or a clone goes, ATF
checks each repository in it:

- uncommitted changes, or commits not pushed (on the task's branch or any local branch),
  or stashes: offered to push them (the task's branch) or save them as a ref (Finished
  work stays reachable), else that one is kept, saying why;
- ignored files: build output is rebuilt, local settings (`.env`, an IDE's) are not; ATF
  lists ignored files outside the usual build folders (`node_modules`, `target`, `dist`,
  …) with their size, and the person decides;
- a clone still used by another plan's task directories stays (only the worktrees go).

**Solo plans** have no database to restore from: their folder stays (it is small, the log
and documents); putting one away removes its task directories only, under the same
checks. Closing a plan (solo or shared) offers to remove its task directories.

**Disk, in atf-web:** per plan, its task directories and the clones they use, each with its
size and whether it can go (pushed, merged, or what holds it back); finished tasks whose
branch is merged first. Removing is a button per directory and one for all that can go.
The shared clones have a list of their own: size, which plans use them, last fetched.

**Built (2026-12-11):** Pause off for shared plans; one clone per repository
(src/repos.mjs: bare clones in `~/atf/repos` (`ATF_REPOS_DIR`, `[repos] dir`), made from a
clone of it here when there is one (its objects hardlinked) else from the URL; reading
checkouts locked, their own git metadata too, so a checkout or a commit there fails;
`atf plan repo add|remove|sync|update`, the list naming clones in the plan's folder it does
not list; joining links them; task directories are worktrees of the shared clone, a new
branch from `--base` or `origin/HEAD`, tracking nothing; the coordinator's prompt and the
skill say so). Handing an older plan's clones over: `atf plan repo hand-over <clone> | --all`
(src/repos.mjs handOver): first what it would do (branches, stashes, tags, ignored files
with sizes, the disk freed); with `--yes` its branches (unpushed too), stashes (as
`refs/atf/stash/<name>/<n>`) and tags copied into the shared clone and checked there,
ignored files that are not build output moved to `.atf/kept/<clone>`, then the clone
removed and its path a link to the checkout. Refused with changes not committed, other
worktrees of it, or a branch differing from the shared clone's of the same name. The disk
view (2026-12-12, src/disk.mjs): `atf disk` (the plan's task directories, each with its size
and whether it can go: merged, pushed, or committed and kept on its branch; its own clones),
`--all` (every plan here, the shared clones with their task directories and last fetch);
`atf disk remove <task>… [--open] | --can-go [--yes]`; atf-web's Task directories show the
size with a Remove button per directory and one for all that can go. Only finished tasks'
directories (done, cancelled, failed): an open task's is where its agent works, or will (a
process working there now is all the check would see); the CLI takes one by name with
`--open`, and freeing a whole plan, open tasks included, is Put away. A directory stays with changes not
committed, commits on no branch, or a process working in it (any process's working
directory, lsof or /proc: sessions, agents in any harness, a terminal); ignored files that
are not build output and files beside the repositories go to `.atf/kept/<directory>`.
Only finished tasks' directories go one by one (an open one by name, `--open`). Put away
and Continue (2026-12-12, src/away.mjs): `atf plan away [--yes]` (first what it would do)
removes all the plan's task directories, open tasks' too, under the same checks, and a
shared plan's documents (`docs/`); its log stays (small), so a plan put away can still be
looked at, read-only (the store refuses writes; it is not synced meanwhile), and its scratch
folder stays (never shared); refused while a directory holds something, its coordinator or
agents run (the session daemon's), or a shared plan has what only this devpod has (events
not synced, documents changed here or held: it is synced first). `atf plan continue <id>`
syncs a shared plan (what others did meanwhile, its documents) and makes the directories
of the tasks still open again, each on its branch from the shared clone (finished meanwhile:
not). Whenever a task directory is made again (Continue, `atf workspace`), what was set aside
from it (`.atf/kept/<dir>`: a `.env`, notes) moves back, never over a file that is there. The sync process leaves a
plan put away alone; `atf plan list` and atf-web's Plans list them under Put away
(Continue), off Needs you; atf-web: Put away… on a plan's page shows what it would do, then
does it. While put away, what is addressed to the person is not seen until they continue.
Closing a plan offers its task directories (2026-12-12): a closed plan's can all go, open
tasks' too (nobody works there any more), under the same checks; `atf plan status
completed|failed|cancelled` and atf-web's Close say how many are still here, and a closed
plan's page shows only those, with Remove them (what stays says why). Reopening it (atf-web,
`atf plan status active`) makes its open tasks' directories again, as Continue does (in a
shared plan only the ones made by you: a teammate's belong on their devpod).
Found clones taken in (2026-12-12, src/planrepos.mjs): a clone in the plan's folder it does
not list (made behind ATF's back) is registered by its remote URL, marked found (where:
`at`), when a coordinator starts, before any cleanup (`atf disk`, putting away) and when
the person looks (`atf plan repo`, atf-web's plan page); never for a closed or put-away
plan. Taking in only records: handing a clone over changes the folder, so it is offered,
not done. atf-web's Repositories: found ones marked, the plan's own clones with their size
and Hand over… (what it would do first: branches, stashes, tags, what is kept aside; then
done), and Add a repository… (its URL or a clone of it, why on the next line; the same as
`atf plan repo add`). Not taken in on sync (a scan per sync is too often for what it buys).
Not yet: Leave, Mute.

**Order:** Pause off for shared plans; one clone per repository, with reading checkouts,
`atf plan repo add` and finding clones made behind ATF's back (the largest saving: what
fills devpods at work is clones); explicit bases; the disk view with safe removal of task
directories (solo and shared); Put away and Continue; Leave (the event and the settling);
Mute.

### Documents

- **Plan documents** (call notes, summaries, requirements, approaches, design, decisions)
  live with the plan; documents that ship with the code are code. Moving something from
  the plan into the repo is work someone asks for. Pages of GitLab wikis may later be
  linked from a plan.
- **A folder per plan** in each devpod's local copy, with subfolders. Coordinators and
  agents use plain file tools; whatever is written there is a plan document, nothing to
  attach (coordinators cannot be relied on to attach: seen often). Plan folder =
  document, repo = code, scratch and temp folders are neither, anything else is recorded in the trace.
- **A scratch folder per plan** for temporary artifacts (intermediate data, extracted
  specs, throwaway drafts): not a document, not recorded, **never shared**, local to each
  devpod. It lives as long as the plan and is cleared only when a person says. What is
  worth sharing is worth being a document.
- **Versioned, any file format**, each version with its person. A conflict that cannot be
  merged goes to that person's Needs you; their coordinator merges when asked.
- **Storage adapters, possibly both offered, chosen per team:**
  - *Postgres, beside the events:* a save is an event, its content in a blob table, the
    folder synced like the events. One store, order and trace; the plan shows a document
    as of any event. A save records the version it was based on; if another landed
    meanwhile, both are kept (`git merge-file` merges text; for binaries a person
    picks). History, diffs and browsing only in ATF (atf-web needs a version list and a
    diff per document).
  - *A GitLab wiki's repository as plain storage* (a normal repository's main is
    protected: merge requests with mandatory reviews): one folder per feature, no
    branches. ATF commits each write with the person as author, pushes, and pulls what
    others wrote. The document is pushed first, then the event with the commit hash is
    written; commits without an event (a crash in between) are found and recorded by the
    sync; commit messages carry the plan and the person. Visible to everyone in GitLab,
    part of the company's documentation (scanned for secrets and sensitive data), and
    outlives ATF; only its page formats show as pages, a bonus (an agent can write
    Markdown pages linking the rest). Executables and zips are blocked, a size limit
    applies.
  - (Considered: a documents repository with a branch per feature, a merge request to
    main at the end if the team wants: branches to keep track of, worse to browse.)

  Postgres is cleaner technically (conflicts never block); the wiki is the better home
  for the documents themselves, at the price of a git sync in the background (stuck
  merges). Events stay in Postgres either way: writing and reading them must be quick
  (events in git: a commit and push per event, no notifications, collisions between
  busy coordinators).

**Built: Postgres** (`src/docsync.mjs`). The sync process notices a change in a shared
plan's documents folder (a second at most), uploads the content (`atf_blobs`, by its
sha256), then writes `plan.doc_saved` / `plan.doc_deleted` with the version it was based
on; what others saved is written into the folder, unless it was changed here too. Two
versions based on the same one: the devpod whose version came first in the log merges,
text with `git merge-file` (a clean merge is saved as a new version), otherwise its own
stays and the other is written beside it (`design (greg).md`), a conflict (C…) for both;
a person settles it (their coordinator merges when asked), deleting the one not wanted.
Sharing and joining carry the documents; documents over 50 MB stay local (the sync
process says so). Recorded writes' contents go up too: `atf plan files` and atf-web show
one written on another devpod. atf-web shows each document's versions and the diff between
them. Still open: a document as of an event.

### Secrets

What a shared plan shares goes to the whole team, so it is checked for secrets before it
leaves the devpod (`src/secrets.mjs`). A check is a safety net, not a guarantee: a password
in prose, or a secret with no recognisable shape, passes; a binary format (xlsx, a zip)
hides what it holds.

- **Two scanners:** gitleaks (its maintained rules, entropy) and ATF's own patterns (keys,
  tokens, JWTs such as Entra tokens, connection strings with a password, `secret = …`
  assignments), plus the team's own (`[team] secret_patterns`: an internal host, a token
  format). Where gitleaks is installed both run; a finding of either counts.
- **gitleaks is required for documents and recorded writes.** Without it they stay on the
  devpod (in its person's Needs you, and `atf team check` says so) unless its person
  chooses ATF's patterns alone: `[team] secret_scan = "patterns"`.
- **Documents and recorded writes' contents:** one that looks like it holds a secret is
  held back on its devpod, the version before it stays the team's, and its person sees it
  in Needs you (atf-web: Share anyway, Open it; `atf plan docs` lists them). Once the secret
  is taken out it is shared by itself; if it is none, its person shares it anyway (`atf plan
  docs --share-anyway <file>`), that version only: a later change is checked again.
- **Where secrets live is never recorded with its content:** a coordinator's or agent's
  write under `~/.ssh`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.config`, the harnesses' homes and
  the like, or to `.env*`, `.npmrc`, `.netrc`, keys and keystores, is recorded as written,
  without its content or a hash of it.
- **Events** (notes, questions, answers, checkpoints, descriptions): a shared plan's event
  whose text looks like a secret is not written; the writer is told to leave the secret out
  (say where it is instead). With gitleaks both scanners check, without it ATF's patterns:
  a missing gitleaks must not stop the team's plan. Not a secret: `--allow-secret`.
- **Sharing a private plan** checks its whole log first: a log is not rewritten, so a
  secret in it is rotated before the plan is shared (`--allow-secret` then).
- A secret that got out cannot be called back from the other devpods: rotate it.

### Example: a question promoted

Tom's agent, implementing cancellations, asks: does a partial cancellation refund the
fees? Tom's coordinator suggests making it a plan question; Tom agrees. Greg sees
it, clarifies it with the stakeholders, and answers it days later. Tom's coordinator
learns of the answer (it knows the whole plan) and the task continues. The answer is
plan-level knowledge: Lea's coordinator, working on refunds, can use it without anyone
telling her. The question stays linked to Tom's task.

## Considered and dropped

- **Locks** on the plan or on tasks: protect against concurrent writes, which is not the
  problem; most of what happens is adding (notes, answers, findings). (Who handles a task
  is a different matter, and is in the model: One person holds a task.)
- **Several coordinators deciding on the plan with rules about who may reshape what**, or
  version checks before a decision lands: people overlapping are handled by people talking.
- **Roles that decide** (requirements by the business analyst, design by the tech lead),
  routing questions by role, lazy-consensus defaults: what large organisations do; not what
  makes teams efficient.
- **One central coordinator hosted in a cluster**, which everyone talks to: needs access
  tokens to many company systems; the coordinator stays on devpods for now.
- **Subplans or "attempts" as a separate concept**: a subplan is a task; plan-level
  items and links cover the rest.
- **Watching other people's agents**: each person is responsible for their own coordinator
  and agents. If Tom is off sick, his coordinator is off too.
- **Pausing a shared plan** (for everyone): a shared plan lives until it is closed; each
  person mutes it or puts it away (Leaving, putting away, disk).

## Open (technical)

- Whether a GitLab wiki accepts PDF and XLSX pushed into its repository.
- The git sync for the wiki adapter: when to commit (batched), when to pull, a merge git
  cannot finish.
- Where stashes of finished tasks live (Postgres for now, or beside the documents).
- Different ATF versions writing the same plan: older ones must ignore what they do not
  understand; schema migrations.

## Trying it on one machine

`node scripts/devpods.mjs [--people lea,greg]` starts a local Postgres as the team's server
and a devpod per person: a home folder of their own (git identity, ATF config with
`[team]`, projects, registry, sync process, sessions) and its own atf-web (7421, 7422, …).
Open each URL in its own browser tab: share in one, join in the other, write in both. The
folder (`~/atf-devpods`) stays, so started again everything is where it was; `reset`
removes it. Your harness logins are linked into each home, so coordinators and agents run.

A team at work: `node scripts/demo.mjs sim` (cheap) or `real` (tokens). Lea and Greg share
a plan ("Late fees") for a small library app both have cloned, each with their own atf-web.
In `sim` a pretend harness (`scripts/demo-agent.mjs`, the "demo" agent kind) is every
coordinator and agent, started by ATF's launcher in real sessions: Lea's coordinator plans
seven tasks, each person's coordinator starts the agents of their tasks; an agent asks a
question (Lea answers, the coordinator passes it on and starts a new agent), another asks in
its terminal to run a command (Greg allows it), reviews go to Lea and Greg (a change request
makes a second round), Greg's coordinator raises a question for the team, and a task waits
for nobody yet. `--speed 2` is twice as fast. In `real` the same team, repository and plan
(goal and design document, no tasks) wait for Lea to start her coordinator (Claude Code,
`--kind` for another). `planned` is `real` with the plan already shaped, every task nobody's:
two topics someone would take and coordinate (Fee rules, the member's fee page), an
ordinary task one agent does (the README), a large one with two topics of its own
(Reminders: the due-date email, the fee-start notice). Plan one's implementation (a
coordinator of its own, the task its focus; Hand to my coordinator: your plan's coordinator handles it), work on it as on a plan. Each stays in
`~/atf-demo/<sim|real|planned>` (ports 7441, 7451, 7471); `reset <demo>` starts over.
Another person's coordinator of a shared plan runs under a name of its own
(`hannibal-greg`); atf-web's plan lines still name the plan's first coordinator.

## To do

- Leaving, putting away, disk (designed above): Pause off for shared plans, one clone per
  repository (reading checkouts, `atf plan repo add`, clones found), explicit bases, the
  disk view, Put away / Continue, Leave, Mute.
- A shared plan's sync on a real Azure server (`atf team check` first).
- `atf plan new --share`: a plan created shared.
- atf-web's task directories and "another devpod" diffs, seen in a browser (built and
  covered by the server's data; not tried with real repositories in scripts/devpods.mjs).
- Coordinators of a shared plan in atf-web: named with their person (lea/coordinator).
- Later (decided 2026-12-06: Postgres first): the GitLab wiki adapter for documents, the
  same folder sync with git as the store (a commit per save, the event with the commit
  hash; a local bare repository for the tests); recorded writes stay in Postgres.
- The schema gained `atf_blobs` and `atf_push_strict`: run `atf team setup`'s output again on the team's server.
