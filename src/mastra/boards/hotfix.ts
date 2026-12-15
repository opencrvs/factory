import { workSeedWithTriage } from '@mastra/factory';
import type { StoredBoardInput } from '@mastra/factory';

import { versionLabel, type HotfixConfig } from '../hotfix/config.ts';

type StoredPhase = StoredBoardInput['phases'][number];

/** The key of the hotfix board. The GitHub rules, the tools and the intake routes use it. */
export const HOTFIX_BOARD_KEY = 'hotfix';

/** The phases of the hotfix board that the code uses. */
export const HOTFIX_PHASES = {
  intake: 'intake',
  check: 'check',
  build: 'execute',
  review: 'pr-review',
  forwardMerge: 'forward-merge',
  merging: 'merging',
  needsPerson: 'needs-person',
  release: 'release',
  done: 'done',
  canceled: 'canceled',
} as const;

const { intake, check, review, forwardMerge, merging, needsPerson, release, done, canceled } = HOTFIX_PHASES;

const NEVER_MERGE = 'Never merge a pull request: people review and merge every pull request (AI policy).';

/** The `runner.instructions` of each working phase. Factory takes at most 1,000 characters. */
export function hotfixInstructions(config: HotfixConfig): Record<'check' | 'planning' | 'execute' | 'pr-review' | 'forward-merge' | 'release', string> {
  const lines = config.supportedLines.join(', ');
  return {
    check: [
      'Each issue card on this board is a hotfix issue for opencrvs-core.',
      `A hotfix issue has one label ${versionLabel('<line>')} for the oldest supported line that needs the fix. The supported lines are ${lines}.`,
      'Load the opencrvs-hotfix-check skill and follow it.',
      NEVER_MERGE,
    ].join(' '),
    planning: [
      'This card is a hotfix. Load the opencrvs-hotfix skill first and follow it: plan the fix on the release line of the issue, not on the default branch.',
      'Call hotfix_check_issue to get the line, the base branch and the branch of the pull request.',
      NEVER_MERGE,
    ].join(' '),
    execute: [
      'This card is a hotfix. Load the opencrvs-hotfix skill first and follow it.',
      'Before the first commit, call hotfix_prepare_branch, which makes hotfix/<issue>-<line without dots> as a linked branch of the issue.',
      'Open the pull request from that branch into release/<line> with gh pr create, not with source_control_create_change_request, which opens it into the default branch.',
      'Add the CHANGELOG.md entry. For a security issue, follow the security rules of the skill.',
      NEVER_MERGE,
    ].join(' '),
    'pr-review': [
      'This pull request goes into a release line of opencrvs-core. Load the opencrvs-hotfix skill and check its rules too:',
      'the change is only the fix, the CHANGELOG.md entry is under the topmost section of the line, and a security fix does not describe the vulnerability.',
      'For a security fix, your review and your test report do not describe the vulnerability either: they are public.',
      NEVER_MERGE,
    ].join(' '),
    'forward-merge': ['The original pull request of this hotfix is merged. Load the opencrvs-hotfix-forward-merge skill and follow it.', NEVER_MERGE].join(' '),
    release: [
      'A person asked for a patch release of a supported line. The card title names the line, for example "Release 2.0.x".',
      'Load the opencrvs-hotfix-release skill and follow it.',
      NEVER_MERGE,
    ].join(' '),
  };
}

/**
 * The hotfix board. It has one card for each hotfix issue of opencrvs-core.
 * The pull requests of the issue attach to its card and get no card of their
 * own.
 *
 * - Check: the factory checks the version label of the issue, and rejects
 *   the issue to Canceled with a comment, or sends it to Planning.
 * - Planning, Building and Review: the fix on the line of the issue, as on
 *   the Main board, but into `release/<line>`. A person approves the plan.
 * - Forward merge: when a person merges the original pull request, the
 *   GitHub rules (hotfix/rules.ts) move the card here. The agent opens one
 *   forward-merge pull request to each newer line and to the final target.
 * - Waiting for merges: the card waits until people merge every pull request.
 *   Then the GitHub rules move it to Done. A pull request that a person closes
 *   without a merge sends the card to Needs a person.
 * - Release: a person adds a card "Release <line>" and moves it here. The
 *   agent tags and publishes the patch release and opens the release notes
 *   pull request in the documentation repository.
 *
 * The phases keep the keys of Factory's Work board (`planning`, `execute`,
 * `pr-review`), so that the bundled skills and the issue status worker find
 * them. Factory finds the pull request loop by what the phases declare: the
 * review phase is in the `review` context and grants `factory_review_source`,
 * and the build phase is the last other working phase that can move into it.
 * So no phase after Building may list `pr-review` in its moves.
 *
 * index.ts writes it into every project at each start, so edits in the
 * Factory UI are lost at the next start. Change the board here.
 */
