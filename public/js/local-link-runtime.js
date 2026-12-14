// local-link-runtime.js — Shared Network-Aware Link Router & Local File Preview Runtime (AW Workbench)
// Zero external dependencies, zero UI Emoji. Works identically on Antigravity AW & Codex AW.

import { ico } from './icons.js';
import { escapeHtml, highlightCode, renderMarkdown } from './markdown.js';

const ROUTE_PREF_KEY = 'aw_local_link_route_mode'; // 'proxy' (default, works everywhere) | 'lan-direct'

const MODE_LABELS = {
  local: { label: '本机直连', short: '本机', badge: 'is-lan', desc: '当前浏览器与宿主机位于同一台电脑，本地文件与本机端口均可极速打开。' },
  lan: { label: '局域网内网', short: '内网', badge: 'is-lan', desc: '当前直连宿主机局域网地址，本地文件走同源通道，本机端口支持直连或代理。' },
  'nas-lan': { label: 'NAS 内网中转', short: 'NAS内网', badge: 'is-nas-lan', desc: '当前经 NAS 反向代理访问且位于局域网内，本地文件与端口自动沿当前通道打开，也支持一键内网直连 Mac。' },
  'wan-relay': { label: '外网中转', short: '外网中转', badge: 'is-wan', desc: '当前通过外网/公网域名中转访问，本地文件与本机端口自动经 AW 安全反代通道透传。' },
};

const runtime = {
  apiFn: null,
  openModalFn: null,
  closeModalFn: null,
  openLightboxFn: null,
  showToastFn: null,
  onOpenDirFn: null,
  onInsertCiteFn: null,
  onOpenConvFn: null,
  sfxTapFn: null,
  netCtx: null,
  lanDirectReachable: false,
  detecting: false,
  lastDetectedAt: 0,
  listeners: new Set(),
};

export function getLocalRoutePref() {
  try {
    const v = localStorage.getItem(ROUTE_PREF_KEY);
    return v === 'lan-direct' ? 'lan-direct' : 'proxy';
  } catch {
    return 'proxy';
  }
}

export function setLocalRoutePref(mode) {
  const next = mode === 'lan-direct' ? 'lan-direct' : 'proxy';
  try {
    localStorage.setItem(ROUTE_PREF_KEY, next);
  } catch {
    // ignore storage errors
  }
  notifyNetworkListeners();
  return next;
}

export function onNetworkContextChange(fn) {
  if (typeof fn === 'function') runtime.listeners.add(fn);
  return () => runtime.listeners.delete(fn);
}

function notifyNetworkListeners() {
  const snap = getNetworkSnapshot();
  for (const fn of runtime.listeners) {
    try {
      fn(snap);
    } catch {
      // ignore subscriber error
    }
  }
}

function isPrivateHostname(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || h.endsWith('.lan')) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(h)) return true;
  return false;
}

