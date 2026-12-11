import {
  getExtensionPanelOrigin,
  inspectPanelSenderWindow,
  isExtensionPanelSender,
  WHOAMI_WINDOW_MSG,
} from "./panel-sender.js";

export const PANEL_BRIDGE_PORT = "pl.panel.bridge";

const CHALLENGE = "pl.bridge.challenge";
const PROOF = "pl.bridge.proof";
const READY = "pl.bridge.ready";
const RPC = "pl.bridge.rpc";
const REPLY = "pl.bridge.reply";
const DISCONNECTED = "PANEL_BRIDGE_DISCONNECTED";

function isWindowId(id) {
  return Number.isInteger(id) && id >= 0;
}

function disconnectPort(port) {
  try {
    port.disconnect();
  } catch {
    // The other endpoint may have disconnected first.
  }
}

export function createPanelBridgeServer({ chromeApi = globalThis.chrome, challengeTimeoutMs = 3000 } = {}) {
  const connections = new Set();
  const handlers = new Set();
  const onConnectEvent = chromeApi?.runtime?.onConnect;
  const onRemovedEvent = chromeApi?.windows?.onRemoved;
  onConnectEvent?.addListener(onConnect);
  onRemovedEvent?.addListener(onWindowRemoved);

  return {
    registerHandler(prefixOrPredicate, handler) {
      const matches = typeof prefixOrPredicate === "string"
        ? (payload) => payload.type.startsWith(prefixOrPredicate)
        : prefixOrPredicate;
      const entry = { matches, handler };
      handlers.add(entry);
      return () => handlers.delete(entry);
    },
    dispose() {
      onConnectEvent?.removeListener?.(onConnect);
      onRemovedEvent?.removeListener?.(onWindowRemoved);
      for (const connection of connections) connection.close();
      handlers.clear();
    },
    getBindingCount() {
      return [...connections].filter((connection) => connection.binding).length;
    },
  };

  function onWindowRemoved(windowId) {
    for (const connection of connections) {
      if (connection.windowId === windowId) connection.close();
    }
  }

  function onConnect(port) {
    if (port.name !== PANEL_BRIDGE_PORT) return;
    const sender = port.sender;
    if (!isExtensionPanelSender(sender, chromeApi)
        || sender.tab
        || (sender.frameId != null && sender.frameId !== 0)
        || (sender.origin != null && sender.origin !== getExtensionPanelOrigin(chromeApi))) {
      disconnectPort(port);
      return;
    }

    const connection = { binding: null, windowId: null, closed: false, close };
    let challenge = null;
    let expiresAt = 0;
    let timer;
    connections.add(connection);
    port.onDisconnect.addListener(cleanup);
    port.onMessage.addListener(onMessage);
    inspect().catch(close);

    function cleanup() {
      connection.closed = true;
      if (!connections.delete(connection)) return false;
      clearTimeout(timer);
      port.onDisconnect.removeListener?.(cleanup);
      port.onMessage.removeListener?.(onMessage);
      connection.binding = null;
      challenge = null;
      return true;
    }

    function close() {
      if (cleanup()) disconnectPort(port);
    }

    function post(message) {
      try {
        port.postMessage(message);
      } catch {
        close();
      }
    }

    function bind(windowId, via, incognito = null) {
      clearTimeout(timer);
      connection.windowId = windowId;
      connection.binding = {
        windowId,
        documentId: sender.documentId || null,
        via,
        incognito: typeof incognito === "boolean" ? incognito : null,
      };
      post({ type: READY });
    }

    async function inspect() {
      const inspection = await inspectPanelSenderWindow(sender, chromeApi);
      if (!connections.has(connection)) return;
      if (isWindowId(inspection.windowId)) {
        bind(inspection.windowId, "direct");
        return;
      }
      if (!inspection.compatibleForPort) {
        close();
        return;
      }
      challenge = crypto.randomUUID();
      expiresAt = performance.now() + challengeTimeoutMs;
      timer = setTimeout(close, challengeTimeoutMs);
      post({ type: CHALLENGE, challenge });
    }

    function sameIncognitoMode(rowIncognito, mode) {
      return rowIncognito === null || typeof mode !== "boolean" || rowIncognito === mode;
    }

    async function verifyProof({ challenge: proofChallenge, windowId }) {
      if (!challenge || proofChallenge !== challenge || performance.now() >= expiresAt
          || !isWindowId(windowId)) {
        close();
        return;
      }
      // Consume the challenge before consulting Chrome so a concurrent proof cannot reuse it.
      challenge = null;
      // onRemoved must see the claimed id while Chrome is still answering.
      connection.windowId = windowId;
      try {
        // Chrome 158 global default Side Panels omit sender.documentId and return
        // windowId -1 from getContexts. pl.panel.bridge therefore accepts a Port proof
        // only for our own packaged top-level MV3 sidepanel/index.html, checked against
        // windows.get, a fresh getContexts, incognito, window.type, and mode cardinality.
        const inspection = await inspectPanelSenderWindow(sender, chromeApi);
        if (!connections.has(connection)) return;
        if (!inspection.compatibleForPort && !isWindowId(inspection.windowId)) {
          close();
          return;
        }
        const window = await chromeApi.windows.get(windowId);
        if (!connections.has(connection)) return;
        if (performance.now() >= expiresAt || window?.id !== windowId
            || (typeof window.type === "string" && window.type !== "normal")) {
          close();
          return;
        }
        const rows = Array.isArray(inspection.matchingContexts) ? inspection.matchingContexts : [];
        const compatible = rows.filter((row) =>
          (row.windowId === -1 || row.windowId === windowId)
          && sameIncognitoMode(row.incognito, window.incognito));
        const concreteIds = rows.filter((row) => Number.isInteger(row.windowId) && row.windowId > 0);
        const claimedIsConcrete = concreteIds.some((row) => row.windowId === windowId);
        if (!compatible.length || (rows.length > 0 && concreteIds.length === rows.length && !claimedIsConcrete)) {
          close();
          return;
        }
        const claimedDoc = sender.documentId || null;
        for (const other of connections) {
          if (other === connection || other.closed || !other.binding) continue;
          if (other.binding.windowId !== windowId) continue;
          const otherDoc = other.binding.documentId || null;
          if (claimedDoc && otherDoc && otherDoc !== claimedDoc) {
            close();
            return;
          }
        }
        const modeCount = rows.filter((row) => sameIncognitoMode(row.incognito, window.incognito)).length;
        let live = 0;
        for (const other of connections) {
          if (other === connection || other.closed || !other.binding || other.binding.via !== "port_proof") continue;
          if (typeof window.incognito === "boolean"
              && typeof other.binding.incognito === "boolean"
              && other.binding.incognito !== window.incognito) continue;
          live += 1;
        }
        // A port already removed by disconnect or dispose is not in `connections`.
        if (live + 1 > modeCount) {
          close();
          return;
        }
        bind(windowId, "port_proof", window.incognito);
      } catch {
        close();
      }
    }

    function onMessage(message) {
      if (!connections.has(connection)) return;
      if (message?.type === PROOF) void verifyProof(message);
      if (message?.type === RPC && (typeof message.id === "string" || Number.isInteger(message.id))) {
        void dispatch(message);
      }
    }

    async function dispatch({ id, payload }) {
      const reply = (response) => post({ type: REPLY, id, response });
      const { binding } = connection;
      if (!binding) {
        reply({ ok: false, error: "PANEL_BRIDGE_UNBOUND" });
        return;
      }
      if (payload?.type === WHOAMI_WINDOW_MSG) {
        reply({ ok: true, windowId: binding.windowId, via: binding.via });
        return;
      }
      let response;
      try {
        const entry = typeof payload?.type === "string"
          && [...handlers].find(({ matches }) => matches(payload));
        response = entry ? await entry.handler(payload, {
          sender,
          boundWindowId: binding.windowId,
          via: binding.via,
          documentId: binding.documentId,
          isPortBound: true,
        }) : { ok: false, error: "PANEL_BRIDGE_UNKNOWN_METHOD" };
      } catch (error) {
        response = { ok: false, error: error?.message || String(error) };
      }
      if (connection.binding === binding) reply(response);
    }
  }
}

