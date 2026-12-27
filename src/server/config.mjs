import path from 'node:path';
import { badRequest } from './errors.mjs';
import { defaultDataDir, normalizePort } from './utils.mjs';

function valueArgument(argv, name) {
  const prefix = `${name}=`;
  const matches = argv.filter((value) => value.startsWith(prefix));
  if (matches.length > 1) throw badRequest(`${name} may be provided only once.`, 'INVALID_ARGUMENT');
  if (!matches.length) return undefined;
  const value = matches[0].slice(prefix.length);
  if (!value.trim()) throw badRequest(`${name} requires a nonempty value.`, 'INVALID_ARGUMENT');
  return value;
}

export function parseCommandLine(argv, {
  environment = process.env,
  demoDefaultDir,
} = {}) {
  const args = new Set(argv);
  const demoMode = args.has('--demo');
  const explicitDataDir = valueArgument(argv, '--data-dir');
  const configuredDataDir = explicitDataDir ?? environment.FEEDBACK_LAYER_DATA_DIR;
  if (configuredDataDir !== undefined && (typeof configuredDataDir !== 'string' || !configuredDataDir.trim())) {
    throw badRequest('Configured data directory must be nonempty.', 'INVALID_DATA_DIRECTORY');
  }
  const dataDir = demoMode
    ? path.resolve(configuredDataDir || demoDefaultDir)
    : path.resolve(configuredDataDir || defaultDataDir());
  const explicitPort = valueArgument(argv, '--port');
  const configuredPort = explicitPort ?? environment.FEEDBACK_LAYER_PORT ?? '3178';
  return {
    demoMode,
    dataDir,
    port: normalizePort(configuredPort),
    open: args.has('--open'),
  };
}
