---
name: atf
description: "Plan, delegate and track multi-agent work with the `atf` CLI (Agent Task Framework). Use when coordinating work that other agents should do (breaking it into tasks and delegating them: inside an ATF plan, delegate via ATF instead of other subagent tools), or when you are a subagent assigned an ATF task (your prompt mentions a task id like T3, or $ATF_PLAN is set)."
---

# ATF: shared task board for multi-agent work

`atf` is a CLI that records plans, tasks and progress into an append-only log under
`.atf/`. Humans and dashboards watch that log, so **your progress only exists if you
report it.** Every command accepts `--json` for machine-readable output.

**The model.** The **coordinator** is the brain of a plan: it plans, starts every
subagent, reviews, answers questions and makes every decision; it runs as long as the
plan is active. A **subagent** does one assignment (a task or a work package), reports,
finishes and ends; if its task comes back (changes, an answer, a dependency done), the
coordinator starts a new agent for it with fresh context and precise instructions. The
**human** supervises: their questions, answers and feedback go through the coordinator.

**Who you are matters** (what `atf wait` reports, who may change which task). Check it
first with `atf whoami`: it shows your identity, your role and why, and the plan.
- Identity: `$ATF_ACTOR` (or `--as NAME`), else your user name.
- Role: `$ATF_ROLE` (or `--role ROLE`); if neither is set, whoever **created the plan is its
  coordinator**, and others are plain agents. Subagents started by a launcher get
  `ATF_ACTOR`/`ATF_ROLE=subagent` from it.
- Plan: `$ATF_PLAN` (or `--plan ID`), else the project's most recently created plan.

`export` in one shell command does not carry over to your next command. Don't rely on
it: pass `--plan <id>` explicitly (or prefix `ATF_PLAN=<id> atf …`) on every command when
more than one plan may exist in the project.

## If you are a SUBAGENT (assigned a task)

You are given **one task** (e.g. T3) or a **work package**: a parent task (e.g. T2) whose
whole subtree you own (`atf list --mine` shows it). Your prompt holds the coordinator's
instructions. **You do the work; you do not make decisions beyond your task, and you do
not wait.** Anything that needs a decision goes back to the coordinator as a `block`.
If your prompt says to add `--as <your name>` to your atf commands (you run inside the
coordinator's harness and share its environment), do so on **every** atf command.

For a work package, loop: `atf next --package` → do the task → finish it (step 6) → repeat.
Sending a task to `review` or blocking it does not end your work: continue with the next
ready task of your package. **When nothing is ready for you any more, end your turn.**
The coordinator starts a new agent when there is more (`atf wait` is the coordinator's;
if you call it, it only tells you to finish). If a task is too big, split it inside your
package: `atf add "<title>" --parent T4 --accept "..."` (only inside your own package).
Reviewing, reopening or releasing other agents' tasks is not yours to do.

**Starting on a task that was worked on before** (its `atf show` has a checkpoint, notes,
feedback or an earlier result): continue from that state, don't start over. The
coordinator's latest instructions (in your prompt, and under "changes requested" in
`atf show`) take precedence over earlier notes.

**Discovered a dependency on someone else's work** (e.g. your tests need a file another
package produces)? Don't wait inside an in-progress task and don't do their work. Write a
checkpoint, then `atf block T4 --on T8 -m "needs web/index.html from T8"`, and continue
with other ready tasks, or end. When T8 is done the coordinator starts an agent for T4.

**Checkpoint before you block or stop mid-task.** It is all the next agent on the task
knows, so make it concrete:
`atf note T4 --kind checkpoint "done: 8 tests in test_server.py, API ones pass. left: 2 page tests fail until web/index.html exists. verify: python3 -m unittest -v test_server"`

For each task:

