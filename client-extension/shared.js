/**
 * 绘幕 (CineFrame) 前端共享常量、API 封装、预设解析器与无障碍原语
 */

export const CLIENT_VERSION = '2.1.7';
export const MODULE_NAME = 'st-cineframe';
export const API_BASE = '/api/plugins/cineframe';
export const PREF_STORAGE_KEY = 'cf_client_prefs_v1';
export const DOCK_POS_STORAGE_KEY = 'cf_floating_dock_pos_v1';

export const NAI_MODELS = [
  { value: 'nai-diffusion-5-full', label: 'NAI V5 Full' },
  { value: 'nai-diffusion-5-curated', label: 'NAI V5 Curated' },
  { value: 'nai-diffusion-4-5-full', label: 'NAI V4.5 Full' },
  { value: 'nai-diffusion-4-5-curated', label: 'NAI V4.5 Curated' },
  { value: 'nai-diffusion-4-full', label: 'NAI V4 Full' },
  { value: 'nai-diffusion-4-curated', label: 'NAI V4 Curated' },
  { value: 'nai-diffusion-3', label: 'NAI V3' },
];

export const NAI_SIZE_PRESETS = [
  { value: 'auto', label: '智能随分镜', width: 832, height: 1216 },
  { value: '832x1216', label: '竖幅 832×1216', width: 832, height: 1216 },
  { value: '1216x832', label: '横幅 1216×832', width: 1216, height: 832 },
  { value: '1024x1024', label: '方幅 1024×1024', width: 1024, height: 1024 },
  { value: '768x1280', label: '修长竖 768×1280', width: 768, height: 1280 },
  { value: '1280x768', label: '宽银幕 1280×768', width: 1280, height: 768 },
  { value: 'custom', label: '自定义宽×高', width: 832, height: 1216 },
];

export const NAI_SAMPLERS = [
  { value: 'k_euler_ancestral', label: 'k_euler_ancestral' },
  { value: 'k_euler', label: 'k_euler' },
  { value: 'k_dpmpp_2s_ancestral', label: 'k_dpmpp_2s_ancestral' },
  { value: 'k_dpmpp_2m_sde', label: 'k_dpmpp_2m_sde' },
  { value: 'k_dpmpp_sde', label: 'k_dpmpp_sde' },
  { value: 'k_dpmpp_2m', label: 'k_dpmpp_2m' },
];

export const NAI_NOISE_SCHEDULES = [
  { value: 'karras', label: 'karras' },
  { value: 'native', label: 'native' },
  { value: 'exponential', label: 'exponential' },
  { value: 'polyexponential', label: 'polyexponential' },
];

export const NAI_UC_PRESETS = [
  { value: 0, label: '重度预设 (Heavy)' },
  { value: 1, label: '轻度预设 (Light)' },
  { value: 2, label: '兽人聚焦 (Furry Focus)' },
  { value: 3, label: '人形聚焦 (Human Focus)' },
  { value: 4, label: '无预设 / 纯自定义 (None)' },
];

export const COMFY_SAMPLERS = [
  'euler_ancestral',
  'euler',
  'dpmpp_2m',
  'dpmpp_2m_sde',
  'dpmpp_2s_ancestral',
  'dpmpp_sde',
  'uni_pc',
];

export const COMFY_SCHEDULERS = [
  'normal',
  'karras',
  'exponential',
  'sgm_uniform',
  'simple',
  'beta',
];

export const DEFAULT_NEGATIVE_PROMPT = [
  'nsfw, lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts,',
  'very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo,',
  'too many watermarks, negative space, blank page, bad anatomy, bad proportions, bad hands,',
  'extra fingers, missing fingers, fused fingers, too many fingers, fewer fingers, poorly drawn hands,',
  'bad feet, extra toes, missing toes, fused toes, poorly drawn feet, extra limbs, missing limbs,',
  'fused limbs, malformed limbs, disconnected limbs, blurry, out of focus, compression artifacts',
].join(' ');

export const QUICK_PATCH_CHIPS = [
  { label: '推近特写', text: '镜头推近至半身特写，强化面部情绪与光影细节' },
  { label: '微仰机位', text: '改为低角度微仰机位构图，增强空间纵深感' },
  { label: '浅笑凝视', text: '表情改为唇角微扬、眼神柔和凝视前方' },
  { label: '黄昏暖逆光', text: '光线改为黄昏暖金色逆光，发丝与肩线带柔光轮廓' },
  { label: '调整互动动作', text: '自然调整手部姿态与人物互动细节，画面更松弛生动' },
];

export const SHOT_PRESETS = [
  { value: '', label: '默认自适应' },
  { value: 'close-up portrait', label: '面部近景特写' },
  { value: 'upper body', label: '半身胸像' },
  { value: 'cowboy shot', label: '七分身牛仔景别' },
  { value: 'medium shot', label: '中景双人构图' },
  { value: 'full body', label: '全身全景' },
  { value: 'from below', label: '低角度仰拍' },
  { value: 'from above', label: '俯拍视角' },
  { value: 'over-the-shoulder', label: '过肩镜头' },
  { value: 'dutch angle', label: '斜角戏剧张力' },
];

export const USER_APPEARANCE_PREFS = [
  { value: 'auto', label: '跟随剧情自动判断' },
  { value: 'featured', label: '完整露脸同框' },
  { value: 'pov_ambient', label: '第一人称主观或局部入镜' },
  { value: 'hidden', label: '不入画' },
];

export function normalizePlayerFramePref(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'full_face' || s === 'featured') return 'featured';
  if (s === 'pov_partial' || s === 'pov_ambient') return 'pov_ambient';
  if (s === 'hidden' || s === 'none' || s === 'off') return 'hidden';
  return 'auto';
}

export const ENRICHMENT_LEVEL_OPTIONS = [
  { value: 'cinematic', label: '电影升维（默认推荐）' },
  { value: 'restrained', label: '克制还原（紧贴原文）' },
  { value: 'lavish', label: '华丽精绘（极致细节）' },
];

export const PROMPT_FORMAT_OPTIONS = [
  { value: 'mixed', label: 'V5 / V4.5 混合双轨（自然短句+Tag）' },
  { value: 'tags', label: '经典纯标签流（纯原子Tag）' },
];

export const REASONING_EFFORT_OPTIONS = [
  { value: 'auto', label: '跟随模型默认 (auto)' },
  { value: 'none', label: '关闭思考 · 极速 (none)' },
  { value: 'low', label: '低思考 · 快思 (low)' },
  { value: 'medium', label: '中思考 · 均衡 (medium)' },
  { value: 'high', label: '高思考 · 深度 (high)' },
];

export const SLOT_REASONING_EFFORT_OPTIONS = [
  { value: 'inherit', label: '跟随档案默认' },
  { value: 'auto', label: '模型默认 (auto)' },
  { value: 'none', label: '关闭思考 (none)' },
  { value: 'low', label: '低思考 (low)' },
  { value: 'medium', label: '中思考 (medium)' },
  { value: 'high', label: '高思考 (high)' },
];

export function normalizeReasoningEffort(raw, { allowInherit = false, fallback = 'auto' } = {}) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (allowInherit && s === 'inherit') return 'inherit';
  if (s === 'auto' || s === 'none' || s === 'low' || s === 'medium' || s === 'high') return s;
  const fb = String(fallback == null ? '' : fallback).trim().toLowerCase();
  if (allowInherit && fb === 'inherit') return 'inherit';
  if (fb === 'auto' || fb === 'none' || fb === 'low' || fb === 'medium' || fb === 'high') return fb;
  return allowInherit ? 'inherit' : 'auto';
}

export function formatReasoningEffortBadge(raw) {
  const norm = normalizeReasoningEffort(raw, { allowInherit: false, fallback: 'auto' });
  if (norm === 'none') return '思考: 关';
  if (norm === 'low') return '思考: 低';
  if (norm === 'medium') return '思考: 中';
  if (norm === 'high') return '思考: 高';
  return '';
}

export function resolveEffectiveReasoningEffort(cfg = {}, slotKey = '', profile = null, overrideEffort = undefined) {
  if (overrideEffort !== undefined && overrideEffort !== null && String(overrideEffort).trim() !== '') {
    const ov = normalizeReasoningEffort(overrideEffort, { allowInherit: true, fallback: 'inherit' });
    if (ov !== 'inherit') return ov;
  }
  const slotMap = cfg?.llm?.slotReasoningEffort && typeof cfg.llm.slotReasoningEffort === 'object'
    ? cfg.llm.slotReasoningEffort
    : {};
  const rawSlot = slotKey === 'writer'
    ? (slotMap.writer !== undefined ? slotMap.writer : slotMap.step1)
    : (slotKey === 'step1' ? (slotMap.step1 !== undefined ? slotMap.step1 : slotMap.writer) : slotMap[slotKey]);
  const slotVal = normalizeReasoningEffort(rawSlot, { allowInherit: true, fallback: 'inherit' });
  if (slotVal !== 'inherit') return slotVal;
  return normalizeReasoningEffort(profile?.reasoningEffort, { allowInherit: false, fallback: 'auto' });
}

