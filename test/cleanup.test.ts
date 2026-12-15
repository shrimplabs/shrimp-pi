/**
 * Cleanup integration coverage: a real spawn, a real detached daemon, the fake Pi peer, and
 * disposable repositories. Cleanup is destructive, so every test here drives it against
 * throwaway paths only and checks what survives, not only what disappears.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  cli,
  git,
  makeRepo,
  pidAlive,
  readState,
  tempDir,
  waitFor,
  waitForState,
  writeConfig,
  writeTask,
  type Handle,
} from './helpers.ts';

const handles: Handle[] = [];

after(() => {
  for (const handle of handles) handle.cleanup();
});

const HOUR_MS = 60 * 60 * 1000;

/**
 * A committed source repository whose current branch is pushed with an upstream tracking ref.
 * The ignore rules are committed up front so a worker can produce an "ignored file only" workspace.
 */
function makeSource(handle: Handle): string {
  const { repo } = makeRepo(handle);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n*.log\n');
  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', 'ignore build output'], repo);
  const remote = path.join(handle.dir, 'remote.git');
  git(['init', '-q', '--bare', '-b', 'main', remote], handle.dir);
  git(['remote', 'add', 'origin', remote], repo);
  git(['push', '-q', '-u', 'origin', 'main'], repo);
  return repo;
}

type EligibleOptions = {
  /** Acceptance age in ms; null leaves the real acceptance timestamp (i.e. "just now"). */
  acceptedAgeMs?: number | null;
  /** Extra uncommitted/ignored file left in the workspace after the worker finishes. */
  dirty?: 'ignored' | 'untracked' | null;
};

/**
 * Build a worker that satisfies every cleanup precondition: COMPLETED through review and
 * accept, dead daemon and child, clean workspace, worker HEAD integrated into the source HEAD
 * and pushed to the source's upstream tracking ref.
 */
