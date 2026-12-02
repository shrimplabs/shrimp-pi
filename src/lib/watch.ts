/**
 * Human-facing views for the person beside the supervisor: `ps` (one row per worker) and
 * `watch` (a live feed of tool calls, replies, state changes and loop warnings).
 * Read-only: both only read state.json files the daemons already write.
 */

import fs from 'node:fs';
import path from 'node:path';
import { assertSafeWorkerId } from './ids.ts';
import { LOOP_WINDOW } from './loopwatch.ts';
import { readState } from './state.ts';
import type { ToolEvidence, WorkerState } from './types.ts';

export type WorkerEntry = { id: string; root: string; state: WorkerState };

/** Every readable worker in the state directory, most recently updated first. */
export function listWorkers(stateDir: string): WorkerEntry[] {
  const root = path.join(stateDir, 'workers');
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return [];
  }
  const workers: WorkerEntry[] = [];
  for (const entry of entries) {
    if (!/^[0-9a-f-]{36}$/.test(entry)) continue;
    let id: string;
    try {
      id = assertSafeWorkerId(entry);
    } catch {
      continue;
    }
    let state: WorkerState | null = null;
    try {
      state = readState(path.join(root, id, 'state.json'));
    } catch {
      continue; // mid-write or damaged: the next poll sees it
    }
    if (state) workers.push({ id, root: path.join(root, id), state });
  }
  return workers.sort((a, b) => b.state.updatedAt.localeCompare(a.state.updatedAt));
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** When the worker last did something: its newest tool call, else its last state change. */
export function lastActivityAt(state: WorkerState): string {
  const lastTool = state.evidence[state.evidence.length - 1]?.at ?? '';
  const lastEvent = state.events[state.events.length - 1]?.at ?? state.updatedAt;
  return lastTool > lastEvent ? lastTool : lastEvent;
}