export const LLM_PROVIDER_PRESETS = [
  {
    id: 'openai_compat',
    name: '通用 OpenAI 中转 / 聚合网关',
    protocol: 'openai',
    baseUrl: '',
    placeholderUrl: 'https://your-relay.example.com/v1',
    defaultModel: 'gpt-4.1-mini',
    recommendedModels: ['gpt-4.1-mini', 'deepseek-chat', 'claude-sonnet-4-20250514', 'gemini-2.5-flash'],
    noKey: false,
    supportsModels: true,
    description: '兼容 OpenAI 标准接口的第三方中转站或聚合网关',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    placeholderUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    recommendedModels: ['deepseek-chat', 'deepseek-reasoner'],
    noKey: false,
    supportsModels: true,
    description: 'DeepSeek 官方通道',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    placeholderUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct',
    recommendedModels: ['Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-32B'],
    noKey: false,
    supportsModels: true,
    description: '硅基流动高速托管平台',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    placeholderUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    recommendedModels: ['google/gemini-2.5-flash', 'google/gemini-2.5-pro', 'anthropic/claude-sonnet-4'],
    noKey: false,
    supportsModels: true,
    description: '全球多模型路由聚合网关',
  },
  {
    id: 'openai',
    name: 'OpenAI 官方',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    placeholderUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    recommendedModels: ['gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
    noKey: false,
    supportsModels: true,
    description: 'OpenAI 官方通道',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    recommendedModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    noKey: false,
    supportsModels: true,
    description: 'Google Gemini OpenAI 兼容或原生通道',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    placeholderUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    recommendedModels: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-20250219', 'claude-3-5-haiku-20241022'],
    noKey: false,
    supportsModels: true,
    description: 'Anthropic 官方消息接口',
  },
  {
    id: 'volc_ark',
    name: '火山方舟 / 豆包',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    placeholderUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    recommendedModels: ['doubao-1-5-pro-32k-250115', 'deepseek-v3-250324'],
    noKey: false,
    supportsModels: true,
    description: '火山方舟大模型通道',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    placeholderUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5-air',
    recommendedModels: ['glm-4.5-air', 'glm-4.5', 'glm-4-plus'],
    noKey: false,
    supportsModels: true,
    description: '智谱开放平台',
  },
  {
    id: 'kimi',
    name: '月之暗面 Kimi',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    placeholderUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    recommendedModels: ['kimi-k2-0711-preview', 'moonshot-v1-32k'],
    noKey: false,
    supportsModels: true,
    description: 'Moonshot Kimi 官方接口',
  },
  {
    id: 'dashscope',
    name: '阿里百炼通义',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    placeholderUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    recommendedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
    noKey: false,
    supportsModels: true,
    description: '阿里云百炼通义千问通道',
  },
  {
    id: 'groq',
    name: 'Groq 极速',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    placeholderUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    recommendedModels: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    noKey: false,
    supportsModels: true,
    description: 'Groq 超低延迟推理接口',
  },
  {
    id: 'grok',
    name: 'xAI Grok',
    protocol: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    placeholderUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-3-mini',
    recommendedModels: ['grok-3-mini', 'grok-3'],
    noKey: false,
    supportsModels: true,
    description: 'xAI 官方接口',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    placeholderUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    recommendedModels: ['mistral-small-latest', 'mistral-large-latest'],
    noKey: false,
    supportsModels: true,
    description: 'Mistral 官方通道',
  },
  {
    id: 'together',
    name: 'Together AI',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    placeholderUrl: 'https://api.together.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    recommendedModels: ['meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    noKey: false,
    supportsModels: true,
    description: 'Together AI 开源模型推理',
  },
  {
    id: 'ollama',
    name: '本地 Ollama / LM Studio',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    placeholderUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    recommendedModels: ['qwen2.5:7b', 'qwen3:8b', 'llama3.1:8b'],
    noKey: true,
    supportsModels: true,
    description: '本机及局域网免密钥服务',
  },
];

export const CHARACTER_SCOPE_OPTIONS = [
  { value: 'all', label: '不限（人物与空境皆可）' },
  { value: 'characters_only', label: '仅有人物登场时' },
  { value: 'female_only', label: '仅含女性角色登场时' },
  { value: 'male_only', label: '仅含男性角色登场时' },
  { value: 'wb_enabled_solo', label: '仅限世界书已勾选角色（纯净立绘）' },
  { value: 'wb_enabled_focus', label: '以世界书已勾选角色为主角（允许同框配角）' },
];

export const GENERAL_CHARACTER_SCOPES = new Set([
  'all',
  'characters_only',
  'female_only',
  'male_only',
]);

export const WB_CHARACTER_SCOPES = new Set([
  'wb_enabled_solo',
  'wb_enabled_focus',
]);

export function normalizeCharacterScope(raw, fallback = 'all') {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (s === 'characters_only') return 'characters_only';
  if (s === 'female_only' || s === 'female_present') return 'female_only';
  if (s === 'male_only' || s === 'male_present') return 'male_only';
  if (s === 'wb_enabled_solo') return 'wb_enabled_solo';
  if (s === 'wb_enabled_focus') return 'wb_enabled_focus';
  if (s === 'all') return 'all';
  return fallback;
}

export function normalizeGeneralCharacterScope(raw, fallback = 'all') {
  const norm = normalizeCharacterScope(raw, fallback);
  return GENERAL_CHARACTER_SCOPES.has(norm) ? norm : fallback;
}

export function normalizeWbCharacterScope(raw, fallback = 'wb_enabled_solo') {
  const norm = normalizeCharacterScope(raw, fallback);
  return WB_CHARACTER_SCOPES.has(norm) ? norm : fallback;
}

export function isWbCharacterScope(raw) {
  return WB_CHARACTER_SCOPES.has(normalizeCharacterScope(raw, 'all'));
}

export function normalizeMaxFrames(raw, fallback = 1) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(4, Math.round(n)));
}

export const DEFAULT_LOCAL_PREFS = {
  autoIllustrate: false,
  allowCardAutoSlots: true,
  showFloatingDock: true,
  themeMode: 'auto', // 'auto' | 'light' | 'dark'
  insertPosition: 'anchor', // 'anchor' | 'bottom'
  characterScope: 'all', // 'all' | 'characters_only' | 'female_only' | 'male_only' | 'wb_enabled_solo' | 'wb_enabled_focus'
  prevGeneralCharacterScope: 'all',
  prevWbCharacterScope: 'wb_enabled_solo',
  pauseMode: 'none', // 'none' | 'after_step2' | 'after_step3'
  maxFrames: 1,
  contextFloors: 4,
  enrichmentLevel: 'cinematic', // 'cinematic' | 'restrained' | 'lavish'
  promptFormat: 'mixed', // 'mixed' | 'tags'
  engineOverride: '', // '' | 'nai' | 'comfyui'
  chainOverride: '',
  resolutionMode: 'auto',
  sizeMode: 'auto',
  customWidth: 832,
  customHeight: 1216,
  dismissedUpdateVersion: '',
};

export function getCtx() {
  if (typeof window === 'undefined') return null;
  return window.SillyTavern?.getContext?.() || null;
}

export function getHostMvuObj() {
  try {
    if (typeof window === 'undefined') return null;
    if (window.Mvu) return window.Mvu;
    if (window.parent && window.parent !== window && window.parent.Mvu) return window.parent.Mvu;
  } catch {
    /* ignore */
  }
  return null;
}

export function getHostTavernHelperObj() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.TavernHelper) return globalThis.TavernHelper;
    if (typeof window === 'undefined') return null;
    if (window.TavernHelper) return window.TavernHelper;
    if (window.parent && window.parent !== window && window.parent.TavernHelper) return window.parent.TavernHelper;
    if (window.top && window.top !== window && window.top.TavernHelper) return window.top.TavernHelper;
  } catch {
    /* ignore */
  }
  return null;
}

export const AUTO_ANON_SLOT_PREFIX = 'slot__auto_';

export function isFloorDefaultSlotGroupId(slotOrId) {
  if (slotOrId && typeof slotOrId === 'object') {
    if (slotOrId.slotKind === 'named' || slotOrId.isDefaultSlot === false) return false;
    if (slotOrId.slotKind === 'default' || slotOrId.isDefaultSlot === true) return true;
    if (slotOrId.legacySource === 'legacy_fd') return true;
    const rawId = String(slotOrId.slotGroupId || slotOrId.id || '').trim();
    return isFloorDefaultSlotGroupId(rawId);
  }
  const gid = String(slotOrId || '').trim();
  if (!gid || gid === 'slot_main') return true;
  if (/^slot__auto_/i.test(gid)) return true;
  // 兼容旧版自动生成的合成时间戳匿名槽 (slot_<timestamp>_<idx>_<rand>) 与 legacy_fd_ 派生 ID
  if (/^slot_\d{10,}_\d+_[a-z0-9]+$/i.test(gid)) return true;
  if (/^legacy_fd_/i.test(gid)) return true;
  return false;
}

export function slotMatchesGroupId(slot, targetSlotGroupId) {
  const actual = String(slot?.slotGroupId || '').trim();
  const target = String(targetSlotGroupId || '').trim();
  if (target === '' || target === 'slot_main') {
    if (actual === '') return true;
    return isFloorDefaultSlotGroupId(slot && typeof slot === 'object' ? slot : actual);
  }
  return actual === target;
}

const SLOT_RATIO_PRESETS = Object.freeze({
  portrait: { sizeModeOverride: 'portrait', widthOverride: 832, heightOverride: 1216, aspectCss: '832 / 1216', label: '竖屏 2:3' },
  landscape: { sizeModeOverride: 'landscape', widthOverride: 1216, heightOverride: 832, aspectCss: '1216 / 832', label: '横屏 3:2' },
  wide: { sizeModeOverride: 'custom', widthOverride: 1280, heightOverride: 768, aspectCss: '1280 / 768', label: '宽屏 16:9' },
  tall: { sizeModeOverride: 'custom', widthOverride: 768, heightOverride: 1280, aspectCss: '768 / 1280', label: '竖长屏 9:16' },
  square: { sizeModeOverride: 'square', widthOverride: 1024, heightOverride: 1024, aspectCss: '1 / 1', label: '方图 1:1' },
});

const SLOT_RATIO_ALIAS_MAP = Object.freeze({
  portrait: 'portrait',
  '2:3': 'portrait',
  '3:4': 'portrait',
  vertical: 'portrait',
  竖屏: 'portrait',
  竖图: 'portrait',
  landscape: 'landscape',
  '3:2': 'landscape',
  '4:3': 'landscape',
  horizontal: 'landscape',
  横屏: 'landscape',
  横图: 'landscape',
  '16:9': 'wide',
  wide: 'wide',
  宽屏: 'wide',
  '9:16': 'tall',
  square: 'square',
  '1:1': 'square',
  方图: 'square',
  头像: 'square',
});

