import type { StoredBoardInput } from '@mastra/factory';

import { repositoryName } from '../hotfix/config.ts';
import type { ReleaseConfig } from '../release/config.ts';

/** The key of the release board. The tools and the intake routes use it. */
export const RELEASE_BOARD_KEY = 'release';

/**
 * The phases of the release board. The keys of Intake (`backlog`) and of the
 * other phases that the Factory UI made stay the same, because a card or an
 * intake route can use them.
 */
export const RELEASE_PHASES = {
  intake: 'backlog',
  prepare: 'prepare',
  releasePullRequest: 'release-pr',
  waitingForReview: 'waiting-for-review',
  waitingForGo: 'waiting-for-go',
  release: 'release',
  verify: 'verify',
  followUp: 'follow-up',
  needsPerson: 'needs-person',
  done: 'done',
  canceled: 'canceled',
} as const;

const { intake, prepare, releasePullRequest, waitingForReview, waitingForGo, release, verify, followUp, needsPerson, done, canceled } = RELEASE_PHASES;

const NEVER_MERGE = 'Never merge a pull request: people review and merge every pull request (AI policy).';

/** The `runner.instructions` of each working phase. Factory takes at most 1,000 characters. */
export function releaseInstructions(config: ReleaseConfig): Record<'prepare' | 'release-pr' | 'release' | 'verify', string> {
  const core = repositoryName(config.repository);
  return {
    prepare: [
      `A person asked for a release of ${core}. The issue title names the version, for example "Release 2.1.5". Its tickets are the issues of the milestone of the same version.`,
      'Load the opencrvs-release-prepare skill and follow it.',
      'Change nothing in any repository, project, milestone or package registry.',
      NEVER_MERGE,
    ].join(' '),
    'release-pr': [
      'Prepare found the release ready. People review the changelog and the changes of the release in the release pull request before the go.',
      'Load the opencrvs-release-pull-request skill and follow it: write a changelog entry for each done ticket that has none, make the commit with release_pull_request, and open the pull request with the command that it returns.',
      'Change the repository only with release_pull_request and that one gh pr create command. Never write a Security entry, and never change an entry of people.',
      NEVER_MERGE,
    ].join(' '),
    release: [
      'A person moved the card to Release: that is the go for the release.',
      'Load the opencrvs-release skill and follow it: publish the toolkit, then release the version with release_publish, which also closes the tickets and the milestone.',
      'Never approve the npm-publish environment and never publish a security advisory: people do that.',
      NEVER_MERGE,
    ].join(' '),
    verify: [
      'The release of the card is tagged and published.',
      'Load the opencrvs-release-verify skill and follow it. Change nothing; only report.',
      'Never post to Slack: put the draft of the announcement in your report for a person to post.',
      NEVER_MERGE,
    ].join(' '),
  };
}

/**
 * The release board. It has one card for each release issue "Release X.Y.Z"
 * of opencrvs-core. The tickets of the release are the issues of the
 * milestone X.Y.Z. They stay on their own boards.
 *
 * - Prepare: the factory checks the kind of the release, the branch, the
 *   Status of each ticket on the IET and Core projects, the changelog, CI and
 *   the toolkit, and reports whether the release is ready. It changes nothing.
 * - Release pull request: the factory writes a changelog entry for each done
 *   ticket that has none, and opens the release pull request from
 *   release-pr/X.Y.Z into release/X.Y.x. When no entry is missing, the pull
 *   request has one empty commit: there is always a pull request to review.
 * - Waiting for review: people review the changelog and the changes of the
 *   release in the pull request, and merge it. The merge moves the card to
 *   Waiting for go (release/rules.ts).
 * - Waiting for go: a person reads the report. The move to Release is the go.
 * - Release: the factory starts the toolkit publish, a person approves
 *   npm-publish, and the workflow pins countryconfig-template on the branch.
 *   Then the factory tags the head of release/X.Y.x in opencrvs/infrastructure
 *   and in opencrvs-core, publishes both releases (core with its changelog
 *   section as its notes), closes each ticket of the milestone and the
 *   milestone, and opens the release notes pull request. The toolkit publish
 *   and the tags stop when the branch changed after the release pull request,
 *   except for the pin of the toolkit, when a chart, an image tag of the
 *   charts or a Tiltfile default does not have the version, or when the
 *   release of infrastructure is not ready.
 * - Verify: the factory checks the workflows of the tag, the published
 *   packages and the release of infrastructure, and drafts the announcement.
 *   It changes nothing.
 * - Follow-up: people merge the release notes pull request, publish the
 *   security advisories, post the announcement and close the release issue.
 *
 * All agent phases share one session (the context `release`), so Release
 * knows what Prepare found. The board has no pull request loop: no phase
 * reviews a pull request in the `review` context.
 *
 * index.ts writes it into every project at each start, so edits in the
 * Factory UI are lost at the next start. Change the board here.
 */
