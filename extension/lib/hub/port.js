/**
 * Service Worker 侧独立的外部 Agent Hub Native Port 传输层。
 *
 * 与入站网关（native-port.js 的 broker.start / agentGatewayEnabled）完全解耦：
 * - 连接 com.pagelens.host 后发送 hub.attach（永不发送 broker.start）
 * - 指数退避重连（1s -> 60s）+ kick() 立即重连（供 1 分钟 alarm 唤醒）
 * - hub.ready 后立即用持久化游标做 hub.reconcile，按 seq 幂等回放并仅在应用完成后落盘游标
 * - onDisconnect 只更新传输状态为 retrying/offline，永不取消或标记外部运行中任务失败
 * - uploadLargePayload 将 >512 KiB 负载分片（每片 raw <= 180 KiB，base64 < 256 KiB）上传为 payloadRef
 */

import { NATIVE_HOST_NAME, describeNativeError } from "../native-host.js";
import { ensureOptionalAccess } from "../optional-permissions.js";

export const HUB_PROTOCOL = 1;
export const HUB_CURSORS_KEY = "pagelensHubCursors";
export const HUB_TASKS_KEY = "pagelensHubTasks";
export const HUB_CONFIG_KEY = "pagelensHubConfig";
export const HUB_ALARM_NAME = "pagelens-hub-keepalive";
export const MAX_INLINE_BYTES = 512 * 1024;
export const CHUNK_RAW_BYTES = 180 * 1024;
export const MAX_NATIVE_FRAME_BYTES = 1024 * 1024;
export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 60_000;

const PROFILE_MARKER_KEY = "savedTabGroupsProfileMarker";
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

const encoder = new TextEncoder();

export function reconnectDelay(attempt, base = RECONNECT_BASE_MS, max = RECONNECT_MAX_MS) {
  return Math.min(max, base * 2 ** Math.max(0, attempt));
}

