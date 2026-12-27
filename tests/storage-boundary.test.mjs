import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ProjectStore } from '../src/server/project-store.mjs';
import { writeProjectIdentity } from '../src/server/project-identity.mjs';
import { Registry } from '../src/server/registry.mjs';

let root;

before(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-storage-boundary-'));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function snapshot(paths) {
  const result = new Map();
  for (const target of paths) {
    result.set(target, await fs.readFile(target).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error)));
  }
  return result;
}

async function assertSnapshot(expected) {
  for (const [target, bytes] of expected) {
    const actual = await fs.readFile(target).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (bytes === null) assert.equal(actual, null, `${target} appeared`);
    else assert.deepEqual(actual, bytes, `${target} changed`);
  }
}

function managedDatabasePaths(dbPath) {
  return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
}

async function validRegistry(name) {
  const dataDir = path.join(root, name);
  const registry = await new Registry(dataDir).init();
  registry.close();
  return { dataDir, dbPath: path.join(dataDir, 'registry.sqlite') };
}

async function validProject(name) {
  const projectRoot = path.join(root, `${name}-project`);
  await fs.mkdir(projectRoot);
  const registry = await new Registry(path.join(root, `${name}-registry`)).init();
  const project = await registry.registerProject({ name, key: name, rootPath: projectRoot, allowedOrigins: [] });
  registry.close();
  return { project, projectRoot, dbPath: project.storePath };
}

test('registry schema preflight rejects missing, duplicate, incomplete, unknown, and corrupt storage without mutation', async () => {
  const cases = [
    ['missing-meta', (db) => db.exec('DROP TABLE schema_meta;')],
    ['duplicate-meta', (db) => db.exec("DROP TABLE schema_meta; CREATE TABLE schema_meta(key TEXT, value TEXT); INSERT INTO schema_meta VALUES('schema_version','1'),('schema_version','1');")],
    ['incomplete', (db) => db.exec('DROP INDEX idx_projects_active_name;')],
    ['unknown', (db) => db.exec('DROP TABLE projects; DROP TABLE schema_meta; CREATE TABLE mystery(value TEXT); INSERT INTO mystery VALUES(\'sentinel\');')],
  ];
  for (const [name, mutate] of cases) {
    const { dataDir, dbPath } = await validRegistry(`registry-${name}`);
    const db = new DatabaseSync(dbPath);
    mutate(db);
    db.close();
    const paths = managedDatabasePaths(dbPath);
    const before = await snapshot(paths);
    const registry = new Registry(dataDir);
    await assert.rejects(() => registry.init(), /schema|table|index|metadata/i);
    assert.equal(registry.db, null);
    await assertSnapshot(before);
    const reopened = new DatabaseSync(dbPath, { readOnly: true });
    reopened.close();
  }

  const { dataDir, dbPath } = await validRegistry('registry-corrupt');
  const bytes = await fs.readFile(dbPath);
  await fs.writeFile(dbPath, bytes.subarray(0, Math.max(64, Math.floor(bytes.length / 3))));
  const before = await snapshot(managedDatabasePaths(dbPath));
  await assert.rejects(() => new Registry(dataDir).init(), /integrity inspection failed/i);
  await assertSnapshot(before);
});

test('registry rejects hard-linked managed database files before SQLite opens them', async () => {
  const { dataDir, dbPath } = await validRegistry('registry-hardlink');
  const secondLink = path.join(dataDir, 'registry-copy.sqlite');
  await fs.link(dbPath, secondLink);
  const before = await snapshot(managedDatabasePaths(dbPath));
  await assert.rejects(() => new Registry(dataDir).init(), /one regular/);
  await assertSnapshot(before);
  await fs.unlink(secondLink);
});

test('first registry initialization rolls back its database and data directory after injected failures', async () => {
  for (const stage of ['registry_data_directory_ready', 'registry_database_opened', 'registry_schema_ready']) {
    const dataDir = path.join(root, `registry-init-${stage}`);
    const registry = new Registry(dataDir, { faultInjector(current) { if (current === stage) throw new Error(`fault:${stage}`); } });
    await assert.rejects(() => registry.init(), new RegExp(`fault:${stage}`));
    assert.equal(registry.db, null);
    await assert.rejects(() => fs.access(path.join(dataDir, 'registry.sqlite')));
    await assert.rejects(() => fs.access(dataDir));
  }
});

