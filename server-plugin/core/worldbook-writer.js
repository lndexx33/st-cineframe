'use strict';

const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_WORLDBOOK_WRITER_PROMPT,
  isLegacyDefaultPrompt,
  resolveJailbreakPrompt,
} = require('../assets/prompts');
const {
  normalizeWriterKnowledgeConfig,
  compileWriterKnowledgeBlock,
} = require('../assets/writer-knowledge-book');
const { stripThinkBlocks, stripCodeFences, parseLooseJson } = require('./json-healer');
const {
  BUILTIN_WRITER_PRESETS,
  normalizeConfig,
  normalizeGender,
  normalizeRating,
  resolveEffectiveReasoningEffort,
  deepClone,
} = require('./schema-guard');
const { callLlmStructured, isReasoningBudgetModel, buildMessagesFromPromptSpec } = require('./llm-gateway');
const { slugifyCardName, prescreenWorldbookEntries } = require('./step1-card-recognizer');
const {
  sanitizeBookId,
  normalizeWorldbookEntry,
  normalizeWorldbook,
  summarizeWorldbook,
  getWorldbookFilePath,
  getWorldbook,
  saveWorldbook,
  resolveWorldbooksForCard,
} = require('./worldbook-engine');

function cleanStr(val, fallback = '') {
  if (val == null) return fallback;
  return String(val).trim();
}

function normalizeWriterMode(rawMode) {
  const m = cleanStr(rawMode).toLowerCase();
  if (m === 'incremental_chars' || m === 'incremental') return 'incremental_chars';
  if (m === 'refresh_single_char' || m === 'single_char' || m === 'refresh_char') return 'refresh_single_char';
  return 'full_skeleton';
}

function resolveWriterSystemPrompt(cfg = {}, params = {}) {
  if (cleanStr(params.systemPrompt)) {
    return cleanStr(params.systemPrompt);
  }
  const presetId = cleanStr(params.writerPresetId || cfg?.activeWriterPresetId || 'builtin_writer_standard');
  const customPresets = Array.isArray(cfg?.writerPresets) ? cfg.writerPresets : [];
  const customMatched = customPresets.find((p) => p && p.id === presetId && cleanStr(p.systemPrompt));
  if (customMatched) {
    return cleanStr(customMatched.systemPrompt);
  }

  const builtinMatched = BUILTIN_WRITER_PRESETS.find((p) => p && p.id === presetId && cleanStr(p.systemPrompt));
  if (builtinMatched && presetId !== 'builtin_writer_standard') {
    return cleanStr(builtinMatched.systemPrompt);
  }

  const customSlot = cleanStr(cfg?.prompts?.writer || cfg?.prompts?.step1 || '');
  if (customSlot && !isLegacyDefaultPrompt('writer', customSlot) && !isLegacyDefaultPrompt('step1', customSlot)) {
    return customSlot;
  }

  if (builtinMatched) return cleanStr(builtinMatched.systemPrompt);
  return DEFAULT_WORLDBOOK_WRITER_PROMPT;
}

function resolveWriterLlmProfile(cfg = {}, profileIdOverride = '') {
  const profiles = Array.isArray(cfg?.llm?.profiles) ? cfg.llm.profiles : [];
  const targetId = cleanStr(profileIdOverride)
    || cleanStr(cfg?.llm?.slots?.writer)
    || cleanStr(cfg?.llm?.slots?.step1)
    || cleanStr(cfg?.llm?.activeProfileId)
    || 'tavern_host';

  if (targetId === 'tavern_host') {
    return {
      id: 'tavern_host',
      name: '跟随酒馆主接口',
      providerId: 'tavern_host',
      protocol: 'tavern',
    };
  }
  return profiles.find((p) => p.id === targetId) || {
    id: 'tavern_host',
    name: '跟随酒馆主接口',
    providerId: 'tavern_host',
    protocol: 'tavern',
  };
}

function normalizeWriterInput(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const bundle = p.cardBundle && typeof p.cardBundle === 'object' ? p.cardBundle : {};
  const baseInput = p.input && typeof p.input === 'object' ? p.input : {};

  const cardName = cleanStr(baseInput.cardName ?? bundle.cardName ?? p.cardName ?? '') || '未命名角色卡';
  const cardSlug = slugifyCardName(p.cardSlug || baseInput.cardSlug || bundle.cardSlug || cardName);

  return {
    cardName,
    cardSlug,
    description: String(baseInput.description ?? bundle.description ?? p.description ?? ''),
    personality: String(baseInput.personality ?? bundle.personality ?? p.personality ?? ''),
    scenario: String(baseInput.scenario ?? bundle.scenario ?? p.scenario ?? ''),
    first_mes: String(baseInput.first_mes ?? bundle.first_mes ?? p.first_mes ?? ''),
    userPersonaName: cleanStr(baseInput.userPersonaName ?? bundle.userName ?? p.userName ?? ''),
    userPersonaDesc: String(baseInput.userPersonaDesc ?? bundle.userPersona ?? p.userPersona ?? ''),
    worldbookEntries: Array.isArray(baseInput.worldbookEntries)
      ? baseInput.worldbookEntries
      : (Array.isArray(bundle.worldbookEntries)
        ? bundle.worldbookEntries
        : (Array.isArray(p.worldbookEntries) ? p.worldbookEntries : [])),
    recentMessages: Array.isArray(baseInput.recentMessages)
      ? baseInput.recentMessages
      : (Array.isArray(p.recentMessages) ? p.recentMessages : []),
    historyText: String(baseInput.historyText ?? p.historyText ?? ''),
  };
}

function formatRecentContextForWriter(recentMessages = [], historyText = '') {
  if (Array.isArray(recentMessages) && recentMessages.length > 0) {
    return recentMessages
      .slice(-8)
      .map((m, idx) => {
        const role = m?.is_user ? '玩家' : (m?.name || '角色');
        const text = String(m?.mes || m?.content || '').trim().slice(0, 700);
        return `[最近对话 #${idx + 1}] ${role}: ${text}`;
      })
      .join('\n\n');
  }
  return String(historyText || '').trim().slice(0, 3500);
}

function resolveTargetBook(params = {}, cfg = {}, userDirs) {
  const explicitId = cleanStr(params.bookId || params.targetBookId);
  if (explicitId) {
    const found = getWorldbook(userDirs, explicitId);
    if (found) return found;
  }
  const input = normalizeWriterInput(params);
  if (input.cardSlug || input.cardName) {
    const resolved = resolveWorldbooksForCard({
      cardSlug: input.cardSlug,
      cardName: input.cardName,
      cfg,
      userDirs,
    });
    if (resolved.primaryBook) return resolved.primaryBook;
  }
  return null;
}

function collectCoveredKeywordsFromBook(book) {
  if (!book || !Array.isArray(book.entries)) return [];
  const seen = new Set();
  const out = [];
  const pushKw = (raw) => {
    const s = cleanStr(raw);
    if (!s || s.length < 2) return;
    const low = s.toLowerCase();
    if (seen.has(low)) return;
    seen.add(low);
    out.push(s);
  };

  for (const ent of book.entries) {
    if (!ent || typeof ent !== 'object') continue;
    if (ent.kind === 'character') {
      pushKw(ent.name);
      for (const al of (Array.isArray(ent.aliases) ? ent.aliases : [])) pushKw(al);
    } else {
      pushKw(ent.title);
      for (const k of (Array.isArray(ent.keys) ? ent.keys : [])) pushKw(k);
    }
  }
  return out;
}

