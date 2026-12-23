'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CHAINS_PATH = path.resolve(__dirname, '..', 'assets', 'chains.json');
const DEFAULT_NEGATIVE_PROMPT = 'nsfw, lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page, bad anatomy, bad hands, extra digits, fewer digits';
let cachedChainsData = null;

function loadChainsData() {
  if (cachedChainsData) return cachedChainsData;
  try {
    const raw = fs.readFileSync(CHAINS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    cachedChainsData = {
      version: parsed.version || '1.0.0',
      defaultChainId: parsed.default_chain || '2.5d串',
      chains: Array.isArray(parsed.chains) ? parsed.chains : [],
    };
    return cachedChainsData;
  } catch (err) {
    console.error(`[CineFrame] 读取内置画师串配置失败 (${CHAINS_PATH}): ${err.message}`);
    return {
      version: '1.0.0',
      defaultChainId: '2.5d串',
      chains: [],
    };
  }
}

function listChains() {
  return loadChainsData().chains;
}

function findChainById(chainId, userChains) {
  const chains = userChains === undefined
    ? listChains()
    : (Array.isArray(userChains) ? userChains : []);
  if (chainId === undefined) return chains[0] || null;
  const q = String(chainId || '').trim().toLowerCase();
  if (!q || q === 'none' || q === '__none__') return null;
  return chains.find((c) => {
    if (!c || typeof c !== 'object') return false;
    const id = String(c.id || '').trim().toLowerCase();
    const name = String(c.name || '').trim().toLowerCase();
    const label = String(c.label || '').trim().toLowerCase();
    const aliases = Array.isArray(c.aliases) ? c.aliases.map((a) => String(a).trim().toLowerCase()) : [];
    return id === q || name === q || label === q || aliases.includes(q);
  }) || null;
}

/* ============================================================================
 * 1. 画师串分段解析与非破坏性 Override 合成
 * ============================================================================ */

function splitTopLevelSegments(rawText) {
  const src = String(rawText == null ? '' : rawText);
  const segments = [];
  let buf = '';
  let i = 0;
  let inNumeric = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let inStyleBlock = false;

  while (i < src.length) {
    if (!inNumeric && !inStyleBlock && braceDepth === 0 && bracketDepth === 0 && src.slice(i, i + 7).toLowerCase() === '<style>') {
      if (buf.trim()) {
        segments.push(buf.trim());
        buf = '';
      }
      inStyleBlock = true;
      buf += src.slice(i, i + 7);
      i += 7;
      continue;
    }

    if (inStyleBlock) {
      if (src.slice(i, i + 8).toLowerCase() === '</style>') {
        buf += src.slice(i, i + 8);
        i += 8;
        inStyleBlock = false;
        segments.push(buf.trim());
        buf = '';
        continue;
      }
      buf += src[i];
      i += 1;
      continue;
    }

    if (src[i] === ':' && src[i + 1] === ':') {
      if (!inNumeric) {
        const hasClosingDd = src.indexOf('::', i + 2) !== -1;
        const trimmedBuf = buf.trim();
        if (trimmedBuf && !/^-?\d+(?:\.\d+)?$/.test(trimmedBuf)) {
          const splitMatch = /^([\s\S]*?)(\s*-?\d+(?:\.\d+)?)$/.exec(buf);
          if (splitMatch && splitMatch[1].trim()) {
            segments.push(splitMatch[1].trim());
            buf = splitMatch[2].trim();
          } else {
            segments.push(buf.trim());
            buf = '';
          }
        }
        if (hasClosingDd) {
          inNumeric = true;
          buf += '::';
        } else if (trimmedBuf && /^-?\d+(?:\.\d+)?$/.test(trimmedBuf)) {
          buf += '::';
        }
        i += 2;
        continue;
      }
      inNumeric = false;
      buf += '::';
      i += 2;
      continue;
    }

    if (!inNumeric) {
      const ch = src[i];
      if (ch === '{') braceDepth += 1;
      else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
      else if (ch === '[') bracketDepth += 1;
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
        if (buf.trim()) segments.push(buf.trim());
        buf = '';
        i += 1;
        continue;
      }
    }

    buf += src[i];
    i += 1;
  }

  if (buf.trim()) segments.push(buf.trim());
  return segments;
}

const MAX_POS_WEIGHT = 25;
const MIN_NEG_WEIGHT = -15;

function clampTagWeight(rawWeight, warnings = null, contextLabel = '') {
  const w = Number(rawWeight);
  if (!Number.isFinite(w)) return 1;
  if (w > MAX_POS_WEIGHT) {
    if (Array.isArray(warnings)) {
      warnings.push(`标签权重 ${w} 超出安全上限 (${MAX_POS_WEIGHT})，已软夹持${contextLabel ? `: ${contextLabel}` : ''}`);
    }
    return MAX_POS_WEIGHT;
  }
  if (w < MIN_NEG_WEIGHT) {
    if (Array.isArray(warnings)) {
      warnings.push(`负向标签权重 ${w} 低于安全下限 (${MIN_NEG_WEIGHT})，已软夹持${contextLabel ? `: ${contextLabel}` : ''}`);
    }
    return MIN_NEG_WEIGHT;
  }
  return Math.round(w * 100) / 100;
}

function computeStableTagKey(rawText, occurrence = 0) {
  const norm = String(rawText || '').trim().toLowerCase().replace(/\s+/g, ' ');
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i += 1) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).padStart(8, '0');
  return occurrence > 0 ? `tagh_${hex}_${occurrence + 1}` : `tagh_${hex}`;
}

function parseSingleTagSegment(seg, index, occMap = null) {
  const trimmed = String(seg || '').trim();
  const id = `tag_${index + 1}`;
  const normForKey = trimmed.toLowerCase().replace(/\s+/g, ' ');
  const occ = occMap ? (occMap.get(normForKey) || 0) : 0;
  if (occMap) occMap.set(normForKey, occ + 1);
  const stableKey = computeStableTagKey(normForKey, occ);

  if (/^<style>[\s\S]*<\/style>$/i.test(trimmed)) {
    return { id, stableKey, text: trimmed, weight: 1, syntax: 'style_block' };
  }
  const numMatch = /^(-?\d+(?:\.\d+)?)?::([\s\S]*?)::$/.exec(trimmed);
  if (numMatch) {
    const rawW = numMatch[1];
    const weight = rawW != null && rawW !== '' ? Math.round(Number(rawW) * 100) / 100 : 1;
    const inner = numMatch[2].trim().replace(/,+$/, '');
    return {
      id,
      stableKey,
      text: inner,
      weight,
      syntax: 'numeric',
      numericExplicitEmpty: rawW == null || rawW === '',
    };
  }
  const braceMatch = /^(\{+)([\s\S]*?)(\}+)$/.exec(trimmed);
  if (braceMatch && braceMatch[1].length === braceMatch[3].length) {
    const count = braceMatch[1].length;
    return {
      id,
      stableKey,
      text: braceMatch[2].trim(),
      weight: Math.round(Math.pow(1.05, count) * 100) / 100,
      braceCount: count,
      syntax: 'brace',
    };
  }
  const bracketMatch = /^(\[+)([\s\S]*?)(\]+)$/.exec(trimmed);
  if (bracketMatch && bracketMatch[1].length === bracketMatch[3].length) {
    const count = bracketMatch[1].length;
    return {
      id,
      stableKey,
      text: bracketMatch[2].trim(),
      weight: Math.round(Math.pow(0.95, count) * 100) / 100,
      braceCount: -count,
      syntax: 'brace',
    };
  }
  return { id, stableKey, text: trimmed, weight: 1, syntax: 'plain' };
}

