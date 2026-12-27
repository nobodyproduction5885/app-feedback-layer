import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { badRequest, publicError, publicFailure } from './errors.mjs';

export const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_BASE64_CHARS = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
export const MAX_IMPORT_ANNOTATIONS = 200;
export const MAX_IMPORT_ATTACHMENTS_PER_ANNOTATION = 50;
export const MAX_IMPORT_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_BODY_BYTES = Math.ceil(MAX_IMPORT_TOTAL_ATTACHMENT_BYTES / 3) * 4 + MAX_JSON_BYTES;
const JSON_LIMITS = Object.freeze({ depth: 12, nodes: 2_000, keys: 200, array: 500, string: 20_000, dataBase64: null });
export const ATTACHMENT_JSON_LIMITS = Object.freeze({ ...JSON_LIMITS, dataBase64: MAX_ATTACHMENT_BASE64_CHARS });
export const IMPORT_JSON_LIMITS = Object.freeze({
  ...JSON_LIMITS,
  depth: 16,
  nodes: 100_000,
  dataBase64: MAX_ATTACHMENT_BASE64_CHARS,
  allowDataBase64Path(pathParts) {
    const path = pathParts.map(String);
    return (path.length === 5 && path[0] === 'document' && path[1] === 'annotation' && path[2] === 'portableAttachments' && /^\d+$/.test(path[3]) && path[4] === 'dataBase64') ||
      (path.length === 6 && path[0] === 'document' && path[1] === 'annotations' && /^\d+$/.test(path[2]) && path[3] === 'portableAttachments' && /^\d+$/.test(path[4]) && path[5] === 'dataBase64');
  },
});

export function nowIso() {
  return new Date().toISOString();
}

export function randomId(prefix = 'id') {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`;
}

export function displayAnnotationId(id) {
  const compact = String(id).replace(/^ann_/, '').slice(0, 8).toUpperCase();
  return `FL-${compact}`;
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function parseJson(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function jsonText(value) {
  return JSON.stringify(value ?? null);
}

export function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function sanitizeFilename(name) {
  const base = path.basename(String(name || 'attachment'));
  return base.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'attachment';
}

export function slugify(value) {
  const slug = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || `project-${Date.now()}`;
}

export async function ensureDir(directory) {
  await fs.mkdir(directory, { recursive: true });
}

export async function readJsonBody(req, maxBytes = MAX_JSON_BYTES, limits = JSON_LIMITS) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw publicError(413, 'REQUEST_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) return {};
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw badRequest('Request body must be valid UTF-8.', 'INVALID_UTF8');
  }
  try {
    const value = JSON.parse(text);
    assertSafeJson(value, limits);
    if (Array.isArray(value) || value === null || typeof value !== 'object') {
      throw badRequest('Request body must be a valid JSON object.', 'INVALID_JSON');
    }
    return value;
  } catch (error) {
    if (error?.statusCode) throw error;
    throw badRequest('Request body must be valid JSON.', 'INVALID_JSON');
  }
}

function assertSafeJson(value, limits, depth = 0, state = { nodes: 0 }, path = []) {
  if (depth > limits.depth) throw new Error('Request JSON is too deeply nested.');
  state.nodes += 1;
  if (state.nodes > limits.nodes) throw new Error('Request JSON has too many values.');
  if (typeof value === 'string') {
    const dataBase64PathAllowed = typeof limits.allowDataBase64Path === 'function'
      ? limits.allowDataBase64Path(path)
      : path.length === 1 && path[0] === 'dataBase64';
    const stringLimit = dataBase64PathAllowed && limits.dataBase64
      ? limits.dataBase64
      : limits.string;
    if (value.length > stringLimit) throw new Error('Request JSON text is too long.');
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const keys = Object.keys(value);
  if (keys.length > limits.keys) throw new Error('Request JSON has too many keys.');
  if (Array.isArray(value) && value.length > limits.array) throw new Error('Request JSON array is too large.');
  for (const key of keys) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Request JSON contains a forbidden key.');
    assertSafeJson(value[key], limits, depth + 1, state, [...path, key]);
  }
}

export function sendJson(res, statusCode, value, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(value, null, 2));
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  const body = Buffer.from(String(text));
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    ...extraHeaders,
  });
  res.end(body);
}

export function isLoopbackHostname(hostname) {
  const normalized = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isLoopbackAddress(address) {
  const normalized = String(address || '').toLowerCase().replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

export function normalizeExactOrigin(value) {
  if (typeof value !== 'string' || !value || value.length > 300) return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function requestOrigin(req) {
  const origin = req.headers.origin;
  return normalizeExactOrigin(origin);
}

export function serviceOrigin(req) {
  const host = String(req.headers.host || '127.0.0.1');
  try {
    const parsed = new URL(`http://${host}`);
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function loopbackOrigin(host, port) {
  const normalized = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  const formattedHost = normalized === '::1' ? '[::1]' : normalized;
  return `http://${formattedHost}:${port}`;
}

export function normalizePort(value, { allowEphemeral = true } = {}) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) throw badRequest('Port must be an integer.', 'INVALID_PORT');
  const port = typeof value === 'number' ? value : Number(value);
  const minimum = allowEphemeral ? 0 : 1;
  if (!Number.isInteger(port) || port < minimum || port > 65_535) throw badRequest('Port must be an integer in the valid TCP range.', 'INVALID_PORT');
  return port;
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

