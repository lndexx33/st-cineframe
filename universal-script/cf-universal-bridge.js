/**
 * 绘幕·全向底座 (CineFrame Universal Bridge)
 *
 * 运行环境：
 * 1) 作为 Tavern Helper (JS-Slash-Runner 4.11.3+) 全局脚本运行（iframe 内自动穿透同源父窗口）
 * 2) 作为 client-extension 原生降级底座直接内联执行
 *
 * 核心原则：
 * - 零延迟采数：绝不等待当楼 MVU 异步落盘（VARIABLE_UPDATE_ENDED），直接取前序已落盘状态 + 本楼净水正文。
 * - 零主干侵入：通过 registerCardAdapter 提供专项卡增量扩展桥。
 */
(function initCineFrameUniversalBridge(globalScope) {
  'use strict';

  const BRIDGE_VERSION = '1.3.0';

  function resolveTopWindow() {
    try {
      if (globalScope.parent && globalScope.parent !== globalScope && globalScope.parent.SillyTavern) {
        return globalScope.parent;
      }
    } catch {
      /* 跨域隔离兜底 */
    }
    try {
      if (globalScope.top && globalScope.top !== globalScope && globalScope.top.SillyTavern) {
        return globalScope.top;
      }
    } catch {
      /* 跨域隔离兜底 */
    }
    return globalScope;
  }

  const topWin = resolveTopWindow();

  function getStContext() {
    try {
      return topWin.SillyTavern?.getContext?.() || globalScope.SillyTavern?.getContext?.() || null;
    } catch {
      return null;
    }
  }

  function getTavernHelper() {
    const candidates = [
      globalScope.TavernHelper,
      topWin.TavernHelper,
      typeof globalScope.getCharWorldbookNames === 'function' ? globalScope : null,
      typeof topWin.getCharWorldbookNames === 'function' ? topWin : null,
    ];
    for (const c of candidates) {
      if (c && (typeof c.getWorldbook === 'function' || typeof c.generateRaw === 'function')) {
        return c;
      }
    }
    return null;
  }

  function fnv1aHash(str) {
    const s = String(str || '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
  const PURE_SYMBOLS_RE = /^[^\p{L}\p{N}]+$/u;

  function toSafeSlug(rawName) {
    const rawStr = String(rawName || '').trim();
    if (!rawStr) return 'default_card';
    const stripped = rawStr.replace(/\.(?:png|json|webp)$/i, '').trim();
    let safe = stripped
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!safe || PURE_SYMBOLS_RE.test(safe)) {
      return `card_${fnv1aHash(rawStr)}`;
    }
    if (WIN_RESERVED_DEVICE_RE.test(safe)) {
      safe = `card_${safe}`;
    }
    if (safe.length > 64) {
      const prefix = safe.slice(0, 55).replace(/[\uD800-\uDBFF]$/, '').replace(/_+$/g, '') || 'card';
      safe = `${prefix}_${fnv1aHash(rawStr)}`;
    }
    return safe;
  }

  /**
   * 平衡剥离匹配特定标签/类名的内嵌 HTML UI 块（如状态栏、小手机、仪表盘）
   */
  function stripEmbeddedUiBlocks(text) {
    let out = String(text || '');
    // 先剥离带特征属性的 <div ...>...</div>（嵌套平衡计数）或 <details ...>...</details>
    const uiMarkerRe = /<(div|section|aside|details|article|table|nav|header|footer)\b[^>]*(?:(?:class|id|data-[a-z0-9_-]*)\s*=\s*["'][^"']*(?:status|hud|phone|mobile-ui|st-ui|dashboard|stat-bar|mvu|panel|tracker|menubar|inventory|map-widget|quest-box|zb-forum|zb-dm-board|zb-dm-band|cf-slot-portal|cf-slot)[^"']*["']|\bdata-(?:zb-forum|zb-dm-board|zb-dm-band|cf-slot-portal|cf-slot)\b)[^>]*>/i;

    let guard = 0;
    while (guard < 24) {
      guard += 1;
      const m = uiMarkerRe.exec(out);
      if (!m) break;
      const tagName = m[1].toLowerCase();
      const startIdx = m.index;
      const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
      const closeRe = new RegExp(`<\\/${tagName}>`, 'gi');
      openRe.lastIndex = startIdx;
      closeRe.lastIndex = startIdx;

      let depth = 0;
      let cursor = startIdx;
      let endIdx = -1;
      while (cursor < out.length) {
        openRe.lastIndex = cursor;
        closeRe.lastIndex = cursor;
        const nextOpen = openRe.exec(out);
        const nextClose = closeRe.exec(out);
        if (!nextClose) break;
        if (nextOpen && nextOpen.index < nextClose.index) {
          depth += 1;
          cursor = nextOpen.index + nextOpen[0].length;
        } else {
          depth -= 1;
          cursor = nextClose.index + nextClose[0].length;
          if (depth <= 0) {
            endIdx = cursor;
            break;
          }
        }
      }
      if (endIdx > startIdx) {
        out = out.slice(0, startIdx) + '\n' + out.slice(endIdx);
      } else {
        break;
      }
    }
    return out;
  }

  const NOISE_XML_TAGS = new Set([
    'think',
    'thinking',
    'acg_think',
    'tag_think',
    'thought',
    'reasoning',
    'analysis',
    'mvu_update',
    'mvu_plot',
    'updatevariable',
    'status_current_variables',
    'status_block',
    'variable_update',
    'director_note',
    'hidden_note',
  ]);
  const RAW_CONTAINER_TAGS = new Set(['style', 'script', 'noscript', 'iframe', 'svg']);
  const NOISE_BRACKET_TAGS = ['mvu_update', 'mvu_plot', 'think', 'thinking', 'updatevariable'];
  const NOISE_CN_BRACKET_TAGS = ['mvu_update', 'mvu_plot', '状态更新', '变量更新'];

  function stripDelimitedRanges(input, openToken, closeToken, caseInsensitive = false) {
    const hay = caseInsensitive ? input.toLowerCase() : input;
    const openNeedle = caseInsensitive ? openToken.toLowerCase() : openToken;
    const closeNeedle = caseInsensitive ? closeToken.toLowerCase() : closeToken;
    let cursor = 0;
    let out = '';
    while (cursor < input.length) {
      const start = hay.indexOf(openNeedle, cursor);
      if (start === -1) {
        out += input.slice(cursor);
        break;
      }
      out += input.slice(cursor, start);
      const end = hay.indexOf(closeNeedle, start + openNeedle.length);
      if (end === -1) {
        // 未闭合注释等只剥开标记本身，不误删后续正文
        cursor = start + openNeedle.length;
      } else {
        cursor = end + closeNeedle.length;
      }
    }
    return out;
  }

  function stripBracketNoiseBlocks(input, tags, openBracket, closeBracket) {
    let text = input;
    for (const tag of tags) {
      const openSeq = `${openBracket}${tag}${closeBracket}`.toLowerCase();
      const closeSeq = `${openBracket}/${tag}${closeBracket}`.toLowerCase();
      let cursor = 0;
      let out = '';
      const lower = text.toLowerCase();
      while (cursor < text.length) {
        const start = lower.indexOf(openSeq, cursor);
        if (start === -1) {
          out += text.slice(cursor);
          break;
        }
        out += text.slice(cursor, start);
        const end = lower.indexOf(closeSeq, start + openSeq.length);
        if (end === -1) {
          cursor = start + openSeq.length;
        } else {
          cursor = end + closeSeq.length;
        }
      }
      text = out;
    }
    return text;
  }

  function isTrailingReasoningFragment(afterText, hasPrecedingContent) {
    const trimmed = afterText.trim();
    if (!trimmed) return true;
    // 若包含双引号/中文对话引号，或存在多段空行分隔的正文段落，视为正常正文误漏闭合标签
    if (/[“"「].+[”"」]/.test(trimmed)) return false;
    const paragraphs = trimmed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    if (paragraphs.length >= 2) return false;
    if (trimmed.length > 500) return false;
    return hasPrecedingContent || trimmed.length <= 240;
  }

  function stripXmlNoiseTags(input) {
    const tagTokenRe = /<(\/?)([a-z][a-z0-9_]*)\b[^>]*>/gi;
    const tokens = [];
    let m;
    while ((m = tagTokenRe.exec(input)) !== null) {
      const name = m[2].toLowerCase();
      if (NOISE_XML_TAGS.has(name) || RAW_CONTAINER_TAGS.has(name)) {
        tokens.push({
          isClose: m[1] === '/',
          name,
          start: m.index,
          end: m.index + m[0].length,
        });
      }
    }
    if (!tokens.length) return input;

    let out = '';
    let cursor = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.start < cursor) continue;
      if (tok.isClose) {
        // 孤立闭合标签：仅剥离标签本身
        out += input.slice(cursor, tok.start);
        cursor = tok.end;
        continue;
      }

      // 向后寻找同名配对闭合标签（支持嵌套同名块）
      let depth = 1;
      let closeIdx = -1;
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (tokens[j].name !== tok.name) continue;
        if (!tokens[j].isClose) depth += 1;
        else {
          depth -= 1;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
        }
      }

      out += input.slice(cursor, tok.start);
      if (closeIdx !== -1) {
        cursor = tokens[closeIdx].end;
        i = closeIdx;
      } else if (NOISE_XML_TAGS.has(tok.name)) {
        const hasPrecedingContent = out.trim().length > 0;
        const afterText = input.slice(tok.end);
        if (isTrailingReasoningFragment(afterText, hasPrecedingContent)) {
          cursor = input.length;
          break;
        }
        // 非末尾残片（如开标签后紧跟正常对话段落）：仅剥开标签本身，完整保留正文
        cursor = tok.end;
      } else {
        cursor = tok.end;
      }
    }
    if (cursor < input.length) {
      out += input.slice(cursor);
    }
    return out;
  }

  /**
   * 净水正文清洗：剥离注释、思维链、MVU 标签、样式脚本及内嵌 UI 块
   */
  function stripNoiseText(rawText) {
    let text = String(rawText || '');
    if (!text) return '';

    text = text.replace(/\r\n?/g, '\n');
    // 1) 线性剥离 HTML 注释
    text = stripDelimitedRanges(text, '<!--', '-->', false);
    // 2) 线性剥离样式脚本与思维链/内部变量块（绝不因未闭合开标签删光全文正文）
    text = stripXmlNoiseTags(text);
    // 3) 线性剥离方括号 / 中文括号变体
    text = stripBracketNoiseBlocks(text, NOISE_BRACKET_TAGS, '[', ']');
    text = stripBracketNoiseBlocks(text, NOISE_CN_BRACKET_TAGS, '【', '】');

    // 3.5) 剥离伴随媒介围栏代码块（论坛/弹幕公屏/弹幕/档案）与单行随场飘屏
    text = text.replace(/```(?:论坛|弹幕公屏|弹幕|档案)(?![\p{L}\p{N}_])[\s\S]*?```/gu, '\n');
    text = text.replace(/^[ \t]*【飘屏[^】]*】[^\r\n]*$/gm, '');

    // 4) 剥离内嵌状态栏/小手机 HTML 块
    text = stripEmbeddedUiBlocks(text);

    // 5) 移除常见纯展示性残余 HTML 标签（保留内部文字，块级标签转换行）
    text = text.replace(/<\/?(?:p|div|br|li|blockquote|h[1-6]|tr)\b[^>]*>/gi, '\n');
    text = text.replace(/<\/?[a-z][a-z0-9-]*\b[^>]*>/gi, '');

    // 6) 折叠多余空行与行首尾空白
    text = text
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
      .join('\n')
      .trim();

    return text;
  }

  /**
   * 视觉白名单键名判定（仅保留时间/地点/天气/光线/衣着/外貌/姿态/在场等视觉信息）
   */
  const VISUAL_KEY_RE = /(地点|位置|场景|场所|地点名称|环境|区域|房间|时间|时刻|时段|日期|季节|天气|气候|气象|光线|光照|光影|氛围|气温|衣着|服装|穿搭|着装|服饰|衣服|外套|内搭|内衣|裙|裤|鞋|袜|配饰|饰品|首饰|道具|外貌|容貌|发色|发型|瞳色|神态|表情|情绪|动作|姿态|姿势|体态|交互|在场|人物|角色|同行|同伴|站位|距离|location|place|scene|area|room|setting|time|date|season|weather|light|lighting|atmosphere|outfit|cloth|clothing|dress|wear|attire|apparel|accessory|accessories|appearance|hair|eyes|expression|mood|pose|posture|action|present|characters|companion|party|cast)/i;
  const NOISE_KEY_RE = /(好感|好感度|亲密|信任|金钱|余额|金币|积分|经验|等级|属性点|技能|冷却|回合|计数|索引|版本号|affinity|favor|trust|gold|money|coin|hp|mp|exp|level|cooldown|turn|index|version|initialized_lorebooks|display_data|delta_data)/i;
  const MVU_META_KEYS = new Set(['_', 'initialized_lorebooks', 'display_data', 'delta_data']);

  function isSkippedMetaKey(key) {
    if (!key) return true;
    if (key.startsWith('$') || key.startsWith('_')) return true;
    return MVU_META_KEYS.has(key);
  }

  function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
  }

  function purifyVisualState(raw, depth = 0, seen = new WeakSet()) {
    if (raw == null || depth > 5) return undefined;
    if (typeof raw === 'string') {
      const s = raw.trim();
      return s ? (s.length > 260 ? `${s.slice(0, 260)}...` : s) : undefined;
    }
    if (typeof raw === 'number' || typeof raw === 'boolean') return raw;
    if (typeof raw !== 'object') return undefined;
    if (seen.has(raw)) return undefined;
    seen.add(raw);

    if (Array.isArray(raw)) {
      const items = [];
      for (const item of raw.slice(0, 24)) {
        const cleaned = purifyVisualState(item, depth + 1, seen);
        if (cleaned !== undefined) items.push(cleaned);
      }
      return items.length ? items : undefined;
    }

    // 优先穿透 stat_data 根节点
    if (depth === 0 && isPlainObject(raw.stat_data)) {
      const inner = purifyVisualState(raw.stat_data, 1, seen);
      if (inner && Object.keys(inner).length) return inner;
    }

    const out = {};
    for (const [key, val] of Object.entries(raw)) {
      if (isSkippedMetaKey(key)) continue;
      if (depth === 0 && key === 'stat_data') continue;
      if (NOISE_KEY_RE.test(key) && !VISUAL_KEY_RE.test(key)) continue;

      const isVisualKey = VISUAL_KEY_RE.test(key);
      if (isVisualKey) {
        if (isPlainObject(val)) {
          // 命中视觉大类时，保留其内部非噪声子字段
          const sub = {};
          for (const [sk, sv] of Object.entries(val)) {
            if (isSkippedMetaKey(sk)) continue;
            if (NOISE_KEY_RE.test(sk) && !VISUAL_KEY_RE.test(sk)) continue;
            const c = purifyVisualState(sv, depth + 1, seen);
            if (c !== undefined) sub[sk] = c;
          }
          if (Object.keys(sub).length) out[key] = sub;
        } else {
          const c = purifyVisualState(val, depth + 1, seen);
          if (c !== undefined) out[key] = c;
        }
      } else if (isPlainObject(val) && depth < 3) {
        // 未直接命中视觉关键字，但可能是角色名容器（如 { "苏婉宁": { "衣着": "...", "位置": "..." } }）
        const nested = purifyVisualState(val, depth + 1, seen);
        if (nested && isPlainObject(nested) && Object.keys(nested).length) {
          out[key] = nested;
        }
      }
    }
    return Object.keys(out).length ? out : undefined;
  }

  function extractMesVariables(mes, swipeId) {
    if (!mes || !mes.variables) return null;
    if (Array.isArray(mes.variables)) {
      const idx = Number.isInteger(swipeId) ? swipeId : (Number.isInteger(mes.swipe_id) ? mes.swipe_id : 0);
      return mes.variables[idx] ?? mes.variables[0] ?? null;
    }
    if (isPlainObject(mes.variables)) {
      if (mes.variables.stat_data) return mes.variables;
      const idx = Number.isInteger(swipeId) ? swipeId : (Number.isInteger(mes.swipe_id) ? mes.swipe_id : 0);
      if (isPlainObject(mes.variables[idx])) return mes.variables[idx];
      if (isPlainObject(mes.variables[String(idx)])) return mes.variables[String(idx)];
      return mes.variables;
    }
    return null;
  }

  function hasValidVarPayload(vars) {
    if (!isPlainObject(vars)) return false;
    if (isPlainObject(vars.stat_data)) {
      if (Object.keys(vars.stat_data).some((k) => !isSkippedMetaKey(k))) return true;
    }
    return Object.keys(vars).some((k) => k !== 'stat_data' && !isSkippedMetaKey(k));
  }

  /**
   * 读取当前回合 MVU 状态：优先采信本楼已结算的最新变量，缺失时回退前序楼层或 chat 级变量
   */
  function collectPriorMvuState(ctx, th, chat, mesId, targetSwipeId) {
    const readFloorVars = (floorIdx, swipeIdx) => {
      const m = chat[floorIdx];
      if (!m) return null;
      let vars = extractMesVariables(m, swipeIdx);
      if (!hasValidVarPayload(vars) && th && typeof th.getVariables === 'function') {
        try {
          vars = th.getVariables({ type: 'message', message_id: floorIdx });
        } catch {
          vars = null;
        }
      }
      return hasValidVarPayload(vars) ? vars : null;
    };

    // 1) 优先读取本楼已结算的最新 MVU 变量
    if (mesId >= 0 && chat[mesId]) {
      const currentRaw = readFloorVars(mesId, targetSwipeId);
      if (currentRaw) {
        const purifiedCur = purifyVisualState(currentRaw);
        if (purifiedCur && Object.keys(purifiedCur).length > 0) {
          return {
            stateVars: purifiedCur,
            sourceFloor: mesId,
          };
        }
      }
    }

    // 2) 本楼尚无有效视觉变量时，从 mesId - 1 逆序向前找最近一个有效楼层
    for (let i = mesId - 1; i >= 0; i -= 1) {
      const m = chat[i];
      if (!m) continue;
      const priorRaw = readFloorVars(i, m.swipe_id ?? 0);
      if (priorRaw) {
        const purifiedPrior = purifyVisualState(priorRaw);
        if (purifiedPrior && Object.keys(purifiedPrior).length > 0) {
          return {
            stateVars: purifiedPrior,
            sourceFloor: i,
          };
        }
      }
    }

    // 3) 若均无有效楼层变量，兜底读取 chat 级变量
    let chatVars = ctx?.chatMetadata?.variables || null;
    if (!hasValidVarPayload(chatVars) && th && typeof th.getVariables === 'function') {
      try {
        chatVars = th.getVariables({ type: 'chat' });
      } catch {
        chatVars = null;
      }
    }
    if (hasValidVarPayload(chatVars)) {
      const purifiedChat = purifyVisualState(chatVars);
      if (purifiedChat && Object.keys(purifiedChat).length > 0) {
        return {
          stateVars: purifiedChat,
          sourceFloor: -1,
        };
      }
    }

    return {
      stateVars: {},
      sourceFloor: -1,
    };
  }

  function normalizeWorldbookEntries(bookName, rawEntries) {
    const list = [];
    const arr = Array.isArray(rawEntries)
      ? rawEntries
      : isPlainObject(rawEntries?.entries)
        ? Object.values(rawEntries.entries)
        : Array.isArray(rawEntries?.entries)
          ? rawEntries.entries
          : [];

    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      // 兼容 TH WorldbookEntry 与 ST 原生 WorldInfoEntry
      const enabled = item.enabled !== undefined ? Boolean(item.enabled) : !item.disable;
      if (!enabled) continue;
      const content = String(item.content || '').trim();
      if (!content) continue;
      const title = String(item.name || item.comment || '').trim();
      const keys = Array.isArray(item.strategy?.keys)
        ? item.strategy.keys.map(String)
        : Array.isArray(item.keys)
          ? item.keys.map(String)
          : Array.isArray(item.key)
            ? item.key.map(String)
            : [];
      const constant = item.strategy?.type === 'constant' || Boolean(item.constant);
      list.push({
        book: bookName,
        uid: item.uid ?? item.id ?? list.length,
        name: title,
        keys: keys.slice(0, 12),
        constant,
        content: content.length > 2400 ? `${content.slice(0, 2400)}...` : content,
      });
    }
    return list;
  }

  async function fetchWorldbookFallback(ctx, bookName) {
    if (!bookName) return [];
    try {
      if (typeof ctx?.loadWorldInfo === 'function') {
        const data = await ctx.loadWorldInfo(bookName);
        if (data) return normalizeWorldbookEntries(bookName, data);
      }
    } catch {
      /* 继续尝试 API fallback */
    }
    try {
      const reqHeaders = ctx?.getRequestHeaders?.();
      if (!reqHeaders || typeof reqHeaders !== 'object' || Object.keys(reqHeaders).length === 0) {
        console.warn(`[CineFrame Bridge] fetchWorldbookFallback("${bookName}"): 缺少 getRequestHeaders，可能缺失 CSRF Token`);
      }
      const headers = reqHeaders && Object.keys(reqHeaders).length > 0
        ? reqHeaders
        : { 'Content-Type': 'application/json' };
      const res = await fetch('/api/worldinfo/get', {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ name: bookName }),
      });
      if (res.ok) {
        const json = await res.json();
        return normalizeWorldbookEntries(bookName, json);
      }
      console.warn(`[CineFrame Bridge] fetchWorldbookFallback("${bookName}") failed: HTTP ${res.status}`);
    } catch (err) {
      console.warn(`[CineFrame Bridge] fetchWorldbookFallback("${bookName}") error:`, err);
    }
    return [];
  }

  const CARD_BUNDLE_CACHE_TTL_MS = 3000;
  let cardBundleCache = { key: '', ts: 0, promise: null, value: null };

  async function collectCardBundleUncached(ctx, th) {
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const chid = Number(ctx?.characterId);
    const char = !Number.isNaN(chid) && chid >= 0 ? characters[chid] : null;
    const v2 = char?.data || {};

    const cardName = String(v2.name || char?.name || ctx?.name2 || '通用角色').trim();
    const cardAvatar = String(char?.avatar || '').trim();
    const cardSlug = toSafeSlug(cardAvatar || cardName);

    const description = String(v2.description ?? char?.description ?? '').trim();
    const personality = String(v2.personality ?? char?.personality ?? '').trim();
    const scenario = String(v2.scenario ?? char?.scenario ?? '').trim();
    const first_mes = String(v2.first_mes ?? char?.first_mes ?? '').trim();

    // 玩家 Persona 采集
    const userName = String(ctx?.name1 || '玩家').trim();
    let userPersona = '';
    try {
      if (th && typeof th.getPersona === 'function') {
        const p = th.getPersona('current');
        if (p?.description) userPersona = String(p.description).trim();
      }
    } catch {
      /* 回退 ST power_user */
    }
    if (!userPersona) {
      const pu = ctx?.powerUserSettings || ctx?.power_user || {};
      if (typeof pu.persona_description === 'string' && pu.persona_description.trim()) {
        userPersona = pu.persona_description.trim();
      } else if (pu.default_persona && pu.personas?.[pu.default_persona]) {
        const rawP = pu.personas[pu.default_persona];
        userPersona = typeof rawP === 'string' ? rawP.trim() : String(rawP?.description || '').trim();
      }
    }

    // 世界书采集
    const bookNames = new Set();
    try {
      if (th && typeof th.getCharWorldbookNames === 'function') {
        const bound = th.getCharWorldbookNames('current');
        if (bound?.primary) bookNames.add(bound.primary);
        if (Array.isArray(bound?.additional)) {
          bound.additional.forEach((b) => b && bookNames.add(b));
        }
      }
      if (th && typeof th.getChatWorldbookName === 'function') {
        const chatBook = th.getChatWorldbookName('current');
        if (chatBook) bookNames.add(chatBook);
      }
    } catch {
      /* 降级到 char.data.extensions.world */
    }

    const extWorld = v2?.extensions?.world;
    if (typeof extWorld === 'string' && extWorld.trim()) bookNames.add(extWorld.trim());
    const extraBooks = v2?.extensions?.extra_books;
    if (Array.isArray(extraBooks)) {
      extraBooks.forEach((b) => typeof b === 'string' && b.trim() && bookNames.add(b.trim()));
    }
    const chatMetaBook = ctx?.chatMetadata?.world_info;
    if (typeof chatMetaBook === 'string' && chatMetaBook.trim()) bookNames.add(chatMetaBook.trim());

    const worldbookEntries = [];
    for (const bookName of bookNames) {
      let loaded = false;
      if (th && typeof th.getWorldbook === 'function') {
        try {
          const entries = await th.getWorldbook(bookName);
          worldbookEntries.push(...normalizeWorldbookEntries(bookName, entries));
          loaded = true;
        } catch {
          loaded = false;
        }
      }
      if (!loaded) {
        const fbEntries = await fetchWorldbookFallback(ctx, bookName);
        worldbookEntries.push(...fbEntries);
      }
    }

    // 补充角色卡内嵌 character_book（若未通过同名外部书重复加载）
    if (v2?.character_book?.entries) {
      const embName = String(v2.character_book.name || `${cardName}_embedded`);
      if (!bookNames.has(embName)) {
        worldbookEntries.push(...normalizeWorldbookEntries(embName, v2.character_book));
      }
    }

    const wbSig = worldbookEntries.map((e) => `${e.name}:${e.content.length}`).join('|');
    const cardHash = fnv1aHash(
      `${cardName}#${description.length}#${personality.length}#${scenario.length}#${worldbookEntries.length}#${wbSig}`
    );

    return {
      cardName,
      cardAvatar,
      cardSlug,
      cardHash,
      description,
      personality,
      scenario,
      first_mes,
      userName,
      userPersona,
      worldbookNames: Array.from(bookNames),
      worldbookEntries,
      isGroupChat: Boolean(ctx?.groupId),
    };
  }

  async function collectCardBundle(ctx, th) {
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const chid = Number(ctx?.characterId);
    const char = !Number.isNaN(chid) && chid >= 0 ? characters[chid] : null;
    const cacheKey = [
      String(ctx?.characterId ?? ''),
      String(char?.avatar || ''),
      String(ctx?.groupId || ''),
      String(ctx?.getCurrentChatId?.() || ctx?.chatId || ''),
      String(ctx?.chatMetadata?.world_info || ''),
    ].join('::');

    const now = Date.now();
    if (cardBundleCache.key === cacheKey && now - cardBundleCache.ts < CARD_BUNDLE_CACHE_TTL_MS) {
      if (cardBundleCache.value) {
        return {
          ...cardBundleCache.value,
          worldbookNames: [...cardBundleCache.value.worldbookNames],
          worldbookEntries: [...cardBundleCache.value.worldbookEntries],
        };
      }
      if (cardBundleCache.promise) {
        return cardBundleCache.promise;
      }
    }

    const pending = collectCardBundleUncached(ctx, th)
      .then((bundle) => {
        cardBundleCache = {
          key: cacheKey,
          ts: Date.now(),
          promise: null,
          value: bundle,
        };
        return {
          ...bundle,
          worldbookNames: [...bundle.worldbookNames],
          worldbookEntries: [...bundle.worldbookEntries],
        };
      })
      .catch((err) => {
        if (cardBundleCache.promise === pending) {
          cardBundleCache = { key: '', ts: 0, promise: null, value: null };
        }
        throw err;
      });

    cardBundleCache = {
      key: cacheKey,
      ts: now,
      promise: pending,
      value: null,
    };
    return pending;
  }

  function resolveDefaultMesId(chat, requestedMesId) {
    if (requestedMesId !== null && requestedMesId !== undefined && typeof requestedMesId !== 'boolean') {
      const s = typeof requestedMesId === 'string' ? requestedMesId.trim() : requestedMesId;
      if (s !== '') {
        const parsed = Number(s);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed < chat.length) {
          return parsed;
        }
      }
    }
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      const m = chat[i];
      if (m && !m.is_user && !m.is_system) return i;
    }
    return Math.max(0, chat.length - 1);
  }

  function getMessageRawContent(mes, swipeId) {
    if (!mes) return '';
    if (
      Number.isInteger(swipeId)
      && Array.isArray(mes.swipes)
      && typeof mes.swipes[swipeId] === 'string'
    ) {
      return mes.swipes[swipeId];
    }
    return String(mes.mes || '');
  }

  // 专项卡扩展适配器注册表
  const prevAdapters = Array.isArray(topWin.CineFrame?.__adapters) ? topWin.CineFrame.__adapters : [];
  const adapterMap = new Map();
  for (const ad of prevAdapters) {
    if (ad && ad.id) adapterMap.set(ad.id, ad);
  }

  function registerCardAdapter(adapter) {
    if (!adapter || typeof adapter !== 'object' || !adapter.id) {
      throw new Error('registerCardAdapter 需要包含唯一 id 字段的对象');
    }
    adapterMap.set(String(adapter.id), adapter);
    return adapter.id;
  }

  function unregisterCardAdapter(id) {
    return adapterMap.delete(String(id));
  }

  function getAdapters() {
    return Array.from(adapterMap.values());
  }

  /**
   * 完整采集当前回合上下文（零延迟前序 MVU + 本楼净水正文 + 历史楼层 + 角色卡包）
   */
  async function collectTurnContext({
    mesId,
    contextFloors = 4,
    userDemand = '',
    swipeId,
    slotGroupId = '',
    targetTextOverride = '',
    isOverrideSlot = false,
  } = {}) {
    const ctx = getStContext();
    const th = getTavernHelper();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const targetMesId = chat.length ? resolveDefaultMesId(chat, mesId) : -1;
    const targetMes = targetMesId >= 0 ? chat[targetMesId] : null;
    const effectiveSwipeId = Number.isInteger(swipeId)
      ? swipeId
      : (Number.isInteger(targetMes?.swipe_id) ? targetMes.swipe_id : 0);

    const rawTarget = getMessageRawContent(targetMes, effectiveSwipeId);
    const targetText = stripNoiseText(rawTarget);

    const floorLimit = Math.min(12, Math.max(0, Number(contextFloors) || 0));
    const historyParts = [];
    if (targetMesId > 0 && floorLimit > 0) {
      const startFloor = Math.max(0, targetMesId - floorLimit);
      for (let i = startFloor; i < targetMesId; i += 1) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const clean = stripNoiseText(getMessageRawContent(m, m.swipe_id ?? 0));
        if (!clean) continue;
        const speaker = m.is_user ? (ctx?.name1 || '玩家') : (m.name || ctx?.name2 || '角色');
        const trimmed = clean.length > 700 ? `${clean.slice(0, 700)}...` : clean;
        historyParts.push(`[#${i} ${speaker}]: ${trimmed}`);
      }
    }
    const historyText = historyParts.join('\n\n');

    const { stateVars, sourceFloor } = targetMesId >= 0
      ? collectPriorMvuState(ctx, th, chat, targetMesId, effectiveSwipeId)
      : { stateVars: {}, sourceFloor: -1 };

    const cardBundle = await collectCardBundle(ctx, th);

    const normalizedSlotGroupId = String(slotGroupId || '').trim();
    const normalizedTargetTextOverride = String(targetTextOverride || '');
    const effectiveIsOverrideSlot = Boolean(isOverrideSlot || normalizedTargetTextOverride.trim());

    let bundle = {
      mesId: targetMesId,
      swipeId: effectiveSwipeId,
      chatId: ctx?.getCurrentChatId?.() || ctx?.chatId || '',
      targetText,
      historyText,
      stateVars,
      stateSourceFloor: sourceFloor,
      userDemand: String(userDemand || '').trim(),
      slotGroupId: normalizedSlotGroupId,
      targetTextOverride: normalizedTargetTextOverride,
      isOverrideSlot: effectiveIsOverrideSlot,
      cardBundle,
    };

    for (const adapter of adapterMap.values()) {
      try {
        const matched = typeof adapter.match === 'function' ? adapter.match(bundle) : true;
        if (matched && typeof adapter.enrichContext === 'function') {
          const patched = await adapter.enrichContext(bundle);
          if (patched && typeof patched === 'object') {
            bundle = patched;
          }
        }
      } catch (err) {
        console.warn(`[CineFrame Bridge] Adapter "${adapter.id}" failed:`, err);
      }
    }

    return bundle;
  }

  // 斜杠命令注册（待扩展前端挂载执行器后自动连通）
  function registerSlashCommandsOnce() {
    const ctx = getStContext();
    if (!ctx) return false;
    if (topWin.__cineframeSlashRegistered) return true;

    const SlashCommandParser = ctx.SlashCommandParser || topWin.SlashCommandParser;
    const SlashCommand = ctx.SlashCommand || topWin.SlashCommand;
    const SlashCommandArgument = ctx.SlashCommandArgument || topWin.SlashCommandArgument;
    const ARGUMENT_TYPE = ctx.ARGUMENT_TYPE || topWin.ARGUMENT_TYPE;

    const invokeDraw = async (unnamedArgs, namedArgs = {}) => {
      const handler = topWin.CineFrame?.__handlers?.draw;
      if (typeof handler !== 'function') {
        topWin.toastr?.info?.('绘幕扩展尚未就绪，请先确认已在扩展面板启用「绘幕 (CineFrame)」');
        return '';
      }
      let raw = String(unnamedArgs || '').trim();
      let wait = namedArgs?.wait === true || String(namedArgs?.wait || '').toLowerCase() === 'true';
      if (/\bwait=true\b/i.test(raw) || /(?:^|\s)--wait(?=\s|$)/i.test(raw)) {
        wait = true;
        raw = raw.replace(/\bwait=true\b/gi, '').replace(/(?:^|\s)--wait(?=\s|$)/gi, ' ').trim();
      }
      let mesId;
      let userDemand = raw;
      const numMatch = raw.match(/^#?(\d+)(?:\s+([\s\S]*))?$/);
      if (numMatch) {
        mesId = Number(numMatch[1]);
        userDemand = String(numMatch[2] || '').trim();
      }
      if (wait) {
        await handler({ mesId, userDemand, wait: true, source: 'slash' });
      } else {
        Promise.resolve(handler({ mesId, userDemand, wait: false, source: 'slash' }))
          .catch((err) => console.warn('[CineFrame Bridge] /cf-draw error:', err));
      }
      return '';
    };

    const invokeCard = async () => {
      const handler = topWin.CineFrame?.__handlers?.openWorldbook || topWin.CineFrame?.__handlers?.openCharacters;
      if (typeof handler !== 'function') {
        topWin.toastr?.info?.('绘幕扩展尚未就绪');
        return '';
      }
      await handler({});
      return '';
    };

    const invokeWb = async () => {
      const handler = topWin.CineFrame?.__handlers?.openWorldbook || topWin.CineFrame?.__handlers?.openCharacters;
      if (typeof handler !== 'function') {
        topWin.toastr?.info?.('绘幕扩展尚未就绪');
        return '';
      }
      await handler({});
      return '';
    };

    const invokeOpen = async () => {
      const handler = topWin.CineFrame?.__handlers?.openWorkbench;
      if (typeof handler !== 'function') {
        topWin.toastr?.info?.('绘幕扩展尚未就绪');
        return '';
      }
      await handler();
      return '';
    };

    try {
      if (SlashCommandParser?.addCommandObject && SlashCommand?.fromProps) {
        const strArg = SlashCommandArgument && ARGUMENT_TYPE
          ? [SlashCommandArgument.fromProps({
            description: '可选楼层号与画面要求，例如：12 黄昏逆光特写',
            typeList: [ARGUMENT_TYPE.STRING],
            isRequired: false,
            acceptsMultiple: true,
          })]
          : [];
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
          name: 'cf-draw',
          callback: (named, unnamed) => invokeDraw(unnamed, named),
          unnamedArgumentList: strArg,
          helpString: '使用「绘幕 (CineFrame)」为最新楼层或指定楼层配图。用法：/cf-draw [楼层号] [附加画面要求] [wait=true]',
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
          name: 'cf-card',
          callback: () => invokeCard(),
          helpString: '打开「绘幕」世界书与当前角色卡绑定管理页签',
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
          name: 'cf-wb',
          callback: () => invokeWb(),
          helpString: '打开「绘幕」世界书与当前角色卡绑定管理页签',
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
          name: 'cf-open',
          callback: () => invokeOpen(),
          helpString: '打开「绘幕 (CineFrame)」五页签主工作台',
        }));
        topWin.__cineframeSlashRegistered = true;
        return true;
      }

      if (typeof topWin.registerSlashCommand === 'function') {
        topWin.registerSlashCommand('cf-draw', (_args, value) => invokeDraw(value), [], '为当前或指定楼层配图');
        topWin.registerSlashCommand('cf-card', () => invokeCard(), [], '打开绘幕世界书页签');
        topWin.registerSlashCommand('cf-wb', () => invokeWb(), [], '打开绘幕世界书页签');
        topWin.registerSlashCommand('cf-open', () => invokeOpen(), [], '打开绘幕工作台');
        topWin.__cineframeSlashRegistered = true;
        return true;
      }
    } catch (err) {
      console.warn('[CineFrame Bridge] Slash command registration failed:', err);
    }
    return false;
  }

  // 合并并挂载到顶层窗口 CineFrame
  const prevHandlers = topWin.CineFrame?.__handlers || {};
  const bridgeApi = {
    version: BRIDGE_VERSION,
    isTopWindow: topWin === globalScope,
    stripNoiseText,
    purifyVisualState,
    toSafeSlug,
    fnv1aHash,
    collectTurnContext,
    collectCardBundle: () => collectCardBundle(getStContext(), getTavernHelper()),
    registerCardAdapter,
    unregisterCardAdapter,
    getAdapters,
    __adapters: Array.from(adapterMap.values()),
    __handlers: prevHandlers,
    registerSlashCommandsOnce,
  };

  topWin.CineFrame = Object.assign(topWin.CineFrame || {}, bridgeApi);
  registerSlashCommandsOnce();
})(typeof window !== 'undefined' ? window : globalThis);
