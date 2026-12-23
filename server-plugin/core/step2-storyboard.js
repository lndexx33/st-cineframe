'use strict';

const {
  DEFAULT_STEP2_PLAN_PROMPT,
  isLegacyDefaultPrompt,
  resolveJailbreakPrompt,
} = require('../assets/prompts');
const { healJsonWithMeta } = require('./json-healer');
const {
  normalizeStoryboardPlan,
  normalizeEnrichmentLevel,
  resolveEffectiveReasoningEffort,
  normalizeTriggerScope,
  resolveEffectiveCharacterScope,
} = require('./schema-guard');
const { callLlmStructured } = require('./llm-gateway');

function normalizePlayerPrefForStep2(raw, fallback = 'auto') {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (s === 'full_face' || s === 'featured') return 'featured';
  if (s === 'pov_partial' || s === 'pov_ambient' || s === 'pov' || s === 'partial') return 'pov_ambient';
  if (s === 'hidden' || s === 'none' || s === 'off') return 'hidden';
  if (s === 'auto') return 'auto';
  return fallback;
}

function formatArchiveSummaryForStoryboard(cardArchive) {
  if (!cardArchive || typeof cardArchive !== 'object') return '（暂无角色档案，请直接依据正文识别）';
  const lines = [];
  if (cardArchive.world_tone && String(cardArchive.world_tone).trim()) {
    lines.push(`世界时空视觉基调 (world_tone): ${String(cardArchive.world_tone).trim()}`);
  }
  const chars = Array.isArray(cardArchive.characters) ? cardArchive.characters : [];
  for (const c of chars) {
    const aliases = Array.isArray(c.aliases) && c.aliases.length ? ` (别名: ${c.aliases.join(' / ')})` : '';
    lines.push(`- ${c.name}${aliases} [${c.gender}]`);
    if (c.style_archetype) lines.push(`  · 穿搭美学基因 (style_archetype): ${c.style_archetype}`);
    if (c.demeanor_baseline) lines.push(`  · 微表情基线 (demeanor_baseline): ${c.demeanor_baseline}`);
    if (c.posture_habit) lines.push(`  · 体态手部习惯 (posture_habit): ${c.posture_habit}`);
    if (Array.isArray(c.outfits) && c.outfits.length) {
      const outfitLines = c.outfits.map((o) => {
        const hint = o.scene_hint ? ` · 适用:${o.scene_hint}` : '';
        const tags = o.tags ? ` => ${o.tags}` : '';
        return `${o.label || o.name}[${o.rating || 'S'}${hint}]${tags}`;
      });
      lines.push(`  · 多场景衣橱: ${outfitLines.join('；')}`);
    }
  }
  const playerObj = cardArchive.player || null;
  const persona = cardArchive.user_persona || (playerObj ? {
    name: playerObj.name,
    gender: playerObj.gender,
    default_mode: playerObj.framePreference,
    appearanceCn: playerObj.appearanceCn,
  } : null);
  const displayName = String(playerObj?.name || persona?.name || '').trim();
  if (displayName) {
    const prefNorm = normalizePlayerPrefForStep2(playerObj?.framePreference ?? persona?.default_mode, 'auto');
    const isHidden = playerObj?.enabled === false || prefNorm === 'hidden';
    if (isHidden) {
      lines.push(`- 玩家角色: ${displayName} (出镜偏好: 不入画/hidden — 禁止将玩家列入 subjects 建槽，也不要输出玩家外貌特征，仅作镜头外第一人称视角)`);
    } else {
      lines.push(`- 玩家角色: ${displayName} [${playerObj?.gender || persona?.gender || 'other'}] (默认出镜模式: ${prefNorm})`);
      const appCn = playerObj?.appearanceCn || persona?.appearanceCn;
      if (appCn) {
        lines.push(`  · 玩家外貌特征: ${appCn}`);
      }
    }
  }
  return lines.join('\n') || '（暂无角色档案）';
}

function formatRecentShots(recentShots) {
  if (!Array.isArray(recentShots) || recentShots.length === 0) return '';
  const valid = recentShots
    .filter((s) => s && typeof s === 'object' && (s.shot || s.angle))
    .slice(-4);
  if (valid.length === 0) return '';
  const lines = valid.map((s, idx) => {
    const floorVal = s.floor ?? s.mesId;
    const floorTag = floorVal != null && floorVal !== '' ? `楼层 ${floorVal} · ` : '';
    return `- 历史镜 ${idx + 1} (${floorTag}shot: "${s.shot || ''}", angle: "${s.angle || ''}")`;
  });
  return `【近期已用镜头记录（若本楼正文未指定特定视角，请优先采用与上两楼互补的景别/机位角度与前景构图，避免连拍雷同）】\n${lines.join('\n')}`;
}

