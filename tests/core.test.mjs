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
  proxyLocalHttpService,
} from '../server/local-link-bridge.mjs';
import { normalizeBarkEndpoint } from '../server/notify.mjs';
import { getGitStatus, getGitDiff } from '../server/git-inspector.mjs';
import { renderMarkdown, highlightCode } from '../public/js/markdown.js';
import * as privateBridge from '../server/workbench-bridge.mjs';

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
