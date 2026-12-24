"""Alfred's plugin for Hermes.

- Working instructions (guidance.md, rules.md) added to every new session's system prompt, after memory; the persona
  (SOUL.md) and the configuration stay as they are.
- Feedback on Telegram: a 👍 or 👎 reaction on one of Alfred's messages in the owner's private chat is recorded
  (feedback.py) and confirmed; a text reply to that confirmation becomes the vote's comment and never reaches the
  agent. `hermes alfred-feedback` lists them.
- Voice messages from the iPhone app: the app uploads them as files, so their transcript is added to the message.

Enabled with `hermes plugins enable alfred`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from pathlib import Path
from typing import Any, Optional

from .feedback import FeedbackStore, vote_from

logger = logging.getLogger(__name__)

GUIDANCE = Path(__file__).with_name("guidance.md").read_text(encoding="utf-8").strip()
RULES = Path(__file__).with_name("rules.md").read_text(encoding="utf-8").strip()

# What the owner reads in the chat; the only user-facing text of the plugin.
TEXT = {
    "up": "👍 registrato. Se vuoi aggiungere un commento, rispondi a questo messaggio.",
    "down": "👎 registrato. Se vuoi spiegare cosa andava fatto diversamente, rispondi a questo messaggio.",
    "removed": "Voto rimosso.",
    "commented": {"up": "👍 registrato, con il tuo commento.", "down": "👎 registrato, con il tuo commento.",
                  None: "Commento registrato."},
}

_store: Optional[FeedbackStore] = None
_telegram: dict[str, Any] = {}  # the live bot and its event loop, replaced on every (re)connect


def store() -> FeedbackStore:
    global _store
    if _store is None:
        from plugins.plugin_storage import plugin_data_dir
        _store = FeedbackStore(plugin_data_dir("alfred") / "feedback.sqlite3")
    return _store


def _private(chat_id: str) -> bool:
    # A private chat's id is the user's own, a positive number; groups and channels are negative.
    return chat_id.isdigit()


def _known_reply(chat_id: str, message_id: str) -> bool:
    """Whether Hermes's index of recently sent messages holds this one (older or inbox messages may be missing)."""
    try:
        from gateway import rich_sent_store
        return rich_sent_store.lookup(chat_id, message_id) is not None or bool(rich_sent_store.lookup_media(chat_id, message_id))
    except Exception:
        return False


def on_platform_event(platform: str = "", event_type: str = "", payload: Optional[dict] = None, **_: Any) -> None:
    """A reaction the gateway has already authorized: record the vote, then confirm it in the chat."""
    if platform != "telegram" or event_type != "reaction" or not payload:
        return
    chat_id, message_id = str(payload.get("chat_id") or ""), str(payload.get("message_id") or "")
    if not _private(chat_id) or not message_id.isdigit() or store().is_prompt(chat_id, message_id):
        return
    vote = vote_from(list(payload.get("emojis") or []))
    try:
        prompt_id = store().vote(chat_id, message_id, vote, _known_reply(chat_id, message_id))
    except Exception:
        logger.exception("alfred: could not record feedback")
        return
    bot, loop = _telegram.get("bot"), _telegram.get("loop")
    if bot is None or loop is None or (vote is None and prompt_id is None):
        return
    asyncio.run_coroutine_threadsafe(_confirm(bot, chat_id, message_id, vote, prompt_id), loop)


async def _confirm(bot: Any, chat_id: str, message_id: str, vote: Optional[str], prompt_id: Optional[str]) -> None:
    text = TEXT[vote] if vote else TEXT["removed"]
    try:
        if prompt_id:
            await bot.edit_message_text(chat_id=int(chat_id), message_id=int(prompt_id), text=text)
            return
        sent = await bot.send_message(chat_id=int(chat_id), text=text,
                                      reply_to_message_id=int(message_id), allow_sending_without_reply=True)
        store().set_prompt(chat_id, message_id, str(sent.message_id))
    except Exception as error:
        # "message is not modified" (the same vote again) and a deleted confirmation are not worth more.
        logger.info("alfred: feedback confirmation not sent: %s", error)


