import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { findingInputSchema, findingLabels, renderFindingBody, renderSeenAgainComment, type FindingInput } from './finding.ts';
import type { FindingGithub, FoundIssue } from './github.ts';
import type { FilingAction, FindingStore } from './store.ts';

/** The start value of the daily limit: new issues for each source in one UTC day. */
export const DEFAULT_DAILY_LIMIT = 5;

export const FILE_FINDING_ACTIONS = ['created', 'commented', 'regression', 'dry-run', 'limited'] as const;

export const fileFindingOutputSchema = z.object({
  action: z.enum(FILE_FINDING_ACTIONS),
  wouldDo: z.enum(['created', 'commented', 'regression', 'limited']).optional().describe('Only in a dry run: what the tool would do.'),
  issueNumber: z.number().int().optional(),
  issueUrl: z.string().optional(),
  message: z.string(),
});

export type FileFindingResult = z.output<typeof fileFindingOutputSchema>;

export interface FileFindingOptions {
  store: FindingStore;
  github: FindingGithub;
  /** New issues for each source in one UTC day. A comment on an open issue is not a new issue. */
  dailyLimit?: number;
  /** For tests. */
  now?: () => Date;
}

/**
 * The one tool that every automated input uses to file a problem. An input
 * finds and files. It uses no model. The board stages analyse the issue.
 */
export function createFileFindingTool(options: FileFindingOptions) {
  return createTool({
    id: 'file-finding',
    description: [
      'File a problem that an automated input found as an issue in the repository of the OpenCRVS factory.',
      'The tool keeps one issue for each fingerprint.',
      'It comments on the open issue of the fingerprint, files a regression issue when that issue is closed, and files a new issue when there is none.',
      'It files at most a daily limit of new issues for each source.',
      'With dryRun (the default), it changes nothing on GitHub.',
    ].join(' '),
    inputSchema: findingInputSchema,
    outputSchema: fileFindingOutputSchema,
    // Parse again, so that the defaults apply also when the caller skips the validation.
    execute: async input => fileFinding(options, findingInputSchema.parse(input)),
  });
}

/**
 * Files the finding:
 * - an open issue has the fingerprint: comments on it with the new evidence,
 * - only a closed issue has it: files a new issue with the `regression`
 *   label and a link to the closed issue,
 * - no issue has it: files a new issue with the shared body and the project field Source.
 *
 * Above the daily limit of the source, it files no new issue. In a dry run,
 * it reads GitHub but changes nothing there. It always writes what it did, or
 * would do, to the findings table and to the log.
 */
export async function fileFinding(options: FileFindingOptions, finding: FindingInput): Promise<FileFindingResult> {
  const dailyLimit = options.dailyLimit ?? DEFAULT_DAILY_LIMIT;
  const now = options.now ?? (() => new Date());
  const github = options.github;

  const result = await options.store.claim(finding, async claimed => {
    const { row } = claimed;
    const known = row.issueNumber ? await github.getIssue(row.issueNumber) : null;

    let plan: FilingAction;
    if (known?.state === 'open') {
      plan = 'commented';
    } else {
      const filedToday = await claimed.newIssuesSince(startOfUtcDay(now()), finding.dryRun);
      plan = filedToday >= dailyLimit ? 'limited' : known ? 'regression' : 'created';
    }

    if (finding.dryRun) {
      await claimed.record({ action: plan, dryRun: true, issue: known ?? undefined });
      return {
        action: 'dry-run' as const,
        wouldDo: plan,
        issueNumber: known?.number,
        issueUrl: known?.url,
        message: `Dry run: the tool would ${planText(plan, known, dailyLimit)}. Nothing changed on GitHub.`,
      };
    }

    if (plan === 'limited') {
      await claimed.record({ action: 'limited', dryRun: false, issue: known ?? undefined });
      return {
        action: 'limited' as const,
        issueNumber: known?.number,
        issueUrl: known?.url,
        message: `Not filed, because ${limitText(dailyLimit)}.`,
      };
    }

    if (plan === 'commented' && known) {
      const comment = await github.comment(known.number, renderSeenAgainComment(finding, { count: row.seenCount + 1, firstSeen: row.firstSeen }));
      await claimed.record({ action: 'commented', dryRun: false, issue: known });
      return { action: 'commented' as const, issueNumber: known.number, issueUrl: known.url, message: `Commented on ${comment.url}.` };
    }

    const previous = plan === 'regression' && known ? known : undefined;
    const issue = await github.createIssue({
      title: finding.title,
      body: renderFindingBody(finding, previous),
      labels: findingLabels(Boolean(previous)),
    });
    // The issue exists now. A failure from here must not stop the record, or the next call files the problem again.
    const fields = await addToProject(github, issue.nodeId, finding);
    await claimed.record({ action: plan, dryRun: false, issue });
    return {
      action: plan,
      issueNumber: issue.number,
      issueUrl: issue.url,
      message: `Filed ${issue.url}${previous ? `, a regression of #${previous.number}` : ''}.${fields}`,
    };
  });

  console.info(`[file-finding] ${finding.source} "${finding.fingerprint}": ${result.message}`);
  return result;
}

/** Sets the Source field. The body has the reproduction, so the project needs no copy of it. Returns a note for the message. */
async function addToProject(github: FindingGithub, issueNodeId: string, finding: FindingInput): Promise<string> {
  try {
    const set = await github.addToProject(issueNodeId, { Source: finding.source });
    return set.length > 0 ? ` Set the project fields ${set.join(' and ')}.` : '';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[file-finding] Could not add the issue to the project: ${reason}`);
    return ` Could not add the issue to the project: ${reason}`;
  }
}

function planText(plan: FilingAction, known: FoundIssue | null, dailyLimit: number): string {
  switch (plan) {
    case 'commented':
      return `comment on the open issue #${known?.number}`;
    case 'regression':
      return `file a regression issue, because the issue #${known?.number} is closed`;
    case 'created':
      return 'file a new issue';
    case 'limited':
      return `not file it, because ${limitText(dailyLimit)}`;
  }
}

function limitText(dailyLimit: number): string {
  return `the source already filed ${dailyLimit} new issues today, which is the daily limit`;
}

export function startOfUtcDay(time: Date): Date {
  return new Date(Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), time.getUTCDate()));
}
