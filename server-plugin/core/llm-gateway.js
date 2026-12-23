'use strict';

const { resolveJailbreakPrompt } = require('../assets/prompts');
const { isLocalHostname, requestWithOptionalProxy } = require('./http-client');
const { redactSecrets, normalizeReasoningEffort } = require('./schema-guard');

const llmKeyCursorMap = new Map();

const LLM_PROVIDER_PRESETS = Object.freeze([
  {
    id: 'tavern_host',
    name: '跟随酒馆主接口',
    protocol: 'tavern',
    supportedProtocols: ['tavern'],
    baseUrl: '',
    placeholderUrl: '自动复用酒馆主聊天当前连接',
    defaultModel: '',
    recommendedModels: [],
    noKey: true,
    supportsModels: false,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'openai_compat',
    name: '通用 OpenAI 中转 / NewAPI',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: '',
    placeholderUrl: 'https://your-relay.example.com/v1',
    defaultModel: 'gpt-4.1-mini',
    recommendedModels: ['gpt-4.1-mini', 'deepseek-chat', 'claude-sonnet-4-20250514', 'gemini-2.5-flash'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://api.deepseek.com/v1',
    placeholderUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    recommendedModels: ['deepseek-chat', 'deepseek-reasoner'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://api.siliconflow.cn/v1',
    placeholderUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct',
    recommendedModels: ['Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen3-32B'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://openrouter.ai/api/v1',
    placeholderUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    recommendedModels: ['google/gemini-2.5-flash', 'google/gemini-2.5-pro', 'anthropic/claude-sonnet-4'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'openai',
    name: 'OpenAI 官方',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://api.openai.com/v1',
    placeholderUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    recommendedModels: ['gpt-4.1-mini', 'gpt-4.1', 'o3-mini', 'o4-mini'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'openai',
    supportedProtocols: ['openai', 'gemini_native'],
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    nativeBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    recommendedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    protocol: 'anthropic',
    supportedProtocols: ['anthropic', 'openai'],
    baseUrl: 'https://api.anthropic.com/v1',
    placeholderUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    recommendedModels: ['claude-sonnet-4-20250514', 'claude-opus-4-20250514', 'claude-3-7-sonnet-20250219'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'volc_ark',
    name: '火山方舟 / 豆包',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    placeholderUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    recommendedModels: ['doubao-1-5-pro-32k-250115', 'deepseek-v3-250324', 'deepseek-r1-250120'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    placeholderUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5-air',
    recommendedModels: ['glm-4.5-air', 'glm-4.5', 'glm-5', 'glm-4-plus'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'kimi',
    name: '月之暗面 Kimi',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://api.moonshot.cn/v1',
    placeholderUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    recommendedModels: ['kimi-k2-0711-preview', 'moonshot-v1-32k', 'moonshot-v1-8k'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'dashscope',
    name: '阿里百炼通义',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    placeholderUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    recommendedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwq-plus'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'groq',
    name: 'Groq 极速',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://api.groq.com/openai/v1',
    placeholderUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    recommendedModels: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'qwen-qwq-32b'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
  {
    id: 'opencode',
    name: 'OpenCode Go',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    placeholderUrl: 'https://opencode.ai/inference/go/openai/v1',
    defaultModel: 'deepseek-v4.1-flash',
    recommendedModels: ['deepseek-v4.1-flash', 'oc-deepseek-chat'],
    noKey: false,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
    extraHeaders: { 'x-opencode-session': 'cineframe' },
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy 网关',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'https://www.workbuddy.cn/v2',
    placeholderUrl: 'https://www.workbuddy.cn/v2',
    defaultModel: 'deepseek-chat',
    recommendedModels: ['deepseek-chat', 'claude-sonnet-4-20250514', 'gpt-4.1'],
    noKey: false,
    supportsModels: false,
    keepRawDefault: true,
    forceStream: true,
  },
  {
    id: 'ollama',
    name: '本地 Ollama / LM Studio',
    protocol: 'openai',
    supportedProtocols: ['openai'],
    baseUrl: 'http://127.0.0.1:11434/v1',
    placeholderUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    recommendedModels: ['qwen2.5:7b', 'qwen3:8b', 'llama3.1:8b'],
    noKey: true,
    supportsModels: true,
    keepRawDefault: false,
    forceStream: false,
  },
]);

const LLM_PROVIDER_MAP = Object.freeze(
  LLM_PROVIDER_PRESETS.reduce((acc, item) => {
    acc[item.id] = item;
    return acc;
  }, {}),
);

function getLlmProviderPreset(providerId) {
  return LLM_PROVIDER_MAP[providerId] || null;
}

function cleanTrim(str) {
  return String(str == null ? '' : str).replace(/^[\s\u3000\uFEFF]+|[\s\u3000\uFEFF]+$/g, '');
}

function extractHost(rawUrl) {
  const cleaned = cleanTrim(rawUrl).replace(/#$/, '');
  if (!cleaned) return '';
  const withoutScheme = cleaned.replace(/^https?:\/\//i, '');
  const authority = withoutScheme.split('/')[0] || '';
  if (authority.startsWith('[')) {
    const endBracket = authority.indexOf(']');
    return endBracket >= 0 ? authority.slice(1, endBracket).toLowerCase() : authority.toLowerCase();
  }
  return authority.split(':')[0].toLowerCase();
}

function isKnownNoModelsEndpoint(urlText, options) {
  if (options && options.supportsModels === false) return true;
  const low = String(urlText || '').toLowerCase();
  return low.includes('/api/plan/v3') || low.includes('workbuddy.cn') || low.includes('infistar');
}

function normalizeApiUrl(rawUrl, options = {}) {
  const protocol = options.protocol || 'openai';
  const modelToken = cleanTrim(options.model) || '{model}';
  let keepRaw = Boolean(options.keepRaw);
  let text = cleanTrim(rawUrl);

  if (!text) {
    return {
      rawUrl: '',
      baseUrl: '',
      chatEndpoint: '',
      modelsEndpoint: '',
      protocol,
      keepRaw,
      modelsEndpointSupported: !isKnownNoModelsEndpoint('', options),
      isLocal: false,
    };
  }

  if (text.endsWith('#')) {
    keepRaw = true;
    text = cleanTrim(text.slice(0, -1));
  }

  const isLocal = isLocalHostname(extractHost(text));
  if (!/^https?:\/\//i.test(text)) {
    text = (isLocal ? 'http://' : 'https://') + text.replace(/^\/+/, '');
  }

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    const cleanFb = text.replace(/\/+$/, '');
    return {
      rawUrl: String(rawUrl || ''),
      baseUrl: cleanFb,
      chatEndpoint: protocol === 'anthropic'
        ? `${cleanFb}/messages`
        : protocol === 'gemini_native'
          ? `${cleanFb}/models/${modelToken}:generateContent`
          : `${cleanFb}/chat/completions`,
      modelsEndpoint: `${cleanFb}/models`,
      protocol,
      keepRaw,
      modelsEndpointSupported: !isKnownNoModelsEndpoint(cleanFb, options),
      isLocal,
    };
  }

  let pathname = parsed.pathname.replace(/\/+$/, '');
  let explicitChatEndpoint = '';

  if (keepRaw) {
    if (/\/(chat\/completions|completions|messages)$/i.test(pathname) || /:generateContent$/i.test(pathname)) {
      explicitChatEndpoint = parsed.origin + pathname + (parsed.search || '');
      pathname = pathname.replace(/\/(chat\/completions|completions|messages)$/i, '') || '/';
    }
  } else {
    pathname = pathname.replace(/\/(chat\/completions|completions|models|messages)$/i, '');
    if (protocol === 'openai') {
      if (!pathname || pathname === '/') {
        pathname = '/v1';
      }
    } else if (protocol === 'anthropic') {
      if (!pathname || pathname === '/') pathname = '/v1';
    } else if (protocol === 'gemini_native') {
      if (!pathname || pathname === '/') pathname = '/v1beta';
      else if (/\/v1beta\/openai$/i.test(pathname)) pathname = pathname.replace(/\/openai$/i, '');
    }
  }

  const normalizedPath = pathname === '/' ? '' : pathname.replace(/\/+$/, '');
  const baseUrl = parsed.origin + normalizedPath;
  const searchSuffix = parsed.search || '';

  let chatEndpoint = explicitChatEndpoint;
  if (!chatEndpoint) {
    if (protocol === 'anthropic') {
      chatEndpoint = `${baseUrl}/messages${searchSuffix}`;
    } else if (protocol === 'gemini_native') {
      chatEndpoint = `${baseUrl}/models/${encodeURIComponent(modelToken).replace(/%7B/gi, '{').replace(/%7D/gi, '}')}:generateContent${searchSuffix}`;
    } else {
      chatEndpoint = `${baseUrl}/chat/completions${searchSuffix}`;
    }
  }

  return {
    rawUrl: String(rawUrl || ''),
    baseUrl,
    chatEndpoint,
    modelsEndpoint: `${baseUrl}/models${searchSuffix}`,
    protocol,
    keepRaw,
    modelsEndpointSupported: !isKnownNoModelsEndpoint(baseUrl, options),
    isLocal,
  };
}

function sanitizeSingleKey(rawPart) {
  let token = cleanTrim(rawPart);
  if (!token) return '';
  token = token.replace(/^['"`]+|['"`]+$/g, '');
  token = cleanTrim(token).replace(/^bearer\s+/i, '');
  return cleanTrim(token).replace(/^['"`]+|['"`]+$/g, '');
}

function parseApiKeyPool(raw) {
  const list = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/[\r\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = sanitizeSingleKey(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function pickNextApiKey(raw, cursorIndex = 0) {
  const pool = parseApiKeyPool(raw);
  if (!pool.length) return { key: '', index: 0, nextCursor: 0, total: 0, pool };
  const idx = Math.abs(Math.floor(Number(cursorIndex) || 0)) % pool.length;
  return {
    key: pool[idx],
    index: idx,
    nextCursor: (idx + 1) % pool.length,
    total: pool.length,
    pool,
  };
}

function isOpenAiFixedTempModel(modelId) {
  const low = String(modelId || '').toLowerCase();
  return /(?:^|[\/\-_:])(?:o1|o3|o4|gpt-5)(?=$|[-_.:])/.test(low);
}

function isReasoningBudgetModel(modelId, rawBaseUrl = '') {
  const low = String(modelId || '').toLowerCase();
  const urlLow = String(rawBaseUrl || '').toLowerCase();
  if (urlLow.includes('opencode.ai')) return true;
  return /(?:deepseek-r1|deepseek-v[4-9]|reasoner|qwq|qwen3|gemini-2\.5|gemini-3|glm-4\.5|glm-5|kimi-k2|thinking|claude-3-7|claude-(?:sonnet|opus)-4)/.test(low) || isOpenAiFixedTempModel(low);
}

function normalizeModelForProvider(modelId, rawBaseUrl, providerId) {
  const trimmed = cleanTrim(modelId);
  const urlLow = String(rawBaseUrl || '').toLowerCase();
  if ((providerId === 'opencode' || urlLow.includes('opencode.ai')) && /^oc-deepseek-/i.test(trimmed)) {
    return trimmed.slice(3);
  }
  return trimmed;
}

function extractModelsFromPayload(payload) {
  let rawList = [];
  if (Array.isArray(payload)) rawList = payload;
  else if (Array.isArray(payload?.data)) rawList = payload.data;
  else if (Array.isArray(payload?.data?.data)) rawList = payload.data.data;
  else if (Array.isArray(payload?.models)) rawList = payload.models;

  const seen = new Set();
  const items = [];
  for (const entry of rawList) {
    let rawId = '';
    let name = '';
    if (typeof entry === 'string') {
      rawId = entry;
      name = entry;
    } else if (entry && typeof entry === 'object') {
      rawId = entry.id || entry.model || entry.name || '';
      name = entry.displayName || entry.display_name || entry.label || rawId;
    }
    rawId = cleanTrim(rawId).replace(/^models\//, '');
    name = cleanTrim(name).replace(/^models\//, '') || rawId;
    if (!rawId) continue;
    const low = rawId.toLowerCase();
    if (low.includes('embedding') || low.includes('text-embedding') || /^embed-/.test(low)) continue;
    if (entry?.kind === 'EMBEDDING_MODEL') continue;
    if (seen.has(rawId)) continue;
    seen.add(rawId);
    items.push({ id: rawId, name });
  }
  return items;
}

function isTavernHostProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  return profile.providerId === 'tavern_host' || profile.protocol === 'tavern';
}

function assertNotTavernHost(profile) {
  if (isTavernHostProfile(profile)) {
    const err = new Error('当前 LLM 配置为跟随酒馆主接口 (tavern_host)，须由前端主连接执行推理');
    err.code = 'REQUIRE_FRONTEND_TAVERN_HOST';
    err.statusCode = 409;
    throw err;
  }
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' }));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveLlmCursorKey(profile, fallbackUrl = '') {
  return cleanTrim(profile?.id) || cleanTrim(profile?.baseUrl) || cleanTrim(fallbackUrl) || 'default';
}

function pickLlmPoolStart(profile, fallbackUrl = '', explicitCursor) {
  const cursorKey = resolveLlmCursorKey(profile, fallbackUrl);
  const isPinned = (explicitCursor !== undefined && explicitCursor !== null) || Boolean(profile?.pinKeyCursor || profile?.fixedKeyCursor);
  const startCursor = isPinned
    ? (explicitCursor !== undefined && explicitCursor !== null ? explicitCursor : (profile?.keyCursor || 0))
    : (llmKeyCursorMap.has(cursorKey) ? llmKeyCursorMap.get(cursorKey) : (profile?.keyCursor || 0));
  const keyInfo = pickNextApiKey(profile?.apiKey || '', startCursor);
  if (!isPinned && keyInfo.total > 0) {
    llmKeyCursorMap.set(cursorKey, keyInfo.nextCursor);
  }
  return { ...keyInfo, cursorKey, pinned: isPinned };
}

function isTransientNetworkError(err) {
  if (!err || err.statusCode) return false;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) {
    return true;
  }
  const msg = String(err.message || '');
  return /ECONNRESET|ETIMEDOUT|EPIPE|socket disconnected|socket hang up|TLS 握手失败|超时/i.test(msg);
}

function isRetryableLlmStatus(status) {
  return status === 401
    || status === 402
    || status === 403
    || status === 408
    || status === 429
    || (status >= 500 && status <= 599);
}

function buildAuthAndExtraHeaders(profile, preset, protocol, apiKey, baseUrl, baseHeaders = {}) {
  const prof = profile || {};
  const ps = preset || {};
  const headers = Object.assign({}, baseHeaders);

  if (ps.extraHeaders && typeof ps.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(ps.extraHeaders)) {
      if (v != null) headers[k] = String(v);
    }
  }
  if (String(baseUrl || '').toLowerCase().includes('opencode.ai') || prof.providerId === 'opencode' || ps.id === 'opencode') {
    headers['x-opencode-session'] = (prof.extraHeaders && prof.extraHeaders['x-opencode-session'])
      || headers['x-opencode-session']
      || 'cineframe';
  }
  if (prof.extraHeaders && typeof prof.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(prof.extraHeaders)) {
      if (v != null) headers[k] = String(v);
    }
  }

  if (protocol === 'anthropic') {
    if (apiKey) headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (protocol === 'gemini_native') {
    if (apiKey) headers['x-goog-api-key'] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  return headers;
}

function buildLlmHttpSpec(profile, messages, apiKey, overrides = {}) {
  const prof = profile || {};
  const preset = getLlmProviderPreset(prof.providerId || prof.id) || {};
  const protocol = overrides.protocol || prof.protocol || preset.protocol || 'openai';
  const rawUrl = overrides.baseUrl != null ? overrides.baseUrl : (prof.baseUrl || preset.baseUrl || '');
  const rawModel = overrides.model != null ? overrides.model : (prof.model || preset.defaultModel || '');
  const model = normalizeModelForProvider(rawModel, rawUrl, prof.providerId || prof.id);

  const urlInfo = normalizeApiUrl(rawUrl, {
    protocol,
    keepRaw: prof.keepRaw != null ? prof.keepRaw : Boolean(preset.keepRawDefault),
    supportsModels: prof.supportsModels != null ? prof.supportsModels : preset.supportsModels,
    model: model || '{model}',
  });

  if (!urlInfo.chatEndpoint) {
    throw new Error(`LLM 接口地址未配置 (${prof.name || prof.id || 'default'})`);
  }

  const warnings = [];
  let stream = overrides.stream != null ? Boolean(overrides.stream) : Boolean(prof.stream);
  if (urlInfo.baseUrl.toLowerCase().includes('workbuddy.cn') || preset.forceStream) {
    stream = true;
  }

  const hasExplicitMaxTokens = overrides.maxTokens != null
    && Number.isFinite(Number(overrides.maxTokens))
    && Number(overrides.maxTokens) > 0;
  let maxTokens = hasExplicitMaxTokens
    ? Math.floor(Number(overrides.maxTokens))
    : (prof.maxTokens != null ? Number(prof.maxTokens) : 2400);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) maxTokens = 2400;

  const effort = normalizeReasoningEffort(
    overrides.reasoningEffort !== undefined ? overrides.reasoningEffort : prof.reasoningEffort,
    { allowInherit: false, fallback: 'auto' },
  );

  const minTokensFloor = (overrides.minTokensFloor != null && Number.isFinite(Number(overrides.minTokensFloor)))
    ? Math.floor(Number(overrides.minTokensFloor))
    : 0;
  const isReasoningModel = isReasoningBudgetModel(model, urlInfo.baseUrl);
  const effortTokenFloor = effort === 'low' ? 4096 : (effort === 'medium' ? 8192 : (effort === 'high' ? 16384 : 0));
  const neededFloor = Math.max(minTokensFloor, isReasoningModel ? 16384 : 0, effortTokenFloor);
  if (!hasExplicitMaxTokens && prof.lockMaxTokens && neededFloor > 0 && maxTokens < neededFloor) {
    warnings.push(`已启用 lockMaxTokens，跳过自动保底升档（当前上限 ${maxTokens}，推荐 >= ${neededFloor}）`);
  }
  if (!hasExplicitMaxTokens && !prof.lockMaxTokens && minTokensFloor > 0 && maxTokens < minTokensFloor) {
    maxTokens = minTokensFloor;
    warnings.push(`多帧输出已将 max_tokens 自动提升至 ${minTokensFloor} 保底`);
  }

  if (!hasExplicitMaxTokens && !prof.lockMaxTokens && isReasoningModel && maxTokens < 16384) {
    maxTokens = 16384;
    warnings.push('检测到推理模型，已将 max_tokens 自动提升至 16384 保底');
  }

  if (!hasExplicitMaxTokens && !prof.lockMaxTokens && effortTokenFloor > 0 && maxTokens < effortTokenFloor) {
    maxTokens = effortTokenFloor;
    warnings.push(`当前思考等级 (${effort}) 已将 max_tokens 自动提升至 ${effortTokenFloor} 保底`);
  }

  let temperature = overrides.temperature === null
    ? undefined
    : (overrides.temperature !== undefined ? overrides.temperature : prof.temperature);
  if (temperature != null && isOpenAiFixedTempModel(model)) {
    temperature = undefined;
    warnings.push('该推理模型不支持自定义 temperature，已省略');
  }

  const headers = buildAuthAndExtraHeaders(prof, preset, protocol, apiKey, urlInfo.baseUrl, {
    'Content-Type': 'application/json',
  });

  const cleanMsgs = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.content != null && String(m.content).length > 0)
    .map((m) => ({ role: m.role || 'user', content: String(m.content) }));

  let appliedReasoningEffort = 'auto';
  let body;
  if (protocol === 'anthropic') {
    const sysParts = [];
    const anthMsgs = [];
    for (const m of cleanMsgs) {
      if (m.role === 'system') sysParts.push(m.content);
      else anthMsgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }
    if (!anthMsgs.length && sysParts.length) {
      anthMsgs.push({ role: 'user', content: sysParts.pop() });
    }
    body = { model, max_tokens: maxTokens, messages: anthMsgs, stream };
    if (sysParts.length) body.system = sysParts.join('\n\n');
    if (temperature != null && Number.isFinite(Number(temperature))) body.temperature = Number(temperature);

    if (effort === 'low' || effort === 'medium' || effort === 'high') {
      let budget = effort === 'low' ? 1024 : (effort === 'medium' ? 4096 : 10240);
      if (hasExplicitMaxTokens && body.max_tokens <= 1280) {
        warnings.push('显式 max_tokens 过小，已省略 Anthropic thinking 参数');
      } else {
        if (hasExplicitMaxTokens && body.max_tokens < budget + 1024) {
          budget = Math.max(1024, body.max_tokens - 1024);
        } else if (!hasExplicitMaxTokens && body.max_tokens < budget + 2048) {
          body.max_tokens = budget + 2048;
        }
        body.thinking = { type: 'enabled', budget_tokens: budget };
        if (Object.prototype.hasOwnProperty.call(body, 'temperature')) {
          delete body.temperature;
          warnings.push('Anthropic 开启思考模式不支持自定义 temperature，已自动省略');
        }
        appliedReasoningEffort = effort;
      }
    }
  } else if (protocol === 'gemini_native') {
    const sysParts = [];
    const contents = [];
    for (const m of cleanMsgs) {
      if (m.role === 'system') sysParts.push({ text: m.content });
      else contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] });
    }
    body = { contents, generationConfig: { maxOutputTokens: maxTokens } };
    if (sysParts.length) body.systemInstruction = { parts: sysParts };
    if (temperature != null && Number.isFinite(Number(temperature))) body.generationConfig.temperature = Number(temperature);

    if (effort !== 'auto') {
      if (/gemini-3/i.test(model)) {
        const thinkingLevel = effort === 'none'
          ? (/pro/i.test(model) ? 'LOW' : 'MINIMAL')
          : effort.toUpperCase();
        body.generationConfig.thinkingConfig = { thinkingLevel };
      } else {
        let thinkingBudget = effort === 'none'
          ? (/2\.5-pro/i.test(model) ? 128 : 0)
          : (effort === 'low' ? 1024 : (effort === 'medium' ? 4096 : 12288));
        if (thinkingBudget > 0) {
          if (hasExplicitMaxTokens && body.generationConfig.maxOutputTokens <= 1280) {
            thinkingBudget = /2\.5-pro/i.test(model) ? 128 : 0;
            warnings.push('显式 maxOutputTokens 过小，已降低或关闭 Gemini thinkingBudget');
          } else if (hasExplicitMaxTokens && body.generationConfig.maxOutputTokens < thinkingBudget + 1024) {
            thinkingBudget = Math.max(1024, body.generationConfig.maxOutputTokens - 1024);
            warnings.push(`显式 maxOutputTokens 较小，已自动下调 Gemini thinkingBudget 为 ${thinkingBudget}`);
          } else if (!hasExplicitMaxTokens && !prof.lockMaxTokens && body.generationConfig.maxOutputTokens < thinkingBudget + 2048) {
            body.generationConfig.maxOutputTokens = thinkingBudget + 2048;
          }
        }
        body.generationConfig.thinkingConfig = { thinkingBudget };
      }
      appliedReasoningEffort = effort;
    }
  } else {
    const tokenParamName = overrides.tokenParamName
      || (isOpenAiFixedTempModel(model) ? 'max_completion_tokens' : 'max_tokens');
    body = { model, messages: cleanMsgs, stream };
    if (tokenParamName !== 'none') {
      body[tokenParamName] = maxTokens;
    }
    if (temperature != null && Number.isFinite(Number(temperature))) body.temperature = Number(temperature);

    if (effort !== 'auto') {
      const providerId = String(prof.providerId || preset.id || '').toLowerCase();
      const urlLow = String(urlInfo.baseUrl || rawUrl || '').toLowerCase();
      const modelLow = String(model || '').toLowerCase();

      if (providerId === 'zhipu' || urlLow.includes('bigmodel.cn')) {
        if (effort === 'none') {
          if (/glm-5/i.test(modelLow)) {
            warnings.push('智谱 GLM-5 不支持关闭思考，已保留默认思考模式');
          } else {
            body.thinking = { type: 'disabled' };
            appliedReasoningEffort = effort;
          }
        } else {
          body.thinking = { type: 'enabled' };
          appliedReasoningEffort = effort;
        }
      } else if (providerId === 'volc_ark' || urlLow.includes('volces.com')) {
        if (effort === 'none') {
          body.thinking = { type: 'disabled' };
          appliedReasoningEffort = effort;
        } else if (/(?:doubao-)?seed[-_.]?(?:1[-_.]?6|2)/i.test(modelLow)) {
          body.reasoning_effort = effort;
          appliedReasoningEffort = effort;
        } else {
          body.thinking = { type: 'enabled' };
          appliedReasoningEffort = effort;
        }
      } else if (
        providerId === 'dashscope'
        || providerId === 'siliconflow'
        || urlLow.includes('dashscope')
        || urlLow.includes('aliyuncs.com')
        || urlLow.includes('siliconflow.cn')
      ) {
        if (/(?:^|[\/\-_:])(?:gpt-|o[134](?=$|[-_.:])|gemini-|claude-)/i.test(modelLow)) {
          const effVal = effort === 'none'
            ? (/(?:^|[\/\-_:])o[134](?=$|[-_.:])/i.test(modelLow) ? 'low' : (/(?:^|[\/\-_:])gpt-5(?=$|[-_.:])/i.test(modelLow) ? 'minimal' : 'none'))
            : effort;
          body.reasoning_effort = effVal;
          appliedReasoningEffort = effVal;
        } else if (effort === 'none') {
          body.enable_thinking = false;
          appliedReasoningEffort = effort;
        } else {
          body.enable_thinking = true;
          body.thinking_budget = effort === 'low' ? 1024 : (effort === 'medium' ? 4096 : 12288);
          appliedReasoningEffort = effort;
        }
      } else if (effort === 'none') {
        if (modelLow.includes('deepseek-reasoner')) {
          warnings.push('DeepSeek-Reasoner 不支持关闭思考，已跳过 reasoning_effort=none');
        } else if (/(?:^|[\/\-_:])o[134](?=$|[-_.:])/i.test(modelLow)) {
          body.reasoning_effort = 'low';
          appliedReasoningEffort = 'low';
        } else if (/(?:^|[\/\-_:])gpt-5(?=$|[-_.:])/i.test(modelLow)) {
          body.reasoning_effort = 'minimal';
          appliedReasoningEffort = 'minimal';
        } else {
          body.reasoning_effort = 'none';
          appliedReasoningEffort = 'none';
        }
      } else {
        body.reasoning_effort = effort;
        appliedReasoningEffort = effort;
      }
    }
  }

  let finalUrl = urlInfo.chatEndpoint;
  if (protocol === 'gemini_native' && stream && finalUrl.includes(':generateContent')) {
    finalUrl = finalUrl.replace(':generateContent', ':streamGenerateContent');
    finalUrl += (finalUrl.includes('?') ? '&' : '?') + 'alt=sse';
  }

  return {
    url: finalUrl,
    baseUrl: urlInfo.baseUrl,
    modelsEndpoint: urlInfo.modelsEndpoint,
    modelsEndpointSupported: urlInfo.modelsEndpointSupported,
    protocol,
    model,
    stream,
    headers,
    body,
    warnings,
    appliedReasoningEffort,
  };
}

function extractTextFromJsonResponse(data, protocol) {
  if (!data || typeof data !== 'object') return '';
  if (protocol === 'anthropic') {
    const blocks = Array.isArray(data.content) ? data.content : [];
    return blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('');
  }
  if (protocol === 'gemini_native') {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) return parts.map((p) => p.text || '').join('');
    return '';
  }
  const choice = data?.choices?.[0];
  if (!choice) return '';
  if (typeof choice.message?.content === 'string') return choice.message.content;
  if (Array.isArray(choice.message?.content)) {
    return choice.message.content.map((p) => p.text || '').join('');
  }
  if (typeof choice.text === 'string') return choice.text;
  return '';
}

function parseSsePayloadWithMeta(rawSse, protocol) {
  const lines = String(rawSse || '').split(/\r?\n/);
  const chunks = [];
  let usage = null;
  let finishReason = '';
  let hasReasoningOnly = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload);
      if (obj?.usage || obj?.usageMetadata) {
        usage = obj.usage || obj.usageMetadata;
      }
      if (protocol === 'anthropic') {
        if (obj.type === 'content_block_delta' && obj.delta?.text) chunks.push(obj.delta.text);
        else if (obj.type === 'content_block_delta' && obj.delta?.thinking) hasReasoningOnly = true;
        else if (obj.type === 'content_block_start' && obj.content_block?.type === 'thinking') hasReasoningOnly = true;
        else if (Array.isArray(obj.content)) {
          chunks.push(extractTextFromJsonResponse(obj, 'anthropic'));
          if (obj.content.some((b) => b && b.type === 'thinking')) hasReasoningOnly = true;
        }
        const fr = obj?.delta?.stop_reason || obj?.message?.stop_reason || obj?.stop_reason || '';
        if (fr) finishReason = String(fr);
      } else if (protocol === 'gemini_native') {
        chunks.push(extractTextFromJsonResponse(obj, 'gemini_native'));
        const fr = obj?.candidates?.[0]?.finishReason || '';
        if (fr) finishReason = String(fr);
        if (Number(obj?.usageMetadata?.thoughtsTokenCount) > 0 || obj?.candidates?.[0]?.content?.parts?.some((p) => Boolean(p?.thought))) {
          hasReasoningOnly = true;
        }
      } else {
        const delta = obj?.choices?.[0]?.delta;
        if (typeof delta?.content === 'string') chunks.push(delta.content);
        else if (typeof obj?.choices?.[0]?.message?.content === 'string') chunks.push(obj.choices[0].message.content);
        if (delta?.reasoning_content || delta?.reasoning || obj?.choices?.[0]?.message?.reasoning_content || obj?.choices?.[0]?.message?.reasoning) {
          hasReasoningOnly = true;
        }
        const fr = obj?.choices?.[0]?.finish_reason || '';
        if (fr) finishReason = String(fr);
      }
    } catch {
      // ignore non-json SSE ping/comment lines
    }
  }
  return { text: chunks.join(''), usage, finishReason, hasReasoningOnly };
}

function parseSseTextPayload(rawSse, protocol) {
  return parseSsePayloadWithMeta(rawSse, protocol).text;
}

async function fetchModels(profile, runtimeCfg = {}) {
  assertNotTavernHost(profile);
  const preset = getLlmProviderPreset(profile?.providerId || profile?.id) || {};
  const protocol = profile?.protocol || preset.protocol || 'openai';
  const rawUrl = profile?.baseUrl || preset.baseUrl || '';
  const urlInfo = normalizeApiUrl(rawUrl, {
    protocol,
    keepRaw: Boolean(profile?.keepRaw),
    supportsModels: profile?.supportsModels ?? preset.supportsModels,
  });

  if (!urlInfo.baseUrl) {
    return { ok: false, models: [], message: '请先填写 API 地址' };
  }

  if (!urlInfo.modelsEndpointSupported) {
    const rec = (preset.recommendedModels || []).map((id) => ({ id, name: id }));
    return {
      ok: true,
      skippedProbe: true,
      models: rec,
      message: '当前渠道不支持 /models 探测，已返回推荐模型列表',
    };
  }

  const keyInfo = pickLlmPoolStart(profile, urlInfo.baseUrl);
  const headers = buildAuthAndExtraHeaders(profile, preset, protocol, keyInfo.key, urlInfo.baseUrl);

  const secrets = keyInfo.pool || [];
  try {
    const res = await requestWithOptionalProxy(urlInfo.modelsEndpoint, {
      method: 'GET',
      headers,
      proxyUrl: runtimeCfg.proxyUrl || '',
      timeoutMs: Math.min(20000, Number(runtimeCfg.timeoutMs) || 20000),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        models: [],
        message: redactSecrets(`拉取模型失败 HTTP ${res.status}: ${res.text().slice(0, 200)}`, secrets),
      };
    }
    const payload = res.json();
    const models = extractModelsFromPayload(payload);
    return { ok: true, models, count: models.length };
  } catch (err) {
    const causeDetail = err?.cause?.code || err?.cause?.message || '';
    const msg = causeDetail && !String(err?.message || '').includes(causeDetail)
      ? `${err.message || String(err)} (${causeDetail})`
      : (err?.message || String(err));
    return {
      ok: false,
      models: [],
      message: redactSecrets(`拉取模型异常: ${msg}`, secrets),
    };
  }
}

function buildMessagesFromPromptSpec({
  systemPrompt = '',
  userPrompt = '',
  jailbreakOn = true,
  jailbreakPrompt = '',
} = {}) {
  const sysText = String(systemPrompt || '');
  const sysTrim = sysText.trim();
  const effectiveJailbreak = resolveJailbreakPrompt(jailbreakOn, jailbreakPrompt);
  const messages = [];
  if (
    effectiveJailbreak
    && (!sysTrim || (sysTrim !== effectiveJailbreak && !sysTrim.startsWith(effectiveJailbreak)))
  ) {
    messages.push({ role: 'system', content: effectiveJailbreak });
  }
  if (sysTrim) {
    messages.push({ role: 'system', content: sysText });
  }
  messages.push({ role: 'user', content: String(userPrompt || '') });
  return messages;
}

async function callLlmStructured({
  profile,
  systemPrompt,
  userPrompt,
  jailbreakOn = true,
  jailbreakPrompt = '',
  signal,
  runtimeCfg = {},
  maxTokensOverride,
  minTokensFloor,
  temperatureOverride,
  reasoningEffort,
  keyCursor,
}) {
  assertNotTavernHost(profile);

  const messages = buildMessagesFromPromptSpec({
    systemPrompt,
    userPrompt,
    jailbreakOn,
    jailbreakPrompt,
  });

  const preset = getLlmProviderPreset(profile?.providerId || profile?.id) || {};
  const keyInfo = pickLlmPoolStart(profile, preset.baseUrl || '', keyCursor);
  const pool = keyInfo.pool && keyInfo.pool.length > 0 ? keyInfo.pool : [''];
  const maxAttempts = Math.max(Math.min(pool.length, 3), 2);

  let activeReasoningEffort = reasoningEffort;
  let activeMaxTokensOverride = maxTokensOverride;
  let activeTemperatureOverride = temperatureOverride;
  let activeTokenParamName;
  const fallbackNotices = [];
  let lastErr = null;

  const getSentTokenLimit = (specObj) => (
    specObj?.body?.max_tokens
    ?? specObj?.body?.max_completion_tokens
    ?? specObj?.body?.generationConfig?.maxOutputTokens
    ?? 0
  );

  const parseTokenCapFromError = (errText, currentLimit) => {
    const txt = String(errText || '');
    if (!/(?:max_tokens|max_output_tokens|max_completion_tokens|maxOutputTokens|token\s*limit)/i.test(txt)) {
      return null;
    }
    const isLowerBoundOnly = /(?:must\s+be\s*>=?|greater\s+than|at\s+least|>=\s*\d+|>\s*\d+)/i.test(txt)
      && !/(?:<=|at\s+most|maximum|max\s+allowed|too\s+large|exceed)/i.test(txt);
    if (isLowerBoundOnly) {
      return null;
    }
    const isUnsupportedParamErr = /(?:unsupported|unknown|unrecognized|not\s+supported|not\s+permitted|not\s+allowed|不支持|不允许|无效参数)/i.test(txt)
      && !/(?:exceed|maximum|max\s+allowed|too\s+large|<=|at\s+most|range|between)/i.test(txt);
    if (isUnsupportedParamErr) {
      return null;
    }
    if (!/(?:exceed|maximum|limit|too\s+large|must\s+be|<=|at\s+most|range|between|less\s+than)/i.test(txt)) {
      return null;
    }
    const patterns = [
      /(?:maximum|max)(?:\s+allowed)?(?:\s+value)?(?:\s+is|:)?\s*(\d{2,6})/i,
      /(?:<=|at\s+most|less\s+than(?:\s+or\s+equal\s+to)?|up\s+to|cannot\s+exceed|must\s+not\s+exceed)\s*(\d{2,6})/i,
      /\[\s*\d+\s*,\s*(\d{2,6})\s*\]/,
    ];
    for (const re of patterns) {
      const m = re.exec(txt);
      if (m) {
        const cap = Number(m[1]);
        if (Number.isFinite(cap) && cap >= 64 && currentLimit > 0 && cap < currentLimit) {
          return cap;
        }
      }
    }
    if (/(?:exceed|maximum|too\s+large|<=|at\s+most)/i.test(txt)) {
      if (currentLimit > 8192) return 8192;
      if (currentLimit > 4096) return 4096;
      if (currentLimit > 2048) return 2048;
    }
    return null;
  };

  const detectTokenParamSwitch = (errText, specObj) => {
    const txt = String(errText || '');
    if (specObj?.protocol !== 'openai') return null;
    if (/max_completion_tokens/i.test(txt) && /(?:unsupported|use\s+'?max_completion_tokens|not\s+supported|not\s+permitted|not\s+allowed|unknown|unrecognized|不支持|不允许)/i.test(txt)) {
      return Object.prototype.hasOwnProperty.call(specObj.body, 'max_completion_tokens') ? 'max_tokens' : 'max_completion_tokens';
    }
    if (/max_tokens/i.test(txt) && /(?:unsupported|unknown|unrecognized|not\s+supported|not\s+permitted|not\s+allowed|use\s+'?max_completion_tokens|不支持|不允许)/i.test(txt)) {
      return Object.prototype.hasOwnProperty.call(specObj.body, 'max_tokens') ? 'max_completion_tokens' : 'none';
    }
    return null;
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const keyIdx = (keyInfo.index + attempt) % pool.length;
    const activeKey = pool[keyIdx];
    let spec = buildLlmHttpSpec(profile, messages, activeKey, {
      maxTokens: activeMaxTokensOverride,
      minTokensFloor,
      temperature: activeTemperatureOverride,
      reasoningEffort: activeReasoningEffort,
      tokenParamName: activeTokenParamName,
    });

    try {
      let res = await requestWithOptionalProxy(spec.url, {
        method: 'POST',
        headers: spec.headers,
        body: JSON.stringify(spec.body),
        proxyUrl: runtimeCfg.proxyUrl || '',
        timeoutMs: Number(runtimeCfg.timeoutMs) || 120000,
        signal,
      });

      // 400/422 精细诊断自适应降级：先处理 token 参数名/上限超限与固定温度，再处理思考等级参数不兼容（至多 2 次内联自愈）
      for (let adapt = 0; adapt < 2 && !res.ok; adapt += 1) {
        const errBodyText = res.text();
        const isParamOrCapStatus = res.status === 400 || res.status === 422
          || (res.status === 500 && /(?:max_tokens|max_output_tokens|max_completion_tokens|thinking|reasoning|temperature)/i.test(errBodyText));
        if (!isParamOrCapStatus) break;

        const nextParam = detectTokenParamSwitch(errBodyText, spec);
        const currentLimit = getSentTokenLimit(spec);
        const nextCap = parseTokenCapFromError(errBodyText, currentLimit);
        const isTempUnsupported = spec.body?.temperature !== undefined
          && /temperature/i.test(errBodyText)
          && /(?:unsupported|not\s+supported|does\s+not\s+support|only\s+the\s+default|not\s+permitted|不支持|不允许)/i.test(errBodyText);

        if (nextParam && nextParam !== activeTokenParamName) {
          activeTokenParamName = nextParam;
          fallbackNotices.push(`已自动切换长度参数为 ${nextParam} 以兼容当前模型`);
        } else if (nextCap && nextCap < currentLimit) {
          activeMaxTokensOverride = nextCap;
          if (spec.protocol === 'anthropic' && spec.body?.thinking?.budget_tokens >= nextCap) {
            activeReasoningEffort = 'auto';
          }
          fallbackNotices.push(`上游模型输出上限较低，已自动收敛 max_tokens 为 ${nextCap}`);
        } else if (isTempUnsupported && activeTemperatureOverride !== null) {
          activeTemperatureOverride = null;
          fallbackNotices.push('上游模型不支持自定义 temperature，已自动省略并重试');
        } else if (spec.appliedReasoningEffort && spec.appliedReasoningEffort !== 'auto') {
          activeReasoningEffort = 'auto';
          fallbackNotices.push('上游接口不支持当前思考等级参数，已自动回退默认模式完成请求');
        } else {
          break;
        }

        spec = buildLlmHttpSpec(profile, messages, activeKey, {
          maxTokens: activeMaxTokensOverride,
          minTokensFloor,
          temperature: activeTemperatureOverride,
          reasoningEffort: activeReasoningEffort,
          tokenParamName: activeTokenParamName,
        });
        res = await requestWithOptionalProxy(spec.url, {
          method: 'POST',
          headers: spec.headers,
          body: JSON.stringify(spec.body),
          proxyUrl: runtimeCfg.proxyUrl || '',
          timeoutMs: Number(runtimeCfg.timeoutMs) || 120000,
          signal,
        });
      }

      const rawBody = res.text();
      if (!res.ok) {
        const msg = redactSecrets(`LLM HTTP ${res.status}: ${rawBody.slice(0, 320)}`, pool);
        const err = new Error(msg);
        err.statusCode = res.status;
        if (!isRetryableLlmStatus(res.status)) {
          err.noRetry = true;
          throw err;
        }
        if (attempt + 1 < maxAttempts) {
          lastErr = err;
          if (res.status === 429) {
            await sleepWithSignal(300 * (attempt + 1), signal);
          }
          continue;
        }
        throw err;
      }

      let text = '';
      let usage = null;
      let finishReason = '';
      let hasReasoningOnly = false;
      const extractMetaFromParsed = (parsedObj) => {
        usage = parsedObj?.usage || parsedObj?.usageMetadata || null;
        finishReason = String(
          parsedObj?.choices?.[0]?.finish_reason
          || parsedObj?.stop_reason
          || parsedObj?.candidates?.[0]?.finishReason
          || '',
        );
        const hasOpenAiReasoning = Boolean(
          parsedObj?.choices?.[0]?.message?.reasoning_content
          || parsedObj?.choices?.[0]?.message?.reasoning,
        );
        const hasAnthThinking = Array.isArray(parsedObj?.content)
          && parsedObj.content.some((b) => b && b.type === 'thinking');
        const hasGemThinking = Number(parsedObj?.usageMetadata?.thoughtsTokenCount) > 0
          || (Array.isArray(parsedObj?.candidates?.[0]?.content?.parts)
            && parsedObj.candidates[0].content.parts.some((p) => Boolean(p?.thought)));
        hasReasoningOnly = hasOpenAiReasoning || hasAnthThinking || hasGemThinking;
      };
      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      if (spec.stream || contentType.includes('text/event-stream') || rawBody.trimStart().startsWith('data:')) {
        const sseRes = parseSsePayloadWithMeta(rawBody, spec.protocol);
        text = sseRes.text;
        usage = sseRes.usage;
        finishReason = sseRes.finishReason;
        hasReasoningOnly = sseRes.hasReasoningOnly;
        if (!text && !finishReason && !hasReasoningOnly) {
          // 某些网关尽管传了 stream:true 但仍返回 JSON
          try {
            const parsed = JSON.parse(rawBody);
            text = extractTextFromJsonResponse(parsed, spec.protocol);
            extractMetaFromParsed(parsed);
          } catch {
            text = '';
          }
        }
      } else {
        const parsed = JSON.parse(rawBody);
        text = extractTextFromJsonResponse(parsed, spec.protocol);
        extractMetaFromParsed(parsed);
      }

      if (!cleanTrim(text)) {
        const isTruncated = finishReason === 'length' || finishReason === 'max_tokens' || finishReason === 'MAX_TOKENS';
        const sentLimit = getSentTokenLimit(spec);
        const limitLabel = sentLimit > 0 ? sentLimit : '未显式设置';
        if (isTruncated && hasReasoningOnly) {
          throw new Error(`LLM 思考阶段耗尽输出上限 (${limitLabel}) 导致正文为空，请调高 maxTokens`);
        }
        throw new Error(finishReason ? `LLM 返回正文为空 (finish_reason=${finishReason})` : 'LLM 返回正文为空');
      }

      const nextKeyCursor = (keyIdx + 1) % pool.length;
      if (!keyInfo.pinned && keyInfo.cursorKey) {
        llmKeyCursorMap.set(keyInfo.cursorKey, nextKeyCursor);
      }

      const finalWarnings = fallbackNotices.length > 0
        ? [...(spec.warnings || []), ...fallbackNotices]
        : (spec.warnings || []);

      return {
        text,
        rawText: text,
        model: spec.model,
        usage,
        warnings: finalWarnings,
        nextKeyCursor,
      };
    } catch (err) {
      if (signal?.aborted || err.code === 'ABORT_ERR' || err.name === 'AbortError') {
        const cancelErr = new Error('任务已取消');
        cancelErr.code = 'CANCELLED';
        cancelErr.statusCode = 499;
        throw cancelErr;
      }
      const causeDetail = err?.cause?.code || err?.cause?.message || '';
      const rawMsg = causeDetail && !String(err?.message || '').includes(causeDetail)
        ? `${err.message || String(err)} (${causeDetail})`
        : (err?.message || String(err));
      lastErr = new Error(redactSecrets(rawMsg, pool));
      if (err.statusCode) lastErr.statusCode = err.statusCode;
      if (err.code) lastErr.code = err.code;
      const isSingleKeyAuthFail = pool.length <= 1 && (err.statusCode === 401 || err.statusCode === 402 || err.statusCode === 403);
      const canRetryNetwork = !err.statusCode && isTransientNetworkError(err);
      const canRetryHttp = Boolean(err.statusCode && isRetryableLlmStatus(err.statusCode) && !isSingleKeyAuthFail);
      if (err.noRetry || (!canRetryNetwork && !canRetryHttp)) {
        throw lastErr;
      }
      if (attempt + 1 >= maxAttempts) break;
      if (canRetryNetwork) {
        await sleepWithSignal(600, signal);
      }
    }
  }

  throw lastErr || new Error('LLM 调用失败');
}

async function testLlmConnection(profile, runtimeCfg = {}) {
  if (isTavernHostProfile(profile)) {
    return {
      ok: true,
      mode: 'tavern_host',
      message: '已配置为跟随酒馆主接口（tavern_host），无需后端单独连测',
    };
  }
  const startedAt = Date.now();
  try {
    const res = await callLlmStructured({
      profile,
      systemPrompt: '你是连接测试助手。',
      userPrompt: '请只回复 OK',
      jailbreakOn: false,
      jailbreakPrompt: '',
      runtimeCfg,
      maxTokensOverride: 64,
      temperatureOverride: 0,
      reasoningEffort: 'auto',
    });
    return {
      ok: true,
      model: res.model,
      latencyMs: Date.now() - startedAt,
      reply: res.text.slice(0, 80),
      warnings: res.warnings,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      message: redactSecrets(err.message || String(err), parseApiKeyPool(profile?.apiKey || '')),
    };
  }
}

module.exports = {
  LLM_PROVIDER_PRESETS,
  getLlmProviderPreset,
  normalizeApiUrl,
  parseApiKeyPool,
  pickNextApiKey,
  isReasoningBudgetModel,
  isOpenAiFixedTempModel,
  normalizeModelForProvider,
  extractModelsFromPayload,
  isTavernHostProfile,
  buildMessagesFromPromptSpec,
  buildLlmHttpSpec,
  fetchModels,
  testLlmConnection,
  callLlmStructured,
};