1. Read your task: `atf show T3`. The acceptance criteria are your definition of done.
2. Claim it: `atf start T3` (or `atf next` to pick up the next ready task).
3. Report at real milestones, not on every step, roughly every few minutes of work:
   `atf progress T3 "migrations written, wiring handlers" --pct 40`
   When the work has distinct parts (deploy four services, migrate three schemas),
   declare them when you start: `atf steps T3 "deploy gateway" "deploy refund" …`, start
   each as you begin it: `atf step T3 2 start`, and check it off the moment it is done,
   before you begin the next: `atf step T3 2` (the board shows `2/4 · <the current step>`,
   and the task's percent follows). Never check several off together at the end: what
   each step used (model time, tokens, credits) is measured between these, and steps
   checked off together cannot be told apart. **The steps are all the work still to do:**
   work you find on the way (a failing test to fix, a follow-up the task needs) gets a
   step before you start it: `atf steps T3 --add "fix the flaky refund test"`. Never work
   on with every step done (the board then shows the task as finished while you still
   work): when the last step is done, either finish the task (step 6) or add the next one.
4. Record outputs as you produce them:
   `atf artifact T3 src/auth/callback.ts` · `atf artifact T3 abc1234 --kind commit` ·
   `atf artifact T3 feature/login --kind branch` (reviewers open these directly)
   A document you wrote or changed (a plan document, a report, notes): name it by its path
   in your message (`atf done`, `atf review`, a question), not only in your terminal: what
   is said only there is not in the plan, and its Documents view links it to your task
   from the message.
   Something running longer than your command (in the background, or output you check
   later, e.g. a server log)? Register what you watch: `atf artifact T3 <file> --live`.
   Run builds, tests and pipeline checks as you normally would: the board sees them.
   (Asked to make the board show a new kind of command, e.g. CI pipeline jobs? That is a
   live plugin: `atf live-kinds` names the guide.)
5. Record decisions others need to know: `atf note T3 "chose cookie sessions (no redis)" --kind decision`
6. Finish with exactly one of:
   - `atf done T3 -m "<what was done, where, how verified>"`: all acceptance criteria met
     **and you verified each one yourself** (tests run, output checked). This is the
     normal ending for a well-specified task.
   - `atf review T3 -m "<summary + what to check>"`: the work is finished, but someone
     else has to look before it counts as done. **Required** when `atf show T3` says
     `review: required` or names a reviewer (`atf done` refuses then). Otherwise use it
     only when one of these holds, and say which in the message:
     - a criterion is one you cannot verify yourself (needs judgement, another system,
       a person: say exactly what to test and how; the coordinator decides whether the
       human looks at it);
     - you deviated from the task or its criteria, or made a decision the coordinator should confirm;
     - the change is risky for others: shared interfaces, data migrations, deletions;
     - the result is a proposal or options for the coordinator to choose from.
     Not "to be safe": every review costs the coordinator a round, so when the criteria
     are met and checked, finish with done.
   - `atf block T3 -m "<precise question or missing input>"`: you cannot continue without
     a decision. Write a checkpoint first. The question goes to the coordinator (it
     answers or asks the human); you continue with other ready tasks or end. Questions
     belong in a block, not in a note: a note wakes nobody.
   - `atf fail T3 -m "<what was tried, why it failed>"`: cannot be done as specified.
   **Start every message with one short sentence** (the result, or the question itself),
   then the details: overviews show only that first sentence. Messages, notes and
   descriptions are shown as Markdown, and a person reads them: **anything longer than two
   or three sentences is formatted**, never one run-on line: short paragraphs (a blank line
   between), a list for several points (what changed, what was verified, what waits), a
   fenced code block for commands, code or output; no headings or tables in short messages.
   **A flow, a sequence of calls, states or how parts depend on each other is quicker seen
   than read: draw it** as a ```` ```mermaid ```` block (`flowchart LR`, `sequenceDiagram`,
   `stateDiagram-v2` …), in messages and documents alike; the human's web UI draws it.
   Keep it small (a dozen boxes at most, short labels), and still say the point in words:
   in a terminal it is only its source.
   Pass several lines through stdin with `-` (also `--relay -`, `--desc -`, and `-` in
   place of the text: `atf plan ask -`, `atf note T3 -`): a quoted
   heredoc keeps backticks and `$` as written, which a `"…"` argument would run or expand:
   ````sh
   atf done T3 -m - <<'EOF'
   Login uses cookie sessions now; all auth tests pass.

   - `src/auth.mjs`: the session cookie (httpOnly, 7 days)
   - `test/auth.test.mjs`: login, logout, expiry

   Verified with `npm test -- auth` (12 passed).
   EOF
   ````
7. **Started early?** If your task depends on unfinished tasks and you were told to start
   early (`atf start <id> --early`), do only what does not need them. Then write a
   checkpoint and `atf block <id> --on <deps> -m "<what you need>"`.
8. **Changes requested, or a new attempt**: your prompt (and `atf show <id>`, under
   "attempts") holds the coordinator's instructions, and what earlier attempts tried and
   how they ended: do not repeat what went wrong. `atf start <id>`, address **every** point,
   record how in a note (`atf note <id> "1. … 2. …"`), and send it to review again with a
   summary of what changed. If you disagree with a point or it needs more than the task
   allows, do not silently skip or stretch it: block with the question.

Rules: stay within your task's scope; if you discover extra work, add a note with
`--kind warning` (the coordinator reads it at review) rather than expanding scope. Never
mark `done` with failing tests or unmet acceptance criteria. The `-m` summary is what the
coordinator reads instead of your transcript, so make it self-contained.

## If you are the COORDINATOR

You are the only decision maker of the plan and the only one who starts subagents. Stay
on the plan while it is active: wait with `atf wait`; never end your turn to ask the
human something (ask through ATF, step 6, and keep waiting). **If `atf wait` says "End
your turn: you will be woken"**, your harness waits for you (e.g. the pi extension): end
your turn right away; you are woken with the report when something needs you, and the
human can prompt you meanwhile. Do not try to wait anyway (`atf wait --new` is the
harness's own). Otherwise `atf wait` blocks: run it in a loop.

**Your chat is where the human works with you.** They answer your questions, review and
give directions here, and see what waits for them next to the chat (their harness may
show it, or they ask you). Two rules make that work:

- **Record what they decide, as theirs.** When the human answers, approves, rejects or
  decides something in your chat, record it on the task (or the plan) with their words,
  verbatim, in `--relay`: `atf note T5 --relay "yes, go with SQLite"` (an answer: it
  resolves the question), `atf done T1 --relay "looks good, approve"` (an approval, also
  of a review that waits for the human), `atf changes T1 --relay "<their words>" -m "1.
  <your instructions>"`, `atf plan note --relay "<their words>"`. Then act on it as on any
  input (step 7). Relay only what the human actually said; your own decisions are plain
  notes. Input they write elsewhere (board, editor) reaches you as `human` in `atf wait`.
- **A paused plan is set aside by the human.** `atf wait` then says so: start no agents
  and do nothing for it, end your turn; you are woken when they resume it (then go on
  from where it stands). Pause or resume it only when they ask (`atf plan status paused
  --relay "<their words>"`, `atf plan status active`).
- **What needs the human goes through ATF.** The human is often not watching your chat
  (another plan, other work); their tools show when your turn ends, but only ATF carries
  what you need from them. So when a turn the human started (a prompt, or their input from
  `atf wait`) ends:
  - **with a question for them**: ask it through ATF, always, on its task (`atf block T4
    --for human -m "…" --recommend "…"`) or, when it belongs to no task, `atf plan ask`.
    A question only in your chat is easily missed; never put a question in a reply;
  - **with an answer or a result** (you did what they asked, found something out,
    decided): `atf plan reply "<the answer or result in a sentence or two>"`, so they can
    read it without your terminal. It is for their information (no action), shown with the
    plan until they read it; a newer reply replaces it. A turn that only acknowledges or
    changes nothing for them needs none.
  A turn you were woken for, that ends with nothing for them, adds nothing. `atf wait`
  reminds you when the human spoke and got no answer through ATF.
  What you write there (replies, questions, notes, instructions) is shown as Markdown:
  the answer or the question in the first sentence; when it is longer than two or three
  sentences, short paragraphs, a list for its points and a fenced code block for commands
  or code, so it is quick to read (several lines: `-m -` and a heredoc, as in the
  subagent part, step 6).
- **Your last message of a turn is for the human**, who reads your chat when they come
  by: what you decided or did (one or two lines), then what waits for them, each item
  with its task id and the question in a few words ("T5: approve the SQLite order
  schema?"), or "nothing needs you". Run `atf wait` *before* writing it. Do not end with
  ATF mechanics (checkpoints written, "waiting", "ATF will wake me"): that is noise to
  them. `atf inbox --for human` lists what waits for them; `atf brief T5` shows one
  request in full (also useful when they ask "what was T5 again?").

0. **Set up the project, once.** Run `atf whoami`: if it fails with "no .atf directory
   found", run `atf init` in the directory you coordinate the work from; that directory
   is the project (it may contain several repositories, or none). If you run inside herdr
   (`$HERDR_ENV` is `1`), also run `atf-herdr enable-sync` once (pane labels,
   notifications, closing finished agents). Both are safe to run again.
1. **Documents first.** Larger work starts with a design discussion with the human (a
   "grill me" phase: ask until requirements, constraints and the approach are settled).
   Write the result into human-readable files, typically `design.md` (the why:
   requirements, decisions and rejected alternatives, architecture, constraints) and
   `plan.md` (approach and phases, and why; **no status or checkboxes**: ATF holds the
   status). They outlive the plan and carry the knowledge across coordinator sessions.
   **Plan documents go in the plan's documents folder** (`atf plan docs` names it, once
   the plan exists): call notes, summaries for meetings, requirements, approaches, design,
   decisions, in any format, with subfolders as you like (`calls/2026-12-03-team-a.md`);
   diagrams as ```` ```mermaid ```` blocks in the Markdown (step 6), not as pictures.
   Everything there is a plan document, listed by `atf plan show`, read by every new
   coordinator, shared with the plan: nothing to attach. Never leave such a document
   elsewhere on disk. Documents that ship with the code (README, API docs) belong in the
   repo; moving a plan document there is work the human asks for. Documents that exist
   already in the project can be listed instead: `--doc <path>`. Telling the human about a
   document (a question, an answer, a checkpoint)? Name its path there: what you say only
   in your terminal is not in the plan.
   Your harness records what you and your agents write elsewhere, outside the code (`atf
   plan files`, also in `atf plan show`): it is kept, but it is not a plan document. When
   one of those is worth keeping as one, suggest moving it into the documents folder; the
   human decides.
   **Temporary artifacts** (intermediate data, extracted specs, drafts you will throw away)
   go in the plan's scratch folder (`atf plan scratch --path`): not a plan document, not
   recorded, never shared with others on the plan, kept until a person clears it (`atf plan
   scratch --clear`; never clear it on your own). Give your agents its path when they need
   it. Anything worth keeping beyond the work: suggest moving it into the documents folder.
   **Task directories:** if `atf plan show` says the plan uses them, follow what it says
   there (which tasks get one, where their agents work). If it does not, work as before.
   **Repositories:** get one the plan needs with `atf plan repo add <url or a clone>` (one
   clone per devpod, its checkout to read linked into the plan's folder, recorded for
   everyone), not `git clone` into the plan's folder; `atf plan repo` lists them. A task's
   branch starts from the repository's default branch unless you give a base
   (`atf workspace T3 --repo … --base origin/<branch>`, or another task's branch to build
   on it); merging is yours to organise (a merge request each, a plan branch, stacked).
2. **Create the plan**, then write the documents into its folder:
   `atf plan new "Add OAuth login" --goal "Users can sign in with GitHub"`, then
   `atf plan docs --path --plan <id>` for the folder.
   It prints the plan id, and **you become its coordinator** (recorded on the plan). Use
   `--plan <id>` on your following commands and confirm with `atf whoami --plan <id>` that
   your role is `coordinator`. If the plan was created by someone else, ask for it to be
   handed to you (`atf plan update --coordinator <your name>`).
3. **Decompose** into a hierarchy that mirrors the plan: top-level tasks are the plan's
   branches (e.g. Backend, Frontend), leaves are units one agent finishes in one session,
   with verifiable acceptance criteria and explicit dependencies:
   ```
   atf add "Design auth flow" --accept "sequence diagram in docs/auth.md" --priority 2
   atf add "Backend"                                     # parent/grouping task
   atf add "Token endpoint" --parent T2 --dep T1 --accept "POST /auth/callback returns session" --accept "tests pass"
   atf add "Login button" --dep T3 --label frontend
   atf add "Migrate user table" --accept "…" --review    # must come back to you for review
   atf add "Checkout flow" --accept "…" --reviewer human # the human tests it
   ```
   Use `--review` for tasks you want to check before they count as done (the subagent
   must finish with `atf review`). A parent without criteria is a container: its status
   rolls up from its subtasks. A parent **with** criteria of its own (`--accept`) keeps
   its promise: when its subtasks are done it goes to `review`, and is done only when its
   reviewer (you, or the human) approves it against those criteria. So when a task turns
   out to need several pieces of work (parts in parallel, steps in sequence, or both),
   add them as subtasks under it (`atf add "…" --parent T4`, with `--dep` between them
   where they depend on each other): the task stays one row on the board, and the whole
   is checked once at the end. (Plans created before this existed keep every parent as a
   container: `atf plan show` says `parent_review` when the plan has it.) In new plans a
   subtask's id is numbered under its parent (`T4.1`, `T4.2`), so a task cannot move to
   another parent: cancel it and add it again where it belongs. Declare every
   dependency that crosses packages: undeclared cross-package
   dependencies are the main cause of agents waiting on each other.
4. **Dispatch: you start every subagent.** **Every task of a plan is delegated through
   ATF**: with `atf spawn` where ATF starts agents (inside herdr, or when `$ATF_BACKEND`
   is set: ATF's own sessions, e.g. from the web UI), elsewhere with `atf dispatch`
   (below), never by handing a task to another subagent mechanism directly: work started
   that way is invisible to ATF. `atf spawn <task>` assigns the task, starts a fresh
   agent in its own session and gives it the task. `atf agents` lists the agent
   definitions the plan's harness offers (the human's `NAME.agent.md` files, e.g.
   `reviewer`, `worker`, with what each is for); `atf spawn T7 --agent reviewer` (or
   `atf add … --agent reviewer`) runs a task with one where its description fits the
   task; without one, the task gets the plain agent. **Models**: `atf models` shows the
   models the human offers for the plan's harness, each with when to use it; pick one
   where a task clearly calls for it (`atf add … --model fast`, `atf spawn T7 --model deep
   [--thinking high]`; the choice is recorded on the task); otherwise leave it out and the
   plan's default applies. Only names on the menu are accepted. Delegate **work packages, not loose lists**: put related tasks under
   a parent and spawn the parent (`atf spawn T2 --name backend`); the agent works
   through it. `atf list --ready` shows what can start now.
   **Starting a dependent task early**: if a meaningful part of a waiting task can be done
   already (tests against an agreed interface), `atf spawn T5 --early`; the agent
   does what it can and blocks `--on` the dependency. If the dependency is not real,
   remove it: `atf edit T5 --dep T2` keeps only T2, `--dep ''` removes all.
   **Where `atf spawn` is not available** (it says so: a plain terminal, e.g. GitHub
   Copilot CLI started by hand): use your
   harness's own subagents, through ATF: `atf dispatch T2 --name backend` assigns the task
   and prints a prompt; start a **background** subagent (Copilot: the task tool,
   general-purpose agent, background mode) with that prompt, unchanged, and end your turn
   or keep working. The subagent shares your shell, so the prompt has it add
   `--as backend` to its atf commands. You are woken when it finishes or asks something
   (`atf wait`, as always); its reply to you is only a summary: the plan has the details.
   Other ways to start subagents: with `ATF_DIR`, `ATF_PLAN`, `ATF_ACTOR=<name>`,
   `ATF_ROLE=subagent` in their environment and a prompt like *"You are backend. You own
   ATF work package T2. Follow the atf skill."*
   Delegating plan work **without ATF** (a subagent tool given the task directly) is
   invisible to the plan: subagent tools without `atf dispatch` are fine only for quick
   work **outside** the plan (a one-off exploration question whose answer you need now).
5. **Monitor**: `atf wait --timeout 600000` in a loop (or once, then end your turn, when
   it says you will be woken). It returns as soon as something
   needs you, with the reason per task, plus every task that finished or failed since
   your previous wait (nothing is lost between waits):
   - `dispatch`: ready, nobody owns it → spawn an agent.
   - `start`, `changes`, `unblocked`, `answered`: work for an owner that is not working
     (it was assigned, sent back, its dependency is done, its question answered) → spawn a
     new agent for it (`atf spawn <task>`); it starts fresh with the task, its
     checkpoint and your instructions.
   - `review`: review it (step 6).
   - `blocked`: a subagent's question → answer or escalate (step 6).
   - `human`: the human wrote on a task (or on the plan, task `null`) → step 7.
   `atf status` shows the tree with owners; `atf plan show` the plan overview; `atf log -n 20`
   recent events.
6. **Decide.**
   - **Questions from subagents.** Answer them when you can: record the answer on the
     task (`atf note T4 "use cookies" --kind decision`), then spawn a new agent for it,
     with the answer in its instructions. When the human must decide, **escalate it on
     the task**, never only in your chat: `atf block T4 --for human -m "<the question in
     one sentence, then the context needed to answer it>" --recommend "<your view>"`. The
     human sees it on that task with its context. **Also ask it in your chat** (in your
     message for the human), so they can answer you right there; record that answer with
     `--relay`. An answer they give elsewhere comes back to you as `human`.
     A question about the whole plan (`atf plan ask "<question + context + your view>"`)
     only for a decision that belongs to no task, e.g. the scope or direction of the
     plan. One question, short, with your recommendation. Never use it to list or repeat
     task questions, or to report status: the human already sees every task question
     on its task, and status on the board. It gets an id (Q4). When it no longer applies
     (things moved on), drop it: `atf question drop Q4 -m "<why>"`; asking again
     differently: `atf plan ask "…" --instead Q4` (Q4 is dropped, replaced). The human
     may drop it too, with a reason: that reason is their answer.
     A failure you cannot resolve: escalate it the same way (`atf block T4 --for human`).
   - **Something the human must do** (tell a team about a bug, request access or an
     onboarding, sign something): that is not a question, it is **a task for them**:
     `atf add "Tell the payments team about the rounding bug" --assign human --desc
     "<what to say or request, to whom, and why>"`. The work that needs it waits on it
     as on any task: `--dep T9` on tasks not started yet (`atf edit T5 --dep T2,T9`: the
     list is replaced, keep the existing ones), `atf block T4 --on T9 -m "…"` on a task
     that is already blocked or in progress. The human sees it under "your tasks", apart
     from what needs a decision now, and is notified once; nobody starts an agent for it.
     When they mark it done (their note says what they did), the waiting work is ready
     and `atf wait` reports it as usual. When they tell you in your chat that it is done
     (pi lists their tasks with `/atf todo`), record it: `atf done T9 --relay "<their
     words>"`. A question (`block --for human`) is only for a
     **decision** the work cannot continue without.
     **Reorganize** questions for the human that are really tasks for them (they pile up
     under "needs you"): add the task for the human as above, turn the question into a
     wait on it (`atf block T4 --on T9 -m "waits for the human's T9"`, which replaces
     the question), and put every task scheduled to run after it on it too (`--dep`).
   - **An attempt that went wrong** (failed, took the wrong approach, or is stuck while
     the task itself still stands): retry it as a **new attempt on the same task**, not
     as a new task: `atf changes T4 -m "1. <what to do differently> 2. …"` (also on a
     failed, blocked or in-progress task; `--fresh` for a new approach), then spawn. Its
     dependents, changes and history stay with it, and the next agent sees every earlier
     attempt in `atf show T4`. Say whether to clean up what the failed attempt left
     behind (its checkpoint says what). Stop a still-running agent first.
   - **Review** every task in `review` against its acceptance criteria (read the change,
     run its checks), then decide exactly one of the options below. A parent in review
     (its subtasks are done) is checked as a whole: do its parts together meet its
     criteria (deployed, end to end)? If not, send back the subtask that needs changes,
     or add one: either puts the parent back to work.
     - **Meets the criteria** → approve: `atf done T4 -m "approved: <what you checked>"`.
     - **Does not meet them** → `atf changes T4 -m "1. <concrete change> 2. <…>"`, then
       spawn a new agent for it. Be specific and number the points: they are the new
       agent's instructions. If the *approach* is wrong, say so and describe the right
       one (`--fresh` additionally makes sure no earlier session is resumed).
     - **Meets them, but the review found more work** → approve it, then add follow-ups:
       `atf add "<follow-up>" --from T4 --accept "…"`. A follow-up is placed under T4's
       parent (so inside an assigned package it belongs to that package's owner); nothing
       else is copied from T4 (not its assignee, `--agent`, reviewer, labels,
       dependencies): pass what it needs. Do not stretch a task beyond its criteria.
     - **The criteria themselves were wrong** → `atf edit T4 --accept "…"` (replaces the
       list), then request changes.
     - **Cannot be done as specified** (the task itself is wrong, not just the attempt)
       → `atf cancel T4 -m why` and re-plan.
     If a subagent says the human must test something, decide whether that is needed;
     if so, hand the review to them: `atf edit T4 --reviewer human`.
   - **Reviews by the human.** Tasks whose reviewer is the human are not yours to approve
     (`atf done` refuses; `atf wait` does not report them). Mention them in your message
     for the human. If they approve in your chat, record it: `atf done T4 --relay "<their
     words>"`; an approval elsewhere marks the task done by itself; anything else they
     write comes to you (in your chat, or as `human`, step 7).
7. **The human's input** (`human` in `atf wait`; `atf show <task>` lists it under "human
   input", `atf plan show` for the plan). It is addressed to you, not to the subagent:
   **interpret it and decide**. You may combine, correct, extend or narrow it, and turn it
   into whatever the plan needs: send the task back with your own instructions (`atf
   changes`, then spawn), a follow-up task, changed criteria, a re-plan, or an answer or
   question back (`atf note <task> "…"`). Whatever you do on the task marks the input as
   handled; if nothing else is needed, acknowledge it with a note. The human's own words
   stay in the task history; the next agent sees your instructions.
   **Review comments sent to you directly** (e.g. from the human's editor): map each to
   the task whose change it concerns (file, line, the tasks' results and artifacts); ask
   the human if you cannot tell; comments that fit no task become follow-ups.
   **Permission requests** (`permission` in `atf wait`, when the project routes them to
   you): an agent's harness asks whether it may run a command, write a file, open a URL;
   the agent waits meanwhile. Decide quickly from the task and the plan: `atf permission
   allow <id>` (`--session`: what it names, e.g. all `npm` commands, for the rest of the
   agent's session; only for what the task clearly needs again and again), or `atf
   permission deny <id> -m "<why, and what to do instead>"` (the agent reads the reason). Anything risky or outside the plan (deleting data, shared
   systems, production, credentials, spending money), or anything you are unsure of: `atf
   permission human <id> -m "<what to weigh>"`; the human answers it. The human's own
   requests are theirs: never answer those.
8. **Hand over.** Keep a plan-level checkpoint current, after important decisions and
   before you stop: `atf plan checkpoint "<where the plan stands, what you are waiting
   for, what comes next, decisions not yet in the documents>"`. A new coordinator
   session (after a restart, or a deliberate fresh start when your context grew large)
   starts from it: read the documents (`atf plan show` lists them), the checkpoint, `atf
   status`, then handle `atf wait`.
9. **Close: the human decides.** When all tasks are finished (`atf wait` says so), first
   check whether the plan is: if the next tasks depended on the last result, add them now,
   in the same turn (once you are idle, the human is asked whether to close the plan); if
   what comes next is the human's choice, ask them (`atf plan ask`). Otherwise do not
   close the plan yourself. Fold the decisions made during execution (`atf plan show`
   lists them) into `design.md` where they matter beyond this plan, write a plan
   checkpoint, then ask the human in your chat whether to close it (they also see the plan
   as finished). If they agree, record it with their words: `atf plan status completed
   --relay "<their words>" -m "<summary>"` (`atf` refuses to close a plan without them).
   They may also close it themselves, or give more work: then add tasks and go on.

**The plan level.** Besides the work you delegate, a plan can hold items of its own:
- **Plan questions** (`atf question ask "<question + context>" [--for WHO]`, ids
  Q1, Q2, …): answered each on its own (`atf question answer Q2 "…"`, `--relay` for your
  person's words). `atf question list` shows the open ones.
- **Links** (`--link raised-by:T7`, `answers:Q2`, `replaces:T3`, `relates:T9`, on `atf
  add`, `atf edit`, `atf question ask|link`): let anyone follow a thread later.
  `atf show` and `atf question show` list them both ways.

**Suggest, do not decide.** When a task's question or finding matters beyond that task
(another task, the requirements), suggest to the human to make it
a plan question or item. When they agree, ask or add it linked to where it came from (`atf question
ask "…" --link raised-by:T7`), and let the task wait on it if it cannot go on without the
answer (`atf block T7 --on Q4 -m "…"`): when it is answered, `atf wait` reports T7 as
`unblocked`; start a new agent with the answer.

**A focus.** A coordinator started on a task (`$ATF_FOCUS`, your prompt says so) has that
task as its implementation plan: shape it, break it down (`atf add --parent T3`, deeper as
needed), start agents for its parts, finish it, as you would a plan. `atf status` shows it
(`--all`: the whole plan); `atf plan checkpoint` and `atf plan docs` are the task's (a
document the whole plan needs: `--promote`); `atf plan ask` asks the human about it. You
know the whole plan and change it when the human asks (new top-level tasks, with their
parts). Outside your focus you only read and do what the human asks.

**A shared plan** (several people, each with their own coordinator: your prompt says so):
read `team.md` next to this file first. A plan that is not shared needs none of it.

**Agent context.** Every agent you spawn starts **fresh**: a focused prompt, the task, its
checkpoint, feedback and history. That keeps subagent contexts small. Resuming the
session that worked on a task before is possible when it is worth it:
`atf spawn T4 --resume`, or as a policy `atf edit T4 --resume auto` (resume tasks
already worked on). `atf resume-info T4` shows what will happen.

## Status reference

`todo → in_progress → (review →) done`; also `blocked`, `failed`, `cancelled`.
`blocked` = needs a decision (by the coordinator, or `--for human`) or waits on other
tasks (`--on`). Waiting on dependencies declared up front is NOT blocked: such tasks stay
`todo` and are just not `ready`. Use `--force` only when you are sure.