function serializeTagItem(item, warnings = null) {
  if (!item || !item.text) return '';
  if (item.syntax === 'style_block') return item.text;
  const w = clampTagWeight(item.weight ?? 1, warnings, item.text);
  if (item.syntax === 'brace' && !item.weightOverridden) {
    if (item.braceCount > 0) return '{'.repeat(item.braceCount) + item.text + '}'.repeat(item.braceCount);
    if (item.braceCount < 0) return '['.repeat(-item.braceCount) + item.text + ']'.repeat(-item.braceCount);
  }
  if (item.syntax === 'numeric' || Math.abs(w - 1) > 0.001) {
    if (w === 1 && item.numericExplicitEmpty) return `::${item.text}::`;
    if (w === 1 && item.syntax === 'plain') return item.text;
    return `${w}::${item.text}::`;
  }
  return item.text;
}

function applyChainOverrides(chain, overrideMap = {}, warnings = null) {
  if (!chain) return { id: 'none', positive_prefix: '', positive_suffix: '', negative: '' };
  const ov = (overrideMap && chain.id && overrideMap[chain.id]) || {};
  let prefix = ov.customPrefix != null ? String(ov.customPrefix) : String(chain.positive_prefix || '');
  const suffix = ov.customSuffix != null ? String(ov.customSuffix) : String(chain.positive_suffix || '');
  const negative = ov.customNegative != null ? String(ov.customNegative) : String(chain.negative || '');

  const mutedIds = new Set(Array.isArray(ov.mutedIds) ? ov.mutedIds : []);
  const weightOverrides = (ov.weightOverrides && typeof ov.weightOverrides === 'object') ? ov.weightOverrides : {};

  if (mutedIds.size > 0 || Object.keys(weightOverrides).length > 0) {
    const occMap = new Map();
    const parsed = splitTopLevelSegments(prefix).map((seg, idx) => parseSingleTagSegment(seg, idx, occMap));
    const filtered = [];
    for (const item of parsed) {
      if (mutedIds.has(item.stableKey) || mutedIds.has(item.id)) continue;
      if (Object.prototype.hasOwnProperty.call(weightOverrides, item.stableKey)) {
        item.weight = clampTagWeight(weightOverrides[item.stableKey], warnings, item.text);
        item.weightOverridden = true;
      } else if (Object.prototype.hasOwnProperty.call(weightOverrides, item.id)) {
        item.weight = clampTagWeight(weightOverrides[item.id], warnings, item.text);
        item.weightOverridden = true;
      }
      const token = serializeTagItem(item, warnings);
      if (token) filtered.push(token);
    }
    prefix = filtered.join(', ');
  }

  return Object.assign({}, chain, {
    positive_prefix: prefix,
    positive_suffix: suffix,
    negative,
  });
}

/* ============================================================================
 * 2. NAI V5 清洗与高分级负向冲突过滤
 * ============================================================================ */

function bareTag(seg) {
  let s = String(seg || '').trim();
  const numMatch = /^-?\d+(?:\.\d+)?::([\s\S]*?)::$/.exec(s);
  if (numMatch) s = numMatch[1].trim();
  else s = s.replace(/^\{+|\}+$/g, '').replace(/^\[+|\]+$/g, '').trim();
  return s.toLowerCase().replace(/[\s_]+/g, ' ');
}

