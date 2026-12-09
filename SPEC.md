# ATF Protocol — v1

The Agent Task Framework (ATF) defines how agents **describe** work (plans and tasks)
and **report progress** on it, in a form that is independent of any agent harness and
can be consumed by any frontend.

The protocol is the contract. `bin/atf.mjs` is a reference writer; `src/core.mjs` is a
reference reader. Anything that appends conforming events (a shell script, a pi
extension, an MCP server, a Python harness) is a valid participant.

## 1. Design principles

1. **Event-sourced.** Each plan is one append-only JSONL log. Current state is a pure
   fold over the log. Nobody edits state in place.
2. **Files, not services.** No daemon, no ports, no DB. Agents only need a shell and a
   shared filesystem. Frontends watch a file.
3. **Strict writers, lenient readers.** Writers validate transitions and ownership;
   readers apply whatever is in the log and never fail on unknown data.
4. **Harness-agnostic identity.** An actor is a string id plus optional opaque harness
   context (`ctx`) that frontends may use, e.g. to jump to a herdr pane.

## 2. Storage layout

```
<project>/.atf/
  config.toml                 protocol = 1   (config.json before TOML: read when no .toml)
  current                     id of the default plan (optional convenience)
  plans/<plan-id>/
    events.jsonl              SOURCE OF TRUTH — append-only
    state.json                derived snapshot (cache; may be stale or absent)
    .lock/                    transient writer lock (directory)
```

**Root discovery** (first match wins):
1. `$ATF_DIR`
2. nearest ancestor directory containing `.atf/`
3. `.atf/` next to the main git worktree (so agents in `git worktree`s share one board)

**Plan selection:** explicit `--plan`, then `$ATF_PLAN`, then `.atf/current`.

## 3. Event envelope

One JSON object per line, UTF-8, `\n`-terminated.

```json
{
  "v": 1,
  "seq": 17,
  "id": "ev_3f9a1c2b7d10",
  "ts": "2026-11-13T09:16:29.412Z",
  "plan": "add-oauth-login-daf8",
  "type": "task.status",
  "task": "T3",
  "actor": {
    "id": "worker-1",
    "role": "subagent",
    "harness": "herdr",
    "ctx": { "herdr_pane": "w1:p3", "herdr_workspace": "w1" }
  },
  "data": { "status": "done", "message": "POST /auth/callback implemented + tests" }
}
```

| field   | req | meaning |
|---------|-----|---------|
| `v`     | ✓ | protocol version (`1`) |
| `seq`   | ✓ | per-plan, strictly increasing, gapless; assigned under the lock |
| `id`    | ✓ | globally unique event id (for dedup when merging logs) |
| `ts`    | ✓ | ISO-8601 UTC |
| `plan`  | ✓ | plan id (== directory name) |
| `type`  | ✓ | see §4 |
| `task`  | task.* | task id the event applies to |
| `actor` | ✓ | `{id, role?, harness?, ctx?}`. `role` is conventionally `coordinator` or `subagent`; `ctx` is opaque string map |
| `data`  | ✓ | type-specific payload (may be `{}`) |

JSON Schema: [`schema/event.schema.json`](schema/event.schema.json).

## 4. Event types

### Plan events
| type | data |
|------|------|
| `plan.created` | `{title, goal?, description?, labels?, coordinator?, docs?, meta?, parent_review?}` (`coordinator` defaults to the creating actor; `docs`: the plan's documents, §12.7; `parent_review`: parents with criteria are reviewed against them, §5.2; `outline_ids`: subtask ids numbered under their parent, §5.3) |
| `plan.updated` | any subset of the above (shallow replace) |
| `plan.status`  | `{status: active\|paused\|completed\|failed\|cancelled, message?, relayed?}` (closing: the human's decision, §13.3) |
| `plan.review`  | `{summary, items: [{task, action: approve\|change\|note, message, file?, line?}]}`: one submitted review batch |
| `plan.note`    | `{kind: info\|question\|decision\|warning\|checkpoint, message, for?: human}`: plan-level note; `checkpoint` = the coordinator's handoff, `question` + `for: human` = a question for the human (§12) |
| `plan.session` | `{ref, kind?, actor?}`: the coordinator's session, for resuming the plan (§12.6) |

### Task events
| type | data | notes |
|------|------|-------|
| `task.created`  | `{title, description?, acceptance?: string[], deps?: id[], parent?: id, labels?: string[], priority?: number, assignee?: string, agent?: string, origin?: id, reviewer?: string, review?: boolean, meta?: object}` | `agent`: name of the agent definition to run the task with (opaque; resolved by the launcher, e.g. a pi agent named `reviewer`) |
| `task.updated`  | any subset of the definition fields | lists are replaced, not merged |
| `task.assigned` | `{assignee: string\|null}` | `null` = unassign |
| `task.status`   | `{status, message?, on?: id[], for?: coordinator\|human, changes?: true}` | `message` on `done` is the task's **result summary**; `on` with `blocked`: tasks it is blocked on; `for` with `blocked` (no `on`): who must answer the question (default the coordinator; `human`: escalated, §12.4); `changes` with `todo`: **changes requested** from review (`message` is the coordinator's instructions) |
| `task.progress` | `{message?, percent?: 0..100}` | heartbeat / milestone |
| `task.steps`    | `{steps: string[]}` | the parts of the task's work, declared by its agent (`atf steps`); a new list replaces the old one, and steps with the same title keep their state |
| `task.step`     | `{n, status: todo\|in_progress\|done\|skipped, message?}` | a step's state (`atf step`, `n` from 1); the task's `percent` becomes the share of done and skipped steps, its `last_message` names the step |
| `task.note`     | `{message, kind?: info\|question\|decision\|warning\|checkpoint}` | `checkpoint`: where the work stands (done / left / how to verify) |
| `task.artifact` | `{kind: file\|commit\|branch\|pr\|url\|other, ref, description?, git?}` | pointer to an output; `git` (files in a repository): `{path, repo, head}` when reported (§15) |
| `task.session`  | `{ref, kind?, actor?}` | opaque reference to an agent session that worked on the task (§9) |
| `task.snapshot` | `{phase: start\|end, repos: [{path, commit, head}]}` | the working tree of the project's repositories when a leaf task started (the first time) and when it last left `in_progress` (§15); `path` relative to the project |

### Extension events
Types starting with `x.` (e.g. `x.herdr.focus`, `x.mycorp.cost`) are reserved for
vendor extensions. Readers MUST ignore types they don't understand.

## 5. Task model

### 5.1 Status state machine

```
             ┌──────────── reopen / retry ───────────────┐
             ▼                                            │
  todo ──► in_progress ──► review ──► done ───────────────┤
   │  ▲      │   ▲   │        │                           │
   │  │      ▼   │   └─────► failed ──────────────────────┤
   │  └──── blocked                                       │
   └──────────────────────────────► cancelled ────────────┘
```

| from | allowed to |
|------|-----------|
| `todo` | `in_progress`, `blocked`, `cancelled` |
| `in_progress` | `todo`, `blocked`, `review`, `done`, `failed`, `cancelled` |
| `blocked` | `todo`, `in_progress`, `failed`, `cancelled` |
| `review` | `in_progress`, `done`, `failed`, `cancelled` |
| `done` | `todo` |
| `failed` | `todo`, `cancelled` |
| `cancelled` | `todo` |

Terminal statuses: `done`, `failed`, `cancelled`.

Writers MUST enforce these transitions unless explicitly forced. Readers apply any
valid status regardless of transition.

**`blocked` vs. waiting:** `blocked` is an *explicit* signal that the agent needs
outside help (a question, a missing credential, a design decision). A task that
merely waits on unfinished dependencies stays `todo` and is reported as not `ready`.

### 5.2 Hierarchy and work packages

Tasks form a tree via `parent`. A parent task is never worked on directly, and its
percent rolls up from its children. Top-level tasks are the plan's branches.

- **A parent without acceptance criteria is a container:** its status rolls up from its
  children.
- **A parent with acceptance criteria of its own keeps its promise**, in a plan with
  `parent_review` (written by `atf plan new`; an older plan, without it, keeps all parents
  as containers, so its finished work stays finished; a running one opts in with `atf
  plan update --parent-review on`, which puts its parents whose children are done into
  review at once). When its children
  are done, it goes to `review`: the write that finishes the last child also writes
  `task.status` `review` for the parent (`data.auto: "children-done"`). It is done only
  when its reviewer approves it against its own criteria, as any task in review (§12.5):
  the coordinator, or the human where it names them. When a child is open again (sent
  back, reopened, or a new child added), the same write puts the parent back to `todo`
  (`data.auto: "children-open"`). Its effective status is `review` while its children
  are done and it is not approved, so a dependency on it waits for the approval.

Assigning a parent task (`task.assigned` on a task with children) delegates a **work
package**: that actor owns the whole subtree. Every descendant without its own assignee
inherits the owner (derived field `owner`). A descendant may be assigned to someone else
explicitly, which carves it out of the package. The owning agent may add further
subtasks inside its package.

### 5.3 Writer rules (reference CLI behaviour)
- Moving to `in_progress` requires all deps done and no children (parents are containers).
- Starting an unassigned task assigns it to the actor (claim). Claiming is atomic under the lock.
- Only the task's effective owner (assignee, or package owner), or an actor with role
  `coordinator`, may change its status.
- `next` picks, in order: ready tasks assigned to the actor, then ready unassigned tasks in
  the actor's packages, then (unless `--package`) ready tasks with no owner at all.
- `block`, `review`, `done`, `fail` require a message.
- Task ids are allocated under the lock. Other ids are allowed.
  - **Outline ids** (plans with `outline_ids`, the default of `atf plan new`): top-level
    tasks are `T1`, `T2`, … in sequence among themselves, and a subtask is numbered under
    its parent: `T6.1`, `T6.2`, `T6.2.1`. A subtask added later is still `T6.3`, next to
    its siblings. The plan's `order` is then the outline (depth first, children in the
    order they were added), so every list reads as the tree does. A task does not move to
    another parent (`atf edit --parent` refuses; `--force` moves it and keeps its id): its
    id says where it sits, and renaming it would break every reference to it.
  - **Flat ids** (older plans, or `atf plan new --ids flat`): `T<n>`, in sequence across
    the whole plan.