export function hotfixBoard(config: HotfixConfig): StoredBoardInput {
  const instructions = hotfixInstructions(config);
  const seed = workSeedWithTriage();
  const phase = (key: string): StoredPhase => {
    const found = seed.phases.find(candidate => candidate.key === key);
    if (!found) throw new Error(`Factory's Work board has no phase "${key}".`);
    return found;
  };
  const toNeedsPerson = { key: needsPerson, label: 'A person decides how to go on', to: needsPerson };
  const planning = phase('planning');
  const execute = phase('execute');
  const pullRequestReview = phase('pr-review');

  return {
    key: HOTFIX_BOARD_KEY,
    name: 'Hotfix',
    description: `The hotfix issues of opencrvs-core for the supported lines ${config.supportedLines.join(', ')}, and their patch releases. People review and merge every pull request.`,
    phases: [
      {
        key: intake,
        name: 'Intake',
        description: `New hotfix issues, and the cards "Release <line>" that a person adds. Move an issue to Check, and a release card to Release.`,
        kind: 'resting',
        // forward-merge: the GitHub rules move the card there when the original pull request merges.
        nextPhases: [check, 'planning', release, forwardMerge, needsPerson, done, canceled],
      },
      {
        key: check,
        name: 'Check',
        description: `The factory checks that the issue has exactly one version label for a supported line (${config.supportedLines.map(versionLabel).join(', ')}).`,
        kind: 'working',
        runner: { skill: 'opencrvs-hotfix-check', context: 'triage', instructions: instructions.check },
        autoStart: true,
        nextPhases: ['planning', intake, canceled],
        outcomes: [
          { key: 'advance', label: 'A correct hotfix issue; plan the fix', to: 'planning' },
          { key: 'reject', label: 'Rejected; the comment on the issue tells why', to: canceled },
          { key: 'rest', label: 'A person decides how to go on', to: intake },
        ],
      },
      {
        ...planning,
        runner: { ...planning.runner, instructions: instructions.planning },
        nextPhases: ['execute', intake, forwardMerge, needsPerson, done, canceled],
        outcomes: [...(planning.outcomes ?? []), toNeedsPerson],
      },
      {
        ...execute,
        runner: { ...execute.runner, instructions: instructions.execute },
        // forward-merge: the GitHub rules move the card there when the original pull request merges.
        nextPhases: [review, 'planning', forwardMerge, needsPerson, done, canceled],
        outcomes: [...(execute.outcomes ?? []), toNeedsPerson],
      },
      {
        ...pullRequestReview,
        runner: { ...pullRequestReview.runner, instructions: instructions['pr-review'] },
        nextPhases: [intake, 'planning', 'execute', forwardMerge, needsPerson, done, canceled],
      },
      {
        key: forwardMerge,
        name: 'Forward merge',
        description: `The original pull request is merged. The factory cherry-picks its commit to each newer line and to ${config.finalTarget}, and opens one pull request for each.`,
        kind: 'working',
        // The same session as Planning and Building: it knows the fix, which helps to resolve conflicts.
        runner: { skill: 'opencrvs-hotfix-forward-merge', context: 'work', instructions: instructions['forward-merge'] },
        autoStart: true,
        nextPhases: [merging, needsPerson, done, canceled],
        outcomes: [
          { key: 'advance', label: 'Every forward-merge pull request is open', to: merging },
          { key: 'done', label: 'Every pull request is already merged', to: done },
          toNeedsPerson,
          { key: 'cancel', label: 'Canceled', to: canceled },
        ],
      },
      {
        key: merging,
        name: 'Waiting for merges',
        description: 'People review and merge the forward-merge pull requests. The card goes to Done when every pull request of the issue is merged, the one into the final target too.',
        kind: 'resting',
        nextPhases: [forwardMerge, needsPerson, done, canceled],
      },
      {
        key: needsPerson,
        name: 'Needs a person',
        description: 'A person closed a pull request without a merge, the factory skipped a target, a release stopped, or an agent cannot go on. A person decides what happens next.',
        kind: 'resting',
        nextPhases: [intake, check, 'planning', 'execute', review, forwardMerge, merging, release, done, canceled],
      },
      {
        key: release,
        name: 'Release',
        description: 'A person moves a card "Release <line>" here. The factory tags and publishes the patch release of the line and opens the release notes pull request in the documentation repository.',
        kind: 'working',
        runner: { skill: 'opencrvs-hotfix-release', context: 'release', instructions: instructions.release },
        nextPhases: [done, needsPerson, intake, canceled],
        outcomes: [
          { key: 'released', label: 'Released', to: done },
          { key: 'stopped', label: 'The release stopped; the card tells why', to: needsPerson },
          { key: 'rest', label: 'Not a release card', to: intake },
        ],
      },
      // The first terminal phase is where a merge sends the card, the second where a closed pull request card goes.
      phase(done),
      // Check: after a person corrects the labels of a rejected issue, they move the card to Check again.
      { ...phase(canceled), description: 'Canceled, or rejected by Check. The comment on the issue tells why.', nextPhases: [...(phase(canceled).nextPhases ?? []), check] },
    ],
  };
}
