import { promises as fs } from 'node:fs';
import path from 'node:path';

const MAX_GITDIR_BYTES = 4 * 1024;
const MAX_COMMONDIR_BYTES = 4 * 1024;
const MAX_HEAD_BYTES = 4 * 1024;
const MAX_REF_BYTES = 512;
const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024;
const FULL_SHA = /^[a-f0-9]{40}$/i;

function contained(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function statSafe(target) {
  return fs.lstat(target).catch(() => null);
}

async function readBoundedText(filePath, maxBytes) {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes) return null;
  const handle = await fs.open(filePath, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes) return null;
    const bytes = await handle.readFile();
    if (bytes.length > maxBytes) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function safeGitDirectory(candidate) {
  const stat = await statSafe(candidate);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  const real = await fs.realpath(candidate).catch(() => null);
  if (!real || path.resolve(real).toLowerCase() !== path.resolve(candidate).toLowerCase()) return null;
  return real;
}

async function resolveGitDirectory(projectRoot) {
  const candidate = path.join(projectRoot, '.git');
  const stat = await statSafe(candidate);
  if (!stat || stat.isSymbolicLink()) return null;
  let gitDir;
  if (stat.isDirectory()) gitDir = await safeGitDirectory(candidate);
  else {
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_GITDIR_BYTES) return null;
    const content = await readBoundedText(candidate, MAX_GITDIR_BYTES);
    const match = content && /^gitdir:[ \t]+([^\r\n]+)$/i.exec(content);
    if (!match || /[\u0000-\u001f\u007f]/.test(match[1])) return null;
    const resolved = path.isAbsolute(match[1]) ? path.resolve(match[1]) : path.resolve(projectRoot, match[1]);
    gitDir = await safeGitDirectory(resolved);
  }
  if (!gitDir) return null;

  const commonPath = path.join(gitDir, 'commondir');
  const commonStat = await statSafe(commonPath);
  if (!commonStat) return { gitDir, commonDir: gitDir };
  const commonValue = await readBoundedText(commonPath, MAX_COMMONDIR_BYTES);
  if (!commonValue || /[\u0000-\u001f\u007f]/.test(commonValue)) return null;
  const commonCandidate = path.isAbsolute(commonValue)
    ? path.resolve(commonValue)
    : path.resolve(gitDir, commonValue);
  const commonDir = await safeGitDirectory(commonCandidate);
  return commonDir ? { gitDir, commonDir } : null;
}

function validSymbolicRef(ref) {
  if (typeof ref !== 'string' || ref.length < 6 || ref.length > 512 || !ref.startsWith('refs/') || path.isAbsolute(ref)) return false;
  if (ref.includes('\\') || /[\u0000-\u0020\u007f~^:?*[]/.test(ref)) return false;
  const segments = ref.split('/');
  return segments.every((segment) => segment && segment !== '.' && segment !== '..' && !segment.endsWith('.') && !segment.includes('..'));
}

async function resolveRef(gitDir, commonDir, ref) {
  if (!validSymbolicRef(ref)) return null;
  const roots = [...new Set([gitDir, commonDir])];
  for (const root of roots) {
    const directPath = path.resolve(root, ...ref.split('/'));
    if (!contained(root, directPath) || directPath === path.resolve(root)) return null;
    const directStat = await statSafe(directPath);
    if (directStat) {
      const real = await fs.realpath(directPath).catch(() => null);
      if (!real || !contained(root, real)) return null;
      const value = await readBoundedText(directPath, MAX_REF_BYTES);
      return FULL_SHA.test(value || '') ? value.toLowerCase() : null;
    }
  }

  for (const root of roots) {
    const packedPath = path.join(root, 'packed-refs');
    const packed = await statSafe(packedPath) ? await readBoundedText(packedPath, MAX_PACKED_REFS_BYTES) : null;
    if (packed === null) continue;
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const match = /^([a-f0-9]{40}) ([^ ]+)$/.exec(line);
      if (!match || !validSymbolicRef(match[2])) continue;
      if (match[2] === ref) return match[1].toLowerCase();
    }
  }
  return null;
}

export async function inspectGitContext(projectRoot) {
  const directories = await resolveGitDirectory(projectRoot);
  if (!directories) return { repository: false, branch: null, commitSha: null, gitDir: null };
  const { gitDir, commonDir } = directories;
  const head = await readBoundedText(path.join(gitDir, 'HEAD'), MAX_HEAD_BYTES);
  if (!head) return { repository: true, branch: null, commitSha: null, gitDir };
  if (head.startsWith('ref: ')) {
    const ref = head.slice(5).trim();
    if (!validSymbolicRef(ref)) return { repository: true, branch: null, commitSha: null, gitDir };
    return {
      repository: true,
      branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref,
      commitSha: await resolveRef(gitDir, commonDir, ref),
      gitDir,
    };
  }
  return {
    repository: true,
    branch: null,
    commitSha: FULL_SHA.test(head) ? head.toLowerCase() : null,
    gitDir,
  };
}
