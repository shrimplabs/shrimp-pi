/**
 * Loop detection over a worker's tool calls. Warn-only: a signal becomes a `possible_loop`
 * attention for the supervisor to judge. Nothing here aborts, steers or restarts a worker.
 *
 * Two patterns, both scoped to the current run:
 *  - the same call with the same result, `repeatThreshold` times within the last WINDOW calls
 *    (re-reading an unchanged file, re-running a test that fails the same way);
 *  - a file edited back to content it already had, twice (undoing and redoing the same edit).
 */

import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './util.ts';

export type LoopReason = 'repeated_tool_call' | 'edit_oscillation';

export type LoopSignal = { reason: LoopReason; count: number; message: string };

export const LOOP_WINDOW = 20;
const OSCILLATION_REVISITS = 2;
const MAX_HASHED_BYTES = 4 * 1024 * 1024;
const EDIT_TOOLS = new Set(['edit', 'write']);

/** Same tool, same target, same outcome. Numbers in the output (timings, pids) are ignored. */
export function callFingerprint(toolName: string, target: string | null, isError: boolean, output: string | null): string {
  const normalized = (output ?? '').replace(/\d+(?:\.\d+)?/g, '#');
  return sha256(JSON.stringify([toolName, target ?? '', isError, normalized])).slice(0, 16);
}

export function isEditTool(toolName: string): boolean {
  return EDIT_TOOLS.has(toolName);
}

/** Content hash of a file the worker edited, or null when it is outside the workspace or unreadable. */
export function hashWorkspaceFile(workspace: string, file: string): string | null {
  try {
    const root = fs.realpathSync(workspace);
    const real = fs.realpathSync(path.resolve(root, file));
    if (real !== root && !real.startsWith(root + path.sep)) return null;
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_HASHED_BYTES) return null;
    return sha256(fs.readFileSync(real)).slice(0, 16);
  } catch {
    return null;
  }
}

export class LoopWatch {
  #threshold: number;
  #recent: string[] = [];
  #labels = new Map<string, string>();
  #flagged = new Set<string>();
  #files = new Map<string, { history: string[]; revisits: number }>();

  /** threshold 0 disables detection. */
  constructor(repeatThreshold: number) {
    this.#threshold = repeatThreshold;
  }

  get enabled(): boolean {
    return this.#threshold > 0;
  }

  /** Forget everything: a new run (task, steer, resume) starts clean. */
  reset(): void {
    this.#recent = [];
    this.#labels.clear();
    this.#flagged.clear();
    this.#files.clear();
  }

  /** Record one finished tool call. Returns a signal the first time a call crosses the threshold. */
  observeCall(fingerprint: string, label: string): LoopSignal | null {
    if (!this.enabled) return null;
    this.#recent.push(fingerprint);
    if (this.#recent.length > LOOP_WINDOW) this.#recent.shift();
    this.#labels.set(fingerprint, label);
    const count = this.#recent.filter((fp) => fp === fingerprint).length;
    const key = `call:${fingerprint}`;
    if (count < this.#threshold || this.#flagged.has(key)) return null;
    this.#flagged.add(key);
    return {
      reason: 'repeated_tool_call',
      count,
      message: `the same call returned the same result ${count} times in the last ${this.#recent.length} tool calls: ${label}`,
    };
  }

  /** Record a file's content around an edit. Returns a signal when edits keep restoring old content. */
  observeFile(file: string, hash: string | null): LoopSignal | null {
    if (!this.enabled || hash === null) return null;
    let entry = this.#files.get(file);
    if (!entry) {
      entry = { history: [], revisits: 0 };
      this.#files.set(file, entry);
    }
    const last = entry.history[entry.history.length - 1];
    if (hash === last) return null;
    if (entry.history.includes(hash)) entry.revisits += 1;
    entry.history.push(hash);
    if (entry.history.length > LOOP_WINDOW) entry.history.shift();
    const key = `file:${file}`;
    if (entry.revisits < OSCILLATION_REVISITS || this.#flagged.has(key)) return null;
    this.#flagged.add(key);
    return {
      reason: 'edit_oscillation',
      count: entry.revisits,
      message: `${file} was edited back to earlier content ${entry.revisits} times: the worker may be undoing and redoing the same change`,
    };
  }
}