def telegram_handlers(app: Any, adapter: Any) -> None:
    """PTB wiring, run by the adapter on every connect: the bot for confirmations, and the comment handler. Hermes
    puts plugin handlers before its own, so a reply to a confirmation stops here; every other message goes on."""
    from telegram.ext import MessageHandler, filters

    _telegram.update(bot=app.bot, loop=asyncio.get_running_loop())

    class _ReplyToConfirmation(filters.MessageFilter):
        def filter(self, message: Any) -> bool:
            reply = message.reply_to_message
            return bool(message.chat.type == "private" and message.text and reply is not None
                        and store().is_prompt(str(message.chat.id), str(reply.message_id)))

    async def on_comment(update: Any, context: Any) -> None:
        message = update.effective_message
        chat_id, prompt_id = str(message.chat.id), str(message.reply_to_message.message_id)
        saved, vote = store().comment(chat_id, prompt_id, message.text)
        if not saved:
            return
        try:
            await context.bot.set_message_reaction(chat_id=message.chat.id, message_id=message.message_id, reaction="👌")
            await context.bot.edit_message_text(chat_id=message.chat.id, message_id=int(prompt_id),
                                                text=TEXT["commented"][vote])
        except Exception as error:
            logger.info("alfred: comment acknowledgement not sent: %s", error)

    app.add_handler(MessageHandler(_ReplyToConfirmation(), on_comment))


def transcribe_voice_messages(user_message: Any = "", **_: Any) -> Optional[dict]:
    """Hermes transcribes Telegram's voice notes, but hands the agent the iPhone app's as @file:…/voice-message-….m4a."""
    from hermes_constants import get_hermes_home
    from speech.transcription.transcriber import transcribe_audio

    notes = []
    for name in dict.fromkeys(re.findall(r"attachments/(voice-message[\w-]*\.m4a)", str(user_message))):
        path = get_hermes_home() / "attachments" / name
        if path.is_file():
            result = transcribe_audio(str(path))
            notes.append(f'[The user sent a voice message, {name}. Its transcript, to answer as their message: '
                         f'"{result["transcript"]}"]' if result.get("success") else
                         f"[The user sent a voice message, {name}, and its transcription failed: say so, don't try to "
                         "transcribe it yourself.]")
    return {"context": "\n".join(notes)} if notes else None


def _cli_setup(parser: Any) -> None:
    parser.add_argument("--limit", type=int, default=50, help="most recent entries to show (default 50)")
    parser.add_argument("--json", action="store_true", help="one JSON object per line")
    parser.add_argument("--clear", action="store_true", help="delete every recorded vote and comment")


def _cli(args: Any) -> None:
    if args.clear:
        print(f"Deleted {store().clear()} feedback entries.")
        return
    for row in store().rows(limit=max(1, args.limit)):
        if args.json:
            print(json.dumps(row, ensure_ascii=False))
            continue
        vote = {"up": "👍", "down": "👎"}.get(row["vote"], "–")
        ref = f"chat {row['chat_id']} message {row['message_id']}" + ("" if row["known_reply"] else " (not in Alfred's index)")
        print(f"{row['commented_at'] or row['voted_at']}  {vote}  {ref}" + (f"\n    {row['comment']}" if row["comment"] else ""))


def register(ctx: Any) -> None:
    ctx.register_system_prompt_section("alfred.next-step", GUIDANCE)
    ctx.register_system_prompt_section("alfred.rules", RULES)
    ctx.register_hook("gateway_platform_event", on_platform_event)
    ctx.register_hook("pre_llm_call", transcribe_voice_messages)
    ctx.register_telegram_handler(telegram_handlers)
    ctx.register_cli_command("alfred-feedback", "Votes and comments given to Alfred's Telegram messages",
                             _cli_setup, _cli)