export function resolveSlotRatioPreset(rawRatio) {
  const raw = String(rawRatio ?? '').trim();
  if (!raw) return null;
  const presetKey = SLOT_RATIO_ALIAS_MAP[raw.toLowerCase()];
  if (presetKey && SLOT_RATIO_PRESETS[presetKey]) {
    return { ...SLOT_RATIO_PRESETS[presetKey] };
  }
  const dimMatch = raw.match(/^(\d+)\s*[xX*×]\s*(\d+)$/);
  if (dimMatch) {
    const clampSnap64 = (n) => Math.min(2048, Math.max(256, Math.round(n / 64) * 64));
    const rawW = Number(dimMatch[1]);
    const rawH = Number(dimMatch[2]);
    if (Number.isFinite(rawW) && Number.isFinite(rawH) && rawW > 0 && rawH > 0) {
      const w = clampSnap64(rawW);
      const h = clampSnap64(rawH);
      return {
        sizeModeOverride: 'custom',
        widthOverride: w,
        heightOverride: h,
        aspectCss: `${w} / ${h}`,
        label: `${w}×${h}`,
      };
    }
  }
  return null;
}

const SLOT_TEXT_SKIP_SELECTOR = 'script, style, .cf-illust-host, [data-cf-slot], [data-cf-slot-portal], [data-cf-trigger]';

function extractVisibleSlotText(node, rootNode) {
  if (!node) return '';
  if (node.nodeType === 3 || node.nodeType === 4) {
    return String(node.nodeValue ?? node.textContent ?? '');
  }
  if (node.nodeType !== 1) return '';
  if (node !== rootNode && typeof node.matches === 'function' && node.matches(SLOT_TEXT_SKIP_SELECTOR)) {
    return '';
  }
  if (node === rootNode && typeof node.matches === 'function' && node.matches('script, style, .cf-illust-host, [data-cf-trigger]')) {
    return '';
  }
  const childNodes = node.childNodes;
  if (childNodes && childNodes.length > 0) {
    const parts = [];
    for (const ch of childNodes) {
      const t = extractVisibleSlotText(ch, rootNode);
      if (t) parts.push(t);
    }
    return parts.join(' ');
  }
  const kids = Array.isArray(node.children) ? node.children : (node.children ? Array.from(node.children) : []);
  const ownText = typeof node._textContent === 'string'
    ? node._textContent
    : (kids.length === 0 ? String(node.textContent || '') : '');
  const parts = ownText ? [ownText] : [];
  for (const ch of kids) {
    const t = extractVisibleSlotText(ch, rootNode);
    if (t) parts.push(t);
  }
  return parts.join(' ');
}

export function parseDeclarativeSlotOptions(el, { mesTextEl = null, autoIndex = 1 } = {}) {
  if (!el || typeof el.hasAttribute !== 'function') return null;
  const hasNewAttr = Boolean(el.hasAttribute('data-cf-slot'));
  const hasLegacyAttr = Boolean(el.hasAttribute('data-cf-slot-portal'));
  const rawNew = hasNewAttr ? String(el.getAttribute('data-cf-slot') ?? '').trim() : '';
  const rawLegacy = hasLegacyAttr ? String(el.getAttribute('data-cf-slot-portal') ?? '').trim() : '';
  const slotGroupId = rawNew || rawLegacy || (hasNewAttr ? `slot_auto_${Math.max(1, Number(autoIndex) || 1)}` : '');

  const rawPlaceholder = String(el.getAttribute('data-cf-placeholder') || '').trim().toLowerCase();
  const rawUi = String(el.getAttribute('data-cf-ui') || '').trim().toLowerCase();
  const validUiMode = (rawUi === 'compact' || rawUi === 'frameless' || rawUi === 'full') ? rawUi : '';

  let placeholderMode;
  let uiMode;
  if (!hasNewAttr && hasLegacyAttr) {
    placeholderMode = rawPlaceholder === 'auto' ? 'auto' : 'none';
    uiMode = validUiMode || 'full';
  } else if (hasNewAttr) {
    placeholderMode = (rawPlaceholder === 'none' || rawPlaceholder === 'off' || rawPlaceholder === 'false') ? 'none' : 'auto';
    uiMode = validUiMode || 'compact';
  } else {
    placeholderMode = rawPlaceholder === 'auto' ? 'auto' : 'none';
    uiMode = validUiMode || 'compact';
  }

  let targetTextOverride = String(el.getAttribute('data-cf-text') || '').trim();
  if (!targetTextOverride) {
    const rawFrom = String(el.getAttribute('data-cf-text-from') || '').trim();
    const scopeRoot = mesTextEl || el.closest?.('.mes_text') || null;
    if (rawFrom && scopeRoot) {
      let found = null;
      try {
        if (rawFrom.startsWith('closest:')) {
          const sel = rawFrom.slice('closest:'.length).trim();
          const hit = sel ? (el.closest?.(sel) || null) : null;
          if (hit && scopeRoot.contains?.(hit)) {
            found = hit;
          }
        } else {
          found = scopeRoot.querySelector?.(rawFrom) || null;
        }
      } catch {
        found = null;
      }
      if (found) {
        targetTextOverride = extractVisibleSlotText(found, found)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 2400);
      }
    }
  }

  const userDemand = String(el.getAttribute('data-cf-demand') || '').trim();
  const ratioPreset = resolveSlotRatioPreset(el.getAttribute('data-cf-ratio') || '');
  const rawScope = String(el.getAttribute('data-cf-scope') || '').trim();
  const characterScopeOverride = rawScope ? normalizeCharacterScope(rawScope, '') : '';
  const autoDraw = Boolean(
    el.hasAttribute('data-cf-auto')
    && !['false', '0', 'off', 'no'].includes(String(el.getAttribute('data-cf-auto') || '').trim().toLowerCase()),
  );
  const label = String(el.getAttribute('data-cf-label') || '').trim() || '点击生成插图';

  return {
    slotGroupId,
    hasNewAttr,
    hasLegacyAttr,
    placeholderMode,
    uiMode,
    targetTextOverride,
    userDemand,
    ratioPreset,
    characterScopeOverride,
    autoDraw,
    label,
  };
}

export function isHostMvuExtraAnalysisRunning() {
  try {
    if (typeof window === 'undefined') return false;
    return Boolean(
      window.Mvu?.isDuringExtraAnalysis?.()
      || (window.parent && window.parent !== window && window.parent.Mvu?.isDuringExtraAnalysis?.()),
    );
  } catch {
    return false;
  }
}

export function isHostMvuExtraAnalysisConfigured(ctx = getCtx()) {
  try {
    if (isHostMvuExtraAnalysisRunning()) return true;
    const disabled = Array.isArray(ctx?.extensionSettings?.disabledExtensions)
      ? ctx.extensionSettings.disabledExtensions
      : [];
    const jsSlashDisabled = disabled.some((ext) => /js[-_]?slash[-_]?runner/i.test(String(ext || '')));
    if (jsSlashDisabled) return false;

    const mvuSettings = ctx?.extensionSettings?.mvu_settings;
    if (mvuSettings && typeof mvuSettings === 'object') {
      if (mvuSettings['更新方式'] !== undefined) {
        return mvuSettings['更新方式'] === '额外模型解析'
          && mvuSettings['额外模型解析配置']?.['启用自动请求'] !== false;
      }
      if (mvuSettings['额外模型解析配置']?.['启用自动请求'] === false) {
        return false;
      }
    }
    return Boolean(getHostMvuObj());
  } catch {
    return false;
  }
}

function subscribeHostMvuEvent(evtName, handler) {
  if (!evtName || typeof handler !== 'function') return () => {};
  const cleanups = [];
  const ctx = getCtx();
  if (ctx?.eventSource && typeof ctx.eventSource.on === 'function') {
    ctx.eventSource.on(evtName, handler);
    cleanups.push(() => {
      if (typeof ctx.eventSource.removeListener === 'function') {
        ctx.eventSource.removeListener(evtName, handler);
      } else if (typeof ctx.eventSource.off === 'function') {
        ctx.eventSource.off(evtName, handler);
      }
    });
  }
  const th = getHostTavernHelperObj();
  if (th && typeof th.eventOn === 'function') {
    try {
      const ret = th.eventOn(evtName, handler);
      cleanups.push(() => {
        if (ret && typeof ret.stop === 'function') ret.stop();
        else if (typeof th.eventRemoveListener === 'function') th.eventRemoveListener(evtName, handler);
        else if (typeof th.eventOff === 'function') th.eventOff(evtName, handler);
      });
    } catch {
      /* ignore */
    }
  }
  return () => {
    for (const fn of cleanups) {
      try { fn(); } catch { /* ignore */ }
    }
  };
}

async function sleepWithAbort(ms, shouldAbort = null) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay <= 0) {
    return !(typeof shouldAbort === 'function' && shouldAbort());
  }
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let abortPoll = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (abortPoll) clearInterval(abortPoll);
      resolve(ok);
    };
    if (typeof shouldAbort === 'function') {
      if (shouldAbort()) {
        finish(false);
        return;
      }
      abortPoll = setInterval(() => {
        if (shouldAbort()) finish(false);
      }, 25);
    }
    timer = setTimeout(() => {
      finish(!(typeof shouldAbort === 'function' && shouldAbort()));
    }, delay);
  });
}

export async function waitForHostMvuExtraAnalysisSettled({ maxWaitMs = 90000, shouldAbort = null } = {}) {
  if (typeof shouldAbort === 'function' && shouldAbort()) {
    return { settled: false, aborted: true, reason: 'aborted' };
  }
  if (!isHostMvuExtraAnalysisRunning()) {
    return { settled: true, reason: 'already_idle' };
  }
  return new Promise((resolve) => {
    let done = false;
    let pollTimer = null;
    let maxTimer = null;
    let retryTimer = null;
    const cleanups = [];

    const finish = (result) => {
      if (done) return;
      done = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      for (const fn of cleanups) {
        try { fn(); } catch { /* ignore */ }
      }
      cleanups.length = 0;
      resolve(result);
    };

    const checkNow = (viaEvent = false) => {
      if (done) return;
      if (typeof shouldAbort === 'function' && shouldAbort()) {
        finish({ settled: false, aborted: true, reason: 'aborted' });
        return;
      }
      if (!isHostMvuExtraAnalysisRunning()) {
        finish({ settled: true, reason: viaEvent ? 'variable_update_ended' : 'poll_settled' });
      }
    };

    const mvu = getHostMvuObj();
    const evtName = mvu?.events?.VARIABLE_UPDATE_ENDED;
    if (evtName) {
      const onEnded = () => {
        if (done) return;
        if (typeof shouldAbort === 'function' && shouldAbort()) {
          finish({ settled: false, aborted: true, reason: 'aborted' });
          return;
        }
        if (!isHostMvuExtraAnalysisRunning()) {
          finish({ settled: true, reason: 'variable_update_ended' });
        } else {
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => checkNow(true), 20);
        }
      };

      cleanups.push(subscribeHostMvuEvent(evtName, onEnded));
    }

    pollTimer = setInterval(() => checkNow(false), 200);
    maxTimer = setTimeout(() => {
      if (done) return;
      if (!isHostMvuExtraAnalysisRunning()) {
        finish({ settled: true, reason: 'timeout_but_idle' });
      } else {
        finish({ settled: false, timedOut: true, reason: 'max_wait_timeout' });
      }
    }, Math.max(200, Number(maxWaitMs) || 90000));
  });
}

