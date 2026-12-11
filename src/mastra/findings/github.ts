import type { GithubIntegration } from '@mastra/factory/integrations/github/integration';

import type { ProjectRef } from '../issue-status.ts';
import type { IssueState } from './store.ts';

/** The repository that gets the issues. */
export interface RepositoryRef {
  owner: string;
  repo: string;
}

export interface FoundIssue {
  number: number;
  url: string;
  state: IssueState;
}

/** What fileFinding does on GitHub. githubAppFindings() does it as the Factory GitHub App. */
export interface FindingGithub {
  /** Null when the issue does not exist, was moved to another repository, or is a pull request. */
  getIssue(number: number): Promise<FoundIssue | null>;
  createIssue(issue: { title: string; body: string; labels: string[] }): Promise<FoundIssue & { nodeId: string }>;
  comment(issueNumber: number, body: string): Promise<{ url: string }>;
  /**
   * Adds the issue to the project and sets the text fields that the project
   * has. Returns the names of the fields that it set.
   */
  addToProject(issueNodeId: string, textFields: Record<string, string>): Promise<string[]>;
}

/** The longest value that the tool writes to a text field of the project. */
const MAX_FIELD_TEXT = 1000;

const PROJECT_FIELDS_QUERY = `
  query ($owner: String!, $number: Int!) {
    organization(login: $owner) {
      projectV2(number: $number) {
        id
        fields(first: 50) {
          nodes { ... on ProjectV2FieldCommon { id name dataType } }
        }
      }
    }
  }`;

const ADD_ITEM_MUTATION = `
  mutation ($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }
  }`;

const SET_TEXT_MUTATION = `
  mutation ($projectId: ID!, $itemId: ID!, $fieldId: ID!, $text: String!) {
    updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { text: $text } }) {
      projectV2Item { id }
    }
  }`;

interface ProjectFieldsData {
  organization: {
    projectV2: { id: string; fields: { nodes: Array<{ id?: string; name?: string; dataType?: string }> } } | null;
  } | null;
}

/**
 * Does the GitHub part of fileFinding as the Factory GitHub App. The app needs
 * write access to the issues of the repository and to the projects of the
 * organization. Without a project, the issue goes on no project.
 */
export function githubAppFindings(
  app: Pick<GithubIntegration, 'getAppOctokit' | 'getInstallationOctokit'>,
  repository: RepositoryRef,
  project?: ProjectRef,
): FindingGithub {
  // A new installation client each time: an installation token expires after one hour.
  async function client() {
    const { data } = await app.getAppOctokit().rest.apps.getOrgInstallation({ org: repository.owner });
    return app.getInstallationOctokit(data.id);
  }
  // GitHub follows a moved issue to its new repository. Such an issue is not ours any more.
  const issuePrefix = `https://github.com/${repository.owner}/${repository.repo}/issues/`.toLowerCase();
  return {
    async getIssue(number) {
      const octokit = await client();
      try {
        const { data } = await octokit.rest.issues.get({ ...repository, issue_number: number });
        if (data.pull_request || !data.html_url.toLowerCase().startsWith(issuePrefix)) return null;
        return { number: data.number, url: data.html_url, state: data.state === 'open' ? 'open' : 'closed' };
      } catch (error) {
        // 404: the issue does not exist. 410: the issue was deleted.
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 410) return null;
        throw error;
      }
    },
    async createIssue({ title, body, labels }) {
      const { data } = await (await client()).rest.issues.create({ ...repository, title, body, labels });
      return { number: data.number, url: data.html_url, state: 'open', nodeId: data.node_id };
    },
    async comment(issueNumber, body) {
      const { data } = await (await client()).rest.issues.createComment({ ...repository, issue_number: issueNumber, body });
      return { url: data.html_url };
    },
    async addToProject(issueNodeId, textFields) {
      if (!project) return [];
      const octokit = await client();
      const data = await octokit.graphql<ProjectFieldsData>(PROJECT_FIELDS_QUERY, { owner: project.owner, number: project.number });
      const board = data.organization?.projectV2;
      if (!board) throw new Error(`The project ${project.owner}/${project.number} does not exist, or the GitHub App cannot read it.`);
      const added = await octokit.graphql<{ addProjectV2ItemById: { item: { id: string } } }>(ADD_ITEM_MUTATION, {
        projectId: board.id,
        contentId: issueNodeId,
      });
      const itemId = added.addProjectV2ItemById.item.id;
      const set: string[] = [];
      for (const [name, text] of Object.entries(textFields)) {
        const field = board.fields.nodes.find(node => node.name === name && node.dataType === 'TEXT');
        if (!field?.id) {
          console.warn(`[file-finding] The project ${project.owner}/${project.number} has no text field "${name}".`);
          continue;
        }
        await octokit.graphql(SET_TEXT_MUTATION, { projectId: board.id, itemId, fieldId: field.id, text: text.slice(0, MAX_FIELD_TEXT) });
        set.push(name);
      }
      return set;
    },
  };
}

/**
 * Reads FACTORY_FINDINGS_REPOSITORY, such as `opencrvs/opencrvs-core`.
 * Returns the fallback when the variable is not set.
 */
export function parseRepositoryRef(raw: string | undefined, fallback: RepositoryRef): RepositoryRef {
  const value = raw?.trim();
  if (!value) return fallback;
  const match = /^([A-Za-z0-9-]+)\/([\w.-]+)$/.exec(value);
  if (!match?.[1] || !match[2]) {
    throw new Error(`FACTORY_FINDINGS_REPOSITORY has an incorrect value "${value}". Use <owner>/<repository>, for example opencrvs/opencrvs-core.`);
  }
  return { owner: match[1], repo: match[2] };
}