test('project schema preflight rejects every unsupported existing shape without bytes, sidecars, or handles changing', async () => {
  const cases = [
    ['newer', (db) => db.prepare("UPDATE schema_meta SET value='3' WHERE key='schema_version'").run()],
    ['malformed', (db) => db.prepare("UPDATE schema_meta SET value='one' WHERE key='schema_version'").run()],
    ['negative', (db) => db.prepare("UPDATE schema_meta SET value='-1' WHERE key='schema_version'").run()],
    ['zero', (db) => db.prepare("UPDATE schema_meta SET value='0' WHERE key='schema_version'").run()],
    ['missing-meta', (db) => db.exec('DROP TABLE schema_meta;')],
    ['duplicate-meta', (db) => db.exec("DROP TABLE schema_meta; CREATE TABLE schema_meta(key TEXT, value TEXT); INSERT INTO schema_meta VALUES('schema_version','1'),('schema_version','1');")],
    ['incomplete', (db) => db.exec('DROP INDEX idx_events_created;')],
    ['unknown', (db) => db.exec("DROP TABLE schema_meta; CREATE TABLE mystery(value TEXT); INSERT INTO mystery VALUES('sentinel');")],
  ];
  for (const [name, mutate] of cases) {
    const { project, dbPath, projectRoot } = await validProject(`store-${name}`);
    const db = new DatabaseSync(dbPath);
    mutate(db);
    db.close();
    const paths = managedDatabasePaths(dbPath);
    const before = await snapshot(paths);
    const marker = path.join(projectRoot, '.feedback', 'should-not-exist');
    const candidate = new ProjectStore(project);
    await assert.rejects(() => candidate.init(), /schema|table|index|metadata|unsupported/i);
    assert.equal(candidate.db, null);
    await assertSnapshot(before);
    await assert.rejects(() => fs.access(marker));
    const reopened = new DatabaseSync(dbPath, { readOnly: true });
    reopened.close();
  }
});

test('project identity, hard-link, redirected-root, and missing-root boundaries fail before layout repair', async () => {
  const { project, projectRoot, dbPath } = await validProject('path-boundary');
  const identityPath = path.join(projectRoot, '.feedback', 'project.json');
  const identityLink = path.join(projectRoot, '.feedback', 'identity-copy.json');
  await fs.link(identityPath, identityLink);
  const before = await snapshot([...managedDatabasePaths(dbPath), identityPath]);
  await assert.rejects(() => new ProjectStore(project).init(), /one regular/);
  await assertSnapshot(before);
  await fs.unlink(identityLink);

  const malformed = JSON.parse(await fs.readFile(identityPath, 'utf8'));
  malformed.projectKey = 'another-key';
  await fs.writeFile(identityPath, `${JSON.stringify(malformed)}\n`);
  const mismatchedBefore = await snapshot([...managedDatabasePaths(dbPath), identityPath]);
  await assert.rejects(() => new ProjectStore(project).init(), /does not match/);
  await assertSnapshot(mismatchedBefore);

  const missingRoot = { ...project, rootPath: path.join(root, 'deleted-project'), storePath: path.join(root, 'deleted-project', '.feedback', 'feedback.sqlite') };
  await assert.rejects(() => new ProjectStore(missingRoot).init(), /root is missing/);
  await assert.rejects(() => fs.access(missingRoot.rootPath));
});

test('atomic identity publication never overwrites an existing identity', async () => {
  const { project, projectRoot } = await validProject('identity-no-overwrite');
  const identityPath = path.join(projectRoot, '.feedback', 'project.json');
  const before = await fs.readFile(identityPath);
  await assert.rejects(() => writeProjectIdentity(identityPath, {
    version: 1,
    projectId: project.id,
    projectKey: project.key,
    name: 'Replacement must not win',
    createdAt: project.createdAt,
  }), (error) => error.code === 'EEXIST');
  assert.deepEqual(await fs.readFile(identityPath), before);
  const entries = await fs.readdir(path.dirname(identityPath));
  assert.equal(entries.some((entry) => entry.startsWith('.project-') && entry.endsWith('.tmp')), false);
});

