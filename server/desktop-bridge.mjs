import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  BRIDGE_FILE,
  loadAnnotationsCache,
  upsertAnnotation,
  syncAnnotationsFromService,
  getLinkedLanSession,
  loadBtwSessionIds,
} from './config.mjs';
import { isQuestionToolName, parseAskQuestionPayload, parseDesktopQuestionResult } from './question-parser.mjs';
import { loadGrillCardsMap } from './workbench-bridge.mjs';
import { translatePrismTitle, translatePrismTool } from './prism-i18n.mjs';

const ANTIGRAVITY_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const ANTIGRAVITY_CLI_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const BRAIN_DIR = path.join(ANTIGRAVITY_DIR, 'brain');
const CLI_BRAIN_DIR = path.join(ANTIGRAVITY_CLI_DIR, 'brain');
const SUMMARIES_DB_PATH = path.join(ANTIGRAVITY_DIR, 'conversation_summaries.db');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveBrainDir(convId) {
  if (!UUID_RE.test(String(convId || ''))) return null;
  const deskDir = path.join(BRAIN_DIR, convId);
  if (fs.existsSync(deskDir)) return { dir: deskDir, source: 'desktop' };
  const cliDir = path.join(CLI_BRAIN_DIR, convId);
  if (fs.existsSync(cliDir)) return { dir: cliDir, source: 'cli' };
  return null;
}

export function getBrainSwarmSnapshot(convId) {
  const found = resolveBrainDir(convId);
  if (!found) return null;
  const swarm = getSwarmInfo(found.dir);
  if (!swarm) return null;
  const swarmDir = path.join(found.dir, '.system_generated', 'swarm');
  let latestActivityMs = swarm.boardMtimeMs || 0;
  for (const fname of ['members.json', 'plan.json', 'swarm.json']) {
    try {
      const m = fs.statSync(path.join(swarmDir, fname)).mtimeMs;
      if (m > latestActivityMs) latestActivityMs = m;
    } catch {}
  }
  try {
    const tm = fs.statSync(path.join(found.dir, '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs;
    if (tm > latestActivityMs) latestActivityMs = tm;
  } catch {}
  // Also check active non-killed worker transcripts
  for (const m of swarm.members || []) {
    if (m.killed || !m.conversationId || m.conversationId === convId) continue;
    const wBrain = resolveBrainDir(m.conversationId);
    if (!wBrain) continue;
    try {
      const wm = fs.statSync(path.join(wBrain.dir, '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs;
      if (wm > latestActivityMs) latestActivityMs = wm;
    } catch {}
  }
  const now = Date.now();
  const isRecentlyActive = swarm.activeWorkers > 0 && (now - latestActivityMs) < 5 * 60 * 1000;
  return {
    source: found.source,
    swarm,
    latestActivityMs,
    isRecentlyActive,
    summary: {
      totalWorkers: swarm.totalWorkers,
      activeWorkers: swarm.activeWorkers,
      title: swarm.title || '',
      boardCount: swarm.boardCount,
      isRecentlyActive,
    },
  };
}

// Short-lived caches
let convServiceCache = { map: new Map(), fetchedAt: 0, online: false };
let sqliteCache = { data: null, fetchedAt: 0, mtimeMs: 0, walSize: 0 };
const tailInspectCache = new Map(); // path -> { mtimeMs, grillCount, data }
const pendingCreatedConvs = new Map(); // convId -> { id, title, model, projectId, projectName, workspacePath, promptText, createdAt, expiresAt }

function prunePendingCreatedConvs() {
  const now = Date.now();
  for (const [id, rec] of pendingCreatedConvs.entries()) {
    if (!rec || rec.expiresAt <= now) pendingCreatedConvs.delete(id);
  }
}

function normalizePathForMatch(p = '') {
  const raw = String(p || '').trim();
  if (!raw) return '';
  try {
    return path.resolve(raw).replace(/\/+$/, '') || '/';
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

export function resolveDesktopProjectForPath(cwd = '', explicitProjectId = '') {
  const sqlIdx = loadSqliteIndex(false);
  const pidExplicit = String(explicitProjectId || '').trim();
  if (pidExplicit && pidExplicit !== 'default-cli-project') {
    if (pidExplicit === 'outside-of-project') {
      return {
        matched: true,
        projectId: 'outside-of-project',
        projectName: '未归属项目',
        workspacePath: normalizePathForMatch(cwd),
        matchType: 'explicit_outside',
      };
    }
    if (sqlIdx.projectNameById.has(pidExplicit) || sqlIdx.projectWorkspaceById.has(pidExplicit)) {
      const ws = sqlIdx.projectWorkspaceById.get(pidExplicit) || normalizePathForMatch(cwd);
      const name = sqlIdx.projectNameById.get(pidExplicit) || (ws ? path.basename(ws) : `项目 ${pidExplicit.slice(0, 8)}`);
      return {
        matched: true,
        projectId: pidExplicit,
        projectName: name,
        workspacePath: ws,
        matchType: 'explicit',
      };
    }
  }

  const target = normalizePathForMatch(cwd);
  if (!target) {
    return { matched: false, projectId: '', projectName: '', workspacePath: '', matchType: 'none' };
  }

  let bestExact = null;
  let bestPrefix = null;
  for (const [pid, knownWs] of sqlIdx.projectWorkspaceById.entries()) {
    if (!pid || pid === 'default-cli-project' || pid === 'outside-of-project' || !knownWs) continue;
    const normWs = normalizePathForMatch(knownWs);
    if (!normWs) continue;
    const name = sqlIdx.projectNameById.get(pid) || path.basename(normWs) || `项目 ${pid.slice(0, 8)}`;
    if (target === normWs) {
      bestExact = { matched: true, projectId: pid, projectName: name, workspacePath: normWs, matchType: 'exact' };
      break;
    }
    if (target.startsWith(normWs + '/')) {
      if (!bestPrefix || normWs.length > bestPrefix.workspacePath.length) {
        bestPrefix = { matched: true, projectId: pid, projectName: name, workspacePath: normWs, matchType: 'prefix' };
      }
    }
  }
  if (bestExact) return bestExact;
  if (bestPrefix) return bestPrefix;
  return { matched: false, projectId: '', projectName: '', workspacePath: target, matchType: 'unmatched' };
}

export async function evaluateNewSessionRoute({ cwd = '', projectId = '', preferredRoute = 'auto' } = {}) {
  const mode = ['auto', 'desktop', 'lan'].includes(preferredRoute) ? preferredRoute : 'auto';
  const [metaCache] = await Promise.all([
    fetchConversationServiceMetaMap(false),
  ]);
  const bridgeOnline = Boolean(metaCache.online);
  const resolvedProj = resolveDesktopProjectForPath(cwd, projectId);
  const isCliProject = String(projectId || '').trim() === 'default-cli-project';

  if (mode === 'lan') {
    return {
      target: 'lan',
      mode,
      bridgeOnline,
      reason: 'user_lan_mode',
      reasonLabel: '本地引擎 · 设置固定',
      matchedProjectId: resolvedProj.projectId || '',
      matchedProjectName: resolvedProj.projectName || (cwd ? path.basename(cwd) : ''),
      matchedWorkspacePath: resolvedProj.workspacePath || normalizePathForMatch(cwd),
    };
  }

  if (!bridgeOnline) {
    return {
      target: 'lan',
      mode,
      bridgeOnline: false,
      reason: 'desktop_offline',
      reasonLabel: '本地引擎 · 桌面端离线',
      matchedProjectId: resolvedProj.projectId || '',
      matchedProjectName: resolvedProj.projectName || (cwd ? path.basename(cwd) : ''),
      matchedWorkspacePath: resolvedProj.workspacePath || normalizePathForMatch(cwd),
    };
  }

  if (mode === 'desktop') {
    const labelName = resolvedProj.projectName || (cwd ? path.basename(cwd) : '桌面端');
    return {
      target: 'desktop',
      mode,
      bridgeOnline: true,
      reason: resolvedProj.matched ? 'desktop_project_matched' : 'desktop_forced_online',
      reasonLabel: resolvedProj.matched ? `同步桌面端 · ${labelName}` : '同步桌面端 · 未归属项目',
      matchedProjectId: resolvedProj.projectId || '',
      matchedProjectName: resolvedProj.projectName || '未归属项目',
      matchedWorkspacePath: resolvedProj.workspacePath || normalizePathForMatch(cwd),
    };
  }

  // mode === 'auto': Smart auto-detection
  if (isCliProject) {
    return {
      target: 'lan',
      mode,
      bridgeOnline: true,
      reason: 'cli_project',
      reasonLabel: '本地引擎 · CLI 专属分组',
      matchedProjectId: '',
      matchedProjectName: 'CLI 会话',
      matchedWorkspacePath: normalizePathForMatch(cwd),
    };
  }

  if (resolvedProj.matched) {
    return {
      target: 'desktop',
      mode,
      bridgeOnline: true,
      reason: 'desktop_project_matched',
      reasonLabel: `同步桌面端 · ${resolvedProj.projectName}`,
      matchedProjectId: resolvedProj.projectId,
      matchedProjectName: resolvedProj.projectName,
      matchedWorkspacePath: resolvedProj.workspacePath || normalizePathForMatch(cwd),
    };
  }

  return {
    target: 'lan',
    mode,
    bridgeOnline: true,
    reason: 'unmapped_workspace',
    reasonLabel: '本地引擎 · 未绑定桌面项目',
    matchedProjectId: '',
    matchedProjectName: cwd ? path.basename(cwd) : '',
    matchedWorkspacePath: normalizePathForMatch(cwd),
  };
}

function normalizeDesktopSteps(raw) {
  if (!raw) return [];
  let arr = raw;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title || item.content || item.label || '').trim();
      if (!title) return null;
      const rawSt = String(item.status || 'pending').toLowerCase();
      const status = rawSt === 'completed' || rawSt === 'done'
        ? 'done'
        : (rawSt === 'in_progress' || rawSt === 'running' || rawSt === 'active')
          ? 'in_progress'
          : (rawSt === 'failed' || rawSt === 'error')
            ? 'failed'
            : rawSt === 'skipped'
              ? 'skipped'
              : 'pending';
      return { title, status };
    })
    .filter(Boolean);
}

function cleanGenericToolOutput(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  // Strip verbose timestamp preamble lines if followed by real output
  const stripped = s.replace(/^(?:(?:Created At|Completed At|Duration|Exit Code|Status)\s*:[^\n]*\n)+/i, '').trim();
  return (stripped || s).slice(0, 8000);
}

function inspectTranscriptTail(transcriptPath, grillCardsMap = null) {
  const empty = { lastStatus: 'DONE', model: '', hasPendingQuestion: false };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(transcriptPath).mtimeMs;
  } catch {
    return empty;
  }
  const grillMap = grillCardsMap || loadGrillCardsMap();
  const grillKeys = Object.keys(grillMap || {});
  const grillSig = `${grillKeys.length}:${grillKeys.filter((k) => grillMap[k]?.status === 'answered').length}`;
  const cached = tailInspectCache.get(transcriptPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.grillSig === grillSig) {
    return cached.data;
  }

  const lines = readLastLines(transcriptPath, 28672);
  const steps = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      steps.push(JSON.parse(line));
    } catch {}
  }

  let lastStatus = 'DONE';
  let model = '';
  for (let i = steps.length - 1; i >= 0; i--) {
    const obj = steps[i];
    if (lastStatus === 'DONE' && obj.status) lastStatus = obj.status;
    if (!model && obj.model) model = obj.model;
    if (model && lastStatus !== 'DONE') break;
  }

  // Determine whether the latest turn ends with an unanswered ask_question / grill_ask
  let hasPendingQuestion = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const obj = steps[i];
    if (obj.type === 'USER_INPUT') break;
    if (obj.type === 'PLANNER_RESPONSE') {
      const tcs = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const qCalls = tcs.filter((tc) => isQuestionToolName(tc?.name, tc?.args));
      if (qCalls.length > 0) {
        let answered = false;
        for (let k = i + 1; k < steps.length; k++) {
          const nxt = steps[k];
          if (nxt.type === 'USER_INPUT' || nxt.type === 'PLANNER_RESPONSE') {
            answered = true;
            break;
          }
          if (nxt.type === 'GENERIC' && parseDesktopQuestionResult(nxt.content || '')) {
            answered = true;
            break;
          }
        }
        if (!answered) {
          // Check grill-cards.json for grill_ask submissions
          const allAnswered = qCalls.every((tc) => {
            if (tc.name === 'ask_question') return false;
            const parsedQs = parseAskQuestionPayload(tc.args, null);
            const q0 = parsedQs[0];
            if (!q0) return false;
            let matched = q0.cardId ? grillMap?.[q0.cardId] : null;
            if (!matched && q0.question) {
              matched = Object.values(grillMap || {}).find((c) => c && c.question === q0.question && c.status === 'answered') || null;
            }
            return Boolean(matched && matched.status === 'answered');
          });
          if (!allAnswered) hasPendingQuestion = true;
        }
      }
      break;
    }
  }

  const data = { lastStatus, model, hasPendingQuestion };
  tailInspectCache.set(transcriptPath, { mtimeMs, grillSig, data });
  if (tailInspectCache.size > 400) {
    const firstKey = tailInspectCache.keys().next().value;
    if (firstKey) tailInspectCache.delete(firstKey);
  }
  return data;
}

