import { randomBytes } from 'node:crypto';
import { badRequest, conflict, notFound, PublicError } from './errors.mjs';
import { PromotionProviderFailure } from './promotion-contract.mjs';
import { builtinPromotionRenderer } from './promotion-renderer.mjs';
import { sha256, stableStringify } from './utils.mjs';

const digest = (value) => sha256(Buffer.from(stableStringify(value)));
const REVIEWED = new Set(['reviewed', 'resolved', 'verified']);
const stale = () => conflict('Promotion confirmation is stale. Generate and review a new preview.', 'PROMOTION_PREVIEW_STALE');

// Common protocol: readiness, preview (including exact destination validation),
// confirm, refresh, unlink. Providers own transport/projection, never SQLite or auth.
export class PromotionService {
  #providers;
  #renderer;
  #now;
  #previews = new Map();
  #busy = new Set();

  constructor({ providers = [], renderer = builtinPromotionRenderer, now = Date.now } = {}) {
    this.#providers = new Map(providers.map((provider) => [provider.id, provider]));
    this.#renderer = renderer;
    this.#now = now;
  }

  #provider(id) {
    const provider = this.#providers.get(id);
    if (!provider) throw badRequest('Promotion provider is unsupported.', 'PROMOTION_PROVIDER_UNSUPPORTED');
    return provider;
  }

  readiness(id) { return this.#provider(id).readiness(); }

  #configuration(provider) {
    return digest({ provider: provider.id, version: provider.version, configurationId: provider.configurationId,
      renderer: { id: this.#renderer.id, version: this.#renderer.version, slot: this.#renderer.slot } });
  }

  #annotation(store, id) {
    const annotation = store.getAnnotation(id);
    if (!annotation) throw notFound('Annotation not found.');
    if (!REVIEWED.has(annotation.status)) throw conflict('Review the annotation before promotion.', 'PROMOTION_REVIEW_REQUIRED');
    return annotation;
  }

  #render(provider, annotation, labels, marker) {
    const fields = Object.fromEntries(['title', 'observation', 'desiredOutcome', 'whyItMatters', 'priority', 'displayId']
      .map((name) => [name, provider.redact(annotation[name], name === 'title' ? 160 : 2000)]));
    fields.constraints = annotation.constraints.slice(0, 10).map((value) => provider.redact(value, 500));
    const payload = this.#renderer.render(fields, labels, marker);
    if (typeof payload?.title !== 'string' || !payload.title || payload.title.length > 160
      || typeof payload.body !== 'string' || payload.body.length > 14000
      || payload.body.split('\n').filter((line) => line === marker).length !== 1
      || stableStringify(payload.labels) !== stableStringify(labels)
      || provider.redact(payload.title, 160) !== payload.title || provider.redact(payload.body, 14000) !== payload.body) {
      throw badRequest('Promotion renderer returned an unsafe payload.', 'PROMOTION_RENDERER_INVALID');
    }
    return { title: payload.title, body: payload.body, labels: [...labels] };
  }

  #auditFailure(store, annotationId, error) {
    const safe = error instanceof PublicError ? error : badRequest('Promotion operation could not complete.', 'PROMOTION_INTERNAL_FAILURE');
    store.promotionEvent(annotationId, 'failure', { code: safe.code });
    return safe;
  }

  async #locked(key, action) {
    if (this.#busy.has(key)) throw conflict('A promotion operation is already in progress. Retry after it completes.', 'PROMOTION_BUSY');
    this.#busy.add(key);
    try { return await action(); }
    finally { this.#busy.delete(key); }
  }

  async preview(store, projectId, annotationId, providerId, input, assertAuthority = () => {}) {
    const provider = this.#provider(providerId);
    try {
      const annotation = this.#annotation(store, annotationId);
      const destination = provider.normalizeDestination(input.destination);
      const labels = provider.normalizeLabels(input.labels);
      const selected = await provider.validateDestination(destination, labels);
      assertAuthority();
      if (this.#annotation(store, annotationId).revision !== annotation.revision) throw stale();
      const markerKey = digest({ provider: providerId, projectId, annotationId, destination });
      const marker = `<!-- feedback-layer-promotion:${markerKey} -->`;
      const payload = this.#render(provider, annotation, labels, marker);
      const identity = { contract: 'feedback-promotion@1', provider: providerId, providerVersion: provider.version,
        configurationDigest: this.#configuration(provider), projectId, annotationId, annotationRevision: annotation.revision,
        destination, repositoryId: selected.repositoryId, labels, markerKey, marker, payloadDigest: digest(payload) };
      const issuedAt = this.#now();
      const preview = { ...identity, payload, issuedAt, expiresAt: issuedAt + 300000 };
      preview.previewDigest = digest(preview);
      const confirmationToken = randomBytes(32).toString('hex');
      for (const [key, value] of this.#previews) if (value.expiresAt <= issuedAt) this.#previews.delete(key);
      if (this.#previews.size >= 500) this.#previews.delete(this.#previews.keys().next().value);
      this.#previews.set(confirmationToken, preview);
      store.promotionEvent(annotationId, 'preview', { ...identity, issuedAt, expiresAt: preview.expiresAt, previewDigest: preview.previewDigest });
      return { ...structuredClone(preview), confirmationToken };
    } catch (error) { throw this.#auditFailure(store, annotationId, error); }
  }

  #confirmation(store, projectId, annotationId, provider, input) {
    const preview = this.#previews.get(input.confirmationToken);
    if (!preview || input.confirmed !== true || preview.projectId !== projectId || preview.annotationId !== annotationId
      || preview.provider !== provider.id || preview.expiresAt <= this.#now() || preview.issuedAt > this.#now()
      || preview.configurationDigest !== this.#configuration(provider) || input.previewDigest !== preview.previewDigest
      || input.payloadDigest !== preview.payloadDigest || digest(preview.payload) !== preview.payloadDigest || input.annotationRevision !== preview.annotationRevision
      || input.destination !== preview.destination || this.#annotation(store, annotationId).revision !== preview.annotationRevision) throw stale();
    if (Object.hasOwn(input, 'payload') && digest(input.payload) !== preview.payloadDigest) throw stale();
    if (Object.hasOwn(input, 'labels') && stableStringify(input.labels) !== stableStringify(preview.labels)) throw stale();
    if (digest(this.#render(provider, this.#annotation(store, annotationId), preview.labels, preview.marker)) !== preview.payloadDigest) throw stale();
    return preview;
  }

  async confirm(store, projectId, annotationId, providerId, input, assertAuthority = () => {}) {
    const provider = this.#provider(providerId);
    try {
      const preview = this.#confirmation(store, projectId, annotationId, provider, input);
      return await this.#locked(`${projectId}:${preview.markerKey}`, async () => {
        const { payload, issuedAt, expiresAt, previewDigest, ...identity } = preview;
        const requestDigest = digest(identity);
        const assertCurrent = () => {
          assertAuthority();
          this.#confirmation(store, projectId, annotationId, provider, input);
        };
        const prepare = (found, dispatch = false) => store.prepareProviderPromotion(annotationId, input.idempotencyKey,
          requestDigest, identity, this.#now(), { found, dispatch, assertCurrent });
        const promotion = store.providerPromotionReceipt(input.idempotencyKey, requestDigest) || store.findProviderPromotion(preview.markerKey);
        store.promotionEvent(annotationId, 'confirmation', { previewDigest, payloadDigest: preview.payloadDigest, destination: preview.destination });
        if (promotion && ['promoted', 'unlinked'].includes(promotion.status)) {
          return prepare(null).promotion;
        }
        if (promotion?.preview.retryNotBefore > this.#now()) throw conflict('Wait until the recorded retry time before retrying.', 'PROMOTION_RETRY_WAIT');
        const selected = await provider.validateDestination(preview.destination, preview.labels);
        if (selected.repositoryId !== preview.repositoryId) throw stale();
        const found = await provider.findMarker(preview.destination, preview.marker);
        let claim = prepare(found);
        if (claim) return claim.promotion;
        try {
          const issue = await provider.create(preview.destination, payload, {
            expectedRepositoryId: preview.repositoryId,
            claimDispatch() {
              claim = prepare(null, true);
              return claim.dispatch;
            },
          });
          if (!claim.dispatch) return claim.promotion;
          return store.updateProviderPromotion(claim.promotion.id, 'promoted', { issue, failure: null }, 'result');
        } catch (error) {
          if (!claim?.dispatch || !(error instanceof PromotionProviderFailure)) throw error;
          return store.updateProviderPromotion(claim.promotion.id, error.uncertain ? 'uncertain' : 'failed', {
            mayHaveWritten: error.uncertain, failure: error.projection(), retryNotBefore: this.#now() + error.retryAfterSeconds * 1000,
          }, 'failure');
        }
      });
    } catch (error) { throw this.#auditFailure(store, annotationId, error); }
  }

  async refresh(store, projectId, promotionId, assertAuthority = () => {}) {
    const promotion = store.getProviderPromotion(promotionId);
    return this.#locked(`${projectId}:${promotion.preview.markerKey}`, async () => {
      if (promotion.status === 'unlinked') return promotion;
      const provider = this.#provider(promotion.destination);
      const identity = promotion.preview;
      if (identity.projectId !== projectId) throw notFound('Provider promotion not found.');
      if (identity.retryNotBefore > this.#now()) throw conflict('Wait until the recorded retry time before refreshing.', 'PROMOTION_RETRY_WAIT');
      try {
        const selected = await provider.validateDestination(identity.destination, [], { forWrite: false });
        if (selected.repositoryId !== identity.repositoryId) throw stale();
        const issue = identity.issue ? await provider.refresh(identity.destination, identity.issue) : await provider.findMarker(identity.destination, identity.marker);
        assertAuthority();
        return store.updateProviderPromotion(promotionId, issue ? 'promoted' : promotion.status === 'pending' ? 'uncertain' : promotion.status,
          { issue, failure: issue ? null : identity.failure, retryNotBefore: this.#now() + 30000 }, issue && !identity.issue ? 'recovered' : 'refresh');
      } catch (error) {
        if (!(error instanceof PromotionProviderFailure)) throw this.#auditFailure(store, promotion.annotationId, error);
        return store.updateProviderPromotion(promotionId, promotion.status, { failure: error.projection(),
          retryNotBefore: this.#now() + Math.max(30, error.retryAfterSeconds) * 1000 }, 'refresh_failure');
      }
    });
  }

  async unlink(store, projectId, promotionId) {
    const promotion = store.getProviderPromotion(promotionId);
    if (promotion.preview.projectId !== projectId) throw notFound('Provider promotion not found.');
    return this.#locked(`${projectId}:${promotion.preview.markerKey}`, () => store.updateProviderPromotion(promotionId, 'unlinked', { failure: null }, 'unlink'));
  }
}
