import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { attachmentInfo, MAX_ATTACHMENT_BYTES } from './attachments.js';
import { config } from './config.js';
import { createDraft } from './draft.js';
import { HttpError } from './http.js';

const input = { reply_to_id: 'INBOX:42', body: 'Hello 🌍' };
const wa = { kind: 'whatsapp' as const, id: '1' };
test('refuse arbitrary addresses, paths, URLs and oversized input before IMAP', async () => {
  for (const extra of [{ to: 'a@example.invalid' }, { body: ' ' }, { body: 'a'.repeat(16001) },
    { reply_to_id: 'Sent:42' }, { reply_to_id: 'INBOX:0' }, { attachments: Array(6).fill(wa) },
    { attachments: [{ ...wa, path: '/tmp/file' }] }, { attachments: [{ url: 'https://example.invalid' }] },
    { attachments: [{ kind: 'mail', id: 'INBOX:42', part: '1.MIME' }] }])
    await assert.rejects(createDraft({ ...input, ...extra }), { status: 400 });
});

test('read-only inbox, original bytes, thread headers, replay and uncertain append', async ({ mock }) => {
  config.icloud.user = 'owner@example.invalid';
  config.icloud.password = 'fixture';
  config.gmail.work = { user: 'work@example.invalid', password: 'fixture' };
  const proto = ImapFlow.prototype;
  mock.method(proto, 'connect', async () => {});
  mock.method(proto, 'logout', async () => {});
  mock.method(proto, 'getMailboxLock', async (box: string, opts: object) => {
    assert.equal(box, 'INBOX');
    assert.deepEqual(opts, { readOnly: true });
    return { release() {} };
  });
  const boxes = [{ specialUse: '\\Drafts', path: 'Bozze', flags: new Set() }];
  mock.method(proto, 'list', async () => boxes);
  mock.method(proto, 'search', async (query: object) => {
    assert.deepEqual(query, { emailId: '123' });
    return [42];
  });
  let reply = 'Reply-To: desk@example.invalid';
  const flags = new Set<string>();
  mock.method(proto, 'fetchOne', async () => ({ uid: 42, flags, emailId: '123', source: Buffer.from([
    'From: person@example.invalid', reply, 'Message-ID: <parent@example.invalid>', 'Subject: Hello',
    'References: <first@example.invalid>', '', 'Private body',
  ].join('\r\n')) }));
  mock.method(proto, 'fetchAll', async () => [{ uid: 7, bodyStructure: { type: 'application/pdf', parameters: { name: 'file.pdf' } } }]);
  mock.method(proto, 'download', async () => ({ content: Readable.from([Buffer.from([1, 2, 255])]) }));
  let bytes = Buffer.from('original');
  const whatsapp = async () => ({ info: attachmentInfo(wa, 'image.png', 'image/png'), bytes });
  const records = new Map<string, { request: string; saved: boolean }>();
  const store = {
    async reserve(key: string, request: string) {
      const row = records.get(key);
      if (row && (!row.saved || row.request !== request)) throw new HttpError(409, 'conflict');
      if (!row) records.set(key, { request, saved: false });
      return !row;
    },
    async saved(key: string) { records.get(key)!.saved = true; },
  };
  const appended: Buffer[] = [];
  let uncertain = false;
  mock.method(proto, 'append', async (path: string, raw: Buffer, options: string[]) => {
    assert.equal(path, 'Bozze');
    assert.deepEqual(options, ['\\Draft', '\\Seen']);
    appended.push(raw);
    if (uncertain) throw new Error('lost acknowledgement');
    return {};
  });
  const args = { ...input, attachments: [wa, { kind: 'mail', id: 'INBOX:7', part: '1' }] };
  const save = () => createDraft(args, store, whatsapp);
  flags.add('\\Draft');
  await assert.rejects(save(), { status: 400 });
  flags.clear();
  for (reply of ['Reply-To: x@example.invalid, y@example.invalid', 'Reply-To: owner@example.invalid',
    'Reply-To: invalid', 'Reply-To: x@example.invalid\r\nReply-To: y@example.invalid'])
    await assert.rejects(save(), { status: 400 });
  reply = 'Reply-To: desk@example.invalid';
  boxes.push(boxes[0]);
  await assert.rejects(save(), { status: 503 });
  boxes.pop();
  bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES);
  await assert.rejects(save(), { status: 400 });
  bytes = Buffer.from('original');
  assert.equal(records.size, 0);
  const results = await Promise.all([save(), save()]);
  assert.deepEqual(results.map((r) => r.replayed).sort(), [false, true]);
  await assert.rejects(createDraft(input, store), { status: 409 });
  assert.equal(appended.length, 1);
  const mail = await simpleParser(appended[0]);
  assert.equal(mail.subject, 'Re: Hello');
  assert.equal(mail.inReplyTo, '<parent@example.invalid>');
  assert.deepEqual(mail.references, ['<first@example.invalid>', '<parent@example.invalid>']);
  assert.equal(mail.text?.trim(), input.body);
  assert.equal(mail.headers.get('to') && (mail.to as typeof mail.from)?.text, 'desk@example.invalid');
  assert.deepEqual(mail.attachments.map((a) => a.content), [bytes, Buffer.from([1, 2, 255])]);
  reply = 'X-Example: test';
  uncertain = true;
  const gmail = () => createDraft({ ...input, reply_to_id: 'work#123' }, store);
  await assert.rejects(gmail(), { status: 502 });
  await assert.rejects(gmail(), { status: 409 });
  assert.equal(appended.length, 2);
  assert.equal(((await simpleParser(appended[1])).to as typeof mail.from)?.text, 'person@example.invalid');
});