function resolveEnrichmentInstruction(enrichmentLevel) {
  if (enrichmentLevel === 'restrained') {
    return '克制还原 (restrained)：衣着配饰与环境严格紧贴原文与基础常服，仅做必要的空闲手人体力学补全与自然表情，少加额外装饰与复杂前景。';
  }
  if (enrichmentLevel === 'lavish') {
    return '华丽精绘 (lavish)：在 100% 锁死原文 explicit_locks 显式事实的前提下，最大化铺陈高级织物肌理、精致轻配饰层次、体积光尘氛围与极具张力的电影纵深构图。';
  }
  return '电影升维 (cinematic)：在 100% 锁死原文 explicit_locks 显式动作/道具的前提下，积极运用前景纵深与轮廓戏剧光影、按角色 style_archetype 升维面料剪裁与轻配饰、拆解四维微表情并完整补全全身动力链。';
}

function formatRecentHistory(recentMessages = [], historyText = '') {
  if (Array.isArray(recentMessages) && recentMessages.length > 0) {
    return recentMessages
      .slice(-6)
      .map((m, idx) => {
        const role = m.is_user ? '玩家' : (m.name || '角色');
        const text = String(m.mes || m.content || '').trim().slice(0, 700);
        return `[前序楼层 -${recentMessages.slice(-6).length - idx}] ${role}: ${text}`;
      })
      .join('\n\n');
  }
  return String(historyText || '').trim().slice(0, 4000);
}

function formatStateSummary(mvuStateSummary, stateVars) {
  if (mvuStateSummary && String(mvuStateSummary).trim()) {
    return String(mvuStateSummary).trim().slice(0, 2000);
  }
  if (stateVars && typeof stateVars === 'object' && Object.keys(stateVars).length > 0) {
    try {
      return JSON.stringify(stateVars, null, 2).slice(0, 2000);
    } catch {
      return '';
    }
  }
  return '';
}

function resolveScopeInstruction(triggerScope) {
  const s = normalizeTriggerScope(triggerScope, 'all');
  if (s === 'characters_only') {
    return '仅当本楼存在角色实际出场入镜时规划画面；若为纯空境/纯系统文本则返回 skipped: true';
  }
  if (s === 'female_only') {
    return '仅当本楼存在女性角色实际在场出镜时规划画面，否则返回 skipped: true';
  }
  if (s === 'male_only') {
    return '仅当本楼存在男性角色实际在场出镜时规划画面，否则返回 skipped: true';
  }
  if (s === 'wb_enabled_solo') {
    return '仅限世界书已勾选的白名单角色作为 featured 主体入镜（纯净立绘），非白名单角色严禁设为 featured 或单独成帧；白名单角色未在本楼登场时返回 skipped: true';
  }
  if (s === 'wb_enabled_focus') {
    return '每帧必须包含至少 1 名世界书已勾选的白名单角色作为 featured 核心主体（允许非黑名单配角同框互动，严禁配角或路人独立成帧）；白名单角色未在本楼登场时返回 skipped: true';
  }
  return '';
}

function formatRosterLabel(item) {
  if (!item || !item.name) return '';
  const aliases = Array.isArray(item.aliases) ? item.aliases.filter(Boolean) : [];
  return aliases.length > 0 ? `${item.name}(别名:${aliases.join('/')})` : item.name;
}

