'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const {
  normalizeRating,
  normalizeGender,
  dedupeTagsJoin,
  deepClone,
  extractCharacterNameKeys,
} = require('./schema-guard');
const { expandChineseVisualSynonyms } = require('./vault-matcher');
const { loadAvailablePacks } = require('./pack-registry');
const { slugifyCardName, stripCardVersionSuffix } = require('./step1-card-recognizer');

const MIGRATION_MARKER = '.migrated_v13';

const VALID_LORE_CATEGORIES = new Set(['world', 'location', 'outfit', 'prop', 'play', 'rule']);
const VALID_ENTRY_SOURCES = new Set(['ai_skeleton', 'manual', 'migrated']);
const VALID_FRAME_PREFS = new Set(['auto', 'featured', 'pov_ambient', 'hidden']);

const CATEGORY_LABELS = {
  world: '世界基调',
  location: '场景空间',
  outfit: '衣着穿搭',
  prop: '道具器物',
  play: '情境互动',
  rule: '画面规则',
};

const RX_SIGNAL_RE = /\b(?:nsfw|explicit|sensitive|lingerie|bikini|swimsuit|underwear|panties|bra|nude|naked|undress|undressing|topless|bottomless|bath|bathing|shower|hot\s*spring|bedroom|intimate|kiss|kissing|make\s*out|erotic)\b|(?:(?<![a-z0-9])[rx]\s*级(?![a-z0-9])|内衣|情趣|泳装|比基尼|沐浴|洗澡|泡澡|温泉|浴室|亲吻|热吻|拥吻|褪衣|脱衣|半褪|裸露|赤裸|床笫|欢爱|亲密接触|喘息|羞耻|绑缚|侍奉|爱抚)/i;

function cleanStr(val, fallback = '') {
  if (val == null) return fallback;
  return String(val).trim();
}

