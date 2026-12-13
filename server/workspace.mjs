import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { UPLOADS_DIR } from './config.mjs';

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
  const fd = fs.openSync(resolved, 'r');
  const buf = Buffer.alloc(readLen);
  fs.readSync(fd, buf, 0, readLen, 0);
  fs.closeSync(fd);

  // Heuristic binary check (NUL byte in first 4KB)
  const sample = buf.subarray(0, Math.min(4096, readLen));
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
    kind: isImage ? 'image' : 'file',
    name: safeBase,
    mimeType: isImage ? (mimeType || getMimeType(safeBase)) : (mimeType || 'application/octet-stream'),
    size: buf.length,
    savedPath,
    previewUrl: `api/uploads/${encodeURIComponent(storedName)}`,
    base64: isImage ? cleanB64 : undefined,
    textPreview,
  };
}

export function resolveUploadPath(storedName) {
  const base = path.resolve(UPLOADS_DIR);
  const full = path.resolve(base, path.basename(String(storedName || '')));
  if (!full.startsWith(base + path.sep) || !fs.existsSync(full)) {
    throw new Error('附件不存在');
  }
  return full;
}
