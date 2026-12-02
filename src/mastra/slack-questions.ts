import type { ApiRoute } from '@mastra/core/server';
import { createTool } from '@mastra/core/tools';
import type { FactoryIntegration, IntegrationTools } from '@mastra/factory';
import { z } from 'zod';

const HOUR_MS = 60 * 60 * 1000;
/** Each issue or pull request gets one question post in this time. */
export const ITEM_COOLDOWN_MS = 24 * HOUR_MS;
/** The channel gets at most this many question posts in 24 hours, for all cards together. */
export const DAILY_POST_LIMIT = 10;
const SLACK_TIMEOUT_MS = 10_000;
const SLACK_POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';

const GITHUB_ITEM_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)\/?$/;

export interface SlackQuestionsOptions {
  /** Bot token of the Factory Slack app. */
  botToken: string;
  /** The channel that gets the questions. The Factory app must be a member of it. */
  channelId: string;
  /** Factory's own URL. The message links a session only when the link starts with it. */
  publicUrl?: string;
  /** For tests. */
  now?: () => number;
  /** For tests. */
  fetch?: typeof fetch;
}

/**
 * Lets an agent ask the team a question in one Slack channel.
 *
 * Factory's Slack integration gives Slack tools only to sessions that started
 * from a Slack thread. A session that started from a GitHub issue gets none, so
 * it cannot ask anything in Slack. This integration adds one tool to every
 * session. The tool posts the question as the Factory Slack app. People then
 * talk about it in the thread. When a person mentions the app there, Factory's
 * Slack integration starts a session for the thread. That session can send the
 * answer to the session that asked, with `factory_signal_session`.
 *
 * Nothing posts on its own. A message goes out only when an agent calls the
 * tool, and the tool posts once in 24 hours for each issue or pull request and
 * at most DAILY_POST_LIMIT times in 24 hours in total. The counts are kept in
 * memory, so a restart sets them to zero.
 */
export class SlackQuestionsIntegration implements FactoryIntegration {
  readonly id = 'slack-questions';
  readonly #tools: IntegrationTools;
  readonly #channelId: string;

  constructor(options: SlackQuestionsOptions) {
    this.#channelId = options.channelId;
    this.#tools = { ask_team_in_slack: createAskTeamTool(options) };
  }

  routes(): ApiRoute[] {
    return [];
  }

  async agentTools(): Promise<IntegrationTools> {
    return this.#tools;
  }

  /** Goes into Factory's startup log, so it must not contain the bot token. */
  diagnostics(): Record<string, unknown> {
    return { configured: true, channelId: this.#channelId, tools: Object.keys(this.#tools) };
  }
}

export function createAskTeamTool(options: SlackQuestionsOptions) {
  const now = options.now ?? Date.now;
  const post = options.fetch ?? fetch;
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
      'People talk about the question in the Slack thread. A Factory agent in that thread sends the answer to this session as a factory-session message. People can also answer in a comment on the issue or pull request.',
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
        .describe('The "Your session" URL from the factory-work-item signal. The agent in the Slack thread uses it to send the answer to you.'),
    }),
    outputSchema: z.object({ posted: z.boolean(), message: z.string() }),
    execute: async ({ issueUrl, questions, sessionUrl }) => {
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

      const text = slackText({ issueUrl, item, isPullRequest: kind === 'pull', questions, sessionUrl: sessionLink(sessionUrl, factoryOrigin) });
      try {
        const response = await post(SLACK_POST_MESSAGE_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.botToken}`, 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ channel: options.channelId, text, unfurl_links: false, unfurl_media: false }),
          signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
        });
        // Slack answers HTTP 200 with `ok: false` for most errors, such as `not_in_channel`.
        const result = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!response.ok || result.ok !== true) throw new Error(`Slack answered ${result.error ?? `HTTP ${response.status}`}`);
      } catch (error) {
        // A failed post does not use up the limits.
        lastPostByItem.delete(key);
        recentPosts.splice(recentPosts.lastIndexOf(time), 1);
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[slack-questions] The question about ${item} was not posted: ${reason}`);
        return { posted: false, message: `Slack did not take the message (${reason}). Put the questions in your handoff.` };
      }

      return {
        posted: true,
        message: `Posted to Slack. Stop here and wait. The answer comes as a factory-session message or as a comment on ${issueUrl}.`,
      };
    },
  });
}

function slackText({
  issueUrl,
  item,
  isPullRequest,
  questions,
  sessionUrl,
}: {
  issueUrl: string;
  item: string;
  isPullRequest: boolean;
  questions: string[];
  sessionUrl: string | undefined;
}): string {
  const where = isPullRequest ? 'the pull request' : 'the issue';
  return [
    `*Factory has a question about <${issueUrl}|${item}>*`,
    ...questions.map(question => `• ${escapeSlack(question)}`),
    '',
    // No `<@bot>` mention here: a mention in the bot's own post could start a session for the post.
    `To talk about it with the agent, reply in this thread and mention the Factory app. When you agree, ask it to send the answer to the session that asked${sessionUrl ? ` (<${sessionUrl}|Factory session>)` : ''}. You can also answer in a comment on ${where}.`,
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

/**
 * Slack reads `<...>` as a link or a mention, such as `<!channel>`. Escaping
 * stops the agent text from adding links or notifying people.
 */
function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
