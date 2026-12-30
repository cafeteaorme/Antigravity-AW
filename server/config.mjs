import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import {
  readSharedSyncFields,
  writeSharedPinnedWorkspaces,
  writeSharedBarkConfig,
} from './workbench-bridge.mjs';

const scryptAsync = promisify(crypto.scrypt);

export const CONFIG_DIR = process.env.AGY_LAN_CONFIG_DIR
  ? path.resolve(process.env.AGY_LAN_CONFIG_DIR)
  : path.join(os.homedir(), '.config', 'antigravity-lan');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const SESSIONS_FILE = path.join(CONFIG_DIR, 'auth-sessions.json');
export const UPLOADS_DIR = path.join(CONFIG_DIR, 'uploads');
export const BRIDGE_FILE = path.join(CONFIG_DIR, 'desktop-bridge.json');
export const BRIDGE_TOKEN_FILE = path.join(CONFIG_DIR, 'bridge.token');
export const ANNOTATIONS_CACHE_FILE = path.join(CONFIG_DIR, 'annotations-cache.json');
export const HANDOFF_LINKS_FILE = path.join(CONFIG_DIR, 'handoff-links.json');
export const BTW_SESSIONS_FILE = path.join(CONFIG_DIR, 'btw-sessions.json');
export const BTW_THREADS_DIR = path.join(CONFIG_DIR, 'btw-threads');

const DEFAULT_PORT = Number(process.env.AGY_LAN_PORT || 8787);
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year (365 days) one-time device login
const MAX_LOGIN_FAILS = 6;
const LOCKOUT_MS = 30 * 1000;
const MAX_LOGIN_ATTEMPT_ENTRIES = 500;
const GLOBAL_LOGIN_WINDOW_MS = 60 * 1000;
const GLOBAL_MAX_LOGIN_FAILS = 30;

const loginAttempts = new Map(); // ip -> { count, until, lastAt }
const globalLoginFailTimes = [];

// Mtime-validated in-memory caches (Tier S Perf: eliminates per-request sync disk reads)
const configCache = { mtimeMs: 0, size: 0, data: null, lastCorruptMtimeMs: 0 };
const sessionsCache = { mtimeMs: 0, size: 0, data: null };
const handoffLinksCache = { mtimeMs: 0, size: 0, data: null };

function updateCacheStat(file, cache, data) {
  try {
    const st = fs.statSync(file);
    cache.mtimeMs = st.mtimeMs;
    cache.size = st.size;
    cache.data = data;
  } catch {
    cache.mtimeMs = 0;
    cache.size = 0;
    cache.data = data;
  }
}

function ensureDir(dir, mode = 0o700) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode });
  }
}

export function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return { salt, hash };
}

