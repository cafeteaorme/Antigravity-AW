/* ==========================================================================
   sfx.js — Zero-Asset Web Audio API Procedural Sound Synthesizer
   3-channel independent refined tactile audio palette:
   - Channel 1 (Action): send, slash command, success, error
   - Channel 2 (Nav): tap, toggle, modal open/close, page switch
   - Channel 3 (Chime): task completion & approval attention chime
   Auto-detects storage prefix ('codexlan' vs 'agylan') or accepts sfx.init().
   ========================================================================== */

let ctx = null;
let noiseBuf = null;
let lastTickAt = 0;

function storageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {}
}

function detectStoragePrefix() {
  try {
    if (typeof document !== 'undefined') {
      const explicit = document.documentElement?.dataset?.sfxPrefix;
      if (explicit && /^[a-z0-9_-]+$/i.test(explicit)) return explicit;
    }
    const path = (typeof location !== 'undefined' && location.pathname ? location.pathname : '').toLowerCase();
    if (/(?:^|\/)codex(?:\/|$|-)/.test(path)) return 'codexlan';
    if (/(?:^|\/)(?:antigravity|agy)(?:\/|$|-)/.test(path)) return 'agylan';

    if (typeof document !== 'undefined') {
      const title = String(document.title || '').toLowerCase();
      if (title.includes('codex')) return 'codexlan';
      if (title.includes('antigravity')) return 'agylan';
      const appTitle = String(
        document.querySelector?.('meta[name="apple-mobile-web-app-title"]')?.getAttribute('content') || '',
      ).toLowerCase();
      if (appTitle.includes('codex')) return 'codexlan';
      if (appTitle.includes('antigravity')) return 'agylan';
    }
  } catch {}
  return 'agylan';
}

let storagePrefix = detectStoragePrefix();
let actionSfxEnabled = true;
let navSfxEnabled = true;
let chimeEnabled = true;
let masterVol = 0.8;

function keyFor(suffix) {
  return `${storagePrefix}_${suffix}`;
}

function loadSettings() {
  actionSfxEnabled = storageGet(keyFor('sfx')) !== '0';
  const savedNavSfx = storageGet(keyFor('sfx_nav'));
  navSfxEnabled = savedNavSfx === null ? actionSfxEnabled : savedNavSfx !== '0';
  chimeEnabled = storageGet(keyFor('chime')) !== '0';
  masterVol = Number(storageGet(keyFor('sfx_vol')) || '0.8');
  if (!Number.isFinite(masterVol) || masterVol < 0 || masterVol > 1) masterVol = 0.8;
}

loadSettings();

function ensureCtx(force = false) {
  if (!force && !actionSfxEnabled && !navSfxEnabled && !chimeEnabled) return null;
  const AudioCtx = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
  if (!AudioCtx) return null;
  if (!ctx) {
    try {
      ctx = new AudioCtx();
    } catch {
      return null;
    }
  }
  if (ctx.state === 'suspended') {
    try {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {}
  }
  if (!noiseBuf && ctx) {
    const len = Math.floor(ctx.sampleRate * 0.5);
    noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = Math.random() * 2 - 1;
    }
  }
  return ctx;
}

function playTone(freq, dur, type, gainPeak, freqEnd = null, delay = 0) {
  const ac = ensureCtx(true);
  if (!ac || ac.state !== 'running') return;
  const peak = Math.max(0.0005, gainPeak * masterVol);
  const t0 = ac.currentTime + delay;
  const osc = ac.createOscillator();
  osc.type = type || 'sine';
  osc.frequency.setValueAtTime(freq, t0);
  if (freqEnd && freqEnd !== freq) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(55, freqEnd), t0 + dur);
  }
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(peak, t0 + Math.min(0.012, dur * 0.25));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g);
  g.connect(ac.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.025);
}

