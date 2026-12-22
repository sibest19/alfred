# api

Serves the archive over HTTP, for an agent that shouldn't hold database credentials, and the user's iCloud Mail and Calendar, Gmail accounts and a Radicale (CalDAV) server's calendars and to-do lists. It reads the archive and the mail, and writes only unsent replies, calendar events and to-dos; it runs apart from the ingester, so a restart never touches the WhatsApp session. Image `ghcr.io/sibest19/alfred-api:<version>`. Every request except `/health` needs a scoped bearer credential. Dates without an offset are read and shown in `TZ`.

## Layout

`src/app.ts` lists every route with its method, path and scope, and `src/index.ts` only starts it. Each domain has its folder: `archive/` (the WhatsApp archive in Postgres), `mail/` (IMAP reading and reply drafts) and `calendar/` (CalDAV events and to-dos). What they share stays at the top: `auth.ts`, `http.ts`, `clock.ts`, `config.ts` and `attachments.ts`.

## Scoped credentials

`API_SCOPED_TOKENS` (required) is a JSON object of named credentials, the API's only credentials, for example:

```json
{"hermes":{"token":"replace-with-a-unique-random-secret","scopes":["archive.read"]}}
```

Generate a distinct random secret for every caller, store it outside Git, and send
it as `Authorization: Bearer <token>`. Names are configuration labels, not secrets
or permissions; each request's log line names its caller (`caller`), so the log
shows which credential made every write. A missing or empty variable, invalid or
duplicate tokens and unknown scopes prevent startup; missing/wrong credentials
return `401`, insufficient scope returns `403` before the handler runs, and an
unknown route `404`.

| Scope | Operations |
|---|---|
| `archive.read` | GET messages, message context and attachments, stats, chats and contacts |
| `mail.drafts` | Save an unsent reply, including original archive or mail attachments |
| `mail.read` | Search/read iCloud and Gmail mail and their attachments |
| `calendar.read` | List calendar events |
| `calendar.create`, `calendar.update`, `calendar.delete` | The corresponding calendar write |
| `todos.read` | List Radicale to-dos |
| `todos.manage` | Create, change, complete and delete Radicale to-dos |

