import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const sourceRoots = ['src', 'scripts', 'tests'];
const requiredFiles = [
  '.github/pull_request_template.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'README.md',
  'docs/PRODUCT_CANON.md',
  'docs/ARCHITECTURE.md',
  'docs/API.md',
  'docs/SECURITY.md',
  'docs/WINDOWS_ACCEPTANCE.md',
  'docs/CAPABILITY_MANIFEST.md',
  'docs/EXECUTION_PLAN_V0.1.1.md',
  'docs/EXECUTION_PLAN_V0.2.md',
  'docs/EXECUTION_PLAN_V0.4_GITHUB_PROMOTION_FOUNDATION.md',
  'docs/GITHUB_PROMOTION_V0.4.md',
  'docs/ANCHOR_RESOLUTION_V0.2.md',
  'docs/MIGRATION_IMPORT_V0.2.md',
  'docs/PORTFOLIO_INTEGRATION_MAP.md',
  'docs/RELEASE_GATES.md',
  'docs/decisions/0001-authoritative-annotation-boundary.md',
  'schemas/app-capability-manifest.schema.json',
  'examples/app-capability-manifest.feedback-layer.json',
  'scripts/validate-capability-manifest.mjs',
  'scripts/check-source-manifest.mjs',
  'tests/capability-manifest.test.mjs',
  'BUILD_EVIDENCE.md',
  'CHANGELOG.md',
  'src/public/index.html',
  'src/public/demo.html',
  'src/public/feedback-sdk.js',
];

async function walk(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else files.push(full);
  }
  return files;
}

function runNode(args, label) {
  const result = spawnSync(process.execPath, ['--no-warnings', ...args], {
    cwd: root,
    encoding: 'utf8',
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status ?? 'unknown'}.`);
  }
}

runNode(['scripts/repository-hygiene.mjs'], 'Repository hygiene');

for (const relative of requiredFiles) {
  await fs.access(path.join(root, relative));
}
console.log(`[verify] required files: ${requiredFiles.length} present`);

const files = (await Promise.all(sourceRoots.map((item) => walk(path.join(root, item))))).flat();
const scripts = files.filter((file) => /\.(?:mjs|js)$/.test(file));
for (const file of scripts) {
  const result = spawnSync(process.execPath, ['--no-warnings', '--check', file], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    process.stderr.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    throw new Error(`Syntax check failed: ${path.relative(root, file)}`);
  }
}
console.log(`[verify] syntax: ${scripts.length} JavaScript modules passed`);

runNode([
  'scripts/validate-capability-manifest.mjs',
  'examples/app-capability-manifest.feedback-layer.json',
], 'Capability manifest validation');
runNode(['scripts/check-source-manifest.mjs'], 'Source manifest validation');

const testFiles = files.filter((file) => file.endsWith('.test.mjs')).toSorted();
runNode(['--test', '--test-concurrency=1', ...testFiles], 'Test suite');
console.log('[verify] complete');