function isLoopbackHostname(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

async function probeLanReachable(lanIp, hostPort) {
  if (!lanIp || !hostPort) return false;
  // Never trigger Mixed Content warnings on HTTPS pages
  if (window.location.protocol === 'https:') return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 800);
  try {
    const res = await fetch(`http://${lanIp}:${hostPort}/api/health`, {
      method: 'GET',
      mode: 'cors',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function getNetworkSnapshot() {
  const ctx = runtime.netCtx;
  const curHost = window.location.hostname || '';
  const curProto = window.location.protocol;
  const hostIsPrivate = isPrivateHostname(curHost);
  const hostIsLoopback = isLoopbackHostname(curHost);

  let mode = ctx?.suggestedMode || (hostIsLoopback ? 'local' : (hostIsPrivate ? 'lan' : 'wan-relay'));
  if (ctx?.viaProxy && runtime.lanDirectReachable) {
    mode = 'nas-lan';
  } else if (curProto === 'https:' && !hostIsPrivate && ctx && !ctx.clientIsPrivate) {
    mode = 'wan-relay';
  }

  const meta = MODE_LABELS[mode] || MODE_LABELS['wan-relay'];
  const canLanDirect = Boolean(
    ctx?.primaryLanIp
    && (mode === 'local' || mode === 'lan' || mode === 'nas-lan')
    && curProto !== 'https:',
  );

  return {
    ready: Boolean(ctx),
    detecting: runtime.detecting,
    mode,
    ...meta,
    routePref: getLocalRoutePref(),
    canLanDirect,
    lanDirectReachable: runtime.lanDirectReachable,
    primaryLanIp: ctx?.primaryLanIp || '',
    lanIps: ctx?.lanIps || [],
    tailscaleIps: ctx?.tailscaleIps || [],
    hostPort: ctx?.hostPort || 0,
    hostName: ctx?.hostName || '',
    viaProxy: Boolean(ctx?.viaProxy),
    clientIp: ctx?.clientIp || '',
    clientIsPrivate: Boolean(ctx?.clientIsPrivate),
    currentOrigin: window.location.origin,
    currentProtocol: curProto,
    lastDetectedAt: runtime.lastDetectedAt,
  };
}

export async function refreshNetworkContext({ force = false } = {}) {
  if (!runtime.apiFn) return getNetworkSnapshot();
  if (runtime.detecting && !force) return getNetworkSnapshot();
  runtime.detecting = true;
  notifyNetworkListeners();
  try {
    const data = await runtime.apiFn('api/network/context');
    if (data && data.ok) {
      runtime.netCtx = data;
      const curHost = window.location.hostname || '';
      if (data.primaryLanIp && curHost === data.primaryLanIp) {
        runtime.lanDirectReachable = true;
      } else if (data.primaryLanIp && window.location.protocol === 'http:' && !isLoopbackHostname(curHost)) {
        runtime.lanDirectReachable = await probeLanReachable(data.primaryLanIp, data.hostPort);
      } else {
        runtime.lanDirectReachable = data.suggestedMode === 'local' || data.suggestedMode === 'lan';
      }
      runtime.lastDetectedAt = Date.now();
    }
  } catch {
    // Graceful fallback using window.location only
  } finally {
    runtime.detecting = false;
    notifyNetworkListeners();
  }
  return getNetworkSnapshot();
}

export function buildLocalProxyUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    const cleanPath = u.pathname && u.pathname !== '/' ? u.pathname : '/';
    return `api/local-proxy/${encodeURIComponent(port)}${cleanPath}${u.search || ''}${u.hash || ''}`;
  } catch {
    return rawUrl;
  }
}

export function buildLanDirectUrl(rawUrl) {
  const snap = getNetworkSnapshot();
  if (!snap.primaryLanIp) return '';
  try {
    const u = new URL(rawUrl);
    if (isLoopbackHostname(u.hostname) || snap.lanIps.includes(u.hostname)) {
      u.protocol = 'http:';
      u.hostname = snap.primaryLanIp;
      return u.toString();
    }
    return rawUrl;
  } catch {
    return '';
  }
}

export function isHostLocalServiceUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (isLoopbackHostname(h)) return true;
    const ctx = runtime.netCtx;
    if (ctx) {
      if ((ctx.lanIps || []).includes(h) || (ctx.tailscaleIps || []).includes(h)) return true;
    }
    return isPrivateHostname(h);
  } catch {
    return false;
  }
}

export function resolveLocalHttpTarget(rawUrl, overrideMode = '') {
  const snap = getNetworkSnapshot();
  const pref = overrideMode || snap.routePref;
  try {
    const u = new URL(rawUrl);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    // If link points to AW's own port, jump cleanly to current origin
    if (snap.hostPort && port === snap.hostPort && (isLoopbackHostname(u.hostname) || snap.lanIps.includes(u.hostname))) {
      return {
        url: `.${u.pathname || '/'}${u.search || ''}${u.hash || ''}`,
        via: 'self',
        proxyUrl: `.${u.pathname || '/'}${u.search || ''}${u.hash || ''}`,
        directUrl: buildLanDirectUrl(rawUrl),
      };
    }
  } catch {
    // ignore
  }

  const proxyUrl = buildLocalProxyUrl(rawUrl);
  const directUrl = buildLanDirectUrl(rawUrl);

  // On the Mac itself (localhost), loopback link opens directly without proxying
  if (snap.mode === 'local' && pref === 'lan-direct') {
    return { url: rawUrl, via: 'local', proxyUrl, directUrl: rawUrl };
  }
  // In LAN HTTP mode and user prefers direct LAN speed
  if (pref === 'lan-direct' && snap.canLanDirect && directUrl) {
    return { url: directUrl, via: 'lan-direct', proxyUrl, directUrl };
  }
  // Default: always route through AW same-origin proxy (works across LAN, NAS subpath & WAN HTTPS)
  return { url: proxyUrl, via: 'proxy', proxyUrl, directUrl };
}

function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

