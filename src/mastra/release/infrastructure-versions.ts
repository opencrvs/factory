import { createHash } from 'node:crypto';

import type { VersionFileMismatch } from './scope.ts';

/**
 * The version fields of opencrvs/infrastructure that its init-release.yml sets
 * on release/X.Y.x when it starts a release, besides package.json and the
 * changelog. A wrong one makes a deploy use the charts or the images of
 * another release.
 *
 * As for the version files of core, a file or a field that the line does not
 * have is not checked: release/2.0.x and release/1.9.x have no
 * OPENCRVS_CHART_VERSION, and the bootstrap script of release/2.1.x has no
 * pins. init-release.yml changes only the lines that are there.
 */

/** Reads a file at a commit. Null when the file does not exist. */
export type ReadFile = (path: string) => Promise<string | null>;

export const DEPLOY_OPENCRVS = '.github/workflows/deploy-opencrvs.yml';
export const DEPLOY_DEPENDENCIES = '.github/workflows/deploy-dependencies.yml';
export const BOOTSTRAP_SCRIPT = 'scripts/bootstrap/opencrvs-bootstrap.sh';
/** The helper scripts that the bootstrap script downloads, by the variable that holds their SHA-256 sum. */
export const BOOTSTRAP_HELPERS: Record<string, string> = {
  CREATE_PROVISION_USER_SHA256: 'scripts/bootstrap/create-provision-user.sh',
  NODE_RUNNER_SHA256: 'scripts/bootstrap/node-runner.sh',
};

/** A YAML or shell value with no quotes and no comment: `'v2.1.5' # x` → v2.1.5. */
function plain(value: string): string {
  return value
    .trim()
    .replace(/\s+#.*$/, '')
    .replace(/^(['"])(.*)\1$/, '$2');
}

/** The value of a `NAME: value` line, such as an env of a workflow: `  OPENCRVS_CHART_VERSION: "v2.1.5"` → v2.1.5. Null when there is none. */
export function indentedField(text: string, name: string): string | null {
  const match = new RegExp(`^\\s*${name}:[ \\t]*(\\S.*)$`, 'm').exec(text);
  return match ? plain(match[1]!) : null;
}

/**
 * The defaults of a workflow input, one for each trigger that declares the
 * input with a default (workflow_dispatch has one, workflow_call often not).
 * A default belongs to the input when it is more indented than the input.
 */
export function inputDefaults(text: string, input: string): string[] {
  const lines = text.split('\n');
  const defaults: string[] = [];
  lines.forEach((line, index) => {
    const key = new RegExp(`^(\\s*)${input}:\\s*$`).exec(line);
    if (!key) return;
    const indent = key[1]!.length;
    for (const next of lines.slice(index + 1)) {
      if (next.trim() === '') continue;
      if (next.length - next.trimStart().length <= indent) return;
      const value = /^\s*default:[ \t]*(\S.*)$/.exec(next);
      if (value) {
        defaults.push(plain(value[1]!));
        return;
      }
    }
  });
  return defaults;
}

/** The value of a shell variable: `INFRASTRUCTURE_VERSION="v2.2.0"` → v2.2.0. Null when there is none. */
export function shellVariable(text: string, name: string): string | null {
  const match = new RegExp(`^${name}=(\\S*)`, 'm').exec(text);
  return match ? plain(match[1]!) : null;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The version fields of opencrvs/infrastructure at a commit that are not for
 * the release `version` (X.Y.Z): the chart versions and the default image tags
 * of the deploy workflows, and the pins of the bootstrap script (its version
 * and the SHA-256 sums of its helper scripts).
 */
export async function infrastructureVersionMismatches(read: ReadFile, input: { version: string }): Promise<VersionFileMismatch[]> {
  const tag = `v${input.version}`;
  const mismatches: VersionFileMismatch[] = [];
  const check = (file: string, field: string, found: string | null, expected: string) => {
    if (found !== null && found !== expected) mismatches.push({ file, field, found, expected });
  };
  const deploy = (await read(DEPLOY_OPENCRVS)) ?? '';
  check(DEPLOY_OPENCRVS, 'OPENCRVS_CHART_VERSION', indentedField(deploy, 'OPENCRVS_CHART_VERSION'), tag);
  for (const name of ['core-image-tag', 'countryconfig-image-tag']) {
    for (const found of inputDefaults(deploy, name)) check(DEPLOY_OPENCRVS, `${name} default`, found, tag);
  }
  check(DEPLOY_DEPENDENCIES, 'DEPENDENCIES_CHART_VERSION', indentedField((await read(DEPLOY_DEPENDENCIES)) ?? '', 'DEPENDENCIES_CHART_VERSION'), tag);
  const bootstrap = (await read(BOOTSTRAP_SCRIPT)) ?? '';
  check(BOOTSTRAP_SCRIPT, 'INFRASTRUCTURE_VERSION', shellVariable(bootstrap, 'INFRASTRUCTURE_VERSION'), tag);
  for (const [variable, helper] of Object.entries(BOOTSTRAP_HELPERS)) {
    const found = shellVariable(bootstrap, variable);
    if (found === null) continue;
    const text = await read(helper);
    check(BOOTSTRAP_SCRIPT, variable, found, text === null ? `the SHA-256 of ${helper} (missing)` : sha256(text));
  }
  return mismatches;
}

/** One line for each mismatch, as the problem of the version files of core names them. */
export function describeMismatches(mismatches: readonly VersionFileMismatch[]): string {
  return mismatches.map(entry => `${entry.file} ${entry.field} is ${entry.found ?? '(none)'}, not ${entry.expected}`).join('; ');
}
