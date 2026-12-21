import { lineBranch, parseLine, type HotfixConfig, type RepositoryRef } from './config.ts';

/** What the release reads and changes in the repository of the release lines. */
export interface ReleaseGithub {
  /** The commit at the head of a branch. */
  branchHead(branch: string): Promise<string>;
  /** The text of a file at a commit, or null when the file does not exist. */
  fileAt(path: string, ref: string): Promise<string | null>;
  tagExists(tag: string): Promise<boolean>;
  /** The draft release of a tag, or null when there is none. */
  draftRelease(tag: string): Promise<{ id: number; name: string } | null>;
  /** The open pull requests into a branch. */
  openPullRequestsInto(base: string): Promise<Array<{ number: number; url: string; title: string; head: string }>>;
  /** Makes a lightweight tag on a commit, like the earlier releases. */
  createTag(tag: string, sha: string): Promise<void>;
  /** Publishes the draft release on the tag. It is not a pre-release. */
  publishRelease(id: number, release: { tag: string; name: string; body: string; latest: boolean }): Promise<{ url: string }>;
}

/** What the release notes pull request reads and changes in the documentation repository. */
export interface DocsGithub {
  defaultBranch(): Promise<string>;
  branchHead(branch: string): Promise<string | null>;
  /** The path `<version folder>/releases/release-notes.md` of each version folder, such as `v2.1.0`, at a commit. A path can be missing. */
  releaseNotesFiles(ref: string): Promise<string[]>;
  fileAt(path: string, ref: string): Promise<{ text: string; sha: string } | null>;
  createBranch(branch: string, sha: string): Promise<void>;
  /** Writes one file on a branch, as one commit. */
  writeFile(path: string, branch: string, change: { text: string; sha: string; message: string }): Promise<void>;
  /** The open pull request from a branch, or null. */
  openPullRequestFrom(branch: string): Promise<{ number: number; url: string } | null>;
  createPullRequest(pull: { title: string; body: string; head: string; base: string }): Promise<{ number: number; url: string }>;
}

/** The text of the section `## <version>` in a CHANGELOG.md, without the heading. Null when the section does not exist. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split('\n');
  const heading = new RegExp(`^##\\s+v?${version.replaceAll('.', '\\.')}(?:\\s.*)?$`);
  const start = lines.findIndex(line => heading.test(line.trimEnd()));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join('\n')
    .trim();
}

/** The anchor that GitHub gives the heading `## 2.0.9`: `209`. */
export function changelogAnchor(version: string): string {
  return version.replace(/[^\w\s-]/g, '').replaceAll(' ', '-').toLowerCase();
}

/** The newest supported line. Only its release is the latest release on GitHub. */
export function isNewestLine(config: HotfixConfig, line: string): boolean {
  return config.supportedLines[config.supportedLines.length - 1] === line;
}

export type ReleaseResult =
  | { status: 'stopped'; line: string; version: string | null; problems: string[] }
  | { status: 'needs-confirmation'; line: string; version: string; pullRequests: Array<{ number: number; url: string; title: string }>; message: string }
  | { status: 'released'; line: string; version: string; tag: string; sha: string; releaseUrl: string; latest: boolean; releaseNotes: ReleaseNotesResult };

export interface ReleaseOptions {
  line: string;
  /** The person confirmed the release, although original hotfix pull requests into the line are still open. */
  confirmOpenPullRequests?: boolean;
}

/**
 * Releases the next patch of a supported line:
 * 1. reads `version` from package.json at the head of `release/<line>`,
 * 2. stops when the tag `v<version>` exists, when there is no draft release
 *    `v<version>`, or when the section `## <version>` of CHANGELOG.md is empty,
 * 3. asks for a confirmation when original hotfix pull requests into the line
 *    are still open,
 * 4. makes the tag on the head, publishes the draft release with the notes
 *    from CHANGELOG.md, and marks it as latest only for the newest line,
 * 5. opens the pull request with the release notes in the documentation
 *    repository.
 *
 * It never merges a pull request. init-release.yml starts the next patch on
 * the line when the release is published.
 */