const MAX_HIGHLIGHT_LINES = 2000;

function buildNumberedCodeHtml(content, ext, lineStart = 0, lineEnd = 0) {
  const lang = String(ext || '').replace(/^\./, '') || 'text';
  const lines = String(content || '').split(/\r?\n/);
  const useHighlight = lines.length <= MAX_HIGHLIGHT_LINES;
  const s = Number(lineStart || 0);
  const e = Number(lineEnd || s || 0);
  const rows = lines.map((line, idx) => {
    const ln = idx + 1;
    const isHit = s > 0 && ln >= s && ln <= e;
    const codeHtml = useHighlight ? highlightCode(line, lang) : escapeHtml(line);
    return `<div class="fp-code-line${isHit ? ' is-highlighted' : ''}" data-line="${ln}"><span class="fp-ln">${ln}</span><span class="fp-lc">${codeHtml || ' '}</span></div>`;
  }).join('');
  return `<div class="fp-code-view" role="region" aria-label="代码内容">${rows}</div>`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    runtime.showToastFn?.('已复制路径');
  } catch {
    runtime.showToastFn?.('复制失败，请手动选中复制');
  }
}

export async function openLocalFile(filePath, { lineStart = 0, lineEnd = 0 } = {}) {
  if (!filePath || !runtime.apiFn) return;
  runtime.sfxTapFn?.();
  try {
    const meta = await runtime.apiFn(`api/fs/meta?path=${encodeURIComponent(filePath)}`);
    if (!meta || !meta.ok) {
      runtime.showToastFn?.(meta?.error || '无法打开该本地文件', 3200);
      return;
    }

    // 1. Directory -> open in right-side workspace file explorer
    if (meta.isDir || meta.kind === 'dir') {
      if (runtime.onOpenDirFn) {
        await runtime.onOpenDirFn(meta.path);
        runtime.showToastFn?.(`已在文件树定位目录：${meta.name}`);
      } else {
        await copyText(meta.path);
      }
      return;
    }

    // 2. Image -> full-screen lightbox
    if (meta.kind === 'image') {
      if (runtime.openLightboxFn) {
        runtime.openLightboxFn(meta.browseUrl);
      } else {
        window.open(meta.browseUrl, '_blank', 'noopener');
      }
      return;
    }

    // 3. Local HTML -> open directly in new tab via path-preserving browse route so ./css ./js ./img work 100%
    if (meta.kind === 'html') {
      const win = window.open(meta.browseUrl, '_blank', 'noopener');
      if (!win) {
        // Fallback modal when mobile popup blocker intercepts window.open
        openFallbackOpenModal(meta);
      }
      return;
    }

    // 4. Video / Audio / PDF -> native media viewer modal with Range streaming + new tab & download
    if (meta.kind === 'video' || meta.kind === 'audio' || meta.kind === 'pdf') {
      openMediaPreviewModal(meta);
      return;
    }

    // 5. Markdown / Code / Text -> centered high-def preview modal with line numbers & #L highlight
    if (meta.kind === 'markdown' || meta.kind === 'code' || meta.kind === 'text') {
      openTextPreviewModal(meta, { lineStart, lineEnd });
      return;
    }

    // 6. Binary -> clean download/info modal
    openBinaryFileModal(meta);
  } catch (err) {
    runtime.showToastFn?.(err?.message || '读取本地文件失败', 3200);
  }
}

function buildPreviewHeaderHtml(meta, extraButtons = '') {
  return `
    <div class="fp-meta-bar">
      <div class="fp-path-text" title="${escapeHtml(meta.path)}">${escapeHtml(meta.path)}</div>
      <div class="fp-meta-sub">${escapeHtml(fmtBytes(meta.size))}${meta.totalLines ? ` · ${meta.totalLines} 行` : ''}${meta.truncated ? ' · 仅显示前 512 KB' : ''}</div>
    </div>
    <div class="fp-action-bar">
      ${extraButtons}
      ${runtime.onInsertCiteFn ? `<button type="button" class="btn btn-primary btn-xs" data-fp-action="cite">${ico('quote', 'ico-xs')}<span>引用到输入框</span></button>` : ''}
      <button type="button" class="btn btn-ghost btn-xs" data-fp-action="copy-path">${ico('copy', 'ico-xs')}<span>复制路径</span></button>
      ${meta.browseUrl ? `<a class="btn btn-ghost btn-xs" href="${escapeHtml(meta.browseUrl)}" target="_blank" rel="noopener">${ico('external', 'ico-xs')}<span>新窗打开</span></a>` : ''}
      ${meta.downloadUrl ? `<a class="btn btn-ghost btn-xs" href="${escapeHtml(meta.downloadUrl)}" download="${escapeHtml(meta.name)}">${ico('download', 'ico-xs')}<span>下载</span></a>` : ''}
    </div>
  `;
}

