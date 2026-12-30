/** What the body of a Renovate pull request says, in the format that Renovate writes. */

export interface PackageUpdate {
  /** The name that Renovate gives, for example `node-gyp>glob` for a scoped override. */
  renovateName: string;
  package: string;
  /** Set when the pull request changes only the copies of the package under this parent. */
  onlyUnder: string | null;
  from: string;
  to: string;
}

const UPDATE_ROW = /^\|\s*(?:\[([^\]]+)\][^|]*|([^|[]+?))\s*\|.*?renovatebot\.com\/diffs\/npm\/(.+?)\/([^/\s)]+)\/([^/\s)]+)\)/gm;
const GHSA_ID = /GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}/g;

/** Renovate writes one table row for each update, with a link to `renovatebot.com/diffs/npm/<package>/<from>/<to>`. */
export function findUpdates(body: string): PackageUpdate[] {
  const updates = new Map<string, PackageUpdate>();
  for (const [, linkedName, plainName, diffName, from, to] of body.matchAll(UPDATE_ROW)) {
    const renovateName = (linkedName ?? plainName ?? '').replaceAll('`', '').trim();
    // The link of a scoped override can have only the package name, so the parent comes from the first cell.
    const parents = renovateName.split(/>(?!=)/).slice(0, -1);
    const update: PackageUpdate = {
      renovateName,
      package: decodeURIComponent(diffName!).split('>').at(-1)!,
      onlyUnder: parents.length > 0 ? parents.join('>') : null,
      from: from!,
      to: to!,
    };
    // The same update can be in more than one row.
    updates.set(JSON.stringify(update), update);
  }
  return [...updates.values()];
}

/**
 * The advisories that the pull request fixes. Renovate writes each one as a
 * heading, and the next line has its ids. The release notes come later and can
 * name other advisories, so their ids do not count.
 */
export function findAdvisoryIds(body: string): string[] {
  const lines = body.split(/^### (?:Release Notes|Configuration)\s*$/m)[0]!.split('\n');
  return [...new Set(lines.flatMap((line, index) => (index > 0 && lines[index - 1]!.startsWith('### ') ? (line.match(GHSA_ID) ?? []) : [])))];
}
