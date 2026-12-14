import { getConfig, getNetworkAddresses } from './config.mjs';

const PLACEHOLDER_SEGMENTS = new Set(['title', 'body', 'subtitle', 'content', '这里改成你自己的推送内容', '推送内容']);

function safeDecodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return String(seg || '');
  }
}

export function resolvePublicBaseUrl() {
  const cfg = getConfig();
  let base = String(cfg.publicBaseUrl || process.env.AGY_LAN_PUBLIC_URL || '').trim();
  if (!base) {
    const port = Number(process.env.AGY_LAN_PORT || cfg.port || 8787);
    const addrs = getNetworkAddresses(port);
    base = addrs.tailscale?.[0]?.url || addrs.lan?.[0]?.url || '';
  }
  return /^https?:\/\//i.test(base) ? base : '';
}

export function buildConvDeepLink(convId) {
  const id = String(convId || '').trim();
  if (!id) return '';
  const base = resolvePublicBaseUrl();
  if (!base) return '';
  try {
    const u = new URL(base);
    u.searchParams.set('conv', id);
    return u.toString();
  } catch {
    return '';
  }
}

export function normalizeBarkEndpoint(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const segs = parsed.pathname.split('/').filter(Boolean);
  const extraParams = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    const kl = k.toLowerCase();
    // Drop Bark App default example query params that override our real group/title/body
    if (kl === 'group' && String(v).toLowerCase() === 'example') continue;
    if (kl === 'title' || kl === 'body' || kl === 'subtitle') continue;
    if (v !== '') extraParams[k] = v;
  }

  // Case A: Explicit /push endpoint (e.g. https://api.day.app/push)
  if (segs.length >= 1 && segs[segs.length - 1].toLowerCase() === 'push') {
    return {
      endpoint: `${parsed.origin}/${segs.join('/')}`,
      deviceKey: extraParams.device_key || '',
      extraParams,
      isPushApi: true,
    };
  }

  // Case B: Standard https://api.day.app/<DEVICE_KEY>[/title/body?...]
  // Strip ONLY trailing placeholder path segments (/title/body) so self-hosted subpaths like
  // https://nas.example.com/bark/<DEVICE_KEY> are preserved verbatim!
  if (segs.length >= 1) {
    const decodedSegs = segs.map((s) => safeDecodeSegment(s));
    const deviceKey = decodedSegs[0];
    const rest = decodedSegs.slice(1).map((s) => s.toLowerCase());
    const looksLikeStandardKeyUrl = segs.length === 1
      || (segs.length <= 4 && rest.every((s) => PLACEHOLDER_SEGMENTS.has(s)));
    if (looksLikeStandardKeyUrl) {
      return {
        endpoint: `${parsed.origin}/${encodeURIComponent(deviceKey)}`,
        deviceKey,
        extraParams,
        isPushApi: false,
      };
    }
    // Strip trailing placeholder segments on subpath self-hosted URLs (e.g. /bark/<key>/title/body)
    const kept = [...segs];
    while (kept.length > 1 && PLACEHOLDER_SEGMENTS.has(safeDecodeSegment(kept[kept.length - 1]).toLowerCase())) {
      kept.pop();
    }
    return {
      endpoint: `${parsed.origin}/${kept.join('/')}`,
      deviceKey: safeDecodeSegment(kept[kept.length - 1] || ''),
      extraParams,
      isPushApi: false,
    };
  }

  return {
    endpoint: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    deviceKey: '',
    extraParams,
    isPushApi: false,
  };
}

function buildBarkPayload({ title, body, group, sound, url, extraParams = {}, deviceKey = '', isPushApi = false }) {
  const cleanTitle = String(title || 'Antigravity AW').trim().slice(0, 120);
  const cleanBody = String(body || '').trim().slice(0, 1000) || cleanTitle;
  const payload = {
    ...extraParams,
    title: cleanTitle,
    body: cleanBody,
    group: group || extraParams.group || 'Antigravity AW',
    sound: sound || extraParams.sound || 'bell',
  };
  if (url) payload.url = url;
  if (isPushApi && deviceKey && !payload.device_key) {
    payload.device_key = deviceKey;
  }
  if (payload.ttl !== undefined) {
    const n = Number(payload.ttl);
    if (Number.isFinite(n) && n > 0) payload.ttl = n;
    else delete payload.ttl;
  }
  return payload;
}

export async function sendBark({ title, body, group = 'Antigravity AW', url = '', convId = '' }) {
  const cfg = getConfig();
  const bark = cfg.bark || {};
  if (!bark.enabled || !bark.url) return { sent: false, reason: 'disabled' };

  const target = normalizeBarkEndpoint(bark.url);
  if (!target) {
    return { sent: false, reason: 'invalid_url' };
  }

  const finalUrl = String(url || '').trim() || (convId ? buildConvDeepLink(convId) : '');

  try {
    const payload = buildBarkPayload({
      title,
      body,
      group,
      sound: bark.sound || 'bell',
      url: finalUrl,
      extraParams: target.extraParams,
      deviceKey: target.deviceKey,
      isPushApi: target.isPushApi,
    });

    const res = await fetch(target.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(6000),
    });
    await res.body?.cancel().catch(() => {});
    return { sent: res.ok, status: res.status };
  } catch (err) {
    return { sent: false, error: err?.message || String(err) };
  }
}

export async function testBark(customUrl, sound = 'bell') {
  const target = normalizeBarkEndpoint(customUrl);
  if (!target) {
    throw new Error('Bark 地址需以 https:// 或 http:// 开头');
  }
  const payload = buildBarkPayload({
    title: 'Antigravity AW',
    body: 'Bark 推送测试成功！任务完成、等待选择或审批时将推送真实标题与回复摘要。',
    group: 'Antigravity AW',
    sound,
    url: resolvePublicBaseUrl(),
    extraParams: target.extraParams,
    deviceKey: target.deviceKey,
    isPushApi: target.isPushApi,
  });
  const res = await fetch(target.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  await res.body?.cancel().catch(() => {});
  if (!res.ok) {
    throw new Error(`Bark 返回 HTTP ${res.status}`);
  }
  return { ok: true, normalizedEndpoint: target.endpoint };
}
