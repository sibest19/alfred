import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { archiveFile } from './archive/archive-file.js';
import { attachmentInfo, attachmentName, extractAttachment, MAX_ATTACHMENT_BYTES } from './attachments.js';

const info = (name: string, type: string) => attachmentInfo({ kind: 'whatsapp', id: '1' }, name, type);

test('rejects unsupported, invalid, oversized and empty attachments without exposing their bytes', async () => {
  assert.equal(attachmentName(' line\r\n\t2\u001b\u202e.pdf '), 'line 2.pdf');
  for (const [type, bytes, reason] of [
    ['image/svg+xml', Buffer.from('<svg/>'), 'unsupported_format'],
    ['text/calendar', Buffer.from('not a calendar'), 'invalid_ics'],
    ['text/calendar', Buffer.alloc(65537), 'ics_size_limit'],
    ['application/pdf', Buffer.from('not a PDF'), 'format_mismatch'],
    ['application/pdf', Buffer.alloc(0), 'empty_attachment'],
    ['application/pdf', Buffer.alloc(MAX_ATTACHMENT_BYTES + 1), 'attachment_size_limit'],
  ] as const) {
    const reply = await extractAttachment(info('document', type), bytes);
    assert.equal(reply.status, 'unavailable');
    assert.equal(reply.reason, reason);
    assert.equal('image' in reply || 'bytes' in reply, false);
  }
});

test('archive file reader refuses traversal, absolute paths and writable directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'alfred-attachment-'));
  try {
    await writeFile(join(root, 'fixture.pdf'), '%PDF-');
    assert.deepEqual(await archiveFile(root, '../outside.pdf'), { reason: 'invalid_media_path' });
    assert.deepEqual(await archiveFile(root, '/outside.pdf'), { reason: 'invalid_media_path' });
    assert.deepEqual(await archiveFile(root, 'fixture.pdf'), { reason: 'media_mount_unavailable' });
  } finally { await rm(root, { force: true, recursive: true }); }
});

test('native extractors read a scanned ticket and an archived image', { skip: process.env.ALFRED_TEST_NATIVE_ATTACHMENTS !== '1' }, async () => {
  const fixtures = new URL('../../smoke/hermes/media/', import.meta.url);
  const pdf = await readFile(new URL('ticket.pdf', fixtures));
  const png = await readFile(new URL('gate.png', fixtures));
  const ticket = await extractAttachment(info('ticket.pdf', 'application/pdf'), pdf);
  assert.equal(ticket.status, 'readable', JSON.stringify(ticket));
  assert.ok('text' in ticket);
  assert.match(ticket.text, /Departure 17:42/);
  const image = await extractAttachment(info('gate.png', 'image/png'), png, true);
  assert.equal(image.status, 'readable', JSON.stringify(image.status));
  assert.ok('text' in image && 'image' in image);
  assert.match(image.text, /Gate opens 09:26/);
  assert.equal(image.image.mimeType, 'image/jpeg');
  assert.ok(Buffer.from(image.image.data, 'base64').length <= 128 * 1024);
  const oversized = Buffer.from(png);
  oversized.writeUInt32BE(4000, 16);
  oversized.writeUInt32BE(4000, 20);
  oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29);
  // A synthetic oversized header should be refused before the original image gets decoded.
  assert.equal((await extractAttachment(info('large.png', 'image/png'), oversized, true)).reason, 'image_pixel_limit');
});