export async function waitForHostMvuBeforeAutoDraw({
  startupGraceMs = undefined,
  pollIntervalMs = 70,
  settleDelayMs = 60,
  maxWaitMs = 90000,
  shouldAbort = null,
} = {}) {
  const checkAbort = () => Boolean(typeof shouldAbort === 'function' && shouldAbort());
  if (checkAbort()) {
    return { settled: false, aborted: true, reason: 'aborted' };
  }

  const ctx = getCtx();
  if (!isHostMvuExtraAnalysisConfigured(ctx)) {
    return { settled: true, reason: 'mvu_not_configured' };
  }

  const totalBudgetMs = Math.max(200, Number(maxWaitMs) || 90000);
  const startedAt = Date.now();
  const settleWait = Math.max(0, Number(settleDelayMs) || 0);

  if (isHostMvuExtraAnalysisRunning()) {
    const res = await waitForHostMvuExtraAnalysisSettled({
      maxWaitMs: totalBudgetMs,
      shouldAbort,
    });
    if (!res.settled) return res;
    if (settleWait > 0) {
      const ok = await sleepWithAbort(settleWait, shouldAbort);
      if (!ok) return { settled: false, aborted: true, reason: 'aborted' };
    }
    return { settled: true, reason: res.reason || 'settled' };
  }

  const mvu = getHostMvuObj();
  const explicitExtraMode = ctx?.extensionSettings?.mvu_settings?.['更新方式'] === '额外模型解析';
  const defaultGraceMs = explicitExtraMode
    ? 900
    : (mvu?.events?.VARIABLE_UPDATE_STARTED ? 500 : 120);
  const graceMs = Math.max(0, Number(startupGraceMs ?? defaultGraceMs) || 0);
  const intervalMs = Math.min(200, Math.max(25, Number(pollIntervalMs) || 70));

  const graceResult = await new Promise((resolve) => {
    let done = false;
    let sawStarted = false;
    let pollTimer = null;
    let graceTimer = null;
    let maxTimer = null;
    const cleanups = [];

    const finish = (result) => {
      if (done) return;
      done = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
      for (const fn of cleanups) {
        try { fn(); } catch { /* ignore */ }
      }
      cleanups.length = 0;
      resolve(result);
    };

    const checkState = () => {
      if (done) return;
      if (checkAbort()) {
        finish({ status: 'aborted' });
        return;
      }
      if (isHostMvuExtraAnalysisRunning()) {
        finish({ status: 'running' });
      }
    };

    const startedEvt = mvu?.events?.VARIABLE_UPDATE_STARTED;
    const endedEvt = mvu?.events?.VARIABLE_UPDATE_ENDED;

    if (startedEvt) {
      cleanups.push(subscribeHostMvuEvent(startedEvt, () => {
        if (done) return;
        if (checkAbort()) {
          finish({ status: 'aborted' });
          return;
        }
        sawStarted = true;
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        if (isHostMvuExtraAnalysisRunning()) {
          finish({ status: 'running' });
        }
      }));
    }

    if (endedEvt) {
      cleanups.push(subscribeHostMvuEvent(endedEvt, () => {
        if (done) return;
        if (checkAbort()) {
          finish({ status: 'aborted' });
          return;
        }
        if (!isHostMvuExtraAnalysisRunning()) {
          finish({ status: 'ended' });
        } else {
          finish({ status: 'running' });
        }
      }));
    }

    pollTimer = setInterval(checkState, intervalMs);
    graceTimer = setTimeout(() => {
      if (done) return;
      if (checkAbort()) {
        finish({ status: 'aborted' });
      } else if (isHostMvuExtraAnalysisRunning()) {
        finish({ status: 'running' });
      } else if (!sawStarted) {
        finish({ status: 'grace_idle' });
      }
    }, graceMs);
    maxTimer = setTimeout(() => {
      if (done) return;
      if (checkAbort()) {
        finish({ status: 'aborted' });
      } else if (isHostMvuExtraAnalysisRunning()) {
        finish({ status: 'running' });
      } else {
        finish({ status: 'max_timeout' });
      }
    }, totalBudgetMs);
  });

  if (graceResult.status === 'aborted') {
    return { settled: false, aborted: true, reason: 'aborted' };
  }
  if (graceResult.status === 'grace_idle') {
    return { settled: true, reason: 'grace_window_idle' };
  }
  if (graceResult.status === 'ended') {
    if (settleWait > 0) {
      const ok = await sleepWithAbort(settleWait, shouldAbort);
      if (!ok) return { settled: false, aborted: true, reason: 'aborted' };
    }
    return { settled: true, reason: 'variable_update_ended' };
  }
  if (graceResult.status === 'max_timeout') {
    return { settled: false, timedOut: true, reason: 'max_wait_timeout' };
  }

  const elapsed = Date.now() - startedAt;
  const remainingMs = Math.max(200, totalBudgetMs - elapsed);
  const res = await waitForHostMvuExtraAnalysisSettled({
    maxWaitMs: remainingMs,
    shouldAbort,
  });
  if (!res.settled) return res;
  if (settleWait > 0) {
    const ok = await sleepWithAbort(settleWait, shouldAbort);
    if (!ok) return { settled: false, aborted: true, reason: 'aborted' };
  }
  return { settled: true, reason: res.reason || 'settled' };
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[a-z0-9+/=\s]+$/i;
const SAFE_RELATIVE_IMG_RE = /^(?:\.\/)?(?:api\/plugins\/cineframe\/|user\/images\/)/i;

/**
 * 图片 URL 协议白名单校验：仅放行站内相对路径、http(s)、同源 blob 及安全栅格 base64 图片
 */
export function safeImageUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  if (SAFE_RASTER_DATA_URL_RE.test(s)) return s;
  if (/[\u0000-\u001f\u007f]/.test(s)) return '';
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) {
    return s;
  }
  if (SAFE_RELATIVE_IMG_RE.test(s)) {
    return s;
  }
  if (/^blob:/i.test(s)) {
    try {
      const pageOrigin = typeof window !== 'undefined' ? window.location?.origin : '';
      if (!pageOrigin || pageOrigin === 'null') return '';
      const outer = new URL(s);
      const inner = new URL(s.slice(5));
      if (inner.origin === pageOrigin && (outer.origin === pageOrigin || outer.origin === 'null')) {
        return s;
      }
    } catch {
      return '';
    }
    return '';
  }
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return s;
      }
    } catch {
      return '';
    }
  }
  return '';
}

function parseOpaqueRgbColor(bg) {
  if (!bg || bg === 'transparent') return null;
  const m = bg.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i);
  if (!m) return null;
  let alpha = 1;
  if (m[4] !== undefined) {
    alpha = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
    if (!Number.isFinite(alpha)) alpha = 1;
  }
  if (alpha < 0.1) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

export function resolveEffectiveTheme(themeMode = 'auto') {
  if (themeMode === 'light' || themeMode === 'dark') return themeMode;
  try {
    let el = typeof document !== 'undefined' ? document.body : null;
    while (el) {
      const bg = getComputedStyle(el).backgroundColor || '';
      const parsed = parseOpaqueRgbColor(bg);
      if (parsed) {
        const lum = 0.2126 * parsed.r + 0.7152 * parsed.g + 0.0722 * parsed.b;
        return lum < 135 ? 'dark' : 'light';
      }
      if (el === document.documentElement) break;
      el = el.parentElement || document.documentElement;
    }
  } catch {
    /* ignore */
  }
  if (typeof window !== 'undefined' && window.matchMedia) {
    if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    if (window.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
  }
  return 'dark';
}

let themeSwitchSeq = 0;

/**
 * 原子切换主题：仅当目标宿主实际生效主题变化时才打过渡禁用标记并批量写入 data-theme，
 * 强制同步样式计算后通过双层 rAF 恢复正常交互过渡，彻底消除底板与子控件错拍闪屏。
 */
export function applyAtomicTheme(nextTheme, hosts = []) {
  const targetTheme = nextTheme === 'dark' ? 'dark' : 'light';
  const rawList = Array.isArray(hosts) ? hosts : [hosts];
  const changedHosts = [];
  const seen = new Set();
  for (const h of rawList) {
    if (!h || typeof h.getAttribute !== 'function' || seen.has(h)) continue;
    seen.add(h);
    if (h.getAttribute('data-theme') !== targetTheme) {
      changedHosts.push(h);
    }
  }
  if (changedHosts.length === 0) return false;

  const seq = ++themeSwitchSeq;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  if (docEl) docEl.setAttribute('data-cf-theme-switching', '1');
  for (const h of changedHosts) {
    h.setAttribute('data-theme-switching', '1');
  }
  for (const h of changedHosts) {
    h.setAttribute('data-theme', targetTheme);
  }
  for (const h of changedHosts) {
    void h.offsetWidth;
  }
  if (docEl) void docEl.offsetWidth;

  const cleanup = () => {
    if (seq !== themeSwitchSeq) return;
    for (const h of changedHosts) {
      h.removeAttribute('data-theme-switching');
    }
    if (docEl) docEl.removeAttribute('data-cf-theme-switching');
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(cleanup);
    });
  } else {
    cleanup();
  }
  return true;
}