function buildRosterControlLines({
  rawTriggerScope,
  effectiveScope,
  fallbackFromWbScope,
  wbCtx,
  cardArchive,
  maxFrames,
}) {
  const lines = [];
  const enabledRoster = Array.isArray(wbCtx?.enabledRoster) ? wbCtx.enabledRoster : [];
  const disabledRoster = Array.isArray(wbCtx?.disabledRoster) ? wbCtx.disabledRoster : [];
  const isSmallRosterFallback = Boolean(wbCtx?.isSmallRosterFallback);

  if (fallbackFromWbScope) {
    lines.push(`- 范围平滑回退: 当前未绑定含启用角色的世界书，已由 "${rawTriggerScope}" 自动回退为 "${effectiveScope}"`);
  }

  // 规则 A：手动取消勾选黑名单（全模式默认生效）
  if (disabledRoster.length > 0) {
    const disabledLabels = disabledRoster.map(formatRosterLabel).filter(Boolean).join('、');
    lines.push(
      `- 禁画角色黑名单（世界书已手动取消勾选）: ${disabledLabels} — 严禁将上述禁用角色作为 presence_mode: "featured" 主体建槽，也严禁为其单独拆帧（常规模式下书外新登场角色不受此黑名单限制）`,
    );
  }

  const isWbSolo = effectiveScope === 'wb_enabled_solo';
  const isWbFocus = effectiveScope === 'wb_enabled_focus';
  const enabledLabels = enabledRoster.map(formatRosterLabel).filter(Boolean).join('、');

  const playerObj = cardArchive?.player || null;
  const persona = cardArchive?.user_persona || null;
  const playerName = String(playerObj?.name || persona?.name || '玩家').trim();
  const rawPlayerPref = normalizePlayerPrefForStep2(playerObj?.framePreference ?? persona?.default_mode, 'auto');
  const playerHidden = playerObj?.enabled === false || rawPlayerPref === 'hidden';

  if (!isWbSolo) {
    if (playerHidden) {
      lines.push(`- 玩家入画约束: 玩家(${playerName})已设为不入画，禁止将其列入 subjects 建槽`);
    } else if (rawPlayerPref === 'pov_ambient') {
      lines.push(`- 玩家入画约束: 玩家(${playerName})偏好设为局部主观视角 (pov_ambient)，仅允许镜头外第一人称或无脸局部 pov_ambient 入画，严禁设为 featured`);
    }
  }

  // 规则 B：wb_enabled_solo 纯净立绘档
  if (isWbSolo && enabledRoster.length > 0) {
    lines.push(`- 出图角色白名单（纯净立绘档）: ${enabledLabels}`);
    if (playerHidden) {
      lines.push(`- 玩家入画约束: 玩家(${playerName})已设为不入画，禁止将其列入 subjects 建槽`);
    } else if (rawPlayerPref === 'featured') {
      lines.push(`- 玩家入画约束: 玩家(${playerName})设为 featured 时仅允许与白名单角色同框，严禁在无白名单角色时单独成帧`);
    } else {
      lines.push(`- 玩家入画约束: 纯净立绘档下玩家(${playerName})自动收敛为镜头外第一人称或无脸局部 pov_ambient，严禁设为 featured，严禁拆出玩家单人帧`);
    }
    lines.push(
      '- 纯净立绘硬约束: 唯一允许 presence_mode: "featured" 完整入镜的角色白名单仅限上述已勾选角色；正文或上下文中的一切其他非白名单人物（含禁用角色与书外配角/路人）严禁单独成帧且严禁在 subjects 中设为 featured；发生双人互动时请用中近景/特写聚焦白名单角色本人（非白名单互动方不入槽，或仅在确需交代肢体接触时以无脸手部/虚化背影 pov_ambient 带过，不输出其五官发瞳外貌特征）',
    );
  }

  // 规则 C：wb_enabled_focus 主角焦点 · 允许同框档
  if (isWbFocus && enabledRoster.length > 0) {
    lines.push(`- 出图主角白名单（允许同框档）: ${enabledLabels}`);
    lines.push(
      '- 主角焦点硬约束: 每一帧都必须包含至少 1 名上述白名单主角作为 presence_mode: "featured" 核心主体（严禁给未勾选配角、路人或玩家单独拆独立帧）；允许与白名单主角同场互动的非拉黑配角同框，但禁画黑名单角色严禁建 featured 槽',
    );
  }

  // 规则 D：maxFrames 宁缺毋滥 & 不在场 skipped: true
  if (isWbSolo || isWbFocus || disabledRoster.length > 0) {
    lines.push(
      `- 宁缺毋滥与在场真值守则: 最大帧数(${maxFrames})是上限而非定额！只有允许入镜的${(isWbSolo || isWbFocus) ? '白名单主角' : '合规角色'}在【当前楼层最新正文】中具有明显不同的动作阶段、情绪转折或机位看点时，才按实际看点数拆出 1~${maxFrames} 帧（看点不足绝不硬凑张数）；若仅有 1 处看点（其余篇幅为受限角色戏份），只输出 1 帧；若允许入镜的白名单主角在【当前楼层最新正文】中根本未实际在场登场，必须直接返回 { "skipped": true, "skip_reason": "...", "frames": [] }，严禁把不在场角色凭空脑补画进他人戏份中`,
    );
    if ((isWbSolo || isWbFocus) && isSmallRosterFallback) {
      lines.push(
        '- 在场真值预警: 本楼正文与上下文均未直接点名命中白名单角色（当前角色档案仅因小花名册候选兜底传入），请务必核实【当前楼层最新正文】中白名单主角是否确实在场；若本楼纯属其他角色戏份，必须直接返回 skipped: true',
      );
    }
  }

  return lines;
}