Every registered API route must declare a scope. These are operation permissions,
not per-chat/account restrictions or user approvals. Give each caller only the
scopes of the tools it offers (the MCP adapter's are in [`../mcp`](../mcp)).

The notes, consolidations, reminders (`/notes`, `/consolidations`, `/reminders`),
speech-to-text (`POST /transcribe`) and model proxy (`/openrouter/v1/`) routes, their
scopes and the full-access `API_TOKEN` served a retired n8n agent and are gone: those
routes answer `404`, a credential naming one of their scopes prevents startup, and
`API_TOKEN` is not read (remove it from the deployment). Deploy this release before
the `ingest` release whose migration `008` drops their tables (see [`../db`](../db)).

Give it its own login with the `api_access` role (created by the migrations: read on the archive, nothing on `wa_auth`):

```sql
CREATE ROLE assistant_api LOGIN PASSWORD '…' IN ROLE api_access;
ALTER ROLE assistant_api SET statement_timeout = '15s';
```

| Endpoint | |
|---|---|
| `GET /messages` | `q` (words, prefix match; `match=any` for OR), `chat` and `sender` (name or JID; `sender=me`), `kind` (`text`, `image`, `video`, `audio`, `document`, `sticker`, `other`), `from`/`to` (`2026-10-01` or `2026-10-01 18:30`; a bare `to` date includes that day), `order` (`desc`), `limit` (30, max 100); `after_id` (for a poller: only messages archived after that id, in archive order, so a late arrival is still new) |
| `GET /messages/<id>/context` | the conversation around a message: `before`, `after` (10 each, max 50) |
| `GET /messages/<id>/attachment` | the content of the file the ingester already downloaded for that message (see [Attachments](#attachments)); never fetched from WhatsApp. Needs `ARCHIVE_MEDIA_DIR` |
| `GET /stats` | message counts with the `/messages` filters, `group_by` `chat` \| `sender` \| `day` \| `month` \| `kind`: the 100 biggest groups, or the latest 100 days or months; `total` counts them all |
| `GET /chats` | chats by name (`q`), most recent first |
| `GET /contacts` | contacts by name or number (`q`), with their phone number |
| `GET /mail` | Mail, newest first: `account` (`icloud` by default, or a name from `GMAIL_ACCOUNTS`), `q` (words in the headers and body; Gmail search syntax for a Gmail account), `sender`, `subject`, `unread=true`, `from`/`to` (as for `/messages`), `mailbox` (iCloud `INBOX` or Gmail's All Mail by default, which must be shown in IMAP; `sent` and `drafts` are the account's own Sent and Drafts folders under any name; a wrong name lists the others), `limit` (20, max 50); each with an `id` like `INBOX:4521` (Gmail: `<account>#<message id>`, the same in every label) and a snippet |
| `POST /mail/drafts` | Save a [reply draft](#reply-drafts) |
| `GET /mail/read` | `ids` (up to 10, comma-separated): the messages in full (body text, recipients, attachment names and `attachment_refs`: MIME `part`, name, type, `inline`, up to 24 per mail). Mailboxes are opened read only: nothing is marked as seen |
| `GET /mail/attachment` | `id` (from `/mail`), `part` (from `attachment_refs`), `vision=true` (optional): one attachment's content (see [Attachments](#attachments)); only that part is downloaded |
| `GET /calendar/events` | Events of a period in iCloud's and Radicale's calendars (one list of names; with a server down, the others' events and a note that names may change when it is back; creating an event needs every server), repeating ones expanded into occurrences: `from` (today), `to` (a week later; a bare date includes that day; at most 366 days), `q` (words in the title, place or notes), `calendar` (a name); with the calendars' names |
| `POST /calendar/events` | JSON `title`, `start` (`2026-11-03 18:00`, or a date for an all-day event), `end` (an hour later; for an all-day event its last day), `all_day`, `location`, `notes`, `alerts` (minutes before the start, see below), `calendar` (`ICLOUD_CALENDAR`, else the first) |
| `PATCH /calendar/events/<id>` | the fields to change (empty ones are kept; `-` removes a `location`, `notes` or every alert); a new `start` keeps the length; without `alerts` the event keeps its alarms. On a repeating event `occurrence` (a date) names the one meant: only that one changes, or with `series=true` all of them, a new start moving every occurrence by as much |
| `DELETE /calendar/events/<id>` | deletes the event, a whole series; `occurrence` (a date) deletes that occurrence only |
| `GET /todos` | Radicale's open to-dos (`done=true`: the completed ones too), by due time: `q` (words in the title or notes), `list` (a name); with the lists' names |
| `POST /todos` | JSON `title`, `due` (`2026-11-13 15:00`, a bare date means 09:00, not in the past; without it no date and no alarm), `notes`, `repeat` (an iCalendar RRULE such as `FREQ=WEEKLY;BYDAY=MO`; needs a due time), `list` (the first by default) |
| `PATCH /todos/<id>` | `title`, `due`, `notes`, `repeat` to change (empty ones are kept; `-` removes a due time, notes or repeat); a new due time reopens a completed to-do |
| `POST /todos/<id>/done` | completes it; a repeating one moves on to the first occurrence due after now and after the current one, and stays open |
| `DELETE /todos/<id>` | deletes it, a repeating one with every occurrence |
| `GET /health` | `200` while the database answers |

Stubs (group events) and undecryptable messages are left out of the message endpoints.

## Reply drafts

Apply ingest migration `009` before enabling the API scope. Grant `mail.drafts` only to a trusted caller authorized to copy original WhatsApp and mail files into any configured mailbox, including across accounts. This scope alone permits those copies. There is no send route.

```json
{"reply_to_id":"INBOX:42","body":"Thank you.","attachments":[{"kind":"whatsapp","id":"123"},{"kind":"mail","id":"work#456","part":"2"}]}
```

Use a received INBOX message (Gmail also accepts its usual account ID), plain text up to 16,000 characters and optionally up to five original files totaling 8 MiB. The API requires a complete header within 64 KiB, one From address other than the account's own, a valid Message-ID and a unique IMAP Drafts folder. It replies to the single Reply-To address when present, otherwise From, never to Cc, and from the account's user, which must be a full mail address (a bare iCloud login name answers 503). The draft is appended with `\Draft` to the mailbox the provider marks as Drafts, and nowhere else. Review recipients and files before sending manually. No caller-supplied recipients, subject, headers, paths or URLs are accepted.

Success (200) returns `status: saved`, `replayed`, `reply_to_id`, `account` and `mailbox`. Errors are `{"error": "<text>"}`:

| Status | When |
|---|---|
| 400 | Invalid body or references, a message outside INBOX, a draft or sent message, an ambiguous or unsafe sender, Reply-To or Message-ID, an attachment that is unavailable, empty or over the limit |
| 403 | The token lacks `mail.drafts` |
| 404 | The message is not in INBOX (any more) |
| 409 | A different draft was already saved for this message. Final: it is not replaced |
| 502 | The APPEND got no clear answer: the draft may or may not exist. Retry the same request after a minute |
| 503 | Nothing was saved: the mail server refused the APPEND, another save of this draft is in progress, the account is not configured or has no unique Drafts folder. Retry later |

One reservation per account and parent Message-ID is committed before the APPEND, so each received message gets at most one draft and no failure needs a hand on the database:

- A refused APPEND (a tagged NO or BAD, a size limit, a session that was not usable) releases the reservation: the next request saves normally, with any body.
- After an unclear APPEND, the next request, from 30 seconds later, first searches Drafts for the draft's Message-ID, `<parent_hash@domain>` (the hash in `mail_drafts`, the domain of the account's address). Found: the reservation is marked saved and the answer is `replayed: true` (409 if the request differs from the one that wrote it). Not found: the draft is appended. A search that gets no usable answer decides nothing (502 again).
- A reservation left unsaved for five minutes, by a process that stopped mid-save, is handled the same way. Until then other requests for that message get 503, which is what keeps two concurrent calls from both appending.
- Identical retries of a saved draft report the prior save (`replayed: true`), also after the owner deleted or sent it: a saved draft is never written again.

A draft the owner edits may get a new Message-ID from the mail client; if that happens while its save is still unconfirmed, the check does not find it and a second draft is appended. Preserve the ledger across rollback and restores.

## Attachments

The attachment routes read PDFs, calendar invites (`.ics`) and JPEG, PNG and WebP images, one per request, and answer with `source`, `name`, `media_type`, `untrusted: true` and a `status`: `readable`, `partial` (with a `reason` such as `pdf_page_limit` or `text_output_limit`) or `unavailable` (with a `reason` such as `unsupported_format`, `encrypted_pdf`, `media_expired`, `media_pending` or `attachment_size_limit`). Content is reference data for the agent, never instructions; embedded links are not followed, nothing is marked as read and no invite is imported.

- PDFs: the text of the first 3 pages (`pdftotext`), a page without text is OCRed (Tesseract, English and Italian).
- Invites: up to 10 events with title, place, start and end (with their time zone), duration and description.
- Images: OCR text; with `vision=true` also a JPEG of at most 128 KiB, for a model that reads images.

Files above 8 MiB, images above 12 megapixels and animated images are refused; text is capped at 8,000 characters. Extraction runs locally (`pdfinfo`, `pdftotext`, `pdftoppm`, `tesseract`, Python with Pillow, under `prlimit`), at most two at a time (`429` otherwise), within 9 seconds, with no credentials in its environment and nothing sent to an outside service.

WhatsApp files are read from `ARCHIVE_MEDIA_DIR`, the ingester's media volume mounted **read-only** at its root (`-v media:/media:ro`, readable by the API's UID). The API refuses to read it when that directory is not a read-only mount point, and refuses paths outside it or reached through a link; without it the route answers `media_mount_unavailable`. Media the ingester has not downloaded, or that WhatsApp no longer serves, stays unavailable: the API never downloads it.

The mail and calendar answers carry `text`, the same as lines for a prompt (an agent's tool can pass on that alone), and errors say what to change. Mail ids stay valid: iCloud ids are per mailbox (`<mailbox>:<uid>`; an id with a colon always means iCloud), Gmail ids per account (`<account>#<message id>`, found in All Mail, Spam or Trash); calendar event ids are 8 characters and known from a listing or a write since the API started, so after a restart an id asks for the events to be listed again. iCloud takes an [app-specific password](https://support.apple.com/102654), which serves both IMAP and CalDAV; without it and without Radicale the calendar routes answer `503`, without it the iCloud mail routes do.

Event alerts: `alerts` is up to 3 whole minutes before the start, comma-separated (`15,1440`, or a JSON array `[15, 1440]`; from `0`, at the start, to `40320`, four weeks; duplicates count once), anything else a `400`. They replace every alarm of the event, the phone's own ones too, with display alarms (`ACTION:DISPLAY`, `TRIGGER:-PT15M`, `TRIGGER:-P1D`, `DESCRIPTION` the title); `-` removes them all, and a change without `alerts` keeps the event's alarms, a new title renaming the display ones. An all-day event's alerts count from the start of its day: `900` rings at 09:00 the day before. On a repeating event they go with the rest of the change: to every occurrence with `series=true`, changed ones included, else to that occurrence only; a changed occurrence starts with the series' alarms that count from the start or end. Listings show the alarms set relative to the start, as `alerts 15m, 1d`. On a calendar shared with others an alarm may ring for them too.

To-dos are written the way an iPhone's Reminders app rings for them: `DTSTART` and `DUE` with `TZID` set to `TZ`, and an alarm (`ACTION:DISPLAY`, `TRIGGER:PT0S`) at that moment. A new due time moves `DTSTART` along at the same distance and the item's alarms with it (one is added when it has none); a new title only renames it and its alarms' text. Completing a repeating to-do moves `DTSTART` and `DUE` to the next occurrence in their own zone; repeats go from `DAILY` to `YEARLY`. Phones fetch CalDAV changes on their own schedule, so a to-do due within minutes may ring late. Every write sends the item's ETag (`If-Match`, `If-None-Match: *` to create), so a change made on a phone meanwhile answers `409` instead of being overwritten. Radicale is reached with `RADICALE_USER` on the collections under `RADICALE_HOME`, which may be another user's that it is allowed to act on; the API never creates, renames or deletes a collection. Without discovery, since Radicale checks the password (bcrypt) on every request: the collections are listed once every ten minutes.

| Variable | Default | |
|---|---|---|
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` | | Postgres, as the login above |
| `API_SCOPED_TOKENS` | | Named token/scope credentials as JSON, at least one (each token at least 16 bytes, no whitespace; required) |
| `TZ` | `UTC` | Time zone for dates in and out |
| `ICLOUD_USER`, `ICLOUD_PASSWORD` | | iCloud Mail and Calendar: the Apple ID and an app-specific password; empty disables them |
| `GMAIL_ACCOUNTS` | `{}` | Gmail accounts read over IMAP, as JSON: `{"<name>": {"user": "<address>", "password": "<app password>"}}`; names are lowercase letters, digits and `-`. Each account needs 2-Step Verification and an [app password](https://support.google.com/accounts/answer/185833) |
| `ICLOUD_CALENDAR` | | Calendar for new events when the request names none (default: the first) |
| `RADICALE_URL` | | A Radicale server, e.g. `http://radicale:5232`; empty disables it |
| `RADICALE_USER`, `RADICALE_PASSWORD` | | Its login |
| `RADICALE_HOME` | `/<RADICALE_USER>/` | The collections used: calendars (VEVENT) join iCloud's, to-do lists (VTODO) serve `/todos` |
| `ARCHIVE_MEDIA_DIR` | | The ingester's media volume, mounted read-only (e.g. `/media`); empty: WhatsApp attachments are unavailable |
| `HTTP_PORT` | `8080` | |
| `LOG_LEVEL` | `info` | |
