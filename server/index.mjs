import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_FILE,
  initConfig,
  getConfig,
  getPublicConfig,
  saveConfig,
  normalizePeerWorkbenches,
  setPin,
  verifyLoginAsync,
  validateSessionToken,
  listActiveDevices,
  revokeSession,
  revokeAllOtherSessions,
  issueMobilePairingPayload,
  getBridgeToken,
  getNetworkAddresses,
  loadAnnotationsCache,
  upsertAnnotation,
  loadHandoffLinks,
  setHandoffLink,
  getLinkedLanSession,
  getLinkedDesktopConv,
  markBtwEntriesMerged,
  deleteBtwThreadEntry,
} from './config.mjs';
import { AcpManager } from './acp-manager.mjs';
import {
  listDesktopConversations,
  getDesktopConversation,
  getDesktopMetaSnapshot,
  peekBrainTranscriptMeta,
  getBrainSwarmSnapshot,
  resolveDesktopArtifact,
  buildHandoffPrompt,
  buildBtwContextFromDesktop,
  registerDesktopBridge,
  getDesktopBridgeStatus,
  reconnectDesktopBridge,
  repairDesktopHook,
  getDesktopBridgePort,
  evaluateNewSessionRoute,
  dispatchToDesktop,
  updateDesktopConversation,
  createDesktopWatcher,
} from './desktop-bridge.mjs';
import {
  listDirectory,
  readFilePreview,
  saveUpload,
  resolveUploadPath,
  getMimeType,
  fuzzySearchWorkspaceFiles,
} from './workspace.mjs';
import {
  getGitStatus,
  getGitDiff,
  getCompactGitDiffSnippet,
} from './git-inspector.mjs';
import {
  buildNetworkContext,
  inspectLocalFileMeta,
  resolveAllowedLocalPath,
  serveLocalBrowseFile,
  serveImageThumbnailIfRequested,
  proxyLocalHttpService,
} from './local-link-bridge.mjs';
import { testBark } from './notify.mjs';
import {
  getWorkbenchState,
  saveSharedWorkbenchConfig,
  createHandoffRecord,
  readHandoffRecord,
} from './workbench-bridge.mjs';
import { translatePrismTitle } from './prism-i18n.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const COOKIE_NAME = 'agylan_sid';

const cfg = initConfig();
const PORT = Number(process.env.AGY_LAN_PORT || cfg.port || 8787);
const HOST = process.env.AGY_LAN_HOST || cfg.host || '0.0.0.0';

const acp = new AcpManager();
const sseClients = new Set();
const SSE_RING_CAP = 200;
const SSE_MAX_BACKPRESSURE_BYTES = 512 * 1024;
const sseRingBuffer = []; // [{ id, frame }]
let sseEventSeq = 0;
const syncDesktopInflight = new Map(); // sessionId -> Promise
const recentDesktopSyncMap = new Map(); // sessionId -> { desktopId, messageCount, syncedAtMs, payload }
let lastBridgeFileMtimeMs = 0;
let lastKnownBridgeOnline = null;

function removeSseClient(res) {
  sseClients.delete(res);
  try {
    if (!res.writableEnded) res.end();
  } catch {}
}

function broadcastSse(payload) {
  sseEventSeq += 1;
  const id = sseEventSeq;
  const frame = `id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`;
  sseRingBuffer.push({ id, frame });
  if (sseRingBuffer.length > SSE_RING_CAP) {
    sseRingBuffer.splice(0, sseRingBuffer.length - SSE_RING_CAP);
  }
  for (const res of [...sseClients]) {
    if (res.writableEnded || res.destroyed || res.writableLength > SSE_MAX_BACKPRESSURE_BYTES) {
      removeSseClient(res);
      continue;
    }
    try {
      res.write(frame);
    } catch {
      removeSseClient(res);
    }
  }
}

let sessionsListCache = { ts: 0, promise: null, data: null };
function invalidateSessionsListCache() {
  sessionsListCache = { ts: 0, promise: null, data: null };
}

acp.on('event', (ev) => {
  if (ev && (ev.type === 'session_status' || ev.type === 'session_created' || ev.type === 'session_deleted' || ev.type === 'permission_request' || ev.type === 'permission_resolved' || ev.type === 'turn_done')) {
    invalidateSessionsListCache();
  }
  broadcastSse(ev);
});

const desktopWatcher = createDesktopWatcher(
  ({ convId }) => {
    invalidateSessionsListCache();
    if (sseClients.size > 0) {
      broadcastSse({ type: 'desktop_conversation_updated', conversationId: convId, ts: Date.now() });
    }
  },
  { hasClients: () => sseClients.size > 0 },
);

// Heartbeat every 20s to keep mobile Safari & Tailscale proxies alive
const sseHeartbeatTimer = setInterval(() => {
  for (const res of [...sseClients]) {
    if (res.writableEnded || res.destroyed || res.writableLength > SSE_MAX_BACKPRESSURE_BYTES) {
      removeSseClient(res);
      continue;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      removeSseClient(res);
    }
  }
}, 20000);
sseHeartbeatTimer.unref?.();

// Lightweight bridge keepalive & external desktop-bridge.json update watcher (every 15s when clients connected)
const bridgeKeepaliveTimer = setInterval(async () => {
  if (sseClients.size === 0) return;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(BRIDGE_FILE).mtimeMs;
  } catch {}
  if (mtimeMs > 0 && mtimeMs !== lastBridgeFileMtimeMs) {
    lastBridgeFileMtimeMs = mtimeMs;
    try {
      const st = await reconnectDesktopBridge({ projectDir: PROJECT_DIR });
      lastKnownBridgeOnline = Boolean(st.online);
      broadcastSse({
        type: 'desktop_bridge_updated',
        online: Boolean(st.online),
        code: st.code,
        registeredAt: st.registeredAt,
      });
    } catch {}
  }
}, 15000);
bridgeKeepaliveTimer.unref?.();

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const map = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        map[k] = decodeURIComponent(v);
      } catch {
        map[k] = v;
      }
    }
  }
  return map;
}

function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(String(raw ?? ''));
  } catch {
    const err = new Error('无效的 URL 编码参数');
    err.status = 400;
    throw err;
  }
}

function isLocalRequest(req) {
  const ip = req.socket?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function getClientIp(req) {
  if (isLocalRequest(req)) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRequestHttps(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function extractAuthToken(req) {
  const cookies = parseCookies(req);
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return cookies[COOKIE_NAME] || bearer;
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getExtraAllowedRoots() {
  const curCfg = getConfig();
  const pinned = (curCfg.pinnedWorkspaces || []).map((w) => (typeof w === 'string' ? w : w?.path || ''));
  return [curCfg.defaultCwd, ...pinned].filter(Boolean);
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function formatByteLimit(maxBytes) {
  if (maxBytes >= 1024 * 1024) {
    const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return `${mb}MB`;
  }
  if (maxBytes >= 1024) {
    return `${Math.round(maxBytes / 1024)}KB`;
  }
  return `${maxBytes}B`;
}

function makeHttpError(message, status = 400, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

export function readJsonBody(req, maxBytes = 24 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    let tooLarge = false;
    const chunks = [];
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (tooLarge) return;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        // Never call req.destroy() abruptly before sending HTTP 413, otherwise reverse proxies (Nginx) return 502
        finish(makeHttpError(`请求体过大（超过 ${formatByteLimit(maxBytes)} 限制）`, 413, {
          code: 'PAYLOAD_TOO_LARGE',
          closeConnection: true,
        }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled || tooLarge) return;
      if (chunks.length === 0) return finish(null, {});
      try {
        finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        finish(makeHttpError('无效的 JSON 请求体', 400, { code: 'INVALID_JSON' }));
      }
    });
    req.on('aborted', () => {
      if (!settled) finish(makeHttpError('客户端中止了请求上传', 400, { code: 'REQUEST_ABORTED' }));
    });
    req.on('error', (err) => {
      if (!settled) finish(err);
    });
  });
}

const STATIC_ASSET_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.css', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.json', '.webmanifest', '.woff', '.woff2', '.ttf', '.otf', '.ico', '.map',
]);

function serveStaticFile(req, res, filePath, extraHeaders = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    fs.accessSync(filePath, fs.constants.R_OK);
  } catch (err) {
    const status = err?.code === 'EACCES' || err?.code === 'EPERM' ? 403 : 404;
    res.writeHead(status);
    res.end(status === 403 ? 'Forbidden' : 'Not Found');
    return;
  }

  const mime = getMimeType(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath);
  const isFont = ext === '.woff2' || ext === '.woff';
  const noCache = ext === '.html' || ext === '.js' || ext === '.css' || baseName === 'sw.js';

  if (path.resolve(filePath) === path.join(PUBLIC_DIR, 'index.html')) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const injected = raw
      .replace(/^\s*<meta\s+name="app-(?:version|build)"[^>]*>\r?\n?/gim, '')
      .replace(/(<button\s+id="brandVersionPill"[^>]*>)v[^<]*(<\/button>)/i, `$1v${APP_VERSION}$2`)
      .replace(
        '</head>',
        `  <meta name="app-build" content="${SERVER_BUILD_HASH}" />\n  <meta name="app-version" content="v${APP_VERSION}" />\n</head>`,
      );
    const bodyBuf = Buffer.from(injected, 'utf8');
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': bodyBuf.length,
      'Cache-Control': 'no-cache',
      ...extraHeaders,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(bodyBuf);
    return;
  }

  const headers = {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': isFont ? 'public, max-age=31536000, immutable' : noCache ? 'no-cache' : 'public, max-age=3600',
    ...extraHeaders,
  };
  if (baseName === 'sw.js' && path.resolve(filePath) === path.join(PUBLIC_DIR, 'sw.js')) {
    headers['Service-Worker-Allowed'] = '/';
  }

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
  stream.on('error', () => { if (!res.writableEnded) res.end(); });
  stream.pipe(res);
}