function buildStep2PromptPayload(input = {}, cardArchive = null, cfg = {}, packAddendum = '', worldbookCtx = null) {
  const wbCtx = worldbookCtx || input?._worldbookCtx || null;
  const targetText = String(input.messageText || input.targetText || '').trim();
  const hasExplicitScopeOverride = Boolean(
    input.hasExplicitScopeOverride
    || (input.characterScopeOverride && String(input.characterScopeOverride).trim()),
  );
  const rawTriggerScope = (input.isSlotOverride && !hasExplicitScopeOverride)
    ? 'all'
    : normalizeTriggerScope(
      input.triggerScope || input.characterScope || cfg.triggerScope || 'all',
      'all',
    );
  const { effectiveScope, fallbackFromWbScope } = resolveEffectiveCharacterScope(rawTriggerScope, wbCtx);
  const rawCap = input.ratingCap || cfg.ratingCap || 'X';
  const ratingCap = String(rawCap).toLowerCase() === 'auto' ? 'X' : rawCap;
  const maxFrames = Math.max(1, Math.min(4, Math.round(Number(input.maxFrames || cfg?.runtime?.maxImagesPerTurn || 2) || 2)));
  const enrichmentLevel = normalizeEnrichmentLevel(input.enrichmentLevel ?? cfg.enrichmentLevel, 'cinematic');

  const rawPrompt = String(cfg?.prompts?.step2 || cfg?.llm?.prompts?.step2 || '').trim();
  const systemPrompt = (rawPrompt && !isLegacyDefaultPrompt('step2', rawPrompt))
    ? rawPrompt
    : DEFAULT_STEP2_PLAN_PROMPT;

  const scopeHint = resolveScopeInstruction(effectiveScope);
  const rosterControlLines = buildRosterControlLines({
    rawTriggerScope,
    effectiveScope,
    fallbackFromWbScope,
    wbCtx,
    cardArchive,
    maxFrames,
  });
  const paramLines = [
    '【导演控制参数】',
    `- triggerScope: "${effectiveScope}"`,
    `- ratingCap: "${ratingCap}"`,
    `- 最大帧数: ${maxFrames}（上限而非定额，按允许出镜角色在本楼的实际不同动作/阶段看点数拆 1~${maxFrames} 帧，看点不足绝不硬凑张数）`,
    `- 视觉扩充力度: ${resolveEnrichmentInstruction(enrichmentLevel)}`,
    ...(scopeHint ? [`- 触发范围约束: ${scopeHint}`] : []),
    ...rosterControlLines,
  ];

  const sections = [
    paramLines.join('\n'),
    `【世界视觉基调与在场角色灵魂档案】\n${formatArchiveSummaryForStoryboard(cardArchive)}`,
  ];

  if (wbCtx?.step2LoreBlock && String(wbCtx.step2LoreBlock).trim()) {
    sections.push(`【绘图世界书 · 本楼命中设定】\n${String(wbCtx.step2LoreBlock).trim()}`);
  }
  if (wbCtx?.fallbackMode === 'raw_card' && wbCtx?.rawCardFallbackBlock && String(wbCtx.rawCardFallbackBlock).trim()) {
    sections.push(`【原卡基础人物与背景参考（未绑定绘图世界书）】\n${String(wbCtx.rawCardFallbackBlock).trim()}`);
  }

  const recentShotsBlock = formatRecentShots(input.recentShots);
  if (recentShotsBlock) {
    sections.push(recentShotsBlock);
  }

  const stateSummary = formatStateSummary(input.mvuStateSummary, input.stateVars);
  if (stateSummary) {
    sections.push(`【前序场景与人物状态参考（若与最新正文冲突，一律以最新正文为准）】\n${stateSummary}`);
  }

  const historyText = formatRecentHistory(input.recentMessages, input.historyText);
  if (historyText) {
    sections.push(`【近期上下文（仅供连戏背景参考）】\n${historyText}`);
  }

  if (packAddendum) {
    sections.push(`【专项世界观/衣橱提示】\n${packAddendum}`);
  }

  const rawBaseSb = input.baseStoryboard || input.storyboard || null;
  let baseStoryboard = null;
  if (rawBaseSb && typeof rawBaseSb === 'object') {
    const rawSbFrames = Array.isArray(rawBaseSb)
      ? rawBaseSb
      : (Array.isArray(rawBaseSb.frames)
        ? rawBaseSb.frames
        : ((rawBaseSb.frame_id || rawBaseSb.title || rawBaseSb.anchor_quote || rawBaseSb.subjects || rawBaseSb.camera) ? [rawBaseSb] : []));
    if (rawSbFrames.length > 0) {
      baseStoryboard = normalizeStoryboardPlan(
        { skipped: false, frames: rawSbFrames },
        targetText,
        { ratingCap, maxFrames },
      );
      if (baseStoryboard.skipped || !Array.isArray(baseStoryboard.frames) || baseStoryboard.frames.length === 0) {
        baseStoryboard = null;
      }
    }
  }

  if (baseStoryboard) {
    sections.push(
      `【当前待微调的原帧分镜基准（单帧局部微调模式：请严格保留原帧的核心瞬间、在场人物、故事时间点与 anchor_quote，仅按【用户本次附加导演要求】局部修改对应光影/构图/动作/穿搭字段，输出 1 帧，绝不重抽整楼其它段落）】\n${JSON.stringify(baseStoryboard, null, 2)}`,
    );
  }

  if (input.userDemand && String(input.userDemand).trim()) {
    sections.push(`【用户本次附加导演要求（优先体现）】\n${String(input.userDemand).trim()}`);
  }

  sections.push(`【当前楼层最新正文（最高事实优先级，anchor_quote 必须摘自本段）】\n${targetText}`);

  const jailbreakOn = cfg?.llm?.jailbreakOn !== false;
  const jailbreakPrompt = resolveJailbreakPrompt(jailbreakOn, cfg?.llm?.jailbreakPrompt);

  return {
    systemPrompt,
    userPrompt: sections.filter(Boolean).join('\n\n'),
    jailbreakOn,
    jailbreakPrompt,
    targetText,
    ratingCap,
    maxFrames,
    enrichmentLevel,
    ...(baseStoryboard ? { baseStoryboard } : {}),
  };
}

