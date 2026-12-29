import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Registry } from '../src/server/registry.mjs';
import { ProjectStore, PROJECT_SCHEMA_VERSION } from '../src/server/project-store.mjs';
import { GitHubIssuesProvider } from '../src/server/github-issues-provider.mjs';
import { PromotionService } from '../src/server/promotion-service.mjs';
import { builtinPromotionRenderer } from '../src/server/promotion-renderer.mjs';
import { annotationToJson } from '../src/server/exporters.mjs';
import { FakeGitHub, FIXTURE_CREDENTIAL, FIXTURE_DESTINATION, jsonResponse } from './fixtures/fake-github.mjs';

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-promotion-test-'));
  const projectRoot = path.join(root, 'project'); await fs.mkdir(projectRoot);
  const registry = await new Registry(path.join(root, 'data')).init();
  const project = await registry.registerProject({ name: 'Synthetic promotion', key: 'synthetic-promotion', rootPath: projectRoot });
  const fake = new FakeGitHub();
  const f = { root, registry, project, fake, time: Date.parse('2026-09-07T12:00:00Z') };
  f.store = await new ProjectStore(project).init();
  f.provider = new GitHubIssuesProvider({ credential: FIXTURE_CREDENTIAL, transport: fake.transport, now: () => f.time, timeoutMs: 30, ...options.provider });
  f.service = new PromotionService({ providers: [f.provider], now: () => f.time, ...options.service });
  f.annotation = f.store.createAnnotation({ title: 'Synthetic issue', observation: 'Observed behavior', status: 'reviewed', desiredOutcome: 'Expected behavior', constraints: ['Keep the boundary'], anchor: { anchorType: 'project' } });
  f.preview = (input = {}) => f.service.preview(f.store, project.id, f.annotation.id, 'github-issues', { destination: FIXTURE_DESTINATION, labels: ['bug'], ...input });
  f.confirm = (preview, input = {}) => f.service.confirm(f.store, project.id, f.annotation.id, 'github-issues', confirmation(preview, input));
  f.refresh = (promotion) => f.service.refresh(f.store, project.id, promotion.id);
  f.restart = async () => {
    f.store.close(); f.store = await new ProjectStore(project).init();
    f.service = new PromotionService({ providers: [f.provider], now: () => f.time });
  };
  t.after(async () => { f.store.close(); registry.close(); assert.ok(root.startsWith(path.join(tmpdir(), 'feedback-promotion-test-'))); await fs.rm(root, { recursive: true, force: true }); });
  return f;
}

function confirmation(preview, input = {}) {
  return { confirmed: true, confirmationToken: preview.confirmationToken, previewDigest: preview.previewDigest,
    payloadDigest: preview.payloadDigest, annotationRevision: preview.annotationRevision, destination: preview.destination,
    idempotencyKey: 'synthetic-promotion-operation-001', ...input };
}
const code = (expected) => (error) => error.code === expected;

test('preview is deterministic, read-only externally, minimally audited, and excludes private auxiliary evidence', async (t) => {
  const f = await fixture(t);
  f.store.addNote(f.annotation.id, { body: 'PRIVATE_NOTE', category: 'general', author: 'owner' });
  const before = f.store.getAnnotation(f.annotation.id);
  const p = await f.preview(); const again = await f.preview();
  assert.deepEqual(p.payload, again.payload); assert.equal(p.previewDigest, again.previewDigest);
  assert.notEqual(p.confirmationToken, again.confirmationToken);
  assert.equal(f.fake.creates, 0); assert.ok(f.fake.calls.every((call) => call.method === 'GET'));
  const after = f.store.getAnnotation(f.annotation.id);
  assert.equal(after.revision, before.revision); assert.equal(after.status, before.status);
  assert.equal(after.promotions.length, 0); assert.equal(after.events.length, before.events.length + 2);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM operation_receipts').get().n, 0);
  for (const secret of ['PRIVATE_NOTE', f.root, FIXTURE_CREDENTIAL, 'environment']) assert.equal(JSON.stringify(p).includes(secret), false);
  assert.equal(JSON.stringify(after.events).includes(p.confirmationToken), false);
  assert.equal(JSON.stringify(after.events).includes('Observed behavior'), false);
  assert.equal(PROJECT_SCHEMA_VERSION, 2); assert.equal(f.store.integrity().ok, true);
});

