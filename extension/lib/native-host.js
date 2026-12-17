import { requireOptionalFeature } from "./optional-permissions.js";

export const NATIVE_HOST_NAME = "com.pagelens.host";

export function installHint(extensionId) {
  const id = String(extensionId || "").trim();
  const flag = id ? ` --extension-id ${id}` : "";
  return `在仓库根目录执行：node native/install-native-host.mjs${flag}，然后到 chrome://extensions 重新加载 PageLens。`;
}

export function describeNativeError(err, extensionId) {
  const msg = err?.message || String(err || "");
  if (/Specified native messaging host not found|host not found|Access to the specified native messaging host is forbidden/i.test(msg)) {
    return `未安装 Native Host，或 allowed_origins 对不上当前扩展 ID。${installHint(extensionId)}`;
  }
  if (/Native host has exited|disconnected/i.test(msg)) {
    return `Native Host 意外退出。${msg}`;
  }
  return msg || "Native Host 调用失败。";
}

const IDEMPOTENT_FS_ACTIONS = new Set([
  "stat", "readdir", "readText", "scanSkills", "loadProductDirectory", "readProductSizeChartChunk",
]);

function isIdempotent(message) {
  return message?.op === "ping" ||
    (message?.op === "fs" && IDEMPOTENT_FS_ACTIONS.has(message.action)) ||
    (message?.op === "saved_tab_groups" && (message.action || "list") === "list");
}

const failure = error => ({ ok: false, error });
const errorMessage = error => error?.message || String(error || "");
const isFatal = error => /not found|forbidden/i.test(errorMessage(error));
const timeoutMessage = ms => `Native Host 超时（${Math.round(ms / 1000)}s）`;
const hostReply = reply => reply && typeof reply === "object" ? reply : failure("host 返回无效。");

