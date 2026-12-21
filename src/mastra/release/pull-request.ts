import { repositoryName } from '../hotfix/config.ts';
import { changelogAnchor, changelogSection } from '../hotfix/release.ts';
import { formatVersion, parseVersion, releasePullRequestBranch, releasePullRequestTitle, type ReleaseConfig } from './config.ts';
import type { BranchPullRequest, Comparison, ReleaseBoardGithub } from './github.ts';
import { readScope, referencedNumbers, type ReleaseScope, type Ticket } from './scope.ts';

/** The subsections of a changelog section, in their order. */
export const CHANGELOG_SUBSECTIONS = ['Security', 'Breaking changes', 'Improvements', 'Bug fixes'] as const;

/** The subsections in which the factory writes entries. Only people write the Security subsection. */
export const FACTORY_SUBSECTIONS = ['Breaking changes', 'Improvements', 'Bug fixes'] as const;
export type FactorySubsection = (typeof FACTORY_SUBSECTIONS)[number];

/** A changelog entry that the factory adds: one line, with no bullet. */
export interface ChangelogEntry {
  subsection: FactorySubsection;
  text: string;
}

/** A done ticket with no entry, for which the factory writes no entry, and why. People read the reason in the release pull request. */
export interface SkippedTicket {
  ticket: number;
  reason: string;
}

/** The most words of an entry, without its links. The opencrvs-changelog skill gives the same limit. */
export const ENTRY_WORD_LIMIT = 60;

/** The number of words of a changelog entry, without its bullet and its links. */
export function entryWords(entry: string): number {
  const text = entry
    .trim()
    .replace(/^[-*]\s+/, '')
    .replace(/\[[^\]]*\]\([^)]*\)/g, ' ');
  return text.split(/\s+/).filter(word => /[\w`]/.test(word)).length;
}

/** The entries of a changelog section that have more words than the limit. */
export function longEntries(section: string): Array<{ entry: string; words: number }> {
  return section
    .split('\n')
    .filter(line => /^[-*]\s+\S/.test(line))
    .map(line => ({ entry: line.replace(/^[-*]\s+/, '').trim(), words: entryWords(line) }))
    .filter(({ words }) => words > ENTRY_WORD_LIMIT);
}

const HEADING = /^###\s+(.+?)\s*$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function subsectionOrder(name: string): number {
  return CHANGELOG_SUBSECTIONS.findIndex(known => known.toLowerCase() === name.trim().toLowerCase());
}

/** The index of the last line before `to` that is not empty and is after `from`, or `from`. */
function lastText(lines: readonly string[], from: number, to: number): number {
  let index = to - 1;
  while (index > from && lines[index]!.trim() === '') index--;
  return index;
}

/** Adds one entry to the lines of a changelog section, at the end of its subsection. Adds the subsection in its order when the section does not have it. */
function insertEntry(body: string[], subsection: string, text: string): string[] {
  const lines = [...body];
  const bullet = `- ${text}`;
  const at = lines.findIndex(line => {
    const match = HEADING.exec(line.trim());
    return match !== null && match[1]!.toLowerCase() === subsection.toLowerCase();
  });
  if (at >= 0) {
    const next = lines.findIndex((line, index) => index > at && /^###\s/.test(line));
    const last = lastText(lines, at, next < 0 ? lines.length : next);
    lines.splice(last + 1, 0, ...(last === at ? ['', bullet] : [bullet]));
    return lines;
  }
  const order = subsectionOrder(subsection);
  const later = lines.findIndex(line => {
    const match = HEADING.exec(line.trim());
    return match !== null && subsectionOrder(match[1]!) > order;
  });
  if (later >= 0) {
    lines.splice(later, 0, `### ${subsection}`, '', bullet, '');
    return lines;
  }
  const last = lastText(lines, -1, lines.length);
  lines.splice(last + 1, 0, '', `### ${subsection}`, '', bullet);
  return lines;
}

/**
 * Adds entries to the section `## X.Y.Z` of a changelog. It changes no other
 * line: the entries of people stay as they are. Returns null when the
 * changelog has no section for the version.
 */
export function addChangelogEntries(changelog: string, version: string, entries: readonly ChangelogEntry[]): string | null {
  const lines = changelog.split('\n');
  const heading = new RegExp(`^##\\s+v?${version.replaceAll('.', '\\.')}(?:\\s.*)?$`);
  const start = lines.findIndex(line => heading.test(line.trimEnd()));
  if (start < 0) return null;
  const found = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  const end = found < 0 ? lines.length : found;
  let body = lines.slice(start + 1, end);
  for (const entry of entries) body = insertEntry(body, entry.subsection, entry.text.trim());
  if (found >= 0 && body[body.length - 1]?.trim() !== '') body.push('');
  if (body[0]?.trim() !== '') body.unshift('');
  return [...lines.slice(0, start + 1), ...body, ...lines.slice(end)].join('\n');
}

