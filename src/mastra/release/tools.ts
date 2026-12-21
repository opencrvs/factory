import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { repositoryName } from '../hotfix/config.ts';
import type { DocsGithub } from '../hotfix/release.ts';
import type { BoundCard } from '../hotfix/tools.ts';
import { versionOfReleaseTitle, type ReleaseConfig } from './config.ts';
import type { NpmRegistry, ReleaseBoardGithub } from './github.ts';
import { publishVersion, type PublishResult } from './publish.ts';
import { readScope, type ReleaseScope } from './scope.ts';
import { publishToolkit, readToolkitStatus, type ToolkitPublishResult, type ToolkitStatus } from './toolkit.ts';

export interface ReleaseToolsOptions {
  config: ReleaseConfig;
  github: ReleaseBoardGithub;
  docs: DocsGithub;
  npm: NpmRegistry;
  boardKey: string;
  /** The phase in which the tools that change something work. */
  phases: { release: string };
  /** The card of the session that calls the tool, or null when the session works on no card. */
  cardOf: (requestContext: RequestContext | undefined) => Promise<BoundCard | null>;
}

/** The release card of a session: its version and the number of its issue. */
interface ReleaseCard {
  version: string;
  issue: number;
}

/** The number of the issue of a card, when the issue is in the repository of the releases. */
function issueNumberOf(card: BoundCard, config: ReleaseConfig): number | null {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/.exec(card.issueUrl ?? '');
  if (!match || `${match[1]}/${match[2]}`.toLowerCase() !== repositoryName(config.repository).toLowerCase()) return null;
  return Number(match[3]);
}

/** The release card of the session, or the reason why the session cannot call the tool. */
export function releaseCardOf(card: BoundCard | null, options: Pick<ReleaseToolsOptions, 'boardKey' | 'config'>, need: { stages: readonly string[]; version: string }): ReleaseCard | string {
  if (!card || card.board !== options.boardKey) return 'Only the session of a card on the release board can call this tool.';
  if (!card.stage || !need.stages.includes(card.stage)) return `The card is in "${card.stage ?? 'no phase'}". This tool works only in: ${need.stages.join(', ')}.`;
  const issue = issueNumberOf(card, options.config);
  if (issue === null) return `The card is not an issue of ${repositoryName(options.config.repository)}. Open an issue "Release <version>" there.`;
  const version = versionOfReleaseTitle(card.title);
  if (!version) return `The card title "${card.title}" names no version. Name the issue "Release <version>", for example "Release 2.1.5".`;
  if (version !== need.version) return `The card title "${card.title}" names the version ${version}, not ${need.version}.`;
  return { version, issue };
}

/** The release issue of the card, when the session works a card on the release board. Read-only tools leave it out of the scope. */
function releaseIssueOf(card: BoundCard | null, options: ReleaseToolsOptions): number | null {
  return card && card.board === options.boardKey ? issueNumberOf(card, options.config) : null;
}

export async function scopeTool(options: ReleaseToolsOptions, card: BoundCard | null, version: string): Promise<ReleaseScope> {
  return readScope(options.config, options.github, { version, releaseIssue: releaseIssueOf(card, options) });
}

export async function toolkitStatusTool(options: ReleaseToolsOptions, version: string): Promise<ToolkitStatus> {
  return readToolkitStatus(options.config, options, version);
}

export async function toolkitPublishTool(options: ReleaseToolsOptions, card: BoundCard | null, version: string): Promise<ToolkitPublishResult | { status: 'refused'; message: string }> {
  const release = releaseCardOf(card, options, { stages: [options.phases.release], version });
  if (typeof release === 'string') return { status: 'refused', message: release };
  return publishToolkit(options.config, options, release.version);
}

export async function publishTool(
  options: ReleaseToolsOptions,
  card: BoundCard | null,
  input: { version: string; confirmOpenPullRequests?: boolean },
): Promise<PublishResult | { status: 'refused'; message: string }> {
  const release = releaseCardOf(card, options, { stages: [options.phases.release], version: input.version });
  if (typeof release === 'string') return { status: 'refused', message: release };
  return publishVersion(options.config, options, { version: release.version, releaseIssue: release.issue, confirmOpenPullRequests: input.confirmOpenPullRequests });
}

/** The agent tools of the release board. ReleaseIntegration gives them to every session. The tools that change something refuse a call from a session of another card. */
export function createReleaseTools(options: ReleaseToolsOptions) {
  const core = repositoryName(options.config.repository);
  const projects = options.config.projects.map(project => project.name).join(' and ');
  const versionInput = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/).describe('The release version X.Y.Z, for example 2.1.5. It must be the version in the card title.') });
  const card = (context: { requestContext?: RequestContext } | undefined) => options.cardOf(context?.requestContext);
  return {
    release_scope: createTool({
      id: 'release_scope',
      description: [
        `Read what a release of ${core} contains and what blocks it: the kind (the next patch of a line, or the first release X.Y.0 of a new line), the branch release/X.Y.x and its version,`,
        `the tickets of the milestone X.Y.Z with their Status on the ${projects} projects and their pull requests, the changelog section "## X.Y.Z" and the open pull requests into the branch.`,
        `A ticket is done when its Status is ${options.config.doneStatus} on each project. Returns problems (they block the release) and notes (they do not). The release issue of the card is never a ticket. It changes nothing.`,
      ].join(' '),
      inputSchema: versionInput,
      execute: async (input, context) => scopeTool(options, await card(context), input.version),
    }),
    release_toolkit_status: createTool({
      id: 'release_toolkit_status',
      description: [
        `Read where the toolkit publish of a release version is: the toolkit version on release/X.Y.x, the packages on npm (${options.config.toolkit.packages.join(', ')}), their dist-tags,`,
        `the version that countryconfig-template pins at the head of the branch, and the newest run of ${options.config.toolkit.workflow} for the version.`,
        'Returns the state (published, not-started, waiting-for-approval, publishing, failed or pin-missing) and the next step. It changes nothing.',
      ].join(' '),
      inputSchema: versionInput,
      execute: async input => toolkitStatusTool(options, input.version),
    }),
    release_toolkit_publish: createTool({
      id: 'release_toolkit_publish',
      description: [
        `Start ${options.config.toolkit.workflow} for the version of the card on release/X.Y.x: it publishes the toolkit packages to npm after a person approves the npm-publish environment, and then pins countryconfig-template on the branch.`,
        'It starts nothing while a run of the version is going or when the toolkit is already published. Publishing to npm cannot be undone.',
        'Only the session of a release card in Release can call it.',
      ].join(' '),
      inputSchema: versionInput,
      execute: async (input, context) => toolkitPublishTool(options, await card(context), input.version),
    }),
    release_publish: createTool({
      id: 'release_publish',
      description: [
        'Release the version of the card: check the tickets, the changelog, the draft release and the toolkit again, make the tag vX.Y.Z on the head of release/X.Y.x,',
        'publish the draft release with the changelog section as its notes, close each done ticket of the milestone with a comment and then the milestone, and open the release notes pull request in the documentation repository.',
        'Returns needs-confirmation, with the open pull requests into the branch, until the person confirms. When the release is already published, it only closes the milestone and opens the release notes pull request.',
        'Only the session of a release card in Release can call it.',
      ].join(' '),
      inputSchema: versionInput.extend({
        confirmOpenPullRequests: z.boolean().optional().describe('Set it only after the person confirmed the release, although pull requests into the branch are still open.'),
      }),
      execute: async (input, context) => publishTool(options, await card(context), input),
    }),
  };
}