export function createNativeRpcTransport({
  chromeApi,
  hostName = NATIVE_HOST_NAME,
  idleMs = typeof window === "undefined" ? 90_000 : 45_000,
  defaultTimeoutMs = 12_000,
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = timer => clearTimeout(timer),
  now = () => performance.now(),
} = {}) {
  const getChrome = () => chromeApi ?? globalThis.chrome;
  // Waiting requests count as in flight even before their first frame is sent.
  const waiting = new Set();
  const livePorts = new Set();
  let connection;
  // Routing remembers the host we are talking to. Each port keeps its own
  // copy so a replacement that falls back to serial cannot discard a
  // multiplex result still arriving on the previous port.
  let hostProtocol = "unknown";
  let idleTimer;
  let draining = false;
  let nextCallId = 0;
  let inFlight = 0;
  let connectCount = 0;
  let reuseHits = 0;
  let fallbackOneShotCount = 0;
  const expired = request => request.deadline !== undefined && request.deadline <= now();

  async function sendOneShot(runtime, message, timeoutMs, remainingMs = timeoutMs) {
    fallbackOneShotCount++;
    if (typeof runtime?.sendNativeMessage !== "function") return failure("当前环境没有 Native Messaging。");
    let timer;
    try {
      const sent = runtime.sendNativeMessage(hostName, message);
      const reply = remainingMs > 0
        ? await Promise.race([
            sent,
            new Promise((_, reject) => {
              timer = setTimer(() => reject(new Error(timeoutMessage(timeoutMs))), remainingMs);
            }),
          ])
        : await sent;
      return hostReply(reply);
    } catch (error) {
      return failure(describeNativeError(error, runtime.id));
    } finally {
      clearTimer(timer);
    }
  }

  function clearIdle() {
    if (idleTimer === undefined) return;
    clearTimer(idleTimer);
    idleTimer = undefined;
  }

  function armIdle() {
    if (inFlight !== 0 || !connection || idleTimer !== undefined) return;
    const timer = setTimer(() => {
      if (idleTimer !== timer) return;
      idleTimer = undefined;
      closeIfIdle("idle");
    }, idleMs);
    idleTimer = timer;
    idleTimer?.unref?.();
  }

  function release(request) {
    waiting.delete(request);
    request.connection?.pending.delete(request.callId);
    clearTimer(request.timer);
    request.done = true;
    inFlight--;
  }

  function finish(request, reply) {
    const state = request.connection;
    release(request);
    request.resolve(reply);
    // A timed-out multiplex port stays up only for calls already on it.
    // Once those finish, drop it so the next poll cannot keep a stuck host alive.
    if (state?.retired && !state.dropped && state.pending.size === 0) dropConnection(state, "stalled");
  }

  function forwardOneShot(request, runtime) {
    release(request);
    const remainingMs = request.deadline === undefined ? 0 : request.deadline - now();
    request.resolve(request.deadline !== undefined && remainingMs <= 0
      ? failure(timeoutMessage(request.timeoutMs))
      : sendOneShot(runtime, request.message, request.timeoutMs, remainingMs));
  }

  function dropConnection(state, reason, { remote = false, retry = false } = {}) {
    if (!state || state.dropped) return;
    state.dropped = true;
    livePorts.delete(state);
    // A retired port can close while a replacement is already current.
    if (connection === state) {
      connection = undefined;
      clearIdle();
    }
    state.unbind();
    if (!remote) {
      try { state.port.disconnect(); } catch { /* already disconnected */ }
    }
    const fatal = isFatal(reason);
    const reply = failure(describeNativeError(reason, state.runtime.id));
    for (const request of state.pending.values()) {
      if (retry && request.reused && !request.retried && !fatal && isIdempotent(request.message)) {
        state.pending.delete(request.callId);
        request.connection = undefined;
        request.retried = true;
        // A later shorter chunked result must not inherit this attempt's tail.
        request.chunks = undefined;
        waiting.add(request);
      } else {
        finish(request, reply);
      }
    }
    if (fatal) {
      for (const request of waiting) finish(request, reply);
    }
  }

  function close(reason = "Native port disconnected") {
    for (const state of [...livePorts]) dropConnection(state, reason);
    const reply = failure(describeNativeError(reason, getChrome()?.runtime?.id));
    for (const request of waiting) finish(request, reply);
  }

  function closeIfIdle(reason) {
    if (inFlight === 0 && connection) close(reason);
  }

  function noteProtocol(state, mode) {
    state.protocol = mode;
    if (state === connection) hostProtocol = mode;
  }

  function isLongSerial(timeoutMs) {
    return hostProtocol === "serial" && timeoutMs > 30_000;
  }

  function requeueUnsent(state) {
    // These calls were accepted on a legacy port but not yet written as the
    // bare operation. Posting them and then disconnecting reports failure
    // after the host may already have applied the write.
    for (const queued of [...state.pending.values()]) {
      state.pending.delete(queued.callId);
      queued.connection = undefined;
      queued.bareQueued = false;
      queued.sentEnvelope = false;
      queued.rewritten = false;
      queued.chunks = undefined;
      queued.callId = undefined;
      waiting.add(queued);
    }
    state.serialBare = null;
  }

  function post(state, request, frame) {
    try {
      state.port.postMessage(frame);
      // Each rpc.call can still draw one id-less "unknown op" after the caller
      // has already timed out. Count the frame, not the live request.
      if (frame?.type === "rpc.call") state.handshakePending += 1;
    } catch (error) {
      if (state.dropped || !state.pending.has(request.callId)) return;
      if (isFatal(error) || /disconnect|has exited|closed port/i.test(errorMessage(error))) {
        dropConnection(state, error, { retry: true });
      } else {
        finish(request, failure(describeNativeError(error, state.runtime.id)));
      }
    }
  }

  function joinedChunks(request, count) {
    if (!Number.isInteger(count) || count < 1 || count > 1024) return null;
    const chunks = request.chunks;
    if (!Array.isArray(chunks) || chunks.length !== count) return null;
    let out = "";
    for (let i = 0; i < count; i += 1) {
      if (typeof chunks[i] !== "string") return null;
      out += chunks[i];
    }
    return out;
  }

  function postNextBare(state) {
    if (state.serialBare) return;
    const next = [...state.pending.values()].find((item) => item.bareQueued);
    if (!next) return;
    next.bareQueued = false;
    if (expired(next)) {
      finish(next, failure(timeoutMessage(next.timeoutMs)));
      postNextBare(state);
      return;
    }
    if (isLongSerial(next.timeoutMs)) {
      forwardOneShot(next, getChrome()?.runtime);
      postNextBare(state);
      return;
    }
    state.serialBare = next;
    post(state, next, next.message);
  }

  function onReply(state, reply) {
    if (state.dropped) return;
    if (reply?.type === "rpc.chunk") {
      if (state.protocol === "serial") return;
      const request = state.pending.get(reply.callId);
      if (!request || !Number.isInteger(reply.index) || reply.index < 0 || reply.index > 1024 || typeof reply.data !== "string") return;
      noteProtocol(state, "multiplex");
      if (!request.chunks) request.chunks = [];
      request.chunks[reply.index] = reply.data;
      drain();
      return;
    }
    if (reply?.type === "rpc.result") {
      if (state.protocol === "serial") return;
      const request = state.pending.get(reply.callId);
      if (!request) return;
      noteProtocol(state, "multiplex");
      if (reply.chunked === true && reply.ok) {
        let parsed = null;
        let invalid = false;
        try {
          const joined = joinedChunks(request, reply.count);
          if (joined == null) invalid = true;
          else parsed = JSON.parse(joined);
        } catch {
          invalid = true;
        }
        finish(request, invalid ? failure("Native Host 返回无效。") : parsed);
      } else {
        finish(request, reply.ok ? reply.result : {
          ok: false,
          error: reply.error || "Native Host 调用失败。",
          ...(reply.code ? { code: reply.code } : {}),
        });
      }
    } else {
      if (state.protocol === "multiplex" || (state.protocol === "unknown" && reply?.type)) return;
      const unknownOp = reply?.ok === false && /未知 op|unknown op/i.test(reply.error || "");
      if (unknownOp && state.handshakePending > 0) {
        // A legacy host has no call id. This reply belongs to an rpc.call we
        // already sent, including one that timed out. It is not the business
        // result of whichever longer call is still bare.
        state.handshakePending -= 1;
        noteProtocol(state, "serial");
        // One unknown op means every outstanding envelope is on a legacy host.
        // Downgrade them together; the extra handshake replies stay ignored.
        for (const enveloped of [...state.pending.values()].filter((item) => item.sentEnvelope && !item.rewritten)) {
          enveloped.rewritten = true;
          if (expired(enveloped)) finish(enveloped, failure(timeoutMessage(enveloped.timeoutMs)));
          else if (isLongSerial(enveloped.timeoutMs)) forwardOneShot(enveloped, getChrome()?.runtime);
          else if (state.serialBare) enveloped.bareQueued = true;
          else {
            state.serialBare = enveloped;
            post(state, enveloped, enveloped.message);
          }
        }
        if (!state.serialBare) postNextBare(state);
      } else if (state.serialBare) {
        const request = state.serialBare;
        state.serialBare = null;
        finish(request, hostReply(reply));
        postNextBare(state);
      } else {
        const request = state.pending.values().next().value;
        if (!request) return;
        finish(request, hostReply(reply));
      }
    }
    drain();
  }

  function open(runtime) {
    const port = runtime.connectNative(hostName);
    if (typeof port?.postMessage !== "function" || typeof port.disconnect !== "function" ||
        typeof port.onMessage?.addListener !== "function" || typeof port.onDisconnect?.addListener !== "function") {
      if (typeof port?.disconnect === "function") port.disconnect();
      throw new Error("Native Host 返回无效端口。");
    }
    const state = { port, runtime, pending: new Map(), handshakePending: 0, protocol: "unknown" };
    const onMessage = reply => onReply(state, reply);
    const onDisconnect = () => {
      const reason = runtime.lastError || "Native port disconnected";
      if (state.dropped) return;
      dropConnection(state, reason, { remote: true, retry: true });
      drain();
    };
    const permissions = getChrome()?.permissions?.onRemoved;
    const page = typeof window === "undefined" ? undefined : window;
    const onRemoved = change => {
      if (!state.dropped && change?.permissions?.includes("nativeMessaging")) close("permission_revoked");
    };
    const onPageHide = () => {
      if (!state.dropped) close("pagehide");
    };
    state.unbind = () => {
      port.onMessage.removeListener?.(onMessage);
      port.onDisconnect.removeListener?.(onDisconnect);
      permissions?.removeListener?.(onRemoved);
      page?.removeEventListener?.("pagehide", onPageHide);
    };
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onDisconnect);
    permissions?.addListener?.(onRemoved);
    page?.addEventListener?.("pagehide", onPageHide);
    hostProtocol = "unknown";
    connection = state;
    livePorts.add(state);
    connectCount++;
    return state;
  }

  function usableConnection() {
    if (connection?.retired || connection?.dropped) connection = undefined;
    return connection;
  }

  function drain() {
    if (draining) return;
    draining = true;
    try {
      for (const request of waiting) {
        const runtime = getChrome()?.runtime;
        if (isLongSerial(request.timeoutMs) || typeof runtime?.connectNative !== "function") {
          forwardOneShot(request, runtime);
          continue;
        }
        // Cold start stays one connection, but every follower goes out before
        // the first reply. Same-budget and longer calls used to wait behind
        // the probe and time out without a frame.
        const active = usableConnection();
        if (active?.pending.size && active.protocol !== "multiplex") {
          if (active.protocol === "unknown" && !expired(request)) {
            waiting.delete(request);
            request.connection = active;
            request.reused = true;
            request.callId = `rpc_${++nextCallId}`;
            request.chunks = undefined;
            request.sentEnvelope = true;
            reuseHits++;
            active.pending.set(request.callId, request);
            post(active, request, { type: "rpc.call", callId: request.callId, payload: request.message });
          }
          continue;
        }
        if (expired(request)) {
          finish(request, failure(timeoutMessage(request.timeoutMs)));
          continue;
        }
        const reused = Boolean(usableConnection());
        let state;
        try {
          state = usableConnection() || open(runtime);
        } catch (error) {
          const reply = failure(describeNativeError(error, runtime.id));
          finish(request, reply);
          if (isFatal(error)) {
            for (const queued of waiting) finish(queued, reply);
          }
          continue;
        }
        waiting.delete(request);
        request.connection = state;
        request.reused = reused;
        request.callId = `rpc_${++nextCallId}`;
        request.chunks = undefined;
        if (reused) reuseHits++;
        state.pending.set(request.callId, request);
        const frame = state.protocol === "serial" ? request.message : {
          type: "rpc.call", callId: request.callId, payload: request.message,
        };
        request.sentEnvelope = frame?.type === "rpc.call";
        post(state, request, frame);
      }
    } finally {
      draining = false;
      armIdle();
    }
  }

  function send(message, { timeoutMs = defaultTimeoutMs, transport, lane } = {}) {
    const runtime = getChrome()?.runtime;
    const ms = Number(timeoutMs);
    const duration = Number.isFinite(ms) && ms > 0 ? ms : 0;
    if (transport === "oneshot" || lane === "isolated" || message?.op === "exec" ||
        message?.op === "chooseProductDirectory" || isLongSerial(ms) || typeof runtime?.connectNative !== "function") {
      return sendOneShot(runtime, message, ms, duration);
    }
    clearIdle();
    inFlight++;
    return new Promise(resolve => {
      const request = { message, resolve, timeoutMs: ms };
      waiting.add(request);
      if (duration > 0) {
        request.deadline = now() + duration;
        request.timer = setTimer(() => {
          if (request.done) return;
          const state = request.connection;
          finish(request, failure(timeoutMessage(ms)));
          if (state && !state.dropped && state.serialBare === request && state.protocol === "serial") {
            state.serialBare = null;
            requeueUnsent(state);
          }
          // Before the first reply the port may already carry a longer call.
          // Timing out the short one must not tear that call down with it.
          // A known serial host still drops the stuck port, without flushing
          // queued bare writes onto it first.
          const othersInFlight = state?.pending.size > 0;
          if (state && !state.dropped && state.protocol !== "multiplex" && (state.protocol === "serial" || !othersInFlight)) {
            dropConnection(state, "timeout");
          } else if (state && !state.dropped && state.protocol === "multiplex") {
            state.retired = true;
            if (state.pending.size === 0) dropConnection(state, "timeout");
          }
          drain();
        }, duration);
      }
      drain();
    });
  }

  const stats = () => ({
    connected: Boolean(connection),
    protocolMode: hostProtocol,
    inFlight,
    connectCount,
    reuseHits,
    fallbackOneShotCount,
  });
  return { send, close, closeIfIdle, stats };
}

