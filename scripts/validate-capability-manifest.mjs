#!/usr/bin/env node

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KEY = /^[a-z0-9][a-z0-9._-]{1,127}$/;
const CAPABILITY = /^[a-z0-9][a-z0-9.-]{1,127}$/;
const VERSION = /^[1-9][0-9]*\.[0-9]+\.[0-9]+$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PROVIDER_MODES = new Set(['read', 'propose', 'write', 'open']);
const PRIVACY_LEVELS = new Set(['public-metadata', 'bounded-private', 'private-local']);
const FALLBACKS = new Set(['built-in', 'cached', 'degraded', 'unavailable']);
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function fail(errors, pathName, message) {
  errors.push(`${pathName}: ${message}`);
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(errors, value, pathName, allowed, required = []) {
  if (!object(value)) {
    fail(errors, pathName, 'must be an object');
    return false;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) fail(errors, `${pathName}.${key}`, 'dangerous key is prohibited');
    if (!allowed.has(key)) fail(errors, `${pathName}.${key}`, 'unknown property');
  }
  for (const key of required) {
    if (!(key in value)) fail(errors, `${pathName}.${key}`, 'required property is missing');
  }
  return true;
}

function boundedString(errors, value, pathName, { min = 0, max, pattern } = {}) {
  if (typeof value !== 'string') {
    fail(errors, pathName, 'must be a string');
    return;
  }
  if (value.length < min) fail(errors, pathName, `must contain at least ${min} character(s)`);
  if (max !== undefined && value.length > max) fail(errors, pathName, `must contain at most ${max} characters`);
  if (pattern && !pattern.test(value)) fail(errors, pathName, 'has an invalid format');
}

function booleanValue(errors, value, pathName) {
  if (typeof value !== 'boolean') fail(errors, pathName, 'must be a boolean');
}

function uniqueStringArray(errors, value, pathName, { max, pattern } = {}) {
  if (!Array.isArray(value)) {
    fail(errors, pathName, 'must be an array');
    return;
  }
  if (value.length > max) fail(errors, pathName, `must contain at most ${max} items`);
  const seen = new Set();
  value.forEach((item, index) => {
    boundedString(errors, item, `${pathName}[${index}]`, { min: 1, max: 300, pattern });
    if (seen.has(item)) fail(errors, `${pathName}[${index}]`, 'duplicate item');
    seen.add(item);
  });
}

function validateCoreCapability(errors, value) {
  if (!exactKeys(errors, value, 'coreCapability', new Set(['key', 'phrase', 'description']), ['key', 'phrase'])) return;
  boundedString(errors, value.key, 'coreCapability.key', { min: 2, max: 128, pattern: CAPABILITY });
  boundedString(errors, value.phrase, 'coreCapability.phrase', { min: 1, max: 160 });
  if (value.description !== undefined) boundedString(errors, value.description, 'coreCapability.description', { max: 1000 });
}

function validateAuthority(errors, value) {
  if (!exactKeys(errors, value, 'authority', new Set(['owns', 'doesNotOwn']), ['owns', 'doesNotOwn'])) return;
  uniqueStringArray(errors, value.owns, 'authority.owns', { max: 64, pattern: CAPABILITY });
  uniqueStringArray(errors, value.doesNotOwn, 'authority.doesNotOwn', { max: 64, pattern: CAPABILITY });
  if (Array.isArray(value.owns) && Array.isArray(value.doesNotOwn)) {
    const exclusions = new Set(value.doesNotOwn);
    value.owns.forEach((key) => {
      if (exclusions.has(key)) fail(errors, 'authority', `capability ${key} cannot be both owned and excluded`);
    });
  }
}