function wireCommonPreviewActions(body, meta) {
  body.querySelector('[data-fp-action="copy-path"]')?.addEventListener('click', () => copyText(meta.path));
  body.querySelector('[data-fp-action="cite"]')?.addEventListener('click', () => {
    runtime.onInsertCiteFn?.(meta.path);
    runtime.closeModalFn?.();
  });
}

function openTextPreviewModal(meta, { lineStart = 0, lineEnd = 0 } = {}) {
  if (!runtime.openModalFn) {
    window.open(meta.browseUrl, '_blank', 'noopener');
    return;
  }
  const isMd = meta.kind === 'markdown';
  let viewMode = isMd && !(lineStart > 0) ? 'rendered' : 'source';
  const lineSuffix = lineStart > 0 ? ` · L${lineStart}${lineEnd && lineEnd !== lineStart ? `-${lineEnd}` : ''}` : '';

  const renderBody = () => {
    const toggleBtn = isMd
      ? `<button type="button" class="btn btn-ghost btn-xs" data-fp-action="toggle-md">${ico('terminal', 'ico-xs')}<span>${viewMode === 'rendered' ? '查看源码' : '排版预览'}</span></button>`
      : '';
    const contentHtml = viewMode === 'rendered'
      ? `<div class="fp-md-body md">${renderMarkdown(meta.content || '')}</div>`
      : buildNumberedCodeHtml(meta.content || '', meta.ext, lineStart, lineEnd);
    return `<div class="fp-shell">${buildPreviewHeaderHtml(meta, toggleBtn)}<div class="fp-scroll-stage">${contentHtml}</div></div>`;
  };

  runtime.openModalFn(`${meta.name}${lineSuffix}`, renderBody(), (body) => {
    const rebind = () => {
      wireCommonPreviewActions(body, meta);
      body.querySelector('[data-fp-action="toggle-md"]')?.addEventListener('click', () => {
        viewMode = viewMode === 'rendered' ? 'source' : 'rendered';
        body.innerHTML = renderBody();
        rebind();
      });
      if (viewMode === 'source' && lineStart > 0) {
        const hit = body.querySelector(`.fp-code-line[data-line="${lineStart}"]`);
        if (hit) {
          requestAnimationFrame(() => hit.scrollIntoView({ block: 'center', behavior: 'smooth' }));
        }
      }
    };
    rebind();
  });
}

function openMediaPreviewModal(meta) {
  if (!runtime.openModalFn) {
    window.open(meta.browseUrl, '_blank', 'noopener');
    return;
  }
  let mediaHtml = '';
  if (meta.kind === 'video') {
    mediaHtml = `<video class="fp-video" controls playsinline preload="metadata" src="${escapeHtml(meta.browseUrl)}"></video>`;
  } else if (meta.kind === 'audio') {
    mediaHtml = `<div class="fp-audio-wrap"><audio class="fp-audio" controls preload="metadata" src="${escapeHtml(meta.browseUrl)}"></audio></div>`;
  } else if (meta.kind === 'pdf') {
    mediaHtml = `<iframe class="fp-pdf-frame" src="${escapeHtml(meta.browseUrl)}" title="${escapeHtml(meta.name)}"></iframe>`;
  }
  runtime.openModalFn(
    meta.name,
    `<div class="fp-shell">${buildPreviewHeaderHtml(meta)}<div class="fp-media-stage">${mediaHtml}</div></div>`,
    (body) => wireCommonPreviewActions(body, meta),
  );
}

function openFallbackOpenModal(meta) {
  if (!runtime.openModalFn) return;
  runtime.openModalFn(
    meta.name,
    `
      <div class="fp-shell">
        ${buildPreviewHeaderHtml(meta)}
        <p class="fp-hint">浏览器拦截了自动弹出新窗口，请点击下方按钮打开本地 HTML 页面（完整保留同目录样式、脚本与图片）：</p>
        <a class="btn btn-primary" href="${escapeHtml(meta.browseUrl)}" target="_blank" rel="noopener">${ico('external', 'ico-sm')}<span>打开 ${escapeHtml(meta.name)}</span></a>
      </div>
    `,
    (body) => wireCommonPreviewActions(body, meta),
  );
}