export function installPanelBridgeServer(options) {
  return createPanelBridgeServer(options);
}

const clients = new Map();

function bridgeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function getClient(chromeApi, getCurrentWindow) {
  const existing = clients.get(chromeApi);
  if (existing) return existing;

  const port = chromeApi.runtime.connect({ name: PANEL_BRIDGE_PORT });
  const pending = new Map();
  const client = { send, close };
  let ready = false;
  let proving = false;
  let closed = false;
  let nextId = 0;
  clients.set(chromeApi, client);
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(onDisconnect);
  return client;

  function onDisconnect() {
    const message = chromeApi.runtime.lastError?.message || "Side panel bridge disconnected.";
    close(bridgeError(DISCONNECTED, message), false);
  }

  function close(error = bridgeError(DISCONNECTED, "Side panel bridge disconnected."), disconnect = true) {
    if (closed) return;
    closed = true;
    if (clients.get(chromeApi) === client) clients.delete(chromeApi);
    port.onMessage.removeListener?.(onMessage);
    port.onDisconnect.removeListener?.(onDisconnect);
    for (const request of pending.values()) request.reject(error);
    if (disconnect) disconnectPort(port);
  }

  function post(message) {
    try {
      port.postMessage(message);
    } catch (error) {
      // Chrome can report this before dispatching onDisconnect.
      if (error?.message !== "Attempting to use a disconnected port object") throw error;
      close(bridgeError(DISCONNECTED, error.message));
    }
  }

  async function prove(challenge) {
    try {
      const window = await (getCurrentWindow || (() => chromeApi.windows.getCurrent()))();
      if (closed) return;
      if (!isWindowId(window?.id)) throw new Error("Side panel window is unavailable.");
      post({ type: PROOF, challenge, windowId: window.id });
    } catch (error) {
      close(error);
    }
  }

  function onMessage(message) {
    if (closed) return;
    switch (message?.type) {
      case CHALLENGE:
        if (!ready && !proving && typeof message.challenge === "string") {
          proving = true;
          void prove(message.challenge);
        }
        break;
      case READY:
        if (ready) break;
        ready = true;
        for (const request of pending.values()) request.post();
        break;
      case REPLY:
        pending.get(message.id)?.resolve(message.response);
        break;
    }
  }

  function send(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const deadline = performance.now() + timeoutMs;
      const timer = setTimeout(expire, timeoutMs);
      const request = {
        post() {
          if (performance.now() >= deadline) return expire();
          try {
            post({ type: RPC, id, payload });
          } catch (error) {
            request.reject(error);
          }
        },
        resolve(value) {
          if (performance.now() >= deadline) return expire();
          finish(resolve, value);
        },
        reject(error) {
          finish(reject, error);
        },
      };
      pending.set(id, request);
      if (ready) request.post();

      function expire() {
        finish(reject, bridgeError("PANEL_BRIDGE_TIMEOUT", "Side panel bridge RPC timed out."));
      }

      function finish(settle, value) {
        clearTimeout(timer);
        pending.delete(id);
        settle(value);
      }
    });
  }
}

export async function sendPanelBridgeRpc(payload, {
  chromeApi = globalThis.chrome,
  timeoutMs = 15000,
  retryOnDisconnect = false,
  getCurrentWindow,
} = {}) {
  if (typeof chromeApi.runtime?.connect !== "function"
      || (typeof chromeApi.tabs?.getCurrent === "function" && await chromeApi.tabs.getCurrent())) {
    return chromeApi.runtime.sendMessage(payload);
  }
  try {
    return await getClient(chromeApi, getCurrentWindow).send(payload, timeoutMs);
  } catch (error) {
    if (!retryOnDisconnect || error?.code !== DISCONNECTED) throw error;
    return getClient(chromeApi, getCurrentWindow).send(payload, timeoutMs);
  }
}

export function resetPanelBridgeClient() {
  const error = bridgeError("PANEL_BRIDGE_RESET", "Side panel bridge reset.");
  for (const client of clients.values()) client.close(error);
}
