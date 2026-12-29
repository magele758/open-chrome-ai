/** CDP Input.* 参数构造：按键组合、鼠标序列。纯函数，便于测试。 */

const MODIFIER_BITS = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

const NAMED_KEYS = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
};

/** Ctrl/Cmd + 字母 对应的编辑命令；合成按键不会触发原生快捷键，必须显式带上。 */
const EDIT_COMMANDS = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo", y: "redo" };

export function parseKey(token) {
  const name = String(token || "").trim();
  const lower = name.toLowerCase();
  if (Object.hasOwn(NAMED_KEYS, lower)) return { ...NAMED_KEYS[lower] };
  const fn = /^f(\d{1,2})$/i.exec(name);
  if (fn && Number(fn[1]) >= 1 && Number(fn[1]) <= 12) {
    return { key: `F${fn[1]}`, code: `F${fn[1]}`, vk: 111 + Number(fn[1]) };
  }
  if (name.length === 1) {
    const upper = name.toUpperCase();
    if (/[A-Z]/.test(upper)) return { key: name, code: `Key${upper}`, vk: upper.charCodeAt(0), text: name };
    if (/[0-9]/.test(name)) return { key: name, code: `Digit${name}`, vk: name.charCodeAt(0), text: name };
    return { key: name, code: "", vk: name.charCodeAt(0), text: name };
  }
  throw new Error(`不认识的按键：${name}`);
}

/** "Control+Shift+A" / "Enter" / "Mod+V" → { modifiers, key }；Mod 在 macOS 用 Meta，其他平台用 Control。 */
export function parseCombo(combo, { platform } = {}) {
  const parts = String(combo || "").split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new Error("按键不能为空");
  // 单独的 "+" 键写成 "Shift++" 这种情形不支持，请用 "Shift+=".
  const keyToken = parts.pop();
  let modifiers = 0;
  for (const part of parts) {
    const name = part.toLowerCase();
    if (name === "mod") {
      const currentPlatform = platform ?? (globalThis.navigator?.platform || globalThis.navigator?.userAgent || "");
      modifiers |= /mac/i.test(currentPlatform) ? MODIFIER_BITS.meta : MODIFIER_BITS.ctrl;
      continue;
    }
    if (!Object.hasOwn(MODIFIER_BITS, name)) throw new Error(`不认识的修饰键：${part}`);
    modifiers |= MODIFIER_BITS[name];
  }
  return { modifiers, key: parseKey(keyToken) };
}

/** 一个组合键的 CDP 事件序列。 */
export function keyEvents(combo, { platform } = {}) {
  const { modifiers, key } = parseCombo(combo, { platform });
  const accel = modifiers & (MODIFIER_BITS.ctrl | MODIFIER_BITS.meta);
  const printable = key.text && !accel && !(modifiers & MODIFIER_BITS.alt);
  const hasShift = Boolean(modifiers & MODIFIER_BITS.shift);
  const base = {
    modifiers,
    key:
      hasShift && key.key.length === 1
        ? key.key.toUpperCase()
        : accel && /^[A-Z]$/.test(key.key)
          ? key.key.toLowerCase()
          : key.key,
    code: key.code,
    windowsVirtualKeyCode: key.vk,
    nativeVirtualKeyCode: key.vk,
  };
  const down = { ...base, type: printable ? "keyDown" : "rawKeyDown" };
  if (printable) down.text = modifiers & MODIFIER_BITS.shift ? key.text.toUpperCase() : key.text;
  if (accel && key.key.length === 1) {
    const command =
      key.key.toLowerCase() === "z" && modifiers & MODIFIER_BITS.shift ? "redo" : EDIT_COMMANDS[key.key.toLowerCase()];
    if (command) down.commands = [command];
  }
  return [down, { ...base, type: "keyUp" }];
}

function fallbackKeyInfo(key) {
  if (key === " ") return NAMED_KEYS.space;
  try {
    return parseKey(key);
  } catch {
    return null;
  }
}

