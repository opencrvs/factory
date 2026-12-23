import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { getFactorySessionAddress } from '@mastra/factory/rules/binding-context';
import { z } from 'zod';

import type { SweepEvaluation } from './hotfix/sweep.ts';
import { compareTs, escapeSlack, slackPermalink, type SlackClient, type SlackMessage } from './slack-api.ts';
import type { QuestionStore, QuestionThread } from './slack-question-store.ts';

const NAME = 'slack-questions';
const DAY_MS = 24 * 60 * 60 * 1000;
/** The worker reads a question thread for this long after the question. */
export const QUESTION_MAX_AGE_MS = 7 * DAY_MS;
/** The agent posts at most this many replies in the thread of one question. */
export const MAX_AGENT_REPLIES = 10;
/** Message types of people. Other subtypes, such as `channel_join` or `bot_message`, are not replies. */
const PERSON_SUBTYPES = new Set([undefined, 'thread_broadcast', 'file_share', 'me_message']);
/** Delivery results that mean the session is gone, so its question is closed. */
const GONE = new Set(['session-not-found', 'thread-not-found', 'thread-not-owned']);

/** The session that waits for the answer. */
export interface SessionAddress {
  orgId: string;
  factoryProjectId: string;
  sessionId: string;
  threadId: string;
  resourceId: string;
}

/** The notification that brings the replies to the session, in the form of Factory's `deliverFactorySessionNotification()`. */
export interface ReplyNotification {
  kind: string;
  priority: 'high';
  summary: string;
  payload: { message: string };
  sourceId: string;
  attributes: Record<string, string>;
}

export type Deliver = (target: { sessionId: string; threadId: string }, notification: ReplyNotification) => Promise<{ delivered: string; reason?: string }>;

/** The cards of Factory (WorkItemsStorage in `@mastra/factory`), as the Slack questions read and move them. */
export interface QuestionCards {
  findActiveRunBindingForSession(input: { orgId: string; factoryProjectId: string; sessionId: string }): Promise<{ workItemId: string } | null>;
  get(input: { orgId: string; id: string }): Promise<{
    id: string;
    orgId: string;
    factoryProjectId: string;
    board: string | null;
    stages: readonly string[];
    revision: number;
  } | null>;
  commitRuleEvaluation(input: SweepEvaluation): Promise<{ status: string }>;
}

/**
 * Where `continue_after_team_answer` may move a card: from the phase `from`
 * (Needs a person) back to the phase that asked, when the board lists that
 * phase. A phase that only a person may start, such as Release, is not listed.
 */
export interface ResumeRule {
  from: string;
  /** Board key → the phases that a card may go back to. */
  to: Readonly<Record<string, readonly string[]>>;
}

/**
 * Reads the thread of each open question, and sends the new replies of
 * people to the session that asked, as a `factory-session` notification. An
 * idle session wakes up. One `conversations.history` call finds the threads
 * that have new replies, so the worker reads only those threads.
 *
 * Returns what it did, for tests and the log.
 */
