'use strict';

const crypto = require('node:crypto');

const {
  DEFAULT_WORLDBOOK_WRITER_PROMPT,
  DEEP_LORE_WRITER_PROMPT,
  DEFAULT_STEP1_RECOGNIZE_PROMPT,
  DEFAULT_STEP2_PLAN_PROMPT,
  DEFAULT_STEP3_EXPAND_PROMPT,
  isLegacyDefaultPrompt,
} = require('../assets/prompts');
const {
  DEFAULT_WRITER_KNOWLEDGE_CONFIG,
  normalizeWriterKnowledgeConfig,
} = require('../assets/writer-knowledge-book');
const { parseLooseJson } = require('./json-healer');
const { isLocalHostname } = require('./http-client');
const {
  listChains,
  applyChainOverrides,
  splitTopLevelSegments,
  DEFAULT_NEGATIVE_PROMPT,
} = require('./dialect-compiler');

const MASK_PREFIX = 'cf_masked::';

const VALID_TRIGGER_SCOPES = Object.freeze([
  'all',
  'characters_only',
  'female_only',
  'male_only',
  'wb_enabled_solo',
  'wb_enabled_focus',
]);

const VALID_TRIGGER_SCOPE_SET = new Set(VALID_TRIGGER_SCOPES);

function normalizeTriggerScope(rawScope, fallback = 'all') {
  const s = String(rawScope == null ? '' : rawScope).trim().toLowerCase();
  if (s === 'characters_only') return 'characters_only';
  if (s === 'female_only' || s === 'female_present') return 'female_only';
  if (s === 'male_only' || s === 'male_present') return 'male_only';
  if (s === 'wb_enabled_solo') return 'wb_enabled_solo';
  if (s === 'wb_enabled_focus') return 'wb_enabled_focus';
  if (s === 'all') return 'all';
  return VALID_TRIGGER_SCOPE_SET.has(fallback) ? fallback : 'all';
}

function resolveEffectiveCharacterScope(rawScope, wbCtx = null) {
  const normScope = normalizeTriggerScope(rawScope, 'all');
  const isWbScope = normScope === 'wb_enabled_solo' || normScope === 'wb_enabled_focus';
  if (!isWbScope) {
    return {
      effectiveScope: normScope,
      fallbackFromWbScope: false,
      rawScope: normScope,
    };
  }
  const hasEnabledRoster = Array.isArray(wbCtx?.enabledRoster) && wbCtx.enabledRoster.length > 0;
  if (wbCtx?.fallbackMode === 'raw_card' || !hasEnabledRoster) {
    return {
      effectiveScope: 'characters_only',
      fallbackFromWbScope: true,
      rawScope: normScope,
    };
  }
  return {
    effectiveScope: normScope,
    fallbackFromWbScope: false,
    rawScope: normScope,
  };
}

const TITLE_PREFIX_RE = /^(?:大小姐|少爷|师尊|师姐|师妹|师兄|师弟|大人|殿下|陛下|公主|皇子|将军|队长|学姐|学长)\s*([^\s].+)$/;

function extractCharacterNameKeys(rawName) {
  const full = String(rawName == null ? '' : rawName).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!full) return [];
  const out = [full];
  const seen = new Set(out);
  const pushKey = (k) => {
    const clean = String(k || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  const findMatchingCloseOpen = (str, pairs) => {
    const last = str[str.length - 1];
    const pair = pairs.find((p) => p.close.includes(last));
    if (!pair) return { openIdx: -2, pair: null };
    let depth = 0;
    for (let i = str.length - 1; i >= 0; i -= 1) {
      const ch = str[i];
      if (pair.close.includes(ch)) depth += 1;
      else if (pair.open.includes(ch)) {
        depth -= 1;
        if (depth === 0) return { openIdx: i, pair };
      }
    }
    return { openIdx: -1, pair };
  };
  const BRACKET_PAIRS = [
    { open: '(（', close: ')）', re: /\s*[（(][^()（）]*[）)]\s*$/ },
    { open: '[【', close: ']】', re: /\s*[【\[][^【】\[\]]*[】\]]\s*$/ },
  ];

  let cur = full;
  for (let guard = 0; guard < 12; guard += 1) {
    let candidate = '';
    const { openIdx, pair } = findMatchingCloseOpen(cur, BRACKET_PAIRS);
    if (pair) {
      if (openIdx > 0) {
        candidate = cur.slice(0, openIdx).trim();
      } else if (openIdx === 0) {
        candidate = cur.slice(1, -1).trim();
      } else if (openIdx < 0) {
        const stripped = cur.replace(pair.re, '').trim();
        if (stripped && stripped !== cur) candidate = stripped;
      }
    } else {
      const dashMatch = /^(.+?)\s+[-—–]\s+\S.*$/.exec(cur);
      if (dashMatch && dashMatch[1].trim().length >= 2) {
        candidate = dashMatch[1].trim();
      }
    }
    if (!candidate || candidate === cur) break;
    pushKey(candidate);
    cur = candidate;
  }

  const snapshot = [...out];
  for (const key of snapshot) {
    const titleMatch = TITLE_PREFIX_RE.exec(key);
    if (titleMatch && titleMatch[1].trim().length >= 2) {
      pushKey(titleMatch[1].trim());
    }
  }
  return out;
}

const GENERIC_PLAYER_ALIASES = Object.freeze(['玩家', '你', 'user', 'player', '{{user}}']);
const GENERIC_PLAYER_ALIAS_SET = new Set(GENERIC_PLAYER_ALIASES);

function buildPlayerKeySet(cardArchive = null, { excludeKeySets = [], extraNames = [], protectPlayerOwnNames = false } = {}) {
  const excludedFromSets = new Set();
  for (const ks of (Array.isArray(excludeKeySets) ? excludeKeySets : [])) {
    if (!ks) continue;
    for (const k of ks) excludedFromSets.add(k);
  }
  const canonicalCharNames = new Set();
  const aliasCharKeys = new Set();
  const archiveChars = Array.isArray(cardArchive?.characters) ? cardArchive.characters : [];
  for (const c of archiveChars) {
    if (!c || typeof c !== 'object') continue;
    for (const k of extractCharacterNameKeys(c.name)) {
      canonicalCharNames.add(k);
    }
    for (const n of (Array.isArray(c.aliases) ? c.aliases : [])) {
      for (const k of extractCharacterNameKeys(n)) {
        aliasCharKeys.add(k);
      }
    }
  }

  const ownNames = [
    cardArchive?.player?.name,
    cardArchive?.user_persona?.name,
    ...(Array.isArray(extraNames) ? extraNames : []),
  ];
  const out = new Set();
  for (const n of ownNames) {
    for (const k of extractCharacterNameKeys(n)) {
      if (!k) continue;
      if (protectPlayerOwnNames) {
        if (!excludedFromSets.has(k)) out.add(k);
      } else if (!excludedFromSets.has(k) && !canonicalCharNames.has(k) && !aliasCharKeys.has(k)) {
        out.add(k);
      }
    }
  }
  for (const alias of GENERIC_PLAYER_ALIASES) {
    // 通用玩家代称绝不被 NPC 别名误杀，仅在角色主名直接撞车时避让
    if (!canonicalCharNames.has(alias) && !excludedFromSets.has(alias)) {
      out.add(alias);
    }
  }
  return out;
}

const UC_PRESET_IDS = Object.freeze(['heavy', 'light', 'furry_focus', 'human_focus', 'none']);

const LLM_PROVIDER_DEFAULT_URLS = Object.freeze({
  deepseek: 'https://api.deepseek.com/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  anthropic: 'https://api.anthropic.com/v1',
  volc_ark: 'https://ark.cn-beijing.volces.com/api/v3',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  kimi: 'https://api.moonshot.cn/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  groq: 'https://api.groq.com/openai/v1',
  opencode: 'https://opencode.ai/inference/go/openai/v1',
  workbuddy: 'https://www.workbuddy.cn/v2',
  ollama: 'http://127.0.0.1:11434/v1',
});

const SENSITIVE_HEADER_NAME_RE = /^(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|cookie|set-cookie)$|(?:auth|token|key|secret|password|passwd|credential|cookie)/i;
const SENSITIVE_HEADER_VAL_RE = /^(?:bearer\s+\S+|(?:sk|ark|pst)-[A-Za-z0-9_-]{8,})/i;

const RATING_MAP = { S: 0, R: 1, X: 2 };

const VALID_SIZE_MODES = new Set(['auto', '832x1216', '1216x832', '1024x1024', '768x1280', '1280x768', 'custom']);

const REASONING_EFFORT_LEVELS = Object.freeze(['auto', 'none', 'low', 'medium', 'high']);
const SLOT_REASONING_EFFORT_LEVELS = Object.freeze(['inherit', 'auto', 'none', 'low', 'medium', 'high']);
const VALID_REASONING_SET = new Set(REASONING_EFFORT_LEVELS);

function normalizeReasoningEffort(raw, { allowInherit = false, fallback = 'auto' } = {}) {
  const s = cleanStr(raw).toLowerCase();
  if (allowInherit && s === 'inherit') return 'inherit';
  if (VALID_REASONING_SET.has(s)) return s;
  const fb = cleanStr(fallback).toLowerCase();
  if (allowInherit && fb === 'inherit') return 'inherit';
  if (VALID_REASONING_SET.has(fb)) return fb;
  return allowInherit ? 'inherit' : 'auto';
}

function resolveEffectiveReasoningEffort(cfg = {}, slotKey = '', profile = null, overrideEffort = undefined) {
  if (overrideEffort !== undefined && overrideEffort !== null && cleanStr(overrideEffort) !== '') {
    const ov = normalizeReasoningEffort(overrideEffort, { allowInherit: true, fallback: 'inherit' });
    if (ov !== 'inherit') return ov;
  }
  const slotMap = cfg?.llm?.slotReasoningEffort && typeof cfg.llm.slotReasoningEffort === 'object'
    ? cfg.llm.slotReasoningEffort
    : {};
  const rawSlot = slotKey === 'writer'
    ? (slotMap.writer !== undefined ? slotMap.writer : slotMap.step1)
    : (slotKey === 'step1'
      ? (slotMap.step1 !== undefined ? slotMap.step1 : slotMap.writer)
      : slotMap[slotKey]);
  const slotVal = normalizeReasoningEffort(rawSlot, { allowInherit: true, fallback: 'inherit' });
  if (slotVal !== 'inherit') return slotVal;
  return normalizeReasoningEffort(profile?.reasoningEffort, { allowInherit: false, fallback: 'auto' });
}

function deepClone(val) {
  return val == null ? val : JSON.parse(JSON.stringify(val));
}

function cleanStr(val, fallback = '') {
  if (val == null) return fallback;
  return String(val).trim();
}

function parseFiniteNumber(val) {
  if (val === null || val === undefined || typeof val === 'boolean' || Array.isArray(val)) return null;
  if (typeof val === 'object' && !(val instanceof Number)) return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function clamp(n, min, max, fallback = min) {
  const num = parseFiniteNumber(n);
  if (num === null) return fallback;
  return Math.min(max, Math.max(min, num));
}

function normalizeRating(raw, fallback = 'S') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'auto') return 'X';
  const up = s.toUpperCase();
  return up === 'S' || up === 'R' || up === 'X' ? up : fallback;
}

function normalizeEnrichmentLevel(raw, fallback = 'cinematic') {
  const s = cleanStr(raw).toLowerCase();
  if (s === 'restrained' || s === 'cinematic' || s === 'lavish') return s;
  return fallback;
}

function normalizePromptFormat(raw, fallback = 'mixed') {
  const s = cleanStr(raw).toLowerCase();
  if (s === 'mixed' || s === 'tags') return s;
  return fallback;
}

function capRating(rating, maxRating = 'X') {
  const r = normalizeRating(rating, 'S');
  const rawMax = String(maxRating || '').trim().toLowerCase();
  if (!rawMax || rawMax === 'auto') return r;
  const cap = normalizeRating(rawMax, 'X');
  return RATING_MAP[r] <= RATING_MAP[cap] ? r : cap;
}

function normalizeSize(raw, fallback = '832x1216') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === '832x1216' || s === '1216x832' || s === '1024x1024') return s;
  const m = /^(\d+)\s*[x×]\s*(\d+)$/.exec(s);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w > 0 && h > 0) {
      if (w > h) return '1216x832';
      if (h > w) return '832x1216';
      return '1024x1024';
    }
  }
  return fallback;
}

function splitCleanTags(raw) {
  return String(raw || '')
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function dedupeTagsJoin(parts) {
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const tokens = splitCleanTags(part);
    for (const tok of tokens) {
      const key = tok.toLowerCase().replace(/[\s_]+/g, ' ');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(tok);
    }
  }
  return out.join(', ');
}

function maskSingleSecret(secret) {
  const s = cleanStr(secret);
  if (!s) return '';
  if (s.startsWith(MASK_PREFIX)) return s;
  const fp = crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12);
  return `${MASK_PREFIX}${fp}`;
}

function isPseudoMaskInput(val) {
  const s = cleanStr(val);
  return Boolean(s && !s.startsWith(MASK_PREFIX) && s.includes('••••'));
}

function isSensitiveHeader(headerName, headerVal = '') {
  const name = cleanStr(headerName);
  const val = cleanStr(headerVal);
  return SENSITIVE_HEADER_NAME_RE.test(name) || SENSITIVE_HEADER_VAL_RE.test(val);
}

function maskProxyUrl(proxyUrl) {
  const raw = cleanStr(proxyUrl);
  if (!raw) return '';
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
  let parsed;
  try {
    parsed = new URL(hasScheme ? raw : `http://${raw}`);
  } catch {
    return raw;
  }
  if (!parsed.password) return raw;
  const decodedPwd = decodeURIComponent(parsed.password);
  const maskedPwd = maskSingleSecret(decodedPwd);
  const userPart = parsed.username ? `${parsed.username}:${maskedPwd}@` : `:${maskedPwd}@`;
  const pathPart = parsed.pathname === '/' && !raw.endsWith('/') ? '' : parsed.pathname;
  const prefix = hasScheme ? `${parsed.protocol}//` : '';
  return `${prefix}${userPart}${parsed.host}${pathPart}${parsed.search || ''}`;
}