function openBinaryFileModal(meta) {
  if (!runtime.openModalFn) {
    window.open(meta.downloadUrl || meta.browseUrl, '_blank', 'noopener');
    return;
  }
  runtime.openModalFn(
    meta.name,
    `
      <div class="fp-shell">
        ${buildPreviewHeaderHtml(meta)}
        <p class="fp-hint">该文件为二进制格式（${escapeHtml(meta.mimeType || 'application/octet-stream')}），可直接下载或在浏览器新窗口打开。</p>
      </div>
    `,
    (body) => wireCommonPreviewActions(body, meta),
  );
}

export function handleLocalHttpLinkClick(rawUrl, event) {
  if (!rawUrl) return false;
  if (!isHostLocalServiceUrl(rawUrl)) return false;
  if (event) {
    event.preventDefault();
    event.stopPropagation();
  }
  runtime.sfxTapFn?.();
  const resolved = resolveLocalHttpTarget(rawUrl);
  const win = window.open(resolved.url, '_blank', 'noopener');
  if (!win && runtime.openModalFn) {
    const snap = getNetworkSnapshot();
    runtime.openModalFn(
      '打开本机预览服务',
      `
        <div class="fp-shell">
          <div class="fp-meta-bar">
            <div class="fp-path-text">${escapeHtml(rawUrl)}</div>
            <div class="fp-meta-sub">当前网络：${escapeHtml(snap.label)} · 已自动适配${resolved.via === 'lan-direct' ? '内网直连 Mac' : 'AW 同源安全代理'}</div>
          </div>
          <div class="fp-action-bar">
            <a class="btn btn-primary btn-xs" href="${escapeHtml(resolved.proxyUrl)}" target="_blank" rel="noopener">${ico('external', 'ico-xs')}<span>通过当前通道打开（推荐）</span></a>
            ${snap.canLanDirect && resolved.directUrl ? `<a class="btn btn-ghost btn-xs" href="${escapeHtml(resolved.directUrl)}" target="_blank" rel="noopener">${ico('zap', 'ico-xs')}<span>内网直连 Mac</span></a>` : ''}
          </div>
        </div>
      `,
    );
  }
  return true;
}

export function renderNetworkSettingsSectionHtml() {
  const snap = getNetworkSnapshot();
  const lanList = snap.lanIps.length ? snap.lanIps.join(' / ') : '未检测到';
  const tsList = snap.tailscaleIps.length ? ` · Tailscale: ${snap.tailscaleIps[0]}` : '';
  return `
    <div class="net-status-card" id="awNetworkStatusCard">
      <div class="net-status-head">
        <div class="net-status-title-row">
          <span class="net-dot ${escapeHtml(snap.badge)}"></span>
          <span class="net-status-label">${escapeHtml(snap.label)}</span>
          ${snap.viaProxy ? '<span class="net-pill">NAS / 反代中转</span>' : '<span class="net-pill">直连宿主机</span>'}
        </div>
        <button type="button" class="btn btn-ghost btn-xs" data-net-action="retest" ${snap.detecting ? 'disabled' : ''}>${ico('refresh', 'ico-xs')}<span>${snap.detecting ? '检测中...' : '重新检测'}</span></button>
      </div>
      <div class="net-status-desc">${escapeHtml(snap.desc)}</div>
      <div class="net-status-meta">
        <span>当前入口：<code>${escapeHtml(snap.currentOrigin)}</code></span>
        <span>宿主机内网：<code>${escapeHtml(lanList)}${snap.hostPort ? `:${snap.hostPort}` : ''}</code>${escapeHtml(tsList)}</span>
      </div>
      <div class="net-route-row">
        <div class="net-route-label">本机服务链接（如 <code>127.0.0.1:PORT</code>）默认打开方式</div>
        <div class="seg-group net-route-seg" role="radiogroup" aria-label="本机服务链接选路模式">
          <button type="button" class="seg-btn${snap.routePref === 'proxy' ? ' active' : ''}" data-net-route="proxy">智能同源中转（推荐）</button>
          <button type="button" class="seg-btn${snap.routePref === 'lan-direct' ? ' active' : ''}" data-net-route="lan-direct">内网优先直连 Mac</button>
        </div>
      </div>
    </div>
  `;
}

