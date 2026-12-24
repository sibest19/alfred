"""A recording sent from the Hermes apps, inside the built image, offline: the agent gets its transcript."""

import asyncio
import io
import json
import os
import pathlib
import threading
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer

heard = []


class SpeechToText(BaseHTTPRequestHandler):
    def do_POST(self):
        heard.append((self.path, self.rfile.read(int(self.headers["content-length"]))))
        body = json.dumps({"text": "Synthetic spoken request"}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


server = HTTPServer(("127.0.0.1", 0), SpeechToText)
threading.Thread(target=server.serve_forever, daemon=True).start()
pathlib.Path(os.environ["HERMES_HOME"], "config.yaml").write_text(f"""stt:
  enabled: true
  provider: openai
  openai: {{base_url: "http://127.0.0.1:{server.server_port}/v1", api_key: x, model: gpt-4o-mini-transcribe}}
""")

# shortcut: pinned Hermes internals, revisit when upgrading the Hermes image.
from gateway.config import GatewayConfig, Platform  # noqa: E402
from gateway.platforms.base import get_image_cache_dir  # noqa: E402
from gateway.platforms.event import MessageEvent  # noqa: E402
from gateway.run import GatewayRunner  # noqa: E402
from gateway.session import SessionSource  # noqa: E402
from gateway.session_ingress_media import admit_attachments, restore_attachments  # noqa: E402

recording = io.BytesIO()
with wave.open(recording, "wb") as clip:
    clip.setnchannels(1)
    clip.setsampwidth(2)
    clip.setframerate(16000)
    clip.writeframes(b"\x01\x00" * 16000)
staged = get_image_cache_dir() / "recording.wav"
staged.parent.mkdir(parents=True, exist_ok=True)
staged.write_bytes(recording.getvalue())

runner = GatewayRunner.__new__(GatewayRunner)
runner.config = GatewayConfig(stt_enabled=True)
runner.adapters = {}
runner._model, runner._base_url, runner._has_setup_skill = "m", "", lambda: False
source = SessionSource(platform=Platform.LOCAL, chat_id="1", chat_type="dm")
# What the apps' prompt.submit commits, and the turn it becomes
payload = admit_attachments([{"path": str(staged), "mime": "audio/wav"}])
event = MessageEvent(text="", source=source, **restore_attachments(payload))
prompt = asyncio.run(runner._prepare_inbound_message_text(event=event, source=source, history=[]))
assert "Synthetic spoken request" in prompt, prompt
assert "transcribe or process it yourself" not in prompt, prompt
assert len(heard) == 1 and heard[0][0] == "/v1/audio/transcriptions" and b"RIFF" in heard[0][1], [p for p, _ in heard]
print("ok: app voice message")
