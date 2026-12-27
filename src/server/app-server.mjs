import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry } from './registry.mjs';
import { GitHubIssuesProvider } from './github-issues-provider.mjs';
import { PromotionService } from './promotion-service.mjs';
import { ProjectStore } from './project-store.mjs';
import { badRequest, conflict, forbidden, notFound, publicFailure } from './errors.mjs';
import { allowedValues } from './validation.mjs';
import { validateAttachmentContent } from './attachment-validation.mjs';
import {
  annotationToJson,
  annotationToMarkdown,
  codexHandoff,
  sessionToJson,
  sessionToMarkdown,
} from './exporters.mjs';
import {
  ATTACHMENT_JSON_LIMITS,
  IMPORT_JSON_LIMITS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_BASE64_CHARS,
  MAX_IMPORT_BODY_BYTES,
  clampInt,
  defaultDataDir,
  loopbackOrigin,
  normalizeExactOrigin,
  normalizePort,
  openBrowser,
  randomId,
  readJsonBody,
  sendJson,
  sendStaticFile,
  sendText,
  sha256,
  stableStringify,
} from './utils.mjs';
import {
  TokenManager,
  assertLoopbackRequest,
  authorizeBootstrap,
  baseSecurityHeaders,
  corsFailureHeadersFor,
  corsHeadersFor,
  corsPreflightHeadersFor,
} from './security.mjs';
import {
  DEVELOPMENT_INTEGRATION_JSON_ROUTE,
  DEVELOPMENT_INTEGRATION_SDK_ROUTE,
  FEEDBACK_LAYER_APPLICATION_VERSION,
  loadDevelopmentIntegration,
} from './development-integration.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '../public');
const VERSION = FEEDBACK_LAYER_APPLICATION_VERSION;

function downloadHeaders(filename, contentType) {
  const safe = String(filename).replace(/[^a-zA-Z0-9._-]+/g, '_');
  return {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${safe}"`,
    'Cache-Control': 'no-store',
  };
}

export class FeedbackLayerServer {
  constructor({
    dataDir = defaultDataDir(),
    publicDir = DEFAULT_PUBLIC_DIR,
    host = '127.0.0.1',
    port = 3178,
    demoMode = false,
    demoProjectRoot = path.resolve(__dirname, '../../demo-project'),
    logger = console,
    requestFault = null,
    promotionProviders = [new GitHubIssuesProvider()],
    promotionNow = Date.now,
  } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw badRequest('Data directory must be nonempty.', 'INVALID_DATA_DIRECTORY');
    this.dataDir = path.resolve(dataDir);
    this.publicDir = path.resolve(publicDir);
    if (!['127.0.0.1', 'localhost', '::1'].includes(String(host).toLowerCase())) throw badRequest('Feedback Layer may bind only to a loopback host.');
    this.host = host;
    this.port = normalizePort(port);
    this.demoMode = demoMode;
    this.demoProjectRoot = demoProjectRoot;
    this.logger = logger;
    this.requestFault = requestFault;
    this.promotions = new PromotionService({ providers: promotionProviders, now: promotionNow });
    this.registry = new Registry(this.dataDir);
    this.tokens = new TokenManager();
    this.stores = new Map();
    this.server = null;
    this.boundPort = null;
    this.developmentIntegration = null;
  }

  async init() {
    try {
      await this.registry.init();
      this.tokens.registry = this.registry;
      this.developmentIntegration = await loadDevelopmentIntegration();
      if (this.demoMode) await this.#ensureDemoProject();
      return this;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async #ensureDemoProject() {
    const demoRoot = path.join(this.dataDir, 'demo-project');
    await fs.mkdir(demoRoot, { recursive: true });
    const project = await this.registry.registerProject({
      key: 'feedback-layer-demo',
      name: 'Feedback Layer Demo',
      rootPath: demoRoot,
      allowedOrigins: [],
    });
    this.demoProjectId = project.id;
    const store = await this.#store(project.id);
    store.seedDemo();
  }

  #enableDemoCaptureOrigin() {
    const port = this.boundPort;
    const project = this.registry.getProject(this.demoProjectId || 'feedback-layer-demo');
    if (!project) throw new Error('Demo project was not registered.');
    const allowedOrigins = [...new Set([
      loopbackOrigin(this.host, port),
      loopbackOrigin('127.0.0.1', port),
      loopbackOrigin('localhost', port),
    ])];
    this.registry.updateProject(project.id, { allowedOrigins, active: true });
  }

