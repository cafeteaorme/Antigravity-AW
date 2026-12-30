import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { UPLOADS_DIR } from './config.mjs';

const execFileAsync = promisify(execFile);

const FUZZY_SKIP_NAMES = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.DS_Store']);
const FUZZY_CACHE_TTL_MS = 5000;
const FUZZY_CACHE_MAX_CWDS = 16;
const fuzzyFileListCache = new Map();

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const TEXT_EXTS = new Set([
  '.md', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.env', '.csv',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.swift', '.go', '.rs', '.java',
  '.kt', '.c', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php', '.sh', '.zsh', '.bash',
  '.html', '.htm', '.css', '.scss', '.less', '.xml', '.sql', '.graphql', '.vue', '.svelte',
  '.dockerfile', '.gitignore', '.plist', '.log',
]);

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function detectPreviewKind(name) {
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === '.md') return 'markdown';
  if (TEXT_EXTS.has(ext) || name === 'Makefile' || name === 'Dockerfile' || name === 'LICENSE') return 'text';
  return 'binary';
}

export function listDirectory(targetPath, { showHidden = false, dirsOnly = false } = {}) {
  const resolved = path.resolve(targetPath || os.homedir());
  if (!fs.existsSync(resolved)) {
    throw new Error(`路径不存在: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error(`不是目录: ${resolved}`);
  }

  let rawEntries = [];
  try {
    rawEntries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取目录: ${err.message}`);
  }

  const entries = [];
  for (const ent of rawEntries) {
    if (!showHidden && ent.name.startsWith('.')) continue;
    const full = path.join(resolved, ent.name);
    let isDir = ent.isDirectory();
    let size = 0;
    let mtime = '';
    try {
      const est = fs.statSync(full);
      isDir = est.isDirectory();
      size = est.size;
      mtime = est.mtime.toISOString();
    } catch {
      continue;
    }
    if (dirsOnly && !isDir) continue;
    entries.push({
      name: ent.name,
      path: full,
      isDir,
      size,
      mtime,
      ext: isDir ? '' : path.extname(ent.name).toLowerCase(),
      previewKind: isDir ? 'dir' : detectPreviewKind(ent.name),
    });
  }

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
  });

  const parts = resolved.split(path.sep).filter(Boolean);
  const breadcrumbs = [{ name: '/', path: '/' }];
  let acc = '';
  for (const part of parts) {
    acc += path.sep + part;
    breadcrumbs.push({ name: part, path: acc });
  }

  const parent = resolved === '/' ? null : path.dirname(resolved);
  return {
    path: resolved,
    parent,
    breadcrumbs,
    entries: entries.slice(0, 400),
    truncated: entries.length > 400,
  };
}

export function readFilePreview(targetPath) {
  const resolved = path.resolve(targetPath || '');
  if (!fs.existsSync(resolved)) {
    throw new Error('文件不存在');
  }
  const st = fs.statSync(resolved);
  if (!st.isFile()) {
    throw new Error('目标不是文件');
  }

  const name = path.basename(resolved);
  const kind = detectPreviewKind(name);
  if (kind === 'image') {
    return {
      kind: 'image',
      name,
      path: resolved,
      size: st.size,
      mimeType: getMimeType(resolved),
      rawUrl: `api/fs/raw?path=${encodeURIComponent(resolved)}`,
    };
  }

  const maxBytes = 512 * 1024;
  const readLen = Math.min(st.size, maxBytes);
  let buf = Buffer.alloc(0);
  if (readLen > 0) {
    const fd = fs.openSync(resolved, 'r');
    const rawBuf = Buffer.alloc(readLen);
    try {
      const bytesRead = fs.readSync(fd, rawBuf, 0, readLen, 0);
      buf = rawBuf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  }

  // Heuristic binary check (NUL byte in first 4KB)
  const sample = buf.subarray(0, Math.min(4096, buf.length));
  const looksBinary = sample.includes(0);
  if (looksBinary && kind === 'binary') {
    return {
      kind: 'binary',
      name,
      path: resolved,
      size: st.size,
      mimeType: getMimeType(resolved),
    };
  }

  return {
    kind: kind === 'markdown' ? 'markdown' : 'text',
    name,
    path: resolved,
    size: st.size,
    truncated: st.size > maxBytes,
    content: buf.toString('utf8'),
  };
}

export function saveUpload({ name = 'upload.bin', mimeType = 'application/octet-stream', base64 = '' }) {
  if (!base64) throw new Error('上传内容为空');
  const cleanB64 = String(base64).replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.length === 0) throw new Error('上传内容为空');
  if (buf.length > 15 * 1024 * 1024) {
    throw new Error('单个附件不能超过 15 MB');
  }

  fs.mkdirSync(UPLOADS_DIR, { recursive: true, mode: 0o700 });
  const safeBase = path.basename(String(name)).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_') || 'file';
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const storedName = `${id}_${safeBase}`;
  const savedPath = path.join(UPLOADS_DIR, storedName);
  fs.writeFileSync(savedPath, buf, { mode: 0o600 });

  const isImage = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(mimeType) || IMAGE_EXTS.has(path.extname(safeBase).toLowerCase());
  let textPreview = '';
  if (!isImage && buf.length <= 256 * 1024 && !buf.subarray(0, Math.min(2048, buf.length)).includes(0)) {
    textPreview = buf.toString('utf8').slice(0, 8000);
  }

  return {
    id,
    storedName,
    kind: isImage ? 'image' : 'file',
    name: safeBase,
    mimeType: isImage ? (mimeType || getMimeType(safeBase)) : (mimeType || 'application/octet-stream'),
    size: buf.length,
    savedPath,
    previewUrl: `api/uploads/${encodeURIComponent(storedName)}`,
    textPreview,
  };
}

