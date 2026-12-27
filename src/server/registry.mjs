import { DatabaseSync } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { badRequest, conflict } from './errors.mjs';
import { inspectGitContext } from './git-context.mjs';
import {
  IDENTITY_VERSION,
  assertIdentityMatches,
  readProjectIdentity,
  validateProjectId,
  validateProjectKey,
  writeProjectIdentity,
} from './project-identity.mjs';
import { ProjectStore } from './project-store.mjs';
import {
  assertDatabaseBoundary,
  assertManagedDirectory,
  assertSchemaShape,
  databaseSidecarPaths,
  inspectSqliteReadOnly,
  lstatOrNull,
  removeCreatedArtifacts,
  samePath,
  strictSchemaVersion,
} from './storage-boundary.mjs';
import { jsonText, normalizeExactOrigin, nowIso, parseJson, randomId, resolveExistingDirectory, slugify } from './utils.mjs';

export const REGISTRY_SCHEMA_VERSION = 1;
export const REGISTRY_SCHEMA = Object.freeze({
  tables: {
    projects: [
      'id:TEXT:0:1', 'project_key:TEXT:1:0', 'name:TEXT:1:0', 'root_path:TEXT:1:0',
      'store_path:TEXT:1:0', 'allowed_origins_json:TEXT:1:0', 'active:INTEGER:1:0',
      'created_at:TEXT:1:0', 'updated_at:TEXT:1:0',
    ],
    schema_meta: ['key:TEXT:0:1', 'value:TEXT:1:0'],
  },
  indexes: ['idx_projects_active_name'],
});

function normalizeName(value) {
  if (typeof value !== 'string' || !value.trim()) throw badRequest('Project display name is required.', 'INVALID_PROJECT_NAME');
  const name = value.trim();
  if (name.length > 120) throw badRequest('Project display name exceeds 120 characters.', 'INVALID_PROJECT_NAME');
  return name;
}

function normalizeOrigins(values) {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length > 32) throw badRequest('allowedOrigins must be a bounded array of exact origins.');
  const origins = values.map(normalizeExactOrigin);
  if (origins.some((origin) => !origin)) throw badRequest('allowedOrigins must contain exact credential-free HTTP(S) origins.');
  return [...new Set(origins)];
}

function normalizeActive(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw badRequest('active must be a JSON boolean.', 'INVALID_ACTIVE_STATE');
  return value;
}

