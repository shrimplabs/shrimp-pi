#!/usr/bin/env python3
"""Vibe entrypoint for shrimp-pi's isolated HOME; keep verified TLS without trustd IPC."""
import os
import json
from pathlib import Path
import re
import sys
import tomllib

if len(sys.argv) not in (2, 3) or not os.environ.get("PI_CODING_AGENT_DIR"):
    raise SystemExit("Use only as a shrimp-pi ACP command: VIBE_PYTHON vibe-acp-sandbox.py /absolute/path/vibe-acp")
home = Path(os.environ["HOME"]).resolve()
agent = Path(os.environ["PI_CODING_AGENT_DIR"]).resolve()
if home.parent != agent.parent or home.name != "home" or agent.name != "agent":
    raise SystemExit("Refusing to configure a non-isolated HOME")
vibe_home = home / ".vibe"
vibe_home.mkdir(mode=0o700, exist_ok=True)
config = vibe_home / "config.toml"
model = sys.argv[2] if len(sys.argv) == 3 else None
if model and not re.fullmatch(r"[a-zA-Z0-9_.:/-]+", model):
    raise SystemExit("Invalid explicit model ID")
if not config.exists():
    with config.open("x") as f:
        # This selects certifi/OpenSSL validation, NOT verify=False.
        f.write("enable_system_trust_store = false\nenable_telemetry = false\n")
        if model:
            quoted = json.dumps(model)
            f.write(f'active_model = {quoted}\n[[models]]\nname = {quoted}\nalias = {quoted}\nprovider = "mistral"\nthinking = "high"\n')
    config.chmod(0o600)
elif model:
    saved = tomllib.loads(config.read_text())
    if not any(m.get("name") == model and m.get("alias") == model and m.get("provider") == "mistral" for m in saved.get("models", [])):
        raise SystemExit("Existing worker config does not register the requested model; refusing to silently change it")
os.environ["VIBE_HOME"] = str(vibe_home)
os.environ["VIBE_TEST_DISABLE_KEYRING"] = "1"
os.execv(sys.argv[1], [sys.argv[1]])
