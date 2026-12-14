import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 6000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_DIFF_BYTES = 120 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 32 * 1024;
const MAX_UNTRACKED_LINECOUNT_FILES = 60;
const MAX_UNTRACKED_LINECOUNT_BYTES = 256 * 1024;

function runGit(cwd, args) {
  return execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      LC_ALL: 'C',
    },
  });
}

function validateDir(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  const resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {}
  return '';
}

async function resolveRepoRoot(cwd) {
  const resolvedCwd = validateDir(cwd);
  if (!resolvedCwd) return { resolvedCwd: '', repoRoot: '' };
  try {
    const { stdout } = await runGit(resolvedCwd, ['rev-parse', '--show-toplevel']);
    const repoRoot = String(stdout || '').trim();
    if (!repoRoot) return { resolvedCwd, repoRoot: '' };
    return { resolvedCwd, repoRoot: path.resolve(repoRoot) };
  } catch {
    return { resolvedCwd, repoRoot: '' };
  }
}

function parseBranchHeader(headerLine) {
  let raw = String(headerLine || '');
  if (raw.startsWith('## ')) raw = raw.slice(3);

  let ahead = 0;
  let behind = 0;
  const bracketMatch = raw.match(/\[([^\]]+)\]\s*$/);
  if (bracketMatch) {
    const info = bracketMatch[1];
    const aheadM = info.match(/ahead\s+(\d+)/);
    const behindM = info.match(/behind\s+(\d+)/);
    if (aheadM) ahead = Number(aheadM[1]) || 0;
    if (behindM) behind = Number(behindM[1]) || 0;
    raw = raw.slice(0, bracketMatch.index).trim();
  }

  let branch = raw;
  const unbornMatch = branch.match(/^No commits yet on (.+)$/i) || branch.match(/^Initial commit on (.+)$/i);
  if (unbornMatch) {
    branch = unbornMatch[1].trim();
  } else if (branch.includes('...')) {
    branch = branch.split('...')[0].trim();
  } else if (branch.startsWith('HEAD (no branch)')) {
    branch = 'HEAD';
  }

  return { branch: branch || 'HEAD', ahead, behind };
}

function classifyStatus(x, y) {
  if (x === '?' && y === '?') return '?';
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A' || y === 'A') return 'A';
  return 'M';
}

function parseNumstatZ(stdout) {
  const map = new Map();
  if (!stdout) return map;
  const parts = String(stdout).split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    const m = part.match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
    if (!m) continue;
    const added = m[1] === '-' ? 0 : Number(m[1]) || 0;
    const removed = m[2] === '-' ? 0 : Number(m[2]) || 0;
    let filePath = m[3];
    if (!filePath && i + 2 < parts.length) {
      // Rename/copy record in `-z` format: "<added>\t<removed>\t\0<old>\0<new>\0"
      i += 2;
      filePath = parts[i];
    }
    if (!filePath) continue;
    const prev = map.get(filePath) || { added: 0, removed: 0 };
    map.set(filePath, {
      added: prev.added + added,
      removed: prev.removed + removed,
    });
  }
  return map;
}

function countUntrackedFileLines(repoRoot, relPath) {
  try {
    const full = path.resolve(repoRoot, relPath);
    if (!full.startsWith(repoRoot + path.sep)) return 0;
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_LINECOUNT_BYTES) return 0;
    const buf = fs.readFileSync(full);
    const sample = buf.subarray(0, Math.min(4096, buf.length));
    if (sample.includes(0)) return 0;
    let lines = 1;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0a) lines += 1;
    }
    if (buf[buf.length - 1] === 0x0a) lines -= 1;
    return Math.max(0, lines);
  } catch {
    return 0;
  }
}

async function collectNumstat(repoRoot) {
  // Prefer net diff against HEAD to avoid double-counting staged+unstaged edits on the same lines.
  try {
    const { stdout } = await runGit(repoRoot, ['diff', 'HEAD', '--numstat', '-z']);
    return parseNumstatZ(stdout);
  } catch {
    // Unborn repository (no HEAD yet): sum cached + unstaged numstats.
    const merged = new Map();
    const [cachedRes, unstagedRes] = await Promise.allSettled([
      runGit(repoRoot, ['diff', '--cached', '--numstat', '-z']),
      runGit(repoRoot, ['diff', '--numstat', '-z']),
    ]);
    for (const res of [cachedRes, unstagedRes]) {
      if (res.status !== 'fulfilled') continue;
      const m = parseNumstatZ(res.value.stdout);
      for (const [fp, counts] of m.entries()) {
        const prev = merged.get(fp) || { added: 0, removed: 0 };
        merged.set(fp, {
          added: prev.added + counts.added,
          removed: prev.removed + counts.removed,
        });
      }
    }
    return merged;
  }
}