export function peekBrainTranscriptMeta(convId) {
  const resolved = resolveBrainDir(convId);
  if (!resolved) return { lastStatus: 'DONE', model: '', hasPendingQuestion: false };
  const tp = path.join(resolved.dir, '.system_generated', 'logs', 'transcript.jsonl');
  return inspectTranscriptTail(tp);
}

export async function getDesktopMetaSnapshot() {
  const [metaCache, sqlIdx] = await Promise.all([
    fetchConversationServiceMetaMap(false),
    Promise.resolve(loadSqliteIndex(false)),
  ]);
  return {
    metaMap: metaCache.map,
    online: metaCache.online,
    sqlIdx,
  };
}

const MIN_VALID_TS_MS = Date.UTC(2005, 0, 1);

function parseValidMs(raw) {
  if (!raw) return 0;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ms) || ms < MIN_VALID_TS_MS) return 0;
  return ms;
}

function toValidIso(raw) {
  const ms = parseValidMs(raw);
  return ms ? new Date(ms).toISOString() : '';
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function decodeWorkspaceUri(raw = '') {
  if (!raw) return '';
  let uri = String(raw).trim();
  if (uri.startsWith('[')) {
    try {
      const arr = JSON.parse(uri);
      uri = Array.isArray(arr) && arr[0] ? String(arr[0]) : '';
    } catch {
      return '';
    }
  }
  if (uri.startsWith('file://')) {
    uri = uri.slice(7);
  }
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

function extractUserRequest(raw = '') {
  const m = String(raw).match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const text = m ? m[1] : String(raw);
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*$/m, '').trim();
}

function readFirstLines(filePath, maxBytes = 32768) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytes).toString('utf8').split('\n');
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readLastLines(filePath, initialMaxBytes = 32768) {
  try {
    const st = fs.statSync(filePath);
    if (st.size <= 0) return [];
    const windows = [...new Set([initialMaxBytes, 32 * 1024, 128 * 1024, 512 * 1024])]
      .filter((w) => w >= initialMaxBytes)
      .sort((a, b) => a - b);
    for (const winBytes of windows) {
      const start = Math.max(0, st.size - winBytes);
      const len = st.size - start;
      if (len <= 0) return [];
      let fd = null;
      let chunkBuf = Buffer.alloc(0);
      try {
        fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(len);
        const bytesRead = fs.readSync(fd, buf, 0, len, start);
        chunkBuf = buf.subarray(0, bytesRead);
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
      }
      const lines = chunkBuf.toString('utf8').split('\n').filter(Boolean);
      const result = start > 0 ? lines.slice(1) : lines;
      if (result.length > 0 || start === 0) {
        return result;
      }
    }
    return [];
  } catch {
    return [];
  }
}

function unquoteArg(val) {
  if (typeof val !== 'string') return val;
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  return s;
}

function buildToolSummaryTitle(tc) {
  const name = tc?.name || 'tool';
  const args = tc?.args || {};
  const ts = unquoteArg(args.toolSummary);
  if (ts && typeof ts === 'string') return ts;
  if (name === 'run_command' && args.CommandLine) {
    return String(unquoteArg(args.CommandLine)).split('\n')[0].slice(0, 72);
  }
  if ((name === 'read_file' || name === 'edit_file' || name === 'write_file') && args.Path) {
    const p = String(unquoteArg(args.Path));
    return `${name === 'read_file' ? '读取' : name === 'write_file' ? '写入' : '编辑'} ${path.basename(p)}`;
  }
  if (name === 'search_web' && args.query) {
    return `搜索 ${String(unquoteArg(args.query)).slice(0, 56)}`;
  }
  if (name === 'invoke_subagent') {
    const role = unquoteArg(args.Role) || unquoteArg(args.TypeName) || '子智能体';
    return `委派子智能体 · ${role}`;
  }
  if (name === 'swarm') {
    const act = unquoteArg(args.action) || '';
    const wname = unquoteArg(args.name) || '';
    return `Swarm ${act}${wname ? ' · ' + wname : ''}`.trim();
  }
  if (name === 'ask_question') return '向用户确认方案';
  if (name === 'update_steps' || name === 'update_focus') return '更新任务进度';
  return name;
}

function listArtifactsInDir(convDir) {
  const results = [];
  if (!fs.existsSync(convDir)) return results;
  let entries = [];
  try {
    entries = fs.readdirSync(convDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name === 'scratch' || ent.name === 'browser_sandbox') continue;
    const full = path.join(convDir, ent.name);
    if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (ext === '.resolved' || ent.name.endsWith('.metadata.json')) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      results.push({
        name: ent.name,
        relPath: ent.name,
        absPath: full,
        size: st.size,
        mtime: st.mtime.toISOString(),
        ext,
        kind: ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)
          ? 'image'
          : ext === '.md'
            ? 'markdown'
            : ext === '.html'
              ? 'html'
              : 'file',
      });
    }
  }
  results.sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
  return results;
}

