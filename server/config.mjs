import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { getSharedPinnedWorkspaces, syncSharedPinnedWorkspaces } from './workbench-bridge.mjs';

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

const loginAttempts = new Map(); // ip -> { count, until }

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
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmp, file);
}

export function initConfig(initialPin = null) {
  ensureDir(CONFIG_DIR, 0o700);
  ensureDir(UPLOADS_DIR, 0o700);

  if (!fs.existsSync(BRIDGE_TOKEN_FILE)) {
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(BRIDGE_TOKEN_FILE, token + '\n', { mode: 0o600 });
  }

  let cfg = readJsonSafe(CONFIG_FILE, null);
  if (!cfg) {
    const providedPin = initialPin || process.env.AGY_LAN_INIT_PIN;
    const pin = providedPin || String(crypto.randomInt(100000, 999999));
    if (!providedPin) {
      console.log(`[antigravity-lan] 首次初始化，已生成随机初始访问口令: ${pin}（后续可通过网页设置或 agy-lan reset-pin 修改）`);
    }
    const { salt, hash } = hashPin(pin);
    const docsDir = path.join(os.homedir(), 'Documents');
    const defaultCwd = fs.existsSync(docsDir) ? docsDir : os.homedir();
    cfg = {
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
  }
  return cfg;
}

export function getConfig() {
  return initConfig();
}

export function saveConfig(patch) {
  const cfg = getConfig();
  const next = { ...cfg, ...patch };
  writeJsonAtomic(CONFIG_FILE, next, 0o600);
  if (Array.isArray(patch?.pinnedWorkspaces)) {
    syncSharedPinnedWorkspaces(patch.pinnedWorkspaces);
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
  return {
    port: cfg.port,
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
    publicBaseUrl: String(cfg.publicBaseUrl || '').trim(),
    pinnedWorkspaces: mergePinnedWorkspaces(cfg.pinnedWorkspaces || [], getSharedPinnedWorkspaces()),
    recentWorkspaces: cfg.recentWorkspaces || [],
    quickPhrases: cfg.quickPhrases || ['继续', '总结当前进度', '运行测试验证', '详细展开说明'],
    bark: {
      enabled: Boolean(cfg.bark?.enabled),
      url: cfg.bark?.url || '',
      notifyOnComplete: cfg.bark?.notifyOnComplete !== false,
      notifyOnPermission: cfg.bark?.notifyOnPermission !== false,
      sound: cfg.bark?.sound || 'bell',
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
  const data = readJsonSafe(HANDOFF_LINKS_FILE, null);
  if (!data || typeof data !== 'object') {
    return { desktopToLan: {}, lanToDesktop: {} };
  }
  return {
    desktopToLan: data.desktopToLan || {},
    lanToDesktop: data.lanToDesktop || {},
  };
}

export function setHandoffLink(desktopId, lanSessionId) {
  if (!desktopId || !lanSessionId) return;
  const links = loadHandoffLinks();
  // Clean up any previous link for this desktopId
  const prevLan = links.desktopToLan[desktopId];
  if (prevLan && prevLan !== lanSessionId) {
    delete links.lanToDesktop[prevLan];
  }
  links.desktopToLan[desktopId] = lanSessionId;
  links.lanToDesktop[lanSessionId] = desktopId;
  writeJsonAtomic(HANDOFF_LINKS_FILE, links, 0o600);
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
  const list = readJsonSafe(SESSIONS_FILE, []);
  return list.filter((s) => s && s.expiresAt > now);
}

function persistAuthSessions(list) {
  writeJsonAtomic(SESSIONS_FILE, list, 0o600);
}

export function checkLoginRateLimit(ip) {
  const key = ip || 'unknown';
  const entry = loginAttempts.get(key);
  if (!entry) return { allowed: true };
  if (entry.until && Date.now() < entry.until) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.until - Date.now()) / 1000) };
  }
  if (entry.until && Date.now() >= entry.until) {
    loginAttempts.delete(key);
  }
  return { allowed: true };
}

export function verifyLogin(pin, ip, userAgent) {
  const rate = checkLoginRateLimit(ip);
  if (!rate.allowed) {
    return { ok: false, status: 429, error: `尝试次数过多，请 ${rate.retryAfterSec} 秒后重试` };
  }
  const cfg = getConfig();
  const valid = verifyPinHash(pin, cfg.pinSalt, cfg.pinHash);
  if (!valid) {
    const key = ip || 'unknown';
    const cur = loginAttempts.get(key) || { count: 0, until: 0 };
    cur.count += 1;
    if (cur.count >= MAX_LOGIN_FAILS) {
      cur.until = Date.now() + LOCKOUT_MS;
      cur.count = 0;
    }
    loginAttempts.set(key, cur);
    return { ok: false, status: 401, error: '口令错误，请重新输入' };
  }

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
