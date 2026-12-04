/** ACP usage is a cumulative snapshot, not a per-event increment or a provider invoice. */
import fs from 'node:fs';
import type { Usage, WorkerState } from './types.ts';

const count = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const amount = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

export function acpUsage(update: Record<string, any>, collectedAt = new Date().toISOString()): Usage {
  const meta = update._meta ?? {};
  const prompt = count(meta.promptTokens);
  const cached = count(meta.cachedTokens);
  return {
    // Pi's normalized input excludes separately reported cache reads. Keep the raw
    // inclusive prompt count too; do not guess uncached input if cache data is missing.
    input: prompt !== null && cached !== null && cached <= prompt ? prompt - cached : null,
    inputIncludingCache: prompt,
    output: count(meta.completionTokens),
    cacheRead: cached !== null && (prompt === null || cached <= prompt) ? cached : null,
    cacheWrite: null,
    totalTokens: count(meta.totalTokens),
    contextUsed: count(update.used),
    contextWindow: count(update.size),
    // Vibe derives session cost from configured prices. ACP has no invoice provenance.
    costUsd: null,
    priceEstimateUsd: update.cost?.currency === 'USD' ? amount(update.cost.amount) : null,
    source: 'acp:usage_update',
    collectedAt,
  };
}

/** Read-only compatibility for already-running daemons that predate usage handling.
 * Read at most 1 MiB, never rewrite authoritative state or restart the agent.
 */
export function withAcpLogUsage(state: WorkerState): WorkerState {
  if (state.usage?.source === 'acp:usage_update') return state;
  try {
    if (JSON.parse(fs.readFileSync(state.configPath, 'utf8')).backend !== 'acp') return state;
    const fd = fs.openSync(state.logs.piStdout, 'r');
    let text: string;
    let offset: number;
    try {
      const size = fs.fstatSync(fd).size;
      offset = Math.max(0, size - 1024 * 1024);
      const buf = Buffer.alloc(size - offset);
      const bytes = fs.readSync(fd, buf, 0, buf.length, offset);
      text = buf.subarray(0, bytes).toString('utf8');
    } finally { fs.closeSync(fd); }
    const lines = text.split('\n');
    if (offset > 0) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const frame = JSON.parse(lines[i]);
        if (frame.jsonrpc === '2.0' && frame.method === 'session/update' && frame.params?.update?.sessionUpdate === 'usage_update') {
          return { ...state, usage: { ...acpUsage(frame.params.update), source: 'acp:usage_update:log' } };
        }
      } catch { /* tolerate partial/diagnostic frames; never expose raw content */ }
    }
  } catch { /* logs unavailable: retain existing measurements, never invent zeroes */ }
  return state;
}