export async function getGitStatus(cwd) {
  const { resolvedCwd, repoRoot } = await resolveRepoRoot(cwd);
  if (!repoRoot) {
    return {
      ok: true,
      isGitRepo: false,
      cwd: resolvedCwd,
      repoRoot: '',
      branch: '',
      ahead: 0,
      behind: 0,
      clean: true,
      totalAdded: 0,
      totalRemoved: 0,
      files: [],
    };
  }

  let statusStdout = '';
  try {
    const res = await runGit(repoRoot, ['status', '--porcelain=v1', '-b', '-uall', '-z']);
    statusStdout = res.stdout || '';
  } catch {
    return {
      ok: true,
      isGitRepo: false,
      cwd: resolvedCwd,
      repoRoot: '',
      branch: '',
      ahead: 0,
      behind: 0,
      clean: true,
      totalAdded: 0,
      totalRemoved: 0,
      files: [],
    };
  }

  const numstatMap = await collectNumstat(repoRoot);
  const tokens = statusStdout.split('\0');
  let branch = 'HEAD';
  let ahead = 0;
  let behind = 0;
  const files = [];
  let untrackedCounted = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (i === 0 && tok.startsWith('## ')) {
      const parsed = parseBranchHeader(tok);
      branch = parsed.branch;
      ahead = parsed.ahead;
      behind = parsed.behind;
      continue;
    }
    if (tok.length < 4) continue;
    const x = tok[0];
    const y = tok[1];
    const filePath = tok.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // Next NUL-separated token is the original path; skip it.
      i += 1;
    }
    if (!filePath || (x === '!' && y === '!')) continue;

    const status = classifyStatus(x, y);
    const isUntracked = status === '?';
    const staged = !isUntracked && x !== ' ' && x !== '?';
    const unstaged = isUntracked || (y !== ' ' && y !== '?');

    let added = 0;
    let removed = 0;
    if (isUntracked) {
      if (untrackedCounted < MAX_UNTRACKED_LINECOUNT_FILES) {
        added = countUntrackedFileLines(repoRoot, filePath);
        untrackedCounted += 1;
      }
    } else {
      const stats = numstatMap.get(filePath);
      if (stats) {
        added = stats.added;
        removed = stats.removed;
      }
    }

    files.push({
      path: filePath,
      status,
      staged,
      unstaged,
      added,
      removed,
    });
  }

  if (branch === 'HEAD') {
    try {
      const { stdout } = await runGit(repoRoot, ['rev-parse', '--short', 'HEAD']);
      const sha = String(stdout || '').trim();
      if (sha) branch = `HEAD@${sha}`;
    } catch {}
  }

  let totalAdded = 0;
  let totalRemoved = 0;
  for (const f of files) {
    totalAdded += f.added;
    totalRemoved += f.removed;
  }

  return {
    ok: true,
    isGitRepo: true,
    cwd: resolvedCwd,
    repoRoot,
    branch,
    ahead,
    behind,
    clean: files.length === 0,
    totalAdded,
    totalRemoved,
    files,
  };
}

function sanitizeRepoFile(repoRoot, resolvedCwd, file) {
  const raw = String(file || '').trim();
  if (!raw) return '';
  let candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoRoot, raw);
  if (!path.isAbsolute(raw) && resolvedCwd && resolvedCwd !== repoRoot && !fs.existsSync(candidate)) {
    const fromCwd = path.resolve(resolvedCwd, raw);
    if (fs.existsSync(fromCwd)) candidate = fromCwd;
  }
  if (candidate === repoRoot || !candidate.startsWith(repoRoot + path.sep)) {
    return '';
  }
  return path.relative(repoRoot, candidate).split(path.sep).join('/');
}

