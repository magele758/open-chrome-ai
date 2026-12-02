import assert from "node:assert/strict";
import {
  PACER_STATES,
  PACER_STORAGE_KEY,
  originGroupOf,
  detectThrottleSignal,
  createOriginPacer,
  getOriginPacer,
} from "../lib/agent/origin-pacer.js";

function memoryStorage() {
  const bag = new Map();
  return {
    bag,
    async get(key) {
      const keys = [].concat(key ?? []);
      const out = {};
      for (const item of keys) {
        if (bag.has(item)) out[item] = structuredClone(bag.get(item));
      }
      return out;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items || {})) {
        bag.set(key, structuredClone(value));
      }
    },
  };
}

function harness({
  t0 = 0,
  random = 0.5,
  defaults,
  sellerDefaults,
  storage,
} = {}) {
  let t = t0;
  const sleeps = [];
  const store = storage || memoryStorage();
  const rand = typeof random === "function" ? random : () => random;
  const pacer = createOriginPacer({
    now: () => t,
    random: rand,
    sleep: async (ms) => {
      const n = Math.max(0, Number(ms) || 0);
      sleeps.push(n);
      t += n;
    },
    storage: store,
    defaults,
    sellerDefaults,
  });
  return {
    pacer,
    storage: store,
    sleeps,
    get t() { return t; },
    set t(v) { t = v; },
    advance(ms) { t += ms; },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(times = 40) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function until(pred, label, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    if (await pred()) return;
    await Promise.resolve();
  }
  throw new Error(`condition not met: ${label}`);
}

const FAST = {
  maxInFlight: 3,
  minGapMs: 0,
  jitterRatio: 0,
  baseCooldownMs: 10_000,
  maxCooldownMs: 600_000,
  consecutiveFailuresToSlow: 2,
};

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("originGroupOf keeps seller subdomains and ordinary hosts apart", () => {
  assert.equal(originGroupOf("https://www.example.com/a"), "www.example.com");
  assert.equal(originGroupOf("https://www.example.com/b?q=1"), "www.example.com");
  assert.equal(originGroupOf("https://shop.example.com/item"), "shop.example.com");
  assert.notEqual(
    originGroupOf("https://www.example.com/a"),
    originGroupOf("https://shop.example.com/item"),
  );
  assert.equal(originGroupOf("https://Example.COM:8443/x"), "example.com");
  assert.equal(originGroupOf("seller.tiktok.com/product/1"), "seller.tiktok.com");
  assert.notEqual(
    originGroupOf("https://seller-jp.tiktok.com/p"),
    originGroupOf("https://seller-mx.tiktok.com/p"),
  );
  assert.equal(originGroupOf("https://us.seller.tiktok.com/home"), "us.seller.tiktok.com");
  assert.equal(originGroupOf("https://sellerhub.shein.com/dashboard"), "sellerhub.shein.com");
  assert.equal(originGroupOf("  HTTPS://Seller.TikTok.com/a  "), "seller.tiktok.com");
  assert.equal(originGroupOf("  not a url  "), "not a url");
  assert.equal(originGroupOf(""), "");
  assert.equal(originGroupOf(null), "");
});

test("detectThrottleSignal classifies status, rate-limit text, captcha, and login", () => {
  const http = { kind: "throttle", code: "HTTP_429", reason: "站点返回限流状态码" };
  const rate = { kind: "throttle", code: "RATE_LIMIT", reason: "站点提示请求过于频繁" };
  const captcha = { kind: "captcha", code: "CAPTCHA_REQUIRED", reason: "站点要求人工安全验证" };
  const login = { kind: "login", code: "LOGIN_REQUIRED", reason: "站点登录态失效，需要人工重新登录" };

  assert.deepEqual(detectThrottleSignal("", { status: 429 }), http);
  assert.deepEqual(detectThrottleSignal("ok", { status: 503 }), http);
  assert.deepEqual(detectThrottleSignal("请完成人机验证", { status: 429 }), http);
  assert.equal(detectThrottleSignal("missing", { status: 500 }), null);
  assert.equal(detectThrottleSignal("welcome"), null);
  assert.equal(detectThrottleSignal(""), null);
  assert.equal(detectThrottleSignal(null), null);

  for (const text of ["操作频繁", "操作过于频繁", "请求过于频繁", "提交太频繁", "Too Many Requests", "rate limit", "rate-limit", "ratelimit", "error 429"]) {
    assert.deepEqual(detectThrottleSignal(text), rate, text);
  }
  for (const text of ["captcha", "VerifyCenter", "人机验证", "安全验证", "滑动验证", "拖动滑块"]) {
    assert.deepEqual(detectThrottleSignal(text), captcha, text);
  }
  for (const text of ["SELLER_LOGIN_REQUIRED", "登录已失效", "重新登录", "Please log in", "Sign in to continue"]) {
    assert.deepEqual(detectThrottleSignal(text), login, text);
  }
  assert.deepEqual(detectThrottleSignal("captcha please log in"), captcha);
  assert.deepEqual(detectThrottleSignal("429 captcha"), rate);
});

test("same-origin concurrency never exceeds maxInFlight", async () => {
  const h = harness({
    defaults: { ...FAST, maxInFlight: 2 },
    sellerDefaults: { ...FAST, maxInFlight: 2, minGapMs: 0 },
  });
  const url = "https://example.com/nav";
  const hold = deferred();
  let started = 0;
  const runs = [];
  for (let i = 0; i < 4; i += 1) {
    runs.push(h.pacer.run(url, async () => {
      started += 1;
      await hold.promise;
      return i;
    }));
  }
  await until(async () => started === 2 && (await h.pacer.getStatus(url)).inFlight === 2, "cap filled");
  const mid = await h.pacer.getStatus(url);
  assert.equal(mid.inFlight, 2);
  assert.ok(mid.stats.maxInFlightSeen <= 2);
  assert.equal(mid.stats.maxInFlightSeen, 2);
  await flush(20);
  assert.equal(started, 2);
  hold.resolve();
  await withTimeout(Promise.all(runs), 2000, "drain queue");
  const done = await h.pacer.getStatus(url);
  assert.equal(done.inFlight, 0);
  assert.ok(done.stats.maxInFlightSeen <= 2);
});

test("seller hosts and kind=seller use the tighter cap", async () => {
  const h = harness({
    defaults: { ...FAST, maxInFlight: 3 },
    sellerDefaults: { ...FAST, maxInFlight: 2 },
  });
  const shop = "https://shop.example.com/a";
  const seller = "https://sellerhub.shein.com/list";
  const forced = "https://plain.example.com/a";
  assert.equal((await h.pacer.getStatus(shop)).limits.maxInFlight, 3);
  assert.equal((await h.pacer.getStatus(shop)).limits.minGapMs, 0);
  assert.equal((await h.pacer.getStatus(seller)).limits.maxInFlight, 2);
  assert.equal((await h.pacer.getStatus(seller)).seller, true);
  assert.equal((await h.pacer.getStatus(forced, { kind: "seller" })).limits.maxInFlight, 2);

  const hold = deferred();
  let sellerStarted = 0;
  let shopStarted = 0;
  const runs = [];
  for (let i = 0; i < 3; i += 1) {
    runs.push(h.pacer.run(seller, async () => {
      sellerStarted += 1;
      await hold.promise;
    }));
    runs.push(h.pacer.run(shop, async () => {
      shopStarted += 1;
      await hold.promise;
    }));
  }
  await until(
    async () => sellerStarted === 2 && shopStarted === 3,
    "independent caps",
  );
  await flush(20);
  assert.equal(sellerStarted, 2);
  assert.equal(shopStarted, 3);
  assert.equal((await h.pacer.getStatus(seller)).inFlight, 2);
  assert.equal((await h.pacer.getStatus(shop)).inFlight, 3);
  hold.resolve();
  await withTimeout(Promise.all(runs), 2000, "seller drain");
});

test("adjacent starts honor minGapMs ± jitter and other origins do not wait", async () => {
  const low = harness({
    random: 0,
    defaults: { ...FAST, minGapMs: 1000, jitterRatio: 0.3 },
  });
  const starts = [];
  await withTimeout(Promise.all([0, 1, 2].map(() => low.pacer.run("https://a.example/x", async () => {
    starts.push(low.t);
  }))), 2000, "low jitter");
  assert.deepEqual(starts, [0, 700, 1400]);

  const mid = harness({
    random: 0.5,
    defaults: { ...FAST, minGapMs: 1000, jitterRatio: 0.3 },
  });
  const midStarts = [];
  await withTimeout(Promise.all([0, 1, 2].map(() => mid.pacer.run("https://a.example/x", async () => {
    midStarts.push(mid.t);
  }))), 2000, "mid jitter");
  assert.deepEqual(midStarts, [0, 1000, 2000]);

  const high = harness({
    random: 1,
    defaults: { ...FAST, minGapMs: 1000, jitterRatio: 0.3 },
  });
  const highStarts = [];
  await withTimeout(Promise.all([0, 1, 2].map(() => high.pacer.run("https://a.example/x", async () => {
    highStarts.push(high.t);
  }))), 2000, "high jitter");
  assert.deepEqual(highStarts, [0, 1300, 2600]);

  const both = harness({
    random: 0.5,
    defaults: { ...FAST, minGapMs: 5000, jitterRatio: 0 },
  });
  const seen = {};
  await Promise.all([
    both.pacer.run("https://a.example/1", async () => { seen.a = both.t; }),
    both.pacer.run("https://b.example/1", async () => { seen.b = both.t; }),
  ]);
  assert.equal(seen.a, 0);
  assert.equal(seen.b, 0);
  assert.deepEqual(both.sleeps, []);
  // b's own gap still applies. a's follow-up does not stack another gap on top of it.
  await both.pacer.run("https://b.example/2", async () => { seen.b2 = both.t; });
  assert.equal(seen.b2, 5000);
  assert.equal(both.t, 5000);
  await both.pacer.run("https://a.example/2", async () => { seen.a2 = both.t; });
  assert.equal(seen.a2, 5000);
  assert.equal(both.t, 5000);
});

test("consecutive throttle signals move normal → slowed → paused and block retry", async () => {
  const h = harness({
    random: 0.5,
    defaults: { ...FAST, minGapMs: 600, maxInFlight: 3 },
  });
  const url = "https://shop.example/item";
  const other = "https://other.example/item";

  await h.pacer.recordSignal(url, "throttle");
  let status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.NORMAL);
  assert.equal(status.consecutiveSignals, 1);
  assert.equal(await h.pacer.shouldRetry(url), true);

  await h.pacer.recordSignal(url, "timeout");
  status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.SLOWED);
  assert.equal(status.code, "TIMEOUT");
  assert.equal(status.limits.minGapMs, 1200);
  assert.equal(status.limits.maxInFlight, 2);
  assert.equal(await h.pacer.shouldRetry(url), false);

  await h.pacer.recordSignal(url, { kind: "throttle", reason: "站点提示请求过于频繁" });
  status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.PAUSED);
  assert.equal(status.cooldownUntil, 40_000);
  assert.equal(status.limits.maxInFlight, 1);
  assert.equal(await h.pacer.shouldRetry(url), false);

  const gate = await h.pacer.canStart(url);
  assert.equal(gate.ok, false);
  assert.equal(gate.state, "paused");
  assert.equal(gate.waitMs, 40_000);

  let called = false;
  await assert.rejects(
    h.pacer.run(url, async () => { called = true; }),
    (err) => err.code === "ORIGIN_COOLDOWN"
      && err.state === "paused"
      && err.origin === "shop.example"
      && err.waitMs === 40_000,
  );
  assert.equal(called, false);
  assert.equal((await h.pacer.canStart(other)).ok, true);
  assert.equal(await h.pacer.shouldRetry(other), true);
});

