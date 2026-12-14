import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const SHARED_CONFIG_DIR = process.env.AW_SHARED_DIR
  ? path.resolve(process.env.AW_SHARED_DIR)
  : path.join(os.homedir(), '.config', 'aw-shared');
const SHARED_CONFIG_PATH = path.join(SHARED_CONFIG_DIR, 'config.json');
const GRILL_CARDS_PATH = path.join(SHARED_CONFIG_DIR, 'grill-cards.json');
const HANDOFFS_DIR = path.join(SHARED_CONFIG_DIR, 'handoffs');
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const HANDOFF_ID_RE = /^[a-zA-Z0-9_-]{4,96}$/;
const PLUGINS_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const SKILLS_DIR = path.join(os.homedir(), '.gemini', 'config', 'skills');

const DEFAULT_PROMPT_TEMPLATES = [
  {
    id: 'tpl-grill-spec',
    title: '先拷问对齐需求再开工',
    category: '规划',
    text: '先不要直接改代码。请用 /grill-me 方式逐题向我确认核心设计决策与边界条件（每次一题，把推荐方案放首位），全部对齐后再给出简要实施方案并动手实现。',
  },
  {
    id: 'tpl-review-only',
    title: '只读严格审查与风险清单',
    category: '审查',
    text: '请以只读审查视角检查当前改动，按 Blocker / Major / Minor 分级列出真实问题、对应文件路径与最小修复建议，不要顺手修改无关代码。',
  },
  {
    id: 'tpl-ui-polish',
    title: '前端响应式与交互自检',
    category: '前端',
    text: '请检查当前前端页面在手机竖屏/横屏、平板与桌面宽屏下的布局、安全区、横向溢出、字号与触控热区，优先修复真实问题并给出验证结果。',
  },
  {
    id: 'tpl-handoff-summary',
    title: '整理阶段交接摘要',
    category: '协作',
    text: '请把当前阶段已完成内容、改动文件清单、验证结论与下一步待办整理为一份简明清晰的结构化交接摘要。',
  },
];

// Built-in Chinese helper metadata for common official plugins (all other installed
// plugins & skills under ~/.gemini/config/ are auto-discovered dynamically).
const BUILTIN_ZH_CATALOG = {
  'gemini-api': {
    zhTitle: 'Gemini API 多模态开发套件',
    zhDesc: '覆盖 Gemini Interactions API、Live 实时语音视频、生图/视频/音乐/TTS 命令行与官方最新文档检索。',
    whenToUse: '编写调用 Gemini API 的脚本/应用，或批量生成、分析多模态素材时使用。',
    category: 'plugin',
    projectHints: [],
    quickPrompts: [
      '用 gemini-api-dev 帮我按最新 Interactions API 编写调用代码',
      '用 gemini-api-cli 帮我调用模型生成或分析多模态素材',
    ],
  },
  'chrome-devtools-plugin': {
    zhTitle: 'Chrome DevTools 深度调试',
    zhDesc: '直连 Chrome DevTools 排查网页性能（LCP）、内存泄漏、Cookie/登录态故障与无障碍（a11y）审计。',
    whenToUse: '定位前端加载慢、内存飙升、鉴权异常或实时检查 DevTools 选中节点时使用。',
    category: 'plugin',
    projectHints: ['web', 'frontend', 'site'],
    quickPrompts: [
      '用 debug-optimize-lcp 分析当前页面的首屏加载与性能瓶颈',
      '用 chrome-devtools 检查页面控制台报错与网络请求',
    ],
  },
  gdrive: {
    zhTitle: 'Google Drive 云盘管理',
    zhDesc: '搜索、浏览、下载、上传、移动、重命名 Google Drive 文件，并支持导出 PDF/Markdown/CSV 与权限检查。',
    whenToUse: '需要从 Google Drive 拉取资料、导出文档或整理云盘目录时使用。',
    category: 'plugin',
    projectHints: [],
    quickPrompts: [
      '帮我在 Google Drive 里搜索最近的策划或参考文档',
    ],
  },
};

