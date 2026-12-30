// local-link-bridge.mjs — Shared Network-Aware Local File & Loopback Preview Bridge (AW Workbench)
// Zero external dependencies. Provides:
// 1. GET /api/network/context         — Host LAN/Tailscale IPs & proxy/private-network detection
// 2. GET /api/fs/meta?path=...        — Safe local file/dir metadata + inline text preview + relative browse URL
// 3. GET /api/fs/browse/<path...>     — Path-preserving read-only static server (keeps HTML relative assets + HTTP Range 206)
// 4. ALL /api/local-proxy/:port/*     — Loopback-only (127.0.0.1) safe HTTP reverse proxy with NAS subpath compatibility

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_INLINE_TEXT_BYTES = 512 * 1024;
const MAX_PROXY_HTML_REWRITE_BYTES = 2 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 15000;

const THUMB_MIN_DIM = 160;
const THUMB_MAX_DIM = 1440;
const THUMB_CACHE_MAX_FILES = 400;
const THUMB_CACHE_EVICT_COUNT = 100;
const THUMB_SIPS_TIMEOUT_MS = 15000;
const DEFAULT_THUMB_CACHE_DIR = path.join(os.tmpdir(), 'aw-thumb-cache');
const THUMB_IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.heic', '.heif', '.tif', '.tiff',
]);
const inFlightThumbs = new Map();
const pruningThumbDirs = new Set();

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.epub': 'application/epub+zip',
  '.zip': 'application/zip',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif', '.ico', '.bmp', '.heic', '.heif', '.tif', '.tiff']);
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac']);
const HTML_EXTS = new Set(['.html', '.htm']);
const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte',
  '.py', '.swift', '.go', '.rs', '.java', '.kt', '.c', '.cc', '.cpp', '.h', '.hpp',
  '.rb', '.php', '.sh', '.zsh', '.bash', '.fish', '.ps1', '.sql',
  '.css', '.scss', '.less', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.xml',
  '.gd', '.rpy', '.glsl', '.wgsl', '.dockerfile', '.tf',
]);
const TEXT_EXTS = new Set([
  '.txt', '.log', '.csv', '.tsv', '.env', '.gitignore', '.gitattributes',
  '.editorconfig', '.plist', '.conf', '.cfg', '.srt', '.vtt',
]);

const IS_DARWIN = process.platform === 'darwin';

