/** ACP v1 stdio backend. The daemon consumes normalized worker events, not ACP frames.
 * Reuses the Pi transport's framing, bounded buffers, logs and process-group shutdown;
 * its Pi request/response handling is not used for this JSON-RPC connection.
 */
import fs from 'node:fs';
import { PiChild, type PiChildOptions, type RpcResponse } from './rpc.ts';
import { atomicWrite, errMessage } from './util.ts';
import { acpUsage } from './acp-usage.ts';
import type { Usage } from './types.ts';

type Obj = Record<string, any>;
type Options = { sessionFile: string; model: string; permissionPolicy: 'deny' | 'allow_once'; runTimeoutMs: number };
type Pending = { resolve: (value: Obj) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> };

export class AcpChild {
  #wire: PiChild;
  #opts: PiChildOptions;
  #settings: Options;
  #pending = new Map<string, Pending>();
  #seq = 0;
  #ready: Promise<void> | null = null;
  #sessionId: string | null = null;
  #active = false;
  #text = '';
  #tools = new Map<string, Obj>();
  #configOptions: Obj[] = [];
  #catalogWaiters = new Set<() => void>();
  #usage: Usage | null = null;

  constructor(opts: PiChildOptions, settings: Options) {
    this.#opts = opts;
    this.#settings = settings;
    this.#wire = new PiChild({ ...opts, onEvent: (event) => this.#receive(event), onExit: (info) => {
      for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(new Error(info.message ?? 'ACP agent exited')); }
      this.#pending.clear();
      opts.onExit(info);
    } });
  }
  get pid() { return this.#wire.pid; }
  get exited() { return this.#wire.exited; }
  get stderrTail() { return this.#wire.stderrTail; }
  start() { this.#wire.start(); }
  shutdown(opts: { termGraceMs?: number; killGraceMs?: number } = {}) { return this.#wire.shutdown(opts); }
  #emit(event: Obj) { this.#opts.onEvent(event); }
  #send(record: Obj) { this.#wire.writeRecord({ jsonrpc: '2.0', ...record }); }

  #call(method: string, params: Obj, timeoutMs = 25_000): Promise<Obj> {
    const id = `acp-${++this.#seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try { this.#send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.#pending.delete(id); reject(error); }
    });
  }

  async #initialize() {
    const init = await this.#call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {}, // No host filesystem, terminal, interactive auth, or MCP delegation.
      clientInfo: { name: 'shrimp-pi', version: '0.1.0' },
    });
    if (init.protocolVersion !== 1) throw new Error(`unsupported ACP protocol version ${init.protocolVersion}`);
    const file = `${this.#settings.sessionFile}.acp.json`;
    const params: Obj = { cwd: this.#opts.cwd, mcpServers: [] };
    let session: Obj;
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof saved.sessionId !== 'string' || saved.cwd !== this.#opts.cwd) throw new Error('invalid ACP session metadata');
      if (init.agentCapabilities?.loadSession !== true) {
        throw new Error('ACP agent cannot load the saved session; refusing to silently lose history. Spawn a new worker.');
      }
      this.#sessionId = saved.sessionId;
      session = await this.#call('session/load', { ...params, sessionId: saved.sessionId });
    } else {
      session = await this.#call('session/new', params);
      if (typeof session.sessionId !== 'string' || !session.sessionId) throw new Error('ACP agent returned no sessionId');
      this.#sessionId = session.sessionId;
      atomicWrite(file, JSON.stringify({ sessionId: this.#sessionId, cwd: this.#opts.cwd }) + '\n');
    }
    this.#configOptions = session.configOptions ?? [];
    if (this.#settings.model !== 'agent-default') {
      const models = session.models?.availableModels;
      const legacyModel = Array.isArray(models) && models.some((m: Obj) => m.modelId === this.#settings.model);
      const offered = () => this.#configOptions.find((o: Obj) => o.id === 'model')?.options?.some((m: Obj) => m.value === this.#settings.model);
      if (!legacyModel && !offered()) {
        // Vibe may return built-ins first, then publish its account catalog asynchronously.
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); this.#catalogWaiters.delete(changed); resolve(); };
          const changed = () => { if (offered()) done(); };
          const timer = setTimeout(done, 10_000);
          this.#catalogWaiters.add(changed);
        });
      }
      if (offered()) {
        await this.#call('session/set_config_option', { sessionId: this.#sessionId, configId: 'model', value: this.#settings.model });
      } else if (legacyModel) {
        await this.#call('session/set_model', { sessionId: this.#sessionId, modelId: this.#settings.model });
      } else {
        throw new Error(`ACP agent did not advertise requested model ${this.#settings.model}; use agent-default or an advertised model ID`);
      }
    }
  }

  async request(command: Obj, _timeoutMs?: number): Promise<RpcResponse> {
    const reply = (success: boolean, data?: Obj, error?: string): RpcResponse => ({ type: 'response', command: String(command.type), success, data, error });
    try {
      this.#ready ??= this.#initialize();
      await this.#ready;
      switch (command.type) {
        case 'get_state': return reply(true, { model: { id: this.#settings.model }, sessionFile: this.#settings.sessionFile });
        case 'get_session_stats': return reply(true, this.#usage ? { usage: this.#usage } : {});
        case 'abort':
          if (this.#active) this.#send({ method: 'session/cancel', params: { sessionId: this.#sessionId } });
          return reply(true);
        case 'prompt':
          if (this.#active) return reply(false, undefined, 'ACP backend does not support mid-run steering; abort, wait for settlement, then steer.');
          this.#active = true;
          this.#text = '';
          this.#tools.clear();
          // Acceptance is immediate; completion is the session/prompt response, not a chunk.
          queueMicrotask(() => { void this.#turn(String(command.message ?? '')); });
          return reply(true, { disposition: 'started' });
        default: return reply(false, undefined, `unsupported ACP worker command ${command.type}`);
      }
    } catch (error) { return reply(false, undefined, errMessage(error)); }
  }

  async #turn(text: string) {
    this.#emit({ type: 'agent_start' });
    let stop = 'end_turn';
    let error: string | undefined;
    try {
      const result = await this.#call('session/prompt', { sessionId: this.#sessionId, prompt: [{ type: 'text', text }] }, this.#settings.runTimeoutMs + 30_000);
      stop = result.stopReason;
      if (!['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(stop)) throw new Error(`unknown ACP stopReason ${stop}`);
    } catch (err) { stop = 'error'; error = errMessage(err); }
    this.#active = false;
    if (this.exited) return;
    this.#emit({ type: 'message_end', message: {
      role: 'assistant', content: [{ type: 'text', text: this.#text }],
      stopReason: stop === 'max_tokens' ? 'length' : stop === 'cancelled' ? 'aborted' : error ? 'error' : 'stop', errorMessage: error,
    } });
    this.#emit({ type: 'agent_end' });
    this.#emit({ type: 'agent_settled', aborted: stop === 'cancelled' });
  }

  #receive(frame: Obj) {
    if (String(frame.type ?? '').startsWith('$')) { this.#emit(frame); return; }
    if (frame.jsonrpc !== '2.0') { this.#emit({ type: '$protocol_error', message: 'non JSON-RPC ACP frame' }); return; }
    if (frame.method) {
      if (frame.id !== undefined) {
        if (frame.method === 'session/request_permission' && frame.params?.sessionId === this.#sessionId) {
          const option = this.#settings.permissionPolicy === 'allow_once'
            ? frame.params?.options?.find((o: Obj) => o.kind === 'allow_once') : null;
          this.#send({ id: frame.id, result: { outcome: option
            ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
          if (!option) this.#emit({ type: '$acp_permission_denied', message: 'Agent permission request denied; no interactive approval is configured.' });
        } else {
          this.#send({ id: frame.id, error: { code: -32601, message: 'Client method not supported' } });
        }
        return;
      }
      if (frame.method !== 'session/update' || frame.params?.sessionId !== this.#sessionId) return;
      const u = frame.params.update;
      if (!u || typeof u !== 'object') return;
      if (u.sessionUpdate === 'usage_update') {
        this.#usage = acpUsage(u);
        this.#emit({ type: 'usage_update', usage: this.#usage });
        return;
      }
      if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) {
        this.#configOptions = u.configOptions;
        for (const notify of this.#catalogWaiters) notify();
        return;
      }
      if (!this.#active) return;
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
        // Bound accumulated output independently of framing limits.
        this.#text = (this.#text + String(u.content.text ?? '')).slice(-2_000_000);
        this.#emit({ type: 'message_start' });
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        if (typeof u.toolCallId !== 'string') return;
        const old = this.#tools.get(u.toolCallId) ?? {};
        // ACP omission/null on updates means "unchanged", not "erase previous input".
        const tool = { ...old, ...Object.fromEntries(Object.entries(u).filter(([, value]) => value != null)) };
        this.#tools.set(u.toolCallId, tool);
        const args = tool.rawInput && typeof tool.rawInput === 'object' ? { ...tool.rawInput } : {};
        if (typeof args.filePath === 'string' && !args.path) args.path = args.filePath;
        const toolName = tool.name ?? (tool.kind === 'execute' ? 'bash' : tool.kind ?? 'acp_tool');
        if (!old.finished) this.#emit({ type: 'tool_execution_start', toolCallId: u.toolCallId, toolName, args });
        if (!old.finished && ['completed', 'failed'].includes(tool.status)) {
          tool.finished = true;
          const text = typeof tool.rawOutput === 'string' ? tool.rawOutput
            : tool.rawOutput != null ? JSON.stringify(tool.rawOutput)
            : (tool.content ?? []).filter((c: Obj) => c.type === 'content' && c.content?.type === 'text').map((c: Obj) => c.content.text).join('\n');
          this.#emit({ type: 'tool_execution_end', toolCallId: u.toolCallId, toolName, isError: tool.status === 'failed', result: { content: [{ type: 'text', text }] } });
        }
      }
      return;
    }
    const pending = this.#pending.get(String(frame.id));
    if (!pending) return;
    this.#pending.delete(String(frame.id));
    clearTimeout(pending.timer);
    if (frame.error) pending.reject(new Error(`ACP error ${frame.error.code}: ${frame.error.message}`));
    else if (frame.result && typeof frame.result === 'object') pending.resolve(frame.result);
    else pending.reject(new Error('malformed ACP response: missing result/error'));
  }
}
