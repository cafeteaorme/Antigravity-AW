import { renderMarkdown, escapeHtml } from './markdown.js';
import { ico } from './icons.js';
import { sfx } from './sfx.js';
import {
  SpireUIStack,
  initPokespireUI,
  syncSlidingTabs,
  triggerStagePush,
} from './pokespire-ui.js';

const $ = (id) => document.getElementById(id);

const PALETTES = [
  { id: 'obsidian', name: '经典黑曜石', brightness: 'dark', themeColor: '#090d14', swatches: ['#090d14', '#60a5fa', '#818cf8'] },
  { id: 'midnight', name: '午夜玻璃', brightness: 'dark', themeColor: '#0a101d', swatches: ['#0a101d', '#62b6ff', '#c084fc'] },
  { id: 'gilded', name: '鎏金黄铜', brightness: 'dark', themeColor: '#120f0d', swatches: ['#120f0d', '#e4ba6a', '#b85d4c'] },
  { id: 'sky', name: '澄空浅蓝', brightness: 'light', themeColor: '#f7faff', swatches: ['#f7faff', '#6fb3de', '#d8a4b9'] },
  { id: 'cream', name: '暖瓷奶油', brightness: 'light', themeColor: '#fdfaf3', swatches: ['#fdfaf3', '#d89668', '#d99aa8'] },
];

const DEFAULT_MODEL_THOUGHT_LEVELS = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-pro-orchestrator-neon': [],
  'gemini-pro-orchestrator': [],
  'gemini-pro-orchestrator-argon': [],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high'],
};

function parseCompositeModelId(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return { modelId: '', thoughtLevel: '' };
  if (/^gemini-pro-orchestrator/.test(s)) return { modelId: s, thoughtLevel: '' };
  const m = s.match(/^(.+)-(low|medium|high|xhigh)$/);
  if (m) return { modelId: m[1], thoughtLevel: m[2] };
  return { modelId: s, thoughtLevel: '' };
}

const THOUGHT_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
};

const KNOWN_MODEL_DISPLAY = {
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
  'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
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

const ATTENTION_META = {
  awaiting_permission: { label: '待审批', dotCls: 'awaiting_permission', priority: 0 },
  awaiting_confirm: { label: '待确认', dotCls: 'awaiting_confirm', priority: 1 },
  running: { label: '运行中', dotCls: 'running', priority: 2 },
  idle: { label: '就绪', dotCls: '', priority: 3 },
};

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
  pinned_updated: '置顶 + 最近活动',
  updated: '纯最近活动',
};

function resolveInitialSortMode() {
  const saved = localStorage.getItem('agylan_sort');
  return saved === 'updated' ? 'updated' : 'pinned_updated';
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
  runningSendPolicy: 'queue', // 'queue' | 'interrupt' (controlled in Settings)
  showDispatchButton: false, // controlled in Settings
  btwThreads: new Map(), // targetKey -> persistent side-question entries[]
  btwClearConfirm: false,
  changelogData: null,
  chatSearchOpen: false,
  chatSearchQuery: '',
  chatSearchHits: [],
  chatSearchIdx: -1,
  messageQueue: [], // queued follow-up prompts while session is running
  drainingQueue: false,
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
  desktopBridge: null,
  knownConfigOptions: [],
  modelThoughtLevels: { ...DEFAULT_MODEL_THOUGHT_LEVELS },
  pendingModelId: '',
  pendingThoughtLevel: '',
  activeKind: null, // 'desktop' | 'lan'
  activeSession: null,
  activeDesktop: null,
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
  $('lightboxClose').innerHTML = ico('close');
}

