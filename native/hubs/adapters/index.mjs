/**
 * Unified External Agent Hub Adapter Factory & Exports.
 *
 * Returns adapters in canonical order: [opc-os, agent-home, herdr, orca].
 * Designed for zero-friction dependency injection in both unit tests and `registry.mjs`.
 */

import {
  AGENT_HOME_CONTEXT_MAX_BYTES,
  AGENT_HOME_GOAL_MAX_BYTES,
  AGENT_HOME_ID,
  DEFAULT_AGENT_HOME_ENDPOINT,
  DEFAULT_AGENT_HOME_WEB_URL,
  assertLoopbackEndpoint,
  createAgentHomeAdapter,
  mapAgentHomeStatus,
} from "./agent-home.mjs";
import {
  HERDR_ID,
  HERDR_INLINE_CONTEXT_BUDGET,
  HERDR_OWNER_LABEL_KEY,
  HERDR_OWNER_LABEL_VAL,
  HERDR_RESULT_LABEL_KEY,
  buildPagelensTemplateFiles,
  createHerdrAdapter,
  detectYoloFlags,
  ensurePagelensTemplates,
  mapHerdrStatus,
} from "./herdr.mjs";
import {
  OPC_INLINE_CONTEXT_BUDGET,
  OPC_OS_ID,
  createOpcZoomAdapter,
  mapOpcStatus,
} from "./opc-zoom.mjs";
import {
  COMPUTER_ALLOWED_ACTIONS,
  EMULATOR_ALLOWED_ACTIONS,
  ORCA_DEFAULT_ENVIRONMENT,
  ORCA_ID,
  ORCA_INLINE_CONTEXT_BUDGET,
  classifyReferenceMatches,
  createOrcaAdapter,
  mapOrcaState,
  unwrapOrcaEnvelope,
} from "./orca.mjs";

export {
  AGENT_HOME_CONTEXT_MAX_BYTES,
  AGENT_HOME_GOAL_MAX_BYTES,
  AGENT_HOME_ID,
  COMPUTER_ALLOWED_ACTIONS,
  DEFAULT_AGENT_HOME_ENDPOINT,
  DEFAULT_AGENT_HOME_WEB_URL,
  EMULATOR_ALLOWED_ACTIONS,
  HERDR_ID,
  HERDR_INLINE_CONTEXT_BUDGET,
  HERDR_OWNER_LABEL_KEY,
  HERDR_OWNER_LABEL_VAL,
  HERDR_RESULT_LABEL_KEY,
  OPC_INLINE_CONTEXT_BUDGET,
  OPC_OS_ID,
  ORCA_DEFAULT_ENVIRONMENT,
  ORCA_ID,
  ORCA_INLINE_CONTEXT_BUDGET,
  assertLoopbackEndpoint,
  buildPagelensTemplateFiles,
  classifyReferenceMatches,
  createAgentHomeAdapter,
  createHerdrAdapter,
  createOpcZoomAdapter,
  createOrcaAdapter,
  detectYoloFlags,
  ensurePagelensTemplates,
  mapAgentHomeStatus,
  mapHerdrStatus,
  mapOpcStatus,
  mapOrcaState,
  unwrapOrcaEnvelope,
};

/**
 * Instantiates the 4 built-in external agent hub adapters in canonical order:
 * `[opcOs, agentHome, herdr, orca]`.
 */
export function createDefaultAdapters({
  binResolver = null,
  payloadStore = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  spawnImpl = undefined,
  execFileImpl = undefined,
  config = {},
} = {}) {
  const endpoints = config?.hubEndpoints && typeof config.hubEndpoints === "object"
    ? config.hubEndpoints
    : {};

  const opcConfig = {
    ...(config?.opcOs || config?.["opc-os"] || {}),
    ...(endpoints["opc-os"] ? { endpoint: endpoints["opc-os"] } : {}),
  };

  const agentHomeConfig = {
    ...(config?.agentHome || config?.["agent-home"] || {}),
    ...(endpoints["agent-home"] ? { endpoint: endpoints["agent-home"] } : {}),
  };

  const herdrConfig = {
    ...(config?.herdr || {}),
  };

  const orcaConfig = {
    ...(config?.orca || {}),
  };

  const sharedCliOpts = {
    binResolver,
    payloadStore,
    env,
    ...(execFileImpl ? { execFileImpl } : {}),
  };

  const opcOs = createOpcZoomAdapter({
    ...sharedCliOpts,
    fetchImpl,
    config: opcConfig,
  });

  const agentHome = createAgentHomeAdapter({
    payloadStore,
    env,
    fetchImpl,
    config: agentHomeConfig,
  });

  const herdr = createHerdrAdapter({
    ...sharedCliOpts,
    ...(spawnImpl ? { spawnImpl } : {}),
    config: herdrConfig,
  });

  const orca = createOrcaAdapter({
    ...sharedCliOpts,
    config: orcaConfig,
  });

  return [opcOs, agentHome, herdr, orca];
}