// --- Read-only SQLite Index Loader (conversation_summaries.db) ---
function loadSqliteIndex(force = false) {
  const emptyIndex = () => ({
    summaryById: new Map(),
    projectNameById: new Map(),
    projectWorkspaceById: new Map(),
    childrenByParent: new Map(),
  });
  if (!fs.existsSync(SUMMARIES_DB_PATH)) {
    return emptyIndex();
  }
  let mtimeMs = 0;
  let walSize = 0;
  try { mtimeMs = fs.statSync(SUMMARIES_DB_PATH).mtimeMs; } catch {}
  try {
    const walSt = fs.statSync(`${SUMMARIES_DB_PATH}-wal`);
    if (walSt.mtimeMs > mtimeMs) mtimeMs = walSt.mtimeMs;
    walSize = walSt.size;
  } catch {}
  if (
    !force
    && sqliteCache.data
    && sqliteCache.mtimeMs === mtimeMs
    && sqliteCache.walSize === walSize
    && Date.now() - sqliteCache.fetchedAt < 4000
  ) {
    return sqliteCache.data;
  }

  const summaryById = new Map();
  const projectNameById = new Map();
  const projectWorkspaceById = new Map();
  const childrenByParent = new Map();

  let db;
  let failed = false;
  try {
    db = new DatabaseSync(SUMMARIES_DB_PATH, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 1000'); } catch {}

    // 1. Project names & archived flags from conversations_fts
    const archivedSet = new Set();
    try {
      const projRows = db.prepare(`
        SELECT DISTINCT s.project_id, f.project
        FROM conversation_summaries s
        JOIN conversations_fts f ON s.conversation_id = f.conversation_id
        WHERE s.project_id != '' AND f.project != ''
      `).all();
      for (const r of projRows) {
        if (r.project_id && r.project && !projectNameById.has(r.project_id)) {
          projectNameById.set(r.project_id, String(r.project));
        }
      }
      const archRows = db.prepare(`SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1`).all();
      for (const r of archRows) archivedSet.add(r.conversation_id);
    } catch {}

    // 2. All conversation summaries
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
             status, project_id, agent_name, parent_conversation_id, nesting_depth,
             not_fully_idle, killed, last_user_input_time, group_id
      FROM conversation_summaries
    `).all();

    for (const r of rows) {
      const wsPath = decodeWorkspaceUri(r.workspace_uris);
      const pid = r.project_id || 'outside-of-project';
      if (pid && wsPath && !projectWorkspaceById.has(pid)) {
        projectWorkspaceById.set(pid, wsPath);
      }
      if (pid && !projectNameById.has(pid)) {
        if (pid === 'outside-of-project') projectNameById.set(pid, '未归属项目');
        else if (pid === 'default-cli-project') projectNameById.set(pid, 'CLI 会话');
        else if (wsPath) projectNameById.set(pid, path.basename(wsPath) || pid.slice(0, 8));
        else projectNameById.set(pid, `项目 ${pid.slice(0, 8)}`);
      }

      const rec = {
        id: r.conversation_id,
        title: String(r.title || ''),
        preview: String(r.preview || ''),
        stepCount: Number(r.step_count || 0),
        lastModifiedTime: toValidIso(r.last_modified_time),
        lastUserInputTime: toValidIso(r.last_user_input_time),
        workspacePath: wsPath,
        status: String(r.status || ''),
        projectId: pid,
        projectName: projectNameById.get(pid) || '未归属项目',
        agentName: String(r.agent_name || ''),
        parentConversationId: String(r.parent_conversation_id || ''),
        nestingDepth: Number(r.nesting_depth || 0),
        notFullyIdle: Boolean(r.not_fully_idle),
        killed: Boolean(r.killed),
        archivedFromDb: archivedSet.has(r.conversation_id),
        groupId: String(r.group_id || ''),
      };
      summaryById.set(rec.id, rec);

      if (rec.parentConversationId) {
        if (!childrenByParent.has(rec.parentConversationId)) {
          childrenByParent.set(rec.parentConversationId, []);
        }
        childrenByParent.get(rec.parentConversationId).push(rec);
      }
    }

    // 3. Also check conversation_parents table if present
    try {
      const pRows = db.prepare(`SELECT conversation_id, parent_id FROM conversation_parents`).all();
      for (const pr of pRows) {
        if (!pr.parent_id || !pr.conversation_id) continue;
        const child = summaryById.get(pr.conversation_id);
        if (child && !child.parentConversationId) {
          child.parentConversationId = pr.parent_id;
          if (!childrenByParent.has(pr.parent_id)) childrenByParent.set(pr.parent_id, []);
          if (!childrenByParent.get(pr.parent_id).some((x) => x.id === child.id)) {
            childrenByParent.get(pr.parent_id).push(child);
          }
        }
      }
    } catch {}
  } catch {
    // Graceful fallback if sqlite is temporarily locked or unavailable — never poison cache!
    failed = true;
  } finally {
    try { db?.close(); } catch {}
  }

  if (failed) {
    return sqliteCache.data || emptyIndex();
  }

  const data = { summaryById, projectNameById, projectWorkspaceById, childrenByParent };
  sqliteCache = { data, fetchedAt: Date.now(), mtimeMs, walSize };
  return data;
}

// --- Full-text Search via Official SQLite FTS5 ---
export function searchDesktopFts(rawQuery, limit = 80) {
  const q = String(rawQuery || '').trim();
  if (!q || !fs.existsSync(SUMMARIES_DB_PATH)) return new Map();

  const matches = new Map(); // convId -> snippet
  let db;
  try {
    db = new DatabaseSync(SUMMARIES_DB_PATH, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 1000'); } catch {}
    // Build safe FTS5 token query (quote each whitespace term with prefix *)
    const terms = q.split(/\s+/).filter(Boolean).map((t) => `"${t.replace(/"/g, '""')}"*`);
    if (terms.length > 0) {
      const matchExpr = terms.join(' AND ');
      try {
        const rows = db.prepare(`
          SELECT conversation_id,
                 snippet(conversations_fts, 13, '', '', '...', 12) AS u_snip,
                 snippet(conversations_fts, 14, '', '', '...', 12) AS a_snip
          FROM conversations_fts
          WHERE conversations_fts MATCH ?
          LIMIT ?
        `).all(matchExpr, limit);
        for (const r of rows) {
          if (!matches.has(r.conversation_id)) {
            const snip = String(r.u_snip || r.a_snip || '').replace(/\s+/g, ' ').trim().slice(0, 120);
            matches.set(r.conversation_id, snip);
          }
        }
      } catch {}
    }

    // Fallback LIKE match on title/preview/workspace for CJK substrings when FTS5 tokenization misses
    if (matches.size < 15) {
      const escapedLike = q.replace(/[\\%_]/g, '\\$&');
      const likePat = `%${escapedLike}%`;
      const likeRows = db.prepare(`
        SELECT conversation_id, title, preview
        FROM conversation_summaries
        WHERE title LIKE ? ESCAPE '\\' OR preview LIKE ? ESCAPE '\\' OR workspace_uris LIKE ? ESCAPE '\\'
        LIMIT ?
      `).all(likePat, likePat, likePat, limit);
      for (const r of likeRows) {
        if (!matches.has(r.conversation_id)) {
          matches.set(r.conversation_id, String(r.preview || r.title || '').slice(0, 120));
        }
      }
    }
  } catch {
  } finally {
    try { db?.close(); } catch {}
  }
  return matches;
}

// --- Swarm Data Parser ---
export function getSwarmInfo(convDir) {
  const swarmDir = path.join(convDir, '.system_generated', 'swarm');
  if (!fs.existsSync(swarmDir)) return null;

  const swarmMeta = readJsonSafe(path.join(swarmDir, 'swarm.json'), {});
  const plan = readJsonSafe(path.join(swarmDir, 'plan.json'), null);
  const membersDoc = readJsonSafe(path.join(swarmDir, 'members.json'), {});
  const boardPath = path.join(swarmDir, 'board.jsonl');

  const membersMap = membersDoc?.members || {};
  const members = Object.entries(membersMap).map(([name, m]) => ({
    name,
    conversationId: m.conversation_id || '',
    role: m.role || 'worker',
    phase: m.phase || m.desired_state || 'UNKNOWN',
    desiredState: m.desired_state || '',
    model: m.applied_model || m.model || m.desired_model || '',
    workspaceMode: m.workspace_mode || 'inherit',
    killed: Boolean(m.killed),
    task: plan?.tasks?.[name] || '',
  }));

  const rank = (m) => {
    if (m.role === 'coordinator') return 0;
    if (m.phase === 'RUNNING' || m.phase === 'WORKING') return 1;
    if (m.phase === 'WAITING' || m.phase === 'IDLE') return 2;
    return 3;
  };
  members.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

  const board = [];
  if (fs.existsSync(boardPath)) {
    try {
      const raw = fs.readFileSync(boardPath, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const post = JSON.parse(line);
          board.push({
            seq: post.seq ?? board.length + 1,
            agent: post.agent || post.sender || 'system',
            text: String(post.text || post.content || ''),
            ts: post.timestamp || post.created_at || '',
          });
        } catch {}
      }
    } catch {}
  }

  let boardMtimeMs = 0;
  try {
    if (fs.existsSync(boardPath)) boardMtimeMs = fs.statSync(boardPath).mtimeMs;
  } catch {}

  const activeWorkers = members.filter((m) => !m.killed && (m.phase === 'RUNNING' || m.phase === 'WORKING')).length;

  return {
    swarmId: swarmMeta?.swarm_id || path.basename(convDir),
    title: membersDoc?.title || plan?.goal?.title || '',
    createdAt: swarmMeta?.created_at || '',
    plan: plan || null,
    members,
    activeWorkers,
    totalWorkers: members.length,
    board: board.slice(-120),
    boardCount: board.length,
    boardMtimeMs,
  };
}

// --- Official Hook Dispatch Bridge (ConversationService) ---