function rowToProject(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.project_key,
    name: row.name,
    rootPath: row.root_path,
    storePath: row.store_path,
    allowedOrigins: parseJson(row.allowed_origins_json, []),
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateRegistryRows(db) {
  const rows = db.prepare('SELECT * FROM projects ORDER BY id').all();
  for (const row of rows) {
    validateProjectId(row.id);
    validateProjectKey(row.project_key);
    normalizeName(row.name);
    if (!path.isAbsolute(row.root_path) || !path.isAbsolute(row.store_path)) throw badRequest('Registry contains a non-canonical project path.', 'INVALID_REGISTRY_ROW');
    const expectedStore = path.join(row.root_path, '.feedback', 'feedback.sqlite');
    if (!samePath(row.store_path, expectedStore)) throw badRequest('Registry contains an alternate project database path.', 'INVALID_REGISTRY_ROW');
    const origins = parseJson(row.allowed_origins_json, null);
    if (!origins || JSON.stringify(normalizeOrigins(origins)) !== JSON.stringify(origins)) {
      throw badRequest('Registry contains invalid allowed origins.', 'INVALID_REGISTRY_ROW');
    }
    if (![0, 1].includes(row.active)) throw badRequest('Registry contains an invalid active state.', 'INVALID_REGISTRY_ROW');
    if (typeof row.created_at !== 'string' || typeof row.updated_at !== 'string') throw badRequest('Registry contains invalid timestamps.', 'INVALID_REGISTRY_ROW');
  }
}

function createRegistrySchema(db) {
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL UNIQUE,
      store_path TEXT NOT NULL UNIQUE,
      allowed_origins_json TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_projects_active_name ON projects(active, name);
    INSERT INTO schema_meta(key, value) VALUES('schema_version', '${REGISTRY_SCHEMA_VERSION}');
    COMMIT;
  `);
}

function projectIdentity(project) {
  return {
    version: IDENTITY_VERSION,
    projectId: project.id,
    projectKey: project.key,
    name: project.name,
    createdAt: project.createdAt,
    note: 'Display names may change. Project ID and project key are immutable; annotations remain in feedback.sqlite.',
  };
}

function managedProjectPaths(rootPath) {
  const feedbackDir = path.join(rootPath, '.feedback');
  const storePath = path.join(feedbackDir, 'feedback.sqlite');
  return [
    feedbackDir,
    path.join(feedbackDir, 'project.json'),
    path.join(feedbackDir, 'attachments'),
    path.join(feedbackDir, 'backups'),
    path.join(feedbackDir, 'exports'),
    storePath,
    ...databaseSidecarPaths(storePath),
  ];
}

export class Registry {
  constructor(dataDir, { faultInjector = null } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.dbPath = path.join(this.dataDir, 'registry.sqlite');
    this.db = null;
    this.faultInjector = faultInjector;
  }

  async #fault(stage) {
    await this.faultInjector?.(stage);
  }

  async init() {
    let db = null;
    let createdDataDir = false;
    let newDatabase = false;
    const databasePaths = [this.dbPath, ...databaseSidecarPaths(this.dbPath)];
    const existedBefore = new Set();
    try {
      const dataDirStat = await lstatOrNull(this.dataDir);
      if (dataDirStat) await assertManagedDirectory(this.dataDir, { label: 'Registry data directory' });
      else {
        await fs.mkdir(this.dataDir, { recursive: true });
        createdDataDir = true;
        await assertManagedDirectory(this.dataDir, { label: 'Registry data directory' });
      }
      await this.#fault('registry_data_directory_ready');
      for (const target of databasePaths) if (await lstatOrNull(target)) existedBefore.add(target);
      const boundary = await assertDatabaseBoundary(this.dbPath, this.dataDir, 'Registry database');
      newDatabase = !boundary.database;
      if (boundary.database) {
        await inspectSqliteReadOnly(this.dbPath, {
          label: 'Registry database',
          supportedVersion: REGISTRY_SCHEMA_VERSION,
          schema: REGISTRY_SCHEMA,
          rowValidator: validateRegistryRows,
        });
      }
      db = new DatabaseSync(this.dbPath, { timeout: 5_000 });
      await this.#fault('registry_database_opened');
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      if (!boundary.database) createRegistrySchema(db);
      await this.#fault('registry_schema_ready');
      db.exec('PRAGMA journal_mode = WAL;');
      this.db = db;
      return this;
    } catch (error) {
      db?.close();
      this.db = null;
      if (newDatabase) await removeCreatedArtifacts([...databasePaths].reverse(), existedBefore);
      if (createdDataDir) await fs.rmdir(this.dataDir).catch((cleanupError) => {
        if (!['ENOENT', 'ENOTEMPTY'].includes(cleanupError.code)) throw cleanupError;
      });
      throw error;
    }
  }

  static async inspect(dataDir) {
    const registry = new Registry(dataDir);
    const directory = await lstatOrNull(registry.dataDir);
    if (!directory) {
      return { ok: true, state: 'missing', schemaVersion: null, projects: [], registryPath: registry.dbPath };
    }
    await assertManagedDirectory(registry.dataDir, { label: 'Registry data directory' });
    const boundary = await assertDatabaseBoundary(registry.dbPath, registry.dataDir, 'Registry database');
    if (!boundary.database) {
      return { ok: true, state: 'missing', schemaVersion: null, projects: [], registryPath: registry.dbPath };
    }
    let projects = [];
    const integrity = await inspectSqliteReadOnly(registry.dbPath, {
      label: 'Registry database',
      supportedVersion: REGISTRY_SCHEMA_VERSION,
      schema: REGISTRY_SCHEMA,
      rowValidator(db) {
        validateRegistryRows(db);
        projects = db.prepare('SELECT * FROM projects ORDER BY active DESC, name COLLATE NOCASE').all().map(rowToProject);
      },
    });
    return { ...integrity, state: 'active', projects, registryPath: registry.dbPath };
  }

  close() {
    this.db?.close();
    this.db = null;
  }

  integrity() {
    const quickCheck = this.db.prepare('PRAGMA quick_check(1)').all().map((row) => Object.values(row)[0]);
    const foreignKeyViolations = this.db.prepare('SELECT * FROM pragma_foreign_key_check LIMIT 1').all();
    let schemaVersion = null;
    let schemaOk = true;
    let rowsOk = true;
    try {
      schemaVersion = strictSchemaVersion(this.db, REGISTRY_SCHEMA_VERSION, 'Registry database');
      assertSchemaShape(this.db, REGISTRY_SCHEMA, 'Registry database');
      validateRegistryRows(this.db);
    } catch {
      schemaOk = false;
      rowsOk = false;
    }
    return {
      ok: quickCheck.length === 1 && quickCheck[0] === 'ok' && foreignKeyViolations.length === 0 && schemaOk && rowsOk && schemaVersion === REGISTRY_SCHEMA_VERSION,
      quickCheck,
      foreignKeyViolations,
      schemaVersion,
      schemaOk,
      rowsOk,
    };
  }

  listProjects({ includeInactive = false } = {}) {
    const rows = includeInactive
      ? this.db.prepare('SELECT * FROM projects ORDER BY active DESC, name COLLATE NOCASE').all()
      : this.db.prepare('SELECT * FROM projects WHERE active = 1 ORDER BY name COLLATE NOCASE').all();
    return rows.map(rowToProject);
  }

  getProject(idOrKey) {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ? OR project_key = ?').get(idOrKey, idOrKey);
    return rowToProject(row);
  }

  #conflictingProject({ id, key, rootPath, storePath }) {
    const row = this.db.prepare(`SELECT * FROM projects
      WHERE id = ? OR project_key = ? OR root_path = ? OR store_path = ?`).get(id, key, rootPath, storePath);
    return rowToProject(row);
  }

  async registerProject(input, { baseDir = process.cwd() } = {}) {
    const name = normalizeName(input?.name);
    const rootPath = await resolveExistingDirectory(input?.rootPath, baseDir, { rejectRedirectedRoot: true });
    await assertManagedDirectory(rootPath, { label: 'Registered project root' });
    const allowedOrigins = normalizeOrigins(input.allowedOrigins) ?? [];
    normalizeActive(input.active, true);
    const feedbackDir = path.join(rootPath, '.feedback');
    const identityPath = path.join(feedbackDir, 'project.json');
    const storePath = path.join(feedbackDir, 'feedback.sqlite');
    const feedbackStat = await lstatOrNull(feedbackDir);
    if (feedbackStat) await assertManagedDirectory(feedbackDir, { label: 'Project feedback directory' });
    const identity = feedbackStat ? await readProjectIdentity(identityPath, { allowMissing: true, root: feedbackDir }) : null;
    const byRoot = rowToProject(this.db.prepare('SELECT * FROM projects WHERE root_path = ?').get(rootPath));

    if (byRoot) {
      if (input.key !== undefined && validateProjectKey(input.key) !== byRoot.key) {
        throw conflict('A registered project key is immutable.', 'PROJECT_KEY_IMMUTABLE');
      }
      if (identity) assertIdentityMatches(identity, byRoot);
      const trackedPaths = managedProjectPaths(rootPath);
      const existedBefore = new Set();
      for (const target of trackedPaths) if (await lstatOrNull(target)) existedBefore.add(target);
      let createdIdentity = false;
      let checkedStore = null;
      try {
        if (!feedbackStat) await fs.mkdir(feedbackDir);
        if (!identity) {
          await writeProjectIdentity(identityPath, projectIdentity(byRoot), {
            faultInjector: this.faultInjector,
            onPublished() { createdIdentity = true; },
          });
        }
        checkedStore = await new ProjectStore(byRoot, { faultInjector: this.faultInjector }).init();
        checkedStore.close();
        checkedStore = null;
        this.db.prepare(`UPDATE projects SET name = ?, allowed_origins_json = ?, active = 1, updated_at = ? WHERE id = ?`).run(
          name, jsonText(allowedOrigins), nowIso(), byRoot.id,
        );
      } catch (error) {
        checkedStore?.close();
        if (createdIdentity && !existedBefore.has(identityPath)) await fs.unlink(identityPath).catch(() => {});
        await removeCreatedArtifacts([...trackedPaths].reverse(), existedBefore);
        throw error;
      }
      return this.getProject(byRoot.id);
    }

    const requestedKey = input.key === undefined ? slugify(name) : input.key;
    const key = identity ? identity.projectKey : validateProjectKey(requestedKey);
    const id = identity ? identity.projectId : randomId('project');
    validateProjectId(id);
    validateProjectKey(key);
    const conflictProject = this.#conflictingProject({ id, key, rootPath, storePath });
    if (conflictProject) throw conflict('Project identity, key, root, or store is already registered elsewhere.', 'PROJECT_REGISTRATION_CONFLICT');

    const trackedPaths = managedProjectPaths(rootPath);
    const existedBefore = new Set();
    for (const target of trackedPaths) if (await lstatOrNull(target)) existedBefore.add(target);
    const timestamp = nowIso();
    const candidate = { id, key, name, rootPath, storePath, allowedOrigins, active: true, createdAt: identity?.createdAt || timestamp, updatedAt: timestamp };
    let transaction = false;
    let createdIdentity = false;
    try {
      if (!feedbackStat) await fs.mkdir(feedbackDir);
      else await assertManagedDirectory(feedbackDir, { label: 'Project feedback directory' });
      this.db.exec('BEGIN IMMEDIATE;');
      transaction = true;
      this.db.prepare(`INSERT INTO projects(
        id, project_key, name, root_path, store_path, allowed_origins_json, active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(
        id, key, name, rootPath, storePath, jsonText(allowedOrigins), candidate.createdAt, timestamp,
      );
      await this.#fault('after_registry_insert');
      if (!identity) {
        await writeProjectIdentity(identityPath, projectIdentity(candidate), {
          faultInjector: this.faultInjector,
          onPublished() { createdIdentity = true; },
        });
      }
      await this.#fault('after_identity_create');
      const verifiedIdentity = await readProjectIdentity(identityPath, { root: feedbackDir });
      assertIdentityMatches(verifiedIdentity, candidate);
      await this.#fault('before_store_init');
      const store = await new ProjectStore(candidate, { faultInjector: this.faultInjector }).init();
      store.close();
      await this.#fault('after_store_init');
      this.db.exec('COMMIT;');
      transaction = false;
      return this.getProject(id);
    } catch (error) {
      if (transaction) this.db.exec('ROLLBACK;');
      if (createdIdentity && !existedBefore.has(identityPath)) await fs.unlink(identityPath).catch(() => {});
      await removeCreatedArtifacts([...trackedPaths].reverse(), existedBefore);
      throw error;
    }
  }

  updateProject(id, input = {}) {
    const current = this.getProject(id);
    if (!current) return null;
    if ('key' in input && validateProjectKey(input.key) !== current.key) throw conflict('A registered project key is immutable.', 'PROJECT_KEY_IMMUTABLE');
    const name = input.name === undefined ? current.name : normalizeName(input.name);
    const allowedOrigins = normalizeOrigins(input.allowedOrigins) ?? current.allowedOrigins;
    const active = normalizeActive(input.active, current.active);
    this.db.prepare(`UPDATE projects SET name = ?, allowed_origins_json = ?, active = ?, updated_at = ? WHERE id = ?`).run(
      name, jsonText(allowedOrigins), active ? 1 : 0, nowIso(), current.id,
    );
    return this.getProject(current.id);
  }

  async projectSummary(idOrKey) {
    const project = this.getProject(idOrKey);
    if (!project) return null;
    const git = await inspectGitContext(project.rootPath);
    return { ...project, git };
  }
}