function formatExistingWorldbookInventory(book) {
  if (!book || !Array.isArray(book.entries)) return '';
  const entries = book.entries.filter((e) => e && typeof e === 'object');
  const worldEntries = entries.filter((e) => e.kind === 'lore' && e.category === 'world');
  const charEntries = entries.filter((e) => e.kind === 'character');
  const otherLoreEntries = entries.filter((e) => e.kind === 'lore' && e.category !== 'world');

  const lines = [];
  lines.push(`世界书名称: ${book.name || book.id}（当前共 ${entries.length} 条：角色 ${charEntries.length} 条、世界基调 ${worldEntries.length} 条、场所与专项词条 ${otherLoreEntries.length} 条）`);

  if (worldEntries.length > 0) {
    lines.push('\n[既有世界基调]');
    for (const w of worldEntries) {
      const lockTag = w.locked ? ' [已锁定-严禁重出]' : ' [可同名升级]';
      lines.push(`- ${w.title}${lockTag}`);
      if (w.contentStep2) lines.push(`  Step2中文: ${cleanStr(w.contentStep2).slice(0, 180)}`);
      if (w.contentStep3) lines.push(`  Step3英文: ${cleanStr(w.contentStep3).slice(0, 140)}`);
    }
  }

  const pe = book.playerEntry && typeof book.playerEntry === 'object' ? book.playerEntry : null;
  if (pe) {
    lines.push(`\n[既有玩家设定 player_entry]${pe.locked ? ' [已锁定-严禁重出]' : ''}`);
    if (pe.enabled) {
      lines.push(`- 已启用 | 名称: ${pe.name || 'User'} | 性别: ${pe.gender || 'other'} | 出镜偏好: ${pe.framePreference || 'auto'}`);
      if (pe.appearanceCn) lines.push(`  中文画像: ${cleanStr(pe.appearanceCn).slice(0, 120)}`);
      if (pe.dnaTags) lines.push(`  DNA: ${cleanStr(pe.dnaTags).slice(0, 140)}`);
    } else {
      lines.push('- 未启用（enabled: false）');
    }
  }

  if (charEntries.length > 0) {
    lines.push(`\n[既有角色档案 (${charEntries.length})]`);
    for (const c of charEntries) {
      const aliasStr = Array.isArray(c.aliases) && c.aliases.length > 0 ? ` (别名: ${c.aliases.join(' / ')})` : '';
      const lockTag = c.locked ? ' [已锁定-严禁重出]' : ' [可同名升级]';
      const outfits = Array.isArray(c.baseOutfits) ? c.baseOutfits : [];
      const outfitSummary = outfits.length > 0
        ? outfits.map((o) => `${o.label}(${o.rating || 'S'})`).join('、')
        : '（暂无）';
      lines.push(`- ${c.name}${aliasStr} [${c.gender || '未指定'}]${lockTag}`);
      if (c.appearanceCn) lines.push(`  四维画像: ${cleanStr(c.appearanceCn).slice(0, 120)}`);
      lines.push(`  DNA摘要: ${cleanStr(c.dnaTags).slice(0, 160) || '（空）'}`);
      lines.push(`  已有衣橱(${outfits.length}): ${outfitSummary}`);
      if (c.defaultUc) lines.push(`  默认UC: ${cleanStr(c.defaultUc).slice(0, 100)}`);
    }
  }

  if (otherLoreEntries.length > 0) {
    lines.push(`\n[既有场所与进阶词条 (${otherLoreEntries.length})]`);
    for (const l of otherLoreEntries) {
      const lockTag = l.locked ? ' [已锁定-严禁重出]' : ' [可同名升级]';
      const trig = l.triggerMode === 'constant'
        ? '常驻'
        : `keys: ${(l.keys || []).slice(0, 6).join(', ')}`;
      const extras = [
        Array.isArray(l.secondaryKeys) && l.secondaryKeys.length ? `次级: ${l.secondaryKeys.join(',')}` : '',
        l.mutexGroup ? `互斥: ${l.mutexGroup}` : '',
        l.ratingGate === 'rx_only' ? 'rx_only' : '',
      ].filter(Boolean).join(' | ');
      lines.push(`- [${l.category}] ${l.title}${lockTag} | ${trig}${extras ? ` | ${extras}` : ''}`);
    }
  }

  return lines.join('\n');
}

