# shrimp-pi

Run persistent [Pi](https://github.com/earendil-works/pi) coding workers for **any** supervisor:
Codex, Claude, Vibe, a CI job, or a human at a shell. The bridge is a small TypeScript CLI plus
one detached daemon per worker. There is no supervisor SDK, no build step, and no dependency
on npm packages. Git, an agent (Pi by default), and an OS sandbox are required system tools.

```
supervisor (Codex / Claude / Vibe / you)
    │  JSON in, JSON out, exit codes
    ▼
shrimp-pi CLI ──Unix socket──▶ worker daemon ──JSONL RPC──▶ pi --mode rpc (child)
    │                                │                          │
    │                                ▼                          ▼
    └── status/wait/review     state.json, logs,          isolated git clone
        reports live here      session.jsonl              on shrimp-pi/<uuid>
```

An optional experimental **ACP v1 backend** can run agents such as Mistral Vibe instead of Pi.
Pi remains the default; see [ACP setup and limitations](docs/acp.md), especially the isolated
authentication boundary and the distinction between API billing and subscription login.

## Requirements

- Node **>= 22.18** (built-in TypeScript type stripping; nothing is compiled). `node` does not
  have to be on `PATH` — the launcher honours `SHRIMP_PI_NODE`.
- Linux with [Bubblewrap](https://github.com/containers/bubblewrap), or macOS with the built-in
  `/usr/bin/sandbox-exec` (Seatbelt). The default backend follows the host platform.
  Without a working native backend the bridge **refuses to start a worker** unless you pass
  `--no-sandbox` for a trusted caller, or configure an external sandbox launcher.
- For the default Pi backend: Pi **1.6.1** (1.5.x also works), tested here. Other versions need the same RPC commands, flags, and
  `agent_settled` event; RPC mode alone is not sufficient compatibility.
- A git repository with at least one commit.

## Install

```sh
npm install -g @earendil-works/pi-coding-agent@1.6.1
ln -s "$PWD/bin/shrimp-pi" ~/.local/bin/shrimp-pi    # any directory on PATH; npm link also works

mkdir -p ~/.config/shrimp-pi
cat > ~/.config/shrimp-pi/config.json <<'JSON'
{ "model": "<model-id>", "baseUrl": "http://<inference-host>:<port>/v1" }
JSON
```

That is a complete config: Pi is found automatically and the sandbox follows the platform.
The same file works on any machine with Pi installed. See [Configuration](#configuration).

## Quick start

```sh
export SHRIMP_PI_NODE=/opt/node/bin/node          # only if node is not on PATH
export SHRIMP_PI_HOME=$HOME/.local/state/shrimp-pi # optional, this is the default
export SHRIMP_PI_API_KEY=...                       # only if your config names apiKeyEnv

shrimp-pi spawn --repo /path/to/repo --task examples/task.md
# → { "ok": true, "workerId": "6f0c…", "state": "RUNNING", "disposition": "started", … }

shrimp-pi wait   6f0c… --timeout 300 --after 2      # long-poll, no polling loop
shrimp-pi status 6f0c…
shrimp-pi review 6f0c…                              # bridge-measured diff + agent claims
shrimp-pi accept 6f0c… --note "tests pass locally"  # records acceptance; merges nothing
```

Every command prints one JSON document on stdout and errors as JSON on stderr with exit code 1.
A `wait` timeout is a normal outcome (`"outcome":"timed_out"`, exit code 0) so supervisors can
loop safely.

## Using it from an AI supervisor

[`skills/shrimp-pi/SKILL.md`](skills/shrimp-pi/SKILL.md) teaches an agent when to delegate and
how to supervise: the `wait --after` loop, what to do in each state, reviewing the bridge-measured
diff instead of trusting the worker's claims, correcting in the same session, and merging.

It uses the shared Agent Skills format, so one copy works across supervisors:

```sh
mkdir -p ~/.agents/skills ~/.claude/skills
ln -s "$PWD/skills/shrimp-pi" ~/.agents/skills/shrimp-pi   # Pi, Codex, Vibe and other Agent Skills tools
ln -s "$PWD/skills/shrimp-pi" ~/.claude/skills/shrimp-pi   # Claude Code
```

Pi also reads `~/.pi/agent/skills/` and Vibe `~/.vibe/skills/`. Agents without skill support can be
pointed at the same file from their `AGENTS.md` or system prompt.

## Milestones: one plan, many workers

One worker handles one task. For work that is several tasks with an order between them,
[`skills/milestone/SKILL.md`](skills/milestone/SKILL.md) makes the supervising agent the lead
of a whole milestone: it plans the work as a task graph, hands every ready task to a worker,
and records how each one ended. `skills/milestone/taskgraph.py` keeps the plan in `.milestone/`
inside the project (ignored by git) and applies the rules that change it:

- Tasks that do not depend on each other run side by side; two tasks that name the same file
  are put in sequence.
- A worker's commits reach the project only through `done --from <its clone>`: brought up to
  date with the project, the project's check run on them, then a fast-forward. A refusal
  records nothing, and the worker is still there to be steered with the reason.
- A failed task is tried again with the failure in its brief, then gets a research task in
  front of it, then waits for the user. A blocked task waits for the user's reply without
  spending an attempt. A task that ran out of room hands the rest to a continuation.

```sh
ln -s "$PWD/skills/milestone" ~/.agents/skills/milestone   # next to the shrimp-pi skill
ln -s "$PWD/skills/milestone" ~/.claude/skills/milestone
```

The script needs Python 3.9+ and git and nothing from this repository's Node code, so the same
skill also drives a harness's own sub-agents in git worktrees with no Pi worker involved. Its
tests run with `npm run test:milestone` (needs `pytest`).

## Supervisor loop (shell)

```sh
ID=$(bin/shrimp-pi spawn --repo "$REPO" --task task.md --config config.json | jq -r .workerId)
REV=1
while :; do
  OUT=$(bin/shrimp-pi wait "$ID" --timeout 300 --after "$REV")
  STATE=$(jq -r .state <<<"$OUT"); REV=$(jq -r .revision <<<"$OUT")
  case "$STATE" in
    REVIEW_REQUIRED) bin/shrimp-pi review "$ID" | jq '{diffPath, agentClaims, filesChanged}' ;;
    RUNNING)         jq -r 'select(.attention.kind=="possible_loop") | "possible loop: \(.attention.message)"' <<<"$OUT" ;;
    BLOCKED)         bin/shrimp-pi steer "$ID" --message "answer: …" ;;   # then keep waiting
    FAILED)          bin/shrimp-pi recover "$ID" && bin/shrimp-pi steer "$ID" --message "resume: …" ;;
    COMPLETED)       break ;;
    STOPPED)         break ;;
    *) sleep 5 ;;
  esac
done
```

## Watching workers

The supervisor sees JSON; the person beside it can watch in a second terminal:

```sh
shrimp-pi ps          # one row per worker: state, run time, calls, failures, last activity, FLAG
shrimp-pi watch       # live feed of every worker; `watch <id>` for one
```

```
14:02:11  a3f9c2d1  bash   npm test                                  ✓ 2.1s  ×3 same result
14:02:15  a3f9c2d1  » The test still fails, let me run it again.
14:02:18  a3f9c2d1  ⚠ possible loop: the same call returned the same result 4 times in the last 9 tool calls: bash npm test
14:03:40  7c01e5b2  ── RUNNING → REVIEW_REQUIRED: agent reported review
```

Both only read the workers' state files. The loop detector behind the warning runs in each
daemon: the same call with the same result `limits.loopRepeatThreshold` times (default 4) in
the last 20 calls, or a file edited back to earlier content twice. It raises attention
`possible_loop` and wakes `wait --after`, but never stops or steers the worker; that stays the
supervisor's call.

## Commands

| Command | What it does |
| --- | --- |
| `spawn --repo --task --config` | Create a worker: unique directory, private `git clone --no-hardlinks` at HEAD on branch `shrimp-pi/<uuid>`, detached daemon, Pi RPC child, task prompt. |
| `status <id>` | State, revision, attention, runs, tool evidence, usage, observation metrics, daemon/process liveness, paths, next actions. |
| `wait <id> [--timeout s] [--after rev]` | Event-driven long poll. Answers immediately when attention already exists; `--after` requires an attention event raised after that revision. |
| `steer <id> (--message \| --message-file)` | Correction. Uses Pi `streamingBehavior: "steer"` while running, an idle prompt on the same session when idle, and relaunches the child if it died. |
| `review <id>` | Independent review: bridge-run git diff (commits vs the original base, uncommitted edits, untracked contents) + agent claims labelled untrusted + observed tool evidence. Writes `report.json`, `report.md`, `diff.patch` outside the workspace. |
| `accept <id> [--note] [--force]` | Records supervisor acceptance (`COMPLETED`). Never merges, never deletes. |
| `stop <id>` | Abort, close stdin, then TERM/KILL the process group. Preserves all work. Ends the daemon. |
| `recover <id>` | After a crash: reopen the **same** session file, report interrupted work, replay nothing; then `steer` to resume. |
| `list` | Summarise every worker in the state directory (JSON, including tool counts, last activity and flags). |
| `ps [--all] [--json]` | For the person watching: one table row per worker with state, run time, tool calls, failures, last activity and a flag column. |
| `watch [<id>] [--once]` | For the person watching: a live feed of every worker's tool calls (with repeats marked), replies, state changes and loop warnings. Read-only. |
| `cleanup --repo <path> [--dry-run \| --apply] [--state-dir DIR]` | Preview (default) or delete only the `workspace/` of finished workers whose work is already merged into that repository. Never touches reports, logs, state or sessions. |

Aliases exist for callers that prefer them (`spawn_worker`, `worker_status`, `steer_worker`,
`wait_for_worker`, `review_worker`, `stop_worker`, `recover_worker`, `accept_worker`).
`shrimp-pi help` documents every option.

## Cleanup: discarding finished workspaces

Everything a worker produced stays on disk: the clone, the review reports, the logs, `state.json`
and the Pi session file. Only the clone is disposable, and only once its commits are in your
branch. `cleanup` removes exactly that, for one repository.

```sh
shrimp-pi cleanup --repo /path/to/repo            # preview; the default, deletes nothing
shrimp-pi cleanup --repo /path/to/repo --apply    # delete the eligible workspaces
```

`--state-dir` reads workers from a state directory other than `$SHRIMP_PI_HOME/workers`. Each run
prints one JSON document:

```json
{"ok": true, "dryRun": true, "workers": [
  {"workerId": "6f0c…", "action": "would_remove", "reason": "completed, accepted 30h ago, HEAD reachable from origin/main"},
  {"workerId": "7c01…", "action": "skip", "reason": "unmerged commits on shrimp-pi/7c01…"}
]}
```

`action` is `skip`, `would_remove`, or `removed`. Preview is the default because the deletion is
irreversible and the test is about your Git state, not about what the worker reported: run it,
read the reasons, then re-run with `--apply`.

A workspace is removed only when **all** of these hold:

- the worker is `COMPLETED` and a supervisor `accept` is at least 24 hours old (fixed; there is no
  age override);
- its daemon and its agent child process are dead;
- `git status --porcelain --ignored` in the clone is empty — modified, untracked and ignored files
  all block removal;
- every commit in the clone is reachable from the source repository's current upstream tracking
  ref, checked locally in the source repo and already pushed.

Everything else is kept, with a reason in the JSON: unmerged or unpushed commits, a dirty clone,
a path that is not a bridge worker directory, a worker that is active, failed, or in a state the
bridge cannot determine. Reports, logs, `state.json`, sessions, and the clones of other
repositories are never removed. `cleanup` does not fetch, merge, or push; run `git fetch` first if
your remote moved.

`SHRIMP_PI_AUTO_CLEANUP=1` applies the same checks to that source repository after each `spawn`,
so long-lived setups shrink without a manual step. It is off by default and still waits for the
24-hour rule and a visible merge, so it rarely removes anything on the first spawn.

## Configuration

`spawn` reads the first config it finds:

1. `--config <file>`
2. `$SHRIMP_PI_CONFIG` (an error if set but missing — never a silent fallback)
3. `$XDG_CONFIG_HOME/shrimp-pi/config.json`, i.e. `~/.config/shrimp-pi/config.json` by default

Only `model` is required (plus `baseUrl` for a real endpoint). Each worker stores a snapshot of
its config at spawn, including the Pi it was started with, so `recover` and restarts keep using
the same installation and later edits only affect new workers. Every field
([`examples/config.json`](examples/config.json) shows them all):

| Field | Meaning |
| --- | --- |
| `piCommand` | Optional. argv array that starts Pi, e.g. `["/opt/node/bin/node","/opt/pi/…/dist/bundle/cli.js"]`. When omitted, the bridge follows `pi` on `PATH` (or the global install next to its own Node) to the `@earendil-works/pi-coding-agent` package and runs its bundle with the bridge's Node; versions other than 1.5.x produce a warning. |
| `provider`, `model`, `api`, `baseUrl`, `modelOptions` | Used to **generate** an isolated `models.json` for the worker. Nothing from `~/.pi` is read. |
| `apiKeyEnv` | **Name** of the environment variable holding the endpoint key. Only the name is stored; the value is never written to disk and never appears in `argv`. |
| `runtimePaths` | Extra read-only binds for the Pi install (the Node directory is added automatically). |
| `thinkingLevel`, `noContextFiles`, `extraPiArgs` | Extra control over the Pi command line. Project `AGENTS.md` stays enabled unless `noContextFiles` is set. |
| `envAllowlist` | Additional environment **names** the worker may inherit. Nothing else is copied. |
| `sandbox.mode` | `bubblewrap` (Linux default), `seatbelt` (macOS default), `external` (with `sandbox.launcher`), or `disabled` (needs `--no-sandbox`). |
| `sandbox.minimalEtc` | Default `true`: bind only DNS/cert/passwd files from `/etc`. `false` binds all of `/etc` read-only. |
| `sandbox.mdns` | Default `false`. Linux only: `true` binds the host's Avahi socket (`/run/avahi-daemon/socket`) read-only so `.local` names such as `http://gpu-box.local:8080/v1` resolve inside the sandbox. Avahi also lets a client browse and publish services on the LAN, so it stays opt-in; an IP address in `baseUrl` needs nothing. |
| `limits.*` | `toolFailureThreshold`, `waitTimeoutSeconds`, `maxWaitSeconds`, `runTimeoutSeconds`, `spawnAckSeconds`, `maxEvidence`, `loopRepeatThreshold` (identical calls in 20 that raise `possible_loop`, default 4, `0` turns the loop detector off). |

## What the worker can and cannot see

Inside the bubblewrap sandbox the worker gets: its workspace copy, its own
`PI_CODING_AGENT_DIR` (session file), an isolated `HOME`, `/usr` + `/etc` (minimal) + `/proc` +
`/dev` + `tmpfs /tmp` read-only, and the Pi/Node runtime paths read-only. It does **not** get:
your home directory, the source repository, the bridge state directory (socket, logs, config),
any credential socket, or any environment variable that is not allowlisted.

Known limitations, stated plainly:

- **Workers have unrestricted outbound IP access** to reach inference and development services.
  Linux shares the host network namespace; macOS allows outbound IP connections but blocks
  supervisor Unix sockets. Independent Git review disables networking on both platforms.
- macOS support is verified on Apple Silicon with macOS 26.5 and 27.2. Intel and older macOS versions
  have not been tested. Apple deprecates `sandbox-exec`; startup probes fail closed if the
  executable or required policy features are unavailable.
- Host-side `git clone`/`checkout` of the repository you pass to `spawn` runs that repository's
  smudge filters like any local checkout would (hooks, external diff, textconv, fsmonitor, and
  user/system config are disabled for every bridge git invocation).
- The bridge never merges or pushes, and deletes nothing unless you ask: `cleanup --apply`
  removes only the `workspace/` of workers proven finished and merged (see
  [Cleanup](#cleanup-discarding-finished-workspaces)). Branches, reports, logs, `state.json` and
  session files stay on disk.

Independent Git review runs in a separate **read-only sandbox with networking disabled**.
This also contains executable Git content filters configured by a worker. The original repository
you explicitly supply at spawn is treated as trusted for clone/checkout.

## Security posture

- Worker ids are UUIDs; anything else is rejected before a path is built.
- `state.json` is written atomically with a monotonic `revision`; mutations are lock-serialised.
- The daemon socket is `0600` inside a `0700` worker directory; the worker cannot reach it.
- Liveness diagnosis refuses to touch state or send signals when it cannot see the daemon
  (foreign PID/socket namespace, `EACCES`/`EPERM`): it returns `access_context_mismatch`.
  Run supervisor commands from the same context that spawned the worker.
- Agent output is untrusted input: the report is parsed, bounded, and always labelled
  `UNTRUSTED AGENT CLAIMS` in reviews. A missing report is never treated as success.
- Costs and test totals are never invented: token counts come from Pi when available, `costUsd`
  stays `null` unless a provider-billed figure with provenance exists, `metrics.testsPassed` /
  `metrics.testsFailed` / `metrics.supervisorTokens` stay `null`, and observed commands are
  listed verbatim instead of summarised.

## Troubleshooting

| Symptom | Where to look |
| --- | --- |
| `bubblewrap unavailable, refusing to start unsandboxed` | Unprivileged user namespaces are disabled (`kernel.unprivileged_userns_clone`, seccomp policy) or `bwrap` is not installed. |
| `access_context_mismatch` | You are running the CLI in a different PID/socket namespace or with different permissions than the spawn. Re-run it where you spawned the worker. |
| `state: FAILED`, `reason: daemon_lost` | The daemon died. `recover <id>` then `steer <id> --message "resume: …"`. |
| `state: BLOCKED`, `reason: missing_report` | The agent settled without the JSON report; read `lastAssistantText` in `status` and steer it. |
| `state: BLOCKED`, `reason: output_truncated` | The model's reply hit its output-token limit (`modelOptions.maxTokens`, thinking included) before it could report. Steer it to work in smaller steps, or raise the limit for new workers. Workers are told their limit in the task prompt. |
| Worker seems stuck | `shrimp-pi watch <id>` shows what it is doing live; `ps` flags possible loops. `status <id>` shows `daemon.responsive`; raw frames are in `<worker>/logs/rpc-pi-*.jsonl` and `pi-stderr.log`. |
| `attention.kind: possible_loop` while `RUNNING` | The same call returned the same result `loopRepeatThreshold` times in 20 calls, or a file was edited back to earlier content twice. A warning only: the worker keeps running. Steer it, stop it, or wait again with `--after`. |

Development: `node --test test/*.test.ts` (tests create their own temporary repositories and
never touch `/workspace`). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

## Verified on this machine

Start from `examples/linux-remote.json` and fill in your inference endpoint and model (set `piCommand` only to pin a specific Pi install).
The launcher finds Pi's bundled Node automatically if Node is absent from PATH.
[Verified demonstration](docs/VERIFIED_DEMO.md) records the real implementation, review,
and correction workflow and includes reproducible parser code with 25 passing tests.

```sh
./bin/shrimp-pi spawn --repo /absolute/path/to/a/committed/repo --task examples/task.md --config examples/linux-remote.json
```

## macOS

The same CLI supports worker isolation, independent Git review, correction, stop, and recovery.
See [Mac setup and verified results](docs/MACOS.md). Start with `examples/config.macos.json`
and set the endpoint and model; Node and Pi are found automatically. `sandbox.mode` defaults to `seatbelt` on
macOS, so no external launcher or Linux VM is required.
