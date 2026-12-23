/**
 * The GitHub rules of the hotfix board. They replace Factory's default rules
 * for a merged and a closed pull request, but only for the cards on the
 * hotfix board. Every other card keeps the rules that it had.
 *
 * Factory's default rule moves a card to Done when its working pull request
 * merges. A hotfix card has more than one pull request: the original pull
 * request, and then one forward-merge pull request for each newer line and
 * for the final target. These rules read the pull requests of the issue on
 * GitHub, by their branch names, and move the card:
 *
 * - the original pull request merges: to Forward merge, which opens the
 *   forward-merge pull requests,
 * - the last pull request merges: to Done,
 * - every pull request is merged, but the factory skipped a target: to Needs
 *   a person, who confirms the skip,
 * - a person closes a pull request without a merge: to Needs a person.
 *
 * A security card (an issue of the security repository) has its original and
 * forward-merge pull requests in the embargo repository. When the last of
 * them merges, the card goes to Waiting for disclosure, not to Done. After a
 * person moved it to Disclose, it goes to Done when the last public pull
 * request merges.
 *
 * While the card is in Forward merge or Disclose, the rules do not move it:
 * the agent reads the same status when it ends its run.
 *
 * The rule for an opened pull request attaches the pull requests of a
 * security card to the card (see `opened` below). Factory's default rule
 * still decides for all other pull requests.
 *
 * A security card can also have sync pull requests (`sync/<issue>-...` in the
 * embargo repository, see `syncBranch()` in security.ts). They bring a public
 * line into an embargo line when the merge had conflicts. The agent then
 * reports the outcome that goes to a person. When a person merges the sync
 * pull request, the rules move the card from Needs a person back to the stage
 * that waited for it (`syncMove()`).
 */

import { defaultGithubRules, type GithubRuleOverrides } from '@mastra/factory/integrations/github/default-rules';

import type { RejectedIssue } from './issue.ts';
import { syncIssue, type HotfixIssueRef } from './security.ts';
import type { HotfixStatus } from './status.ts';

type Rule = NonNullable<GithubRuleOverrides['pullRequestMerged']>;
type RuleContext = Parameters<Rule>[0];
type RuleDecision = Awaited<ReturnType<Rule>>;

export interface HotfixRulesOptions {
  /** The key of the hotfix board. */
  boardKey: string;
  /** The phase keys that the rules move cards to and from. */
  phases: { build: string; review: string; embargoReview: string; forwardMerge: string; merging: string; needsPerson: string; done: string; canceled: string; disclosureWait: string; disclose: string };
  /** The issue of a card: in the repository of the release lines, or in the security repository. Null for every other card. */
  issueOf: (item: { url: string | null } | undefined) => HotfixIssueRef | null;
  /** Reads the hotfix of an issue on GitHub. */
  status: (issue: HotfixIssueRef) => Promise<HotfixStatus | RejectedIssue>;
  /** False while the configuration is not checked or is incorrect. Then every card keeps the other rules. Default: true. */
  enabled?: () => boolean;
}