test('confirmation binds project, annotation, revision, destination, digest, payload, labels, owner decision and expiry', async (t) => {
  const f = await fixture(t); const p = await f.preview();
  for (const patch of [{ confirmed: false }, { confirmationToken: 'unknown' }, { previewDigest: 'bad' }, { payloadDigest: 'bad' }, { destination: 'other/repository' }, { annotationRevision: p.annotationRevision + 1 }, { payload: { ...p.payload, body: 'changed' } }, { labels: ['review'] }]) {
    await assert.rejects(f.confirm(p, patch), code('PROMOTION_PREVIEW_STALE'));
  }
  await assert.rejects(f.service.confirm(f.store, 'other-project', f.annotation.id, 'github-issues', confirmation(p)), code('PROMOTION_PREVIEW_STALE'));
  await assert.rejects(f.service.confirm(f.store, f.project.id, 'other-annotation', 'github-issues', confirmation(p)), code('PROMOTION_PREVIEW_STALE'));
  f.time = p.expiresAt; await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE'));
  f.time = p.issuedAt - 1; await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE')); f.time = p.issuedAt;
  f.store.updateAnnotation(f.annotation.id, { expectedRevision: p.annotationRevision, observation: 'changed' });
  await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE'));
  assert.equal(f.fake.creates, 0);
});

test('unsupported/unconfigured providers, unreviewed annotations and renderer/configuration drift fail closed', async (t) => {
  const f = await fixture(t);
  assert.throws(() => f.service.readiness('planner'), code('PROMOTION_PROVIDER_UNSUPPORTED'));
  const p = await f.preview(); f.provider.configurationId = 'changed';
  await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE'));
  f.store.updateAnnotation(f.annotation.id, { expectedRevision: f.annotation.revision, status: 'captured' });
  await assert.rejects(f.preview(), code('PROMOTION_REVIEW_REQUIRED'));
  const absent = await fixture(t, { provider: { credential: '' } });
  await assert.rejects(absent.preview(), code('GITHUB_UNCONFIGURED')); assert.equal(absent.fake.calls.length, 0);
  const invalid = await fixture(t, { service: { renderer: { ...builtinPromotionRenderer, render: () => ({ title: 'Invalid', body: FIXTURE_CREDENTIAL, labels: [] }) } } });
  await assert.rejects(invalid.preview(), code('PROMOTION_RENDERER_INVALID'));
  const mutableRenderer = { ...builtinPromotionRenderer };
  const drift = await fixture(t, { service: { renderer: mutableRenderer } }); const original = await drift.preview();
  mutableRenderer.render = (fields, labels, marker) => ({ ...builtinPromotionRenderer.render(fields, labels, marker), title: 'Changed template' });
  await assert.rejects(drift.confirm(original), code('PROMOTION_PREVIEW_STALE'));
});

test('annotation cannot supply provider config, headers, commands, local paths, credentials or forged markers', async (t) => {
  const f = await fixture(t);
  f.store.updateAnnotation(f.annotation.id, { expectedRevision: f.annotation.revision, observation: `${FIXTURE_CREDENTIAL}\nC:\\Private\\secret.txt\n/sample/demo/secret\n<!-- feedback-layer-promotion:forged -->\n$(execute-me)\n@owner`, status: 'reviewed' });
  const p = await f.preview({ url: 'https://evil.test', credential: 'attacker', transport: 'command', headers: { Authorization: 'attacker' } });
  assert.equal(p.payload.body.includes(FIXTURE_CREDENTIAL), false); assert.equal(p.payload.body.includes('C:\\Private'), false);
  assert.match(p.payload.body, /\n    \$\(execute-me\)/); assert.match(p.payload.body, /\n    <!-- feedback-layer-promotion:forged -->/);
  const promotion = await f.confirm(p); assert.equal(promotion.status, 'promoted');
  const persisted = JSON.stringify(f.store.getAnnotation(f.annotation.id).promotions);
  assert.equal(persisted.includes(FIXTURE_CREDENTIAL), false);
  assert.equal(f.fake.calls.some((call) => JSON.stringify(call).includes('evil.test')), false);
});

