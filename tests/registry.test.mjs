import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Registry } from '../src/server/registry.mjs';

let root;

before(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-registry-'));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function writeSchemaVersion(name, version) {
  const dataDir = path.join(root, name);
  await fs.mkdir(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'registry.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  db.prepare("INSERT INTO schema_meta(key, value) VALUES('schema_version', ?)").run(version);
  db.close();
  return { dataDir, dbPath };
}

test('empty registry initializes schema version one and supported registries reopen unchanged', async () => {
  const dataDir = path.join(root, 'empty');
  const first = await new Registry(dataDir).init();
  assert.equal(first.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '1');
  first.close();

  const second = await new Registry(dataDir).init();
  assert.equal(second.listProjects().length, 0);
  assert.equal(second.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '1');
  second.close();
});

test('unsupported registry schema versions fail before mutation and release their handles', async () => {
  for (const [name, version, message] of [
    ['newer', '2', /Unsupported registry schema version/],
    ['malformed', 'not-a-version', /malformed/],
    ['negative', '-1', /malformed/],
  ]) {
    const { dataDir, dbPath } = await writeSchemaVersion(name, version);
    const beforeBytes = await fs.readFile(dbPath);
    const registry = new Registry(dataDir);
    await assert.rejects(() => registry.init(), message);
    assert.equal(registry.db, null);
    assert.deepEqual(await fs.readFile(dbPath), beforeBytes);
    const reopened = new DatabaseSync(dbPath);
    assert.equal(reopened.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, version);
    reopened.close();
  }
});
