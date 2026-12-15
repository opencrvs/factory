import type { HotfixConfig } from './config.ts';
import type { HotfixGithub, LinkedBranchResult } from './github.ts';
import type { DocsGithub } from './release.ts';
import type { HotfixPullRequest } from './status.ts';

/** The example configuration of the spec. */
export const CONFIG: HotfixConfig = {
  repository: { owner: 'opencrvs', repo: 'opencrvs-core' },
  supportedLines: ['2.0.x', '2.1.x'],
  finalTarget: 'develop',
  documentationRepository: { owner: 'opencrvs', repo: 'documentation' },
  securityLabel: 'security',
};

export const CHANGELOG_209 = [
  '# Changelog',
  '',
  '## 2.0.9',
  '',
  '### Bug fixes',
  '',
  '- Fixes the thing. [#14194](https://github.com/opencrvs/opencrvs-core/issues/14194)',
  '',
  '## 2.0.8',
  '',
  '### Security',
  '',
  '- Fixes three security vulnerabilities. Details will be published in security advisories.',
  '',
].join('\n');

export function pull(overrides: Partial<HotfixPullRequest> & Pick<HotfixPullRequest, 'number' | 'base' | 'head'>): HotfixPullRequest {
  return {
    url: `https://github.com/opencrvs/opencrvs-core/pull/${overrides.number}`,
    state: 'open',
    title: 'Fix the thing',
    mergeCommitSha: null,
    ...overrides,
  };
}

/** A fake of the repository of the release lines. It records each call that changes something. */
export class FakeCore implements HotfixGithub {
  branches = new Map<string, string>([
    ['release/2.0.x', 'sha-20x'],
    ['release/2.1.x', 'sha-21x'],
    ['develop', 'sha-develop'],
  ]);
  files = new Map<string, string>([
    ['sha-20x:package.json', JSON.stringify({ name: 'opencrvs', version: '2.0.9' })],
    ['sha-20x:CHANGELOG.md', CHANGELOG_209],
  ]);
  issues = new Map<number, { number: number; labels: string[]; body: string | null }>();
  comments = new Map<number, string[]>();
  pulls: HotfixPullRequest[] = [];
  commits = new Map<string, { sha: string; message: string; parents: string[] }>();
  pullCommits = new Map<number, Array<{ sha: string; message: string }>>();
  tags = new Set<string>();
  drafts = new Map<string, { id: number; name: string }>([['v2.0.9', { id: 7, name: 'OpenCRVS - v2.0.9' }]]);
  calls: string[] = [];
  published: Array<{ id: number; tag: string; name: string; body: string; latest: boolean }> = [];

  async branchExists(branch: string) {
    return this.branches.has(branch);
  }
  /** The branches that GitHub links to each issue. */
  linked = new Map<number, string[]>();
  async linkedBranch(issue: number, branch: string, from: string): Promise<LinkedBranchResult> {
    if (this.branches.has(branch)) return { status: 'exists', linked: (this.linked.get(issue) ?? []).includes(branch) };
    const sha = this.branches.get(from);
    if (!sha) return { status: 'failed', message: `No branch ${from}` };
    this.calls.push(`linked branch ${branch} from ${from} for #${issue}`);
    this.branches.set(branch, sha);
    this.linked.set(issue, [...(this.linked.get(issue) ?? []), branch]);
    return { status: 'created', sha };
  }
  async getIssue(number: number) {
    return this.issues.get(number) ?? null;
  }
  async factoryComments(issue: number) {
    return this.comments.get(issue) ?? [];
  }
  async comment(issue: number, body: string) {
    this.calls.push(`comment #${issue}`);
    this.comments.set(issue, [...(this.comments.get(issue) ?? []), body]);
    return { url: `https://github.com/opencrvs/opencrvs-core/issues/${issue}#comment-${this.calls.length}` };
  }
  async pullRequestsFrom(head: string) {
    return this.pulls.filter(entry => entry.head === head);
  }
  async pullRequestCommits(number: number) {
    return this.pullCommits.get(number) ?? [];
  }
  async getCommit(sha: string) {
    const commit = this.commits.get(sha);
    if (!commit) throw new Error(`No commit ${sha}`);
    return commit;
  }
  async branchHead(branch: string) {
    const sha = this.branches.get(branch);
    if (!sha) throw new Error(`No branch ${branch}`);
    return sha;
  }
  async fileAt(path: string, ref: string) {
    return this.files.get(`${ref}:${path}`) ?? null;
  }
  async tagExists(tag: string) {
    return this.tags.has(tag);
  }
  async draftRelease(tag: string) {
    return this.drafts.get(tag) ?? null;
  }
  async openPullRequestsInto(base: string) {
    return this.pulls.filter(entry => entry.base === base && entry.state === 'open').map(({ number, url, title, head }) => ({ number, url, title, head }));
  }
  async createTag(tag: string, sha: string) {
    this.calls.push(`tag ${tag} ${sha}`);
    this.tags.add(tag);
  }
  async publishRelease(id: number, release: { tag: string; name: string; body: string; latest: boolean }) {
    this.calls.push(`publish ${id}`);
    this.published.push({ id, ...release });
    return { url: `https://github.com/opencrvs/opencrvs-core/releases/tag/${release.tag}` };
  }
}

