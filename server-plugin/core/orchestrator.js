'use strict';

const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const {
  createDefaultConfig,
  normalizeConfig,
  ensureUserChainsInitialized,
  maskConfigSecrets,
  mergeIncomingConfig,
  collectConfigSecrets,
  redactSecrets,
  normalizeCardArchive,
  normalizeStoryboardPlan,
  normalizeExpandedPrompt,
  normalizeEnrichmentLevel,
  normalizePromptFormat,
  normalizeTriggerScope,
  enforceStoryboardCharacterScope,
} = require('./schema-guard');
const { buildMessagesFromPromptSpec } = require('./llm-gateway');
const { listChains, findChainById, compileForNai, compileForComfyUi } = require('./dialect-compiler');
const { generateViaNai } = require('./engine-nai');
const { generateViaComfyUi } = require('./engine-comfyui');
const {
  findMatchingPacks,
  applyPacksToArchive,
  buildPackContextAddendum,
  runHooks,
} = require('./pack-registry');
const {
  slugifyCardName,
  readCardArchiveSync,
  saveCardArchive,
  parseStep1Output,
} = require('./step1-card-recognizer');
const {
  migrateLegacyCardsAndPacks,
  resolveWorldbooksForCard,
  activateWorldbookContext,
  convertWorldbookToCardArchive,
} = require('./worldbook-engine');
const {
  buildStep2PromptPayload,
  parseStep2Output,
  runStep2Storyboard,
} = require('./step2-storyboard');
const {
  buildStep3PromptPayload,
  parseStep3Output,
  runStep3Expand,
} = require('./step3-prompt-expander');

const FALLBACK_DATA_ROOT = path.resolve(__dirname, '..', '.data');
const MAX_JOBS_RETAINED = 120;
const MAX_COMPLETED_JOBS_RETAINED = 60;

const eventBus = new EventEmitter();
eventBus.setMaxListeners(100);

const jobsMap = new Map();
const jobAbortControllers = new Map();
const sessionRecentShots = new Map();
const MAX_SESSION_SHOT_CARDS = 200;
const fileLockTails = new Map();

async function withFileLock(filePath, fn) {
  const key = path.resolve(String(filePath || ''));
  const tail = fileLockTails.get(key) || Promise.resolve();
  const next = tail.then(() => fn(), () => fn());
  const settled = next.then(() => {}, () => {});
  fileLockTails.set(key, settled);
  try {
    return await next;
  } finally {
    if (fileLockTails.get(key) === settled) {
      fileLockTails.delete(key);
    }
  }
}

function makeRecentShotsBucketKey(cardSlug, ownerKey = '', chatId = '') {
  const slug = slugifyCardName(cardSlug || 'default_card');
  const owner = String(ownerKey || 'default').trim() || 'default';
  const chat = String(chatId || 'default').trim() || 'default';
  return `${owner}::${chat}::${slug}`;
}

function getRecentShots(cardSlug, ownerKey = '', chatId = '') {
  const bucketKey = makeRecentShotsBucketKey(cardSlug, ownerKey, chatId);
  const list = sessionRecentShots.get(bucketKey);
  return Array.isArray(list) ? list.map((s) => ({ ...s })) : [];
}

function recordRecentShots(cardSlug, storyboard, { ownerKey = '', chatId = '', mesId = null } = {}) {
  if (!storyboard || storyboard.skipped || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0) {
    return;
  }
  const bucketKey = makeRecentShotsBucketKey(cardSlug, ownerKey, chatId);
  const newShots = storyboard.frames
    .map((f) => ({
      floor: mesId ?? null,
      mesId: mesId ?? null,
      shot: String(f?.camera?.shot || '').trim(),
      angle: String(f?.camera?.angle || '').trim(),
    }))
    .filter((s) => s.shot || s.angle);
  if (newShots.length === 0) return;

  const prev = sessionRecentShots.get(bucketKey) || [];
  const next = prev.concat(newShots).slice(-4);
  sessionRecentShots.delete(bucketKey);
  sessionRecentShots.set(bucketKey, next);
  if (sessionRecentShots.size > MAX_SESSION_SHOT_CARDS) {
    const oldestKey = sessionRecentShots.keys().next().value;
    if (oldestKey) sessionRecentShots.delete(oldestKey);
  }
}

// 串行生图防限流队列
let renderQueueTail = Promise.resolve();
let lastNaiFinishedAt = 0;

function isHttpRequestLike(obj) {
  return Boolean(obj && typeof obj === 'object' && ('method' in obj || 'headers' in obj || 'url' in obj));
}

function resolveUserDirs(reqOrDirs) {
  const isHttpReq = isHttpRequestLike(reqOrDirs);
  const dirs = reqOrDirs?.user?.directories || reqOrDirs?.directories || (isHttpReq ? null : reqOrDirs) || {};
  const rawRoot = dirs.root || dirs.userRoot || '';
  if (isHttpReq && !rawRoot) {
    throw Object.assign(new Error('未识别到当前用户目录，拒绝访问默认公共目录'), {
      statusCode: 401,
      code: 'ERR_USER_CONTEXT_MISSING',
    });
  }
  const userRoot = rawRoot ? path.resolve(rawRoot) : FALLBACK_DATA_ROOT;
  const userImages = dirs.userImages ? path.resolve(dirs.userImages) : path.join(userRoot, 'user_images');
  return {
    ownerKey: userRoot,
    userRoot,
    userImages,
    cineframeDir: path.join(userRoot, 'cineframe'),
    imagesBaseDir: path.join(userImages, 'cineframe'),
  };
}

async function atomicWriteJson(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const rand = Math.random().toString(36).slice(2, 8);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${rand}`;
  await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmpPath, filePath);
}

function getConfigPath(userDirs) {
  return path.join(userDirs.cineframeDir, 'config.json');
}

function loadUserConfig(userDirs) {
  const cfgPath = getConfigPath(userDirs);
  if (!fs.existsSync(cfgPath)) {
    return ensureUserChainsInitialized(createDefaultConfig());
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return normalizeConfig(raw);
  } catch {
    try {
      const backupPath = `${cfgPath}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(cfgPath, backupPath);
    } catch {
      // ignore backup failure
    }
    const fallback = ensureUserChainsInitialized(createDefaultConfig());
    Object.defineProperty(fallback, '_degraded', {
      value: true,
      enumerable: false,
      configurable: true,
    });
    return fallback;
  }
}

async function saveUserConfig(userDirs, incomingCfgOrPatch, options = {}) {
  const cfgPath = getConfigPath(userDirs);
  return withFileLock(cfgPath, async () => {
    const prev = loadUserConfig(userDirs);
    if (prev._degraded && options.autoWrite) {
      return prev;
    }
    const incoming = typeof incomingCfgOrPatch === 'function'
      ? await incomingCfgOrPatch(prev)
      : incomingCfgOrPatch;
    const merged = mergeIncomingConfig(prev, incoming);
    await atomicWriteJson(cfgPath, merged);
    return merged;
  });
}

/* ============================================================================
 * 角色档案 CRUD
 * ============================================================================ */

function listCards(userDirs) {
  const cardsDir = path.join(userDirs.cineframeDir, 'cards');
  if (!fs.existsSync(cardsDir)) return [];
  const files = fs.readdirSync(cardsDir).filter((f) => f.endsWith('.json'));
  const items = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(cardsDir, file), 'utf8'));
      const slug = path.basename(file, '.json');
      items.push({
        cardSlug: data.cardSlug || slug,
        cardName: data.cardName || slug,
        locked: Boolean(data.locked),
        recommended_chain: data.recommended_chain || '',
        characterCount: Array.isArray(data.characters) ? data.characters.length : 0,
        characters: (data.characters || []).map((c) => ({
          id: c.id,
          name: c.name,
          gender: c.gender,
          locked: Boolean(c.locked),
        })),
        updatedAt: data.updatedAt || '',
      });
    } catch {
      // ignore corrupted card cache
    }
  }
  items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return items;
}

function ensureWorldbookMigration(userDirs, cfg = null) {
  if (!userDirs?.cineframeDir) return { migratedCount: 0, updatedConfig: false, skipped: true };
  const targetCfg = cfg || loadUserConfig(userDirs);
  return migrateLegacyCardsAndPacks(userDirs, targetCfg);
}

function resolveStageWorldbookContext({ input = {}, cfg = {}, userDirs, storyboard = null } = {}) {
  const { primaryBook, globalBooks, matchReason } = resolveWorldbooksForCard({
    cardSlug: input.cardSlug,
    cardName: input.cardName,
    cfg,
    userDirs,
  });
  const worldbookCtx = activateWorldbookContext({
    primaryBook,
    globalBooks,
    matchReason,
    input,
    storyboard,
    ratingCap: input.ratingCap || cfg.ratingCap || 'X',
  });
  return {
    primaryBook,
    globalBooks,
    matchReason,
    worldbookCtx,
    resolvedArchive: worldbookCtx.resolvedArchive,
  };
}

function getCard(userDirs, cardSlug) {
  const cfg = loadUserConfig(userDirs);
  ensureWorldbookMigration(userDirs, cfg);
  const { primaryBook } = resolveWorldbooksForCard({ cardSlug, cardName: cardSlug, cfg, userDirs });
  if (primaryBook) {
    return convertWorldbookToCardArchive(primaryBook, { cardSlug });
  }
  return readCardArchiveSync(userDirs.cineframeDir, cardSlug);
}

