// iCloud Mail and Gmail over IMAP: search a mailbox, read messages in full. Mailboxes are opened read only
// (EXAMINE), so reading never marks a message as seen. One connection per request: a few calls an hour don't need
// a pool, and a connection the server dropped while idle can't hang a request.
// Each answer carries `text`, the same as lines for a prompt, so an agent's tool can pass on that alone.
import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject, type SearchObject } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { attachmentInfo, attachmentVision, extractAttachment, MAX_ATTACHMENT_BYTES, unavailable } from './attachments.js';
import { dayAfter, wall, weekday, when } from './clock.js';
import { config } from './config.js';
import { HttpError, intParam, param, type Query } from './http.js';

const SNIPPET = 200;
const MAX_BODY = 8000;
const MAX_READ = 10;
// a search line needs the start of the message only; reading one takes all of it, up to this size
const HEAD_BYTES = 16 * 1024;
const MAX_SOURCE = 4 * 1024 * 1024;

const ICLOUD = 'icloud';
type Account = { name: string; gmail: boolean; host: string; user: string; password: string };

export function account(name = ICLOUD): Account {
  if (name === ICLOUD) {
    if (!config.icloud.user || !config.icloud.password) throw new HttpError(503, 'iCloud is not configured (ICLOUD_USER, ICLOUD_PASSWORD)');
    return { name, gmail: false, host: 'imap.mail.me.com', ...config.icloud };
  }
  const gmail = Object.hasOwn(config.gmail, name) ? config.gmail[name] : undefined;
  if (!gmail) throw new HttpError(400, `no mail account "${name}"; there are: ${[ICLOUD, ...Object.keys(config.gmail)].join(', ')}`);
  return { name, gmail: true, host: 'imap.gmail.com', ...gmail };
}

// iCloud ids are <mailbox>:<uid> (INBOX:4521). Gmail ids are <account>#<X-GM-MSGID>, the same in every label: with
// no colon, they can't be mistaken for an iCloud id whatever its mailbox is called.
const GMAIL_ID = /^([a-z0-9-]{1,32})#(\d{1,20})$/;
const mailId = (a: Account, mailbox: string, m: FetchMessageObject) => (a.gmail ? `${a.name}#${m.emailId}` : `${mailbox}:${m.uid}`);

/** An id from GET /mail as account and either a Gmail message id or an iCloud mailbox and uid; undefined if it isn't one. */
export function splitMailId(id: string): { name: string; gmailId: string } | { name: string; mailbox: string; uid: number } | undefined {
  const g = GMAIL_ID.exec(id);
  if (g) return g[1] === ICLOUD ? undefined : { name: g[1], gmailId: g[2] };
  const m = /^(.+):(\d+)$/.exec(id);
  return m ? { name: ICLOUD, mailbox: m[1], uid: Number(m[2]) } : undefined;
}

const label = (a: Account) => (a.gmail ? `Gmail (${a.name})` : 'iCloud');