function playFilteredNoise(dur, gainPeak, filterType, freqStart, freqEnd, qVal = 1.5, delay = 0, attackSec = 0.008) {
  const ac = ensureCtx(true);
  if (!ac || ac.state !== 'running' || !noiseBuf) return;
  const peak = Math.max(0.0005, gainPeak * masterVol);
  const t0 = ac.currentTime + delay;
  const src = ac.createBufferSource();
  src.buffer = noiseBuf;

  const filter = ac.createBiquadFilter();
  filter.type = filterType || 'bandpass';
  filter.Q.value = qVal;
  filter.frequency.setValueAtTime(Math.max(80, freqStart), t0);
  if (freqEnd && freqEnd !== freqStart) {
    filter.frequency.exponentialRampToValueAtTime(Math.max(80, freqEnd), t0 + dur);
  }

  const g = ac.createGain();
  const atk = Math.min(attackSec, dur * 0.4);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(peak, t0 + Math.max(0.002, atk));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

  src.connect(filter);
  filter.connect(g);
  g.connect(ac.destination);
  src.start(t0);
  src.stop(t0 + dur + 0.025);
}

function canTick(gapMs = 26) {
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  if (now - lastTickAt < gapMs) return false;
  lastTickAt = now;
  return true;
}

function isPokespire() {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.uiStyle === 'pokespire';
}

