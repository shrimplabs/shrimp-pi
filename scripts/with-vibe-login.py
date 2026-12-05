#!/usr/bin/env python3
"""Run shrimp-pi with the credential saved by Vibe setup, never printing/persisting it.

Run with Vibe's own virtualenv Python so the supported credential reader is available.
This host-side wrapper is NOT mounted in a worker or invoked by an agent.
"""
import os
import sys


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("Usage: VIBE_PYTHON with-vibe-login.py SHRIMP_PI [arguments...]")
    try:
        from vibe.setup.auth._auth_mechanism import read_persisted_auth_mechanism_with_source
        from vibe.utils.keyring import get_api_key_from_keyring

        mechanism = read_persisted_auth_mechanism_with_source()
        if mechanism is None or str(mechanism.mechanism) != "api_key":
            raise SystemExit("Vibe's saved login is not Keychain-backed credential auth; this wrapper does not support OIDC. Run vibe-acp --setup or use a different integration.")
        credential = get_api_key_from_keyring("MISTRAL_API_KEY", search_legacy_services=False)
    except Exception:
        # Do not include exception contents: third-party diagnostics can contain secrets.
        raise SystemExit("Unable to read the Vibe login from Keychain. Run vibe-acp --setup and retry.") from None
    if not credential:
        raise SystemExit("No Vibe login found in Keychain. Run vibe-acp --setup first.")
    env = dict(os.environ)
    # Use exactly the login credential saved by Vibe, not an unrelated exported API key.
    env["MISTRAL_API_KEY"] = credential
    # The sandbox intentionally cannot reach macOS Keychain. Vibe may otherwise
    # probe it for auxiliary credentials even with the primary credential set.
    env["VIBE_TEST_DISABLE_KEYRING"] = "1"
    os.execvpe(sys.argv[1], sys.argv[1:], env)


if __name__ == "__main__":
    main()