const PKG_JSON = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
const APP_VERSION = String(PKG_JSON.version || '2.11.0');
const HANDOFFS_DIR = path.join(os.homedir(), '.config', 'antigravity-workbench', 'handoffs');
const CHANGELOG_PATH = path.resolve(__dirname, '..', 'CHANGELOG.md');
let changelogCache = { mtimeMs: 0, payload: null };
const PEER_STATUS_TTL_MS = 10_000;
const SELF_ENGINE_ID = 'antigravity';
const SELF_SERVICE_NAME = 'antigravity-lan';
const AW_PEER_CATALOG = [
  { id: 'antigravity', name: 'Antigravity', path: '/antigravity/', localPort: 8787, expectedService: 'antigravity-lan' },
  { id: 'codex', name: 'Codex', path: '/codex/', localPort: 8788, expectedService: 'codex-lan' },
  { id: 'zcode', name: 'ZCode', path: '/zcode/', localPort: 8789, expectedService: 'zcode-lan' },
];
const KNOWN_AW_SERVICES = new Set(AW_PEER_CATALOG.map((p) => p.expectedService));
let peerStatusCache = { ts: 0, key: '', payload: null };
let peersStatusCache = { ts: 0, key: '', payload: null };

function resolveMultiPeerSpecs(cfg) {
  const byId = new Map();
  for (const base of AW_PEER_CATALOG) {
    if (base.id === SELF_ENGINE_ID) continue;
    byId.set(base.id, {
      id: base.id,
      name: base.name,
      path: base.path,
      localPort: base.localPort,
      expectedService: base.expectedService,
      url: '',
      configured: false,
      disabled: false,
    });
  }

  // Legacy peerWorkbenchUrl overrides the primary legacy peer ('codex')
  const explicitRaw = String(cfg.peerWorkbenchUrl || process.env.AGY_LAN_PEER_URL || '').trim();
  const explicitLower = explicitRaw.toLowerCase();
  const legacySpec = byId.get('codex');
  if (legacySpec) {
    if (explicitLower === 'off' || explicitLower === 'disabled' || explicitLower === 'none') {
      legacySpec.disabled = true;
      legacySpec.configured = false;
      legacySpec.url = '';
    } else if (explicitRaw) {
      try {
        const parsed = new URL(explicitRaw);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          legacySpec.url = parsed.toString().replace(/\/+$/, '');
          legacySpec.configured = true;
          if (parsed.port) legacySpec.localPort = Number(parsed.port) || legacySpec.localPort;
          if (parsed.pathname && parsed.pathname !== '/') {
            legacySpec.path = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
          }
        }
      } catch {}
    }
  }

  // Optional peerWorkbenches overrides / extends peer list
  const extraPeers = normalizePeerWorkbenches(cfg.peerWorkbenches);
  for (const entry of extraPeers) {
    if (entry.id === SELF_ENGINE_ID) continue;
    const prev = byId.get(entry.id);
    if (prev) {
      if (entry.name) prev.name = entry.name;
      if (entry.path) prev.path = entry.path;
      if (entry.localPort > 0) prev.localPort = entry.localPort;
      if (entry.url === 'disabled') {
        prev.disabled = true;
        prev.configured = false;
        prev.url = '';
      } else if (entry.url) {
        prev.disabled = false;
        prev.configured = true;
        prev.url = entry.url;
      }
    } else {
      const isDisabled = entry.url === 'disabled';
      byId.set(entry.id, {
        id: entry.id,
        name: entry.name || entry.id,
        path: entry.path || `/${entry.id}/`,
        localPort: entry.localPort || 0,
        expectedService: '',
        url: isDisabled ? '' : (entry.url || ''),
        configured: Boolean(!isDisabled && entry.url),
        disabled: isDisabled,
      });
    }
  }

  return Array.from(byId.values());
}

async function probeSinglePeer(spec) {
  if (spec.disabled) {
    return {
      id: spec.id,
      name: spec.name,
      path: spec.path,
      localPort: spec.localPort,
      configured: false,
      online: false,
      version: '',
      activeCount: 0,
      pendingCount: 0,
    };
  }

  const probeBase = spec.url
    ? spec.url.replace(/\/+$/, '')
    : (spec.localPort > 0 ? `http://127.0.0.1:${spec.localPort}` : '');

  if (!probeBase) {
    return {
      id: spec.id,
      name: spec.name,
      path: spec.path,
      localPort: spec.localPort,
      configured: Boolean(spec.configured),
      online: false,
      version: '',
      activeCount: 0,
      pendingCount: 0,
      ...(spec.url ? { url: spec.url } : {}),
    };
  }

  try {
    const res = await fetch(`${probeBase}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || typeof data !== 'object' || data.ok === false) {
      throw new Error('Unexpected peer health payload');
    }
    const svc = String(data.service || '').trim();
    if (svc === SELF_SERVICE_NAME) {
      throw new Error('Self-echo peer health rejected');
    }
    if (spec.expectedService && svc && svc !== spec.expectedService && svc !== spec.id && KNOWN_AW_SERVICES.has(svc)) {
      throw new Error(`Mismatched peer service: ${svc}`);
    }
    const activeCount = Number(
      data.activeCount
      ?? data.activeTurnsCount
      ?? data.activeSessionsCount
      ?? data.runningSessionsCount
      ?? 0,
    ) || 0;
    const pendingCount = Number(
      data.pendingCount
      ?? data.pendingApprovalsCount
      ?? data.pendingPermissionsCount
      ?? 0,
    ) || 0;
    const version = String(data.version || '').trim();
    return {
      id: spec.id,
      name: spec.name,
      path: spec.path,
      localPort: spec.localPort,
      configured: true,
      online: true,
      version,
      activeCount,
      pendingCount,
      ...(spec.url ? { url: spec.url } : {}),
    };
  } catch {
    return {
      id: spec.id,
      name: spec.name,
      path: spec.path,
      localPort: spec.localPort,
      configured: Boolean(spec.configured),
      online: false,
      version: '',
      activeCount: 0,
      pendingCount: 0,
      ...(spec.url ? { url: spec.url } : {}),
    };
  }
}

async function fetchPeersStatus({ force = false } = {}) {
  const cfg = getConfig();
  const specs = resolveMultiPeerSpecs(cfg);
  const cacheKey = specs.map((s) => `${s.id}|${s.url}|${s.path}|${s.localPort}|${s.disabled ? 1 : 0}`).join(';');
  const now = Date.now();
  if (!force && peersStatusCache.payload && peersStatusCache.key === cacheKey && now - peersStatusCache.ts < PEER_STATUS_TTL_MS) {
    return peersStatusCache.payload;
  }

  const peers = await Promise.all(specs.map((spec) => probeSinglePeer(spec)));
  const payload = {
    ok: true,
    self: SELF_ENGINE_ID,
    peers,
  };
  peersStatusCache = { ts: now, key: cacheKey, payload };
  return payload;
}

async function fetchPeerStatus({ force = false } = {}) {
  const cfg = getConfig();
  const explicitRaw = String(cfg.peerWorkbenchUrl || process.env.AGY_LAN_PEER_URL || '').trim();
  const explicitLower = explicitRaw.toLowerCase();
  if (explicitLower === 'off' || explicitLower === 'disabled' || explicitLower === 'none') {
    return {
      ok: true,
      configured: false,
      online: false,
      peer: {
        id: 'codex',
        name: 'Codex',
        path: '/codex/',
        localPort: 8788,
        version: '',
        activeCount: 0,
        pendingCount: 0,
      },
    };
  }

  const probeBase = explicitRaw ? explicitRaw.replace(/\/+$/, '') : 'http://127.0.0.1:8788';
  let localPort = 8788;
  let peerPath = '/codex/';
  try {
    const parsed = new URL(probeBase);
    if (parsed.port) localPort = Number(parsed.port) || 8788;
    if (parsed.pathname && parsed.pathname !== '/') {
      peerPath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
    }
  } catch {}

  const now = Date.now();
  if (!force && peerStatusCache.payload && peerStatusCache.key === probeBase && now - peerStatusCache.ts < PEER_STATUS_TTL_MS) {
    return peerStatusCache.payload;
  }

  let payload;
  try {
    const res = await fetch(`${probeBase}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || data.ok === false || data.service === 'antigravity-lan') {
      throw new Error('Unexpected peer health payload');
    }
    const activeCount = Number(data.activeTurnsCount ?? data.activeCount ?? 0) || 0;
    const pendingCount = Number(data.pendingApprovalsCount ?? data.pendingCount ?? 0) || 0;
    const version = String(data.version || '').trim();
    payload = {
      ok: true,
      configured: true,
      online: true,
      peer: {
        id: 'codex',
        name: 'Codex',
        path: peerPath,
        localPort,
        version,
        activeCount,
        pendingCount,
        ...(explicitRaw ? { url: explicitRaw } : {}),
      },
    };
  } catch {
    payload = {
      ok: true,
      configured: Boolean(explicitRaw),
      online: false,
      peer: {
        id: 'codex',
        name: 'Codex',
        path: peerPath,
        localPort,
        version: '',
        activeCount: 0,
        pendingCount: 0,
        ...(explicitRaw ? { url: explicitRaw } : {}),
      },
    };
  }

  peerStatusCache = { ts: now, key: probeBase, payload };
  return payload;
}

