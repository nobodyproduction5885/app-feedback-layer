import assert from 'node:assert/strict';
import test from 'node:test';
import { ALLOWED_ATTACHMENT_MEDIA_TYPES, validateAttachmentContent } from '../src/server/attachment-validation.mjs';
import { MAX_ATTACHMENT_BYTES, sha256 } from '../src/server/utils.mjs';

const validByType = new Map([
  ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])],
  ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x01])],
  ['image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])],
  ['image/gif', Buffer.from('GIF89a')],
  ['text/plain', Buffer.from('plain UTF-8 café')],
  ['text/markdown', Buffer.from('# Markdown\nRésumé')],
  ['application/json', Buffer.from('{"valid":true}')],
]);

test('canonical attachment validator accepts every supported portable media type', () => {
  assert.deepEqual([...validByType.keys()], [...ALLOWED_ATTACHMENT_MEDIA_TYPES]);
  for (const [mediaType, bytes] of validByType) {
    const validated = validateAttachmentContent({
      dataBase64: bytes.toString('base64'),
      mediaType,
      expectedSha256: sha256(bytes),
    });
    assert.deepEqual(validated.buffer, bytes);
    assert.equal(validated.mediaType, mediaType);
    assert.equal(validated.sha256, sha256(bytes));
  }
});

test('canonical attachment validator rejects invalid signatures, UTF-8, JSON, base64, checksum, and oversize bytes', () => {
  for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    const bytes = Buffer.from('not-an-image');
    assert.throws(() => validateAttachmentContent({ dataBase64: bytes.toString('base64'), mediaType }), /do not match/);
  }
  for (const mediaType of ['text/plain', 'text/markdown', 'application/json']) {
    const bytes = Buffer.from([0xc3, 0x28]);
    assert.throws(() => validateAttachmentContent({ dataBase64: bytes.toString('base64'), mediaType }), /valid UTF-8/);
  }
  assert.throws(() => validateAttachmentContent({ dataBase64: Buffer.from('{').toString('base64'), mediaType: 'application/json' }), /JSON attachment is invalid/);
  assert.throws(() => validateAttachmentContent({ dataBase64: 'YQ', mediaType: 'text/plain' }), /canonical base64/);
  assert.throws(() => validateAttachmentContent({ dataBase64: Buffer.from('valid').toString('base64'), mediaType: 'text/plain', expectedSha256: '0'.repeat(64) }), /checksum/);

  const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversized);
  assert.throws(() => validateAttachmentContent({ dataBase64: oversized.toString('base64'), mediaType: 'image/png' }), /exceeds/);
});
