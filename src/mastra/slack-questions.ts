import type { ApiRoute } from '@mastra/core/server';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import type { MastraWorker } from '@mastra/core/worker';
import type { FactoryIntegration, IntegrationContext, IntegrationTools } from '@mastra/factory';
import { getFactorySessionAddress } from '@mastra/factory/rules/binding-context';
import { createSourceControlSessionLookup } from '@mastra/factory/session/factory-session';
import { deliverFactorySessionNotification } from '@mastra/factory/tools/deliver';
import { z } from 'zod';

import { IssueStatusWorker } from './issue-status.ts';
import { createSlackClient, escapeSlack, type SlackClient } from './slack-api.ts';
import type { QuestionStore } from './slack-question-store.ts';
import {
  createContinueTool,
  createReplyTool,
  readQuestionReplies,
  type Deliver,
  type QuestionCards,
  type ResumeRule,
  type SessionAddress,
} from './slack-question-replies.ts';

const HOUR_MS = 60 * 60 * 1000;
/** Each issue or pull request gets one question post in this time. */
export const ITEM_COOLDOWN_MS = 24 * HOUR_MS;
/** The channel gets at most this many question posts in 24 hours, for all cards together. */
export const DAILY_POST_LIMIT = 10;
/** How often the worker reads the question threads. */
const DEFAULT_POLL_INTERVAL_MS = 2 * 60_000;
const WORKER_NAME = 'slack-question-replies';

const GITHUB_ITEM_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)\/?$/;

export interface SlackQuestionsOptions {
  /** Bot token of the Factory Slack app. */
  botToken: string;
  /** The channel that gets the questions. The Factory app must be a member of it. */
  channelId: string;
  /** Factory's own URL. The message links a session only when the link starts with it. */
  publicUrl?: string;
  /**
   * The questions table. With it, the integration reads the replies in the
   * thread of each question and sends them to the session that asked, and
   * the session gets the tools reply_in_slack_thread and
   * continue_after_team_answer.
   */
  store?: QuestionStore;
  /** Factory registers its storage domains in prepare(), so the tools get them when they run. */
  cards?: () => QuestionCards;
  /** Where continue_after_team_answer may move a card. Without it, the session does not get the tool. */
  resume?: ResumeRule;
  pollIntervalMs?: number;
  /** For tests. */
  now?: () => number;
  /** For tests. */
  fetch?: typeof fetch;
  /** For tests. */
  sessionAddress?: (requestContext: RequestContext | undefined) => SessionAddress | null;
}

/**
 * Lets an agent ask the team a question in one Slack channel, and read the answer there.
 *
 * Factory's Slack integration gives Slack tools only to sessions that started
 * from a Slack thread. A session that started from a GitHub issue gets none, so
 * it cannot ask anything in Slack. This integration adds the tool
 * ask_team_in_slack to every session. The tool posts the question as the
 * Factory Slack app.
 *
 * Factory does not follow the thread of a post that it did not start, so a
 * reply there reaches no session. With a questions table, the tool records
 * the post and the session that asked, and a worker reads the thread every
 * few minutes. It sends the new replies of people to that session as a
 * `factory-session` notification, which wakes the session. The session can
 * answer in the thread (reply_in_slack_thread). When the replies answer the
 * question and the card waits in Needs a person, it can move the card back to
 * the phase that asked (continue_after_team_answer).
 *
 * Nothing posts on its own. A question goes out only when an agent calls the
 * tool, and the tool posts once in 24 hours for each issue or pull request and
 * at most DAILY_POST_LIMIT times in 24 hours in total. The counts are kept in
 * memory, so a restart sets them to zero.
 */
export class SlackQuestionsIntegration implements FactoryIntegration {
  readonly id = 'slack-questions';
  readonly #tools: IntegrationTools;
  readonly #options: SlackQuestionsOptions;
  readonly #slack: SlackClient;