export function resolveUploadPath(storedName) {
  const cleanName = path.basename(String(storedName || '').trim());
  if (!cleanName || cleanName === '.' || cleanName === '..') {
    throw new Error('无效的附件名称');
  }
  const base = path.resolve(UPLOADS_DIR);
  const full = path.resolve(base, cleanName);
  if (!full.startsWith(base + path.sep) || !fs.existsSync(full)) {
    throw new Error('附件不存在');
  }
  const realBase = fs.realpathSync(base);
  const realFull = fs.realpathSync(full);
  if (!realFull.startsWith(realBase + path.sep)) {
    throw new Error('附件路径越界');
  }
  return realFull;
}

export function extractUploadStoredName(att) {
  if (!att || typeof att !== 'object') return '';
  if (typeof att.storedName === 'string' && att.storedName.trim()) {
    return path.basename(att.storedName.trim());
  }
  const previewUrl = typeof att.previewUrl === 'string' ? att.previewUrl.trim() : '';
  const m = previewUrl.match(/(?:^|\/)api\/uploads\/([^/?#]+)/i);
  if (m && m[1]) {
    try {
      return path.basename(decodeURIComponent(m[1]));
    } catch {
      return path.basename(m[1]);
    }
  }
  const savedPath = typeof att.savedPath === 'string' ? att.savedPath.trim() : '';
  if (savedPath) {
    const base = path.resolve(UPLOADS_DIR);
    const resolved = path.resolve(savedPath);
    if (resolved.startsWith(base + path.sep)) {
      return path.basename(resolved);
    }
  }
  return '';
}

export function resolveAttachmentUploadPath(att) {
  const storedName = extractUploadStoredName(att);
  if (!storedName) return '';
  try {
    return resolveUploadPath(storedName);
  } catch {
    return '';
  }
}

function hasSkippedSegment(relPath) {
  const parts = String(relPath || '').split('/');
  for (const seg of parts) {
    if (FUZZY_SKIP_NAMES.has(seg)) return true;
  }
  return false;
}

async function listWorkspaceFilesFast(resolvedCwd) {
  const now = Date.now();
  const cached = fuzzyFileListCache.get(resolvedCwd);
  if (cached && now - cached.ts < FUZZY_CACHE_TTL_MS) {
    return cached.relPaths;
  }

  let relPaths = null;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        cwd: resolvedCwd,
        timeout: 6000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
    );
    const seen = new Set();
    const list = [];
    for (const raw of String(stdout || '').split('\0')) {
      if (!raw) continue;
      const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!rel || seen.has(rel) || hasSkippedSegment(rel)) continue;
      seen.add(rel);
      list.push(rel);
      if (list.length >= 10000) break;
    }
    relPaths = list;
  } catch {
    relPaths = null;
  }

  if (relPaths === null) {
    // Bounded BFS walk fallback (depth <= 5, max 2500 entries)
    const maxDepth = 5;
    const maxEntries = 2500;
    const list = [];
    const queue = [{ dir: resolvedCwd, prefix: '', depth: 0 }];
    let visited = 0;

    while (queue.length > 0 && list.length < maxEntries && visited < maxEntries * 2) {
      const { dir, prefix, depth } = queue.shift();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (list.length >= maxEntries) break;
        if (FUZZY_SKIP_NAMES.has(ent.name)) continue;
        visited += 1;
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isFile()) {
          list.push(rel);
        } else if (ent.isDirectory() && depth < maxDepth) {
          queue.push({ dir: path.join(dir, ent.name), prefix: rel, depth: depth + 1 });
        }
      }
    }
    relPaths = list;
  }

  if (fuzzyFileListCache.size >= FUZZY_CACHE_MAX_CWDS) {
    const oldestKey = fuzzyFileListCache.keys().next().value;
    if (oldestKey !== undefined) fuzzyFileListCache.delete(oldestKey);
  }
  fuzzyFileListCache.set(resolvedCwd, { ts: now, relPaths });
  return relPaths;
}

