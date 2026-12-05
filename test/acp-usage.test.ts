import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { acpUsage, withAcpLogUsage } from '../src/lib/acp-usage.ts';
import { emptyUsage } from '../src/lib/state.ts';
import type { WorkerState } from '../src/lib/types.ts';
import { tempDir } from './helpers.ts';

test('ACP distinguishes current context, cumulative usage, cache reads and estimated USD', () => {
  const snapshot = { used: 100, size: 256000, _meta: { promptTokens: 1000, cachedTokens: 800, completionTokens: 20, totalTokens: 1020 }, cost: { amount: 0.03, currency: 'USD' } };
  const u = acpUsage(snapshot);
  assert.equal(u.input, 200);
  assert.equal(u.inputIncludingCache, 1000);
  assert.equal(u.cacheRead, 800);
  assert.equal(u.totalTokens, 1020);
  assert.equal(u.contextUsed, 100);
  assert.equal(u.contextWindow, 256000);
  assert.equal(u.priceEstimateUsd, 0.03);
  assert.equal(u.costUsd, null);
  assert.equal(acpUsage(snapshot).totalTokens, 1020);
});

test('unknown, invalid and foreign-currency values are not invented or converted', () => {
  const unknown = acpUsage({ used: 10, size: 20 });
  assert.equal(unknown.totalTokens, null);
  assert.equal(unknown.input, null);
  assert.equal(unknown.priceEstimateUsd, null);
  const invalid = acpUsage({ used: -1, size: Infinity, _meta: { promptTokens: 10, cachedTokens: 20, completionTokens: NaN, totalTokens: '100' }, cost: { amount: 20, currency: 'EUR' } });
  assert.equal(invalid.contextUsed, null);
  assert.equal(invalid.contextWindow, null);
  assert.equal(invalid.input, null);
  assert.equal(invalid.cacheRead, null);
  assert.equal(invalid.output, null);
  assert.equal(invalid.totalTokens, null);
  assert.equal(invalid.priceEstimateUsd, null);
  assert.equal(acpUsage({ cost: { amount: 0, currency: 'USD' } }).priceEstimateUsd, 0);
});

test('old daemon usage can be projected from logs without mutating state or summing snapshots', () => {
  const h = tempDir();
  try {
    const configPath = path.join(h.dir, 'config.json');
    const log = path.join(h.dir, 'stdout.jsonl');
    fs.writeFileSync(configPath, JSON.stringify({ backend: 'acp' }));
    const frame = { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 40, size: 100, _meta: { totalTokens: 500 } } } };
    fs.writeFileSync(log, JSON.stringify(frame) + '\n' + JSON.stringify(frame) + '\n{"partial":');
    const state = { configPath, logs: { piStdout: log }, usage: emptyUsage() } as WorkerState;
    const projected = withAcpLogUsage(state);
    assert.equal(projected.usage.totalTokens, 500);
    assert.equal(projected.usage.contextUsed, 40);
    assert.equal(projected.usage.source, 'acp:usage_update:log');
    assert.equal(state.usage.totalTokens, null);
    fs.writeFileSync(configPath, '{}');
    assert.equal(withAcpLogUsage(state), state, 'Pi logs are never interpreted as ACP');
  } finally { h.cleanup(); }
});

test('bounded log-tail replay skips a cut frame and accepts a recent complete snapshot', () => {
  const h = tempDir();
  try {
    const configPath = path.join(h.dir, 'config.json');
    const log = path.join(h.dir, 'stdout.jsonl');
    fs.writeFileSync(configPath, '{"backend":"acp"}');
    fs.writeFileSync(log, 'x'.repeat(2 * 1024 * 1024) + '\n' + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 30, size: 40 } } }) + '\n');
    const state = { configPath, logs: { piStdout: log }, usage: emptyUsage() } as WorkerState;
    assert.equal(withAcpLogUsage(state).usage.contextUsed, 30);
    fs.unlinkSync(log);
    assert.equal(withAcpLogUsage(state), state);
  } finally { h.cleanup(); }
});
