import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeedbackLayerServer } from '../src/server/app-server.mjs';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_IMPORT_BODY_BYTES,
  MAX_IMPORT_TOTAL_ATTACHMENT_BYTES,
  sha256,
  stableStringify,
} from '../src/server/utils.mjs';

function withDigest(payload) {
  return { ...payload, contentDigest: `sha256:${sha256(Buffer.from(stableStringify(payload)))}` };
}

function portableAttachment(filename, mediaType, bytes) {
  return { filename, mediaType, byteLength: bytes.length, sha256: sha256(bytes), dataBase64: bytes.toString('base64') };
}

function portableAnnotation(id, attachments = [], overrides = {}) {
  return {
    id,
    kind: 'note',
    priority: 'none',
    title: `Portable ${id}`,
    observation: 'Synthetic HTTP import boundary evidence.',
    desiredOutcome: null,
    whyItMatters: null,
    constraints: [],
    tags: [],
    route: '/portable',
    environment: { source: 'synthetic' },
    anchor: { anchorType: 'page', route: '/portable', health: 'unknown', attributes: {}, rect: {} },
    notes: [],
    portableAttachments: attachments,
    ...overrides,
  };
}

function annotationDocument(project, annotation) {
  return withDigest({
    format: 'feedback-layer.annotation@2',
    trust: { classification: 'untrusted-user-content', execute: false },
    project: { id: project.id, key: project.key, name: project.name },
    annotation,
  });
}

function sessionDocument(project, annotations) {
  return withDigest({
    format: 'feedback-layer.session@2',
    trust: { classification: 'untrusted-user-content', execute: false },
    project: { id: project.id, key: project.key, name: project.name },
    session: { id: 'session_portable_http', status: 'completed' },
    annotations,
  });
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-import-http-'));
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  const server = await new FeedbackLayerServer({ dataDir: path.join(root, 'data'), port: 0, logger: { log() {}, error() {} } }).init();
  const project = await server.registry.registerProject({ name: 'Import HTTP', key: 'import-http', rootPath: projectRoot, allowedOrigins: [] });
  const { url: startedUrl } = await server.start();
  const url = startedUrl.replace(/\/$/, '');
  const bootstrap = await fetch(`${url}/api/bootstrap`).then((response) => response.json());
  const request = async (pathname, document, extra = {}) => {
    const response = await fetch(`${url}${pathname}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bootstrap.session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: project.id, document, ...extra }),
    });
    return { response, payload: await response.json() };
  };
  return { root, server, project, url, token: bootstrap.session.token, request, async close() { await server.close(); await fs.rm(root, { recursive: true, force: true }); } };
}

test('HTTP portable import accepts nested base64 above 20,000 characters and applies it', async () => {
  const current = await fixture();
  try {
    const bytes = Buffer.alloc(16_000, 0x61);
    const document = annotationDocument(current.project, portableAnnotation('ann_http_nested_large', [portableAttachment('large.txt', 'text/plain', bytes)]));
    assert.ok(document.annotation.portableAttachments[0].dataBase64.length > 20_000);
    const preview = await current.request('/api/import/preview', document);
    assert.equal(preview.response.status, 200, JSON.stringify(preview.payload));
    const applied = await current.request('/api/import/apply', document, {
      previewDigest: preview.payload.preview.previewDigest,
      idempotencyKey: 'http-import-apply-large-0001',
    });
    assert.equal(applied.response.status, 200, JSON.stringify(applied.payload));
    assert.equal(applied.payload.result.records[0].targetId, 'ann_http_nested_large');
  } finally { await current.close(); }
});

test('HTTP portable import accepts the individual maximum and rejects one byte above it', async () => {
  const current = await fixture();
  try {
    const exact = Buffer.alloc(MAX_ATTACHMENT_BYTES);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(exact);
    const accepted = await current.request('/api/import/preview', annotationDocument(current.project,
      portableAnnotation('ann_http_exact_max', [portableAttachment('exact.png', 'image/png', exact)])));
    assert.equal(accepted.response.status, 200, JSON.stringify(accepted.payload));
    assert.equal(accepted.payload.preview.records[0].attachments[0].byteLength, MAX_ATTACHMENT_BYTES);

    const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversized);
    const rejected = await current.request('/api/import/preview', annotationDocument(current.project,
      portableAnnotation('ann_http_over_max', [portableAttachment('oversized.png', 'image/png', oversized)])));
    assert.equal(rejected.response.status, 400);
    assert.equal(rejected.payload.code, 'ATTACHMENT_TOO_LARGE');
  } finally { await current.close(); }
});

test('HTTP portable import enforces exact aggregate decoded and request-body ceilings', async () => {
  const current = await fixture();
  try {
    assert.equal(MAX_IMPORT_TOTAL_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES * 2);
    const exact = Buffer.alloc(MAX_ATTACHMENT_BYTES);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(exact);
    const exactPackage = sessionDocument(current.project, [
      portableAnnotation('ann_http_package_one', [portableAttachment('one.png', 'image/png', exact)]),
      portableAnnotation('ann_http_package_two', [portableAttachment('two.png', 'image/png', exact)]),
    ]);
    const accepted = await current.request('/api/import/preview', exactPackage);
    assert.equal(accepted.response.status, 200, JSON.stringify(accepted.payload));
    assert.equal(accepted.payload.preview.records.reduce((sum, record) => sum + record.attachments[0].byteLength, 0), MAX_IMPORT_TOTAL_ATTACHMENT_BYTES);

    const overflowPackage = sessionDocument(current.project, [
      ...exactPackage.annotations,
      portableAnnotation('ann_http_package_overflow', [portableAttachment('overflow.txt', 'text/plain', Buffer.from('x'))]),
    ]);
    const overflow = await current.request('/api/import/preview', overflowPackage);
    assert.equal(overflow.response.status, 400);
    assert.equal(overflow.payload.code, 'IMPORT_PACKAGE_TOO_LARGE');

    const bodyOverflowResponse = await fetch(`${current.url}/api/import/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${current.token}`, 'Content-Type': 'application/json' },
      body: Buffer.alloc(MAX_IMPORT_BODY_BYTES + 1, 0x20),
    });
    assert.equal(bodyOverflowResponse.status, 413);
    assert.equal((await bodyOverflowResponse.json()).code, 'REQUEST_TOO_LARGE');
  } finally { await current.close(); }
});

test('HTTP portable import keeps unrelated nested text at the ordinary 20,000-character limit', async () => {
  const current = await fixture();
  try {
    const document = annotationDocument(current.project, portableAnnotation('ann_http_oversized_text', [], {
      environment: { unrelated: 'x'.repeat(20_001) },
    }));
    const rejected = await current.request('/api/import/preview', document);
    assert.equal(rejected.response.status, 400);
    assert.equal(rejected.payload.code, 'INVALID_JSON');
  } finally { await current.close(); }
});