async function withClient<T>(a: Account, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: a.host, port: 993, secure: true, logger: false,
    auth: { user: a.user, pass: a.password },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
  try {
    await client.connect();
  } catch (err: any) {
    if (err?.authenticationFailed) throw new HttpError(502, `${label(a)} refused the login: check the address and the app password`);
    throw new HttpError(502, `${label(a)} mail is unreachable: ${err?.message ?? err}`);
  }
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

async function inMailbox<T>(client: ImapFlow, mailbox: string, fn: () => Promise<T>): Promise<T> {
  let lock;
  try {
    lock = await client.getMailboxLock(mailbox, { readOnly: true });
  } catch {
    const names = (await client.list()).filter((m) => !m.flags.has('\\Noselect')).map((m) => m.path);
    throw new HttpError(400, `no mailbox "${mailbox}"; there are: ${names.join(', ')}`);
  }
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

// The account's own Sent and Drafts folders, whatever the provider or its language calls them
const SPECIAL = new Map([['sent', '\\Sent'], ['drafts', '\\Drafts']]);

// mailbox undefined: Gmail's All Mail (what Gmail's own search covers), iCloud's INBOX
export async function withMailbox<T>(a: Account, mailbox: string | undefined, fn: (client: ImapFlow, mailbox: string) => Promise<T>): Promise<T> {
  return withClient(a, async (client) => {
    if (mailbox === undefined && a.gmail) {
      mailbox = (await client.list()).find((m) => m.specialUse === '\\All')?.path;
      if (!mailbox) throw new HttpError(503, `${label(a)} doesn't show All Mail over IMAP: enable "Show in IMAP" for it in Gmail's label settings, or name a mailbox`);
    }
    const use = SPECIAL.get(mailbox?.toLowerCase() ?? '');
    if (use) mailbox = (await client.list()).find((m) => m.specialUse === use && !m.flags.has('\\Noselect'))?.path ?? mailbox;
    const box = mailbox ?? 'INBOX';
    return inMailbox(client, box, () => fn(client, box));
  });
}

async function inGmailMessages(
  a: Account, ids: string[], read: (client: ImapFlow, mailbox: string, uids: number[], wanted: string[]) => Promise<(string | undefined)[]>,
) {
  await withClient(a, async (client) => {
    // All Mail omits Spam and Trash. If All Mail is hidden, look in every selectable mailbox.
    const boxes = (await client.list()).filter((m) => !m.flags.has('\\Noselect'));
    const all = boxes.find((m) => m.specialUse === '\\All');
    const order = all ? [all, ...boxes.filter((m) => m.specialUse === '\\Junk' || m.specialUse === '\\Trash')] : boxes;
    let left = ids;
    for (const box of order) {
      if (!left.length) break;
      await inMailbox(client, box.path, async () => {
        const uids: number[] = [];
        for (const emailId of left) uids.push(...((await client.search({ emailId }, { uid: true })) || []));
        if (!uids.length) return;
        const found = await read(client, box.path, uids, left);
        left = left.filter((id) => !found.includes(id));
      });
    }
  });
}

// Hide My Email relays a sender as news_at_example_com_abc123def456_xyz789@icloud.com: shown as news@example.com
const RELAY = /^(.+?)_at_(.+)_[a-z0-9]+_[a-z0-9]+@(icloud\.com|privaterelay\.appleid\.com)$/i;
const unrelay = (addr: string) => addr.replace(RELAY, (_m, user: string, domain: string) => `${user}@${domain.replace(/_/g, '.')}`);
const address = (list?: MessageAddressObject[]) =>
  (list ?? []).map((a) => (a.name ? `${a.name} <${unrelay(a.address ?? '')}>` : unrelay(a.address ?? ''))).filter(Boolean).join(', ');
const parsedAddress = (v?: AddressObject | AddressObject[]) =>
  (Array.isArray(v) ? v : v ? [v] : []).flatMap((a) => a.value).map((a) => (a.name ? `${a.name} <${unrelay(a.address ?? '')}>` : unrelay(a.address ?? ''))).join(', ');
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const time = (d: Date | string | undefined) => (d ? `${weekday(new Date(d))} ${wall(new Date(d))}` : '');

/** GET /mail: a mailbox's messages, newest first, by words, sender, subject, period or unread. */
export async function searchMail(q: Query) {
  const acct = account(param(q, 'account'));
  const limit = intParam(q, 'limit', 20, 50);
  const from = param(q, 'from') === undefined ? undefined : when(param(q, 'from'), 'from');
  const to = param(q, 'to') === undefined ? undefined : when(param(q, 'to'), 'to');
  const end = to && (to.date ? dayAfter(to.date) : to.at);
  const search: SearchObject = {};
  // Gmail takes its own search syntax (in:inbox, -category:promotions, has:attachment)
  if (param(q, 'q')) search[acct.gmail ? 'gmraw' : 'text'] = param(q, 'q');
  if (param(q, 'sender')) search.from = param(q, 'sender');
  if (param(q, 'subject')) search.subject = param(q, 'subject');
  if (param(q, 'unread') === 'true') search.seen = false;
  // IMAP compares whole days (in the server's zone): a day either side, then the exact times below
  if (from) search.since = new Date(from.at.getTime() - 86_400_000);
  if (end) search.before = new Date(end.getTime() + 86_400_000);
  if (Object.keys(search).length === 0) search.all = true;

  return withMailbox(acct, param(q, 'mailbox'), async (client, mailbox) => {
    const uids = ((await client.search(search, { uid: true })) || []).sort((a, b) => a - b);
    const inPeriod = (m: FetchMessageObject) => {
      const t = m.internalDate ? new Date(m.internalDate).getTime() : 0;
      return (!from || t >= from.at.getTime()) && (!end || t < end.getTime());
    };
    // newest first, a page at a time until one more than the limit (to tell whether there are older ones);
    // the period check drops a few at its edges
    const found: FetchMessageObject[] = [];
    for (let stop = uids.length; stop > 0 && found.length <= limit; stop -= limit + 1) {
      const page = uids.slice(Math.max(0, stop - limit - 1), stop);
      const got = await client.fetchAll(page, { uid: true, emailId: acct.gmail, envelope: true, internalDate: true, flags: true, source: { maxLength: HEAD_BYTES } }, { uid: true });
      found.push(...got.filter(inPeriod).sort((a, b) => b.uid - a.uid));
      if (from && got.some((m) => !inPeriod(m) && new Date(m.internalDate ?? 0) < from.at)) break;
    }
    const mails = await Promise.all(found.slice(0, limit).map(async (m) => {
      let snippet = '';
      try {
        snippet = clip(squash((await simpleParser(m.source ?? Buffer.alloc(0))).text ?? ''), SNIPPET);
      } catch {}
      return {
        id: mailId(acct, mailbox, m), date: time(m.internalDate), from: address(m.envelope?.from), to: address(m.envelope?.to),
        subject: m.envelope?.subject ?? '', unread: !m.flags?.has('\\Seen'), snippet,
      };
    }));
    const lines = mails.map((m) => `[${m.id}] ${m.date} | ${m.from} | ${m.subject}${m.unread ? ' (unread)' : ''}: ${m.snippet}`);
    if (!mails.length) lines.push(`No mail in ${acct.name} ${mailbox} for this search.`);
    else if (found.length > limit) lines.push('(older matches not shown: narrow the search, or move "to" back)');
    return { account: acct.name, mailbox, mails, text: lines.join('\n') };
  });
}

export const PART = /^[1-9]\d{0,3}(?:\.[1-9]\d{0,3}){0,15}$/;
const MAX_REFS = 24;

function* attachmentNodes(node?: MessageStructureObject, part = '1'): Generator<{ part: string; node: MessageStructureObject }> {
  if (!node) return;
  if (node.type.startsWith('multipart/')) {
    for (const child of node.childNodes ?? []) yield* attachmentNodes(child, child.part);
    return;
  }
  // An encapsulated message is itself a part. Its internal numbers can overlap this part.
  const body = ['text/plain', 'text/html', 'text/x-amp-html'].includes(node.type);
  if (PART.test(part) && (!body || node.disposition === 'attachment' || filename(node))) yield { part, node };
}

const filename = (node: MessageStructureObject) => node.dispositionParameters?.filename ?? node.parameters?.name;

function attachmentRefs(id: string, structure?: MessageStructureObject) {
  const attachment_refs = [];
  for (const { part, node } of attachmentNodes(structure)) {
    if (attachment_refs.length === MAX_REFS) return { attachment_refs, attachment_refs_complete: false };
    const info = attachmentInfo({ kind: 'mail', id, part }, filename(node), node.type);
    attachment_refs.push({ part, name: info.name, media_type: info.media_type, inline: node.disposition === 'inline' });
  }
  return { attachment_refs, attachment_refs_complete: Boolean(structure) };
}

/** GET /mail/read?ids=INBOX:4521,personal#1781234567890123456: messages in full (text, recipients, attachment names and part references). */
export async function readMail(q: Query) {
  const ids = (param(q, 'ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!ids.length) throw new HttpError(400, 'ids: one or more ids from GET /mail, like INBOX:4521');
  if (ids.length > MAX_READ) throw new HttpError(400, `ids: at most ${MAX_READ} at a time`);
  // per account and mailbox (Gmail: All Mail), the iCloud uids or Gmail message ids to read there
  const groups = new Map<string, { name: string; mailbox?: string; uids: number[]; gmailIds: string[] }>();
  for (const id of ids) {
    const m = splitMailId(id);
    if (!m) throw new HttpError(400, `"${id}" is not a mail id; use an id from GET /mail, like INBOX:4521`);
    const mailbox = 'mailbox' in m ? m.mailbox : undefined;
    const key = `${m.name}\n${mailbox ?? ''}`;
    const g = groups.get(key) ?? { name: m.name, mailbox, uids: [], gmailIds: [] };
    if ('uid' in m) g.uids.push(m.uid);
    else g.gmailIds.push(m.gmailId);
    groups.set(key, g);
  }
  const mails: Record<string, unknown>[] = [];
  const fetchInto = async (client: ImapFlow, acct: Account, mailbox: string, uids: number[], wanted?: string[]) => {
    const got = (await client.fetchAll(uids, {
      uid: true, emailId: acct.gmail, internalDate: true, flags: true, bodyStructure: true, source: { maxLength: MAX_SOURCE },
    }, { uid: true })).filter((m) => !wanted || (m.emailId && wanted.includes(m.emailId)));
    for (const m of got) {
      const p = await simpleParser(m.source ?? Buffer.alloc(0));
      const id = mailId(acct, mailbox, m);
      mails.push({
        id, date: time(p.date ?? m.internalDate), from: parsedAddress(p.from), to: parsedAddress(p.to),
        cc: parsedAddress(p.cc), subject: p.subject ?? '', unread: !m.flags?.has('\\Seen'),
        body: clip((p.text ?? '').replace(/\n{3,}/g, '\n\n').trim(), MAX_BODY),
        ...attachmentRefs(id, m.bodyStructure),
        attachments: p.attachments.filter((a) => a.contentDisposition !== 'inline').map((a) => a.filename ?? a.contentType),
      });
    }
    return got.map((m) => m.emailId);
  };
  for (const g of groups.values()) {
    const acct = account(g.name);
    if (!acct.gmail) {
      await withMailbox(acct, g.mailbox, (client, mailbox) => fetchInto(client, acct, mailbox, g.uids));
      continue;
    }
    await inGmailMessages(acct, g.gmailIds, (client, mailbox, uids, wanted) => fetchInto(client, acct, mailbox, uids, wanted));
  }
  const missing = ids.filter((id) => !mails.some((m) => m.id === id));
  const text = [
    ...mails.map((m: any) => [
      `[${m.id}] ${m.date}`, `From: ${m.from}`, `To: ${m.to}`, ...(m.cc ? [`Cc: ${m.cc}`] : []), `Subject: ${m.subject}`,
      ...(m.attachment_refs.length ? [`Attachment parts: ${m.attachment_refs.map(
        (a: { part: string; name?: string; media_type?: string }) => `[${a.part}] ${a.name ?? a.media_type ?? 'attachment'}`,
      ).join(', ')}`] : m.attachments.length ? [`Attachments: ${m.attachments.join(', ')}`] : []), '', m.body,
    ].join('\n')),
    ...(missing.length ? [`Not found (deleted or moved?): ${missing.join(', ')}`] : []),
  ].join('\n\n---\n\n');
  return { mails, missing, text };
}

/** Download just the selected leaf from a mailbox opened read-only, then extract it locally. */
export async function readMailAttachment(q: Query) {
  const id = param(q, 'id') ?? '';
  const part = param(q, 'part') ?? '';
  const vision = attachmentVision(param(q, 'vision'));
  const result = await mailOriginal(id, part);
  return 'status' in result ? result : extractAttachment(result.info, result.bytes, vision);
}

export async function mailOriginal(id: string, part: string) {
  const parsed = splitMailId(id);
  if (!parsed || id.length > 220 || /[,\p{Cc}]/u.test(id) || ('uid' in parsed && (parsed.uid < 1 || parsed.uid > 0xffffffff))) {
    throw new HttpError(400, 'id must be a message id returned by the mail search');
  }
  if (!PART.test(part)) throw new HttpError(400, 'part must be a numeric MIME part from mail_read');
  const acct = account(parsed.name);
  const source = { kind: 'mail' as const, id, part };
  type ReadResult = { info: ReturnType<typeof attachmentInfo>; bytes: Buffer } | ReturnType<typeof unavailable>;
  const state: { result: ReadResult } = { result: unavailable(attachmentInfo(source), 'message_not_found') };
  const read = async (client: ImapFlow, _box: string, uids: number[]) => {
    const found = await client.fetchAll(uids, { uid: true, emailId: acct.gmail, bodyStructure: true }, { uid: true });
    const row = 'gmailId' in parsed ? found.find((m) => m.emailId === parsed.gmailId) : found.find((m) => m.uid === parsed.uid);
    if (!row) return [];
    const selected = [...attachmentNodes(row.bodyStructure)].find((entry) => entry.part === part);
    if (!selected) {
      state.result = unavailable(attachmentInfo(source), row.bodyStructure ? 'part_not_found' : 'mime_structure_unavailable');
      return [row.emailId];
    }
    const info = attachmentInfo(source, filename(selected.node), selected.node.type);
    // BODYSTRUCTURE size is transfer-encoded. The decoded stream has its own independent cap.
    if ((selected.node.size ?? 0) > MAX_ATTACHMENT_BYTES * 2) {
      state.result = unavailable(info, 'attachment_size_limit');
      return [row.emailId];
    }
    try {
      const { content } = await client.download(String(row.uid), part, {
        uid: true, maxBytes: MAX_ATTACHMENT_BYTES + 1, decodeText: false,
      });
      if (!content) {
        state.result = unavailable(info, 'part_not_found');
        return [row.emailId];
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of content) {
        size += chunk.length;
        if (size > MAX_ATTACHMENT_BYTES) {
          state.result = unavailable(info, 'attachment_size_limit');
          return [row.emailId];
        }
        chunks.push(chunk);
      }
      state.result = { info, bytes: Buffer.concat(chunks, size) };
    } catch {
      state.result = unavailable(info, 'mail_part_unavailable');
    }
    return [row.emailId];
  };
  if ('uid' in parsed) await withMailbox(acct, parsed.mailbox, (client, box) => read(client, box, [parsed.uid]));
  else await inGmailMessages(acct, [parsed.gmailId], read);
  return state.result;
}
