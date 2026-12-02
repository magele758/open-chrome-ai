/**
 * Unified ExternalAgentHub registry: pluggable adapter management,
 * per-profileMarker task & bounded event-ring persistence (0700/0600),
 * idempotent dispatch, cursor-based reconcile with gap detection, and
 * transport attach/detach lifecycle that NEVER cancels running external tasks.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBinResolver } from "./bin-resolver.mjs";
import { createPayloadStore } from "./payload-store.mjs";
import {
  HUB_ERROR_CODES,
  HUB_IDS,
  HubError,
  TERMINAL_STATUSES,
  isValidProfileMarker,
  normalizeTarget,
  normalizeTaskView,
  serializeHubError,
} from "./types.mjs";

export const DEFAULT_EVENT_RING_SIZE = 500;
const HUB_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function ensureDir0700(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* ignore on non-POSIX */
  }
}

function writeJsonAtomic0600(filePath, obj) {
  const dir = path.dirname(filePath);
  ensureDir0700(dir);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function normalizeConfig(raw, fallbackDefaultHub = "opc-os") {
  const src = raw && typeof raw === "object" ? raw : {};
  const defaultHub =
    typeof src.defaultHub === "string" && HUB_ID_RE.test(src.defaultHub.trim())
      ? src.defaultHub.trim()
      : fallbackDefaultHub;
  const repoMappings = Array.isArray(src.repoMappings) ? src.repoMappings.slice() : [];
  const hubEndpoints =
    src.hubEndpoints && typeof src.hubEndpoints === "object" && !Array.isArray(src.hubEndpoints)
      ? { ...src.hubEndpoints }
      : {};
  return { defaultHub, repoMappings, hubEndpoints };
}

function taskSnapshotChanged(prev, next) {
  if (!prev) return true;
  if (prev.status !== next.status) return true;
  if (prev.phase !== next.phase) return true;
  if (prev.summary !== next.summary) return true;
  if (prev.waitingPrompt !== next.waitingPrompt) return true;
  if (prev.providerStatus !== next.providerStatus) return true;
  if (JSON.stringify(prev.blocked || null) !== JSON.stringify(next.blocked || null)) return true;
  if (JSON.stringify(prev.artifacts || []) !== JSON.stringify(next.artifacts || [])) return true;
  if (JSON.stringify(prev.error || null) !== JSON.stringify(next.error || null)) return true;
  return false;
}

export function createHubRegistry({
  adapters,
  payloadStore,
  binResolver,
  env = process.env,
  tasksDir = path.join(os.homedir(), ".pagelens", "hub-tasks"),
  defaultHub = "opc-os",
  config = {},
  eventRingSize = DEFAULT_EVENT_RING_SIZE,
  now = () => Date.now(),
  emit = () => {},
} = {}) {
  const hasExplicitAdapters = adapters !== undefined;
  const store = payloadStore || createPayloadStore({ now });
  const resolver = binResolver || createBinResolver({ env });
  const resolvedTasksDir = path.resolve(tasksDir);
  const baseConfig = normalizeConfig({ defaultHub, ...config }, defaultHub);

  const adapterMap = new Map();
  const adapterUnsubs = new Map();
  const buckets = new Map(); // profileMarker -> bucket state
  const transports = new Map(); // profileMarker -> Set<sink>
  const inFlightDispatches = new Map(); // `${profileMarker}:${pagelensTaskId}` -> Promise<TaskView>
  let adaptersLoadPromise = null;
  let lastAppliedConfig = baseConfig;

  function applyConfigToAdapters(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    lastAppliedConfig = cfg;
    for (const adapter of adapterMap.values()) {
      if (typeof adapter.configure === "function") {
        try {
          adapter.configure(cfg);
        } catch {
          /* isolate adapter configure error */
        }
      }
    }
  }

  function resolveProfileMarker(raw) {
    if (raw === undefined || raw === null || raw === "") return "default";
    if (!isValidProfileMarker(raw)) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Invalid profileMarker: ${String(raw)}`);
    }
    return raw;
  }

  function bucketPathFor(marker) {
    const dir = path.resolve(resolvedTasksDir, marker);
    const prefix = resolvedTasksDir.endsWith(path.sep) ? resolvedTasksDir : resolvedTasksDir + path.sep;
    if (!dir.startsWith(prefix)) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "profileMarker path escapes tasksDir");
    }
    return path.join(dir, "state.json");
  }

  function persistBucket(marker, bucket) {
    const filePath = bucketPathFor(marker);
    ensureDir0700(resolvedTasksDir);
    writeJsonAtomic0600(filePath, {
      version: 1,
      profileMarker: marker,
      config: bucket.config,
      tasks: bucket.tasks,
      events: bucket.events,
      lastSeq: bucket.lastSeq,
      prunedBeforeSeq: bucket.prunedBeforeSeq,
    });
  }

  function loadBucket(rawMarker) {
    const marker = resolveProfileMarker(rawMarker);
    if (buckets.has(marker)) return { marker, bucket: buckets.get(marker) };

    const filePath = bucketPathFor(marker);
    let parsed = null;
    if (fs.existsSync(filePath)) {
      try {
        parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      } catch {
        parsed = null;
      }
    }

    const tasks = {};
    if (parsed?.tasks && typeof parsed.tasks === "object") {
      for (const [id, rawTask] of Object.entries(parsed.tasks)) {
        if (!rawTask || typeof rawTask !== "object") continue;
        tasks[id] = normalizeTaskView({ ...rawTask, pagelensTaskId: rawTask.pagelensTaskId || id });
      }
    }

    const events = {};
    if (parsed?.events && typeof parsed.events === "object") {
      for (const [hubId, list] of Object.entries(parsed.events)) {
        if (Array.isArray(list)) events[hubId] = list.slice();
      }
    }

    const lastSeq = {};
    if (parsed?.lastSeq && typeof parsed.lastSeq === "object") {
      for (const [hubId, seq] of Object.entries(parsed.lastSeq)) {
        if (Number.isInteger(seq) && seq >= 0) lastSeq[hubId] = seq;
      }
    }

    const prunedBeforeSeq = {};
    if (parsed?.prunedBeforeSeq && typeof parsed.prunedBeforeSeq === "object") {
      for (const [hubId, seq] of Object.entries(parsed.prunedBeforeSeq)) {
        if (Number.isInteger(seq) && seq >= 0) prunedBeforeSeq[hubId] = seq;
      }
    }

    const bucket = {
      config: normalizeConfig({ ...baseConfig, ...(parsed?.config || {}) }, baseConfig.defaultHub),
      tasks,
      events,
      lastSeq,
      prunedBeforeSeq,
    };

    buckets.set(marker, bucket);
    return { marker, bucket };
  }

  function recordEvent(rawMarker, hubId, event) {
    const { marker, bucket } = loadBucket(rawMarker);
    const id = String(hubId || "unknown");
    const seq = (bucket.lastSeq[id] || 0) + 1;
    bucket.lastSeq[id] = seq;

    const entry = {
      profileMarker: marker,
      hubId: id,
      seq,
      ts: now(),
      event,
    };

    if (!Array.isArray(bucket.events[id])) bucket.events[id] = [];
    bucket.events[id].push(entry);

    if (eventRingSize <= 0) {
      bucket.events[id] = [];
      bucket.prunedBeforeSeq[id] = seq + 1;
    } else if (bucket.events[id].length > eventRingSize) {
      const excess = bucket.events[id].length - eventRingSize;
      bucket.events[id].splice(0, excess);
      bucket.prunedBeforeSeq[id] = bucket.events[id][0].seq;
    }

    persistBucket(marker, bucket);

    const sinks = transports.get(marker);
    if (sinks) {
      for (const sink of sinks) {
        try {
          sink(entry);
        } catch {
          /* isolate sink failures */
        }
      }
    }
    try {
      emit(entry);
    } catch {
      /* isolate observer failures */
    }
    return entry;
  }

  function findTaskInBucket(bucket, args = {}) {
    const directId = args.pagelensTaskId || args.taskId;
    if (directId && bucket.tasks[String(directId)]) {
      return bucket.tasks[String(directId)];
    }
    const wantHubTaskId = args.hubTaskId != null ? String(args.hubTaskId) : directId != null ? String(directId) : "";
    if (!wantHubTaskId) return null;
    for (const task of Object.values(bucket.tasks)) {
      if (args.hubId && task.hubId !== args.hubId) continue;
      if (task.hubTaskId === wantHubTaskId) return task;
    }
    return null;
  }

  function handleAdapterEvent(hubId, rawEvt) {
    if (!rawEvt || typeof rawEvt !== "object") return;
    const explicitMarker =
      rawEvt.profileMarker && isValidProfileMarker(rawEvt.profileMarker) ? rawEvt.profileMarker : null;

    let targetMarkers = [];
    if (explicitMarker) {
      targetMarkers = [explicitMarker];
    } else {
      const taskKey = rawEvt.pagelensTaskId || rawEvt.task?.pagelensTaskId || "";
      const hubTaskId = rawEvt.hubTaskId || rawEvt.task?.hubTaskId || rawEvt.taskId || "";
      if (taskKey || hubTaskId) {
        for (const [marker, bucket] of buckets.entries()) {
          const match = findTaskInBucket(bucket, { hubId, pagelensTaskId: taskKey, hubTaskId });
          if (match) targetMarkers.push(marker);
        }
      }
      if (targetMarkers.length === 0) {
        targetMarkers = transports.size > 0 ? [...transports.keys()] : [...buckets.keys()];
      }
    }

    for (const marker of targetMarkers) {
      const { bucket } = loadBucket(marker);
      let eventPayload = rawEvt;
      if (rawEvt.task && typeof rawEvt.task === "object") {
        const existing = findTaskInBucket(bucket, {
          hubId,
          pagelensTaskId: rawEvt.task.pagelensTaskId || rawEvt.pagelensTaskId,
          hubTaskId: rawEvt.task.hubTaskId || rawEvt.hubTaskId,
        });
        const pagelensTaskId = String(
          rawEvt.task.pagelensTaskId || rawEvt.pagelensTaskId || existing?.pagelensTaskId || rawEvt.task.hubTaskId || "",
        );
        if (pagelensTaskId) {
          const merged = normalizeTaskView({
            ...existing,
            ...rawEvt.task,
            hubId,
            pagelensTaskId,
            createdAt: existing?.createdAt ?? rawEvt.task.createdAt ?? now(),
            updatedAt: rawEvt.task.updatedAt ?? now(),
          });
          bucket.tasks[pagelensTaskId] = merged;
          eventPayload = { ...rawEvt, task: merged, pagelensTaskId, status: merged.status };
        }
      }
      recordEvent(marker, hubId, eventPayload);
    }
  }

  function register(adapter) {
    if (!adapter || typeof adapter !== "object" || typeof adapter.id !== "string" || !adapter.id.trim()) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Adapter must be an object with a non-empty string id");
    }
    const id = adapter.id.trim();
    const prevUnsub = adapterUnsubs.get(id);
    if (typeof prevUnsub === "function") {
      try {
        prevUnsub();
      } catch {
        /* ignore */
      }
      adapterUnsubs.delete(id);
    }
    adapterMap.set(id, adapter);
    if (typeof adapter.subscribe === "function") {
      const unsub = adapter.subscribe((evt) => handleAdapterEvent(id, evt));
      if (typeof unsub === "function") {
        adapterUnsubs.set(id, unsub);
      }
    }
    return adapter;
  }

  function get(hubId) {
    return adapterMap.get(String(hubId || "").trim()) || null;
  }

  function listAdapters() {
    return [...adapterMap.values()];
  }

  if (Array.isArray(adapters)) {
    for (const adapter of adapters) {
      register(adapter);
    }
  }

  async function ensureAdaptersLoaded() {
    if (hasExplicitAdapters) return;
    if (!adaptersLoadPromise) {
      adaptersLoadPromise = (async () => {
        try {
          const mod = await import("./adapters/index.mjs");
          if (typeof mod?.createDefaultAdapters === "function") {
            const created = mod.createDefaultAdapters({
              binResolver: resolver,
              payloadStore: store,
              env,
              config: lastAppliedConfig || baseConfig,
            });
            if (Array.isArray(created)) {
              for (const adapter of created) register(adapter);
              if (lastAppliedConfig) applyConfigToAdapters(lastAppliedConfig);
            }
          }
        } catch (err) {
          if (err?.code === "ERR_MODULE_NOT_FOUND" || err?.code === "MODULE_NOT_FOUND") {
            return;
          }
          adaptersLoadPromise = null;
          throw err;
        }
      })();
    }
    return adaptersLoadPromise;
  }

  function requireAdapter(hubId) {
    const id = String(hubId || "").trim();
    if (!id) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "hubId is required");
    }
    const adapter = adapterMap.get(id);
    if (!adapter) {
      throw new HubError(HUB_ERROR_CODES.HUB_NOT_FOUND, `Hub adapter not registered: ${id}`, {
        details: { hubId: id, registered: [...adapterMap.keys()] },
      });
    }
    return adapter;
  }

  async function listHubs({ profileMarker } = {}) {
    const { bucket } = loadBucket(profileMarker);
    lastAppliedConfig = bucket.config;
    await ensureAdaptersLoaded();
    applyConfigToAdapters(bucket.config);
    const activeDefault = bucket.config.defaultHub || baseConfig.defaultHub;

    const probed = await Promise.all(
      [...adapterMap.values()].map(async (adapter) => {
        let status;
        try {
          status = typeof adapter.probe === "function" ? await adapter.probe() : { available: true };
        } catch (err) {
          const serialized = serializeHubError(err, HUB_ERROR_CODES.HUB_UNAVAILABLE);
          status = { available: false, reason: serialized.message, ...(serialized.hint ? { startHint: serialized.hint } : {}) };
        }
        return {
          id: adapter.id,
          title: adapter.title || adapter.id,
          kind: adapter.kind || "hybrid",
          transport: adapter.transport || "cli",
          capabilities: status?.capabilities || adapter.capabilities || {},
          available: Boolean(status?.available),
          endpoint: status?.endpoint || null,
          ...(status?.version ? { version: status.version } : {}),
          ...(status?.reason ? { reason: status.reason } : {}),
          ...(status?.startHint ? { startHint: status.startHint } : {}),
          ...(status?.counts ? { counts: status.counts } : {}),
          isDefault: adapter.id === activeDefault,
        };
      }),
    );

    const orderIndex = (id) => {
      const idx = HUB_IDS.indexOf(id);
      return idx >= 0 ? idx : HUB_IDS.length;
    };
    probed.sort((a, b) => orderIndex(a.id) - orderIndex(b.id) || a.id.localeCompare(b.id));

    const defaultEntry = probed.find((h) => h.id === activeDefault) || null;
    const defaultAvailable = Boolean(defaultEntry?.available);
    const fallbackEntry = defaultAvailable ? null : probed.find((h) => h.available) || null;

    return {
      defaultHub: activeDefault,
      defaultAvailable,
      fallbackHub: fallbackEntry ? fallbackEntry.id : null,
      fallbackReason: defaultAvailable
        ? null
        : defaultEntry?.reason || defaultEntry?.startHint || `Default hub "${activeDefault}" is currently unavailable.`,
      hubs: probed,
    };
  }

  function attachTransport(rawMarker, sink, opts = {}) {
    const { marker, bucket } = loadBucket(rawMarker);
    let dirty = false;
    if (opts?.defaultHub && typeof opts.defaultHub === "string" && HUB_ID_RE.test(opts.defaultHub.trim())) {
      bucket.config.defaultHub = opts.defaultHub.trim();
      dirty = true;
    }
    if (opts?.config && typeof opts.config === "object") {
      bucket.config = normalizeConfig({ ...bucket.config, ...opts.config }, bucket.config.defaultHub);
      dirty = true;
    }
    if (dirty) {
      persistBucket(marker, bucket);
      applyConfigToAdapters(bucket.config);
    }

    if (typeof sink === "function") {
      let set = transports.get(marker);
      if (!set) {
        set = new Set();
        transports.set(marker, set);
      }
      set.add(sink);
    }
    return () => detachTransport(marker, sink);
  }

  /**
   * Detaches transport push sink(s) for profileMarker WITHOUT cancelling any
   * running external tasks or changing task statuses.
   */
  function detachTransport(rawMarker, sink) {
    const marker = resolveProfileMarker(rawMarker);
    const set = transports.get(marker);
    if (!set) return;
    if (typeof sink === "function") {
      set.delete(sink);
      if (set.size === 0) transports.delete(marker);
    } else {
      transports.delete(marker);
    }
  }

  async function reconcile({ profileMarker, cursors = {} } = {}) {
    const { marker, bucket } = loadBucket(profileMarker);
    lastAppliedConfig = bucket.config;
    await ensureAdaptersLoaded();
    applyConfigToAdapters(bucket.config);

    // Best-effort refresh of non-terminal tasks from available adapters.
    const activeTasks = Object.values(bucket.tasks).filter((t) => !TERMINAL_STATUSES.has(t.status) && !t.detached);
    await Promise.all(
      activeTasks.map(async (task) => {
        const adapter = adapterMap.get(task.hubId);
        if (!adapter || typeof adapter.status !== "function") return;
        try {
          const fresh = await adapter.status(task);
          if (!fresh || typeof fresh !== "object") return;
          const next = normalizeTaskView({
            ...task,
            ...fresh,
            hubId: task.hubId,
            pagelensTaskId: task.pagelensTaskId,
            createdAt: task.createdAt,
            updatedAt: fresh.updatedAt ?? now(),
          });
          if (taskSnapshotChanged(task, next)) {
            bucket.tasks[task.pagelensTaskId] = next;
            recordEvent(marker, task.hubId, {
              type: TERMINAL_STATUSES.has(next.status) ? `task.${next.status}` : "task.updated",
              pagelensTaskId: next.pagelensTaskId,
              hubTaskId: next.hubTaskId,
              status: next.status,
              task: next,
            });
          }
        } catch {
          /* keep authoritative last known state if adapter is offline */
        }
      }),
    );

    const hubSet = new Set([
      ...Object.keys(bucket.lastSeq),
      ...Object.keys(bucket.events),
      ...Object.keys(cursors && typeof cursors === "object" ? cursors : {}),
      ...adapterMap.keys(),
    ]);

    const events = [];
    const nextCursors = {};
    const gaps = {};

    for (const hubId of hubSet) {
      const lastSeq = bucket.lastSeq[hubId] || 0;
      const ring = Array.isArray(bucket.events[hubId]) ? bucket.events[hubId] : [];
      const prunedBefore = bucket.prunedBeforeSeq[hubId] || 0;
      const hasCursor = Boolean(cursors && typeof cursors === "object" && Object.prototype.hasOwnProperty.call(cursors, hubId));
      const rawCursor = hasCursor ? Number(cursors[hubId]) : 0;
      const cursor = Number.isFinite(rawCursor) && rawCursor >= 0 ? Math.floor(rawCursor) : 0;

      let hasGap = false;
      if (cursor > lastSeq) {
        hasGap = true;
      } else if (prunedBefore > 0 && cursor + 1 < prunedBefore) {
        hasGap = true;
      } else if (ring.length === 0 && cursor < lastSeq) {
        hasGap = true;
      }

      if (hasGap) {
        gaps[hubId] = true;
        const retained = cursor > lastSeq ? ring : ring.filter((e) => e.seq > cursor);
        events.push(...retained);
      } else {
        events.push(...ring.filter((e) => e.seq > cursor));
      }

      if (lastSeq > 0 || hasCursor || adapterMap.has(hubId)) {
        nextCursors[hubId] = lastSeq;
      }
    }

    events.sort((a, b) => (a.ts || 0) - (b.ts || 0) || a.seq - b.seq);
    const tasks = Object.values(bucket.tasks)
      .map((t) => normalizeTaskView(t))
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

    return { tasks, events, nextCursors, gaps };
  }

  async function call(method, args = {}, ctx = {}) {
    const rpcMethod = String(method || "").trim();
    if (!rpcMethod) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "RPC method is required");
    }
    const marker = resolveProfileMarker(ctx.profileMarker ?? args?.profileMarker);
    const { bucket: activeBucket } = loadBucket(marker);
    lastAppliedConfig = activeBucket.config;
    await ensureAdaptersLoaded();
    if (rpcMethod !== "config.set") applyConfigToAdapters(activeBucket.config);

    if (rpcMethod === "hubs.list") {
      return listHubs({ profileMarker: marker });
    }

    if (rpcMethod === "reconcile" || rpcMethod === "hub.reconcile") {
      return reconcile({ profileMarker: marker, cursors: args?.cursors || {} });
    }

    if (rpcMethod === "targets.discover") {
      const query = String(args?.query || "").trim().toLowerCase();
      const filterTargets = (list) => {
        const normalized = list.map((t) => normalizeTarget(t));
        if (!query) return normalized;
        return normalized.filter((t) =>
          [t.title, t.targetId, t.hubId, t.cwd, t.where].some((v) => String(v || "").toLowerCase().includes(query)),
        );
      };

      if (args?.hubId) {
        const adapter = requireAdapter(args.hubId);
        if (typeof adapter.discover !== "function") {
          throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support discover`);
        }
        const raw = await adapter.discover(args);
        const list = Array.isArray(raw) ? raw.map((t) => ({ hubId: adapter.id, ...t })) : [];
        return { targets: filterTargets(list) };
      }

      const targets = [];
      const errors = {};
      await Promise.all(
        [...adapterMap.values()].map(async (adapter) => {
          if (typeof adapter.discover !== "function") return;
          try {
            const raw = await adapter.discover(args);
            if (Array.isArray(raw)) {
              for (const t of raw) targets.push({ hubId: adapter.id, ...t });
            }
          } catch (err) {
            errors[adapter.id] = serializeHubError(err, HUB_ERROR_CODES.HUB_UNAVAILABLE);
          }
        }),
      );
      return { targets: filterTargets(targets), ...(Object.keys(errors).length ? { errors } : {}) };
    }

    if (rpcMethod === "task.dispatch") {
      const { bucket } = loadBucket(marker);
      const hubId = String(args?.hubId || bucket.config.defaultHub || baseConfig.defaultHub).trim();
      const adapter = requireAdapter(hubId);
      if (typeof adapter.dispatch !== "function") {
        throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support dispatch`);
      }

      const pagelensTaskId = String(args?.pagelensTaskId || args?.idempotencyKey || crypto.randomUUID()).trim();
      if (!pagelensTaskId) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Invalid pagelensTaskId");
      }

      // Idempotent return if this pagelensTaskId was already dispatched for this profile.
      if (bucket.tasks[pagelensTaskId]) {
        return normalizeTaskView(bucket.tasks[pagelensTaskId]);
      }

      const flightKey = `${marker}:${pagelensTaskId}`;
      if (inFlightDispatches.has(flightKey)) {
        return inFlightDispatches.get(flightKey);
      }

      const run = (async () => {
        const dispatchReq = {
          ...args,
          hubId,
          pagelensTaskId,
          idempotencyKey: pagelensTaskId,
          profileMarker: marker,
        };
        const rawView = await adapter.dispatch(dispatchReq);
        const ts = now();
        const view = normalizeTaskView({
          ...rawView,
          hubId,
          pagelensTaskId,
          createdAt: rawView?.createdAt ?? ts,
          updatedAt: rawView?.updatedAt ?? ts,
        });
        bucket.tasks[pagelensTaskId] = view;
        recordEvent(marker, hubId, {
          type: "task.created",
          pagelensTaskId,
          hubTaskId: view.hubTaskId,
          status: view.status,
          task: view,
        });
        return view;
      })().finally(() => {
        inFlightDispatches.delete(flightKey);
      });

      inFlightDispatches.set(flightKey, run);
      return run;
    }

    if (rpcMethod === "task.status") {
      const { bucket } = loadBucket(marker);
      const stored = findTaskInBucket(bucket, args);
      const hubId = String(args?.hubId || stored?.hubId || "").trim();
      if (!stored && !hubId) {
        throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, "Task not found");
      }
      if (args?.refresh === false && stored) {
        return normalizeTaskView(stored);
      }
      const adapter = requireAdapter(hubId);
      if (typeof adapter.status !== "function") {
        if (stored) return normalizeTaskView(stored);
        throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support status`);
      }
      const ref = stored || {
        hubId,
        pagelensTaskId: String(args?.pagelensTaskId || args?.taskId || ""),
        hubTaskId: String(args?.hubTaskId || args?.taskId || ""),
        targetId: String(args?.targetId || ""),
      };
      const raw = await adapter.status(ref);
      const id = String(stored?.pagelensTaskId || raw?.pagelensTaskId || args?.pagelensTaskId || args?.taskId || raw?.hubTaskId || "");
      const next = normalizeTaskView({
        ...stored,
        ...raw,
        hubId,
        pagelensTaskId: id,
        createdAt: stored?.createdAt ?? raw?.createdAt ?? now(),
        updatedAt: raw?.updatedAt ?? now(),
      });
      if (id) {
        const changed = taskSnapshotChanged(stored, next);
        bucket.tasks[id] = next;
        if (changed) {
          recordEvent(marker, hubId, {
            type: TERMINAL_STATUSES.has(next.status) ? `task.${next.status}` : "task.updated",
            pagelensTaskId: id,
            hubTaskId: next.hubTaskId,
            status: next.status,
            task: next,
          });
        } else {
          persistBucket(marker, bucket);
        }
      }
      return next;
    }

    if (rpcMethod === "task.send") {
      if (typeof args?.text !== "string" || !args.text.length) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "task.send requires non-empty string text");
      }
      const { bucket } = loadBucket(marker);
      const stored = findTaskInBucket(bucket, args);
      const hubId = String(args?.hubId || stored?.hubId || "").trim();
      if (!stored && !hubId) {
        throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, "Task not found");
      }
      const adapter = requireAdapter(hubId);
      if (typeof adapter.send !== "function") {
        throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support send`);
      }
      const ref = stored || {
        hubId,
        pagelensTaskId: String(args?.pagelensTaskId || args?.taskId || ""),
        hubTaskId: String(args?.hubTaskId || args?.taskId || ""),
        targetId: String(args?.targetId || ""),
      };
      const raw = await adapter.send(ref, { text: args.text, inputId: args.inputId });
      const id = String(stored?.pagelensTaskId || raw?.pagelensTaskId || args?.pagelensTaskId || args?.taskId || raw?.hubTaskId || "");
      const next = normalizeTaskView({
        ...stored,
        ...raw,
        hubId,
        pagelensTaskId: id,
        createdAt: stored?.createdAt ?? raw?.createdAt ?? now(),
        updatedAt: raw?.updatedAt ?? now(),
      });
      if (id) {
        bucket.tasks[id] = next;
        recordEvent(marker, hubId, {
          type: "task.updated",
          pagelensTaskId: id,
          hubTaskId: next.hubTaskId,
          status: next.status,
          task: next,
        });
      }
      return next;
    }

    if (rpcMethod === "task.answer_dialog") {
      if (args?.userConfirmed !== true) {
        throw new HubError(
          HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          "task.answer_dialog requires explicit userConfirmed: true",
        );
      }
      const { bucket } = loadBucket(marker);
      const stored = findTaskInBucket(bucket, args);
      const hubId = String(args?.hubId || stored?.hubId || "").trim();
      if (!stored && !hubId) {
        throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, "Task not found");
      }
      const adapter = requireAdapter(hubId);
      if (typeof adapter.answerDialog !== "function") {
        throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support answerDialog`);
      }
      const ref = stored || {
        hubId,
        pagelensTaskId: String(args?.pagelensTaskId || args?.taskId || ""),
        hubTaskId: String(args?.hubTaskId || args?.taskId || ""),
        targetId: String(args?.targetId || ""),
      };
      const result = await adapter.answerDialog(ref, { keys: args.keys, userConfirmed: true });
      recordEvent(marker, hubId, {
        type: "task.dialog_answered",
        pagelensTaskId: ref.pagelensTaskId,
        hubTaskId: ref.hubTaskId,
      });
      return result;
    }

    if (rpcMethod === "task.cancel") {
      const { bucket } = loadBucket(marker);
      const stored = findTaskInBucket(bucket, args);
      const hubId = String(args?.hubId || stored?.hubId || "").trim();
      if (!stored && !hubId) {
        throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, "Task not found");
      }

      // Detach-only mode: never stops the remote task (used for unmanaged targets).
      if (args?.stopRemote === false) {
        if (!stored) {
          return normalizeTaskView({
            hubId,
            pagelensTaskId: String(args?.pagelensTaskId || args?.taskId || ""),
            hubTaskId: String(args?.hubTaskId || args?.taskId || ""),
            status: "unknown",
            detached: true,
            updatedAt: now(),
          });
        }
        const detachedView = normalizeTaskView({ ...stored, detached: true, updatedAt: now() });
        bucket.tasks[stored.pagelensTaskId] = detachedView;
        recordEvent(marker, hubId, {
          type: "task.detached",
          pagelensTaskId: stored.pagelensTaskId,
          hubTaskId: stored.hubTaskId,
          status: detachedView.status,
          task: detachedView,
        });
        return detachedView;
      }

      const adapter = requireAdapter(hubId);
      if (typeof adapter.cancel !== "function") {
        throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support cancel`);
      }
      const ref = stored || {
        hubId,
        pagelensTaskId: String(args?.pagelensTaskId || args?.taskId || ""),
        hubTaskId: String(args?.hubTaskId || args?.taskId || ""),
        targetId: String(args?.targetId || ""),
      };
      const raw = await adapter.cancel(ref, { stopRemote: true, reason: args?.reason });
      const id = String(stored?.pagelensTaskId || raw?.pagelensTaskId || args?.pagelensTaskId || args?.taskId || raw?.hubTaskId || "");
      const next = normalizeTaskView({
        ...stored,
        ...raw,
        hubId,
        pagelensTaskId: id,
        status: raw?.status || "cancelled",
        createdAt: stored?.createdAt ?? raw?.createdAt ?? now(),
        updatedAt: raw?.updatedAt ?? now(),
      });
      if (id) {
        bucket.tasks[id] = next;
        recordEvent(marker, hubId, {
          type: "task.cancelled",
          pagelensTaskId: id,
          hubTaskId: next.hubTaskId,
          status: next.status,
          task: next,
        });
      }
      return next;
    }

    if (rpcMethod === "target.focus") {
      const { bucket } = loadBucket(marker);
      const stored = findTaskInBucket(bucket, args);
      const hubId = String(args?.hubId || stored?.hubId || "").trim();
      const adapter = requireAdapter(hubId);
      if (typeof adapter.focus !== "function") {
        throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support focus`);
      }
      const target = stored || {
        hubId,
        targetId: args?.targetId,
        hubTaskId: args?.hubTaskId || args?.taskId,
        pagelensTaskId: args?.pagelensTaskId,
      };
      return adapter.focus(target);
    }

    if (rpcMethod === "reference.find") {
      if (typeof args?.url !== "string" || !args.url.trim()) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "reference.find requires url");
      }
      if (args?.hubId) {
        const adapter = requireAdapter(args.hubId);
        if (typeof adapter.findReference !== "function") {
          throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support findReference`);
        }
        return adapter.findReference(args);
      }
      const matches = [];
      const byHub = {};
      let truncated = false;
      await Promise.all(
        [...adapterMap.values()].map(async (adapter) => {
          if (typeof adapter.findReference !== "function") return;
          try {
            const res = await adapter.findReference(args);
            if (!res || typeof res !== "object") return;
            byHub[adapter.id] = res;
            if (res.truncated) truncated = true;
            if (Array.isArray(res.matches)) {
              for (const m of res.matches) matches.push({ hubId: adapter.id, ...m });
            }
          } catch {
            /* ignore unavailable hub during broad reference lookup */
          }
        }),
      );
      return { matches, byHub, truncated };
    }

    if (rpcMethod === "templates.ensure") {
      const hubId = String(args?.hubId || "herdr").trim();
      const adapter = requireAdapter(hubId);
      if (typeof adapter.ensureTemplates !== "function") {
        throw new HubError(HUB_ERROR_CODES.CAPABILITY_UNSUPPORTED, `Hub ${adapter.id} does not support templates.ensure`);
      }
      return adapter.ensureTemplates(args);
    }

    if (rpcMethod === "payload.write_chunk") {
      return store.writeChunk(args);
    }

    if (rpcMethod === "payload.commit") {
      return store.commitUpload(args);
    }

    if (rpcMethod === "payload.read") {
      const ref = args?.ref || { path: args?.path, sha256: args?.sha256, mime: args?.mime };
      const res = store.get(ref);
      const offset = Number.isInteger(args?.offset) && args.offset >= 0 ? args.offset : 0;
      const maxBytes = Number.isInteger(args?.maxBytes) && args.maxBytes > 0 ? args.maxBytes : null;
      const slice = maxBytes !== null ? res.data.subarray(offset, offset + maxBytes) : offset > 0 ? res.data.subarray(offset) : res.data;
      const hasMore = offset + slice.length < res.data.length;
      if (args?.encoding === "base64" || res.text === undefined) {
        return {
          sha256: res.sha256,
          bytes: res.bytes,
          offset,
          chunkBytes: slice.length,
          hasMore,
          ...(res.mime ? { mime: res.mime } : {}),
          base64: slice.toString("base64"),
        };
      }
      return {
        sha256: res.sha256,
        bytes: res.bytes,
        offset,
        chunkBytes: slice.length,
        hasMore,
        ...(res.mime ? { mime: res.mime } : {}),
        text: slice.toString("utf8"),
      };
    }

    if (rpcMethod === "config.get") {
      const { bucket } = loadBucket(marker);
      return { ...bucket.config };
    }

    if (rpcMethod === "config.set") {
      const { bucket } = loadBucket(marker);
      if (args?.defaultHub !== undefined) {
        if (typeof args.defaultHub !== "string" || !HUB_ID_RE.test(args.defaultHub.trim())) {
          throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Invalid defaultHub: ${args.defaultHub}`);
        }
      }
      bucket.config = normalizeConfig({ ...bucket.config, ...args }, bucket.config.defaultHub);
      persistBucket(marker, bucket);
      applyConfigToAdapters(bucket.config);
      return { ...bucket.config };
    }

    throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Unknown hub method: ${rpcMethod}`);
  }

  function getTasks(rawMarker) {
    const { bucket } = loadBucket(rawMarker);
    return Object.values(bucket.tasks).map((t) => normalizeTaskView(t));
  }

  /**
   * Releases local transport subscriptions without cancelling any running external tasks.
   */
  function close() {
    transports.clear();
    for (const unsub of adapterUnsubs.values()) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    adapterUnsubs.clear();
    for (const adapter of adapterMap.values()) {
      if (typeof adapter.close === "function") {
        try {
          adapter.close();
        } catch {
          /* ignore */
        }
      }
    }
  }

  return {
    register,
    get,
    listAdapters,
    listHubs,
    attachTransport,
    detachTransport,
    reconcile,
    call,
    recordEvent,
    getTasks,
    payloadStore: store,
    binResolver: resolver,
    close,
  };
}
