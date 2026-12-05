import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AcpChild } from '../src/lib/acp.ts';
import { buildPiArgv, loadConfig } from '../src/lib/config.ts';
import { cli, makeRepo, NODE, ROOT, tempDir, writeTask, waitForState } from './helpers.ts';
const PEER = path.join(ROOT, 'test/fixtures/fake-acp.mjs');

test('ACP config is opt-in and does not require Pi, a model ID, or an endpoint', () => {
  const h = tempDir();
  try {
    const file = path.join(h.dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ backend: 'acp', acp: { command: [NODE, PEER] } }));
    const loaded = loadConfig(file);
    assert.equal(loaded.detectedPi, null);
    assert.equal(loaded.config.model, 'agent-default');
    assert.equal(loaded.config.acp?.permissionPolicy, 'deny');
    assert.deepEqual(buildPiArgv(loaded.config, { cwd: h.dir, sessionFile: 'unused' }), [NODE, PEER]);
    fs.writeFileSync(file, JSON.stringify({ backend: 'acp', acp: { command: [NODE, PEER], permissionPolicy: 'allow_always' } }));
    assert.throws(() => loadConfig(file), /permissionPolicy/);
  } finally { h.cleanup(); }
});

async function peerTest(scenario: string, fn: (child: AcpChild, events: Record<string, any>[], sessionFile: string) => Promise<void>, policy: 'deny' | 'allow_once' = 'deny', model = 'agent-default') {
  const h = tempDir();
  const events: Record<string, any>[] = [];
  const sessionFile = path.join(h.dir, 'session');
  const child = new AcpChild({ argv: [NODE, PEER, scenario], cwd: h.dir, env: { PATH: process.env.PATH ?? '' }, onEvent: (e) => events.push(e), onExit: () => {} }, { sessionFile, model, permissionPolicy: policy, runTimeoutMs: 2000 });
  child.start();
  try { await fn(child, events, sessionFile); }
  finally { await child.shutdown({ termGraceMs: 200, killGraceMs: 200 }); h.cleanup(); }
}

test('ACP waits for delayed account catalog and selects using config options', async () => {
  await peerTest('catalog', async (child) => {
    const reply = await child.request({ type: 'get_state' });
    assert.equal(reply.success, true, reply.error);
    assert.equal((reply.data?.model as Record<string, unknown>).id, 'test-catalog-model');
  }, 'deny', 'test-catalog-model');
});

