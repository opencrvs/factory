/**
 * The configuration of the hotfix board. It comes from environment variables,
 * like the other settings of the factory (see index.ts and .env.example).
 *
 * A hotfix issue names the oldest supported release line that needs the fix,
 * with a label such as `hotfix:2.0.x`. The factory fixes the issue on that
 * line, and then carries the fix forward to each newer supported line and to
 * the final target (develop).
 */

/** A repository on GitHub. */
export interface RepositoryRef {
  owner: string;
  repo: string;
}

export interface HotfixConfig {
  /** The repository of the release lines, for example opencrvs/opencrvs-core. */
  repository: RepositoryRef;
  /** The supported release lines, oldest first, for example `2.0.x` and `2.1.x`. */
  supportedLines: string[];
  /** The branch that gets every fix last, for example `develop`. */
  finalTarget: string;
  /** The repository of the release notes, for example opencrvs/documentation. */
  documentationRepository: RepositoryRef;
  /** The label of a security issue. The factory compares labels without case. */
  securityLabel: string;
}

/** The prefix of the label that gives the version of a hotfix issue: `hotfix:2.0.x`. */
export const VERSION_LABEL_PREFIX = 'hotfix:';

/** The label of a supported line, for example `hotfix:2.0.x`. */
export function versionLabel(line: string): string {
  return `${VERSION_LABEL_PREFIX}${line}`;
}

const LINE = /^(\d+)\.(\d+)\.x$/;

/** The major and minor parts of a line such as `2.0.x`, or null when the line has a different form. */
export function parseLine(line: string): { major: number; minor: number } | null {
  const match = LINE.exec(line);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/** The branch of a release line: `release/2.0.x`. */
export function lineBranch(line: string): string {
  return `release/${line}`;
}

/**
 * Finds the problems in a list of supported lines. Each line must have the
 * form `<major>.<minor>.x`, and the lines must be in version order, oldest
 * first, with no line two times. Returns an empty list when the lines are
 * correct.
 */
export function lineProblems(lines: readonly string[]): string[] {
  const problems: string[] = [];
  if (lines.length === 0) problems.push('There is no supported line.');
  let previous: { line: string; major: number; minor: number } | null = null;
  for (const line of lines) {
    const parsed = parseLine(line);
    if (!parsed) {
      problems.push(`The line "${line}" does not have the form <major>.<minor>.x, for example 2.0.x.`);
      continue;
    }
    if (previous && (parsed.major < previous.major || (parsed.major === previous.major && parsed.minor <= previous.minor))) {
      problems.push(`The line ${line} comes after ${previous.line}, but it is not newer. Put the lines in version order, oldest first.`);
    }
    previous = { line, ...parsed };
  }
  return problems;
}

function parseRepository(name: string, raw: string | undefined, fallback: RepositoryRef): RepositoryRef {
  const value = raw?.trim();
  if (!value) return fallback;
  const match = /^([A-Za-z0-9-]+)\/([\w.-]+)$/.exec(value);
  if (!match?.[1] || !match[2]) throw new Error(`${name} has an incorrect value "${value}". Use <owner>/<repository>, for example opencrvs/opencrvs-core.`);
  return { owner: match[1], repo: match[2] };
}

/**
 * Reads the configuration from the environment. Returns null when
 * FACTORY_HOTFIX_LINES is not set: then the factory has no hotfix board.
 *
 * - FACTORY_HOTFIX_LINES: the supported lines, oldest first, separated by commas, for example `2.0.x,2.1.x`.
 * - FACTORY_HOTFIX_REPOSITORY: default `opencrvs/opencrvs-core`.
 * - FACTORY_HOTFIX_FINAL_TARGET: default `develop`.
 * - FACTORY_HOTFIX_DOCUMENTATION_REPOSITORY: default `opencrvs/documentation`.
 * - FACTORY_HOTFIX_SECURITY_LABEL: default `security`.
 *
 * It does not check the lines. Use lineProblems() and checkHotfixConfig() for that.
 */
export function parseHotfixConfig(env: Record<string, string | undefined>): HotfixConfig | null {
  const lines = (env.FACTORY_HOTFIX_LINES ?? '')
    .split(',')
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  return {
    repository: parseRepository('FACTORY_HOTFIX_REPOSITORY', env.FACTORY_HOTFIX_REPOSITORY, { owner: 'opencrvs', repo: 'opencrvs-core' }),
    supportedLines: lines,
    finalTarget: env.FACTORY_HOTFIX_FINAL_TARGET?.trim() || 'develop',
    documentationRepository: parseRepository('FACTORY_HOTFIX_DOCUMENTATION_REPOSITORY', env.FACTORY_HOTFIX_DOCUMENTATION_REPOSITORY, {
      owner: 'opencrvs',
      repo: 'documentation',
    }),
    securityLabel: env.FACTORY_HOTFIX_SECURITY_LABEL?.trim() || 'security',
  };
}

/**
 * Checks the configuration when the factory starts: the form and the order
 * of the lines, and that the branch `release/<line>` and the final target
 * exist. Returns the problems. An empty list means that the configuration is
 * correct. When the factory cannot read a branch, that is a problem too.
 */
export async function checkHotfixConfig(config: HotfixConfig, branchExists: (branch: string) => Promise<boolean>): Promise<string[]> {
  const problems = lineProblems(config.supportedLines);
  if (problems.length > 0) return problems;
  for (const branch of [...config.supportedLines.map(lineBranch), config.finalTarget]) {
    try {
      if (!(await branchExists(branch))) problems.push(`The branch ${branch} does not exist in ${config.repository.owner}/${config.repository.repo}.`);
    } catch (error) {
      problems.push(`Could not read the branch ${branch}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems;
}
