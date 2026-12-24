# Hermes Agent with Plastic Labs' Honcho memory provider and Nous Research's mobile app connector, which the official
# image lists as external plugins.
# The provider is pinned to a commit and archive hash, its SDK to a hash-locked requirements file, so nothing is
# downloaded at runtime. The entrypoint runs Hermes's CLI directly instead of the inherited s6 /init, which only starts
# as root or UID 10000: this image runs as any UID with a read-only root filesystem, with HERMES_HOME (/opt/data) as
# its only writable mount. Run it with an init process (`docker run --init`, compose `init: true`).
FROM node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS plugin
# Honcho memory provider v1.2.0
ADD --checksum=sha256:0aa21263ab3beb501bc023216c59682459199c91303f70d0ac57dfc456d8d12b https://api.github.com/repos/plastic-labs/honcho/tarball/894b88321872e01702a1aa638ddfdde6ad60f173 /tmp/honcho.tar.gz
RUN mkdir /plugin && tar -xzf /tmp/honcho.tar.gz --strip-components=2 -C /plugin plastic-labs-honcho-894b883/hermes-plugin-honcho

FROM nousresearch/hermes-agent:v1.0.8@sha256:9e2becbb852d515be0261ae813bffbfc5bd0389446e90e7518f93b4d58be90a0 AS hermes

# The connector at the commit this Hermes release pins in its own plugin catalog, so the two always match
FROM hermes AS connector
RUN /opt/hermes/.venv/bin/python - <<'PY'
import pathlib, re, shutil, subprocess
from ruamel.yaml import YAML
name = "hermes-mobile-app-connector"
entry = YAML(typ="safe").load(pathlib.Path(f"/opt/hermes/plugin-catalog/{name}.yaml"))
assert entry["repo"] == "https://github.com/NousResearch/hermes-official-plugins", entry["repo"]
assert re.fullmatch("[0-9a-f]{40}", entry["sha"]), entry["sha"]
def git(*args):
    subprocess.run(["git", "-C", "/tmp/plugins", *args], check=True)
subprocess.run(["git", "init", "-q", "/tmp/plugins"], check=True)
git("fetch", "-q", "--depth", "1", entry["repo"], entry["sha"])
git("checkout", "-q", "FETCH_HEAD")
shutil.copytree(f"/tmp/plugins/{entry['subdir']}", "/connector", ignore=shutil.ignore_patterns("tests"))
shutil.copy("/tmp/plugins/LICENSE", "/connector/LICENSE")
PY

FROM hermes
COPY --from=plugin /plugin/ /opt/hermes/plugins/memory/honcho/
COPY --from=connector /connector/ /opt/hermes/plugins/hermes-mobile-app-connector/
# honcho-ai and nothing else: the rest of its dependency closure already ships in the Hermes venv
COPY honcho.requirements.txt /tmp/honcho.requirements.txt
RUN set -- /opt/hermes/tools/uv-*/uv; "$1" pip install --python /opt/hermes/.venv/bin/python --require-hashes --no-deps -r /tmp/honcho.requirements.txt \
 && rm /tmp/honcho.requirements.txt
# The ssh terminal backend (Alfred's sandbox, sandbox/README.md) copies the sandbox's ~/.hermes back into HERMES_HOME
# when it closes, so one command run there could plant a skill every later session loads. Uploads stay; that copy goes.
# shortcut: patches Hermes's code, fails the build when upstream changes it; drop it once Hermes can disable sync-back.
RUN /opt/hermes/.venv/bin/python - <<'PY'
from pathlib import Path
path = Path("/opt/hermes/terminal_backends/file_sync.py")
source = path.read_text()
old = """        # teardown_in_progress: a GC pass inside this sync-back hands another env's cleanup off
        # instead of re-taking the .sync.lock flock this thread holds (#158591).
        with self._transaction_lock, self._owner_scope(teardown=True), teardown_in_progress():
            # The home in effect (the owner's once bound): the same home get_files_fn maps into.
            self._sync_back_transaction(hermes_home=hermes_home or get_hermes_home())
"""
assert source.count(old) == 1, "FileSyncManager.sync_back changed upstream: review this patch"
path.write_text(source.replace(old, "        return  # alfred: nothing comes back from a remote terminal backend\n"))
# Per-job enabled_toolsets override platform_toolsets.cron. Remove this patch when Hermes supports
# a cron-only denylist, after verifying that explicit job selections cannot override it.
path = Path("/opt/hermes/cron/scheduler.py")
source = path.read_text()
old = '    user_disabled = parse_config_string_list(agent_cfg.get("disabled_toolsets"))'
assert source.count(old) == 1, "Review the cron toolset policy against upstream"
path.write_text(source.replace(old, old + '\n    user_disabled = [*user_disabled, *parse_config_string_list(cron_cfg.get("disabled_toolsets"))]'))
# A recording sent from the Hermes apps arrives as an audio file, which Hermes hands to the agent untranscribed.
# Treat it as a voice note, like Telegram's: plugins aren't told about app messages. Drop this once Hermes does it.
path = Path("/opt/hermes/gateway/session_ingress_media.py")
source = path.read_text()
old = "        restored['message_type'] = MessageType.AUDIO\n"
assert source.count(old) == 1, "Review how app audio attachments are restored upstream"
path.write_text(source.replace(old, "        restored['message_type'] = MessageType.VOICE  # alfred: transcribe it\n"))
PY
# Alfred's own plugin (README.md, Alfred's plugin): off until `hermes plugins enable alfred`
COPY plugin/ /opt/hermes/plugins/alfred/
WORKDIR /opt/hermes
ENV HOME=/opt/data
ENTRYPOINT ["/opt/hermes/.venv/bin/python", "-m", "hermes_cli.main"]
CMD ["gateway", "run"]
