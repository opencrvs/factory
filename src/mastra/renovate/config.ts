import type { RepositoryRef } from '../hotfix/config.ts';

export interface RenovateConfig {
  /** The repository of the Renovate pull requests. */
  repository: RepositoryRef;
  /** The login of Renovate as the author of a pull request. */
  author: string;
  /** Renovate gives this label to a pull request that fixes an advisory. */
  securityLabel: string;
  /** The lockfiles in the repository that tell where a package is installed. */
  lockfiles: string[];
  /** The checks that GitHub needs before a merge into develop. CI is complete only when all of them are there. */
  requiredChecks: string[];
  /** Workflows that prescreen the pull request. Their checks are not CI. */
  ignoredWorkflows: string[];
}

export const RENOVATE_CONFIG: RenovateConfig = {
  repository: { owner: 'opencrvs', repo: 'opencrvs-core' },
  author: 'renovate[bot]',
  securityLabel: 'Security',
  lockfiles: ['pnpm-lock.yaml', 'packages/countryconfig-template/pnpm-lock.yaml'],
  requiredChecks: ['Required checks', 'e2e-tests', 'test-upgrade-script'],
  ignoredWorkflows: ['Renovate security prescreen'],
};