function buildWriterPromptPayload(params = {}, cfg = {}, userDirs = null) {
  const mode = normalizeWriterMode(params.mode);
  const input = normalizeWriterInput(params);
  const targetBook = userDirs ? resolveTargetBook(params, cfg, userDirs) : null;
  const bookId = cleanStr(params.bookId || params.targetBookId || targetBook?.id || '');
  const targetCharacterName = cleanStr(params.targetCharacterName || params.characterName || '');
  const targetEntryId = cleanStr(params.targetEntryId || params.entryId || '');
  const focusHint = cleanStr(params.focusHint ?? params.roundFocus ?? params.input?.focusHint ?? '');

  const hasExistingEntries = Boolean(targetBook && Array.isArray(targetBook.entries) && targetBook.entries.length > 0);
  const isIterativeRound = mode === 'full_skeleton' && hasExistingEntries;

  const baseSystemPrompt = resolveWriterSystemPrompt(cfg, params);
  const effectiveKnowledge = normalizeWriterKnowledgeConfig(
    params.writerKnowledge !== undefined ? params.writerKnowledge : cfg?.writerKnowledge,
  );
  const knowledgeBlock = compileWriterKnowledgeBlock(effectiveKnowledge);
  const systemPrompt = knowledgeBlock
    ? `${baseSystemPrompt}\n\n${knowledgeBlock}`
    : baseSystemPrompt;
  const coveredKeywords = isIterativeRound ? collectCoveredKeywordsFromBook(targetBook) : [];
  const worldbookSlice = prescreenWorldbookEntries(input.worldbookEntries || [], {
    maxEntries: 24,
    maxTotalChars: 12000,
    perEntryChars: 1500,
    coveredKeywords,
  });

  const sections = [];
  if (mode === 'incremental_chars') {
    const existingNames = (targetBook?.entries || [])
      .filter((e) => e.kind === 'character')
      .map((e) => [e.name, ...(e.aliases || [])].filter(Boolean).join(' / '))
      .filter(Boolean);
    sections.push([
      '【写作模式：增量补新角色 (incremental_chars)】',
      '请跳过以下世界书中已建档角色，仅从原卡设定与近期聊天上下文中提取尚未建档的新登场角色。',
      existingNames.length > 0
        ? `当前已有角色名单（请跳过勿重复输出）：${existingNames.join('；')}`
        : '当前已有角色名单：（空）',
      '只输出 JSON，重点填写 `characters` 与 `round_meta`（`world_entry`、`core_locations`、`lore_entries` 均留空 `[]` 或省略）。若无新角色请返回 `"characters": []`。',
    ].join('\n'));
  } else if (mode === 'refresh_single_char') {
    const existingChar = (targetBook?.entries || []).find((e) => (
      e.kind === 'character'
      && ((targetEntryId && e.id === targetEntryId)
        || (targetCharacterName && [e.name, ...(e.aliases || [])].some((n) => cleanStr(n).toLowerCase() === targetCharacterName.toLowerCase())))
    ));
    const finalTargetName = targetCharacterName || existingChar?.name || '目标角色';
    sections.push([
      '【写作模式：单角色独立刷新 (refresh_single_char)】',
      `请只提取并输出这 1 位目标角色「${finalTargetName}」的极精修档案（包含 name, aliases, gender, appearance_cn, dna_tags, base_outfits, default_uc）及 round_meta。`,
      '严禁输出其他角色、world_entry、core_locations 或 lore_entries（`characters` 数组只保留这 1 位目标角色）。',
      existingChar ? `该角色当前既有底稿参考：\n${JSON.stringify({
        name: existingChar.name,
        aliases: existingChar.aliases,
        gender: existingChar.gender,
        appearance_cn: existingChar.appearanceCn,
        dna_tags: existingChar.dnaTags,
        base_outfits: existingChar.baseOutfits,
        default_uc: existingChar.defaultUc,
      }, null, 2)}` : '',
    ].filter(Boolean).join('\n'));
  } else if (isIterativeRound) {
    sections.push([
      '【写作模式：多轮渐进补全与衣橱扩充 (full_skeleton · 第 2+ 轮增量精修)】',
      '1. 既有清单中标有 `[已锁定-严禁重出]` 的条目绝对跳过；已完备无须改动的老条目也不要重复输出（合并引擎会自动完整保留全部既有条目）。',
      '2. 若新轮换切片或近期聊天上下文补充了某既有未锁定角色的新情境服装或更精准外貌 DNA/UC，请用完全一致的 `name` 输出升级版，后端会自动原地无损升级并智能合并衣橱。',
      '3. 请仅从下方【本轮未覆盖原卡切片】、【近期聊天上下文】及【本轮玩家指定补充重点】中，补全尚未建档的次要/配角人物与各角色的多场合服装（`base_outfits[]` 或确有必要的纯换装 `lore_entries[category="outfit"]`）；`core_locations` 保持 `[]`，严禁提取临时地点、器具道具、光效、动作互动或生造铁律，并在 `round_meta` 中给出本轮摘要与下一轮建议补充方向。',
    ].join('\n'));
    sections.push(
      `【当前绘图世界书既有档案清单（请勿重复输出已锁定或无需改动项；薄弱项可同名升级，重点补全未覆盖角色与多套服装）】\n${formatExistingWorldbookInventory(targetBook)}`,
    );
  } else {
    sections.push([
      '【写作模式：第 1 轮全景建基 (full_skeleton · Round 1)】',
      '请仅建立宏观时代背景 `world_entry`（简明时代与防穿帮背景，`content_step3` 留空 `""`）、`player_entry`（无明确玩家外貌则 `enabled: false`）、登场角色 `characters[]`（纯净外貌 + 七槽 DNA + 2~5 套多场合纯粹服装 `base_outfits[]` + 靶向 UC）以及 `round_meta`。`core_locations` 固定留空 `[]`，`lore_entries` 默认留空 `[]`（仅确有必要独立换装时可输出极少数纯 `outfit` 词条），严禁输出临时地点、器具道具、光效、互动招式或生造铁律。',
    ].join('\n'));
  }

  if (focusHint) {
    sections.push(`【本轮玩家指定补充重点】\n${focusHint}`);
  }

  sections.push(`【角色卡名称】${input.cardName}`);
  if (input.description) sections.push(`【角色描述】\n${input.description.slice(0, 5500)}`);
  if (input.personality) sections.push(`【性格特征】\n${input.personality.slice(0, 2500)}`);
  if (input.scenario) {
    sections.push(`【初始场景参考（仅用于确认时代背景与登场角色穿搭，严禁将临时地点、景物、器具道具或当幕动作写入世界书）】\n${input.scenario.slice(0, 2000)}`);
  }
  if (input.first_mes && mode === 'full_skeleton') {
    sections.push(`【开场白参考（仅用于提取角色外貌与所穿服装，严禁将开场白中的临时地点、树木景物、器具道具或当幕动作写入世界书）】\n${input.first_mes.slice(0, 2200)}`);
  } else if (input.first_mes) {
    sections.push(`【开场白参考（仅用于提取角色外貌与所穿服装，严禁将开场白中的临时地点、树木景物、器具道具或当幕动作写入世界书）】\n${input.first_mes.slice(0, 1500)}`);
  }

  if (input.userPersonaName || input.userPersonaDesc) {
    sections.push(`【玩家 Persona 参考】\n名称: ${input.userPersonaName || 'User'}\n描述: ${input.userPersonaDesc.slice(0, 1200)}`);
  }

  if (worldbookSlice.length > 0) {
    const wbText = worldbookSlice
      .map((w, idx) => {
        const tag = isIterativeRound ? (w.uncovered ? '[未覆盖新切片] ' : '[既有相关补充] ') : '';
        return `#${idx + 1} ${tag}[${w.comment}]${w.keys ? ` (keys: ${w.keys})` : ''}\n${w.content}`;
      })
      .join('\n\n');
    const wbHeader = isIterativeRound ? '【本轮未覆盖原卡切片（优先轮换）】' : '【原卡世界书条目切片】';
    sections.push(`${wbHeader}\n${wbText}`);
  }

  const recentText = formatRecentContextForWriter(input.recentMessages, input.historyText);
  if (recentText) {
    const recentHeader = mode === 'full_skeleton'
      ? '【近期聊天上下文（仅用于识别新登场角色、最新外貌与所穿服装，严禁提取临时地点、器具道具或单幕动作）】'
      : '【近期聊天上下文（供提取新登场角色或最新衣着外貌变化）】';
    sections.push(`${recentHeader}\n${recentText}`);
  }

  const jailbreakOn = cfg?.llm?.jailbreakOn !== false;
  const jailbreakPrompt = resolveJailbreakPrompt(jailbreakOn, cfg?.llm?.jailbreakPrompt);
  const userPrompt = sections.filter(Boolean).join('\n\n');
  const messages = buildMessagesFromPromptSpec({
    systemPrompt,
    userPrompt,
    jailbreakOn,
    jailbreakPrompt,
  });

  return {
    mode,
    bookId,
    cardSlug: input.cardSlug,
    cardName: input.cardName,
    targetCharacterName,
    targetEntryId,
    focusHint,
    isIterativeRound,
    systemPrompt,
    userPrompt,
    writerKnowledge: effectiveKnowledge,
    jailbreakOn,
    jailbreakPrompt,
    messages,
  };
}

const DEFAULT_LORE_ORDER = {
  world: 290,
  rule: 180,
  play: 155,
  outfit: 145,
  location: 120,
  prop: 115,
};

function defaultOrderForCategory(category) {
  return DEFAULT_LORE_ORDER[cleanStr(category).toLowerCase()] ?? 110;
}

function normalizeWriterBaseOutfits(rawOutfits) {
  if (!Array.isArray(rawOutfits)) return [];
  return rawOutfits
    .filter((o) => o && typeof o === 'object')
    .map((o, oIdx) => ({
      label: cleanStr(o.label || o.name || `常服${oIdx + 1}`),
      sceneHint: cleanStr(o.sceneHint ?? o.scene_hint ?? o.scene ?? ''),
      tagsEn: cleanStr(o.tagsEn ?? o.tags_en ?? o.tags ?? o.prompt ?? ''),
      rating: normalizeRating(o.rating, 'S'),
    }))
    .filter((o) => o.label || o.tagsEn);
}

function mergeBaseOutfits(existingOutfits = [], incomingOutfits = []) {
  const merged = (Array.isArray(existingOutfits) ? existingOutfits : []).map((o) => ({
    label: cleanStr(o?.label || ''),
    sceneHint: cleanStr(o?.sceneHint ?? o?.scene_hint ?? ''),
    tagsEn: cleanStr(o?.tagsEn ?? o?.tags_en ?? ''),
    rating: normalizeRating(o?.rating, 'S'),
  })).filter((o) => o.label || o.tagsEn);

  const labelIndex = new Map();
  merged.forEach((o, i) => {
    const key = cleanStr(o.label).toLowerCase();
    if (key) labelIndex.set(key, i);
  });

  for (const inc of (Array.isArray(incomingOutfits) ? incomingOutfits : [])) {
    if (!inc || (!inc.label && !inc.tagsEn)) continue;
    const key = cleanStr(inc.label).toLowerCase();
    if (key && labelIndex.has(key)) {
      const idx = labelIndex.get(key);
      const prev = merged[idx];
      merged[idx] = {
        label: inc.label || prev.label,
        sceneHint: cleanStr(inc.sceneHint) || prev.sceneHint,
        tagsEn: cleanStr(inc.tagsEn) || prev.tagsEn,
        rating: inc.rating ? normalizeRating(inc.rating, prev.rating || 'S') : (prev.rating || 'S'),
      };
    } else {
      if (key) labelIndex.set(key, merged.length);
      merged.push({
        label: inc.label,
        sceneHint: inc.sceneHint || '',
        tagsEn: inc.tagsEn || '',
        rating: normalizeRating(inc.rating, 'S'),
      });
    }
  }
  return merged;
}