const nativeTransport = createNativeRpcTransport();

export function closeNativeTransport(reason) {
  nativeTransport.close(reason);
}

export function closeIdleNativeTransport(reason) {
  nativeTransport.closeIfIdle(reason);
}

export function getNativeTransportStats() {
  return nativeTransport.stats();
}

export async function nativeSend(message, { timeoutMs = 12000, interactive = true, userGesture = false, transport, lane } = {}) {
  const denied = await requireOptionalFeature("nativeMessaging", { interactive, userGesture });
  if (denied) return failure(denied);
  return nativeTransport.send(message, { timeoutMs, transport, lane });
}

export async function pingNativeHost() {
  const started = Date.now();
  const res = await nativeSend({ op: "ping" });
  return { ...res, ms: Date.now() - started };
}

let directorySelection;

export function chooseNativeProductDirectory() {
  directorySelection ??= requestDirectorySelection().finally(() => { directorySelection = undefined; });
  return directorySelection;
}

async function requestDirectorySelection() {
  const denied = await requireOptionalFeature("nativeMessaging", { interactive: false });
  if (denied) return { ok: false, error: denied };
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    return await new Promise(resolve => {
      const timer = setTimeout(() => finish({ ok: false, error: "目录选择已超时，请重新选择。" }), 125_000);
      let completed = false;
      function finish(result) {
        if (completed) return;
        completed = true;
        clearTimeout(timer);
        resolve(result);
        port.disconnect();
      }
      port.onMessage.addListener(finish);
      port.onDisconnect.addListener(() => finish({
        ok: false,
        error: describeNativeError(chrome.runtime.lastError, chrome.runtime.id),
      }));
      try {
        port.postMessage({ op: "chooseProductDirectory" });
      } catch (error) {
        finish({ ok: false, error: describeNativeError(error, chrome.runtime.id) });
      }
    });
  } catch (error) {
    return { ok: false, error: describeNativeError(error, chrome.runtime.id) };
  }
}