test("retryAfterMs wins when larger, then a half-open probe recovers to normal", async () => {
  const limits = { ...FAST, consecutiveFailuresToSlow: 1, baseCooldownMs: 10_000, minGapMs: 600 };
  const h = harness({ random: 0.5, defaults: limits });
  const url = "https://shop.example/a";

  await h.pacer.recordSignal(url, "error");
  assert.equal((await h.pacer.getStatus(url)).state, PACER_STATES.SLOWED);

  await h.pacer.recordSignal(url, "throttle", { retryAfterMs: 1000 });
  assert.equal((await h.pacer.getStatus(url)).cooldownUntil, 20_000);

  await h.pacer.resume(url);
  await h.pacer.recordSignal(url, "throttle");
  await h.pacer.recordSignal(url, "throttle", { retryAfterMs: 50_000 });
  let status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.PAUSED);
  assert.equal(status.cooldownUntil, h.t + 50_000);

  const jittered = harness({ random: 0, defaults: limits });
  await jittered.pacer.recordSignal(url, "throttle");
  await jittered.pacer.recordSignal(url, "throttle");
  assert.equal((await jittered.pacer.getStatus(url)).cooldownUntil, 16_000);
  const wide = harness({ random: 1, defaults: limits });
  await wide.pacer.recordSignal(url, "throttle");
  await wide.pacer.recordSignal(url, "throttle");
  assert.equal((await wide.pacer.getStatus(url)).cooldownUntil, 24_000);

  h.advance(50_000);
  const probeGate = await h.pacer.canStart(url);
  assert.equal(probeGate.ok, true);
  assert.equal(probeGate.probing, true);
  assert.equal(probeGate.state, "paused");

  const hold = deferred();
  let probes = 0;
  const first = h.pacer.run(url, async () => {
    probes += 1;
    h.advance(100);
    await hold.promise;
    return "probe";
  });
  await until(async () => probes === 1, "probe started");
  let secondStarted = false;
  const second = h.pacer.run(url, async () => {
    secondStarted = true;
    probes += 1;
    throw new Error("not a throttle");
  });
  await flush(30);
  assert.equal(secondStarted, false);
  assert.equal((await h.pacer.getStatus(url)).inFlight, 1);
  hold.resolve();
  assert.equal(await withTimeout(first, 2000, "probe finish"), "probe");
  await assert.rejects(withTimeout(second, 2000, "second after probe"), /not a throttle/);
  status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.SLOWED);
  assert.equal(status.consecutiveSuccesses, 0);
  assert.equal(status.ewmaMs, 100);
  assert.equal(status.cooldownUntil, 0);

  await h.pacer.recordSuccess(url, { durationMs: 200 });
  status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.SLOWED);
  assert.equal(status.consecutiveSuccesses, 1);
  assert.equal(status.ewmaMs, 120);

  await h.pacer.recordSuccess(url);
  status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.NORMAL);
  assert.equal(status.reason, "");
  assert.equal(status.code, "");
  assert.equal(await h.pacer.shouldRetry(url), true);
});

