/**
 * 绘幕 (CineFrame) v2.1.7 纯前端本地运行时网关
 *
 * 职责：
 * - 无服务端插件时在浏览器侧提供与 server-plugin/index.js 100% 对齐的 26+ API 路由与内存事件总线
 * - 通过 VirtualFs + ST 原生 /api/files/* + IndexedDB 双保险实现配置/世界书/画廊索引跨设备持久化
 * - 图片通过 ST 原生 /api/images/upload & /api/images/delete 落盘（免塞爆 .jsonl）
 * - NAI / ComfyUI / LLM 首选浏览器直连，遇 CORS TypeError 自动降级走 ST 原生代理端点
 */

import { createBrowserCineframeCore, MiniBuffer } from './vendor/cineframe-core.bundle.js?v=2.1.7';

const IDB_NAME = 'cineframe_standalone_v1';
const IDB_STORE = 'files';
const IDB_VERSION = 1;

const REMOTE_CONFIG_FILE = 'cineframe_config_v1.json';
const REMOTE_HISTORY_FILE = 'cineframe_history_v1.json';
const REMOTE_HISTORY_DELETED_FILE = 'cineframe_history_deleted_v1.json';
const REMOTE_WB_INDEX_FILE = 'cineframe_wb_index_v1.json';
const REMOTE_CARDS_FILE = 'cineframe_cards_v1.json';

const SAFE_ASSET_FILE_RE = /^[a-zA-Z0-9_\-.]+$/;

const STATIC_ASSETS = [
  { rel: './assets/chains.json', vfsPath: '/cineframe/assets/chains.json' },
  { rel: './assets/default-comfy-api.json', vfsPath: '/cineframe/assets/default-comfy-api.json' },
  { rel: './assets/generic-vault.json', vfsPath: '/cineframe/assets/generic-vault.json' },
];

const STANDALONE_PLUGIN_INFO = {
  id: 'cineframe',
  name: '绘幕 (CineFrame)',
  version: '2.1.7',
  description: 'SillyTavern 免后端纯前端四步视觉导演与 NAI/ComfyUI 同源生图扩展',
  mode: 'standalone',
};