export function contentTypeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
  }[extension] || 'application/octet-stream';
}

export async function sendStaticFile(res, publicRoot, requestPath) {
  const normalized = requestPath === '/' ? '/index.html' : requestPath;
  const decoded = decodeURIComponent(normalized.split('?')[0]);
  const fullPath = path.resolve(publicRoot, `.${decoded}`);
  const root = path.resolve(publicRoot);
  if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) {
    sendJson(res, 404, { error: 'Not found.' });
    return;
  }

  try {
    const rootStat = await fs.lstat(root);
    const stat = await fs.lstat(fullPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Not a regular source asset');
    const realRoot = await fs.realpath(root);
    const realFile = await fs.realpath(fullPath);
    if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) throw new Error('Static asset escapes public root');
    const body = await fs.readFile(fullPath);
    res.writeHead(200, {
      'Content-Type': contentTypeFor(fullPath),
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    sendJson(res, 404, { error: 'Not found.' });
  }
}

export function defaultDataDir() {
  if (Object.prototype.hasOwnProperty.call(process.env, 'FEEDBACK_LAYER_DATA_DIR')) {
    if (!process.env.FEEDBACK_LAYER_DATA_DIR?.trim()) throw badRequest('Configured data directory must be nonempty.', 'INVALID_DATA_DIRECTORY');
    return path.resolve(process.env.FEEDBACK_LAYER_DATA_DIR);
  }
  if (platform() === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Nobodyworld', 'FeedbackLayer');
  }
  const base = process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share');
  return path.join(base, 'Nobodyworld', 'FeedbackLayer');
}

export async function resolveExistingDirectory(inputPath, baseDir = process.cwd(), { rejectRedirectedRoot = false } = {}) {
  if (!inputPath || typeof inputPath !== 'string') {
    throw badRequest('Project path is required.');
  }

  const resolved = path.resolve(baseDir, inputPath);
  let real;
  try {
    real = await fs.realpath(resolved);
  } catch {
    throw badRequest('Project path does not exist.', 'INVALID_PROJECT_PATH');
  }

  const stat = await fs.stat(real);
  if (!stat.isDirectory()) {
    throw badRequest('Project path must be a directory.', 'INVALID_PROJECT_PATH');
  }
  const sourceStat = await fs.lstat(resolved);
  if (sourceStat.isSymbolicLink() || (rejectRedirectedRoot && path.resolve(real).toLowerCase() !== path.resolve(resolved).toLowerCase())) {
    throw badRequest('Project root must not use symbolic-link or reparse-point redirection.', 'INVALID_PROJECT_PATH');
  }
  return real;
}

export async function openBrowser(url, { spawnImpl = spawn, platformName = platform() } = {}) {
  const currentPlatform = platformName;
  const command = currentPlatform === 'win32' ? 'cmd' : currentPlatform === 'darwin' ? 'open' : 'xdg-open';
  const args = currentPlatform === 'win32' ? ['/c', 'start', '', url] : [url];
  await new Promise((resolve, reject) => {
    const child = spawnImpl(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.removeListener('error', reject);
      child.unref();
      resolve();
    });
  });
}

export function errorToPayload(error) {
  return publicFailure(error).payload;
}