function defaultSharedConfig() {
  return {
    version: 1,
    pinnedCommands: ['/grill-me', '/swarm', '/compact'],
    favoriteCapabilities: [],
    customDescriptions: {},
    promptTemplates: DEFAULT_PROMPT_TEMPLATES,
    uiPrefs: {
      expandedSections: ['closure'],
      uiStyle: 'pokespire',
      palette: 'obsidian',
      activeTab: 'core',
    },
  };
}

function readRawSharedConfig() {
  try {
    if (!fs.existsSync(SHARED_CONFIG_PATH)) return {};
    const raw = JSON.parse(fs.readFileSync(SHARED_CONFIG_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeRawSharedConfig(next) {
  try {
    if (!fs.existsSync(SHARED_CONFIG_DIR)) {
      fs.mkdirSync(SHARED_CONFIG_DIR, { recursive: true, mode: 0o700 });
    }
    const tmp = `${SHARED_CONFIG_PATH}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SHARED_CONFIG_PATH);
    return true;
  } catch {
    return false;
  }
}

function normalizeWorkspacesList(workspaces) {
  if (!Array.isArray(workspaces)) return [];
  return workspaces
    .filter((w) => w && typeof w.path === 'string' && w.path.trim())
    .slice(0, 30)
    .map((w) => ({
      name: String(w.name || path.basename(w.path) || w.path).trim(),
      path: String(w.path).trim(),
    }));
}

export function loadSharedWorkbenchConfig() {
  const base = defaultSharedConfig();
  try {
    if (!fs.existsSync(SHARED_CONFIG_PATH)) return base;
    const raw = JSON.parse(fs.readFileSync(SHARED_CONFIG_PATH, 'utf8'));
    if (!raw || typeof raw !== 'object') return base;
    return {
      ...raw,
      version: 1,
      pinnedCommands: Array.isArray(raw.pinnedCommands) && raw.pinnedCommands.length ? raw.pinnedCommands : base.pinnedCommands,
      favoriteCapabilities: Array.isArray(raw.favoriteCapabilities) ? raw.favoriteCapabilities : base.favoriteCapabilities,
      customDescriptions: raw.customDescriptions && typeof raw.customDescriptions === 'object' ? raw.customDescriptions : {},
      promptTemplates: Array.isArray(raw.promptTemplates) ? raw.promptTemplates : base.promptTemplates,
      pinnedWorkspaces: Array.isArray(raw.pinnedWorkspaces) ? raw.pinnedWorkspaces : [],
      pinnedWorkspacesUpdatedAt: typeof raw.pinnedWorkspacesUpdatedAt === 'string' ? raw.pinnedWorkspacesUpdatedAt : '',
      bark: raw.bark && typeof raw.bark === 'object' ? raw.bark : undefined,
      barkUpdatedAt: typeof raw.barkUpdatedAt === 'string' ? raw.barkUpdatedAt : '',
      uiPrefs: raw.uiPrefs && typeof raw.uiPrefs === 'object' ? raw.uiPrefs : base.uiPrefs,
    };
  } catch {
    return base;
  }
}

export function saveSharedWorkbenchConfig(patch = {}) {
  const cur = loadSharedWorkbenchConfig();
  const next = {
    ...cur,
    version: 1,
    pinnedCommands: Array.isArray(patch.pinnedCommands) ? patch.pinnedCommands.slice(0, 12) : cur.pinnedCommands,
    favoriteCapabilities: Array.isArray(patch.favoriteCapabilities) ? patch.favoriteCapabilities.slice(0, 40) : cur.favoriteCapabilities,
    customDescriptions: patch.customDescriptions && typeof patch.customDescriptions === 'object'
      ? { ...cur.customDescriptions, ...patch.customDescriptions }
      : cur.customDescriptions,
    promptTemplates: Array.isArray(patch.promptTemplates) ? patch.promptTemplates.slice(0, 50) : cur.promptTemplates,
    pinnedWorkspaces: Array.isArray(patch.pinnedWorkspaces)
      ? normalizeWorkspacesList(patch.pinnedWorkspaces)
      : (Array.isArray(cur.pinnedWorkspaces) ? cur.pinnedWorkspaces : []),
    uiPrefs: patch.uiPrefs && typeof patch.uiPrefs === 'object' ? { ...cur.uiPrefs, ...patch.uiPrefs } : cur.uiPrefs,
  };
  if (Array.isArray(patch.pinnedWorkspaces)) {
    next.pinnedWorkspacesUpdatedAt = patch.pinnedWorkspacesUpdatedAt || new Date().toISOString();
  }
  if (patch.bark && typeof patch.bark === 'object') {
    next.bark = {
      ...(cur.bark && typeof cur.bark === 'object' ? cur.bark : {}),
      enabled: Boolean(patch.bark.enabled),
      url: String(patch.bark.url || '').trim(),
      sound: String(patch.bark.sound || 'bell').trim(),
    };
    next.barkUpdatedAt = patch.barkUpdatedAt || new Date().toISOString();
  }
  writeRawSharedConfig(next);
  return next;
}

export function readSharedSyncFields() {
  const raw = readRawSharedConfig();
  return {
    pinnedWorkspaces: Array.isArray(raw.pinnedWorkspaces) ? normalizeWorkspacesList(raw.pinnedWorkspaces) : null,
    pinnedWorkspacesUpdatedAt: typeof raw.pinnedWorkspacesUpdatedAt === 'string' ? raw.pinnedWorkspacesUpdatedAt : '',
    bark: raw.bark && typeof raw.bark === 'object' ? raw.bark : null,
    barkUpdatedAt: typeof raw.barkUpdatedAt === 'string' ? raw.barkUpdatedAt : '',
  };
}

export function writeSharedPinnedWorkspaces(pinnedWorkspaces, updatedAt = new Date().toISOString()) {
  if (!Array.isArray(pinnedWorkspaces)) return false;
  const raw = readRawSharedConfig();
  return writeRawSharedConfig({
    ...raw,
    pinnedWorkspaces: normalizeWorkspacesList(pinnedWorkspaces),
    pinnedWorkspacesUpdatedAt: updatedAt,
  });
}

export function writeSharedBarkConfig(bark, updatedAt = new Date().toISOString()) {
  if (!bark || typeof bark !== 'object') return false;
  const raw = readRawSharedConfig();
  return writeRawSharedConfig({
    ...raw,
    bark: {
      ...(raw.bark && typeof raw.bark === 'object' ? raw.bark : {}),
      enabled: Boolean(bark.enabled),
      url: String(bark.url || '').trim(),
      sound: String(bark.sound || 'bell').trim(),
    },
    barkUpdatedAt: updatedAt,
  });
}

export function getSharedPinnedWorkspaces() {
  const fields = readSharedSyncFields();
  return Array.isArray(fields.pinnedWorkspaces) ? fields.pinnedWorkspaces : [];
}

export function syncSharedPinnedWorkspaces(workspaces = [], updatedAt = new Date().toISOString()) {
  if (!Array.isArray(workspaces)) return [];
  const cleaned = normalizeWorkspacesList(workspaces);
  writeSharedPinnedWorkspaces(cleaned, updatedAt);
  return cleaned;
}

// --- Cross-Engine Atomic Handoff Exchange Box (~/.config/aw-shared/handoffs/) ---

export function pruneExpiredHandoffs(arg = HANDOFF_TTL_MS) {
  const dir = typeof arg === 'string' ? arg : HANDOFFS_DIR;
  const maxAgeMs = typeof arg === 'number' && Number.isFinite(arg) ? arg : HANDOFF_TTL_MS;
  try {
    if (!fs.existsSync(dir)) return 0;
    const now = Date.now();
    let removed = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const fp = path.join(dir, ent.name);
      try {
        const st = fs.statSync(fp);
        let ts = st.mtimeMs;
        try {
          const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const parsed = Date.parse(doc?.createdAt || '');
          if (Number.isFinite(parsed)) ts = parsed;
        } catch {}
        if (now - ts > maxAgeMs) {
          fs.unlinkSync(fp);
          removed += 1;
        }
      } catch {}
    }
    return removed;
  } catch {
    return 0;
  }
}

export function writeHandoffRecord(record) {
  if (!record || typeof record !== 'object') {
    throw new Error('无效的交接数据');
  }
  const id = String(record.id || '').trim();
  if (!HANDOFF_ID_RE.test(id)) {
    throw new Error('无效的交接 ID');
  }
  pruneExpiredHandoffs();
  if (!fs.existsSync(HANDOFFS_DIR)) {
    fs.mkdirSync(HANDOFFS_DIR, { recursive: true, mode: 0o700 });
  }
  const fp = path.join(HANDOFFS_DIR, `${id}.json`);
  const tmp = `${fp}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, fp);
  return record;
}

export function createHandoffRecord({
  fromEngine = 'antigravity',
  toEngine = 'codex',
  cwd = '',
  title = '',
  summary = '',
  diffSnippet = '',
  sourceId = '',
  fromId = '',
  fromKind = '',
  fromUrl = '',
} = {}) {
  const id = `ho_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const record = {
    id,
    fromEngine: String(fromEngine || 'antigravity').trim() || 'antigravity',
    toEngine: String(toEngine || 'codex').trim() || 'codex',
    cwd: String(cwd || '').trim(),
    title: String(title || '').trim().slice(0, 200),
    summary: String(summary || '').trim().slice(0, 12000),
    diffSnippet: String(diffSnippet || '').trim().slice(0, 8000),
    sourceId: String(sourceId || fromId || '').trim(),
    fromId: String(fromId || sourceId || '').trim(),
    fromKind: String(fromKind || '').trim(),
    fromUrl: String(fromUrl || '').trim(),
    createdAt: new Date().toISOString(),
  };
  return writeHandoffRecord(record);
}

export function readHandoffRecord(id) {
  const safeId = String(id || '').trim();
  if (!HANDOFF_ID_RE.test(safeId)) return null;
  pruneExpiredHandoffs();
  const fp = path.join(HANDOFFS_DIR, `${safeId}.json`);
  try {
    if (!fs.existsSync(fp)) return null;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.id) return null;
    return {
      id: String(raw.id),
      fromEngine: String(raw.fromEngine || ''),
      toEngine: String(raw.toEngine || ''),
      cwd: String(raw.cwd || ''),
      title: String(raw.title || ''),
      summary: String(raw.summary || ''),
      diffSnippet: String(raw.diffSnippet || ''),
      sourceId: String(raw.sourceId || raw.fromId || ''),
      fromId: String(raw.fromId || raw.sourceId || ''),
      fromKind: String(raw.fromKind || ''),
      fromUrl: String(raw.fromUrl || ''),
      createdAt: String(raw.createdAt || ''),
    };
  } catch {
    return null;
  }
}

export function loadGrillCardsMap() {
  try {
    if (!fs.existsSync(GRILL_CARDS_PATH)) return {};
    const raw = JSON.parse(fs.readFileSync(GRILL_CARDS_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function stripJsonComments(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1');
}

function parseFrontmatter(md = '') {
  const m = String(md).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  let cur = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (kv) {
      cur = kv[1];
      const v = kv[2].trim();
      out[cur] = (v === '>-' || v === '|' || v === '>') ? '' : v.replace(/^["']|["']$/g, '');
    } else if (cur && /^\s+/.test(line)) {
      out[cur] = `${out[cur] ? `${out[cur]} ` : ''}${line.trim()}`;
    }
  }
  return out;
}

export function getWorkbenchState(workspacePath = '') {
  const cfg = loadSharedWorkbenchConfig();
  const wsLower = String(workspacePath || '').toLowerCase();
  const favSet = new Set(cfg.favoriteCapabilities || []);
  const customDesc = cfg.customDescriptions || {};
  const items = [];
  const seen = new Set();

  if (fs.existsSync(PLUGINS_DIR)) {
    for (const ent of fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const dirPath = path.join(PLUGINS_DIR, ent.name);
      const manifestPath = path.join(dirPath, 'plugin.json');
      if (!fs.existsSync(manifestPath)) continue;
      let manifest = {};
      try { manifest = JSON.parse(stripJsonComments(fs.readFileSync(manifestPath, 'utf8'))); } catch { continue; }
      const id = String(manifest.name || ent.name).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const meta = BUILTIN_ZH_CATALOG[id] || {};
      const skillsDir = path.join(dirPath, 'skills');
      const bundledSkills = [];
      if (fs.existsSync(skillsDir)) {
        try {
          for (const sk of fs.readdirSync(skillsDir)) {
            if (fs.existsSync(path.join(skillsDir, sk, 'SKILL.md'))) bundledSkills.push(sk);
          }
        } catch {}
      }

      items.push({
        id,
        kind: 'plugin',
        category: meta.category || 'plugin',
        zhTitle: meta.zhTitle || String(manifest.displayName || id),
        zhDesc: customDesc[id] || meta.zhDesc || String(manifest.description || '').trim() || '已安装插件',
        whenToUse: meta.whenToUse || '在需要该插件专项能力时插入提示即可。',
        bundledSkills,
        quickPrompts: Array.isArray(meta.quickPrompts) && meta.quickPrompts.length
          ? meta.quickPrompts
          : (Array.isArray(manifest.suggestedPrompts) ? manifest.suggestedPrompts.slice(0, 3) : []),
        favorite: favSet.has(id),
        workspaceRecommended: (meta.projectHints || []).some((kw) => wsLower.includes(kw.toLowerCase())),
      });
    }
  }

  if (fs.existsSync(SKILLS_DIR)) {
    for (const ent of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const skillMd = path.join(SKILLS_DIR, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      let fm = {};
      try { fm = parseFrontmatter(fs.readFileSync(skillMd, 'utf8')); } catch {}
      const id = String(fm.name || ent.name).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const meta = BUILTIN_ZH_CATALOG[id] || {};
      items.push({
        id,
        kind: 'skill',
        category: meta.category || 'skill',
        zhTitle: meta.zhTitle || id,
        zhDesc: customDesc[id] || meta.zhDesc || String(fm.description || '').trim() || '全局独立技能',
        whenToUse: meta.whenToUse || '需要该专项流程时插入到输入框即可。',
        bundledSkills: [],
        quickPrompts: meta.quickPrompts || [],
        favorite: favSet.has(id),
        workspaceRecommended: (meta.projectHints || []).some((kw) => wsLower.includes(kw.toLowerCase())),
      });
    }
  }

  const catRank = { plugin: 0, skill: 1, system: 2 };
  items.sort((a, b) => {
    if (a.category === 'system' && b.category !== 'system') return 1;
    if (b.category === 'system' && a.category !== 'system') return -1;
    if (a.workspaceRecommended !== b.workspaceRecommended) return a.workspaceRecommended ? -1 : 1;
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    const ca = catRank[a.category] ?? 9;
    const cb = catRank[b.category] ?? 9;
    return ca !== cb ? ca - cb : a.id.localeCompare(b.id);
  });

  return {
    workspacePath,
    pinnedCommands: cfg.pinnedCommands,
    capabilities: items,
    promptTemplates: cfg.promptTemplates,
    uiPrefs: cfg.uiPrefs,
  };
}
