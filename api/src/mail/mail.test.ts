// Mail ids across accounts, and the GMAIL_ACCOUNTS check.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { ImapFlow, type MessageStructureObject } from 'imapflow';
import { MAX_ATTACHMENT_BYTES } from '../attachments.js';
import { config, parseGmailAccounts } from '../config.js';
import { readMail, readMailAttachment, searchMail, splitMailId } from './mail.js';

test('Gmail ids and iCloud ids never collide; legacy iCloud ids keep their meaning', () => {
  assert.deepEqual(splitMailId('INBOX:4521'), { name: 'icloud', mailbox: 'INBOX', uid: 4521 });
  assert.deepEqual(splitMailId('Sent Messages:7'), { name: 'icloud', mailbox: 'Sent Messages', uid: 7 });
  // an iCloud mailbox named like a Gmail account stays iCloud, whatever accounts exist
  assert.deepEqual(splitMailId('personal:4521'), { name: 'icloud', mailbox: 'personal', uid: 4521 });
  assert.deepEqual(splitMailId('personal:INBOX:4521'), { name: 'icloud', mailbox: 'personal:INBOX', uid: 4521 });
  assert.deepEqual(splitMailId('personal#1781234567890123456'), { name: 'personal', gmailId: '1781234567890123456' });
  // a mailbox containing # still ends in :<uid>, so it is iCloud
  assert.deepEqual(splitMailId('personal#1:5'), { name: 'icloud', mailbox: 'personal#1', uid: 5 });
  for (const bad of ['INBOX', 'personal#', 'Personal#12', 'personal#12x', '#12', 'icloud#12'])
    assert.equal(splitMailId(bad), undefined, bad);
});

test('GMAIL_ACCOUNTS needs short names and both credentials', () => {
  assert.deepEqual(parseGmailAccounts('{}'), {});
  assert.deepEqual(parseGmailAccounts('{"work":{"user":"a@example.com","password":"x"}}'), { work: { user: 'a@example.com', password: 'x' } });
  for (const bad of ['[]', '{"icloud":{"user":"a","password":"x"}}', '{"Work":{"user":"a","password":"x"}}', '{"work":{"user":"a"}}'])
    assert.throws(() => parseGmailAccounts(bad));
});