export function releaseBoard(config: ReleaseConfig): StoredBoardInput {
  const instructions = releaseInstructions(config);
  const core = repositoryName(config.repository);
  const projects = config.projects.map(project => project.name).join(' and ');
  return {
    key: RELEASE_BOARD_KEY,
    name: 'Release',
    description: [
      `Patch and minor releases of ${core}. Open an issue "Release X.Y.Z" with the label release. Its tickets are the issues of the milestone X.Y.Z.`,
      'The factory checks the tickets, opens the release pull request with the missing changelog entries, publishes the toolkit, tags and publishes the release, closes the tickets and the milestone, and verifies the release.',
      'People review and merge the release pull request, give the go, approve npm-publish, merge every pull request and publish every security advisory.',
    ].join(' '),
    phases: [
      {
        key: intake,
        name: 'Intake',
        description: 'New release issues. Move the card to Prepare.',
        kind: 'resting',
        nextPhases: [prepare, needsPerson, canceled],
      },
      {
        key: prepare,
        name: 'Prepare',
        description: `The factory checks the version, the branch and its version files, the Status of each ticket of the milestone on the ${projects} projects, the changelog, the release of opencrvs/infrastructure, CI and the toolkit. It changes nothing.`,
        kind: 'working',
        runner: { skill: 'opencrvs-release-prepare', context: 'release', instructions: instructions.prepare },
        autoStart: true,
        nextPhases: [intake, releasePullRequest, needsPerson, canceled],
        outcomes: [
          { key: 'ready', label: 'Every check passed; the factory opens the release pull request', to: releasePullRequest },
          { key: 'blocked', label: 'A ticket, the changelog, a version file, infrastructure, CI or the toolkit is not ready', to: needsPerson },
          { key: 'rest', label: 'The issue is not a correct release issue', to: intake },
        ],
      },
      {
        key: releasePullRequest,
        name: 'Release pull request',
        description:
          'The factory writes a changelog entry for each done ticket that has none, and opens the release pull request from release-pr/X.Y.Z into release/X.Y.x. With no missing entry, the pull request has one empty commit.',
        kind: 'working',
        runner: { skill: 'opencrvs-release-pull-request', context: 'release', instructions: instructions['release-pr'] },
        autoStart: true,
        nextPhases: [waitingForReview, waitingForGo, needsPerson, intake, canceled],
        outcomes: [
          { key: 'opened', label: 'The release pull request is open for review', to: waitingForReview },
          { key: 'reviewed', label: 'People merged the release pull request, and the branch did not change after it', to: waitingForGo },
          { key: 'blocked', label: 'The release pull request could not be made; the card tells why', to: needsPerson },
        ],
      },
      {
        key: waitingForReview,
        name: 'Waiting for review',
        description:
          'People review the changelog and the changes of the release in the release pull request, and merge it. The merge moves the card to Waiting for go. If it does not move, move it by hand. A pull request closed without a merge moves the card to Needs a person.',
        kind: 'resting',
        nextPhases: [releasePullRequest, waitingForGo, prepare, needsPerson, canceled],
      },
      {
        key: waitingForGo,
        name: 'Waiting for go',
        description:
          'People merged the release pull request. To give the go, move the card to Release: the factory publishes the toolkit and the release, which cannot be undone. To check again, move it back to Prepare.',
        kind: 'resting',
        nextPhases: [prepare, releasePullRequest, release, needsPerson, canceled],
      },
      {
        key: release,
        name: 'Release',
        description:
          'The factory publishes the toolkit (a person approves npm-publish), tags vX.Y.Z on the head of release/X.Y.x in opencrvs/infrastructure and opencrvs-core, publishes both releases, closes the tickets and the milestone, and opens the release notes pull request.',
        kind: 'working',
        runner: { skill: 'opencrvs-release', context: 'release', instructions: instructions.release },
        autoStart: true,
        nextPhases: [verify, needsPerson, intake, canceled],
        outcomes: [
          { key: 'released', label: 'vX.Y.Z is tagged and published, and the milestone is closed', to: verify },
          { key: 'stopped', label: 'The release stopped; the card tells why', to: needsPerson },
          { key: 'rest', label: 'Not a correct release card', to: intake },
        ],
      },
      {
        key: verify,
        name: 'Verify',
        description: 'The factory checks the workflows of the tag, the images, the npm packages and their dist-tag, the release notes, the release of opencrvs/infrastructure and the next patch, and drafts the announcement. It changes nothing.',
        kind: 'working',
        runner: { skill: 'opencrvs-release-verify', context: 'release', instructions: instructions.verify },
        autoStart: true,
        nextPhases: [followUp, needsPerson],
        outcomes: [
          { key: 'verified', label: 'Every check passed; the draft of the announcement is in the report', to: followUp },
          { key: 'failed', label: 'A check did not pass; the report tells which', to: needsPerson },
        ],
      },
      {
        key: followUp,
        name: 'Follow-up',
        description:
          'People merge the release notes pull request, publish the security advisories of the release, post the announcement in #opencrvs-product-management, and close the release issue.',
        kind: 'resting',
        nextPhases: [needsPerson, done],
      },
      {
        key: needsPerson,
        name: 'Needs a person',
        description: 'An agent stopped or found a problem. Read its report, fix the cause, and move the card back to the phase that must run again.',
        kind: 'resting',
        nextPhases: [intake, prepare, releasePullRequest, waitingForReview, waitingForGo, release, verify, followUp, done, canceled],
      },
      { key: done, name: 'Done', description: 'Released and followed up.', kind: 'terminal' },
      { key: canceled, name: 'Canceled', description: 'Not released.', kind: 'terminal' },
    ],
  };
}
