import { changelogSection } from '../hotfix/release.ts';
import { repositoryName } from '../hotfix/config.ts';
import { branchOf, compareVersions, formatVersion, highestVersion, parseVersion, type ReleaseConfig, type Version } from './config.ts';
import type { InfrastructureGithub } from './github.ts';
import { describeMismatches, infrastructureVersionMismatches } from './infrastructure-versions.ts';
import { readPackageVersion, type VersionFileMismatch } from './scope.ts';

/**
 * The release of opencrvs/infrastructure that goes with a release X.Y.Z of
 * opencrvs-core. init-release.yml of opencrvs-core starts it: the workflow of
 * infrastructure sets the versions on its branch release/X.Y.x, adds the
 * changelog section and makes the draft release vX.Y.Z. The release board
 * tags vX.Y.Z on the head of that branch and publishes the draft, at the same
 * time as the release of core.
 *
 * create-countryconfig uses vX.Y.Z only when the tag exists in both
 * repositories. Without the tag of infrastructure, a new country config uses
 * an older release.
 */
export interface InfrastructureCheck {
  repository: string;
  /** The Factory GitHub App can read the repository. When false, nothing else was read. */
  readable: boolean;
  tag: string;
  /** The tag vX.Y.Z exists. The factory never moves it. */
  tagged: boolean;
  /** The published release of the tag, or null. */
  release: { url: string } | null;
  /** The draft release of the tag, which the release board publishes. */
  draft: { id: number; name: string } | null;
  /** The tag of the release before it, for the link to all the changes. */
  previousTag: string | null;
  branch: { name: string; head: string | null; version: string | null };
  /** The section "## X.Y.Z" of CHANGELOG.md: at the tag when it exists, otherwise at the head of the branch. Null when there is none. */
  changelog: string | null;
  /** The version fields that do not have the version, at the head of the branch. Empty when the tag exists. */
  versionFiles: VersionFileMismatch[];
  /** The problems that block the release. Empty when the release is published. */
  problems: string[];
  notes: string[];
}

/** The tag of the highest release before `version`: on its own line when there is one, otherwise on any line. */
export function previousReleaseTag(version: Version, released: readonly Version[]): string | null {
  const before = released.filter(other => compareVersions(other, version) < 0);
  const previous = highestVersion(before.filter(other => other.major === version.major && other.minor === version.minor)) ?? highestVersion(before);
  return previous ? `v${formatVersion(previous)}` : null;
}

/** Reads where the release of opencrvs/infrastructure for a version is, and what blocks it. It changes nothing. */
export async function readInfrastructure(config: ReleaseConfig, infrastructure: InfrastructureGithub, input: { version: string }): Promise<InfrastructureCheck> {
  const version = parseVersion(input.version);
  if (!version) throw new Error(`${input.version} is not a release version X.Y.Z.`);
  const text = formatVersion(version);
  const tag = `v${text}`;
  const branch = branchOf(version);
  const repository = repositoryName(config.infrastructure);
  const check: InfrastructureCheck = {
    repository,
    readable: false,
    tag,
    tagged: false,
    release: null,
    draft: null,
    previousTag: null,
    branch: { name: branch, head: null, version: null },
    changelog: null,
    versionFiles: [],
    problems: [],
    notes: [],
  };
  if (!(await infrastructure.readable())) {
    check.problems.push(`The Factory GitHub App cannot read ${repository}. A person adds the repository to the installation of the app, with Contents: write, so that the factory can tag and publish its release ${tag}.`);
    return check;
  }
  check.readable = true;
  const released = (await infrastructure.releasedVersions()).map(parseVersion).filter((other): other is Version => other !== null);
  check.previousTag = previousReleaseTag(version, released);
  check.tagged = await infrastructure.tagExists(tag);
  const published = await infrastructure.publishedRelease(tag);
  check.release = published ? { url: published.url } : null;
  check.draft = published ? null : await infrastructure.draftRelease(tag);
  check.branch.head = await infrastructure.branchHead(branch);
  if (check.branch.head) check.branch.version = readPackageVersion(await infrastructure.fileAt('package.json', check.branch.head));
  const ref = check.tagged ? tag : check.branch.head;
  check.changelog = ref ? changelogAt(await infrastructure.fileAt('CHANGELOG.md', ref), text) : null;
  if (check.release) return check;

  const problems = check.problems;
  if (check.tagged) {
    check.notes.push(`The tag ${tag} exists in ${repository}. The factory does not move it, and publishes its draft release.`);
  } else if (!check.branch.head) {
    problems.push(`The branch ${branch} does not exist in ${repository}. init-release.yml of opencrvs-core starts it, or a person runs init-release.yml of ${repository} with ${text}.`);
  } else {
    if (check.branch.version !== text) {
      problems.push(`package.json at the head of ${branch} in ${repository} has the version ${check.branch.version ?? '(none)'}, not ${text}. A person runs init-release.yml of ${repository} with ${text}.`);
    }
    const head = check.branch.head;
    check.versionFiles = await infrastructureVersionMismatches(path => infrastructure.fileAt(path, head), { version: text });
    if (check.versionFiles.length > 0) {
      problems.push(
        `The version files at the head of ${branch} in ${repository} do not have ${tag}: ${describeMismatches(check.versionFiles)}. init-release.yml of ${repository} sets them. Change them in a pull request into ${branch}.`,
      );
    }
  }
  if (check.changelog === null) problems.push(`CHANGELOG.md of ${repository} has no section "## ${text}" at ${ref ?? branch}. init-release.yml of ${repository} adds it.`);
  else if (check.changelog.trim() === '') check.notes.push(`The section "## ${text}" of CHANGELOG.md in ${repository} is empty. Its release says that the infrastructure has no changes of its own.`);
  if (!check.draft) problems.push(`There is no draft release ${tag} in ${repository}. init-release.yml of ${repository} makes it.`);
  return check;
}

