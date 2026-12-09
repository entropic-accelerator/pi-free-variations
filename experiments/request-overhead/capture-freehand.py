"""Run the upstream headless loop until its pre-network request callback. No tool execution."""
import json
import shutil
import socket
import sys
from pathlib import Path

source, session, capture, task = map(Path, sys.argv[1:5])
sys.path.insert(0, str(source / "src"))

# The stdlib runtime needs no pip install. Fail closed if anything tries to connect.
def deny_network(*args, **kwargs):
    raise RuntimeError("The request audit forbids network access from FreeHand")
socket.socket.connect = deny_network
socket.socket.connect_ex = deny_network
socket.create_connection = deny_network

from freehand.runtime.agent import Agent  # noqa: E402

session.mkdir(parents=True, exist_ok=True)
shutil.copyfile(source / "src/freehand/prompt.md", session / "prompt.md")
shutil.copyfile(task, session / "task.md")
(session / "config.json").write_text(json.dumps({
    "model": "gpt-6-astra", "provider": "openai-responses", "auth": "api_key",
    "api_key_env": "AUDIT_DUMMY_KEY", "workdir": str(task.parent),
}))

class Captured(BaseException):
    pass

def sending(body, key, *args, **kwargs):
    capture.write_text(json.dumps(body, ensure_ascii=False, indent=2))
    raise Captured()

agent = Agent(session)
agent.log_to_stderr = False
agent.sending = sending
try:
    agent.run()
except Captured:
    pass
else:
    raise RuntimeError("FreeHand returned without capturing a request")