test('every managed project directory, database, and sidecar rejects junction or hard-link redirection', async () => {
  for (const directoryName of ['attachments', 'backups', 'exports']) {
    const { project, projectRoot, dbPath } = await validProject(`redirect-${directoryName}`);
    const managed = path.join(projectRoot, '.feedback', directoryName);
    const outside = path.join(root, `outside-${directoryName}`);
    await fs.mkdir(outside);
    await fs.rmdir(managed);
    await fs.symlink(outside, managed, 'junction');
    const before = await snapshot(managedDatabasePaths(dbPath));
    await assert.rejects(() => new ProjectStore(project).init(), /non-redirected directory/);
    await assertSnapshot(before);
  }

  const hardlinked = await validProject('project-db-hardlink');
  const databaseLink = path.join(hardlinked.projectRoot, '.feedback', 'feedback-copy.sqlite');
  await fs.link(hardlinked.dbPath, databaseLink);
  const databaseBefore = await snapshot(managedDatabasePaths(hardlinked.dbPath));
  await assert.rejects(() => new ProjectStore(hardlinked.project).init(), /one regular/);
  await assertSnapshot(databaseBefore);
  await fs.unlink(databaseLink);

  const redirectedSidecar = await validProject('project-sidecar-hardlink');
  const journal = `${redirectedSidecar.dbPath}-journal`;
  const journalLink = path.join(redirectedSidecar.projectRoot, '.feedback', 'journal-copy');
  await fs.writeFile(journal, 'synthetic sidecar');
  await fs.link(journal, journalLink);
  const sidecarBefore = await snapshot(managedDatabasePaths(redirectedSidecar.dbPath));
  await assert.rejects(() => new ProjectStore(redirectedSidecar.project).init(), /one regular/);
  await assertSnapshot(sidecarBefore);
  await fs.unlink(journalLink);
});

test('a registered project root replaced by a junction is rejected and never recreated', async () => {
  const { project, projectRoot, dbPath } = await validProject('root-replacement');
  const movedRoot = path.join(root, 'root-replacement-moved');
  await fs.rename(projectRoot, movedRoot);
  await fs.symlink(movedRoot, projectRoot, 'junction');
  const before = await snapshot(managedDatabasePaths(path.join(movedRoot, '.feedback', 'feedback.sqlite')));
  await assert.rejects(() => new ProjectStore(project).init(), /non-redirected directory/);
  await assertSnapshot(before);
  assert.equal((await fs.lstat(projectRoot)).isSymbolicLink(), true);
  assert.equal(dbPath.endsWith(path.join('.feedback', 'feedback.sqlite')), true);
});

test('registration compensates every injected partial failure and supports clean retry', async () => {
  for (const stage of ['after_registry_insert', 'after_identity_create', 'project_store_initialized', 'after_store_init']) {
    const projectRoot = path.join(root, `rollback-${stage}`);
    await fs.mkdir(projectRoot);
    let fail = true;
    const registry = await new Registry(path.join(root, `rollback-registry-${stage}`), {
      faultInjector(current) {
        if (fail && current === stage) throw new Error(`fault:${stage}`);
      },
    }).init();
    await assert.rejects(
      () => registry.registerProject({ name: `Rollback ${stage}`, key: `rollback-${stage.replaceAll('_', '-')}`, rootPath: projectRoot, allowedOrigins: [] }),
      new RegExp(`fault:${stage}`),
    );
    assert.equal(registry.listProjects({ includeInactive: true }).length, 0);
    assert.equal(await fs.stat(projectRoot).then((stat) => stat.isDirectory()), true);
    await assert.rejects(() => fs.access(path.join(projectRoot, '.feedback', 'project.json')));
    fail = false;
    const project = await registry.registerProject({ name: `Rollback ${stage}`, key: `rollback-${stage.replaceAll('_', '-')}`, rootPath: projectRoot, allowedOrigins: [] });
    assert.equal(registry.getProject(project.id).id, project.id);
    assert.equal((await ProjectStore.inspect(project)).ok, true);
    registry.close();
  }
});