async function settled(events: Record<string, any>[]) {
  const until = Date.now() + 3000;
  while (!events.some((e) => e.type === 'agent_settled')) {
    if (Date.now() > until) throw new Error('fixture did not settle');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('ACP streams a final report, records tool evidence and persists session metadata', async () => {
  await peerTest('ok', async (child, events, file) => {
    assert.equal((await child.request({ type: 'get_state' })).success, true);
    assert.equal(JSON.parse(fs.readFileSync(file + '.acp.json', 'utf8')).sessionId, 'test-session');
    assert.equal((fs.statSync(file + '.acp.json').mode & 0o777), 0o600);
    assert.equal((await child.request({ type: 'prompt', message: 'test' })).data?.disposition, 'started');
    await settled(events);
    assert.match(events.find((e) => e.type === 'message_end')?.message.content[0].text, /ACP fixture edit/);
    assert.equal(events.filter((e) => e.type === 'tool_execution_end').length, 1);
    assert.equal(events.find((e) => e.type === 'tool_execution_end')?.isError, false);
    assert.deepEqual((await child.request({ type: 'get_session_stats' })).data, {});
    assert.equal((await child.request({ type: 'prompt', message: 'followup' })).success, true);
  });
});

test('ACP rejects mid-turn steering and cancellation settles the active turn', async () => {
  await peerTest('hang', async (child, events) => {
    await child.request({ type: 'prompt', message: 'test' });
    const steer = await child.request({ type: 'prompt', message: 'override', streamingBehavior: 'steer' });
    assert.equal(steer.success, false);
    assert.match(steer.error!, /does not support mid-run steering/);
    await child.request({ type: 'abort' });
    await settled(events);
    assert.equal(events.find((e) => e.type === 'agent_settled')?.aborted, true);
  });
});

test('ACP usage snapshots preserve totals and never call an agent estimate a bill', async () => {
  await peerTest('usage', async (child, events) => {
    await child.request({ type: 'prompt', message: 'test' });
    await settled(events);
    const usage = (await child.request({ type: 'get_session_stats' })).data?.usage as Record<string, unknown>;
    assert.equal(usage.input, 200);
    assert.equal(usage.inputIncludingCache, 1000);
    assert.equal(usage.cacheRead, 800);
    assert.equal(usage.totalTokens, 1200);
    assert.equal(usage.contextUsed, 400);
    assert.equal(usage.contextWindow, 256000);
    assert.equal(usage.priceEstimateUsd, 0.05);
    assert.equal(usage.costUsd, null);
    assert.equal(events.filter(e => e.type === 'usage_update').length, 2);
  });
});

for (const policy of ['deny', 'allow_once'] as const) {
  test(`ACP permission policy ${policy} never grants allow_always`, async () => {
    await peerTest('permission', async (child, events) => {
      await child.request({ type: 'prompt', message: 'test' });
      await settled(events);
      const answer = events.find((e) => e.type === 'message_end')?.message.content[0].text;
      assert.match(answer, policy === 'deny' ? /cancelled/ : /once/);
      assert.doesNotMatch(answer, /always/);
    }, policy);
  });
}

for (const scenario of ['auth', 'v2']) {
  test(`ACP startup fails clearly on ${scenario}`, async () => {
    await peerTest(scenario, async (child) => {
      const r = await child.request({ type: 'get_state' });
      assert.equal(r.success, false);
      assert.match(r.error!, scenario === 'auth' ? /Authentication required/ : /unsupported ACP protocol/);
    });
  });
}

for (const scenario of ['ok', 'no-load']) {
  test(`ACP recovery ${scenario === 'ok' ? 'loads history' : 'refuses silent history loss'}`, async () => {
    await peerTest(scenario, async (child, _events, sessionFile) => {
      assert.equal((await child.request({ type: 'get_state' })).success, true);
      await child.shutdown({ termGraceMs: 200, killGraceMs: 200 });
      const reopened = new AcpChild({ argv: [NODE, PEER, scenario], cwd: path.dirname(sessionFile), env: { PATH: process.env.PATH ?? '' }, onEvent: () => {}, onExit: () => {} }, { sessionFile, model: 'agent-default', permissionPolicy: 'deny', runTimeoutMs: 2000 });
      reopened.start();
      try {
        const reply = await reopened.request({ type: 'get_state' });
        assert.equal(reply.success, scenario === 'ok');
        if (scenario !== 'ok') assert.match(reply.error!, /refusing to silently lose history/);
      } finally { await reopened.shutdown({ termGraceMs: 200, killGraceMs: 200 }); }
    });
  });
}

test('ACP runs under the real macOS sandbox without disabling isolation', { skip: process.platform !== 'darwin' }, async () => {
  const h = tempDir();
  const stateDir = path.join(h.dir, 'state');
  try {
    const { repo } = makeRepo(h);
    const config = path.join(h.dir, 'acp.json');
    fs.writeFileSync(config, JSON.stringify({ backend: 'acp', acp: { command: [NODE, PEER] } }));
    const spawned = cli(['spawn', '--repo', repo, '--task', writeTask(h), '--config', config], { stateDir });
    assert.equal(spawned.code, 0, spawned.stderr);
    assert.equal(spawned.json?.sandbox?.mode, 'seatbelt');
    const id = String(spawned.json?.workerId);
    await waitForState(stateDir, id, ['REVIEW_REQUIRED']);
    assert.equal(fs.existsSync(path.join(repo, 'acp-result.txt')), false);
    assert.equal(cli(['stop', id], { stateDir }).code, 0);
  } finally { h.cleanup(); }
});

test('ACP CLI lifecycle measures the real diff without editing the source repository', async () => {
  const h = tempDir();
  const stateDir = path.join(h.dir, 'state');
  try {
    const { repo } = makeRepo(h);
    const config = path.join(h.dir, 'acp.json');
    fs.writeFileSync(config, JSON.stringify({ backend: 'acp', acp: { command: [NODE, PEER] }, sandbox: { mode: 'disabled' } }));
    const spawned = cli(['spawn', '--repo', repo, '--task', writeTask(h), '--config', config, '--no-sandbox'], { stateDir });
    assert.equal(spawned.code, 0, spawned.stderr);
    const id = String(spawned.json?.workerId);
    const state = await waitForState(stateDir, id, ['REVIEW_REQUIRED']);
    const review = cli(['review', id], { stateDir });
    assert.equal(review.code, 0, review.stderr);
    assert.ok(review.json?.filesChanged?.includes('acp-result.txt'));
    assert.equal(fs.existsSync(path.join(repo, 'acp-result.txt')), false);
    const status = cli(['status', id], { stateDir });
    assert.equal(status.json?.usage?.input, null);
    assert.equal((state.evidence as Record<string, unknown>[])[0]?.target, 'printf fixture');
    assert.equal(cli(['stop', id], { stateDir }).code, 0);
  } finally { h.cleanup(); }
});

test('ACP daemon persists usage and review reports it without treating cost as billed', async () => {
  const h = tempDir();
  const stateDir = path.join(h.dir, 'state');
  try {
    const { repo } = makeRepo(h);
    const config = path.join(h.dir, 'acp.json');
    fs.writeFileSync(config, JSON.stringify({ backend: 'acp', acp: { command: [NODE, PEER, 'usage'] }, sandbox: { mode: 'disabled' } }));
    const spawned = cli(['spawn', '--repo', repo, '--task', writeTask(h), '--config', config, '--no-sandbox'], { stateDir });
    assert.equal(spawned.code, 0, spawned.stderr);
    const id = String(spawned.json?.workerId);
    const state = await waitForState(stateDir, id, ['REVIEW_REQUIRED']);
    const usage = state.usage as Record<string, unknown>;
    assert.equal(usage.totalTokens, 1200);
    assert.equal(usage.source, 'acp:usage_update');
    assert.equal(usage.contextUsed, 400);
    assert.equal(usage.costUsd, null);
    const review = cli(['review', id], { stateDir });
    assert.equal(review.json?.usage?.totalTokens, 1200);
    assert.equal(review.json?.usage?.priceEstimateUsd, 0.05);
    assert.equal(review.json?.usage?.costUsd, null);
    assert.equal(cli(['stop', id], { stateDir }).code, 0);
  } finally { h.cleanup(); }
});