function enrichHandoffRecordFromDisk(record) {
  if (!record || !record.id) return record;
  let raw = null;
  try {
    const fp = path.join(HANDOFFS_DIR, `${record.id}.json`);
    if (fs.existsSync(fp)) {
      raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    }
  } catch {}
  const fromId = String(raw?.fromId || record.sourceId || '').trim();
  const fromKind = String(raw?.fromKind || '').trim();
  const fromUrl = String(raw?.fromUrl || '').trim();
  return {
    ...record,
    fromId,
    fromKind,
    fromUrl,
  };
}

async function extractAutoHandoffSummary({ conversationId = '', kind = '', cwdHint = '' } = {}) {
  const id = String(conversationId || '').trim();
  if (!id) return { summary: '', cwd: '', title: '' };

  const tryLan = async () => {
    if (!acp.sessions.has(id)) {
      try {
        await acp.loadSession(id, cwdHint || '');
      } catch {
        return null;
      }
    }
    const res = acp.buildHandoffSummaryFromSession(id);
    if (!res.summary && !res.title && !res.cwd) return null;
    return res;
  };

  const tryDesktop = async () => {
    try {
      const conv = await getDesktopConversation(id);
      if (!conv) return null;
      let items = Array.isArray(conv.items) ? [...conv.items] : [];
      if (conv.linkedLanSessionId && acp.sessions.has(conv.linkedLanSessionId)) {
        const linked = acp.sessions.get(conv.linkedLanSessionId);
        if (linked?.items?.length) items = items.concat(linked.items);
      }
      const recent = items
        .filter((it) => (it.type === 'user' || it.type === 'assistant') && !it.isQuestionEcho && String(it.text || '').trim())
        .slice(-8)
        .map((it) => {
          const role = it.type === 'user' ? '用户' : 'Antigravity';
          const limit = it.type === 'user' ? 600 : 1200;
          return `### ${role}\n${String(it.text || '').trim().slice(0, limit)}`;
        })
        .join('\n\n');
      const artLines = Array.isArray(conv.artifacts) && conv.artifacts.length
        ? `\n\n### 相关产物\n${conv.artifacts.slice(0, 8).map((a) => `- ${a.name}: \`${a.absPath}\``).join('\n')}`
        : '';
      return {
        summary: `${recent}${artLines}`.trim().slice(0, 6000),
        cwd: conv.workspacePath || '',
        title: conv.title || '',
      };
    } catch {
      return null;
    }
  };

  if (kind === 'lan') {
    return (await tryLan()) || (await tryDesktop()) || { summary: '', cwd: '', title: '' };
  }
  if (kind === 'desktop') {
    return (await tryDesktop()) || (await tryLan()) || { summary: '', cwd: '', title: '' };
  }
  if (acp.sessions.has(id)) {
    return (await tryLan()) || (await tryDesktop()) || { summary: '', cwd: '', title: '' };
  }
  return (await tryDesktop()) || (await tryLan()) || { summary: '', cwd: '', title: '' };
}

function parseSemverTuple(verStr = '') {
  const m = String(verStr || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function classifyChangelogTag(headings = []) {
  const joined = headings.join(' ').toLowerCase();
  const hasAdd = /added|feat|new/.test(joined);
  const hasUpd = /upgraded|changed/.test(joined);
  const hasFix = /fixed|bug/.test(joined);
  const hasOpt = /polished|opt|perf/.test(joined);
  if (hasAdd && !hasUpd && !hasFix) return '新增';
  if (hasFix && !hasAdd && !hasUpd) return '修复';
  if (hasOpt && !hasAdd && !hasUpd) return '优化';
  if (hasAdd) return '新增';
  if (hasUpd) return '更新';
  return '优化';
}

function parseChangelogFile() {
  try {
    if (!fs.existsSync(CHANGELOG_PATH)) {
      return { ok: true, current_version: `v${APP_VERSION}`, latest_date: '', total: 0, entries: [] };
    }
    const st = fs.statSync(CHANGELOG_PATH);
    if (changelogCache.payload && changelogCache.mtimeMs === st.mtimeMs) {
      return changelogCache.payload;
    }
    const raw = fs.readFileSync(CHANGELOG_PATH, 'utf8').replace(/\r\n/g, '\n');
    const lines = raw.split('\n');
    const entries = [];
    let cur = null;

    const flushCur = () => {
      if (!cur) return;
      cur.tag = classifyChangelogTag(cur._headings);
      const firstLead = cur.changes[0]?.lead || cur.changes[0]?.text || '';
      cur.title = firstLead.replace(/（[^）]*）/g, '').slice(0, 48) || `版本 ${cur.version} 更新`;
      delete cur._headings;
      entries.push(cur);
      cur = null;
    };

    for (const line of lines) {
      const h2 = line.match(/^##\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+)\]?\s*(?:[-–—]\s*(\d{4}-\d{2}-\d{2}))?/i);
      if (h2) {
        flushCur();
        cur = {
          version: `v${h2[1]}`,
          date: h2[2] || '',
          tag: '更新',
          title: '',
          changes: [],
          _headings: [],
        };
        continue;
      }
      if (!cur) continue;
      const h3 = line.match(/^###\s+(.+)$/);
      if (h3) {
        cur._headings.push(h3[1].trim());
        continue;
      }
      const bullet = line.match(/^(\s*)[-*]\s+(.+)$/);
      if (bullet) {
        const indent = bullet[1].length;
        const body = bullet[2].trim();
        const leadMatch = body.match(/^\*\*(.+?)\*\*(?:[：:]\s*(.*))?$/);
        if (leadMatch) {
          cur.changes.push({
            lead: leadMatch[1].trim(),
            text: (leadMatch[2] || '').trim(),
            sub: indent >= 2,
          });
        } else {
          cur.changes.push({ lead: '', text: body.replace(/\*\*(.+?)\*\*/g, '$1'), sub: indent >= 2 });
        }
      }
    }
    flushCur();

    // Sort strictly newest-first: date DESC, then semver DESC
    entries.sort((a, b) => {
      const da = a.date || '';
      const db = b.date || '';
      if (da !== db) return db.localeCompare(da);
      const va = parseSemverTuple(a.version);
      const vb = parseSemverTuple(b.version);
      for (let i = 0; i < 3; i++) {
        if (va[i] !== vb[i]) return vb[i] - va[i];
      }
      return 0;
    });

    const payload = {
      ok: true,
      current_version: `v${APP_VERSION}`,
      latest_date: entries[0]?.date || '',
      total: entries.length,
      entries,
    };
    changelogCache = { mtimeMs: st.mtimeMs, payload };
    return payload;
  } catch (err) {
    return { ok: false, error: err?.message || '读取更新日志失败', current_version: `v${APP_VERSION}`, entries: [] };
  }
}
function computeServerBuildHash() {
  const h = crypto.createHash('sha256');
  h.update(APP_VERSION);
  const files = [
    'index.html',
    'sw.js',
    'css/app.css',
    'css/spire-update-guard.css',
    'js/app.js',
    'js/markdown.js',
    'js/local-link-runtime.js',
    'js/icons.js',
    'js/qr-svg.js',
    'js/pokespire-ui.js',
    'js/spire-update-guard.js',
  ];
  for (const rel of files) {
    const p = path.join(PUBLIC_DIR, rel);
    try {
      if (fs.existsSync(p)) h.update(fs.readFileSync(p));
    } catch {}
  }
  return h.digest('hex').slice(0, 8);
}
const SERVER_BUILD_HASH = computeServerBuildHash();

function requireAuth(req, res) {
  const token = extractAuthToken(req);
  const session = validateSessionToken(token);
  if (!session) {
    sendJson(res, 401, { ok: false, error: '未登录或会话已过期', code: 'UNAUTHORIZED' });
    return null;
  }
  return session;
}

async function handleApi(req, res, urlObj) {
  const p = urlObj.pathname;
  const method = req.method || 'GET';

  if (p === '/api/health' && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    let activeSessionsCount = 0;
    for (const s of acp.sessions.values()) {
      if (s.status === 'running' || s.status === 'awaiting_permission') activeSessionsCount += 1;
    }
    const pendingPermissionsCount = acp.getAllPendingPermissions().length;
    return sendJson(res, 200, {
      ok: true,
      service: 'antigravity-lan',
      version: `v${APP_VERSION}`,
      build: SERVER_BUILD_HASH,
      acpReady: acp.ready,
      activeSessionsCount,
      pendingPermissionsCount,
      activeCount: activeSessionsCount,
      pendingCount: pendingPermissionsCount,
      agentInfo: acp.agentInfo,
    });
  }

  if (p === '/api/changelog' && method === 'GET') {
    return sendJson(res, 200, parseChangelogFile());
  }

  if (p === '/api/auth/status' && method === 'GET') {
    const session = validateSessionToken(extractAuthToken(req));
    return sendJson(res, 200, {
      authenticated: Boolean(session),
      device: session ? { id: session.id, device: session.device, ip: session.ip } : null,
    });
  }

  if (p === '/api/auth/login' && method === 'POST') {
    const body = await readJsonBody(req, 8192);
    const result = await verifyLoginAsync(body.pin, getClientIp(req), req.headers['user-agent']);
    if (!result.ok) {
      return sendJson(res, result.status || 401, { ok: false, error: result.error });
    }
    const maxAge = 365 * 24 * 60 * 60; // 1 year
    const isHttps = isRequestHttps(req);
    const cookie = `${COOKIE_NAME}=${encodeURIComponent(result.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
    return sendJson(
      res,
      200,
      { ok: true, device: { id: result.session.id, device: result.session.device }, expiresInDays: 365 },
      { 'Set-Cookie': cookie },
    );
  }

  if (p === '/api/auth/logout' && method === 'POST') {
    const session = validateSessionToken(extractAuthToken(req));
    if (session) revokeSession(session.id);
    const isHttps = isRequestHttps(req);
    const clearCookie = `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? '; Secure' : ''}`;
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
  }

  if (p === '/api/desktop/bridge/register' && method === 'POST') {
    if (!isLocalRequest(req)) {
      return sendJson(res, 403, { ok: false, error: '仅允许本机回环地址登记桥接' });
    }
    const token = String(req.headers['x-bridge-token'] || '');
    if (!timingSafeStringEqual(token, getBridgeToken())) {
      return sendJson(res, 401, { ok: false, error: '无效的桥接令牌' });
    }
    const body = await readJsonBody(req, 16384);
    const result = await registerDesktopBridge(body);
    if (result?.skipped) {
      return sendJson(res, 200, result);
    }
    try { lastBridgeFileMtimeMs = fs.statSync(BRIDGE_FILE).mtimeMs; } catch {}
    lastKnownBridgeOnline = Boolean(result.online);
    broadcastSse({
      type: 'desktop_bridge_updated',
      registeredAt: result.registeredAt || '',
      online: Boolean(result.online),
      verified: Boolean(result.verified),
    });
    return sendJson(res, 200, result);
  }

  const authSession = requireAuth(req, res);
  if (!authSession) return;

  if (p === '/api/diagnostics' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      uptimeSec: Math.floor(process.uptime()),
      memRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      sseClients: sseClients.size,
      sseEventSeq,
      acpSessions: acp.sessions.size,
      acpReady: Boolean(acp.ready),
      watchedDesktopIds: desktopWatcher.getWatchedCount(),
      port: PORT,
      version: `v${APP_VERSION}`,
      build: SERVER_BUILD_HASH,
      nodeVersion: process.version,
    });
  }

  if (p === '/api/events' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const cleanup = () => {
      sseClients.delete(res);
    };
    res.on('error', cleanup);
    res.on('close', cleanup);
    req.on('close', cleanup);

    res.write(`id: ${sseEventSeq}\ndata: ${JSON.stringify({
      type: 'connected',
      ts: Date.now(),
      lastEventId: sseEventSeq,
      pendingPermissions: acp.getAllPendingPermissions(),
    })}\n\n`);

    // Tier A: Last-Event-ID replay from ring buffer
    const rawLastId = req.headers['last-event-id'] ?? urlObj.searchParams.get('lastEventId') ?? '';
    const parsedLastId = Number.parseInt(String(rawLastId).trim(), 10);
    if (Number.isFinite(parsedLastId) && parsedLastId > 0 && parsedLastId < sseEventSeq) {
      for (const entry of sseRingBuffer) {
        if (entry.id > parsedLastId) {
          if (res.writableEnded || res.destroyed) break;
          try {
            res.write(entry.frame);
          } catch {
            cleanup();
            return;
          }
        }
      }
    }

    sseClients.add(res);
    return;
  }

  // --- Settings & Mobile QR Pairing ---
  if (p === '/api/mobile/pair-qr' && method === 'GET') {
    const payload = issueMobilePairingPayload({
      port: PORT,
      ip: getClientIp(req),
    });
    return sendJson(res, 200, {
      ok: true,
      ...payload,
      payload,
    });
  }

  if ((p === '/api/settings' || p === '/api/config') && method === 'GET') {
    const catalog = acp.getModelCatalog();
    return sendJson(res, 200, {
      ok: true,
      version: `v${APP_VERSION}`,
      build: SERVER_BUILD_HASH,
      config: getPublicConfig(),
      devices: listActiveDevices(authSession.id),
      network: getNetworkAddresses(PORT),
      agentInfo: acp.agentInfo,
      knownConfigOptions: catalog.configOptions,
      modelCatalog: catalog,
    });
  }

  if (p === '/api/settings' && method === 'POST') {
    const body = await readJsonBody(req, 65536);
    const patch = {};
    if (typeof body.defaultCwd === 'string' && body.defaultCwd.trim()) patch.defaultCwd = body.defaultCwd.trim();
    if (typeof body.defaultMode === 'string') patch.defaultMode = body.defaultMode;
    if (typeof body.autoApprovePermissions === 'boolean') patch.autoApprovePermissions = body.autoApprovePermissions;
    if (typeof body.showDispatchButton === 'boolean') patch.showDispatchButton = body.showDispatchButton;
    if (typeof body.newSessionRoute === 'string' && ['auto', 'desktop', 'lan'].includes(body.newSessionRoute)) {
      patch.newSessionRoute = body.newSessionRoute;
    }
    if (typeof body.desktopSendMode === 'string' && (body.desktopSendMode === 'handoff' || body.desktopSendMode === 'dispatch')) {
      patch.desktopSendMode = body.desktopSendMode;
    }
    if (typeof body.runningSendPolicy === 'string' && (body.runningSendPolicy === 'queue' || body.runningSendPolicy === 'interrupt')) {
      patch.runningSendPolicy = body.runningSendPolicy;
    }
    if (typeof body.defaultModel === 'string') patch.defaultModel = body.defaultModel;
    if (typeof body.defaultThoughtLevel === 'string') patch.defaultThoughtLevel = body.defaultThoughtLevel;
    if (typeof body.peerWorkbenchUrl === 'string') {
      patch.peerWorkbenchUrl = body.peerWorkbenchUrl.trim();
      peerStatusCache.ts = 0;
      peersStatusCache.ts = 0;
    }
    if (Array.isArray(body.peerWorkbenches)) {
      patch.peerWorkbenches = normalizePeerWorkbenches(body.peerWorkbenches);
      peerStatusCache.ts = 0;
      peersStatusCache.ts = 0;
    }
    if (typeof body.publicBaseUrl === 'string') patch.publicBaseUrl = body.publicBaseUrl.trim();
    if (Array.isArray(body.pinnedWorkspaces)) patch.pinnedWorkspaces = body.pinnedWorkspaces.slice(0, 30);
    if (Array.isArray(body.customPrompts)) patch.customPrompts = body.customPrompts.slice(0, 30);
    if (Array.isArray(body.quickPhrases)) patch.quickPhrases = body.quickPhrases.slice(0, 12);
    if (body.bark && typeof body.bark === 'object') {
      patch.bark = {
        enabled: Boolean(body.bark.enabled),
        url: String(body.bark.url || '').trim(),
        notifyOnComplete: body.bark.notifyOnComplete !== false,
        notifyOnPermission: body.bark.notifyOnPermission !== false,
        sound: String(body.bark.sound || 'bell').trim(),
      };
    }
    saveConfig(patch);
    if (typeof patch.autoApprovePermissions === 'boolean') {
      acp.setGlobalAutoApprove(patch.autoApprovePermissions);
    }
    if (typeof patch.defaultMode === 'string' && patch.defaultMode) {
      await acp.setGlobalMode(patch.defaultMode).catch(() => {});
    }
    const catalog = acp.getModelCatalog();
    return sendJson(res, 200, {
      ok: true,
      config: getPublicConfig(),
      knownConfigOptions: catalog.configOptions,
      modelCatalog: catalog,
    });
  }

  if (p === '/api/settings/pin' && method === 'POST') {
    const body = await readJsonBody(req, 8192);
    setPin(body.newPin);
    if (body.revokeOthers) revokeAllOtherSessions(authSession.id);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/settings/devices/revoke' && method === 'POST') {
    const body = await readJsonBody(req, 8192);
    if (body.allOthers) revokeAllOtherSessions(authSession.id);
    else if (body.sessionId) revokeSession(body.sessionId);
    return sendJson(res, 200, { ok: true, devices: listActiveDevices(authSession.id) });
  }

  if (p === '/api/settings/bark/test' && method === 'POST') {
    const body = await readJsonBody(req, 8192);
    const resBark = await testBark(body.url || getConfig().bark?.url, body.sound || getConfig().bark?.sound);
    return sendJson(res, 200, resBark);
  }

  if (p === '/api/usage' && method === 'GET') {
    const force = urlObj.searchParams.get('force') === '1';
    const data = await acp.getQuotaUsage(force);
    return sendJson(res, 200, data);
  }

  if (p === '/api/models' && method === 'GET') {
    const force = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('force') === '1';
    if (force) {
      await Promise.allSettled([acp.refreshModelCatalog(true), acp.getQuotaUsage(true)]);
    } else if (!acp.cliCatalog && !acp.cliCatalogInflight) {
      acp.refreshModelCatalog(false).catch(() => {});
    }
    const catalog = acp.getModelCatalog();
    return sendJson(res, 200, {
      ok: true,
      ...catalog,
      modelCatalog: catalog,
    });
  }

  if (p === '/api/models/refresh' && method === 'POST') {
    const [, usage] = await Promise.all([
      acp.refreshModelCatalog(true, { emitEvent: false }).catch(() => acp.getModelCatalog()),
      acp.getQuotaUsage(true).catch(() => acp.usageCache.data || null),
    ]);
    const catalog = acp.getModelCatalog();
    const effectiveUsage = usage || catalog.usage || null;
    broadcastSse({
      type: 'models_updated',
      refreshedAt: catalog.refreshedAt || new Date().toISOString(),
      ...catalog,
      modelCatalog: catalog,
      usage: effectiveUsage,
    });
    return sendJson(res, 200, {
      ok: true,
      ...catalog,
      modelCatalog: catalog,
      usage: effectiveUsage,
    });
  }

  // --- Cross-Engine Peer Status & Atomic Handoff Box ---
  if (p === '/api/peer/status' && method === 'GET') {
    const force = urlObj.searchParams.get('force') === '1' || urlObj.searchParams.get('fresh') === '1';
    const data = await fetchPeerStatus({ force });
    return sendJson(res, 200, data);
  }

  if (p === '/api/peers/status' && method === 'GET') {
    const force = urlObj.searchParams.get('force') === '1' || urlObj.searchParams.get('fresh') === '1';
    const data = await fetchPeersStatus({ force });
    return sendJson(res, 200, data);
  }

  if (p === '/api/handoff' && method === 'POST') {
    const body = await readJsonBody(req, 262144);
    const fromId = String(body.fromId || body.sourceId || body.conversationId || body.sessionId || '').trim();
    const rawKind = body.fromKind || body.kind;
    let fromKind = rawKind === 'lan' ? 'lan' : rawKind === 'desktop' ? 'desktop' : '';
    if (!fromKind && fromId) {
      fromKind = acp.sessions.has(fromId) ? 'lan' : 'desktop';
    }
    const fromEngine = String(body.fromEngine || body.sourceEngine || 'antigravity').trim() || 'antigravity';
    const fromUrl = String(body.fromUrl || '').trim() || (fromId ? `?conv=${encodeURIComponent(fromId)}` : '');
    let cwd = String(body.cwd || '').trim();
    let title = String(body.title || '').trim();
    let summary = String(body.summary || '').trim();
    let diffSnippet = String(body.diffSnippet || '').trim();

    if (fromId && (!summary || !cwd || !title)) {
      const extracted = await extractAutoHandoffSummary({
        conversationId: fromId,
        kind: fromKind,
        cwdHint: cwd,
      });
      if (!summary && extracted.summary) summary = extracted.summary;
      if (!cwd && extracted.cwd) cwd = extracted.cwd;
      if (!title && extracted.title) title = extracted.title;
    }
    if (!cwd) cwd = getConfig().defaultCwd || '';
    if (!diffSnippet && cwd) {
      diffSnippet = await getCompactGitDiffSnippet(cwd, 3000).catch(() => '');
    }

    const record = createHandoffRecord({
      fromEngine,
      toEngine: String(body.toEngine || body.targetEngine || 'codex').trim() || 'codex',
      cwd,
      title,
      summary,
      diffSnippet,
      sourceId: fromId,
      fromId,
      fromKind,
      fromUrl,
    });
    return sendJson(res, 200, { ok: true, ...record, handoff: record });
  }

  const handoffMatch = p.match(/^\/api\/handoff\/([^/]+)$/);
  if (handoffMatch && method === 'GET') {
    const handoffId = safeDecodeParam(handoffMatch[1]);
    const baseRecord = readHandoffRecord(handoffId);
    if (!baseRecord) {
      return sendJson(res, 404, { ok: false, error: '交接包不存在或已过期' });
    }
    const record = enrichHandoffRecordFromDisk(baseRecord);
    return sendJson(res, 200, { ok: true, ...record, handoff: record });
  }

  // --- Shared Workbench (Plugins Chinese Catalog + Shared Prompt Templates) ---
  if (p === '/api/workbench/state' && method === 'GET') {
    const cwdParam = urlObj.searchParams.get('cwd') || getConfig().defaultCwd || '';
    return sendJson(res, 200, getWorkbenchState(cwdParam));
  }

  if (p === '/api/workbench/config' && method === 'POST') {
    const body = await readJsonBody(req, 65536);
    saveSharedWorkbenchConfig(body || {});
    const cwdParam = String(body?.cwd || getConfig().defaultCwd || '');
    return sendJson(res, 200, { ok: true, state: getWorkbenchState(cwdParam) });
  }

  // --- Module A: ACP Sessions ---
  if (p === '/api/sessions' && method === 'GET') {
    const force = urlObj.searchParams.get('force') === '1' || urlObj.searchParams.get('fresh') === '1';
    const now = Date.now();
    if (!force && sessionsListCache.data && now - sessionsListCache.ts < 2000) {
      return sendJson(res, 200, sessionsListCache.data);
    }
    if (!force && sessionsListCache.promise) {
      return sendJson(res, 200, await sessionsListCache.promise);
    }
    const buildPromise = (async () => {
      const [rawSessions, deskSnap] = await Promise.all([
        acp.listSavedSessions(),
        getDesktopMetaSnapshot().catch(() => ({ metaMap: new Map(), online: false, sqlIdx: { summaryById: new Map() } })),
      ]);
      const annCache = loadAnnotationsCache();
      const links = loadHandoffLinks();
      const sessions = rawSessions.map((s) => {
        const ann = annCache[s.sessionId] || {};
        const deskMeta = deskSnap.metaMap.get(s.sessionId) || null;
        const sqlRec = deskSnap.sqlIdx?.summaryById?.get(s.sessionId) || null;
        const isLiveLan = s.status === 'running' || s.status === 'awaiting_permission';
        const swSnap = getBrainSwarmSnapshot(s.sessionId, { parentRunning: isLiveLan });

        const rawLanTitle = (ann.titleManual && ann.title)
          || (deskSnap.online && deskMeta?.title)
          || sqlRec?.title
          || swSnap?.summary?.title
          || (!s.titleIsProvisional ? s.title : '')
          || ann.title
          || s.title;
        if (s.loaded && rawLanTitle && rawLanTitle !== s.title && !/^新对话|^\(未命名会话\)/.test(rawLanTitle)) {
          acp.syncAuthoritativeTitle(s.sessionId, rawLanTitle);
        }
        const zhLanTitle = translatePrismTitle(rawLanTitle);

        let modelId = s.modelId || '';
        let hasPendingQuestion = Boolean(s.hasPendingQuestion);
        let lastFinishedAt = s.lastFinishedAt || '';
        if (!s.loaded || !modelId || !lastFinishedAt) {
          const tailMeta = peekBrainTranscriptMeta(s.sessionId);
          if (!modelId && tailMeta.model) modelId = tailMeta.model;
          if (!s.loaded && tailMeta.hasPendingQuestion) hasPendingQuestion = true;
          if (!lastFinishedAt && !isLiveLan && tailMeta.lastResponseMs > 0) {
            lastFinishedAt = new Date(tailMeta.lastResponseMs).toISOString();
          }
        }
        const attentionState = s.status === 'awaiting_permission'
          ? 'awaiting_permission'
          : s.status === 'running'
            ? 'running'
            : hasPendingQuestion
              ? 'awaiting_confirm'
              : 'idle';

        const pinned = deskSnap.online && deskMeta ? Boolean(deskMeta.pinned) : Boolean(ann.pinned);
        const starred = deskSnap.online && deskMeta ? Boolean(deskMeta.starred) : Boolean(ann.starred);
        const archived = deskSnap.online && deskMeta
          ? Boolean(deskMeta.archived)
          : (typeof ann.archived === 'boolean' ? ann.archived : Boolean(sqlRec?.archivedFromDb));

        return {
          ...s,
          title: zhLanTitle,
          originalTitle: rawLanTitle !== zhLanTitle ? rawLanTitle : '',
          modelId,
          lastFinishedAt,
          completedAt: lastFinishedAt,
          lastActivityMs: Number(s.lastActivityMs || Date.parse(s.lastActivityAt || s.updatedAt || '') || 0),
          hasPendingQuestion,
          pendingPermissionCount: Number(s.pendingPermissionCount || 0),
          attentionState,
          pinned,
          starred,
          archived,
          linkedDesktopId: links.lanToDesktop[s.sessionId] || '',
          hasSwarm: Boolean(swSnap),
          swarmSummary: swSnap ? {
            ...swSnap.summary,
            isLive: Boolean(swSnap.isLive),
            source: swSnap.source,
          } : null,
        };
      });
      const payload = {
        sessions,
        pendingPermissions: acp.getAllPendingPermissions(),
      };
      sessionsListCache = { ts: Date.now(), promise: null, data: payload };
      return payload;
    })().finally(() => {
      if (sessionsListCache.promise === buildPromise) sessionsListCache.promise = null;
    });
    sessionsListCache.promise = buildPromise;
    return sendJson(res, 200, await buildPromise);
  }

  if (p === '/api/sessions' && method === 'POST') {
    const body = await readJsonBody(req, 16384);
    const session = await acp.createSession({
      cwd: body.cwd,
      title: body.title || '',
      modeId: body.modeId,
      modelId: body.modelId,
      thoughtLevel: body.thoughtLevel,
    });
    invalidateSessionsListCache();
    return sendJson(res, 200, { ok: true, session });
  }

  let m;
  if ((m = p.match(/^\/api\/sessions\/([^/]+)$/)) && method === 'GET') {
    const sid = safeDecodeParam(m[1]);
    const cwdHint = urlObj.searchParams.get('cwd') || '';
    const [session, deskSnap] = await Promise.all([
      acp.loadSession(sid, cwdHint),
      getDesktopMetaSnapshot().catch(() => ({ metaMap: new Map(), online: false, sqlIdx: { summaryById: new Map() } })),
    ]);
    const outSession = { ...session };
    const ann = loadAnnotationsCache()[sid] || {};
    const deskMeta = deskSnap.metaMap.get(sid) || null;
    const sqlRec = deskSnap.sqlIdx?.summaryById?.get(sid) || null;
    const rawResolved = (ann.titleManual && ann.title)
      || (deskSnap.online && deskMeta?.title)
      || sqlRec?.title
      || (!outSession.titleIsProvisional ? outSession.title : '')
      || ann.title
      || outSession.title;
    if (rawResolved && rawResolved !== outSession.title && !/^新对话|^\(未命名会话\)/.test(rawResolved)) {
      acp.syncAuthoritativeTitle(sid, rawResolved);
    }
    if (rawResolved) {
      const zhTitle = translatePrismTitle(rawResolved);
      outSession.title = zhTitle;
      outSession.originalTitle = rawResolved !== zhTitle ? rawResolved : '';
    }
    outSession.pinned = deskSnap.online && deskMeta ? Boolean(deskMeta.pinned) : Boolean(ann.pinned);
    outSession.starred = deskSnap.online && deskMeta ? Boolean(deskMeta.starred) : Boolean(ann.starred);
    outSession.archived = deskSnap.online && deskMeta ? Boolean(deskMeta.archived) : Boolean(ann.archived);

    const isLiveLan = outSession.status === 'running' || outSession.status === 'awaiting_permission';
    const swSnap = getBrainSwarmSnapshot(sid, { parentRunning: isLiveLan });
    if (swSnap) {
      desktopWatcher.watch(sid);
      outSession.swarm = {
        ...swSnap.swarm,
        isLive: Boolean(swSnap.isLive),
      };
    }
    return sendJson(res, 200, { ok: true, session: outSession });
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/swarm$/)) && method === 'GET') {
    const sid = safeDecodeParam(m[1]);
    const liveMem = acp.sessions.get(sid);
    const isLiveLan = Boolean(liveMem && (liveMem.status === 'running' || liveMem.status === 'awaiting_permission'));
    const swSnap = getBrainSwarmSnapshot(sid, { parentRunning: isLiveLan });
    if (swSnap) desktopWatcher.watch(sid);
    const swarmOut = swSnap?.swarm
      ? { ...swSnap.swarm, isLive: Boolean(swSnap.isLive) }
      : null;
    return sendJson(res, 200, { ok: true, swarm: swarmOut });
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)$/)) && method === 'DELETE') {
    const sid = safeDecodeParam(m[1]);
    await acp.closeSession(sid);
    return sendJson(res, 200, { ok: true });
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/prompt$/)) && method === 'POST') {
    const sid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    const payload = {
      text: body.text || '',
      attachments: body.attachments || [],
    };
    const result = body.interrupt
      ? await acp.interruptAndSendPrompt(sid, payload)
      : await acp.sendPrompt(sid, payload);
    return sendJson(res, 200, result);
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/btw$/)) && method === 'POST') {
    const sid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 65536);
    const ctx = acp.buildBtwContextFromSession(sid);
    const result = await acp.runBtwQuestion({
      targetKind: 'lan',
      targetId: sid,
      cwd: body.cwd || ctx.cwd,
      question: body.question || '',
      contextText: ctx.contextText,
      modelId: body.modelId || '',
      thoughtLevel: body.thoughtLevel || '',
    });
    return sendJson(res, 200, result);
  }

  if ((m = p.match(/^\/api\/btw\/([^/]+)\/cancel$/)) && method === 'POST') {
    const btwId = safeDecodeParam(m[1]);
    const result = await acp.cancelBtw(btwId);
    return sendJson(res, 200, result);
  }

  if (p === '/api/btw/thread' && method === 'GET') {
    const kind = urlObj.searchParams.get('kind') === 'desktop' ? 'desktop' : 'lan';
    const id = urlObj.searchParams.get('id') || '';
    const entries = id ? acp.getBtwThreadWithLive(kind, id) : [];
    return sendJson(res, 200, { ok: true, kind, id, entries });
  }

  if (p === '/api/btw/thread/merge' && method === 'POST') {
    const body = await readJsonBody(req, 16384);
    const kind = body.kind === 'desktop' ? 'desktop' : 'lan';
    const id = String(body.id || '');
    const entries = markBtwEntriesMerged(kind, id, body.btwIds || []);
    broadcastSse({ type: 'btw_thread_updated', targetKind: kind, targetId: id, entries });
    return sendJson(res, 200, { ok: true, entries });
  }

  if (p === '/api/btw/thread' && method === 'DELETE') {
    const kind = urlObj.searchParams.get('kind') === 'desktop' ? 'desktop' : 'lan';
    const id = urlObj.searchParams.get('id') || '';
    const btwId = urlObj.searchParams.get('btwId') || '';
    const entries = deleteBtwThreadEntry(kind, id, btwId);
    broadcastSse({ type: 'btw_thread_updated', targetKind: kind, targetId: id, entries });
    return sendJson(res, 200, { ok: true, entries });
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/cancel$/)) && method === 'POST') {
    const sid = safeDecodeParam(m[1]);
    const result = await acp.cancelSession(sid);
    return sendJson(res, 200, result);
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/mode$/)) && method === 'POST') {
    const sid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 8192);
    const result = await acp.setSessionMode(sid, body.modeId);
    return sendJson(res, 200, result);
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/auto-approve$/)) && method === 'POST') {
    const sid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 8192);
    const result = acp.setSessionAutoApprove(sid, body.enabled);
    return sendJson(res, 200, result);
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/annotations$/)) && method === 'POST') {
    const sid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 16384);
    const annotations = body.annotations || {};
    if (typeof annotations.title === 'string' && annotations.title.trim()) {
      acp.setSessionTitle(sid, annotations.title.trim());
    }
    const resUpd = await updateDesktopConversation(sid, annotations, { manual: true });
    return sendJson(res, 200, resUpd);
  }

  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/config$/)) && method === 'POST') {
    const sid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 8192);
    const result = await acp.setConfigOption(sid, body.configId, body.value);
    return sendJson(res, 200, result);
  }

  if (p === '/api/permissions/respond' && method === 'POST') {
    const body = await readJsonBody(req, 8192);
    const result = acp.respondPermission(body.reqKey, body.optionId);
    return sendJson(res, 200, result);
  }

  // --- Module B: Desktop Mirror + SQLite + FTS + Swarm + Handoff + Dispatch + Update ---
  if (p === '/api/desktop/conversations' && method === 'GET') {
    const rawLimit = Number(urlObj.searchParams.get('limit'));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 150;
    const includeArchived = urlObj.searchParams.get('archived') === '1';
    const searchQuery = urlObj.searchParams.get('q') || '';
    const data = await listDesktopConversations(limit, { includeArchived, searchQuery });
    // Sync live ACP session running/attention/completion state onto Desktop & CLI-originated Swarms
    for (const c of data.conversations || []) {
      const mem = acp.sessions.get(c.id) || (c.linkedLanSessionId ? acp.sessions.get(c.linkedLanSessionId) : null);
      if (mem) {
        const ser = acp.serializeSession(mem);
        c.pendingPermissionCount = Number(ser.pendingPermissionCount || 0);
        if (ser.lastFinishedAt && (!c.lastFinishedAt || Date.parse(ser.lastFinishedAt) > Date.parse(c.lastFinishedAt))) {
          c.lastFinishedAt = ser.lastFinishedAt;
          c.completedAt = ser.lastFinishedAt;
        }
        if (ser.lastActivityMs && ser.lastActivityMs > (c.lastActivityMs || 0)) {
          c.lastActivityMs = ser.lastActivityMs;
          c.lastActivityAt = ser.lastActivityAt;
          c.updatedAt = ser.updatedAt;
        }
        if (ser.status === 'running' || ser.status === 'awaiting_permission') {
          c.isActive = true;
          c.runState = 'RUN_STATE_RUNNING';
          c.attentionState = ser.status === 'awaiting_permission' ? 'awaiting_permission' : 'running';
        } else if (ser.hasPendingQuestion) {
          c.hasPendingQuestion = true;
          c.attentionState = 'awaiting_confirm';
        }
      }
    }
    return sendJson(res, 200, data);
  }

  if ((m = p.match(/^\/api\/desktop\/conversations\/([^/]+)$/)) && method === 'GET') {
    const cid = safeDecodeParam(m[1]);
    desktopWatcher.watch(cid);
    const conv = await getDesktopConversation(cid);
    let linkedSession = null;
    if (conv.linkedLanSessionId) {
      const memSess = acp.sessions.get(conv.linkedLanSessionId);
      if (memSess) {
        linkedSession = acp.serializeSession(memSess);
      } else if (urlObj.searchParams.get('includeLinked') === '1') {
        try {
          linkedSession = await acp.loadSession(conv.linkedLanSessionId, conv.workspacePath || '');
        } catch {}
      }
    }
    if (linkedSession) {
      conv.pendingPermissionCount = Number(linkedSession.pendingPermissionCount || 0);
      if (linkedSession.lastFinishedAt && (!conv.lastFinishedAt || Date.parse(linkedSession.lastFinishedAt) > Date.parse(conv.lastFinishedAt))) {
        conv.lastFinishedAt = linkedSession.lastFinishedAt;
        conv.completedAt = linkedSession.lastFinishedAt;
      }
      if (linkedSession.status === 'awaiting_permission') {
        conv.attentionState = 'awaiting_permission';
        conv.isActive = true;
      } else if (linkedSession.status === 'running') {
        conv.attentionState = 'running';
        conv.isActive = true;
      } else if (linkedSession.hasPendingQuestion && !conv.isActive) {
        conv.hasPendingQuestion = true;
        conv.attentionState = 'awaiting_confirm';
      }
    }
    return sendJson(res, 200, { conversation: conv, linkedSession });
  }

  if ((m = p.match(/^\/api\/desktop\/conversations\/([^/]+)\/annotations$/)) && method === 'POST') {
    const cid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 16384);
    const annotations = body.annotations || {};
    const resUpd = await updateDesktopConversation(cid, annotations, { manual: true });
    if (typeof annotations.title === 'string' && annotations.title.trim()) {
      const linkedId = getLinkedLanSession(cid);
      if (linkedId) acp.setSessionTitle(linkedId, annotations.title.trim());
    }
    return sendJson(res, 200, resUpd);
  }

  if ((m = p.match(/^\/api\/desktop\/conversations\/([^/]+)\/artifact$/)) && method === 'GET') {
    const cid = safeDecodeParam(m[1]);
    const rel = urlObj.searchParams.get('name') || '';
    const full = resolveDesktopArtifact(cid, rel);
    if (urlObj.searchParams.get('raw') === '1') {
      const ext = path.extname(full).toLowerCase();
      const extraHeaders = {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (ext === '.svg') extraHeaders['Content-Security-Policy'] = 'sandbox';
      else if (ext === '.html' || ext === '.htm') extraHeaders['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-downloads allow-popups';
      return serveStaticFile(req, res, full, extraHeaders);
    }
    return sendJson(res, 200, readFilePreview(full));
  }

  if ((m = p.match(/^\/api\/desktop\/conversations\/([^/]+)\/handoff$/)) && method === 'POST') {
    const cid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    const existingLanId = getLinkedLanSession(cid);
    const convInfo = await getDesktopConversation(cid);
    const preferredCwd = body.cwd
      || (convInfo.workspacePath && fs.existsSync(convInfo.workspacePath) ? convInfo.workspacePath : '')
      || getConfig().defaultCwd;

    let session = null;
    let reused = false;
    if (existingLanId) {
      try {
        session = await acp.loadSession(existingLanId, preferredCwd);
        reused = true;
      } catch {
        session = null;
      }
    }

    let promptToSend = String(body.followUp || '').trim();
    if (!session) {
      const built = await buildHandoffPrompt(cid, promptToSend);
      promptToSend = built.prompt;
      session = await acp.createSession({
        cwd: preferredCwd,
        title: convInfo.title || '',
        modelId: body.modelId || undefined,
        thoughtLevel: body.thoughtLevel || undefined,
      });
      setHandoffLink(cid, session.id);
    } else {
      if (body.modelId) {
        await acp.setConfigOption(session.id, 'model', body.modelId).catch(() => {});
      }
      if (body.thoughtLevel) {
        await acp.setConfigOption(session.id, 'thought_level', body.thoughtLevel).catch(() => {});
      }
    }

    let sendRes = null;
    if (body.autoSend !== false && (promptToSend || (body.attachments && body.attachments.length > 0))) {
      const payload = {
        text: promptToSend,
        attachments: body.attachments || [],
      };
      sendRes = body.interrupt
        ? await acp.interruptAndSendPrompt(session.id, payload)
        : await acp.sendPrompt(session.id, payload);
    }
    // Always re-serialize live session AFTER sendPrompt so returned items include the newly pushed userItem!
    const liveMem = acp.sessions.get(session.id);
    const freshSession = liveMem ? acp.serializeSession(liveMem) : session;
    return sendJson(res, 200, {
      ok: true,
      session: freshSession,
      desktopId: cid,
      reused,
      userItem: sendRes?.item || null,
    });
  }

  if ((m = p.match(/^\/api\/desktop\/conversations\/([^/]+)\/btw$/)) && method === 'POST') {
    const cid = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 65536);
    const linkedId = getLinkedLanSession(cid);
    const linkedMem = linkedId ? acp.sessions.get(linkedId) : null;
    const ctx = await buildBtwContextFromDesktop(cid, linkedMem);
    const result = await acp.runBtwQuestion({
      targetKind: 'desktop',
      targetId: cid,
      cwd: body.cwd || ctx.cwd,
      question: body.question || '',
      contextText: ctx.contextText,
      modelId: body.modelId || '',
      thoughtLevel: body.thoughtLevel || '',
    });
    return sendJson(res, 200, result);
  }

  if (p === '/api/new-session/route' && method === 'GET') {
    const cwd = urlObj.searchParams.get('cwd') || '';
    const projectId = urlObj.searchParams.get('projectId') || '';
    const preferredRoute = urlObj.searchParams.get('preferred') || getConfig().newSessionRoute || 'auto';
    const decision = await evaluateNewSessionRoute({ cwd, projectId, preferredRoute });
    return sendJson(res, 200, decision);
  }

  if (p === '/api/desktop/bridge/status' && method === 'GET') {
    const force = urlObj.searchParams.get('force') === '1';
    const status = await getDesktopBridgeStatus({ force, projectDir: PROJECT_DIR });
    lastKnownBridgeOnline = Boolean(status.online);
    return sendJson(res, 200, status);
  }

  if ((p === '/api/desktop/bridge/reconnect' || p === '/api/desktop/bridge/probe') && method === 'POST') {
    const prevOnline = lastKnownBridgeOnline;
    const status = await reconnectDesktopBridge({ projectDir: PROJECT_DIR });
    lastKnownBridgeOnline = Boolean(status.online);
    if (prevOnline !== lastKnownBridgeOnline || status.online) {
      broadcastSse({
        type: 'desktop_bridge_updated',
        online: Boolean(status.online),
        code: status.code,
        registeredAt: status.registeredAt,
      });
    }
    return sendJson(res, 200, status);
  }

  if (p === '/api/desktop/bridge/repair-hook' && method === 'POST') {
    const hookRes = repairDesktopHook(PROJECT_DIR);
    const status = await reconnectDesktopBridge({ projectDir: PROJECT_DIR });
    lastKnownBridgeOnline = Boolean(status.online);
    broadcastSse({
      type: 'desktop_bridge_updated',
      online: Boolean(status.online),
      code: status.code,
      hookInstalled: hookRes.hookInstalled,
      hookUpToDate: hookRes.hookUpToDate,
      registeredAt: status.registeredAt,
    });
    return sendJson(res, 200, {
      ok: true,
      hookInstalled: hookRes.hookInstalled,
      hookUpToDate: hookRes.hookUpToDate,
      hooksPath: hookRes.hooksPath,
      status,
    });
  }

  if (p === '/api/desktop/dispatch' && method === 'POST') {
    const body = await readJsonBody(req, 512 * 1024);
    const result = await dispatchToDesktop(body);
    if (result.ok && result.id) {
      desktopWatcher.watch(result.id);
      broadcastSse({ type: 'desktop_conversation_updated', conversationId: result.id });
    }
    return sendJson(res, result.ok ? 200 : 503, result);
  }

  // --- One-Click Sync LAN Session (or Linked Continuation) to Desktop Antigravity ---
  if ((m = p.match(/^\/api\/sessions\/([^/]+)\/sync-to-desktop$/)) && method === 'POST') {
    const sessionId = safeDecodeParam(m[1]);
    const body = await readJsonBody(req, 256 * 1024);
    const mode = body.mode === 'continue' ? 'continue' : 'archive';
    const followUp = String(body.followUp || '').trim();
    const archiveSource = Boolean(body.archiveSource);
    const dryRun = body.dryRun === true || body.copyOnly === true;
    const cwdHint = String(body.cwd || '').trim();

    if (!acp.sessions.has(sessionId)) {
      try {
        await acp.loadSession(sessionId, cwdHint || '');
      } catch {
        // Fallback if session is not reloadable from disk
      }
    }
    const extracted = acp.buildHandoffSummaryFromSession(sessionId, { maxMessages: 14, maxChars: 9000 });
    const cwd = cwdHint || extracted.cwd || getConfig().defaultCwd || '';
    const title = String(body.title || extracted.title || '内网同步会话').trim().slice(0, 80);
    const diffSnippet = cwd ? await getCompactGitDiffSnippet(cwd, 2400).catch(() => '') : '';

    if (!dryRun && !extracted.summary && !followUp && !diffSnippet) {
      return sendJson(res, 400, {
        ok: false,
        error: '当前会话暂无可同步的对话记录或工作区改动内容',
        title,
        cwd,
        messageCount: extracted.messageCount || 0,
      });
    }

    const parts = [
      `以下是从 Antigravity AW 内网版会话（ID: \`${sessionId}\`）同步到桌面端的完整上下文：`,
      title ? `- **原会话标题**：${title}` : '',
      cwd ? `- **工作目录**：\`${cwd}\`` : '',
      extracted.summary ? `\n## 近期讨论与执行记录\n\n${extracted.summary}` : '',
      diffSnippet ? `\n## 当前工作区改动摘要（Git Diff）\n\n\`\`\`diff\n${diffSnippet}\n\`\`\`` : '',
      mode === 'continue' && followUp
        ? `\n## 接下来的任务\n\n${followUp}`
        : '\n---\n请简要确认（1-2 句话）已完整接手以上会话上下文，不要改动任何文件，等待我的下一步指令。',
    ].filter(Boolean);
    const syncPrompt = parts.join('\n');

    if (dryRun) {
      return sendJson(res, 200, {
        ok: true,
        dryRun: true,
        sourceSessionId: sessionId,
        title,
        cwd,
        messageCount: extracted.messageCount || 0,
        syncPrompt,
      });
    }

    const forceNew = Boolean(body.forceNew);
    const curMsgCount = Number(extracted.messageCount || 0);

    // 1. Deduplicate concurrent double-clicks for the same sessionId
    if (!forceNew && syncDesktopInflight.has(sessionId)) {
      const inflightRes = await syncDesktopInflight.get(sessionId);
      return sendJson(res, inflightRes.ok ? 200 : 503, {
        ...inflightRes,
        deduplicated: Boolean(inflightRes.ok),
      });
    }

    // 2. Deduplicate repeated sync of an unchanged session that already synced to Desktop
    const existingDesktopId = getLinkedDesktopConv(sessionId);
    const recentSync = recentDesktopSyncMap.get(sessionId);
    if (
      !forceNew
      && existingDesktopId
      && recentSync
      && recentSync.desktopId === existingDesktopId
      && (Date.now() - recentSync.syncedAtMs < 30_000 || (curMsgCount > 0 && curMsgCount <= recentSync.messageCount && !followUp))
    ) {
      return sendJson(res, 200, {
        ...recentSync.payload,
        ok: true,
        online: true,
        deduplicated: true,
        id: existingDesktopId,
        linkedDesktopId: existingDesktopId,
        sourceSessionId: sessionId,
        syncPrompt,
      });
    }

    const runSyncPromise = (async () => {
      const routeDecision = await evaluateNewSessionRoute({ cwd, preferredRoute: 'desktop' }).catch(() => null);
      const model = String(body.model || extracted.modelId || 'pro').trim() || 'pro';
      const thoughtLevel = String(body.thoughtLevel || extracted.thoughtLevel || '').trim();

      const result = await dispatchToDesktop({
        title,
        model,
        thoughtLevel,
        prompt: syncPrompt,
        projectId: String(body.projectId || routeDecision?.matchedProjectId || '').trim(),
        cwd,
      });

      if (!result.ok) {
        return {
          ...result,
          syncPrompt,
          title,
          cwd,
          messageCount: curMsgCount,
        };
      }

      if (result.id) {
        setHandoffLink(result.id, sessionId);
        desktopWatcher.watch(result.id);
        broadcastSse({ type: 'desktop_conversation_updated', conversationId: result.id });
      }
      if (archiveSource) {
        upsertAnnotation(sessionId, { archived: true });
        broadcastSse({ type: 'sessions_changed' });
      }

      const finalPayload = {
        ...result,
        linkedDesktopId: result.id || '',
        sourceSessionId: sessionId,
        archivedSource: archiveSource,
        messageCount: curMsgCount,
        syncPrompt,
      };
      if (result.id) {
        recentDesktopSyncMap.set(sessionId, {
          desktopId: result.id,
          messageCount: curMsgCount,
          syncedAtMs: Date.now(),
          payload: finalPayload,
        });
        if (recentDesktopSyncMap.size > 100) {
          const oldest = recentDesktopSyncMap.keys().next().value;
          if (oldest) recentDesktopSyncMap.delete(oldest);
        }
      }
      return finalPayload;
    })().finally(() => {
      syncDesktopInflight.delete(sessionId);
    });

    syncDesktopInflight.set(sessionId, runSyncPromise);
    const syncOutcome = await runSyncPromise;
    return sendJson(res, syncOutcome.ok ? 200 : 503, syncOutcome);
  }

  // --- Workspace Git (Read-Only) & Fuzzy Search ---
  if (p === '/api/workspace/git-status' && method === 'GET') {
    const cwd = urlObj.searchParams.get('cwd') || getConfig().defaultCwd || '';
    const result = await getGitStatus(cwd);
    return sendJson(res, 200, result);
  }

  if (p === '/api/workspace/git-diff' && method === 'GET') {
    const cwd = urlObj.searchParams.get('cwd') || getConfig().defaultCwd || '';
    const file = urlObj.searchParams.get('file') || '';
    const result = await getGitDiff(cwd, file);
    return sendJson(res, 200, result);
  }

  if (p === '/api/workspace/fuzzy' && method === 'GET') {
    const cwd = urlObj.searchParams.get('cwd') || getConfig().defaultCwd || '';
    const q = urlObj.searchParams.get('q') || '';
    const rawLimit = Number(urlObj.searchParams.get('limit'));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 25;
    try {
      const result = await fuzzySearchWorkspaceFiles(cwd, q, { limit });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '工作区目录无效', files: [] });
    }
  }

  // --- Workspace FS & Uploads ---
  if (p === '/api/fs/list' && method === 'GET') {
    const dir = urlObj.searchParams.get('path') || getConfig().defaultCwd;
    const check = resolveAllowedLocalPath(dir, getExtraAllowedRoots());
    if (!check.ok) {
      return sendJson(res, check.statusCode || 403, { ok: false, error: check.error });
    }
    const showHidden = urlObj.searchParams.get('hidden') === '1';
    const dirsOnly = urlObj.searchParams.get('dirsOnly') === '1';
    const result = listDirectory(check.realPath, { showHidden, dirsOnly });
    return sendJson(res, 200, result, { 'Cache-Control': 'private, no-store' });
  }

  if (p === '/api/fs/read' && method === 'GET') {
    const target = urlObj.searchParams.get('path') || '';
    const check = resolveAllowedLocalPath(target, getExtraAllowedRoots());
    if (!check.ok) {
      return sendJson(res, check.statusCode || 403, { ok: false, error: check.error });
    }
    const result = readFilePreview(check.realPath);
    return sendJson(res, 200, result, { 'Cache-Control': 'private, no-store' });
  }

  if (p === '/api/fs/raw' && (method === 'GET' || method === 'HEAD')) {
    const target = urlObj.searchParams.get('path') || '';
    const check = resolveAllowedLocalPath(target, getExtraAllowedRoots());
    if (!check.ok) {
      return sendJson(res, check.statusCode || 403, { ok: false, error: check.error });
    }
    const ext = path.extname(check.realPath).toLowerCase();
    const extraHeaders = {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (ext === '.svg') extraHeaders['Content-Security-Policy'] = 'sandbox';
    else if (ext === '.html' || ext === '.htm') extraHeaders['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-downloads allow-popups';
    const thumb = urlObj.searchParams.get('thumb');
    if (thumb && await serveImageThumbnailIfRequested(req, res, check.realPath, thumb, { stat: check.stat, extraHeaders })) {
      return;
    }
    return serveStaticFile(req, res, check.realPath, extraHeaders);
  }

  // --- Network Context, Path-Preserving Local File Browse & Loopback Proxy ---
  if (p === '/api/network/context' && method === 'GET') {
    return sendJson(res, 200, buildNetworkContext(req, { port: PORT, service: 'antigravity-aw' }));
  }

  if (p === '/api/fs/meta' && method === 'GET') {
    const target = urlObj.searchParams.get('path') || '';
    const meta = inspectLocalFileMeta(target, getExtraAllowedRoots());
    return sendJson(res, meta.ok ? 200 : (meta.statusCode || 400), meta);
  }

  if (p.startsWith('/api/fs/browse/') && (method === 'GET' || method === 'HEAD')) {
    const subPath = p.slice('/api/fs/browse/'.length);
    const download = urlObj.searchParams.get('download') === '1';
    const thumb = urlObj.searchParams.get('thumb');
    return serveLocalBrowseFile(req, res, subPath, getExtraAllowedRoots(), { download, thumb });
  }

  if ((m = p.match(/^\/api\/local-proxy\/(\d+)(\/.*)?$/))) {
    const portStr = m[1];
    const restPath = m[2];
    if (!restPath) {
      res.writeHead(302, { Location: `${portStr}/${urlObj.search || ''}` });
      return res.end();
    }
    const bridgePort = getDesktopBridgePort();
    const blockedPorts = bridgePort ? [bridgePort] : [];
    return proxyLocalHttpService(req, res, portStr, restPath, urlObj.search, {
      selfPort: PORT,
      blockedPorts,
    });
  }

  if (p === '/api/upload' && method === 'POST') {
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    const att = saveUpload(body);
    return sendJson(res, 200, { ok: true, attachment: att });
  }

  if ((m = p.match(/^\/api\/uploads\/([^/]+)$/)) && (method === 'GET' || method === 'HEAD')) {
    const full = resolveUploadPath(safeDecodeParam(m[1]));
    const ext = path.extname(full).toLowerCase();
    const extraHeaders = {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (ext === '.html' || ext === '.htm' || ext === '.svg') {
      const baseName = path.basename(full);
      const asciiFallback = baseName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
      extraHeaders['Content-Security-Policy'] = 'sandbox';
      extraHeaders['Content-Disposition'] = `attachment; filename="${asciiFallback || 'upload'}"; filename*=UTF-8''${encodeURIComponent(baseName)}`;
    }
    const thumb = urlObj.searchParams.get('thumb');
    if (thumb && await serveImageThumbnailIfRequested(req, res, full, thumb, { extraHeaders })) {
      return;
    }
    return serveStaticFile(req, res, full, extraHeaders);
  }

  return sendJson(res, 404, { ok: false, error: `未知接口: ${method} ${p}` });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
      return;
    }

    let relPath = urlObj.pathname === '/' ? '/index.html' : urlObj.pathname;
    relPath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.resolve(PUBLIC_DIR, '.' + relPath);
    if (fullPath !== PUBLIC_DIR && !fullPath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      serveStaticFile(req, res, fullPath);
    } else {
      const ext = path.extname(relPath).toLowerCase();
      if (STATIC_ASSET_EXTS.has(ext)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      serveStaticFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
    }
  } catch (err) {
    if (!res.headersSent) {
      const rawStatus = Number(err?.status || err?.statusCode || 500);
      const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
      const extraHeaders = (status === 413 || err?.closeConnection) ? { Connection: 'close' } : {};
      sendJson(res, status, {
        ok: false,
        ...(err?.code ? { code: err.code } : {}),
        error: err?.message || '服务器内部错误',
      }, extraHeaders);
    } else {
      try { res.end(); } catch {}
    }
  }
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[antigravity-lan] 收到 ${signal}，正在优雅关闭...`);
  clearInterval(sseHeartbeatTimer);
  clearInterval(bridgeKeepaliveTimer);
  desktopWatcher.stop?.();
  for (const client of [...sseClients]) {
    removeSseClient(client);
  }
  try { acp.shutdown?.(); } catch {}
  try { server.closeIdleConnections?.(); } catch {}
  const forceTimer = setTimeout(() => {
    process.exit(0);
  }, 3000);
  forceTimer.unref?.();
  server.close(() => {
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

if (process.env.AGY_LAN_TEST_NO_LISTEN !== '1') {
  server.listen(PORT, HOST, () => {
    const addrs = getNetworkAddresses(PORT);
    console.log(`[antigravity-lan v${APP_VERSION}] 服务已启动 -> ${addrs.localhost}`);
    for (const l of addrs.lan) console.log(`[antigravity-lan] 局域网 Wi-Fi -> ${l.url}`);
    for (const t of addrs.tailscale) console.log(`[antigravity-lan] Tailscale    -> ${t.url}`);
    // Non-blocking background warm-up for live `agy models` & `agy usage --json` + initial bridge mtime snapshot
    try { lastBridgeFileMtimeMs = fs.statSync(BRIDGE_FILE).mtimeMs; } catch {}
    acp.warmupCatalogAndUsage().catch(() => {});
  });
}
