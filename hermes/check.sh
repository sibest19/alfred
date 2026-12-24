#!/usr/bin/env bash
# The built image, offline, as an arbitrary non-root UID with a read-only root: its own entrypoint starts the CLI, and
# the Honcho provider loads through Hermes's own discovery.
set -euo pipefail
image=${HERMES_IMAGE:-alfred-hermes:smoke}
run() { docker run --rm --init --network none --read-only --tmpfs /tmp --tmpfs /opt/data:uid=65534,gid=65534 -u 65534:65534 "$@"; }
run "$image" --help >/dev/null
run --entrypoint /opt/hermes/.venv/bin/python "$image" -c '
from plugins.memory import discover_memory_providers, load_memory_provider
import honcho
names = [p[0] for p in discover_memory_providers()]
assert "honcho" in names, names
assert load_memory_provider("honcho", register_skills=False) is not None
print("ok: honcho provider", honcho.__version__ if hasattr(honcho, "__version__") else "")'
# The example limits (config.example.yaml): every key exists in this Hermes, and the values Hermes resolves at run time
# are the ones the example sets (the loader alone keeps any value, even one Hermes then ignores or clamps)
run -e HERMES_HOME=/opt/data -v "$(cd "$(dirname "$0")" && pwd)/config.example.yaml:/check/config.yaml:ro" \
  --entrypoint /opt/hermes/.venv/bin/python "$image" -c '
import shutil
shutil.copy("/check/config.yaml", "/opt/data/config.yaml")
# shortcut: pinned Hermes internals, revisit when upgrading the Hermes image.
from hermes_cli.config import load_config, read_raw_config, resolve_turn_limit
from hermes_cli.config_defaults import DEFAULT_CONFIG
example, loaded = read_raw_config(), load_config()
assert example, "config.example.yaml not read"
def leaves(tree, path=()):
    for key, value in tree.items():
        yield from leaves(value, path + (key,)) if isinstance(value, dict) else [(path + (key,), value)]
for path, value in leaves(example):
    default = DEFAULT_CONFIG
    for key in path:
        assert key in default, "not a Hermes setting: " + ".".join(path)
        default = default[key]

from run_agent import AIAgent
from agent.auxiliary_client import _aux_openrouter_settings
from agent.credential_sources import adopt_external_logins_enabled
from agent.title_generator import _auto_title_enabled, _model_title_upgrade_enabled
from hermes_cli.fallback_config import get_fallback_chain
from tools.approval_context import _get_approval_mode
agent = AIAgent(base_url="http://127.0.0.1:9/v1", api_key="x", provider="custom", model="m", quiet_mode=True,
                enabled_toolsets=[])
resolved = {
    "attempts": agent._api_max_retries, "recovery_cycles": agent._auto_recovery_cycles,
    "fallbacks": get_fallback_chain(loaded), "run_budget": agent.run_budget_seconds,
    "max_turns": resolve_turn_limit(loaded["agent"]["max_turns"]), "approvals": _get_approval_mode(),
    "adopt_logins": adopt_external_logins_enabled(), "free_only": _aux_openrouter_settings()[0],
    "auto_titles": _auto_title_enabled(), "title_upgrade": _model_title_upgrade_enabled(),
}
assert resolved == {
    "attempts": 1, "recovery_cycles": 0, "fallbacks": [], "run_budget": 300, "max_turns": 40, "approvals": "manual",
    "adopt_logins": False, "free_only": True, "auto_titles": True, "title_upgrade": False,
}, resolved
print("ok: example limits")'
# Scheduled jobs (README.md): the ingest alert script through Hermes's own job runner, against a local stand-in for
# ingest's /health; and a cron toolset list naming only the MCP server leaves scheduled runs only its tools.
run -e HERMES_HOME=/opt/data -v "$(cd "$(dirname "$0")" && pwd)/scripts/ingest_health.py:/check/ingest_health.py:ro" \
  --entrypoint /opt/hermes/.venv/bin/python "$image" -c '