export async function readQuestionReplies(deps: { store: QuestionStore; slack: SlackClient; deliver: Deliver; now: () => number }): Promise<string[]> {
  const done: string[] = [];
  const open = await deps.store.open();
  const live: QuestionThread[] = [];
  for (const question of open) {
    if (question.postedAt.getTime() < deps.now() - QUESTION_MAX_AGE_MS) {
      await deps.store.close(question);
      done.push(`closed ${question.item}: older than ${QUESTION_MAX_AGE_MS / DAY_MS} days`);
    } else live.push(question);
  }

  for (const channel of new Set(live.map(question => question.channel))) {
    const questions = live.filter(question => question.channel === channel);
    const oldest = questions.map(question => question.ts).sort(compareTs)[0]!;
    let latest: Map<string, string>;
    try {
      latest = await deps.slack.latestReplies(channel, oldest);
    } catch (error) {
      console.warn(`[${NAME}] Could not read the channel ${channel}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const question of questions) {
      const latestReply = latest.get(question.ts);
      if (!latestReply || compareTs(latestReply, question.lastReplyTs) <= 0) continue;
      try {
        const result = await deliverReplies(question, deps);
        if (result) done.push(result);
      } catch (error) {
        console.warn(`[${NAME}] Could not read the replies about ${question.item}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return done;
}

async function deliverReplies(question: QuestionThread, deps: { store: QuestionStore; slack: SlackClient; deliver: Deliver }): Promise<string | null> {
  const messages = await deps.slack.replies(question.channel, question.ts, question.lastReplyTs);
  if (messages.length === 0) return null;
  const lastTs = messages[messages.length - 1]!.ts;
  // The replies of the agent and of other apps, such as a Factory session that a mention started, are not answers of people.
  const people = messages.filter(message => message.user && !message.botId && PERSON_SUBTYPES.has(message.subtype));
  if (people.length === 0) {
    await deps.store.recordRead(question, lastTs, 0);
    return null;
  }

  const lines = await Promise.all(people.map(message => replyLine(message, deps.slack)));
  const link = slackPermalink(question.channel, question.ts);
  const message = [
    `People replied in Slack to your question about ${question.item} (${link}):`,
    '',
    ...lines,
    '',
    'Read the replies and act on them:',
    '- When they answer your questions and the card can go on, call continue_after_team_answer with the answer in a few sentences.',
    '- When you need more from them, or want to say what you will do, call reply_in_slack_thread.',
    '- When people are still talking about it, stop here. New replies come to you the same way.',
  ].join('\n');

  const result = await deps.deliver(
    { sessionId: question.sessionId, threadId: question.threadId },
    {
      kind: 'slack-reply',
      priority: 'high',
      summary: `${people.length} ${people.length === 1 ? 'reply' : 'replies'} in Slack about ${question.item}`,
      payload: { message },
      sourceId: `slack:${question.channel}:${question.ts}`,
      attributes: { 'slack-thread': link, item: question.item },
    },
  );
  if (result.delivered === 'skipped') {
    if (result.reason && GONE.has(result.reason)) {
      await deps.store.close(question);
      return `closed ${question.item}: the session that asked is gone (${result.reason})`;
    }
    // The next run tries again.
    console.warn(`[${NAME}] The replies about ${question.item} did not reach session ${question.sessionId}: ${result.reason ?? 'skipped'}`);
    return null;
  }
  await deps.store.recordRead(question, lastTs, people.length);
  return `sent ${people.length} replies about ${question.item} to session ${question.sessionId} (${result.delivered})`;
}

async function replyLine(message: SlackMessage, slack: SlackClient): Promise<string> {
  const name = (await slack.userName(message.user!)) ?? message.user!;
  const time = new Date(Number(message.ts.split('.')[0]) * 1000).toISOString().slice(0, 16).replace('T', ' ');
  return `${name} (${time} UTC): ${await withNames(message.text, slack)}`;
}

/** Slack writes a mention as `<@U123>`. The agent reads `@name`. */
async function withNames(text: string, slack: SlackClient): Promise<string> {
  const ids = [...new Set([...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map(match => match[1]!))];
  const names = new Map(await Promise.all(ids.map(async id => [id, (await slack.userName(id)) ?? id] as const)));
  return text.replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${names.get(id) ?? id}`);
}

export interface ReplyToolOptions {
  store: QuestionStore;
  slack: SlackClient;
  /** For tests. */
  sessionAddress?: (requestContext: RequestContext | undefined) => SessionAddress | null;
}

export function createReplyTool(options: ReplyToolOptions) {
  const sessionAddress = options.sessionAddress ?? getFactorySessionAddress;
  return createTool({
    id: 'reply_in_slack_thread',
    description: [
      'Post a reply in the Slack thread of the question that this session asked with ask_team_in_slack.',
      'Use it to answer the people in the thread: ask a follow-up question, or say what you will do with their answer.',
      'Do not post status updates or progress. Keep it short: people read it in Slack.',
      `It posts at most ${MAX_AGENT_REPLIES} replies for one question.`,
    ].join(' '),
    inputSchema: z.object({
      text: z.string().trim().min(1).max(3000).describe('The reply, in plain text. Slack links and mentions are not allowed.'),
    }),
    outputSchema: z.object({ posted: z.boolean(), message: z.string() }),
    execute: async ({ text }, context) => {
      const address = sessionAddress(context?.requestContext);
      const question = address ? await options.store.latestForSession(address.sessionId) : null;
      if (!question) return { posted: false, message: 'This session has no open question in Slack. Ask one with ask_team_in_slack.' };
      if (question.agentReplies >= MAX_AGENT_REPLIES) {
        return { posted: false, message: `You already posted ${MAX_AGENT_REPLIES} replies about ${question.item}. Write the rest on the issue: ${question.issueUrl}` };
      }
      try {
        await options.slack.postMessage({ channel: question.channel, threadTs: question.ts, text: escapeSlack(text) });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[${NAME}] The reply about ${question.item} was not posted: ${reason}`);
        return { posted: false, message: `Slack did not take the reply (${reason}). Write it on the issue instead: ${question.issueUrl}` };
      }
      await options.store.recordAgentReply(question);
      return { posted: true, message: 'Posted in the thread. New replies of people come to this session as a notification.' };
    },
  });
}