function resolveDefaultApiTimeoutMs(subPath) {
  const pathOnly = String(subPath || '').split('?')[0];
  if (/^\/jobs\/run(?:\/|$)/.test(pathOnly)) {
    return 900000;
  }
  if (/^\/(?:worldbooks\/writer(?:\/|$)|gallery\/prune|comfy\/inspect|worldbooks\/import)(?:\/|$)/.test(pathOnly)) {
    return 260000;
  }
  if (/^\/(?:llm\/test|llm\/models|nai\/test)(?:\/|$)/.test(pathOnly)) {
    return 25000;
  }
  return 45000;
}

let runtimeMode = 'unknown'; // 'unknown' | 'server' | 'standalone'
let runtimeDetectPromise = null;
let cachedServerBootstrap = null;
let runtimeVersionMismatch = null; // { clientVersion, serverVersion } | null
let localBackendModPromise = null;
let loadedLocalBackendMod = null;

export function parseSemver(raw) {
  const clean = String(raw || '').trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
    raw: clean,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

export function getRuntimeMode() {
  return runtimeMode;
}

export function getRuntimeVersionMismatch() {
  return runtimeVersionMismatch ? { ...runtimeVersionMismatch } : null;
}

export function resetRuntimeModeForTests() {
  runtimeMode = 'unknown';
  runtimeDetectPromise = null;
  cachedServerBootstrap = null;
  runtimeVersionMismatch = null;
  loadedLocalBackendMod?.resetLocalBackendForTests?.();
  loadedLocalBackendMod = null;
  localBackendModPromise = null;
}

async function loadLocalBackendModule() {
  if (!localBackendModPromise) {
    localBackendModPromise = import('./local-backend.js?v=2.1.7').then(async (mod) => {
      loadedLocalBackendMod = mod;
      await mod.initLocalBackend();
      return mod;
    });
  }
  return localBackendModPromise;
}

export async function subscribeRuntimeLocalEvents(listener) {
  const mod = await loadLocalBackendModule();
  return mod.subscribeLocalEvents(listener);
}

export async function ensureRuntimeMode() {
  if (runtimeMode !== 'unknown') return runtimeMode;
  if (runtimeDetectPromise) return runtimeDetectPromise;

  runtimeDetectPromise = (async () => {
    if (typeof window !== 'undefined' && window.__CINEFRAME_FORCE_STANDALONE__ === true) {
      runtimeMode = 'standalone';
      await loadLocalBackendModule();
      return runtimeMode;
    }

    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
    try {
      const res = await fetch(`${API_BASE}/bootstrap`, {
        method: 'GET',
        credentials: 'same-origin',
        signal: ctrl?.signal,
      });
      if (res.ok) {
        const ct = res.headers?.get?.('content-type') || '';
        const text = await res.text().catch(() => '');
        let parsed = null;
        if (ct.includes('application/json') || text.trim().startsWith('{')) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
        }
        if (parsed && typeof parsed === 'object' && (parsed.ok === true || Boolean(parsed.config))) {
          const srvVer = String(parsed.serverVersion || parsed.plugin?.version || '').trim();
          if (srvVer && parseSemver(srvVer) && parseSemver(CLIENT_VERSION) && compareSemver(CLIENT_VERSION, srvVer) > 0) {
            runtimeVersionMismatch = {
              clientVersion: CLIENT_VERSION,
              serverVersion: srvVer,
            };
            console.warn(
              `[CineFrame] 前端版本 (v${CLIENT_VERSION}) 高于服务端插件版本 (v${srvVer})，已自动切换至直装新核运行，请同步更新服务端插件 plugins/cineframe。`,
            );
          } else {
            runtimeVersionMismatch = null;
            cachedServerBootstrap = parsed;
            runtimeMode = 'server';
            return runtimeMode;
          }
        }
      }
    } catch {
      // 插件端点不可达、404 或 HTML 回退均无缝切换纯前端直装模式
    } finally {
      if (timer) clearTimeout(timer);
    }

    runtimeMode = 'standalone';
    await loadLocalBackendModule();
    return runtimeMode;
  })();

  try {
    return await runtimeDetectPromise;
  } finally {
    runtimeDetectPromise = null;
  }
}

export async function apiFetch(subPath, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const mode = await ensureRuntimeMode();

  if (mode === 'server' && method === 'GET' && subPath === '/bootstrap' && cachedServerBootstrap) {
    const bootData = cachedServerBootstrap;
    cachedServerBootstrap = null;
    return bootData;
  }

  let effectiveTimeoutMs = 0;
  if (opts.timeoutMs === 0 || opts.timeoutMs === false || opts.timeoutMs === Infinity) {
    effectiveTimeoutMs = 0;
  } else if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
    effectiveTimeoutMs = opts.timeoutMs;
  } else if (!opts.signal) {
    effectiveTimeoutMs = resolveDefaultApiTimeoutMs(subPath);
  }

  let timeoutCtrl = null;
  let timeoutTimer = null;
  let cleanupSignalListeners = null;

  if (effectiveTimeoutMs > 0) {
    timeoutCtrl = new AbortController();
    timeoutTimer = setTimeout(() => {
      const timeoutErr = typeof DOMException !== 'undefined'
        ? new DOMException(`请求超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`, 'TimeoutError')
        : Object.assign(new Error(`请求超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`), { name: 'TimeoutError' });
      timeoutCtrl.abort(timeoutErr);
    }, effectiveTimeoutMs);
  }

  let combinedSignal = undefined;
  if (opts.signal && timeoutCtrl) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      combinedSignal = AbortSignal.any([opts.signal, timeoutCtrl.signal]);
    } else {
      const combinedCtrl = new AbortController();
      const onExtAbort = () => combinedCtrl.abort(opts.signal.reason);
      const onTimeoutAbort = () => combinedCtrl.abort(timeoutCtrl.signal.reason);
      if (opts.signal.aborted) {
        onExtAbort();
      } else if (timeoutCtrl.signal.aborted) {
        onTimeoutAbort();
      } else {
        opts.signal.addEventListener('abort', onExtAbort, { once: true });
        timeoutCtrl.signal.addEventListener('abort', onTimeoutAbort, { once: true });
        cleanupSignalListeners = () => {
          opts.signal.removeEventListener('abort', onExtAbort);
          timeoutCtrl.signal.removeEventListener('abort', onTimeoutAbort);
        };
      }
      combinedSignal = combinedCtrl.signal;
    }
  } else if (opts.signal) {
    combinedSignal = opts.signal;
  } else if (timeoutCtrl) {
    combinedSignal = timeoutCtrl.signal;
  }

  const attachErrorJobPayload = (err, src) => {
    if (!err || !src || typeof src !== 'object') return err;
    const imgs = Array.isArray(src.images)
      ? src.images
      : (Array.isArray(src.details?.images)
        ? src.details.images
        : (Array.isArray(src.data?.images) ? src.data.images : null));
    const jobObj = src.job ?? src.details?.job ?? src.data?.job ?? null;
    const jId = src.jobId ?? src.details?.jobId ?? src.data?.jobId ?? jobObj?.id ?? '';
    if (imgs) err.images = imgs;
    if (jobObj) err.job = jobObj;
    if (jId) err.jobId = jId;
    return err;
  };

  const assignTimeoutContext = (timeoutErr, origErr) => {
    if (!origErr || typeof origErr !== 'object') return timeoutErr;
    if (origErr.name !== 'AbortError') {
      if (origErr.status !== undefined) timeoutErr.status = origErr.status;
      if (origErr.details !== undefined) timeoutErr.details = origErr.details;
      attachErrorJobPayload(timeoutErr, origErr);
      timeoutErr.cause = origErr;
    }
    return timeoutErr;
  };

  if (mode === 'standalone') {
    try {
      const backend = await loadLocalBackendModule();
      const data = await backend.dispatchApiRequest(subPath, {
        method,
        body: opts.body,
        signal: combinedSignal,
      });
      if (data?.ok === false) {
        const err = new Error(data?.error || data?.message || '请求失败');
        err.status = data?.status || 400;
        err.code = data?.code || 'API_ERROR';
        err.details = data?.details || null;
        attachErrorJobPayload(err, data);
        throw err;
      }
      return data;
    } catch (err) {
      if (timeoutCtrl?.signal?.aborted && !opts.signal?.aborted) {
        const timeoutErr = new Error(`请求超时 (${Math.round(effectiveTimeoutMs / 1000)}s): ${subPath}`);
        timeoutErr.name = 'TimeoutError';
        timeoutErr.code = 'TIMEOUT';
        throw assignTimeoutContext(timeoutErr, err);
      }
      if (!err.status && err.statusCode) err.status = err.statusCode;
      if (!err.code) err.code = 'API_ERROR';
      attachErrorJobPayload(err, err);
      throw err;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      cleanupSignalListeners?.();
    }
  }

  const ctx = getCtx();
  const headers = {};
  if (method !== 'GET' && method !== 'HEAD') {
    if (!ctx) {
      console.warn(`[CineFrame] apiFetch(${method} ${subPath}): SillyTavern 上下文缺失，无法注入 CSRF 请求头`);
      Object.assign(headers, { 'Content-Type': 'application/json' });
    } else {
      const reqHeaders = ctx.getRequestHeaders?.();
      if (!reqHeaders || typeof reqHeaders !== 'object' || Object.keys(reqHeaders).length === 0) {
        console.warn(`[CineFrame] apiFetch(${method} ${subPath}): getRequestHeaders() 返回空对象，缺少 CSRF 请求头`);
        Object.assign(headers, { 'Content-Type': 'application/json' });
      } else {
        if (!('X-CSRF-Token' in reqHeaders) && !('x-csrf-token' in reqHeaders)) {
          console.warn(`[CineFrame] apiFetch(${method} ${subPath}): getRequestHeaders() 未包含 X-CSRF-Token`);
        }
        Object.assign(headers, reqHeaders);
      }
    }
  }
  if (opts.headers) Object.assign(headers, opts.headers);

  const fetchOpts = {
    method,
    headers,
    credentials: 'same-origin',
  };
  if (opts.body !== undefined) {
    fetchOpts.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  if (combinedSignal) {
    fetchOpts.signal = combinedSignal;
  }

  let res = null;
  let data = null;
  try {
    res = await fetch(`${API_BASE}${subPath}`, fetchOpts);
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          if (res.ok) {
            const parseErr = new Error(`服务端响应 JSON 解析失败 (HTTP ${res.status})`);
            parseErr.status = res.status;
            parseErr.code = 'ERR_INVALID_JSON';
            throw parseErr;
          }
          data = { ok: false, error: rawText || res.statusText };
        }
      } else if (typeof res.json === 'function') {
        try {
          data = await res.json();
        } catch {
          if (res.ok) {
            const parseErr = new Error(`服务端响应 JSON 解析失败 (HTTP ${res.status})`);
            parseErr.status = res.status;
            parseErr.code = 'ERR_INVALID_JSON';
            throw parseErr;
          }
          data = { ok: false, error: res.statusText || 'JSON 解析失败' };
        }
      } else {
        data = null;
      }
    } else {
      const text = await res.text().catch(() => '');
      try {
        data = JSON.parse(text);
      } catch {
        if (res.ok) {
          const nonJsonErr = new Error(`服务端返回非 JSON 响应（可能为代理或回退页，HTTP ${res.status}）`);
          nonJsonErr.status = res.status;
          nonJsonErr.code = 'ERR_NON_JSON_RESPONSE';
          throw nonJsonErr;
        }
        data = { ok: false, error: text || res.statusText };
      }
    }
  } catch (err) {
    if (timeoutCtrl?.signal?.aborted && !opts.signal?.aborted) {
      const timeoutErr = new Error(`请求超时 (${Math.round(effectiveTimeoutMs / 1000)}s): ${subPath}`);
      timeoutErr.name = 'TimeoutError';
      timeoutErr.code = 'TIMEOUT';
      throw assignTimeoutContext(timeoutErr, err);
    }
    throw err;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    cleanupSignalListeners?.();
  }

  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.error || data?.message || `请求失败 (${res.status})`);
    err.status = res.status;
    err.code = data?.code || 'API_ERROR';
    err.details = data?.details || null;
    attachErrorJobPayload(err, data);
    throw err;
  }
  return data;
}