export function registerDesktopBridge({ address, csrfToken, projectId = '', conversationId = '' }) {
  if (!address || !csrfToken) {
    throw new Error('缺少 address 或 csrfToken');
  }
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(String(address).trim())) {
    throw new Error('桥接地址仅允许本机回环地址');
  }
  if (String(projectId || '').trim() === 'default-cli-project') {
    return { ok: true, skipped: true, reason: 'cli_session_ignored' };
  }
  const data = {
    address: String(address).trim(),
    csrfToken: String(csrfToken).trim(),
    projectId: String(projectId || '').trim(),
    conversationId: String(conversationId || '').trim(),
    registeredAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(BRIDGE_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${BRIDGE_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, BRIDGE_FILE);
  convServiceCache.fetchedAt = 0;
  return { ok: true, registeredAt: data.registeredAt };
}

function readBridgeData() {
  return readJsonSafe(BRIDGE_FILE, null);
}

export function getDesktopBridgePort() {
  const bridge = readBridgeData();
  const addr = String(bridge?.address || '').trim();
  const m = addr.match(/:(\d+)$/);
  return m ? Number(m[1]) : 0;
}

async function callConversationService(bridge, method, body, timeoutMs = 3000) {
  const res = await fetch(`http://${bridge.address}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': bridge.csrfToken,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`ConversationService HTTP ${res.status}: ${txt.slice(0, 160)}`);
  }
  return res.json();
}

async function fetchConversationServiceMetaMap(force = false) {
  if (!force && Date.now() - convServiceCache.fetchedAt < 6000) {
    return convServiceCache;
  }
  const bridge = readBridgeData();
  if (!bridge) {
    convServiceCache = { map: new Map(), fetchedAt: Date.now(), online: false };
    return convServiceCache;
  }
  try {
    const map = new Map();
    let pageToken = '';
    for (let page = 0; page < 3; page++) {
      const payload = { pageSize: 100, includeArchived: true };
      if (pageToken) payload.pageToken = pageToken;
      const res = await callConversationService(bridge, 'ListConversations', payload, 2500);
      for (const c of res?.conversations || []) {
        map.set(c.id, {
          id: c.id,
          title: c.annotations?.title || c.state?.summary || '',
          summary: c.state?.summary || '',
          pinned: Boolean(c.annotations?.pinned),
          starred: Boolean(c.annotations?.starred),
          archived: Boolean(c.annotations?.archived),
          tags: c.annotations?.tags || c.metadata?.tags || [],
          runState: c.state?.runState || 'RUN_STATE_IDLE',
          createTime: c.metadata?.createTime || '',
          updateTime: c.state?.updateTime || '',
          projectId: c.metadata?.projectId || '',
          parentConversationId: c.metadata?.parentConversationId || '',
        });
      }
      pageToken = res?.nextPageToken || '';
      if (!pageToken) break;
    }
    convServiceCache = { map, fetchedAt: Date.now(), online: true };
    syncAnnotationsFromService(map);
  } catch {
    convServiceCache = { map: convServiceCache.map, fetchedAt: Date.now(), online: false };
  }
  return convServiceCache;
}

export async function listDesktopConversations(limit = 160, { includeArchived = false, searchQuery = '' } = {}) {
  if (!fs.existsSync(BRAIN_DIR)) return { conversations: [], projects: [], bridgeOnline: false };
  const [metaCache, sqlIdx] = await Promise.all([
    fetchConversationServiceMetaMap(false),
    Promise.resolve(loadSqliteIndex(false)),
  ]);
  const metaMap = metaCache.map;
  const annCache = loadAnnotationsCache();
  const btwIds = loadBtwSessionIds();
  const ftsMatches = searchQuery ? searchDesktopFts(searchQuery, 120) : null;

  // Collect all swarm worker child IDs across BOTH Desktop & CLI brain dirs so top-level list stays clean
  const swarmChildIds = new Set();
  for (const rootDir of [BRAIN_DIR, CLI_BRAIN_DIR]) {
    if (!fs.existsSync(rootDir)) continue;
    try {
      for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
        const mPath = path.join(rootDir, ent.name, '.system_generated', 'swarm', 'members.json');
        if (!fs.existsSync(mPath)) continue;
        const doc = readJsonSafe(mPath, null);
        for (const m of Object.values(doc?.members || {})) {
          if (m?.conversation_id && m.conversation_id !== ent.name) {
            swarmChildIds.add(m.conversation_id);
          }
        }
      }
    } catch {}
  }

  // Gather candidate directories from Desktop brain/ + any top-level Swarm coordinators in CLI brain/
  const candidateEntries = [];
  const seenIds = new Set();
  const collectFromRoot = (rootDir, sourceKind) => {
    if (!fs.existsSync(rootDir)) return;
    try {
      for (const d of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!d.isDirectory() || !UUID_RE.test(d.name)) continue;
        if (seenIds.has(d.name) || swarmChildIds.has(d.name) || btwIds.has(d.name)) continue;
        const dirPath = path.join(rootDir, d.name);
        const swarmDir = path.join(dirPath, '.system_generated', 'swarm');
        const hasSwarm = fs.existsSync(swarmDir);
        // For CLI brain/, include top-level Swarm coordinators (regular CLI sessions come from ACP /api/sessions)
        if (sourceKind === 'cli' && !hasSwarm) continue;
        const sqlRec = sqlIdx.summaryById.get(d.name);
        const meta = metaMap.get(d.name);
        // Filter out child subagents
        if (sqlRec && (sqlRec.nestingDepth > 0 || sqlRec.parentConversationId)) continue;
        if (meta && meta.parentConversationId) continue;
        const pid = meta?.projectId || sqlRec?.projectId || '';
        // Only skip default-cli-project if it is NOT a Swarm coordinator
        if (pid === 'default-cli-project' && !hasSwarm) continue;
        // Filter archived unless explicitly requested
        const cachedAnn = annCache[d.name];
        const isArchived = metaCache.online && meta
          ? Boolean(meta.archived)
          : (typeof cachedAnn?.archived === 'boolean' ? cachedAnn.archived : Boolean(sqlRec?.archivedFromDb));
        if (!includeArchived && isArchived) continue;
        seenIds.add(d.name);
        candidateEntries.push({ id: d.name, dirPath, swarmDir, hasSwarm, sourceKind, meta: meta || null, sqlRec: sqlRec || null });
      }
    } catch {}
  };

  collectFromRoot(BRAIN_DIR, 'desktop');
  collectFromRoot(CLI_BRAIN_DIR, 'cli');

  // Include freshly created desktop conversations whose brain/<id> directory has not materialized on disk yet
  prunePendingCreatedConvs();
  for (const [pidKey, pending] of pendingCreatedConvs.entries()) {
    if (seenIds.has(pidKey) || swarmChildIds.has(pidKey) || btwIds.has(pidKey)) continue;
    seenIds.add(pidKey);
    candidateEntries.push({
      id: pidKey,
      dirPath: path.join(BRAIN_DIR, pidKey),
      swarmDir: '',
      hasSwarm: false,
      sourceKind: 'desktop',
      meta: metaMap.get(pidKey) || null,
      sqlRec: sqlIdx.summaryById.get(pidKey) || null,
      pending,
    });
  }
  if (metaCache.online) {
    const recentCutoffMs = Date.now() - 15 * 60 * 1000;
    for (const [cid, meta] of metaMap.entries()) {
      if (seenIds.has(cid) || swarmChildIds.has(cid) || btwIds.has(cid)) continue;
      if (meta.parentConversationId || meta.projectId === 'default-cli-project') continue;
      if (!includeArchived && meta.archived) continue;
      const tMs = Math.max(parseValidMs(meta.updateTime), parseValidMs(meta.createTime));
      if (meta.runState !== 'RUN_STATE_RUNNING' && tMs < recentCutoffMs) continue;
      seenIds.add(cid);
      candidateEntries.push({
        id: cid,
        dirPath: path.join(BRAIN_DIR, cid),
        swarmDir: '',
        hasSwarm: false,
        sourceKind: 'desktop',
        meta,
        sqlRec: sqlIdx.summaryById.get(cid) || null,
        pending: pendingCreatedConvs.get(cid) || null,
      });
    }
  }

  let dirs = [];
  try {
    dirs = candidateEntries
      .map((entry) => {
        const { id, dirPath, swarmDir, hasSwarm, sourceKind, meta, sqlRec, pending } = entry;
        const transcriptPath = path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl');

        let mtimeMs = 0;
        let hasTranscript = false;
        let transcriptSize = 0;
        try {
          const st = fs.statSync(transcriptPath);
          mtimeMs = st.mtimeMs;
          hasTranscript = true;
          transcriptSize = st.size;
        } catch {}

        let swarmActivityMs = 0;
        let swarmMembersDoc = null;
        if (hasSwarm) {
          for (const fname of ['board.jsonl', 'members.json', 'plan.json']) {
            try {
              const fm = fs.statSync(path.join(swarmDir, fname)).mtimeMs;
              if (fm > swarmActivityMs) swarmActivityMs = fm;
              if (fm > mtimeMs) mtimeMs = fm;
            } catch {}
          }
          swarmMembersDoc = readJsonSafe(path.join(swarmDir, 'members.json'), {});
          for (const m of Object.values(swarmMembersDoc?.members || {})) {
            if (m.killed || !m.conversation_id || m.conversation_id === id) continue;
            const wb = resolveBrainDir(m.conversation_id);
            if (!wb) continue;
            try {
              const wm = fs.statSync(path.join(wb.dir, '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs;
              if (wm > swarmActivityMs) swarmActivityMs = wm;
              if (wm > mtimeMs) mtimeMs = wm;
            } catch {}
          }
        }

        // Include linked LAN handoff session's latest activity so continued desktop chats float to top
        const linkedLanId = getLinkedLanSession(id);
        let linkedActivityMs = 0;
        if (linkedLanId) {
          const lb = resolveBrainDir(linkedLanId);
          if (lb) {
            try {
              linkedActivityMs = fs.statSync(path.join(lb.dir, '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs;
              if (linkedActivityMs > mtimeMs) mtimeMs = linkedActivityMs;
            } catch {}
          }
        }

        for (const tStr of [meta?.updateTime, sqlRec?.lastModifiedTime, sqlRec?.lastUserInputTime, pending?.createdAt]) {
          const t = parseValidMs(tStr);
          if (t > mtimeMs) mtimeMs = t;
        }
        if (!mtimeMs) {
          try { mtimeMs = fs.statSync(dirPath).mtimeMs; } catch { mtimeMs = Date.now(); }
        }
        return {
          id,
          dirPath,
          transcriptPath,
          hasSwarm,
          sourceKind,
          swarmActivityMs,
          swarmMembersDoc,
          linkedLanId,
          linkedActivityMs,
          mtimeMs,
          hasTranscript,
          transcriptSize,
          meta,
          sqlRec,
          pending: pending || null,
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return { conversations: [], projects: [], bridgeOnline: metaCache.online };
  }

  const now = Date.now();
  const conversations = [];
  const grillCardsMap = loadGrillCardsMap();

  for (const d of dirs) {
    if (conversations.length >= limit && !searchQuery) break;

    const meta = d.meta;
    const sqlRec = d.sqlRec;
    const pending = d.pending;
    let projectId = meta?.projectId || sqlRec?.projectId || pending?.projectId || 'outside-of-project';
    const workspacePath = sqlRec?.workspacePath || sqlIdx.projectWorkspaceById.get(projectId) || pending?.workspacePath || '';
    // Map CLI swarms back to their real workspace project when workspacePath matches a Desktop project
    if (projectId === 'default-cli-project' && workspacePath) {
      const normWs = workspacePath.replace(/\/+$/, '');
      for (const [knownPid, knownWs] of sqlIdx.projectWorkspaceById.entries()) {
        if (knownPid === 'default-cli-project' || !knownWs) continue;
        if (normWs === knownWs.replace(/\/+$/, '') || normWs.startsWith(knownWs.replace(/\/+$/, '') + '/')) {
          projectId = knownPid;
          break;
        }
      }
    }
    const projectName = (projectId !== 'default-cli-project' ? sqlIdx.projectNameById.get(projectId) : '')
      || (workspacePath ? path.basename(workspacePath) : '')
      || (projectId === 'default-cli-project' ? '本地引擎' : projectId === 'outside-of-project' ? '未归属项目' : `项目 ${projectId.slice(0, 8)}`);

    let title = meta?.title || sqlRec?.title || pending?.title || '';
    let model = pending?.model || '';
    let createdAt = meta?.createTime || sqlRec?.lastUserInputTime || new Date(d.mtimeMs).toISOString();
    let lastUserInputTime = sqlRec?.lastUserInputTime || createdAt;
    let lastStatus = 'DONE';
    let swarmSummary = null;

    if (d.hasSwarm) {
      const membersDoc = d.swarmMembersDoc || readJsonSafe(path.join(d.dirPath, '.system_generated', 'swarm', 'members.json'), {});
      const planDoc = readJsonSafe(path.join(d.dirPath, '.system_generated', 'swarm', 'plan.json'), null);
      const mList = Object.values(membersDoc?.members || {});
      const activeWorkers = mList.filter((m) => !m.killed && (m.phase === 'RUNNING' || m.phase === 'WORKING')).length;
      const workerLatestMs = Math.max(d.swarmActivityMs || 0, d.mtimeMs || 0);
      const swarmTitle = membersDoc?.title || planDoc?.goal?.title || '';
      const swarmIsLive = (metaCache.online && meta?.runState === 'RUN_STATE_RUNNING')
        || sqlRec?.status === 'CASCADE_RUN_STATUS_RUNNING'
        || Boolean(sqlRec?.notFullyIdle)
        || (activeWorkers > 0 && (now - workerLatestMs) < 5 * 60 * 1000);
      swarmSummary = {
        totalWorkers: mList.length,
        activeWorkers: swarmIsLive ? Math.max(activeWorkers, 1) : 0,
        title: swarmTitle,
        isLive: swarmIsLive,
        source: d.sourceKind,
      };
      if (!title && swarmSummary.title) title = swarmSummary.title;
    }

    let hasPendingQuestion = false;
    if (d.hasTranscript) {
      const tailMeta = inspectTranscriptTail(d.transcriptPath, grillCardsMap);
      if (tailMeta.model) model = tailMeta.model;
      if (tailMeta.lastStatus) lastStatus = tailMeta.lastStatus;
      hasPendingQuestion = Boolean(tailMeta.hasPendingQuestion);

      if (!title || !model) {
        const head = readFirstLines(d.transcriptPath, 24576);
        for (const line of head) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line);
            if (!meta?.createTime && obj.created_at) createdAt = obj.created_at;
            if (!title && obj.type === 'USER_INPUT' && obj.content) {
              const req = extractUserRequest(obj.content);
              if (req && !req.startsWith('[Message]')) title = req.replace(/\s+/g, ' ').slice(0, 72);
            }
            if (!model && obj.model) model = obj.model;
            if (title && model) break;
          } catch {}
        }
      }
    }

    const artifacts = listArtifactsInDir(d.dirPath);
    if (!title && artifacts.length > 0) title = artifacts[0].name;
    const finalTitle = title || `桌面会话 ${d.id.slice(0, 8)}`;

    const cachedAnn = annCache[d.id] || {};
    const rawCandidateTitle = (cachedAnn.titleManual && cachedAnn.title)
      || (metaCache.online && meta?.title)
      || cachedAnn.title
      || finalTitle;
    const displayTitle = translatePrismTitle(rawCandidateTitle);

    // Apply full-text search filter when searchQuery is provided (match BOTH translated Chinese & original English!)
    let matchSnippet = '';
    if (searchQuery) {
      const qLower = searchQuery.toLowerCase();
      const hitFts = ftsMatches?.has(d.id);
      const hitLocal = displayTitle.toLowerCase().includes(qLower)
        || rawCandidateTitle.toLowerCase().includes(qLower)
        || finalTitle.toLowerCase().includes(qLower)
        || projectName.toLowerCase().includes(qLower)
        || workspacePath.toLowerCase().includes(qLower)
        || (sqlRec?.preview || '').toLowerCase().includes(qLower);
      if (!hitFts && !hitLocal) continue;
      matchSnippet = ftsMatches?.get(d.id) || '';
    }

    const hasServiceRunState = Boolean(metaCache.online && meta && meta.runState);
    const isRunningFromService = hasServiceRunState && meta.runState === 'RUN_STATE_RUNNING';
    const isRecentWrite = (now - d.mtimeMs) < 3 * 60 * 1000;
    const isVeryRecentWrite = (now - d.mtimeMs) < 20 * 1000;
    const isActive = hasServiceRunState
      ? (isRunningFromService || Boolean(swarmSummary?.isLive))
      : (Boolean(swarmSummary?.isLive)
        || (isRecentWrite && (
          sqlRec?.status === 'CASCADE_RUN_STATUS_RUNNING'
          || isVeryRecentWrite
          || lastStatus === 'RUNNING'
          || lastStatus === 'PENDING'
        )));
    const attentionState = isActive
      ? 'running'
      : hasPendingQuestion
        ? 'awaiting_confirm'
        : 'idle';

    const pinned = metaCache.online && meta ? Boolean(meta.pinned) : Boolean(cachedAnn.pinned);
    const starred = metaCache.online && meta ? Boolean(meta.starred) : Boolean(cachedAnn.starred);
    const archived = metaCache.online && meta
      ? Boolean(meta.archived)
      : (typeof cachedAnn.archived === 'boolean' ? cachedAnn.archived : Boolean(sqlRec?.archivedFromDb));

    const subagentCount = (sqlIdx.childrenByParent.get(d.id) || []).length;
    const linkedLanSessionId = d.linkedLanId || getLinkedLanSession(d.id);
    const lastActivityIso = new Date(d.mtimeMs).toISOString();

    conversations.push({
      id: d.id,
      kind: 'desktop',
      title: displayTitle,
      originalTitle: rawCandidateTitle !== displayTitle ? rawCandidateTitle : '',
      preview: sqlRec?.preview || '',
      matchSnippet,
      model,
      projectId,
      projectName,
      workspacePath,
      stepCount: sqlRec?.stepCount || 0,
      createdAt,
      updatedAt: lastActivityIso,
      lastActivityAt: lastActivityIso,
      lastUserInputTime,
      isActive,
      hasPendingQuestion,
      attentionState,
      runState: isActive ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
      pinned,
      starred,
      archived,
      hasSwarm: d.hasSwarm,
      swarmSummary,
      swarmSource: d.sourceKind,
      subagentCount,
      linkedLanSessionId,
      hasTranscript: d.hasTranscript,
      transcriptSize: d.transcriptSize,
      artifactsCount: artifacts.length,
    });
  }

  // Build project summary directory
  const projMap = new Map();
  for (const c of conversations) {
    if (!projMap.has(c.projectId)) {
      projMap.set(c.projectId, {
        id: c.projectId,
        name: c.projectName,
        workspacePath: c.workspacePath,
        count: 0,
        activeCount: 0,
        latestUpdatedAt: c.updatedAt,
      });
    }
    const p = projMap.get(c.projectId);
    p.count += 1;
    if (c.isActive) p.activeCount += 1;
    if (Date.parse(c.updatedAt) > Date.parse(p.latestUpdatedAt)) {
      p.latestUpdatedAt = c.updatedAt;
    }
    if (!p.workspacePath && c.workspacePath) p.workspacePath = c.workspacePath;
  }

  const projects = [...projMap.values()].sort((a, b) => {
    if (a.id === 'outside-of-project') return 1;
    if (b.id === 'outside-of-project') return -1;
    return Date.parse(b.latestUpdatedAt) - Date.parse(a.latestUpdatedAt);
  });

  return {
    conversations: conversations.slice(0, limit),
    projects,
    bridgeOnline: metaCache.online,
  };
}

function loadFullLineMap(fullPath) {
  const map = new Map();
  if (!fs.existsSync(fullPath)) return map;
  try {
    const st = fs.statSync(fullPath);
    if (st.size > 20 * 1024 * 1024) return map;
    const lines = fs.readFileSync(fullPath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (typeof obj.step_index === 'number') {
          map.set(obj.step_index, obj);
        }
      } catch {}
    }
  } catch {}
  return map;
}

export async function getDesktopConversation(convId) {
  if (!UUID_RE.test(String(convId || ''))) {
    throw new Error('无效的桌面会话 ID');
  }
  prunePendingCreatedConvs();
  const pending = pendingCreatedConvs.get(convId) || null;
  const resolved = resolveBrainDir(convId);

  const [metaCache, sqlIdx] = await Promise.all([
    fetchConversationServiceMetaMap(false),
    Promise.resolve(loadSqliteIndex(false)),
  ]);
  const meta = metaCache.map.get(convId) || null;
  const sqlRec = sqlIdx.summaryById.get(convId) || null;

  if (!resolved) {
    if (!pending && !meta && !sqlRec) {
      throw new Error('会话目录不存在');
    }
    const projectId = meta?.projectId || sqlRec?.projectId || pending?.projectId || 'outside-of-project';
    const workspacePath = sqlRec?.workspacePath || sqlIdx.projectWorkspaceById.get(projectId) || pending?.workspacePath || '';
    const projectName = sqlIdx.projectNameById.get(projectId)
      || pending?.projectName
      || (workspacePath ? path.basename(workspacePath) : '')
      || (projectId === 'outside-of-project' ? '未归属项目' : `项目 ${projectId.slice(0, 8)}`);
    const rawTitle = meta?.title || sqlRec?.title || pending?.title || `桌面会话 ${convId.slice(0, 8)}`;
    const resolvedTitle = translatePrismTitle(rawTitle);
    const createdAt = meta?.createTime || pending?.createdAt || new Date().toISOString();
    const updatedAt = meta?.updateTime || createdAt;
    const isActive = meta ? meta.runState === 'RUN_STATE_RUNNING' : true;
    const seedItems = pending?.promptText
      ? [{
        id: `d_seed_${convId}`,
        type: 'user',
        text: pending.promptText,
        ts: Date.parse(createdAt) || Date.now(),
        source: 'desktop',
      }]
      : [];
    return {
      id: convId,
      title: resolvedTitle,
      originalTitle: rawTitle !== resolvedTitle ? rawTitle : '',
      model: pending?.model || '',
      projectId,
      projectName,
      workspacePath,
      stepCount: seedItems.length,
      createdAt,
      updatedAt,
      lastUserInputTime: createdAt,
      isActive,
      hasPendingQuestion: false,
      attentionState: isActive ? 'running' : 'idle',
      pinned: Boolean(meta?.pinned),
      starred: Boolean(meta?.starred),
      archived: Boolean(meta?.archived),
      parentConversationId: meta?.parentConversationId || '',
      linkedLanSessionId: getLinkedLanSession(convId),
      tokens: { input: 0, output: 0, cacheRead: 0 },
      steps: [],
      artifacts: [],
      subagents: [],
      swarm: null,
      items: seedItems,
    };
  }
  const convDir = resolved.dir;

  const projectId = meta?.projectId || sqlRec?.projectId || 'outside-of-project';
  const workspacePath = sqlRec?.workspacePath || sqlIdx.projectWorkspaceById.get(projectId) || '';
  const projectName = sqlIdx.projectNameById.get(projectId)
    || (workspacePath ? path.basename(workspacePath) : '')
    || (projectId === 'outside-of-project' ? '未归属项目' : `项目 ${projectId.slice(0, 8)}`);

  const transcriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
  const fullTranscriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  const artifacts = listArtifactsInDir(convDir);
  const swarm = getSwarmInfo(convDir);

  const items = [];
  let title = meta?.title || sqlRec?.title || swarm?.title || '';
  let model = '';
  let updatedAt = meta?.updateTime || sqlRec?.lastModifiedTime || new Date().toISOString();
  const hasServiceRunState = Boolean(metaCache.online && meta && meta.runState);
  let isActive = hasServiceRunState
    ? meta.runState === 'RUN_STATE_RUNNING'
    : (sqlRec?.status === 'CASCADE_RUN_STATUS_RUNNING');
  let totalTokens = { input: 0, output: 0, cacheRead: 0 };
  let latestSteps = [];

  const discoveredSubagents = new Map(); // id -> { id, title, role, status, stepCount, model, updatedAt, kind }

  // Seed subagents from SQLite parent_conversation_id index
  for (const child of sqlIdx.childrenByParent.get(convId) || []) {
    if (!resolveBrainDir(child.id)) continue;
    discoveredSubagents.set(child.id, {
      id: child.id,
      title: child.title || child.agentName || `子智能体 ${child.id.slice(0, 8)}`,
      role: child.agentName || 'subagent',
      status: child.status === 'CASCADE_RUN_STATUS_RUNNING' || child.notFullyIdle ? 'running' : 'completed',
      stepCount: child.stepCount || 0,
      model: '',
      updatedAt: child.lastModifiedTime || '',
      kind: 'subagent',
    });
  }

  // Determine whether this Swarm is truly live right now (not stale historical RUNNING flags)
  if (swarm) {
    let latestSwarmMs = swarm.boardMtimeMs || 0;
    const swDir = path.join(convDir, '.system_generated', 'swarm');
    for (const fn of ['members.json', 'plan.json', 'swarm.json']) {
      try {
        const fm = fs.statSync(path.join(swDir, fn)).mtimeMs;
        if (fm > latestSwarmMs) latestSwarmMs = fm;
      } catch {}
    }
    for (const m of swarm.members || []) {
      if (m.killed || !m.conversationId || m.conversationId === convId) continue;
      const wb = resolveBrainDir(m.conversationId);
      if (!wb) continue;
      try {
        const wm = fs.statSync(path.join(wb.dir, '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs;
        if (wm > latestSwarmMs) latestSwarmMs = wm;
      } catch {}
    }
    const swarmIsLive = Boolean(isActive)
      || Boolean(sqlRec?.notFullyIdle)
      || (swarm.activeWorkers > 0 && (Date.now() - latestSwarmMs) < 5 * 60 * 1000);
    swarm.isLive = swarmIsLive;
    if (!swarmIsLive) {
      swarm.activeWorkers = 0;
      for (const m of swarm.members || []) {
        if (!m.killed && (m.phase === 'RUNNING' || m.phase === 'WORKING')) {
          m.phase = 'FINISHED';
        }
      }
    }
  }

  // Seed Swarm members into unified subagents list too
  if (swarm?.members) {
    for (const m of swarm.members) {
      if (!m.conversationId || m.conversationId === convId) continue;
      if (!resolveBrainDir(m.conversationId)) continue;
      const existing = discoveredSubagents.get(m.conversationId);
      const isWorkerLive = Boolean(swarm.isLive) && !m.killed && (m.phase === 'RUNNING' || m.phase === 'WORKING');
      discoveredSubagents.set(m.conversationId, {
        id: m.conversationId,
        title: m.name,
        role: m.task || m.role || 'swarm-worker',
        status: isWorkerLive ? 'running' : (m.killed || !swarm.isLive) ? 'completed' : 'waiting',
        stepCount: existing?.stepCount || sqlIdx.summaryById.get(m.conversationId)?.stepCount || 0,
        model: m.model || '',
        updatedAt: existing?.updatedAt || '',
        kind: 'swarm',
      });
    }
  }

  if (fs.existsSync(transcriptPath)) {
    const st = fs.statSync(transcriptPath);
    if (st.mtimeMs > Date.parse(updatedAt || 0)) updatedAt = st.mtime.toISOString();
    if (!hasServiceRunState && (Date.now() - st.mtimeMs) < 20 * 1000) isActive = true;

    let rawText = '';
    if (st.size <= 3 * 1024 * 1024) {
      rawText = fs.readFileSync(transcriptPath, 'utf8');
    } else {
      const len = Math.min(st.size, 2 * 1024 * 1024);
      let fd = null;
      let chunkBuf = Buffer.alloc(0);
      try {
        fd = fs.openSync(transcriptPath, 'r');
        const buf = Buffer.alloc(len);
        const bytesRead = fs.readSync(fd, buf, 0, len, st.size - len);
        chunkBuf = buf.subarray(0, bytesRead);
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
      }
      const text = chunkBuf.toString('utf8');
      const nl = text.indexOf('\n');
      rawText = nl >= 0 ? text.slice(nl + 1) : text;
    }

    const parsedSteps = [];
    let needsFull = false;
    let prevHadAskQuestion = false;
    for (const line of rawText.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        parsedSteps.push(obj);
        const trunc = Array.isArray(obj.truncated_fields) ? obj.truncated_fields : [];
        if (obj.type === 'PLANNER_RESPONSE') {
          const hasAsk = Array.isArray(obj.tool_calls) && obj.tool_calls.some((tc) => isQuestionToolName(tc?.name, tc?.args));
          if (trunc.includes('content') || trunc.includes('tool_calls')) {
            needsFull = true;
          }
          prevHadAskQuestion = hasAsk;
        } else if (obj.type === 'GENERIC' && prevHadAskQuestion) {
          if (trunc.includes('content')) needsFull = true;
        } else {
          prevHadAskQuestion = false;
        }
      } catch {}
    }

    const fullMap = needsFull ? loadFullLineMap(fullTranscriptPath) : new Map();

    const subagentIdsByStep = new Map();
    const usedSubagentSteps = new Set();
    for (let i = 0; i < parsedSteps.length; i++) {
      const step = parsedSteps[i];
      if (step.type === 'GENERIC' && typeof step.content === 'string') {
        const m = step.content.match(/conversationId["']?\s*[:=]\s*["']?([0-9a-f-]{36})/i)
          || step.content.match(/conversation_id["']?\s*[:=]\s*["']?([0-9a-f-]{36})/i);
        if (m) subagentIdsByStep.set(step.step_index, m[1]);
      }
    }

    let pendingToolQueue = [];
    for (let i = 0; i < parsedSteps.length; i++) {
      const rawObj = parsedSteps[i];
      const fullObj = fullMap.get(rawObj.step_index);
      const obj = fullObj || rawObj;
      if (obj.model) model = obj.model;

      const ts = Date.parse(obj.created_at || 0) || Date.now();

      if (obj.type === 'USER_INPUT' && obj.content) {
        pendingToolQueue = [];
        const text = extractUserRequest(obj.content);
        if (!text) continue;
        if (!title && !text.startsWith('[Message]')) title = text.replace(/\s+/g, ' ').slice(0, 72);
        items.push({ id: `d_u_${obj.step_index}`, type: 'user', text, ts });
      } else if (obj.type === 'GENERIC' && obj.content && pendingToolQueue.length > 0) {
        if (!parseDesktopQuestionResult(obj.content)) {
          const targetTool = pendingToolQueue.shift();
          const cleanedOut = cleanGenericToolOutput(obj.content);
          if (targetTool && cleanedOut) {
            targetTool.output = cleanedOut;
          }
        }
      } else if (obj.type === 'PLANNER_RESPONSE') {
        pendingToolQueue = [];
        if (obj.input_tokens) totalTokens.input = obj.input_tokens;
        if (obj.output_tokens) totalTokens.output += obj.output_tokens;
        if (obj.cache_read_tokens) totalTokens.cacheRead = obj.cache_read_tokens;

        if (obj.thinking) {
          items.push({ id: `d_th_${obj.step_index}`, type: 'thought', text: String(obj.thinking).slice(0, 12000), ts });
        }

        const askQuestionCalls = [];

        if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
          for (let j = 0; j < obj.tool_calls.length; j++) {
            const tc = obj.tool_calls[j];
            if (isQuestionToolName(tc.name, tc.args)) {
              const parsedQs = parseAskQuestionPayload(tc.args, null);
              if (parsedQs.length > 0) {
                askQuestionCalls.push({ j, toolName: tc.name, questions: parsedQs });
                continue;
              }
            }
            if (tc.name === 'update_steps' && tc.args) {
              const rawSteps = tc.args.steps ?? (typeof tc.args === 'string' ? (() => { try { return JSON.parse(tc.args)?.steps; } catch { return null; } })() : null);
              const parsedStepsList = normalizeDesktopSteps(rawSteps);
              if (parsedStepsList.length > 0) {
                latestSteps = parsedStepsList;
              }
            }
            let subagentConvId = '';
            if (tc.name === 'invoke_subagent') {
              for (let k = 1; k <= 8 && i + k < parsedSteps.length; k++) {
                const candidateStepIdx = parsedSteps[i + k].step_index;
                if (usedSubagentSteps.has(candidateStepIdx)) continue;
                const sid = subagentIdsByStep.get(candidateStepIdx);
                if (sid && resolveBrainDir(sid)) {
                  usedSubagentSteps.add(candidateStepIdx);
                  subagentConvId = sid;
                  const roleLabel = unquoteArg(tc.args?.Role) || unquoteArg(tc.args?.TypeName) || '子智能体';
                  const existing = discoveredSubagents.get(sid);
                  discoveredSubagents.set(sid, {
                    id: sid,
                    title: roleLabel,
                    role: String(unquoteArg(tc.args?.Prompt) || existing?.role || '').slice(0, 90),
                    status: existing?.status || 'completed',
                    stepCount: existing?.stepCount || sqlIdx.summaryById.get(sid)?.stepCount || 0,
                    model: unquoteArg(tc.args?.Model) || existing?.model || '',
                    updatedAt: existing?.updatedAt || new Date(ts).toISOString(),
                    kind: 'subagent',
                  });
                  break;
                }
              }
            }
            const toolItem = {
              id: `d_tc_${obj.step_index}_${j}`,
              type: 'tool',
              name: tc.name || 'tool',
              title: translatePrismTool(buildToolSummaryTitle(tc)),
              status: 'completed',
              args: tc.args || null,
              output: '',
              subagentConvId,
              ts,
            };
            items.push(toolItem);
            pendingToolQueue.push(toolItem);
          }
        }

        const replyText = obj.content || obj.response || '';
        if (typeof replyText === 'string' && replyText.trim()) {
          items.push({
            id: `d_a_${obj.step_index}`,
            type: 'assistant',
            text: replyText,
            model: obj.model || '',
            ts,
          });
        }

        // Emit ask_question cards right after any intro assistant message so options are immediately visible
        if (askQuestionCalls.length > 0) {
          let qResult = null;
          let hasSubsequentTurn = false;
          for (let k = i + 1; k < parsedSteps.length; k++) {
            const rawNext = parsedSteps[k];
            const nextObj = fullMap.get(rawNext.step_index) || rawNext;
            if (nextObj.type === 'GENERIC') {
              const parsedRes = parseDesktopQuestionResult(nextObj.content || '');
              if (parsedRes) {
                qResult = parsedRes;
                break;
              }
            } else if (nextObj.type === 'PLANNER_RESPONSE' || nextObj.type === 'USER_INPUT') {
              hasSubsequentTurn = true;
              break;
            }
          }
          const grillCardsMap = loadGrillCardsMap();
          for (const aq of askQuestionCalls) {
            let finalStatus = qResult?.status || (hasSubsequentTurn ? 'answered' : 'pending');
            let finalAnswers = qResult?.answers || [];

            // Match persisted grill_ask submission from ~/.config/antigravity-workbench/grill-cards.json
            if (!qResult && aq.toolName && aq.toolName !== 'ask_question') {
              const q0 = aq.questions[0];
              let matchedCard = q0?.cardId ? grillCardsMap[q0.cardId] : null;
              if (!matchedCard && q0?.question) {
                const allCards = Object.values(grillCardsMap);
                matchedCard = allCards.find((c) => c && c.question === q0.question && c.status === 'answered')
                  || allCards.find((c) => c && c.question === q0.question)
                  || null;
              }
              if (matchedCard && matchedCard.status === 'answered') {
                finalStatus = 'answered';
                finalAnswers = [matchedCard.answerSummary || ''];
              }
            }

            items.push({
              id: `d_q_${obj.step_index}_${aq.j}`,
              type: 'question',
              source: 'desktop',
              status: finalStatus,
              questions: aq.questions,
              answers: finalAnswers,
              ts,
            });
          }
        }
      }
    }
  }

  if (items.length === 0 && pending?.promptText) {
    items.push({
      id: `d_seed_${convId}`,
      type: 'user',
      text: pending.promptText,
      ts: Date.parse(pending.createdAt || 0) || Date.now(),
      source: 'desktop',
    });
    if (!model && pending.model) model = pending.model;
    if (!title && pending.title) title = pending.title;
    isActive = true;
  } else if (items.length > 0 && pending) {
    pendingCreatedConvs.delete(convId);
  }

  const annCache = loadAnnotationsCache();
  const cachedAnn = annCache[convId] || {};
  const pinned = metaCache.online && meta ? Boolean(meta.pinned) : Boolean(cachedAnn.pinned);
  const starred = metaCache.online && meta ? Boolean(meta.starred) : Boolean(cachedAnn.starred);
  const archived = metaCache.online && meta
    ? Boolean(meta.archived)
    : (typeof cachedAnn.archived === 'boolean' ? cachedAnn.archived : Boolean(sqlRec?.archivedFromDb));
  const rawResolvedTitle = (cachedAnn.titleManual && cachedAnn.title)
    || (metaCache.online && meta?.title)
    || cachedAnn.title
    || title
    || `桌面会话 ${convId.slice(0, 8)}`;
  const resolvedTitle = translatePrismTitle(rawResolvedTitle);

  let hasPendingQuestion = false;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].type === 'user') break;
    if (items[i].type === 'question') {
      hasPendingQuestion = items[i].status === 'pending';
      break;
    }
  }
  const effectiveActive = Boolean(isActive || swarm?.isLive);
  const attentionState = effectiveActive
    ? 'running'
    : hasPendingQuestion
      ? 'awaiting_confirm'
      : 'idle';

  return {
    id: convId,
    title: resolvedTitle,
    originalTitle: rawResolvedTitle !== resolvedTitle ? rawResolvedTitle : '',
    model,
    projectId,
    projectName,
    workspacePath,
    stepCount: sqlRec?.stepCount || items.length,
    createdAt: meta?.createTime || sqlRec?.lastUserInputTime || updatedAt,
    updatedAt,
    lastUserInputTime: sqlRec?.lastUserInputTime || updatedAt,
    isActive: effectiveActive,
    hasPendingQuestion,
    attentionState,
    pinned,
    starred,
    archived,
    parentConversationId: meta?.parentConversationId || sqlRec?.parentConversationId || '',
    linkedLanSessionId: getLinkedLanSession(convId),
    tokens: totalTokens,
    steps: latestSteps,
    artifacts,
    subagents: [...discoveredSubagents.values()],
    swarm,
    items: items.slice(-320),
  };
}

export function resolveDesktopArtifact(convId, relPath) {
  if (!UUID_RE.test(String(convId || ''))) {
    throw new Error('无效的桌面会话 ID');
  }
  const resolved = resolveBrainDir(convId);
  if (!resolved) {
    throw new Error('会话目录不存在');
  }
  const baseDir = path.resolve(resolved.dir);
  const full = path.resolve(baseDir, String(relPath || ''));
  if (!full.startsWith(baseDir + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    throw new Error('产物文件不存在');
  }
  return full;
}

export async function buildHandoffPrompt(convId, userFollowUp = '') {
  const conv = await getDesktopConversation(convId);
  const recent = conv.items
    .filter((it) => it.type === 'user' || it.type === 'assistant' || it.type === 'question')
    .slice(-10)
    .map((it) => {
      if (it.type === 'question') {
        const lines = (it.questions || []).map((q, idx) => {
          const opts = (q.options || []).map((o) => `  - [${o.index}] ${o.raw}`).join('\n');
          const ans = it.answers?.[idx] ? `\n  （已选：${it.answers[idx]}）` : '';
          return `Q${idx + 1}: ${q.question}${q.isMultiSelect ? '（可多选）' : ''}\n${opts}${ans}`;
        }).join('\n');
        return `### Antigravity 确认题\n${lines}`;
      }
      const role = it.type === 'user' ? '用户' : 'Antigravity';
      const body = String(it.text || '').trim().slice(0, 1500);
      return `### ${role}\n${body}`;
    })
    .join('\n\n');

  const artLines = conv.artifacts.slice(0, 12).map((a) => `- ${a.name}: \`${a.absPath}\``).join('\n');

  const prompt = [
    `请接续我在桌面端 Antigravity 的会话上下文（原会话 ID: \`${conv.id}\`，项目：${conv.projectName}，标题：${conv.title}）。`,
    '',
    '## 最近对话摘要',
    recent || '（无文本消息记录）',
    artLines ? `\n## 相关产物\n${artLines}` : '',
    '',
    userFollowUp
      ? `## 我的最新指令\n${userFollowUp}`
      : '请先简短确认已理解上下文与当前进度，等待我的下一步指令。',
  ].filter(Boolean).join('\n');

  return { prompt, workspacePath: conv.workspacePath || '' };
}