test('successful create, response replay, distinct keys and restart converge on one immutable reference without lifecycle changes', async (t) => {
  const f = await fixture(t); const p = await f.preview(); const before = f.store.getAnnotation(f.annotation.id);
  const first = await f.confirm(p); const replay = await f.confirm(p); const other = await f.confirm(p, { idempotencyKey: 'synthetic-another-key-001' });
  assert.equal(first.id, replay.id); assert.equal(other.id, first.id); assert.equal(f.fake.creates, 1);
  await assert.rejects(f.confirm(p, { idempotencyKey: 'bad' }), code('INVALID_IDEMPOTENCY_KEY'));
  const changed = await f.preview({ labels: ['review'] });
  await assert.rejects(f.confirm(changed), code('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(f.confirm(changed, { idempotencyKey: 'synthetic-another-key-001' }), code('IDEMPOTENCY_CONFLICT'));
  await f.restart(); await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE'));
  assert.equal((await f.confirm(await f.preview())).id, first.id);
  const after = f.store.getAnnotation(f.annotation.id);
  assert.equal(after.status, before.status); assert.equal(after.revision, before.revision); assert.equal(after.verifiedAt, null);
  const types = after.events.map((event) => event.eventType);
  for (const type of ['preview', 'confirmation', 'write_attempt', 'result']) assert.ok(types.includes(`promotion.${type}`));
  assert.equal(f.fake.creates, 1);
});

test('returned preview objects cannot mutate the server-held confirmed payload', async (t) => {
  const f = await fixture(t); const p = await f.preview(); const approvedTitle = p.payload.title;
  p.payload.title = 'Caller mutated its returned copy';
  await f.confirm(p);
  assert.equal(f.fake.calls.find((call) => call.method === 'POST').payload.title, approvedTitle);
});

test('marker found before create recovers a provider issue with no POST', async (t) => {
  const f = await fixture(t); const p = await f.preview(); f.fake.issues.push(f.fake.issue(p.marker));
  const result = await f.confirm(p); assert.equal(result.status, 'promoted'); assert.equal(f.fake.creates, 0);
  assert.ok(f.store.getAnnotation(f.annotation.id).events.some((event) => event.eventType === 'promotion.recovered'));
});

test('response loss is durable uncertainty and resolves by marker after restart without another create', async (t) => {
  const f = await fixture(t); const p = await f.preview(); f.fake.loseResponse = true;
  const uncertain = await f.confirm(p); assert.equal(uncertain.status, 'uncertain'); assert.equal(uncertain.preview.mayHaveWritten, true);
  assert.equal(uncertain.preview.failure.code, 'GITHUB_NETWORK');
  await assert.rejects(f.confirm(p), code('PROMOTION_RETRY_WAIT'));
  await f.restart(); f.time += 31000;
  const recovered = await f.refresh(uncertain); assert.equal(recovered.status, 'promoted'); assert.equal(f.fake.creates, 1);
  assert.equal(JSON.stringify(recovered).includes(FIXTURE_CREDENTIAL), false);
});

test('inconclusive uncertain recovery and crash after dispatch intent never authorize another POST', async (t) => {
  const f = await fixture(t); const p = await f.preview();
  f.fake.intercept = (request) => { if (request.method === 'POST') throw new Error(FIXTURE_CREDENTIAL); };
  const uncertain = await f.confirm(p); f.time += 31000;
  const retry = await f.confirm(p); assert.equal(retry.status, 'uncertain'); assert.equal(retry.preview.failure.code, 'PROMOTION_RECOVERY_PENDING');
  assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 1);
  await f.restart(); f.time += 31000; assert.equal((await f.refresh(uncertain)).status, 'uncertain');
  assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 1);
  // A legacy pending receipt may predate its separate write-intent update.
  f.store.updateProviderPromotion(uncertain.id, 'pending', { mayHaveWritten: false, failure: null, retryNotBefore: 0 }, 'synthetic_crash');
  await f.restart(); f.time += 31000;
  assert.equal((await f.confirm(await f.preview())).status, 'uncertain');
  f.time += 31000;
  assert.equal((await f.confirm(await f.preview())).preview.mayHaveWritten, true);
  assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 1);
});

