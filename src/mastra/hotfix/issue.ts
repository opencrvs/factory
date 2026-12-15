import { lineBranch, repositoryName, VERSION_LABEL_PREFIX, versionLabel, type HotfixConfig } from './config.ts';

/** A branch that gets the fix, and the branch of its pull request. */
export interface HotfixTarget {
  /** The line, such as `2.1.x`, or the final target, such as `develop`. */
  target: string;
  /** The branch that the pull request goes into: `release/2.1.x` or `develop`. */
  base: string;
  /** The branch of the pull request: `hotfix/14194-20x` or `hotfix/14194-into-21x`. */
  head: string;
}

/** The plan of a hotfix issue that the factory takes. */
export interface AcceptedIssue {
  ok: true;
  issue: number;
  /** The oldest line that needs the fix, from the version label. */
  line: string;
  /** The issue is a security issue. Its public pull requests do not describe the vulnerability. */
  security: boolean;
  /**
   * The issue is in the security repository (the security mode). Its original
   * and forward-merge pull requests go into the embargo repository, and the
   * public pull requests open only at the disclosure.
   */
  embargo: boolean;
  /** The repository of the original and forward-merge pull requests, as `owner/repo`. */
  codeRepository: string;
  /** The original pull request: from `hotfix/<issue>-<line without dots>` into `release/<line>`. */
  original: HotfixTarget;
  /** The forward-merge pull requests, newer lines first in version order, then the final target. */
  forward: HotfixTarget[];
}

export interface RejectedIssue {
  ok: false;
  issue: number;
  code: 'no-version' | 'many-versions' | 'unsupported-version';
  /** The reason, for the comment on the issue. */
  reason: string;
}

export type IssueCheck = AcceptedIssue | RejectedIssue;

/** The marker in the comment of the factory that rejects an issue, so that it comments only one time. */
export const REJECTED_MARKER = '<!-- opencrvs-factory:hotfix-rejected -->';

/** A link to a GitHub security advisory, for example GHSA-abcd-1234-wxyz. */
const ADVISORY = /\bGHSA(?:-[23456789cfghjmpqrvwx]{4}){3}\b/i;

/** `2.0.x` → `20x`, `develop` → `develop`. */
function compact(target: string): string {
  return target.replaceAll('.', '');
}

/** The branch of the original pull request: `hotfix/14194-20x`. */
export function originalBranch(issue: number, line: string): string {
  return `hotfix/${issue}-${compact(line)}`;
}

/** The branch of a forward-merge pull request: `hotfix/14194-into-21x` or `hotfix/14194-into-develop`. */
export function forwardBranch(issue: number, target: string): string {
  return `hotfix/${issue}-into-${compact(target)}`;
}

/**
 * The targets of an issue for `line`: the line itself, each newer supported
 * line in version order, and the final target. The line must be supported.
 */
export function targetsOf(config: HotfixConfig, issue: number, line: string): { original: HotfixTarget; forward: HotfixTarget[] } {
  const index = config.supportedLines.indexOf(line);
  if (index < 0) throw new Error(`The line ${line} is not a supported line.`);
  const newer = config.supportedLines.slice(index + 1);
  return {
    original: { target: line, base: lineBranch(line), head: originalBranch(issue, line) },
    forward: [
      ...newer.map(target => ({ target, base: lineBranch(target), head: forwardBranch(issue, target) })),
      { target: config.finalTarget, base: config.finalTarget, head: forwardBranch(issue, config.finalTarget) },
    ],
  };
}

/** The versions that the labels of an issue name: `hotfix:2.0.x` → `2.0.x`. */
export function versionsInLabels(labels: readonly string[]): string[] {
  return [
    ...new Set(
      labels
        .map(label => label.trim())
        .filter(label => label.toLowerCase().startsWith(VERSION_LABEL_PREFIX))
        .map(label => label.slice(VERSION_LABEL_PREFIX.length).trim()),
    ),
  ];
}

/**
 * A security issue: it has the security label, or its body links a GitHub
 * security advisory. Labels compare without case.
 */
export function isSecurityIssue(config: HotfixConfig, issue: { labels: readonly string[]; body?: string | null }): boolean {
  const label = config.securityLabel.toLowerCase();
  return issue.labels.some(name => name.trim().toLowerCase() === label) || ADVISORY.test(issue.body ?? '');
}

/**
 * Checks a hotfix issue. The issue must have exactly one version label, and
 * the version must be a supported line. Returns the targets of the issue, or
 * the reason why the factory rejects it.
 */
export function checkIssue(config: HotfixConfig, issue: { number: number; labels: readonly string[]; body?: string | null }): IssueCheck {
  const versions = versionsInLabels(issue.labels);
  const supported = config.supportedLines.map(versionLabel).join(', ');
  if (versions.length === 0) {
    return {
      ok: false,
      issue: issue.number,
      code: 'no-version',
      reason: `The issue has no version. Add one label for the oldest supported line that needs the fix: ${supported}.`,
    };
  }
  if (versions.length > 1) {
    return {
      ok: false,
      issue: issue.number,
      code: 'many-versions',
      reason: `The issue has more than one version (${versions.map(versionLabel).join(', ')}). Keep only the label of the oldest supported line that needs the fix. The factory carries the fix to the newer lines and to ${config.finalTarget}.`,
    };
  }
  const [line] = versions as [string];
  if (!config.supportedLines.includes(line)) {
    return {
      ok: false,
      issue: issue.number,
      code: 'unsupported-version',
      reason: `The version ${line} is not a supported line. The supported lines are: ${supported}.`,
    };
  }
  return {
    ok: true,
    issue: issue.number,
    line,
    security: isSecurityIssue(config, issue),
    embargo: false,
    codeRepository: repositoryName(config.repository),
    ...targetsOf(config, issue.number, line),
  };
}

/** The comment of the factory that rejects an issue. */
export function rejectionComment(check: RejectedIssue): string {
  return [
    REJECTED_MARKER,
    `The factory cannot take this hotfix issue: ${check.reason}`,
    '',
    'The card is now in Canceled on the hotfix board. Correct the labels, and then move the card to Check to check it again.',
  ].join('\n');
}
