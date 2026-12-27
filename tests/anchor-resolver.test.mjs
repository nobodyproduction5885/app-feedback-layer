import assert from 'node:assert/strict';
import test from 'node:test';
import { RESOLUTION_WEIGHTS, STRATEGY_CONFLICT_BLOCKERS, normalizeResolutionCandidate, resolveAnchor } from '../src/server/anchor-resolver.mjs';

const stored = {
  anchorType: 'element', stableId: 'demo.save', role: 'button', accessibleName: 'Save',
  componentHint: 'SaveButton', route: '/workspace', cssSelector: '[data-feedback-id="demo.save"]',
  domFingerprint: 'fnv1a:12345678', revision: 4, health: 'unknown', attributes: {}, rect: {},
};

test('canonical resolver uses deterministic semantic precedence and never resolves duplicate semantic IDs', () => {
  const first = { candidateId: 'b', stableId: 'demo.save', role: 'button', accessibleName: 'Save', route: '/workspace', rect: { x: 20 } };
  const second = { candidateId: 'a', stableId: 'demo.save', role: 'button', accessibleName: 'Save copy', route: '/workspace', rect: { x: 10 } };
  const forward = resolveAnchor(stored, [first, second]);
  const reverse = resolveAnchor(stored, [second, first]);
  assert.equal(forward.state, 'ambiguous');
  assert.deepEqual(forward.reasonCodes, ['DUPLICATE_SEMANTIC_ID']);
  assert.equal(forward.decisionDigest, reverse.decisionDigest);
  assert.deepEqual(forward.candidates, reverse.candidates);
  assert.equal(RESOLUTION_WEIGHTS.semanticId, 100);
});

test('canonical resolver supports accessibility fallback and makes route mismatch stale', () => {
  const accessibility = resolveAnchor({ ...stored, stableId: null, cssSelector: null, domFingerprint: null }, [
    { candidateId: 'accessible', role: 'button', accessibleName: 'Save', route: '/workspace' },
  ]);
  assert.equal(accessibility.state, 'resolved');
  assert.equal(accessibility.selectedCandidate.candidateId, 'accessible');
  assert.match(accessibility.reasonCodes[0], /ACCESSIBILITY/);

  const mismatched = resolveAnchor(stored, [
    { candidateId: 'elsewhere', stableId: 'demo.save', role: 'button', accessibleName: 'Save', route: '/settings' },
  ]);
  assert.equal(mismatched.state, 'stale');
  assert.deepEqual(mismatched.reasonCodes, ['ROUTE_MISMATCH']);
});

test('candidate normalization suppresses private values and bounded weak ties remain ambiguous', () => {
  const privateCandidate = normalizeResolutionCandidate({
    candidateId: 'secret', stableId: 'safe.semantic.id', role: 'textbox', accessibleName: 'secret value',
    textExcerpt: 'private body', cssSelector: '#account input[value="secret"]', componentHint: 'AccountToken',
    privateSurface: true, tagName: 'input', attributes: { type: 'password', 'data-feedback-id': 'safe.semantic.id' },
  });
  assert.equal(privateCandidate.accessibleName, null);
  assert.equal(privateCandidate.textFingerprint, null);
  assert.equal(privateCandidate.componentHint, null);
  assert.equal(privateCandidate.cssSelector, '[data-feedback-id="safe.semantic.id"]');

  const tied = resolveAnchor({ anchorType: 'element', textFingerprint: 'fnv1a:abcdef12', health: 'unknown', attributes: {}, rect: {} }, [
    { candidateId: 'one', textFingerprint: 'fnv1a:abcdef12' },
    { candidateId: 'two', textFingerprint: 'fnv1a:abcdef12' },
  ]);
  assert.equal(tied.state, 'ambiguous');
  assert.deepEqual(tied.reasonCodes, ['AMBIGUOUS_STRONGEST_EVIDENCE']);
});

test('explicit application-anchor conflict blocks accessibility and fingerprint fallback', () => {
  const base = {
    anchorType: 'element', applicationAnchor: 'sidebar.collections', role: 'navigation', accessibleName: 'Collections',
    textFingerprint: 'fnv1a:abcdef12', route: '/workspace', health: 'unknown', attributes: {}, rect: {},
  };
  const accessibility = resolveAnchor(base, [{
    candidateId: 'accessibility-conflict', applicationAnchor: 'different.component', role: 'navigation',
    accessibleName: 'Collections', route: '/workspace',
  }]);
  assert.equal(accessibility.state, 'ambiguous');
  assert.deepEqual(accessibility.reasonCodes, ['STRONG_EVIDENCE_CONFLICT']);

  const fingerprint = resolveAnchor(base, [{
    candidateId: 'fingerprint-conflict', applicationAnchor: 'different.component',
    textFingerprint: 'fnv1a:abcdef12', route: '/workspace',
  }]);
  assert.equal(fingerprint.state, 'ambiguous');
  assert.deepEqual(fingerprint.reasonCodes, ['STRONG_EVIDENCE_CONFLICT']);
  assert.ok(STRATEGY_CONFLICT_BLOCKERS.accessibility.includes('application-anchor'));
  assert.ok(STRATEGY_CONFLICT_BLOCKERS.fingerprint.includes('application-anchor'));
});

test('explicit accessibility conflict blocks fingerprint, selector, and DOM fallback', () => {
  const base = {
    anchorType: 'element', role: 'button', accessibleName: 'Save', textFingerprint: 'fnv1a:abcdef12',
    cssSelector: '.save-action', domFingerprint: 'fnv1a:12345678', route: '/workspace',
    health: 'unknown', attributes: {}, rect: {},
  };
  for (const [candidateId, evidence] of [
    ['fingerprint', { textFingerprint: 'fnv1a:abcdef12' }],
    ['selector', { cssSelector: '.save-action' }],
    ['dom', { domFingerprint: 'fnv1a:12345678' }],
  ]) {
    const decision = resolveAnchor(base, [{
      candidateId, role: 'button', accessibleName: 'Delete', route: '/workspace', ...evidence,
    }]);
    assert.equal(decision.state, 'ambiguous', candidateId);
    assert.deepEqual(decision.reasonCodes, ['STRONG_EVIDENCE_CONFLICT'], candidateId);
  }
});

test('missing stronger evidence falls through uniquely and permutations stay deterministic', () => {
  const base = {
    anchorType: 'element', textFingerprint: 'fnv1a:abcdef12', route: '/workspace',
    health: 'unknown', attributes: {}, rect: {},
  };
  const matching = { candidateId: 'matching', textFingerprint: 'fnv1a:abcdef12', route: '/workspace' };
  const unrelated = { candidateId: 'unrelated', textFingerprint: 'fnv1a:00000000', route: '/workspace' };
  const forward = resolveAnchor(base, [matching, unrelated]);
  const reverse = resolveAnchor(base, [unrelated, matching]);
  assert.equal(forward.state, 'resolved');
  assert.equal(forward.selectedCandidate.candidateId, 'matching');
  assert.deepEqual(forward, reverse);
});