function countDiffLines(diffText) {
  let added = 0;
  let removed = 0;
  if (!diffText) return { added, removed };
  const lines = String(diffText).split('\n');
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('--- ')) removed += 1;
  }
  return { added, removed };
}

function truncateUtf8(str, maxBytes) {
  const buf = Buffer.from(String(str || ''), 'utf8');
  if (buf.length <= maxBytes) return { text: String(str || ''), truncated: false };
  let slice = buf.subarray(0, maxBytes).toString('utf8');
  // Avoid cutting inside a multi-byte character or mid-line if possible
  const lastNl = slice.lastIndexOf('\n');
  if (lastNl > maxBytes * 0.6) {
    slice = slice.slice(0, lastNl + 1);
  }
  return {
    text: `${slice}\n... (diff truncated at ${Math.round(maxBytes / 1024)}KB)\n`,
    truncated: true,
  };
}

function buildUntrackedFileDiff(repoRoot, relPath) {
  const full = path.resolve(repoRoot, relPath);
  if (!full.startsWith(repoRoot + path.sep)) {
    return { diff: '', truncated: false, added: 0, removed: 0 };
  }
  let st;
  try {
    st = fs.lstatSync(full);
  } catch {
    return { diff: '', truncated: false, added: 0, removed: 0 };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { diff: '', truncated: false, added: 0, removed: 0 };
  }

  const readLen = Math.min(st.size, MAX_UNTRACKED_PREVIEW_BYTES);
  let buf = Buffer.alloc(0);
  if (readLen > 0) {
    const fd = fs.openSync(full, 'r');
    const rawBuf = Buffer.alloc(readLen);
    try {
      const bytesRead = fs.readSync(fd, rawBuf, 0, readLen, 0);
      buf = rawBuf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  }

  const sample = buf.subarray(0, Math.min(4096, buf.length));
  if (sample.includes(0)) {
    return {
      diff: [
        `diff --git a/${relPath} b/${relPath}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${relPath}`,
        `Binary file (${st.size} bytes)`,
      ].join('\n'),
      truncated: false,
      added: 0,
      removed: 0,
    };
  }

  const truncated = st.size > MAX_UNTRACKED_PREVIEW_BYTES;
  const content = buf.toString('utf8');
  const rawLines = content.length === 0 ? [] : content.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${rawLines.length} @@`,
  ];
  const body = rawLines.map((l) => `+${l}`);
  if (truncated) {
    body.push(`... (untracked preview truncated at ${Math.round(MAX_UNTRACKED_PREVIEW_BYTES / 1024)}KB)`);
  }
  return {
    diff: [...header, ...body].join('\n'),
    truncated,
    added: rawLines.length,
    removed: 0,
  };
}

async function resolveBranchName(repoRoot) {
  try {
    const { stdout } = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const b = String(stdout || '').trim();
    if (b && b !== 'HEAD') return b;
  } catch {}
  try {
    const { stdout } = await runGit(repoRoot, ['rev-parse', '--short', 'HEAD']);
    const sha = String(stdout || '').trim();
    if (sha) return `HEAD@${sha}`;
  } catch {}
  return 'HEAD';
}

export async function getGitDiff(cwd, file = '') {
  const { resolvedCwd, repoRoot } = await resolveRepoRoot(cwd);
  if (!repoRoot) {
    return {
      ok: true,
      isGitRepo: false,
      branch: '',
      file: String(file || ''),
      diff: '',
      truncated: false,
      added: 0,
      removed: 0,
    };
  }

  const branch = await resolveBranchName(repoRoot);
  const rawFile = String(file || '').trim();
  const safeFile = rawFile ? sanitizeRepoFile(repoRoot, resolvedCwd, rawFile) : '';
  if (rawFile && !safeFile) {
    return {
      ok: true,
      isGitRepo: true,
      branch,
      file: rawFile,
      diff: '',
      truncated: false,
      added: 0,
      removed: 0,
    };
  }

  if (safeFile) {
    let isUntracked = false;
    try {
      const { stdout } = await runGit(repoRoot, ['status', '--porcelain=v1', '--', safeFile]);
      const firstLine = String(stdout || '').split('\n')[0] || '';
      if (firstLine.startsWith('?? ')) isUntracked = true;
    } catch {}

    if (isUntracked) {
      const preview = buildUntrackedFileDiff(repoRoot, safeFile);
      return {
        ok: true,
        isGitRepo: true,
        branch,
        file: safeFile,
        diff: preview.diff,
        truncated: preview.truncated,
        added: preview.added,
        removed: preview.removed,
      };
    }
  }

  const fileArgs = safeFile ? ['--', safeFile] : [];
  let rawDiff = '';
  try {
    const { stdout } = await runGit(repoRoot, ['diff', 'HEAD', ...fileArgs]);
    rawDiff = stdout || '';
  } catch {
    // Unborn repo fallback: combine staged + unstaged diffs.
    const [cachedRes, unstagedRes] = await Promise.allSettled([
      runGit(repoRoot, ['diff', '--cached', ...fileArgs]),
      runGit(repoRoot, ['diff', ...fileArgs]),
    ]);
    const parts = [];
    if (cachedRes.status === 'fulfilled' && cachedRes.value.stdout) parts.push(cachedRes.value.stdout);
    if (unstagedRes.status === 'fulfilled' && unstagedRes.value.stdout) parts.push(unstagedRes.value.stdout);
    rawDiff = parts.join('\n');
  }

  if (!safeFile) {
    const currentBytes = Buffer.byteLength(rawDiff, 'utf8');
    const maxUntracked = rawDiff.trim() ? 5 : 8;
    if (!rawDiff.trim() || currentBytes < MAX_DIFF_BYTES * 0.75) {
      try {
        const { stdout } = await runGit(repoRoot, ['status', '--porcelain=v1', '-uall', '-z']);
        const untrackedFiles = [];
        for (const tok of String(stdout || '').split('\0')) {
          if (tok.startsWith('?? ')) {
            const rel = tok.slice(3);
            if (rel) untrackedFiles.push(rel);
            if (untrackedFiles.length >= maxUntracked) break;
          }
        }
        if (untrackedFiles.length > 0) {
          const chunks = rawDiff.trim() ? [rawDiff.trimEnd()] : [];
          let accBytes = currentBytes;
          for (const rel of untrackedFiles) {
            const preview = buildUntrackedFileDiff(repoRoot, rel);
            if (preview.diff) {
              chunks.push(preview.diff);
              accBytes += Buffer.byteLength(preview.diff, 'utf8');
              if (accBytes >= MAX_DIFF_BYTES) break;
            }
          }
          rawDiff = chunks.join('\n\n');
        }
      } catch {}
    }
  }

  const { added, removed } = countDiffLines(rawDiff);
  const capped = truncateUtf8(rawDiff, MAX_DIFF_BYTES);
  return {
    ok: true,
    isGitRepo: true,
    branch,
    file: safeFile,
    diff: capped.text,
    truncated: capped.truncated,
    added,
    removed,
  };
}

export async function getCompactGitDiffSnippet(cwd, maxChars = 3000) {
  const limit = Math.max(400, Number(maxChars) || 3000);
  const status = await getGitStatus(cwd);
  if (!status.isGitRepo || status.clean) return '';

  const headerLines = [
    `# Git 分支: ${status.branch}（${status.files.length} 个变更文件，+${status.totalAdded}/-${status.totalRemoved}）`,
    ...status.files.slice(0, 20).map((f) => `- [${f.status}] ${f.path} (+${f.added}/-${f.removed})`),
  ];
  if (status.files.length > 20) {
    headerLines.push(`- ... 其余 ${status.files.length - 20} 个文件`);
  }
  const header = headerLines.join('\n');
  if (header.length >= limit) {
    return header.slice(0, limit);
  }

  const diffRes = await getGitDiff(cwd, '');
  const diffBody = String(diffRes.diff || '').trim();
  if (!diffBody) return header.slice(0, limit);

  const remaining = limit - header.length - 2;
  if (remaining < 120) return header.slice(0, limit);

  let snippet = diffBody;
  if (snippet.length > remaining) {
    let cut = snippet.slice(0, Math.max(0, remaining - 28));
    const lastNl = cut.lastIndexOf('\n');
    if (lastNl > cut.length * 0.5) cut = cut.slice(0, lastNl);
    snippet = `${cut}\n... (truncated for handoff)`;
  }
  return `${header}\n\n${snippet}`.slice(0, limit);
}
