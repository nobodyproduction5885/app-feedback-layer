export class PublicError extends Error {
  constructor(statusCode, code, message, options = {}) {
    super(message, options);
    this.name = 'PublicError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function publicError(statusCode, code, message) {
  return new PublicError(statusCode, code, message);
}

export function badRequest(message, code = 'INVALID_REQUEST') {
  return publicError(400, code, message);
}

export function forbidden(message, code = 'FORBIDDEN') {
  return publicError(403, code, message);
}

export function notFound(message = 'Not found.', code = 'NOT_FOUND') {
  return publicError(404, code, message);
}

export function conflict(message, code = 'CONFLICT') {
  return publicError(409, code, message);
}

export function publicFailure(error) {
  if (error instanceof PublicError) {
    return {
      statusCode: error.statusCode,
      payload: { error: error.message, code: error.code },
    };
  }
  return {
    statusCode: 500,
    payload: { error: 'Unexpected server error.', code: 'INTERNAL_ERROR' },
  };
}
