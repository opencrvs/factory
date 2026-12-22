import { branchOf, expectedDistTag, formatVersion, parseVersion, toolkitRunTitle, type ReleaseConfig, type Version } from './config.ts';
import type { InfrastructureGithub, NpmRegistry, ReleaseBoardGithub, WorkflowRun } from './github.ts';
import { readInfrastructure } from './infrastructure.ts';
import { readReleasePullRequest } from './review.ts';
import { readPackage, versionFilesProblem } from './scope.ts';

/**
 * Where the toolkit publish of a release is:
 * - `published`: every package is on npm at the version, and countryconfig-template at the head of the branch pins it.
 * - `not-started`: no publish run for the version, and the packages are not on npm.
 * - `waiting-for-approval`: the run waits for a person to approve the npm-publish environment.
 * - `publishing`: the run is going.
 * - `failed`: the last run did not succeed, and the toolkit is not published.
 * - `pin-missing`: the packages are on npm, but the template at the head of the branch does not pin the version.
 */
export type ToolkitState = 'published' | 'not-started' | 'waiting-for-approval' | 'publishing' | 'failed' | 'pin-missing';

export interface ToolkitStatus {
  version: string;
  branch: string;
  head: string | null;
  /** The version in packages/toolkit/package.json at the head of the branch. */
  branchVersion: string | null;
  /** The toolkit version that countryconfig-template pins, and its own version, at the head of the branch. */
  template: { toolkit: string | null; version: string | null };
  packages: Array<{ name: string; published: boolean }>;
  /** The dist-tags of the first package (the toolkit) that point to the version. */
  distTags: string[];
  /** The dist-tag that the workflow gives the version, or null when it refuses the version. */
  expectedDistTag: string | null;
  /** The newest publish run of the version, with its failed jobs when it did not succeed. */
  run: (WorkflowRun & { failedJobs: Array<{ name: string; url: string }> }) | null;
  /** The commit of the workflow that pinned the template to the version, or null. */
  pinCommit: string | null;
  state: ToolkitState;
  /** What to do next, in words. */
  next: string;
  /** The page of the workflow, to start it by hand. */
  workflowUrl: string;
}

export interface ToolkitClients {
  github: ReleaseBoardGithub;
  npm: NpmRegistry;
  /** With it, the publish also stops while the release of opencrvs/infrastructure has a problem. The tools always give it. */
  infrastructure?: InfrastructureGithub;
}

/** Reads where the toolkit publish of a release version is. It changes nothing. */
export async function readToolkitStatus(config: ReleaseConfig, clients: ToolkitClients, versionText: string): Promise<ToolkitStatus> {
  const version = parseVersion(versionText);
  if (!version) throw new Error(`${versionText} is not a release version X.Y.Z.`);
  const text = formatVersion(version);
  const branch = branchOf(version);
  const { github, npm } = clients;
  const { owner, repo } = config.repository;
  const workflowUrl = `https://github.com/${owner}/${repo}/actions/workflows/${config.toolkit.workflow}`;

  const head = await github.branchHead(branch);
  const toolkitPackage = head ? readPackage(await github.fileAt(config.toolkit.packageJson, head)) : null;
  const templatePackage = head ? readPackage(await github.fileAt(config.toolkit.templatePackageJson, head)) : null;
  const template = { toolkit: templatePackage?.dependencies['@opencrvs/toolkit'] ?? null, version: templatePackage?.version ?? null };

  const infos = await Promise.all(config.toolkit.packages.map(async name => ({ name, info: await npm.packageInfo(name) })));
  const packages = infos.map(({ name, info }) => ({ name, published: info?.versions.includes(text) ?? false }));
  const toolkitInfo = infos[0]?.info ?? null;
  const releasedOnNpm = (toolkitInfo?.versions ?? []).map(parseVersion).filter((other): other is Version => other !== null);
  const distTags = Object.entries(toolkitInfo?.distTags ?? {})
    .filter(([, tagged]) => tagged === text)
    .map(([tag]) => tag);

  const title = toolkitRunTitle(text, branch);
  const newest = (await github.workflowRuns(config.toolkit.workflow, branch)).find(run => run.title === title) ?? null;
  const run = newest ? { ...newest, failedJobs: newest.status === 'completed' && newest.conclusion !== 'success' ? await github.failedJobs(newest.id) : [] } : null;
  const pinMessage = `chore: pin @opencrvs/toolkit ${text} in countryconfig-template`;
  const pinCommit = head ? ((await github.commitsTouching(config.toolkit.templatePackageJson, branch)).find(commit => commit.message.startsWith(pinMessage))?.sha ?? null) : null;

  const allPublished = packages.every(entry => entry.published);
  const pinned = template.toolkit === text && template.version === text;
  const state = toolkitState({ allPublished, pinned, run });
  return {
    version: text,
    branch,
    head,
    branchVersion: toolkitPackage?.version ?? null,
    template,
    packages,
    distTags,
    expectedDistTag: expectedDistTag(version, releasedOnNpm),
    run,
    pinCommit,
    state,
    next: nextStep(state, { text, branch, run, workflowUrl }),
    workflowUrl,
  };
}

