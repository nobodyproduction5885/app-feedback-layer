import { randomBytes } from 'node:crypto';
import { isLoopbackAddress, isLoopbackHostname, requestOrigin, serviceOrigin } from './utils.mjs';
import { forbidden as publicForbidden } from './errors.mjs';

function forbidden(message, code = 'FORBIDDEN') {
  return publicForbidden(message, code);
}

export function assertLoopbackRequest(req) {
  const hostHeader = String(req.headers.host || '');
  if (!hostHeader || /[\s,/\\]/.test(hostHeader) || hostHeader.includes('@')) throw forbidden('Invalid Host header.');
  let hostname;
  try {
    hostname = new URL(`http://${hostHeader || '127.0.0.1'}`).hostname;
  } catch {
    throw forbidden('Invalid Host header.');
  }
  if (!isLoopbackHostname(hostname)) throw forbidden('Feedback Layer accepts loopback requests only.');
  if (!isLoopbackAddress(req.socket?.remoteAddress)) throw forbidden('Feedback Layer accepts loopback sockets only.');
}

export function baseSecurityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-site',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  };
}

const INTEGRATION_STATE_FAILURES = new Set([
  'ORIGIN_MISMATCH',
  'ORIGIN_REVOKED',
  'PROJECT_DISABLED',
]);

function crossOriginHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

export function corsPreflightHeadersFor(req) {
  const origin = requestOrigin(req);
  return origin ? crossOriginHeaders(origin) : {};
}

export function corsFailureHeadersFor(req, code) {
  if (!INTEGRATION_STATE_FAILURES.has(code)) return {};
  const origin = requestOrigin(req);
  return origin ? crossOriginHeaders(origin) : {};
}

export class TokenManager {
  constructor({ ttlMs = 12 * 60 * 60 * 1000, integrationTtlMs = 15 * 60 * 1000, resolutionTtlMs = 2 * 60 * 1000 } = {}) {
    this.ttlMs = ttlMs;
    this.integrationTtlMs = integrationTtlMs;
    this.resolutionTtlMs = resolutionTtlMs;
    this.tokens = new Map();
  }

  issue({ projectId = null, origin = null, purpose = 'dashboard', resolution = null } = {}) {
    if (!['dashboard', 'integration', 'resolution'].includes(purpose)) throw forbidden('Invalid token purpose.');
    if (purpose === 'integration' && (!projectId || !origin)) throw forbidden('Integration tokens require a project and origin.');
    if (purpose === 'resolution' && (!projectId || !origin || !resolution?.annotationId || !resolution?.challengeId || !Number.isInteger(resolution?.anchorRevision))) {
      throw forbidden('Resolution tokens require one project, origin, annotation, anchor revision, and challenge.');
    }
    this.#prune();
    const token = randomBytes(32).toString('base64url');
    const ttl = purpose === 'integration' ? this.integrationTtlMs : purpose === 'resolution' ? this.resolutionTtlMs : this.ttlMs;
    this.tokens.set(token, {
      projectId,
      origin,
      purpose,
      expiresAt: Date.now() + ttl,
      captureSessions: new Set(),
      captureAnnotations: new Set(),
      resolution: resolution ? { ...resolution, completedDigest: null, completedResult: null } : null,
    });
    return { token, expiresAt: new Date(Date.now() + ttl).toISOString(), projectId, purpose };
  }

  verify(req, { projectId = null, dashboardOnly = false, integrationOnly = false, resolutionOnly = false, allowIntegration = false, registry = null } = {}) {
    const authorization = String(req.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) throw forbidden('A valid Feedback Layer session token is required.', 'AUTH_TOKEN_MISSING');
    const record = this.tokens.get(match[1]);
    if (!record) throw forbidden('Feedback Layer session token is invalid.', 'AUTH_TOKEN_INVALID');
    if (record.expiresAt <= Date.now()) {
      this.tokens.delete(match[1]);
      throw forbidden('Feedback Layer session token expired.', 'AUTH_TOKEN_EXPIRED');
    }

    const origin = requestOrigin(req);
    const exactRequestOrigin = origin || serviceOrigin(req);
    if (record.purpose === 'dashboard' && origin && origin !== serviceOrigin(req)) throw forbidden('Dashboard sessions require the service origin.', 'ORIGIN_MISMATCH');
    if (record.origin && record.origin !== exactRequestOrigin) throw forbidden('Session token origin does not match this request.', 'ORIGIN_MISMATCH');
    if (dashboardOnly && record.purpose !== 'dashboard') throw forbidden('This operation requires a dashboard session.');
    if (integrationOnly && record.purpose !== 'integration') throw forbidden('This operation requires an embedded capture session.');
    if (resolutionOnly && record.purpose !== 'resolution') throw forbidden('This operation requires a resolution challenge.');
    if (record.purpose === 'integration' && !allowIntegration) throw forbidden('Embedded sessions are capture-only.');
    if (record.purpose === 'resolution' && !resolutionOnly) throw forbidden('Resolution sessions are limited to one challenge.');
    if (projectId && record.projectId && record.projectId !== projectId) throw forbidden('Session token is not authorized for this project.');
    const currentRegistry = registry || this.registry;
    if (['integration', 'resolution'].includes(record.purpose) && currentRegistry) {
      const project = currentRegistry.getProject(record.projectId);
      if (!project) throw forbidden('Embedded project is no longer registered.', 'PROJECT_DISABLED');
      if (!project.active) throw forbidden('Embedded project is disabled.', 'PROJECT_DISABLED');
      if (!project.allowedOrigins.includes(record.origin)) throw forbidden('Embedded origin access has been revoked.', 'ORIGIN_REVOKED');
    }
    return record;
  }

