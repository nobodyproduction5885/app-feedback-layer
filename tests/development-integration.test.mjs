import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import vm from 'node:vm';
import {
  DEVELOPMENT_INTEGRATION_CONTRACT,
  DEVELOPMENT_INTEGRATION_JSON_ROUTE,
  DEVELOPMENT_INTEGRATION_PROTOCOL,
  DEVELOPMENT_INTEGRATION_SDK_ROUTE,
  loadDevelopmentIntegration,
} from '../src/server/development-integration.mjs';
import { FeedbackLayerServer } from '../src/server/app-server.mjs';
import { assertLoopbackRequest } from '../src/server/security.mjs';

let root;
let server;
let serviceUrl;

before(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-development-integration-'));
  server = await new FeedbackLayerServer({
    dataDir: path.join(root, 'data'),
    port: 0,
    logger: { log() {}, error() {} },
  }).init();
  serviceUrl = (await server.start()).url.replace(/\/$/, '');
});

after(async () => {
  await server?.close();
  await fs.rm(root, { recursive: true, force: true });
});

test('canonical development contract and exact SDK bytes are deterministic and digest-bound', async () => {
  const first = await loadDevelopmentIntegration();
  const second = await loadDevelopmentIntegration();
  assert.deepEqual(first.contractBytes, second.contractBytes);
  assert.deepEqual(first.sdkBytes, second.sdkBytes);
  assert.deepEqual(first.contract, second.contract);
  assert.deepEqual(DEVELOPMENT_INTEGRATION_CONTRACT, {
    protocol: DEVELOPMENT_INTEGRATION_PROTOCOL,
    protocolVersion: 1,
    application: { name: 'Feedback Layer', version: '0.3.0' },
    sdk: { route: DEVELOPMENT_INTEGRATION_SDK_ROUTE, global: 'FeedbackLayer' },
    methods: { install: 'install', completeResolutionChallenge: 'completeResolutionChallenge', inspectTarget: 'inspectTarget' },
    requirements: {
      developmentOnly: true,
      loopbackService: true,
      exactOrigin: true,
      activeProject: true,
      minimumConsumerProtocol: 1,
    },
    attributes: {
      semanticId: 'data-feedback-id',
      applicationAnchor: 'data-feedback-anchor',
      private: 'data-feedback-private',
      redact: 'data-feedback-redact',
    },
    limits: { attachmentBytes: 5_242_880, resolutionCandidates: 200, resolutionScanElements: 2_000 },
  });
  assert.equal(first.contract.sdk.byteLength, first.sdkBytes.length);
  assert.equal(first.contract.sdk.sha256, createHash('sha256').update(first.sdkBytes).digest('hex'));
  assert.equal(first.contract.sdk.byteLength, 68832);
  assert.equal(first.contract.sdk.sha256, 'd37bc5aa9eec44173d3e00ac8b5b4bc3dcbf47dee1c661b5d4ffc173f0a4fc29');
  assert.match(first.contract.sdk.sha256, /^[a-f0-9]{64}$/);
  const documentation = await fs.readFile(new URL('../docs/DEVELOPMENT_INTEGRATION_CONTRACT_V1.md', import.meta.url), 'utf8');
  const documentedContract = JSON.parse(documentation.match(/```json\s*([\s\S]*?)```/)[1]);
  assert.deepEqual(documentedContract, first.contract, 'documented immutable contract must describe the exact served SDK bytes');
});

