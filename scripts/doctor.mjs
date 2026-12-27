import path from 'node:path';
import { ProjectStore } from '../src/server/project-store.mjs';
import { Registry } from '../src/server/registry.mjs';
import { defaultDataDir } from '../src/server/utils.mjs';

const dataDirArg = process.argv.find((value) => value.startsWith('--data-dir='));
const rawDataDir = dataDirArg ? dataDirArg.slice('--data-dir='.length) : defaultDataDir();
const dataDir = typeof rawDataDir === 'string' && rawDataDir.trim() ? path.resolve(rawDataDir) : null;
const report = {
  ok: true,
  version: '0.3.0',
  node: process.version,
  platform: process.platform,
  dataDir,
  registryPath: dataDir ? path.join(dataDir, 'registry.sqlite') : null,
  registry: null,
  projects: [],
};

if (!dataDir) {
  report.ok = false;
  report.registry = { ok: false, state: 'invalid_configuration', code: 'INVALID_DATA_DIRECTORY' };
} else {
  try {
    const registry = await Registry.inspect(dataDir);
    report.registry = {
      ok: registry.ok,
      state: registry.state,
      schemaVersion: registry.schemaVersion,
      quickCheck: registry.quickCheck || [],
      foreignKeyViolations: registry.foreignKeyViolations || [],
    };
    for (const project of registry.projects) {
      if (!project.active) {
        report.projects.push({ id: project.id, key: project.key, name: project.name, active: false, storageState: 'inactive' });
        continue;
      }
      try {
        const integrity = await ProjectStore.inspect(project);
        report.projects.push({ id: project.id, key: project.key, name: project.name, active: true, storageState: 'active', integrity });
      } catch (error) {
        report.ok = false;
        report.projects.push({
          id: project.id,
          key: project.key,
          name: project.name,
          active: true,
          storageState: error?.code === 'INTEGRITY_FAILED' ? 'integrity_failed' : 'invalid_storage',
          code: error?.code || 'PROJECT_INSPECTION_FAILED',
        });
      }
    }
    report.ok &&= registry.ok;
  } catch (error) {
    report.ok = false;
    report.registry = {
      ok: false,
      state: error?.code === 'INTEGRITY_FAILED' ? 'integrity_failed' : 'invalid_storage',
      code: error?.code || 'REGISTRY_INSPECTION_FAILED',
    };
  }
}

console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
