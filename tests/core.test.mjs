import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

import {
  resolveAllowedLocalPath,
  serveLocalBrowseFile,
  serveImageThumbnailIfRequested,
  parseThumbMaxDim,
  pruneThumbCacheIfNeeded,
  proxyLocalHttpService,
} from '../server/local-link-bridge.mjs';
import { normalizeBarkEndpoint } from '../server/notify.mjs';
import {
  initConfig,
  validateSessionToken,
  issueMobilePairingPayload,
} from '../server/config.mjs';
import { encodeQrMatrix, renderQrSvg } from '../public/js/qr-svg.js';
import { getGitStatus, getGitDiff } from '../server/git-inspector.mjs';
import { renderMarkdown, highlightCode } from '../public/js/markdown.js';
import * as privateBridge from '../server/workbench-bridge.mjs';
import {
  AcpManager,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  parseCompositeModelId,
  normalizeModelSlugAlias,
} from '../server/acp-manager.mjs';
import {
  isUtilitySwarmMember,
  normalizeSwarmMemberState,
  classifySwarmState,
  registerDesktopBridge,
  createDesktopWatcher,
} from '../server/desktop-bridge.mjs';

const universalBridgePath = new URL('../universal-templates/workbench-bridge.mjs', import.meta.url);
const universalBridge = fs.existsSync(universalBridgePath)
  ? await import(universalBridgePath.href)
  : null;

function createMockRes() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.chunks = [];
  res.writeHead = (code, headers = {}) => {
    res.statusCode = code;
    res.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    res.headersSent = true;
  };
  res.write = (chunk) => {
    res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.writableEnded = true;
    res.emit('finish');
  };
  res.bodyText = () => Buffer.concat(res.chunks).toString('utf8');
  return res;
}

function createMockReq(headers = {}, method = 'GET') {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  return req;
}

test('local-link-bridge: blocks symlink escape, sensitive files (case-insensitive on macOS), and allows normal files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-core-test-'));
  const prevCfgEnv = process.env.AGY_LAN_CONFIG_DIR;
  try {
    const customCfgDir = path.join(tmpDir, 'CustomCfg');
    const uploadsDir = path.join(customCfgDir, 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });

    const validFile = path.join(tmpDir, 'hello.txt');
    fs.writeFileSync(validFile, 'hello world', 'utf8');

    const cfgFile = path.join(customCfgDir, 'config.json');
    fs.writeFileSync(cfgFile, '{"pinHash":"secret"}', 'utf8');

    const tokenFile = path.join(tmpDir, 'bridge.token');
    fs.writeFileSync(tokenFile, 'secret-token', 'utf8');

    const pemFile = path.join(tmpDir, 'cert.PEM');
    fs.writeFileSync(pemFile, '-----BEGIN PRIVATE KEY-----', 'utf8');

    const uploadOk = path.join(uploadsDir, 'note.txt');
    fs.writeFileSync(uploadOk, 'uploaded text', 'utf8');

    // Symlink pointing outside allowed roots (/etc/hosts)
    const escapeLink = path.join(tmpDir, 'escape-hosts');
    fs.symlinkSync('/etc/hosts', escapeLink);

    process.env.AGY_LAN_CONFIG_DIR = customCfgDir;

    // 1. Valid file allowed
    const okRes = resolveAllowedLocalPath(validFile);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.statusCode, 200);

    // 2. Symlink escape rejected with 403
    const escRes = resolveAllowedLocalPath(escapeLink);
    assert.equal(escRes.ok, false);
    assert.equal(escRes.statusCode, 403);

    // 3. bridge.token and *.pem blocked
    assert.equal(resolveAllowedLocalPath(tokenFile).statusCode, 403);
    assert.equal(resolveAllowedLocalPath(pemFile).statusCode, 403);

    // 4. Custom config.json blocked (including mixed case on macOS APFS)
    assert.equal(resolveAllowedLocalPath(cfgFile).statusCode, 403);
    if (process.platform === 'darwin') {
      const mixedCaseCfg = path.join(customCfgDir, 'Config.JSON');
      assert.equal(resolveAllowedLocalPath(mixedCaseCfg).statusCode, 403);
      const upperSsh = path.join(os.homedir(), '.SSH', 'id_rsa');
      assert.equal(resolveAllowedLocalPath(upperSsh).statusCode, 403);
    }

    // 5. uploads/ subdir inside config dir remains allowed
    const upRes = resolveAllowedLocalPath(uploadOk);
    assert.equal(upRes.ok, true);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.AGY_LAN_CONFIG_DIR;
    else process.env.AGY_LAN_CONFIG_DIR = prevCfgEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local-link-bridge: directory index.html symlink re-check, CSP sandbox, Range 416, and proxy port blocks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-browse-test-'));
  try {
    // 1. Directory whose index.html is a symlink to /etc/hosts -> 403
    const evilDir = path.join(tmpDir, 'evil-site');
    fs.mkdirSync(evilDir);
    fs.symlinkSync('/etc/hosts', path.join(evilDir, 'index.html'));
    const res1 = createMockRes();
    serveLocalBrowseFile(createMockReq({}, 'HEAD'), res1, evilDir.slice(1));
    assert.equal(res1.statusCode, 403);

    // 2. SVG served with CSP sandbox
    const svgFile = path.join(tmpDir, 'pic.svg');
    fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    const res2 = createMockRes();
    serveLocalBrowseFile(createMockReq({}, 'HEAD'), res2, svgFile.slice(1));
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.headers['content-security-policy'], 'sandbox');

    // 3. HTML served with CSP sandbox (no allow-same-origin)
    const htmlFile = path.join(tmpDir, 'page.html');
    fs.writeFileSync(htmlFile, '<!doctype html><h1>ok</h1>', 'utf8');
    const res3 = createMockRes();
    serveLocalBrowseFile(createMockReq({}, 'HEAD'), res3, htmlFile.slice(1));
    assert.equal(res3.statusCode, 200);
    assert.match(res3.headers['content-security-policy'], /^sandbox\b/);
    assert.doesNotMatch(res3.headers['content-security-policy'], /allow-same-origin/);

    // 4. Range: bytes=- and empty file Range rejected with 416
    const res4 = createMockRes();
    serveLocalBrowseFile(createMockReq({ range: 'bytes=-' }, 'GET'), res4, htmlFile.slice(1));
    assert.equal(res4.statusCode, 416);

    const emptyFile = path.join(tmpDir, 'empty.bin');
    fs.writeFileSync(emptyFile, '');
    const res5 = createMockRes();
    serveLocalBrowseFile(createMockReq({ range: 'bytes=0-0' }, 'GET'), res5, emptyFile.slice(1));
    assert.equal(res5.statusCode, 416);

    // 5. Proxy blocks selfPort and blockedPorts
    const resSelf = createMockRes();
    proxyLocalHttpService(createMockReq(), resSelf, '8787', '/', '', { selfPort: 8787 });
    assert.equal(resSelf.statusCode, 400);

    const resBlocked = createMockRes();
    proxyLocalHttpService(createMockReq(), resBlocked, '54321', '/', '', { selfPort: 8787, blockedPorts: [54321] });
    assert.equal(resBlocked.statusCode, 403);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('notify: normalizeBarkEndpoint preserves subpath self-hosted URLs and strips standard placeholders', () => {
  const std = normalizeBarkEndpoint('https://api.day.app/MyDeviceKey123');
  assert.equal(std.endpoint, 'https://api.day.app/MyDeviceKey123');
  assert.equal(std.deviceKey, 'MyDeviceKey123');

  const withPlaceholders = normalizeBarkEndpoint('https://api.day.app/MyDeviceKey123/title/body?group=example&sound=minuet');
  assert.equal(withPlaceholders.endpoint, 'https://api.day.app/MyDeviceKey123');
  assert.equal(withPlaceholders.extraParams.group, undefined);
  assert.equal(withPlaceholders.extraParams.sound, 'minuet');

  const subpath = normalizeBarkEndpoint('https://nas.example.com/bark/DEVICE_KEY_99');
  assert.equal(subpath.endpoint, 'https://nas.example.com/bark/DEVICE_KEY_99');

  const subpathWithPlaceholder = normalizeBarkEndpoint('https://nas.example.com/bark/DEVICE_KEY_99/title/body');
  assert.equal(subpathWithPlaceholder.endpoint, 'https://nas.example.com/bark/DEVICE_KEY_99');

  const pushApi = normalizeBarkEndpoint('https://nas.example.com/bark/push?device_key=DK1');
  assert.equal(pushApi.endpoint, 'https://nas.example.com/bark/push');
  assert.equal(pushApi.isPushApi, true);
  assert.equal(pushApi.deviceKey, 'DK1');

  // Malformed percent encoding should not throw
  const malformed = normalizeBarkEndpoint('https://nas.example.com/bark/%E0%A4%A');
  assert.ok(malformed && malformed.endpoint.startsWith('https://nas.example.com/bark/'));
});