test('known-root recovery restores an originally absent feedback layout after every injected failure', async () => {
  const projectRoot = path.join(root, 'known-root-absent-feedback');
  const ownerFile = path.join(projectRoot, 'OWNER.txt');
  const ownerBytes = Buffer.from('owner-created project sentinel\0', 'utf8');
  await fs.mkdir(projectRoot);
  await fs.writeFile(ownerFile, ownerBytes);
  let failStage = null;
  const registry = await new Registry(path.join(root, 'known-root-absent-registry'), {
    faultInjector(stage) {
      if (stage === failStage) throw new Error(`fault:${stage}`);
    },
  }).init();
  const project = await registry.registerProject({ name: 'Known root', key: 'known-root-absent', rootPath: projectRoot, allowedOrigins: [] });
  const feedbackDir = path.join(projectRoot, '.feedback');

  for (const stage of ['identity_before_publish', 'project_store_before_schema', 'project_store_initialized']) {
    await fs.rm(feedbackDir, { recursive: true, force: true });
    const before = registry.getProject(project.id);
    failStage = stage;
    await assert.rejects(
      () => registry.registerProject({ name: `Failed ${stage}`, rootPath: projectRoot, allowedOrigins: ['http://127.0.0.1:4111'] }),
      new RegExp(`fault:${stage}`),
    );
    failStage = null;

    assert.deepEqual(registry.getProject(project.id), before, `${stage} changed the registry row`);
    assert.deepEqual(await fs.readFile(ownerFile), ownerBytes, `${stage} changed an owner file`);
    await assert.rejects(() => fs.access(feedbackDir), undefined, `${stage} left .feedback behind`);
    assert.deepEqual((await fs.readdir(projectRoot)).toSorted(), ['OWNER.txt']);

    const movedRoot = `${projectRoot}-handle-check`;
    await fs.rename(projectRoot, movedRoot);
    await fs.rename(movedRoot, projectRoot);

    const recovered = await registry.registerProject({ name: `Recovered ${stage}`, rootPath: projectRoot, allowedOrigins: ['http://127.0.0.1:4111'] });
    assert.equal(recovered.id, project.id);
    assert.equal(recovered.key, project.key);
    assert.equal(recovered.name, `Recovered ${stage}`);
    assert.equal((await ProjectStore.inspect(recovered)).ok, true);
  }
  registry.close();
});

test('known-root recovery preserves an existing feedback directory and unrelated owner content on failure', async () => {
  const projectRoot = path.join(root, 'known-root-existing-feedback');
  await fs.mkdir(projectRoot);
  let fail = false;
  const registry = await new Registry(path.join(root, 'known-root-existing-registry'), {
    faultInjector(stage) {
      if (fail && stage === 'project_store_initialized') throw new Error(`fault:${stage}`);
    },
  }).init();
  const project = await registry.registerProject({ name: 'Existing feedback', key: 'known-root-existing', rootPath: projectRoot, allowedOrigins: [] });
  const feedbackDir = path.join(projectRoot, '.feedback');
  await fs.rm(feedbackDir, { recursive: true, force: true });
  await fs.mkdir(feedbackDir);
  const ownerFile = path.join(feedbackDir, 'owner-synthetic.bin');
  const ownerBytes = Buffer.from('unrelated owner bytes\0', 'utf8');
  await fs.writeFile(ownerFile, ownerBytes);
  const before = registry.getProject(project.id);

  fail = true;
  await assert.rejects(
    () => registry.registerProject({ name: 'Must not persist', rootPath: projectRoot, allowedOrigins: ['http://localhost:4222'] }),
    /fault:project_store_initialized/,
  );
  fail = false;
  assert.deepEqual(registry.getProject(project.id), before);
  assert.deepEqual(await fs.readFile(ownerFile), ownerBytes);
  assert.deepEqual((await fs.readdir(feedbackDir)).toSorted(), ['owner-synthetic.bin']);

  const movedFeedback = `${feedbackDir}-handle-check`;
  await fs.rename(feedbackDir, movedFeedback);
  await fs.rename(movedFeedback, feedbackDir);

  const recovered = await registry.registerProject({ name: 'Recovered existing feedback', rootPath: projectRoot, allowedOrigins: [] });
  assert.equal((await ProjectStore.inspect(recovered)).ok, true);
  assert.deepEqual(await fs.readFile(ownerFile), ownerBytes);
  registry.close();
});

test('registry rebuild adopts durable identity and conflicts on duplicate identity at another root', async () => {
  const projectRoot = path.join(root, 'adoption-project');
  await fs.mkdir(projectRoot);
  const firstDir = path.join(root, 'adoption-registry-one');
  const first = await new Registry(firstDir).init();
  const project = await first.registerProject({ name: 'Original display name', key: 'durable-key', rootPath: projectRoot, allowedOrigins: [] });
  first.close();
  await fs.rm(firstDir, { recursive: true, force: true });

  const rebuilt = await new Registry(path.join(root, 'adoption-registry-two')).init();
  const adopted = await rebuilt.registerProject({ name: 'Renamed display name', rootPath: projectRoot, allowedOrigins: [] });
  assert.equal(adopted.id, project.id);
  assert.equal(adopted.key, project.key);
  assert.equal(adopted.name, 'Renamed display name');

  const duplicateRoot = path.join(root, 'duplicate-identity-project');
  await fs.mkdir(path.join(duplicateRoot, '.feedback'), { recursive: true });
  await fs.copyFile(path.join(projectRoot, '.feedback', 'project.json'), path.join(duplicateRoot, '.feedback', 'project.json'));
  await assert.rejects(
    () => rebuilt.registerProject({ name: 'Duplicate identity', rootPath: duplicateRoot, allowedOrigins: [] }),
    /already registered elsewhere/,
  );
  rebuilt.close();
});

