import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getConfig,
  recordRecentWorkspace,
  loadBtwSessionIds,
  recordBtwSessionId,
  loadBtwThread,
  upsertBtwThreadEntry,
  getLinkedDesktopConv,
} from './config.mjs';
import { sendBark } from './notify.mjs';
import { isQuestionToolName, parseAskQuestionPayload, isAcpQuestionEcho } from './question-parser.mjs';
import { translatePrismTool } from './prism-i18n.mjs';

const HOME = os.homedir();
const DEFAULT_AGY_PATHS = [
  process.env.AGY_BIN,
  path.join(HOME, '.local', 'bin', 'agy'),
  '/opt/homebrew/bin/agy',
  '/usr/local/bin/agy',
].filter(Boolean);

export function resolveAgyBin() {
  for (const p of DEFAULT_AGY_PATHS) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return 'agy';
}

function buildChildEnv() {
  const extraPaths = [
    path.join(HOME, '.local', 'bin'),
    path.join(HOME, 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const curPath = process.env.PATH || '';
  const merged = [...new Set([...extraPaths, ...curPath.split(':').filter(Boolean)])].join(':');
  return { ...process.env, HOME, PATH: merged };
}

function safeDecodeUri(str) {
  if (!str) return '';
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function extractTextFromContent(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (content.content) return extractTextFromContent(content.content);
    if (content.type === 'resource' && content.resource?.text) return content.resource.text;
  }
  return '';
}

function isGenericPlaceholderTitle(t = '') {
  const s = String(t || '').trim();
  return !s || s === '新对话' || s === '(未命名会话)' || s.startsWith('新对话 · ');
}

function normalizeStepsList(raw) {
  if (!raw) return [];
  let arr = raw;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title || item.content || item.label || '').trim();
      if (!title) return null;
      const rawSt = String(item.status || 'pending').toLowerCase();
      const status = rawSt === 'completed' || rawSt === 'done'
        ? 'done'
        : (rawSt === 'in_progress' || rawSt === 'running' || rawSt === 'active')
          ? 'in_progress'
          : (rawSt === 'failed' || rawSt === 'error')
            ? 'failed'
            : rawSt === 'skipped'
              ? 'skipped'
              : 'pending';
      return { title, status };
    })
    .filter(Boolean);
}

function extractStepsFromToolArgs(args) {
  if (!args) return [];
  let obj = args;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return []; }
  }
  if (!obj || typeof obj !== 'object') return [];
  return normalizeStepsList(obj.steps || obj.entries || null);
}

function computeSessionModelId(sess) {
  if (!sess) return '';
  const opts = Array.isArray(sess.configOptions) ? sess.configOptions : [];
  const modelVal = opts.find((o) => o.id === 'model')?.currentValue || sess.modelId || '';
  const thoughtVal = opts.find((o) => o.id === 'thought_level')?.currentValue || '';
  if (!modelVal) return '';
  if (thoughtVal && !/orchestrator/i.test(modelVal) && !/-(low|medium|high|xhigh)$/i.test(modelVal)) {
    return `${modelVal}-${thoughtVal}`;
  }
  return modelVal;
}

function hasSessionPendingQuestion(sess) {
  if (!sess || !Array.isArray(sess.items) || sess.items.length === 0) return false;
  for (let i = sess.items.length - 1; i >= 0; i--) {
    const it = sess.items[i];
    if (it.type === 'user') return false;
    if (it.type === 'question') return it.status === 'pending';
  }
  return false;
}

function computeSessionAttentionState(sess) {
  if (!sess) return 'idle';
  if (sess.status === 'awaiting_permission') return 'awaiting_permission';
  if (sess.status === 'running') return 'running';
  if (hasSessionPendingQuestion(sess)) return 'awaiting_confirm';
  return 'idle';
}