function normalizeExactNameKey(raw) {
  return cleanStr(raw)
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

function clamp(n, min, max) {
  const num = Number(n);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeBookId(rawId, fallbackPrefix = 'wb') {
  const s = cleanStr(rawId);
  if (!s) {
    return `${fallbackPrefix}_${crypto.randomBytes(4).toString('hex')}`;
  }
  let safe = s
    .replace(/[\\/:*?"<>|\s\x00-\x1f]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '')
    .slice(0, 80);
  if (!safe || !/[\p{L}\p{N}]/u.test(safe)) {
    return `${fallbackPrefix}_${crypto.createHash('md5').update(s).digest('hex').slice(0, 10)}`;
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) {
    safe = `${fallbackPrefix}_${safe}`;
  }
  return safe;
}

function normalizeStringArray(raw, { splitComma = true } = {}) {
  let arr = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    arr = splitComma ? raw.split(/[,，\r\n]+/) : [raw];
  }
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = cleanStr(item);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizeFramePreference(raw, fallback = 'auto') {
  const s = cleanStr(raw).toLowerCase();
  if (s === 'full_face' || s === 'featured') return 'featured';
  if (s === 'pov_partial' || s === 'pov_ambient') return 'pov_ambient';
  if (s === 'hidden' || s === 'none' || s === 'off') return 'hidden';
  if (VALID_FRAME_PREFS.has(s)) return s;
  return fallback;
}

function mapPrefToLegacyMode(pref) {
  const p = normalizeFramePreference(pref, 'auto');
  if (p === 'featured') return 'featured';
  if (p === 'pov_ambient') return 'pov_ambient';
  if (p === 'hidden') return 'hidden';
  return 'auto';
}

function mapPrefToLegacyFramePref(pref) {
  const p = normalizeFramePreference(pref, 'auto');
  if (p === 'featured') return 'full_face';
  if (p === 'pov_ambient') return 'pov_partial';
  if (p === 'hidden') return 'hidden';
  return 'auto';
}

function normalizeBaseOutfits(rawOutfits) {
  if (!Array.isArray(rawOutfits)) return [];
  return rawOutfits
    .filter((o) => o && typeof o === 'object')
    .map((o, idx) => {
      const label = cleanStr(o.label || o.name || `常服${idx + 1}`);
      const sceneHint = cleanStr(o.sceneHint ?? o.scene_hint ?? o.scene ?? '');
      const tagsEn = cleanStr(o.tagsEn ?? o.tags_en ?? o.tags ?? o.prompt ?? '');
      const rating = normalizeRating(o.rating, 'S');
      return { label, sceneHint, tagsEn, rating };
    })
    .filter((o) => o.label || o.tagsEn);
}

function normalizeEntrySource(raw, fallback = 'manual') {
  const s = cleanStr(raw).toLowerCase();
  return VALID_ENTRY_SOURCES.has(s) ? s : fallback;
}

function normalizeLoreCategory(raw, fallback = 'world') {
  const s = cleanStr(raw).toLowerCase();
  return VALID_LORE_CATEGORIES.has(s) ? s : fallback;
}

function normalizeWorldbookEntry(raw, idx = 0, existing = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ex = existing && typeof existing === 'object' ? existing : null;

  const isCharacter = src.kind === 'character'
    || (!src.kind && (src.dnaTags !== undefined || src.dna !== undefined || src.baseOutfits !== undefined || src.outfits !== undefined || src.appearanceCn !== undefined));

  const id = cleanStr(src.id || ex?.id || `${isCharacter ? 'char' : 'lore'}_${idx + 1}_${crypto.randomBytes(2).toString('hex')}`);
  const enabled = src.enabled !== undefined ? Boolean(src.enabled) : (ex ? Boolean(ex.enabled) : true);
  const locked = src.locked !== undefined ? Boolean(src.locked) : Boolean(ex?.locked);
  const source = normalizeEntrySource(src.source ?? ex?.source, 'manual');

  if (isCharacter) {
    const name = cleanStr(src.name || src.title || ex?.name || `角色${idx + 1}`);
    const aliases = normalizeStringArray(src.aliases !== undefined ? src.aliases : (ex?.aliases || []))
      .filter((a) => a !== name);
    const genderRaw = src.gender !== undefined ? src.gender : (ex?.gender ?? '');
    const gender = genderRaw === '' ? '' : normalizeGender(genderRaw, '');
    const triggerMode = (src.triggerMode ?? ex?.triggerMode) === 'constant' ? 'constant' : 'character_present';
    const appearanceCn = cleanStr(
      src.appearanceCn !== undefined
        ? src.appearanceCn
        : (src.appearance_cn !== undefined ? src.appearance_cn : (ex?.appearanceCn || '')),
    );
    const dnaTags = cleanStr(
      src.dnaTags !== undefined
        ? src.dnaTags
        : (src.dna_tags !== undefined ? src.dna_tags : (src.dna !== undefined ? src.dna : (ex?.dnaTags || ''))),
    );
    const rawOutfits = src.baseOutfits !== undefined
      ? src.baseOutfits
      : (src.base_outfits !== undefined ? src.base_outfits : (src.outfits !== undefined ? src.outfits : ex?.baseOutfits));
    const baseOutfits = normalizeBaseOutfits(rawOutfits);
    const defaultUc = cleanStr(
      src.defaultUc !== undefined
        ? src.defaultUc
        : (src.default_uc !== undefined ? src.default_uc : (src.negativeTags !== undefined ? src.negativeTags : (ex?.defaultUc || ''))),
    );
    const hasOrder = src.order !== undefined && src.order !== null && String(src.order).trim() !== '';
    const order = hasOrder && Number.isFinite(Number(src.order)) ? Math.round(Number(src.order)) : (ex?.order ?? 200);

    return {
      id,
      kind: 'character',
      title: cleanStr(src.title || name),
      enabled,
      locked,
      source,
      order,
      name,
      aliases,
      gender,
      triggerMode,
      appearanceCn,
      dnaTags,
      baseOutfits,
      defaultUc,
    };
  }

  const category = normalizeLoreCategory(src.category ?? ex?.category, 'world');
  const triggerMode = (src.triggerMode ?? ex?.triggerMode) === 'constant' ? 'constant' : 'keyword';
  const keys = normalizeStringArray(src.keys !== undefined ? src.keys : (src.key !== undefined ? src.key : (ex?.keys || [])));
  const secondaryKeys = normalizeStringArray(src.secondaryKeys !== undefined ? src.secondaryKeys : (src.keysecondary !== undefined ? src.keysecondary : (ex?.secondaryKeys || [])));
  const excludeKeys = normalizeStringArray(src.excludeKeys !== undefined ? src.excludeKeys : (ex?.excludeKeys || []));
  const ratingGate = (src.ratingGate ?? ex?.ratingGate) === 'rx_only' ? 'rx_only' : 'all';
  const mutexGroup = cleanStr(src.mutexGroup !== undefined ? src.mutexGroup : (ex?.mutexGroup || ''));
  const contentStep2 = String(src.contentStep2 !== undefined ? src.contentStep2 : (src.content_step2 !== undefined ? src.content_step2 : (ex?.contentStep2 || ''))).trim();
  const contentStep3 = String(src.contentStep3 !== undefined ? src.contentStep3 : (src.content_step3 !== undefined ? src.content_step3 : (ex?.contentStep3 || ''))).trim();
  const injectStep2 = src.injectStep2 !== undefined
    ? Boolean(src.injectStep2)
    : (ex ? Boolean(ex.injectStep2) : Boolean(contentStep2 || !contentStep3));
  const injectStep3 = src.injectStep3 !== undefined
    ? Boolean(src.injectStep3)
    : (ex ? Boolean(ex.injectStep3) : Boolean(contentStep3));
  const protectedTags = cleanStr(
    Array.isArray(src.protectedTags)
      ? src.protectedTags.join(', ')
      : (src.protectedTags !== undefined ? src.protectedTags : (ex?.protectedTags || '')),
  );
  const stripUcTags = cleanStr(
    Array.isArray(src.stripUcTags)
      ? src.stripUcTags.join(', ')
      : (src.stripUcTags !== undefined ? src.stripUcTags : (ex?.stripUcTags || '')),
  );
  const hasOrder = src.order !== undefined && src.order !== null && String(src.order).trim() !== '';
  const order = hasOrder && Number.isFinite(Number(src.order)) ? Math.round(Number(src.order)) : (ex?.order ?? 100);
  const targetCharacters = normalizeStringArray(
    src.targetCharacters !== undefined
      ? src.targetCharacters
      : (src.charNames !== undefined ? src.charNames : (src.boundCharacters !== undefined ? src.boundCharacters : (ex?.targetCharacters || []))),
  );

  const loreOut = {
    id,
    kind: 'lore',
    title: cleanStr(src.title || src.name || src.comment || keys[0] || `词条 ${idx + 1}`),
    category,
    enabled,
    locked,
    source,
    order,
    triggerMode,
    keys,
    secondaryKeys,
    excludeKeys,
    ratingGate,
    mutexGroup,
    injectStep2,
    injectStep3,
    contentStep2,
    contentStep3,
    protectedTags,
    stripUcTags,
  };
  if (targetCharacters.length > 0) {
    loreOut.targetCharacters = targetCharacters;
  }
  return loreOut;
}

function hasMeaningfulPlayerEntry(pe) {
  if (!pe || typeof pe !== 'object') return false;
  const hasOutfits = (Array.isArray(pe.baseOutfits) && pe.baseOutfits.some((o) => cleanStr(o?.label || o?.name || o?.tagsEn || o?.tags)))
    || (Array.isArray(pe.outfits) && pe.outfits.some((o) => cleanStr(o?.label || o?.name || o?.tagsEn || o?.tags)));
  return Boolean(
    cleanStr(pe.name)
    || cleanStr(pe.dnaTags || pe.dna || pe.appearance)
    || cleanStr(pe.appearanceCn || pe.appearance_cn)
    || hasOutfits,
  );
}

function normalizePlayerEntry(rawPlayer, existingPlayer = null) {
  const src = rawPlayer && typeof rawPlayer === 'object' ? rawPlayer : {};
  const ex = existingPlayer && typeof existingPlayer === 'object' ? existingPlayer : {};
  const name = cleanStr(src.name !== undefined ? src.name : (ex.name || ''));
  const dnaTags = cleanStr(
    src.dnaTags !== undefined
      ? src.dnaTags
      : (src.dna !== undefined ? src.dna : (src.appearance !== undefined ? src.appearance : (ex.dnaTags || ''))),
  );
  const appearanceCn = cleanStr(
    src.appearanceCn !== undefined ? src.appearanceCn : (src.appearance_cn !== undefined ? src.appearance_cn : (ex.appearanceCn || '')),
  );
  const genderRaw = src.gender !== undefined ? src.gender : (ex.gender || 'other');
  const gender = genderRaw ? normalizeGender(genderRaw, 'other') : 'other';
  const framePreference = normalizeFramePreference(
    src.framePreference !== undefined ? src.framePreference : (src.default_mode !== undefined ? src.default_mode : ex.framePreference),
    'auto',
  );
  const enabled = src.enabled !== undefined
    ? Boolean(src.enabled)
    : (ex.enabled !== undefined ? Boolean(ex.enabled) : Boolean(name || dnaTags || appearanceCn));
  const locked = src.locked !== undefined
    ? Boolean(src.locked)
    : Boolean(ex.locked);
  const rawPlayerOutfits = src.baseOutfits !== undefined
    ? src.baseOutfits
    : (src.outfits !== undefined ? src.outfits : ex.baseOutfits);
  const playerBaseOutfits = normalizeBaseOutfits(rawPlayerOutfits);

  return {
    enabled,
    locked,
    name,
    gender,
    framePreference,
    appearanceCn,
    dnaTags,
    ...(playerBaseOutfits.length > 0 ? { baseOutfits: playerBaseOutfits } : {}),
  };
}

function normalizeWorldbook(raw, existing = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ex = existing && typeof existing === 'object' ? existing : null;

  const boundCards = normalizeStringArray(src.boundCards !== undefined ? src.boundCards : (ex?.boundCards || []));
  const fallbackNameSlug = boundCards[0] || src.name || ex?.name || '';
  const id = sanitizeBookId(src.id || ex?.id || (fallbackNameSlug ? `wb_${slugifyCardName(fallbackNameSlug)}` : ''), 'wb');
  const name = cleanStr(src.name || ex?.name || (boundCards[0] ? `${boundCards[0]} · 绘图世界书` : id));
  const description = cleanStr(src.description !== undefined ? src.description : (ex?.description || ''));
  const cardAliases = normalizeStringArray(src.cardAliases !== undefined ? src.cardAliases : (ex?.cardAliases || []));
  const isGlobal = src.isGlobal !== undefined ? Boolean(src.isGlobal) : Boolean(ex?.isGlobal);
  const recommendedChainId = cleanStr(
    src.recommendedChainId !== undefined
      ? src.recommendedChainId
      : (src.recommended_chain !== undefined ? src.recommended_chain : (ex?.recommendedChainId || '')),
  );
  const maxTriggeredEntries = Math.round(clamp(
    src.maxTriggeredEntries !== undefined ? src.maxTriggeredEntries : (ex?.maxTriggeredEntries ?? 8),
    1,
    30,
  ));

  const playerEntry = normalizePlayerEntry(
    src.playerEntry !== undefined ? src.playerEntry : ex?.playerEntry,
    ex?.playerEntry,
  );

  const rawEntries = Array.isArray(src.entries) ? src.entries : (Array.isArray(ex?.entries) ? ex.entries : []);
  const exEntryMap = new Map((ex?.entries || []).map((e) => [e.id, e]));
  const seenIds = new Set();
  const entries = rawEntries
    .filter((e) => e && typeof e === 'object')
    .map((e, idx) => {
      const norm = normalizeWorldbookEntry(e, idx, e.id ? exEntryMap.get(e.id) : null);
      if (seenIds.has(norm.id)) {
        norm.id = `${norm.id}_${idx + 1}_${crypto.randomBytes(2).toString('hex')}`;
      }
      seenIds.add(norm.id);
      return norm;
    });

  const nowIso = new Date().toISOString();
  return {
    id,
    name,
    description,
    boundCards,
    cardAliases,
    isGlobal,
    recommendedChainId,
    maxTriggeredEntries,
    playerEntry,
    entries,
    createdAt: cleanStr(src.createdAt || ex?.createdAt || nowIso),
    updatedAt: nowIso,
  };
}

function summarizeWorldbook(book) {
  const b = book && typeof book === 'object' ? book : normalizeWorldbook({});
  const entries = Array.isArray(b.entries) ? b.entries : [];
  let enabledEntryCount = 0;
  let characterCount = 0;
  let constantCount = 0;
  let keywordCount = 0;

  for (const e of entries) {
    if (e.enabled !== false) enabledEntryCount += 1;
    if (e.kind === 'character') {
      characterCount += 1;
    } else if (e.triggerMode === 'constant') {
      constantCount += 1;
    } else {
      keywordCount += 1;
    }
  }

  return {
    id: b.id,
    name: b.name,
    description: b.description || '',
    boundCards: Array.isArray(b.boundCards) ? b.boundCards : [],
    cardAliases: Array.isArray(b.cardAliases) ? b.cardAliases : [],
    isGlobal: Boolean(b.isGlobal),
    recommendedChainId: b.recommendedChainId || '',
    maxTriggeredEntries: b.maxTriggeredEntries || 8,
    entryCount: entries.length,
    enabledEntryCount,
    characterCount,
    constantCount,
    keywordCount,
    updatedAt: b.updatedAt || '',
  };
}

/* ============================================================================
 * 磁盘原子读写与 CRUD
 * ============================================================================ */

function getWorldbooksDir(userDirs) {
  const base = userDirs?.cineframeDir || userDirs;
  return path.join(String(base), 'worldbooks');
}

function getWorldbookFilePath(userDirs, bookId) {
  const safeId = sanitizeBookId(bookId);
  return path.join(getWorldbooksDir(userDirs), `${safeId}.json`);
}

function atomicWriteJsonSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

async function atomicWriteJson(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmpPath, filePath);
}

function readAllWorldbooksSync(userDirs) {
  const dir = getWorldbooksDir(userDirs);
  if (!fs.existsSync(dir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  } catch {
    return [];
  }
  const books = [];
  for (const f of files) {
    const fp = path.join(dir, f);
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const norm = normalizeWorldbook(parsed, parsed);
      norm.updatedAt = cleanStr(parsed.updatedAt || norm.updatedAt);
      books.push(norm);
    } catch (err) {
      console.warn(`[CineFrame] 读取世界书文件失败 (${f}):`, err?.message || err);
    }
  }
  books.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return books;
}

function listWorldbooks(userDirs) {
  return readAllWorldbooksSync(userDirs).map(summarizeWorldbook);
}

function inspectWorldbookFile(userDirs, bookId) {
  const cleanId = cleanStr(bookId);
  if (!cleanId) {
    return { exists: false, book: null, corrupt: false, backupPath: '', error: '' };
  }
  const fp = getWorldbookFilePath(userDirs, cleanId);
  if (!fs.existsSync(fp)) {
    return { exists: false, book: null, corrupt: false, backupPath: '', error: '' };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('世界书 JSON 根节点必须是对象');
    }
    const norm = normalizeWorldbook(raw, raw);
    norm.updatedAt = cleanStr(raw.updatedAt || norm.updatedAt);
    return { exists: true, book: norm, corrupt: false, backupPath: '', error: '' };
  } catch (err) {
    let backupPath = '';
    try {
      const candidateBak = `${fp}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(fp, candidateBak);
      backupPath = candidateBak;
    } catch {
      // ignore backup failure
    }
    console.warn(`[CineFrame] 世界书文件损坏 (${fp}):`, err?.message || err);
    return {
      exists: true,
      book: null,
      corrupt: true,
      backupPath,
      error: err?.message || 'JSON 解析失败',
    };
  }
}

function getWorldbook(userDirs, bookId) {
  const inspected = inspectWorldbookFile(userDirs, bookId);
  return inspected.book;
}

function resolveCandidateBookId(rawBook) {
  const src = rawBook && typeof rawBook === 'object' ? rawBook : {};
  const rawIncomingId = cleanStr(src.id);
  if (rawIncomingId) {
    return sanitizeBookId(rawIncomingId, 'wb');
  }
  const boundCards = normalizeStringArray(src.boundCards || []);
  const fallbackNameSlug = boundCards[0] || src.name || '';
  if (fallbackNameSlug) {
    return sanitizeBookId(`wb_${slugifyCardName(fallbackNameSlug)}`, 'wb');
  }
  return sanitizeBookId('', 'wb');
}

async function saveWorldbook(userDirs, rawBook, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const src = rawBook && typeof rawBook === 'object' ? rawBook : {};
  const candidateId = resolveCandidateBookId(src);
  const wbDir = getWorldbooksDir(userDirs);
  const dirLockPath = path.join(wbDir, '.worldbook-create.lock');
  const { withFileLock } = require('./orchestrator');

  const executeSave = async () => {
    let targetId = candidateId;
    let fp = getWorldbookFilePath(userDirs, targetId);

    if (opts.createOnly === true) {
      if (fs.existsSync(fp)) {
        if (opts.autoRenameOnConflict === true) {
          const baseId = targetId.slice(0, 72).replace(/_+$/g, '') || 'wb';
          let uniqueId = '';
          for (let seq = 2; seq <= 99; seq += 1) {
            const cand = sanitizeBookId(`${baseId}_${seq}`, 'wb');
            if (!fs.existsSync(getWorldbookFilePath(userDirs, cand))) {
              uniqueId = cand;
              break;
            }
          }
          if (!uniqueId) {
            const suffix = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
            uniqueId = sanitizeBookId(`${baseId.slice(0, 60)}_${suffix}`, 'wb');
          }
          targetId = uniqueId;
          fp = getWorldbookFilePath(userDirs, targetId);
        } else {
          throw Object.assign(
            new Error(`同名或同标识绘图世界书「${targetId}」已存在，请改名或直接打开现有世界书`),
            { statusCode: 409, code: 'ERR_WORLDBOOK_CONFLICT' },
          );
        }
      }

      const normalized = normalizeWorldbook(Object.assign({}, src, { id: targetId }), null);
      return withFileLock(fp, async () => {
        await atomicWriteJson(fp, normalized);
        return normalized;
      });
    }

    return withFileLock(fp, async () => {
      const inspected = inspectWorldbookFile(userDirs, targetId);
      const existing = inspected.book;

      if (opts.expectedUpdatedAt) {
        if (!inspected.exists) {
          throw Object.assign(
            new Error(`目标绘图世界书「${targetId}」已不存在或已被删除`),
            { statusCode: 409, code: 'ERR_WORLDBOOK_VERSION_CONFLICT' },
          );
        }
        if (existing?.updatedAt && cleanStr(opts.expectedUpdatedAt) !== cleanStr(existing.updatedAt)) {
          throw Object.assign(
            new Error('绘图世界书已被其他窗口或任务更新，请刷新后再保存（版本冲突）'),
            { statusCode: 409, code: 'ERR_WORLDBOOK_VERSION_CONFLICT' },
          );
        }
      }

      if (fs.existsSync(fp)) {
        try {
          await fsp.copyFile(fp, `${fp}.bak`);
        } catch {
          // ignore backup error
        }
      }

      const normalized = normalizeWorldbook(
        Object.assign({}, src, {
          id: targetId,
          createdAt: opts.overwrite && existing?.createdAt ? existing.createdAt : src.createdAt,
        }),
        opts.overwrite ? null : existing,
      );
      await atomicWriteJson(fp, normalized);
      return normalized;
    });
  };

  if (opts.createOnly === true) {
    return withFileLock(dirLockPath, executeSave);
  }
  return executeSave();
}

async function deleteWorldbook(userDirs, bookId) {
  const cleanId = cleanStr(bookId);
  if (!cleanId) return false;
  const fp = getWorldbookFilePath(userDirs, cleanId);
  const { withFileLock } = require('./orchestrator');
  return withFileLock(fp, async () => {
    if (fs.existsSync(fp)) {
      await fsp.unlink(fp);
      return true;
    }
    return false;
  });
}

/* ============================================================================
 * 旧版 cards/*.json 与 packs/*.json 幂等无损转换与迁移
 * ============================================================================ */

function convertLegacyCardToWorldbook(rawCard, cardSlugHint = '') {
  const src = rawCard && typeof rawCard === 'object' ? rawCard : {};
  const cardSlug = slugifyCardName(src.cardSlug || cardSlugHint || src.cardName || 'legacy_card');
  const cardName = cleanStr(src.cardName || cardSlug);
  const bookId = sanitizeBookId(`wb_${cardSlug}`);
  const entries = [];

  const worldTone = cleanStr(src.world_tone ?? src.worldTone);
  if (worldTone) {
    entries.push(normalizeWorldbookEntry({
      id: 'lore_world_tone',
      kind: 'lore',
      title: '世界时空与环境基调',
      category: 'world',
      enabled: true,
      locked: Boolean(src.locked),
      source: 'migrated',
      order: 300,
      triggerMode: 'constant',
      keys: [],
      secondaryKeys: [],
      excludeKeys: [],
      ratingGate: 'all',
      mutexGroup: '',
      injectStep2: true,
      injectStep3: false,
      contentStep2: worldTone,
      contentStep3: '',
      protectedTags: '',
      stripUcTags: '',
    }, entries.length));
  }

  const rawChars = Array.isArray(src.characters) ? src.characters : [];
  rawChars.forEach((c, idx) => {
    if (!c || typeof c !== 'object') return;
    const dnaMerged = dedupeTagsJoin([
      c.dna || c.dnaTags || c.appearance || '',
      c.accessories || '',
    ]);
    const cnParts = [
      c.style_archetype ? `${c.style_archetype}` : '',
      c.demeanor_baseline ? `神态基线: ${c.demeanor_baseline}` : '',
      c.posture_habit ? `体态习惯: ${c.posture_habit}` : '',
    ].filter(Boolean);
    const appearanceCn = cleanStr(c.appearanceCn ?? c.appearance_cn ?? cnParts.join('；'));
    const outfits = normalizeBaseOutfits(c.baseOutfits || c.outfits || []);
    const defaultUc = cleanStr(c.defaultUc ?? c.default_uc ?? c.negativeTags ?? c.uc ?? '');

    entries.push(normalizeWorldbookEntry({
      id: cleanStr(c.id || `char_${idx + 1}`),
      kind: 'character',
      title: cleanStr(c.name || `角色${idx + 1}`),
      enabled: c.enabled !== undefined ? Boolean(c.enabled) : true,
      locked: Boolean(c.locked || src.locked),
      source: 'migrated',
      order: 200,
      name: cleanStr(c.name || `角色${idx + 1}`),
      aliases: c.aliases || [],
      gender: c.gender || '',
      triggerMode: 'character_present',
      appearanceCn,
      dnaTags: dnaMerged,
      baseOutfits: outfits,
      defaultUc,
    }, entries.length));
  });

  const rawPersona = src.user_persona && typeof src.user_persona === 'object' ? src.user_persona : {};
  const rawPlayer = src.player && typeof src.player === 'object' ? src.player : {};
  const pName = cleanStr(rawPersona.name || rawPlayer.name || '');
  const pDna = cleanStr(rawPersona.dna || rawPlayer.appearance || rawPlayer.dna || '');
  const pGender = cleanStr(rawPersona.gender || rawPlayer.gender || 'other');
  const pPref = normalizeFramePreference(rawPersona.default_mode ?? rawPlayer.framePreference, 'auto');

  const hasPlayer = Boolean(pName || pDna);
  const playerEntry = {
    enabled: hasPlayer,
    locked: Boolean(src.locked),
    name: pName,
    gender: pGender ? normalizeGender(pGender, 'other') : 'other',
    framePreference: pPref,
    appearanceCn: cleanStr(rawPlayer.appearanceCn || rawPersona.appearanceCn || ''),
    dnaTags: pDna,
  };

  return normalizeWorldbook({
    id: bookId,
    name: `${cardName} · 绘图世界书`,
    description: `从原卡档 ${cardSlug}.json 迁移`,
    boundCards: [cardSlug],
    cardAliases: cardName && cardName !== cardSlug ? [cardName] : [],
    isGlobal: false,
    recommendedChainId: cleanStr(src.recommended_chain || src.recommendedChainId || ''),
    maxTriggeredEntries: 8,
    playerEntry,
    entries,
  });
}

function classifyEnCnText(text) {
  const s = String(text || '');
  const zhCount = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const enCount = (s.match(/[a-zA-Z]/g) || []).length;
  if (enCount > 0 && zhCount === 0) return 'en';
  if (zhCount > 0 && enCount === 0) return 'zh';
  const total = zhCount + enCount;
  if (total === 0) return 'zh';
  if (enCount / total >= 0.72) return 'en';
  if (zhCount / total >= 0.55) return 'zh';
  return 'mixed';
}

function makeLoreFromHint(title, category, content, source = 'migrated', order = 100) {
  const text = cleanStr(content);
  const lang = classifyEnCnText(text);
  return normalizeWorldbookEntry({
    kind: 'lore',
    title,
    category,
    enabled: true,
    locked: false,
    source,
    order,
    triggerMode: 'constant',
    keys: [],
    secondaryKeys: [],
    excludeKeys: [],
    ratingGate: 'all',
    mutexGroup: '',
    injectStep2: lang !== 'en',
    injectStep3: lang !== 'zh',
    contentStep2: lang !== 'en' ? text : '',
    contentStep3: lang !== 'zh' ? text : '',
    protectedTags: '',
    stripUcTags: '',
  });
}

function convertPackToWorldbook(rawPack) {
  const p = rawPack && typeof rawPack === 'object' ? rawPack : {};
  const packId = sanitizeBookId(p.id || p.name || 'pack', 'pack');
  const bookId = sanitizeBookId(`wb_pack_${packId}`);
  const aliases = normalizeStringArray(p.card_aliases || []);
  const isGlobal = aliases.includes('*');
  const filteredAliases = aliases.filter((a) => a !== '*');
  const entries = [];

  if (Array.isArray(p.characters)) {
    p.characters.forEach((c, idx) => {
      if (!c || typeof c !== 'object') return;
      const dnaMerged = dedupeTagsJoin([c.dna || c.dnaTags || '', c.accessories || '']);
      entries.push(normalizeWorldbookEntry({
        id: cleanStr(c.id || `pack_char_${idx + 1}`),
        kind: 'character',
        title: cleanStr(c.name || `扩展角色${idx + 1}`),
        enabled: true,
        locked: Boolean(c.locked),
        source: 'migrated',
        order: 200,
        name: cleanStr(c.name || `扩展角色${idx + 1}`),
        aliases: c.aliases || [],
        gender: c.gender || '',
        triggerMode: 'character_present',
        appearanceCn: cleanStr(c.style_archetype || c.appearanceCn || ''),
        dnaTags: dnaMerged,
        baseOutfits: normalizeBaseOutfits(c.outfits || c.baseOutfits || []),
        defaultUc: cleanStr(c.default_uc || c.defaultUc || ''),
      }, entries.length));
    });
  }

  if (Array.isArray(p.wardrobe_hints) && p.wardrobe_hints.length > 0) {
    entries.push(makeLoreFromHint(
      `${p.name || packId} · 专属衣橱提示`,
      'outfit',
      p.wardrobe_hints.join('\n'),
      'migrated',
      120,
    ));
  }
  if (Array.isArray(p.location_hints) && p.location_hints.length > 0) {
    entries.push(makeLoreFromHint(
      `${p.name || packId} · 专属地点提示`,
      'location',
      p.location_hints.join('\n'),
      'migrated',
      110,
    ));
  }
  if (cleanStr(p.prompt_addendum)) {
    entries.push(makeLoreFromHint(
      `${p.name || packId} · 补充视觉规则`,
      'rule',
      p.prompt_addendum,
      'migrated',
      100,
    ));
  }

  return normalizeWorldbook({
    id: bookId,
    name: `${cleanStr(p.name || packId)}（扩展包迁移）`,
    description: `从扩展包 ${packId} 迁移`,
    boundCards: [],
    cardAliases: filteredAliases,
    isGlobal,
    recommendedChainId: '',
    maxTriggeredEntries: 8,
    playerEntry: { enabled: false, locked: false, name: '', gender: 'other', framePreference: 'auto', appearanceCn: '', dnaTags: '' },
    entries,
  });
}

const pendingMigrationSaves = new Map();

function trackPendingConfigSave(userDirs, promise) {
  if (!userDirs?.cineframeDir || !promise) return;
  const key = path.resolve(String(userDirs.cineframeDir));
  const tracked = Promise.resolve(promise).finally(() => {
    if (pendingMigrationSaves.get(key) === tracked) {
      pendingMigrationSaves.delete(key);
    }
  });
  pendingMigrationSaves.set(key, tracked);
}

async function waitForPendingConfigSave(userDirs) {
  if (!userDirs?.cineframeDir) return;
  const key = path.resolve(String(userDirs.cineframeDir));
  const pending = pendingMigrationSaves.get(key);
  if (pending) {
    await pending;
  }
}

function migrateLegacyCardsAndPacks(userDirs, cfg = null) {
  if (!userDirs?.cineframeDir) {
    return { migratedCount: 0, updatedConfig: false, skipped: true };
  }
  const wbDir = getWorldbooksDir(userDirs);
  const markerPath = path.join(wbDir, MIGRATION_MARKER);
  if (fs.existsSync(markerPath)) {
    return { migratedCount: 0, updatedConfig: false, skipped: true };
  }

  fs.mkdirSync(wbDir, { recursive: true });
  const migratedBooks = [];
  const migratedMapPatch = {};

  const cardsDir = path.join(userDirs.cineframeDir, 'cards');
  if (fs.existsSync(cardsDir)) {
    let files = [];
    try {
      files = fs.readdirSync(cardsDir).filter((f) => f.endsWith('.json'));
    } catch {
      files = [];
    }
    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(cardsDir, file), 'utf8'));
        if (!raw || typeof raw !== 'object') continue;
        const slug = slugifyCardName(raw.cardSlug || path.basename(file, '.json'));
        const hasChars = Array.isArray(raw.characters) && raw.characters.length > 0;
        const hasWorldTone = Boolean(cleanStr(raw.world_tone ?? raw.worldTone));
        const hasPersona = Boolean(cleanStr(raw.user_persona?.name || raw.user_persona?.dna || raw.player?.name || raw.player?.appearance));
        const hasChain = Boolean(cleanStr(raw.recommended_chain));
        if (!hasChars && !hasWorldTone && !hasPersona && !hasChain) continue;

        const book = convertLegacyCardToWorldbook(raw, slug);
        const targetFp = getWorldbookFilePath(userDirs, book.id);
        let shouldBind = false;
        if (!fs.existsSync(targetFp)) {
          atomicWriteJsonSync(targetFp, book);
          migratedBooks.push(book.id);
          shouldBind = true;
        } else {
          const existingDisk = getWorldbook(userDirs, book.id);
          if (existingDisk && Array.isArray(existingDisk.boundCards) && existingDisk.boundCards.includes(slug)) {
            shouldBind = true;
          }
        }
        if (shouldBind && !cfg?.cardWorldbookMap?.[slug]) {
          migratedMapPatch[slug] = book.id;
        }
      } catch {
        // skip corrupted legacy card file
      }
    }
  }

  try {
    const packs = loadAvailablePacks(userDirs.cineframeDir);
    for (const pack of packs) {
      const hasContent = (pack.characters?.length > 0)
        || (pack.wardrobe_hints?.length > 0)
        || (pack.location_hints?.length > 0)
        || Boolean(cleanStr(pack.prompt_addendum));
      if (!hasContent) continue;
      const book = convertPackToWorldbook(pack);
      const targetFp = getWorldbookFilePath(userDirs, book.id);
      if (!fs.existsSync(targetFp)) {
        atomicWriteJsonSync(targetFp, book);
        migratedBooks.push(book.id);
      }
    }
  } catch {
    // ignore pack scan failure
  }

  atomicWriteJsonSync(markerPath, {
    version: '1.3.0',
    migratedAt: new Date().toISOString(),
    migratedBooks,
  });

  let configSavePromise = null;
  if (Object.keys(migratedMapPatch).length > 0 && !cfg?._degraded) {
    if (cfg && typeof cfg === 'object') {
      if (!cfg.cardWorldbookMap || typeof cfg.cardWorldbookMap !== 'object') {
        cfg.cardWorldbookMap = {};
      }
      for (const [slug, bookId] of Object.entries(migratedMapPatch)) {
        if (!cfg.cardWorldbookMap[slug]) {
          cfg.cardWorldbookMap[slug] = bookId;
        }
      }
    }
    const { saveUserConfig } = require('./orchestrator');
    configSavePromise = saveUserConfig(userDirs, (latestCfg) => {
      if (latestCfg?._degraded) return {};
      const nextMap = Object.assign({}, latestCfg?.cardWorldbookMap || {});
      let changed = false;
      for (const [slug, bookId] of Object.entries(migratedMapPatch)) {
        if (!nextMap[slug]) {
          nextMap[slug] = bookId;
          changed = true;
        }
      }
      return changed ? { cardWorldbookMap: nextMap } : {};
    }, { autoWrite: true }).catch(() => {});
    trackPendingConfigSave(userDirs, configSavePromise);
  }

  return {
    migratedCount: migratedBooks.length,
    migratedBooks,
    updatedConfig: false,
    configSaveQueued: Boolean(configSavePromise),
    configSavePromise,
    skipped: false,
  };
}

/* ============================================================================
 * 卡书解析 & 两阶段 0-Token 蓝绿灯激活器
 * ============================================================================ */

function resolveWorldbooksForCard({ cardSlug = '', cardName = '', cfg = {}, userDirs } = {}) {
  const cleanSlug = cleanStr(cardSlug);
  const normSlug = cleanSlug ? slugifyCardName(cleanSlug) : '';
  const cleanName = cleanStr(cardName);
  const map = (cfg && cfg.cardWorldbookMap && typeof cfg.cardWorldbookMap === 'object') ? cfg.cardWorldbookMap : {};

  const baseName = cleanName ? stripCardVersionSuffix(cleanName) : '';
  const baseSlugFromSlug = cleanSlug ? stripCardVersionSuffix(cleanSlug) : '';
  const baseNormSlug = baseSlugFromSlug ? slugifyCardName(baseSlugFromSlug) : '';
  const baseSlugFromName = baseName ? slugifyCardName(baseName) : '';
  const baseSlugSet = new Set(
    [baseSlugFromSlug, baseNormSlug, baseSlugFromName].map((s) => cleanStr(s)).filter(Boolean),
  );
  const baseSlugLowSet = new Set(Array.from(baseSlugSet).map((s) => s.toLowerCase()));

  let primaryBook = null;
  let matchReason = 'none';

  // 1. cardWorldbookMap 显式映射（精确键第一优先级 -> 大小写不敏感精确匹配 -> 剥离版本后缀二次比对）
  const slugLow = cleanSlug.toLowerCase();
  const normSlugLow = normSlug.toLowerCase();
  let mappedId = cleanStr(map[cleanSlug] || (normSlug ? map[normSlug] : ''));
  if (!mappedId && (slugLow || normSlugLow)) {
    for (const [k, v] of Object.entries(map)) {
      const kl = cleanStr(k).toLowerCase();
      if (kl === slugLow || (normSlugLow && slugifyCardName(cleanStr(k)).toLowerCase() === normSlugLow)) {
        mappedId = cleanStr(v);
        break;
      }
    }
  }
  if (mappedId === '__none__') {
    primaryBook = null;
    matchReason = 'unbound_explicit';
  } else if (mappedId) {
    const found = getWorldbook(userDirs, mappedId);
    if (found) {
      primaryBook = found;
      matchReason = 'explicit_bind';
    }
  }

  if (!primaryBook && matchReason !== 'unbound_explicit' && baseSlugSet.size > 0) {
    let baseMappedId = '';
    let matchedBaseNone = false;
    let matchedBaseBind = '';
    for (const bs of baseSlugSet) {
      const val = cleanStr(map[bs]);
      if (val === '__none__') {
        matchedBaseNone = true;
      } else if (val && !matchedBaseBind) {
        matchedBaseBind = val;
      }
    }
    if (!matchedBaseNone) {
      for (const [k, v] of Object.entries(map)) {
        const kBase = stripCardVersionSuffix(k);
        const kBaseSlug = kBase ? slugifyCardName(kBase) : '';
        if (
          (kBase && (baseSlugSet.has(kBase) || baseSlugLowSet.has(kBase.toLowerCase())))
          || (kBaseSlug && (baseSlugSet.has(kBaseSlug) || baseSlugLowSet.has(kBaseSlug.toLowerCase())))
        ) {
          const val = cleanStr(v);
          if (val === '__none__') {
            matchedBaseNone = true;
            break;
          }
          if (val && !matchedBaseBind) {
            matchedBaseBind = val;
          }
        }
      }
    }
    baseMappedId = matchedBaseNone ? '__none__' : matchedBaseBind;
    if (baseMappedId === '__none__') {
      primaryBook = null;
      matchReason = 'unbound_explicit';
    } else if (baseMappedId) {
      const found = getWorldbook(userDirs, baseMappedId);
      if (found) {
        primaryBook = found;
        matchReason = 'explicit_bind';
      }
    }
  }

  const allBooks = readAllWorldbooksSync(userDirs);

  // 2. boundCards 绑卡字段（精确匹配第一优先级 -> 大小写不敏感精确匹配 -> 剥离版本后缀二次比对）
  if (!primaryBook && matchReason !== 'unbound_explicit') {
    if (cleanSlug || normSlug) {
      const boundMatch = allBooks.find((b) => {
        const list = Array.isArray(b.boundCards) ? b.boundCards : [];
        return list.some((c) => {
          const cs = cleanStr(c);
          return cs === cleanSlug || (normSlug && slugifyCardName(cs) === normSlug);
        });
      }) || allBooks.find((b) => {
        const list = Array.isArray(b.boundCards) ? b.boundCards : [];
        return list.some((c) => {
          const cs = cleanStr(c);
          const csLow = cs.toLowerCase();
          return csLow === slugLow || (normSlugLow && slugifyCardName(cs).toLowerCase() === normSlugLow);
        });
      });
      if (boundMatch) {
        primaryBook = boundMatch;
        matchReason = 'bound_card';
      }
    }

    if (!primaryBook && baseSlugSet.size > 0) {
      const boundBaseMatch = allBooks.find((b) => {
        const list = Array.isArray(b.boundCards) ? b.boundCards : [];
        return list.some((c) => {
          const cs = cleanStr(c);
          if (!cs) return false;
          const csSlug = slugifyCardName(cs);
          const csBase = stripCardVersionSuffix(cs);
          const csBaseSlug = csBase ? slugifyCardName(csBase) : '';
          return (
            baseSlugSet.has(cs)
            || baseSlugLowSet.has(cs.toLowerCase())
            || baseSlugSet.has(csSlug)
            || baseSlugLowSet.has(csSlug.toLowerCase())
            || (csBase && (baseSlugSet.has(csBase) || baseSlugLowSet.has(csBase.toLowerCase())))
            || (csBaseSlug && (baseSlugSet.has(csBaseSlug) || baseSlugLowSet.has(csBaseSlug.toLowerCase())))
          );
        });
      });
      if (boundBaseMatch) {
        primaryBook = boundBaseMatch;
        matchReason = 'bound_card';
      }
    }

    // 3. cardAliases / b.name 别名匹配（精确匹配第一优先级 -> 剥离版本后缀二次比对）
    if (!primaryBook && (cleanName || cleanSlug)) {
      const probes = [cleanName, cleanSlug, normSlug].map((s) => s.toLowerCase()).filter(Boolean);
      const aliasMatch = allBooks.find((b) => {
        const bookNameLow = cleanStr(b.name).toLowerCase();
        const aliases = (b.cardAliases || []).map((a) => cleanStr(a).toLowerCase()).filter(Boolean);
        return probes.some((p) => (
          aliases.includes(p)
          || bookNameLow === p
          || bookNameLow === `${p} · 绘图世界书`
        ));
      });
      if (aliasMatch) {
        primaryBook = aliasMatch;
        matchReason = 'alias_match';
      }
    }

    if (!primaryBook && (baseName || baseSlugLowSet.size > 0)) {
      const baseProbes = Array.from(new Set([
        baseName.toLowerCase(),
        ...baseSlugLowSet,
      ].filter(Boolean)));
      const aliasBaseMatch = allBooks.find((b) => {
        const bookNameRaw = cleanStr(b.name);
        const bookNameLow = bookNameRaw.toLowerCase();
        const bookBaseLow = stripCardVersionSuffix(bookNameRaw.replace(/\s*·\s*绘图世界书$/i, '')).toLowerCase();
        const aliases = (b.cardAliases || []).map((a) => cleanStr(a)).filter(Boolean);
        const aliasLows = new Set();
        for (const a of aliases) {
          aliasLows.add(a.toLowerCase());
          const aBase = stripCardVersionSuffix(a).toLowerCase();
          if (aBase) aliasLows.add(aBase);
        }
        return baseProbes.some((p) => (
          aliasLows.has(p)
          || bookNameLow === p
          || bookNameLow === `${p} · 绘图世界书`
          || bookBaseLow === p
        ));
      });
      if (aliasBaseMatch) {
        primaryBook = aliasBaseMatch;
        matchReason = 'alias_match';
      }
    }
  }

  const globalBooks = allBooks.filter((b) => b.isGlobal === true && b.id !== primaryBook?.id);

  return {
    primaryBook,
    globalBooks,
    matchReason,
  };
}

const CJK_SINGLE_STOP_CHARS = new Set([
  '我', '你', '您', '他', '她', '它', '们', '的', '了', '着', '过',
  '在', '是', '有', '和', '与', '就', '都', '也', '而', '但', '却',
  '把', '被', '让', '给', '对', '向', '从', '到', '说', '道', '看',
  '想', '去', '来', '这', '那', '哪', '谁', '什', '么', '个', '一',
  '二', '三', '不', '没', '很', '太', '好', '大', '小', '中', '上',
  '下', '里', '外', '前', '后',
]);

const SKIP_EXTRACT_KEYS = new Set(['id', 'frame_id', 'rating', 'skipped', 'skip_reason', 'gender']);

function extractReadableTextFromValue(val, out = [], depth = 0) {
  if (depth > 6 || val == null) return out;
  if (typeof val === 'string') {
    const s = val.trim();
    if (s) out.push(s);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      extractReadableTextFromValue(item, out, depth + 1);
    }
    return out;
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (SKIP_EXTRACT_KEYS.has(k)) continue;
      extractReadableTextFromValue(v, out, depth + 1);
    }
  }
  return out;
}

function isPureAsciiKeyword(k) {
  return /^[a-z0-9][a-z0-9 _-]*$/i.test(k) && /[a-z0-9]/i.test(k);
}

function matchAsciiBounded(key, text) {
  const pattern = escapeRegExp(key).replace(/\s+/g, '\\s+');
  const re = new RegExp(`(?<![a-z0-9_-])${pattern}(?![a-z0-9_-])`, 'i');
  return re.test(text);
}

function matchKeyInText(key, rawText, expandedText = '') {
  const k = cleanStr(key);
  if (!k || !rawText) return false;
  if (isPureAsciiKeyword(k)) {
    if (matchAsciiBounded(k, rawText)) return true;
    return expandedText ? matchAsciiBounded(k, expandedText) : false;
  }
  const startsAscii = /^[a-z0-9]/i.test(k);
  const endsAscii = /[a-z0-9]$/i.test(k);
  if (startsAscii || endsAscii) {
    const prefix = startsAscii ? '(?<![a-z0-9_])' : '';
    const suffix = endsAscii ? '(?![a-z0-9_])' : '';
    const re = new RegExp(`${prefix}${escapeRegExp(k)}${suffix}`, 'i');
    if (re.test(rawText)) return true;
    return expandedText ? re.test(expandedText) : false;
  }
  const lowKey = k.toLowerCase();
  if (rawText.toLowerCase().includes(lowKey)) return true;
  if (expandedText && expandedText.toLowerCase().includes(lowKey)) return true;
  return false;
}

function matchCharNameInText(name, rawText) {
  const k = cleanStr(name);
  if (!k || !rawText) return false;
  if (/^[\u4e00-\u9fff]$/.test(k)) {
    if (CJK_SINGLE_STOP_CHARS.has(k)) return false;
    const esc = escapeRegExp(k);
    const re = new RegExp(
      `(?:^|[\\s\\p{P}小阿老])${esc}(?:$|[\\s\\p{P}的说问道笑叹看望走站坐抬低轻微啊呀呢吧吗姐哥弟妹君酱桑氏])`,
      'u',
    );
    return re.test(rawText);
  }
  if (/^[a-z]$/i.test(k)) {
    const re = new RegExp(`(?<![a-z0-9_-])${escapeRegExp(k)}(?![a-z0-9_-])`, 'i');
    return re.test(rawText);
  }
  return matchKeyInText(k, rawText, '');
}

function detectRxSignal(input = {}, storyboard = null, opts = {}) {
  const directRatings = [
    opts?.frameRating,
    opts?.hintRating,
    input?.frameRating,
    input?.hintRating,
    input?.rating,
  ];
  for (const rawR of directRatings) {
    const r = cleanStr(rawR).toUpperCase();
    if (r === 'R' || r === 'X') return true;
  }
  if (storyboard && Array.isArray(storyboard.frames)) {
    for (const f of storyboard.frames) {
      const r = String(f?.rating || '').toUpperCase();
      if (r === 'R' || r === 'X') return true;
    }
  }
  const rxProbe = [
    input?.targetText,
    input?.messageText,
    input?.mvuStateSummary,
    extractReadableTextFromValue(input?.stateVars).join('\n'),
    input?.userDemand,
  ].filter(Boolean).join('\n');
  return RX_SIGNAL_RE.test(rxProbe);
}

function buildRawCardFallbackBlock(input = {}) {
  const parts = [];
  if (cleanStr(input.cardName)) parts.push(`角色卡: ${cleanStr(input.cardName)}`);
  if (cleanStr(input.description)) parts.push(`设定描述: ${cleanStr(input.description).slice(0, 800)}`);
  if (cleanStr(input.personality)) parts.push(`性格特征: ${cleanStr(input.personality).slice(0, 300)}`);
  if (cleanStr(input.scenario)) parts.push(`初始场景: ${cleanStr(input.scenario).slice(0, 300)}`);
  if (cleanStr(input.userPersonaName) || cleanStr(input.userPersonaDesc)) {
    parts.push(`玩家档案: ${cleanStr(input.userPersonaName || 'User')} - ${cleanStr(input.userPersonaDesc).slice(0, 200)}`);
  }
  return parts.join('\n').slice(0, 1600);
}

function mapCharacterEntryToArchive(entry) {
  return {
    id: entry.id,
    name: entry.name,
    aliases: Array.isArray(entry.aliases) ? entry.aliases : [],
    gender: entry.gender || 'female',
    dna: entry.dnaTags || '',
    dnaTags: entry.dnaTags || '',
    accessories: '',
    default_uc: entry.defaultUc || '',
    negativeTags: entry.defaultUc || '',
    style_archetype: entry.appearanceCn || '',
    demeanor_baseline: '',
    posture_habit: '',
    outfits: (entry.baseOutfits || []).map((o) => ({
      name: o.label,
      label: o.label,
      scene_hint: o.sceneHint || '',
      tags: o.tagsEn || '',
      rating: normalizeRating(o.rating, 'S'),
    })),
    locked: Boolean(entry.locked),
  };
}

function resolvePlayerDisplayName(rawName, fallbackPersonaName = '') {
  const s = cleanStr(rawName);
  if (!s || /^\{\{\s*user\s*\}\}$/i.test(s)) {
    const fb = cleanStr(fallbackPersonaName);
    if (fb && !/^\{\{\s*user\s*\}\}$/i.test(fb)) return fb;
    return 'User';
  }
  return s;
}

function convertWorldbookToCardArchive(book, { cardSlug = '', cardName = '' } = {}) {
  if (!book || typeof book !== 'object') return null;
  const entries = Array.isArray(book.entries) ? book.entries : [];
  const characters = entries
    .filter((e) => e && e.kind === 'character' && e.enabled !== false && cleanStr(e.name))
    .map(mapCharacterEntryToArchive);

  const worldLore = entries.find((e) => e && e.kind === 'lore' && e.enabled !== false && e.category === 'world' && cleanStr(e.contentStep2));
  const worldTone = worldLore ? cleanStr(worldLore.contentStep2) : '';

  const rawPe = book.playerEntry && typeof book.playerEntry === 'object' ? book.playerEntry : null;
  const rawPePref = rawPe ? normalizeFramePreference(rawPe.framePreference, 'auto') : 'auto';
  const peHasContent = hasMeaningfulPlayerEntry(rawPe);
  const isRawPeHidden = Boolean(
    rawPe && (rawPePref === 'hidden' || (peHasContent && rawPe.enabled === false)),
  );
  const pe = (!isRawPeHidden && rawPe && peHasContent)
    ? rawPe
    : null;
  const prefNorm = isRawPeHidden
    ? 'hidden'
    : (pe ? rawPePref : (rawPe && rawPe.enabled !== false ? rawPePref : 'auto'));
  const isPlayerHidden = prefNorm === 'hidden';
  const resolvedName = resolvePlayerDisplayName(pe ? pe.name : (isRawPeHidden ? rawPe?.name : ''), '');

  const userPersona = pe ? {
    name: resolvedName,
    gender: pe.gender || 'other',
    dna: isPlayerHidden ? '' : (pe.dnaTags || ''),
    default_mode: mapPrefToLegacyMode(prefNorm),
    appearanceCn: isPlayerHidden ? '' : (pe.appearanceCn || ''),
  } : {
    name: resolvedName,
    gender: (isRawPeHidden ? rawPe?.gender : '') || 'other',
    dna: '',
    default_mode: isPlayerHidden ? 'hidden' : 'auto',
  };

  const player = {
    enabled: !isRawPeHidden,
    name: userPersona.name,
    gender: userPersona.gender,
    appearance: userPersona.dna,
    framePreference: prefNorm,
    appearanceCn: userPersona.appearanceCn || '',
  };

  return {
    cardSlug: cleanStr(cardSlug || book.boundCards?.[0] || ''),
    cardName: cleanStr(cardName || book.name || ''),
    locked: false,
    recommended_chain: cleanStr(book.recommendedChainId || ''),
    world_tone: worldTone,
    characters,
    user_persona: userPersona,
    player,
    sourceWorldbookId: book.id,
    updatedAt: book.updatedAt || new Date().toISOString(),
  };
}

function splitTagList(raw) {
  return String(raw || '')
    .split(/[,，\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveLoreTargetCharacters(lore, charPool) {
  const matchedNames = new Set();
  const explicitTargets = Array.isArray(lore?.targetCharacters) ? lore.targetCharacters : [];
  const loreHeaderTexts = [
    lore?.title || '',
    ...(Array.isArray(lore?.keys) ? lore.keys : []),
    ...(Array.isArray(lore?.secondaryKeys) ? lore.secondaryKeys : []),
  ].filter(Boolean);
  const combinedHeader = loreHeaderTexts.join('\n');

  for (const { entry } of charPool) {
    const charNames = [entry.name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
      .map((n) => cleanStr(n))
      .filter(Boolean);
    const charKeyList = Array.from(new Set(charNames.flatMap((n) => extractCharacterNameKeys(n))));
    if (explicitTargets.length > 0) {
      const charKeySet = new Set(charKeyList);
      if (explicitTargets.some((t) => extractCharacterNameKeys(t).some((k) => charKeySet.has(k)))) {
        matchedNames.add(entry.name);
        continue;
      }
    }
    if (combinedHeader && charKeyList.some((n) => matchCharNameInText(n, combinedHeader))) {
      matchedNames.add(entry.name);
    }
  }
  return Array.from(matchedNames);
}

function activateWorldbookContext({
  primaryBook = null,
  globalBooks = [],
  matchReason = 'none',
  input = {},
  storyboard = null,
  ratingCap = 'X',
  frameRating = '',
  hintRating = '',
} = {}) {
  const capNorm = String(ratingCap || 'X').trim().toLowerCase() === 'auto'
    ? 'X'
    : normalizeRating(ratingCap, 'X');
  const hasRxSignal = detectRxSignal(input, storyboard, { frameRating, hintRating });
  const allowRx = capNorm !== 'S' && hasRxSignal;

  const targetText = String(input?.targetText || input?.messageText || '');
  const recentMsgText = Array.isArray(input?.recentMessages)
    ? input.recentMessages.map((m) => m?.mes || m?.content || '').filter(Boolean).join('\n')
    : String(input?.recentMessages || input?.historyText || '');

  const baseParts = [
    input?.targetText,
    input?.messageText,
    input?.mvuStateSummary,
    extractReadableTextFromValue(input?.stateVars).join('\n'),
    input?.userDemand,
    recentMsgText,
  ].filter(Boolean);

  if (storyboard && Array.isArray(storyboard.frames) && storyboard.frames.length > 0) {
    const sbReadable = extractReadableTextFromValue(storyboard.frames).join('\n');
    if (sbReadable) baseParts.push(sbReadable);
  }

  const scanText = baseParts.join('\n');
  const expandedScanText = typeof expandChineseVisualSynonyms === 'function'
    ? expandChineseVisualSynonyms(scanText)
    : scanText;
  const expandedTargetText = typeof expandChineseVisualSynonyms === 'function'
    ? expandChineseVisualSynonyms(targetText)
    : targetText;

  // 合并词条池：主书优先，随后全局书（同时采集 enabledRoster 与 disabledRoster）
  const charPool = [];
  const lorePool = [];
  const seenCharNames = new Set();
  const enabledRoster = [];
  const enabledRosterByKey = new Map();
  const rawDisabledChars = [];
  const primaryEnabledExactNames = new Set();
  const primaryDisabledExactNames = new Set();

  const mergeOutfitsByLabel = (baseList = [], extraList = []) => {
    const out = Array.isArray(baseList) ? baseList.map((o) => ({ ...o })) : [];
    const seenLabels = new Map();
    out.forEach((o, idx) => {
      const lbl = cleanStr(o?.label || o?.name).toLowerCase();
      if (lbl && !seenLabels.has(lbl)) seenLabels.set(lbl, idx);
    });
    for (const o of (Array.isArray(extraList) ? extraList : [])) {
      const lbl = cleanStr(o?.label || o?.name).toLowerCase();
      if (!lbl || !seenLabels.has(lbl)) {
        if (lbl) seenLabels.set(lbl, out.length);
        out.push(o);
      } else {
        const idx = seenLabels.get(lbl);
        const exO = out[idx];
        const exTags = cleanStr(exO?.tagsEn);
        const newTags = cleanStr(o?.tagsEn);
        if (newTags && (!exTags || newTags.length > exTags.length)) {
          out[idx] = {
            ...exO,
            tagsEn: newTags,
            sceneHint: cleanStr(exO?.sceneHint) || cleanStr(o?.sceneHint),
          };
        } else if (!cleanStr(exO?.sceneHint) && cleanStr(o?.sceneHint)) {
          out[idx] = { ...exO, sceneHint: cleanStr(o.sceneHint) };
        }
      }
    }
    return out;
  };

  const collectFromBook = (book, isPrimary) => {
    if (!book || !Array.isArray(book.entries)) return;
    for (let i = 0; i < book.entries.length; i += 1) {
      const ent = book.entries[i];
      if (!ent) continue;
      if (ent.enabled === false) {
        if (ent.kind === 'character') {
          const disClean = cleanStr(ent.name);
          const disKey = normalizeExactNameKey(disClean);
          if (isPrimary && disKey) {
            primaryDisabledExactNames.add(disKey);
          }
          rawDisabledChars.push(ent);
        }
        continue;
      }
      if (ent.kind === 'character') {
        const cleanName = cleanStr(ent.name);
        if (!cleanName) continue;
        const keyName = normalizeExactNameKey(cleanName);
        if (isPrimary) {
          primaryEnabledExactNames.add(keyName);
        } else if (primaryDisabledExactNames.has(keyName) && !primaryEnabledExactNames.has(keyName)) {
          // 主书明确禁用的同名角色不得被全局附加书反向复活
          continue;
        }
        const entAliases = normalizeStringArray(ent.aliases || []).filter((a) => {
          const aKey = normalizeExactNameKey(a);
          if (!aKey || aKey === keyName) return false;
          if (!isPrimary && primaryDisabledExactNames.has(aKey) && !primaryEnabledExactNames.has(aKey)) return false;
          return true;
        });
        if (seenCharNames.has(keyName)) {
          const existingRoster = enabledRosterByKey.get(keyName);
          if (existingRoster) {
            const aliasSet = new Set(existingRoster.aliases.map((a) => normalizeExactNameKey(a)));
            for (const a of entAliases) {
              const al = normalizeExactNameKey(a);
              if (al && al !== keyName && !aliasSet.has(al)) {
                aliasSet.add(al);
                existingRoster.aliases.push(a);
              }
            }
            if (!existingRoster.gender && ent.gender) existingRoster.gender = ent.gender;
            const poolItem = charPool.find((cp) => normalizeExactNameKey(cp.entry?.name) === keyName);
            if (poolItem) {
              poolItem.entry = {
                ...poolItem.entry,
                aliases: [...existingRoster.aliases],
                gender: poolItem.entry.gender || ent.gender || '',
                dnaTags: poolItem.entry.dnaTags || ent.dnaTags || '',
                appearanceCn: poolItem.entry.appearanceCn || ent.appearanceCn || '',
                defaultUc: poolItem.entry.defaultUc || ent.defaultUc || '',
                baseOutfits: mergeOutfitsByLabel(poolItem.entry.baseOutfits, ent.baseOutfits),
              };
            }
          }
          continue;
        }
        seenCharNames.add(keyName);
        charPool.push({ entry: { ...ent, aliases: [...entAliases] }, isPrimary, idx: i });
        const rosterItem = {
          id: cleanStr(ent.id),
          name: cleanName,
          aliases: entAliases,
          gender: ent.gender || '',
          isPrimary: Boolean(isPrimary),
        };
        enabledRoster.push(rosterItem);
        enabledRosterByKey.set(keyName, rosterItem);
      } else {
        lorePool.push({ entry: ent, isPrimary, idx: i });
      }
    }
  };

  if (primaryBook) collectFromBook(primaryBook, true);
  for (const gb of (Array.isArray(globalBooks) ? globalBooks : [])) {
    collectFromBook(gb, false);
  }

  // 跨书/同书同名保护：enabledExactKeySet 仅收录启用角色的规范主名（绝不混入别名），避免全局别名反吞主书禁用角色；enabledAliasExactSet 用于剥离禁用角色上的撞名别名
  const enabledExactKeySet = new Set();
  const enabledAliasExactSet = new Set();
  for (const r of enabledRoster) {
    const exactLow = normalizeExactNameKey(r.name);
    if (exactLow) {
      enabledExactKeySet.add(exactLow);
      enabledAliasExactSet.add(exactLow);
    }
    for (const al of (r.aliases || [])) {
      const alLow = normalizeExactNameKey(al);
      if (alLow && !primaryDisabledExactNames.has(alLow)) {
        enabledAliasExactSet.add(alLow);
      }
    }
  }

  const disabledRoster = [];
  const disabledRosterByKey = new Map();
  for (const ent of rawDisabledChars) {
    const cleanName = cleanStr(ent.name);
    if (!cleanName) continue;
    const exactLow = normalizeExactNameKey(cleanName);
    if (enabledExactKeySet.has(exactLow)) continue;

    const safeAliases = normalizeStringArray(ent.aliases || []).filter((alias) => {
      const alLow = normalizeExactNameKey(alias);
      if (!alLow || alLow === exactLow) return false;
      return !enabledAliasExactSet.has(alLow);
    });

    const keyName = exactLow;
    const existingDisabled = disabledRosterByKey.get(keyName);
    if (existingDisabled) {
      const aliasSet = new Set(existingDisabled.aliases.map((a) => normalizeExactNameKey(a)));
      for (const a of safeAliases) {
        const al = normalizeExactNameKey(a);
        if (al && al !== keyName && !aliasSet.has(al)) {
          aliasSet.add(al);
          existingDisabled.aliases.push(a);
        }
      }
      continue;
    }

    const disabledItem = {
      id: cleanStr(ent.id),
      name: cleanName,
      aliases: safeAliases,
      gender: ent.gender || '',
    };
    disabledRoster.push(disabledItem);
    disabledRosterByKey.set(keyName, disabledItem);
  }

  const disabledExactKeySet = new Set();
  const disabledAllKeySet = new Set();
  for (const d of disabledRoster) {
    for (const n of [d.name, ...(d.aliases || [])]) {
      const exactLow = normalizeExactNameKey(n);
      if (exactLow) disabledExactKeySet.add(exactLow);
      for (const k of extractCharacterNameKeys(n)) {
        disabledAllKeySet.add(k);
      }
    }
  }

  // 从全局/在册启用角色的 aliases 中剥离撞车被主书禁用的名字，并建立 enabledKeySet
  const enabledKeySet = new Set();
  for (const r of enabledRoster) {
    if (!r.isPrimary && Array.isArray(r.aliases) && r.aliases.length > 0) {
      r.aliases = r.aliases.filter((a) => !disabledExactKeySet.has(normalizeExactNameKey(a)));
      const poolItem = charPool.find((cp) => cp.entry?.id === r.id && cp.entry?.name === r.name);
      if (poolItem) poolItem.entry.aliases = [...r.aliases];
    }
    for (const n of [r.name, ...(r.aliases || [])]) {
      for (const k of extractCharacterNameKeys(n)) {
        enabledKeySet.add(k);
      }
    }
  }

  // 1. 激活角色条目（支持带括号后缀条目通过裸名在正文中激活，同时避免与已禁用独立原名冲突）
  const directMatchedChars = [];
  const unmatchedPoolChars = [];
  for (const { entry } of charPool) {
    const rawNames = [entry.name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].filter(Boolean);
    const probeNames = [];
    const probeSeen = new Set();
    for (const rn of rawNames) {
      const rnLow = cleanStr(rn).toLowerCase().replace(/\s+/g, ' ');
      if (rnLow && !probeSeen.has(rnLow)) {
        probeSeen.add(rnLow);
        probeNames.push(rn);
      }
      for (const k of extractCharacterNameKeys(rn)) {
        if (!probeSeen.has(k) && !disabledExactKeySet.has(k)) {
          probeSeen.add(k);
          probeNames.push(k);
        }
      }
    }
    const hitInText = probeNames.some((n) => matchCharNameInText(n, scanText));
    if (entry.triggerMode === 'constant' || hitInText) {
      directMatchedChars.push(entry);
    } else {
      unmatchedPoolChars.push(entry);
    }
  }

  const smallRosterCandidateMode = directMatchedChars.length === 0 && charPool.length > 0 && charPool.length <= 3;
  const activatedCharacters = smallRosterCandidateMode
    ? charPool.map((item) => item.entry)
    : directMatchedChars;
  const candidateCharacters = smallRosterCandidateMode
    ? []
    : (charPool.length <= 3 ? unmatchedPoolChars : []);

  // 2. 激活 Lore 词条（常驻 + 绿灯关键词，并过滤全员已禁用的角色专属 Lore）
  const constantLore = [];
  const matchedKeywordCandidates = [];

  for (let i = 0; i < lorePool.length; i += 1) {
    const { entry, isPrimary } = lorePool[i];
    if (entry.ratingGate === 'rx_only' && !allowRx) continue;
    const targetChars = Array.isArray(entry.targetCharacters) ? entry.targetCharacters.filter(Boolean) : [];
    if (targetChars.length > 0) {
      const anyEnabledTarget = targetChars.some((t) => {
        const tKeys = extractCharacterNameKeys(t);
        return tKeys.some((k) => enabledExactKeySet.has(k) || (enabledKeySet.has(k) && !disabledExactKeySet.has(k)));
      });
      const anyDisabledTarget = targetChars.some((t) => extractCharacterNameKeys(t).some((k) => disabledAllKeySet.has(k)));
      if (!anyEnabledTarget && anyDisabledTarget) continue;
    }

    if (entry.triggerMode === 'constant') {
      constantLore.push({ entry, isPrimary, order: Number(entry.order) || 0, seq: i });
      continue;
    }

    const keys = Array.isArray(entry.keys) ? entry.keys.filter(Boolean) : [];
    if (keys.length === 0) continue;

    const primaryHit = keys.some((k) => matchKeyInText(k, scanText, expandedScanText));
    if (!primaryHit) continue;

    const secondaryKeys = Array.isArray(entry.secondaryKeys) ? entry.secondaryKeys.filter(Boolean) : [];
    if (secondaryKeys.length > 0) {
      const secHit = secondaryKeys.some((k) => matchKeyInText(k, scanText, expandedScanText));
      if (!secHit) continue;
    }

    const excludeKeys = Array.isArray(entry.excludeKeys) ? entry.excludeKeys.filter(Boolean) : [];
    if (excludeKeys.length > 0) {
      const exHit = excludeKeys.some((k) => matchKeyInText(k, scanText, ''));
      if (exHit) continue;
    }

    const directHitTarget = keys.some((k) => matchKeyInText(k, targetText, expandedTargetText));
    matchedKeywordCandidates.push({
      entry,
      isPrimary,
      directHitTarget,
      order: Number(entry.order) || 0,
      seq: i,
    });
  }

  // 互斥组裁决：同一非空 mutexGroup 仅留「当楼正文直接命中」且 order 最大的唯一 1 条
  const mutexGroups = new Map();
  const nonMutexCandidates = [];
  for (const cand of matchedKeywordCandidates) {
    const mg = cleanStr(cand.entry.mutexGroup).toLowerCase();
    if (!mg) {
      nonMutexCandidates.push(cand);
      continue;
    }
    const list = mutexGroups.get(mg) || [];
    list.push(cand);
    mutexGroups.set(mg, list);
  }

  const cmpCandidate = (a, b) => {
    if (a.directHitTarget !== b.directHitTarget) return a.directHitTarget ? -1 : 1;
    if (b.order !== a.order) return b.order - a.order;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.seq - b.seq;
  };

  const postMutexCandidates = [...nonMutexCandidates];
  for (const groupList of mutexGroups.values()) {
    groupList.sort(cmpCandidate);
    if (groupList[0]) postMutexCandidates.push(groupList[0]);
  }

  // 按 order 降序截取前 maxTriggeredEntries 条绿灯条目
  postMutexCandidates.sort((a, b) => {
    if (b.order !== a.order) return b.order - a.order;
    if (a.directHitTarget !== b.directHitTarget) return a.directHitTarget ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.seq - b.seq;
  });

  const maxTriggered = primaryBook?.maxTriggeredEntries || globalBooks?.[0]?.maxTriggeredEntries || 8;
  const selectedKeywordLore = postMutexCandidates.slice(0, clamp(maxTriggered, 1, 30));

  constantLore.sort((a, b) => (b.order - a.order) || (a.seq - b.seq));
  const activatedLore = [...constantLore, ...selectedKeywordLore].map((x) => x.entry);

  // 3. 组装 Step 2 / Step 3 块与护栏集合（保留扁平集合兼容，并按角色隔离 characterGuards / globalLoreGuards）
  const step2Lines = [];
  const step3Lines = [];
  const extraProtectedSet = new Set();
  const stripUcSet = new Set();
  const globalLoreProtectedSet = new Set();
  const globalLoreStripUcSet = new Set();
  const charGuardSets = new Map();

  for (const char of activatedCharacters) {
    if (char?.name && !charGuardSets.has(char.name)) {
      charGuardSets.set(char.name, { protectedSet: new Set(), stripUcSet: new Set() });
    }
  }

  let worldTone = '';
  for (const lore of activatedLore) {
    if (lore.category === 'world' && !worldTone && cleanStr(lore.contentStep2)) {
      worldTone = cleanStr(lore.contentStep2);
    }
    if (lore.injectStep2 && cleanStr(lore.contentStep2)) {
      const catLabel = CATEGORY_LABELS[lore.category] || '设定';
      step2Lines.push(`[${catLabel}] ${lore.title}\n${cleanStr(lore.contentStep2)}`);
    }
    if (lore.injectStep3 && cleanStr(lore.contentStep3)) {
      step3Lines.push(`[${lore.title}] ${cleanStr(lore.contentStep3)}`);
    }

    const pTags = splitTagList(lore.protectedTags);
    const sTags = splitTagList(lore.stripUcTags);
    for (const pt of pTags) extraProtectedSet.add(pt);
    for (const su of sTags) stripUcSet.add(su);

    if (pTags.length > 0 || sTags.length > 0) {
      const owners = resolveLoreTargetCharacters(lore, charPool);
      if (owners.length > 0) {
        for (const ownerName of owners) {
          if (!charGuardSets.has(ownerName)) {
            charGuardSets.set(ownerName, { protectedSet: new Set(), stripUcSet: new Set() });
          }
          const bucket = charGuardSets.get(ownerName);
          for (const pt of pTags) bucket.protectedSet.add(pt);
          for (const su of sTags) bucket.stripUcSet.add(su);
        }
      } else {
        for (const pt of pTags) globalLoreProtectedSet.add(pt);
        for (const su of sTags) globalLoreStripUcSet.add(su);
      }
    }
  }

  const step2LoreBlock = step2Lines.join('\n\n');
  const step3LoreBlock = step3Lines.join('\n');

  // 4. 组装与下游兼容的 resolvedArchive
  const rawPrimaryPlayer = primaryBook?.playerEntry || null;
  const primaryPlayerPref = rawPrimaryPlayer ? normalizeFramePreference(rawPrimaryPlayer.framePreference, 'auto') : 'auto';
  const primaryPlayerHasContent = hasMeaningfulPlayerEntry(rawPrimaryPlayer);
  const primaryPlayerLockedHidden = Boolean(
    rawPrimaryPlayer && (
      primaryPlayerPref === 'hidden'
      || (primaryPlayerHasContent && rawPrimaryPlayer.enabled === false)
    ),
  );
  const globalPlayerCandidates = (globalBooks || [])
    .map((b) => b.playerEntry)
    .filter((pe) => pe && hasMeaningfulPlayerEntry(pe));
  const rawGlobalPlayer = globalPlayerCandidates
    .find((pe) => pe.enabled !== false && normalizeFramePreference(pe.framePreference, 'auto') !== 'hidden') || null;
  const globalPlayerLockedHidden = !rawGlobalPlayer && globalPlayerCandidates.some(
    (pe) => pe.enabled === false || normalizeFramePreference(pe.framePreference, 'auto') === 'hidden',
  );
  const anyPlayerLockedHidden = primaryPlayerLockedHidden || (!primaryPlayerHasContent && globalPlayerLockedHidden);
  const activePlayerSource = anyPlayerLockedHidden
    ? null
    : ((rawPrimaryPlayer && rawPrimaryPlayer.enabled !== false && primaryPlayerHasContent)
      ? rawPrimaryPlayer
      : rawGlobalPlayer);
  const activePrefNorm = anyPlayerLockedHidden
    ? 'hidden'
    : (activePlayerSource
      ? normalizeFramePreference(activePlayerSource.framePreference, 'auto')
      : (rawPrimaryPlayer && rawPrimaryPlayer.enabled !== false ? primaryPlayerPref : 'auto'));
  const isActivePlayerHidden = activePrefNorm === 'hidden' || anyPlayerLockedHidden;

  const hiddenPlayerRef = primaryPlayerLockedHidden
    ? rawPrimaryPlayer
    : (globalPlayerLockedHidden ? globalPlayerCandidates[0] : null);
  const userPersona = activePlayerSource
    ? {
      name: resolvePlayerDisplayName(activePlayerSource.name, input?.userPersonaName),
      gender: activePlayerSource.gender || 'other',
      dna: isActivePlayerHidden ? '' : (activePlayerSource.dnaTags || ''),
      default_mode: mapPrefToLegacyMode(activePrefNorm),
      appearanceCn: isActivePlayerHidden ? '' : (activePlayerSource.appearanceCn || ''),
    }
    : {
      name: resolvePlayerDisplayName(anyPlayerLockedHidden ? hiddenPlayerRef?.name : '', input?.userPersonaName),
      gender: (anyPlayerLockedHidden ? hiddenPlayerRef?.gender : '') || 'other',
      dna: '',
      default_mode: anyPlayerLockedHidden ? 'hidden' : 'auto',
    };

  const player = {
    enabled: !anyPlayerLockedHidden,
    name: userPersona.name,
    gender: userPersona.gender,
    appearance: userPersona.dna,
    framePreference: activePrefNorm,
    appearanceCn: userPersona.appearanceCn || '',
  };

  const fallbackMode = (!primaryBook && charPool.length === 0)
    ? 'raw_card'
    : (primaryBook ? 'worldbook' : 'global_only');

  const rawCardFallbackBlock = fallbackMode === 'raw_card' ? buildRawCardFallbackBlock(input) : '';

  const resolvedArchive = {
    cardSlug: cleanStr(input?.cardSlug || ''),
    cardName: cleanStr(input?.cardName || primaryBook?.name || ''),
    locked: false,
    recommended_chain: cleanStr(primaryBook?.recommendedChainId || ''),
    world_tone: worldTone,
    characters: activatedCharacters.map(mapCharacterEntryToArchive),
    user_persona: userPersona,
    player,
    sourceWorldbookId: primaryBook?.id || '',
    updatedAt: new Date().toISOString(),
  };

  const extraProtectedTags = Array.from(extraProtectedSet);
  const stripUcTags = Array.from(stripUcSet);
  const characterGuards = {};
  for (const [charName, bucket] of charGuardSets.entries()) {
    characterGuards[charName] = {
      protectedTags: Array.from(bucket.protectedSet),
      stripUcTags: Array.from(bucket.stripUcSet),
    };
  }
  const globalLoreGuards = {
    protectedTags: Array.from(globalLoreProtectedSet),
    stripUcTags: Array.from(globalLoreStripUcSet),
  };

  const isSmallRosterFallback = Boolean(smallRosterCandidateMode);
  const directMatchedCharacterNames = directMatchedChars.map((c) => c.name);

  const activeSummary = {
    fallbackMode,
    matchReason,
    primaryBookId: primaryBook?.id || '',
    primaryBookName: primaryBook?.name || '',
    globalBookIds: (globalBooks || []).map((b) => b.id),
    globalBookNames: (globalBooks || []).map((b) => b.name),
    enabledRoster,
    disabledRoster,
    isSmallRosterFallback,
    directMatchedCharacterNames,
    activatedCharacters: activatedCharacters.map((c) => ({
      id: c.id,
      name: c.name,
      triggerMode: c.triggerMode,
    })),
    candidateCharacters: candidateCharacters.map((c) => ({
      id: c.id,
      name: c.name,
      triggerMode: c.triggerMode,
    })),
    activatedLore: activatedLore.map((e) => ({
      id: e.id,
      title: e.title,
      category: e.category,
      triggerMode: e.triggerMode,
      injectStep2: e.injectStep2,
      injectStep3: e.injectStep3,
    })),
  };

  return {
    fallbackMode,
    rawCardFallbackBlock,
    step2LoreBlock,
    step3LoreBlock,
    extraProtectedTags,
    stripUcTags,
    characterGuards,
    globalLoreGuards,
    enabledRoster,
    disabledRoster,
    isSmallRosterFallback,
    directMatchedCharacterNames,
    candidateCharacters: candidateCharacters.map(mapCharacterEntryToArchive),
    worldbookGuards: {
      extraProtectedTags,
      stripUcTags,
      characterGuards,
      globalLoreGuards,
    },
    resolvedArchive,
    activeSummary,
  };
}

/* ============================================================================
 * 三格式智能导入器（.cinebook.json / 旧档或pack / 酒馆原生世界书）
 * ============================================================================ */

function inferLoreCategoryFromText(title, content) {
  const hay = `${title || ''}\n${content || ''}`.toLowerCase();
  if (/衣|服|裙|装|穿搭|outfit|dress|coat|uniform|lingerie|swimsuit/.test(hay)) return 'outfit';
  if (/道具|物品|武器|饰品|剑|枪|杯|prop|weapon|item/.test(hay)) return 'prop';
  if (/地点|场所|房间|书房|咖啡|街道|建筑|室内|室外|location|room|cafe|forest|city/.test(hay)) return 'location';
  if (/规则|禁令|画风|构图|禁忌|rule|camera|lighting/.test(hay)) return 'rule';
  if (/互动|姿势|体位|play|pose/.test(hay)) return 'play';
  return 'world';
}

function convertTavernEntryToLore(rawEnt, idx = 0) {
  const e = rawEnt && typeof rawEnt === 'object' ? rawEnt : {};
  const content = String(e.content ?? e.text ?? '').trim();
  const keys = normalizeStringArray(e.key !== undefined ? e.key : (e.keys !== undefined ? e.keys : []));
  const secondaryKeys = normalizeStringArray(e.keysecondary !== undefined ? e.keysecondary : (e.secondaryKeys !== undefined ? e.secondaryKeys : []));
  const title = cleanStr(e.comment || e.name || e.title || keys[0] || `导入条目 ${idx + 1}`);
  const enabled = e.disable !== undefined ? !Boolean(e.disable) : (e.enabled !== undefined ? Boolean(e.enabled) : true);
  const triggerMode = e.constant ? 'constant' : 'keyword';
  const order = Number.isFinite(Number(e.order)) ? Math.round(Number(e.order)) : 100;

  const lang = classifyEnCnText(content);
  const injectStep2 = lang === 'zh' || lang === 'mixed';
  const injectStep3 = lang === 'en' || lang === 'mixed';

  return normalizeWorldbookEntry({
    id: cleanStr(e.uid != null ? `st_${e.uid}` : `st_${idx + 1}`),
    kind: 'lore',
    title,
    category: inferLoreCategoryFromText(title, content),
    enabled,
    locked: false,
    source: 'manual',
    order,
    triggerMode,
    keys,
    secondaryKeys,
    excludeKeys: [],
    ratingGate: 'all',
    mutexGroup: '',
    injectStep2,
    injectStep3,
    contentStep2: injectStep2 ? content : '',
    contentStep3: injectStep3 ? content : '',
    protectedTags: '',
    stripUcTags: '',
  }, idx);
}

function parseImportedWorldbook(rawData, options = {}) {
  let obj = rawData;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed) throw new Error('导入内容为空');
    obj = JSON.parse(trimmed);
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('无效的世界书 JSON 数据');
  }

  const bindSlug = cleanStr(options.bindCardSlug || '');
  const bindName = cleanStr(options.bindCardName || '');
  const preferredName = cleanStr(options.name || '');

  // 格式 3A: 数组（前端 currentCardBundle.worldbookEntries）
  if (Array.isArray(obj)) {
    const entries = obj
      .filter((e) => e && typeof e === 'object' && cleanStr(e.content ?? e.text))
      .map((e, idx) => convertTavernEntryToLore(e, idx));
    const book = normalizeWorldbook({
      name: preferredName || (bindName ? `${bindName} · 绘图世界书` : '酒馆世界书导入'),
      boundCards: bindSlug ? [bindSlug] : [],
      cardAliases: bindName && bindName !== bindSlug ? [bindName] : [],
      entries,
    });
    return { sourceType: 'tavern_worldbook_array', book };
  }

  const inner = (obj.worldbook && typeof obj.worldbook === 'object' && !Array.isArray(obj.worldbook))
    ? obj.worldbook
    : ((obj.book && typeof obj.book === 'object' && !Array.isArray(obj.book)) ? obj.book : obj);

  // 格式 3B: { worldbookEntries: [...] }
  if (Array.isArray(inner.worldbookEntries)) {
    const entries = inner.worldbookEntries
      .filter((e) => e && typeof e === 'object' && cleanStr(e.content ?? e.text))
      .map((e, idx) => convertTavernEntryToLore(e, idx));
    const book = normalizeWorldbook({
      name: preferredName || cleanStr(inner.name) || (bindName ? `${bindName} · 绘图世界书` : '酒馆世界书导入'),
      boundCards: bindSlug ? [bindSlug] : [],
      cardAliases: bindName && bindName !== bindSlug ? [bindName] : [],
      entries,
    });
    return { sourceType: 'tavern_worldbook_array', book };
  }

  // 格式 3C: 酒馆原生世界书字典格式 { entries: { "0": { uid, key, ... } } }
  if (inner.entries && typeof inner.entries === 'object' && !Array.isArray(inner.entries)) {
    const rawList = Object.values(inner.entries).filter((e) => e && typeof e === 'object' && cleanStr(e.content ?? e.text));
    const entries = rawList.map((e, idx) => convertTavernEntryToLore(e, idx));
    const book = normalizeWorldbook({
      name: preferredName || cleanStr(inner.name) || (bindName ? `${bindName} · 绘图世界书` : '酒馆原生世界书导入'),
      description: cleanStr(inner.description || '从 SillyTavern 原生世界书导入'),
      boundCards: bindSlug ? [bindSlug] : [],
      cardAliases: bindName && bindName !== bindSlug ? [bindName] : [],
      entries,
    });
    return { sourceType: 'tavern_native_worldbook', book };
  }

  // 格式 1 与 3D: 检查 entries 数组属于酒馆提取条目还是绘幕 .cinebook.json
  if (Array.isArray(inner.entries)) {
    const looksLikeTavernArray = inner.entries.length > 0 && inner.entries.every((e) => (
      e
      && typeof e === 'object'
      && (e.content !== undefined || e.text !== undefined)
      && e.kind === undefined
      && e.contentStep2 === undefined
      && e.contentStep3 === undefined
      && e.dnaTags === undefined
    ));
    if (looksLikeTavernArray) {
      const entries = inner.entries
        .filter((e) => cleanStr(e.content ?? e.text))
        .map((e, idx) => convertTavernEntryToLore(e, idx));
      const book = normalizeWorldbook({
        name: preferredName || cleanStr(inner.name) || (bindName ? `${bindName} · 绘图世界书` : '酒馆世界书导入'),
        description: cleanStr(inner.description || '从 SillyTavern 世界书条目导入'),
        boundCards: bindSlug ? [bindSlug] : [],
        cardAliases: bindName && bindName !== bindSlug ? [bindName] : [],
        entries,
      });
      return { sourceType: 'tavern_worldbook_array', book };
    }

    const cloned = deepClone(inner);
    if (preferredName) cloned.name = preferredName;
    if (bindSlug && (!Array.isArray(cloned.boundCards) || !cloned.boundCards.includes(bindSlug))) {
      cloned.boundCards = [...(cloned.boundCards || []), bindSlug];
    }
    if (bindName && bindName !== bindSlug && (!Array.isArray(cloned.cardAliases) || !cloned.cardAliases.includes(bindName))) {
      cloned.cardAliases = [...(cloned.cardAliases || []), bindName];
    }
    const book = normalizeWorldbook(cloned);
    return { sourceType: 'cinebook', book };
  }

  // 格式 2A: pack.json
  if (Array.isArray(inner.wardrobe_hints) || Array.isArray(inner.location_hints) || inner.prompt_addendum !== undefined || Array.isArray(inner.card_aliases)) {
    const book = convertPackToWorldbook(inner);
    if (preferredName) book.name = preferredName;
    if (bindSlug && !book.boundCards.includes(bindSlug)) book.boundCards.push(bindSlug);
    return { sourceType: 'cineframe_pack', book };
  }

  // 格式 2B: 旧版绘幕 cardProfile / cardArchive
  if (Array.isArray(inner.characters) || inner.world_tone !== undefined || inner.user_persona !== undefined || inner.player !== undefined || inner.cardSlug !== undefined) {
    const book = convertLegacyCardToWorldbook(inner, bindSlug || inner.cardSlug || inner.cardName || 'imported_card');
    if (preferredName) book.name = preferredName;
    if (bindSlug && !book.boundCards.includes(bindSlug)) book.boundCards.push(bindSlug);
    return { sourceType: 'legacy_card_archive', book };
  }

  throw new Error('无法识别导入的世界书格式（支持 .cinebook.json、旧版绘幕卡档/pack、酒馆原生世界书 JSON）');
}

module.exports = {
  CATEGORY_LABELS,
  sanitizeBookId,
  normalizeWorldbookEntry,
  normalizePlayerEntry,
  normalizeWorldbook,
  summarizeWorldbook,
  getWorldbooksDir,
  getWorldbookFilePath,
  listWorldbooks,
  getWorldbook,
  inspectWorldbookFile,
  saveWorldbook,
  deleteWorldbook,
  migrateLegacyCardsAndPacks,
  waitForPendingConfigSave,
  resolveWorldbooksForCard,
  activateWorldbookContext,
  convertWorldbookToCardArchive,
  convertLegacyCardToWorldbook,
  convertPackToWorldbook,
  parseImportedWorldbook,
};