const appBuildMeta = document.querySelector('meta[name="app-build"]');
const appVerMeta = document.querySelector('meta[name="app-version"]');
const lanUpdateGuard = window.SpireUpdateGuard
  ? window.SpireUpdateGuard.init({
      siteId: 'antigravity-lan',
      versionUrl: toRelUrl('/api/health'),
      currentBuild: appBuildMeta ? appBuildMeta.getAttribute('content') || '' : '',
      currentVersion: appVerMeta ? appVerMeta.getAttribute('content') || 'v2.5.0' : 'v2.5.0',
      clearCachePrefixes: ['agy-lan-'],
      themeClass: 'sug-theme-lan',
      copy: {
        message: '工作台已发布新版本',
        updateBtn: '立即更新',
        confirmBtn: '确认更新',
        updatingBtn: '正在更新',
        laterBtn: '稍后',
        ariaLabel: 'Antigravity LAN 版本更新提示',
      },
      beforeUpdate: () => {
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
  return 'agylan_draft_global';
}

function saveCurrentDraft() {
  try {
    const val = $('promptInput').value;
    if (val) localStorage.setItem(getDraftKey(), val);
    else localStorage.removeItem(getDraftKey());
  } catch {}
}

function restoreCurrentDraft() {
  try {
    const val = localStorage.getItem(getDraftKey()) || '';
    $('promptInput').value = val;
    autoResizeTextarea();
  } catch {}
}

// --- Auth ---
function showLockScreen() {
  state.authenticated = false;
  if (state.sse) {
    state.sse.close();
    state.sse = null;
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
  loadLanSessions();
  loadUsage(false);

  // Default behavior: auto-load the latest Desktop conversation on startup!
  if (!state.activeKind && state.desktopSessions.length > 0) {
    await openDesktopConversation(state.desktopSessions[0].id, { silent: true, resetStack: true });
  } else {
    renderAll();
  }
}

// --- SSE Real-time Sync ---
function connectSse() {
  if (state.sse) state.sse.close();
  const badge = $('connBadge');
  badge.innerHTML = `<span class="dot"></span><span class="conn-label">连接中</span>`;
  badge.className = 'pill-badge';

  const es = new EventSource('api/events');
  state.sse = es;

  es.onopen = () => {
    badge.innerHTML = `<span class="dot running"></span><span class="conn-label">已直连</span>`;
    badge.className = 'pill-badge live hidden';
  };

  es.onerror = () => {
    badge.innerHTML = `<span class="dot awaiting_permission"></span><span class="conn-label">重连中</span>`;
    badge.className = 'pill-badge warn';
  };

  es.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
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
  return item;
}

async function loadBtwThreadForCurrent() {
  const info = getCurrentTargetInfo();
  if (!info) return;
  try {
    const res = await api(`/api/btw/thread?kind=${encodeURIComponent(info.kind)}&id=${encodeURIComponent(info.id)}`);
    if (Array.isArray(res?.entries)) {
      state.btwThreads.set(info.key, res.entries);
      syncBtwTriggerUi();
      renderContextBar();
      if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw') {
        renderRightPane();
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
      const bodyEl = document.getElementById(`btw-md-${card.btwId}`);
      if (bodyEl) {
        bodyEl.innerHTML = renderMarkdown(card.text || '');
        scrollRightBtwBottom();
      } else if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'btw' && key === getCurrentTargetKey()) {
        renderRightPane();
        scrollRightBtwBottom();
      }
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

  if (ev.type === 'desktop_bridge_updated') {
    loadDesktopBridgeStatus();
    loadDesktopSessions();
    return;
  }

  if (ev.sessionId) {
    if (ev.type === 'session_state') {
      updateLanListStatus(ev.sessionId, ev.status, ev.attentionState, ev.hasPendingQuestion);
    } else if (ev.type === 'session_meta' && ev.title) {
      updateLanListTitle(ev.sessionId, ev.title);
    }

    const s = getLiveTargetSession(ev.sessionId);
    if (s) {
      if (ev.type === 'session_state') {
        s.status = ev.status;
        if (ev.attentionState) s.attentionState = ev.attentionState;
        if (typeof ev.hasPendingQuestion === 'boolean') s.hasPendingQuestion = ev.hasPendingQuestion;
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
        // Incremental DOM update: never re-render entire chat history on token delta!
        let item = s.items.find((x) => x.id === ev.itemId);
        if (!item) {
          item = { id: ev.itemId, type: ev.itemType, text: ev.delta || '', ts: Date.now(), _streaming: true };
          s.items.push(item);
          renderChat(true);
        } else {
          item.text += ev.delta || '';
          item._streaming = true;
          const updated = patchStreamingItemDom(item);
          if (!updated) renderChat(true);
          else handleAutoScrollOnNewContent();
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
        if (typeof ev.autoApprove === 'boolean') s.autoApprove = ev.autoApprove;
        if (ev.configOptions) s.configOptions = ev.configOptions;
        if (ev.commands) s.commands = ev.commands;
        if (Array.isArray(ev.steps)) s.steps = ev.steps;
        renderTopbar();
        renderContextBar();
        renderComposerMeta();
        renderSidebar();
      } else if (ev.type === 'turn_done') {
        s.status = 'idle';
        if (ev.attentionState) s.attentionState = ev.attentionState;
        if (typeof ev.hasPendingQuestion === 'boolean') s.hasPendingQuestion = ev.hasPendingQuestion;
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
        const doneIso = new Date().toISOString();
        s.updatedAt = doneIso;
        bumpConversationActivityLocal(ev.sessionId, doneIso);
        renderTopbar();
        renderActiveTasksPill();
        renderComposerState();
        renderChat(true);
        scheduleSidebarRefresh(500);
        loadUsage(false);
        // Auto-drain queued follow-up message if any
        setTimeout(() => drainMessageQueueForTarget(getCurrentTargetKey()), 220);
      }
    } else if (ev.type === 'turn_done') {
      playChime('done');
      showToast(ev.hasPendingQuestion ? '后台会话等待确认' : '后台会话已完成');
      if (ev.attentionState) updateLanListStatus(ev.sessionId, 'idle', ev.attentionState, ev.hasPendingQuestion);
      bumpConversationActivityLocal(ev.sessionId);
      scheduleSidebarRefresh(500);
    }
  }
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
  state.desktopSendMode = state.config?.desktopSendMode === 'dispatch' ? 'dispatch' : 'handoff';
  state.runningSendPolicy = state.config?.runningSendPolicy === 'interrupt' ? 'interrupt' : 'queue';
  if (Array.isArray(data.knownConfigOptions) && data.knownConfigOptions.length) {
    state.knownConfigOptions = data.knownConfigOptions;
  }
  if (data.modelCatalog?.modelThoughtLevels) {
    state.modelThoughtLevels = { ...DEFAULT_MODEL_THOUGHT_LEVELS, ...data.modelCatalog.modelThoughtLevels };
  }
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
    renderSidebar();
    renderActiveTasksPill();
  } catch {}
}

async function loadDesktopSessions() {
  try {
    const includeArchived = state.filterMode === 'archived' ? '1' : '0';
    const q = state.searchQuery.trim();
    const qs = new URLSearchParams({ limit: '160', archived: includeArchived });
    if (q) qs.set('q', q);
    const data = await api(`/api/desktop/conversations?${qs.toString()}`);
    state.desktopSessions = data.conversations || [];
    state.desktopProjects = data.projects || [];
    renderSidebar();
    renderActiveTasksPill();
  } catch {}
}

async function loadDesktopBridgeStatus() {
  try {
    state.desktopBridge = await api('/api/desktop/bridge/status');
  } catch {
    state.desktopBridge = { configured: false, online: false };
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
  }
}

async function openLanSession(sessionId, cwd = '') {
  closeMobileDrawers();
  showToast('正在加载会话...', 3000);
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}?cwd=${encodeURIComponent(cwd)}`);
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
    state.linkedSession = null;
    state.desktopNavStack = [];
    state.sessionMoreOpen = false;
    state.stepsBannerOpen = false;
    state.lanViewMode = sess.swarm ? 'swarm' : 'chat';
    state.swarmSubTab = 'board';
    state.chatVisibleLimit = 40;
    state.fsPath = sess.cwd || state.fsPath;
    state.userScrolledUp = false;
    if (Array.isArray(sess.configOptions) && sess.configOptions.some((o) => o.id === 'model')) {
      state.knownConfigOptions = sess.configOptions;
    }
    sfx.pageSwitch();
    renderAll();
    triggerStagePush($('chatInner'));
    restoreCurrentDraft();
    closeChatSearch(false);
    scrollToBottom(true);
    loadBtwThreadForCurrent();
    if (!$('rightPane').classList.contains('collapsed')) {
      if (state.rightTab === 'files') loadFsDir(state.fsPath);
      else renderRightPane();
    }
  } catch (err) {
    showToast(err.message, 3500);
  }
}

async function createLanSession(cwd, opts = {}) {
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
    hideToast();
    state.activeKind = 'lan';
    state.activeSession = data.session;
    state.activeDesktop = null;
    state.linkedSession = null;
    state.desktopNavStack = [];
    state.sessionMoreOpen = false;
    state.stepsBannerOpen = false;
    state.lanViewMode = 'chat';
    state.chatVisibleLimit = 40;
    state.fsPath = data.session.cwd;
    state.userScrolledUp = false;
    if (Array.isArray(data.session.configOptions) && data.session.configOptions.some((o) => o.id === 'model')) {
      state.knownConfigOptions = data.session.configOptions;
    }
    sfx.success();
    await loadLanSessions();
    renderAll();
    triggerStagePush($('chatInner'));
    restoreCurrentDraft();
    loadBtwThreadForCurrent();
    $('promptInput').focus();
  } catch (err) {
    sfx.error();
    showToast(err.message, 4000);
  }
}

async function openDesktopConversation(convId, { silent = false, resetStack = true, pushCurrent = false } = {}) {
  closeMobileDrawers();
  if (pushCurrent && state.activeDesktop && state.activeDesktop.id !== convId) {
    state.desktopNavStack.push({ id: state.activeDesktop.id, title: state.activeDesktop.title });
  } else if (resetStack) {
    state.desktopNavStack = [];
  }

  try {
    const data = await api(`/api/desktop/conversations/${encodeURIComponent(convId)}?includeLinked=1`);
    state.activeKind = 'desktop';
    state.activeDesktop = data.conversation;
    state.linkedSession = data.linkedSession || null;
    state.activeSession = null;
    state.sessionMoreOpen = false;
    state.stepsBannerOpen = false;
    state.desktopViewMode = data.conversation.swarm ? 'swarm' : 'chat';
    state.swarmSubTab = 'board';
    state.chatVisibleLimit = 40;
    state.userScrolledUp = false;
    if (Array.isArray(state.linkedSession?.configOptions) && state.linkedSession.configOptions.some((o) => o.id === 'model')) {
      state.knownConfigOptions = state.linkedSession.configOptions;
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
    }
    if (!silent) sfx.pageSwitch();
    renderAll();
    if (!silent) triggerStagePush($('chatInner'));
    restoreCurrentDraft();
    closeChatSearch(false);
    scrollToBottom(true);
    loadBtwThreadForCurrent();
    if (!$('rightPane').classList.contains('collapsed')) {
      if (state.rightTab === 'files' && state.fsPath) loadFsDir(state.fsPath);
      else renderRightPane();
    }
  } catch (err) {
    if (!silent) showToast(err.message, 3500);
  }
}

function computeDesktopItemsSig(conv, linked) {
  const items = conv?.items || [];
  const last = items[items.length - 1];
  const lItems = linked?.items || [];
  const lLast = lItems[lItems.length - 1];
  return `${items.length}:${last?.id || ''}:${last?.status || ''}:${(last?.text || '').length}:${(last?.answers || []).join('|')}:${conv?.swarm?.boardCount || 0}|${lItems.length}:${lLast?.id || ''}:${(lLast?.text || '').length}`;
}

async function refreshActiveDesktopSilent() {
  if (state.activeKind !== 'desktop' || !state.activeDesktop) return;
  try {
    const prevSig = computeDesktopItemsSig(state.activeDesktop, state.linkedSession);
    const data = await api(`/api/desktop/conversations/${encodeURIComponent(state.activeDesktop.id)}`);
    state.activeDesktop = data.conversation;
    const isLinkedBusy = state.linkedSession && (state.linkedSession.status === 'running' || state.linkedSession.status === 'awaiting_permission');
    if (!isLinkedBusy && data.linkedSession) {
      state.linkedSession = data.linkedSession;
    }
    const nextSig = computeDesktopItemsSig(state.activeDesktop, state.linkedSession);
    renderTopbar();
    renderContextBar();
    if (nextSig !== prevSig) {
      renderChat(true);
    }
    if (!$('rightPane').classList.contains('collapsed') && state.rightTab === 'artifacts') {
      renderRightPane();
    }
  } catch {}
}

async function refreshActiveLanSwarmSilent() {
  if (state.activeKind !== 'lan' || !state.activeSession) return;
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(state.activeSession.id)}/swarm`);
    if (res?.swarm) {
      const hadSwarm = Boolean(state.activeSession.swarm);
      state.activeSession.swarm = res.swarm;
      renderContextBar();
      renderTopbar();
      if (state.lanViewMode === 'swarm' || !hadSwarm) {
        renderChat(true);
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
  renderQueueStrip();
  renderComposerMeta();
  renderComposerState();
  renderQuotaMini();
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
    const resolvedModel = (lanHit?.modelId || c.model || '');
    unified.push({
      ...c,
      _kind: 'desktop',
      model: resolvedModel,
      updatedAt: latestActivity || c.updatedAt,
      lastActivityAt: latestActivity || c.updatedAt,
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
  const all = buildUnifiedConversations().filter((c) => !c.archived);
  const permCount = all.filter((c) => getConvAttention(c) === 'awaiting_permission').length;
  const confirmCount = all.filter((c) => getConvAttention(c) === 'awaiting_confirm').length;
  const runCount = all.filter((c) => getConvAttention(c) === 'running').length;
  const total = permCount + confirmCount + runCount;

  const chip = $('filterRunningChip');
  if (chip) {
    chip.textContent = total > 0 ? `进行中 ${total}` : '进行中';
  }

  if (total === 0) {
    pill.classList.add('hidden');
    return;
  }
  pill.classList.remove('hidden');
  pill.classList.remove('live', 'warn', 'confirm');

  const parts = [];
  if (permCount > 0) parts.push(`${permCount} 待审批`);
  if (confirmCount > 0) parts.push(`${confirmCount} 待确认`);
  if (runCount > 0) parts.push(`${runCount} 运行中`);

  let dotCls = 'running';
  if (permCount > 0) {
    pill.classList.add('warn');
    dotCls = 'awaiting_permission';
  } else if (confirmCount > 0) {
    pill.classList.add('confirm');
    dotCls = 'awaiting_confirm';
  } else {
    pill.classList.add('live');
    dotCls = 'running';
  }
  pill.innerHTML = `<span class="dot ${dotCls}"></span><span>${parts.join(' · ')}</span>`;
}

function sortDesktopList(list) {
  const mode = state.sortMode === 'updated' ? 'updated' : 'pinned_updated';
  const getTime = (c) => Date.parse(c.lastActivityAt || c.updatedAt || 0) || 0;
  return [...list].sort((a, b) => {
    if (mode === 'pinned_updated') {
      const ap = a.pinned ? 1 : 0;
      const bp = b.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
    }
    return getTime(b) - getTime(a);
  });
}

function renderDesktopCard(c) {
  const isLan = c._kind === 'lan';
  const active = isCurrentConv(c);
  const att = getConvAttention(c);
  const dotCls = att !== 'idle'
    ? ATTENTION_META[att].dotCls
    : c.hasSwarm ? 'swarm' : '';
  const swarmPill = c.hasSwarm
    ? `<span class="swarm-tag">${ico('users', 'ico-xs')}<span>${c.swarmSummary?.totalWorkers || ''}</span></span>`
    : '';
  const currentTag = active
    ? `<span class="session-current-tag">当前</span>`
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
      <button class="session-item ${active ? 'active' : ''}" ${openAttr} ${active ? 'aria-current="page"' : ''}>
        <div class="session-item-top">
          <span class="dot ${dotCls}"></span>
          ${pinIcon}${starIcon}
          <span class="session-item-title" title="${escapeHtml(titleHover)}">${escapeHtml(c.title)}</span>
          ${currentTag}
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
  const mode = state.sortMode === 'updated' ? 'updated' : 'pinned_updated';
  const lbl = $('sidebarSortLabel');
  if (lbl) lbl.textContent = SORT_LABELS[mode] || SORT_LABELS.pinned_updated;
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

  let list = buildUnifiedConversations().filter((c) => {
    if (state.filterMode === 'archived') return Boolean(c.archived);
    if (c.archived) return false;
    if (state.filterMode === 'starred' && !c.starred) return false;
    if (state.filterMode === 'swarm' && !c.hasSwarm) return false;
    if (state.filterMode === 'running' && getConvAttention(c) === 'idle') return false;
    return true;
  });

  list = sortDesktopList(list);

  if (!list.length) {
    box.innerHTML = `<div style="padding:22px 10px;text-align:center;color:var(--text-dim);font-size:13px;">${q ? '未找到匹配的会话或正文' : '当前筛选条件下暂无会话'}</div>`;
    syncSlidingTabs($('sidebar'));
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
    box.innerHTML = html;
    syncSlidingTabs($('sidebar'));
    return;
  }

  if (state.groupMode === 'project') {
    let html = '';
    let remaining = list;

    // Pinned section ALWAYS stays on top of all projects when pinned_updated; unpinning returns item to its original project
    if (state.sortMode === 'pinned_updated' && state.filterMode !== 'archived') {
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
    for (const c of remaining) {
      const pid = c.projectId || 'outside-of-project';
      if (!byProj.has(pid)) {
        byProj.set(pid, {
          id: pid,
          name: c.projectName || '未归属项目',
          workspacePath: c.workspacePath || '',
          items: [],
          latestMs: 0,
        });
      }
      const g = byProj.get(pid);
      g.items.push(c);
      if (!g.workspacePath && c.workspacePath) g.workspacePath = c.workspacePath;
      const ms = Date.parse(c.lastActivityAt || c.updatedAt || 0) || 0;
      if (ms > g.latestMs) g.latestMs = ms;
    }

    const projGroups = [...byProj.values()].sort((a, b) => {
      if (a.id === 'outside-of-project') return 1;
      if (b.id === 'outside-of-project') return -1;
      return b.latestMs - a.latestMs;
    });

    for (const g of projGroups) {
      const hasActiveItem = g.items.some((it) => isCurrentConv(it));
      const isOpen = !state.collapsedProjects.has(g.id) || Boolean(q);
      const addBtn = g.workspacePath
        ? `<button type="button" class="proj-group-add" data-proj-new="${escapeHtml(g.workspacePath)}" title="在 ${escapeHtml(g.name)} 新建会话">${ico('plus', 'ico-xs')}</button>`
        : '';
      html += `
        <div class="proj-group ${isOpen ? 'open' : ''} ${hasActiveItem ? 'has-active' : ''}">
          <div class="proj-group-head">
            <button type="button" class="proj-group-toggle" data-toggle-proj="${escapeHtml(g.id)}">
              ${ico('chevronRight', 'ico-xs proj-group-chevron')}
              ${ico('folder', 'ico-xs')}
              <span class="proj-group-name" title="${escapeHtml(g.workspacePath || g.name)}">${escapeHtml(g.name)}</span>
              ${hasActiveItem && !isOpen ? '<span class="proj-active-dot" title="包含当前会话"></span>' : ''}
              <span class="proj-group-count">${g.items.length}</span>
            </button>
            ${addBtn}
          </div>
          <div class="proj-group-body">${g.items.map(renderDesktopCard).join('')}</div>
        </div>
      `;
    }
    box.innerHTML = html;
    syncSlidingTabs($('sidebar'));
    return;
  }

  // Flat All Conversations grouped by time bucket (置顶 / 今天 / 昨天 / 更早) strictly by latest activity time
  const groups = new Map();
  for (const c of list) {
    const refTime = c.lastActivityAt || c.updatedAt;
    const b = timeBucket(refTime, state.sortMode === 'pinned_updated' && c.pinned);
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(c);
  }

  let html = '';
  for (const [label, items] of groups.entries()) {
    html += `<div class="list-section-head"><span>${escapeHtml(label)}</span><span>${items.length}</span></div>`;
    html += items.map(renderDesktopCard).join('');
  }
  box.innerHTML = html;
  syncSlidingTabs($('sidebar'));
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
      <span class="steps-banner-chevron ${isOpen ? 'open' : ''}">${ico('chevronDown', 'ico-xs')}</span>
    </button>
    ${listHtml}
  `;
}

function renderTopbar() {
  const titleEl = $('stageTitle');
  const subEl = $('stageSub');
  if (state.activeKind === 'lan' && state.activeSession) {
    const s = state.activeSession;
    titleEl.textContent = s.title || '新对话';
    titleEl.title = s.originalTitle ? `${s.title}（原：${s.originalTitle}）` : (s.title || '');
    const att = getConvAttention(s);
    const meta = ATTENTION_META[att];
    const folder = s.cwd ? s.cwd.split('/').filter(Boolean).pop() || '/' : '';
    const modelNice = formatModelDisplay(s.modelId || getEffectiveModelState().modelVal);
    const parts = [
      `<span class="topbar-sub-state"><span class="dot ${meta.dotCls}"></span><span>${meta.label}</span></span>`,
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
      ? `<span class="topbar-sub-state"><span class="dot ${meta.dotCls}"></span><span>${meta.label}</span></span>`
      : `<span>${relTime(d.updatedAt)}</span>`;
    const modelRaw = ls?.modelId || d.model || '';
    const modelNice = formatModelDisplay(modelRaw);
    const parts = [stateStr];
    if (d.projectName) parts.push(`<span class="topbar-sub-sep">·</span><span title="${escapeHtml(d.workspacePath || d.projectName)}">${escapeHtml(d.projectName)}</span>`);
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
    return;
  }

  // 1. Subagent parent back button (only when navigated into a child)
  if (backBtn) {
    const parentEntry = state.desktopNavStack[state.desktopNavStack.length - 1];
    if (isDesk && parentEntry) {
      backBtn.classList.remove('hidden');
      backBtn.title = `返回 ${parentEntry.title}`;
    } else {
      backBtn.classList.add('hidden');
    }
  }

  // 2. Compact Swarm / Chat view toggle in topbar (only when session has Swarm)
  if (swarmBox) {
    if (targetObj.swarm) {
      const mode = isLan ? state.lanViewMode : state.desktopViewMode;
      const attr = isLan ? 'data-lview' : 'data-dview';
      swarmBox.classList.remove('hidden');
      swarmBox.innerHTML = `
        <div class="seg-tabs topbar-seg" data-sliding-tabs="1">
          <button type="button" class="seg-tab ${mode === 'swarm' ? 'active' : ''}" ${attr}="swarm">${ico('users', 'ico-xs')}<span>Swarm</span></button>
          <button type="button" class="seg-tab ${mode === 'chat' ? 'active' : ''}" ${attr}="chat">${ico('chat', 'ico-xs')}<span>对话</span></button>
        </div>
      `;
      syncSlidingTabs(swarmBox);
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
        <button type="button" class="session-more-item" role="menuitem" id="ctxExportBtn">${ico('download', 'ico-xs')}<span>导出 Markdown</span></button>
        <button type="button" class="session-more-item" role="menuitem" id="ctxCollapseAllBtn">${ico('chevronsDownUp', 'ico-xs')}<span>折叠全部步骤</span></button>
        ${isDesk ? `<button type="button" class="session-more-item" role="menuitem" id="ctxRefreshBtn">${ico('refresh', 'ico-xs')}<span>立即同步记录</span></button>` : ''}
        <div class="session-more-sep"></div>
        <button type="button" class="session-more-item ${targetObj.archived ? '' : 'danger'}" role="menuitem" id="ctxArchiveBtn">${ico('archive', 'ico-xs')}<span>${targetObj.archived ? '取消归档' : '归档会话'}</span></button>
      `;
    }
  }

  // 4. Slim 1-line collapsible task steps progress bar
  renderStepsBanner();
}

function renderPermissions() {
  const banner = $('permBanner');
  if (!state.pendingPermissions.length) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const p = state.pendingPermissions[0];
  const tc = p.toolCall || {};
  const cmdText = tc.args?.CommandLine || tc.title || JSON.stringify(tc.args || tc.rawInput || {}, null, 2);
  const otherHint = state.pendingPermissions.length > 1 ? `（还有 ${state.pendingPermissions.length - 1} 项）` : '';

  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="perm-banner-head">
      <span style="display:inline-flex;align-items:center;gap:6px;">${ico('shieldAlert', 'ico-sm')}<span>请求执行权限：${escapeHtml(tc.name || '工具调用')} ${otherHint}</span></span>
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
  const isDesktop = item.source === 'desktop' || state.activeKind === 'desktop';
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
  const isDesktop = item.source === 'desktop' || state.activeKind === 'desktop';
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

function renderChat(autoScroll) {
  const inner = $('chatInner');

  if (state.activeKind === 'desktop' && state.activeDesktop && state.activeDesktop.swarm && state.desktopViewMode === 'swarm') {
    inner.innerHTML = renderSwarmOverview(state.activeDesktop);
    syncSlidingTabs(inner);
    if (autoScroll) handleAutoScrollOnNewContent();
    return;
  }

  if (state.activeKind === 'lan' && state.activeSession && state.activeSession.swarm && state.lanViewMode === 'swarm') {
    inner.innerHTML = renderSwarmOverview(state.activeSession);
    syncSlidingTabs(inner);
    if (autoScroll) handleAutoScrollOnNewContent();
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
      return;
    }
    inner.innerHTML = renderTimelineBlocks(items);
    if (autoScroll) handleAutoScrollOnNewContent();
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
      return;
    }
    let html = deskItems.length ? renderTimelineBlocks(deskItems, { sliceWindow: true }) : '';
    if (linkedItems.length) {
      html += `<div class="handoff-divider"><span>原地续聊 · 本地引擎已接管上下文</span></div>`;
      html += renderTimelineBlocks(linkedItems, { cleanHandoff: true, sliceWindow: false });
    }
    inner.innerHTML = html;
    if (autoScroll) handleAutoScrollOnNewContent();
    return;
  }

  const verLabel = appVerMeta?.getAttribute('content') || 'v2.5.0';
  inner.innerHTML = `
    <div class="empty-state">
      <img src="icon.svg" alt="Antigravity" class="lock-logo" />
      <h2>Antigravity LAN ${escapeHtml(verLabel)}</h2>
      <p>在左侧选择一个会话继续对话，或点击「新建会话」从已有工作区快速开启 Agent 任务。</p>
    </div>
  `;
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
  const allOpts = thoughtOpt?.options || [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
    { value: 'xhigh', name: 'Extra' },
  ];
  const allowedIds = state.modelThoughtLevels?.[modelVal];
  if (Array.isArray(allowedIds)) {
    return allOpts.filter((o) => allowedIds.includes(o.value));
  }
  if (/orchestrator/i.test(modelVal || '')) return [];
  return allOpts.filter((o) => o.value !== 'xhigh');
}

function getEffectiveModelState() {
  const writable = getActiveWritableSession();
  const liveOpts = Array.isArray(writable?.configOptions) && writable.configOptions.length
    ? writable.configOptions
    : state.knownConfigOptions || [];
  const modelOpt = liveOpts.find((o) => o.id === 'model') || null;
  const thoughtOpt = liveOpts.find((o) => o.id === 'thought_level') || null;
  const modelVal = writable
    ? (modelOpt?.currentValue || writable.modelId || state.pendingModelId || state.config?.defaultModel || '')
    : (state.pendingModelId || state.config?.defaultModel || modelOpt?.currentValue || '');
  const allowedThoughts = getAllowedThoughtLevels(modelVal, thoughtOpt);
  let thoughtVal = writable
    ? (thoughtOpt?.currentValue || state.pendingThoughtLevel || state.config?.defaultThoughtLevel || '')
    : (state.pendingThoughtLevel || state.config?.defaultThoughtLevel || thoughtOpt?.currentValue || '');
  if (allowedThoughts.length > 0 && !allowedThoughts.some((t) => t.value === thoughtVal)) {
    thoughtVal = allowedThoughts.find((t) => t.value === 'high')?.value || allowedThoughts[0].value;
  }
  if (allowedThoughts.length === 0) thoughtVal = '';

  const modelName = modelOpt?.options?.find((o) => o.value === modelVal)?.name
    || (modelVal ? modelVal : '默认模型');
  const thoughtName = allowedThoughts.find((o) => o.value === thoughtVal)?.name || '';
  return { writable, modelOpt, thoughtOpt, allowedThoughts, modelVal, thoughtVal, modelName, thoughtName };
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

  // Place Orchestrator right after Gemini 4 family and before Claude family
  const geminiModels = regularModels.filter((m) => /gemini/i.test(m.value));
  const otherModels = regularModels.filter((m) => !/gemini/i.test(m.value));

  const renderRegularRow = (m) => {
    const isSel = m.value === modelVal;
    const allowed = getAllowedThoughtLevels(m.value, thoughtOpt);
    return `
      <div class="model-pop-group ${isSel ? 'selected' : ''}">
        <button type="button" class="model-pop-row ${isSel ? 'active' : ''}" data-pick-model="${escapeHtml(m.value)}">
          <span class="model-pop-name">${escapeHtml(m.name)}</span>
          ${isSel ? ico('check', 'ico-xs') : ''}
        </button>
        ${isSel && allowed.length ? `
          <div class="thought-sub-tier" role="group" aria-label="思考强度">
            <span class="thought-sub-label">${ico('brain', 'ico-xs')}<span>思考强度</span></span>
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

  const orchRowHtml = orchModels.length ? `
    <div class="model-pop-group ${isOrchSelected ? 'selected' : ''}">
      <button type="button" class="model-pop-row ${isOrchSelected ? 'active' : ''}" data-pick-model="${escapeHtml(isOrchSelected ? modelVal : orchModels[0].value)}">
        <span class="model-pop-name">Orchestrator</span>
        ${isOrchSelected ? ico('check', 'ico-xs') : ''}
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
      <span>选择模型与思考强度</span>
      <span class="model-pop-hint">实时对齐桌面端</span>
    </div>
    <div class="model-pop-list">
      ${geminiModels.map(renderRegularRow).join('')}
      ${orchRowHtml}
      ${otherModels.map(renderRegularRow).join('')}
    </div>
    <div class="model-pop-foot">
      <span class="model-pop-hint">${isAlreadyDefault ? '已是新建会话默认配置' : '当前切换仅作用于本会话'}</span>
      ${!isAlreadyDefault ? `<button type="button" class="btn btn-ghost btn-xs" data-save-default-model="1">设为新建默认</button>` : ''}
    </div>
  `;
}

function syncPopoverFocusBlur() {
  const anyOpen = Boolean(
    state.modelPopoverOpen
    || state.pluginPopoverOpen
    || state.tplPopoverOpen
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
  if (isRunning && !(state.activeKind === 'desktop' && state.desktopSendMode === 'dispatch')) {
    if (state.runningSendPolicy === 'interrupt') {
      await dispatchMessagePayload({ text: mergedText, atts: [], interrupt: true });
    } else {
      state.messageQueue.push({
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        targetKey: getCurrentTargetKey(),
        text: mergedText,
        attachments: [],
        createdAt: Date.now(),
      });
      renderQueueStrip();
      showToast(`已将 ${valid.length} 条旁路结论加入主会话待发队列`, 2400);
    }
  } else {
    await dispatchMessagePayload({ text: mergedText, atts: [], interrupt: false });
    showToast(`已将 ${valid.length} 条旁路结论合并进主会话`, 2200);
  }

  if (info) {
    try {
      const res = await api('/api/btw/thread/merge', {
        method: 'POST',
        body: JSON.stringify({ kind: info.kind, id: info.id, btwIds }),
      });
      if (Array.isArray(res?.entries)) {
        state.btwThreads.set(info.key, res.entries);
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
  strip.classList.remove('hidden');
  strip.innerHTML = `
    <div class="queue-strip-head">
      <span class="queue-strip-title">${ico('clock', 'ico-xs')}<span>待发队列 (${list.length}) · 当前回合结束后自动发出</span></span>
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
  try {
    await api(`/api/sessions/${encodeURIComponent(runningSess.id)}/cancel`, { method: 'POST' });
    sfx.error();
    showToast('已发送停止信号');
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
  if (state.activeKind === 'desktop' && state.activeDesktop) {
    url = `/api/desktop/conversations/${encodeURIComponent(state.activeDesktop.id)}/btw`;
    payload.cwd = state.activeDesktop.workspacePath || state.config?.defaultCwd || '';
  } else if (state.activeKind === 'lan' && state.activeSession) {
    url = `/api/sessions/${encodeURIComponent(state.activeSession.id)}/btw`;
    payload.cwd = state.activeSession.cwd || state.config?.defaultCwd || '';
  } else {
    await createLanSession(state.config?.defaultCwd || '/');
    if (!state.activeSession) return;
    url = `/api/sessions/${encodeURIComponent(state.activeSession.id)}/btw`;
    payload.cwd = state.activeSession.cwd || state.config?.defaultCwd || '';
  }

  try {
    const res = await api(url, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const curKey = getCurrentTargetKey();
    if (res?.btwId && curKey) {
      upsertLocalBtwEntry(curKey, {
        btwId: res.btwId,
        targetKind: state.activeKind === 'desktop' ? 'desktop' : 'lan',
        targetId: state.activeKind === 'desktop' ? state.activeDesktop?.id : state.activeSession?.id,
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
    if ($('rightPane').classList.contains('collapsed') || state.rightTab !== 'btw') {
      openBtwPanel({ focusInput: false });
    } else {
      renderRightPane();
      scrollRightBtwBottom();
    }
  } catch (err) {
    sfx.error();
    showToast(`旁路提问发送失败：${err.message}`, 3500);
  }
}

async function dispatchMessagePayload({ text, atts = [], interrupt = false }) {
  // Case 1: Currently viewing a Desktop conversation -> IN-PLACE continuation or Dispatch
  if (state.activeKind === 'desktop' && state.activeDesktop) {
    if (state.desktopSendMode === 'dispatch') {
      showToast('正在派单给桌面端...', 2500);
      try {
        await api('/api/desktop/dispatch', {
          method: 'POST',
          body: JSON.stringify({
            prompt: text,
            model: state.pendingModelId || state.config?.defaultModel || 'pro',
            projectId: state.activeDesktop.projectId || '',
          }),
        });
        sfx.success();
        showToast('已派单至桌面端 Antigravity');
        setTimeout(loadDesktopSessions, 1500);
      } catch (err) {
        sfx.error();
        showToast(`桌面派单失败：${err.message}`, 4000);
      }
      return;
    }

    const targetCwd = state.activeDesktop.workspacePath || state.config?.defaultCwd || '/';
    let optId = null;
    if (state.linkedSession) {
      optId = `opt_${Date.now()}`;
      state.linkedSession.items.push({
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

    showToast(interrupt ? '正在中断当前回合并插话...' : (state.linkedSession ? '正在原地续聊...' : `正在项目「${state.activeDesktop.projectName || '默认'}」中原地续聊...`), 2400);
    try {
      const res = await api(`/api/desktop/conversations/${encodeURIComponent(state.activeDesktop.id)}/handoff`, {
        method: 'POST',
        body: JSON.stringify({
          cwd: targetCwd,
          followUp: text,
          attachments: atts,
          autoSend: true,
          interrupt,
          modelId: state.pendingModelId || undefined,
          thoughtLevel: state.pendingThoughtLevel || undefined,
        }),
      });
      hideToast();
      state.linkedSession = res.session;
      if (res.userItem && !state.linkedSession.items.some((x) => x.id === res.userItem.id)) {
        state.linkedSession.items.push(res.userItem);
      }
      state.activeDesktop.linkedLanSessionId = res.session.id;
      bumpConversationActivityLocal(state.activeDesktop.id);
      if (state.desktopViewMode === 'swarm') state.desktopViewMode = 'chat';
      state.userScrolledUp = false;
      await loadLanSessions();
      renderAll();
      scrollToBottom(true);
    } catch (err) {
      if (optId && state.linkedSession) {
        state.linkedSession.items = state.linkedSession.items.filter((x) => x.id !== optId);
      }
      $('promptInput').value = text;
      saveCurrentDraft();
      autoResizeTextarea();
      sfx.error();
      renderChat(false);
      showToast(err.message, 4000);
    }
    return;
  }

  // Case 2: No active session yet -> auto create in defaultCwd
  if (!state.activeSession) {
    await createLanSession(state.config?.defaultCwd || '/');
    if (!state.activeSession) return;
  }

  // Case 3: Active standalone LAN session
  const optItem = {
    id: `opt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    type: 'user',
    text,
    attachments: atts,
    ts: Date.now(),
    _optimistic: true,
  };
  state.activeSession.items.push(optItem);
  if (state.lanViewMode === 'swarm') state.lanViewMode = 'chat';
  state.userScrolledUp = false;
  renderChat(true);

  try {
    const res = await api(`/api/sessions/${encodeURIComponent(state.activeSession.id)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ text, attachments: atts, interrupt }),
    });
    if (res?.item) {
      const idx = state.activeSession.items.findIndex((x) => x.id === optItem.id);
      if (idx >= 0) {
        if (state.activeSession.items.some((x) => x.id === res.item.id)) {
          state.activeSession.items.splice(idx, 1);
        } else {
          state.activeSession.items[idx] = res.item;
        }
      } else if (!state.activeSession.items.some((x) => x.id === res.item.id)) {
        state.activeSession.items.push(res.item);
      }
      if (res.title) {
        state.activeSession.title = res.title;
        updateLanListTitle(state.activeSession.id, res.title);
      }
      state.activeSession.status = 'running';
      state.activeSession.attentionState = 'running';
      bumpConversationActivityLocal(state.activeSession.id);
      renderTopbar();
      renderActiveTasksPill();
      renderComposerState();
      renderChat(true);
    }
  } catch (err) {
    state.activeSession.items = state.activeSession.items.filter((x) => x.id !== optItem.id);
    $('promptInput').value = text;
    saveCurrentDraft();
    autoResizeTextarea();
    sfx.error();
    renderChat(false);
    showToast(err.message, 4000);
  }
}

async function drainMessageQueueForTarget(targetKey) {
  if (!targetKey || state.drainingQueue) return;
  const idx = state.messageQueue.findIndex((q) => q.targetKey === targetKey);
  if (idx < 0) return;
  const writable = getActiveWritableSession();
  if (writable && (writable.status === 'running' || writable.status === 'awaiting_permission')) return;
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
  const input = $('promptInput');
  const text = input.value.trim();
  const atts = [...state.attachments];
  if (!text && !atts.length) return;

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
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    try {
      const res = await api('/api/upload', {
        method: 'POST',
        body: JSON.stringify({
          name: file.name || `screenshot_${Date.now()}.png`,
          mimeType: file.type || 'application/octet-stream',
          base64,
        }),
      });
      hideToast();
      state.attachments.push(res.attachment);
      renderAttachStrip();
    } catch (err) {
      showToast(`上传失败: ${err.message}`, 3500);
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

// --- Shared Workbench Popovers (Plugin Chinese Selector + Shared Prompt Templates) ---
function getActiveWorkspaceForWorkbench() {
  if (state.activeKind === 'desktop' && state.activeDesktop?.workspacePath) return state.activeDesktop.workspacePath;
  if (state.activeKind === 'lan' && state.activeSession?.cwd) return state.activeSession.cwd;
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
            ${groups.length ? groups.map((g) => `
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
            `).join('') : '<div class="wb-empty-note">未找到匹配的插件或技能</div>'}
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

// --- Right Pane (Files, Artifacts, Subagents & Side-Questions) ---
function openRightPane(tab = 'files') {
  state.rightTab = tab;
  $('rightPane').classList.remove('collapsed');
  if (window.innerWidth <= 1120) $('mobileBackdrop').classList.remove('hidden');
  syncDrawerFocusBlur();
  syncBtwTriggerUi();
  renderRightPane();
}

function closeRightPane() {
  $('rightPane').classList.add('collapsed');
  if (!$('sidebar').classList.contains('open')) $('mobileBackdrop').classList.add('hidden');
  syncDrawerFocusBlur();
  syncBtwTriggerUi();
}

async function loadFsDir(dirPath) {
  try {
    state.previewData = null;
    state.fsListing = await api(`/api/fs/list?path=${encodeURIComponent(dirPath || state.fsPath || '/')}`);
    state.fsPath = state.fsListing.path;
    renderRightPane();
  } catch (err) {
    showToast(err.message, 3000);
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

function renderRightPane() {
  $('rightTabFiles').classList.toggle('active', state.rightTab === 'files');
  $('rightTabArtifacts').classList.toggle('active', state.rightTab === 'artifacts');
  $('rightTabSubagents').classList.toggle('active', state.rightTab === 'subagents');
  $('rightTabBtw').classList.toggle('active', state.rightTab === 'btw');
  const subCount = (state.activeDesktop?.subagents || []).length;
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
    const subs = state.activeDesktop?.subagents || [];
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

  if (!state.fsListing) {
    body.innerHTML = `<div style="padding:16px;color:var(--text-dim);font-size:13px;">正在读取目录...</div>`;
    loadFsDir(state.activeSession?.cwd || state.fsPath || state.config?.defaultCwd || '/');
    return;
  }

  const l = state.fsListing;
  const crumbs = l.breadcrumbs.slice(-4).map((b) =>
    `<button class="crumb-btn" data-fs-dir="${escapeHtml(b.path)}">${escapeHtml(b.name)}</button>`,
  ).join('');

  body.innerHTML = `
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

// --- Lightbox ---
function openLightbox(src) {
  const img = $('lightboxImg');
  img.src = src;
  img.style.transform = 'scale(1)';
  img.dataset.zoomed = '0';
  $('lightboxDownload').href = src;
  $('lightboxOverlay').classList.remove('hidden');
  SpireUIStack.push('lightbox', closeLightbox);
  sfx.modalOpen();
}

function closeLightbox() {
  if ($('lightboxOverlay').classList.contains('hidden')) return;
  $('lightboxOverlay').classList.add('hidden');
  $('lightboxImg').removeAttribute('src');
  SpireUIStack.pop('lightbox');
  sfx.modalClose();
}

// --- Modals ---
function openModal(title, html) {
  const wasHidden = $('modalOverlay').classList.contains('hidden');
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modalOverlay').classList.remove('hidden');
  SpireUIStack.push('modal', closeModal);
  if (wasHidden) sfx.modalOpen();
}

function closeModal() {
  if ($('modalOverlay').classList.contains('hidden')) return;
  $('modalOverlay').classList.add('hidden');
  SpireUIStack.pop('modal');
  sfx.modalClose();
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
  const all = buildUnifiedConversations().filter((c) => !c.archived);
  const currentConv = all.find((c) => isCurrentConv(c)) || null;
  const others = all
    .filter((c) => !isCurrentConv(c) && getConvAttention(c) !== 'idle')
    .sort((a, b) => {
      const pa = ATTENTION_META[getConvAttention(a)].priority;
      const pb = ATTENTION_META[getConvAttention(b)].priority;
      if (pa !== pb) return pa - pb;
      return (Date.parse(b.lastActivityAt || b.updatedAt || 0) || 0) - (Date.parse(a.lastActivityAt || a.updatedAt || 0) || 0);
    });

  const renderTaskRow = (c, isCurrent = false) => {
    const att = getConvAttention(c);
    const meta = ATTENTION_META[att];
    const jumpAttr = c._kind === 'lan'
      ? `data-jump-lan="${escapeHtml(c.id)}" data-cwd="${escapeHtml(c.cwd || '')}"`
      : `data-jump-desk="${escapeHtml(c.id)}"`;
    const subParts = [c.projectName || ''];
    if (c.hasSwarm) subParts.push('Swarm');
    const subText = subParts.filter(Boolean).join(' · ') || '会话';
    return `
      <button type="button" class="session-item task-modal-row ${isCurrent ? 'active is-current' : ''}" ${jumpAttr}>
        <div class="session-item-top">
          <span class="dot ${meta.dotCls}"></span>
          <span class="session-item-title">${escapeHtml(c.title)}</span>
          ${isCurrent ? '<span class="session-current-tag">当前</span>' : ''}
          <span class="session-state-tag ${att}">${meta.label}</span>
        </div>
        <div class="session-item-meta">
          <span>${escapeHtml(subText)}</span>
          <span>${relTime(c.lastActivityAt || c.updatedAt)}</span>
        </div>
      </button>
    `;
  };

  const ordered = [];
  if (currentConv) ordered.push(renderTaskRow(currentConv, true));
  for (const c of others) ordered.push(renderTaskRow(c, false));

  const activeTotal = all.filter((c) => getConvAttention(c) !== 'idle').length;
  openModal('进行中与待处理会话', `
    ${ordered.length ? `
      <div class="card-block">
        <div class="row-between">
          <strong style="font-size:13px;">状态总览（当前会话置顶 · 共 ${activeTotal} 个进行中/待处理）</strong>
        </div>
        ${ordered.join('')}
      </div>
    ` : '<div style="color:var(--text-muted);font-size:13.5px;">当前所有会话均处于空闲状态。</div>'}
  `);
  $('modalBody').querySelectorAll('[data-jump-desk]').forEach((b) => {
    b.onclick = () => { closeModal(); openDesktopConversation(b.dataset.jumpDesk); };
  });
  $('modalBody').querySelectorAll('[data-jump-lan]').forEach((b) => {
    b.onclick = () => { closeModal(); openLanSession(b.dataset.jumpLan, b.dataset.cwd); };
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
        tag: entry.tag || '已有工作区',
      });
    } else {
      if (entry.count > prev.count) prev.count = entry.count;
      if (entry.activeCount > prev.activeCount) prev.activeCount = entry.activeCount;
      if (entry.isPinned) prev.isPinned = true;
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
      <button type="button" class="ws-card ${w.isCurrent ? 'current' : ''}" data-create-ws="${escapeHtml(w.path)}">
        <div class="ws-card-top">
          <span class="ws-card-name">${ico('folder', 'ico-sm')}<span>${escapeHtml(w.name)}</span></span>
          <span class="ws-card-badges">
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
        createLanSession(btn.dataset.createWs);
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
    $('modalStartHereBtn').onclick = () => createLanSession($('modalCwdInput').value.trim());
    $('modalPinDirBtn').onclick = async () => {
      const p = $('modalCwdInput').value.trim();
      const cur = state.config.pinnedWorkspaces || [];
      const exists = cur.some((w) => w.path === p);
      const next = exists ? cur.filter((w) => w.path !== p) : [{ name: p.split('/').filter(Boolean).pop() || p, path: p }, ...cur];
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ pinnedWorkspaces: next }) });
      state.config = res.config;
      sfx.toggle(!exists);
      openNewSessionModal(p, { openBrowser: true });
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
      await api('/api/desktop/dispatch', {
        method: 'POST',
        body: JSON.stringify({ title, model, prompt }),
      });
      closeModal();
      showToast('已派单给桌面端 Antigravity');
      setTimeout(loadDesktopSessions, 1500);
    } catch (err) {
      showToast(err.message, 4000);
    }
  };

  $('fallbackLanBtn').onclick = async () => {
    const prompt = $('dispatchPrompt').value.trim();
    if (!prompt) return showToast('请输入任务内容');
    await createLanSession(state.config?.defaultCwd || '/');
    if (state.activeSession) {
      await api(`/api/sessions/${encodeURIComponent(state.activeSession.id)}/prompt`, {
        method: 'POST',
        body: JSON.stringify({ text: prompt }),
      });
    }
  };
}

async function openQuotaModal() {
  openModal('账号额度状态 (agy usage)', `<div style="color:var(--text-muted);font-size:13.5px;">正在刷新额度...</div>`);
  await loadUsage(true);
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
        <span>功能交互微音效（发送、切换、折叠、弹窗）</span>
        <input type="checkbox" id="setUiSfx" ${sfx.isUiEnabled() ? 'checked' : ''} />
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
          <label>默认思考强度（模型下一级）</label>
          <div class="seg-tabs seg-4" data-sliding-tabs="1" id="setDefaultThoughtTabs">
            ${thoughts.map((t) => `<button type="button" class="seg-tab ${t.value === (c.defaultThoughtLevel || '') ? 'active' : ''}" data-def-thought="${escapeHtml(t.value)}">${escapeHtml(t.name)}</button>`).join('')}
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
      <strong style="font-size:13.5px;display:inline-flex;align-items:center;gap:6px;">${ico('globe', 'ico-sm')}<span>iPhone / iPad 访问地址</span></strong>
      <div style="font-size:12.5px;color:var(--text-muted)">Safari 打开后点「分享 → 添加到主屏幕」即可获独立全屏 PWA 体验。</div>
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
      showToast(err.message, 3200);
    }
  };

  $('demoSfxBtn').onclick = () => sfx.demo();
  $('setUiSfx').onchange = (e) => {
    sfx.setUiEnabled(e.target.checked);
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
  $('setSfxVol').onchange = () => sfx.tap();

  $('modalBody').querySelectorAll('[data-copy-text]').forEach((btn) => {
    btn.onclick = async () => {
      await navigator.clipboard.writeText(btn.dataset.copyText).catch(() => {});
      sfx.success();
      showToast('已复制地址');
    };
  });

  $('setAutoApprove').onchange = async (e) => {
    const res = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ autoApprovePermissions: e.target.checked }),
    });
    state.config = res.config;
    const writable = getActiveWritableSession();
    if (writable) writable.autoApprove = e.target.checked;
    sfx.toggle(e.target.checked);
    renderComposerMeta();
    showToast(e.target.checked ? '已开启全自动放行（全局与当前会话已同步）' : '已切换为手动审批');
  };

  $('setDefaultModelGrid')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-def-model]');
    if (!btn) return;
    const val = btn.dataset.defModel;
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
  });

  $('setDefaultThoughtTabs')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-def-thought]');
    if (!btn) return;
    const val = btn.dataset.defThought;
    const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ defaultThoughtLevel: val }) });
    state.config = res.config;
    state.pendingThoughtLevel = val;
    $('setDefaultThoughtTabs').querySelectorAll('[data-def-thought]').forEach((el) => {
      el.classList.toggle('active', el.dataset.defThought === val);
    });
    sfx.tap();
    syncSlidingTabs($('modalBody'));
    renderComposerMeta();
    showToast('已保存默认思考强度');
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
    await api('/api/settings/devices/revoke', { method: 'POST', body: JSON.stringify({ allOthers: true }) });
    sfx.toggle(false);
    showToast('已踢出其他设备');
    openSettingsModal();
  };

  $('logoutBtn').onclick = async () => {
    await api('/api/auth/logout', { method: 'POST' });
    closeModal();
    showLockScreen();
  };
}

