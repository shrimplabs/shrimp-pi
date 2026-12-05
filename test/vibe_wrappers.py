"""No real login/network: test credential forwarding and isolated config guards."""
import contextlib
import io
import os
from pathlib import Path
import runpy
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent


class VibeWrapperTests(unittest.TestCase):
    def test_credential_only_enters_environment(self):
        auth = ModuleType("vibe.setup.auth._auth_mechanism")
        auth.read_persisted_auth_mechanism_with_source = lambda: SimpleNamespace(mechanism="api_key")
        keyring = ModuleType("vibe.utils.keyring")
        keyring.get_api_key_from_keyring = lambda *a, **kw: "FAKE-LOGIN-SECRET"
        output = io.StringIO()
        with patch.dict(sys.modules, {auth.__name__: auth, keyring.__name__: keyring}), \
             patch.object(sys, "argv", ["wrapper", "shrimp-pi", "spawn"]), \
             patch.dict(os.environ, {"MISTRAL_API_KEY": "UNRELATED-API-KEY"}), \
             patch("os.execvpe", side_effect=SystemExit(0)) as execute, \
             contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            with self.assertRaises(SystemExit):
                runpy.run_path(str(ROOT / "scripts/with-vibe-login.py"), run_name="__main__")
        command, args, env = execute.call_args.args
        self.assertEqual(command, "shrimp-pi")
        self.assertEqual(args, ["shrimp-pi", "spawn"])
        self.assertEqual(env["MISTRAL_API_KEY"], "FAKE-LOGIN-SECRET")
        self.assertNotIn("FAKE-LOGIN-SECRET", output.getvalue())
        self.assertNotIn("FAKE-LOGIN-SECRET", str(args))

    def test_sandbox_wrapper_refuses_personal_home(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(os.environ, {"HOME": directory, "PI_CODING_AGENT_DIR": directory + "/agent"}), \
                 patch.object(sys, "argv", ["wrapper", "/bin/false"]):
                with self.assertRaisesRegex(SystemExit, "non-isolated HOME"):
                    runpy.run_path(str(ROOT / "scripts/vibe-acp-sandbox.py"), run_name="__main__")
            self.assertFalse((Path(directory) / ".vibe").exists())

    def test_sandbox_wrapper_keeps_verified_tls_and_existing_config(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory) / "home"
            agent = Path(directory) / "agent"
            home.mkdir()
            agent.mkdir()
            with patch.dict(os.environ, {"HOME": str(home), "PI_CODING_AGENT_DIR": str(agent)}), \
                 patch.object(sys, "argv", ["wrapper", "/bin/false"]), \
                 patch("os.execv", side_effect=SystemExit(0)):
                with self.assertRaises(SystemExit):
                    runpy.run_path(str(ROOT / "scripts/vibe-acp-sandbox.py"), run_name="__main__")
                config = home / ".vibe/config.toml"
                self.assertIn("enable_system_trust_store = false", config.read_text())
                self.assertNotIn("verify = false", config.read_text())
                self.assertEqual(config.stat().st_mode & 0o777, 0o600)
                config.write_text("# retained\n")
                with self.assertRaises(SystemExit):
                    runpy.run_path(str(ROOT / "scripts/vibe-acp-sandbox.py"), run_name="__main__")
                self.assertEqual(config.read_text(), "# retained\n")

    def test_explicit_model_is_registered_and_recovery_refuses_a_different_model(self):
        import tomllib
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory) / "home"
            agent = Path(directory) / "agent"
            home.mkdir()
            agent.mkdir()
            with patch.dict(os.environ, {"HOME": str(home), "PI_CODING_AGENT_DIR": str(agent)}), \
                 patch.object(sys, "argv", ["wrapper", "/bin/false", "deepseek-v4-1-flash-1017"]), \
                 patch("os.execv", side_effect=SystemExit(0)):
                with self.assertRaises(SystemExit):
                    runpy.run_path(str(ROOT / "scripts/vibe-acp-sandbox.py"), run_name="__main__")
                saved = tomllib.loads((home / ".vibe/config.toml").read_text())
                self.assertEqual(saved["active_model"], "deepseek-v4-1-flash-1017")
                self.assertEqual(saved["models"][0]["thinking"], "high")
                with self.assertRaises(SystemExit):
                    runpy.run_path(str(ROOT / "scripts/vibe-acp-sandbox.py"), run_name="__main__")
                with patch.object(sys, "argv", ["wrapper", "/bin/false", "different-model"]):
                    with self.assertRaisesRegex(SystemExit, "refusing to silently change"):
                        runpy.run_path(str(ROOT / "scripts/vibe-acp-sandbox.py"), run_name="__main__")


if __name__ == "__main__":
    unittest.main()
