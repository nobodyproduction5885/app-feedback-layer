import { DatabaseSync } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { badRequest, PublicError } from './errors.mjs';

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

function normalizedPath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function samePath(left, right) {
  return normalizedPath(left) === normalizedPath(right);
}

export function isContained(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export async function lstatOrNull(target) {
  return fs.lstat(target).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function assertManagedDirectory(directory, {
  allowMissing = false,
  label = 'Managed directory',
  canonical = true,
} = {}) {
  const stat = await lstatOrNull(directory);
  if (!stat) {
    if (allowMissing) return null;
    throw badRequest(`${label} is missing.`, 'INVALID_STORAGE');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw badRequest(`${label} must be a non-redirected directory.`, 'INVALID_STORAGE');
  }
  if (canonical) {
    const real = await fs.realpath(directory);
    if (!samePath(real, directory)) throw badRequest(`${label} must not use path redirection.`, 'INVALID_STORAGE');
  }
  return stat;
}

export async function assertManagedFile(filePath, {
  allowMissing = false,
  label = 'Managed file',
  root = null,
} = {}) {
  if (root && !isContained(root, filePath)) throw badRequest(`${label} escapes its managed boundary.`, 'INVALID_STORAGE');
  const stat = await lstatOrNull(filePath);
  if (!stat) {
    if (allowMissing) return null;
    throw badRequest(`${label} is missing.`, 'INVALID_STORAGE');
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw badRequest(`${label} must be one regular, non-redirected file.`, 'INVALID_STORAGE');
  }
  if (root) {
    const realRoot = await fs.realpath(root);
    const realFile = await fs.realpath(filePath);
    if (!isContained(realRoot, realFile)) throw badRequest(`${label} resolves outside its managed boundary.`, 'INVALID_STORAGE');
  }
  return stat;
}

export async function assertDatabaseBoundary(dbPath, root, label) {
  const database = await assertManagedFile(dbPath, { allowMissing: true, label, root });
  const sidecars = {};
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecarPath = `${dbPath}${suffix}`;
    sidecars[suffix] = await assertManagedFile(sidecarPath, {
      allowMissing: true,
      label: `${label} ${suffix.slice(1)} sidecar`,
      root,
    });
  }
  if (!database && Object.values(sidecars).some(Boolean)) {
    throw badRequest(`${label} is missing while managed sidecars exist.`, 'INVALID_STORAGE');
  }
  return { database, sidecars };
}

export async function readBoundedFile(filePath, maxBytes, label) {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw badRequest(`${label} must be one regular file.`, 'INVALID_STORAGE');
    if (stat.size > maxBytes) throw badRequest(`${label} exceeds ${maxBytes} bytes.`, 'INVALID_STORAGE');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function strictSchemaVersion(db, supportedVersion, label) {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'").get();
  if (!table) throw badRequest(`${label} schema metadata is missing.`, 'INVALID_SCHEMA');
  let rows;
  try {
    rows = db.prepare('SELECT key, value FROM schema_meta').all();
  } catch (error) {
    throw badRequest(`${label} schema metadata is unreadable.`, 'INVALID_SCHEMA');
  }
  if (rows.length !== 1 || rows[0].key !== 'schema_version') {
    throw badRequest(`${label} must contain exactly one schema-version record.`, 'INVALID_SCHEMA');
  }
  const raw = rows[0].value;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) {
    throw badRequest(`${label} schema version is malformed.`, 'INVALID_SCHEMA');
  }
  const version = Number(raw);
  if (!Number.isSafeInteger(version) || version !== supportedVersion) {
    const schemaLabel = label.replace(/ database$/i, '');
    throw badRequest(`Unsupported ${schemaLabel.toLowerCase()} schema version ${raw}.`, 'UNSUPPORTED_SCHEMA');
  }
  return version;
}

function schemaObjects(db, type) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").all(type).map((row) => row.name);
}

function columnSignature(row) {
  return [row.name, String(row.type || '').toUpperCase(), Number(row.notnull), Number(row.pk)].join(':');
}

export function assertSchemaShape(db, { tables, indexes }, label) {
  const actualTables = schemaObjects(db, 'table');
  const expectedTables = Object.keys(tables).toSorted();
  if (JSON.stringify(actualTables) !== JSON.stringify(expectedTables)) {
    throw badRequest(`${label} table contract is incompatible.`, 'INVALID_SCHEMA');
  }
  for (const [table, expectedColumns] of Object.entries(tables)) {
    const safeTable = table.replaceAll("'", "''");
    const actualColumns = db.prepare(`PRAGMA table_info('${safeTable}')`).all().map(columnSignature);
    if (JSON.stringify(actualColumns) !== JSON.stringify(expectedColumns)) {
      throw badRequest(`${label} table ${table} is incompatible.`, 'INVALID_SCHEMA');
    }
  }
  const actualIndexes = schemaObjects(db, 'index');
  const expectedIndexes = [...indexes].toSorted();
  if (JSON.stringify(actualIndexes) !== JSON.stringify(expectedIndexes)) {
    throw badRequest(`${label} index contract is incompatible.`, 'INVALID_SCHEMA');
  }
}

export async function inspectSqliteReadOnly(dbPath, { label, supportedVersion, schema, rowValidator = null }) {
  let db = null;
  const inspectionRoot = await fs.mkdtemp(path.join(tmpdir(), 'feedback-layer-sqlite-inspect-'));
  const inspectionPath = path.join(inspectionRoot, 'inspection.sqlite');
  try {
    await fs.copyFile(dbPath, inspectionPath);
    for (const suffix of SIDECAR_SUFFIXES) {
      await fs.copyFile(`${dbPath}${suffix}`, `${inspectionPath}${suffix}`).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    db = new DatabaseSync(inspectionPath, { timeout: 1_000 });
    const quick = db.prepare('PRAGMA quick_check(1)').get();
    if (!quick || Object.values(quick)[0] !== 'ok') throw badRequest(`${label} integrity check failed.`, 'INTEGRITY_FAILED');
    const foreignKeyViolation = db.prepare('SELECT * FROM pragma_foreign_key_check LIMIT 1').get();
    if (foreignKeyViolation) throw badRequest(`${label} foreign-key check failed.`, 'INTEGRITY_FAILED');
    const schemaVersion = strictSchemaVersion(db, supportedVersion, label);
    assertSchemaShape(db, schema, label);
    rowValidator?.(db);
    return { ok: true, quickCheck: ['ok'], foreignKeyViolations: [], schemaVersion };
  } catch (error) {
    if (error instanceof PublicError) throw error;
    throw badRequest(`${label} integrity inspection failed.`, 'INTEGRITY_FAILED');
  } finally {
    db?.close();
    await fs.rm(inspectionRoot, { recursive: true, force: true });
  }
}

export async function removeCreatedArtifacts(paths, existedBefore) {
  for (const target of paths) {
    if (existedBefore.has(target)) continue;
    const stat = await lstatOrNull(target);
    if (!stat) continue;
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      await fs.rmdir(target).catch((error) => {
        if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
      });
    } else if (stat.isFile() && !stat.isSymbolicLink()) {
      await fs.unlink(target).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
}

export const databaseSidecarPaths = (dbPath) => SIDECAR_SUFFIXES.map((suffix) => `${dbPath}${suffix}`);