function mergeAliases(existingAliases = [], incomingAliases = [], primaryName = '') {
  const nameLow = cleanStr(primaryName).toLowerCase();
  const seen = new Set();
  const out = [];
  for (const raw of [...(Array.isArray(existingAliases) ? existingAliases : []), ...(Array.isArray(incomingAliases) ? incomingAliases : [])]) {
    const s = cleanStr(raw);
    const low = s.toLowerCase();
    if (!s || low === nameLow || seen.has(low)) continue;
    seen.add(low);
    out.push(s);
  }
  return out;
}

function writerCharToWorldbookEntry(rawChar, idx = 0, existingEntry = null, { mergeExisting = false } = {}) {
  const c = rawChar && typeof rawChar === 'object' ? rawChar : {};
  const name = cleanStr(c.name || existingEntry?.name || `角色${idx + 1}`);
  const rawOutfits = Array.isArray(c.base_outfits)
    ? c.base_outfits
    : (Array.isArray(c.baseOutfits) ? c.baseOutfits : (Array.isArray(c.outfits) ? c.outfits : []));
  const parsedOutfits = normalizeWriterBaseOutfits(rawOutfits);
  const baseOutfits = mergeExisting && existingEntry
    ? mergeBaseOutfits(existingEntry.baseOutfits || [], parsedOutfits)
    : (parsedOutfits.length > 0 ? parsedOutfits : (existingEntry?.baseOutfits || []));

  const incomingAliases = Array.isArray(c.aliases) ? c.aliases : [];
  const aliases = mergeExisting && existingEntry
    ? mergeAliases(existingEntry.aliases || [], incomingAliases, name)
    : (incomingAliases.length > 0 ? incomingAliases : (existingEntry?.aliases || []));

  const genderRaw = cleanStr(c.gender !== undefined ? c.gender : '') || (existingEntry?.gender || '');
  const gender = genderRaw ? normalizeGender(genderRaw, '') : '';

  const incomingAppearance = cleanStr(c.appearance_cn ?? c.appearanceCn ?? c.style_archetype ?? '');
  const incomingDna = cleanStr(c.dna_tags ?? c.dnaTags ?? c.dna ?? '');
  const incomingUc = cleanStr(c.default_uc ?? c.defaultUc ?? '');

  return normalizeWorldbookEntry({
    id: existingEntry?.id || `char_${sanitizeBookId(name, 'c')}_${idx + 1}`,
    kind: 'character',
    title: name,
    enabled: existingEntry ? existingEntry.enabled : true,
    locked: existingEntry ? Boolean(existingEntry.locked) : false,
    source: existingEntry?.source || 'ai_skeleton',
    order: existingEntry?.order ?? 200,
    name,
    aliases,
    gender,
    triggerMode: existingEntry?.triggerMode || 'character_present',
    appearanceCn: incomingAppearance || (existingEntry?.appearanceCn || ''),
    dnaTags: incomingDna || (existingEntry?.dnaTags || ''),
    baseOutfits,
    defaultUc: incomingUc || (existingEntry?.defaultUc || ''),
  }, idx, existingEntry);
}

function writerWorldToLoreEntry(worldEntry, existingEntry = null) {
  const we = worldEntry && typeof worldEntry === 'object' ? worldEntry : null;
  if (!we) return null;
  const c2 = cleanStr(we.content_step2 ?? we.contentStep2 ?? '');
  const c3Input = cleanStr(we.content_step3 ?? we.contentStep3 ?? '');
  if (!c2 && !c3Input) return null;
  const mergedC2 = c2 || (existingEntry?.contentStep2 || '') || c3Input;
  const hasOrder = we.order !== undefined && we.order !== null && String(we.order).trim() !== '';
  const order = hasOrder && Number.isFinite(Number(we.order)) ? Math.round(Number(we.order)) : (existingEntry?.order ?? 300);
  const protectedTags = we.protected_tags !== undefined
    ? we.protected_tags
    : (we.protectedTags !== undefined ? we.protectedTags : (existingEntry?.protectedTags || ''));
  const stripUcTags = we.strip_uc_tags !== undefined
    ? we.strip_uc_tags
    : (we.stripUcTags !== undefined ? we.stripUcTags : (existingEntry?.stripUcTags || ''));
  const injectStep2 = we.inject_step2 !== undefined
    ? Boolean(we.inject_step2)
    : (we.injectStep2 !== undefined ? Boolean(we.injectStep2) : Boolean(mergedC2));
  const explicitInjectStep3 = we.inject_step3 !== undefined
    ? Boolean(we.inject_step3)
    : (we.injectStep3 !== undefined ? Boolean(we.injectStep3) : false);
  const injectStep3 = explicitInjectStep3 === true;
  const mergedC3 = injectStep3 ? (c3Input || (existingEntry?.contentStep3 || '')) : '';

  return normalizeWorldbookEntry({
    id: existingEntry?.id || 'lore_world_tone',
    kind: 'lore',
    title: cleanStr(we.title || existingEntry?.title || '世界时空与环境基调'),
    category: 'world',
    enabled: existingEntry ? existingEntry.enabled : true,
    locked: existingEntry ? Boolean(existingEntry.locked) : false,
    source: existingEntry?.source || 'ai_skeleton',
    order,
    triggerMode: 'constant',
    keys: [],
    secondaryKeys: [],
    excludeKeys: [],
    ratingGate: 'all',
    mutexGroup: '',
    injectStep2,
    injectStep3,
    contentStep2: mergedC2,
    contentStep3: mergedC3,
    protectedTags,
    stripUcTags,
  }, 0, existingEntry);
}