function dedupeCommaTags(rawText = '') {
  const parts = splitTopLevelSegments(String(rawText || '').replace(/[;；|]/g, ','));
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const clean = String(part || '').trim();
    if (!clean) continue;
    const bare = bareTag(clean);
    if (!bare) continue;
    const sign = /^-\d+(?:\.\d+)?::/.test(clean) ? 'neg::' : '';
    const key = `${sign}${bare}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.join(', ');
}

const SWEAT_POS_RE = /\b(?:sweat|sweaty|sweating|sweatdrop|sweat beads|perspiration)\b/i;
const BLUSH_POS_RE = /\b(?:blush|blushing|flushed|ear blush|full-face blush|body blush)\b/i;
const DISEMBODIED_NEGATIVE_CONFLICTS = new Set([
  'disconnected limbs',
  'disconnected limb',
  'disembodied limb',
  'disembodied limbs',
  'disembodied hand',
  'disembodied hands',
  'floating limbs',
  'floating limb',
]);

function filterNegativeConflictsForRating(rawNegative = '', { rating = 'S', positiveText = '' } = {}) {
  const src = String(rawNegative || '').trim();
  if (!src) return '';
  const r = String(rating || 'S').trim().toUpperCase();
  const pos = String(positiveText || '');
  const isRx = r === 'R' || r === 'X' || /\brating:(?:sensitive|explicit)\b|\b(?:nsfw|explicit)\b/i.test(pos);
  const hasDisembodied = /\bdisembodied\b/i.test(pos.replace(/_/g, ' '));
  if (!isRx && !hasDisembodied) return dedupeCommaTags(src);

  const hasSweat = isRx && SWEAT_POS_RE.test(pos);
  const hasBlush = isRx && BLUSH_POS_RE.test(pos);
  const parts = splitTopLevelSegments(src.replace(/[;；|]/g, ','));
  const kept = [];
  for (const part of parts) {
    const clean = String(part || '').trim();
    if (!clean) continue;
    const bare = bareTag(clean);
    if (isRx) {
      if (bare === 'nsfw' || bare === 'explicit') continue;
      if (hasSweat && (bare === 'sweat' || bare === 'sweatdrop')) continue;
      if (hasBlush && (bare === 'blush' || bare === 'shy')) continue;
    }
    if (hasDisembodied && DISEMBODIED_NEGATIVE_CONFLICTS.has(bare)) continue;
    kept.push(clean);
  }
  return dedupeCommaTags(kept.join(', '));
}

const CHAIN_MINOR_RISK_RE = /\b(?:loli|lolicon|shota|shotacon|little\s+girls?|little\s+boys?|young\s+girls?|young\s+boys?|child(?:ren)?|toddler|infant|baby|underage|minor|kindergarten|elementary\s+school|middle\s+school|junior\s+high)\b/i;
const CHAIN_ZERO_CHAR_TAG_RE = /^(?:solo|1girl|1boy|girl|boy|woman|man|(?:[2-9]\d*\+?|multiple)\s*(?:girls?|boys?|people|characters?)|duo|trio|group|couple)$/i;

const HAIR_COLORS_SET = new Set([
  'blonde hair', 'black hair', 'brown hair', 'silver hair', 'white hair', 'red hair',
  'blue hair', 'pink hair', 'purple hair', 'green hair', 'orange hair', 'gray hair',
]);
const EYE_COLORS_SET = new Set([
  'red eyes', 'blue eyes', 'amber eyes', 'yellow eyes', 'green eyes', 'purple eyes',
  'brown eyes', 'pink eyes', 'black eyes', 'gray eyes',
]);
const HAIR_EYE_EXTRACT_RE = /\b(?:blonde|black|brown|silver|white|red|blue|pink|purple|green|orange|grey|gray)\s+hair\b|\b(?:red|blue|amber|yellow|green|purple|brown|pink|black|grey|gray)\s+eyes\b/gi;

function canonicalHairEyeColor(tag) {
  return String(tag || '')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\bgrey\b/g, 'gray');
}

function collectPositiveHairEyeSet(positiveText = '', rawChars = []) {
  const set = new Set();
  const addMatches = (text) => {
    const clean = String(text || '').replace(/_/g, ' ');
    const matches = clean.match(HAIR_EYE_EXTRACT_RE) || [];
    for (const m of matches) {
      const norm = canonicalHairEyeColor(m);
      if (HAIR_COLORS_SET.has(norm) || EYE_COLORS_SET.has(norm)) {
        set.add(norm);
      }
    }
  };
  addMatches(positiveText);
  if (Array.isArray(rawChars)) {
    for (const ch of rawChars) {
      if (Array.isArray(ch?._positiveHairEyeTags)) {
        for (const t of ch._positiveHairEyeTags) {
          const norm = canonicalHairEyeColor(t);
          if (HAIR_COLORS_SET.has(norm) || EYE_COLORS_SET.has(norm)) set.add(norm);
        }
      }
      addMatches(ch?.prompt || ch?.char_caption || ch?.caption || '');
    }
  }
  return set;
}

function stripConflictingHairEyeUc(rawNegative = '', positiveHairEyeSet = new Set()) {
  const src = String(rawNegative || '').trim();
  if (!src || !positiveHairEyeSet || positiveHairEyeSet.size === 0) return src;

  const isConflictBare = (bare) => {
    const norm = canonicalHairEyeColor(bare);
    return positiveHairEyeSet.has(norm);
  };

  const segments = splitTopLevelSegments(src);
  const kept = [];

  for (const seg of segments) {
    const clean = String(seg || '').trim();
    if (!clean) continue;

    const dd = /^(-?\d+(?:\.\d+)?)?::([\s\S]*?)::$/.exec(clean);
    if (dd) {
      const innerParts = splitTopLevelSegments(dd[2]).map((s) => s.trim()).filter(Boolean);
      const subKept = innerParts.filter((sub) => !isConflictBare(bareTag(sub)));
      if (subKept.length > 0) {
        const wPrefix = dd[1] != null && dd[1] !== '' ? `${dd[1]}::` : '::';
        kept.push(`${wPrefix}${subKept.join(', ')}::`);
      }
      continue;
    }

    const sd = /^\(([^()]+):(-?\d+(?:\.\d+)?)\)$/.exec(clean);
    if (sd) {
      const innerParts = splitTopLevelSegments(sd[1]).map((s) => s.trim()).filter(Boolean);
      const subKept = innerParts.filter((sub) => !isConflictBare(bareTag(sub)));
      if (subKept.length > 0) {
        kept.push(`(${subKept.join(', ')}:${sd[2]})`);
      }
      continue;
    }

    const braces = /^(\{+)([\s\S]*?)(\}+)$/.exec(clean);
    if (braces && braces[1].length === braces[3].length) {
      const innerParts = splitTopLevelSegments(braces[2]).map((s) => s.trim()).filter(Boolean);
      const subKept = innerParts.filter((sub) => !isConflictBare(bareTag(sub)));
      if (subKept.length > 0) {
        kept.push(`${braces[1]}${subKept.join(', ')}${braces[3]}`);
      }
      continue;
    }

    const brackets = /^(\[+)([\s\S]*?)(\]+)$/.exec(clean);
    if (brackets && brackets[1].length === brackets[3].length) {
      const innerParts = splitTopLevelSegments(brackets[2]).map((s) => s.trim()).filter(Boolean);
      const subKept = innerParts.filter((sub) => !isConflictBare(bareTag(sub)));
      if (subKept.length > 0) {
        kept.push(`${brackets[1]}${subKept.join(', ')}${brackets[3]}`);
      }
      continue;
    }

    if (!isConflictBare(bareTag(clean))) {
      kept.push(clean);
    }
  }

  return kept.join(', ');
}

function sanitizeChainTagsForFrame(chainText = '', frameMeta = {}) {
  const src = String(chainText || '').trim();
  if (!src) return '';
  const rating = String(frameMeta.rating || 'S').trim().toUpperCase();
  const isRx = rating === 'R' || rating === 'X';
  const charCount = Number.isFinite(Number(frameMeta.charCount)) ? Number(frameMeta.charCount) : 1;
  const warnings = Array.isArray(frameMeta.warnings) ? frameMeta.warnings : null;

  const shouldDropSubTag = (sub) => {
    const bare = bareTag(sub);
    if (!bare) return false;
    if (isRx && CHAIN_MINOR_RISK_RE.test(bare)) {
      if (warnings) warnings.push(`画师串安全对账(P0-05): R/X 帧已过滤风险词段 "${sub.trim()}"`);
      return true;
    }
    if (charCount >= 2 && bare === 'solo') {
      if (warnings) warnings.push('画师串人数对账(P2-C01): 多人帧已剥离画师串内 solo');
      return true;
    }
    if (charCount === 0 && CHAIN_ZERO_CHAR_TAG_RE.test(bare)) {
      if (warnings) warnings.push(`画师串人数对账(P2-C01): 空境帧已剥离主体词 "${sub.trim()}"`);
      return true;
    }
    return false;
  };

  const segments = splitTopLevelSegments(src);
  const kept = [];

  for (const seg of segments) {
    const clean = String(seg || '').trim();
    if (!clean) continue;

    // 保留 <style>...</style> 块结构，对其内部逐项检查
    const styleMatch = /^<style>([\s\S]*)<\/style>$/i.exec(clean);
    if (styleMatch) {
      const innerLines = styleMatch[1].split('\n').map((line) => {
        const parts = splitTopLevelSegments(line).filter((p) => !shouldDropSubTag(p));
        return parts.join(', ');
      }).filter((l) => l.trim().length > 0);
      if (innerLines.length > 0) {
        kept.push(`<style>\n${innerLines.join('\n')}\n</style>`);
      }
      continue;
    }

    const parsed = parseSingleTagSegment(clean, kept.length);
    // 保留全部合法 -N::...:: 负权重对冲块（仅对极端权重 <-15 软夹持）
    if (parsed.syntax === 'numeric' && parsed.weight < 0) {
      parsed.weight = clampTagWeight(parsed.weight, warnings, parsed.text);
      kept.push(serializeTagItem(parsed, warnings));
      continue;
    }

    const innerParts = splitTopLevelSegments(parsed.text).map((s) => s.trim()).filter(Boolean);
    const subKept = innerParts.filter((sub) => !shouldDropSubTag(sub));
    if (subKept.length === 0) continue;

    parsed.text = subKept.join(', ');
    parsed.weight = clampTagWeight(parsed.weight, warnings, parsed.text);
    const rebuilt = serializeTagItem(parsed, warnings);
    if (rebuilt) kept.push(rebuilt);
  }

  return kept.join(', ');
}

function inferFrameCharCount(frame, rawChars) {
  if (Array.isArray(rawChars) && rawChars.length > 0) return rawChars.length;
  const rawBase = String(frame?.base_caption || frame?.positive || '');
  if (/\b(?:no humans|scenery|still life)\b/i.test(rawBase)) return 0;
  if (/\b(?:[2-9]\d*\+?\s*(?:girls?|boys?|people|characters?)|multiple\s*(?:girls?|boys?|people|characters?)|duo|trio|group|crowd)\b/i.test(rawBase)) return 2;
  if (/\b(?:1girl|1boy|solo|girl|boy|woman|man)\b/i.test(rawBase)) return 1;
  return 0;
}

function sanitizeNaiV5Payload(payload, options = {}) {
  const cloned = JSON.parse(JSON.stringify(payload || {}));
  delete cloned.characterPrompts;
  delete cloned.use_coords;
  delete cloned.use_order;
  const p = cloned.parameters;
  if (!p || typeof p !== 'object') return cloned;

  delete p.characterPrompts;
  delete p.use_coords;
  delete p.use_order;

  const model = String(options?.model ?? cloned.model ?? '').trim();
  const isV5Target = /nai-diffusion-5|-v5|\bv5\b/i.test(model);
  const shouldForcePresetReset = options?.forceV5PresetReset !== undefined
    ? Boolean(options.forceV5PresetReset)
    : (!model || isV5Target);

  if (shouldForcePresetReset) {
    p.ucPreset = 4;
    p.ucPresetId = 'none';
    p.qualityToggle = false;
    p.qualityPresetId = 'none';
  }

  if (p.v4_negative_prompt && typeof p.v4_negative_prompt === 'object') {
    delete p.v4_negative_prompt.use_coords;
    delete p.v4_negative_prompt.use_order;
    p.v4_negative_prompt.legacy_uc = false;
  }
  return cloned;
}

function joinCommaSegments(parts) {
  return parts
    .map((p) => String(p || '').trim().replace(/^,+\s*|,+\s*$/g, ''))
    .filter(Boolean)
    .join(', ');
}

function parseSizePair(sizeVal, fallback = [832, 1216]) {
  if (Array.isArray(sizeVal) && sizeVal.length >= 2) {
    const w = Number(sizeVal[0]);
    const h = Number(sizeVal[1]);
    if (w > 0 && h > 0) return [Math.round(w), Math.round(h)];
  }
  if (typeof sizeVal === 'string') {
    const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(sizeVal.trim());
    if (m) return [Math.round(Number(m[1])), Math.round(Number(m[2]))];
  }
  return [...fallback];
}

function normalizeTrackCenter(center, idx, total) {
  if (center && typeof center === 'object' && !Array.isArray(center)) {
    const x = Number(center.x);
    const y = Number(center.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { explicit: true, point: { x: Number(x.toFixed(3)), y: Number(y.toFixed(3)) } };
    }
  }
  if (Array.isArray(center) && center.length >= 2) {
    const x = Number(center[0]);
    const y = Number(center[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { explicit: true, point: { x: Number(x.toFixed(3)), y: Number(y.toFixed(3)) } };
    }
  }
  let x = 0.5;
  if (total === 2) x = idx === 0 ? 0.28 : 0.72;
  else if (total === 3) x = [0.2, 0.5, 0.8][idx] ?? 0.5;
  else if (total > 3) x = Number(((idx + 0.5) / total).toFixed(3));
  return { explicit: false, point: { x, y: 0.55 } };
}

function pickFiniteNum(...vals) {
  for (const v of vals) {
    if (v === '' || v === null || v === undefined) continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function stripAlreadyWrappedParts(body, ...parts) {
  const norm = (s) => String(s || '').trim().replace(/^,+\s*|,+\s*$/g, '').replace(/\s+/g, ' ').trim();
  const normBody = norm(body);
  return parts.map((p) => {
    const np = norm(p);
    return Boolean(np && normBody.includes(np));
  });
}

function extractBareTagsFromSegment(seg) {
  let inner = String(seg || '').trim();
  if (!inner) return [];
  if (/^<\/?style>$/i.test(inner)) return [];
  inner = inner.replace(/<\/?style>/gi, ',');
  const numMatch = /^(-?\d+(?:\.\d+)?)?::([\s\S]*?)::$/.exec(inner);
  if (numMatch) {
    if (numMatch[1] != null && Number(numMatch[1]) < 0) return [];
    inner = numMatch[2];
  } else {
    inner = inner.replace(/^\{+|\}+$/g, '').replace(/^\[+|\]+$/g, '');
  }
  return inner
    .split(/[,，\n]+/)
    .map((t) => bareTag(t))
    .filter(Boolean);
}

function collectCoveredPositiveTags(chainPrefix) {
  const covered = new Set();
  const segs = splitTopLevelSegments(String(chainPrefix || '').replace(/<\/?style>/gi, ','));
  for (const seg of segs) {
    for (const tag of extractBareTagsFromSegment(seg)) {
      covered.add(tag);
    }
  }
  return covered;
}

function filterQualityPrefixAgainstChain(qualityPrefix, chainPrefix) {
  const qStr = String(qualityPrefix || '').trim();
  if (!qStr) return '';
  const covered = collectCoveredPositiveTags(chainPrefix);
  if (covered.size === 0) return qStr;

  const qSegs = splitTopLevelSegments(qStr);
  const kept = [];
  for (const seg of qSegs) {
    const clean = String(seg || '').trim();
    if (!clean) continue;
    const bareList = extractBareTagsFromSegment(clean);
    if (bareList.length === 0) {
      kept.push(clean);
      continue;
    }
    const allCovered = bareList.every((b) => covered.has(b));
    if (!allCovered) {
      kept.push(clean);
    }
  }
  return kept.join(', ');
}

function clampSnap64(val, min = 512, max = 2048, fallback = 832) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return Math.round(clamped / 64) * 64;
}

function resolveCompileSize(f, engineCfg = {}, maxDim = 2048) {
  if (f._sizeOverridden && f.size) {
    const [w, h] = parseSizePair(f.size, [832, 1216]);
    return [clampSnap64(w, 512, maxDim, 832), clampSnap64(h, 512, maxDim, 1216)];
  }
  const sizeMode = String(f._sizeModeOverride || engineCfg.sizeMode || 'auto').trim().toLowerCase();
  if (sizeMode === 'landscape') return [1216, 832];
  if (sizeMode === 'portrait') return [832, 1216];
  if (sizeMode === 'square') return [1024, 1024];
  if (sizeMode === 'custom') {
    return [
      clampSnap64(pickFiniteNum(f._customWidthOverride, engineCfg.width, 832), 512, maxDim, 832),
      clampSnap64(pickFiniteNum(f._customHeightOverride, engineCfg.height, 1216), 512, maxDim, 1216),
    ];
  }
  if (sizeMode && sizeMode !== 'auto' && /^\d+\s*[x×]\s*\d+$/i.test(sizeMode)) {
    const [w, h] = parseSizePair(sizeMode, [832, 1216]);
    return [clampSnap64(w, 512, maxDim, 832), clampSnap64(h, 512, maxDim, 1216)];
  }
  const [w, h] = parseSizePair(f.size, [832, 1216]);
  return [clampSnap64(w, 512, maxDim, 832), clampSnap64(h, 512, maxDim, 1216)];
}

/* ============================================================================
 * 3. compileForNai — NAI V3 / V4 / V4.5 / V5 原生同源编译器
 * ============================================================================ */

function compileForNai(frame, rawChain, naiOrImageCfg = {}, maybeImageCfg = null) {
  const f = frame && typeof frame === 'object' ? frame : {};
  // 支持传 (frame, chain, naiCfg, globalImageCfg) 或 (frame, chain, cfg)
  const hasGlobal = Boolean(maybeImageCfg && typeof maybeImageCfg === 'object');
  const globalCfg = hasGlobal ? maybeImageCfg : (naiOrImageCfg.nai ? naiOrImageCfg : {});
  const naiCfg = hasGlobal ? (naiOrImageCfg || {}) : (naiOrImageCfg.nai || naiOrImageCfg || {});

  const warnings = [];
  const rawChars = Array.isArray(f.characters)
    ? f.characters
    : (Array.isArray(f.char_captions) ? f.char_captions : []);
  const rating = String(f.rating || 'S').toUpperCase();
  const charCount = inferFrameCharCount(f, rawChars);

  const hasActiveChain = Boolean(rawChain && rawChain.id && rawChain.id !== 'none' && rawChain.id !== '__none__');
  const rawAppliedChain = hasActiveChain
    ? applyChainOverrides(rawChain, globalCfg.chainTagOverrides, warnings)
    : { id: 'none', positive_prefix: '', positive_suffix: '', negative: '' };
  const chain = hasActiveChain
    ? Object.assign({}, rawAppliedChain, {
      positive_prefix: sanitizeChainTagsForFrame(rawAppliedChain.positive_prefix, { rating, charCount, warnings }),
      positive_suffix: sanitizeChainTagsForFrame(rawAppliedChain.positive_suffix, { rating, charCount, warnings }),
    })
    : rawAppliedChain;

  const qualityPrefixRaw = hasActiveChain
    ? ''
    : (globalCfg.qualityPrefix !== undefined ? String(globalCfg.qualityPrefix) : '');
  const positiveSuffix = hasActiveChain
    ? ''
    : String(globalCfg.positiveSuffix || '').trim();
  const artistPlacement = globalCfg.artistPlacement === 'after_base' ? 'after_base' : 'after_prefix';
  const extraPositive = String(globalCfg.extraPositive || '').trim();
  const extraNegative = String(globalCfg.extraNegative || '').trim();

  const filteredQual = hasActiveChain ? '' : filterQualityPrefixAgainstChain(qualityPrefixRaw, chain.positive_prefix);
  const rawBase = String(f.base_caption || f.positive || '').trim();

  const [skipQual, skipChainPrefix, skipChainSuffix, skipPosSuffix, skipExtraPos] = stripAlreadyWrappedParts(
    rawBase,
    filteredQual,
    chain.positive_prefix,
    chain.positive_suffix,
    positiveSuffix,
    extraPositive,
  );

  const qualPart = skipQual ? '' : filteredQual;
  const chainPrefixPart = skipChainPrefix ? '' : (chain.positive_prefix || '');
  const chainSuffixPart = skipChainSuffix ? '' : (chain.positive_suffix || '');
  const posSuffixPart = skipPosSuffix ? '' : positiveSuffix;
  const extraPosPart = skipExtraPos ? '' : extraPositive;

  const baseCaption = artistPlacement === 'after_base'
    ? joinCommaSegments([qualPart, rawBase, chainPrefixPart, chainSuffixPart, posSuffixPart, extraPosPart])
    : joinCommaSegments([qualPart, chainPrefixPart, rawBase, chainSuffixPart, posSuffixPart, extraPosPart]);

  const allPosText = [baseCaption, ...rawChars.map((c) => c.prompt || c.char_caption || c.caption || '')].filter(Boolean).join(', ');

  const baseNegSource = hasActiveChain
    ? String(chain.negative ?? '')
    : (String(globalCfg.negativePrompt || '').trim() || DEFAULT_NEGATIVE_PROMPT);
  const frameNegText = f.negative_extra || f.negative_prompt || f.negativePrompt || '';
  const baseNegative = filterNegativeConflictsForRating(
    joinCommaSegments([baseNegSource, frameNegText, extraNegative]),
    { rating, positiveText: allPosText },
  );

  const nonEmptyChars = rawChars.filter((ch) => String(ch?.prompt || ch?.char_caption || ch?.caption || '').trim().length > 0);
  const parsedTracks = nonEmptyChars.map((ch, idx) => {
    const posText = String(ch.prompt || ch.char_caption || ch.caption || '').trim();
    const rawNegText = filterNegativeConflictsForRating(String(ch.uc || ch.negative || '').trim(), {
      rating,
      positiveText: [baseCaption, posText].filter(Boolean).join(', '),
    });
    const trackPosHairEyeSet = collectPositiveHairEyeSet(posText, [ch]);
    const negText = stripConflictingHairEyeUc(rawNegText, trackPosHairEyeSet);
    const rawCenterInput = ch.center !== undefined ? ch.center : ch.centers;
    const { explicit, point } = normalizeTrackCenter(rawCenterInput, idx, nonEmptyChars.length || 1);
    return { idx, posText, negText, explicit, point, rawChar: ch };
  });

  const allowCoords = naiCfg.useCoords !== false;
  const hasExplicitCoords = parsedTracks.some((t) => t.explicit);
  const xs = parsedTracks.map((t) => t.point.x);
  const spanX = xs.length >= 2 ? (Math.max(...xs) - Math.min(...xs)) : 0;
  const useCoords = allowCoords && parsedTracks.length >= 2 && hasExplicitCoords && spanX >= 0.08;
  const orderedTracks = useCoords
    ? [...parsedTracks].sort((a, b) => (a.point.x - b.point.x) || (a.idx - b.idx))
    : parsedTracks;

  const charCaptions = [];
  const negCaptions = [];
  for (const t of orderedTracks) {
    const finalPt = useCoords ? t.point : { x: 0.5, y: 0.5 };
    charCaptions.push({ char_caption: t.posText, centers: [finalPt] });
    negCaptions.push({ char_caption: t.negText, centers: [finalPt] });
  }

  const [width, height] = resolveCompileSize(f, naiCfg, 2048);

  const sampler = String(naiCfg.sampler || 'k_euler_ancestral').trim();
  const noiseSchedule = String(naiCfg.noiseSchedule || naiCfg.noise_schedule || 'karras').trim();
  const scale = pickFiniteNum(naiCfg.scale, naiCfg.cfg_scale, 5.5);
  const cfgRescale = pickFiniteNum(naiCfg.cfgRescale, naiCfg.cfg_rescale, 0);
  const steps = Math.round(Math.min(50, Math.max(1, pickFiniteNum(naiCfg.steps, 28))));
  const varietyOn = Boolean(naiCfg.variety);
  const smeaOn = Boolean(naiCfg.smea ?? naiCfg.sm);
  const dynOn = Boolean(naiCfg.dyn ?? naiCfg.sm_dyn);
  const playerQualityToggle = Boolean(naiCfg.qualityToggle ?? naiCfg.quality_toggle);
  const rawUcPreset = pickFiniteNum(naiCfg.ucPreset, naiCfg.uc_preset, 4);
  const playerUcPreset = Math.round(Math.min(4, Math.max(0, rawUcPreset)));

  const frameSeed = pickFiniteNum(f.seed);
  const cfgSeed = pickFiniteNum(naiCfg.seed);
  const seed = (frameSeed != null && frameSeed >= 0)
    ? Math.floor(frameSeed)
    : ((cfgSeed != null && cfgSeed > 0)
      ? Math.floor(cfgSeed)
      : (Math.floor(Math.random() * 2147483646) + 1));

  const model = String(naiCfg.model || 'nai-diffusion-5-full').trim();
  const isV3Model = /^nai-diffusion-3\b/i.test(model);
  const isV5Model = /^nai-diffusion-5\b/i.test(model);
  const v5Sanitize = naiCfg.v5Compat !== undefined ? naiCfg.v5Compat !== false : naiCfg.v5RelaySanitize !== false;
  const UC_PRESET_IDS = ['heavy', 'light', 'furry_focus', 'human_focus', 'none'];

  let finalPositive = baseCaption;
  let finalNegative = baseNegative;
  let rawPayload;

  if (isV3Model) {
    finalPositive = joinCommaSegments([baseCaption, ...charCaptions.map((c) => c.char_caption)]);
    const posHairEyeSet = collectPositiveHairEyeSet(finalPositive, nonEmptyChars);
    finalNegative = stripConflictingHairEyeUc(
      filterNegativeConflictsForRating(
        joinCommaSegments([baseNegative, ...negCaptions.map((c) => c.char_caption)]),
        { rating, positiveText: finalPositive },
      ),
      posHairEyeSet,
    );
    rawPayload = {
      input: finalPositive,
      model,
      action: 'generate',
      parameters: {
        params_version: 3,
        width,
        height,
        scale,
        cfg_rescale: cfgRescale,
        sm: smeaOn,
        sm_dyn: dynOn,
        decrisp: varietyOn,
        sampler,
        steps,
        noise_schedule: noiseSchedule,
        seed,
        n_samples: 1,
        ucPreset: playerUcPreset,
        qualityToggle: playerQualityToggle,
        negative_prompt: finalNegative,
      },
    };
  } else {
    const allPosHairEyeSet = collectPositiveHairEyeSet(allPosText, nonEmptyChars);
    finalNegative = stripConflictingHairEyeUc(baseNegative, allPosHairEyeSet);
    rawPayload = {
      input: baseCaption,
      model,
      action: 'generate',
      parameters: {
        params_version: 4,
        width,
        height,
        scale,
        cfg_rescale: cfgRescale,
        ...(varietyOn ? { skip_cfg_above_sigma: 19 } : {}),
        sampler,
        steps,
        noise_schedule: noiseSchedule,
        seed,
        n_samples: 1,
        ucPreset: playerUcPreset,
        ucPresetId: UC_PRESET_IDS[playerUcPreset] || 'none',
        qualityToggle: playerQualityToggle,
        qualityPresetId: playerQualityToggle ? 'default' : 'none',
        negative_prompt: finalNegative,
        v4_prompt: {
          caption: {
            base_caption: baseCaption,
            char_captions: charCaptions,
          },
          use_coords: useCoords,
          use_order: true,
        },
        v4_negative_prompt: {
          caption: {
            base_caption: finalNegative,
            char_captions: negCaptions,
          },
          legacy_uc: false,
        },
      },
    };
  }

  const payload = (!v5Sanitize && !isV5Model) ? rawPayload : sanitizeNaiV5Payload(rawPayload, { model });

  return {
    engine: 'nai',
    chainId: chain.id || '',
    seed,
    width,
    height,
    positive: finalPositive,
    negative: finalNegative,
    charPrompts: charCaptions.map((c) => c.char_caption),
    naiCharCaptions: charCaptions,
    payload,
    warnings,
  };
}

/* ============================================================================
 * 4. 0-Token NAI -> SDXL/NoobAI 确定性语法转译器 & compileForComfyUi
 * ============================================================================ */

function formatWeight(num) {
  const rounded = Math.round(Number(num) * 100) / 100;
  return String(rounded);
}

function wrapTagsWithSdxlWeight(innerText, weight) {
  const subParts = splitTopLevelSegments(innerText);
  const out = [];
  for (const sub of subParts) {
    const clean = sub.trim();
    if (!clean) continue;
    // 若子项本身是花括号或方括号，先递归转译
    const translated = translateInnerBrackets(clean);
    if (/^\(.+:\d+(?:\.\d+)?\)$/.test(translated)) {
      out.push(translated);
    } else {
      out.push(`(${translated}:${formatWeight(weight)})`);
    }
  }
  return out.join(', ');
}

function translateInnerBrackets(seg) {
  let s = String(seg || '').trim();
  if (!s) return '';

  // {tag} / {{tag}} -> (tag:1.05^n)
  const braceMatch = /^(\{+)([\s\S]*?)(\}+)$/.exec(s);
  if (braceMatch && braceMatch[1].length === braceMatch[3].length) {
    const w = Math.pow(1.05, braceMatch[1].length);
    return wrapTagsWithSdxlWeight(braceMatch[2], w);
  }

  // [tag] / [[tag]] -> (tag:0.95^n)
  const bracketMatch = /^(\[+)([\s\S]*?)(\]+)$/.exec(s);
  if (bracketMatch && bracketMatch[1].length === bracketMatch[3].length) {
    const w = Math.pow(0.95, bracketMatch[1].length);
    return wrapTagsWithSdxlWeight(bracketMatch[2], w);
  }

  // 内部残留花括号/方括号局部替换
  s = s.replace(/(\{+)([^{}]+)(\}+)/g, (m, open, inner, close) => {
    if (open.length !== close.length) return m;
    const w = Math.pow(1.05, open.length);
    return wrapTagsWithSdxlWeight(inner, w);
  });
  s = s.replace(/(\[+)([^\[\]]+)(\]+)/g, (m, open, inner, close) => {
    if (open.length !== close.length) return m;
    const w = Math.pow(0.95, open.length);
    return wrapTagsWithSdxlWeight(inner, w);
  });

  return s;
}

/**
 * 0-Token 将 NAI 语法确定性转译为 SDXL/NoobAI 语法，同时剥离负权重项归位到 Negative
 * @param {string} rawText
 * @returns {{ positive: string, hedgedNegative: string }}
 */
function translateNaiToSdxl(rawText = '', warnings = null) {
  let src = String(rawText || '').trim();
  if (!src) return { positive: '', hedgedNegative: '' };

  // 剥离 <style> 和 </style> 标签保留内部词条
  src = src.replace(/<\/?style>/gi, ',');

  const segments = splitTopLevelSegments(src);
  const posOut = [];
  const hedgedNegOut = [];

  for (const seg of segments) {
    const clean = seg.trim();
    if (!clean) continue;

    // 1. 匹配 NAI 数值权重 w::tag1, tag2:: 或 ::tag::
    const numMatch = /^(-?\d+(?:\.\d+)?)?::([\s\S]*?)::$/.exec(clean);
    if (numMatch) {
      const rawW = numMatch[1];
      const inner = numMatch[2].trim().replace(/,+$/, '');
      if (!inner) continue;

      if (rawW == null || rawW === '') {
        // ::tag:: -> tag
        const innerRes = translateNaiToSdxl(inner, warnings);
        if (innerRes.positive) posOut.push(innerRes.positive);
        if (innerRes.hedgedNegative) hedgedNegOut.push(innerRes.hedgedNegative);
        continue;
      }

      const w = clampTagWeight(Number(rawW), warnings, inner);
      if (w < 0) {
        // 负权重项：从正向剥离，以合理正权重 (1.05~1.4) 移入 Negative Prompt
        const clampedNegW = Math.min(1.4, Math.max(1.05, Math.round((1 + Math.abs(w) * 0.1) * 100) / 100));
        hedgedNegOut.push(wrapTagsWithSdxlWeight(inner, clampedNegW));
        continue;
      }

      if (Math.abs(w - 1) < 0.001) {
        const innerRes = translateNaiToSdxl(inner, warnings);
        if (innerRes.positive) posOut.push(innerRes.positive);
      } else {
        posOut.push(wrapTagsWithSdxlWeight(inner, w));
      }
      continue;
    }

    // 2. 花括号 {tag} / 方括号 [tag] / 普通词
    const translated = translateInnerBrackets(clean);
    if (translated) posOut.push(translated);
  }

  return {
    positive: posOut.filter(Boolean).join(', '),
    hedgedNegative: hedgedNegOut.filter(Boolean).join(', '),
  };
}

function compileForComfyUi(frame, rawChain, comfyOrImageCfg = {}, maybeImageCfg = null) {
  const f = frame && typeof frame === 'object' ? frame : {};
  const hasGlobal = Boolean(maybeImageCfg && typeof maybeImageCfg === 'object');
  const globalCfg = hasGlobal ? maybeImageCfg : (comfyOrImageCfg.comfyui ? comfyOrImageCfg : {});
  const comfyCfg = hasGlobal ? (comfyOrImageCfg || {}) : (comfyOrImageCfg.comfyui || comfyOrImageCfg || {});
  const warnings = [];

  const rawChars = Array.isArray(f.characters)
    ? f.characters
    : (Array.isArray(f.char_captions) ? f.char_captions : []);
  const rating = String(f.rating || 'S').toUpperCase();
  const charCount = inferFrameCharCount(f, rawChars);

  const hasActiveChain = Boolean(rawChain && rawChain.id && rawChain.id !== 'none' && rawChain.id !== '__none__');
  const rawAppliedChain = hasActiveChain
    ? applyChainOverrides(rawChain, globalCfg.chainTagOverrides, warnings)
    : { id: 'none', positive_prefix: '', positive_suffix: '', negative: '' };
  const chain = hasActiveChain
    ? Object.assign({}, rawAppliedChain, {
      positive_prefix: sanitizeChainTagsForFrame(rawAppliedChain.positive_prefix, { rating, charCount, warnings }),
      positive_suffix: sanitizeChainTagsForFrame(rawAppliedChain.positive_suffix, { rating, charCount, warnings }),
    })
    : rawAppliedChain;

  const qualityPrefixRaw = hasActiveChain
    ? ''
    : (globalCfg.qualityPrefix !== undefined ? String(globalCfg.qualityPrefix) : '');
  const positiveSuffix = hasActiveChain
    ? ''
    : String(globalCfg.positiveSuffix || '').trim();
  const artistPlacement = globalCfg.artistPlacement === 'after_base' ? 'after_base' : 'after_prefix';
  const extraPositive = String(globalCfg.extraPositive || '').trim();
  const extraNegative = String(globalCfg.extraNegative || '').trim();

  const filteredQual = hasActiveChain ? '' : filterQualityPrefixAgainstChain(qualityPrefixRaw, chain.positive_prefix);
  const rawBase = String(f.base_caption || f.positive || '').trim();
  const qualRes = translateNaiToSdxl(filteredQual, warnings);
  const prefixRes = translateNaiToSdxl(chain.positive_prefix || '', warnings);
  const baseRes = translateNaiToSdxl(rawBase, warnings);
  const suffixRes = translateNaiToSdxl(chain.positive_suffix || '', warnings);
  const posSuffixRes = translateNaiToSdxl(positiveSuffix, warnings);
  const extraPosRes = translateNaiToSdxl(extraPositive, warnings);

  const [skipQual, skipChainPrefix, skipChainSuffix, skipPosSuffix, skipExtraPos] = stripAlreadyWrappedParts(
    baseRes.positive,
    qualRes.positive,
    prefixRes.positive,
    suffixRes.positive,
    posSuffixRes.positive,
    extraPosRes.positive,
  );

  const charPrompts = [];
  const naiCharCaptions = [];
  const charNegatives = [];
  const charHedgedNegs = [];

  for (let idx = 0; idx < rawChars.length; idx += 1) {
    const ch = rawChars[idx];
    const rawCharTxt = String(ch.prompt || ch.char_caption || ch.caption || '').trim();
    const posRes = translateNaiToSdxl(rawCharTxt, warnings);
    if (posRes.positive) charPrompts.push(posRes.positive);
    if (posRes.hedgedNegative) charHedgedNegs.push(posRes.hedgedNegative);
    const negRes = translateNaiToSdxl(ch.uc || ch.negative || '', warnings);
    if (negRes.positive) charNegatives.push(negRes.positive);
    const rawCenterInput = ch.center !== undefined ? ch.center : ch.centers;
    const { point } = normalizeTrackCenter(rawCenterInput, idx, rawChars.length || 1);
    naiCharCaptions.push({ char_caption: rawCharTxt, centers: [point] });
  }

  const qualTxt = skipQual ? '' : qualRes.positive;
  const prefixTxt = skipChainPrefix ? '' : prefixRes.positive;
  const suffixTxt = skipChainSuffix ? '' : suffixRes.positive;
  const posSuffixTxt = skipPosSuffix ? '' : posSuffixRes.positive;
  const extraPosTxt = skipExtraPos ? '' : extraPosRes.positive;

  const headPositive = artistPlacement === 'after_base'
    ? joinCommaSegments([qualTxt, baseRes.positive])
    : joinCommaSegments([qualTxt, prefixTxt, baseRes.positive]);
  const tailPositive = artistPlacement === 'after_base'
    ? joinCommaSegments([prefixTxt, suffixTxt, posSuffixTxt, extraPosTxt])
    : joinCommaSegments([suffixTxt, posSuffixTxt, extraPosTxt]);

  const useBreak = comfyCfg.useBreakSeparator !== false;
  let positive = '';
  if (charPrompts.length > 0) {
    if (useBreak) {
      const blocks = [headPositive, ...charPrompts, tailPositive].filter(Boolean);
      positive = blocks.join(' BREAK ');
    } else {
      positive = joinCommaSegments([headPositive, ...charPrompts, tailPositive]);
    }
  } else {
    positive = joinCommaSegments([headPositive, tailPositive]);
  }

  const baseNegSource = hasActiveChain
    ? String(chain.negative ?? '')
    : (String(globalCfg.negativePrompt || '').trim() || DEFAULT_NEGATIVE_PROMPT);
  const chainNegRes = translateNaiToSdxl(baseNegSource);
  const frameNegText = f.negative_extra || f.negative_prompt || f.negativePrompt || '';
  const frameNegExtraRes = translateNaiToSdxl(frameNegText);
  const extraNegRes = translateNaiToSdxl(extraNegative);

  const allPosForNegFilter = [positive, ...charPrompts].join(', ');
  const posHairEyeSet = collectPositiveHairEyeSet(allPosForNegFilter, rawChars);

  const rawNegativeCombined = joinCommaSegments([
    chainNegRes.positive,
    qualRes.hedgedNegative,
    prefixRes.hedgedNegative,
    baseRes.hedgedNegative,
    suffixRes.hedgedNegative,
    posSuffixRes.hedgedNegative,
    extraPosRes.hedgedNegative,
    ...charHedgedNegs,
    ...charNegatives,
    frameNegExtraRes.positive,
    extraNegRes.positive,
  ]);

  const negative = stripConflictingHairEyeUc(
    filterNegativeConflictsForRating(rawNegativeCombined, {
      rating,
      positiveText: allPosForNegFilter,
    }),
    posHairEyeSet,
  );

  const [width, height] = resolveCompileSize(f, comfyCfg, 4096);

  const samplerName = String(comfyCfg.samplerName || comfyCfg.sampler_name || 'euler_ancestral').trim();
  const scheduler = String(comfyCfg.scheduler || 'normal').trim();
  const steps = Math.round(Math.min(150, Math.max(1, pickFiniteNum(comfyCfg.steps, 28))));
  const cfg = Math.min(30, Math.max(1, pickFiniteNum(comfyCfg.cfg, 5.5)));

  const frameSeed = pickFiniteNum(f.seed);
  const cfgSeed = pickFiniteNum(comfyCfg.seed);
  const seed = (frameSeed != null && frameSeed > 0)
    ? Math.floor(frameSeed)
    : ((cfgSeed != null && cfgSeed > 0)
      ? Math.floor(cfgSeed)
      : (Math.floor(Math.random() * 2147483646) + 1));

  return {
    engine: 'comfyui',
    chainId: chain.id || '',
    positive,
    negative,
    charPrompts,
    naiCharCaptions,
    width,
    height,
    steps,
    cfg,
    sampler_name: samplerName,
    scheduler,
    seed,
    warnings,
  };
}

module.exports = {
  DEFAULT_NEGATIVE_PROMPT,
  loadChainsData,
  listChains,
  findChainById,
  splitTopLevelSegments,
  computeStableTagKey,
  applyChainOverrides,
  sanitizeChainTagsForFrame,
  stripConflictingHairEyeUc,
  dedupeCommaTags,
  filterNegativeConflictsForRating,
  sanitizeNaiV5Payload,
  translateNaiToSdxl,
  compileForNai,
  compileForComfyUi,
};
