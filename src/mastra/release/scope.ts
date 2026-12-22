import { parse as parseYaml } from 'yaml';

import { changelogSection } from '../hotfix/release.ts';
import { branchOf, compareVersions, formatVersion, highestVersion, lineOf, parseVersion, releasePullRequestBranch, type ReleaseConfig, type Version } from './config.ts';
import type { InfrastructureGithub, Milestone, MilestoneIssue, ReleaseBoardGithub } from './github.ts';
import { readInfrastructure, type InfrastructureCheck } from './infrastructure.ts';
import { readReleasePullRequest, type ReleasePullRequestState } from './review.ts';

/** A ticket of the milestone, and whether it is done. */
export interface Ticket {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  /** The Status of the ticket on each project, by the name of the project. Null when the ticket is not on the project. */
  statuses: Record<string, string | null>;
  pullRequests: MilestoneIssue['pullRequests'];
  /** Closed as not planned or as a duplicate: not in the release, and it does not block it. */
  dropped: boolean;
  /** Its Status is the done status on every project. */
  done: boolean;
  /** Why it is not done, or null. */
  problem: string | null;
  /** The changelog section names the ticket or one of its pull requests. */
  inChangelog: boolean;
}

export interface ChangelogCheck {
  exists: boolean;
  empty: boolean;
  /** The section has a `### Security` subsection. */
  security: boolean;
  /** The issue and pull request numbers that the section names, but that are not tickets of the milestone or their pull requests. */
  outsideMilestone: number[];
  /** The entries of the section that name no issue or pull request. */
  unlinked: string[];
}

export interface ReleaseScope {
  version: string;
  /** `patch` for the next patch of a line, `minor` for the first release of a new line, or null when the version is not the next one. */
  kind: 'patch' | 'minor' | null;
  /** The tag of the release before it on the same line, for a patch. */
  previousTag: string | null;
  /** The tag vX.Y.Z exists: the version is already released. */
  released: boolean;
  branch: { name: string; head: string | null; version: string | null };
  /** The release of opencrvs/infrastructure for the version. Null when the caller did not ask for it. */
  infrastructure: InfrastructureCheck | null;
  milestone: Milestone | null;
  /** The release issue of the card. It is not a ticket, also when it is in the milestone. */
  releaseIssue: number | null;
  tickets: Ticket[];
  changelog: ChangelogCheck;
  /** The open pull requests into the branch, other than the release pull request. */
  openPullRequests: Array<{ number: number; url: string; title: string; head: string }>;
  /** The release pull request, in which people review the changelog and the changes before the go. Not reviewed yet is not a problem of the scope: Release checks it. */
  releasePullRequest: ReleasePullRequestState;
  /** The problems that block the release. */
  problems: string[];
  /** The things that a person must know, but that do not block the release. */
  notes: string[];
  /** No problems. */
  ready: boolean;
}

/**
 * Which kind of release a version is: the next patch after the latest
 * release of its line, or the first release X.Y.0 of the next line. Returns
 * a problem for any other version.
 */
export function releaseKind(version: Version, released: readonly Version[]): { kind: 'patch' | 'minor' | null; previousTag: string | null; problem: string | null } {
  const text = formatVersion(version);
  const onLine = highestVersion(released.filter(other => other.major === version.major && other.minor === version.minor));
  if (onLine) {
    const next = { ...onLine, patch: onLine.patch + 1 };
    if (compareVersions(version, next) === 0) return { kind: 'patch', previousTag: `v${formatVersion(onLine)}`, problem: null };
    return { kind: null, previousTag: `v${formatVersion(onLine)}`, problem: `The latest release of ${lineOf(version)} is ${formatVersion(onLine)}, so the next patch is ${formatVersion(next)}, not ${text}.` };
  }
  if (version.patch !== 0) return { kind: null, previousTag: null, problem: `${lineOf(version)} has no release yet, so its first release is ${version.major}.${version.minor}.0, not ${text}.` };
  const highest = highestVersion(released);
  if (!highest) return { kind: 'minor', previousTag: null, problem: null };
  const nextMinor = { major: highest.major, minor: highest.minor + 1, patch: 0 };
  const nextMajor = { major: highest.major + 1, minor: 0, patch: 0 };
  if (compareVersions(version, nextMinor) === 0 || compareVersions(version, nextMajor) === 0) return { kind: 'minor', previousTag: null, problem: null };
  return {
    kind: null,
    previousTag: null,
    problem: `The highest release is ${formatVersion(highest)}, so the next new line starts with ${formatVersion(nextMinor)} or ${formatVersion(nextMajor)}, not ${text}.`,
  };
}