/** 构造干净的 keyUp 释放事件（不含 text、unmodifiedText、commands），默认 modifiers 为 0。 */
export function releaseKeyEvent(spec, { modifiers = 0, platform } = {}) {
  const cleanModifiers = Number.isInteger(modifiers) && modifiers >= 0 ? modifiers : 0;
  if (typeof spec === "string") {
    const [, up] = keyEvents(spec, { platform });
    return {
      type: "keyUp",
      modifiers: cleanModifiers,
      key: up.key,
      code: up.code,
      windowsVirtualKeyCode: up.windowsVirtualKeyCode,
      nativeVirtualKeyCode: up.nativeVirtualKeyCode,
    };
  }
  const source = spec && typeof spec === "object" && spec.key && typeof spec.key === "object" ? spec.key : spec;
  if (!source || typeof source !== "object" || typeof source.key !== "string" || !source.key) {
    throw new Error("按键释放事件需要有效的按键名或按键对象");
  }
  const key = source.key;
  const needsFallback =
    typeof source.code !== "string" ||
    (!Number.isInteger(source.windowsVirtualKeyCode) && !Number.isInteger(source.nativeVirtualKeyCode) && !Number.isInteger(source.vk));
  const fallback = needsFallback ? fallbackKeyInfo(key) : null;
  const code = typeof source.code === "string" ? source.code : (fallback?.code ?? "");
  const rawWinVk = Number.isInteger(source.windowsVirtualKeyCode) ? source.windowsVirtualKeyCode : null;
  const rawNativeVk = Number.isInteger(source.nativeVirtualKeyCode) ? source.nativeVirtualKeyCode : null;
  const rawVk = Number.isInteger(source.vk) ? source.vk : null;
  const fallbackVk = Number.isInteger(fallback?.vk) ? fallback.vk : 0;
  const windowsVirtualKeyCode = rawWinVk ?? rawVk ?? rawNativeVk ?? fallbackVk;
  const nativeVirtualKeyCode = rawNativeVk ?? rawVk ?? rawWinVk ?? fallbackVk;
  return {
    type: "keyUp",
    modifiers: cleanModifiers,
    key,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode,
  };
}

export function mouseClickEvents(x, y, { button = "left", clickCount = 1 } = {}) {
  const mask = { left: 1, right: 2, middle: 4 }[button];
  if (!mask) throw new Error(`不认识的鼠标按键：${button}`);
  const events = [{ type: "mouseMoved", x, y, button: "none", buttons: 0 }];
  for (let n = 1; n <= clickCount; n += 1) {
    events.push({ type: "mousePressed", x, y, button, buttons: mask, clickCount: n });
    events.push({ type: "mouseReleased", x, y, button, buttons: 0, clickCount: n });
  }
  return events;
}

function dragStepCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 8;
  return Math.max(1, Math.floor(n));
}

function normalizeDrag(stepsOrOptions) {
  if (stepsOrOptions && typeof stepsOrOptions === "object") {
    return { steps: dragStepCount(stepsOrOptions.steps ?? 8), ease: stepsOrOptions.ease === true };
  }
  return { steps: dragStepCount(stepsOrOptions ?? 8), ease: false };
}

/** ease-in-out cubic。t=0/1 时为 0/1，终点仍落在目标上。 */
function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
}

function dragDelayMs(t, ease) {
  if (!ease) return 16;
  const edge = Math.sin(Math.PI * Math.min(1, Math.max(0, t)));
  return Math.round(12 + (1 - edge) * 28);
}

/**
 * 规划拖拽。事件对象只含 CDP Input.dispatchMouseEvent 接受的字段；
 * 建议停顿放在并行的 delays 里，避免 Chrome 拒绝未知参数。
 */