export async function releaseLine(config: HotfixConfig, github: ReleaseGithub, docs: DocsGithub, options: ReleaseOptions): Promise<ReleaseResult> {
  const { line } = options;
  if (!config.supportedLines.includes(line)) {
    return { status: 'stopped', line, version: null, problems: [`${line} is not a supported line. The supported lines are: ${config.supportedLines.join(', ')}.`] };
  }
  const branch = lineBranch(line);
  const sha = await github.branchHead(branch);
  const packageJson = await github.fileAt('package.json', sha);
  const version = readVersion(packageJson);
  if (!version) return { status: 'stopped', line, version: null, problems: [`package.json at the head of ${branch} has no version.`] };
  const parsed = parseLine(line)!;
  const [major, minor] = version.split('.').map(Number);
  if (major !== parsed.major || minor !== parsed.minor) {
    return { status: 'stopped', line, version, problems: [`package.json at the head of ${branch} has the version ${version}, which is not on the line ${line}.`] };
  }

  const tag = `v${version}`;
  const problems: string[] = [];
  if (await github.tagExists(tag)) problems.push(`The tag ${tag} already exists, so ${version} is already released. init-release.yml did not start the next patch, or it did not finish.`);
  const draft = await github.draftRelease(tag);
  if (!draft) problems.push(`There is no draft release ${tag}. init-release.yml makes it when the previous release is published.`);
  const changelog = await github.fileAt('CHANGELOG.md', sha);
  const notes = changelog === null ? null : changelogSection(changelog, version);
  if (notes === null) problems.push(`CHANGELOG.md at the head of ${branch} has no section "## ${version}".`);
  else if (!notes) problems.push(`The section "## ${version}" of CHANGELOG.md at the head of ${branch} is empty. There is nothing to release.`);
  if (problems.length > 0 || !draft || !notes) return { status: 'stopped', line, version, problems };

  // hotfix/: the pull requests of public hotfixes. security/: the public pull requests of a disclosed security fix.
  const open = (await github.openPullRequestsInto(branch)).filter(pull => pull.head.startsWith('hotfix/') || pull.head.startsWith('security/'));
  if (open.length > 0 && !options.confirmOpenPullRequests) {
    return {
      status: 'needs-confirmation',
      line,
      version,
      pullRequests: open.map(({ number, url, title }) => ({ number, url, title })),
      message: `${open.length} hotfix pull request(s) into ${branch} are still open. Their fixes are not in ${tag}. Ask the person to confirm the release without them.`,
    };
  }

  await github.createTag(tag, sha);
  const latest = isNewestLine(config, line);
  const published = await github.publishRelease(draft.id, { tag, name: `OpenCRVS - ${tag}`, body: notes, latest });
  const releaseNotes = await openReleaseNotesPullRequest(config, docs, { version, notes });
  return { status: 'released', line, version, tag, sha, releaseUrl: published.url, latest, releaseNotes };
}

