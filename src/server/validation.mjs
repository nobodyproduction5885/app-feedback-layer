import { badRequest } from './errors.mjs';

const KINDS = new Set(['bug', 'improvement', 'question', 'note']);
const PRIORITIES = new Set(['none', 'low', 'medium', 'high', 'critical']);
const STATUSES = new Set(['captured', 'reviewed', 'resolved', 'verified', 'dismissed', 'stale']);
const ANCHOR_TYPES = new Set(['element', 'region', 'page', 'workflow', 'code', 'project', 'workspace']);
const ANCHOR_HEALTH = new Set(['unknown', 'resolved', 'ambiguous', 'stale', 'manual']);
const NOTE_CATEGORIES = new Set([
  'observation', 'clarification', 'decision', 'constraint', 'agent_response',
  'implementation', 'verification', 'reopen', 'general',
]);
const ARIA_ROLES = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'button', 'cell', 'checkbox', 'columnheader',
  'combobox', 'complementary', 'contentinfo', 'definition', 'dialog', 'directory', 'document', 'feed', 'figure',
  'form', 'grid', 'gridcell', 'group', 'heading', 'img', 'link', 'list', 'listbox', 'listitem', 'log', 'main',
  'marquee', 'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation', 'none',
  'note', 'option', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader',
  'scrollbar', 'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'switch', 'tab', 'table',
  'tablist', 'tabpanel', 'term', 'textbox', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
]);
const INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'date', 'datetime-local', 'email', 'file', 'hidden', 'image', 'month', 'number', 'password', 'radio', 'range', 'reset', 'search', 'submit', 'tel', 'text', 'time', 'url', 'week']);

function validationError(message) {
  return badRequest(message, 'VALIDATION_ERROR');
}

function sanitizeRoute(value, field = 'route') {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 2000) throw validationError(`${field} must be bounded text.`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) throw validationError(`${field} must not be a protocol-relative URL.`);
    const hashIndex = trimmed.indexOf('#');
    const pathname = (hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex)).split('?')[0];
    const router = hashIndex === -1 ? '' : trimmed.slice(hashIndex + 1);
    return `${pathname}${router.startsWith('/') ? `#${router.split(/[?#]/, 1)[0].slice(0, 512)}` : ''}`;
  }
  let parsed;
  try { parsed = new URL(trimmed); } catch { throw validationError(`${field} must be a safe route.`); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw validationError(`${field} must use a safe HTTP(S) route.`);
  const router = parsed.hash.startsWith('#/') ? parsed.hash.slice(1).split(/[?#]/, 1)[0].slice(0, 512) : '';
  const pathname = `/${String(parsed.pathname || '/').replace(/^\/+/, '')}`;
  return `${pathname}${router ? `#${router}` : ''}`;
}

function boundedObject(value, field, { maxKeys = 32, maxDepth = 3 } = {}, depth = 0) {
  const object = plainObject(value, field, {});
  if (depth > maxDepth) throw validationError(`${field} is too deeply nested.`);
  const entries = Object.entries(object);
  if (entries.length > maxKeys) throw validationError(`${field} has too many keys.`);
  for (const [key, child] of entries) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw validationError(`${field} contains a forbidden key.`);
    if (key.length > 120) throw validationError(`${field} key exceeds 120 characters.`);
    if (typeof child === 'string' && child.length > 1000) throw validationError(`${field} text is too long.`);
    if (child && typeof child === 'object') boundedObject(child, field, { maxKeys, maxDepth }, depth + 1);
  }
  return object;
}

function allowedAttributes(value) {
  const source = boundedObject(value, 'anchor.attributes', { maxKeys: 16, maxDepth: 1 });
  const allowed = new Set(['data-feedback-id', 'aria-label', 'aria-hidden', 'role', 'name', 'type', 'contenteditable', 'hidden', 'data-feedback-private', 'data-feedback-redact']);
  const output = {};
  for (const [key, raw] of Object.entries(source)) {
    if (!allowed.has(key) || typeof raw !== 'string') continue;
    output[key] = raw.slice(0, 240);
  }
  return output;
}

export function requiredText(value, field, max = 10_000) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError(`${field} is required.`);
  }
  const normalized = value.trim();
  if (normalized.length > max) throw validationError(`${field} exceeds ${max} characters.`);
  return normalized;
}

export function optionalText(value, field, max = 10_000) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw validationError(`${field} must be text.`);
  const normalized = value.trim();
  if (normalized.length > max) throw validationError(`${field} exceeds ${max} characters.`);
  return normalized || null;
}

export function enumValue(value, field, allowed, fallback) {
  const normalized = String(value ?? fallback ?? '').trim().toLowerCase();
  if (!allowed.has(normalized)) {
    throw validationError(`${field} must be one of: ${[...allowed].join(', ')}.`);
  }
  return normalized;
}

export function stringArray(value, field, { maxItems = 50, maxLength = 500 } = {}) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw validationError(`${field} must be an array.`);
  if (value.length > maxItems) throw validationError(`${field} exceeds ${maxItems} items.`);
  return [...new Set(value.map((item) => {
    if (typeof item !== 'string') throw validationError(`${field} must contain text values.`);
    const normalized = item.trim();
    if (normalized.length > maxLength) throw validationError(`${field} item exceeds ${maxLength} characters.`);
    return normalized;
  }).filter(Boolean))];
}

