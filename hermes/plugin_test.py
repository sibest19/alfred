"""Alfred's plugin against Hermes's own plugin loader, Telegram reaction normalizer and CLI, with a stand-in bot.

Run with Hermes's Python, HERMES_HOME set to an empty directory, from Hermes's source or image directory:
    python -m unittest /path/to/hermes/plugin_test.py
In the image the plugin is bundled; elsewhere it is installed from plugin/ next to this file as a user plugin.
"""

import asyncio
import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

HOME = Path(os.environ["HERMES_HOME"])
SOURCE = Path(__file__).with_name("plugin")
if not Path("plugins/alfred/plugin.yaml").exists():  # not bundled: install as a user plugin
    shutil.copytree(SOURCE, HOME / "plugins" / "alfred", dirs_exist_ok=True)
subprocess.run([sys.executable, "-m", "hermes_cli.main", "plugins", "enable", "alfred"], check=True,
               capture_output=True)

from hermes_cli.lifecycle import has_hook, invoke_hook  # noqa: E402
from hermes_cli.plugins import discover_plugins, get_plugin_manager  # noqa: E402
from plugins.platforms.telegram.adapter import TelegramAdapter  # noqa: E402

discover_plugins()
manager = get_plugin_manager()
alfred = sys.modules[next(m for m in sys.modules if m.endswith("alfred") and hasattr(sys.modules[m], "on_platform_event"))]
feedback = sys.modules[alfred.__name__ + ".feedback"]

OWNER = "123456789"


def reaction(message_id, *emojis, chat_id=OWNER):
    """A message_reaction update as PTB delivers it, through the real adapter's normalizer."""
    update = SimpleNamespace(message_reaction=SimpleNamespace(
        chat=SimpleNamespace(id=int(chat_id), type="private"), message_id=message_id,
        new_reaction=[SimpleNamespace(emoji=e, custom_emoji_id=None) for e in emojis]), edited_message=None)
    return TelegramAdapter._normalize_reaction_event(object.__new__(TelegramAdapter), update)


class Bot:
    def __init__(self):
        self.calls, self.next_id = [], 9000

    async def send_message(self, **kwargs):
        self.calls.append(("send", kwargs))
        self.next_id += 1
        return SimpleNamespace(message_id=self.next_id)

    async def edit_message_text(self, **kwargs):
        self.calls.append(("edit", kwargs))

    async def set_message_reaction(self, **kwargs):
        self.calls.append(("react", kwargs))


class App:
    def __init__(self, bot):
        self.bot, self.handlers = bot, []

    def add_handler(self, handler, group=0):
        self.handlers.append(handler)


def text_message(message_id, text, reply_to=None, chat_id=OWNER, chat_type="private"):
    return SimpleNamespace(message_id=message_id, text=text, chat=SimpleNamespace(id=int(chat_id), type=chat_type),
                           reply_to_message=None if reply_to is None else SimpleNamespace(message_id=reply_to))


class FeedbackTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        alfred.store().clear()
        self.bot, self.app = Bot(), None
        self.app = App(self.bot)
        for factory, plugin in manager.get_platform_handler_factories("telegram"):
            if plugin == "alfred":
                factory(self.app, adapter=None)
        self.comment_handler = self.app.handlers[0]

    async def react(self, *args, **kwargs):
        invoke_hook("gateway_platform_event", **reaction(*args, **kwargs))
        for _ in range(20):
            await asyncio.sleep(0)

    async def comment(self, message):
        if not self.comment_handler.filters.filter(message):
            return False
        await self.comment_handler.callback(SimpleNamespace(effective_message=message), SimpleNamespace(bot=self.bot))
        return True

    def test_registered_through_hermes(self):
        self.assertTrue(has_hook("gateway_platform_event"))
        self.assertIn("alfred-feedback", manager._cli_commands)

    async def test_vote_change_removal_and_comment_after_restart(self):
        await self.react(501, "👍")
        self.assertEqual(self.bot.calls[0][0], "send")
        self.assertEqual(self.bot.calls[0][1]["reply_to_message_id"], 501)
        prompt = self.bot.next_id
        await self.react(501, "👍")  # the same reaction again: one record, the confirmation edited
        await self.react(501, "🔥", "👎")
        rows = alfred.store().rows()
        self.assertEqual([(r["message_id"], r["vote"]) for r in rows], [("501", "down")])
        self.assertEqual([c[0] for c in self.bot.calls], ["send", "edit", "edit"])
        self.assertEqual(self.bot.calls[-1][1]["message_id"], prompt)
        # Reacting to the confirmation itself records nothing
        await self.react(prompt, "👍")
        self.assertEqual(len(alfred.store().rows()), 1)

        # A restart: a new store on the same file still knows the confirmation
        alfred._store = feedback.FeedbackStore(feedback.Path(alfred.store()._db.execute(
            "PRAGMA database_list").fetchone()[2]))
        self.assertTrue(await self.comment(text_message(700, "  Too long, keep it short.  ", reply_to=prompt)))
        row = alfred.store().rows()[0]
        self.assertEqual((row["vote"], row["comment"]), ("down", "Too long, keep it short."))
        self.assertEqual(self.bot.calls[-2][0], "react")
        self.assertEqual(self.bot.calls[-1][1]["text"], alfred.TEXT["commented"]["down"])

        await self.react(501)  # reaction removed: the vote goes, the comment stays
        self.assertEqual(alfred.store().rows()[0]["vote"], None)
        self.assertEqual(self.bot.calls[-1][1]["text"], alfred.TEXT["removed"])

    async def test_other_messages_pass_through(self):
        await self.react(601, "👍")
        prompt = self.bot.next_id
        # Not a reply to a confirmation, a reply to another message, a group, media without text: the agent gets them
        for message in (text_message(1, "hello"), text_message(2, "about this", reply_to=601),
                        text_message(3, "x", reply_to=prompt, chat_id="-100123", chat_type="supergroup"),
                        text_message(4, None, reply_to=prompt)):
            self.assertFalse(await self.comment(message))
        self.assertIsNone(alfred.store().rows()[0]["comment"])

    async def test_ignored_reactions(self):
        await self.react(801, "🔥")  # no vote, nothing recorded, nothing sent
        await self.react(802, "👍", chat_id="-100123")  # a group
        self.assertEqual(alfred.store().rows(), [])
        self.assertEqual(self.bot.calls, [])

    async def test_cli_lists_and_clears(self):
        await self.react(901, "👎")
        run = lambda *a: subprocess.run([sys.executable, "-m", "hermes_cli.main", "alfred-feedback", *a],
                                        check=True, capture_output=True, text=True).stdout
        listed = [json.loads(line) for line in run("--json").splitlines()]
        self.assertEqual([(r["chat_id"], r["message_id"], r["vote"]) for r in listed], [(OWNER, "901", "down")])
        self.assertIn("👎", run())
        self.assertIn("Deleted 1", run("--clear"))
        self.assertEqual(run("--json"), "")


if __name__ == "__main__":
    unittest.main()
