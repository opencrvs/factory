import { RELEASE_CONFIG } from './config.ts';
import type { BranchPullRequest, Comparison, DispatchResult, InfrastructureGithub, Milestone, MilestoneIssue, NpmRegistry, ReleaseBoardGithub, WorkflowRun } from './github.ts';

export const CONFIG = RELEASE_CONFIG;

export const CHANGELOG_215 = [
  '# Changelog',
  '',
  '## 2.1.5',
  '',
  '### Bug fixes',
  '',
  '- Time field fills in 01:00. [#14690](https://github.com/opencrvs/opencrvs-core/issues/14690)',
  '- Upgrade from 2.0 to 2.1. [#14513](https://github.com/opencrvs/opencrvs-core/pull/14513)',
  '- Add an alert when a server needs a restart.',
  '- Faster record tab. #14620',
  '',
  '## 2.1.4',
  '',
  '- Old.',
  '',
].join('\n');

/** charts/<chart>/Chart.yaml at a version. */
export function chartYaml(name: string, version: string): string {
  return ['apiVersion: v2', `name: ${name}`, `description: The ${name} chart`, 'type: application', `version: ${version}`, `appVersion: ${version}`, ''].join('\n');
}

/** charts/opencrvs-services/values.yaml. init-release.yml does not change the deprecated image tag of 1.9 or the tags in the comments. */
export function servicesValues(platformTag: string, countryconfigTag = platformTag): string {
  return [
    '# OpenCRVS core image tag:',
    '# Deprecated: use platform.tag instead.',
    'image:',
    '  tag: v1.9.12',
    '',
    'platform:',
    '  # Default tag for all OpenCRVS images.',
    `  tag: ${platformTag}`,
    '  repository: ghcr.io/opencrvs',
    '',
    'auth:',
    '  image:',
    '    name: ocrvs-auth',
    '    # tag: v2.0.0',
    '',
    'countryconfig:',
    '  image:',
    '    name: opencrvs/ocrvs-countryconfig',
    `    tag: ${countryconfigTag}`,
    '  port: 3040',
    '',
  ].join('\n');
}

/** charts/dependencies/values.yaml. With a null tag, it has no utilities image, like release/2.0.x. */
export function dependenciesValues(utilitiesTag: string | null): string {
  return [
    'postgres:',
    '  image:',
    '    repository: postgres',
    '    tag: 17.6',
    '',
    ...(utilitiesTag === null ? [] : ['utilities:', '  image:', '    repository: ghcr.io/opencrvs/ocrvs-utilities', `    tag: ${utilitiesTag}`, '']),
  ].join('\n');
}

/** packages/countryconfig-template/Tiltfile with its defaults. */
export function tiltfile(coreImagesTag: string, coreRef: string): string {
  return [
    '# OpenCRVS core images tag:',
    `core_images_tag = os.getenv("OPENCRVS_CORE_IMAGE_TAG", "${coreImagesTag}")`,
    '',
    `core_ref = os.getenv("OPENCRVS_CORE_REF", "${coreRef}")`,
    '',
  ].join('\n');
}

/** An issue of the milestone that is Completed on both projects. */
export function doneIssue(number: number, overrides: Partial<MilestoneIssue> = {}): MilestoneIssue {
  return {
    number,
    title: `Ticket ${number}`,
    url: `https://github.com/opencrvs/opencrvs-core/issues/${number}`,
    state: 'open',
    stateReason: null,
    projects: [
      { owner: 'opencrvs', number: 14, status: 'Completed' },
      { owner: 'opencrvs', number: 4, status: 'Completed' },
    ],
    pullRequests: [],
    ...overrides,
  };
}

/** The issue "Release 2.1.5". It is in the milestone, like #14804. */
export const RELEASE_ISSUE = 14804;

/**
 * A fake of opencrvs-core on the day of a 2.1.5 release: release/2.1.x is at
 * 2.1.5 (also its charts and its Tiltfile) and pins the toolkit 2.1.5, v2.1.4
 * is the latest tag, the draft release
 * v2.1.5 exists, the milestone 2.1.5 has two done tickets and the release
 * issue, and people merged the release pull request #14900 at the head of the
 * branch. It records each call that changes something.
 */