  issueResolution({ projectId, origin, annotationId, anchorRevision, challengeId }) {
    return this.issue({ projectId, origin, purpose: 'resolution', resolution: { annotationId, anchorRevision, challengeId } });
  }

  resolutionReplay(record, digest) {
    if (!record?.resolution?.completedDigest) return null;
    if (record.resolution.completedDigest !== digest) throw forbidden('Resolution challenge was already completed with different evidence.', 'RESOLUTION_REPLAY_CONFLICT');
    return record.resolution.completedResult;
  }

  completeResolution(record, digest, result) {
    if (record?.purpose !== 'resolution') throw forbidden('Resolution challenge is invalid.');
    record.resolution.completedDigest = digest;
    record.resolution.completedResult = result;
  }

  claimCaptureSession(record, sessionId) {
    if (record?.purpose === 'integration') record.captureSessions.add(sessionId);
  }

  claimCaptureAnnotation(record, annotationId) {
    if (record?.purpose === 'integration') record.captureAnnotations.add(annotationId);
  }

  ownsCaptureSession(record, sessionId) {
    return record?.purpose !== 'integration' || record.captureSessions.has(sessionId);
  }

  ownsCaptureAnnotation(record, annotationId) {
    return record?.purpose !== 'integration' || record.captureAnnotations.has(annotationId);
  }

  #prune() {
    const now = Date.now();
    for (const [token, record] of this.tokens.entries()) {
      if (record.expiresAt <= now) this.tokens.delete(token);
    }
  }
}

export function authorizeBootstrap(req, registry, projectId = null) {
  const origin = requestOrigin(req);
  const ownOrigin = serviceOrigin(req);
  if (req.headers.origin && !origin) throw forbidden('Origin must be an exact HTTP(S) origin.');

  const isServiceOrigin = !origin || origin === ownOrigin || origin === ownOrigin.replace('127.0.0.1', 'localhost') || origin === ownOrigin.replace('localhost', '127.0.0.1');
  if (isServiceOrigin) {
    if (!projectId) return { allowed: true, purpose: 'dashboard', projectId: null, origin: origin || null };
    const project = registry.getProject(projectId);
    const integrationOrigin = origin || ownOrigin;
    if (!project || !project.active) throw forbidden('Project is not registered or active.', 'PROJECT_DISABLED');
    if (!project.allowedOrigins.includes(integrationOrigin)) throw forbidden('Origin is not approved for this project.', 'ORIGIN_REVOKED');
    return { allowed: true, purpose: 'integration', projectId: project.id, origin: integrationOrigin };
  }

  if (!projectId) throw forbidden('External integrations must identify a registered project.');
  const project = registry.getProject(projectId);
  if (!project || !project.active) throw forbidden('Project is not registered or active.', 'PROJECT_DISABLED');
  if (!project.allowedOrigins.includes(origin)) throw forbidden('Origin is not approved for this project.', 'ORIGIN_REVOKED');
  return { allowed: true, purpose: 'integration', projectId: project.id, origin };
}

export function corsHeadersFor(req, registry, projectId = null) {
  const origin = requestOrigin(req);
  if (!origin) return {};
  const ownOrigin = serviceOrigin(req);
  if (origin === ownOrigin || origin === ownOrigin.replace('127.0.0.1', 'localhost') || origin === ownOrigin.replace('localhost', '127.0.0.1')) {
    return crossOriginHeaders(origin);
  }

  const project = projectId ? registry.getProject(projectId) : registry.listProjects().find((item) => item.allowedOrigins.includes(origin));
  if (project?.allowedOrigins.includes(origin)) {
    return crossOriginHeaders(origin);
  }
  return {};
}
