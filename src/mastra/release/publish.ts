import { changelogSection, openReleaseNotesPullRequest, type DocsGithub, type ReleaseNotesResult } from '../hotfix/release.ts';
import { branchOf, compareVersions, formatVersion, parseVersion, type ReleaseConfig, type Version } from './config.ts';
import type { InfrastructureGithub, NpmRegistry, ReleaseBoardGithub } from './github.ts';
import { finishInfrastructure, publishInfrastructure, tagInfrastructure, type InfrastructureReleaseResult } from './infrastructure.ts';
import { readScope, type ReleaseScope } from './scope.ts';
import { readToolkitStatus, type ToolkitStatus } from './toolkit.ts';

/** The result of closing the tickets and the milestone of a release. */
export interface MilestoneCloseResult {
  status: 'closed' | 'open' | 'no-milestone' | 'failed';
  milestoneUrl: string | null;
  /** The tickets that this call closed. */
  closed: number[];
  /** The tickets that stay open, and why. While one stays open, the milestone stays open too. */
  leftOpen: Array<{ number: number; reason: string }>;
  /** The open pull requests of the milestone. The factory never closes a pull request. */
  openPullRequests: Array<{ number: number; url: string }>;
  message: string;
}

/** The hidden mark of the release comment on a ticket, so that a second run does not comment again. */
export function releasedMarker(tag: string): string {
  return `<!-- factory-release:${tag} -->`;
}

export function releasedComment(tag: string, releaseUrl: string): string {
  return [`Released in OpenCRVS [${tag}](${releaseUrl}).`, '', releasedMarker(tag)].join('\n');
}

/**
 * Closes the tickets of the milestone X.Y.Z after the release is published,
 * and then the milestone. Each open ticket that is done (its Status is the
 * done status on every project) gets a comment with the link to the release
 * and is closed as completed. A ticket that is not done stays open, and then
 * the milestone stays open too. The release issue stays open: a person closes
 * it after Follow-up. Pull requests are never closed.
 *
 * It can run again without harm: it skips closed tickets and comments only
 * one time on each ticket.
 */
export async function closeMilestone(
  config: ReleaseConfig,
  github: ReleaseBoardGithub,
  input: { version: string; tag: string; releaseUrl: string; releaseIssue: number | null },
): Promise<MilestoneCloseResult> {
  const empty = { closed: [], leftOpen: [], openPullRequests: [] };
  try {
    const milestone = await github.milestone(input.version);
    if (!milestone) return { status: 'no-milestone', milestoneUrl: null, ...empty, message: `There is no milestone ${input.version}, so there are no tickets to close.` };
    const scope = await readScope(config, github, { version: input.version, releaseIssue: input.releaseIssue });
    const closed: number[] = [];
    const leftOpen: MilestoneCloseResult['leftOpen'] = [];
    for (const ticket of scope.tickets.filter(entry => entry.state === 'open')) {
      if (!ticket.done) {
        leftOpen.push({ number: ticket.number, reason: ticket.problem ?? 'not done' });
        continue;
      }
      if (!(await github.factoryComments(ticket.number)).some(body => body.includes(releasedMarker(input.tag)))) {
        await github.comment(ticket.number, releasedComment(input.tag, input.releaseUrl));
      }
      await github.closeIssue(ticket.number);
      closed.push(ticket.number);
    }
    const openPullRequests = await github.milestoneOpenPullRequests(milestone.number);
    if (leftOpen.length > 0) {
      return {
        status: 'open',
        milestoneUrl: milestone.url,
        closed,
        leftOpen,
        openPullRequests,
        message: `Closed ${closed.length} ticket(s). ${leftOpen.length} ticket(s) are not done, so they and the milestone ${milestone.title} stay open.`,
      };
    }
    if (milestone.state === 'open') await github.closeMilestone(milestone.number);
    return {
      status: 'closed',
      milestoneUrl: milestone.url,
      closed,
      leftOpen,
      openPullRequests,
      message: `Closed ${closed.length} ticket(s) and the milestone ${milestone.title}.${openPullRequests.length > 0 ? ` ${openPullRequests.length} open pull request(s) of the milestone stay open.` : ''}`,
    };
  } catch (error) {
    return { status: 'failed', milestoneUrl: null, ...empty, message: error instanceof Error ? error.message : String(error) };
  }
}

export type PublishResult =
  | { status: 'stopped'; version: string; problems: string[] }
  | { status: 'needs-confirmation'; version: string; pullRequests: Array<{ number: number; url: string; title: string }>; message: string }
  | {
      status: 'released';
      version: string;
      tag: string;
      sha: string | null;
      releaseUrl: string;
      /** Null when an earlier call published the release. */
      latest: boolean | null;
      /** An earlier call published the release. This call only did the steps after it. */
      alreadyReleased: boolean;
      /** The release of opencrvs/infrastructure for the version. */
      infrastructure: InfrastructureReleaseResult;
      milestone: MilestoneCloseResult;
      releaseNotes: ReleaseNotesResult;
    };

export interface PublishClients {
  github: ReleaseBoardGithub;
  docs: DocsGithub;
  npm: NpmRegistry;
  infrastructure: InfrastructureGithub;
}

/** True when no released version is newer than `version`: then GitHub shows its release as the latest. */
export function isLatestRelease(version: Version, released: readonly Version[]): boolean {
  return released.every(other => compareVersions(other, version) <= 0);
}

const ORIGIN = 'when a person released it from the release board';