  constructor(options: SlackQuestionsOptions) {
    this.#options = options;
    this.#slack = createSlackClient({ botToken: options.botToken, fetch: options.fetch });
    const { store, cards, resume, sessionAddress } = options;
    this.#tools = {
      ask_team_in_slack: createAskTeamTool({ ...options, slack: this.#slack }),
      ...(store ? { reply_in_slack_thread: createReplyTool({ store, slack: this.#slack, sessionAddress }) } : {}),
      ...(store && cards && resume ? { continue_after_team_answer: createContinueTool({ store, cards, resume, sessionAddress }) } : {}),
    };
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools;
  }

  workers(ctx: IntegrationContext): MastraWorker[] {
    const store = this.#options.store;
    if (!store) return [];
    const controller = ctx.controller;
    if (!controller) {
      console.warn(`[${WORKER_NAME}] Factory gives no session controller to workers, so no worker reads the replies to the Slack questions.`);
      return [];
    }
    const sessions = createSourceControlSessionLookup(ctx.storage.sourceControls);
    const deliver: Deliver = (target, notification) =>
      deliverFactorySessionNotification({ controller, sessions, runs: ctx.runtime?.workItems, target, notification });
    const slack = this.#slack;
    const now = this.#options.now ?? Date.now;
    return [
      new IssueStatusWorker(
        async () => {
          for (const line of await readQuestionReplies({ store, slack, deliver, now })) console.info(`[${WORKER_NAME}] ${line}`);
        },
        { name: WORKER_NAME, intervalMs: this.#options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, overlapMs: 0, now: () => new Date(now()) },
      ),
    ];
  }

  /** Goes into Factory's startup log, so it must not contain the bot token. */
  diagnostics(): Record<string, unknown> {
    return { configured: true, channelId: this.#options.channelId, readsReplies: Boolean(this.#options.store), tools: Object.keys(this.#tools) };
  }
}

export function createAskTeamTool(options: SlackQuestionsOptions & { slack?: SlackClient }) {
  const now = options.now ?? Date.now;
  const slack = options.slack ?? createSlackClient({ botToken: options.botToken, fetch: options.fetch });
  const sessionAddress = options.sessionAddress ?? getFactorySessionAddress;
  const factoryOrigin = options.publicUrl ? new URL(options.publicUrl).origin : undefined;
  const lastPostByItem = new Map<string, number>();
  let recentPosts: number[] = [];

  return createTool({
    id: 'ask_team_in_slack',
    description: [
      'Ask the OpenCRVS team a question in their Slack channel.',
      'Use it only when the work is blocked by a decision that only a person can make, such as product intent, scope, a breaking change or a priority, and you cannot continue with a reasonable assumption.',
      'Do not use it for status updates, progress, pull request links, or questions that the code, the issue or its history can answer.',
      'Send all the questions about one card in one call, and also put them in your handoff.',
      'The replies of people in the Slack thread come to this session as a factory-session notification within a few minutes, and you can answer them with reply_in_slack_thread. People can also answer in a comment on the issue or pull request.',
      'The tool posts at most once in 24 hours for each issue or pull request.',
    ].join(' '),
    inputSchema: z.object({
      issueUrl: z
        .string()
        .regex(GITHUB_ITEM_URL, 'Must be a GitHub issue or pull request URL.')
        .describe('The GitHub issue or pull request of the card, for example https://github.com/opencrvs/opencrvs-core/issues/123.'),
      questions: z
        .array(z.string().trim().min(1).max(500))
        .min(1)
        .max(5)
        .describe('The questions. Make each one short and complete, so that a person can answer it without opening the session.'),
      sessionUrl: z
        .string()
        .optional()
        .describe('The "Your session" URL from the factory-work-item signal. The post links to it.'),
    }),
    outputSchema: z.object({ posted: z.boolean(), message: z.string() }),
    execute: async ({ issueUrl, questions, sessionUrl }, context) => {
      const [, owner, repo, kind, number] = GITHUB_ITEM_URL.exec(issueUrl) ?? [];
      if (!owner || !repo || !kind || !number) return { posted: false, message: 'issueUrl must be a GitHub issue or pull request URL.' };
      const item = `${owner}/${repo}#${number}`;
      const key = item.toLowerCase();
      const time = now();

      recentPosts = recentPosts.filter(postedAt => postedAt > time - ITEM_COOLDOWN_MS);
      for (const [other, postedAt] of lastPostByItem) {
        if (postedAt <= time - ITEM_COOLDOWN_MS) lastPostByItem.delete(other);
      }
      if (lastPostByItem.has(key)) {
        return {
          posted: false,
          message: `A question about ${item} was already posted in the last 24 hours. Put the questions in your handoff and wait for the answer.`,
        };
      }
      if (recentPosts.length >= DAILY_POST_LIMIT) {
        return {
          posted: false,
          message: `The channel already got ${DAILY_POST_LIMIT} questions in the last 24 hours. Put the questions in your handoff.`,
        };
      }

      // Count the post before the request, so that two calls at the same time cannot both post.
      lastPostByItem.set(key, time);
      recentPosts.push(time);

      // Replies reach the session only when the store can record the session that asked.
      const address = options.store ? sessionAddress(context?.requestContext) : null;
      const text = slackText({ issueUrl, item, isPullRequest: kind === 'pull', questions, sessionUrl: sessionLink(sessionUrl, factoryOrigin), readsReplies: Boolean(address) });
      let ts: string;
      try {
        ({ ts } = await slack.postMessage({ channel: options.channelId, text }));
      } catch (error) {
        // A failed post does not use up the limits.
        lastPostByItem.delete(key);
        recentPosts.splice(recentPosts.lastIndexOf(time), 1);
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[slack-questions] The question about ${item} was not posted: ${reason}`);
        return { posted: false, message: `Slack did not take the message (${reason}). Put the questions in your handoff.` };
      }

      if (address && options.store && (await recordQuestion({ ...options, store: options.store }, { address, ts, issueUrl, item, time }))) {
        return {
          posted: true,
          message: `Posted to Slack. Stop here and wait. The replies of people in the thread come to this session as a notification within a few minutes. People can also answer in a comment on ${issueUrl}.`,
        };
      }
      return {
        posted: true,
        message: `Posted to Slack. Stop here and wait. The answer comes as a factory-session message or as a comment on ${issueUrl}.`,
      };
    },
  });
}

/** Records the question and the card of the session. Returns false when it could not, so that the agent does not wait for replies that never come. */
async function recordQuestion(
  options: SlackQuestionsOptions & { store: QuestionStore },
  question: { address: SessionAddress; ts: string; issueUrl: string; item: string; time: number },
): Promise<boolean> {
  const { address } = question;
  try {
    const cards = options.cards?.();
    const binding = cards ? await cards.findActiveRunBindingForSession(address) : null;
    const card = cards && binding ? await cards.get({ orgId: address.orgId, id: binding.workItemId }) : null;
    await options.store.add({
      channel: options.channelId,
      ts: question.ts,
      orgId: address.orgId,
      factoryProjectId: address.factoryProjectId,
      sessionId: address.sessionId,
      threadId: address.threadId,
      resourceId: address.resourceId,
      issueUrl: question.issueUrl,
      item: question.item,
      workItemId: card?.id ?? null,
      askedPhase: card?.stages[0] ?? null,
      postedAt: new Date(question.time),
    });
    return true;
  } catch (error) {
    console.warn(`[slack-questions] The question about ${question.item} is posted, but not recorded, so no replies reach the session: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function slackText({
  issueUrl,
  item,
  isPullRequest,
  questions,
  sessionUrl,
  readsReplies,
}: {
  issueUrl: string;
  item: string;
  isPullRequest: boolean;
  questions: string[];
  sessionUrl: string | undefined;
  readsReplies: boolean;
}): string {
  const where = isPullRequest ? 'the pull request' : 'the issue';
  const session = sessionUrl ? ` (<${sessionUrl}|Factory session>)` : '';
  return [
    `*Factory has a question about <${issueUrl}|${item}>*`,
    ...questions.map(question => `• ${escapeSlack(question)}`),
    '',
    // No `<@bot>` mention here: a mention in the bot's own post could start a session for the post.
    readsReplies
      ? `Answer in this thread. The agent that asked${session} reads the replies within a few minutes and can answer here. You can also answer in a comment on ${where}.`
      : `To talk about it with the agent, reply in this thread and mention the Factory app. When you agree, ask it to send the answer to the session that asked${session}. You can also answer in a comment on ${where}.`,
  ].join('\n');
}

/** Keeps a session link only when it points to this Factory. */
function sessionLink(url: string | undefined, factoryOrigin: string | undefined): string | undefined {
  if (!url || !factoryOrigin) return undefined;
  try {
    const parsed = new URL(url);
    // "|" ends the link in Slack's `<url|label>` form.
    return parsed.origin === factoryOrigin ? escapeSlack(parsed.href).replace(/\|/g, '%7C') : undefined;
  } catch {
    return undefined;
  }
}