export function verifyPinHash(pin, salt, expectedHash) {
  if (!pin || !salt || !expectedHash) return false;
  const computed = crypto.scryptSync(String(pin), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

export async function verifyPinHashAsync(pin, salt, expectedHash) {
  if (!pin || !salt || !expectedHash) return false;
  const computed = await scryptAsync(String(pin), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data, mode = 0o600) {
  ensureDir(path.dirname(file), 0o700);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmp, file);
}

export function normalizePeerWorkbenches(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
    if (!id || seen.has(id)) continue;
    const name = String(item.name || id).trim().slice(0, 48) || id;
    let url = '';
    let parsedPort = 0;
    const rawUrl = String(item.url || '').trim();
    if (rawUrl) {
      const lowered = rawUrl.toLowerCase();
      if (lowered === 'off' || lowered === 'none' || lowered === 'disabled') {
        url = 'disabled';
      } else {
        try {
          const u = new URL(rawUrl);
          if (u.protocol === 'http:' || u.protocol === 'https:') {
            url = u.toString().replace(/\/+$/, '');
            if (u.port) parsedPort = Number(u.port) || 0;
          }
        } catch {}
      }
    }
    let peerPath = String(item.path || '').trim();
    if (peerPath) {
      if (!peerPath.startsWith('/')) peerPath = `/${peerPath}`;
      if (!peerPath.endsWith('/')) peerPath = `${peerPath}/`;
      peerPath = peerPath.replace(/\/{2,}/g, '/').slice(0, 120);
    } else {
      peerPath = `/${id}/`;
    }
    const rawPort = Number(item.localPort);
    const localPort = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : parsedPort;
    seen.add(id);
    out.push({ id, name, url, path: peerPath, localPort });
    if (out.length >= 12) break;
  }
  return out;
}

export function initConfig(initialPin = null) {
  ensureDir(CONFIG_DIR, 0o700);
  ensureDir(UPLOADS_DIR, 0o700);

  if (!fs.existsSync(BRIDGE_TOKEN_FILE)) {
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(BRIDGE_TOKEN_FILE, token + '\n', { mode: 0o600 });
  }

  let st = null;
  let missing = false;
  try {
    st = fs.statSync(CONFIG_FILE);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      missing = true;
    } else if (configCache.data) {
      return configCache.data;
    } else {
      throw err;
    }
  }

  if (!missing && st) {
    if (configCache.data && configCache.mtimeMs === st.mtimeMs && configCache.size === st.size) {
      return configCache.data;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('config.json root must be a JSON object');
      }
      configCache.mtimeMs = st.mtimeMs;
      configCache.size = st.size;
      configCache.data = parsed;
      return parsed;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        missing = true;
      } else {
        // NEVER overwrite existing config.json on parse/read error! Back up corrupt file cleanly.
        if (configCache.lastCorruptMtimeMs !== st.mtimeMs) {
          configCache.lastCorruptMtimeMs = st.mtimeMs;
          try {
            const backupPath = `${CONFIG_FILE}.corrupt.${Date.now()}`;
            fs.copyFileSync(CONFIG_FILE, backupPath);
            console.error(`[antigravity-lan] config.json 解析失败，已备份至 ${backupPath}: ${err?.message || err}`);
          } catch {}
        }
        if (configCache.data) {
          return configCache.data;
        }
        throw new Error(`配置文件损坏且无可用内存缓存，已保留原文件未覆盖：${err?.message || err}`);
      }
    }
  }

  // Only initialize defaults when config.json genuinely does not exist (ENOENT)
  const providedPin = initialPin || process.env.AGY_LAN_INIT_PIN;
  const pin = providedPin || String(crypto.randomInt(100000, 1000000));
  if (!providedPin) {
    console.log(`[antigravity-lan] 首次初始化，已生成随机初始访问口令: ${pin}（后续可通过网页设置或 agy-lan reset-pin 修改）`);
  }
  const { salt, hash } = hashPin(pin);
  const docsDir = path.join(os.homedir(), 'Documents');
  const defaultCwd = fs.existsSync(docsDir) ? docsDir : os.homedir();
  const cfg = {
    version: 1,
    port: DEFAULT_PORT,
    host: '0.0.0.0',
    pinSalt: salt,
    pinHash: hash,
    defaultCwd,
    defaultMode: 'auto',
    autoApprovePermissions: true,
    showDispatchButton: false,
    newSessionRoute: 'auto',
    desktopSendMode: 'handoff',
    runningSendPolicy: 'queue',
    defaultModel: 'gemini-4-neon',
    defaultThoughtLevel: 'high',
    quickPhrases: ['继续', '总结当前进度', '运行测试验证', '详细展开说明'],
    peerWorkbenchUrl: '',
    peerWorkbenches: [],
    publicBaseUrl: '',
    pinnedWorkspaces: [
      ...(fs.existsSync(docsDir) ? [{ name: 'Documents', path: docsDir }] : []),
      { name: 'Home', path: os.homedir() },
    ],
    recentWorkspaces: [],
    bark: {
      enabled: false,
      url: '',
      notifyOnComplete: true,
      notifyOnPermission: true,
      sound: 'bell',
    },
    customPrompts: [
      { label: '项目巡检', text: '快速检查当前工作区 git status 和最近改动，给我一份简明摘要。' },
      { label: '只读分析', text: '先只读分析当前目录结构与核心文件，不要修改任何文件，给出架构说明。' },
      { label: '测试验证', text: '运行项目测试或校验脚本，定位所有失败项并汇总原因。' },
      { label: '压缩上下文', text: '/compact' },
    ],
    createdAt: new Date().toISOString(),
  };
  writeJsonAtomic(CONFIG_FILE, cfg, 0o600);
  updateCacheStat(CONFIG_FILE, configCache, cfg);
  return cfg;
}

