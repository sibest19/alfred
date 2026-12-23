"""The bundled mobile connector inside the built image, offline: pairing, then one push through a stand-in relay."""

import importlib.util
import json
import os
import pathlib
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

config = pathlib.Path(os.environ["HERMES_HOME"], "config.yaml")
config.write_text("agent:\n  disabled_toolsets: [mobile_device]\n")
config.chmod(0o444)
before = config.read_bytes()
sent = []


class Relay(BaseHTTPRequestHandler):
    def do_POST(self):
        sent.append((self.path, json.loads(self.rfile.read(int(self.headers["content-length"])) or b"{}")))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


relay = HTTPServer(("127.0.0.1", 0), Relay)
threading.Thread(target=relay.serve_forever, daemon=True).start()

# shortcut: pinned Hermes and connector internals, revisit when upgrading the Hermes image.
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from cron.scheduler_delivery import _deliver_result  # noqa: E402
from gateway.platform_registry import platform_registry  # noqa: E402
from hermes_cli.config import load_config  # noqa: E402
from hermes_cli.plugins import discover_plugins  # noqa: E402
from tools.toolsets import _select_tool_names  # noqa: E402

discover_plugins()
# Bundled platforms load at first use, as when the gateway starts
assert any(entry.name == "push" for entry in platform_registry.all_entries()), "connector not bundled"

source = "/opt/hermes/plugins/hermes-mobile-app-connector/dashboard/plugin_api.py"
spec = importlib.util.spec_from_file_location("connector_api", source)
api = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = api
spec.loader.exec_module(api)
app = FastAPI()
app.include_router(api.router)
answer = TestClient(app).post("/pair", json={"relay_url": f"http://127.0.0.1:{relay.server_port}"})
assert answer.status_code == 200, answer.text

error = _deliver_result({"id": "check", "name": "check", "deliver": "push"}, "Synthetic secret line")
assert not error, error
deadline = time.monotonic() + 10
while not sent and time.monotonic() < deadline:
    time.sleep(0.1)
assert any(path.endswith("/notify") for path, _ in sent), sent
assert "Synthetic secret" not in json.dumps(sent), "message text sent in the clear"
assert config.read_bytes() == before, "config.yaml rewritten"
# README.md: the documented denylist entry removes the phone tools
blocked = load_config()["agent"]["disabled_toolsets"]
assert any(n.startswith("mobile_") for n in _select_tool_names(["mobile_device"], [], True)), "toolset renamed upstream"
assert not any(n.startswith("mobile_") for n in _select_tool_names(["mobile_device"], blocked, True))
print("ok: mobile connector")
