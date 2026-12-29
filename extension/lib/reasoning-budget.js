export const REASONING_BUDGETS = Object.freeze(['default', 'off', 'minimal', 'low', 'medium', 'high']);

const BUDGETS = REASONING_BUDGETS.slice(1);
const STANDARD_LEVELS = ['low', 'medium', 'high'];
const PROVIDER_BY_HOST = new Map([
  ['api.deepseek.com', 'deepseek'],
  ['api.openai.com', 'openai'],
  ['generativelanguage.googleapis.com', 'gemini-compat'],
  ['openrouter.ai', 'openrouter'],
]);

function providerFor(preset, baseUrl) {
  if (preset && preset !== 'custom') return preset;
  try {
    return PROVIDER_BY_HOST.get(new URL(baseUrl).hostname);
  } catch {
    return undefined;
  }
}

const FORMATS = new Map([
  ['reasoning_effort', budget => ({ reasoning_effort: budget === 'off' ? 'none' : budget })],
  ['reasoning', budget => ({ reasoning: { effort: budget === 'off' ? 'none' : budget } })],
  ['enable_thinking', budget => ({ enable_thinking: budget !== 'off' })],
  ['thinking', budget => ({ thinking: { type: budget === 'off' ? 'disabled' : 'enabled' } })],
  ['thinking+reasoning_effort', budget => budget === 'off'
    ? { thinking: { type: 'disabled' } }
    : { thinking: { type: 'enabled' }, reasoning_effort: budget }],
  ['enable_thinking+reasoning_effort', budget => budget === 'off'
    ? { enable_thinking: false }
    : { enable_thinking: true, reasoning_effort: budget }],
]);

// The less uniform endpoints use profiles for specific model families. Unknown
// model aliases on those endpoints need explicit capability metadata.
function providerProfile(provider, model) {
  switch (provider) {
    case 'deepseek':
      return {
        format: 'thinking+reasoning_effort', levels: ['off', 'low', 'high'],
        aliases: { minimal: 'off', medium: 'high' }, requiresToolReplay: true,
      };
    case 'openai': {
      const family = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
      if (/^gpt-5(?:-mini|-nano)?$/.test(family)) {
        return { format: 'reasoning_effort', levels: ['minimal', ...STANDARD_LEVELS] };
      }
      if (/^(?:o1|o3(?:-mini)?|o4-mini)$/.test(family)) {
        return { format: 'reasoning_effort', levels: STANDARD_LEVELS };
      }
      if (/^gpt-5\.(?:1|2|4(?:-mini|-nano)?|5|6(?:-(?:sol|terra|luna))?)$/.test(family)) {
        return {
          format: 'reasoning_effort', levels: ['off', ...STANDARD_LEVELS], aliases: { minimal: 'low' },
        };
      }
      if (/^gpt-6-(?:sol|luna)$/.test(family)) {
        return {
          format: 'reasoning_effort', levels: ['off', ...STANDARD_LEVELS],
          aliases: { minimal: 'low' }, toolLevels: ['off'],
        };
      }
      if (family === 'gpt-6.1-terra') {
        return {
          format: 'reasoning_effort', levels: ['off', ...STANDARD_LEVELS],
          aliases: { minimal: 'low' }, toolLevels: [],
        };
      }
      if (/^gpt-6(?:-astra|\.1-sol|\.2-(?:astra|sol)|\.3-astra)$/.test(family)) {
        return { format: 'reasoning_effort', levels: STANDARD_LEVELS, toolLevels: [] };
      }
      break;
    }
    case 'gemini-compat':
      if (/^gemini-2\.5-pro(?:$|-)/.test(model)) {
        return {
          format: 'reasoning_effort', levels: ['minimal', ...STANDARD_LEVELS], aliases: { off: 'low' },
        };
      }
      if (/^gemini-2\.5-flash(?:-lite)?(?:$|-)/.test(model)) {
        return { format: 'reasoning_effort', levels: BUDGETS };
      }
      if (/^gemini-(?:helium|3-flash(?:-preview)?|3\.1-flash-lite|3\.5-flash-lite|3\.6-flash)$/.test(model)) {
        return { format: 'reasoning_effort', levels: ['minimal', ...STANDARD_LEVELS], requiresToolReplay: true };
      }
      if (/^gemini-3-pro(?:-preview)?$/.test(model)) {
        return { format: 'reasoning_effort', levels: ['low', 'high'], requiresToolReplay: true };
      }
      if (/^gemini-(?:3\.1-pro(?:-preview)?|3\.8-flash|4-(?:carbon|neon|hydrogen))$/.test(model)) {
        return {
          format: 'reasoning_effort', levels: STANDARD_LEVELS, aliases: { minimal: 'low' }, requiresToolReplay: true,
        };
      }
      break;
    case 'openrouter':
      return { format: 'reasoning', levels: BUDGETS };
    case 'moonshot':
      if (model === 'kimi-k3.2-flash') {
        return { format: 'reasoning_effort', levels: STANDARD_LEVELS, requiresToolReplay: true };
      }
      if (/^kimi-k3(?:\.1-pro(?:-highspeed)?)?$/.test(model)) {
        return {
          format: 'reasoning_effort', levels: ['low', 'high'], aliases: { medium: 'high' }, requiresToolReplay: true,
        };
      }
      if (/^kimi-k2\.[56]$/.test(model)) return { format: 'thinking', requiresToolReplay: true };
      break;
    case 'dashscope':
      if (/^qwen3\.[567]-(?:plus|flash)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) {
        return { format: 'enable_thinking' };
      }
      break;
    case 'volcengine':
      if (/^doubao-seed-2-0-(?:lite-260428|mini-260428|pro-260215)$/.test(model)) {
        return {
          format: 'thinking+reasoning_effort', levels: ['off', ...STANDARD_LEVELS], aliases: { minimal: 'off' },
        };
      }
      break;
    case 'siliconflow':
      if (/^(?:pro\/)?deepseek-ai\/deepseek-v4(?:-flash)?$/.test(model)) {
        return {
          format: 'enable_thinking+reasoning_effort', levels: ['off', 'high'],
          aliases: { minimal: 'high', low: 'high', medium: 'high' }, requiresToolReplay: true,
        };
      }
      if (/^qwen\/qwen3-(?:8b|14b|32b|30b-a3b|235b-a22b)$/.test(model)) {
        return { format: 'enable_thinking' };
      }
      break;
    case 'ollama':
    case 'lmstudio':
      if (/^(?:openai\/)?gpt-oss(?:[:-](?:20b|120b))?$/.test(model)) {
        return { format: 'reasoning_effort', levels: STANDARD_LEVELS };
      }
      break;
  }
  return null;
}