export function getConfig() {
  return initConfig();
}

export function saveConfig(patch) {
  const cfg = getConfig();
  const nowIso = new Date().toISOString();
  const next = { ...cfg, ...patch };
  if (patch && 'peerWorkbenches' in patch) {
    next.peerWorkbenches = normalizePeerWorkbenches(patch.peerWorkbenches);
  }
  if (Array.isArray(patch?.pinnedWorkspaces)) {
    next.pinnedWorkspacesUpdatedAt = patch.pinnedWorkspacesUpdatedAt || nowIso;
  }
  if (patch?.bark && typeof patch.bark === 'object') {
    next.barkUpdatedAt = patch.barkUpdatedAt || nowIso;
  }
  writeJsonAtomic(CONFIG_FILE, next, 0o600);
  updateCacheStat(CONFIG_FILE, configCache, next);
  if (Array.isArray(patch?.pinnedWorkspaces)) {
    writeSharedPinnedWorkspaces(next.pinnedWorkspaces, next.pinnedWorkspacesUpdatedAt);
  }
  if (patch?.bark && typeof patch.bark === 'object') {
    writeSharedBarkConfig(next.bark, next.barkUpdatedAt);
  }
  return next;
}

function mergePinnedWorkspaces(localList = [], sharedList = []) {
  const merged = [];
  const seen = new Set();
  const addItem = (w) => {
    if (!w || typeof w.path !== 'string' || !w.path.trim()) return;
    const norm = path.resolve(w.path.trim());
    if (seen.has(norm)) return;
    seen.add(norm);
    merged.push({
      name: String(w.name || path.basename(norm) || norm).trim(),
      path: w.path.trim(),
    });
  };
  for (const w of Array.isArray(localList) ? localList : []) addItem(w);
  for (const w of Array.isArray(sharedList) ? sharedList : []) addItem(w);
  return merged.slice(0, 30);
}

export function setPin(newPin) {
  const str = String(newPin || '').trim();
  if (str.length < 4 || str.length > 64) {
    throw new Error('口令长度需在 4–64 位之间');
  }
  const { salt, hash } = hashPin(str);
  return saveConfig({ pinSalt: salt, pinHash: hash, pinUpdatedAt: new Date().toISOString() });
}