test('definite rate-limit failure permits only bounded, delayed, explicitly confirmed retries', async (t) => {
  const f = await fixture(t); const p = await f.preview();
  f.fake.intercept = (request) => request.method === 'POST' ? jsonResponse({ message: FIXTURE_CREDENTIAL }, 429, { 'retry-after': '2' }) : null;
  let result = await f.confirm(p); assert.equal(result.status, 'failed'); assert.equal(result.preview.mayHaveWritten, false);
  await assert.rejects(f.confirm(p), code('PROMOTION_RETRY_WAIT'));
  f.time += 2000; result = await f.confirm(p); assert.equal(result.preview.attempts, 2);
  f.time += 2000; result = await f.confirm(p); assert.equal(result.preview.attempts, 3);
  f.time += 2000; await assert.rejects(f.confirm(p), code('PROMOTION_RETRY_BLOCKED'));
  assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 3);
  const succeeds = await fixture(t); const preview = await succeeds.preview();
  succeeds.fake.intercept = f.fake.intercept; await succeeds.confirm(preview); succeeds.time += 2000; succeeds.fake.intercept = null;
  assert.equal((await succeeds.confirm(preview)).status, 'promoted'); assert.equal(succeeds.fake.creates, 1);
});

for (const status of [401, 403, 404, 409, 422, 500]) {
  test(`confirmed ${status} failure persists bounded classification and safe retry disposition`, async (t) => {
    const f = await fixture(t); const p = await f.preview();
    f.fake.intercept = (request) => request.method === 'POST' ? jsonResponse({ message: FIXTURE_CREDENTIAL.repeat(5000) }, status) : null;
    const result = await f.confirm(p); assert.equal(result.status, status === 500 ? 'uncertain' : 'failed');
    assert.equal(JSON.stringify(result).includes(FIXTURE_CREDENTIAL), false);
    f.time += 31000;
    if (status === 500) assert.equal((await f.confirm(p)).status, 'uncertain');
    else await assert.rejects(f.confirm(p), code('PROMOTION_RETRY_BLOCKED'));
    assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 1);
  });
}

test('refresh is bounded/read-only, exact-identity checked, and external closed never becomes owner verification', async (t) => {
  const f = await fixture(t); const created = await f.confirm(await f.preview()); const before = f.store.getAnnotation(f.annotation.id);
  f.fake.issues[0].state = 'closed';
  const calls = f.fake.calls.length; const refreshed = await f.refresh(created);
  assert.equal(refreshed.preview.issue.state, 'closed'); assert.equal(f.fake.calls.length - calls, 2);
  assert.ok(f.fake.calls.slice(calls).every((call) => call.method === 'GET'));
  const after = f.store.getAnnotation(f.annotation.id); assert.equal(after.status, before.status); assert.equal(after.revision, before.revision);
  assert.equal(after.verifiedAt, null); assert.equal(after.verificationHistory.length, 0);
  await assert.rejects(f.refresh(created), code('PROMOTION_RETRY_WAIT'));
  f.time += 31000; f.fake.intercept = (request) => request.path.includes('/issues/') ? jsonResponse({ message: FIXTURE_CREDENTIAL }, 404) : null;
  const failed = await f.refresh(created); assert.equal(failed.preview.issue.state, 'closed'); assert.equal(failed.preview.failure.code, 'GITHUB_NOT_FOUND');
  f.time += 31000; f.fake.intercept = null; f.fake.repo.id++;
  await assert.rejects(f.refresh(created), code('PROMOTION_PREVIEW_STALE'));
});

