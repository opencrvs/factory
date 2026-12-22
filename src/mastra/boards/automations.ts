import { workSeedWithTriage } from '@mastra/factory';
import type { StoredBoardInput } from '@mastra/factory';

import { isTrivyIssue } from '../trivy/issues.ts';

type StoredPhase = StoredBoardInput['phases'][number];

/** The key of the Automations board. The intake routes and the input gate use it. */
export const AUTOMATIONS_BOARD_KEY = 'automations';

/** The label that the input gate adds to send a waiting card to Triage (see input-gate.ts). */
export const START_LABEL = 'factory:start';

/** The resting phase for a card that an agent cannot take further. */
export const NEEDS_PERSON_PHASE = 'needs-person';

/** The issue author of the Factory GitHub App, for example `opencrvs-factory[bot]`. */
export function appLogin(appSlug: string): string {
  return `${appSlug}[bot]`;
}

/**
 * An issue from an automated input: the Factory GitHub App filed it. The
 * automated inputs are the only code that files issues as the app, through
 * fileFinding. Factory does not trust the app as an author, so this cannot use
 * the trust of the author. The issues of the Trivy scan are automated too, but
 * a workflow of opencrvs/security files them (see trivy/issues.ts).
 */
export function isAutomatedWorkItem(workItem: { author: string | null; url: string | null; labels: readonly string[] }, login: string): boolean {
  return workItem.author === login || isTrivyIssue(workItem);
}

const LEARNING_RULE =
  'Learning rule: before you report the outcome, ask: did a missing, wrong or hard-to-find fact cost time or lead you the wrong way? If yes, the next run must not lose that time.';

const LESSON_IN_HANDOFF =
  'Write each such fact, its cost and the most specific context file for it (AGENTS.md, CONTEXT.md, docs/coding-standards/, docs/adr/ or .claude/skills/) under "What the factory learned" in your handoff. Planning makes each one a step of the plan.';

const TRIVY_RULE = 'For an issue with the label trivy, first load the opencrvs-trivy skill. Its rules win.';

/** The `runner.instructions` of each phase. Factory takes at most 1,000 characters. */
export function automationsInstructions(): Record<'triage' | 'root-cause' | 'planning' | 'execute' | 'pr-review', string> {
  return {
    triage: ['Each card on this board is an issue that an automated input filed.', TRIVY_RULE, LEARNING_RULE, LESSON_IN_HANDOFF].join(' '),
    'root-cause': [TRIVY_RULE, LEARNING_RULE, LESSON_IN_HANDOFF].join(' '),
    planning: [
      TRIVY_RULE,
      'The plan approves itself: after submit_plan, post the plan as a comment on the issue, so that people can read it later. If the card needs a decision that only a person can make, report the outcome needs-person.',
      'Build on the Triage and Root cause handoffs on the issue, and on their failing test.',
      `${LEARNING_RULE} Add each fact from those handoffs and from this stage as a plan step: one commit that changes the most specific context file. Add only checked facts, keep them short, and fix or remove a wrong fact.`,
    ].join(' '),
    execute: [
      TRIVY_RULE,
      `${LEARNING_RULE} If yes, change the most specific context file (AGENTS.md, CONTEXT.md, docs/coding-standards/, docs/adr/ or .claude/skills/) in the same PR, as its own commit.`,
      'Add only facts that you checked, keep them short, and fix or remove a wrong fact instead of adding a second version.',
      'The PR description has a section "What the factory learned" with each fact, what it cost and the file. Write "Nothing" when nothing changed.',
      'In opencrvs/opencrvs-core, load the opencrvs-pr-description skill and write the PR description with it, instead of the pr skill. Collect the "before" half of the proof before the first edit.',
    ].join(' '),
    'pr-review': [
      TRIVY_RULE,
      'When this review requests changes, count the earlier reviews of this PR by Factory that requested changes. From the second one, report the outcome needs-person instead of sending the card back to Building.',
      'For a PR in opencrvs/opencrvs-core, load the opencrvs-review-checklist skill after the review and do its checks. A fail in it is a review that requests changes.',
      `${LEARNING_RULE} If yes, say so in the review, with the fact and the file.`,
    ].join(' '),
  };
}

