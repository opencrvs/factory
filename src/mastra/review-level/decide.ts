import { LEVELS, type ReviewLevel, type RiskArea, type RiskMap } from './risk-map.ts';

const RISK_HIGH_LABEL = 'risk: high';

/** The GitHub alert type of the callout for each level. */
const CALLOUT_TYPES: Record<ReviewLevel, string> = {
  'review:proof': 'TIP',
  'review:marked': 'IMPORTANT',
  'review:full': 'WARNING',
};

/** The callout: `> [!TIP]` and then `> Review level: proof. ...`. */
const CALLOUT = /^> \[!(?:TIP|IMPORTANT|WARNING)\]\s*\n> Review level: (proof|marked|full)\b[^\n]*(?:\n>[^\n]*)*/;
/** The first line that the descriptions had before the callout. */
const OLD_LEVEL_LINE = /^Review level: `?review:(proof|marked|full)`?[^\n]*/;

export interface ChangedFile {
  filename: string;
  additions: number;
  deletions: number;
  /** The diff of the file. GitHub leaves it out for a binary or a very large file. */
  patch?: string;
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
  /** The level that the callout gives, or null when the description has no callout. */
  stated: ReviewLevel | null;
  /** The changed files in an area of the risk map. A person reads them first. */
  risky: Array<{ filename: string; area: RiskArea }>;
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

/**
 * The level that the top of the description gives: the callout, or the
 * first line "Review level: `review:<level>`" of older descriptions. Null when
 * there is neither.
 */
export function statedLevel(body: string | null): { level: ReviewLevel; format: 'callout' | 'line' } | null {
  const text = (body ?? '').replace(/\r\n/g, '\n').trimStart();
  const callout = CALLOUT.exec(text);
  if (callout?.[1]) return { level: `review:${callout[1]}` as ReviewLevel, format: 'callout' };
  const line = OLD_LEVEL_LINE.exec(text);
  return line?.[1] ? { level: `review:${line[1]}` as ReviewLevel, format: 'line' } : null;
}

/** The callout at the top of the description. GitHub shows it as a coloured box. */
export function renderCallout(level: ReviewLevel, reason: string): string {
  const text: Record<ReviewLevel, string> = {
    'review:proof': 'Review level: proof. The proof in the description is enough, so no code reading is needed.',
    'review:marked': 'Review level: marked. Read only the lines that the review comments of the factory mark.',
    'review:full': `Review level: full. Read all the code. ${reason}`.trim(),
  };
  return `> [!${CALLOUT_TYPES[level]}]\n> ${text[level]}`;
}

/** The description with the callout of `level` at the top, in place of the callout or the level line that it had. */
export function withCallout(body: string | null, level: ReviewLevel, reason: string): string {
  const text = (body ?? '').replace(/\r\n/g, '\n').trimStart();
  const rest = text.replace(CALLOUT, '').replace(OLD_LEVEL_LINE, '').trimStart();
  return `${renderCallout(level, reason)}\n\n${rest}`.trimEnd() + '\n';
}

/** The first added line of a file in its patch, in the numbering of the new file. Null when the patch adds no line. */
export function firstAddedLine(patch: string | undefined): number | null {
  if (!patch) return null;
  let line = 0;
  for (const text of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (text.startsWith('+')) return line;
    if (!text.startsWith('-') && !text.startsWith('\\')) line++;
  }
  return null;
}

const higher = (a: ReviewLevel, b: ReviewLevel): ReviewLevel => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

/**
 * Decides the review level of a pull request and what stops its merge.
 *
 * The level is the highest of: the areas of the changed files, review:full
 * for a diff over the size limit or the label "risk: high", and the level in
 * the callout of the description. So the agent can raise the level, and the
 * check never lowers it. A missing or lower callout is not a failure: the
 * worker writes the right callout.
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
  const risky: Decision['risky'] = [];
  let level: ReviewLevel = 'review:proof';

  for (const area of input.map.areas) {
    const inArea = input.files.filter(({ filename }) => matches(filename, area.paths)).map(({ filename }) => filename);
    if (inArea.length === 0) continue;
    level = higher(level, area.level);
    reasons.push(`${area.level}: ${area.name}. ${area.reason} Files: ${inArea.join(', ')}`);
    for (const filename of inArea) if (!risky.some(item => item.filename === filename)) risky.push({ filename, area });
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

  const stated = statedLevel(input.body)?.level ?? null;
  if (stated && LEVELS.indexOf(stated) > LEVELS.indexOf(level)) {
    level = stated;
    reasons.push(`${stated}: the description raises the level.`);
  }

  const text = (input.body ?? '').replace(/\r\n/g, '\n');
  for (const heading of input.sections) {
    const section = sectionText(text, heading);
    if (section === null) failures.push(`The description has no section "## ${heading}".`);
    else if (!section) failures.push(`The section "## ${heading}" is empty.`);
  }

  if (level === 'review:full') {
    const approved = approvers(input.reviews).filter(user => input.reviewers.includes(user));
    if (approved.length === 0) {
      failures.push(`review:full waits for an approval from one of the reviewers in claude-review.yml: ${input.reviewers.join(', ') || '(none found)'}.`);
    }
  }

  return { level, reasons, failures, stated, risky };
}
