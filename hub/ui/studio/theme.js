// ArkBridge Workbench — Modular 3-Mode Theme Controller (light / dark / system)
(function (root) {
  "use strict";

  const STORAGE_KEY = "arkbridge_theme_mode";
  const VALID_MODES = ["light", "dark", "system"];
  const mediaQuery = root.matchMedia ? root.matchMedia("(prefers-color-scheme: dark)") : null;

  let currentMode = "system";
  const listeners = new Set();

  function resolveEffectiveTheme(mode) {
    if (mode === "light" || mode === "dark") return mode;
    return mediaQuery && mediaQuery.matches ? "dark" : "light";
  }

  function syncNativeTitleBar(resolved) {
    const host = root.chrome?.webview;
    if (host && typeof host.postMessage === "function") {
      try {
        host.postMessage({ type: "setTheme", mode: currentMode, resolved });
      } catch {}
    }
  }

  function applyTheme(mode, persist = true) {
    currentMode = VALID_MODES.includes(mode) ? mode : "system";
    if (persist) {
      try { root.localStorage.setItem(STORAGE_KEY, currentMode); } catch {}
    }
    const resolved = resolveEffectiveTheme(currentMode);
    root.document.documentElement.setAttribute("data-theme", resolved);
    root.document.documentElement.setAttribute("data-theme-mode", currentMode);
    syncNativeTitleBar(resolved);
    for (const fn of listeners) {
      try { fn(currentMode, resolved); } catch {}
    }
  }

  function init() {
    let saved = "dark";
    try {
      const raw = root.localStorage.getItem(STORAGE_KEY);
      if (VALID_MODES.includes(raw)) saved = raw;
    } catch {}
    applyTheme(saved, false);

    if (mediaQuery && typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", () => {
        if (currentMode === "system") {
          applyTheme("system", false);
        }
      });
    }
  }

  root.StudioTheme = {
    init,
    setMode: (mode) => applyTheme(mode, true),
    getMode: () => currentMode,
    getResolved: () => resolveEffectiveTheme(currentMode),
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
