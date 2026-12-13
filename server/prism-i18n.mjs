import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PRISM_CACHE_PATH = path.join(os.homedir(), '.gemini', 'config', 'obsidian-prism-thought-cache.json');
const CJK_RE = /[\u4e00-\u9fff]/;

let cacheState = {
  mtimeMs: 0,
  checkedAt: 0,
  titleMap: new Map(), // lower(original) -> zh
  toolMap: new Map(), // lower(original) -> zh
};

function parseShortDict(dictObj) {
  const map = new Map();
  const aiPreferred = new Set();
  if (!dictObj || typeof dictObj !== 'object') return map;

  for (const [key, val] of Object.entries(dictObj)) {
    if (typeof val !== 'string') continue;
    const translated = val.trim();
    if (!translated || !CJK_RE.test(translated)) continue;

    // Key format: "<engine>:<lang>:<original text>" e.g. "ai:zh-CN:Website Updates"
    const first = key.indexOf(':');
    const second = first >= 0 ? key.indexOf(':', first + 1) : -1;
    if (first < 0 || second < 0) continue;

    const engine = key.slice(0, first).toLowerCase();
    const lang = key.slice(first + 1, second).toLowerCase();
    const orig = key.slice(second + 1).trim();
    if (!orig || !lang.startsWith('zh')) continue;

    const normOrig = orig.toLowerCase();
    const isAi = engine === 'ai';
    if (!map.has(normOrig) || (isAi && !aiPreferred.has(normOrig))) {
      map.set(normOrig, translated);
      if (isAi) aiPreferred.add(normOrig);
    }
  }
  return map;
}

export function loadPrismTranslations(force = false) {
  const now = Date.now();
  if (!force && now - cacheState.checkedAt < 2500) {
    return cacheState;
  }
  cacheState.checkedAt = now;

  try {
    if (!fs.existsSync(PRISM_CACHE_PATH)) {
      if (cacheState.titleMap.size > 0 || cacheState.toolMap.size > 0) {
        cacheState = { mtimeMs: 0, checkedAt: now, titleMap: new Map(), toolMap: new Map() };
      }
      return cacheState;
    }
    const st = fs.statSync(PRISM_CACHE_PATH);
    if (!force && st.mtimeMs === cacheState.mtimeMs) {
      return cacheState;
    }
    const doc = JSON.parse(fs.readFileSync(PRISM_CACHE_PATH, 'utf8'));
    cacheState = {
      mtimeMs: st.mtimeMs,
      checkedAt: now,
      titleMap: parseShortDict(doc?.titleShort),
      toolMap: parseShortDict(doc?.toolShort),
    };
  } catch {
    // Graceful fallback if cache is mid-write or unavailable
  }
  return cacheState;
}

export function translatePrismTitle(rawTitle = '') {
  const src = String(rawTitle || '').trim();
  if (!src) return '';
  if (CJK_RE.test(src)) return src;
  const { titleMap } = loadPrismTranslations(false);
  return titleMap.get(src.toLowerCase()) || src;
}

export function translatePrismTool(rawSummary = '') {
  const src = String(rawSummary || '').trim();
  if (!src) return '';
  if (CJK_RE.test(src)) return src;
  const { toolMap } = loadPrismTranslations(false);
  return toolMap.get(src.toLowerCase()) || src;
}