export class AcpManager extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.nextId = 1;
    this.pendingRpc = new Map(); // id -> { resolve, reject, timer }
    this.stdoutBuf = '';
    this.ready = false;
    this.initializing = null;
    this.agentInfo = null;
    this.agentCapabilities = null;

    // Active/loaded sessions in memory
    // sessionId -> { id, cwd, title, status, modeId, modelId, configOptions, models, modes, commands, usage, items[], updatedAt, activePromptId }
    this.sessions = new Map();
    // Deduplicate concurrent session/load calls for the same sessionId
    this.loadingSessions = new Map(); // sessionId -> Promise
    // Pending permission requests: reqKey -> { reqKey, rpcId, sessionId, toolCall, options, createdAt }
    this.pendingPermissions = new Map();
    // Active ephemeral /btw side-question runs
    this.btwRuns = new Map(); // btwId -> runState
    this.ephemeralBtwMap = new Map(); // ephemeralSessionId -> btwId

    // Cached usage quota
    this.usageCache = { data: null, fetchedAt: 0 };
    this.usageInflight = null;
    // Cached latest model/thought configOptions & availableModels seen from ACP
    this.knownConfigOptions = null;
    this.knownAvailableModels = null;
  }

  _rememberConfigOptions(configOptions, modelsObj = null) {
    if (Array.isArray(configOptions) && configOptions.length > 0) {
      const hasModel = configOptions.some((o) => o.id === 'model' && Array.isArray(o.options) && o.options.length > 0);
      if (hasModel) {
        this.knownConfigOptions = configOptions;
      }
    }
    if (Array.isArray(modelsObj?.availableModels) && modelsObj.availableModels.length > 0) {
      this.knownAvailableModels = modelsObj.availableModels;
    }
  }

  getKnownConfigOptions() {
    if (Array.isArray(this.knownConfigOptions) && this.knownConfigOptions.length > 0) {
      return this.knownConfigOptions;
    }
    const cfg = getConfig();
    return [
      {
        id: 'model',
        name: 'Model',
        currentValue: cfg.defaultModel || 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
          { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        currentValue: cfg.defaultThoughtLevel || 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ];
  }

  getModelCatalog() {
    const configOptions = this.getKnownConfigOptions();
    const defaultLevels = {
      'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'gemini-4-carbon': ['low', 'medium', 'high'],
      'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
      'gemini-pro-orchestrator-neon': [],
      'gemini-pro-orchestrator': [],
      'gemini-pro-orchestrator-argon': [],
      'claude-opus-5-5': ['low', 'medium', 'high'],
      'claude-sonnet-5-5': ['low', 'medium', 'high'],
    };
    const modelThoughtLevels = { ...defaultLevels };

    if (Array.isArray(this.knownAvailableModels) && this.knownAvailableModels.length > 0) {
      const derived = {};
      const modelOpt = configOptions.find((o) => o.id === 'model');
      for (const opt of modelOpt?.options || []) {
        derived[opt.value] = [];
      }
      const order = ['low', 'medium', 'high', 'xhigh'];
      for (const m of this.knownAvailableModels) {
        const id = String(m.modelId || '');
        const hit = id.match(/^(.+)-(low|medium|high|xhigh)$/);
        if (hit) {
          const [, base, lvl] = hit;
          if (!derived[base]) derived[base] = [];
          if (!derived[base].includes(lvl)) derived[base].push(lvl);
        } else if (!(id in derived)) {
          derived[id] = [];
        }
      }
      for (const [k, arr] of Object.entries(derived)) {
        arr.sort((a, b) => order.indexOf(a) - order.indexOf(b));
        modelThoughtLevels[k] = arr;
      }
    }

    return {
      configOptions,
      modelThoughtLevels,
      availableModels: this.knownAvailableModels || [],
    };
  }

  async ensureStarted() {
    if (this.ready && this.proc && !this.proc.killed) return;
    if (this.initializing) return this.initializing;

    this.initializing = this._startInternal().finally(() => {
      this.initializing = null;
    });
    return this.initializing;
  }

  _cleanupProc(proc, reason = 'exited') {
    if (this.proc !== proc) return;
    this.ready = false;
    this.proc = null;
    for (const [, p] of this.pendingRpc) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(`agy acp ${reason}`));
    }
    this.pendingRpc.clear();
    // Mark running sessions as idle with error notice
    for (const sess of this.sessions.values()) {
      if (sess.status !== 'idle') {
        sess.status = 'idle';
        this._pushItem(sess, {
          id: `sys_${Date.now()}`,
          type: 'system',
          text: `ACP 进程已退出 (${reason})，发送新消息时将自动拉起恢复。`,
          ts: Date.now(),
        });
        this.emit('event', { type: 'session_state', sessionId: sess.id, status: 'idle' });
      }
    }
    this.pendingPermissions.clear();
  }

  shutdown() {
    const proc = this.proc;
    this.ready = false;
    this.proc = null;
    for (const [, p] of this.pendingRpc) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error('ACP 进程正在关闭'));
    }
    this.pendingRpc.clear();
    this.pendingPermissions.clear();
    if (proc && !proc.killed) {
      try { proc.kill('SIGTERM'); } catch {}
    }
  }

  async _startInternal() {
    const agyBin = resolveAgyBin();
    const proc = spawn(agyBin, ['acp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildChildEnv(),
    });
    this.proc = proc;
    this.stdoutBuf = '';
    this.ready = false;

    proc.stdin.on('error', () => {
      // Prevent EPIPE unhandled error crashes if child exits while writing
    });

    proc.on('error', (err) => {
      if (this.proc !== proc) return;
      this.emit('log', { level: 'error', text: `ACP spawn error: ${err?.message || err}` });
      this._cleanupProc(proc, `spawn error: ${err?.message || err}`);
    });

    proc.stdout.on('data', (chunk) => {
      if (this.proc !== proc) return;
      this.stdoutBuf += chunk.toString('utf8');
      const lines = this.stdoutBuf.split('\n');
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        this._handleLine(line);
      }
    });

    proc.stderr.on('data', (chunk) => {
      if (this.proc !== proc) return;
      const text = chunk.toString('utf8').trim();
      if (text) {
        this.emit('log', { level: 'stderr', text: text.slice(0, 500) });
      }
    });

    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return;
      this._cleanupProc(proc, `exited (${code ?? signal})`);
    });

    try {
      const initRes = await this._rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      }, 15000);
      if (this.proc !== proc) {
        throw new Error('ACP 进程在初始化完成前已变更');
      }
      this.agentInfo = initRes.agentInfo || { name: 'Antigravity ACP', version: '' };
      this.agentCapabilities = initRes.agentCapabilities || {};
      this.ready = true;
    } catch (err) {
      if (this.proc === proc) {
        this.ready = false;
        this.proc = null;
      }
      try {
        if (!proc.killed) proc.kill('SIGKILL');
      } catch {}
      throw err;
    }
  }

  _sendRaw(obj) {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) {
      throw new Error('ACP 进程未就绪');
    }
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  }

  _rpc(method, params, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pendingRpc.delete(id);
            reject(new Error(`ACP RPC 超时: ${method}`));
          }, timeoutMs)
        : null;
      this.pendingRpc.set(id, { resolve, reject, timer });
      try {
        this._sendRaw({ id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  _notify(method, params) {
    this._sendRaw({ method, params });
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // 1. Response to our outgoing RPC
    if (msg.id !== undefined && !msg.method) {
      const pending = this.pendingRpc.get(msg.id);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pendingRpc.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Incoming request from ACP server (e.g., session/request_permission)
    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'session/request_permission') {
        this._handlePermissionRequest(msg.id, msg.params || {});
      } else {
        // Unsupported server-to-client request -> return method not found cleanly
        this._sendRaw({
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
      return;
    }

    // 3. Incoming notification
    if (msg.method === 'session/update') {
      this._handleSessionUpdate(msg.params || {});
    }
  }

  _evictIdleSessions(maxSessions = 30) {
    if (this.sessions.size <= maxSessions) return;
    const idleList = [];
    for (const [sid, sess] of this.sessions.entries()) {
      if (sess.status === 'running' || sess.status === 'awaiting_permission') continue;
      const hasPendingPerm = [...this.pendingPermissions.values()].some((p) => p.sessionId === sid);
      if (hasPendingPerm) continue;
      idleList.push({ sid, ts: Date.parse(sess.updatedAt || '') || 0 });
    }
    idleList.sort((a, b) => a.ts - b.ts);
    let toRemove = this.sessions.size - maxSessions;
    for (const item of idleList) {
      if (toRemove <= 0) break;
      this.sessions.delete(item.sid);
      toRemove -= 1;
    }
  }

  _getOrCreateSessionRecord(sessionId, meta = {}) {
    let sess = this.sessions.get(sessionId);
    if (!sess) {
      const initialTitle = meta.title || '新对话';
      sess = {
        id: sessionId,
        cwd: meta.cwd || getConfig().defaultCwd,
        title: initialTitle,
        titleIsProvisional: typeof meta.titleIsProvisional === 'boolean'
          ? meta.titleIsProvisional
          : isGenericPlaceholderTitle(initialTitle),
        status: 'idle',
        modeId: meta.modeId || 'auto',
        autoApprove: meta.autoApprove ?? (getConfig().autoApprovePermissions !== false),
        modelId: meta.modelId || '',
        configOptions: meta.configOptions || [],
        models: meta.models || null,
        modes: meta.modes || null,
        commands: [],
        steps: [],
        usage: { used: 0, size: 1048576 },
        items: [],
        updatedAt: new Date().toISOString(),
        _replaying: false,
        _turnSeq: 0,
      };
      this.sessions.set(sessionId, sess);
      this._evictIdleSessions(30);
    }
    return sess;
  }

  setSessionTitle(sessionId, title) {
    const clean = String(title || '').trim();
    if (!clean) return;
    const sess = this.sessions.get(sessionId);
    if (sess) {
      sess.title = clean;
      sess.titleIsProvisional = false;
      this.emit('event', { type: 'session_meta', sessionId, title: sess.title });
    }
  }

  syncAuthoritativeTitle(sessionId, title) {
    const clean = String(title || '').trim();
    if (!clean || isGenericPlaceholderTitle(clean)) return;
    const sess = this.sessions.get(sessionId);
    if (sess && sess.title !== clean) {
      sess.title = clean;
      sess.titleIsProvisional = false;
      this.emit('event', { type: 'session_meta', sessionId, title: sess.title });
    }
  }

  async _refreshSessionTitleFromList(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess || !this.ready) return;
    try {
      const res = await this._rpc('session/list', {}, 8000);
      const hit = (res?.sessions || []).find((s) => s.sessionId === sessionId);
      const remoteTitle = String(hit?.title || '').trim();
      if (remoteTitle && !isGenericPlaceholderTitle(remoteTitle) && (sess.titleIsProvisional || sess.title !== remoteTitle)) {
        sess.title = remoteTitle;
        sess.titleIsProvisional = false;
        this.emit('event', { type: 'session_meta', sessionId, title: sess.title });
      }
    } catch {}
  }

  _pushItem(sess, item) {
    sess.items.push(item);
    // Keep memory bounded for ultra-long sessions
    if (sess.items.length > 600) {
      sess.items.splice(0, sess.items.length - 600);
    }
    sess.updatedAt = new Date().toISOString();
    return item;
  }

  _handleSessionUpdate(params) {
    const sessionId = params.sessionId;
    const u = params.update;
    if (!sessionId || !u) return;

    // Route ephemeral /btw side-question stream updates separately so they never pollute main sessions
    const btwId = this.ephemeralBtwMap.get(sessionId);
    if (btwId) {
      const run = this.btwRuns.get(btwId);
      if (!run) return;
      const bKind = u.sessionUpdate;
      if (bKind === 'agent_message_chunk') {
        const delta = extractTextFromContent(u.content);
        if (delta) {
          run.text += delta;
          this.emit('event', {
            type: 'btw_chunk',
            btwId,
            targetKind: run.targetKind,
            targetId: run.targetId,
            delta,
          });
        }
      } else if (bKind === 'agent_thought_chunk') {
        const delta = extractTextFromContent(u.content);
        if (delta) {
          run.thought += delta;
          this.emit('event', {
            type: 'btw_thought',
            btwId,
            targetKind: run.targetKind,
            targetId: run.targetId,
            delta,
          });
        }
      }
      return;
    }

    const sess = this._getOrCreateSessionRecord(sessionId);
    const kind = u.sessionUpdate;

    if (kind === 'available_commands_update') {
      sess.commands = Array.isArray(u.availableCommands) ? u.availableCommands : [];
      this.emit('event', { type: 'session_meta', sessionId, commands: sess.commands });
      return;
    }

    if (kind === 'usage_update') {
      sess.usage = { used: u.used ?? 0, size: u.size ?? 1048576 };
      this.emit('event', { type: 'session_usage', sessionId, usage: sess.usage });
      return;
    }

    if (kind === 'session_info_update') {
      const incoming = String(u.title || '').trim();
      if (incoming && !isGenericPlaceholderTitle(incoming)) {
        sess.title = incoming;
        sess.titleIsProvisional = false;
        this.emit('event', { type: 'session_meta', sessionId, title: sess.title });
      }
      return;
    }

    if (kind === 'current_mode_update') {
      if (u.currentModeId) {
        sess.modeId = u.currentModeId;
        this.emit('event', { type: 'session_meta', sessionId, modeId: sess.modeId });
      }
      return;
    }

    if (kind === 'config_option_update') {
      if (Array.isArray(u.configOptions)) {
        sess.configOptions = u.configOptions;
        this._rememberConfigOptions(u.configOptions);
        const modeOpt = u.configOptions.find((o) => o.id === 'mode');
        if (modeOpt?.currentValue) sess.modeId = modeOpt.currentValue;
        this.emit('event', {
          type: 'session_meta',
          sessionId,
          configOptions: sess.configOptions,
          modeId: sess.modeId,
        });
      }
      return;
    }

    if (kind === 'user_message_chunk') {
      const text = extractTextFromContent(u.content);
      if (!text) return;
      const last = sess.items[sess.items.length - 1];
      if (last && last.type === 'user' && last._streaming) {
        last.text += text;
      } else {
        this._pushItem(sess, {
          id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: 'user',
          text,
          ts: sess._replaying ? 0 : Date.now(),
          _streaming: true,
        });
      }
      if (!sess._replaying) {
        this.emit('event', { type: 'chunk', sessionId, itemType: 'user', text });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const text = extractTextFromContent(u.content);
      if (!text) return;
      const last = sess.items[sess.items.length - 1];
      let item;
      if (last && last.type === 'thought' && last._streaming) {
        last.text += text;
        item = last;
      } else {
        this._closeStreamingTail(sess);
        item = this._pushItem(sess, {
          id: `th_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: 'thought',
          text,
          ts: sess._replaying ? 0 : Date.now(),
          _streaming: true,
        });
      }
      if (!sess._replaying) {
        this.emit('event', { type: 'chunk', sessionId, itemId: item.id, itemType: 'thought', delta: text });
      }
      return;
    }

    if (kind === 'agent_message_chunk') {
      const text = extractTextFromContent(u.content);
      if (!text) return;
      const last = sess.items[sess.items.length - 1];
      let item;
      if (last && last.type === 'assistant' && last._streaming) {
        last.text += text;
        item = last;
      } else {
        this._closeStreamingTail(sess);
        item = this._pushItem(sess, {
          id: `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: 'assistant',
          text,
          ts: sess._replaying ? 0 : Date.now(),
          _streaming: true,
        });
      }
      if (!sess._replaying) {
        this.emit('event', { type: 'chunk', sessionId, itemId: item.id, itemType: 'assistant', delta: text });
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this._closeStreamingTail(sess);
      const tcId = u.toolCallId || `tc_${Date.now()}`;

      // First-class handling for ask_question (/grill-me interactive cards)
      const existingQ = sess.items.find((it) => it.type === 'question' && it.toolCallId === tcId);
      const isAskQ = isQuestionToolName(u.name, u.args || u.rawInput) || Boolean(existingQ);
      if (isAskQ) {
        const parsedQs = parseAskQuestionPayload(u.args, u.rawInput);
        if (parsedQs.length > 0 || existingQ) {
          const nextStatus = u.status === 'completed'
            ? 'answered'
            : (u.status === 'failed' || u.status === 'cancelled')
              ? 'canceled'
              : (existingQ?.status === 'answered' ? 'answered' : 'pending');
          let qItem = existingQ;
          if (qItem) {
            if (parsedQs.length > 0) qItem.questions = parsedQs;
            qItem.status = nextStatus;
            qItem.updatedAt = Date.now();
          } else {
            qItem = this._pushItem(sess, {
              id: `q_${tcId}`,
              toolCallId: tcId,
              type: 'question',
              source: 'lan',
              status: nextStatus,
              questions: parsedQs,
              answers: [],
              userAnswer: '',
              ts: sess._replaying ? 0 : Date.now(),
              updatedAt: sess._replaying ? 0 : Date.now(),
            });
          }
          if (!sess._replaying) {
            this.emit('event', { type: 'question', sessionId, item: qItem, attentionState: computeSessionAttentionState(sess) });
          }
          return;
        }
      }

      if (u.name === 'update_steps') {
        const parsedSteps = extractStepsFromToolArgs(u.args || u.rawInput);
        if (parsedSteps.length > 0) {
          sess.steps = parsedSteps;
          if (!sess._replaying) {
            this.emit('event', { type: 'session_meta', sessionId, steps: sess.steps });
          }
        }
      }

      let existing = sess.items.find((it) => it.type === 'tool' && it.toolCallId === tcId);
      const outputText = extractTextFromContent(u.content) || (typeof u.rawOutput === 'string' ? u.rawOutput : u.rawOutput ? JSON.stringify(u.rawOutput, null, 2) : '');
      if (existing) {
        if (u.status) existing.status = u.status;
        if (u.title) existing.title = translatePrismTool(u.title);
        if (u.name) existing.name = u.name;
        if (u.kind) existing.kind = u.kind;
        if (u.args) existing.args = u.args;
        if (u.rawInput) existing.rawInput = u.rawInput;
        if (outputText) existing.output = outputText.slice(0, 12000);
        if (u.locations) existing.locations = u.locations;
        existing.updatedAt = Date.now();
      } else {
        existing = this._pushItem(sess, {
          id: tcId,
          toolCallId: tcId,
          type: 'tool',
          name: u.name || 'tool',
          title: translatePrismTool(u.title || u.name || '执行工具'),
          kind: u.kind || 'other',
          status: u.status || 'in_progress',
          args: u.args || u.rawInput || null,
          output: outputText.slice(0, 12000),
          locations: u.locations || [],
          ts: sess._replaying ? 0 : Date.now(),
          updatedAt: sess._replaying ? 0 : Date.now(),
        });
      }
      if (!sess._replaying) {
        this.emit('event', { type: 'tool', sessionId, item: existing });
      }
      return;
    }

    if (kind === 'plan' && Array.isArray(u.entries)) {
      this._closeStreamingTail(sess);
      const parsedSteps = normalizeStepsList(u.entries);
      if (parsedSteps.length > 0) {
        sess.steps = parsedSteps;
      }
      let existing = sess.items.findLast?.((it) => it.type === 'plan');
      if (existing) {
        existing.entries = u.entries;
        existing.updatedAt = Date.now();
      } else {
        existing = this._pushItem(sess, {
          id: `plan_${Date.now()}`,
          type: 'plan',
          entries: u.entries,
          ts: sess._replaying ? 0 : Date.now(),
          updatedAt: sess._replaying ? 0 : Date.now(),
        });
      }
      if (!sess._replaying) {
        this.emit('event', { type: 'plan', sessionId, item: existing, steps: sess.steps });
      }
    }
  }

  _closeStreamingTail(sess) {
    const last = sess.items[sess.items.length - 1];
    if (last && last._streaming) {
      delete last._streaming;
    }
  }

  _reconcileSessionQuestions(sess) {
    if (!sess || !Array.isArray(sess.items)) return;
    for (let i = 0; i < sess.items.length; i++) {
      const it = sess.items[i];
      if (it.type !== 'question') continue;

      // Mark duplicate plain-text option echo right after the question card
      const next = sess.items[i + 1];
      if (next && next.type === 'assistant' && isAcpQuestionEcho(next.text, it)) {
        next.isQuestionEcho = true;
      }

      // If any subsequent user message already exists after this question, mark it answered
      if (it.status === 'pending') {
        for (let k = i + 1; k < sess.items.length; k++) {
          if (sess.items[k].type === 'user') {
            it.status = 'answered';
            if (!it.userAnswer) it.userAnswer = String(sess.items[k].text || '').trim();
            break;
          }
        }
      }
    }
  }

  _handlePermissionRequest(rpcId, params) {
    const sessionId = params.sessionId;
    const sess = this.sessions.get(sessionId);
    const options = Array.isArray(params.options) ? params.options : [
      { optionId: 'allow', name: '允许', kind: 'allow_once' },
      { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
    ];

    // Ephemeral /btw sessions run in read-only mode: ONLY auto-allow explicitly read-only tools; reject/cancel mutating tools!
    if (this.ephemeralBtwMap.has(sessionId)) {
      const tc = params.toolCall || {};
      const toolName = String(tc.name || tc.title || '').toLowerCase();
      const toolKind = String(tc.kind || '').toLowerCase();
      const isReadOnlyTool = toolKind === 'read'
        || toolKind === 'search'
        || /(?:^|[_:/.-])(read_file|read|view|find|find_by_name|grep|grep_search|list|list_dir|search|glob|ls|cat|head|tail|stat|inspect|outline)(?:$|[_:/.-])/.test(toolName);
      const isMutatingTool = /(write|edit|delete|remove|rm|mv|cp|run_command|command|shell|bash|exec|terminal|patch|create|modify|apply|commit|push)/.test(toolName)
        || toolKind === 'write'
        || toolKind === 'execute';
      if (isReadOnlyTool && !isMutatingTool) {
        const allowOpt = options.find((o) => /allow/i.test(o.kind || o.optionId)) || options[0];
        if (allowOpt) {
          this._sendRaw({ id: rpcId, result: { outcome: { outcome: 'selected', optionId: allowOpt.optionId } } });
          return;
        }
      }
      const rejectOpt = options.find((o) => /reject|deny/i.test(o.kind || o.optionId));
      if (rejectOpt) {
        this._sendRaw({ id: rpcId, result: { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } } });
      } else {
        this._sendRaw({ id: rpcId, result: { outcome: { outcome: 'cancelled' } } });
      }
      return;
    }

    // Check auto-approve policy (default ON unless user switched to manual or plan mode)
    const cfg = getConfig();
    const shouldAutoApprove = (sess ? sess.autoApprove : cfg.autoApprovePermissions !== false) && sess?.modeId !== 'plan';
    if (shouldAutoApprove) {
      const allowOpt = options.find((o) => /allow/i.test(o.kind || o.optionId)) || options[0];
      if (allowOpt) {
        this._sendRaw({ id: rpcId, result: { outcome: { outcome: 'selected', optionId: allowOpt.optionId } } });
        const tcId = params.toolCall?.toolCallId;
        if (sess && tcId) {
          const item = sess.items.find((it) => it.type === 'tool' && it.toolCallId === tcId);
          if (item) {
            item.autoApproved = true;
            this.emit('event', { type: 'tool', sessionId, item });
          }
        }
        return;
      }
    }

    const reqKey = `${sessionId}:${rpcId}:${Date.now()}`;
    const record = {
      reqKey,
      rpcId,
      sessionId,
      toolCall: params.toolCall || {},
      options,
      createdAt: new Date().toISOString(),
    };
    this.pendingPermissions.set(reqKey, record);

    if (sess) {
      sess.status = 'awaiting_permission';
    }

    this.emit('event', { type: 'permission_request', permission: record });

    if (cfg.bark?.enabled && cfg.bark?.notifyOnPermission !== false) {
      const toolTitle = record.toolCall?.title || record.toolCall?.name || '工具调用';
      sendBark({
        title: 'Antigravity 等待审批',
        body: `会话「${sess?.title || sessionId.slice(0, 8)}」请求执行：${toolTitle}`,
        group: 'Antigravity',
        convId: getLinkedDesktopConv(sessionId) || sessionId,
      }).catch(() => {});
    }
  }

  setSessionAutoApprove(sessionId, enabled) {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error('会话未加载');
    sess.autoApprove = Boolean(enabled);
    // If enabling auto-approve while permissions are pending for this session, approve them immediately
    if (sess.autoApprove) {
      for (const [key, perm] of this.pendingPermissions.entries()) {
        if (perm.sessionId === sessionId) {
          const allowOpt = (perm.options || []).find((o) => /allow/i.test(o.kind || o.optionId)) || perm.options?.[0];
          if (allowOpt) {
            try { this.respondPermission(key, allowOpt.optionId); } catch {}
          }
        }
      }
    }
    this.emit('event', { type: 'session_meta', sessionId, autoApprove: sess.autoApprove });
    return { ok: true, autoApprove: sess.autoApprove };
  }

  setGlobalAutoApprove(enabled) {
    const val = Boolean(enabled);
    for (const sess of this.sessions.values()) {
      sess.autoApprove = val;
      if (val) {
        for (const [key, perm] of this.pendingPermissions.entries()) {
          if (perm.sessionId === sess.id) {
            const allowOpt = (perm.options || []).find((o) => /allow/i.test(o.kind || o.optionId)) || perm.options?.[0];
            if (allowOpt) {
              try { this.respondPermission(key, allowOpt.optionId); } catch {}
            }
          }
        }
      }
      this.emit('event', { type: 'session_meta', sessionId: sess.id, autoApprove: val });
    }
    return { ok: true, autoApprove: val };
  }

  respondPermission(reqKey, optionId) {
    const record = this.pendingPermissions.get(reqKey);
    if (!record) {
      throw new Error('审批请求已失效或已被其他设备处理');
    }
    this.pendingPermissions.delete(reqKey);

    if (optionId === '__cancel__') {
      this._sendRaw({ id: record.rpcId, result: { outcome: { outcome: 'cancelled' } } });
    } else {
      this._sendRaw({ id: record.rpcId, result: { outcome: { outcome: 'selected', optionId } } });
    }

    const sess = this.sessions.get(record.sessionId);
    if (sess) {
      const stillWaiting = [...this.pendingPermissions.values()].some((p) => p.sessionId === record.sessionId);
      sess.status = stillWaiting ? 'awaiting_permission' : 'running';
    }

    this.emit('event', {
      type: 'permission_resolved',
      reqKey,
      sessionId: record.sessionId,
      optionId,
    });
    return { ok: true };
  }

  async listSavedSessions() {
    await this.ensureStarted();
    const res = await this._rpc('session/list', {}, 15000);
    const btwIds = loadBtwSessionIds();
    const cliBrainRoot = path.join(HOME, '.gemini', 'antigravity-cli', 'brain');
    const deskBrainRoot = path.join(HOME, '.gemini', 'antigravity', 'brain');

    const resolveLatestActivity = (sessionId, baseIso) => {
      let bestMs = Date.parse(baseIso || '') || 0;
      for (const root of [cliBrainRoot, deskBrainRoot]) {
        const tp = path.join(root, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const mt = fs.statSync(tp).mtimeMs;
          if (mt > bestMs) bestMs = mt;
        } catch {}
      }
      return bestMs ? new Date(bestMs).toISOString() : (baseIso || '');
    };

    const list = (res?.sessions || [])
      .filter((s) => !btwIds.has(s.sessionId) && !this.ephemeralBtwMap.has(s.sessionId))
      .map((s) => {
        const mem = this.sessions.get(s.sessionId);
        const rawUpdated = mem?.updatedAt && Date.parse(mem.updatedAt) > (Date.parse(s.updatedAt || '') || 0)
          ? mem.updatedAt
          : (s.updatedAt || mem?.updatedAt || '');
        const latestIso = resolveLatestActivity(s.sessionId, rawUpdated);
        const remoteTitle = String(s.title || '').trim();
        // If ACP/backend produced a real title while mem still held a provisional placeholder, upgrade mem immediately!
        if (mem && mem.titleIsProvisional && remoteTitle && !isGenericPlaceholderTitle(remoteTitle)) {
          mem.title = remoteTitle;
          mem.titleIsProvisional = false;
        }
        const resolvedTitle = (mem && !mem.titleIsProvisional && !isGenericPlaceholderTitle(mem.title))
          ? mem.title
          : (!isGenericPlaceholderTitle(remoteTitle) ? remoteTitle : (mem?.title || '(未命名会话)'));
        const pendingQ = mem ? hasSessionPendingQuestion(mem) : false;
        const attentionState = mem ? computeSessionAttentionState(mem) : 'idle';
        return {
          sessionId: s.sessionId,
          cwd: safeDecodeUri(s.cwd || ''),
          title: resolvedTitle,
          titleIsProvisional: Boolean(mem?.titleIsProvisional && isGenericPlaceholderTitle(remoteTitle)),
          modelId: mem ? computeSessionModelId(mem) : '',
          updatedAt: latestIso,
          lastActivityAt: latestIso,
          status: mem?.status || 'idle',
          hasPendingQuestion: pendingQ,
          attentionState,
          loaded: Boolean(mem),
        };
      });

    // Include newly created in-memory sessions not yet returned by session/list
    const seen = new Set(list.map((s) => s.sessionId));
    for (const mem of this.sessions.values()) {
      if (btwIds.has(mem.id) || this.ephemeralBtwMap.has(mem.id)) continue;
      if (!seen.has(mem.id)) {
        list.unshift({
          sessionId: mem.id,
          cwd: mem.cwd,
          title: mem.title,
          titleIsProvisional: Boolean(mem.titleIsProvisional),
          modelId: computeSessionModelId(mem),
          updatedAt: mem.updatedAt,
          lastActivityAt: mem.updatedAt,
          status: mem.status,
          hasPendingQuestion: hasSessionPendingQuestion(mem),
          attentionState: computeSessionAttentionState(mem),
          loaded: true,
        });
      }
    }
    return list;
  }

  async createSession({ cwd, title = '', modeId, modelId, thoughtLevel } = {}) {
    await this.ensureStarted();
    const cfg = getConfig();
    const targetCwd = path.resolve(cwd || cfg.defaultCwd || HOME);
    if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
      throw new Error(`目录不存在: ${targetCwd}`);
    }

    const res = await this._rpc('session/new', { cwd: targetCwd, mcpServers: [] }, 25000);
    const sessionId = res.sessionId;
    const cleanTitle = String(title || '').trim();
    const sess = this._getOrCreateSessionRecord(sessionId, {
      cwd: targetCwd,
      title: cleanTitle || '新对话',
      titleIsProvisional: !cleanTitle,
      models: res.models || null,
      modes: res.modes || null,
      configOptions: res.configOptions || [],
      modeId: res.modes?.currentModeId || 'default',
      modelId: res.models?.currentModelId || '',
    });

    this._rememberConfigOptions(res.configOptions || [], res.models || null);
    recordRecentWorkspace(targetCwd);

    // Apply default mode (auto) and preferred model/thought level
    const desiredMode = modeId || cfg.defaultMode || 'auto';
    if (desiredMode && desiredMode !== sess.modeId) {
      await this.setSessionMode(sessionId, desiredMode).catch(() => {});
    }
    const desiredModel = modelId || cfg.defaultModel || '';
    if (desiredModel) {
      const modelOpt = (sess.configOptions || []).find((o) => o.id === 'model');
      if (!modelOpt || modelOpt.currentValue !== desiredModel) {
        await this.setConfigOption(sessionId, 'model', desiredModel).catch(() => {});
      }
    }
    const desiredThought = thoughtLevel || cfg.defaultThoughtLevel || '';
    const activeModelId = (sess.configOptions || []).find((o) => o.id === 'model')?.currentValue || desiredModel;
    const isOrchestrator = /orchestrator/i.test(activeModelId || '');
    if (desiredThought && !isOrchestrator) {
      const thOpt = (sess.configOptions || []).find((o) => o.id === 'thought_level');
      if (thOpt?.options?.some((o) => o.value === desiredThought) && thOpt.currentValue !== desiredThought) {
        await this.setConfigOption(sessionId, 'thought_level', desiredThought).catch(() => {});
      }
    }

    this.emit('event', { type: 'session_created', session: this.serializeSession(sess) });
    return this.serializeSession(sess);
  }

  async loadSession(sessionId, cwdHint) {
    await this.ensureStarted();
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return this.serializeSession(existing);
    }
    if (this.loadingSessions.has(sessionId)) {
      return this.loadingSessions.get(sessionId);
    }

    const loadPromise = (async () => {
      // Find cwd & saved title from session/list
      let targetCwd = cwdHint ? safeDecodeUri(cwdHint) : '';
      let savedTitle = '';
      try {
        const saved = await this.listSavedSessions();
        const hit = saved.find((s) => s.sessionId === sessionId);
        if (!targetCwd) targetCwd = hit?.cwd || '';
        if (hit?.title && !isGenericPlaceholderTitle(hit.title)) savedTitle = hit.title;
      } catch {}
      if (!targetCwd) targetCwd = getConfig().defaultCwd || HOME;
      if (!fs.existsSync(targetCwd)) {
        targetCwd = HOME;
      }

      const sess = this._getOrCreateSessionRecord(sessionId, {
        cwd: targetCwd,
        title: savedTitle || '新对话',
        titleIsProvisional: !savedTitle,
      });
      sess._replaying = true;
      sess.items = [];
      let loadFailed = false;
      try {
        const res = await this._rpc('session/load', {
          sessionId,
          cwd: targetCwd,
          mcpServers: [],
        }, 30000);
        if (res?.models) sess.models = res.models;
        if (res?.modes) {
          sess.modes = res.modes;
          if (res.modes.currentModeId) sess.modeId = res.modes.currentModeId;
        }
        if (res?.configOptions) {
          sess.configOptions = res.configOptions;
          this._rememberConfigOptions(res.configOptions, res?.models || null);
        }
      } catch (err) {
        loadFailed = true;
        if (sess.items.length === 0) {
          this.sessions.delete(sessionId);
        }
        throw err;
      } finally {
        sess._replaying = false;
        if (!loadFailed) {
          this._closeStreamingTail(sess);
          this._reconcileSessionQuestions(sess);
          this._hydrateReplayTimestamps(sess);
        }
      }

      return this.serializeSession(sess);
    })().finally(() => {
      this.loadingSessions.delete(sessionId);
    });

    this.loadingSessions.set(sessionId, loadPromise);
    return loadPromise;
  }

  _hydrateReplayTimestamps(sess) {
    if (!sess || !Array.isArray(sess.items) || sess.items.length === 0) return;
    const candidates = [
      path.join(HOME, '.gemini', 'antigravity-cli', 'brain', sess.id, '.system_generated', 'logs', 'transcript.jsonl'),
      path.join(HOME, '.gemini', 'antigravity', 'brain', sess.id, '.system_generated', 'logs', 'transcript.jsonl'),
    ];
    const tp = candidates.find((p) => fs.existsSync(p));
    if (!tp) return;
    try {
      const st = fs.statSync(tp);
      if (st.size > 8 * 1024 * 1024) return;
      const lines = fs.readFileSync(tp, 'utf8').split('\n');
      const userTimes = [];
      const asstTimes = [];
      const thoughtTimes = [];
      const toolTimes = [];
      let latestMs = 0;

      for (const line of lines) {
        if (!line.trim()) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const ms = Date.parse(obj.created_at || '');
        if (!Number.isFinite(ms) || ms < Date.UTC(2005, 0, 1)) continue;
        if (ms > latestMs) latestMs = ms;
        if (obj.type === 'USER_INPUT' && obj.content) {
          userTimes.push(ms);
        } else if (obj.type === 'PLANNER_RESPONSE') {
          if (obj.thinking) thoughtTimes.push(ms);
          if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
            for (let j = 0; j < obj.tool_calls.length; j++) toolTimes.push(ms);
          }
          const replyText = obj.content || obj.response || '';
          if (typeof replyText === 'string' && replyText.trim()) {
            asstTimes.push(ms);
          }
        }
      }

      let ui = 0;
      let ai = 0;
      let ti = 0;
      let tci = 0;
      let lastKnownTs = 0;
      for (const it of sess.items) {
        if (it.ts && it.ts > Date.UTC(2005, 0, 1)) {
          lastKnownTs = it.ts;
          continue;
        }
        if (it.type === 'user' && ui < userTimes.length) {
          it.ts = userTimes[ui++];
          lastKnownTs = it.ts;
        } else if (it.type === 'assistant' && ai < asstTimes.length) {
          it.ts = asstTimes[ai++];
          lastKnownTs = it.ts;
        } else if (it.type === 'thought' && ti < thoughtTimes.length) {
          it.ts = thoughtTimes[ti++];
          lastKnownTs = it.ts;
        } else if (it.type === 'tool' && tci < toolTimes.length) {
          it.ts = toolTimes[tci++];
          lastKnownTs = it.ts;
        } else if (lastKnownTs) {
          it.ts = lastKnownTs;
        }
      }
      if (latestMs && latestMs > (Date.parse(sess.updatedAt || '') || 0)) {
        sess.updatedAt = new Date(latestMs).toISOString();
      }
    } catch {}
  }

  async setSessionMode(sessionId, modeId) {
    await this.ensureStarted();
    await this._rpc('session/set_mode', { sessionId, modeId }, 10000);
    const sess = this.sessions.get(sessionId);
    if (sess) {
      sess.modeId = modeId;
      this.emit('event', { type: 'session_meta', sessionId, modeId });
    }
    return { ok: true, modeId };
  }

  async setGlobalMode(modeId) {
    const val = String(modeId || 'auto').trim();
    if (!val) return { ok: false };
    const updates = [];
    for (const sess of this.sessions.values()) {
      updates.push(this.setSessionMode(sess.id, val).catch(() => {}));
    }
    await Promise.all(updates);
    return { ok: true, modeId: val };
  }

  async setConfigOption(sessionId, configId, value) {
    await this.ensureStarted();
    const res = await this._rpc('session/set_config_option', { sessionId, configId, value }, 10000);
    const sess = this.sessions.get(sessionId);
    if (sess && Array.isArray(res?.configOptions)) {
      sess.configOptions = res.configOptions;
      this._rememberConfigOptions(res.configOptions);
      this.emit('event', {
        type: 'session_meta',
        sessionId,
        configOptions: sess.configOptions,
        modelId: computeSessionModelId(sess),
      });
    }
    return { ok: true, configOptions: res?.configOptions || sess?.configOptions || [] };
  }

  async sendPrompt(sessionId, { text = '', attachments = [] } = {}) {
    await this.ensureStarted();
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error('会话未加载，请先打开或新建会话');
    if (sess.status === 'running' || sess.status === 'awaiting_permission') {
      throw new Error('当前会话正在执行中，请等待完成或先点击停止');
    }

    const promptBlocks = [];
    const uiAttachments = [];

    for (const att of attachments || []) {
      if (att.kind === 'image' && att.base64 && att.mimeType) {
        promptBlocks.push({
          type: 'image',
          data: att.base64,
          mimeType: att.mimeType,
        });
        uiAttachments.push({ kind: 'image', name: att.name || 'image', mimeType: att.mimeType, previewUrl: att.previewUrl || '' });
      } else if (att.kind === 'file' && att.savedPath) {
        const snippet = att.textPreview ? `\n文件内容片段：\n\`\`\`\n${att.textPreview.slice(0, 6000)}\n\`\`\`` : '';
        promptBlocks.push({
          type: 'text',
          text: `[附加文件: ${att.name}，本机路径: ${att.savedPath}]${snippet}`,
        });
        uiAttachments.push({ kind: 'file', name: att.name, savedPath: att.savedPath });
      }
    }

    if (String(text).trim()) {
      promptBlocks.push({ type: 'text', text: String(text) });
    }

    if (promptBlocks.length === 0) {
      throw new Error('请输入内容或附加图片/文件');
    }

    this._closeStreamingTail(sess);
    // Mark any pending ask_question card at the tail as answered immediately when user replies
    for (let i = sess.items.length - 1; i >= 0; i--) {
      const it = sess.items[i];
      if (it.type === 'user') break;
      if (it.type === 'question' && it.status === 'pending') {
        it.status = 'answered';
        it.userAnswer = String(text || '').trim();
        it.updatedAt = Date.now();
        this.emit('event', { type: 'question', sessionId, item: it });
        break;
      }
    }

    const userItem = this._pushItem(sess, {
      id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      type: 'user',
      text: String(text),
      attachments: uiAttachments,
      ts: Date.now(),
    });

    if ((sess.titleIsProvisional || isGenericPlaceholderTitle(sess.title)) && String(text).trim()) {
      const cleaned = String(text).trim().replace(/^\/[a-z0-9_-]+\s*/i, '').replace(/\s+/g, ' ').slice(0, 40);
      if (cleaned) {
        sess.title = cleaned;
        // Keep provisional = true so backend/Desktop AI-generated summary seamlessly replaces it once ready
        sess.titleIsProvisional = true;
      }
    }

    sess.status = 'running';
    sess._turnSeq = (sess._turnSeq || 0) + 1;
    const myTurnSeq = sess._turnSeq;
    this.emit('event', { type: 'user_message', sessionId, item: userItem, title: sess.title });
    this.emit('event', { type: 'session_state', sessionId, status: 'running', attentionState: 'running' });

    const startedAt = Date.now();
    // Run asynchronously so HTTP POST returns immediately while SSE streams updates
    this._rpc('session/prompt', { sessionId, prompt: promptBlocks }, 0)
      .then((result) => {
        if (sess._turnSeq !== myTurnSeq) return;
        this._closeStreamingTail(sess);
        this._reconcileSessionQuestions(sess);
        sess.status = 'idle';
        sess.updatedAt = new Date().toISOString();
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        const pendingQ = [...sess.items].reverse().find((it) => it.type === 'question' && it.status === 'pending');
        const hiddenEchoIds = sess.items.filter((it) => it.type === 'assistant' && it.isQuestionEcho).map((it) => it.id);
        const nextAttention = computeSessionAttentionState(sess);
        this.emit('event', {
          type: 'turn_done',
          sessionId,
          stopReason: result?.stopReason || 'end_turn',
          usage: result?.usage || null,
          elapsedSec,
          hiddenEchoIds,
          hasPendingQuestion: Boolean(pendingQ),
          attentionState: nextAttention,
        });
        this.emit('event', { type: 'session_state', sessionId, status: 'idle', attentionState: nextAttention, hasPendingQuestion: Boolean(pendingQ) });

        // Poll ACP session/list briefly after turn completes so auto-generated title propagates immediately
        if (sess.titleIsProvisional) {
          setTimeout(() => this._refreshSessionTitleFromList(sessionId), 900);
          setTimeout(() => {
            if (sess.titleIsProvisional) this._refreshSessionTitleFromList(sessionId);
          }, 3500);
        }

        const cfg = getConfig();
        if (cfg.bark?.enabled && cfg.bark?.notifyOnComplete !== false && (elapsedSec >= 3 || pendingQ)) {
          if (pendingQ) {
            const qText = pendingQ.questions?.[0]?.question || '请选择一个方案以继续';
            sendBark({
              title: `等待确认 · ${sess.title || 'Antigravity'}`,
              body: qText.slice(0, 260),
              group: 'Antigravity',
              convId: getLinkedDesktopConv(sessionId) || sessionId,
            }).catch(() => {});
          } else {
            // Collect assistant reply text generated after this user turn
            const userIdx = sess.items.findIndex((it) => it.id === userItem.id);
            const turnAssts = (userIdx >= 0 ? sess.items.slice(userIdx + 1) : sess.items)
              .filter((it) => it.type === 'assistant' && !it.isQuestionEcho && String(it.text || '').trim());
            const rawReply = turnAssts.length
              ? turnAssts.map((it) => String(it.text || '').trim()).join('\n')
              : ([...sess.items].reverse().find((it) => it.type === 'assistant' && !it.isQuestionEcho)?.text || '');
            const summary = rawReply
              .replace(/```[\s\S]*?```/g, '[代码块]')
              .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
              .replace(/[#*`>]+/g, '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 260) || '任务已完成，请打开查看详情。';
            sendBark({
              title: `${sess.title || 'Antigravity'} (${elapsedSec}s)`,
              body: summary,
              group: 'Antigravity',
              convId: getLinkedDesktopConv(sessionId) || sessionId,
            }).catch(() => {});
          }
        }
      })
      .catch((err) => {
        if (sess._turnSeq !== myTurnSeq) return;
        this._closeStreamingTail(sess);
        sess.status = 'idle';
        const errItem = this._pushItem(sess, {
          id: `err_${Date.now()}`,
          type: 'system',
          level: 'error',
          text: `执行中断或出错：${err.message}`,
          ts: Date.now(),
        });
        this.emit('event', { type: 'system_message', sessionId, item: errItem });
        this.emit('event', { type: 'session_state', sessionId, status: 'idle' });
      });

    return { ok: true, sessionId, status: 'running', item: userItem, title: sess.title };
  }

  async waitForSessionIdle(sessionId, timeoutMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const sess = this.sessions.get(sessionId);
      if (!sess || sess.status === 'idle') return true;
      await new Promise((r) => setTimeout(r, 120));
    }
    return false;
  }

  async interruptAndSendPrompt(sessionId, payload = {}) {
    await this.ensureStarted();
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error('会话未加载，请先打开或新建会话');
    if (sess.status === 'running' || sess.status === 'awaiting_permission') {
      await this.cancelSession(sessionId).catch(() => {});
      const becameIdle = await this.waitForSessionIdle(sessionId, 6500);
      if (!becameIdle && sess.status !== 'idle') {
        sess.status = 'idle';
        this.emit('event', { type: 'session_state', sessionId, status: 'idle' });
      }
    }
    return this.sendPrompt(sessionId, payload);
  }

  buildBtwContextFromSession(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return { contextText: '', cwd: getConfig().defaultCwd || HOME, title: '' };
    const recent = (sess.items || [])
      .filter((it) => (it.type === 'user' || it.type === 'assistant') && !it.isQuestionEcho && String(it.text || '').trim())
      .slice(-10)
      .map((it) => {
        const role = it.type === 'user' ? '用户' : 'Antigravity';
        return `### ${role}\n${String(it.text || '').trim().slice(0, 1200)}`;
      })
      .join('\n\n');
    const contextText = [
      `当前会话标题：${sess.title || '未命名会话'}`,
      `工作目录：${sess.cwd}`,
      '',
      '## 最近对话上下文',
      recent || '（暂无历史文本）',
    ].join('\n');
    return { contextText, cwd: sess.cwd, title: sess.title };
  }

  buildHandoffSummaryFromSession(sessionId, { maxMessages = 8, maxChars = 6000 } = {}) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return { summary: '', cwd: '', title: '', messageCount: 0, modelId: '', thoughtLevel: '' };
    const filtered = (sess.items || [])
      .filter((it) => (it.type === 'user' || it.type === 'assistant') && !it.isQuestionEcho && String(it.text || '').trim());
    const recent = filtered
      .slice(-Math.max(2, Number(maxMessages) || 8))
      .map((it) => {
        const role = it.type === 'user' ? '用户' : 'Antigravity';
        const limit = it.type === 'user' ? 700 : 1400;
        return `### ${role}\n${String(it.text || '').trim().slice(0, limit)}`;
      })
      .join('\n\n');
    const opts = Array.isArray(sess.configOptions) ? sess.configOptions : [];
    const modelId = opts.find((o) => o.id === 'model')?.currentValue || sess.modelId || '';
    const thoughtLevel = opts.find((o) => o.id === 'thought_level')?.currentValue || '';
    return {
      summary: recent.slice(0, Math.max(1000, Number(maxChars) || 6000)),
      cwd: sess.cwd || '',
      title: sess.title || '',
      messageCount: filtered.length,
      modelId,
      thoughtLevel,
    };
  }

  getBtwThreadWithLive(targetKind, targetId) {
    const persisted = loadBtwThread(targetKind, targetId);
    const byId = new Map(
      persisted.map((e) => {
        const copy = { ...e };
        if (copy.status === 'running' && !this.btwRuns.has(copy.btwId)) {
          copy.status = 'interrupted';
        }
        return [copy.btwId, copy];
      }),
    );
    for (const run of this.btwRuns.values()) {
      if (run.targetKind !== targetKind || run.targetId !== targetId) continue;
      const prev = byId.get(run.btwId) || {};
      byId.set(run.btwId, {
        ...prev,
        btwId: run.btwId,
        targetKind: run.targetKind,
        targetId: run.targetId,
        question: run.question,
        text: run.text || prev.text || '',
        thought: run.thought || prev.thought || '',
        status: run.status,
        error: run.error || prev.error || '',
        elapsedSec: run.elapsedSec || prev.elapsedSec || 0,
        ts: run.startedAt || prev.ts || Date.now(),
      });
    }
    return [...byId.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
  }

  async runBtwQuestion({ targetKind = 'lan', targetId = '', cwd = '', question = '', contextText = '', modelId = '', thoughtLevel = '' } = {}) {
    await this.ensureStarted();
    const q = String(question || '').trim();
    if (!q) throw new Error('请输入你想旁路提问的问题');

    const cfg = getConfig();
    const targetCwd = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : path.resolve(cfg.defaultCwd || HOME);
    const btwId = `btw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const startedAt = Date.now();

    // Include prior side-question turns for true multi-turn /btw continuity
    const prevSideTurns = loadBtwThread(targetKind, targetId)
      .filter((e) => e.status === 'done' && (e.question || e.text))
      .slice(-6)
      .map((e, idx) => `### 旁路第 ${idx + 1} 轮\n**问**：${String(e.question || '').trim().slice(0, 500)}\n**答**：${String(e.text || '').trim().slice(0, 1000)}`)
      .join('\n\n');

    const run = {
      btwId,
      ephemeralSessionId: '',
      targetKind,
      targetId,
      question: q,
      text: '',
      thought: '',
      status: 'running',
      cancelled: false,
      error: '',
      elapsedSec: 0,
      startedAt,
    };
    this.btwRuns.set(btwId, run);
    upsertBtwThreadEntry(targetKind, targetId, {
      btwId,
      targetKind,
      targetId,
      question: q,
      text: '',
      status: 'running',
      ts: startedAt,
      mergedAt: '',
    });

    this.emit('event', {
      type: 'btw_start',
      btwId,
      targetKind,
      targetId,
      question: q,
      ts: startedAt,
    });

    (async () => {
      let ephemeralId = '';
      try {
        const res = await this._rpc('session/new', { cwd: targetCwd, mcpServers: [] }, 25000);
        ephemeralId = res.sessionId;
        run.ephemeralSessionId = ephemeralId;
        this.ephemeralBtwMap.set(ephemeralId, btwId);
        recordBtwSessionId(ephemeralId);

        if (run.cancelled) {
          throw new Error('旁路提问已取消');
        }

        // Read-only plan mode for safety
        await this._rpc('session/set_mode', { sessionId: ephemeralId, modeId: 'plan' }, 10000).catch(() => {});

        const desiredModel = modelId || cfg.defaultModel || '';
        if (desiredModel) {
          await this._rpc('session/set_config_option', { sessionId: ephemeralId, configId: 'model', value: desiredModel }, 10000).catch(() => {});
        }
        const desiredThought = thoughtLevel || '';
        if (desiredThought && !/orchestrator/i.test(desiredModel)) {
          await this._rpc('session/set_config_option', { sessionId: ephemeralId, configId: 'thought_level', value: desiredThought }, 10000).catch(() => {});
        }

        if (run.cancelled) {
          throw new Error('旁路提问已取消');
        }

        const promptBody = [
          '这是用户的独立旁路提问（Side Question / `/btw`，不会自动写入主会话历史）。',
          '请严格遵守：1) 仅作只读分析与解答，不要修改任何文件、不要执行有副作用的命令；2) 结合下方主会话上下文与已有旁路多轮讨论，直接、清晰、有条理地回答。',
          contextText ? `\n${contextText}\n` : '',
          prevSideTurns ? `\n## 本会话已有旁路讨论记录\n${prevSideTurns}\n` : '',
          `## 用户的最新旁路提问\n${q}`,
        ].filter(Boolean).join('\n');

        await this._rpc('session/prompt', {
          sessionId: ephemeralId,
          prompt: [{ type: 'text', text: promptBody }],
        }, 0);

        run.status = run.cancelled ? 'interrupted' : 'done';
        const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        run.elapsedSec = elapsedSec;
        upsertBtwThreadEntry(targetKind, targetId, {
          btwId,
          targetKind,
          targetId,
          question: q,
          text: run.text,
          status: run.status,
          elapsedSec,
          ts: startedAt,
          completedAt: Date.now(),
        });
        this.emit('event', {
          type: 'btw_done',
          btwId,
          targetKind,
          targetId,
          text: run.text,
          thought: run.thought,
          elapsedSec,
          ts: Date.now(),
        });
      } catch (err) {
        run.status = run.cancelled ? 'interrupted' : 'error';
        run.error = err?.message || '旁路提问失败';
        upsertBtwThreadEntry(targetKind, targetId, {
          btwId,
          targetKind,
          targetId,
          question: q,
          text: run.text,
          status: run.status,
          error: run.error,
          ts: startedAt,
        });
        this.emit('event', {
          type: 'btw_error',
          btwId,
          targetKind,
          targetId,
          error: run.error,
          ts: Date.now(),
        });
      } finally {
        if (ephemeralId) {
          this.ephemeralBtwMap.delete(ephemeralId);
          if (this.ready) {
            await this._rpc('session/close', { sessionId: ephemeralId }, 5000).catch(() => {});
          }
        }
        setTimeout(() => this.btwRuns.delete(btwId), 120000);
      }
    })();

    return { ok: true, btwId, question: q, ts: startedAt };
  }

  async cancelBtw(btwId) {
    const run = this.btwRuns.get(btwId);
    if (!run) return { ok: true };
    run.cancelled = true;
    if (run.ephemeralSessionId && this.ready) {
      try {
        this._notify('session/cancel', { sessionId: run.ephemeralSessionId });
      } catch {}
    }
    return { ok: true };
  }

  async cancelSession(sessionId) {
    await this.ensureStarted();
    // Reject any pending permissions for this session
    for (const [key, perm] of this.pendingPermissions.entries()) {
      if (perm.sessionId === sessionId) {
        try {
          this.respondPermission(key, '__cancel__');
        } catch {}
      }
    }
    this._notify('session/cancel', { sessionId });
    return { ok: true };
  }

  async closeSession(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (sess && this.ready) {
      await this._rpc('session/close', { sessionId }, 5000).catch(() => {});
    }
    this.sessions.delete(sessionId);
    return { ok: true };
  }

  serializeSession(sess) {
    const pendingPermissions = [...this.pendingPermissions.values()].filter((p) => p.sessionId === sess.id);
    const pendingQ = hasSessionPendingQuestion(sess);
    return {
      id: sess.id,
      cwd: sess.cwd,
      title: sess.title,
      titleIsProvisional: Boolean(sess.titleIsProvisional),
      status: sess.status,
      hasPendingQuestion: pendingQ,
      attentionState: computeSessionAttentionState(sess),
      modeId: sess.modeId,
      autoApprove: sess.autoApprove !== false,
      modelId: computeSessionModelId(sess) || sess.modelId,
      configOptions: sess.configOptions,
      models: sess.models,
      modes: sess.modes,
      commands: sess.commands,
      steps: Array.isArray(sess.steps) ? sess.steps : [],
      usage: sess.usage,
      items: sess.items.map(({ _streaming, ...rest }) => rest),
      pendingPermissions,
      updatedAt: sess.updatedAt,
    };
  }

  getAllPendingPermissions() {
    return [...this.pendingPermissions.values()];
  }

  _parseResetTimestamp(raw = '') {
    const s = String(raw || '').trim();
    if (!s) return { resetAt: '', resetAtIso: '', resetRaw: '' };

    let d = null;
    // ISO 8601
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
      const cand = new Date(s);
      if (!Number.isNaN(cand.getTime())) d = cand;
    } else {
      // e.g. "2026-12-13 09:30 CST" or "2026-12-13 09:30"
      const m = s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+([A-Za-z0-9+:-]+))?$/);
      if (m) {
        const [, y, mo, dy, hh, mm, ss = '00', tz = ''] = m;
        const tzUpper = tz.toUpperCase();
        if (tzUpper === 'UTC' || tzUpper === 'GMT' || tzUpper === 'Z') {
          d = new Date(`${y}-${mo}-${dy}T${hh}:${mm}:${ss}Z`);
        } else if (/^[+-]\d{2}:?\d{2}$/.test(tz)) {
          const normTz = tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
          d = new Date(`${y}-${mo}-${dy}T${hh}:${mm}:${ss}${normTz}`);
        } else {
          // Treat local timezone label (including China CST from local agy CLI) as host local time
          d = new Date(Number(y), Number(mo) - 1, Number(dy), Number(hh), Number(mm), Number(ss));
        }
      }
    }

    if (d && !Number.isNaN(d.getTime())) {
      const pad2 = (n) => String(n).padStart(2, '0');
      const resetAt = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      return { resetAt, resetAtIso: d.toISOString(), resetRaw: s };
    }
    return { resetAt: s, resetAtIso: '', resetRaw: s };
  }

  _normalizeQuotaRow(groupRaw, metricRaw, valueRaw, resetRaw) {
    const group = String(groupRaw || '').trim();
    const metric = String(metricRaw || '').trim();
    const val = String(valueRaw || '').trim();
    const isPct = /^\d+%$/.test(val);
    const disabled = !isPct && /^(disabled|unavailable|n\/a|none|off)$/i.test(val);
    const percentNum = isPct ? Number.parseInt(val, 10) : null;
    const { resetAt, resetAtIso } = this._parseResetTimestamp(resetRaw);

    const gLower = group.toLowerCase();
    const mLower = metric.toLowerCase();
    const groupKey = gLower.includes('gemini') ? 'gemini' : (gLower.includes('claude') || gLower.includes('gpt')) ? 'claude' : 'other';
    const windowKey = (mLower.includes('five') || mLower.includes('5h') || mLower.includes('5 hour'))
      ? '5h'
      : (mLower.includes('week') || mLower.includes('7d'))
        ? 'week'
        : 'other';

    return {
      group,
      groupKey,
      metric,
      windowKey,
      percent: isPct ? val : (disabled ? '停用' : val),
      percentNum,
      disabled,
      statusRaw: val,
      resetAt,
      resetAtIso,
    };
  }

  async getQuotaUsage(force = false) {
    if (!force && this.usageCache.data && Date.now() - this.usageCache.fetchedAt < 60 * 1000) {
      return this.usageCache.data;
    }
    if (this.usageInflight) {
      return this.usageInflight;
    }
    const agyBin = resolveAgyBin();
    this.usageInflight = new Promise((resolve) => {
      execFile(agyBin, ['usage'], { env: buildChildEnv(), timeout: 15000 }, (err, stdout, stderr) => {
        const raw = `${stdout || ''}\n${stderr || ''}`
          .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
          .replace(/\r/g, '\n');
        const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
        const rows = [];
        const valRe = /^(?:\d+%|disabled|unavailable|n\/a|none|off)$/i;
        for (const line of lines) {
          const parts = line.includes('\t')
            ? line.split('\t').map((s) => s.trim())
            : null;
          if (parts && parts.length >= 3 && valRe.test(parts[2])) {
            rows.push(this._normalizeQuotaRow(parts[0], parts[1], parts[2], parts[3] || ''));
            continue;
          }
          const m = line.match(/^(.+?)\s{2,}(.+?)\s{2,}(\d+%|disabled|unavailable|n\/a|none|off)(?:\s+(.*))?$/i)
            || line.match(/^(.+?)\s{2,}(.+?)\s+(\d+%|disabled|unavailable|n\/a|none|off)\s*(.*)$/i);
          if (m) {
            rows.push(this._normalizeQuotaRow(m[1], m[2], m[3], m[4] || ''));
          }
        }
        const result = {
          ok: !err || rows.length > 0,
          rows,
          raw: lines.filter((l) => !l.includes('Fetching usage')).join('\n'),
          fetchedAt: new Date().toISOString(),
        };
        if (rows.length > 0) {
          this.usageCache = { data: result, fetchedAt: Date.now() };
        }
        this.usageInflight = null;
        resolve(result);
      });
    });
    return this.usageInflight;
  }
}