function writerLoreToWorldbookEntry(rawLore, idx = 0, existingEntry = null) {
  const l = rawLore && typeof rawLore === 'object' ? rawLore : null;
  if (!l) return null;

  const c2 = cleanStr(l.content_step2 ?? l.contentStep2 ?? '');
  const c3 = cleanStr(l.content_step3 ?? l.contentStep3 ?? '');
  if (!c2 && !c3) return null;

  const validCats = new Set(['world', 'location', 'outfit', 'prop', 'play', 'rule']);
  const rawCat = cleanStr(l.category || existingEntry?.category || 'rule').toLowerCase();
  const category = validCats.has(rawCat) ? rawCat : (existingEntry?.category || 'rule');
  const title = cleanStr(l.title || l.name || l.comment || existingEntry?.title || `词条 ${idx + 1}`);

  const rawTrigger = cleanStr(l.trigger_mode ?? l.triggerMode ?? '').toLowerCase();
  const rawKeys = l.keys !== undefined ? l.keys : l.key;
  const hasExplicitKeys = Array.isArray(rawKeys) ? rawKeys.some((k) => cleanStr(k)) : Boolean(cleanStr(rawKeys));

  let triggerMode;
  if (rawTrigger === 'constant' || rawTrigger === 'keyword') {
    triggerMode = rawTrigger;
  } else if (existingEntry?.triggerMode) {
    triggerMode = existingEntry.triggerMode;
  } else if ((category === 'world' || category === 'rule') && !hasExplicitKeys) {
    triggerMode = 'constant';
  } else {
    triggerMode = 'keyword';
  }

  let keys = hasExplicitKeys ? rawKeys : (existingEntry?.keys || []);
  if (triggerMode === 'keyword' && (!keys || (Array.isArray(keys) && keys.length === 0))) {
    keys = [title];
  }

  const rawSecondary = l.secondary_keys !== undefined ? l.secondary_keys : (l.secondaryKeys !== undefined ? l.secondaryKeys : l.keysecondary);
  const rawExclude = l.exclude_keys !== undefined ? l.exclude_keys : l.excludeKeys;
  const rawRatingGate = cleanStr(l.rating_gate ?? l.ratingGate ?? '').toLowerCase();
  const ratingGate = rawRatingGate === 'rx_only'
    ? 'rx_only'
    : (rawRatingGate === 'all' ? 'all' : (existingEntry?.ratingGate || 'all'));

  const hasMutexField = l.mutex_group !== undefined || l.mutexGroup !== undefined;
  const mutexGroup = hasMutexField
    ? cleanStr(l.mutex_group ?? l.mutexGroup ?? '')
    : (existingEntry?.mutexGroup || (category === 'location' ? 'scene_location' : ''));

  const hasOrder = l.order !== undefined && l.order !== null && String(l.order).trim() !== '';
  const order = hasOrder && Number.isFinite(Number(l.order))
    ? Math.round(Number(l.order))
    : (existingEntry?.order ?? defaultOrderForCategory(category));

  const mergedC2 = c2 || (existingEntry?.contentStep2 || '');
  const mergedC3 = c3 || (existingEntry?.contentStep3 || '');

  const injectStep2 = l.inject_step2 !== undefined
    ? Boolean(l.inject_step2)
    : (l.injectStep2 !== undefined ? Boolean(l.injectStep2) : Boolean(mergedC2));
  const injectStep3 = l.inject_step3 !== undefined
    ? Boolean(l.inject_step3)
    : (l.injectStep3 !== undefined ? Boolean(l.injectStep3) : Boolean(mergedC3));

  const rawProtected = l.protected_tags !== undefined ? l.protected_tags : l.protectedTags;
  const rawStripUc = l.strip_uc_tags !== undefined ? l.strip_uc_tags : l.stripUcTags;

  return normalizeWorldbookEntry({
    id: cleanStr(existingEntry?.id || l.id || `lore_${category}_${idx + 1}_${sanitizeBookId(title, 'l')}`),
    kind: 'lore',
    title,
    category,
    enabled: existingEntry ? existingEntry.enabled : (l.enabled !== undefined ? Boolean(l.enabled) : true),
    locked: existingEntry ? Boolean(existingEntry.locked) : false,
    source: existingEntry?.source || 'ai_skeleton',
    order,
    triggerMode,
    keys: triggerMode === 'constant' ? [] : keys,
    secondaryKeys: rawSecondary !== undefined ? rawSecondary : (existingEntry?.secondaryKeys || []),
    excludeKeys: rawExclude !== undefined ? rawExclude : (existingEntry?.excludeKeys || []),
    ratingGate,
    mutexGroup,
    injectStep2,
    injectStep3,
    contentStep2: mergedC2,
    contentStep3: mergedC3,
    protectedTags: rawProtected !== undefined ? rawProtected : (existingEntry?.protectedTags || ''),
    stripUcTags: rawStripUc !== undefined ? rawStripUc : (existingEntry?.stripUcTags || ''),
  }, idx, existingEntry);
}

function writerLocationToLoreEntry(loc, idx = 0, existingEntry = null) {
  const l = loc && typeof loc === 'object' ? loc : null;
  if (!l) return null;
  const title = cleanStr(l.title || l.name || existingEntry?.title || `核心场所 ${idx + 1}`);
  const enriched = Object.assign({}, l, {
    title,
    category: 'location',
    trigger_mode: l.trigger_mode ?? l.triggerMode ?? 'keyword',
    order: l.order !== undefined ? l.order : (existingEntry?.order ?? 120),
    mutex_group: (l.mutex_group !== undefined || l.mutexGroup !== undefined)
      ? (l.mutex_group ?? l.mutexGroup)
      : (existingEntry?.mutexGroup ?? 'scene_location'),
    id: existingEntry?.id || l.id || `lore_loc_${idx + 1}_${sanitizeBookId(title, 'loc')}`,
  });
  return writerLoreToWorldbookEntry(enriched, idx, existingEntry);
}

function findMatchingLoreIndex(entries, cand, explicitId = '') {
  if (!Array.isArray(entries) || !cand) return -1;
  const idClean = cleanStr(explicitId);
  if (idClean) {
    const byId = entries.findIndex((e) => e && e.kind === 'lore' && e.id === idClean);
    if (byId !== -1) return byId;
  }

  const candTitleLow = cleanStr(cand.title).toLowerCase();

  if (cand.category === 'world' && cand.triggerMode === 'constant') {
    const byWorldId = entries.findIndex((e) => e && e.kind === 'lore' && e.id === 'lore_world_tone');
    if (cand.id === 'lore_world_tone' && byWorldId !== -1) return byWorldId;
    const byWorldTitle = entries.findIndex((e) => (
      e && e.kind === 'lore' && e.category === 'world' && cleanStr(e.title).toLowerCase() === candTitleLow
    ));
    if (byWorldTitle !== -1) return byWorldTitle;
    if (cand.id === 'lore_world_tone') {
      const anyConstWorld = entries.findIndex((e) => e && e.kind === 'lore' && e.category === 'world' && e.triggerMode === 'constant');
      if (anyConstWorld !== -1) return anyConstWorld;
    }
    return -1;
  }

  const byCatAndTitle = entries.findIndex((e) => (
    e && e.kind === 'lore' && e.category === cand.category && cleanStr(e.title).toLowerCase() === candTitleLow
  ));
  if (byCatAndTitle !== -1) return byCatAndTitle;

  return entries.findIndex((e) => (
    e && e.kind === 'lore' && cleanStr(e.title).toLowerCase() === candTitleLow
  ));
}

function extractParsedPlayerEntry(parsed) {
  const raw = (parsed?.player_entry && typeof parsed.player_entry === 'object')
    ? parsed.player_entry
    : ((parsed?.playerEntry && typeof parsed.playerEntry === 'object') ? parsed.playerEntry : null);
  if (!raw) return null;
  const name = cleanStr(raw.name || '');
  const appearanceCn = cleanStr(raw.appearance_cn ?? raw.appearanceCn ?? '');
  const dnaTags = cleanStr(raw.dna_tags ?? raw.dnaTags ?? raw.dna ?? '');
  const genderRaw = cleanStr(raw.gender || 'other');
  const gender = genderRaw ? normalizeGender(genderRaw, 'other') : 'other';
  const framePreference = cleanStr(raw.frame_preference ?? raw.framePreference ?? raw.default_mode ?? 'auto') || 'auto';
  const enabled = raw.enabled !== undefined
    ? Boolean(raw.enabled)
    : Boolean(name || dnaTags || appearanceCn);
  return {
    enabled,
    locked: Boolean(raw.locked),
    name,
    gender,
    framePreference,
    appearanceCn,
    dnaTags,
  };
}

function extractRoundMeta(parsed) {
  const raw = (parsed?.round_meta && typeof parsed.round_meta === 'object')
    ? parsed.round_meta
    : ((parsed?.roundMeta && typeof parsed.roundMeta === 'object') ? parsed.roundMeta : {});
  return {
    roundSummary: cleanStr(raw.round_summary ?? raw.roundSummary ?? ''),
    nextRoundFocus: cleanStr(raw.next_round_focus ?? raw.nextRoundFocus ?? ''),
  };
}

function characterNameSet(entry) {
  return new Set(
    [entry?.name, ...(Array.isArray(entry?.aliases) ? entry.aliases : [])]
      .map((s) => cleanStr(s).toLowerCase())
      .filter(Boolean),
  );
}

function isSameCharacterEntry(entryA, entryB) {
  const setA = characterNameSet(entryA);
  const setB = characterNameSet(entryB);
  for (const n of setB) {
    if (setA.has(n)) return true;
  }
  return false;
}

function assertNotAborted(signal) {
  if (signal?.aborted) {
    const err = new Error(signal.reason?.message || '绘图世界书生成已中止');
    err.statusCode = 499;
    err.code = 'ERR_ABORTED';
    throw err;
  }
}

