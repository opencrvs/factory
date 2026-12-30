import { escapeSlack } from '../slack-api.ts';
import type { RenovatePullRequest } from './github.ts';
import type { Prescreen } from './store.ts';

type Named = Pick<RenovatePullRequest, 'number' | 'url' | 'title'>;

function slackName({ number, url, title }: Named): string {
  return `<${url}|#${number}> ${escapeSlack(title)}`;
}

/** The Slack message for a card that needs a person soon. It has no text of the agent. */
export function urgentMessage(pullRequest: Named, reason: string): string {
  return `Urgent: ${slackName(pullRequest)}\nThis security update was in Merge now, and it needs a person. ${escapeSlack(reason)}`;
}

/** The Slack message that asks a person to merge. It has no text of the agent. */
export function mergeRequestMessage(pullRequest: Named & Pick<RenovatePullRequest, 'headSha'>, approved: boolean): string {
  return `Urgent: ${slackName(pullRequest)}\nThis security update is in Merge now, and CI is green. Please ${approved ? 'merge' : 'approve and merge'} it right away. Commit: \`${pullRequest.headSha.slice(0, 7)}\``;
}

/** A code block that the text cannot close. GitHub reads no mention, link or HTML in it. */
export function codeBlock(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** The comment on a pull request that the worker closed. */
export function closeComment(prescreen: Pick<Prescreen, 'headSha' | 'verdict' | 'reason'>): string {
  const byAgent = prescreen.verdict === 'close' && prescreen.reason;
  return [
    `The factory closed this pull request. ${byAgent ? `The prescreen of ${prescreen.headSha} gave the verdict "close":` : 'A person moved its card to Close.'}`,
    ...(byAgent ? [codeBlock(prescreen.reason!)] : []),
    'If this is not correct, reopen the pull request.',
  ].join('\n\n');
}