export async function buildBtwContextFromDesktop(convId, linkedSession = null) {
  const conv = await getDesktopConversation(convId);
  const combined = [
    ...(conv.items || []),
    ...(linkedSession?.items || []),
  ];
  const recent = combined
    .filter((it) => (it.type === 'user' || it.type === 'assistant') && !it.isQuestionEcho && String(it.text || '').trim())
    .slice(-10)
    .map((it) => {
      const role = it.type === 'user' ? '用户' : 'Antigravity';
      const body = String(it.text || '').trim().slice(0, 1200);
      return `### ${role}\n${body}`;
    })
    .join('\n\n');

  const contextText = [
    `当前会话标题：${conv.title}`,
    conv.projectName ? `所属项目：${conv.projectName}` : '',
    conv.workspacePath ? `工作目录：${conv.workspacePath}` : '',
    '',
    '## 最近对话上下文',
    recent || '（暂无历史文本）',
  ].filter(Boolean).join('\n');

  return {
    contextText,
    cwd: conv.workspacePath || '',
    title: conv.title,
  };
}

export async function getDesktopBridgeStatus() {
  const bridge = readBridgeData();
  if (!bridge) {
    return { configured: false, online: false, reason: '尚未登记桌面端桥接' };
  }
  try {
    const res = await callConversationService(bridge, 'ListConversations', { pageSize: 15 });
    return {
      configured: true,
      online: true,
      registeredAt: bridge.registeredAt,
      defaultProjectId: bridge.projectId || '',
      liveConversations: (res?.conversations || []).map((c) => ({
        id: c.id,
        title: c.annotations?.title || c.state?.summary || c.id.slice(0, 8),
        runState: c.state?.runState || 'RUN_STATE_IDLE',
        updateTime: c.state?.updateTime || '',
      })),
    };
  } catch (err) {
    return {
      configured: true,
      online: false,
      registeredAt: bridge.registeredAt,
      reason: `桌面端未运行或已重启（${err.message}）`,
    };
  }
}

