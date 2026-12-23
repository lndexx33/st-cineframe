'use strict';

const {
  DEFAULT_STEP3_EXPAND_PROMPT,
  isLegacyDefaultPrompt,
  resolveJailbreakPrompt,
} = require('../assets/prompts');
const { healJsonWithMeta } = require('./json-healer');
const {
  normalizeExpandedPrompt,
  normalizeStoryboardPlan,
  normalizeRating,
  capRating,
  normalizeEnrichmentLevel,
  normalizePromptFormat,
  resolveEffectiveReasoningEffort,
  extractCharacterNameKeys,
  buildPlayerKeySet,
  buildRosterKeySet,
  buildTermRegex,
  resolveEffectiveCharacterScope,
} = require('./schema-guard');
const vaultMatcher = require('./vault-matcher');
const { polishExpandedPlan, extractExplicitLockEnglishTags } = require('./prompt-polisher');
const { callLlmStructured } = require('./llm-gateway');

const RATING_ORDER = { S: 0, R: 1, X: 2 };

function formatStateSummaryForStep3(mvuStateSummary, stateVars) {
  if (mvuStateSummary && String(mvuStateSummary).trim()) {
    return String(mvuStateSummary).trim().slice(0, 800);
  }
  if (stateVars && typeof stateVars === 'object' && Object.keys(stateVars).length > 0) {
    try {
      return JSON.stringify(stateVars, null, 2).slice(0, 800);
    } catch {
      return '';
    }
  }
  return '';
}

const EXTERNAL_OUTFIT_MARKER_RE = /\[外部专属换装\]|英文穿搭\s*[:：]/i;

