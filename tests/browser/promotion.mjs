// Controlled Chromium acceptance against a real loopback service and injected fake
// GitHub transport. Never reads FEEDBACK_LAYER_GITHUB_TOKEN or contacts GitHub.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { FeedbackLayerServer } from '../../src/server/app-server.mjs';
import { GitHubIssuesProvider } from '../../src/server/github-issues-provider.mjs';
import { FakeGitHub, FIXTURE_CREDENTIAL, FIXTURE_DESTINATION } from '../fixtures/fake-github.mjs';

export async function runPromotionAcceptance(browser, { screenshotDirectory } = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'feedback-promotion-browser-'));
  const projectRoot = path.join(root, 'project'); await fs.mkdir(projectRoot);
  const fake = new FakeGitHub(); const checks = []; const screenshots = [];
  const logger = { log() {}, error() {} }; let now = Date.now(); let server; let context;
  const providers = [new GitHubIssuesProvider({ credential: FIXTURE_CREDENTIAL, transport: fake.transport, now: () => now })];
  const start = async (configured = true) => {
    server = await new FeedbackLayerServer({ dataDir: path.join(root, 'data'), port: 0, logger, promotionProviders: configured ? providers : [new GitHubIssuesProvider({ transport: fake.transport })], promotionNow: () => now }).init();
    return (await server.start()).url;
  };
  try {
    let url = await start();
    const project = await server.registry.registerProject({ name: 'Synthetic promotion acceptance', key: 'promotion-browser', rootPath: projectRoot });
    let token = (await fetch(`${url}api/bootstrap`).then((response) => response.json())).session.token;
    const api = async (route, body, method = 'POST') => {
      const response = await fetch(`${url}${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.ok(response.ok); return response.json();
    };
    const { annotation } = await api('api/annotations', { projectId: project.id, title: 'Synthetic GitHub promotion acceptance', observation: 'Preview the reviewed issue and preserve owner verification.', status: 'reviewed', priority: 'high', anchor: { anchorType: 'project' } });
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage(); const errors = []; const consoleMessages = []; const responses = []; const externalRequests = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (['error', 'warning'].includes(message.type())) consoleMessages.push(message.text()); });
    page.on('response', (response) => { if (response.status() >= 400) responses.push(response.status()); });
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin !== new URL(url).origin) { externalRequests.push(route.request().url()); return route.abort(); }
      return route.continue();
    });
    const snapshot = async (name) => {
      if (!screenshotDirectory) return;
      await fs.mkdir(screenshotDirectory, { recursive: true });
      const target = path.join(screenshotDirectory, `${name}.png`);
      await page.screenshot({ path: target }); screenshots.push(target);
    };
    await page.goto(`${url}#inbox`);
    assert.equal(await page.title(), 'Feedback Layer');
    await page.getByRole('heading', { name: 'GitHub issue promotion', exact: true }).waitFor();
    await page.getByText('GitHub configured for this process.', { exact: false }).waitFor();
    assert.equal(new URL(page.url()).origin, new URL(url).origin);
    checks.push('page identity, meaningful inbox, no framework overlay');
    const destination = page.getByLabel('Exact GitHub repository'); const labels = page.getByLabel('Existing labels (one per line, optional)');
    const previewButton = page.locator('[data-promotion-preview]'); const confirm = page.locator('[data-promotion-confirm]');
    const makePreview = async () => { await previewButton.click(); await page.getByText('Preview ready. No external write occurred.', { exact: true }).waitFor(); };
    await destination.fill(FIXTURE_DESTINATION); await labels.fill('bug'); await makePreview();
    assert.equal(fake.creates, 0); assert.equal(await confirm.isDisabled(), true);
    assert.match(await page.locator('[data-promotion-identity]').innerText(), /Payload SHA-256: [a-f0-9]{64}/);
    checks.push('exact destination/digest/expiry visible, preview has zero provider writes, confirmation requires explicit consent');
    await destination.fill('fixture/other'); assert.equal(await page.locator('[data-promotion-preview-result]').isHidden(), true);
    await destination.fill('https://github.com/example/repository'); await previewButton.click();
    await page.getByText('Select an exact nobodyproduction5885-owned GitHub repository; external owners, aliases and redirects are not accepted.', { exact: true }).waitFor();
    assert.equal(await confirm.isDisabled(), true); assert.equal(fake.creates, 0);
    await destination.fill(FIXTURE_DESTINATION); await makePreview();
    checks.push('destination edit and failed preview invalidate prior confirmation');
    await api(`api/annotations/${annotation.id}?projectId=${project.id}`, { expectedRevision: annotation.revision, observation: 'Synthetic concurrent review edit.' }, 'PATCH');
    await page.locator('[data-promotion-consent]').check(); await confirm.click();
    await page.getByText('Promotion confirmation is stale.', { exact: false }).waitFor(); assert.equal(fake.creates, 0);
    checks.push('stale revision is visibly rejected without a provider write');
    await makePreview();
    await page.locator('[data-promotion-identity]').scrollIntoViewIfNeeded(); await snapshot('promotion-preview-desktop');
    fake.loseResponse = true;
    await page.locator('[data-promotion-consent]').check(); await confirm.click();
    await page.getByText('Local promotion: uncertain', { exact: true }).waitFor();
    assert.equal(fake.creates, 1); assert.equal(fake.issues.length, 1);
    checks.push('response loss renders durable uncertain state after one fake create');
    now += 31000; await page.getByRole('button', { name: 'Refresh read-only', exact: true }).click();
    await page.getByText('Local promotion: promoted · External issue: open', { exact: true }).waitFor();
    assert.equal(fake.creates, 1); fake.issues[0].state = 'closed'; now += 31000;
    await page.getByRole('button', { name: 'Refresh read-only', exact: true }).click();
    await page.getByText('Local promotion: promoted · External issue: closed', { exact: true }).waitFor();
    const stored = server.stores.get(project.id).getAnnotation(annotation.id);
    assert.equal(stored.status, 'reviewed'); assert.equal(stored.verifiedAt, null); assert.equal(stored.verificationHistory.length, 0);
    checks.push('read-only marker recovery and closed refresh preserve reviewed lifecycle and absent owner verification');
    await page.locator('[data-promotion-records]').scrollIntoViewIfNeeded(); await snapshot('promotion-closed-desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-promotion-records]').scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await snapshot('promotion-closed-narrow'); checks.push('390x844 promotion state and controls wrap without document overflow');
    const before = fake.calls.length;
    await page.getByRole('button', { name: 'Unlink local reference', exact: true }).click();
    await page.getByText('Local promotion: unlinked', { exact: true }).waitFor(); assert.equal(fake.calls.length, before);
    await page.reload(); await page.getByText('Local promotion: unlinked', { exact: true }).waitFor();
    checks.push('local unlink makes no provider request and remains unlinked after reload');
    await server.close(); url = await start(false);
    await page.goto(`${url}#inbox`); await page.getByText('GitHub unconfigured.', { exact: false }).waitFor();
    assert.equal(await page.locator('[data-promotion-preview]').isDisabled(), true);
    checks.push('restart without credentials keeps dashboard usable and disables GitHub preview/write');
    assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
    assert.deepEqual(responses.toSorted(), [400, 409]);
    assert.ok(consoleMessages.every((message) => /Failed to load resource.*(?:400|409)/.test(message)));
    assert.equal(JSON.stringify({ consoleMessages, checks, records: stored.promotions }).includes(FIXTURE_CREDENTIAL), false);
    checks.push('zero page errors/external browser requests; only expected 400/409 negative-test console entries; no credential exposure');
    return { browser: browser.version(), transport: 'injected FakeGitHub only', checks, screenshots, fakeCreates: fake.creates, expectedHttpFailures: responses };
  } finally {
    await context?.close(); await server?.close();
    assert.ok(root.startsWith(path.join(tmpdir(), 'feedback-promotion-browser-')));
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { chromium } = await import(process.env.FEEDBACK_LAYER_PLAYWRIGHT_MODULE || 'playwright');
  const browser = await chromium.launch({ headless: true, ...(process.env.FEEDBACK_LAYER_CHROMIUM_PATH ? { executablePath: process.env.FEEDBACK_LAYER_CHROMIUM_PATH } : {}) });
  try { console.log(JSON.stringify(await runPromotionAcceptance(browser, { screenshotDirectory: process.env.FEEDBACK_LAYER_PROMOTION_SCREENSHOTS }), null, 2)); }
  finally { await browser.close(); }
}
