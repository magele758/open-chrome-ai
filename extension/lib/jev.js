// Connection settings only. Decision policies belong to the new agent-loop adapter.
export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-latest";
export const JEV_MAX_CONCURRENCY = 4;

export function normalizeJevSettings(raw = {}) {
  return {
    ...raw,
    enabled: raw?.enabled === true,
    baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl.trim() : JEV_ENDPOINT,
    model: typeof raw?.model === "string" ? raw.model.trim() : JEV_MODEL,
    apiKey: typeof raw?.apiKey === "string" ? raw.apiKey.trim() : "",
  };
}

function parseIpv4(hostname) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

function isLocalHost(hostname) {
  const h = String(hostname || "").replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h.startsWith("fd7a:115c:a1e0:")) return true;
  if ((h.endsWith(".local") && h.length > 6 && !h.startsWith("."))
    || (h.endsWith(".ts.net") && h.length > 7 && !h.startsWith("."))) {
    return true;
  }
  const octets = parseIpv4(h);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 127
    || a === 10
    || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 100 && b >= 64 && b <= 127);
}

// 本机、内网或 Tailscale（100.64.0.0/10、*.ts.net）自托管服务常无需模型名与密钥，只在这类地址上放宽。
export function isJevConfigured(config) {
  let url;
  try { url = new URL(config?.baseUrl); } catch { return false; }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return false;
  if (isLocalHost(url.hostname)) return true;
  return Boolean(config?.model?.trim() && config?.apiKey?.trim());
}

function jevHeaders(settings) {
  const headers = { "Content-Type": "application/json" };
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
  return headers;
}

function hasErrorValue(value) {
  return value !== undefined && value !== null && value !== false && value !== "";
}

function findAnswerErrorKeys(answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return [];
  const failed = [];
  for (const [key, value] of Object.entries(answers)) {
    if (value && typeof value === "object" && hasErrorValue(value.error)) failed.push(key);
  }
  return failed;
}

function createAbortError(message = "JEV 请求已中止。") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function sleepWithAbort(ms, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function createConcurrencyLimiter(limit) {
  let active = 0;
  const queue = [];

  function acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(createAbortError("Aborted"));
    }
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx !== -1) queue.splice(idx, 1);
          reject(createAbortError("Aborted"));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      queue.push(entry);
    });
  }

  function release() {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next.onAbort && next.signal) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(createAbortError("Aborted"));
        continue;
      }
      next.resolve();
      return;
    }
    active = Math.max(0, active - 1);
  }

  return async function run(fn, signal) {
    await acquire(signal);
    try {
      if (signal?.aborted) {
        throw createAbortError("Aborted");
      }
      return await fn();
    } finally {
      release();
    }
  };
}

const runJevSlot = createConcurrencyLimiter(JEV_MAX_CONCURRENCY);

export async function testJevConnection(config, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const settings = normalizeJevSettings(config);
  if (!isJevConfigured(settings)) {
    throw new Error("请填写有效的 HTTP(S) 服务地址；非本机/内网/Tailscale 地址还需填写模型名称和 API Key。");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    return await runJevSlot(async () => {
      const response = await fetchImpl(settings.baseUrl, {
        method: "POST",
        headers: jevHeaders(settings),
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({
          ...(settings.model ? { model: settings.model } : {}),
          state: "PageLens connection test. The status is ready.",
          questions: { ready: { type: "noul", instructions: "Does the state say the status is ready?" } },
        }),
      });
      // Don't reflect arbitrary response bodies: they can contain echoed credentials.
      if (!response.ok) throw new Error(`连接失败（HTTP ${response.status}），请检查地址、密钥和模型。`);
      const data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("服务未返回有效的 JEV 结构化判断，请检查接口地址。");
      }
      if (hasErrorValue(data.error)) {
        throw new Error("JEV 服务返回了结构化判断错误，请检查地址、密钥和模型。");
      }
      const ready = data.answers && typeof data.answers === "object" && !Array.isArray(data.answers)
        ? data.answers.ready
        : null;
      if (ready && typeof ready === "object" && hasErrorValue(ready.error)) {
        throw new Error("JEV 服务返回了结构化判断错误（ready），请检查模型名称和接口地址。");
      }
      if (findAnswerErrorKeys(data.answers).length) {
        throw new Error("JEV 服务返回了结构化判断错误，请检查模型名称和接口地址。");
      }
      const probability = ready?.noul;
      if (typeof probability !== "number" || !Number.isFinite(probability) || probability < 0 || probability > 1) {
        throw new Error("服务未返回有效的 JEV 结构化判断，请检查接口地址。");
      }
      return { ms: Date.now() - start };
    }, controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("连接超时，请检查服务后重试。");
    if (error instanceof TypeError) throw new Error("无法连接 JEV 服务，请检查网络和接口地址。");
    if (error instanceof SyntaxError) throw new Error("服务返回了无效数据，请检查 JEV 接口地址。");
    throw error;
  } finally { clearTimeout(timer); }
}

