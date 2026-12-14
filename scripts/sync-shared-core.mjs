#!/usr/bin/env node
/**
 * sync-shared-core.mjs — Byte-for-byte parity checker & sync tool for shared
 * frontend core modules across sibling antigravity-lan and codex-lan repos.
 *
 * Usage:
 *   node scripts/sync-shared-core.mjs --check
 *   node scripts/sync-shared-core.mjs --sync --from antigravity|codex
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CURRENT_ROOT = path.resolve(__dirname, '..');
const PARENT_DIR = path.dirname(CURRENT_ROOT);

const SHARED_FILES = [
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
  const agyCandidates = isUniversal
    ? ['Antigravity-Web', 'antigravity-lan']
    : ['antigravity-lan', 'Antigravity-Web'];
  const codexCandidates = isUniversal
    ? ['Codex-Web', 'codex-lan']
    : ['codex-lan', 'Codex-Web'];

  const pick = (envKey, candidates) => {
    if (process.env[envKey]) return path.resolve(process.env[envKey]);
    for (const name of candidates) {
      const candidate = path.join(PARENT_DIR, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    return path.join(PARENT_DIR, candidates[0]);
  };

  return {
    antigravity: pick('ANTIGRAVITY_REPO_DIR', agyCandidates),
    codex: pick('CODEX_REPO_DIR', codexCandidates),
  };
}

function printUsage() {
  console.log([
    'Usage:',
    '  node scripts/sync-shared-core.mjs --check [--antigravity-dir <dir>] [--codex-dir <dir>]',
    '  node scripts/sync-shared-core.mjs --sync --from antigravity|codex [--antigravity-dir <dir>] [--codex-dir <dir>]',
    '',
    'Managed shared files:',
    ...SHARED_FILES.map((f) => `  - ${f}`),
  ].join('\n'));
}

function parseArgs(argv) {
  const defaults = resolveDefaultRepoDirs();
  const opts = {
    mode: '',
    from: '',
    antigravityDir: defaults.antigravity,
    codexDir: defaults.codex,
  };

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') {
      opts.mode = 'check';
    } else if (a === '--sync') {
      opts.mode = 'sync';
    } else if (a === '--from' && argv[i + 1]) {
      opts.from = String(argv[++i]).trim().toLowerCase();
    } else if (a.startsWith('--from=')) {
      opts.from = a.slice('--from='.length).trim().toLowerCase();
    } else if (a === '--antigravity-dir' && argv[i + 1]) {
      opts.antigravityDir = path.resolve(argv[++i]);
    } else if (a === '--codex-dir' && argv[i + 1]) {
      opts.codexDir = path.resolve(argv[++i]);
    } else if (a === '-h' || a === '--help') {
      printUsage();
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      printUsage();
      process.exit(1);
    }
  }

  if (!opts.mode) {
    console.error('Error: specify --check or --sync --from antigravity|codex');
    printUsage();
    process.exit(1);
  }
  if (opts.mode === 'sync' && opts.from !== 'antigravity' && opts.from !== 'codex') {
    console.error('Error: --sync requires --from antigravity or --from codex');
    process.exit(1);
  }
  return opts;
}

function sha256Short(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

function describeFirstDiff(bufA, bufB) {
  const linesA = bufA.toString('utf8').split(/\r?\n/);
  const linesB = bufB.toString('utf8').split(/\r?\n/);
  const max = Math.max(linesA.length, linesB.length);
  for (let i = 0; i < max; i++) {
    if (linesA[i] !== linesB[i]) {
      const aPreview = linesA[i] === undefined ? '<EOF>' : linesA[i].trim().slice(0, 72);
      const bPreview = linesB[i] === undefined ? '<EOF>' : linesB[i].trim().slice(0, 72);
      return `line ${i + 1}: agy="${aPreview}" vs codex="${bPreview}"`;
    }
  }
  return `line ending / byte mismatch (${bufA.length}B vs ${bufB.length}B)`;
}

function runCheck(opts) {
  if (!fs.existsSync(opts.antigravityDir)) {
    console.error(`FAIL (Fail-Closed): antigravity repo not found: ${opts.antigravityDir}`);
    process.exit(1);
  }
  if (!fs.existsSync(opts.codexDir)) {
    console.error(`FAIL (Fail-Closed): codex repo not found: ${opts.codexDir}`);
    process.exit(1);
  }

  let scanned = 0;
  const drifts = [];

  for (const rel of SHARED_FILES) {
    const agyPath = path.join(opts.antigravityDir, rel);
    const codexPath = path.join(opts.codexDir, rel);
    const hasAgy = fs.existsSync(agyPath);
    const hasCodex = fs.existsSync(codexPath);

    if (!hasAgy || !hasCodex) {
      drifts.push({
        rel,
        reason: `missing in ${!hasAgy && !hasCodex ? 'both repos' : (!hasAgy ? 'antigravity' : 'codex')}`,
      });
      continue;
    }

    const bufA = fs.readFileSync(agyPath);
    const bufB = fs.readFileSync(codexPath);
    scanned++;

    if (!bufA.equals(bufB)) {
      drifts.push({
        rel,
        reason: `sha256 agy=${sha256Short(bufA)} (${bufA.length}B) != codex=${sha256Short(bufB)} (${bufB.length}B) | ${describeFirstDiff(bufA, bufB)}`,
      });
    }
  }

  if (scanned === 0 || scanned !== SHARED_FILES.length - drifts.filter((d) => d.reason.startsWith('missing')).length) {
    console.error('FAIL (Fail-Closed): scanned === 0 or incomplete scan.');
    process.exit(1);
  }

  if (drifts.length > 0) {
    console.error(`FAIL: Shared core drift detected (${drifts.length}/${SHARED_FILES.length} files differ):`);
    for (const d of drifts) {
      console.error(`  - ${d.rel}: ${d.reason}`);
    }
    console.error('Run `node scripts/sync-shared-core.mjs --sync --from antigravity|codex` to unify.');
    process.exit(1);
  }

  console.log(`PASS: All ${scanned} shared core files are byte-for-byte identical.`);
  for (const rel of SHARED_FILES) {
    const buf = fs.readFileSync(path.join(opts.antigravityDir, rel));
    console.log(`  [OK] ${rel} (${buf.length}B, sha256:${sha256Short(buf)})`);
  }
}

function runSync(opts) {
  const srcDir = opts.from === 'antigravity' ? opts.antigravityDir : opts.codexDir;
  const dstDir = opts.from === 'antigravity' ? opts.codexDir : opts.antigravityDir;
  const dstLabel = opts.from === 'antigravity' ? 'codex' : 'antigravity';

  if (!fs.existsSync(srcDir)) {
    console.error(`FAIL: source repo not found: ${srcDir}`);
    process.exit(1);
  }
  if (!fs.existsSync(dstDir)) {
    console.error(`FAIL: destination repo not found: ${dstDir}`);
    process.exit(1);
  }

  let copied = 0;
  let unchanged = 0;

  for (const rel of SHARED_FILES) {
    const srcPath = path.join(srcDir, rel);
    const dstPath = path.join(dstDir, rel);
    if (!fs.existsSync(srcPath)) {
      console.error(`FAIL: source file missing: ${srcPath}`);
      process.exit(1);
    }

    const srcBuf = fs.readFileSync(srcPath);
    const dstBuf = fs.existsSync(dstPath) ? fs.readFileSync(dstPath) : null;
    if (dstBuf && srcBuf.equals(dstBuf)) {
      unchanged++;
      continue;
    }

    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.writeFileSync(dstPath, srcBuf);
    const st = fs.statSync(srcPath);
    fs.chmodSync(dstPath, st.mode & 0o777);
    copied++;
    console.log(`  [SYNC] ${rel} (${opts.from} -> ${dstLabel}, ${srcBuf.length}B, sha256:${sha256Short(srcBuf)})`);
  }

  console.log(`Synced from ${opts.from} -> ${dstLabel}: ${copied} updated, ${unchanged} already identical.`);
  runCheck(opts);
}

const opts = parseArgs(process.argv);
if (opts.mode === 'check') {
  runCheck(opts);
} else {
  runSync(opts);
}
