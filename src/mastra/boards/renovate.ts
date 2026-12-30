import type { StoredBoardInput } from '@mastra/factory';

/** The key of the Renovate board. The intake routes and the tools use it. */
export const RENOVATE_BOARD_KEY = 'renovate';

/**
 * The Renovate board (opencrvs-core#14508). It takes the security pull
 * requests of Renovate. In Prescreen, an agent only gives a verdict. A worker
 * then closes the pull request or asks a person to merge it, so the text of an
 * advisory cannot make the agent do it.
 */
export function renovateBoard(): StoredBoardInput {
  return {
    key: RENOVATE_BOARD_KEY,
    name: 'Renovate',
    description: 'The security pull requests of Renovate. An agent gives a verdict. Code closes the pull request, or asks a person to merge it.',
    phases: [
      {
        key: 'intake',
        name: 'Intake',
        description: 'The pull request waits here until its checks are complete.',
        kind: 'resting',
        nextPhases: ['prescreen', 'needs-person', 'done', 'canceled'],
      },
      {
        key: 'prescreen',
        name: 'Prescreen',
        kind: 'working',
        runner: { skill: 'opencrvs-renovate-prescreen', context: 'triage' },
        autoStart: true,
        // A person can move the card back to Intake. The agent cannot, so Intake is not an outcome.
        nextPhases: ['merge-now', 'merge-later', 'close', 'needs-person', 'intake'],
        outcomes: [
          { key: 'merge-now', label: 'Affected; merge now', to: 'merge-now' },
          { key: 'merge-later', label: 'Not affected; safe to merge later', to: 'merge-later' },
          { key: 'close', label: 'Not affected; no gain or it breaks code', to: 'close' },
          { key: 'needs-person', label: 'Cannot decide', to: 'needs-person' },
        ],
      },
      {
        key: 'merge-now',
        name: 'Merge now',
        description: 'When CI is green, the worker asks in Slack to approve and merge the pull request.',
        kind: 'resting',
        nextPhases: ['done', 'prescreen', 'needs-person', 'canceled'],
      },
      {
        key: 'merge-later',
        name: 'Merge later',
        description: 'The pull request stays open. A person decides when to merge it.',
        kind: 'resting',
        nextPhases: ['merge-now', 'close', 'prescreen', 'done', 'canceled'],
      },
      {
        key: 'close',
        name: 'Close',
        description: 'The worker closes the pull request.',
        kind: 'resting',
        nextPhases: ['canceled', 'prescreen', 'needs-person'],
      },
      {
        key: 'needs-person',
        name: 'Needs a person',
        description: 'The agent could not decide, or the pull request cannot merge as it is.',
        kind: 'resting',
        nextPhases: ['intake', 'prescreen', 'merge-now', 'merge-later', 'close', 'done', 'canceled'],
      },
      // The first terminal phase is where a merge sends the card, the second where a closed pull request goes.
      { key: 'done', name: 'Done', kind: 'terminal' },
      { key: 'canceled', name: 'Canceled', kind: 'terminal' },
    ],
  };
}