function maskProfileExtraHeaders(extraHeaders) {
  if (!extraHeaders || typeof extraHeaders !== 'object' || Array.isArray(extraHeaders)) return {};
  const out = {};
  for (const [k, v] of Object.entries(extraHeaders)) {
    const val = cleanStr(v);
    if (val && isSensitiveHeader(k, val)) {
      out[k] = maskSingleSecret(val);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function normalizeOriginForBinding(rawUrl, providerId = '', defaultBaseUrl = '') {
  let text = cleanStr(rawUrl).replace(/#$/, '').trim();
  if (!text && providerId && LLM_PROVIDER_DEFAULT_URLS[providerId]) {
    text = LLM_PROVIDER_DEFAULT_URLS[providerId];
  }
  if (!text && defaultBaseUrl) {
    text = cleanStr(defaultBaseUrl);
  }
  if (!text) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    const hostToken = text.split('/')[0].split(':')[0];
    text = `${isLocalHostname(hostToken) ? 'http://' : 'https://'}${text.replace(/^\/+/, '')}`;
  }
  try {
    const parsed = new URL(text);
    return parsed.origin.toLowerCase();
  } catch {
    return text.toLowerCase().replace(/\/+$/, '');
  }
}

function splitKeyPool(raw) {
  const list = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/[\r\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = cleanStr(item).replace(/^['"`]+|['"`]+$/g, '').replace(/^bearer\s+/i, '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function parseWidthHeightFromSizeKey(sizeKey, fallbackW = 832, fallbackH = 1216) {
  const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(cleanStr(sizeKey));
  if (m) {
    const w = Math.round(clamp(Number(m[1]), 64, 4096));
    const h = Math.round(clamp(Number(m[2]), 64, 4096));
    return [w, h];
  }
  return [fallbackW, fallbackH];
}

function snap64(val, min = 512, max = 2048, fallback = 832) {
  const num = parseFiniteNumber(val);
  if (num === null) return fallback;
  return Math.round(clamp(num, min, max, fallback) / 64) * 64;
}

function normalizeSizeMode(raw, fallback = 'auto') {
  const s = cleanStr(raw).toLowerCase();
  if (!s) return fallback;
  if (s === 'auto' || s === 'custom') return s;
  if (VALID_SIZE_MODES.has(s)) return s;
  if (/^\d+\s*[x×]\s*\d+$/i.test(s)) {
    const [w, h] = parseWidthHeightFromSizeKey(s, 832, 1216);
    const snapped = `${snap64(w, 512, 4096, 832)}x${snap64(h, 512, 4096, 1216)}`;
    return VALID_SIZE_MODES.has(snapped) ? snapped : 'custom';
  }
  return fallback;
}

function normalizeSeed(raw) {
  const n = parseFiniteNumber(raw);
  if (n === null || n <= 0) return '';
  return String(Math.floor(n));
}

function normalizeUcPresetValue(raw, fallback = 4) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean' || Array.isArray(raw)) return fallback;
  if (typeof raw === 'object' && !(raw instanceof Number)) return fallback;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.round(clamp(raw, 0, 4, fallback));
  }
  const s = cleanStr(raw).toLowerCase();
  if (!s) return fallback;
  if (s === 'heavy' || s === '0') return 0;
  if (s === 'light' || s === '1') return 1;
  if (s === 'furry' || s === 'furry focus' || s === 'furry_focus' || s === '2') return 2;
  if (s === 'human' || s === 'human focus' || s === 'human_focus' || s === '3') return 3;
  if (s === 'none' || s === '4') return 4;
  const num = parseFiniteNumber(s);
  if (num !== null) {
    return Math.round(clamp(num, 0, 4, fallback));
  }
  return fallback;
}

function normalizePromptSlot(raw, stepKey) {
  const s = cleanStr(raw);
  if (!s) return '';
  if (isLegacyDefaultPrompt(stepKey, s)) return '';
  return s;
}

function normalizeChainEntry(rawChain, idx = 0) {
  const c = rawChain && typeof rawChain === 'object' ? rawChain : {};
  const id = cleanStr(c.id || `chain_${idx + 1}`);
  const name = cleanStr(c.name || c.label || id);
  const rawAliases = Array.isArray(c.aliases)
    ? c.aliases
    : (typeof c.aliases === 'string' ? c.aliases.split(/[,，]+/) : []);
  const aliases = Array.from(new Set(rawAliases.map((a) => cleanStr(a)).filter(Boolean)));
  return {
    id,
    name,
    positive_prefix: String(c.positive_prefix ?? ''),
    positive_suffix: String(c.positive_suffix ?? ''),
    negative: String(c.negative ?? ''),
    style_summary: cleanStr(c.style_summary || c.notes || ''),
    aliases,
  };
}

function ensureUserChainsInitialized(cfg, raw = null) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const hasExplicitChains = Array.isArray(raw?.chains);
  if (cfg.chainsInitialized === true || hasExplicitChains) {
    const srcList = Array.isArray(cfg.chains) ? cfg.chains : [];
    const seen = new Set();
    cfg.chains = srcList
      .filter((c) => c && typeof c === 'object')
      .map((c, idx) => normalizeChainEntry(c, idx))
      .filter((c) => {
        if (!c.id || seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
    cfg.chainsInitialized = true;
    return cfg;
  }

  const ovMap = (cfg.chainTagOverrides && typeof cfg.chainTagOverrides === 'object') ? cfg.chainTagOverrides : {};
  const merged = [];
  const seen = new Set();

  for (const builtin of listChains()) {
    if (!builtin || typeof builtin !== 'object') continue;
    const applied = applyChainOverrides(builtin, ovMap);
    const norm = normalizeChainEntry(applied, merged.length);
    if (norm.id && !seen.has(norm.id)) {
      seen.add(norm.id);
      merged.push(norm);
    }
  }

  const legacyCustom = Array.isArray(cfg.customChains) ? cfg.customChains : [];
  for (let i = 0; i < legacyCustom.length; i += 1) {
    const c = legacyCustom[i];
    if (!c || typeof c !== 'object') continue;
    const applied = applyChainOverrides(c, ovMap);
    const norm = normalizeChainEntry(applied, merged.length + i);
    if (norm.id && !seen.has(norm.id)) {
      seen.add(norm.id);
      merged.push(norm);
    }
  }

  cfg.chains = merged;
  cfg.chainsInitialized = true;
  return cfg;
}

const QUALITY_TAG_RE = /^(?:masterpiece|best quality|very aesthetic|absurdres|highres|amazing quality|ultra-detailed|highly detailed|newest|official art|year 20\d{2})$/i;
const ARTIST_TAG_RE = /(?:^|\b)(?:artist\s*:|by\s+[a-z0-9_]+|draw\s+(?:body|eyes)\s+like|painting\s+like)/i;

function splitPresetTokensLoose(rawText) {
  return String(rawText || '')
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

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

function makeChainSlugId(baseName, idx = 0) {
  const slug = cleanStr(baseName)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'imported';
  return `chain_${slug}_${Date.now().toString(36)}_${idx + 1}`;
}

function extractChainFromObject(obj, fallbackName = '', idx = 0) {
  if (!obj || typeof obj !== 'object') return null;

  // ③ NovelAI 官方图片元数据 JSON
  const isNaiMeta = Boolean(
    obj.v4_prompt
    || (typeof obj.prompt === 'string' && (obj.uc !== undefined || obj.v4_negative_prompt !== undefined)
      && (obj.steps !== undefined || obj.sampler !== undefined || obj.scale !== undefined || obj.noise_schedule !== undefined || obj.model !== undefined)),
  );
  if (isNaiMeta) {
    const rawPrompt = cleanStr(obj.v4_prompt?.caption?.base_caption ?? obj.prompt ?? obj.input);
    const rawUc = cleanStr(obj.v4_negative_prompt?.caption?.base_caption ?? obj.uc ?? obj.negative_prompt);
    const tokens = splitPresetTokensLoose(rawPrompt);
    const qualTokens = [];
    const artistTokens = [];
    for (const tok of tokens) {
      const bare = tok.replace(/^-?\d+(?:\.\d+)?::|::$/g, '').replace(/^\{+|\}+$/g, '').trim();
      if (ARTIST_TAG_RE.test(tok)) artistTokens.push(tok);
      else if (QUALITY_TAG_RE.test(bare)) qualTokens.push(tok);
    }
    const positivePrefix = mergePrefixAndArtist(qualTokens.join(', '), artistTokens.join(', ')) || rawPrompt;
    if (!positivePrefix && !rawUc) return null;
    const name = cleanStr(obj.name || obj.title || fallbackName || `NAI 元数据导入 ${idx + 1}`);
    return {
      sourceType: 'novelai_metadata',
      chain: normalizeChainEntry({
        id: cleanStr(obj.id) || makeChainSlugId(name, idx),
        name,
        positive_prefix: positivePrefix,
        positive_suffix: '',
        negative: rawUc || DEFAULT_NEGATIVE_PROMPT,
        style_summary: '从 NovelAI 图片元数据导入',
        aliases: [],
      }, idx),
    };
  }

  // ① / ② 绘幕画师串 JSON 或 智绘姬 / 酒馆主流 NAI 绘图预设 JSON
  const pCfg = (obj.prompt_config && typeof obj.prompt_config === 'object') ? obj.prompt_config : {};
  const gCfg = (obj.generation_params && typeof obj.generation_params === 'object')
    ? obj.generation_params
    : ((obj.parameters && typeof obj.parameters === 'object')
      ? obj.parameters
      : ((obj.params && typeof obj.params === 'object')
        ? obj.params
        : ((obj.nai_params && typeof obj.nai_params === 'object') ? obj.nai_params : {})));
  const flat = Object.assign({}, obj, pCfg, gCfg);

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

  const isZhihuiji = Boolean(
    obj.prompt_config
    || obj.generation_params
    || flat.artist !== undefined
    || flat.artist_string !== undefined
    || flat.artistString !== undefined
    || flat.fixedPrompt !== undefined
    || flat.prependPrompt !== undefined
    || flat.qualityPrefix !== undefined
    || flat.uc !== undefined
    || flat.undesired_content !== undefined,
  );

  const rawPrefix = flat.positive_prefix ?? flat.prefix ?? flat.qualityPrefix ?? flat.quality_prefix ?? flat.qualityTags ?? flat.fixedPrompt ?? flat.prependPrompt ?? '';
  const rawArtist = flat.artistString ?? flat.artist_string ?? flat.artist ?? flat.artists ?? flat.style_prompt ?? '';
  const artistStr = Array.isArray(rawArtist) ? rawArtist.map((s) => cleanStr(s)).filter(Boolean).join(', ') : cleanStr(rawArtist);
  const positivePrefix = mergePrefixAndArtist(rawPrefix, artistStr);
  const positiveSuffix = cleanStr(flat.positive_suffix ?? flat.positiveSuffix ?? flat.suffix ?? flat.appendPrompt ?? '');
  const rawNeg = flat.negative ?? flat.negative_prompt ?? flat.negativePrompt ?? flat.uc ?? flat.undesired_content;
  const negative = rawNeg !== undefined ? String(rawNeg) : DEFAULT_NEGATIVE_PROMPT;

  if (!positivePrefix && !positiveSuffix && !cleanStr(rawNeg)) return null;

  const name = cleanStr(flat.name || flat.label || flat.preset_name || flat.title || fallbackName || `导入画师串 ${idx + 1}`);
  const id = cleanStr(obj.id) || makeChainSlugId(name, idx);
  return {
    sourceType: isZhihuiji ? 'zhihuiji_nai' : 'cineframe_chain',
    chain: normalizeChainEntry({
      id,
      name,
      positive_prefix: positivePrefix,
      positive_suffix: positiveSuffix,
      negative,
      style_summary: cleanStr(flat.style_summary || flat.description || flat.notes || ''),
      aliases: Array.isArray(flat.aliases) ? flat.aliases : [],
    }, idx),
  };
}

function parseExternalArtistChain(rawInput, fallbackName = '') {
  let obj = rawInput;
  let fbName = cleanStr(fallbackName);
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    if (!fbName && typeof obj.fallbackName === 'string') fbName = cleanStr(obj.fallbackName);
    if (obj.raw !== undefined && Object.keys(obj).length <= 2) obj = obj.raw;
    else if (obj.data !== undefined && Object.keys(obj).length <= 2) obj = obj.data;
    else if (obj.json !== undefined && Object.keys(obj).length <= 2) obj = obj.json;
  }

  let parsed = (obj && typeof obj === 'object') ? obj : null;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed) {
      return { ok: false, error: '画师串内容不能为空', chains: [] };
    }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        try {
          parsed = parseLooseJson(trimmed);
        } catch {
          parsed = null;
        }
      }
    }
    if (!parsed || typeof parsed !== 'object') {
      // ④ 纯文本画师串
      const name = fbName || '纯文本导入画师串';
      return {
        ok: true,
        sourceType: 'plain_text',
        chains: [
          normalizeChainEntry({
            id: makeChainSlugId(name, 0),
            name,
            positive_prefix: trimmed,
            positive_suffix: '',
            negative: DEFAULT_NEGATIVE_PROMPT,
            style_summary: '纯文本导入画师串',
            aliases: [],
          }, 0),
        ],
      };
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: '无法识别的画师串数据结构', chains: [] };
  }

  const list = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed.chains)
      ? parsed.chains
      : (Array.isArray(parsed.customChains)
        ? parsed.customChains
        : (Array.isArray(parsed.presets) || Array.isArray(parsed.drawingPresets)
          ? (parsed.presets || parsed.drawingPresets)
          : [parsed])));

  const chains = [];
  let detectedType = 'cineframe_chain';
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (typeof item === 'string' && item.trim()) {
      const name = fbName || `导入画师串 ${i + 1}`;
      chains.push(normalizeChainEntry({
        id: makeChainSlugId(name, i),
        name,
        positive_prefix: item.trim(),
        positive_suffix: '',
        negative: DEFAULT_NEGATIVE_PROMPT,
        style_summary: '纯文本导入画师串',
        aliases: [],
      }, i));
      continue;
    }
    const extracted = extractChainFromObject(item, fbName, i);
    if (extracted) {
      detectedType = extracted.sourceType;
      chains.push(extracted.chain);
    }
  }

  if (chains.length === 0) {
    return { ok: false, error: '未在内容中识别出有效的画师串或正反词预设字段', chains: [] };
  }

  return {
    ok: true,
    sourceType: detectedType,
    chains,
  };
}

const BUILTIN_WRITER_PRESETS = [
  {
    id: 'builtin_writer_standard',
    name: '标准建书 · 世界观与角色服装',
    description: '专注提取宏观时代与世界观防穿帮背景、玩家设定、登场角色外貌 DNA 与多场合纯粹服装衣橱，不生成临时地点、器具道具、光效与多余规则',
    builtin: true,
    systemPrompt: DEFAULT_WORLDBOOK_WRITER_PROMPT,
  },
  {
    id: 'builtin_writer_deep_lore',
    name: '深度衣橱 · 多套服装与配角补完',
    description: '专为第 2~3 轮精修打造：集中补全未建档配角角色与扩充各角色的居家服、礼服、制服、泳装及私密装束等多情境服装，不挖掘器具、光效与地点',
    builtin: true,
    systemPrompt: DEEP_LORE_WRITER_PROMPT,
  },
];

function normalizeWriterPreset(raw, idx = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = cleanStr(src.id || `writer_preset_${idx + 1}`);
  return {
    id,
    name: cleanStr(src.name || id),
    description: cleanStr(src.description || ''),
    systemPrompt: String(src.systemPrompt ?? src.prompt ?? '').trim(),
  };
}

function normalizeCardWorldbookMap(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawMap)) {
    const key = cleanStr(k);
    const val = cleanStr(v);
    if (key && val) out[key] = val;
  }
  return out;
}

function normalizeNaiParamsBlock(naiSrc = {}, defNai = {}) {
  const src = naiSrc && typeof naiSrc === 'object' ? naiSrc : {};
  const rawSched = src.noiseSchedule !== undefined ? src.noiseSchedule : src.noise_schedule;
  const rawRescale = src.cfgRescale !== undefined ? src.cfgRescale : src.cfg_rescale;
  const rawScale = src.scale !== undefined ? src.scale : src.cfg_scale;
  const rawUcPreset = src.ucPreset !== undefined ? src.ucPreset : src.uc_preset;
  const rawQualToggle = src.qualityToggle !== undefined ? src.qualityToggle : src.quality_toggle;
  const rawV5 = src.v5Compat !== undefined ? src.v5Compat : src.v5RelaySanitize;

  const sizeMode = normalizeSizeMode(src.sizeMode ?? src.size, defNai.sizeMode || 'auto');
  const wNum = parseFiniteNumber(src.width);
  const hNum = parseFiniteNumber(src.height);
  let width = wNum !== null
    ? snap64(wNum, 512, 2048, defNai.width ?? 832)
    : (defNai.width ?? 832);
  let height = hNum !== null
    ? snap64(hNum, 512, 2048, defNai.height ?? 1216)
    : (defNai.height ?? 1216);

  if (src.width === undefined && src.height === undefined && /^\d+\s*[x×]\s*\d+$/i.test(sizeMode)) {
    const [pw, ph] = parseWidthHeightFromSizeKey(sizeMode, width, height);
    width = snap64(pw, 512, 2048, width);
    height = snap64(ph, 512, 2048, height);
  }

  const stepsNum = parseFiniteNumber(src.steps);
  const scaleNum = parseFiniteNumber(rawScale);
  const rescaleNum = parseFiniteNumber(rawRescale);

  return {
    model: cleanStr(src.model || defNai.model || 'nai-diffusion-5-full'),
    sizeMode,
    width,
    height,
    steps: stepsNum !== null
      ? Math.round(clamp(stepsNum, 1, 50))
      : (defNai.steps ?? 28),
    scale: scaleNum !== null
      ? clamp(scaleNum, 0, 20)
      : (defNai.scale ?? 5.5),
    cfgRescale: rescaleNum !== null
      ? clamp(rescaleNum, 0, 1)
      : (defNai.cfgRescale ?? 0),
    sampler: cleanStr(src.sampler || defNai.sampler || 'k_euler_ancestral'),
    noiseSchedule: cleanStr(rawSched || defNai.noiseSchedule || 'karras'),
    variety: src.variety !== undefined ? Boolean(src.variety) : Boolean(defNai.variety),
    smea: src.smea !== undefined ? Boolean(src.smea) : (src.sm !== undefined ? Boolean(src.sm) : Boolean(defNai.smea)),
    dyn: src.dyn !== undefined ? Boolean(src.dyn) : (src.sm_dyn !== undefined ? Boolean(src.sm_dyn) : Boolean(defNai.dyn)),
    qualityToggle: rawQualToggle !== undefined ? Boolean(rawQualToggle) : Boolean(defNai.qualityToggle),
    ucPreset: normalizeUcPresetValue(rawUcPreset, defNai.ucPreset ?? 4),
    useCoords: src.useCoords !== undefined ? Boolean(src.useCoords) : (defNai.useCoords !== undefined ? Boolean(defNai.useCoords) : true),
    v5Compat: rawV5 !== undefined ? Boolean(rawV5) : (defNai.v5Compat !== undefined ? Boolean(defNai.v5Compat) : true),
    seed: normalizeSeed(src.seed !== undefined ? src.seed : defNai.seed),
  };
}

function createDefaultConfig() {
  return {
    schemaVersion: 4,
    enabled: true,
    triggerMode: 'manual',
    triggerScope: 'all',
    ratingCap: 'X',
    reviewPauseStage: 'none',
    enrichmentLevel: 'cinematic',
    promptFormat: 'mixed',
    activeEngine: 'nai',
    activeChainId: '2.5d串',
    chainsInitialized: false,
    chains: [],
    cardWorldbookMap: {},
    activeWriterPresetId: 'builtin_writer_standard',
    writerPresets: [],
    writerKnowledge: deepClone(DEFAULT_WRITER_KNOWLEDGE_CONFIG),
    artistPlacement: 'after_prefix',
    lockChainParams: false,
    extraPositive: '',
    extraNegative: '',
    chainTagOverrides: {},
    cooldownMs: 4500,
    prompts: {
      step1: '',
      writer: '',
      step2: '',
      step3: '',
    },
    nai: {
      mode: 'official',
      baseUrl: 'https://image.novelai.net',
      proxyUrl: '',
      apiKey: '',
      keys: [],
      keyCursor: 0,
      model: 'nai-diffusion-5-full',
      sizeMode: 'auto',
      width: 832,
      height: 1216,
      steps: 28,
      scale: 5.5,
      cfgRescale: 0,
      sampler: 'k_euler_ancestral',
      noiseSchedule: 'karras',
      variety: false,
      smea: false,
      dyn: false,
      qualityToggle: false,
      ucPreset: 4,
      useCoords: true,
      v5Compat: true,
      seed: '',
    },
    comfyui: {
      baseUrl: 'http://127.0.0.1:8188',
      workflowMode: 'builtin',
      ckptName: 'NoobAI-XL-v1.1.safetensors',
      samplerName: 'euler_ancestral',
      scheduler: 'normal',
      steps: 28,
      cfg: 5.5,
      sizeMode: 'auto',
      sizeKey: '832x1216',
      width: 832,
      height: 1216,
      customWorkflowJson: '',
      nodeMap: {
        positiveNodeId: '6',
        negativeNodeId: '7',
        samplerNodeId: '3',
        sizeNodeId: '5',
        checkpointNodeId: '4',
        char1NodeId: '',
        char2NodeId: '',
      },
      useBreakSeparator: true,
      seed: '',
    },
    llm: {
      activeProfileId: 'tavern_host',
      profiles: [],
      slots: {
        step1: 'tavern_host',
        writer: 'tavern_host',
        step2: 'tavern_host',
        step3: 'tavern_host',
      },
      slotReasoningEffort: {
        step1: 'inherit',
        writer: 'inherit',
        step2: 'inherit',
        step3: 'inherit',
      },
      jailbreakOn: true,
      jailbreakPrompt: '',
      jailbreakInitialized: true,
    },
    runtime: {
      proxyUrl: '',
      timeoutMs: 120000,
      maxImagesPerTurn: 2,
      autoInjectAnchor: true,
    },
  };
}

function normalizeProfile(rawProf, fallbackProf) {
  const src = rawProf && typeof rawProf === 'object' ? rawProf : {};
  const fb = fallbackProf || {};
  const id = cleanStr(src.id || fb.id || `prof_${Date.now()}`);
  const providerId = cleanStr(src.providerId || fb.providerId || 'openai_compat');
  const protocol = cleanStr(src.protocol || fb.protocol || (providerId === 'tavern_host' ? 'tavern' : 'openai'));
  return {
    id,
    name: cleanStr(src.name || fb.name || id),
    providerId,
    protocol,
    baseUrl: cleanStr(src.baseUrl !== undefined ? src.baseUrl : fb.baseUrl),
    apiKey: cleanStr(src.apiKey !== undefined ? src.apiKey : fb.apiKey),
    keyCursor: (() => {
      const kc = parseFiniteNumber(src.keyCursor ?? fb.keyCursor);
      return kc !== null ? Math.max(0, Math.floor(kc)) : 0;
    })(),
    model: cleanStr(src.model !== undefined ? src.model : fb.model),
    temperature: (() => {
      const t = parseFiniteNumber(src.temperature);
      return t !== null ? clamp(t, 0, 2) : (fb.temperature ?? 0.5);
    })(),
    maxTokens: (() => {
      const mt = parseFiniteNumber(src.maxTokens ?? fb.maxTokens);
      return Math.max(128, Math.floor(mt !== null && mt > 0 ? mt : 2400));
    })(),
    reasoningEffort: normalizeReasoningEffort(
      src.reasoningEffort !== undefined ? src.reasoningEffort : fb.reasoningEffort,
      { allowInherit: false, fallback: 'auto' },
    ),
    stream: src.stream !== undefined ? Boolean(src.stream) : Boolean(fb.stream),
    keepRaw: src.keepRaw !== undefined ? Boolean(src.keepRaw) : Boolean(fb.keepRaw),
    supportsModels: src.supportsModels !== undefined ? Boolean(src.supportsModels) : (fb.supportsModels !== false),
    lockMaxTokens: src.lockMaxTokens !== undefined ? Boolean(src.lockMaxTokens) : Boolean(fb.lockMaxTokens),
    extraHeaders: (src.extraHeaders && typeof src.extraHeaders === 'object' && !Array.isArray(src.extraHeaders))
      ? deepClone(src.extraHeaders)
      : deepClone(fb.extraHeaders || {}),
  };
}

