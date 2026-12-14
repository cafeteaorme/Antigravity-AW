/* ==========================================================================
   spire-update-guard.js — Non-intrusive Update Prompt Runtime
   - Dual-insurance version check: version.json / health API (no-store) + SW
   - Triggers: initial delay (2s) + visibility/focus (30s debounce) + 5m poll
   - Zero errors on local file protocol or offline; session-scoped dismiss memory
   - Inline 2-step confirmation hook for unsaved drafts / active tasks
   - Cache-busting reload with automatic _ugv URL cleanup on boot
   ========================================================================== */

(function (global) {
  "use strict";

  if (!global || global.SpireUpdateGuard) return;

  var URL_BUST_PARAM = "_ugv";
  var SVG_REFRESH =
    '<svg class="sug-ico sug-ico--refresh" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>' +
    '<path d="M3 3v5h5"/>' +
    '<path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/>' +
    '<path d="M16 16h5v5"/>' +
    "</svg>";

  function cleanBustParamOnBoot() {
    try {
      if (!global.location || !global.history || !global.history.replaceState) return;
      var u = new URL(global.location.href);
      if (!u.searchParams.has(URL_BUST_PARAM)) return;
      u.searchParams.delete(URL_BUST_PARAM);
      var next = u.pathname + (u.search ? u.search : "") + (u.hash ? u.hash : "");
      global.history.replaceState(global.history.state, "", next);
    } catch (_) {}
  }

  function formatVersionBadge(ver) {
    var s = String(ver || "").trim();
    if (!s) return "";
    if (/^[vV]\d/.test(s)) return s;
    if (/^\d+\.\d+/.test(s)) return "v" + s;
    return s;
  }

  function isSemanticVersion(ver) {
    var s = String(ver || "").trim();
    return /^[vV]?\d+\.\d+/.test(s);
  }

  function buildNoStoreUrl(rawUrl) {
    try {
      var u = new URL(rawUrl, global.location.href);
      u.searchParams.set("_t", String(Date.now()));
      return u.toString();
    } catch (_) {
      var sep = rawUrl.indexOf("?") >= 0 ? "&" : "?";
      return rawUrl + sep + "_t=" + Date.now();
    }
  }

  function createInstance(userOpts) {
    var opts = Object.assign(
      {
        siteId: "site",
        versionUrl: "./version.json",
        currentBuild: "",
        currentVersion: "",
        initialDelayMs: 2000,
        pollIntervalMs: 300000,
        minCheckGapMs: 30000,
        swRegistration: null,
        swUrl: "",
        swScope: "./",
        clearCachePrefixes: null,
        preserveCachePrefixes: ["media", "thumb", "art"],
        topOffset: "",
        topOffsetLandscape: "",
        themeClass: "",
        copy: null,
        getCopy: null,
        parseResponse: null,
        beforeUpdate: null,
        onAvailable: null,
        onShow: null,
        onDismiss: null,
        useQueryBust: true,
        disabled: false,
      },
      userOpts || {}
    );

    cleanBustParamOnBoot();

    var state = {
      baselineBuild: String(opts.currentBuild || "").trim(),
      baselineVersion: String(opts.currentVersion || "").trim(),
      latestBuild: "",
      latestVersion: "",
      hasUpdate: false,
      source: "",
      visible: false,
      busy: false,
      confirming: false,
      confirmMessage: "",
      confirmTimer: null,
      lastCheckAt: 0,
      pollTimer: null,
      initTimer: null,
      swReg: opts.swRegistration || null,
      waitingSw: null,
      reloading: false,
      hostEl: null,
      pillEl: null,
      msgEl: null,
      verEl: null,
      updateBtn: null,
      updateLabelEl: null,
      laterBtn: null,
    };

    var storageKey = "spire-ug-dismiss:" + String(opts.siteId || "site");

    function resolveCopy() {
      var base = {
        message: "发现新版本",
        updateBtn: "立即更新",
        confirmBtn: "确认更新",
        updatingBtn: "正在更新",
        laterBtn: "稍后",
        ariaLabel: "网站版本更新提示",
      };
      var custom = typeof opts.getCopy === "function" ? opts.getCopy() : opts.copy;
      if (custom && typeof custom === "object") {
        Object.assign(base, custom);
      }
      return base;
    }

    function getDismissedKey() {
      try {
        return global.sessionStorage ? global.sessionStorage.getItem(storageKey) || "" : "";
      } catch (_) {
        return "";
      }
    }

    function setDismissedKey(val) {
      try {
        if (global.sessionStorage) global.sessionStorage.setItem(storageKey, val);
      } catch (_) {}
    }

    function getTargetKey(build, version) {
      return String(build || version || "sw-update").trim();
    }

    function ensureDom() {
      if (state.hostEl && state.hostEl.isConnected) return state.hostEl;
      if (!global.document || !global.document.body) return null;

      var existing = global.document.getElementById("spire-update-guard-host");
      if (existing) existing.remove();

      var copy = resolveCopy();
      var host = global.document.createElement("div");
      host.id = "spire-update-guard-host";
      host.className = "sug-host" + (opts.themeClass ? " " + opts.themeClass : "");
      host.setAttribute("role", "status");
      host.setAttribute("aria-live", "polite");
      host.setAttribute("aria-label", copy.ariaLabel);
      host.hidden = true;
      if (opts.topOffset) host.style.setProperty("--sug-top-offset", opts.topOffset);
      if (opts.topOffsetLandscape) {
        host.style.setProperty("--sug-top-offset-landscape", opts.topOffsetLandscape);
      }

      var pill = global.document.createElement("div");
      pill.className = "sug-pill";

      var dotWrap = global.document.createElement("span");
      dotWrap.className = "sug-dot-wrap";
      dotWrap.setAttribute("aria-hidden", "true");
      dotWrap.innerHTML = '<span class="sug-dot-ring"></span><span class="sug-dot-core"></span>';

      var copyBox = global.document.createElement("div");
      copyBox.className = "sug-copy";

      var msgEl = global.document.createElement("span");
      msgEl.className = "sug-msg";
      msgEl.textContent = copy.message;

      var verEl = global.document.createElement("span");
      verEl.className = "sug-ver";
      verEl.hidden = true;

      copyBox.appendChild(msgEl);
      copyBox.appendChild(verEl);

      var actions = global.document.createElement("div");
      actions.className = "sug-actions";

      var updateBtn = global.document.createElement("button");
      updateBtn.type = "button";
      updateBtn.className = "sug-btn sug-btn--primary";
      updateBtn.innerHTML = SVG_REFRESH + '<span class="sug-btn-label"></span>';
      var updateLabelEl = updateBtn.querySelector(".sug-btn-label");
      updateLabelEl.textContent = copy.updateBtn;

      var laterBtn = global.document.createElement("button");
      laterBtn.type = "button";
      laterBtn.className = "sug-btn sug-btn--later";
      laterBtn.textContent = copy.laterBtn;

      actions.appendChild(updateBtn);
      actions.appendChild(laterBtn);

      pill.appendChild(dotWrap);
      pill.appendChild(copyBox);
      pill.appendChild(actions);
      host.appendChild(pill);
      global.document.body.appendChild(host);

      updateBtn.addEventListener("click", function () {
        applyUpdate();
      });
      laterBtn.addEventListener("click", function () {
        dismiss();
      });

      state.hostEl = host;
      state.pillEl = pill;
      state.msgEl = msgEl;
      state.verEl = verEl;
      state.updateBtn = updateBtn;
      state.updateLabelEl = updateLabelEl;
      state.laterBtn = laterBtn;
      return host;
    }

    function renderText() {
      if (!state.hostEl) return;
      var copy = resolveCopy();
      state.hostEl.setAttribute("aria-label", copy.ariaLabel);
      state.msgEl.textContent = state.confirming && state.confirmMessage ? state.confirmMessage : copy.message;

      var showVer = "";
      if (state.latestVersion && isSemanticVersion(state.latestVersion)) {
        if (!state.baselineVersion || state.latestVersion !== state.baselineVersion) {
          showVer = formatVersionBadge(state.latestVersion);
        }
      }
      if (showVer && !state.confirming) {
        state.verEl.textContent = showVer;
        state.verEl.hidden = false;
      } else {
        state.verEl.textContent = "";
        state.verEl.hidden = true;
      }

      if (state.busy) {
        state.updateLabelEl.textContent = copy.updatingBtn;
        state.updateBtn.disabled = true;
        state.updateBtn.classList.add("is-busy");
        state.laterBtn.disabled = true;
      } else if (state.confirming) {
        state.updateLabelEl.textContent = copy.confirmBtn;
        state.updateBtn.disabled = false;
        state.updateBtn.classList.remove("is-busy");
        state.laterBtn.disabled = false;
      } else {
        state.updateLabelEl.textContent = copy.updateBtn;
        state.updateBtn.disabled = false;
        state.updateBtn.classList.remove("is-busy");
        state.laterBtn.disabled = false;
      }

      state.laterBtn.textContent = copy.laterBtn;
      state.pillEl.classList.toggle("is-confirming", state.confirming);
    }

    function clearConfirmState() {
      if (state.confirmTimer) {
        global.clearTimeout(state.confirmTimer);
        state.confirmTimer = null;
      }
      state.confirming = false;
      state.confirmMessage = "";
    }

    function showUpdate(info) {
      var build = String((info && info.build) || "").trim();
      var version = String((info && info.version) || "").trim();
      var force = Boolean(info && info.force);
      var key = getTargetKey(build, version);

      state.latestBuild = build || state.latestBuild;
      state.latestVersion = version || state.latestVersion;
      state.hasUpdate = true;
      state.source = (info && info.source) || "version";
      if (typeof opts.onAvailable === "function") {
        try {
          opts.onAvailable({ build: state.latestBuild, version: state.latestVersion, source: state.source });
        } catch (_) {}
      }

      if (!force && getDismissedKey() === key) return;

      clearConfirmState();

      var host = ensureDom();
      if (!host) return;
      renderText();
      host.hidden = false;
      state.visible = true;
      global.requestAnimationFrame(function () {
        if (state.hostEl) state.hostEl.classList.add("is-visible");
      });
      if (typeof opts.onShow === "function") {
        try {
          opts.onShow({ build: state.latestBuild, version: state.latestVersion, source: state.source });
        } catch (_) {}
      }
    }

    function dismiss() {
      clearConfirmState();
      var key = getTargetKey(state.latestBuild, state.latestVersion);
      setDismissedKey(key);
      state.visible = false;
      if (state.hostEl) {
        state.hostEl.classList.remove("is-visible");
        var hostRef = state.hostEl;
        global.setTimeout(function () {
          if (!state.visible && hostRef) hostRef.hidden = true;
        }, 280);
      }
      if (typeof opts.onDismiss === "function") {
        try {
          opts.onDismiss({ build: state.latestBuild, version: state.latestVersion });
        } catch (_) {}
      }
    }

    function shouldDeleteCache(cacheName) {
      var name = String(cacheName || "");
      var low = name.toLowerCase();
      if (Array.isArray(opts.clearCachePrefixes) && opts.clearCachePrefixes.length > 0) {
        return opts.clearCachePrefixes.some(function (prefix) {
          return name.indexOf(prefix) === 0;
        });
      }
      if (Array.isArray(opts.preserveCachePrefixes)) {
        for (var i = 0; i < opts.preserveCachePrefixes.length; i++) {
          if (low.indexOf(String(opts.preserveCachePrefixes[i]).toLowerCase()) >= 0) {
            return false;
          }
        }
      }
      return true;
    }

    function clearRelevantCaches() {
      if (!global.caches || typeof global.caches.keys !== "function") {
        return Promise.resolve();
      }
      return global.caches
        .keys()
        .then(function (keys) {
          var targets = keys.filter(shouldDeleteCache);
          return Promise.all(
            targets.map(function (k) {
              return global.caches.delete(k).catch(function () {});
            })
          );
        })
        .catch(function () {});
    }

    function doReload() {
      if (state.reloading) return;
      state.reloading = true;
      if (opts.useQueryBust) {
        try {
          var u = new URL(global.location.href);
          var tag = String(state.latestBuild || state.latestVersion || Date.now()).slice(0, 16);
          u.searchParams.set(URL_BUST_PARAM, tag);
          global.location.replace(u.toString());
          return;
        } catch (_) {}
      }
      global.location.reload();
    }

    function applyUpdate() {
      if (state.busy) return;

      if (!state.confirming && typeof opts.beforeUpdate === "function") {
        var warnMsg = "";
        try {
          warnMsg = opts.beforeUpdate() || "";
        } catch (_) {
          warnMsg = "";
        }
        if (warnMsg) {
          state.confirming = true;
          state.confirmMessage = String(warnMsg);
          renderText();
          state.confirmTimer = global.setTimeout(function () {
            clearConfirmState();
            renderText();
          }, 7000);
          return;
        }
      }

      clearConfirmState();
      state.busy = true;
      renderText();

      var swWait = Promise.resolve();
      var waiting = state.waitingSw || (state.swReg && state.swReg.waiting);
      if (waiting && typeof waiting.postMessage === "function") {
        swWait = new Promise(function (resolve) {
          var settled = false;
          var done = function () {
            if (settled) return;
            settled = true;
            resolve();
          };
          if (global.navigator && global.navigator.serviceWorker) {
            global.navigator.serviceWorker.addEventListener("controllerchange", done, { once: true });
          }
          try {
            waiting.postMessage({ type: "SKIP_WAITING" });
          } catch (_) {
            done();
          }
          global.setTimeout(done, 900);
        });
      }

      Promise.all([clearRelevantCaches(), swWait]).finally(function () {
        doReload();
      });
    }

    function parseVersionPayload(data) {
      if (typeof opts.parseResponse === "function") {
        return opts.parseResponse(data);
      }
      if (!data || typeof data !== "object") return null;
      var build = data.build || data.buildId || data.hash || data.commit || data.version || "";
      var version = data.version || data.appVersion || "";
      return {
        build: String(build || "").trim(),
        version: String(version || "").trim(),
      };
    }

    function checkVersion(force) {
      if (opts.disabled || !opts.versionUrl) return Promise.resolve(false);
      if (global.navigator && global.navigator.onLine === false) return Promise.resolve(false);
      var now = Date.now();
      if (!force && now - state.lastCheckAt < opts.minCheckGapMs) {
        return Promise.resolve(false);
      }
      state.lastCheckAt = now;

      if (state.swReg && typeof state.swReg.update === "function") {
        try {
          state.swReg.update().catch(function () {});
        } catch (_) {}
      }

      return global
        .fetch(buildNoStoreUrl(opts.versionUrl), {
          cache: "no-store",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        })
        .then(function (res) {
          if (!res || !res.ok) return null;
          var ct = String(res.headers.get("content-type") || "").toLowerCase();
          if (ct && ct.indexOf("json") < 0 && ct.indexOf("text/plain") < 0) return null;
          return res.json().catch(function () {
            return null;
          });
        })
        .then(function (data) {
          var parsed = parseVersionPayload(data);
          if (!parsed || (!parsed.build && !parsed.version)) return false;

          if (!state.baselineBuild && !state.baselineVersion) {
            state.baselineBuild = parsed.build;
            state.baselineVersion = parsed.version;
            return false;
          }

          var buildChanged = Boolean(parsed.build && state.baselineBuild && parsed.build !== state.baselineBuild);
          var verChanged = Boolean(
            parsed.version && state.baselineVersion && parsed.version !== state.baselineVersion
          );

          if (buildChanged || verChanged) {
            showUpdate({
              build: parsed.build,
              version: parsed.version,
              source: "version-json",
            });
            return true;
          }
          return false;
        })
        .catch(function () {
          return false;
        });
    }

    function bindServiceWorker(reg) {
      if (!reg || state.boundSwReg === reg) return;
      state.boundSwReg = reg;
      state.swReg = reg;
      if (reg.waiting && global.navigator.serviceWorker.controller) {
        state.waitingSw = reg.waiting;
        if (opts.versionUrl) {
          checkVersion(true);
        } else {
          showUpdate({
            build: state.latestBuild || "sw-waiting",
            version: state.latestVersion,
            source: "sw-waiting",
          });
        }
      }
      reg.addEventListener("updatefound", function () {
        var installing = reg.installing;
        if (!installing) return;
        installing.addEventListener("statechange", function () {
          if (installing.state === "installed" && global.navigator.serviceWorker.controller) {
            state.waitingSw = reg.waiting || installing;
            if (opts.versionUrl) {
              // When versionUrl is configured, trust authoritative version/build comparison
              // so routine SW cache bumps on an already-fresh page never cause false update loops.
              checkVersion(true);
            } else {
              showUpdate({
                build: state.latestBuild || "sw-installed-" + Date.now(),
                version: state.latestVersion,
                source: "sw-updatefound",
              });
            }
          }
        });
      });
    }

    function checkPreviewTrigger() {
      try {
        var u = new URL(global.location.href);
        var pv = u.searchParams.get("preview-update");
        if (pv !== null) {
          showUpdate({
            build: "preview-" + (pv || "next"),
            version: pv && pv !== "1" && pv !== "true" ? pv : "",
            source: "preview",
            force: true,
          });
          return true;
        }
      } catch (_) {}
      return false;
    }

    function start() {
      var previewMode = checkPreviewTrigger();
      if (opts.disabled) return;
      var proto = global.location ? global.location.protocol : "";
      if (proto !== "http:" && proto !== "https:") return;

      if (state.swReg) {
        bindServiceWorker(state.swReg);
      } else if (opts.swUrl && global.navigator && "serviceWorker" in global.navigator) {
        global.navigator.serviceWorker
          .register(opts.swUrl, opts.swScope ? { scope: opts.swScope } : undefined)
          .then(bindServiceWorker)
          .catch(function () {});
      } else if (global.navigator && "serviceWorker" in global.navigator) {
        global.navigator.serviceWorker
          .getRegistration()
          .then(function (reg) {
            if (reg) bindServiceWorker(reg);
          })
          .catch(function () {});
      }

      if (!previewMode) {
        state.initTimer = global.setTimeout(function () {
          checkVersion(true);
        }, Math.max(0, Number(opts.initialDelayMs) || 2000));
      }

      if (opts.pollIntervalMs > 0) {
        state.pollTimer = global.setInterval(function () {
          if (global.document && global.document.visibilityState === "visible") {
            checkVersion(false);
          }
        }, opts.pollIntervalMs);
      }

      if (global.document) {
        global.document.addEventListener("visibilitychange", function () {
          if (global.document.visibilityState === "visible") {
            checkVersion(false);
          }
        });
      }
      global.addEventListener("focus", function () {
        checkVersion(false);
      });
      global.addEventListener("online", function () {
        checkVersion(false);
      });
    }

    if (global.document && global.document.readyState === "loading") {
      global.document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
      start();
    }

    return {
      checkNow: function () {
        return checkVersion(true);
      },
      preview: function (version, build) {
        showUpdate({
          build: build || "preview-" + Date.now(),
          version: version || "",
          source: "preview",
          force: true,
        });
      },
      refreshCopy: function () {
        if (state.hostEl) renderText();
      },
      dismiss: dismiss,
      applyUpdate: applyUpdate,
      attachServiceWorker: bindServiceWorker,
      getState: function () {
        return {
          baselineBuild: state.baselineBuild,
          baselineVersion: state.baselineVersion,
          latestBuild: state.latestBuild,
          latestVersion: state.latestVersion,
          hasUpdate: state.hasUpdate,
          visible: state.visible,
          confirming: state.confirming,
        };
      },
    };
  }

  var activeInstance = null;

  global.SpireUpdateGuard = {
    version: "1.1.0",
    init: function (opts) {
      activeInstance = createInstance(opts);
      return activeInstance;
    },
    getInstance: function () {
      return activeInstance;
    },
    checkNow: function () {
      return activeInstance ? activeInstance.checkNow() : Promise.resolve(false);
    },
    preview: function (version, build) {
      if (activeInstance) activeInstance.preview(version, build);
    },
    refreshCopy: function () {
      if (activeInstance) activeInstance.refreshCopy();
    },
  };
})(typeof window !== "undefined" ? window : globalThis);
