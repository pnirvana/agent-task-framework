# The Plans workspace

Status: built (2026-12-12), being tried. Code: `adapters/web/workspaces/plans/`.

## Why

Some plans have many tasks (fifty, a hundred). In the cockpit, and in its details, they are
a long tree: hard to get an overview, and hard to find when something was done; asking the
coordinator works, but takes time. The workspace is for that: one big plan at a time, its
shape at a glance, and what happened in it found by a word.

Tried and dropped on the way: the plan as one long document (where it stands, decisions,
every task with its outcome, documents): read once, not worked in; and tasks expanded in
place: the details show more.

## What it is

Three columns.

- **The index** (left, its width dragged, hidden from the rail): every plan of every known
  project, closed ones too (Open / Closed / All, `p`), one row each: title, project, state
  when not active, done of total, at work, what waits for you, last change. Filtered (`i`).
  Sorted by the column you pick; **nothing moves on its own**: a plan that changes keeps its
  place, a new one comes last. A dot: changed since you last read it. `J K`.
- **The plan** (middle). Its head: project, title, state, the tasks' states as one bar,
  where it stands (the coordinator's checkpoint, or why it was paused or closed; two lines,
  a click for all).
  - **Overview** (default): the task tree folded to its top-level parts. A part: its
    progress over its leaves (done of total, cancelled not counted), how many are at work,
    waiting, waiting for you. A leaf: who, `after T…`, its state, and what it came to on a
    second line (its summary when done, hand-in, question, last checkpoint). `l` / `h`
    unfold and fold (`h` on a task: to its part), `e` all. A state filter: All / Left (not
    done) / At work / Waiting (questions, reviews) / Done, with the parts above what it keeps.
    Above the tasks (under a shared plan's Team section): how many plan documents, a link
    to the Documents view.
  - **Timeline** (`t`): what happened, newest first, by day: tasks started, resumed, handed
    in, waiting, done, failed, cancelled (with their words), decisions, questions, warnings,
    checkpoints and other notes (the plan's and its tasks'), what tasks left (commits,
    branches, links). Not the raw log: no steps, no progress beats. 400 first, the rest on
    request.
  - **Lanes** (`w`): where the time went, to find the bottlenecks. One lane per task in the
    plan's order (parts as a line over their tasks), on the plan's time axis: waiting to
    start, at work, blocked (on you, on the coordinator, on other tasks), in review (by you,
    by an agent), an end mark (done, failed, cancelled); hatched where it was quiet at work
    (nothing written to the plan for 30 min: progress, steps, notes, artifacts; its agent
    may still have worked in its terminal), dots where something was written, ↷ where it
    changed hands. Hover: each stretch's state, times, length, who. Above: the tasks' time
    added up per state (once started; waiting to start apart) and the three longest at
    work, blocked, in review, quiet at work and waiting to start, each a click to its
    lane. A lane (a click, or `j k` to it) opens its page in the details, the numbers
    first: lead time (or age), cycle time, at work (in how many stretches), blocked (on
    whom), in review (sent back how often), waiting to start, quiet at work, written to
    the plan, changed hands; each with its rank among the plan's tasks (`2nd longest of
    36`); its own bar and its stretches (from, how long, by whom); then the task in brief
    (its description cut short, the whole task one click away). A part's: its span, its
    tasks' time added up, a table of its tasks. Its chips show the whole plan or its last 7 days, 24 h or 3 h. The lanes keep
    the plan's order (nothing sorted by length); live, only open bars grow. Blocked
    stretches recorded before the log said on whom count as on the coordinator.
  - **Usage** (`$`): what its agents' model calls used, as ATF's plugins for pi and for the experimental opencode and Copilot CLI record it; agents in another harness (Claude Code, also experimental) record none. Tokens for every model; a cost where
    the subscription has one, in its own unit and never added to another: Copilot's AI
    credits (token-based billing, 1 credit = $0.01; exact where the harness got them from
    Copilot's response, else ≈ estimated from the tokens at GitHub's list prices: its docs
    page "Models and pricing for GitHub Copilot", read as markdown once a day by atf-web and by
    the agents' processes, kept parsed in `~/.local/state/atf/copilot-prices.json`, the copy
    of the day before kept when a read fails; `ATF_COPILOT_PRICES_URL` another place to read
    it from, empty never. A call is priced when it goes in the log, at the tier its input
    size falls in, so a plan keeps what it cost then; the tooltip says the list's day; a
    model not on the list is a call without a price), dollars where a provider is paid per use (as the
    harness priced the call), none for a flat subscription (ChatGPT/Codex, Claude: tokens
    only). `[usage.providers]` in the project's config (`.atf/config.toml`) says how a provider bills where the default is
    wrong (`anthropic = "subscription"`). Model time: how long the calls took,
    start to end, added up (pi from a message's start to its end, opencode a step's, Copilot
    CLI as it says it; calls from before: none, ≈ where some lack it), not how long the task
    was open (that, and the tokens and cost per model-hour, in its tooltip). Above: the
    tokens, each unit's total, the model time, the coordination's tokens. Then **Time and
    cost**, two charts (SVG from the data; a tooltip on each mark): per task its model time
    across and its cost up (a dot; the dashed line the plan's rate per model-hour: above it,
    dear for its time; a task priced in another unit is not a dot at 0, it is counted under
    the title; a click picks the task), and what the plan used over its days in round bins
    (15 minutes to a week, about 24), agents' work and coordination stacked, each entry
    spread over the bins its span covers (`plan.mjs` usageSeries, usageScatter). Agents' work
    blue, coordination orange, checked for colour blindness on the dark surface. Then the
    plan's tree, each level its parts added up: a part its tasks (`h`/▸ folds it), a task its steps
    (`l` or ▸; a call counts to the step going on when it ended: one started and not finished, else the first not done yet, as agents mostly check steps off without starting them; steps checked off together, no call between the ticks, are one row, "steps 1–3 together" (its tooltip says why: their work cannot be told apart; the skill asks to check each off the moment it is done); "outside its steps": before they were declared, after the last, or none), a step its models and agents
    (`l` again), then the task's models and agents; a model's row opens (a click, `l` a third time) to how its cost was worked out: per list, tier and prices, each kind's tokens × its price = its credits (kept with the usage when it was priced, so they add up whatever the list says since; usage from before: its tokens), and for calls GitHub counted (its response to the harness said: pi, opencode or Copilot CLI alike), its count beside what the list would give. Under it, the calls after a pause: 5 minutes or more after the same agent's or coordinator's previous call ended (its cache of the conversation likely gone, Anthropic's lasting about 5 minutes unused: the call writes it all again), with their cache writes in tokens and credits and their share of all its cache writes, and the longest pause (recorded with the usage since then; `atf usage` shows the same, its timeline marks such entries). A task's cost tooltip: its credits by token kind. In a terminal, `atf usage` gives the same per task, `atf usage T3` a task per step with its timeline (its step events and usage entries in time order, which step each went to: why it lands where it does). The coordination about a task on a line
    of its own under it, not added to it (an open part's: about the part itself; folded: its
    tasks' too). Last the coordination about no task, an agent's calls on no task. Each of these opens (a click; a task's coordination with its steps, `l`) to its models, each with its cost worked out, and its coordinators or agents (a folded part's, added up from its tasks: not). Sorted in
    the plan's order or by cost, tokens or model time, high→low or low→high (the buttons, a
    column's header, `u` cycles): siblings within their part, a task never out of it; cost in
    the plan's one unit (AI credits if any call has them, else dollars, else tokens: units
    never compared). Costs in one colour, the unit in the text; a bar per row: its share of
    the plan's total in what it is sorted by (the plan's order: the cost). Then per model and
    per agent (its harness, models, tasks, whose), sorted the same.
    How it gets there (`src/usage.mjs`): the harness adapters record each call in the plan's
    `usage/<actor>.jsonl` on this machine (pi from each finished message, its credits from
    the provider's stream when Copilot sends them; opencode from each step, opencode 2's cost
    from Copilot: usd = nano-AIU / 1e11; Copilot CLI from its usage records). What an agent
    used since it last said goes in the plan's log as a `plan.usage` event, per model, in
    the same transaction as: its step or its task's status changing (by it, or by the
    coordinator moving its task), with the step that was going on; anything a coordinator
    writes, about the task that write is about (none: the plan). Its session ending, or an
    hour without one, writes it too. So a shared plan's log carries everyone's usage: the
    tab shows the whole plan, plus this machine's calls not in the log yet. `plan.usage`
    changes no item (no sync conflict) and not the plan's updated time; the cockpit's plan
    payload leaves it out. Read again when shown, at most every 10 s.
  - **Documents** (`D`): every document of the plan, newest change first, in three groups:
    **plan documents** (its documents folder's and the ones it lists, `listed`), **written
    elsewhere** (what agents wrote outside the code: kept, not plan documents), **only
    named** (a file of the project named in what was said, never made a plan document:
    a result left in a hand-in, a question or a coordinator's reply). Under each, who did
    what to it, as chips: `T3 wrote`, `T5 changed`, `T2 attached`, `T4 named it (hand-in)`,
    `named in question Q4`, `named in a coordinator reply`; a task's chip opens the task, a
    question's the question. Where that comes from: the harnesses' write records (a write
    into the documents folder or a listed document: `plan.doc_written`, who and for which
    task, no content; outside the code: `plan.file`), artifacts (`atf artifact T3 x.md`),
    and the paths named in hand-ins, notes, questions, answers and replies (by path, by
    its name in the folder, or by a file name only one document has). What an agent says
    only in its terminal is not in the plan: the skill asks agents to name a document's
    path in their message. A shared plan's documents also say how many versions. The
    filter matches at once names and paths, and who did what to them: task ids and titles,
    people, where one was named (`T3`, `bursar`, `hand-in`; the chips it matched marked);
    Enter searches their content (the Search, on
    Documents). One only named: **Make it a plan document** lists it (`list-doc`, as
    `atf plan update --doc`, added). A document not on this devpod: struck through.
  - **Search** (`/`, the fifth view): everything in the plan, full text, on a page of its
    own: a box, the sources with how many places each has (a click: that one only), the
    hits by source.
    - **Tasks:** first, at once (the plan is in the page): by id (`T3`: it and its parts,
      not T31), title, description, criteria, steps, who works on it or holds it, what it
      came to; the id and the title first. A row opens the task.
    - **Plan log:** every event (what was created, said, decided, asked and answered,
      handed in, done), by day, newest first: the event's words, its task, who wrote it.
    - **Documents:** its documents folder and the documents it lists in the project.
    - **Written files:** what its agents wrote outside the code (recorded by the harnesses,
      every version), under the path they wrote.
    - **Scratch:** its agents' temporary files.
    - **Run output:** what its builds, tests and commands printed, by task.
    A file matches when every term is in it (anywhere) or in its name; its lines with a word
    are shown (20 at most, with how many there are). An event matches when every term is in
    its words, its task or its writer. Any case; `"quotes"` for a phrase. `⏎` goes to the
    hits, `j k` through them; a hit opens on the right, a file at its line with the words
    marked, an event's task in the inspector. The hits shown stay while the next words are
    searched (no blank page between two keys); new words show every source again. A plan
    that changes does not search again on its own: the page says so, a click searches.
- **A shared plan** (docs/team-plans.md): its ⇄ chip in the index and the head (how many
  people, who shared it, its sync on hover, red while the sync fails: the cockpit's own).
  People are named as the cockpit names them (`atf.who`): `human` is the writer's person
  (Greg's answer is Greg's, not yours), another person's agent `w-t3 · greg`; a closed
  plan's people come with it (`atf.team`). What waits for you is yours alone, as in Needs
  you (another person's review is theirs). A task says who holds it (yours, Greg's,
  nobody's: open to take) where that differs from the part above it; two more filters, Mine
  and Nobody's (not held, not ended). Above the tasks, a **Team** section with what is open
  for the team: plan questions (for you, for someone, nobody's yet; who asked), conflicts
  (on which task, between whom), your tasks someone took over; yours first, with the accent
  edge. A row opens it as Needs you does (`atf.openNeed`: Answer, Take it, Drop, Settled,
  Seen). Nothing open: no section. The Timeline has the plan questions asked and answered
  (or dropped) and the conflicts. Muted in the cockpit (yours, this browser: `atf.muted`):
  🔕 on its row, and only what is addressed to you by name counts for you, as in Needs you.
- **Put away** on this devpod (docs/team-plans.md, Leaving, putting away, disk): with the
  closed plans, `put away` in place of its state, read-only as it was, nothing of it for
  you, no Ask the coordinator; Continue is in its details. A shared plan put away whose log
  is gone here (only its stub) is not listed. A plan you left is gone from the devpod.
- **The inspector** (right, its width dragged): the details docked in the workspace's
  column (`atf.inspector`), not sliding in: the plan picked, then the task under the cursor
  (`j k`, a click; in place of the one shown, no back step each), its row marked. Whatever
  the details open in this workspace (Needs you, the search) shows there. With less room
  than the index, 420px of plan and 380px of inspector, the details slide in as elsewhere.
- **Marks:** tasks and events newer than what you last read carry an accent edge; another
  plan picked or leaving counts as read. A change while you read is marked; the row you
  read stays at its place.

## How

- Its server part reads every plan in full (`GET index`: the rows, with what waits for you
  counted as in Needs you; `GET plan`: one plan, its tasks with notes, status changes and
  artifacts that are not runs; `GET usage`: what its model calls used, from its `plan.usage` events and this machine's calls not in the log yet (`src/usage.mjs`); `GET find`: the Search. ripgrep, when installed, lists the
  plan's folder and keeps the files that hold every word, and takes the log's lines that may
  match; what matches (phrases, every term) and where is found in Node, which reads the
  files itself without rg. Files over 4 MB and binary ones are left out (not the log); 200
  files and 500 events at most, all counted).
- `plan.mjs`: rows, outcomes, a part's stats, the state filter, the timeline, the lanes, the search,
  marks, the index's filter, sort and kept order; pure and tested.
- The frame: `atf.inspector(el)` docks the details in a workspace's column while it is
  shown (`drawer.js` `dock`); `atf.details()` / `atf.on('details')` say what they show;
  `atf.openTask` / `openPlan` take `{replace}`.
- **From the details:** a plan's details (a task's, a Needs-you item's) anywhere else offer
  "▦ In Plans": the plan picked here, the task at the cursor in the Overview (`"opens":
  ["plan"]`, `openPlan`); the details stay docked beside it, else close.
- Keys (in the workspace only): `j k` the cursor, `l h` unfold / fold, `e` all, `t`
  Overview / Timeline, `w` the Lanes, `D` the Documents, `$` the Usage (`u` its sort), `/` the Search, `i` filter the plans, `J K` plans, `p` open /
  closed / all.

## Later, if needed

- Dependencies drawn: what blocks what, the critical path.
- The search over every plan (the index's filter): which plan was that in?
- A potential cost improvement, to weigh against the usage of real plans: shorter coordinator
  sessions, ATF as their memory. A coordinator kept running all day (delegating, answering
  questions about the plan, replanning) carries a long conversation, and every call sends it
  again. Where the provider caches it for a short time only, a wake after a pause writes all of
  it again (the Usage view's "after a pause of 5+ min" shows what that costs); a fresh session
  from what ATF keeps (the brief, the latest checkpoint, the open items, the decisions relayed)
  would send far less. Questions about the plan could go to a short session that reads ATF,
  not to the day-long coordinator. What it needs: the coordinator records its decisions and
  replans as they happen and writes a checkpoint before it waits (else a fresh one lacks what
  only the chat held); atf-web suggests a fresh start, the human decides (`atf coordinate
  --fresh` exists). The caveats: it would be tuned to how one model and provider cache and
  bill (how long a cache lasts, what writing and reading it cost, how a harness compacts), and
  others chosen as coordinator work and bill differently: where caching is long or cheap, a
  resumed session may cost less than a fresh one. And a fresh coordinator is only as good as
  what ATF holds: thin checkpoints, a worse coordinator. Measured first, per model, before
  anything is built.
