/** Only the bridge's private clone is disposable. All evidence lives beside it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.ts';
import { isSafeWorkerId, workerBranch } from './ids.ts';
import { withLock } from './lock.ts';
import { workerPaths, type WorkerPaths } from './paths.ts';
import { readState } from './state.ts';
import { pidAlive } from './util.ts';
import { probeDaemon, readPidFile } from './worker.ts';

const DAY = 24 * 60 * 60 * 1000;
type Decision = { workerId: string; action: 'skip' | 'would_remove' | 'removed' | 'error'; reason: string };

function realDirectory(dir: string): boolean {
  return fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir;
}

// The clone's config and filters are worker-controlled. Use the same isolated
// Git inspection as review. Treat partial output and failed checks as unsafe.
async function inspect(dir: string, args: string[]): Promise<string> {
  const result = await git(['--no-replace-objects', ...args], dir, { inspection: true });
  if (result.code !== 0 || result.stderr) throw new Error('inspection failed');
  return result.stdout.trimEnd();
}

async function integrated(repo: string, head: string): Promise<boolean> {
  // A local branch configured as upstream is not evidence of a push.
  const upstream = await git(['rev-parse', '--symbolic-full-name', '@{upstream}'], repo);
  if (upstream.code !== 0 || !upstream.stdout.startsWith('refs/remotes/')) return false;
  for (const ref of ['HEAD', upstream.stdout.trim()]) {
    const check = await git(['--no-replace-objects', 'merge-base', '--is-ancestor', head, ref], repo);
    if (check.code !== 0 || check.stderr) return false;
  }
  return true;
}

async function decide(paths: WorkerPaths, repo: string, apply: boolean): Promise<Decision> {
  const workerId = paths.id;
  const skip = (reason: string): Decision => ({ workerId, action: 'skip', reason });
  const state = readState(paths.stateFile);
  const dir = paths.workspace;
  if (!state || state.workerId !== workerId || state.repo !== repo || state.workerDir !== paths.root ||
      state.workspaceMode !== 'clone' || state.workspaceDir !== dir || state.branch !== workerBranch(workerId)) {
    return skip('identity_mismatch');
  }
  if (state.state !== 'COMPLETED' || !state.accept) return skip('not_accepted');
  if (!fs.existsSync(dir)) return skip('workspace_absent');
  const accepted = Date.parse(state.accept.acceptedAt);
  if (!Number.isFinite(accepted) || Date.now() - accepted < DAY) return skip('grace_period');
  const { reportId, diffSha256 } = state.accept;
  if (!reportId?.startsWith('r-') || !isSafeWorkerId(reportId.slice(2)) || !diffSha256 ||
      !state.reviews.some(r => r.id === reportId && r.diffSha256 === diffSha256)) return skip('no_review');
  const reportDir = path.join(paths.reportsDir, reportId);
  if (!realDirectory(reportDir)) return skip('unsafe_report');
  const report = JSON.parse(fs.readFileSync(path.join(reportDir, 'report.json'), 'utf8'));
  if (report.workerId !== workerId || report.diffSha256 !== diffSha256 ||
      report.state !== 'REVIEW_REQUIRED' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(report.headCommit) ||
      !fs.lstatSync(path.join(reportDir, 'diff.patch')).isFile()) return skip('review_mismatch');

  const meta = path.join(dir, '.git');
  if (!realDirectory(dir) || !realDirectory(meta) || repo === dir || repo.startsWith(dir + path.sep) ||
      ['worktrees', 'modules', 'commondir', 'index.lock', 'rebase-merge', 'rebase-apply', 'MERGE_HEAD'].some(
        name => fs.existsSync(path.join(meta, name)))) return skip('unsafe_workspace');
  const identity = fs.lstatSync(dir);
  const live = () => [state.daemon.pid, state.daemon.childPid, readPidFile(paths.pidFile),
    readPidFile(paths.childPidFile)].some(pidAlive);
  if (state.daemon.launchHost !== os.hostname() || live() ||
      (await probeDaemon(paths, { recordedPidNamespace: state.daemon.pidNamespace })).verdict !== 'dead') {
    return skip('possibly_running');
  }
  if (await inspect(dir, ['rev-parse', '--show-toplevel']) !== dir) return skip('unsafe_workspace');
  if (await inspect(dir, ['symbolic-ref', 'HEAD']) !== 'refs/heads/' + state.branch ||
      await inspect(dir, ['rev-parse', 'HEAD']) !== report.headCommit) return skip('head_changed');
  if (!await integrated(repo, report.headCommit)) return skip('not_on_head_and_upstream');
  if (await inspect(dir, ['rev-list', '--max-count=1', '--all', '--reflog', '--not', 'HEAD']) ||
      await inspect(dir, ['for-each-ref', '--format=%(refname)', 'refs/stash'])) return skip('extra_history');
  // Git status alone misses assume-unchanged and sparse checkout entries.
  if (/^[^H]/m.test(await inspect(dir, ['ls-files', '-v'])) ||
      await inspect(dir, ['status', '--porcelain', '--ignored', '--untracked-files=all', '--ignore-submodules=none'])) {
    return skip('dirty_workspace');
  }
  if (!apply) return { workerId, action: 'would_remove', reason: 'integrated' };
  const current = fs.lstatSync(dir);
  if (live() || !realDirectory(dir) || identity.dev !== current.dev || identity.ino !== current.ino) {
    return skip('workspace_changed');
  }
  try {
    fs.rmSync(dir, { recursive: true });
  } catch {
    // A recursive removal can fail partway. Never report that as an untouched skip.
    return { workerId, action: 'error', reason: 'removal_failed' };
  }
  return { workerId, action: 'removed', reason: 'integrated' };
}

export async function cleanup(stateDir: string, repo: string, apply: boolean): Promise<Decision[]> {
  const workers = path.join(stateDir, 'workers');
  if (!realDirectory(workers)) throw new Error('unsafe workers directory');
  const results: Decision[] = [];
  for (const workerId of fs.readdirSync(workers).filter(isSafeWorkerId)) {
    const paths = workerPaths(stateDir, workerId);
    try {
      if (!realDirectory(paths.root) || !fs.lstatSync(paths.stateFile).isFile()) {
        results.push({ workerId, action: 'skip', reason: 'unsafe_worker' });
        continue;
      }
      const state = readState(paths.stateFile);
      if (state?.repo !== repo) continue;
      if (state.state !== 'COMPLETED') {
        results.push({ workerId, action: 'skip', reason: 'not_accepted' });
        continue;
      }
      const check = () => decide(paths, repo, apply);
      results.push(apply ? await withLock(paths.lockDir, check, { timeoutMs: 250, staleMs: Infinity }) : await check());
    } catch {
      results.push({ workerId, action: 'skip', reason: 'check_failed' });
    }
  }
  return results;
}