- Dependency cycles and parent cycles are rejected on write.
- **Changes start a new attempt** (`atf changes T4 -m …`, the coordinator, or the
  task's reviewer): `task.status` to `todo` with `changes: true`, on a leaf task in
  `review` or `done`, or one that `failed`, is `blocked` or went the wrong way while
  `in_progress` (the coordinator only). A retry is an attempt on the same task, not a new
  task: its dependents, changes (§15) and history stay with it.

### 5.4 Derived fields (computed by fold, never written)
| field | meaning |
|-------|---------|
| `children` | ids whose `parent` is this task |
| `steps` | `[{n, title, status, ts, actor}]` from `task.steps` / `task.step` |
| `attempts` | `[{n, by, instructions, actors, started_at, ended: {status, message, ts, actor, stopped?}}]`: a new one at each `changes`; `actors` worked on it; `ended` is its last review/done/failed/cancelled, or `stopped: true` with the status it had when it was sent back |
| `path`, `depth` | ancestor ids (root first) and their count |
| `owner` | `assignee`, else the nearest assigned ancestor (work package owner) |
| `waiting_on` | deps whose effective status is not `done` |
| `ready` | `status == todo && waiting_on == [] && children == []` |
| `children_status` | parents only: the status derived from the children alone (`rollupStatus()`) |
| `rollup_status` | parents only, derived from children; `review` for a parent with criteria whose children are done and which is not approved yet (see `rollupStatus()`): `failed` if any child failed; `blocked` if a child is question-blocked, or if everything still open is blocked `--on` other tasks; a child blocked `--on` next to other open work counts as in progress |
| `rollup_waiting` | parents only: `blocked` only because of `--on` waits, no question |
| `rollup_percent` | parents only, mean of leaf percents (cancelled excluded) |
| `percent` | last reported percent; `100` on done; reset on `todo` |
| `last_message` | last status/progress message |
| `result` | message of the latest transition to `done` |
| `started_at`, `finished_at`, `updated_at` | timestamps |
| `history` | status / assignment / progress entries |

Plan-level: `counts` (per status, leaves only), `total`, `progress` (done leaves ÷
non-cancelled leaves), `actors` (`{id, role, harness, ctx, first_seen, last_seen, tasks,
packages, owned}`, where `tasks` = open leaves assigned directly, `packages` = assigned
parent tasks, `owned` = all leaves owned directly or via a package),
`last_seq`, `warnings`.

The effective status of a task is `rollup_status ?? status`. A dependency on a parent task
is satisfied once all of its children are done or cancelled.

## 6. Concurrency

Writers MUST:
1. acquire the plan lock: `mkdir plans/<id>/.lock` (atomic on POSIX and NFSv3+). A lock
   older than 30 s may be broken.
2. read and fold the log, validate, assign `seq = last_seq + 1 …`
3. append all lines of the transaction in one `write` (O_APPEND)
4. optionally rewrite `state.json` via tmp+rename
5. remove the lock

Readers need no lock. A torn trailing line (crashed writer) MUST be skipped.

## 7. Consuming the protocol (frontends)

- **Simplest:** read `state.json`, re-read when its mtime changes.
- **Robust:** tail `events.jsonl`, keep the last `seq`, fold with `src/core.mjs`
  (pure ESM, no Node APIs, so it runs in a browser).
- **Live stream:** `atf log --follow --json` emits one event per line.
- Multiple plans: enumerate `.atf/plans/*/events.jsonl`.
- Staleness: an `in_progress` task whose `updated_at` is old and whose assignee's
  `last_seen` is old is probably stalled. The threshold is a frontend decision.
- Harness jump-links: `actor.ctx` carries e.g. `herdr_pane`, `tmux_pane`. Any
  `ATF_CTX_<KEY>=value` env var on the writer is recorded as `ctx.<key>`.

## 8. Hooks

`config.toml` may declare post-write hooks, which are argv arrays run after every committed
transaction:

```toml
protocol = 1

[hooks]
post_write = [["/usr/bin/node", "/path/to/sync.mjs", "hook"]]
```

Hooks are fire-and-forget: spawned detached after the lock is released, with output
ignored. A slow or failing hook can never block or fail a writer. Environment:
`ATF_DIR`, `ATF_PLAN`, `ATF_HOOK_FROM_SEQ`, `ATF_HOOK_TO_SEQ`, `ATF_HOOK_TYPES`
(comma-separated), plus the writer's own environment (so a hook can see e.g. which
harness pane it was written from). `ATF_NO_HOOKS=1` disables them. Hooks are how
harness adapters project ATF state outward (the herdr adapter uses one to label panes).