  async #store(projectId) {
    if (this.stores.has(projectId)) {
      const current = this.registry.getProject(projectId);
      if (!current?.active) throw notFound('Project not found or inactive.');
      return this.stores.get(projectId);
    }
    const project = this.registry.getProject(projectId);
    if (!project || !project.active) throw notFound('Project not found or inactive.');
    const store = await new ProjectStore(project).init();
    this.stores.set(projectId, store);
    return store;
  }

  async #projectWithStats(project) {
    let summary;
    try {
      summary = await this.registry.projectSummary(project.id);
    } catch {
      summary = { ...project, git: { repository: false, branch: null, commitSha: null } };
    }
    if (!project.active) return { ...summary, stats: null, storageState: 'inactive' };
    try {
      const store = await this.#store(project.id);
      return { ...summary, stats: store.stats(), storageState: 'active' };
    } catch (error) {
      const storageState = error?.code === 'INTEGRITY_FAILED' ? 'integrity_failed'
        : error?.code === 'INVALID_STORAGE' || error?.code === 'INVALID_SCHEMA' || error?.code === 'UNSUPPORTED_SCHEMA' || error?.code === 'IDENTITY_MISMATCH'
          ? 'invalid_storage'
          : 'unavailable';
      return { ...summary, stats: null, storageState };
    }
  }

  async start({ open = false } = {}) {
    if (!this.server) {
      this.server = http.createServer((req, res) => {
        this.#handle(req, res).catch((error) => {
          const failure = publicFailure(error);
          if (failure.statusCode >= 500) this.logger.error('[feedback-layer] request failed', error);
          if (!res.headersSent) {
            sendJson(res, failure.statusCode, failure.payload, {
              ...baseSecurityHeaders(),
              ...corsFailureHeadersFor(req, failure.payload.code),
            });
          } else {
            res.destroy(error);
          }
        });
      });
    }

    try {
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.port, this.host, () => {
          this.server.off('error', reject);
          resolve();
        });
      });
      this.boundPort = this.server.address().port;
      if (this.demoMode) this.#enableDemoCaptureOrigin();
    } catch (error) {
      await this.close();
      throw error;
    }
    const url = `${loopbackOrigin(this.host, this.boundPort)}/`;
    this.logger.log(`[feedback-layer] running at ${url}`);
    this.logger.log(`[feedback-layer] data directory: ${this.dataDir}`);
    if (open) await openBrowser(url).catch((error) => this.logger.error('[feedback-layer] browser opener unavailable', error));
    return { url, port: this.boundPort };
  }

  async close() {
    if (this.server) {
      await new Promise((resolve) => this.server.close(resolve));
      this.server = null;
      this.boundPort = null;
    }
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
    this.registry.close();
  }

  async #handle(req, res) {
    assertLoopbackRequest(req);
    const url = new URL(req.url || '/', `http://${req.headers.host || `${this.host}:${this.port}`}`);
    const projectIdForCors = url.searchParams.get('projectId');
    const headers = { ...baseSecurityHeaders(), ...corsHeadersFor(req, this.registry, projectIdForCors) };
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);

    if (req.method === 'OPTIONS') {
      const preflightHeaders = { ...headers, ...corsPreflightHeadersFor(req) };
      if (!preflightHeaders['Access-Control-Allow-Origin'] && req.headers.origin) {
        sendJson(res, 403, { error: 'Origin is not approved.' }, headers);
      } else {
        res.writeHead(204, preflightHeaders);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === DEVELOPMENT_INTEGRATION_JSON_ROUTE) {
      this.#sendIntegrationBytes(res, this.developmentIntegration.contractBytes, 'application/json; charset=utf-8', headers);
      return;
    }

    if (req.method === 'GET' && (url.pathname === DEVELOPMENT_INTEGRATION_SDK_ROUTE || url.pathname === '/feedback-sdk.js')) {
      this.#sendIntegrationBytes(res, this.developmentIntegration.sdkBytes, 'text/javascript; charset=utf-8', headers);
      return;
    }

    if (url.pathname.startsWith('/integration/feedback-layer.development@')) {
      throw notFound('Feedback Layer development integration version is unsupported.', 'UNSUPPORTED_INTEGRATION_VERSION');
    }

    if (url.pathname.startsWith('/api/')) {
      await this.#handleApi(req, res, url, headers);
      return;
    }

    if (url.pathname === '/demo' && !this.demoMode) throw notFound('Demo mode is not active.');
    const staticPath = url.pathname === '/demo' ? '/demo.html' : url.pathname;
    await sendStaticFile(res, this.publicDir, staticPath);
  }

  #sendIntegrationBytes(res, body, contentType, headers) {
    res.writeHead(200, {
      ...headers,
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  }


  async #handleApi(req, res, url, headers) {
    const { pathname, searchParams } = url;
    await this.requestFault?.({ req, pathname });
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        status: 'ok',
        version: VERSION,
        time: new Date().toISOString(),
        mode: this.demoMode ? 'demo' : 'normal',
      }, headers);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      const requestedProject = searchParams.get('projectId');
      const authorization = authorizeBootstrap(req, this.registry, requestedProject);
      const token = this.tokens.issue(authorization);
      if (authorization.purpose === 'integration') {
        const project = this.registry.getProject(authorization.projectId);
        sendJson(res, 200, {
          app: { name: 'Feedback Layer', version: VERSION },
          session: token,
          project: { id: project.id, key: project.key, name: project.name },
          limits: { attachmentBytes: MAX_ATTACHMENT_BYTES },
        }, { ...headers, ...corsHeadersFor(req, this.registry, authorization.projectId) });
        return;
      }
      const projects = await Promise.all(this.registry.listProjects().map((project) => this.#projectWithStats(project)));
      sendJson(res, 200, {
        app: { name: 'Feedback Layer', version: VERSION, demoMode: this.demoMode },
        session: token,
        projects,
        allowedValues,
        limits: { attachmentBytes: MAX_ATTACHMENT_BYTES },
      }, { ...headers, ...corsHeadersFor(req, this.registry, authorization.projectId) });
      return;
    }

    const projectId = searchParams.get('projectId');

    if (req.method === 'GET' && pathname === '/api/projects') {
      this.tokens.verify(req, { dashboardOnly: true });
      const projects = await Promise.all(this.registry.listProjects({ includeInactive: true }).map((project) => this.#projectWithStats(project)));
      sendJson(res, 200, { projects }, headers);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/projects/register') {
      this.tokens.verify(req, { dashboardOnly: true });
      const body = await readJsonBody(req);
      const project = await this.registry.registerProject(body);
      const store = await this.#store(project.id);
      sendJson(res, 201, { project: { ...(await this.registry.projectSummary(project.id)), stats: store.stats() } }, headers);
      return;
    }

    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projectMatch && req.method === 'PATCH') {
      this.tokens.verify(req, { dashboardOnly: true });
      const body = await readJsonBody(req);
      const previous = this.registry.getProject(projectMatch[1]);
      const project = this.registry.updateProject(projectMatch[1], body);
      if (!project) throw notFound('Project not found.');
      if (!project.active && this.stores.has(project.id)) {
        this.stores.get(project.id).close();
        this.stores.delete(project.id);
      }
      if (project.active && previous && !previous.active) {
        try {
          await this.#store(project.id);
        } catch {
          this.registry.updateProject(project.id, { active: false });
          throw conflict('Project storage did not pass reactivation checks.', 'PROJECT_REACTIVATION_FAILED');
        }
      }
      sendJson(res, 200, { project: await this.#projectWithStats(project) }, headers);
      return;
    }

    const projectSummaryMatch = /^\/api\/projects\/([^/]+)\/summary$/.exec(pathname);
    if (projectSummaryMatch && req.method === 'GET') {
      this.tokens.verify(req, { projectId: projectSummaryMatch[1] });
      const project = this.registry.getProject(projectSummaryMatch[1]);
      if (!project) throw notFound('Project not found.');
      sendJson(res, 200, { project: await this.#projectWithStats(project) }, headers);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/overview') {
      this.tokens.verify(req, { dashboardOnly: true });
      const projects = [];
      for (const project of this.registry.listProjects()) {
        const summary = await this.#projectWithStats(project);
        if (summary.storageState === 'active') {
          const store = await this.#store(project.id);
          projects.push({ ...summary, activity: store.listActivity(5) });
        } else {
          projects.push({ ...summary, activity: [] });
        }
      }
      const totals = projects.reduce((acc, project) => {
        acc.projects += 1;
        acc.annotations += project.stats?.total || 0;
        acc.pendingReview += project.stats?.pendingReview || 0;
        acc.pendingVerification += project.stats?.pendingVerification || 0;
        acc.staleAnchors += project.stats?.staleAnchors || 0;
        return acc;
      }, { projects: 0, annotations: 0, pendingReview: 0, pendingVerification: 0, staleAnchors: 0 });
      sendJson(res, 200, { totals, projects }, headers);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/doctor') {
      this.tokens.verify(req, { dashboardOnly: true });
      const projects = [];
      for (const project of this.registry.listProjects({ includeInactive: true })) {
        if (!project.active) {
          projects.push({ id: project.id, key: project.key, name: project.name, active: false, storageState: 'inactive', integrity: null });
          continue;
        }
        try {
          const integrity = (await this.#store(project.id)).integrity();
          projects.push({ id: project.id, key: project.key, name: project.name, active: true, storageState: integrity.ok ? 'active' : 'integrity_failed', integrity });
        } catch (error) {
          projects.push({ id: project.id, key: project.key, name: project.name, active: true, storageState: error?.code === 'INTEGRITY_FAILED' ? 'integrity_failed' : 'invalid_storage', integrity: null });
        }
      }
      const registryIntegrity = this.registry.integrity();
      sendJson(res, 200, {
        ok: registryIntegrity.ok && projects.every((project) => !project.active || project.integrity?.ok),
        version: VERSION,
        node: process.version,
        platform: process.platform,
        dataDir: this.dataDir,
        registryPath: this.registry.dbPath,
        registry: registryIntegrity,
        projects,
      }, headers);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId });
      const store = await this.#store(projectId);
      const sessions = store.listSessions({
        status: searchParams.get('status'),
        limit: clampInt(searchParams.get('limit'), 1, 500, 100),
        offset: clampInt(searchParams.get('offset'), 0, 100_000, 0),
      });
      sendJson(res, 200, { sessions }, headers);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sessions') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      const authorization = this.tokens.verify(req, { projectId: targetProjectId, allowIntegration: true });
      const project = await this.registry.projectSummary(targetProjectId);
      if (!project) throw notFound('Project not found.');
      const store = await this.#store(targetProjectId);
      const session = store.createSession({
        ...body,
        branch: authorization.purpose === 'integration' ? project.git.branch : body.branch ?? project.git.branch,
        commitSha: authorization.purpose === 'integration' ? project.git.commitSha : body.commitSha ?? project.git.commitSha,
      });
      this.tokens.claimCaptureSession(authorization, session.id);
      sendJson(res, 201, { session }, headers);
      return;
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionMatch && req.method === 'GET') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId });
      const store = await this.#store(projectId);
      const session = store.getSession(sessionMatch[1]);
      if (!session) throw notFound('Session not found.');
      const annotations = store.listAnnotations({ sessionId: session.id, limit: 500 });
      sendJson(res, 200, { session, annotations }, headers);
      return;
    }

    const sessionCompleteMatch = /^\/api\/sessions\/([^/]+)\/complete$/.exec(pathname);
    if (sessionCompleteMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      const authorization = this.tokens.verify(req, { projectId: targetProjectId, allowIntegration: true });
      const store = await this.#store(targetProjectId);
      if (!this.tokens.ownsCaptureSession(authorization, sessionCompleteMatch[1])) {
        const reclaimable = authorization.purpose === 'integration' && body.captureSessionRequestId &&
          store.captureSessionId(body.captureSessionRequestId) === sessionCompleteMatch[1] && store.getSession(sessionCompleteMatch[1]);
        if (!reclaimable) throw forbidden('Embedded capture scope does not own this session.', 'CAPTURE_SCOPE_DENIED');
        this.tokens.claimCaptureSession(authorization, sessionCompleteMatch[1]);
      }
      const session = store.completeSession(sessionCompleteMatch[1], { status: body.status || 'completed' });
      sendJson(res, 200, { session }, headers);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/annotations') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId });
      const store = await this.#store(projectId);
      const annotations = store.listAnnotations({
        status: searchParams.get('status'),
        kind: searchParams.get('kind'),
        priority: searchParams.get('priority'),
        anchorHealth: searchParams.get('anchorHealth'),
        sessionId: searchParams.get('sessionId'),
        query: searchParams.get('q'),
        limit: clampInt(searchParams.get('limit'), 1, 500, 100),
        offset: clampInt(searchParams.get('offset'), 0, 100_000, 0),
      });
      sendJson(res, 200, { annotations, stats: store.stats() }, headers);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/annotations') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      const authorization = this.tokens.verify(req, { projectId: targetProjectId, allowIntegration: true });
      const store = await this.#store(targetProjectId);
      if (authorization.purpose === 'integration') {
        if ('status' in body && body.status !== 'captured') throw badRequest('Embedded annotations must be captured.');
        if (!body.sessionId || !this.tokens.ownsCaptureSession(authorization, body.sessionId)) {
          const reclaimable = body.sessionId && body.captureSessionRequestId &&
            store.captureSessionId(body.captureSessionRequestId) === body.sessionId && store.getSession(body.sessionId)?.status === 'active';
          if (!reclaimable) throw forbidden('Embedded capture scope does not own this session.', 'CAPTURE_SCOPE_DENIED');
          this.tokens.claimCaptureSession(authorization, body.sessionId);
        }
      }
      const annotation = store.createAnnotation({
        ...body,
        ...(authorization.purpose === 'integration' ? { status: 'captured' } : {}),
      });
      this.tokens.claimCaptureAnnotation(authorization, annotation.id);
      sendJson(res, 201, { annotation }, headers);
      return;
    }

    const annotationMatch = /^\/api\/annotations\/([^/]+)$/.exec(pathname);
    if (annotationMatch && req.method === 'GET') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId });
      const annotation = (await this.#store(projectId)).getAnnotation(annotationMatch[1]);
      if (!annotation) throw notFound('Annotation not found.');
      sendJson(res, 200, { annotation }, headers);
      return;
    }

    if (annotationMatch && req.method === 'PATCH') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId });
      const annotation = (await this.#store(targetProjectId)).updateAnnotation(annotationMatch[1], body);
      sendJson(res, 200, { annotation }, headers);
      return;
    }

    const anchorHistoryMatch = /^\/api\/annotations\/([^/]+)\/(anchor-history|resolution-history|verification-history)$/.exec(pathname);
    if (anchorHistoryMatch && req.method === 'GET') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId, dashboardOnly: true });
      const store = await this.#store(projectId);
      if (!store.getAnnotation(anchorHistoryMatch[1])) throw notFound('Annotation not found.');
      const limit = clampInt(searchParams.get('limit'), 1, 500, 200);
      const history = anchorHistoryMatch[2] === 'anchor-history'
        ? store.listAnchorHistory(anchorHistoryMatch[1], { limit })
        : anchorHistoryMatch[2] === 'resolution-history'
          ? store.listResolutionHistory(anchorHistoryMatch[1], { limit })
          : store.listVerificationHistory(anchorHistoryMatch[1], { limit });
      sendJson(res, 200, { history }, headers);
      return;
    }

    const resolveAnchorMatch = /^\/api\/annotations\/([^/]+)\/resolve-anchor$/.exec(pathname);
    if (resolveAnchorMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
      const resolution = (await this.#store(targetProjectId)).resolveAnnotationAnchor(resolveAnchorMatch[1], body);
      sendJson(res, 200, { resolution }, headers);
      return;
    }

    const challengeMatch = /^\/api\/annotations\/([^/]+)\/resolution-challenges$/.exec(pathname);
    if (challengeMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
      const project = this.registry.getProject(targetProjectId);
      const origin = normalizeExactOrigin(body.origin);
      if (!origin || !project?.active || !project.allowedOrigins.includes(origin)) throw forbidden('Resolution origin is not currently approved.', 'ORIGIN_REVOKED');
      const annotation = (await this.#store(targetProjectId)).getAnnotation(challengeMatch[1]);
      if (!annotation) throw notFound('Annotation not found.');
      const expectedAnchorRevision = Number(body.expectedAnchorRevision ?? annotation.anchor.revision);
      if (expectedAnchorRevision !== annotation.anchor.revision) throw conflict('Anchor changed before the challenge was issued.', 'ANCHOR_REVISION_CONFLICT');
      const challengeId = randomId('resolution_challenge');
      const session = this.tokens.issueResolution({
        projectId: targetProjectId, origin, annotationId: annotation.id,
        anchorRevision: annotation.anchor.revision, challengeId,
      });
      const locator = {
        stableId: annotation.anchor.stableId, applicationAnchor: annotation.anchor.applicationAnchor,
        role: annotation.anchor.role, accessibleName: annotation.anchor.accessibleName,
        componentHint: annotation.anchor.componentHint, textFingerprint: annotation.anchor.textFingerprint,
        attributeFingerprint: annotation.anchor.attributeFingerprint, cssSelector: annotation.anchor.cssSelector,
        domFingerprint: annotation.anchor.domFingerprint,
      };
      sendJson(res, 201, {
        challenge: {
          id: challengeId, projectId: targetProjectId, annotationId: annotation.id,
          anchorRevision: annotation.anchor.revision, origin, expiresAt: session.expiresAt,
          token: session.token, route: annotation.anchor.route || annotation.route, locator,
        },
      }, headers);
      return;
    }

    const challengeCompleteMatch = /^\/api\/resolution-challenges\/([^/]+)\/complete$/.exec(pathname);
    if (challengeCompleteMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      const authorization = this.tokens.verify(req, { projectId: targetProjectId, resolutionOnly: true });
      if (authorization.resolution.challengeId !== challengeCompleteMatch[1]) throw forbidden('Resolution challenge scope does not match.', 'RESOLUTION_SCOPE_DENIED');
      const requestDigest = `sha256:${sha256(Buffer.from(stableStringify({
        candidates: body.candidates || [], route: body.route || null, buildContext: body.buildContext || {},
      })))}`;
      const replay = this.tokens.resolutionReplay(authorization, requestDigest);
      if (replay) {
        sendJson(res, 200, { resolution: replay, replayed: true }, headers);
        return;
      }
      const resolution = (await this.#store(targetProjectId)).resolveAnnotationAnchor(authorization.resolution.annotationId, {
        candidates: body.candidates || [], route: body.route, buildContext: body.buildContext,
        expectedAnchorRevision: authorization.resolution.anchorRevision,
      });
      this.tokens.completeResolution(authorization, requestDigest, resolution);
      sendJson(res, 200, { resolution, replayed: false }, headers);
      return;
    }

    const reanchorWorkflowMatch = /^\/api\/annotations\/([^/]+)\/(reanchor-preview|reanchor-apply)$/.exec(pathname);
    if (reanchorWorkflowMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
      const store = await this.#store(targetProjectId);
      if (reanchorWorkflowMatch[2] === 'reanchor-preview') {
        sendJson(res, 200, { preview: store.reanchorPreview(reanchorWorkflowMatch[1], body) }, headers);
      } else {
        sendJson(res, 200, { annotation: store.reanchorApply(reanchorWorkflowMatch[1], body) }, headers);
      }
      return;
    }

    if (req.method === 'POST' && (pathname === '/api/annotations/merge-preview' || pathname === '/api/annotations/merge-apply')) {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
      const store = await this.#store(targetProjectId);
      const payload = pathname.endsWith('merge-preview') ? { preview: store.mergePreview(body) } : { result: store.mergeApply(body) };
      sendJson(res, 200, payload, headers);
      return;
    }

    const splitWorkflowMatch = /^\/api\/annotations\/([^/]+)\/(split-preview|split-apply)$/.exec(pathname);
    if (splitWorkflowMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
      const store = await this.#store(targetProjectId);
      const payload = splitWorkflowMatch[2] === 'split-preview'
        ? { preview: store.splitPreview(splitWorkflowMatch[1], body) }
        : { result: store.splitApply(splitWorkflowMatch[1], body) };
      sendJson(res, 200, payload, headers);
      return;
    }

    if (req.method === 'POST' && (pathname === '/api/import/preview' || pathname === '/api/import/apply')) {
      const body = await readJsonBody(req, MAX_IMPORT_BODY_BYTES, IMPORT_JSON_LIMITS);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId || !body.document) throw badRequest('projectId and document are required.');
      this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
      const store = await this.#store(targetProjectId);
      const payload = pathname.endsWith('/preview')
        ? { preview: store.importPreview(body.document) }
        : { result: await store.importApply(body.document, body) };
      sendJson(res, 200, payload, headers);
      return;
    }

    const attachmentControlMatch = /^\/api\/annotations\/([^/]+)\/attachments\/([^/]+)\/controls$/.exec(pathname);
    if (attachmentControlMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
      const controls = (await this.#store(targetProjectId)).setAttachmentControls(attachmentControlMatch[1], attachmentControlMatch[2], body);
      sendJson(res, 200, { controls }, headers);
      return;
    }

    const providerMatch = /^\/api\/promotion-providers\/([^/]+)$/.exec(pathname);
    if (providerMatch && req.method === 'GET') {
      this.tokens.verify(req, { dashboardOnly: true });
      sendJson(res, 200, { readiness: this.promotions.readiness(providerMatch[1]) }, headers);
      return;
    }

    const promotionMatch = /^\/api\/annotations\/([^/]+)\/promotion\/([^/]+)\/(preview|confirm)$/.exec(pathname);
    const promotionRecordMatch = /^\/api\/promotions\/([^/]+)\/(refresh|unlink)$/.exec(pathname);
    if ((promotionMatch || promotionRecordMatch) && req.method === 'POST') {
      // Check owner authority before parsing any annotation-derived provider input.
      this.tokens.verify(req, { dashboardOnly: true });
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (typeof targetProjectId !== 'string' || !targetProjectId || targetProjectId.length > 160 || body.projectId && projectId && body.projectId !== projectId) throw badRequest('One exact projectId is required.');
      let store;
      const assertAuthority = () => {
        this.tokens.verify(req, { projectId: targetProjectId, dashboardOnly: true });
        if (!this.registry.getProject(targetProjectId)?.active) throw forbidden('Project is inactive.');
        if (store && this.stores.get(targetProjectId) !== store) throw forbidden('Project storage was reopened.');
      };
      assertAuthority();
      store = await this.#store(targetProjectId);
      if (promotionMatch) {
        const [, annotationId, providerId, action] = promotionMatch;
        const result = await store.withOpenConnection(() => this.promotions[action](store, targetProjectId, annotationId, providerId, body, assertAuthority));
        sendJson(res, 200, { [action === 'preview' ? 'preview' : 'promotion']: result }, headers);
      } else {
        const [, promotionId, action] = promotionRecordMatch;
        const promotion = await store.withOpenConnection(() => this.promotions[action](store, targetProjectId, promotionId, assertAuthority));
        sendJson(res, 200, { promotion }, headers);
      }
      return;
    }

    const annotationActionMatch = /^\/api\/annotations\/([^/]+)\/(notes|verify|reopen|reanchor|promotions)$/.exec(pathname);
    if (annotationActionMatch && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId: targetProjectId });
      const store = await this.#store(targetProjectId);
      const [annotationId, action] = [annotationActionMatch[1], annotationActionMatch[2]];
      if (action === 'notes') sendJson(res, 201, { note: store.addNote(annotationId, body) }, headers);
      if (action === 'verify') sendJson(res, 200, { annotation: store.verifyAnnotation(annotationId, body) }, headers);
      if (action === 'reopen') sendJson(res, 200, { annotation: store.reopenAnnotation(annotationId, body) }, headers);
      if (action === 'reanchor') sendJson(res, 200, { annotation: store.updateAnchor(annotationId, body.anchor || body) }, headers);
      if (action === 'promotions') sendJson(res, 201, { promotion: store.createPromotion(annotationId, body) }, headers);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/attachments') {
      const body = await readJsonBody(req, MAX_ATTACHMENT_BASE64_CHARS + 64 * 1024, ATTACHMENT_JSON_LIMITS);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId || !body.annotationId) throw badRequest('projectId and annotationId are required.');
      const authorization = this.tokens.verify(req, { projectId: targetProjectId, allowIntegration: true });
      const store = await this.#store(targetProjectId);
      if (!this.tokens.ownsCaptureAnnotation(authorization, body.annotationId)) {
        const reclaimable = authorization.purpose === 'integration' && body.captureRequestId &&
          store.captureAnnotationId(body.captureRequestId) === body.annotationId && store.getAnnotation(body.annotationId);
        if (!reclaimable) throw forbidden('Embedded capture scope does not own this annotation.', 'CAPTURE_SCOPE_DENIED');
        this.tokens.claimCaptureAnnotation(authorization, body.annotationId);
      }
      const mediaType = String(body.mediaType || 'application/octet-stream').toLowerCase();
      const { buffer } = validateAttachmentContent({ dataBase64: body.dataBase64, mediaType });
      const attachment = await store.addAttachment(body.annotationId, {
        filename: body.filename || 'attachment',
        mediaType,
        buffer,
      });
      sendJson(res, 201, { attachment }, headers);
      return;
    }

    const attachmentMatch = /^\/api\/attachments\/([^/]+)$/.exec(pathname);
    if (attachmentMatch && req.method === 'GET') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId });
      const attachment = await (await this.#store(projectId)).getAttachment(attachmentMatch[1]);
      if (!attachment) throw notFound('Attachment not found.');
      const body = attachment.body;
      res.writeHead(200, {
        ...headers,
        'Content-Type': attachment.mediaType,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'Content-Disposition': `inline; filename="${attachment.filename.replaceAll('"', '')}"`,
      });
      res.end(body);
      return;
    }

    const annotationExportMatch = /^\/api\/exports\/annotation\/([^/]+)$/.exec(pathname);
    if (annotationExportMatch && req.method === 'GET') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId });
      const project = this.registry.getProject(projectId);
      const annotation = (await this.#store(projectId)).getAnnotation(annotationExportMatch[1]);
      if (!annotation) throw notFound('Annotation not found.');
      const format = searchParams.get('format') || 'markdown';
      if (format === 'json') {
        sendText(res, 200, `${JSON.stringify(annotationToJson(project, annotation), null, 2)}\n`, 'application/json; charset=utf-8', {
          ...headers,
          ...downloadHeaders(`${annotation.displayId}.json`, 'application/json; charset=utf-8'),
        });
      } else {
        sendText(res, 200, annotationToMarkdown(project, annotation), 'text/markdown; charset=utf-8', {
          ...headers,
          ...downloadHeaders(`${annotation.displayId}.md`, 'text/markdown; charset=utf-8'),
        });
      }
      return;
    }

    const sessionExportMatch = /^\/api\/exports\/session\/([^/]+)$/.exec(pathname);
    if (sessionExportMatch && req.method === 'GET') {
      if (!projectId) throw badRequest('projectId is required.');
      this.tokens.verify(req, { projectId });
      const project = this.registry.getProject(projectId);
      const store = await this.#store(projectId);
      const session = store.getSession(sessionExportMatch[1]);
      if (!session) throw notFound('Session not found.');
      const annotations = store.listAnnotations({ sessionId: session.id, limit: 500 }).map((item) => store.getAnnotation(item.id));
      const format = searchParams.get('format') || 'markdown';
      if (format === 'json') {
        sendText(res, 200, `${JSON.stringify(sessionToJson(project, session, annotations), null, 2)}\n`, 'application/json; charset=utf-8', {
          ...headers,
          ...downloadHeaders(`feedback-session-${session.id}.json`, 'application/json; charset=utf-8'),
        });
      } else {
        sendText(res, 200, sessionToMarkdown(project, session, annotations), 'text/markdown; charset=utf-8', {
          ...headers,
          ...downloadHeaders(`feedback-session-${session.id}.md`, 'text/markdown; charset=utf-8'),
        });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/exports/codex') {
      const body = await readJsonBody(req);
      const targetProjectId = body.projectId || projectId;
      if (!targetProjectId || !Array.isArray(body.annotationIds) || body.annotationIds.length === 0) {
        throw badRequest('projectId and annotationIds are required.');
      }
      this.tokens.verify(req, { projectId: targetProjectId });
      const project = this.registry.getProject(targetProjectId);
      const store = await this.#store(targetProjectId);
      const annotations = body.annotationIds.slice(0, 100).map((id) => store.getAnnotation(id));
      if (annotations.some((item) => !item)) throw notFound('One or more annotations were not found.');
      const handoff = codexHandoff(project, annotations);
      sendText(res, 200, `${JSON.stringify(handoff, null, 2)}\n`, 'application/json; charset=utf-8', {
        ...headers,
        ...downloadHeaders(`feedback-codex-handoff-${project.key}.json`, 'application/json; charset=utf-8'),
      });
      return;
    }

    throw notFound('API route not found.');
  }
}
