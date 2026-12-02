/** Visibility for the human beside the supervisor: loop detection, `ps` and `watch`. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { LoopWatch, callFingerprint, hashWorkspaceFile } from '../src/lib/loopwatch.ts';
import { psRows, renderPsTable, Watcher, type WorkerEntry } from '../src/lib/watch.ts';
import type { ToolEvidence, WorkerState } from '../src/lib/types.ts';
import { cli, makeRepo, tempDir, waitFor, writeConfig, writeTask, type Handle } from './helpers.ts';

const handles: Handle[] = [];
after(() => {
  for (const handle of handles) handle.cleanup();
});

// ------------------------------------------------------------------ detector

test('the same call with the same result warns once at the threshold, and again only after a reset', () => {
  const loop = new LoopWatch(4);
  const fp = callFingerprint('bash', 'npm test', false, '1 failing');
  for (let i = 0; i < 3; i += 1) assert.equal(loop.observeCall(fp, 'bash npm test'), null);
  const signal = loop.observeCall(fp, 'bash npm test');
  assert.equal(signal?.reason, 'repeated_tool_call');
  assert.equal(signal?.count, 4);
  assert.match(String(signal?.message), /npm test/);
  assert.equal(loop.observeCall(fp, 'bash npm test'), null, 'one warning per pattern per run');
  loop.reset();
  for (let i = 0; i < 3; i += 1) assert.equal(loop.observeCall(fp, 'bash npm test'), null);
  assert.ok(loop.observeCall(fp, 'bash npm test'), 'a new run is judged afresh');
});

test('repeats only count inside the recent window', () => {
  const loop = new LoopWatch(3);
  const fp = callFingerprint('read', 'a.ts', false, 'same');
  loop.observeCall(fp, 'read a.ts');
  loop.observeCall(fp, 'read a.ts');
  for (let i = 0; i < 20; i += 1) loop.observeCall(callFingerprint('read', `f${i}.ts`, false, 'x'), 'read');
  assert.equal(loop.observeCall(fp, 'read a.ts'), null, 'the earlier two have left the window');
});

test('threshold 0 turns detection off', () => {
  const loop = new LoopWatch(0);
  const fp = callFingerprint('bash', 'ls', false, '');
  for (let i = 0; i < 10; i += 1) assert.equal(loop.observeCall(fp, 'ls'), null);
  assert.equal(loop.observeFile('a.ts', 'x'), null);
});

test('numbers in the output are ignored, numbers in the target are not', () => {
  assert.equal(callFingerprint('bash', 'npm test', false, 'took 12ms'), callFingerprint('bash', 'npm test', false, 'took 840ms'));
  assert.notEqual(callFingerprint('read', 'test1.ts', false, ''), callFingerprint('read', 'test2.ts', false, ''));
  assert.notEqual(callFingerprint('bash', 'npm test', false, 'ok'), callFingerprint('bash', 'npm test', true, 'ok'));
});

test('a file edited back to old content twice is an oscillation; one revert is not', () => {
  const loop = new LoopWatch(4);
  assert.equal(loop.observeFile('a.ts', 'X'), null);
  assert.equal(loop.observeFile('a.ts', 'X'), null, 'unchanged content is not a revisit');
  assert.equal(loop.observeFile('a.ts', 'Y'), null);
  assert.equal(loop.observeFile('a.ts', 'X'), null, 'one revert is a legitimate change of approach');
  const signal = loop.observeFile('a.ts', 'Y');
  assert.equal(signal?.reason, 'edit_oscillation');
  assert.equal(loop.observeFile('b.ts', null), null, 'unreadable files are skipped');
});

test('only files inside the workspace are hashed', () => {
  const handle = tempDir();
  handles.push(handle);
  const workspace = path.join(handle.dir, 'ws');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'inside');
  fs.writeFileSync(path.join(handle.dir, 'secret.txt'), 'outside');
  fs.symlinkSync(path.join(handle.dir, 'secret.txt'), path.join(workspace, 'link.txt'));
  assert.ok(hashWorkspaceFile(workspace, 'a.txt'));
  assert.ok(hashWorkspaceFile(workspace, path.join(workspace, 'a.txt')));
  assert.equal(hashWorkspaceFile(workspace, '../secret.txt'), null);
  assert.equal(hashWorkspaceFile(workspace, 'link.txt'), null);
  assert.equal(hashWorkspaceFile(workspace, 'missing.txt'), null);
});

// ------------------------------------------------------------------ views

function evidence(i: number, fingerprint: string, extra: Partial<ToolEvidence> = {}): ToolEvidence {
  return {
    at: new Date(Date.UTC(2026, 0, 1, 12, 0, i)).toISOString(),
    run: 1,
    toolCallId: `c${i}`,
    toolName: 'bash',
    isError: false,
    durationMs: 12,
    target: 'npm test',
    outputExcerpt: '1 failing',
    fingerprint,
    ...extra,
  };
}

function fakeState(overrides: Partial<WorkerState>): WorkerState {
  const at = new Date(Date.UTC(2026, 0, 1, 12, 0, 0)).toISOString();
  return {
    workerId: '11111111-2222-4333-8444-555555555555',
    revision: 2,
    state: 'RUNNING',
    updatedAt: at,
    label: 'parser',
    repo: '/repos/demo',
    tool: { calls: 0, failures: 0, consecutiveFailures: 0, threshold: 5, lastFailures: [] },
    evidence: [],
    events: [{ revision: 2, at, from: 'CREATED', to: 'RUNNING', message: 'started' }],
    runs: [{ index: 1, startedAt: at, endedAt: null, kind: 'task' } as WorkerState['runs'][number]],
    lastAssistantText: null,
    attention: null,
    ...overrides,
  } as WorkerState;
}

function entry(state: WorkerState): WorkerEntry {
  return { id: state.workerId, root: '/state/workers/x', state };
}

test('watch prints each new tool call once, marks repeats, and announces loops and state changes', () => {
  const watcher = new Watcher({ color: false, backlog: 3 });
  const first = watcher.update([entry(fakeState({}))]);
  assert.equal(first.length, 1);
  assert.match(first[0], /11111111 {2}── RUNNING {2}parser/);

  const calls = [evidence(1, 'fp'), evidence(2, 'fp'), evidence(3, 'other', { target: 'cat a.ts', isError: true })];
  const second = watcher.update([
    entry(fakeState({ revision: 3, tool: { calls: 3, failures: 1, consecutiveFailures: 1, threshold: 5, lastFailures: [] }, evidence: calls, lastAssistantText: 'Running the tests again.' })),
  ]);
  assert.equal(second.length, 4, second.join('\n'));
  assert.doesNotMatch(second[0], /×/);
  assert.match(second[1], /npm test.*✓ 12ms {2}×2 same result/);
  assert.match(second[2], /cat a\.ts.*✗/);
  assert.match(second[3], /» Running the tests again\./);

  const looped = fakeState({
    revision: 4,
    tool: { calls: 3, failures: 1, consecutiveFailures: 1, threshold: 5, lastFailures: [] },
    evidence: calls,
    lastAssistantText: 'Running the tests again.',
    attention: { kind: 'possible_loop', revision: 4, at: calls[2].at, reason: 'repeated_tool_call', message: 'the same call returned the same result 4 times' },
  });
  const third = watcher.update([entry(looped)]);
  assert.deepEqual(third.length, 1);
  assert.match(third[0], /⚠ possible loop: the same call/);
  assert.deepEqual(watcher.update([entry(looped)]), [], 'nothing new, nothing printed');

  const done = fakeState({
    ...looped,
    revision: 5,
    state: 'REVIEW_REQUIRED',
    attention: null,
    events: [...looped.events, { revision: 5, at: calls[2].at, from: 'RUNNING', to: 'REVIEW_REQUIRED', message: 'agent reported review' }],
  });
  const fourth = watcher.update([entry(done)]);
  assert.equal(fourth.length, 1);
  assert.match(fourth[0], /── RUNNING → REVIEW_REQUIRED: agent reported review/);
});

test('ps hides finished workers unless asked, and flags the ones that need a look', () => {
  const now = Date.UTC(2026, 0, 1, 12, 5, 0);
  const running = fakeState({ attention: { kind: 'possible_loop', revision: 3, at: '', reason: 'repeated_tool_call', message: '' } });
  const done = fakeState({ workerId: '99999999-2222-4333-8444-555555555555', state: 'COMPLETED', runs: [] });
  const rows = psRows([entry(running), entry(done)], now, false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].running, '5m00s');
  assert.equal(rows[0].lastActivity, '5m00s ago');
  assert.equal(rows[0].flag, 'possible loop (repeated_tool_call)');
  assert.equal(psRows([entry(running), entry(done)], now, true).length, 2);
  const table = renderPsTable(rows, false);
  assert.match(table.split('\n')[0], /^ID +STATE +RUN +CALLS +FAIL +LAST +LABEL +FLAG$/);
  assert.match(table, /11111111 +RUNNING +5m00s/);
});

// ------------------------------------------------------------------ end to end

test('a looping worker raises possible_loop while RUNNING; ps and watch show it; steer clears it', async () => {
  const handle = tempDir();
  handles.push(handle);
  const { repo } = makeRepo(handle);
  const task = writeTask(handle);
  const config = writeConfig(handle, { scenario: 'loop', limits: { runTimeoutSeconds: 60 } });
  const stateDir = path.join(handle.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const spawned = cli(['spawn', '--repo', repo, '--task', task, '--config', config, '--no-sandbox', '--label', 'looper'], { stateDir });
  assert.equal(spawned.code, 0, spawned.stderr);
  const id = String(spawned.json?.workerId);
  try {
    const waited = cli(['wait', id, '--timeout', '20'], { stateDir, timeoutMs: 30_000 });
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(waited.json?.state, 'RUNNING', 'a loop is a warning: the worker keeps running');
    const attention = waited.json?.attention as Record<string, unknown>;
    assert.equal(attention.kind, 'possible_loop');
    assert.equal(attention.reason, 'repeated_tool_call');
    assert.match(String(attention.message), /4 times.*bash npm test/);

    const ps = cli(['ps', '--json'], { stateDir });
    const row = (ps.json?.workers as Record<string, unknown>[])[0];
    assert.equal(row.flag, 'possible loop (repeated_tool_call)');
    assert.equal(row.label, 'looper');

    const listed = cli(['list'], { stateDir });
    const worker = (listed.json?.workers as Record<string, unknown>[])[0];
    assert.equal(worker.toolCalls, 5);
    assert.equal(worker.attention, 'possible_loop');

    const watch = cli(['watch', '--once', '--backlog', '5'], { stateDir });
    assert.equal(watch.code, 0, watch.stderr);
    assert.match(watch.stdout, /×4 same result/);
    assert.match(watch.stdout, /⚠ possible loop/);

    const steered = cli(['steer', id, '--message', 'Stop re-running the test; read the assertion first.'], { stateDir });
    assert.equal(steered.code, 0, steered.stderr);
    await waitFor(() => {
      const status = cli(['status', id], { stateDir });
      return status.json?.attention === null ? status : null;
    }, 10_000);
  } finally {
    cli(['stop', id], { stateDir });
  }
});
