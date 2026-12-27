import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FeedbackLayerServer } from '../src/server/app-server.mjs';
import { GitHubIssuesProvider } from '../src/server/github-issues-provider.mjs';
import { FakeGitHub, FIXTURE_CREDENTIAL, FIXTURE_DESTINATION, jsonResponse } from './fixtures/fake-github.mjs';

async function fixture(t, configured = true) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-promotion-api-')); const projectRoot = path.join(root, 'project'); await fs.mkdir(projectRoot);
  const fake = new FakeGitHub(); const logs = []; let now = Date.now();
  const provider = new GitHubIssuesProvider({ credential: configured ? FIXTURE_CREDENTIAL : '', transport: fake.transport, now: () => now });
  const server = await new FeedbackLayerServer({ dataDir: path.join(root, 'data'), port: 0, promotionProviders: [provider], promotionNow: () => now,
    logger: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) } }).init();
  const project = await server.registry.registerProject({ name: 'Synthetic API', key: 'promotion-api', rootPath: projectRoot, allowedOrigins: ['http://fixture.test'] });
  const { url } = await server.start(); const bootstrap = await fetch(`${url}api/bootstrap`).then((response) => response.json());
  const api = async (pathname, body, { method = body ? 'POST' : 'GET', token = bootstrap.session.token, origin } = {}) => {
    const response = await fetch(`${url}${pathname.replace(/^\//, '')}`, { method, headers: { Authorization: `Bearer ${token}`, ...(origin ? { Origin: origin } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  const annotation = (await api('/api/annotations', { projectId: project.id, observation: 'Synthetic observation', title: 'Synthetic promotion', status: 'reviewed', anchor: { anchorType: 'project' } })).body.annotation;
  const endpoint = `/api/annotations/${annotation.id}/promotion/github-issues`;
  const preview = async (extra = {}) => api(`${endpoint}/preview`, { projectId: project.id, destination: FIXTURE_DESTINATION, labels: ['bug'], ...extra });
  const confirm = (p, extra = {}) => api(`${endpoint}/confirm`, { projectId: project.id, confirmed: true, annotationRevision: p.annotationRevision,
    destination: p.destination, payloadDigest: p.payloadDigest, previewDigest: p.previewDigest, confirmationToken: p.confirmationToken,
    idempotencyKey: 'synthetic-api-promotion-001', ...extra });
  t.after(async () => { await server.close(); assert.ok(root.startsWith(path.join(tmpdir(), 'feedback-promotion-api-'))); await fs.rm(root, { recursive: true, force: true }); });
  return { root, fake, logs, server, project, api, annotation, endpoint, preview, confirm, session: bootstrap.session,
    tick: (ms = 31000) => { now += ms; } };
}

test('owner API supports deterministic preview, confirm/retry, closed refresh and local unlink with unchanged owner verification', async (t) => {
  const f = await fixture(t); const ready = await f.api('/api/promotion-providers/github-issues'); assert.equal(ready.status, 200);
  assert.equal(ready.body.readiness.credential, 'configured');
  const p = (await f.preview()).body.preview; assert.equal(f.fake.creates, 0);
  const stale = await f.confirm(p, { destination: 'different/repository' }); assert.equal(stale.status, 409);
  const first = await f.confirm(p); assert.equal(first.status, 200); assert.equal(first.body.promotion.status, 'promoted');
  assert.equal((await f.confirm(p)).body.promotion.id, first.body.promotion.id); assert.equal(f.fake.creates, 1);
  f.fake.issues[0].state = 'closed';
  const id = first.body.promotion.id;
  const refreshed = await f.api(`/api/promotions/${id}/refresh`, { projectId: f.project.id });
  assert.equal(refreshed.body.promotion.preview.issue.state, 'closed');
  const annotation = (await f.api(`/api/annotations/${f.annotation.id}?projectId=${f.project.id}`)).body.annotation;
  assert.equal(annotation.status, 'reviewed'); assert.equal(annotation.verifiedAt, null); assert.equal(annotation.revision, f.annotation.revision);
  const before = f.fake.calls.length;
  assert.equal((await f.api(`/api/promotions/${id}/unlink`, { projectId: f.project.id })).body.promotion.status, 'unlinked');
  assert.equal(f.fake.calls.length, before);
  assert.equal((await f.api(`${f.endpoint}/preview?projectId=other`, { projectId: f.project.id })).status, 400);
  assert.equal((await f.api(`${f.endpoint}/preview`, { destination: FIXTURE_DESTINATION })).status, 400);
  assert.equal((await f.api('/api/promotion-providers/planner')).body.code, 'PROMOTION_PROVIDER_UNSUPPORTED');
  assert.equal((await f.preview({ projectId: {} })).status, 400);
});


test('dashboard preview rejects external and moved owners before any issue POST or promotion receipt', async (t) => {
  const f = await fixture(t);
  const external = await f.preview({ destination: 'external/repository' });
  assert.equal(external.body.code, 'GITHUB_DESTINATION');
  assert.equal(f.fake.calls.length, 0);
  const original = f.fake.repo;
  f.fake.repo = { ...original, owner: { login: 'External' } };
  const moved = await f.preview();
  assert.equal(moved.body.code, 'GITHUB_DESTINATION');
  assert.equal(f.fake.creates, 0);
  assert.equal(f.fake.calls.filter((x) => x.method === 'POST').length, 0);
  assert.equal(f.server.stores.get(f.project.id).getAnnotation(f.annotation.id).promotions.length, 0);
});

test('embedded capture, resolution and foreign-origin tokens cannot inspect readiness, preview, confirm, refresh, unlink or forge legacy promotion authority', async (t) => {
  const f = await fixture(t); const p = (await f.preview()).body.preview; const promotion = (await f.confirm(p)).body.promotion;
  const capture = f.server.tokens.issue({ projectId: f.project.id, origin: 'http://fixture.test', purpose: 'integration' });
  const resolution = f.server.tokens.issue({ projectId: f.project.id, origin: 'http://fixture.test', purpose: 'resolution', resolution: { annotationId: f.annotation.id, challengeId: 'synthetic-challenge', anchorRevision: 1 } });
  const paths = ['/api/promotion-providers/github-issues', `${f.endpoint}/preview`, `${f.endpoint}/confirm`, `/api/promotions/${promotion.id}/refresh`, `/api/promotions/${promotion.id}/unlink`, `/api/annotations/${f.annotation.id}/promotions`];
  const before = f.fake.calls.length;
  for (const token of [capture.token, resolution.token, 'missing']) for (const target of paths) {
    const body = target.includes('/promotion-providers/') ? undefined : { projectId: f.project.id, destination: FIXTURE_DESTINATION, confirmationToken: p.confirmationToken, confirmed: true };
    const response = await f.api(target, body, { token, origin: 'http://fixture.test' });
    assert.equal(response.status, 403); assert.equal(JSON.stringify(response.body).includes(FIXTURE_CREDENTIAL), false);
  }
  assert.equal((await f.api('/api/promotion-providers/github-issues', undefined, { origin: 'http://foreign.test' })).status, 403);
  assert.equal(f.fake.calls.length, before);
});

test('missing credentials disable only GitHub; response loss/error bodies never enter API, exports, events, logs or SQLite bytes', async (t) => {
  const absent = await fixture(t, false); assert.equal((await absent.api('/api/promotion-providers/github-issues')).body.readiness.writeEnabled, false);
  assert.equal((await absent.preview()).body.code, 'GITHUB_UNCONFIGURED'); assert.equal(absent.fake.calls.length, 0);
  const f = await fixture(t); const p = (await f.preview()).body.preview;
  f.fake.loseResponse = true; const uncertain = await f.confirm(p); assert.equal(uncertain.body.promotion.status, 'uncertain'); f.tick();
  const recovered = await f.api(`/api/promotions/${uncertain.body.promotion.id}/refresh`, { projectId: f.project.id }); assert.equal(recovered.body.promotion.status, 'promoted');
  const annotation = (await f.api(`/api/annotations/${f.annotation.id}?projectId=${f.project.id}`)).body;
  const exported = await f.api(`/api/exports/annotation/${f.annotation.id}?projectId=${f.project.id}&format=json`);
  assert.equal(exported.status, 200);
  for (const value of [p, uncertain, recovered, annotation, exported, f.logs]) assert.equal(JSON.stringify(value).includes(FIXTURE_CREDENTIAL), false);
  const schema = f.server.stores.get(f.project.id).integrity(); assert.equal(schema.ok, true); assert.equal(schema.schemaVersion, 2);
  await f.server.close();
  for (const file of [f.project.storePath, path.join(f.root, 'data', 'registry.sqlite')]) assert.equal((await fs.readFile(file)).includes(Buffer.from(FIXTURE_CREDENTIAL)), false);
});

test('active-project authority is rechecked after provider reads before dispatch', async (t) => {
  const f = await fixture(t); const p = (await f.preview()).body.preview;
  f.fake.intercept = (request) => {
    if (request.path.endsWith('/issues')) { f.server.registry.updateProject(f.project.id, { active: false }); return jsonResponse([]); }
  };
  const response = await f.confirm(p); assert.equal(response.status, 403); assert.equal(f.fake.creates, 0);
});

for (const [change, expectedStatus, expectedCode] of [
  ['dashboard token revoked', 403, 'AUTH_TOKEN_INVALID'],
  ['project deactivated', 403, 'FORBIDDEN'],
  ['preview expired', 409, 'PROMOTION_PREVIEW_STALE'],
  ['annotation edited', 409, 'PROMOTION_PREVIEW_STALE'],
]) {
  test(`final dispatch refuses a late change: ${change}`, async (t) => {
    const f = await fixture(t);
    const p = (await f.preview()).body.preview;
    const projectPath = `/api/projects/${f.project.id}`;
    const originalStore = f.server.stores.get(f.project.id);
    let markerRead = false;
    let changed = false;
    f.fake.intercept = async (request) => {
      // Count a regression at the transport boundary without creating even a fixture issue.
      if (request.method === 'POST') return jsonResponse({}, 422);
      if (request.path.endsWith('/issues')) markerRead = true;
      if (!markerRead || changed || request.path !== `/repos/${FIXTURE_DESTINATION}`) return;
      changed = true;
      if (change === 'dashboard token revoked') f.server.tokens.tokens.delete(f.session.token);
      if (change === 'project deactivated') assert.equal((await f.api(projectPath, { active: false }, { method: 'PATCH' })).status, 200);
      if (change === 'preview expired') f.tick(p.expiresAt - p.issuedAt);
      if (change === 'annotation edited') {
        const edit = await f.api(`/api/annotations/${f.annotation.id}`, { projectId: f.project.id,
          expectedRevision: p.annotationRevision, observation: 'Revised synthetic review' }, { method: 'PATCH' });
        assert.equal(edit.status, 200);
      }
    };
    const refusal = await f.confirm(p);
    assert.equal(changed, true);
    assert.equal(f.fake.calls.filter((call) => call.method === 'POST').length, 0);
    assert.equal(refusal.status, expectedStatus);
    assert.equal(refusal.body.code, expectedCode);

    f.fake.intercept = null;
    if (change === 'dashboard token revoked') f.session.token = f.server.tokens.issue({ purpose: 'dashboard' }).token;
    if (change === 'project deactivated') {
      assert.equal(originalStore.db, null);
      assert.equal((await f.api(projectPath, { active: true }, { method: 'PATCH' })).status, 200);
    }
    const store = f.server.stores.get(f.project.id);
    const annotation = store.getAnnotation(f.annotation.id);
    assert.deepEqual(annotation.promotions, []);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM operation_receipts').get().n, 0);
    assert.equal(annotation.events.some((event) => event.eventType === 'promotion.write_attempt'), false);
    assert.ok(annotation.events.some((event) => event.eventType === 'promotion.failure' && event.payload.code === expectedCode));
    assert.equal(annotation.verifiedAt, null);
    const fresh = (await f.preview()).body.preview;
    const created = (await f.confirm(fresh)).body.promotion;
    assert.equal(created.status, 'promoted');
    assert.equal(created.preview.attempts, 1);
    assert.equal((await f.confirm(fresh)).body.promotion.id, created.id);
    assert.equal(f.fake.creates, 1);
  });
}