function fnv1aHash(str) {
  const s = String(str || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function utf8ToBase64(str) {
  return MiniBuffer.from(String(str ?? ''), 'utf8').toString('base64');
}

function utf8ToHex(str) {
  return MiniBuffer.from(String(str ?? ''), 'utf8').toString('hex');
}

function assertSafeAssetFileName(name) {
  const s = String(name || '').trim();
  if (!s || s.startsWith('.') || s.includes('..') || !SAFE_ASSET_FILE_RE.test(s)) {
    throw new Error(`非法服务端文件名: ${name}`);
  }
  return s;
}

export function toSafeWorldbookFileName(bookId) {
  const raw = String(bookId || '').trim();
  if (/^[a-zA-Z0-9_-]{1,80}$/.test(raw)) {
    return assertSafeAssetFileName(`cineframe_wb_${raw}.json`);
  }
  const asciiHint = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  const h = fnv1aHash(raw);
  const hex = utf8ToHex(raw).slice(0, 16);
  return assertSafeAssetFileName(`cineframe_wb_${asciiHint ? `${asciiHint}_` : ''}${h}_${hex}.json`);
}

function sanitizeSafeSegment(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean === '.' || clean === '..' || clean.length > 160 || clean.includes('\0') || clean.includes('..') || /[\\/\x00-\x1f]/.test(clean)) {
    return '';
  }
  return clean;
}

function sanitizeSingleLayerChName(cardSlug) {
  const clean = String(cardSlug || 'default_card')
    .trim()
    .replace(/[\\/\x00-\x1f]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'default_card';
  return `cineframe_${clean}`;
}

function getStRequestHeaders(extra = {}) {
  const ctx = typeof window !== 'undefined' ? window.SillyTavern?.getContext?.() : null;
  const reqHdrs = ctx?.getRequestHeaders?.();
  const base = (reqHdrs && typeof reqHdrs === 'object' && Object.keys(reqHdrs).length > 0)
    ? { ...reqHdrs }
    : { 'Content-Type': 'application/json' };
  return { ...base, ...extra };
}

function isCorsOrNetworkTypeError(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR' || err.code === 'TIMEOUT') {
    return false;
  }
  const msg = String(err.message || '');
  if ((err instanceof TypeError || err.name === 'TypeError') && (!msg || /failed to fetch|fetch failed|load failed|network|cors|cross-origin|connection/i.test(msg))) {
    return true;
  }
  return /failed to fetch|load failed|networkerror|cors|cross-origin/i.test(msg);
}

function combineSignals(extSignal, timeoutMs) {
  let timeoutCtrl = null;
  let timer = null;
  let cleanup = null;

  if (timeoutMs > 0) {
    timeoutCtrl = new AbortController();
    timer = setTimeout(() => {
      const err = typeof DOMException !== 'undefined'
        ? new DOMException(`请求超时 (${Math.round(timeoutMs / 1000)}s)`, 'TimeoutError')
        : Object.assign(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`), { name: 'TimeoutError', code: 'TIMEOUT' });
      timeoutCtrl.abort(err);
    }, timeoutMs);
  }

  let signal = undefined;
  if (extSignal && timeoutCtrl) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      signal = AbortSignal.any([extSignal, timeoutCtrl.signal]);
    } else {
      const combined = new AbortController();
      const onExt = () => combined.abort(extSignal.reason);
      const onTo = () => combined.abort(timeoutCtrl.signal.reason);
      if (extSignal.aborted) onExt();
      else if (timeoutCtrl.signal.aborted) onTo();
      else {
        extSignal.addEventListener('abort', onExt, { once: true });
        timeoutCtrl.signal.addEventListener('abort', onTo, { once: true });
        cleanup = () => {
          extSignal.removeEventListener('abort', onExt);
          timeoutCtrl.signal.removeEventListener('abort', onTo);
        };
      }
      signal = combined.signal;
    }
  } else if (extSignal) {
    signal = extSignal;
  } else if (timeoutCtrl) {
    signal = timeoutCtrl.signal;
  }

  return {
    signal,
    timeoutCtrl,
    dispose() {
      if (timer) clearTimeout(timer);
      cleanup?.();
    },
  };
}

function headersToLowerMap(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((val, key) => {
      out[String(key).toLowerCase()] = String(val);
    });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v != null) out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

function wrapBufferResponse(status, headersObj, bufOrText) {
  const buffer = bufOrText instanceof Uint8Array
    ? MiniBuffer.from(bufOrText)
    : MiniBuffer.from(typeof bufOrText === 'string' ? bufOrText : JSON.stringify(bufOrText), 'utf8');
  const lowerHeaders = headersToLowerMap(headersObj);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: lowerHeaders,
    buffer,
    text() {
      return buffer.toString('utf8');
    },
    json() {
      return JSON.parse(buffer.toString('utf8'));
    },
  };
}

function createIndexedDbMirror() {
  const memoryFallback = new Map();

  function openDb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  return {
    async get(key) {
      const db = await openDb();
      if (!db) return memoryFallback.get(key) ?? null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readonly');
          const store = tx.objectStore(IDB_STORE);
          const req = store.get(key);
          req.onsuccess = () => resolve(req.result?.text ?? null);
          req.onerror = () => resolve(memoryFallback.get(key) ?? null);
          tx.oncomplete = () => db.close();
        } catch {
          resolve(memoryFallback.get(key) ?? null);
        }
      });
    },

    async put(key, text) {
      memoryFallback.set(key, text);
      const db = await openDb();
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          const store = tx.objectStore(IDB_STORE);
          store.put({ key, text, updatedAt: Date.now() });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          resolve();
        }
      });
    },

    async del(key) {
      memoryFallback.delete(key);
      const db = await openDb();
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          const store = tx.objectStore(IDB_STORE);
          store.delete(key);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          resolve();
        }
      });
    },
  };
}

export function createLocalBackend({ fetchImpl } = {}) {
  const getFetch = () => fetchImpl || globalThis.fetch.bind(globalThis);
  const idb = createIndexedDbMirror();
  const eventListeners = new Set();
  const comfyStProxyCache = new Map();
  const llmCorsProxyOrigins = new Set(); // 会话级已知无 CORS 外部 LLM 源缓存（跳过多余直连探测）
  const wbIndexMap = new Map(); // bookId -> safeAsciiFileName
  const writeQueues = new Map(); // remoteFileName -> Promise<void>

  let initialized = false;
  let initPromise = null;
  let serverFilesWritable = true;
  let cachedUniversalScript = null;

  async function doFetch(url, options = {}) {
    const fn = getFetch();
    return fn(url, options);
  }

  async function fetchWithTimeout(url, fetchOpts = {}, timeoutMs = 8000, extSignal = null) {
    const sigHandle = combineSignals(extSignal || fetchOpts.signal || null, timeoutMs);
    try {
      return await doFetch(url, { ...fetchOpts, signal: sigHandle.signal });
    } finally {
      sigHandle.dispose();
    }
  }

  function parseStSseResponse(rawSse) {
    const lines = String(rawSse || '').split(/\r?\n/);
    const textChunks = [];
    const reasoningChunks = [];
    let rawFinish = '';
    let usage = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      const obj = parseJsonSafe(payload);
      if (!obj || typeof obj !== 'object') continue;
      if (obj.usage || obj.usageMetadata) usage = obj.usage || obj.usageMetadata;
      const delta = obj?.choices?.[0]?.delta;
      if (typeof delta?.content === 'string') textChunks.push(delta.content);
      else if (typeof obj?.choices?.[0]?.message?.content === 'string') textChunks.push(obj.choices[0].message.content);
      else if (obj?.type === 'content_block_delta' && obj.delta?.text) textChunks.push(obj.delta.text);
      else if (Array.isArray(obj?.candidates?.[0]?.content?.parts)) {
        textChunks.push(obj.candidates[0].content.parts.map((p) => p?.text || '').join(''));
      }
      if (typeof delta?.reasoning_content === 'string') reasoningChunks.push(delta.reasoning_content);
      else if (typeof delta?.reasoning === 'string') reasoningChunks.push(delta.reasoning);
      else if (obj?.type === 'content_block_delta' && obj.delta?.thinking) reasoningChunks.push(obj.delta.thinking);
      const fr = obj?.choices?.[0]?.finish_reason || obj?.stop_reason || obj?.delta?.stop_reason || obj?.candidates?.[0]?.finishReason || '';
      if (fr) rawFinish = String(fr);
    }
    return {
      text: textChunks.join(''),
      reasoningContent: reasoningChunks.join(''),
      rawFinish,
      usage,
    };
  }

  function extractBearerOrKey(headers, name) {
    for (const [k, v] of Object.entries(headers || {})) {
      if (k.toLowerCase() === name.toLowerCase()) return String(v || '');
    }
    return '';
  }

  function parseJsonSafe(raw) {
    try {
      return JSON.parse(String(raw || ''));
    } catch {
      return null;
    }
  }

  const STRIPPED_PROXY_HEADERS = new Set([
    'content-type',
    'content-length',
    'host',
    'connection',
    'accept-encoding',
  ]);

  const ST_TOP_LEVEL_BODY_KEYS = new Set([
    'messages',
    'model',
    'temperature',
    'max_tokens',
    'max_completion_tokens',
    'stream',
    'presence_penalty',
    'frequency_penalty',
    'top_p',
    'top_k',
    'stop',
    'logit_bias',
    'seed',
    'n',
  ]);

  function buildForwardedHeaders(reqHeaders, fallbackBearer = '') {
    const forwarded = {};
    let hasAuth = false;
    for (const [k, v] of Object.entries(reqHeaders || {})) {
      if (v == null) continue;
      const low = k.toLowerCase();
      if (STRIPPED_PROXY_HEADERS.has(low)) continue;
      if (low === 'authorization') {
        forwarded.Authorization = String(v);
        hasAuth = true;
      } else {
        forwarded[k] = String(v);
      }
    }
    if (!hasAuth && fallbackBearer) {
      forwarded.Authorization = `Bearer ${fallbackBearer}`;
    }
    return forwarded;
  }

  async function callStChatCompletionsFallback(url, options, signal) {
    const reqHeaders = options.headers || {};
    const bodyObj = typeof options.body === 'string'
      ? (parseJsonSafe(options.body) || {})
      : (options.body && typeof options.body === 'object' ? options.body : {});

    let protocol = 'openai';
    let source = 'custom';
    let reverseProxy = '';
    let proxyPassword = '';
    let model = String(bodyObj.model || '');
    let messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
    let temperature = bodyObj.temperature;
    let maxTokens = bodyObj.max_tokens;
    let reasoningEffort = bodyObj.reasoning_effort;
    const anthThinking = bodyObj.thinking && typeof bodyObj.thinking === 'object' ? bodyObj.thinking : null;
    const gemThinkingCfg = bodyObj.generationConfig?.thinkingConfig && typeof bodyObj.generationConfig.thinkingConfig === 'object'
      ? bodyObj.generationConfig.thinkingConfig
      : null;

    if (/\/messages(?:\?|$)/i.test(url)) {
      protocol = 'anthropic';
      source = 'claude';
      proxyPassword = extractBearerOrKey(reqHeaders, 'x-api-key');
      const base = url.replace(/\/messages(?:\?.*)?$/i, '').replace(/\/+$/, '');
      try {
        const parsed = new URL(base);
        if (parsed.hostname.toLowerCase() !== 'api.anthropic.com') {
          reverseProxy = base.replace(/\/+$/, '');
        }
      } catch {
        if (base && !/api\.anthropic\.com/i.test(base)) {
          reverseProxy = base.replace(/\/+$/, '');
        }
      }
      const reconstructed = [];
      if (bodyObj.system) {
        reconstructed.push({ role: 'system', content: String(bodyObj.system) });
      }
      for (const m of messages) {
        if (m && m.content != null) {
          reconstructed.push({ role: m.role || 'user', content: String(m.content) });
        }
      }
      messages = reconstructed;
      if (!reasoningEffort && anthThinking?.type === 'enabled') {
        const bt = Number(anthThinking.budget_tokens) || 0;
        reasoningEffort = bt > 4096 ? 'high' : (bt > 1024 ? 'medium' : 'low');
      }
    } else if (/\/models\/([^/:]+):(?:stream)?generateContent/i.test(url)) {
      protocol = 'gemini_native';
      source = 'makersuite';
      proxyPassword = extractBearerOrKey(reqHeaders, 'x-goog-api-key');
      const mMatch = /\/models\/([^/:]+):(?:stream)?generateContent/i.exec(url);
      if (mMatch) model = decodeURIComponent(mMatch[1]);
      reverseProxy = url
        .replace(/\/models\/[^/]+:(?:stream)?generateContent.*$/i, '')
        .replace(/\/v1beta$/i, '')
        .replace(/\/+$/, '');
      const reconstructed = [];
      const sysParts = bodyObj.systemInstruction?.parts;
      if (Array.isArray(sysParts)) {
        const sysTxt = sysParts.map((p) => p?.text || '').filter(Boolean).join('\n\n');
        if (sysTxt) reconstructed.push({ role: 'system', content: sysTxt });
      }
      for (const c of (Array.isArray(bodyObj.contents) ? bodyObj.contents : [])) {
        const txt = Array.isArray(c?.parts) ? c.parts.map((p) => p?.text || '').filter(Boolean).join('') : '';
        if (txt) {
          reconstructed.push({ role: c.role === 'model' ? 'assistant' : 'user', content: txt });
        }
      }
      messages = reconstructed;
      temperature = bodyObj.generationConfig?.temperature;
      maxTokens = bodyObj.generationConfig?.maxOutputTokens;
      if (!reasoningEffort && gemThinkingCfg) {
        if (gemThinkingCfg.thinkingLevel) {
          const lv = String(gemThinkingCfg.thinkingLevel).toLowerCase();
          reasoningEffort = (lv === 'minimal' || lv === 'none') ? 'none' : lv;
        } else if (gemThinkingCfg.thinkingBudget !== undefined) {
          const gb = Number(gemThinkingCfg.thinkingBudget) || 0;
          reasoningEffort = gb <= 128 ? 'none' : (gb <= 1024 ? 'low' : (gb <= 4096 ? 'medium' : 'high'));
        }
      }
    } else {
      protocol = 'openai';
      source = 'custom';
      const auth = extractBearerOrKey(reqHeaders, 'authorization');
      proxyPassword = auth.replace(/^bearer\s+/i, '').trim();
      reverseProxy = url.replace(/\/chat\/completions(?:\?.*)?$/i, '').replace(/\/+$/, '');
    }

    const wantStream = Boolean(bodyObj.stream);
    const hasOwnSystemMsg = messages.some((m) => m && m.role === 'system');
    let stPayload;
    if (protocol === 'openai') {
      const forwardedHeaders = buildForwardedHeaders(reqHeaders, proxyPassword);
      const extraBody = {};
      for (const [k, v] of Object.entries(bodyObj || {})) {
        if (!ST_TOP_LEVEL_BODY_KEYS.has(k) && v !== undefined) {
          extraBody[k] = v;
        }
      }
      stPayload = {
        chat_completion_source: 'custom',
        custom_url: reverseProxy,
        model,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        ...(bodyObj.max_completion_tokens !== undefined ? { max_completion_tokens: bodyObj.max_completion_tokens } : {}),
        ...(bodyObj.top_p !== undefined ? { top_p: bodyObj.top_p } : {}),
        ...(bodyObj.top_k !== undefined ? { top_k: bodyObj.top_k } : {}),
        ...(bodyObj.presence_penalty !== undefined ? { presence_penalty: bodyObj.presence_penalty } : {}),
        ...(bodyObj.frequency_penalty !== undefined ? { frequency_penalty: bodyObj.frequency_penalty } : {}),
        ...(bodyObj.stop !== undefined ? { stop: bodyObj.stop } : {}),
        ...(bodyObj.logit_bias !== undefined ? { logit_bias: bodyObj.logit_bias } : {}),
        ...(bodyObj.seed !== undefined ? { seed: bodyObj.seed } : {}),
        ...(bodyObj.n !== undefined ? { n: bodyObj.n } : {}),
        stream: wantStream,
        use_sysprompt: !hasOwnSystemMsg,
        ...(Object.keys(forwardedHeaders).length > 0 ? { custom_include_headers: JSON.stringify(forwardedHeaders) } : {}),
        ...(Object.keys(extraBody).length > 0 ? { custom_include_body: JSON.stringify(extraBody) } : {}),
      };
    } else {
      stPayload = {
        chat_completion_source: source,
        ...(reverseProxy ? { reverse_proxy: reverseProxy } : {}),
        proxy_password: proxyPassword,
        model,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        stream: wantStream,
        use_sysprompt: !hasOwnSystemMsg,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(anthThinking ? { thinking: anthThinking } : {}),
        ...(gemThinkingCfg ? { thinkingConfig: gemThinkingCfg } : {}),
      };
    }

    const stRes = await doFetch('/api/backends/chat-completions/generate', {
      method: 'POST',
      headers: getStRequestHeaders(),
      credentials: 'same-origin',
      body: JSON.stringify(stPayload),
      signal,
    });
    const rawText = await stRes.text().catch((readErr) => {
      if (signal?.aborted || readErr?.name === 'AbortError' || readErr?.code === 'ABORT_ERR') {
        throw Object.assign(new Error('任务已取消'), { name: 'AbortError', code: 'ABORT_ERR' });
      }
      return '';
    });
    if (signal?.aborted) {
      throw Object.assign(new Error('任务已取消'), { name: 'AbortError', code: 'ABORT_ERR' });
    }
    const stCt = String(stRes.headers?.get?.('content-type') || '').toLowerCase();
    const isSsePayload = stRes.ok && (stCt.includes('text/event-stream') || rawText.trimStart().startsWith('data:'));
    const stData = isSsePayload ? null : parseJsonSafe(rawText);

    if (!stRes.ok || stData?.error || (!isSsePayload && (!stData || typeof stData !== 'object'))) {
      const errMsg = stData?.error?.message
        || (typeof stData?.error === 'string' ? stData.error : '')
        || stData?.message
        || (stRes.ok && !stData ? `SillyTavern 代理返回非 JSON 响应: ${rawText.slice(0, 200)}` : rawText)
        || stRes.statusText
        || 'SillyTavern 代理聊天请求失败';
      const errStatus = !stRes.ok
        ? stRes.status
        : (!stData
          ? 502
          : (Number(stData?.error?.status || stData?.error?.code) >= 400
            ? Number(stData.error.status || stData.error.code)
            : 400));
      return wrapBufferResponse(
        errStatus,
        { 'content-type': 'application/json' },
        JSON.stringify({ error: { message: String(errMsg) } }),
      );
    }

    const sseParsed = isSsePayload ? parseStSseResponse(rawText) : null;
    const rawChoiceContent = stData?.choices?.[0]?.message?.content;
    const text = isSsePayload
      ? sseParsed.text
      : (typeof rawChoiceContent === 'string'
        ? rawChoiceContent
        : (Array.isArray(rawChoiceContent)
          ? rawChoiceContent.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('')
          : (Array.isArray(stData?.content)
            ? stData.content.map((b) => b?.text || '').join('')
            : (typeof stData?.content === 'string'
              ? stData.content
              : (stData?.candidates?.[0]?.content?.parts?.map((p) => p?.text || '').join('') ?? stData?.reply ?? '')))));

    const rawFinish = isSsePayload
      ? sseParsed.rawFinish
      : (stData?.choices?.[0]?.finish_reason || stData?.stop_reason || stData?.candidates?.[0]?.finishReason || '');
    const isLenTrunc = rawFinish === 'length' || rawFinish === 'max_tokens' || rawFinish === 'MAX_TOKENS';
    const anthStopReason = isLenTrunc ? 'max_tokens' : ((!rawFinish || rawFinish === 'stop') ? 'end_turn' : rawFinish);
    const gemFinishReason = isLenTrunc ? 'MAX_TOKENS' : (rawFinish ? String(rawFinish).toUpperCase() : 'STOP');
    const openaiFinishReason = isLenTrunc ? 'length' : (rawFinish || 'stop');
    const reasoningContent = isSsePayload
      ? sseParsed.reasoningContent
      : (stData?.choices?.[0]?.message?.reasoning_content || stData?.choices?.[0]?.message?.reasoning || '');
    const resolvedUsage = isSsePayload ? sseParsed.usage : (stData?.usage || null);

    let wrapped;
    if (protocol === 'anthropic') {
      const contentBlocks = [];
      if (reasoningContent) contentBlocks.push({ type: 'thinking', thinking: String(reasoningContent) });
      else if (Array.isArray(stData?.content)) {
        for (const b of stData.content) {
          if (b && b.type === 'thinking') contentBlocks.push(b);
        }
      }
      if (String(text)) contentBlocks.push({ type: 'text', text: String(text) });
      wrapped = { content: contentBlocks, stop_reason: anthStopReason, usage: resolvedUsage };
    } else if (protocol === 'gemini_native') {
      wrapped = {
        candidates: [{ content: { parts: [{ text: String(text) }] }, finishReason: gemFinishReason }],
        usageMetadata: resolvedUsage || stData?.usageMetadata || null,
      };
    } else {
      wrapped = (!isSsePayload && stData && Array.isArray(stData.choices))
        ? stData
        : {
          choices: [{
            message: {
              content: String(text),
              ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
            },
            finish_reason: openaiFinishReason,
          }],
          usage: resolvedUsage,
        };
    }
    return wrapBufferResponse(200, { 'content-type': 'application/json' }, JSON.stringify(wrapped));
  }

  async function callStModelsFallback(url, options, signal) {
    const reqHeaders = options.headers || {};
    const auth = extractBearerOrKey(reqHeaders, 'authorization');
    const proxyPassword = auth.replace(/^bearer\s+/i, '').trim();
    const reverseProxy = url.replace(/\/models(?:\?.*)?$/i, '').replace(/\/+$/, '');
    const forwardedHeaders = buildForwardedHeaders(reqHeaders, proxyPassword);

    const stRes = await doFetch('/api/backends/chat-completions/status', {
      method: 'POST',
      headers: getStRequestHeaders(),
      credentials: 'same-origin',
      body: JSON.stringify({
        chat_completion_source: 'custom',
        custom_url: reverseProxy,
        ...(Object.keys(forwardedHeaders).length > 0 ? { custom_include_headers: JSON.stringify(forwardedHeaders) } : {}),
      }),
      signal,
    });
    const rawText = await stRes.text().catch(() => '');
    const stData = parseJsonSafe(rawText);
    if (!stRes.ok || stData?.error) {
      return wrapBufferResponse(
        stRes.ok ? 400 : stRes.status,
        { 'content-type': 'application/json' },
        rawText || JSON.stringify({ error: stData?.error || '获取模型列表失败' }),
      );
    }
    const list = Array.isArray(stData?.data)
      ? stData.data
      : (Array.isArray(stData?.models) ? stData.models : (Array.isArray(stData) ? stData : []));
    return wrapBufferResponse(
      200,
      { 'content-type': 'application/json' },
      JSON.stringify({ data: list }),
    );
  }

  async function callStComfyFallback(url, options, signal) {
    const parsed = new URL(url);
    const origin = `${parsed.origin}${parsed.pathname}`.replace(/\/(?:system_stats|object_info\/.*|prompt|history\/.*|view|queue|interrupt).*$/i, '').replace(/\/+$/, '');
    const method = String(options.method || 'GET').toUpperCase();

    if (/\/system_stats(?:\?|$)/i.test(parsed.pathname)) {
      const res = await doFetch('/api/sd/comfy/ping', {
        method: 'POST',
        headers: getStRequestHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ url: origin }),
        signal,
      });
      if (!res.ok) {
        return wrapBufferResponse(res.status, { 'content-type': 'text/plain' }, await res.text().catch(() => ''));
      }
      return wrapBufferResponse(200, { 'content-type': 'application/json' }, JSON.stringify({ system: { comfyui_version: 'st-proxy' } }));
    }

    if (/\/object_info\/CheckpointLoaderSimple(?:\?|$)/i.test(parsed.pathname)) {
      let models = [];
      try {
        const res = await doFetch('/api/sd/comfy/models', {
          method: 'POST',
          headers: getStRequestHeaders(),
          credentials: 'same-origin',
          body: JSON.stringify({ url: origin }),
          signal,
        });
        if (res.ok) {
          const data = await res.json().catch(() => []);
          if (Array.isArray(data)) {
            models = data.map((m) => (typeof m === 'string' ? m : (m?.value || m?.text || m?.name || ''))).filter(Boolean);
          }
        }
      } catch {
        // 缺少 UNETLoader 等情况下 /api/sd/comfy/models 可能报 500，降级为空列表不阻断探活
        models = [];
      }
      return wrapBufferResponse(
        200,
        { 'content-type': 'application/json' },
        JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [models] } } } }),
      );
    }

    if (/\/object_info\/KSampler(?:\?|$)/i.test(parsed.pathname)) {
      const [sampRes, schedRes] = await Promise.all([
        doFetch('/api/sd/comfy/samplers', {
          method: 'POST',
          headers: getStRequestHeaders(),
          credentials: 'same-origin',
          body: JSON.stringify({ url: origin }),
          signal,
        }).catch(() => null),
        doFetch('/api/sd/comfy/schedulers', {
          method: 'POST',
          headers: getStRequestHeaders(),
          credentials: 'same-origin',
          body: JSON.stringify({ url: origin }),
          signal,
        }).catch(() => null),
      ]);
      const extractNames = async (r) => {
        if (!r || !r.ok) return [];
        const d = await r.json().catch(() => []);
        return Array.isArray(d) ? d.map((x) => (typeof x === 'string' ? x : (x?.value || x?.text || x?.name || ''))).filter(Boolean) : [];
      };
      const [samplers, schedulers] = await Promise.all([extractNames(sampRes), extractNames(schedRes)]);
      return wrapBufferResponse(
        200,
        { 'content-type': 'application/json' },
        JSON.stringify({ KSampler: { input: { required: { sampler_name: [samplers], scheduler: [schedulers] } } } }),
      );
    }

    if (method === 'POST' && /\/prompt(?:\?|$)/i.test(parsed.pathname)) {
      const promptStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body || {});
      const res = await doFetch('/api/sd/comfy/generate', {
        method: 'POST',
        headers: getStRequestHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ url: origin, prompt: promptStr }),
        signal,
      });
      const rawText = await res.text().catch(() => '');
      if (!res.ok) {
        return wrapBufferResponse(res.status, { 'content-type': 'text/plain' }, rawText);
      }
      const data = parseJsonSafe(rawText);
      const b64 = String(data?.data || data?.image || '').replace(/^data:image\/[^;]+;base64,/i, '');
      if (!b64) {
        return wrapBufferResponse(500, { 'content-type': 'text/plain' }, 'ST ComfyUI 代理未返回图片数据');
      }
      const imgBuf = MiniBuffer.from(b64, 'base64');
      const fmt = String(data?.format || 'png').replace(/^\./, '').toLowerCase() || 'png';
      const proxyPromptId = `st_comfy_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      comfyStProxyCache.set(proxyPromptId, { buffer: imgBuf, format: fmt });
      while (comfyStProxyCache.size > 20) {
        const oldestPid = comfyStProxyCache.keys().next().value;
        if (oldestPid) comfyStProxyCache.delete(oldestPid);
        else break;
      }
      return wrapBufferResponse(
        200,
        { 'content-type': 'application/json' },
        JSON.stringify({ prompt_id: proxyPromptId }),
      );
    }

    throw new Error('ComfyUI 请求遭遇浏览器跨域 (CORS) 限制且无可匹配的原生代理端点');
  }

  async function browserTransport(url, options = {}) {
    const parsed = new URL(url);

    // 命中 ComfyUI ST 代理内存缓存的 /history 与 /view 后续步骤
    const histMatch = /\/history\/([^/?]+)$/.exec(parsed.pathname);
    if (histMatch) {
      const pid = decodeURIComponent(histMatch[1]);
      if (comfyStProxyCache.has(pid)) {
        const cached = comfyStProxyCache.get(pid);
        return wrapBufferResponse(
          200,
          { 'content-type': 'application/json' },
          JSON.stringify({
            [pid]: {
              status: { completed: true },
              outputs: {
                '9': {
                  images: [{ filename: `${pid}.${cached.format || 'png'}`, subfolder: '', type: 'output' }],
                },
              },
            },
          }),
        );
      }
    }
    if (/\/view$/i.test(parsed.pathname)) {
      const fn = parsed.searchParams.get('filename') || '';
      const pid = fn.replace(/\.[a-z0-9]+$/i, '');
      if (comfyStProxyCache.has(pid)) {
        const cached = comfyStProxyCache.get(pid);
        return wrapBufferResponse(
          200,
          { 'content-type': `image/${cached.format === 'jpg' ? 'jpeg' : (cached.format || 'png')}` },
          cached.buffer,
        );
      }
    }

    const method = String(options.method || 'GET').toUpperCase();
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      const low = k.toLowerCase();
      if (low === 'host' || low === 'content-length' || low === 'connection') continue;
      if (v != null) cleanHeaders[k] = String(v);
    }

    const currentPageOrigin = (typeof window !== 'undefined' && window.location?.origin)
      ? window.location.origin
      : ((typeof globalThis !== 'undefined' && globalThis.location?.origin) ? globalThis.location.origin : '');
    const urlOrigin = parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
    const isExternalOrigin = Boolean(urlOrigin && urlOrigin !== currentPageOrigin);
    const isLlmChatEndpoint = method === 'POST' && (
      /\/chat\/completions(?:\?|$)/i.test(url)
      || /\/messages(?:\?|$)/i.test(url)
      || /\/models\/[^/:]+:(?:stream)?generateContent/i.test(url)
    );
    const isLlmModelsEndpoint = method === 'GET'
      && /\/models(?:\?|$)/i.test(url)
      && !/generativelanguage\.googleapis\.com\/v1beta\/models/i.test(url);
    const isLlmProxyEligible = isExternalOrigin && (isLlmChatEndpoint || isLlmModelsEndpoint);

    const noTimeout = options.timeoutMs === 0 || options.timeoutMs === false || options.timeoutMs === Infinity;
    const timeoutMs = noTimeout ? 0 : (Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 120000);
    const sigHandle = combineSignals(options.signal, timeoutMs);

    try {
      // 命中已知无 CORS 外部源缓存时，0ms 跳过浏览器直连探测，直走 SillyTavern 原生免跨域代理
      if (isLlmProxyEligible && llmCorsProxyOrigins.has(urlOrigin)) {
        try {
          const proxyRes = isLlmChatEndpoint
            ? await callStChatCompletionsFallback(url, options, sigHandle.signal)
            : await callStModelsFallback(url, options, sigHandle.signal);
          if (proxyRes && (proxyRes.status === 404 || proxyRes.status === 405 || proxyRes.status >= 500)) {
            llmCorsProxyOrigins.delete(urlOrigin);
          }
          return proxyRes;
        } catch (proxyErr) {
          if (options.signal?.aborted) {
            throw Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' });
          }
          if (sigHandle.timeoutCtrl?.signal?.aborted) {
            throw Object.assign(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`), { code: 'ETIMEDOUT', name: 'TimeoutError' });
          }
          llmCorsProxyOrigins.delete(urlOrigin);
          throw proxyErr;
        }
      }

      try {
        const fetchOpts = {
          method,
          headers: cleanHeaders,
          signal: sigHandle.signal,
        };
        if (options.body !== undefined && options.body !== null && method !== 'GET' && method !== 'HEAD') {
          fetchOpts.body = (typeof options.body === 'string' || options.body instanceof Uint8Array)
            ? options.body
            : JSON.stringify(options.body);
        }
        const res = await doFetch(url, fetchOpts);
        const ab = await res.arrayBuffer();
        return wrapBufferResponse(res.status, res.headers, new Uint8Array(ab));
      } catch (err) {
        if (options.signal?.aborted) {
          throw Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' });
        }
        if (sigHandle.timeoutCtrl?.signal?.aborted) {
          throw Object.assign(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`), { code: 'ETIMEDOUT', name: 'TimeoutError' });
        }
        if (!isCorsOrNetworkTypeError(err)) {
          throw err;
        }

        // CORS TypeError 自动降级至 SillyTavern 原生免跨域代理接口，并记忆已知无 CORS 外部源
        if (isLlmChatEndpoint) {
          const proxyRes = await callStChatCompletionsFallback(url, options, sigHandle.signal);
          if (isExternalOrigin && proxyRes && proxyRes.status !== 404 && proxyRes.status !== 405 && proxyRes.status < 500) {
            llmCorsProxyOrigins.add(urlOrigin);
          }
          return proxyRes;
        }

        if (isLlmModelsEndpoint) {
          const proxyRes = await callStModelsFallback(url, options, sigHandle.signal);
          if (isExternalOrigin && proxyRes && proxyRes.status !== 404 && proxyRes.status !== 405 && proxyRes.status < 500) {
            llmCorsProxyOrigins.add(urlOrigin);
          }
          return proxyRes;
        }

        if (/\/(?:system_stats|object_info\/(?:CheckpointLoaderSimple|KSampler)|prompt)(?:\?|$)/i.test(parsed.pathname)) {
          return callStComfyFallback(url, options, sigHandle.signal);
        }

        throw err;
      }
    } finally {
      sigHandle.dispose();
    }
  }

  const core = createBrowserCineframeCore({ transport: browserTransport });
  const {
    prompts,
    writerKnowledgeBook,
    dialectCompiler,
    llmGateway,
    engineNai,
    engineComfyui,
    vaultMatcher,
    packRegistry,
    schemaGuard,
    orchestrator,
    worldbookEngine,
    worldbookWriter,
    step1Recognizer,
  } = core;

  core.orchestrator.eventBus.on('sse', (evt) => {
    for (const fn of eventListeners) {
      try {
        fn(evt);
      } catch {
        // ignore listener failure
      }
    }
  });

  function enqueueRemoteOp(remoteName, taskFn) {
    const safeName = assertSafeAssetFileName(remoteName);
    const prev = writeQueues.get(safeName) || Promise.resolve();
    const next = prev.then(() => taskFn(), () => taskFn());
    const settled = next.then(() => {}, () => {});
    writeQueues.set(safeName, settled);
    settled.finally(() => {
      if (writeQueues.get(safeName) === settled) {
        writeQueues.delete(safeName);
      }
    });
    return next;
  }

  async function uploadRemoteJsonFile(remoteName, text) {
    const safeName = assertSafeAssetFileName(remoteName);
    await idb.put(safeName, text);
    try {
      const res = await fetchWithTimeout('/api/files/upload', {
        method: 'POST',
        headers: getStRequestHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({
          name: safeName,
          data: utf8ToBase64(text),
        }),
      }, 8000);
      if (!res.ok) {
        serverFilesWritable = false;
      } else {
        serverFilesWritable = true;
      }
    } catch {
      serverFilesWritable = false;
    }
  }

  async function deleteRemoteJsonFile(remoteName) {
    const safeName = assertSafeAssetFileName(remoteName);
    await idb.del(safeName);
    try {
      await fetchWithTimeout('/api/files/delete', {
        method: 'POST',
        headers: getStRequestHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ path: `user/files/${safeName}` }),
      }, 5000);
    } catch {
      // ignore server file delete failure
    }
  }

  function buildWbIndexText() {
    const obj = {
      version: 1,
      books: Object.fromEntries(wbIndexMap.entries()),
      updatedAt: new Date().toISOString(),
    };
    return JSON.stringify(obj, null, 2);
  }

  function persistWbIndexSnapshot() {
    const text = buildWbIndexText();
    enqueueRemoteOp(REMOTE_WB_INDEX_FILE, () => uploadRemoteJsonFile(REMOTE_WB_INDEX_FILE, text)).catch(() => {});
  }

  function persistCardsSnapshot() {
    const files = core.vfs.listFilesInDir('/user/cineframe/cards').filter((f) => f.name.endsWith('.json'));
    const cards = {};
    for (const f of files) {
      const slug = f.name.slice(0, -'.json'.length);
      const parsed = parseJsonSafe(f.data);
      if (parsed && typeof parsed === 'object') cards[slug] = parsed;
    }
    const text = JSON.stringify({ version: 1, cards, updatedAt: new Date().toISOString() }, null, 2);
    enqueueRemoteOp(REMOTE_CARDS_FILE, () => uploadRemoteJsonFile(REMOTE_CARDS_FILE, text)).catch(() => {});
  }

  core.vfs.onMutate(({ op, path: vfsPath, data }) => {
    const text = typeof data === 'string' ? data : (data ? MiniBuffer.from(data).toString('utf8') : '');
    if (vfsPath === '/user/cineframe/config.json') {
      if (op === 'write') enqueueRemoteOp(REMOTE_CONFIG_FILE, () => uploadRemoteJsonFile(REMOTE_CONFIG_FILE, text)).catch(() => {});
      else if (op === 'delete') enqueueRemoteOp(REMOTE_CONFIG_FILE, () => deleteRemoteJsonFile(REMOTE_CONFIG_FILE)).catch(() => {});
      return;
    }
    if (vfsPath === '/user/cineframe/history-index.json') {
      if (op === 'write') enqueueRemoteOp(REMOTE_HISTORY_FILE, () => uploadRemoteJsonFile(REMOTE_HISTORY_FILE, text)).catch(() => {});
      else if (op === 'delete') enqueueRemoteOp(REMOTE_HISTORY_FILE, () => deleteRemoteJsonFile(REMOTE_HISTORY_FILE)).catch(() => {});
      return;
    }
    if (vfsPath === '/user/cineframe/history-index.deleted.json') {
      if (op === 'write') enqueueRemoteOp(REMOTE_HISTORY_DELETED_FILE, () => uploadRemoteJsonFile(REMOTE_HISTORY_DELETED_FILE, text)).catch(() => {});
      else if (op === 'delete') enqueueRemoteOp(REMOTE_HISTORY_DELETED_FILE, () => deleteRemoteJsonFile(REMOTE_HISTORY_DELETED_FILE)).catch(() => {});
      return;
    }
    if (vfsPath.startsWith('/user/cineframe/worldbooks/') && vfsPath.endsWith('.json')) {
      const fileName = vfsPath.slice('/user/cineframe/worldbooks/'.length);
      if (!fileName || fileName.startsWith('.')) return;
      const bookId = fileName.slice(0, -'.json'.length);
      if (op === 'write') {
        const remoteName = wbIndexMap.get(bookId) || toSafeWorldbookFileName(bookId);
        wbIndexMap.set(bookId, remoteName);
        const idxText = buildWbIndexText();
        enqueueRemoteOp(remoteName, async () => {
          await uploadRemoteJsonFile(remoteName, text);
          await enqueueRemoteOp(REMOTE_WB_INDEX_FILE, () => uploadRemoteJsonFile(REMOTE_WB_INDEX_FILE, idxText));
        }).catch(() => {});
      } else if (op === 'delete') {
        const remoteName = wbIndexMap.get(bookId) || toSafeWorldbookFileName(bookId);
        wbIndexMap.delete(bookId);
        const idxText = buildWbIndexText();
        enqueueRemoteOp(remoteName, async () => {
          await deleteRemoteJsonFile(remoteName);
          await enqueueRemoteOp(REMOTE_WB_INDEX_FILE, () => uploadRemoteJsonFile(REMOTE_WB_INDEX_FILE, idxText));
        }).catch(() => {});
      }
      return;
    }
    if (vfsPath.startsWith('/user/cineframe/cards/') && vfsPath.endsWith('.json')) {
      persistCardsSnapshot();
    }
  });

  async function flushPersistence(maxWaitMs = 5000) {
    const drain = async () => {
      await worldbookEngine.waitForPendingConfigSave(standaloneUserDirs);
      let guard = 0;
      while (writeQueues.size > 0 && guard < 100) {
        guard += 1;
        await Promise.allSettled(Array.from(writeQueues.values()));
      }
    };
    const timeoutMs = Number(maxWaitMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await drain();
      return;
    }
    let timer = null;
    try {
      await Promise.race([
        drain(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function readServerOrIdbFile(remoteName) {
    const safeName = assertSafeAssetFileName(remoteName);
    try {
      const res = await fetchWithTimeout(`/user/files/${safeName}`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
      }, 8000);
      if (res.ok) {
        const text = await res.text();
        await idb.put(safeName, text);
        return { status: 'server', text };
      }
      if (res.status === 404) {
        const idbText = await idb.get(safeName);
        return { status: 'not_found', idbText };
      }
      // 非 404 异常状态回退 IndexedDB
      const idbText = await idb.get(safeName);
      return { status: 'fallback', text: idbText };
    } catch {
      const idbText = await idb.get(safeName);
      return { status: 'fallback', text: idbText };
    }
  }

  async function loadStaticAssetsIntoVfs() {
    await Promise.all(STATIC_ASSETS.map(async (item) => {
      if (core.vfs.existsSync(item.vfsPath)) return;
      const assetUrl = new URL(item.rel, import.meta.url).href;
      const res = await doFetch(assetUrl, { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`加载内置静态资产失败 (${item.rel}): HTTP ${res.status}`);
      }
      const text = await res.text();
      core.vfs.seedFile(item.vfsPath, text);
    }));
  }

  async function hydrateUserFilesIntoVfs() {
    const [cfgRes, histRes, delHistRes, cardsRes, wbIdxRes] = await Promise.all([
      readServerOrIdbFile(REMOTE_CONFIG_FILE),
      readServerOrIdbFile(REMOTE_HISTORY_FILE),
      readServerOrIdbFile(REMOTE_HISTORY_DELETED_FILE),
      readServerOrIdbFile(REMOTE_CARDS_FILE),
      readServerOrIdbFile(REMOTE_WB_INDEX_FILE),
    ]);

    const pickText = (r) => (r.status === 'server' || r.status === 'fallback' ? r.text : r.idbText);

    const cfgText = pickText(cfgRes);
    if (cfgText) core.vfs.seedFile('/user/cineframe/config.json', cfgText);

    const histText = pickText(histRes);
    if (histText) core.vfs.seedFile('/user/cineframe/history-index.json', histText);

    const delHistText = pickText(delHistRes);
    if (delHistText) core.vfs.seedFile('/user/cineframe/history-index.deleted.json', delHistText);

    const cardsText = pickText(cardsRes);
    if (cardsText) {
      const cardsObj = parseJsonSafe(cardsText);
      const map = cardsObj?.cards && typeof cardsObj.cards === 'object' ? cardsObj.cards : {};
      for (const [slug, card] of Object.entries(map)) {
        core.vfs.seedFile(`/user/cineframe/cards/${slug}.json`, JSON.stringify(card, null, 2));
      }
    }

    const wbIdxText = pickText(wbIdxRes);
    if (wbIdxText) {
      const idxObj = parseJsonSafe(wbIdxText);
      const books = idxObj?.books && typeof idxObj.books === 'object' ? idxObj.books : {};
      await Promise.all(Object.entries(books).map(async ([bookId, asciiName]) => {
        if (!bookId || !asciiName) return;
        const wbRes = await readServerOrIdbFile(asciiName);
        const wbText = pickText(wbRes);
        if (wbText) {
          wbIndexMap.set(bookId, asciiName);
          core.vfs.seedFile(`/user/cineframe/worldbooks/${bookId}.json`, wbText);
        }
      }));
    }
  }

  const standaloneUserDirs = {
    ownerKey: '/user',
    userRoot: '/user',
    userImages: '/user/user_images',
    cineframeDir: '/user/cineframe',
    imagesBaseDir: '/user/user_images/cineframe',
    async saveImageFile({ safeSlug, imageId, ext, mime, buffer }) {
      const base64 = MiniBuffer.from(buffer).toString('base64');
      const format = String(ext || '.png').replace(/^\./, '').toLowerCase().replace('jpeg', 'jpg') || 'png';
      const chName = sanitizeSingleLayerChName(safeSlug);
      try {
        const res = await fetchWithTimeout('/api/images/upload', {
          method: 'POST',
          headers: getStRequestHeaders(),
          credentials: 'same-origin',
          body: JSON.stringify({
            image: base64,
            format,
            ch_name: chName,
            filename: imageId,
          }),
        }, 15000);
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data?.path) {
            const stImagePath = String(data.path).replace(/^\/+/, '');
            return {
              primaryUrl: `/${stImagePath}`,
              fallbackUrl: '',
              stImagePath,
            };
          }
        }
      } catch {
        // 极端环境下图片上传失败，回退 DataURL 防丢图
      }
      return {
        primaryUrl: `data:${mime || 'image/png'};base64,${base64}`,
        fallbackUrl: '',
        stImagePath: '',
      };
    },
    async deleteImageFile({ cardSlug, imageId, item }) {
      let stPath = String(item?.stImagePath || '').replace(/^\/+/, '');
      if (!stPath && typeof item?.imageUrl === 'string' && item.imageUrl.startsWith('/user/images/')) {
        stPath = item.imageUrl.slice(1);
      }
      if (!stPath && cardSlug && (item?.fileName || imageId)) {
        const chName = sanitizeSingleLayerChName(cardSlug);
        const rawFile = item?.fileName ? String(item.fileName).split('/').pop() : '';
        const baseFile = rawFile || (/\.(?:png|jpe?g|webp|gif)$/i.test(String(imageId)) ? String(imageId) : `${imageId}.png`);
        stPath = `user/images/${chName}/${baseFile}`;
      }
      if (!stPath) return;
      try {
        await fetchWithTimeout('/api/images/delete', {
          method: 'POST',
          headers: getStRequestHeaders(),
          credentials: 'same-origin',
          body: JSON.stringify({ path: stPath }),
        }, 5000);
      } catch {
        // ignore delete failure
      }
    },
  };

  async function ensureInit() {
    if (initialized) return;
    if (!initPromise) {
      initPromise = (async () => {
        await loadStaticAssetsIntoVfs();
        await hydrateUserFilesIntoVfs();
        initialized = true;
      })();
    }
    await initPromise;
  }

  function formatChainForClient(c) {
    return {
      id: String(c.id || '').trim(),
      name: String(c.name || c.label || c.id || '').trim(),
      positive_prefix: String(c.positive_prefix ?? ''),
      positive_suffix: String(c.positive_suffix ?? ''),
      negative: String(c.negative ?? ''),
      style_summary: String(c.style_summary || c.notes || '').trim(),
      aliases: Array.isArray(c.aliases) ? c.aliases.map((a) => String(a).trim()).filter(Boolean) : [],
    };
  }

  function parseBodyObj(rawBody, maxBytes = 2 * 1024 * 1024) {
    if (rawBody === undefined || rawBody === null || rawBody === '') return {};
    if (typeof rawBody === 'string') {
      const byteLen = MiniBuffer.from(rawBody, 'utf8').length;
      if (byteLen > maxBytes) {
        throw makeHttpErr(413, `请求体超过大小限制 (${Math.round(maxBytes / 1024 / 1024)}MB)`, 'ERR_PAYLOAD_TOO_LARGE');
      }
      try {
        return JSON.parse(rawBody);
      } catch {
        throw makeHttpErr(400, '请求体 JSON 格式无效', 'ERR_INVALID_JSON');
      }
    }
    if (typeof rawBody === 'object') {
      let serialized = '';
      try {
        serialized = JSON.stringify(rawBody);
      } catch {
        throw makeHttpErr(400, '请求体 JSON 格式无效', 'ERR_INVALID_JSON');
      }
      const byteLen = MiniBuffer.from(serialized, 'utf8').length;
      if (byteLen > maxBytes) {
        throw makeHttpErr(413, `请求体超过大小限制 (${Math.round(maxBytes / 1024 / 1024)}MB)`, 'ERR_PAYLOAD_TOO_LARGE');
      }
      return rawBody;
    }
    return rawBody;
  }

  function makeHttpErr(status, message, code, extra = {}) {
    return Object.assign(new Error(message), { statusCode: status, status, code, ...extra });
  }

  function raceWithSignal(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ABORT_ERR', statusCode: 499 }));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ABORT_ERR', statusCode: 499 }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  async function dispatchApiRequest(subPath, opts = {}) {
    if (opts.signal?.aborted) {
      throw Object.assign(new Error('请求已取消'), { name: 'AbortError', code: 'ABORT_ERR', statusCode: 499 });
    }
    await raceWithSignal(ensureInit(), opts.signal);

    const method = String(opts.method || 'GET').toUpperCase();
    const rawStr = String(subPath || '/');
    const qIdx = rawStr.indexOf('?');
    const pathname = (qIdx >= 0 ? rawStr.slice(0, qIdx) : rawStr) || '/';
    const searchParams = new URLSearchParams(qIdx >= 0 ? rawStr.slice(qIdx + 1) : '');

    const userDirs = standaloneUserDirs;

    try {
      const maxBodyBytes = pathname === '/worldbooks/import' ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
      const body = parseBodyObj(opts.body, maxBodyBytes);

      // 1. Bootstrap
      if (method === 'GET' && pathname === '/bootstrap') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        await Promise.race([
          worldbookEngine.waitForPendingConfigSave(standaloneUserDirs),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
        const latestCfg = (mig?.updatedConfig || mig?.migratedCount > 0) ? orchestrator.loadUserConfig(userDirs) : cfg;
        const factoryChains = dialectCompiler.listChains().map(formatChainForClient);
        const chains = Array.isArray(latestCfg.chains)
          ? latestCfg.chains.map(formatChainForClient)
          : factoryChains;
        const packSummaries = packRegistry.loadAvailablePacks(userDirs.cineframeDir).map((p) => ({
          id: p.id,
          name: p.name,
          card_aliases: p.card_aliases,
        }));
        const gallery = orchestrator.queryGallery(userDirs, { limit: 24, offset: 0 });
        let vaultStats;
        try {
          vaultStats = vaultMatcher.getVaultStats();
        } catch (vaultErr) {
          vaultStats = { totalCount: 0, error: vaultErr.message };
        }
        // 首屏初始化不阻塞于可能挂死的远端 ST 文件上传，仅做限时快速收拢
        await flushPersistence(1500);
        return {
          ok: true,
          mode: 'standalone',
          plugin: STANDALONE_PLUGIN_INFO,
          serverVersion: STANDALONE_PLUGIN_INFO.version,
          promptVersion: prompts.PROMPT_TEMPLATE_VERSION,
          config: schemaGuard.maskConfigSecrets(latestCfg),
          builtinWriterPresets: schemaGuard.BUILTIN_WRITER_PRESETS,
          writerKnowledgeModules: writerKnowledgeBook.BUILTIN_WRITER_KNOWLEDGE_MODULES,
          chains,
          factoryChains,
          defaultPrompts: {
            step1: prompts.DEFAULT_STEP1_RECOGNIZE_PROMPT,
            writer: prompts.DEFAULT_WORLDBOOK_WRITER_PROMPT,
            step2: prompts.DEFAULT_STEP2_PLAN_PROMPT,
            step3: prompts.DEFAULT_STEP3_EXPAND_PROMPT,
          },
          defaultJailbreakPrompt: prompts.DEFAULT_JAILBREAK_PROMPT,
          defaultComfyWorkflow: engineComfyui.loadDefaultComfyWorkflow(),
          activePacks: packSummaries,
          packs: packSummaries,
          llmPresets: llmGateway.LLM_PROVIDER_PRESETS,
          vaultStats,
          worldbooks: worldbookEngine.listWorldbooks(userDirs),
          cards: orchestrator.listCards(userDirs),
          recentGallery: gallery,
        };
      }

      // 2. 画师串解析与配置读写
      if (method === 'POST' && (pathname === '/chains/parse' || pathname === '/presets/parse')) {
        const result = schemaGuard.parseExternalArtistChain(body, body?.fallbackName || '');
        if (!result.ok) {
          throw makeHttpErr(400, result.error || '画师串解析失败', 'ERR_CHAIN_PARSE', {
            chains: result.chains || [],
            details: result,
          });
        }
        return result;
      }

      if (method === 'GET' && pathname === '/config') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        return { ok: true, config: schemaGuard.maskConfigSecrets(cfg) };
      }

      if ((method === 'POST' || method === 'PUT') && pathname === '/config') {
        const incoming = body.config || body;
        const saved = await orchestrator.saveUserConfig(userDirs, incoming);
        await flushPersistence();
        return { ok: true, config: schemaGuard.maskConfigSecrets(saved) };
      }

      // 3. LLM 模型与连测
      if (method === 'POST' && pathname === '/llm/models') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const secrets = schemaGuard.collectConfigSecrets(cfg);
        try {
          let rawProf = body.profile || (body.baseUrl !== undefined || body.protocol !== undefined || body.providerId !== undefined ? body : null)
            || (cfg.llm.profiles || []).find((p) => p.id === (body.profileId || cfg.llm.activeProfileId));
          if (rawProf && !rawProf.id && body.profileId) {
            rawProf = Object.assign({}, rawProf, { id: body.profileId });
          }
          const prof = schemaGuard.resolveIncomingProfileCredentials(rawProf, cfg, { allowOmittedSecretInherit: true });
          return await raceWithSignal(llmGateway.fetchModels(prof, cfg.runtime), opts.signal);
        } catch (err) {
          const extra = {};
          if (err?.jobId) extra.jobId = err.jobId;
          if (err?.job) extra.job = err.job;
          if (Array.isArray(err?.images)) extra.images = err.images;
          if (err?.details !== undefined) extra.details = err.details;
          throw makeHttpErr(err.statusCode || 400, schemaGuard.redactSecrets(err.message, secrets), err.code, extra);
        }
      }

      if (method === 'POST' && pathname === '/llm/test') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const secrets = schemaGuard.collectConfigSecrets(cfg);
        try {
          let rawProf = body.profile || (body.baseUrl !== undefined || body.protocol !== undefined || body.providerId !== undefined ? body : null)
            || (cfg.llm.profiles || []).find((p) => p.id === (body.profileId || cfg.llm.activeProfileId));
          if (rawProf && !rawProf.id && body.profileId) {
            rawProf = Object.assign({}, rawProf, { id: body.profileId });
          }
          const prof = schemaGuard.resolveIncomingProfileCredentials(rawProf, cfg, { allowOmittedSecretInherit: true });
          return await raceWithSignal(llmGateway.testLlmConnection(prof, cfg.runtime), opts.signal);
        } catch (err) {
          const extra = {};
          if (err?.jobId) extra.jobId = err.jobId;
          if (err?.job) extra.job = err.job;
          if (Array.isArray(err?.images)) extra.images = err.images;
          if (err?.details !== undefined) extra.details = err.details;
          throw makeHttpErr(err.statusCode || 400, schemaGuard.redactSecrets(err.message, secrets), err.code, extra);
        }
      }

      // 4. NAI 连测
      if (method === 'POST' && pathname === '/nai/test') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const secrets = schemaGuard.collectConfigSecrets(cfg);
        try {
          const incNai = (body.nai && typeof body.nai === 'object') ? body.nai : body;
          const resolvedKeys = schemaGuard.resolveIncomingNaiSecrets(cfg.nai, incNai, { allowOmittedSecretInherit: true });
          const naiCfg = Object.assign({}, cfg.nai, incNai, resolvedKeys);
          const rawProxy = incNai.proxyUrl !== undefined ? incNai.proxyUrl : body.proxyUrl;
          const resolvedProxy = rawProxy !== undefined
            ? schemaGuard.resolveIncomingProxyUrl(cfg.nai?.proxyUrl || cfg.runtime?.proxyUrl || '', rawProxy)
            : (cfg.nai?.proxyUrl || cfg.runtime?.proxyUrl || '');
          naiCfg.proxyUrl = resolvedProxy;
          const runtimeCfg = Object.assign({}, cfg.runtime, { proxyUrl: resolvedProxy });
          return await raceWithSignal(engineNai.testNaiAndQuerySubscription(naiCfg, runtimeCfg), opts.signal);
        } catch (err) {
          const extra = {};
          if (err?.jobId) extra.jobId = err.jobId;
          if (err?.job) extra.job = err.job;
          if (Array.isArray(err?.images)) extra.images = err.images;
          if (err?.details !== undefined) extra.details = err.details;
          throw makeHttpErr(err.statusCode || 400, schemaGuard.redactSecrets(err.message, secrets), err.code, extra);
        }
      }

      // 5. ComfyUI 探活
      if (method === 'POST' && pathname === '/comfy/inspect') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const comfyCfg = cfg.comfyui || cfg.image?.comfyui || {};
        const baseUrl = body.baseUrl || comfyCfg.baseUrl;
        const customWorkflowJson = body.customWorkflowJson !== undefined ? body.customWorkflowJson : (comfyCfg.customWorkflowJson ?? '');
        return await raceWithSignal(engineComfyui.inspectComfyServer(baseUrl, customWorkflowJson, cfg.runtime), opts.signal);
      }

      // 6. 世界书引擎与书写器路由组
      if (method === 'GET' && pathname === '/worldbooks') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        if (mig?.configSavePromise) await mig.configSavePromise;
        await worldbookEngine.waitForPendingConfigSave(userDirs);
        return { ok: true, worldbooks: worldbookEngine.listWorldbooks(userDirs) };
      }

      if (method === 'GET' && pathname === '/worldbooks/resolve') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        if (mig?.configSavePromise) await mig.configSavePromise;
        await worldbookEngine.waitForPendingConfigSave(userDirs);
        const latestCfg = orchestrator.loadUserConfig(userDirs);
        const cardSlug = String(searchParams.get('cardSlug') || '').trim();
        const cardName = String(searchParams.get('cardName') || '').trim();
        const resolved = worldbookEngine.resolveWorldbooksForCard({ cardSlug, cardName, cfg: latestCfg, userDirs });
        return {
          ok: true,
          primaryBook: resolved.primaryBook,
          globalBooks: resolved.globalBooks,
          matchReason: resolved.matchReason,
          cardWorldbookMap: latestCfg.cardWorldbookMap || {},
          primarySummary: resolved.primaryBook ? worldbookEngine.summarizeWorldbook(resolved.primaryBook) : null,
          globalSummaries: resolved.globalBooks.map(worldbookEngine.summarizeWorldbook),
        };
      }

      if (method === 'POST' && pathname === '/worldbooks/bind') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        if (mig?.configSavePromise) await mig.configSavePromise;
        await worldbookEngine.waitForPendingConfigSave(userDirs);
        const latestCfg = orchestrator.loadUserConfig(userDirs);
        const action = String(body.action || 'bind').trim().toLowerCase();
        const rawSlug = String(body.cardSlug || body.cardName || '').trim();
        const cardSlug = rawSlug ? step1Recognizer.slugifyCardName(rawSlug) : '';
        const bookId = sanitizeSafeSegment(body.bookId);

        let updatedBook = null;
        let savedCfg = latestCfg;

        if (action === 'toggle_global') {
          if (!bookId) throw makeHttpErr(400, '缺少 bookId');
          const book = worldbookEngine.getWorldbook(userDirs, bookId);
          if (!book) throw makeHttpErr(404, '绘图世界书不存在');
          const nextBook = schemaGuard.deepClone(book);
          nextBook.isGlobal = body.isGlobal !== undefined ? Boolean(body.isGlobal) : !nextBook.isGlobal;
          updatedBook = await worldbookEngine.saveWorldbook(userDirs, nextBook);
        } else if (action === 'unbind') {
          if (!cardSlug) throw makeHttpErr(400, '缺少 cardSlug');
          const prevMap = latestCfg.cardWorldbookMap || {};
          const prevBookId = prevMap[cardSlug] || prevMap[rawSlug] || bookId;
          if (prevBookId && prevBookId !== '__none__') {
            const prevBook = worldbookEngine.getWorldbook(userDirs, prevBookId);
            if (prevBook && Array.isArray(prevBook.boundCards)) {
              const cleaned = prevBook.boundCards.filter((c) => c !== cardSlug && c !== rawSlug);
              if (cleaned.length !== prevBook.boundCards.length) {
                prevBook.boundCards = cleaned;
                updatedBook = await worldbookEngine.saveWorldbook(userDirs, prevBook);
              }
            }
          }
          savedCfg = await orchestrator.saveUserConfig(userDirs, (currCfg) => {
            const nextMap = Object.assign({}, currCfg.cardWorldbookMap || {});
            nextMap[cardSlug] = '__none__';
            if (rawSlug && rawSlug !== cardSlug) delete nextMap[rawSlug];
            return { cardWorldbookMap: nextMap };
          });
        } else {
          if (!cardSlug) throw makeHttpErr(400, '缺少 cardSlug');
          if (!bookId) throw makeHttpErr(400, '缺少 bookId');
          const book = worldbookEngine.getWorldbook(userDirs, bookId);
          if (!book) throw makeHttpErr(404, '绘图世界书不存在');
          for (const summary of worldbookEngine.listWorldbooks(userDirs)) {
            if (summary.id === book.id) continue;
            const other = worldbookEngine.getWorldbook(userDirs, summary.id);
            if (other && Array.isArray(other.boundCards) && other.boundCards.includes(cardSlug)) {
              other.boundCards = other.boundCards.filter((c) => c !== cardSlug);
              await worldbookEngine.saveWorldbook(userDirs, other);
            }
          }
          const nextBook = schemaGuard.deepClone(book);
          if (!Array.isArray(nextBook.boundCards)) nextBook.boundCards = [];
          if (!nextBook.boundCards.includes(cardSlug)) nextBook.boundCards.push(cardSlug);
          updatedBook = await worldbookEngine.saveWorldbook(userDirs, nextBook);
          savedCfg = await orchestrator.saveUserConfig(userDirs, (currCfg) => ({
            cardWorldbookMap: Object.assign({}, currCfg.cardWorldbookMap || {}, { [cardSlug]: book.id }),
          }));
        }

        await flushPersistence();
        return {
          ok: true,
          action,
          cardSlug,
          bookId: updatedBook?.id || bookId,
          worldbook: updatedBook,
          worldbooks: worldbookEngine.listWorldbooks(userDirs),
          config: schemaGuard.maskConfigSecrets(savedCfg),
        };
      }

      if (method === 'POST' && pathname === '/worldbooks/import') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        if (mig?.configSavePromise) await mig.configSavePromise;
        await worldbookEngine.waitForPendingConfigSave(userDirs);
        const latestCfg = orchestrator.loadUserConfig(userDirs);

        const rawData = body.rawData !== undefined ? body.rawData : (body.data !== undefined ? body.data : body);
        const bindCardSlug = body.bindCardSlug ? step1Recognizer.slugifyCardName(body.bindCardSlug) : '';
        const bindCardName = String(body.bindCardName || '').trim();
        const targetBookId = sanitizeSafeSegment(body.targetBookId);
        const mergeMode = String(body.mergeMode || (targetBookId ? 'append' : 'create')).trim().toLowerCase();

        const parsed = worldbookEngine.parseImportedWorldbook(rawData, {
          name: body.name,
          bindCardSlug,
          bindCardName,
        });

        let bookToSave = parsed.book;
        let saveOpts = {};
        if (mergeMode === 'create') {
          saveOpts = { createOnly: true, autoRenameOnConflict: true };
        } else if (targetBookId) {
          const existing = worldbookEngine.getWorldbook(userDirs, targetBookId);
          if (!existing) throw makeHttpErr(404, '目标绘图世界书不存在');
          if (mergeMode === 'overwrite') {
            const preservedBoundCards = Array.isArray(existing.boundCards) ? [...existing.boundCards] : [];
            if (bindCardSlug && !preservedBoundCards.includes(bindCardSlug)) {
              preservedBoundCards.push(bindCardSlug);
            }
            const replaced = schemaGuard.deepClone(parsed.book);
            replaced.id = existing.id;
            replaced.boundCards = preservedBoundCards;
            replaced.createdAt = existing.createdAt;
            bookToSave = replaced;
            saveOpts = { overwrite: true };
          } else {
            const merged = schemaGuard.deepClone(existing);
            if (mergeMode === 'replace') {
              const lockedEntries = (merged.entries || []).filter((e) => e && e.locked);
              const lockedIds = new Set(lockedEntries.map((e) => e.id));
              const lockedKindTitles = new Set(
                lockedEntries.map((e) => `${e.kind}:${String(e.title || '').trim().toLowerCase()}`),
              );
              const incomingUnlocked = (parsed.book.entries || []).filter((e) => (
                e
                && !lockedIds.has(e.id)
                && !lockedKindTitles.has(`${e.kind}:${String(e.title || '').trim().toLowerCase()}`)
              ));
              merged.entries = [...schemaGuard.deepClone(lockedEntries), ...incomingUnlocked];
            } else if (mergeMode === 'append') {
              const existingIdxById = new Map();
              merged.entries.forEach((e, idx) => {
                if (e?.id) existingIdxById.set(e.id, idx);
              });
              for (const ent of parsed.book.entries) {
                const copy = schemaGuard.deepClone(ent);
                const existingIdx = copy.id ? existingIdxById.get(copy.id) : undefined;
                if (existingIdx !== undefined) {
                  const exEnt = merged.entries[existingIdx];
                  if (!exEnt?.locked) {
                    merged.entries[existingIdx] = Object.assign({}, copy, { id: exEnt.id });
                  }
                } else {
                  if (copy.id) existingIdxById.set(copy.id, merged.entries.length);
                  merged.entries.push(copy);
                }
              }
            } else {
              const nextEntries = schemaGuard.deepClone(merged.entries);
              for (const ent of parsed.book.entries) {
                const idx = nextEntries.findIndex((ex) => (
                  ex.id === ent.id
                  || (ex.kind === ent.kind && String(ex.title || '').trim().toLowerCase() === String(ent.title || '').trim().toLowerCase())
                ));
                if (idx === -1) {
                  nextEntries.push(schemaGuard.deepClone(ent));
                } else if (!nextEntries[idx].locked && nextEntries[idx].source !== 'manual') {
                  nextEntries[idx] = Object.assign({}, schemaGuard.deepClone(ent), { id: nextEntries[idx].id });
                }
              }
              merged.entries = nextEntries;
            }
            if (existing.playerEntry?.locked === true) {
              merged.playerEntry = schemaGuard.deepClone(existing.playerEntry);
            }
            if (bindCardSlug && !merged.boundCards.includes(bindCardSlug)) {
              merged.boundCards.push(bindCardSlug);
            }
            bookToSave = merged;
          }
        } else if (mergeMode === 'append' || mergeMode === 'overwrite') {
          throw makeHttpErr(400, mergeMode === 'overwrite' ? '覆盖模式需要指定 targetBookId' : '追加模式需要指定 targetBookId');
        } else {
          saveOpts = { createOnly: true, autoRenameOnConflict: true };
        }

        const savedBook = await worldbookEngine.saveWorldbook(userDirs, bookToSave, saveOpts);
        let savedCfg = latestCfg;
        if (bindCardSlug) {
          savedCfg = await orchestrator.saveUserConfig(userDirs, (currCfg) => ({
            cardWorldbookMap: Object.assign({}, currCfg.cardWorldbookMap || {}, { [bindCardSlug]: savedBook.id }),
          }));
        }
        await flushPersistence();
        return {
          ok: true,
          sourceType: parsed.sourceType,
          importedCount: parsed.book.entries.length,
          worldbook: savedBook,
          worldbooks: worldbookEngine.listWorldbooks(userDirs),
          config: schemaGuard.maskConfigSecrets(savedCfg),
        };
      }

      if (method === 'POST' && pathname === '/worldbooks/writer/build-prompt') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        if (mig?.configSavePromise) await mig.configSavePromise;
        await worldbookEngine.waitForPendingConfigSave(userDirs);
        const latestCfg = orchestrator.loadUserConfig(userDirs);
        const result = worldbookWriter.buildWriterPromptPayload(body, latestCfg, userDirs);
        return { ok: true, ...result };
      }

      if (method === 'POST' && pathname === '/worldbooks/writer/parse-output') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        if (mig?.configSavePromise) await mig.configSavePromise;
        await worldbookEngine.waitForPendingConfigSave(userDirs);
        const latestCfg = orchestrator.loadUserConfig(userDirs);
        const result = await worldbookWriter.parseWriterOutputAndSave({
          ...body,
          userDirs,
          cfg: latestCfg,
        });
        await flushPersistence();
        return {
          ...result,
          worldbooks: worldbookEngine.listWorldbooks(userDirs),
          config: schemaGuard.maskConfigSecrets(orchestrator.loadUserConfig(userDirs)),
        };
      }

      if (method === 'POST' && pathname === '/worldbooks/writer/run') {
        const cfg = orchestrator.loadUserConfig(userDirs);
        const mig = orchestrator.ensureWorldbookMigration(userDirs, cfg);
        if (mig?.configSavePromise) await mig.configSavePromise;
        await worldbookEngine.waitForPendingConfigSave(userDirs);
        const latestCfg = orchestrator.loadUserConfig(userDirs);
        const secrets = schemaGuard.collectConfigSecrets(latestCfg);
        try {
          const result = await worldbookWriter.runWorldbookWriter({ ...body, signal: opts.signal }, userDirs, latestCfg);
          await flushPersistence();
          return {
            ...result,
            worldbooks: worldbookEngine.listWorldbooks(userDirs),
            config: schemaGuard.maskConfigSecrets(orchestrator.loadUserConfig(userDirs)),
          };
        } catch (err) {
          const extra = {};
          if (err?.jobId) extra.jobId = err.jobId;
          if (err?.job) extra.job = err.job;
          if (Array.isArray(err?.images)) extra.images = err.images;
          if (err?.details !== undefined) extra.details = err.details;
          throw makeHttpErr(err.statusCode || 400, schemaGuard.redactSecrets(err.message, secrets), err.code, extra);
        }
      }

      const wbIdMatch = /^\/worldbooks\/([^/]+)$/.exec(pathname);
      if (wbIdMatch) {
        const bookId = sanitizeSafeSegment(decodeURIComponent(wbIdMatch[1]));
        if (!bookId) throw makeHttpErr(400, '非法 bookId');

        if (method === 'GET') {
          const inspected = worldbookEngine.inspectWorldbookFile(userDirs, bookId);
          if (inspected.corrupt) {
            throw makeHttpErr(422, `绘图世界书文件已损坏（${inspected.error}），已自动备份`, 'ERR_WORLDBOOK_CORRUPT', {
              backupPath: inspected.backupPath || '',
              details: { backupPath: inspected.backupPath || '' },
            });
          }
          if (!inspected.book) throw makeHttpErr(404, '绘图世界书不存在');
          return { ok: true, worldbook: inspected.book };
        }

        if (method === 'PUT') {
          const incoming = Object.assign({}, body.worldbook || body, { id: bookId });
          const expectedUpdatedAt = body.expectedUpdatedAt !== undefined
            ? String(body.expectedUpdatedAt || '').trim()
            : undefined;
          const saved = await worldbookEngine.saveWorldbook(userDirs, incoming, { expectedUpdatedAt });
          await flushPersistence();
          return {
            ok: true,
            worldbook: saved,
            summary: worldbookEngine.summarizeWorldbook(saved),
            worldbooks: worldbookEngine.listWorldbooks(userDirs),
          };
        }

        if (method === 'DELETE') {
          const deleted = await worldbookEngine.deleteWorldbook(userDirs, bookId);
          const cfg = orchestrator.loadUserConfig(userDirs);
          const nextMap = Object.assign({}, cfg.cardWorldbookMap || {});
          let mapChanged = false;
          for (const [k, v] of Object.entries(nextMap)) {
            if (v === bookId) {
              delete nextMap[k];
              mapChanged = true;
            }
          }
          const savedCfg = mapChanged ? await orchestrator.saveUserConfig(userDirs, { cardWorldbookMap: nextMap }) : cfg;
          await flushPersistence();
          return {
            ok: true,
            deleted,
            worldbooks: worldbookEngine.listWorldbooks(userDirs),
            config: schemaGuard.maskConfigSecrets(savedCfg),
          };
        }
      }

      if (method === 'POST' && pathname === '/worldbooks') {
        const incoming = body.worldbook || body;
        const isCreateIntent = !String(incoming?.id || '').trim() || body.createOnly === true;
        const saveOpts = isCreateIntent
          ? {
            createOnly: true,
            autoRenameOnConflict: body.autoRenameOnConflict !== undefined ? Boolean(body.autoRenameOnConflict) : true,
          }
          : {};
        const saved = await worldbookEngine.saveWorldbook(userDirs, incoming, saveOpts);
        const bindSlug = body.bindCardSlug
          ? step1Recognizer.slugifyCardName(body.bindCardSlug)
          : (Array.isArray(saved.boundCards) && saved.boundCards[0] ? step1Recognizer.slugifyCardName(saved.boundCards[0]) : '');
        let savedCfg = orchestrator.loadUserConfig(userDirs);
        if (bindSlug) {
          savedCfg = await orchestrator.saveUserConfig(userDirs, (currCfg) => ({
            cardWorldbookMap: Object.assign({}, currCfg.cardWorldbookMap || {}, { [bindSlug]: saved.id }),
          }));
        }
        await flushPersistence();
        return {
          ok: true,
          worldbook: saved,
          summary: worldbookEngine.summarizeWorldbook(saved),
          worldbooks: worldbookEngine.listWorldbooks(userDirs),
          config: schemaGuard.maskConfigSecrets(savedCfg),
        };
      }

      // 7. 角色档案向后兼容路由
      if (method === 'GET' && pathname === '/cards') {
        return { ok: true, cards: orchestrator.listCards(userDirs) };
      }

      const cardSlugMatch = /^\/cards\/([^/]+)$/.exec(pathname);
      if (cardSlugMatch) {
        const slug = sanitizeSafeSegment(decodeURIComponent(cardSlugMatch[1]));
        if (!slug) throw makeHttpErr(400, '非法 cardSlug');
        if (method === 'GET') {
          const card = orchestrator.getCard(userDirs, slug);
          if (!card) throw makeHttpErr(404, '角色档案不存在');
          return { ok: true, card };
        }
        if (method === 'PUT') {
          const saved = await orchestrator.saveCard(userDirs, slug, body.card || body);
          await flushPersistence();
          return { ok: true, card: saved };
        }
        if (method === 'DELETE') {
          const deleted = await orchestrator.deleteCard(userDirs, slug);
          await flushPersistence();
          return { ok: true, deleted };
        }
      }

      // 8. 任务编排、查询与取消
      if (method === 'POST' && pathname === '/jobs/run') {
        const secrets = schemaGuard.collectConfigSecrets(orchestrator.loadUserConfig(userDirs));
        try {
          const job = orchestrator.startJob(body, userDirs);
          // 无论同步/异步完成，在后台任务完结后刷新一次持久化
          orchestrator.waitForJob(job.id).then(
            () => flushPersistence().catch(() => {}),
            () => flushPersistence().catch(() => {}),
          );
          const effStartStep = Math.max(1, Math.min(4, Number(body.startStep) || 1));
          const shouldWait = (effStartStep === 1 && Number(body.stopAfterStep) === 1) || body.wait === true || body.wait === 'true';
          if (shouldWait) {
            const doneJob = await raceWithSignal(orchestrator.waitForJob(job.id), opts.signal);
            await flushPersistence();
            if (!doneJob) throw makeHttpErr(404, '任务已过期或不存在', 'ERR_JOB_NOT_FOUND');
            const doneSummary = orchestrator.serializeJobSummary(doneJob);
            if (doneJob.status === 'failed') {
              const failImages = Array.isArray(doneJob.images) ? doneJob.images : [];
              throw makeHttpErr(400, doneJob.error || '任务执行失败', doneJob.errorCode || 'JOB_ERROR', {
                jobId: doneJob.id,
                job: doneSummary,
                images: failImages,
                details: { jobId: doneJob.id, job: doneSummary, images: failImages },
              });
            }
            return {
              ok: true,
              jobId: doneJob.id,
              job: doneSummary,
              status: doneJob.status,
              completed: doneJob.status === 'completed',
              skipped: Boolean(doneJob.skipped),
              reason: doneJob.reason || '',
              cardProfile: doneJob.cardProfile || null,
              activeWorldbookSummary: doneJob.activeWorldbookSummary || null,
              storyboard: doneJob.storyboard || null,
              expandedFrames: doneJob.expandedFrames || null,
              images: doneJob.images || [],
            };
          }
          return { ok: true, jobId: job.id, job: orchestrator.serializeJobSummary(job) };
        } catch (err) {
          const extra = {};
          if (err?.jobId) extra.jobId = err.jobId;
          if (err?.job) extra.job = err.job;
          if (Array.isArray(err?.images)) extra.images = err.images;
          if (err?.details !== undefined) extra.details = err.details;
          throw makeHttpErr(err.statusCode || 400, schemaGuard.redactSecrets(err.message, secrets), err.code, extra);
        }
      }

      if (method === 'GET' && pathname === '/jobs') {
        const chatId = String(searchParams.get('chatId') || '').trim();
        const status = String(searchParams.get('status') || '').trim();
        const unackedOnly = searchParams.get('unacked') === '1' || searchParams.get('unacked') === 'true';
        const targetUidsRaw = String(searchParams.get('targetUids') || '').trim();
        const targetUids = targetUidsRaw
          ? targetUidsRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
        const limit = Number(searchParams.get('limit')) || 60;
        const jobs = orchestrator.listJobs({
          ownerKey: userDirs.userRoot,
          chatId,
          status,
          unackedOnly,
          targetUids,
          limit,
        });
        return { ok: true, jobs };
      }

      const jobAckMatch = /^\/jobs\/([^/]+)\/ack$/.exec(pathname);
      if (method === 'POST' && jobAckMatch) {
        const jobId = decodeURIComponent(jobAckMatch[1]);
        const job = orchestrator.ackJob(jobId, userDirs.userRoot);
        if (!job) throw makeHttpErr(404, '任务不存在或已过期');
        return { ok: true, jobId, job };
      }

      const jobCancelMatch = /^\/jobs\/([^/]+)\/cancel$/.exec(pathname);
      if (method === 'POST' && jobCancelMatch) {
        const jobId = decodeURIComponent(jobCancelMatch[1]);
        const ok = orchestrator.cancelJob(jobId, userDirs.userRoot);
        if (!ok) throw makeHttpErr(404, '任务不存在');
        return { ok: true, jobId };
      }

      const jobIdMatch = /^\/jobs\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && jobIdMatch) {
        const jobId = decodeURIComponent(jobIdMatch[1]);
        const job = orchestrator.getJob(jobId, userDirs.userRoot);
        if (!job) throw makeHttpErr(404, '任务不存在或已过期');
        return { ok: true, job: orchestrator.serializeJobSummary(job) };
      }

      // 9. tavern_host 分步协同
      if (method === 'POST' && pathname === '/stages/build-prompt') {
        const stage = body.stage ?? body.step;
        const result = orchestrator.buildStagePrompt({ step: stage, payload: body, userDirs });
        return { ok: true, ...result };
      }

      if (method === 'POST' && pathname === '/stages/parse-output') {
        const stage = body.stage ?? body.step;
        const parsed = await orchestrator.parseStageOutput({
          step: stage,
          rawOutput: body.rawOutput,
          payload: body,
          userDirs,
        });
        await flushPersistence();
        return { ok: true, ...parsed };
      }

      // 10. 画廊检索、删除与清理
      if (method === 'GET' && pathname === '/gallery') {
        const result = orchestrator.queryGallery(userDirs, {
          cardSlug: searchParams.get('cardSlug') || '',
          rating: searchParams.get('rating') || '',
          limit: searchParams.get('limit'),
          offset: searchParams.get('offset'),
        });
        return { ok: true, ...result };
      }

      if (method === 'POST' && pathname === '/gallery/prune') {
        const result = await orchestrator.pruneGallery(userDirs, body);
        await flushPersistence();
        return { ok: true, ...result };
      }

      const decodeDataUrlPayload = (dataUrl) => {
        const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/i.exec(String(dataUrl || ''));
        if (!m) return null;
        const mime = m[1] || 'image/png';
        const b64 = m[2] || '';
        const bin = MiniBuffer.from(b64, 'base64');
        return { contentType: mime, buffer: new Uint8Array(bin) };
      };

      const fetchStandaloneMediaCandidates = async (slug, candidates, rec = null) => {
        if (rec?.imageUrl) {
          if (rec.imageUrl.startsWith('data:')) {
            const decoded = decodeDataUrlPayload(rec.imageUrl);
            if (decoded) {
              return {
                ok: true,
                imageUrl: rec.imageUrl,
                contentType: decoded.contentType,
                buffer: decoded.buffer,
                item: rec,
              };
            }
          } else {
            const imgRes = await doFetch(rec.imageUrl, { credentials: 'same-origin', signal: opts.signal });
            if (imgRes.ok) {
              const ab = await imgRes.arrayBuffer();
              return {
                ok: true,
                imageUrl: rec.imageUrl,
                contentType: imgRes.headers?.get?.('content-type') || 'image/png',
                buffer: new Uint8Array(ab),
                item: rec,
              };
            }
          }
        }
        const chName = sanitizeSingleLayerChName(slug);
        for (const fileCand of candidates) {
          const directUrl = `/user/images/${encodeURIComponent(chName)}/${encodeURIComponent(fileCand)}`;
          try {
            const imgRes = await doFetch(directUrl, { credentials: 'same-origin', signal: opts.signal });
            if (imgRes.ok) {
              const ab = await imgRes.arrayBuffer();
              return {
                ok: true,
                imageUrl: directUrl,
                contentType: imgRes.headers?.get?.('content-type') || 'image/png',
                buffer: new Uint8Array(ab),
                item: rec,
              };
            }
          } catch (fetchErr) {
            if (opts.signal?.aborted || fetchErr?.name === 'AbortError' || fetchErr?.code === 'ABORT_ERR') {
              throw fetchErr;
            }
          }
        }
        return null;
      };

      const galleryFileMatch = /^\/gallery\/file\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && galleryFileMatch) {
        const slug = sanitizeSafeSegment(decodeURIComponent(galleryFileMatch[1]));
        const rawImageId = sanitizeSafeSegment(decodeURIComponent(galleryFileMatch[2]));
        if (!slug || !rawImageId) throw makeHttpErr(400, '非法参数');
        const rec = orchestrator.findHistoryRecord(userDirs, { cardSlug: slug, imageId: rawImageId });
        const hasImgExt = /\.(?:png|jpe?g|webp|gif)$/i.test(rawImageId);
        const candidates = hasImgExt
          ? [rawImageId]
          : [`${rawImageId}.png`, `${rawImageId}.jpg`, `${rawImageId}.jpeg`, `${rawImageId}.webp`, `${rawImageId}.gif`];
        const loaded = await fetchStandaloneMediaCandidates(slug, candidates, rec);
        if (!loaded) throw makeHttpErr(404, '画廊图片不存在');
        return loaded;
      }

      const mediaFileMatch = /^\/media\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && mediaFileMatch) {
        const slug = sanitizeSafeSegment(decodeURIComponent(mediaFileMatch[1]));
        const fileName = sanitizeSafeSegment(decodeURIComponent(mediaFileMatch[2]));
        if (!slug || !fileName) throw makeHttpErr(400, '非法参数');
        const rec = orchestrator.findHistoryRecord(userDirs, { cardSlug: slug, fileName });
        const loaded = await fetchStandaloneMediaCandidates(slug, [fileName], rec);
        if (!loaded) throw makeHttpErr(404, '媒体文件不存在');
        return loaded;
      }

      const galleryDelMatch = /^\/gallery\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && galleryDelMatch) {
        const slug = sanitizeSafeSegment(decodeURIComponent(galleryDelMatch[1]));
        const imageId = sanitizeSafeSegment(decodeURIComponent(galleryDelMatch[2]));
        if (!slug || !imageId) throw makeHttpErr(400, '非法参数');
        const deleted = await orchestrator.deleteGalleryImage(userDirs, slug, imageId);
        await flushPersistence();
        return { ok: true, deleted };
      }

      // 11. 通用全向底座脚本分发
      if (method === 'GET' && pathname === '/universal-script') {
        if (cachedUniversalScript === null) {
          try {
            const bridgeUrl = new URL('./cf-universal-bridge.js', import.meta.url).href;
            const res = await doFetch(bridgeUrl, { cache: 'no-store' });
            cachedUniversalScript = res.ok ? await res.text() : '';
          } catch {
            cachedUniversalScript = '';
          }
        }
        return {
          ok: true,
          exists: Boolean(cachedUniversalScript),
          script: {
            id: 'cineframe_universal_bridge',
            name: '绘幕·全向底座 (CineFrame Bridge)',
            type: 'script',
            enabled: true,
            info: '绘幕 (CineFrame) 全向底座脚本：零延迟提取前序 MVU 状态与本楼净水正文，支持任意角色卡自动认卡与 /cf-draw、/cf-wb、/cf-card、/cf-open 斜杠命令。',
            content: cachedUniversalScript,
            button: { enabled: false, buttons: [] },
            data: {},
            export_with: { data: false, button: false },
          },
        };
      }

      throw makeHttpErr(404, `未知绘幕本地接口路由: ${method} ${pathname}`);
    } catch (err) {
      if (err && typeof err === 'object' && !err.statusCode) {
        err.statusCode = err.status || 400;
      }
      throw err;
    }
  }

  function subscribeLocalEvents(listener) {
    if (typeof listener !== 'function') return () => {};
    eventListeners.add(listener);
    return () => eventListeners.delete(listener);
  }

  return {
    core,
    initLocalBackend: ensureInit,
    dispatchApiRequest,
    subscribeLocalEvents,
    flushPersistence,
    getServerFilesWritable: () => serverFilesWritable,
    clearLlmCorsProxyCache: () => llmCorsProxyOrigins.clear(),
    getLlmCorsProxyOrigins: () => Array.from(llmCorsProxyOrigins),
  };
}

let defaultBackend = null;

function getDefaultBackend() {
  if (!defaultBackend) {
    defaultBackend = createLocalBackend();
  }
  return defaultBackend;
}

export function initLocalBackend() {
  return getDefaultBackend().initLocalBackend();
}

export function dispatchApiRequest(subPath, opts = {}) {
  return getDefaultBackend().dispatchApiRequest(subPath, opts);
}

export function subscribeLocalEvents(listener) {
  return getDefaultBackend().subscribeLocalEvents(listener);
}

export function resetLocalBackendForTests() {
  defaultBackend = null;
}

export function resetLlmCorsProxyCacheForTests() {
  defaultBackend?.clearLlmCorsProxyCache?.();
}