import http.server, json, os, shutil, threading
health = {}
class Ingest(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(health["code"])
        self.end_headers()
        self.wfile.write(json.dumps({"connection": health["connection"]}).encode())
    def log_message(self, *args):
        pass
server = http.server.HTTPServer(("127.0.0.1", 0), Ingest)
threading.Thread(target=server.serve_forever, daemon=True).start()
os.environ["INGEST_HEALTH_URL"] = "http://127.0.0.1:%d/health" % server.server_port
os.makedirs("/opt/data/scripts")
shutil.copy("/check/ingest_health.py", "/opt/data/scripts/ingest_health.py")
# shortcut: pinned Hermes internals, revisit when upgrading the Hermes image.
from cron.jobs import create_job
from cron.scheduler import run_job
from cron.scheduler import _resolve_cron_enabled_toolsets
job = create_job(None, "every 5m", name="ingest-down", script="ingest_health.py", no_agent=True, deliver="local")
said = []
for code, connection in ((200, "open"), (503, "close"), (503, "close"), (200, "open")):
    health.update(code=code, connection=connection)
    ok, _, reply, error = run_job(job)
    assert ok and not error, (ok, error)
    said.append(reply)
assert said[0] == said[2] == "[SILENT]", said
assert said[1].startswith("WhatsApp archive is down: ingest reports close."), said
assert said[3].startswith("WhatsApp archive is back"), said
# In the data volume, not a tmpfs: a restart must not forget an outage
assert open("/opt/data/cron/ingest_health.state").read() == "up"
cron = _resolve_cron_enabled_toolsets({}, {"mcp_servers": {"alfred": {"url": "http://mcp:8080/mcp", "trust": "untrusted"}},
                                           "platform_toolsets": {"cron": ["alfred"]}})
assert cron == ["alfred"], cron
from cron.scheduler import _resolve_cron_disabled_toolsets
from tools.toolsets import _get_platform_tools, _select_tool_names
cfg = {"platform_toolsets": {"telegram": ["skills"], "cron": ["memory"]},
       "agent": {"disabled_toolsets": ["browser"]}, "cron": {"disabled_toolsets": ["skills"]}}
skills = {"skills_list", "skill_view", "skill_manage"}
chat = _get_platform_tools(cfg, "telegram")
assert skills <= _select_tool_names(list(chat), cfg["agent"]["disabled_toolsets"], True)
job_tools = _resolve_cron_enabled_toolsets({"enabled_toolsets": ["skills", "memory"]}, cfg)
blocked = _resolve_cron_disabled_toolsets(cfg)
assert {"browser", "cronjob", "skills"} <= set(blocked)
assert skills.isdisjoint(_select_tool_names(job_tools, blocked, True))
assert "skills" not in _resolve_cron_disabled_toolsets({})
print("ok: scheduled jobs")'
# Alfred's plugin (plugin/): bundled but off until enabled; once enabled its guidance joins every new session's
# system prompt, and the persona stays the one in SOUL.md.
run -e HERMES_HOME=/opt/data --entrypoint /bin/sh "$image" -c '
set -e
printf "Persona check line.\n" > /opt/data/SOUL.md
/opt/hermes/.venv/bin/python - <<PY
from run_agent import AIAgent
from agent.system_prompt import build_system_prompt
def prompt():
    return build_system_prompt(AIAgent(base_url="http://127.0.0.1:9/v1", api_key="x", provider="custom", model="m",
                                       quiet_mode=True, enabled_toolsets=[]))
p = prompt()
assert "Persona check line." in p
assert "Opening hours are not availability" not in p
PY
/opt/hermes/.venv/bin/python -m hermes_cli.main plugins enable alfred >/dev/null
/opt/hermes/.venv/bin/python - <<PY
from run_agent import AIAgent
from agent.system_prompt import build_system_prompt
p = build_system_prompt(AIAgent(base_url="http://127.0.0.1:9/v1", api_key="x", provider="custom", model="m",
                                quiet_mode=True, enabled_toolsets=[]))
assert "Persona check line." in p and "Opening hours are not availability" in p and "answer exactly [SILENT]" in p, p[-1500:]
print("ok: alfred plugin")
PY'
# Feedback on Telegram (plugin/feedback.py): Hermes's own loader, reaction normalizer and CLI, with a stand-in bot
run -e HERMES_HOME=/opt/data -v "$(cd "$(dirname "$0")" && pwd)/plugin_test.py:/check/plugin_test.py:ro" \
  --entrypoint /opt/hermes/.venv/bin/python "$image" /check/plugin_test.py
echo "ok: alfred feedback"
# Voice messages (README.md): one sent from the apps reaches the agent as text, through the configured speech-to-text
run -e HERMES_HOME=/opt/data -v "$(cd "$(dirname "$0")" && pwd)/voice_test.py:/check/voice_test.py:ro" \
  --entrypoint /opt/hermes/.venv/bin/python "$image" /check/voice_test.py
# Phone notifications (README.md): the bundled connector pairs and pushes through a stand-in relay, with the preview
# encrypted and a read-only config.yaml left as it is
run -e HERMES_HOME=/opt/data -v "$(cd "$(dirname "$0")" && pwd)/connector_test.py:/check/connector_test.py:ro" \
  --entrypoint /opt/hermes/.venv/bin/python "$image" /check/connector_test.py