// --- Mobile Drawers & Sidebar Active Focus ---
function focusActiveSessionInSidebar() {
  const all = buildUnifiedConversations();
  const activeItem = all.find((c) => isCurrentConv(c));
  if (activeItem && state.groupMode === 'project') {
    const grpKey = (state.sortMode === 'pinned_updated' && state.filterMode !== 'archived' && activeItem.pinned)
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
  syncDrawerFocusBlur();
  focusActiveSessionInSidebar();
}

function closeMobileDrawers() {
  $('sidebar').classList.remove('open');
  if (window.innerWidth <= 1120) $('rightPane').classList.add('collapsed');
  $('mobileBackdrop').classList.add('hidden');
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
  $('lightboxClose').onclick = closeLightbox;
  $('lightboxOverlay').addEventListener('click', (e) => {
    if (e.target === $('lightboxOverlay')) closeLightbox();
  });
  $('lightboxImg').addEventListener('click', () => {
    const img = $('lightboxImg');
    const z = img.dataset.zoomed === '1';
    img.dataset.zoomed = z ? '0' : '1';
    img.style.transform = z ? 'scale(1)' : 'scale(2)';
    sfx.toggle(!z);
  });

  let searchTimer = null;
  $('sidebarSearch').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderSidebar();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadDesktopSessions(), 260);
  });

  $('backParentBtn').onclick = () => {
    const prev = state.desktopNavStack.pop();
    if (prev) openDesktopConversation(prev.id, { resetStack: false });
  };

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
    state.sortMode = opt.dataset.sortVal === 'updated' ? 'updated' : 'pinned_updated';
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

  $('brandVersionPill').onclick = () => openChangelogModal();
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
  $('rightTabFiles').onclick = () => { state.rightTab = 'files'; state.previewData = null; sfx.tap(); renderRightPane(); syncSlidingTabs($('rightPane')); };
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
      return createLanSession(addBtn.dataset.projNew);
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
      if (el.open) state.openDetailsKeys.add(el.dataset.dkey);
      else state.openDetailsKeys.delete(el.dataset.dkey);
      sfx.toggle(el.open);
    }
  }, true);

  // Chat inner clicks: load earlier, swarm sub-tabs, ask_question cards, code copy, lightbox, subagent/worker jump, message copy/quote/retry
  $('chatInner').addEventListener('click', async (e) => {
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
      state.pendingModelId = val;
      const writable = getActiveWritableSession();
      if (writable) {
        const res = await api(`/api/sessions/${encodeURIComponent(writable.id)}/config`, {
          method: 'POST',
          body: JSON.stringify({ configId: 'model', value: val }),
        }).catch((err) => { showToast(err.message); return null; });
        if (res?.configOptions) {
          writable.configOptions = res.configOptions;
          state.knownConfigOptions = res.configOptions;
        }
      }
      renderTopbar();
      renderComposerMeta();
      renderModelPopover();
      return;
    }
    const pickThought = e.target.closest('[data-pick-thought]');
    if (pickThought) {
      const val = pickThought.dataset.pickThought;
      sfx.command();
      state.pendingThoughtLevel = val;
      const writable = getActiveWritableSession();
      if (writable) {
        const res = await api(`/api/sessions/${encodeURIComponent(writable.id)}/config`, {
          method: 'POST',
          body: JSON.stringify({ configId: 'thought_level', value: val }),
        }).catch((err) => { showToast(err.message); return null; });
        if (res?.configOptions) {
          writable.configOptions = res.configOptions;
          state.knownConfigOptions = res.configOptions;
        }
      }
      renderTopbar();
      renderComposerMeta();
      hideModelPopover();
      showToast(`思考强度已切至 ${pickThought.textContent}`, 1400);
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
  });

  $('queueStrip').addEventListener('click', async (e) => {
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
      const selStart = e.target.selectionStart;
      renderPluginPopover();
      const nextInp = $('lanCapSearch');
      if (nextInp) {
        nextInp.focus();
        if (typeof selStart === 'number') nextInp.setSelectionRange(selStart, selStart);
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

  const ta = $('promptInput');
  ta.addEventListener('input', () => {
    saveCurrentDraft();
    autoResizeTextarea();
    if (ta.value.startsWith('/') && !ta.value.includes(' ')) showSlashPopover(ta.value.slice(1));
    else hideSlashPopover();
  });

  // Cmd+V / Ctrl+V screenshot paste upload
  ta.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      handleFilesPicked(files);
    }
  });

  const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouch) {
      e.preventDefault();
      handleSendOrStop();
    } else if (e.key === 'Escape') {
      hideSlashPopover();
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
      if (!$('slashPopover').classList.contains('hidden')) { hideSlashPopover(); return; }
    }
    if (!state.authenticated || !(e.metaKey || e.ctrlKey)) return;
    const k = e.key.toLowerCase();
    if (k === 'f' && e.shiftKey) {
      e.preventDefault();
      openChatSearch();
    } else if (k === 'k') {
      e.preventDefault();
      if (window.innerWidth <= 820) openSidebar();
      $('sidebarSearch').focus();
      $('sidebarSearch').select();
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

  // iPhone wake-from-background silent self-healing sync
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated) {
      if (!state.sse || state.sse.readyState === EventSource.CLOSED) connectSse();
      loadDesktopSessions();
      loadLanSessions();
      if (Date.now() - state.usageLoadedAt >= 3 * 60 * 1000) {
        loadUsage(false);
      }
      if (state.activeKind === 'desktop' && state.activeDesktop) refreshActiveDesktopSilent();
      else if (state.activeKind === 'lan' && state.activeSession) {
        api(`/api/sessions/${encodeURIComponent(state.activeSession.id)}?cwd=${encodeURIComponent(state.activeSession.cwd || '')}`)
          .then((res) => { state.activeSession = res.session; renderAll(); })
          .catch(() => {});
      }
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
  const sub = `${data?.current_version || 'v2.8.0'} · 共 ${entries.length} 个版本记录 · 单一真源 CHANGELOG.md`;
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
  try {
    const data = await api('/api/changelog');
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

function runChatSearch(rawQuery = '') {
  const q = String(rawQuery || '').trim();
  state.chatSearchQuery = q;
  clearChatSearchHighlights();
  const countEl = $('chatSearchCount');
  if (!q) {
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  // Automatically expand truncated earlier history so search never misses older messages
  if (state.chatVisibleLimit < 2000 && document.querySelector('[data-load-earlier]')) {
    state.chatVisibleLimit = 2000;
    renderChat(false);
  }

  const inner = $('chatInner');
  if (!inner) return;
  const qLower = q.toLowerCase();
  const targets = inner.querySelectorAll('.msg-user, .msg-assistant, .q-card');
  const hits = [];

  for (const root of targets) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p || p.closest('script, style, button, .md-copy-btn')) return NodeFilter.FILTER_REJECT;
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
  state.chatSearchIdx = hits.length - 1; // jump to latest match first
  applyCurrentChatSearchHit();
}

function applyCurrentChatSearchHit() {
  const hits = state.chatSearchHits;
  const countEl = $('chatSearchCount');
  if (!hits.length) {
    if (countEl) countEl.textContent = '0 / 0';
    return;
  }
  hits.forEach((el, i) => el.classList.toggle('is-current', i === state.chatSearchIdx));
  const active = hits[state.chatSearchIdx];
  if (active) {
    active.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  if (countEl) countEl.textContent = `${state.chatSearchIdx + 1} / ${hits.length}`;
}

function jumpChatSearchHit(delta = 1) {
  const hits = state.chatSearchHits;
  if (!hits.length) return;
  state.chatSearchIdx = (state.chatSearchIdx + delta + hits.length) % hits.length;
  sfx.tap();
  applyCurrentChatSearchHit();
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

initTheme();
initPokespireUI();
hydrateStaticIcons();
initVisualViewport();
initViewportLock();
wireEvents();
checkAuth();