function inspectJsonTruncation(rawOutput) {
  if (typeof rawOutput !== 'string') {
    return { truncated: false, unclosedDepth: 0, endedInString: false };
  }
  const stripped = stripCodeFences(stripThinkBlocks(rawOutput));
  const objIdx = stripped.indexOf('{');
  const arrIdx = stripped.indexOf('[');
  let start = -1;
  if (objIdx !== -1 && (arrIdx === -1 || objIdx < arrIdx)) start = objIdx;
  else if (arrIdx !== -1) start = arrIdx;
  if (start === -1) return { truncated: false, unclosedDepth: 0, endedInString: false };

  const stack = [];
  let inString = false;
  let quoteChar = '"';
  let escaped = false;
  for (let i = start; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quoteChar) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '“' || ch === '‘') {
      inString = true;
      quoteChar = ch === '“' ? '”' : (ch === '‘' ? '’' : ch);
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0) {
          return { truncated: false, unclosedDepth: 0, endedInString: false };
        }
      }
    }
  }
  return {
    truncated: inString || stack.length > 0,
    unclosedDepth: stack.length,
    endedInString: inString,
  };
}

function hasIncompleteWriterCharacter(rawChars = []) {
  return rawChars.some((c) => {
    if (!c || typeof c !== 'object') return false;
    const name = cleanStr(c.name);
    const dna = cleanStr(c.dna_tags ?? c.dnaTags ?? c.dna);
    const app = cleanStr(c.appearance_cn ?? c.appearanceCn ?? c.style_archetype);
    const outfits = c.base_outfits ?? c.baseOutfits ?? c.outfits;
    const hasOutfit = Array.isArray(outfits) && outfits.length > 0;
    return !name || (!dna && !app && !hasOutfit);
  });
}

const DEFAULT_BLOCKED_LORE_CATEGORIES = new Set(['location', 'prop', 'play', 'rule']);
const VALID_LORE_CATEGORIES = new Set(['world', 'location', 'outfit', 'prop', 'play', 'rule']);

function parseFocusHintAllowedCategories(focusHint = '') {
  const hint = cleanStr(focusHint);
  if (!hint) return new Set();
  const allowed = new Set();
  if (/(?:地点|场所|场景|location)/i.test(hint)) allowed.add('location');
  if (/(?:道具|器具|器物|物品|武器|法器|信物|光效|特效|prop)/i.test(hint)) allowed.add('prop');
  if (/(?:互动|交互|招式|构图|动作|play)/i.test(hint)) allowed.add('play');
  if (/(?:规则|铁律|法则|rule)/i.test(hint)) allowed.add('rule');
  return allowed;
}

function extractParsedLoreEntries(parsed, focusHint = '') {
  const rawLocs = Array.isArray(parsed?.core_locations)
    ? parsed.core_locations
    : (Array.isArray(parsed?.coreLocations) ? parsed.coreLocations : []);
  const rawLores = Array.isArray(parsed?.lore_entries)
    ? parsed.lore_entries
    : (Array.isArray(parsed?.loreEntries) ? parsed.loreEntries : []);
  const allowedExtraCategories = parseFocusHintAllowedCategories(focusHint);

  const out = [];
  if (allowedExtraCategories.has('location')) {
    for (let idx = 0; idx < rawLocs.length; idx += 1) {
      out.push({ raw: rawLocs[idx], kind: 'location', idx });
    }
  }
  for (let idx = 0; idx < rawLores.length; idx += 1) {
    const raw = rawLores[idx];
    if (!raw || typeof raw !== 'object') continue;
    const rawCat = cleanStr(raw.category || 'rule').toLowerCase();
    const normCat = VALID_LORE_CATEGORIES.has(rawCat) ? rawCat : 'rule';
    if (DEFAULT_BLOCKED_LORE_CATEGORIES.has(normCat) && !allowedExtraCategories.has(normCat)) {
      continue;
    }
    out.push({ raw, kind: 'lore', idx });
  }
  return out;
}