function normalizeConfig(raw) {
  const def = createDefaultConfig();
  const src = raw && typeof raw === 'object' ? raw : {};

  const out = deepClone(def);
  out.enabled = src.enabled !== undefined ? Boolean(src.enabled) : def.enabled;
  out.triggerMode = src.triggerMode === 'auto' ? 'auto' : 'manual';
  out.triggerScope = normalizeTriggerScope(src.triggerScope, 'all');
  if (String(src.ratingCap || '').trim().toLowerCase() === 'auto') {
    out.ratingCap = 'auto';
  } else {
    out.ratingCap = normalizeRating(src.ratingCap, def.ratingCap);
  }
  const pauseRaw = src.reviewPauseStage;
  if (pauseRaw === 'after_plan' || pauseRaw === 'after_step2') out.reviewPauseStage = 'after_step2';
  else if (pauseRaw === 'after_expand' || pauseRaw === 'after_step3') out.reviewPauseStage = 'after_step3';
  else out.reviewPauseStage = 'none';
  out.enrichmentLevel = normalizeEnrichmentLevel(src.enrichmentLevel, def.enrichmentLevel);
  out.promptFormat = normalizePromptFormat(src.promptFormat, def.promptFormat);

  // Top-level + legacy src.image compatible fields
  const imgSrc = src.image && typeof src.image === 'object' ? src.image : {};
  const rawEngine = src.activeEngine ?? imgSrc.activeEngine;
  out.activeEngine = rawEngine === 'comfyui' ? 'comfyui' : 'nai';

  const rawChainId = src.activeChainId !== undefined ? src.activeChainId : imgSrc.chainId;
  if (rawChainId !== undefined) {
    const cleanedChain = cleanStr(rawChainId);
    out.activeChainId = (!cleanedChain || cleanedChain.toLowerCase() === 'none') ? 'none' : cleanedChain;
  } else {
    out.activeChainId = def.activeChainId;
  }

  out.chainsInitialized = src.chainsInitialized !== undefined ? Boolean(src.chainsInitialized) : false;
  if (Array.isArray(src.chains)) {
    out.chains = src.chains
      .filter((c) => c && typeof c === 'object')
      .map((c, idx) => normalizeChainEntry(c, idx));
    out.chainsInitialized = true;
  }

  out.cardWorldbookMap = normalizeCardWorldbookMap(src.cardWorldbookMap);
  out.activeWriterPresetId = cleanStr(src.activeWriterPresetId || def.activeWriterPresetId) || def.activeWriterPresetId;
  if (Array.isArray(src.writerPresets)) {
    const seenWp = new Set();
    out.writerPresets = src.writerPresets
      .filter((wp) => wp && typeof wp === 'object')
      .map((wp, idx) => normalizeWriterPreset(wp, idx))
      .filter((wp) => {
        if (!wp.id || wp.id.startsWith('builtin_') || seenWp.has(wp.id)) return false;
        seenWp.add(wp.id);
        return true;
      });
  }
  out.writerKnowledge = normalizeWriterKnowledgeConfig(src.writerKnowledge);

  const rawPlacement = src.artistPlacement !== undefined ? src.artistPlacement : src.chainPosition;
  out.artistPlacement = rawPlacement === 'after_base' ? 'after_base' : 'after_prefix';

  // 画师串彻底去参数化，强制不劫持玩家生图参数
  out.lockChainParams = false;
  out.extraPositive = cleanStr(src.extraPositive !== undefined ? src.extraPositive : imgSrc.extraPositive);
  out.extraNegative = cleanStr(src.extraNegative !== undefined ? src.extraNegative : imgSrc.extraNegative);

  // 若尚未迁移用户画师串，读取旧版 customChains / chainTagOverrides / styleOverride 进行一次性平滑迁移
  const rawOverrides = src.chainTagOverrides ?? imgSrc.chainTagOverrides;
  const normalizedOverrides = (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides))
    ? deepClone(rawOverrides)
    : {};
  if (!out.chainsInitialized && !Array.isArray(src.chains)) {
    const legacyCustom = Array.isArray(src.customChains)
      ? src.customChains.filter((c) => c && typeof c === 'object').map((c, idx) => normalizeChainEntry(c, idx))
      : [];
    const styleCid = cleanStr(src.styleOverrideChainId);
    if (styleCid) {
      const muted = (src.mutedStyleTags && typeof src.mutedStyleTags === 'object' && !Array.isArray(src.mutedStyleTags))
        ? src.mutedStyleTags
        : {};
      const hasMuted = Array.isArray(muted[styleCid]) && muted[styleCid].length > 0;
      const effPrefix = src.effectiveStylePrefix != null ? String(src.effectiveStylePrefix) : '';
      const hasPrefixOv = src.styleOverridePrefix != null;
      const hasSuffixOv = src.styleOverrideSuffix != null;
      if ((hasPrefixOv || hasSuffixOv || (hasMuted && effPrefix)) && !normalizedOverrides[styleCid]) {
        const ov = {};
        if (hasMuted && effPrefix) ov.customPrefix = effPrefix;
        else if (hasPrefixOv) ov.customPrefix = String(src.styleOverridePrefix);
        if (hasSuffixOv) ov.customSuffix = String(src.styleOverrideSuffix);
        normalizedOverrides[styleCid] = ov;
      }
    }
    out.customChains = legacyCustom;
    out.chainTagOverrides = normalizedOverrides;
  } else {
    out.chainTagOverrides = normalizedOverrides;
  }

  ensureUserChainsInitialized(out, src);
  delete out.customChains;
  delete out.styleOverrideChainId;
  delete out.styleOverridePrefix;
  delete out.styleOverrideSuffix;
  delete out.mutedStyleTags;
  delete out.effectiveStylePrefix;

  const rawCooldown = src.cooldownMs !== undefined ? src.cooldownMs : imgSrc.cooldownMs;
  const cooldownNum = parseFiniteNumber(rawCooldown);
  if (cooldownNum !== null) {
    out.cooldownMs = clamp(cooldownNum, 0, 60000);
  }

  // Prompts (top-level or legacy src.llm.prompts; v1/v2/v3/v4 legacy defaults auto-cleared to '' to use v5 defaults)
  const promptsSrc = (src.prompts && typeof src.prompts === 'object')
    ? src.prompts
    : ((src.llm?.prompts && typeof src.llm.prompts === 'object') ? src.llm.prompts : null);
  if (promptsSrc) {
    const normStep1 = normalizePromptSlot(promptsSrc.step1, 'step1');
    const normWriter = promptsSrc.writer !== undefined
      ? normalizePromptSlot(promptsSrc.writer, 'writer')
      : normStep1;
    out.prompts = {
      step1: normStep1 || normWriter,
      writer: normWriter,
      step2: normalizePromptSlot(promptsSrc.step2, 'step2'),
      step3: normalizePromptSlot(promptsSrc.step3, 'step3'),
    };
  }

  // NAI
  const naiSrc = (src.nai && typeof src.nai === 'object') ? src.nai : imgSrc.nai;
  if (naiSrc && typeof naiSrc === 'object') {
    out.nai.mode = naiSrc.mode === 'relay' ? 'relay' : 'official';
    out.nai.baseUrl = cleanStr(naiSrc.baseUrl || def.nai.baseUrl).replace(/\/+$/, '');
    out.nai.proxyUrl = cleanStr(naiSrc.proxyUrl);

    let keys = [];
    if (Array.isArray(naiSrc.keys)) {
      keys = splitKeyPool(naiSrc.keys);
      if (keys.length === 0 && cleanStr(naiSrc.apiKey)) {
        // 兼容仅传 apiKey 而 keys 为默认空数组的调用方
        keys = splitKeyPool(naiSrc.apiKey);
      }
    } else if (naiSrc.apiKey !== undefined) {
      keys = splitKeyPool(naiSrc.apiKey);
    }
    out.nai.keys = keys;
    out.nai.apiKey = keys[0] || '';
    out.nai.keyCursor = (() => {
      const kc = parseFiniteNumber(naiSrc.keyCursor);
      return kc !== null ? Math.max(0, Math.floor(kc)) : 0;
    })();

    Object.assign(out.nai, normalizeNaiParamsBlock(naiSrc, def.nai));
  }

  // ComfyUI
  const comfySrc = (src.comfyui && typeof src.comfyui === 'object') ? src.comfyui : imgSrc.comfyui;
  if (comfySrc && typeof comfySrc === 'object') {
    out.comfyui.baseUrl = cleanStr(comfySrc.baseUrl || def.comfyui.baseUrl).replace(/\/+$/, '');
    const wfMode = comfySrc.workflowMode ?? comfySrc.mode;
    out.comfyui.workflowMode = wfMode === 'custom' ? 'custom' : 'builtin';
    out.comfyui.ckptName = cleanStr(comfySrc.ckptName ?? comfySrc.checkpoint ?? def.comfyui.ckptName);
    out.comfyui.samplerName = cleanStr(comfySrc.samplerName ?? comfySrc.sampler_name ?? def.comfyui.samplerName);
    out.comfyui.scheduler = cleanStr(comfySrc.scheduler || def.comfyui.scheduler);
    const comfyStepsNum = parseFiniteNumber(comfySrc.steps);
    const comfyCfgNum = parseFiniteNumber(comfySrc.cfg);
    out.comfyui.steps = comfyStepsNum !== null ? Math.round(clamp(comfyStepsNum, 1, 150)) : def.comfyui.steps;
    out.comfyui.cfg = comfyCfgNum !== null ? clamp(comfyCfgNum, 1, 30) : def.comfyui.cfg;
    out.comfyui.sizeMode = normalizeSizeMode(comfySrc.sizeMode, def.comfyui.sizeMode);

    const rawSizeKey = cleanStr(comfySrc.sizeKey);
    if (comfySrc.width === undefined && comfySrc.height === undefined && rawSizeKey && /^\d+\s*[x×]\s*\d+$/i.test(rawSizeKey)) {
      const [w, h] = parseWidthHeightFromSizeKey(rawSizeKey, def.comfyui.width, def.comfyui.height);
      out.comfyui.width = snap64(w, 512, 4096, def.comfyui.width);
      out.comfyui.height = snap64(h, 512, 4096, def.comfyui.height);
      out.comfyui.sizeKey = `${out.comfyui.width}x${out.comfyui.height}`;
    } else {
      const cwNum = parseFiniteNumber(comfySrc.width);
      const chNum = parseFiniteNumber(comfySrc.height);
      out.comfyui.width = cwNum !== null ? snap64(cwNum, 512, 4096, def.comfyui.width) : def.comfyui.width;
      out.comfyui.height = chNum !== null ? snap64(chNum, 512, 4096, def.comfyui.height) : def.comfyui.height;
      out.comfyui.sizeKey = `${out.comfyui.width}x${out.comfyui.height}`;
    }

    out.comfyui.customWorkflowJson = typeof comfySrc.customWorkflowJson === 'string'
      ? comfySrc.customWorkflowJson
      : (comfySrc.customWorkflowJson && typeof comfySrc.customWorkflowJson === 'object' ? JSON.stringify(comfySrc.customWorkflowJson, null, 2) : '');
    out.comfyui.useBreakSeparator = comfySrc.useBreakSeparator !== undefined ? Boolean(comfySrc.useBreakSeparator) : true;
    out.comfyui.seed = normalizeSeed(comfySrc.seed);

    if (comfySrc.nodeMap && typeof comfySrc.nodeMap === 'object') {
      const pickNodeId = (k) => (
        Object.prototype.hasOwnProperty.call(comfySrc.nodeMap, k)
          ? cleanStr(comfySrc.nodeMap[k])
          : def.comfyui.nodeMap[k]
      );
      out.comfyui.nodeMap = {
        positiveNodeId: pickNodeId('positiveNodeId'),
        negativeNodeId: pickNodeId('negativeNodeId'),
        samplerNodeId: pickNodeId('samplerNodeId'),
        sizeNodeId: pickNodeId('sizeNodeId'),
        checkpointNodeId: pickNodeId('checkpointNodeId'),
        char1NodeId: cleanStr(comfySrc.nodeMap.char1NodeId),
        char2NodeId: cleanStr(comfySrc.nodeMap.char2NodeId),
      };
    }
  }

  // LLM
  if (src.llm && typeof src.llm === 'object') {
    const incomingProfiles = Array.isArray(src.llm.profiles) ? src.llm.profiles : [];
    const normList = [];
    const seen = new Set();
    for (const p of incomingProfiles) {
      if (!p || typeof p !== 'object') continue;
      const np = normalizeProfile(p);
      if (np.id === 'tavern_host') continue;
      if (!seen.has(np.id)) {
        seen.add(np.id);
        normList.push(np);
      }
    }
    out.llm.profiles = normList;

    const activeId = cleanStr(src.llm.activeProfileId || out.llm.activeProfileId);
    out.llm.activeProfileId = (activeId === 'tavern_host' || out.llm.profiles.some((p) => p.id === activeId))
      ? activeId
      : 'tavern_host';

    const validProfileIds = new Set(out.llm.profiles.map((p) => p.id));
    const resolveValidSlot = (rawSlotId) => {
      const id = cleanStr(rawSlotId) || 'tavern_host';
      if (id === 'tavern_host' || validProfileIds.has(id)) return id;
      return 'tavern_host';
    };

    const slotsSrc = src.llm.slots && typeof src.llm.slots === 'object' ? src.llm.slots : {};
    const sbSrc = src.llm.stageBindings && typeof src.llm.stageBindings === 'object' ? src.llm.stageBindings : {};
    const writerSlot = resolveValidSlot(slotsSrc.writer || slotsSrc.step1 || sbSrc.recognize);
    const step1Slot = resolveValidSlot(slotsSrc.step1 || slotsSrc.writer || sbSrc.recognize);
    out.llm.slots = {
      step1: step1Slot,
      writer: writerSlot,
      step2: resolveValidSlot(slotsSrc.step2 || sbSrc.plan),
      step3: resolveValidSlot(slotsSrc.step3 || sbSrc.expand),
    };

    const slotReSrc = src.llm.slotReasoningEffort && typeof src.llm.slotReasoningEffort === 'object'
      ? src.llm.slotReasoningEffort
      : {};
    const writerRe = normalizeReasoningEffort(
      slotReSrc.writer !== undefined ? slotReSrc.writer : slotReSrc.step1,
      { allowInherit: true, fallback: 'inherit' },
    );
    const step1Re = normalizeReasoningEffort(
      slotReSrc.step1 !== undefined ? slotReSrc.step1 : slotReSrc.writer,
      { allowInherit: true, fallback: 'inherit' },
    );
    out.llm.slotReasoningEffort = {
      step1: step1Re,
      writer: writerRe,
      step2: normalizeReasoningEffort(slotReSrc.step2, { allowInherit: true, fallback: 'inherit' }),
      step3: normalizeReasoningEffort(slotReSrc.step3, { allowInherit: true, fallback: 'inherit' }),
    };

    const rawJbPrompt = cleanStr(src.llm.jailbreakPrompt);
    const hasJbInit = Boolean(src.llm.jailbreakInitialized);
    const isLegacyUninitOff = !hasJbInit && src.llm.jailbreakOn === false && !rawJbPrompt;
    out.llm.jailbreakPrompt = rawJbPrompt;
    out.llm.jailbreakOn = isLegacyUninitOff
      ? true
      : (src.llm.jailbreakOn !== undefined ? Boolean(src.llm.jailbreakOn) : true);
    out.llm.jailbreakInitialized = true;
  }

  // Runtime
  if (src.runtime && typeof src.runtime === 'object') {
    out.runtime.proxyUrl = cleanStr(src.runtime.proxyUrl);
    const rtTimeout = parseFiniteNumber(src.runtime.timeoutMs);
    out.runtime.timeoutMs = rtTimeout !== null
      ? Math.round(clamp(rtTimeout, 5000, 600000))
      : def.runtime.timeoutMs;
    const rtMaxImg = parseFiniteNumber(src.runtime.maxImagesPerTurn);
    out.runtime.maxImagesPerTurn = rtMaxImg !== null
      ? Math.round(clamp(rtMaxImg, 1, 4))
      : def.runtime.maxImagesPerTurn;
    out.runtime.autoInjectAnchor = src.runtime.autoInjectAnchor !== undefined ? Boolean(src.runtime.autoInjectAnchor) : true;
  }

  return out;
}

function maskConfigSecrets(cfg) {
  const norm = normalizeConfig(cfg);
  if (norm.llm && Array.isArray(norm.llm.profiles)) {
    for (const p of norm.llm.profiles) {
      p.apiKey = maskSingleSecret(p.apiKey);
      p.extraHeaders = maskProfileExtraHeaders(p.extraHeaders);
    }
  }
  if (norm.nai) {
    norm.nai.keys = (norm.nai.keys || []).map(maskSingleSecret).filter(Boolean);
    norm.nai.apiKey = norm.nai.keys[0] || maskSingleSecret(norm.nai.apiKey);
    norm.nai.proxyUrl = maskProxyUrl(norm.nai.proxyUrl);
  }
  if (norm.runtime) {
    norm.runtime.proxyUrl = maskProxyUrl(norm.runtime.proxyUrl);
  }
  return norm;
}

function resolveIncomingSecret(prevSecret, incomingSecret, { originChanged = false } = {}) {
  if (incomingSecret === undefined) {
    return originChanged ? '' : cleanStr(prevSecret);
  }
  const inc = cleanStr(incomingSecret);
  if (!inc) return '';
  if (isPseudoMaskInput(inc)) {
    throw Object.assign(new Error('检测到无效的掩码占位符，请重新输入完整的 API Key'), { statusCode: 400 });
  }
  if (inc.startsWith(MASK_PREFIX)) {
    if (originChanged) {
      throw Object.assign(new Error('修改接口地址 (Origin) 时禁止沿用已掩码密钥，请重新输入完整 API Key'), { statusCode: 400 });
    }
    const prevClean = cleanStr(prevSecret);
    if (!prevClean) return '';
    if (inc !== maskSingleSecret(prevClean)) {
      throw Object.assign(new Error('密钥掩码已过期或不匹配，请重新输入完整 API Key'), { statusCode: 400 });
    }
    return prevClean;
  }
  return inc;
}