test('known-root identity recovery is safe while malformed, oversized, dangerous, and conflicting administration input fails closed', async () => {
  const projectRoot = path.join(root, 'identity-recovery-project');
  await fs.mkdir(projectRoot);
  const dataDir = path.join(root, 'identity-recovery-registry');
  let registry = await new Registry(dataDir).init();
  const project = await registry.registerProject({ name: 'Identity recovery', key: 'identity-recovery', rootPath: projectRoot, allowedOrigins: [] });
  const identityPath = path.join(projectRoot, '.feedback', 'project.json');
  await fs.unlink(identityPath);
  const recovered = await registry.registerProject({ name: 'Identity renamed', rootPath: projectRoot, allowedOrigins: [] });
  const identity = JSON.parse(await fs.readFile(identityPath, 'utf8'));
  assert.equal(recovered.id, project.id);
  assert.equal(identity.projectId, project.id);
  assert.equal(identity.projectKey, project.key);
  assert.equal(recovered.name, 'Identity renamed');
  assert.throws(() => registry.updateProject(project.id, { active: 'false' }), /JSON boolean/);

  const otherRoot = path.join(root, 'duplicate-key-project');
  await fs.mkdir(otherRoot);
  await assert.rejects(
    () => registry.registerProject({ name: 'Duplicate key', key: project.key, rootPath: otherRoot, allowedOrigins: [] }),
    /already registered elsewhere/,
  );
  registry.close();

  const validIdentity = await fs.readFile(identityPath);
  for (const [label, bytes] of [
    ['malformed', Buffer.from('{')],
    ['oversized', Buffer.alloc(16 * 1024 + 1, 0x61)],
    ['invalid-utf8', Buffer.from([0xc3, 0x28])],
    ['dangerous', Buffer.from('{"version":1,"projectId":"project_00000000000000000000000000000000","projectKey":"safe","name":"Safe","createdAt":"2026-01-01T00:00:00.000Z","constructor":"blocked"}')],
  ]) {
    await fs.writeFile(identityPath, bytes);
    const before = await snapshot([...managedDatabasePaths(project.storePath), identityPath]);
    await assert.rejects(() => new ProjectStore(project).init(), /identity/i, label);
    await assertSnapshot(before);
  }
  await fs.writeFile(identityPath, validIdentity);
  registry = await new Registry(dataDir).init();
  assert.equal(registry.getProject(project.id).id, project.id);
  registry.close();
});

test('standalone doctor is read-only, skips inactive stores, reports active failures independently, and closes handles', async () => {
  const projectRoot = path.join(root, 'doctor-project');
  await fs.mkdir(projectRoot);
  const dataDir = path.join(root, 'doctor-registry');
  const registry = await new Registry(dataDir).init();
  const project = await registry.registerProject({ name: 'Doctor project', key: 'doctor-project', rootPath: projectRoot, allowedOrigins: [] });
  registry.updateProject(project.id, { active: false });
  registry.close();
  const db = new DatabaseSync(project.storePath);
  db.exec('DROP INDEX idx_events_created;');
  db.close();
  const before = await snapshot(managedDatabasePaths(project.storePath));
  const doctorScript = path.resolve(import.meta.dirname, '..', 'scripts', 'doctor.mjs');
  const inactive = spawnSync(process.execPath, [doctorScript, `--data-dir=${dataDir}`], { encoding: 'utf8' });
  assert.equal(inactive.status, 0, inactive.stderr);
  assert.equal(JSON.parse(inactive.stdout).projects[0].storageState, 'inactive');
  await assertSnapshot(before);

  const reactivateRegistry = await new Registry(dataDir).init();
  reactivateRegistry.updateProject(project.id, { active: true });
  reactivateRegistry.close();
  const activeBefore = await snapshot(managedDatabasePaths(project.storePath));
  const active = spawnSync(process.execPath, [doctorScript, `--data-dir=${dataDir}`], { encoding: 'utf8' });
  assert.notEqual(active.status, 0);
  const report = JSON.parse(active.stdout);
  assert.equal(report.registry.ok, true);
  assert.equal(report.projects[0].storageState, 'invalid_storage');
  assert.doesNotMatch(active.stdout, /DROP INDEX|sqlite_/i);
  await assertSnapshot(activeBefore);
  const reopened = new DatabaseSync(project.storePath, { readOnly: true });
  reopened.close();
});