async function parseWriterOutputAndSave({
  rawOutput,
  mode: rawMode,
  bookId: rawBookId,
  cardSlug: rawCardSlug,
  cardName: rawCardName,
  bindCardSlug = '',
  bindCardName = '',
  cardBundle = null,
  targetCharacterName = '',
  targetEntryId = '',
  focusHint = '',
  bindCard = true,
  expectedBookId = '',
  signal = null,
  input = {},
  userDirs,
  cfg = {},
} = {}) {
  assertNotAborted(signal);
  const mode = normalizeWriterMode(rawMode);
  const parsed = parseLooseJson(rawOutput);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('书写器返回内容无法解析为合法 JSON 对象');
  }

  const rawChars = Array.isArray(parsed.characters) ? parsed.characters : [];
  const trunc = inspectJsonTruncation(rawOutput);
  if (
    trunc.endedInString
    || trunc.unclosedDepth >= 2
    || (trunc.truncated && (hasIncompleteWriterCharacter(rawChars) || (mode === 'refresh_single_char' && rawChars.length === 0)))
  ) {
    throw Object.assign(
      new Error('模型输出被截断（JSON 结构未闭合或角色关键字段残缺），已拒绝落盘以防损坏世界书，请重试或调大 maxTokens'),
      { statusCode: 422, code: 'ERR_TRUNCATED_OUTPUT' },
    );
  }

  const bundle = cardBundle && typeof cardBundle === 'object' ? cardBundle : {};
  const cardName = cleanStr(rawCardName || bindCardName || input.cardName || bundle.cardName || parsed.book_name || '通用角色卡');
  const cardSlug = slugifyCardName(rawCardSlug || bindCardSlug || input.cardSlug || bundle.cardSlug || cardName);

  const cleanExpectedId = cleanStr(expectedBookId);
  if (cleanExpectedId && !fs.existsSync(getWorldbookFilePath(userDirs, cleanExpectedId))) {
    throw Object.assign(
      new Error(`目标绘图世界书「${cleanExpectedId}」在写书期间已被删除，已中止落盘以防复活旧书`),
      { statusCode: 409, code: 'ERR_WORLDBOOK_DELETED_DURING_WRITE' },
    );
  }

  let existingBook = null;
  let resolvedMatchReason = 'none';
  if (cleanStr(rawBookId)) {
    existingBook = getWorldbook(userDirs, rawBookId);
  }
  if (!existingBook && cardSlug) {
    const resolved = resolveWorldbooksForCard({ cardSlug, cardName, cfg, userDirs });
    resolvedMatchReason = resolved.matchReason;
    if (resolved.primaryBook) existingBook = resolved.primaryBook;
  }

  const effectiveFocusHint = cleanStr(focusHint || input?.focusHint || '');
  const loreInputsAll = extractParsedLoreEntries(parsed, effectiveFocusHint);
  const parsedPlayer = extractParsedPlayerEntry(parsed);
  const parsedRecChain = cleanStr(parsed.recommended_chain_id ?? parsed.recommendedChainId ?? parsed.recommended_chain ?? '');
  const { roundSummary, nextRoundFocus } = extractRoundMeta(parsed);

  let nextBookObj;
  let addedEntries = [];
  let updatedEntries = [];
  let saveOptions = {};

  if (mode === 'refresh_single_char') {
    if (!existingBook) {
      throw new Error('单角色独立刷新模式需要目标绘图世界书');
    }
    const cloned = deepClone(existingBook);
    const targetLow = cleanStr(targetCharacterName).toLowerCase();
    const targetIdx = cloned.entries.findIndex((e) => (
      e.kind === 'character'
      && ((targetEntryId && e.id === targetEntryId)
        || (targetLow && characterNameSet(e).has(targetLow)))
    ));
    const targetEntry = targetIdx !== -1 ? cloned.entries[targetIdx] : null;
    if (targetEntry?.locked === true) {
      throw Object.assign(
        new Error('该角色条目已锁定，请先解锁后再刷新'),
        { statusCode: 409, code: 'ERR_CHARACTER_LOCKED' },
      );
    }

    const expectedNames = new Set();
    if (targetLow) expectedNames.add(targetLow);
    if (targetEntry) {
      for (const n of characterNameSet(targetEntry)) expectedNames.add(n);
    }

    const validRawChars = rawChars.filter((c) => c && typeof c === 'object');
    let chosenChar = null;
    if (expectedNames.size > 0) {
      chosenChar = validRawChars.find((c) => {
        const names = [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])]
          .map((n) => cleanStr(n).toLowerCase())
          .filter(Boolean);
        return names.some((n) => expectedNames.has(n));
      }) || null;
    } else if (validRawChars.length === 1) {
      chosenChar = validRawChars[0];
    }

    if (!chosenChar) {
      const targetLabel = targetEntry?.name || targetCharacterName || '目标角色';
      throw Object.assign(
        new Error(`模型未返回目标角色「${targetLabel}」的刷新数据，已中止覆写以保护原档案`),
        { statusCode: 422, code: 'ERR_REFRESH_TARGET_MISMATCH' },
      );
    }

    if (targetIdx !== -1) {
      const lockedName = cloned.entries[targetIdx].name;
      const updated = writerCharToWorldbookEntry(
        Object.assign({}, chosenChar, { name: lockedName }),
        targetIdx,
        cloned.entries[targetIdx],
        { mergeExisting: true },
      );
      // 锁定原 id、规范角色名、locked、order、triggerMode，智能合并衣橱与别名
      updated.id = cloned.entries[targetIdx].id;
      updated.name = lockedName;
      updated.title = cloned.entries[targetIdx].title || lockedName;
      updated.locked = Boolean(cloned.entries[targetIdx].locked);
      updated.order = cloned.entries[targetIdx].order;
      updated.triggerMode = cloned.entries[targetIdx].triggerMode;
      cloned.entries[targetIdx] = updated;
      updatedEntries = [updated];
    } else {
      const created = writerCharToWorldbookEntry(chosenChar, cloned.entries.length, null);
      cloned.entries.push(created);
      addedEntries = [created];
    }
    nextBookObj = cloned;
  } else if (mode === 'incremental_chars') {
    const isCreatingNew = !existingBook;
    if (isCreatingNew && (!cleanStr(rawBookId) || resolvedMatchReason === 'unbound_explicit')) {
      saveOptions = { createOnly: true, autoRenameOnConflict: true };
    }
    const baseBook = existingBook
      ? deepClone(existingBook)
      : normalizeWorldbook({
        id: sanitizeBookId(rawBookId || `wb_${cardSlug}`),
        name: cleanStr(parsed.book_name || `${cardName} · 绘图世界书`),
        boundCards: (bindCard !== false && cardSlug) ? [cardSlug] : [],
        cardAliases: cardName && cardName !== cardSlug ? [cardName] : [],
        entries: [],
      });

    const existingCharEntries = baseBook.entries.filter((e) => e.kind === 'character');
    for (let i = 0; i < rawChars.length; i += 1) {
      const rc = rawChars[i];
      if (!rc || typeof rc !== 'object' || !cleanStr(rc.name)) continue;
      const cand = writerCharToWorldbookEntry(rc, baseBook.entries.length + i, null);
      const duplicate = existingCharEntries.some((ex) => isSameCharacterEntry(ex, cand));
      if (duplicate) continue;
      baseBook.entries.push(cand);
      existingCharEntries.push(cand);
      addedEntries.push(cand);
    }
    nextBookObj = baseBook;
  } else {
    // full_skeleton：非破坏性多轮 Upsert 合并（绝不清空既有 ai_skeleton 条目；locked 绝对保护）
    const validRawChars = rawChars.filter((c) => c && typeof c === 'object' && cleanStr(c.name));
    const loreInputs = loreInputsAll;

    if (existingBook) {
      const cloned = deepClone(existingBook);
      const finalEntries = Array.isArray(cloned.entries) ? cloned.entries : [];

      // 1. world_entry Upsert
      if (parsed.world_entry && typeof parsed.world_entry === 'object') {
        const probeWorld = writerWorldToLoreEntry(parsed.world_entry, null);
        if (probeWorld) {
          const wIdx = findMatchingLoreIndex(finalEntries, probeWorld, 'lore_world_tone');
          if (wIdx !== -1) {
            if (!finalEntries[wIdx].locked) {
              const upgraded = writerWorldToLoreEntry(parsed.world_entry, finalEntries[wIdx]);
              if (upgraded) {
                finalEntries[wIdx] = upgraded;
                updatedEntries.push(upgraded);
              }
            }
          } else {
            finalEntries.push(probeWorld);
            addedEntries.push(probeWorld);
          }
        }
      }

      // 2. characters Upsert（同名/同别名原地无损升级并合并衣橱，locked 绝对跳过）
      for (let i = 0; i < validRawChars.length; i += 1) {
        const rc = validRawChars[i];
        const probeChar = writerCharToWorldbookEntry(rc, finalEntries.length + i, null);
        const cIdx = finalEntries.findIndex((e) => e && e.kind === 'character' && isSameCharacterEntry(e, probeChar));
        if (cIdx !== -1) {
          if (!finalEntries[cIdx].locked) {
            const upgraded = writerCharToWorldbookEntry(rc, cIdx, finalEntries[cIdx], { mergeExisting: true });
            finalEntries[cIdx] = upgraded;
            updatedEntries.push(upgraded);
          }
        } else {
          finalEntries.push(probeChar);
          addedEntries.push(probeChar);
        }
      }

      // 3. core_locations + lore_entries Upsert（同 id 或同标题原地升级，locked 绝对跳过）
      for (let i = 0; i < loreInputs.length; i += 1) {
        const item = loreInputs[i];
        const probeLore = item.kind === 'location'
          ? writerLocationToLoreEntry(item.raw, finalEntries.length + i, null)
          : writerLoreToWorldbookEntry(item.raw, finalEntries.length + i, null);
        if (!probeLore) continue;

        const lIdx = findMatchingLoreIndex(finalEntries, probeLore, item.raw?.id || '');
        if (lIdx !== -1) {
          if (!finalEntries[lIdx].locked) {
            const upgraded = item.kind === 'location'
              ? writerLocationToLoreEntry(item.raw, lIdx, finalEntries[lIdx])
              : writerLoreToWorldbookEntry(item.raw, lIdx, finalEntries[lIdx]);
            if (upgraded) {
              finalEntries[lIdx] = upgraded;
              updatedEntries.push(upgraded);
            }
          }
        } else {
          finalEntries.push(probeLore);
          addedEntries.push(probeLore);
        }
      }

      // 4. playerEntry：仅当既有书未锁定且未人工开启/填写时应用 AI 解析结果
      const existingPe = cloned.playerEntry && typeof cloned.playerEntry === 'object' ? cloned.playerEntry : {};
      const existingPlayerLocked = existingPe.locked === true;
      const existingHasManualPlayer = Boolean(
        existingPe.enabled
        && (cleanStr(existingPe.dnaTags)
          || cleanStr(existingPe.appearanceCn)
          || cleanStr(existingPe.name)
          || existingPe.framePreference === 'hidden'),
      );
      if (!existingPlayerLocked && !existingHasManualPlayer && parsedPlayer && (parsedPlayer.enabled || parsedPlayer.name || parsedPlayer.dnaTags || parsedPlayer.appearanceCn)) {
        cloned.playerEntry = Object.assign({}, parsedPlayer, { locked: false });
      }

      if (!cleanStr(cloned.recommendedChainId) && parsedRecChain) {
        cloned.recommendedChainId = parsedRecChain;
      }

      cloned.entries = finalEntries;
      if (bindCard !== false && cardSlug && !cloned.boundCards.includes(cardSlug)) {
        cloned.boundCards.push(cardSlug);
      }
      nextBookObj = cloned;
    } else {
      if (!cleanStr(rawBookId) || resolvedMatchReason === 'unbound_explicit') {
        saveOptions = { createOnly: true, autoRenameOnConflict: true };
      }
      const initialEntries = [];
      const generatedWorld = writerWorldToLoreEntry(parsed.world_entry, null);
      if (generatedWorld) initialEntries.push(generatedWorld);

      for (let i = 0; i < validRawChars.length; i += 1) {
        const rc = validRawChars[i];
        const cand = writerCharToWorldbookEntry(rc, i, null);
        const dupIdx = initialEntries.findIndex((e) => e.kind === 'character' && isSameCharacterEntry(e, cand));
        if (dupIdx !== -1) {
          initialEntries[dupIdx] = writerCharToWorldbookEntry(rc, dupIdx, initialEntries[dupIdx], { mergeExisting: true });
        } else {
          initialEntries.push(cand);
        }
      }

      for (let i = 0; i < loreInputs.length; i += 1) {
        const item = loreInputs[i];
        const cand = item.kind === 'location'
          ? writerLocationToLoreEntry(item.raw, i, null)
          : writerLoreToWorldbookEntry(item.raw, i, null);
        if (!cand) continue;
        const dupIdx = findMatchingLoreIndex(initialEntries, cand, item.raw?.id || '');
        if (dupIdx !== -1) {
          const upgraded = item.kind === 'location'
            ? writerLocationToLoreEntry(item.raw, dupIdx, initialEntries[dupIdx])
            : writerLoreToWorldbookEntry(item.raw, dupIdx, initialEntries[dupIdx]);
          if (upgraded) initialEntries[dupIdx] = upgraded;
        } else {
          initialEntries.push(cand);
        }
      }

      let playerEntry;
      if (parsedPlayer) {
        playerEntry = parsedPlayer;
      } else {
        const pName = cleanStr(input.userPersonaName || bundle.userName || '');
        const pDesc = cleanStr(input.userPersonaDesc || bundle.userPersona || '');
        playerEntry = {
          enabled: Boolean(pName),
          locked: false,
          name: pName,
          gender: 'other',
          framePreference: 'auto',
          appearanceCn: pDesc.slice(0, 300),
          dnaTags: '',
        };
      }

      addedEntries = [...initialEntries];
      nextBookObj = {
        id: sanitizeBookId(rawBookId || `wb_${cardSlug}`),
        name: cleanStr(parsed.book_name || `${cardName} · 绘图世界书`),
        description: '',
        boundCards: (bindCard !== false && cardSlug) ? [cardSlug] : [],
        cardAliases: cardName && cardName !== cardSlug ? [cardName] : [],
        isGlobal: false,
        recommendedChainId: parsedRecChain,
        maxTriggeredEntries: 8,
        playerEntry,
        entries: initialEntries,
      };
    }
  }

  assertNotAborted(signal);
  if (existingBook && !fs.existsSync(getWorldbookFilePath(userDirs, existingBook.id))) {
    throw Object.assign(
      new Error(`目标绘图世界书「${existingBook.id}」在写书期间已被删除，已中止落盘以防复活旧书`),
      { statusCode: 409, code: 'ERR_WORLDBOOK_DELETED_DURING_WRITE' },
    );
  }

  const savedBook = await saveWorldbook(userDirs, nextBookObj, saveOptions);

  if (bindCard !== false && cardSlug && userDirs?.cineframeDir) {
    const { saveUserConfig } = require('./orchestrator');
    await saveUserConfig(userDirs, (latestCfg) => {
      if (latestCfg?._degraded) return {};
      const nextMap = Object.assign({}, latestCfg?.cardWorldbookMap || {});
      if (nextMap[cardSlug] === savedBook.id) return {};
      nextMap[cardSlug] = savedBook.id;
      return { cardWorldbookMap: nextMap };
    }, { autoWrite: true });
  }

  return {
    ok: true,
    mode,
    worldbook: savedBook,
    book: savedBook,
    summary: summarizeWorldbook(savedBook),
    addedCount: addedEntries.length,
    updatedCount: updatedEntries.length,
    addedEntries,
    updatedEntries,
    roundSummary,
    nextRoundFocus,
    roundMeta: {
      roundSummary,
      nextRoundFocus,
    },
  };
}