function validateProvides(errors, value) {
  if (!Array.isArray(value)) {
    fail(errors, 'provides', 'must be an array');
    return;
  }
  if (value.length > 128) fail(errors, 'provides', 'must contain at most 128 items');
  const identities = new Set();
  value.forEach((contract, index) => {
    const root = `provides[${index}]`;
    if (!exactKeys(
      errors,
      contract,
      root,
      new Set(['key', 'version', 'mode', 'description', 'externalWrite', 'requiresOwnerConfirmation', 'privacy']),
      ['key', 'version', 'mode', 'description'],
    )) return;
    boundedString(errors, contract.key, `${root}.key`, { min: 2, max: 128, pattern: CAPABILITY });
    boundedString(errors, contract.version, `${root}.version`, { pattern: VERSION });
    if (!PROVIDER_MODES.has(contract.mode)) fail(errors, `${root}.mode`, 'unsupported provider mode');
    boundedString(errors, contract.description, `${root}.description`, { min: 1, max: 500 });
    if (contract.externalWrite !== undefined) booleanValue(errors, contract.externalWrite, `${root}.externalWrite`);
    if (contract.requiresOwnerConfirmation !== undefined) booleanValue(errors, contract.requiresOwnerConfirmation, `${root}.requiresOwnerConfirmation`);
    if (contract.privacy !== undefined && !PRIVACY_LEVELS.has(contract.privacy)) fail(errors, `${root}.privacy`, 'unsupported privacy level');
    if (contract.externalWrite === true && contract.requiresOwnerConfirmation !== true) {
      fail(errors, root, 'external-write contracts require explicit owner confirmation');
    }
    if (contract.externalWrite === true && contract.mode !== 'write') {
      fail(errors, root, 'externalWrite may be true only for write-mode contracts');
    }
    const identity = `${contract.key}@${contract.version}`;
    if (identities.has(identity)) fail(errors, root, `duplicate contract ${identity}`);
    identities.add(identity);
  });
}

function validateConsumes(errors, value) {
  if (!Array.isArray(value)) {
    fail(errors, 'consumes', 'must be an array');
    return;
  }
  if (value.length > 128) fail(errors, 'consumes', 'must contain at most 128 items');
  const keys = new Set();
  value.forEach((contract, index) => {
    const root = `consumes[${index}]`;
    if (!exactKeys(errors, contract, root, new Set(['key', 'minimumVersion', 'required', 'fallback']), ['key', 'minimumVersion', 'required'])) return;
    boundedString(errors, contract.key, `${root}.key`, { min: 2, max: 128, pattern: CAPABILITY });
    boundedString(errors, contract.minimumVersion, `${root}.minimumVersion`, { pattern: VERSION });
    booleanValue(errors, contract.required, `${root}.required`);
    if (contract.fallback !== undefined && !FALLBACKS.has(contract.fallback)) fail(errors, `${root}.fallback`, 'unsupported fallback');
    if (contract.required === false && contract.fallback === undefined) fail(errors, root, 'optional consumption must declare a fallback');
    if (keys.has(contract.key)) fail(errors, root, `duplicate consumed capability ${contract.key}`);
    keys.add(contract.key);
  });
}

function validateFeedback(errors, value) {
  if (!exactKeys(
    errors,
    value,
    'feedback',
    new Set(['captureSupported', 'developmentOnly', 'stableAnchorNamespace', 'privateByDefault', 'approvedOrigins', 'excludedSurfacePatterns']),
    ['captureSupported', 'stableAnchorNamespace', 'privateByDefault'],
  )) return;
  booleanValue(errors, value.captureSupported, 'feedback.captureSupported');
  if (value.developmentOnly !== undefined) booleanValue(errors, value.developmentOnly, 'feedback.developmentOnly');
  boundedString(errors, value.stableAnchorNamespace, 'feedback.stableAnchorNamespace', { min: 2, max: 128, pattern: CAPABILITY });
  booleanValue(errors, value.privateByDefault, 'feedback.privateByDefault');
  if (value.approvedOrigins !== undefined) {
    uniqueStringArray(errors, value.approvedOrigins, 'feedback.approvedOrigins', { max: 16 });
    value.approvedOrigins.forEach((origin, index) => {
      try {
        const parsed = new URL(origin);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
          fail(errors, `feedback.approvedOrigins[${index}]`, 'must be an exact HTTP(S) origin without credentials, path, query, or fragment');
        }
      } catch {
        fail(errors, `feedback.approvedOrigins[${index}]`, 'must be a valid URL origin');
      }
    });
  }
  if (value.excludedSurfacePatterns !== undefined) uniqueStringArray(errors, value.excludedSurfacePatterns, 'feedback.excludedSurfacePatterns', { max: 64 });
}

