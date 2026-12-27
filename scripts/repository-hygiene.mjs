#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..');
const EXCLUDED_ROOTS = new Set(['.git', 'node_modules']);
const EXCLUDED_FILES = new Set(['SOURCE_MANIFEST.sha256']);
const PROHIBITED_DIRECTORIES = new Set(['.feedback', '.runtime', 'coverage']);
const PROHIBITED_FILES = [
  /(?:^|\/)\.env(?:\..+)?$/i,
  /(?:^|\/)(?:credentials?|secrets?|tokens?)(?:\.[^/]*)?$/i,
  /\.(?:sqlite|sqlite3|db|log|pem|key|pfx|p12)$/i,
  /-(?:wal|shm|journal)$/i,
];

function hygieneError(message) {
  const error = new Error(message);
  error.code = 'REPOSITORY_HYGIENE_FAILED';
  return error;
}

function prohibitedFile(relative) {
  return PROHIBITED_FILES.some((pattern) => pattern.test(relative));
}

export async function collectPackagedFiles(root = DEFAULT_ROOT, relative = '') {
  const directory = relative ? path.join(root, ...relative.split('/')) : root;
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const nextRelative = relative ? path.posix.join(relative, entry.name) : entry.name;
    if (!relative && EXCLUDED_ROOTS.has(entry.name)) continue;
    if (EXCLUDED_FILES.has(nextRelative)) continue;
    if (entry.isDirectory() && PROHIBITED_DIRECTORIES.has(entry.name)) {
      throw hygieneError('Repository hygiene rejected a prohibited private or generated directory.');
    }
    if (!entry.isDirectory() && prohibitedFile(nextRelative)) {
      throw hygieneError('Repository hygiene rejected a prohibited private, credential, database, or log file.');
    }
    const full = path.join(directory, entry.name);
    const stat = await fs.lstat(full);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
      throw hygieneError('Repository hygiene rejected a redirected or non-regular packaged source entry.');
    }
    if (stat.isDirectory()) files.push(...await collectPackagedFiles(root, nextRelative));
    else files.push({ full, relative: nextRelative });
  }
  return files;
}

export async function assertRepositoryHygiene(root = DEFAULT_ROOT) {
  const files = await collectPackagedFiles(path.resolve(root));
  return { ok: true, fileCount: files.length, files };
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const rootArg = process.argv.find((value) => value.startsWith('--root='));
  const root = rootArg ? path.resolve(rootArg.slice('--root='.length)) : DEFAULT_ROOT;
  const result = await assertRepositoryHygiene(root);
  console.log(`[hygiene] PASS: ${result.fileCount} regular packaged source files; no prohibited private/generated artifacts`);
}