function mapModelToDispatchTier(model = 'pro') {
  const raw = String(model || 'pro').trim();
  if (raw === 'flash_lite') return 'flash_lite';
  if (/hydrogen|flash/i.test(raw)) return 'flash';
  return 'pro';
}

export async function dispatchToDesktop({
  title = '',
  model = 'pro',
  thoughtLevel = '',
  prompt = '',
  projectId = '',
  cwd = '',
  attachments = [],
  fromConversationId = '',
}) {
  const bridge = readBridgeData();
  if (!bridge) {
    return { ok: false, online: false, error: '桌面端派单桥接尚未登记，请改用内网 agy 会话。' };
  }
  let text = String(prompt || '').trim();
  if (!text && (!Array.isArray(attachments) || attachments.length === 0)) {
    return { ok: false, online: true, error: '请输入要派发给桌面端的任务内容' };
  }

  let effectiveProjectId = String(projectId || '').trim();
  let effectiveCwd = String(cwd || '').trim();
  let effectiveTitle = String(title || '').trim();

  // If continuing an existing desktop conversation via dispatch, automatically package context
  if (fromConversationId && UUID_RE.test(String(fromConversationId))) {
    try {
      const built = await buildHandoffPrompt(fromConversationId, text);
      if (built?.prompt) text = built.prompt;
      if (!effectiveCwd && built?.workspacePath) effectiveCwd = built.workspacePath;
      const srcConv = await getDesktopConversation(fromConversationId).catch(() => null);
      if (srcConv) {
        if (!effectiveProjectId && srcConv.projectId) effectiveProjectId = srcConv.projectId;
        if (!effectiveTitle && srcConv.title) effectiveTitle = `${srcConv.title}（续）`;
      }
    } catch {}
  }

  // Append uploaded attachment paths so Desktop Agent can inspect images/files directly
  if (Array.isArray(attachments) && attachments.length > 0) {
    const attLines = attachments
      .map((a) => a?.savedPath || a?.absPath || a?.path || '')
      .filter(Boolean)
      .map((p) => `- ${p}`);
    if (attLines.length > 0) {
      text = `${text}${text ? '\n\n' : ''}附带本地文件（可直接读取）：\n${attLines.join('\n')}`;
    }
  }

  // Resolve target desktop project from explicit projectId or cwd
  const resolvedProj = resolveDesktopProjectForPath(effectiveCwd, effectiveProjectId);
  let targetProjectId = '';
  if (resolvedProj.matched && resolvedProj.projectId && resolvedProj.projectId !== 'outside-of-project') {
    targetProjectId = resolvedProj.projectId;
  } else if (!effectiveCwd && !effectiveProjectId && bridge.projectId && bridge.projectId !== 'default-cli-project') {
    targetProjectId = bridge.projectId;
  }

  // If user chose an unmapped local folder and forced desktop sync, include workspace hint cleanly
  if (!resolvedProj.matched && effectiveCwd && !fromConversationId) {
    text = `[目标工作目录: ${effectiveCwd}]\n\n${text}`;
  }

  const rawModel = String(model || 'pro').trim();
  const tierFallback = mapModelToDispatchTier(rawModel);
  const candidateModels = [];
  if (rawModel) {
    if (thoughtLevel && !/orchestrator/i.test(rawModel) && !['pro', 'flash', 'flash_lite'].includes(rawModel) && !/-(low|medium|high|xhigh)$/i.test(rawModel)) {
      candidateModels.push(`${rawModel}-${thoughtLevel}`);
    }
    candidateModels.push(rawModel);
  }
  if (!candidateModels.includes(tierFallback)) candidateModels.push(tierFallback);

  let res = null;
  let usedModel = candidateModels[0] || 'pro';
  let lastErr = null;
  for (const candModel of candidateModels) {
    const payload = {
      model: candModel,
      prompt: [{ text }],
      tags: ['antigravity-lan'],
    };
    if (effectiveTitle) payload.title = effectiveTitle;
    if (targetProjectId) payload.projectId = targetProjectId;
    try {
      res = await callConversationService(bridge, 'CreateConversation', payload, 6000);
      usedModel = candModel;
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      // Only retry with fallback model if error looks like HTTP 400 / invalid argument (not offline/network error)
      if (!/HTTP 400|invalid|model|argument/i.test(String(err?.message || ''))) {
        break;
      }
    }
  }

  if (lastErr || !res) {
    return { ok: false, online: false, error: `桌面端当前离线或令牌已刷新：${lastErr?.message || '创建失败'}` };
  }

  convServiceCache.fetchedAt = 0;
  const conv = res?.conversation || res || {};
  const newId = String(conv.id || '').trim();
  const finalProjectId = conv?.metadata?.projectId || targetProjectId || 'outside-of-project';
  const finalProjInfo = resolveDesktopProjectForPath(effectiveCwd, finalProjectId);
  const provisionalTitle = effectiveTitle || String(prompt || '').trim().replace(/\s+/g, ' ').slice(0, 60) || '新建桌面任务';
  if (newId && UUID_RE.test(newId)) {
    pendingCreatedConvs.set(newId, {
      id: newId,
      title: provisionalTitle,
      model: usedModel,
      projectId: finalProjectId,
      projectName: finalProjInfo.projectName || (effectiveCwd ? path.basename(effectiveCwd) : '未归属项目'),
      workspacePath: finalProjInfo.workspacePath || effectiveCwd || '',
      promptText: String(prompt || '').trim() || text,
      createdAt: conv?.metadata?.createTime || new Date().toISOString(),
      expiresAt: Date.now() + 90 * 1000,
    });
  }
  return {
    ok: true,
    online: true,
    id: newId,
    conversation: conv,
    model: usedModel,
    projectId: finalProjectId,
    projectName: finalProjInfo.projectName || '',
    workspacePath: finalProjInfo.workspacePath || effectiveCwd || '',
  };
}