test('versioned routes return exact no-store bytes and the compatibility route stays byte-identical', async () => {
  const expected = await loadDevelopmentIntegration();
  const contractResponses = await Promise.all([
    fetch(serviceUrl + DEVELOPMENT_INTEGRATION_JSON_ROUTE),
    fetch(serviceUrl + DEVELOPMENT_INTEGRATION_JSON_ROUTE),
  ]);
  const contractBodies = await Promise.all(contractResponses.map(async (response) => Buffer.from(await response.arrayBuffer())));
  assert.deepEqual(contractBodies[0], expected.contractBytes);
  assert.deepEqual(contractBodies[1], expected.contractBytes);

  for (const response of contractResponses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }

  const sdkResponse = await fetch(serviceUrl + DEVELOPMENT_INTEGRATION_SDK_ROUTE);
  const compatibilityResponse = await fetch(serviceUrl + '/feedback-sdk.js');
  const sdkBytes = Buffer.from(await sdkResponse.arrayBuffer());
  const compatibilityBytes = Buffer.from(await compatibilityResponse.arrayBuffer());
  assert.deepEqual(sdkBytes, expected.sdkBytes);
  assert.deepEqual(compatibilityBytes, expected.sdkBytes);
  assert.equal(sdkResponse.headers.get('cache-control'), 'no-store');
  assert.equal(sdkResponse.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(sdkResponse.headers.get('x-content-type-options'), 'nosniff');
});

test('served SDK exposes immutable contract metadata without runtime or project data', async () => {
  const integration = await loadDevelopmentIntegration();
  const source = integration.sdkBytes.toString('utf8');
  const privateSentinels = [
    root,
    process.env.USERNAME || 'never-a-user-name',
    'project_0123456789abcdef0123456789abcdef',
    'synthetic-secret-token',
    'http://127.0.0.1:1420',
  ];
  for (const sentinel of privateSentinels) assert.equal(source.includes(sentinel), false);

  const context = vm.createContext({ window: {} });
  vm.runInContext(source.replace('export function installFeedbackLayer', 'function installFeedbackLayer'), context, {
    filename: 'sample@example.invalid',
  });
  assert.equal(context.window.FeedbackLayer.contract.protocol, DEVELOPMENT_INTEGRATION_PROTOCOL);
  assert.equal(typeof context.window.FeedbackLayer.install, 'function');
  assert.equal(typeof context.window.FeedbackLayer.completeResolutionChallenge, 'function');
  assert.equal(typeof context.window.FeedbackLayer.inspectTarget, 'function');
  assert.equal(context.window.FeedbackLayer.inspectTarget(null).reasons[0], 'development-opt-in-required');
  assert.equal(Object.isFrozen(context.window.FeedbackLayer), true);
  assert.equal(Object.isFrozen(context.window.FeedbackLayer.contract), true);
  assert.equal(Object.isFrozen(context.window.FeedbackLayer.contract.requirements), true);
  assert.throws(
    () => vm.runInContext("'use strict'; window.FeedbackLayer.contract.protocol = 'changed'", context),
    /read only|Cannot assign/i,
  );
});

test('unsupported protocol versions and non-loopback Host requests fail explicitly', async () => {
  const unrelated = await fetch(serviceUrl + '/integration/unrelated.json');
  assert.equal(unrelated.status, 404);
  assert.deepEqual(await unrelated.json(), { error: 'Not found.' });

  const unsupported = await fetch(serviceUrl + '/integration/feedback-layer.development@2.json');
  assert.equal(unsupported.status, 404);
  assert.deepEqual(await unsupported.json(), {
    error: 'Feedback Layer development integration version is unsupported.',
    code: 'UNSUPPORTED_INTEGRATION_VERSION',
  });

  assert.doesNotThrow(() => assertLoopbackRequest({
    headers: { host: new URL(serviceUrl).host },
    socket: { remoteAddress: '127.0.0.1' },
  }));
  assert.throws(() => assertLoopbackRequest({
    headers: { host: new URL(serviceUrl).host },
    socket: { remoteAddress: '192.0.2.10' },
  }), /loopback sockets/);

  const url = new URL(serviceUrl);
  const rejected = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: DEVELOPMENT_INTEGRATION_JSON_ROUTE,
      headers: { Host: 'not-loopback.example' },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.code, 'FORBIDDEN');
});
