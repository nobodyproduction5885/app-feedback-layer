import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { annotationToJson } from '../src/server/exporters.mjs';
import { ProjectStore } from '../src/server/project-store.mjs';
import { Registry } from '../src/server/registry.mjs';
import { sha256 } from '../src/server/utils.mjs';

async function fixture(label) {
  const root = await fs.mkdtemp(path.join(tmpdir(), `feedback-layer-v02-${label}-`));
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  const registry = await new Registry(path.join(root, 'registry')).init();
  const project = await registry.registerProject({ name: label, key: label, rootPath: projectRoot, allowedOrigins: ['http://host.test'] });
  const store = await new ProjectStore(project).init();
  return { root, registry, project, store, async close() { store.close(); registry.close(); await fs.rm(root, { recursive: true, force: true }); } };
}

function create(store, overrides = {}) {
  return store.createAnnotation({
    kind: 'bug', status: 'reviewed', priority: 'medium', title: 'Review target',
    observation: 'The target needs owner review.', route: '/workspace',
    anchorHealth: 'resolved', anchor: { anchorType: 'element', stableId: 'target.old', role: 'button', accessibleName: 'Old target', route: '/workspace', health: 'resolved' },
    ...overrides,
  });
}

test('resolution evidence is deterministic and manual re-anchor preview/apply preserves immutable history', async () => {
  const current = await fixture('reanchor');
  try {
    const annotation = create(current.store, { status: 'resolved' });
    const attempt = current.store.resolveAnnotationAnchor(annotation.id, {
      expectedAnchorRevision: annotation.anchor.revision,
      candidates: [
        { candidateId: 'one', stableId: 'target.old', route: '/workspace' },
        { candidateId: 'two', stableId: 'target.old', route: '/workspace' },
      ],
    });
    assert.equal(attempt.state, 'ambiguous');
    assert.equal(current.store.getAnnotation(annotation.id).status, 'resolved');

    const request = {
      anchor: { anchorType: 'element', stableId: 'target.new', role: 'button', accessibleName: 'New target', route: '/workspace', health: 'manual' },
      replacementReason: 'component_refactor', replacementSource: 'owner',
    };
    const preview = current.store.reanchorPreview(annotation.id, request);
    assert.equal(current.store.getAnnotation(annotation.id).anchor.stableId, 'target.old');
    const applied = current.store.reanchorApply(annotation.id, { ...request, previewDigest: preview.previewDigest });
    assert.equal(applied.status, 'reviewed');
    assert.equal(applied.anchor.stableId, 'target.new');
    assert.equal(applied.anchorHistory.length, 1);
    assert.equal(applied.anchorHistory[0].stableId, 'target.old');
    assert.equal(applied.anchorHistory[0].replacementReason, 'component_refactor');
    assert.equal(applied.resolutionHistory[0].state, 'manual');
    await assert.rejects(async () => current.store.reanchorApply(annotation.id, { ...request, previewDigest: preview.previewDigest }), /confirmation|match/i);
  } finally { await current.close(); }
});

test('merge and split are atomic, retry-safe, provenance preserving, and never elevate lifecycle trust', async () => {
  const current = await fixture('merge-split');
  try {
    const captured = create(current.store, { status: 'captured', title: 'Captured source', observation: 'Captured evidence.' });
    const resolved = create(current.store, { status: 'resolved', title: 'Resolved source', observation: 'Resolved evidence.', anchor: { anchorType: 'element', stableId: 'other', route: '/workspace', health: 'resolved' } });
    current.store.addNote(resolved.id, { category: 'implementation', body: 'Source-attributed implementation note.', author: 'agent' });
    const mergePreview = current.store.mergePreview({ annotationIds: [resolved.id, captured.id], canonicalId: resolved.id });
    assert.equal(mergePreview.combined.status, 'captured');
    const mergeInput = { annotationIds: [resolved.id, captured.id], canonicalId: resolved.id, previewDigest: mergePreview.previewDigest, idempotencyKey: 'merge-retry-safe-0001' };
    const merged = current.store.mergeApply(mergeInput);
    assert.deepEqual(current.store.mergeApply(mergeInput), merged);
    const canonical = current.store.getAnnotation(resolved.id);
    assert.equal(canonical.status, 'captured');
    assert.ok(current.store.getAnnotation(captured.id));
    assert.equal(canonical.relations.filter((item) => item.relationType === 'merge_source').length, 1);
    assert.equal(current.store.getAnnotation(resolved.id).notes[0].body, 'Source-attributed implementation note.');

    const children = [{ title: 'First concern', observation: 'Only the first concern.', anchorPolicy: 'copied-current' }];
    const splitPreview = current.store.splitPreview(resolved.id, { children });
    const splitInput = { children, previewDigest: splitPreview.previewDigest, idempotencyKey: 'split-retry-safe-0001' };
    const split = current.store.splitApply(resolved.id, splitInput);
    assert.deepEqual(current.store.splitApply(resolved.id, splitInput), split);
    assert.ok(current.store.getAnnotation(resolved.id));
    const child = current.store.getAnnotation(split.childIds[0]);
    assert.equal(child.status, 'captured');
    assert.equal(child.anchor.health, 'unknown');
    assert.equal(child.relations[0].provenance.attachmentPolicy, 'source-reference');
  } finally { await current.close(); }
});