export function resetDialogLightDismiss(dialog) {
  if (!dialog) return;
  if (dialog._cfLightDismissTimer) {
    clearTimeout(dialog._cfLightDismissTimer);
    dialog._cfLightDismissTimer = null;
  }
  if (dialog._cfLightDismissRaf) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(dialog._cfLightDismissRaf);
    else clearTimeout(dialog._cfLightDismissRaf);
    dialog._cfLightDismissRaf = null;
  }
  if (dialog._cfMenuRestoreTimer) {
    clearTimeout(dialog._cfMenuRestoreTimer);
    dialog._cfMenuRestoreTimer = null;
  }
  dialog._cfMenuDismissedAt = 0;
  dialog.removeAttribute('closedby');
}

export function showModalWithGuard(dialog, parentShadow = null) {
  if (!dialog) return false;
  if (!dialog.isConnected) {
    if (dialog.open) {
      try {
        dialog.close();
      } catch {
        /* ignore */
      }
    }
    if (parentShadow && typeof parentShadow.appendChild === 'function') {
      try {
        if (parentShadow.host && !parentShadow.host.isConnected && document.body) {
          document.body.appendChild(parentShadow.host);
        }
        parentShadow.appendChild(dialog);
      } catch {
        /* ignore */
      }
    } else {
      const root = dialog.getRootNode?.();
      if (root && root !== dialog && root.host && !root.host.isConnected && document.body) {
        try {
          document.body.appendChild(root.host);
        } catch {
          /* ignore */
        }
      }
    }
    if (!dialog.isConnected) {
      console.warn('[CineFrame] showModalWithGuard: <dialog> 未挂载到文档，已阻止 showModal() 避免 InvalidStateError');
      return false;
    }
  }
  resetDialogLightDismiss(dialog);
  dialog._openedAt = Date.now();
  if (!dialog.open) {
    try {
      dialog.showModal();
    } catch (err) {
      console.warn('[CineFrame] showModalWithGuard failed:', err);
      return false;
    }
  }
  dialog._cfLightDismissRaf = requestAnimationFrame(() => {
    dialog._cfLightDismissRaf = null;
    dialog._cfLightDismissTimer = setTimeout(() => {
      dialog._cfLightDismissTimer = null;
      if (dialog.open) {
        dialog.setAttribute('closedby', 'any');
      }
    }, 180);
  });
  return true;
}

/**
 * 原生 <dialog closedby="any"> 轻关闭增强与 Safari Fallback（对齐 Modern Web Guidance light-dismiss-a-dialog）
 * - 若 dialog 内存在打开的 <details class="cf-menu" open>，按 Esc 或点击菜单外部时优先关闭菜单，绝不误关 <dialog>
 * - 点击 .cf-menu-item 后自动收起对应下拉菜单
 * - 对不支持 HTMLDialogElement.prototype.closedBy 的浏览器提供坐标判定 Fallback
 */
export function wireLightDismissFallback(dialog) {
  if (!dialog || dialog.dataset.cfLightDismissWired === '1') return;
  dialog.dataset.cfLightDismissWired = '1';

  const supportsNativeClosedBy = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;

  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  const getOpenMenus = () => Array.from(dialog.querySelectorAll('details.cf-menu[open]'));

  const closeOpenMenus = (restoreFocus = false, excludeMenu = null) => {
    const menus = getOpenMenus().filter((m) => m !== excludeMenu);
    if (!menus.length) return false;
    for (const m of menus) {
      m.open = false;
    }
    if (restoreFocus) {
      menus[menus.length - 1].querySelector('summary')?.focus?.();
    }
    return true;
  };

  const deferRestoreClosedBy = () => {
    if (!supportsNativeClosedBy) return;
    if (dialog.getAttribute('closedby') === 'any') {
      dialog.setAttribute('closedby', 'closerequest');
      if (dialog._cfMenuRestoreTimer) clearTimeout(dialog._cfMenuRestoreTimer);
      dialog._cfMenuRestoreTimer = setTimeout(() => {
        dialog._cfMenuRestoreTimer = null;
        if (dialog.open) dialog.setAttribute('closedby', 'any');
      }, 260);
    }
  };

  // Esc 优先关闭内部打开的 .cf-menu，而不关闭整个 <dialog>
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && closeOpenMenus(true)) {
      e.preventDefault();
      e.stopPropagation();
    }
  });

  dialog.addEventListener('cancel', (e) => {
    if (closeOpenMenus(true)) {
      e.preventDefault();
      return;
    }
    if (dialog._cfMenuDismissedAt && Date.now() - dialog._cfMenuDismissedAt < 380) {
      e.preventDefault();
    }
  });

  // 点击菜单项后自动收起菜单
  dialog.addEventListener('click', (e) => {
    const item = e.target?.closest?.('.cf-menu-item');
    if (item) {
      const menu = item.closest('details.cf-menu[open]');
      if (menu) menu.open = false;
    }
  });

  let pressedOutside = false;

  dialog.addEventListener('pointerdown', (e) => {
    const outside = e.target === dialog && isOutside(e);
    const openMenus = getOpenMenus();

    if (openMenus.length) {
      const hitMenu = openMenus.find((m) => m.contains(e.target));
      if (!hitMenu || outside) {
        closeOpenMenus(false, outside ? null : hitMenu);
        if (outside) {
          dialog._cfMenuDismissedAt = Date.now();
          deferRestoreClosedBy();
          pressedOutside = false;
          return;
        }
      }
    }

    if (supportsNativeClosedBy) return;
    if (dialog._openedAt && Date.now() - dialog._openedAt < 220) {
      pressedOutside = false;
      return;
    }
    pressedOutside = outside;
  });

  if (!supportsNativeClosedBy) {
    dialog.addEventListener('pointerup', (e) => {
      if (dialog._openedAt && Date.now() - dialog._openedAt < 220) {
        pressedOutside = false;
        return;
      }
      if (dialog._cfMenuDismissedAt && Date.now() - dialog._cfMenuDismissedAt < 320) {
        pressedOutside = false;
        return;
      }
      if (pressedOutside && isOutside(e)) {
        pressedOutside = false;
        if (dialog.open) dialog.close();
      } else {
        pressedOutside = false;
      }
    });
  }
}

/**
 * WAI-ARIA Roving tabindex 键盘导航（对齐 Modern Web Guidance tabs）
 */
export function wireRovingTabs(tablistEl, onActivate) {
  if (!tablistEl || tablistEl.dataset.cfTabsWired === '1') return;
  tablistEl.dataset.cfTabsWired = '1';
  const getTabs = () => Array.from(tablistEl.querySelectorAll('[role="tab"]'));

  const activate = (tab, moveFocus = false) => {
    const tabs = getTabs();
    for (const t of tabs) {
      const hit = t === tab;
      t.setAttribute('aria-selected', hit ? 'true' : 'false');
      t.tabIndex = hit ? 0 : -1;
    }
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (moveFocus) tab.focus();
    if (typeof onActivate === 'function') onActivate(tab);
  };

  tablistEl.addEventListener('click', (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (!tab || !tablistEl.contains(tab)) return;
    activate(tab, false);
  });

  tablistEl.addEventListener('keydown', (e) => {
    const tabs = getTabs();
    if (!tabs.length) return;
    const rootActive = tablistEl.getRootNode?.()?.activeElement || document.activeElement;
    let curIdx = tabs.findIndex((t) => t === rootActive);
    if (curIdx < 0) curIdx = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
    if (curIdx < 0) curIdx = 0;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      activate(tabs[nextIdx], true);
    }
  });
}

/**
 * 画师串括号语法转 NAI 数值权重：{} -> 1.05:: ::，[] -> 0.95:: ::
 */
export function convertBracesToNaiWeights(rawStr) {
  const src = String(rawStr || '');
  if (!src.trim()) return '';
  let out = src;
  // 匹配成对大括号（排除已有数值:: ::内部）
  out = out.replace(/(\{+)([^{}\n:][^{}\n]*?)(\}+)/g, (full, open, body, close) => {
    const n = Math.min(open.length, close.length);
    if (n <= 0) return full;
    const w = Number(Math.pow(1.05, n).toFixed(2));
    return `${w}::${body.trim()}::`;
  });
  out = out.replace(/(\[+)([^\[\]\n:][^\[\]\n]*?)(\]+)/g, (full, open, body, close) => {
    const n = Math.min(open.length, close.length);
    if (n <= 0) return full;
    const w = Number(Math.pow(0.95, n).toFixed(2));
    return `${w}::${body.trim()}::`;
  });
  return out;
}