export function getPublicConfig() {
  const cfg = getConfig();
  const shared = readSharedSyncFields();

  const localWsTs = Date.parse(cfg.pinnedWorkspacesUpdatedAt || '') || 0;
  const sharedWsTs = Date.parse(shared.pinnedWorkspacesUpdatedAt || '') || 0;
  const effectivePinnedWorkspaces = Array.isArray(shared.pinnedWorkspaces) && sharedWsTs > localWsTs
    ? shared.pinnedWorkspaces
    : (!localWsTs && Array.isArray(shared.pinnedWorkspaces)
      ? mergePinnedWorkspaces(cfg.pinnedWorkspaces || [], shared.pinnedWorkspaces)
      : (cfg.pinnedWorkspaces || []));

  const localBarkTs = Date.parse(cfg.barkUpdatedAt || '') || 0;
  const sharedBarkTs = Date.parse(shared.barkUpdatedAt || '') || 0;
  const mergedBark = (shared.bark && sharedBarkTs > localBarkTs)
    ? { ...(cfg.bark || {}), ...shared.bark }
    : (cfg.bark || {});

  return {
    port: Number(process.env.AGY_LAN_PORT || cfg.port || 8787),
    defaultCwd: cfg.defaultCwd,
    defaultMode: cfg.defaultMode || 'auto',
    autoApprovePermissions: cfg.autoApprovePermissions !== false,
    showDispatchButton: Boolean(cfg.showDispatchButton),
    newSessionRoute: ['auto', 'desktop', 'lan'].includes(cfg.newSessionRoute) ? cfg.newSessionRoute : 'auto',
    desktopSendMode: cfg.desktopSendMode === 'dispatch' ? 'dispatch' : 'handoff',
    runningSendPolicy: cfg.runningSendPolicy === 'interrupt' ? 'interrupt' : 'queue',
    defaultModel: cfg.defaultModel,
    defaultThoughtLevel: cfg.defaultThoughtLevel,
    peerWorkbenchUrl: String(cfg.peerWorkbenchUrl || '').trim(),
    peerWorkbenches: normalizePeerWorkbenches(cfg.peerWorkbenches),
    publicBaseUrl: String(cfg.publicBaseUrl || '').trim(),
    pinnedWorkspaces: effectivePinnedWorkspaces,
    recentWorkspaces: cfg.recentWorkspaces || [],
    quickPhrases: cfg.quickPhrases || ['继续', '总结当前进度', '运行测试验证', '详细展开说明'],
    bark: {
      enabled: Boolean(mergedBark?.enabled),
      url: mergedBark?.url || '',
      notifyOnComplete: mergedBark?.notifyOnComplete !== false,
      notifyOnPermission: mergedBark?.notifyOnPermission !== false,
      sound: mergedBark?.sound || 'bell',
    },
    customPrompts: cfg.customPrompts || [],
  };
}

export function recordRecentWorkspace(dirPath) {
  if (!dirPath) return;
  const cfg = getConfig();
  const normalized = path.resolve(dirPath);
  const recent = [normalized, ...(cfg.recentWorkspaces || []).filter((p) => p !== normalized)].slice(0, 12);
  saveConfig({ recentWorkspaces: recent });
}

export function getBridgeToken() {
  initConfig();
  return fs.readFileSync(BRIDGE_TOKEN_FILE, 'utf8').trim();
}

// --- Persistent Annotations Cache (offline-resilient pinned / starred / archived / title) ---

export function loadAnnotationsCache() {
  return readJsonSafe(ANNOTATIONS_CACHE_FILE, {});
}

export function getAnnotation(convId) {
  if (!convId) return null;
  const all = loadAnnotationsCache();
  return all[convId] || null;
}

export function upsertAnnotation(convId, patch, opts = {}) {
  if (!convId || !patch || typeof patch !== 'object') return null;
  const all = loadAnnotationsCache();
  const prev = all[convId] || {};
  const next = { ...prev };
  if (typeof patch.pinned === 'boolean') next.pinned = patch.pinned;
  if (typeof patch.starred === 'boolean') next.starred = patch.starred;
  if (typeof patch.archived === 'boolean') next.archived = patch.archived;
  if (typeof patch.title === 'string' && patch.title.trim()) {
    next.title = patch.title.trim();
    if (opts.manual !== false) next.titleManual = true;
  }
  next.updatedAt = new Date().toISOString();
  all[convId] = next;
  writeJsonAtomic(ANNOTATIONS_CACHE_FILE, all, 0o600);
  return next;
}