export class FakeReleaseCore implements ReleaseBoardGithub {
  branches = new Map<string, string>([['release/2.1.x', 'sha-21x']]);
  files = new Map<string, string>([
    ['sha-21x:package.json', JSON.stringify({ name: 'opencrvs', version: '2.1.5' })],
    ['sha-21x:CHANGELOG.md', CHANGELOG_215],
    ['sha-21x:packages/toolkit/package.json', JSON.stringify({ name: '@opencrvs/toolkit', version: '2.1.5' })],
    ['sha-21x:packages/countryconfig-template/package.json', JSON.stringify({ version: '2.1.5', dependencies: { '@opencrvs/toolkit': '2.1.5' } })],
    ['sha-21x:packages/countryconfig-template/Tiltfile', tiltfile('v2.1.5', 'release/2.1.x')],
    ['sha-21x:charts/dependencies/Chart.yaml', chartYaml('opencrvs-dependencies-chart', 'v2.1.5')],
    ['sha-21x:charts/dependencies/values.yaml', dependenciesValues('v2.1.5')],
    ['sha-21x:charts/opencrvs-mosip/Chart.yaml', chartYaml('opencrvs-mosip', 'v2.1.5')],
    ['sha-21x:charts/opencrvs-services/Chart.yaml', chartYaml('opencrvs-services', 'v2.1.5')],
    ['sha-21x:charts/opencrvs-services/values.yaml', servicesValues('v2.1.5')],
  ]);
  tags = new Set(['v2.0.8', 'v2.1.3', 'v2.1.4', 'v2.2.0-beta']);
  drafts = new Map<string, { id: number; name: string }>([['v2.1.5', { id: 15, name: 'OpenCRVS - v2.1.5' }]]);
  releases = new Map<string, { url: string; body: string }>();
  openPulls = new Map<string, Array<{ number: number; url: string; title: string; head: string }>>();
  milestones: Milestone[] = [{ number: 92, title: '2.1.5', url: 'https://github.com/opencrvs/opencrvs-core/milestone/92', state: 'open' }];
  issues = new Map<number, MilestoneIssue[]>([
    [
      92,
      [
        doneIssue(14690),
        doneIssue(14342, { pullRequests: [{ number: 14513, url: 'https://github.com/opencrvs/opencrvs-core/pull/14513', state: 'merged', base: 'release/2.1.x' }] }),
        doneIssue(RELEASE_ISSUE, { title: 'Release 2.1.5', projects: [{ owner: 'opencrvs', number: 4, status: 'Triage' }] }),
      ],
    ],
  ]);
  milestonePulls = new Map<number, Array<{ number: number; url: string }>>();
  comments = new Map<number, string[]>();
  runs: WorkflowRun[] = [];
  jobs = new Map<number, Array<{ name: string; url: string }>>();
  pinCommits: Array<{ sha: string; message: string }> = [];
  dispatch: DispatchResult = { ok: true };
  /** The pull requests by `head→base`, newest first. */
  pulls = new Map<string, BranchPullRequest[]>([
    ['release-pr/2.1.5→release/2.1.x', [{ number: 14900, url: 'https://github.com/opencrvs/opencrvs-core/pull/14900', state: 'merged', mergeCommit: 'sha-21x' }]],
  ]);
  /** The comparisons by `base...head`. Without an entry, two different refs compare as `ahead` with no commits and no files. */
  comparisons = new Map<string, Comparison>();
  bodies = new Map<number, string>();
  commitCount = 0;
  calls: string[] = [];