export function utf8ByteLength(value) {
  if (value == null) return 0;
  if (typeof value === "string") return encoder.encode(value).byteLength;
  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export class HubPortError extends Error {
  constructor(code, message, { retryable = false, hint = "", details } = {}) {
    super(String(message || code || "Hub error"));
    this.name = "HubPortError";
    this.code = String(code || "HUB_UNAVAILABLE");
    this.retryable = Boolean(retryable);
    this.hint = hint ? String(hint) : "";
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function toHubError(err, fallbackCode = "HUB_UNAVAILABLE") {
  if (err instanceof HubPortError) return err;
  if (err && typeof err === "object") {
    return new HubPortError(
      err.code || fallbackCode,
      err.message || err.error || String(err),
      {
        retryable: Boolean(err.retryable),
        hint: err.hint || "",
        details: err.details,
      },
    );
  }
  return new HubPortError(fallbackCode, String(err || "Hub 调用失败"));
}

function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const parts = [];
  const step = 0x8000;
  for (let i = 0; i < view.length; i += step) {
    parts.push(String.fromCharCode(...view.subarray(i, Math.min(i + step, view.length))));
  }
  return btoa(parts.join(""));
}

function toUint8Array(bytesOrText) {
  if (bytesOrText instanceof Uint8Array) return bytesOrText;
  if (bytesOrText instanceof ArrayBuffer) return new Uint8Array(bytesOrText);
  if (ArrayBuffer.isView(bytesOrText)) {
    return new Uint8Array(bytesOrText.buffer, bytesOrText.byteOffset, bytesOrText.byteLength);
  }
  return encoder.encode(String(bytesOrText ?? ""));
}

function normalizeCursors(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [hubId, seq] of Object.entries(raw)) {
    const n = Number(seq);
    if (hubId && Number.isFinite(n) && n >= 0) out[hubId] = Math.floor(n);
  }
  return out;
}

function normalizeEventFrame(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inner = raw.event && typeof raw.event === "object" ? raw.event : raw;
  const hubId = String(raw.hubId || inner.hubId || "").trim();
  const seqNum = raw.seq != null ? Number(raw.seq) : inner.seq != null ? Number(inner.seq) : null;
  const seq = seqNum != null && Number.isFinite(seqNum) ? Math.floor(seqNum) : null;
  return {
    hubId,
    seq,
    profileMarker: raw.profileMarker || inner.profileMarker || null,
    event: inner,
  };
}

async function defaultProfileMarker(storageLocal) {
  const store = storageLocal || globalThis.chrome?.storage?.local;
  if (!store) return crypto.randomUUID();
  const readOrCreate = async () => {
    const data = await store.get(PROFILE_MARKER_KEY);
    const existing = data?.[PROFILE_MARKER_KEY];
    if (typeof existing === "string" && UUID_RE.test(existing)) return existing;
    const created = crypto.randomUUID();
    await store.set({ [PROFILE_MARKER_KEY]: created });
    return created;
  };
  if (globalThis.navigator?.locks && store === globalThis.chrome?.storage?.local) {
    return globalThis.navigator.locks.request(PROFILE_MARKER_KEY, readOrCreate);
  }
  return readOrCreate();
}

export function createHubPort({
  connect,
  lastError = () => globalThis.chrome?.runtime?.lastError?.message || "",
  getProfileMarker,
  getConfig,
  storageLocal = globalThis.chrome?.storage?.local,
  onStatus = () => {},
  onEvent = () => {},
  onTasks = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t),
  now = () => Date.now(),
  hostName = NATIVE_HOST_NAME,
  extensionVersion = () => globalThis.chrome?.runtime?.getManifest?.().version ?? null,
  extensionId = () => globalThis.chrome?.runtime?.id ?? "",
  checkPermission,
} = {}) {
  const connectFn = connect || ((name) => chrome.runtime.connectNative(name));
  const shouldCheckPerm =
    checkPermission ?? (!connect && typeof globalThis.chrome?.permissions?.contains === "function");

  let port = null;
  let reconnectTimer = null;
  let attempt = 0;
  let running = false;
  let opening = false;
  let profileMarker = null;
  let cachedConfig = { defaultHub: "opc-os", repoMappings: [], hubEndpoints: {} };
  let hubs = [];
  let cursors = {};
  let cursorsLoaded = false;
  let reconciling = false;
  let bufferedEvents = [];
  let callSeq = 0;
  let eventChain = Promise.resolve();
  let readyWaiters = [];

  const pendingCalls = new Map();

  let status = {
    state: "offline",
    connected: false,
    hostVersion: null,
    hubs: [],
    error: null,
    retryInMs: null,
    attempt: 0,
    reconciled: false,
    lastReconcileAt: null,
    at: now(),
  };

  function emitStatus(patch) {
    status = {
      ...status,
      ...patch,
      hubs: hubs.slice(),
      at: now(),
    };
    try {
      onStatus({ ...status });
    } catch {
      /* status sink must not break the port */
    }
  }

  function settleReadyWaiters(ok, err) {
    if (!readyWaiters.length) return;
    const list = readyWaiters.splice(0);
    for (const w of list) {
      if (ok) w.resolve();
      else w.reject(err);
    }
  }

  async function ensureCursorsLoaded() {
    if (cursorsLoaded) return cursors;
    if (storageLocal && typeof storageLocal.get === "function") {
      try {
        const stored = await storageLocal.get(HUB_CURSORS_KEY);
        cursors = normalizeCursors(stored?.[HUB_CURSORS_KEY]);
      } catch {
        cursors = {};
      }
    }
    cursorsLoaded = true;
    return cursors;
  }

  async function persistCursors() {
    if (!storageLocal || typeof storageLocal.set !== "function") return;
    await storageLocal.set({ [HUB_CURSORS_KEY]: { ...cursors } });
  }

  async function loadConfigSnapshot() {
    if (typeof getConfig === "function") {
      try {
        const cfg = await getConfig();
        if (cfg && typeof cfg === "object") {
          cachedConfig = {
            defaultHub: cfg.defaultHub || "opc-os",
            repoMappings: Array.isArray(cfg.repoMappings) ? cfg.repoMappings : [],
            hubEndpoints: cfg.hubEndpoints && typeof cfg.hubEndpoints === "object" ? cfg.hubEndpoints : {},
          };
          return cachedConfig;
        }
      } catch {
        /* fallback to storage */
      }
    }
    if (storageLocal && typeof storageLocal.get === "function") {
      try {
        const stored = await storageLocal.get(HUB_CONFIG_KEY);
        const cfg = stored?.[HUB_CONFIG_KEY];
        if (cfg && typeof cfg === "object") {
          cachedConfig = {
            defaultHub: cfg.defaultHub || "opc-os",
            repoMappings: Array.isArray(cfg.repoMappings) ? cfg.repoMappings : [],
            hubEndpoints: cfg.hubEndpoints && typeof cfg.hubEndpoints === "object" ? cfg.hubEndpoints : {},
          };
        }
      } catch {
        /* keep default */
      }
    }
    return cachedConfig;
  }

  function rejectAllPending(err) {
    for (const [callId, entry] of pendingCalls) {
      pendingCalls.delete(callId);
      if (entry.timer != null) clearTimer(entry.timer);
      entry.reject(err);
    }
  }

  function scheduleReconnect(reason) {
    if (!running || reconnectTimer != null) return;
    const delay = reconnectDelay(attempt);
    attempt += 1;
    emitStatus({
      state: "retrying",
      connected: false,
      error: reason || null,
      retryInMs: delay,
      attempt,
      reconciled: false,
    });
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      open();
    }, delay);
  }

  function dropPort(p, { disconnect = true } = {}) {
    if (port !== p) return;
    port = null;
    reconciling = false;
    bufferedEvents = [];
    if (disconnect) {
      try {
        p.disconnect();
      } catch {
        /* already disconnected */
      }
    }
  }

  function postFrame(p, frame) {
    const bytes = utf8ByteLength(frame);
    if (bytes >= MAX_NATIVE_FRAME_BYTES) {
      throw new HubPortError(
        "PAYLOAD_TOO_LARGE",
        `单帧大小 ${bytes} 字节达到 Native Messaging 1 MiB 上限，请改用 payloadRef 分片上传。`,
        { retryable: false, hint: "使用 uploadLargePayload 分片上传超过 512 KiB 的数据。" },
      );
    }
    p.postMessage(frame);
  }

  function sendPendingFrame(p, frame, timeoutMs) {
    const callId = frame.callId;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimer(() => {
          if (!pendingCalls.delete(callId)) return;
          reject(
            new HubPortError("TIMEOUT", `Hub 请求超时（${Math.round(timeoutMs / 1000)}s）：${frame.method || frame.type}`, {
              retryable: true,
              hint: "本机外部 Agent 可能繁忙，请稍后重试或查询任务状态。",
            }),
          );
        }, timeoutMs);
      }
      pendingCalls.set(callId, { resolve, reject, timer, port: p });
      try {
        postFrame(p, frame);
      } catch (err) {
        pendingCalls.delete(callId);
        if (timer != null) clearTimer(timer);
        reject(toHubError(err));
      }
    });
  }

  function enqueueEvent(fn) {
    const next = eventChain.then(fn, fn);
    eventChain = next.catch(() => {});
    return next;
  }

  async function applyLiveEvent(rawMsg) {
    const normalized = normalizeEventFrame(rawMsg);
    if (!normalized) return;
    if (normalized.profileMarker && profileMarker && normalized.profileMarker !== profileMarker) return;
    await ensureCursorsLoaded();
    const { hubId, seq } = normalized;
    if (hubId && seq != null && cursors[hubId] != null && seq <= cursors[hubId]) {
      return;
    }
    // Only advance & persist cursor AFTER onEvent completes without throwing!
    await onEvent(normalized);
    if (hubId && seq != null && seq > (cursors[hubId] || 0)) {
      cursors[hubId] = seq;
      await persistCursors();
    }
  }

  async function runReconcile(p) {
    if (port !== p) return;
    reconciling = true;
    try {
      await ensureCursorsLoaded();
      const callId = `rec_${++callSeq}_${now()}`;
      const res = await sendPendingFrame(
        p,
        {
          type: "hub.reconcile",
          callId,
          profileMarker,
          cursors: { ...cursors },
        },
        DEFAULT_CALL_TIMEOUT_MS,
      );
      if (port !== p) return;
      const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
      const events = Array.isArray(res?.events) ? res.events : [];
      const nextCursors = normalizeCursors(res?.nextCursors);
      const gaps = res?.gaps && typeof res.gaps === "object" ? res.gaps : {};

      // Mark tasks belonging to any gapped hub with historyGap: true WITHOUT marking them failed.
      const annotatedTasks = tasks.map((t) => {
        const taskHubId = t?.hubId || "";
        if (taskHubId && gaps[taskHubId] === true) {
          return { ...t, historyGap: true };
        }
        return { ...t };
      });

      await onTasks(annotatedTasks, { gaps, reconciled: true, nextCursors });

      const sortedEvents = events
        .map(normalizeEventFrame)
        .filter(Boolean)
        .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

      const nextApplied = { ...cursors };
      const failedHubs = new Set();

      for (const item of sortedEvents) {
        const { hubId, seq } = item;
        if (hubId && failedHubs.has(hubId)) continue;
        if (hubId && seq != null && nextApplied[hubId] != null && seq <= nextApplied[hubId]) {
          continue;
        }
        try {
          await onEvent(item);
          if (hubId && seq != null && seq > (nextApplied[hubId] || 0)) {
            nextApplied[hubId] = seq;
          }
        } catch {
          if (hubId) failedHubs.add(hubId);
        }
      }

      for (const [hubId, nextSeq] of Object.entries(nextCursors)) {
        if (failedHubs.has(hubId)) continue;
        if (nextSeq > (nextApplied[hubId] || 0)) {
          nextApplied[hubId] = nextSeq;
        }
      }

      // Persist cursors ONLY AFTER tasks and events have been applied.
      cursors = nextApplied;
      await persistCursors();

      if (port !== p) return;
      reconciling = false;
      emitStatus({
        state: "connected",
        connected: true,
        reconciled: true,
        lastReconcileAt: now(),
      });

      const pendingLive = bufferedEvents.splice(0);
      for (const ev of pendingLive) {
        if (port !== p) break;
        await applyLiveEvent(ev);
      }
    } catch (err) {
      if (port !== p) return;
      reconciling = false;
      const pendingLive = bufferedEvents.splice(0);
      for (const ev of pendingLive) {
        if (port !== p) break;
        await applyLiveEvent(ev).catch(() => {});
      }
      // Reconcile failure does not cancel remote tasks or tear down connection unnecessarily,
      // but records the error so callers can observe and retry.
      emitStatus({
        reconciled: false,
        error: err?.message || String(err),
      });
    }
  }

  function handleMessage(p, msg) {
    if (port !== p || !msg || typeof msg !== "object") return;

    // Outbound hub port is decoupled from inbound broker; ignore any broker.error frames defensively.
    if (msg.type === "broker.error" || msg.type === "broker.ready") {
      return;
    }

    if (msg.type === "hub.ready") {
      attempt = 0;
      if (Array.isArray(msg.hubs)) hubs = msg.hubs.slice();
      emitStatus({
        state: "connected",
        connected: true,
        hostVersion: msg.hostVersion || msg.version || null,
        error: null,
        retryInMs: null,
        attempt: 0,
        reconciled: false,
      });
      settleReadyWaiters(true);
      reconciling = true;
      bufferedEvents = [];
      enqueueEvent(() => runReconcile(p));
      return;
    }

    if (msg.type === "hub.reconciled" && msg.callId && pendingCalls.has(msg.callId)) {
      const entry = pendingCalls.get(msg.callId);
      pendingCalls.delete(msg.callId);
      if (entry.timer != null) clearTimer(entry.timer);
      entry.resolve({
        tasks: msg.tasks || [],
        events: msg.events || [],
        nextCursors: msg.nextCursors || {},
        gaps: msg.gaps || {},
      });
      return;
    }

    if (msg.type === "hub.error") {
      const err = toHubError(msg.error || { code: "HUB_UNAVAILABLE", message: "Native Host Hub 初始化失败。" });
      dropPort(p);
      settleReadyWaiters(false, err);
      scheduleReconnect(err.message);
      return;
    }

    if (msg.type === "hub.result") {
      const entry = pendingCalls.get(msg.callId);
      if (!entry) return;
      pendingCalls.delete(msg.callId);
      if (entry.timer != null) clearTimer(entry.timer);
      if (msg.ok) {
        if (msg.externalized === true && msg.result === undefined) {
          entry.resolve({ externalized: true, payloadRef: msg.payloadRef || null });
        } else {
          entry.resolve(msg.result);
        }
      } else {
        entry.reject(toHubError(msg.error || { code: "HUB_UNAVAILABLE", message: "Hub 调用返回错误。" }));
      }
      return;
    }

    if (msg.type === "hub.event") {
      if (reconciling) {
        bufferedEvents.push(msg);
        return;
      }
      enqueueEvent(() => applyLiveEvent(msg));
      return;
    }

    if (!msg.type && msg.ok === false && status.state === "connecting") {
      const reason = `Native Host 不支持外部 Agent Hub（${msg.error || "未知 op"}）：请更新仓库后重新运行 node native/install-native-host.mjs`;
      dropPort(p);
      settleReadyWaiters(false, new HubPortError("HUB_UNAVAILABLE", reason, { retryable: true }));
      scheduleReconnect(reason);
    }
  }

  async function open() {
    if (!running || port || opening) return;
    opening = true;
    try {
      if (shouldCheckPerm) {
        const gate = await ensureOptionalAccess({ permission: "nativeMessaging", interactive: false });
        if (!running || port) return;
        if (!gate.granted && !gate.skipped && !gate.required) {
          scheduleReconnect(gate.message || "需要连接本机助手后才能使用外部 Agent Hub。");
          return;
        }
      }

      if (!profileMarker) {
        profileMarker =
          typeof getProfileMarker === "function"
            ? await getProfileMarker()
            : await defaultProfileMarker(storageLocal);
      }
      const cfg = await loadConfigSnapshot();
      await ensureCursorsLoaded();
      if (!running || port) return;

      let p;
      try {
        p = connectFn(hostName);
      } catch (err) {
        scheduleReconnect(describeNativeError(err, extensionId()));
        return;
      }

      port = p;
      emitStatus({
        state: "connecting",
        connected: false,
        error: null,
        retryInMs: null,
      });

      p.onMessage.addListener((msg) => handleMessage(p, msg));
      p.onDisconnect.addListener(() => {
        const rawErr = lastError();
        if (port !== p) return;
        // CRITICAL: Never cancel remote tasks or mark running tasks interrupted/failed on disconnect!
        dropPort(p, { disconnect: false });
        const reason = rawErr ? describeNativeError(new Error(rawErr), extensionId()) : "Native Host 已断开";
        const err = new HubPortError("HUB_UNAVAILABLE", reason, {
          retryable: true,
          hint: "Native Host 连接已断开，后台正在重连，外部运行中的任务不受影响。",
        });
        rejectAllPending(err);
        settleReadyWaiters(false, err);
        if (running) {
          scheduleReconnect(reason);
        } else {
          emitStatus({ state: "offline", connected: false, error: reason, retryInMs: null, reconciled: false });
        }
      });

      try {
        postFrame(p, {
          type: "hub.attach",
          protocol: HUB_PROTOCOL,
          profileMarker,
          defaultHub: cfg.defaultHub || "opc-os",
          config: cfg,
          extensionVersion: extensionVersion(),
        });
      } catch (err) {
        dropPort(p);
        const message = err?.message || String(err);
        settleReadyWaiters(false, toHubError(err));
        scheduleReconnect(message);
      }
    } catch (err) {
      if (running && !port) scheduleReconnect(err?.message || String(err));
    } finally {
      opening = false;
    }
  }

  function waitForReady(timeoutMs) {
    if (port && status.state === "connected") return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve: () => {
          if (timer != null) clearTimer(timer);
          resolve();
        },
        reject: (err) => {
          if (timer != null) clearTimer(timer);
          reject(err);
        },
      };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimer(() => {
          const idx = readyWaiters.indexOf(waiter);
          if (idx >= 0) readyWaiters.splice(idx, 1);
          reject(
            new HubPortError("HUB_UNAVAILABLE", "等待 Native Host 外部 Agent 通道就绪超时。", {
              retryable: true,
              hint: "请确认已安装并更新 PageLens Native Host。",
            }),
          );
        }, timeoutMs);
      }
      readyWaiters.push(waiter);
    });
  }

  async function call(method, args = {}, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    if (!method || typeof method !== "string") {
      throw new HubPortError("BAD_ARGS", "Hub RPC method 必须是非空字符串。", { retryable: false });
    }
    if (!port || status.state !== "connected") {
      if (running && (status.state === "connecting" || opening)) {
        await waitForReady(Math.min(timeoutMs, 5000));
      } else {
        throw new HubPortError("HUB_UNAVAILABLE", status.error || "外部 Agent 通道当前未连接到 Native Host。", {
          retryable: true,
          hint: "请确认 Native Host 已安装，或稍候等待自动重连。",
        });
      }
    }
    const activePort = port;
    if (!activePort || status.state !== "connected") {
      throw new HubPortError("HUB_UNAVAILABLE", status.error || "外部 Agent 通道当前未连接到 Native Host。", {
        retryable: true,
      });
    }
    const callId = `hc_${++callSeq}_${now()}`;
    return sendPendingFrame(
      activePort,
      {
        type: "hub.call",
        callId,
        profileMarker,
        method,
        args: args && typeof args === "object" ? args : {},
      },
      timeoutMs,
    );
  }

  async function uploadLargePayload(bytesOrText, { mime = "application/octet-stream", timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    const rawBytes = toUint8Array(bytesOrText);
    const uploadId = crypto.randomUUID();
    const totalChunks = Math.max(1, Math.ceil(rawBytes.byteLength / CHUNK_RAW_BYTES));

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const start = chunkIndex * CHUNK_RAW_BYTES;
      const end = Math.min(start + CHUNK_RAW_BYTES, rawBytes.byteLength);
      const slice = rawBytes.subarray(start, end);
      const base64Data = bytesToBase64(slice);
      const args = { uploadId, chunkIndex, totalChunks, base64Data };
      if (utf8ByteLength({ type: "hub.call", callId: "x".repeat(32), profileMarker, method: "payload.write_chunk", args }) >= MAX_INLINE_BYTES) {
        throw new HubPortError("PAYLOAD_TOO_LARGE", "单个上传分片超过 512 KiB 限制。", { retryable: false });
      }
      await call("payload.write_chunk", args, { timeoutMs });
    }

    const committed = await call("payload.commit", { uploadId, mime }, { timeoutMs });
    const payloadRef = committed?.payloadRef && typeof committed.payloadRef === "object" ? committed.payloadRef : committed;
    return { payloadRef };
  }

  return {
    start() {
      if (running) return;
      running = true;
      attempt = 0;
      open();
    },
    stop() {
      running = false;
      if (reconnectTimer != null) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      const err = new HubPortError("HUB_UNAVAILABLE", "外部 Agent 通道已停止。", { retryable: true });
      rejectAllPending(err);
      settleReadyWaiters(false, err);
      if (port) dropPort(port);
      emitStatus({ state: "offline", connected: false, retryInMs: null, reconciled: false });
    },
    kick() {
      if (!running) {
        running = true;
        attempt = 0;
      }
      if (port) return;
      if (reconnectTimer != null) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      open();
    },
    call,
    uploadLargePayload,
    reconcileNow() {
      if (!port || status.state !== "connected") return Promise.resolve(false);
      return enqueueEvent(() => runReconcile(port)).then(() => true);
    },
    updateConfig(nextConfig) {
      if (nextConfig && typeof nextConfig === "object") {
        cachedConfig = {
          defaultHub: nextConfig.defaultHub || "opc-os",
          repoMappings: Array.isArray(nextConfig.repoMappings) ? nextConfig.repoMappings : [],
          hubEndpoints: nextConfig.hubEndpoints && typeof nextConfig.hubEndpoints === "object" ? nextConfig.hubEndpoints : {},
        };
      }
    },
    isRunning: () => running,
    isConnected: () => Boolean(port) && status.state === "connected",
    status: () => ({ ...status, hubs: hubs.slice() }),
    getHubs: () => hubs.slice(),
    getCursors: () => ({ ...cursors }),
    getProfileMarker: () => profileMarker,
  };
}