export function bindNetworkSettingsSection(rootEl) {
  if (!rootEl) return;
  const card = rootEl.querySelector('#awNetworkStatusCard');
  if (!card || card.dataset.netBound === '1') return;
  card.dataset.netBound = '1';
  card.querySelector('[data-net-action="retest"]')?.addEventListener('click', async () => {
    runtime.sfxTapFn?.();
    await refreshNetworkContext({ force: true });
    const latest = rootEl.querySelector('#awNetworkStatusCard');
    if (latest) {
      const wrap = document.createElement('div');
      wrap.innerHTML = renderNetworkSettingsSectionHtml();
      const fresh = wrap.firstElementChild;
      if (fresh) {
        latest.replaceWith(fresh);
        bindNetworkSettingsSection(rootEl);
      }
    }
    const snap = getNetworkSnapshot();
    runtime.showToastFn?.(`网络检测完成：${snap.label}`);
  });
  card.querySelectorAll('[data-net-route]').forEach((btn) => {
    btn.addEventListener('click', () => {
      runtime.sfxTapFn?.();
      const mode = btn.getAttribute('data-net-route');
      setLocalRoutePref(mode);
      card.querySelectorAll('[data-net-route]').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-net-route') === mode);
      });
      runtime.showToastFn?.(mode === 'lan-direct' ? '内网环境下将优先直连 Mac IP（外网仍自动中转）' : '已切换为智能同源中转（内外网通用零报错）');
    });
  });
}

export function syncSidebarNetworkBadge(el) {
  if (!el) return;
  const snap = getNetworkSnapshot();
  el.className = `sidebar-net-pill ${snap.badge}`;
  el.classList.remove('hidden');
  el.innerHTML = `<span class="net-dot ${escapeHtml(snap.badge)}"></span><span>${escapeHtml(snap.short)}</span>`;
  el.title = `当前网络：${snap.label}（点击查看网络与链接路由设置）`;
}

export function initLocalLinkRuntime(opts = {}) {
  runtime.apiFn = opts.api || null;
  runtime.openModalFn = opts.openModal || null;
  runtime.closeModalFn = opts.closeModal || null;
  runtime.openLightboxFn = opts.openLightbox || null;
  runtime.showToastFn = opts.showToast || null;
  runtime.onOpenDirFn = opts.onOpenDir || null;
  runtime.onInsertCiteFn = opts.onInsertCite || null;
  runtime.onOpenConvFn = opts.onOpenConv || null;
  runtime.sfxTapFn = opts.sfxTap || null;

  // Global delegated click interceptor for chat & preview links
  if (!window.__awLocalLinkBound) {
    window.__awLocalLinkBound = true;
    document.addEventListener('click', (e) => {
      const fileChip = e.target.closest?.('[data-local-file]');
      if (fileChip) {
        e.preventDefault();
        e.stopPropagation();
        const filePath = fileChip.getAttribute('data-local-file') || '';
        const lineStart = Number(fileChip.getAttribute('data-line-start') || 0);
        const lineEnd = Number(fileChip.getAttribute('data-line-end') || 0);
        openLocalFile(filePath, { lineStart, lineEnd });
        return;
      }

      const convChip = e.target.closest?.('[data-conv-link]');
      if (convChip) {
        e.preventDefault();
        e.stopPropagation();
        const convId = convChip.getAttribute('data-conv-link') || '';
        if (convId && runtime.onOpenConvFn) {
          runtime.sfxTapFn?.();
          runtime.onOpenConvFn(convId);
        }
        return;
      }

      const localHttp = e.target.closest?.('a[data-local-http-url]');
      if (localHttp) {
        const rawUrl = localHttp.getAttribute('data-local-http-url') || localHttp.getAttribute('href') || '';
        handleLocalHttpLinkClick(rawUrl, e);
        return;
      }

      // Also catch any plain anchor inside .md or .md-body pointing to localhost / 127.0.0.1 / host LAN IP
      const anyMdLink = e.target.closest?.('.md a[href], .md-body a[href]');
      if (anyMdLink) {
        const href = anyMdLink.getAttribute('href') || '';
        if (/^https?:\/\//i.test(href) && isHostLocalServiceUrl(href)) {
          handleLocalHttpLinkClick(href, e);
        }
      }
    });

    window.addEventListener('online', () => {
      refreshNetworkContext({ force: true });
    });
  }

  refreshNetworkContext({ force: true });
}
