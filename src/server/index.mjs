#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCommandLine } from './config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 5)) {
  console.error(`Feedback Layer requires Node.js 22.5 or newer. Found ${process.version}.`);
  process.exit(1);
}

const { FeedbackLayerServer } = await import('./app-server.mjs');
const { demoMode, dataDir, port, open } = parseCommandLine(process.argv.slice(2), {
  demoDefaultDir: path.join(__dirname, '../../.runtime/demo'),
});

// This is the sole environment credential ingress; tests construct providers explicitly.
const { GitHubIssuesProvider } = await import('./github-issues-provider.mjs');
const github = new GitHubIssuesProvider({ credential: process.env.FEEDBACK_LAYER_GITHUB_TOKEN });
const app = await new FeedbackLayerServer({ dataDir, port, demoMode, promotionProviders: [github] }).init();
await app.start({ open });

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