export function syncAnnotationsFromService(metaMap) {
  if (!metaMap || metaMap.size === 0) return;
  const all = loadAnnotationsCache();
  let changed = false;
  for (const [id, m] of metaMap.entries()) {
    const prev = all[id] || {};
    const serviceTitle = String(m.title || '').trim();
    const serviceTitleChanged = Boolean(serviceTitle && prev.serviceTitle && serviceTitle !== prev.serviceTitle);
    const next = {
      ...prev,
      pinned: Boolean(m.pinned),
      starred: Boolean(m.starred),
      archived: Boolean(m.archived),
    };
    if (serviceTitle) {
      next.serviceTitle = serviceTitle;
      if (!prev.titleManual || serviceTitleChanged) {
        next.title = serviceTitle;
        if (serviceTitleChanged) next.titleManual = false;
      }
    }
    if (
      prev.pinned !== next.pinned
      || prev.starred !== next.starred
      || prev.archived !== next.archived
      || prev.title !== next.title
      || prev.serviceTitle !== next.serviceTitle
      || prev.titleManual !== next.titleManual
    ) {
      all[id] = next;
      changed = true;
    }
  }
  if (changed) {
    writeJsonAtomic(ANNOTATIONS_CACHE_FILE, all, 0o600);
  }
}

// --- Persistent Handoff Link Map (desktopConvId <-> lanSessionId) ---

export function loadHandoffLinks() {
  try {
    const st = fs.statSync(HANDOFF_LINKS_FILE);
    if (handoffLinksCache.data && handoffLinksCache.mtimeMs === st.mtimeMs && handoffLinksCache.size === st.size) {
      return {
        desktopToLan: { ...handoffLinksCache.data.desktopToLan },
        lanToDesktop: { ...handoffLinksCache.data.lanToDesktop },
      };
    }
    const raw = JSON.parse(fs.readFileSync(HANDOFF_LINKS_FILE, 'utf8'));
    const normalized = raw && typeof raw === 'object'
      ? { desktopToLan: raw.desktopToLan || {}, lanToDesktop: raw.lanToDesktop || {} }
      : { desktopToLan: {}, lanToDesktop: {} };
    handoffLinksCache.mtimeMs = st.mtimeMs;
    handoffLinksCache.size = st.size;
    handoffLinksCache.data = normalized;
    return {
      desktopToLan: { ...normalized.desktopToLan },
      lanToDesktop: { ...normalized.lanToDesktop },
    };
  } catch {
    handoffLinksCache.mtimeMs = 0;
    handoffLinksCache.size = 0;
    handoffLinksCache.data = null;
    return { desktopToLan: {}, lanToDesktop: {} };
  }
}

export function setHandoffLink(desktopId, lanSessionId) {
  if (!desktopId || !lanSessionId) return;
  const links = loadHandoffLinks();
  // Clean up any previous bidirectional links
  const prevLan = links.desktopToLan[desktopId];
  if (prevLan && prevLan !== lanSessionId) {
    delete links.lanToDesktop[prevLan];
  }
  const prevDesktop = links.lanToDesktop[lanSessionId];
  if (prevDesktop && prevDesktop !== desktopId) {
    delete links.desktopToLan[prevDesktop];
  }
  links.desktopToLan[desktopId] = lanSessionId;
  links.lanToDesktop[lanSessionId] = desktopId;
  writeJsonAtomic(HANDOFF_LINKS_FILE, links, 0o600);
  updateCacheStat(HANDOFF_LINKS_FILE, handoffLinksCache, links);
}

export function getLinkedLanSession(desktopId) {
  if (!desktopId) return '';
  return loadHandoffLinks().desktopToLan[desktopId] || '';
}

export function getLinkedDesktopConv(lanSessionId) {
  if (!lanSessionId) return '';
  return loadHandoffLinks().lanToDesktop[lanSessionId] || '';
}

// --- Hidden Ephemeral /btw Sessions ---

export function loadBtwSessionIds() {
  const arr = readJsonSafe(BTW_SESSIONS_FILE, []);
  return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : []);
}