async function saveCard(userDirs, cardSlug, rawArchive) {
  const slug = slugifyCardName(cardSlug || rawArchive?.cardSlug || rawArchive?.cardName);
  const existing = readCardArchiveSync(userDirs.cineframeDir, slug);
  const normalized = normalizeCardArchive(
    Object.assign({}, rawArchive, { cardSlug: slug, _forceManualEdit: true }),
    existing,
  );
  await saveCardArchive(userDirs.cineframeDir, slug, normalized);
  return normalized;
}

async function deleteCard(userDirs, cardSlug) {
  const slug = slugifyCardName(cardSlug);
  const p = path.join(userDirs.cineframeDir, 'cards', `${slug}.json`);
  if (fs.existsSync(p)) {
    await fsp.unlink(p);
    return true;
  }
  return false;
}

/* ============================================================================
 * 画廊历史索引 CRUD
 * ============================================================================ */

function getHistoryIndexPath(userDirs) {
  return path.join(userDirs.cineframeDir, 'history-index.json');
}

function getDeletedHistoryBackupPath(userDirs) {
  return path.join(userDirs.cineframeDir, 'history-index.deleted.json');
}

function loadHistoryIndex(userDirs) {
  const p = getHistoryIndexPath(userDirs);
  if (!fs.existsSync(p)) return { version: 1, items: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return {
      version: 1,
      items: Array.isArray(parsed?.items) ? parsed.items : [],
    };
  } catch {
    try {
      fs.copyFileSync(p, `${p}.corrupt.${Date.now()}.bak`);
    } catch {
      // ignore backup failure
    }
    return { version: 1, items: [] };
  }
}

async function saveHistoryIndex(userDirs, indexObj) {
  await atomicWriteJson(getHistoryIndexPath(userDirs), {
    version: 1,
    items: Array.isArray(indexObj.items) ? indexObj.items : [],
  });
}

async function appendHistoryRecord(userDirs, record) {
  const historyPath = getHistoryIndexPath(userDirs);
  return withFileLock(historyPath, async () => {
    const idx = loadHistoryIndex(userDirs);
    idx.items.unshift(record);
    if (idx.items.length > 2000) {
      idx.items = idx.items.slice(0, 2000);
    }
    await saveHistoryIndex(userDirs, idx);
    return record;
  });
}

function findHistoryRecord(userDirs, { cardSlug = '', imageId = '', fileName = '' } = {}) {
  const targetSlug = cardSlug ? slugifyCardName(cardSlug) : '';
  const rawId = String(imageId || '').trim();
  const rawFile = String(fileName || '').trim();
  const strippedId = rawId.replace(/\.(?:png|jpe?g|webp|gif)$/i, '');
  const strippedFile = rawFile.replace(/\.(?:png|jpe?g|webp|gif)$/i, '');

  const searchItems = (items) => {
    if (!Array.isArray(items) || items.length === 0) return null;
    const slugMatched = targetSlug
      ? items.filter((it) => it && (it.cardSlug === targetSlug || it.cardSlug === cardSlug))
      : items;
    // 1. 精确匹配 imageId / id / fileName（保护含点号的 imageId 如 img.v2）
    for (const it of slugMatched) {
      if (!it) continue;
      if (rawFile && (it.fileName === rawFile || it.imageId === rawFile || it.id === rawFile)) return it;
      if (rawId && (it.imageId === rawId || it.id === rawId || it.fileName === rawId)) return it;
    }
    // 2. 去扩展名后回退匹配
    for (const it of slugMatched) {
      if (!it) continue;
      if (strippedId && (it.imageId === strippedId || it.id === strippedId)) return it;
      if (strippedFile && (it.imageId === strippedFile || it.id === strippedFile)) return it;
    }
    return null;
  };

  const activeIdx = loadHistoryIndex(userDirs);
  const hit = searchItems(activeIdx.items);
  if (hit) return hit;

  const backupPath = getDeletedHistoryBackupPath(userDirs);
  if (fs.existsSync(backupPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      return searchItems(parsed?.items);
    } catch {
      return null;
    }
  }
  return null;
}

function queryGallery(userDirs, { cardSlug = '', rating = '', limit = 60, offset = 0 } = {}) {
  const idx = loadHistoryIndex(userDirs);
  let items = idx.items;
  if (cardSlug) {
    const target = slugifyCardName(cardSlug);
    items = items.filter((it) => it.cardSlug === target || it.cardSlug === cardSlug);
  }
  if (rating) {
    const r = String(rating).toUpperCase();
    items = items.filter((it) => String(it.rating || 'S').toUpperCase() === r);
  }
  const total = items.length;
  const off = Math.max(0, Number(offset) || 0);
  const lim = Math.max(1, Math.min(200, Number(limit) || 60));
  return {
    total,
    items: items.slice(off, off + lim),
  };
}

async function deleteGalleryImage(userDirs, cardSlug, imageId) {
  const slug = slugifyCardName(cardSlug);
  const rawTarget = String(imageId || '').trim();
  const strippedTarget = rawTarget.replace(/\.(?:png|jpe?g|webp|gif)$/i, '');
  const historyPath = getHistoryIndexPath(userDirs);
  const removed = await withFileLock(historyPath, async () => {
    const idx = loadHistoryIndex(userDirs);
    const matchesSlug = (it) => Boolean(it && (it.cardSlug === slug || it.cardSlug === cardSlug));
    let targetIdx = idx.items.findIndex(
      (it) => matchesSlug(it) && rawTarget && (it.id === rawTarget || it.imageId === rawTarget || it.fileName === rawTarget),
    );
    if (targetIdx === -1 && strippedTarget && strippedTarget !== rawTarget) {
      targetIdx = idx.items.findIndex(
        (it) => matchesSlug(it) && (it.id === strippedTarget || it.imageId === strippedTarget),
      );
    }
    let removedRec = null;
    if (targetIdx !== -1) {
      removedRec = idx.items[targetIdx];
      idx.items.splice(targetIdx, 1);
      await saveHistoryIndex(userDirs, idx);
    }
    return removedRec;
  });

  if (typeof userDirs?.deleteImageFile === 'function') {
    await userDirs.deleteImageFile({
      cardSlug: slug,
      imageId: removed?.imageId || removed?.id || strippedTarget || rawTarget,
      item: removed,
    }).catch(() => {});
  } else {
    const cardImgDir = path.join(userDirs.imagesBaseDir, slug);
    if (fs.existsSync(cardImgDir)) {
      const fileCandidates = new Set();
      if (removed?.fileName) fileCandidates.add(path.basename(String(removed.fileName)));
      for (const baseKey of new Set([rawTarget, strippedTarget, removed?.imageId, removed?.id].filter(Boolean))) {
        if (/\.(?:png|jpe?g|webp|gif)$/i.test(baseKey)) {
          fileCandidates.add(baseKey);
        } else {
          for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif']) {
            fileCandidates.add(`${baseKey}${ext}`);
          }
        }
      }
      const resolvedBase = path.resolve(cardImgDir);
      for (const fname of fileCandidates) {
        const candidate = path.resolve(cardImgDir, fname);
        if (candidate.startsWith(`${resolvedBase}${path.sep}`) && fs.existsSync(candidate)) {
          await fsp.unlink(candidate).catch(() => {});
        }
      }
    }
  }
  return Boolean(removed);
}

function collectActiveJobImageIds(ownerKey) {
  const activeIds = new Set();
  for (const job of jobsMap.values()) {
    if (!job) continue;
    if (ownerKey && job.ownerKey && job.ownerKey !== ownerKey) continue;
    if (job.status !== 'running' && job.status !== 'pending') continue;
    if (Array.isArray(job.images)) {
      for (const img of job.images) {
        const id = String(img?.imageId || img?.id || '').trim();
        if (id) activeIds.add(id);
      }
    }
  }
  return activeIds;
}

async function appendDeletedHistoryBackup(userDirs, removedItems) {
  if (!Array.isArray(removedItems) || removedItems.length === 0) return;
  const backupPath = getDeletedHistoryBackupPath(userDirs);
  let prevItems = [];
  if (fs.existsSync(backupPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      if (Array.isArray(parsed?.items)) prevItems = parsed.items;
    } catch {
      prevItems = [];
    }
  }
  const deletedAt = new Date().toISOString();
  const stamped = removedItems.map((it) => ({ ...it, deletedAt }));
  await atomicWriteJson(backupPath, {
    version: 1,
    items: stamped.concat(prevItems).slice(0, 2000),
  });
}

