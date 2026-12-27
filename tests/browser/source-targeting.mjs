// Optional real React/Vite experiment; dependencies live in disposable tooling,
// never in the Feedback Layer product. See docs/SOURCE_TARGETING_POC_1.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { feedbackSourceTargeting } from '../../src/development/vite-source-targeting.mjs';
import { loadDevelopmentIntegration } from '../../src/server/development-integration.mjs';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const tooling = path.resolve(process.env.FEEDBACK_POC_TOOLING || 'missing-disposable-tooling');
assert.ok(path.relative(repository, tooling).startsWith('..'), 'tooling must be outside the repository');
const requireTool = createRequire(path.join(tooling, 'package.json'));
const loadTool = (name) => import(pathToFileURL(requireTool.resolve(name)).href);
const [{ createServer, build, preview }, { default: react }, { transformAsync }, { chromium }] = await Promise.all([
  loadTool('vite'), loadTool('@vitejs/plugin-react'), loadTool('@babel/core'),
  import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE)).href),
]);
const consumer = await fs.mkdtemp(path.join(tooling, 'consumer-'));
const source = path.join(consumer, 'src');
const fixture = new URL('../fixtures/source-targeting/', import.meta.url);
await fs.cp(fixture, source, { recursive: true });
await fs.writeFile(path.join(consumer, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Source targeting laboratory</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>');
const integration = await loadDevelopmentIntegration();
assert.equal(integration.sdkBytes.length, integration.contract.sdk.byteLength);
assert.equal(createHash('sha256').update(integration.sdkBytes).digest('hex'), integration.contract.sdk.sha256);
let servingDevelopment = false;
const sdkPlugin = {
  name: 'synthetic-inspection-loader', apply: 'serve',
  configResolved(config) { servingDevelopment = config.command === 'serve' && !config.isProduction; },
  configureServer(server) {
    if (!servingDevelopment) return;
    server.middlewares.use('/inspection-sdk.js', (_request, response) => {
      response.setHeader('Content-Type', 'text/javascript');
      response.setHeader('Cache-Control', 'no-store');
      response.end(integration.sdkBytes);
    });
  },
  transformIndexHtml() {
    return servingDevelopment ? [{ tag: 'script', attrs: { type: 'module', src: '/src/inspection-dev.js' }, injectTo: 'body' }] : [];
  },
};
const plugins = () => [feedbackSourceTargeting({ transformAsync }), react(), sdkPlugin];
let server;
let browser;
let production;
const report = { environment: {}, targets: [], checks: {}, counts: {} };
const originalNodeEnvironment = process.env.NODE_ENV;
try {
  server = await createServer({ root: consumer, configFile: false, plugins: plugins(), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  const requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (['error', 'warning'].includes(entry.type())) errors.push(entry.text()); });
  page.on('request', (request) => requests.push({ url: request.url(), method: request.method() }));
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.FeedbackLayer?.inspectTarget === 'function').catch((error) => {
    throw new Error(`Consumer load failed: ${errors.join('\n') || error.message}`);
  });
  assert.equal(await page.title(), 'Source targeting laboratory');
  assert.equal(await page.locator('h1').textContent(), 'Source targeting laboratory');
  assert.equal(await page.locator('vite-error-overlay').count(), 0);
  report.checks.pageIdentity = report.checks.meaningfulRender = report.checks.noOverlay = true;

  async function inspect(name) {
    const locator = page.locator(`[data-case="${name}"]`);
    await locator.scrollIntoViewIfNeeded();
    // Find a visible point that actually hits this element, including padding
    // around children. Do not use dispatchEvent or assume parent-center hits.
    const point = await locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      for (const fy of [0.5, 0.1, 0.9, 0.25, 0.75]) for (const fx of [0.5, 0.1, 0.9, 0.25, 0.75]) {
        const x = rect.left + rect.width * fx, y = rect.top + rect.height * fy;
        if (document.elementFromPoint(x, y) === element) return { x, y };
      }
      return null;
    });
    assert.ok(point, `no exact hit-test point: ${name}`);
    const before = await page.evaluate(() => window.inspectionCount || 0);
    await page.mouse.click(point.x, point.y, { button: 'right' });
    const inspected = await page.evaluate(() => ({ ...window.lastInspection, count: window.inspectionCount }));
    assert.equal(inspected.case, name, 'right-click selected a different rendered element');
    assert.equal(inspected.count, before + 1, 'duplicate/missing inspection listener');
    const pointed = await page.evaluate((coordinates) => window.FeedbackLayer.inspectTarget({ clientX: coordinates.x, clientY: coordinates.y }, { development: true }), point);
    assert.deepEqual(pointed, inspected.result, 'cursor and context-menu targeting disagree');
    return inspected.result;
  }

  const names = await page.locator('[data-case]').evaluateAll((elements) => elements.map((element) => element.getAttribute('data-case')));
  assert.equal(names.length, 36);
  for (const name of names) {
    const result = await inspect(name);
    if (result.source) {
      const text = await fs.readFile(path.join(consumer, result.source.path), 'utf8');
      const token = text.split(/\r?\n/)[result.source.line - 1].slice(result.source.column - 1);
      assert.ok(token.startsWith(`<${result.anchor.tagName}`), `${name}: origin is not the selected JSX opening element`);
    }
    report.targets.push({ target: name, classification: result.classification, source: result.source,
      componentPath: result.componentPath, reasons: result.reasons });
  }
  for (const category of ['source-exact', 'component-only', 'semantic-fallback', 'ambiguous', 'unresolved']) {
    report.counts[category] = report.targets.filter((row) => row.classification === category).length;
  }
  report.counts.total = report.targets.length;
  report.counts.immediatelyUseful = report.counts['source-exact'] + report.counts['component-only'];
  report.counts.immediatelyUsefulPercent = 100 * report.counts.immediatelyUseful / report.counts.total;
  console.error(`[poc] corpus: ${report.counts.immediatelyUseful}/${report.counts.total} useful`);
  assert.deepEqual(report.counts, { 'source-exact': 32, 'component-only': 2, 'semantic-fallback': 1, ambiguous: 0, unresolved: 1, total: 36, immediatelyUseful: 34, immediatelyUsefulPercent: 100 * 34 / 36 });
  assert.deepEqual(report.targets.find((row) => row.target === 'wrapper').componentPath.map((entry) => entry.name), ['App', 'Wrapper']);
  assert.deepEqual(report.targets.find((row) => row.target === 'primary-label').componentPath.map((entry) => entry.name), ['App', 'SharedButton']);
  assert.deepEqual(report.targets.find((row) => row.target === 'legacy-one').componentPath.map((entry) => entry.name), ['App', 'LegacyBadge']);
  const cardInstances = report.targets.filter((row) => /^(alpha|beta|gamma|delta)-action$/.test(row.target));
  assert.equal(new Set(cardInstances.map((row) => row.componentPath.find((entry) => entry.name === 'StudyCard').index)).size, 4);

  await page.getByRole('button', { name: 'Count', exact: true }).click();
  assert.equal(await page.locator('[data-case="count"]').textContent(), '1');
  await page.getByRole('button', { name: 'Toggle details', exact: true }).click();
  assert.equal(await page.locator('[data-case="conditional"]').textContent(), 'Expanded details');
  assert.equal((await inspect('conditional')).classification, 'source-exact');
  const beforeReverse = await inspect('alpha-action');
  await page.getByRole('button', { name: 'Reverse items', exact: true }).click();
  const afterReverse = await inspect('alpha-action');
  assert.deepEqual(afterReverse.source, beforeReverse.source);
  assert.notEqual(afterReverse.anchor.cssSelector, beforeReverse.anchor.cssSelector);
  report.checks.interactionsAndKeyedReorder = true;

  await page.getByRole('link', { name: 'Change route' }).click();
  assert.equal(new URL(page.url()).pathname, '/details');
  assert.equal((await inspect('heading')).classification, 'source-exact');
  await page.reload();
  await page.waitForFunction(() => typeof window.FeedbackLayer?.inspectTarget === 'function');
  assert.equal((await inspect('heading')).classification, 'source-exact');
  await page.getByRole('button', { name: 'Count', exact: true }).click();
  report.checks.navigationAndReload = true;

  const headingBefore = await inspect('heading');
  const appFile = path.join(source, 'App.jsx');
  const app = await fs.readFile(appFile, 'utf8');
  await fs.writeFile(appFile, app.replace('      <h1', '\n      <h1').replace('Source targeting laboratory</h1>', 'Source targeting laboratory HMR</h1>'));
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Source targeting laboratory HMR');
  const headingAfter = await inspect('heading');
  assert.equal(headingAfter.source.line, headingBefore.source.line + 1);
  assert.equal(await page.locator('[data-case="count"]').textContent(), '1', 'Fast Refresh lost component state');
  const loaderFile = path.join(source, 'inspection-dev.js');
  const generation = await page.evaluate(() => window.inspectionLoaderGeneration);
  const loader = await fs.readFile(loaderFile, 'utf8');
  await fs.writeFile(loaderFile, loader.replace('window.inspectionLoaderRevision = 1', 'window.inspectionLoaderRevision = 2'));
  await page.waitForFunction((previous) => window.inspectionLoaderGeneration > previous, generation);
  assert.equal(await page.evaluate(() => window.inspectionLoaderRevision), 2);
  await inspect('heading');
  report.checks.hmrLocationAndState = true;
  console.error('[poc] HMR/navigation passed');

  const malformed = await page.locator('[data-case="heading"]').evaluate((element) => {
    const original = element.getAttribute('data-feedback-source');
    element.setAttribute('data-feedback-source', 'invalid');
    const result = window.FeedbackLayer.inspectTarget(element, { development: true });
    element.setAttribute('data-feedback-source', original);
    return result;
  });
  assert.equal(malformed.classification, 'ambiguous');
  assert.ok(malformed.reasons.includes('invalid-source-metadata'));
  const detached = await page.evaluate(() => window.FeedbackLayer.inspectTarget(document.createElement('div'), { development: true }));
  assert.equal(detached.classification, 'unresolved');
  report.checks.negativeProbes = ['invalid-source-metadata: ambiguous', 'detached-element: unresolved'];
  assert.ok(requests.every((entry) => entry.url.startsWith(origin) && entry.method === 'GET'), 'inspection made a write or external request');
  assert.ok(requests.every((entry) => !entry.url.includes('/api/')), 'inspection requested service authority');
  assert.deepEqual(errors, []);
  report.checks.consoleHealthy = report.checks.noAuthorityOrPersistenceRequests = true;
  if (process.env.FEEDBACK_POC_SCREENSHOT) {
    const screenshot = path.resolve(process.env.FEEDBACK_POC_SCREENSHOT);
    assert.ok(path.relative(repository, screenshot).startsWith('..'), 'screenshots must stay outside repository');
    await page.locator('h1').scrollIntoViewIfNeeded();
    await page.screenshot({ path: screenshot });
  }
  await server.close(); server = null;
  await fs.writeFile(appFile, app);
  process.env.NODE_ENV = 'production';

  const forbidden = /data-feedback-source|FeedbackLayer|inspection-sdk|inspection-dev|feedback-layer\.development|completeResolutionChallenge|multiple-react-owners|FEEDBACK_LAYER_/;
  async function scan(directory) {
    let files = 0;
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) files += await scan(file);
      else { assert.doesNotMatch(await fs.readFile(file, 'utf8'), forbidden, 'development instrumentation in production output'); files++; }
    }
    return files;
  }
  report.checks.productionBuilds = [];
  for (const mode of ['production', 'development']) {
    await build({ root: consumer, configFile: false, plugins: plugins(), mode, logLevel: 'silent' });
    report.checks.productionBuilds.push({ mode, filesScanned: await scan(path.join(consumer, 'dist')), excluded: true });
  }
  // Production consumer build has no dependency on the SDK/adapter or Babel.
  await build({ root: consumer, configFile: false, plugins: [react()], logLevel: 'silent' });
  await scan(path.join(consumer, 'dist'));
  report.checks.independentProductionBuild = true;
  production = await preview({ root: consumer, configFile: false, logLevel: 'silent', preview: { host: '127.0.0.1', port: 0 } });
  const prodPage = await browser.newPage();
  await prodPage.goto(`http://127.0.0.1:${production.httpServer.address().port}`);
  await prodPage.getByRole('button', { name: 'Count', exact: true }).click();
  assert.equal(await prodPage.locator('[data-case="count"]').textContent(), '1');
  assert.equal(await prodPage.evaluate(() => typeof window.FeedbackLayer), 'undefined');
  assert.equal(await prodPage.locator('[data-feedback-source]').count(), 0);
  report.checks.productionBrowser = true;
  const version = async (name) => JSON.parse(await fs.readFile(path.join(tooling, 'node_modules', name, 'package.json'), 'utf8')).version;
  report.environment = { node: process.version, browser: browser.version(), browserType: 'standalone Playwright Chromium', viewport: '1440x1000',
    react: await version('react'), vite: await version('vite'), reactPlugin: await version('@vitejs/plugin-react'), babel: await version('@babel/core') };
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (originalNodeEnvironment === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnvironment;
  await browser?.close();
  await server?.close();
  await production?.close();
  // Only the freshly created, task-owned child of the supplied tooling root.
  assert.equal(path.dirname(consumer), tooling);
  await fs.rm(consumer, { recursive: true, force: true });
}
