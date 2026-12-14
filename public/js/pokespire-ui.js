/* ==========================================================================
   pokespire-ui.js — Refined Glass UI Engine (AW Workbench)
   Zero-heat pure math: GPU translate3d sliding capsules, desktop-only
   single-snapshot micro-tilt cards (never on chat text bubbles), SpireUIStack
   layered modal depth retreat, and 160ms golden-easing stage push.
   ========================================================================== */

const FINE_POINTER_MQ = window.matchMedia('(hover: hover) and (pointer: fine)');
const REDUCED_MOTION_MQ = window.matchMedia('(prefers-reduced-motion: reduce)');

export function getUiStyle() {
  return document.documentElement.dataset.uiStyle === 'classic' ? 'classic' : 'pokespire';
}

export function getMotionTier() {
  if (REDUCED_MOTION_MQ.matches) return 'minimal';
  const saved = document.documentElement.dataset.motionTier;
  if (saved === 'standard' || saved === 'minimal') return saved;
  return 'flagship';
}

export function isPokespireActive() {
  return getUiStyle() === 'pokespire';
}

// --- 1. GPU translate3d Sliding Capsule Tabs ---
function updateOneTabBar(container) {
  if (!container) return;
  const active = container.querySelector('.active');
  let pill = container.querySelector(':scope > .ps-tab-indicator');
  if (!isPokespireActive() || !active) {
    if (pill) pill.remove();
    return;
  }
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'ps-tab-indicator';
    pill.setAttribute('aria-hidden', 'true');
    container.prepend(pill);
  }
  const cRect = container.getBoundingClientRect();
  const aRect = active.getBoundingClientRect();
  if (cRect.width === 0 || aRect.width === 0) {
    pill.style.opacity = '0';
    return;
  }
  const left = aRect.left - cRect.left + container.scrollLeft;
  const top = aRect.top - cRect.top;
  pill.style.width = `${Math.round(aRect.width)}px`;
  pill.style.height = `${Math.round(aRect.height)}px`;
  pill.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  pill.style.opacity = '1';
}

let tabSyncRaf = 0;
export function syncSlidingTabs(root = document) {
  cancelAnimationFrame(tabSyncRaf);
  tabSyncRaf = requestAnimationFrame(() => {
    const bars = root.querySelectorAll('[data-sliding-tabs]');
    bars.forEach(updateOneTabBar);
  });
}

// --- 2. Pure-Math Micro-Tilt & Specular Sheen (Desktop Fine Pointer ONLY) ---
const TILT_SELECTOR = '.worker-card, .ws-card, .lock-card, .swarm-hero, .empty-state';
const TILT_RECT_TTL_MS = 250;
let activeTiltEl = null;
let cachedTiltRect = null;
let cachedTiltRectAt = 0;

function clearTilt(el) {
  if (!el) return;
  el.style.removeProperty('--ps-rx');
  el.style.removeProperty('--ps-ry');
  el.style.removeProperty('--ps-sx');
  el.style.removeProperty('--ps-sy');
  el.classList.remove('ps-tilting');
}

