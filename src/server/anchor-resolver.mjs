import { badRequest } from './errors.mjs';
import { sha256, stableStringify } from './utils.mjs';
import { normalizeAnchor, optionalText, plainObject } from './validation.mjs';

export const RESOLUTION_STRATEGIES = Object.freeze([
  'semantic-id',
  'application-anchor',
  'accessibility',
  'route-component',
  'fingerprint',
  'css-selector',
  'dom-fingerprint',
]);

export const RESOLUTION_WEIGHTS = Object.freeze({
  semanticId: 100,
  applicationAnchor: 90,
  accessibility: 70,
  route: 20,
  component: 20,
  textFingerprint: 15,
  attributeFingerprint: 15,
  cssSelector: 10,
  domFingerprint: 5,
  routeMismatch: -80,
  strongConflict: -100,
});

export const STRATEGY_CONFLICT_BLOCKERS = Object.freeze({
  'semantic-id': Object.freeze([]),
  'application-anchor': Object.freeze(['semantic-id']),
  accessibility: Object.freeze(['semantic-id', 'application-anchor']),
  'route-component': Object.freeze(['semantic-id', 'application-anchor', 'accessibility']),
  fingerprint: Object.freeze(['semantic-id', 'application-anchor', 'accessibility', 'route']),
  'css-selector': Object.freeze(['semantic-id', 'application-anchor', 'accessibility', 'route']),
  'dom-fingerprint': Object.freeze(['semantic-id', 'application-anchor', 'accessibility', 'route']),
});

const MAX_CANDIDATES = 200;

