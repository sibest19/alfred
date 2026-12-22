import { createHash } from 'node:crypto';
import { sql } from '@alfred/db';
import { simpleParser } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import * as z from 'zod';
import { archiveOriginal } from '../archive/archive.js';
import { MAX_ATTACHMENT_BYTES } from '../attachments.js';
import { HttpError } from '../http.js';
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

// One row per received mail. An unsaved row is a save in progress for five minutes (requests end well before);
// after that, or 30 seconds after an unclear APPEND, the next call takes it over and looks in Drafts first.
const ledger = {
  /** fresh: reserved now. check: took over a save that never finished. saved: an earlier call saved `request`. */
  async reserve(parent: string, request: string): Promise<{ state: 'fresh' | 'check' | 'saved'; request: string }> {
    const inserted = await sql`INSERT INTO mail_drafts (parent_hash, request_hash) VALUES (${parent}, ${request})
      ON CONFLICT DO NOTHING RETURNING parent_hash`;
    if (inserted.length) return { state: 'fresh', request };
    // one statement, so only one of two concurrent calls takes a stale row over
    const [stale] = await sql`UPDATE mail_drafts SET created_at = now() WHERE parent_hash = ${parent} AND NOT saved
      AND created_at < now() - interval '5 minutes' RETURNING request_hash`;
    if (stale) return { state: 'check', request: stale.request_hash };
    const [row] = await sql`SELECT saved, request_hash FROM mail_drafts WHERE parent_hash = ${parent}`;
    if (!row?.saved) throw new HttpError(503, 'another save of this draft is in progress, retry in a few minutes');
    if (row.request_hash !== request) throw new HttpError(409, 'a different draft was already saved for this mail');
    return { state: 'saved', request };
  },
  async finish(parent: string, request: string) {
    await sql`UPDATE mail_drafts SET saved = true, request_hash = ${request} WHERE parent_hash = ${parent}`;
  },
  /** Nothing was written: the next call starts over. */
  async release(parent: string) {
    await sql`DELETE FROM mail_drafts WHERE parent_hash = ${parent} AND NOT saved`;
  },
  /** The draft may or may not exist: checked by the next call, once a late APPEND has had time to land. */
  async uncertain(parent: string) {
    await sql`UPDATE mail_drafts SET created_at = now() - interval '270 seconds' WHERE parent_hash = ${parent} AND NOT saved`;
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
    const draftId = '<' + parent + '@' + acct.user.split('@').pop() + '>';
    const drafts = boxes[0].path;
    const raw = await new MailComposer({
      from: acct.user, to, subject: /^re:/i.test(subject) ? subject : 'Re: ' + subject,
      messageId: draftId, inReplyTo: id, references: [...references, id],
      text: body, attachments: files, disableFileAccess: true, disableUrlAccess: true,
    }).compile().build();
    // Attachments came over other connections: a session that died meanwhile must fail here, before the reservation.
    await client.noop();
    const request = hash([parsed.data, to, files.map((f) => createHash('sha256').update(f.content).digest('hex'))]);
    const held = await store.reserve(parent, request);
    let replayed = held.state === 'saved';
    if (!replayed) {
      let refused = false;
      try {
        // An earlier save never finished: if its draft arrived, it must not be written a second time.
        if (held.state === 'check' && await withMailbox(acct, drafts, async (other) => {
          const found = await other.search({ header: { 'message-id': draftId } }, { uid: true });
          // a refused search answers false, which must not read as "not there"
          if (!Array.isArray(found)) throw new Error('search refused');
          return found.length > 0;
        })) {
          await store.finish(parent, held.request);
          if (held.request !== request) throw new HttpError(409, 'a different draft was already saved for this mail');
          replayed = true;
        } else {
          try {
            // no result: the session was not usable and nothing was sent
            refused = !await client.append(drafts, raw, ['\\Draft', '\\Seen']);
          } catch (err: any) {
            // a tagged NO or BAD, or a size limit checked before sending: the server holds no draft
            refused = ['NO', 'BAD'].includes(err?.responseStatus) || err?.serverResponseCode === 'APPENDLIMIT';
            if (!refused) throw err;
          }
          if (!refused) await store.finish(parent, request);
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        await store.uncertain(parent).catch(() => {});
        throw new HttpError(502, 'draft outcome uncertain: retry the same request in a minute, Drafts is checked first');
      }
      if (refused) {
        await store.release(parent).catch(() => {});
        throw new HttpError(503, 'the mail server refused the draft: nothing was saved, retry later');
      }
    }
    return { status: 'saved', replayed, reply_to_id, account: acct.name, mailbox: drafts };
  });
}
