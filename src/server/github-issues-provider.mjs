import { PromotionProviderFailure } from './promotion-contract.mjs';
import { redactPromotionText } from './promotion-renderer.mjs';

const CANONICAL_OWNER = 'nobodyproduction5885';

const MESSAGES = Object.freeze({
  UNCONFIGURED: 'GitHub credential is not configured for this process.',
  DESTINATION: 'Select an exact nobodyproduction5885-owned GitHub repository; external owners, aliases and redirects are not accepted.',
  DISABLED: 'The selected repository cannot accept issues.',
  LABEL: 'A selected label does not exactly match a label in this repository.',
  AUTHENTICATION: 'GitHub authentication failed.',
  PERMISSION: 'GitHub denied permission for this operation.',
  NOT_FOUND: 'GitHub repository or issue is missing or inaccessible.',
  CONFLICT: 'GitHub reported a conflict.',
  VALIDATION: 'GitHub rejected the issue payload.',
  RATE_LIMIT: 'GitHub rate limit reached; wait before retrying.',
  UNAVAILABLE: 'GitHub is temporarily unavailable.',
  TIMEOUT: 'GitHub request timed out.',
  NETWORK: 'GitHub connection failed.',
  INVALID_RESPONSE: 'GitHub returned an invalid or oversized response.',
  LOOKUP_LIMIT: 'Marker lookup exceeded its bounded window; creation is blocked.',
  DUPLICATE: 'Multiple GitHub issues contain this marker; owner reconciliation is required.',
});

export class GitHubFailure extends PromotionProviderFailure {
  constructor(kind, options = {}) { super(`GITHUB_${kind}`, MESSAGES[kind], options); }
}

export function normalizeGitHubDestination(value) {
  if (typeof value !== 'string' || value.length > 140) throw new GitHubFailure('DESTINATION');
  const normalized = value.trim().toLowerCase();
  const parts = normalized.split('/');
  if (parts.length !== 2 || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(parts[0])
    || parts[0].includes('--') || !/^[a-z0-9_.-]{1,100}$/.test(parts[1])
    || ['.', '..'].includes(parts[1]) || parts[1].endsWith('.git')
    || parts[0] !== CANONICAL_OWNER.toLowerCase()) throw new GitHubFailure('DESTINATION');
  return normalized;
}

export function normalizeGitHubLabels(value = []) {
  if (!Array.isArray(value) || value.length > 10 || value.some((label) => typeof label !== 'string'
    || !label.trim() || label !== label.trim() || label.length > 50 || /[\u0000-\u001f\u007f]/.test(label))) throw new GitHubFailure('LABEL');
  return [...new Set(value)].sort();
}

function statusFailure(status, headers, now) {
  const retry = headers.get('retry-after');
  const rate = status === 429 || (status === 403 && (retry !== null || headers.get('x-ratelimit-remaining') === '0'));
  if (rate) {
    const reset = Number(headers.get('x-ratelimit-reset'));
    const seconds = retry !== null ? Number(retry) : reset > 0 ? Math.ceil(reset - now / 1000) : 60;
    const bounded = Number.isFinite(seconds) && seconds >= 0 && seconds <= 86400;
    return new GitHubFailure('RATE_LIMIT', { retryable: bounded, retryAfterSeconds: bounded ? Math.max(1, Math.ceil(seconds)) : 86400 });
  }
  const kind = ({ 401: 'AUTHENTICATION', 403: 'PERMISSION', 404: 'NOT_FOUND', 409: 'CONFLICT', 422: 'VALIDATION' })[status];
  return new GitHubFailure(kind || (status >= 500 ? 'UNAVAILABLE' : status >= 300 && status < 400 ? 'DESTINATION' : 'INVALID_RESPONSE'),
    { retryable: status >= 500, retryAfterSeconds: status >= 500 ? 30 : 0, uncertain: status >= 500 });
}

