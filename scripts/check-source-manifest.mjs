import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assertRepositoryHygiene } from './repository-hygiene.mjs';
import { canonicalSourceBytes } from './source-manifest-bytes.mjs';

const rootArg = process.argv.find((value) => value.startsWith('--root='));
const manifestArg = process.argv.find((value) => value.startsWith('--manifest='));
const root = rootArg ? path.resolve(rootArg.slice('--root='.length)) : path.resolve(import.meta.dirname, '..');
const manifestPath = manifestArg ? path.resolve(manifestArg.slice('--manifest='.length)) : path.join(root, 'SOURCE_MANIFEST.sha256');
const actualFiles = (await assertRepositoryHygiene(root)).files;
const expected = new Map();
const manifest = await fs.readFile(manifestPath, 'utf8');
for (const [index, line] of manifest.trimEnd().split('\n').entries()) {
  const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
  if (!match) throw new Error(`Invalid source-manifest entry at line ${index + 1}.`);
  if (expected.has(match[2])) throw new Error(`Duplicate source-manifest entry: ${match[2]}`);
  expected.set(match[2], match[1]);
}

const actualPaths = new Set(actualFiles.map((file) => file.relative));
const errors = [];
for (const file of actualFiles) {
  const digest = createHash('sha256').update(canonicalSourceBytes(file.relative, await fs.readFile(file.full))).digest('hex');
  if (!expected.has(file.relative)) errors.push(`missing: ${file.relative}`);
  else if (expected.get(file.relative) !== digest) errors.push(`changed: ${file.relative}`);
}
for (const relative of expected.keys()) {
  if (!actualPaths.has(relative)) errors.push(`deleted: ${relative}`);
}

if (errors.length) {
  for (const error of errors) console.error(`[manifest] ${error}`);
  throw new Error('SOURCE_MANIFEST.sha256 does not match the packaged source. Run npm run manifest after intentional changes.');
}
console.log(`[manifest] verified ${actualFiles.length} source entries`);