test('unlink removes only the local current reference, preserves audit/receipt tombstones and never recreates or relinks', async (t) => {
  const f = await fixture(t); const p = await f.preview(); const result = await f.confirm(p); const calls = f.fake.calls.length;
  const unlinked = await f.service.unlink(f.store, f.project.id, result.id);
  assert.equal(unlinked.externalRef, null); assert.equal(unlinked.preview.issue, null); assert.equal(unlinked.status, 'unlinked');
  assert.equal((await f.service.unlink(f.store, f.project.id, result.id)).id, result.id);
  assert.equal((await f.refresh(result)).status, 'unlinked'); assert.equal((await f.confirm(p)).status, 'unlinked');
  assert.equal(f.fake.calls.length, calls); assert.equal(f.fake.issues.length, 1);
  assert.equal(f.store.updateProviderPromotion(result.id, 'promoted', { issue: result.preview.issue }, 'late_result').status, 'unlinked');
  await assert.rejects(f.service.unlink(f.store, 'different-project', result.id), code('NOT_FOUND'));
  const legacy = f.store.createPromotion(f.annotation.id, { destination: 'github', externalRef: 'manual', preview: result.preview });
  await assert.rejects(f.refresh(legacy), code('NOT_FOUND'));
  assert.ok(f.store.getAnnotation(f.annotation.id).events.some((event) => event.eventType === 'promotion.unlink'));
});

test('revision, destination ID and authority changes during asynchronous validation stop writes', async (t) => {
  const f = await fixture(t); let p = await f.preview(); f.fake.repo.id++;
  await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE')); f.fake.repo.id--;
  f.fake.intercept = (request) => {
    if (request.path.endsWith('/issues')) {
      const annotation = f.store.getAnnotation(f.annotation.id); f.store.updateAnnotation(annotation.id, { expectedRevision: annotation.revision, observation: 'Concurrent edit' });
    }
  };
  await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE')); assert.equal(f.fake.creates, 0);
  f.fake.intercept = null; p = await f.preview();
  await assert.rejects(f.service.confirm(f.store, f.project.id, f.annotation.id, 'github-issues', confirmation(p), () => { throw new Error(FIXTURE_CREDENTIAL); }), code('PROMOTION_INTERNAL_FAILURE'));
  assert.equal(f.fake.creates, 0);
  const exportValue = annotationToJson(f.project, f.store.getAnnotation(f.annotation.id));
  assert.equal(JSON.stringify(exportValue).includes(FIXTURE_CREDENTIAL), false);
});


test('independent service instances share the durable marker claim before any external create', async (t) => {
  const f = await fixture(t, { provider: { timeoutMs: 2000 } });
  const other = new PromotionService({ providers: [f.provider], now: () => f.time });
  const p = await f.preview();
  const q = await other.preview(f.store, f.project.id, f.annotation.id, 'github-issues', { destination: FIXTURE_DESTINATION, labels: ['bug'] });
  let release; let entered;
  const barrier = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  f.fake.intercept = async (request) => { if (request.method === 'POST') { entered(); await barrier; } };
  const first = f.confirm(p); await started;
  try {
    const concurrent = await other.confirm(f.store, f.project.id, f.annotation.id, 'github-issues', confirmation(q, { idempotencyKey: 'synthetic-second-instance-key' }));
    assert.equal(concurrent.status, 'uncertain');
  } finally { release(); }
  assert.equal((await first).status, 'promoted');
  assert.equal(f.fake.creates, 1); assert.equal(f.store.getAnnotation(f.annotation.id).promotions.length, 1);
});