function toolkitState(input: { allPublished: boolean; pinned: boolean; run: WorkflowRun | null }): ToolkitState {
  const { allPublished, pinned, run } = input;
  if (allPublished && pinned) return 'published';
  if (run && run.status !== 'completed') return run.status === 'waiting' ? 'waiting-for-approval' : 'publishing';
  if (allPublished) return 'pin-missing';
  if (run && run.conclusion !== 'success') return 'failed';
  return 'not-started';
}

function nextStep(state: ToolkitState, input: { text: string; branch: string; run: WorkflowRun | null; workflowUrl: string }): string {
  const { text, branch, run, workflowUrl } = input;
  switch (state) {
    case 'published':
      return `The toolkit ${text} is on npm and countryconfig-template on ${branch} pins it. Release with release_publish.`;
    case 'not-started':
      return `Start the publish with release_toolkit_publish.`;
    case 'waiting-for-approval':
      return `A person must approve the npm-publish environment of ${run!.url}.`;
    case 'publishing':
      return `The publish run ${run!.url} is going. Wait for it.`;
    case 'failed':
      return `The publish run ${run?.url ?? ''} did not succeed. Look at its failed jobs, then start it again with release_toolkit_publish.`;
    case 'pin-missing':
      return run && run.conclusion !== 'success'
        ? `The packages are on npm, but the run ${run.url} did not pin countryconfig-template. A person re-runs its failed jobs.`
        : `The packages are on npm, but countryconfig-template on ${branch} does not pin ${text}. Start the publish again with release_toolkit_publish: it only pins the template. Or a person starts ${workflowUrl} with ref ${branch} and version ${text}.`;
  }
}

export type ToolkitPublishResult =
  | { status: 'started'; message: string; toolkit: ToolkitStatus }
  | { status: 'unchanged'; message: string; toolkit: ToolkitStatus }
  | { status: 'stopped'; message: string; toolkit: ToolkitStatus }
  | { status: 'forbidden'; message: string; workflowUrl: string; inputs: Record<string, string>; toolkit: ToolkitStatus };

/**
 * Starts publish-toolkit-to-npm.yml for a release version on the branch of its
 * line, when no run of the version is going and the toolkit is not published.
 * Like the tag, the toolkit goes out only from what people reviewed: the
 * release pull request is merged, and the branch did not change after it
 * except for the pin of the toolkit. The version files at the head of the
 * branch must be for the version (see versionFileMismatches), and the release
 * of opencrvs/infrastructure must have no problem, as for the tag after it. A
 * person must approve the npm-publish environment before anything reaches
 * npm. The workflow then pins countryconfig-template on the branch.
 */
export async function publishToolkit(config: ReleaseConfig, clients: ToolkitClients, versionText: string): Promise<ToolkitPublishResult> {
  const toolkit = await readToolkitStatus(config, clients, versionText);
  if (toolkit.state === 'published' || toolkit.state === 'waiting-for-approval' || toolkit.state === 'publishing') {
    return { status: 'unchanged', message: toolkit.next, toolkit };
  }
  if (!toolkit.head) return { status: 'stopped', message: `The branch ${toolkit.branch} does not exist.`, toolkit };
  const review = await readReleasePullRequest(config, clients.github, toolkit.version, toolkit.head);
  if (!review.reviewed) return { status: 'stopped', message: review.problem ?? 'People did not merge the release pull request.', toolkit };
  const rootVersion = readPackage(await clients.github.fileAt('package.json', toolkit.head))?.version ?? null;
  if (rootVersion !== toolkit.version) {
    return { status: 'stopped', message: `package.json at the head of ${toolkit.branch} has the version ${rootVersion ?? '(none)'}, not ${toolkit.version}.`, toolkit };
  }
  // The toolkit takes the countryconfig-template Tiltfile to npm, and the tag needs the charts at the version.
  const versionFiles = await versionFilesProblem(clients.github, { version: toolkit.version, branch: toolkit.branch, head: toolkit.head });
  if (versionFiles) return { status: 'stopped', message: versionFiles, toolkit };
  if (clients.infrastructure) {
    const infrastructure = await readInfrastructure(config, clients.infrastructure, { version: toolkit.version });
    if (infrastructure.problems.length > 0) return { status: 'stopped', message: infrastructure.problems.join(' '), toolkit };
  }
  if (!toolkit.expectedDistTag) {
    return { status: 'stopped', message: `npm has a newer release of the line of ${toolkit.version}, so the workflow gives it no dist-tag and refuses it.`, toolkit };
  }
  const inputs = { ref: toolkit.branch, version: toolkit.version };
  const dispatched = await clients.github.dispatchWorkflow(config.toolkit.workflow, toolkit.branch, inputs);
  if (!dispatched.ok) {
    return {
      status: 'forbidden',
      message: `GitHub refused to start ${config.toolkit.workflow} (${dispatched.status}): the Factory GitHub App needs Actions: write on ${config.repository.owner}/${config.repository.repo}. A person starts the workflow by hand on the branch ${toolkit.branch} with ref ${toolkit.branch} and version ${toolkit.version}.`,
      workflowUrl: toolkit.workflowUrl,
      inputs,
      toolkit,
    };
  }
  return {
    status: 'started',
    message: `Started ${config.toolkit.workflow} for ${toolkit.version} (dist-tag ${toolkit.expectedDistTag}). A person must approve the npm-publish environment of the run "${toolkitRunTitle(toolkit.version, toolkit.branch)}" at ${toolkit.workflowUrl}.`,
    toolkit,
  };
}
