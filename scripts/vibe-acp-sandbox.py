#!/usr/bin/env python3
"""Vibe entrypoint for shrimp-pi's isolated HOME; keep verified TLS without trustd IPC."""
import os
from pathlib import Path
import sys

if len(sys.argv) != 2 or not os.environ.get("PI_CODING_AGENT_DIR"):
    raise SystemExit("Use only as a shrimp-pi ACP command: VIBE_PYTHON vibe-acp-sandbox.py /absolute/path/vibe-acp")
home = Path(os.environ["HOME"]).resolve()
agent = Path(os.environ["PI_CODING_AGENT_DIR"]).resolve()
if home.parent != agent.parent or home.name != "home" or agent.name != "agent":
    raise SystemExit("Refusing to configure a non-isolated HOME")
vibe_home = home / ".vibe"
vibe_home.mkdir(mode=0o700, exist_ok=True)
config = vibe_home / "config.toml"
if not config.exists():
    with config.open("x") as f:
        # This selects certifi/OpenSSL validation, NOT verify=False.
        f.write("enable_system_trust_store = false\nenable_telemetry = false\n")
    config.chmod(0o600)
os.environ["VIBE_HOME"] = str(vibe_home)
os.environ["VIBE_TEST_DISABLE_KEYRING"] = "1"
os.execv(sys.argv[1], [sys.argv[1]])