test("a failed probe does not recover, and a 429 during the probe re-pauses", async () => {
  const h = harness({
    random: 0.5,
    defaults: { ...FAST, consecutiveFailuresToSlow: 1, baseCooldownMs: 10_000 },
  });
  const url = "https://shop.example/probe";
  await h.pacer.recordSignal(url, "throttle");
  await h.pacer.recordSignal(url, "throttle");
  h.advance(20_000);

  let calls = 0;
  await assert.rejects(h.pacer.run(url, async () => {
    calls += 1;
    throw new Error("probe failed");
  }));
  assert.equal(calls, 1);
  assert.equal((await h.pacer.getStatus(url)).state, PACER_STATES.PAUSED);
  assert.equal((await h.pacer.canStart(url)).ok, true);

  const boom = Object.assign(new Error("slow down"), { status: 429, retryAfterMs: 80_000 });
  await assert.rejects(h.pacer.run(url, async () => { throw boom; }), (err) => err === boom);
  const status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.PAUSED);
  assert.equal(status.code, "HTTP_429");
  assert.ok(status.cooldownUntil >= h.t + 80_000);
  assert.equal((await h.pacer.canStart(url)).ok, false);
});

test("run() records throttle text and leaves unrelated errors alone", async () => {
  const h = harness({
    random: 0.5,
    defaults: { ...FAST, consecutiveFailuresToSlow: 1 },
  });
  const url = "https://shop.example/err";
  const captcha = new Error("请完成滑动验证");
  await assert.rejects(h.pacer.run(url, async () => { throw captcha; }), (err) => err === captcha);
  const status = await h.pacer.getStatus(url);
  assert.equal(status.state, PACER_STATES.HALTED);
  assert.equal(status.code, "CAPTCHA_REQUIRED");

  const other = "https://other.example/err";
  await assert.rejects(h.pacer.run(other, async () => { throw new Error("boom"); }));
  const clean = await h.pacer.getStatus(other);
  assert.equal(clean.state, PACER_STATES.NORMAL);
  assert.equal(clean.consecutiveSignals, 0);

  const limited = Object.assign(new Error("nope"), { statusCode: 503 });
  await assert.rejects(h.pacer.run(other, async () => { throw limited; }));
  assert.equal((await h.pacer.getStatus(other)).state, PACER_STATES.SLOWED);
  assert.equal((await h.pacer.getStatus(other)).code, "HTTP_429");
});