  async branchHead(branch: string) {
    return this.branches.get(branch) ?? null;
  }
  async fileAt(path: string, ref: string) {
    return this.files.get(`${ref}:${path}`) ?? null;
  }
  async foldersIn(path: string, ref: string) {
    const prefix = `${ref}:${path}/`;
    const folders = new Set<string>();
    for (const key of this.files.keys()) {
      const rest = key.startsWith(prefix) ? key.slice(prefix.length) : '';
      if (rest.includes('/')) folders.add(rest.slice(0, rest.indexOf('/')));
    }
    return [...folders].sort();
  }
  async readable() {
    return true;
  }
  async releasedVersions() {
    return [...this.tags].map(tag => /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1]).filter((version): version is string => Boolean(version));
  }
  async tagExists(tag: string) {
    return this.tags.has(tag);
  }
  async draftRelease(tag: string) {
    return this.drafts.get(tag) ?? null;
  }
  async publishedRelease(tag: string) {
    return this.releases.get(tag) ?? null;
  }
  async openPullRequestsInto(base: string) {
    return this.openPulls.get(base) ?? [];
  }
  async createTag(tag: string, sha: string) {
    this.calls.push(`tag ${tag} ${sha}`);
    this.tags.add(tag);
  }
  published: Array<{ id: number; tag: string; name: string; body: string; latest: boolean }> = [];
  async publishRelease(id: number, release: { tag: string; name: string; body: string; latest: boolean }) {
    this.calls.push(`publish ${id}`);
    this.published.push({ id, ...release });
    const url = `https://github.com/opencrvs/opencrvs-core/releases/tag/${release.tag}`;
    this.releases.set(release.tag, { url, body: release.body });
    this.drafts.delete(release.tag);
    return { url };
  }
  async milestone(version: string) {
    return this.milestones.find(milestone => milestone.title === version || milestone.title === `v${version}`) ?? null;
  }
  async milestoneIssues(milestone: number) {
    return this.issues.get(milestone) ?? [];
  }
  async milestoneOpenPullRequests(milestone: number) {
    return this.milestonePulls.get(milestone) ?? [];
  }
  async factoryComments(issue: number) {
    return this.comments.get(issue) ?? [];
  }
  async comment(issue: number, body: string) {
    this.calls.push(`comment #${issue}`);
    this.comments.set(issue, [...(this.comments.get(issue) ?? []), body]);
  }
  async closeIssue(issue: number) {
    this.calls.push(`close #${issue}`);
    for (const list of this.issues.values()) {
      const found = list.find(entry => entry.number === issue);
      if (found) {
        found.state = 'closed';
        found.stateReason = 'completed';
      }
    }
  }
  async closeMilestone(number: number) {
    this.calls.push(`close milestone ${number}`);
    const found = this.milestones.find(milestone => milestone.number === number);
    if (found) found.state = 'closed';
  }
  async workflowRuns() {
    return this.runs;
  }
  async failedJobs(runId: number) {
    return this.jobs.get(runId) ?? [];
  }
  async dispatchWorkflow(workflow: string, ref: string, inputs: Record<string, string>) {
    this.calls.push(`dispatch ${workflow} ${ref} ${JSON.stringify(inputs)}`);
    return this.dispatch;
  }
  async commitsTouching() {
    return this.pinCommits;
  }
  async compare(base: string, head: string): Promise<Comparison> {
    return this.comparisons.get(`${base}...${head}`) ?? { status: base === head ? 'identical' : 'ahead', aheadBy: 0, commits: [], files: [] };
  }
  async pullRequestsFrom(head: string, base: string) {
    return this.pulls.get(`${head}→${base}`) ?? [];
  }
  async updatePullRequestBody(number: number, body: string) {
    this.calls.push(`body #${number}`);
    this.bodies.set(number, body);
  }
  async commitToBranch(branch: string, parent: string, message: string, files: Record<string, string>) {
    const sha = `commit-${++this.commitCount}`;
    this.calls.push(`commit ${branch} ${parent} ${message} [${Object.keys(files).join(', ')}]`);
    for (const [key, text] of [...this.files]) if (key.startsWith(`${parent}:`)) this.files.set(`${sha}:${key.slice(parent.length + 1)}`, text);
    for (const [path, text] of Object.entries(files)) this.files.set(`${sha}:${path}`, text);
    this.branches.set(branch, sha);
    return sha;
  }
}

export const INFRASTRUCTURE_CHANGELOG = [
  '# Changelog',
  '',
  '## 2.1.5',
  '',
  '### Improvements',
  '',
  '- **An alert tells you when a server needs a restart.** [#473](https://github.com/opencrvs/infrastructure/pull/473)',
  '',
  '## 2.1.4',
  '',
  '- Old.',
  '',
].join('\n');

