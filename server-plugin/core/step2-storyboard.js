'use strict';

const {
  DEFAULT_STEP2_PLAN_PROMPT,
  isLegacyDefaultPrompt,
  resolveJailbreakPrompt,
} = require('../assets/prompts');
const { healJsonWithMeta } = require('./json-healer');
const { normalizeStoryboardPlan, normalizeEnrichmentLevel, resolveEffectiveReasoningEffort } = require('./schema-guard');
const { callLlmStructured } = require('./llm-gateway');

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
  const persona = cardArchive.user_persona || (cardArchive.player ? {
    name: cardArchive.player.name,
    gender: cardArchive.player.gender,
    default_mode: cardArchive.player.framePreference,
    appearanceCn: cardArchive.player.appearanceCn,
  } : null);
  if (persona?.name) {
    const isHidden = persona.default_mode === 'hidden'
      || persona.default_mode === 'none'
      || cardArchive.player?.framePreference === 'hidden'
      || cardArchive.player?.framePreference === 'none';
    if (isHidden) {
      lines.push(`- 玩家角色: ${persona.name} (出镜偏好: 不入画/hidden — 禁止将玩家列入 subjects 建槽，也不要输出玩家外貌特征，仅作镜头外第一人称视角)`);
    } else {
      lines.push(`- 玩家角色: ${persona.name} [${persona.gender || 'other'}] (默认出镜模式: ${persona.default_mode || 'auto'})`);
      if (persona.appearanceCn) {
        lines.push(`  · 玩家外貌特征: ${persona.appearanceCn}`);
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
  const s = String(triggerScope || 'all').trim().toLowerCase();
  if (s === 'characters_only') {
    return '仅当本楼存在角色实际出场入镜时规划画面；若为纯空境/纯系统文本则返回 skipped: true';
  }
  if (s === 'female_only' || s === 'female_present') {
    return '仅当本楼存在女性角色实际在场出镜时规划画面，否则返回 skipped: true';
  }
  if (s === 'male_only' || s === 'male_present') {
    return '仅当本楼存在男性角色实际在场出镜时规划画面，否则返回 skipped: true';
  }
  return '';
}

function buildStep2PromptPayload(input = {}, cardArchive = null, cfg = {}, packAddendum = '', worldbookCtx = null) {
  const wbCtx = worldbookCtx || input?._worldbookCtx || null;
  const targetText = String(input.messageText || input.targetText || '').trim();
  const triggerScope = String(input.triggerScope || input.characterScope || cfg.triggerScope || 'all').trim() || 'all';
  const rawCap = input.ratingCap || cfg.ratingCap || 'X';
  const ratingCap = String(rawCap).toLowerCase() === 'auto' ? 'X' : rawCap;
  const maxFrames = Math.max(1, Math.min(2, Number(input.maxFrames || cfg?.runtime?.maxImagesPerTurn || 2)));
  const enrichmentLevel = normalizeEnrichmentLevel(input.enrichmentLevel ?? cfg.enrichmentLevel, 'cinematic');

  const rawPrompt = String(cfg?.prompts?.step2 || cfg?.llm?.prompts?.step2 || '').trim();
  const systemPrompt = (rawPrompt && !isLegacyDefaultPrompt('step2', rawPrompt))
    ? rawPrompt
    : DEFAULT_STEP2_PLAN_PROMPT;

  const scopeHint = resolveScopeInstruction(triggerScope);
  const paramLines = [
    '【导演控制参数】',
    `- triggerScope: "${triggerScope}"`,
    `- ratingCap: "${ratingCap}"`,
    `- 最大帧数: ${maxFrames}`,
    `- 视觉扩充力度: ${resolveEnrichmentInstruction(enrichmentLevel)}`,
    ...(scopeHint ? [`- 触发范围约束: ${scopeHint}`] : []),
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
  };
}

function parseStep2Output(rawOutput, targetText, { ratingCap = 'X', maxFrames = 2 } = {}) {
  const healed = healJsonWithMeta(rawOutput);
  const storyboard = normalizeStoryboardPlan(healed.data, targetText, { ratingCap, maxFrames });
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
  const llmRes = await callLlmStructured({
    profile,
    systemPrompt: promptSpec.systemPrompt,
    userPrompt: promptSpec.userPrompt,
    jailbreakOn: promptSpec.jailbreakOn,
    jailbreakPrompt: promptSpec.jailbreakPrompt,
    signal,
    runtimeCfg: cfg.runtime || {},
    reasoningEffort: effectiveReasoningEffort,
  });

  const storyboard = parseStep2Output(llmRes.text, promptSpec.targetText, {
    ratingCap: promptSpec.ratingCap,
    maxFrames: promptSpec.maxFrames,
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