function subsequenceScore(haystack, needle) {
  let hi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ni = 0; ni < needle.length; ni += 1) {
    const ch = needle[ni];
    const idx = haystack.indexOf(ch, hi);
    if (idx === -1) return -1;
    if (idx === hi && ni > 0) {
      consecutive += 1;
      score += 6 + Math.min(consecutive * 2, 10);
    } else {
      consecutive = 0;
      score += 1;
    }
    if (idx === 0) {
      score += 8;
    } else {
      const prev = haystack[idx - 1];
      if (prev === '/' || prev === '.' || prev === '-' || prev === '_') {
        score += 5;
      }
    }
    hi = idx + 1;
  }
  return score - Math.min(40, Math.floor((haystack.length - needle.length) / 3));
}

function scoreFuzzyPath(relPath, queryLower) {
  const relLower = relPath.toLowerCase();
  const slashIdx = relLower.lastIndexOf('/');
  const nameLower = slashIdx >= 0 ? relLower.slice(slashIdx + 1) : relLower;

  if (nameLower === queryLower) return 1000;
  if (nameLower.startsWith(queryLower)) return 820 - Math.min(120, nameLower.length - queryLower.length);
  const nameContains = nameLower.indexOf(queryLower);
  if (nameContains >= 0) return 680 - Math.min(80, nameContains * 2) - Math.min(80, nameLower.length);
  const relContains = relLower.indexOf(queryLower);
  if (relContains >= 0) return 520 - Math.min(100, relContains) - Math.min(80, relLower.length);

  const nameSub = subsequenceScore(nameLower, queryLower);
  if (nameSub >= 0) return 320 + nameSub;

  const relSub = subsequenceScore(relLower, queryLower);
  if (relSub >= 0) return 120 + relSub;

  return -1;
}

export async function fuzzySearchWorkspaceFiles(cwd, query = '', { limit = 25 } = {}) {
  const rawCwd = String(cwd || '').trim();
  if (!rawCwd) {
    throw new Error('缺少工作区路径 cwd');
  }
  const resolved = path.resolve(rawCwd);
  if (!fs.existsSync(resolved)) {
    throw new Error(`路径不存在: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error(`不是目录: ${resolved}`);
  }

  const maxResults = Math.max(1, Math.min(100, Number(limit) || 25));
  const relPaths = await listWorkspaceFilesFast(resolved);
  const q = String(query || '').trim().toLowerCase();

  let matched;
  if (!q) {
    matched = [...relPaths]
      .sort((a, b) => {
        const da = a.split('/').length;
        const db = b.split('/').length;
        if (da !== db) return da - db;
        return a.localeCompare(b);
      })
      .slice(0, maxResults);
  } else {
    const scored = [];
    for (const rel of relPaths) {
      const score = scoreFuzzyPath(rel, q);
      if (score >= 0) scored.push({ rel, score });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.rel.length !== b.rel.length) return a.rel.length - b.rel.length;
      return a.rel.localeCompare(b.rel);
    });
    matched = scored.slice(0, maxResults).map((item) => item.rel);
  }

  const files = matched.map((relPath) => ({
    path: path.resolve(resolved, relPath),
    relPath,
    name: path.basename(relPath),
    type: 'file',
  }));

  return { ok: true, files };
}
