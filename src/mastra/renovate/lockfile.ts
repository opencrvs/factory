import { posix } from 'node:path';

import { parse } from 'yaml';

/**
 * Finds where a package is installed, from a pnpm v9 lockfile. It is the
 * TypeScript version of `.github/scripts/renovate-prescreen/dependency-chains.mjs`
 * in opencrvs-core.
 */

const MAX_CHAINS_PER_VERSION = 8;
const MAX_CHAIN_LENGTH = 12;
const DEPENDENCY_KINDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

type DependencyKind = (typeof DEPENDENCY_KINDS)[number];

interface Lockfile {
  overrides?: Record<string, string>;
  importers?: Record<string, Partial<Record<DependencyKind, Record<string, { specifier: string; version: string }>>>>;
  snapshots?: Record<string, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } | null>;
}

interface WorkspacePackage {
  /** The path of the workspace package from the root of the repository. */
  importer: string;
  kinds: DependencyKind[];
}

export interface PackageUsage {
  lockfile: string;
  package: string;
  /** The overrides that apply to the package, also scoped ones such as `node-gyp>glob`. */
  overrides: Record<string, string>;
  directDependents: Array<{ importer: string; kind: DependencyKind; specifier: string; version: string }>;
  installedVersions: Array<{ version: string; workspacePackages: WorkspacePackage[]; exampleChains: string[] }>;
}

type Parent = { importer: string; kind: DependencyKind } | { snapshot: string };

/** `glob@10.5.0(supports-color@8.1.1)` is the package `glob` in the version `10.5.0`. */
function readSnapshotKey(key: string): { name: string; version: string } {
  const at = key.indexOf('@', 1);
  if (at === -1) return { name: key, version: '' };
  return { name: key.slice(0, at), version: key.slice(at + 1).replace(/\(.*$/, '') };
}

/**
 * A lockfile reference is a version (`10.5.0(peer@1)`), or an alias
 * (`string-width@4.2.3`) when the package is installed under another name.
 */
function snapshotKeyOf(name: string, reference: string): string | null {
  if (reference.startsWith('link:') || reference.startsWith('file:')) return null;
  const isAlias = reference.indexOf('@', 1) > 0 && !/^\d/.test(reference);
  return isAlias ? reference : `${name}@${reference}`;
}

/**
 * An override key is `<name>[@<range>]`, and it can start with parents such
 * as `node-gyp>`. A range can hold `>=`, so `>` before `=` is not a separator.
 */
function overrideTargets(key: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|>(?!=))${escaped}(@(?:[^>]|>=)*)?$`).test(key);
}

/** Reads a lockfile one time. The function that it returns then answers for each package. */
export function readLockfile(text: string, label: string): (packageName: string) => PackageUsage {
  const lockfile = parse(text) as Lockfile;
  const importers = Object.entries(lockfile.importers ?? {}).map(([importer, sections]) => ({ path: posix.join(posix.dirname(label), importer || '.'), sections }));
  const snapshots = Object.entries(lockfile.snapshots ?? {});
  const parentsOf = new Map<string, Parent[]>();

  function addParent(child: string | null, parent: Parent): void {
    if (!child) return;
    const parents = parentsOf.get(child);
    if (parents) parents.push(parent);
    else parentsOf.set(child, [parent]);
  }

  for (const { path, sections } of importers) {
    for (const kind of DEPENDENCY_KINDS) {
      for (const [name, entry] of Object.entries(sections[kind] ?? {})) addParent(snapshotKeyOf(name, entry.version), { importer: path, kind });
    }
  }
  for (const [key, snapshot] of snapshots) {
    for (const [name, reference] of Object.entries({ ...snapshot?.dependencies, ...snapshot?.optionalDependencies })) addParent(snapshotKeyOf(name, reference), { snapshot: key });
  }

  /** Walks up from the installed copies of one version to the workspace packages. The shortest chains come first. */
  function chainsTo(targets: string[]): Pick<PackageUsage['installedVersions'][number], 'workspacePackages' | 'exampleChains'> {
    const kindsOf = new Map<string, Set<DependencyKind>>();
    const chains = new Set<string>();
    const visited = new Set(targets);
    const queue = targets.map(target => [target]);
    for (let path = queue.shift(); path; path = queue.shift()) {
      for (const parent of parentsOf.get(path[0]!) ?? []) {
        if ('importer' in parent) {
          kindsOf.set(parent.importer, (kindsOf.get(parent.importer) ?? new Set()).add(parent.kind));
          if (chains.size < MAX_CHAINS_PER_VERSION && path.length <= MAX_CHAIN_LENGTH) {
            chains.add([`${parent.importer} [${parent.kind}]`, ...path.map(step => step.replace(/\(.*$/, ''))].join(' > '));
          }
        } else if (!visited.has(parent.snapshot)) {
          // A package can be in many chains. One visit keeps the walk fast.
          visited.add(parent.snapshot);
          queue.push([parent.snapshot, ...path]);
        }
      }
    }
    return { workspacePackages: [...kindsOf].map(([importer, kinds]) => ({ importer, kinds: [...kinds] })), exampleChains: [...chains] };
  }

  return packageName => {
    const copies = new Map<string, string[]>();
    for (const [key] of snapshots) {
      const { name, version } = readSnapshotKey(key);
      if (name === packageName) copies.set(version, [...(copies.get(version) ?? []), key]);
    }
    return {
      lockfile: label,
      package: packageName,
      overrides: Object.fromEntries(Object.entries(lockfile.overrides ?? {}).filter(([key]) => overrideTargets(key, packageName))),
      directDependents: importers.flatMap(({ path, sections }) =>
        DEPENDENCY_KINDS.flatMap(kind => {
          const entry = sections[kind]?.[packageName];
          return entry ? [{ importer: path, kind, specifier: entry.specifier, version: entry.version }] : [];
        }),
      ),
      installedVersions: [...copies].map(([version, keys]) => ({ version, ...chainsTo(keys) })),
    };
  };
}
