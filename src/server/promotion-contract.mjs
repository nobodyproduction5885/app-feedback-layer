import { PublicError } from './errors.mjs';

// Providers translate upstream failures into this bounded common result. Never
// attach an upstream response, request, header, arbitrary message, or Error cause.
export class PromotionProviderFailure extends PublicError {
  constructor(code, message, { retryable = false, retryAfterSeconds = 0, uncertain = false } = {}) {
    super(400, code, message);
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
    this.uncertain = uncertain;
  }

  projection() {
    return { code: this.code, message: this.message, retryable: this.retryable, retryAfterSeconds: this.retryAfterSeconds, uncertain: this.uncertain };
  }
}
