import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { createTool } from '@mastra/core/tools';
import type { FactoryIntegration, IntegrationTools } from '@mastra/factory';
import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { getFactorySessionAddress } from '@mastra/factory/rules/binding-context';
import { z } from 'zod';

import type { SessionAddress } from './approver-review';

const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/;
const STATUS_FIELD = 'Status';

/**
 * The parts of Factory's storage that the tool reads. The real type is
 * WorkItemsStorage in `@mastra/factory`. It is not a public API, so a Factory
 * upgrade can change it.
 */
export interface IssueCardStore {
  findActiveRunBindingForSession(input: SessionAddress): Promise<{ workItemId: string } | null>;
  get(input: { orgId: string; id: string }): Promise<IssueCard | null>;
}

export interface IssueCard {
  /** For a card from a GitHub issue: integrationId "github", type "issue" and the issue URL. */
  externalSource: { integrationId: string; type: string; url?: string } | null;
}

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
}

/** The organization project: GitHub calls it a Projects (v2) project. */
export interface ProjectRef {
  owner: string;
  number: number;
}

/** The Status field of the project, and the item of the issue on the project. */
export interface IssueOnProject {
  projectId: string;
  projectTitle: string;
  fieldId: string;
  /** The status options, in the order of the project. */
  options: Array<{ id: string; name: string }>;
  /** Null when the issue is not on the project. */
  item: { id: string; status: string | null } | null;
}

/** What the tool does on GitHub. githubAppIssueStatus() does it as the Factory GitHub App. */
export interface IssueStatusGithub {
  /** Null when the project or its Status field does not exist. */
  issueOnProject(issue: IssueRef): Promise<IssueOnProject | null>;
  setStatus(issue: IssueRef, change: { projectId: string; itemId: string; fieldId: string; optionId: string }): Promise<void>;
}

export interface IssueStatusOptions {
  /** Factory registers its storage domains in prepare(), so the tool gets them when it runs. */
  cards: () => IssueCardStore;
  github: IssueStatusGithub;
  /** The status that the issue gets when the build starts, for example "In Development". */
  status: string;
  /** For tests. */
  sessionAddress?: (requestContext: RequestContext | undefined) => SessionAddress | null;
}

interface StatusResult {
  changed: boolean;
  message: string;
}

/**
 * Lets the build agent set the status of the card's GitHub issue on the
 * organization project when it starts the work, for example to "In
 * Development". The tool finds the issue from the card, so the agent cannot
 * change another issue.
 *
 * The workflow issue-status.yml in opencrvs-core sets the later statuses from
 * the pull request. Like that workflow, the tool moves an issue only forward.
 */
export class IssueStatusIntegration implements FactoryIntegration {
  readonly id = 'issue-status';
  readonly #tools: IntegrationTools;
  readonly #status: string;

  constructor(options: IssueStatusOptions) {
    this.#status = options.status;
    this.#tools = { mark_issue_in_development: createIssueStatusTool(options) };
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools;
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true, status: this.#status, tools: Object.keys(this.#tools) };
  }
}

