# ACP workers (experimental)

Pi RPC remains the default. Set `backend: "acp"` to start a stdio ACP v1 agent instead.
The same private clone, OS sandbox, supervisor socket, measured diff review, acceptance,
and explicit merge workflow apply. No local inference endpoint is needed for cloud Vibe.

## Vibe setup

Vibe is not bundled. Follow [Mistral's installation instructions](https://github.com/mistralai/mistral-vibe#get-started).
With uv installed:

```sh
uv tool install --python 3.14 mistral-vibe
command -v vibe-acp
vibe
```

Use `examples/config-vibe-acp.json` as a starting point. Set `acp.command` to the absolute
executable path; no Pi flags are appended. Include the executable's Python virtual environment
and Python installation in `runtimePaths` when outside system-readable locations. This is
especially relevant to uv, whose interpreter and packages can live under the user's home.
Do not whitelist your whole home, `~/.vibe`, or a directory containing unrelated secrets.

### Authentication boundary

The worker receives an isolated HOME. Signing in to Vibe in your normal terminal **does not**
automatically give the worker that login. The example deliberately does not forward an API
key, to avoid silently switching a subscription user to API billing. For intentional API-key
use only, add `"apiKeyEnv": "MISTRAL_API_KEY"` and explicitly export that variable.
`apiKeyEnv` names the variable, never contains its value. It is forwarded
through the existing credential allowlist and is not persisted in config or argv.
An API key may have different billing/allowances from a Vibe subscription.

For Vibe 3.2.1's Keychain-backed browser login, the optional host wrapper
`scripts/with-vibe-login.py` reads exactly Vibe's saved `MISTRAL_API_KEY` credential using
Vibe's credential reader, then execs shrimp-pi with that credential in memory/environment.
Despite the variable name, this is the credential saved by **your Vibe login**, not a newly
created API key. It overrides an unrelated exported key. It never prints or writes the value,
and the worker cannot access Keychain. Invoke it using Vibe's virtualenv Python:

```sh
/path/to/vibe-venv/bin/python /path/to/shrimp-pi/scripts/with-vibe-login.py \
  /path/to/shrimp-pi/bin/shrimp-pi spawn --repo /path/to/repo \
  --task /path/to/task.md --config /path/to/vibe-config.json
```

This route requires `apiKeyEnv: "MISTRAL_API_KEY"` in the config. OIDC token/refresh flows
are not supported by this wrapper and fail explicitly. It does not inspect other credentials
or switch providers. Subscription entitlements/billing remain Mistral's decision: an authenticated
status is not proof of a particular allowance. Never put credentials in task files or commit them.

### macOS sandbox entrypoint

Vibe 3.2.1 defaults to Apple system certificate validation, which needs IPC not granted by our
sandbox (`OSStatus -26276`). Do not disable TLS verification or grant general Keychain access.
Use `scripts/vibe-acp-sandbox.py` as the entrypoint instead:

```json
{
  "backend": "acp",
  "provider": "mistral-vibe",
  "apiKeyEnv": "MISTRAL_API_KEY",
  "acp": {
    "command": ["/path/to/vibe-venv/bin/python", "/path/to/shrimp-pi/scripts/vibe-acp-sandbox.py", "/absolute/path/vibe-acp"],
    "permissionPolicy": "allow_once"
  },
  "runtimePaths": ["/path/to/vibe-venv", "/path/to/python-installation"],
  "sandbox": {"extraRoBinds": ["/dev/fd"]}
}
```

The wrapper refuses a non-isolated HOME. It seeds only that worker's fresh Vibe config with
`enable_system_trust_store = false` (verified certifi/OpenSSL TLS) and telemetry disabled.
It suppresses auxiliary Keychain probes and retains existing worker configuration on restart.
Vibe's shell tool also needs read/list access to `/dev/fd` to spawn subprocesses; this narrow
grant does not expose the supervisor's files or disable Seatbelt. Permission policy `allow_once`
is explicit unattended task authorization inside the OS sandbox, not a security boundary.

For a model verified in the user's live account catalog but absent from a fresh worker's
cold catalog, append its ID to the sandbox entrypoint argv (after the `vibe-acp` executable).
The wrapper explicitly registers it with provider `mistral`, selects high reasoning, and makes
it the isolated worker default. Also set the bridge's top-level `model` to the exact same ID.
This does not grant entitlement or fall back to another model: selection/provider errors fail.
An existing worker config lacking the requested registration is rejected rather than overwritten.
Verified with Vibe 3.2.1: `deepseek-v4-1-flash-1017` selected via ACP with thinking `high`.
Model availability depends on the account and can change; this ID is an observed example,
not a promise that every subscription offers it.

## Configuration and behavior

- `acp.command`: required nonempty argv array. Prefer an absolute executable path.
- `acp.permissionPolicy`: `deny` (default), or explicit `allow_once`. The latter selects only
  a server-offered `allow_once` option, never `allow_always`. Neither setting bypasses the OS
  sandbox. `allow_once` is broad unattended approval inside that sandbox: outbound network
  remains available, so use it only for trusted tasks. There is no interactive approval UI yet.
- `model`: optional. Omitted means `agent-default` (agent selects its configured default).
  An explicit ID must appear in the agent's session model catalogue; selection failure is fatal,
  not a silent fallback. Both legacy model selection and config-option model selection are
  supported. Explicit selection waits up to 10 seconds for asynchronous account-catalog updates.
- `provider`: a display/provenance label (defaults to `acp`); not an HTTP endpoint selection.
- `baseUrl` and `api` do not configure the ACP agent. No generated Pi models.json is used.
  Pi-only `modelOptions` and `piCommand` are rejected. Configure the actual agent separately.
- Pi-specific thinking/context flags are unsupported; the adapter does not promise equivalent
  controls or silently translate reasoning levels.

ACP initializes with no filesystem, terminal, interactive-auth, or MCP client capabilities.
The agent must use its own tools inside the sandbox. Unsupported server requests receive
JSON-RPC method-not-found. Session updates supply assistant text and tool evidence; agent
claims remain untrusted and the supervisor must inspect the measured diff and rerun tests.

### Usage reporting

ACP `usage_update` frames are captured as cumulative snapshots, never added on each event.
For Vibe's reported `_meta` fields we record cumulative prompt (including cache), completion,
cached-read and total tokens. Normalized `input` excludes cached reads when both counts are
known and consistent; `inputIncludingCache` preserves the original prompt count. Missing,
negative, non-finite or inconsistent counts remain unknown, not zero.

`contextUsed` and `contextWindow` track current context occupancy, which is **not** cumulative
token consumption. Vibe's USD `cost.amount`, when supplied, goes to `priceEstimateUsd`:
Vibe computes this from model prices, so it is not a provider invoice. `costUsd` remains null.
Non-USD amounts are not silently converted. No price is inferred when Vibe omits a cost.

New daemons update state live. Already-running older ACP daemons need not be interrupted:
`status` and `review` can project the latest complete snapshot from a bounded 1 MiB log tail,
marked `source: acp:usage_update:log`. This read-only compatibility path neither rewrites
state nor replays model/tool calls. Logs missing a recent complete update retain unknown
measurements. Raw ACP logs continue to preserve the original frames.

### Private runtime artifacts

Worker logs, sessions, tasks, measured diffs, reports, and configuration snapshots can contain
private source code, prompts, tool output, account model catalogs, and local paths. They are
local operational records, **not sanitized publication artifacts**. Never upload a worker's
state directory or raw logs with a bug report. Share a minimal synthetic reproduction and
inspect excerpts manually. Keeping credentials out of argv/config cannot prevent an agent
or tool from printing sensitive task data into a log.

Keep personal launcher profiles and credentials outside the repository. The checked-in example
uses placeholders and denies permission requests by default. Run the host login wrapper only
on the trusted supervisor, never as a worker tool. The credential remains a process environment
secret: this is not a credential broker and does not protect against other processes running
as the same OS user.

Idle steering submits a new prompt in the same session. **Mid-turn steering is unsupported**:
abort first, wait for the run to settle, then steer. Cancel sends `session/cancel`; shutdown
retains existing stdin/TERM/KILL escalation for the whole process group.

Session metadata is stored beside the worker session as `session.jsonl.acp.json` with mode 0600.
Recover uses `session/load` only when advertised. If loading isn't supported, recovery refuses
to silently discard conversation history; spawn a new worker instead. No original prompt or
side-effecting tool call is automatically replayed.

## Qualification

`node --test test/acp.test.ts` exercises a local ACP fixture with no model/network calls.
It covers startup, streamed final reports, tool evidence, cancellation, permission policies,
protocol/auth errors, and CLI review isolation. These tests are **not** a claim that a real Vibe
version or subscription login has passed. `python3 test/vibe_wrappers.py` additionally tests
secret forwarding without real credentials and guards the isolated config entrypoint.
Before relying on Vibe, run a tiny disposable-repo
task through the real sandbox, review the diff, independently run tests, and test cancellation.

Protocol references: [ACP v1](https://agentclientprotocol.com/protocol/v1/overview),
[Vibe ACP setup](https://github.com/mistralai/mistral-vibe/blob/main/docs/acp-setup.md).

### Live qualification: macOS, 2026-12-04

Vibe 3.2.1 with a user-completed browser login reported authenticated via OS Keychain.
A worker passed a disposable-repository smoke test
under native Seatbelt: created a byte-exact 27-byte file, checked it with shell commands,
committed only that file, and returned a structured report. Four tool calls, no failed tools,
approximately 25 seconds. The supervisor reviewed the measured diff and independently checked
the bytes and source-repository isolation. No local inference endpoint was used.

Earlier live trials exposed Apple trust-store IPC and `/dev/fd` subprocess requirements;
the recipe above addresses those without disabling verified TLS or OS isolation. A real-run
null-valued tool update also exposed evidence loss; the adapter now preserves earlier input
on null/omitted updates, with a regression fixture. Live recovery and sustained task quality
are not yet qualified; a tiny smoke test is not a benchmark of coding capability.

## Contributor verification

From the repository root:

```sh
npm test
python3 test/vibe_wrappers.py
git diff --check
# Optional: scan reachable Git history without printing secrets.
gitleaks git --redact .
```

Tests use synthetic credentials and a local protocol fixture; no Vibe login or model credits
are required. Run a real-agent smoke test separately when changing Vibe versions. The optional
wrappers use version-specific Vibe credential-reader imports, so upgrades may require changes.
Preserve Pi RPC as the default and test both backends before publishing.
