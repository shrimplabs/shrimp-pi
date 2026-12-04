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

Subscription-login credential provisioning has **not been implemented or validated**. Do not
assume this adapter uses a Vibe plan just because a personal `vibe` session works. Authentication
failures surface at startup; there is no automatic login, personal credential discovery, or
fallback to another provider. Never put credentials in task files or commit them.

## Configuration and behavior

- `acp.command`: required nonempty argv array. Prefer an absolute executable path.
- `acp.permissionPolicy`: `deny` (default), or explicit `allow_once`. The latter selects only
  a server-offered `allow_once` option, never `allow_always`. Neither setting bypasses the OS
  sandbox. `allow_once` is broad unattended approval inside that sandbox: outbound network
  remains available, so use it only for trusted tasks. There is no interactive approval UI yet.
- `model`: optional. Omitted means `agent-default` (agent selects its configured default).
  An explicit ID must appear in the agent's session model catalogue; selection failure is fatal,
  not a silent fallback. Newer config-option-only model selection is not supported yet.
- `provider`: a display/provenance label (defaults to `acp`); not an HTTP endpoint selection.
- `baseUrl` and `api` do not configure the ACP agent. No generated Pi models.json is used.
  Pi-only `modelOptions` and `piCommand` are rejected. Configure the actual agent separately.
- Pi-specific thinking/context flags are unsupported; the adapter does not promise equivalent
  controls or silently translate reasoning levels.

ACP initializes with no filesystem, terminal, interactive-auth, or MCP client capabilities.
The agent must use its own tools inside the sandbox. Unsupported server requests receive
JSON-RPC method-not-found. Session updates supply assistant text and tool evidence; agent
claims remain untrusted and the supervisor must inspect the measured diff and rerun tests.
Usage and cost are unknown (`null`), not made-up estimates.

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
version or subscription login has passed. Before relying on Vibe, run a tiny disposable-repo
task through the real sandbox, review the diff, independently run tests, and test cancellation.

Protocol references: [ACP v1](https://agentclientprotocol.com/protocol/v1/overview),
[Vibe ACP setup](https://github.com/mistralai/mistral-vibe/blob/main/docs/acp-setup.md).