function resolveIncomingProxyUrl(prevProxyUrl, incomingProxyUrl) {
  if (incomingProxyUrl === undefined) return cleanStr(prevProxyUrl);
  const incRaw = cleanStr(incomingProxyUrl);
  if (!incRaw) return '';
  if (isPseudoMaskInput(incRaw)) {
    throw Object.assign(new Error('代理地址中包含无效掩码占位符，请重新输入完整代理地址'), { statusCode: 400 });
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(incRaw);
  let incParsed;
  try {
    incParsed = new URL(hasScheme ? incRaw : `http://${incRaw}`);
  } catch {
    return incRaw;
  }
  if (!incParsed.password) return incRaw;
  const decodedPwd = decodeURIComponent(incParsed.password);
  if (isPseudoMaskInput(decodedPwd)) {
    throw Object.assign(new Error('代理密码包含无效掩码占位符，请重新输入完整密码'), { statusCode: 400 });
  }
  if (!decodedPwd.startsWith(MASK_PREFIX)) {
    return incRaw;
  }
  const prevRaw = cleanStr(prevProxyUrl);
  if (!prevRaw) {
    throw Object.assign(new Error('未找到可继承的代理凭据，请重新输入完整代理密码'), { statusCode: 400 });
  }
  let prevParsed;
  try {
    const prevHasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(prevRaw);
    prevParsed = new URL(prevHasScheme ? prevRaw : `http://${prevRaw}`);
  } catch {
    throw Object.assign(new Error('原代理配置无法匹配，请重新输入完整代理密码'), { statusCode: 400 });
  }
  if (
    prevParsed.protocol !== incParsed.protocol
    || prevParsed.host.toLowerCase() !== incParsed.host.toLowerCase()
    || prevParsed.username !== incParsed.username
  ) {
    throw Object.assign(new Error('修改代理主机或用户名时必须重新输入代理密码'), { statusCode: 400 });
  }
  const prevPwd = decodeURIComponent(prevParsed.password || '');
  if (!prevPwd || decodedPwd !== maskSingleSecret(prevPwd)) {
    throw Object.assign(new Error('代理密码掩码不匹配，请重新输入完整代理密码'), { statusCode: 400 });
  }
  const userPart = incParsed.username ? `${incParsed.username}:${prevParsed.password}@` : `:${prevParsed.password}@`;
  const pathPart = incParsed.pathname === '/' && !incRaw.endsWith('/') ? '' : incParsed.pathname;
  const prefix = hasScheme ? `${incParsed.protocol}//` : '';
  return `${prefix}${userPart}${incParsed.host}${pathPart}${incParsed.search || ''}`;
}

function resolveIncomingExtraHeaders(prevHeaders, incHeaders, { originChanged = false } = {}) {
  if (incHeaders === undefined) {
    return originChanged ? {} : deepClone(prevHeaders || {});
  }
  if (!incHeaders || typeof incHeaders !== 'object' || Array.isArray(incHeaders)) {
    return {};
  }
  const prevMap = new Map();
  if (prevHeaders && typeof prevHeaders === 'object') {
    for (const [pk, pv] of Object.entries(prevHeaders)) {
      prevMap.set(pk.toLowerCase(), cleanStr(pv));
    }
  }
  const out = {};
  for (const [k, rawVal] of Object.entries(incHeaders)) {
    const key = cleanStr(k);
    if (!key) continue;
    const val = cleanStr(rawVal);
    if (isPseudoMaskInput(val)) {
      throw Object.assign(new Error(`请求头 ${key} 包含无效掩码占位符，请重新输入完整值`), { statusCode: 400 });
    }
    if (val.startsWith(MASK_PREFIX)) {
      if (originChanged) {
        throw Object.assign(new Error(`修改接口地址 (Origin) 时禁止沿用已掩码请求头 (${key})`), { statusCode: 400 });
      }
      const prevVal = prevMap.get(key.toLowerCase()) || '';
      if (!prevVal || val !== maskSingleSecret(prevVal)) {
        throw Object.assign(new Error(`请求头 ${key} 的掩码无效，请重新输入完整值`), { statusCode: 400 });
      }
      out[key] = prevVal;
    } else {
      out[key] = rawVal == null ? '' : String(rawVal).trim();
    }
  }
  return out;
}

function resolveIncomingProfileCredentials(incomingProfile, savedConfig, { allowOmittedSecretInherit = false } = {}) {
  if (!incomingProfile || typeof incomingProfile !== 'object') return incomingProfile;
  const prof = Object.assign({}, incomingProfile);
  const savedProfiles = Array.isArray(savedConfig?.llm?.profiles) ? savedConfig.llm.profiles : [];
  const profId = cleanStr(prof.id);
  const prevProf = profId ? savedProfiles.find((p) => cleanStr(p.id) === profId) : null;

  const prevOrigin = prevProf ? normalizeOriginForBinding(prevProf.baseUrl, prevProf.providerId) : '';
  const effBaseUrl = prof.baseUrl !== undefined ? prof.baseUrl : (prevProf ? prevProf.baseUrl : '');
  const effProviderId = cleanStr(prof.providerId || prevProf?.providerId || '');
  const incOrigin = normalizeOriginForBinding(effBaseUrl, effProviderId);
  const originChanged = Boolean(prevProf && prevOrigin !== incOrigin);

  if (prof.apiKey === undefined) {
    if (allowOmittedSecretInherit && prevProf && cleanStr(prevProf.apiKey)) {
      if (originChanged) {
        throw Object.assign(new Error('修改接口地址 (Origin) 时必须重新提供 API Key'), { statusCode: 400 });
      }
      prof.apiKey = cleanStr(prevProf.apiKey);
    }
  } else {
    prof.apiKey = resolveIncomingSecret(prevProf ? prevProf.apiKey : '', prof.apiKey, { originChanged });
  }

  if (prof.extraHeaders !== undefined) {
    prof.extraHeaders = resolveIncomingExtraHeaders(prevProf?.extraHeaders, prof.extraHeaders, { originChanged });
  } else if (allowOmittedSecretInherit && prevProf?.extraHeaders) {
    prof.extraHeaders = originChanged ? {} : deepClone(prevProf.extraHeaders);
  }

  return prof;
}

function resolveIncomingNaiSecrets(prevNai, incNai, { allowOmittedSecretInherit = true } = {}) {
  const prevKeys = Array.isArray(prevNai?.keys) && prevNai.keys.length
    ? prevNai.keys
    : splitKeyPool(prevNai?.apiKey || '');
  const prevMaskMap = new Map(prevKeys.map((k) => [maskSingleSecret(k), k]));

  const prevOrigin = normalizeOriginForBinding(prevNai?.baseUrl, '', 'https://image.novelai.net');
  const hasIncomingBaseUrl = Boolean(incNai && incNai.baseUrl !== undefined);
  const incOrigin = hasIncomingBaseUrl
    ? normalizeOriginForBinding(incNai.baseUrl, '', 'https://image.novelai.net')
    : prevOrigin;
  const originChanged = Boolean(hasIncomingBaseUrl && prevOrigin !== incOrigin);

  if (!incNai || typeof incNai !== 'object') {
    return { keys: [...prevKeys], apiKey: prevKeys[0] || '' };
  }

  const hasKeysArr = Array.isArray(incNai.keys);
  const hasApiKey = incNai.apiKey !== undefined;

  if (!hasKeysArr && !hasApiKey) {
    if (originChanged && prevKeys.length > 0) {
      throw Object.assign(new Error('修改 NAI 接口地址 (Origin) 时必须重新提供 NAI API Key'), { statusCode: 400 });
    }
    if (!allowOmittedSecretInherit) {
      return { keys: [], apiKey: '' };
    }
    return { keys: [...prevKeys], apiKey: prevKeys[0] || '' };
  }

  const resolveKeyToken = (tok) => {
    const s = cleanStr(tok);
    if (!s) return '';
    if (isPseudoMaskInput(s)) {
      throw Object.assign(new Error('检测到无效的 NAI 密钥掩码占位符，请重新输入完整 Token'), { statusCode: 400 });
    }
    if (s.startsWith(MASK_PREFIX)) {
      if (originChanged) {
        throw Object.assign(new Error('修改 NAI 接口地址 (Origin) 时禁止沿用已掩码 Token，请重新输入完整 Token'), { statusCode: 400 });
      }
      if (!prevMaskMap.has(s)) {
        throw Object.assign(new Error('NAI 密钥掩码已过期或不匹配，请重新输入完整 Token'), { statusCode: 400 });
      }
      return prevMaskMap.get(s);
    }
    return s;
  };

  let resolvedKeys = [];
  if (hasKeysArr) {
    const rawArr = incNai.keys.map((k) => cleanStr(k)).filter(Boolean);
    if (rawArr.length > 0) {
      resolvedKeys = rawArr.map(resolveKeyToken).filter(Boolean);
    } else if (hasApiKey && cleanStr(incNai.apiKey)) {
      const incRaw = cleanStr(incNai.apiKey);
      if (isPseudoMaskInput(incRaw)) {
        throw Object.assign(new Error('检测到无效的 NAI 密钥掩码占位符，请重新输入完整 Token'), { statusCode: 400 });
      }
      if (incRaw.startsWith(MASK_PREFIX)) {
        if (originChanged) {
          throw Object.assign(new Error('修改 NAI 接口地址 (Origin) 时禁止沿用已掩码 Token'), { statusCode: 400 });
        }
        if (!prevMaskMap.has(incRaw)) {
          throw Object.assign(new Error('NAI 密钥掩码已过期或不匹配，请重新输入完整 Token'), { statusCode: 400 });
        }
        resolvedKeys = [prevMaskMap.get(incRaw)];
      } else {
        resolvedKeys = splitKeyPool(incRaw);
      }
    } else {
      resolvedKeys = [];
    }
  } else if (hasApiKey) {
    const incLines = splitKeyPool(incNai.apiKey);
    resolvedKeys = incLines.map(resolveKeyToken).filter(Boolean);
  }

  return {
    keys: resolvedKeys,
    apiKey: resolvedKeys[0] || '',
  };
}

function assertNotUnbootstrappedWipe(prevNorm, incRaw, incNai) {
  if (incRaw._bootstrapped === false) {
    throw Object.assign(new Error('配置尚未完成初始化同步，已拒绝覆盖已存配置'), {
      statusCode: 400,
      code: 'ERR_UNBOOTSTRAPPED_CONFIG',
    });
  }

  const clearFlags = (incRaw._clear && typeof incRaw._clear === 'object') ? incRaw._clear : {};

  if (
    prevNorm.chains.length > 0
    && Array.isArray(incRaw.chains)
    && incRaw.chains.length === 0
    && incRaw.chainsInitialized === false
    && !incRaw._allowEmptyChains
    && !clearFlags.chains
  ) {
    throw Object.assign(new Error('检测到未初始化空画师串列表试图覆写已存配置，已拦截'), {
      statusCode: 400,
      code: 'ERR_UNBOOTSTRAPPED_CONFIG',
    });
  }

  let wipedCount = 0;
  if (
    prevNorm.chains.length > 0
    && Array.isArray(incRaw.chains)
    && incRaw.chains.length === 0
    && !incRaw._allowEmptyChains
    && !clearFlags.chains
  ) {
    wipedCount += 1;
  }
  const prevHasNaiKeys = prevNorm.nai.keys.length > 0 || Boolean(cleanStr(prevNorm.nai.apiKey));
  const incClearsNai = incNai && (
    (Array.isArray(incNai.keys) && incNai.keys.length === 0 && !cleanStr(incNai.apiKey))
    || (incNai.keys === undefined && incNai.apiKey === '')
  );
  if (prevHasNaiKeys && incClearsNai && !incRaw._allowEmptyKeys && !clearFlags.naiKeys) {
    wipedCount += 1;
  }
  if (
    prevNorm.llm.profiles.length > 0
    && incRaw.llm
    && Array.isArray(incRaw.llm.profiles)
    && incRaw.llm.profiles.length === 0
    && !incRaw._allowEmptyProfiles
    && !clearFlags.llmProfiles
  ) {
    wipedCount += 1;
  }
  if (
    Object.keys(prevNorm.cardWorldbookMap || {}).length > 0
    && incRaw.cardWorldbookMap
    && typeof incRaw.cardWorldbookMap === 'object'
    && !Array.isArray(incRaw.cardWorldbookMap)
    && Object.keys(incRaw.cardWorldbookMap).length === 0
    && !clearFlags.cardWorldbookMap
  ) {
    wipedCount += 1;
  }
  if (
    prevNorm.writerPresets.length > 0
    && Array.isArray(incRaw.writerPresets)
    && incRaw.writerPresets.length === 0
    && !clearFlags.writerPresets
  ) {
    wipedCount += 1;
  }

  if (wipedCount >= 2) {
    throw Object.assign(new Error('检测到空配置骨架试图批量清空多项已存数据，已拦截保护'), {
      statusCode: 400,
      code: 'ERR_BULK_WIPE_BLOCKED',
    });
  }
}

function mergeIncomingConfig(prevCfg, incomingCfg) {
  const prevNorm = normalizeConfig(prevCfg);
  const incRaw = incomingCfg && typeof incomingCfg === 'object' ? deepClone(incomingCfg) : {};
  const incImg = incRaw.image && typeof incRaw.image === 'object' ? incRaw.image : {};
  const incNai = incRaw.nai || incImg.nai;

  assertNotUnbootstrappedWipe(prevNorm, incRaw, incNai);

  // 先处理 LLM profile 级密钥与 Origin 强绑定还原
  if (incRaw.llm && Array.isArray(incRaw.llm.profiles)) {
    incRaw.llm.profiles = incRaw.llm.profiles.map((p) => {
      if (!p || typeof p !== 'object') return p;
      return resolveIncomingProfileCredentials(p, prevNorm, { allowOmittedSecretInherit: false });
    });
  } else if (!incRaw.llm) {
    incRaw.llm = deepClone(prevNorm.llm);
  }

  const resolvedNaiSecrets = resolveIncomingNaiSecrets(prevNorm.nai, incNai, { allowOmittedSecretInherit: true });
  const resolvedNaiProxy = incNai && incNai.proxyUrl !== undefined
    ? resolveIncomingProxyUrl(prevNorm.nai.proxyUrl, incNai.proxyUrl)
    : prevNorm.nai.proxyUrl;
  const mergedNai = Object.assign({}, prevNorm.nai, incNai || {}, resolvedNaiSecrets, { proxyUrl: resolvedNaiProxy });
  if (incNai && incNai.sizeMode && /^\d+\s*[x×]\s*\d+$/i.test(String(incNai.sizeMode)) && incNai.width === undefined && incNai.height === undefined) {
    delete mergedNai.width;
    delete mergedNai.height;
  }

  const incComfy = incRaw.comfyui || incImg.comfyui;
  const mergedComfy = Object.assign({}, prevNorm.comfyui, incComfy || {}, {
    nodeMap: Object.assign({}, prevNorm.comfyui.nodeMap, incComfy?.nodeMap || {}),
  });
  if (incComfy && (incComfy.sizeKey || (incComfy.sizeMode && /^\d+\s*[x×]\s*\d+$/i.test(String(incComfy.sizeMode)))) && incComfy.width === undefined && incComfy.height === undefined) {
    delete mergedComfy.width;
    delete mergedComfy.height;
  }

  const incPrompts = incRaw.prompts || incRaw.llm?.prompts;
  const mergedPrompts = Object.assign({}, prevNorm.prompts, incPrompts || {});
  if (incPrompts) {
    if (incPrompts.writer !== undefined && (incPrompts.step1 === undefined || incPrompts.step1 === prevNorm.prompts.step1)) {
      mergedPrompts.step1 = incPrompts.writer;
    } else if (incPrompts.step1 !== undefined && (incPrompts.writer === undefined || incPrompts.writer === prevNorm.prompts.writer)) {
      mergedPrompts.writer = incPrompts.step1;
    }
  }

  const mergedSlots = Object.assign({}, prevNorm.llm.slots, incRaw.llm?.slots || {});
  if (incRaw.llm?.slots) {
    if (incRaw.llm.slots.writer !== undefined && incRaw.llm.slots.step1 === undefined) {
      mergedSlots.step1 = incRaw.llm.slots.writer;
    } else if (incRaw.llm.slots.step1 !== undefined && incRaw.llm.slots.writer === undefined) {
      mergedSlots.writer = incRaw.llm.slots.step1;
    }
  }

  const mergedSlotReasoning = Object.assign(
    {},
    prevNorm.llm.slotReasoningEffort,
    (incRaw.llm?.slotReasoningEffort && typeof incRaw.llm.slotReasoningEffort === 'object')
      ? incRaw.llm.slotReasoningEffort
      : {},
  );
  if (incRaw.llm?.slotReasoningEffort && typeof incRaw.llm.slotReasoningEffort === 'object') {
    if (incRaw.llm.slotReasoningEffort.writer !== undefined && incRaw.llm.slotReasoningEffort.step1 === undefined) {
      mergedSlotReasoning.step1 = incRaw.llm.slotReasoningEffort.writer;
    } else if (incRaw.llm.slotReasoningEffort.step1 !== undefined && incRaw.llm.slotReasoningEffort.writer === undefined) {
      mergedSlotReasoning.writer = incRaw.llm.slotReasoningEffort.step1;
    }
  }

  const hasIncomingChains = Array.isArray(incRaw.chains);
  let nextChains = hasIncomingChains ? incRaw.chains : deepClone(prevNorm.chains || []);
  const nextChainsInitialized = hasIncomingChains ? true : Boolean(prevNorm.chainsInitialized);
  const incOverrides = incRaw.chainTagOverrides ?? incImg.chainTagOverrides;
  const nextChainTagOverrides = (incOverrides && typeof incOverrides === 'object' && !Array.isArray(incOverrides))
    ? deepClone(incOverrides)
    : deepClone(prevNorm.chainTagOverrides || {});

  if (!hasIncomingChains) {
    // 兼容极少数旧调用方未传 chains 但传了 customChains / chainTagOverrides
    if (Array.isArray(incRaw.customChains)) {
      const idxMap = new Map(nextChains.map((c, idx) => [c.id, idx]));
      for (let i = 0; i < incRaw.customChains.length; i += 1) {
        const item = incRaw.customChains[i];
        if (!item || typeof item !== 'object') continue;
        const normC = normalizeChainEntry(item, i);
        if (idxMap.has(normC.id)) {
          nextChains[idxMap.get(normC.id)] = normC;
        } else {
          idxMap.set(normC.id, nextChains.length);
          nextChains.push(normC);
        }
      }
    }
    if (incOverrides && typeof incOverrides === 'object' && !Array.isArray(incOverrides)) {
      nextChains = nextChains.map((c) => (
        incOverrides[c.id] ? normalizeChainEntry(applyChainOverrides(c, incOverrides)) : c
      ));
    }
  }

  const resolvedRuntimeProxy = incRaw.runtime && incRaw.runtime.proxyUrl !== undefined
    ? resolveIncomingProxyUrl(prevNorm.runtime.proxyUrl, incRaw.runtime.proxyUrl)
    : prevNorm.runtime.proxyUrl;

  const incKnowledge = incRaw.writerKnowledge && typeof incRaw.writerKnowledge === 'object' && !Array.isArray(incRaw.writerKnowledge)
    ? incRaw.writerKnowledge
    : null;
  const mergedWriterKnowledge = incKnowledge
    ? normalizeWriterKnowledgeConfig({
      enabled: incKnowledge.enabled !== undefined ? incKnowledge.enabled : prevNorm.writerKnowledge.enabled,
      modules: Object.assign(
        {},
        prevNorm.writerKnowledge.modules || {},
        (incKnowledge.modules && typeof incKnowledge.modules === 'object' && !Array.isArray(incKnowledge.modules))
          ? incKnowledge.modules
          : {},
      ),
      customNotes: incKnowledge.customNotes !== undefined ? incKnowledge.customNotes : prevNorm.writerKnowledge.customNotes,
    })
    : prevNorm.writerKnowledge;

  const merged = {
    enabled: incRaw.enabled !== undefined ? incRaw.enabled : prevNorm.enabled,
    triggerMode: incRaw.triggerMode !== undefined ? incRaw.triggerMode : prevNorm.triggerMode,
    triggerScope: incRaw.triggerScope !== undefined ? incRaw.triggerScope : prevNorm.triggerScope,
    ratingCap: incRaw.ratingCap !== undefined ? incRaw.ratingCap : prevNorm.ratingCap,
    reviewPauseStage: incRaw.reviewPauseStage !== undefined ? incRaw.reviewPauseStage : prevNorm.reviewPauseStage,
    enrichmentLevel: incRaw.enrichmentLevel !== undefined ? incRaw.enrichmentLevel : prevNorm.enrichmentLevel,
    promptFormat: incRaw.promptFormat !== undefined ? incRaw.promptFormat : prevNorm.promptFormat,
    activeEngine: incRaw.activeEngine ?? incImg.activeEngine ?? prevNorm.activeEngine,
    activeChainId: incRaw.activeChainId !== undefined ? incRaw.activeChainId : (incImg.chainId !== undefined ? incImg.chainId : prevNorm.activeChainId),
    chainsInitialized: nextChainsInitialized,
    chains: nextChains,
    chainTagOverrides: nextChainTagOverrides,
    cardWorldbookMap: incRaw.cardWorldbookMap !== undefined ? incRaw.cardWorldbookMap : prevNorm.cardWorldbookMap,
    activeWriterPresetId: incRaw.activeWriterPresetId !== undefined ? incRaw.activeWriterPresetId : prevNorm.activeWriterPresetId,
    writerPresets: incRaw.writerPresets !== undefined ? incRaw.writerPresets : prevNorm.writerPresets,
    writerKnowledge: mergedWriterKnowledge,
    artistPlacement: incRaw.artistPlacement !== undefined
      ? incRaw.artistPlacement
      : (incRaw.chainPosition !== undefined ? incRaw.chainPosition : prevNorm.artistPlacement),
    lockChainParams: false,
    extraPositive: incRaw.extraPositive !== undefined ? incRaw.extraPositive : (incImg.extraPositive !== undefined ? incImg.extraPositive : prevNorm.extraPositive),
    extraNegative: incRaw.extraNegative !== undefined ? incRaw.extraNegative : (incImg.extraNegative !== undefined ? incImg.extraNegative : prevNorm.extraNegative),
    cooldownMs: incRaw.cooldownMs !== undefined ? incRaw.cooldownMs : (incImg.cooldownMs !== undefined ? incImg.cooldownMs : prevNorm.cooldownMs),
    prompts: mergedPrompts,
    nai: mergedNai,
    comfyui: mergedComfy,
    llm: Object.assign({}, prevNorm.llm, incRaw.llm || {}, {
      slots: mergedSlots,
      slotReasoningEffort: mergedSlotReasoning,
    }),
    runtime: Object.assign({}, prevNorm.runtime, incRaw.runtime || {}, { proxyUrl: resolvedRuntimeProxy }),
  };

  return normalizeConfig(merged);
}

function collectProxyPasswordSecrets(proxyUrl, outList) {
  const raw = cleanStr(proxyUrl);
  if (!raw) return;
  try {
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
    const parsed = new URL(hasScheme ? raw : `http://${raw}`);
    if (parsed.password) {
      const dec = decodeURIComponent(parsed.password);
      if (!dec.startsWith(MASK_PREFIX) && dec.length >= 4) outList.push(dec);
      if (!parsed.password.startsWith(MASK_PREFIX) && parsed.password.length >= 4) outList.push(parsed.password);
    }
  } catch {
    // ignore invalid proxy URL
  }
}

function collectConfigSecrets(cfg) {
  const secrets = [];
  if (!cfg || typeof cfg !== 'object') return secrets;
  if (Array.isArray(cfg.llm?.profiles)) {
    for (const p of cfg.llm.profiles) {
      if (p?.apiKey && !String(p.apiKey).startsWith(MASK_PREFIX)) {
        for (const k of splitKeyPool(p.apiKey)) {
          if (k.length >= 4) secrets.push(k);
        }
      }
      if (p?.extraHeaders && typeof p.extraHeaders === 'object') {
        for (const [hk, hv] of Object.entries(p.extraHeaders)) {
          const val = cleanStr(hv);
          if (val && !val.startsWith(MASK_PREFIX) && isSensitiveHeader(hk, val)) {
            if (val.length >= 4) secrets.push(val);
            const bearer = /^bearer\s+(.+)$/i.exec(val);
            if (bearer && bearer[1].trim().length >= 4) secrets.push(bearer[1].trim());
          }
        }
      }
    }
  }
  const naiObj = cfg.nai || cfg.image?.nai;
  if (naiObj) {
    const rawPool = Array.isArray(naiObj.keys) && naiObj.keys.length ? naiObj.keys : [naiObj.apiKey];
    for (const entry of rawPool) {
      if (entry && !String(entry).startsWith(MASK_PREFIX)) {
        for (const k of splitKeyPool(entry)) {
          if (k.length >= 4) secrets.push(k);
        }
      }
    }
    collectProxyPasswordSecrets(naiObj.proxyUrl, secrets);
  }
  collectProxyPasswordSecrets(cfg.runtime?.proxyUrl, secrets);
  return Array.from(new Set(secrets));
}

function redactSecrets(input, extraSecrets = []) {
  let out = input instanceof Error ? (input.message || String(input)) : String(input == null ? '' : input);
  const secrets = Array.from(new Set(
    (extraSecrets || [])
      .filter((s) => typeof s === 'string' && s.trim().length >= 4)
      .map((s) => s.trim()),
  )).sort((a, b) => b.length - a.length);

  for (const s of secrets) {
    if (out.includes(s)) {
      const masked = s.length <= 8 ? '*'.repeat(s.length) : `${s.slice(0, 4)}***${s.slice(-3)}`;
      out = out.split(s).join(masked);
    }
  }

  out = out.replace(/(Bearer\s+)([A-Za-z0-9._-]{6,})/gi, (_, prefix, tok) => {
    const masked = tok.length <= 8 ? '*'.repeat(tok.length) : `${tok.slice(0, 4)}***${tok.slice(-3)}`;
    return `${prefix}${masked}`;
  });
  out = out.replace(/\b((?:sk|ark|pst)-[A-Za-z0-9_-]{10,})\b/g, (tok) => `${tok.slice(0, 6)}***${tok.slice(-3)}`);
  return out;
}

/* ============================================================================
 * 角色档案归一化与锁定保护
 * ============================================================================ */

function normalizeGender(g, fallback = 'female') {
  const low = cleanStr(g).toLowerCase();
  if (low === 'female' || low === '1girl' || low === 'girl' || low === 'f' || low === '女') return 'female';
  if (low === 'male' || low === '1boy' || low === 'boy' || low === 'm' || low === '男') return 'male';
  if (low === 'other' || low === '非二元' || low === '其他') return 'other';
  return fallback;
}

function mapFramePrefToDefaultMode(pref) {
  const p = cleanStr(pref).toLowerCase();
  if (p === 'full_face' || p === 'featured') return 'featured';
  if (p === 'pov_partial' || p === 'pov_ambient') return 'pov_ambient';
  if (p === 'hidden' || p === 'none' || p === 'off') return 'hidden';
  return 'auto';
}

function mapDefaultModeToFramePref(mode) {
  const m = cleanStr(mode).toLowerCase();
  if (m === 'featured' || m === 'full_face') return 'featured';
  if (m === 'pov_ambient' || m === 'pov_partial') return 'pov_ambient';
  if (m === 'hidden' || m === 'none' || m === 'off') return 'hidden';
  return 'auto';
}

function pickChangedAlias(valA, valB, prevA, prevB) {
  const hasA = valA !== undefined;
  const hasB = valB !== undefined;
  if (hasA && hasB) {
    const aStr = cleanStr(valA);
    const bStr = cleanStr(valB);
    if (aStr === bStr) return aStr;
    if (prevA !== undefined && aStr === cleanStr(prevA) && bStr !== cleanStr(prevB)) return bStr;
    if (prevB !== undefined && bStr === cleanStr(prevB) && aStr !== cleanStr(prevA)) return aStr;
    return aStr || bStr;
  }
  if (hasA) return cleanStr(valA);
  if (hasB) return cleanStr(valB);
  return '';
}

function normalizeCharacterEntry(rawChar, idx, existingChar = null) {
  const src = rawChar && typeof rawChar === 'object' ? rawChar : {};
  const name = cleanStr(src.name || `角色${idx + 1}`);
  const rawAliases = Array.isArray(src.aliases)
    ? src.aliases
    : (typeof src.aliases === 'string' ? src.aliases.split(/[,，]+/) : []);
  const aliases = Array.from(new Set(rawAliases.map((a) => cleanStr(a)).filter((a) => a && a !== name)));
  const rawOutfits = Array.isArray(src.outfits) ? src.outfits : [];
  const outfits = rawOutfits
    .filter((o) => o && typeof o === 'object')
    .map((o, oIdx) => {
      const label = cleanStr(o.label || o.name || `服装${oIdx + 1}`);
      return {
        name: label,
        label,
        scene_hint: cleanStr(o.scene_hint || o.sceneHint || o.scene || ''),
        tags: cleanStr(o.tags || o.prompt || o.desc || ''),
        rating: normalizeRating(o.rating, 'S'),
      };
    })
    .filter((o) => o.name || o.tags);

  const dna = pickChangedAlias(
    src.dna ?? src.core_dna_tags,
    src.dnaTags ?? src.appearance,
    existingChar?.dna,
    existingChar?.dnaTags,
  );
  const defaultUc = pickChangedAlias(
    src.default_uc ?? src.uc,
    src.negativeTags,
    existingChar?.default_uc,
    existingChar?.negativeTags,
  );

  return {
    id: cleanStr(src.id || `char_${idx + 1}`),
    name,
    aliases,
    gender: normalizeGender(src.gender, 'female'),
    dna,
    dnaTags: dna,
    accessories: cleanStr(src.accessories || ''),
    default_uc: defaultUc,
    negativeTags: defaultUc,
    style_archetype: cleanStr(src.style_archetype ?? src.styleArchetype ?? ''),
    demeanor_baseline: cleanStr(src.demeanor_baseline ?? src.demeanorBaseline ?? ''),
    posture_habit: cleanStr(src.posture_habit ?? src.postureHabit ?? ''),
    outfits,
    locked: Boolean(src.locked),
    lockedFields: Array.isArray(src.lockedFields) ? src.lockedFields.map((f) => cleanStr(f)).filter(Boolean) : [],
  };
}

function matchCharacterKey(charA, charB) {
  if (!charA || !charB) return false;
  if (charA.id && charB.id && charA.id === charB.id) return true;
  const namesA = new Set([charA.name, ...(charA.aliases || [])].map((s) => s.toLowerCase()).filter(Boolean));
  const namesB = [charB.name, ...(charB.aliases || [])].map((s) => s.toLowerCase()).filter(Boolean);
  return namesB.some((n) => namesA.has(n));
}

function normalizeCardArchive(raw, existingLockedArchive) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const existing = existingLockedArchive && typeof existingLockedArchive === 'object' ? existingLockedArchive : null;

  // 如果整卡被显式锁定，保留现有档案结构
  if (existing && existing.locked === true && src._forceManualEdit !== true) {
    return deepClone(existing);
  }

  const existingChars = Array.isArray(existing?.characters)
    ? existing.characters.map((c, idx) => normalizeCharacterEntry(c, idx))
    : [];
  const incomingChars = Array.isArray(src.characters)
    ? src.characters.map((c, idx) => {
      const exMatch = existingChars.find((ec) => matchCharacterKey(ec, c)) || existingChars[idx] || null;
      return normalizeCharacterEntry(c, idx, exMatch);
    })
    : [];

  const mergedChars = [];
  const usedExistingIdx = new Set();

  for (const incChar of incomingChars) {
    const matchIdx = existingChars.findIndex((ec, idx) => !usedExistingIdx.has(idx) && matchCharacterKey(ec, incChar));
    if (matchIdx === -1) {
      mergedChars.push(incChar);
      continue;
    }
    usedExistingIdx.add(matchIdx);
    const exChar = existingChars[matchIdx];
    if (exChar.locked && src._forceManualEdit !== true) {
      mergedChars.push(deepClone(exChar));
    } else if (exChar.lockedFields && exChar.lockedFields.length > 0 && src._forceManualEdit !== true) {
      const merged = deepClone(incChar);
      for (const field of exChar.lockedFields) {
        if (field in exChar) {
          merged[field] = deepClone(exChar[field]);
        }
      }
      merged.lockedFields = deepClone(exChar.lockedFields);
      mergedChars.push(merged);
    } else {
      mergedChars.push(incChar);
    }
  }

  // 把旧档案中已锁定的未匹配角色保留下来
  for (let i = 0; i < existingChars.length; i += 1) {
    if (!usedExistingIdx.has(i) && existingChars[i].locked && src._forceManualEdit !== true) {
      mergedChars.push(deepClone(existingChars[i]));
    }
  }

  const rawPersona = src.user_persona && typeof src.user_persona === 'object' ? src.user_persona : {};
  const rawPlayer = src.player && typeof src.player === 'object' ? src.player : {};
  const exPersona = existing?.user_persona && typeof existing.user_persona === 'object' ? existing.user_persona : null;
  const exPlayer = existing?.player && typeof existing.player === 'object' ? existing.player : null;

  let userPersona;
  if (exPersona && exPersona.locked && src._forceManualEdit !== true) {
    userPersona = deepClone(exPersona);
  } else {
    const rawDefaultMode = cleanStr(rawPersona.default_mode).toLowerCase();
    const normDefaultMode = rawDefaultMode === 'none' ? 'hidden' : rawDefaultMode;
    const mode = rawPlayer.framePreference !== undefined && rawPlayer.framePreference !== exPlayer?.framePreference
      ? mapFramePrefToDefaultMode(rawPlayer.framePreference)
      : (['auto', 'featured', 'pov_ambient', 'hidden'].includes(normDefaultMode)
        ? normDefaultMode
        : (rawPlayer.framePreference !== undefined ? mapFramePrefToDefaultMode(rawPlayer.framePreference) : (exPersona?.default_mode || 'auto')));
    const dnaVal = pickChangedAlias(
      rawPersona.dna,
      rawPlayer.appearance ?? rawPlayer.dna,
      exPersona?.dna,
      exPlayer?.appearance,
    );
    const nameVal = pickChangedAlias(rawPersona.name, rawPlayer.name, exPersona?.name, exPlayer?.name) || 'User';
    const genderRaw = rawPlayer.gender !== undefined && rawPlayer.gender !== exPlayer?.gender
      ? rawPlayer.gender
      : (rawPersona.gender || rawPlayer.gender || exPersona?.gender || exPlayer?.gender);
    userPersona = {
      name: nameVal,
      gender: normalizeGender(genderRaw, 'male'),
      dna: dnaVal,
      default_mode: mode,
      locked: Boolean(rawPlayer.locked ?? rawPersona.locked ?? exPersona?.locked),
    };
  }

  const player = {
    name: userPersona.name,
    gender: userPersona.gender,
    appearance: userPersona.dna,
    framePreference: mapDefaultModeToFramePref(userPersona.default_mode),
    locked: userPersona.locked,
  };

  const incomingWorldTone = cleanStr(src.world_tone !== undefined ? src.world_tone : src.worldTone);
  const resolvedWorldTone = src._forceManualEdit === true
    ? incomingWorldTone
    : (incomingWorldTone || cleanStr(existing?.world_tone || ''));

  return {
    cardSlug: cleanStr(src.cardSlug || existing?.cardSlug || ''),
    cardName: cleanStr(src.cardName || existing?.cardName || ''),
    cardHash: cleanStr(src.cardHash || existing?.cardHash || ''),
    locked: Boolean(src.locked ?? existing?.locked),
    recommended_chain: cleanStr(src.recommended_chain !== undefined ? src.recommended_chain : (existing?.recommended_chain || '')),
    world_tone: resolvedWorldTone,
    characters: mergedChars,
    user_persona: userPersona,
    player,
    updatedAt: new Date().toISOString(),
  };
}

