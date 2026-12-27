import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cleanDemo } from '../scripts/clean-demo.mjs';
import { assertRepositoryHygiene } from '../scripts/repository-hygiene.mjs';

let root;
const repositoryRoot = path.resolve(import.meta.dirname, '..');

before(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-hygiene-'));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test('hygiene fails before manifest generation or checking can read or bless private runtime artifacts', async () => {
  const fixture = path.join(root, 'manifest-private');
  await fs.mkdir(path.join(fixture, '.runtime', 'demo'), { recursive: true });
  await fs.writeFile(path.join(fixture, 'safe.txt'), 'safe source\n');
  const privatePath = path.join(fixture, '.runtime', 'demo', 'private-token.sqlite');
  await fs.writeFile(privatePath, 'must never be hashed');
  const manifestPath = path.join(fixture, 'SOURCE_MANIFEST.sha256');
  await fs.writeFile(manifestPath, 'sentinel manifest\n');

  await assert.rejects(() => assertRepositoryHygiene(fixture), /prohibited private or generated directory/);
  const generate = spawnSync(process.execPath, [
    path.join(repositoryRoot, 'scripts', 'source-manifest.mjs'), `--root=${fixture}`,
  ], { encoding: 'utf8' });
  assert.notEqual(generate.status, 0);
  assert.equal(await fs.readFile(manifestPath, 'utf8'), 'sentinel manifest\n');
  assert.doesNotMatch(`${generate.stdout}${generate.stderr}`, /private-token\.sqlite/);

  const check = spawnSync(process.execPath, [
    path.join(repositoryRoot, 'scripts', 'check-source-manifest.mjs'), `--root=${fixture}`,
  ], { encoding: 'utf8' });
  assert.notEqual(check.status, 0);
  assert.doesNotMatch(`${check.stdout}${check.stderr}`, /private-token\.sqlite/);
  const checkSource = await fs.readFile(path.join(repositoryRoot, 'scripts', 'check-source-manifest.mjs'), 'utf8');
  assert.ok(checkSource.indexOf('assertRepositoryHygiene(root)') < checkSource.indexOf('fs.readFile(manifestPath'), 'checking must run hygiene before reading the manifest');
});

test('demo cleanup removes ordinary known data and its empty runtime parent', async () => {
  const fixture = path.join(root, 'cleanup-ordinary');
  await fs.mkdir(path.join(fixture, '.runtime', 'demo'), { recursive: true });
  await fs.writeFile(path.join(fixture, '.runtime', 'demo', 'generated.txt'), 'generated');
  await fs.mkdir(path.join(fixture, 'demo-project', '.feedback'), { recursive: true });
  await fs.writeFile(path.join(fixture, 'demo-project', '.feedback', 'synthetic.txt'), 'synthetic');
  const result = await cleanDemo(fixture, { log() {} });
  assert.equal(result.removedRuntimeRoot, true);
  await assert.rejects(() => fs.access(path.join(fixture, '.runtime')));
  await assert.rejects(() => fs.access(path.join(fixture, 'demo-project', '.feedback')));
});

test('demo cleanup preserves unknown runtime siblings byte-for-byte for a failing hygiene gate', async () => {
  const fixture = path.join(root, 'cleanup-unknown-sibling');
  await fs.mkdir(path.join(fixture, '.runtime', 'demo'), { recursive: true });
  await fs.writeFile(path.join(fixture, '.runtime', 'demo', 'generated.txt'), 'generated');
  const ownerBytes = Buffer.from('preserve\0owner bytes', 'utf8');
  await fs.writeFile(path.join(fixture, '.runtime', 'owner-file.txt'), ownerBytes);
  await fs.mkdir(path.join(fixture, 'demo-project', '.feedback'), { recursive: true });
  await cleanDemo(fixture, { log() {} });
  assert.deepEqual(await fs.readFile(path.join(fixture, '.runtime', 'owner-file.txt')), ownerBytes);
  assert.equal((await fs.stat(path.join(fixture, '.runtime'))).isDirectory(), true);
  await assert.rejects(() => fs.access(path.join(fixture, '.runtime', 'demo')));
  await assert.rejects(() => assertRepositoryHygiene(fixture), /prohibited private or generated directory/);
});

test('demo cleanup rejects a redirected runtime parent without touching external content', async () => {
  const fixture = path.join(root, 'cleanup-redirected-parent');
  const external = path.join(root, 'cleanup-redirected-parent-external');
  await fs.mkdir(fixture, { recursive: true });
  await fs.mkdir(path.join(external, 'demo'), { recursive: true });
  const demoBytes = Buffer.from('external demo sentinel\0', 'utf8');
  const siblingBytes = Buffer.from('external sibling sentinel\0', 'utf8');
  await fs.writeFile(path.join(external, 'demo', 'sentinel.bin'), demoBytes);
  await fs.writeFile(path.join(external, 'sibling.bin'), siblingBytes);
  const runtimeLink = path.join(fixture, '.runtime');
  await fs.symlink(external, runtimeLink, process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(() => cleanDemo(fixture, { log() {} }), /non-redirected|path redirection/);
  assert.equal((await fs.lstat(runtimeLink)).isSymbolicLink(), true);
  assert.deepEqual(await fs.readFile(path.join(external, 'demo', 'sentinel.bin')), demoBytes);
  assert.deepEqual(await fs.readFile(path.join(external, 'sibling.bin')), siblingBytes);
  await fs.unlink(runtimeLink);
});

test('demo cleanup rejects a redirected known target and leaves its external target unchanged', async () => {
  const fixture = path.join(root, 'cleanup-redirected-target');
  const external = path.join(root, 'cleanup-redirected-target-external');
  await fs.mkdir(path.join(fixture, '.runtime'), { recursive: true });
  await fs.mkdir(external, { recursive: true });
  const sentinel = Buffer.from('redirected target sentinel\0', 'utf8');
  await fs.writeFile(path.join(external, 'sentinel.bin'), sentinel);
  const demoLink = path.join(fixture, '.runtime', 'demo');
  await fs.symlink(external, demoLink, process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(() => cleanDemo(fixture, { log() {} }), /non-redirected|path redirection/);
  assert.equal((await fs.lstat(demoLink)).isSymbolicLink(), true);
  assert.deepEqual(await fs.readFile(path.join(external, 'sentinel.bin')), sentinel);
  await fs.unlink(demoLink);
});

test('packaged source traversal rejects redirected entries instead of silently omitting them', async () => {
  const fixture = path.join(root, 'redirected-source');
  const excludedTarget = path.join(fixture, 'node_modules', 'target');
  await fs.mkdir(excludedTarget, { recursive: true });
  await fs.writeFile(path.join(excludedTarget, 'outside.txt'), 'outside');
  await fs.symlink(excludedTarget, path.join(fixture, 'redirected'), 'junction');
  await assert.rejects(() => assertRepositoryHygiene(fixture), /redirected or non-regular/);
});

test('verification invokes hygiene before source-manifest comparison', async () => {
  const source = await fs.readFile(path.join(repositoryRoot, 'scripts', 'verify.mjs'), 'utf8');
  const hygiene = source.indexOf("runNode(['scripts/repository-hygiene.mjs']");
  const walk = source.indexOf('for (const relative of requiredFiles)');
  const manifest = source.indexOf("runNode(['scripts/check-source-manifest.mjs']");
  assert.ok(hygiene > 0 && walk > hygiene && manifest > walk);
});
