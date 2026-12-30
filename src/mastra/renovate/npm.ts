import { errorText } from './text.ts';

const DAY_MS = 86_400_000;

interface Packument {
  'dist-tags'?: Record<string, string>;
  time?: Record<string, string>;
  versions?: Record<string, { deprecated?: string }>;
  repository?: string | { url?: string };
}

export interface NpmFacts {
  targets: Array<{ version: string; publishedAt: string | null; ageInDays: number | null; deprecated: string | null }>;
  latestVersion: string | null;
  latestDeprecated: string | null;
  lastPublishAt: string | null;
  /** The GitHub repository of the source, for example `isaacs/minimatch`. */
  repository: string | null;
}

export type NpmLookup = (packageName: string, versions: string[]) => Promise<NpmFacts | { error: string }>;

export function readPackument(packument: Packument, versions: string[], now: number): NpmFacts {
  const time = packument.time ?? {};
  const latest = packument['dist-tags']?.latest ?? null;
  const url = typeof packument.repository === 'string' ? packument.repository : packument.repository?.url;
  const repository = /github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?(?:[/#]|$)/.exec(url ?? '');
  // `modified` also changes when a version is only deprecated, so it is not a publish.
  const published = Object.entries(time)
    .filter(([key]) => key !== 'created' && key !== 'modified')
    .map(([, at]) => at)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return {
    targets: versions.map(version => {
      const publishedAt = time[version] ?? null;
      return { version, publishedAt, ageInDays: publishedAt ? Math.floor((now - Date.parse(publishedAt)) / DAY_MS) : null, deprecated: packument.versions?.[version]?.deprecated ?? null };
    }),
    latestVersion: latest,
    latestDeprecated: (latest && packument.versions?.[latest]?.deprecated) || null,
    lastPublishAt: published.at(-1) ?? null,
    repository: repository ? `${repository[1]}/${repository[2]}` : null,
  };
}

/** Reads the npm registry. A failed lookup is a fact with an error, so that one package cannot stop the prescreen. */
export function npmLookup(): NpmLookup {
  return async (packageName, versions) => {
    try {
      const response = await fetch(`https://registry.npmjs.org/${packageName.replaceAll('/', '%2F')}`, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) return { error: `The npm registry returned ${response.status}.` };
      return readPackument((await response.json()) as Packument, versions, Date.now());
    } catch (error) {
      return { error: errorText(error) };
    }
  };
}
