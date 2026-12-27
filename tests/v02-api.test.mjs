import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeedbackLayerServer } from '../src/server/app-server.mjs';

test('resolution challenges are one-annotation, exact-origin, revision-bound, replay-safe, private, and immediately revocable', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-v02-api-'));
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  const server = await new FeedbackLayerServer({ dataDir: path.join(root, 'data'), port: 0, logger: { log() {}, error() {} } }).init();
  try {
    const project = await server.registry.registerProject({ name: 'Resolution API', key: 'resolution-api', rootPath: projectRoot, allowedOrigins: ['http://host.test'] });
    const started = await server.start();
    const url = started.url.replace(/\/$/, '');
    const dashboardBootstrap = await fetch(`${url}/api/bootstrap`).then((response) => response.json());
    const dashboardToken = dashboardBootstrap.session.token;
    const dashboard = async (pathname, body, method = 'POST') => {
      const response = await fetch(`${url}${pathname}`, { method, headers: { Authorization: `Bearer ${dashboardToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { response, payload: await response.json() };
    };
    const created = await dashboard('/api/annotations', {
      projectId: project.id, title: 'Private-safe resolution', observation: 'This body must never reach the host.',
      route: '/workspace', anchor: { anchorType: 'element', stableId: 'host.target', role: 'button', accessibleName: 'Target', route: '/workspace' },
    });
    assert.equal(created.response.status, 201);
    const annotation = created.payload.annotation;
    const challengeResponse = await dashboard(`/api/annotations/${annotation.id}/resolution-challenges`, {
      projectId: project.id, origin: 'http://host.test', expectedAnchorRevision: annotation.anchor.revision,
    });
    assert.equal(challengeResponse.response.status, 201);
    const challenge = challengeResponse.payload.challenge;
    assert.equal(JSON.stringify(challenge).includes('This body must never reach the host.'), false);
    assert.equal(challenge.annotationId, annotation.id);
    assert.equal(challenge.anchorRevision, annotation.anchor.revision);

    const deniedBacklog = await fetch(`${url}/api/annotations/${annotation.id}?projectId=${project.id}`, {
      headers: { Authorization: `Bearer ${challenge.token}`, Origin: 'http://host.test' },
    });
    assert.equal(deniedBacklog.status, 403);

    const completionBody = {
      projectId: project.id, route: '/workspace', candidates: [{
        candidateId: 'private-candidate', stableId: 'host.target', role: 'textbox', accessibleName: 'secret value',
        textExcerpt: 'private input value', cssSelector: '#secret[value="private"]', privateSurface: true,
        tagName: 'input', attributes: { type: 'password', 'data-feedback-id': 'host.target' }, route: '/workspace',
      }],
    };
    const complete = async (targetChallenge) => {
      const response = await fetch(`${url}/api/resolution-challenges/${targetChallenge.id}/complete?projectId=${project.id}`, {
        method: 'POST', headers: { Authorization: `Bearer ${targetChallenge.token}`, Origin: 'http://host.test', 'Content-Type': 'application/json' },
        body: JSON.stringify(completionBody),
      });
      return { response, payload: await response.json() };
    };
    const first = await complete(challenge);
    assert.equal(first.response.status, 200);
    assert.equal(first.payload.resolution.state, 'resolved');
    assert.equal(first.payload.resolution.candidates[0].accessibleName, null);
    const replay = await complete(challenge);
    assert.equal(replay.response.status, 200);
    assert.equal(replay.payload.replayed, true);
    const history = await dashboard(`/api/annotations/${annotation.id}/resolution-history?projectId=${project.id}`, null, 'GET');
    assert.equal(history.payload.history.length, 1);

    const revocable = (await dashboard(`/api/annotations/${annotation.id}/resolution-challenges`, {
      projectId: project.id, origin: 'http://host.test', expectedAnchorRevision: annotation.anchor.revision,
    })).payload.challenge;
    const revoked = await dashboard(`/api/projects/${project.id}`, { allowedOrigins: [], active: true }, 'PATCH');
    assert.equal(revoked.response.status, 200);
    const afterRevocation = await complete(revocable);
    assert.equal(afterRevocation.response.status, 403);
  } finally {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