/**
 * SD (tag:1.2) / (tag) 语法转 NAI 1.2::tag::
 */
export function convertSdParensToNaiWeights(rawStr) {
  const src = String(rawStr || '');
  if (!src.trim()) return '';
  return src
    .replace(/\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*?):(-?\d+(?:\.\d+)?)\)/g, (_, body, w) => `${Number(w)}::${body.trim()}::`)
    .replace(/(?<![\w\\])\(([^():\n]+)\)/g, (_, body) => `1.05::${body.trim()}::`)
    .replace(/(?<![\w\\])\[([^\[\]:\n]+)\]/g, (_, body) => `0.95::${body.trim()}::`);
}

const CHAIN_QUALITY_TAG_RE = /^(?:masterpiece|best quality|very aesthetic|absurdres|highres|amazing quality|ultra-detailed|highly detailed|newest|official art|year 20\d{2})$/i;
const CHAIN_ARTIST_TAG_RE = /(?:^|\b)(?:artist\s*:|by\s+[a-z0-9_]+|draw\s+(?:body|eyes)\s+like|painting\s+like)/i;

function mergePrefixAndArtist(prefix, artist) {
  const p = String(prefix || '').trim().replace(/,+\s*$/, '');
  const a = String(artist || '').trim().replace(/^,+\s*/, '');
  if (p && a) {
    const pNorm = p.toLowerCase().replace(/[\s_]+/g, ' ');
    const aNorm = a.toLowerCase().replace(/[\s_]+/g, ' ');
    if (pNorm.includes(aNorm)) return p;
    if (aNorm.includes(pNorm)) return a;
    return `${p}, ${a}`;
  }
  return p || a || '';
}

export const RESERVED_CHAIN_IDS = new Set(['none', '__none__']);

export function isReservedChainId(rawId) {
  return RESERVED_CHAIN_IDS.has(String(rawId || '').trim().toLowerCase());
}

function makeImportedChainId(name, idx = 0) {
  const slug = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'imported';
  return `chain_${slug}_${Date.now().toString(36)}_${idx + 1}`;
}

function sanitizeImportedChainId(rawId, name, idx = 0) {
  const trimmed = String(rawId || '').trim();
  if (!trimmed) return makeImportedChainId(name, idx);
  if (isReservedChainId(trimmed)) return 'chain_none';
  return trimmed;
}

function normalizeImportedChainItem(obj, fallbackName = '', idx = 0) {
  if (!obj || typeof obj !== 'object') return null;

  // ③ NovelAI 官方图片元数据 JSON
  const isNaiMeta = Boolean(
    obj.v4_prompt
    || (typeof obj.prompt === 'string' && (obj.uc !== undefined || obj.v4_negative_prompt !== undefined)
      && (obj.steps !== undefined || obj.sampler !== undefined || obj.scale !== undefined || obj.noise_schedule !== undefined || obj.model !== undefined)),
  );
  if (isNaiMeta) {
    const rawPrompt = String(obj.v4_prompt?.caption?.base_caption ?? obj.prompt ?? obj.input ?? '').trim();
    const rawUc = String(obj.v4_negative_prompt?.caption?.base_caption ?? obj.uc ?? obj.negative_prompt ?? '').trim();
    const tokens = rawPrompt.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
    const qualTokens = [];
    const artistTokens = [];
    for (const tok of tokens) {
      const bare = tok.replace(/^-?\d+(?:\.\d+)?::|::$/g, '').replace(/^\{+|\}+$/g, '').trim();
      if (CHAIN_ARTIST_TAG_RE.test(tok)) artistTokens.push(tok);
      else if (CHAIN_QUALITY_TAG_RE.test(bare)) qualTokens.push(tok);
    }
    const positivePrefix = mergePrefixAndArtist(qualTokens.join(', '), artistTokens.join(', ')) || rawPrompt;
    if (!positivePrefix && !rawUc) return null;
    const name = String(obj.name || obj.title || fallbackName || `NAI 元数据导入 ${idx + 1}`).trim();
    return {
      id: sanitizeImportedChainId(obj.id, name, idx),
      name,
      positive_prefix: positivePrefix,
      positive_suffix: '',
      negative: rawUc || DEFAULT_NEGATIVE_PROMPT,
      style_summary: '从 NovelAI 图片元数据导入',
      aliases: [],
    };
  }

  // ① / ② 绘幕画师串 JSON 或 智绘姬/酒馆主流 NAI 绘图预设 JSON
  const pCfg = (obj.prompt_config && typeof obj.prompt_config === 'object') ? obj.prompt_config : {};
  const gCfg = (obj.generation_params && typeof obj.generation_params === 'object')
    ? obj.generation_params
    : ((obj.parameters && typeof obj.parameters === 'object')
      ? obj.parameters
      : ((obj.params && typeof obj.params === 'object')
        ? obj.params
        : ((obj.nai_params && typeof obj.nai_params === 'object') ? obj.nai_params : {})));
  const flat = { ...obj, ...pCfg, ...gCfg };

  const hasChainHints = Boolean(
    obj.prompt_config
    || flat.positive_prefix !== undefined
    || flat.prefix !== undefined
    || flat.qualityPrefix !== undefined
    || flat.quality_prefix !== undefined
    || flat.qualityTags !== undefined
    || flat.fixedPrompt !== undefined
    || flat.prependPrompt !== undefined
    || flat.artist !== undefined
    || flat.artist_string !== undefined
    || flat.artists !== undefined
    || flat.artistString !== undefined
    || flat.style_prompt !== undefined
    || flat.positive_suffix !== undefined
    || flat.positiveSuffix !== undefined
    || flat.suffix !== undefined
    || flat.appendPrompt !== undefined,
  );
  if (!hasChainHints) return null;

  const rawPrefix = flat.positive_prefix ?? flat.prefix ?? flat.qualityPrefix ?? flat.quality_prefix ?? flat.qualityTags ?? flat.fixedPrompt ?? flat.prependPrompt ?? '';
  const rawArtist = flat.artistString ?? flat.artist_string ?? flat.artist ?? flat.artists ?? flat.style_prompt ?? '';
  const artistStr = Array.isArray(rawArtist) ? rawArtist.map((s) => String(s || '').trim()).filter(Boolean).join(', ') : String(rawArtist || '').trim();
  const positivePrefix = mergePrefixAndArtist(rawPrefix, artistStr);
  const positiveSuffix = String(flat.positive_suffix ?? flat.positiveSuffix ?? flat.suffix ?? flat.appendPrompt ?? '').trim();
  const rawNeg = flat.negative ?? flat.negative_prompt ?? flat.negativePrompt ?? flat.uc ?? flat.undesired_content;
  const negative = rawNeg !== undefined ? String(rawNeg) : DEFAULT_NEGATIVE_PROMPT;

  if (!positivePrefix && !positiveSuffix && !String(rawNeg || '').trim()) return null;

  const name = String(flat.name || flat.label || flat.preset_name || flat.title || fallbackName || `导入画师串 ${idx + 1}`).trim();
  return {
    id: sanitizeImportedChainId(obj.id, name, idx),
    name,
    positive_prefix: positivePrefix,
    positive_suffix: positiveSuffix,
    negative,
    style_summary: String(flat.style_summary || flat.description || flat.notes || '').trim(),
    aliases: Array.isArray(flat.aliases) ? flat.aliases.map((a) => String(a || '').trim()).filter(Boolean) : [],
  };
}