export function recordBtwSessionId(sessionId) {
  if (!sessionId) return;
  const arr = readJsonSafe(BTW_SESSIONS_FILE, []);
  const list = Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x && x !== sessionId) : [];
  list.unshift(String(sessionId));
  writeJsonAtomic(BTW_SESSIONS_FILE, list.slice(0, 500), 0o600);
}

// --- Persistent Per-Conversation /btw Side-Question Threads ---

function resolveBtwThreadPath(targetKind, targetId) {
  const safeKind = targetKind === 'desktop' ? 'desktop' : 'lan';
  const safeId = String(targetId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  if (!safeId) return null;
  ensureDir(BTW_THREADS_DIR, 0o700);
  return path.join(BTW_THREADS_DIR, `${safeKind}_${safeId}.json`);
}

export function loadBtwThread(targetKind, targetId) {
  const fp = resolveBtwThreadPath(targetKind, targetId);
  if (!fp) return [];
  const doc = readJsonSafe(fp, null);
  return Array.isArray(doc?.entries) ? doc.entries : [];
}

export function saveBtwThread(targetKind, targetId, entries = []) {
  const fp = resolveBtwThreadPath(targetKind, targetId);
  if (!fp) return [];
  const trimmed = (Array.isArray(entries) ? entries : []).slice(-80);
  writeJsonAtomic(fp, {
    targetKind: targetKind === 'desktop' ? 'desktop' : 'lan',
    targetId: String(targetId || ''),
    updatedAt: new Date().toISOString(),
    entries: trimmed,
  }, 0o600);
  return trimmed;
}

export function upsertBtwThreadEntry(targetKind, targetId, entry) {
  if (!entry || !entry.btwId) return [];
  const list = loadBtwThread(targetKind, targetId);
  const idx = list.findIndex((e) => e.btwId === entry.btwId);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...entry };
  } else {
    list.push(entry);
  }
  return saveBtwThread(targetKind, targetId, list);
}

export function markBtwEntriesMerged(targetKind, targetId, btwIds = []) {
  const idSet = new Set((Array.isArray(btwIds) ? btwIds : []).filter(Boolean));
  if (!idSet.size) return loadBtwThread(targetKind, targetId);
  const list = loadBtwThread(targetKind, targetId).filter((e) => !idSet.has(e.btwId));
  return saveBtwThread(targetKind, targetId, list);
}

export function deleteBtwThreadEntry(targetKind, targetId, btwId = '') {
  if (!btwId) {
    return saveBtwThread(targetKind, targetId, []);
  }
  const list = loadBtwThread(targetKind, targetId).filter((e) => e.btwId !== btwId);
  return saveBtwThread(targetKind, targetId, list);
}

// --- Auth sessions ---

function loadAuthSessions() {
  const now = Date.now();
  let list = null;
  try {
    const st = fs.statSync(SESSIONS_FILE);
    if (sessionsCache.data && sessionsCache.mtimeMs === st.mtimeMs && sessionsCache.size === st.size) {
      list = sessionsCache.data;
    } else {
      const parsed = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      list = Array.isArray(parsed) ? parsed : [];
      sessionsCache.mtimeMs = st.mtimeMs;
      sessionsCache.size = st.size;
      sessionsCache.data = list;
    }
  } catch {
    sessionsCache.mtimeMs = 0;
    sessionsCache.size = 0;
    sessionsCache.data = null;
    list = [];
  }
  if (!Array.isArray(list)) return [];
  return list.filter((s) => s && s.expiresAt > now).map((s) => ({ ...s }));
}

function persistAuthSessions(list) {
  const safeList = Array.isArray(list) ? list : [];
  writeJsonAtomic(SESSIONS_FILE, safeList, 0o600);
  updateCacheStat(SESSIONS_FILE, sessionsCache, safeList);
}