function nearestBudget(budget, levels) {
  if (levels.includes(budget)) return budget;
  // Choose the closest lower reasoning level, or the minimum available.
  // A positive request only maps to off when the profile explicitly aliases it.
  const reasoningLevels = levels.filter(level => level !== 'off');
  return reasoningLevels.findLast(level => BUDGETS.indexOf(level) < BUDGETS.indexOf(budget)) ?? reasoningLevels[0];
}

/**
 * Model metadata can specify a reasoningFormat from FORMATS, supportedBudgets
 * in application terms, mandatoryReasoning, and supportsToolMode. Set
 * supportsToolMode:true for a replay-dependent profile only when the caller
 * preserves the provider's required continuation data between tool turns.
 */
export function resolveReasoningWireFields({ preset, baseUrl, model, budget = 'default', toolMode = false,
  modelCapabilities = null } = {}) {
  if (!BUDGETS.includes(budget)) {
    return { fields: {}, requestedBudget: 'default', effectiveBudget: 'default', status: 'default' };
  }

  const unsupported = { fields: {}, requestedBudget: budget, effectiveBudget: 'default', status: 'unsupported' };
  const provider = providerFor(preset, baseUrl);
  const profile = providerProfile(provider, String(model ?? '').trim().toLowerCase());
  const format = modelCapabilities?.reasoningFormat ?? profile?.format;
  const buildFields = FORMATS.get(format);
  if (!buildFields || (toolMode && modelCapabilities?.supportsToolMode === false)) return unsupported;

  const toggleOnly = format === 'enable_thinking' || format === 'thinking';
  const supported = modelCapabilities?.supportedBudgets ?? profile?.levels ?? BUDGETS;
  if (!Array.isArray(supported)) return unsupported;
  const levels = BUDGETS.filter(level => supported.includes(level)
    && !(level === 'off' && modelCapabilities?.mandatoryReasoning === true));
  const mapped = profile?.aliases?.[budget] ?? budget;
  const selected = nearestBudget(mapped, levels);
  if (!selected) return unsupported;

  const effectiveBudget = toggleOnly && selected !== 'off' ? 'default' : selected;
  if (toolMode && profile?.toolLevels && !profile.toolLevels.includes(effectiveBudget)) return unsupported;
  if (toolMode && effectiveBudget !== 'off' && profile?.requiresToolReplay
      && modelCapabilities?.supportsToolMode !== true) return unsupported;

  return {
    fields: buildFields(effectiveBudget),
    requestedBudget: budget,
    effectiveBudget,
    status: effectiveBudget === budget ? 'applied' : 'downgraded',
  };
}