async function runWorldbookWriter(params = {}, userDirs, cfgOverride = null) {
  assertNotAborted(params.signal);

  const cfgPath = path.join(userDirs.cineframeDir, 'config.json');
  let cfg = cfgOverride ? normalizeConfig(cfgOverride) : null;
  if (!cfg) {
    if (fs.existsSync(cfgPath)) {
      try {
        cfg = normalizeConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
      } catch {
        cfg = normalizeConfig({});
      }
    } else {
      cfg = normalizeConfig({});
    }
  }

  const profile = resolveWriterLlmProfile(cfg, params.profileId);
  const promptSpec = buildWriterPromptPayload(params, cfg, userDirs);
  const preTargetBook = userDirs ? resolveTargetBook(params, cfg, userDirs) : null;

  if (promptSpec.mode === 'refresh_single_char' && preTargetBook) {
    const targetLow = cleanStr(promptSpec.targetCharacterName).toLowerCase();
    const targetEntry = (preTargetBook.entries || []).find((e) => (
      e.kind === 'character'
      && ((promptSpec.targetEntryId && e.id === promptSpec.targetEntryId)
        || (targetLow && characterNameSet(e).has(targetLow)))
    ));
    if (targetEntry?.locked === true) {
      throw Object.assign(
        new Error('该角色条目已锁定，请先解锁后再刷新'),
        { statusCode: 409, code: 'ERR_CHARACTER_LOCKED' },
      );
    }
  }

  const isReasoningWriter = isReasoningBudgetModel(profile.model, profile.baseUrl);
  const isHighCeilingReasoning = /opencode\.ai/i.test(String(profile.baseUrl || ''))
    || /(?:deepseek-r1|deepseek-v[4-9]|reasoner|gemini-2\.5|gemini-3|claude-(?:3-7|sonnet-4|opus-4)|o[134])/i.test(String(profile.model || ''));
  const writerTokenFloor = promptSpec.mode === 'full_skeleton'
    ? (isReasoningWriter ? (isHighCeilingReasoning ? 24576 : 16384) : 8192)
    : (isReasoningWriter ? 16384 : 6144);
  const baseProfileMaxTokens = Number(profile.maxTokens) || 2400;
  const maxTokensOverride = (!profile.lockMaxTokens && baseProfileMaxTokens < writerTokenFloor)
    ? writerTokenFloor
    : undefined;
  const writerRuntimeCfg = {
    ...(cfg.runtime || {}),
    timeoutMs: Math.max(Number(cfg.runtime?.timeoutMs) || 120000, 240000),
  };
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(cfg, 'writer', profile, params.reasoningEffort);

  const llmRes = await callLlmStructured({
    profile,
    systemPrompt: promptSpec.systemPrompt,
    userPrompt: promptSpec.userPrompt,
    jailbreakOn: promptSpec.jailbreakOn,
    jailbreakPrompt: promptSpec.jailbreakPrompt,
    signal: params.signal,
    runtimeCfg: writerRuntimeCfg,
    maxTokensOverride,
    reasoningEffort: effectiveReasoningEffort,
  });

  assertNotAborted(params.signal);

  const savedResult = await parseWriterOutputAndSave({
    rawOutput: llmRes.text,
    mode: promptSpec.mode,
    bookId: promptSpec.bookId,
    cardSlug: promptSpec.cardSlug,
    cardName: promptSpec.cardName,
    targetCharacterName: promptSpec.targetCharacterName,
    targetEntryId: promptSpec.targetEntryId,
    focusHint: promptSpec.focusHint,
    bindCard: params.bindCard !== false,
    expectedBookId: preTargetBook?.id || '',
    signal: params.signal,
    input: normalizeWriterInput(params),
    userDirs,
    cfg,
  });

  return {
    ...savedResult,
    model: llmRes.model,
    usage: llmRes.usage,
    warnings: llmRes.warnings,
  };
}

module.exports = {
  normalizeWriterMode,
  resolveWriterSystemPrompt,
  resolveWriterLlmProfile,
  buildWriterPromptPayload,
  parseFocusHintAllowedCategories,
  extractParsedLoreEntries,
  parseWriterOutputAndSave,
  runWorldbookWriter,
};