function pruneLoginRateLimits(now = Date.now()) {
  while (globalLoginFailTimes.length > 0 && now - globalLoginFailTimes[0] > GLOBAL_LOGIN_WINDOW_MS) {
    globalLoginFailTimes.shift();
  }
  for (const [k, entry] of loginAttempts.entries()) {
    if ((entry.until && now >= entry.until) || (entry.lastAt && now - entry.lastAt > 15 * 60 * 1000)) {
      loginAttempts.delete(k);
    }
  }
  while (loginAttempts.size >= MAX_LOGIN_ATTEMPT_ENTRIES) {
    const oldestKey = loginAttempts.keys().next().value;
    if (oldestKey === undefined) break;
    loginAttempts.delete(oldestKey);
  }
}

export function checkLoginRateLimit(ip) {
  const now = Date.now();
  pruneLoginRateLimits(now);
  if (globalLoginFailTimes.length >= GLOBAL_MAX_LOGIN_FAILS) {
    const oldest = globalLoginFailTimes[0] || now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + GLOBAL_LOGIN_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  const key = ip || 'unknown';
  const entry = loginAttempts.get(key);
  if (!entry) return { allowed: true };
  if (entry.until && now < entry.until) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.until - now) / 1000) };
  }
  return { allowed: true };
}

function recordLoginFailure(ip) {
  const now = Date.now();
  pruneLoginRateLimits(now);
  globalLoginFailTimes.push(now);
  const key = ip || 'unknown';
  const cur = loginAttempts.get(key) || { count: 0, until: 0, lastAt: now };
  cur.count += 1;
  cur.lastAt = now;
  if (cur.count >= MAX_LOGIN_FAILS) {
    cur.until = now + LOCKOUT_MS;
    cur.count = 0;
  }
  loginAttempts.set(key, cur);
}

function issueAuthSession(ip, userAgent) {
  loginAttempts.delete(ip || 'unknown');
  const token = crypto.randomBytes(32).toString('hex');
  const id = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const sessions = loadAuthSessions();
  const session = {
    id,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    ip: ip || 'unknown',
    device: parseDeviceLabel(userAgent),
    userAgent: String(userAgent || '').slice(0, 180),
    createdAt: new Date(now).toISOString(),
    lastSeen: new Date(now).toISOString(),
    expiresAt: now + SESSION_TTL_MS,
  };
  sessions.push(session);
  persistAuthSessions(sessions);
  return { ok: true, token, session };
}

export function verifyLogin(pin, ip, userAgent) {
  const rate = checkLoginRateLimit(ip);
  if (!rate.allowed) {
    return { ok: false, status: 429, error: `尝试次数过多，请 ${rate.retryAfterSec} 秒后重试` };
  }
  const cfg = getConfig();
  const valid = verifyPinHash(pin, cfg.pinSalt, cfg.pinHash);
  if (!valid) {
    recordLoginFailure(ip);
    return { ok: false, status: 401, error: '口令错误，请重新输入' };
  }
  return issueAuthSession(ip, userAgent);
}

export async function verifyLoginAsync(pin, ip, userAgent) {
  const rate = checkLoginRateLimit(ip);
  if (!rate.allowed) {
    return { ok: false, status: 429, error: `尝试次数过多，请 ${rate.retryAfterSec} 秒后重试` };
  }
  const cfg = getConfig();
  const valid = await verifyPinHashAsync(pin, cfg.pinSalt, cfg.pinHash);
  if (!valid) {
    recordLoginFailure(ip);
    return { ok: false, status: 401, error: '口令错误，请重新输入' };
  }
  return issueAuthSession(ip, userAgent);
}

export function validateSessionToken(token) {
  if (!token) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const sessions = loadAuthSessions();
  const found = sessions.find((s) => s.tokenHash === tokenHash);
  if (!found) return null;
  // Refresh lastSeen occasionally (at most once per 5 min)
  const last = Date.parse(found.lastSeen || 0);
  if (Date.now() - last > 5 * 60 * 1000) {
    found.lastSeen = new Date().toISOString();
    persistAuthSessions(sessions);
  }
  return found;
}

