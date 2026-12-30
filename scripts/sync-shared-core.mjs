#!/usr/bin/env node
/**
 * sync-shared-core.mjs — Byte-for-byte parity checker & sync tool for shared
 * core modules across sibling antigravity-lan, codex-lan, and zcode-lan repos
 * (and their universal -Web editions).
 *
 * Usage:
 *   node scripts/sync-shared-core.mjs --check
 *   node scripts/sync-shared-core.mjs --sync --from antigravity|codex|zcode
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CURRENT_ROOT = path.resolve(__dirname, '..');
const PARENT_DIR = path.dirname(CURRENT_ROOT);

const SHARED_FILES = [
  'public/css/aw-unified-shell.css',
  'public/js/sfx.js',
  'public/js/spire-update-guard.js',
  'public/css/spire-update-guard.css',
  'public/js/pokespire-ui.js',
  'public/js/markdown.js',
  'public/js/local-link-runtime.js',
  'server/local-link-bridge.mjs',
  'scripts/sync-shared-core.mjs',
];

function resolveDefaultRepoDirs() {
  const curName = path.basename(CURRENT_ROOT).toLowerCase();
  const isUniversal = curName.endsWith('-web');
  const map = {
    antigravity: isUniversal ? ['Antigravity-Web', 'antigravity-lan'] : ['antigravity-lan', 'Antigravity-Web'],
    codex: isUniversal ? ['Codex-Web', 'codex-lan'] : ['codex-lan', 'Codex-Web'],
    zcode: isUniversal ? ['ZCode-Web', 'zcode-lan'] : ['zcode-lan', 'ZCode-Web'],
  };
  const envMap = {
    antigravity: 'ANTIGRAVITY_REPO_DIR',
    codex: 'CODEX_REPO_DIR',
    zcode: 'ZCODE_REPO_DIR',
  };

  const out = {};
  for (const [key, candidates] of Object.entries(map)) {
    const envVal = process.env[envMap[key]];
    if (envVal) {
      out[key] = path.resolve(envVal);
      continue;
    }
    const found = candidates.map((n) => path.join(PARENT_DIR, n)).find((p) => fs.existsSync(p));
    out[key] = found || path.join(PARENT_DIR, candidates[0]);
  }
  return out;
}

function parseArgs(argv) {
  const defaults = resolveDefaultRepoDirs();
  const opts = {
    mode: '',
    from: '',
    dirs: { ...defaults },
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.mode = 'check';
    else if (a === '--sync') opts.mode = 'sync';
    else if (a === '--from' && argv[i + 1]) opts.from = String(argv[++i]).trim().toLowerCase();
    else if (a.startsWith('--from=')) opts.from = a.slice('--from='.length).trim().toLowerCase();
    else if (a === '--antigravity-dir' && argv[i + 1]) opts.dirs.antigravity = path.resolve(argv[++i]);
    else if (a === '--codex-dir' && argv[i + 1]) opts.dirs.codex = path.resolve(argv[++i]);
    else if (a === '--zcode-dir' && argv[i + 1]) opts.dirs.zcode = path.resolve(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log('Usage:\n  node scripts/sync-shared-core.mjs --check\n  node scripts/sync-shared-core.mjs --sync --from antigravity|codex|zcode');
      process.exit(0);
    }
  }
  if (!opts.mode) {
    console.error('Error: specify --check or --sync --from antigravity|codex|zcode');
    process.exit(1);
  }
  if (opts.mode === 'sync' && !['antigravity', 'codex', 'zcode'].includes(opts.from)) {
    console.error('Error: --sync requires --from antigravity|codex|zcode');
    process.exit(1);
  }
  return opts;
}

function sha256Short(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

const opts = parseArgs(process.argv);
const activeEngines = Object.entries(opts.dirs)
  .filter(([, dir]) => fs.existsSync(dir))
  .map(([k, dir]) => ({ key: k, dir }));

if (activeEngines.length < 2) {
  console.error('Error: fewer than 2 sibling AW repos found.');
  process.exit(1);
}

if (opts.mode === 'sync') {
  const src = activeEngines.find((e) => e.key === opts.from);
  if (!src) {
    console.error(`Error: source repo "${opts.from}" not found.`);
    process.exit(1);
  }
  let copied = 0;
  for (const rel of SHARED_FILES) {
    const srcPath = path.join(src.dir, rel);
    if (!fs.existsSync(srcPath)) {
      console.error(`Error: missing source file ${srcPath}`);
      process.exit(1);
    }
    const buf = fs.readFileSync(srcPath);
    for (const dst of activeEngines) {
      if (dst.key === src.key) continue;
      const dstPath = path.join(dst.dir, rel);
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      const prev = fs.existsSync(dstPath) ? fs.readFileSync(dstPath) : null;
      if (!prev || !prev.equals(buf)) {
        fs.writeFileSync(dstPath, buf);
        copied += 1;
        console.log(`  [SYNC] ${src.key} -> ${dst.key}: ${rel} (${buf.length}B, sha256:${sha256Short(buf)})`);
      }
    }
  }
  console.log(`SYNC COMPLETE: ${copied} file update(s) across ${activeEngines.map((e) => e.key).join(', ')}.`);
  process.exit(0);
}

// --check mode
const base = activeEngines[0];
let failures = 0;
console.log(`Checking ${SHARED_FILES.length} shared core files across [${activeEngines.map((e) => e.key).join(', ')}]...`);
for (const rel of SHARED_FILES) {
  const basePath = path.join(base.dir, rel);
  if (!fs.existsSync(basePath)) {
    console.error(`  [MISSING] ${base.key}: ${rel}`);
    failures += 1;
    continue;
  }
  const baseBuf = fs.readFileSync(basePath);
  let allMatch = true;
  for (const peer of activeEngines.slice(1)) {
    const peerPath = path.join(peer.dir, rel);
    if (!fs.existsSync(peerPath)) {
      console.error(`  [MISSING] ${peer.key}: ${rel}`);
      failures += 1;
      allMatch = false;
      continue;
    }
    const peerBuf = fs.readFileSync(peerPath);
    if (!baseBuf.equals(peerBuf)) {
      console.error(`  [DRIFT] ${rel}: ${base.key}(${sha256Short(baseBuf)}) != ${peer.key}(${sha256Short(peerBuf)})`);
      failures += 1;
      allMatch = false;
    }
  }
  if (allMatch) {
    console.log(`  [OK] ${rel} (${baseBuf.length}B, sha256:${sha256Short(baseBuf)})`);
  }
}

if (failures > 0) {
  console.error(`FAIL: ${failures} drift/missing issue(s) found.`);
  process.exit(1);
}
console.log(`PASS: All ${SHARED_FILES.length} shared core files are byte-for-byte identical across ${activeEngines.length} repos.`);