test('owner verification history preserves failures and later success', async () => {
  const current = await fixture('verification');
  try {
    const annotation = create(current.store, { status: 'resolved' });
    const partial = current.store.verifyAnnotation(annotation.id, { expectedRevision: annotation.revision, result: 'partial', note: 'The primary path works, but the narrow layout still fails.' });
    assert.equal(partial.status, 'reviewed');
    const resolvedAgain = current.store.updateAnnotation(annotation.id, { expectedRevision: partial.revision, status: 'resolved' });
    const verified = current.store.verifyAnnotation(annotation.id, { expectedRevision: resolvedAgain.revision, result: 'verified', note: 'Owner retested both layouts.' });
    assert.equal(verified.status, 'verified');
    assert.deepEqual(verified.verificationHistory.map((item) => item.result), ['verified', 'partial']);
    assert.equal(verified.notes.filter((note) => note.category === 'verification').length, 2);
  } finally { await current.close(); }
});

test('portable import preview is non-mutating, remaps collisions deterministically, retries safely, and rolls back attachment conflicts', async () => {
  const current = await fixture('portable-import');
  try {
    const existing = create(current.store, { title: 'Destination record', observation: 'Destination-owned evidence.' });
    const exported = annotationToJson(current.project, { ...existing, observation: 'Different imported evidence.', notes: [], attachments: [], attachmentControls: [], promotions: [], events: [] });
    const before = current.store.stats().total;
    const preview = current.store.importPreview(exported);
    assert.equal(current.store.stats().total, before);
    assert.equal(preview.counts.remap, 1);
    const applyInput = { previewDigest: preview.previewDigest, idempotencyKey: 'import-retry-safe-0001' };
    const result = await current.store.importApply(exported, applyInput);
    assert.deepEqual(await current.store.importApply(exported, applyInput), result);
    const imported = current.store.getAnnotation(result.records[0].targetId);
    assert.equal(imported.status, 'captured');
    assert.notEqual(imported.id, existing.id);
    assert.equal(imported.verificationHistory.length, 0);
    assert.equal(imported.promotions.length, 0);

    const sharedBytes = Buffer.from('same bytes, conflicting representation');
    await current.store.addAttachment(existing.id, { filename: 'proof.png', mediaType: 'image/png', buffer: sharedBytes });
    const source = create(current.store, { title: 'Portable source', observation: 'Portable attachment source.' });
    const rollbackDocument = annotationToJson(current.project, {
      ...source, id: 'ann_external_rollback', notes: [], attachments: [], attachmentControls: [], promotions: [], events: [],
      portableAttachments: [{ filename: 'proof.txt', mediaType: 'text/plain', sha256: sha256(sharedBytes), dataBase64: sharedBytes.toString('base64') }],
    });
    const rollbackPreview = current.store.importPreview(rollbackDocument);
    const totalBeforeRollback = current.store.stats().total;
    await assert.rejects(() => current.store.importApply(rollbackDocument, { previewDigest: rollbackPreview.previewDigest, idempotencyKey: 'import-rollback-safe-0001' }), /representation|conflict/i);
    assert.equal(current.store.stats().total, totalBeforeRollback);
    assert.equal(current.store.getAnnotation('ann_external_rollback'), null);
    const files = await fs.readdir(path.join(current.project.rootPath, '.feedback', 'attachments'));
    assert.equal(files.some((name) => name.startsWith('.import-')), false);
  } finally { await current.close(); }
});