async function pruneGallery(userDirs, {
  cardSlug = '',
  allowGlobal = false,
  maxAgeDays = 0,
  keepLatest = 0,
  keepImageIds = null,
  allowEmptyKeep = false,
} = {}) {
  const rawSlug = String(cardSlug || '').trim();
  const cleanSlug = rawSlug ? slugifyCardName(rawSlug) : '';
  if (!cleanSlug && allowGlobal !== true) {
    throw Object.assign(new Error('清理画廊必须指定 cardSlug，或显式传入 allowGlobal: true 确认全库清理'), {
      statusCode: 400,
      code: 'ERR_PRUNE_SCOPE_REQUIRED',
    });
  }

  const keepSet = Array.isArray(keepImageIds)
    ? new Set(keepImageIds.map((x) => String(x || '').trim()).filter(Boolean))
    : null;
  if (keepSet && keepSet.size === 0 && allowEmptyKeep !== true) {
    throw Object.assign(new Error('keepImageIds 为空，已拦截以防误删该卡全部历史图片'), {
      statusCode: 400,
      code: 'ERR_PRUNE_EMPTY_KEEP',
    });
  }

  const historyPath = getHistoryIndexPath(userDirs);
  const { kept, removed } = await withFileLock(historyPath, async () => {
    const idx = loadHistoryIndex(userDirs);
    const now = Date.now();
    const cutoffMs = maxAgeDays > 0 ? now - maxAgeDays * 86400 * 1000 : 0;
    const activeJobImageIds = collectActiveJobImageIds(userDirs?.ownerKey || userDirs?.userRoot || '');

    let perCardCount = 0;
    const nextKept = [];
    const nextRemoved = [];

    for (const item of idx.items) {
      const matchCard = !cleanSlug || item.cardSlug === rawSlug || item.cardSlug === cleanSlug;
      if (!matchCard) {
        nextKept.push(item);
        continue;
      }

      const itemId = String(item.imageId || item.id || '').trim();
      if (itemId && activeJobImageIds.has(itemId)) {
        nextKept.push(item);
        continue;
      }

      if (keepSet) {
        if (!keepSet.has(itemId)) {
          nextRemoved.push(item);
        } else {
          nextKept.push(item);
        }
        continue;
      }

      perCardCount += 1;
      const createdMs = Date.parse(item.createdAt || '') || now;
      const expiredByAge = cutoffMs > 0 && createdMs < cutoffMs;
      const overLimit = keepLatest > 0 && perCardCount > keepLatest;

      if (expiredByAge || overLimit) {
        nextRemoved.push(item);
      } else {
        nextKept.push(item);
      }
    }

    if (nextRemoved.length > 0) {
      await appendDeletedHistoryBackup(userDirs, nextRemoved);
    }
    await saveHistoryIndex(userDirs, { version: 1, items: nextKept });
    return { kept: nextKept, removed: nextRemoved };
  });

  for (const item of removed) {
    if (typeof userDirs?.deleteImageFile === 'function') {
      await userDirs.deleteImageFile({
        cardSlug: item.cardSlug || 'default_card',
        imageId: item.imageId || item.id,
        item,
      }).catch(() => {});
    } else {
      const cardDir = path.join(userDirs.imagesBaseDir, item.cardSlug || 'default_card');
      if (item.fileName) {
        const fp = path.join(cardDir, item.fileName);
        if (fs.existsSync(fp)) await fsp.unlink(fp).catch(() => {});
      }
    }
  }

  return { deletedCount: removed.length, removedCount: removed.length, remainingCount: kept.length };
}

/* ============================================================================
 * 阶段 Profile 解析 & 输入归一化 & SSE 广播
 * ============================================================================ */

function pickPositiveFiniteNumber(...vals) {
  for (const v of vals) {
    if (v === null || v === undefined || typeof v === 'boolean' || Array.isArray(v) || typeof v === 'object') continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function normalizeReviewPauseStage(raw, fallback = 'none') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'after_plan' || s === 'after_step2') return 'after_step2';
  if (s === 'after_expand' || s === 'after_step3') return 'after_step3';
  if (s === 'none' || s === 'off') return 'none';
  return fallback;
}

function resolveReviewPauseStage(params = {}, cfg = {}) {
  const raw = params?.reviewPauseStage;
  const hasExplicit = raw !== undefined && raw !== null && String(raw).trim() !== '';
  return hasExplicit
    ? normalizeReviewPauseStage(raw, 'none')
    : normalizeReviewPauseStage(cfg?.reviewPauseStage, 'none');
}

function normalizeStageInput(payload = {}, cfg = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const baseInput = p.input && typeof p.input === 'object' ? p.input : {};
  const bundle = p.cardBundle && typeof p.cardBundle === 'object' ? p.cardBundle : {};
  const cardName = String(baseInput.cardName ?? bundle.cardName ?? p.cardName ?? '').trim();
  const cardSlug = slugifyCardName(
    p.cardSlug || baseInput.cardSlug || bundle.cardSlug || cardName || 'default_card',
  );

  const isSlotOverride = Boolean(
    p.isSlotOverride
    || baseInput.isSlotOverride
    || (p.targetTextOverride && String(p.targetTextOverride).trim()),
  );
  const explicitScopeOverride = String(p.characterScopeOverride ?? baseInput.characterScopeOverride ?? '').trim();
  const hasExplicitScopeOverride = Boolean(
    p.hasExplicitScopeOverride
    || baseInput.hasExplicitScopeOverride
    || explicitScopeOverride,
  );
  const rawScopeVal = explicitScopeOverride || p.characterScope || p.triggerScope || baseInput.triggerScope || cfg.triggerScope || 'all';
  const explicitMaxFramesNum = pickPositiveFiniteNumber(
    p.maxFramesOverride,
    baseInput.maxFramesOverride,
    p.maxFrames,
    baseInput.maxFrames,
  );
  const hasExplicitMaxFrames = Boolean(
    p.hasExplicitMaxFrames
    || p.hasExplicitMaxFramesOverride
    || baseInput.hasExplicitMaxFrames
    || explicitMaxFramesNum !== null,
  );
  const cfgMaxFramesNum = pickPositiveFiniteNumber(cfg?.runtime?.maxImagesPerTurn);
  const rawMaxFrames = (isSlotOverride && !hasExplicitMaxFrames)
    ? 1
    : (explicitMaxFramesNum ?? cfgMaxFramesNum ?? 2);

  const rawBaseSb = p.baseStoryboard ?? baseInput.baseStoryboard ?? p.storyboard ?? baseInput.storyboard ?? null;
  const hasBaseSbFrames = Boolean(
    rawBaseSb
    && typeof rawBaseSb === 'object'
    && (
      (Array.isArray(rawBaseSb) && rawBaseSb.length > 0)
      || (Array.isArray(rawBaseSb.frames) && rawBaseSb.frames.length > 0)
      || rawBaseSb.frame_id
      || rawBaseSb.title
      || rawBaseSb.anchor_quote
      || rawBaseSb.subjects
      || rawBaseSb.camera
    ),
  );

  return {
    cardName: cardName || '通用角色',
    cardSlug,
    description: baseInput.description ?? bundle.description ?? p.description ?? '',
    personality: baseInput.personality ?? bundle.personality ?? p.personality ?? '',
    scenario: baseInput.scenario ?? bundle.scenario ?? p.scenario ?? '',
    first_mes: baseInput.first_mes ?? bundle.first_mes ?? p.first_mes ?? '',
    userPersonaName: baseInput.userPersonaName ?? p.userPersonaName ?? bundle.userName ?? p.userName ?? '',
    userPersonaDesc: baseInput.userPersonaDesc ?? bundle.userPersona ?? p.userPersona ?? '',
    worldbookEntries: Array.isArray(baseInput.worldbookEntries)
      ? baseInput.worldbookEntries
      : (Array.isArray(bundle.worldbookEntries) ? bundle.worldbookEntries : []),
    messageText: baseInput.messageText ?? p.targetText ?? p.messageText ?? '',
    targetText: p.targetText ?? baseInput.messageText ?? '',
    recentMessages: Array.isArray(baseInput.recentMessages) ? baseInput.recentMessages : [],
    historyText: baseInput.historyText ?? p.historyText ?? '',
    mvuStateSummary: baseInput.mvuStateSummary ?? p.mvuStateSummary ?? '',
    stateVars: baseInput.stateVars ?? p.stateVars ?? null,
    userDemand: baseInput.userDemand ?? p.userDemand ?? '',
    triggerScope: normalizeTriggerScope((isSlotOverride && !hasExplicitScopeOverride) ? 'all' : rawScopeVal, 'all'),
    isSlotOverride,
    hasExplicitScopeOverride,
    hasExplicitMaxFrames,
    ratingCap: p.ratingCap ?? baseInput.ratingCap ?? cfg.ratingCap ?? 'X',
    maxFrames: Number.isFinite(rawMaxFrames) && rawMaxFrames > 0 ? Math.max(1, Math.min(4, Math.round(rawMaxFrames))) : 2,
    recentShots: Array.isArray(baseInput.recentShots)
      ? baseInput.recentShots
      : (Array.isArray(p.recentShots) ? p.recentShots : []),
    hasExplicitRecentShots: Array.isArray(baseInput.recentShots) || Array.isArray(p.recentShots),
    enrichmentLevel: normalizeEnrichmentLevel(
      p.enrichmentLevel ?? baseInput.enrichmentLevel ?? cfg.enrichmentLevel,
      'cinematic',
    ),
    promptFormat: normalizePromptFormat(
      p.promptFormat ?? baseInput.promptFormat ?? cfg.promptFormat,
      'mixed',
    ),
    forceRecognize: Boolean(p.forceRescan ?? p.forceRecognize ?? baseInput.forceRecognize),
    ...(hasBaseSbFrames ? { baseStoryboard: rawBaseSb } : {}),
  };
}

