// Reply drafts against a stand-in IMAP session: synthetic messages only, nothing leaves the process.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Readable } from 'node:stream';
import { ImapFlow } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { attachmentInfo, MAX_ATTACHMENT_BYTES, unavailable } from '../attachments.js';
import { config } from '../config.js';
import { createDraft } from './draft.js';
import { HttpError } from '../http.js';

const input = { reply_to_id: 'INBOX:42', body: 'Hello 🌍\nSecond line' };
const wa = { kind: 'whatsapp' as const, id: '1' };
const part = { kind: 'mail' as const, id: 'INBOX:7', part: '1' };
const to = (mail: { to?: AddressObject | AddressObject[] }) => (mail.to as AddressObject | undefined)?.text;

function fixture({ mock }: TestContext) {
  config.icloud.user = 'owner@example.invalid';
  config.icloud.password = 'fixture';
  config.gmail.work = { user: 'work@example.invalid', password: 'fixture' };
  const state = {
    headers: ['From: Person <person@example.invalid>', 'Message-ID: <parent@example.invalid>', 'Subject: Hello',
      'References: <first@example.invalid>'],
    flags: new Set<string>(),
    labels: new Set<string>(),
    boxes: [{ specialUse: '\\Drafts', path: 'Drafts', flags: new Set<string>() }],
    uids: [42],
    bytes: Buffer.from('original'),
    appended: [] as Buffer[],
    // the Message-IDs in the Drafts folder: an APPEND lands there unless the server refuses it
    stored: [] as string[],
    lands: true,
    // what the client hears back from an APPEND: the default acknowledges it
    append: async (): Promise<unknown> => ({}),
    // a header search in Drafts answers from `stored` unless overridden
    found: undefined as unknown,
    searched: 0,
    records: new Map<string, { request: string; saved: boolean; at: number }>(),
    now: 0,
  };
  const proto = ImapFlow.prototype;
  mock.method(proto, 'connect', async () => {});
  mock.method(proto, 'logout', async () => {});
  mock.method(proto, 'noop', async () => {});
  mock.method(proto, 'getMailboxLock', async (box: string, opts: object) => {
    assert.ok(box === 'INBOX' || box === state.boxes[0].path);
    assert.deepEqual(opts, { readOnly: true });
    return { release() {} };
  });
  mock.method(proto, 'list', async () => state.boxes);
  mock.method(proto, 'search', async (query: { header?: { 'message-id': string } }) => {
    if (query.header) {
      state.searched++;
      return state.found ?? (state.stored.includes(query.header['message-id']) ? [1] : []);
    }
    assert.deepEqual(query, { emailId: '123' });
    return state.uids;
  });
  mock.method(proto, 'fetchOne', async (uid: string, query: { source: { maxLength: number } }) => (uid !== '42' ? false : {
    uid: 42, flags: state.flags, labels: state.labels, emailId: '123',
    source: Buffer.from([...state.headers, '', 'Private body'].join('\r\n')).subarray(0, query.source.maxLength),
  }));
  mock.method(proto, 'fetchAll', async () => [{ uid: 7, bodyStructure: { type: 'application/pdf', parameters: { name: 'dir/file.pdf' } } }]);
  mock.method(proto, 'download', async () => ({ content: Readable.from([Buffer.from([1, 2, 255])]) }));
  mock.method(proto, 'append', async (path: string, raw: Buffer, flags: string[]) => {
    assert.equal(path, state.boxes[0].path);
    assert.deepEqual(flags, ['\\Draft', '\\Seen']);
    state.appended.push(raw);
    if (state.lands) state.stored.push(/^Message-ID:\s+(<.+>)\r$/m.exec(raw.toString('latin1'))![1]);
    return state.append();
  });
  // the ledger's rules (draft.ts) without Postgres, on a clock the tests move
  const store = {
    async reserve(key: string, request: string) {
      const row = state.records.get(key);
      if (!row) {
        state.records.set(key, { request, saved: false, at: state.now });
        return { state: 'fresh' as const, request };
      }
      if (!row.saved && row.at < state.now - 300_000) {
        row.at = state.now;
        return { state: 'check' as const, request: row.request };
      }
      if (!row.saved) throw new HttpError(503, 'in progress');
      if (row.request !== request) throw new HttpError(409, 'conflict');
      return { state: 'saved' as const, request };
    },
    async finish(key: string, request: string) { Object.assign(state.records.get(key)!, { saved: true, request }); },
    async release(key: string) { if (!state.records.get(key)?.saved) state.records.delete(key); },
    async uncertain(key: string) { state.records.get(key)!.at = state.now - 270_000; },
  };
  const whatsapp = async (id: string) => (id === '9' ? unavailable(attachmentInfo({ kind: 'whatsapp', id }), 'media_expired')
    : { info: attachmentInfo({ kind: 'whatsapp', id }, 'image.png', 'image/png'), bytes: state.bytes });
  const save = (args: object = input) => createDraft(args, store, whatsapp);
  return { state, save };
}

