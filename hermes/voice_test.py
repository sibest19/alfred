"""A voice message sent from the iPhone app, inside the built image, offline: Alfred's plugin adds its transcript."""

import json
import os
import pathlib
import threading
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

from plugins.alfred import transcribe_voice_messages  # noqa: E402

attachments = pathlib.Path(os.environ["HERMES_HOME"], "attachments")
attachments.mkdir()
for name in ("voice-message-1A2B-3C4D.m4a", "song.m4a"):
    (attachments / name).write_bytes(b"\0\0\0\x1cftypM4A synthetic")
# The text the app sends after uploading the file: its reference, relative or absolute
for folder in (".hermes/attachments", attachments):
    added = transcribe_voice_messages(user_message=f"@file:{folder}/voice-message-1A2B-3C4D.m4a\n\nand this")
    assert added and "Synthetic spoken request" in added["context"], added
assert len(heard) == 2 and all(p == "/v1/audio/transcriptions" and b"ftypM4A" in b for p, b in heard), heard
# Other files, missing ones and plain text are left alone
for text in ("@file:.hermes/attachments/song.m4a", "@file:.hermes/attachments/voice-message-gone.m4a", "hello"):
    assert transcribe_voice_messages(user_message=text) is None, text
assert len(heard) == 2, heard
server.shutdown()
server.server_close()
added = transcribe_voice_messages(user_message=f"@file:{attachments}/voice-message-1A2B-3C4D.m4a")
assert added and "transcription failed" in added["context"], added
print("ok: app voice message")
