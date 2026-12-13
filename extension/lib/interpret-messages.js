/** Message protocol shared by the panel, service worker and offscreen interpretation host. */
export const INTERPRET_CMD = "pl.interpret.cmd";
export const INTERPRET_HOST = "pl.interpret.host";
export const INTERPRET_EVENT = "pl.interpret.event";
export const INTERPRET_VIDEO = "pl.interpret.video";
export const INTERPRET_NATIVE = "pl.interpret.native";

/** Runtime messages are JSON-serialized: binary payloads would arrive as `{}`. */
/**
 * Cyclic references are dropped like other non-JSON values; `seen` tracks the
 * current ancestor path only, so an object shared by siblings is kept.
 */
export function toMessage(value, depth = 0, seen = new WeakSet()) {
  if (value == null || typeof value !== "object") return typeof value === "function" ? undefined : value;
  if (depth > 12 || seen.has(value)) return undefined;
  if ((typeof Blob !== "undefined" && value instanceof Blob) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => toMessage(item, depth + 1, seen) ?? null);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const next = toMessage(item, depth + 1, seen);
      if (next !== undefined) out[key] = next;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export const isActiveState = state => state?.fsmState === "running" || state?.fsmState === "preparing";
