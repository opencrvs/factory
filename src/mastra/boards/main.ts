import { workSeedWithTriage } from '@mastra/factory';
import type { StoredBoardInput } from '@mastra/factory';

type StoredPhase = StoredBoardInput['phases'][number];
type Rule = NonNullable<StoredPhase['autoStartWhen']>;

/**
 * The `source:` labels of the automated inputs. An issue from an input has
 * one of them. Add the label of each new input here.
 */
export const AUTOMATED_SOURCE_LABELS = ['source:flaky-e2e'];

/** The label that the input gate adds to send a waiting card to Triage (see input-gate.ts). */
export const START_LABEL = 'factory:start';

/** The resting phase for a card that an agent cannot take further. */
export const NEEDS_PERSON_PHASE = 'needs-person';

/**
 * A card from an automated input: it has a `source:` label, and the Factory
 * GitHub App filed its issue. The author check stops a person from sending a
 * card down the automated path by adding a label. Factory does not trust the
 * app as an author, so the rule cannot use `item.trusted`.
 */
export function automatedCardRule(appLogin: string): Rule {
  return {
    operator: 'AND',
    conditions: [
      { field: 'item.labels', operator: 'in', value: AUTOMATED_SOURCE_LABELS },
      { field: 'item.author', operator: 'equals', value: appLogin },
    ],
  };
}

/** The issue author of the Factory GitHub App, for example `opencrvs-factory[bot]`. */
export function appLogin(appSlug: string): string {
  return `${appSlug}[bot]`;
}

const AUTOMATED = (login: string) => `An automated card has a source: label and its issue author is ${login}.`;

const LEARNING_RULE =
  'Learning rule: before you report the outcome, ask: did a missing, wrong or hard-to-find fact cost time or lead you the wrong way? If yes, the next run must not lose that time.';

const LESSON_IN_HANDOFF =
  'Write each such fact, its cost and the most specific context file for it (AGENTS.md, CONTEXT.md, docs/coding-standards/, docs/adr/ or .claude/skills/) under "What the factory learned" in your handoff. Planning makes each one a step of the plan.';

/** The `runner.instructions` of each phase. Factory takes at most 1,000 characters. */
export function mainInstructions(login: string): Record<'triage' | 'root-cause' | 'planning' | 'execute' | 'pr-review', string> {
  return {
    triage: [AUTOMATED(login), LEARNING_RULE, LESSON_IN_HANDOFF].join(' '),
    'root-cause': [AUTOMATED(login), LEARNING_RULE, LESSON_IN_HANDOFF].join(' '),
    planning: [
      AUTOMATED(login),
      'For an automated card, the plan approves itself: after submit_plan, post the plan as a comment on the issue, so that people can read it later. If the card needs a decision that only a person can make, report the outcome needs-person.',
      'Build on the Triage and Root cause handoffs on the issue, and on their failing test.',
      `${LEARNING_RULE} Add each fact from those handoffs and from this stage as a plan step: one commit that changes the most specific context file. Add only checked facts, keep them short, and fix or remove a wrong fact.`,
    ].join(' '),
    execute: [
      `${LEARNING_RULE} If yes, change the most specific context file (AGENTS.md, CONTEXT.md, docs/coding-standards/, docs/adr/ or .claude/skills/) in the same PR, as its own commit.`,
      'Add only facts that you checked, keep them short, and fix or remove a wrong fact instead of adding a second version.',
      'The PR description has a section "What the factory learned" with each fact, what it cost and the file. Write "Nothing" when nothing changed.',
      'In opencrvs/opencrvs-core, load the opencrvs-pr-description skill and write the PR description with it, instead of the pr skill. Collect the "before" half of the proof before the first edit.',
    ].join(' '),
    'pr-review': [
      AUTOMATED(login),
      'When this review requests changes, count the earlier reviews of this PR by Factory that requested changes. From the second one, report the outcome needs-person instead of sending the card back to Building.',
      'For a PR in opencrvs/opencrvs-core, load the opencrvs-review-checklist skill after the review and do its checks. A fail in it is a review that requests changes.',
      `${LEARNING_RULE} If yes, say so in the review, with the fact and the file.`,
    ].join(' '),
  };
}

/**
 * The Main board. It takes all the issues of the factory. Its key stays
 * `work`, so that the cards, the intake routes and the code rules of
 * Factory's Work board keep working. It is Factory's Work board with Triage,
 * plus:
 * - Root cause, between Triage and Planning,
 * - Needs a person, a resting phase for cards that an agent cannot take further,
 * - automatic starts and plan approval for automated cards only,
 * - the stage instructions, with the learning rule.
 *
 * index.ts writes it into every project at each start, so edits to the Main
 * board in the Factory UI are lost at the next start. Change the board here.
 */
export function mainBoard(login: string): StoredBoardInput {
  const automated = automatedCardRule(login);
  const instructions = mainInstructions(login);
  const seed = workSeedWithTriage();
  const phase = (key: string): StoredPhase => {
    const found = seed.phases.find(candidate => candidate.key === key);
    if (!found) throw new Error(`Factory's Work board has no phase "${key}".`);
    return found;
  };
  const withNext = (base: StoredPhase, ...added: string[]): string[] => [...new Set([...(base.nextPhases ?? []), ...added])];
  const needsPerson = { key: NEEDS_PERSON_PHASE, label: 'Needs a person', to: NEEDS_PERSON_PHASE };

  const intake = phase('intake');
  const triage = phase('triage');
  const planning = phase('planning');
  const execute = phase('execute');
  const review = phase('pr-review');

  return {
    key: 'work',
    name: 'Main',
    phases: [
      { ...intake, nextPhases: withNext(intake, 'root-cause') },
      {
        ...triage,
        runner: { ...triage.runner, skill: 'opencrvs-triage', context: 'triage', instructions: instructions.triage },
        autoStart: true,
        autoStartWhen: automated,
        nextPhases: withNext(triage, 'root-cause', NEEDS_PERSON_PHASE),
        outcomes: [
          { key: 'advance', label: 'Triaged; find the root cause', to: 'root-cause' },
          { key: 'rest', label: 'A person confirms the Priority', to: 'intake' },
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
        autoStartWhen: automated,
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
        autoStartWhen: automated,
        // A person still approves every plan of a card that is not automated.
        exitTool: { id: 'submit_plan', autoApprove: true, autoApproveWhen: automated },
        nextPhases: withNext(planning, 'root-cause', NEEDS_PERSON_PHASE),
        outcomes: [...(planning.outcomes ?? []), needsPerson],
      },
      {
        ...execute,
        runner: { ...execute.runner, instructions: instructions.execute },
        nextPhases: withNext(execute, NEEDS_PERSON_PHASE),
        outcomes: [...(execute.outcomes ?? []), needsPerson],
      },
      {
        ...review,
        runner: { ...review.runner, instructions: instructions['pr-review'] },
        autoStart: true,
        autoStartWhen: automated,
        nextPhases: withNext(review, NEEDS_PERSON_PHASE),
      },
      {
        key: NEEDS_PERSON_PHASE,
        name: 'Needs a person',
        description: 'An agent could not reproduce the problem, or the review failed the pull request twice. A person decides what happens next.',
        kind: 'resting',
        nextPhases: ['intake', 'triage', 'root-cause', 'planning', 'execute', 'pr-review', 'done', 'canceled'],
      },
      phase('done'),
      phase('canceled'),
    ],
  };
}
