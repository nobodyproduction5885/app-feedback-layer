import assert from 'node:assert/strict';
import test from 'node:test';
import { renderPromotionWorkspace } from '../src/public/promotion-ui.mjs';

test('promotion dashboard escapes provider references/failures and never renders payload text as executable HTML', () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const html = renderPromotionWorkspace({ promotions: [{ id: 'synthetic', destination: 'github-issues', status: 'uncertain', externalRef: hostile,
    preview: { contract: 'feedback-promotion@1', destination: hostile, failure: { code: hostile, message: hostile, retryable: true }, retryNotBefore: 1000 } }] });
  assert.equal(html.includes(hostile), false);
  assert.ok(html.includes('&lt;img')); assert.ok(html.includes('data-promotion-refresh'));
  assert.ok(html.includes('data-promotion-confirm disabled'));
  assert.ok(html.includes('External issue state is not owner verification'));
});

test('promotion dashboard retains manual references and visibly distinguishes unlinked and terminal failure', () => {
  assert.ok(renderPromotionWorkspace({ promotions: [] }).includes('No promotion references.'));
  const html = renderPromotionWorkspace({ promotions: [
    { id: 'legacy', destination: 'github', status: 'previewed', preview: { retryNotBefore: 'untrusted legacy metadata' } },
    { id: 'unlinked', destination: 'github-issues', status: 'unlinked', preview: { contract: 'feedback-promotion@1', destination: 'fixture/repository', failure: { code: 'GITHUB_PERMISSION', message: 'Permission denied.', retryable: false } } },
  ] });
  assert.equal(html.includes('data-promotion-unlink='), false); assert.ok(html.includes('Owner reconciliation is required.'));
});