test('a competing confirmation completed during final reads is replayed across store connections', async (t) => {
  const f = await fixture(t, { provider: { timeoutMs: 10000 } });
  const reader = await new ProjectStore(f.project).init();
  try {
    const other = new PromotionService({ providers: [f.provider], now: () => f.time });
    const p = await f.preview();
    const q = await other.preview(reader, f.project.id, f.annotation.id, 'github-issues', { destination: p.destination, labels: p.labels });
    let markerRead = false;
    let competing = false;
    let winner;
    f.fake.intercept = async (request) => {
      if (request.method === 'POST') {
        const intent = f.store.findProviderPromotion(p.markerKey);
        assert.equal(intent.status, 'pending');
        assert.equal(intent.preview.mayHaveWritten, true);
        assert.equal(intent.preview.attempts, 1);
        return;
      }
      if (request.path.endsWith('/issues')) markerRead = true;
      if (markerRead && !competing && request.path === `/repos/${FIXTURE_DESTINATION}`) {
        competing = true;
        assert.equal(reader.findProviderPromotion(p.markerKey), null);
        winner = await other.confirm(reader, f.project.id, f.annotation.id, 'github-issues',
          confirmation(q, { idempotencyKey: 'synthetic-competing-confirmation' }));
      }
    };
    const result = await f.confirm(p);
    assert.equal(winner.status, 'promoted');
    assert.equal(result.id, winner.id);
    assert.equal(result.preview.attempts, 1);
    assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 1);
  } finally { reader.close(); }
});

test('owner or canonical metadata drift blocks preview, confirm, recovery and retries without forbidden POST', async (t) => {
  const f = await fixture(t); const original = f.fake.repo;
  for (const change of [
    { owner: null }, { owner: { login: 'External' } }, { owner: { login: 'nobodyworld' } },
    { owner: { ...original.owner, login: 'Nobodyworld' } },
    { owner: { ...original.owner, id: 127373451 } },
    { owner: { ...original.owner, type: 'Organization' } },
    { full_name: 'nobodyproduction5885/moved' }, { name: 'moved' }
  ]) {
    f.fake.repo = { ...original, ...change };
    await assert.rejects(f.preview(), code('GITHUB_DESTINATION'));
    assert.equal(f.fake.creates, 0);
    assert.equal(f.store.getAnnotation(f.annotation.id).promotions.length, 0);
  }
  f.fake.repo = original;
  const preview = await f.preview();
  f.fake.repo = { ...original, owner: { login: 'External' } };
  await assert.rejects(f.confirm(preview), code('GITHUB_DESTINATION'));
  assert.equal(f.fake.creates, 0);
  assert.equal(f.store.getAnnotation(f.annotation.id).promotions.length, 0);

  f.fake.repo = original;
  f.fake.intercept = (request) => request.method === 'POST'
    ? jsonResponse({ message: 'Synthetic retry block' }, 429, { 'retry-after': '1' }) : null;
  const failed = await f.confirm(preview);
  assert.equal(failed.status, 'failed'); assert.equal(f.fake.calls.filter((x) => x.method === 'POST').length, 1);
  f.time += 1000; f.fake.intercept = null;
  f.fake.repo = { ...original, owner: { login: 'External' } };
  await assert.rejects(f.confirm(preview), code('GITHUB_DESTINATION'));
  const refresh = await f.refresh(failed);
  assert.equal(refresh.preview.failure.code, 'GITHUB_DESTINATION');
  assert.equal(f.fake.calls.filter((x) => x.method === 'POST').length, 1);
  assert.equal(f.store.getAnnotation(f.annotation.id).promotions.some((x) => x.status === 'promoted'), false);
});

test('owner changes during the last provider metadata read deny creation after marker lookup', async (t) => {
  const f = await fixture(t); const preview = await f.preview();
  let reads = 0;
  f.fake.intercept = (request) => {
    if (request.method === 'GET' && request.path === `/repos/${FIXTURE_DESTINATION}` && ++reads === 2) {
      f.fake.repo = { ...f.fake.repo, owner: { login: 'External' } };
    }
    return null;
  };
  await assert.rejects(f.confirm(preview), code('GITHUB_DESTINATION'));
  assert.equal(reads, 2);
  assert.equal(f.fake.calls.filter((x) => x.method === 'POST').length, 0);
  const annotation = f.store.getAnnotation(f.annotation.id);
  assert.deepEqual(annotation.promotions, []);
  assert.ok(annotation.events.some((event) => event.eventType === 'promotion.failure' && event.payload.code === 'GITHUB_DESTINATION'));
});