function planDragMove(from, to, stepsOrOptions) {
  const { steps, ease } = normalizeDrag(stepsOrOptions);
  const raw = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const p = ease ? easeInOutCubic(t) : t;
    raw.push({
      x: Math.round(from.x + (to.x - from.x) * p),
      y: Math.round(from.y + (to.y - from.y) * p),
      t,
    });
  }
  if (raw.length) raw[raw.length - 1] = { x: to.x, y: to.y, t: 1 };
  else raw.push({ x: to.x, y: to.y, t: 1 });

  const moves = [];
  for (const sample of raw) {
    const prev = moves[moves.length - 1];
    const same =
      prev && Math.round(prev.x) === Math.round(sample.x) && Math.round(prev.y) === Math.round(sample.y);
    if (same) {
      if (sample.x === to.x && sample.y === to.y) moves[moves.length - 1] = sample;
      continue;
    }
    moves.push(sample);
  }
  if (!moves.length || moves[moves.length - 1].x !== to.x || moves[moves.length - 1].y !== to.y) {
    moves.push({ x: to.x, y: to.y, t: 1 });
  }

  const events = [
    { type: "mouseMoved", x: from.x, y: from.y, button: "none", buttons: 0 },
    { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 },
  ];
  const delays = [0, 0];
  for (const move of moves) {
    events.push({ type: "mouseMoved", x: move.x, y: move.y, button: "left", buttons: 1 });
    delays.push(dragDelayMs(move.t, ease));
  }
  events.push({ type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
  delays.push(0);
  return { events, delays };
}

export function dragMoveEvents(from, to, stepsOrOptions = 8) {
  return planDragMove(from, to, stepsOrOptions).events;
}

/** 与 dragMoveEvents 等长的建议间隔（毫秒）。按下/松开为 0，缓动时两端更慢。不是 CDP 字段。 */
export function dragMoveDelays(from, to, stepsOrOptions = 8) {
  return planDragMove(from, to, stepsOrOptions).delays;
}

function eventsFromKey(key) {
  const base = {
    modifiers: 0,
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.vk,
    nativeVirtualKeyCode: key.vk,
  };
  const down = { ...base, type: "keyDown" };
  if (key.text) down.text = key.text;
  return [down, { ...base, type: "keyUp" }];
}

/**
 * 短文本 → 逐字符 Input.dispatchKeyEvent。
 * ASCII 走 keyEvents（keyDown + keyUp）；空格与 "+" 不能交给 parseCombo；换行收成 Enter。
 */
export function typeKeyEvents(text) {
  const src = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const events = [];
  for (const ch of src) {
    if (ch === "\n") {
      events.push(...keyEvents("Enter"));
      continue;
    }
    if (ch === "\t") {
      events.push(...keyEvents("Tab"));
      continue;
    }
    const cp = ch.codePointAt(0);
    if (cp < 32 || cp === 127) continue;
    if (cp <= 126) {
      if (ch === " ") events.push(...keyEvents("space"));
      else if (ch === "+") events.push(...eventsFromKey(parseKey(ch)));
      else events.push(...keyEvents(ch));
      continue;
    }
    const down = {
      type: "keyDown",
      modifiers: 0,
      key: ch,
      code: "",
      windowsVirtualKeyCode: 0,
      nativeVirtualKeyCode: 0,
      text: ch,
    };
    events.push(down, {
      type: "keyUp",
      modifiers: 0,
      key: ch,
      code: "",
      windowsVirtualKeyCode: 0,
      nativeVirtualKeyCode: 0,
    });
  }
  return events;
}

/**
 * 在目标安全内框（距边至少 2px）里偏离 point，避免每次都打在几何中心。
 * 没有 rect 或内框放不下 2px 边距时原样返回 point。
 */
export function jitterPoint(point, rect, { random = Math.random, maxOffsetRatio = 0.2 } = {}) {
  if (!point || typeof point !== "object") return point;
  const baseX = Number(point.x);
  const baseY = Number(point.y);
  if (!Number.isFinite(baseX) || !Number.isFinite(baseY)) return point;
  if (!rect || typeof rect !== "object") return point;
  const w = Number(rect.w ?? rect.width);
  const h = Number(rect.h ?? rect.height);
  const left = Number(rect.x ?? rect.left);
  const top = Number(rect.y ?? rect.top);
  if (![w, h, left, top].every(Number.isFinite)) return point;
  const margin = 2;
  if (w <= margin * 2 || h <= margin * 2) return point;
  const minX = left + margin;
  const maxX = left + w - margin;
  const minY = top + margin;
  const maxY = top + h - margin;
  const ratio = Number(maxOffsetRatio);
  const span = Number.isFinite(ratio) && ratio > 0 ? ratio : 0;
  const maxDx = Math.min((maxX - minX) / 2, w * span);
  const maxDy = Math.min((maxY - minY) / 2, h * span);
  const rnd = typeof random === "function" ? random : Math.random;
  const unit = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0.5;
    return Math.min(1, Math.max(0, n));
  };
  const dx = (unit(rnd()) * 2 - 1) * maxDx;
  const dy = (unit(rnd()) * 2 - 1) * maxDy;
  return {
    ...point,
    x: Math.round(Math.min(maxX, Math.max(minX, baseX + dx))),
    y: Math.round(Math.min(maxY, Math.max(minY, baseY + dy))),
  };
}