## 9. Agent context: checkpoints, sessions, resume policy

ATF is not tied to any agent or harness, but agents come and go: a launcher may close an
idle agent and start another later. Three harness-independent pieces make that safe:

- **Checkpoint notes** (`task.note` with `kind: checkpoint`): plain-text state of an
  unfinished task. Agents write one before blocking or stopping mid-task. Any agent can
  continue from it. Derived field: `checkpoint` (the latest one).
- **Session references** (`task.session`): an opaque `{kind, ref}` naming the agent
  session that worked on the task (a session file, a session id). ATF stores and returns
  it but never interprets it. Derived: `sessions` (per actor), `session` (latest).
- **Resume policy** (`resume` on the plan or a task: `fresh` (default since v2, §12) |
  `auto` | `resume`). Derived: `resume_policy`.

`launchPlan(plan, task, actor)` (CLI: `atf resume-info <task>`) answers "should the next
agent on this task resume or start fresh?". By default (`fresh`) a new agent starts with a
focused prompt; the checkpoint, feedback and history carry the state. Rule for `auto`:
**context belongs to the task.** A task that was already worked on (blocked then unblocked, question answered,
reopened after review) resumes its session; a task never started gets a fresh agent.
Without a session reference the answer is `fresh`, and the checkpoint carries the state.

Attention reasons (§`attentionFor`) for an owner: `ready`, `unblocked` (all `blocked on`
tasks done), `answered` (someone else added a note after a question-block). For a
coordinator additionally: `dispatch` (a ready task nobody owns), `review`, `blocked`
(question-blocks for the coordinator), `start` / `changes` / `unblocked` / `answered`
(work waiting for an owner that has nothing in progress: start a new agent; reported
after any `human` input on the task is handled), and `human` (the human's input on a task,
or on the plan with task null). Since v2 only the coordinator waits (§12.3).

**Review outcomes.** A task in `review` (or `done`) can be sent back with requested
changes: `task.status {status: todo, changes: true, message}`. Derived: `feedback` (all
change requests, numbered `round`s) and `changes_requested` (until the task is next
submitted, approved, failed or cancelled). The owner's attention reason is then
`changes` instead of `ready`. Work found in review beyond a task's acceptance criteria is
a new task with `origin` pointing at the reviewed one (derived reverse link: `followups`);
it defaults to the origin's parent, so it inherits an owner only through an assigned work
package. Nothing else is copied from the origin: not its `assignee`, `agent`, `reviewer`,
`review`, labels, priority or deps. Launchers that fall back to a work package's `agent`
apply that to a follow-up in the package like to any task in it.

**The human.** The person driving the agents writes as the actor `human` (role `human`):
frontends do so, and on the command line `--as human`. Not as their user name, which
is the default identity of an agent started by hand without `ATF_ACTOR` (e.g. the
coordinator), so their writes are not taken for that agent's own.

**Reviewers and batch reviews.** A task's `reviewer` (null = the coordinator) says who
must approve it; a subagent can set it when submitting (`atf review … --by human`).
A task with `review: true`, or with a reviewer other than the coordinator, *needs
review*: the owner finishes with `review` and cannot approve its own work. Review
decisions (approve = done from review, request changes, reopen from review, and
approvals/change requests in a feedback batch) belong to the reviewer: a named reviewer
alone (`human` = the actor `human`, or role `human`), otherwise the coordinator or the human
(`reviewRefusal`). Writers refuse other actors unless forced. Agents (role other than
coordinator/human) may only change, release or split (`add --parent`) tasks they own.
Requesting changes in a plan that is not active reactivates it. `changes --fresh` marks
only the next attempt as fresh (derived `fresh_next`, cleared when the task is started).
Writers refuse dependency cycles and `block --on` a task that is already finished.
Coordinators get attention reason `review` only for tasks they review; tasks for other
reviewers appear in the driver inbox as `your-review`. Review feedback is collected as
drafts (`plans/<id>/drafts/<actor>.json`, not events) and submitted in one transaction
(`reviewEvents`): per task, change requests (plus notes) on a task in review/done send
it back with all points numbered; elsewhere they become `feedback` notes; approvals mark
a task in review done; one `plan.review` event summarizes the batch, which a
coordinator's wait reports once.

**Wait cursors.** `atf wait` keeps, per actor and plan, the seq up to which it has reported
(`plans/<id>/cursors/<actor>.seq`). The next wait reports relevant events after it, so
events between two waits (e.g. a task finishing before the coordinator waits again) are
never lost. Without a cursor the wait starts from the actor's own last event, or, for a
brand-new actor with no events, from now (it has no history to catch up on). An event
about a task is not reported if the actor wrote anything about that task after it (it
was handled, e.g. after being woken by a message). `--since SEQ` overrides the start.
Relevant events, by others: for a coordinator, `task.status` to done, failed or review,
to blocked only without `on` (a dependency block is the owner's business), and
`plan.review`; for any actor, status, note, assignment and update events on tasks it owns,
except a status change to done (an approval leaves the owner nothing to act on).
Attention items are level-triggered and repeat until resolved.
Since v2 also, for a coordinator: `task.note` and `plan.note` by the human; blocks `for: human` are not reported (the coordinator wrote them).

**Launcher contract.** A launcher (e.g. the herdr adapter) that starts agents:
1. sets `ATF_DIR`, `ATF_PLAN`, `ATF_ACTOR`, `ATF_ROLE`;
2. records a `task.session` for each task an agent worked on, and a `plan.session` for
   the coordinator, if the harness exposes one;
3. starts subagents only when the coordinator asks (§12): fresh by default, resuming
   `launchPlan(...).session` when asked and the agent kind can resume; it may close
   subagents that finished, nudge an idle coordinator, and start or resume the
   coordinator (§12.6).

A subagent's `atf wait` returns at once, telling it to finish and end (§12.2).

**Waking harnesses.** A coordinator that blocks in `atf wait` looks busy to its harness and
cannot be prompted. A harness that can wake an idle agent sets `ATF_WAKE` to the path of an
*arm file*. Then the coordinator's `atf wait` does not block: it reports what needs it now
(as usual), or else says "end your turn: you will be woken"; either way it writes
`{root, plan, actor, role}` to the arm file. While the agent is idle, the harness runs
`atf wait --new` for that actor and wakes the agent with its report. `--new` returns only
for something the actor's last report did not contain (new relevant events, or attention
items not reported before; the reported keys are kept in `cursors/<actor>.seen`), so an
item the coordinator leaves open does not wake it again and again. Its report still lists
everything that needs the actor. While it blocks, `--new` registers itself
(`cursors/<actor>.waiter`, with its pid); launchers do not nudge an actor with a live
waiter. The pi implementation is `adapters/pi/atf.ts`: it waits on `agent_settled`,
stops on `agent_start` (a prompt by the human, or the wake itself) and wakes the agent
with `pi.sendMessage(..., { triggerTurn: true })`.

### Roles without configuration

A writer that is given no role (no `--role`, no `$ATF_ROLE`) infers it from the plan
(`inferRole`): the plan's recorded `coordinator` is `coordinator`; otherwise the role the
actor used in earlier events of the plan; otherwise `agent`. So an agent started by hand
that creates a plan is its coordinator without any environment setup. `atf whoami`
shows identity, role and its source.

## 10. Multiple plans and projects