/**
 * The Automations board. Only the issues of the automated inputs reach it,
 * through the intake routes. Each working stage starts on its own, and
 * Planning approves its own plan, so a card goes from Triage to an open pull
 * request with no approval from a person. A person merges the pull request,
 * and can stop or move a card at any time.
 *
 * The phases keep the keys of Factory's Work board (`execute`, `pr-review`),
 * so that the issue status worker and the bundled skills find them. Factory
 * finds the pull request loop on any board by what its phases declare: the
 * review phase is in the `review` context and grants `factory_review_source`.
 *
 * index.ts writes it into every project at each start, so edits in the
 * Factory UI are lost at the next start. Change the board here.
 */
export function automationsBoard(): StoredBoardInput {
  const instructions = automationsInstructions();
  const seed = workSeedWithTriage();
  const phase = (key: string): StoredPhase => {
    const found = seed.phases.find(candidate => candidate.key === key);
    if (!found) throw new Error(`Factory's Work board has no phase "${key}".`);
    return found;
  };
  const needsPerson = { key: NEEDS_PERSON_PHASE, label: 'Needs a person', to: NEEDS_PERSON_PHASE };
  const triage = phase('triage');
  const planning = phase('planning');
  const execute = phase('execute');
  const review = phase('pr-review');

  return {
    key: AUTOMATIONS_BOARD_KEY,
    name: 'Automations',
    description: 'The issues that the automated inputs of the factory file, such as flaky E2E tests, and the issues of the Trivy scan. They go to an open pull request with no approval from a person.',
    phases: [
      { key: 'intake', name: 'Intake', kind: 'resting', nextPhases: ['triage', 'root-cause', 'planning', 'pr-review', 'done', 'canceled'] },
      {
        key: 'triage',
        name: 'Triage',
        kind: 'working',
        runner: { ...triage.runner, skill: 'opencrvs-triage', context: 'triage', instructions: instructions.triage },
        autoStart: true,
        nextPhases: ['root-cause', 'intake', 'planning', NEEDS_PERSON_PHASE, 'done', 'canceled'],
        outcomes: [
          { key: 'advance', label: 'Triaged; find the root cause', to: 'root-cause' },
          { key: 'rest', label: 'A person decides how to go on', to: 'intake' },
          needsPerson,
          { key: 'done', label: 'Already fixed', to: 'done' },
          { key: 'cancel', label: 'Duplicate or not a problem', to: 'canceled' },
        ],
      },
      {
        key: 'root-cause',
        name: 'Root cause',
        kind: 'working',
        // The same session as Planning and Building, so that they keep the checkout and the failing test.
        runner: { skill: 'opencrvs-root-cause', context: 'work', instructions: instructions['root-cause'] },
        autoStart: true,
        nextPhases: ['planning', NEEDS_PERSON_PHASE, 'intake', 'done', 'canceled'],
        outcomes: [
          { key: 'advance', label: 'Root cause found', to: 'planning' },
          { key: NEEDS_PERSON_PHASE, label: 'Cannot reproduce the problem', to: NEEDS_PERSON_PHASE },
          { key: 'rest', label: 'A person decides how to go on', to: 'intake' },
          { key: 'done', label: 'Already fixed', to: 'done' },
          { key: 'cancel', label: 'Not a problem', to: 'canceled' },
        ],
      },
      {
        ...planning,
        runner: { ...planning.runner, instructions: instructions.planning },
        autoStart: true,
        exitTool: { id: 'submit_plan', autoApprove: true },
        nextPhases: ['execute', 'root-cause', 'intake', NEEDS_PERSON_PHASE, 'done', 'canceled'],
        outcomes: [...(planning.outcomes ?? []), needsPerson],
      },
      {
        ...execute,
        runner: { ...execute.runner, instructions: instructions.execute },
        autoStart: true,
        nextPhases: ['pr-review', 'planning', NEEDS_PERSON_PHASE, 'done', 'canceled'],
        outcomes: [...(execute.outcomes ?? []), needsPerson],
      },
      {
        ...review,
        runner: { ...review.runner, instructions: instructions['pr-review'] },
        autoStart: true,
        nextPhases: ['intake', 'planning', 'execute', NEEDS_PERSON_PHASE, 'done', 'canceled'],
      },
      {
        key: NEEDS_PERSON_PHASE,
        name: 'Needs a person',
        description: 'An agent could not reproduce the problem, or the review failed the pull request twice. A person decides what happens next.',
        kind: 'resting',
        nextPhases: ['intake', 'triage', 'root-cause', 'planning', 'execute', 'pr-review', 'done', 'canceled'],
      },
      // The first terminal phase is where a merge sends the card, the second where a closed pull request card goes.
      phase('done'),
      phase('canceled'),
    ],
  };
}