function stripJsonCommentsAndBom(rawText) {
  const src = String(rawText || '').replace(/^\uFEFF/, '');
  let out = '';
  let inStr = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripTrailingJsonCommas(rawText) {
  const src = String(rawText || '');
  let out = '';
  let inStr = false;
  let escaped = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j += 1;
      if (src[j] === '}' || src[j] === ']') {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function tryParseLooseJsonClient(rawText) {
  const noComments = stripJsonCommentsAndBom(rawText).trim();
  if (!noComments) return null;
  const cleaned = stripTrailingJsonCommas(noComments);
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function looksLikeStructuredJsonInput(rawText) {
  const s = stripJsonCommentsAndBom(rawText).trim();
  if (!s) return false;
  if (s.startsWith('{')) {
    return /^\{\s*(?:"[^"]*"\s*:|'[^']*'\s*:|\})/.test(s)
      || /"(?:chains|customChains|presets|drawingPresets|positive_prefix|prompt_config|v4_prompt|negative_prompt|uc)"\s*:/.test(s);
  }
  if (s.startsWith('[')) {
    return /^\[\s*(?:\{|"|'|\[|\])/.test(s);
  }
  return false;
}

/**
 * 零依赖读取 PNG 二进制数据中的 NAI tEXt / iTXt 提示词元数据块
 */
export function extractTextFromPngBuffer(arrayBuffer) {
  if (!arrayBuffer) return '';
  const bytes = arrayBuffer instanceof Uint8Array
    ? arrayBuffer
    : (arrayBuffer instanceof ArrayBuffer ? new Uint8Array(arrayBuffer) : null);
  if (!bytes || bytes.byteLength < 8) return '';

  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== pngSig[i]) return '';
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
  const latin1Decoder = new TextDecoder('latin1');
  const findNull = (start, end) => {
    for (let i = start; i < end; i += 1) {
      if (bytes[i] === 0) return i;
    }
    return -1;
  };

  const chunks = new Map();
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === 'tEXt') {
      const sep = findNull(dataStart, dataEnd);
      if (sep > dataStart) {
        const keyword = latin1Decoder.decode(bytes.subarray(dataStart, sep)).trim().toLowerCase();
        const value = utf8Decoder.decode(bytes.subarray(sep + 1, dataEnd));
        if (keyword && value && !chunks.has(keyword)) {
          chunks.set(keyword, value);
        }
      }
    } else if (type === 'iTXt') {
      const kwEnd = findNull(dataStart, dataEnd);
      if (kwEnd > dataStart && kwEnd + 3 <= dataEnd) {
        const keyword = latin1Decoder.decode(bytes.subarray(dataStart, kwEnd)).trim().toLowerCase();
        const compFlag = bytes[kwEnd + 1];
        const langEnd = findNull(kwEnd + 3, dataEnd);
        const transEnd = langEnd >= 0 ? findNull(langEnd + 1, dataEnd) : -1;
        if (compFlag === 0 && transEnd >= 0) {
          const value = utf8Decoder.decode(bytes.subarray(transEnd + 1, dataEnd));
          if (keyword && value && !chunks.has(keyword)) {
            chunks.set(keyword, value);
          }
        }
      }
    }

    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }

  for (const key of ['comment', 'parameters', 'description', 'prompt']) {
    const hit = chunks.get(key);
    if (hit && hit.trim()) return hit.trim();
  }
  return '';
}

/**
 * 多格式解析外部画师串 / 绘图预设（支持绘幕画师串 JSON、智绘姬/酒馆 NAI 预设 JSON、NAI 图片元数据 JSON、纯文本画师串）
 */
export function parseExternalArtistChain(rawInput, fallbackName = '') {
  const txt = typeof rawInput === 'string' ? rawInput.replace(/^\uFEFF/, '').trim() : '';
  if (typeof rawInput === 'string' && !txt) {
    throw new Error('画师串内容不能为空');
  }

  let parsed = typeof rawInput === 'object' && rawInput !== null ? rawInput : null;
  if (!parsed && (txt.startsWith('{') || txt.startsWith('['))) {
    try {
      parsed = JSON.parse(txt);
    } catch {
      parsed = tryParseLooseJsonClient(txt);
      if (!parsed && looksLikeStructuredJsonInput(txt)) {
        throw new Error('JSON 语法有误，请检查引号、逗号或括号是否完整');
      }
    }
  }

  if (parsed && typeof parsed === 'object') {
    const arr = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed.chains)
        ? parsed.chains
        : (Array.isArray(parsed.customChains)
          ? parsed.customChains
          : (Array.isArray(parsed.presets) || Array.isArray(parsed.drawingPresets)
            ? (parsed.presets || parsed.drawingPresets)
            : [parsed])));

    const seenIds = new Set();
    const out = arr.map((c, idx) => {
      if (typeof c === 'string' && c.trim()) {
        const name = String(fallbackName || '').trim() || `导入画师串 ${idx + 1}`;
        return {
          id: makeImportedChainId(name, idx),
          name,
          positive_prefix: c.trim(),
          positive_suffix: '',
          negative: DEFAULT_NEGATIVE_PROMPT,
          style_summary: '纯文本导入画师串',
          aliases: [],
        };
      }
      return normalizeImportedChainItem(c, fallbackName, idx);
    }).filter(Boolean).map((item) => {
      let uid = sanitizeImportedChainId(item.id, item.name, 0);
      if (seenIds.has(uid) || isReservedChainId(uid)) {
        const base = isReservedChainId(uid) ? 'chain_none' : uid;
        let n = 2;
        while (seenIds.has(`${base}_${n}`) || isReservedChainId(`${base}_${n}`)) n += 1;
        uid = `${base}_${n}`;
      }
      seenIds.add(uid);
      return { ...item, id: uid };
    });

    if (!out.length) throw new Error('JSON 中未找到有效的画师串或正反词预设内容');
    return out;
  }

  const cleanName = String(fallbackName || '').trim() || `导入画师串 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
  return [{
    id: makeImportedChainId(cleanName, 0),
    name: cleanName,
    positive_prefix: txt,
    positive_suffix: '',
    negative: DEFAULT_NEGATIVE_PROMPT,
    style_summary: '纯文本导入画师串',
    aliases: [],
  }];
}

/**
 * 保留兼容：解析画风前缀串为调音项
 */
export function parseStyleChainTags(prefixStr) {
  const src = String(prefixStr || '');
  if (!src.trim()) return [];
  const tokens = [];
  let buf = '';
  let inDoubleColon = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === ':' && src[i + 1] === ':') {
      inDoubleColon = !inDoubleColon;
      buf += '::';
      i += 1;
      continue;
    }
    if (!inDoubleColon) {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
      else if (ch === '[') bracketDepth += 1;
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
        if (buf.trim()) tokens.push(buf.trim());
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) tokens.push(buf.trim());
  return tokens.map((raw) => ({ raw, text: raw, weight: 1, syntax: 'plain', category: 'style', muted: false }));
}

export function rebuildStyleChainText(items) {
  return (items || []).filter((t) => !t.muted && String(t.text || '').trim()).map((t) => t.raw || t.text).join(', ');
}

/**
 * 扫描自定义 ComfyUI API 工作流 JSON，自动识别节点类型与推荐映射
 */
export function inspectComfyWorkflowNodes(workflowObj) {
  const promptObj = workflowObj?.prompt && typeof workflowObj.prompt === 'object'
    ? workflowObj.prompt
    : workflowObj;
  if (!promptObj || typeof promptObj !== 'object') {
    return { valid: false, nodes: [], suggestedMap: {} };
  }

  const nodes = [];
  const positiveCandidates = [];
  const negativeCandidates = [];
  const samplerCandidates = [];
  const sizeCandidates = [];
  const checkpointCandidates = [];

  for (const [id, node] of Object.entries(promptObj)) {
    if (!node || typeof node !== 'object' || !node.class_type) continue;
    const cls = String(node.class_type);
    const title = String(node._meta?.title || cls);
    const label = `#${id} · ${title} (${cls})`;
    nodes.push({ id, classType: cls, title, label });

    const low = `${cls} ${title}`.toLowerCase();
    if (/cliptextencode|prompt/i.test(cls) || /text/i.test(low)) {
      if (/neg|negative|uc|负面/i.test(low)) negativeCandidates.push(id);
      else positiveCandidates.push(id);
    }
    if (/ksampler/i.test(cls)) samplerCandidates.push(id);
    if (/emptylatent/i.test(cls) || /latentimage/i.test(cls)) sizeCandidates.push(id);
    if (/checkpointloader/i.test(cls)) checkpointCandidates.push(id);
  }

  const suggestedMap = {
    positiveNodeId: positiveCandidates[0] || '',
    negativeNodeId: negativeCandidates[0] || positiveCandidates[1] || '',
    samplerNodeId: samplerCandidates[0] || '',
    sizeNodeId: sizeCandidates[0] || '',
    checkpointNodeId: checkpointCandidates[0] || '',
  };

  return { valid: nodes.length > 0, nodes, suggestedMap };
}

/**
 * 将 NAI 双轨提示词预览转译为 SDXL/ComfyUI 括号风格预览
 */
export function previewSdxlPromptFromTracks(baseCaption, charCaptions) {
  const parts = [];
  if (String(baseCaption || '').trim()) {
    parts.push(String(baseCaption).trim());
  }
  const chars = Array.isArray(charCaptions) ? charCaptions : [];
  for (const c of chars) {
    const txt = String(c?.char_caption || c?.caption || '').trim();
    if (txt) parts.push(`(${txt}:1.05)`);
  }
  return parts
    .join(', ')
    .replace(/(-?\d+(?:\.\d+)?)::\s*([^:]+?)\s*::/g, (_, w, body) => `(${body.trim()}:${w})`)
    .replace(/::\s*([^:]+?)\s*::/g, '$1');
}

/**
 * 将全向底座脚本写入 Tavern Helper 全局脚本设置
 */
export function installUniversalScriptToTavernHelper(scriptPayload) {
  const ctx = getCtx();
  if (!ctx) throw new Error('SillyTavern 上下文未就绪');

  if (!ctx.extensionSettings || typeof ctx.extensionSettings !== 'object') {
    throw new Error('extensionSettings 不可写');
  }
  const rawThSettings = ctx.extensionSettings.tavern_helper;
  const disabledList = Array.isArray(ctx.extensionSettings.disabledExtensions)
    ? ctx.extensionSettings.disabledExtensions
    : [];
  const isDisabledInHost = disabledList.some((name) => /tavern[_-]?helper/i.test(String(name || '')));
  if (!rawThSettings || typeof rawThSettings !== 'object' || rawThSettings.enabled === false || isDisabledInHost) {
    return {
      ok: false,
      reason: 'missing_tavern_helper',
      message: '未检测到已安装并启用的酒馆助手 (Tavern Helper) 扩展，无法安装全向底座脚本',
    };
  }
  const thSettings = rawThSettings;
  if (!thSettings.script || typeof thSettings.script !== 'object') {
    thSettings.script = { enabled: { global: true, presets: [], characters: [] }, scripts: [] };
  }
  if (!Array.isArray(thSettings.script.scripts)) {
    thSettings.script.scripts = [];
  }

  const scriptId = String(scriptPayload?.id || 'cineframe_universal_bridge');
  const scriptName = String(scriptPayload?.name || '绘幕·全向底座 (CineFrame Bridge)');
  const scriptContent = String(scriptPayload?.content || '');
  const scriptInfo = String(
    scriptPayload?.info
    || '绘幕 (CineFrame) 全向底座脚本：零延迟提取前序 MVU 状态与本楼净水正文，支持任意角色卡自动认卡与 /cf-draw、/cf-wb、/cf-card、/cf-open 斜杠命令。'
  );

  if (!scriptContent.trim()) {
    throw new Error('脚本内容为空，无法安装');
  }

  const list = thSettings.script.scripts;
  const idx = list.findIndex((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.id) return item.id === scriptId;
    return item.name === scriptName;
  });
  const nextEntry = {
    type: 'script',
    enabled: true,
    name: scriptName,
    id: scriptId,
    content: scriptContent,
    info: scriptInfo,
    button: scriptPayload?.button || { enabled: false, buttons: [] },
    data: idx >= 0 && list[idx]?.data ? list[idx].data : (scriptPayload?.data || {}),
    export_with: scriptPayload?.export_with || { data: false, button: false },
  };

  let action = 'installed';
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...nextEntry };
    action = 'updated';
  } else {
    list.push(nextEntry);
  }

  ctx.saveSettingsDebounced?.();
  return { ok: true, action, id: scriptId, name: scriptName };
}

export const installScriptToTavernHelper = installUniversalScriptToTavernHelper;