/** The section of a version. It also finds "## X.Y.Z Release Candidate", which init-release.yml of infrastructure accepts. */
function changelogAt(changelog: string | null, version: string): string | null {
  return changelog === null ? null : changelogSection(changelog, version);
}

/** The notes of the release of infrastructure: its changelog section and the link to all the changes. */
export function infrastructureReleaseBody(check: Pick<InfrastructureCheck, 'repository' | 'tag' | 'previousTag' | 'changelog'>): string {
  const section = check.changelog?.trim() ? check.changelog.trim() : 'The infrastructure has no changes of its own in this release.';
  const compare = check.previousTag ? ['', `**All changes:** https://github.com/${check.repository}/compare/${check.previousTag}...${check.tag}`] : [];
  return [`Infrastructure for OpenCRVS ${check.tag}.`, '', section, ...compare].join('\n');
}

export type InfrastructureReleaseResult =
  | { status: 'released'; tag: string; sha: string | null; releaseUrl: string; latest: boolean | null; alreadyReleased: boolean }
  | { status: 'stopped'; problems: string[] }
  | { status: 'failed'; message: string };

/**
 * Makes the tag vX.Y.Z of infrastructure on `sha`, the head of its branch
 * that the checks read, unless the tag exists. Returns a problem when GitHub
 * refuses the tag.
 */
export async function tagInfrastructure(infrastructure: InfrastructureGithub, check: InfrastructureCheck): Promise<string | null> {
  if (check.tagged) return null;
  if (!check.branch.head) return `The branch ${check.branch.name} does not exist in ${check.repository}.`;
  try {
    await infrastructure.createTag(check.tag, check.branch.head);
    return null;
  } catch (error) {
    const status = (error as { status?: number }).status;
    return `GitHub refused the tag ${check.tag} in ${check.repository}${status ? ` (${status})` : ''}: the Factory GitHub App needs Contents: write there. Nothing is tagged. A person gives the app the access, or tags ${check.tag} on ${check.branch.head} in ${check.repository} by hand. Then call release_publish again.`;
  }
}

/**
 * Publishes the draft release of infrastructure on its tag. The tag must
 * exist. It does nothing when the release is published.
 */
export async function publishInfrastructure(infrastructure: InfrastructureGithub, check: InfrastructureCheck): Promise<InfrastructureReleaseResult> {
  try {
    if (check.release) return { status: 'released', tag: check.tag, sha: null, releaseUrl: check.release.url, latest: null, alreadyReleased: true };
    if (!check.draft) return { status: 'stopped', problems: [`There is no draft release ${check.tag} in ${check.repository}.`] };
    const version = parseVersion(check.tag.slice(1))!;
    const released = (await infrastructure.releasedVersions()).map(parseVersion).filter((other): other is Version => other !== null);
    const latest = released.every(other => compareVersions(other, version) <= 0);
    const { url } = await infrastructure.publishRelease(check.draft.id, { tag: check.tag, name: `OpenCRVS - ${check.tag}`, body: infrastructureReleaseBody(check), latest });
    return { status: 'released', tag: check.tag, sha: check.tagged ? null : check.branch.head, releaseUrl: url, latest, alreadyReleased: false };
  } catch (error) {
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Finishes the release of infrastructure after the release of core is
 * published: tags it and publishes it when the checks pass. After the release
 * of core, init-release.yml of infrastructure moves its branch to the next
 * patch, so the checks of the head fail then: a person tags the last commit
 * before "chore: update version to <next>" by hand.
 */
export async function finishInfrastructure(config: ReleaseConfig, infrastructure: InfrastructureGithub, version: string): Promise<InfrastructureReleaseResult> {
  try {
    const check = await readInfrastructure(config, infrastructure, { version });
    if (check.release) return publishInfrastructure(infrastructure, check);
    if (check.problems.length > 0) {
      return {
        status: 'stopped',
        problems: [
          ...check.problems,
          `A person tags ${check.tag} in ${check.repository} on the last commit of ${check.branch.name} before "chore: update version to" the next version, and publishes its draft release.`,
        ],
      };
    }
    const refused = await tagInfrastructure(infrastructure, check);
    if (refused) return { status: 'stopped', problems: [refused] };
    return publishInfrastructure(infrastructure, check);
  } catch (error) {
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}