const invite = (hour: string) => Buffer.from([
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:fixture-1@example.invalid',
  'SUMMARY:Synthetic museum visit', 'LOCATION:Example station',
  'DTSTART;TZID=Europe/Rome:20270201T' + hour + '00', 'DTEND;TZID=Europe/Rome:20270201T230000',
  'ATTACH:https://fixture.invalid/must-not-fetch.png', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n'));

test('iCloud and Gmail find MIME parts outside the message prefix and read only the selected part', async ({ mock }) => {
  const saved = { ...config.icloud };
  const savedGmail = config.gmail.fixture;
  config.icloud.user = 'fixture@example.invalid';
  config.icloud.password = 'synthetic-password';
  config.gmail.fixture = { user: 'fixture@example.invalid', password: 'synthetic-password' };
  try {
    let box = '';
    const locked: string[] = [];
    const downloads: string[] = [];
    const gmailId = '1800000000000000000';
    const structure: MessageStructureObject = {
      type: 'multipart/mixed',
      childNodes: [
        { type: 'text/plain', part: '1' },
        { type: 'multipart/related', part: '2', childNodes: [
          { type: 'text/calendar', part: '2.1', disposition: 'inline', parameters: { name: 'visit.ics' } },
          { type: 'text/calendar', part: '2.2', disposition: 'attachment', dispositionParameters: { filename: 'visit.ics' } },
        ] },
        { type: 'application/pdf', part: '3', size: MAX_ATTACHMENT_BYTES * 2 + 1 },
        { type: 'application/pdf', part: '4' },
        { type: 'image/svg+xml', part: '5' },
      ],
    };
    mock.method(ImapFlow.prototype, 'connect', async () => {});
    mock.method(ImapFlow.prototype, 'logout', async () => {});
    mock.method(ImapFlow.prototype, 'list', async () => [
      { path: 'All Mail', flags: new Set(), specialUse: '\\All' },
      { path: 'Trash', flags: new Set(), specialUse: '\\Trash' },
    ]);
    mock.method(ImapFlow.prototype, 'getMailboxLock', async (...[path, options]: Parameters<ImapFlow['getMailboxLock']>) => {
      assert.equal(options?.readOnly, true);
      assert.ok(typeof path === 'string');
      box = path;
      locked.push(path);
      return { path, release() {} };
    });
    mock.method(ImapFlow.prototype, 'search', async (...[query, options]: Parameters<ImapFlow['search']>) => {
      assert.deepEqual(query, { emailId: gmailId });
      assert.equal(options?.uid, true);
      return box === 'Trash' ? [8] : [];
    });
    mock.method(ImapFlow.prototype, 'fetchAll', async (...[uids, fields, options]: Parameters<ImapFlow['fetchAll']>) => {
      assert.equal(options?.uid, true);
      assert.equal(fields.bodyStructure, true);
      const uid = box === 'INBOX' ? 7 : 8;
      if (!Array.isArray(uids) || !uids.includes(uid)) return [];
      if (fields.source) {
        assert.deepEqual(fields.source, { maxLength: 4 * 1024 * 1024 });
        // The entire returned prefix contains just headers and message body.
        const header = 'Subject: Synthetic notice\r\nContent-Type: text/plain\r\n\r\n';
        const source = Buffer.from(header + 'Body only. ' + ' '.repeat(4 * 1024 * 1024 - header.length - 11));
        return [{ seq: 1, uid, emailId: gmailId, bodyStructure: structure, source }];
      }
      return [{ seq: 1, uid, emailId: gmailId, bodyStructure: structure }];
    });
    mock.method(ImapFlow.prototype, 'download', async (...[uid, part, options]: Parameters<ImapFlow['download']>) => {
      assert.equal(uid, box === 'INBOX' ? '7' : '8');
      assert.deepEqual(options, { uid: true, maxBytes: MAX_ATTACHMENT_BYTES + 1, decodeText: false });
      downloads.push(part!);
      const bytes = part === '4' ? Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) : part === '5' ? Buffer.from('<svg/>') : invite(part === '2.1' ? '1845' : '1945');
      return { content: Readable.from([bytes]), meta: {} };
    });

    for (const [id, part, time] of [['INBOX:7', '2.1', '18:45'], ['fixture#' + gmailId, '2.2', '19:45']]) {
      const listing = await readMail(new URLSearchParams({ ids: id }));
      assert.equal(listing.mails[0].body, 'Body only.');
      assert.equal(listing.mails[0].unread, true);
      assert.deepEqual(listing.mails[0].attachments, []);
      assert.deepEqual((listing.mails[0].attachment_refs as unknown[]).slice(0, 2), [
        { part: '2.1', name: 'visit.ics', inline: true, media_type: 'text/calendar' },
        { part: '2.2', name: 'visit.ics', inline: false, media_type: 'text/calendar' },
      ]);
      const reply = await readMailAttachment(new URLSearchParams({ id, part }));
      assert.equal(reply.status, 'readable');
      assert.equal(reply.untrusted, true);
      assert.deepEqual(reply.source, { kind: 'mail', id, part });
      assert.ok('events' in reply);
      assert.deepEqual(reply.events[0].start, { value: '2027-02-01T' + time + ':00', all_day: false, timezone: 'Europe/Rome' });
      assert.equal(reply.events[0].location, 'Example station');
      assert.doesNotMatch(JSON.stringify(reply), /must-not-fetch/);
    }
    for (const [part, reason] of [['1', 'part_not_found'], ['3', 'attachment_size_limit'], ['4', 'attachment_size_limit'], ['5', 'unsupported_format']]) {
      const reply = await readMailAttachment(new URLSearchParams({ id: 'INBOX:7', part }));
      assert.equal(reply.status, 'unavailable');
      assert.equal(reply.reason, reason);
    }
    assert.equal((await readMailAttachment(new URLSearchParams({ id: 'INBOX:123', part: '2.1' }))).reason, 'message_not_found');
    await assert.rejects(readMailAttachment(new URLSearchParams({ id: 'INBOX:7', part: '../2' })), /numeric MIME part/);
    assert.deepEqual(downloads, ['2.1', '2.2', '4', '5']);
    assert.deepEqual(locked.slice(0, 6), ['INBOX', 'INBOX', 'All Mail', 'Trash', 'All Mail', 'Trash']);
  } finally {
    Object.assign(config.icloud, saved);
    if (savedGmail) config.gmail.fixture = savedGmail;
    else delete config.gmail.fixture;
  }
});

test('sent and drafts name the account\'s own folders in any language; other names are taken as given', async ({ mock }) => {
  const saved = config.gmail.fixture;
  config.gmail.fixture = { user: 'fixture@example.invalid', password: 'synthetic-password' };
  try {
    mock.method(ImapFlow.prototype, 'connect', async () => {});
    mock.method(ImapFlow.prototype, 'logout', async () => {});
    mock.method(ImapFlow.prototype, 'list', async () => [
      { path: 'Old/Drafts', flags: new Set(['\\Noselect']), specialUse: '\\Drafts' },
      { path: '[Gmail]/Bozze', flags: new Set(), specialUse: '\\Drafts' },
      { path: '[Gmail]/Posta inviata', flags: new Set(), specialUse: '\\Sent' },
    ]);
    mock.method(ImapFlow.prototype, 'getMailboxLock', async (path: string) => ({ path, release() {} }));
    mock.method(ImapFlow.prototype, 'search', async () => []);
    for (const [mailbox, path] of [['drafts', '[Gmail]/Bozze'], ['Sent', '[Gmail]/Posta inviata'], ['Receipts', 'Receipts']]) {
      assert.equal((await searchMail(new URLSearchParams({ account: 'fixture', mailbox }))).mailbox, path);
    }
  } finally {
    if (saved) config.gmail.fixture = saved;
    else delete config.gmail.fixture;
  }
});
