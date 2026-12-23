'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  DEFAULT_STEP1_RECOGNIZE_PROMPT,
  isLegacyDefaultPrompt,
  resolveJailbreakPrompt,
} = require('../assets/prompts');
const { stripThinkBlocks, stripCodeFences, parseLooseJson } = require('./json-healer');
const { normalizeCardArchive, resolveEffectiveReasoningEffort } = require('./schema-guard');
const { callLlmStructured } = require('./llm-gateway');

const CHAR_SIGNAL_KEYWORDS = [
  // 外貌、骨相与异族特征
  '外貌', '长相', '特征', '发色', '发型', '瞳色', '眼型', '肤色', '身材', '身高', '体格', '气质',
  '面容', '泪痣', '疤痕', '尖耳', '兽耳', '尾巴', '羽翼', '犄角', '光环', '义体', '神态', '体态',
  // 服饰、装束与配饰
  '穿着', '服饰', '衣着', '配饰', '穿搭', '套装', '常服', '制服', '礼服', '战甲', '铠甲', '长袍',
  '汉服', '旗袍', '和服', '寝衣', '睡衣', '泳装', '内衣', '披风', '斗篷', '发饰', '发簪', '眼镜', '眼罩',
  // 人物与阵营
  '性格', '人设', '人物', '角色', '主角', '女主', '男主', '配角', '同伴', '阵营', '档案', '资料', 'npc',
  // 场景、建筑、地点与时空
  '地点', '场所', '场景', '房间', '卧室', '书房', '客厅', '大厅', '宫殿', '府邸', '庭院', '街道',
  '城镇', '城市', '学院', '基地', '飞船', '酒馆', '咖啡', '森林', '浴室', '温泉', '建筑', '室内', '室外',
  '陈设', '装修', '风格', '时代', '世界观', '背景', '环境', '光影', '天气',
  // 武器、法器、道具与特效
  '武器', '兵器', '法器', '道具', '物品', '宝物', '信物', '佩剑', '长剑', '刀', '枪', '法杖', '权杖',
  '圣物', '徽章', '戒指', '项链', '怀表', '载具', '机甲', '特效', '法术', '技能', '招式',
  // 规则、状态与特殊情境互动
  '规则', '禁令', '禁忌', '视觉', '画风', '构图', '互动', '姿态', '动作', '状态', '变身', '形态',
  '战损', '淋湿', '沐浴', '亲密', '情趣', '特殊情境', 'play',
  // 英文全维视觉信号词
  'appearance', 'hair', 'eyes', 'skin', 'build', 'body', 'face', 'scar', 'ears', 'tail', 'wings', 'horns',
  'outfit', 'clothes', 'clothing', 'wardrobe', 'wear', 'uniform', 'dress', 'armor', 'coat', 'lingerie',
  'swimsuit', 'accessory', 'glasses', 'profile', 'character', 'bio',
  'location', 'room', 'place', 'building', 'architecture', 'interior', 'exterior', 'world', 'era', 'setting',
  'atmosphere', 'lighting', 'weapon', 'sword', 'gun', 'staff', 'prop', 'item', 'artifact', 'magic', 'skill',
  'combat', 'rule', 'visual', 'style', 'pose', 'action', 'interaction', 'form', 'transformation', 'intimate',
];