/**
 * Releases a version from the release board:
 * 1. checks again what Prepare checked (release_scope): the kind, the branch
 *    version and its version files, the tickets of the milestone, the
 *    changelog section and the release of opencrvs/infrastructure,
 * 2. checks that people merged the release pull request and that the branch
 *    did not change after it except for the pin of the toolkit, so that the
 *    tag goes on what people reviewed, and that the changelog section is not
 *    empty,
 * 3. checks that the toolkit is on npm and that countryconfig-template at the
 *    head of the branch pins it, and that the draft release vX.Y.Z exists,
 * 4. asks for a confirmation when pull requests into the branch are open,
 * 5. makes the tag vX.Y.Z of opencrvs/infrastructure on the head of its
 *    release/X.Y.x, then the tag of core on the head of release/X.Y.x, and
 *    publishes the draft release of core with the changelog section as its
 *    notes, then the draft release of infrastructure,
 * 6. closes the tickets of the milestone and the milestone,
 * 7. opens the release notes pull request in the documentation repository.
 *
 * The tag of infrastructure comes first: when the release of core is
 * published, init-release.yml moves the branch of infrastructure to the next
 * patch. When GitHub refuses it, nothing is tagged.
 *
 * When the release is already published, it does only the release of
 * infrastructure and steps 6 and 7, so a second call finishes what a first
 * call did not. It never merges a pull request. init-release.yml starts the
 * next patch when the release is published.
 */
export async function publishVersion(
  config: ReleaseConfig,
  clients: PublishClients,
  input: { version: string; releaseIssue: number | null; confirmOpenPullRequests?: boolean },
): Promise<PublishResult> {
  const version = parseVersion(input.version);
  if (!version) return { status: 'stopped', version: input.version, problems: [`${input.version} is not a release version X.Y.Z.`] };
  const text = formatVersion(version);
  const tag = `v${text}`;
  const { github, docs, infrastructure } = clients;

  const existing = await github.publishedRelease(tag);
  if (existing) {
    const notes = (await github.fileAt('CHANGELOG.md', tag).then(changelog => (changelog === null ? null : changelogSection(changelog, text)))) || existing.body;
    return {
      status: 'released',
      version: text,
      tag,
      sha: null,
      releaseUrl: existing.url,
      latest: null,
      alreadyReleased: true,
      infrastructure: await finishInfrastructure(config, infrastructure, text),
      milestone: await closeMilestone(config, github, { version: text, tag, releaseUrl: existing.url, releaseIssue: input.releaseIssue }),
      releaseNotes: await openReleaseNotesPullRequest(config, docs, { version: text, notes }, ORIGIN),
    };
  }

  const scope: ReleaseScope = await readScope(config, github, { version: text, releaseIssue: input.releaseIssue }, infrastructure);
  const problems = [...scope.problems];
  if (scope.released) problems.push(`The tag ${tag} exists, but its release is not published. A person checks the tag and the draft release.`);
  if (!scope.released && !scope.releasePullRequest.reviewed) problems.push(scope.releasePullRequest.problem ?? 'People did not merge the release pull request.');
  if (scope.changelog.exists && scope.changelog.empty) problems.push(`The section "## ${text}" of CHANGELOG.md at the head of ${scope.branch.name} is empty.`);
  const toolkit: ToolkitStatus = await readToolkitStatus(config, clients, text);
  if (toolkit.state !== 'published') problems.push(`The toolkit ${text} is not published and pinned yet (${toolkit.state}). ${toolkit.next}`);
  if (toolkit.head && scope.branch.head && toolkit.head !== scope.branch.head) problems.push(`The head of ${branchOf(version)} moved during the checks. Call release_publish again.`);
  const draft = await github.draftRelease(tag);
  if (!draft) problems.push(`There is no draft release ${tag}. init-release.yml makes it when the previous release is published, or a person runs it with ${text} for a new line.`);
  if (problems.length > 0 || !draft || !scope.branch.head || !scope.infrastructure) return { status: 'stopped', version: text, problems };

  if (scope.openPullRequests.length > 0 && !input.confirmOpenPullRequests) {
    return {
      status: 'needs-confirmation',
      version: text,
      pullRequests: scope.openPullRequests.map(({ number, url, title }) => ({ number, url, title })),
      message: `${scope.openPullRequests.length} pull request(s) into ${scope.branch.name} are open. Their changes are not in ${tag}. Ask the person to confirm the release without them.`,
    };
  }

  const refused = await tagInfrastructure(infrastructure, scope.infrastructure);
  if (refused) return { status: 'stopped', version: text, problems: [refused] };
  const notes = changelogSection((await github.fileAt('CHANGELOG.md', scope.branch.head)) ?? '', text) ?? '';
  const sha = scope.branch.head;
  await github.createTag(tag, sha);
  const released = (await github.releasedVersions()).map(parseVersion).filter((other): other is Version => other !== null);
  const latest = isLatestRelease(version, released);
  const published = await github.publishRelease(draft.id, { tag, name: `OpenCRVS - ${tag}`, body: notes, latest });
  return {
    status: 'released',
    version: text,
    tag,
    sha,
    releaseUrl: published.url,
    latest,
    alreadyReleased: false,
    infrastructure: await publishInfrastructure(infrastructure, scope.infrastructure),
    milestone: await closeMilestone(config, github, { version: text, tag, releaseUrl: published.url, releaseIssue: input.releaseIssue }),
    releaseNotes: await openReleaseNotesPullRequest(config, docs, { version: text, notes }, ORIGIN),
  };
}