/** The issue and pull request numbers that a text names: `#14690`, `.../issues/14690` or `.../pull/14513`. */
export function referencedNumbers(text: string): number[] {
  return [...text.matchAll(/(?:#|\/issues\/|\/pull\/)(\d{2,})\b/g)].map(match => Number(match[1]));
}

function checkTicket(config: ReleaseConfig, issue: MilestoneIssue): Omit<Ticket, 'inChangelog'> {
  const statuses: Record<string, string | null> = {};
  for (const project of config.projects) {
    const item = issue.projects.find(entry => entry.owner.toLowerCase() === project.owner.toLowerCase() && entry.number === project.number);
    statuses[project.name] = item ? (item.status ?? 'No status') : null;
  }
  const dropped = issue.state === 'closed' && (issue.stateReason === 'not_planned' || issue.stateReason === 'duplicate');
  const missing = config.projects.filter(project => statuses[project.name] !== config.doneStatus);
  const done = !dropped && missing.length === 0;
  const problem =
    dropped || done ? null : `not ${config.doneStatus} on every project (${config.projects.map(project => `${project.name}: ${statuses[project.name] ?? 'not on the project'}`).join(', ')})`;
  return { number: issue.number, title: issue.title, url: issue.url, state: issue.state, statuses, pullRequests: issue.pullRequests, dropped, done, problem };
}

function checkChangelog(section: string | null, tickets: ReadonlyArray<Omit<Ticket, 'inChangelog'>>): { changelog: ChangelogCheck; named: Set<number> } {
  if (section === null) return { changelog: { exists: false, empty: true, security: false, outsideMilestone: [], unlinked: [] }, named: new Set() };
  const named = new Set(referencedNumbers(section));
  const known = new Set(tickets.flatMap(ticket => [ticket.number, ...ticket.pullRequests.map(pull => pull.number)]));
  const entries = section.split('\n').filter(line => /^\s*[-*]\s+\S/.test(line));
  return {
    named,
    changelog: {
      exists: true,
      empty: section.trim() === '',
      security: /^###\s+security\b/im.test(section),
      outsideMilestone: [...named].filter(number => !known.has(number)).sort((a, b) => a - b),
      unlinked: entries.filter(entry => referencedNumbers(entry).length === 0).map(entry => entry.trim().replace(/^[-*]\s+/, '')),
    },
  };
}

/** A field of a version file at the head of the branch that is not for the release. */
export interface VersionFileMismatch {
  file: string;
  field: string;
  /** The value at the head of the branch. Null when the file does not have the field. */
  found: string | null;
  expected: string;
}

/** The image tags that init-release.yml sets to vX.Y.Z in the values.yaml of the charts. */
const VALUES_TAGS: ReadonlyArray<{ file: string; fields: ReadonlyArray<readonly string[]> }> = [
  {
    file: 'charts/opencrvs-services/values.yaml',
    fields: [
      ['platform', 'tag'],
      ['countryconfig', 'image', 'tag'],
    ],
  },
  { file: 'charts/dependencies/values.yaml', fields: [['utilities', 'image', 'tag']] },
];

const TILTFILE = 'packages/countryconfig-template/Tiltfile';

/** The defaults of the Tiltfile that init-release.yml sets, read as init-release.yml reads them back. */
const TILTFILE_DEFAULTS: ReadonlyArray<{ field: string; pattern: RegExp; expected: 'tag' | 'branch' }> = [
  { field: 'core_images_tag', pattern: /^core_images_tag = os\.getenv\("OPENCRVS_CORE_IMAGE_TAG", "([^"]*)"\)/m, expected: 'tag' },
  { field: 'core_ref', pattern: /^core_ref = os\.getenv\("OPENCRVS_CORE_REF", "([^"]*)"\)/m, expected: 'branch' },
];

const NOT_YAML = Symbol('not YAML');

function readYaml(text: string): unknown {
  try {
    return parseYaml(text, { uniqueKeys: false, logLevel: 'error' }) as unknown;
  } catch {
    return NOT_YAML;
  }
}

/** The value at a path of keys in a YAML document, as text. Null for an empty value, undefined when a key of the path is missing. */
function yamlValueAt(data: unknown, path: readonly string[]): string | null | undefined {
  if (data === NOT_YAML) return '(not valid YAML)';
  let node = data;
  for (const key of path) {
    if (node === null || typeof node !== 'object' || Array.isArray(node) || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  if (node === null || node === undefined) return null;
  return typeof node === 'object' ? JSON.stringify(node) : String(node);
}

/**
 * The fields of the version files at `head` that are not for the release.
 * They are the files that init-release.yml bumps when it starts a release,
 * other than package.json and CHANGELOG.md:
 * - `version` and `appVersion` of each charts/<chart>/Chart.yaml must be
 *   vX.Y.Z. publish-charts.yml stops on the tag when they are not the tag.
 * - the image tags in the values.yaml of the opencrvs-services and the
 *   dependencies charts must be vX.Y.Z.
 * - in the countryconfig-template Tiltfile, the default of core_images_tag
 *   must be vX.Y.Z, and the default of core_ref must be release/X.Y.x. The
 *   toolkit takes the template to npm.
 *
 * A file that the line does not have is not checked. A field that a
 * values.yaml or the Tiltfile does not have is not checked either:
 * release/1.9.x has no charts, and release/2.0.x has no Tiltfile and no
 * utilities image. A Chart.yaml must have both fields.
 */
export async function versionFileMismatches(github: ReleaseBoardGithub, input: { version: string; branch: string; head: string }): Promise<VersionFileMismatch[]> {
  const tag = `v${input.version}`;
  const mismatches: VersionFileMismatch[] = [];
  const check = (file: string, field: string, found: string | null, expected: string) => {
    if (found !== expected) mismatches.push({ file, field, found, expected });
  };

  for (const chart of await github.foldersIn('charts', input.head)) {
    const file = `charts/${chart}/Chart.yaml`;
    const text = await github.fileAt(file, input.head);
    if (text === null) continue;
    const data = readYaml(text);
    for (const field of ['version', 'appVersion']) check(file, field, yamlValueAt(data, [field]) ?? null, tag);
  }
  for (const { file, fields } of VALUES_TAGS) {
    const text = await github.fileAt(file, input.head);
    if (text === null) continue;
    const data = readYaml(text);
    for (const path of fields) {
      const found = yamlValueAt(data, path);
      if (found !== undefined) check(file, path.join('.'), found, tag);
    }
  }
  const tiltfile = await github.fileAt(TILTFILE, input.head);
  if (tiltfile !== null) {
    for (const { field, pattern, expected } of TILTFILE_DEFAULTS) {
      const found = pattern.exec(tiltfile)?.[1];
      if (found !== undefined) check(TILTFILE, field, found, expected === 'tag' ? tag : input.branch);
    }
  }
  return mismatches;
}

/** The problem of the version files at `head` that are not for the release, or null when they are. */
export async function versionFilesProblem(github: ReleaseBoardGithub, input: { version: string; branch: string; head: string }): Promise<string | null> {
  const mismatches = await versionFileMismatches(github, input);
  if (mismatches.length === 0) return null;
  const list = mismatches.map(mismatch => `${mismatch.file} ${mismatch.field} is ${mismatch.found ?? '(none)'}, not ${mismatch.expected}`).join('; ');
  return `The version files at the head of ${input.branch} are not for ${input.version}: ${list}. init-release.yml bumps these files when it starts a release. Or a person commits the bump on ${input.branch}.`;
}

/**
 * Reads what a release of `version` contains and what blocks it: the kind of
 * the release, the branch release/X.Y.x and its version files (see
 * versionFileMismatches), the tickets of the milestone X.Y.Z
 * with their Status on each project, the changelog section `## X.Y.Z` on the
 * branch, the open pull requests into the branch and the release pull
 * request. It changes nothing.
 *
 * An empty changelog section and a done ticket with no entry do not block:
 * the release pull request adds the entries, and people review them.
 *
 * A ticket is done when its Status is the done status on every project.
 * A ticket closed as not planned or as a duplicate is dropped: it does not
 * block. The release issue is never a ticket.
 *
 * With `infrastructure`, it also reads the release of opencrvs/infrastructure
 * for the version (see infrastructure.ts), and adds its problems and notes.
 *
 * After the release (the tag exists), the kind, the branch version, the
 * version files and the tag are not problems, so that Verify can read the
 * tickets.
 */
export async function readScope(
  config: ReleaseConfig,
  github: ReleaseBoardGithub,
  input: { version: string; releaseIssue: number | null },
  infrastructure?: InfrastructureGithub,
): Promise<ReleaseScope> {
  const version = parseVersion(input.version);
  if (!version) throw new Error(`${input.version} is not a release version X.Y.Z.`);
  const text = formatVersion(version);
  const branch = branchOf(version);
  const problems: string[] = [];
  const notes: string[] = [];

  const released = await github.tagExists(`v${text}`);
  // The version itself is not an earlier release, also when its tag exists.
  const releasedVersions = (await github.releasedVersions()).flatMap(tag => {
    const other = parseVersion(tag);
    return other && compareVersions(other, version) !== 0 ? [other] : [];
  });
  const kind = releaseKind(version, releasedVersions);
  if (kind.problem && !released) problems.push(kind.problem);

  const head = await github.branchHead(branch);
  let branchVersion: string | null = null;
  if (!head) {
    problems.push(
      kind.kind === 'minor'
        ? `The branch ${branch} does not exist. Cut ${branch} from develop and run init-release.yml with ${text}.`
        : `The branch ${branch} does not exist.`,
    );
  } else {
    branchVersion = readPackageVersion(await github.fileAt('package.json', head));
    if (!released && branchVersion !== text) {
      problems.push(
        `package.json at the head of ${branch} has the version ${branchVersion ?? '(none)'}, not ${text}.${kind.kind === 'minor' ? ` Run init-release.yml with ${text}.` : ''}`,
      );
    }
    const versionFiles = released ? null : await versionFilesProblem(github, { version: text, branch, head });
    if (versionFiles) problems.push(versionFiles);
  }

  const milestone = await github.milestone(text);
  const issues = milestone ? (await github.milestoneIssues(milestone.number)).filter(issue => issue.number !== input.releaseIssue) : [];
  if (!milestone) problems.push(`There is no milestone ${text}. The tickets of the release are the issues of the milestone ${text}.`);
  else if (issues.length === 0) problems.push(`The milestone ${text} has no tickets.`);
  const checked = issues.map(issue => checkTicket(config, issue));

  const section = head ? changelogSectionAt(await github.fileAt('CHANGELOG.md', head), text) : null;
  const { changelog, named } = checkChangelog(section, checked);
  if (head && !changelog.exists) problems.push(`CHANGELOG.md at the head of ${branch} has no section "## ${text}". init-release.yml adds it when it starts the release.`);
  else if (head && changelog.empty) notes.push(`The section "## ${text}" of CHANGELOG.md at the head of ${branch} is empty. The release pull request adds the entries.`);

  const tickets: Ticket[] = checked.map(ticket => ({
    ...ticket,
    inChangelog: named.has(ticket.number) || ticket.pullRequests.some(pull => named.has(pull.number)),
  }));
  for (const ticket of tickets) {
    if (ticket.problem) problems.push(`#${ticket.number} ${ticket.title}: ${ticket.problem}.`);
    if (ticket.dropped) notes.push(`#${ticket.number} ${ticket.title} was closed as not planned or as a duplicate. It is not in the release.`);
    if (ticket.done && changelog.exists && !ticket.inChangelog) notes.push(`#${ticket.number} ${ticket.title} has no entry in the changelog section. The release pull request adds one.`);
    if (ticket.done && !ticket.pullRequests.some(pull => pull.state === 'merged' && pull.base === branch)) {
      notes.push(`#${ticket.number} ${ticket.title} has no linked pull request that is merged into ${branch}.`);
    }
  }
  if (changelog.outsideMilestone.length > 0) notes.push(`The changelog section names ${changelog.outsideMilestone.map(number => `#${number}`).join(', ')}, which are not tickets of the milestone.`);
  for (const entry of changelog.unlinked) notes.push(`The changelog entry "${entry}" names no issue or pull request.`);

  const releasePullRequest = await readReleasePullRequest(config, github, text, head);
  const openPullRequests = head ? (await github.openPullRequestsInto(branch)).filter(pull => pull.head !== releasePullRequestBranch(text)) : [];
  if (openPullRequests.length > 0) notes.push(`${openPullRequests.length} pull request(s) into ${branch} are open. Their changes are not in the release.`);

  const infrastructureCheck = infrastructure ? await readInfrastructure(config, infrastructure, { version: text }) : null;
  if (infrastructureCheck) {
    problems.push(...infrastructureCheck.problems);
    notes.push(...infrastructureCheck.notes);
  }

  return {
    version: text,
    kind: kind.kind,
    previousTag: kind.previousTag,
    released,
    branch: { name: branch, head, version: branchVersion },
    infrastructure: infrastructureCheck,
    milestone,
    releaseIssue: input.releaseIssue,
    tickets,
    changelog,
    openPullRequests,
    releasePullRequest,
    problems,
    notes,
    ready: problems.length === 0,
  };
}

function changelogSectionAt(changelog: string | null, version: string): string | null {
  return changelog === null ? null : changelogSection(changelog, version);
}

/** The version in a package.json, or null. */
export function readPackageVersion(packageJson: string | null): string | null {
  return readPackage(packageJson)?.version ?? null;
}

/** The fields of a package.json that the release reads, or null when it is not JSON. */
export function readPackage(packageJson: string | null): { version: string | null; dependencies: Record<string, string> } | null {
  if (!packageJson) return null;
  try {
    const data = JSON.parse(packageJson) as { version?: unknown; dependencies?: unknown };
    const dependencies = data.dependencies && typeof data.dependencies === 'object' ? (data.dependencies as Record<string, string>) : {};
    return { version: typeof data.version === 'string' ? data.version : null, dependencies };
  } catch {
    return null;
  }
}