function validateMetadata(errors, value) {
  if (value === undefined) return;
  if (!exactKeys(errors, value, 'metadata', new Set(['repository', 'manifestRevision', 'updatedAt']))) return;
  if (value.repository !== undefined) boundedString(errors, value.repository, 'metadata.repository', { pattern: REPOSITORY, max: 300 });
  if (value.manifestRevision !== undefined && (!Number.isInteger(value.manifestRevision) || value.manifestRevision < 1)) {
    fail(errors, 'metadata.manifestRevision', 'must be an integer greater than or equal to 1');
  }
  if (value.updatedAt !== undefined) {
    boundedString(errors, value.updatedAt, 'metadata.updatedAt', { max: 100 });
    if (Number.isNaN(Date.parse(value.updatedAt))) fail(errors, 'metadata.updatedAt', 'must be an ISO-compatible date-time');
  }
}

export function validateCapabilityManifest(manifest) {
  const errors = [];
  if (!exactKeys(
    errors,
    manifest,
    'manifest',
    new Set(['$schema', 'schemaVersion', 'appId', 'displayName', 'coreCapability', 'authority', 'provides', 'consumes', 'feedback', 'metadata']),
    ['schemaVersion', 'appId', 'displayName', 'coreCapability', 'authority', 'provides', 'consumes', 'feedback'],
  )) return { ok: false, errors };

  if (manifest.$schema !== undefined) boundedString(errors, manifest.$schema, '$schema', { max: 500 });
  if (manifest.schemaVersion !== 'app-capability-manifest@1') fail(errors, 'schemaVersion', 'must equal app-capability-manifest@1');
  boundedString(errors, manifest.appId, 'appId', { min: 2, max: 128, pattern: KEY });
  boundedString(errors, manifest.displayName, 'displayName', { min: 1, max: 160 });
  validateCoreCapability(errors, manifest.coreCapability);
  validateAuthority(errors, manifest.authority);
  validateProvides(errors, manifest.provides);
  validateConsumes(errors, manifest.consumes);
  validateFeedback(errors, manifest.feedback);
  validateMetadata(errors, manifest.metadata);

  return { ok: errors.length === 0, errors };
}

export async function readAndValidateCapabilityManifest(filePath) {
  const absolute = path.resolve(filePath);
  let source;
  try {
    source = await fs.readFile(absolute, 'utf8');
  } catch (error) {
    return { ok: false, filePath: absolute, errors: [`file: ${error.message}`] };
  }
  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch (error) {
    return { ok: false, filePath: absolute, errors: [`json: ${error.message}`] };
  }
  const result = validateCapabilityManifest(manifest);
  return { ...result, filePath: absolute, appId: result.ok ? manifest.appId : null };
}

async function main(argv) {
  if (!argv.length) {
    console.error('Usage: node scripts/validate-capability-manifest.mjs <manifest.json> [...]');
    return 2;
  }
  const results = await Promise.all(argv.map(readAndValidateCapabilityManifest));
  for (const result of results) {
    if (result.ok) {
      console.log(`PASS ${result.filePath} (${result.appId})`);
      continue;
    }
    console.error(`FAIL ${result.filePath}`);
    result.errors.forEach((error) => console.error(`  - ${error}`));
  }
  return results.every((result) => result.ok) ? 0 : 1;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) process.exitCode = await main(process.argv.slice(2));