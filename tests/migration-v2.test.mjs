import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ProjectStore } from '../src/server/project-store.mjs';
import { Registry } from '../src/server/registry.mjs';
import { databaseSidecarPaths } from '../src/server/storage-boundary.mjs';
import { sha256 } from '../src/server/utils.mjs';

async function downgradedProject(label) {
  const root = await fs.mkdtemp(path.join(tmpdir(), `feedback-layer-migration-${label}-`));
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  const registry = await new Registry(path.join(root, 'registry')).init();
  const project = await registry.registerProject({ name: label, key: label, rootPath: projectRoot, allowedOrigins: ['http://127.0.0.1:5173'] });
  const originalStore = await new ProjectStore(project).init();
  const annotation = originalStore.createAnnotation({
    title: 'Preserved migration evidence', observation: 'Schema migration must retain this exact annotation.',
    route: '/migration', anchor: { anchorType: 'element', stableId: 'migration.target', route: '/migration' },
  });
  originalStore.close();
  const db = new DatabaseSync(project.storePath);
  db.exec(`
    PRAGMA journal_mode = DELETE;
    DROP TABLE attachment_controls;
    DROP TABLE verification_history;
    DROP TABLE operation_receipts;
    DROP TABLE annotation_relations;
    DROP TABLE resolution_attempts;
    DROP TABLE anchor_history;
    ALTER TABLE anchors DROP COLUMN attribute_fingerprint;
    ALTER TABLE anchors DROP COLUMN text_fingerprint;
    ALTER TABLE anchors DROP COLUMN application_anchor;
    UPDATE schema_meta SET value = '1' WHERE key = 'schema_version';
  `);
  db.close();
  registry.close();
  return { root, project, annotationId: annotation.id };
}

async function byteSnapshot(dbPath) {
  const result = {};
  for (const filePath of [dbPath, ...databaseSidecarPaths(dbPath)]) {
    try {
      const bytes = await fs.readFile(filePath);
      result[path.basename(filePath)] = { byteLength: bytes.length, sha256: sha256(bytes) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return result;
}

test('schema 1 migrates to exact schema 2 with a verified project-owned backup and no evidence loss', async () => {
  const fixture = await downgradedProject('success');
  try {
    const before = await byteSnapshot(fixture.project.storePath);
    const store = await new ProjectStore(fixture.project).init();
    assert.equal(store.integrity().schemaVersion, 2);
    assert.equal(store.getAnnotation(fixture.annotationId).observation, 'Schema migration must retain this exact annotation.');
    store.close();
    const backupsRoot = path.join(fixture.project.rootPath, '.feedback', 'backups');
    const backups = await fs.readdir(backupsRoot, { withFileTypes: true });
    assert.equal(backups.filter((entry) => entry.isDirectory()).length, 1);
    const backupDir = path.join(backupsRoot, backups.find((entry) => entry.isDirectory()).name);
    const manifest = JSON.parse(await fs.readFile(path.join(backupDir, 'migration.json'), 'utf8'));
    assert.equal(manifest.fromSchema, 1);
    assert.equal(manifest.toSchema, 2);
    const databaseRecord = manifest.files.find((file) => file.name === 'feedback.sqlite');
    assert.deepEqual(databaseRecord, { name: 'feedback.sqlite', ...before['feedback.sqlite'] });
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test('every migration fault point restores authoritative schema 1 bytes and supports a clean retry', async () => {
  const stages = [
    'migration_before_backup', 'migration_after_backup', 'migration_after_schema_creation',
    'migration_after_data_copy', 'migration_after_version_update', 'migration_after_commit',
    'migration_before_reopen', 'migration_after_reopen',
  ];
  for (const stage of stages) {
    const fixture = await downgradedProject(stage.replaceAll('_', '-'));
    try {
      const before = await byteSnapshot(fixture.project.storePath);
      const candidate = new ProjectStore(fixture.project, { faultInjector(point) { if (point === stage) throw new Error(`fault:${stage}`); } });
      await assert.rejects(() => candidate.init(), new RegExp(`fault:${stage}`));
      assert.equal(candidate.db, null);
      assert.deepEqual(await byteSnapshot(fixture.project.storePath), before);
      const raw = new DatabaseSync(fixture.project.storePath, { readOnly: true });
      assert.equal(raw.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get().value, '1');
      raw.close();
      const retry = await new ProjectStore(fixture.project).init();
      assert.equal(retry.integrity().schemaVersion, 2);
      assert.equal(retry.getAnnotation(fixture.annotationId).title, 'Preserved migration evidence');
      retry.close();
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  }
});
