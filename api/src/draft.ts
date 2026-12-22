import { createHash } from 'node:crypto';
import { sql } from '@alfred/db';
import { simpleParser } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import * as z from 'zod';
import { archiveOriginal } from './archive.js';
import { MAX_ATTACHMENT_BYTES } from './attachments.js';
import { HttpError } from './http.js';
import { account, mailOriginal, PART, splitMailId, withMailbox } from './mail.js';

const mailId = z.string().max(220).regex(/^[^,\p{Cc}]+$/u).refine((id) => {
  const m = splitMailId(id);
  return m && ('uid' in m ? m.uid > 0 && m.uid <= 0xffffffff : /^[1-9]\d*$/.test(m.gmailId));
});
const schema = z.strictObject({
  reply_to_id: mailId,
  body: z.string().max(16000).refine((s) => s.trim() && !s.includes('\0')),
  attachments: z.array(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('whatsapp'), id: z.string().regex(/^[1-9]\d{0,15}$/).refine((s) => Number.isSafeInteger(Number(s))) }),
    z.strictObject({ kind: z.literal('mail'), id: mailId, part: z.string().regex(PART) }),
  ])).max(5).default([]),
});
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const messageId = /^<[^<>\s\p{Cc}@]{1,200}@[^<>\s\p{Cc}@]{1,200}>$/u;

const ledger = {
  async reserve(parent: string, request: string) {
    const inserted = await sql`INSERT INTO mail_drafts (parent_hash, request_hash) VALUES (${parent}, ${request})
      ON CONFLICT DO NOTHING RETURNING parent_hash`;
    if (inserted.length) return true;
    const [existing] = await sql`SELECT saved, request_hash FROM mail_drafts WHERE parent_hash = ${parent}`;
    if (!existing?.saved || existing.request_hash !== request) throw new HttpError(409, 'draft pending or conflicting');
    return false;
  },
  async saved(parent: string) {
    await sql`UPDATE mail_drafts SET saved = true WHERE parent_hash = ${parent}`;
  },
};

export async function createDraft(input: unknown, store = ledger, whatsapp = archiveOriginal) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'invalid draft');
  const { reply_to_id, body, attachments } = parsed.data;
  const source = splitMailId(reply_to_id)!;
  if ('mailbox' in source && source.mailbox !== 'INBOX') throw new HttpError(400, 'reply requires INBOX');
  const acct = account(source.name);
  // the draft's From and Message-ID need a full address; a bare login name can't provide one
  if (!z.email().safeParse(acct.user).success) throw new HttpError(503, 'drafts need the account user to be its full mail address');
  return withMailbox(acct, 'INBOX', async (client) => {
    const uids = 'uid' in source ? [source.uid] : await client.search({ emailId: source.gmailId }, { uid: true });
    if (!uids || uids.length !== 1) throw new HttpError(404, 'missing inbox message');
    const row = await client.fetchOne(String(uids[0]), {
      uid: true, flags: true, labels: acct.gmail, emailId: acct.gmail, source: { maxLength: 65536 },
    }, { uid: true });
    if (!row || row.uid !== uids[0] || ('gmailId' in source && row.emailId !== source.gmailId) || !row.source)
      throw new HttpError(404, 'missing inbox message');
    const end = row.source.indexOf('\r\n\r\n');
    if (end < 0 || row.flags?.has('\\Draft') || row.flags?.has('\\Deleted') || row.labels?.has('\\Sent'))
      throw new HttpError(400, 'requires a received message with complete headers');
    const mail = await simpleParser(row.source.subarray(0, end + 4));
    const count = (key: string) => mail.headerLines.filter((line) => line.key === key).length;
    const from = mail.from?.value;
    const reply = count('reply-to') ? mail.replyTo?.value : from;
    const to = reply?.[0]?.address;
    const id = mail.messageId;
    if (count('from') !== 1 || count('reply-to') > 1 || count('message-id') !== 1 ||
        from?.length !== 1 || !z.email().safeParse(from[0].address).success ||
        reply?.length !== 1 || !to || !z.email().safeParse(to).success ||
        [from[0].address, to].some((a) => a?.toLowerCase() === acct.user.toLowerCase()) ||
        !id || !messageId.test(id)) throw new HttpError(400, 'unsafe reply address or thread');
    const boxes = (await client.list()).filter((b) => b.specialUse === '\\Drafts' && !b.flags.has('\\Noselect'));
    if (boxes.length !== 1) throw new HttpError(503, 'unique Drafts mailbox required');
    const files = [];
    let total = 0;
    for (const ref of attachments) {
      const file = ref.kind === 'mail' ? await mailOriginal(ref.id, ref.part) : await whatsapp(ref.id);
      if ('status' in file || !file.bytes.length || (total += file.bytes.length) > MAX_ATTACHMENT_BYTES)
        throw new HttpError(400, 'attachment unavailable or too large');
      files.push({ content: file.bytes, filename: file.info.name?.replace(/[\\/]/g, '_') || 'attachment',
        contentType: file.info.media_type ?? 'application/octet-stream', contentDisposition: 'attachment' as const });
    }
    const subject = (mail.subject ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 500);
    const references = [mail.references ?? []].flat().filter((r) => messageId.test(r)).slice(-20);
    const parent = hash([acct.user.toLowerCase(), id]);
    const raw = await new MailComposer({
      from: acct.user, to, subject: /^re:/i.test(subject) ? subject : 'Re: ' + subject,
      messageId: '<' + parent + '@' + acct.user.split('@').pop() + '>', inReplyTo: id, references: [...references, id],
      text: body, attachments: files, disableFileAccess: true, disableUrlAccess: true,
    }).compile().build();
    // Attachments came over other connections: a session that died meanwhile must fail here, before the reservation.
    await client.noop();
    const fresh = await store.reserve(parent, hash([parsed.data, to, files.map((f) => createHash('sha256').update(f.content).digest('hex'))]));
    if (fresh) {
      try {
        if (!await client.append(boxes[0].path, raw, ['\\Draft', '\\Seen'])) throw new Error();
        await store.saved(parent);
      } catch {
        throw new HttpError(502, 'draft outcome uncertain, inspect Drafts');
      }
    }
    return { status: 'saved', replayed: !fresh, reply_to_id, account: acct.name, mailbox: boxes[0].path };
  });
}
