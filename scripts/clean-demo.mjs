import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertManagedDirectory, isContained, lstatOrNull } from '../src/server/storage-boundary.mjs';

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..');

async function validateOptionalDirectory(directory, { label, root }) {
  if (!isContained(root, directory)) throw new Error(`${label} escapes the selected repository root.`);
  const stat = await lstatOrNull(directory);
  if (!stat) return null;
  await assertManagedDirectory(directory, { label });
  const real = await fs.realpath(directory);
  if (!isContained(root, real)) throw new Error(`${label} resolves outside the selected repository root.`);
  return stat;
}

async function removeKnownDirectory(directory, { label, root, log }) {
  const stat = await validateOptionalDirectory(directory, { label, root });
  if (!stat) {
    log(`[clean-demo] absent ${directory}`);
    return false;
  }
  await fs.rm(directory, { recursive: true, force: false });
  log(`[clean-demo] removed ${directory}`);
  return true;
}

export async function cleanDemo(root = DEFAULT_ROOT, { log = console.log } = {}) {
  const resolvedRoot = path.resolve(root);
  if (resolvedRoot === path.parse(resolvedRoot).root) throw new Error('Refusing to clean demo data from a filesystem root.');
  await assertManagedDirectory(resolvedRoot, { label: 'Selected repository root' });
  const canonicalRoot = await fs.realpath(resolvedRoot);
  const runtimeRoot = path.join(resolvedRoot, '.runtime');
  const runtimeStat = await validateOptionalDirectory(runtimeRoot, { label: 'Demo runtime parent', root: canonicalRoot });
  if (runtimeStat) {
    await removeKnownDirectory(path.join(runtimeRoot, 'demo'), { label: 'Demo runtime data', root: canonicalRoot, log });
  } else {
    log(`[clean-demo] absent ${path.join(runtimeRoot, 'demo')}`);
  }

  const legacyProjectRoot = path.join(resolvedRoot, 'demo-project');
  const legacyProjectStat = await validateOptionalDirectory(legacyProjectRoot, { label: 'Legacy demo project parent', root: canonicalRoot });
  if (legacyProjectStat) {
    await removeKnownDirectory(path.join(legacyProjectRoot, '.feedback'), { label: 'Legacy demo feedback data', root: canonicalRoot, log });
  } else {
    log(`[clean-demo] absent ${path.join(legacyProjectRoot, '.feedback')}`);
  }

  let removedRuntimeRoot = false;
  if (runtimeStat) await validateOptionalDirectory(runtimeRoot, { label: 'Demo runtime parent', root: canonicalRoot });
  await fs.rmdir(runtimeRoot).then(
    () => {
      removedRuntimeRoot = true;
      log(`[clean-demo] removed empty ${runtimeRoot}`);
    },
    (error) => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      if (error.code !== 'ENOENT') log('[clean-demo] preserved nonempty .runtime directory for hygiene review');
    },
  );
  return { removedRuntimeRoot };
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) await cleanDemo();