test('refuse arbitrary addresses, headers, paths, URLs and oversized input before IMAP', async () => {
  for (const extra of [{ to: 'a@example.invalid' }, { subject: 'x' }, { headers: { bcc: 'a@example.invalid' } },
    { body: ' ' }, { body: 'a\0b' }, { body: 'a'.repeat(16001) }, { body: 42 },
    { reply_to_id: 'Sent Messages:42' }, { reply_to_id: 'sent:42' }, { reply_to_id: 'INBOX:0' }, { reply_to_id: 'INBOX:1,INBOX:2' },
    { attachments: Array(6).fill(wa) }, { attachments: [{ ...wa, path: '/tmp/file' }] },
    { attachments: [{ url: 'https://example.invalid' }] }, { attachments: [{ kind: 'file', id: '/etc/hosts' }] },
    { attachments: [{ kind: 'whatsapp', id: '../1' }] }, { attachments: [{ ...part, part: '1.MIME' }] }])
    await assert.rejects(createDraft({ ...input, ...extra }), { status: 400 }, JSON.stringify(extra).slice(0, 60));
});

test('iCloud: an unsent threaded reply with original attachments lands in Drafts once', async (t) => {
  const { state, save } = fixture(t);
  state.headers.push('Reply-To: Desk <desk@example.invalid>');
  const args = { ...input, attachments: [wa, part] };
  assert.deepEqual(await save(args), { status: 'saved', replayed: false, reply_to_id: 'INBOX:42', account: 'icloud', mailbox: 'Drafts' });
  const mail = await simpleParser(state.appended[0]);
  assert.equal(mail.subject, 'Re: Hello');
  assert.equal(mail.inReplyTo, '<parent@example.invalid>');
  assert.deepEqual(mail.references, ['<first@example.invalid>', '<parent@example.invalid>']);
  assert.match(mail.messageId ?? '', /^<[0-9a-f]{64}@example\.invalid>$/);
  assert.equal(mail.from?.text, 'owner@example.invalid');
  assert.equal(to(mail), 'desk@example.invalid');
  assert.equal(mail.cc ?? mail.bcc, undefined);
  assert.equal(mail.text?.trim(), input.body);
  assert.equal(mail.html, false);
  assert.deepEqual(mail.attachments.map((a) => [a.filename, a.contentType, a.contentDisposition]),
    [['image.png', 'image/png', 'attachment'], ['dir_file.pdf', 'application/pdf', 'attachment']]);
  assert.deepEqual(mail.attachments.map((a) => a.content), [state.bytes, Buffer.from([1, 2, 255])]);

  // the same request again reports the saved draft; a different one for the same mail is refused
  assert.equal((await save(args)).replayed, true);
  await assert.rejects(save(input), { status: 409 });
  await assert.rejects(save({ ...args, body: 'Changed' }), { status: 409 });
  assert.equal(state.appended.length, 1);
});

test('Gmail: the message is found by its id in INBOX and replied to its only sender', async (t) => {
  const { state, save } = fixture(t);
  state.boxes[0].path = '[Gmail]/Bozze';
  const args = { ...input, reply_to_id: 'work#123' };
  state.labels.add('\\Sent');
  await assert.rejects(save(args), { status: 400 });
  state.labels.clear();
  state.uids = [];
  await assert.rejects(save(args), { status: 404 });
  state.uids = [42];
  assert.deepEqual(await save(args), { status: 'saved', replayed: false, reply_to_id: 'work#123', account: 'work', mailbox: '[Gmail]/Bozze' });
  const mail = await simpleParser(state.appended[0]);
  assert.equal(mail.from?.text, 'work@example.invalid');
  assert.equal(to(mail), 'person@example.invalid');
  assert.equal(mail.attachments.length, 0);
  assert.equal(state.records.size, 1);
});