export async function updateDesktopConversation(convId, annotations, opts = {}) {
  // Always persist locally so pin/star/rename/archive work 100% reliably even when desktop bridge is offline
  const localSaved = upsertAnnotation(convId, annotations, opts);
  const bridge = readBridgeData();
  let syncedToDesktop = false;
  if (bridge && UUID_RE.test(String(convId || ''))) {
    try {
      await callConversationService(bridge, 'UpdateConversation', {
        conversationId: convId,
        annotations,
      }, 3500);
      convServiceCache.fetchedAt = 0;
      syncedToDesktop = true;
    } catch {
      syncedToDesktop = false;
    }
  }
  return { ok: true, syncedToDesktop, annotations: localSaved };
}

export function createDesktopWatcher(onChange, { hasClients = null, maxWatched = 32 } = {}) {
  const watchedIds = new Map();
  let timer = null;

  function computeSig(convId) {
    const resolved = resolveBrainDir(convId);
    const dir = resolved ? resolved.dir : path.join(BRAIN_DIR, convId);
    const tp = path.join(dir, '.system_generated', 'logs', 'transcript.jsonl');
    const bp = path.join(dir, '.system_generated', 'swarm', 'board.jsonl');
    const mp = path.join(dir, '.system_generated', 'swarm', 'members.json');
    let sig = resolved ? 'dir|' : 'pending|';
    for (const f of [tp, bp, mp]) {
      try {
        const st = fs.statSync(f);
        sig += `${st.size}:${Math.floor(st.mtimeMs)}|`;
      } catch {
        sig += '0|';
      }
    }
    return sig;
  }

  function watch(convId) {
    if (!UUID_RE.test(String(convId || ''))) return;
    if (watchedIds.has(convId)) {
      const existing = watchedIds.get(convId);
      existing.watchedAt = Date.now();
      watchedIds.delete(convId);
      watchedIds.set(convId, existing);
    } else {
      while (watchedIds.size >= maxWatched) {
        const oldestKey = watchedIds.keys().next().value;
        if (oldestKey === undefined) break;
        watchedIds.delete(oldestKey);
      }
      watchedIds.set(convId, { sig: computeSig(convId), watchedAt: Date.now() });
    }
    ensureLoop();
  }

  function unwatch(convId) {
    watchedIds.delete(convId);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function ensureLoop() {
    if (timer) return;
    timer = setInterval(() => {
      if (typeof hasClients === 'function' && !hasClients()) {
        return;
      }
      const now = Date.now();
      for (const [convId, info] of watchedIds.entries()) {
        if (now - info.watchedAt > 30 * 60 * 1000) {
          watchedIds.delete(convId);
          continue;
        }
        const nextSig = computeSig(convId);
        if (nextSig !== info.sig) {
          info.sig = nextSig;
          onChange({ convId });
        }
      }
      if (watchedIds.size === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    }, 1000);
  }

  return {
    watch,
    unwatch,
    stop,
    getWatchedCount: () => watchedIds.size,
  };
}
