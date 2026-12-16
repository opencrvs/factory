/**
 * The Status of a security issue on the Security project of the
 * organization, as its card moves on the hotfix board. The worker of
 * issue-status.ts sets it (see `IssueStatusIntegration`): only forward in the
 * order of the options, and only when the card enters one of these stages.
 *
 * People set the other statuses, for example "Advisory drafted", "Waiting for
 * advisory" and "Released": the factory does not know when a release goes out
 * or when an advisory is published.
 */

import { HOTFIX_BOARD_KEY, HOTFIX_PHASES } from '../boards/hotfix.ts';
import { parseProjectRef, type ProjectRef, type StatusSteps } from '../issue-status.ts';
import { repositoryName, type SecurityConfig } from './config.ts';

/** The project when FACTORY_HOTFIX_SECURITY_PROJECT is not set: the "Security" project of OpenCRVS. */
export const DEFAULT_SECURITY_PROJECT = 'opencrvs/17';

/** The option of the Status field that a security issue gets when its card enters a stage. */
export const SECURITY_PROJECT_STATUSES: Readonly<Record<string, string>> = {
  [HOTFIX_PHASES.planning]: 'In development',
  [HOTFIX_PHASES.build]: 'In development',
  // Every pull request in the embargo repository is merged.
  [HOTFIX_PHASES.disclosureWait]: 'Waiting for disclosure',
  // A person started the disclosure: the factory opens the public pull requests.
  [HOTFIX_PHASES.disclose]: 'Disclosed',
  // Every public pull request is merged.
  [HOTFIX_PHASES.done]: 'Waiting for release',
};

/**
 * Reads FACTORY_HOTFIX_SECURITY_PROJECT, such as `opencrvs/17`. The default is
 * DEFAULT_SECURITY_PROJECT. `off`, `false`, `0` or an empty value turns the
 * status updates off.
 */
export function parseSecurityProject(env: Record<string, string | undefined>): ProjectRef | null {
  const raw = (env.FACTORY_HOTFIX_SECURITY_PROJECT ?? DEFAULT_SECURITY_PROJECT).trim();
  if (/^(off|false|0)$/i.test(raw)) return null;
  return parseProjectRef(raw, 'FACTORY_HOTFIX_SECURITY_PROJECT') ?? null;
}

/** The steps for the worker: the cards on the hotfix board of the issues of the security repository. */
export function securityStatusSteps(security: Pick<SecurityConfig, 'issues'>): StatusSteps {
  return {
    board: HOTFIX_BOARD_KEY,
    repositories: [repositoryName(security.issues)],
    stages: SECURITY_PROJECT_STATUSES,
  };
}