function parseStep2Output(rawOutput, targetText, { ratingCap = 'X', maxFrames = 4, baseStoryboard = null } = {}) {
  const healed = healJsonWithMeta(rawOutput);
  const storyboard = normalizeStoryboardPlan(healed.data, targetText, { ratingCap, maxFrames });
  const baseQuote = baseStoryboard?.frames?.[0]?.anchor_quote || '';
  if (
    baseStoryboard
    && Array.isArray(baseStoryboard.frames)
    && baseStoryboard.frames.length === 1
    && Array.isArray(storyboard.frames)
    && storyboard.frames.length >= 1
    && baseQuote
    && (!targetText || String(targetText).includes(baseQuote))
  ) {
    storyboard.frames[0].anchor_quote = baseQuote;
  }
  if (healed.truncated) {
    storyboard._truncated = true;
    storyboard._warnings = [
      ...(Array.isArray(storyboard._warnings) ? storyboard._warnings : []),
      `Step 2 分镜模型输出发生 EOF 截断（未闭合深度=${healed.unclosedDepth}），已容错补全括号，建议核对分镜完整性`,
    ];
  }
  return storyboard;
}

async function runStep2Storyboard({
  input = {},
  cardArchive = null,
  cfg = {},
  packAddendum = '',
  worldbookCtx = null,
  profile,
  reasoningEffort,
  signal,
  onProgress,
} = {}) {
  const promptSpec = buildStep2PromptPayload(input, cardArchive, cfg, packAddendum, worldbookCtx);
  if (!promptSpec.targetText) {
    return {
      storyboard: { skipped: true, skip_reason: '当前楼层正文为空', frames: [] },
      skipped: true,
    };
  }

  onProgress?.({ stage: 'step2', progressText: 'Step 2: 中文分镜导演正在构思镜头与画面...' });
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(cfg, 'step2', profile, reasoningEffort);
  const minTokensFloor = promptSpec.maxFrames >= 4 ? 6144 : (promptSpec.maxFrames >= 3 ? 4096 : 0);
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

  const storyboard = parseStep2Output(llmRes.text, promptSpec.targetText, {
    ratingCap: promptSpec.ratingCap,
    maxFrames: promptSpec.maxFrames,
    baseStoryboard: promptSpec.baseStoryboard || null,
  });

  return {
    storyboard,
    skipped: Boolean(storyboard.skipped),
    model: llmRes.model,
    usage: llmRes.usage,
  };
}

module.exports = {
  buildStep2PromptPayload,
  parseStep2Output,
  runStep2Storyboard,
};
