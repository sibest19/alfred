# Hermes

Alfred's agent: [Hermes Agent](https://github.com/NousResearch/hermes-agent), pinned by digest, with the Honcho memory
provider and a few changes made here (see [`Dockerfile`](Dockerfile)): it starts the CLI directly, so it runs
as any UID on a read-only root (the SSH sandbox backend also needs that UID in `/etc/passwd`: sandbox/README.md) with `HERMES_HOME` (`/opt/data`) as its only writable mount, and it never copies files
back from a remote terminal backend ([sandbox](../sandbox/README.md)). Run it with an init process. [`check.sh`](check.sh)
checks the built image offline.

Its tools are the [MCP adapter](../mcp/README.md) and, when configured, the [sandbox](../sandbox/README.md). Its
memory is a self-hosted [Honcho](../honcho/README.md).

## Alfred's plugin

The image carries Alfred's own Hermes plugin, [`plugin/`](plugin), off until enabled. It does two things.

**Preparing the next step.** It adds [`guidance.md`](plugin/guidance.md) to the system prompt of every new session, after memory: gather the context the
tools can reach, read the attachments that matter, check facts that change, keep published, inferred and confirmed
apart, and end with a concrete next step, without acting beyond what the owner asked and approved. A second section,
[`rules.md`](plugin/rules.md), holds the rules that hold for any installation: verify before stating, no secrets,
public-only web searches with their sources, follow-up checks and their `[SILENT]` answer, and confirmation before
anything is sent or shared. The persona (`SOUL.md`), the configuration and the approvals stay as they are; keep in
`SOUL.md` who the owner is, their accounts and calendars, the language and style, and what this installation allows,
and leave out what these sections already say. To enable it, list it in `config.yaml` and restart
Hermes; this also works with a `config.yaml` mounted read-only, which Hermes then leaves as it is:

```yaml
plugins:
  enabled: [alfred]
```

With a writable `config.yaml`, `hermes plugins enable alfred` adds the same entry.

Sessions already open keep their prompt; new ones get the guidance (`/new` in Telegram starts one).
`hermes plugins disable alfred` turns it off.

**Feedback on Telegram.** In the owner's private chat, a 👍 or 👎 reaction on one of Alfred's messages (a reply, a
scheduled job's result, a message from the [inbox](../mcp/README.md#incoming-requests-to-alfred)) records a vote for that
message, and Alfred answers under it with a short confirmation. A text reply to that confirmation is saved as the
vote's comment and never reaches the agent; Alfred marks it with 👌. Another reaction changes the vote, removing it
clears the vote and keeps the comment, and other emoji are ignored. Setting 👍 as Telegram's quick reaction (Settings,
Stickers and Emoji) makes it a double tap; 👎 is a long press. It uses Hermes's supported hooks only: reactions reach the
plugin after the gateway's authorization of the sender, and groups are ignored.

Votes and comments stay out of the conversation, the session history and Honcho, so a single vote never becomes a
preference by itself. They are kept in `plugin-data/alfred/feedback.sqlite3` in Hermes's data volume (saved with its
backup), each with the chat and message id, the time, and whether the message is in Hermes's index of recent replies;
the text of the reply is not copied. To read and delete them:

```sh
docker compose exec hermes hermes alfred-feedback            # latest 50; --limit N, --json
docker compose exec hermes hermes alfred-feedback --clear    # deletes every vote and comment
```

Reactions to the inbox's messages arrive only when the inbox sends with Hermes's own bot token. Telegram sends a bot
reaction updates in private chats; check after enabling that a 👍 gets its confirmation.

[`check.sh`](check.sh) checks that the plugin stays off until enabled, that once enabled the guidance and the persona
are both in the prompt, and runs [`plugin_test.py`](plugin_test.py): votes, changes, removals and comments through
Hermes's own plugin loader, Telegram reaction normalizer and CLI with a stand-in bot, comments kept after a restart, and
other messages passed on to the agent.

## Phone notifications