/* ============================================================================
 * 原文锚点模糊对齐器 & 分镜归一化
 * ============================================================================ */

const PUNCT_STRIP_RE = /[\s，。！？、；：“”‘’"—…,.!?;:'"()（）【】《》\[\]<>]/g;

function normalizeForMatch(s = '') {
  return String(s).replace(PUNCT_STRIP_RE, '');
}

function alignRegexAnchor(targetText = '', candidateRegex = '') {
  const body = String(targetText ?? '');
  const cand = String(candidateRegex ?? '').trim();
  if (!body.trim()) return cand;
  if (cand && body.includes(cand)) return cand;

  const cleanCand = normalizeForMatch(cand);
  if (cleanCand.length >= 4) {
    const mapIdx = [];
    let cleanBody = '';
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i];
      if (!PUNCT_STRIP_RE.test(ch)) {
        cleanBody += ch;
        mapIdx.push(i);
      }
      PUNCT_STRIP_RE.lastIndex = 0;
    }

    let hit = cleanBody.indexOf(cleanCand);
    let matchLen = cleanCand.length;

    if (hit === -1 && cleanCand.length >= 8) {
      const probeLen = Math.min(12, Math.max(6, Math.floor(cleanCand.length * 0.6)));
      for (let off = 0; off <= cleanCand.length - probeLen; off += 2) {
        const sub = cleanCand.slice(off, off + probeLen);
        const pos = cleanBody.indexOf(sub);
        if (pos !== -1) {
          hit = pos;
          matchLen = Math.min(cleanCand.length, cleanBody.length - pos);
          break;
        }
      }
    }

    if (hit !== -1 && mapIdx[hit] !== undefined) {
      const startOrig = mapIdx[hit];
      const endPos = Math.min(mapIdx.length - 1, hit + matchLen - 1);
      const endOrig = mapIdx[endPos] + 1;
      const slice = body.slice(startOrig, endOrig).trim();
      if (slice.length >= 4 && body.includes(slice)) return slice;
    }

    const candGrams = new Set();
    for (let i = 0; i < cleanCand.length - 1; i += 1) candGrams.add(cleanCand.slice(i, i + 2));

    const clauses = body.split(/(?<=[。！？\n])/).map((s) => s.trim()).filter((s) => s.length >= 4);
    let bestClause = '';
    let bestScore = 0;
    for (const cl of clauses) {
      const cleanCl = normalizeForMatch(cl);
      if (cleanCl.length < 4) continue;
      let shared = 0;
      for (let i = 0; i < cleanCl.length - 1; i += 1) {
        if (candGrams.has(cleanCl.slice(i, i + 2))) shared += 1;
      }
      const score = shared / Math.max(1, candGrams.size);
      if (score > bestScore) {
        bestScore = score;
        bestClause = cl;
      }
    }
    if (bestClause && bestScore >= 0.25) {
      const trimmed = bestClause.length > 42 ? bestClause.slice(0, 40) : bestClause;
      if (body.includes(trimmed)) return trimmed;
    }
  }

  const firstClause = body.split(/[\n。！？]/).map((s) => s.trim()).find((s) => s.length >= 4) || body.trim();
  return firstClause.slice(0, Math.min(36, firstClause.length));
}

