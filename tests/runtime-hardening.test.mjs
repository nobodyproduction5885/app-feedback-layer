import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { after, before, test } from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FeedbackLayerServer } from '../src/server/app-server.mjs';
import { parseCommandLine } from '../src/server/config.mjs';
import { loopbackOrigin, normalizePort, openBrowser, sendStaticFile, serviceOrigin } from '../src/server/utils.mjs';

let root;

before(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-runtime-hardening-'));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test('runtime URLs, hosts, ports, and explicit data-directory arguments are canonical and bounded', () => {
  assert.equal(loopbackOrigin('127.0.0.1', 3178), 'http://127.0.0.1:3178');
  assert.equal(loopbackOrigin('LOCALHOST', 3178), 'http://localhost:3178');
  assert.equal(loopbackOrigin('::1', 3178), 'http://[::1]:3178');
  assert.equal(serviceOrigin({ headers: { host: '[::1]:3178' } }), 'http://[::1]:3178');
  assert.equal(normalizePort('3178'), 3178);
  assert.throws(() => normalizePort('3178oops'), /integer/);
  assert.throws(() => normalizePort(Number.NaN), /integer/);
  assert.throws(() => normalizePort(65_536), /valid TCP range/);
  assert.throws(() => parseCommandLine(['--data-dir='], { environment: {}, demoDefaultDir: root }), /nonempty/);
  assert.throws(() => parseCommandLine(['--port=abc'], { environment: {}, demoDefaultDir: root }), /integer/);
  const parsed = parseCommandLine(['--demo', '--port=0', `--data-dir=${root}`], { environment: {}, demoDefaultDir: root });
  assert.equal(parsed.demoMode, true);
  assert.equal(parsed.port, 0);
  assert.equal(parsed.dataDir, path.resolve(root));
});

test('an unavailable browser opener rejects cleanly without an unhandled child error', async () => {
  const child = new EventEmitter();
  child.unref = () => {};
  const pending = openBrowser('http://127.0.0.1:3178/', {
    platformName: 'linux',
    spawnImpl() {
      queueMicrotask(() => child.emit('error', new Error('synthetic opener missing')));
      return child;
    },
  });
  await assert.rejects(pending, /synthetic opener missing/);
});

test('static assets are no-store and hard-linked source files are rejected', async () => {
  const publicRoot = path.join(root, 'public');
  await fs.mkdir(publicRoot);
  const safePath = path.join(publicRoot, 'safe.js');
  await fs.writeFile(safePath, 'export const safe = true;\n');
  const response = {
    status: null, headers: null, body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = Buffer.from(body); },
  };
  await sendStaticFile(response, publicRoot, '/safe.js');
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');

  const outside = path.join(root, 'outside.js');
  await fs.link(safePath, outside);
  const rejected = { ...response, status: null, headers: null, body: null };
  await sendStaticFile(rejected, publicRoot, '/safe.js');
  assert.equal(rejected.status, 404);
  assert.doesNotMatch(rejected.body.toString('utf8'), /safe = true/);
});

test('unexpected request failures log internal evidence and return one stable redacted 500', async () => {
  const sentinel = `C:\\private\\${Date.now()}\\token-secret`;
  const logged = [];
  const server = await new FeedbackLayerServer({
    dataDir: path.join(root, 'redacted-500'),
    port: 0,
    logger: { log() {}, error(...values) { logged.push(values); } },
    requestFault({ pathname }) { if (pathname === '/api/health') throw new Error(sentinel); },
  }).init();
  const started = await server.start();
  try {
    const response = await fetch(`${started.url}api/health`);
    const payload = await response.json();
    assert.equal(response.status, 500);
    assert.deepEqual(payload, { error: 'Unexpected server error.', code: 'INTERNAL_ERROR' });
    assert.doesNotMatch(JSON.stringify(payload), /private|token-secret/i);
    assert.match(String(logged[0]?.[1]?.message), /token-secret/);
  } finally {
    await server.close();
  }
});

test('listen and post-listen setup failures release the server, stores, and registry', async () => {
  const first = await new FeedbackLayerServer({ dataDir: path.join(root, 'listen-first'), port: 0, logger: { log() {}, error() {} } }).init();
  const started = await first.start();
  const second = await new FeedbackLayerServer({ dataDir: path.join(root, 'listen-second'), port: started.port, logger: { log() {}, error() {} } }).init();
  await assert.rejects(() => second.start());
  assert.equal(second.server, null);
  assert.equal(second.registry.db, null);
  assert.equal(second.stores.size, 0);
  await first.close();

  const demo = await new FeedbackLayerServer({ dataDir: path.join(root, 'post-listen-demo'), port: 0, demoMode: true, logger: { log() {}, error() {} } }).init();
  demo.registry.updateProject = () => { throw new Error('synthetic post-listen failure'); };
  await assert.rejects(() => demo.start(), /post-listen failure/);
  assert.equal(demo.server, null);
  assert.equal(demo.registry.db, null);
  assert.equal(demo.stores.size, 0);
});

test('demo routes and auto-managed origins exist only in demo mode and do not accumulate across starts', async () => {
  const normal = await new FeedbackLayerServer({ dataDir: path.join(root, 'normal-no-demo'), port: 0, logger: { log() {}, error() {} } }).init();
  const normalStart = await normal.start();
  const normalDemo = await fetch(`${normalStart.url}demo`);
  assert.equal(normalDemo.status, 404);
  await normal.close();

  const dataDir = path.join(root, 'demo-origin-policy');
  const first = await new FeedbackLayerServer({ dataDir, port: 0, demoMode: true, logger: { log() {}, error() {} } }).init();
  await first.start();
  await first.close();
  const second = await new FeedbackLayerServer({ dataDir, port: 0, demoMode: true, logger: { log() {}, error() {} } }).init();
  const secondStart = await second.start();
  const project = second.registry.getProject('feedback-layer-demo');
  assert.ok(project.allowedOrigins.length >= 2 && project.allowedOrigins.length <= 3);
  assert.ok(project.allowedOrigins.every((origin) => origin.endsWith(`:${secondStart.port}`)));
  assert.ok(project.allowedOrigins.includes(`http://127.0.0.1:${secondStart.port}`));
  assert.ok(project.allowedOrigins.includes(`http://localhost:${secondStart.port}`));
  await second.close();
});