const SENSITIVE_BASENAMES = new Set([
  'auth-sessions.json',
  'bridge.token',
  'desktop-bridge.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

function normPathCase(p) {
  const s = String(p || '');
  return IS_DARWIN ? s.toLowerCase() : s;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function detectFileKind(filePath) {
  const name = path.basename(filePath);
  const ext = path.extname(name).toLowerCase();
  if (HTML_EXTS.has(ext)) return 'html';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (CODE_EXTS.has(ext) || name === 'Makefile' || name === 'Dockerfile') return 'code';
  if (TEXT_EXTS.has(ext) || name === 'LICENSE') return 'text';
  return 'binary';
}

function normalizeRawLocalPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (!s) return '';
  if (s.startsWith('file://')) {
    s = s.slice('file://'.length);
    if (s.startsWith('localhost/')) s = s.slice('localhost'.length);
  }
  // Strip optional #L10-L20 or ?query
  s = s.replace(/#.*$/, '').replace(/\?.*$/, '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // Keep raw string if partially encoded
  }
  if (s === '~') {
    s = os.homedir();
  } else if (s.startsWith('~/')) {
    s = path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function isPathWithin(target, root) {
  if (!target || !root) return false;
  const rel = path.relative(normPathCase(root), normPathCase(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function addPathVariants(set, p) {
  if (!p) return;
  const abs = path.resolve(String(p));
  set.add(abs);
  const real = safeRealpath(abs);
  if (real) set.add(real);
}

function isSensitiveFile(resolvedPath) {
  const target = path.resolve(String(resolvedPath || ''));
  const base = path.basename(target).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.endsWith('.pem')) return true;

  const homeVariants = new Set();
  addPathVariants(homeVariants, os.homedir());

  const sensitiveDirs = new Set();
  const sensitiveFiles = new Set();
  for (const h of homeVariants) {
    addPathVariants(sensitiveDirs, path.join(h, '.ssh'));
    addPathVariants(sensitiveDirs, path.join(h, '.gnupg'));
    addPathVariants(sensitiveFiles, path.join(h, '.aws', 'credentials'));
    addPathVariants(sensitiveFiles, path.join(h, '.npmrc'));
    addPathVariants(sensitiveFiles, path.join(h, '.netrc'));
    addPathVariants(sensitiveFiles, path.join(h, '.codex', 'auth.json'));
  }
  if (process.env.CODEX_HOME) {
    addPathVariants(sensitiveFiles, path.join(process.env.CODEX_HOME, 'auth.json'));
  }

  for (const dir of sensitiveDirs) {
    if (isPathWithin(target, dir)) return true;
  }
  const normTarget = normPathCase(target);
  for (const fp of sensitiveFiles) {
    if (normTarget === normPathCase(fp)) return true;
  }

  // Never expose AW's own config/auth files; only allow their uploads/ subdir if accessed
  const configDirs = new Set();
  for (const h of homeVariants) {
    addPathVariants(configDirs, path.join(h, '.config', 'antigravity-lan'));
    addPathVariants(configDirs, path.join(h, '.config', 'codex-lan'));
  }
  if (process.env.AGY_LAN_CONFIG_DIR) {
    addPathVariants(configDirs, process.env.AGY_LAN_CONFIG_DIR);
  }
  if (process.env.CODEX_LAN_CONFIG_DIR) {
    addPathVariants(configDirs, process.env.CODEX_LAN_CONFIG_DIR);
  }
  for (const cfgDir of configDirs) {
    if (isPathWithin(target, cfgDir)) {
      const uploadsDir = path.join(cfgDir, 'uploads');
      const realUploadsDir = safeRealpath(uploadsDir);
      if (!isPathWithin(target, uploadsDir) && !isPathWithin(target, realUploadsDir)) {
        return true;
      }
    }
  }
  return false;
}

function getAllowedRoots(extraRoots = []) {
  const home = os.homedir();
  const normalizedExtra = (Array.isArray(extraRoots) ? extraRoots : [])
    .map((r) => (typeof r === 'string' ? r : r?.path || ''))
    .filter(Boolean);
  const raw = [
    home,
    os.tmpdir(),
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    ...normalizedExtra,
  ].filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const r of raw) {
    const abs = path.resolve(String(r));
    let canonical = '';
    try {
      canonical = fs.realpathSync.native(abs);
    } catch {
      canonical = '';
    }
    const candidate = canonical || abs;
    const key = normPathCase(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(candidate);
    }
    if (canonical && normPathCase(abs) !== key) {
      const absKey = normPathCase(abs);
      if (!seen.has(absKey)) {
        seen.add(absKey);
        out.push(abs);
      }
    }
  }
  return out;
}

export function resolveAllowedLocalPath(rawPath, extraRoots = []) {
  const cleaned = normalizeRawLocalPath(rawPath);
  if (!cleaned) {
    return { ok: false, statusCode: 400, error: '缺少文件路径参数' };
  }
  if (cleaned.includes('\0')) {
    return { ok: false, statusCode: 400, error: '无效的文件路径' };
  }
  const resolved = path.resolve(cleaned);
  const allowedRoots = getAllowedRoots(extraRoots);

  let realPath = resolved;
  let exists = false;
  let stat = null;
  try {
    stat = fs.statSync(resolved);
    exists = true;
    realPath = fs.realpathSync.native(resolved);
  } catch {
    exists = false;
  }

  const inAllowed = exists
    ? allowedRoots.some((root) => isPathWithin(realPath, root))
    : allowedRoots.some((root) => isPathWithin(resolved, root));
  if (!inAllowed) {
    return { ok: false, statusCode: 403, error: '安全限制：仅允许访问用户目录、工作区或临时目录内的文件', resolved };
  }
  if (isSensitiveFile(realPath) || isSensitiveFile(resolved)) {
    return { ok: false, statusCode: 403, error: '安全限制：禁止通过浏览器读取敏感凭据或私钥文件', resolved };
  }
  if (!exists || !stat) {
    return { ok: false, statusCode: 404, error: `电脑本地未找到该路径：${resolved}`, resolved };
  }

  return {
    ok: true,
    statusCode: 200,
    resolved,
    realPath,
    exists: true,
    isDir: stat.isDirectory(),
    isFile: stat.isFile(),
    stat,
  };
}

export function encodeBrowseUrl(absPath, { download = false } = {}) {
  const normalized = path.resolve(absPath).replace(/\\/g, '/');
  const trimmed = normalized.startsWith('/') ? normalized.slice(1) : normalized;
  const encoded = trimmed
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `api/fs/browse/${encoded}${download ? '?download=1' : ''}`;
}

export function inspectLocalFileMeta(rawPath, extraRoots = []) {
  const check = resolveAllowedLocalPath(rawPath, extraRoots);
  if (!check.ok) return check;

  const name = path.basename(check.resolved) || check.resolved;
  if (check.isDir) {
    return {
      ok: true,
      exists: true,
      isDir: true,
      kind: 'dir',
      name,
      path: check.resolved,
      size: 0,
      mtime: check.stat.mtime.toISOString(),
    };
  }

  const kind = detectFileKind(check.resolved);
  const mimeType = getMimeType(check.resolved);
  const browseUrl = encodeBrowseUrl(check.resolved);
  const downloadUrl = encodeBrowseUrl(check.resolved, { download: true });

  const base = {
    ok: true,
    exists: true,
    isDir: false,
    kind,
    name,
    ext: path.extname(name).toLowerCase(),
    path: check.resolved,
    size: check.stat.size,
    mtime: check.stat.mtime.toISOString(),
    mimeType,
    browseUrl,
    rawUrl: browseUrl,
    downloadUrl,
  };

  // Inline preview text for markdown / code / text / html (source view) / small unknown text files
  if (kind === 'markdown' || kind === 'code' || kind === 'text' || kind === 'html' || kind === 'binary') {
    const readLen = Math.min(check.stat.size, MAX_INLINE_TEXT_BYTES);
    let buf = Buffer.alloc(0);
    if (readLen > 0) {
      const fd = fs.openSync(check.realPath, 'r');
      try {
        buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
    const sample = buf.subarray(0, Math.min(4096, readLen));
    const looksBinary = sample.includes(0);
    if (kind === 'binary' && looksBinary) {
      return base;
    }
    if (!looksBinary) {
      const content = buf.toString('utf8');
      if (kind === 'binary') base.kind = 'text';
      base.content = content;
      base.truncated = check.stat.size > MAX_INLINE_TEXT_BYTES;
      base.totalLines = content ? content.split(/\r?\n/).length : 0;
    }
  }

  return base;
}

export function parseThumbMaxDim(rawThumb) {
  if (rawThumb === undefined || rawThumb === null || rawThumb === false) return null;
  const s = String(rawThumb).trim();
  if (!s || !/^\d+$/.test(s)) return null;
  const parsed = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return Math.min(THUMB_MAX_DIM, Math.max(THUMB_MIN_DIM, parsed));
}

function buildThumbCacheFilename(absPath, stat, maxDim) {
  const hash = crypto
    .createHash('sha1')
    .update(`${absPath}:${stat.mtimeMs}:${stat.size}:${maxDim}`)
    .digest('hex');
  return `${hash}.jpg`;
}

export async function pruneThumbCacheIfNeeded(
  cacheDir = DEFAULT_THUMB_CACHE_DIR,
  { maxFiles = THUMB_CACHE_MAX_FILES, evictCount = THUMB_CACHE_EVICT_COUNT } = {},
) {
  if (pruningThumbDirs.has(cacheDir)) return 0;
  pruningThumbDirs.add(cacheDir);
  try {
    const names = await fs.promises.readdir(cacheDir);
    const candidates = names.filter((n) => n.endsWith('.jpg') && !n.includes('.tmp.'));
    if (candidates.length <= maxFiles) return 0;

    const entries = (await Promise.all(
      candidates.map(async (name) => {
        const fullPath = path.join(cacheDir, name);
        try {
          const st = await fs.promises.stat(fullPath);
          if (!st.isFile()) return null;
          return { fullPath, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      }),
    )).filter(Boolean);

    if (entries.length <= maxFiles) return 0;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const targetKeep = Math.max(0, maxFiles - evictCount);
    const toRemoveCount = Math.min(entries.length, Math.max(evictCount, entries.length - targetKeep));
    const toRemove = entries.slice(0, toRemoveCount);
    await Promise.all(toRemove.map((item) => fs.promises.unlink(item.fullPath).catch(() => {})));
    return toRemove.length;
  } catch {
    return 0;
  } finally {
    pruningThumbDirs.delete(cacheDir);
  }
}

async function ensureThumbnailFile(
  absPath,
  stat,
  maxDim,
  {
    cacheDir = DEFAULT_THUMB_CACHE_DIR,
    platform = process.platform,
    execFileFn = execFileAsync,
    maxFiles = THUMB_CACHE_MAX_FILES,
    evictCount = THUMB_CACHE_EVICT_COUNT,
  } = {},
) {
  if (platform !== 'darwin') {
    return { ok: false, reason: 'unsupported-platform' };
  }

  await fs.promises.mkdir(cacheDir, { recursive: true });
  const cacheName = buildThumbCacheFilename(absPath, stat, maxDim);
  const cacheFile = path.join(cacheDir, cacheName);

  try {
    const cachedStat = await fs.promises.stat(cacheFile);
    if (cachedStat.isFile() && cachedStat.size > 0 && cachedStat.size < stat.size) {
      return { ok: true, cacheFile, size: cachedStat.size, cacheStatus: 'hit' };
    }
  } catch {
    // Cache miss
  }

  let pending = inFlightThumbs.get(cacheFile);
  let isLeader = false;
  if (!pending) {
    isLeader = true;
    pending = (async () => {
      const tmpFile = `${cacheFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.jpg`;
      try {
        await execFileFn(
          'sips',
          ['-Z', String(maxDim), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', absPath, '--out', tmpFile],
          { timeout: THUMB_SIPS_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
        );
        const outStat = await fs.promises.stat(tmpFile);
        if (!outStat.isFile() || outStat.size <= 0 || outStat.size >= stat.size) {
          await fs.promises.unlink(tmpFile).catch(() => {});
          return { ok: false, reason: 'not-smaller' };
        }
        await fs.promises.rename(tmpFile, cacheFile);
        pruneThumbCacheIfNeeded(cacheDir, { maxFiles, evictCount }).catch(() => {});
        return { ok: true, cacheFile, size: outStat.size };
      } catch {
        await fs.promises.unlink(tmpFile).catch(() => {});
        return { ok: false, reason: 'sips-failed' };
      }
    })();
    inFlightThumbs.set(cacheFile, pending);
    pending.finally(() => {
      if (inFlightThumbs.get(cacheFile) === pending) {
        inFlightThumbs.delete(cacheFile);
      }
    });
  }

  const result = await pending;
  if (!result.ok) return result;
  return { ...result, cacheStatus: isLeader ? 'miss' : 'hit' };
}

export async function serveImageThumbnailIfRequested(req, res, absPath, rawThumb, options = {}) {
  try {
    const maxDim = parseThumbMaxDim(rawThumb);
    if (!maxDim) return false;

    const resolvedPath = path.resolve(String(absPath || ''));
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!THUMB_IMAGE_EXTS.has(ext)) return false;

    let fileStat = options.stat || null;
    if (!fileStat) {
      try {
        fileStat = await fs.promises.stat(resolvedPath);
      } catch {
        return false;
      }
    }
    if (!fileStat.isFile() || fileStat.size <= 0) return false;

    const thumb = await ensureThumbnailFile(resolvedPath, fileStat, maxDim, options);
    if (!thumb.ok) return false;

    const baseHeaders = {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(options.extraHeaders || {}),
      'Content-Type': 'image/jpeg',
      'X-Thumb-Cache': thumb.cacheStatus,
      'X-Thumb-Max-Dim': String(maxDim),
    };

    if (req.method === 'HEAD') {
      if (res.headersSent || res.writableEnded || res.destroyed) return true;
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': thumb.size,
      });
      res.end();
      return true;
    }

    let buf;
    try {
      buf = await fs.promises.readFile(thumb.cacheFile);
    } catch {
      return false;
    }
    if (!buf || buf.length === 0 || buf.length >= fileStat.size) {
      return false;
    }
    if (res.headersSent || res.writableEnded || res.destroyed) return true;
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': buf.length,
    });
    res.end(buf);
    return true;
  } catch {
    return false;
  }
}

function serveOriginalBrowseFile(req, res, filePath, stat, { download = false } = {}) {
  const mimeType = getMimeType(filePath);
  const fileName = path.basename(filePath);
  const ext = path.extname(fileName).toLowerCase();
  const totalSize = stat.size;

  const commonHeaders = {
    'Content-Type': mimeType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  // Isolate untrusted local HTML/SVG from AW same-origin cookies and /api/*
  if (ext === '.svg') {
    commonHeaders['Content-Security-Policy'] = 'sandbox';
  } else if (ext === '.html' || ext === '.htm') {
    commonHeaders['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-downloads allow-popups';
  }

  if (download) {
    const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    commonHeaders['Content-Disposition'] = `attachment; filename="${asciiFallback || 'download'}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader && /^bytes=/i.test(String(rangeHeader).trim())) {
    const rangeStr = String(rangeHeader).trim();
    if (totalSize === 0 || !/^bytes=\d*-\d*$/i.test(rangeStr)) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }
    const [rawStart, rawEnd] = rangeStr.slice(6).split('-');
    if (!rawStart && !rawEnd) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }
    let start = rawStart ? Number.parseInt(rawStart, 10) : 0;
    let end = rawEnd ? Number.parseInt(rawEnd, 10) : totalSize - 1;
    if (!rawStart && rawEnd) {
      const suffix = Number.parseInt(rawEnd, 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }
    end = Math.min(end, totalSize - 1);
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...commonHeaders,
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': chunkSize,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath, { start, end });
    res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
    stream.on('error', () => { if (!res.writableEnded) res.end(); });
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...commonHeaders,
    'Content-Length': totalSize,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
  stream.on('error', () => { if (!res.writableEnded) res.end(); });
  stream.pipe(res);
}

export function serveLocalBrowseFile(req, res, encodedSubPath, extraRoots = [], { download = false, thumb = null, thumbOptions = undefined } = {}) {
  const segs = String(encodedSubPath || '')
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  if (segs.length === 0) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Missing file path');
    return;
  }

  const candidate = segs[0] === '~'
    ? path.join(os.homedir(), ...segs.slice(1))
    : '/' + segs.join('/');
  const check = resolveAllowedLocalPath(candidate, extraRoots);
  if (!check.ok) {
    res.writeHead(check.statusCode || 403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(check.error || 'Access denied');
    return;
  }

  let filePath = check.realPath;
  let stat = check.stat;
  if (check.isDir) {
    const idxCandidate = path.join(filePath, 'index.html');
    const idxCheck = resolveAllowedLocalPath(idxCandidate, extraRoots);
    if (idxCheck.ok && idxCheck.isFile) {
      filePath = idxCheck.realPath;
      stat = idxCheck.stat;
    } else if (!idxCheck.ok && idxCheck.statusCode === 403) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(idxCheck.error || 'Access denied');
      return;
    } else {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('目标路径是一个目录');
      return;
    }
  }

  const maxDim = !download ? parseThumbMaxDim(thumb) : null;
  const ext = path.extname(path.basename(filePath)).toLowerCase();
  if (maxDim && THUMB_IMAGE_EXTS.has(ext)) {
    return serveImageThumbnailIfRequested(req, res, filePath, maxDim, {
      stat,
      ...(thumbOptions || {}),
    }).then((served) => {
      if (served || res.headersSent || res.writableEnded || res.destroyed) return;
      serveOriginalBrowseFile(req, res, filePath, stat, { download });
    }).catch(() => {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      serveOriginalBrowseFile(req, res, filePath, stat, { download });
    });
  }

  serveOriginalBrowseFile(req, res, filePath, stat, { download });
}

// --- Network Context Detection ---

export function isPrivateOrLoopbackHost(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split(':')[0];
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || h.endsWith('.lan')) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(h)) return true;
  // Tailscale / CGNAT 100.64.0.0/10
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(h)) return true;
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  return false;
}

export function isLoopbackHost(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split(':')[0];
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function collectHostNetworkIps() {
  const lanIps = [];
  const tailscaleIps = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (/^169\.254\./.test(addr.address)) continue;
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr.address) || /utun/i.test(name)) {
        if (!tailscaleIps.includes(addr.address)) tailscaleIps.push(addr.address);
      } else {
        if (!lanIps.includes(addr.address)) lanIps.push(addr.address);
      }
    }
  }
  return { lanIps, tailscaleIps };
}

function extractClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').trim();
  const realIp = String(req.headers['x-real-ip'] || '').trim();
  const firstForwarded = xff ? xff.split(',')[0].trim() : '';
  const raw = firstForwarded || realIp || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '');
}

export function buildNetworkContext(req, { port = 8787, service = 'aw' } = {}) {
  const { lanIps, tailscaleIps } = collectHostNetworkIps();
  const rawHost = String(req.headers.host || '').trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const hasForwardedHeaders = Boolean(
    req.headers['x-forwarded-host']
    || req.headers['x-forwarded-for']
    || req.headers['x-real-ip']
    || req.headers['via'],
  );

  const effectiveHost = forwardedHost || rawHost;
  const effectiveHostname = effectiveHost.replace(/^\[|\]$/g, '').split(':')[0].toLowerCase();
  const clientIp = extractClientIp(req);
  const directRemoteIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');

  const hostMatchesSelf = isLoopbackHost(effectiveHostname)
    || lanIps.includes(effectiveHostname)
    || tailscaleIps.includes(effectiveHostname);
  const viaProxy = hasForwardedHeaders || !hostMatchesSelf;

  const hostIsPrivate = isPrivateOrLoopbackHost(effectiveHostname);
  const clientIsPrivate = isPrivateOrLoopbackHost(clientIp);
  const isLocalhost = isLoopbackHost(effectiveHostname) && isLoopbackHost(directRemoteIp) && !hasForwardedHeaders;

  let suggestedMode = 'wan-relay';
  if (isLocalhost) {
    suggestedMode = 'local';
  } else if (!viaProxy && hostIsPrivate) {
    suggestedMode = 'lan';
  } else if (viaProxy && (hostIsPrivate || clientIsPrivate)) {
    suggestedMode = 'nas-lan';
  } else {
    suggestedMode = 'wan-relay';
  }

  return {
    ok: true,
    service,
    hostPort: Number(port),
    hostName: os.hostname(),
    lanIps,
    tailscaleIps,
    primaryLanIp: lanIps[0] || '',
    effectiveHost,
    forwardedProto: forwardedProto || 'http',
    viaProxy,
    isLocalhost,
    hostIsPrivate,
    clientIp,
    clientIsPrivate,
    suggestedMode,
  };
}

// --- Loopback-only Safe HTTP Reverse Proxy (/api/local-proxy/:port/*) ---

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
]);

function computeRelativeRootPrefix(subPath) {
  const clean = String(subPath || '/').split('?')[0];
  const withoutLeading = clean.startsWith('/') ? clean.slice(1) : clean;
  if (!withoutLeading) return './';
  const parts = withoutLeading.split('/');
  // Last segment is file or empty (if trailing slash)
  const depth = Math.max(0, parts.length - 1);
  return depth === 0 ? './' : '../'.repeat(depth);
}

function rewriteHtmlRootRelativeUrls(html, relPrefix) {
  if (!html || !relPrefix) return html;
  // Rewrite src="/foo", href="/foo", action="/foo" (excluding protocol-relative "//...")
  return html.replace(
    /(\b(?:src|href|action|poster)\s*=\s*)(["'])\/(?!\/)/gi,
    `$1$2${relPrefix}`,
  );
}

function sendProxyErrorHtml(res, statusCode, title, detail) {
  const safeTitle = String(title || '本地服务暂不可达').replace(/</g, '&lt;');
  const safeDetail = String(detail || '').replace(/</g, '&lt;');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>
  body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:#0f1218; color:#e6ecf5; font-family:-apple-system,BlinkMacSystemFont,sans-serif; }
  .card { max-width:460px; width:100%; padding:24px; border-radius:16px; background:#171c26; border:1px solid rgba(255,255,255,0.1); box-shadow:0 16px 40px rgba(0,0,0,0.45); }
  h1 { margin:0 0 10px; font-size:18px; }
  p { margin:0 0 14px; font-size:14px; line-height:1.6; color:#9aa6bc; word-break:break-word; }
  .actions { display:flex; gap:10px; flex-wrap:wrap; }
  button { padding:9px 14px; border-radius:10px; border:1px solid rgba(255,255,255,0.14); background:#2563eb; color:#fff; font-size:14px; cursor:pointer; }
  button.sec { background:transparent; color:#cbd5e1; }
</style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    <p>${safeDetail}</p>
    <div class="actions">
      <button onclick="location.reload()">重新尝试</button>
      <button class="sec" onclick="window.close()">关闭页面</button>
    </div>
  </div>
</body>
</html>`;
  res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

export function proxyLocalHttpService(req, res, portStr, restPath, searchStr, { selfPort = 0, blockedPorts = [] } = {}) {
  const port = Number.parseInt(String(portStr || ''), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return sendProxyErrorHtml(res, 400, '无效的本地端口号', `端口号 ${portStr} 不在有效范围（1-65535）内。`);
  }
  if (selfPort && port === Number(selfPort)) {
    return sendProxyErrorHtml(res, 400, '禁止回环代理当前工作台端口', `端口 ${port} 是当前工作台自身端口，请直接访问主页面。`);
  }
  const blockedSet = new Set(
    (Array.isArray(blockedPorts) ? blockedPorts : [...(blockedPorts || [])])
      .map((p) => Number(p))
      .filter((p) => Number.isInteger(p) && p > 0),
  );
  if (blockedSet.has(port)) {
    return sendProxyErrorHtml(res, 403, '禁止代理受保护的本机控制端口', `端口 ${port} 属于受保护的本机控制平面端口，已拒绝代理访问。`);
  }

  const targetPath = (restPath && restPath.startsWith('/') ? restPath : `/${restPath || ''}`) + (searchStr || '');
  const relRootPrefix = computeRelativeRootPrefix(restPath || '/');

  const outHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk)) continue;
    // Strip AW auth cookie so local dev servers do not receive AW session cookie
    if (lk === 'cookie') continue;
    // Request uncompressed HTML when GET so root-relative URLs can be rewritten cleanly
    if (lk === 'accept-encoding' && req.method === 'GET') continue;
    outHeaders[k] = v;
  }
  outHeaders.host = `127.0.0.1:${port}`;
  outHeaders['accept-encoding'] = 'identity';

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port,
      method: req.method || 'GET',
      path: targetPath,
      headers: outHeaders,
      timeout: PROXY_TIMEOUT_MS,
    },
    (proxyRes) => {
      const status = proxyRes.statusCode || 200;
      const respHeaders = {};
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        const lk = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk)) continue;
        if (lk === 'x-frame-options') continue;
        if (lk === 'location' && typeof v === 'string') {
          if (v.startsWith('/') && !v.startsWith('//')) {
            respHeaders[k] = `${relRootPrefix}${v.slice(1)}`;
            continue;
          }
          // Rewrite redirects pointing back to http://127.0.0.1:<port>/... or localhost:<port>/...
          try {
            const locUrl = new URL(v);
            if (isLoopbackHost(locUrl.hostname) && Number(locUrl.port || (locUrl.protocol === 'https:' ? 443 : 80)) === port) {
              const p = locUrl.pathname.startsWith('/') ? locUrl.pathname.slice(1) : locUrl.pathname;
              respHeaders[k] = `${relRootPrefix}${p}${locUrl.search}${locUrl.hash}`;
              continue;
            }
          } catch {
            // keep original
          }
        }
        respHeaders[k] = v;
      }

      const contentType = String(proxyRes.headers['content-type'] || '').toLowerCase();
      const contentEnc = String(proxyRes.headers['content-encoding'] || '').trim().toLowerCase();
      const isIdentityEnc = !contentEnc || contentEnc === 'identity';
      const isHtml = contentType.includes('text/html');
      const contentLen = Number(proxyRes.headers['content-length'] || 0);

      if (isHtml && isIdentityEnc && (!contentLen || contentLen <= MAX_PROXY_HTML_REWRITE_BYTES)) {
        const chunks = [];
        let total = 0;
        let bypassed = false;
        const onData = (chunk) => {
          if (bypassed) return;
          total += chunk.length;
          if (total > MAX_PROXY_HTML_REWRITE_BYTES) {
            bypassed = true;
            proxyRes.off('data', onData);
            proxyRes.off('end', onEnd);
            if (!res.headersSent) {
              res.writeHead(status, respHeaders);
            }
            for (const prev of chunks) {
              if (!res.writableEnded) res.write(prev);
            }
            chunks.length = 0;
            if (!res.writableEnded) res.write(chunk);
            proxyRes.pipe(res);
            return;
          }
          chunks.push(chunk);
        };
        const onEnd = () => {
          if (bypassed) return;
          const rawHtml = Buffer.concat(chunks).toString('utf8');
          const rewritten = rewriteHtmlRootRelativeUrls(rawHtml, relRootPrefix);
          const buf = Buffer.from(rewritten, 'utf8');
          delete respHeaders['content-encoding'];
          delete respHeaders['content-length'];
          respHeaders['content-length'] = String(buf.length);
          if (!res.headersSent) {
            res.writeHead(status, respHeaders);
          }
          if (!res.writableEnded) res.end(buf);
        };
        proxyRes.on('data', onData);
        proxyRes.on('end', onEnd);
        proxyRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }

      proxyRes.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      res.writeHead(status, respHeaders);
      proxyRes.pipe(res);
    },
  );

  req.on('close', () => {
    if (!res.writableEnded) proxyReq.destroy();
  });

  proxyReq.on('timeout', () => {
    proxyReq.destroy(new Error('连接本机服务超时（15 秒）'));
  });

  proxyReq.on('error', (err) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    const detail = err?.code === 'ECONNREFUSED'
      ? `宿主机 127.0.0.1:${port} 当前没有监听中的服务（可能已停止或换了端口）。`
      : `无法代理连接到宿主机 127.0.0.1:${port}：${err?.message || err}`;
    sendProxyErrorHtml(res, 502, `本机端口 ${port} 暂不可访问`, detail);
  });

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.pipe(proxyReq);
  } else {
    proxyReq.end();
  }
}