function normalizedText(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

function normalizedToken(value, max = 512) {
  return optionalText(value, 'candidate evidence', max)?.toLocaleLowerCase('en-US') || null;
}

function normalizedFingerprint(value, fallback = null) {
  const explicit = optionalText(value, 'candidate fingerprint', 512);
  if (explicit && /^(sha256|fnv1a):[a-zA-Z0-9_-]{4,256}$/.test(explicit)) return explicit.toLowerCase();
  if (!fallback) return null;
  return `sha256:${sha256(Buffer.from(normalizedText(fallback)))}`;
}

function candidateKey(candidate) {
  return `sha256:${sha256(Buffer.from(stableStringify(candidate)))}`;
}

export function normalizeResolutionCandidate(input = {}, index = 0) {
  const source = plainObject(input, `candidates[${index}]`, {});
  const anchor = normalizeAnchor({
    anchorType: 'element',
    stableId: source.stableId,
    applicationAnchor: source.applicationAnchor,
    role: source.role,
    accessibleName: source.accessibleName,
    cssSelector: source.cssSelector,
    domFingerprint: source.domFingerprint,
    tagName: source.tagName,
    attributes: source.attributes,
    rect: source.rect,
    componentHint: source.componentHint,
    route: source.route,
    privateSurface: source.privateSurface,
    valueBearing: source.valueBearing,
    contentEditable: source.contentEditable,
  });
  const privateSurface = Boolean(source.privateSurface || source.valueBearing || source.contentEditable) ||
    ['input', 'textarea', 'select', 'option'].includes(anchor.tagName) ||
    ['textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'switch'].includes(anchor.role);
  const safe = {
    candidateId: optionalText(source.candidateId, `candidates[${index}].candidateId`, 200) || `candidate-${index + 1}`,
    stableId: anchor.stableId,
    applicationAnchor: privateSurface ? null : anchor.applicationAnchor,
    role: anchor.role,
    accessibleName: privateSurface ? null : anchor.accessibleName,
    componentHint: privateSurface ? null : anchor.componentHint,
    textFingerprint: privateSurface ? null : normalizedFingerprint(source.textFingerprint, source.textExcerpt),
    attributeFingerprint: privateSurface ? null : normalizedFingerprint(source.attributeFingerprint),
    cssSelector: privateSurface ? (anchor.stableId ? anchor.cssSelector : null) : anchor.cssSelector,
    domFingerprint: privateSurface ? null : anchor.domFingerprint,
    route: anchor.route,
    rect: anchor.rect,
    tagName: anchor.tagName,
    privateSurface,
  };
  return { ...safe, candidateKey: candidateKey(safe) };
}

export function normalizeResolutionCandidates(value) {
  if (!Array.isArray(value)) throw badRequest('candidates must be an array.', 'VALIDATION_ERROR');
  if (value.length > MAX_CANDIDATES) throw badRequest(`candidates exceeds ${MAX_CANDIDATES} items.`, 'VALIDATION_ERROR');
  const candidates = value.map(normalizeResolutionCandidate);
  candidates.sort((left, right) => left.candidateKey.localeCompare(right.candidateKey));
  return candidates;
}

function anchorFingerprints(anchor) {
  return {
    textFingerprint: anchor.textFingerprint || normalizedFingerprint(null, anchor.textExcerpt),
    attributeFingerprint: anchor.attributeFingerprint || (Object.keys(anchor.attributes || {}).length
      ? `sha256:${sha256(Buffer.from(stableStringify(anchor.attributes)))}`
      : null),
  };
}

function evaluate(anchor, candidate) {
  const fingerprints = anchorFingerprints(anchor);
  const matched = [];
  const conflicts = [];
  let score = 0;
  const same = (left, right) => Boolean(left && right && normalizedText(left) === normalizedText(right));
  if (same(anchor.stableId, candidate.stableId)) { matched.push('semantic-id'); score += RESOLUTION_WEIGHTS.semanticId; }
  else if (anchor.stableId && candidate.stableId) { conflicts.push('semantic-id'); score += RESOLUTION_WEIGHTS.strongConflict; }
  if (same(anchor.applicationAnchor, candidate.applicationAnchor)) { matched.push('application-anchor'); score += RESOLUTION_WEIGHTS.applicationAnchor; }
  else if (anchor.applicationAnchor && candidate.applicationAnchor) { conflicts.push('application-anchor'); score += RESOLUTION_WEIGHTS.strongConflict; }
  if (same(anchor.role, candidate.role) && same(anchor.accessibleName, candidate.accessibleName)) {
    matched.push('accessibility'); score += RESOLUTION_WEIGHTS.accessibility;
  } else if (anchor.role && anchor.accessibleName && candidate.role && candidate.accessibleName) {
    conflicts.push('accessibility');
  }
  if (same(anchor.route, candidate.route)) { matched.push('route'); score += RESOLUTION_WEIGHTS.route; }
  else if (anchor.route && candidate.route) { conflicts.push('route'); score += RESOLUTION_WEIGHTS.routeMismatch; }
  if (same(anchor.componentHint, candidate.componentHint)) { matched.push('component'); score += RESOLUTION_WEIGHTS.component; }
  if (same(fingerprints.textFingerprint, candidate.textFingerprint)) { matched.push('text-fingerprint'); score += RESOLUTION_WEIGHTS.textFingerprint; }
  if (same(fingerprints.attributeFingerprint, candidate.attributeFingerprint)) { matched.push('attribute-fingerprint'); score += RESOLUTION_WEIGHTS.attributeFingerprint; }
  if (same(anchor.cssSelector, candidate.cssSelector)) { matched.push('css-selector'); score += RESOLUTION_WEIGHTS.cssSelector; }
  if (same(anchor.domFingerprint, candidate.domFingerprint)) { matched.push('dom-fingerprint'); score += RESOLUTION_WEIGHTS.domFingerprint; }
  return { ...candidate, score, matched, conflicts };
}

function matchesStrategy(anchor, evaluated, strategy) {
  if (strategy === 'semantic-id') return Boolean(anchor.stableId && evaluated.matched.includes('semantic-id'));
  if (strategy === 'application-anchor') return Boolean(anchor.applicationAnchor && evaluated.matched.includes('application-anchor'));
  if (strategy === 'accessibility') return Boolean(anchor.role && anchor.accessibleName && evaluated.matched.includes('accessibility'));
  if (strategy === 'route-component') return Boolean(anchor.route && anchor.componentHint && evaluated.matched.includes('route') && evaluated.matched.includes('component'));
  if (strategy === 'fingerprint') return Boolean(
    evaluated.matched.includes('text-fingerprint') || evaluated.matched.includes('attribute-fingerprint'),
  );
  if (strategy === 'css-selector') return Boolean(anchor.cssSelector && evaluated.matched.includes('css-selector'));
  return Boolean(anchor.domFingerprint && evaluated.matched.includes('dom-fingerprint'));
}

export function resolveAnchor(storedAnchor, candidatesInput, context = {}) {
  const anchor = normalizeAnchor(storedAnchor || {}, storedAnchor?.route || context.route);
  const candidates = normalizeResolutionCandidates(candidatesInput);
  const evaluated = candidates.map((candidate) => evaluate(anchor, candidate));
  const attemptedStrategies = [];
  const reasonCodes = [];
  let state = 'stale';
  let selected = null;

  for (const strategy of RESOLUTION_STRATEGIES) {
    attemptedStrategies.push(strategy);
    const matches = evaluated.filter((candidate) => matchesStrategy(anchor, candidate, strategy));
    if (!matches.length) continue;
    if (matches.length > 1) {
      state = 'ambiguous';
      reasonCodes.push(strategy === 'semantic-id' ? 'DUPLICATE_SEMANTIC_ID' : 'AMBIGUOUS_STRONGEST_EVIDENCE');
      break;
    }
    const candidate = matches[0];
    if (candidate.conflicts.includes('route')) {
      state = 'stale';
      reasonCodes.push('ROUTE_MISMATCH');
      break;
    }
    const strongerConflicts = STRATEGY_CONFLICT_BLOCKERS[strategy]
      .filter((conflictName) => candidate.conflicts.includes(conflictName));
    if (strongerConflicts.length) {
      state = 'ambiguous';
      reasonCodes.push('STRONG_EVIDENCE_CONFLICT');
      break;
    }
    state = 'resolved';
    selected = candidate;
    reasonCodes.push(`UNIQUE_${strategy.replaceAll('-', '_').toUpperCase()}`);
    break;
  }

  if (!evaluated.length) reasonCodes.push('NO_CANDIDATES');
  else if (!reasonCodes.length) reasonCodes.push(anchor.route && evaluated.every((candidate) => candidate.conflicts.includes('route')) ? 'ROUTE_MISMATCH' : 'NO_CREDIBLE_CANDIDATE');

  const summaries = evaluated.map((candidate) => ({
    candidateKey: candidate.candidateKey,
    candidateId: candidate.candidateId,
    stableId: candidate.stableId,
    role: candidate.role,
    accessibleName: candidate.accessibleName,
    route: candidate.route,
    rect: candidate.rect,
    privateSurface: candidate.privateSurface,
    score: candidate.score,
    matched: candidate.matched,
    conflicts: candidate.conflicts,
  }));
  const decision = {
    state,
    anchorRevision: Number(storedAnchor?.revision || context.anchorRevision || 1),
    routeMatch: selected ? !selected.conflicts.includes('route') : null,
    attemptedStrategies,
    reasonCodes,
    candidates: summaries,
    selectedCandidate: selected ? summaries.find((candidate) => candidate.candidateKey === selected.candidateKey) : null,
    confidence: selected ? selected.score : null,
    scoreComponents: RESOLUTION_WEIGHTS,
  };
  return { ...decision, decisionDigest: `sha256:${sha256(Buffer.from(stableStringify(decision)))}` };
}