test('portable import uses the canonical attachment validator for every supported and rejected representation', async () => {
  const current = await fixture('portable-validation');
  try {
    const source = create(current.store, { title: 'Portable validation source', observation: 'Validate imported attachment bytes.' });
    const valid = new Map([
      ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])],
      ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x01])],
      ['image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])],
      ['image/gif', Buffer.from('GIF87a')],
      ['text/plain', Buffer.from('portable plain text')],
      ['text/markdown', Buffer.from('# Portable Markdown')],
      ['application/json', Buffer.from('{"portable":true}')],
    ]);
    const portableDocument = (id, mediaType, bytes, overrides = {}) => annotationToJson(current.project, {
      ...source,
      id,
      notes: [], attachments: [], attachmentControls: [], promotions: [], events: [],
      portableAttachments: [{
        filename: `evidence-${id}`,
        mediaType,
        sha256: sha256(bytes),
        dataBase64: bytes.toString('base64'),
        ...overrides,
      }],
    });

    for (const [mediaType, bytes] of valid) {
      const preview = current.store.importPreview(portableDocument(`ann_valid_${mediaType.replace(/\W/g, '_')}`, mediaType, bytes));
      assert.equal(preview.records[0].action, 'create');
      assert.equal(preview.records[0].attachments[0].sha256, sha256(bytes));
    }
    for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      const bytes = Buffer.from('invalid image signature');
      assert.throws(() => current.store.importPreview(portableDocument(`ann_bad_${mediaType.replace(/\W/g, '_')}`, mediaType, bytes)), /do not match/);
    }
    for (const mediaType of ['text/plain', 'text/markdown', 'application/json']) {
      const bytes = Buffer.from([0xc3, 0x28]);
      assert.throws(() => current.store.importPreview(portableDocument(`ann_utf8_${mediaType.replace(/\W/g, '_')}`, mediaType, bytes)), /valid UTF-8/);
    }
    const malformedJson = Buffer.from('{');
    assert.throws(() => current.store.importPreview(portableDocument('ann_malformed_json', 'application/json', malformedJson)), /JSON attachment is invalid/);
    assert.throws(() => current.store.importPreview(portableDocument('ann_noncanonical', 'text/plain', Buffer.from('a'), { dataBase64: 'YQ' })), /canonical base64/);
    assert.throws(() => current.store.importPreview(portableDocument('ann_checksum', 'text/plain', Buffer.from('checksum'), { sha256: '0'.repeat(64) })), /checksum/);
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversized);
    assert.throws(() => current.store.importPreview(portableDocument('ann_oversized', 'image/png', oversized)), /exceeds/);
  } finally { await current.close(); }
});