export const sfx = {
  // Optional initialization to override auto-detected localStorage prefix ('codexlan' | 'agylan')
  init(opts = {}) {
    const nextPrefix = typeof opts === 'string' ? opts : (opts?.prefix || opts?.storagePrefix);
    if (nextPrefix && /^[a-z0-9_-]+$/i.test(String(nextPrefix))) {
      storagePrefix = String(nextPrefix);
    } else {
      storagePrefix = detectStoragePrefix();
    }
    loadSettings();
    return sfx;
  },
  getStoragePrefix: () => storagePrefix,
  setStoragePrefix(prefix) {
    if (prefix && /^[a-z0-9_-]+$/i.test(String(prefix))) {
      storagePrefix = String(prefix);
      loadSettings();
    }
  },

  // Channel 1: Action feedback (send, slash command, success, error)
  isActionEnabled: () => actionSfxEnabled,
  setActionEnabled(val) {
    actionSfxEnabled = Boolean(val);
    storageSet(keyFor('sfx'), actionSfxEnabled ? '1' : '0');
  },
  // Backwards-compatible aliases
  isUiEnabled: () => actionSfxEnabled,
  setUiEnabled(val) {
    actionSfxEnabled = Boolean(val);
    storageSet(keyFor('sfx'), actionSfxEnabled ? '1' : '0');
  },
  // Channel 2: UI micro-interactions (switch/tap, fold/toggle, modal/drawer, page switch)
  isNavEnabled: () => navSfxEnabled,
  setNavEnabled(val) {
    navSfxEnabled = Boolean(val);
    storageSet(keyFor('sfx_nav'), navSfxEnabled ? '1' : '0');
  },
  // Channel 3: Task completion & approval chimes
  isChimeEnabled: () => chimeEnabled,
  setChimeEnabled(val) {
    chimeEnabled = Boolean(val);
    storageSet(keyFor('chime'), chimeEnabled ? '1' : '0');
  },
  getVolume: () => masterVol,
  setVolume(v) {
    const num = Math.max(0.1, Math.min(1, Number(v) || 0.8));
    masterVol = num;
    storageSet(keyFor('sfx_vol'), String(num));
  },

  // Porcelain magnetic detent click (tabs, filters, cards, picker items) — Nav channel
  tap() {
    if (!navSfxEnabled || !canTick(28)) return;
    if (isPokespire()) {
      playTone(1640, 0.026, 'sine', 0.032, 1080, 0);
      playTone(740, 0.022, 'triangle', 0.022, 510, 0.002);
      playFilteredNoise(0.012, 0.02, 'highpass', 3000, 4200, 1.2, 0, 0.002);
    } else {
      playTone(540, 0.042, 'sine', 0.024, 640, 0);
    }
  },

  // Fold/unfold or boolean toggle snap — Nav channel
  toggle(on = true) {
    if (!navSfxEnabled || !canTick(28)) return;
    if (on) {
      playTone(520, 0.055, 'sine', 0.034, 780, 0);
      playFilteredNoise(0.018, 0.022, 'bandpass', 2200, 3400, 1.6, 0, 0.003);
    } else {
      playTone(680, 0.055, 'sine', 0.03, 440, 0);
      playFilteredNoise(0.018, 0.018, 'bandpass', 2600, 1500, 1.6, 0, 0.003);
    }
  },

  // Slash command or quick chip insert — Action channel
  command() {
    if (!actionSfxEnabled || !canTick(35)) return;
    playFilteredNoise(0.055, 0.032, 'bandpass', 1200, 2800, 1.5, 0, 0.006);
    playTone(587.33, 0.08, 'sine', 0.038, 880, 0.01);
  },

  // Prompt sent whoosh + soft harmonic pop — Action channel
  send() {
    if (!actionSfxEnabled) return;
    playFilteredNoise(0.11, 0.048, 'bandpass', 720, 2300, 1.5, 0, 0.012);
    playTone(392, 0.1, 'sine', 0.042, 659.25, 0.01);
    if (isPokespire()) {
      playTone(783.99, 0.13, 'triangle', 0.024, 987.77, 0.04);
    }
  },

  // Modal / Drawer / Picker open & close — Nav channel
  modalOpen() {
    if (!navSfxEnabled || !canTick(40)) return;
    playFilteredNoise(0.09, 0.038, 'bandpass', 900, 2400, 1.5, 0, 0.01);
    playTone(360, 0.11, 'sine', 0.036, 580, 0.008);
  },
  modalClose() {
    if (!navSfxEnabled || !canTick(40)) return;
    playFilteredNoise(0.08, 0.032, 'bandpass', 2100, 760, 1.5, 0, 0.008);
    playTone(520, 0.095, 'sine', 0.03, 310, 0.008);
  },

  // Conversation switch gentle page turn — Nav channel
  pageSwitch() {
    if (!navSfxEnabled || !canTick(45)) return;
    playFilteredNoise(0.065, 0.028, 'bandpass', 1100, 2100, 1.4, 0, 0.008);
    playTone(460, 0.06, 'sine', 0.022, 560, 0.005);
  },

  // Success feedback (copy, save, create session, unlock) — Action channel
  success() {
    if (!actionSfxEnabled) return;
    playTone(523.25, 0.13, 'sine', 0.046, null, 0);
    playTone(783.99, 0.2, 'sine', 0.044, 1046.5, 0.075);
  },

  // Subtle muted thud for error / cancel — Action channel
  error() {
    if (!actionSfxEnabled) return;
    playTone(260, 0.12, 'triangle', 0.042, 165, 0);
  },

  // Task completion chime (gentle silver triad chime)
  done() {
    if (!chimeEnabled) return;
    if (isPokespire()) {
      const notes = [
        { f: 523.25, d: 0.34, g: 0.046, t: 0.00 },
        { f: 659.25, d: 0.38, g: 0.042, t: 0.06 },
        { f: 1046.5, d: 0.56, g: 0.034, t: 0.13 },
      ];
      notes.forEach((n) => playTone(n.f, n.d, 'sine', n.g, n.f * 0.997, n.t));
      playFilteredNoise(0.18, 0.018, 'highpass', 2600, 1600, 0.9, 0.04, 0.03);
    } else {
      playTone(523.25, 0.3, 'sine', 0.055, null, 0);
    }
  },

  // Permission / Question attention chime
  permission() {
    if (!chimeEnabled) return;
    playTone(659.25, 0.15, 'sine', 0.052, null, 0);
    playTone(880, 0.24, 'sine', 0.048, null, 0.11);
  },

  // Preview demo sequence in Settings
  demo() {
    playTone(523.25, 0.14, 'sine', 0.048, null, 0);
    playTone(659.25, 0.18, 'sine', 0.046, null, 0.08);
    playTone(783.99, 0.24, 'sine', 0.044, null, 0.16);
    playTone(1046.5, 0.42, 'sine', 0.036, 1042, 0.24);
  },
};
