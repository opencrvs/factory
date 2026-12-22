/**
 * The configuration of the release board (see boards/release.ts). A release
 * is a GitHub issue "Release X.Y.Z" in opencrvs-core. Its scope is the
 * milestone X.Y.Z. The release goes out from the branch release/X.Y.x.
 */

import type { RepositoryRef } from '../hotfix/config.ts';

/** An organization project (Projects v2) whose Status field tells when a ticket is done. */
export interface ReleaseProject {
  /** The short name that people use, for example IET. */
  name: string;
  owner: string;
  number: number;
}

export interface ReleaseConfig {
  /** The repository of the releases, for example opencrvs/opencrvs-core. */
  repository: RepositoryRef;
  /** The repository of the release notes, for example opencrvs/documentation. */
  documentationRepository: RepositoryRef;
  /** The repository of the infrastructure. Each release has the tag vX.Y.Z and a release there too (see infrastructure.ts). */
  infrastructure: RepositoryRef;
  /** A ticket is done when its Status is `doneStatus` on each of these projects. */
  projects: ReleaseProject[];
  doneStatus: string;
  toolkit: {
    /** The workflow file that publishes the toolkit packages to npm. */
    workflow: string;
    /** The packages that the workflow publishes, all at the version of the release. */
    packages: string[];
    /** The package.json of the toolkit in the repository. */
    packageJson: string;
    /** The package.json of countryconfig-template. A release pins its toolkit dependency and its version. */
    templatePackageJson: string;
    /** The lockfile of countryconfig-template. The pin commit of the workflow changes it with the package.json. */
    templateLockfile: string;
  };
}

/** The configuration of opencrvs-core. The project numbers are those of the GitHub organization opencrvs. */
export const RELEASE_CONFIG: ReleaseConfig = {
  repository: { owner: 'opencrvs', repo: 'opencrvs-core' },
  documentationRepository: { owner: 'opencrvs', repo: 'documentation' },
  infrastructure: { owner: 'opencrvs', repo: 'infrastructure' },
  projects: [
    { name: 'IET', owner: 'opencrvs', number: 14 },
    { name: 'Core', owner: 'opencrvs', number: 4 },
  ],
  doneStatus: 'Completed',
  toolkit: {
    workflow: 'publish-toolkit-to-npm.yml',
    packages: ['@opencrvs/toolkit', '@opencrvs/create-countryconfig', '@opencrvs/mosip'],
    packageJson: 'packages/toolkit/package.json',
    templatePackageJson: 'packages/countryconfig-template/package.json',
    templateLockfile: 'packages/countryconfig-template/pnpm-lock.yaml',
  },
};

/** The files that the toolkit publish may change on the branch after the release pull request merged: the pin of countryconfig-template. */
export function pinFiles(config: ReleaseConfig): string[] {
  return [config.toolkit.templatePackageJson, config.toolkit.templateLockfile];
}

export interface Version {
  major: number;
  minor: number;
  patch: number;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** A release version X.Y.Z. Null for any other text, such as 2.1.5-rc.1. */
export function parseVersion(text: string): Version | null {
  const match = VERSION.exec(text.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function formatVersion(version: Version): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/** Less than 0 when a comes before b, 0 when they are the same, more than 0 when a comes after b. */
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** The highest version, or null for an empty list. */
export function highestVersion(versions: readonly Version[]): Version | null {
  return versions.reduce<Version | null>((highest, version) => (!highest || compareVersions(version, highest) > 0 ? version : highest), null);
}

/** The line of a version: 2.1.5 → `2.1.x`. */
export function lineOf(version: Version): string {
  return `${version.major}.${version.minor}.x`;
}

/** The branch of the line of a version: 2.1.5 → `release/2.1.x`. */
export function branchOf(version: Version): string {
  return `release/${lineOf(version)}`;
}

/** The branch of the release pull request of a version: 2.1.5 → `release-pr/2.1.5`. Only the factory writes it. */
export function releasePullRequestBranch(version: string): string {
  return `release-pr/${version}`;
}

/** The title of the release pull request of a version. */
export function releasePullRequestTitle(version: string): string {
  return `chore: release ${version}`;
}

/** The version in the title of a release issue: "Release 2.1.5" or "Release v2.1.5" → `2.1.5`. */
export function versionOfReleaseTitle(title: string): string | null {
  const match = /^\s*release\s+v?(\d+\.\d+\.\d+)\s*$/i.exec(title);
  return match?.[1] ?? null;
}

/** The title of the workflow run that publishes a version, as publish-toolkit-to-npm.yml names it. */
export function toolkitRunTitle(version: string, ref: string): string {
  return `Publish ${version} from ${ref}`;
}

/**
 * The npm dist-tag that publish-toolkit-to-npm.yml gives a release version, from
 * the released versions of the toolkit on npm: `latest` for the highest release,
 * `vX.Y-latest` for the highest release of an older line, and null when the
 * version is behind the highest release of its own line (then the workflow
 * refuses it).
 */
export function expectedDistTag(version: Version, released: readonly Version[]): string | null {
  const highest = highestVersion(released);
  if (!highest || compareVersions(version, highest) >= 0) return 'latest';
  const onLine = highestVersion(released.filter(other => other.major === version.major && other.minor === version.minor));
  if (!onLine || compareVersions(version, onLine) >= 0) return `v${version.major}.${version.minor}-latest`;
  return null;
}