/** The pull request of a GitHub event. */
export interface EventPullRequest {
  number: number;
  /** `owner/repo`. */
  repository: string;
  /** The head branch. */
  head: string;
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** True when the pull request is a pull request of the hotfix: of a target in its code repository, or of its disclosure. */
export function ownsPullRequest(status: HotfixStatus, pull: EventPullRequest): boolean {
  if (sameName(pull.repository, status.codeRepository) && [status.original, ...status.forward].some(target => target.head === pull.head)) return true;
  return (status.disclosure?.targets ?? []).some(target => sameName(target.repository, pull.repository) && target.head === pull.head);
}

/**
 * Where a hotfix card goes after a pull request of the issue merged or closed.
 * Null when it stays. `pull` is null when no event started the check (see
 * sweep.ts): then the merge of the original pull request moves nothing.
 */
export function hotfixMove(status: HotfixStatus, pull: EventPullRequest | null, phase: string | undefined, phases: HotfixRulesOptions['phases']): { stage: string; text: string } | null {
  if (!phase || [phases.done, phases.canceled, phases.forwardMerge, phases.disclose].includes(phase)) return null;
  const name = (repository: string) => (status.embargo ? repository : '');
  const closed = [
    ...[status.original, ...status.forward].filter(target => target.pullRequest?.state === 'closed').map(target => ({ repository: status.codeRepository, base: target.base, number: target.pullRequest!.number })),
    ...(status.disclosure?.targets ?? []).filter(target => target.pullRequest?.state === 'closed').map(target => ({ repository: target.repository, base: target.base, number: target.pullRequest!.number })),
  ];
  if (closed.length > 0) {
    if (phase === phases.needsPerson) return null;
    return {
      stage: phases.needsPerson,
      text: `Pull request ${closed.map(target => `${name(target.repository)}#${target.number} into ${target.base}`).join(', ')} was closed without a merge, so the fix does not reach every target. A person decides what happens next.`,
    };
  }
  const original = status.original.pullRequest;
  if (pull && original?.state === 'merged' && original.number === pull.number && sameName(pull.repository, status.codeRepository)) {
    // A card that waits for merges or for the disclosure already had its forward merge: GitHub sent the event again.
    if (phase === phases.merging || phase === phases.disclosureWait) return null;
    return { stage: phases.forwardMerge, text: `The original pull request ${name(status.codeRepository)}#${original.number} into ${status.original.base} merged. The factory now opens the forward-merge pull requests.` };
  }
  if (status.stage === 'disclosure-wait') {
    if (phase === phases.disclosureWait) return null;
    return {
      stage: phases.disclosureWait,
      text: `Every pull request of the security fix in ${status.codeRepository} is merged. When people are ready to release, a person moves the card to Disclose, and the factory opens the public pull requests.`,
    };
  }
  if (status.stage === 'all-merged') {
    const text = status.embargo
      ? 'Every public pull request of the security fix is merged. Release the lines, and then publish the security advisory.'
      : `Every pull request of the hotfix is merged, the one into ${status.forward[status.forward.length - 1]?.base ?? 'the final target'} too.`;
    return { stage: phases.done, text };
  }
  if (status.stage === 'confirm-skip' && phase !== phases.needsPerson) {
    const skipped = status.forward.filter(target => target.skipped).map(target => `${target.target} (${target.skipped})`);
    const next = status.embargo ? 'move the card to Disclose when people are ready to release' : 'move the card to Done';
    return {
      stage: phases.needsPerson,
      text: `Every pull request is merged, but the factory opened no pull request into ${skipped.join(', ')}. Confirm that the fix is not needed there, and then ${next}.`,
    };
  }
  return null;
}

/**
 * Where a security card goes after a person merged its sync pull request
 * `pull` into `base`. The card waits in Needs a person for it: then it goes
 * back to Forward merge, or to Building when the original pull request is not
 * merged yet. Null when it stays: a person moved it on already.
 */
export function syncMove(status: HotfixStatus, pull: EventPullRequest & { base: string }, phase: string | undefined, phases: HotfixRulesOptions['phases']): { stage: string; text: string } | null {
  if (phase !== phases.needsPerson) return null;
  const forward = status.original.pullRequest?.state === 'merged';
  return {
    stage: forward ? phases.forwardMerge : phases.build,
    text: `The sync pull request ${pull.repository}#${pull.number} merged, so ${pull.base} in ${pull.repository} has the head of the public ${pull.base}. The factory goes on with ${forward ? 'the forward merge' : 'the original pull request'}.`,
  };
}

/**
 * The rules for GithubIntegration. `base` holds the other rule overrides of
 * the deployment: the hotfix rules call them for the cards on other boards,
 * and Factory's default rules when they do not set the event.
 */
export function hotfixGithubRules(options: HotfixRulesOptions, base: GithubRuleOverrides = {}): GithubRuleOverrides {
  type Event = 'pullRequestOpened' | 'pullRequestMerged' | 'pullRequestClosed';
  const fallback = (event: Event): Rule | null | undefined => (event in base ? base[event] : defaultGithubRules[event]);

  /** Reads the hotfix of the issue. Null when it is not a correct hotfix issue, or when GitHub cannot be read: then `effect` tells in the log what happens. */
  const read = async (issue: HotfixIssueRef, effect: string): Promise<HotfixStatus | null> => {
    let status: HotfixStatus | RejectedIssue;
    try {
      status = await options.status(issue);
    } catch (error) {
      console.warn(`[hotfix] Could not read the pull requests of issue #${issue.number}, so ${effect}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    return 'stage' in status ? status : null;
  };

  /**
   * The hotfix of the issue, when the pull request of the event is one of its
   * pull requests. Null when it is not, or when GitHub cannot be read.
   */
  const hotfixOf = async (context: RuleContext, issue: HotfixIssueRef, effect: string): Promise<{ status: HotfixStatus; pull: EventPullRequest } | null> => {
    const pullRequest = context.pullRequest;
    if (!pullRequest) return null;
    // A pull request that is not a branch of the issue is not a pull request of the hotfix.
    const prefixes = [`hotfix/${issue.number}-`, ...(issue.security ? [`security/${issue.number}-`] : [])];
    if (!prefixes.some(prefix => pullRequest.headBranch.startsWith(prefix))) return null;
    const status = await read(issue, effect);
    if (!status) return null;
    const pull = { number: pullRequest.number, repository: context.repository.fullName, head: pullRequest.headBranch };
    return ownsPullRequest(status, pull) ? { status, pull } : null;
  };

  /** True when the pull request of the event comes from a sync branch of the security issue of the card. */
  const isSync = (context: RuleContext, issue: HotfixIssueRef): boolean =>
    issue.security && context.pullRequest !== undefined && syncIssue(context.pullRequest.headBranch) === issue.number;

  /** The hotfix of the issue, when the pull request of the event is its sync pull request in the embargo repository. */
  const syncOf = async (context: RuleContext, issue: HotfixIssueRef, effect: string): Promise<HotfixStatus | null> => {
    if (!isSync(context, issue)) return null;
    const status = await read(issue, effect);
    return status?.embargo && sameName(status.codeRepository, context.repository.fullName) ? status : null;
  };

  const decide = async (event: 'pullRequestMerged' | 'pullRequestClosed', context: RuleContext): Promise<RuleDecision> => {
    const other = fallback(event);
    if (context.board !== options.boardKey || options.enabled?.() === false) return other ? other(context) : undefined;
    const issue = options.issueOf(context.item);
    if (!issue) return undefined;
    if (isSync(context, issue)) {
      // A sync pull request that a person closed moves nothing: the card stays with the person.
      if (event !== 'pullRequestMerged' || !context.pullRequest) return undefined;
      const status = await syncOf(context, issue, 'the card stays where it is');
      if (!status) return undefined;
      const pull = { number: context.pullRequest.number, repository: context.repository.fullName, head: context.pullRequest.headBranch, base: context.pullRequest.baseBranch };
      const move = syncMove(status, pull, context.item?.stages[0], options.phases);
      if (!move) return undefined;
      return {
        type: 'transition',
        idempotencyKey: `${context.ingress.id}:hotfix-sync-${move.stage}`,
        board: options.boardKey,
        stage: move.stage,
        message: { text: move.text },
      };
    }
    const hotfix = await hotfixOf(context, issue, 'the card stays where it is');
    if (!hotfix) return undefined;
    const move = hotfixMove(hotfix.status, hotfix.pull, context.item?.stages[0], options.phases);
    if (!move) return undefined;
    return {
      type: 'transition',
      idempotencyKey: `${context.ingress.id}:hotfix-${move.stage}`,
      board: options.boardKey,
      stage: move.stage,
      message: { text: move.text },
    };
  };

  /**
   * Attaches each pull request of a security card to the card. Factory
   * attaches a pull request to the card that opened it only when the pull
   * request is in the repository of the issue of the card. The issue of a
   * security card is in the security repository, and its pull requests are in
   * the embargo repository, or in the public repositories for the disclosure.
   * So Factory gave each of them a card of its own on the Main board, and the
   * security card could not enter Review: "Review holds only cards with a pull
   * request".
   *
   * Factory evaluates an opened pull request two times. The first evaluation
   * (`pullRequestIntake`) files the pull request: this rule adds `attachTo` to
   * that decision. The second evaluation moves the card from Building to
   * Review, as for a hotfix card in the repository of the release lines. A
   * forward-merge or a public pull request opens after Building, so it moves
   * nothing.
   *
   * A sync pull request attaches too. But it is not the fix: when the agent
   * opens it in Building, the second evaluation must not move the card to
   * Review. The card goes to Needs a person with the outcome of the agent.
   *
   * A security card skips Review: Factory starts the review session in the
   * repository of the issue, where the pull request is not, and the session
   * cannot check it out. So the second evaluation moves it to Waiting for
   * review instead, where Claude Code and people review the pull request.
   */
  const opened = async (context: RuleContext): Promise<RuleDecision> => {
    const other = fallback('pullRequestOpened');
    const onBoard = context.board === options.boardKey && options.enabled?.() !== false;
    const item = context.item;
    const issue = onBoard ? options.issueOf(item) : null;
    const sync = issue !== null && isSync(context, issue);
    if (sync && context.pullRequestIntake !== true) return undefined;
    const decision = other ? await other(context) : undefined;
    if (onBoard && issue?.security && decision?.type === 'transition' && decision.stage === options.phases.review) {
      return { ...decision, stage: options.phases.embargoReview };
    }
    if (!onBoard || context.pullRequestIntake !== true) return decision;
    if (!decision || decision.type !== 'upsertLinkedWorkItem' || decision.attachTo || decision.closesIssue) return decision;
    // Only a pull request that the factory opened. The card of the pull request of a person stays as it is.
    if (!item || !issue?.security || !context.pullRequest?.factoryAuthored) return decision;
    const owned = sync ? await syncOf(context, issue, 'the pull request gets a card of its own') : await hotfixOf(context, issue, 'the pull request gets a card of its own');
    if (!owned) return decision;
    return { ...decision, attachTo: { workItemId: item.id } };
  };

  return {
    ...base,
    pullRequestOpened: opened,
    pullRequestMerged: context => decide('pullRequestMerged', context),
    pullRequestClosed: context => decide('pullRequestClosed', context),
  };
}