// transport has the Fetch signature. Only trusted process construction can inject it.
// No user-supplied URL, headers, token, or transport configuration is accepted.
export class GitHubIssuesProvider {
  #credential;
  #transport;
  #now;
  #timeoutMs;
  id = 'github-issues';
  version = '1';
  configurationId = 'github.com/rest-2022-11-28/lookup-300/response-1048576';

  constructor({ credential = '', transport = globalThis.fetch, now = Date.now, timeoutMs = 10000 } = {}) {
    this.#credential = typeof credential === 'string' && /^[\x21-\x7e]{1,512}$/.test(credential) ? credential : '';
    this.#transport = transport;
    this.#now = now;
    this.#timeoutMs = Math.max(1, Math.min(10000, timeoutMs));
  }

  readiness() {
    return { provider: this.id, version: this.version, credential: this.#credential ? 'configured' : 'unconfigured',
      writeEnabled: Boolean(this.#credential), permission: 'unverified_until_request', maxLookupIssues: 300,
      automaticRetries: 0, maxCreateAttempts: 3 };
  }

  redact(value, limit) { return redactPromotionText(value, this.#credential, limit); }
  normalizeDestination(value) {
    const destination = normalizeGitHubDestination(value);
    if (this.redact(destination, 140) !== destination) throw new GitHubFailure('DESTINATION');
    return destination;
  }
  normalizeLabels(value) {
    const labels = normalizeGitHubLabels(value);
    if (labels.some((label) => this.redact(label, 50) !== label)) throw new GitHubFailure('LABEL');
    return labels;
  }

  async #request(route, { method = 'GET', payload } = {}) {
    if (!this.#credential) throw new GitHubFailure('UNCONFIGURED');
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new GitHubFailure('TIMEOUT', { retryable: true, retryAfterSeconds: 30, uncertain: method === 'POST' })); }, this.#timeoutMs);
    });
    const request = async () => {
      try {
        const response = await this.#transport(`https://api.github.com${route}`, {
          method, redirect: 'manual', signal: controller.signal,
          headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Feedback-Layer', Authorization: `Bearer ${this.#credential}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
          body: payload ? JSON.stringify(payload) : undefined,
        });
        if (response.status !== (method === 'POST' ? 201 : 200)) {
          // Never read/log upstream error bodies, links, request IDs, or arbitrary headers.
          await response.body?.cancel().catch(() => {});
          throw statusFailure(response.status, response.headers, this.#now());
        }
        const reader = response.body?.getReader();
        if (!reader) throw new GitHubFailure('INVALID_RESPONSE');
        let size = 0;
        const chunks = [];
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 1048576) throw new GitHubFailure('INVALID_RESPONSE');
            chunks.push(value);
          }
          return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } finally { await reader.cancel().catch(() => {}); }
      } catch (error) {
        const failure = error instanceof GitHubFailure ? error : new GitHubFailure(
          error?.name === 'AbortError' || error?.name === 'TimeoutError' ? 'TIMEOUT' : error instanceof SyntaxError || error instanceof TypeError && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'INVALID_RESPONSE' : 'NETWORK',
          { retryable: true, retryAfterSeconds: 30 });
        // A malformed success or lost connection may conceal a completed POST.
        if (method === 'POST' && ['GITHUB_INVALID_RESPONSE', 'GITHUB_NETWORK', 'GITHUB_TIMEOUT', 'GITHUB_UNAVAILABLE'].includes(failure.code)) failure.uncertain = true;
        else if (method !== 'POST') failure.uncertain = false;
        throw failure;
      }
    };
    try { return await Promise.race([request(), timeout]); }
    finally { clearTimeout(timer); }
  }

  async validateDestination(destination, labels = [], { forWrite = true } = {}) {
    const exact = this.normalizeDestination(destination);
    const selected = this.normalizeLabels(labels);
    for (const label of selected) {
      const result = await this.#request(`/repos/${exact}/labels/${encodeURIComponent(label)}`);
      if (result?.name !== label) throw new GitHubFailure('LABEL');
    }
    // Repository identity and write readiness are the last remote facts read.
    const repo = await this.#request(`/repos/${exact}`);
    // Numeric identity and full_name alone cannot establish canonical ownership.
    // Reject missing, moved, renamed, redirected and internally inconsistent metadata.
    if (!Number.isSafeInteger(repo?.id) || repo.id <= 0
      || repo?.owner?.login !== CANONICAL_OWNER
      || repo.owner.id !== 372019000 || repo.owner.type !== 'User'
      || typeof repo.name !== 'string' || repo.name.toLowerCase() !== exact.split('/')[1]
      || repo.full_name !== `${CANONICAL_OWNER}/${repo.name}`
      || repo.full_name.toLowerCase() !== exact) throw new GitHubFailure('DESTINATION');
    if (forWrite && (repo.archived !== false || repo.disabled !== false || repo.has_issues !== true)) throw new GitHubFailure('DISABLED');
    return { destination: exact, repositoryId: repo.id, labels: selected };
  }

  #issue(destination, value, expectedNumber) {
    if (!value || value.pull_request || !Number.isSafeInteger(value.id) || value.id <= 0 || !Number.isSafeInteger(value.number) || value.number <= 0
      || expectedNumber && value.number !== expectedNumber || !['open', 'closed'].includes(value.state)
      || typeof value.html_url !== 'string' || value.html_url.toLowerCase() !== `https://github.com/${destination}/issues/${value.number}`
      || typeof value.updated_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value.updated_at) || !Number.isFinite(Date.parse(value.updated_at))) throw new GitHubFailure('INVALID_RESPONSE');
    return { id: value.id, number: value.number, url: `https://github.com/${destination}/issues/${value.number}`, state: value.state, updatedAt: value.updated_at };
  }

  async findMarker(destination, marker) {
    const exact = this.normalizeDestination(destination);
    const matches = new Map();
    for (let page = 1; page <= 3; page++) {
      const issues = await this.#request(`/repos/${exact}/issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`);
      if (!Array.isArray(issues) || issues.length > 100) throw new GitHubFailure('INVALID_RESPONSE');
      for (const item of issues) {
        if (item && !item.pull_request && typeof item.body === 'string' && item.body.split(/\r?\n/).includes(marker)) {
          const issue = this.#issue(exact, item);
          matches.set(issue.id, issue);
        }
      }
      if (matches.size > 1) throw new GitHubFailure('DUPLICATE');
      if (issues.length < 100) return [...matches.values()][0] || null;
    }
    throw new GitHubFailure('LOOKUP_LIMIT');
  }

  async create(destination, payload, { expectedRepositoryId, claimDispatch = () => true } = {}) {
    const exact = this.normalizeDestination(destination);
    const reviewedPayload = structuredClone(payload);
    const selected = await this.validateDestination(exact, reviewedPayload?.labels);
    if (expectedRepositoryId !== undefined && selected.repositoryId !== expectedRepositoryId) {
      throw new GitHubFailure('DESTINATION');
    }
    // The service synchronously authorizes and records intent here. Only an
    // explicit true may dispatch, with no await between the claim and transport.
    if (claimDispatch() !== true) return null;
    const result = await this.#request(`/repos/${exact}/issues`, { method: 'POST', payload: reviewedPayload });
    try { return this.#issue(exact, result); }
    catch { throw new GitHubFailure('INVALID_RESPONSE', { uncertain: true }); }
  }

  async refresh(destination, issue) {
    const exact = this.normalizeDestination(destination);
    const result = this.#issue(exact, await this.#request(`/repos/${exact}/issues/${issue.number}`), issue.number);
    if (result.id !== issue.id) throw new GitHubFailure('INVALID_RESPONSE');
    return result;
  }
}