A project (one `.atf` root) holds any number of plans; agents of different plans never
interfere. To see plans across projects, a **user-level registry** lists known roots:
`$ATF_REGISTRY`, else `$XDG_CONFIG_HOME/atf/roots.json` (default `~/.config/atf/roots.json`),
`{"roots": [{"path", "added", "seen"}]}`. Writers add their root on `atf init` and on
`plan.created`; harness adapters may add roots they discover (e.g. from pane working
directories). Readers prune roots that no longer exist. The registry is a convenience:
failing to update it never fails a write.

`driverInbox(plan)` lists what needs a decision (as opposed to `attentionFor`, which is per
agent): tasks in `review`, question-blocks (blocked without `on` and not yet answered),
`failed` tasks, open plan questions for the human (`coordinator-question`), and an active plan
whose tasks are all finished. Each item says `for` whom (`human`, `coordinator`, or a
named reviewer); frontends show the human's, and the coordinator's too while no
coordinator runs. Oldest first. Frontends may add harness signals (e.g. stalled agents).
The finished plan is held back while its coordinator may still add tasks (the next ones
often depend on the last result): while it works, for 15 s after it went idle or the plan
changed, and while a question to the human or the human's input is open (`closeDue` in
`src/attention.mjs`). Without a running coordinator it shows at once.
`planSummary(plan)` gives the per-plan row for overviews. CLI: `atf plans [--all]`,
`atf inbox [--all]`, `atf projects`.

**Harness sessions.** Ids such as pane ids and agent names are only unique within one
harness server. Writers record a server identity in `actor.ctx` (herdr:
`herdr_socket`); a launcher must only control actors whose identity matches its own
(actors without one are treated as local), and show others read-only.

## 11. Versioning

`v` is bumped only for incompatible envelope or semantics changes. New event types,
new optional `data` fields and new `ctx` keys are minor, non-breaking additions.

## 12. Interaction model v2: the coordinator decides

**Status: implemented** (reference CLI, skill, herdr adapter and board). It replaces the
parts of §9 that let subagents wait, get relaunched with their old session, or receive
review feedback directly; where §9/§10 and this section differ, this section applies.

### 12.1 Why

In v1, decisions are spread out: subagents wait for feedback, receive change requests
from the human directly, may ask questions in notes that wake nobody, and the herdr
launcher relaunches and resumes them on its own. That makes the model hard to follow
(who reacts to what?) and asks decision-making of subagents, which may run cheaper models
chosen for one kind of work. v2 makes the coordinator the only decision maker and keeps
every other role simple.

### 12.2 Roles

- **Coordinator: the brain of the plan.** Always running while its plan is active. It
  plans, dispatches, reviews, answers, re-plans, and is the only one who starts
  subagents. It works from the plan's documents (§12.7) and ATF; it can be closed and
  restarted with a fresh context at any time and continues from them.
- **Subagent: one assignment, then exit.** Started by the coordinator for a task or a
  work package, with a focused prompt. It works, writes a checkpoint, finishes with
  `done`, `review` or `block`, and exits. It never waits and never decides beyond its
  task: anything that needs a decision is a `block` with a precise question. If the task
  comes back, the coordinator starts a **new instance** (fresh context) with the task,
  its checkpoint and the coordinator's instructions. Resuming the earlier session is an
  explicit choice of the coordinator, not the default.
- **Human: supervises through the coordinator.** Sees every request for attention
  scoped to the task (or plan) it is about, with its context, and answers there. The
  answer goes to the coordinator, never to a subagent. Exception: approving a task that
  waits for the human's review takes effect directly (it decides nothing new; the
  coordinator sees the `done` event).

### 12.3 Who is woken by what

Only the coordinator is woken; subagents are started, never woken.

| event | wakes | the coordinator then |
|---|---|---|
| subagent `done` | coordinator | checks progress, dispatches what became ready |
| subagent `review` | coordinator | reviews, or (task's reviewer is `human`) leaves it to the human |
| subagent `block` (question) | coordinator | answers it and starts a new instance, or escalates to the human (§12.4) |
| subagent `fail` | coordinator | re-plans, retries, or escalates |
| human approves | coordinator (as `done`) | as for `done` |
| human input on a task or plan (§12.5) | coordinator | interprets it and acts |

`block --on <tasks>` (waiting on dependencies) wakes nobody when it is set; when the
dependencies are done the coordinator gets `unblocked` and starts a new instance.

### 12.4 Requests to the human are scoped

The human must see *which task* needs them and why without reading an agent's terminal.
So every request for the human's attention is an ATF record on a task, or on the plan
when it concerns the whole plan:

- **Task in review for the human:** the task's `reviewer` is `human` (as in v1).
- **Question for the human:** the coordinator escalates a task: `atf block T3 --for human
  -m "<question, with its own summary and recommendation>"`. The task stays blocked;
  its block now names the human as recipient. A subagent's own question is a block
  for the coordinator (the default `--for coordinator`).
- **Question about the whole plan:** `atf plan ask -m "…"`: a question item (Q4, `own`:
  for the coordinator's person alone), answered (`atf question answer`, or their next
  plan note), or dropped with a reason by either side; asked again `--instead Q4`.
  (Older plans: a plan-level note of kind `question` for the human.)
- **Failed task the coordinator cannot resolve:** escalated like a question.

**Tasks for the human** are not requests of this kind. Something only the human can do
(tell a team about a bug, request access or an onboarding) is a task assigned to `human`
(`atf add "…" --assign human --desc "<what, to whom, why>"`), not a question:

- Work that needs it waits on it as on any task (`--dep`, or `block --on` for a task
  already blocked or in progress; the coordinator may turn a question-block into such a
  wait, which replaces the question).
- Nobody starts an agent for it (`atf wait` has no reason for a task owned by `human`).
- Frontends list it apart from "needs you", under "your tasks", with what waits on it
  (`humanTasks()` in `src/core.mjs`; `atf inbox` lists it after the requests), and notify
  once when it appears.
- The human marks it done (the board: `a`, with a note for the coordinator); what waited
  on it is ready, and the coordinator hears of it through `atf wait` as of any task.

Frontends list the requests under "needs you" with the task's context (the question or review
summary, the checkpoint, artifacts, the subagent's original question if the coordinator
escalated one). The skill tells the coordinator never to ask the human only in its
prompt. A frontend may still show "coordinator waits for input" (from harness state)
as a fallback for coordinators that do.

### 12.5 Human input goes to the coordinator, who interprets it

Whatever the human writes on a task (an answer, a change request, a remark) is
recorded on that task as a note by `human` addressed to the coordinator, and wakes it
(attention reason `human`, with the task). The task's status does not change by itself:
a task in review stays in review until the coordinator acts.

The coordinator is free to interpret, combine, correct or extend the input. It decides
what happens: send the task back to a new subagent instance with its own instructions
(`atf changes T1 -m "…"`), create follow-up tasks (`atf add … --from T1`), change
acceptance criteria, re-plan, or answer the human back with a question. The human's
original words stay in the task's history, so the human can see what became of them
and a restarted coordinator can find them; the subagent sees only the coordinator's
instructions (and the human's words only if the coordinator passes them on).

### 12.6 Coordinator lifecycle

- **Start:** a launcher command (herdr: `atf-herdr coordinate [plan]`) starts the
  coordinator agent in the project with the right identity (`ATF_ACTOR` = the plan's
  coordinator, `ATF_ROLE=coordinator`, `ATF_PLAN`) and a kickoff prompt: read the plan's
  documents and the plan-level checkpoint, run `atf status`, handle what needs
  attention, then `atf wait`.
- **Resume the plan:** the coordinator's session is recorded on the plan (plan-level
  session reference). If the coordinator disappeared (closed pane, crash, restart), the
  same command **resumes** that session by default, with a prompt to catch up on what
  happened since (`atf wait` reports it from its cursor). `--fresh` starts a new session
  instead, from the checkpoint and documents: for a context that grew too large or went
  wrong.