function normalizeStoryboardPlan(raw, targetText = '', { ratingCap = 'X', maxFrames = 4 } = {}) {
  const isArr = Array.isArray(raw);
  const src = (!isArr && raw && typeof raw === 'object') ? raw : {};
  const skipped = Boolean(src.skipped);
  const skipReason = cleanStr(src.skip_reason);

  if (skipped) {
    return {
      skipped: true,
      skip_reason: skipReason || '本楼无合适视觉画面',
      frames: [],
    };
  }

  let rawFrames = [];
  if (isArr) {
    rawFrames = raw;
  } else if (Array.isArray(src.frames)) {
    rawFrames = src.frames;
  } else if (src.frame_id || src.shot || src.camera || src.scene_zh || src.interaction_desc || src.subjects || src.characters) {
    rawFrames = [src];
  }

  const maxN = parseFiniteNumber(maxFrames);
  const limit = Math.max(1, Math.min(4, Math.round(maxN !== null && maxN > 0 ? maxN : 4)));
  const frames = [];
  const planWarnings = [];
  if (rawFrames.length > limit) {
    planWarnings.push(`Step 2 分镜产出帧数 (${rawFrames.length}) 超出上限 (${limit})，已截断多余帧`);
  }

  for (let i = 0; i < Math.min(rawFrames.length, limit); i += 1) {
    const f = rawFrames[i] && typeof rawFrames[i] === 'object' ? rawFrames[i] : {};
    const cam = f.camera && typeof f.camera === 'object' ? f.camera : {};
    const env = f.environment && typeof f.environment === 'object' ? f.environment : {};
    const rawSubs = Array.isArray(f.subjects)
      ? f.subjects
      : (Array.isArray(f.characters) ? f.characters : []);
    const subjects = rawSubs
      .filter((s) => s && typeof s === 'object')
      .map((s, sIdx) => {
        const explicitLocks = cleanStr(s.explicit_locks ?? s.explicitLocks ?? '');
        const wardrobePlan = cleanStr(s.wardrobe_plan ?? s.wardrobePlan ?? '');
        const kinematicCompletion = cleanStr(s.kinematic_completion ?? s.kinematicCompletion ?? '');
        const microExpression = cleanStr(s.micro_expression ?? s.microExpression ?? '');
        const legacyOutfit = cleanStr(s.outfit_desc ?? s.outfit ?? s.clothing ?? '');
        const legacyPosture = cleanStr(s.posture_and_hands ?? s.action ?? s.pose ?? '');
        const legacyExpression = cleanStr(s.expression_and_gaze ?? s.expression ?? '');

        const finalWardrobePlan = wardrobePlan || legacyOutfit;
        const finalOutfitDesc = wardrobePlan || legacyOutfit;

        const hasNewPosture = Boolean(explicitLocks || kinematicCompletion);
        const synthesizedPosture = explicitLocks
          ? `${explicitLocks}${kinematicCompletion ? `；${kinematicCompletion}` : ''}`
          : kinematicCompletion;
        const finalExplicitLocks = explicitLocks || (!kinematicCompletion ? legacyPosture : '');
        const finalPostureAndHands = hasNewPosture ? synthesizedPosture : legacyPosture;

        const finalMicroExpression = microExpression || legacyExpression;
        const finalExpressionAndGaze = microExpression || legacyExpression;

        const rawGender = cleanStr(s.gender);
        const normPresence = (
          s.presence_mode === 'pov_ambient'
          || s.role === 'pov_ambient'
          || s.presence_mode === 'background'
          || s.presence_mode === 'ambient'
        ) ? 'pov_ambient' : 'featured';
        return {
          name: cleanStr(s.name || `角色${sIdx + 1}`),
          gender: rawGender ? normalizeGender(rawGender, '') : '',
          presence_mode: normPresence,
          position: ['left', 'center', 'right'].includes(s.position) ? s.position : 'center',
          explicit_locks: finalExplicitLocks,
          wardrobe_plan: finalWardrobePlan,
          kinematic_completion: kinematicCompletion,
          micro_expression: finalMicroExpression,
          outfit_desc: finalOutfitDesc,
          posture_and_hands: finalPostureAndHands,
          expression_and_gaze: finalExpressionAndGaze,
        };
      });

    const vq = f.vault_queries && typeof f.vault_queries === 'object' ? f.vault_queries : {};
    const envLoc = cleanStr(env.location || f.environment_zh || (typeof f.environment === 'string' ? f.environment : ''));
    const interDesc = cleanStr(f.interaction_desc || f.scene_zh || '');
    frames.push({
      frame_id: cleanStr(f.frame_id || `f${i + 1}`),
      title: cleanStr(f.title || `瞬间定格 ${i + 1}`),
      anchor_quote: alignRegexAnchor(targetText, cleanStr(f.anchor_quote || f.anchorText || f.regex)),
      rating: capRating(f.rating || 'S', ratingCap),
      size: normalizeSize(f.size, '832x1216'),
      camera: {
        shot: cleanStr(f.shot || cam.shot || 'cowboy shot'),
        angle: cleanStr(cam.angle || 'eye level'),
        foreground: cleanStr(cam.foreground || f.foreground || ''),
        composition: cleanStr(cam.composition),
      },
      environment: {
        location: envLoc,
        lighting: cleanStr(env.lighting),
        color_temp: cleanStr(env.color_temp || env.colorTemp || f.color_temp || ''),
        atmosphere: cleanStr(env.atmosphere),
      },
      subjects,
      interaction_desc: interDesc,
      vault_queries: {
        pose: cleanStr(vq.pose),
        expression: cleanStr(vq.expression),
        camera_lighting: cleanStr(vq.camera_lighting),
        wardrobe_scene: cleanStr(vq.wardrobe_scene),
      },
      ...(Array.isArray(f._strippedSubjects) && f._strippedSubjects.length > 0
        ? { _strippedSubjects: [...f._strippedSubjects] }
        : {}),
    });
  }

  return {
    skipped: frames.length === 0,
    skip_reason: frames.length === 0 ? (skipReason || '未生成有效分镜帧') : '',
    frames,
    ...(planWarnings.length > 0 ? { _warnings: planWarnings } : {}),
  };
}

/* ============================================================================
 * Step 3 扩词结果归一化 & 冻结 DNA/UC 兜底补齐
 * ============================================================================ */

function findArchiveCharacterByName(name, cardArchive, { excludeKeySets = [] } = {}) {
  const queryKeys = extractCharacterNameKeys(name);
  if (queryKeys.length === 0 || !cardArchive) return null;
  const querySet = new Set(queryKeys);
  const list = Array.isArray(cardArchive.characters) ? cardArchive.characters : [];
  for (const c of list) {
    const names = [c.name, ...(c.aliases || [])].flatMap((n) => extractCharacterNameKeys(n));
    if (names.some((k) => querySet.has(k))) return c;
  }
  const persona = cardArchive.user_persona || (cardArchive.player ? {
    name: cardArchive.player.name,
    gender: cardArchive.player.gender,
    dna: cardArchive.player.appearance,
    default_mode: cardArchive.player.framePreference,
  } : null);
  const personaHidden = persona && (
    persona.default_mode === 'hidden'
    || persona.default_mode === 'none'
    || persona.default_mode === 'off'
    || cardArchive.player?.enabled === false
    || cardArchive.player?.framePreference === 'hidden'
    || cardArchive.player?.framePreference === 'none'
    || cardArchive.player?.framePreference === 'off'
  );
  if (persona && !personaHidden) {
    const personaKeys = buildPlayerKeySet(cardArchive, { excludeKeySets });
    if (queryKeys.some((k) => personaKeys.has(k))) {
      return {
        name: persona.name || 'User',
        gender: persona.gender || 'other',
        dna: persona.dna || persona.appearance || '',
        accessories: '',
        default_uc: '',
      };
    }
  }
  return null;
}

function buildRosterKeySet(roster = []) {
  const set = new Set();
  for (const item of (Array.isArray(roster) ? roster : [])) {
    if (!item || typeof item !== 'object') continue;
    const names = [item.name, ...(Array.isArray(item.aliases) ? item.aliases : [])];
    for (const n of names) {
      for (const k of extractCharacterNameKeys(n)) {
        set.add(k);
      }
    }
  }
  return set;
}

function normalizeExactRosterKey(rawName) {
  return cleanStr(rawName)
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/【/g, '[')
    .replace(/】/g, ']')
    .replace(/\u3000/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*([()[\]])\s*/g, '$1')
    .trim();
}

function buildRosterExactKeySet(roster = [], { namesOnly = false } = {}) {
  const set = new Set();
  for (const item of (Array.isArray(roster) ? roster : [])) {
    if (!item || typeof item !== 'object') continue;
    const names = namesOnly
      ? [item.name]
      : [item.name, ...(Array.isArray(item.aliases) ? item.aliases : [])];
    for (const n of names) {
      const k = normalizeExactRosterKey(n);
      if (k) set.add(k);
    }
  }
  return set;
}

function matchesNameKeySet(rawName, keySet) {
  if (!keySet || keySet.size === 0) return false;
  return extractCharacterNameKeys(rawName).some((k) => keySet.has(k));
}

function matchesExactKeySet(rawName, keySet) {
  if (!keySet || keySet.size === 0) return false;
  const exact = normalizeExactRosterKey(rawName);
  return Boolean(exact && keySet.has(exact));
}

const COMPOSITE_SUBJECT_SPLIT_RE = /\s*(?:\/|、|&|＆|,|，)\s*|\s+and\s+/i;