function resolveStageProfile(cfg, stage) {
  const profiles = Array.isArray(cfg?.llm?.profiles) ? cfg.llm.profiles : [];
  const slotMap = cfg?.llm?.slots || {};
  const legacyMap = cfg?.llm?.stageBindings || {};
  const stageToSlot = {
    recognize: slotMap.step1 || legacyMap.recognize,
    step1: slotMap.step1 || legacyMap.recognize,
    plan: slotMap.step2 || legacyMap.plan,
    step2: slotMap.step2 || legacyMap.plan,
    expand: slotMap.step3 || legacyMap.expand,
    step3: slotMap.step3 || legacyMap.expand,
  };
  const boundId = stageToSlot[stage];
  const targetId = boundId || cfg?.llm?.activeProfileId || 'tavern_host';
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

function emitEvent(eventName, payload, ownerKey = '') {
  eventBus.emit('sse', { event: eventName, data: payload, ownerKey: String(ownerKey || '') });
}

function emitJobProgress(job) {
  emitEvent('job_progress', {
    jobId: job.id,
    ownerToken: job.ownerToken || undefined,
    chatId: job.chatId || undefined,
    mesId: job.mesId ?? undefined,
    swipeId: job.swipeId ?? undefined,
    targetUid: job.targetUid || undefined,
    slotGroupId: job.slotGroupId || undefined,
    insertPosition: job.insertPosition || undefined,
    cardSlug: job.cardSlug || undefined,
    ackedAt: job.ackedAt || undefined,
    step: job.step,
    status: job.status,
    message: job.message,
    stage: job.currentStage,
    progressText: job.progressText,
    skipped: Boolean(job.skipped),
    reason: job.reason || '',
    cardProfile: job.cardProfile || null,
    activeWorldbookSummary: job.activeWorldbookSummary || null,
    storyboard: job.storyboard || null,
    expandedFrames: job.expandedFrames || null,
    images: Array.isArray(job.images) ? job.images : [],
  }, job.ownerKey);
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function enqueueRenderTask(taskFn) {
  const next = renderQueueTail.then(() => taskFn(), () => taskFn());
  renderQueueTail = next.catch(() => {});
  return next;
}

async function renderAndSaveFrame({
  frame,
  storyboardFrame,
  frameIdx,
  cardSlug,
  jobId,
  cfg,
  userDirs,
  chainIdOverride,
  engineOverride,
  seedOverride,
  sizeOverride,
  widthOverride,
  heightOverride,
  signal,
  onProgress,
}) {
  const activeEngine = engineOverride || cfg?.activeEngine || cfg?.image?.activeEngine || 'nai';
  const activeChainId = chainIdOverride || cfg?.activeChainId || cfg?.image?.chainId || '2.5d串';
  const userChains = cfg?.chainsInitialized && Array.isArray(cfg?.chains)
    ? cfg.chains
    : [...(cfg?.customChains || []), ...listChains()];
  const chain = (activeChainId && activeChainId !== 'none' && activeChainId !== '__none__')
    ? findChainById(activeChainId, userChains)
    : null;

  const frameWithSeed = Object.assign({}, frame);
  if (seedOverride != null && seedOverride !== '') {
    const parsedSeed = Number(seedOverride);
    if (Number.isFinite(parsedSeed) && parsedSeed >= 0) {
      frameWithSeed.seed = Math.floor(parsedSeed) + frameIdx;
    }
  }
  const cleanSizeOverride = sizeOverride != null ? String(sizeOverride).trim() : '';
  if (cleanSizeOverride) {
    const sLower = cleanSizeOverride.toLowerCase();
    if (sLower === 'auto') {
      frameWithSeed._sizeModeOverride = 'auto';
    } else if (sLower === 'landscape') {
      frameWithSeed.size = '1216x832';
      frameWithSeed._sizeOverridden = true;
    } else if (sLower === 'portrait') {
      frameWithSeed.size = '832x1216';
      frameWithSeed._sizeOverridden = true;
    } else if (sLower === 'square') {
      frameWithSeed.size = '1024x1024';
      frameWithSeed._sizeOverridden = true;
    } else if (sLower === 'custom') {
      frameWithSeed._sizeModeOverride = 'custom';
      if (Number.isFinite(Number(widthOverride)) && Number(widthOverride) > 0) {
        frameWithSeed._customWidthOverride = Number(widthOverride);
      }
      if (Number.isFinite(Number(heightOverride)) && Number(heightOverride) > 0) {
        frameWithSeed._customHeightOverride = Number(heightOverride);
      }
    } else {
      frameWithSeed.size = cleanSizeOverride;
      frameWithSeed._sizeOverridden = true;
    }
  } else if (
    Number.isFinite(Number(widthOverride))
    && Number(widthOverride) > 0
    && Number.isFinite(Number(heightOverride))
    && Number(heightOverride) > 0
  ) {
    frameWithSeed._sizeModeOverride = 'custom';
    frameWithSeed._customWidthOverride = Number(widthOverride);
    frameWithSeed._customHeightOverride = Number(heightOverride);
  }

  return enqueueRenderTask(async () => {
    if (signal?.aborted) {
      throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED', statusCode: 499 });
    }

    if (activeEngine === 'nai') {
      const cooldownMs = Math.max(0, Number(cfg?.cooldownMs ?? cfg?.image?.cooldownMs ?? 4500));
      const elapsed = Date.now() - lastNaiFinishedAt;
      if (lastNaiFinishedAt > 0 && elapsed < cooldownMs) {
        const waitMs = cooldownMs - elapsed;
        onProgress?.({ stage: 'cooldown', progressText: `防限流冷却等待 ${(waitMs / 1000).toFixed(1)}s...` });
        await sleepWithSignal(waitMs, signal);
      }
    }

    let compiledSpec;
    let genResult;
    if (activeEngine === 'comfyui') {
      compiledSpec = compileForComfyUi(frameWithSeed, chain, cfg?.comfyui || cfg?.image?.comfyui || {}, cfg);
      genResult = await generateViaComfyUi(compiledSpec, cfg?.comfyui || cfg?.image?.comfyui || {}, cfg?.runtime || {}, { signal, onProgress });
    } else {
      compiledSpec = compileForNai(frameWithSeed, chain, cfg?.nai || cfg?.image?.nai || {}, cfg);
      try {
        genResult = await generateViaNai(compiledSpec, cfg?.nai || cfg?.image?.nai || {}, cfg?.runtime || {}, { signal, onProgress });
      } finally {
        lastNaiFinishedAt = Date.now();
      }
    }

    const safeSlug = slugifyCardName(cardSlug || 'default_card');
    const imageId = `cf_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const fileName = `${imageId}${genResult.ext || '.png'}`;
    let primaryUrl = '';
    let fallbackUrl = '';
    let stImagePath = '';
    if (typeof userDirs?.saveImageFile === 'function') {
      const savedImg = await userDirs.saveImageFile({
        safeSlug,
        imageId,
        fileName,
        ext: genResult.ext || '.png',
        mime: genResult.mime || 'image/png',
        buffer: genResult.buffer,
      });
      primaryUrl = savedImg?.primaryUrl || savedImg?.imageUrl || '';
      fallbackUrl = savedImg?.fallbackUrl || '';
      stImagePath = savedImg?.stImagePath || '';
    } else {
      const destDir = path.join(userDirs.imagesBaseDir, safeSlug);
      await fsp.mkdir(destDir, { recursive: true });
      const destPath = path.join(destDir, fileName);
      const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
      await fsp.writeFile(tmpPath, genResult.buffer);
      await fsp.rename(tmpPath, destPath);

      const encSlug = encodeURIComponent(safeSlug);
      const encFile = encodeURIComponent(fileName);
      const encImgId = encodeURIComponent(imageId);
      primaryUrl = `/user/images/cineframe/${encSlug}/${encFile}`;
      fallbackUrl = `/api/plugins/cineframe/gallery/file/${encSlug}/${encImgId}`;
    }
    const record = {
      id: imageId,
      imageId,
      jobId,
      cardSlug: safeSlug,
      frameId: frame.frame_id || `f${frameIdx + 1}`,
      title: frame.title || '',
      anchorQuote: frame.anchor_quote || storyboardFrame?.anchor_quote || '',
      rating: frame.rating || 'S',
      engine: activeEngine,
      chainId: compiledSpec.chainId,
      seed: genResult.seed || compiledSpec.seed,
      width: genResult.width || compiledSpec.width,
      height: genResult.height || compiledSpec.height,
      fileName,
      imageUrl: primaryUrl,
      url: primaryUrl,
      stImageUrl: primaryUrl,
      ...(stImagePath ? { stImagePath } : {}),
      ...(fallbackUrl ? { fallbackMediaUrl: fallbackUrl } : {}),
      storyboard: storyboardFrame || {},
      baseCaption: frame.base_caption || compiledSpec.positive,
      charCaptions: compiledSpec.naiCharCaptions || [],
      negativePrompt: frame.negative_prompt || frame.negative_extra || compiledSpec.negative,
      positivePrompt: compiledSpec.positive,
      charPrompts: compiledSpec.charPrompts || [],
      createdAt: new Date().toISOString(),
    };

    await appendHistoryRecord(userDirs, record);
    emitEvent('image_created', { jobId, cardSlug: safeSlug, image: record }, userDirs?.ownerKey || userDirs?.userRoot || '');
    return record;
  });
}

/* ============================================================================
 * 全流程 Job 管理与断点续跑
 * ============================================================================ */

const jobPromises = new Map();

function trimJobsCache() {
  const terminalKeys = [];
  for (const [k, j] of jobsMap.entries()) {
    if (!j || (j.status !== 'running' && j.status !== 'paused')) {
      terminalKeys.push(k);
    }
  }
  const excessTerminal = terminalKeys.length - MAX_COMPLETED_JOBS_RETAINED;
  for (let i = 0; i < excessTerminal; i += 1) {
    const k = terminalKeys[i];
    jobsMap.delete(k);
    jobAbortControllers.delete(k);
    jobPromises.delete(k);
  }
  if (jobsMap.size <= MAX_JOBS_RETAINED) return;
  const keys = Array.from(jobsMap.keys());
  for (let i = 0; i < keys.length - MAX_JOBS_RETAINED; i += 1) {
    const k = keys[i];
    const j = jobsMap.get(k);
    if (j && j.status !== 'running' && j.status !== 'paused') {
      jobsMap.delete(k);
      jobAbortControllers.delete(k);
      jobPromises.delete(k);
    }
  }
}

function serializeJobSummary(job) {
  if (!job) return null;
  return {
    id: job.id,
    ownerToken: job.ownerToken || '',
    chatId: job.chatId || '',
    mesId: job.mesId ?? null,
    swipeId: job.swipeId ?? null,
    targetUid: job.targetUid || '',
    slotGroupId: job.slotGroupId || '',
    insertPosition: job.insertPosition || '',
    cardSlug: job.cardSlug || '',
    engine: job.engine || '',
    chainId: job.chainId || '',
    maxFrames: job.maxFrames ?? 2,
    targetTextOverride: job.targetTextOverride || '',
    sizeModeOverride: job.sizeModeOverride || '',
    widthOverride: job.widthOverride ?? null,
    heightOverride: job.heightOverride ?? null,
    characterScopeOverride: job.characterScopeOverride || '',
    persistMaxFramesOverride: job.persistMaxFramesOverride !== false,
    step: job.step,
    status: job.status,
    currentStage: job.currentStage || '',
    pauseStage: job.pauseStage || null,
    step1CacheHit: Boolean(job.step1CacheHit),
    message: job.message || '',
    progressText: job.progressText || '',
    skipped: Boolean(job.skipped),
    reason: job.reason || '',
    skipReason: job.skipReason || job.reason || '',
    errorCode: job.errorCode || '',
    error: job.error || '',
    cardProfile: job.cardProfile || null,
    activeWorldbookSummary: job.activeWorldbookSummary || null,
    storyboard: job.storyboard || null,
    expandedFrames: job.expandedFrames || null,
    images: Array.isArray(job.images) ? job.images : [],
    ackedAt: job.ackedAt || '',
    createdAt: job.createdAt || '',
    updatedAt: job.updatedAt || '',
  };
}

function listJobs({
  ownerKey = '',
  chatId = '',
  status = '',
  unackedOnly = false,
  targetUids = [],
  limit = 60,
} = {}) {
  const cleanChatId = String(chatId || '').trim();
  const cleanStatus = String(status || '').trim();
  const uidSet = new Set(
    (Array.isArray(targetUids) ? targetUids : [])
      .map((u) => String(u || '').trim())
      .filter(Boolean),
  );
  const maxItems = Math.max(1, Math.min(120, Number(limit) || 60));
  const out = [];
  const all = Array.from(jobsMap.values()).reverse();
  for (const job of all) {
    if (!job) continue;
    if (ownerKey && job.ownerKey && job.ownerKey !== ownerKey) continue;
    if (cleanStatus && job.status !== cleanStatus) continue;
    if (unackedOnly && job.ackedAt) continue;
    if (cleanChatId) {
      const chatMatched = job.chatId === cleanChatId;
      const uidMatched = Boolean(job.targetUid && uidSet.has(job.targetUid));
      if (!chatMatched && !uidMatched) continue;
    } else if (uidSet.size > 0 && (!job.targetUid || !uidSet.has(job.targetUid))) {
      continue;
    }
    out.push(serializeJobSummary(job));
    if (out.length >= maxItems) break;
  }
  return out;
}

function ackJob(jobId, ownerKey = null) {
  const job = jobsMap.get(jobId) || null;
  if (!job) return null;
  if (ownerKey && job.ownerKey && job.ownerKey !== ownerKey) return null;
  if (!job.ackedAt) {
    job.ackedAt = new Date().toISOString();
    job.updatedAt = job.ackedAt;
  }
  return serializeJobSummary(job);
}

function getJob(jobId, ownerKey = null) {
  const job = jobsMap.get(jobId) || null;
  if (!job) return null;
  if (ownerKey && job.ownerKey && job.ownerKey !== ownerKey) return null;
  return job;
}

function waitForJob(jobId) {
  return jobPromises.get(jobId) || Promise.resolve(jobsMap.get(jobId) || null);
}

function cancelJob(jobId, ownerKey = null) {
  const job = jobsMap.get(jobId);
  if (!job) return false;
  if (ownerKey && job.ownerKey && job.ownerKey !== ownerKey) return false;
  const ctrl = jobAbortControllers.get(jobId);
  if (ctrl && !ctrl.signal.aborted) {
    ctrl.abort(new Error('用户手动取消任务'));
  }
  const canEmitDirectly = (job.status === 'paused' || (job.status === 'running' && !job._asyncStarted)) && !job._cancelEventEmitted;
  if (job.status === 'running' || job.status === 'paused') {
    job.status = 'cancelled';
    job.message = '任务已取消';
    job.progressText = '任务已取消';
    job.vaultByFrame = null;
    job.updatedAt = new Date().toISOString();
    if (canEmitDirectly) {
      job._cancelEventEmitted = true;
      emitJobProgress(job);
      emitEvent('job_cancelled', {
        jobId,
        chatId: job.chatId || '',
        targetUid: job.targetUid || '',
        mesId: job.mesId ?? null,
        swipeId: job.swipeId ?? null,
        slotGroupId: job.slotGroupId || '',
        job: serializeJobSummary(job),
      }, job.ownerKey);
    }
  }
  return true;
}

async function executeJobAsync(job, params, userDirs) {
  job._asyncStarted = true;
  const controller = jobAbortControllers.get(job.id);
  const signal = controller.signal;
  const cfg = loadUserConfig(userDirs);
  ensureWorldbookMigration(userDirs, cfg);
  const secrets = collectConfigSecrets(cfg);

  const stageMap = { step1: 1, step2: 2, step3: 3, step4: 4, done: 4 };
  const updateProgress = (info) => {
    job.currentStage = info.stage || job.currentStage;
    if (info.step) job.step = info.step;
    else if (stageMap[job.currentStage]) job.step = stageMap[job.currentStage];
    const txt = info.message || info.progressText || job.message;
    job.progressText = txt;
    job.message = txt;
    job.updatedAt = new Date().toISOString();
    emitJobProgress(job);
  };

  try {
    if (signal?.aborted) {
      throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
    }
    const startStep = Math.max(1, Math.min(4, Number(params.startStep) || 1));
    const stopAfterStep = Math.max(startStep, Math.min(4, Number(params.stopAfterStep) || 4));
    const effectivePauseStage = resolveReviewPauseStage(params, cfg);
    const input = normalizeStageInput(params, cfg);
    const cardName = input.cardName;
    const cardSlug = input.cardSlug;
    job.cardSlug = cardSlug;

    // 匹配扩展包并运行 enrichContext 钩子
    const matchedPacks = findMatchingPacks({
      cardName,
      cardSlug,
      userCineframeDir: userDirs.cineframeDir,
    });
    const enrichedInput = (await runHooks('enrichContext', input, { cardSlug, packs: matchedPacks, cfg })) || input;

    // 0-Token 挂书与初扫激活
    const s1Wb = resolveStageWorldbookContext({ input: enrichedInput, cfg, userDirs, storyboard: null });
    const usePackFallback = s1Wb.worldbookCtx.fallbackMode === 'raw_card' && matchedPacks.length > 0;
    const packAddendum = usePackFallback ? buildPackContextAddendum(matchedPacks) : '';

    let cardArchive = params.cardArchive || params.cardProfile || s1Wb.resolvedArchive;
    if (usePackFallback) {
      cardArchive = applyPacksToArchive(cardArchive, matchedPacks);
    }

    // ---------- Step 1 (0-Token 本地挂书与蓝绿灯初扫) ----------
    if (startStep <= 1) {
      job.step = 1;
      cardArchive = (await runHooks('afterRecognize', cardArchive, { cardSlug, cfg })) || cardArchive;
      job.cardArchive = cardArchive;
      job.cardProfile = cardArchive;
      job.step1CacheHit = true;
      job.activeWorldbookSummary = s1Wb.worldbookCtx.activeSummary;

      if (stopAfterStep === 1) {
        job.status = 'completed';
        job.step = 1;
        job.message = s1Wb.primaryBook
          ? `已挂载绘图世界书「${s1Wb.primaryBook.name}」（0-Token 本地激活）`
          : '未绑定绘图世界书，已切换原卡基础参考兜底（0-Token）';
        job.progressText = job.message;
        job.updatedAt = new Date().toISOString();
        emitJobProgress(job);
        emitEvent('job_completed', { jobId: job.id, job }, job.ownerKey);
        return job;
      }
    } else if (cardArchive) {
      job.cardArchive = cardArchive;
      job.cardProfile = cardArchive;
      job.activeWorldbookSummary = s1Wb.worldbookCtx.activeSummary;
    }

    // ---------- Step 2 ----------
    let storyboard = params.storyboard || null;
    if (storyboard && !Array.isArray(storyboard.frames)) {
      storyboard = normalizeStoryboardPlan(storyboard, input.targetText || '', {
        ratingCap: input.ratingCap,
        maxFrames: input.maxFrames,
      });
    }
    if (startStep <= 2) {
      job.step = 2;
      const step2Profile = resolveStageProfile(cfg, 'step2');
      const step2InputBase = enrichedInput.hasExplicitRecentShots
        ? enrichedInput
        : Object.assign({}, enrichedInput, { recentShots: getRecentShots(cardSlug, job.ownerKey, job.chatId) });
      const planCtx = (await runHooks('beforePlan', { input: step2InputBase, cardArchive }, { cardSlug, cfg })) || { input: step2InputBase, cardArchive };
      const s2Res = await runStep2Storyboard({
        input: planCtx.input || step2InputBase,
        cardArchive: planCtx.cardArchive || cardArchive,
        cfg,
        packAddendum,
        worldbookCtx: s1Wb.worldbookCtx,
        profile: step2Profile,
        reasoningEffort: params.step2ReasoningEffort ?? params.reasoningEffort,
        signal,
        onProgress: updateProgress,
      });
      storyboard = (await runHooks('afterPlan', s2Res.storyboard, { cardSlug, cfg })) || s2Res.storyboard;
      storyboard = enforceStoryboardCharacterScope(storyboard, {
        triggerScope: input.triggerScope,
        worldbookCtx: s1Wb.worldbookCtx,
        cardArchive: planCtx.cardArchive || cardArchive,
        isSlotOverride: input.isSlotOverride,
        hasExplicitScopeOverride: input.hasExplicitScopeOverride,
        userPersonaName: input.userPersonaName,
      });
      job.storyboard = storyboard;

      if (storyboard.skipped || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0) {
        job.status = 'skipped';
        job.step = 2;
        job.skipped = true;
        job.reason = storyboard.skip_reason || '本楼无合适画面';
        job.skipReason = job.reason;
        job.message = job.reason;
        job.progressText = job.reason;
        job.updatedAt = new Date().toISOString();
        emitJobProgress(job);
        emitEvent('job_completed', { jobId: job.id, job }, job.ownerKey);
        return job;
      }

      if (stopAfterStep === 2 || effectivePauseStage === 'after_step2') {
        job.status = 'paused';
        job.step = 2;
        job.pauseStage = 'after_step2';
        job.message = '已停在分镜审阅节点，等待确认后继续扩词与生图';
        job.progressText = job.message;
        job.updatedAt = new Date().toISOString();
        emitJobProgress(job);
        emitEvent('job_paused', { jobId: job.id, pauseStage: 'after_step2', storyboard }, job.ownerKey);
        return job;
      }

      recordRecentShots(cardSlug, storyboard, {
        ownerKey: job.ownerKey,
        chatId: job.chatId,
        mesId: job.mesId,
      });
    } else {
      if (startStep <= 3 && storyboard) {
        storyboard = enforceStoryboardCharacterScope(storyboard, {
          triggerScope: input.triggerScope,
          worldbookCtx: s1Wb.worldbookCtx,
          cardArchive,
          isSlotOverride: input.isSlotOverride,
          hasExplicitScopeOverride: input.hasExplicitScopeOverride,
          userPersonaName: input.userPersonaName,
        });
      }
      job.storyboard = storyboard;
      if (startStep <= 3 && (!storyboard || storyboard.skipped || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0)) {
        job.status = 'skipped';
        job.step = 3;
        job.skipped = true;
        job.reason = storyboard?.skip_reason || '本楼未包含允许出图的选中角色镜头，已自动跳过';
        job.skipReason = job.reason;
        job.message = job.reason;
        job.progressText = job.reason;
        job.updatedAt = new Date().toISOString();
        emitJobProgress(job);
        emitEvent('job_completed', { jobId: job.id, job }, job.ownerKey);
        return job;
      }
      if (startStep === 3 && storyboard && !storyboard.skipped && Array.isArray(storyboard.frames) && storyboard.frames.length > 0) {
        recordRecentShots(cardSlug, storyboard, {
          ownerKey: job.ownerKey,
          chatId: job.chatId,
          mesId: job.mesId,
        });
      }
    }

    // ---------- Step 3 (二次接力扫书 + 扩词 + 世界书保护词/StripUc护栏) ----------
    let expandedFrames = Array.isArray(params.expandedFrames)
      ? params.expandedFrames
      : (Array.isArray(params.expandedFrames?.frames) ? params.expandedFrames.frames : null);
    if (startStep <= 3) {
      if (!storyboard || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0) {
        throw new Error('缺少 Step 2 分镜单 (storyboard)，无法执行 Step 3 扩词');
      }
      job.step = 3;
      const step3Profile = resolveStageProfile(cfg, 'step3');
      const s3Wb = resolveStageWorldbookContext({ input: enrichedInput, cfg, userDirs, storyboard });
      const step3Archive = (params.cardArchive || params.cardProfile)
        ? cardArchive
        : (usePackFallback ? applyPacksToArchive(s3Wb.resolvedArchive, matchedPacks) : s3Wb.resolvedArchive);
      job.cardArchive = step3Archive;
      job.cardProfile = step3Archive;
      job.activeWorldbookSummary = s3Wb.worldbookCtx.activeSummary;

      const preExpand = (await runHooks('beforeExpand', { storyboard, cardArchive: step3Archive, input: enrichedInput }, { cardSlug, cfg })) || { storyboard, cardArchive: step3Archive, input: enrichedInput };
      const s3Res = await runStep3Expand({
        storyboard: preExpand.storyboard || storyboard,
        cardArchive: preExpand.cardArchive || step3Archive,
        cfg,
        packAddendum,
        worldbookCtx: s3Wb.worldbookCtx,
        worldbookGuards: s3Wb.worldbookCtx.worldbookGuards,
        targetText: enrichedInput.targetText || enrichedInput.messageText || '',
        mvuStateSummary: enrichedInput.mvuStateSummary || '',
        stateVars: enrichedInput.stateVars || null,
        userDemand: enrichedInput.userDemand || '',
        ratingCap: enrichedInput.ratingCap || cfg.ratingCap || 'X',
        promptFormat: enrichedInput.promptFormat || cfg.promptFormat || 'mixed',
        enrichmentLevel: enrichedInput.enrichmentLevel || cfg.enrichmentLevel || 'cinematic',
        maxFrames: enrichedInput.maxFrames,
        triggerScope: enrichedInput.triggerScope,
        isSlotOverride: enrichedInput.isSlotOverride,
        hasExplicitScopeOverride: enrichedInput.hasExplicitScopeOverride,
        userPersonaName: enrichedInput.userPersonaName,
        profile: step3Profile,
        reasoningEffort: params.step3ReasoningEffort ?? params.reasoningEffort,
        signal,
        onProgress: updateProgress,
      });
      const afterExp = (await runHooks('afterExpand', s3Res.expanded, { cardSlug, cfg })) || s3Res.expanded;
      expandedFrames = afterExp.frames || [];
      job.expandedFrames = expandedFrames;
      job.vaultByFrame = s3Res.vaultByFrame;

      if (stopAfterStep === 3 || effectivePauseStage === 'after_step3') {
        job.status = 'paused';
        job.step = 3;
        job.pauseStage = 'after_step3';
        job.message = '已停在提示词审阅节点，等待确认后开始生图';
        job.progressText = job.message;
        job.updatedAt = new Date().toISOString();
        emitJobProgress(job);
        emitEvent('job_paused', { jobId: job.id, pauseStage: 'after_step3', expandedFrames }, job.ownerKey);
        return job;
      }
    } else if (expandedFrames) {
      const norm = normalizeExpandedPrompt({ frames: expandedFrames }, storyboard, cardArchive, {
        preserveDirectEdits: true,
        worldbookCtx: s1Wb.worldbookCtx,
        triggerScope: input.triggerScope,
        isSlotOverride: input.isSlotOverride,
        hasExplicitScopeOverride: input.hasExplicitScopeOverride,
        userPersonaName: input.userPersonaName,
      });
      expandedFrames = norm.frames;
      job.expandedFrames = expandedFrames;
    }

    // ---------- Step 4 ----------
    if (!expandedFrames || expandedFrames.length === 0) {
      throw new Error('缺少待生图的双轨提示词帧 (expandedFrames)');
    }

    job.step = 4;
    const effectiveChainId = params.chainId
      || s1Wb.primaryBook?.recommendedChainId
      || cardArchive?.recommended_chain
      || cfg.activeChainId
      || cfg.image?.chainId;
    const effectiveEngine = params.engine || cfg.activeEngine || cfg.image?.activeEngine;
    job.chainId = effectiveChainId || job.chainId;
    job.engine = effectiveEngine || job.engine;
    const effectiveSeed = params.seedOverride ?? params.seed;
    const sbFrames = Array.isArray(storyboard?.frames) ? storyboard.frames : [];

    job.images = [];
    const totalFrames = expandedFrames.length;
    for (let i = 0; i < totalFrames; i += 1) {
      if (signal?.aborted) throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
      const frame = expandedFrames[i];
      const fIdLow = String(frame?.frame_id || '').trim().toLowerCase();
      const sbFrame = (fIdLow
        ? sbFrames.find((sf) => String(sf?.frame_id || '').trim().toLowerCase() === fIdLow)
        : null) || sbFrames[i] || {};
      const framePrefix = totalFrames > 1 ? `${i + 1}/${totalFrames}` : '';
      const frameProgress = (info = {}) => {
        if (!framePrefix) {
          updateProgress({ ...info, step: 4, stage: info.stage || 'step4' });
          return;
        }
        const rawText = String(info.progressText || info.message || '').trim();
        const hasIndex = /\d+\s*\/\s*\d+/.test(rawText);
        const nextText = rawText
          ? (hasIndex ? rawText : `${framePrefix} · ${rawText}`)
          : `Step 4: 正在绘制第 ${framePrefix} 帧...`;
        updateProgress({
          ...info,
          step: 4,
          stage: info.stage || 'step4',
          progressText: nextText,
          message: nextText,
        });
      };
      frameProgress({
        step: 4,
        stage: 'step4',
        progressText: `Step 4: 正在绘制第 ${i + 1}/${totalFrames} 帧 (${frame.title || frame.frame_id || `f${i + 1}`})...`,
      });
      const imgRec = await renderAndSaveFrame({
        frame,
        storyboardFrame: sbFrame,
        frameIdx: i,
        cardSlug,
        jobId: job.id,
        cfg,
        userDirs,
        chainIdOverride: effectiveChainId,
        engineOverride: effectiveEngine,
        seedOverride: effectiveSeed,
        sizeOverride: params.sizeOverride ?? params.sizeMode ?? params.resolutionMode,
        widthOverride: params.width,
        heightOverride: params.height,
        signal,
        onProgress: frameProgress,
      });
      job.images.push(imgRec);
      job.updatedAt = new Date().toISOString();
      emitJobProgress(job);
    }

    job.status = 'completed';
    job.step = 4;
    job.currentStage = 'done';
    job.message = `已完成 ${job.images.length} 张画作生成与归档`;
    job.progressText = job.message;
    job.vaultByFrame = null;
    job.updatedAt = new Date().toISOString();
    emitJobProgress(job);
    emitEvent('job_completed', {
      jobId: job.id,
      chatId: job.chatId || '',
      targetUid: job.targetUid || '',
      mesId: job.mesId ?? null,
      swipeId: job.swipeId ?? null,
      slotGroupId: job.slotGroupId || '',
      job: serializeJobSummary(job),
    }, job.ownerKey);
    return job;
  } catch (err) {
    if (signal?.aborted || err.code === 'CANCELLED') {
      job.status = 'cancelled';
      job.message = '任务已取消';
      job.progressText = '任务已取消';
      job.vaultByFrame = null;
      job.updatedAt = new Date().toISOString();
      if (!job._cancelEventEmitted) {
        job._cancelEventEmitted = true;
        emitJobProgress(job);
        emitEvent('job_cancelled', {
          jobId: job.id,
          chatId: job.chatId || '',
          targetUid: job.targetUid || '',
          mesId: job.mesId ?? null,
          swipeId: job.swipeId ?? null,
          slotGroupId: job.slotGroupId || '',
          job: serializeJobSummary(job),
        }, job.ownerKey);
      }
      return job;
    }
    job.status = 'failed';
    job.errorCode = err.code || 'JOB_ERROR';
    job.error = redactSecrets(err.message || String(err), secrets);
    job.message = job.error;
    job.vaultByFrame = null;
    job.updatedAt = new Date().toISOString();
    emitJobProgress(job);
    emitEvent('job_failed', {
      jobId: job.id,
      chatId: job.chatId || '',
      targetUid: job.targetUid || '',
      mesId: job.mesId ?? null,
      swipeId: job.swipeId ?? null,
      slotGroupId: job.slotGroupId || '',
      errorCode: job.errorCode,
      error: job.error,
      job: serializeJobSummary(job),
    }, job.ownerKey);
    return job;
  } finally {
    jobAbortControllers.delete(job.id);
    trimJobsCache();
  }
}

function buildJobDedupeKey(params = {}, ownerKey = '', initialStep = 1) {
  if (params.forceNew === true || (params.seed != null && params.seed !== '') || (params.seedOverride != null && params.seedOverride !== '')) {
    return '';
  }
  const explicit = String(params.dedupeKey || '').trim();
  if (explicit) return `${ownerKey}::${explicit}`;
  const chatId = String(params.chatId || '').trim();
  const hasMesId = params.mesId !== undefined && params.mesId !== null && params.mesId !== '';
  if (chatId && hasMesId) {
    const swipePart = params.swipeId !== undefined && params.swipeId !== null ? String(params.swipeId) : '';
    const slotPart = String(params.slotGroupId || '').trim();
    return `${ownerKey}::${chatId}::${String(params.mesId)}::${swipePart}::${slotPart}::${initialStep}`;
  }
  return '';
}

function startJob(params = {}, userDirs) {
  const ownerKey = userDirs?.ownerKey || userDirs?.userRoot || FALLBACK_DATA_ROOT;
  const initialStep = Math.max(1, Math.min(4, Number(params.startStep) || 1));
  const dedupeKey = buildJobDedupeKey(params, ownerKey, initialStep);

  if (dedupeKey) {
    for (const existing of jobsMap.values()) {
      if (existing && existing.status === 'running' && existing.ownerKey === ownerKey && existing.dedupeKey === dedupeKey) {
        return existing;
      }
    }
  }

  const jobId = `cfjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const controller = new AbortController();
  const normInputForJob = normalizeStageInput(params, loadUserConfig(userDirs));
  const job = {
    id: jobId,
    ownerKey,
    ownerToken: String(params.ownerToken || '').trim(),
    chatId: String(params.chatId || '').trim(),
    mesId: params.mesId ?? null,
    swipeId: params.swipeId ?? null,
    targetUid: String(params.targetUid || '').trim(),
    slotGroupId: String(params.slotGroupId || '').trim(),
    insertPosition: String(params.insertPosition || '').trim(),
    cardSlug: slugifyCardName(params.cardSlug || params.cardBundle?.cardSlug || 'default_card'),
    engine: String(params.engine || '').trim(),
    chainId: String(params.chainId || '').trim(),
    maxFrames: normInputForJob.maxFrames,
    targetTextOverride: String(params.targetTextOverride || '').trim(),
    sizeModeOverride: String(params.sizeModeOverride ?? params.sizeMode ?? params.resolutionMode ?? '').trim(),
    widthOverride: Number(params.width) > 0 ? Number(params.width) : null,
    heightOverride: Number(params.height) > 0 ? Number(params.height) : null,
    characterScopeOverride: String(params.characterScopeOverride || '').trim(),
    persistMaxFramesOverride: params.persistMaxFramesOverride !== false,
    dedupeKey,
    step: initialStep,
    status: 'running',
    currentStage: `step${initialStep}`,
    message: '任务已创建，正在准备...',
    progressText: '任务已创建，正在准备...',
    skipped: false,
    reason: '',
    pauseStage: null,
    skipReason: '',
    errorCode: '',
    error: '',
    cardProfile: null,
    cardArchive: null,
    activeWorldbookSummary: null,
    storyboard: null,
    expandedFrames: null,
    images: [],
    ackedAt: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  jobsMap.set(jobId, job);
  jobAbortControllers.set(jobId, controller);
  trimJobsCache();

  emitEvent('job_started', { jobId, step: job.step, status: job.status }, ownerKey);

  const p = new Promise((resolve) => {
    setImmediate(() => {
      executeJobAsync(job, params, userDirs).then(resolve, () => resolve(job));
    });
  });
  jobPromises.set(jobId, p);

  return job;
}

/* ============================================================================
 * tavern_host 前端主接口分步协同 & 沙盒预览
 * ============================================================================ */

function buildStagePrompt({ step, payload = {}, userDirs }) {
  const cfg = loadUserConfig(userDirs);
  ensureWorldbookMigration(userDirs, cfg);
  const s = Number(payload.stage ?? step);
  const input = normalizeStageInput(payload, cfg);
  const packs = findMatchingPacks({
    cardName: input.cardName,
    cardSlug: input.cardSlug,
    userCineframeDir: userDirs.cineframeDir,
  });

  if (s === 1) {
    const wbRes = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard: null });
    return {
      step: 1,
      skip: true,
      skipped: false,
      cacheHit: true,
      zeroToken: true,
      reason: wbRes.primaryBook
        ? `已挂载绘图世界书「${wbRes.primaryBook.name}」（0-Token 本地激活）`
        : '未绑定绘图世界书，将使用原卡基础参考兜底（0-Token）',
      cardProfile: wbRes.resolvedArchive,
      cardArchive: wbRes.resolvedArchive,
      activeWorldbookSummary: wbRes.worldbookCtx.activeSummary,
      messages: [],
    };
  }

  if (s === 2) {
    const cleanTargetText = String(input.targetText || input.messageText || '').trim();
    if (!cleanTargetText) {
      return {
        step: 2,
        skip: true,
        skipped: true,
        reason: '当前楼层正文为空',
        messages: [],
      };
    }
    const wbRes = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard: null });
    const usePackFallback = wbRes.worldbookCtx.fallbackMode === 'raw_card' && packs.length > 0;
    const packAddendum = usePackFallback ? buildPackContextAddendum(packs) : '';
    let archive = payload.cardArchive || payload.cardProfile || wbRes.resolvedArchive;
    if (usePackFallback) archive = applyPacksToArchive(archive, packs);

    const step2Input = input.hasExplicitRecentShots
      ? input
      : Object.assign({}, input, {
        recentShots: getRecentShots(input.cardSlug, userDirs?.ownerKey || userDirs?.userRoot || '', payload.chatId || ''),
      });
    const promptSpec = buildStep2PromptPayload(step2Input, archive, cfg, packAddendum, wbRes.worldbookCtx);
    const minTokensFloor = promptSpec.maxFrames >= 4 ? 6144 : (promptSpec.maxFrames >= 3 ? 4096 : 0);
    return {
      step: 2,
      skip: false,
      skipped: false,
      reason: '',
      minTokensFloor,
      activeWorldbookSummary: wbRes.worldbookCtx.activeSummary,
      messages: buildMessagesFromPromptSpec(promptSpec),
      promptSpec,
    };
  }

  if (s === 3) {
    const rawSb = payload.storyboard || {};
    let storyboard = Array.isArray(rawSb.frames)
      ? rawSb
      : normalizeStoryboardPlan(rawSb, input.targetText, { ratingCap: input.ratingCap, maxFrames: input.maxFrames });

    const s1Wb = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard: null });
    const preArchive = payload.cardArchive || payload.cardProfile || s1Wb.resolvedArchive;
    storyboard = enforceStoryboardCharacterScope(storyboard, {
      triggerScope: input.triggerScope,
      worldbookCtx: s1Wb.worldbookCtx,
      cardArchive: preArchive,
      isSlotOverride: input.isSlotOverride,
      hasExplicitScopeOverride: input.hasExplicitScopeOverride,
      userPersonaName: input.userPersonaName,
    });
    if (!storyboard || storyboard.skipped || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0) {
      return {
        step: 3,
        skip: true,
        skipped: true,
        reason: storyboard?.skip_reason || '缺少有效分镜帧',
        messages: [],
      };
    }

    const wbRes = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard });
    const usePackFallback = wbRes.worldbookCtx.fallbackMode === 'raw_card' && packs.length > 0;
    const packAddendum = usePackFallback ? buildPackContextAddendum(packs) : '';
    let archive = payload.cardArchive || payload.cardProfile || wbRes.resolvedArchive;
    if (usePackFallback) archive = applyPacksToArchive(archive, packs);

    const promptSpec = buildStep3PromptPayload(storyboard, archive, cfg, packAddendum, {
      worldbookCtx: wbRes.worldbookCtx,
      targetText: input.targetText || input.messageText || '',
      mvuStateSummary: input.mvuStateSummary || '',
      stateVars: input.stateVars || null,
      userDemand: input.userDemand || '',
      ratingCap: input.ratingCap || cfg.ratingCap || 'X',
      promptFormat: input.promptFormat || cfg.promptFormat || 'mixed',
      enrichmentLevel: input.enrichmentLevel || cfg.enrichmentLevel || 'cinematic',
      triggerScope: input.triggerScope,
      isSlotOverride: input.isSlotOverride,
      hasExplicitScopeOverride: input.hasExplicitScopeOverride,
      maxFrames: input.maxFrames,
    });
    const frameCountForTokens = Math.max(storyboard.frames.length || 1, input.maxFrames || 1);
    const minTokensFloor = frameCountForTokens >= 4 ? 6144 : (frameCountForTokens >= 3 ? 4096 : 0);
    return {
      step: 3,
      skip: false,
      skipped: false,
      reason: '',
      minTokensFloor,
      activeWorldbookSummary: wbRes.worldbookCtx.activeSummary,
      messages: buildMessagesFromPromptSpec(promptSpec),
      promptSpec,
    };
  }

  throw new Error(`不支持构建提示词的阶段 step=${s}（仅支持 1/2/3）`);
}

