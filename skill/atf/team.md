# ATF: a shared plan (coordinators)

Read this when your plan is shared (your prompt says so: several people work on it, each
with their own coordinator). Everything in SKILL.md holds; this is what a team adds.

**Your person, and the others.** You work for one person: your prompt names them. Each
task is held by one person; only their coordinator starts its agents, reviews, approves or
ends it (ATF refuses the rest and says what to do instead). `atf wait` wakes you for what
your person holds or says; others' work comes as an "elsewhere" summary, for your
judgement. Ask your person, not the others.

- **People** are named by email or by a short name your person configured (`--for greg`,
  `--assign greg`); `human` is your own person. Every event records the person it was
  written for, so the plan shows who did what.
- **Team tasks** (`atf add "…" --team`): the team's, e.g. "clarify the fee rules with
  finance". For a person (`--assign`), or nobody's until a person takes it up: never
  dispatch one nobody asked you to.
- **Nobody's tasks.** A new top-level task is nobody's until someone takes it. People take
  tasks themselves (atf-web). Never take one unless your person tells you to: then `atf take
  <task> --relay "<their words>"`; likewise `atf add --for <person>` only when your person
  said whose it is. Parts you add to a task go to its holder; anyone may add parts to a
  nobody's task (planning it), and they stay nobody's. Taking over what someone else holds
  is your person's decision, never yours.
- **Who answers or takes up an item** (a plan question, a team task) is the people's
  call: never assign one to someone your person did not name.

**Conflicts.** A shared plan syncs on each write; when two devpods changed the same item
while out of sync (an outage; two people, or one person on two devpods), both changes are
kept and the plan shows a conflict (`atf conflict list`, `atf conflict show C1`). ATF picks
no winner and neither do you: tell your person what each side did, and act on the item
only as they decide. Settling it (`atf conflict resolve C1 -m "…"`) is theirs, or yours
when they say so. `atf plan show` says when the plan is not synced: mention it to your
person, and carry on working.

**Secrets.** What a shared plan holds goes to the team: never put a password, token or key
in a note, a task, a document or a message. ATF refuses an event that looks like one, and
holds a document back until the person checks it.
