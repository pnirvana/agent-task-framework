// How a new plan starts on the New plan page's default route ("Start by shaping it"): the
// plan is made at once, with a first task to shape it with the human: the requirements,
// a design, the implementation plan. Its coordinator does that task itself, asking through
// ATF, so the questions reach the human in atf-web (needs you, notifications) from the
// first minute. What the task says is here, not in the atf skill: a start of the New plan
// page, not a rule for every plan.

/** The first task of a plan that starts by being shaped. `coordinator`: its actor name. */
export function shapeTask(coordinator) {
  return {
    title: 'Shape the plan: requirements, design, implementation plan',
    steps: ['Requirements: what it must do, for whom, what is out of scope', 'Design: how it works, the main decisions and why', 'Implementation plan: the tasks, their order and dependencies, how each is checked'],
    desc: [
      'Shape this plan with the human before anything is built. You, the coordinator, do this task yourself, with the human: start no agent for it (research or a prototype for a question may go to agents as tasks of their own).',
      '',
      `1. \`atf start T1\` (it is assigned to you, ${coordinator}). Read what the plan says about itself (\`atf plan show\`) and look at what is there (the folder, the repositories it names).`,
      '2. Ask your questions **through ATF**, so they reach the human wherever they are: `atf block T1 --for human -m "<question>" --recommend "<your view>"`, a few at a time, the most important first. Their answer wakes you. What they say in your chat counts too (record it with `--relay`).',
      '3. Write down what is agreed as you go, in the plan\'s documents: `docs/requirements.md`, `docs/design.md`, `docs/implementation-plan.md` (list them with `atf plan update --doc <path>`), and check the steps off (`atf step T1 <n> done`).',
      '4. Add the implementation tasks (`atf add … --dep T1`), with acceptance criteria.',
      '5. When the plan is complete, send T1 to the human for review: `atf review T1 -m "<what the plan now covers, what is still open>" --by human`. After their approval, start the implementation.',
    ].join('\n'),
  };
}