test('markdown.js: highlightCode, nested inline code, local file chips, image title stripping, and XSS safety', () => {
  // 1. Python & Bash single-quoted strings NOT corrupted into # comments
  const pyHtml = highlightCode("x = 'hello' # real comment", 'python');
  assert.match(pyHtml, /<span class="tok-str">&#39;hello&#39;<\/span>/);
  assert.match(pyHtml, /<span class="tok-comment"># real comment<\/span>/);
  assert.doesNotMatch(pyHtml, /<span class="tok-comment">#39;/);

  const shHtml = highlightCode("echo 'world'", 'bash');
  assert.match(shHtml, /<span class="tok-str">&#39;world&#39;<\/span>/);
  assert.doesNotMatch(shHtml, /tok-comment/);

  // 2. Nested inline code inside <mark>, <u>, <span style> does NOT render "undefined"
  const markHtml = renderMarkdown('<mark>`foo`</mark> and <u>`bar`</u> and <span style="color:red">`baz`</span>');
  assert.match(markHtml, /<mark class="md-mark"><code>foo<\/code><\/mark>/);
  assert.match(markHtml, /<span class="md-underline"><code>bar<\/code><\/span>/);
  assert.match(markHtml, /<span class="md-colored" style="color:red"><code>baz<\/code><\/span>/);
  assert.doesNotMatch(markHtml, /undefined/);

  // 3. Sentinel NUL injection stripped cleanly
  const nulHtml = renderMarkdown('safe \u0000T0\u0000 `code`');
  assert.match(nulHtml, /<code>code<\/code>/);
  assert.doesNotMatch(nulHtml, /\u0000/);

  // 4. Local file links: <file:///tmp/my folder/a.md> and [R&D](/tmp/R&D.md)
  const fileHtml = renderMarkdown('See <file:///tmp/my folder/a.md> and [R&D](/tmp/R&D.md)');
  assert.match(fileHtml, /data-local-file="\/tmp\/my folder\/a\.md"/);
  assert.match(fileHtml, /data-local-file="\/tmp\/R&amp;D\.md"/);
  assert.doesNotMatch(fileHtml, /R&amp;amp;D/);

  // 5. Image optional "title" stripped cleanly + dual lightbox attributes emitted
  const imgHtml = renderMarkdown('![demo](https://example.com/pic.png "My Title")');
  assert.match(imgHtml, /src="https:\/\/example\.com\/pic\.png"/);
  assert.match(imgHtml, /data-lightbox="https:\/\/example\.com\/pic\.png"/);
  assert.match(imgHtml, /data-action="lightbox"/);
  assert.match(imgHtml, /data-src="https:\/\/example\.com\/pic\.png"/);
  assert.doesNotMatch(imgHtml, /My Title/);

  // 6. javascript: links blocked
  const xssHtml = renderMarkdown('[click](javascript:alert(1)) ![x](javascript:alert(2))');
  assert.doesNotMatch(xssHtml, /<a\b[^>]*href="javascript:/i);
  assert.doesNotMatch(xssHtml, /<img\b[^>]*src="javascript:/i);
});

test('git-inspector: lstatSync ignores untracked symlinks and includes untracked files alongside tracked diffs', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-git-test-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });

    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line1\n', 'utf8');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

    // Modify tracked file
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'line1\nline2\n', 'utf8');
    // Add normal untracked file
    fs.writeFileSync(path.join(repoDir, 'newfile.txt'), 'brand new\n', 'utf8');
    // Add untracked symlink to /etc/hosts (must NOT be read!)
    fs.symlinkSync('/etc/hosts', path.join(repoDir, 'evil-link.txt'));

    const status = await getGitStatus(repoDir);
    assert.equal(status.isGitRepo, true);
    const linkEntry = status.files.find((f) => f.path === 'evil-link.txt');
    assert.ok(linkEntry);
    assert.equal(linkEntry.added, 0);

    const symlinkDiff = await getGitDiff(repoDir, 'evil-link.txt');
    assert.equal(symlinkDiff.diff, '');

    const repoDiff = await getGitDiff(repoDir, '');
    assert.match(repoDiff.diff, /tracked\.txt/);
    assert.match(repoDiff.diff, /newfile\.txt/);
    assert.doesNotMatch(repoDiff.diff, /localhost/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('workbench-bridge & universal-templates/workbench-bridge.mjs: export complete shared sync & handoff contract', () => {
  const requiredExports = [
    'loadSharedWorkbenchConfig',
    'saveSharedWorkbenchConfig',
    'getSharedPinnedWorkspaces',
    'syncSharedPinnedWorkspaces',
    'readSharedSyncFields',
    'writeSharedPinnedWorkspaces',
    'writeSharedBarkConfig',
    'pruneExpiredHandoffs',
    'createHandoffRecord',
    'writeHandoffRecord',
    'readHandoffRecord',
    'loadGrillCardsMap',
    'getWorkbenchState',
  ];

  for (const fnName of requiredExports) {
    assert.equal(typeof privateBridge[fnName], 'function', `server/workbench-bridge.mjs missing export: ${fnName}`);
    if (universalBridge) {
      assert.equal(typeof universalBridge[fnName], 'function', `universal-templates/workbench-bridge.mjs missing export: ${fnName}`);
    }
  }
});

test('acp-manager: parseAgyModelsOutput, alias normalization, full effort levels, and dynamic catalog quota attachment', () => {
  const sampleModelsOut = [
    '\x1b[2K\r⠋ Fetching available models...\r',
    'gemini-4-neon-high            Gemini Neon (High)',
    'gemini-4-neon-xhigh           Gemini Neon (XHigh)',
    'gemini-4-neon-medium          Gemini Neon (Medium)',
    'gemini-4-neon-low             Gemini Neon (Low)',
    'gemini-helium-high            Gemini Helium (High)',
    'gemini-helium-xhigh           Gemini Helium (XHigh)',
    'gemini-helium-medium          Gemini Helium (Medium)',
    'gemini-helium-low             Gemini Helium (Low)',
    'gemini-pro-orchestrator-neon  Orchestrator (Neon)',
    'claude-opus-5-5-low           Claude Opus 5.5 (Low)',
    'claude-opus-5-5-medium        Claude Opus 5.5 (Medium)',
    'claude-opus-5-5-high          Claude Opus 5.5 (High)',
    'claude-opus-5-5-max           Claude Opus 5.5 (Max)',
  ].join('\n');

  const parsed = parseAgyModelsOutput(sampleModelsOut);
  assert.equal(parsed.models.length, 4);
  assert.deepEqual(
    parsed.models.map((m) => m.id),
    ['gemini-4-neon', 'gemini-helium', 'gemini-pro-orchestrator-neon', 'claude-opus-5-5'],
  );

  // Also verify non-TTY TSV output (single tab separator emitted when piped via execFile)
  const tsvModelsOut = [
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-helium-xhigh\tGemini Helium (XHigh)',
    'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  ].join('\n');
  const parsedTsv = parseAgyModelsOutput(tsvModelsOut);
  assert.deepEqual(parsedTsv.models.map((m) => m.id), ['gemini-4-neon', 'gemini-helium', 'claude-sonnet-5-5']);
  assert.deepEqual(parsedTsv.modelThoughtLevels['gemini-helium'], ['xhigh']);
  assert.deepEqual(parsed.modelThoughtLevels['gemini-helium'], ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(parsed.modelThoughtLevels['gemini-pro-orchestrator-neon'], []);
  assert.deepEqual(parsed.modelThoughtLevels['claude-opus-5-5'], ['low', 'medium', 'high', 'max']);

  // Alias & composite parsing
  assert.equal(normalizeModelSlugAlias('gemini-4-helium'), 'gemini-helium');
  assert.equal(normalizeModelSlugAlias('gemini-4-helium-xhigh'), 'gemini-helium-xhigh');
  assert.deepEqual(parseCompositeModelId('gemini-4-helium-xhigh'), { baseModelId: 'gemini-helium', thoughtLevel: 'xhigh' });
  assert.deepEqual(parseCompositeModelId('gemini-pro-orchestrator-neon'), { baseModelId: 'gemini-pro-orchestrator-neon', thoughtLevel: '' });

  // Dynamic catalog merges live CLI models + live usage quota
  const mgr = new AcpManager();
  mgr.cliCatalog = parsed;
  mgr.cliCatalogFetchedAt = Date.now();
  mgr.usageCache = {
    fetchedAt: Date.now(),
    data: {
      ok: true,
      rows: [
        { group: 'Gemini Models', groupKey: 'gemini', metric: 'Five Hour Limit Remaining', windowKey: '5h', percent: '92%', percentNum: 92, disabled: false, resetAt: '12-23 10:13', resetAtIso: '2026-12-23T02:13:18Z' },
        { group: 'Claude and GPT models', groupKey: 'claude', metric: 'Weekly Limit Remaining', windowKey: 'week', percent: '34%', percentNum: 34, disabled: false, resetAt: '12-25 12:41', resetAtIso: '2026-12-25T04:41:42Z' },
      ],
    },
  };
  const cat = mgr.getModelCatalog();
  assert.equal(cat.source, 'cli');
  const helium = cat.models.find((m) => m.id === 'gemini-helium');
  assert.ok(helium);
  assert.equal(helium.name, 'Gemini Helium');
  assert.equal(helium.quota?.percentNum, 92);
  const opus = cat.models.find((m) => m.id === 'claude-opus-5-5');
  assert.equal(opus?.quota?.percentNum, 34);

  // serializeSession emits base modelId, thoughtLevel, effectiveModelId, completion & permission metadata
  const sess = mgr._getOrCreateSessionRecord('sess-test-1', {
    cwd: os.tmpdir(),
    title: '测试会话',
    modelId: 'gemini-helium-xhigh',
    configOptions: [
      { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium', name: 'Gemini Helium' }] },
      { id: 'thought_level', currentValue: 'xhigh', options: [{ value: 'xhigh', name: 'Extra' }] },
    ],
  });
  sess.lastFinishedAt = '2026-12-22T22:50:00.000Z';
  const ser = mgr.serializeSession(sess);
  assert.equal(ser.modelId, 'gemini-helium');
  assert.equal(ser.thoughtLevel, 'xhigh');
  assert.equal(ser.effectiveModelId, 'gemini-helium-xhigh');
  assert.equal(ser.lastFinishedAt, '2026-12-22T22:50:00.000Z');
  assert.equal(ser.completedAt, '2026-12-22T22:50:00.000Z');
  assert.equal(ser.pendingPermissionCount, 0);
  assert.ok(ser.lastActivityMs > 0);
});

test('acp-manager: parseAgyUsageOutput parses both structured --json and plain text formats', () => {
  const jsonPayload = JSON.stringify({
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t70%\t2026-12-27T01:30:49Z',
    command: {
      name: 'usage',
      data: {
        description: 'Quota summary',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini family',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.696, reset_time: '2026-12-27T01:30:49Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.923, reset_time: '2026-12-23T02:13:18Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Claude family',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.338, reset_time: '2026-12-25T04:41:42Z' },
            ],
          },
        ],
      },
    },
  });

  const parsedJson = parseAgyUsageOutput(jsonPayload);
  assert.equal(parsedJson.rows.length, 3);
  assert.equal(parsedJson.groups.length, 2);
  assert.equal(parsedJson.rows[0].groupKey, 'gemini');
  assert.equal(parsedJson.rows[0].windowKey, 'week');
  assert.equal(parsedJson.rows[0].percentNum, 70);
  assert.equal(parsedJson.rows[1].windowKey, '5h');
  assert.equal(parsedJson.rows[1].percentNum, 92);
  assert.equal(parsedJson.rows[2].groupKey, 'claude');
  assert.equal(parsedJson.rows[2].percentNum, 34);

  const textFallback = [
    'Quota:',
    'Gemini Models          Five Hour Limit Remaining  88%   2026-12-23 10:13 CST',
    'Claude and GPT models  Weekly Limit Remaining     disabled',
  ].join('\n');
  const parsedText = parseAgyUsageOutput(textFallback);
  assert.equal(parsedText.rows.length, 2);
  assert.equal(parsedText.rows[0].percentNum, 88);
  assert.equal(parsedText.rows[1].disabled, true);
});

test('desktop-bridge: Swarm isLive ignores monitor/narrator and stale workers, activates only for fresh real workers', () => {
  const now = Date.now();
  assert.equal(isUtilitySwarmMember({ name: 'monitor', role: 'worker' }), true);
  assert.equal(isUtilitySwarmMember({ name: 'narrator', role: 'worker' }), true);
  assert.equal(isUtilitySwarmMember({ name: 'coordinator', role: 'coordinator' }), true);
  assert.equal(isUtilitySwarmMember({ name: 'ag-backend', role: 'worker' }), false);

  assert.equal(normalizeSwarmMemberState({ killed: true, phase: 'WORKING' }), 'killed');
  assert.equal(normalizeSwarmMemberState({ phase: 'WORKING' }), 'working');
  assert.equal(normalizeSwarmMemberState({ phase: 'WAITING' }), 'waiting');
  assert.equal(normalizeSwarmMemberState({ phase: 'STOPPED' }), 'stopped');

  // Case 1: Only monitor is working while real workers are waiting -> NOT live
  const onlyMonitor = classifySwarmState({
    members: [
      { name: 'coordinator', role: 'coordinator', phase: 'WAITING', killed: false },
      { name: 'monitor', role: 'worker', phase: 'WORKING', killed: false },
      { name: 'ag-backend', role: 'worker', phase: 'WAITING', killed: false },
    ],
  }, { now, parentRunning: false, latestActivityMs: now - 5000 });
  assert.equal(onlyMonitor.isLive, false);
  assert.equal(onlyMonitor.activeWorkers, 0);

  // Case 2: Real worker is working AND activity is fresh -> LIVE
  const realWorking = classifySwarmState({
    members: [
      { name: 'monitor', role: 'worker', phase: 'WORKING', killed: false },
      { name: 'ag-backend', role: 'worker', phase: 'WORKING', killed: false },
      { name: 'ag-frontend', role: 'worker', phase: 'WAITING', killed: false },
    ],
  }, { now, parentRunning: false, latestActivityMs: now - 10_000 });
  assert.equal(realWorking.isLive, true);
  assert.equal(realWorking.activeWorkers, 1);

  // Case 3: Real worker stuck WORKING but last activity was 10 minutes ago -> NOT live (stale)
  const staleWorker = classifySwarmState({
    members: [
      { name: 'ag-backend', role: 'worker', phase: 'WORKING', killed: false },
    ],
  }, { now, parentRunning: false, latestActivityMs: now - 10 * 60 * 1000 });
  assert.equal(staleWorker.isLive, false);
  assert.equal(staleWorker.activeWorkers, 0);
});

test('desktop-bridge: registerDesktopBridge verifies reachability, protects live bridge from stale env, and ignores CLI', async () => {
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-bridge-test-'));
  const tmpBridgeFile = path.join(tmpCfg, 'desktop-bridge.json');
  try {
    // 1. CLI session ignored
    const cliSkip = await registerDesktopBridge(
      { address: 'localhost:57140', csrfToken: 'tok-cli', projectId: 'default-cli-project' },
      { bridgeFile: tmpBridgeFile },
    );
    assert.equal(cliSkip.skipped, true);
    assert.equal(fs.existsSync(tmpBridgeFile), false);

    const cliDirSkip = await registerDesktopBridge(
      { address: 'localhost:57140', csrfToken: 'tok-cli', projectId: 'proj-1', appDataDir: path.join(tmpCfg, '.gemini', 'antigravity-cli') },
      { bridgeFile: tmpBridgeFile },
    );
    assert.equal(cliDirSkip.skipped, true);

    const cliVerSkip = await registerDesktopBridge(
      { address: 'localhost:57140', csrfToken: 'tok-cli', projectId: 'proj-1', lsVersion: 'cli-1.5.32' },
      { bridgeFile: tmpBridgeFile },
    );
    assert.equal(cliVerSkip.skipped, true);

    // 2. Live bridge registered cleanly when probe succeeds
    const okProbe = async (b) => {
      if (b.address === '127.0.0.1:41001' && b.csrfToken === 'tok-live') return { conversations: [] };
      throw new Error('ECONNREFUSED');
    };
    const r1 = await registerDesktopBridge(
      { address: '127.0.0.1:41001', csrfToken: 'tok-live', projectId: 'proj-live' },
      { verify: true, probeFn: okProbe, bridgeFile: tmpBridgeFile },
    );
    assert.equal(r1.verified, true);
    assert.equal(r1.online, true);

    // 3. Stale unreachable hook (different address OR same port with stale csrfToken) must NOT overwrite existing live bridge!
    const r2 = await registerDesktopBridge(
      { address: 'localhost:59405', csrfToken: 'tok-stale', projectId: 'proj-stale' },
      { verify: true, probeFn: okProbe, bridgeFile: tmpBridgeFile },
    );
    assert.equal(r2.keptExisting, true);
    assert.equal(r2.rejectedStale, true);

    const r2SamePort = await registerDesktopBridge(
      { address: '127.0.0.1:41001', csrfToken: 'tok-expired', projectId: 'proj-stale' },
      { verify: true, probeFn: okProbe, bridgeFile: tmpBridgeFile },
    );
    assert.equal(r2SamePort.keptExisting, true);
    assert.equal(r2SamePort.rejectedStale, true);
    const saved = JSON.parse(fs.readFileSync(tmpBridgeFile, 'utf8'));
    assert.equal(saved.address, '127.0.0.1:41001');
    assert.equal(saved.csrfToken, 'tok-live');

    // 3b. Even if existing verified bridge temporarily fails probe, an unreachable stale hook must NOT overwrite its address/token
    const allFailProbe = async () => { throw new Error('ETIMEDOUT'); };
    const r2Transient = await registerDesktopBridge(
      { address: 'localhost:60454', csrfToken: 'tok-dead', projectId: 'proj-dead' },
      { verify: true, probeFn: allFailProbe, bridgeFile: tmpBridgeFile },
    );
    assert.equal(r2Transient.keptExisting, true);
    assert.equal(r2Transient.rejectedStale, true);
    assert.equal(r2Transient.reason, 'incoming_unreachable_preserved_verified');
    const preserved = JSON.parse(fs.readFileSync(tmpBridgeFile, 'utf8'));
    assert.equal(preserved.address, '127.0.0.1:41001');
    assert.equal(preserved.csrfToken, 'tok-live');
    assert.equal(preserved.lastRejectedAttempt?.address, 'localhost:60454');

    // 4. When NO live bridge exists, unreachable candidate stores diagnostic metadata
    const tmpBridgeFile2 = path.join(tmpCfg, 'desktop-bridge-offline.json');
    const r3 = await registerDesktopBridge(
      { address: 'localhost:59405', csrfToken: 'tok-stale', projectId: 'proj-stale' },
      { verify: true, probeFn: okProbe, bridgeFile: tmpBridgeFile2 },
    );
    assert.equal(r3.verified, false);
    assert.equal(r3.online, false);
    const savedDiag = JSON.parse(fs.readFileSync(tmpBridgeFile2, 'utf8'));
    assert.equal(savedDiag.verified, false);
    assert.equal(savedDiag.lastRejectedAttempt?.address, 'localhost:59405');
  } finally {
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

test('desktop-bridge: createDesktopWatcher detects transcript updates via fs.watch with debounce and cleans up', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-watcher-test-'));
  const convId = '11111111-2222-3333-4444-555555555555';
  const logsDir = path.join(tmpDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const tp = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(tp, '{"type":"USER_INPUT"}\n', 'utf8');

  const events = [];
  const watcher = createDesktopWatcher(
    (ev) => events.push(ev),
    {
      hasClients: () => true,
      pollIntervalMs: 10_000, // Long poll interval so only fs.watch triggers within test window
      debounceMs: 60,
      resolveDirFn: (id) => (id === convId ? { dir: path.join(tmpDir, convId), source: 'desktop' } : null),
    },
  );
  try {
    watcher.watch(convId);
    assert.equal(watcher.getWatchedCount(), 1);
    await new Promise((r) => setTimeout(r, 80));
    fs.appendFileSync(tp, '{"type":"PLANNER_RESPONSE","content":"hi"}\n', 'utf8');
    await new Promise((r) => setTimeout(r, 350));
    assert.ok(events.some((e) => e.convId === convId), 'expected fs.watch to emit desktop change event');
    watcher.unwatch(convId);
    assert.equal(watcher.getWatchedCount(), 0);
  } finally {
    watcher.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mobile-pair-qr: issueMobilePairingPayload mints revocable aw-pair/v1 token with zero PIN leak and local QR SVG renders cleanly', () => {
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-pair-qr-test-'));
  const prevCfgEnv = process.env.AGY_LAN_CONFIG_DIR;
  try {
    process.env.AGY_LAN_CONFIG_DIR = tmpCfg;
    initConfig('654321');

    const first = issueMobilePairingPayload({ port: 8787, ip: '127.0.0.1', workstationName: 'TestMac' });
    assert.equal(first.schema, 'aw-pair/v1');
    assert.equal(first.service, 'antigravity-lan');
    assert.equal(first.name, 'TestMac · AW');
    assert.equal(typeof first.token, 'string');
    assert.equal(first.token.length, 64);
    assert.equal('pin' in first, false);
    assert.equal('pinHash' in first, false);
    assert.equal('pinSalt' in first, false);
    assert.equal(JSON.stringify(first).includes('654321'), false);

    // Unused QR token from same IP within 10m is replaced cleanly on refresh
    const second = issueMobilePairingPayload({ port: 8787, ip: '127.0.0.1', workstationName: 'TestMac' });
    assert.notEqual(second.token, first.token);
    assert.equal(validateSessionToken(first.token), null);
    const validSess = validateSessionToken(second.token);
    assert.ok(validSess);
    assert.equal(validSess.device, 'AWiOS Native');

    const qrJson = JSON.stringify({
      schema: second.schema,
      service: second.service,
      name: second.name,
      lanUrl: second.lanUrl,
      tailscaleUrl: second.tailscaleUrl,
      token: second.token,
    });
    const matrix = encodeQrMatrix(qrJson);
    assert.ok(matrix.version >= 6 && matrix.version <= 12);
    const svg = renderQrSvg(qrJson);
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('shape-rendering="crispEdges"'));
    assert.equal(/https?:\/\/chart\.googleapis|api\.qrserver/i.test(svg), false);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.AGY_LAN_CONFIG_DIR;
    else process.env.AGY_LAN_CONFIG_DIR = prevCfgEnv;
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

function createGradientBmpBuffer(width, height) {
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowSize * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.alloc(fileSize);
  buf.write('BM', 0);
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelBytes, 34);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const off = 54 + y * rowSize + x * 3;
      buf[off] = (x * 255 / width) | 0;
      buf[off + 1] = (y * 255 / height) | 0;
      buf[off + 2] = ((x + y) * 127 / (width + height)) | 0;
    }
  }
  return buf;
}

function waitForMockRes(res) {
  if (res.writableEnded) return Promise.resolve();
  return new Promise((resolve) => res.once('finish', resolve));
}

test('local-link-bridge: ?thumb=720 generates cached JPEG <= 720px, clamps 160..1440, deduplicates concurrent requests, falls back cleanly on SVG/GIF/non-image/invalid/errors', async () => {
  assert.equal(parseThumbMaxDim('720'), 720);
  assert.equal(parseThumbMaxDim('50'), 160);
  assert.equal(parseThumbMaxDim('9999'), 1440);
  assert.equal(parseThumbMaxDim(''), null);
  assert.equal(parseThumbMaxDim(null), null);
  assert.equal(parseThumbMaxDim('0'), null);
  assert.equal(parseThumbMaxDim('-120'), null);
  assert.equal(parseThumbMaxDim('abc'), null);
  assert.equal(parseThumbMaxDim('720;rm -rf /'), null);
  assert.equal(parseThumbMaxDim('720.5'), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-thumb-test-'));
  const cacheDir = path.join(tmpDir, 'thumb-cache');
  try {
    const bmpPath = path.join(tmpDir, 'hero.bmp');
    fs.writeFileSync(bmpPath, createGradientBmpBuffer(1200, 800));

    const pngPath = path.join(tmpDir, 'hero.png');
    if (process.platform === 'darwin') {
      execFileSync('sips', ['-s', 'format', 'png', bmpPath, '--out', pngPath]);
    } else {
      fs.copyFileSync(bmpPath, pngPath);
    }
    const origBytes = fs.readFileSync(pngPath);

    // 1. ?thumb=720 on bitmap image generates valid JPEG <= 720px & hits cache on 2nd request
    if (process.platform === 'darwin') {
      const res1 = createMockRes();
      await serveLocalBrowseFile(
        createMockReq({}, 'GET'),
        res1,
        pngPath.slice(1),
        [],
        { thumb: '720', thumbOptions: { cacheDir } },
      );
      await waitForMockRes(res1);
      assert.equal(res1.statusCode, 200);
      assert.equal(res1.headers['content-type'], 'image/jpeg');
      assert.equal(res1.headers['x-thumb-cache'], 'miss');
      assert.equal(res1.headers['x-thumb-max-dim'], '720');
      const jpeg1 = Buffer.concat(res1.chunks);
      assert.equal(jpeg1[0], 0xff);
      assert.equal(jpeg1[1], 0xd8);
      assert.equal(jpeg1[2], 0xff);
      assert.ok(jpeg1.length < origBytes.length, 'thumbnail JPEG should be smaller than original');

      const probeFile = path.join(tmpDir, 'probe-720.jpg');
      fs.writeFileSync(probeFile, jpeg1);
      const sipsOut = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', probeFile], { encoding: 'utf8' });
      const wMatch = sipsOut.match(/pixelWidth:\s*(\d+)/);
      const hMatch = sipsOut.match(/pixelHeight:\s*(\d+)/);
      assert.ok(wMatch && hMatch);
      assert.ok(Number(wMatch[1]) <= 720 && Number(hMatch[1]) <= 720);
      assert.equal(Math.max(Number(wMatch[1]), Number(hMatch[1])), 720);

      // Second request MUST hit cache without invoking sips again
      let secondCalls = 0;
      const res2 = createMockRes();
      await serveLocalBrowseFile(
        createMockReq({}, 'GET'),
        res2,
        pngPath.slice(1),
        [],
        {
          thumb: '720',
          thumbOptions: {
            cacheDir,
            execFileFn: async () => {
              secondCalls += 1;
              throw new Error('should not be called on cache hit');
            },
          },
        },
      );
      await waitForMockRes(res2);
      assert.equal(secondCalls, 0);
      assert.equal(res2.statusCode, 200);
      assert.equal(res2.headers['content-type'], 'image/jpeg');
      assert.equal(res2.headers['x-thumb-cache'], 'hit');
      assert.deepEqual(Buffer.concat(res2.chunks), jpeg1);

      // Clamp below 160 -> 160
      const resSmall = createMockRes();
      await serveLocalBrowseFile(
        createMockReq({}, 'GET'),
        resSmall,
        pngPath.slice(1),
        [],
        { thumb: '42', thumbOptions: { cacheDir } },
      );
      await waitForMockRes(resSmall);
      assert.equal(resSmall.statusCode, 200);
      assert.equal(resSmall.headers['x-thumb-max-dim'], '160');

      // Single-flight concurrency deduplication (shared uncached key calls sips once)
      let inflightCalls = 0;
      const countingExec = async (cmd, args, opts) => {
        inflightCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        execFileSync(cmd, args, opts);
      };
      const resA = createMockRes();
      const resB = createMockRes();
      const [servedA, servedB] = await Promise.all([
        serveImageThumbnailIfRequested(createMockReq({}, 'GET'), resA, bmpPath, '360', { cacheDir, execFileFn: countingExec }),
        serveImageThumbnailIfRequested(createMockReq({}, 'GET'), resB, bmpPath, '360', { cacheDir, execFileFn: countingExec }),
      ]);
      assert.equal(servedA, true);
      assert.equal(servedB, true);
      assert.equal(inflightCalls, 1);
      assert.equal(resA.headers['content-type'], 'image/jpeg');
      assert.equal(resB.headers['content-type'], 'image/jpeg');

      // HEAD request on uploads-style helper preserves extraHeaders & returns empty body
      const resHead = createMockRes();
      const servedHead = await serveImageThumbnailIfRequested(
        createMockReq({}, 'HEAD'),
        resHead,
        pngPath,
        '720',
        { cacheDir, extraHeaders: { 'X-Custom-Test': '1' } },
      );
      assert.equal(servedHead, true);
      assert.equal(resHead.statusCode, 200);
      assert.equal(resHead.headers['content-type'], 'image/jpeg');
      assert.equal(resHead.headers['x-custom-test'], '1');
      assert.equal(Buffer.concat(resHead.chunks).length, 0);

      // Tiny PNG whose upscaled JPEG is larger than original falls back to original PNG seamlessly
      const tinyBmp = path.join(tmpDir, 'tiny.bmp');
      const tinyPng = path.join(tmpDir, 'tiny.png');
      fs.writeFileSync(tinyBmp, createGradientBmpBuffer(40, 40));
      execFileSync('sips', ['-s', 'format', 'png', tinyBmp, '--out', tinyPng]);
      const resTiny = createMockRes();
      await serveLocalBrowseFile(
        createMockReq({}, 'GET'),
        resTiny,
        tinyPng.slice(1),
        [],
        { thumb: '720', thumbOptions: { cacheDir } },
      );
      await waitForMockRes(resTiny);
      assert.equal(resTiny.statusCode, 200);
      assert.equal(resTiny.headers['content-type'], 'image/png');
      assert.deepEqual(Buffer.concat(resTiny.chunks), fs.readFileSync(tinyPng));
    }

    // 2. SVG, GIF, and non-image (.txt) bypass thumbnailing and return original
    const svgPath = path.join(tmpDir, 'vector.svg');
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>';
    fs.writeFileSync(svgPath, svgText, 'utf8');
    const resSvg = createMockRes();
    await serveLocalBrowseFile(createMockReq({}, 'GET'), resSvg, svgPath.slice(1), [], { thumb: '720', thumbOptions: { cacheDir } });
    await waitForMockRes(resSvg);
    assert.equal(resSvg.statusCode, 200);
    assert.equal(resSvg.headers['content-type'], 'image/svg+xml');
    assert.equal(resSvg.headers['content-security-policy'], 'sandbox');
    assert.equal(resSvg.bodyText(), svgText);

    const gifPath = path.join(tmpDir, 'anim.gif');
    const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
    fs.writeFileSync(gifPath, gifBytes);
    const resGif = createMockRes();
    await serveLocalBrowseFile(createMockReq({}, 'GET'), resGif, gifPath.slice(1), [], { thumb: '720', thumbOptions: { cacheDir } });
    await waitForMockRes(resGif);
    assert.equal(resGif.statusCode, 200);
    assert.equal(resGif.headers['content-type'], 'image/gif');
    assert.deepEqual(Buffer.concat(resGif.chunks), gifBytes);

    const txtPath = path.join(tmpDir, 'note.txt');
    fs.writeFileSync(txtPath, 'plain text file', 'utf8');
    const resTxt = createMockRes();
    await serveLocalBrowseFile(createMockReq({}, 'GET'), resTxt, txtPath.slice(1), [], { thumb: '720', thumbOptions: { cacheDir } });
    await waitForMockRes(resTxt);
    assert.equal(resTxt.statusCode, 200);
    assert.equal(resTxt.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(resTxt.bodyText(), 'plain text file');

    // 3. Invalid ?thumb params safely ignored -> serves original + preserves HTTP Range 206
    for (const badThumb of ['abc', '0', '-50', '720;rm -rf /', '']) {
      const resBad = createMockRes();
      await serveLocalBrowseFile(createMockReq({}, 'HEAD'), resBad, pngPath.slice(1), [], { thumb: badThumb, thumbOptions: { cacheDir } });
      await waitForMockRes(resBad);
      assert.equal(resBad.statusCode, 200);
      assert.equal(resBad.headers['content-type'], 'image/png');
      assert.equal(Number(resBad.headers['content-length']), origBytes.length);
    }

    const resRange = createMockRes();
    serveLocalBrowseFile(createMockReq({ range: 'bytes=0-15' }, 'GET'), resRange, pngPath.slice(1));
    await waitForMockRes(resRange);
    assert.equal(resRange.statusCode, 206);
    assert.equal(resRange.headers['content-type'], 'image/png');
    assert.equal(resRange.headers['content-range'], `bytes 0-15/${origBytes.length}`);
    assert.deepEqual(Buffer.concat(resRange.chunks), origBytes.subarray(0, 16));

    // 4. Non-darwin or failing sips seamlessly degrades to original without 500
    const resLinux = createMockRes();
    await serveLocalBrowseFile(
      createMockReq({}, 'HEAD'),
      resLinux,
      pngPath.slice(1),
      [],
      { thumb: '720', thumbOptions: { cacheDir, platform: 'linux' } },
    );
    await waitForMockRes(resLinux);
    assert.equal(resLinux.statusCode, 200);
    assert.equal(resLinux.headers['content-type'], 'image/png');

    const resSipsFail = createMockRes();
    await serveLocalBrowseFile(
      createMockReq({}, 'HEAD'),
      resSipsFail,
      bmpPath.slice(1),
      [],
      {
        thumb: '720',
        thumbOptions: {
          cacheDir: path.join(tmpDir, 'fail-cache'),
          platform: 'darwin',
          execFileFn: async () => { throw new Error('simulated sips failure'); },
        },
      },
    );
    await waitForMockRes(resSipsFail);
    assert.equal(resSipsFail.statusCode, 200);
    assert.equal(resSipsFail.headers['content-type'], 'image/bmp');

    // 5. Cache eviction removes oldest files by mtime when exceeding limit
    const pruneDir = path.join(tmpDir, 'prune-cache');
    fs.mkdirSync(pruneDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 7; i += 1) {
      const f = path.join(pruneDir, `item-${i}.jpg`);
      fs.writeFileSync(f, `jpg-${i}`);
      const ts = nowSec - (100 - i * 10);
      fs.utimesSync(f, ts, ts);
    }
    const evicted = await pruneThumbCacheIfNeeded(pruneDir, { maxFiles: 5, evictCount: 2 });
    assert.ok(evicted >= 2);
    const remaining = fs.readdirSync(pruneDir).sort();
    assert.equal(remaining.includes('item-0.jpg'), false);
    assert.equal(remaining.includes('item-1.jpg'), false);
    assert.equal(remaining.includes('item-6.jpg'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('workspace & acp-manager & readJsonBody: lightweight upload metadata, disk-backed image prompt, and graceful 413 without req.destroy()', async () => {
  const prevNoListen = process.env.AGY_LAN_TEST_NO_LISTEN;
  process.env.AGY_LAN_TEST_NO_LISTEN = '1';
  const { saveUpload, resolveAttachmentUploadPath } = await import('../server/workspace.mjs');
  const { readJsonBody } = await import('../server/index.mjs');

  let savedFile = '';
  try {
    // 1. saveUpload omits base64 from returned metadata and exposes storedName
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64',
    );
    const att = saveUpload({
      name: 'unit_probe.png',
      mimeType: 'image/png',
      base64: `data:image/png;base64,${pngBytes.toString('base64')}`,
    });
    savedFile = att.savedPath;
    assert.equal(att.kind, 'image');
    assert.ok(att.storedName && att.storedName.endsWith('_unit_probe.png'));
    assert.equal('base64' in att, false, 'saveUpload must not echo raw base64 back to client');
    assert.equal(resolveAttachmentUploadPath({ storedName: att.storedName }), fs.realpathSync(att.savedPath));
    assert.equal(resolveAttachmentUploadPath({ previewUrl: att.previewUrl }), fs.realpathSync(att.savedPath));
    // Path traversal blocked
    assert.equal(resolveAttachmentUploadPath({ storedName: '../../../etc/passwd' }), '');

    // 2. AcpManager.sendPrompt reads image bytes from disk via storedName when base64 is omitted
    const mgr = new AcpManager();
    mgr.ensureStarted = async () => {};
    let sentPromptPayload = null;
    mgr._rpc = async (method, params) => {
      if (method === 'session/prompt') {
        sentPromptPayload = params;
        return { stopReason: 'end_turn' };
      }
      return {};
    };
    const fakeSess = {
      id: 'sess-img-test',
      cwd: os.tmpdir(),
      title: '新会话',
      titleIsProvisional: true,
      status: 'idle',
      items: [],
      pendingPermissions: new Map(),
      modelId: 'pro',
      thoughtLevel: '',
    };
    mgr.sessions.set(fakeSess.id, fakeSess);

    await mgr.sendPrompt(fakeSess.id, {
      text: '看看这张图',
      attachments: [{
        kind: 'image',
        name: att.name,
        mimeType: att.mimeType,
        storedName: att.storedName,
        previewUrl: att.previewUrl,
      }],
    });
    assert.ok(sentPromptPayload && Array.isArray(sentPromptPayload.prompt));
    const imgBlock = sentPromptPayload.prompt.find((b) => b.type === 'image');
    assert.ok(imgBlock, 'AcpManager must construct image block from disk upload');
    assert.equal(imgBlock.data, pngBytes.toString('base64'));
    assert.equal(imgBlock.mimeType, 'image/png');

    // 3. readJsonBody rejects oversized payload with HTTP 413 WITHOUT calling req.destroy() (prevents Nginx 502)
    const fakeReq = new EventEmitter();
    let destroyCalled = false;
    fakeReq.destroy = () => { destroyCalled = true; };
    const p = readJsonBody(fakeReq, 1024);
    fakeReq.emit('data', Buffer.alloc(1500, 0x61));
    fakeReq.emit('end');
    await assert.rejects(
      () => p,
      (err) => err?.status === 413
        && err?.code === 'PAYLOAD_TOO_LARGE'
        && err?.closeConnection === true
        && String(err?.message || '').includes('1KB'),
    );
    assert.equal(destroyCalled, false, 'readJsonBody must NOT call req.destroy() on 413');
  } finally {
    if (savedFile) {
      try { fs.unlinkSync(savedFile); } catch {}
    }
    if (prevNoListen === undefined) delete process.env.AGY_LAN_TEST_NO_LISTEN;
    else process.env.AGY_LAN_TEST_NO_LISTEN = prevNoListen;
  }
});
