function invoke(fn) {
  if (typeof fn !== "function") return;
  try {
    fn();
  } catch {
    // Keep the handler result stable if a callback throws.
  }
}

function consumeEvent(event) {
  try {
    event?.preventDefault?.();
  } catch {
    // Ignore fake events without a working preventDefault.
  }
  try {
    event?.stopPropagation?.();
  } catch {
    // Ignore fake events without a working stopPropagation.
  }
}

export function createPanicStopHandler({
  isOverlayOpen,
  isActiveBusy,
  onStopActive,
  onGlobalPanicStop,
  doubleEscWindowMs = 650,
  now = () => Date.now(),
} = {}) {
  let lastEscAt = null;

  return function onKeyDown(event) {
    try {
      if (!event || event.key !== "Escape") {
        return { handled: false, reason: "not_escape" };
      }
      if (event.isComposing) {
        return { handled: false, reason: "composing" };
      }
      if (event.repeat) {
        return { handled: false, reason: "repeat" };
      }
      if (event.defaultPrevented) {
        return { handled: false, reason: "default_prevented" };
      }
      if (typeof isOverlayOpen === "function" && isOverlayOpen()) {
        return { handled: false, reason: "overlay_open" };
      }

      const t = now();
      if (lastEscAt !== null && t - lastEscAt <= doubleEscWindowMs) {
        invoke(onGlobalPanicStop);
        lastEscAt = null;
        consumeEvent(event);
        return { handled: true, action: "global_panic_stop" };
      }

      lastEscAt = t;

      if (typeof isActiveBusy === "function" && isActiveBusy()) {
        invoke(onStopActive);
        consumeEvent(event);
        return { handled: true, action: "stop_active" };
      }

      return { handled: false, reason: "idle" };
    } catch {
      return { handled: false, reason: "error" };
    }
  };
}

export function bindPanicStop(target, opts) {
  if (!target || typeof target.addEventListener !== "function") {
    return function noopDisposer() {};
  }

  const onKeyDown = createPanicStopHandler(opts);
  const listener = (event) => {
    onKeyDown(event);
  };
  target.addEventListener("keydown", listener);

  return function disposePanicStop() {
    if (typeof target.removeEventListener === "function") {
      target.removeEventListener("keydown", listener);
    }
  };
}