test("captcha and login halt until resume(), no matter how far the clock moves", async () => {
  for (const kind of ["captcha", "login"]) {
    const h = harness({ defaults: FAST });
    const url = "https://seller-mx.tiktok.com/home";
    const signal = kind === "captcha"
      ? detectThrottleSignal("安全验证")
      : "login";
    await h.pacer.recordSignal(url, signal);
    let status = await h.pacer.getStatus(url);
    assert.equal(status.state, PACER_STATES.HALTED);
    assert.equal(status.code, kind === "captcha" ? "CAPTCHA_REQUIRED" : "LOGIN_REQUIRED");
    assert.equal(status.reason, kind === "captcha"
      ? "站点要求人工安全验证"
      : "站点登录态失效，需要人工重新登录");
    const blocked = await h.pacer.canStart(url);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.waitMs, Infinity);
    assert.equal(await h.pacer.shouldRetry(url), false);

    let called = false;
    await assert.rejects(
      h.pacer.run(url, async () => { called = true; }),
      (err) => err.code === "ORIGIN_HALTED" && err.state === "halted" && err.origin === "seller-mx.tiktok.com" && err.waitMs === Infinity,
    );
    assert.equal(called, false);

    h.t += 1e15;
    await h.pacer.recordSuccess(url, { durationMs: 10 });
    await h.pacer.recordSignal(url, "throttle");
    status = await h.pacer.getStatus(url);
    assert.equal(status.state, PACER_STATES.HALTED);
    assert.equal((await h.pacer.canStart(url)).ok, false);

    await h.pacer.resume(url);
    status = await h.pacer.getStatus(url);
    assert.equal(status.state, PACER_STATES.NORMAL);
    assert.equal(status.cooldownUntil, 0);
    assert.equal(status.consecutiveSignals, 0);
    assert.equal(status.reason, "");
    assert.equal(status.code, "");
    assert.equal(await h.pacer.run(url, async () => "back"), "back");
  }
});