export function listActiveDevices(currentSessionId = null) {
  return loadAuthSessions().map((s) => ({
    id: s.id,
    device: s.device,
    ip: s.ip,
    createdAt: s.createdAt,
    lastSeen: s.lastSeen,
    current: s.id === currentSessionId,
  }));
}

export function revokeSession(sessionId) {
  const sessions = loadAuthSessions().filter((s) => s.id !== sessionId);
  persistAuthSessions(sessions);
}

export function revokeAllOtherSessions(keepSessionId = null) {
  const sessions = keepSessionId ? loadAuthSessions().filter((s) => s.id === keepSessionId) : [];
  persistAuthSessions(sessions);
}

export function parseDeviceLabel(ua = '') {
  const s = String(ua);
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/iPad/i.test(s)) return 'iPad';
  if (/Macintosh/i.test(s) && /Mobile/i.test(s)) return 'iPad (Safari)';
  if (/Macintosh/i.test(s)) return 'Mac 浏览器';
  if (/Android/i.test(s)) return 'Android';
  if (/Windows/i.test(s)) return 'Windows';
  return 'Web 设备';
}

export function getNetworkAddresses(port) {
  const nets = os.networkInterfaces();
  const lan = [];
  const tailscale = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const url = `http://${addr.address}:${port}/`;
      if (addr.address.startsWith('100.') || /utun/i.test(name)) {
        tailscale.push({ iface: name, ip: addr.address, url });
      } else {
        lan.push({ iface: name, ip: addr.address, url });
      }
    }
  }
  return {
    localhost: `http://127.0.0.1:${port}/`,
    lan,
    tailscale,
  };
}

export function issueMobilePairingPayload({ port = DEFAULT_PORT, ip = 'qr-pair', workstationName = '' } = {}) {
  const now = Date.now();
  const token = crypto.randomBytes(32).toString('hex');
  const id = crypto.randomBytes(8).toString('hex');
  const recentWindowMs = 10 * 60 * 1000;

  // Prune any unused QR pairing token minted from the same IP within the last 10 minutes
  const sessions = loadAuthSessions().filter((s) => {
    if (!s.pairedViaQr) return true;
    const isUnused = s.lastSeen === s.createdAt;
    const createdMs = Date.parse(s.createdAt || '') || 0;
    if (isUnused && s.ip === (ip || 'qr-pair') && now - createdMs < recentWindowMs) {
      return false;
    }
    return true;
  });

  sessions.push({
    id,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    ip: ip || 'qr-pair',
    device: 'AWiOS Native',
    userAgent: 'AWiOS/2.2 (QR-Pairing)',
    pairedViaQr: true,
    createdAt: new Date(now).toISOString(),
    lastSeen: new Date(now).toISOString(),
    expiresAt: now + SESSION_TTL_MS,
  });
  persistAuthSessions(sessions);

  const addrs = getNetworkAddresses(port);
  const stripSlash = (u = '') => String(u || '').trim().replace(/\/+$/, '');
  const lanUrl = stripSlash(addrs.lan?.[0]?.url || '');
  const tailscaleUrl = stripSlash(addrs.tailscale?.[0]?.url || '');
  const endpoints = [];
  if (lanUrl) {
    endpoints.push({ label: '局域网 Wi-Fi', url: lanUrl, kind: 'lan', priority: 1 });
  }
  if (tailscaleUrl) {
    endpoints.push({ label: 'Tailscale', url: tailscaleUrl, kind: 'tailscale', priority: 2 });
  }

  const hostBase = String(workstationName || os.hostname() || 'Mac')
    .replace(/\.local$/i, '')
    .trim() || 'Mac';

  return {
    schema: 'aw-pair/v1',
    service: 'antigravity-lan',
    name: `${hostBase} · AW`,
    lanUrl,
    tailscaleUrl,
    endpoints,
    token,
    issuedAt: new Date(now).toISOString(),
  };
}