function readVersion(packageJson: string | null): string | null {
  if (!packageJson) return null;
  try {
    const version = (JSON.parse(packageJson) as { version?: unknown }).version;
    return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

/** The release notes files of the documentation: `v2.1.0/releases/release-notes.md`. */
const RELEASE_NOTES = /^v[^/]+\/releases\/release-notes\.md$/;

/** Moves each Markdown heading in the notes down two levels, so that `### Security` goes under `#### v2.0.9`. */
function demoteHeadings(notes: string): string {
  return notes.replace(/^(#{1,4})(\s)/gm, (_, hashes: string, space: string) => `${hashes}##${space}`);
}

/** The section of a patch release in the release notes. */
export function patchNotesBlock(config: Pick<HotfixConfig, 'repository'>, version: string, notes: string): string {
  const { owner, repo } = config.repository;
  const link = `https://github.com/${owner}/${repo}/blob/v${version}/CHANGELOG.md#${changelogAnchor(version)}`;
  return [`#### v${version}`, '', demoteHeadings(notes), '', `**Core changelog:** [**${link}**](${link})`, ''].join('\n');
}

/**
 * Adds the section of a patch release to one release notes file, under the
 * heading `### v<major>.<minor>`. A newer patch goes above the older patches.
 * The first patch goes at the end of the section, before the `***` line.
 * Returns null when the file has no section for the minor version, or when it
 * already has the patch.
 */
export function addPatchNotes(text: string, version: string, block: string): string | null {
  const [major, minor] = version.split('.');
  const lines = text.split('\n');
  const start = lines.findIndex(line => line.trimEnd() === `### v${major}.${minor}`);
  if (start < 0) return null;
  let end = lines.findIndex((line, index) => index > start && /^#{1,3}\s/.test(line));
  if (end < 0) end = lines.length;
  const section = lines.slice(start + 1, end);
  if (section.some(line => line.trimEnd() === `#### v${version}`)) return null;
  const blockLines = block.trimEnd().split('\n');
  const firstPatch = section.findIndex(line => /^####\s+v\d+\.\d+\.\d+\s*$/.test(line));
  if (firstPatch >= 0) {
    lines.splice(start + 1 + firstPatch, 0, ...blockLines, '');
  } else {
    // After the last text of the section: before the `***` line and the empty lines at its end.
    let at = end;
    while (at > start + 1 && (lines[at - 1]!.trim() === '' || lines[at - 1]!.trim() === '***')) at--;
    lines.splice(at, 0, '', ...blockLines);
  }
  return lines.join('\n');
}

export type ReleaseNotesResult = { status: 'opened' | 'updated'; url: string; files: string[] } | { status: 'unchanged'; files: string[]; message: string } | { status: 'failed'; message: string };

/**
 * Opens a pull request in the documentation repository that adds the notes
 * of a patch release to each release notes file that has a section for its
 * minor version. The files repeat the sections of the older versions, so
 * more than one file can change. A person merges the pull request.
 *
 * It can run again without harm: it uses the branch `release-notes/v<version>`,
 * skips a file that already has the patch, and opens no second pull request.
 */
export async function openReleaseNotesPullRequest(
  config: Pick<HotfixConfig, 'repository' | 'documentationRepository'>,
  docs: DocsGithub,
  release: { version: string; notes: string },
  /** Where the release came from, for the description of the pull request. */
  origin = 'when a person released the patch from the hotfix board',
): Promise<ReleaseNotesResult> {
  try {
    const base = await docs.defaultBranch();
    const branch = `release-notes/v${release.version}`;
    const existing = await docs.branchHead(branch);
    const ref = existing ?? (await docs.branchHead(base));
    if (!ref) return { status: 'failed', message: `The documentation repository has no branch ${base}.` };
    const block = patchNotesBlock(config, release.version, release.notes);
    const changes: Array<{ path: string; text: string; sha: string }> = [];
    for (const path of (await docs.releaseNotesFiles(ref)).filter(file => RELEASE_NOTES.test(file)).sort()) {
      const file = await docs.fileAt(path, ref);
      const text = file && addPatchNotes(file.text, release.version, block);
      if (file && text) changes.push({ path, text, sha: file.sha });
    }
    const open = await docs.openPullRequestFrom(branch);
    const { owner, repo } = config.documentationRepository;
    if (changes.length === 0) {
      if (open) return { status: 'updated', url: open.url, files: [] };
      return { status: 'unchanged', files: [], message: `No release notes file in ${owner}/${repo} needs the notes of v${release.version}. A file needs them when it has a section "### v<major>.<minor>" without them.` };
    }
    if (!existing) await docs.createBranch(branch, ref);
    for (const change of changes) {
      await docs.writeFile(change.path, branch, { text: change.text, sha: change.sha, message: `docs: add the release notes of v${release.version} to ${change.path}` });
    }
    const files = changes.map(change => change.path);
    if (open) return { status: 'updated', url: open.url, files };
    const { owner: coreOwner, repo: coreRepo } = config.repository;
    const created = await docs.createPullRequest({
      title: `Release notes of OpenCRVS v${release.version}`,
      head: branch,
      base,
      body: [
        `Adds the release notes of the release [v${release.version}](https://github.com/${coreOwner}/${coreRepo}/releases/tag/v${release.version}) from the section "${release.version}" of CHANGELOG.md.`,
        '',
        'Files:',
        ...files.map(file => `- \`${file}\``),
        '',
        `The factory opened this pull request ${origin}. A person reviews and merges it.`,
      ].join('\n'),
    });
    return { status: 'opened', url: created.url, files };
  } catch (error) {
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

/** A release notes result in one line, for the person. */
export function describeReleaseNotes(result: ReleaseNotesResult, docs: RepositoryRef): string {
  if (result.status === 'failed') return `The release notes pull request in ${docs.owner}/${docs.repo} failed: ${result.message}`;
  if (result.status === 'unchanged') return result.message;
  return `Release notes pull request (${result.status}): ${result.url}`;
}