/** The version files of opencrvs/infrastructure at a commit, as its init-release.yml sets them for a version. */
export function infrastructureVersionFiles(sha: string, version: string): Array<[string, string]> {
  const tag = `v${version}`;
  return [
    [`${sha}:package.json`, JSON.stringify({ name: 'opencrvs-infrastructure', version }, null, 2)],
    [
      `${sha}:.github/workflows/deploy-opencrvs.yml`,
      [
        'on:',
        '  workflow_call:',
        '    inputs:',
        '      core-image-tag:',
        '        type: string',
        '      countryconfig-image-tag:',
        '        type: string',
        '  workflow_dispatch:',
        '    inputs:',
        '      core-image-tag:',
        '        description: The tag of the core images',
        `        default: "${tag}"`,
        '      countryconfig-image-tag:',
        '        description: The tag of the countryconfig image',
        `        default: "${tag}"`,
        'env:',
        `  OPENCRVS_CHART_VERSION: "${tag}"`,
        'jobs:',
        '  deploy:',
        '    with:',
        '      core-image-tag: ${{ inputs.core-image-tag }}',
        '',
      ].join('\n'),
    ],
    [`${sha}:.github/workflows/deploy-dependencies.yml`, ['env:', `  DEPENDENCIES_CHART_VERSION: "${tag}"`, ''].join('\n')],
  ];
}

/**
 * A fake of opencrvs/infrastructure on the day of a 2.1.5 release:
 * release/2.1.x is at 2.1.5 with its changelog section, v2.1.4 is the latest
 * tag and the draft release v2.1.5 exists. It records each call that changes
 * something.
 */
export class FakeInfrastructure implements InfrastructureGithub {
  canRead = true;
  /** The error of createTag, for example a 403 when the app cannot write the repository. */
  tagError: (Error & { status?: number }) | null = null;
  branches = new Map<string, string>([['release/2.1.x', 'infra-21x']]);
  files = new Map<string, string>([['infra-21x:CHANGELOG.md', INFRASTRUCTURE_CHANGELOG], ...infrastructureVersionFiles('infra-21x', '2.1.5')]);
  tags = new Set(['v2.0.8', 'v2.1.3', 'v2.1.4']);
  drafts = new Map<string, { id: number; name: string }>([['v2.1.5', { id: 25, name: 'OpenCRVS - v2.1.5' }]]);
  releases = new Map<string, { url: string; body: string }>();
  published: Array<{ id: number; tag: string; name: string; body: string; latest: boolean }> = [];
  calls: string[] = [];

  async readable() {
    return this.canRead;
  }
  async branchHead(branch: string) {
    return this.branches.get(branch) ?? null;
  }
  async fileAt(path: string, ref: string) {
    return this.files.get(`${ref}:${path}`) ?? null;
  }
  async releasedVersions() {
    return [...this.tags].map(tag => /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1]).filter((version): version is string => Boolean(version));
  }
  async tagExists(tag: string) {
    return this.tags.has(tag);
  }
  async draftRelease(tag: string) {
    return this.drafts.get(tag) ?? null;
  }
  async publishedRelease(tag: string) {
    return this.releases.get(tag) ?? null;
  }
  async createTag(tag: string, sha: string) {
    if (this.tagError) throw this.tagError;
    this.calls.push(`tag ${tag} ${sha}`);
    this.tags.add(tag);
    for (const [key, text] of [...this.files]) if (key.startsWith(`${sha}:`)) this.files.set(`${tag}:${key.slice(sha.length + 1)}`, text);
  }
  async publishRelease(id: number, release: { tag: string; name: string; body: string; latest: boolean }) {
    this.calls.push(`publish ${id}`);
    this.published.push({ id, ...release });
    const url = `https://github.com/opencrvs/infrastructure/releases/tag/${release.tag}`;
    this.releases.set(release.tag, { url, body: release.body });
    this.drafts.delete(release.tag);
    return { url };
  }
}

/** A fake npm registry. By default the three packages are on npm at 2.1.4 and 2.1.5. */
export class FakeNpm implements NpmRegistry {
  packages = new Map<string, { versions: string[]; distTags: Record<string, string> }>(
    ['@opencrvs/toolkit', '@opencrvs/create-countryconfig', '@opencrvs/mosip'].map(name => [name, { versions: ['2.0.8', '2.1.4', '2.1.5'], distTags: { latest: '2.1.5', 'v2.0-latest': '2.0.8' } }]),
  );
  async packageInfo(name: string) {
    return this.packages.get(name) ?? null;
  }
  /** The toolkit 2.1.5 is not on npm yet. */
  withoutRelease(): this {
    for (const info of this.packages.values()) {
      info.versions = info.versions.filter(version => version !== '2.1.5');
      info.distTags = { ...info.distTags, latest: '2.1.4' };
    }
    return this;
  }
}