function normalizeCoveredKeywords(rawList = []) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawList) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!s || s.length < 2 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function isEntryCoveredByKeywords(comment, keysStr, coveredList) {
  if (!coveredList || coveredList.length === 0) return false;
  const headerLower = `${comment}\n${keysStr}`.toLowerCase();
  if (!headerLower.trim()) return false;
  const headerTokens = headerLower
    .split(/[,，、;；/|\\\r\n\[\]()（）]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  for (const kw of coveredList) {
    if (headerLower.includes(kw)) return true;
    for (const tok of headerTokens) {
      if (tok === kw || (tok.length >= 2 && kw.includes(tok))) return true;
    }
  }
  return false;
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

const CARD_VERSION_SUFFIX_RE = /(?:[_\-\s]*\(|[_\-\s]+)v?\d+(?:\.\d+)+(?:[-_][a-z0-9]+)?\)?$/i;

function stripCardVersionSuffix(rawName) {
  const raw = String(rawName == null ? '' : rawName).trim();
  if (!raw) return '';
  const withoutExt = raw.replace(/\.(png|json|webp|jpe?g)$/i, '').trim();
  const stripped = withoutExt.replace(CARD_VERSION_SUFFIX_RE, '').replace(/[_\-\s]+$/g, '').trim();
  return stripped || withoutExt;
}

function slugifyCardName(rawName) {
  const raw = String(rawName == null ? '' : rawName).trim();
  if (!raw) return 'default_card';

  const withoutExt = raw.replace(/\.(png|json|webp|jpe?g)$/i, '').trim();
  let safe = withoutExt
    .replace(/[\\/:*?"<>|\s\x00-\x1f]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '');

  if (!safe || !/[\p{L}\p{N}]/u.test(safe)) {
    return `card_${fnv1aHash(raw)}`;
  }

  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) {
    safe = `card_${safe}`;
  }

  if (safe.length > 64) {
    let prefix = safe.slice(0, 55);
    const lastCode = prefix.charCodeAt(prefix.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      prefix = prefix.slice(0, -1);
    }
    safe = `${prefix}_${fnv1aHash(raw)}`;
  }

  return safe;
}

/**
 * 0-Token 超大世界书启发式预筛，全维提取外貌/服饰/场景/器物/规则/互动条目切片，
 * 支持多轮渐进建书时传入 coveredKeywords 对未覆盖原卡条目高优加权轮换。
 * 兼容旧签名：prescreenWorldbookEntries(entries, maxEntries, maxTotalChars)
 * 与新签名：prescreenWorldbookEntries(entries, { maxEntries, maxTotalChars, perEntryChars, coveredKeywords })
 */
function prescreenWorldbookEntries(entries = [], optsOrMaxEntries = {}, legacyMaxTotalChars = 12000) {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  let maxEntries = 24;
  let maxTotalChars = 12000;
  let perEntryChars = 1500;
  let coveredKeywords = [];

  if (optsOrMaxEntries && typeof optsOrMaxEntries === 'object' && !Array.isArray(optsOrMaxEntries)) {
    if (Number.isFinite(Number(optsOrMaxEntries.maxEntries)) && Number(optsOrMaxEntries.maxEntries) > 0) {
      maxEntries = Math.round(Number(optsOrMaxEntries.maxEntries));
    }
    if (Number.isFinite(Number(optsOrMaxEntries.maxTotalChars)) && Number(optsOrMaxEntries.maxTotalChars) > 0) {
      maxTotalChars = Math.round(Number(optsOrMaxEntries.maxTotalChars));
    }
    if (Number.isFinite(Number(optsOrMaxEntries.perEntryChars)) && Number(optsOrMaxEntries.perEntryChars) > 0) {
      perEntryChars = Math.round(Number(optsOrMaxEntries.perEntryChars));
    }
    if (Array.isArray(optsOrMaxEntries.coveredKeywords)) {
      coveredKeywords = normalizeCoveredKeywords(optsOrMaxEntries.coveredKeywords);
    }
  } else {
    if (Number.isFinite(Number(optsOrMaxEntries)) && Number(optsOrMaxEntries) > 0) {
      maxEntries = Math.round(Number(optsOrMaxEntries));
    }
    if (Number.isFinite(Number(legacyMaxTotalChars)) && Number(legacyMaxTotalChars) > 0) {
      maxTotalChars = Math.round(Number(legacyMaxTotalChars));
    }
  }

  const hasCoverageFilter = coveredKeywords.length > 0;
  const scored = [];

  for (let i = 0; i < entries.length; i += 1) {
    const ent = entries[i];
    if (!ent) continue;
    const comment = String(ent.comment || ent.name || ent.title || '').trim();
    const keys = Array.isArray(ent.key) ? ent.key.join(', ') : String(ent.keys || ent.key || '');
    const content = String(ent.content || ent.text || '').trim();
    if (!content || content.length < 6) continue;

    const combinedLower = `${comment}\n${keys}\n${content}`.toLowerCase();
    let score = 0;
    let kwHits = 0;
    for (const kw of CHAR_SIGNAL_KEYWORDS) {
      if (combinedLower.includes(kw)) {
        score += 3;
        kwHits += 1;
        if (kwHits >= 12) break;
      }
    }
    if (ent.constant) score += 2;
    if (content.length >= 40 && content.length <= 2400) score += 1.5;
    if (score === 0 && i < 8) score = 0.5;

    const covered = hasCoverageFilter && isEntryCoveredByKeywords(comment, keys, coveredKeywords);
    if (hasCoverageFilter) {
      if (!covered) {
        score = (score > 0 ? score : 1.5) + 12;
      } else {
        score = Math.max(0.5, score * 0.45);
      }
    }

    if (score > 0) {
      scored.push({
        comment: comment || `条目${i + 1}`,
        keys,
        content: content.slice(0, perEntryChars),
        score,
        order: i,
        uncovered: hasCoverageFilter ? !covered : undefined,
      });
    }
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));

  const picked = [];
  let totalChars = 0;
  for (const item of scored) {
    if (picked.length >= maxEntries) break;
    const pieceLen = item.comment.length + item.keys.length + item.content.length + 24;
    if (totalChars + pieceLen > maxTotalChars && picked.length >= 3) break;
    totalChars += pieceLen;
    const outItem = {
      comment: item.comment,
      keys: item.keys,
      content: item.content,
    };
    if (hasCoverageFilter) {
      outItem.uncovered = Boolean(item.uncovered);
    }
    picked.push(outItem);
  }
  return picked;
}

function computeCardHash(input = {}, prescreenedEntries = []) {
  const hashObj = {
    cardName: String(input.cardName || ''),
    description: String(input.description || '').slice(0, 4000),
    personality: String(input.personality || '').slice(0, 2000),
    scenario: String(input.scenario || '').slice(0, 2000),
    personaName: String(input.userPersonaName || input.userName || ''),
    personaDesc: String(input.userPersonaDesc || input.userPersona || '').slice(0, 1500),
    worldbook: prescreenedEntries,
  };
  return crypto.createHash('sha256').update(JSON.stringify(hashObj)).digest('hex').slice(0, 24);
}

function getCardArchivePath(userCineframeDir, cardSlug) {
  return path.join(userCineframeDir, 'cards', `${slugifyCardName(cardSlug)}.json`);
}

function readCardArchiveSync(userCineframeDir, cardSlug) {
  if (!userCineframeDir || !cardSlug) return null;
  const filePath = getCardArchivePath(userCineframeDir, cardSlug);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function saveCardArchive(userCineframeDir, cardSlug, archive) {
  const dir = path.join(userCineframeDir, 'cards');
  await fsp.mkdir(dir, { recursive: true });
  const filePath = getCardArchivePath(userCineframeDir, cardSlug);
  const { withFileLock } = require('./orchestrator');
  return withFileLock(filePath, async () => {
    const rand = Math.random().toString(36).slice(2, 8);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(archive, null, 2), 'utf8');
    await fsp.rename(tmpPath, filePath);
    return filePath;
  });
}

function buildStep1PromptPayload(input = {}, cfg = {}, packAddendum = '') {
  const cardName = String(input.cardName || '未命名角色卡').trim();
  const cardSlug = slugifyCardName(input.cardSlug || cardName);
  const worldbookSlice = prescreenWorldbookEntries(input.worldbookEntries || []);
  const cardHash = computeCardHash(input, worldbookSlice);

  const rawPrompt = String(cfg?.prompts?.step1 || cfg?.llm?.prompts?.step1 || '').trim();
  const systemPrompt = (rawPrompt && !isLegacyDefaultPrompt('step1', rawPrompt))
    ? rawPrompt
    : DEFAULT_STEP1_RECOGNIZE_PROMPT;
  const personaName = String(input.userPersonaName || input.userName || '').trim();
  const personaDesc = String(input.userPersonaDesc || input.userPersona || '').trim();

  const sections = [
    `【角色卡名称】${cardName}`,
    input.description ? `【角色描述】\n${String(input.description).slice(0, 5000)}` : '',
    input.personality ? `【性格特征】\n${String(input.personality).slice(0, 2500)}` : '',
    input.scenario ? `【初始场景】\n${String(input.scenario).slice(0, 2000)}` : '',
    (personaName || personaDesc)
      ? `【玩家 Persona】\n名称: ${personaName || 'User'}\n描述: ${personaDesc.slice(0, 1500)}`
      : '',
  ];

  if (worldbookSlice.length > 0) {
    const wbText = worldbookSlice
      .map((w, idx) => `#${idx + 1} [${w.comment}]${w.keys ? ` (keys: ${w.keys})` : ''}\n${w.content}`)
      .join('\n\n');
    sections.push(`【世界书人物条目切片】\n${wbText}`);
  }

  if (packAddendum) {
    sections.push(`【附加设定参考】\n${packAddendum}`);
  }

  const jailbreakOn = cfg?.llm?.jailbreakOn !== false;
  const jailbreakPrompt = resolveJailbreakPrompt(jailbreakOn, cfg?.llm?.jailbreakPrompt);

  return {
    systemPrompt,
    userPrompt: sections.filter(Boolean).join('\n\n'),
    jailbreakOn,
    jailbreakPrompt,
    cardSlug,
    cardName,
    cardHash,
  };
}

function inspectRawOutputTruncation(rawOutput) {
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

function parseStep1Output(rawOutput, existingLockedArchive, meta = {}) {
  const parsed = parseLooseJson(rawOutput);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('认卡输出不是合法 JSON 对象');
  }
  const trunc = inspectRawOutputTruncation(rawOutput);
  if (trunc.endedInString || trunc.unclosedDepth >= 2) {
    throw Object.assign(
      new Error('认卡模型输出被严重截断（JSON 结构未闭合），已拒绝落盘以防损坏档案'),
      { statusCode: 422, code: 'ERR_TRUNCATED_OUTPUT' },
    );
  }
  const incomingWorldTone = String(parsed?.world_tone ?? parsed?.worldTone ?? '').trim();
  return normalizeCardArchive(
    Object.assign({}, parsed, {
      cardSlug: meta.cardSlug || existingLockedArchive?.cardSlug || '',
      cardName: meta.cardName || existingLockedArchive?.cardName || '',
      cardHash: meta.cardHash || '',
      world_tone: incomingWorldTone || String(existingLockedArchive?.world_tone || '').trim(),
    }),
    existingLockedArchive,
  );
}

async function runStep1Recognize({
  input = {},
  cfg = {},
  userCineframeDir = '',
  forceRecognize = false,
  packAddendum = '',
  profile,
  reasoningEffort,
  signal,
  onProgress,
} = {}) {
  const promptSpec = buildStep1PromptPayload(input, cfg, packAddendum);
  const existingArchive = userCineframeDir
    ? readCardArchiveSync(userCineframeDir, promptSpec.cardSlug)
    : null;

  // 缓存命中条件：非强制重认，存在已落盘档案，且 (整卡锁定 或 cardHash 一致 或 无新角色检测要求且档案非空)
  const hasChars = Array.isArray(existingArchive?.characters) && existingArchive.characters.length > 0;
  const hasAnyCardInput = Boolean(
    input.description
    || input.personality
    || input.scenario
    || (Array.isArray(input.worldbookEntries) && input.worldbookEntries.length > 0),
  );
  if (!forceRecognize && existingArchive && hasChars) {
    if (existingArchive.locked || existingArchive.cardHash === promptSpec.cardHash || !hasAnyCardInput) {
      onProgress?.({ stage: 'step1', progressText: '命中角色外貌档案缓存（0-Token 跳过认卡）' });
      return {
        archive: existingArchive,
        cacheHit: true,
        cardSlug: promptSpec.cardSlug,
        cardHash: promptSpec.cardHash,
      };
    }
  }

  onProgress?.({ stage: 'step1', progressText: 'Step 1: 正在识别角色卡外貌与档案...' });
  const effectiveReasoningEffort = resolveEffectiveReasoningEffort(cfg, 'step1', profile, reasoningEffort);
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

  const archive = parseStep1Output(llmRes.text, existingArchive, {
    cardSlug: promptSpec.cardSlug,
    cardName: promptSpec.cardName,
    cardHash: promptSpec.cardHash,
  });

  if (userCineframeDir) {
    await saveCardArchive(userCineframeDir, promptSpec.cardSlug, archive);
  }

  return {
    archive,
    cacheHit: false,
    cardSlug: promptSpec.cardSlug,
    cardHash: promptSpec.cardHash,
    model: llmRes.model,
    usage: llmRes.usage,
  };
}

module.exports = {
  stripCardVersionSuffix,
  slugifyCardName,
  prescreenWorldbookEntries,
  computeCardHash,
  getCardArchivePath,
  readCardArchiveSync,
  saveCardArchive,
  buildStep1PromptPayload,
  parseStep1Output,
  runStep1Recognize,
};
