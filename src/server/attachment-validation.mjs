import { badRequest } from './errors.mjs';
import { MAX_ATTACHMENT_BYTES, sha256 } from './utils.mjs';

export const ALLOWED_ATTACHMENT_MEDIA_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'text/plain',
  'text/markdown',
  'application/json',
]);

const ALLOWED_MEDIA_TYPES = new Set(ALLOWED_ATTACHMENT_MEDIA_TYPES);
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function decodeCanonicalBase64(dataBase64) {
  if (typeof dataBase64 !== 'string' || !dataBase64) throw badRequest('dataBase64 is required.', 'INVALID_ATTACHMENT_ENCODING');
  const buffer = Buffer.from(dataBase64, 'base64');
  if (dataBase64.length % 4 !== 0 || buffer.toString('base64') !== dataBase64) {
    throw badRequest('Attachment data must be canonical base64.', 'INVALID_ATTACHMENT_ENCODING');
  }
  return buffer;
}

function assertMediaContent(buffer, mediaType) {
  const signatures = {
    'image/png': () => buffer.length >= PNG_SIGNATURE.length && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE),
    'image/jpeg': () => buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
    'image/webp': () => buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP',
    'image/gif': () => ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii')),
  };
  if (signatures[mediaType] && !signatures[mediaType]()) {
    throw badRequest(`Attachment bytes do not match ${mediaType}.`, 'INVALID_ATTACHMENT_CONTENT');
  }
  if (mediaType.startsWith('text/') || mediaType === 'application/json') {
    if (buffer.includes(0)) throw badRequest('Text attachment contains binary data.', 'INVALID_ATTACHMENT_CONTENT');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      throw badRequest('Text attachment must be valid UTF-8.', 'INVALID_ATTACHMENT_CONTENT');
    }
    if (mediaType === 'application/json') {
      try {
        JSON.parse(text);
      } catch {
        throw badRequest('JSON attachment is invalid.', 'INVALID_ATTACHMENT_CONTENT');
      }
    }
  }
}

export function validateAttachmentContent({ dataBase64, buffer: suppliedBuffer, mediaType, expectedSha256 = null } = {}) {
  if (dataBase64 !== undefined && suppliedBuffer !== undefined) {
    throw badRequest('Attachment bytes must use one representation.', 'INVALID_ATTACHMENT_ENCODING');
  }
  const buffer = dataBase64 !== undefined
    ? decodeCanonicalBase64(dataBase64)
    : Buffer.isBuffer(suppliedBuffer) ? Buffer.from(suppliedBuffer) : null;
  if (!buffer) throw badRequest('Attachment bytes are required.', 'INVALID_ATTACHMENT_ENCODING');
  if (!buffer.length) throw badRequest('Attachment is empty.', 'INVALID_ATTACHMENT_CONTENT');
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw badRequest(`Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes.`, 'ATTACHMENT_TOO_LARGE');
  }
  const normalizedMediaType = String(mediaType || '').toLowerCase();
  if (!ALLOWED_MEDIA_TYPES.has(normalizedMediaType)) {
    throw badRequest('Attachment media type is not supported.', 'INVALID_ATTACHMENT_MEDIA_TYPE');
  }
  assertMediaContent(buffer, normalizedMediaType);
  const digest = sha256(buffer);
  if (expectedSha256 !== null) {
    const expected = String(expectedSha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected) || expected !== digest) {
      throw badRequest('Attachment checksum is invalid.', 'ATTACHMENT_CHECKSUM_MISMATCH');
    }
  }
  return { buffer, mediaType: normalizedMediaType, byteLength: buffer.length, sha256: digest };
}
