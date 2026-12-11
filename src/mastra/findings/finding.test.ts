import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { findingInputSchema, noMentions, renderFindingBody, renderSeenAgainComment } from './finding.ts';
import { flakyFinding } from './test-support.ts';

describe('renderFindingBody', () => {
  test('has the five sections in order', () => {
    const body = renderFindingBody(flakyFinding());

    assert.deepEqual(
      body.split('\n').filter(line => line.startsWith('## ')),
      ['## Summary', '## Source', '## Evidence', '## Reproduction', '## Fingerprint'],
    );
    assert.match(body, /The `flaky-e2e` input of the OpenCRVS factory found this problem\. Kind: `flaky`\./);
    assert.match(body, /- \[Run 48532794804\]\(https:\/\/github\.com\/opencrvs\/opencrvs-core\/actions\/runs\/48532794804\)/);
    assert.match(body, /```sh\nnpx playwright test .* --repeat-each=30 --retries=0\n```/);
    assert.match(body, /## Fingerprint\n\n`packages\/testland\/e2e\/testcases\/birth\/declaration\.spec\.ts › declaration is sent for approval`/);
    assert.doesNotMatch(body, /came back/);
  });

  test('links the closed issue of a regression', () => {
    const body = renderFindingBody(flakyFinding(), { number: 42, url: 'https://github.com/opencrvs/opencrvs-core/issues/42' });

    assert.match(body, /This problem came back\. The earlier issue, \[#42\]\(https:\/\/github\.com\/opencrvs\/opencrvs-core\/issues\/42\), is closed\./);
  });

  test('keeps a fingerprint with backticks in one code span', () => {
    const body = renderFindingBody(flakyFinding({ fingerprint: 'a.spec.ts › shows `Sent` after submit' }));

    assert.match(body, /## Fingerprint\n\n``a\.spec\.ts › shows `Sent` after submit``/);
  });

  test('says so when the input gives no evidence', () => {
    assert.match(renderFindingBody(flakyFinding({ evidence: { text: '', links: [] } })), /## Evidence\n\nThe input gave no evidence\./);
  });
});

describe('renderSeenAgainComment', () => {
  test('gives the count, the first day and the new evidence', () => {
    const comment = renderSeenAgainComment(flakyFinding(), { count: 3, firstSeen: new Date('2026-12-01T10:00:00Z') });

    assert.match(comment, /^The `flaky-e2e` input found this problem again\. It has found it 3 times since 2026-12-01\./);
    assert.match(comment, /## Evidence\n\n4 flaky runs in 7 days/);
  });
});

describe('noMentions', () => {
  test('stops mentions in text, and keeps code spans and code blocks as they are', () => {
    const text = 'Error in @opencrvs/toolkit, ask @riku.\n\n`import x from "@opencrvs/toolkit"`\n\n```sh\nnpm i @playwright/test\n```\n\nMail a@b.c';

    const result = noMentions(text);

    assert.match(result, /Error in @​opencrvs\/toolkit, ask @​riku\./);
    assert.match(result, /`import x from "@opencrvs\/toolkit"`/);
    assert.match(result, /```sh\nnpm i @playwright\/test\n```/);
    assert.equal(result.replace(/​/g, ''), text);
  });
});

describe('findingInputSchema', () => {
  test('accepts a finding and sets the defaults', () => {
    const parsed = findingInputSchema.parse({
      title: 'A problem',
      summary: 'What is wrong.',
      source: 'flaky-e2e',
      kind: 'flaky',
      fingerprint: 'a.spec.ts › a test',
      evidence: {},
      reproduction: 'npx playwright test a.spec.ts',
    });

    assert.equal(parsed.dryRun, true);
    assert.deepEqual(parsed.evidence, { text: '', links: [] });
  });

  test('refuses a source that is not lowercase words with hyphens, and a link that is not http', () => {
    const finding = flakyFinding();

    assert.equal(findingInputSchema.safeParse({ ...finding, source: 'Flaky E2E' }).success, false);
    assert.equal(findingInputSchema.safeParse({ ...finding, evidence: { links: [{ label: 'x', url: 'javascript:alert(1)' }] } }).success, false);
  });
});
