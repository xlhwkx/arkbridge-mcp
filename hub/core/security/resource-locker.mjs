import { CLICK_CAPABLE_VISION_TOOLS, MUTATING_DEVTOOLS_ACTIONS } from "./policy-engine.mjs";

// ---- Multi-Client Resource Mutex (Desktop & Browser anti-collision lock) ----

const ALWAYS_DESKTOP_LOCK_TOOLS = new Set([
  "desktop_bring_to_front",
  "desktop_click",
  "desktop_ui_invoke",
  "desktop_drag",
  "desktop_type_text",
  "desktop_hotkey",
  "desktop_scroll"
]);

export function resolveResourceLockSlot(toolName, args = {}) {
  const name = String(toolName || "");
  const action = String(args?.action || "").trim().toLowerCase();

  if (ALWAYS_DESKTOP_LOCK_TOOLS.has(name)) return "desktop";
  if (name === "desktop_clipboard" && (action === "write" || args?.text !== undefined || args?.image_path || args?.file_path)) {
    return "desktop";
  }
  if (CLICK_CAPABLE_VISION_TOOLS.has(name) && args?.click === true) {
    return "desktop";
  }
  if (name === "browser_devtools" && (MUTATING_DEVTOOLS_ACTIONS.has(action) || action === "select_page" || Boolean(args?.reconnect) || Boolean(args?.browserUrl))) {
    return "browser";
  }
  if (name === "android_act" || (name.startsWith("android_") && name !== "android_observe" && action !== "devices")) {
    const dev = String(args?.serial || args?.device || "default").trim() || "default";
    return `android:${dev}`;
  }
  return null;
}

export function createClientResourceLocker({ defaultStickyMs = 15000 } = {}) {
  const slots = new Map();

  function acquire(slot, clientId, toolName, { stickyMs = defaultStickyMs, force = false } = {}) {
    if (!slot) return { acquired: true, release: () => {} };
    const now = Date.now();
    const who = String(clientId || "anonymous");
    const holdMs = Math.max(0, Number(stickyMs) || 0);
    const existing = slots.get(slot);

    if (
      existing &&
      !force &&
      existing.clientId !== who &&
      (existing.inFlightCount > 0 || now < existing.stickyUntil)
    ) {
      const waitSec = existing.inFlightCount > 0
        ? Math.max(2, Math.ceil(holdMs / 1000))
        : Math.max(1, Math.ceil((existing.stickyUntil - now) / 1000));
      return {
        acquired: false,
        slot,
        owner: existing.clientId,
        ownerTool: existing.toolName,
        inFlight: existing.inFlightCount > 0,
        waitSec,
        message: `[Resource Lock] "${slot}" is currently held by client "${existing.clientId}" (tool: ${existing.toolName}${existing.inFlightCount > 0 ? ", running now" : `, idle grace ~${waitSec}s left`}). Retry shortly or coordinate before taking over ${slot}.`
      };
    }

    const entry = (existing && existing.clientId === who)
      ? existing
      : { clientId: who, toolName, inFlightCount: 0, acquiredAt: now, lastActivityAt: now, stickyUntil: now + holdMs };

    entry.toolName = toolName;
    entry.inFlightCount += 1;
    entry.lastActivityAt = now;
    entry.stickyUntil = now + holdMs;
    slots.set(slot, entry);

    let released = false;
    return {
      acquired: true,
      slot,
      release: () => {
        if (released) return;
        released = true;
        const cur = slots.get(slot);
        if (!cur || cur !== entry) return;
        cur.inFlightCount = Math.max(0, cur.inFlightCount - 1);
        const doneAt = Date.now();
        cur.lastActivityAt = doneAt;
        cur.stickyUntil = doneAt + holdMs;
      }
    };
  }

  function getLocks() {
    const now = Date.now();
    const out = {};
    for (const [slot, cur] of slots.entries()) {
      if (cur.inFlightCount > 0 || now < cur.stickyUntil) {
        out[slot] = {
          owner: cur.clientId,
          tool: cur.toolName,
          inFlight: cur.inFlightCount > 0,
          remainingSec: Math.max(0, Math.ceil((cur.stickyUntil - now) / 1000))
        };
      }
    }
    return out;
  }

  function forceRelease(slot) {
    if (!slot) {
      const count = slots.size;
      slots.clear();
      return { released: count };
    }
    const existed = slots.delete(String(slot));
    return { released: existed ? 1 : 0, slot: String(slot) };
  }

  return { acquire, getLocks, forceRelease };
}
