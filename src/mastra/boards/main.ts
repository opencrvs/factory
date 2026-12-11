import { workSeedWithTriage } from '@mastra/factory';
import type { StoredBoardInput } from '@mastra/factory';

/**
 * The Main board. It takes the issues that people file. Its key stays
 * `work`, so that the cards, the intake routes and the code rules of
 * Factory's Work board keep working.
 *
 * It is Factory's Work board with no Triage, as the project stored it before
 * the Automations board: Intake, Planning, Building, Review, Done and
 * Canceled. No stage starts on its own, and a person approves every plan.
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
      .map(phase => ({ ...phase, ...(phase.nextPhases ? { nextPhases: phase.nextPhases.filter(next => next !== 'triage') } : {}) })),
  };
}
