import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { badRequest, conflict } from './errors.mjs';
import { assertManagedFile, readBoundedFile } from './storage-boundary.mjs';

export const IDENTITY_VERSION = 1;
export const MAX_IDENTITY_BYTES = 16 * 1024;
const ID = /^project_[a-f0-9]{32}$/;
const KEY = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const FIELDS = new Set(['version', 'projectId', 'projectKey', 'name', 'createdAt', 'note']);

export function validateProjectId(value) {
  if (typeof value !== 'string' || !ID.test(value)) throw badRequest('Project identity contains an invalid project ID.', 'INVALID_IDENTITY');
  return value;
}

export function validateProjectKey(value) {
  if (typeof value !== 'string' || !KEY.test(value)) throw badRequest('Project key must use 1-80 lowercase letters, numbers, or interior hyphens.', 'INVALID_PROJECT_KEY');
  return value;
}

export async function readProjectIdentity(identityPath, { allowMissing = false, root = null } = {}) {
  const stat = await assertManagedFile(identityPath, { allowMissing, label: 'Project identity', root });
  if (!stat) return null;
  const bytes = await readBoundedFile(identityPath, MAX_IDENTITY_BYTES, 'Project identity');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw badRequest('Project identity must be valid UTF-8.', 'INVALID_IDENTITY');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw badRequest('Project identity must be valid JSON.', 'INVALID_IDENTITY');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw badRequest('Project identity must be a top-level object.', 'INVALID_IDENTITY');
  }
  for (const key of Object.keys(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key) || !FIELDS.has(key)) {
      throw badRequest('Project identity contains an unknown or forbidden field.', 'INVALID_IDENTITY');
    }
  }
  if (value.version !== IDENTITY_VERSION) throw badRequest('Project identity version is unsupported.', 'INVALID_IDENTITY');
  validateProjectId(value.projectId);
  validateProjectKey(value.projectKey);
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120) throw badRequest('Project identity name is invalid.', 'INVALID_IDENTITY');
  if (typeof value.createdAt !== 'string' || value.createdAt.length > 80 || Number.isNaN(Date.parse(value.createdAt))) {
    throw badRequest('Project identity timestamp is invalid.', 'INVALID_IDENTITY');
  }
  if (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 500)) {
    throw badRequest('Project identity note is invalid.', 'INVALID_IDENTITY');
  }
  return value;
}

export function assertIdentityMatches(identity, project) {
  if (identity.projectId !== project.id || identity.projectKey !== project.key) {
    throw conflict('Project identity does not match its registry record.', 'IDENTITY_MISMATCH');
  }
}

export async function writeProjectIdentity(identityPath, metadata, { faultInjector = null, onPublished = null } = {}) {
  const directory = path.dirname(identityPath);
  const temporary = path.join(directory, `.project-${randomUUID()}.tmp`);
  const body = Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
  if (body.length > MAX_IDENTITY_BYTES) throw badRequest('Project identity is too large.', 'INVALID_IDENTITY');
  let handle = null;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    handle = null;
    await faultInjector?.('identity_before_publish');
    await fs.link(temporary, identityPath);
    onPublished?.();
    await fs.unlink(temporary);
  } finally {
    await handle?.close().catch(() => {});
    await fs.unlink(temporary).catch(() => {});
  }
}