export function initTiltDelegation() {
  document.addEventListener('scroll', () => {
    cachedTiltRect = null;
    cachedTiltRectAt = 0;
  }, { passive: true, capture: true });

  document.addEventListener('pointerover', (e) => {
    if (!isPokespireActive() || !FINE_POINTER_MQ.matches || getMotionTier() === 'minimal') return;
    const card = e.target?.closest?.(TILT_SELECTOR);
    if (!card || card === activeTiltEl) return;
    if (activeTiltEl) clearTilt(activeTiltEl);
    activeTiltEl = card;
    cachedTiltRect = card.getBoundingClientRect();
    cachedTiltRectAt = performance.now();
    card.classList.add('ps-tilting');
  }, { passive: true });

  document.addEventListener('pointermove', (e) => {
    if (!activeTiltEl || !isPokespireActive() || !FINE_POINTER_MQ.matches || getMotionTier() === 'minimal') return;
    if (!activeTiltEl.isConnected) {
      activeTiltEl = null;
      cachedTiltRect = null;
      cachedTiltRectAt = 0;
      return;
    }
    const now = performance.now();
    if (!cachedTiltRect || now - cachedTiltRectAt > TILT_RECT_TTL_MS) {
      cachedTiltRect = activeTiltEl.getBoundingClientRect();
      cachedTiltRectAt = now;
    }
    const r = cachedTiltRect;
    if (r.width <= 0 || r.height <= 0) return;
    const nx = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
    const maxDeg = getMotionTier() === 'flagship' ? 4.2 : 2.2;
    const rx = (-ny * maxDeg).toFixed(2);
    const ry = (nx * maxDeg).toFixed(2);
    const sx = (((nx + 1) * 50)).toFixed(1);
    const sy = (((ny + 1) * 50)).toFixed(1);
    activeTiltEl.style.setProperty('--ps-rx', `${rx}deg`);
    activeTiltEl.style.setProperty('--ps-ry', `${ry}deg`);
    activeTiltEl.style.setProperty('--ps-sx', `${sx}%`);
    activeTiltEl.style.setProperty('--ps-sy', `${sy}%`);
  }, { passive: true });

  document.addEventListener('pointerout', (e) => {
    if (!activeTiltEl) return;
    if (!e.relatedTarget || !activeTiltEl.contains(e.relatedTarget)) {
      clearTilt(activeTiltEl);
      activeTiltEl = null;
      cachedTiltRect = null;
    }
  }, { passive: true });
}

// --- 3. SpireUIStack — Layered Modal / Overlay Depth Retreat ---
const uiStack = [];

function syncStackVisual() {
  const hasOverlay = uiStack.length > 0;
  document.body.classList.toggle('modal-open', hasOverlay);
  const shell = document.getElementById('appShell');
  if (shell) {
    shell.classList.toggle('ps-focus-blur', hasOverlay);
    shell.classList.toggle('ps-stacked-bg', hasOverlay && isPokespireActive() && getMotionTier() !== 'minimal');
  }
}

export const SpireUIStack = {
  push(id, onClose) {
    const idx = uiStack.findIndex((x) => x.id === id);
    if (idx >= 0) uiStack.splice(idx, 1);
    uiStack.push({ id, onClose, prevFocus: document.activeElement });
    syncStackVisual();
  },
  pop(id) {
    const idx = id ? uiStack.findIndex((x) => x.id === id) : uiStack.length - 1;
    if (idx < 0) {
      syncStackVisual();
      return;
    }
    const [removed] = uiStack.splice(idx, 1);
    syncStackVisual();
    try {
      if (removed?.prevFocus && removed.prevFocus.isConnected && typeof removed.prevFocus.focus === 'function') {
        removed.prevFocus.focus({ preventScroll: true });
      }
    } catch {}
  },
  closeTop() {
    if (!uiStack.length) return false;
    const top = uiStack[uiStack.length - 1];
    try {
      if (typeof top.onClose === 'function') top.onClose();
      else this.pop(top.id);
    } finally {
      const stillIdx = uiStack.findIndex((x) => x.id === top.id);
      if (stillIdx >= 0) uiStack.splice(stillIdx, 1);
      syncStackVisual();
    }
    return true;
  },
  depth() {
    return uiStack.length;
  },
};

// --- 4. Fast 160ms Stage Transition (Zero Blocking) ---
let stageAnimTimer = 0;
export function triggerStagePush(el) {
  if (!el || !isPokespireActive() || getMotionTier() === 'minimal') return;
  clearTimeout(stageAnimTimer);
  el.classList.remove('ps-stage-enter');
  void el.offsetWidth;
  el.classList.add('ps-stage-enter');
  stageAnimTimer = setTimeout(() => {
    el.classList.remove('ps-stage-enter');
  }, 220);
}

// --- 5. Global Resize & Escape Listeners ---
export function initPokespireUI() {
  initTiltDelegation();
  window.addEventListener('resize', () => syncSlidingTabs(), { passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && SpireUIStack.depth() > 0) {
      e.preventDefault();
      e.stopPropagation();
      SpireUIStack.closeTop();
    }
  }, true);
}
