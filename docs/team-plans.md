# Team plans: one feature, several people

Status: idea, discussed 2026-12-06. Nothing built yet. The model below is agreed; the
technical questions at the end are open.

Today a plan belongs to one person: their coordinator, their devpod, their cockpit. This
note is about sharing one plan for a feature among the 3–5 people of a team, from the
first stakeholder request to the last line of code. Programs across several teams and
systems are out of scope.

## What makes ATF work, and must stay

- **The coordinator knows everything about the feature**, including the ongoing work, and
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
2. **Feature-level tasks and questions.** Besides the task-level ones (part of someone's
   work, as today), a plan has tasks and questions that belong to the team: unassigned
   ("someone needs to clarify the fee rules") until somebody takes them up, or for a named
   person. Everything is visible to everyone at both levels.
3. **Links between items.** "Raised by T7", "answers the question in T7", "replaces T3".
   Promotion needs no command of its own: a coordinator turns a task-level question or
   task into a feature-level item and links it to where it came from, when its person
   asks for it or agrees to its suggestion. Links let anyone follow a thread later (the
   fee rule was clarified because of Tom's cancellation task). They are useful in solo
   plans too.
4. **One shared plan.** Stored so that everyone's ATF reads and writes the same plan.
   Coordinators run on their person's devpod, as today.

What stays as today: tasks (agents' and people's own), questions, documents, checkpoints,
reviews; a coordinator restarts from the plan alone (`plan show`, `status`, the
checkpoint), which is also how it gets on top of everybody else's work. A solo plan is a
team plan with one person.

### Example: a question promoted

Tom's agent, implementing cancellations, asks: does a partial cancellation refund the
fees? Tom's coordinator suggests making it a feature-level question; Tom agrees. Greg sees
it, clarifies it with the stakeholders, and answers it days later. Tom's coordinator
learns of the answer (it knows the whole plan) and the task continues. The answer is
feature-level knowledge: Lea's coordinator, working on refunds, can use it without anyone
telling her. The question stays linked to Tom's task.

## Considered and dropped

- **Locks** on the plan or on tasks: protect against concurrent writes, which is not the
  problem; most of what happens is adding (notes, answers, findings).
- **Several coordinators deciding on the plan with rules about who may reshape what**, or
  version checks before a decision lands: people overlapping are handled by people talking.
- **Roles that decide** (requirements by the business analyst, design by the tech lead),
  routing questions by role, lazy-consensus defaults: what large organisations do; not what
  makes teams efficient.
- **One central coordinator hosted in a cluster**, which everyone talks to: needs access
  tokens to many company systems; the coordinator stays on devpods for now.
- **Subplans or "attempts" as a separate concept**: a subplan is a task; feature-level
  items and links cover the rest.
- **Watching other people's agents**: each person is responsible for their own coordinator
  and agents. If Tom is off sick, his coordinator is off too.

## Open (technical)

- **People:** identities instead of the one `human`; which person is which actor;
  coordinator names unique per person (today all are `hannibal`).
- **The cockpit with several people:** what is mine (my tasks, my agents' questions and
  permission requests) and what is the team's (feature-level items, unassigned work); how
  prominent feature-level items are.
- **Coordinators kept current on the whole plan while they work**, including other
  people's tasks and the feature level (today `atf wait` reports its own plan's events).
- **Sharing the plan between devpods:** a Postgres (Azure) and a service on a Kubernetes
  cluster other than the devpods' are available. Plans are event logs, which suits
  syncing; event numbers come from a local lock today and would need to work with several
  writers. What stays local: live command output, terminals, sessions, change snapshots,
  permission requests.
- **Documents:** shared with the plan, versioned; how they relate to the code repo.
- **Moving a solo plan to the team.**