test('the recipient and the thread come from one unambiguous received mail, and its text cannot add headers', async (t) => {
  const { state, save } = fixture(t);
  const base = state.headers;
  const without = (name: string) => base.filter((h) => !h.startsWith(name));
  for (const headers of [
    [...base, 'Reply-To: x@example.invalid, y@example.invalid'],
    [...base, 'Reply-To: x@example.invalid', 'Reply-To: y@example.invalid'],
    [...base, 'Reply-To: owner@example.invalid'],
    [...base, 'Reply-To: Team: x@example.invalid;'],
    [...base, 'Reply-To: not an address'],
    [...base, 'From: other@example.invalid'],
    [...without('From'), 'From: a@example.invalid, b@example.invalid'],
    [...without('From'), 'From: OWNER@example.invalid'],
    without('From'),
    without('Message-ID'),
    [...base, 'Message-ID: <second@example.invalid>'],
    [...without('Message-ID'), 'Message-ID: <no at sign>'],
  ]) {
    state.headers = headers;
    await assert.rejects(save(), { status: 400 }, headers.at(-1));
  }
  // a header block cut off at the fetch limit, a draft, a deleted mail, a missing uid
  state.headers = [...base, 'X-Padding: ' + 'x'.repeat(70_000)];
  await assert.rejects(save(), { status: 400 });
  state.headers = base;
  state.flags.add('\\Draft');
  await assert.rejects(save(), { status: 400 });
  state.flags.clear();
  state.flags.add('\\Deleted');
  await assert.rejects(save(), { status: 400 });
  state.flags.clear();
  await assert.rejects(save({ ...input, reply_to_id: 'INBOX:43' }), { status: 404 });
  assert.equal(state.records.size + state.appended.length, 0);

  const encoded = (s: string) => '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=';
  state.headers = [...without('Subject'), 'Subject: ' + encoded('RE: Hi\r\nBcc: other@example.invalid'),
    'Reply-To: ' + encoded('x\r\nBcc: other@example.invalid') + ' <desk@example.invalid>'];
  await save();
  const raw = state.appended[0].toString('latin1');
  const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
  assert.deepEqual(head.split(/\r\n(?![ \t])/).map((h) => h.split(':')[0].toLowerCase()).sort(),
    ['content-transfer-encoding', 'content-type', 'date', 'from', 'in-reply-to', 'message-id', 'mime-version', 'references', 'subject', 'to']);
  const mail = await simpleParser(state.appended[0]);
  assert.equal(mail.subject, 'RE: Hi  Bcc: other@example.invalid');
  assert.equal(to(mail), 'desk@example.invalid');
});

test('attachments are bounded and must be available; a failure reserves nothing', async (t) => {
  const { state, save } = fixture(t);
  state.bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES / 2 + 1);
  await assert.rejects(save({ ...input, attachments: [wa, wa] }), { status: 400 });
  state.bytes = Buffer.alloc(0);
  await assert.rejects(save({ ...input, attachments: [wa] }), { status: 400 });
  await assert.rejects(save({ ...input, attachments: [{ kind: 'whatsapp', id: '9' }] }), { status: 400 });
  assert.equal(state.records.size + state.appended.length, 0);
  state.bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES / 2);
  assert.equal((await save({ ...input, attachments: [wa, wa] })).status, 'saved');
});

test('only one provider-designated Drafts folder is written to', async (t) => {
  const { state, save } = fixture(t);
  const [drafts] = state.boxes;
  for (const boxes of [[], [drafts, { ...drafts, path: 'Other drafts' }], [{ ...drafts, flags: new Set(['\\Noselect']) }],
    [{ ...drafts, specialUse: '\\Sent' }]]) {
    state.boxes = boxes;
    await assert.rejects(save(), { status: 503 });
  }
  config.icloud.user = 'owner';
  await assert.rejects(save(), { status: 503 });
  assert.equal(state.records.size + state.appended.length, 0);
});

