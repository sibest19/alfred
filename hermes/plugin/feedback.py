"""The owner's 👍/👎 on Alfred's Telegram messages, with an optional comment, kept apart from the conversation.

One row per reacted message, keyed by chat and message id: a later reaction replaces the vote, removing it clears it,
and a comment is a reply to the confirmation Alfred sends after a vote. Nothing here reaches the agent or its memory.
"""

from __future__ import annotations

import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

VOTES = {"👍": "up", "👎": "down"}
MAX_COMMENT = 2000

_SCHEMA = """
CREATE TABLE IF NOT EXISTS feedback (
    chat_id      TEXT NOT NULL,
    message_id   TEXT NOT NULL,
    vote         TEXT CHECK (vote IN ('up', 'down')),
    comment      TEXT,
    known_reply  INTEGER NOT NULL,
    prompt_id    TEXT,
    voted_at     TEXT,
    commented_at TEXT,
    PRIMARY KEY (chat_id, message_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS feedback_prompt ON feedback (chat_id, prompt_id);
"""


def vote_from(emojis: list[str]) -> Optional[str]:
    """The vote a reaction set means: the last 👍 or 👎 in it, None when it holds neither."""
    found = [VOTES[e] for e in emojis if e in VOTES]
    return found[-1] if found else None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class FeedbackStore:
    def __init__(self, path: Path):
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.executescript(_SCHEMA)
        self._lock = threading.Lock()

    def vote(self, chat_id: str, message_id: str, vote: Optional[str], known_reply: bool) -> Optional[str]:
        """Record (or clear) the vote; returns the confirmation message id to edit, if one was sent before."""
        with self._lock:
            row = self._db.execute("SELECT prompt_id FROM feedback WHERE chat_id = ? AND message_id = ?",
                                   (chat_id, message_id)).fetchone()
            if row is None and vote is None:
                return None
            self._db.execute(
                "INSERT INTO feedback (chat_id, message_id, vote, known_reply, voted_at) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT (chat_id, message_id) DO UPDATE SET vote = excluded.vote, voted_at = excluded.voted_at, "
                "known_reply = max(known_reply, excluded.known_reply)",
                (chat_id, message_id, vote, int(known_reply), _now()))
            return row[0] if row else None

    def set_prompt(self, chat_id: str, message_id: str, prompt_id: str) -> None:
        with self._lock:
            self._db.execute("UPDATE feedback SET prompt_id = ? WHERE chat_id = ? AND message_id = ?",
                             (prompt_id, chat_id, message_id))

    def is_prompt(self, chat_id: str, message_id: str) -> bool:
        with self._lock:
            return self._db.execute("SELECT 1 FROM feedback WHERE chat_id = ? AND prompt_id = ?",
                                    (chat_id, message_id)).fetchone() is not None

    def comment(self, chat_id: str, prompt_id: str, text: str) -> tuple[bool, Optional[str]]:
        """Attach a comment to the message whose confirmation it replies to: (saved, that message's vote)."""
        text = text.strip()[:MAX_COMMENT]
        with self._lock:
            row = self._db.execute(
                "UPDATE feedback SET comment = ?, commented_at = ? WHERE chat_id = ? AND prompt_id = ? RETURNING vote",
                (text, _now(), chat_id, prompt_id)).fetchone() if text else None
            return (row is not None, row[0] if row else None)

    def rows(self, limit: int = 50) -> list[dict]:
        with self._lock:
            cursor = self._db.execute(
                "SELECT chat_id, message_id, vote, comment, known_reply, voted_at, commented_at FROM feedback "
                "WHERE vote IS NOT NULL OR comment IS NOT NULL ORDER BY coalesce(commented_at, voted_at) DESC LIMIT ?",
                (limit,))
            names = [c[0] for c in cursor.description]
            return [dict(zip(names, r)) | {"known_reply": bool(r[4])} for r in cursor.fetchall()]

    def clear(self) -> int:
        with self._lock:
            return self._db.execute("DELETE FROM feedback").rowcount