function matchOutfitNameKeysInText(textLow, keys = []) {
  if (!textLow || !keys.length) return false;
  return keys.some((k) => {
    if (!k) return false;
    if (/^[a-z0-9]$/i.test(k)) {
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![a-z0-9_-])${esc}(?![a-z0-9_-])`, 'i').test(textLow);
    }
    if (/^[a-z0-9][a-z0-9 _-]*$/i.test(k)) {
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![a-z0-9_-])${esc}(?![a-z0-9_-])`, 'i').test(textLow);
    }
    if (/^[\u4e00-\u9fff]$/.test(k)) {
      return false;
    }
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\u4e00-\\u9fff])${esc}(?=$|[^\\u4e00-\\u9fff]|[的穿换戴着正已在与和跟同从将把被向对给是])`, 'i').test(textLow);
  });
}

function resolveExternalOutfitSignals(charNames = [], otherCharNames = [], opts = {}) {
  const stateSummary = String(opts?.stateSummary || '').trim();
  const wbCtx = opts?.worldbookCtx || null;
  const selfKeys = Array.from(new Set(charNames.flatMap((n) => extractCharacterNameKeys(n)))).filter(Boolean);
  const selfKeySet = new Set(selfKeys);
  const otherKeys = Array.from(new Set(otherCharNames.flatMap((n) => extractCharacterNameKeys(n))))
    .filter((k) => k && !selfKeySet.has(k));

  let explicitStateExternal = false;
  if (stateSummary && EXTERNAL_OUTFIT_MARKER_RE.test(stateSummary)) {
    const lines = stateSummary.split(/\r?\n/);
    let currentOwner = '';
    let matchedSelf = false;
    let hasUnattributedMarker = false;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^#{1,6}\s|^-{3,}|^={3,}|^【/.test(trimmed)) {
        currentOwner = '';
        continue;
      }
      const lineLow = rawLine.toLowerCase();
      const hitsSelf = matchOutfitNameKeysInText(lineLow, selfKeys);
      const hitsOtherKnown = matchOutfitNameKeysInText(lineLow, otherKeys);
      const prefixOwnerMatch = /^\s*(?:[-*•]\s*)?([^:：\n]{1,24})\s*[:：]/.exec(rawLine);
      const lineOwnerText = prefixOwnerMatch ? prefixOwnerMatch[1].trim().toLowerCase() : '';
      const hasThirdPartyPrefix = Boolean(
        lineOwnerText
        && !EXTERNAL_OUTFIT_MARKER_RE.test(lineOwnerText)
        && matchOutfitNameKeysInText(lineOwnerText, otherKeys),
      );
      const hitsOther = hitsOtherKnown || hasThirdPartyPrefix;

      if (hitsSelf && !hitsOther) {
        currentOwner = 'self';
      } else if (hitsOther && !hitsSelf) {
        currentOwner = 'other';
      } else if (hitsSelf && hitsOther) {
        currentOwner = 'both';
      }
      if (EXTERNAL_OUTFIT_MARKER_RE.test(rawLine)) {
        if (hitsSelf || currentOwner === 'self' || currentOwner === 'both') {
          matchedSelf = true;
        } else if (!hitsOther && currentOwner !== 'other') {
          hasUnattributedMarker = true;
        }
      }
    }
    if (matchedSelf || hasUnattributedMarker) {
      explicitStateExternal = true;
    }
  }

  let hasActivatedOutfitLore = Boolean(opts?.hasActivatedOutfitLore);
  const step3LoreBlock = String(wbCtx?.step3LoreBlock || '').trim();
  if (!hasActivatedOutfitLore && step3LoreBlock) {
    const activatedLore = Array.isArray(wbCtx?.activeSummary?.activatedLore)
      ? wbCtx.activeSummary.activatedLore
      : null;
    if (activatedLore) {
      hasActivatedOutfitLore = activatedLore.some((lore) => {
        if (!lore || lore.category !== 'outfit' || lore.injectStep3 === false) return false;
        const titleLow = String(lore.title || '').toLowerCase();
        const titleHitsSelf = matchOutfitNameKeysInText(titleLow, selfKeys);
        const titleHitsOther = matchOutfitNameKeysInText(titleLow, otherKeys);
        if (titleHitsOther && !titleHitsSelf) return false;
        return true;
      });
    } else if (EXTERNAL_OUTFIT_MARKER_RE.test(step3LoreBlock)) {
      hasActivatedOutfitLore = true;
    }
  }

  return { explicitStateExternal, hasActivatedOutfitLore };
}

function pickBestOutfitForCharacter(safeOutfits = [], frames = [], charNames = [], opts = {}) {
  if (!Array.isArray(safeOutfits) || safeOutfits.length === 0) return null;
  const { explicitStateExternal, hasActivatedOutfitLore } = resolveExternalOutfitSignals(
    charNames,
    opts?.otherCharNames || [],
    opts,
  );
  if (explicitStateExternal) return null;

  const nameKeySet = new Set(charNames.flatMap((n) => extractCharacterNameKeys(n)));
  const sceneFragments = [];
  let targetRatingLevel = 0;

  for (const f of frames) {
    const subs = Array.isArray(f?.subjects) ? f.subjects : (Array.isArray(f?.characters) ? f.characters : []);
    const matchedSub = subs.find((s) => extractCharacterNameKeys(s?.name).some((k) => nameKeySet.has(k)));
    if (!matchedSub) continue;
    const fRating = RATING_ORDER[normalizeRating(f?.rating, 'S')] ?? 0;
    if (fRating > targetRatingLevel) targetRatingLevel = fRating;
    sceneFragments.push(
      matchedSub.wardrobe_plan,
      matchedSub.outfit_desc,
      f?.environment?.location,
      f?.environment?.atmosphere,
      f?.title,
    );
  }

  const eligible = safeOutfits.filter((o) => (RATING_ORDER[normalizeRating(o?.rating, 'S')] ?? 0) <= targetRatingLevel);
  const candidates = eligible.length > 0 ? eligible : safeOutfits;
  const sceneText = sceneFragments.filter(Boolean).join(' ').toLowerCase();
  if (!sceneText) {
    if (hasActivatedOutfitLore) return null;
    return candidates[0] || null;
  }

  let best = candidates[0] || null;
  let bestScore = -1;
  let bestKeywordScore = 0;
  for (const o of candidates) {
    const hay = `${o.scene_hint || ''} ${o.name || o.label || ''} ${o.tags || ''}`.toLowerCase();
    const tokens = hay.match(/[\u4e00-\u9fff]{2,}|[a-z0-9_-]{3,}/g) || [];
    let keywordScore = 0;
    for (const t of tokens) {
      if (sceneText.includes(t)) keywordScore += 2;
    }
    const score = keywordScore + ((RATING_ORDER[normalizeRating(o?.rating, 'S')] ?? 0) === targetRatingLevel ? 0.5 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestKeywordScore = keywordScore;
      best = o;
    }
  }
  if (bestKeywordScore <= 0 && hasActivatedOutfitLore) {
    return null;
  }
  return best;
}

function collectMatchedDnaRecords(storyboard, cardArchive, ratingCap = 'X', opts = {}) {
  const frames = Array.isArray(storyboard?.frames) ? storyboard.frames : [];
  const chars = Array.isArray(cardArchive?.characters) ? cardArchive.characters : [];
  const persona = cardArchive?.user_persona || (cardArchive?.player ? {
    name: cardArchive.player.name,
    gender: cardArchive.player.gender,
    dna: cardArchive.player.appearance,
    default_mode: cardArchive.player.framePreference,
  } : null);
  const personaHidden = Boolean(
    persona && (
      persona.default_mode === 'hidden'
      || persona.default_mode === 'none'
      || persona.default_mode === 'off'
      || cardArchive?.player?.framePreference === 'hidden'
      || cardArchive?.player?.framePreference === 'none'
      || cardArchive?.player?.framePreference === 'off'
    ),
  );

  let maxFrameLevel = RATING_ORDER[capRating('S', ratingCap)] ?? 0;
  if (frames.length > 0) {
    maxFrameLevel = Math.max(
      ...frames.map((f) => RATING_ORDER[capRating(f?.rating || 'S', ratingCap)] ?? 0),
    );
  }

  const neededNames = new Set();
  for (const f of frames) {
    const subs = Array.isArray(f.subjects) ? f.subjects : (Array.isArray(f.characters) ? f.characters : []);
    for (const s of subs) {
      if (s?.name) {
        for (const k of extractCharacterNameKeys(s.name)) {
          neededNames.add(k);
        }
      }
    }
  }

  const matched = [];
  const allArchiveNames = [
    ...chars.flatMap((ch) => [ch.name, ...(ch.aliases || [])]),
    persona?.name,
    cardArchive?.player?.name,
    cardArchive?.user_persona?.name,
    '玩家',
  ].map((n) => String(n || '').trim()).filter(Boolean);
  for (const c of chars) {
    const allNames = [c.name, ...(c.aliases || [])].flatMap((n) => extractCharacterNameKeys(n));
    const allNamesSet = new Set(allNames);
    if (allNames.some((n) => neededNames.has(n))) {
      const safeOutfits = Array.isArray(c.outfits)
        ? c.outfits.filter((o) => (RATING_ORDER[normalizeRating(o?.rating, 'S')] ?? 0) <= maxFrameLevel)
        : [];
      const otherCharNames = allArchiveNames.filter((n) => !extractCharacterNameKeys(n).some((k) => allNamesSet.has(k)));
      const matchedOutfit = pickBestOutfitForCharacter(safeOutfits, frames, [c.name, ...(c.aliases || [])], {
        ...(opts && typeof opts === 'object' ? opts : {}),
        otherCharNames,
      });
      matched.push({
        name: c.name,
        aliases: c.aliases || [],
        gender: c.gender,
        dna: c.dna || c.dnaTags || c.appearance || '',
        accessories: c.accessories || '',
        default_uc: c.default_uc || c.negativeTags || '',
        ...(c.style_archetype ? { style_archetype: c.style_archetype } : {}),
        ...(c.demeanor_baseline ? { demeanor_baseline: c.demeanor_baseline } : {}),
        ...(c.posture_habit ? { posture_habit: c.posture_habit } : {}),
        ...(matchedOutfit ? { matched_outfit: matchedOutfit } : {}),
        outfits: safeOutfits,
      });
    }
  }

  const personaHiddenByEnabled = cardArchive?.player?.enabled === false;
  const wbCtxForKeys = opts?.worldbookCtx || null;
  const rosterExcludeSets = wbCtxForKeys
    ? [
      buildRosterKeySet(wbCtxForKeys.enabledRoster || []),
      buildRosterKeySet(wbCtxForKeys.disabledRoster || []),
    ]
    : [];
  const personaKeys = (persona && !personaHidden && !personaHiddenByEnabled)
    ? buildPlayerKeySet(cardArchive, { excludeKeySets: rosterExcludeSets })
    : new Set();
  const alreadyMatchedPersona = matched.some((m) => extractCharacterNameKeys(m.name).some((k) => personaKeys.has(k)));
  if (persona && !personaHidden && !personaHiddenByEnabled && !alreadyMatchedPersona && Array.from(personaKeys).some((k) => neededNames.has(k))) {
    matched.push({
      name: persona.name || 'User',
      aliases: [],
      gender: persona.gender || 'other',
      dna: persona.dna || persona.appearance || '',
      accessories: '',
      default_uc: '',
      outfits: [],
    });
  }

  return matched;
}

const STEP3_ZH_STOPWORDS = vaultMatcher.ZH_STOP_2GRAMS || new Set([
  '今天', '天气', '不错', '坐在', '房间', '里面', '喝水', '看书', '说话', '看着',
  '起来', '知道', '什么', '没有', '自己', '他们', '她们', '我们', '你们', '一个',
]);

function extractContentKeywords(rawText, maxTokens = 16) {
  const src = String(rawText || '').trim();
  if (!src) return '';
  const matches = src.match(/[\u4e00-\u9fff]{2,}|[a-zA-Z0-9_+#-]{2,}/g) || [];
  const seen = new Set();
  const picked = [];
  for (const tok of matches) {
    const key = tok.toLowerCase();
    if (STEP3_ZH_STOPWORDS.has(tok) || STEP3_ZH_STOPWORDS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(tok);
    if (picked.length >= maxTokens) break;
  }
  return picked.join(' ');
}

function extractFallbackVaultQuery(frame = {}, extraCtx = {}) {
  const vq = frame?.vault_queries && typeof frame.vault_queries === 'object' ? frame.vault_queries : {};
  const subs = Array.isArray(frame?.subjects)
    ? frame.subjects
    : (Array.isArray(frame?.characters) ? frame.characters : []);
  const demandKw = extractContentKeywords(extraCtx.userDemand || '', 12);
  // 仅当分镜结构化词稀疏时，从正文提取极少量去停用词视觉提示作低权重兜底（绝不将 3500 字全文灌入全部四桶）
  const rawBody = String(extraCtx.targetText || extraCtx.messageText || '').slice(0, 1200);
  const sparseFallbackKw = extractContentKeywords(rawBody, 12);

  const joinParts = (structuredParts, fallbackParts = []) => {
    const primary = structuredParts
      .map((p) => String(p || '').trim())
      .filter(Boolean)
      .join(' ');
    const combined = primary.length >= 4
      ? [primary, demandKw].filter(Boolean).join(' ')
      : [primary, demandKw, ...fallbackParts].filter(Boolean).join(' ');
    if (!combined) return '';
    if (typeof vaultMatcher.expandChineseVisualSynonyms === 'function') {
      const expanded = vaultMatcher.expandChineseVisualSynonyms(combined);
      return Array.isArray(expanded) ? expanded.join(' ') : String(expanded || combined);
    }
    return combined;
  };

  return {
    pose: joinParts([
      vq.pose,
      frame.interaction_desc,
      ...subs.map((s) => s?.explicit_locks),
      ...subs.map((s) => s?.kinematic_completion),
      ...subs.map((s) => s?.posture_and_hands),
    ], [frame.title, sparseFallbackKw]),
    expression: joinParts([
      vq.expression,
      ...subs.map((s) => s?.micro_expression),
      ...subs.map((s) => s?.expression_and_gaze),
      frame.environment?.atmosphere,
    ], [sparseFallbackKw]),
    camera_lighting: joinParts([
      vq.camera_lighting,
      frame.camera?.shot,
      frame.camera?.angle,
      frame.camera?.foreground,
      frame.camera?.composition,
      frame.environment?.lighting,
      frame.environment?.color_temp,
    ], [sparseFallbackKw]),
    wardrobe_scene: joinParts([
      vq.wardrobe_scene,
      ...subs.map((s) => s?.wardrobe_plan),
      ...subs.map((s) => s?.outfit_desc),
      frame.environment?.location,
      frame.anchor_quote,
    ], [sparseFallbackKw]),
  };
}

function buildVaultReferencesForStoryboard(storyboard, ratingCap = 'X', extraCtx = {}) {
  const frames = Array.isArray(storyboard?.frames) ? storyboard.frames : [];
  const out = {};
  for (const f of frames) {
    const effectiveMax = capRating(f.rating || 'S', ratingCap);
    const mergedQueries = extractFallbackVaultQuery(f, extraCtx);
    const queried = vaultMatcher.queryVaultBuckets(mergedQueries, {
      maxRating: effectiveMax,
      perBucketLimit: 8,
    });
    out[f.frame_id] = queried;
  }
  return out;
}

function formatVaultReferenceText(vaultByFrame) {
  if (typeof vaultMatcher.formatStructuredVaultReference === 'function') {
    const structured = vaultMatcher.formatStructuredVaultReference(vaultByFrame);
    if (structured && String(structured).trim()) return structured;
  }
  const blocks = [];
  for (const [frameId, buckets] of Object.entries(vaultByFrame || {})) {
    const lines = [`[帧 ${frameId} 词料桶参考]`];
    for (const [bucketName, items] of Object.entries(buckets || {})) {
      if (!Array.isArray(items) || !items.length) continue;
      lines.push(`- ${bucketName}: ${items.map((it) => `${it.zh}(${it.en})`).join(' | ')}`);
    }
    if (lines.length > 1) blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n') || '（本次无词料桶额外命中，请直接使用标准 Danbooru 标签）';
}

function buildStep3ModeDirective(promptFormat, enrichmentLevel) {
  const formatLine = promptFormat === 'tags'
    ? '【提示词写法模式：经典纯标签流 (tags)】base_caption 与 characters[].prompt 全部使用紧凑、逗号分隔的全小写标准 Danbooru 原子标签，不使用英文自然长句，靠标准原子词与 source#/target#/mutual# 精确编译。'
    : '【提示词写法模式：V5 / V4.5 混合双轨 (mixed)】采用「T5 自然英文进行时短句 + 全小写标准 Danbooru 原子标签」双轨协同：空间纵深、重心倚靠、前景遮挡与跨角色动态交互用凝练精准的英文进行时短语串联；服饰面料配饰、手部握持、四维微表情、景深光效与核心动作专名用全小写 Danbooru 原子词精准锚定。';

  let detailLine = '【视觉详略度：电影升维 (cinematic)】充分编译分镜中的前景遮挡层次、主辅轮廓色温光影、服饰面料剪裁、全身动力链次级微动与四维微表情细节。';
  if (enrichmentLevel === 'restrained') {
    detailLine = '【视觉详略度：克制还原 (restrained)】紧贴分镜 explicit_locks 与基础服饰，保持标签干净精炼，不额外铺陈繁复配饰与过量环境特效。';
  } else if (enrichmentLevel === 'lavish') {
    detailLine = '【视觉详略度：华丽精绘 (lavish)】充分展开高定级面料肌理与叠穿层次、精致轻配饰、空气光尘与体积光影、以及饱满的身体动态与微表情细节。';
  }
  return `${formatLine}\n${detailLine}`;
}

function buildStep3PromptPayload(rawStoryboard, cardArchive = null, cfg = {}, packAddendum = '', extraCtx = {}) {
  const ctx = extraCtx && typeof extraCtx === 'object' ? extraCtx : {};
  const storyboard = Array.isArray(rawStoryboard?.frames)
    ? rawStoryboard
    : normalizeStoryboardPlan(rawStoryboard);
  const rawCap = ctx.ratingCap || cfg.ratingCap || 'X';
  const ratingCap = String(rawCap).toLowerCase() === 'auto' ? 'X' : rawCap;
  const promptFormat = normalizePromptFormat(ctx.promptFormat ?? cfg.promptFormat, 'mixed');
  const enrichmentLevel = normalizeEnrichmentLevel(ctx.enrichmentLevel ?? cfg.enrichmentLevel, 'cinematic');

  const wbCtx = ctx.worldbookCtx || null;
  const stateSummary = formatStateSummaryForStep3(ctx.mvuStateSummary, ctx.stateVars);
  const vaultByFrame = buildVaultReferencesForStoryboard(storyboard, ratingCap, ctx);
  const matchedChars = collectMatchedDnaRecords(storyboard, cardArchive, ratingCap, {
    stateSummary,
    worldbookCtx: wbCtx,
  });

  const rawPrompt = String(cfg?.prompts?.step3 || cfg?.llm?.prompts?.step3 || '').trim();
  const systemPrompt = (rawPrompt && !isLegacyDefaultPrompt('step3', rawPrompt))
    ? rawPrompt
    : DEFAULT_STEP3_EXPAND_PROMPT;

  const scopeForResolution = (ctx.isSlotOverride && !ctx.hasExplicitScopeOverride)
    ? 'all'
    : (ctx.triggerScope || ctx.characterScope || cfg.triggerScope || 'all');
  const { effectiveScope } = resolveEffectiveCharacterScope(scopeForResolution, wbCtx);
  const disabledRoster = Array.isArray(wbCtx?.disabledRoster) ? wbCtx.disabledRoster : [];
  const framesWithStripped = (storyboard.frames || []).filter(
    (f) => (Array.isArray(f?._strippedSubjects) && f._strippedSubjects.length > 0) || f?._scopeMutated,
  );
  const needSubjectScopeGuard = framesWithStripped.length > 0
    || effectiveScope === 'wb_enabled_solo'
    || effectiveScope === 'wb_enabled_focus'
    || disabledRoster.length > 0;
  const scopeGuardLines = [];
  if (needSubjectScopeGuard) {
    scopeGuardLines.push(
      '【角色入轨严格守则（最高优先级防串角约束）】',
      '仅允许为当前分镜保留的 subjects[] 建 characters[] 轨道与描写人物；分镜描述或楼层原文中提及的被裁除角色/禁用角色严禁写入 base_caption 人数词（如 2girls/2boys/duo）或新建 characters[] 轨道。',
    );
    for (const f of (storyboard.frames || [])) {
      const subs = Array.isArray(f?.subjects) ? f.subjects : [];
      const keptNames = subs.map((s) => s?.name).filter(Boolean);
      const strippedNames = Array.isArray(f?._strippedSubjects) ? f._strippedSubjects.filter(Boolean) : [];
      if (keptNames.length > 0 || strippedNames.length > 0) {
        const allowedPart = keptNames.length > 0 ? `[${keptNames.join('、')}]` : '[无人物（纯空境）]';
        const strippedPart = strippedNames.length > 0 ? `；已裁除严禁入轨与计入人数: [${strippedNames.join('、')}]` : '';
        scopeGuardLines.push(`- 帧 ${f.frame_id || 'f1'} 唯一允许人物轨: ${allowedPart}${strippedPart}`);
      }
    }
    if (disabledRoster.length > 0) {
      const disNames = disabledRoster.map((d) => d?.name).filter(Boolean);
      if (disNames.length > 0) {
        scopeGuardLines.push(`- 禁画角色黑名单（严禁在任何帧建轨或写入画面）: ${disNames.join('、')}`);
      }
    }
  }

  const cleanStoryboardForPrompt = {
    ...storyboard,
    frames: (storyboard.frames || []).map((f) => {
      if (!f || typeof f !== 'object') return f;
      const { _strippedSubjects, _scopeMutated, ...rest } = f;
      if (Array.isArray(_strippedSubjects) && _strippedSubjects.length > 0 && rest.anchor_quote) {
        let cleanedQuote = String(rest.anchor_quote);
        const keptNamesForMask = (Array.isArray(rest.subjects) ? rest.subjects : [])
          .map((s) => String(s?.name || '').trim())
          .filter((n) => n.length >= 2)
          .sort((a, b) => b.length - a.length);
        const quoteTokens = [];
        for (const kn of keptNamesForMask) {
          const kRe = buildTermRegex(kn);
          cleanedQuote = cleanedQuote.replace(kRe, (m) => {
            const idx = quoteTokens.length;
            quoteTokens.push(m);
            return `\u0000CFQ${idx}\u0000`;
          });
        }
        for (const sn of _strippedSubjects) {
          for (const k of extractCharacterNameKeys(sn)) {
            if (k && k.length >= 2) {
              const sRe = buildTermRegex(k);
              cleanedQuote = cleanedQuote.replace(sRe, '').replace(/\s{2,}/g, ' ').trim();
            }
          }
        }
        cleanedQuote = cleanedQuote.replace(/\u0000CFQ(\d+)\u0000/g, (_, idxStr) => quoteTokens[Number(idxStr)] ?? '');
        rest.anchor_quote = cleanedQuote;
      }
      return rest;
    }),
  };

  const sections = [];
  if (cardArchive?.world_tone) {
    sections.push(`【世界时空视觉基调（用于光影与环境防穿帮）】\n${cardArchive.world_tone}`);
  }
  sections.push(
    `【Step 2 中文视听分镜单】\n${JSON.stringify(cleanStoryboardForPrompt, null, 2)}`,
    ...(scopeGuardLines.length > 0 ? [scopeGuardLines.join('\n')] : []),
    `【在场角色冻结外貌与审美/衣橱档案（DNA 将由本地引擎强锁兜底，请按 matched_outfit 与 style_archetype 精细扩写穿搭、动力链与微表情）】\n${JSON.stringify(matchedChars, null, 2)}`,
    ...(wbCtx?.step3LoreBlock && String(wbCtx.step3LoreBlock).trim()
      ? [`【绘图世界书 · 本楼高优英文配方（最高优先级采用）】\n${String(wbCtx.step3LoreBlock).trim()}`]
      : []),
    `【本地结构化词库 0-Token 召回参考】\n${formatVaultReferenceText(vaultByFrame)}`,
  );

  const targetText = String(ctx.targetText || ctx.messageText || '').trim().slice(0, 3500);
  if (targetText) {
    sections.push(`【当前楼层正文原文（供核准服饰/道具/神态细节）】\n${targetText}`);
  }

  if (stateSummary) {
    sections.push(`【前序场景与人物状态参考】\n${stateSummary}`);
  }

  const userDemand = String(ctx.userDemand || '').trim();
  if (userDemand) {
    sections.push(`【用户附加画面要求】\n${userDemand}`);
  }

  if (packAddendum) {
    sections.push(`【扩展包专有服饰/地点提示】\n${packAddendum}`);
  }

  sections.push(buildStep3ModeDirective(promptFormat, enrichmentLevel));

  const jailbreakOn = cfg?.llm?.jailbreakOn !== false;
  const jailbreakPrompt = resolveJailbreakPrompt(jailbreakOn, cfg?.llm?.jailbreakPrompt);

  return {
    systemPrompt,
    userPrompt: sections.join('\n\n'),
    jailbreakOn,
    jailbreakPrompt,
    vaultByFrame,
    promptFormat,
    enrichmentLevel,
  };
}

function verifyExplicitLocksFulfilled(expandedPlan, normSb) {
  const warnings = [];
  const sbFrames = Array.isArray(normSb?.frames) ? normSb.frames : [];
  const expFrames = Array.isArray(expandedPlan?.frames) ? expandedPlan.frames : [];
  for (let i = 0; i < expFrames.length; i += 1) {
    const ef = expFrames[i];
    const efIdNorm = String(ef?.frame_id || '').trim().toLowerCase();
    const sf = (efIdNorm
      ? sbFrames.find((f) => String(f?.frame_id || '').trim().toLowerCase() === efIdNorm)
      : null)
      || sbFrames[i];
    if (!sf) continue;
    const subs = Array.isArray(sf.subjects) ? sf.subjects : (Array.isArray(sf.characters) ? sf.characters : []);
    const expectedTags = [
      ...extractExplicitLockEnglishTags(sf.explicit_locks),
      ...subs.flatMap((s) => extractExplicitLockEnglishTags(s?.explicit_locks)),
    ];
    if (!expectedTags.length) continue;

    const combinedText = [
      ef.base_caption || '',
      ...(Array.isArray(ef.characters) ? ef.characters.map((c) => c?.prompt || c?.char_caption || '') : []),
    ].join(', ').toLowerCase().replace(/_/g, ' ');

    const missing = expectedTags.filter((tag) => tag.length >= 3 && !combinedText.includes(tag.toLowerCase()));
    if (missing.length > 0) {
      warnings.push(`帧 ${ef.frame_id || i + 1} explicit_locks 未完全兑现 (${missing.join(', ')})`);
    }
  }
  return warnings;
}

function parseStep3Output(rawOutput, storyboard, cardArchive, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const healed = healJsonWithMeta(rawOutput);
  const normSb = Array.isArray(storyboard?.frames)
    ? storyboard
    : (storyboard && typeof storyboard === 'object' ? normalizeStoryboardPlan(storyboard) : { frames: [] });
  const sbFrames = Array.isArray(normSb?.frames) ? normSb.frames : [];
  const normalized = normalizeExpandedPrompt(healed.data, normSb, cardArchive, {
    ...options,
    worldbookCtx: options.worldbookCtx || null,
    triggerScope: options.triggerScope || 'all',
    isSlotOverride: Boolean(options.isSlotOverride),
    hasExplicitScopeOverride: Boolean(options.hasExplicitScopeOverride),
  });

  const warnings = [];
  if (healed.truncated) {
    warnings.push(`Step 3 模型输出发生 EOF 截断（未闭合深度=${healed.unclosedDepth}），已容错补全括号`);
  }

  const maxLimit = Math.max(1, Math.min(4, Math.round(Number(options.maxFrames || options.maxImagesPerTurn || sbFrames.length || 4) || 4)));
  if (Array.isArray(normalized.frames) && normalized.frames.length > maxLimit) {
    warnings.push(`Step 3 产出帧数 (${normalized.frames.length}) 超出上限 (${maxLimit})，已截断多余帧`);
    normalized.frames = normalized.frames.slice(0, maxLimit);
  }
  if (sbFrames.length > 0 && Array.isArray(normalized.frames) && normalized.frames.length < sbFrames.length) {
    warnings.push(`Step 3 产出帧数 (${normalized.frames.length}) 少于分镜规划帧数 (${sbFrames.length})`);
  }

  if (options.preserveDirectEdits) {
    if (warnings.length > 0) normalized._warnings = warnings;
    return normalized;
  }

  const polished = polishExpandedPlan(normalized, {
    cardArchive,
    storyboard: normSb,
    promptFormat: normalizePromptFormat(options.promptFormat, 'mixed'),
    enrichmentLevel: normalizeEnrichmentLevel(options.enrichmentLevel, 'cinematic'),
    worldbookGuards: options.worldbookGuards || null,
  });

  const lockWarnings = verifyExplicitLocksFulfilled(polished, normSb);
  const allWarnings = [...warnings, ...lockWarnings];
  if (allWarnings.length > 0) {
    polished._warnings = allWarnings;
  }
  return polished;
}

async function runStep3Expand({
  storyboard: rawStoryboard,
  cardArchive = null,
  cfg = {},
  packAddendum = '',
  worldbookCtx = null,
  worldbookGuards = null,
  targetText = '',
  messageText = '',
  mvuStateSummary = '',
  stateVars = null,
  userDemand = '',
  ratingCap = '',
  promptFormat = '',
  enrichmentLevel = '',
  maxFrames = 0,
  triggerScope = '',
  isSlotOverride = false,
  hasExplicitScopeOverride = false,
  extraCtx = {},
  profile,
  reasoningEffort,
  signal,
  onProgress,
} = {}) {
  const storyboard = Array.isArray(rawStoryboard?.frames)
    ? rawStoryboard
    : normalizeStoryboardPlan(rawStoryboard);
  if (!storyboard || storyboard.skipped || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0) {
    return {
      expanded: { frames: [] },
      vaultByFrame: {},
    };
  }

  const resolvedFormat = normalizePromptFormat(promptFormat || extraCtx?.promptFormat || cfg?.promptFormat, 'mixed');
  const resolvedEnrichment = normalizeEnrichmentLevel(enrichmentLevel || extraCtx?.enrichmentLevel || cfg?.enrichmentLevel, 'cinematic');
  const resolvedTriggerScope = triggerScope || extraCtx?.triggerScope || cfg?.triggerScope || 'all';
  const resolvedIsSlotOverride = Boolean(isSlotOverride || extraCtx?.isSlotOverride);
  const resolvedHasExplicitScope = Boolean(hasExplicitScopeOverride || extraCtx?.hasExplicitScopeOverride);
  const effectiveMaxFrames = Math.max(
    1,
    Math.min(4, Math.round(Number(maxFrames || extraCtx?.maxFrames || cfg?.runtime?.maxImagesPerTurn || storyboard.frames.length || 4) || 4)),
  );

  const mergedCtx = Object.assign(
    {},
    extraCtx && typeof extraCtx === 'object' ? extraCtx : {},
    {
      ...(worldbookCtx ? { worldbookCtx } : {}),
      ...(targetText ? { targetText } : {}),
      ...(messageText ? { messageText } : {}),
      ...(mvuStateSummary ? { mvuStateSummary } : {}),
      ...(stateVars ? { stateVars } : {}),
      ...(userDemand ? { userDemand } : {}),
      ...(ratingCap ? { ratingCap } : {}),
      triggerScope: resolvedTriggerScope,
      isSlotOverride: resolvedIsSlotOverride,
      hasExplicitScopeOverride: resolvedHasExplicitScope,
      maxFrames: effectiveMaxFrames,
      promptFormat: resolvedFormat,
      enrichmentLevel: resolvedEnrichment,
    },
  );

  onProgress?.({ stage: 'step3', progressText: 'Step 3: 正在召回词料桶并扩充双轨英文提示词...' });
  const promptSpec = buildStep3PromptPayload(storyboard, cardArchive, cfg, packAddendum, mergedCtx);
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(cfg, 'step3', profile, reasoningEffort);
  const frameCountForTokens = Math.max(storyboard.frames.length || 1, effectiveMaxFrames);
  const minTokensFloor = frameCountForTokens >= 4 ? 6144 : (frameCountForTokens >= 3 ? 4096 : 0);

  const llmRes = await callLlmStructured({
    profile,
    systemPrompt: promptSpec.systemPrompt,
    userPrompt: promptSpec.userPrompt,
    jailbreakOn: promptSpec.jailbreakOn,
    jailbreakPrompt: promptSpec.jailbreakPrompt,
    signal,
    runtimeCfg: cfg.runtime || {},
    minTokensFloor,
    reasoningEffort: effectiveReasoningEffort,
  });

  const expanded = parseStep3Output(llmRes.text, storyboard, cardArchive, {
    promptFormat: promptSpec.promptFormat,
    enrichmentLevel: promptSpec.enrichmentLevel,
    maxFrames: Math.min(storyboard.frames.length || effectiveMaxFrames, effectiveMaxFrames),
    maxImagesPerTurn: cfg?.runtime?.maxImagesPerTurn,
    worldbookCtx: mergedCtx.worldbookCtx || null,
    triggerScope: resolvedTriggerScope,
    isSlotOverride: resolvedIsSlotOverride,
    hasExplicitScopeOverride: resolvedHasExplicitScope,
    worldbookGuards: worldbookGuards || worldbookCtx?.worldbookGuards || extraCtx?.worldbookCtx?.worldbookGuards || null,
  });
  return {
    expanded,
    vaultByFrame: promptSpec.vaultByFrame,
    model: llmRes.model,
    usage: llmRes.usage,
  };
}

module.exports = {
  pickBestOutfitForCharacter,
  collectMatchedDnaRecords,
  extractFallbackVaultQuery,
  buildVaultReferencesForStoryboard,
  buildStep3PromptPayload,
  parseStep3Output,
  runStep3Expand,
};
