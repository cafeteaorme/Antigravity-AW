#!/usr/bin/env node
/**
 * bump-version.mjs — Atomically synchronize the release version across:
 *   - package.json
 *   - public/sw.js (CACHE name)
 *   - public/index.html (fallback version pill & app-version meta)
 *   - public/js/app.js (APP_VERSION constant & fallback version literals)
 *   - README.md
 *   - universal-templates/README.md (if present)
 *
 * Usage:
 *   node scripts/bump-version.mjs <new-version> [--dry-run]
 *   node scripts/bump-version.mjs 2.14.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function printUsage() {
  console.log('用法: node scripts/bump-version.mjs <new-version> [--dry-run]');
  console.log('示例: node scripts/bump-version.mjs 2.14.0');
}

function parseArgs(argv) {
  let rawVer = '';
  let dryRun = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '-h' || a === '--help') {
      printUsage();
      process.exit(0);
    } else if (!rawVer && !a.startsWith('-')) {
      rawVer = a;
    } else {
      console.error(`错误：未知参数 ${a}`);
      printUsage();
      process.exit(1);
    }
  }
  const version = rawVer.replace(/^v/i, '').trim();
  if (!version || !SEMVER_RE.test(version)) {
    console.error(`错误：版本号无效 "${rawVer}"，需要标准语义化版本（如 2.14.0）`);
    printUsage();
    process.exit(1);
  }
  return { version, dryRun };
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const mode = fs.existsSync(filePath) ? (fs.statSync(filePath).mode & 0o777) : 0o644;
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`);
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  fs.renameSync(tmp, filePath);
}

function updateFile(relPath, transformFn, dryRun) {
  const fullPath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    return { relPath, status: 'skipped' };
  }
  const before = fs.readFileSync(fullPath, 'utf8');
  const after = transformFn(before);
  if (after === before) {
    return { relPath, status: 'unchanged' };
  }
  if (!dryRun) {
    writeAtomic(fullPath, after);
  }
  return { relPath, status: dryRun ? 'would-update' : 'updated' };
}

function main() {
  const { version, dryRun } = parseArgs(process.argv);
  const vTag = `v${version}`;

  const tasks = [
    [
      'package.json',
      (src) => {
        const pkg = JSON.parse(src);
        pkg.version = version;
        return JSON.stringify(pkg, null, 2) + '\n';
      },
    ],
    [
      'public/sw.js',
      (src) => src.replace(
        /(const\s+CACHE\s*=\s*['"][a-z0-9_-]+-v)[^'"]+(['"]\s*;)/i,
        `$1${version}$2`,
      ),
    ],
    [
      'public/index.html',
      (src) => src
        .replace(
          /(<button\b[^>]*\bid="brandVersionPill"[^>]*>)v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(<\/button>)/,
          `$1${vTag}$2`,
        )
        .replace(
          /(<meta\b[^>]*\bname="app-version"[^>]*\bcontent=")v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(")/,
          `$1${vTag}$2`,
        ),
    ],
    [
      'public/js/app.js',
      (src) => {
        let next = src
          .replace(
            /(const\s+APP_VERSION\s*=\s*['"])\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(['"]\s*;)/,
            `$1${version}$2`,
          )
          .replace(
            /(Antigravity AW\s+)v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/,
            `$1${vTag}`,
          )
          .replace(
            /(appVerMeta\?\.\s*getAttribute\(['"]content['"]\)\s*\|\|\s*\$\(['"]brandVersionPill['"]\)\?\.\s*textContent\?\.\s*trim\(\)\s*\|\|\s*['"])v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(['"])/g,
            `$1${vTag}$2`,
          )
          .replace(
            /(currentVersion:\s*appVerMeta\s*\?\s*appVerMeta\.getAttribute\(['"]content['"]\)\s*\|\|\s*['"])v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(['"]\s*:\s*['"])v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(['"])/g,
            `$1${vTag}$2${vTag}$3`,
          )
          .replace(
            /(const\s+verLabel\s*=\s*appVerMeta\?\.\s*getAttribute\(['"]content['"]\)\s*\|\|\s*['"])v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(['"])/g,
            `$1${vTag}$2`,
          )
          .replace(
            /(data\?\.\s*current_version\s*\|\|\s*['"])v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(['"])/g,
            `$1${vTag}$2`,
          );
        return next;
      },
    ],
    [
      'README.md',
      (src) => src
        .replace(/(当前版本\s*\*\*)v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(\*\*)/g, `$1${vTag}$2`)
        .replace(/(##\s*核心特性（)v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(）)/g, `$1${vTag}$2`),
    ],
    [
      'universal-templates/README.md',
      (src) => src
        .replace(/(当前版本\s*\*\*)v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(\*\*)/g, `$1${vTag}$2`)
        .replace(/(##\s*核心特性（)v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(）)/g, `$1${vTag}$2`),
    ],
  ];

  const results = tasks.map(([rel, fn]) => updateFile(rel, fn, dryRun));
  const changed = results.filter((r) => r.status === 'updated' || r.status === 'would-update').length;

  console.log(`${dryRun ? '[DRY-RUN] ' : ''}目标版本: ${vTag}`);
  for (const r of results) {
    const icon = r.status === 'updated' || r.status === 'would-update' ? '✓' : (r.status === 'skipped' ? '○' : '-');
    console.log(`  ${icon} ${r.relPath}: ${r.status}`);
  }
  console.log(`完成：共${dryRun ? '预计更新' : '更新'} ${changed} 个文件。`);
}

main();
