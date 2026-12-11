import { z } from 'zod';

/**
 * The kinds of finding. The section "Source" of the issue body gives the
 * kind, and the Triage and Root cause stages read it there.
 */
export const FINDING_KINDS = ['bug', 'perf', 'flaky'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** The label of a new issue for a problem that came back after its issue was closed. */
export const REGRESSION_LABEL = 'regression';

/** The longest text that the body gets from the evidence. GitHub stops an issue body at 65536 characters. */
export const MAX_EVIDENCE_TEXT = 20_000;

/** What an input gives to fileFinding. */
export const findingInputSchema = z.object({
  title: z.string().trim().min(1).max(200).describe('The issue title. Name the problem, for example "Flaky E2E test: declaration is sent for approval".'),
  summary: z.string().trim().min(1).max(5000).describe('What is wrong, in one or two short paragraphs, for a person who does not read code.'),
  source: z
    .string()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase words with hyphens, for example flaky-e2e.')
    .max(40)
    .describe('The input that found the problem, for example flaky-e2e. The project field Source of the issue gets it.'),
  kind: z.enum(FINDING_KINDS).describe('The section "Source" of the issue body gives it.'),
  fingerprint: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('The same problem always gives the same fingerprint, and a different problem gives a different one. fileFinding keeps one issue for each fingerprint.'),
  evidence: z.object({
    text: z.string().max(MAX_EVIDENCE_TEXT).default('').describe('Markdown: counts, error lines and other facts.'),
    links: z
      .array(z.object({ label: z.string().trim().min(1).max(200), url: z.url({ protocol: /^https?$/ }) }))
      .max(20)
      .default([])
      .describe('Links to the runs, reports or logs that show the problem.'),
  }),
  reproduction: z.string().trim().min(1).max(5000).describe('Markdown: the command or the steps that show the problem.'),
  dryRun: z.boolean().default(true).describe('When true, fileFinding changes nothing on GitHub. It writes what it would do to the log and to the database.'),
});

export type FindingInput = z.output<typeof findingInputSchema>;

/**
 * The labels of a new issue for the finding. Only a regression gets one. The
 * routes find the issues of the inputs by their author, the Factory GitHub
 * App, and the input gate reads the source from the findings table.
 */
export function findingLabels(regression: boolean): string[] {
  return regression ? [REGRESSION_LABEL] : [];
}

/**
 * The body of a new issue. Every finding has the same sections, and the issue
 * template "Finding" in opencrvs-core has the same sections for people:
 * Summary, Source, Evidence, Reproduction and Fingerprint.
 */
export function renderFindingBody(finding: FindingInput, previousIssue?: { number: number; url: string }): string {
  return [
    '## Summary',
    '',
    noMentions(finding.summary),
    '',
    '## Source',
    '',
    `The \`${finding.source}\` input of the OpenCRVS factory found this problem. Kind: \`${finding.kind}\`.`,
    ...(previousIssue
      ? ['', `This problem came back. The earlier issue, [#${previousIssue.number}](${previousIssue.url}), is closed.`]
      : []),
    '',
    '## Evidence',
    '',
    renderEvidence(finding.evidence),
    '',
    '## Reproduction',
    '',
    noMentions(finding.reproduction),
    '',
    '## Fingerprint',
    '',
    codeSpan(finding.fingerprint),
    '',
  ].join('\n');
}

/** The comment on the open issue when an input finds the same problem again. */
export function renderSeenAgainComment(finding: FindingInput, seen: { count: number; firstSeen: Date }): string {
  return [
    `The \`${finding.source}\` input found this problem again. It has found it ${seen.count} times since ${seen.firstSeen.toISOString().slice(0, 10)}.`,
    '',
    '## Evidence',
    '',
    renderEvidence(finding.evidence),
    '',
  ].join('\n');
}

function renderEvidence(evidence: FindingInput['evidence']): string {
  const parts = [
    ...(evidence.text.trim() ? [noMentions(evidence.text.trim())] : []),
    ...(evidence.links.length > 0 ? [evidence.links.map(({ label, url }) => `- [${escapeLinkLabel(label)}](${url})`).join('\n')] : []),
  ];
  return parts.length > 0 ? parts.join('\n\n') : 'The input gave no evidence.';
}

/**
 * Stops `@name` in the text from notifying a person or a team. Error lines can
 * hold package names such as `@opencrvs/toolkit`, and GitHub reads that as a
 * team mention. The text in code spans and code blocks does not change,
 * because GitHub does not read mentions there and a command must stay as it is.
 */
export function noMentions(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/@(?=[A-Za-z0-9])/g, '@​')))
    .join('');
}

/** A code span that holds any text, also text with backticks. */
function codeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longestRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function escapeLinkLabel(label: string): string {
  return noMentions(label).replace(/[[\]]/g, '\\$&');
}