- **Fresh coordinator on demand:** the human can replace the coordinator with a new
  session at any time, also while it runs (its context grew too large or went wrong).
  If one is running, it is first asked to write the plan-level checkpoint and stop;
  once it has (or after a timeout, with a warning that the newest state may be missing),
  its pane is closed and a new coordinator starts fresh from the checkpoint, the
  documents and ATF. The new session becomes the plan's session (`plan.session`).
- **Presence:** while a plan is active and no coordinator runs for it, frontends show
  that under "needs you" (it blocks the whole plan) with one key to resume it and one to
  start it fresh. Launchers may also relaunch it.
- **Handoff:** before stopping (or when its context grows large), the coordinator
  writes a **plan-level checkpoint**: where the plan stands, what it is waiting for,
  what it intends next. A new coordinator starts from that, the documents and ATF.

### 12.7 Plan documents

Design and plan files are not replaced by ATF; they hold what ATF does not: the
reasoning. Division of labour:

- **`design.md`** (or decision records): the why: requirements settled in the
  pre-planning ("grill me") phase, alternatives rejected, architecture, constraints.
  Human-curated, versioned with the code, outlives the plan.
- **`plan.md`**: approach and phases and the reasons for them. No status or checkboxes:
  ATF holds status (a readable status file can be generated from ATF, e.g. a Markdown
  export of `atf plan show`).
- **ATF**: execution: tasks, owners, status, progress, checkpoints, feedback, and the
  decisions made during execution.

ATF links a plan to its documents (`docs`: a list of paths relative to the project,
set with `atf plan new|update --doc <path>`), shows them in frontends and points every
new coordinator at them. Closing a plan includes a write-back step: the coordinator
collects the decisions recorded during execution (`atf plan show` lists them) and folds
the lasting ones into `design.md`.

Typical flow: grill-me phase → `design.md`, `plan.md` → `atf plan new --doc design.md
--doc plan.md` and tasks from `plan.md` → execution → write-back → close.

### 12.8 Protocol changes

All additive (§11): new optional fields and one new attention reason; no version bump.

- `task.status` to `blocked`: optional `data.for` = `coordinator` (default) | `human`.
  Derived: `blocked_for`. `driverInbox` lists blocks for the human (and, as a
  fallback, any block while no coordinator runs); `attentionFor(coordinator)` lists
  blocks for the coordinator.
- `task.note` by the human: derived `human_input` (unhandled notes by `human` since the
  coordinator last wrote on the task). Coordinator attention reason `human`. Wait
  reports them to the coordinator, not to the task's owner.
- Plan-level notes: `plan.note {kind, message, for?}` (kinds `checkpoint`, `question`,
  `decision`, `info`). Derived: `plan.checkpoint`, `plan.questions`.
- Plan field `docs` (list of paths).
- `plan.session {kind, ref, actor}`: the coordinator's session, for resuming the plan.
  Derived: `plan.session`.
- Resume policy default becomes `fresh`; `resume` stays available per task/plan and per
  launch.

### 12.9 What changes in the reference implementation

- **CLI:** `block --for`, `plan ask`, `plan note`, `plan new|update --doc`; human input
  on a task becomes a note for the coordinator; `atf wait` is the coordinator's (a
  subagent calling it is told to finish instead); subagents' `note --kind question`
  is discouraged in favour of `block`.
- **Skill:** subagent part reduced to: do the task, checkpoint, finish with
  done/review/block, exit. Coordinator part: the only decision maker; escalate scoped
  (§12.4); interpret human input (§12.5); plan documents and handoff (§12.6–12.7).