function escapeRegExpSimple(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTermRegex(term) {
  const esc = escapeRegExpSimple(term);
  if (/^[a-z0-9]$/i.test(term)) {
    return new RegExp(`(?<![a-z0-9_-])${esc}(?![a-z0-9_-])`, 'gi');
  }
  if (/^[a-z0-9][a-z0-9 _-]*$/i.test(term)) {
    return new RegExp(`(?<![a-z0-9_-])${esc}(?![a-z0-9_-])`, 'gi');
  }
  if (/^[\u4e00-\u9fff]$/.test(term)) {
    return new RegExp(`(?<![\\u4e00-\\u9fff])${esc}(?![\\u4e00-\\u9fff])`, 'gi');
  }
  return new RegExp(esc, 'gi');
}

function maskProtectedTermsInText(text, protectedTerms = [], strippedTermSet = new Set()) {
  const tokens = [];
  const sorted = Array.from(new Set(
    (Array.isArray(protectedTerms) ? protectedTerms : [])
      .map((t) => cleanStr(t))
      .filter((t) => t.length >= 2 && !strippedTermSet.has(t.toLowerCase())),
  )).sort((a, b) => b.length - a.length);
  let masked = String(text || '');
  for (const pt of sorted) {
    const re = buildTermRegex(pt);
    masked = masked.replace(re, (m) => {
      const idx = tokens.length;
      tokens.push(m);
      return `\u0000CFP${idx}\u0000`;
    });
  }
  return { masked, tokens };
}

function unmaskProtectedTerms(text, tokens = []) {
  return String(text || '').replace(/\u0000CFP(\d+)\u0000/g, (_, idxStr) => tokens[Number(idxStr)] ?? '');
}

function stripMentionsFromText(rawText, strippedTerms = [], { soloReduced = false, isComposition = false, protectedTerms = [] } = {}) {
  let txt = cleanStr(rawText);
  if (!txt) return '';
  const terms = Array.from(new Set(
    strippedTerms
      .flatMap((t) => extractCharacterNameKeys(t))
      .map((t) => t.trim())
      .filter((t) => t.length >= 1),
  ));
  const termSet = new Set(terms.map((t) => t.toLowerCase()));
  const { masked, tokens } = maskProtectedTermsInText(txt, protectedTerms, termSet);
  txt = masked;

  const SOLO_DUO_CLAUSE_RE = /(?:两人|二人|双人|彼此|互相|相拥|拥抱|亲吻|热吻|对视|对望|牵手|十指相扣|依偎|额头相抵|背靠背|交握|环抱|并肩)/;

  if (terms.length > 0) {
    const matchers = terms.map((t) => ({ term: t, re: buildTermRegex(t) }));
    const clauses = txt.split(/([，,；;。])/);
    const keptParts = [];
    for (let i = 0; i < clauses.length; i += 2) {
      let clause = clauses[i] || '';
      const delim = clauses[i + 1] || '';
      if (!clause.trim()) continue;
      if (soloReduced && !isComposition && SOLO_DUO_CLAUSE_RE.test(clause)) {
        continue;
      }
      const hitsTerm = matchers.some(({ re }) => {
        re.lastIndex = 0;
        return re.test(clause);
      });
      if (!hitsTerm) {
        keptParts.push(clause.trim() + delim);
        continue;
      }
      const hasKeptChar = /\u0000CFP\d+\u0000/.test(clause);
      if (hasKeptChar) {
        for (const { term } of matchers) {
          const esc = escapeRegExpSimple(term);
          const withConj = new RegExp(`(?:(?:[与和跟同及、]|\\band\\b|\\bwith\\b|&)\\s*${esc}|${esc}\\s*(?:[与和跟同及、]|\\band\\b|\\bwith\\b|&))`, 'gi');
          clause = clause.replace(withConj, '');
          const bareRe = buildTermRegex(term);
          clause = clause.replace(bareRe, '');
        }
        clause = clause
          .replace(/\s{2,}/g, ' ')
          .replace(/^(?:[，,；;、与和跟同及&\s]+|(?:and|with)\b\s*)+|(?:[，,；;、与和跟同及&\s]+|\s*\b(?:and|with))+$/gi, '')
          .trim();
        if (clause) keptParts.push(clause + delim);
      }
    }
    txt = keptParts.reduce((acc, part) => {
      if (!acc) return part;
      return /[，,；;。]$/.test(acc) ? `${acc}${part}` : `${acc} ${part}`;
    }, '').replace(/[，,；;]+$/g, '').trim();
    for (const { re } of matchers) {
      re.lastIndex = 0;
      txt = txt.replace(re, '').trim();
    }
  } else if (soloReduced && !isComposition) {
    const clauses = txt.split(/([，,；;。])/);
    const keptParts = [];
    for (let i = 0; i < clauses.length; i += 2) {
      const clause = clauses[i] || '';
      const delim = clauses[i + 1] || '';
      if (!clause.trim()) continue;
      if (SOLO_DUO_CLAUSE_RE.test(clause)) continue;
      keptParts.push(clause.trim() + delim);
    }
    txt = keptParts.reduce((acc, part) => {
      if (!acc) return part;
      return /[，,；;。]$/.test(acc) ? `${acc}${part}` : `${acc} ${part}`;
    }, '').replace(/[，,；;]+$/g, '').trim();
  }

  if (soloReduced && isComposition) {
    txt = txt.replace(/(?:双人|两人|二人|情侣)/g, '单人');
  }
  txt = unmaskProtectedTerms(txt, tokens);
  return txt.replace(/\s{2,}/g, ' ').replace(/^[，,；;、\s]+|[，,；;、\s]+$/g, '').trim();
}

function cleanStrippedVaultQueries(vq = {}, strippedTerms = [], { protectedTerms = [] } = {}) {
  if (!vq || typeof vq !== 'object') return vq;
  const out = { ...vq };
  const terms = Array.from(new Set(
    strippedTerms
      .flatMap((t) => extractCharacterNameKeys(t))
      .map((t) => t.trim())
      .filter((t) => t.length >= 1),
  ));
  if (!terms.length) return out;
  const termSet = new Set(terms.map((t) => t.toLowerCase()));
  const matchers = terms.map((t) => buildTermRegex(t));
  for (const key of ['pose', 'expression', 'camera_lighting', 'wardrobe_scene']) {
    const rawVal = cleanStr(out[key]);
    if (!rawVal) continue;
    const segs = rawVal.split(/[,，、|]+/).map((s) => s.trim()).filter(Boolean);
    const kept = [];
    for (const seg of segs) {
      const { masked, tokens } = maskProtectedTermsInText(seg, protectedTerms, termSet);
      const hit = matchers.some((re) => {
        re.lastIndex = 0;
        return re.test(masked);
      });
      if (!hit) {
        kept.push(unmaskProtectedTerms(masked, tokens));
      }
    }
    out[key] = kept.join(', ');
  }
  return out;
}

function enforceStoryboardCharacterScope(
  storyboard,
  {
    triggerScope = 'all',
    worldbookCtx = null,
    cardArchive = null,
    isSlotOverride = false,
    hasExplicitScopeOverride = false,
    userPersonaName = '',
  } = {},
) {
  if (!storyboard || typeof storyboard !== 'object') return storyboard;
  if (storyboard.skipped || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0) {
    return storyboard;
  }

  const scopeForResolution = (isSlotOverride && !hasExplicitScopeOverride) ? 'all' : triggerScope;
  const { effectiveScope } = resolveEffectiveCharacterScope(scopeForResolution, worldbookCtx);
  const enabledRoster = Array.isArray(worldbookCtx?.enabledRoster) ? worldbookCtx.enabledRoster : [];
  const disabledRoster = Array.isArray(worldbookCtx?.disabledRoster) ? worldbookCtx.disabledRoster : [];

  const enabledKeySet = buildRosterKeySet(enabledRoster);
  const enabledExactKeySet = buildRosterExactKeySet(enabledRoster, { namesOnly: true });
  const disabledExactKeySet = new Set();
  for (const k of buildRosterExactKeySet(disabledRoster)) {
    if (!enabledExactKeySet.has(k)) disabledExactKeySet.add(k);
  }
  const disabledKeySet = new Set();
  for (const k of buildRosterKeySet(disabledRoster)) {
    if (!enabledKeySet.has(k) || disabledExactKeySet.has(k)) {
      if (!enabledExactKeySet.has(k)) disabledKeySet.add(k);
    }
  }
  const isSubjectEnabled = (rawName) => {
    if (matchesExactKeySet(rawName, disabledExactKeySet) && !matchesExactKeySet(rawName, enabledExactKeySet)) {
      return false;
    }
    return matchesNameKeySet(rawName, enabledKeySet);
  };
  const isSubjectDisabled = (rawName) => {
    if (matchesExactKeySet(rawName, disabledExactKeySet) && !matchesExactKeySet(rawName, enabledExactKeySet)) {
      return true;
    }
    return !isSubjectEnabled(rawName) && matchesNameKeySet(rawName, disabledKeySet);
  };
  const isPovSub = (s) => Boolean(
    s && (s.presence_mode === 'pov_ambient' || s.role === 'pov_ambient' || s.presence_mode === 'background' || s.presence_mode === 'ambient'),
  );

  const playerObj = cardArchive?.player || null;
  const persona = cardArchive?.user_persona || (playerObj ? {
    name: playerObj.name,
    gender: playerObj.gender,
    dna: playerObj.appearance,
    default_mode: playerObj.framePreference,
  } : null);
  const playerKeySet = buildPlayerKeySet(cardArchive, {
    excludeKeySets: [enabledExactKeySet],
    extraNames: [userPersonaName],
    protectPlayerOwnNames: true,
  });
  const rawPlayerPref = cleanStr(playerObj?.framePreference ?? persona?.default_mode ?? 'auto')
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  const normPlayerPref = (rawPlayerPref === 'full_face' || rawPlayerPref === 'featured')
    ? 'featured'
    : ((rawPlayerPref === 'pov_partial' || rawPlayerPref === 'pov_ambient' || rawPlayerPref === 'pov' || rawPlayerPref === 'partial')
      ? 'pov_ambient'
      : ((rawPlayerPref === 'hidden' || rawPlayerPref === 'none' || rawPlayerPref === 'off') ? 'hidden' : 'auto'));
  const isPlayerEnabled = playerObj ? (playerObj.enabled !== false) : true;
  const isPlayerHidden = !isPlayerEnabled || normPlayerPref === 'hidden';

  const rosterGenderMap = new Map();
  for (const item of [...enabledRoster, ...disabledRoster]) {
    if (!item || !item.gender) continue;
    const g = normalizeGender(item.gender, '');
    if (!g) continue;
    for (const n of [item.name, ...(Array.isArray(item.aliases) ? item.aliases : [])]) {
      for (const k of extractCharacterNameKeys(n)) {
        if (!rosterGenderMap.has(k)) rosterGenderMap.set(k, g);
      }
    }
  }
  const resolveSubjectGender = (sub) => {
    const direct = cleanStr(sub?.gender);
    if (direct) return normalizeGender(direct, 'other');
    const arch = findArchiveCharacterByName(sub?.name, cardArchive, {
      excludeKeySets: [enabledKeySet, disabledKeySet],
    });
    if (arch?.gender) {
      const g = normalizeGender(arch.gender, '');
      if (g) {
        if (sub && !sub.gender) sub.gender = g;
        return g;
      }
    }
    for (const k of extractCharacterNameKeys(sub?.name)) {
      if (rosterGenderMap.has(k)) {
        const g = rosterGenderMap.get(k);
        if (sub && !sub.gender) sub.gender = g;
        return g;
      }
    }
    return 'unknown';
  };

  const resolveKnownGenderForName = (nameStr) => {
    const arch = findArchiveCharacterByName(nameStr, cardArchive, {
      excludeKeySets: [enabledKeySet, disabledKeySet],
    });
    if (arch?.gender) {
      const g = normalizeGender(arch.gender, '');
      if (g) return g;
    }
    for (const k of extractCharacterNameKeys(nameStr)) {
      if (rosterGenderMap.has(k)) return rosterGenderMap.get(k);
    }
    return '';
  };

  const rawFrames = storyboard.frames;
  const keptFrames = [];

  for (const frame of rawFrames) {
    if (!frame || typeof frame !== 'object') continue;
    const rawSubs = Array.isArray(frame.subjects) ? frame.subjects.filter((s) => s && typeof s === 'object') : [];
    const normalizedSubs = rawSubs.map((s) => (isPovSub(s) && s.presence_mode !== 'pov_ambient'
      ? { ...s, presence_mode: 'pov_ambient' }
      : s));
    const rawFeaturedCount = normalizedSubs.filter((s) => !isPovSub(s)).length;
    const frameStrippedNames = [];
    const pushStripped = (rawNm) => {
      const clean = cleanStr(rawNm);
      if (clean && !frameStrippedNames.includes(clean)) frameStrippedNames.push(clean);
    };

    const isKnownOrPersonSlot = (candName) => Boolean(
      isSubjectEnabled(candName)
      || isSubjectDisabled(candName)
      || matchesNameKeySet(candName, playerKeySet)
      || findArchiveCharacterByName(candName, cardArchive, { excludeKeySets: [enabledKeySet, disabledKeySet] })
      || /^(?:1girl|1boy|girl|boy|woman|man|\d+\+?\s*(?:girls?|boys?|women|men))$/i.test(cleanStr(candName)),
    );

    // 第 1 步：合写槽位保护性拆解（整体命中或同位语/头衔/专名绝不误劈）+ 黑名单斩除与 hidden 玩家剔除
    const expandedRawSubs = [];
    const seenSplitCandidateKeys = new Set(
      normalizedSubs
        .filter((s) => !COMPOSITE_SUBJECT_SPLIT_RE.test(cleanStr(s.name)))
        .map((s) => cleanStr(s.name).toLowerCase())
        .filter(Boolean),
    );
    for (const origSub of normalizedSubs) {
      const origName = cleanStr(origSub.name);
      const directKnown = isSubjectEnabled(origName)
        || isSubjectDisabled(origName)
        || matchesNameKeySet(origName, playerKeySet)
        || Boolean(findArchiveCharacterByName(origName, cardArchive, { excludeKeySets: [enabledKeySet, disabledKeySet] }));

      if (!directKnown && COMPOSITE_SUBJECT_SPLIT_RE.test(origName)) {
        const parts = origName.split(COMPOSITE_SUBJECT_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
        const hasCommaOrAmp = /[,，&＆]|\band\b/i.test(origName);
        const knownParts = parts.filter(isKnownOrPersonSlot);
        const canSplitComposite = parts.length >= 2 && (
          hasCommaOrAmp
            ? (knownParts.length >= 2 || knownParts.length === parts.length)
            : (knownParts.length >= 1 || parts.every((p) => p.length >= 2))
        );
        if (canSplitComposite) {
          for (const part of parts) {
            const partLow = part.toLowerCase();
            if (seenSplitCandidateKeys.has(partLow)) continue;
            seenSplitCandidateKeys.add(partLow);
            const resolvedPartGender = resolveKnownGenderForName(part);
            expandedRawSubs.push({
              ...origSub,
              name: part,
              gender: resolvedPartGender || (parts.length === 1 ? origSub.gender : ''),
            });
          }
          continue;
        }
        // 单角色带逗号同位语/头衔（如 "李慕白，剑阁首席" / "剑阁首席，李慕白" / "Saber, King of Knights"）保持单槽，仅挂接唯一已知角色键供后续黑白名单判定
        if (parts.length >= 2 && knownParts.length === 1) {
          expandedRawSubs.push({ ...origSub, _resolvedBaseName: knownParts[0] });
          continue;
        }
      }
      expandedRawSubs.push(origSub);
    }

    const subsAfterBlacklist = [];
    for (const s of expandedRawSubs) {
      const matchName = s._resolvedBaseName || s.name;
      const isEnabled = isSubjectEnabled(matchName);
      if (isSubjectDisabled(matchName)) {
        pushStripped(s.name);
        if (s._resolvedBaseName) pushStripped(s._resolvedBaseName);
        continue;
      }
      if (!isEnabled && isPlayerHidden && matchesNameKeySet(matchName, playerKeySet)) {
        pushStripped(s.name);
        if (s._resolvedBaseName) pushStripped(s._resolvedBaseName);
        continue;
      }
      const { _resolvedBaseName, ...cleanSub } = s;
      subsAfterBlacklist.push({ ...cleanSub, ...( _resolvedBaseName ? { _matchName: _resolvedBaseName } : {}) });
    }

    const finalizeKeptFrame = (nextSubs) => {
      const uniqueStripped = Array.from(new Set(frameStrippedNames));
      const cleanFinalSubs = nextSubs.map(({ _matchName, ...rest }) => rest);
      const featuredSubs = cleanFinalSubs.filter((s) => !isPovSub(s));
      const soleFeatured = featuredSubs.length === 1;
      const wasSubjectReduced = uniqueStripped.length > 0
        || cleanFinalSubs.length < rawSubs.length
        || featuredSubs.length < rawFeaturedCount;
      const adjustedSubs = (soleFeatured && (wasSubjectReduced || cleanFinalSubs.length > 1))
        ? cleanFinalSubs.map((s) => (!isPovSub(s) ? { ...s, position: 'center' } : s))
        : cleanFinalSubs;

      if (uniqueStripped.length === 0) {
        return {
          ...frame,
          subjects: adjustedSubs,
          ...(wasSubjectReduced ? { _scopeMutated: true } : {}),
        };
      }

      // 收集剥离角色的别名供文本净化，并保护在场保留角色名不被同前缀短名误伤
      const stripTextTerms = [...uniqueStripped];
      const strippedLowerSet = new Set(uniqueStripped.flatMap((n) => extractCharacterNameKeys(n)));
      for (const d of disabledRoster) {
        if (extractCharacterNameKeys(d?.name).some((k) => strippedLowerSet.has(k))) {
          for (const al of (Array.isArray(d.aliases) ? d.aliases : [])) {
            const cleanAl = cleanStr(al);
            if (cleanAl && !stripTextTerms.includes(cleanAl)) stripTextTerms.push(cleanAl);
          }
        }
      }
      const protectedTerms = [];
      for (const keptSub of adjustedSubs) {
        const cleanKn = cleanStr(keptSub?.name);
        if (cleanKn) protectedTerms.push(cleanKn);
        const arch = findArchiveCharacterByName(cleanKn, cardArchive, {
          excludeKeySets: [enabledKeySet, disabledKeySet],
        });
        if (arch) {
          if (cleanStr(arch.name)) protectedTerms.push(cleanStr(arch.name));
          for (const al of (Array.isArray(arch.aliases) ? arch.aliases : [])) {
            if (cleanStr(al)) protectedTerms.push(cleanStr(al));
          }
        }
      }

      const nextTitle = frame.title
        ? stripMentionsFromText(frame.title, stripTextTerms, { soloReduced: false, isComposition: false, protectedTerms })
        : frame.title;
      const safeCleanTitle = nextTitle || (adjustedSubs[0]?.name ? `${cleanStr(adjustedSubs[0].name)}镜头` : '瞬间定格');
      const nextCamera = frame.camera && typeof frame.camera === 'object'
        ? {
          ...frame.camera,
          ...(frame.camera.foreground
            ? {
              foreground: stripMentionsFromText(frame.camera.foreground, stripTextTerms, {
                soloReduced: false,
                isComposition: false,
                protectedTerms,
              }),
            }
            : {}),
          composition: stripMentionsFromText(frame.camera.composition, stripTextTerms, {
            soloReduced: soleFeatured,
            isComposition: true,
            protectedTerms,
          }),
        }
        : frame.camera;
      const nextEnv = frame.environment && typeof frame.environment === 'object'
        ? {
          ...frame.environment,
          ...(frame.environment.location
            ? {
              location: stripMentionsFromText(frame.environment.location, stripTextTerms, {
                soloReduced: false,
                isComposition: false,
                protectedTerms,
              }),
            }
            : {}),
          ...(frame.environment.atmosphere
            ? {
              atmosphere: stripMentionsFromText(frame.environment.atmosphere, stripTextTerms, {
                soloReduced: false,
                isComposition: false,
                protectedTerms,
              }),
            }
            : {}),
        }
        : frame.environment;
      const cleanedSubs = adjustedSubs.map((sub) => {
        const outSub = { ...sub };
        for (const fKey of ['explicit_locks', 'wardrobe_plan', 'kinematic_completion', 'micro_expression', 'outfit_desc', 'posture_and_hands', 'expression_and_gaze']) {
          if (outSub[fKey]) {
            outSub[fKey] = stripMentionsFromText(outSub[fKey], stripTextTerms, {
              soloReduced: soleFeatured,
              isComposition: false,
              protectedTerms,
            });
          }
        }
        return outSub;
      });
      const nextInteraction = stripMentionsFromText(frame.interaction_desc, stripTextTerms, {
        soloReduced: soleFeatured,
        isComposition: false,
        protectedTerms,
      });
      const nextVault = cleanStrippedVaultQueries(frame.vault_queries, stripTextTerms, { protectedTerms });

      return {
        ...frame,
        ...(frame.title !== undefined ? { title: safeCleanTitle } : {}),
        ...(nextCamera ? { camera: nextCamera } : {}),
        ...(nextEnv ? { environment: nextEnv } : {}),
        interaction_desc: nextInteraction,
        ...(nextVault ? { vault_queries: nextVault } : {}),
        subjects: cleanedSubs,
        _strippedSubjects: uniqueStripped,
      };
    };

    const getMatchName = (s) => s._matchName || s.name;

    const applyPlayerPovPreference = (s) => {
      const mName = getMatchName(s);
      if (isSubjectEnabled(mName)) return { ...s };
      const isPlayer = !isPlayerHidden && matchesNameKeySet(mName, playerKeySet);
      if (isPlayer && normPlayerPref === 'pov_ambient') {
        return { ...s, presence_mode: 'pov_ambient' };
      }
      return { ...s };
    };

    // 第 2 步：按 effectiveScope 约束槽位与帧存留
    if (effectiveScope === 'wb_enabled_solo') {
      const nextSubs = [];
      for (const s of subsAfterBlacklist) {
        const mName = getMatchName(s);
        const isEnabled = isSubjectEnabled(mName);
        if (isEnabled) {
          nextSubs.push({ ...s });
          continue;
        }
        const isPlayer = !isPlayerHidden && matchesNameKeySet(mName, playerKeySet);
        if (isPlayer) {
          if (normPlayerPref === 'featured') {
            nextSubs.push({ ...s });
          } else {
            nextSubs.push({ ...s, presence_mode: 'pov_ambient' });
          }
          continue;
        }
        if (isPovSub(s)) {
          nextSubs.push({ ...s, presence_mode: 'pov_ambient' });
          continue;
        }
        pushStripped(s.name);
        if (s._matchName) pushStripped(s._matchName);
      }
      const hasEnabledFeatured = nextSubs.some(
        (s) => !isPovSub(s) && isSubjectEnabled(getMatchName(s)),
      );
      if (!hasEnabledFeatured) continue;
      keptFrames.push(finalizeKeptFrame(nextSubs));
      continue;
    }

    if (effectiveScope === 'wb_enabled_focus') {
      const nextSubs = subsAfterBlacklist.map(applyPlayerPovPreference);
      const hasEnabledFeatured = nextSubs.some(
        (s) => !isPovSub(s) && isSubjectEnabled(getMatchName(s)),
      );
      if (!hasEnabledFeatured) continue;
      keptFrames.push(finalizeKeptFrame(nextSubs));
      continue;
    }

    // 常规模式（all / characters_only / female_only / male_only）+ 黑名单/回退兜底
    const nextSubs = subsAfterBlacklist.map(applyPlayerPovPreference);
    const remainingFeaturedSubs = nextSubs.filter((s) => !isPovSub(s));
    const remainingFeaturedCount = remainingFeaturedSubs.length;
    const onlyDowngradedPovPlayer = frameStrippedNames.length === 0
      && effectiveScope !== 'female_only'
      && effectiveScope !== 'male_only'
      && nextSubs.length > 0
      && normPlayerPref === 'pov_ambient'
      && nextSubs.every((s) => isPovSub(s) && matchesNameKeySet(getMatchName(s), playerKeySet));
    if (rawSubs.length > 0 && (((rawFeaturedCount > 0 && remainingFeaturedCount === 0) && !onlyDowngradedPovPlayer) || nextSubs.length === 0)) {
      continue;
    }
    if (effectiveScope === 'characters_only' && nextSubs.length === 0) {
      continue;
    }
    if (effectiveScope === 'female_only') {
      const hasFemaleFeatured = remainingFeaturedSubs.some((s) => resolveSubjectGender(s) === 'female');
      const hasUnknownFeatured = remainingFeaturedSubs.some((s) => resolveSubjectGender(s) === 'unknown');
      if (!hasFemaleFeatured && !hasUnknownFeatured) continue;
    }
    if (effectiveScope === 'male_only' && !remainingFeaturedSubs.some((s) => resolveSubjectGender(s) === 'male')) {
      continue;
    }
    keptFrames.push(finalizeKeptFrame(nextSubs));
  }

  // 第 3 步：重排 frame_id 与空帧自动转 skipped: true
  if (rawFrames.length > 0 && keptFrames.length === 0) {
    return {
      ...storyboard,
      skipped: true,
      skip_reason: '本楼未包含允许出图的选中角色镜头，已自动跳过',
      frames: [],
    };
  }

  const renumbered = keptFrames.map((f, idx) => ({
    ...f,
    frame_id: `F${idx + 1}`,
  }));

  return {
    ...storyboard,
    skipped: false,
    skip_reason: '',
    frames: renumbered,
  };
}

function getMissingDnaTokens(promptText, dnaText) {
  const dnaTokens = splitCleanTags(dnaText);
  if (dnaTokens.length === 0) return [];
  const lowPrompt = String(promptText || '').toLowerCase();
  const missing = [];
  for (const tok of dnaTokens) {
    const bare = tok.replace(/^-?\d+(?:\.\d+)?::|::$/g, '').trim().toLowerCase();
    if (!bare) continue;
    if ((bare === '1girl' || bare === 'girl') && /\b(?:1?girl|woman)\b/i.test(lowPrompt)) continue;
    if ((bare === '1boy' || bare === 'boy') && /\b(?:1?boy|man)\b/i.test(lowPrompt)) continue;
    if (!lowPrompt.includes(bare)) {
      missing.push(tok);
    }
  }
  return missing;
}

function normalizeCenter(rawCenter) {
  if (!rawCenter) return null;
  if (Array.isArray(rawCenter) && rawCenter.length >= 2) {
    const x = parseFiniteNumber(rawCenter[0]);
    const y = parseFiniteNumber(rawCenter[1]);
    if (x !== null && y !== null) {
      return { x: Number(clamp(x, 0.05, 0.95).toFixed(3)), y: Number(clamp(y, 0.05, 0.95).toFixed(3)) };
    }
  }
  if (typeof rawCenter === 'object') {
    const x = parseFiniteNumber(rawCenter.x);
    const y = parseFiniteNumber(rawCenter.y);
    if (x !== null && y !== null) {
      return { x: Number(clamp(x, 0.05, 0.95).toFixed(3)), y: Number(clamp(y, 0.05, 0.95).toFixed(3)) };
    }
  }
  return null;
}

const SOLO_DUAL_PHRASE_EXACT_RE = /^(?:(?:[2-9]\d*\+?|multiple)\s*(?:girls?|boys?|people|characters?|others?)|duo|trio|group|couple|twins|siblings|pair|two[- ]shot|others|two\s+(?:girls?|women|men|boys?|people)|both\s+(?:girls|boys)|2\s*girls?\s*1\s*boy|1\s*girl\s*1\s*boy|1\s*boy\s*(?:,|and|&)?\s*1\s*girl|1\s*girl\s*(?:,|and|&)?\s*1\s*boy)$/i;
const SOLO_DUAL_PHRASE_INLINE_RE = /\b(?:(?:[2-9]\d*\+?|multiple)\s*(?:girls?|boys?|people|characters?|others?)|two\s+(?:girls?|women|men|boys?|people)|both\s+(?:girls|boys)|duo|trio|twins|two[- ]shot|(?:a\s+)?couple(?!\s+of\b)|1\s*boy\s*(?:and|&)\s*1\s*girl|1\s*girl\s*(?:and|&)\s*1\s*boy|1\s*boy\s*1\s*girl|1\s*girl\s*1\s*boy|2\s*girls?\s*1\s*boy|1\s*boy\s*2\s*girls?)\b/gi;
const NON_BARE_GROUP_CONTEXT_RE = /\b(?:threesome|gangbang|orgy|crowd|disembodied|faceless\s+males?|surrounded\s+by)\b/i;
const POV_BODY_CONTEXT_RE = /\b(?:pov(?:\s+hands?)?|disembodied|head\s+out\s+of\s+frame|faceless\s+(?:male|female)s?|(?:male|female|man's|men's|woman's|women's)\s+(?:hands?|arms?))\b/i;
const POV_CHAR_SLOT_TEXT_RE = /\b(?:pov\s+hands?|disembodied|head\s+out\s+of\s+frame|faceless\s+(?:male|female)s?)\b/i;

function stripDualPhrasesFromSegment(seg, oppositeTagRe) {
  const s = String(seg || '').trim();
  if (!s) return '';
  if (/^(?:-?\d+(?:\.\d+)?::|::+)$/.test(s)) return '';

  const dd = /^(-?\d+(?:\.\d+)?)?::([\s\S]*?)::$/.exec(s);
  if (dd) {
    const innerSegs = splitTopLevelSegments(dd[2]);
    const innerKept = innerSegs.map((sub) => stripDualPhrasesFromSegment(sub, oppositeTagRe)).filter(Boolean);
    if (innerKept.length === 0) return '';
    const prefix = dd[1] != null && dd[1] !== '' ? `${dd[1]}::` : '::';
    return `${prefix}${innerKept.join(', ')}::`;
  }

  const braces = /^(\{+)([\s\S]*?)(\}+)$/.exec(s);
  if (braces && braces[1].length === braces[3].length) {
    const innerSegs = splitTopLevelSegments(braces[2]);
    const innerKept = innerSegs.map((sub) => stripDualPhrasesFromSegment(sub, oppositeTagRe)).filter(Boolean);
    if (innerKept.length === 0) return '';
    return `${braces[1]}${innerKept.join(', ')}${braces[3]}`;
  }

  const brackets = /^(\[+)([\s\S]*?)(\]+)$/.exec(s);
  if (brackets && brackets[1].length === brackets[3].length) {
    const innerSegs = splitTopLevelSegments(brackets[2]);
    const innerKept = innerSegs.map((sub) => stripDualPhrasesFromSegment(sub, oppositeTagRe)).filter(Boolean);
    if (innerKept.length === 0) return '';
    return `${brackets[1]}${innerKept.join(', ')}${brackets[3]}`;
  }

  const parens = /^(\(+)([\s\S]*?)(\)+)$/.exec(s);
  if (parens && parens[1].length === parens[3].length) {
    const rawInner = parens[2].trim();
    if (!rawInner) return '';
    const innerParts = splitTopLevelSegments(rawInner);
    const tailW = innerParts.length >= 2 && !innerParts.slice(0, -1).some((p) => /:(-?\d+(?:\.\d+)?)\s*$/.test(p))
      ? /^([\s\S]*?):(-?\d+(?:\.\d+)?)$/.exec(innerParts[innerParts.length - 1])
      : null;
    if (tailW) {
      const groupParts = [...innerParts.slice(0, -1), tailW[1].trim()].filter(Boolean);
      const innerKept = groupParts.map((sub) => stripDualPhrasesFromSegment(sub, oppositeTagRe)).filter(Boolean);
      if (innerKept.length === 0) return '';
      return `${parens[1]}${innerKept.join(', ')}:${tailW[2]}${parens[3]}`;
    }
    const innerKept = innerParts.map((sub) => stripDualPhrasesFromSegment(sub, oppositeTagRe)).filter(Boolean);
    if (innerKept.length === 0) return '';
    return `${parens[1]}${innerKept.join(', ')}${parens[3]}`;
  }

  const wMatch = /^([\s\S]*?):(-?\d+(?:\.\d+)?)$/.exec(s);
  const coreText = (wMatch ? wMatch[1] : s).trim();
  const weightTail = wMatch ? `:${wMatch[2]}` : '';
  if (!coreText || /^[:,\s]+$/.test(coreText)) return '';

  const normPart = coreText.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normPart || SOLO_DUAL_PHRASE_EXACT_RE.test(normPart)) return '';
  if (oppositeTagRe && oppositeTagRe.test(normPart)) return '';
  const cleanedCore = coreText
    .replace(SOLO_DUAL_PHRASE_INLINE_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[,\s]+|[,\s]+$/g, '')
    .trim();
  if (!cleanedCore || /^[:,\s]+$/.test(cleanedCore)) return '';
  return weightTail ? `${cleanedCore}${weightTail}` : cleanedCore;
}

function stripDualPhrasesFromBaseCaption(rawBase = '', soleGender = 'female', { allowPovCounterpart = false } = {}) {
  const parts = splitTopLevelSegments(String(rawBase || ''));
  let oppositeTagRe = null;
  if (allowPovCounterpart) {
    oppositeTagRe = soleGender === 'female'
      ? /^(?:[2-9]\d*\+?\s*(?:boys?|males?)|multiple\s+(?:boys?|males?))$/i
      : (soleGender === 'male' ? /^(?:[2-9]\d*\+?\s*(?:girls?|females?)|multiple\s+(?:girls?|females?))$/i : null);
  } else {
    oppositeTagRe = soleGender === 'female'
      ? /^(?:1\s*boy|boy|boys|man|men|male|males|\d+\+?\s*boys?|multiple\s+boys?|\d+\+?\s*males?)$/i
      : (soleGender === 'male' ? /^(?:1\s*girl|girl|girls|woman|women|female|females|\d+\+?\s*girls?|multiple\s+girls?|\d+\+?\s*females?)$/i : null);
  }
  const kept = parts.map((part) => stripDualPhrasesFromSegment(part, oppositeTagRe)).filter(Boolean);
  let res = kept.join(', ');
  const low = res.toLowerCase();
  const hasCountHead = soleGender === 'male'
    ? /\b1boy\b/i.test(low)
    : (soleGender === 'female' ? /\b1girl\b/i.test(low) : /\b(?:1girl|1boy)\b/i.test(low));
  const hasSolo = /\bsolo\b/i.test(low);
  const headTag = soleGender === 'male' ? '1boy' : (soleGender === 'female' ? '1girl' : '');
  const toInsert = [];
  if (headTag && !hasCountHead) toInsert.push(headTag);
  if (!hasSolo && !allowPovCounterpart) toInsert.push('solo');
  if (toInsert.length > 0) {
    const segs = res ? splitTopLevelSegments(res) : [];
    const ratingIdx = segs.findIndex((s) => /^rating:/i.test(s));
    if (ratingIdx >= 0) {
      segs.splice(ratingIdx + 1, 0, ...toInsert);
      res = segs.join(', ');
    } else {
      res = [...toInsert, ...segs].join(', ');
    }
  }
  return res;
}

function buildPlanSubjectMatchKeys(sub, cardArchive) {
  const keys = new Set();
  if (!sub || typeof sub !== 'object') return keys;
  for (const k of extractCharacterNameKeys(sub.name)) keys.add(k);
  const archChar = findArchiveCharacterByName(sub.name, cardArchive);
  if (archChar) {
    for (const n of [archChar.name, ...(Array.isArray(archChar.aliases) ? archChar.aliases : [])]) {
      for (const k of extractCharacterNameKeys(n)) keys.add(k);
    }
  }
  return keys;
}

function normalizeExpandedPrompt(
  raw,
  storyboard,
  cardArchive,
  {
    preserveDirectEdits = false,
    worldbookCtx = null,
    triggerScope = 'all',
    isSlotOverride = false,
    hasExplicitScopeOverride = false,
    userPersonaName = '',
  } = {},
) {
  const isArr = Array.isArray(raw);
  const src = (!isArr && raw && typeof raw === 'object') ? raw : {};
  const normSb = (storyboard && Array.isArray(storyboard.frames))
    ? storyboard
    : (storyboard && typeof storyboard === 'object' ? normalizeStoryboardPlan(storyboard) : { frames: [] });
  const planFrames = Array.isArray(normSb.frames) ? normSb.frames : [];
  const rawFrames = isArr
    ? raw
    : (Array.isArray(src.frames)
      ? src.frames
      : ((src.base_caption !== undefined || src.positive !== undefined || src.char_captions || src.characters) ? [src] : []));

  const scopeForResolution = (isSlotOverride && !hasExplicitScopeOverride) ? 'all' : triggerScope;
  const { effectiveScope } = resolveEffectiveCharacterScope(scopeForResolution, worldbookCtx);
  const enabledRoster = Array.isArray(worldbookCtx?.enabledRoster) ? worldbookCtx.enabledRoster : [];
  const disabledRoster = Array.isArray(worldbookCtx?.disabledRoster) ? worldbookCtx.disabledRoster : [];
  const enabledKeySet = buildRosterKeySet(enabledRoster);
  const enabledExactKeySet = buildRosterExactKeySet(enabledRoster, { namesOnly: true });
  const disabledExactKeySet = new Set();
  for (const k of buildRosterExactKeySet(disabledRoster)) {
    if (!enabledExactKeySet.has(k)) disabledExactKeySet.add(k);
  }
  const disabledKeySet = new Set();
  for (const k of buildRosterKeySet(disabledRoster)) {
    if (!enabledKeySet.has(k) || disabledExactKeySet.has(k)) {
      if (!enabledExactKeySet.has(k)) disabledKeySet.add(k);
    }
  }
  const isSubjectEnabled = (rawName) => {
    if (matchesExactKeySet(rawName, disabledExactKeySet) && !matchesExactKeySet(rawName, enabledExactKeySet)) {
      return false;
    }
    return matchesNameKeySet(rawName, enabledKeySet);
  };
  const isSubjectDisabled = (rawName) => {
    if (matchesExactKeySet(rawName, disabledExactKeySet) && !matchesExactKeySet(rawName, enabledExactKeySet)) {
      return true;
    }
    return !isSubjectEnabled(rawName) && matchesNameKeySet(rawName, disabledKeySet);
  };
  const isPovSub = (s) => Boolean(
    s && (s.presence_mode === 'pov_ambient' || s.role === 'pov_ambient' || s.presence_mode === 'background' || s.presence_mode === 'ambient'),
  );
  const playerObj = cardArchive?.player || null;
  const persona = cardArchive?.user_persona || null;
  const rawPlayerPref = cleanStr(playerObj?.framePreference ?? persona?.default_mode ?? 'auto')
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  const isPlayerHidden = (playerObj ? playerObj.enabled === false : false)
    || rawPlayerPref === 'hidden'
    || rawPlayerPref === 'none'
    || rawPlayerPref === 'off';
  const playerKeySet = buildPlayerKeySet(cardArchive, {
    excludeKeySets: [enabledExactKeySet],
    extraNames: [userPersonaName],
    protectPlayerOwnNames: true,
  });

  const frames = rawFrames.map((rf, idx) => {
    const f = rf && typeof rf === 'object' ? rf : {};
    const fIdNorm = cleanStr(f.frame_id).toLowerCase();
    const matchedPlanFrame = (fIdNorm
      ? planFrames.find((pf) => cleanStr(pf?.frame_id).toLowerCase() === fIdNorm)
      : null)
      || planFrames[idx]
      || null;
    const planFrame = matchedPlanFrame || {};
    const rawChars = Array.isArray(f.characters)
      ? f.characters
      : (Array.isArray(f.char_captions) ? f.char_captions : []);

    const hasAuthoritativeSubjects = Boolean(matchedPlanFrame && Array.isArray(matchedPlanFrame.subjects));
    const planSubjects = hasAuthoritativeSubjects ? matchedPlanFrame.subjects : [];
    const strippedKeySet = new Set(
      Array.isArray(planFrame._strippedSubjects)
        ? planFrame._strippedSubjects.flatMap((n) => extractCharacterNameKeys(n))
        : [],
    );

    const isHardForbiddenRawChar = (chName) => {
      if (!chName) return false;
      if (strippedKeySet.size > 0 && matchesNameKeySet(chName, strippedKeySet)) return true;
      if (isSubjectDisabled(chName)) return true;
      if (!isSubjectEnabled(chName) && isPlayerHidden && matchesNameKeySet(chName, playerKeySet)) return true;
      if (effectiveScope === 'wb_enabled_solo' && enabledKeySet.size === 0) {
        const isNonHiddenPlayer = !isPlayerHidden && matchesNameKeySet(chName, playerKeySet);
        if (!isNonHiddenPlayer) return true;
      }
      return false;
    };

    const isScopeForbiddenRawChar = (chName) => {
      if (isHardForbiddenRawChar(chName)) return true;
      if (chName && effectiveScope === 'wb_enabled_solo' && enabledKeySet.size > 0) {
        const isEnabled = isSubjectEnabled(chName);
        const isNonHiddenPlayer = !isPlayerHidden && matchesNameKeySet(chName, playerKeySet);
        const matchesPovPlan = planSubjects.some(
          (ps) => isPovSub(ps) && matchesNameKeySet(chName, buildPlanSubjectMatchKeys(ps, cardArchive)),
        );
        if (!isEnabled && !isNonHiddenPlayer && !matchesPovPlan) return true;
      }
      return false;
    };

    let alignedItems = rawChars
      .filter((rc) => !preserveDirectEdits || !isScopeForbiddenRawChar(cleanStr(rc?.name)))
      .map((rc, cIdx) => ({
        rc,
        planSub: planSubjects[cIdx] || {},
      }));

    if (!preserveDirectEdits && (hasAuthoritativeSubjects || worldbookCtx)) {
      if (hasAuthoritativeSubjects && planSubjects.length === 0) {
        alignedItems = [];
      } else if (hasAuthoritativeSubjects) {
        const planSubKeySets = planSubjects.map((ps) => buildPlanSubjectMatchKeys(ps, cardArchive));
        const allAllowedPlanKeys = new Set();
        for (const ks of planSubKeySets) {
          for (const k of ks) allAllowedPlanKeys.add(k);
        }
        const usedPlanIndices = new Set();
        const assignedByOrigIdx = new Map();

        // Pass 1: 精确匹配名称/别名的轨道
        rawChars.forEach((rc, cIdx) => {
          const chName = cleanStr(rc?.name);
          if (!chName || isScopeForbiddenRawChar(chName)) return;
          const isPlayerName = !isPlayerHidden && matchesNameKeySet(chName, playerKeySet);
          const hitIdx = planSubjects.findIndex((ps, pIdx) => {
            if (usedPlanIndices.has(pIdx)) return false;
            if (matchesNameKeySet(chName, planSubKeySets[pIdx])) return true;
            if (isPlayerName && matchesNameKeySet(ps.name, playerKeySet)) return true;
            return false;
          });
          if (hitIdx >= 0) {
            usedPlanIndices.add(hitIdx);
            assignedByOrigIdx.set(cIdx, { rc, planSub: planSubjects[hitIdx] });
          }
        });

        // Pass 2: 仅对未占用且非硬禁/非他角的匿名或音译轨道按顺序补位，总数绝不超过 planSubjects.length
        rawChars.forEach((rc, cIdx) => {
          if (assignedByOrigIdx.has(cIdx)) return;
          if (usedPlanIndices.size >= planSubjects.length) return;
          const chName = cleanStr(rc?.name);
          if (chName) {
            if (isHardForbiddenRawChar(chName)) return;
            const archHit = findArchiveCharacterByName(chName, cardArchive, {
              excludeKeySets: [enabledKeySet, disabledKeySet],
            });
            if (archHit && !matchesNameKeySet(archHit.name, allAllowedPlanKeys)) return;
            if (isSubjectEnabled(chName) && !matchesNameKeySet(chName, allAllowedPlanKeys)) return;
          }
          const freeIdx = planSubjects.findIndex((_, pIdx) => !usedPlanIndices.has(pIdx));
          if (freeIdx >= 0) {
            usedPlanIndices.add(freeIdx);
            assignedByOrigIdx.set(cIdx, { rc, planSub: planSubjects[freeIdx] });
          }
        });

        alignedItems = rawChars
          .map((_, cIdx) => assignedByOrigIdx.get(cIdx))
          .filter(Boolean);
      } else if (worldbookCtx) {
        alignedItems = rawChars
          .filter((rc) => !isScopeForbiddenRawChar(cleanStr(rc?.name)))
          .map((rc, cIdx) => ({ rc, planSub: planSubjects[cIdx] || {} }));
      }
    }

    const wasPruned = Boolean(
      (Array.isArray(planFrame._strippedSubjects) && planFrame._strippedSubjects.length > 0)
      || planFrame._scopeMutated
      || rawChars.length > alignedItems.length
      || (hasAuthoritativeSubjects && planSubjects.length > alignedItems.length),
    );

    const characters = alignedItems.map(({ rc, planSub }, cIdx) => {
      const ch = rc && typeof rc === 'object' ? rc : {};
      const name = cleanStr(ch.name || planSub.name || `角色${cIdx + 1}`);
      const archiveChar = findArchiveCharacterByName(name, cardArchive, {
        excludeKeySets: [enabledKeySet, disabledKeySet],
      }) || (planSub?.name ? findArchiveCharacterByName(planSub.name, cardArchive, {
        excludeKeySets: [enabledKeySet, disabledKeySet],
      }) : null);
      const rawSubGender = cleanStr(ch.gender || archiveChar?.gender || planSub.gender);
      const gender = rawSubGender ? normalizeGender(rawSubGender, '') : '';

      let prompt = cleanStr(ch.prompt ?? ch.char_caption ?? ch.caption ?? '');
      const archDna = archiveChar?.dna || archiveChar?.dnaTags || '';
      const archAcc = archiveChar?.accessories || '';
      const archUc = archiveChar?.default_uc || archiveChar?.negativeTags || '';

      const isPovAmbient = isPovSub(planSub)
        || POV_CHAR_SLOT_TEXT_RE.test(prompt.replace(/_/g, ' '));
      if (!preserveDirectEdits && !isPovAmbient) {
        const missingDna = getMissingDnaTokens(prompt, archDna);
        const missingAcc = getMissingDnaTokens(prompt, archAcc);
        if (missingDna.length > 0 || missingAcc.length > 0) {
          const prefixHead = gender === 'male' ? 'boy' : (gender === 'female' ? 'girl' : '');
          const hasGenderHead = /^(?:1?girl|1?boy|woman|man)\b/i.test(prompt);
          const mergedMissing = [...missingDna, ...missingAcc].join(', ');
          prompt = (hasGenderHead || !prefixHead)
            ? dedupeTagsJoin([mergedMissing, prompt])
            : dedupeTagsJoin([prefixHead, mergedMissing, prompt]);
        }
      }

      const uc = preserveDirectEdits
        ? cleanStr(ch.uc ?? ch.negative ?? '')
        : dedupeTagsJoin([archUc, ch.uc || ch.negative || '']);

      const rawCenter = normalizeCenter(ch.center !== undefined ? ch.center : (Array.isArray(ch.centers) ? ch.centers[0] : null));
      const recenterSolo = wasPruned && alignedItems.length === 1 && !isPovAmbient;
      const center = recenterSolo ? { x: 0.5, y: 0.5 } : rawCenter;

      return {
        name,
        gender,
        prompt,
        char_caption: prompt,
        uc,
        center,
        centers: center ? [center] : [{ x: 0.5, y: 0.5 }],
        _isPovAmbient: isPovAmbient,
      };
    });

    let baseCaption = cleanStr(f.base_caption ?? f.positive ?? '');
    const featuredChars = characters.filter((c) => !c._isPovAmbient);
    const povChars = characters.filter((c) => c._isPovAmbient);
    const soleFeatured = featuredChars.length === 1;
    const baseCleanForCheck = baseCaption.replace(/_/g, ' ');
    const charsCleanForCheck = characters.map((c) => c.prompt.replace(/_/g, ' ')).join(', ');
    const hasNonBareGroup = NON_BARE_GROUP_CONTEXT_RE.test(baseCleanForCheck);
    const hasPovAmbientPlanSub = povChars.length > 0 || planSubjects.some((ps) => isPovSub(ps));
    const hasPovBodyContext = POV_BODY_CONTEXT_RE.test(baseCleanForCheck) || POV_BODY_CONTEXT_RE.test(charsCleanForCheck);
    const allowPovCounterpart = hasPovAmbientPlanSub || hasPovBodyContext;
    if (
      !preserveDirectEdits
      && soleFeatured
      && !hasNonBareGroup
      && (wasPruned || hasAuthoritativeSubjects || allowPovCounterpart)
    ) {
      baseCaption = stripDualPhrasesFromBaseCaption(baseCaption, featuredChars[0].gender, { allowPovCounterpart });
    }

    const publicCharacters = characters.map(({ _isPovAmbient, ...rest }) => rest);

    const negExtra = cleanStr(f.negative_extra ?? '');
    const negPrompt = cleanStr(f.negative_prompt ?? f.negativePrompt ?? '');

    return {
      frame_id: cleanStr(f.frame_id || planFrame.frame_id || `f${idx + 1}`).toLowerCase(),
      title: cleanStr(planFrame.title || f.title || `瞬间定格 ${idx + 1}`),
      anchor_quote: cleanStr(planFrame.anchor_quote || f.anchor_quote || ''),
      rating: normalizeRating(f.rating || planFrame.rating, 'S'),
      size: normalizeSize(f.size || planFrame.size, '832x1216'),
      base_caption: baseCaption,
      characters: publicCharacters,
      char_captions: publicCharacters.map((c) => ({
        name: c.name,
        char_caption: c.prompt,
        centers: c.centers,
        uc: c.uc,
      })),
      negative_extra: negExtra || negPrompt,
      negative_prompt: negPrompt || negExtra,
      ...(f.seed != null && f.seed !== '' && Number.isFinite(Number(f.seed)) && Number(f.seed) >= 0 ? { seed: Math.floor(Number(f.seed)) } : {}),
    };
  });

  return { frames };
}

module.exports = {
  MASK_PREFIX,
  UC_PRESET_IDS,
  DEFAULT_NEGATIVE_PROMPT,
  BUILTIN_WRITER_PRESETS,
  VALID_TRIGGER_SCOPES,
  normalizeTriggerScope,
  resolveEffectiveCharacterScope,
  extractCharacterNameKeys,
  buildPlayerKeySet,
  buildRosterKeySet,
  buildRosterExactKeySet,
  buildTermRegex,
  findArchiveCharacterByName,
  enforceStoryboardCharacterScope,
  deepClone,
  createDefaultConfig,
  normalizeConfig,
  normalizeChainEntry,
  ensureUserChainsInitialized,
  normalizeWriterPreset,
  normalizeGender,
  parseExternalArtistChain,
  maskSingleSecret,
  maskProxyUrl,
  maskProfileExtraHeaders,
  maskConfigSecrets,
  normalizeOriginForBinding,
  resolveIncomingProxyUrl,
  resolveIncomingProfileCredentials,
  resolveIncomingNaiSecrets,
  mergeIncomingConfig,
  collectConfigSecrets,
  redactSecrets,
  normalizeCardArchive,
  alignRegexAnchor,
  normalizeStoryboardPlan,
  normalizeExpandedPrompt,
  normalizeRating,
  capRating,
  normalizeSize,
  normalizeEnrichmentLevel,
  normalizePromptFormat,
  REASONING_EFFORT_LEVELS,
  SLOT_REASONING_EFFORT_LEVELS,
  normalizeReasoningEffort,
  resolveEffectiveReasoningEffort,
  dedupeTagsJoin,
};