export interface ContinueToolOptions {
  store: QuestionStore;
  cards: () => QuestionCards;
  resume: ResumeRule;
  /** For tests. */
  sessionAddress?: (requestContext: RequestContext | undefined) => SessionAddress | null;
  /** For tests. */
  now?: () => Date;
}

export function createContinueTool(options: ContinueToolOptions) {
  const sessionAddress = options.sessionAddress ?? getFactorySessionAddress;
  return createTool({
    id: 'continue_after_team_answer',
    description: [
      'Move the card back to the phase that asked the question in Slack, after people answered it there.',
      'Use it only when the replies of people answer the questions, so that the work can go on. Do not use it while they are still talking about it, or when they want a person to decide.',
      'The card must be in Needs a person. Factory starts the phase again when this run ends, with the answer in the message of the move.',
    ].join(' '),
    inputSchema: z.object({
      answer: z.string().trim().min(1).max(1500).describe('The answer of the team in a few sentences, and who gave it. The next run of the phase reads it.'),
    }),
    outputSchema: z.object({ moved: z.boolean(), message: z.string() }),
    execute: async ({ answer }, context) => {
      const address = sessionAddress(context?.requestContext);
      const question = address ? await options.store.latestForSession(address.sessionId) : null;
      if (!question) return { moved: false, message: 'This session has no open question in Slack.' };
      if (question.repliesDelivered === 0) return { moved: false, message: 'No person has replied in the Slack thread yet. Wait for a reply.' };
      if (!question.workItemId || !question.askedPhase) return { moved: false, message: 'The session had no card when it asked, so there is no card to move.' };

      const cards = options.cards();
      const card = await cards.get({ orgId: question.orgId, id: question.workItemId });
      if (!card) return { moved: false, message: 'The card of the question is gone.' };
      const current = card.stages[0];
      if (current === question.askedPhase) {
        return { moved: false, message: `The card is still in ${current}. Go on with the work in this run, and report the outcome of the phase.` };
      }
      if (current !== options.resume.from || !card.board || !options.resume.to[card.board]?.includes(question.askedPhase)) {
        return {
          moved: false,
          message: `The card is in ${current ?? 'no phase'}, and only a person can move it to ${question.askedPhase}. Say in the thread what you would do, and ask them to move the card.`,
        };
      }

      const identity = `${NAME}:${card.id}:${card.revision}:${question.askedPhase}`;
      const link = slackPermalink(question.channel, question.ts);
      const committed = await cards.commitRuleEvaluation({
        orgId: card.orgId,
        factoryProjectId: card.factoryProjectId,
        workItemId: card.id,
        ingress: { identity },
        expectedRevision: card.revision,
        actor: { type: 'system', id: NAME },
        outcome: { status: 'accepted' },
        decisions: [
          {
            type: 'transition',
            idempotencyKey: identity,
            board: card.board,
            stage: question.askedPhase,
            message: { text: `The team answered the question in Slack (${link}): ${answer}` },
          },
        ],
        causalChain: [],
        now: options.now?.() ?? new Date(),
      });
      if (committed.status !== 'committed') {
        return { moved: false, message: `Factory did not move the card (${committed.status}). The card may have changed: inspect it again.` };
      }
      console.info(`[${NAME}] Moved the card of ${question.item} from ${current} back to ${question.askedPhase} after the answer in Slack.`);
      return { moved: true, message: `The card goes back to ${question.askedPhase}. Factory starts that phase when this run ends. Stop here.` };
    },
  });
}