test('repository ID changes after confirmation lookup are blocked at direct provider dispatch', async (t) => {
  const f = await fixture(t); const preview = await f.preview(); let reads = 0;
  f.fake.intercept = (request) => {
    if (request.method === 'GET' && request.path === `/repos/${FIXTURE_DESTINATION}` && ++reads === 2) {
      f.fake.repo = { ...f.fake.repo, id: 4321 };
    }
    return null;
  };
  await assert.rejects(f.confirm(preview), code('GITHUB_DESTINATION'));
  assert.equal(f.fake.calls.filter((x) => x.method === 'POST').length, 0);
  assert.deepEqual(f.store.getAnnotation(f.annotation.id).promotions, []);
  f.fake.intercept = null;
  const fresh = await f.preview();
  assert.equal(fresh.repositoryId, 4321);
  assert.equal((await f.confirm(fresh)).status, 'promoted');
  assert.equal(f.fake.creates, 1);
});

test('a refused final preflight preserves the previous retryable receipt and attempt budget', async (t) => {
  const f = await fixture(t); const p = await f.preview();
  f.fake.intercept = (request) => request.method === 'POST' ? jsonResponse({}, 429, { 'retry-after': '1' }) : null;
  const first = await f.confirm(p);
  assert.equal(first.status, 'failed');
  f.time += 1000;
  let markerRead = false;
  f.fake.intercept = (request) => {
    if (request.path.endsWith('/issues')) markerRead = true;
    if (markerRead && request.path === `/repos/${FIXTURE_DESTINATION}`) f.time = p.expiresAt;
  };
  await assert.rejects(f.confirm(p), code('PROMOTION_PREVIEW_STALE'));
  assert.deepEqual(f.store.getProviderPromotion(first.id), first);
  assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 1);
  f.fake.intercept = null;
  await f.restart();
  const result = await f.confirm(await f.preview());
  assert.equal(result.id, first.id);
  assert.equal(result.status, 'promoted');
  assert.equal(result.preview.attempts, 2);
  assert.equal(f.fake.creates, 1);
});

test('repository, label and duplicate-lookup failures never create a promotion reference or external issue', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.preview({ destination: 'other/repository' }), code('GITHUB_DESTINATION'));
  await assert.rejects(f.preview({ labels: ['missing'] }), code('GITHUB_NOT_FOUND'));
  await assert.rejects(f.preview({ labels: [FIXTURE_CREDENTIAL] }), code('GITHUB_LABEL'));
  const p = await f.preview();
  f.fake.issues = [f.fake.issue(p.marker, 1), f.fake.issue(p.marker, 2)];
  await assert.rejects(f.confirm(p), code('GITHUB_DUPLICATE'));
  assert.equal(f.fake.creates, 0); assert.equal(f.store.getAnnotation(f.annotation.id).promotions.length, 0);
});

test('concurrent confirmations are serialized and unexpected post-dispatch failures remain recoverable', async (t) => {
  const f = await fixture(t); const p = await f.preview(); let release; let entered;
  const barrier = new Promise((resolve) => { release = resolve; }); const started = new Promise((resolve) => { entered = resolve; });
  f.fake.intercept = async (request) => { if (request.method === 'POST') { entered(); await barrier; } };
  const first = f.confirm(p); await started;
  await assert.rejects(f.confirm(p), code('PROMOTION_BUSY')); release(); const result = await first; assert.equal(f.fake.creates, 1);
  const second = await fixture(t); const preview = await second.preview();
  const original = second.store.updateProviderPromotion.bind(second.store);
  second.store.updateProviderPromotion = (...args) => { if (args[3] === 'result') throw new Error(FIXTURE_CREDENTIAL); return original(...args); };
  await assert.rejects(second.confirm(preview), code('PROMOTION_INTERNAL_FAILURE'));
  second.store.updateProviderPromotion = original;
  await second.restart(); second.time += 31000;
  const record = second.store.findProviderPromotion(preview.markerKey);
  assert.equal((await second.refresh(record)).status, 'promoted'); assert.equal(second.fake.creates, 1);
  assert.equal(result.status, 'promoted');
});