async function parseStageOutput({ step, rawOutput, payload = {}, userDirs }) {
  const cfg = loadUserConfig(userDirs);
  ensureWorldbookMigration(userDirs, cfg);
  const s = Number(payload.stage ?? step);
  const input = normalizeStageInput(payload, cfg);
  const packs = findMatchingPacks({
    cardName: input.cardName,
    cardSlug: input.cardSlug,
    userCineframeDir: userDirs.cineframeDir,
  });

  if (s === 1) {
    const wbRes = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard: null });
    const usePackFallback = wbRes.worldbookCtx.fallbackMode === 'raw_card' && packs.length > 0;
    let archive = wbRes.resolvedArchive;
    if (usePackFallback) archive = applyPacksToArchive(archive, packs);
    const hasRawOutput = Boolean(rawOutput && String(rawOutput).trim());
    if (hasRawOutput) {
      const existing = readCardArchiveSync(userDirs.cineframeDir, input.cardSlug);
      archive = parseStep1Output(rawOutput, existing, {
        cardSlug: input.cardSlug,
        cardName: input.cardName,
      });
    }
    archive = (await runHooks('afterRecognize', archive, { cardSlug: input.cardSlug, cfg })) || archive;
    if (hasRawOutput && userDirs.cineframeDir) {
      await saveCardArchive(userDirs.cineframeDir, input.cardSlug, archive);
    }
    return {
      step: 1,
      skipped: false,
      zeroToken: !rawOutput,
      reason: '',
      cardProfile: archive,
      cardArchive: archive,
      activeWorldbookSummary: wbRes.worldbookCtx.activeSummary,
    };
  }

  if (s === 2) {
    const wbRes = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard: null });
    const usePackFallback = wbRes.worldbookCtx.fallbackMode === 'raw_card' && packs.length > 0;
    let archive = payload.cardArchive || payload.cardProfile || wbRes.resolvedArchive;
    if (!(payload.cardArchive || payload.cardProfile) && usePackFallback) {
      archive = applyPacksToArchive(archive, packs);
    }
    const baseStoryboard = input.baseStoryboard
      ? normalizeStoryboardPlan(
        Array.isArray(input.baseStoryboard)
          ? input.baseStoryboard
          : (Array.isArray(input.baseStoryboard.frames) ? input.baseStoryboard : { skipped: false, frames: [input.baseStoryboard] }),
        input.targetText || input.messageText,
        { ratingCap: input.ratingCap || cfg.ratingCap || 'X', maxFrames: input.maxFrames },
      )
      : null;
    let rawStoryboard = parseStep2Output(rawOutput, input.targetText || input.messageText, {
      ratingCap: input.ratingCap || cfg.ratingCap || 'X',
      maxFrames: input.maxFrames,
      baseStoryboard,
    });
    rawStoryboard = (await runHooks('afterPlan', rawStoryboard, { cardSlug: input.cardSlug, cfg })) || rawStoryboard;
    const storyboard = enforceStoryboardCharacterScope(rawStoryboard, {
      triggerScope: input.triggerScope,
      worldbookCtx: wbRes.worldbookCtx,
      cardArchive: archive,
      isSlotOverride: input.isSlotOverride,
      hasExplicitScopeOverride: input.hasExplicitScopeOverride,
      userPersonaName: input.userPersonaName,
    });
    const effectivePauseStage = resolveReviewPauseStage(payload, cfg);
    if (effectivePauseStage !== 'after_step2' && !storyboard.skipped && Array.isArray(storyboard.frames) && storyboard.frames.length > 0) {
      recordRecentShots(input.cardSlug, storyboard, {
        ownerKey: userDirs?.ownerKey || userDirs?.userRoot || '',
        chatId: payload.chatId || '',
        mesId: payload.mesId ?? null,
      });
    }
    return {
      step: 2,
      skipped: Boolean(storyboard.skipped),
      reason: storyboard.skip_reason || '',
      storyboard,
    };
  }

  if (s === 3) {
    const rawSb = payload.storyboard || {};
    let storyboard = Array.isArray(rawSb.frames)
      ? rawSb
      : normalizeStoryboardPlan(rawSb, input.targetText, { ratingCap: input.ratingCap, maxFrames: input.maxFrames });
    const s1Wb = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard: null });
    const s1UsePack = s1Wb.worldbookCtx.fallbackMode === 'raw_card' && packs.length > 0;
    let preArchive = payload.cardArchive || payload.cardProfile || s1Wb.resolvedArchive;
    if (!(payload.cardArchive || payload.cardProfile) && s1UsePack) {
      preArchive = applyPacksToArchive(preArchive, packs);
    }
    storyboard = enforceStoryboardCharacterScope(storyboard, {
      triggerScope: input.triggerScope,
      worldbookCtx: s1Wb.worldbookCtx,
      cardArchive: preArchive,
      isSlotOverride: input.isSlotOverride,
      hasExplicitScopeOverride: input.hasExplicitScopeOverride,
      userPersonaName: input.userPersonaName,
    });
    if (!storyboard || storyboard.skipped || !Array.isArray(storyboard.frames) || storyboard.frames.length === 0) {
      return {
        step: 3,
        skipped: true,
        reason: storyboard?.skip_reason || '缺少有效分镜帧',
        expandedFrames: [],
        activeWorldbookSummary: s1Wb.worldbookCtx.activeSummary,
      };
    }
    const wbRes = resolveStageWorldbookContext({ input, cfg, userDirs, storyboard });
    const usePackFallback = wbRes.worldbookCtx.fallbackMode === 'raw_card' && packs.length > 0;
    let archive = payload.cardArchive || payload.cardProfile || wbRes.resolvedArchive;
    if (!(payload.cardArchive || payload.cardProfile) && usePackFallback) {
      archive = applyPacksToArchive(archive, packs);
    }
    let expanded = parseStep3Output(rawOutput, storyboard, archive, {
      promptFormat: input.promptFormat || cfg.promptFormat || 'mixed',
      enrichmentLevel: input.enrichmentLevel || cfg.enrichmentLevel || 'cinematic',
      maxFrames: Math.min(storyboard.frames.length || input.maxFrames, input.maxFrames),
      maxImagesPerTurn: cfg?.runtime?.maxImagesPerTurn,
      worldbookCtx: wbRes.worldbookCtx,
      triggerScope: input.triggerScope,
      isSlotOverride: input.isSlotOverride,
      hasExplicitScopeOverride: input.hasExplicitScopeOverride,
      userPersonaName: input.userPersonaName,
      worldbookGuards: wbRes.worldbookCtx.worldbookGuards,
    });
    expanded = (await runHooks('afterExpand', expanded, { cardSlug: input.cardSlug, cfg })) || expanded;
    return {
      step: 3,
      skipped: false,
      reason: '',
      expandedFrames: expanded.frames,
      activeWorldbookSummary: wbRes.worldbookCtx.activeSummary,
    };
  }

  throw new Error(`不支持解析输出的阶段 step=${s}（仅支持 1/2/3）`);
}

module.exports = {
  eventBus,
  withFileLock,
  resolveUserDirs,
  loadUserConfig,
  saveUserConfig,
  maskConfigSecrets,
  listCards,
  getCard,
  saveCard,
  deleteCard,
  findHistoryRecord,
  queryGallery,
  deleteGalleryImage,
  pruneGallery,
  startJob,
  getJob,
  listJobs,
  ackJob,
  serializeJobSummary,
  waitForJob,
  cancelJob,
  buildStagePrompt,
  parseStageOutput,
  ensureWorldbookMigration,
  resolveStageWorldbookContext,
};
