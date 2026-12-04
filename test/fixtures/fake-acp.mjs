// ACP v1 peer: no model calls or external network. Also exercises server-to-client requests.
import readline from 'node:readline';
import fs from 'node:fs';
const scenario = process.argv[2] ?? 'ok';
const send = (v) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
let promptId;
const update = (u) => send({ method: 'session/update', params: { sessionId: 'test-session', update: u } });
function finish() {
  if (scenario === 'usage') {
    const usage = { sessionUpdate: 'usage_update', used: 400, size: 256000, cost: { amount: 0.05, currency: 'USD' }, _meta: { promptTokens: 1000, completionTokens: 200, cachedTokens: 800, totalTokens: 1200 } };
    update(usage);
    update(usage); // Same cumulative snapshot MUST NOT be added twice.
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished.\n```json\n' } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ status: 'review', workCompleted: 'ACP fixture edit', tests: [], decisions: [], outstandingProblems: [], questions: [] }) + '\n```' } });
  send({ id: promptId, result: { stopReason: 'end_turn' } });
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    if (Object.keys(f.params.clientCapabilities).length) throw new Error('unexpected capabilities');
    send({ id: f.id, result: { protocolVersion: scenario === 'v2' ? 2 : 1, agentCapabilities: { loadSession: scenario !== 'no-load' } } });
  } else if (f.method === 'session/new' || f.method === 'session/load') {
    if (scenario === 'auth') send({ id: f.id, error: { code: -32000, message: 'Authentication required' } });
    else {
      send({ id: f.id, result: { sessionId: 'test-session' } });
      if (scenario === 'catalog') setTimeout(() => update({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', options: [{ value: 'test-catalog-model', name: 'Test' }] }] }), 30);
    }
  } else if (f.method === 'session/set_config_option') {
    if (f.params.configId !== 'model' || f.params.value !== 'test-catalog-model') throw new Error('wrong model selection');
    send({ id: f.id, result: {} });
  } else if (f.method === 'session/prompt') {
    promptId = f.id;
    if (scenario === 'hang') continue;
    if (scenario === 'permission') {
      send({ id: 'permission-1', method: 'session/request_permission', params: { sessionId: 'test-session', toolCall: { toolCallId: 't1' }, options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'allow_always', optionId: 'always' }] } });
      continue;
    }
    // Edits happen only in the sandbox workspace, and are measured by the real review command.
    fs.writeFileSync('acp-result.txt', 'fixture result\n');
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', status: 'in_progress', rawInput: { command: 'printf fixture' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', name: null, rawInput: null, status: 'completed', rawOutput: 'fixture' });
    finish();
  } else if (f.method === 'session/cancel') {
    send({ id: promptId, result: { stopReason: 'cancelled' } });
  } else if (f.id === 'permission-1') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(f.result) } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (f.id !== undefined) {
    send({ id: f.id, error: { code: -32601, message: 'unsupported fixture method' } });
  }
}