async function makeEligibleWorker(options: EligibleOptions = {}) {
  const handle = tempDir();
  handles.push(handle);
  const repo = makeSource(handle);
  const stateDir = path.join(handle.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const task = writeTask(handle);
  const config = writeConfig(handle, { scenario: 'ok', extraPiArgs: ['--commit'] });

  const spawned = cli(['spawn', '--repo', repo, '--task', task, '--config', config, '--no-sandbox'], { stateDir });
  assert.equal(spawned.code, 0, `spawn failed: ${spawned.stderr}`);
  const workerId = String(spawned.json?.workerId);
  assert.match(workerId, /^[0-9a-f-]{36}$/);

  const running = await waitForState(stateDir, workerId, ['REVIEW_REQUIRED'], 40_000);
  const reviewed = cli(['review', workerId], { stateDir });
  assert.equal(reviewed.code, 0, `review failed: ${reviewed.stderr}`);
  const reportJson = String(reviewed.json?.reportJson);
  const reportMd = String(reviewed.json?.reportMd);

  const workspace = String(running.workspaceDir);
  const branch = String(running.branch);
  assert.ok(fs.existsSync(workspace), 'the private clone must exist before cleanup');

  // The fake peer leaves its own scratch files behind; clean them so the workspace starts pristine.
  for (const file of ['.fake-pi-commit', '.fake-pi-cwd']) fs.unlinkSync(path.join(workspace, file));
  const workerHead = git(['rev-parse', 'HEAD'], workspace);
  assert.notEqual(workerHead, String(running.baseCommit), 'the worker must have committed work');

  // Integrate the worker branch into the source repository and push it to the tracking branch.
  git(['fetch', '--quiet', workspace, branch], repo);
  git(['merge', '--ff-only', 'FETCH_HEAD'], repo);
  git(['push', '--quiet', 'origin', 'main'], repo);
  assert.equal(git(['rev-parse', 'HEAD'], repo), workerHead, 'source HEAD must contain the worker commit');
  assert.equal(git(['rev-parse', 'origin/main'], repo), workerHead, 'the upstream tracking ref must be pushed');

  const accepted = cli(['accept', workerId, '--note', 'reviewed, merged and pushed'], { stateDir });
  assert.equal(accepted.code, 0, `accept failed: ${accepted.stderr}`);
  const completed = await waitForState(stateDir, workerId, ['COMPLETED'], 20_000);
  assert.ok(completed.accept, 'acceptance must be recorded for a review-backed completion');

  // Both the daemon and its Pi child must be gone before cleanup considers the worker.
  const daemon = (completed.daemon ?? {}) as Record<string, unknown>;
  assert.equal(cli(['stop', workerId], { stateDir }).code, 0);
  const dead = await waitFor(
    () => !pidAlive(daemon.pid as number | null) && !pidAlive(daemon.childPid as number | null),
    15_000,
  );
  assert.ok(dead, 'the daemon and its child must be dead for the worker to be eligible');

  if (options.dirty === 'ignored') {
    fs.mkdirSync(path.join(workspace, 'build'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'build', 'out.log'), 'ignored build output\n');
    assert.equal(git(['status', '--porcelain'], workspace), '', 'the ignored file must be invisible to plain status');
  } else if (options.dirty === 'untracked') {
    fs.writeFileSync(path.join(workspace, 'notes.txt'), 'uncommitted work\n');
  }

  const stateFile = path.join(stateDir, 'workers', workerId, 'state.json');
  if (options.acceptedAgeMs !== null) {
    const age = options.acceptedAgeMs ?? 48 * HOUR_MS;
    const state = readState(stateDir, workerId);
    assert.ok(state);
    (state.accept as Record<string, unknown>).acceptedAt = new Date(Date.now() - age).toISOString();
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  return {
    handle,
    repo,
    stateDir,
    workerId,
    workerDir: path.join(stateDir, 'workers', workerId),
    workspace,
    stateFile,
    reportJson,
    reportMd,
  };
}

type CleanupRow = { workerId: string; action: 'skip' | 'would_remove' | 'removed'; reason: string };

function cleanupRows(result: ReturnType<typeof cli>): CleanupRow[] {
  assert.equal(result.code, 0, `cleanup failed: ${result.stderr}`);
  assert.equal(result.json?.ok, true, 'cleanup must report ok:true');
  const workers = result.json?.workers;
  assert.ok(Array.isArray(workers), 'cleanup must report a workers array');
  return workers as CleanupRow[];
}

function onlyRow(result: ReturnType<typeof cli>, workerId: string): CleanupRow {
  const rows = cleanupRows(result);
  const row = rows.find((entry) => entry.workerId === workerId);
  assert.ok(row, `cleanup output must describe worker ${workerId}: ${JSON.stringify(rows)}`);
  assert.ok(typeof row.reason === 'string' && row.reason.length > 0, 'every row needs a human reason');
  return row;
}

test('cleanup previews by default and removes nothing', async () => {
  const fixture = await makeEligibleWorker();

  const preview = cli(['cleanup', '--repo', fixture.repo], { stateDir: fixture.stateDir });
  assert.equal(preview.json?.dryRun, true, 'the default must be a preview');
  const row = onlyRow(preview, fixture.workerId);
  assert.equal(row.action, 'would_remove', row.reason);
  assert.equal(row.reason, 'integrated');

  assert.ok(fs.existsSync(fixture.workspace), 'a preview must not delete the workspace');
  assert.ok(fs.existsSync(fixture.stateFile), 'a preview must not delete worker state');
  assert.equal(readState(fixture.stateDir, fixture.workerId)?.state, 'COMPLETED');

  // --dry-run is the same preview, spelled out, and still leaves everything in place.
  const explicit = cli(['cleanup', '--repo', fixture.repo, '--dry-run'], { stateDir: fixture.stateDir });
  assert.equal(explicit.json?.dryRun, true);
  assert.equal(onlyRow(explicit, fixture.workerId).action, 'would_remove');
  assert.ok(fs.existsSync(fixture.workspace));
});

test('cleanup --apply removes only the workspace of an eligible worker and keeps its records', async () => {
  const fixture = await makeEligibleWorker();

  const applied = cli(['cleanup', '--repo', fixture.repo, '--apply'], { stateDir: fixture.stateDir });
  assert.equal(applied.json?.dryRun, false, '--apply must report itself as an apply');
  const removal = onlyRow(applied, fixture.workerId);
  assert.equal(removal.action, 'removed', removal.reason);
  assert.ok(!fs.existsSync(fixture.workspace), '--apply must remove the workspace');

  // State, report, logs, session and the worker directory itself are preserved.
  assert.ok(fs.existsSync(fixture.workerDir), 'the worker directory must survive cleanup');
  assert.ok(fs.existsSync(fixture.stateFile), 'state.json must survive cleanup');
  const preserved = readState(fixture.stateDir, fixture.workerId);
  assert.equal(preserved?.state, 'COMPLETED', 'cleanup must not rewrite the worker state');
  assert.ok((preserved?.accept as Record<string, unknown>)?.acceptedAt, 'the acceptance record must survive');
  assert.ok(fs.existsSync(fixture.reportJson), 'report.json must be preserved indefinitely');
  assert.ok(fs.existsSync(fixture.reportMd), 'report.md must be preserved indefinitely');
  assert.ok(fs.existsSync(String(preserved?.sessionFile)), 'the session file must be preserved');
  assert.ok(fs.existsSync(path.join(fixture.workerDir, 'logs', 'daemon.log')), 'logs must be preserved');

  // Nothing outside the removed workspace was touched: the source repo still has the work.
  assert.equal(git(['status', '--porcelain'], fixture.repo), '', 'the source repository must stay clean');
  assert.equal(git(['rev-parse', 'origin/main'], fixture.repo), git(['rev-parse', 'HEAD'], fixture.repo));

  // Repeating the apply is idempotent: it reports a skip, succeeds, and changes nothing.
  const again = cli(['cleanup', '--repo', fixture.repo, '--apply', '--state-dir', fixture.stateDir], {
    stateDir: fixture.stateDir,
  });
  const repeat = onlyRow(again, fixture.workerId);
  assert.equal(repeat.action, 'skip', 'a second apply must not claim to remove anything');
  assert.ok(fs.existsSync(fixture.stateFile), 'the repeated apply must keep state.json');
  assert.ok(fs.existsSync(fixture.reportJson), 'the repeated apply must keep the report');
});

test('cleanup keeps a workspace that only has ignored files left in it', async () => {
  const fixture = await makeEligibleWorker({ dirty: 'ignored' });

  const applied = cli(['cleanup', '--repo', fixture.repo, '--apply'], { stateDir: fixture.stateDir });
  const row = onlyRow(applied, fixture.workerId);
  assert.equal(row.action, 'skip', 'ignored files are uncommitted work and must block removal');
  assert.equal(row.reason, 'dirty_workspace');
  assert.ok(fs.existsSync(path.join(fixture.workspace, 'build', 'out.log')), 'the ignored file must still be there');
});

test('cleanup keeps a workspace with an uncommitted change', async () => {
  const fixture = await makeEligibleWorker({ dirty: 'untracked' });

  const applied = cli(['cleanup', '--repo', fixture.repo, '--apply'], { stateDir: fixture.stateDir });
  const row = onlyRow(applied, fixture.workerId);
  assert.equal(row.action, 'skip', 'an untracked file must block removal');
  assert.ok(fs.existsSync(path.join(fixture.workspace, 'notes.txt')));
});

test('cleanup keeps an acceptance younger than 24 hours', async () => {
  const fixture = await makeEligibleWorker({ acceptedAgeMs: null });

  const applied = cli(['cleanup', '--repo', fixture.repo, '--apply'], { stateDir: fixture.stateDir });
  const row = onlyRow(applied, fixture.workerId);
  assert.equal(row.action, 'skip', 'a fresh acceptance must not be cleaned up');
  assert.ok(fs.existsSync(fixture.workspace), 'the workspace must stay until the acceptance is 24h old');
});

test('cleanup keeps a worker that has not been accepted', async () => {
  const handle = tempDir();
  handles.push(handle);
  const repo = makeSource(handle);
  const stateDir = path.join(handle.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const task = writeTask(handle);
  const config = writeConfig(handle, { scenario: 'ok' });

  const spawned = cli(['spawn', '--repo', repo, '--task', task, '--config', config, '--no-sandbox'], { stateDir });
  assert.equal(spawned.code, 0, spawned.stderr);
  const workerId = String(spawned.json?.workerId);
  const state = await waitForState(stateDir, workerId, ['REVIEW_REQUIRED'], 40_000);
  const workspace = String(state.workspaceDir);

  const applied = cli(['cleanup', '--repo', repo, '--apply'], { stateDir });
  assert.equal(onlyRow(applied, workerId).action, 'skip', 'REVIEW_REQUIRED is not eligible');
  assert.ok(fs.existsSync(workspace), 'unaccepted work must never be removed');
  assert.equal(readState(stateDir, workerId)?.state, 'REVIEW_REQUIRED');

  assert.equal(cli(['stop', workerId], { stateDir }).code, 0);
});

test('cleanup rejects unsafe paths, active workers, stale reviews and missing upstream history', async () => {
  const { repo, stateDir, stateFile, workerId, workspace } = await makeEligibleWorker();
  const args = ['cleanup', '--repo', repo, '--apply'];
  const kept = (reason: string) => {
    const row = onlyRow(cli(args, { stateDir }), workerId);
    assert.equal(row.action, 'skip');
    assert.equal(row.reason, reason);
    assert.ok(fs.existsSync(workspace));
  };
  for (const flag of ['--dry-run', '--force', '--age=0']) {
    assert.equal(cli([...args, flag], { stateDir }).code, 1);
    assert.ok(fs.existsSync(workspace));
  }
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const replace = (patch: object) => fs.writeFileSync(stateFile, JSON.stringify({ ...state, ...patch }));
  replace({ workspaceDir: repo });
  kept('identity_mismatch');
  replace({ daemon: { ...state.daemon, childPid: process.pid } });
  kept('possibly_running');
  replace({ reviews: [] });
  kept('no_review');
  replace({ state: 'FAILED' });
  kept('not_accepted');
  replace({});
  fs.renameSync(workspace, workspace + '.saved');
  fs.symlinkSync(repo, workspace);
  kept('unsafe_workspace');
  assert.ok(fs.existsSync(path.join(repo, 'README.md')));
  fs.unlinkSync(workspace);
  fs.renameSync(workspace + '.saved', workspace);
  const head = git(['rev-parse', 'HEAD'], repo);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD^'], repo);
  kept('not_on_head_and_upstream');
  git(['update-ref', 'refs/remotes/origin/main', head], repo);
  git(['checkout', '-q', '-b', 'older', 'HEAD^'], repo);
  git(['branch', '--set-upstream-to=origin/main'], repo);
  kept('not_on_head_and_upstream');
  git(['checkout', '-q', 'main'], repo);
  git(['commit', '--allow-empty', '-m', 'later work'], workspace);
  kept('head_changed');
});

test('spawn only collects when opted in and only for the selected repository', async () => {
  const other = tempDir();
  handles.push(other);
  const { handle, repo, stateDir, workspace } = await makeEligibleWorker();
  const task = writeTask(handle);
  const config = writeConfig(handle, { scenario: 'ok' });
  function spawn(source: string, optIn: boolean) {
    const result = cli(['spawn', '--repo', source, '--task', task, '--config', config, '--no-start', '--no-sandbox'],
      { stateDir, env: optIn ? { SHRIMP_PI_AUTO_CLEANUP: '1' } : {} });
    assert.equal(result.code, 0, result.stderr);
  }
  spawn(repo, false);
  assert.ok(fs.existsSync(workspace));
  spawn(makeRepo(other).repo, true);
  assert.ok(fs.existsSync(workspace));
  spawn(repo, true);
  assert.ok(!fs.existsSync(workspace));
});