The image also carries Nous Research's
[mobile app connector](https://github.com/NousResearch/hermes-official-plugins/tree/main/hermes-mobile-app-connector),
at the commit the pinned Hermes release lists in its plugin catalog. Hermes normally downloads it at run time and
records it in `config.yaml`, which a read-only root and a read-only `config.yaml` don't allow. It does nothing until a
phone is paired from the Hermes app (Settings, Notifications, Instances, the server, Set up notifications). Then
finished chats, approvals, questions and scheduled jobs that have something to say reach the phone; Telegram chats are
left out, since Telegram notifies them itself.

Notifications go through the push relay the app sets. Previews are encrypted with a key shared with the phone; the
relay sees that something was sent, when, and session ids. The pairing is kept in `plugin-data/` in Hermes's data
volume.

A job delivered to `inbox,telegram` is both a message in Telegram and an unread chat in the apps, where a reply
continues it. The connector notifies it by itself: adding `push` to the job's targets would open another chat.

The connector can also read the phone's calendar, health data, contacts and location. To keep it to notifications:

```yaml
agent:
  disabled_toolsets: [mobile_device]
```

[`check.sh`](check.sh) runs [`connector_test.py`](connector_test.py): pairing and a push through a stand-in relay, with
no message text in the clear and `config.yaml` untouched.

## Voice messages

Hermes transcribes Telegram's voice notes but hands audio sent from its own apps to the agent as a file. This image
transcribes both, with the speech-to-text in `config.yaml`; any audio file attached in the apps counts as a voice
message. To use the [transcriber](../transcriber/README.md):

```yaml
stt:
  enabled: true
  provider: openai
  openai:
    base_url: http://transcriber:8000/v1
    api_key: local-transcriber # not checked, but Hermes needs one
    model: gpt-4o-mini-transcribe # any name but whisper-1: Hermes then asks for JSON
```

The agent gets the transcript and the path of the recording. A recording that can't be transcribed reaches it as a
note saying so. [`check.sh`](check.sh) runs [`voice_test.py`](voice_test.py): an app recording through a stand-in
speech-to-text service.

## Model on a ChatGPT plan

Instead of a pay-per-token API key, the model can run on a ChatGPT plan through Hermes's `openai-codex` provider. The
login is a device code, so it works inside the container:

```sh
docker compose exec hermes hermes auth add openai-codex   # open the printed URL, enter the code
docker compose exec hermes hermes model                   # ChatGPT or Codex Subscription, then the model
```

The credentials stay in Hermes's own `auth.json` in its data volume. In `config.yaml`:

```yaml
auth:
  adopt_external_logins: false
```

Otherwise Hermes may adopt a Codex CLI login from the same home, and the two would rotate one refresh token family
until one of them is logged out. Hermes's auxiliary tasks (smart approvals, memory review, compression) use the main
model unless set otherwise, so they run on the subscription too (see Limits for when they don't). `hermes dump` shows the provider in effect.

What changes with it:

- **Quota, not invoices.** The agent shares the plan's usage limits with any other Codex use of that account; when
  they run out, it stops answering until they reset. Scheduled jobs count against the same limits.
- **Data.** Messages and mail excerpts the agent reads go to OpenAI under the plan's terms, not through the
  zero-retention routing the [real-model trial](../smoke/hermes/README.md) uses. Check the account's data controls
  (model improvement off).
- If the login expires or is revoked, Hermes stops retrying the dead refresh token and asks for a new login: run the
  first command again.

Hermes does not document how its usage counts against a plan's Codex limits, nor whether a plan's terms cover an
always-on assistant: check both for the account you use.

## Limits

[`config.example.yaml`](config.example.yaml) bounds a run: no fallback provider, a single attempt per model call,
no recovery cycles after it, at most 40 turns, flagged commands decided by the owner instead of an auxiliary model,
no model call for session titles, and Hermes's own ChatGPT login only. [`check.sh`](check.sh) checks that each key
still exists in the pinned Hermes and that Hermes resolves the values the example sets.

With these settings a usage-limit reply, with or without a reset time, ends the run at once with an error: no
`Retry-After` wait, no other provider. Some connection and server errors get one more try after the client is rebuilt.
That holds only without `fallback_model` in the configuration (it adds a fallback too) and while Hermes can see no
other provider: its auxiliary tasks (compression, memory review, approvals in
`smart` mode) fall through to any other key or login in its environment or `auth.json` once the main model refuses,
and `free_only` covers only the OpenRouter step. Give Hermes no other provider credentials.

Hermes still has no hard wall-clock limit on a run (`mcp/GAPS.md`, HERMES-01): `run_budget_seconds` mainly asks the
model to wrap up. In a chat, `manual` approvals hold a run on each flagged command until the owner answers or
`approvals.timeout` (300 s by default) denies it; scheduled, API-server and webhook runs deny flagged commands
whatever the mode (`cron_mode`, `unattended_mode`).

## Scheduled jobs

Hermes's gateway runs scheduled jobs and delivers their results to a chat. They live in Hermes's data volume
(`cron/jobs.json`) and are created with `hermes cron create`. Two examples:

**Morning briefing**: one model run a day, delivered to the owner's chat.

```sh
hermes cron create "30 7 * * *" "Morning briefing for the owner. Today's events (calendar_events), to-dos due \
today or overdue (reminders_list), mail since yesterday morning worth attention (mail_search with from), and \
WhatsApp messages that may need a reply: whatsapp_search with after_id set to the latest last_whatsapp_id line \
anywhere in your previous run's output, or from yesterday morning if there is none. Be brief; skip empty sections. End with \
the line: last_whatsapp_id: <the highest message id you saw>" \
  --name briefing --deliver telegram:<chat id> --continuity --timezone <IANA zone> --no-wrap-response
```

`--continuity` gives each run the previous run's output (a failed run passes on its error report, with the run
before it inside), so the last line carries the WhatsApp cursor from one day to the next and shows in the message.
`--no-wrap-response` delivers the text alone, without Hermes's job header and footer. Due to-dos need no job of their own: the to-dos Alfred creates carry an
alarm at their due time, which the phone shows.

**WhatsApp archive down**: no model involved. [`scripts/ingest_health.py`](scripts/ingest_health.py) reads
ingest's `/health` and prints a line only when the connection is lost or comes back; Hermes delivers what it prints.
Copy it into the data volume's `scripts/` and:

```sh
hermes cron create "every 5m" --name ingest-down --no-agent --script ingest_health.py --deliver telegram:<chat id> \
  --no-wrap-response
```

Hermes reaches ingest at `INGEST_HEALTH_URL` (default `http://ingest:8080/health`): give the two a dedicated internal
network. Ingest's port serves only `/health` and `/metrics` (connection state and counters).

Scheduled runs get every tool Hermes has (terminal, web, delegation, ...) unless their list is set. Limit them to the
MCP server, by the name of its `mcp_servers` entry. This covers jobs without a toolset list of their own; a job the
agent creates from a chat (the `cronjob` toolset) can carry one that wins, so leave `cronjob` off the chat platforms
or cap every run with `agent.disabled_toolsets` (all platforms). This image also supports
`cron.disabled_toolsets` for restrictions that apply only to scheduled runs, even when a job
explicitly requests a blocked toolset. For example, to keep skill tools available in chat only:

```yaml
platform_toolsets:
  telegram: [alfred, skills]
  cron: [alfred]
cron:
  disabled_toolsets: [skills]
skills:
  write_approval: true
  guard_agent_created: true
```

Before rolling back to an image without this setting, move these restrictions to
`agent.disabled_toolsets` and restart the gateway to keep them in force.

Writes are refused unless approved earlier: `approvals.cron_mode` (`deny` by default) refuses flagged commands, and
a write tool on a `trust: untrusted` MCP server needs an approval nobody is there to give, except for a tool approved
"always" in a chat (kept in `command_allowlist`, which scheduled runs honour too) or with `approvals.mode: off`
([MCP-05](../mcp/GAPS.md)). Answer write prompts with "once" or "session" to keep scheduled runs read-only. To let a scheduled check save reply drafts unattended, approve only `mail_create_draft` "always" (it never sends; see [reply drafts](../api/README.md#reply-drafts)) and give its MCP server a per-call timeout above 90 seconds. [`check.sh`](check.sh) runs the ingest script through Hermes's job runner against a stand-in
`/health`, and checks that the scheduler resolves such a toolset list to the MCP server's tools only.