test("AbortSignal leaves the queue immediately and does not keep the slot", async () => {
  const h = harness({ defaults: { ...FAST, maxInFlight: 1 } });
  const url = "https://example.com/queue";
  const hold = deferred();
  let firstRan = false;
  const first = h.pacer.run(url, async () => {
    firstRan = true;
    await hold.promise;
  });
  await until(async () => firstRan && (await h.pacer.getStatus(url)).inFlight === 1, "holder in flight");

  const ac = new AbortController();
  let secondRan = false;
  const second = h.pacer.run(url, async () => { secondRan = true; }, { signal: ac.signal });
  const secondResult = second.then(
    () => { throw new Error("queued run should reject"); },
    (err) => err,
  );
  let thirdRan = false;
  const third = h.pacer.run(url, async () => { thirdRan = true; return "third"; });
  await flush(40);
  assert.equal(secondRan, false);
  assert.equal(thirdRan, false);
  assert.equal((await h.pacer.getStatus(url)).inFlight, 1);

  ac.abort();
  const aborted = await withTimeout(secondResult, 2000, "abort");
  assert.equal(aborted.name, "AbortError");
  assert.equal(secondRan, false);
  assert.equal(thirdRan, false);
  assert.equal((await h.pacer.getStatus(url)).inFlight, 1);

  hold.resolve();
  await withTimeout(first, 2000, "holder done");
  assert.equal(await withTimeout(third, 2000, "next after abort"), "third");
  assert.equal(secondRan, false);
  assert.equal((await h.pacer.getStatus(url)).inFlight, 0);

  const pre = new AbortController();
  pre.abort();
  let preRan = false;
  await assert.rejects(
    h.pacer.run(url, async () => { preRan = true; }, { signal: pre.signal }),
    (err) => err.name === "AbortError",
  );
  assert.equal(preRan, false);
  assert.equal((await h.pacer.getStatus(url)).inFlight, 0);
});

