/**
 * The issues of the Trivy scan. The workflow `trivy-scan.yml` in
 * opencrvs/security files them, not fileFinding. So their author is not the
 * Factory GitHub App, and the findings table has no row for them. The label
 * and the repository tell them apart: only people and workflows with write
 * access to the private repository can add a label there.
 */

/** The name of the input, for the input gate and FACTORY_INPUTS_OFF. */
export const TRIVY_SOURCE = 'trivy';
/** The label that `trivy-scan.yml` gives each issue. */
export const TRIVY_LABEL = 'trivy';

const SECURITY_ISSUE_URL = /^https:\/\/github\.com\/opencrvs\/security\/issues\/\d+\/?$/i;

export function isSecurityIssueUrl(url: string | null | undefined): boolean {
  return SECURITY_ISSUE_URL.test(url ?? '');
}

export function isTrivyIssue(issue: { url: string | null; labels: readonly string[] }): boolean {
  return isSecurityIssueUrl(issue.url) && issue.labels.includes(TRIVY_LABEL);
}
