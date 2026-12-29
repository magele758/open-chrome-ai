/**
 * 待批准队列：无人值守时命中不可逆清单的调用返回 CONFIRMATION_REQUIRED + pendingId，
 * 用户事后在侧栏批准；之后同一调用（工具、参数及适用的作用域一致）可消费一次批准继续执行。
 * 存储通过 { load, save } 适配，侧栏与 SW 可共用 chrome.storage.local。
 */

export const CONFIRMATION_REQUIRED = "CONFIRMATION_REQUIRED";
export const APPROVAL_QUEUE_FULL = "APPROVAL_QUEUE_FULL";
export const APPROVAL_STORAGE_KEY = "agentApprovalQueue";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX = 50;
const SCOPE_FIELDS = ["targetUrl", "tabId", "taintLevel", "turnEpoch"];
const storageMutations = new WeakMap();

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function approvalScope(scope) {
  const binding = {};
  for (const field of SCOPE_FIELDS) {
    const value = scope?.[field];
    if (value != null && value !== "") binding[field] = value;
  }
  return Object.keys(binding).length ? binding : null;
}

/** 工具、参数和可选作用域的稳定指纹；无作用域时沿用旧格式 */
export function approvalKey(toolName, args = {}, scope = null) {
  const key = `${String(toolName || "")}:${stable(args || {})}`;
  const binding = approvalScope(scope);
  return binding ? `${key}:scope:${stable(binding)}` : key;
}

function preview(args) {
  const text = stable(args || {});
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

function randomId() {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `pend_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** chrome.storage 适配器 */
export function chromeStorageAdapter(area = globalThis.chrome?.storage?.local, key = APPROVAL_STORAGE_KEY) {
  return {
    withLock(action) {
      return globalThis.navigator?.locks ? navigator.locks.request(key, action) : action();
    },
    async load() {
      const got = await area.get(key);
      return Array.isArray(got?.[key]) ? got[key] : [];
    },
    async save(list) {
      await area.set({ [key]: list });
    },
  };
}

export function memoryAdapter(initial = []) {
  let list = structuredClone(initial);
  return {
    async load() {
      return structuredClone(list);
    },
    async save(next) {
      list = structuredClone(next);
    },
  };
}

export function createApprovalQueue({ storage = memoryAdapter(), now = () => Date.now(), ttlMs = DEFAULT_TTL_MS, max = DEFAULT_MAX } = {}) {
  const withinTtl = (entry, time) => time - Number(entry.createdAt || 0) < ttlMs;
  async function read() {
    const t = now();
    return (await storage.load()).filter((e) => e && withinTtl(e, t) && e.status !== "used");
  }
  async function write(list) {
    if (list.length > max) {
      const t = now();
      const disposable = [];
      const resolved = [];
      for (const entry of list) {
        if (!withinTtl(entry, t) || entry.status === "used" || entry.status === "rejected") {
          disposable.push(entry);
        } else if (entry.status !== "pending") {
          resolved.push(entry);
        }
      }
      const evicted = new Set([...disposable, ...resolved].slice(0, list.length - max));
      list = list.filter((entry) => !evicted.has(entry));
    }
    await storage.save(list);
  }
  /** principal 缺省匹配任意委托人；给定时只认该委托人入队的条目（外部 token 与侧栏用户互不消费） */
  const samePrincipal = (e, principal) => principal == null || e.principal === String(principal);
  async function take(status, toolName, args, principal, scope) {
    const list = await read();
    const key = approvalKey(toolName, args, scope);
    const entry = list.find((e) => e.key === key && e.status === status && samePrincipal(e, principal));
    if (!entry) return null;
    entry.status = "used";
    entry.usedAt = now();
    await write(list);
    return entry;
  }
  const queue = {
    /** 入队；同一会话中同一委托人的同一调用已在等待时复用原条目 */
    async enqueue({ toolName, args = {}, reason = "", item = null, principal = "", sessionId = "", scope = null }) {
      const list = await read();
      const binding = approvalScope(scope);
      const key = approvalKey(toolName, args, binding);
      const session = String(sessionId || "");
      const existing = list.find((e) => e.key === key && e.status === "pending" &&
        samePrincipal(e, principal) && (e.sessionId || "") === session);
      if (existing) return existing;
      if (list.filter((e) => e.status === "pending").length >= max) {
        throw Object.assign(new Error("Approval queue is full"), { code: APPROVAL_QUEUE_FULL });
      }
      const entry = {
        id: randomId(),
        key,
        toolName: String(toolName || ""),
        argsPreview: preview(args),
        reason: String(reason || "").slice(0, 300),
        item: item ? { id: item.id, label: item.label } : null,
        principal: String(principal || ""),
        sessionId: session,
        ...(binding ? { scope: binding } : {}),
        status: "pending",
        createdAt: now(),
        resolvedAt: null,
      };
      await write([...list, entry]);
      return entry;
    },
    async list({ status } = {}) {
      const list = await read();
      return status ? list.filter((e) => e.status === status) : list;
    },
    async get(id) {
      return (await read()).find((e) => e.id === id) || null;
    },
    /** 用户批准 / 拒绝 */
    async resolve(id, allow) {
      const list = await read();
      const entry = list.find((e) => e.id === id && e.status === "pending");
      if (!entry) return null;
      entry.status = allow ? "approved" : "rejected";
      entry.resolvedAt = now();
      await write(list);
      return entry;
    },
    /** 有匹配的已批准条目则标记为已用并返回（一次批准只放行一次） */
    async consumeApproved(toolName, args = {}, { principal, scope } = {}) {
      return take("approved", toolName, args, principal, scope);
    },
    /** 有匹配的已拒绝条目则标记为已用并返回：把拒绝结果告诉重试的 Agent 一次 */
    async consumeRejected(toolName, args = {}, { principal, scope } = {}) {
      return take("rejected", toolName, args, principal, scope);
    },
    /** 纠偏后拒绝同一会话的旧轮次待审批条目，包括未绑定轮次的旧条目 */
    async invalidateSessionEpoch(sessionId, beforeEpoch) {
      if (!sessionId) return 0;
      const id = String(sessionId);
      const list = await read();
      const invalidated = list.filter((entry) => {
        const epoch = entry.scope?.turnEpoch;
        return entry.status === "pending" && entry.sessionId === id && (epoch == null || epoch < beforeEpoch);
      });
      if (!invalidated.length) return 0;
      const resolvedAt = now();
      for (const entry of invalidated) {
        entry.status = "rejected";
        entry.reason = "superseded_by_steer";
        entry.resolvedAt = resolvedAt;
      }
      await write(list);
      return invalidated.length;
    },
  };
  // Serialize mutations on the same adapter even when it has no cross-context lock.
  for (const name of ["enqueue", "resolve", "consumeApproved", "consumeRejected", "invalidateSessionEpoch"]) {
    const mutate = queue[name];
    queue[name] = (...args) => {
      const action = () => mutate(...args);
      const previous = storageMutations.get(storage) || Promise.resolve();
      const result = previous.then(() => storage.withLock ? storage.withLock(action) : action());
      storageMutations.set(storage, result.catch(() => {}));
      return result;
    };
  }
  return queue;
}
