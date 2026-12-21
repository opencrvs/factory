import { workSeedWithTriage } from '@mastra/factory';
import type { StoredBoardInput } from '@mastra/factory';

/** The `runner.instructions` of the stages of the Main board. Factory takes at most 1,000 characters. */
export const MAIN_INSTRUCTIONS: Readonly<Record<'execute' | 'pr-review', string>> = {
  execute: 'In opencrvs/opencrvs-core, write each CHANGELOG.md entry with the opencrvs-changelog skill. The entry becomes a part of the release notes, so keep it short and put the details of the code in the PR description.',
  'pr-review': 'In opencrvs/opencrvs-core, check each CHANGELOG.md entry of the PR against the opencrvs-changelog skill. An entry with no bold lead, with more than 60 words, or with details of the code is a review that requests changes.',
};

/**
 * The Main board. It takes the issues that people file. Its key stays
 * `work`, so that the cards, the intake routes and the code rules of
 * Factory's Work board keep working.
 *
 * It is Factory's Work board with no Triage, as the project stored it before
 * the Automations board: Intake, Planning, Building, Review, Done and
 * Canceled. No stage starts on its own, and a person approves every plan.
 * Building and Review get MAIN_INSTRUCTIONS for the changelog entries.
 * The cards of the automated inputs go to the Automations board instead.
 *
 * index.ts writes it into every project at each start, so edits to the Main
 * board in the Factory UI are lost at the next start. Change the board here.
 */
export function mainBoard(): StoredBoardInput {
  const seed = workSeedWithTriage();
  return {
    key: 'work',
    name: 'Main',
    phases: seed.phases
      .filter(phase => phase.key !== 'triage')
      .map(phase => ({
        ...phase,
        ...(phase.nextPhases ? { nextPhases: phase.nextPhases.filter(next => next !== 'triage') } : {}),
        ...(phase.runner && (phase.key === 'execute' || phase.key === 'pr-review') ? { runner: { ...phase.runner, instructions: MAIN_INSTRUCTIONS[phase.key] } } : {}),
      })),
  };
}
