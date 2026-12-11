import { LEVELS, type ReviewLevel, type RiskMap } from './risk-map.ts';

const RISK_HIGH_LABEL = 'risk: high';
const LEVEL_LINE = /^Review level: `?(review:(?:proof|marked|full))`?/;

export interface ChangedFile {
  filename: string;
  additions: number;
  deletions: number;
}

export interface Review {
  user: string;
  state: string;
  submittedAt: string;
}

export interface Decision {
  level: ReviewLevel;
  /** Why the pull request has this level. */
  reasons: string[];
  /** What stops the merge. Empty when the pull request is ready. */
  failures: string[];
}

/** "*" is any text in one folder name, "**" is any number of folders, "?" is one character. */
export function globToRegExp(glob: string): RegExp {
  let pattern = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!;
    if (char === '*' && glob[index + 1] === '*') {
      const slash = glob[index + 2] === '/';
      pattern += slash ? '(?:.*/)?' : '.*';
      index += slash ? 2 : 1;
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

export function matches(file: string, globs: readonly string[]): boolean {
  return globs.some(glob => globToRegExp(glob).test(file));
}

/** The text of a `## ` section, without HTML comments. Null when the description has no such section. */
export function sectionText(body: string, heading: string): string | null {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex(line => line.trim() === `## ${heading}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => /^## /.test(line));
  return (end < 0 ? rest : rest.slice(0, end))
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

/** The REVIEWERS of `.github/workflows/claude-review.yml` in opencrvs-core: the people who can approve a review:full pull request. */
export function parseReviewers(workflow: string): string[] {
  const match = /^\s*REVIEWERS:\s*(.+)$/m.exec(workflow);
  return match?.[1] ? match[1].trim().split(/\s+/) : [];
}

/** The people whose latest review approves the pull request. A later "changes requested" or a dismissal cancels an approval. */
export function approvers(reviews: readonly Review[]): string[] {
  const latest = new Map<string, string>();
  for (const review of [...reviews].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))) {
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) latest.set(review.user, review.state);
  }
  return [...latest].filter(([, state]) => state === 'APPROVED').map(([user]) => user);
}

const higher = (a: ReviewLevel, b: ReviewLevel): ReviewLevel => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

/**
 * Decides the review level of a pull request and what stops its merge.
 *
 * The level is the highest of: the areas of the changed files, review:full
 * for a diff over the size limit or the label "risk: high", and the level in
 * the first line of the description. So the agent can raise the level, and
 * the check never lowers it.
 */
export function decide(input: {
  files: readonly ChangedFile[];
  body: string | null;
  labels: readonly string[];
  reviews: readonly Review[];
  map: RiskMap;
  sections: readonly string[];
  reviewers: readonly string[];
}): Decision {
  const reasons: string[] = [];
  const failures: string[] = [];
  const marked: string[] = [];
  let level: ReviewLevel = 'review:proof';

  for (const area of input.map.areas) {
    const inArea = input.files.filter(({ filename }) => matches(filename, area.paths)).map(({ filename }) => filename);
    if (inArea.length === 0) continue;
    level = higher(level, area.level);
    reasons.push(`${area.level}: ${area.name}. ${area.reason} Files: ${inArea.join(', ')}`);
    if (area.level === 'review:marked') marked.push(...inArea);
  }

  const changedLines = input.files
    .filter(({ filename }) => !matches(filename, input.map.sizeLimitIgnore))
    .reduce((sum, { additions, deletions }) => sum + additions + deletions, 0);
  if (changedLines > input.map.sizeLimit) {
    level = 'review:full';
    reasons.push(`review:full: the pull request changes ${changedLines} lines, more than the limit of ${input.map.sizeLimit}.`);
  }
  if (input.labels.includes(RISK_HIGH_LABEL)) {
    level = 'review:full';
    reasons.push(`review:full: the Claude review gave the pull request the label "${RISK_HIGH_LABEL}".`);
  }

  const text = (input.body ?? '').replace(/\r\n/g, '\n');
  const firstLine = text.split('\n').find(line => line.trim()) ?? '';
  const stated = LEVEL_LINE.exec(firstLine.trim())?.[1] as ReviewLevel | undefined;
  const fromFiles = level;
  if (!stated) {
    failures.push('The first line of the description must give the review level, for example: Review level: `review:full`. <the reason in one line>');
  } else if (LEVELS.indexOf(stated) < LEVELS.indexOf(fromFiles)) {
    failures.push(`The first line says ${stated}, but the changes need ${fromFiles}. Change the first line to ${fromFiles}, and give the reason.`);
  } else if (stated !== fromFiles) {
    level = stated;
    reasons.push(`${stated}: the description raises the level.`);
  }

  for (const heading of input.sections) {
    const section = sectionText(text, heading);
    if (section === null) failures.push(`The description has no section "## ${heading}".`);
    else if (!section) failures.push(`The section "## ${heading}" is empty.`);
  }

  if (level === 'review:marked') {
    const scope = sectionText(text, 'Scope') ?? '';
    const unnamed = marked.filter(file => !scope.includes(file));
    if (unnamed.length > 0) {
      failures.push(`For review:marked, the section "## Scope" must name each file to read, with the lines and a reason. It does not name: ${unnamed.join(', ')}`);
    }
  }

  if (level === 'review:full') {
    const approved = approvers(input.reviews).filter(user => input.reviewers.includes(user));
    if (approved.length === 0) {
      failures.push(`review:full waits for an approval from one of the reviewers in claude-review.yml: ${input.reviewers.join(', ') || '(none found)'}.`);
    }
  }

  return { level, reasons, failures };
}