- **herdr adapter:** the sweep no longer relaunches or resumes subagents and no longer
  nudges them; it closes subagents that finished, nudges the coordinator, and reports a
  missing coordinator. New: `atf-herdr coordinate`. `spawn` stays (the coordinator's tool),
  defaulting to a fresh instance.
- **Board:** "needs you" adds blocks for the human, plan questions and "no coordinator
  running" (with a key to start one). `x` and `r` record the human's input for the
  coordinator; `a` approves directly. Review drafts and batch submit are removed. `s`
  no longer starts subagents (dispatching is the coordinator's). On a plan, or on the
  "no coordinator running" item: `s` resumes the plan's coordinator, `S` starts a new
  coordinator with a fresh session (press twice; a running coordinator first writes its
  checkpoint and is replaced, §12.6). The Plan tab shows and opens the plan's documents.

### 12.10 Implementation order

1. Protocol and CLI (§12.8, §12.9 CLI), with tests.
2. Skill (both roles), including the document and handoff rules.
3. herdr adapter: simplified sweep, `atf-herdr coordinate`, fresh-by-default spawn.
4. Board: needs-you items, input routing, documents, removals.

## 13. The coordinator's chat is the main channel

**Status: proposed.** Builds on §12 (the coordinator decides) and the waking harnesses of §9.
The board stays as it is (§12.9); this section adds the chat path next to it.

### 13.1 Why

With §12 the coordinator is the one agent the human deals with, and the back and forth
belongs in its chat, not in a separate tool. Two things stand in the way today: (1)
what the human says in the chat is recorded by the coordinator under its own name, so
the protocol no longer knows the human decided; (2) questions and reviews scroll out of
sight in the chat, while the board, which keeps them visible, is a second place to look.
Some users also work with harnesses less extensible than pi (GitHub Copilot CLI, later
opencode), so the design must degrade gracefully.

### 13.2 Principle: the protocol carries the behaviour, adapters add comfort

Everything the chat path needs is in the protocol, the CLI and the skill, so it works in
any harness. Harness adapters only present it better. Capability levels:

| level | needs | gives |
|---|---|---|
| 0 | a shell | skill + CLI: the coordinator relays decisions (§13.3), asks in the chat (§13.4), lists what waits for the human at the end of each turn; `atf wait` blocks |
| 1 | a way to wake an idle agent | the coordinator idles between decisions and stays promptable (§9, waking harnesses) |
| 2 | UI extensions | what waits for the human stays visible next to the chat, with details on demand (§13.6, §13.7) |

pi reaches level 2, Copilot CLI level 2 with less UI (§13.7), any agent in herdr at
least level 1 (herdr types the wake-up into the pane), anything else level 0.

### 13.3 Relayed human decisions

When the human answers, approves or requests changes **in the coordinator's chat**, the
coordinator records it as the human's decision, relayed:

```sh
atf note T5 --relay "yes, go with SQLite"            # an answer
atf done T1 --relay "looks good, approve"            # an approval of a review for the human
atf changes T1 --relay "rename the module, else fine" -m "1. rename cart.py to cart_api.py"
atf plan note --relay "local demo, not production"   # on the plan
atf plan status completed --relay "yes, close it" -m "<summary>"   # closing the plan
```

Closing a plan (`completed`, `failed`, `cancelled`) is the human's decision: an agent
(the coordinator) is refused without `--relay` and asks instead; `atf wait` reports a
plan whose tasks are all finished as "add the next tasks if the results call for more,
else ask the human whether to close the plan". The
human closes it directly too (board `c`, or the CLI as `human`).

- The event's actor stays the coordinator (it wrote it); `data.relayed = {from: "human",
  quote: "<the human's words, verbatim>", via: "chat"}`. `--relay` requires the verbatim
  quote; the coordinator may add its own interpretation in `-m` / the message.
- Folding treats a relayed event as the human's decision: a relayed answer on a task
  blocked for the human answers it (§12.4); a relayed approval may approve a task whose
  reviewer is the human (otherwise only the human may, §12); relayed input does not wake
  the coordinator (it wrote it) and counts as handled.
- Frontends show it as "human (via coordinator)" with the quote. Input the human writes
  directly (board, peek actions, CLI as `human`) is unchanged: actor `human`, no relay.
- Only the coordinator may relay, only for the `human` actor, and only what the human
  actually said in its chat (skill rule).

### 13.4 Asking in the chat (trial)

The coordinator keeps escalating scoped (§12.4: `atf block T5 --for human`, `atf plan
ask`) and additionally asks the question in its chat when it escalates. Its last message
of every turn lists what waits for the human (task id + the question in a few words).
This is on trial: if it feels noisy, it is reduced to the end-of-turn list.

`block --for human` gets an optional `--recommend "<the coordinator's view>"`
(`data.recommend`), shown with the question everywhere.

### 13.5 `atf brief`: the details of one request

One harness-neutral command produces what a human needs to act on a request, so every
frontend shows the same content:

```sh
atf brief T1 [--json]       # a task waiting for the human (any task: where it stands)
atf brief plan [--json]    # the plan's open questions, whether it is finished
atf inbox --for human --json
```

Content per kind, from the plan's events and git only (no model call, instant):
- **question:** the question, who asked it originally (the subagent, before the
  coordinator escalated), the coordinator's recommendation, the task's goal and
  acceptance criteria;
- **review:** the submission message, the acceptance criteria and how they are met (from
  the agent's notes), artifacts, changed files with line counts (`git diff --stat` of the
  task's work when known), the coordinator's assessment if it reviewed first;
- **plan question:** the question, the plan goal and documents;
- **plan:** also `finished` when all tasks are finished (the plan waits to be closed);
- **any other task** (frontends' task lists): its latest progress message and
  percentage, and its last checkpoint.

### 13.6 pi: widget, peek and peek-on-type

All in the ATF pi extension (with the wake of §9). Nothing here writes to the transcript
or the model's context.

- **Widget** (`ctx.ui.setWidget`, above the input): one numbered line per item waiting
  for the human in this coordinator's plan: `1 T5 question  approve the SQLite order
  schema?`. The plan's own requests (its questions, "finished") are one line, id `plan`:
  one reply in the chat (`plan: …`) answers all of them. Hidden when nothing waits. Kept
  current by watching the plan's events.
- **Peek** (`alt+1…9`, or `/atf [T5]`): a read-only overlay (`ctx.ui.custom`, overlay)
  with the item's `atf brief`. Keys: `esc` close (the typed input is untouched); `r` close
  and put `T5: ` into the input; `d` diff, `o` open a file (scrollable view or `$EDITOR`);
  `←/→` other items; `t` the task list. No approve key: decisions go through the chat
  (§13.3).
- **Task list** (`/atf tasks`, `t` in the peek, or `/atf` when nothing waits): the plan
  as a tree, a first row for the plan itself, each task with status (a parent's combined
  status), owner, progress and `for you` on the requests. `⏎` opens a row's brief in the
  same overlay (`←/→` next task, `esc` back to the list), `r` replies to it, `w` goes to
  what waits. `/atf T3` opens any task, not only requests.
- **Your tasks** (`/atf todo`, `m` in the task list): only the tasks assigned to the human
  (§12.4), each with what waits on it. The widget shows them as one line apart from the
  requests (`☐ 2 tasks for you (1 with work waiting on it) · /atf todo`). The human says
  in the chat that one is done; the coordinator records it (`atf done T9 --relay …`).
- **Peek-on-type**: when the input starts with a waiting item's id (`T5`, `t5`, `T5:`),
  the widget expands that item in place to a few lines of its brief (question,
  recommendation, original asker; for reviews the summary and file counts); it collapses
  when the prefix changes or the message is sent. Implemented with
  `ctx.ui.onTerminalInput` (observing only, never consuming keys) plus
  `ctx.ui.getEditorText()`, debounced. An autocomplete provider suggests the waiting
  items after `T` (and `plan` after `p`) at the start of the input.

### 13.7 GitHub Copilot CLI adapter

Verified in a spike (Copilot CLI 1.0.112, SDK 1.0.34): an extension (`extension.mjs`,
`joinSession` from `@github/copilot-sdk/extension`) receives `session.idle` and wakes
the agent with `session.send({prompt, source: "automation-atf"})` (recorded as an
automation turn, not as the user); it inherits the coordinator's `ATF_*` environment;
Copilot finds the ATF skill without setup; herdr shows it idle while it waits.

Copilot users often do not run herdr, so the adapter works in a plain terminal, and in
herdr as one more agent kind.

- **Extension** (`adapters/copilot/atf-extension.mjs`; `atf-copilot install` writes
  `~/.copilot/extensions/atf/extension.mjs`, which imports it and hands it the SDK's
  `joinSession`). Inert unless the session is a coordinator with `ATF_WAKE` set.
  - **Wake:** as pi (§9), armed from the environment or from what `atf wait` armed (the
    launcher sets `ATF_DIR`, `ATF_PLAN`, `ATF_ACTOR`, `ATF_ROLE`, `ATF_WAKE`; an extension
    cannot change the agent's shell environment). Requires Copilot's experimental mode
    (the launchers pass `--experimental`) and a one-time approval of the extension.
  - **What waits for the human:** no widget; after each turn one transient line
    `for you: T5 question · T1 review   (/peek <id> for details)` (`session.log(…,
    {ephemeral: true})`, only when it changed). `/peek` lists the items with their first
    sentence, `/peek T5` or `/peek plan` prints `atf brief`, `/peek tasks` (also `/peek`
    when nothing waits) prints `atf list` (not `/atf`: Copilot makes every skill a
    slash command, and the atf skill already is `/atf`). Answers go through the chat (§13.3)
    or Copilot's question form (`ask_user`), which the coordinator may use for a
    question with clear options; either way it records the answer with `--relay`.
- **`atf-copilot`** starts a plan's coordinator in the current terminal: sets the
  environment, picks the session id (`copilot --session-id <uuid>`, recorded as
  `plan.session` with kind `copilot`), resumes it next time (`--resume <id>`, `--fresh`
  for a new one) and prompts it like herdr does. Without a plan it starts Copilot as a
  coordinator that plans on request (`atf wait` arms the extension once the plan exists).
- **Subagents outside herdr: Copilot's own.** Copilot has background subagents (its
  `task` tool; `read_agent`/`list_agents`; completion notifications). ATF uses them
  instead of a separate launcher: `atf dispatch T2 --name backend` (harness-neutral, any
  harness with subagents) assigns the task as the coordinator and prints the subagent
  prompt; the coordinator starts a background subagent with it. Such a subagent shares
  the coordinator's environment, so it names itself on every command (`--as backend`,
  written into the prompt's commands); `--as` with another name ignores `$ATF_ROLE`. As
  a safety net the coordinator's identity may not start, submit or checkpoint a task
  owned by someone else (the error tells a subagent that forgot `--as` what to do).
  Trade-offs: subagents live inside the coordinator's session (no pane, no own
  session to resume: the next one starts fresh from the checkpoint, the default anyway),
  and tool approvals are asked in the coordinator's chat. Headless `copilot -p`
  subagents would need `--allow-all-tools`; not used.
- **herdr:** agent kind `copilot` (`--experimental --session-id {newsession}` /
  `--resume {session}`; ATF records the session id it chose), for the coordinator
  (`ATF_WAKE` set by the launcher, `wakeEnv`) and for subagents (`agent_kind` in the
  plugin config). In herdr the coordinator uses `atf-herdr spawn` as usual.
- **Later:** a Copilot plugin (skill + agents) once plugins can carry extensions;
  `onSubagentStop` could hold a dispatched subagent that ends with its task unfinished.

### 13.8 Protocol changes

All additive (§11): `data.relayed {from, quote, via}` on `task.note`, `task.status`
(done, and the `changes` send-back) and `plan.note`; `data.recommend` on `task.status`
to blocked. New CLI: `--relay`, `--recommend`, `atf brief`, `atf inbox --for`, `atf dispatch`.

### 13.9 Implementation order

1. Protocol and CLI: `--relay` (fold, permissions, rendering), `--recommend`,
   `atf brief`, `inbox --for`; tests. **Done.**
2. Skill: relay rule, asking in the chat, the end-of-turn list. **Done.**
3. pi extension: widget, peek, peek-on-type (on top of the existing wake). **Done**
   (`adapters/pi/atf.ts`).
4. Copilot adapter: extension (wake, end-of-turn line, `/peek`), `atf-copilot`,
   `atf dispatch` + `--as`, herdr kind `copilot`, session ids. **Implemented**
   (`adapters/copilot/`). Live runs: plans completed with Copilot's background
   subagents (`atf dispatch`, `--as`), escalated questions answered in the question form
   and reviews approved in the chat, both recorded with `--relay`.
5. Later (the board is not changed now): show relayed decisions as "human (via
   coordinator)" there too.

## 14. Live artifacts: what agents run and wait for

### 14.1 Why

Most of an agent's time goes into builds, test runs and waiting: on a Maven build, on a
GitLab pipeline, on a server to come up. None of it shows in the plan until the agent
reports, and agents report at milestones, not while `mvn verify` runs for nine minutes.
The human (and the coordinator) should see what runs, how far it is, and what failed,
without asking the agent and without spending its tokens.

### 14.2 Principles

- **Observe, never wrap.** Agents run their usual commands (`mvn -B test`, `glab ci
  status --live`); models know these workflows well, and an ATF wrapper around them would
  change what the model sees and does. A harness hook observes the commands beside the
  agent: their text, directory, output and exit code. The model's context is unchanged.
- **The agent points, frontends read.** No progress reporting by the agent: files are
  summarized by the frontends (`src/live.mjs`), from the file itself and, for Maven, its
  test reports.
- **Directories belong to runs, not tasks.** A task can touch several repositories, or
  none. Each observed command carries its own directory (`cd api && mvn test` runs in
  `api`); a kind finds its reports relative to it (Maven: `target/surefire-reports`,
  `target/failsafe-reports` of the module and its submodules, written since the run started).
- **Nothing misattributed.** Only what an agent's own commands produce is attributed to
  its task; there is no scanning of project directories (two agents building in one
  repository could not be told apart).

### 14.3 Sources

1. **Harness hook.** The logic is shared (`src/live-observer.mjs`); a small adapter per
   harness translates its tool events:
   - pi: `adapters/pi/atf-live.ts` (`tool_execution_start/update/end`), loaded into every
     pi agent atf-herdr starts; installed as a pi package it loads with the ATF extension;
   - GitHub Copilot CLI: `adapters/copilot/live.mjs` in the ATF extension
     (`tool.execution_start`, `tool.shell_output`, `tool.execution_complete`; a command
     moved to the background ends with its `shell_completed` notification or a
     `read_bash` result);
   - opencode: the plugin `adapters/opencode/`, loaded into the opencode agents ATF starts
     through `OPENCODE_CONFIG_CONTENT`. opencode 2: `session.tool.called`, `shell.created`
     (its output file) and `shell.exited`, also for commands in the background; opencode 1:
     `message.part.updated` tool parts (`metadata.output`, `metadata.exit`, `outputPath`).

   Subagents inside one agent process (Copilot's background subagents, opencode's child
   sessions) are attributed by the ATF name they use: Copilot's subagent display name
   (the `--name` of `atf dispatch`), else `--as NAME` in their atf commands. Commands of a
   subagent whose name is unknown are ignored. For an agent (or subagent) with a leaf task
   of its own in progress:
   - each shell command is classified: `maven`, `tests` (npm/jest/vitest/pytest/go/cargo/
     node --test/unittest), `pipeline` (`glab ci|pipeline`, `gh run watch|view`, `gh pr
     checks`, `curl …/pipelines`), `deploy` (`helm upgrade|install|rollback`, `kubectl
     apply|rollout|set image`, `argocd app sync|wait`, helmfile, skaffold, `flux
     reconcile`, `ansible-playbook`), `wait` (`while/until … sleep` loops, `watch -n`),
     `build` (gradle, make, docker build, …), or ordinary;
   - **while it runs** it is listed in `<plan>/live/<actor>.json` (ephemeral, not in the
     log: `{actor, pid, runs: [{id, task, kind, cmd, cwd, since, out}]}`; `out` is the
     output so far). Frontends ignore it once the agent's process is gone. Ordinary
     commands appear after 4 s. A command the harness holds until the human allows it
     (Copilot `permission.requested`, opencode `permission.asked`) carries `approval:
     true` and shows at once as waiting for the human (⧖), not as running;
   - **when it ends**, a classified command, or any command that ran 30 s or more, is
     recorded: its full output is kept under `<plan>/live/runs/`, and a `task.artifact`
     is written with `cmd`, `cwd`, `since`, `exit`, `duration_ms` and the summary line as
     `description`. Quick ordinary commands leave nothing;
   - a command that matches no kind as a whole is classified by the script it hands to
     a shell (`docker exec app bash -c './mvnw verify'`: maven);
   - a file the command writes in the background (`… > build.log &`, `nohup`, `| tee
     f`), or a `.log` file the agent reads twice or more, is registered as a live artifact:
     of the kind of the command writing it (plugin kinds included; build and wait: a log),
     with that kind's `onStart` (Maven: the expected test total).
2. **Explicit registration** for what the hook cannot see: `atf artifact T3 <file>
   --live [--kind log|maven|tests|pipeline] [--cwd DIR]` (a build started elsewhere, a
   server log). The skill mentions it in one line; it is never required.

Without a hook (a harness that offers none) only (2) remains: the board shows less,
nothing wrong.

### 14.4 Protocol

Additive (§11). `task.artifact` gains optional fields `live` (watched while the task
runs), `cmd`, `cwd`, `since`, `exit`, `duration_ms` and `extra` (what the kind's `onStart`
returned, e.g. Maven's baseline file). A recorded run is an artifact with `cmd` and no
`live`. Its `kind` is a live kind: the built-in `log`, `maven`, `tests`, `pipeline`, `deploy`, or a
plugin's (any `^[a-z][a-z0-9-]{0,31}$`). The log holds pointers and summaries only, never
output. Readers that do not know a kind show it as any other artifact.

### 14.5 Kinds, summaries and views

A **live kind** recognizes commands (`match`), summarizes their output (`summarize` →
`{state: running|waiting|ok|failed|unknown|gone, line, counts, details}`), and may show a
detailed view (`view`, in sections, with items shown in full by `item`), fetch data from
elsewhere (`refresh`, e.g. a CI API), choose what opens outside the board (`open`), and act when a matching command starts or ends in the agent's harness
(`onStart`, `onEnd`). The built-in kinds:
- `maven`: reactor modules and their state, test classes done from the surefire/failsafe
  reports (the class running now from the log), progress against the previous run of the
  same directory (its reports, taken when a run starts: `onStart`; kept in
  `<plan>/live/baselines/` so a `mvn clean` loses nothing), BUILD SUCCESS/FAILURE, failing
  tests with their message (`item`: the failure's stack trace). The pom decides what runs (includes, groups, `-Dtest`), so
  sources are never counted: without a previous run there is no total;
- `tests`: totals from jest/vitest, pytest, TAP (`node --test`), unittest, go/cargo;
  details: failing tests;
- `pipeline`: pipeline id and URL (GitLab `/-/pipelines/N`, GitHub `actions/runs/N`) and
  the latest status word; `open` is the URL;
- `deploy`: what was deployed (the release, deployment or app, and namespace, from the
  command; from the output when one command deploys several, e.g. a loop over services:
  helm's `Release "x" has been upgraded`, kubectl's `successfully rolled out`) and how it
  ended (the exit code, then the tools' failure lines: a progress deadline, a timeout,
  `ImagePullBackOff`, ansible's `failed=N`): `deployed gateway, refund (payments)`,
  `ledger failed: … exceeded its progress deadline`. Each target is its own result: a
  deploy replaces only an earlier one of the same target and namespace. So a task that
  deploys several services shows each deployment without the agent reporting it;
- `wait` (polling loops) and `build` (other build tools): shown like a log, recorded as `log`;
- `log` (and any other text file): error/warning counts and the last line.

A newer run of the same kind in the same directory replaces an older one (generic logs:
the same command too): frontends show the current runs, and a line for the replaced ones
(`atf live <task> --all` lists them). A task's row shows `✗` only for a current run that
failed.

Every frontend shows the same: `atf show` / `atf brief` ("live:"), the pi peek, Copilot
`/peek`, `atf live <task> [--watch]` (the full view), and the herdr board: a badge on task
rows (`⚙ 2/3 api · 74/~99 tests` while a build runs, `⧖ pipeline #4712 running` while the
agent waits, `✗ BUILD FAILURE …`), a "live" section in the task details and the
Overview's context panel (the compact view, at most about 8 lines), and `L`: the live view
in the board (the full view updated while it runs, sections folded, ⏎ on an item shows it
in full, `t` the raw output), where `o` opens it outside (the kind's `open`, else `atf live
--watch` for kinds with a view, else the output followed in a herdr tab or a finished one
in `less`).

### 14.6 Plugins

A plugin adds a kind or replaces a built-in one: an ES module in `~/.config/atf/live/`
(or `$ATF_LIVE_PLUGINS`) whose default export is a kind definition (or an array). The
built-in kinds use the same interface (`BUILTIN` in `src/live.mjs`). Every process that
shows or records live data loads them (the agent's hook, the board, the CLI); errors are
collected and reported (`atf live-kinds`), never fatal. Only the board (and `atf live`)
calls `refresh`, throttled, so credentials are needed on the board's machine only.
`atf live-try <kind|plugin.mjs> <output-file>` runs a kind on a saved output without an
agent. The interface, rules and a step-by-step procedure (written for agents that build
plugins): [`docs/live-plugins.md`](docs/live-plugins.md); examples: `examples/live-plugins/`
(a template; GitLab pipeline jobs per stage from the output or the GitLab API; a fake
GitLab server for trying it).

### 14.7 Not yet

- Hooks for claude and codex (their own hook mechanisms; the same observer).
- A peek at what waits for you next to opencode's chat (its wake exists).
- Retention: run outputs stay under `<plan>/live/runs/` until the plan directory is removed.
- More built-in kinds (gradle test reports, coverage).

## 15. Changes: what a task, a package and a plan changed

### 15.1 Why

Reviewing means reading a change, and the human reviews with their own tools (diffview
in Neovim, a difftool, plain `git diff`). A task's changes are rarely one commit: agents
work in the working tree, several agents in one repository, a project may hold several
repositories. ATF therefore records *where each task started and ended*, and derives
changesets per task, per work package and per plan from that.

### 15.2 Sources (`.atf/config.toml` `changes`)

- **`snapshots`** (default). The writer (store.transact) adds a `task.snapshot` event
  after a `task.status` by which a leaf task enters `in_progress` for the first time
  (`phase: start`), or leaves `in_progress` (`phase: end`, replacing an earlier end).
  A snapshot is the working tree of each git repository of the project (the one the
  project directory is in, and those up to three levels below it), recorded with
  `git add -A` into a temporary index, `git write-tree` and `git commit-tree` (parent:
  `HEAD`), and kept by the ref `refs/atf/<plan>/<task>/<phase>`. The user's index, `HEAD`
  and branches are not touched; `.gitignore` applies. A failing snapshot never fails the
  transaction.
- **`artifacts`**. No snapshots. A task's changes are its `file` artifacts together with
  the files of its `commit` artifacts, to the working tree, from the oldest of: the
  parents of its `commit` artifacts, and `HEAD` at the time each file was reported (`atf
  artifact` records the file's repository and `HEAD` as `git: {path, repo, head}`), so a
  reported file stays in the diff after it is committed; without either, the current
  `HEAD`. A `branch` artifact is its own changeset (merge base with the default branch ..
  branch).

### 15.3 Changesets

A changeset is per repository: `{repo, base, target|null, files: [{path, status, added,
removed, tasks}], tasks, overlap}`; `target` null is the working tree.

- **Task** (snapshots): start snapshot .. end snapshot (the working tree while the task
  is in progress). **Overlap**: other leaf tasks whose snapshot window intersects this one
  in the same repository. Their changes may be in this window too. A task that reported
  `file` artifacts is then narrowed to those files; otherwise it is marked as overlapping.
- **Work package** (a parent) and **plan**: the changesets of their leaves combined per
  repository, from the earliest base to the latest target (the working tree while any of
  them runs), over the union of their files.

### 15.4 Viewing

`atf diff [task] [--file F] [--patch | --open [--tool T]] [--json]`: the changed files
of a task (a parent: its subtree; none: the plan), the combined patch, or the viewer.
The viewer is the user's (`~/.config/atf/config.toml` `[diff] tool`, `$ATF_DIFF_TOOL`):
`git`, `diffview`, `difftool` or a command template (`{repo} {base} {target} {range}
{files}`), so every team member keeps their own tool. Frontends show the same
changesets (the herdr board: the Changes tab, `d`) and open the viewer through `atf diff
--open`.

### 15.5 Not yet

- Edit hooks (pi, Copilot, opencode) that attribute every edited file to its task exactly,
  also when tasks overlap in time.
- Repositories outside the project directory (agents in separate git worktrees).
- Pruning `refs/atf/<plan>/…` when a plan is closed.
