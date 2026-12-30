import { renderMarkdown, escapeHtml } from './markdown.js';
import { ico } from './icons.js';
import { renderQrSvg } from './qr-svg.js';
import { sfx } from './sfx.js';
import {
  SpireUIStack,
  initPokespireUI,
  syncSlidingTabs,
  triggerStagePush,
} from './pokespire-ui.js';
import {
  initLocalLinkRuntime,
  onNetworkContextChange,
  refreshNetworkContext,
  renderNetworkSettingsSectionHtml,
  bindNetworkSettingsSection,
  syncSidebarNetworkBadge,
  createImageLightboxController,
} from './local-link-runtime.js';

const $ = (id) => document.getElementById(id);

const APP_VERSION = '2.15.2';
let activeNavSeq = 0;
let desktopListSeq = 0;
let modalRenderSeq = 0;
let unsubNetCtx = null;
const runningStartedAt = new Map();
const clientDiag = {
  sseReconnects: 0,
  lastEventId: 0,
  errors: [],
  startedAt: Date.now(),
};

const MIC_SVG = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>';

function pruneCollection(col, max = 200) {
  if (!col || col.size <= max) return;
  const excess = col.size - max;
  let removed = 0;
  for (const key of col.keys()) {
    col.delete(key);
    if (++removed >= excess) break;
  }
}

function sanitizeDiagText(raw = '') {
  return String(raw || '')
    .replace(/\/Users\/[^/\s"'`]+/g, '/Users/***')
    .replace(/\/home\/[^/\s"'`]+/g, '/home/***')
    .replace(/(token|key|secret|password|pin|authorization)\s*[:=]\s*[^\s,;}"']+/gi, '$1=***')
    .slice(0, 320);
}

function recordClientError(msg) {
  const clean = sanitizeDiagText(msg);
  if (!clean) return;
  clientDiag.errors.push({ ts: new Date().toISOString(), msg: clean });
  if (clientDiag.errors.length > 10) {
    clientDiag.errors.splice(0, clientDiag.errors.length - 10);
  }
}

window.addEventListener('error', (e) => {
  recordClientError(e?.message || e?.error?.message || 'Unknown window error');
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e?.reason;
  recordClientError(r?.message || String(r || 'Unhandled promise rejection'));
});

function formatElapsedDuration(ms = 0) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function markSessionRunning(sessionId, fallbackTs = 0) {
  if (!sessionId) return;
  if (!runningStartedAt.has(sessionId)) {
    const base = Number.isFinite(fallbackTs) && fallbackTs > 0 && fallbackTs <= Date.now() ? fallbackTs : Date.now();
    runningStartedAt.set(sessionId, base);
    pruneCollection(runningStartedAt, 200);
  }
}

function clearSessionRunning(sessionId) {
  if (!sessionId) return;
  runningStartedAt.delete(sessionId);
}

const PALETTES = [
  { id: 'obsidian', name: '经典黑曜石', brightness: 'dark', themeColor: '#090d14', swatches: ['#090d14', '#60a5fa', '#818cf8'] },
  { id: 'midnight', name: '午夜玻璃', brightness: 'dark', themeColor: '#0a101d', swatches: ['#0a101d', '#62b6ff', '#c084fc'] },
  { id: 'gilded', name: '鎏金黄铜', brightness: 'dark', themeColor: '#120f0d', swatches: ['#120f0d', '#e4ba6a', '#b85d4c'] },
  { id: 'sky', name: '澄空浅蓝', brightness: 'light', themeColor: '#f7faff', swatches: ['#f7faff', '#6fb3de', '#d8a4b9'] },
  { id: 'cream', name: '暖瓷奶油', brightness: 'light', themeColor: '#fdfaf3', swatches: ['#fdfaf3', '#d89668', '#d99aa8'] },
];

const DEFAULT_MODEL_THOUGHT_LEVELS = {
  'gemini-helium': ['none', 'low', 'medium', 'high', 'xhigh'],
  'gemini-4-helium': ['none', 'low', 'medium', 'high', 'xhigh'],
  'gemini-4-neon': ['none', 'low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['none', 'low', 'medium', 'high', 'xhigh'],
  'gemini-4-hydrogen': ['none', 'low', 'medium', 'high', 'xhigh'],
  'gemini-pro-orchestrator-neon': [],
  'gemini-pro-orchestrator': [],
  'gemini-pro-orchestrator-argon': [],
  'claude-opus-5-5': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-5-5': ['low', 'medium', 'high', 'max'],
  'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'],
};

function parseCompositeModelId(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return { modelId: '', thoughtLevel: '' };
  if (/^gemini-pro-orchestrator/.test(s)) return { modelId: s, thoughtLevel: '' };
  const m = s.match(/^(.+)-(none|minimal|low|medium|high|xhigh|max)$/);
  if (m) return { modelId: m[1], thoughtLevel: m[2] };
  return { modelId: s, thoughtLevel: '' };
}

const THOUGHT_LABELS = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};

const ALL_THOUGHT_OPTIONS = [
  { value: 'none', name: 'None' },
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra' },
  { value: 'max', name: 'Max' },
];

const KNOWN_MODEL_DISPLAY = {
  'gemini-helium': 'Gemini Helium',
  'gemini-4-helium': 'Gemini Helium',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
  'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-4-6': 'Claude Opus 4.6',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
};

function formatModelDisplay(raw = '', { compact = false } = {}) {
  const str = String(raw || '').trim();
  if (!str || str === '本地引擎' || str === '桌面会话') return '';
  const { modelId, thoughtLevel } = parseCompositeModelId(str);
  const modelOpt = (state?.knownConfigOptions || []).find((o) => o.id === 'model');
  const fromCatalog = modelOpt?.options?.find((o) => o.value === modelId || o.value === str)?.name || '';
  let baseName = fromCatalog || KNOWN_MODEL_DISPLAY[modelId] || KNOWN_MODEL_DISPLAY[str] || '';
  if (!baseName) {
    // Gracefully humanize raw model slugs like "gemini-3-5-pro" or "claude-3-7-sonnet"
    baseName = (modelId || str)
      .replace(/^models\//i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
  if (compact) {
    baseName = baseName
      .replace(/^Gemini\s+/i, 'G')
      .replace(/^Claude\s+/i, 'C')
      .replace(/^Orchestrator\s*\(([^)]+)\)/i, 'Orch·$1');
  }
  const thLabel = thoughtLevel ? (THOUGHT_LABELS[thoughtLevel] || thoughtLevel) : '';
  return thLabel ? `${baseName} · ${thLabel}` : baseName;
}

const RECENT_DONE_WINDOW_MS = 30 * 60 * 1000;
const READ_TS_STORAGE_KEY = 'agylan_conv_read_ts_v1';
const FINISHED_TS_STORAGE_KEY = 'agylan_conv_finished_ts_v1';
const CLEARED_DONE_AT_KEY = 'agylan_cleared_done_at_v1';

const ATTENTION_META = {
  awaiting_permission: { label: '待审批', dotCls: 'awaiting_permission', priority: 0 },
  awaiting_confirm: { label: '待确认', dotCls: 'awaiting_confirm', priority: 1 },
  running: { label: '运行中', dotCls: 'running', priority: 2 },
  recent_done: { label: '刚完成', dotCls: 'recent_done', priority: 3 },
  idle: { label: '就绪', dotCls: '', priority: 4 },
};

function loadTsMapFromStorage(key) {
  try {
    const obj = JSON.parse(localStorage.getItem(key) || '{}');
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch {}
  return {};
}

function saveTsMapToStorage(key, mapObj, maxEntries = 360) {
  try {
    const entries = Object.entries(mapObj || {}).filter(([, v]) => Number.isFinite(v) && v > 0);
    if (entries.length > maxEntries) {
      entries.sort((a, b) => b[1] - a[1]);
      entries.length = maxEntries;
    }
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

function loadClearedDoneAt() {
  try {
    const n = Number(localStorage.getItem(CLEARED_DONE_AT_KEY) || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

function parseTimestampMs(val) {
  if (!val) return 0;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : 0;
  const ms = Date.parse(val);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function getConvActivityMs(c) {
  if (!c) return 0;
  const direct = Number(c.lastActivityMs || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  return parseTimestampMs(c.lastActivityAt || c.updatedAt || c.createdAt);
}

function getConvFinishedMs(c) {
  if (!c) return 0;
  const candidates = [
    parseTimestampMs(c.lastFinishedAt),
    parseTimestampMs(c.completedAt),
    Number(state?.convFinishedTs?.[c.id] || 0),
    c.linkedLanSessionId ? Number(state?.convFinishedTs?.[c.linkedLanSessionId] || 0) : 0,
  ];
  let best = 0;
  for (const ts of candidates) {
    if (ts > best) best = ts;
  }
  return best;
}

function isConvRecentlyFinishedUnread(c, now = Date.now()) {
  if (!c || c.archived) return false;
  if (getConvAttention(c) !== 'idle') return false;
  if (isCurrentConv(c)) return false;
  const finMs = getConvFinishedMs(c);
  if (!finMs) return false;
  if (now - finMs > RECENT_DONE_WINDOW_MS || finMs > now + 120_000) return false;
  const readMs = Math.max(
    Number(state?.convReadTs?.[c.id] || 0),
    c.linkedLanSessionId ? Number(state?.convReadTs?.[c.linkedLanSessionId] || 0) : 0,
    Number(state?.clearedDoneAt || 0),
  );
  return finMs > readMs;
}

function getConvEffectiveTier(c, now = Date.now()) {
  const att = getConvAttention(c);
  if (att === 'awaiting_permission') return 0;
  if (att === 'awaiting_confirm') return 1;
  if (att === 'running') return 2;
  if (isConvRecentlyFinishedUnread(c, now)) return 3;
  return 4;
}

function recordSessionFinished(convId, tsMs = Date.now()) {
  if (!convId) return;
  const ts = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : Date.now();
  const prev = Number(state.convFinishedTs[convId] || 0);
  if (ts > prev) {
    state.convFinishedTs[convId] = ts;
    saveTsMapToStorage(FINISHED_TS_STORAGE_KEY, state.convFinishedTs, 300);
  }
}

function getKnownFinishedMsForId(id) {
  if (!id) return 0;
  let best = Number(state?.convFinishedTs?.[id] || 0);
  const checkObj = (obj) => {
    if (!obj) return;
    const t = Math.max(parseTimestampMs(obj.lastFinishedAt), parseTimestampMs(obj.completedAt));
    if (t > best) best = t;
  };
  for (const c of state?.desktopSessions || []) {
    if (c.id === id || c.linkedLanSessionId === id) checkObj(c);
  }
  for (const s of state?.lanSessions || []) {
    if (s.sessionId === id || s.id === id) checkObj(s);
  }
  if (state?.activeDesktop?.id === id) checkObj(state.activeDesktop);
  if (state?.activeSession?.id === id) checkObj(state.activeSession);
  if (state?.linkedSession?.id === id) checkObj(state.linkedSession);
  return best;
}

function markConvRead(convId, linkedId = '') {
  const now = Date.now();
  let changed = false;
  for (const id of [convId, linkedId]) {
    if (!id) continue;
    const fin = getKnownFinishedMsForId(id);
    const nextRead = Math.max(now, fin + 1);
    if ((state.convReadTs[id] || 0) < nextRead) {
      state.convReadTs[id] = nextRead;
      changed = true;
    }
  }
  if (changed) {
    saveTsMapToStorage(READ_TS_STORAGE_KEY, state.convReadTs, 400);
  }
}

function markActiveConvReadIfFocused() {
  if (!state.authenticated || document.visibilityState !== 'visible') return;
  let primaryId = '';
  let linkedId = '';
  let isIdle = false;
  if (state.activeKind === 'desktop' && state.activeDesktop) {
    primaryId = state.activeDesktop.id;
    linkedId = state.linkedSession?.id || state.activeDesktop.linkedLanSessionId || '';
    const lsAtt = state.linkedSession ? getConvAttention(state.linkedSession) : 'idle';
    const dAtt = getConvAttention(state.activeDesktop);
    isIdle = lsAtt === 'idle' && dAtt === 'idle';
  } else if (state.activeKind === 'lan' && state.activeSession) {
    primaryId = state.activeSession.id;
    isIdle = getConvAttention(state.activeSession) === 'idle';
  }
  if (!primaryId || !isIdle) return;
  const fin = Math.max(getKnownFinishedMsForId(primaryId), linkedId ? getKnownFinishedMsForId(linkedId) : 0);
  const prevRead = Math.max(
    Number(state.convReadTs[primaryId] || 0),
    linkedId ? Number(state.convReadTs[linkedId] || 0) : 0,
  );
  if (fin > 0 && fin >= prevRead) {
    markConvRead(primaryId, linkedId);
    renderActiveTasksPill();
    renderSidebar();
  }
}

function clearAllRecentDone() {
  const now = Date.now();
  const all = buildUnifiedConversations();
  let maxFinMs = now;
  for (const c of all) {
    const finMs = getConvFinishedMs(c);
    if (finMs > 0) {
      if (finMs > maxFinMs) maxFinMs = finMs;
      const nextRead = Math.max(now, finMs + 1);
      state.convReadTs[c.id] = nextRead;
      if (c.linkedLanSessionId) state.convReadTs[c.linkedLanSessionId] = nextRead;
    }
  }
  const watermark = Math.max(now, maxFinMs + 1);
  state.clearedDoneAt = watermark;
  try { localStorage.setItem(CLEARED_DONE_AT_KEY, String(watermark)); } catch {}
  saveTsMapToStorage(READ_TS_STORAGE_KEY, state.convReadTs, 400);
  renderActiveTasksPill();
  renderSidebar();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    markActiveConvReadIfFocused();
  }
});
window.addEventListener('focus', () => {
  markActiveConvReadIfFocused();
});
// Lightweight 60s expiry sweep when visible so 30-min recent_done badges expire naturally without SSE traffic
setInterval(() => {
  if (!state.authenticated || document.visibilityState !== 'visible') return;
  const hasAnyFinished = Object.keys(state.convFinishedTs || {}).length > 0
    || (state.desktopSessions || []).some((c) => c.lastFinishedAt || c.completedAt)
    || (state.lanSessions || []).some((s) => s.lastFinishedAt || s.completedAt);
  if (hasAnyFinished) {
    renderActiveTasksPill();
    renderSidebar();
  }
}, 60 * 1000);

function syncRunningTransitions(conversations = []) {
  const now = Date.now();
  const nextRunning = new Set();
  const convMap = new Map();
  for (const c of conversations) {
    if (!c || !c.id) continue;
    convMap.set(c.id, c);
    const att = getConvAttention(c);
    if (att === 'running' || att === 'awaiting_permission') {
      nextRunning.add(c.id);
    }
  }
  // Detect any previously running conversation that settled into idle
  for (const prevId of state.prevRunningIds) {
    if (!nextRunning.has(prevId)) {
      const c = convMap.get(prevId);
      if (c && getConvAttention(c) === 'idle') {
        const finTs = Math.max(parseTimestampMs(c.lastFinishedAt || c.completedAt), now);
        recordSessionFinished(c.id, finTs);
        if (isCurrentConv(c) && document.visibilityState === 'visible' && document.hasFocus()) {
          markConvRead(c.id, c.linkedLanSessionId || '');
        }
      }
    }
  }
  state.prevRunningIds = nextRunning;
}

function hasUnsentDraftForConv(c) {
  if (!c || !c.id || isCurrentConv(c)) return false;
  try {
    const key = c._kind === 'lan' ? `agylan_draft_l_${c.id}` : `agylan_draft_d_${c.id}`;
    return Boolean((localStorage.getItem(key) || '').trim());
  } catch { return false; }
}

function getConvAttention(c) {
  if (!c) return 'idle';
  if (c.attentionState && ATTENTION_META[c.attentionState]) return c.attentionState;
  if (c.status === 'awaiting_permission') return 'awaiting_permission';
  if (c.isActive || c.status === 'running') return 'running';
  if (c.hasPendingQuestion) return 'awaiting_confirm';
  return 'idle';
}

function isCurrentConv(c) {
  if (!c) return false;
  if (c._kind === 'lan') return state.activeKind === 'lan' && state.activeSession?.id === c.id;
  return state.activeKind === 'desktop' && state.activeDesktop?.id === c.id;
}

function resolveInitialPalette() {
  const saved = localStorage.getItem('agylan_palette');
  if (saved && PALETTES.some((p) => p.id === saved)) return saved;
  const legacy = localStorage.getItem('agylan_theme');
  if (legacy === 'light') return 'sky';
  return 'obsidian';
}

const BUILTIN_SLASH_COMMANDS = [
  { cmd: '/btw', title: '/btw', desc: '旁白快速追问：带当前上下文独立作答，运行中也能随时发问，不污染主对话历史' },
  { cmd: '/grill-me', title: '/grill-me', desc: '深度方案拷问：逐题访谈对齐每个设计决策，明确边界后再动手' },
  { cmd: '/swarm', title: '/swarm', desc: '多智能体蜂巢协作：召唤多角色并行分工与共享留言板协同交付' },
  { cmd: '/compact', title: '/compact', desc: '压缩当前上下文：提炼会话摘要释放上下文窗口，适合长对话续聊' },
  { cmd: '/plan', title: '/plan', desc: '分步规划模式：先输出结构化实施计划与验证步骤，确认后再执行' },
  { cmd: '/boost', title: '/boost', desc: '深度攻坚模式：面向复杂研发与调研，启用多视角深思与严格校验' },
  { cmd: '/teamwork', title: '/teamwork', desc: '团队协同编排：为跨模块大型项目组织多智能体分工推进' },
  { cmd: '/learn', title: '/learn', desc: '沉淀经验规则：将本次纠偏或复杂配置总结为长期复用规则' },
  { cmd: '/schedule', title: '/schedule', desc: '定时与巡检：创建一次性提醒或周期性自动巡查任务' },
  { cmd: '/browser', title: '/browser', desc: '网页交互操作：调用浏览器执行网页访问、表单填写或页面实测' },
];

const QUICK_COMMANDS = [
  { cmd: '/grill-me', desc: '逐题拷问对齐设计方案', autoSendOnSecondTap: false },
  { cmd: '/swarm', desc: '多智能体并行协同开发', autoSendOnSecondTap: false },
  { cmd: '/compact', desc: '压缩会话上下文释放空间', autoSendOnSecondTap: true },
];

const SORT_LABELS = {
  active_pinned_updated: '智能活跃（推荐）',
  pinned_updated: '置顶 + 最近活动',
  updated: '纯最近活动',
};

function resolveInitialSortMode() {
  const saved = localStorage.getItem('agylan_sort');
  if (saved === 'updated' || saved === 'pinned_updated' || saved === 'active_pinned_updated') {
    return saved;
  }
  return 'active_pinned_updated';
}

function clampFontScale(val) {
  const n = Math.round(Number(val) || 100);
  return Math.min(130, Math.max(85, Math.round(n / 5) * 5));
}

function loadSetFromStorage(key) {
  try {
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}

function saveSetToStorage(key, set) {
  try { localStorage.setItem(key, JSON.stringify([...set])); } catch {}
}

const state = {
  authenticated: false,
  config: null,
  devices: [],
  network: null,
  groupMode: localStorage.getItem('agylan_group') || 'project', // 'project' | 'all'
  sortMode: resolveInitialSortMode(), // 'pinned_updated' | 'updated'
  sortMenuOpen: false,
  filterMode: 'all', // 'all' | 'starred' | 'swarm' | 'running' | 'archived'
  collapsedProjects: loadSetFromStorage('agylan_collapsed_proj'),
  searchQuery: '',
  rightTab: 'files', // 'files' | 'artifacts' | 'subagents'
  desktopViewMode: 'chat', // 'chat' | 'swarm'
  lanViewMode: 'chat', // 'chat' | 'swarm'
  swarmSubTab: 'board', // 'board' | 'overview'
  desktopSendMode: 'handoff', // 'handoff' | 'dispatch' (controlled in Settings)
  newSessionRoute: 'auto', // 'auto' | 'desktop' | 'lan' (controlled in Settings)
  runningSendPolicy: 'queue', // 'queue' | 'interrupt' (controlled in Settings)
  showDispatchButton: false, // controlled in Settings
  btwThreads: new Map(), // targetKey -> persistent side-question entries[]
  btwClearConfirm: false,
  pendingUpdate: null, // { version, build, source } when SpireUpdateGuard detects a newer build
  changelogData: null,
  chatSearchOpen: false,
  chatSearchQuery: '',
  chatSearchHits: [],
  chatSearchIdx: -1,
  messageQueue: [], // queued follow-up prompts while session is running
  drainingQueue: false,
  stoppedByUser: false,
  sessionMoreOpen: false,
  stepsBannerOpen: false,
  composerExtrasOpen: false,
  modelPopoverOpen: false,
  pluginPopoverOpen: false,
  tplPopoverOpen: false,
  workbenchState: null,
  workbenchTab: 'plugins', // 'plugins' | 'templates'
  wbPickerOpen: false,
  wbPickerQuery: '',
  wbPickerFilter: 'all', // 'all' | 'recommended' | 'plugin' | 'skill'
  selectedCapId: '',
  tplFormOpen: false,
  tplDraftTitle: '',
  tplDraftText: '',
  completedSwarmsOpen: false,
  completedSwarmLimit: 8,
  chatVisibleLimit: 40,
  desktopNavStack: [],
  lanSessions: [],
  desktopSessions: [],
  desktopProjects: [],
  bridgeOnline: false,
  desktopBridge: null,
  knownConfigOptions: [],
  modelThoughtLevels: { ...DEFAULT_MODEL_THOUGHT_LEVELS },
  modelMetaById: {},
  modelsRefreshing: false,
  pendingModelId: '',
  pendingThoughtLevel: '',
  convReadTs: loadTsMapFromStorage(READ_TS_STORAGE_KEY),
  convFinishedTs: loadTsMapFromStorage(FINISHED_TS_STORAGE_KEY),
  clearedDoneAt: loadClearedDoneAt(),
  prevRunningIds: new Set(),
  lastSidebarOrder: new Map(),
  lastProjOrder: new Map(),
  lastSidebarHtml: '',
  activeKind: null, // 'desktop' | 'lan' | 'draft'
  activeSession: null,
  activeDesktop: null,
  newDraft: null, // { cwd, projectId, projectName, target, reason, reasonLabel, bridgeOnline, manualOverride, matchedProjectId, matchedProjectName }
  incomingHandoff: null, // { id, fromEngine, toEngine, cwd, title, summary, diffSnippet, sourceId, createdAt }
  peerStatus: null, // { configured, online, peer: { id, name, path, localPort, version, activeCount, pendingCount, url } }
  peersStatus: null, // { ok, peers: [...] }
  peerPollTimer: null,
  linkedSession: null, // In-place continued agy session bound to activeDesktop
  pendingPermissions: [],
  attachments: [],
  usage: null,
  usageLoadedAt: 0,
  usageLoading: false,
  quotaTipsOpen: false,
  fsPath: '',
  fsListing: null,
  previewData: null,
  gitStatus: null,
  gitStatusCwd: '',
  gitStatusLoading: false,
  lanSyncDismissed: new Set(),
  domWarnDismissed: new Set(),
  gitSectionOpen: true,
  atFileOpen: false,
  atFileQuery: '',
  atFileItems: [],
  atFileActiveIdx: 0,
  atFileStartIdx: -1,
  atFileEndIdx: -1,
  sse: null,
  openDetailsKeys: new Set(),
  questionDrafts: new Map(),
  userScrolledUp: false,
  palette: resolveInitialPalette(), // 'obsidian' | 'midnight' | 'gilded' | 'sky' | 'cream'
  uiStyle: localStorage.getItem('agylan_ui_style') || 'pokespire', // 'pokespire' | 'classic'
  motionTier: localStorage.getItem('agylan_motion_tier') || 'flagship', // 'flagship' | 'standard' | 'minimal'
  fontScale: clampFontScale(localStorage.getItem('agylan_font_scale') || 100), // 85..130 (%)
  chimeEnabled: localStorage.getItem('agylan_chime') !== '0',
};

// --- Unified 5-Palette Theme, Dual UI Style & PWA & iOS visualViewport Keyboard Engine ---
function applyPalette(paletteId) {
  const spec = PALETTES.find((p) => p.id === paletteId) || PALETTES[0];
  state.palette = spec.id;
  document.documentElement.dataset.palette = spec.id;
  document.documentElement.dataset.theme = spec.brightness;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', spec.themeColor);
  try {
    localStorage.setItem('agylan_palette', spec.id);
    localStorage.setItem('agylan_theme', spec.brightness);
  } catch {}
  syncSlidingTabs();
}

function applyUiStyle(style) {
  const next = style === 'classic' ? 'classic' : 'pokespire';
  state.uiStyle = next;
  document.documentElement.dataset.uiStyle = next;
  try { localStorage.setItem('agylan_ui_style', next); } catch {}
  syncSlidingTabs();
}

function applyMotionTier(tier) {
  const next = (tier === 'standard' || tier === 'minimal') ? tier : 'flagship';
  state.motionTier = next;
  document.documentElement.dataset.motionTier = next;
  try { localStorage.setItem('agylan_motion_tier', next); } catch {}
}

function applyFontScale(pct) {
  const clamped = clampFontScale(pct);
  state.fontScale = clamped;
  document.documentElement.style.setProperty('--font-scale', (clamped / 100).toFixed(2));
  try { localStorage.setItem('agylan_font_scale', String(clamped)); } catch {}
}

function initTheme() {
  applyPalette(state.palette);
  applyUiStyle(state.uiStyle);
  applyMotionTier(state.motionTier);
  applyFontScale(state.fontScale);
}

function initVisualViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const sync = () => {
    document.documentElement.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
    document.documentElement.style.setProperty('--vv-top', `${Math.round(vv.offsetTop)}px`);
    const kbOpen = window.innerHeight - vv.height > 120;
    document.body.classList.toggle('kb-open', kbOpen);
    if (window.scrollX !== 0 || window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
    if (kbOpen && !state.userScrolledUp) scrollToBottom();
  };
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  sync();
}

function initViewportLock() {
  // Lock iOS Safari against pinch-zoom & accidental horizontal drag outside Lightbox
  const blockZoom = (e) => {
    if (e.target && e.target.closest && e.target.closest('#lightboxOverlay')) return;
    e.preventDefault();
  };
  document.addEventListener('gesturestart', blockZoom, { passive: false });
  document.addEventListener('gesturechange', blockZoom, { passive: false });
  document.addEventListener('gestureend', blockZoom, { passive: false });
  document.addEventListener('touchmove', (e) => {
    if (e.touches && e.touches.length > 1) {
      if (e.target && e.target.closest && e.target.closest('#lightboxOverlay')) return;
      e.preventDefault();
    }
  }, { passive: false });

  // Guard against stray document scroll offsets after iOS keyboard dismiss
  window.addEventListener('scroll', () => {
    if (window.scrollX !== 0 || window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  }, { passive: true });

  // Keep latest message anchored to bottom on orientation change / resize
  window.addEventListener('resize', () => {
    if (!state.userScrolledUp && state.activeKind && !(state.desktopViewMode === 'swarm' && state.swarmSubTab === 'overview')) {
      scrollToBottom();
    }
  });
}

function hydrateStaticIcons() {
  $('closeSidebarBtn').innerHTML = ico('close');
  $('searchIconSlot').innerHTML = ico('search', 'ico-sm');
  if ($('globalSearchBtn')) {
    $('globalSearchBtn').innerHTML = `${ico('command', 'ico-xs')}<span>K</span>`;
  }
  $('newSessionBtn').innerHTML = `${ico('plus', 'ico-xs')}<span>新建</span>`;
  $('dispatchDesktopBtn').innerHTML = ico('send', 'ico-sm');
  $('openSettingsBtn').innerHTML = `${ico('settings', 'ico-sm')}<span>设置与外观</span>`;
  $('refreshSidebarBtn').innerHTML = ico('refresh');
  $('openSidebarBtn').innerHTML = ico('menu', 'ico-lg');
  $('backParentBtn').innerHTML = ico('arrowLeft', 'ico-sm');
  $('sessionMoreBtn').innerHTML = ico('moreHorizontal', 'ico-sm');
  $('toggleRightBtn').innerHTML = ico('panelRight');
  $('scrollBottomBtn').insertAdjacentHTML('afterbegin', ico('arrowDown'));
  $('slashBtn').innerHTML = `${ico('slash', 'ico-xs')}<span>指令</span>`;
  $('pluginBtn').innerHTML = `${ico('box', 'ico-xs')}<span>工具箱</span>`;
  $('tplBtn').innerHTML = `${ico('layers', 'ico-xs')}<span>模板</span>`;
  $('composerExtrasBtn').innerHTML = ico('sliders', 'ico-sm');
  $('photoBtn').innerHTML = ico('image');
  $('fileBtn').innerHTML = ico('paperclip');
  if ($('voiceDictateBtn')) $('voiceDictateBtn').innerHTML = MIC_SVG;
  $('btwOpenBtn').innerHTML = `${ico('sparkles', 'ico-sm')}<span id="btwBtnBadge" class="btw-btn-badge hidden"></span>`;
  $('stopBtn').innerHTML = ico('stop', 'ico-sm');
  $('sendBtn').innerHTML = ico('arrowUp');
  $('btwPanelSendBtn').innerHTML = ico('arrowUp');
  $('sidebarSortBtn').insertAdjacentHTML('beforeend', ico('chevronDown', 'ico-xs'));
  $('rightTabFiles').innerHTML = `${ico('folder', 'ico-sm')}<span>文件</span>`;
  $('rightTabArtifacts').innerHTML = `${ico('box', 'ico-sm')}<span>产物</span>`;
  $('rightTabSubagents').innerHTML = `${ico('cpu', 'ico-sm')}<span>子任务</span>`;
  $('rightTabBtw').innerHTML = `${ico('sparkles', 'ico-sm')}<span>旁路</span>`;
  $('chatSearchIconSlot').innerHTML = ico('search', 'ico-xs');
  $('chatSearchPrev').innerHTML = ico('chevronUp', 'ico-xs');
  $('chatSearchNext').innerHTML = ico('chevronDown', 'ico-xs');
  $('chatSearchClose').innerHTML = ico('close', 'ico-xs');
  $('closeRightBtn').innerHTML = ico('close');
  $('modalCloseBtn').innerHTML = ico('close');
  if ($('lightboxZoomOut')) $('lightboxZoomOut').innerHTML = ico('zoomOut', 'ico-sm');
  if ($('lightboxZoomReset')) $('lightboxZoomReset').innerHTML = ico('rotateCcw', 'ico-sm');
  if ($('lightboxZoomIn')) $('lightboxZoomIn').innerHTML = ico('zoomIn', 'ico-sm');
  $('lightboxClose').innerHTML = ico('close');
}

const appBuildMeta = document.querySelector('meta[name="app-build"]');
const appVerMeta = document.querySelector('meta[name="app-version"]');
let skipUpdateGuardPromptOnce = false;

function syncBrandVersionPill() {
  const pill = $('brandVersionPill');
  if (!pill) return;
  const ver = appVerMeta?.getAttribute('content') || `v${APP_VERSION}`;
  pill.textContent = ver.startsWith('v') ? ver : `v${ver}`;
}

function syncBrandUpdateBadge() {
  const btn = $('brandUpdateBtn');
  const badge = $('brandNewBadge');
  const hasNew = Boolean(state.pendingUpdate);
  if (badge) badge.classList.toggle('hidden', !hasNew);
  if (btn) {
    btn.classList.toggle('has-update', hasNew);
    const verText = state.pendingUpdate?.version || '';
    btn.title = hasNew
      ? `发现新版本${verText ? ' ' + verText : ''}，点击确认更新`
      : '点击检查工作台更新';
  }
}

function openUpdateConfirmModal() {
  const info = state.pendingUpdate || (lanUpdateGuard?.getState?.() || {});
  const curVer = appVerMeta?.getAttribute('content') || $('brandVersionPill')?.textContent?.trim() || `v${APP_VERSION}`;
  const nextVer = info.version || (info.latestVersion || '');
  const nextBuild = info.build || info.latestBuild || '';
  const ta = $('promptInput');
  const hasDraft = Boolean(ta && ta.value.trim().length > 0);
  const stopBtn = $('stopBtn');
  const isBusy = Boolean(stopBtn && !stopBtn.classList.contains('hidden'));
  const warnLines = [];
  if (hasDraft) warnLines.push('输入框有未发内容（草稿已保存在本地，刷新后会自动恢复）。');
  if (isBusy) warnLines.push('当前会话正在后台运行，刷新页面不会中断后台任务，刷新后可继续查看进度。');

  const verLine = nextVer && nextVer !== curVer
    ? `${escapeHtml(curVer)} -> <strong>${escapeHtml(nextVer)}</strong>`
    : `${escapeHtml(curVer)} -> <strong>最新构建${nextBuild ? ' (' + escapeHtml(String(nextBuild).slice(0, 8)) + ')' : ''}</strong>`;

  openModal('确认更新工作台', `
    <div class="card-block update-confirm-card">
      <div class="row-between">
        <strong>发现新版本可用</strong>
        <span class="ws-tag sync">NEW</span>
      </div>
      <div class="update-confirm-ver">${verLine}</div>
      <div style="font-size:12.5px;color:var(--text-muted);line-height:1.55;">
        确认后将自动清理旧前端缓存并热刷新页面，加载最新界面与功能。
      </div>
      ${warnLines.length ? `<div class="update-confirm-warn">${warnLines.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>` : ''}
    </div>
    <div style="display:flex;gap:8px;margin-top:12px;">
      <button id="confirmBrandUpdateBtn" type="button" class="btn btn-primary" style="flex:1;">${ico('refresh', 'ico-sm')}<span>确认更新</span></button>
      <button id="laterBrandUpdateBtn" type="button" class="btn btn-ghost" style="flex:1;">稍后</button>
    </div>
  `);

  $('confirmBrandUpdateBtn').onclick = () => {
    sfx.tap();
    closeModal();
    if (lanUpdateGuard) {
      skipUpdateGuardPromptOnce = true;
      lanUpdateGuard.applyUpdate();
    } else {
      window.location.reload();
    }
  };
  $('laterBrandUpdateBtn').onclick = () => {
    sfx.tap();
    closeModal();
  };
}

async function handleBrandUpdateClick() {
  sfx.tap();
  if (state.pendingUpdate) {
    openUpdateConfirmModal();
    return;
  }
  if (!lanUpdateGuard) {
    showToast('当前已是最新版本', 1800);
    return;
  }
  showToast('正在检查更新...', 1800);
  const found = await lanUpdateGuard.checkNow();
  const guardState = lanUpdateGuard.getState?.();
  if (found || guardState?.hasUpdate || state.pendingUpdate) {
    if (!state.pendingUpdate && guardState) {
      state.pendingUpdate = {
        version: guardState.latestVersion || '',
        build: guardState.latestBuild || '',
        source: 'manual-check',
      };
    }
    syncBrandUpdateBadge();
    hideToast();
    openUpdateConfirmModal();
  } else {
    const curVer = appVerMeta?.getAttribute('content') || $('brandVersionPill')?.textContent?.trim() || '';
    showToast(`当前已是最新版本${curVer ? '（' + curVer + '）' : ''}`, 1800);
  }
}

const lanUpdateGuard = window.SpireUpdateGuard
  ? window.SpireUpdateGuard.init({
      siteId: 'antigravity-lan',
      versionUrl: toRelUrl('/api/health'),
      currentBuild: appBuildMeta ? appBuildMeta.getAttribute('content') || '' : '',
      currentVersion: appVerMeta ? appVerMeta.getAttribute('content') || `v${APP_VERSION}` : `v${APP_VERSION}`,
      clearCachePrefixes: ['agy-lan-'],
      themeClass: 'sug-theme-lan',
      copy: {
        message: '工作台已发布新版本',
        updateBtn: '立即更新',
        confirmBtn: '确认更新',
        updatingBtn: '正在更新',
        laterBtn: '稍后',
        ariaLabel: 'Antigravity AW 版本更新提示',
      },
      onAvailable: (info) => {
        state.pendingUpdate = {
          version: info?.version || '',
          build: info?.build || '',
          source: info?.source || 'version',
        };
        syncBrandUpdateBadge();
      },
      beforeUpdate: () => {
        if (skipUpdateGuardPromptOnce) {
          skipUpdateGuardPromptOnce = false;
          return '';
        }
        const ta = $('promptInput');
        if (ta && ta.value.trim().length > 0) {
          return '输入框有未发内容，再次点击确认更新';
        }
        const stopBtn = $('stopBtn');
        if (stopBtn && !stopBtn.classList.contains('hidden')) {
          return '当前会话正在执行，再次点击确认更新';
        }
        return '';
      },
    })
  : null;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      if (lanUpdateGuard && reg) lanUpdateGuard.attachServiceWorker(reg);
    })
    .catch(() => {});
}

// --- Toast & Chime ---
let toastTimer = null;
function showToast(msg, ms = 2400) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function hideToast() {
  clearTimeout(toastTimer);
  $('toast').classList.add('hidden');
}

function playChime(type = 'done') {
  if (type === 'permission') sfx.permission();
  else sfx.done();
}

// --- API & Formatters ---
function toRelUrl(u) {
  const s = String(u || '');
  return s.startsWith('/') ? s.slice(1) : s;
}

async function api(url, opts = {}) {
  const reqUrl = toRelUrl(url);
  const res = await fetch(reqUrl, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  if (res.status === 401 && !reqUrl.startsWith('api/auth/')) {
    showLockScreen();
    throw new Error('登录已失效，请重新解锁');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function relTime(iso) {
  if (!iso) return '';
  const diff = Math.max(0, Date.now() - Date.parse(iso));
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min}m前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h前`;
  return `${Math.floor(hr / 24)}d前`;
}

function timeBucket(iso, pinned = false) {
  if (pinned) return '置顶';
  if (!iso) return '更早';
  const d = new Date(iso);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86400000;
  const t = d.getTime();
  if (t >= startToday) return '今天';
  if (t >= startYesterday) return '昨天';
  return '更早';
}

const MIN_VALID_MSG_TS = Date.UTC(2005, 0, 1);

function formatMsgTime(ts) {
  const ms = typeof ts === 'number' ? ts : Date.parse(ts || '');
  if (!Number.isFinite(ms) || ms < MIN_VALID_MSG_TS) return null;
  const d = new Date(ms);
  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const mo = pad2(d.getMonth() + 1);
  const dy = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());

  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86400000;
  const isToday = ms >= startToday;
  const isYesterday = !isToday && ms >= startYesterday;
  const sameYear = y === now.getFullYear();

  const short = isToday
    ? `${hh}:${mm}`
    : sameYear
      ? `${mo}-${dy} ${hh}:${mm}`
      : `${y}-${mo}-${dy} ${hh}:${mm}`;
  const full = `${y}-${mo}-${dy} ${hh}:${mm}:${ss}`;
  const dayKey = `${y}-${mo}-${dy}`;
  const dayLabel = isToday
    ? '今天'
    : isYesterday
      ? '昨天'
      : sameYear
        ? `${d.getMonth() + 1}月${d.getDate()}日`
        : `${y}年${d.getMonth() + 1}月${d.getDate()}日`;

  return { short, full, dayKey, dayLabel };
}

function newerIso(a, b) {
  const ma = Date.parse(a || '') || 0;
  const mb = Date.parse(b || '') || 0;
  if (!ma && !mb) return '';
  return ma >= mb ? a : b;
}

function fmtSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtTokens(n = 0) {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

// --- Draft Persistence ---
function getDraftKey() {
  if (state.activeKind === 'desktop' && state.activeDesktop) return `agylan_draft_d_${state.activeDesktop.id}`;
  if (state.activeKind === 'lan' && state.activeSession) return `agylan_draft_l_${state.activeSession.id}`;
  if (state.activeKind === 'draft' && state.newDraft) return `agylan_draft_new_${state.newDraft.cwd || 'root'}`;
  return 'agylan_draft_global';
}

function saveCurrentDraft() {
  try {
    const inp = $('promptInput');
    if (!inp) return;
    const val = inp.value;
    const key = getDraftKey();
    if (val) localStorage.setItem(key, val);
    else localStorage.removeItem(key);
  } catch {}
}

function restoreCurrentDraft() {
  try {
    const inp = $('promptInput');
    if (!inp) return;
    const val = localStorage.getItem(getDraftKey()) || '';
    inp.value = val;
    autoResizeTextarea();
  } catch {}
}

window.addEventListener('beforeunload', () => {
  saveCurrentDraft();
});
window.addEventListener('pagehide', () => {
  saveCurrentDraft();
});

// --- Auth ---
function showLockScreen() {
  state.authenticated = false;
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  if (state.peerPollTimer) {
    clearInterval(state.peerPollTimer);
    state.peerPollTimer = null;
  }
  if (unsubNetCtx) {
    try { unsubNetCtx(); } catch {}
    unsubNetCtx = null;
  }
  $('appShell').classList.add('hidden');
  $('lockScreen').classList.remove('hidden');
  setTimeout(() => $('pinInput').focus(), 60);
}

async function checkAuth() {
  try {
    const res = await api('/api/auth/status');
    if (res.authenticated) await enterApp();
    else showLockScreen();
  } catch {
    showLockScreen();
  }
}

// --- Dual-Engine Peer Linkage, Deep Links (?conv=, ?cwd=) & Handoff (#handoff=) ---
function extractHandoffIdFromHash(hashStr = window.location.hash) {
  const m = String(hashStr || '').match(/^#handoff=([a-zA-Z0-9_-]{4,64})$/);
  return m ? m[1] : '';
}

function captureBootRouteParams() {
  const params = new URLSearchParams(window.location.search);
  return {
    convId: String(params.get('conv') || '').trim(),
    cwd: String(params.get('cwd') || '').trim(),
    handoffId: extractHandoffIdFromHash(window.location.hash),
  };
}

let pendingBootRoute = captureBootRouteParams();

function clearBootUrlParams({ clearConv = false, clearCwd = false, clearHash = false } = {}) {
  try {
    const u = new URL(window.location.href);
    if (clearConv) u.searchParams.delete('conv');
    if (clearCwd) u.searchParams.delete('cwd');
    if (clearHash) u.hash = '';
    const nextSearch = u.searchParams.toString();
    const nextUrl = `${u.pathname}${nextSearch ? '?' + nextSearch : ''}${u.hash || ''}`;
    window.history.replaceState(null, '', nextUrl);
  } catch {}
}

function buildPeerUrl({ cwd = '', handoffId = '', targetPeer = null } = {}) {
  const peer = targetPeer || state.peerStatus?.peer || {};
  const peerPath = peer.path || '/codex/';
  const localPort = Number(peer.localPort || 8788);
  const explicitUrl = String(peer.url || '').trim();

  let baseUrl = '';
  const curPath = window.location.pathname || '/';
  const curHost = window.location.hostname || '127.0.0.1';
  const isLocalHost = curHost === '127.0.0.1' || curHost === 'localhost';

  if (/\/antigravity(\/|$)/i.test(curPath)) {
    const mappedPath = curPath.replace(/\/antigravity(\/.*)?$/i, peerPath);
    baseUrl = `${window.location.origin}${mappedPath.endsWith('/') ? mappedPath : mappedPath + '/'}`;
  } else if (explicitUrl && /^https?:\/\//i.test(explicitUrl)) {
    try {
      const eu = new URL(explicitUrl);
      const explicitIsLoopback = eu.hostname === '127.0.0.1' || eu.hostname === 'localhost';
      if (!explicitIsLoopback || isLocalHost) {
        baseUrl = explicitUrl.endsWith('/') ? explicitUrl : `${explicitUrl}/`;
      }
    } catch {}
  }

  if (!baseUrl) {
    baseUrl = `http://${curHost}:${localPort}/`;
  }

  try {
    const out = new URL(baseUrl);
    if (cwd) out.searchParams.set('cwd', cwd);
    if (handoffId) out.hash = `handoff=${encodeURIComponent(handoffId)}`;
    return out.toString();
  } catch {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    const hs = handoffId ? `#handoff=${encodeURIComponent(handoffId)}` : '';
    return `${baseUrl}${qs}${hs}`;
  }
}

function openExternalPeerUrl(url) {
  if (!url) return;
  const win = window.open(url, '_blank', 'noopener');
  if (!win) {
    window.location.href = url;
  }
}

function renderPeerSwitchPill() {
  const bar = $('peerSwitcherBar');
  if (!bar) return;
  const list = Array.isArray(state.peersStatus?.peers) ? state.peersStatus.peers : [];
  const codexPeer = list.find((p) => p.id === 'codex') || (state.peerStatus?.peer ? {
    ...state.peerStatus.peer,
    id: 'codex',
    online: Boolean(state.peerStatus.online),
    configured: Boolean(state.peerStatus.configured),
  } : null);
  const zcodePeer = list.find((p) => p.id === 'zcode') || null;
  const extraPeers = list.filter((p) => p.id !== 'codex' && p.id !== 'zcode' && (p.online || p.configured));
  const items = [
    { id: 'antigravity', shortLabel: 'AGY', name: 'Antigravity', isSelf: true, online: true },
    ...(codexPeer ? [{ ...codexPeer, shortLabel: 'Codex' }] : []),
    ...(zcodePeer ? [{ ...zcodePeer, shortLabel: 'ZCode' }] : []),
    ...extraPeers.map((p) => ({ ...p, shortLabel: p.name || p.id })),
  ];
  const hasVisibleOther = items.some((p) => !p.isSelf && (p.online || p.configured));
  if (!hasVisibleOther) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="peer-pills-grid">
      ${items.map((p) => {
        const isSelf = Boolean(p.isSelf);
        const online = Boolean(p.online);
        const activeCount = Number(p.activeCount || 0);
        const pendingCount = Number(p.pendingCount || 0);
        const cls = ['peer-pill'];
        if (isSelf) cls.push('is-self');
        else if (online) cls.push('is-online');
        else cls.push('is-offline');
        if (!isSelf && online && pendingCount > 0) cls.push('is-pending');
        const badge = (!isSelf && online && pendingCount > 0)
          ? `<span class="peer-pill-badge is-pending">${pendingCount}</span>`
          : (!isSelf && online && activeCount > 0)
            ? `<span class="peer-pill-badge">${activeCount}</span>`
            : '';
        const title = isSelf
          ? '当前工作台：Antigravity AW'
          : online
            ? `切换到 ${p.name || p.shortLabel} 工作台${p.version ? ' (' + p.version + ')' : ''}`
            : `${p.name || p.shortLabel} 工作台当前离线，点击仍可尝试打开`;
        return `
          <button type="button" class="${cls.join(' ')}" data-peer-id="${escapeHtml(p.id)}" ${isSelf ? 'aria-current="page"' : ''} title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">
            <span class="peer-pill-dot" aria-hidden="true"></span>
            <span class="peer-pill-name">${escapeHtml(p.shortLabel)}</span>
            ${badge}
          </button>
        `;
      }).join('')}
    </div>
  `;
}

async function pollPeerStatus(force = false) {
  if (!state.authenticated) return;
  try {
    const res = await api(`/api/peers/status${force ? '?force=1' : ''}`);
    if (res && res.ok && Array.isArray(res.peers)) {
      state.peersStatus = res;
      const primary = res.peers.find((p) => p.id === 'codex') || res.peers[0] || null;
      if (primary) {
        state.peerStatus = {
          ok: true,
          configured: Boolean(primary.configured),
          online: Boolean(primary.online),
          peer: primary,
        };
      }
      renderPeerSwitchPill();
      if (state.sessionMoreOpen) renderContextBar();
      return;
    }
  } catch {}
  try {
    const res = await api(`/api/peer/status${force ? '?force=1' : ''}`);
    if (res && res.ok) {
      state.peerStatus = res;
      renderPeerSwitchPill();
      if (state.sessionMoreOpen) renderContextBar();
    }
  } catch {}
}

function startPeerPolling() {
  pollPeerStatus(false);
  if (state.peerPollTimer) {
    clearInterval(state.peerPollTimer);
  }
  state.peerPollTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && state.authenticated) {
      pollPeerStatus(false);
    }
  }, 30000);
}

function formatIncomingHandoffPrompt(handoff) {
  const fromLabel = String(handoff?.fromEngine || '').toLowerCase() === 'codex'
    ? 'Codex'
    : (handoff?.fromEngine || '对端工作台');
  const lines = [
    `请接续来自 ${fromLabel} 的交接任务并继续处理 / 评审：`,
    '',
  ];
  if (handoff?.title) lines.push(`- 原任务标题：${handoff.title}`);
  if (handoff?.cwd) lines.push(`- 工作目录：\`${handoff.cwd}\``);
  const srcId = handoff?.fromId || handoff?.sourceId;
  if (srcId) lines.push(`- 来源会话 ID：\`${srcId}\``);
  if (handoff?.summary) {
    lines.push('', '## 交接上下文摘要', String(handoff.summary).trim());
  }
  if (handoff?.diffSnippet) {
    lines.push('', '## 关键改动 Diff', '```diff', String(handoff.diffSnippet).trim(), '```');
  }
  lines.push('', '请先核对当前工作区状态，然后给出你的结论或下一步操作。');
  return lines.join('\n');
}

function buildHandoffBacklinkUrl(ho) {
  if (!ho) return '';
  const rawUrl = String(ho.fromUrl || '').trim();
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  const fromId = String(ho.fromId || ho.sourceId || '').trim();
  if (!rawUrl && !fromId) return '';
  const basePeer = buildPeerUrl({});
  try {
    const out = new URL(basePeer);
    if (rawUrl) {
      if (rawUrl.startsWith('/')) {
        return `${window.location.origin}${rawUrl}`;
      }
      const [beforeHash, hashPart = ''] = rawUrl.split('#');
      const queryPart = beforeHash.startsWith('?')
        ? beforeHash.slice(1)
        : (beforeHash.includes('?') ? beforeHash.split('?')[1] : '');
      if (queryPart) {
        const params = new URLSearchParams(queryPart);
        for (const [k, v] of params.entries()) out.searchParams.set(k, v);
      }
      if (hashPart) out.hash = hashPart;
      if (!queryPart && !hashPart && fromId) {
        out.searchParams.set('thread', fromId);
      }
    } else if (fromId) {
      const eng = String(ho.fromEngine || '').toLowerCase();
      if (eng === 'codex' || ho.fromKind === 'thread') {
        out.searchParams.set('thread', fromId);
      } else {
        out.searchParams.set('conv', fromId);
      }
    }
    return out.toString();
  } catch {
    if (rawUrl && rawUrl.startsWith('?')) return `${basePeer}${rawUrl}`;
    if (fromId) return `${basePeer}?thread=${encodeURIComponent(fromId)}`;
    return '';
  }
}

function renderHandoffBanner() {
  const el = $('handoffBanner');
  if (!el) return;
  const ho = state.incomingHandoff;
  if (!ho) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const fromLabel = String(ho.fromEngine || '').toLowerCase() === 'codex'
    ? 'Codex'
    : (ho.fromEngine || '对端引擎');
  const titleText = ho.title || '跨引擎交接任务';
  const subParts = ['已预填至下方输入框，审阅或编辑后点击发送'];
  if (ho.cwd) subParts.push(ho.cwd);
  const backUrl = buildHandoffBacklinkUrl(ho);
  const backBtnHtml = backUrl
    ? `<button type="button" id="handoffBacklinkBtn" class="btn btn-ghost btn-xs handoff-backlink-btn" data-backlink-url="${escapeHtml(backUrl)}" title="返回 ${escapeHtml(fromLabel)} 原线程">${ico('external', 'ico-xs')}<span>回跳原线程</span></button>`
    : '';

  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="handoff-banner-main">
      <div class="handoff-banner-head">
        <span class="handoff-banner-badge">${ico('cornerDownRight', 'ico-xs')}<span>来自 ${escapeHtml(fromLabel)} 交接</span></span>
        <span class="handoff-banner-title" title="${escapeHtml(titleText)}">${escapeHtml(titleText)}</span>
      </div>
      <div class="handoff-banner-sub" title="${escapeHtml(ho.cwd || '')}">${escapeHtml(subParts.join(' · '))}</div>
    </div>
    <div class="handoff-banner-actions">
      ${backBtnHtml}
      <button type="button" id="handoffDismissBtn" class="handoff-banner-close" title="关闭交接提示" aria-label="关闭交接提示">${ico('close', 'ico-xs')}</button>
    </div>
  `;
}

async function openIncomingHandoff(handoffId) {
  const id = String(handoffId || '').trim();
  if (!id) return false;
  clearBootUrlParams({ clearHash: true });
  try {
    const res = await api(`/api/handoff/${encodeURIComponent(id)}`);
    const handoff = res?.handoff || res;
    if (!handoff || !handoff.id) throw new Error('交接包无效');
    const targetCwd = handoff.cwd || state.config?.defaultCwd || '/';
    const formattedPrompt = formatIncomingHandoffPrompt(handoff);
    await startNewTaskDraft({
      cwd: targetCwd,
      forceDraft: true,
      initialPrompt: formattedPrompt,
      handoff,
    });
    sfx.success();
    showToast('已载入交接上下文，请审阅后发送', 2600);
    return true;
  } catch (err) {
    sfx.error();
    showToast(`交接包读取失败：${err.message}`, 3500);
    return false;
  }
}

async function handoffCurrentToCodex() {
  const isLan = state.activeKind === 'lan' && Boolean(state.activeSession);
  const isDesk = state.activeKind === 'desktop' && Boolean(state.activeDesktop);
  const targetObj = isLan ? state.activeSession : isDesk ? state.activeDesktop : null;
  if (!targetObj) return;

  const cwd = isLan
    ? (targetObj.cwd || state.config?.defaultCwd || '')
    : (targetObj.workspacePath || state.config?.defaultCwd || '');
  const title = targetObj.title || '';

  sfx.tap();
  showToast('正在打包交接上下文至 Codex...', 2500);
  try {
    const res = await api('/api/handoff', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: targetObj.id,
        sourceId: targetObj.id,
        kind: isLan ? 'lan' : 'desktop',
        toEngine: 'codex',
        cwd,
        title,
      }),
    });
    const handoffId = res?.id || res?.handoff?.id || '';
    if (!handoffId) throw new Error('服务端未返回交接包 ID');
    const peerUrl = buildPeerUrl({ cwd, handoffId });
    sfx.success();
    showToast('已创建交接包，正在打开 Codex...', 2200);
    openExternalPeerUrl(peerUrl);
  } catch (err) {
    sfx.error();
    showToast(`移交 Codex 失败：${err.message}`, 3500);
  }
}

async function openDeepLinkConversation(convId) {
  const id = String(convId || '').trim();
  if (!id) return false;
  clearBootUrlParams({ clearConv: true });

  if (state.desktopSessions.some((c) => c.id === id)) {
    await openDesktopConversation(id, { silent: true, resetStack: true });
    return true;
  }
  await loadLanSessions();
  const lanHit = state.lanSessions.find((s) => s.sessionId === id);
  if (lanHit) {
    await openLanSession(id, lanHit.cwd || '');
    return true;
  }
  // Fallback: try desktop endpoint first, then LAN endpoint
  try {
    const data = await api(`/api/desktop/conversations/${encodeURIComponent(id)}?includeLinked=1`);
    if (data?.conversation) {
      await openDesktopConversation(id, { silent: true, resetStack: true });
      return true;
    }
  } catch {}
  try {
    await openLanSession(id, '');
    if (state.activeKind === 'lan' && state.activeSession?.id === id) return true;
  } catch {}
  showToast('未找到指定会话，已回到最新会话', 2600);
  return false;
}

async function enterApp() {
  state.authenticated = true;
  $('lockScreen').classList.add('hidden');
  $('appShell').classList.remove('hidden');

  await Promise.all([
    loadSettings(),
    loadDesktopSessions(),
  ]);
  connectSse();

  // Fire background loaders without blocking initial conversation display!
  const lanPromise = loadLanSessions();
  loadUsage(false);
  api('/api/models').then((mData) => {
    applyModelCatalogPayload(mData);
    renderTopbar();
    renderComposerMeta();
    if (state.modelPopoverOpen) renderModelPopover();
  }).catch(() => {});
  startPeerPolling();
  initLocalLinkRuntime({
    api,
    openModal,
    closeModal,
    openLightbox,
    showToast,
    sfxTap: () => sfx.tap(),
    onOpenDir: async (dirPath) => {
      openRightPane('files');
      await loadFsDir(dirPath);
    },
    onInsertCite: (fp) => {
      const inp = $('promptInput');
      if (!inp) return;
      const prefix = inp.value && !/\s$/.test(inp.value) ? ' ' : '';
      inp.value += `${prefix}@${fp} `;
      saveCurrentDraft();
      inp.focus();
      autoResizeTextarea();
      showToast('已将路径引用到输入框');
    },
    onOpenConv: async (convId) => {
      const ok = await openDeepLinkConversation(convId);
      if (!ok) showToast(`未找到会话 ${convId}`, 2600);
    },
  });
  if (unsubNetCtx) {
    try { unsubNetCtx(); } catch {}
    unsubNetCtx = null;
  }
  unsubNetCtx = onNetworkContextChange(() => syncSidebarNetworkBadge($('sidebarNetPill')));
  syncSidebarNetworkBadge($('sidebarNetPill'));

  const route = pendingBootRoute || captureBootRouteParams();
  pendingBootRoute = null;

  let handled = false;
  if (route.handoffId) {
    handled = await openIncomingHandoff(route.handoffId);
  } else if (route.convId) {
    await lanPromise;
    handled = await openDeepLinkConversation(route.convId);
  } else if (route.cwd) {
    clearBootUrlParams({ clearCwd: true });
    await startNewTaskDraft({ cwd: route.cwd, forceDraft: true });
    handled = true;
  }

  // Default behavior: auto-load the latest Desktop conversation on startup!
  if (!handled && !state.activeKind && state.desktopSessions.length > 0) {
    await openDesktopConversation(state.desktopSessions[0].id, { silent: true, resetStack: true });
  } else if (!handled) {
    renderAll();
  }
}

// --- SSE Real-time Sync & Foreground Auto-Recovery ---
let sseWasDisconnected = false;
let lastResumeRecoverAt = 0;

function recoverWorkspaceAfterResume(reason = 'visibility') {
  if (!state.authenticated) return;
  const now = Date.now();
  if (now - lastResumeRecoverAt < 1200) return;
  lastResumeRecoverAt = now;
  loadDesktopSessions();
  loadLanSessions();
  pollPeerStatus(false);
  if (now - state.usageLoadedAt >= 3 * 60 * 1000) {
    loadUsage(false);
  }
  if (state.activeKind === 'desktop' && state.activeDesktop) {
    refreshActiveDesktopSilent({ forceLinked: true });
  } else if (state.activeKind === 'lan' && state.activeSession) {
    refreshActiveLanSilent();
  }
  if (!$('rightPane')?.classList.contains('collapsed') && state.rightTab === 'files') {
    loadWorkspaceGitStatus(getActiveGitCwd(), true);
  }
}

function connectSse() {
  if (state.sse) state.sse.close();
  const badge = $('connBadge');
  badge.innerHTML = `<span class="dot"></span><span class="conn-label">连接中</span>`;
  badge.className = 'pill-badge';

  const sseUrl = clientDiag.lastEventId > 0
    ? `api/events?lastEventId=${encodeURIComponent(String(clientDiag.lastEventId))}`
    : 'api/events';
  const es = new EventSource(sseUrl);
  state.sse = es;

  es.onopen = () => {
    badge.innerHTML = `<span class="dot running"></span><span class="conn-label">已直连</span>`;
    badge.className = 'pill-badge live';
    if (sseWasDisconnected) {
      sseWasDisconnected = false;
      clientDiag.sseReconnects += 1;
      recoverWorkspaceAfterResume('sse_reconnect');
    }
  };

  es.onerror = () => {
    sseWasDisconnected = true;
    badge.innerHTML = `<span class="dot awaiting_permission"></span><span class="conn-label">重连中</span>`;
    badge.className = 'pill-badge warn';
  };

  es.onmessage = (e) => {
    if (e.lastEventId) {
      const parsedId = Number.parseInt(String(e.lastEventId), 10);
      if (Number.isFinite(parsedId) && parsedId > clientDiag.lastEventId) {
        clientDiag.lastEventId = parsedId;
      }
    }
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev?.lastEventId) {
      const parsedEvId = Number.parseInt(String(ev.lastEventId), 10);
      if (Number.isFinite(parsedEvId) && parsedEvId > clientDiag.lastEventId) {
        clientDiag.lastEventId = parsedEvId;
      }
    }
    handleSseEvent(ev);
  };
}

let desktopRefreshDebounce = null;

function getLiveTargetSession(sessionId) {
  if (!sessionId) return null;
  if (state.activeKind === 'lan' && state.activeSession?.id === sessionId) return state.activeSession;
  if (state.activeKind === 'desktop' && state.linkedSession?.id === sessionId) return state.linkedSession;
  return null;
}

let sidebarSyncDebounce = null;
function scheduleSidebarRefresh(delayMs = 1800) {
  clearTimeout(sidebarSyncDebounce);
  sidebarSyncDebounce = setTimeout(() => {
    loadDesktopSessions();
    loadLanSessions();
  }, delayMs);
}

function bumpConversationActivityLocal(sessionId, tsIso = new Date().toISOString()) {
  if (!sessionId) return;
  let touched = false;
  for (const s of state.lanSessions || []) {
    if (s.sessionId === sessionId) {
      s.updatedAt = newerIso(s.updatedAt, tsIso);
      s.lastActivityAt = s.updatedAt;
      touched = true;
    }
  }
  for (const c of state.desktopSessions || []) {
    if (c.id === sessionId || c.linkedLanSessionId === sessionId) {
      c.updatedAt = newerIso(c.updatedAt, tsIso);
      c.lastActivityAt = c.updatedAt;
      touched = true;
    }
  }
  if (touched) renderSidebar();
}

function getCurrentTargetInfo() {
  if (state.activeKind === 'desktop' && state.activeDesktop) {
    return { kind: 'desktop', id: state.activeDesktop.id, key: `desktop:${state.activeDesktop.id}` };
  }
  if (state.activeKind === 'lan' && state.activeSession) {
    return { kind: 'lan', id: state.activeSession.id, key: `lan:${state.activeSession.id}` };
  }
  return null;
}

function getCurrentTargetKey() {
  return getCurrentTargetInfo()?.key || '';
}

function getBtwEntriesForKey(key) {
  if (!key) return [];
  return state.btwThreads.get(key) || [];
}

function getCurrentBtwEntries() {
  return getBtwEntriesForKey(getCurrentTargetKey());
}

function upsertLocalBtwEntry(targetKey, patch) {
  if (!targetKey || !patch?.btwId) return null;
  const list = [...getBtwEntriesForKey(targetKey)];
  const idx = list.findIndex((e) => e.btwId === patch.btwId);
  let item;
  if (idx >= 0) {
    item = { ...list[idx], ...patch };
    list[idx] = item;
  } else {
    item = { mergedAt: '', text: '', thought: '', status: 'running', ...patch };
    list.push(item);
  }
  state.btwThreads.set(targetKey, list);
  pruneCollection(state.btwThreads, 200);
  return item;
}

async function loadBtwThreadForCurrent() {
  const info = getCurrentTargetInfo();
  if (!info) return;
  try {
    const res = await api(`/api/btw/thread?kind=${encodeURIComponent(info.kind)}&id=${encodeURIComponent(info.id)}`);
    if (Array.isArray(res?.entries)) {
      state.btwThreads.set(info.key, res.entries);
      pruneCollection(state.btwThreads, 200);
      if (info.key === getCurrentTargetKey()) {
        syncBtwTriggerUi();
        renderContextBar();
        if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw') {
          renderRightPane();
        }
      }
    }
  } catch {}
}

function syncBtwTriggerUi() {
  const entries = getCurrentBtwEntries();
  const count = entries.length;
  const running = entries.some((e) => e.status === 'running');
  const unmerged = entries.filter((e) => e.status === 'done' && !e.mergedAt).length;
  const btn = $('btwOpenBtn');
  const badge = $('btwBtnBadge');
  const isOpenBtw = !$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw';
  if (btn) {
    btn.classList.toggle('active', isOpenBtw);
    btn.classList.toggle('has-live', running);
    btn.title = running
      ? '旁路提问回答中（点击查看）'
      : count > 0
        ? `旁路提问 · 共 ${count} 条${unmerged ? `（${unmerged} 条未合并）` : ''}`
        : '打开本会话旁路提问';
  }
  if (badge) {
    if (running) {
      badge.classList.remove('hidden');
      badge.classList.add('live');
      badge.textContent = '';
    } else if (count > 0) {
      badge.classList.remove('hidden', 'live');
      badge.textContent = count > 9 ? '9+' : String(count);
    } else {
      badge.classList.add('hidden');
      badge.classList.remove('live');
      badge.textContent = '';
    }
  }
  const tab = $('rightTabBtw');
  if (tab) {
    tab.innerHTML = `${running ? '<span class="dot running"></span>' : ico('sparkles', 'ico-sm')}<span>旁路${count ? ` (${count})` : ''}</span>`;
  }
}

function handleSseEvent(ev) {
  if (ev.type === 'connected') {
    if (Array.isArray(ev.pendingPermissions)) {
      state.pendingPermissions = ev.pendingPermissions;
      renderPermissions();
    }
    return;
  }

  // Real-time /btw persistent side-question events (never touch main conversation history)
  if (ev.type === 'btw_thread_updated' && ev.targetId && Array.isArray(ev.entries)) {
    const key = `${ev.targetKind || 'lan'}:${ev.targetId}`;
    state.btwThreads.set(key, ev.entries);
    pruneCollection(state.btwThreads, 200);
    syncBtwTriggerUi();
    renderContextBar();
    if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw') {
      renderRightPane();
    }
    return;
  }

  if (ev.type === 'btw_start' && ev.btwId) {
    const key = `${ev.targetKind || 'lan'}:${ev.targetId || ''}`;
    upsertLocalBtwEntry(key, {
      btwId: ev.btwId,
      targetKind: ev.targetKind || 'lan',
      targetId: ev.targetId || '',
      question: ev.question || '',
      text: '',
      thought: '',
      status: 'running',
      ts: ev.ts || Date.now(),
    });
    syncBtwTriggerUi();
    renderContextBar();
    if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw' && key === getCurrentTargetKey()) {
      renderRightPane();
      scrollRightBtwBottom();
    }
    return;
  }
  if (ev.type === 'btw_chunk' && ev.btwId) {
    const key = `${ev.targetKind || 'lan'}:${ev.targetId || ''}`;
    const list = getBtwEntriesForKey(key);
    const card = list.find((b) => b.btwId === ev.btwId);
    if (card) {
      card.text = `${card.text || ''}${ev.delta || ''}`;
      scheduleBtwChunkRender(key, card.btwId);
    }
    return;
  }
  if (ev.type === 'btw_thought' && ev.btwId) {
    const key = `${ev.targetKind || 'lan'}:${ev.targetId || ''}`;
    const card = getBtwEntriesForKey(key).find((b) => b.btwId === ev.btwId);
    if (card) {
      card.thought = `${card.thought || ''}${ev.delta || ''}`;
      const stEl = document.getElementById(`btw-status-${card.btwId}`);
      if (stEl && card.status === 'running') {
        stEl.textContent = `思考中 (${card.thought.length} 字)...`;
      }
    }
    return;
  }
  if (ev.type === 'btw_done' && ev.btwId) {
    const key = `${ev.targetKind || 'lan'}:${ev.targetId || ''}`;
    flushBtwChunkRender(ev.btwId);
    upsertLocalBtwEntry(key, {
      btwId: ev.btwId,
      status: 'done',
      ...(ev.text ? { text: ev.text } : {}),
      elapsedSec: ev.elapsedSec || 0,
    });
    syncBtwTriggerUi();
    renderContextBar();
    if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw' && key === getCurrentTargetKey()) {
      renderRightPane();
      scrollRightBtwBottom();
    }
    sfx.done();
    return;
  }
  if (ev.type === 'btw_error' && ev.btwId) {
    const key = `${ev.targetKind || 'lan'}:${ev.targetId || ''}`;
    flushBtwChunkRender(ev.btwId);
    upsertLocalBtwEntry(key, {
      btwId: ev.btwId,
      status: 'error',
      error: ev.error || '旁路提问失败',
    });
    syncBtwTriggerUi();
    renderContextBar();
    if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw' && key === getCurrentTargetKey()) {
      renderRightPane();
    }
    sfx.error();
    return;
  }

  // Real-time 2s Desktop Mirror / Swarm update push (debounced sidebar scan to save Mac CPU & mobile battery)
  if (ev.type === 'desktop_conversation_updated') {
    if (state.activeKind === 'desktop' && state.activeDesktop?.id === ev.conversationId) {
      clearTimeout(desktopRefreshDebounce);
      desktopRefreshDebounce = setTimeout(() => {
        refreshActiveDesktopSilent();
      }, 220);
    } else if (state.activeKind === 'lan' && state.activeSession?.id === ev.conversationId) {
      clearTimeout(desktopRefreshDebounce);
      desktopRefreshDebounce = setTimeout(() => {
        refreshActiveLanSwarmSilent();
      }, 280);
    }
    bumpConversationActivityLocal(ev.conversationId);
    scheduleSidebarRefresh(1800);
    scheduleUsageRefresh(false);
    return;
  }

  if (ev.type === 'permission_request' && ev.permission) {
    state.pendingPermissions = [
      ...state.pendingPermissions.filter((p) => p.reqKey !== ev.permission.reqKey),
      ev.permission,
    ];
    playChime('permission');
    showToast('Agent 请求工具执行审批', 4000);
    renderPermissions();
    updateLanListStatus(ev.permission.sessionId, 'awaiting_permission');
    return;
  }

  if (ev.type === 'permission_resolved') {
    state.pendingPermissions = state.pendingPermissions.filter((p) => p.reqKey !== ev.reqKey);
    renderPermissions();
    updateLanListStatus(ev.sessionId, 'running');
    return;
  }

  if (ev.type === 'session_created' && ev.session) {
    loadLanSessions();
    return;
  }

  if (ev.type === 'models_updated') {
    applyModelCatalogPayload(ev);
    renderTopbar();
    renderComposerMeta();
    if (state.modelPopoverOpen) renderModelPopover();
    return;
  }

  if (ev.type === 'desktop_bridge_updated') {
    loadDesktopBridgeStatus(true);
    loadDesktopSessions();
    return;
  }

  if (ev.sessionId) {
    if (ev.type === 'session_state') {
      if (ev.status === 'running' || ev.status === 'awaiting_permission') {
        markSessionRunning(ev.sessionId);
      } else if (ev.status === 'idle') {
        clearSessionRunning(ev.sessionId);
        const finMs = parseTimestampMs(ev.lastFinishedAt || ev.completedAt);
        if (finMs > 0) recordSessionFinished(ev.sessionId, finMs);
      }
      updateLanListStatus(ev.sessionId, ev.status, ev.attentionState, ev.hasPendingQuestion);
      if (typeof ev.pendingPermissionCount === 'number') {
        const hit = state.lanSessions.find((x) => x.sessionId === ev.sessionId);
        if (hit) hit.pendingPermissionCount = ev.pendingPermissionCount;
      }
    } else if (ev.type === 'session_meta' && ev.title) {
      updateLanListTitle(ev.sessionId, ev.title);
    }

    const s = getLiveTargetSession(ev.sessionId);
    if (s) {
      if (ev.type === 'session_state') {
        s.status = ev.status;
        if (ev.attentionState) s.attentionState = ev.attentionState;
        if (typeof ev.hasPendingQuestion === 'boolean') s.hasPendingQuestion = ev.hasPendingQuestion;
        if (typeof ev.pendingPermissionCount === 'number') s.pendingPermissionCount = ev.pendingPermissionCount;
        if (ev.lastFinishedAt) s.lastFinishedAt = ev.lastFinishedAt;
        if (ev.completedAt) s.completedAt = ev.completedAt;
        renderTopbar();
        renderComposerState();
        renderActiveTasksPill();
      } else if (ev.type === 'user_message' && ev.item) {
        const optIdx = s.items.findIndex((x) => x._optimistic && x.type === 'user' && String(x.text || '').trim() === String(ev.item.text || '').trim());
        if (optIdx >= 0) {
          s.items[optIdx] = ev.item;
        } else if (!s.items.some((x) => x.id === ev.item.id)) {
          s.items.push(ev.item);
        }
        if (ev.title && state.activeKind === 'lan') {
          s.title = ev.title;
          updateLanListTitle(ev.sessionId, ev.title);
        }
        const nowIso = new Date(ev.item.ts || Date.now()).toISOString();
        s.updatedAt = nowIso;
        bumpConversationActivityLocal(ev.sessionId, nowIso);
        renderChat(true);
        renderTopbar();
        renderSidebar();
      } else if (ev.type === 'chunk') {
        // Incremental DOM update throttled at ~65ms to prevent O(N^2) Markdown re-parses
        let item = s.items.find((x) => x.id === ev.itemId);
        if (!item) {
          item = { id: ev.itemId, type: ev.itemType, text: ev.delta || '', ts: Date.now(), _streaming: true };
          s.items.push(item);
          renderChat(true);
        } else {
          item.text += ev.delta || '';
          item._streaming = true;
          scheduleStreamingPatch(item);
        }
      } else if (ev.type === 'tool' && ev.item) {
        const idx = s.items.findIndex((x) => x.type === 'tool' && x.toolCallId === ev.item.toolCallId);
        if (idx >= 0) {
          s.items[idx] = ev.item;
          if (!patchToolItemDom(ev.item)) renderChat(true);
        } else {
          s.items.push(ev.item);
          renderChat(true);
        }
        // If this tool call spawned a Swarm, sync LAN Swarm overview silently
        if (ev.item.name === 'swarm') {
          refreshActiveLanSwarmSilent();
          loadDesktopSessions();
          loadLanSessions();
        }
      } else if (ev.type === 'question' && ev.item) {
        const idx = s.items.findIndex((x) => x.type === 'question' && (x.id === ev.item.id || (x.toolCallId && x.toolCallId === ev.item.toolCallId)));
        if (idx >= 0) s.items[idx] = ev.item;
        else s.items.push(ev.item);
        if (ev.attentionState) {
          s.attentionState = ev.attentionState;
          s.hasPendingQuestion = ev.item.status === 'pending';
          updateLanListStatus(ev.sessionId, s.status, ev.attentionState, s.hasPendingQuestion);
        }
        renderChat(true);
        renderTopbar();
        renderActiveTasksPill();
      } else if (ev.type === 'plan' && ev.item) {
        const idx = s.items.findIndex((x) => x.type === 'plan' && x.id === ev.item.id);
        if (idx >= 0) s.items[idx] = ev.item;
        else s.items.push(ev.item);
        if (Array.isArray(ev.steps)) s.steps = ev.steps;
        renderContextBar();
        renderChat(true);
      } else if (ev.type === 'system_message' && ev.item) {
        s.items.push(ev.item);
        renderChat(true);
      } else if (ev.type === 'session_usage' && ev.usage) {
        s.usage = ev.usage;
        renderComposerMeta();
      } else if (ev.type === 'session_meta') {
        if (ev.title && state.activeKind === 'lan') {
          s.title = ev.title;
          updateLanListTitle(ev.sessionId, ev.title);
        }
        if (ev.modeId) s.modeId = ev.modeId;
        if (ev.modelId) s.modelId = ev.modelId;
        if (ev.thoughtLevel) s.thoughtLevel = ev.thoughtLevel;
        if (ev.effectiveModelId) s.effectiveModelId = ev.effectiveModelId;
        if (typeof ev.autoApprove === 'boolean') s.autoApprove = ev.autoApprove;
        if (ev.configOptions) s.configOptions = ev.configOptions;
        if (ev.commands) s.commands = ev.commands;
        if (Array.isArray(ev.steps)) s.steps = ev.steps;
        renderTopbar();
        renderContextBar();
        renderComposerMeta();
        renderSidebar();
      } else if (ev.type === 'turn_done') {
        flushStreamingPatches();
        clearSessionRunning(ev.sessionId);
        s.status = 'idle';
        if (ev.attentionState) s.attentionState = ev.attentionState;
        if (typeof ev.hasPendingQuestion === 'boolean') s.hasPendingQuestion = ev.hasPendingQuestion;
        if (typeof ev.pendingPermissionCount === 'number') s.pendingPermissionCount = ev.pendingPermissionCount;
        for (const it of s.items) {
          if (it._streaming) delete it._streaming;
        }
        if (Array.isArray(ev.hiddenEchoIds) && ev.hiddenEchoIds.length > 0) {
          const hiddenSet = new Set(ev.hiddenEchoIds);
          for (const it of s.items) {
            if (hiddenSet.has(it.id)) it.isQuestionEcho = true;
          }
        }
        playChime('done');
        const doneMs = parseTimestampMs(ev.lastFinishedAt || ev.completedAt) || Date.now();
        const doneIso = new Date(doneMs).toISOString();
        s.updatedAt = doneIso;
        s.lastFinishedAt = doneIso;
        s.completedAt = doneIso;
        const finishedConvId = (state.activeKind === 'desktop' && state.activeDesktop && state.linkedSession?.id === ev.sessionId)
          ? state.activeDesktop.id
          : ev.sessionId;
        recordSessionFinished(finishedConvId, doneMs);
        if (finishedConvId !== ev.sessionId) recordSessionFinished(ev.sessionId, doneMs);
        if (document.visibilityState === 'visible' && document.hasFocus()) {
          markConvRead(finishedConvId, ev.sessionId);
        }
        bumpConversationActivityLocal(ev.sessionId, doneIso);
        const finishedKey = state.activeKind === 'desktop' && state.activeDesktop && state.linkedSession?.id === ev.sessionId
          ? `desktop:${state.activeDesktop.id}`
          : `lan:${ev.sessionId}`;
        renderTopbar();
        renderActiveTasksPill();
        renderComposerState();
        renderChat(true);
        scheduleSidebarRefresh(500);
        loadUsage(false);
        if (!$('rightPane')?.classList.contains('collapsed') && state.rightTab === 'files') {
          loadWorkspaceGitStatus(getActiveGitCwd(), true);
        }
        // Auto-drain queued follow-up message only for the finished session (unless paused by Stop)
        setTimeout(() => drainMessageQueueForTarget(finishedKey), 220);
      }
    } else if (ev.type === 'turn_done') {
      clearSessionRunning(ev.sessionId);
      const doneMs = parseTimestampMs(ev.lastFinishedAt || ev.completedAt) || Date.now();
      const doneIso = new Date(doneMs).toISOString();
      recordSessionFinished(ev.sessionId, doneMs);
      const linkedDesk = (state.desktopSessions || []).find((c) => c.id === ev.sessionId || c.linkedLanSessionId === ev.sessionId);
      if (linkedDesk) {
        linkedDesk.lastFinishedAt = doneIso;
        linkedDesk.completedAt = doneIso;
        recordSessionFinished(linkedDesk.id, doneMs);
      }
      playChime('done');
      showToast(ev.hasPendingQuestion ? '后台会话等待确认' : '后台会话已完成');
      if (ev.attentionState) updateLanListStatus(ev.sessionId, 'idle', ev.attentionState, ev.hasPendingQuestion);
      bumpConversationActivityLocal(ev.sessionId, doneIso);
      renderActiveTasksPill();
      renderSidebar();
      scheduleSidebarRefresh(500);
    }
  }
}

const STREAM_THROTTLE_MS = 65;
const pendingStreamItems = new Map();
let streamPatchTimer = null;
let streamPatchRaf = 0;

function flushStreamingPatches() {
  if (streamPatchTimer) {
    clearTimeout(streamPatchTimer);
    streamPatchTimer = null;
  }
  if (streamPatchRaf) {
    cancelAnimationFrame(streamPatchRaf);
    streamPatchRaf = 0;
  }
  if (!pendingStreamItems.size) return;
  const batch = Array.from(pendingStreamItems.values());
  pendingStreamItems.clear();
  let needsFullRender = false;
  for (const item of batch) {
    if (!patchStreamingItemDom(item)) needsFullRender = true;
  }
  if (needsFullRender) renderChat(true);
  else handleAutoScrollOnNewContent();
}

function scheduleStreamingPatch(item) {
  if (!item?.id) return;
  pendingStreamItems.set(item.id, item);
  if (streamPatchTimer || streamPatchRaf) return;
  streamPatchTimer = setTimeout(() => {
    streamPatchTimer = null;
    streamPatchRaf = requestAnimationFrame(() => {
      streamPatchRaf = 0;
      flushStreamingPatches();
    });
  }, STREAM_THROTTLE_MS);
}

const pendingBtwChunks = new Map();
let btwChunkTimer = null;
let btwChunkRaf = 0;

function flushBtwChunkRender(onlyBtwId = null) {
  if (!onlyBtwId) {
    if (btwChunkTimer) { clearTimeout(btwChunkTimer); btwChunkTimer = null; }
    if (btwChunkRaf) { cancelAnimationFrame(btwChunkRaf); btwChunkRaf = 0; }
  }
  if (!pendingBtwChunks.size) return;
  const entries = onlyBtwId
    ? (pendingBtwChunks.has(onlyBtwId) ? [[onlyBtwId, pendingBtwChunks.get(onlyBtwId)]] : [])
    : Array.from(pendingBtwChunks.entries());
  for (const [id] of entries) pendingBtwChunks.delete(id);
  for (const [btwId, key] of entries) {
    const card = getBtwEntriesForKey(key).find((b) => b.btwId === btwId);
    if (!card) continue;
    const bodyEl = document.getElementById(`btw-md-${card.btwId}`);
    if (bodyEl) {
      bodyEl.innerHTML = renderMarkdown(card.text || '');
      scrollRightBtwBottom();
    } else if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw' && key === getCurrentTargetKey()) {
      renderRightPane();
      scrollRightBtwBottom();
    }
  }
}

function scheduleBtwChunkRender(key, btwId) {
  if (!btwId) return;
  pendingBtwChunks.set(btwId, key);
  if (btwChunkTimer || btwChunkRaf) return;
  btwChunkTimer = setTimeout(() => {
    btwChunkTimer = null;
    btwChunkRaf = requestAnimationFrame(() => {
      btwChunkRaf = 0;
      flushBtwChunkRender();
    });
  }, STREAM_THROTTLE_MS);
}

function patchStreamingItemDom(item) {
  if (item.type === 'assistant') {
    const el = document.getElementById(`asst-md-${item.id}`);
    if (el) {
      el.innerHTML = renderMarkdown(item.text || '');
      return true;
    }
  } else if (item.type === 'thought') {
    const el = document.getElementById(`th-body-${item.id}`);
    const lenEl = document.getElementById(`th-len-${item.id}`);
    if (el) {
      el.textContent = item.text || '';
      const charCount = (item.text || '').length;
      if (lenEl) lenEl.textContent = `${charCount} 字`;
      const grp = el.closest('.step-group');
      const grpSum = grp?.querySelector('.step-group-summary');
      if (grpSum && grpSum.dataset.liveThoughtId === item.id) {
        grpSum.textContent = `正在思考... (${charCount} 字)`;
      }
      return true;
    }
  }
  return false;
}

function patchToolItemDom(item) {
  const stEl = document.getElementById(`tc-st-${item.id}`);
  const bodyEl = document.getElementById(`tc-body-${item.id}`);
  if (!stEl || !bodyEl) return false;
  const st = item.status || 'completed';
  const stLabel = item.autoApproved
    ? '已自动放行'
    : st === 'completed' ? '完成' : st === 'in_progress' ? '运行中' : st === 'pending' ? '待审批' : st;
  stEl.className = `tool-status ${st}`;
  stEl.textContent = stLabel;
  const argsStr = item.args ? (typeof item.args === 'string' ? item.args : JSON.stringify(item.args, null, 2)) : '';
  const outStr = item.output ? `\n--- 输出 ---\n${item.output}` : '';
  bodyEl.textContent = (argsStr + outStr).trim() || '(无详情)';
  const grp = stEl.closest('.step-group');
  if (grp && st !== 'in_progress' && st !== 'pending') {
    // Let outer summary badge refresh cleanly once tool settles
    return false;
  }
  return true;
}

function updateLanListStatus(sessionId, status, attentionState = '', hasPendingQuestion = null) {
  const hit = state.lanSessions.find((s) => s.sessionId === sessionId);
  if (hit) {
    if (status) hit.status = status;
    if (typeof hasPendingQuestion === 'boolean') hit.hasPendingQuestion = hasPendingQuestion;
    if (attentionState) {
      hit.attentionState = attentionState;
    } else if (status === 'awaiting_permission') {
      hit.attentionState = 'awaiting_permission';
    } else if (status === 'running') {
      hit.attentionState = 'running';
    } else {
      hit.attentionState = hit.hasPendingQuestion ? 'awaiting_confirm' : 'idle';
    }
    renderSidebar();
    renderActiveTasksPill();
  }
}

function updateLanListTitle(sessionId, title) {
  const clean = String(title || '').trim();
  if (!clean) return;
  const hit = state.lanSessions.find((s) => s.sessionId === sessionId);
  if (hit && hit.title !== clean) {
    hit.title = clean;
    renderSidebar();
  }
}

// --- Data Loading ---
async function loadSettings() {
  const data = await api('/api/settings');
  state.config = data.config;
  state.devices = data.devices || [];
  state.network = data.network || null;
  state.showDispatchButton = Boolean(state.config?.showDispatchButton);
  state.newSessionRoute = ['auto', 'desktop', 'lan'].includes(state.config?.newSessionRoute) ? state.config.newSessionRoute : 'auto';
  state.desktopSendMode = state.config?.desktopSendMode === 'dispatch' ? 'dispatch' : 'handoff';
  state.runningSendPolicy = state.config?.runningSendPolicy === 'interrupt' ? 'interrupt' : 'queue';
  applyModelCatalogPayload(data);
  if (!state.pendingModelId && state.config?.defaultModel) {
    state.pendingModelId = state.config.defaultModel;
  }
  if (!state.pendingThoughtLevel && state.config?.defaultThoughtLevel) {
    state.pendingThoughtLevel = state.config.defaultThoughtLevel;
  }
  if (!state.fsPath) state.fsPath = state.config.defaultCwd || '/';
  renderDispatchBtnVisibility();
  renderQuickCommands();
  renderComposerMeta();
  renderComposerState();
}

function renderDispatchBtnVisibility() {
  const btn = $('dispatchDesktopBtn');
  if (!btn) return;
  btn.classList.toggle('hidden', !state.showDispatchButton);
}

async function loadLanSessions() {
  try {
    const data = await api('/api/sessions');
    state.lanSessions = data.sessions || [];
    if (state.activeKind === 'lan' && state.activeSession) {
      const hit = state.lanSessions.find((x) => x.sessionId === state.activeSession.id);
      if (hit) {
        if (hit.title && hit.title !== state.activeSession.title && !/^新对话|^\(未命名会话\)/.test(hit.title)) {
          state.activeSession.title = hit.title;
          state.activeSession.originalTitle = hit.originalTitle || '';
          renderTopbar();
        }
        state.activeSession.pinned = Boolean(hit.pinned);
        state.activeSession.starred = Boolean(hit.starred);
        state.activeSession.archived = Boolean(hit.archived);
      }
    }
    if (Array.isArray(data.pendingPermissions)) {
      state.pendingPermissions = data.pendingPermissions;
      renderPermissions();
    }
    syncRunningTransitions(buildUnifiedConversations());
    renderSidebar();
    renderActiveTasksPill();
  } catch {}
}

async function loadDesktopSessions() {
  const seq = ++desktopListSeq;
  try {
    const includeArchived = state.filterMode === 'archived' ? '1' : '0';
    const q = state.searchQuery.trim();
    const qs = new URLSearchParams({ limit: '160', archived: includeArchived });
    if (q) qs.set('q', q);
    const data = await api(`/api/desktop/conversations?${qs.toString()}`);
    if (seq !== desktopListSeq) return;
    state.desktopSessions = data.conversations || [];
    state.desktopProjects = data.projects || [];
    state.bridgeOnline = Boolean(data.bridgeOnline);
    syncRunningTransitions(buildUnifiedConversations());
    renderSidebar();
    renderActiveTasksPill();
  } catch {}
}

async function loadDesktopBridgeStatus(force = false) {
  try {
    state.desktopBridge = await api(`/api/desktop/bridge/status${force ? '?force=1' : ''}`);
    state.bridgeOnline = Boolean(state.desktopBridge?.online);
  } catch {
    state.desktopBridge = { configured: false, online: false };
    state.bridgeOnline = false;
  }
  return state.desktopBridge;
}

let usageRefreshDebounce = null;
let usageTimersStarted = false;

function ensureUsageTimers() {
  if (usageTimersStarted) return;
  usageTimersStarted = true;
  // Gentle foreground polling every 5 minutes
  setInterval(() => {
    if (state.authenticated && document.visibilityState === 'visible') {
      loadUsage(false);
    }
  }, 5 * 60 * 1000);
  // Local 60s countdown tick (zero network request)
  setInterval(() => {
    if (state.authenticated && state.usage?.rows?.length) {
      renderQuotaMini();
      if (state.quotaTipsOpen) renderQuotaTips();
    }
  }, 60 * 1000);
}

function scheduleUsageRefresh(force = false) {
  if (!state.authenticated) return;
  if (!force && Date.now() - state.usageLoadedAt < 60 * 1000) return;
  clearTimeout(usageRefreshDebounce);
  usageRefreshDebounce = setTimeout(() => {
    if (state.authenticated && document.visibilityState === 'visible') {
      loadUsage(force);
    }
  }, 3500);
}

async function loadUsage(force = false) {
  if (state.usageLoading && !force) return;
  ensureUsageTimers();
  state.usageLoading = true;
  if (state.quotaTipsOpen) renderQuotaTips();
  try {
    state.usage = await api(`/api/usage${force ? '?force=1' : ''}`);
    state.usageLoadedAt = Date.now();
  } catch {
    // keep previous snapshot on transient failure
  } finally {
    state.usageLoading = false;
    renderQuotaMini();
    if (state.quotaTipsOpen) renderQuotaTips();
    if (state.modelPopoverOpen) renderModelPopover();
  }
}

function isSwarmCurrentlyLive(swarm) {
  if (!swarm) return false;
  if (typeof swarm.isLive === 'boolean') return swarm.isLive;
  return Number(swarm.activeWorkers || 0) > 0;
}

async function openLanSession(sessionId, cwd = '', { resetStack = true } = {}) {
  saveCurrentDraft();
  const navSeq = ++activeNavSeq;
  closeMobileDrawers();
  showToast('正在加载会话...', 3000);
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}?cwd=${encodeURIComponent(cwd)}`);
    if (navSeq !== activeNavSeq) return false;
    hideToast();
    const listHit = state.lanSessions.find((x) => x.sessionId === sessionId);
    const sess = data.session;
    if (listHit) {
      sess.pinned = Boolean(listHit.pinned);
      sess.starred = Boolean(listHit.starred);
      sess.archived = Boolean(listHit.archived);
      if (listHit.title) sess.title = listHit.title;
    }
    state.activeKind = 'lan';
    state.activeSession = sess;
    state.activeDesktop = null;
    state.newDraft = null;
    state.incomingHandoff = null;
    state.linkedSession = null;
    if (resetStack) state.desktopNavStack = [];
    state.stoppedByUser = false;
    state.sessionMoreOpen = false;
    state.stepsBannerOpen = false;
    // P0-1: Always open into Chat view by default; user clicks topbar Swarm capsule explicitly
    state.lanViewMode = 'chat';
    state.swarmSubTab = 'board';
    state.chatVisibleLimit = 40;
    state.fsPath = sess.cwd || state.fsPath;
    if (state.fsPath !== state.gitStatusCwd) {
      state.gitStatus = null;
      state.gitStatusCwd = '';
    }
    state.userScrolledUp = false;
    markConvRead(sess.id);
    if (sess.status === 'running' || sess.status === 'awaiting_permission') {
      markSessionRunning(sess.id, Date.parse(sess.updatedAt || ''));
    }
    if (Array.isArray(sess.configOptions) && sess.configOptions.some((o) => o.id === 'model')) {
      mergeKnownConfigOptions(sess.configOptions);
    }
    sfx.pageSwitch();
    renderAll();
    triggerStagePush($('chatInner'));
    restoreCurrentDraft();
    closeChatSearch(false);
    scrollToBottom(true);
    loadBtwThreadForCurrent();
    if (!$('rightPane').classList.contains('collapsed')) {
      if (state.rightTab === 'files') {
        loadFsDir(state.fsPath);
        loadWorkspaceGitStatus(state.fsPath || getActiveGitCwd(), true);
      } else {
        renderRightPane();
      }
    }
    return true;
  } catch (err) {
    if (navSeq === activeNavSeq) showToast(err.message, 3500);
    return false;
  }
}

function predictNewTaskRouteLocal({ cwd = '', projectId = '', projectName = '' } = {}) {
  const mode = state.newSessionRoute || 'auto';
  const norm = (p) => String(p || '').replace(/\/+$/, '');
  const targetCwd = norm(cwd);
  let matched = null;
  if (projectId && projectId !== 'default-cli-project') {
    matched = (state.desktopProjects || []).find((p) => p.id === projectId) || null;
  }
  if (!matched && targetCwd) {
    let bestPrefix = null;
    for (const p of state.desktopProjects || []) {
      if (!p.workspacePath || p.id === 'default-cli-project' || p.id === 'outside-of-project') continue;
      const pws = norm(p.workspacePath);
      if (targetCwd === pws) {
        matched = p;
        break;
      }
      if (targetCwd.startsWith(pws + '/')) {
        if (!bestPrefix || pws.length > norm(bestPrefix.workspacePath).length) bestPrefix = p;
      }
    }
    if (!matched) matched = bestPrefix;
  }
  const online = Boolean(state.bridgeOnline);
  const displayProj = matched?.name || projectName || (targetCwd ? targetCwd.split('/').filter(Boolean).pop() : '') || '默认工作区';

  if (mode === 'lan') {
    return {
      target: 'lan',
      reason: 'user_lan_mode',
      reasonLabel: '本地引擎 · 设置固定',
      bridgeOnline: online,
      matchedProjectId: matched?.id || '',
      matchedProjectName: displayProj,
    };
  }
  if (!online) {
    return {
      target: 'lan',
      reason: 'desktop_offline',
      reasonLabel: '本地引擎 · 桌面端离线',
      bridgeOnline: false,
      matchedProjectId: matched?.id || '',
      matchedProjectName: displayProj,
    };
  }
  if (mode === 'desktop') {
    return {
      target: 'desktop',
      reason: matched ? 'desktop_project_matched' : 'desktop_forced_online',
      reasonLabel: matched ? `同步桌面端 · ${matched.name}` : '同步桌面端 · 未归属项目',
      bridgeOnline: true,
      matchedProjectId: matched?.id || '',
      matchedProjectName: matched?.name || '未归属项目',
    };
  }
  if (projectId === 'default-cli-project') {
    return {
      target: 'lan',
      reason: 'cli_project',
      reasonLabel: '本地引擎 · CLI 专属分组',
      bridgeOnline: true,
      matchedProjectId: '',
      matchedProjectName: 'CLI 会话',
    };
  }
  if (matched) {
    return {
      target: 'desktop',
      reason: 'desktop_project_matched',
      reasonLabel: `同步桌面端 · ${matched.name}`,
      bridgeOnline: true,
      matchedProjectId: matched.id,
      matchedProjectName: matched.name,
    };
  }
  return {
    target: 'lan',
    reason: 'unmapped_workspace',
    reasonLabel: '本地引擎 · 未绑定桌面项目',
    bridgeOnline: true,
    matchedProjectId: '',
    matchedProjectName: displayProj,
  };
}

async function startNewTaskDraft({
  cwd = '',
  projectId = '',
  projectName = '',
  forceDraft = false,
  initialPrompt = null,
  handoff = null,
} = {}) {
  saveCurrentDraft();
  const targetCwd = cwd || state.config?.defaultCwd || '/';
  if (!forceDraft && state.newSessionRoute === 'lan') {
    return createLanSession(targetCwd);
  }
  const navSeq = ++activeNavSeq;
  closeMobileDrawers();
  closeModal();
  const initial = predictNewTaskRouteLocal({ cwd: targetCwd, projectId, projectName });
  const draftSeq = Date.now();
  state.activeKind = 'draft';
  state.activeSession = null;
  state.activeDesktop = null;
  state.linkedSession = null;
  state.incomingHandoff = handoff || null;
  state.desktopNavStack = [];
  state.stoppedByUser = false;
  state.sessionMoreOpen = false;
  state.stepsBannerOpen = false;
  state.fsPath = targetCwd;
  state.userScrolledUp = false;
  state.newDraft = {
    seq: draftSeq,
    cwd: targetCwd,
    projectId: projectId || initial.matchedProjectId || '',
    projectName: projectName || initial.matchedProjectName || '',
    target: initial.target,
    reason: initial.reason,
    reasonLabel: initial.reasonLabel,
    bridgeOnline: initial.bridgeOnline,
    matchedProjectId: initial.matchedProjectId || '',
    matchedProjectName: initial.matchedProjectName || '',
    manualOverride: false,
  };
  renderAll();
  if (typeof initialPrompt === 'string') {
    $('promptInput').value = initialPrompt;
    saveCurrentDraft();
    autoResizeTextarea();
  } else {
    restoreCurrentDraft();
  }
  $('promptInput').focus();

  try {
    const qs = new URLSearchParams({
      cwd: targetCwd,
      projectId: projectId || '',
      preferred: state.newSessionRoute || 'auto',
    });
    const info = await api(`/api/new-session/route?${qs.toString()}`);
    if (navSeq !== activeNavSeq) return;
    state.bridgeOnline = Boolean(info.bridgeOnline);
    if (state.activeKind === 'draft' && state.newDraft?.seq === draftSeq) {
      state.newDraft.bridgeOnline = Boolean(info.bridgeOnline);
      state.newDraft.matchedProjectId = info.matchedProjectId || state.newDraft.matchedProjectId;
      state.newDraft.matchedProjectName = info.matchedProjectName || state.newDraft.matchedProjectName;
      if (!state.newDraft.manualOverride) {
        state.newDraft.target = info.target === 'desktop' ? 'desktop' : 'lan';
        state.newDraft.reason = info.reason || '';
        state.newDraft.reasonLabel = info.reasonLabel || state.newDraft.reasonLabel;
      }
      renderTopbar();
      renderChat(false);
      renderComposerMeta();
    }
  } catch {}
}

function toggleDraftRouteTarget() {
  if (state.activeKind !== 'draft' || !state.newDraft) return;
  const d = state.newDraft;
  if (d.target === 'desktop') {
    d.target = 'lan';
    d.manualOverride = true;
    d.reason = 'manual_override';
    d.reasonLabel = '本地引擎 · 仅本次';
    sfx.tap();
    renderTopbar();
    renderChat(false);
    renderComposerMeta();
    return;
  }
  if (!d.bridgeOnline && !state.bridgeOnline) {
    sfx.error();
    showToast('桌面端当前离线，打开宿主机桌面端后即可同步创建', 3200);
    return;
  }
  d.target = 'desktop';
  d.manualOverride = true;
  d.reason = 'manual_override';
  d.reasonLabel = d.matchedProjectName ? `同步桌面端 · ${d.matchedProjectName}` : '同步桌面端 · 未归属项目';
  sfx.tap();
  renderTopbar();
  renderChat(false);
  renderComposerMeta();
}

async function createLanSession(cwd, opts = {}) {
  saveCurrentDraft();
  const navSeq = ++activeNavSeq;
  closeMobileDrawers();
  closeModal();
  showToast('正在启动新会话...', 2000);
  try {
    const modelId = opts.modelId || state.pendingModelId || state.config?.defaultModel || undefined;
    const thoughtLevel = opts.thoughtLevel || state.pendingThoughtLevel || state.config?.defaultThoughtLevel || undefined;
    const data = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ cwd, modelId, thoughtLevel }),
    });
    if (navSeq !== activeNavSeq) return false;
    hideToast();
    state.activeKind = 'lan';
    state.activeSession = data.session;
    state.activeDesktop = null;
    state.newDraft = null;
    state.incomingHandoff = null;
    state.linkedSession = null;
    state.desktopNavStack = [];
    state.stoppedByUser = false;
    state.sessionMoreOpen = false;
    state.stepsBannerOpen = false;
    state.lanViewMode = 'chat';
    state.chatVisibleLimit = 40;
    state.fsPath = data.session.cwd;
    state.userScrolledUp = false;
    if (Array.isArray(data.session.configOptions) && data.session.configOptions.some((o) => o.id === 'model')) {
      mergeKnownConfigOptions(data.session.configOptions);
    }
    sfx.success();
    await loadLanSessions();
    if (navSeq !== activeNavSeq) return false;
    renderAll();
    triggerStagePush($('chatInner'));
    restoreCurrentDraft();
    loadBtwThreadForCurrent();
    $('promptInput').focus();
    return true;
  } catch (err) {
    if (navSeq === activeNavSeq) {
      sfx.error();
      showToast(err.message, 4000);
    }
    return false;
  }
}

async function openDesktopConversation(convId, { silent = false, resetStack = true, pushCurrent = false } = {}) {
  saveCurrentDraft();
  const navSeq = ++activeNavSeq;
  closeMobileDrawers();
  let pushedEntry = null;
  if (pushCurrent) {
    if (state.activeKind === 'desktop' && state.activeDesktop && state.activeDesktop.id !== convId) {
      pushedEntry = {
        kind: 'desktop',
        id: state.activeDesktop.id,
        cwd: state.activeDesktop.workspacePath || '',
        title: state.activeDesktop.title || '桌面会话',
      };
    } else if (state.activeKind === 'lan' && state.activeSession && state.activeSession.id !== convId) {
      pushedEntry = {
        kind: 'lan',
        id: state.activeSession.id,
        cwd: state.activeSession.cwd || '',
        title: state.activeSession.title || 'LAN Swarm',
      };
    }
  }

  try {
    const data = await api(`/api/desktop/conversations/${encodeURIComponent(convId)}?includeLinked=1`);
    if (navSeq !== activeNavSeq) return false;
    if (pushedEntry) {
      state.desktopNavStack.push(pushedEntry);
    } else if (resetStack) {
      state.desktopNavStack = [];
    }
    state.activeKind = 'desktop';
    state.activeDesktop = data.conversation;
    state.linkedSession = data.linkedSession || null;
    state.activeSession = null;
    state.newDraft = null;
    state.incomingHandoff = null;
    state.stoppedByUser = false;
    state.sessionMoreOpen = false;
    state.stepsBannerOpen = false;
    // P0-1: Always open into Chat view by default; user clicks topbar Swarm capsule explicitly
    state.desktopViewMode = 'chat';
    state.swarmSubTab = 'board';
    state.chatVisibleLimit = 40;
    state.userScrolledUp = false;
    markConvRead(data.conversation.id, data.linkedSession?.id || data.conversation.linkedLanSessionId || '');
    if (state.linkedSession && (state.linkedSession.status === 'running' || state.linkedSession.status === 'awaiting_permission')) {
      markSessionRunning(state.linkedSession.id, Date.parse(state.linkedSession.updatedAt || ''));
    } else if (data.conversation.isActive || data.conversation.status === 'running') {
      markSessionRunning(data.conversation.id, Date.parse(data.conversation.updatedAt || ''));
    }
    if (Array.isArray(state.linkedSession?.configOptions) && state.linkedSession.configOptions.some((o) => o.id === 'model')) {
      mergeKnownConfigOptions(state.linkedSession.configOptions);
    } else if (data.conversation.model) {
      // Sync bottom model selector to the desktop conversation's actual model!
      const parsed = parseCompositeModelId(data.conversation.model);
      if (parsed.modelId) state.pendingModelId = parsed.modelId;
      if (parsed.thoughtLevel) state.pendingThoughtLevel = parsed.thoughtLevel;
    }
    // Auto-bind right Files panel workspace to this desktop conversation's real project directory
    if (data.conversation.workspacePath) {
      state.fsPath = data.conversation.workspacePath;
      state.fsListing = null;
      if (state.fsPath !== state.gitStatusCwd) {
        state.gitStatus = null;
        state.gitStatusCwd = '';
      }
    }
    if (!silent) sfx.pageSwitch();
    renderAll();
    if (!silent) triggerStagePush($('chatInner'));
    restoreCurrentDraft();
    closeChatSearch(false);
    scrollToBottom(true);
    loadBtwThreadForCurrent();
    if (!$('rightPane').classList.contains('collapsed')) {
      if (state.rightTab === 'files' && state.fsPath) {
        loadFsDir(state.fsPath);
        loadWorkspaceGitStatus(state.fsPath, true);
      } else {
        renderRightPane();
      }
    }
    return true;
  } catch (err) {
    if (!silent && navSeq === activeNavSeq) showToast(err.message, 3500);
    return false;
  }
}

function computeDesktopItemsSig(conv, linked) {
  const items = conv?.items || [];
  const last = items[items.length - 1];
  const lItems = linked?.items || [];
  const lLast = lItems[lItems.length - 1];
  return `${items.length}:${last?.id || ''}:${last?.status || ''}:${(last?.text || '').length}:${(last?.answers || []).join('|')}:${conv?.swarm?.boardCount || 0}|${lItems.length}:${lLast?.id || ''}:${(lLast?.text || '').length}`;
}

async function refreshActiveDesktopSilent({ forceLinked = false } = {}) {
  if (state.activeKind !== 'desktop' || !state.activeDesktop) return;
  try {
    const convId = state.activeDesktop.id;
    const prevSig = computeDesktopItemsSig(state.activeDesktop, state.linkedSession);
    const needLinked = forceLinked || Boolean(state.linkedSession);
    const data = await api(`/api/desktop/conversations/${encodeURIComponent(convId)}${needLinked ? '?includeLinked=1' : ''}`);
    if (state.activeKind !== 'desktop' || state.activeDesktop?.id !== convId) return;
    state.activeDesktop = data.conversation;
    const isLinkedBusy = state.linkedSession && (state.linkedSession.status === 'running' || state.linkedSession.status === 'awaiting_permission');
    if (forceLinked) {
      state.linkedSession = data.linkedSession || null;
    } else if (!isLinkedBusy && data.linkedSession) {
      state.linkedSession = data.linkedSession;
    }
    const nextSig = computeDesktopItemsSig(state.activeDesktop, state.linkedSession);
    renderTopbar();
    renderContextBar();
    if (nextSig !== prevSig || forceLinked) {
      renderComposerState();
      renderPermissions();
      renderChat(true);
    }
    if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'artifacts') {
      renderRightPane();
    }
  } catch {}
}

async function refreshActiveLanSilent() {
  if (state.activeKind !== 'lan' || !state.activeSession) return;
  try {
    const sessId = state.activeSession.id;
    const cwd = state.activeSession.cwd || '';
    const res = await api(`/api/sessions/${encodeURIComponent(sessId)}?cwd=${encodeURIComponent(cwd)}`);
    if (!res?.session || state.activeKind !== 'lan' || state.activeSession?.id !== sessId) return;
    const next = res.session;
    if (!next.title && state.activeSession.title) next.title = state.activeSession.title;
    next.pinned = Boolean(state.activeSession.pinned || next.pinned);
    next.starred = Boolean(state.activeSession.starred || next.starred);
    next.archived = Boolean(state.activeSession.archived || next.archived);
    state.activeSession = next;
    renderTopbar();
    renderContextBar();
    renderComposerState();
    renderPermissions();
    renderChat(true);
  } catch {}
}

async function refreshActiveLanSwarmSilent() {
  if (state.activeKind !== 'lan' || !state.activeSession) return;
  const sessId = state.activeSession.id;
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(sessId)}/swarm`);
    if (state.activeKind !== 'lan' || state.activeSession?.id !== sessId) return;
    if (res?.swarm) {
      const hadSwarm = Boolean(state.activeSession.swarm);
      state.activeSession.swarm = res.swarm;
      renderContextBar();
      renderTopbar();
      if (state.lanViewMode === 'swarm' || !hadSwarm) {
        renderChat(true);
      }
      if (!$('rightPane')?.classList.contains('collapsed') && state.rightTab === 'subagents') {
        renderRightPane();
      }
    }
  } catch {}
}

// --- Rendering ---
function renderAll() {
  renderSidebar();
  renderTopbar();
  renderActiveTasksPill();
  renderPermissions();
  renderContextBar();
  renderChat(false);
  syncBtwTriggerUi();
  renderHandoffBanner();
  renderQueueStrip();
  renderComposerMeta();
  renderComposerState();
  renderQuotaMini();
  renderPeerSwitchPill();
}

function matchProjectForCwd(cwd) {
  if (!cwd) return null;
  const norm = String(cwd).replace(/\/+$/, '');
  let best = null;
  for (const p of state.desktopProjects || []) {
    const wp = String(p.workspacePath || '').replace(/\/+$/, '');
    if (!wp) continue;
    if (norm === wp || norm.startsWith(`${wp}/`)) {
      if (!best || wp.length > (best.workspacePath || '').length) {
        best = p;
      }
    }
  }
  return best;
}

function buildUnifiedConversations() {
  const lanStatusMap = new Map();
  for (const s of state.lanSessions || []) {
    lanStatusMap.set(s.sessionId, s);
  }

  const seenIds = new Set();
  const unified = [];
  for (const c of state.desktopSessions || []) {
    seenIds.add(c.id);
    const sameIdLan = lanStatusMap.get(c.id);
    const linked = c.linkedLanSessionId ? lanStatusMap.get(c.linkedLanSessionId) : null;
    const lanHit = sameIdLan || linked;
    const linkedPerm = Boolean(lanHit && lanHit.status === 'awaiting_permission');
    const linkedBusy = Boolean(lanHit && (lanHit.status === 'running' || lanHit.status === 'awaiting_permission'));
    const isActive = Boolean(c.isActive || linkedBusy);
    const hasPendingQuestion = Boolean(lanHit ? (lanHit.hasPendingQuestion || (!linkedBusy && c.hasPendingQuestion)) : c.hasPendingQuestion);
    const attentionState = linkedPerm
      ? 'awaiting_permission'
      : isActive
        ? 'running'
        : hasPendingQuestion
          ? 'awaiting_confirm'
          : (c.attentionState || 'idle');
    const isSwarmLive = Boolean(c.hasSwarm && (isActive || c.swarmSummary?.isLive));
    const latestActivity = newerIso(
      c.lastActivityAt || c.updatedAt,
      lanHit ? (lanHit.lastActivityAt || lanHit.updatedAt) : '',
    );
    const latestFinished = newerIso(
      c.lastFinishedAt || c.completedAt || '',
      lanHit ? (lanHit.lastFinishedAt || lanHit.completedAt || '') : '',
    );
    const lastActivityMs = Math.max(
      Number(c.lastActivityMs || 0),
      Number(lanHit?.lastActivityMs || 0),
      parseTimestampMs(latestActivity || c.updatedAt),
    );
    const resolvedModel = (lanHit?.modelId || c.model || '');
    unified.push({
      ...c,
      _kind: 'desktop',
      model: resolvedModel,
      updatedAt: latestActivity || c.updatedAt,
      lastActivityAt: latestActivity || c.updatedAt,
      lastActivityMs,
      lastFinishedAt: latestFinished || c.lastFinishedAt || '',
      completedAt: latestFinished || c.completedAt || '',
      pendingPermissionCount: Number(lanHit?.pendingPermissionCount || c.pendingPermissionCount || (linkedPerm ? 1 : 0)),
      isActive,
      hasPendingQuestion,
      attentionState,
      status: linkedPerm ? 'awaiting_permission' : isActive ? 'running' : 'idle',
      isSwarmLive,
      linkedBusy,
    });
  }

  const q = state.searchQuery.trim().toLowerCase();
  for (const s of state.lanSessions || []) {
    // Hide handoff-linked LAN sessions & CLI swarms already aggregated in desktopSessions so ZERO duplicates appear
    if (s.linkedDesktopId || seenIds.has(s.sessionId)) continue;
    const matchedProj = matchProjectForCwd(s.cwd);
    const folderName = s.cwd ? s.cwd.split('/').filter(Boolean).pop() || '/' : '未归属项目';
    const projId = matchedProj ? matchedProj.id : (s.cwd ? `lan:${s.cwd}` : 'outside-of-project');
    const projName = matchedProj ? matchedProj.name : folderName;
    const workspacePath = matchedProj?.workspacePath || s.cwd || '';
    const title = s.title || '(未命名会话)';
    if (q) {
      const hay = `${title} ${s.originalTitle || ''} ${projName} ${s.cwd || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const isActive = s.status === 'running' || s.status === 'awaiting_permission';
    const hasPendingQuestion = Boolean(s.hasPendingQuestion);
    const attentionState = s.status === 'awaiting_permission'
      ? 'awaiting_permission'
      : s.status === 'running'
        ? 'running'
        : (s.attentionState === 'awaiting_confirm' || hasPendingQuestion)
          ? 'awaiting_confirm'
          : 'idle';
    const hasSwarm = Boolean(s.hasSwarm);
    const isSwarmLive = Boolean(hasSwarm && (isActive || s.swarmSummary?.isLive));
    unified.push({
      id: s.sessionId,
      _kind: 'lan',
      title,
      originalTitle: s.originalTitle || '',
      cwd: s.cwd || '',
      projectId: projId,
      projectName: projName,
      workspacePath,
      updatedAt: s.lastActivityAt || s.updatedAt,
      lastActivityAt: s.lastActivityAt || s.updatedAt,
      lastActivityMs: Math.max(Number(s.lastActivityMs || 0), parseTimestampMs(s.lastActivityAt || s.updatedAt)),
      lastFinishedAt: s.lastFinishedAt || s.completedAt || '',
      completedAt: s.completedAt || s.lastFinishedAt || '',
      pendingPermissionCount: Number(s.pendingPermissionCount || (s.status === 'awaiting_permission' ? 1 : 0)),
      createdAt: s.createdAt || s.updatedAt,
      lastUserInputTime: s.lastActivityAt || s.updatedAt,
      pinned: Boolean(s.pinned),
      starred: Boolean(s.starred),
      archived: Boolean(s.archived),
      hasSwarm,
      swarmSummary: s.swarmSummary || null,
      isSwarmLive,
      isActive,
      hasPendingQuestion,
      attentionState,
      status: s.status || 'idle',
      model: s.modelId || '',
    });
  }

  return unified;
}

function renderActiveTasksPill() {
  const pill = $('activeTasksPill');
  const now = Date.now();
  const all = buildUnifiedConversations().filter((c) => !c.archived);
  const permCount = all.filter((c) => getConvAttention(c) === 'awaiting_permission').length;
  const confirmCount = all.filter((c) => getConvAttention(c) === 'awaiting_confirm').length;
  const runCount = all.filter((c) => getConvAttention(c) === 'running').length;
  const recentDoneCount = all.filter((c) => isConvRecentlyFinishedUnread(c, now)).length;
  const total = permCount + confirmCount + runCount + recentDoneCount;

  const chip = $('filterRunningChip');
  if (chip) {
    chip.textContent = total > 0 ? `进行中 ${total}` : '进行中';
  }

  if (total === 0) {
    pill.classList.add('hidden');
    return;
  }
  pill.classList.remove('hidden');
  pill.classList.remove('live', 'warn', 'confirm', 'done-unread');

  const parts = [];
  if (permCount > 0) parts.push(`${permCount} 待审批`);
  if (confirmCount > 0) parts.push(`${confirmCount} 待确认`);
  if (runCount > 0) parts.push(`${runCount} 运行中`);
  if (recentDoneCount > 0) parts.push(`${recentDoneCount} 刚完成`);

  let dotCls = 'running';
  if (permCount > 0) {
    pill.classList.add('warn');
    dotCls = 'awaiting_permission';
  } else if (confirmCount > 0) {
    pill.classList.add('confirm');
    dotCls = 'awaiting_confirm';
  } else if (runCount > 0) {
    pill.classList.add('live');
    dotCls = 'running';
  } else {
    pill.classList.add('done-unread');
    dotCls = 'recent_done';
  }
  pill.innerHTML = `<span class="dot ${dotCls}"></span><span>${parts.join(' · ')}</span>`;
}

function sortDesktopList(list) {
  const mode = SORT_LABELS[state.sortMode] ? state.sortMode : 'active_pinned_updated';
  const now = Date.now();
  const prevOrder = state.lastSidebarOrder;
  const JITTER_MS = 3000;
  return [...list].sort((a, b) => {
    if (mode === 'active_pinned_updated' || mode === 'pinned_updated') {
      const ap = a.pinned ? 1 : 0;
      const bp = b.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
    }
    if (mode === 'active_pinned_updated') {
      const aTier = getConvEffectiveTier(a, now);
      const bTier = getConvEffectiveTier(b, now);
      if (aTier !== bTier) return aTier - bTier;
    }
    const ta = getConvActivityMs(a);
    const tb = getConvActivityMs(b);
    const diff = tb - ta;
    // Anti-jump stability: within 3s jitter window (or 5s if either is currently viewed), keep previous relative order
    const tol = (isCurrentConv(a) || isCurrentConv(b)) ? 5000 : JITTER_MS;
    if (Math.abs(diff) <= tol && prevOrder && prevOrder.has(a.id) && prevOrder.has(b.id)) {
      return prevOrder.get(a.id) - prevOrder.get(b.id);
    }
    if (diff !== 0) return diff;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function renderDesktopCard(c) {
  const isLan = c._kind === 'lan';
  const active = isCurrentConv(c);
  const att = getConvAttention(c);
  const recentDone = att === 'idle' && isConvRecentlyFinishedUnread(c);
  const hasDraft = hasUnsentDraftForConv(c);
  const dotCls = att !== 'idle'
    ? ATTENTION_META[att].dotCls
    : recentDone
      ? 'recent_done'
      : c.hasSwarm ? 'swarm' : '';
  const swarmPill = c.hasSwarm
    ? `<span class="swarm-tag${c.isSwarmLive ? ' is-live' : ''}">${ico('users', 'ico-xs')}<span>${c.swarmSummary?.totalWorkers || ''}</span></span>`
    : '';
  const currentTag = active
    ? `<span class="session-current-tag">当前</span>`
    : '';
  const draftTag = hasDraft
    ? `<span class="session-draft-tag">草稿</span>`
    : '';
  const pinIcon = c.pinned ? ico('pin', 'ico-xs') : '';
  const starIcon = c.starred ? `<span class="star-active" style="display:inline-flex;">${ico('starFilled', 'ico-xs')}</span>` : '';

  const modelNice = formatModelDisplay(c.model, { compact: true });
  let subLabel = '';
  if (att !== 'idle') {
    subLabel = `<span class="session-state-tag ${att}">${ATTENTION_META[att].label}</span>`;
    if (state.groupMode === 'all' && c.projectName) {
      subLabel += `<span class="session-meta-sep">·</span><span>${escapeHtml(c.projectName)}</span>`;
    }
  } else if (recentDone) {
    subLabel = `<span class="session-state-tag recent_done">刚完成</span>`;
    if (state.groupMode === 'all' && c.projectName) {
      subLabel += `<span class="session-meta-sep">·</span><span>${escapeHtml(c.projectName)}</span>`;
    } else if (modelNice) {
      subLabel += `<span class="session-meta-sep">·</span><span>${escapeHtml(modelNice)}</span>`;
    }
  } else if (state.groupMode === 'all' && c.projectName) {
    subLabel = `<span>${escapeHtml(c.projectName)}</span>`;
  } else if (modelNice) {
    subLabel = `<span>${escapeHtml(modelNice)}</span>`;
  } else if (c.artifactsCount) {
    subLabel = `<span>${c.artifactsCount} 产物</span>`;
  }

  const timeVal = c.lastActivityAt || c.updatedAt;
  const snippetHtml = state.searchQuery.trim() && c.matchSnippet
    ? `<div class="session-snippet">${escapeHtml(c.matchSnippet)}</div>`
    : '';
  const openAttr = isLan
    ? `data-open-lan="${escapeHtml(c.id)}" data-cwd="${escapeHtml(c.cwd || '')}"`
    : `data-open-desktop="${escapeHtml(c.id)}"`;
  const titleHover = c.originalTitle && c.originalTitle !== c.title
    ? `${c.title}（原：${c.originalTitle}）`
    : c.title;
  return `
    <div class="session-item-row">
      <button class="session-item ${active ? 'active' : ''} ${recentDone ? 'is-recent-done' : ''}" ${openAttr} ${active ? 'aria-current="page"' : ''}>
        <div class="session-item-top">
          <span class="dot ${dotCls}"></span>
          ${pinIcon}${starIcon}
          <span class="session-item-title" title="${escapeHtml(titleHover)}">${escapeHtml(c.title)}</span>
          ${currentTag}
          ${draftTag}
          ${swarmPill}
        </div>
        ${snippetHtml}
        <div class="session-item-meta">
          <span class="session-meta-left">${subLabel}</span>
          <span>${relTime(timeVal || c.updatedAt)}</span>
        </div>
      </button>
      <div class="session-hover-actions" role="group" aria-label="快捷操作">
        <button type="button" class="session-hover-btn ${c.pinned ? 'active' : ''}" data-quick-pin="${escapeHtml(c.id)}" data-quick-kind="${isLan ? 'lan' : 'desktop'}" title="${c.pinned ? '取消置顶' : '置顶会话'}">${ico('pin', 'ico-xs')}</button>
        <button type="button" class="session-hover-btn ${c.starred ? 'active star-active' : ''}" data-quick-star="${escapeHtml(c.id)}" data-quick-kind="${isLan ? 'lan' : 'desktop'}" title="${c.starred ? '取消星标' : '添加星标'}">${ico(c.starred ? 'starFilled' : 'star', 'ico-xs')}</button>
      </div>
    </div>
  `;
}

function syncSortControlUi() {
  const mode = SORT_LABELS[state.sortMode] ? state.sortMode : 'active_pinned_updated';
  const lbl = $('sidebarSortLabel');
  if (lbl) lbl.textContent = SORT_LABELS[mode] || SORT_LABELS.active_pinned_updated;
  const btn = $('sidebarSortBtn');
  if (btn) btn.setAttribute('aria-expanded', state.sortMenuOpen ? 'true' : 'false');
  const menu = $('sidebarSortMenu');
  if (menu) {
    menu.classList.toggle('hidden', !state.sortMenuOpen);
    menu.querySelectorAll('[data-sort-val]').forEach((opt) => {
      const hit = opt.dataset.sortVal === mode;
      opt.classList.toggle('active', hit);
      opt.setAttribute('aria-selected', hit ? 'true' : 'false');
    });
  }
}

function hideSortMenu() {
  if (!state.sortMenuOpen) return;
  state.sortMenuOpen = false;
  syncSortControlUi();
}

function renderSidebar() {
  $('grpProjectBtn').classList.toggle('active', state.groupMode === 'project');
  $('grpAllBtn').classList.toggle('active', state.groupMode === 'all');
  syncSortControlUi();
  renderDispatchBtnVisibility();
  $('sidebarFilters').querySelectorAll('[data-filter]').forEach((el) => {
    el.classList.toggle('active', el.dataset.filter === state.filterMode);
  });

  const q = state.searchQuery.trim().toLowerCase();
  const box = $('sidebarList');
  const prevScrollTop = box.scrollTop;
  const now = Date.now();

  const applySidebarHtml = (html) => {
    if (html === state.lastSidebarHtml) return;
    state.lastSidebarHtml = html;
    box.innerHTML = html;
    box.scrollTop = prevScrollTop;
    syncSlidingTabs($('sidebar'));
  };

  let list = buildUnifiedConversations().filter((c) => {
    if (state.filterMode === 'archived') return Boolean(c.archived);
    if (c.archived) return false;
    if (state.filterMode === 'starred' && !c.starred) return false;
    if (state.filterMode === 'swarm' && !c.hasSwarm) return false;
    if (state.filterMode === 'running' && getConvEffectiveTier(c, now) >= 4) return false;
    return true;
  });

  list = sortDesktopList(list);
  const nextOrderMap = new Map();
  list.forEach((c, idx) => nextOrderMap.set(c.id, idx));
  state.lastSidebarOrder = nextOrderMap;

  if (!list.length) {
    applySidebarHtml(`<div style="padding:22px 10px;text-align:center;color:var(--text-dim);font-size:13px;">${q ? '未找到匹配的会话或正文' : '当前筛选条件下暂无会话'}</div>`);
    return;
  }

  // Dedicated Swarm filter layout: Live Swarms on top + default-collapsed "已完成" paginated section below
  if (state.filterMode === 'swarm') {
    const liveSwarms = list.filter((c) => c.isSwarmLive);
    const doneSwarms = list.filter((c) => !c.isSwarmLive);
    let html = `
      <div class="list-section-head">
        <span style="display:inline-flex;align-items:center;gap:6px;"><span class="dot ${liveSwarms.length ? 'running' : ''}"></span><span>进行中 Swarm</span></span>
        <span>${liveSwarms.length}</span>
      </div>
    `;
    if (liveSwarms.length) {
      html += liveSwarms.map(renderDesktopCard).join('');
    } else {
      html += `<div class="swarm-empty-inline">当前暂无运行中的 Swarm，可在对话中输入 <code>/swarm</code> 启动协作</div>`;
    }

    if (doneSwarms.length) {
      const isDoneOpen = state.completedSwarmsOpen || Boolean(q);
      const visibleDone = doneSwarms.slice(0, state.completedSwarmLimit);
      const remainDone = Math.max(0, doneSwarms.length - visibleDone.length);
      html += `
        <div class="proj-group swarm-done-group ${isDoneOpen ? 'open' : ''}">
          <div class="proj-group-head">
            <button type="button" class="proj-group-toggle" data-toggle-swarm-done="1" aria-expanded="${isDoneOpen ? 'true' : 'false'}">
              ${ico('chevronRight', 'ico-xs proj-group-chevron')}
              ${ico('checkCircle', 'ico-xs')}
              <span class="proj-group-name">已完成 Swarm</span>
              <span class="proj-group-count">${doneSwarms.length}</span>
            </button>
          </div>
          <div class="proj-group-body">
            ${visibleDone.map(renderDesktopCard).join('')}
            ${remainDone > 0 ? `<button type="button" class="btn btn-ghost btn-sm swarm-more-btn" data-more-swarm-done="1">展开更多已完成（还有 ${remainDone} 条）</button>` : ''}
          </div>
        </div>
      `;
    }
    applySidebarHtml(html);
    return;
  }

  if (state.groupMode === 'project') {
    let html = '';
    let remaining = list;
    const usePinnedTop = (state.sortMode === 'active_pinned_updated' || state.sortMode === 'pinned_updated') && state.filterMode !== 'archived';

    // Pinned section ALWAYS stays on top of all projects when active_pinned_updated or pinned_updated
    if (usePinnedTop) {
      const pinnedItems = list.filter((c) => c.pinned);
      if (pinnedItems.length > 0) {
        remaining = list.filter((c) => !c.pinned);
        const isOpen = !state.collapsedProjects.has('__pinned__');
        html += `
          <div class="proj-group ${isOpen ? 'open' : ''}">
            <div class="proj-group-head">
              <button type="button" class="proj-group-toggle" data-toggle-proj="__pinned__">
                ${ico('chevronRight', 'ico-xs proj-group-chevron')}
                ${ico('pin', 'ico-xs')}
                <span class="proj-group-name">置顶会话</span>
                <span class="proj-group-count">${pinnedItems.length}</span>
              </button>
            </div>
            <div class="proj-group-body">${pinnedItems.map(renderDesktopCard).join('')}</div>
          </div>
        `;
      }
    }

    // Group remaining conversations by Project
    const byProj = new Map();
    const tierStateMap = ['awaiting_permission', 'awaiting_confirm', 'running', 'recent_done', 'idle'];
    for (const c of remaining) {
      const pid = c.projectId || 'outside-of-project';
      if (!byProj.has(pid)) {
        byProj.set(pid, {
          id: pid,
          name: c.projectName || '未归属项目',
          workspacePath: c.workspacePath || '',
          items: [],
          latestMs: 0,
          bestAttPri: 4,
          bestAttState: 'idle',
          activeCount: 0,
        });
      }
      const g = byProj.get(pid);
      g.items.push(c);
      if (!g.workspacePath && c.workspacePath) g.workspacePath = c.workspacePath;
      const ms = getConvActivityMs(c);
      if (ms > g.latestMs) g.latestMs = ms;
      const tier = getConvEffectiveTier(c, now);
      if (tier < g.bestAttPri) {
        g.bestAttPri = tier;
        g.bestAttState = tierStateMap[tier] || 'idle';
      }
      if (tier < 4) g.activeCount += 1;
    }

    const prevProjOrder = state.lastProjOrder;
    const projGroups = [...byProj.values()].sort((a, b) => {
      if (state.sortMode === 'active_pinned_updated') {
        const aHas = a.bestAttPri < 4 ? 1 : 0;
        const bHas = b.bestAttPri < 4 ? 1 : 0;
        if (aHas !== bHas) return bHas - aHas;
        if (aHas && bHas && a.bestAttPri !== b.bestAttPri) {
          return a.bestAttPri - b.bestAttPri;
        }
      }
      if (a.id === 'outside-of-project') return 1;
      if (b.id === 'outside-of-project') return -1;
      const diff = b.latestMs - a.latestMs;
      if (Math.abs(diff) <= 3000 && prevProjOrder && prevProjOrder.has(a.id) && prevProjOrder.has(b.id)) {
        return prevProjOrder.get(a.id) - prevProjOrder.get(b.id);
      }
      return diff || String(a.id).localeCompare(String(b.id));
    });
    const nextProjOrder = new Map();
    projGroups.forEach((g, idx) => nextProjOrder.set(g.id, idx));
    state.lastProjOrder = nextProjOrder;

    for (const g of projGroups) {
      const hasActiveItem = g.items.some((it) => isCurrentConv(it));
      const isOpen = !state.collapsedProjects.has(g.id) || Boolean(q);
      const addBtn = g.workspacePath
        ? `<button type="button" class="proj-group-add" data-proj-new="${escapeHtml(g.workspacePath)}" data-proj-id="${escapeHtml(g.id)}" data-proj-name="${escapeHtml(g.name)}" title="在 ${escapeHtml(g.name)} 新建会话">${ico('plus', 'ico-xs')}</button>`
        : '';
      const collapsedStatusDot = !isOpen && g.bestAttPri < 4
        ? `<span class="dot ${ATTENTION_META[g.bestAttState].dotCls}" title="${escapeHtml(ATTENTION_META[g.bestAttState].label)} (${g.activeCount})"></span>`
        : (hasActiveItem && !isOpen ? '<span class="proj-active-dot" title="包含当前会话"></span>' : '');
      html += `
        <div class="proj-group ${isOpen ? 'open' : ''} ${hasActiveItem ? 'has-active' : ''}">
          <div class="proj-group-head">
            <button type="button" class="proj-group-toggle" data-toggle-proj="${escapeHtml(g.id)}">
              ${ico('chevronRight', 'ico-xs proj-group-chevron')}
              ${ico('folder', 'ico-xs')}
              <span class="proj-group-name" title="${escapeHtml(g.workspacePath || g.name)}">${escapeHtml(g.name)}</span>
              ${collapsedStatusDot}
              <span class="proj-group-count">${g.items.length}</span>
            </button>
            ${addBtn}
          </div>
          <div class="proj-group-body">${g.items.map(renderDesktopCard).join('')}</div>
        </div>
      `;
    }
    applySidebarHtml(html);
    return;
  }

  // Flat All Conversations grouped by bucket (置顶 / 需我处理 / 运行中 / 刚刚完成 / 今天 / 昨天 / 更早)
  const groups = new Map();
  const usePinnedBucket = (state.sortMode === 'active_pinned_updated' || state.sortMode === 'pinned_updated') && state.filterMode !== 'archived';
  const useActiveBucket = state.sortMode === 'active_pinned_updated' && state.filterMode !== 'archived';
  for (const c of list) {
    const refTime = c.lastActivityAt || c.updatedAt;
    const tier = getConvEffectiveTier(c, now);
    let b;
    if (usePinnedBucket && c.pinned) {
      b = '置顶';
    } else if (useActiveBucket && (tier === 0 || tier === 1)) {
      b = '需我处理';
    } else if (useActiveBucket && tier === 2) {
      b = '运行中';
    } else if (useActiveBucket && tier === 3) {
      b = '刚刚完成';
    } else {
      b = timeBucket(refTime, false);
    }
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(c);
  }

  let html = '';
  for (const [label, items] of groups.entries()) {
    html += `<div class="list-section-head"><span>${escapeHtml(label)}</span><span>${items.length}</span></div>`;
    html += items.map(renderDesktopCard).join('');
  }
  applySidebarHtml(html);
}

function hideSessionMoreMenu() {
  if (!state.sessionMoreOpen) return;
  state.sessionMoreOpen = false;
  const menu = $('sessionMoreMenu');
  const btn = $('sessionMoreBtn');
  if (menu) menu.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  syncPopoverFocusBlur();
}

function getActiveStepsList() {
  if (state.activeKind === 'lan') return state.activeSession?.steps || [];
  if (state.activeKind === 'desktop') {
    if (Array.isArray(state.linkedSession?.steps) && state.linkedSession.steps.length) {
      return state.linkedSession.steps;
    }
    return state.activeDesktop?.steps || [];
  }
  return [];
}

function renderStepsBanner() {
  const wrap = $('stepsBannerWrap');
  if (!wrap) return;
  const steps = getActiveStepsList();
  if (!steps.length || (state.activeKind === 'desktop' && state.desktopViewMode === 'swarm') || (state.activeKind === 'lan' && state.lanViewMode === 'swarm')) {
    wrap.classList.add('hidden');
    wrap.innerHTML = '';
    return;
  }
  const doneCount = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const activeStep = steps.find((s) => s.status === 'in_progress') || steps.find((s) => s.status === 'pending') || steps[steps.length - 1];
  const allDone = doneCount >= steps.length;
  const pct = Math.round((doneCount / Math.max(1, steps.length)) * 100);
  const isOpen = Boolean(state.stepsBannerOpen);

  const listHtml = isOpen
    ? `<div class="steps-banner-list">${steps.map((s) => {
        const stCls = s.status === 'done' ? 'done' : s.status === 'in_progress' ? 'in_progress' : s.status === 'failed' ? 'failed' : 'pending';
        const stIco = s.status === 'done'
          ? ico('check', 'ico-xs')
          : s.status === 'in_progress'
            ? '<span class="dot running"></span>'
            : s.status === 'failed'
              ? ico('alertTriangle', 'ico-xs')
              : '<span class="step-dot-idle"></span>';
        return `<div class="steps-banner-row ${stCls}"><span class="steps-row-mark">${stIco}</span><span class="steps-row-title">${escapeHtml(s.title)}</span></div>`;
      }).join('')}</div>`
    : '';

  wrap.classList.remove('hidden');
  wrap.innerHTML = `
    <button type="button" class="steps-banner-head" id="stepsBannerToggle" aria-expanded="${isOpen ? 'true' : 'false'}">
      <span class="steps-banner-ico">${allDone ? ico('checkCircle', 'ico-xs') : '<span class="dot running"></span>'}</span>
      <span class="steps-banner-count">${doneCount}/${steps.length}</span>
      <span class="steps-banner-current">${escapeHtml(allDone ? '全部步骤已完成' : (activeStep?.title || '执行中'))}</span>
      <span class="steps-progress-track" aria-hidden="true"><i style="width:${pct}%"></i></span>
      <span class="steps-banner-chevron ${isOpen ? 'open' : ''}">${ico('chevronDown', 'ico-xs')}</span>
    </button>
    ${listHtml}
  `;
}

function getActiveRunningElapsedText() {
  let runId = '';
  let fallbackTs = 0;
  if (state.activeKind === 'lan' && state.activeSession) {
    const s = state.activeSession;
    if (s.status === 'running' || s.status === 'awaiting_permission') {
      runId = s.id;
      fallbackTs = Date.parse(s.updatedAt || '');
    }
  } else if (state.activeKind === 'desktop' && state.activeDesktop) {
    const ls = state.linkedSession;
    if (ls && (ls.status === 'running' || ls.status === 'awaiting_permission')) {
      runId = ls.id;
      fallbackTs = Date.parse(ls.updatedAt || '');
    } else if (state.activeDesktop.isActive || state.activeDesktop.status === 'running') {
      runId = state.activeDesktop.id;
      fallbackTs = Date.parse(state.activeDesktop.updatedAt || '');
    }
  }
  if (!runId) return '';
  if (!runningStartedAt.has(runId)) markSessionRunning(runId, fallbackTs);
  return formatElapsedDuration(Date.now() - (runningStartedAt.get(runId) || Date.now()));
}

function syncLiveElapsedTimer() {
  const el = $('stageElapsedTimer');
  if (!el) return;
  const txt = getActiveRunningElapsedText();
  el.textContent = txt;
  el.classList.toggle('hidden', !txt);
}

setInterval(() => {
  if (state.authenticated && document.visibilityState === 'visible') {
    syncLiveElapsedTimer();
  }
}, 1000);

function renderTopbar() {
  const titleEl = $('stageTitle');
  const subEl = $('stageSub');
  const elapsedStr = getActiveRunningElapsedText();
  const elapsedHtml = elapsedStr ? `<span id="stageElapsedTimer" class="topbar-elapsed">${escapeHtml(elapsedStr)}</span>` : '<span id="stageElapsedTimer" class="topbar-elapsed hidden"></span>';
  if (state.activeKind === 'lan' && state.activeSession) {
    const s = state.activeSession;
    titleEl.textContent = s.title || '新对话';
    titleEl.title = s.originalTitle ? `${s.title}（原：${s.originalTitle}）` : (s.title || '');
    const att = getConvAttention(s);
    const meta = ATTENTION_META[att];
    const folder = s.cwd ? s.cwd.split('/').filter(Boolean).pop() || '/' : '';
    const modelRaw = s.effectiveModelId || (s.modelId && s.thoughtLevel ? `${s.modelId}-${s.thoughtLevel}` : s.modelId) || getEffectiveModelState().modelVal;
    const modelNice = formatModelDisplay(modelRaw);
    const parts = [
      `<span class="topbar-sub-state"><span class="dot ${meta.dotCls}"></span><span>${meta.label}</span>${elapsedHtml}</span>`,
    ];
    if (folder) parts.push(`<span class="topbar-sub-sep">·</span><span title="${escapeHtml(s.cwd || '')}">${escapeHtml(folder)}</span>`);
    if (modelNice) parts.push(`<span class="topbar-sub-sep">·</span><span>${escapeHtml(modelNice)}</span>`);
    subEl.innerHTML = parts.join('');
  } else if (state.activeKind === 'desktop' && state.activeDesktop) {
    const d = state.activeDesktop;
    const ls = state.linkedSession;
    const lsAtt = ls ? getConvAttention(ls) : 'idle';
    const dAtt = getConvAttention(d);
    const att = lsAtt !== 'idle' ? lsAtt : dAtt;
    const meta = ATTENTION_META[att];
    titleEl.textContent = d.title;
    titleEl.title = d.originalTitle ? `${d.title}（原：${d.originalTitle}）` : (d.title || '');

    const stateStr = att !== 'idle'
      ? `<span class="topbar-sub-state"><span class="dot ${meta.dotCls}"></span><span>${meta.label}</span>${elapsedHtml}</span>`
      : `<span>${relTime(d.updatedAt)}</span>`;
    const modelRaw = ls?.effectiveModelId || (ls?.modelId && ls?.thoughtLevel ? `${ls.modelId}-${ls.thoughtLevel}` : ls?.modelId) || d.model || '';
    const modelNice = formatModelDisplay(modelRaw);
    const parts = [stateStr];
    if (d.projectName) parts.push(`<span class="topbar-sub-sep">·</span><span title="${escapeHtml(d.workspacePath || d.projectName)}">${escapeHtml(d.projectName)}</span>`);
    if (modelNice) parts.push(`<span class="topbar-sub-sep">·</span><span>${escapeHtml(modelNice)}</span>`);
    subEl.innerHTML = parts.join('');
  } else if (state.activeKind === 'draft' && state.newDraft) {
    const d = state.newDraft;
    const folder = d.cwd ? d.cwd.split('/').filter(Boolean).pop() || '/' : '';
    const projLabel = d.matchedProjectName || d.projectName || folder || '工作区';
    const isDeskTarget = d.target === 'desktop';
    const modelNice = formatModelDisplay(getEffectiveModelState().modelVal);
    titleEl.textContent = `新任务 · ${projLabel}`;
    titleEl.title = d.cwd || projLabel;
    const parts = [
      `<span class="topbar-sub-state"><span class="dot ${isDeskTarget ? 'running' : ''}"></span><span>${escapeHtml(d.reasonLabel || (isDeskTarget ? '同步桌面端' : '本地引擎'))}</span></span>`,
    ];
    if (modelNice) parts.push(`<span class="topbar-sub-sep">·</span><span>${escapeHtml(modelNice)}</span>`);
    subEl.innerHTML = parts.join('');
  } else {
    titleEl.textContent = 'Antigravity';
    subEl.textContent = '本机 Mac 工作台';
  }
}

function renderContextBar() {
  const backBtn = $('backParentBtn');
  const swarmBox = $('swarmViewToggle');
  const moreWrap = $('sessionMoreWrap');
  const moreBtn = $('sessionMoreBtn');
  const moreMenu = $('sessionMoreMenu');

  const isLan = state.activeKind === 'lan' && Boolean(state.activeSession);
  const isDesk = state.activeKind === 'desktop' && Boolean(state.activeDesktop);
  const targetObj = isLan ? state.activeSession : isDesk ? state.activeDesktop : null;

  if (!targetObj) {
    backBtn?.classList.add('hidden');
    swarmBox?.classList.add('hidden');
    moreWrap?.classList.add('hidden');
    hideSessionMoreMenu();
    renderStepsBanner();
    renderLanSyncBanner();
    renderDomHealthBanner(0);
    return;
  }

  // 1. Subagent parent back button (works for both Desktop & LAN Swarm parents)
  if (backBtn) {
    const parentEntry = state.desktopNavStack[state.desktopNavStack.length - 1];
    if ((isDesk || isLan) && parentEntry) {
      backBtn.classList.remove('hidden');
      backBtn.title = `返回 ${parentEntry.title}`;
    } else {
      backBtn.classList.add('hidden');
    }
  }

  // 2. Non-intrusive Swarm entry/return capsule in topbar (only when session has Swarm)
  if (swarmBox) {
    if (targetObj.swarm) {
      const mode = isLan ? state.lanViewMode : state.desktopViewMode;
      const attr = isLan ? 'data-lview' : 'data-dview';
      const sw = targetObj.swarm;
      const swarmLive = isSwarmCurrentlyLive(sw);
      const activeWorkers = Number(
        sw.activeWorkers
        ?? (Array.isArray(sw.members)
          ? sw.members.filter((m) => !m.killed && !/^(monitor|narrator)$/i.test(m.name || '') && (m.state === 'working' || m.phase === 'RUNNING' || m.phase === 'WORKING')).length
          : 0),
      );
      swarmBox.classList.remove('hidden');
      if (mode === 'swarm') {
        swarmBox.innerHTML = `
          <button type="button" class="swarm-entry-pill is-viewing" ${attr}="chat" title="返回对话视图">
            ${ico('chat', 'ico-xs')}
            <span>返回对话</span>
            ${swarmLive && activeWorkers > 0 ? `<span class="swarm-pill-sub">· ${activeWorkers} 运行中</span>` : ''}
          </button>
        `;
      } else {
        const liveLabel = activeWorkers > 0 ? `Swarm · ${activeWorkers} 运行中` : 'Swarm · 运行中';
        swarmBox.innerHTML = `
          <button type="button" class="swarm-entry-pill ${swarmLive ? 'is-live' : 'is-done'}" ${attr}="swarm" title="${swarmLive ? '查看运行中的 Swarm 蜂巢面板' : '查看已完成 Swarm 记录'}">
            ${swarmLive ? '<span class="dot running"></span>' : ico('users', 'ico-xs')}
            <span>${swarmLive ? liveLabel : 'Swarm'}</span>
          </button>
        `;
      }
    } else {
      swarmBox.classList.add('hidden');
      swarmBox.innerHTML = '';
    }
  }

  // 3. Topbar "···" session actions menu (consolidates former 2nd-layer contextBar)
  if (moreWrap && moreMenu && moreBtn) {
    moreWrap.classList.remove('hidden');
    moreBtn.setAttribute('aria-expanded', state.sessionMoreOpen ? 'true' : 'false');
    moreMenu.classList.toggle('hidden', !state.sessionMoreOpen);
    if (state.sessionMoreOpen) {
      const folderName = isLan
        ? (targetObj.cwd ? targetObj.cwd.split('/').filter(Boolean).pop() || '/' : '/')
        : (targetObj.projectName || '未归属项目');
      const countLabel = isLan
        ? `${targetObj.items?.length || 0} 条消息`
        : (targetObj.tokens?.input ? `上下文 ${fmtTokens(targetObj.tokens.input)}` : `${targetObj.stepCount || 0} 步`);
      moreMenu.innerHTML = `
        <div class="session-more-meta">
          <span class="session-more-folder">${ico('folder', 'ico-xs')}<span>${escapeHtml(folderName)}</span></span>
          <span>${escapeHtml(countLabel)}</span>
        </div>
        <div class="session-more-sep"></div>
        <button type="button" class="session-more-item" role="menuitem" id="ctxRenameBtn">${ico('edit', 'ico-xs')}<span>重命名会话</span></button>
        <button type="button" class="session-more-item" role="menuitem" id="ctxPinBtn">${ico('pin', 'ico-xs')}<span>${targetObj.pinned ? '取消置顶' : '置顶会话'}</span></button>
        <button type="button" class="session-more-item ${targetObj.starred ? 'star-active' : ''}" role="menuitem" id="ctxStarBtn">${ico(targetObj.starred ? 'starFilled' : 'star', 'ico-xs')}<span>${targetObj.starred ? '取消星标' : '添加星标'}</span></button>
        <div class="session-more-sep"></div>
        <button type="button" class="session-more-item" role="menuitem" id="ctxSearchBtn">${ico('search', 'ico-xs')}<span>在对话中搜索</span></button>
        <button type="button" class="session-more-item" role="menuitem" id="ctxDigestBtn">${ico('fileText', 'ico-xs')}<span>复盘沉淀</span></button>
        <button type="button" class="session-more-item" role="menuitem" id="ctxExportBtn">${ico('download', 'ico-xs')}<span>导出 Markdown</span></button>
        <button type="button" class="session-more-item" role="menuitem" id="ctxCollapseAllBtn">${ico('chevronsDownUp', 'ico-xs')}<span>折叠全部步骤</span></button>
        ${(isLan || Boolean(state.linkedSession)) ? `<button type="button" class="session-more-item" role="menuitem" id="ctxSyncDesktopBtn">${ico('monitor', 'ico-xs')}<span>同步到桌面端</span></button>` : ''}
        ${(state.peerStatus?.online || state.peerStatus?.configured) ? `<button type="button" class="session-more-item" role="menuitem" id="ctxHandoffCodexBtn">${ico('cornerDownRight', 'ico-xs')}<span>移交到 Codex 编码</span></button>` : ''}
        ${isDesk ? `<button type="button" class="session-more-item" role="menuitem" id="ctxRefreshBtn">${ico('refresh', 'ico-xs')}<span>立即同步记录</span></button>` : ''}
        <div class="session-more-sep"></div>
        <button type="button" class="session-more-item ${targetObj.archived ? '' : 'danger'}" role="menuitem" id="ctxArchiveBtn">${ico('archive', 'ico-xs')}<span>${targetObj.archived ? '取消归档' : '归档会话'}</span></button>
      `;
    }
  }

  // 4. Slim 1-line collapsible task steps progress bar + LAN-to-Desktop sync hint
  renderStepsBanner();
  renderLanSyncBanner();
}

function getSyncableLanSession() {
  if (state.activeKind === 'lan' && state.activeSession) {
    return {
      sessionId: state.activeSession.id,
      title: state.activeSession.title || '',
      cwd: state.activeSession.cwd || '',
      isLinkedContinuation: false,
    };
  }
  if (state.activeKind === 'desktop' && state.linkedSession && (state.linkedSession.items || []).length > 0) {
    return {
      sessionId: state.linkedSession.id,
      title: state.activeDesktop?.title || state.linkedSession.title || '',
      cwd: state.activeDesktop?.workspacePath || state.linkedSession.cwd || '',
      isLinkedContinuation: true,
    };
  }
  return null;
}

function renderLanSyncBanner() {
  const el = $('lanSyncBanner');
  if (!el) return;
  const info = getSyncableLanSession();
  if (!info || state.lanSyncDismissed.has(info.sessionId)) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const msg = info.isLinkedContinuation
    ? '含内网续聊内容 · 可同步为桌面版原生会话'
    : '仅存于内网引擎 · 桌面版暂不可见';
  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="lan-sync-banner-text">${ico('monitor', 'ico-xs')}<span>${escapeHtml(msg)}</span></div>
    <div class="lan-sync-banner-actions">
      <button type="button" class="btn btn-primary btn-xs" id="lanSyncBannerBtn">${ico('cornerDownRight', 'ico-xs')}<span>同步到桌面端</span></button>
      <button type="button" class="icon-btn btw-mini-btn" id="lanSyncDismissBtn" title="隐藏提示" aria-label="隐藏提示">${ico('close', 'ico-xs')}</button>
    </div>
  `;
  $('lanSyncBannerBtn')?.addEventListener('click', () => {
    sfx.tap();
    openSyncToDesktopModal(info);
  });
  $('lanSyncDismissBtn')?.addEventListener('click', () => {
    sfx.tap();
    state.lanSyncDismissed.add(info.sessionId);
    pruneCollection(state.lanSyncDismissed, 200);
    renderLanSyncBanner();
  });
}

function renderDomHealthBanner(nodeCount = 0) {
  const el = $('domHealthBanner');
  if (!el) return;
  const curKey = getCurrentTargetKey();
  if (!curKey || nodeCount <= 4500 || state.domWarnDismissed.has(curKey)) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="dom-health-text">${ico('alertTriangle', 'ico-xs')}<span>当前会话体积较大（${nodeCount} DOM 节点），建议开启新会话以保持流畅</span></div>
    <div class="dom-health-actions">
      <button type="button" class="btn btn-ghost btn-xs" id="domHealthNewBtn">${ico('plus', 'ico-xs')}<span>新会话</span></button>
      <button type="button" class="icon-btn btw-mini-btn" id="domHealthDismissBtn" title="隐藏提示" aria-label="隐藏提示">${ico('close', 'ico-xs')}</button>
    </div>
  `;
  $('domHealthNewBtn')?.addEventListener('click', () => {
    sfx.tap();
    startNewTaskDraft({ cwd: getActiveWorkspaceForWorkbench() });
  });
  $('domHealthDismissBtn')?.addEventListener('click', () => {
    sfx.tap();
    state.domWarnDismissed.add(curKey);
    pruneCollection(state.domWarnDismissed, 200);
    renderDomHealthBanner(0);
  });
}

async function openSyncToDesktopModal(infoOverride = null) {
  const info = infoOverride || getSyncableLanSession();
  if (!info?.sessionId) {
    showToast('当前会话已是桌面端原生会话，无需同步', 2400);
    return;
  }

  let bridgeOnline = false;
  let bridgeReason = '正在检测桌面端连接...';
  let matchedProjectName = '';
  let matchedProjectId = '';
  let syncMode = 'archive';
  let draftTitle = info.title || '内网同步会话';
  let draftFollowUp = '';
  let draftArchiveSource = !info.isLinkedContinuation;
  let cachedFallbackPrompt = '';

  let bridgeCode = '';
  let bridgeDiagnosis = '';
  let bridgeFixSteps = [];
  let bridgeHookInstalled = true;
  let bridgeHookUpToDate = true;
  let bridgeSource = '';
  let bridgeFixCommand = 'agy-lan register-desktop';
  let probing = false;
  let repairingHook = false;

  const applyBridgeState = (st) => {
    state.desktopBridge = st || state.desktopBridge;
    bridgeOnline = Boolean(st?.online);
    state.bridgeOnline = bridgeOnline;
    bridgeCode = st?.code || (bridgeOnline ? 'online' : 'desktop_offline');
    bridgeReason = st?.reason || (bridgeOnline ? '桌面端桥接在线' : '桌面端桥接离线');
    bridgeDiagnosis = st?.diagnosis || '';
    bridgeFixSteps = Array.isArray(st?.fixSteps) ? st.fixSteps.filter(Boolean) : [];
    bridgeHookInstalled = st?.hookInstalled !== false;
    bridgeHookUpToDate = st?.hookUpToDate !== false;
    bridgeSource = st?.address ? 'Desktop Bridge' : (st?.source || st?.mode || '');
  };

  const probeBridge = async (forceReconnect = false) => {
    try {
      const statusReq = forceReconnect
        ? api('/api/desktop/bridge/reconnect', { method: 'POST' }).catch(() => api('/api/desktop/bridge/status?force=1'))
        : api('/api/desktop/bridge/status?force=1');
      const [st, rt] = await Promise.all([
        statusReq,
        api(`/api/new-session/route?cwd=${encodeURIComponent(info.cwd || '')}&preferred=desktop`),
      ]);
      applyBridgeState(st);
      matchedProjectName = rt?.matchedProjectName || '';
      matchedProjectId = rt?.matchedProjectId || '';
    } catch (err) {
      bridgeOnline = false;
      bridgeReason = err?.message || '检测桌面桥接失败';
    }
  };

  await probeBridge(false);

  const renderModalHtml = () => {
    const statusCls = bridgeOnline ? 'is-online' : 'is-offline';
    const sourceBadge = bridgeOnline && bridgeSource ? ` · ${bridgeSource}` : '';
    const statusText = bridgeOnline
      ? `桌面端在线${sourceBadge}${matchedProjectName ? ` · 目标项目：${matchedProjectName}` : ''}`
      : (bridgeReason === '桌面端桥接离线' ? '桌面端当前离线' : `桌面端离线：${bridgeReason}`);
    const needHookRepair = !bridgeHookInstalled || !bridgeHookUpToDate || bridgeCode === 'hook_missing' || bridgeCode === 'not_configured';
    const stepsHtml = bridgeFixSteps.length
      ? bridgeFixSteps.map((step, i) => `<div>${i + 1}. ${escapeHtml(step)}</div>`).join('')
      : `<div>1. 打开宿主机桌面端 Antigravity（或发送任意消息激活桥接），再点击右上角「一键重测/重连」。</div>
         <div>2. 若不想等待，直接点击下方「复制上下文兜底」，一键粘贴到桌面端即可继续。</div>`;
    return `
      <div class="sync-desk-form">
        <div class="sync-desk-status ${statusCls}">
          <div class="sync-desk-status-main">
            <span class="dot ${bridgeOnline ? 'running' : 'idle'}"></span>
            <span>${escapeHtml(statusText)}</span>
          </div>
          <button type="button" class="btn btn-ghost btn-xs" id="syncDeskRefreshBtn" ${probing ? 'disabled' : ''}>${ico('refresh', 'ico-xs')}<span>${probing ? '检测中...' : '一键重测/重连'}</span></button>
        </div>
        ${!bridgeOnline ? `
          <div class="sync-desk-offline-tip">
            <div class="sync-desk-tip-title">${ico('info', 'ico-xs')}<span>${escapeHtml(bridgeDiagnosis || '桌面端暂未连上，可一键修复或使用兜底方案：')}</span></div>
            <div class="sync-desk-tip-steps">${stepsHtml}</div>
            <div class="sync-desk-tip-actions">
              ${needHookRepair ? `<button type="button" class="btn btn-primary btn-xs" id="syncDeskRepairHookBtn" ${repairingHook ? 'disabled' : ''}>${ico('wrench', 'ico-xs')}<span>${repairingHook ? '修复中...' : '一键修复桌面 Hook'}</span></button>` : ''}
              <button type="button" class="btn btn-ghost btn-xs" id="syncDeskCopyCmdBtn">${ico('terminal', 'ico-xs')}<span>复制唤醒命令</span></button>
            </div>
          </div>
        ` : ''}
        <div class="field">
          <label for="syncDeskTitleInput">桌面端会话标题</label>
          <input id="syncDeskTitleInput" class="input" type="text" value="${escapeHtml(draftTitle)}" maxlength="80" placeholder="输入同步到桌面端后的会话标题" />
        </div>
        <div class="field">
          <label>同步方式</label>
          <div class="net-route-seg" role="radiogroup" aria-label="同步方式">
            <button type="button" class="seg-btn ${syncMode === 'archive' ? 'active' : ''}" data-sync-mode="archive">仅同步待命（推荐）</button>
            <button type="button" class="seg-btn ${syncMode === 'continue' ? 'active' : ''}" data-sync-mode="continue">同步并继续执行</button>
          </div>
        </div>
        <div class="field ${syncMode === 'continue' ? '' : 'hidden'}" id="syncDeskFollowUpField">
          <label for="syncDeskFollowUpInput">下一步指令（同步后立即让桌面端执行）</label>
          <textarea id="syncDeskFollowUpInput" class="textarea" rows="3" placeholder="例如：请基于刚才的讨论继续优化并提交...">${escapeHtml(draftFollowUp)}</textarea>
        </div>
        <label class="sync-desk-check">
          <input id="syncDeskArchiveCheck" type="checkbox" ${draftArchiveSource ? 'checked' : ''} />
          <span>同步成功后自动归档原内网副本（避免侧栏重复显示两条）</span>
        </label>
        <div class="sync-desk-actions">
          <button type="button" class="btn btn-ghost btn-sm" id="syncDeskCancelBtn">取消</button>
          <button type="button" class="btn ${bridgeOnline ? 'btn-ghost' : 'btn-primary'} btn-sm" id="syncDeskCopyBtn">${ico('copy', 'ico-xs')}<span>${bridgeOnline ? '复制上下文' : '复制上下文兜底'}</span></button>
          <button type="button" class="btn btn-primary btn-sm" id="syncDeskSubmitBtn" ${bridgeOnline ? '' : 'disabled'}>${ico('monitor', 'ico-xs')}<span>立即同步到桌面端</span></button>
        </div>
      </div>
    `;
  };

  const captureFormDrafts = (body) => {
    const titleEl = body.querySelector('#syncDeskTitleInput');
    const followEl = body.querySelector('#syncDeskFollowUpInput');
    const archEl = body.querySelector('#syncDeskArchiveCheck');
    if (titleEl) draftTitle = titleEl.value;
    if (followEl) draftFollowUp = followEl.value;
    if (archEl) draftArchiveSource = Boolean(archEl.checked);
  };

  const mountModal = () => {
    openModal('一键同步内网会话到桌面端', renderModalHtml(), (body) => {
      body.querySelector('#syncDeskTitleInput')?.addEventListener('input', (e) => { draftTitle = e.target.value; });
      body.querySelector('#syncDeskFollowUpInput')?.addEventListener('input', (e) => { draftFollowUp = e.target.value; });
      body.querySelector('#syncDeskArchiveCheck')?.addEventListener('change', (e) => { draftArchiveSource = Boolean(e.target.checked); });
      body.querySelector('#syncDeskCancelBtn')?.addEventListener('click', () => closeModal());
      body.querySelector('#syncDeskRepairHookBtn')?.addEventListener('click', async () => {
        if (repairingHook) return;
        sfx.tap();
        captureFormDrafts(body);
        repairingHook = true;
        mountModal();
        try {
          const res = await api('/api/desktop/bridge/repair-hook', { method: 'POST' });
          if (res?.status) applyBridgeState(res.status);
          else await probeBridge(true);
          sfx.success();
          showToast(bridgeOnline ? 'Hook 已修复且桌面桥接已在线！' : '桌面 Hook 已修复，在桌面端发任意消息即可自动上线', 3000);
        } catch (err) {
          sfx.error();
          showToast(err?.message || '修复 Hook 失败', 3000);
        } finally {
          repairingHook = false;
          mountModal();
        }
      });
      body.querySelector('#syncDeskCopyCmdBtn')?.addEventListener('click', async () => {
        sfx.tap();
        try {
          await navigator.clipboard.writeText(bridgeFixCommand);
          showToast(`已复制命令：${bridgeFixCommand}`, 2200);
        } catch {
          showToast('复制失败，请手动输入命令', 2200);
        }
      });
      body.querySelector('#syncDeskRefreshBtn')?.addEventListener('click', async () => {
        if (probing) return;
        sfx.tap();
        captureFormDrafts(body);
        probing = true;
        mountModal();
        await probeBridge(true);
        probing = false;
        mountModal();
        showToast(bridgeOnline ? '桌面端桥接已连接，可以一键同步' : `桌面端仍离线：${bridgeReason}`, 2400);
      });
      body.querySelectorAll('[data-sync-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          sfx.tap();
          syncMode = btn.getAttribute('data-sync-mode') === 'continue' ? 'continue' : 'archive';
          body.querySelectorAll('[data-sync-mode]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-sync-mode') === syncMode));
          body.querySelector('#syncDeskFollowUpField')?.classList.toggle('hidden', syncMode !== 'continue');
        });
      });
      body.querySelector('#syncDeskCopyBtn')?.addEventListener('click', async () => {
        sfx.tap();
        captureFormDrafts(body);
        try {
          const data = await api(`/api/sessions/${encodeURIComponent(info.sessionId)}/sync-to-desktop`, {
            method: 'POST',
            body: JSON.stringify({
              mode: syncMode,
              title: draftTitle.trim() || info.title,
              followUp: draftFollowUp.trim() || '',
              cwd: info.cwd,
              dryRun: true,
              copyOnly: true,
            }),
          });
          const textToCopy = data?.syncPrompt || cachedFallbackPrompt || '';
          if (!textToCopy) throw new Error('未能提取上下文');
          cachedFallbackPrompt = textToCopy;
          await navigator.clipboard.writeText(textToCopy);
          showToast('已复制完整同步上下文，直接粘贴到桌面端即可', 2600);
        } catch (err) {
          showToast(err?.message || '复制失败', 2600);
        }
      });
      body.querySelector('#syncDeskSubmitBtn')?.addEventListener('click', async () => {
        captureFormDrafts(body);
        const submitBtn = body.querySelector('#syncDeskSubmitBtn');
        const titleVal = draftTitle.trim() || info.title || '内网同步会话';
        const followUpVal = draftFollowUp.trim() || '';
        const archiveSource = Boolean(draftArchiveSource);
        if (syncMode === 'continue' && !followUpVal) {
          showToast('请填写下一步指令，或切换为「仅同步待命」', 2400);
          return;
        }
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = '正在同步到桌面端...';
        }
        try {
          const resp = await fetch(toRelUrl(`/api/sessions/${encodeURIComponent(info.sessionId)}/sync-to-desktop`), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              mode: syncMode,
              title: titleVal,
              followUp: followUpVal,
              archiveSource,
              cwd: info.cwd,
              projectId: matchedProjectId,
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            if (data.syncPrompt) cachedFallbackPrompt = data.syncPrompt;
            bridgeOnline = false;
            bridgeReason = data.error || '桌面端桥接离线';
            showToast(data.error || '同步失败，可一键复制上下文手动粘贴', 3400);
            mountModal();
            return;
          }
          sfx.success();
          closeModal();
          showToast(data.deduplicated ? '该会话已同步，已直接定位到桌面端副本' : `已同步到桌面端「${data.projectName || 'Antigravity'}」`, 2600);
          await Promise.all([loadDesktopSessions(), loadLanSessions()]);
          if (data.id) {
            await openDesktopConversation(data.id, { resetStack: true });
          }
        } catch (err) {
          sfx.error();
          showToast(`同步失败：${err?.message || err}`, 3200);
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = `${ico('monitor', 'ico-xs')}<span>立即同步到桌面端</span>`;
          }
        }
      });
    });
  };

  mountModal();
}

function detectPermissionRisk(tc = {}, cmdText = '', workspaceCwd = '') {
  const s = String(cmdText || '');
  const patterns = [
    { re: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b|\brm\s+-[a-zA-Z]*r\b[^|;&]*\//i, reason: '递归/强制删除' },
    { re: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/i, reason: 'Git 强制推送' },
    { re: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/i, reason: 'Git 不可逆清理' },
    { re: /(?:^|[\s;&|])sudo\s+/i, reason: '提权执行 (sudo)' },
    { re: /(?:^|[\s;&|])(?:chmod|chown)\s+/i, reason: '修改文件权限' },
    { re: /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba|z)?sh\b/i, reason: '远程脚本管道执行' },
    { re: /\b(?:mkfs|dd\s+if=|shutdown|reboot|killall|launchctl\s+unload)\b/i, reason: '系统级破坏指令' },
  ];
  for (const rule of patterns) {
    if (rule.re.test(s)) return { highRisk: true, reason: rule.reason };
  }
  const args = tc.args || tc.rawInput || {};
  const targetPath = String(args.TargetFile || args.Path || args.file_path || args.path || '').trim();
  const normWs = String(workspaceCwd || '').replace(/\/+$/, '');
  if (targetPath.startsWith('/') && normWs && normWs !== '/' && !targetPath.startsWith(`${normWs}/`) && targetPath !== normWs) {
    const tName = String(tc.name || '').toLowerCase();
    if (/write|edit|replace|delete|remove|move|shell|bash|run/i.test(tName) || /write/i.test(String(tc.kind || ''))) {
      return { highRisk: true, reason: '越出工作区写入' };
    }
  }
  if (/>\s*(?:\/etc\/|\/System\/|\/usr\/|~\/\.ssh\/)/i.test(s)) {
    return { highRisk: true, reason: '写入系统敏感目录' };
  }
  return { highRisk: false, reason: '' };
}

function renderPermissions() {
  const banner = $('permBanner');
  if (!state.pendingPermissions.length) {
    banner.classList.add('hidden');
    banner.classList.remove('is-high-risk');
    banner.innerHTML = '';
    return;
  }
  const p = state.pendingPermissions[0];
  const tc = p.toolCall || {};
  const cmdText = tc.args?.CommandLine || tc.title || JSON.stringify(tc.args || tc.rawInput || {}, null, 2);
  const otherHint = state.pendingPermissions.length > 1 ? `（还有 ${state.pendingPermissions.length - 1} 项）` : '';
  const risk = detectPermissionRisk(tc, cmdText, getActiveWorkspaceForWorkbench());

  banner.classList.remove('hidden');
  banner.classList.toggle('is-high-risk', risk.highRisk);
  banner.innerHTML = `
    <div class="perm-banner-head">
      <span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
        ${ico('shieldAlert', 'ico-sm')}
        <span>请求执行权限：${escapeHtml(tc.name || '工具调用')} ${otherHint}</span>
        ${risk.highRisk ? `<span class="perm-risk-badge">${ico('alertTriangle', 'ico-xs')}<span>高危操作风险 · ${escapeHtml(risk.reason)}</span></span>` : ''}
      </span>
      <span style="font-size:12px;color:var(--text-muted)">${escapeHtml(p.sessionId.slice(0, 8))}</span>
    </div>
    <pre class="perm-code">${escapeHtml(String(cmdText).slice(0, 800))}</pre>
    <div class="perm-actions">
      ${(p.options || []).map((opt) => {
        const isAllow = /allow/i.test(opt.kind || opt.optionId);
        return `<button class="btn ${isAllow ? 'btn-ready' : 'btn-danger'}" data-perm-key="${escapeHtml(p.reqKey)}" data-perm-opt="${escapeHtml(opt.optionId)}">${ico(isAllow ? 'check' : 'close', 'ico-sm')}<span>${escapeHtml(opt.name || opt.optionId)}</span></button>`;
      }).join('')}
    </div>
  `;
}

// Group consecutive thought & tool items into official-style collapsible Agent step capsules
function groupTimelineItems(items) {
  const blocks = [];
  let curSteps = [];

  const flushSteps = () => {
    if (!curSteps.length) return;
    blocks.push({ type: 'step_group', id: `grp_${curSteps[0].id}`, steps: curSteps });
    curSteps = [];
  };

  for (const it of items) {
    if (it.type === 'thought' || it.type === 'tool') {
      curSteps.push(it);
    } else {
      flushSteps();
      blocks.push(it);
    }
  }
  flushSteps();
  return blocks;
}

function renderStepGroup(group) {
  const steps = group.steps;
  const thoughts = steps.filter((s) => s.type === 'thought');
  const thoughtCount = thoughts.length;
  const tools = steps.filter((s) => s.type === 'tool');
  const runningStep = tools.find((t) => t.status === 'in_progress' || t.status === 'pending');
  const streamingThought = [...thoughts].reverse().find((t) => t._streaming);
  const isRunning = Boolean(runningStep || streamingThought);
  // Default ALWAYS collapsed (even while running); only expands when user explicitly clicks
  const isOpen = state.openDetailsKeys.has(group.id);

  const toolNames = [...new Set(tools.map((t) => t.title || t.name))].slice(0, 3).join(' · ');
  const summaryLabel = runningStep
    ? `正在执行：${runningStep.title || runningStep.name}`
    : streamingThought
      ? `正在思考... (${(streamingThought.text || '').length} 字)`
      : tools.length > 0
        ? `已执行 ${tools.length} 步操作${thoughtCount ? `（含 ${thoughtCount} 次思考）` : ''}${toolNames ? ` · ${toolNames}` : ''}`
        : `已思考 ${thoughtCount} 段`;

  const subHtml = steps.map((it) => {
    const subKey = `sub_${it.id}`;
    const subOpen = state.openDetailsKeys.has(subKey) ? 'open' : '';
    if (it.type === 'thought') {
      return `
        <details class="step-sub" data-dkey="${escapeHtml(subKey)}" ${subOpen}>
          <summary>
            ${ico('brain', 'ico-sm')}
            <span class="step-sub-title">思考过程</span>
            <span id="th-len-${escapeHtml(it.id)}" style="font-size:12px;color:var(--text-dim)">${(it.text || '').length} 字</span>
          </summary>
          <div class="step-sub-body thought-prose" id="th-body-${escapeHtml(it.id)}">${escapeHtml(it.text || '')}</div>
        </details>
      `;
    }
    const argsStr = it.args ? (typeof it.args === 'string' ? it.args : JSON.stringify(it.args, null, 2)) : '';
    const outStr = it.output ? `\n--- 输出 ---\n${it.output}` : '';
    const st = it.status || 'completed';
    const stLabel = it.autoApproved
      ? '已自动放行'
      : st === 'completed' ? '完成' : st === 'in_progress' ? '运行中' : st === 'pending' ? '待审批' : st;
    const subagentBtn = it.subagentConvId
      ? `<button type="button" class="subagent-jump-btn" data-jump-subagent="${escapeHtml(it.subagentConvId)}">${ico('external', 'ico-xs')}<span>查看子智能体</span></button>`
      : '';
    return `
      <details class="step-sub" data-dkey="${escapeHtml(subKey)}" ${subOpen}>
        <summary>
          ${ico('wrench', 'ico-sm')}
          <span class="step-sub-title" title="${escapeHtml(it.title || it.name)}">${escapeHtml(it.title || it.name)}</span>
          ${subagentBtn}
          <span class="tool-status ${escapeHtml(st)}" id="tc-st-${escapeHtml(it.id)}">${escapeHtml(stLabel)}</span>
        </summary>
        <div class="step-sub-body" id="tc-body-${escapeHtml(it.id)}">${escapeHtml((argsStr + outStr).trim() || '(无详情)')}</div>
      </details>
    `;
  }).join('');

  return `
    <details class="step-group" data-dkey="${escapeHtml(group.id)}" ${isOpen ? 'open' : ''}>
      <summary>
        ${ico('chevronRight', 'ico-sm step-group-chevron')}
        ${isRunning ? '<span class="dot running"></span>' : ico('activity', 'ico-sm')}
        <span class="step-group-summary" ${streamingThought ? `data-live-thought-id="${escapeHtml(streamingThought.id)}"` : ''}>${escapeHtml(summaryLabel)}</span>
        <span class="tool-status ${isRunning ? 'in_progress' : 'completed'}">${isRunning ? '进行中' : `${steps.length} 步`}</span>
      </summary>
      <div class="step-group-body">${subHtml}</div>
    </details>
  `;
}

function renderSwarmOverview(conv) {
  const sw = conv.swarm;
  const plan = sw.plan || {};
  const goalTitle = plan.goal?.title || sw.title || conv.title;
  const goalLine = plan.goal?.line || `共 ${sw.totalWorkers} 位成员 · ${sw.activeWorkers} 位活跃 · ${sw.boardCount} 条留言板记录`;

  const threadsHtml = Array.isArray(plan.threads) && plan.threads.length
    ? `<div class="card-block">
        <div class="row-between">
          <strong style="display:inline-flex;align-items:center;gap:6px;">${ico('layers', 'ico-sm')}<span>工作线分组 (${plan.threads.length})</span></strong>
        </div>
        <div class="swarm-grid">
          ${plan.threads.map((t) => `
            <div class="card-block" style="background:var(--bg-card);padding:10px 12px;">
              <strong style="font-size:13px;">${escapeHtml(t.title || t.id)}</strong>
              <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(t.goal || '')}</span>
              <div style="display:flex;flex-wrap:wrap;gap:4px;">
                ${(t.tasks || []).map((name) => `<span class="pill-badge" style="min-height:22px;padding:1px 7px;">${escapeHtml(name)}</span>`).join('')}
              </div>
            </div>
          `).join('')}
        </div>
      </div>`
    : '';

  const workersHtml = `
    <div>
      <div class="list-section-head" style="padding-left:2px;"><span>成员花名册（点击任意成员查看其对话记录）</span><span>${sw.members.length}</span></div>
      <div class="swarm-grid">
        ${sw.members.map((m) => {
          const isSwarmLive = sw.isLive !== false;
          const isRunning = isSwarmLive && !m.killed && (m.phase === 'RUNNING' || m.phase === 'WORKING');
          const isDone = m.killed || !isSwarmLive || m.phase === 'FINISHED';
          const phaseLabel = isDone ? '已结束' : isRunning ? '运行中' : m.phase === 'WAITING' ? '待命中' : m.phase;
          const phaseCls = isDone ? '' : isRunning ? 'completed' : 'in_progress';
          const canJump = Boolean(m.conversationId) && m.conversationId !== conv.id;
          return `
            <button type="button" class="worker-card" ${canJump ? `data-jump-subagent="${escapeHtml(m.conversationId)}"` : ''}>
              <div class="worker-card-head">
                <span class="worker-name">
                  <span class="dot ${isRunning ? 'running' : m.role === 'coordinator' ? 'swarm' : ''}"></span>
                  <span>${escapeHtml(m.name)}</span>
                </span>
                <span class="tool-status ${phaseCls}">${escapeHtml(phaseLabel)}</span>
              </div>
              ${m.task ? `<div class="worker-task">${escapeHtml(m.task)}</div>` : ''}
              <div class="row-between" style="margin-top:auto;">
                <span class="worker-model">${escapeHtml(m.model || m.role)}</span>
                ${canJump ? `<span style="color:var(--accent-text);font-size:12px;display:inline-flex;align-items:center;gap:3px;">查看 ${ico('external', 'ico-xs')}</span>` : ''}
              </div>
            </button>
          `;
        }).join('')}
      </div>
    </div>
  `;

  const boardHtml = `
    <div>
      <div class="list-section-head" style="padding-left:2px;"><span>共享留言板</span><span>${sw.board.length} 条</span></div>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${sw.board.length ? sw.board.map((post) => `
          <div class="board-post">
            <div class="board-post-head">
              <span class="board-agent">${ico('chat', 'ico-xs')}<span>@${escapeHtml(post.agent)}</span></span>
              <span class="board-seq">#${post.seq}${post.ts ? ' · ' + relTime(post.ts) : ''}</span>
            </div>
            <div class="md">${renderMarkdown(post.text)}</div>
          </div>
        `).join('') : '<div style="color:var(--text-dim);font-size:13px;padding:12px 0;">暂无留言板记录</div>'}
      </div>
    </div>
  `;

  const subbarHtml = `
    <div class="swarm-subbar">
      <div class="seg-tabs" data-sliding-tabs="1">
        <button type="button" class="seg-tab ${state.swarmSubTab === 'board' ? 'active' : ''}" data-swarm-sub="board">${ico('chat', 'ico-xs')}<span>最新留言板 (${sw.board.length})</span></button>
        <button type="button" class="seg-tab ${state.swarmSubTab === 'overview' ? 'active' : ''}" data-swarm-sub="overview">${ico('users', 'ico-xs')}<span>成员与目标 (${sw.totalWorkers})</span></button>
      </div>
    </div>
  `;

  const bodyHtml = state.swarmSubTab === 'overview'
    ? `
      <div class="swarm-hero">
        <div class="row-between">
          <span class="pill-badge swarm">${ico('users', 'ico-xs')}<span>Swarm 协作工作台</span></span>
          <span style="font-size:12px;color:var(--text-muted);">${sw.activeWorkers} 活跃 / ${sw.totalWorkers} 成员</span>
        </div>
        <h2>${escapeHtml(goalTitle)}</h2>
        <p>${escapeHtml(goalLine)}</p>
      </div>
      ${threadsHtml}
      ${workersHtml}
    `
    : boardHtml;

  return `
    <div class="swarm-view">
      ${subbarHtml}
      ${bodyHtml}
    </div>
  `;
}

function getQuestionDraft(itemId) {
  let d = state.questionDrafts.get(itemId);
  if (!d) {
    d = { selected: {}, otherOpen: {}, otherText: {}, submitting: false };
    state.questionDrafts.set(itemId, d);
    pruneCollection(state.questionDrafts, 200);
  }
  return d;
}

function getQuestionAnsweredCount(item, draft) {
  const qs = item.questions || [];
  let count = 0;
  for (let i = 0; i < qs.length; i++) {
    const sel = draft.selected[i] || [];
    const otherTxt = draft.otherOpen[i] ? String(draft.otherText[i] || '').trim() : '';
    if (sel.length > 0 || otherTxt.length > 0) count++;
  }
  return count;
}

function formatQuestionAnswer(item, draft) {
  const qs = item.questions || [];
  const parts = [];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    const selIndices = [...(draft.selected[i] || [])].sort((a, b) => a - b);
    const pickedTexts = selIndices
      .map((optIdx) => q.options.find((o) => o.index === optIdx))
      .filter(Boolean)
      .map((o) => o.label || o.raw);
    const otherTxt = draft.otherOpen[i] ? String(draft.otherText[i] || '').trim() : '';
    if (otherTxt) pickedTexts.push(otherTxt);
    if (!pickedTexts.length) continue;

    if (qs.length === 1) {
      parts.push(pickedTexts.join('；'));
    } else {
      parts.push(`A${i + 1}: ${pickedTexts.join('；')}`);
    }
  }
  return parts.join('\n').trim();
}

function optionMatchesAnswer(opt, answerText = '') {
  const ans = String(answerText || '').trim();
  if (!ans) return false;
  const label = String(opt.label || '').trim();
  const raw = String(opt.raw || '').trim();
  const norm = (s) => String(s || '').replace(/^(?:\d+\.\s*|\(Recommended\)|\[Recommended\]|（推荐）|\(推荐\))\s*/i, '').trim();
  const normLabel = norm(label);
  const normRaw = norm(raw);
  const parts = ans.split(/[；;\n]+/).map((p) => p.trim()).filter(Boolean);
  for (const part of [ans, ...parts]) {
    const np = norm(part);
    if (!np) continue;
    if (np === normLabel || np === normRaw || part === String(opt.index)) return true;
    if (normLabel.length >= 6 && np.includes(normLabel)) return true;
    if (normRaw.length >= 6 && np.includes(normRaw)) return true;
  }
  return false;
}

function renderQuestionCard(item) {
  const qs = Array.isArray(item.questions) ? item.questions : [];
  if (!qs.length) return '';

  const isPending = item.status === 'pending';
  const isCanceled = item.status === 'canceled';
  const isDesktop = item.source === 'desktop' || (state.activeKind === 'desktop' && !state.linkedSession);
  const draft = getQuestionDraft(item.id);
  const answeredCount = getQuestionAnsweredCount(item, draft);
  const totalCount = qs.length;
  const canSubmit = isPending && !draft.submitting && answeredCount > 0;

  const badgeHtml = isPending
    ? `<span class="q-status-badge pending"><span class="dot awaiting_permission"></span><span>等待选择</span></span>`
    : isCanceled
      ? `<span class="q-status-badge canceled"><span>已跳过</span></span>`
      : `<span class="q-status-badge answered">${ico('check', 'ico-xs')}<span>已回答</span></span>`;

  const blocksHtml = qs.map((q, qIdx) => {
    const selList = draft.selected[qIdx] || [];
    const otherOpen = Boolean(draft.otherOpen[qIdx]);
    const otherVal = draft.otherText[qIdx] || '';
    const recordedAns = item.answers?.[qIdx] || (qs.length === 1 ? (item.userAnswer || '') : '');
    let matchedAnyOpt = false;

    let selectedCount = 0;
    let unselectedCount = 0;

    const optsHtml = (q.options || []).map((opt) => {
      const isSelected = isPending
        ? selList.includes(opt.index)
        : optionMatchesAnswer(opt, recordedAns);
      if (!isPending) {
        if (isSelected) {
          matchedAnyOpt = true;
          selectedCount++;
        } else {
          unselectedCount++;
        }
      }

      const indicatorCls = q.isMultiSelect ? 'q-opt-check multi' : 'q-opt-check single';
      const innerMark = isSelected ? ico('check', 'ico-xs') : '';
      const recTag = opt.recommended ? `<span class="q-rec-badge">推荐</span>` : '';
      const noteHtml = opt.note ? `<span class="q-opt-note">${escapeHtml(opt.note)}</span>` : '';

      if (isPending) {
        return `
          <button
            type="button"
            class="q-option-btn ${isSelected ? 'selected' : ''}"
            data-q-card="${escapeHtml(item.id)}"
            data-q-idx="${qIdx}"
            data-q-opt="${opt.index}"
            data-q-multi="${q.isMultiSelect ? '1' : '0'}"
            aria-pressed="${isSelected ? 'true' : 'false'}"
          >
            <span class="${indicatorCls}">${innerMark}</span>
            <span class="q-opt-num">${opt.index}</span>
            <span class="q-opt-body">
              ${recTag}
              <span class="q-opt-text">${escapeHtml(opt.label || opt.raw)}</span>
              ${noteHtml}
            </span>
          </button>
        `;
      }

      return `
        <div class="q-option-btn readonly ${isSelected ? 'selected answered-hit' : 'unselected-kept'}">
          <span class="${indicatorCls}">${innerMark}</span>
          <span class="q-opt-num">${opt.index}</span>
          <span class="q-opt-body">
            ${recTag}
            <span class="q-opt-text">${escapeHtml(opt.label || opt.raw)}</span>
            ${noteHtml}
          </span>
          <span class="q-state-tag ${isSelected ? 'chosen' : 'unselected'}">${isSelected ? '已选' : '未选'}</span>
        </div>
      `;
    }).join('');

    const settledSummaryHtml = !isPending && !isCanceled && (q.options || []).length > 0
      ? `<div class="q-settled-summary">${ico('checkCircle', 'ico-xs')}<span>已选 ${selectedCount || (recordedAns ? 1 : 0)} 项 · 其余 ${unselectedCount} 个未选项完整保留在下方供回看</span></div>`
      : '';

    const otherBlock = isPending
      ? `
        <div class="q-other-wrap ${otherOpen ? 'open' : ''}">
          <button
            type="button"
            class="q-option-btn q-other-toggle ${otherOpen ? 'selected' : ''}"
            data-q-card="${escapeHtml(item.id)}"
            data-q-idx="${qIdx}"
            data-q-other-toggle="1"
            data-q-multi="${q.isMultiSelect ? '1' : '0'}"
            aria-pressed="${otherOpen ? 'true' : 'false'}"
          >
            <span class="${q.isMultiSelect ? 'q-opt-check multi' : 'q-opt-check single'}">${otherOpen ? ico('check', 'ico-xs') : ''}</span>
            <span class="q-opt-num">${ico('edit', 'ico-xs')}</span>
            <span class="q-opt-body">
              <span class="q-opt-text">其他（自定义输入）</span>
            </span>
          </button>
          ${otherOpen ? `
            <textarea
              class="q-other-input"
              rows="2"
              placeholder="输入你的自定义方案或补充说明..."
              data-q-card="${escapeHtml(item.id)}"
              data-q-idx="${qIdx}"
              data-q-other-input="1"
            >${escapeHtml(otherVal)}</textarea>
          ` : ''}
        </div>
      `
      : (recordedAns && !matchedAnyOpt
          ? `<div class="q-recorded-answer">${ico('check', 'ico-xs')}<span>已提交回答：${escapeHtml(recordedAns)}</span></div>`
          : '');

    return `
      <div class="q-block">
        <div class="q-block-head">
          ${totalCount > 1 ? `<span class="q-num-pill">Q${qIdx + 1}</span>` : ''}
          <div class="q-prompt-text">${escapeHtml(q.question)}</div>
          <span class="q-type-tag">${q.isMultiSelect ? '多选' : '单选'}</span>
        </div>
        <div class="q-options-list">
          ${settledSummaryHtml}
          ${optsHtml}
          ${otherBlock}
        </div>
      </div>
    `;
  }).join('');

  const submitLabel = draft.submitting
    ? '正在提交...'
    : isDesktop
      ? (totalCount > 1 ? `选择并接力续聊 (${answeredCount}/${totalCount})` : '选择并接力续聊')
      : (totalCount > 1 ? `确认提交选择 (${answeredCount}/${totalCount})` : '确认提交选择');

  const footerHtml = isPending
    ? `
      <div class="q-card-footer">
        <div class="q-card-actions">
          <button
            type="button"
            class="btn btn-primary q-submit-btn"
            data-q-submit="${escapeHtml(item.id)}"
            data-q-mode="${isDesktop ? 'handoff' : 'lan'}"
            ${canSubmit ? '' : 'disabled'}
          >
            ${ico(isDesktop ? 'sparkles' : 'send', 'ico-sm')}
            <span>${escapeHtml(submitLabel)}</span>
          </button>
          ${isDesktop ? `
            <button
              type="button"
              class="btn btn-ghost q-copy-btn"
              data-q-copy="${escapeHtml(item.id)}"
              ${canSubmit ? '' : 'disabled'}
            >
              ${ico('copy', 'ico-sm')}
              <span>复制回答</span>
            </button>
          ` : ''}
        </div>
        ${isDesktop ? '<div class="q-card-hint">桌面会话镜像暂不支持远程直写原桌面窗口；点「选择并接力续聊」会带齐上下文与选项，直接在手机端继续后续流程。</div>' : ''}
      </div>
    `
    : (item.userAnswer && qs.length > 1
        ? `<div class="q-recorded-answer" style="margin-top:4px;">${ico('check', 'ico-xs')}<span>已提交：${escapeHtml(item.userAnswer)}</span></div>`
        : '');

  return `
    <div class="q-card ${isPending ? 'pending' : 'settled'}" data-q-card-root="${escapeHtml(item.id)}">
      <div class="q-card-head">
        <span class="q-card-title">${ico('listChecks', 'ico-sm')}<span>方案确认${totalCount > 1 ? ` · 共 ${totalCount} 题` : ''}</span></span>
        ${badgeHtml}
      </div>
      <div class="q-blocks">${blocksHtml}</div>
      ${footerHtml}
    </div>
  `;
}

function getActiveWritableSession() {
  if (state.activeKind === 'lan' && state.activeSession) return state.activeSession;
  if (state.activeKind === 'desktop' && state.linkedSession) return state.linkedSession;
  return null;
}

function getAllActiveItems() {
  if (state.activeKind === 'lan') return state.activeSession?.items || [];
  if (state.activeKind === 'desktop') {
    return [
      ...(state.activeDesktop?.items || []),
      ...(state.linkedSession?.items || []),
    ];
  }
  return [];
}

function cleanLinkedUserText(text) {
  const s = String(text || '');
  if (s.startsWith('请接续我在桌面端 Antigravity 的会话上下文')) {
    const marker = '\n## 我的最新指令\n';
    const idx = s.indexOf(marker);
    if (idx >= 0) return s.slice(idx + marker.length).trim();
  }
  return s;
}

function findActiveQuestionItem(itemId) {
  return getAllActiveItems().find((x) => x.type === 'question' && x.id === itemId) || null;
}

function patchQuestionCardDom(itemId, focusOtherIdx = null) {
  const item = findActiveQuestionItem(itemId);
  const root = document.querySelector(`[data-q-card-root="${CSS.escape(itemId)}"]`);
  if (!item || !root) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = renderQuestionCard(item).trim();
  const nextNode = tpl.content.firstElementChild;
  if (nextNode) {
    root.replaceWith(nextNode);
    if (focusOtherIdx !== null) {
      const ta = nextNode.querySelector(`[data-q-other-input="1"][data-q-idx="${focusOtherIdx}"]`);
      if (ta) ta.focus();
    }
  }
}

function syncQuestionCardButtons(itemId) {
  const item = findActiveQuestionItem(itemId);
  const root = document.querySelector(`[data-q-card-root="${CSS.escape(itemId)}"]`);
  if (!item || !root) return;
  const draft = getQuestionDraft(itemId);
  const answeredCount = getQuestionAnsweredCount(item, draft);
  const totalCount = (item.questions || []).length;
  const isDesktop = item.source === 'desktop' || (state.activeKind === 'desktop' && !state.linkedSession);
  const canSubmit = item.status === 'pending' && !draft.submitting && answeredCount > 0;

  const submitBtn = root.querySelector(`[data-q-submit="${CSS.escape(itemId)}"]`);
  if (submitBtn) {
    submitBtn.disabled = !canSubmit;
    const span = submitBtn.querySelector('span');
    if (span) {
      span.textContent = draft.submitting
        ? '正在提交...'
        : isDesktop
          ? (totalCount > 1 ? `选择并接力续聊 (${answeredCount}/${totalCount})` : '选择并接力续聊')
          : (totalCount > 1 ? `确认提交选择 (${answeredCount}/${totalCount})` : '确认提交选择');
    }
  }
  const copyBtn = root.querySelector(`[data-q-copy="${CSS.escape(itemId)}"]`);
  if (copyBtn) copyBtn.disabled = !canSubmit;
}

async function submitQuestionCard(itemId, mode) {
  const item = findActiveQuestionItem(itemId);
  if (!item || item.status !== 'pending') return;
  const draft = getQuestionDraft(itemId);
  const answerText = formatQuestionAnswer(item, draft);
  if (!answerText) {
    showToast('请先至少选择一项或输入自定义回答', 2200);
    return;
  }

  draft.submitting = true;
  syncQuestionCardButtons(itemId);

  try {
    if (mode === 'handoff' && state.activeKind === 'desktop' && state.activeDesktop && item.source === 'desktop') {
      const targetCwd = state.activeDesktop.workspacePath || state.config?.defaultCwd || '/';
      const followUp = `针对刚才的确认问题，我的选择如下：\n${answerText}\n\n请基于这个选择继续推进后续步骤（如果还有下一题请继续使用 ask_question 提问）。`;
      showToast(`正在当前会话原地续聊...`, 2800);
      const res = await api(`/api/desktop/conversations/${encodeURIComponent(state.activeDesktop.id)}/handoff`, {
        method: 'POST',
        body: JSON.stringify({
          cwd: targetCwd,
          followUp,
          attachments: [],
          autoSend: true,
        }),
      });
      hideToast();
      state.questionDrafts.delete(itemId);
      state.linkedSession = res.session;
      state.activeDesktop.linkedLanSessionId = res.session.id;
      if (state.desktopViewMode === 'swarm') state.desktopViewMode = 'chat';
      state.userScrolledUp = false;
      await loadLanSessions();
      renderAll();
      scrollToBottom(true);
      return;
    }

    const writable = getActiveWritableSession();
    if (writable) {
      if (writable.status === 'running' || writable.status === 'awaiting_permission') {
        showToast('当前会话正在执行中，请稍候再提交', 2400);
        draft.submitting = false;
        syncQuestionCardButtons(itemId);
        return;
      }
      state.userScrolledUp = false;
      await api(`/api/sessions/${encodeURIComponent(writable.id)}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ text: answerText, attachments: [] }),
      });
      state.questionDrafts.delete(itemId);
    }
  } catch (err) {
    draft.submitting = false;
    syncQuestionCardButtons(itemId);
    showToast(err.message, 4000);
  }
}

function renderTimelineBlocks(items, { cleanHandoff = false, sliceWindow = true } = {}) {
  const allBlocks = groupTimelineItems(items);
  const hiddenCount = sliceWindow && allBlocks.length > state.chatVisibleLimit
    ? allBlocks.length - state.chatVisibleLimit
    : 0;
  const blocks = hiddenCount > 0 ? allBlocks.slice(hiddenCount) : allBlocks;
  const loadMoreHtml = hiddenCount > 0
    ? `<div class="chat-load-more-wrap"><button type="button" class="btn btn-ghost btn-sm" data-load-earlier="1">${ico('chevronUp', 'ico-xs')}<span>展开更早记录（还有 ${hiddenCount} 条）</span></button></div>`
    : '';
  let lastDayKey = '';
  const parts = [];
  for (const it of blocks) {
    if (it.type === 'assistant' && it.isQuestionEcho) continue;
    const rawTs = it.type === 'step_group' ? (it.steps?.[0]?.ts || 0) : (it.ts || 0);
    const tInfo = formatMsgTime(rawTs);
    if (tInfo && (it.type === 'user' || it.type === 'assistant' || it.type === 'system') && tInfo.dayKey !== lastDayKey) {
      lastDayKey = tInfo.dayKey;
      parts.push(`<div class="chat-date-divider"><span>${escapeHtml(tInfo.dayLabel)}</span></div>`);
    }
    const timeChipHtml = tInfo
      ? `<button type="button" class="msg-time-chip" data-short-time="${escapeHtml(tInfo.short)}" data-full-time="${escapeHtml(tInfo.full)}" title="${escapeHtml(tInfo.full)}">${ico('clock', 'ico-xs')}<span>${escapeHtml(tInfo.short)}</span></button>`
      : '';

    if (it.type === 'step_group') {
      parts.push(renderStepGroup(it));
      continue;
    }
    if (it.type === 'question') {
      parts.push(renderQuestionCard(it));
      continue;
    }
    if (it.type === 'user') {
      const displayText = cleanHandoff ? cleanLinkedUserText(it.text || '') : (it.text || '');
      const atts = (it.attachments || []).map((a) => {
        if (a.kind === 'image' && a.previewUrl) {
          return `<img src="${escapeHtml(a.previewUrl)}" alt="${escapeHtml(a.name)}" data-lightbox="${escapeHtml(a.previewUrl)}" />`;
        }
        return `<span class="msg-att-chip">${ico('paperclip', 'ico-xs')}<span>${escapeHtml(a.name)}</span></span>`;
      }).join('');
      parts.push(`
        <div class="msg-user-wrap">
          <div class="msg-user">${atts ? `<div class="msg-user-atts">${atts}</div>` : ''}${escapeHtml(displayText)}</div>
          <div class="msg-actions msg-actions-user">
            ${timeChipHtml}
            <button type="button" class="msg-action-btn" data-copy-msg="${escapeHtml(it.id)}" title="复制">${ico('copy', 'ico-xs')}<span>复制</span></button>
            <button type="button" class="msg-action-btn" data-retry-msg="${escapeHtml(it.id)}" title="重新发送">${ico('rotateCcw', 'ico-xs')}<span>重试</span></button>
          </div>
        </div>
      `);
      continue;
    }
    if (it.type === 'plan') {
      const rows = (it.entries || []).map((e) => {
        const iconName = e.status === 'completed' ? 'check' : e.status === 'in_progress' ? 'activity' : 'chevronRight';
        return `<div class="plan-row">${ico(iconName, 'ico-xs')}<span>${escapeHtml(e.content || e.title || '')}</span></div>`;
      }).join('');
      parts.push(`<div class="msg-plan"><div class="msg-plan-title">${ico('layers', 'ico-sm')}<span>执行计划</span></div>${rows}</div>`);
      continue;
    }
    if (it.type === 'system') {
      parts.push(`<div class="msg-system ${it.level === 'error' ? 'error' : ''}">${escapeHtml(it.text || '')}</div>`);
      continue;
    }
    parts.push(`
      <div class="msg-assistant-wrap">
        <div class="msg-assistant md" id="asst-md-${escapeHtml(it.id)}">${renderMarkdown(it.text || '')}</div>
        <div class="msg-actions">
          <button type="button" class="msg-action-btn" data-copy-msg="${escapeHtml(it.id)}" title="复制 Markdown">${ico('copy', 'ico-xs')}<span>复制</span></button>
          <button type="button" class="msg-action-btn" data-quote-msg="${escapeHtml(it.id)}" title="引用回复">${ico('quote', 'ico-xs')}<span>引用</span></button>
          ${timeChipHtml}
        </div>
      </div>
    `);
  }
  return loadMoreHtml + parts.join('');
}

let inChatSearchReapply = false;

function finalizeRenderChat(autoScroll) {
  const inner = $('chatInner');
  if (inner) {
    if (state.chatSearchOpen && state.chatSearchQuery && !inChatSearchReapply) {
      inChatSearchReapply = true;
      try {
        runChatSearch(state.chatSearchQuery, { preserveIndex: true, noScroll: true });
      } finally {
        inChatSearchReapply = false;
      }
    } else if (!state.chatSearchOpen && state.chatSearchHits.length) {
      state.chatSearchHits = [];
      state.chatSearchIdx = -1;
    }
    const nodeCount = inner.getElementsByTagName('*').length;
    renderDomHealthBanner(nodeCount);
  }
  if (autoScroll) handleAutoScrollOnNewContent();
}

function renderChat(autoScroll) {
  const inner = $('chatInner');

  if (state.activeKind === 'desktop' && state.activeDesktop && state.activeDesktop.swarm && state.desktopViewMode === 'swarm') {
    inner.innerHTML = renderSwarmOverview(state.activeDesktop);
    syncSlidingTabs(inner);
    finalizeRenderChat(autoScroll);
    return;
  }

  if (state.activeKind === 'lan' && state.activeSession && state.activeSession.swarm && state.lanViewMode === 'swarm') {
    inner.innerHTML = renderSwarmOverview(state.activeSession);
    syncSlidingTabs(inner);
    finalizeRenderChat(autoScroll);
    return;
  }

  if (state.activeKind === 'lan' && state.activeSession) {
    const items = state.activeSession.items || [];
    if (!items.length) {
      inner.innerHTML = `
        <div class="empty-state">
          <h2>会话已就绪</h2>
          <p>工作目录：<code>${escapeHtml(state.activeSession.cwd)}</code><br/>直接输入指令、粘贴截图，或点左侧滑块使用快捷指令与模型切换。</p>
        </div>
      `;
      finalizeRenderChat(false);
      return;
    }
    inner.innerHTML = renderTimelineBlocks(items);
    finalizeRenderChat(autoScroll);
    return;
  }

  if (state.activeKind === 'desktop' && state.activeDesktop) {
    const deskItems = state.activeDesktop.items || [];
    const linkedItems = state.linkedSession?.items || [];
    if (!deskItems.length && !linkedItems.length) {
      inner.innerHTML = `
        <div class="empty-state">
          <h2>会话已就绪</h2>
          <p>直接输入指令即可在当前会话原地续聊。</p>
        </div>
      `;
      finalizeRenderChat(false);
      return;
    }
    let html = deskItems.length ? renderTimelineBlocks(deskItems, { sliceWindow: true }) : '';
    if (linkedItems.length) {
      html += `<div class="handoff-divider"><span>原地续聊 · 本地引擎已接管上下文</span></div>`;
      html += renderTimelineBlocks(linkedItems, { cleanHandoff: true, sliceWindow: false });
    }
    inner.innerHTML = html;
    finalizeRenderChat(autoScroll);
    return;
  }

  if (state.activeKind === 'draft' && state.newDraft) {
    const d = state.newDraft;
    const folder = d.cwd ? d.cwd.split('/').filter(Boolean).pop() || '/' : '';
    const projTitle = d.matchedProjectName || d.projectName || folder || '默认工作区';
    const isDeskTarget = d.target === 'desktop';
    const prefix = d.manualOverride ? '手动 · ' : '自动 · ';
    const routeText = `${prefix}${d.reasonLabel || (isDeskTarget ? '同步桌面端' : '本地引擎')}`;
    const hintText = isDeskTarget
      ? '发出首条消息后将直接创建为桌面端原生任务并实时追踪，桌面端与网页端同步可见。'
      : (d.bridgeOnline
        ? '发出首条消息后将在本机 CLI 引擎启动；点击上方胶囊可一键改发桌面端同步。'
        : '宿主机桌面端当前离线，将自动使用本地引擎启动（打开桌面端后自动恢复双端同步）。');
    inner.innerHTML = `
      <div class="empty-state draft-empty-state">
        <div class="draft-empty-icon">${ico(isDeskTarget ? 'monitor' : 'terminal')}</div>
        <h2>在「${escapeHtml(projTitle)}」开启新任务</h2>
        <div class="draft-cwd-line" title="${escapeHtml(d.cwd || '')}">${escapeHtml(d.cwd || '')}</div>
        <div class="draft-route-row">
          <button type="button" class="draft-route-pill ${isDeskTarget ? 'is-desktop' : 'is-lan'}" data-toggle-draft-route="1" title="点击切换创建目标（同步桌面端 / 本地引擎）">
            ${ico(isDeskTarget ? 'monitor' : 'terminal', 'ico-xs')}
            <span>${escapeHtml(routeText)}</span>
            <span class="draft-route-switch">切换</span>
          </button>
          ${!d.bridgeOnline ? `<button type="button" class="btn btn-ghost btn-xs draft-retest-btn" data-retest-desktop-bridge="1">${ico('refresh', 'ico-xs')}<span>重测桌面连接</span></button>` : ''}
        </div>
        <p>${escapeHtml(hintText)}</p>
      </div>
    `;
    finalizeRenderChat(false);
    return;
  }

  inner.innerHTML = `
    <div class="empty-state">
      <img src="icon.svg" alt="Antigravity AW" class="lock-logo" />
      <h2>Antigravity AW（AnyWhere）</h2>
      <p>在左侧选择一个会话继续对话，或点击「新建会话」从已有工作区快速开启 Agent 任务。</p>
    </div>
  `;
  finalizeRenderChat(false);
}

function handleAutoScrollOnNewContent() {
  if (!state.userScrolledUp) {
    scrollToBottom();
  } else {
    $('scrollBottomBtn').classList.remove('hidden');
    $('scrollUnreadDot').classList.remove('hidden');
  }
}

let scrollSettleTimer = null;
function scrollToBottom(forceSettle = false) {
  const sc = $('chatScroll');
  const apply = () => {
    sc.scrollTop = sc.scrollHeight;
    state.userScrolledUp = false;
    $('scrollBottomBtn').classList.add('hidden');
    $('scrollUnreadDot').classList.add('hidden');
  };
  requestAnimationFrame(() => {
    apply();
    if (forceSettle) {
      requestAnimationFrame(apply);
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = setTimeout(() => {
        if (!state.userScrolledUp) apply();
      }, 120);
    }
  });
}

function getAllowedThoughtLevels(modelVal, thoughtOpt) {
  const baseMap = new Map();
  for (const o of ALL_THOUGHT_OPTIONS) baseMap.set(o.value, o);
  for (const o of thoughtOpt?.options || []) {
    if (o && o.value) baseMap.set(o.value, { value: o.value, name: o.name || THOUGHT_LABELS[o.value] || o.value });
  }
  const meta = state.modelMetaById?.[modelVal];
  const allowedIds = Array.isArray(meta?.thoughtLevels)
    ? meta.thoughtLevels
    : Array.isArray(meta?.efforts)
      ? meta.efforts
      : state.modelThoughtLevels?.[modelVal];
  if (Array.isArray(allowedIds)) {
    return allowedIds.map((id) => baseMap.get(id) || { value: id, name: THOUGHT_LABELS[id] || id });
  }
  if (/orchestrator/i.test(modelVal || '')) return [];
  const allOpts = [...baseMap.values()];
  if (thoughtOpt?.options?.length) return thoughtOpt.options;
  return allOpts.filter((o) => o.value !== 'max');
}

function getEffectiveModelState() {
  const writable = getActiveWritableSession();
  const liveOpts = Array.isArray(writable?.configOptions) && writable.configOptions.length
    ? writable.configOptions
    : state.knownConfigOptions || [];
  const catalogModelOpt = (state.knownConfigOptions || []).find((o) => o.id === 'model') || null;
  const liveModelOpt = liveOpts.find((o) => o.id === 'model') || null;
  // Prefer richer/fresher catalog options if live session has fewer or outdated entries
  const modelOpt = (catalogModelOpt && (!liveModelOpt || (catalogModelOpt.options?.length || 0) > (liveModelOpt.options?.length || 0)))
    ? { ...catalogModelOpt, currentValue: liveModelOpt?.currentValue || catalogModelOpt.currentValue }
    : (liveModelOpt || catalogModelOpt);
  const thoughtOpt = liveOpts.find((o) => o.id === 'thought_level')
    || (state.knownConfigOptions || []).find((o) => o.id === 'thought_level')
    || null;
  const modelVal = writable
    ? (writable.modelId || modelOpt?.currentValue || state.pendingModelId || state.config?.defaultModel || '')
    : (state.pendingModelId || state.config?.defaultModel || modelOpt?.currentValue || '');
  const allowedThoughts = getAllowedThoughtLevels(modelVal, thoughtOpt);
  let thoughtVal = writable
    ? (writable.thoughtLevel || thoughtOpt?.currentValue || state.pendingThoughtLevel || state.config?.defaultThoughtLevel || '')
    : (state.pendingThoughtLevel || state.config?.defaultThoughtLevel || thoughtOpt?.currentValue || '');
  if (allowedThoughts.length > 0 && !allowedThoughts.some((t) => t.value === thoughtVal)) {
    thoughtVal = allowedThoughts.find((t) => t.value === 'high')?.value || allowedThoughts[0].value;
  }
  if (allowedThoughts.length === 0) thoughtVal = '';

  const modelName = modelOpt?.options?.find((o) => o.value === modelVal)?.name
    || KNOWN_MODEL_DISPLAY[modelVal]
    || (modelVal ? formatModelDisplay(modelVal) : '默认模型');
  const thoughtName = allowedThoughts.find((o) => o.value === thoughtVal)?.name || THOUGHT_LABELS[thoughtVal] || '';
  return { writable, modelOpt, thoughtOpt, allowedThoughts, modelVal, thoughtVal, modelName, thoughtName };
}

function getModelQuotaBadgeHtml(modelOption) {
  const mVal = String(modelOption?.value || '').toLowerCase();
  const meta = state.modelMetaById?.[modelOption?.value] || null;
  // 1. Direct per-model quota metadata if provided by backend (flat or { fiveHour, weekly })
  const rawQuota = modelOption?.quota || meta?.quota || null;
  const direct = rawQuota && (rawQuota.fiveHour || rawQuota.weekly)
    ? ((rawQuota.fiveHour && !rawQuota.fiveHour.disabled) ? rawQuota.fiveHour : (rawQuota.weekly || rawQuota.fiveHour))
    : rawQuota;
  if (direct && (direct.percentNum != null || direct.percent || direct.disabled)) {
    const sev = getQuotaSeverityClass(direct);
    const pct = direct.disabled || direct.percentNum == null ? 0 : Math.min(100, Math.max(0, direct.percentNum));
    const cd = formatQuotaCountdown(direct.resetAtIso, true) || '';
    const txt = direct.disabled ? '停用' : `${direct.percent || `${Math.round(pct)}%`}`;
    return `
      <span class="model-pop-quota ${sev}" title="${escapeHtml(direct.resetAt ? `重置：${direct.resetAt}` : '实时配额')}">
        <span class="model-pop-qbar"><i style="width:${pct}%"></i></span>
        <span class="model-pop-qtxt">${escapeHtml(txt)}${cd ? ` · ${escapeHtml(cd)}` : ''}</span>
      </span>
    `;
  }
  // 2. Fallback to grouped live usage rows (preferring backend meta.groupKey)
  const rows = state.usage?.rows || [];
  if (!rows.length) return '';
  const groups = groupQuotaRows(rows);
  const gKey = meta?.groupKey || (/gemini|orchestrator/i.test(mVal) ? 'gemini' : 'claude');
  const bucket = groups.find((g) => g.key === gKey);
  if (!bucket) return '';
  const row = (bucket.fiveHour && !bucket.fiveHour.disabled) ? bucket.fiveHour : (bucket.weekly || bucket.fiveHour);
  if (!row) return '';
  const sev = getQuotaSeverityClass(row);
  const pct = row.disabled || row.percentNum == null ? 0 : Math.min(100, Math.max(0, row.percentNum));
  const prio = pickPriorityReset(bucket.fiveHour, bucket.weekly);
  const cd = prio?.row ? (formatQuotaCountdown(prio.row.resetAtIso, true) || '') : '';
  const txt = row.disabled ? '停用' : (row.percent || `${Math.round(pct)}%`);
  const titleHint = `${bucket.fullTitle} · ${row.disabled ? '当前受限' : `剩余 ${txt}`}${prio?.row?.resetAt ? ` · ${prio.label} ${prio.row.resetAt}` : ''}`;
  return `
    <span class="model-pop-quota ${sev}" title="${escapeHtml(titleHint)}">
      <span class="model-pop-qbar"><i style="width:${pct}%"></i></span>
      <span class="model-pop-qtxt">${escapeHtml(txt)}${cd ? ` · ${escapeHtml(cd)}` : ''}</span>
    </span>
  `;
}

function mergeKnownConfigOptions(nextOpts = []) {
  if (!Array.isArray(nextOpts) || !nextOpts.length) return;
  const curList = Array.isArray(state.knownConfigOptions) ? state.knownConfigOptions : [];
  const curModelOpt = curList.find((o) => o.id === 'model');
  const nextModelOpt = nextOpts.find((o) => o.id === 'model');
  const curLen = curModelOpt?.options?.length || 0;
  const nextLen = nextModelOpt?.options?.length || 0;
  if (curModelOpt && nextModelOpt && nextLen < curLen) {
    // Preserve richer dynamic /api/models catalog while adopting updated currentValue & non-model options
    const mergedModel = { ...curModelOpt, currentValue: nextModelOpt.currentValue || curModelOpt.currentValue };
    state.knownConfigOptions = [mergedModel, ...nextOpts.filter((o) => o.id !== 'model')];
  } else {
    state.knownConfigOptions = nextOpts;
  }
}

function buildEffectiveModelIdLocal(modelId, thoughtLevel) {
  const m = String(modelId || '').trim();
  const t = String(thoughtLevel || '').trim();
  if (!m) return '';
  if (!t || /^gemini-pro-orchestrator/i.test(m)) return m;
  return `${m}-${t}`;
}

function applyModelCatalogPayload(data) {
  if (!data) return;
  if (Array.isArray(data.knownConfigOptions) && data.knownConfigOptions.length) {
    state.knownConfigOptions = data.knownConfigOptions;
  } else if (Array.isArray(data.configOptions) && data.configOptions.length) {
    state.knownConfigOptions = data.configOptions;
  }
  const thoughtLevels = data.modelThoughtLevels || data.modelCatalog?.modelThoughtLevels || data.catalog?.modelThoughtLevels;
  if (thoughtLevels && typeof thoughtLevels === 'object') {
    state.modelThoughtLevels = { ...DEFAULT_MODEL_THOUGHT_LEVELS, ...thoughtLevels };
  }
  const modelList = Array.isArray(data.models) && data.models.length
    ? data.models
    : (Array.isArray(data.modelCatalog?.models) && data.modelCatalog.models.length
      ? data.modelCatalog.models
      : (Array.isArray(data.catalog?.models) ? data.catalog.models : []));
  if (modelList.length) {
    const metaById = {};
    const options = [];
    for (const m of modelList) {
      const val = m.id || m.value;
      if (!val) continue;
      metaById[val] = m;
      options.push({
        value: val,
        name: m.name || m.displayName || KNOWN_MODEL_DISPLAY[val] || formatModelDisplay(val),
        description: m.description || '',
        quota: m.quota || null,
      });
      if (Array.isArray(m.thoughtLevels || m.efforts)) {
        state.modelThoughtLevels[val] = m.thoughtLevels || m.efforts;
      }
    }
    state.modelMetaById = { ...state.modelMetaById, ...metaById };
    if (options.length) {
      const existing = (state.knownConfigOptions || []).filter((o) => o.id !== 'model');
      const prevModel = (state.knownConfigOptions || []).find((o) => o.id === 'model');
      state.knownConfigOptions = [
        { ...(prevModel || {}), id: 'model', name: 'Model', options },
        ...existing,
      ];
    }
  }
  if (data.usage && Array.isArray(data.usage.rows)) {
    state.usage = data.usage;
    state.usageLoadedAt = Date.now();
    renderQuotaMini();
  }
}

async function refreshModelsAndQuota() {
  if (state.modelsRefreshing) return;
  state.modelsRefreshing = true;
  if (state.modelPopoverOpen) renderModelPopover();
  try {
    const [modelRes] = await Promise.allSettled([
      api('/api/models/refresh', { method: 'POST' }).catch(() => api('/api/models').catch(() => api('/api/settings'))),
      loadUsage(true),
    ]);
    if (modelRes.status === 'fulfilled' && modelRes.value) {
      applyModelCatalogPayload(modelRes.value);
    }
    sfx.success();
    showToast('已刷新最新模型列表与实时配额', 1800);
  } catch (err) {
    sfx.error();
    showToast(err?.message || '刷新模型失败', 2600);
  } finally {
    state.modelsRefreshing = false;
    renderTopbar();
    renderComposerMeta();
    if (state.modelPopoverOpen) renderModelPopover();
  }
}

function renderModelPopover() {
  const pop = $('modelPopover');
  if (!pop) return;
  if (!state.modelPopoverOpen) {
    pop.classList.add('hidden');
    return;
  }
  const { modelOpt, thoughtOpt, modelVal, thoughtVal } = getEffectiveModelState();
  const models = modelOpt?.options || [];

  if (!models.length) {
    pop.classList.add('hidden');
    state.modelPopoverOpen = false;
    return;
  }

  const orchModels = models.filter((m) => /orchestrator/i.test(m.value) || /^Orchestrator/i.test(m.name));
  const regularModels = models.filter((m) => !orchModels.includes(m));
  const isOrchSelected = orchModels.some((m) => m.value === modelVal);

  // Place Orchestrator right after Gemini family and before Claude/other family
  const geminiModels = regularModels.filter((m) => /gemini/i.test(m.value));
  const otherModels = regularModels.filter((m) => !/gemini/i.test(m.value));

  const renderRegularRow = (m) => {
    const isSel = m.value === modelVal;
    const allowed = getAllowedThoughtLevels(m.value, thoughtOpt);
    const quotaHtml = getModelQuotaBadgeHtml(m);
    return `
      <div class="model-pop-group ${isSel ? 'selected' : ''}">
        <button type="button" class="model-pop-row ${isSel ? 'active' : ''}" data-pick-model="${escapeHtml(m.value)}">
          <span class="model-pop-name">${escapeHtml(m.name)}</span>
          <span class="model-pop-right">
            ${quotaHtml}
            ${isSel ? ico('check', 'ico-xs') : ''}
          </span>
        </button>
        ${isSel && allowed.length ? `
          <div class="thought-sub-tier" role="group" aria-label="思考深度">
            <span class="thought-sub-label">${ico('brain', 'ico-xs')}<span>思考深度</span></span>
            <div class="thought-pills">
              ${allowed.map((t) => `
                <button type="button" class="thought-pill ${t.value === thoughtVal ? 'active' : ''}" data-pick-thought="${escapeHtml(t.value)}">${escapeHtml(t.name)}</button>
              `).join('')}
            </div>
          </div>
        ` : ''}
      </div>
    `;
  };

  const orchQuotaHtml = orchModels.length ? getModelQuotaBadgeHtml(orchModels[0]) : '';
  const orchRowHtml = orchModels.length ? `
    <div class="model-pop-group ${isOrchSelected ? 'selected' : ''}">
      <button type="button" class="model-pop-row ${isOrchSelected ? 'active' : ''}" data-pick-model="${escapeHtml(isOrchSelected ? modelVal : orchModels[0].value)}">
        <span class="model-pop-name">Orchestrator</span>
        <span class="model-pop-right">
          ${orchQuotaHtml}
          ${isOrchSelected ? ico('check', 'ico-xs') : ''}
        </span>
      </button>
      ${isOrchSelected ? `
        <div class="thought-sub-tier" role="group" aria-label="编排引擎">
          <span class="thought-sub-label">${ico('layers', 'ico-xs')}<span>编排引擎</span></span>
          <div class="thought-pills">
            ${orchModels.map((om) => {
              const shortLabel = (om.name.match(/\(([^)]+)\)/)?.[1]) || om.name.replace(/^Orchestrator\s*/i, '') || om.value;
              return `<button type="button" class="thought-pill ${om.value === modelVal ? 'active' : ''}" data-pick-model="${escapeHtml(om.value)}">${escapeHtml(shortLabel)}</button>`;
            }).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  ` : '';

  const isAlreadyDefault = (state.config?.defaultModel === modelVal)
    && (!thoughtVal || state.config?.defaultThoughtLevel === thoughtVal);

  pop.classList.remove('hidden');
  pop.innerHTML = `
    <div class="model-pop-head">
      <span>选择模型与思考深度</span>
      <button type="button" class="btn btn-ghost btn-xs model-refresh-btn ${state.modelsRefreshing ? 'is-spinning' : ''}" data-refresh-models="1" ${state.modelsRefreshing ? 'disabled' : ''} title="实时探测最新模型列表与配额">
        ${ico('refresh', 'ico-xs')}
        <span>${state.modelsRefreshing ? '刷新中...' : '刷新模型'}</span>
      </button>
    </div>
    <div class="model-pop-list">
      ${geminiModels.map(renderRegularRow).join('')}
      ${orchRowHtml}
      ${otherModels.map(renderRegularRow).join('')}
    </div>
    <div class="model-pop-foot">
      <span class="model-pop-hint">${isAlreadyDefault ? '已是新建会话默认配置' : '当前切换即时生效'}</span>
      ${!isAlreadyDefault ? `<button type="button" class="btn btn-ghost btn-xs" data-save-default-model="1">设为新建默认</button>` : ''}
    </div>
  `;
}

function syncPopoverFocusBlur() {
  const anyOpen = Boolean(
    state.modelPopoverOpen
    || state.pluginPopoverOpen
    || state.tplPopoverOpen
    || state.atFileOpen
    || ($('slashPopover') && !$('slashPopover').classList.contains('hidden')),
  );
  document.body.classList.toggle('popover-open', anyOpen);
}

function syncDrawerFocusBlur() {
  const backdropVisible = $('mobileBackdrop') && !$('mobileBackdrop').classList.contains('hidden');
  document.body.classList.toggle('drawer-open', Boolean(backdropVisible));
}

function hideModelPopover() {
  state.modelPopoverOpen = false;
  const pop = $('modelPopover');
  if (pop) pop.classList.add('hidden');
  const btn = $('modelTierBtn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  syncPopoverFocusBlur();
}

function renderComposerMeta() {
  const extrasEl = $('composerExtras');
  const extrasBtn = $('composerExtrasBtn');
  if (extrasEl) extrasEl.classList.toggle('collapsed', !state.composerExtrasOpen);
  if (extrasBtn) {
    extrasBtn.classList.toggle('active', state.composerExtrasOpen);
    extrasBtn.setAttribute('aria-expanded', state.composerExtrasOpen ? 'true' : 'false');
  }
  document.body.classList.toggle('composer-extras-open', state.composerExtrasOpen);

  const writable = getActiveWritableSession();
  const modelBtn = $('modelTierBtn');
  if (modelBtn) {
    const ms = getEffectiveModelState();
    const hasModels = Boolean(ms.modelOpt?.options?.length);
    modelBtn.classList.toggle('hidden', !hasModels);
    if (hasModels) {
      const compactModel = ms.modelName
        .replace(/^Gemini\s+/i, 'G')
        .replace(/^Claude\s+/i, 'C')
        .replace(/^Orchestrator\s*\(([^)]+)\)/i, 'Orch·$1');
      const thBadge = ms.thoughtName ? `<span class="model-tier-sep">·</span><span class="model-tier-th">${escapeHtml(ms.thoughtName)}</span>` : '';
      modelBtn.innerHTML = `${ico('cpu', 'ico-xs')}<span class="model-tier-name">${escapeHtml(compactModel)}</span>${thBadge}${ico('chevronDown', 'ico-xs')}`;
      modelBtn.setAttribute('aria-expanded', state.modelPopoverOpen ? 'true' : 'false');
    }
  }
  if (state.modelPopoverOpen) renderModelPopover();

  if (state.activeKind === 'draft' && state.newDraft) {
    $('promptInput').placeholder = state.newDraft.target === 'desktop'
      ? '输入首条指令，双端同步创建任务...'
      : '输入首条指令，本地引擎启动任务...';
    $('ctxUsageBadge').textContent = '';
    return;
  }

  if (state.activeKind === 'desktop' && state.activeDesktop) {
    const isDispatch = state.desktopSendMode === 'dispatch';
    $('promptInput').placeholder = isDispatch
      ? '输入任务派单给桌面端...'
      : '输入指令续聊...';
    if (!writable) {
      const inTok = state.activeDesktop.tokens?.input || 0;
      $('ctxUsageBadge').textContent = inTok ? `${fmtTokens(inTok)} / 1M` : '';
      return;
    }
  } else {
    $('promptInput').placeholder = '输入指令或 / 命令...';
  }

  const s = writable;
  if (!s) {
    $('ctxUsageBadge').textContent = '';
    return;
  }

  const used = s.usage?.used || 0;
  const size = s.usage?.size || 1048576;
  $('ctxUsageBadge').textContent = `${fmtTokens(used)} / ${fmtTokens(size)}`;
}

function renderComposerState() {
  const s = getActiveWritableSession();
  const running = Boolean(s && (s.status === 'running' || s.status === 'awaiting_permission'));
  const stopBtn = $('stopBtn');
  const sendBtn = $('sendBtn');
  if (stopBtn) {
    stopBtn.classList.toggle('hidden', !running);
  }
  if (sendBtn) {
    sendBtn.classList.remove('stop');
    sendBtn.classList.toggle('is-queued-mode', running && state.runningSendPolicy === 'queue');
    sendBtn.classList.toggle('is-interrupt-mode', running && state.runningSendPolicy === 'interrupt');
    sendBtn.innerHTML = ico('arrowUp');
    sendBtn.title = running
      ? (state.runningSendPolicy === 'interrupt'
        ? '立即插话发送（将中断当前回合），或 /btw 并行旁白'
        : '加入待发队列（当前回合后自动发出），或 /btw 并行旁白')
      : '发送';
  }
  renderAttachStrip();
  renderQueueStrip();
  syncBtwTriggerUi();
}

function scrollRightBtwBottom() {
  const rb = $('rightBody');
  if (!rb) return;
  requestAnimationFrame(() => {
    rb.scrollTop = rb.scrollHeight;
  });
}

function openBtwPanel({ focusInput = true } = {}) {
  state.previewData = null;
  state.btwClearConfirm = false;
  openRightPane('btw');
  syncSlidingTabs($('rightPane'));
  loadBtwThreadForCurrent();
  scrollRightBtwBottom();
  if (focusInput) {
    setTimeout(() => $('btwPanelInput')?.focus(), 80);
  }
}

function formatBtwMergeText(entries = []) {
  const valid = entries.filter((e) => e && e.status === 'done' && (e.question || e.text));
  if (!valid.length) return '';
  if (valid.length === 1) {
    const e = valid[0];
    return [
      '【旁路提问合并】',
      `原旁路问题：${String(e.question || '').trim()}`,
      '',
      '旁路讨论结论：',
      String(e.text || '').trim(),
      '',
      '请结合上述旁路讨论结论继续推进当前主会话。',
    ].join('\n');
  }
  const blocks = valid.map((e, i) => [
    `### 旁路 #${i + 1}：${String(e.question || '').trim()}`,
    String(e.text || '').trim(),
  ].join('\n')).join('\n\n');
  return [
    `【旁路提问汇总合并 · 共 ${valid.length} 条】`,
    '',
    blocks,
    '',
    '请结合上述旁路讨论结论继续推进当前主会话。',
  ].join('\n');
}

async function mergeBtwEntriesToMain(entries = [], { prefillOnly = false } = {}) {
  const valid = entries.filter((e) => e && e.status === 'done' && (e.question || e.text));
  if (!valid.length) {
    showToast('没有可合并的已完成旁路记录', 2000);
    return;
  }
  const mergedText = formatBtwMergeText(valid);
  if (!mergedText) return;

  if (prefillOnly) {
    const ta = $('promptInput');
    ta.value = ta.value.trim() ? `${ta.value.trim()}\n\n${mergedText}` : mergedText;
    saveCurrentDraft();
    autoResizeTextarea();
    if (window.innerWidth <= 1120) closeRightPane();
    sfx.command();
    ta.focus();
    showToast('已将旁路结论带入主输入框，可微调后发送', 2200);
    return;
  }

  const info = getCurrentTargetInfo();
  const btwIds = valid.map((e) => e.btwId);

  // Send into main conversation (respecting running queue/interrupt policy)
  const runningSess = getActiveWritableSession();
  const isRunning = Boolean(runningSess && (runningSess.status === 'running' || runningSess.status === 'awaiting_permission'));
  let sentOk = false;
  if (isRunning && !(state.activeKind === 'desktop' && state.desktopSendMode === 'dispatch')) {
    if (state.runningSendPolicy === 'interrupt') {
      sentOk = await dispatchMessagePayload({ text: mergedText, atts: [], interrupt: true });
    } else {
      state.messageQueue.push({
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        targetKey: getCurrentTargetKey(),
        text: mergedText,
        attachments: [],
        createdAt: Date.now(),
      });
      renderQueueStrip();
      showToast(`已将 ${valid.length} 条旁路结论加入主会话待发队列并清除侧栏记录`, 2400);
      sentOk = true;
    }
  } else {
    sentOk = await dispatchMessagePayload({ text: mergedText, atts: [], interrupt: false });
    if (sentOk) {
      showToast(`已将 ${valid.length} 条旁路结论合并进主会话并清除侧栏记录`, 2200);
    }
  }

  if (!sentOk) return;

  if (info) {
    try {
      const res = await api('/api/btw/thread/merge', {
        method: 'POST',
        body: JSON.stringify({ kind: info.kind, id: info.id, btwIds }),
      });
      if (Array.isArray(res?.entries)) {
        state.btwThreads.set(info.key, res.entries);
        pruneCollection(state.btwThreads, 200);
      }
    } catch {}
  }
  sfx.success();
  syncBtwTriggerUi();
  renderContextBar();
  if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw') {
    renderRightPane();
  }
  if (window.innerWidth <= 1120) closeRightPane();
}

function renderQueueStrip() {
  const strip = $('queueStrip');
  if (!strip) return;
  const curKey = getCurrentTargetKey();
  const list = state.messageQueue.filter((q) => q.targetKey === curKey);
  if (!list.length) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  const paused = Boolean(state.stoppedByUser);
  strip.classList.remove('hidden');
  strip.innerHTML = `
    <div class="queue-strip-head">
      <span class="queue-strip-title">${ico('clock', 'ico-xs')}<span>待发队列 (${list.length}) · ${paused ? '已停止暂停自动发送' : '当前回合结束后自动发出'}</span></span>
      ${paused ? `<button type="button" class="btn btn-primary btn-xs" data-queue-resume="1">${ico('send', 'ico-xs')}<span>继续队列</span></button>` : ''}
    </div>
    <div class="queue-items">
      ${list.map((q) => `
        <div class="queue-item" data-queue-id="${escapeHtml(q.id)}">
          <span class="queue-item-text">${ico('cornerDownRight', 'ico-xs')}<span>${escapeHtml(q.text || `[${q.attachments?.length || 0} 个附件]`)}</span></span>
          <div class="queue-item-actions">
            <button type="button" class="btn btn-ghost btn-xs" data-queue-now="${escapeHtml(q.id)}" title="立即中断当前回合发送">立即插话</button>
            <button type="button" class="icon-btn btw-mini-btn" data-queue-del="${escapeHtml(q.id)}" title="取消排队">${ico('close', 'ico-xs')}</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderQuickCommands() {
  const row = $('quickCommandsRow');
  if (!row) return;
  row.innerHTML = QUICK_COMMANDS.map((q) => `
    <button type="button" class="phrase-chip quick-cmd-chip" data-quick-cmd="${escapeHtml(q.cmd)}" title="${escapeHtml(q.cmd)} — ${escapeHtml(q.desc)}">
      <span class="quick-cmd-name">${escapeHtml(q.cmd)}</span>
    </button>
  `).join('');
}

function renderAttachStrip() {
  const strip = $('attachStrip');
  if (!state.attachments.length) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = state.attachments.map((a, idx) => `
    <span class="attach-chip">
      ${a.kind === 'image' && a.previewUrl ? `<img src="${escapeHtml(a.previewUrl)}" data-lightbox="${escapeHtml(a.previewUrl)}" />` : ico('paperclip', 'ico-xs')}
      <span style="max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(a.name)}</span>
      <button type="button" data-rm-att="${idx}" style="color:var(--text-muted);display:inline-flex;">${ico('close', 'ico-xs')}</button>
    </span>
  `).join('');
}

function formatQuotaCountdown(isoStr = '', compact = true) {
  if (!isoStr) return '';
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) return '';
  const diffMs = ts - Date.now();
  if (diffMs <= 60 * 1000) return compact ? '即将' : '即将重置';
  const totalMin = Math.ceil(diffMs / 60000);
  if (totalMin < 60) {
    return compact ? `${totalMin}m` : `${totalMin}分钟后`;
  }
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    if (compact) return totalHours < 10 && remMin >= 5 ? `${totalHours}h${remMin}m` : `${totalHours}h`;
    return remMin > 0 ? `${totalHours}小时${remMin}分后` : `${totalHours}小时后`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  if (compact) return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
  return remHours > 0 ? `${days}天${remHours}小时后` : `${days}天后`;
}

function getQuotaSeverityClass(row) {
  if (!row || row.disabled || row.percentNum == null) return 'off';
  if (row.percentNum <= 15) return 'crit';
  if (row.percentNum <= 35) return 'low';
  return '';
}

function groupQuotaRows(rows = []) {
  const groups = [
    { key: 'gemini', title: 'Gemini', fullTitle: 'Gemini 模型', fiveHour: null, weekly: null },
    { key: 'claude', title: 'Claude', fullTitle: 'Claude & GPT', fiveHour: null, weekly: null },
  ];
  for (const r of rows) {
    const gKey = r.groupKey || (String(r.group || '').toLowerCase().includes('gemini') ? 'gemini' : 'claude');
    const wKey = r.windowKey || (String(r.metric || '').toLowerCase().includes('five') ? '5h' : 'week');
    const bucket = groups.find((g) => g.key === gKey);
    if (!bucket) continue;
    if (wKey === '5h') bucket.fiveHour = r;
    else if (wKey === 'week') bucket.weekly = r;
  }
  return groups.filter((g) => g.fiveHour || g.weekly);
}

function pickPriorityReset(fiveHour, weekly) {
  const hasReset = (r) => Boolean(r && (r.resetAtIso || r.resetAt));
  const weekUrgent = weekly && !weekly.disabled && weekly.percentNum != null && weekly.percentNum <= 15;
  const fiveDisabled = Boolean(fiveHour && fiveHour.disabled);
  const fiveUrgent = fiveHour && !fiveHour.disabled && fiveHour.percentNum != null && fiveHour.percentNum <= 35;

  if ((weekUrgent || fiveDisabled) && hasReset(weekly)) {
    return { row: weekly, label: '周重置' };
  }
  if (fiveUrgent && hasReset(fiveHour)) {
    return { row: fiveHour, label: '5h重置' };
  }
  if (hasReset(fiveHour) && hasReset(weekly)) {
    const t5 = Date.parse(fiveHour.resetAtIso || '');
    const tw = Date.parse(weekly.resetAtIso || '');
    if (!Number.isNaN(t5) && !Number.isNaN(tw)) {
      return t5 <= tw ? { row: fiveHour, label: '5h重置' } : { row: weekly, label: '周重置' };
    }
    return { row: fiveHour, label: '5h重置' };
  }
  if (hasReset(fiveHour)) return { row: fiveHour, label: '5h重置' };
  if (hasReset(weekly)) return { row: weekly, label: '周重置' };
  return null;
}

function renderQuotaMini() {
  const box = $('quotaMini');
  if (!box) return;
  box.classList.toggle('open', state.quotaTipsOpen);
  box.setAttribute('aria-expanded', state.quotaTipsOpen ? 'true' : 'false');

  const rows = state.usage?.rows || [];
  if (!rows.length) {
    box.innerHTML = `<div class="qm-loading">${ico('activity', 'ico-xs')}<span>${state.usageLoading ? '额度查询中...' : '点击查看额度与重置时间'}</span></div>`;
    return;
  }

  const groups = groupQuotaRows(rows);
  if (!groups.length) {
    box.innerHTML = `<div class="qm-loading">${ico('activity', 'ico-xs')}<span>点击查看详细额度</span></div>`;
    return;
  }

  box.innerHTML = groups.map((g) => {
    const f5 = g.fiveHour;
    const fw = g.weekly;
    const f5Val = f5 ? (f5.disabled ? '停用' : f5.percent) : '--';
    const fwVal = fw ? (fw.disabled ? '停用' : fw.percent) : '--';
    const f5Cls = getQuotaSeverityClass(f5);
    const fwCls = getQuotaSeverityClass(fw);

    const prio = pickPriorityReset(f5, fw);
    let resetShort = '';
    let resetHint = '';
    if (prio?.row) {
      resetShort = formatQuotaCountdown(prio.row.resetAtIso, true) || (prio.row.resetAt || '').slice(0, 11);
      resetHint = `${prio.label}：${prio.row.resetAt || ''}`;
    }

    return `
      <div class="qm-row">
        <span class="qm-model">${escapeHtml(g.title)}</span>
        <span class="qm-metrics">
          <span class="qm-item"><em class="qm-k">5h</em><strong class="qm-v ${f5Cls}">${escapeHtml(f5Val)}</strong></span>
          <span class="qm-sep">·</span>
          <span class="qm-item"><em class="qm-k">周</em><strong class="qm-v ${fwCls}">${escapeHtml(fwVal)}</strong></span>
        </span>
        <span class="qm-reset" title="${escapeHtml(resetHint)}">${escapeHtml(resetShort || '-')}</span>
      </div>
    `;
  }).join('');
}

function renderQuotaTips() {
  const pop = $('quotaTipsPopover');
  if (!pop) return;
  if (!state.quotaTipsOpen) {
    pop.classList.add('hidden');
    return;
  }
  pop.classList.remove('hidden');

  const rows = state.usage?.rows || [];
  const groups = groupQuotaRows(rows);
  const updatedStr = state.usage?.fetchedAt
    ? new Date(state.usage.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
    : '';

  const renderMetricRow = (label, row) => {
    if (!row) {
      return `
        <div class="qt-metric">
          <div class="qt-metric-top">
            <span class="qt-metric-label">${label}</span>
            <span class="qt-metric-val off">暂无数据</span>
          </div>
        </div>
      `;
    }
    const sev = getQuotaSeverityClass(row);
    const pct = row.disabled || row.percentNum == null ? 0 : Math.min(100, Math.max(0, row.percentNum));
    const cd = formatQuotaCountdown(row.resetAtIso, false);
    const resetLabel = row.disabled
      ? (row.resetAt ? `重置：${row.resetAt}` : '当前窗口不可用（受周额度或限制影响）')
      : (row.resetAt ? `重置：${row.resetAt}` : '暂无重置时间');
    return `
      <div class="qt-metric">
        <div class="qt-metric-top">
          <span class="qt-metric-label">${label}</span>
          <span class="qt-metric-val ${sev}">${escapeHtml(row.disabled ? '停用' : `剩余 ${row.percent}`)}</span>
        </div>
        <div class="quota-bar full ${row.disabled ? 'disabled' : sev}">
          <i style="width:${pct}%"></i>
        </div>
        <div class="qt-metric-reset">
          <span>${escapeHtml(resetLabel)}</span>
          ${cd ? `<span>${escapeHtml(cd)}</span>` : ''}
        </div>
      </div>
    `;
  };

  pop.innerHTML = `
    <div class="qt-head">
      <div class="qt-title-wrap">
        ${ico('activity', 'ico-sm')}
        <span class="qt-title">模型额度</span>
        ${updatedStr ? `<span class="qt-updated">${escapeHtml(updatedStr)}</span>` : ''}
      </div>
      <div class="qt-head-actions">
        <button type="button" class="icon-btn" data-qt-refresh="1" ${state.usageLoading ? 'disabled' : ''} title="立即强制刷新额度">
          ${ico('refresh', 'ico-xs')}
        </button>
        <button type="button" class="icon-btn" data-qt-close="1" title="关闭">
          ${ico('close', 'ico-xs')}
        </button>
      </div>
    </div>
    ${groups.length
      ? groups.map((g) => `
          <div class="qt-group">
            <div class="qt-group-name"><span>${escapeHtml(g.fullTitle)}</span></div>
            ${renderMetricRow('5 小时额度', g.fiveHour)}
            ${renderMetricRow('周额度', g.weekly)}
          </div>
        `).join('')
      : `<div class="qt-foot-note">${state.usageLoading ? '正在获取最新额度...' : escapeHtml(state.usage?.raw || '暂无额度数据，点击右上角刷新重试')}</div>`
    }
    <div class="qt-foot-note">${state.usageLoading ? '正在刷新最新额度...' : '每轮回复后自动刷新 · 前台每 5 分钟同步'}</div>
  `;
}

function hideQuotaTips() {
  if (!state.quotaTipsOpen) return;
  state.quotaTipsOpen = false;
  $('quotaTipsPopover')?.classList.add('hidden');
  renderQuotaMini();
}

function toggleQuotaTips() {
  if (state.quotaTipsOpen) {
    sfx.modalClose();
    hideQuotaTips();
    return;
  }
  state.quotaTipsOpen = true;
  sfx.modalOpen();
  renderQuotaMini();
  renderQuotaTips();
  // 0ms instant open; silently refresh in background only if empty or stale > 60s
  if (!state.usage?.rows?.length || Date.now() - state.usageLoadedAt >= 60 * 1000) {
    loadUsage(false);
  }
}

// --- Sending (/btw Side-Question, Running Queue / Interrupt, In-Place Continuation / Dispatch / LAN Prompt) ---
async function handleStopCurrent() {
  const runningSess = getActiveWritableSession();
  if (!runningSess || (runningSess.status !== 'running' && runningSess.status !== 'awaiting_permission')) {
    return;
  }
  state.stoppedByUser = true;
  renderQueueStrip();
  try {
    await api(`/api/sessions/${encodeURIComponent(runningSess.id)}/cancel`, { method: 'POST' });
    sfx.error();
    const hasQueue = state.messageQueue.some((q) => q.targetKey === getCurrentTargetKey());
    showToast(hasQueue ? '已停止当前回合（待发队列已暂停，可手动点「继续队列」）' : '已发送停止信号', 2400);
  } catch (err) {
    showToast(err.message, 3200);
  }
}

async function sendBtwQuestion(question) {
  const q = String(question || '').trim();
  if (!q) {
    showToast('请在 /btw 后输入旁白追问内容', 2200);
    return;
  }
  const ms = getEffectiveModelState();
  const payload = {
    question: q,
    modelId: ms.modelVal || state.pendingModelId || state.config?.defaultModel || '',
    thoughtLevel: ms.thoughtVal || state.pendingThoughtLevel || '',
  };
  let url = '';
  let origKind = 'lan';
  let origId = '';
  if (state.activeKind === 'desktop' && state.activeDesktop) {
    origKind = 'desktop';
    origId = state.activeDesktop.id;
    url = `/api/desktop/conversations/${encodeURIComponent(origId)}/btw`;
    payload.cwd = state.activeDesktop.workspacePath || state.config?.defaultCwd || '';
  } else if (state.activeKind === 'lan' && state.activeSession) {
    origKind = 'lan';
    origId = state.activeSession.id;
    url = `/api/sessions/${encodeURIComponent(origId)}/btw`;
    payload.cwd = state.activeSession.cwd || state.config?.defaultCwd || '';
  } else {
    const created = await createLanSession(state.config?.defaultCwd || '/');
    if (!created || !state.activeSession) return;
    origKind = 'lan';
    origId = state.activeSession.id;
    url = `/api/sessions/${encodeURIComponent(origId)}/btw`;
    payload.cwd = state.activeSession.cwd || state.config?.defaultCwd || '';
  }
  const origKey = `${origKind}:${origId}`;

  try {
    const res = await api(url, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res?.btwId && origKey) {
      upsertLocalBtwEntry(origKey, {
        btwId: res.btwId,
        targetKind: origKind,
        targetId: origId,
        question: q,
        text: '',
        thought: '',
        status: 'running',
        ts: res.ts || Date.now(),
        mergedAt: '',
      });
    }
    syncBtwTriggerUi();
    renderContextBar();
    if (origKey === getCurrentTargetKey()) {
      if ($('rightPane').classList.contains('collapsed') || state.rightTab !== 'btw') {
        openBtwPanel({ focusInput: false });
      } else {
        renderRightPane();
        scrollRightBtwBottom();
      }
    }
  } catch (err) {
    sfx.error();
    showToast(`旁路提问发送失败：${err.message}`, 3500);
  }
}

function sanitizeAttachmentForWire(att) {
  if (!att || typeof att !== 'object') return att;
  const { base64: _dropBase64, ...rest } = att;
  return rest;
}

function sanitizeAttachmentsForWire(atts = []) {
  return Array.isArray(atts) ? atts.map(sanitizeAttachmentForWire).filter(Boolean) : [];
}

async function dispatchMessagePayload({ text, atts = [], interrupt = false }) {
  const wireAtts = sanitizeAttachmentsForWire(atts);
  // Case 0: New Task Draft -> Smart Auto-Routed Desktop Native Creation or Local Engine
  if (state.activeKind === 'draft' && state.newDraft) {
    const draft = { ...state.newDraft };
    const draftSeq = draft.seq;
    state.incomingHandoff = null;
    renderHandoffBanner();
    const ms = getEffectiveModelState();
    if (draft.target === 'desktop') {
      showToast('正在双端同步创建桌面端任务...', 3000);
      try {
        const res = await api('/api/desktop/dispatch', {
          method: 'POST',
          body: JSON.stringify({
            prompt: text,
            cwd: draft.cwd,
            projectId: draft.matchedProjectId || draft.projectId || '',
            model: ms.modelVal || state.config?.defaultModel || 'pro',
            thoughtLevel: ms.thoughtVal || state.config?.defaultThoughtLevel || '',
            attachments: wireAtts,
          }),
        });
        hideToast();
        const stillOnDraft = state.activeKind === 'draft' && state.newDraft?.seq === draftSeq;
        if (stillOnDraft) state.newDraft = null;
        sfx.success();
        showToast('已同步创建，桌面端与网页端实时可见', 2400);
        if (res?.id) {
          if (stillOnDraft) await openDesktopConversation(res.id);
          loadDesktopSessions();
        } else {
          await loadDesktopSessions();
        }
        return true;
      } catch (err) {
        hideToast();
        state.bridgeOnline = false;
        showToast(`桌面端离线，已自动切换本地引擎发送（${err.message}）`, 3200);
        const stillOnDraft = state.activeKind === 'draft' && state.newDraft?.seq === draftSeq;
        if (!stillOnDraft) return false;
        state.newDraft = null;
        const created = await createLanSession(draft.cwd);
        if (!created || !state.activeSession) {
          $('promptInput').value = text;
          saveCurrentDraft();
          autoResizeTextarea();
          return false;
        }
      }
    } else {
      state.newDraft = null;
      const created = await createLanSession(draft.cwd);
      if (!created || !state.activeSession) {
        $('promptInput').value = text;
        saveCurrentDraft();
        autoResizeTextarea();
        return false;
      }
    }
  }

  // Case 1: Currently viewing a Desktop conversation -> IN-PLACE continuation or Dispatch
  if (state.activeKind === 'desktop' && state.activeDesktop) {
    const origDesk = state.activeDesktop;
    const origKey = `desktop:${origDesk.id}`;
    if (state.desktopSendMode === 'dispatch') {
      const ms = getEffectiveModelState();
      showToast('正在带上下文派单给桌面端...', 2500);
      try {
        const res = await api('/api/desktop/dispatch', {
          method: 'POST',
          body: JSON.stringify({
            prompt: text,
            model: ms.modelVal || state.pendingModelId || state.config?.defaultModel || 'pro',
            thoughtLevel: ms.thoughtVal || state.pendingThoughtLevel || '',
            projectId: origDesk.projectId || '',
            cwd: origDesk.workspacePath || '',
            fromConversationId: origDesk.id,
            attachments: wireAtts,
          }),
        });
        sfx.success();
        showToast('已派单至桌面端 Antigravity');
        if (res?.id && state.activeKind === 'desktop' && state.activeDesktop === origDesk) {
          await openDesktopConversation(res.id);
        }
        loadDesktopSessions();
        return true;
      } catch (err) {
        sfx.error();
        showToast(`桌面派单失败：${err.message}`, 4000);
        return false;
      }
    }

    const origLinked = state.linkedSession;
    const targetCwd = origDesk.workspacePath || state.config?.defaultCwd || '/';
    let optId = null;
    if (origLinked) {
      optId = `opt_${Date.now()}`;
      origLinked.items.push({
        id: optId,
        type: 'user',
        text,
        attachments: atts,
        ts: Date.now(),
        _optimistic: true,
      });
      if (state.desktopViewMode === 'swarm') state.desktopViewMode = 'chat';
      state.userScrolledUp = false;
      renderChat(true);
    }

    showToast(interrupt ? '正在中断当前回合并插话...' : (origLinked ? '正在原地续聊...' : `正在项目「${origDesk.projectName || '默认'}」中原地续聊...`), 2400);
    try {
      const res = await api(`/api/desktop/conversations/${encodeURIComponent(origDesk.id)}/handoff`, {
        method: 'POST',
        body: JSON.stringify({
          cwd: targetCwd,
          followUp: text,
          attachments: wireAtts,
          autoSend: true,
          interrupt,
          modelId: state.pendingModelId || undefined,
          thoughtLevel: state.pendingThoughtLevel || undefined,
        }),
      });
      hideToast();
      if (res?.session?.id) markSessionRunning(res.session.id);
      origDesk.linkedLanSessionId = res.session.id;
      bumpConversationActivityLocal(origDesk.id);
      const stillSameDesk = state.activeKind === 'desktop' && state.activeDesktop === origDesk;
      if (stillSameDesk) {
        state.linkedSession = res.session;
        if (res.userItem && !state.linkedSession.items.some((x) => x.id === res.userItem.id)) {
          state.linkedSession.items.push(res.userItem);
        }
        if (state.desktopViewMode === 'swarm') state.desktopViewMode = 'chat';
        state.userScrolledUp = false;
      }
      await loadLanSessions();
      if (state.activeKind === 'desktop' && state.activeDesktop === origDesk) {
        renderAll();
        scrollToBottom(true);
      }
      return true;
    } catch (err) {
      if (optId && origLinked && Array.isArray(origLinked.items)) {
        origLinked.items = origLinked.items.filter((x) => x.id !== optId);
      }
      if (getCurrentTargetKey() === origKey) {
        $('promptInput').value = text;
        saveCurrentDraft();
        autoResizeTextarea();
        renderChat(false);
      }
      sfx.error();
      showToast(err.message, 4000);
      return false;
    }
  }

  // Case 2: No active session yet -> auto-route if desktop online, otherwise local defaultCwd
  if (!state.activeSession) {
    const fallbackCwd = state.config?.defaultCwd || '/';
    const pred = predictNewTaskRouteLocal({ cwd: fallbackCwd });
    if (state.newSessionRoute !== 'lan' && pred.target === 'desktop') {
      const ms = getEffectiveModelState();
      try {
        const res = await api('/api/desktop/dispatch', {
          method: 'POST',
          body: JSON.stringify({
            prompt: text,
            cwd: fallbackCwd,
            projectId: pred.matchedProjectId || '',
            model: ms.modelVal || state.config?.defaultModel || 'pro',
            thoughtLevel: ms.thoughtVal || state.config?.defaultThoughtLevel || '',
            attachments: wireAtts,
          }),
        });
        if (res?.ok && res?.id) {
          sfx.success();
          showToast('已同步创建，桌面端与网页端实时可见', 2400);
          await openDesktopConversation(res.id);
          loadDesktopSessions();
          return true;
        }
      } catch {}
    }
    const created = await createLanSession(fallbackCwd);
    if (!created || !state.activeSession) return false;
  }

  // Case 3: Active standalone LAN session
  const origSess = state.activeSession;
  const origKey = `lan:${origSess.id}`;
  const optItem = {
    id: `opt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    type: 'user',
    text,
    attachments: atts,
    ts: Date.now(),
    _optimistic: true,
  };
  origSess.items.push(optItem);
  if (state.lanViewMode === 'swarm') state.lanViewMode = 'chat';
  state.userScrolledUp = false;
  renderChat(true);

  try {
    const res = await api(`/api/sessions/${encodeURIComponent(origSess.id)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ text, attachments: wireAtts, interrupt }),
    });
    markSessionRunning(origSess.id);
    if (res?.item) {
      const idx = origSess.items.findIndex((x) => x.id === optItem.id);
      if (idx >= 0) {
        if (origSess.items.some((x) => x.id === res.item.id)) {
          origSess.items.splice(idx, 1);
        } else {
          origSess.items[idx] = res.item;
        }
      } else if (!origSess.items.some((x) => x.id === res.item.id)) {
        origSess.items.push(res.item);
      }
      if (res.title) {
        origSess.title = res.title;
        updateLanListTitle(origSess.id, res.title);
      }
      origSess.status = 'running';
      origSess.attentionState = 'running';
      bumpConversationActivityLocal(origSess.id);
      if (state.activeKind === 'lan' && state.activeSession === origSess) {
        renderTopbar();
        renderActiveTasksPill();
        renderComposerState();
        renderChat(true);
      }
    }
    return true;
  } catch (err) {
    if (Array.isArray(origSess.items)) {
      origSess.items = origSess.items.filter((x) => x.id !== optItem.id);
    }
    if (state.activeKind === 'lan' && state.activeSession === origSess && getCurrentTargetKey() === origKey) {
      $('promptInput').value = text;
      saveCurrentDraft();
      autoResizeTextarea();
      renderChat(false);
    }
    sfx.error();
    showToast(err.message, 4000);
    return false;
  }
}

async function drainMessageQueueForTarget(targetKey, { manual = false } = {}) {
  if (!targetKey || state.drainingQueue) return;
  if (targetKey !== getCurrentTargetKey()) return;
  if (!manual && state.stoppedByUser) {
    renderQueueStrip();
    return;
  }
  const idx = state.messageQueue.findIndex((q) => q.targetKey === targetKey);
  if (idx < 0) return;
  const writable = getActiveWritableSession();
  if (writable && (writable.status === 'running' || writable.status === 'awaiting_permission')) return;
  if (manual) state.stoppedByUser = false;
  const next = state.messageQueue.splice(idx, 1)[0];
  renderQueueStrip();
  state.drainingQueue = true;
  try {
    await dispatchMessagePayload({ text: next.text, atts: next.attachments || [], interrupt: false });
  } finally {
    state.drainingQueue = false;
  }
}

async function handleSendOrStop() {
  stopVoiceDictation(true);
  const input = $('promptInput');
  const text = input.value.trim();
  const atts = [...state.attachments];
  if (!text && !atts.length) return;
  state.stoppedByUser = false;

  // Intercept /btw side-question FIRST — works both when idle AND while main session is running!
  const btwMatch = text.match(/^\/btw(?:\s+([\s\S]+))?$/i);
  if (btwMatch) {
    const q = (btwMatch[1] || '').trim();
    if (!q) {
      showToast('请在 /btw 后输入想追问的问题', 2200);
      input.focus();
      return;
    }
    input.value = '';
    saveCurrentDraft();
    autoResizeTextarea();
    hideSlashPopover();
    hideModelPopover();
    sfx.command();
    await sendBtwQuestion(q);
    return;
  }

  input.value = '';
  saveCurrentDraft();
  autoResizeTextarea();
  state.attachments = [];
  renderAttachStrip();
  hideSlashPopover();
  hideModelPopover();
  sfx.send();

  const runningSess = getActiveWritableSession();
  const isRunning = Boolean(runningSess && (runningSess.status === 'running' || runningSess.status === 'awaiting_permission'));
  if (isRunning && !(state.activeKind === 'desktop' && state.desktopSendMode === 'dispatch')) {
    if (state.runningSendPolicy === 'interrupt') {
      await dispatchMessagePayload({ text, atts, interrupt: true });
      return;
    }
    // Queue mode: append to per-conversation queue and auto-send on turn_done
    state.messageQueue.push({
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      targetKey: getCurrentTargetKey(),
      text,
      attachments: atts,
      createdAt: Date.now(),
    });
    renderQueueStrip();
    showToast('已加入待发队列，当前回合结束后将自动发送', 2200);
    return;
  }

  await dispatchMessagePayload({ text, atts, interrupt: false });
}

async function handleFilesPicked(fileList) {
  for (const file of Array.from(fileList || [])) {
    if (file.size > 15 * 1024 * 1024) {
      showToast(`${file.name} 超过 15MB 限制`, 3200);
      continue;
    }
    showToast(`正在上传 ${file.name}...`, 2000);
    try {
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
        reader.readAsDataURL(file);
      });
      const res = await api('/api/upload', {
        method: 'POST',
        body: JSON.stringify({
          name: file.name || `screenshot_${Date.now()}.png`,
          mimeType: file.type || 'application/octet-stream',
          base64,
        }),
      });
      state.attachments.push(sanitizeAttachmentForWire(res.attachment));
      renderAttachStrip();
    } catch (err) {
      showToast(`上传失败: ${err?.message || '读取或上传失败'}`, 3500);
    } finally {
      hideToast();
    }
  }
}

// --- Slash Popover ---
function showSlashPopover(filter = '') {
  const pop = $('slashPopover');
  const q = filter.toLowerCase();
  const writable = getActiveWritableSession();
  const seen = new Set();
  const merged = [];

  for (const b of BUILTIN_SLASH_COMMANDS) {
    seen.add(b.cmd.toLowerCase());
    merged.push(b);
  }

  for (const c of writable?.commands || []) {
    const cmd = c.name.startsWith('/') ? c.name : `/${c.name}`;
    if (seen.has(cmd.toLowerCase())) continue;
    seen.add(cmd.toLowerCase());
    merged.push({
      cmd,
      title: cmd,
      desc: c.description || '内置指令 / Skill',
    });
  }

  for (const p of state.config?.customPrompts || []) {
    if (seen.has(String(p.text || '').toLowerCase())) continue;
    merged.push({
      cmd: p.text,
      title: p.label,
      desc: p.text,
    });
  }

  const filtered = merged.filter((it) => {
    if (!q) return true;
    return (it.cmd || '').toLowerCase().includes(q)
      || (it.title || '').toLowerCase().includes(q)
      || (it.desc || '').toLowerCase().includes(q);
  }).slice(0, 26);

  if (!filtered.length) {
    pop.classList.add('hidden');
    return;
  }
  hideModelPopover();
  hidePluginPopover();
  hideTplPopover();
  pop.classList.remove('hidden');
  pop.innerHTML = filtered.map((it) => `
    <button type="button" class="slash-item" data-insert-cmd="${escapeHtml(it.cmd)}">
      <strong>${escapeHtml(it.title || it.cmd)}</strong>
      <span>${escapeHtml(it.desc)}</span>
    </button>
  `).join('');
  syncPopoverFocusBlur();
}

function hideSlashPopover() {
  $('slashPopover').classList.add('hidden');
  syncPopoverFocusBlur();
}

// --- @ Workspace File Autocomplete Popover ---
let atFileDebounceTimer = null;
let atFileRequestSeq = 0;

function hideAtFilePopover() {
  if (!state.atFileOpen && $('atFilePopover')?.classList.contains('hidden')) return;
  state.atFileOpen = false;
  state.atFileItems = [];
  state.atFileActiveIdx = 0;
  state.atFileStartIdx = -1;
  state.atFileEndIdx = -1;
  $('atFilePopover')?.classList.add('hidden');
  syncPopoverFocusBlur();
}

function detectAtFileTrigger(ta) {
  if (!ta) return null;
  const pos = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
  const before = ta.value.slice(0, pos);
  const m = before.match(/(^|[\s(\[{"'‘“])@([^\s@]*)$/);
  if (!m) return null;
  const query = m[2] || '';
  const startIdx = pos - query.length - 1;
  return { query, startIdx, endIdx: pos };
}

function renderAtFilePopover({ loading = false } = {}) {
  const pop = $('atFilePopover');
  if (!pop) return;
  const cwd = getActiveWorkspaceForWorkbench();
  const folder = cwd ? cwd.split('/').filter(Boolean).pop() || '/' : '工作区';
  const items = state.atFileItems || [];

  hideSlashPopover();
  hideModelPopover();
  hidePluginPopover();
  hideTplPopover();

  state.atFileOpen = true;
  pop.classList.remove('hidden');

  let listHtml = '';
  if (loading && !items.length) {
    listHtml = `<div class="at-file-empty">正在检索 ${escapeHtml(folder)} 文件...</div>`;
  } else if (!items.length) {
    listHtml = `<div class="at-file-empty">${state.atFileQuery ? '未找到匹配的工作区文件' : '当前工作区暂无可引用文件'}</div>`;
  } else {
    listHtml = items.map((f, idx) => {
      const rel = f.relPath || f.path || f.name || '';
      const name = f.name || rel.split('/').pop() || rel;
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      const isAct = idx === state.atFileActiveIdx;
      return `
        <button type="button" class="at-file-item ${isAct ? 'active' : ''}" role="option" aria-selected="${isAct ? 'true' : 'false'}" data-at-idx="${idx}">
          <span class="at-file-ico">${ico('file', 'ico-xs')}</span>
          <span class="at-file-main">
            <span class="at-file-name">${escapeHtml(name)}</span>
            ${dir ? `<span class="at-file-dir">${escapeHtml(dir)}</span>` : ''}
          </span>
        </button>
      `;
    }).join('');
  }

  pop.innerHTML = `
    <div class="at-file-head">
      <span>引用工作区文件 · ${escapeHtml(folder)}</span>
      <span class="at-file-hint">Enter 插入 · Esc 关闭</span>
    </div>
    <div class="at-file-list">${listHtml}</div>
  `;
  syncPopoverFocusBlur();
  const activeEl = pop.querySelector('.at-file-item.active');
  if (activeEl && typeof activeEl.scrollIntoView === 'function') {
    activeEl.scrollIntoView({ block: 'nearest' });
  }
}

function checkAtFileAutocomplete() {
  const ta = $('promptInput');
  const hit = detectAtFileTrigger(ta);
  if (!hit) {
    clearTimeout(atFileDebounceTimer);
    hideAtFilePopover();
    return;
  }
  const cwd = getActiveWorkspaceForWorkbench();
  if (!cwd) {
    hideAtFilePopover();
    return;
  }
  state.atFileQuery = hit.query;
  state.atFileStartIdx = hit.startIdx;
  state.atFileEndIdx = hit.endIdx;
  state.atFileActiveIdx = 0;

  if (!state.atFileOpen) {
    renderAtFilePopover({ loading: true });
  }
  clearTimeout(atFileDebounceTimer);
  const reqId = ++atFileRequestSeq;
  atFileDebounceTimer = setTimeout(async () => {
    try {
      const res = await api(`/api/workspace/fuzzy?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(hit.query)}`);
      if (reqId !== atFileRequestSeq) return;
      const latest = detectAtFileTrigger($('promptInput'));
      if (!latest) {
        hideAtFilePopover();
        return;
      }
      state.atFileStartIdx = latest.startIdx;
      state.atFileEndIdx = latest.endIdx;
      state.atFileItems = Array.isArray(res?.files) ? res.files : [];
      state.atFileActiveIdx = 0;
      renderAtFilePopover({ loading: false });
    } catch {
      if (reqId !== atFileRequestSeq) return;
      state.atFileItems = [];
      renderAtFilePopover({ loading: false });
    }
  }, 110);
}

function insertSelectedAtFile(idx = state.atFileActiveIdx) {
  const item = state.atFileItems?.[idx];
  const ta = $('promptInput');
  if (!item || !ta) return;
  const rel = item.relPath || item.path || item.name || '';
  if (!rel) return;
  const start = state.atFileStartIdx >= 0 ? state.atFileStartIdx : ta.value.length;
  const end = state.atFileEndIdx >= start ? state.atFileEndIdx : ta.value.length;
  const inserted = `@${rel} `;
  ta.value = `${ta.value.slice(0, start)}${inserted}${ta.value.slice(end)}`;
  const nextPos = start + inserted.length;
  saveCurrentDraft();
  autoResizeTextarea();
  hideAtFilePopover();
  sfx.command();
  ta.focus();
  try { ta.setSelectionRange(nextPos, nextPos); } catch {}
}

// --- Shared Workbench Popovers (Plugin Chinese Selector + Shared Prompt Templates) ---
function getActiveWorkspaceForWorkbench() {
  if (state.activeKind === 'desktop' && state.activeDesktop?.workspacePath) return state.activeDesktop.workspacePath;
  if (state.activeKind === 'lan' && state.activeSession?.cwd) return state.activeSession.cwd;
  if (state.activeKind === 'draft' && state.newDraft?.cwd) return state.newDraft.cwd;
  return state.config?.defaultCwd || '';
}

async function loadWorkbenchState() {
  try {
    const cwd = getActiveWorkspaceForWorkbench();
    const data = await api(`/api/workbench/state?cwd=${encodeURIComponent(cwd)}`);
    state.workbenchState = data;
    const caps = data?.capabilities || [];
    if (!state.selectedCapId || !caps.some((c) => c.id === state.selectedCapId)) {
      state.selectedCapId = caps[0]?.id || '';
    }
    return data;
  } catch (err) {
    showToast(`加载插件与模板失败：${err.message}`, 2800);
    return null;
  }
}

function hidePluginPopover() {
  state.pluginPopoverOpen = false;
  state.wbPickerOpen = false;
  $('pluginPopover')?.classList.add('hidden');
  syncPopoverFocusBlur();
}

function hideTplPopover() {
  state.tplPopoverOpen = false;
  $('tplPopover')?.classList.add('hidden');
  syncPopoverFocusBlur();
}

function syncAppearanceToWorkbench() {
  api('/api/workbench/config', {
    method: 'POST',
    body: JSON.stringify({
      uiPrefs: { uiStyle: state.uiStyle, palette: state.palette },
      cwd: getActiveWorkspaceForWorkbench(),
    }),
  }).catch(() => {});
}

function renderWbPickerGroupsHtml(caps = [], selected = null) {
  const q = (state.wbPickerQuery || '').trim().toLowerCase();
  const flt = state.wbPickerFilter || 'all';
  const filteredCaps = caps.filter((c) => {
    if (flt === 'recommended' && !c.workspaceRecommended && !c.favorite) return false;
    if (flt === 'plugin' && c.category !== 'plugin') return false;
    if (flt === 'skill' && c.category !== 'skill') return false;
    if (!q) return true;
    return `${c.zhTitle} ${c.id} ${c.zhDesc} ${c.whenToUse}`.toLowerCase().includes(q);
  });

  const groups = [
    { label: '当前项目推荐', items: filteredCaps.filter((c) => c.workspaceRecommended && c.category !== 'system') },
    { label: '核心插件', items: filteredCaps.filter((c) => !c.workspaceRecommended && c.category === 'plugin') },
    { label: '高频独立技能', items: filteredCaps.filter((c) => !c.workspaceRecommended && c.category === 'skill') },
    { label: '环境与后台', items: filteredCaps.filter((c) => c.category === 'system') },
  ].filter((g) => g.items.length > 0);

  return groups.length ? groups.map((g) => `
    <div class="wb-picker-group">
      <div class="wb-picker-group-label">${escapeHtml(g.label)}</div>
      ${g.items.map((c) => {
        const isSel = c.id === selected?.id;
        return `
          <button type="button" class="wb-picker-item ${isSel ? 'active' : ''}" data-wb-pick-cap="${escapeHtml(c.id)}">
            <div class="wb-picker-item-main">
              <div class="wb-picker-item-title">
                <span>${escapeHtml(c.zhTitle)}</span>
                ${c.favorite ? `<span class="wb-mini-tag accent">常用</span>` : ''}
                ${c.workspaceRecommended ? `<span class="wb-mini-tag">推荐</span>` : ''}
              </div>
              <div class="wb-picker-item-sub">${escapeHtml(c.id)} · ${c.kind === 'plugin' ? '插件' : '技能'}</div>
            </div>
            <span class="wb-picker-check">${isSel ? ico('check', 'ico-xs') : ''}</span>
          </button>
        `;
      }).join('')}
    </div>
  `).join('') : '<div class="wb-empty-note">未找到匹配的插件或技能</div>';
}

function renderPluginPopover() {
  const pop = $('pluginPopover');
  if (!pop) return;
  const wb = state.workbenchState;
  const caps = wb?.capabilities || [];
  const templates = wb?.promptTemplates || [];
  const selected = caps.find((c) => c.id === state.selectedCapId) || caps[0] || null;
  if (selected && !state.selectedCapId) state.selectedCapId = selected.id;
  const tab = state.workbenchTab === 'templates' ? 'templates' : 'plugins';

  let bodyHtml = '';
  if (tab === 'plugins') {
    const flt = state.wbPickerFilter || 'all';
    const pickerListHtml = state.wbPickerOpen
      ? `
        <div class="wb-picker-sheet">
          <div class="wb-picker-search">
            ${ico('search', 'ico-xs')}
            <input id="lanCapSearch" type="search" placeholder="搜索插件、技能或用途..." value="${escapeHtml(state.wbPickerQuery)}" autocomplete="off" />
          </div>
          <div class="wb-picker-filters" role="tablist" aria-label="按分类筛选">
            ${[
              { id: 'all', label: `全部 ${caps.length}` },
              { id: 'recommended', label: '推荐/常用' },
              { id: 'plugin', label: '插件' },
              { id: 'skill', label: '技能' },
            ].map((f) => `<button type="button" class="wb-cat-chip ${flt === f.id ? 'active' : ''}" data-wb-filter="${f.id}">${f.label}</button>`).join('')}
          </div>
          <div class="wb-picker-groups">
            ${renderWbPickerGroupsHtml(caps, selected)}
          </div>
        </div>
      `
      : '';

    const detailHtml = (!state.wbPickerOpen && selected)
      ? `
        <div class="wb-detail-body">
          <div class="wb-detail-header">
            <div class="wb-detail-idblock">
              <div class="wb-detail-title-row">
                <span class="wb-detail-title">${escapeHtml(selected.zhTitle)}</span>
                <span class="wb-mini-tag ${selected.workspaceRecommended ? 'accent' : ''}">${selected.workspaceRecommended ? '本项目推荐' : (selected.kind === 'plugin' ? '插件' : '技能')}</span>
              </div>
              <div class="wb-detail-id">${escapeHtml(selected.id)}</div>
            </div>
            <button type="button" class="icon-btn wb-fav-btn ${selected.favorite ? 'active' : ''}" data-wb-fav="${escapeHtml(selected.id)}" title="${selected.favorite ? '取消常用收藏' : '设为常用置顶'}">
              ${ico(selected.favorite ? 'starFilled' : 'star', 'ico-sm')}
            </button>
          </div>

          <p class="wb-detail-desc">${escapeHtml(selected.zhDesc)}</p>

          <div class="wb-callout">
            <span class="wb-callout-label">适用场景</span>
            <span class="wb-callout-text">${escapeHtml(selected.whenToUse)}</span>
          </div>

          ${selected.category !== 'system'
            ? `
              <button type="button" class="btn btn-primary wb-primary-cta" data-wb-insert-cap="${escapeHtml(selected.id)}">
                ${ico('sparkles', 'ico-sm')}<span>填入输入框调用</span>
              </button>
            `
            : `<div class="wb-system-note">后台常驻增强插件，启用后自动生效，无需在对话中手动调用。</div>`
          }

          ${selected.quickPrompts?.length ? `
            <div class="wb-starters">
              <div class="wb-section-eyebrow">推荐快捷用法（点即填入）</div>
              <div class="wb-starter-list">
                ${selected.quickPrompts.map((pr, idx) => `
                  <button type="button" class="wb-starter-row" data-wb-cap-prompt="${escapeHtml(selected.id)}" data-wb-pidx="${idx}">
                    <span class="wb-starter-ico">${ico('send', 'ico-xs')}</span>
                    <span class="wb-starter-text">${escapeHtml(pr)}</span>
                    <span class="wb-starter-arrow">${ico('chevronRight', 'ico-xs')}</span>
                  </button>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>
      `
      : (!state.wbPickerOpen ? '<div class="wb-empty-note">未扫描到已安装插件。</div>' : '');

    bodyHtml = `
      <button type="button" class="wb-picker-trigger ${state.wbPickerOpen ? 'open' : ''}" data-wb-toggle-picker="1" aria-expanded="${state.wbPickerOpen ? 'true' : 'false'}">
        <span class="wb-picker-trigger-label">${state.wbPickerOpen ? '收起插件与技能列表' : `切换插件 / 技能（共 ${caps.length} 项）`}</span>
        <span class="wb-picker-chevron">${ico(state.wbPickerOpen ? 'chevronUp' : 'chevronDown', 'ico-sm')}</span>
      </button>
      ${pickerListHtml}
      ${detailHtml}
    `;
  } else {
    bodyHtml = `
      <div class="wb-tpl-toolbar">
        <span class="wb-section-eyebrow">与桌面插件实时共用配置</span>
        <button type="button" class="btn btn-primary btn-sm" data-wb-tpl-new="1">${ico('plus', 'ico-xs')}<span>新增模板</span></button>
      </div>
      ${state.tplFormOpen ? `
        <div class="wb-tpl-form">
          <input id="lanTplTitle" type="text" placeholder="模板名称（如：代码审查起手式）" value="${escapeHtml(state.tplDraftTitle)}" />
          <textarea id="lanTplText" rows="3" placeholder="输入可复用的完整提示词（保存后同步桌面端）...">${escapeHtml(state.tplDraftText)}</textarea>
          <div class="wb-form-actions">
            <button type="button" class="btn btn-primary btn-sm" data-wb-tpl-save="1">保存并同步</button>
            <button type="button" class="btn btn-ghost btn-sm" data-wb-tpl-cancel="1">取消</button>
          </div>
        </div>
      ` : ''}
      <div class="wb-tpl-list">
        ${templates.map((t) => `
          <div class="wb-tpl-row">
            <div class="wb-tpl-row-head">
              <div class="wb-tpl-title-wrap">
                <span class="wb-tpl-title">${escapeHtml(t.title)}</span>
                ${t.category ? `<span class="wb-mini-tag">${escapeHtml(t.category)}</span>` : ''}
              </div>
              <div class="wb-tpl-row-actions">
                <button type="button" class="btn btn-primary btn-sm" data-wb-tpl-use="${escapeHtml(t.id)}">填入</button>
                <button type="button" class="icon-btn wb-tpl-del" data-wb-tpl-del="${escapeHtml(t.id)}" title="删除">${ico('close', 'ico-xs')}</button>
              </div>
            </div>
            <div class="wb-tpl-text">${escapeHtml(t.text)}</div>
          </div>
        `).join('') || '<div class="wb-empty-note">暂无共享模板，点右上角「新增模板」创建。</div>'}
      </div>
    `;
  }

  pop.innerHTML = `
    <div class="wb-pop-head">
      <div class="wb-pop-title">${ico('box', 'ico-sm')}<span>快捷工作台</span></div>
      <button type="button" class="icon-btn" data-wb-close="plugin" title="关闭">${ico('close', 'ico-xs')}</button>
    </div>
    <div class="seg-tabs wb-tabs" data-sliding-tabs="1" role="tablist">
      <button type="button" class="seg-tab ${tab === 'plugins' ? 'active' : ''}" data-wb-tab="plugins" role="tab" aria-selected="${tab === 'plugins' ? 'true' : 'false'}">插件与技能 (${caps.length})</button>
      <button type="button" class="seg-tab ${tab === 'templates' ? 'active' : ''}" data-wb-tab="templates" role="tab" aria-selected="${tab === 'templates' ? 'true' : 'false'}">Prompt 模板 (${templates.length})</button>
    </div>
    <div class="wb-pop-scroll">
      ${bodyHtml}
    </div>
  `;
  syncSlidingTabs(pop);
}

async function showPluginPopover(initialTab = 'plugins') {
  hideSlashPopover();
  hideModelPopover();
  hideTplPopover();
  state.workbenchTab = initialTab;
  state.wbPickerOpen = false;
  state.pluginPopoverOpen = true;
  const pop = $('pluginPopover');
  pop.classList.remove('hidden');
  syncPopoverFocusBlur();
  pop.innerHTML = `<div class="wb-empty-note">正在读取工具箱与双端共享配置...</div>`;
  await loadWorkbenchState();
  if (state.pluginPopoverOpen) renderPluginPopover();
}

function renderTplPopover() {
  renderPluginPopover();
}

async function showTplPopover() {
  await showPluginPopover('templates');
}

// --- Right Pane (Files, Git Changes, Artifacts, Subagents & Side-Questions) ---
let gitStatusReqSeq = 0;

function getActiveGitCwd() {
  return state.fsPath || getActiveWorkspaceForWorkbench() || '';
}

async function loadWorkspaceGitStatus(cwd = getActiveGitCwd(), force = false) {
  const target = String(cwd || '').trim();
  if (!target) {
    state.gitStatus = null;
    state.gitStatusCwd = '';
    return null;
  }
  if (!force && state.gitStatus && state.gitStatusCwd === target) {
    return state.gitStatus;
  }
  const reqId = ++gitStatusReqSeq;
  state.gitStatusLoading = true;
  state.gitStatusCwd = target;
  if (!$('rightPane')?.classList.contains('collapsed') && state.rightTab === 'files' && !state.previewData) {
    renderRightPane();
  }
  try {
    const res = await api(`/api/workspace/git-status?cwd=${encodeURIComponent(target)}`);
    if (reqId !== gitStatusReqSeq) return null;
    state.gitStatus = res?.ok ? res : null;
  } catch {
    if (reqId !== gitStatusReqSeq) return null;
    state.gitStatus = { ok: false, isGitRepo: false, files: [] };
  } finally {
    if (reqId === gitStatusReqSeq) {
      state.gitStatusLoading = false;
      if (!$('rightPane')?.classList.contains('collapsed') && state.rightTab === 'files' && !state.previewData) {
        renderRightPane();
      }
    }
  }
  return state.gitStatus;
}

function renderColoredDiffHtml(diffText = '') {
  const raw = String(diffText || '');
  if (!raw.trim()) {
    return `<div class="git-diff-empty">当前无可视化 Diff 内容</div>`;
  }
  const lines = raw.split('\n');
  const htmlLines = lines.map((line) => {
    let cls = 'is-ctx';
    if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|rename from|rename to)/.test(line)) {
      cls = 'is-meta';
    } else if (line.startsWith('@@')) {
      cls = 'is-hunk';
    } else if (line.startsWith('+')) {
      cls = 'is-add';
    } else if (line.startsWith('-')) {
      cls = 'is-del';
    }
    return `<div class="diff-line ${cls}">${escapeHtml(line || ' ')}</div>`;
  });
  return `<div class="git-diff-code" role="region" aria-label="Unified Diff">${htmlLines.join('')}</div>`;
}

async function copyGitDiffToClipboard(cwd, filePath = '', cachedDiff = null) {
  try {
    let diff = cachedDiff;
    if (diff === null || diff === undefined) {
      const qs = new URLSearchParams({ cwd });
      if (filePath) qs.set('file', filePath);
      const res = await api(`/api/workspace/git-diff?${qs.toString()}`);
      diff = res?.diff || '';
    }
    if (!String(diff).trim()) {
      showToast('当前没有可复制的 Diff 内容', 1800);
      return;
    }
    await navigator.clipboard.writeText(String(diff));
    sfx.success();
    showToast(filePath ? '已复制该文件 Diff' : '已复制当前全部变更 Diff', 1800);
  } catch (err) {
    sfx.error();
    showToast(`复制 Diff 失败：${err.message}`, 2800);
  }
}

async function triggerAiGitReview(cwd, filePath = '', cachedDiff = null) {
  try {
    let diff = cachedDiff;
    let branch = state.gitStatus?.branch || '';
    if (diff === null || diff === undefined) {
      const qs = new URLSearchParams({ cwd });
      if (filePath) qs.set('file', filePath);
      const res = await api(`/api/workspace/git-diff?${qs.toString()}`);
      diff = res?.diff || '';
      if (res?.branch) branch = res.branch;
    }
    const snippet = String(diff || '').trim().slice(0, 6000);
    const scopeLabel = filePath ? `文件 \`${filePath}\` 的未提交变更` : '当前工作区的全部 Git 未提交变更';
    const fileList = !filePath && Array.isArray(state.gitStatus?.files) && state.gitStatus.files.length
      ? `\n变更文件：\n${state.gitStatus.files.slice(0, 20).map((f) => `- [${f.status}] ${f.path} (+${f.added || 0}/-${f.removed || 0})`).join('\n')}`
      : '';
    const promptLines = [
      `请以严格代码评审视角审查${scopeLabel}（分支：\`${branch || 'HEAD'}\`，目录：\`${cwd}\`），重点检查逻辑漏洞、边界异常、回归风险与可维护性，并给出具体修复建议：`,
      fileList,
    ];
    if (snippet) {
      promptLines.push('', '```diff', snippet, '```');
      if (String(diff || '').length > 6000) {
        promptLines.push('（注：Diff 已截断至前 6000 字符，如需完整内容请直接读取工作区文件）');
      }
    }
    const ta = $('promptInput');
    if (ta) {
      ta.value = promptLines.filter((x) => x !== '').join('\n');
      saveCurrentDraft();
      autoResizeTextarea();
      closeModal();
      if (window.innerWidth <= 1120) closeRightPane();
      sfx.command();
      ta.focus();
      showToast('已填入 Git 变更审查提示词，可按需补充后发送', 2200);
    }
  } catch (err) {
    sfx.error();
    showToast(`读取变更失败：${err.message}`, 2800);
  }
}

async function openGitDiffModal(cwd, filePath = '') {
  const title = filePath ? `Git Diff · ${filePath.split('/').pop()}` : 'Git 变更 Diff';
  openModal(title, `
    <div class="git-diff-modal-loading">正在读取 Unified Diff...</div>
  `);
  const seq = modalRenderSeq;
  try {
    const qs = new URLSearchParams({ cwd });
    if (filePath) qs.set('file', filePath);
    const res = await api(`/api/workspace/git-diff?${qs.toString()}`);
    if (seq !== modalRenderSeq) return;
    const diffText = res?.diff || '';
    const added = Number(res?.added || 0);
    const removed = Number(res?.removed || 0);
    const branch = res?.branch || state.gitStatus?.branch || '';
    $('modalBody').innerHTML = `
      <div class="git-diff-modal-bar">
        <div class="git-diff-modal-meta">
          ${branch ? `<span class="git-branch-badge">${escapeHtml(branch)}</span>` : ''}
          ${filePath ? `<span class="git-diff-modal-path" title="${escapeHtml(filePath)}">${escapeHtml(filePath)}</span>` : '<span class="git-diff-modal-path">全部未提交变更</span>'}
          <span class="git-stat-pair"><span class="git-stat-add">+${added}</span><span class="git-stat-del">-${removed}</span></span>
        </div>
        <div class="git-diff-modal-actions">
          <button type="button" id="gitModalReviewBtn" class="btn btn-primary btn-xs">${ico('sparkles', 'ico-xs')}<span>让 AI 审查当前变更</span></button>
          <button type="button" id="gitModalCopyBtn" class="btn btn-ghost btn-xs">${ico('copy', 'ico-xs')}<span>复制 Diff</span></button>
          ${filePath ? `<button type="button" id="gitModalCiteBtn" class="btn btn-ghost btn-xs">${ico('file', 'ico-xs')}<span>引用文件</span></button>` : ''}
        </div>
      </div>
      ${res?.truncated ? '<div class="git-diff-trunc-note">Diff 内容较大，已安全截断展示前 120KB（只读审阅模式）。</div>' : ''}
      ${renderColoredDiffHtml(diffText)}
    `;
    $('gitModalCopyBtn').onclick = () => copyGitDiffToClipboard(cwd, filePath, diffText);
    $('gitModalReviewBtn').onclick = () => triggerAiGitReview(cwd, filePath, diffText);
    if ($('gitModalCiteBtn')) {
      $('gitModalCiteBtn').onclick = () => {
        const ta = $('promptInput');
        if (ta) {
          ta.value = `${ta.value}${ta.value ? ' ' : ''}@${filePath} `;
          saveCurrentDraft();
          autoResizeTextarea();
          closeModal();
          ta.focus();
          sfx.command();
          showToast('已引用文件路径到输入框', 1600);
        }
      };
    }
  } catch (err) {
    if (seq !== modalRenderSeq) return;
    $('modalBody').innerHTML = `<div style="padding:16px;color:var(--danger);font-size:13px;">读取 Git Diff 失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderGitChangesSection() {
  const cwd = getActiveGitCwd();
  if (!cwd) return '';
  if (state.gitStatusCwd !== cwd && !state.gitStatusLoading) {
    loadWorkspaceGitStatus(cwd, false);
  }
  const gs = state.gitStatus;
  if (state.gitStatusLoading && !gs) {
    return `<div class="git-panel git-panel-loading"><span class="git-panel-title">${ico('activity', 'ico-xs')}<span>Git 变更检测中...</span></span></div>`;
  }
  if (!gs || !gs.isGitRepo) return '';

  const files = Array.isArray(gs.files) ? gs.files : [];
  const totalAdded = Number(gs.totalAdded || 0);
  const totalRemoved = Number(gs.totalRemoved || 0);
  const isOpen = Boolean(state.gitSectionOpen);
  const syncParts = [];
  if (gs.ahead > 0) syncParts.push(`+${gs.ahead}`);
  if (gs.behind > 0) syncParts.push(`-${gs.behind}`);
  const syncBadge = syncParts.length ? `<span class="git-sync-badge" title="领先/落后远端提交数">${escapeHtml(syncParts.join('/'))}</span>` : '';

  const statusKey = (st) => {
    const s = String(st || 'M').trim().toUpperCase();
    if (s === 'A') return 'a';
    if (s === 'D') return 'd';
    if (s === 'R') return 'r';
    if (s === '?') return 'u';
    return 'm';
  };

  let bodyHtml = '';
  if (isOpen) {
    if (!files.length) {
      bodyHtml = `<div class="git-clean-note">${ico('checkCircle', 'ico-xs')}<span>工作区干净，暂无未提交变更</span></div>`;
    } else {
      bodyHtml = `
        <div class="git-actions-bar">
          <span class="git-stat-pair" title="总计增删行数">
            <span class="git-stat-add">+${totalAdded}</span>
            <span class="git-stat-del">-${totalRemoved}</span>
          </span>
          <div class="git-actions-btns">
            <button type="button" class="btn btn-primary btn-xs" data-git-review="1">${ico('sparkles', 'ico-xs')}<span>让 AI 审查当前变更</span></button>
            <button type="button" class="btn btn-ghost btn-xs" data-git-copy-all="1" title="复制全部 Unified Diff">${ico('copy', 'ico-xs')}<span>复制 Diff</span></button>
          </div>
        </div>
        <div class="git-file-list">
          ${files.map((f) => {
            const st = String(f.status || 'M');
            const stCls = statusKey(st);
            const parts = String(f.path || '').split('/');
            const fname = parts.pop() || f.path;
            const dir = parts.join('/');
            const addN = Number(f.added || 0);
            const delN = Number(f.removed || 0);
            return `
              <button type="button" class="git-file-row" data-git-file="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">
                <span class="git-st-badge st-${stCls}">${escapeHtml(st)}</span>
                <span class="git-file-names">
                  <span class="git-file-base">${escapeHtml(fname)}</span>
                  ${dir ? `<span class="git-file-dir">${escapeHtml(dir)}</span>` : ''}
                </span>
                <span class="git-file-stats">
                  ${addN > 0 ? `<span class="git-stat-add">+${addN}</span>` : ''}
                  ${delN > 0 ? `<span class="git-stat-del">-${delN}</span>` : ''}
                </span>
              </button>
            `;
          }).join('')}
        </div>
      `;
    }
  }

  return `
    <section class="git-panel ${isOpen ? 'open' : ''}" aria-label="Git 变更">
      <div class="git-panel-head">
        <button type="button" class="git-panel-toggle" data-git-toggle="1" aria-expanded="${isOpen ? 'true' : 'false'}">
          ${ico('chevronRight', 'ico-xs git-panel-chevron')}
          <span class="git-panel-title">Git 变更</span>
          <span class="git-branch-badge" title="当前分支">${escapeHtml(gs.branch || 'HEAD')}</span>
          ${syncBadge}
          <span class="git-dirty-badge ${files.length ? 'is-dirty' : 'is-clean'}">${files.length ? files.length : '干净'}</span>
        </button>
        <button type="button" class="icon-btn git-refresh-btn" data-git-refresh="1" title="刷新 Git 变更" aria-label="刷新 Git 变更">${ico('refresh', 'ico-xs')}</button>
      </div>
      ${isOpen ? `<div class="git-panel-body">${bodyHtml}</div>` : ''}
    </section>
  `;
}

function openRightPane(tab = 'files') {
  state.rightTab = tab;
  $('rightPane').classList.remove('collapsed');
  if (window.innerWidth <= 1120) {
    $('mobileBackdrop').classList.remove('hidden');
    SpireUIStack.push('rightPane', closeRightPane);
  }
  syncDrawerFocusBlur();
  syncBtwTriggerUi();
  if (tab === 'files') {
    loadWorkspaceGitStatus(getActiveGitCwd(), false);
  }
  renderRightPane();
}

function closeRightPane() {
  $('rightPane').classList.add('collapsed');
  SpireUIStack.pop('rightPane');
  if (!$('sidebar').classList.contains('open')) $('mobileBackdrop').classList.add('hidden');
  syncDrawerFocusBlur();
  syncBtwTriggerUi();
}

async function loadFsDir(dirPath) {
  try {
    state.previewData = null;
    state.fsListing = await api(`/api/fs/list?path=${encodeURIComponent(dirPath || state.fsPath || '/')}`);
    state.fsPath = state.fsListing.path;
    if (state.fsPath !== state.gitStatusCwd) {
      loadWorkspaceGitStatus(state.fsPath, false);
    }
    renderRightPane();
  } catch (err) {
    state.fsListing = {
      error: err?.message || '读取目录失败',
      path: dirPath || state.fsPath || '/',
      entries: [],
      breadcrumbs: [],
    };
    showToast(err.message, 3000);
    renderRightPane();
  }
}

async function openFsFile(filePath) {
  try {
    state.previewData = await api(`/api/fs/read?path=${encodeURIComponent(filePath)}`);
    renderRightPane();
  } catch (err) {
    showToast(err.message, 3000);
  }
}

async function openDesktopArtifact(convId, name) {
  try {
    state.previewData = await api(`/api/desktop/conversations/${encodeURIComponent(convId)}/artifact?name=${encodeURIComponent(name)}`);
    state.previewData._artifactRawUrl = `api/desktop/conversations/${encodeURIComponent(convId)}/artifact?name=${encodeURIComponent(name)}&raw=1`;
    renderRightPane();
  } catch (err) {
    showToast(err.message, 3000);
  }
}

function getActiveSubagentsList() {
  if (state.activeKind === 'desktop' && state.activeDesktop?.subagents?.length) {
    return state.activeDesktop.subagents;
  }
  const sw = state.activeKind === 'lan' ? state.activeSession?.swarm : state.activeDesktop?.swarm;
  if (sw?.members?.length) {
    const isSwarmLive = sw.isLive !== false;
    const parentId = state.activeKind === 'lan' ? state.activeSession?.id : state.activeDesktop?.id;
    return sw.members
      .filter((m) => m.conversationId && m.conversationId !== parentId)
      .map((m) => {
        const isRun = isSwarmLive && !m.killed && (m.phase === 'RUNNING' || m.phase === 'WORKING');
        const status = (m.killed || !isSwarmLive || m.phase === 'FINISHED')
          ? 'completed'
          : isRun ? 'running' : m.phase === 'WAITING' ? 'waiting' : 'completed';
        return {
          id: m.conversationId,
          title: m.name || m.role || 'Swarm Worker',
          role: m.task || m.role || '',
          model: m.model || 'Swarm Worker',
          status,
          kind: 'swarm',
          stepCount: m.stepCount || 0,
          updatedAt: m.updatedAt || '',
        };
      });
  }
  return [];
}

function renderRightPane() {
  $('rightTabFiles').classList.toggle('active', state.rightTab === 'files');
  $('rightTabArtifacts').classList.toggle('active', state.rightTab === 'artifacts');
  $('rightTabSubagents').classList.toggle('active', state.rightTab === 'subagents');
  $('rightTabBtw').classList.toggle('active', state.rightTab === 'btw');
  const activeSubs = getActiveSubagentsList();
  const subCount = activeSubs.length;
  $('rightTabSubagents').innerHTML = `${ico('cpu', 'ico-sm')}<span>子任务${subCount ? ` (${subCount})` : ''}</span>`;
  syncBtwTriggerUi();
  const body = $('rightBody');
  const btwComposer = $('rightBtwComposer');
  if (btwComposer) {
    btwComposer.classList.toggle('hidden', state.rightTab !== 'btw' || Boolean(state.previewData));
  }

  if (state.previewData) {
    const p = state.previewData;
    const isHtml = (p.name || '').toLowerCase().endsWith('.html');
    const htmlUrl = p._artifactRawUrl || (p.path ? `api/fs/raw?path=${encodeURIComponent(p.path)}` : '');
    let inner = '';
    if (p.kind === 'image') {
      inner = `<img src="${escapeHtml(p.rawUrl)}" alt="${escapeHtml(p.name)}" data-lightbox="${escapeHtml(p.rawUrl)}" />`;
    } else if (p.kind === 'markdown') {
      inner = `<div class="md">${renderMarkdown(p.content || '')}</div>`;
    } else if (p.kind === 'text') {
      inner = `<pre>${escapeHtml(p.content || '')}</pre>`;
    } else {
      inner = `<p style="color:var(--text-muted)">二进制文件（${fmtSize(p.size)}），暂不支持文本预览。</p>`;
    }
    body.innerHTML = `
      <div class="row-between" style="margin-bottom:10px;flex-wrap:wrap;">
        <button class="btn btn-ghost btn-xs" id="backFromPreview">${ico('arrowLeft', 'ico-xs')}<span>返回</span></button>
        <div style="display:flex;gap:6px;">
          ${isHtml && htmlUrl ? `<a class="btn btn-ghost btn-xs" href="${escapeHtml(htmlUrl)}" target="_blank" rel="noopener">${ico('external', 'ico-xs')}<span>新窗预览</span></a>` : ''}
          ${p.path ? `<button class="btn btn-primary btn-xs" id="citePathBtn" data-cite="${escapeHtml(p.path)}">引用路径</button>` : ''}
        </div>
      </div>
      <div style="font-size:13px;font-weight:600;margin-bottom:8px;word-break:break-all;">${escapeHtml(p.name)}</div>
      <div class="preview-box">${inner}</div>
    `;
    return;
  }

  if (state.rightTab === 'btw') {
    const entries = getCurrentBtwEntries();
    const unmergedDone = entries.filter((e) => e.status === 'done' && !e.mergedAt);
    const doneEntries = entries.filter((e) => e.status === 'done');
    const toolbarHtml = `
      <div class="btw-pane-toolbar">
        <div class="btw-pane-meta">
          <span class="btw-pane-title">${ico('sparkles', 'ico-xs')}<span>旁路提问</span></span>
          <span class="btw-pane-count">${entries.length ? `共 ${entries.length} 条${unmergedDone.length ? ` · ${unmergedDone.length} 未合并` : ' · 已全部合并'}` : '独立上下文 · 不污染主会话'}</span>
        </div>
        ${entries.length ? `
          <div class="btw-pane-actions">
            ${unmergedDone.length ? `<button type="button" class="btn btn-primary btn-xs" data-btw-merge-all="1">${ico('cornerDownRight', 'ico-xs')}<span>全部合并 (${unmergedDone.length})</span></button>` : ''}
            ${doneEntries.length ? `<button type="button" class="btn btn-ghost btn-xs" data-btw-copy-all="1" title="复制全部旁路记录为 Markdown">${ico('copy', 'ico-xs')}<span>复制</span></button>` : ''}
            <button type="button" class="btn ${state.btwClearConfirm ? 'btn-danger' : 'btn-ghost'} btn-xs" data-btw-clear-all="1">${state.btwClearConfirm ? '确认清空' : '清空'}</button>
          </div>
        ` : ''}
      </div>
    `;

    if (!entries.length) {
      body.innerHTML = `
        ${toolbarHtml}
        <div class="btw-empty-pane">
          <div class="btw-empty-icon">${ico('sparkles', 'ico-xl')}</div>
          <strong>本会话暂无旁路提问</strong>
          <p>在下方直接输入问题，AI 会结合主会话上下文与多轮旁路记录作只读解答，<strong>不会污染主对话历史</strong>；随时可一键「合并到主会话」。</p>
        </div>
      `;
      return;
    }

    const cardsHtml = entries.map((card) => {
      const isRunning = card.status === 'running';
      const isErr = card.status === 'error';
      const isMerged = Boolean(card.mergedAt);
      const tInfo = formatMsgTime(card.ts);
      const statusText = isRunning
        ? (card.thought ? `思考中 (${card.thought.length} 字)...` : '旁路作答中...')
        : isErr
          ? '回答失败'
          : card.elapsedSec
            ? `${card.elapsedSec}s`
            : '已完成';
      const bodyHtml = isErr
        ? `<div class="btw-error">${escapeHtml(card.error || '旁路提问失败')}</div>`
        : card.text
          ? renderMarkdown(card.text)
          : `<div class="btw-placeholder">正在结合主会话上下文与旁路记录只读作答...</div>`;
      return `
        <article class="btw-thread-card ${isRunning ? 'running' : isErr ? 'error' : 'done'} ${isMerged ? 'merged' : ''}" data-btw-id="${escapeHtml(card.btwId)}">
          <div class="btw-thread-q">
            <div class="btw-thread-q-head">
              <span class="btw-q-tag">问</span>
              <span class="btw-thread-q-text">${escapeHtml(card.question)}</span>
            </div>
            <div class="btw-thread-meta">
              ${tInfo ? `<span class="btw-thread-time" title="${escapeHtml(tInfo.full)}">${escapeHtml(tInfo.short)}</span>` : ''}
              <span class="btw-status ${isRunning ? 'live' : ''}" id="btw-status-${escapeHtml(card.btwId)}">${escapeHtml(statusText)}</span>
              ${isMerged ? `<span class="btw-merged-pill">${ico('check', 'ico-xs')}<span>已合并</span></span>` : ''}
            </div>
          </div>
          <div class="btw-thread-a md" id="btw-md-${escapeHtml(card.btwId)}">${bodyHtml}</div>
          <div class="btw-thread-foot">
            ${isRunning
              ? `<button type="button" class="btn btn-danger btn-xs" data-btw-cancel="${escapeHtml(card.btwId)}">${ico('stop', 'ico-xs')}<span>停止回答</span></button>`
              : `
                ${card.status === 'done' ? `
                  <button type="button" class="btn ${isMerged ? 'btn-ghost' : 'btn-primary'} btn-xs" data-btw-merge="${escapeHtml(card.btwId)}">${ico('cornerDownRight', 'ico-xs')}<span>${isMerged ? '再次合并' : '合并到主会话'}</span></button>
                  <button type="button" class="btn btn-ghost btn-xs" data-btw-prefill="${escapeHtml(card.btwId)}" title="填入主输入框供微调后再发">${ico('edit', 'ico-xs')}<span>带入输入框</span></button>
                  <button type="button" class="btn btn-ghost btn-xs" data-btw-copy="${escapeHtml(card.btwId)}" title="复制此条回答">${ico('copy', 'ico-xs')}</button>
                ` : ''}
                <button type="button" class="btn btn-ghost btn-xs" data-btw-del="${escapeHtml(card.btwId)}" title="删除此条旁路记录" style="margin-left:auto;">${ico('close', 'ico-xs')}</button>
              `}
          </div>
        </article>
      `;
    }).join('');

    body.innerHTML = `${toolbarHtml}<div class="btw-thread-list">${cardsHtml}</div>`;
    return;
  }

  if (state.rightTab === 'subagents') {
    const subs = activeSubs;
    if (!subs.length) {
      body.innerHTML = `<div style="padding:20px 8px;color:var(--text-dim);font-size:13px;">当前会话暂无子智能体或 Swarm 成员记录。</div>`;
      return;
    }
    body.innerHTML = subs.map((sub) => {
      const isRun = sub.status === 'running';
      const stLabel = isRun ? '运行中' : sub.status === 'waiting' ? '待命中' : '已完成';
      return `
        <button type="button" class="subagent-card" data-open-subagent="${escapeHtml(sub.id)}">
          <div class="row-between">
            <span style="display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:13px;min-width:0;">
              <span class="dot ${isRun ? 'running' : sub.kind === 'swarm' ? 'swarm' : ''}"></span>
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(sub.title)}</span>
            </span>
            <span class="tool-status ${isRun ? 'in_progress' : 'completed'}">${escapeHtml(stLabel)}</span>
          </div>
          ${sub.role ? `<div style="font-size:12px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;">${escapeHtml(sub.role)}</div>` : ''}
          <div class="row-between" style="font-size:12px;color:var(--text-dim);">
            <span>${escapeHtml(sub.model || (sub.kind === 'swarm' ? 'Swarm Worker' : 'Subagent'))}</span>
            <span>${sub.stepCount ? `${sub.stepCount} 步` : ''}${sub.updatedAt ? ` · ${relTime(sub.updatedAt)}` : ''}</span>
          </div>
        </button>
      `;
    }).join('');
    return;
  }

  if (state.rightTab === 'artifacts') {
    const arts = state.activeDesktop?.artifacts || [];
    if (!arts.length) {
      body.innerHTML = `<div style="padding:20px 8px;color:var(--text-dim);font-size:13px;">当前会话暂无 Artifacts。选择带有产物的桌面会话即可查看。</div>`;
      return;
    }
    body.innerHTML = arts.map((a) => `
      <button class="fs-row" data-open-art="${escapeHtml(a.relPath)}">
        ${ico(a.kind === 'image' ? 'image' : a.kind === 'markdown' ? 'fileText' : 'file', 'ico-sm')}
        <span class="fs-row-name">${escapeHtml(a.name)}</span>
        <span class="fs-row-size">${fmtSize(a.size)}</span>
      </button>
    `).join('');
    return;
  }

  const gitHtml = renderGitChangesSection();
  if (!state.fsListing) {
    body.innerHTML = `${gitHtml}<div style="padding:16px;color:var(--text-dim);font-size:13px;">正在读取目录...</div>`;
    loadFsDir(state.activeSession?.cwd || state.fsPath || state.config?.defaultCwd || '/');
    return;
  }

  const l = state.fsListing;
  if (l.error) {
    body.innerHTML = `
      ${gitHtml}
      <div class="fs-error-box">
        <div>读取目录失败：${escapeHtml(l.error)}</div>
        <div>
          <button type="button" class="btn btn-ghost btn-xs" data-fs-dir="${escapeHtml(l.path || state.fsPath || state.config?.defaultCwd || '/')}">${ico('refresh', 'ico-xs')}<span>重试读取</span></button>
        </div>
      </div>
    `;
    return;
  }
  const crumbs = (l.breadcrumbs || []).slice(-4).map((b) =>
    `<button class="crumb-btn" data-fs-dir="${escapeHtml(b.path)}">${escapeHtml(b.name)}</button>`,
  ).join('');

  body.innerHTML = `
    ${gitHtml}
    <div class="breadcrumbs">${crumbs}</div>
    ${l.parent ? `<button class="fs-row" data-fs-dir="${escapeHtml(l.parent)}">${ico('arrowLeft', 'ico-sm')}<span class="fs-row-name">返回上级目录</span></button>` : ''}
    ${l.entries.map((e) => `
      <button class="fs-row" ${e.isDir ? `data-fs-dir="${escapeHtml(e.path)}"` : `data-fs-file="${escapeHtml(e.path)}"`}>
        ${ico(e.isDir ? 'folder' : e.previewKind === 'image' ? 'image' : e.previewKind === 'markdown' ? 'fileText' : 'file', 'ico-sm')}
        <span class="fs-row-name">${escapeHtml(e.name)}</span>
        ${e.isDir ? '' : `<span class="fs-row-size">${fmtSize(e.size)}</span>`}
      </button>
    `).join('')}
  `;
}

function syncTopOverlayFlag() {
  const modalVis = $('modalOverlay') && !$('modalOverlay').classList.contains('hidden');
  const lbVis = $('lightboxOverlay') && !$('lightboxOverlay').classList.contains('hidden');
  document.body.classList.toggle('has-top-overlay', Boolean(modalVis || lbVis));
}

// --- Full-Gesture Image Lightbox (powered by shared local-link-runtime controller) ---
let lightboxCtrl = null;
function ensureLightboxController() {
  if (!lightboxCtrl) {
    lightboxCtrl = createImageLightboxController({
      overlay: $('lightboxOverlay'),
      stage: $('lightboxStage'),
      img: $('lightboxImg'),
      downloadEl: $('lightboxDownload'),
      closeEl: $('lightboxClose'),
      zoomInEl: $('lightboxZoomIn'),
      zoomOutEl: $('lightboxZoomOut'),
      zoomResetEl: $('lightboxZoomReset'),
      zoomReadoutEl: $('lightboxZoomReadout'),
      onOpen: () => {
        syncTopOverlayFlag();
        SpireUIStack.push('lightbox', closeLightbox);
        sfx.modalOpen();
      },
      onClose: () => {
        syncTopOverlayFlag();
        SpireUIStack.pop('lightbox');
        sfx.modalClose();
      },
      onToggleFeedback: (zoomed) => sfx.toggle(Boolean(zoomed)),
    });
  }
  return lightboxCtrl;
}

function openLightbox(src) {
  ensureLightboxController().open(src);
}

function closeLightbox() {
  ensureLightboxController().close();
}

// --- Modals ---
function openModal(title, html, onMount = null) {
  modalRenderSeq += 1;
  const wasHidden = $('modalOverlay').classList.contains('hidden');
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modalOverlay').classList.remove('hidden');
  syncTopOverlayFlag();
  SpireUIStack.push('modal', closeModal);
  if (wasHidden) sfx.modalOpen();
  if (typeof onMount === 'function') onMount($('modalBody'));
}

function closeModal() {
  modalRenderSeq += 1;
  if ($('modalOverlay').classList.contains('hidden')) return;
  $('modalOverlay').classList.add('hidden');
  syncTopOverlayFlag();
  SpireUIStack.pop('modal');
  sfx.modalClose();
}

// --- Cmd+K Universal Command Palette (> commands, @ workspace files, default/# conversations) ---
let globalSearchReqSeq = 0;

function highlightMatchText(text = '', query = '') {
  const raw = String(text || '');
  const q = String(query || '').trim();
  if (!q) return escapeHtml(raw);
  const escapedRe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    const re = new RegExp(escapedRe, 'gi');
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      if (m.index > last) out += escapeHtml(raw.slice(last, m.index));
      out += `<mark class="gsearch-mark">${escapeHtml(m[0])}</mark>`;
      last = m.index + m[0].length;
    }
    if (last < raw.length) out += escapeHtml(raw.slice(last));
    return out;
  } catch {
    return escapeHtml(raw);
  }
}

function getPaletteQuickCommands() {
  return [
    {
      _kind: 'command',
      id: 'cmd:new-session',
      title: '新建会话',
      desc: '在当前或指定工作区开启新任务 (Cmd+N)',
      keywords: 'new session 新建 任务 对话',
      icon: 'plus',
      run: () => openNewSessionModal(state.activeDesktop?.workspacePath || state.activeSession?.cwd || null),
    },
    {
      _kind: 'command',
      id: 'cmd:digest',
      title: '一键复盘沉淀',
      desc: '提炼当前会话结论、修改文件与 TODO 为 Markdown',
      keywords: 'digest summary 复盘 沉淀 总结 todo obsidian',
      icon: 'fileText',
      run: () => openSessionDigestModal(),
    },
    {
      _kind: 'command',
      id: 'cmd:export-md',
      title: '导出 Markdown',
      desc: '将当前对话完整记录下载为 .md 文件',
      keywords: 'export markdown 导出 下载 md',
      icon: 'download',
      run: () => exportCurrentConversationMarkdown(),
    },
    {
      _kind: 'command',
      id: 'cmd:cycle-theme',
      title: '切换主题配色',
      desc: `当前：${(PALETTES.find((p) => p.id === state.palette) || PALETTES[0]).name}（点击切至下一套配色）`,
      keywords: 'theme palette dark light 切换 主题 配色 外观',
      icon: 'palette',
      run: () => {
        const curIdx = PALETTES.findIndex((p) => p.id === state.palette);
        const next = PALETTES[(curIdx + 1) % PALETTES.length];
        applyPalette(next.id);
        syncAppearanceToWorkbench();
        sfx.toggle(next.brightness === 'dark');
        showToast(`已切换配色：${next.name}`, 1800);
      },
    },
    {
      _kind: 'command',
      id: 'cmd:diagnostics',
      title: '打开连接与性能诊断',
      desc: '查看 SSE 延迟、重连计数、DOM 节点数并复制脱敏诊断包',
      keywords: 'diag diagnostics health 诊断 性能 连接 状态',
      icon: 'activity',
      run: () => openDiagnosticsModal(),
    },
    {
      _kind: 'command',
      id: 'cmd:settings',
      title: '打开设置与外观',
      desc: '外观风格、执行模式、网络路由、Bark 推送与安全设置',
      keywords: 'settings config 设置 外观 安全',
      icon: 'settings',
      run: () => openSettingsModal(),
    },
    {
      _kind: 'command',
      id: 'cmd:chat-search',
      title: '在当前对话中搜索',
      desc: '高亮定位当前对话关键词并自动展开折叠步骤 (Cmd+Shift+F)',
      keywords: 'find search 对话内 搜索 查找',
      icon: 'search',
      run: () => openChatSearch(),
    },
    {
      _kind: 'command',
      id: 'cmd:collapse-steps',
      title: '折叠全部思考与工具步骤',
      desc: '一键收起当前对话中展开的步骤胶囊',
      keywords: 'collapse steps 折叠 收起 步骤',
      icon: 'chevronsDownUp',
      run: () => collapseAllStepGroups(),
    },
  ];
}

function openGlobalSearchModal(initialQ = '') {
  const initText = String(initialQ || '').trim();
  openModal('万能指令面板 (Cmd+K)', `
    <div class="gsearch-wrap">
      <div class="gsearch-input-row">
        <span class="gsearch-ico">${ico('search', 'ico-sm')}</span>
        <input id="globalSearchInput" type="search" class="gsearch-input" value="${escapeHtml(initText)}" placeholder="搜索会话，输入 > 执行指令，输入 @ 搜索工作区文件..." autocomplete="off" />
        <button type="button" id="globalSearchClearBtn" class="icon-btn gsearch-clear-btn ${initText ? '' : 'hidden'}" title="清空关键词" aria-label="清空关键词">${ico('close', 'ico-xs')}</button>
      </div>
      <div class="gsearch-mode-chips" id="globalSearchModeChips">
        <button type="button" class="gsearch-mode-chip" data-gs-prefix="">会话搜索</button>
        <button type="button" class="gsearch-mode-chip" data-gs-prefix=">">&gt; 快捷指令</button>
        <button type="button" class="gsearch-mode-chip" data-gs-prefix="@">@ 工作区文件</button>
      </div>
      <div class="gsearch-meta-row">
        <span id="globalSearchMeta">检索桌面会话、工作区文件与快捷指令</span>
        <span class="gsearch-kbd-hint">方向键切换 · Enter 执行 · Esc 关闭</span>
      </div>
      <div id="globalSearchResults" class="gsearch-results" role="listbox" aria-label="搜索结果"></div>
    </div>
  `);

  const inp = $('globalSearchInput');
  const clearBtn = $('globalSearchClearBtn');
  const metaEl = $('globalSearchMeta');
  const resEl = $('globalSearchResults');
  const chipsEl = $('globalSearchModeChips');
  let items = [];
  let selectedIdx = 0;
  let debounceTimer = null;

  const parseMode = (raw = '') => {
    const t = String(raw || '').trimStart();
    if (t.startsWith('>')) return { mode: 'cmd', query: t.slice(1).trim() };
    if (t.startsWith('@')) return { mode: 'file', query: t.slice(1).trim() };
    if (t.startsWith('#')) return { mode: 'conv', query: t.slice(1).trim() };
    return { mode: 'conv', query: t.trim() };
  };

  const syncModeChips = (mode) => {
    chipsEl?.querySelectorAll('[data-gs-prefix]').forEach((btn) => {
      const p = btn.dataset.gsPrefix;
      const isAct = (mode === 'cmd' && p === '>') || (mode === 'file' && p === '@') || (mode === 'conv' && p === '');
      btn.classList.toggle('active', isAct);
    });
  };

  const jumpToItem = async (item) => {
    if (!item) return;
    closeModal();
    sfx.tap();
    if (item._kind === 'command') {
      item.run();
      return;
    }
    if (item._kind === 'file') {
      openRightPane('files');
      await openFsFile(item.fullPath);
      return;
    }
    if (item._kind === 'lan') {
      await openLanSession(item.id, item.cwd || '');
    } else {
      await openDesktopConversation(item.id, { resetStack: true });
    }
  };

  const renderResults = (rawVal, loading = false) => {
    if (!resEl) return;
    const { mode, query: q } = parseMode(rawVal);
    syncModeChips(mode);
    if (loading && !items.length) {
      if (metaEl) metaEl.textContent = mode === 'file' ? '正在搜索工作区文件...' : '正在全文检索...';
      resEl.innerHTML = `<div class="gsearch-empty">${mode === 'file' ? '正在检索工作区文件...' : '正在检索标题与历史对话正文...'}</div>`;
      return;
    }
    if (!items.length) {
      if (metaEl) metaEl.textContent = q ? '未命中匹配记录' : '暂无记录';
      const emptyMsg = mode === 'cmd'
        ? '未找到匹配的快捷指令'
        : mode === 'file'
          ? '未找到匹配的工作区文件'
          : (q ? '未找到匹配的会话标题、项目或正文片段' : '暂无可切换的会话');
      resEl.innerHTML = `<div class="gsearch-empty">${emptyMsg}</div>`;
      return;
    }
    if (selectedIdx >= items.length) selectedIdx = 0;
    if (metaEl) {
      if (mode === 'cmd') metaEl.textContent = `快捷指令（${items.length} 项）`;
      else if (mode === 'file') metaEl.textContent = `工作区文件（${items.length} 个）`;
      else metaEl.textContent = q ? `共命中 ${items.length} 条会话` : `最近活跃会话（${items.length} 条）`;
    }
    resEl.innerHTML = items.map((c, idx) => {
      const isSel = idx === selectedIdx;
      if (c._kind === 'command') {
        return `
          <button type="button" class="gsearch-item ${isSel ? 'is-selected' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-gs-idx="${idx}">
            <div class="gsearch-item-top">
              ${ico(c.icon || 'command', 'ico-xs')}
              <span class="gsearch-item-title">${highlightMatchText(c.title, q)}</span>
              <span class="gsearch-cmd-badge">指令</span>
            </div>
            <div class="gsearch-item-meta"><span>${highlightMatchText(c.desc, q)}</span></div>
          </button>
        `;
      }
      if (c._kind === 'file') {
        return `
          <button type="button" class="gsearch-item ${isSel ? 'is-selected' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-gs-idx="${idx}">
            <div class="gsearch-item-top">
              ${ico('fileText', 'ico-xs')}
              <span class="gsearch-item-title">${highlightMatchText(c.name, q)}</span>
              <span class="gsearch-kind-tag">文件</span>
            </div>
            <div class="gsearch-item-meta">
              <span class="gsearch-proj">${ico('folder', 'ico-xs')}<span>${highlightMatchText(c.relPath, q)}</span></span>
            </div>
          </button>
        `;
      }
      const att = getConvAttention(c);
      const dotCls = att !== 'idle' ? ATTENTION_META[att].dotCls : (c.hasSwarm ? 'swarm' : '');
      const proj = c.projectName || (c.cwd ? c.cwd.split('/').filter(Boolean).pop() : '') || '未归属项目';
      const timeVal = relTime(c.lastActivityAt || c.updatedAt);
      const snippetHtml = c.matchSnippet
        ? `<div class="gsearch-snippet">${highlightMatchText(c.matchSnippet, q)}</div>`
        : '';
      return `
        <button type="button" class="gsearch-item ${isSel ? 'is-selected' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-gs-idx="${idx}">
          <div class="gsearch-item-top">
            <span class="dot ${dotCls}"></span>
            <span class="gsearch-item-title">${highlightMatchText(c.title || '(未命名会话)', q)}</span>
            ${att !== 'idle' ? `<span class="session-state-tag ${att}">${escapeHtml(ATTENTION_META[att].label)}</span>` : ''}
            ${c._kind === 'lan' ? '<span class="gsearch-kind-tag">LAN</span>' : ''}
          </div>
          ${snippetHtml}
          <div class="gsearch-item-meta">
            <span class="gsearch-proj">${ico('folder', 'ico-xs')}<span>${highlightMatchText(proj, q)}</span></span>
            <span class="gsearch-time">${escapeHtml(timeVal)}</span>
          </div>
        </button>
      `;
    }).join('');
    const selEl = resEl.querySelector('.gsearch-item.is-selected');
    if (selEl && typeof selEl.scrollIntoView === 'function') {
      selEl.scrollIntoView({ block: 'nearest' });
    }
  };

  const runSearch = async (rawVal) => {
    const raw = String(rawVal || '');
    if (clearBtn) clearBtn.classList.toggle('hidden', !raw.trim());
    const reqId = ++globalSearchReqSeq;
    const { mode, query: q } = parseMode(raw);
    const qLower = q.toLowerCase();

    if (mode === 'cmd') {
      const allCmds = getPaletteQuickCommands();
      items = q
        ? allCmds.filter((c) => `${c.title} ${c.desc} ${c.keywords}`.toLowerCase().includes(qLower))
        : allCmds;
      selectedIdx = 0;
      renderResults(raw, false);
      return;
    }

    if (mode === 'file') {
      items = [];
      renderResults(raw, true);
      const cwd = getActiveWorkspaceForWorkbench() || state.config?.defaultCwd || '/';
      try {
        const qs = new URLSearchParams({ cwd, q, limit: '30' });
        const data = await api(`/api/workspace/fuzzy?${qs.toString()}`);
        if (reqId !== globalSearchReqSeq) return;
        const baseNorm = String(cwd || '').replace(/\/+$/, '');
        items = (data?.files || []).map((f) => {
          const rel = typeof f === 'string' ? f : (f.relPath || f.path || f.name || '');
          const full = rel.startsWith('/') ? rel : `${baseNorm}/${rel}`;
          const name = rel.split('/').filter(Boolean).pop() || rel;
          return { _kind: 'file', name, relPath: rel, fullPath: full };
        });
        selectedIdx = 0;
        renderResults(raw, false);
      } catch {
        if (reqId !== globalSearchReqSeq) return;
        items = [];
        selectedIdx = 0;
        renderResults(raw, false);
      }
      return;
    }

    if (!q) {
      items = sortDesktopList(buildUnifiedConversations().filter((c) => !c.archived)).slice(0, 40);
      selectedIdx = 0;
      renderResults(raw, false);
      return;
    }

    renderResults(raw, true);

    // Match standalone LAN sessions locally (excluding those already linked to desktop)
    const lanMatched = [];
    for (const s of state.lanSessions || []) {
      if (s.linkedDesktopId) continue;
      const matchedProj = matchProjectForCwd(s.cwd);
      const folderName = s.cwd ? s.cwd.split('/').filter(Boolean).pop() || '/' : '未归属项目';
      const projName = matchedProj ? matchedProj.name : folderName;
      const title = s.title || '(未命名会话)';
      const hay = `${title} ${s.originalTitle || ''} ${projName} ${s.cwd || ''}`.toLowerCase();
      let snippet = '';
      if (!hay.includes(qLower) && state.activeKind === 'lan' && state.activeSession?.id === s.sessionId) {
        const hitMsg = (state.activeSession.items || []).find((m) => String(m.text || '').toLowerCase().includes(qLower));
        if (hitMsg) {
          const txt = String(hitMsg.text || '');
          const pos = txt.toLowerCase().indexOf(qLower);
          snippet = txt.slice(Math.max(0, pos - 28), pos + q.length + 56).replace(/\s+/g, ' ').trim();
        }
      }
      if (hay.includes(qLower) || snippet) {
        lanMatched.push({
          id: s.sessionId,
          _kind: 'lan',
          title,
          cwd: s.cwd || '',
          projectName: projName,
          updatedAt: s.lastActivityAt || s.updatedAt,
          lastActivityAt: s.lastActivityAt || s.updatedAt,
          attentionState: s.attentionState || (s.status === 'awaiting_permission' ? 'awaiting_permission' : s.status === 'running' ? 'running' : 'idle'),
          status: s.status || 'idle',
          isActive: s.status === 'running' || s.status === 'awaiting_permission',
          hasSwarm: Boolean(s.hasSwarm),
          matchSnippet: snippet,
        });
      }
    }

    try {
      const qs = new URLSearchParams({ limit: '80', archived: '0', q });
      const data = await api(`/api/desktop/conversations?${qs.toString()}`);
      if (reqId !== globalSearchReqSeq) return;
      const seenIds = new Set();
      const desktopMatched = (data?.conversations || []).map((c) => {
        seenIds.add(c.id);
        return { ...c, _kind: 'desktop' };
      });
      const merged = [
        ...desktopMatched,
        ...lanMatched.filter((x) => !seenIds.has(x.id)),
      ];
      items = merged.sort((a, b) => {
        const ta = Date.parse(a.lastActivityAt || a.updatedAt || 0) || 0;
        const tb = Date.parse(b.lastActivityAt || b.updatedAt || 0) || 0;
        return tb - ta;
      });
      selectedIdx = 0;
      renderResults(raw, false);
    } catch {
      if (reqId !== globalSearchReqSeq) return;
      items = lanMatched;
      selectedIdx = 0;
      renderResults(raw, false);
    }
  };

  chipsEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gs-prefix]');
    if (!btn || !inp) return;
    sfx.tap();
    const prefix = btn.dataset.gsPrefix;
    const { query } = parseMode(inp.value);
    inp.value = prefix ? `${prefix}${query ? ' ' + query : ''}` : query;
    inp.focus();
    runSearch(inp.value);
  });

  if (inp) {
    setTimeout(() => { inp.focus(); inp.select(); }, 30);
    inp.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      const val = inp.value;
      if (clearBtn) clearBtn.classList.toggle('hidden', !val.trim());
      debounceTimer = setTimeout(() => runSearch(val), val.trimStart().startsWith('>') ? 40 : 180);
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (items.length) {
          selectedIdx = (selectedIdx + 1) % items.length;
          renderResults(inp.value, false);
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (items.length) {
          selectedIdx = (selectedIdx - 1 + items.length) % items.length;
          renderResults(inp.value, false);
        }
      } else if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        if (items[selectedIdx]) jumpToItem(items[selectedIdx]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
    });
  }

  if (clearBtn && inp) {
    clearBtn.onclick = () => {
      inp.value = '';
      inp.focus();
      runSearch('');
    };
  }

  if (resEl) {
    resEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-gs-idx]');
      if (!btn) return;
      const idx = Number(btn.dataset.gsIdx);
      if (items[idx]) jumpToItem(items[idx]);
    });
  }

  runSearch(initText);
}

function openRenameModal(targetObj, annUrl, reloadLists) {
  openModal('重命名会话', `
    <div class="field">
      <label>新的会话标题</label>
      <input id="renameModalInput" class="input" value="${escapeHtml(targetObj.title || '')}" placeholder="输入新的会话标题..." autocomplete="off" />
    </div>
    <div style="display:flex;gap:8px;justify-content:flex-end;">
      <button type="button" id="renameCancelBtn" class="btn btn-ghost">取消</button>
      <button type="button" id="renameConfirmBtn" class="btn btn-primary">保存标题</button>
    </div>
  `);
  const inp = $('renameModalInput');
  setTimeout(() => { inp.focus(); inp.select(); }, 40);
  const submit = async () => {
    const next = inp.value.trim();
    if (!next) return showToast('标题不能为空');
    try {
      await api(annUrl, {
        method: 'POST',
        body: JSON.stringify({ annotations: { title: next } }),
      });
      targetObj.title = next;
      closeModal();
      sfx.success();
      renderTopbar();
      await reloadLists();
      showToast('已重命名');
    } catch (err) {
      sfx.error();
      showToast(err.message, 3500);
    }
  };
  $('renameCancelBtn').onclick = closeModal;
  $('renameConfirmBtn').onclick = submit;
  inp.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } };
}

function openArchiveConfirmModal(targetObj, annUrl, reloadLists) {
  openModal('归档会话确认', `
    <div style="font-size:13.5px;color:var(--text-soft);line-height:1.6;">
      确定归档「<strong>${escapeHtml(targetObj.title || '当前会话')}</strong>」吗？<br/>
      <span style="color:var(--text-muted);font-size:12.5px;">归档仅隐藏记录，不会删除数据，随时可在左侧「已归档」筛选中找回。</span>
    </div>
    <div style="display:flex;gap:8px;justify-content:flex-end;">
      <button type="button" id="archiveCancelBtn" class="btn btn-ghost">取消</button>
      <button type="button" id="archiveConfirmBtn" class="btn btn-danger">确认归档</button>
    </div>
  `);
  $('archiveCancelBtn').onclick = closeModal;
  $('archiveConfirmBtn').onclick = async () => {
    try {
      await api(annUrl, {
        method: 'POST',
        body: JSON.stringify({ annotations: { archived: true } }),
      });
      targetObj.archived = true;
      closeModal();
      sfx.toggle(false);
      showToast('已归档会话');
      await reloadLists();
      renderContextBar();
      if (state.filterMode !== 'archived' && state.desktopSessions.length > 0) {
        openDesktopConversation(state.desktopSessions[0].id);
      }
    } catch (err) {
      sfx.error();
      showToast(err.message, 3500);
    }
  };
}

function openActiveTasksModal() {
  const now = Date.now();
  const all = buildUnifiedConversations().filter((c) => !c.archived);
  const byTimeDesc = (a, b) => getConvActivityMs(b) - getConvActivityMs(a);

  const needAction = all
    .filter((c) => {
      const att = getConvAttention(c);
      return att === 'awaiting_permission' || att === 'awaiting_confirm';
    })
    .sort((a, b) => {
      const pa = ATTENTION_META[getConvAttention(a)].priority;
      const pb = ATTENTION_META[getConvAttention(b)].priority;
      if (pa !== pb) return pa - pb;
      return byTimeDesc(a, b);
    });

  const runningList = all
    .filter((c) => getConvAttention(c) === 'running')
    .sort(byTimeDesc);

  const recentDoneList = all
    .filter((c) => isConvRecentlyFinishedUnread(c, now))
    .sort((a, b) => getConvFinishedMs(b) - getConvFinishedMs(a));

  const renderTaskRow = (c, mode = 'active') => {
    const isCur = isCurrentConv(c);
    const att = mode === 'recent_done' ? 'recent_done' : getConvAttention(c);
    const meta = ATTENTION_META[att] || ATTENTION_META.idle;
    const jumpAttr = c._kind === 'lan'
      ? `data-jump-lan="${escapeHtml(c.id)}" data-cwd="${escapeHtml(c.cwd || '')}"`
      : `data-jump-desk="${escapeHtml(c.id)}"`;
    const subParts = [c.projectName || ''];
    if (c.hasSwarm) subParts.push('Swarm');
    const subText = subParts.filter(Boolean).join(' · ') || '会话';
    const timeDisplay = mode === 'recent_done'
      ? `${relTime(new Date(getConvFinishedMs(c)).toISOString())}完成`
      : relTime(c.lastActivityAt || c.updatedAt);
    return `
      <button type="button" class="session-item task-modal-row ${isCur ? 'active is-current' : ''} ${mode === 'recent_done' ? 'is-recent-done' : ''}" ${jumpAttr}>
        <div class="session-item-top">
          <span class="dot ${meta.dotCls}"></span>
          <span class="session-item-title">${escapeHtml(c.title)}</span>
          ${isCur ? '<span class="session-current-tag">当前</span>' : ''}
          <span class="session-state-tag ${att}">${meta.label}</span>
        </div>
        <div class="session-item-meta">
          <span>${escapeHtml(subText)}</span>
          <span>${escapeHtml(timeDisplay)}</span>
        </div>
      </button>
    `;
  };

  const sections = [];
  if (needAction.length) {
    sections.push(`
      <div class="card-block task-group-block is-need-action">
        <div class="row-between task-group-head">
          <span class="task-group-title"><span class="dot awaiting_permission"></span><strong>需我处理（待审批 / 待确认）</strong></span>
          <span class="task-group-count">${needAction.length}</span>
        </div>
        ${needAction.map((c) => renderTaskRow(c, 'active')).join('')}
      </div>
    `);
  }
  if (runningList.length) {
    sections.push(`
      <div class="card-block task-group-block is-running">
        <div class="row-between task-group-head">
          <span class="task-group-title"><span class="dot running"></span><strong>运行中</strong></span>
          <span class="task-group-count">${runningList.length}</span>
        </div>
        ${runningList.map((c) => renderTaskRow(c, 'active')).join('')}
      </div>
    `);
  }
  if (recentDoneList.length) {
    sections.push(`
      <div class="card-block task-group-block is-recent-done">
        <div class="row-between task-group-head">
          <span class="task-group-title"><span class="dot recent_done"></span><strong>刚刚完成（30 分钟内未读）</strong></span>
          <div class="task-group-actions">
            <span class="task-group-count">${recentDoneList.length}</span>
            <button type="button" class="btn btn-ghost btn-xs" id="clearRecentDoneBtn">${ico('check', 'ico-xs')}<span>清空已完成</span></button>
          </div>
        </div>
        ${recentDoneList.map((c) => renderTaskRow(c, 'recent_done')).join('')}
      </div>
    `);
  }

  openModal('任务状态看板', `
    ${sections.length
      ? `<div class="task-modal-groups">${sections.join('')}</div>`
      : '<div style="color:var(--text-muted);font-size:13.5px;padding:12px 4px;">当前没有待处理、运行中或 30 分钟内刚完成的未读会话。</div>'
    }
  `, (body) => {
    body.querySelector('#clearRecentDoneBtn')?.addEventListener('click', () => {
      sfx.tap();
      clearAllRecentDone();
      showToast('已清空「刚刚完成」未读提示', 1800);
      openActiveTasksModal();
    });
    body.querySelectorAll('[data-jump-desk]').forEach((b) => {
      b.onclick = () => { closeModal(); openDesktopConversation(b.dataset.jumpDesk); };
    });
    body.querySelectorAll('[data-jump-lan]').forEach((b) => {
      b.onclick = () => { closeModal(); openLanSession(b.dataset.jumpLan, b.dataset.cwd); };
    });
  });
}

function buildExistingWorkspacesList(currentDir = '') {
  const norm = (p) => String(p || '').replace(/\/+$/, '');
  const curNorm = norm(currentDir);
  const byPath = new Map();

  const addEntry = (entry) => {
    const p = norm(entry.path);
    if (!p) return;
    const prev = byPath.get(p);
    if (!prev) {
      byPath.set(p, {
        path: p,
        name: entry.name || p.split('/').filter(Boolean).pop() || '/',
        count: entry.count || 0,
        activeCount: entry.activeCount || 0,
        latestUpdatedAt: entry.latestUpdatedAt || '',
        isCurrent: p === curNorm,
        isPinned: Boolean(entry.isPinned),
        desktopProjectId: entry.desktopProjectId || '',
        tag: entry.tag || '已有工作区',
      });
    } else {
      if (entry.count > prev.count) prev.count = entry.count;
      if (entry.activeCount > prev.activeCount) prev.activeCount = entry.activeCount;
      if (entry.isPinned) prev.isPinned = true;
      if (entry.desktopProjectId && !prev.desktopProjectId) prev.desktopProjectId = entry.desktopProjectId;
      if (entry.latestUpdatedAt && Date.parse(entry.latestUpdatedAt) > Date.parse(prev.latestUpdatedAt || 0)) {
        prev.latestUpdatedAt = entry.latestUpdatedAt;
      }
    }
  };

  for (const p of state.desktopProjects || []) {
    if (!p.workspacePath) continue;
    addEntry({
      path: p.workspacePath,
      name: p.name,
      count: p.count || 0,
      activeCount: p.activeCount || 0,
      latestUpdatedAt: p.latestUpdatedAt || '',
      desktopProjectId: p.id && p.id !== 'default-cli-project' ? p.id : '',
      tag: '项目工作区',
    });
  }

  for (const s of state.lanSessions || []) {
    if (!s.cwd) continue;
    addEntry({
      path: s.cwd,
      name: s.cwd.split('/').filter(Boolean).pop() || s.cwd,
      count: 1,
      latestUpdatedAt: s.updatedAt || '',
      tag: '本地工作区',
    });
  }

  for (const w of state.config?.pinnedWorkspaces || []) {
    addEntry({ path: w.path, name: w.name, isPinned: true, tag: '收藏工作区' });
  }

  for (const p of state.config?.recentWorkspaces || []) {
    addEntry({ path: p, name: p.split('/').filter(Boolean).pop() || p, tag: '最近使用' });
  }

  if (curNorm && !byPath.has(curNorm)) {
    addEntry({ path: curNorm, name: curNorm.split('/').filter(Boolean).pop() || curNorm, tag: '当前目录' });
  }

  return [...byPath.values()].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.activeCount !== b.activeCount) return b.activeCount - a.activeCount;
    const ta = Date.parse(a.latestUpdatedAt || 0) || 0;
    const tb = Date.parse(b.latestUpdatedAt || 0) || 0;
    if (ta !== tb) return tb - ta;
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

async function openNewSessionModal(startDir = null, { openBrowser = false } = {}) {
  const currentWs = state.activeDesktop?.workspacePath || state.activeSession?.cwd || state.config?.defaultCwd || '';
  const dir = startDir || currentWs || '/';
  const workspaces = buildExistingWorkspacesList(currentWs);
  const pinned = state.config?.pinnedWorkspaces || [];

  let listing = null;
  if (openBrowser) {
    try {
      listing = await api(`/api/fs/list?path=${encodeURIComponent(dir)}&dirsOnly=1`);
    } catch {
      listing = await api(`/api/fs/list?path=/&dirsOnly=1`);
    }
  }
  const isPinned = listing ? pinned.some((w) => w.path === listing.path) : false;

  const renderWsCards = (filterText = '') => {
    const q = filterText.trim().toLowerCase();
    const hits = workspaces.filter((w) => !q || w.name.toLowerCase().includes(q) || w.path.toLowerCase().includes(q));
    if (!hits.length) {
      return `<div style="padding:14px 4px;color:var(--text-dim);font-size:13px;text-align:center;">未匹配到已有工作区，可在下方展开目录浏览器选择任意路径</div>`;
    }
    return hits.map((w) => `
      <button type="button" class="ws-card ${w.isCurrent ? 'current' : ''}" data-create-ws="${escapeHtml(w.path)}" data-create-pid="${escapeHtml(w.desktopProjectId || '')}" data-create-name="${escapeHtml(w.name)}">
        <div class="ws-card-top">
          <span class="ws-card-name">${ico('folder', 'ico-sm')}<span>${escapeHtml(w.name)}</span></span>
          <span class="ws-card-badges">
            ${w.desktopProjectId && state.bridgeOnline && state.newSessionRoute !== 'lan' ? '<span class="ws-tag sync">双端同步</span>' : ''}
            ${w.isCurrent ? '<span class="ws-tag current">当前</span>' : ''}
            ${w.activeCount ? `<span class="ws-tag live">${w.activeCount} 运行中</span>` : ''}
            ${!w.isCurrent && w.count ? `<span class="ws-tag">${w.count} 会话</span>` : ''}
          </span>
        </div>
        <div class="ws-card-path" title="${escapeHtml(w.path)}">${escapeHtml(w.path)}</div>
      </button>
    `).join('');
  };

  openModal('新建会话 · 选择已有工作区', `
    <div class="field">
      <div class="search-box">
        ${ico('search', 'ico-sm')}
        <input id="wsSearchInput" type="search" placeholder="筛选已有工作区（点击卡片即刻创建）..." autocomplete="off" />
      </div>
    </div>
    <div id="wsCardsGrid" class="ws-grid">
      ${renderWsCards('')}
    </div>
    <details id="wsBrowseDetails" class="ws-browse-details" ${openBrowser ? 'open' : ''}>
      <summary>
        ${ico('chevronRight', 'ico-xs ws-browse-chevron')}
        ${ico('folder', 'ico-xs')}
        <span>浏览其他本机目录（兜底）</span>
      </summary>
      <div id="wsBrowseBody" class="ws-browse-body">
        ${listing ? `
          <div style="display:flex;gap:8px;margin-top:8px;">
            <input id="modalCwdInput" class="input" value="${escapeHtml(listing.path)}" />
            <button id="modalGoDirBtn" class="btn btn-ghost">前往</button>
          </div>
          <div style="display:flex;gap:8px;margin-top:8px;">
            <button id="modalStartHereBtn" class="btn btn-primary" style="flex:1;">${ico('zap', 'ico-sm')}<span>在此目录新建会话</span></button>
            <button id="modalPinDirBtn" class="btn btn-ghost">${ico('pin', 'ico-sm')}<span>${isPinned ? '已收藏' : '收藏'}</span></button>
          </div>
          <div class="card-block" style="max-height:200px;overflow-y:auto;margin-top:8px;">
            ${listing.parent ? `<button class="fs-row" data-pick-dir="${escapeHtml(listing.parent)}">${ico('arrowLeft', 'ico-sm')}<span class="fs-row-name">返回上级目录</span></button>` : ''}
            ${listing.entries.map((e) => `<button class="fs-row" data-pick-dir="${escapeHtml(e.path)}">${ico('folder', 'ico-sm')}<span class="fs-row-name">${escapeHtml(e.name)}</span></button>`).join('')}
          </div>
        ` : `<div style="padding:10px 4px;color:var(--text-dim);font-size:12.5px;">展开以浏览本机任意目录...</div>`}
      </div>
    </details>
  `);

  const bindCards = () => {
    $('wsCardsGrid')?.querySelectorAll('[data-create-ws]').forEach((btn) => {
      btn.onclick = () => {
        sfx.tap();
        startNewTaskDraft({
          cwd: btn.dataset.createWs,
          projectId: btn.dataset.createPid || '',
          projectName: btn.dataset.createName || '',
        });
      };
    });
  };
  bindCards();

  $('wsSearchInput').addEventListener('input', (e) => {
    $('wsCardsGrid').innerHTML = renderWsCards(e.target.value);
    bindCards();
  });

  const det = $('wsBrowseDetails');
  det.addEventListener('toggle', () => {
    if (det.open && !listing) {
      openNewSessionModal(dir, { openBrowser: true });
    }
  });

  if (listing) {
    $('modalGoDirBtn').onclick = () => openNewSessionModal($('modalCwdInput').value.trim(), { openBrowser: true });
    $('modalStartHereBtn').onclick = () => startNewTaskDraft({ cwd: $('modalCwdInput').value.trim() });
    $('modalPinDirBtn').onclick = async () => {
      try {
        const p = $('modalCwdInput').value.trim();
        const cur = state.config.pinnedWorkspaces || [];
        const exists = cur.some((w) => w.path === p);
        const next = exists ? cur.filter((w) => w.path !== p) : [{ name: p.split('/').filter(Boolean).pop() || p, path: p }, ...cur];
        const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ pinnedWorkspaces: next }) });
        state.config = res.config;
        sfx.toggle(!exists);
        openNewSessionModal(p, { openBrowser: true });
      } catch (err) {
        sfx.error();
        showToast(err?.message || '更新收藏工作区失败', 3200);
      }
    };
    $('modalBody').querySelectorAll('[data-pick-dir]').forEach((btn) => {
      btn.onclick = () => openNewSessionModal(btn.dataset.pickDir, { openBrowser: true });
    });
  }
}

async function openDesktopDispatchModal() {
  const status = await loadDesktopBridgeStatus();
  openModal('派单给桌面端 Antigravity', `
    <div class="card-block">
      <div class="row-between">
        <strong>官方 Hook 派单桥接状态</strong>
        <span class="pill-badge ${status.online ? 'live' : 'warn'}"><span class="dot ${status.online ? 'running' : ''}"></span><span>${status.online ? '桌面端在线' : '离线 / 未登记'}</span></span>
      </div>
      <div style="font-size:12.5px;color:var(--text-muted)">
        ${status.online
          ? `已自动通过全局 Hook 接通（登记于 ${relTime(status.registeredAt)}），可直接向桌面端新建任务。`
          : `${escapeHtml(status.reason || '')}。打开桌面端任意对话后全局 Hook 将自动续期，也可直接改用内网会话立即执行。`}
      </div>
    </div>
    <div class="field">
      <label>任务标题（可选）</label>
      <input id="dispatchTitle" class="input" placeholder="例如：巡检项目构建与测试" />
    </div>
    <div class="field">
      <label>任务模型</label>
      <div class="seg-tabs seg-3" data-sliding-tabs="1" id="dispatchModelTabs">
        <button type="button" class="seg-tab active" data-dispatch-model="pro">Pro</button>
        <button type="button" class="seg-tab" data-dispatch-model="flash">Flash</button>
        <button type="button" class="seg-tab" data-dispatch-model="flash_lite">Flash Lite</button>
      </div>
    </div>
    <div class="field">
      <label>任务指令</label>
      <textarea id="dispatchPrompt" class="textarea" placeholder="输入希望桌面端 Antigravity 执行的任务..."></textarea>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button id="doDispatchBtn" class="btn btn-primary" style="flex:1;" ${status.online ? '' : 'disabled'}>发送到桌面端</button>
      <button id="fallbackLanBtn" class="btn btn-ghost" style="flex:1;">改用内网会话执行</button>
    </div>
  `);

  let selectedDispatchModel = 'pro';
  syncSlidingTabs($('modalBody'));
  $('dispatchModelTabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dispatch-model]');
    if (!btn) return;
    selectedDispatchModel = btn.dataset.dispatchModel;
    $('dispatchModelTabs').querySelectorAll('[data-dispatch-model]').forEach((el) => {
      el.classList.toggle('active', el.dataset.dispatchModel === selectedDispatchModel);
    });
    sfx.tap();
    syncSlidingTabs($('modalBody'));
  });

  $('doDispatchBtn').onclick = async () => {
    const title = $('dispatchTitle').value.trim();
    const model = selectedDispatchModel;
    const prompt = $('dispatchPrompt').value.trim();
    if (!prompt) return showToast('请输入任务内容');
    try {
      const curCwd = getActiveWorkspaceForWorkbench() || state.config?.defaultCwd || '';
      const curPid = state.activeDesktop?.projectId || state.newDraft?.matchedProjectId || '';
      const res = await api('/api/desktop/dispatch', {
        method: 'POST',
        body: JSON.stringify({ title, model, prompt, cwd: curCwd, projectId: curPid }),
      });
      closeModal();
      showToast('已派单给桌面端 Antigravity');
      if (res?.id) {
        await openDesktopConversation(res.id);
      }
      loadDesktopSessions();
    } catch (err) {
      showToast(err.message, 4000);
    }
  };

  $('fallbackLanBtn').onclick = async () => {
    const prompt = $('dispatchPrompt').value.trim();
    if (!prompt) return showToast('请输入任务内容');
    try {
      const created = await createLanSession(getActiveWorkspaceForWorkbench() || state.config?.defaultCwd || '/');
      if (created && state.activeSession) {
        await api(`/api/sessions/${encodeURIComponent(state.activeSession.id)}/prompt`, {
          method: 'POST',
          body: JSON.stringify({ text: prompt }),
        });
      }
    } catch (err) {
      sfx.error();
      showToast(err?.message || '内网会话发送失败', 3500);
    }
  };
}

async function openQuotaModal() {
  openModal('账号额度状态 (agy usage)', `<div style="color:var(--text-muted);font-size:13.5px;">正在刷新额度...</div>`);
  const seq = modalRenderSeq;
  await loadUsage(true);
  if (seq !== modalRenderSeq) return;
  const rows = state.usage?.rows || [];
  $('modalBody').innerHTML = `
    ${rows.length ? rows.map((r) => `
      <div class="card-block">
        <div class="row-between">
          <strong>${escapeHtml(r.group)}</strong>
          <span class="pill-badge ${r.percentNum <= 15 ? 'warn' : 'live'}">剩余 ${escapeHtml(r.percent)}</span>
        </div>
        <div style="font-size:12.5px;color:var(--text-muted)">${escapeHtml(r.metric)} · 重置时间：${escapeHtml(r.resetAt || '-')}</div>
        <div class="quota-bar ${r.percentNum <= 15 ? 'crit' : r.percentNum <= 35 ? 'low' : ''}" style="max-width:none;height:8px;">
          <i style="width:${Math.min(100, r.percentNum)}%"></i>
        </div>
      </div>
    `).join('') : `<pre class="perm-code">${escapeHtml(state.usage?.raw || '暂无数据')}</pre>`}
    <button id="refreshQuotaModalBtn" class="btn btn-ghost">${ico('refresh', 'ico-sm')}<span>重新查询</span></button>
  `;
  $('refreshQuotaModalBtn').onclick = () => openQuotaModal();
}

async function openSettingsModal() {
  await loadSettings();
  const c = state.config;
  const net = state.network || { lan: [], tailscale: [] };
  const allUrls = [
    ...net.lan.map((x) => ({ label: `局域网 Wi-Fi (${x.iface})`, url: x.url })),
    ...net.tailscale.map((x) => ({ label: `Tailscale (${x.iface})`, url: x.url })),
  ];
  const { modelOpt, thoughtOpt } = getEffectiveModelState();
  const models = modelOpt?.options || [];
  const thoughts = thoughtOpt?.options || [];

  openModal('设置、外观、音效与安全', `
    <div class="card-block">
      <div class="row-between" style="gap:8px;flex-wrap:wrap;">
        <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('globe', 'ico-sm')}<span>网络连接与本地链接路由（内网 / NAS / 外网）</span></strong>
        <button type="button" id="openIosPairQrTopBtn" class="btn btn-primary btn-xs" style="display:inline-flex;align-items:center;gap:5px;">${ico('qrCode', 'ico-xs')}<span>iOS 扫码配对</span></button>
      </div>
      ${renderNetworkSettingsSectionHtml()}
    </div>
    <div class="card-block">
      <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('palette', 'ico-sm')}<span>双 UI 风格、主题配色与动效</span></strong>
      <div class="field">
        <label>界面风格（双版本共存，随时切换）</label>
        <div class="seg-tabs" data-sliding-tabs="1" id="setUiStyleTabs">
          <button type="button" class="seg-tab ${state.uiStyle === 'pokespire' ? 'active' : ''}" data-set-uistyle="pokespire">${ico('sparkles', 'ico-xs')}<span>精工玻璃版</span></button>
          <button type="button" class="seg-tab ${state.uiStyle === 'classic' ? 'active' : ''}" data-set-uistyle="classic">${ico('layers', 'ico-xs')}<span>经典原版</span></button>
        </div>
      </div>
      <div class="field">
        <label>主题配色（全站 5 套，双 UI 风格均通用）</label>
        <div class="palette-grid" id="setPaletteGrid" role="radiogroup" aria-label="选择主题配色">
          ${PALETTES.map((p) => `
            <button type="button" class="palette-card ${state.palette === p.id ? 'active' : ''}" data-set-palette="${escapeHtml(p.id)}" aria-checked="${state.palette === p.id ? 'true' : 'false'}">
              <span class="palette-swatches">
                ${p.swatches.map((hex) => `<i style="background:${hex}"></i>`).join('')}
              </span>
              <span class="palette-name">${escapeHtml(p.name)}</span>
              <span class="palette-tone">${p.brightness === 'light' ? '浅色' : '深色'}</span>
            </button>
          `).join('')}
        </div>
      </div>
      <div class="field">
        <label class="row-between">
          <span style="display:inline-flex;align-items:center;gap:5px;">${ico('type', 'ico-xs')}<span>字体缩放（仅作用于当前设备）</span></span>
          <strong id="setFontScaleVal" style="color:var(--accent-text);">${state.fontScale}%</strong>
        </label>
        <div class="seg-tabs seg-4" data-sliding-tabs="1" id="setFontPresets">
          ${[
            { pct: 90, label: '小 90%' },
            { pct: 100, label: '标准' },
            { pct: 115, label: '偏大 115%' },
            { pct: 125, label: '特大 125%' },
          ].map((fp) => `<button type="button" class="seg-tab ${state.fontScale === fp.pct ? 'active' : ''}" data-font-preset="${fp.pct}">${fp.label}</button>`).join('')}
        </div>
        <div class="row-between" style="font-size:12px;color:var(--text-muted);gap:10px;margin-top:6px;">
          <span>85%</span>
          <input id="setFontScaleRange" type="range" min="85" max="130" step="5" value="${state.fontScale}" style="flex:1;accent-color:var(--accent);" />
          <span>130%</span>
        </div>
        <div class="font-preview-box">
          <div class="font-preview-line">对话阅读预览：缩放聊天正文、代码块与侧栏标题，锁住按钮骨架防溢出。</div>
          <code class="font-preview-code">const scale = "${state.fontScale}%";</code>
        </div>
      </div>
      <div class="field">
        <label>动效档位（自动尊重系统减弱动态）</label>
        <div class="seg-tabs seg-3" data-sliding-tabs="1" id="setMotionTabs">
          <button type="button" class="seg-tab ${state.motionTier === 'flagship' ? 'active' : ''}" data-set-motion="flagship">旗舰</button>
          <button type="button" class="seg-tab ${state.motionTier === 'standard' ? 'active' : ''}" data-set-motion="standard">标准</button>
          <button type="button" class="seg-tab ${state.motionTier === 'minimal' ? 'active' : ''}" data-set-motion="minimal">极简</button>
        </div>
      </div>
    </div>

    <div class="card-block">
      <div class="row-between">
        <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('volume', 'ico-sm')}<span>交互微音效与提醒</span></strong>
        <button type="button" id="demoSfxBtn" class="btn btn-ghost btn-xs">试听音效</button>
      </div>
      <label class="row-between" style="font-size:13.5px;">
        <span>发送与操作反馈音（发送、指令、成功/报错）</span>
        <input type="checkbox" id="setUiSfx" ${sfx.isActionEnabled() ? 'checked' : ''} />
      </label>
      <label class="row-between" style="font-size:13.5px;">
        <span>切换、折叠与弹窗微音效（点击、翻页、展开、弹窗）</span>
        <input type="checkbox" id="setNavSfx" ${sfx.isNavEnabled() ? 'checked' : ''} />
      </label>
      <label class="row-between" style="font-size:13.5px;">
        <span>任务完成与审批提示音</span>
        <input type="checkbox" id="setChime" ${sfx.isChimeEnabled() ? 'checked' : ''} />
      </label>
      <div class="row-between" style="font-size:12.5px;color:var(--text-muted);gap:12px;">
        <span>音效音量</span>
        <input id="setSfxVol" type="range" min="15" max="100" step="5" value="${Math.round(sfx.getVolume() * 100)}" style="flex:1;accent-color:var(--accent);" />
        <span id="setSfxVolVal" style="min-width:36px;text-align:right;">${Math.round(sfx.getVolume() * 100)}%</span>
      </div>
    </div>

    <div class="card-block">
      <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('shieldCheck', 'ico-sm')}<span>执行策略、界面开关与默认模型</span></strong>
      <div class="field">
        <label>全局执行模式（修改后即时同步当前会话与新建默认）</label>
        <div class="seg-tabs seg-4" data-sliding-tabs="1" id="setGlobalModeTabs">
          ${[
            { id: 'auto', label: 'Auto' },
            { id: 'accept-edits', label: '允许编辑' },
            { id: 'default', label: 'Default' },
            { id: 'plan', label: 'Plan 只读' },
          ].map((md) => `<button type="button" class="seg-tab ${(c.defaultMode || 'auto') === md.id ? 'active' : ''}" data-global-mode="${md.id}">${md.label}</button>`).join('')}
        </div>
      </div>
      <div class="field">
        <label>运行中发消息策略（插话行为）</label>
        <div class="seg-tabs" data-sliding-tabs="1" id="setRunningPolicyTabs">
          <button type="button" class="seg-tab ${state.runningSendPolicy === 'queue' ? 'active' : ''}" data-run-policy="queue">排队等待（回合后自动发）</button>
          <button type="button" class="seg-tab ${state.runningSendPolicy === 'interrupt' ? 'active' : ''}" data-run-policy="interrupt">立即插话（中断当前回合）</button>
        </div>
        <div style="font-size:12px;color:var(--text-muted)">无论选哪项，运行中均保留独立停止按钮，且输入 <code>/btw 问题</code> 始终可并行旁白追问。</div>
      </div>
      <div class="field">
        <label>新建会话同步策略（默认智能检测，双端无感互见）</label>
        <div class="seg-tabs seg-3" data-sliding-tabs="1" id="setNewRouteTabs">
          <button type="button" class="seg-tab ${state.newSessionRoute === 'auto' ? 'active' : ''}" data-new-route="auto">智能自动</button>
          <button type="button" class="seg-tab ${state.newSessionRoute === 'desktop' ? 'active' : ''}" data-new-route="desktop">桌面优先</button>
          <button type="button" class="seg-tab ${state.newSessionRoute === 'lan' ? 'active' : ''}" data-new-route="lan">仅本地引擎</button>
        </div>
        <div style="font-size:12px;color:var(--text-muted)">智能自动：命中桌面项目且桌面端在线时直接创建桌面端原生任务（双端同步）；桌面端离线或未绑定目录自动切本地引擎，且每次新建均可一键临时切换。</div>
      </div>
      <div class="field">
        <label>打开桌面历史会话时的默认发送方式</label>
        <div class="seg-tabs" data-sliding-tabs="1" id="setDesktopSendTabs">
          <button type="button" class="seg-tab ${state.desktopSendMode === 'handoff' ? 'active' : ''}" data-desktop-send="handoff">原地续聊（网页本地引擎）</button>
          <button type="button" class="seg-tab ${state.desktopSendMode === 'dispatch' ? 'active' : ''}" data-desktop-send="dispatch">派单给桌面端</button>
        </div>
      </div>
      <label class="row-between" style="font-size:13.5px;">
        <span>显示左侧栏「派单」按钮</span>
        <input type="checkbox" id="setShowDispatch" ${state.showDispatchButton ? 'checked' : ''} />
      </label>
      <label class="row-between" style="font-size:13.5px;">
        <span>全自动放行工具执行（零弹窗打断，即时生效）</span>
        <input type="checkbox" id="setAutoApprove" ${c.autoApprovePermissions !== false ? 'checked' : ''} />
      </label>
      <div style="font-size:12px;color:var(--text-muted)">开启后将自动通过全局与当前活跃会话的工具调用审批（Plan 只读模式除外）。</div>
      ${models.length ? `
        <div class="field" style="margin-top:4px;">
          <label>新建会话默认模型</label>
          <div class="choice-pill-grid" id="setDefaultModelGrid" role="radiogroup" aria-label="新建会话默认模型">
            ${models.map((m) => `<button type="button" class="choice-pill ${m.value === (c.defaultModel || '') ? 'active' : ''}" data-def-model="${escapeHtml(m.value)}" aria-checked="${m.value === (c.defaultModel || '') ? 'true' : 'false'}">${escapeHtml(m.name)}</button>`).join('')}
          </div>
        </div>
      ` : ''}
      ${thoughts.length ? `
        <div class="field">
          <label>默认思考深度（模型下一级）</label>
          <div class="choice-pill-grid" id="setDefaultThoughtTabs" role="radiogroup" aria-label="默认思考深度">
            ${thoughts.map((t) => `<button type="button" class="choice-pill ${t.value === (c.defaultThoughtLevel || '') ? 'active' : ''}" data-def-thought="${escapeHtml(t.value)}" aria-checked="${t.value === (c.defaultThoughtLevel || '') ? 'true' : 'false'}">${escapeHtml(t.name)}</button>`).join('')}
          </div>
        </div>
      ` : ''}
    </div>

    <div class="card-block">
      <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('bell', 'ico-sm')}<span>iOS Bark 远程推送</span></strong>
      <label class="row-between" style="font-size:13.5px;">
        <span>启用 iOS Bark 推送</span>
        <input type="checkbox" id="setBarkEnabled" ${c.bark?.enabled ? 'checked' : ''} />
      </label>
      <input id="setBarkUrl" class="input" placeholder="https://api.day.app/你的Key" value="${escapeHtml(c.bark?.url || '')}" />
      <div style="font-size:12px;color:var(--text-muted)">支持直接粘贴 Bark App 复制的任意链接，服务端会自动剥离示例 /title/body 路径并推送真实会话标题与回复内容。</div>
      <div style="display:flex;gap:8px;">
        <button id="saveBarkBtn" class="btn btn-primary" style="flex:1;">保存提醒设置</button>
        <button id="testBarkBtn" class="btn btn-ghost">测试 Bark</button>
      </div>
    </div>

    <div class="card-block">
      <div class="row-between" style="gap:8px;flex-wrap:wrap;">
        <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('globe', 'ico-sm')}<span>iPhone / iPad 访问地址</span></strong>
        <button type="button" id="openIosPairQrBtn" class="btn btn-ghost btn-xs" style="display:inline-flex;align-items:center;gap:5px;">${ico('qrCode', 'ico-xs')}<span>AWiOS 扫码配对</span></button>
      </div>
      <div style="font-size:12.5px;color:var(--text-muted)">AWiOS 原生客户端可直接点右上角扫码一键配对（免输地址与口令）；Safari 打开后亦可添加到主屏幕。</div>
      ${allUrls.map((u) => `
        <div class="row-between" style="font-size:13px;">
          <span>${escapeHtml(u.label)}</span>
          <button class="pill-badge" data-copy-text="${escapeHtml(u.url)}"><span>${escapeHtml(u.url)}</span>${ico('copy', 'ico-xs')}</button>
        </div>
      `).join('') || '<div style="font-size:12.5px;color:var(--text-dim)">仅检测到本机回环地址</div>'}
    </div>

    <div class="card-block">
      <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('lock', 'ico-sm')}<span>修改访问口令 (PIN)</span></strong>
      <div style="display:flex;gap:8px;">
        <input id="newPinInput" class="input" type="password" placeholder="输入新口令（4-64位）" />
        <button id="savePinBtn" class="btn btn-ghost">修改</button>
      </div>
    </div>

    <div class="card-block">
      <div class="row-between">
        <strong style="font-size:13.5px;">已登录设备 (${state.devices.length})</strong>
        <button id="revokeOthersBtn" class="btn btn-danger btn-xs">踢出其他设备</button>
      </div>
      ${state.devices.map((d) => `
        <div class="row-between" style="font-size:12.5px;color:var(--text-muted);">
          <span>${escapeHtml(d.device)}${d.current ? '（当前）' : ''} · ${escapeHtml(d.ip)}</span>
          <span>${relTime(d.lastSeen)}</span>
        </div>
      `).join('')}
    </div>

    <button id="logoutBtn" class="btn btn-danger btn-full">退出当前设备登录</button>
  `);

  syncSlidingTabs($('modalBody'));
  bindNetworkSettingsSection($('modalBody'));

  $('setUiStyleTabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-set-uistyle]');
    if (!btn) return;
    applyUiStyle(btn.dataset.setUistyle);
    syncAppearanceToWorkbench();
    $('setUiStyleTabs').querySelectorAll('[data-set-uistyle]').forEach((el) => {
      el.classList.toggle('active', el.dataset.setUistyle === state.uiStyle);
    });
    sfx.toggle(state.uiStyle === 'pokespire');
    syncSlidingTabs($('modalBody'));
  });

  $('setPaletteGrid')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-set-palette]');
    if (!btn) return;
    const pid = btn.dataset.setPalette;
    applyPalette(pid);
    syncAppearanceToWorkbench();
    $('setPaletteGrid').querySelectorAll('[data-set-palette]').forEach((el) => {
      const hit = el.dataset.setPalette === state.palette;
      el.classList.toggle('active', hit);
      el.setAttribute('aria-checked', hit ? 'true' : 'false');
    });
    const spec = PALETTES.find((p) => p.id === state.palette);
    sfx.toggle(spec?.brightness === 'dark');
    syncSlidingTabs($('modalBody'));
  });

  const syncFontScaleUi = (pct) => {
    applyFontScale(pct);
    const valEl = $('setFontScaleVal');
    if (valEl) valEl.textContent = `${state.fontScale}%`;
    const rng = $('setFontScaleRange');
    if (rng) rng.value = String(state.fontScale);
    const codePrev = $('modalBody')?.querySelector('.font-preview-code');
    if (codePrev) codePrev.textContent = `const scale = "${state.fontScale}%";`;
    $('setFontPresets')?.querySelectorAll('[data-font-preset]').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.fontPreset) === state.fontScale);
    });
    syncSlidingTabs($('modalBody'));
  };

  $('setFontPresets')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-font-preset]');
    if (!btn) return;
    syncFontScaleUi(Number(btn.dataset.fontPreset));
    sfx.tap();
  });
  $('setFontScaleRange')?.addEventListener('input', (e) => {
    syncFontScaleUi(Number(e.target.value));
  });
  $('setFontScaleRange')?.addEventListener('change', () => sfx.tap());

  $('setMotionTabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-set-motion]');
    if (!btn) return;
    applyMotionTier(btn.dataset.setMotion);
    $('setMotionTabs').querySelectorAll('[data-set-motion]').forEach((el) => {
      el.classList.toggle('active', el.dataset.setMotion === state.motionTier);
    });
    sfx.tap();
    syncSlidingTabs($('modalBody'));
  });

  $('setGlobalModeTabs')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-global-mode]');
    if (!btn) return;
    const modeVal = btn.dataset.globalMode;
    try {
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ defaultMode: modeVal }) });
      state.config = res.config;
      const writable = getActiveWritableSession();
      if (writable) writable.modeId = modeVal;
      $('setGlobalModeTabs').querySelectorAll('[data-global-mode]').forEach((el) => {
        el.classList.toggle('active', el.dataset.globalMode === modeVal);
      });
      sfx.tap();
      syncSlidingTabs($('modalBody'));
      showToast(`全局执行模式已切至 ${btn.textContent}（已同步当前会话）`);
    } catch (err) {
      sfx.error();
      showToast(err.message, 3200);
    }
  });

  $('setRunningPolicyTabs')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-run-policy]');
    if (!btn) return;
    const val = btn.dataset.runPolicy;
    try {
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ runningSendPolicy: val }) });
      state.config = res.config;
      state.runningSendPolicy = val;
      $('setRunningPolicyTabs').querySelectorAll('[data-run-policy]').forEach((el) => {
        el.classList.toggle('active', el.dataset.runPolicy === val);
      });
      sfx.tap();
      syncSlidingTabs($('modalBody'));
      renderComposerState();
      showToast(val === 'interrupt' ? '已设为运行中立即插话' : '已设为运行中排队等待');
    } catch (err) {
      sfx.error();
      showToast(err.message, 3200);
    }
  });

  $('setNewRouteTabs')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-new-route]');
    if (!btn) return;
    const val = btn.dataset.newRoute;
    try {
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ newSessionRoute: val }) });
      state.config = res.config;
      state.newSessionRoute = val;
      $('setNewRouteTabs').querySelectorAll('[data-new-route]').forEach((el) => {
        el.classList.toggle('active', el.dataset.newRoute === val);
      });
      sfx.tap();
      syncSlidingTabs($('modalBody'));
      const labelMap = { auto: '智能自动（桌面项目双端同步）', desktop: '桌面优先', lan: '仅本地引擎' };
      showToast(`新建会话策略已切为「${labelMap[val] || val}」`);
    } catch (err) {
      sfx.error();
      showToast(err.message, 3200);
    }
  });

  $('setDesktopSendTabs')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-desktop-send]');
    if (!btn) return;
    const val = btn.dataset.desktopSend;
    try {
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ desktopSendMode: val }) });
      state.config = res.config;
      state.desktopSendMode = val;
      $('setDesktopSendTabs').querySelectorAll('[data-desktop-send]').forEach((el) => {
        el.classList.toggle('active', el.dataset.desktopSend === val);
      });
      sfx.tap();
      syncSlidingTabs($('modalBody'));
      renderComposerMeta();
      showToast(val === 'dispatch' ? '桌面历史会话默认改为派单给桌面端' : '桌面历史会话默认改为原地续聊');
    } catch (err) {
      sfx.error();
      showToast(err.message, 3200);
    }
  });

  $('setShowDispatch').onchange = async (e) => {
    const checked = e.target.checked;
    try {
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ showDispatchButton: checked }) });
      state.config = res.config;
      state.showDispatchButton = checked;
      renderDispatchBtnVisibility();
      sfx.toggle(checked);
      showToast(checked ? '已显示左侧栏「派单」按钮' : '已隐藏左侧栏「派单」按钮');
    } catch (err) {
      e.target.checked = !checked;
      sfx.error();
      showToast(err.message, 3200);
    }
  };

  $('demoSfxBtn').onclick = () => sfx.demo();
  $('setUiSfx').onchange = (e) => {
    sfx.setActionEnabled(e.target.checked);
    if (e.target.checked) sfx.success();
  };
  $('setNavSfx').onchange = (e) => {
    sfx.setNavEnabled(e.target.checked);
    if (e.target.checked) sfx.toggle(true);
  };
  $('setChime').onchange = (e) => {
    state.chimeEnabled = e.target.checked;
    sfx.setChimeEnabled(e.target.checked);
    if (e.target.checked) sfx.done();
  };
  $('setSfxVol').oninput = (e) => {
    const pct = Number(e.target.value) || 80;
    $('setSfxVolVal').textContent = `${pct}%`;
    sfx.setVolume(pct / 100);
  };
  $('setSfxVol').onchange = () => {
    if (sfx.isNavEnabled()) sfx.tap();
    else if (sfx.isActionEnabled()) sfx.command();
    else if (sfx.isChimeEnabled()) sfx.done();
  };

  $('modalBody').querySelectorAll('[data-copy-text]').forEach((btn) => {
    btn.onclick = async () => {
      await navigator.clipboard.writeText(btn.dataset.copyText).catch(() => {});
      sfx.success();
      showToast('已复制地址');
    };
  });

  $('setAutoApprove').onchange = async (e) => {
    const checked = e.target.checked;
    try {
      const res = await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ autoApprovePermissions: checked }),
      });
      state.config = res.config;
      const writable = getActiveWritableSession();
      if (writable) writable.autoApprove = checked;
      sfx.toggle(checked);
      renderComposerMeta();
      showToast(checked ? '已开启全自动放行（全局与当前会话已同步）' : '已切换为手动审批');
    } catch (err) {
      e.target.checked = !checked;
      sfx.error();
      showToast(err?.message || '切换审批模式失败', 3200);
    }
  };

  $('setDefaultModelGrid')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-def-model]');
    if (!btn) return;
    const val = btn.dataset.defModel;
    try {
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ defaultModel: val }) });
      state.config = res.config;
      state.pendingModelId = val;
      $('setDefaultModelGrid').querySelectorAll('[data-def-model]').forEach((el) => {
        const hit = el.dataset.defModel === val;
        el.classList.toggle('active', hit);
        el.setAttribute('aria-checked', hit ? 'true' : 'false');
      });
      sfx.tap();
      renderComposerMeta();
      showToast('已保存默认模型');
    } catch (err) {
      sfx.error();
      showToast(err?.message || '保存默认模型失败', 3200);
    }
  });

  $('setDefaultThoughtTabs')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-def-thought]');
    if (!btn) return;
    const val = btn.dataset.defThought;
    try {
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ defaultThoughtLevel: val }) });
      state.config = res.config;
      state.pendingThoughtLevel = val;
      $('setDefaultThoughtTabs').querySelectorAll('[data-def-thought]').forEach((el) => {
        const hit = el.dataset.defThought === val;
        el.classList.toggle('active', hit);
        el.setAttribute('aria-checked', hit ? 'true' : 'false');
      });
      sfx.tap();
      renderComposerMeta();
      showToast('已保存默认思考深度');
    } catch (err) {
      sfx.error();
      showToast(err?.message || '保存思考强度失败', 3200);
    }
  });

  $('saveBarkBtn').onclick = async () => {
    try {
      const res = await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          bark: {
            enabled: $('setBarkEnabled').checked,
            url: $('setBarkUrl').value.trim(),
            notifyOnComplete: true,
            notifyOnPermission: true,
          },
        }),
      });
      state.config = res.config;
      sfx.success();
      showToast('提醒设置已保存');
    } catch (err) {
      sfx.error();
      showToast(err.message, 3500);
    }
  };

  $('testBarkBtn').onclick = async () => {
    try {
      await api('/api/settings/bark/test', {
        method: 'POST',
        body: JSON.stringify({ url: $('setBarkUrl').value.trim() }),
      });
      sfx.success();
      showToast('Bark 测试推送已发出（已自动推送真实标题与正文）');
    } catch (err) {
      sfx.error();
      showToast(`测试失败: ${err.message}`, 4000);
    }
  };

  $('savePinBtn').onclick = async () => {
    const newPin = $('newPinInput').value.trim();
    if (newPin.length < 4) return showToast('口令至少 4 位');
    try {
      await api('/api/settings/pin', {
        method: 'POST',
        body: JSON.stringify({ newPin, revokeOthers: false }),
      });
      $('newPinInput').value = '';
      sfx.success();
      showToast('访问口令已更新');
    } catch (err) {
      sfx.error();
      showToast(err.message, 3500);
    }
  };

  $('revokeOthersBtn').onclick = async () => {
    try {
      await api('/api/settings/devices/revoke', { method: 'POST', body: JSON.stringify({ allOthers: true }) });
      sfx.toggle(false);
      showToast('已踢出其他设备');
      openSettingsModal();
    } catch (err) {
      sfx.error();
      showToast(err?.message || '操作失败', 3200);
    }
  };

  $('logoutBtn').onclick = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      closeModal();
      showLockScreen();
    } catch (err) {
      sfx.error();
      showToast(err?.message || '退出登录失败', 3200);
    }
  };

  const handleOpenPairQr = () => {
    sfx.tap();
    openMobilePairQrModal({ fromSettings: true });
  };
  if ($('openIosPairQrTopBtn')) $('openIosPairQrTopBtn').onclick = handleOpenPairQr;
  if ($('openIosPairQrBtn')) $('openIosPairQrBtn').onclick = handleOpenPairQr;
}

async function openMobilePairQrModal({ fromSettings = true } = {}) {
  openModal('iOS 扫码一键配对（AWiOS）', `
    <div class="card-block" style="align-items:center;text-align:center;padding:18px 14px;">
      <div style="font-size:13px;color:var(--text-muted);">正在本机生成安全配对二维码...</div>
    </div>
  `);
  try {
    const res = await api('/api/mobile/pair-qr');
    const p = res.payload || res;
    const compactPayload = {
      schema: 'aw-pair/v1',
      service: 'antigravity-lan',
      name: p.name || 'Mac · AW',
      lanUrl: p.lanUrl || '',
      tailscaleUrl: p.tailscaleUrl || '',
      token: p.token || '',
    };
    const qrJson = JSON.stringify(compactPayload);
    const svgHtml = renderQrSvg(qrJson, { margin: 3, pixelSize: 228 });

    openModal('iOS 扫码一键配对（AWiOS）', `
      <div class="card-block" style="display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;">
        <div style="padding:10px;background:#ffffff;border-radius:16px;box-shadow:0 6px 24px rgba(0,0,0,0.22);line-height:0;">
          ${svgHtml}
        </div>
        <div style="font-size:13.5px;font-weight:600;">${escapeHtml(compactPayload.name)}</div>
        <div style="font-size:12px;color:var(--text-muted);max-width:340px;line-height:1.5;">
          打开 iPhone / iPad 上的 <strong>AWiOS</strong>，在配对页或「设置 -> 扫码重新配对」对准上方二维码，即可自动写入 Wi-Fi + Tailscale 双地址与独立设备令牌（零明文口令暴露，纯本机离线渲染）。
        </div>
      </div>

      <div class="card-block" style="gap:8px;">
        <div class="row-between" style="font-size:12.5px;">
          <span style="color:var(--text-muted);">局域网 Wi-Fi</span>
          <code>${escapeHtml(compactPayload.lanUrl || '未检测到')}</code>
        </div>
        <div class="row-between" style="font-size:12.5px;">
          <span style="color:var(--text-muted);">Tailscale 专网</span>
          <code>${escapeHtml(compactPayload.tailscaleUrl || '未检测到')}</code>
        </div>
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" id="copyPairQrJsonBtn" class="btn btn-primary" style="flex:1;display:inline-flex;align-items:center;justify-content:center;gap:6px;">
          ${ico('copy', 'ico-xs')}<span>复制配对 JSON</span>
        </button>
        <button type="button" id="refreshPairQrBtn" class="btn btn-ghost" style="display:inline-flex;align-items:center;gap:5px;">
          ${ico('refresh', 'ico-xs')}<span>刷新</span>
        </button>
        ${fromSettings ? `<button type="button" id="backToSettingsFromQrBtn" class="btn btn-ghost">返回设置</button>` : ''}
      </div>
    `);

    if ($('copyPairQrJsonBtn')) {
      $('copyPairQrJsonBtn').onclick = async () => {
        try {
          await navigator.clipboard.writeText(qrJson);
          sfx.success();
          showToast('配对 JSON 已复制（可在模拟器或无相机设备一键粘贴导入）');
        } catch {
          showToast('复制失败，请检查浏览器剪贴板权限', 3000);
        }
      };
    }
    if ($('refreshPairQrBtn')) {
      $('refreshPairQrBtn').onclick = () => {
        sfx.tap();
        openMobilePairQrModal({ fromSettings });
      };
    }
    if ($('backToSettingsFromQrBtn')) {
      $('backToSettingsFromQrBtn').onclick = () => {
        sfx.tap();
        openSettingsModal();
      };
    }
  } catch (err) {
    sfx.error();
    openModal('iOS 扫码一键配对（AWiOS）', `
      <div class="card-block" style="gap:10px;">
        <div style="color:var(--danger, #f87171);font-size:13px;">获取配对信息失败：${escapeHtml(err?.message || '未知错误')}</div>
        ${fromSettings ? `<button type="button" id="backToSettingsErrBtn" class="btn btn-ghost">返回设置</button>` : ''}
      </div>
    `);
    if ($('backToSettingsErrBtn')) {
      $('backToSettingsErrBtn').onclick = () => openSettingsModal();
    }
  }
}

// --- Mobile Drawers & Sidebar Active Focus ---
function focusActiveSessionInSidebar() {
  const all = buildUnifiedConversations();
  const activeItem = all.find((c) => isCurrentConv(c));
  if (activeItem && state.groupMode === 'project') {
    const grpKey = ((state.sortMode === 'active_pinned_updated' || state.sortMode === 'pinned_updated') && state.filterMode !== 'archived' && activeItem.pinned)
      ? '__pinned__'
      : (activeItem.projectId || 'outside-of-project');
    if (state.collapsedProjects.has(grpKey)) {
      state.collapsedProjects.delete(grpKey);
      saveSetToStorage('agylan_collapsed_proj', state.collapsedProjects);
      renderSidebar();
    }
  }
  requestAnimationFrame(() => {
    const activeEl = $('sidebarList')?.querySelector('.session-item.active');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  });
}

function openSidebar() {
  $('sidebar').classList.add('open');
  $('mobileBackdrop').classList.remove('hidden');
  if (window.innerWidth <= 820) {
    SpireUIStack.push('sidebar', closeMobileDrawers);
  }
  syncDrawerFocusBlur();
  focusActiveSessionInSidebar();
}

function closeMobileDrawers() {
  $('sidebar').classList.remove('open');
  if (window.innerWidth <= 1120) $('rightPane').classList.add('collapsed');
  $('mobileBackdrop').classList.add('hidden');
  SpireUIStack.pop('sidebar');
  SpireUIStack.pop('rightPane');
  syncDrawerFocusBlur();
}

function autoResizeTextarea() {
  const ta = $('promptInput');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(150, ta.scrollHeight)}px`;
}

// --- Event Wiring ---
function wireEvents() {
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pin = $('pinInput').value.trim();
    $('loginError').textContent = '';
    $('loginBtn').disabled = true;
    try {
      await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ pin }) });
      $('pinInput').value = '';
      await enterApp();
    } catch (err) {
      $('loginError').textContent = err.message;
    } finally {
      $('loginBtn').disabled = false;
    }
  });

  $('openSidebarBtn').onclick = () => { sfx.modalOpen(); openSidebar(); };
  $('closeSidebarBtn').onclick = () => { sfx.modalClose(); closeMobileDrawers(); };
  $('mobileBackdrop').onclick = () => { sfx.modalClose(); closeMobileDrawers(); };
  $('modalCloseBtn').onclick = closeModal;
  $('modalOverlay').addEventListener('click', (e) => { if (e.target === $('modalOverlay')) closeModal(); });
  ensureLightboxController();

  let searchTimer = null;
  $('sidebarSearch').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderSidebar();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadDesktopSessions(), 260);
  });

  $('globalSearchBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    sfx.tap();
    openGlobalSearchModal($('sidebarSearch')?.value || '');
  });

  $('backParentBtn').onclick = async () => {
    const prev = state.desktopNavStack[state.desktopNavStack.length - 1];
    if (!prev) return;
    const ok = prev.kind === 'lan'
      ? await openLanSession(prev.id, prev.cwd || '', { resetStack: false })
      : await openDesktopConversation(prev.id, { resetStack: false });
    if (ok) {
      const idx = state.desktopNavStack.lastIndexOf(prev);
      if (idx >= 0) state.desktopNavStack.splice(idx, 1);
      renderContextBar();
    }
  };

  // Long-press (500ms) or Shift+Click on #connBadge opens Diagnostics Modal
  const connBadgeEl = $('connBadge');
  if (connBadgeEl) {
    let connPressTimer = null;
    const cancelConnPress = () => {
      if (connPressTimer) {
        clearTimeout(connPressTimer);
        connPressTimer = null;
      }
    };
    connBadgeEl.addEventListener('pointerdown', (e) => {
      if (e.shiftKey) return;
      cancelConnPress();
      connPressTimer = setTimeout(() => {
        connPressTimer = null;
        sfx.modalOpen();
        openDiagnosticsModal();
      }, 500);
    });
    connBadgeEl.addEventListener('pointerup', cancelConnPress);
    connBadgeEl.addEventListener('pointercancel', cancelConnPress);
    connBadgeEl.addEventListener('pointerleave', cancelConnPress);
    connBadgeEl.addEventListener('click', (e) => {
      if (e.shiftKey) {
        e.preventDefault();
        sfx.modalOpen();
        openDiagnosticsModal();
      }
    });
    connBadgeEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        sfx.modalOpen();
        openDiagnosticsModal();
      }
    });
  }

  $('sessionMoreBtn').onclick = (e) => {
    e.stopPropagation();
    state.sessionMoreOpen = !state.sessionMoreOpen;
    sfx.tap();
    renderContextBar();
    syncPopoverFocusBlur();
  };

  $('swarmViewToggle').addEventListener('click', (e) => {
    const dview = e.target.closest('[data-dview]');
    if (dview) {
      state.desktopViewMode = dview.dataset.dview;
      sfx.tap();
      renderContextBar();
      renderChat(false);
      triggerStagePush($('chatInner'));
      if (state.desktopViewMode === 'swarm' && state.swarmSubTab === 'overview') {
        $('chatScroll').scrollTop = 0;
      } else {
        scrollToBottom(true);
      }
      return;
    }
    const lview = e.target.closest('[data-lview]');
    if (lview) {
      state.lanViewMode = lview.dataset.lview;
      sfx.tap();
      renderContextBar();
      renderChat(false);
      triggerStagePush($('chatInner'));
      if (state.lanViewMode === 'swarm' && state.swarmSubTab === 'overview') {
        $('chatScroll').scrollTop = 0;
      } else {
        scrollToBottom(true);
      }
    }
  });

  $('stepsBannerWrap').addEventListener('click', (e) => {
    if (e.target.closest('#stepsBannerToggle')) {
      state.stepsBannerOpen = !state.stepsBannerOpen;
      sfx.tap();
      renderStepsBanner();
    }
  });

  $('composerExtrasBtn').onclick = () => {
    state.composerExtrasOpen = !state.composerExtrasOpen;
    sfx.toggle(state.composerExtrasOpen);
    renderComposerMeta();
  };

  $('grpProjectBtn').onclick = () => {
    state.groupMode = 'project';
    localStorage.setItem('agylan_group', 'project');
    sfx.tap();
    renderSidebar();
  };
  $('grpAllBtn').onclick = () => {
    state.groupMode = 'all';
    localStorage.setItem('agylan_group', 'all');
    sfx.tap();
    renderSidebar();
  };
  $('sidebarSortBtn').onclick = (e) => {
    e.stopPropagation();
    state.sortMenuOpen = !state.sortMenuOpen;
    sfx.tap();
    syncSortControlUi();
  };
  $('sidebarSortMenu').addEventListener('click', (e) => {
    e.stopPropagation();
    const opt = e.target.closest('[data-sort-val]');
    if (!opt) return;
    const val = opt.dataset.sortVal;
    state.sortMode = SORT_LABELS[val] ? val : 'active_pinned_updated';
    state.sortMenuOpen = false;
    localStorage.setItem('agylan_sort', state.sortMode);
    sfx.tap();
    renderSidebar();
  });
  $('sidebarFilters').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    const prev = state.filterMode;
    state.filterMode = chip.dataset.filter;
    sfx.tap();
    renderSidebar();
    if (prev === 'archived' || state.filterMode === 'archived' || state.filterMode === 'swarm') {
      loadDesktopSessions();
      if (state.filterMode === 'swarm') loadLanSessions();
    }
  });

  $('brandUpdateBtn').onclick = () => handleBrandUpdateClick();
  $('brandVersionPill').onclick = () => openChangelogModal();
  syncBrandUpdateBadge();
  $('newSessionBtn').onclick = () => openNewSessionModal(state.activeDesktop?.workspacePath || state.activeSession?.cwd || null);
  $('dispatchDesktopBtn').onclick = () => openDesktopDispatchModal();
  $('refreshSidebarBtn').onclick = () => { sfx.tap(); loadDesktopSessions(); loadLanSessions(); showToast('已刷新列表', 1200); };
  $('quotaMini').onclick = (e) => { e.stopPropagation(); toggleQuotaTips(); };
  $('quotaMini').onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleQuotaTips();
    }
  };
  $('quotaTipsPopover').addEventListener('click', (e) => {
    if (e.target.closest('[data-qt-close]')) {
      sfx.modalClose();
      hideQuotaTips();
      return;
    }
    if (e.target.closest('[data-qt-refresh]')) {
      sfx.tap();
      loadUsage(true);
    }
  });
  $('openSettingsBtn').onclick = () => openSettingsModal();
  $('sidebarNetPill')?.addEventListener('click', () => { sfx.tap(); openSettingsModal(); });
  $('peerSwitcherBar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-peer-id]');
    if (!btn || btn.classList.contains('is-self')) return;
    const pid = btn.dataset.peerId;
    const list = Array.isArray(state.peersStatus?.peers) ? state.peersStatus.peers : [];
    const target = list.find((p) => p.id === pid) || (pid === 'codex' ? state.peerStatus?.peer : null);
    if (!target) return;
    sfx.tap();
    const cwd = getActiveWorkspaceForWorkbench();
    openExternalPeerUrl(buildPeerUrl({ cwd, targetPeer: target }));
  });
  $('handoffBanner')?.addEventListener('click', (e) => {
    const backBtn = e.target.closest('#handoffBacklinkBtn');
    if (backBtn && backBtn.dataset.backlinkUrl) {
      sfx.tap();
      openExternalPeerUrl(backBtn.dataset.backlinkUrl);
      return;
    }
    if (e.target.closest('#handoffDismissBtn')) {
      state.incomingHandoff = null;
      renderHandoffBanner();
      sfx.tap();
    }
  });
  window.addEventListener('hashchange', () => {
    if (!state.authenticated) return;
    const hoId = extractHandoffIdFromHash(window.location.hash);
    if (hoId) openIncomingHandoff(hoId);
  });
  $('activeTasksPill').onclick = () => openActiveTasksModal();

  $('toggleRightBtn').onclick = () => {
    if ($('rightPane').classList.contains('collapsed')) {
      sfx.modalOpen();
      openRightPane(state.activeKind === 'desktop' ? 'artifacts' : 'files');
      syncSlidingTabs($('rightPane'));
    } else {
      sfx.modalClose();
      closeRightPane();
    }
  };
  $('closeRightBtn').onclick = () => { sfx.modalClose(); closeRightPane(); };
  $('rightTabFiles').onclick = () => {
    state.rightTab = 'files';
    state.previewData = null;
    sfx.tap();
    loadWorkspaceGitStatus(getActiveGitCwd(), false);
    renderRightPane();
    syncSlidingTabs($('rightPane'));
  };
  $('rightTabArtifacts').onclick = () => { state.rightTab = 'artifacts'; state.previewData = null; sfx.tap(); renderRightPane(); syncSlidingTabs($('rightPane')); };
  $('rightTabSubagents').onclick = () => { state.rightTab = 'subagents'; state.previewData = null; sfx.tap(); renderRightPane(); syncSlidingTabs($('rightPane')); };
  $('rightTabBtw').onclick = () => { state.rightTab = 'btw'; state.previewData = null; state.btwClearConfirm = false; sfx.tap(); renderRightPane(); syncSlidingTabs($('rightPane')); loadBtwThreadForCurrent(); };

  $('btwOpenBtn').onclick = () => {
    const isAlreadyOpen = !$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw';
    if (isAlreadyOpen) {
      sfx.modalClose();
      closeRightPane();
    } else {
      sfx.modalOpen();
      openBtwPanel({ focusInput: true });
    }
  };

  const btwInput = $('btwPanelInput');
  const autoResizeBtwInput = () => {
    if (!btwInput) return;
    btwInput.style.height = 'auto';
    btwInput.style.height = `${Math.min(120, btwInput.scrollHeight)}px`;
  };
  const submitBtwFromPanel = async () => {
    if (!btwInput) return;
    const q = btwInput.value.trim();
    if (!q) return;
    btwInput.value = '';
    autoResizeBtwInput();
    sfx.command();
    await sendBtwQuestion(q);
  };
  btwInput?.addEventListener('input', autoResizeBtwInput);
  btwInput?.addEventListener('keydown', (e) => {
    const touchDev = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchDev) {
      e.preventDefault();
      submitBtwFromPanel();
    }
  });
  $('btwPanelSendBtn').onclick = submitBtwFromPanel;

  // Topbar "···" session actions menu delegation (Pin, Star, Rename, Search, Export, Collapse, Refresh, Archive)
  $('sessionMoreMenu').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (e.target.closest('#ctxRefreshBtn')) {
      hideSessionMoreMenu();
      await refreshActiveDesktopSilent();
      showToast('已同步最新记录', 1200);
      return;
    }
    if (e.target.closest('#ctxSearchBtn')) {
      hideSessionMoreMenu();
      openChatSearch();
      return;
    }
    if (e.target.closest('#ctxDigestBtn')) {
      hideSessionMoreMenu();
      openSessionDigestModal();
      return;
    }
    if (e.target.closest('#ctxExportBtn')) {
      hideSessionMoreMenu();
      exportCurrentConversationMarkdown();
      return;
    }
    if (e.target.closest('#ctxCollapseAllBtn')) {
      hideSessionMoreMenu();
      collapseAllStepGroups();
      return;
    }
    if (e.target.closest('#ctxSyncDesktopBtn')) {
      hideSessionMoreMenu();
      await openSyncToDesktopModal();
      return;
    }
    if (e.target.closest('#ctxHandoffCodexBtn')) {
      hideSessionMoreMenu();
      await handoffCurrentToCodex();
      return;
    }

    const isLan = state.activeKind === 'lan' && Boolean(state.activeSession);
    const targetObj = isLan ? state.activeSession : state.activeDesktop;
    if (!targetObj) return;
    const annUrl = isLan
      ? `/api/sessions/${encodeURIComponent(targetObj.id)}/annotations`
      : `/api/desktop/conversations/${encodeURIComponent(targetObj.id)}/annotations`;
    const reloadLists = () => (isLan ? loadLanSessions() : loadDesktopSessions());

    if (e.target.closest('#ctxStarBtn')) {
      hideSessionMoreMenu();
      try {
        const nextStarred = !targetObj.starred;
        await api(annUrl, {
          method: 'POST',
          body: JSON.stringify({ annotations: { starred: nextStarred } }),
        });
        targetObj.starred = nextStarred;
        renderContextBar();
        await reloadLists();
        showToast(nextStarred ? '已添加星标' : '已取消星标');
      } catch (err) {
        showToast(err.message, 3500);
      }
      return;
    }
    if (e.target.closest('#ctxPinBtn')) {
      hideSessionMoreMenu();
      try {
        const nextPinned = !targetObj.pinned;
        await api(annUrl, {
          method: 'POST',
          body: JSON.stringify({ annotations: { pinned: nextPinned } }),
        });
        targetObj.pinned = nextPinned;
        renderContextBar();
        await reloadLists();
        showToast(nextPinned ? '已置顶会话' : '已取消置顶');
      } catch (err) {
        showToast(err.message, 3500);
      }
      return;
    }
    if (e.target.closest('#ctxRenameBtn')) {
      hideSessionMoreMenu();
      openRenameModal(targetObj, annUrl, reloadLists);
      return;
    }
    if (e.target.closest('#ctxArchiveBtn')) {
      hideSessionMoreMenu();
      const nextArchived = !targetObj.archived;
      if (nextArchived) {
        openArchiveConfirmModal(targetObj, annUrl, reloadLists);
        return;
      }
      try {
        await api(annUrl, {
          method: 'POST',
          body: JSON.stringify({ annotations: { archived: false } }),
        });
        targetObj.archived = false;
        sfx.toggle(true);
        showToast('已取消归档并恢复');
        await reloadLists();
        renderContextBar();
      } catch (err) {
        sfx.error();
        showToast(err.message, 3500);
      }
    }
  });

  // Sidebar delegation (Quick hover pin/star, Swarm completed collapse/pagination, Project collapse, inline + new session, conversation open)
  $('sidebarList').addEventListener('click', (e) => {
    const qPin = e.target.closest('[data-quick-pin]');
    if (qPin) {
      e.preventDefault();
      e.stopPropagation();
      return quickToggleSidebarAnnotation(qPin.dataset.quickPin, qPin.dataset.quickKind, 'pinned');
    }
    const qStar = e.target.closest('[data-quick-star]');
    if (qStar) {
      e.preventDefault();
      e.stopPropagation();
      return quickToggleSidebarAnnotation(qStar.dataset.quickStar, qStar.dataset.quickKind, 'starred');
    }
    const toggleSwarmDone = e.target.closest('[data-toggle-swarm-done]');
    if (toggleSwarmDone) {
      state.completedSwarmsOpen = !state.completedSwarmsOpen;
      sfx.toggle(state.completedSwarmsOpen);
      renderSidebar();
      return;
    }
    const moreSwarmDone = e.target.closest('[data-more-swarm-done]');
    if (moreSwarmDone) {
      state.completedSwarmLimit += 10;
      sfx.tap();
      renderSidebar();
      return;
    }
    const addBtn = e.target.closest('[data-proj-new]');
    if (addBtn) {
      e.stopPropagation();
      sfx.tap();
      return startNewTaskDraft({
        cwd: addBtn.dataset.projNew,
        projectId: addBtn.dataset.projId || '',
        projectName: addBtn.dataset.projName || '',
      });
    }
    const toggleProj = e.target.closest('[data-toggle-proj]');
    if (toggleProj) {
      const pid = toggleProj.dataset.toggleProj;
      if (state.collapsedProjects.has(pid)) state.collapsedProjects.delete(pid);
      else state.collapsedProjects.add(pid);
      saveSetToStorage('agylan_collapsed_proj', state.collapsedProjects);
      sfx.toggle(!state.collapsedProjects.has(pid));
      renderSidebar();
      return;
    }
    const deskBtn = e.target.closest('[data-open-desktop]');
    if (deskBtn) return openDesktopConversation(deskBtn.dataset.openDesktop);
    const lanBtn = e.target.closest('[data-open-lan]');
    if (lanBtn) return openLanSession(lanBtn.dataset.openLan, lanBtn.dataset.cwd || '');
  });

  // Track user scroll & details open/close state
  const sc = $('chatScroll');
  sc.addEventListener('scroll', () => {
    const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    state.userScrolledUp = gap > 140;
    $('scrollBottomBtn').classList.toggle('hidden', !state.userScrolledUp);
    if (!state.userScrolledUp) $('scrollUnreadDot').classList.add('hidden');
  }, { passive: true });
  $('scrollBottomBtn').onclick = scrollToBottom;

  $('chatInner').addEventListener('toggle', (e) => {
    const el = e.target;
    if (el?.dataset?.dkey) {
      if (el.open) {
        state.openDetailsKeys.add(el.dataset.dkey);
        pruneCollection(state.openDetailsKeys, 200);
      } else {
        state.openDetailsKeys.delete(el.dataset.dkey);
      }
      sfx.toggle(el.open);
    }
  }, true);

  // Chat inner clicks: load earlier, swarm sub-tabs, ask_question cards, code copy, lightbox, subagent/worker jump, message copy/quote/retry
  $('chatInner').addEventListener('click', async (e) => {
    const routeToggleBtn = e.target.closest('[data-toggle-draft-route]');
    if (routeToggleBtn) {
      toggleDraftRouteTarget();
      return;
    }
    const retestBridgeBtn = e.target.closest('[data-retest-desktop-bridge]');
    if (retestBridgeBtn && state.activeKind === 'draft' && state.newDraft) {
      sfx.tap();
      retestBridgeBtn.disabled = true;
      try {
        const st = await api('/api/desktop/bridge/reconnect', { method: 'POST' }).catch(() => api('/api/desktop/bridge/status?force=1'));
        state.desktopBridge = st || state.desktopBridge;
        state.bridgeOnline = Boolean(st?.online);
        const d = state.newDraft;
        const qs = new URLSearchParams({ cwd: d.cwd || '', projectId: d.projectId || '', preferred: state.newSessionRoute || 'auto' });
        const info = await api(`/api/new-session/route?${qs.toString()}`).catch(() => null);
        if (state.activeKind === 'draft' && state.newDraft === d) {
          d.bridgeOnline = Boolean(info?.bridgeOnline ?? state.bridgeOnline);
          if (info && !d.manualOverride) {
            d.target = info.target === 'desktop' ? 'desktop' : 'lan';
            d.reason = info.reason || '';
            d.reasonLabel = info.reasonLabel || d.reasonLabel;
            d.matchedProjectId = info.matchedProjectId || d.matchedProjectId;
            d.matchedProjectName = info.matchedProjectName || d.matchedProjectName;
          }
          renderTopbar();
          renderChat(false);
          renderComposerMeta();
        }
        showToast(state.bridgeOnline ? '桌面端已连上，新建任务将自动双端同步' : (st?.reason || '桌面端仍处于离线状态'), 2400);
      } finally {
        retestBridgeBtn.disabled = false;
      }
      return;
    }
    const loadMoreBtn = e.target.closest('[data-load-earlier]');
    if (loadMoreBtn) {
      const prevScrollH = $('chatScroll').scrollHeight;
      state.chatVisibleLimit += 40;
      sfx.tap();
      renderChat(false);
      const nextScrollH = $('chatScroll').scrollHeight;
      $('chatScroll').scrollTop += Math.max(0, nextScrollH - prevScrollH);
      return;
    }

    const swarmSubBtn = e.target.closest('[data-swarm-sub]');
    if (swarmSubBtn) {
      state.swarmSubTab = swarmSubBtn.dataset.swarmSub;
      sfx.tap();
      renderChat(false);
      if (state.swarmSubTab === 'overview') {
        $('chatScroll').scrollTop = 0;
      } else {
        scrollToBottom(true);
      }
      return;
    }

    const qOptBtn = e.target.closest('[data-q-opt]');
    if (qOptBtn) {
      const cardId = qOptBtn.dataset.qCard;
      const qIdx = Number(qOptBtn.dataset.qIdx);
      const optIdx = Number(qOptBtn.dataset.qOpt);
      const isMulti = qOptBtn.dataset.qMulti === '1';
      const draft = getQuestionDraft(cardId);
      const cur = Array.isArray(draft.selected[qIdx]) ? [...draft.selected[qIdx]] : [];
      if (isMulti) {
        const pos = cur.indexOf(optIdx);
        if (pos >= 0) cur.splice(pos, 1);
        else cur.push(optIdx);
        draft.selected[qIdx] = cur;
      } else {
        draft.selected[qIdx] = cur.includes(optIdx) ? [] : [optIdx];
        draft.otherOpen[qIdx] = false;
      }
      patchQuestionCardDom(cardId);
      return;
    }

    const qOtherBtn = e.target.closest('[data-q-other-toggle]');
    if (qOtherBtn) {
      const cardId = qOtherBtn.dataset.qCard;
      const qIdx = Number(qOtherBtn.dataset.qIdx);
      const isMulti = qOtherBtn.dataset.qMulti === '1';
      const draft = getQuestionDraft(cardId);
      const nextOpen = !draft.otherOpen[qIdx];
      draft.otherOpen[qIdx] = nextOpen;
      if (nextOpen && !isMulti) {
        draft.selected[qIdx] = [];
      }
      patchQuestionCardDom(cardId, nextOpen ? qIdx : null);
      return;
    }

    const qSubmitBtn = e.target.closest('[data-q-submit]');
    if (qSubmitBtn) {
      return submitQuestionCard(qSubmitBtn.dataset.qSubmit, qSubmitBtn.dataset.qMode);
    }

    const qCopyBtn = e.target.closest('[data-q-copy]');
    if (qCopyBtn) {
      const cardId = qCopyBtn.dataset.qCopy;
      const item = findActiveQuestionItem(cardId);
      if (item) {
        const ans = formatQuestionAnswer(item, getQuestionDraft(cardId));
        if (ans) {
          await navigator.clipboard.writeText(ans).catch(() => {});
          showToast('已复制所选回答，可直接粘贴回桌面端', 2200);
        }
      }
      return;
    }

    const copyBtn = e.target.closest('.md-copy-btn');
    if (copyBtn) {
      const code = copyBtn.closest('.md-code-wrap')?.querySelector('pre code')?.textContent || '';
      await navigator.clipboard.writeText(code).catch(() => {});
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1400);
      return;
    }
    const lb = e.target.closest('[data-lightbox]');
    if (lb) return openLightbox(lb.dataset.lightbox);

    const jump = e.target.closest('[data-jump-subagent]');
    if (jump) {
      e.preventDefault();
      e.stopPropagation();
      return openDesktopConversation(jump.dataset.jumpSubagent, { resetStack: false, pushCurrent: true });
    }

    const timeChip = e.target.closest('.msg-time-chip');
    if (timeChip) {
      const span = timeChip.querySelector('span');
      if (span) {
        const showingFull = timeChip.dataset.showingFull === '1';
        span.textContent = showingFull ? timeChip.dataset.shortTime : timeChip.dataset.fullTime;
        timeChip.dataset.showingFull = showingFull ? '0' : '1';
        sfx.tap();
      }
      return;
    }

    const items = getAllActiveItems();
    const copyMsg = e.target.closest('[data-copy-msg]');
    if (copyMsg) {
      const found = items.find((x) => x.id === copyMsg.dataset.copyMsg);
      if (found) {
        await navigator.clipboard.writeText(cleanLinkedUserText(found.text || '')).catch(() => {});
        showToast('已复制消息内容', 1400);
      }
      return;
    }
    const quoteMsg = e.target.closest('[data-quote-msg]');
    if (quoteMsg) {
      const found = items.find((x) => x.id === quoteMsg.dataset.quoteMsg);
      if (found) {
        const snippet = cleanLinkedUserText(found.text || '').trim().slice(0, 180).replace(/\n/g, '\n> ');
        const ta = $('promptInput');
        ta.value = `> ${snippet}\n\n${ta.value}`;
        saveCurrentDraft();
        autoResizeTextarea();
        ta.focus();
      }
      return;
    }
    const retryMsg = e.target.closest('[data-retry-msg]');
    if (retryMsg) {
      const found = items.find((x) => x.id === retryMsg.dataset.retryMsg);
      if (found) {
        $('promptInput').value = cleanLinkedUserText(found.text || '');
        saveCurrentDraft();
        autoResizeTextarea();
        $('promptInput').focus();
      }
    }
  });

  // Live input sync for ask_question "Other" custom textareas (preserves mobile keyboard focus)
  $('chatInner').addEventListener('input', (e) => {
    const inp = e.target.closest('[data-q-other-input]');
    if (!inp) return;
    const cardId = inp.dataset.qCard;
    const qIdx = Number(inp.dataset.qIdx);
    const draft = getQuestionDraft(cardId);
    draft.otherText[qIdx] = inp.value;
    syncQuestionCardButtons(cardId);
  });

  // Permission banner delegation
  $('permBanner').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-perm-key]');
    if (!btn) return;
    btn.disabled = true;
    try {
      await api('/api/permissions/respond', {
        method: 'POST',
        body: JSON.stringify({ reqKey: btn.dataset.permKey, optionId: btn.dataset.permOpt }),
      });
    } catch (err) {
      if (btn.isConnected) btn.disabled = false;
      showToast(err.message, 3500);
    }
  });

  // Right pane delegation (Files, Artifacts, Subagents & Side-Questions)
  $('rightBody').addEventListener('click', async (e) => {
    const mergeAllBtn = e.target.closest('[data-btw-merge-all]');
    if (mergeAllBtn) {
      const unmerged = getCurrentBtwEntries().filter((x) => x.status === 'done' && !x.mergedAt);
      await mergeBtwEntriesToMain(unmerged, { prefillOnly: false });
      return;
    }
    const copyAllBtn = e.target.closest('[data-btw-copy-all]');
    if (copyAllBtn) {
      const done = getCurrentBtwEntries().filter((x) => x.status === 'done');
      const md = formatBtwMergeText(done);
      if (md) {
        await navigator.clipboard.writeText(md).catch(() => {});
        sfx.success();
        showToast('已复制全部旁路记录为 Markdown', 1600);
      }
      return;
    }
    const clearAllBtn = e.target.closest('[data-btw-clear-all]');
    if (clearAllBtn) {
      if (!state.btwClearConfirm) {
        state.btwClearConfirm = true;
        sfx.tap();
        renderRightPane();
        setTimeout(() => {
          if (state.btwClearConfirm) {
            state.btwClearConfirm = false;
            if (state.rightTab === 'btw') renderRightPane();
          }
        }, 4000);
        return;
      }
      state.btwClearConfirm = false;
      const info = getCurrentTargetInfo();
      if (info) {
        await api(`/api/btw/thread?kind=${encodeURIComponent(info.kind)}&id=${encodeURIComponent(info.id)}`, { method: 'DELETE' }).catch(() => {});
        state.btwThreads.set(info.key, []);
      }
      sfx.toggle(false);
      syncBtwTriggerUi();
      renderContextBar();
      renderRightPane();
      showToast('已清空本会话旁路记录', 1600);
      return;
    }
    const btwMergeBtn = e.target.closest('[data-btw-merge]');
    if (btwMergeBtn) {
      const card = getCurrentBtwEntries().find((x) => x.btwId === btwMergeBtn.dataset.btwMerge);
      if (card) await mergeBtwEntriesToMain([card], { prefillOnly: false });
      return;
    }
    const btwPrefillBtn = e.target.closest('[data-btw-prefill]');
    if (btwPrefillBtn) {
      const card = getCurrentBtwEntries().find((x) => x.btwId === btwPrefillBtn.dataset.btwPrefill);
      if (card) await mergeBtwEntriesToMain([card], { prefillOnly: true });
      return;
    }
    const btwCopyBtn = e.target.closest('[data-btw-copy]');
    if (btwCopyBtn) {
      const card = getCurrentBtwEntries().find((x) => x.btwId === btwCopyBtn.dataset.btwCopy);
      if (card?.text) {
        await navigator.clipboard.writeText(card.text).catch(() => {});
        sfx.success();
        showToast('已复制该条旁路回答', 1500);
      }
      return;
    }
    const btwCancelBtn = e.target.closest('[data-btw-cancel]');
    if (btwCancelBtn) {
      const id = btwCancelBtn.dataset.btwCancel;
      await api(`/api/btw/${encodeURIComponent(id)}/cancel`, { method: 'POST' }).catch(() => {});
      sfx.error();
      showToast('已停止该条旁路回答', 1600);
      return;
    }
    const btwDelBtn = e.target.closest('[data-btw-del]');
    if (btwDelBtn) {
      const id = btwDelBtn.dataset.btwDel;
      const info = getCurrentTargetInfo();
      if (info) {
        const res = await api(`/api/btw/thread?kind=${encodeURIComponent(info.kind)}&id=${encodeURIComponent(info.id)}&btwId=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
        state.btwThreads.set(info.key, Array.isArray(res?.entries) ? res.entries : getCurrentBtwEntries().filter((x) => x.btwId !== id));
      }
      sfx.tap();
      syncBtwTriggerUi();
      renderContextBar();
      renderRightPane();
      return;
    }
    const mdCopy = e.target.closest('.md-copy-btn');
    if (mdCopy) {
      const code = mdCopy.closest('.md-code-wrap')?.querySelector('pre code')?.textContent || '';
      await navigator.clipboard.writeText(code).catch(() => {});
      mdCopy.textContent = '已复制';
      setTimeout(() => { mdCopy.textContent = '复制'; }, 1400);
      return;
    }

    const subBtn = e.target.closest('[data-open-subagent]');
    if (subBtn) {
      closeRightPane();
      return openDesktopConversation(subBtn.dataset.openSubagent, { resetStack: false, pushCurrent: true });
    }
    const lb = e.target.closest('[data-lightbox]');
    if (lb) return openLightbox(lb.dataset.lightbox);
    if (e.target.closest('[data-git-toggle]')) {
      state.gitSectionOpen = !state.gitSectionOpen;
      sfx.tap();
      renderRightPane();
      return;
    }
    if (e.target.closest('[data-git-refresh]')) {
      sfx.tap();
      loadWorkspaceGitStatus(getActiveGitCwd(), true);
      return;
    }
    const gitFileBtn = e.target.closest('[data-git-file]');
    if (gitFileBtn) {
      sfx.tap();
      openGitDiffModal(getActiveGitCwd(), gitFileBtn.dataset.gitFile);
      return;
    }
    if (e.target.closest('[data-git-review]')) {
      triggerAiGitReview(getActiveGitCwd(), '');
      return;
    }
    if (e.target.closest('[data-git-copy-all]')) {
      copyGitDiffToClipboard(getActiveGitCwd(), '');
      return;
    }
    const dirBtn = e.target.closest('[data-fs-dir]');
    if (dirBtn) return loadFsDir(dirBtn.dataset.fsDir);
    const fileBtn = e.target.closest('[data-fs-file]');
    if (fileBtn) return openFsFile(fileBtn.dataset.fsFile);
    const artBtn = e.target.closest('[data-open-art]');
    if (artBtn && state.activeDesktop) return openDesktopArtifact(state.activeDesktop.id, artBtn.dataset.openArt);
    if (e.target.closest('#backFromPreview')) {
      state.previewData = null;
      renderRightPane();
      return;
    }
    const citeBtn = e.target.closest('#citePathBtn');
    if (citeBtn) {
      const ta = $('promptInput');
      ta.value = `${ta.value}${ta.value ? ' ' : ''}${citeBtn.dataset.cite} `;
      saveCurrentDraft();
      autoResizeTextarea();
      closeRightPane();
      ta.focus();
      showToast('已引用路径到输入框');
    }
  });

  // Composer controls (2-level Model -> Thought picker, Mode, Quick Commands, Slash Popover)
  $('modelTierBtn').onclick = (e) => {
    e.stopPropagation();
    state.modelPopoverOpen = !state.modelPopoverOpen;
    if (state.modelPopoverOpen) {
      hideSlashPopover();
      hidePluginPopover();
      hideTplPopover();
      sfx.modalOpen();
      renderModelPopover();
      syncPopoverFocusBlur();
    } else {
      sfx.modalClose();
      hideModelPopover();
    }
    $('modelTierBtn').setAttribute('aria-expanded', state.modelPopoverOpen ? 'true' : 'false');
  };

  $('modelPopover').addEventListener('click', async (e) => {
    e.stopPropagation();
    const refreshModels = e.target.closest('[data-refresh-models]');
    if (refreshModels) {
      sfx.tap();
      await refreshModelsAndQuota();
      return;
    }
    const saveDef = e.target.closest('[data-save-default-model]');
    if (saveDef) {
      const ms = getEffectiveModelState();
      const patch = { defaultModel: ms.modelVal };
      if (ms.thoughtVal) patch.defaultThoughtLevel = ms.thoughtVal;
      const res = await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify(patch),
      }).catch((err) => { showToast(err.message); return null; });
      if (res) {
        state.config = res.config;
        sfx.success();
        renderModelPopover();
        showToast(`已将 ${ms.modelName}${ms.thoughtName ? ' · ' + ms.thoughtName : ''} 设为新建默认`, 2000);
      }
      return;
    }
    const pickModel = e.target.closest('[data-pick-model]');
    if (pickModel) {
      const val = pickModel.dataset.pickModel;
      sfx.tap();
      const prevModel = state.pendingModelId;
      const prevThought = state.pendingThoughtLevel;
      const writable = getActiveWritableSession();
      const prevWritableModel = writable?.modelId;
      const prevWritableThought = writable?.thoughtLevel;
      const prevWritableEffective = writable?.effectiveModelId;
      const wmo = Array.isArray(writable?.configOptions) ? writable.configOptions.find((o) => o.id === 'model') : null;
      const wto = Array.isArray(writable?.configOptions) ? writable.configOptions.find((o) => o.id === 'thought_level') : null;
      const prevWmoVal = wmo?.currentValue;
      const prevWtoVal = wto?.currentValue;
      const kmo = (state.knownConfigOptions || []).find((o) => o.id === 'model');
      const kto = (state.knownConfigOptions || []).find((o) => o.id === 'thought_level');
      const prevKmoVal = kmo?.currentValue;
      const prevKtoVal = kto?.currentValue;

      // Compute valid thought level for the newly picked model
      const allowedForNext = getAllowedThoughtLevels(val, wto || kto);
      const curTh = writable?.thoughtLevel || state.pendingThoughtLevel || state.config?.defaultThoughtLevel || '';
      const nextTh = allowedForNext.length === 0
        ? ''
        : (allowedForNext.some((t) => t.value === curTh) ? curTh : (allowedForNext.find((t) => t.value === 'high')?.value || allowedForNext[0].value));

      // Optimistically update ALL local state (including effectiveModelId) so topbar & popover never lag or snap back
      state.pendingModelId = val;
      if (nextTh) state.pendingThoughtLevel = nextTh;
      if (writable) {
        writable.modelId = val;
        writable.thoughtLevel = nextTh;
        writable.effectiveModelId = buildEffectiveModelIdLocal(val, nextTh);
        if (wmo) wmo.currentValue = val;
        if (wto) wto.currentValue = nextTh;
      }
      if (kmo) kmo.currentValue = val;
      if (kto && nextTh) kto.currentValue = nextTh;
      renderTopbar();
      renderComposerMeta();
      renderModelPopover();

      if (writable) {
        const res = await api(`/api/sessions/${encodeURIComponent(writable.id)}/config`, {
          method: 'POST',
          body: JSON.stringify({ configId: 'model', value: val }),
        }).catch((err) => { showToast(err.message); return null; });
        if (res && res.ok !== false && (res.configOptions || res.modelId)) {
          if (res.configOptions) {
            writable.configOptions = res.configOptions;
            mergeKnownConfigOptions(res.configOptions);
          }
          const serverModel = res.modelId || res.configOptions?.find((o) => o.id === 'model')?.currentValue;
          if (serverModel) {
            writable.modelId = serverModel;
            state.pendingModelId = serverModel;
          }
          const serverThought = res.thoughtLevel ?? res.configOptions?.find((o) => o.id === 'thought_level')?.currentValue;
          if (serverThought !== undefined) {
            writable.thoughtLevel = serverThought;
            if (serverThought) state.pendingThoughtLevel = serverThought;
          }
          writable.effectiveModelId = res.effectiveModelId || buildEffectiveModelIdLocal(writable.modelId, writable.thoughtLevel);
        } else {
          // Full rollback on network error OR { ok: false }
          state.pendingModelId = prevModel;
          state.pendingThoughtLevel = prevThought;
          writable.modelId = prevWritableModel;
          writable.thoughtLevel = prevWritableThought;
          writable.effectiveModelId = prevWritableEffective;
          if (wmo) wmo.currentValue = prevWmoVal;
          if (wto) wto.currentValue = prevWtoVal;
          if (kmo) kmo.currentValue = prevKmoVal;
          if (kto) kto.currentValue = prevKtoVal;
          if (res?.error) showToast(res.error, 2600);
        }
        renderTopbar();
        renderComposerMeta();
        if (state.modelPopoverOpen) renderModelPopover();
      }
      return;
    }
    const pickThought = e.target.closest('[data-pick-thought]');
    if (pickThought) {
      const val = pickThought.dataset.pickThought;
      const labelTxt = pickThought.textContent;
      sfx.command();
      const prevThought = state.pendingThoughtLevel;
      const writable = getActiveWritableSession();
      const prevWritableThought = writable?.thoughtLevel;
      const prevWritableEffective = writable?.effectiveModelId;
      const wto = Array.isArray(writable?.configOptions) ? writable.configOptions.find((o) => o.id === 'thought_level') : null;
      const prevWtoVal = wto?.currentValue;
      const kto = (state.knownConfigOptions || []).find((o) => o.id === 'thought_level');
      const prevKtoVal = kto?.currentValue;

      // Optimistic local update (including effectiveModelId) to eliminate snap-back
      state.pendingThoughtLevel = val;
      if (writable) {
        writable.thoughtLevel = val;
        writable.effectiveModelId = buildEffectiveModelIdLocal(writable.modelId || state.pendingModelId, val);
        if (wto) wto.currentValue = val;
      }
      if (kto) kto.currentValue = val;
      renderTopbar();
      renderComposerMeta();
      hideModelPopover();
      showToast(`思考深度已切至 ${labelTxt}`, 1400);

      if (writable) {
        const res = await api(`/api/sessions/${encodeURIComponent(writable.id)}/config`, {
          method: 'POST',
          body: JSON.stringify({ configId: 'thought_level', value: val }),
        }).catch((err) => { showToast(err.message); return null; });
        if (res && res.ok !== false && (res.configOptions || res.thoughtLevel)) {
          if (res.configOptions) {
            writable.configOptions = res.configOptions;
            mergeKnownConfigOptions(res.configOptions);
          }
          const serverThought = res.thoughtLevel || res.configOptions?.find((o) => o.id === 'thought_level')?.currentValue;
          if (serverThought) {
            writable.thoughtLevel = serverThought;
            state.pendingThoughtLevel = serverThought;
          }
          writable.effectiveModelId = res.effectiveModelId || buildEffectiveModelIdLocal(writable.modelId, writable.thoughtLevel);
        } else {
          // Full rollback on network error OR { ok: false }
          state.pendingThoughtLevel = prevThought;
          writable.thoughtLevel = prevWritableThought;
          writable.effectiveModelId = prevWritableEffective;
          if (wto) wto.currentValue = prevWtoVal;
          if (kto) kto.currentValue = prevKtoVal;
          if (res?.error) showToast(res.error, 2600);
        }
        renderTopbar();
        renderComposerMeta();
      }
    }
  });

  document.addEventListener('click', (e) => {
    if (state.sortMenuOpen && !e.target.closest('#sidebarSortControl')) {
      hideSortMenu();
    }
    if (state.sessionMoreOpen && !e.target.closest('#sessionMoreWrap')) {
      hideSessionMoreMenu();
    }
    if (state.quotaTipsOpen && !e.target.closest('#quotaTipsPopover') && !e.target.closest('#quotaMini')) {
      hideQuotaTips();
    }
    if (state.modelPopoverOpen && !e.target.closest('#modelPopover') && !e.target.closest('#modelTierBtn')) {
      hideModelPopover();
    }
    if (state.pluginPopoverOpen && !e.target.closest('#pluginPopover') && !e.target.closest('#pluginBtn') && !e.target.closest('#tplBtn')) {
      hidePluginPopover();
    }
    if (state.tplPopoverOpen && !e.target.closest('#tplPopover') && !e.target.closest('#tplBtn')) {
      hideTplPopover();
    }
    if (!$('slashPopover').classList.contains('hidden') && !e.target.closest('#slashPopover') && !e.target.closest('#slashBtn') && e.target !== $('promptInput')) {
      hideSlashPopover();
    }
    if (state.atFileOpen && !e.target.closest('#atFilePopover') && e.target !== $('promptInput')) {
      hideAtFilePopover();
    }
  });

  $('queueStrip').addEventListener('click', async (e) => {
    if (e.target.closest('[data-queue-resume]')) {
      sfx.send();
      await drainMessageQueueForTarget(getCurrentTargetKey(), { manual: true });
      return;
    }
    const delBtn = e.target.closest('[data-queue-del]');
    if (delBtn) {
      const id = delBtn.dataset.queueDel;
      state.messageQueue = state.messageQueue.filter((q) => q.id !== id);
      sfx.tap();
      renderQueueStrip();
      showToast('已取消该条排队消息', 1500);
      return;
    }
    const nowBtn = e.target.closest('[data-queue-now]');
    if (nowBtn) {
      const id = nowBtn.dataset.queueNow;
      const idx = state.messageQueue.findIndex((q) => q.id === id);
      if (idx >= 0) {
        state.stoppedByUser = false;
        const item = state.messageQueue.splice(idx, 1)[0];
        renderQueueStrip();
        sfx.send();
        await dispatchMessagePayload({ text: item.text, atts: item.attachments || [], interrupt: true });
      }
    }
  });

  $('quickCommandsRow').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-quick-cmd]');
    if (!chip) return;
    const cmd = chip.dataset.quickCmd;
    const meta = QUICK_COMMANDS.find((x) => x.cmd === cmd);
    const ta = $('promptInput');
    const cur = ta.value.trim();
    sfx.command();
    if (meta?.autoSendOnSecondTap && cur === cmd) {
      handleSendOrStop();
      return;
    }
    if (cur.startsWith(cmd)) {
      ta.focus();
      return;
    }
    ta.value = cmd === '/compact' ? '/compact' : `${cmd} ${cur}`.trimEnd() + (cur ? '' : ' ');
    saveCurrentDraft();
    autoResizeTextarea();
    ta.focus();
    if (cmd === '/compact') {
      showToast('已填入 /compact，再点一次或按发送即可压缩上下文', 1800);
    }
  });

  $('photoBtn').onclick = () => $('photoInput').click();
  $('fileBtn').onclick = () => $('fileInput').click();
  $('photoInput').onchange = (e) => { handleFilesPicked(e.target.files); e.target.value = ''; };
  $('fileInput').onchange = (e) => { handleFilesPicked(e.target.files); e.target.value = ''; };

  $('attachStrip').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm-att]');
    if (rm) {
      state.attachments.splice(Number(rm.dataset.rmAtt), 1);
      renderAttachStrip();
    }
  });

  $('slashBtn').onclick = (e) => {
    e.stopPropagation();
    if ($('slashPopover').classList.contains('hidden')) {
      sfx.modalOpen();
      showSlashPopover('');
    } else {
      sfx.modalClose();
      hideSlashPopover();
    }
  };

  $('pluginBtn').onclick = (e) => {
    e.stopPropagation();
    if (state.pluginPopoverOpen && state.workbenchTab === 'plugins') {
      sfx.modalClose();
      hidePluginPopover();
    } else {
      sfx.modalOpen();
      showPluginPopover('plugins');
    }
  };

  $('tplBtn').onclick = (e) => {
    e.stopPropagation();
    if (state.pluginPopoverOpen && state.workbenchTab === 'templates') {
      sfx.modalClose();
      hidePluginPopover();
    } else {
      sfx.modalOpen();
      showPluginPopover('templates');
    }
  };

  $('pluginPopover').addEventListener('input', (e) => {
    if (e.target?.id === 'lanCapSearch') {
      state.wbPickerQuery = e.target.value;
      const groupsBox = $('pluginPopover')?.querySelector('.wb-picker-groups');
      if (groupsBox) {
        const caps = state.workbenchState?.capabilities || [];
        const selected = caps.find((c) => c.id === state.selectedCapId) || caps[0] || null;
        groupsBox.innerHTML = renderWbPickerGroupsHtml(caps, selected);
      }
      return;
    }
    if (e.target?.id === 'lanTplTitle') state.tplDraftTitle = e.target.value;
    if (e.target?.id === 'lanTplText') state.tplDraftText = e.target.value;
  });

  $('pluginPopover').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (e.target.closest('[data-wb-close="plugin"]')) {
      sfx.modalClose();
      hidePluginPopover();
      return;
    }
    const tabBtn = e.target.closest('[data-wb-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.dataset.wbTab;
      if (nextTab && nextTab !== state.workbenchTab) {
        state.workbenchTab = nextTab;
        state.wbPickerOpen = false;
        sfx.tap();
        renderPluginPopover();
      }
      return;
    }
    if (e.target.closest('[data-wb-toggle-picker]')) {
      state.wbPickerOpen = !state.wbPickerOpen;
      sfx.tap();
      renderPluginPopover();
      return;
    }
    const fltBtn = e.target.closest('[data-wb-filter]');
    if (fltBtn) {
      state.wbPickerFilter = fltBtn.dataset.wbFilter;
      sfx.tap();
      renderPluginPopover();
      return;
    }
    const pickBtn = e.target.closest('[data-wb-pick-cap]');
    if (pickBtn) {
      state.selectedCapId = pickBtn.dataset.wbPickCap;
      state.wbPickerOpen = false;
      state.wbPickerQuery = '';
      sfx.tap();
      renderPluginPopover();
      return;
    }
    const favBtn = e.target.closest('[data-wb-fav]');
    if (favBtn) {
      const id = favBtn.dataset.wbFav;
      const caps = state.workbenchState?.capabilities || [];
      const curFavs = caps.filter((c) => c.favorite).map((c) => c.id);
      const next = curFavs.includes(id) ? curFavs.filter((x) => x !== id) : [...curFavs, id];
      const res = await api('/api/workbench/config', {
        method: 'POST',
        body: JSON.stringify({ favoriteCapabilities: next, cwd: getActiveWorkspaceForWorkbench() }),
      }).catch((err) => { showToast(err.message); return null; });
      if (res?.state) {
        state.workbenchState = res.state;
        sfx.toggle(!curFavs.includes(id));
        renderPluginPopover();
        showToast(curFavs.includes(id) ? '已取消收藏置顶' : '已设为常用（同步桌面端）');
      }
      return;
    }
    const insBtn = e.target.closest('[data-wb-insert-cap]');
    if (insBtn) {
      const cap = (state.workbenchState?.capabilities || []).find((c) => c.id === insBtn.dataset.wbInsertCap);
      if (!cap) return;
      const ta = $('promptInput');
      const cur = ta.value.trim();
      const prefix = `请优先使用「${cap.id}」（${cap.zhTitle}）协助处理：`;
      ta.value = cur ? `${prefix}\n${cur}` : `${prefix} `;
      saveCurrentDraft();
      autoResizeTextarea();
      hidePluginPopover();
      sfx.command();
      ta.focus();
      return;
    }
    const prBtn = e.target.closest('[data-wb-cap-prompt]');
    if (prBtn) {
      const cap = (state.workbenchState?.capabilities || []).find((c) => c.id === prBtn.dataset.wbCapPrompt);
      const pr = cap?.quickPrompts?.[Number(prBtn.dataset.wbPidx)];
      if (!pr) return;
      const ta = $('promptInput');
      ta.value = pr;
      saveCurrentDraft();
      autoResizeTextarea();
      hidePluginPopover();
      sfx.command();
      ta.focus();
      return;
    }
    if (e.target.closest('[data-wb-tpl-new]')) {
      state.tplFormOpen = true;
      state.tplDraftTitle = '';
      state.tplDraftText = '';
      sfx.tap();
      renderPluginPopover();
      return;
    }
    if (e.target.closest('[data-wb-tpl-cancel]')) {
      state.tplFormOpen = false;
      sfx.tap();
      renderPluginPopover();
      return;
    }
    if (e.target.closest('[data-wb-tpl-save]')) {
      const title = state.tplDraftTitle.trim();
      const text = state.tplDraftText.trim();
      if (!title || !text) {
        showToast('请填写模板标题与内容');
        return;
      }
      const next = [{ id: `tpl_${Date.now().toString(36)}`, title, category: '常用', text }, ...(state.workbenchState?.promptTemplates || [])];
      const res = await api('/api/workbench/config', {
        method: 'POST',
        body: JSON.stringify({ promptTemplates: next, cwd: getActiveWorkspaceForWorkbench() }),
      }).catch((err) => { showToast(err.message); return null; });
      if (res?.state) {
        state.workbenchState = res.state;
        state.tplFormOpen = false;
        renderPluginPopover();
        sfx.success();
        showToast('已保存模板并同步桌面端');
      }
      return;
    }
    const useBtn = e.target.closest('[data-wb-tpl-use]');
    if (useBtn) {
      const tpl = (state.workbenchState?.promptTemplates || []).find((t) => t.id === useBtn.dataset.wbTplUse);
      if (!tpl) return;
      const ta = $('promptInput');
      const cur = ta.value.trim();
      ta.value = cur ? `${tpl.text}\n\n${cur}` : tpl.text;
      saveCurrentDraft();
      autoResizeTextarea();
      hidePluginPopover();
      sfx.command();
      ta.focus();
      return;
    }
    const delBtn = e.target.closest('[data-wb-tpl-del]');
    if (delBtn) {
      const next = (state.workbenchState?.promptTemplates || []).filter((t) => t.id !== delBtn.dataset.wbTplDel);
      const res = await api('/api/workbench/config', {
        method: 'POST',
        body: JSON.stringify({ promptTemplates: next, cwd: getActiveWorkspaceForWorkbench() }),
      }).catch((err) => { showToast(err.message); return null; });
      if (res?.state) {
        state.workbenchState = res.state;
        sfx.tap();
        renderPluginPopover();
        showToast('已删除模板');
      }
    }
  });

  $('slashPopover').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-insert-cmd]');
    if (!btn) return;
    const cmd = btn.dataset.insertCmd;
    if (cmd === '/btw') {
      hideSlashPopover();
      sfx.modalOpen();
      openBtwPanel({ focusInput: true });
      return;
    }
    const ta = $('promptInput');
    sfx.command();
    ta.value = cmd + ' ';
    saveCurrentDraft();
    autoResizeTextarea();
    hideSlashPopover();
    ta.focus();
  });

  $('atFilePopover')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-at-idx]');
    if (!btn) return;
    insertSelectedAtFile(Number(btn.dataset.atIdx));
  });

  const ta = $('promptInput');
  ta.addEventListener('input', () => {
    saveCurrentDraft();
    autoResizeTextarea();
    if (ta.value.startsWith('/') && !ta.value.includes(' ')) {
      hideAtFilePopover();
      showSlashPopover(ta.value.slice(1));
    } else {
      hideSlashPopover();
      checkAtFileAutocomplete();
    }
  });

  const extractClipboardFiles = (clipboardData) => {
    const files = [];
    const items = clipboardData?.items;
    if (items && items.length) {
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (!files.length && clipboardData?.files?.length) {
      for (const f of clipboardData.files) {
        if (f) files.push(f);
      }
    }
    return files;
  };

  // Cmd+V / Ctrl+V screenshot & file paste upload
  ta.addEventListener('paste', (e) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length) {
      e.preventDefault();
      handleFilesPicked(files);
    }
  });

  // Main stage paste fallback & drag-and-drop upload
  const mainStage = document.querySelector('.main-stage');
  if (mainStage) {
    mainStage.addEventListener('paste', (e) => {
      if (e.target === ta || e.target?.closest('input, textarea')) return;
      if (!state.authenticated) return;
      const files = extractClipboardFiles(e.clipboardData);
      if (files.length) {
        e.preventDefault();
        handleFilesPicked(files);
      }
    });

    let dragDepth = 0;
    const hasFileDrag = (dt) => Boolean(dt && Array.from(dt.types || []).includes('Files'));
    mainStage.addEventListener('dragenter', (e) => {
      if (!state.authenticated || !hasFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      dragDepth += 1;
      mainStage.classList.add('is-dragover');
    });
    mainStage.addEventListener('dragover', (e) => {
      if (!state.authenticated || !hasFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      mainStage.classList.add('is-dragover');
    });
    mainStage.addEventListener('dragleave', (e) => {
      if (!hasFileDrag(e.dataTransfer)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) mainStage.classList.remove('is-dragover');
    });
    mainStage.addEventListener('drop', (e) => {
      if (!state.authenticated) return;
      const files = e.dataTransfer?.files;
      dragDepth = 0;
      mainStage.classList.remove('is-dragover');
      if (files && files.length) {
        e.preventDefault();
        handleFilesPicked(files);
      }
    });
  }

  const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  ta.addEventListener('keydown', (e) => {
    if (state.atFileOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (state.atFileItems.length) {
          state.atFileActiveIdx = (state.atFileActiveIdx + 1) % state.atFileItems.length;
          renderAtFilePopover({ loading: false });
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (state.atFileItems.length) {
          state.atFileActiveIdx = (state.atFileActiveIdx - 1 + state.atFileItems.length) % state.atFileItems.length;
          renderAtFilePopover({ loading: false });
        }
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing && state.atFileItems.length) {
        e.preventDefault();
        insertSelectedAtFile(state.atFileActiveIdx);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideAtFilePopover();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouch) {
      e.preventDefault();
      handleSendOrStop();
    } else if (e.key === 'Escape') {
      hideSlashPopover();
      hideAtFilePopover();
      hideModelPopover();
    }
  });

  $('stopBtn').onclick = handleStopCurrent;
  $('sendBtn').onclick = handleSendOrStop;

  // In-Conversation Search bar wiring
  $('chatSearchInput').addEventListener('input', (e) => {
    runChatSearch(e.target.value);
  });
  $('chatSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      jumpChatSearchHit(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeChatSearch(true);
    }
  });
  $('chatSearchPrev').onclick = () => jumpChatSearchHit(-1);
  $('chatSearchNext').onclick = () => jumpChatSearchHit(1);
  $('chatSearchClose').onclick = () => closeChatSearch(true);

  // Global keyboard shortcuts for Desktop & iPad external keyboard (Escape / Cmd+K / Cmd+Shift+F / Cmd+N / Cmd+B)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.chatSearchOpen) { closeChatSearch(true); return; }
      if (state.sessionMoreOpen) { hideSessionMoreMenu(); return; }
      if (state.sortMenuOpen) { hideSortMenu(); return; }
      if (state.quotaTipsOpen) { hideQuotaTips(); return; }
      if (state.modelPopoverOpen) { hideModelPopover(); return; }
      if (state.pluginPopoverOpen) { hidePluginPopover(); return; }
      if (state.atFileOpen) { hideAtFilePopover(); return; }
      if (!$('slashPopover').classList.contains('hidden')) { hideSlashPopover(); return; }
    }
    if (!state.authenticated || !(e.metaKey || e.ctrlKey)) return;
    const k = e.key.toLowerCase();
    if (k === 'f' && e.shiftKey) {
      e.preventDefault();
      openChatSearch();
    } else if (k === 'k') {
      e.preventDefault();
      openGlobalSearchModal($('sidebarSearch')?.value || '');
    } else if (k === 'n') {
      e.preventDefault();
      openNewSessionModal(state.activeDesktop?.workspacePath || state.activeSession?.cwd || null);
    } else if (k === 'b') {
      e.preventDefault();
      if (window.innerWidth <= 820) {
        if ($('sidebar').classList.contains('open')) closeMobileDrawers();
        else openSidebar();
      } else {
        if ($('rightPane').classList.contains('collapsed')) openRightPane(state.rightTab);
        else closeRightPane();
      }
    }
  });

  // iPhone wake-from-background / lock-screen silent self-healing sync
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated) {
      if (!state.sse || state.sse.readyState === EventSource.CLOSED) connectSse();
      recoverWorkspaceAfterResume('visibility');
      refreshNetworkContext({ force: true });
    }
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && state.authenticated) {
      if (!state.sse || state.sse.readyState === EventSource.CLOSED) connectSse();
      recoverWorkspaceAfterResume('pageshow');
    }
  });
  window.addEventListener('online', () => {
    if (state.authenticated) {
      if (!state.sse || state.sse.readyState === EventSource.CLOSED) connectSse();
      recoverWorkspaceAfterResume('online');
    }
  });
}

// --- Changelog Timeline Modal ---
function clTagClass(tag) {
  if (tag === '新增') return 'tag-add';
  if (tag === '修复') return 'tag-fix';
  if (tag === '优化') return 'tag-opt';
  return 'tag-upd';
}

function buildChangelogTimelineHtml(data) {
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const sub = `${data?.current_version || `v${APP_VERSION}`} · 共 ${entries.length} 个版本记录 · 单一真源 CHANGELOG.md`;
  if (!entries.length) {
    return `<div class="cl-modal-sub">${escapeHtml(sub)}</div><div style="padding:24px;text-align:center;color:var(--text-dim);font-size:13px;">暂无更新日志记录</div>`;
  }
  const fmtClInline = (raw) => escapeHtml(raw || '').replace(/`([^`\n]+)`/g, '<code>$1</code>');
  const listHtml = entries.map((e, idx) => {
    const items = (e.changes || []).map((c) => {
      if (c && typeof c === 'object') {
        const lead = c.lead ? `<strong>${fmtClInline(c.lead)}</strong>${c.text ? '：' : ''}` : '';
        return `<li${c.sub ? ' class="cl-sub"' : ''}>${lead}${fmtClInline(c.text || '')}</li>`;
      }
      return `<li>${fmtClInline(String(c || ''))}</li>`;
    }).join('');
    return `
      <article class="cl-item${idx === 0 ? ' is-latest' : ''}">
        <div class="cl-head">
          <span class="cl-ver">${escapeHtml(e.version || '')}</span>
          <span class="cl-tag ${clTagClass(e.tag)}">${escapeHtml(e.tag || '更新')}</span>
          ${idx === 0 ? '<span class="cl-latest">最新</span>' : ''}
          <span class="cl-date">${escapeHtml(e.date || '')}</span>
        </div>
        <h4 class="cl-title">${escapeHtml(e.title || '')}</h4>
        ${items ? `<ul class="cl-changes">${items}</ul>` : ''}
      </article>
    `;
  }).join('');
  return `
    <div class="cl-modal-sub">${ico('history', 'ico-xs')}<span>${escapeHtml(sub)}</span></div>
    <div class="cl-timeline">${listHtml}</div>
  `;
}

async function openChangelogModal() {
  openModal('更新日志时间轴', `<div style="padding:22px;text-align:center;color:var(--text-muted);font-size:13px;">正在读取 CHANGELOG.md…</div>`);
  const seq = modalRenderSeq;
  try {
    const data = await api('/api/changelog');
    if (seq !== modalRenderSeq) return;
    if (data?.ok) {
      state.changelogData = data;
      if (data.current_version && $('brandVersionPill')) {
        $('brandVersionPill').textContent = data.current_version;
      }
      $('modalBody').innerHTML = buildChangelogTimelineHtml(data);
    } else {
      $('modalBody').innerHTML = `<div style="padding:18px;color:var(--danger);font-size:13px;">读取更新日志失败</div>`;
    }
  } catch (err) {
    if (seq !== modalRenderSeq) return;
    $('modalBody').innerHTML = `<div style="padding:18px;color:var(--danger);font-size:13px;">${escapeHtml(err.message)}</div>`;
  }
}

// --- Sidebar Quick Hover Pin / Star ---
async function quickToggleSidebarAnnotation(convId, kind, field) {
  if (!convId || !field) return;
  const isLan = kind === 'lan';
  const list = isLan ? state.lanSessions : state.desktopSessions;
  const hit = list.find((x) => (isLan ? x.sessionId : x.id) === convId);
  const nextVal = !Boolean(hit?.[field]);
  const url = isLan
    ? `/api/sessions/${encodeURIComponent(convId)}/annotations`
    : `/api/desktop/conversations/${encodeURIComponent(convId)}/annotations`;
  try {
    await api(url, {
      method: 'POST',
      body: JSON.stringify({ annotations: { [field]: nextVal } }),
    });
    if (hit) hit[field] = nextVal;
    if (isLan && state.activeKind === 'lan' && state.activeSession?.id === convId) {
      state.activeSession[field] = nextVal;
      renderContextBar();
    } else if (!isLan && state.activeKind === 'desktop' && state.activeDesktop?.id === convId) {
      state.activeDesktop[field] = nextVal;
      renderContextBar();
    }
    sfx.toggle(nextVal);
    renderSidebar();
    const label = field === 'pinned' ? (nextVal ? '已置顶会话' : '已取消置顶') : (nextVal ? '已添加星标' : '已取消星标');
    showToast(label, 1400);
  } catch (err) {
    sfx.error();
    showToast(err.message, 3000);
  }
}

// --- In-Conversation Search, Export Markdown & Collapse All Steps ---
function clearChatSearchHighlights() {
  const inner = $('chatInner');
  if (!inner) return;
  const marks = inner.querySelectorAll('mark.chat-search-hit');
  marks.forEach((m) => {
    const parent = m.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(m.textContent || ''), m);
    parent.normalize();
  });
  state.chatSearchHits = [];
  state.chatSearchIdx = -1;
}

function openChatSearch() {
  if (!state.activeKind) return;
  state.chatSearchOpen = true;
  $('chatSearchBar').classList.remove('hidden');
  sfx.tap();
  const inp = $('chatSearchInput');
  if (inp) {
    inp.value = state.chatSearchQuery || '';
    inp.focus();
    inp.select();
    if (inp.value.trim()) runChatSearch(inp.value);
  }
}

function closeChatSearch(withSound = false) {
  if (!state.chatSearchOpen && !state.chatSearchHits.length) return;
  state.chatSearchOpen = false;
  state.chatSearchQuery = '';
  clearChatSearchHighlights();
  $('chatSearchBar')?.classList.add('hidden');
  if ($('chatSearchInput')) $('chatSearchInput').value = '';
  if ($('chatSearchCount')) $('chatSearchCount').textContent = '0 / 0';
  if (withSound) sfx.tap();
}

function runChatSearch(rawQuery = '', { preserveIndex = false, noScroll = false } = {}) {
  const q = String(rawQuery || '').trim();
  const prevIdx = state.chatSearchIdx;
  state.chatSearchQuery = q;
  clearChatSearchHighlights();
  const countEl = $('chatSearchCount');
  if (!q) {
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  // Automatically expand truncated earlier history so search never misses older messages
  if (!inChatSearchReapply && state.chatVisibleLimit < 2000 && document.querySelector('[data-load-earlier]')) {
    state.chatVisibleLimit = 2000;
    inChatSearchReapply = true;
    try {
      renderChat(false);
    } finally {
      inChatSearchReapply = false;
    }
  }

  const inner = $('chatInner');
  if (!inner) return;
  const qLower = q.toLowerCase();
  const targets = inner.querySelectorAll('.msg-user, .msg-assistant, .q-card, .board-post, .step-group');
  const hits = [];

  for (const root of targets) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p || p.closest('script, style, .md-copy-btn, .msg-actions')) return NodeFilter.FILTER_REJECT;
        const btn = p.closest('button');
        if (btn && !btn.matches('.md-file-chip, .md-conv-chip, .q-option-btn')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const textNodes = [];
    let curNode;
    while ((curNode = walker.nextNode())) textNodes.push(curNode);

    for (const tn of textNodes) {
      const val = tn.nodeValue;
      const lower = val.toLowerCase();
      let idx = lower.indexOf(qLower);
      if (idx < 0) continue;
      const frag = document.createDocumentFragment();
      let last = 0;
      while (idx >= 0) {
        if (idx > last) frag.appendChild(document.createTextNode(val.slice(last, idx)));
        const mark = document.createElement('mark');
        mark.className = 'chat-search-hit';
        mark.textContent = val.slice(idx, idx + q.length);
        frag.appendChild(mark);
        hits.push(mark);
        last = idx + q.length;
        idx = lower.indexOf(qLower, last);
      }
      if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
      tn.parentNode.replaceChild(frag, tn);
    }
  }

  state.chatSearchHits = hits;
  if (!hits.length) {
    state.chatSearchIdx = -1;
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  if (preserveIndex && prevIdx >= 0 && prevIdx < hits.length) {
    state.chatSearchIdx = prevIdx;
  } else {
    state.chatSearchIdx = hits.length - 1; // jump to latest match first
  }
  applyCurrentChatSearchHit({ noScroll });
}

function expandDetailsAncestors(el) {
  let det = el?.closest?.('details');
  while (det) {
    if (!det.open) det.open = true;
    det = det.parentElement?.closest?.('details');
  }
}

function applyCurrentChatSearchHit({ noScroll = false } = {}) {
  const hits = state.chatSearchHits;
  const countEl = $('chatSearchCount');
  if (!hits.length) {
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  const active = hits[state.chatSearchIdx];
  if (!active || !active.isConnected) {
    if (state.chatSearchOpen && state.chatSearchQuery) {
      runChatSearch(state.chatSearchQuery, { preserveIndex: true, noScroll });
    } else {
      state.chatSearchHits = [];
      state.chatSearchIdx = -1;
      if (countEl) countEl.textContent = '0 / 0';
    }
    return;
  }
  hits.forEach((el, i) => el.classList.toggle('is-current', i === state.chatSearchIdx));
  if (!noScroll) {
    expandDetailsAncestors(active);
    active.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  if (countEl) countEl.textContent = `${state.chatSearchIdx + 1} / ${hits.length}`;
}

function jumpChatSearchHit(delta = 1) {
  let hits = state.chatSearchHits;
  if (!hits.length || (hits[state.chatSearchIdx] && !hits[state.chatSearchIdx].isConnected)) {
    if (state.chatSearchOpen && state.chatSearchQuery) {
      runChatSearch(state.chatSearchQuery, { preserveIndex: true, noScroll: true });
      hits = state.chatSearchHits;
    }
  }
  if (!hits.length) return;
  state.chatSearchIdx = (state.chatSearchIdx + delta + hits.length) % hits.length;
  sfx.tap();
  applyCurrentChatSearchHit({ noScroll: false });
}

function exportCurrentConversationMarkdown() {
  const items = getAllActiveItems().filter((it) => (it.type === 'user' || it.type === 'assistant') && !it.isQuestionEcho);
  if (!items.length) {
    showToast('当前会话暂无可导出的对话记录', 2000);
    return;
  }
  const title = state.activeKind === 'desktop'
    ? (state.activeDesktop?.title || '桌面会话')
    : (state.activeSession?.title || '本地会话');
  const orig = state.activeKind === 'desktop'
    ? (state.activeDesktop?.originalTitle || '')
    : (state.activeSession?.originalTitle || '');
  const proj = state.activeKind === 'desktop'
    ? (state.activeDesktop?.projectName || state.activeDesktop?.workspacePath || '')
    : (state.activeSession?.cwd || '');

  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const lines = [
    `# ${title}`,
    orig ? `\n> 原标题：${orig}` : '',
    proj ? `\n- 项目/目录：\`${proj}\`` : '',
    `- 导出时间：${stamp}`,
    `- 消息数：${items.length}`,
    '\n---\n',
  ];

  for (const it of items) {
    const role = it.type === 'user' ? '用户' : 'Antigravity';
    const tInfo = formatMsgTime(it.ts);
    const tStr = tInfo ? ` (${tInfo.full})` : '';
    const body = it.type === 'user' ? cleanLinkedUserText(it.text || '') : String(it.text || '');
    lines.push(`## ${role}${tStr}\n\n${body.trim()}\n`);
  }

  const blob = new Blob([lines.filter(Boolean).join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const safeName = title.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 48) || 'conversation';
  const dateTag = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}-${dateTag}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  sfx.success();
  showToast('已导出对话 Markdown 文件', 1800);
}

function collapseAllStepGroups() {
  state.openDetailsKeys.clear();
  const openNodes = $('chatInner')?.querySelectorAll('details.step-group[open], details.step-sub[open]') || [];
  openNodes.forEach((d) => { d.open = false; });
  sfx.toggle(false);
  showToast(openNodes.length ? `已折叠 ${openNodes.length} 个思考与工具步骤` : '当前全部步骤均已折叠', 1600);
}

// --- Tier S: Voice Dictation (#voiceDictateBtn) ---
let voiceRec = null;
let voiceListening = false;
let voiceBaseText = '';

function stopVoiceDictation(silent = false) {
  const btn = $('voiceDictateBtn');
  if (voiceRec) {
    try { voiceRec.stop(); } catch {}
  }
  voiceListening = false;
  if (btn) {
    btn.classList.remove('is-listening');
    btn.setAttribute('aria-pressed', 'false');
    btn.title = '语音速记输入';
  }
  if (!silent) sfx.toggle(false);
}

function initVoiceDictation() {
  const btn = $('voiceDictateBtn');
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!btn || !SpeechRec) return;
  btn.classList.remove('hidden');

  btn.onclick = () => {
    if (voiceListening) {
      stopVoiceDictation(false);
      return;
    }
    const ta = $('promptInput');
    if (!ta) return;
    try {
      const rec = new SpeechRec();
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      voiceBaseText = ta.value;
      voiceRec = rec;
      voiceListening = true;
      btn.classList.add('is-listening');
      btn.setAttribute('aria-pressed', 'true');
      btn.title = '正在听写（再次点击停止）';
      sfx.toggle(true);
      showToast('正在语音听写（支持中英混合，再点停止）', 2000);

      rec.onresult = (e) => {
        let finalStr = '';
        let interimStr = '';
        for (let i = 0; i < e.results.length; i++) {
          const t = e.results[i][0]?.transcript || '';
          if (e.results[i].isFinal) finalStr += t;
          else interimStr += t;
        }
        const sep = voiceBaseText && !/\s$/.test(voiceBaseText) ? ' ' : '';
        ta.value = `${voiceBaseText}${sep}${finalStr}${interimStr}`;
        saveCurrentDraft();
        autoResizeTextarea();
      };
      rec.onerror = (e) => {
        const errCode = e?.error || '';
        stopVoiceDictation(true);
        if (errCode && errCode !== 'aborted' && errCode !== 'no-speech') {
          showToast(`语音听写中止：${errCode}`, 2600);
        }
      };
      rec.onend = () => {
        voiceListening = false;
        voiceRec = null;
        btn.classList.remove('is-listening');
        btn.setAttribute('aria-pressed', 'false');
        btn.title = '语音速记输入';
      };
      rec.start();
    } catch (err) {
      stopVoiceDictation(true);
      showToast(`无法启动语音输入：${err?.message || err}`, 2800);
    }
  };
}

// --- Tier S: Connection & Performance Diagnostics Modal ---
async function openDiagnosticsModal() {
  openModal('连接与性能诊断', `<div style="padding:18px;text-align:center;color:var(--text-muted);font-size:13px;">正在采集服务端与客户端诊断信息...</div>`);
  const seq = modalRenderSeq;
  const domTotal = document.getElementsByTagName('*').length;
  const chatDom = $('chatInner')?.getElementsByTagName('*').length || 0;
  let swInfo = '未注册';
  try {
    if (navigator.serviceWorker?.controller?.scriptURL) {
      swInfo = navigator.serviceWorker.controller.scriptURL.split('/').pop() || 'active';
    }
  } catch {}
  let serverDiag = null;
  let serverErr = '';
  const t0 = performance.now();
  try {
    serverDiag = await api('/api/diagnostics');
  } catch (err) {
    serverErr = err?.message || '获取服务端诊断失败';
  }
  const rttMs = Math.round(performance.now() - t0);
  if (seq !== modalRenderSeq) return;

  const diagPack = {
    app: 'Antigravity AW',
    clientVersion: appVerMeta?.getAttribute('content') || `v${APP_VERSION}`,
    capturedAt: new Date().toISOString(),
    rttMs,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    sseState: state.sse ? state.sse.readyState : -1,
    sseReconnects: clientDiag.sseReconnects,
    lastEventId: clientDiag.lastEventId,
    domNodesTotal: domTotal,
    chatDomNodes: chatDom,
    serviceWorker: swInfo,
    server: serverDiag ? {
      version: serverDiag.version,
      build: serverDiag.build,
      uptimeSec: serverDiag.uptimeSec,
      memRssMb: serverDiag.memRssMb,
      sseClients: serverDiag.sseClients,
      sseEventSeq: serverDiag.sseEventSeq,
      acpSessions: serverDiag.acpSessions,
      acpReady: serverDiag.acpReady,
      watchedDesktopIds: serverDiag.watchedDesktopIds,
      nodeVersion: serverDiag.nodeVersion,
    } : { error: sanitizeDiagText(serverErr) },
    recentErrors: clientDiag.errors.slice(-10),
  };

  $('modalBody').innerHTML = `
    <div class="diag-grid">
      <div class="diag-stat"><span class="diag-stat-k">接口延迟 (RTT)</span><span class="diag-stat-v">${rttMs} ms</span></div>
      <div class="diag-stat"><span class="diag-stat-k">SSE 重连次数</span><span class="diag-stat-v">${clientDiag.sseReconnects}</span></div>
      <div class="diag-stat"><span class="diag-stat-k">SSE 事件水位</span><span class="diag-stat-v">#${clientDiag.lastEventId}</span></div>
      <div class="diag-stat"><span class="diag-stat-k">DOM 节点 (全页/对话)</span><span class="diag-stat-v">${domTotal} / ${chatDom}</span></div>
      <div class="diag-stat"><span class="diag-stat-k">Service Worker</span><span class="diag-stat-v">${escapeHtml(swInfo)}</span></div>
      <div class="diag-stat"><span class="diag-stat-k">服务端版本</span><span class="diag-stat-v">${escapeHtml(serverDiag?.version || `v${APP_VERSION}`)}</span></div>
      <div class="diag-stat"><span class="diag-stat-k">服务端内存 RSS</span><span class="diag-stat-v">${serverDiag ? `${serverDiag.memRssMb} MB` : '--'}</span></div>
      <div class="diag-stat"><span class="diag-stat-k">在线 SSE / ACP 会话</span><span class="diag-stat-v">${serverDiag ? `${serverDiag.sseClients} / ${serverDiag.acpSessions}` : '--'}</span></div>
    </div>
    ${serverErr ? `<div style="font-size:12.5px;color:var(--danger);">服务端诊断警告：${escapeHtml(serverErr)}</div>` : ''}
    <div class="card-block">
      <strong style="font-size:13px;">最近客户端错误 (${clientDiag.errors.length}/10)</strong>
      ${clientDiag.errors.length
        ? `<div class="diag-err-list">${clientDiag.errors.slice().reverse().map((er) => `<div class="diag-err-row">[${escapeHtml(er.ts.slice(11, 19))}] ${escapeHtml(er.msg)}</div>`).join('')}</div>`
        : `<div style="font-size:12.5px;color:var(--text-muted);">运行正常，暂无未捕获客户端异常。</div>`}
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" id="copyDiagPackBtn" class="btn btn-primary" style="flex:1;">${ico('copy', 'ico-sm')}<span>复制脱敏诊断包</span></button>
      <button type="button" id="refreshDiagBtn" class="btn btn-ghost">${ico('refresh', 'ico-sm')}<span>重新采集</span></button>
    </div>
  `;

  $('copyDiagPackBtn').onclick = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(diagPack, null, 2));
      sfx.success();
      showToast('已复制脱敏诊断包到剪贴板', 2200);
    } catch {
      showToast('复制失败，请检查剪贴板权限', 2400);
    }
  };
  $('refreshDiagBtn').onclick = () => {
    sfx.tap();
    openDiagnosticsModal();
  };
}

// --- Tier S: Session Digest (一键复盘沉淀) ---
function buildSessionDigestMarkdown() {
  const items = getAllActiveItems();
  const title = state.activeKind === 'desktop'
    ? (state.activeDesktop?.title || '桌面会话')
    : (state.activeSession?.title || '本地会话');
  const proj = state.activeKind === 'desktop'
    ? (state.activeDesktop?.projectName || state.activeDesktop?.workspacePath || '')
    : (state.activeSession?.cwd || '');

  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const timeStr = `${dateStr} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;

  const decisions = [];
  const touchedFiles = new Set();
  const todos = [];
  const seenTodo = new Set();

  const pushTodo = (line) => {
    const clean = String(line || '').replace(/^[-*]\s*\[\s*\]\s*/, '').replace(/^TODO[:：\s]*/i, '').trim();
    if (!clean || clean.length < 3 || seenTodo.has(clean)) return;
    seenTodo.add(clean);
    todos.push(clean);
  };

  for (const it of items) {
    if (it.type === 'question' && it.status !== 'pending' && it.userAnswer) {
      const qTitle = it.questions?.[0]?.question || '方案确认';
      decisions.push(`**${qTitle.slice(0, 60)}**：${String(it.userAnswer).replace(/\s+/g, ' ').trim().slice(0, 140)}`);
    } else if (it.type === 'tool') {
      const a = it.args || {};
      const fp = a.TargetFile || a.Path || a.file_path || a.path || a.AbsolutePath || '';
      if (typeof fp === 'string' && fp.trim()) touchedFiles.add(fp.trim());
    } else if (it.type === 'assistant' && !it.isQuestionEcho && it.text) {
      const lines = String(it.text).split('\n');
      for (const rawLine of lines) {
        const l = rawLine.trim();
        if (!l) continue;
        if (/^[-*]\s*\[\s*\]\s+/.test(l) || /^TODO[:：\s]/i.test(l) || /^(?:下一步|待办|后续)[:：]/.test(l)) {
          pushTodo(l);
        } else if (/^#{2,3}\s+/.test(l) && decisions.length < 8) {
          decisions.push(l.replace(/^#{2,3}\s+/, '').trim());
        }
      }
    }
  }

  for (const art of state.activeDesktop?.artifacts || []) {
    if (art?.name) touchedFiles.add(`Artifact: ${art.name}`);
  }
  for (const st of getActiveStepsList()) {
    if (st && st.status !== 'done' && st.status !== 'skipped' && st.title) {
      pushTodo(st.title);
    }
  }

  const lastAsst = [...items].reverse().find((x) => x.type === 'assistant' && !x.isQuestionEcho && x.text);
  const summaryLines = lastAsst
    ? String(lastAsst.text).trim().split('\n').filter((l) => l.trim()).slice(0, 6).map((l) => `> ${l.trim()}`)
    : [];

  const md = [
    `# 复盘沉淀：${title}`,
    '',
    `- 日期：${timeStr}`,
    proj ? `- 项目/目录：\`${proj}\`` : '',
    `- 消息总数：${items.filter((x) => x.type === 'user' || x.type === 'assistant').length}`,
    '',
    '## 核心结论与决策',
    decisions.length ? decisions.slice(0, 10).map((d) => `- ${d}`).join('\n') : '- （可在此补充核心结论）',
    summaryLines.length ? `\n### 最新回复摘要\n${summaryLines.join('\n')}` : '',
    '',
    '## 涉及文件与产物',
    touchedFiles.size ? [...touchedFiles].slice(0, 30).map((f) => `- \`${f}\``).join('\n') : '- 暂无记录',
    '',
    '## 待办事项 (TODO)',
    todos.length ? todos.slice(0, 15).map((t) => `- [ ] ${t}`).join('\n') : '- [ ] 无遗留待办',
    '',
  ].filter((x) => x !== '').join('\n');

  return { title, dateStr, md };
}

function openSessionDigestModal() {
  if (!state.activeKind || state.activeKind === 'draft') {
    showToast('请先打开一个会话再生成复盘沉淀', 2200);
    return;
  }
  const { title, dateStr, md } = buildSessionDigestMarkdown();
  openModal('会话一键复盘沉淀', `
    <div style="font-size:12.5px;color:var(--text-muted);line-height:1.5;">
      已自动提炼本会话的关键决策、涉及文件/产物与未完成 TODO，可直接编辑后复制到 Obsidian 或提醒事项。
    </div>
    <textarea id="sessionDigestTextarea" class="digest-textarea">${escapeHtml(md)}</textarea>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" id="copyDigestBtn" class="btn btn-primary" style="flex:1;">${ico('copy', 'ico-sm')}<span>复制复盘 Markdown</span></button>
      <button type="button" id="downloadDigestBtn" class="btn btn-ghost">${ico('download', 'ico-sm')}<span>下载 .md</span></button>
    </div>
  `);

  $('copyDigestBtn').onclick = async () => {
    const val = $('sessionDigestTextarea')?.value || md;
    try {
      await navigator.clipboard.writeText(val);
      sfx.success();
      showToast('已复制复盘沉淀 Markdown', 2000);
    } catch {
      showToast('复制失败，请手动全选复制', 2400);
    }
  };
  $('downloadDigestBtn').onclick = () => {
    const val = $('sessionDigestTextarea')?.value || md;
    const blob = new Blob([val], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const safeName = title.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'digest';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${dateStr}-复盘-${safeName}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    sfx.success();
    showToast('已下载复盘 Markdown 文件', 1800);
  };
}

// --- Tier S: Mobile Horizontal Edge-Swipe Drawer Gesture ---
function initMobileEdgeSwipe() {
  const shell = $('appShell');
  if (!shell) return;
  let startX = 0;
  let startY = 0;
  let tracking = false;
  let edgeKind = '';

  shell.addEventListener('touchstart', (e) => {
    if (!state.authenticated || e.touches.length !== 1) return;
    if (SpireUIStack.depth() > 0 && !$('sidebar').classList.contains('open') && $('rightPane').classList.contains('collapsed')) {
      return;
    }
    const target = e.target;
    if (target?.closest?.('.md-code-wrap pre, .md-table-wrap, input, textarea, [data-sliding-tabs]')) {
      tracking = false;
      return;
    }
    const t = e.touches[0];
    startX = t.clientX;
    startY = t.clientY;
    const vw = window.innerWidth;
    const sidebarOpen = $('sidebar').classList.contains('open');
    const rightOpen = !$('rightPane').classList.contains('collapsed') && vw <= 1120;

    if (sidebarOpen) {
      edgeKind = 'close-left';
      tracking = true;
    } else if (rightOpen) {
      edgeKind = 'close-right';
      tracking = true;
    } else if (startX < 24 && vw <= 820) {
      edgeKind = 'open-left';
      tracking = true;
    } else if (startX > vw - 24 && vw <= 1120) {
      edgeKind = 'open-right';
      tracking = true;
    } else {
      tracking = false;
    }
  }, { passive: true });

  shell.addEventListener('touchend', (e) => {
    if (!tracking || !e.changedTouches.length) return;
    tracking = false;
    const t = e.changedTouches[0];
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    if (Math.abs(dx) < 52 || Math.abs(dx) < Math.abs(dy) * 1.6) return;

    if (edgeKind === 'open-left' && dx > 52) {
      sfx.modalOpen();
      openSidebar();
    } else if (edgeKind === 'open-right' && dx < -52) {
      sfx.modalOpen();
      openRightPane(state.rightTab);
    } else if (edgeKind === 'close-left' && dx < -52) {
      sfx.modalClose();
      closeMobileDrawers();
    } else if (edgeKind === 'close-right' && dx > 52) {
      sfx.modalClose();
      closeRightPane();
    }
  }, { passive: true });
}

initTheme();
initPokespireUI();
hydrateStaticIcons();
syncBrandVersionPill();
initVisualViewport();
initViewportLock();
initVoiceDictation();
initMobileEdgeSwipe();
wireEvents();
checkAuth();