export const RELEASE_NOTES_21 = [
  '# Release notes',
  '',
  '## Releases',
  '',
  '### v2.1',
  '',
  '**Core changelog:** link',
  '',
  '#### **Key highlights**',
  '',
  '* Something.',
  '',
  '***',
  '',
  '### v2.0',
  '',
  '**Release date: 25th of June 2026**',
  '',
  '#### Improvements',
  '',
  '* Faster.',
  '',
].join('\n');

/** A fake of the documentation repository. */
export class FakeDocs implements DocsGithub {
  branches = new Map<string, string>([['master', 'docs-sha']]);
  files = new Map<string, { text: string; sha: string }>([
    ['docs-sha:v2.1.0/releases/release-notes.md', { text: RELEASE_NOTES_21, sha: 'blob-21' }],
    ['docs-sha:v2.0.0/releases/release-notes.md', { text: RELEASE_NOTES_21.slice(RELEASE_NOTES_21.indexOf('### v2.0')), sha: 'blob-20' }],
    ['docs-sha:v1.9.0/releases/release-notes.md', { text: '# Release notes\n\n### v1.9\n\n* Old.\n', sha: 'blob-19' }],
  ]);
  written = new Map<string, string>();
  pulls: Array<{ number: number; url: string; head: string; title: string; body: string; base: string }> = [];
  calls: string[] = [];

  async defaultBranch() {
    return 'master';
  }
  async branchHead(branch: string) {
    return this.branches.get(branch) ?? null;
  }
  async releaseNotesFiles() {
    return ['v1.9.0/releases/release-notes.md', 'v2.0.0/releases/release-notes.md', 'v2.1.0/releases/release-notes.md', 'v2.2.0/releases/release-notes.md'];
  }
  async fileAt(path: string, ref: string) {
    // The branch of the pull request has the files that the factory wrote, and the other files of master.
    const written = this.written.get(path);
    if (written !== undefined && ref === 'branch-sha') return { text: written, sha: `written-${path}` };
    return this.files.get(`docs-sha:${path}`) ?? null;
  }
  async createBranch(branch: string, sha: string) {
    this.calls.push(`branch ${branch} from ${sha}`);
    this.branches.set(branch, 'branch-sha');
  }
  async writeFile(path: string, branch: string, change: { text: string; sha: string; message: string }) {
    this.calls.push(`write ${branch} ${path}`);
    this.written.set(path, change.text);
  }
  async openPullRequestFrom(branch: string) {
    const found = this.pulls.find(entry => entry.head === branch);
    return found ? { number: found.number, url: found.url } : null;
  }
  async createPullRequest(pullRequest: { title: string; body: string; head: string; base: string }) {
    this.calls.push(`pull ${pullRequest.head}`);
    const number = 100 + this.pulls.length;
    const created = { number, url: `https://github.com/opencrvs/documentation/pull/${number}`, ...pullRequest };
    this.pulls.push(created);
    return { number, url: created.url };
  }
}