/** The done tickets with no changelog entry. The release pull request must add an entry for each, or say why not. */
export function missingEntries(scope: ReleaseScope): Ticket[] {
  return scope.tickets.filter(ticket => ticket.done && !ticket.inChangelog);
}

/** The problems of the entries and the skipped tickets that the agent gives. No problems: they cover each done ticket with no entry. */
export function checkEntries(config: ReleaseConfig, scope: ReleaseScope, entries: readonly ChangelogEntry[], skipped: readonly SkippedTicket[]): string[] {
  const problems: string[] = [];
  const core = repositoryName(config.repository);
  const missing = missingEntries(scope);
  const ticketOf = new Map<number, Ticket>();
  for (const ticket of scope.tickets) {
    ticketOf.set(ticket.number, ticket);
    for (const pull of ticket.pullRequests) ticketOf.set(pull.number, ticket);
  }
  const covered = new Set<number>();
  for (const [index, entry] of entries.entries()) {
    const name = `Entry ${index + 1}`;
    const text = entry.text.trim();
    if (!(FACTORY_SUBSECTIONS as readonly string[]).includes(entry.subsection)) problems.push(`${name}: the subsection must be one of ${FACTORY_SUBSECTIONS.join(', ')}. Only people write the Security subsection.`);
    if (text === '' || text.includes('\n')) problems.push(`${name}: write the entry on one line.`);
    if (/^[-#>]|^\*(?!\*)/.test(text)) problems.push(`${name}: start the entry with its text, not with "-", "*", "#" or ">". The tool adds the bullet.`);
    else if (!/^\*\*[^*]+\*\*/.test(text)) problems.push(`${name}: start the entry with a bold lead, for example "**An empty time field stays empty.**" (see the opencrvs-changelog skill).`);
    const words = entryWords(text);
    if (words > ENTRY_WORD_LIMIT) problems.push(`${name}: it has ${words} words. Write at most ${ENTRY_WORD_LIMIT} words without the link, and put the details in the pull request of the ticket (see the opencrvs-changelog skill).`);
    const link = new RegExp(`\\[#(\\d+)\\]\\(https://github\\.com/${escapeRegExp(core)}/(?:issues|pull)/\\1\\)`);
    if (!link.test(text)) problems.push(`${name}: end the entry with the link to its ticket, for example [#14690](https://github.com/${core}/issues/14690).`);
    const numbers = referencedNumbers(text);
    for (const number of numbers) {
      const ticket = ticketOf.get(number);
      if (!ticket) problems.push(`${name}: #${number} is not a ticket of the milestone ${scope.version} or one of its pull requests.`);
      else if (!ticket.done) problems.push(`${name}: the ticket #${ticket.number} is not done.`);
      else if (ticket.inChangelog) problems.push(`${name}: the ticket #${ticket.number} already has an entry. The factory changes no entry of people.`);
      else covered.add(ticket.number);
    }
  }
  for (const skip of skipped) {
    if (!missing.some(ticket => ticket.number === skip.ticket)) problems.push(`Skipped #${skip.ticket}: it is not a done ticket with no entry.`);
    if (skip.reason.trim() === '') problems.push(`Skipped #${skip.ticket}: give the reason.`);
  }
  const skippedNumbers = new Set(skipped.map(skip => skip.ticket));
  for (const ticket of missing) {
    if (!covered.has(ticket.number) && !skippedNumbers.has(ticket.number)) problems.push(`#${ticket.number} ${ticket.title} has no entry. Write one, or skip it with the reason.`);
  }
  return problems;
}

/** Text from GitHub or from the agent, so that Factory does not read "fixes #N" in it as a closing reference. */
function neutral(text: string): string {
  return text.replaceAll('#', '&#35;').replaceAll('\n', ' ');
}

/** The pull requests that the commits of a comparison merged: `(#N)` at the end of a squash commit, or "Merge pull request #N". */
export function mergedPullRequests(comparison: Comparison): number[] {
  const numbers = comparison.commits.flatMap(commit => {
    const first = commit.message.split('\n')[0] ?? '';
    const match = /\(#(\d+)\)\s*$/.exec(first) ?? /^Merge pull request #(\d+)/.exec(first);
    return match ? [Number(match[1])] : [];
  });
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/** The description of the release pull request. */
export function releasePullRequestBody(
  config: ReleaseConfig,
  scope: ReleaseScope,
  input: { added: number; skipped: readonly SkippedTicket[]; changes: Comparison | null; long: ReadonlyArray<{ entry: string; words: number }> },
): string {
  const core = repositoryName(config.repository);
  const { version, branch } = scope;
  const tag = `v${version}`;
  const lines: string[] = [];
  lines.push(
    `The release ${version} of ${core}: the last review before the go.${scope.releaseIssue ? ` Release issue: #${scope.releaseIssue}.` : ''}${scope.milestone ? ` Milestone: [${scope.milestone.title}](${scope.milestone.url}).` : ''}`,
    '',
    `**Review the changelog and the changes of the release, then merge this pull request.** The merge moves the release card to Waiting for go. A person then moves the card to Release to give the go: the factory publishes the toolkit, tags ${tag} on the head of \`${branch.name}\` and publishes the release.`,
    '',
    `The release tags what you review here. When a change other than the pin of the toolkit merges into \`${branch.name}\` after this pull request, the release stops, and the factory opens a new release pull request.`,
    '',
    '## The changelog',
    '',
    `The section \`## ${version}\` of CHANGELOG.md becomes the notes of the GitHub release and of the documentation: [read it on this branch](https://github.com/${core}/blob/${releasePullRequestBranch(version)}/CHANGELOG.md#${changelogAnchor(version)}).`,
    '',
    input.added > 0
      ? `- The factory added ${input.added} entr${input.added === 1 ? 'y' : 'ies'} for done tickets that had none. They are the diff of this pull request. If an entry is not correct, change it on this branch.`
      : '- Each done ticket has an entry, so the factory added none. This pull request has one empty commit.',
  );
  for (const skip of input.skipped) {
    const ticket = scope.tickets.find(entry => entry.number === skip.ticket);
    lines.push(`- The factory wrote no entry for #${skip.ticket}${ticket ? ` ${neutral(ticket.title)}` : ''}: ${neutral(skip.reason)}`);
  }
  if (scope.changelog.security) lines.push('- The section has a `### Security` subsection. People wrote it. The factory does not change it.');
  if (scope.changelog.outsideMilestone.length > 0) {
    lines.push(`- The section names ${scope.changelog.outsideMilestone.map(number => `#${number}`).join(', ')}, which are not tickets of the milestone.`);
  }
  for (const entry of scope.changelog.unlinked) lines.push(`- This entry names no issue or pull request: "${neutral(entry)}"`);
  if (input.long.length > 0) {
    lines.push(`- These entries have more than ${ENTRY_WORD_LIMIT} words. The release notes are easier to read when each entry is short: a bold lead, what the reader sees, and what they must do. The details of the code go in the pull request of the ticket. Shorten them on this branch before the merge:`);
    for (const { entry, words } of input.long) {
      const refs = [...new Set(referencedNumbers(entry))];
      const start = entry
        .replace(/\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/[`*]/g, '')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 12)
        .join(' ');
      lines.push(`  - ${refs.length > 0 ? `${refs.map(number => `#${number}`).join(', ')}: ` : ''}"${neutral(start)} ..." (${words} words)`);
    }
  }

  lines.push('', '## The changes of the release', '');
  if (scope.previousTag && input.changes) {
    lines.push(
      `[Compare ${scope.previousTag} with \`${branch.name}\`](https://github.com/${core}/compare/${scope.previousTag}...${branch.name}): ${input.changes.aheadBy} commit(s), ${input.changes.files.length >= 300 ? '300 or more' : input.changes.files.length} file(s).`,
    );
    const pulls = mergedPullRequests(input.changes);
    if (pulls.length > 0) lines.push('', `Pull requests in the release: ${pulls.map(number => `#${number}`).join(', ')}.`);
    if (input.changes.aheadBy > input.changes.commits.length) lines.push('', `The list has only the first ${input.changes.commits.length} commits. The comparison shows all of them.`);
  } else {
    lines.push(`This is the first release of \`${branch.name}\`. Its changes are those of \`develop\` when the branch was cut.`);
  }

  lines.push('', '## The tickets', '', `| Ticket | ${config.projects.map(project => project.name).join(' | ')} | Changelog entry |`, `|---|${config.projects.map(() => '---|').join('')}---|`);
  for (const ticket of scope.tickets) {
    const statuses = config.projects.map(project => ticket.statuses[project.name] ?? 'not on the project').join(' | ');
    const entry = ticket.dropped ? 'not in the release' : ticket.inChangelog ? 'yes' : input.skipped.some(skip => skip.ticket === ticket.number) ? 'no (see above)' : 'added';
    lines.push(`| #${ticket.number} ${neutral(ticket.title)} | ${statuses} | ${entry} |`);
  }
  if (scope.openPullRequests.length > 0) {
    lines.push('', `These pull requests into \`${branch.name}\` are open. Their changes are not in the release:`, '');
    for (const pull of scope.openPullRequests) lines.push(`- #${pull.number} ${neutral(pull.title)}`);
  }
  return lines.join('\n');
}

export type ReleasePullRequestResult =
  | { status: 'stopped'; version: string; problems: string[] }
  | { status: 'open'; version: string; pullRequest: BranchPullRequest; message: string }
  | { status: 'reviewed'; version: string; pullRequest: BranchPullRequest; message: string }
  | {
      status: 'branch-ready';
      version: string;
      branch: string;
      commit: string;
      added: number;
      /** The entries of people that have more words than the limit. The pull request lists them for the reviewers. */
      longEntries: Array<{ entry: string; words: number }>;
      title: string;
      body: string;
      next: string;
      message: string;
    };

/**
 * Prepares the release pull request of a version, in which people review the
 * changelog and the changes of the release before the go:
 *
 * - When a release pull request is open, it changes nothing: people review
 *   it, and they change its branch when an entry is missing or wrong.
 * - When people merged one and the branch did not change after it except
 *   for the pin of the toolkit, it changes nothing: the release is reviewed.
 * - Otherwise it makes one commit on the head of release/X.Y.x on the branch
 *   release-pr/X.Y.Z: the entries for the done tickets that have none, or no
 *   change at all (an empty commit), so that there is always a pull request to
 *   review. The agent then opens the pull request with the command in `next`,
 *   so that Factory links it to the card.
 *
 * The entries and the skipped tickets must cover each done ticket with no
 * entry. It changes no entry of people and never writes a Security entry.
 */
export async function prepareReleasePullRequest(
  config: ReleaseConfig,
  github: ReleaseBoardGithub,
  input: { version: string; releaseIssue: number | null; entries: readonly ChangelogEntry[]; skipped: readonly SkippedTicket[] },
): Promise<ReleasePullRequestResult> {
  const parsed = parseVersion(input.version);
  if (!parsed) return { status: 'stopped', version: input.version, problems: [`${input.version} is not a release version X.Y.Z.`] };
  const version = formatVersion(parsed);
  const scope = await readScope(config, github, { version, releaseIssue: input.releaseIssue });
  const review = scope.releasePullRequest;
  if (scope.released) return { status: 'stopped', version, problems: [`v${version} is already released.`] };
  if (review.open) {
    return {
      status: 'open',
      version,
      pullRequest: review.open,
      message: `The release pull request #${review.open.number} is open. People review it. The factory does not change it: people change its branch when an entry is missing or wrong.`,
    };
  }
  if (review.reviewed && review.merged) {
    return {
      status: 'reviewed',
      version,
      pullRequest: review.merged,
      message: `People merged the release pull request #${review.merged.number}, and ${scope.branch.name} did not change after it, except for the pin of the toolkit.`,
    };
  }
  const head = scope.branch.head;
  const problems = [...scope.problems];
  if (head) problems.push(...checkEntries(config, scope, input.entries, input.skipped));
  if (problems.length > 0 || !head) return { status: 'stopped', version, problems };

  const files: Record<string, string> = {};
  const current = (await github.fileAt('CHANGELOG.md', head)) ?? '';
  if (input.entries.length > 0) {
    const changelog = addChangelogEntries(current, version, input.entries);
    if (changelog === null) return { status: 'stopped', version, problems: [`CHANGELOG.md at the head of ${scope.branch.name} has no section "## ${version}".`] };
    files['CHANGELOG.md'] = changelog;
  }
  const long = longEntries(changelogSection(current, version) ?? '');
  const branch = releasePullRequestBranch(version);
  const title = releasePullRequestTitle(version);
  const message = input.entries.length > 0 ? `docs: add the missing changelog entries of ${version}` : title;
  const commit = await github.commitToBranch(branch, head, message, files);
  const changes = scope.previousTag ? await github.compare(scope.previousTag, head) : null;
  const body = releasePullRequestBody(config, scope, { added: input.entries.length, skipped: input.skipped, changes, long });
  const core = repositoryName(config.repository);
  return {
    status: 'branch-ready',
    version,
    branch,
    commit,
    added: input.entries.length,
    longEntries: long,
    title,
    body,
    next: `gh pr create --repo ${core} --base ${scope.branch.name} --head ${branch} --title "${title}" --body-file <file>`,
    message: `The branch ${branch} has the commit ${commit} on the head of ${scope.branch.name}. Write body to a file, and open the pull request with the command in next, as a command of its own.`,
  };
}