test("injected storage shares cooldown between two pacers", async () => {
  const storage = memoryStorage();
  const limits = { ...FAST, consecutiveFailuresToSlow: 1, baseCooldownMs: 10_000 };
  const a = harness({
    random: 0.5,
    storage,
    defaults: limits,
    sellerDefaults: limits,
  });
  const b = harness({
    random: 0.5,
    storage,
    defaults: limits,
    sellerDefaults: limits,
  });
  const url = "https://seller.tiktok.com/product/1";
  const other = "https://example.com/";

  await a.pacer.recordSignal(url, "throttle");
  await a.pacer.recordSignal(url, "throttle", { retryAfterMs: 50_000 });
  const fromA = await a.pacer.getStatus(url);
  assert.equal(fromA.state, PACER_STATES.PAUSED);

  const fromB = await b.pacer.getStatus(url);
  assert.equal(fromB.state, PACER_STATES.PAUSED);
  assert.equal(fromB.cooldownUntil, fromA.cooldownUntil);
  assert.equal(fromB.code, "RATE_LIMIT");
  assert.equal(await b.pacer.shouldRetry(url), false);
  let called = false;
  await assert.rejects(
    b.pacer.run(url, async () => { called = true; }),
    (err) => err.code === "ORIGIN_COOLDOWN" && err.origin === "seller.tiktok.com",
  );
  assert.equal(called, false);
  assert.equal((await b.pacer.getStatus(other)).state, PACER_STATES.NORMAL);

  const bucket = storage.bag.get(PACER_STORAGE_KEY);
  assert.equal(bucket["seller.tiktok.com"].state, "paused");
  assert.equal(bucket["seller.tiktok.com"].inFlight, 0);

  await a.pacer.resume(url);
  const resumed = await b.pacer.getStatus(url);
  assert.equal(resumed.state, PACER_STATES.NORMAL);
  assert.equal(resumed.cooldownUntil, 0);
  assert.equal(resumed.consecutiveSignals, 0);
  assert.equal(await b.pacer.run(url, async () => "shared"), "shared");

  const rows = await a.pacer.listStatuses();
  assert.deepEqual(rows.map((row) => row.origin).sort(), ["example.com", "seller.tiktok.com"]);
  await a.pacer.reset();
  assert.deepEqual(storage.bag.get(PACER_STORAGE_KEY), {});
  assert.equal((await b.pacer.getStatus(url)).state, PACER_STATES.NORMAL);
});

test("waitIfPaused sleeps out the cooldown, then a success steps back to slowed", async () => {
  const h = harness({
    random: 0.5,
    defaults: { ...FAST, consecutiveFailuresToSlow: 1, baseCooldownMs: 10_000, minGapMs: 0 },
  });
  const url = "https://example.com/wait";
  const waits = [];
  await h.pacer.recordSignal(url, "throttle");
  await h.pacer.recordSignal(url, "throttle");
  const result = await h.pacer.run(url, async () => "later", {
    waitIfPaused: true,
    onWait: (info) => waits.push(info),
  });
  assert.equal(result, "later");
  assert.equal(waits[0].waitMs, 20_000);
  assert.equal(h.t, 20_000);
  assert.equal((await h.pacer.getStatus(url)).state, PACER_STATES.SLOWED);
});

