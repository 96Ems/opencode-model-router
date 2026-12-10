"""Verify the plugin in OpenCode 2.5.0 with a local, unauthenticated model fixture."""

import json
import io
import os
from pathlib import Path
import re
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pexpect


ROOT = Path(__file__).resolve().parents[1]
REQUESTS = []


class FixtureModel(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        model = body["model"]
        REQUESTS.append((model, body.get("reasoning_effort")))
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        chunk = {"id": "chatcmpl-demo", "object": "chat.completion.chunk", "created": 1, "model": model}
        for item in (
            {"choices": [{"index": 0, "delta": {"role": "assistant", "content": "Tokyo"}, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 21, "completion_tokens": 2, "total_tokens": 23,
                                     "prompt_tokens_details": {"cached_tokens": 8}}},
        ):
            self.wfile.write(f"data: {json.dumps({**chunk, **item})}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *_):
        pass


PROVIDER = """
import { Model, Plugin, Provider } from "@opencode/plugin"

export default Plugin.define({
  id: "router-fixture",
  async setup(ctx) {
    const providerID = Provider.ID.make("openai")
    await ctx.provider.transform((editor) => {
      editor.remove(providerID)
      editor.add({
        info: {
          ...Provider.Info.empty(providerID), name: "Router fixture", activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:PORT/v1" },
        },
        models: ["gpt-5.6-luna", "gpt-6.2-sol", "gpt-6.2-astra"].map((id) => ({
          ...Model.Info.default(providerID, Model.ID.make(id)), name: id,
          variants: (id.includes("luna") ? ["none", "low"] : ["low", "medium", "high", "xhigh"])
            .map((effort) => ({ id: Model.VariantID.make(effort), settings: { reasoningEffort: effort }, headers: {}, body: {} })),
        })),
      })
    })
  },
})
"""

CHILD_COMMAND = """
import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "router-fixture",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "router-fixture.child",
        title: "Open fixture child",
        slash: { name: "fixture-child" },
        async run() {
          const route = context.ui.router.current()
          if (route.type !== "session") {
            return
          }
          const child = await context.client.session.create({
            parentID: route.sessionID, agent: "explore", location: { directory: context.location.directory },
            title: "Router fixture child",
            model: { providerID: "openai", id: "gpt-6.2-sol" },
          })
          if (!child?.id) {
            context.ui.toast.show({ message: "Fixture child unavailable" })
            return
          }
          context.ui.router.navigate({ type: "session", sessionID: child.id })
          const stop = context.data.on("session.execution.succeeded", (event) => {
            if (event.data.sessionID === child.id) {
              stop()
              context.keymap.dispatch("router.status")
            }
          })
          await context.client.session.prompt({ sessionID: child.id, text: "Cherche le fichier README" })
        },
      }],
    }))
  },
})
"""


def send(client, text):
    client.send(text)
    client.send("\r")


def panel(client, command, expected):
    send(client, f"/router-{command}")
    client.expect_exact(expected)
    print(f"/router-{command}: {expected}")
    client.send("\x1b")


def expect_clean(client, transcript, pattern, start=0):
    """OpenTUI may insert cursor movements between characters of the footer."""
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        rendered = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", transcript.getvalue()[start:])
        if re.search(pattern.replace(" ", r"\s*"), rendered):
            return
        try:
            client.read_nonblocking(8192, timeout=1)
        except pexpect.TIMEOUT:
            pass
    raise AssertionError(f"Missing terminal text: {pattern}. Requests: {REQUESTS}. Terminal tail: {rendered[-1600:].strip()}")


def smoke():
    with ThreadingHTTPServer(("127.0.0.1", 0), FixtureModel) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory(prefix="router-tui-") as directory:
                root = Path(directory)
                project = root / "project"
                fixture = project / "fixture"
                fixture.mkdir(parents=True)
                (fixture / "index.ts").write_text(PROVIDER.replace("PORT", str(server.server_port)))
                (fixture / "tui.ts").write_text(CHILD_COMMAND)
                (project / "opencode.json").write_text(json.dumps({
                    "model": "openai/gpt-6.2-sol",
                    "plugins": [str(fixture), {"package": str(ROOT), "options": {"logging": {"enabled": False}}}],
                }))
                # Do not inherit provider credentials or the active OpenCode profile.
                env = {key: os.environ[key] for key in ("PATH", "LANG", "USER", "SHELL") if key in os.environ}
                env.update(HOME=directory, TERM="xterm-256color", XDG_RUNTIME_DIR=directory)
                for key in ("CONFIG", "DATA", "CACHE", "STATE"):
                    env[f"XDG_{key}_HOME"] = str(root / key.lower())
                client = pexpect.spawn("opencode", ["--standalone", str(project)], env=env,
                                       encoding="utf-8", timeout=20, dimensions=(48, 150))
                transcript = io.StringIO()
                client.logfile = transcript
                try:
                    client.expect_exact("Build")
                    panel(client, "status", "Dernières décisions")
                    panel(client, "stats", "Sept derniers jours")
                    panel(client, "matrix", "gpt-5.6-luna")
                    send(client, "Quelle est la capitale du Japon ?")
                    expect_clean(client, transcript, r"ROUTAGE ON · gpt-5\.6-luna#none")
                    expect_clean(client, transcript, r"Tokyo")
                    panel(client, "status", "gpt-5.6-luna#none")
                    panel(client, "stats", "Entrée nouvelle")
                    start = transcript.tell()
                    send(client, "Refactor architecture multi-fichiers complexe")
                    expect_clean(client, transcript, r"Tokyo", start)
                    expect_clean(client, transcript, r"sol#medium", start)
                    panel(client, "status", "gpt-6.2-sol#medium")
                    start = transcript.tell()
                    send(client, "/router-status")
                    expect_clean(client, transcript, r"refacto · mise en œuvre", start)
                    client.send("\x1b")
                    start = transcript.tell()
                    send(client, "utilise GPT-6.2 Sol")
                    expect_clean(client, transcript, r"state=idle:", start)
                    start = transcript.tell()
                    send(client, "/router-status")
                    expect_clean(client, transcript, r"ROUTAGE OFF · gpt-6\.2-sol#medium", start)
                    client.send("\x1b")
                    start = transcript.tell()
                    send(client, "utilise high")
                    expect_clean(client, transcript, r"state=idle:", start)
                    send(client, "/router-status")
                    expect_clean(client, transcript, r"Combinaison effective : gpt-6\.2-sol#high", start)
                    print("◐ MANUEL · gpt-6.2-sol#high")
                    client.send("\x1b")
                    start = transcript.tell()
                    send(client, "/fixture-child")
                    expect_clean(client, transcript, r"Explore · gpt-5\.6-luna", start)
                    expect_clean(client, transcript, r"Parent : gpt-6\.2-sol#high", start)
                    expect_clean(client, transcript, r"Combinaison effective : gpt-5\.6-luna#low", start)
                    print("Explore : gpt-5.6-luna#low · parent gpt-6.2-sol#high")
                    assert ("gpt-5.6-luna", "none") in REQUESTS, REQUESTS
                    assert ("gpt-6.2-sol", "medium") in REQUESTS, REQUESTS
                    assert ("gpt-6.2-sol", "high") in REQUESTS, REQUESTS
                    assert ("gpt-5.6-luna", "low") in REQUESTS, REQUESTS
                    print("Corps HTTP observés :", REQUESTS)
                except (AssertionError, pexpect.TIMEOUT, pexpect.EOF):
                    tail = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", transcript.getvalue())
                    print("Corps HTTP observés :", REQUESTS)
                    for match in list(re.finditer(r"Fixture child unavailable|failed|error|fixture-child", tail, re.IGNORECASE))[-8:]:
                        print(tail[max(0, match.start() - 3):match.end() + 200].strip())
                    raise
                finally:
                    client.close(force=True)
        finally:
            server.shutdown()


if __name__ == "__main__":
    smoke()