export async function execNativeShell({ command, cwd, timeoutMs } = {}) {
  const requested = Number(timeoutMs);
  const commandMs = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 300_000) : 60_000;
  // Let the host terminate the process and return its exit status before the transport times out.
  return nativeSend({
    op: "exec",
    command: String(command || ""),
    cwd: cwd ? String(cwd) : undefined,
    timeoutMs: commandMs,
  }, { timeoutMs: commandMs + 5_000 });
}

export async function nativeFs(payload, extra = {}) {
  const action = String(payload?.action || "");
  const override = Number(extra.timeoutMs);
  const timeoutMs = Number.isFinite(override) && override > 0
    ? override
    : action === "scanSkills"
      ? 15000
      : 12000;
  return nativeSend({ op: "fs", ...(payload || {}) }, { timeoutMs });
}

export async function nativeFsWriteBytes({ root, rel, base64 }, extra = {}) {
  return nativeFs({ action: "writeBytes", root, rel, base64 }, extra);
}

// chrome.runtime.id is identical in every Chrome profile that loads this extension.
// A local-only marker lets the host match the caller even when several profiles are open.
const SAVED_GROUPS_PROFILE_KEY = "savedTabGroupsProfileMarker";

async function savedGroupsProfileMarker() {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage) throw new Error("无法读取 PageLens 的本地存储，无法识别当前 Chrome 配置。");
  const readOrCreate = async () => {
    const stored = (await storage.get(SAVED_GROUPS_PROFILE_KEY))?.[SAVED_GROUPS_PROFILE_KEY];
    if (typeof stored === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(stored)) return stored;
    const value = crypto.randomUUID();
    await storage.set({ [SAVED_GROUPS_PROFILE_KEY]: value });
    return value;
  };
  if (globalThis.navigator?.locks) return navigator.locks.request(SAVED_GROUPS_PROFILE_KEY, readOrCreate);
  return readOrCreate();
}