/** Start of the run in progress, or null when the worker is not running one. */
export function currentRunStartedAt(state: WorkerState): string | null {
  const run = state.runs[state.runs.length - 1];
  return state.state === 'RUNNING' && run && run.endedAt === null ? run.startedAt : null;
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d`;
}

/** The short flag shown next to a worker that may need a human's eye. */
export function workerFlag(state: WorkerState): string {
  if (state.attention?.kind === 'possible_loop') return `possible loop (${state.attention.reason})`;
  if (state.state === 'RUNNING' && state.tool.consecutiveFailures >= 2) {
    return `${state.tool.consecutiveFailures} failures in a row`;
  }
  if (state.attention && state.state !== 'COMPLETED' && state.state !== 'STOPPED') return state.attention.reason;
  return '';
}

export type PsRow = {
  workerId: string;
  state: string;
  running: string;
  calls: number;
  failures: number;
  lastActivity: string;
  flag: string;
  label: string;
};

export function psRows(workers: WorkerEntry[], now: number, all: boolean): PsRow[] {
  return workers
    .filter((w) => all || (w.state.state !== 'COMPLETED' && w.state.state !== 'STOPPED'))
    .map(({ id, state }) => {
      const started = currentRunStartedAt(state);
      return {
        workerId: id,
        state: state.state,
        running: started ? formatAge(now - Date.parse(started)) : '-',
        calls: state.tool.calls,
        failures: state.tool.failures,
        lastActivity: `${formatAge(now - Date.parse(lastActivityAt(state)))} ago`,
        flag: workerFlag(state),
        label: state.label ?? path.basename(state.repo),
      };
    });
}

export function renderPsTable(rows: PsRow[], color: boolean): string {
  if (rows.length === 0) return 'no active workers (ps --all includes completed and stopped ones)';
  const header = ['ID', 'STATE', 'RUN', 'CALLS', 'FAIL', 'LAST', 'LABEL', 'FLAG'];
  const cells = rows.map((r) => [shortId(r.workerId), r.state, r.running, String(r.calls), String(r.failures), r.lastActivity, r.label, r.flag]);
  const widths = header.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c: string[]) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(widths[i]))).join('  ').trimEnd();
  const paint = makePainter(color);
  return [paint.dim(line(header)), ...cells.map((c, i) => (rows[i].flag ? paint.warn(line(c)) : line(c)))].join('\n');
}

// ------------------------------------------------------------------ watch feed

type Seen = { revision: number; calls: number; assistant: string | null; attention: string | null };

/**
 * Turns successive snapshots of the state directory into feed lines. Kept free of timers and
 * I/O so tests can drive it with plain objects.
 */
export class Watcher {
  #seen = new Map<string, Seen>();
  #paint: Painter;
  #backlog: number;

  constructor(opts: { color: boolean; backlog?: number }) {
    this.#paint = makePainter(opts.color);
    this.#backlog = opts.backlog ?? 3;
  }

  update(workers: WorkerEntry[]): string[] {
    const lines: string[] = [];
    // Oldest first so a fresh screen reads top to bottom.
    for (const { id, state } of [...workers].reverse()) {
      const prev = this.#seen.get(id);
      const who = shortId(id);
      const attentionKey = state.attention ? `${state.attention.kind}:${state.attention.revision}` : null;
      if (!prev) {
        lines.push(this.#line(state.updatedAt, who, this.#paint.dim(`── ${state.state}  ${state.label ?? path.basename(state.repo)}  (${state.tool.calls} tool calls so far)`)));
        for (const e of state.evidence.slice(-this.#backlog)) lines.push(this.#toolLine(who, e, state.evidence));
        if (state.state === 'RUNNING' && state.lastAssistantText) {
          lines.push(this.#line(state.updatedAt, who, `» ${oneLine(state.lastAssistantText, 140)}`));
        }
      } else {
        if (state.revision !== prev.revision) {
          const transitions = state.events.filter((ev) => ev.revision > prev.revision && ev.from !== ev.to);
          for (const ev of transitions) {
            lines.push(this.#line(ev.at, who, this.#paint.bold(`── ${ev.from ?? '-'} → ${ev.to}: ${oneLine(ev.message, 120)}`)));
          }
        }
        const fresh = Math.min(state.tool.calls - prev.calls, state.evidence.length);
        if (fresh > 0) for (const e of state.evidence.slice(-fresh)) lines.push(this.#toolLine(who, e, state.evidence));
        if (state.lastAssistantText && state.lastAssistantText !== prev.assistant && state.state === 'RUNNING') {
          lines.push(this.#line(state.updatedAt, who, `» ${oneLine(state.lastAssistantText, 140)}`));
        }
      }
      if (state.attention?.kind === 'possible_loop' && attentionKey !== (prev?.attention ?? null)) {
        lines.push(this.#line(state.attention.at, who, this.#paint.warn(`⚠ possible loop: ${oneLine(state.attention.message, 160)}`)));
      }
      this.#seen.set(id, {
        revision: state.revision,
        calls: state.tool.calls,
        assistant: state.lastAssistantText,
        attention: attentionKey,
      });
    }
    return lines;
  }

  #line(at: string, who: string, text: string): string {
    return `${this.#paint.dim(clock(at))}  ${who}  ${text}`;
  }

  #toolLine(who: string, e: ToolEvidence, evidence: ToolEvidence[]): string {
    const repeats = e.fingerprint ? repeatCount(e, evidence) : 1;
    const mark = e.isError ? this.#paint.err('✗') : '✓';
    const took = e.durationMs === null ? '' : ` ${formatDuration(e.durationMs)}`;
    const again = repeats > 1 ? this.#paint.warn(`  ×${repeats} same result`) : '';
    return this.#line(e.at, who, `${e.toolName.padEnd(6)} ${oneLine(e.target ?? '', 44).padEnd(44)} ${mark}${took}${again}`);
  }
}

/** How many times this exact call (same fingerprint, same run) appeared up to and including it. */
function repeatCount(e: ToolEvidence, evidence: ToolEvidence[]): number {
  const upto = evidence.lastIndexOf(e);
  const window = evidence.slice(Math.max(0, upto - LOOP_WINDOW + 1), upto + 1);
  return window.filter((x) => x.run === e.run && x.fingerprint === e.fingerprint).length;
}

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '--:--:--' : d.toTimeString().slice(0, 8);
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

type Painter = { dim(s: string): string; bold(s: string): string; warn(s: string): string; err(s: string): string };

function makePainter(color: boolean): Painter {
  const wrap = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { dim: wrap('2'), bold: wrap('1'), warn: wrap('33'), err: wrap('31') };
}