test('concurrent calls append once: the second is told to retry while the first is saving', async (t) => {
  const { state, save } = fixture(t);
  let acknowledge = () => {};
  let appending = () => {};
  const started = new Promise<void>((resolve) => { appending = resolve; });
  state.append = () => new Promise((resolve) => { appending(); acknowledge = () => resolve({}); });
  const first = save();
  await started;
  await assert.rejects(save(), { status: 503 });
  // not even minutes later, short of the takeover time, while the first is still at it
  state.now += 299_000;
  await assert.rejects(save(), { status: 503 });
  acknowledge();
  assert.equal((await first).replayed, false);
  assert.equal((await save()).replayed, true);
  assert.equal(state.appended.length, 1);
  assert.equal(state.searched, 0);
});

const refusal = (fields: object) => async () => { throw Object.assign(new Error('refused'), fields); };

test('a refused APPEND releases the mail: the next call saves the draft', async (t) => {
  const { state, save } = fixture(t);
  state.lands = false;
  for (const append of [refusal({ responseStatus: 'NO' }), refusal({ responseStatus: 'BAD' }),
    refusal({ serverResponseCode: 'APPENDLIMIT' }), async () => undefined]) {
    state.append = append;
    await assert.rejects(save(), { status: 503 });
    assert.equal(state.records.size, 0);
  }
  state.lands = true;
  state.append = async () => ({});
  // at once, and with another text: nothing was saved before
  assert.equal((await save({ ...input, body: 'Changed' })).replayed, false);
  assert.equal(state.appended.length, 5);
  assert.equal(state.searched, 0);
});

test('a lost acknowledgement with the draft in Drafts is recognised, never appended again', async (t) => {
  const { state, save } = fixture(t);
  state.append = refusal({ code: 'ECONNRESET' });
  await assert.rejects(save(), { status: 502 });
  state.append = async () => ({});
  // too early for a late APPEND to have landed: wait
  state.now += 29_000;
  await assert.rejects(save(), { status: 503 });
  state.now += 2_000;
  // a check that gets no usable answer decides nothing
  state.found = false;
  await assert.rejects(save(), { status: 502 });
  state.found = undefined;
  state.now += 31_000;
  // the draft that is there holds the first text: another one is not passed off as saved
  await assert.rejects(save({ ...input, body: 'Changed' }), { status: 409 });
  assert.deepEqual(await save(), { status: 'saved', replayed: true, reply_to_id: 'INBOX:42', account: 'icloud', mailbox: 'Drafts' });
  assert.equal(state.appended.length, 1);
  assert.equal(state.searched, 2);
});

test('a lost acknowledgement with no draft in Drafts is saved by one new APPEND', async (t) => {
  const { state, save } = fixture(t);
  state.lands = false;
  state.append = refusal({ responseStatus: 'BYE' });
  await assert.rejects(save(), { status: 502 });
  state.lands = true;
  state.append = async () => ({});
  state.now += 31_000;
  // two retries at once: one takes the reservation over and appends, the other waits its turn
  let acknowledge = () => {};
  let appending = () => {};
  const started = new Promise<void>((resolve) => { appending = resolve; });
  state.append = () => new Promise((resolve) => { appending(); acknowledge = () => resolve({}); });
  const retry = save();
  await started;
  await assert.rejects(save(), { status: 503 });
  acknowledge();
  assert.equal((await retry).replayed, false);
  assert.equal(state.searched, 1);
  assert.equal((await save()).replayed, true);
  assert.equal(state.appended.length, 2);
  assert.equal(state.stored.length, 1);
});

test('a reservation left by a process that died is checked after five minutes', async (t) => {
  const { state, save } = fixture(t);
  // the process stopped between the reservation and the answer: once with the draft written, once without
  for (const lands of [true, false]) {
    state.headers = state.headers.map((h) => h.replace(/^Message-ID: <\w+@/, 'Message-ID: <died' + lands + '@'));
    state.lands = lands;
    state.append = () => new Promise(() => {});
    void save().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    state.lands = true;
    state.append = async () => ({});
    state.now += 300_000;
    await assert.rejects(save(), { status: 503 });
    state.now += 1_000;
    assert.equal((await save()).replayed, lands);
    assert.equal((await save()).replayed, true);
  }
  assert.equal(state.appended.length, 3);
  assert.equal(state.stored.length, 2);
});

test('a session that died while attachments were read fails before anything is reserved', async (t) => {
  const { state, save } = fixture(t);
  t.mock.method(ImapFlow.prototype, 'noop', async () => { throw new Error('connection lost'); });
  await assert.rejects(save(), /connection lost/);
  assert.equal(state.records.size + state.appended.length, 0);
});