export async function nativeSavedTabGroups(payload = {}, extra = {}) {
  const action = String(payload?.action || "list");
  const extensionId = globalThis.chrome?.runtime?.id;
  let profileMarker;
  if (["list", "open", "delete"].includes(action)) {
    if (globalThis.chrome?.extension?.inIncognitoContext) {
      return { ok: false, error: "请在普通 Chrome 窗口管理该配置中保存的标签组。" };
    }
    try {
      profileMarker = await savedGroupsProfileMarker();
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }
  const override = Number(extra.timeoutMs);
  const timeoutMs = Number.isFinite(override) && override > 0
    ? override
    : action === "list" ? 12000 : 65000; // First use can also compile and sign the macOS helper.
  const message = {
    ...payload,
    op: "saved_tab_groups",
    action,
    extensionId,
    profileMarker,
  };
  let result = await nativeSend(message, { timeoutMs });
  // On the first visit the new chrome.storage.local key can reach the profile
  // file just after storage.set resolves. Only retry this initial lookup.
  if (action === "list" && !payload.profile && result.code === "PROFILE_MARKER_MISMATCH") {
    await new Promise(resolve => setTimeout(resolve, 300));
    result = await nativeSend(message, { timeoutMs });
  }
  if ((result.ok && action === "list" && result.profileMarker !== profileMarker) ||
      (!result.ok && /未知 op|unknown op/i.test(result.error || ""))) {
    return { ok: false, code: "HOST_UPDATE_REQUIRED", error: `当前 Native Host 不支持按 Chrome 配置识别已保存标签组。${installHint(extensionId)}` };
  }
  return result;
}

export function formatExecResult(res) {
  if (!res || res.ok === false) {
    return res?.error || "本机命令失败。";
  }
  const head = [
    `exit ${res.code ?? "?"}`,
    res.timedOut ? "超时" : "",
    res.ms != null ? `${res.ms}ms` : "",
    res.cwd ? `cwd ${res.cwd}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const out = String(res.stdout || "").trimEnd();
  const err = String(res.stderr || "").trimEnd();
  const parts = [head];
  if (out) parts.push("stdout:\n" + out);
  if (err) parts.push("stderr:\n" + err);
  if (!out && !err) parts.push("(无输出)");
  return parts.join("\n\n");
}