export function createIssueStatusTool(options: IssueStatusOptions) {
  const sessionAddress = options.sessionAddress ?? getFactorySessionAddress;
  const target = options.status;

  return createTool({
    id: 'mark_issue_in_development',
    description: [
      `Set the status of the GitHub issue of this Factory card to "${target}" on the project board of the GitHub organization.`,
      'Call it once, when you start to build, before you change code.',
      'The tool finds the issue from the card itself. It does not move an issue that is already at a later status.',
      'If it does not change the status, continue the work. Its message is only for your handoff.',
    ].join(' '),
    inputSchema: z.object({}),
    outputSchema: z.object({ changed: z.boolean(), message: z.string() }),
    execute: async (_input, context): Promise<StatusResult> => {
      const address = sessionAddress(context?.requestContext);
      if (!address) return { changed: false, message: 'This session does not work on a Factory card, so there is no issue to update.' };

      let name = 'the issue';
      try {
        const cards = options.cards();
        const binding = await cards.findActiveRunBindingForSession(address);
        const card = binding ? await cards.get({ orgId: address.orgId, id: binding.workItemId }) : null;
        if (!card) return { changed: false, message: 'This session has no active Factory card, so there is no issue to update.' };

        const issue = issueOf(card);
        if (!issue) return { changed: false, message: 'This Factory card does not come from a GitHub issue, so there is no issue status to set.' };
        name = `${issue.owner}/${issue.repo}#${issue.number}`;

        const found = await options.github.issueOnProject(issue);
        const option = found?.options.find(({ name: optionName }) => optionName === target);
        if (!found || !option) {
          console.warn(`[issue-status] The project has no "${target}" option in its ${STATUS_FIELD} field.`);
          return { changed: false, message: `The project board has no "${target}" status, so ${name} did not change.` };
        }
        if (!found.item) return { changed: false, message: `${name} is not on the project "${found.projectTitle}", so its status did not change.` };

        const reason = reasonToKeep(
          found.options.map(({ name: optionName }) => optionName),
          found.item.status,
          target,
        );
        if (reason) return { changed: false, message: `${name} ${reason}, so its status did not change.` };

        await options.github.setStatus(issue, { projectId: found.projectId, itemId: found.item.id, fieldId: found.fieldId, optionId: option.id });
        return { changed: true, message: `Moved ${name} from "${found.item.status ?? 'no status'}" to "${target}".` };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[issue-status] Could not set the status of ${name}: ${reason}`);
        return { changed: false, message: `Could not set the status of ${name} (${reason}).` };
      }
    },
  });
}

function issueOf(card: IssueCard): IssueRef | null {
  const source = card.externalSource;
  if (source?.integrationId !== 'github' || source.type !== 'issue' || !source.url) return null;
  const [, owner, repo, number] = ISSUE_URL.exec(source.url) ?? [];
  return owner && repo && number ? { owner, repo, number: Number(number) } : null;
}

/**
 * The reason not to change the status, or null when the issue must move. The
 * issue moves only when the new status comes after the current status in the
 * options of the project. An issue with no status, or with a status that is
 * not an option, moves.
 */
export function reasonToKeep(options: string[], current: string | null, target: string): string | null {
  if (current === target) return `is already "${target}"`;
  const currentIndex = current ? options.indexOf(current) : -1;
  if (currentIndex > options.indexOf(target)) return `is at "${current}", which comes after "${target}"`;
  return null;
}

/**
 * Reads FACTORY_ISSUE_PROJECT: the organization and the number of the
 * project, such as `opencrvs/4`. Undefined when it is not set.
 */
export function parseProjectRef(raw: string | undefined): ProjectRef | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const match = /^([A-Za-z0-9-]+)\/(\d+)$/.exec(value);
  if (!match?.[1] || !match[2]) {
    throw new Error(`FACTORY_ISSUE_PROJECT has an incorrect value "${value}". Use <organization>/<project number>, for example opencrvs/4.`);
  }
  return { owner: match[1], number: Number(match[2]) };
}

const ISSUE_ON_PROJECT_QUERY = `
  query ($projectOwner: String!, $projectNumber: Int!, $owner: String!, $repo: String!, $number: Int!) {
    organization(login: $projectOwner) {
      projectV2(number: $projectNumber) {
        id
        title
        field(name: "${STATUS_FIELD}") {
          ... on ProjectV2SingleSelectField { id options { id name } }
        }
      }
    }
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        projectItems(first: 20) {
          nodes {
            id
            project { id }
            status: fieldValueByName(name: "${STATUS_FIELD}") {
              ... on ProjectV2ItemFieldSingleSelectValue { name }
            }
          }
        }
      }
    }
  }`;

const SET_STATUS_MUTATION = `
  mutation ($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(
      input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }
    ) {
      projectV2Item { id }
    }
  }`;

interface IssueOnProjectData {
  organization: {
    projectV2: {
      id: string;
      title: string;
      field: { id: string; options: Array<{ id: string; name: string }> } | Record<string, never> | null;
    } | null;
  } | null;
  repository: {
    issue: {
      projectItems: { nodes: Array<{ id: string; project: { id: string }; status: { name: string } | Record<string, never> | null }> };
    } | null;
  } | null;
}

/**
 * Does the GitHub part of the tool as the Factory GitHub App. The app needs
 * read and write access to the projects of the organization.
 */
export function githubAppIssueStatus(
  app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>,
  project: ProjectRef,
): IssueStatusGithub {
  // A new installation client each time: an installation token expires after one hour.
  async function client({ owner, repo }: IssueRef) {
    const { data } = await app.getAppOctokit().rest.apps.getRepoInstallation({ owner, repo });
    return app.getInstallationOctokit(data.id);
  }
  return {
    async issueOnProject(issue) {
      const data = await (await client(issue)).graphql<IssueOnProjectData>(ISSUE_ON_PROJECT_QUERY, {
        projectOwner: project.owner,
        projectNumber: project.number,
        owner: issue.owner,
        repo: issue.repo,
        number: issue.number,
      });
      const board = data.organization?.projectV2;
      const field = board?.field;
      if (!board || !field || !('options' in field)) return null;
      const item = data.repository?.issue?.projectItems.nodes.find(node => node.project.id === board.id);
      return {
        projectId: board.id,
        projectTitle: board.title,
        fieldId: field.id,
        options: field.options,
        item: item ? { id: item.id, status: item.status && 'name' in item.status ? item.status.name : null } : null,
      };
    },
    async setStatus(issue, change) {
      await (await client(issue)).graphql(SET_STATUS_MUTATION, change);
    },
  };
}