test("throwing storage degrades to in-memory pacing", async () => {
  const storage = {
    async get() { throw new Error("storage get failed"); },
    async set() { throw new Error("storage set failed"); },
  };
  const h = harness({ storage, defaults: FAST });
  const url = "https://example.com/memory";
  assert.equal(await h.pacer.run(url, async () => "go"), "go");
  await h.pacer.recordSignal(url, "throttle");
  const gate = await h.pacer.canStart(url);
  assert.equal(gate.ok, true);
  assert.equal(gate.state, PACER_STATES.NORMAL);
  await h.pacer.recordSignal(url, "captcha");
  const halted = await h.pacer.canStart(url);
  assert.equal(halted.ok, false);
  assert.equal(halted.state, PACER_STATES.HALTED);
  let called = false;
  await assert.rejects(
    h.pacer.run(url, async () => { called = true; }),
    (err) => err.code === "ORIGIN_HALTED" && err.state === "halted",
  );
  assert.equal(called, false);
  await h.pacer.reset();
  assert.equal((await h.pacer.canStart(url)).ok, true);
});

test("waitIfPaused sees a captcha halt written by another pacer during the wait", async () => {
  const storage = memoryStorage();
  const limits = { ...FAST, consecutiveFailuresToSlow: 1, baseCooldownMs: 10_000, minGapMs: 0 };
  let t = 0;
  const url = "https://example.com/cool";
  let armHalt = false;
  const peer = createOriginPacer({
    now: () => t,
    random: () => 0.5,
    sleep: async () => {},
    storage,
    defaults: limits,
  });
  const pacer = createOriginPacer({
    now: () => t,
    random: () => 0.5,
    sleep: async (ms) => {
      t += Math.max(0, Number(ms) || 0);
      if (!armHalt) return;
      armHalt = false;
      await peer.recordSignal(url, "captcha");
    },
    storage,
    defaults: limits,
  });
  await pacer.recordSignal(url, "throttle");
  await pacer.recordSignal(url, "throttle");
  armHalt = true;
  let called = false;
  await assert.rejects(
    pacer.run(url, async () => { called = true; }, { waitIfPaused: true }),
    (err) => err.code === "ORIGIN_HALTED" && err.state === "halted" && err.origin === "example.com",
  );
  assert.equal(called, false);
  assert.equal((await pacer.getStatus(url)).state, PACER_STATES.HALTED);
});

test("constants and the shared pacer stay stable", () => {
  assert.deepEqual(PACER_STATES, {
    NORMAL: "normal",
    SLOWED: "slowed",
    PAUSED: "paused",
    HALTED: "halted",
  });
  assert.equal(Object.isFrozen(PACER_STATES), true);
  assert.equal(PACER_STORAGE_KEY, "pl.originPacer.state");
  const shared = getOriginPacer();
  assert.equal(getOriginPacer(), shared);
  assert.equal(typeof shared.run, "function");
  assert.equal(typeof shared.shouldRetry, "function");
});

test("default storage uses chrome.storage.session when it is installed", async () => {
  const previous = globalThis.chrome;
  const bag = new Map();
  globalThis.chrome = {
    storage: {
      session: {
        async get(key) {
          const out = {};
          if (bag.has(key)) out[key] = structuredClone(bag.get(key));
          return out;
        },
        async set(items) {
          for (const [key, value] of Object.entries(items)) bag.set(key, structuredClone(value));
        },
      },
    },
  };
  try {
    const pacer = createOriginPacer({
      now: () => 5,
      random: () => 0.5,
      sleep: async () => {},
      defaults: { ...FAST, consecutiveFailuresToSlow: 1 },
    });
    await pacer.recordSignal("https://example.com/a", "captcha");
    assert.equal(bag.get(PACER_STORAGE_KEY)["example.com"].state, "halted");
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(err);
  }
}
if (failed) {
  console.error(`\n${failed} failed, ${tests.length - failed} passed`);
  process.exit(1);
}
console.log(`\n${tests.length} passed`);