export function plainObject(value, field, fallback = {}) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'object' || Array.isArray(value)) throw validationError(`${field} must be an object.`);
  return value;
}

export function normalizeSessionInput(input = {}) {
  const branch = optionalText(input.branch, 'branch', 240);
  if (branch && /[\u0000-\u001f\u007f]/.test(branch)) throw validationError('branch must not contain control characters.');
  const commitSha = optionalText(input.commitSha, 'commitSha', 40);
  if (commitSha && !/^[a-f0-9]{40}$/i.test(commitSha)) throw validationError('commitSha must be a full 40-character hexadecimal object ID.');
  return {
    objective: optionalText(input.objective, 'objective', 1000),
    appVersion: optionalText(input.appVersion, 'appVersion', 120),
    branch,
    commitSha,
    route: sanitizeRoute(input.route, 'route'),
    viewport: boundedObject(input.viewport, 'viewport', { maxKeys: 12, maxDepth: 1 }),
    environment: boundedObject(input.environment, 'environment', { maxKeys: 24, maxDepth: 2 }),
    workspaceRef: boundedObject(input.workspaceRef, 'workspaceRef', { maxKeys: 12, maxDepth: 2 }),
  };
}

export function normalizeAnchor(input = {}, fallbackRoute = null) {
  const attributes = allowedAttributes(input.attributes);
  const tagName = optionalText(input.tagName, 'tagName', 80)?.toLowerCase() || null;
  const roleText = (optionalText(input.role, 'role', 120) || attributes.role || '').toLowerCase();
  const role = roleText.split(/\s+/).find((value) => ARIA_ROLES.has(value)) || null;
  if (attributes.role !== undefined) {
    if (role) attributes.role = role;
    else delete attributes.role;
  }
  const type = String(attributes.type || '').toLowerCase();
  const contentEditable = ['true', 'plaintext-only', ''].includes(String(attributes.contenteditable ?? '').toLowerCase()) && attributes.contenteditable !== undefined;
  const hidden = attributes.hidden !== undefined || String(attributes['aria-hidden'] || '').toLowerCase() === 'true';
  const valueBearingRole = ['textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'switch'].includes(role);
  const privateSurface = ['input', 'textarea', 'select', 'option'].includes(tagName) ||
    valueBearingRole ||
    ['password', 'hidden'].includes(type) ||
    contentEditable || hidden ||
    attributes['data-feedback-private'] !== undefined || attributes['data-feedback-redact'] !== undefined ||
    Boolean(input.privateSurface) || Boolean(input.valueBearing) || Boolean(input.contentEditable);
  const safeStableId = /^[a-zA-Z0-9_.:-]{1,200}$/.test(String(attributes['data-feedback-id'] || ''))
    ? attributes['data-feedback-id']
    : null;
  const persistedAttributes = privateSurface ? {} : attributes;
  if (privateSurface) {
    const contentEditableValue = String(attributes.contenteditable ?? '').toLowerCase();
    if (safeStableId) persistedAttributes['data-feedback-id'] = safeStableId;
    if (role) persistedAttributes.role = role;
    if (INPUT_TYPES.has(type)) persistedAttributes.type = type;
    if (attributes.contenteditable !== undefined) persistedAttributes.contenteditable = ['true', 'false', 'plaintext-only', ''].includes(contentEditableValue) ? contentEditableValue : '';
    if (attributes.hidden !== undefined) persistedAttributes.hidden = '';
    if (String(attributes['aria-hidden'] || '').toLowerCase() === 'true') persistedAttributes['aria-hidden'] = 'true';
    if (attributes['data-feedback-private'] !== undefined) persistedAttributes['data-feedback-private'] = '';
    if (attributes['data-feedback-redact'] !== undefined) persistedAttributes['data-feedback-redact'] = '';
  }
  return {
    anchorType: enumValue(input.anchorType, 'anchorType', ANCHOR_TYPES, 'page'),
    stableId: privateSurface ? safeStableId : optionalText(input.stableId, 'stableId', 500),
    applicationAnchor: privateSurface ? null : optionalText(input.applicationAnchor, 'applicationAnchor', 500),
    role,
    accessibleName: privateSurface ? null : optionalText(input.accessibleName, 'accessibleName', 1000),
    textExcerpt: privateSurface ? null : optionalText(input.textExcerpt, 'textExcerpt', 2000),
    textFingerprint: privateSurface ? null : optionalText(input.textFingerprint, 'textFingerprint', 512),
    attributeFingerprint: privateSurface ? null : optionalText(input.attributeFingerprint, 'attributeFingerprint', 512),
    cssSelector: privateSurface ? (safeStableId ? `[data-feedback-id="${safeStableId}"]` : null) : optionalText(input.cssSelector, 'cssSelector', 4000),
    domFingerprint: privateSurface ? null : optionalText(input.domFingerprint, 'domFingerprint', 512),
    tagName,
    attributes: persistedAttributes,
    rect: boundedObject(input.rect, 'rect', { maxKeys: 8, maxDepth: 1 }),
    parentContext: privateSurface ? null : optionalText(input.parentContext, 'parentContext', 2000),
    componentHint: privateSurface ? null : optionalText(input.componentHint, 'componentHint', 500),
    route: sanitizeRoute(input.route ?? fallbackRoute, 'anchor.route'),
    health: enumValue(input.health, 'anchor.health', ANCHOR_HEALTH, 'unknown'),
  };
}

export function normalizeAnnotationInput(input = {}) {
  const observation = requiredText(input.observation, 'observation', 20_000);
  const generatedTitle = observation.replace(/\s+/g, ' ').slice(0, 96);
  const route = sanitizeRoute(input.route, 'route');
  return {
    sessionId: optionalText(input.sessionId, 'sessionId', 100),
    kind: enumValue(input.kind, 'kind', KINDS, 'note'),
    status: enumValue(input.status, 'status', STATUSES, 'captured'),
    priority: enumValue(input.priority, 'priority', PRIORITIES, 'none'),
    title: optionalText(input.title, 'title', 300) || generatedTitle,
    observation,
    desiredOutcome: optionalText(input.desiredOutcome, 'desiredOutcome', 20_000),
    whyItMatters: optionalText(input.whyItMatters, 'whyItMatters', 20_000),
    constraints: stringArray(input.constraints, 'constraints', { maxItems: 50, maxLength: 2000 }),
    tags: stringArray(input.tags, 'tags', { maxItems: 50, maxLength: 120 }),
    route,
    anchorHealth: enumValue(input.anchorHealth, 'anchorHealth', ANCHOR_HEALTH, 'unknown'),
    environment: boundedObject(input.environment, 'environment', { maxKeys: 24, maxDepth: 2 }),
    anchor: normalizeAnchor(input.anchor || {}, route),
  };
}

export function normalizeAnnotationPatch(input = {}) {
  const patch = {};
  if ('kind' in input) patch.kind = enumValue(input.kind, 'kind', KINDS);
  if ('status' in input) patch.status = enumValue(input.status, 'status', STATUSES);
  if ('priority' in input) patch.priority = enumValue(input.priority, 'priority', PRIORITIES);
  if ('title' in input) patch.title = requiredText(input.title, 'title', 300);
  if ('observation' in input) patch.observation = requiredText(input.observation, 'observation', 20_000);
  if ('desiredOutcome' in input) patch.desiredOutcome = optionalText(input.desiredOutcome, 'desiredOutcome', 20_000);
  if ('whyItMatters' in input) patch.whyItMatters = optionalText(input.whyItMatters, 'whyItMatters', 20_000);
  if ('constraints' in input) patch.constraints = stringArray(input.constraints, 'constraints', { maxItems: 50, maxLength: 2000 });
  if ('tags' in input) patch.tags = stringArray(input.tags, 'tags', { maxItems: 50, maxLength: 120 });
  if ('route' in input) patch.route = sanitizeRoute(input.route, 'route');
  if ('anchorHealth' in input) patch.anchorHealth = enumValue(input.anchorHealth, 'anchorHealth', ANCHOR_HEALTH);
  if ('environment' in input) patch.environment = boundedObject(input.environment, 'environment', { maxKeys: 24, maxDepth: 2 });
  if ('expectedRevision' in input) {
    const rawRevision = input.expectedRevision;
    const revision = typeof rawRevision === 'number'
      ? rawRevision
      : typeof rawRevision === 'string' && /^\d+$/.test(rawRevision) ? Number(rawRevision) : Number.NaN;
    if (!Number.isInteger(revision) || revision < 1) throw validationError('expectedRevision must be a positive integer.');
    patch.expectedRevision = revision;
  }
  return patch;
}

export function normalizeNoteInput(input = {}) {
  return {
    category: enumValue(input.category, 'category', NOTE_CATEGORIES, 'general'),
    body: requiredText(input.body, 'body', 20_000),
    author: optionalText(input.author, 'author', 200) || 'owner',
  };
}

export function normalizeVerificationInput(input = {}) {
  const allowed = new Set(['verified', 'still_failing', 'partial', 'not_applicable']);
  return {
    result: enumValue(input.result, 'result', allowed, 'verified'),
    note: optionalText(input.note, 'note', 20_000),
  };
}

export function normalizePromotionInput(input = {}) {
  const destinations = new Set(['github', 'planner', 'switchboard', 'codex', 'markdown', 'json']);
  return {
    destination: enumValue(input.destination, 'destination', destinations),
    externalRef: optionalText(input.externalRef, 'externalRef', 2000),
    preview: plainObject(input.preview, 'preview', {}),
  };
}

export const allowedValues = {
  kinds: [...KINDS],
  priorities: [...PRIORITIES],
  statuses: [...STATUSES],
  anchorTypes: [...ANCHOR_TYPES],
  anchorHealth: [...ANCHOR_HEALTH],
  noteCategories: [...NOTE_CATEGORIES],
};