export function isJevActive(settings) {
  const jev = settings?.jev;
  return Boolean(jev?.enabled) && isJevConfigured(jev);
}

const RETRY_STATUS = new Set([429, 503, 529]);

/** 发一次 Jev 请求，返回 answers。失败时不回显响应体（可能含回显的密钥）。 */
export async function askJev(config, { state, questions }, { fetchImpl = fetch, timeoutMs = 15000, retries = 2, signal } = {}) {
  if (signal?.aborted) throw createAbortError("JEV 请求已中止。");
  const settings = normalizeJevSettings(config);
  if (!isJevConfigured(settings)) throw new Error("JEV 未配置：请填写模型、API Key 和服务地址。");
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw createAbortError();
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort(createAbortError());
    if (signal) {
      if (signal.aborted) onCallerAbort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("JEV 请求超时。"));
    }, timeoutMs);
    let shouldRetry = false;
    try {
      const outcome = await runJevSlot(async () => {
        const response = await fetchImpl(settings.baseUrl, {
          method: "POST",
          headers: jevHeaders(settings),
          redirect: "error",
          signal: controller.signal,
          body: JSON.stringify({ ...(settings.model ? { model: settings.model } : {}), state, questions }),
        });
        if (signal?.aborted) throw createAbortError();
        if (RETRY_STATUS.has(response.status) && attempt < retries) {
          return { retry: true };
        }
        if (!response.ok) throw new Error(`JEV 请求失败（HTTP ${response.status}）。`);
        const data = await response.json();
        if (signal?.aborted) throw createAbortError();
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("JEV 返回了无效数据。");
        if (hasErrorValue(data.error)) throw new Error("JEV 服务返回了错误，请检查模型名称、密钥和服务状态。");
        if (!data.answers || typeof data.answers !== "object" || Array.isArray(data.answers)) {
          throw new Error("JEV 返回了无效数据。");
        }
        const errorKeys = findAnswerErrorKeys(data.answers);
        if (errorKeys.length) {
          const knownKeys = errorKeys.filter((k) => questions && typeof questions === "object" && Object.hasOwn(questions, k));
          const detail = knownKeys.length ? `（${knownKeys.join(", ")}）` : "";
          throw new Error(`JEV 问题处理失败${detail}，请检查模型名称或请求参数。`);
        }
        return { retry: false, answers: data.answers };
      }, controller.signal);
      if (outcome.retry) {
        shouldRetry = true;
      } else {
        return outcome.answers;
      }
    } catch (error) {
      if (signal?.aborted) throw createAbortError("JEV 请求已中止。");
      if (timedOut || controller.signal.aborted) throw new Error("JEV 请求超时。");
      if (error instanceof TypeError) throw new Error("无法连接 JEV 服务。");
      if (error instanceof SyntaxError) throw new Error("JEV 返回了无效数据。");
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onCallerAbort);
    }
    if (shouldRetry) {
      await sleepWithAbort(400 * 2 ** attempt, signal);
    }
  }
}