test('portable collision reuse requires complete material equivalence and never augments a reused record', async () => {
  const current = await fixture('portable-collision');
  try {
    const existing = create(current.store, {
      title: 'Strict collision target',
      observation: 'Identical text alone is insufficient.',
      environment: { build: 'build-17', browser: 'synthetic' },
      anchor: {
        anchorType: 'element', stableId: 'strict.target', role: 'button', accessibleName: 'Strict target',
        route: '/workspace', health: 'resolved',
      },
    });
    current.store.addNote(existing.id, { category: 'decision', body: 'Preserve the exact evidence identity.', author: 'owner' });
    const attachmentBytes = Buffer.from('portable collision evidence');
    await current.store.addAttachment(existing.id, { filename: 'collision.txt', mediaType: 'text/plain', buffer: attachmentBytes });
    const complete = current.store.getAnnotation(existing.id);
    const documentFor = (overrides = {}, portableBytes = attachmentBytes) => annotationToJson(current.project, {
      ...complete,
      ...overrides,
      attachmentControls: [], promotions: [], events: [],
      portableAttachments: [{
        filename: 'collision.txt', mediaType: 'text/plain', byteLength: portableBytes.length,
        sha256: sha256(portableBytes), dataBase64: portableBytes.toString('base64'),
      }],
    });

    const equivalentDocument = documentFor();
    const equivalent = current.store.importPreview(equivalentDocument);
    assert.equal(equivalent.records[0].action, 'reuse');
    assert.equal(equivalent.records[0].collision.reasonCode, 'FULL_PORTABLE_EQUIVALENCE');
    const notesBefore = complete.notes.length;
    const attachmentsBefore = complete.attachments.length;
    await current.store.importApply(equivalentDocument, {
      previewDigest: equivalent.previewDigest,
      idempotencyKey: 'strict-equivalent-reuse-0001',
    });
    const afterReuse = current.store.getAnnotation(existing.id);
    assert.equal(afterReuse.notes.length, notesBefore);
    assert.equal(afterReuse.attachments.length, attachmentsBefore);

    const cases = [
      ['stable anchor', documentFor({ anchor: { ...complete.anchor, stableId: 'strict.target.changed' } }), 'anchor'],
      ['accessibility anchor', documentFor({ anchor: { ...complete.anchor, accessibleName: 'Changed target name' } }), 'anchor'],
      ['environment', documentFor({ environment: { ...complete.environment, build: 'build-18' } }), 'environment'],
      ['note', documentFor({ notes: [...complete.notes, { category: 'general', body: 'Different imported note.', author: 'imported' }] }), 'notes'],
      ['attachment', documentFor({}, Buffer.from('different portable attachment')), 'attachments'],
    ];
    for (const [label, document, difference] of cases) {
      const preview = current.store.importPreview(document);
      assert.equal(preview.records[0].action, 'remap', label);
      assert.equal(preview.records[0].collision.reasonCode, 'MATERIAL_EVIDENCE_DIFFERS', label);
      assert.ok(preview.records[0].collision.differences.includes(difference), label);
    }

    const remapDocument = cases[0][1];
    const firstPreview = current.store.importPreview(remapDocument);
    const firstTarget = firstPreview.records[0].targetId;
    await current.store.importApply(remapDocument, {
      previewDigest: firstPreview.previewDigest,
      idempotencyKey: 'strict-remap-apply-0001',
    });
    const retryPreview = current.store.importPreview(remapDocument);
    assert.equal(retryPreview.records[0].targetId, firstTarget);
    assert.equal(retryPreview.records[0].action, 'reuse');
    assert.equal(retryPreview.records[0].collision.reasonCode, 'DETERMINISTIC_REMAP_ALREADY_PRESENT');
    const original = current.store.getAnnotation(existing.id);
    assert.equal(original.anchor.stableId, 'strict.target');
    assert.equal(original.notes.length, notesBefore);
    assert.equal(original.attachments.length, attachmentsBefore);
  } finally { await current.close(); }
});

test('attachment review/export controls never delete source bytes and exports honor only explicit export exclusion', async () => {
  const current = await fixture('attachment-controls');
  try {
    const annotation = create(current.store);
    const attachment = await current.store.addAttachment(annotation.id, { filename: 'evidence.txt', mediaType: 'text/plain', buffer: Buffer.from('owner evidence') });
    const controls = current.store.setAttachmentControls(annotation.id, attachment.id, { expectedRevision: 0, reviewExcluded: true, exportExcluded: true });
    assert.equal(controls.reviewExcluded, true);
    assert.equal((await current.store.getAttachment(attachment.id)).body.toString(), 'owner evidence');
    const exported = annotationToJson(current.project, current.store.getAnnotation(annotation.id));
    assert.equal(exported.annotation.attachments.length, 0);
    assert.equal(current.store.getAnnotation(annotation.id).attachments.length, 1);
  } finally { await current.close(); }
});

test('large review inbox queries are bounded and deterministically priority ordered', async () => {
  const current = await fixture('large-inbox');
  try {
    for (let index = 0; index < 510; index += 1) {
      create(current.store, {
        title: `Inbox item ${String(index).padStart(3, '0')}`,
        observation: `Synthetic bounded inbox evidence ${index}.`,
        priority: index % 100 === 0 ? 'critical' : 'low',
        anchorHealth: index % 77 === 0 ? 'stale' : 'unknown',
        anchor: { anchorType: 'page', route: `/item/${index}`, health: index % 77 === 0 ? 'stale' : 'unknown' },
      });
    }
    const first = current.store.listAnnotations({ limit: 500 });
    const second = current.store.listAnnotations({ limit: 500 });
    assert.equal(first.length, 500);
    assert.deepEqual(first.map((item) => item.id), second.map((item) => item.id));
    assert.ok(first.slice(0, 6).every((item) => item.priority === 'critical'));
    assert.equal(current.store.listAnnotations({ anchorHealth: 'stale', limit: 500 }).length, 7);
  } finally { await current.close(); }
});
