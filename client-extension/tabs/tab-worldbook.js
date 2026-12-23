/**
 * 绘幕 (CineFrame) v2.0 页签 2：世界书（Studio Cine-Inspector）
 * 书架切换与绑卡 · AI 书写紧凑条 · 浅层级条目检视流 · 玩家入画与本书选项
 * 零 Emoji · 零内联 style · 100% 功能保真
 */
import { svgIcon } from '../icons.js?v=2.1.6';
import {
  SLOT_REASONING_EFFORT_OPTIONS,
  USER_APPEARANCE_PREFS,
  escapeHtml,
  isWbCharacterScope,
  normalizeCharacterScope,
  normalizeGeneralCharacterScope,
  normalizePlayerFramePref,
  normalizeReasoningEffort,
  normalizeWbCharacterScope,
} from '../shared.js?v=2.1.6';

const LORE_CATEGORIES = [
  { value: 'world', label: '世界背景' },
  { value: 'location', label: '场景地点' },
  { value: 'outfit', label: '专属衣着' },
  { value: 'prop', label: '道具特效' },
  { value: 'play', label: '特殊Play' },
  { value: 'rule', label: '导演法则' },
];

const LORE_FILTER_CATEGORIES = [
  { value: 'all', label: '全部分类' },
  { value: 'world', label: '世界' },
  { value: 'rule', label: '法则' },
  { value: 'location', label: '地点' },
  { value: 'outfit', label: '衣着' },
  { value: 'prop', label: '道具' },
  { value: 'play', label: '互动' },
];

const LORE_CATEGORY_MAP = Object.fromEntries(
  LORE_CATEGORIES.map((c) => [c.value, c.label]),
);

const GENDER_OPTIONS = ['女', '男', '其他'];

const EXPLICIT_MATCH_REASONS = new Set([
  'explicit_bind',
  'bound_card',
  'bound',
  'explicit',
]);

const CARD_VERSION_SUFFIX_RE = /(?:[_\-\s]*\(|[_\-\s]+)v?\d+(?:\.\d+)+(?:[-_][a-z0-9]+)?\)?$/i;

function stripCardVersionSuffix(rawName) {
  const raw = String(rawName == null ? '' : rawName).trim();
  if (!raw) return '';
  const withoutExt = raw.replace(/\.(png|json|webp|jpe?g)$/i, '').trim();
  const stripped = withoutExt.replace(CARD_VERSION_SUFFIX_RE, '').replace(/[_\-\s]+$/g, '').trim();
  return stripped || withoutExt;
}

function buildBaseCardKeys(cardSlug, cardName) {
  const keys = new Set();
  const slugBase = stripCardVersionSuffix(cardSlug);
  const nameBase = stripCardVersionSuffix(cardName);
  for (const val of [slugBase, nameBase]) {
    if (!val) continue;
    keys.add(val);
    const slugified = val
      .replace(/[\\/:*?"<>|\s\x00-\x1f]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[_.]+|[_.]+$/g, '');
    if (slugified) keys.add(slugified);
  }
  return keys;
}

function resolveCardBoundBookRawId(cardWorldbookMap, cardSlug, cardName = '') {
  const map = cardWorldbookMap && typeof cardWorldbookMap === 'object' ? cardWorldbookMap : {};
  const cleanSlug = String(cardSlug || '').trim();
  if (cleanSlug && Object.prototype.hasOwnProperty.call(map, cleanSlug)) {
    return map[cleanSlug] || '';
  }
  const baseKeys = buildBaseCardKeys(cleanSlug, cardName);
  for (const bk of baseKeys) {
    if (Object.prototype.hasOwnProperty.call(map, bk)) {
      return map[bk] || '';
    }
  }
  for (const [k, v] of Object.entries(map)) {
    const kBase = stripCardVersionSuffix(k);
    if (kBase && baseKeys.has(kBase)) {
      return v || '';
    }
  }
  return '';
}

function isWorldbookBoundToCard(book, cardSlug, cardName, boundBookId, rawBoundId = '') {
  if (!book || !cardSlug) return false;
  if (rawBoundId === '__none__') return false;
  if (boundBookId && boundBookId === book.id) return true;
  const list = Array.isArray(book.boundCards) ? book.boundCards : [];
  if (list.includes(cardSlug)) return true;
  const baseKeys = buildBaseCardKeys(cardSlug, cardName);
  return list.some((c) => {
    const cs = String(c || '').trim();
    if (!cs) return false;
    if (baseKeys.has(cs)) return true;
    const csBase = stripCardVersionSuffix(cs);
    return Boolean(csBase && baseKeys.has(csBase));
  });
}

export function createWorldbookTab(uiCtx) {
  const {
    deps = {},
    getState,
    getPrefs,
    savePrefs,
    getServerConfig,
    saveServerConfig,
    showToast,
    announce,
    render: requestRender,
    syncHeader,
    getDialog,
    openDetailsSet,
    getAllChains,
    getWriterPresetsAll,
    getActiveWriterPreset,
    downloadJsonFile,
  } = uiCtx;

  const {
    onSelectWorldbook,
    onCreateWorldbook,
    onSaveWorldbook,
    onDeleteWorldbook,
    onBindWorldbook,
    onImportWorldbook,
    onRunWriter,
  } = deps;

  const splitCommaList = (raw) => String(raw || '')
    .split(/[,，\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const splitUniqueCommaList = (raw) => {
    const seen = new Set();
    const out = [];
    for (const s of splitCommaList(raw)) {
      if (seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  };

  const normalizeGenderChoice = uiCtx.normalizeGenderChoice || ((raw) => {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'female' || s === '1girl' || s === '女') return '女';
    if (s === 'male' || s === '1boy' || s === '男') return '男';
    if (s === 'other' || s === '其他') return '其他';
    return String(raw || '').trim() || '女';
  });

  // 页签私有瞬态状态（零原生弹窗）
  let wbFilterMode = 'all'; // 'all' | 'character' | 'constant' | 'keyword'
  let wbCategoryFilter = 'all'; // 'all' | 'world' | 'rule' | 'location' | 'outfit' | 'prop' | 'play'
  let wbSearchQuery = '';
  const expandedEntryIds = new Set();
  const confirmDeleteEntryIds = new Set();
  let wbInlineMode = null; // null | 'new-book' | 'rename-book' | 'import' | 'confirm-del-book'
  let wbNewBookName = '';
  let wbNewBookBind = true;
  let wbNewBookDup = null; // { id, name } | null
  let wbRenameBookName = '';
  let wbImportMode = 'json'; // 'json' | 'card-wb'
  let wbImportMergeMode = 'create'; // 'create' | 'overwrite' | 'append'
  let wbImportBindCurrent = true;
  let wbImportJsonText = '';
  const wbCardExtractSelected = new Set();
  let wbDraftVersion = 0;
  let wbSaving = false;
  let wbSaveMutex = Promise.resolve();
  let wbKnowledgeOpen = false;
  const kbPreviewIds = new Set();
  let kbDraftCustomNotes = null;
  let kbDirty = false;
  let wbWriterAbortCtrl = null;
  let wbWriterFocusHint = '';
  let wbWriterLastReport = null; // { bookId, round, addedCount, updatedCount, roundSummary, nextRoundFocus }
  let wbWriterLastError = null; // { bookId, message, mode }
  let lastRootEl = null;
  let lastRenderedBookId = '__init__';

  function isWbDirty() {
    return Boolean(getState()?.wbDirty);
  }

  function setWbDirty(flag) {
    const st = getState();
    if (st && typeof st === 'object') {
      st.wbDirty = Boolean(flag);
    }
  }

  function clearStashedWorldbookDraft(bookId) {
    const id = String(bookId || '').trim();
    if (!id) return;
    getState()?.unsavedWorldbookDrafts?.delete?.(id);
  }

  /* ==========================================================================
   * 数据模板与工具函数
   * ======================================================================== */

  function renderConfirmBar(opts) {
    if (typeof uiCtx.confirmBarHtml === 'function') {
      return uiCtx.confirmBarHtml(opts);
    }
    const {
      message = '确认执行此操作？',
      confirmAttr = '',
      cancelAttr = '',
      confirmLabel = '确认删除',
      cancelLabel = '取消',
    } = opts || {};
    return `
      <div class="cf-confirm-bar" role="alert">
        <span class="cf-confirm-msg">${escapeHtml(message)}</span>
        <div class="cf-cluster">
          <button type="button" class="cf-btn cf-btn--sm cf-btn--danger" ${confirmAttr}>${escapeHtml(confirmLabel)}</button>
          <button type="button" class="cf-btn cf-btn--sm" ${cancelAttr}>${escapeHtml(cancelLabel)}</button>
        </div>
      </div>`;
  }

  function ensureWorldbookObjectFields(book) {
    if (!book || typeof book !== 'object') return null;
    if (!Array.isArray(book.boundCards)) book.boundCards = [];
    if (!Array.isArray(book.cardAliases)) book.cardAliases = [];
    if (book.maxTriggeredEntries === undefined || book.maxTriggeredEntries === null) {
      book.maxTriggeredEntries = 8;
    }
    if (!book.playerEntry || typeof book.playerEntry !== 'object') {
      const bundle = getState().currentCardBundle;
      book.playerEntry = {
        enabled: true,
        locked: false,
        name: bundle?.userName || '玩家',
        gender: '',
        framePreference: 'auto',
        appearanceCn: '',
        dnaTags: '',
      };
    } else if (book.playerEntry.locked === undefined) {
      book.playerEntry.locked = false;
    }
    if (!Array.isArray(book.entries)) book.entries = [];
    return book;
  }

  function createEmptyWorldbookTemplate(name, bundle, bindSlug = '') {
    return {
      id: '',
      name: String(name || '新建绘幕世界书').trim(),
      description: '',
      boundCards: bindSlug ? [bindSlug] : [],
      cardAliases: bundle?.cardName ? [bundle.cardName] : [],
      isGlobal: false,
      recommendedChainId: '',
      maxTriggeredEntries: 8,
      playerEntry: {
        enabled: true,
        locked: false,
        name: bundle?.userName || '玩家',
        gender: '',
        framePreference: 'auto',
        appearanceCn: '',
        dnaTags: '',
      },
      entries: [],
    };
  }

  function createBlankCharacterEntry(seq = 1) {
    return {
      id: `char_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      kind: 'character',
      title: `新角色 ${seq}`,
      enabled: true,
      locked: false,
      source: 'manual',
      order: 100,
      name: `新角色 ${seq}`,
      aliases: [],
      gender: '女',
      triggerMode: 'character_present',
      appearanceCn: '',
      dnaTags: '',
      baseOutfits: [
        { label: '日常常服', sceneHint: '日常外出 / 室内', tagsEn: '', rating: 'S' },
      ],
      defaultUc: '',
    };
  }

  function createBlankLoreEntry(seq = 1) {
    return {
      id: `lore_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      kind: 'lore',
      title: `新词条 ${seq}`,
      category: 'world',
      enabled: true,
      locked: false,
      source: 'manual',
      order: 100,
      triggerMode: 'keyword',
      keys: [],
      secondaryKeys: [],
      excludeKeys: [],
      ratingGate: 'all',
      mutexGroup: '',
      injectStep2: true,
      injectStep3: true,
      contentStep2: '',
      contentStep3: '',
      protectedTags: '',
      stripUcTags: '',
    };
  }

  function filterWorldbookEntries(entries = []) {
    const q = wbSearchQuery.trim().toLowerCase();
    return entries.filter((ent) => {
      if (!ent || typeof ent !== 'object') return false;
      if (wbFilterMode === 'character' && ent.kind !== 'character') return false;
      if (wbFilterMode === 'constant' && ent.triggerMode !== 'constant') return false;
      if (wbFilterMode === 'keyword') {
        if (ent.kind !== 'lore' || ent.triggerMode !== 'keyword') return false;
      }
      if (wbCategoryFilter !== 'all') {
        if (ent.kind !== 'lore' || (ent.category || 'world') !== wbCategoryFilter) return false;
      }
      if (!q) return true;
      const haystack = [
        ent.title,
        ent.name,
        ...(Array.isArray(ent.aliases) ? ent.aliases : []),
        ...(Array.isArray(ent.keys) ? ent.keys : []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }

  function getScopeRoot(preferredEl) {
    if (preferredEl && preferredEl.isConnected) return preferredEl;
    if (lastRootEl && lastRootEl.isConnected) return lastRootEl;
    return getDialog?.() || null;
  }

  function computeScopeCharacterStats(curBook, st) {
    const primaryEntries = Array.isArray(curBook?.entries) ? curBook.entries : [];
    const primaryTotal = primaryEntries.filter((e) => e?.kind === 'character').length;
    const primaryEnabled = primaryEntries.filter((e) => e?.kind === 'character' && e.enabled !== false).length;
    const primaryDisabled = primaryTotal - primaryEnabled;
    const curId = curBook?.id || '';
    const globalBooks = Array.isArray(st?.globalWorldbooks) ? st.globalWorldbooks : [];
    let globalTotal = 0;
    let globalEnabled = 0;
    for (const gb of globalBooks) {
      if (!gb || (curId && gb.id === curId)) continue;
      const gEntries = Array.isArray(gb.entries) ? gb.entries : [];
      for (const e of gEntries) {
        if (e?.kind !== 'character') continue;
        globalTotal += 1;
        if (e.enabled !== false) globalEnabled += 1;
      }
    }
    const globalDisabled = globalTotal - globalEnabled;
    return {
      primaryTotal,
      primaryEnabled,
      primaryDisabled,
      globalTotal,
      globalEnabled,
      globalDisabled,
      totalChars: primaryTotal + globalTotal,
      enabledChars: primaryEnabled + globalEnabled,
      disabledChars: primaryDisabled + globalDisabled,
    };
  }

  function buildScopeHintText(scopeVal, statsOrEnabledCnt, totalCntOrDirty, maybeIsDirtyFlag) {
    const stats = (statsOrEnabledCnt && typeof statsOrEnabledCnt === 'object')
      ? statsOrEnabledCnt
      : {
          enabledChars: Number(statsOrEnabledCnt) || 0,
          totalChars: Number(totalCntOrDirty) || 0,
          disabledChars: Math.max(0, (Number(totalCntOrDirty) || 0) - (Number(statsOrEnabledCnt) || 0)),
          globalEnabled: 0,
        };
    const isDirtyFlag = (statsOrEnabledCnt && typeof statsOrEnabledCnt === 'object')
      ? Boolean(totalCntOrDirty)
      : Boolean(maybeIsDirtyFlag);
    const isOn = isWbCharacterScope(scopeVal);
    let baseText;
    if (!isOn) {
      baseText = '未开启时按总控范围出图；取消勾选的角色仍默认禁画';
    } else if (stats.enabledChars === 0) {
      if (stats.disabledChars > 0) {
        baseText = '当前无已勾选角色，出图时将自动回退为仅有人物登场时（注：未勾选角色仍默认禁画，可能跳过对应镜头）';
      } else {
        baseText = '当前无已勾选角色，出图时将自动回退为仅有人物登场时';
      }
    } else {
      const globalSuffix = stats.globalEnabled > 0 ? `（含全局附加 ${stats.globalEnabled} 名）` : '';
      if (scopeVal === 'wb_enabled_focus') {
        baseText = `当前已勾选 ${stats.enabledChars}/${stats.totalChars} 名主角${globalSuffix}，允许同框配角，未勾选角色禁画`;
      } else {
        baseText = `当前仅绘制已勾选的 ${stats.enabledChars}/${stats.totalChars} 名角色${globalSuffix}（纯净立绘）`;
      }
    }
    return isDirtyFlag ? `${baseText}（勾选改动请保存世界书后生效）` : baseText;
  }

  function syncDirtyIndicators(scopeEl) {
    const root = getScopeRoot(scopeEl);
    if (!root) return;
    const stNow = getState();
    const isDirtyNow = isWbDirty();
    const badge = root.querySelector('[data-cf-wb-dirty-badge]');
    if (badge) badge.hidden = !isDirtyNow;
    const dot = root.querySelector('[data-cf-wb-save-dot]');
    if (dot) dot.hidden = !isDirtyNow;
    const hintEl = root.querySelector('[data-cf-wb-scope-hint]');
    if (hintEl) {
      const stats = computeScopeCharacterStats(stNow?.editingWorldbook || null, stNow);
      const scopeNow = normalizeCharacterScope((getPrefs?.() || {}).characterScope, 'all');
      hintEl.textContent = buildScopeHintText(scopeNow, stats, isDirtyNow);
    }
  }

  function markDirty(scopeEl) {
    wbDraftVersion += 1;
    setWbDirty(true);
    syncDirtyIndicators(scopeEl);
  }

  function buildEntrySummary(ent) {
    const isChar = ent.kind === 'character';
    const isConstant = ent.triggerMode === 'constant';
    if (isChar) {
      const gLabel = normalizeGenderChoice(ent.gender);
      const outfitCount = Array.isArray(ent.baseOutfits) ? ent.baseOutfits.length : 0;
      const parts = [gLabel];
      if (isConstant) parts.push('常驻');
      parts.push(`${outfitCount} 套衣着`);
      return parts.join(' · ');
    }
    const catLabel = LORE_CATEGORY_MAP[ent.category] || '词条';
    const keysCount = Array.isArray(ent.keys) ? ent.keys.filter(Boolean).length : 0;
    if (isConstant) return `${catLabel} · 常驻`;
    if (keysCount > 0) return `${catLabel} · ${keysCount} 触发词`;
    return catLabel;
  }

  function getInjectBadgeInfo(ent) {
    if (ent.kind === 'character') {
      return { text: '②+③锁轨', cls: 'cf-badge--accent' };
    }
    if (ent.injectStep2 && ent.injectStep3) {
      return { text: '②+③', cls: 'cf-badge--accent' };
    }
    if (ent.injectStep2) {
      return { text: '②', cls: 'cf-badge--ok' };
    }
    if (ent.injectStep3) {
      return { text: '③', cls: 'cf-badge--ok' };
    }
    return { text: '未注入', cls: '' };
  }

  /* ==========================================================================
   * DOM -> 模型无损回写（切页、筛选、保存、AI 写书前必调）
   * ======================================================================== */

  function readWorldbookEditsFromDom(preferredEl) {
    const book = getState().editingWorldbook;
    const scopeEl = getScopeRoot(preferredEl);
    if (!book || !scopeEl) return book || null;
    ensureWorldbookObjectFields(book);

    // 1. 玩家入画设定与本书全局选项（仅当该区段在 DOM 中时更新）
    const plEnEl = scopeEl.querySelector('[data-cf-wb-pl-check="enabled"]');
    if (plEnEl) book.playerEntry.enabled = Boolean(plEnEl.checked);
    const plLockEl = scopeEl.querySelector('[data-cf-wb-pl-check="locked"]');
    if (plLockEl) book.playerEntry.locked = Boolean(plLockEl.checked);
    const plNameEl = scopeEl.querySelector('[data-cf-wb-pl="name"]');
    if (plNameEl) book.playerEntry.name = plNameEl.value.trim();
    const plGenEl = scopeEl.querySelector('[data-cf-wb-pl="gender"]');
    if (plGenEl) book.playerEntry.gender = plGenEl.value.trim();
    const plPrefEl = scopeEl.querySelector('[data-cf-wb-pl="framePreference"]');
    if (plPrefEl) book.playerEntry.framePreference = plPrefEl.value || 'auto';
    const plCnEl = scopeEl.querySelector('[data-cf-wb-pl="appearanceCn"]');
    if (plCnEl) book.playerEntry.appearanceCn = plCnEl.value.trim();
    const plDnaEl = scopeEl.querySelector('[data-cf-wb-pl="dnaTags"]');
    if (plDnaEl) book.playerEntry.dnaTags = plDnaEl.value.trim();

    const optChainEl = scopeEl.querySelector('[data-cf-wb-opt="recommendedChainId"]');
    if (optChainEl) book.recommendedChainId = optChainEl.value;
    const optMaxEl = scopeEl.querySelector('[data-cf-wb-opt="maxTriggeredEntries"]');
    if (optMaxEl) {
      const rawMax = String(optMaxEl.value ?? '').trim();
      const n = rawMax === '' ? NaN : Number(rawMax);
      book.maxTriggeredEntries = Number.isFinite(n) && n >= 1 ? Math.round(n) : 8;
    }
    const optAliasesEl = scopeEl.querySelector('[data-cf-wb-opt="cardAliases"]');
    if (optAliasesEl) book.cardAliases = splitCommaList(optAliasesEl.value);

    // 2. 仅按 entry.id 原地回写当前可见条目（含折叠态头部启用/锁定开关），绝不丢失被筛选或折叠的条目
    const entryMap = new Map(book.entries.map((e) => [String(e.id), e]));
    scopeEl.querySelectorAll('[data-cf-wb-entry-id]').forEach((cardEl) => {
      const eid = cardEl.dataset.cfWbEntryId;
      const ent = entryMap.get(eid);
      if (!ent) return;

      const enEl = cardEl.querySelector('[data-cf-wb-entry-enable]');
      if (enEl) ent.enabled = Boolean(enEl.checked);
      const lockBtn = cardEl.querySelector('[data-cf-wb-entry-act="toggle-lock"]');
      if (lockBtn) ent.locked = lockBtn.getAttribute('aria-pressed') === 'true';

      const bodyEl = cardEl.querySelector('.cf-entry-body');
      if (!bodyEl) return;

      // 同步分段按钮字段（gender / triggerMode / ratingGate）
      bodyEl.querySelectorAll('[data-cf-wb-ef-seg][aria-pressed="true"]').forEach((segBtn) => {
        const k = segBtn.dataset.cfWbEfSeg;
        const val = segBtn.dataset.val;
        if (k && val !== undefined) ent[k] = val;
      });

      if (ent.kind === 'character') {
        const nameEl = bodyEl.querySelector('[data-cf-wb-ef="name"]');
        if (nameEl) {
          const nextName = nameEl.value.trim();
          if (nextName) {
            ent.name = nextName;
            ent.title = nextName;
            delete ent._pendingEmptyName;
          } else {
            ent._pendingEmptyName = true;
          }
        }
        const aliasEl = bodyEl.querySelector('[data-cf-wb-ef="aliases"]');
        if (aliasEl) ent.aliases = splitCommaList(aliasEl.value);
        const cnEl = bodyEl.querySelector('[data-cf-wb-ef="appearanceCn"]');
        if (cnEl) ent.appearanceCn = cnEl.value.trim();
        const dnaEl = bodyEl.querySelector('[data-cf-wb-ef="dnaTags"]');
        if (dnaEl) ent.dnaTags = dnaEl.value.trim();
        const ucEl = bodyEl.querySelector('[data-cf-wb-ef="defaultUc"]');
        if (ucEl) ent.defaultUc = ucEl.value.trim();

        const outfitsBox = bodyEl.querySelector('[data-cf-wb-outfits-box]');
        if (outfitsBox) {
          const outfitRows = outfitsBox.querySelectorAll('[data-cf-wb-outfit-row]');
          ent.baseOutfits = Array.from(outfitRows).map((row) => ({
            label: row.querySelector('[data-cf-wb-of="label"]')?.value?.trim() || '',
            sceneHint: row.querySelector('[data-cf-wb-of="sceneHint"]')?.value?.trim() || '',
            rating: row.querySelector('[data-cf-wb-of="rating"]')?.value || 'S',
            tagsEn: row.querySelector('[data-cf-wb-of="tagsEn"]')?.value?.trim() || '',
          }));
        }
      } else {
        const titleEl = bodyEl.querySelector('[data-cf-wb-ef="title"]');
        if (titleEl) ent.title = titleEl.value.trim();
        const catEl = bodyEl.querySelector('[data-cf-wb-ef="category"]');
        if (catEl) ent.category = catEl.value;
        const ordEl = bodyEl.querySelector('[data-cf-wb-ef="order"]');
        if (ordEl) {
          const rawOrder = String(ordEl.value ?? '').trim();
          const n = rawOrder === '' ? NaN : Number(rawOrder);
          ent.order = Number.isFinite(n) ? Math.round(n) : 100;
        }
        const keysEl = bodyEl.querySelector('[data-cf-wb-ef="keys"]');
        if (keysEl) ent.keys = splitCommaList(keysEl.value);
        const skEl = bodyEl.querySelector('[data-cf-wb-ef="secondaryKeys"]');
        if (skEl) ent.secondaryKeys = splitCommaList(skEl.value);
        const ekEl = bodyEl.querySelector('[data-cf-wb-ef="excludeKeys"]');
        if (ekEl) ent.excludeKeys = splitCommaList(ekEl.value);
        const mxEl = bodyEl.querySelector('[data-cf-wb-ef="mutexGroup"]');
        if (mxEl) ent.mutexGroup = mxEl.value.trim();
        const inj2El = bodyEl.querySelector('[data-cf-wb-ef-check="injectStep2"]');
        if (inj2El) ent.injectStep2 = Boolean(inj2El.checked);
        const inj3El = bodyEl.querySelector('[data-cf-wb-ef-check="injectStep3"]');
        if (inj3El) ent.injectStep3 = Boolean(inj3El.checked);
        const c2El = bodyEl.querySelector('[data-cf-wb-ef="contentStep2"]');
        if (c2El) ent.contentStep2 = c2El.value.trim();
        const c3El = bodyEl.querySelector('[data-cf-wb-ef="contentStep3"]');
        if (c3El) ent.contentStep3 = c3El.value.trim();
        const protEl = bodyEl.querySelector('[data-cf-wb-ef="protectedTags"]');
        if (protEl) ent.protectedTags = protEl.value.trim();
        const stripEl = bodyEl.querySelector('[data-cf-wb-ef="stripUcTags"]');
        if (stripEl) ent.stripUcTags = stripEl.value.trim();
        const tcEl = bodyEl.querySelector('[data-cf-wb-ef="targetCharacters"]');
        if (tcEl) ent.targetCharacters = splitUniqueCommaList(tcEl.value);
      }
    });

    return book;
  }

  function stripInternalDraftFlags(book) {
    if (!book || typeof book !== 'object') return book;
    const copy = JSON.parse(JSON.stringify(book));
    if (Array.isArray(copy.entries)) {
      for (const e of copy.entries) {
        if (e && typeof e === 'object') delete e._pendingEmptyName;
      }
    }
    return copy;
  }

  function validateWorldbookForSilentSave(book, scopeEl) {
    if (!book || typeof book !== 'object') return { ok: false, reason: '缺少世界书对象' };
    const entries = Array.isArray(book.entries) ? book.entries : [];
    for (const ent of entries) {
      if (ent && ent.kind === 'character' && (ent._pendingEmptyName || !String(ent.name || '').trim())) {
        return { ok: false, reason: '存在未填写角色名的角色条目' };
      }
    }
    if (scopeEl && typeof scopeEl.querySelectorAll === 'function') {
      const nameInputs = scopeEl.querySelectorAll('[data-cf-wb-ef="name"]');
      for (const inp of nameInputs) {
        if (!String(inp?.value || '').trim()) {
          return { ok: false, reason: '存在未填写角色名的角色条目' };
        }
      }
      const rootNode = typeof scopeEl.getRootNode === 'function' ? scopeEl.getRootNode() : null;
      const activeEl = rootNode?.activeElement || (typeof document !== 'undefined' ? document.activeElement : null);
      if (activeEl && typeof activeEl.matches === 'function') {
        const isWbListField = activeEl.matches(
          '[data-cf-wb-ef="keys"], [data-cf-wb-ef="secondaryKeys"], [data-cf-wb-ef="excludeKeys"], [data-cf-wb-ef="aliases"], [data-cf-wb-ef="targetCharacters"], [data-cf-wb-opt="cardAliases"]',
        );
        if (isWbListField && /[,，]\s*$/.test(String(activeEl.value || ''))) {
          return { ok: false, reason: '触发词或别名正在输入中' };
        }
      }
    }
    return { ok: true };
  }

  function saveWorldbookSerialized(bookToSave, { rootEl = null } = {}) {
    let myMutex = null;
    const run = async () => {
      const st = getState();
      if (!bookToSave?.id) {
        if (st && typeof st === 'object' && st.pendingWbSavePromise === myMutex) {
          st.pendingWbSavePromise = null;
        }
        return null;
      }
      if (st && typeof st === 'object') {
        st.wbSaveActiveDepth = (Number(st.wbSaveActiveDepth) || 0) + 1;
      }
      wbSaving = true;
      const startGen = wbDraftVersion;
      const snapshot = stripInternalDraftFlags(bookToSave);
      try {
        const res = await onSaveWorldbook?.(snapshot);
        if (wbDraftVersion === startGen) {
          setWbDirty(false);
          clearStashedWorldbookDraft(bookToSave.id);
          clearStashedWorldbookDraft(res?.worldbook?.id);
        }
        return res;
      } finally {
        wbSaving = false;
        if (st && typeof st === 'object') {
          st.wbSaveActiveDepth = Math.max(0, (Number(st.wbSaveActiveDepth) || 0) - 1);
          if (st.pendingWbSavePromise === myMutex) {
            st.pendingWbSavePromise = null;
          }
        }
        syncDirtyIndicators(rootEl);
      }
    };
    const next = wbSaveMutex.then(run, run);
    myMutex = next.catch(() => {});
    wbSaveMutex = myMutex;
    const st = getState();
    if (st && typeof st === 'object') {
      st.pendingWbSavePromise = myMutex;
    }
    return next;
  }

  async function flushWorldbookDraftIfNeeded({ silent = true, scopeEl = null } = {}) {
    const st = getState();
    if (st?.writerBusy || wbSaving) {
      return { ok: true, skipped: true };
    }
    const curBook = st?.editingWorldbook;
    if (!curBook) return { ok: true, skipped: true };
    readWorldbookEditsFromDom(scopeEl);
    if (!isWbDirty() || !curBook.id) return { ok: true, skipped: true };
    if (silent) {
      const check = validateWorldbookForSilentSave(curBook, scopeEl);
      if (!check.ok) {
        return {
          ok: false,
          skipped: true,
          validationFailed: true,
          error: new Error(check.reason),
        };
      }
    }
    try {
      await saveWorldbookSerialized(curBook, { rootEl: scopeEl });
      uiCtx.syncHeader?.();
      uiCtx.render?.('director');
      return { ok: true, saved: true };
    } catch (err) {
      const msg = `自动保存世界书失败：${err?.message || err}`;
      if (!silent) showToast?.(msg, 'err');
      return { ok: false, error: err };
    }
  }

  const initSt = getState();
  if (initSt && typeof initSt === 'object') {
    initSt.flushDirtyWorldbook = flushWorldbookDraftIfNeeded;
  }

  async function saveDirtyWorldbookIfNeeded(rootEl) {
    const res = await flushWorldbookDraftIfNeeded({ silent: false, scopeEl: rootEl });
    if (res && res.ok === false && res.error) throw res.error;
    return true;
  }

  /* ==========================================================================
   * 渲染：单条折叠条目与条目流
   * ======================================================================== */

  function renderCharacterEntryBody(ent, eid, delConfirm, writerBusy) {
    const gVal = normalizeGenderChoice(ent.gender);
    const genderChoices = GENDER_OPTIONS.includes(gVal)
      ? GENDER_OPTIONS
      : [...GENDER_OPTIONS, gVal];
    const trigMode = ent.triggerMode === 'constant' ? 'constant' : 'character_present';
    const outfits = Array.isArray(ent.baseOutfits) ? ent.baseOutfits : [];
    const charUcDetId = `wb-char-uc-${eid}`;
    const displayName = ent.name || ent.title || '未命名角色';
    const disAttr = writerBusy ? 'disabled' : '';
    const refreshDisabled = Boolean(writerBusy || ent.locked);
    const refreshTitle = ent.locked
      ? '已锁定角色不可刷新，请先解锁'
      : '从原卡与近期对话独立刷新此角色';

    return `
      <div class="cf-grid-2">
        <div class="cf-field">
          <label class="cf-label" for="cf-wbc-name-${escapeHtml(eid)}">角色名</label>
          <input id="cf-wbc-name-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="name" value="${escapeHtml(ent.name || '')}" placeholder="输入角色标准名称" ${disAttr} />
        </div>
        <div class="cf-field">
          <label class="cf-label" for="cf-wbc-alias-${escapeHtml(eid)}">别名 / 称呼触发词</label>
          <input id="cf-wbc-alias-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="aliases" value="${escapeHtml(Array.isArray(ent.aliases) ? ent.aliases.join(', ') : (ent.aliases || ''))}" placeholder="逗号分隔，如：小宁, 师姐, 苏小姐" ${disAttr} />
        </div>
      </div>

      <div class="cf-grid-2">
        <div class="cf-row">
          <span class="cf-row-label">性别</span>
          <div class="cf-row-ctrl">
            <div class="cf-seg" role="group" aria-label="角色性别">
              ${genderChoices.map((g) => `
                <button type="button" class="cf-seg-btn" data-cf-wb-ef-seg="gender" data-val="${escapeHtml(g)}" aria-pressed="${gVal === g}" ${disAttr}>${escapeHtml(g)}</button>
              `).join('')}
            </div>
          </div>
        </div>
        <div class="cf-row">
          <span class="cf-row-label">触发方式</span>
          <div class="cf-row-ctrl">
            <div class="cf-seg" role="group" aria-label="角色触发方式">
              <button type="button" class="cf-seg-btn" data-cf-wb-ef-seg="triggerMode" data-val="character_present" aria-pressed="${trigMode === 'character_present'}" ${disAttr}>在场激活</button>
              <button type="button" class="cf-seg-btn" data-cf-wb-ef-seg="triggerMode" data-val="constant" aria-pressed="${trigMode === 'constant'}" ${disAttr}>常驻</button>
            </div>
          </div>
        </div>
      </div>

      <div class="cf-field">
        <label class="cf-label" for="cf-wbc-cn-${escapeHtml(eid)}">注入 ② · 中文外貌、气质与体态简述</label>
        <textarea id="cf-wbc-cn-${escapeHtml(eid)}" class="cf-textarea cf-textarea--sm" data-cf-wb-ef="appearanceCn" placeholder="如：黑长直及腰，浅琥珀瞳，神情沉静内敛，常穿浅灰针织开衫与深色长裙..." ${disAttr}>${escapeHtml(ent.appearanceCn || '')}</textarea>
      </div>

      <div class="cf-field">
        <label class="cf-label" for="cf-wbc-dna-${escapeHtml(eid)}">注入 ③ · 冻结外貌 DNA 与常驻配饰英文 Tag</label>
        <textarea id="cf-wbc-dna-${escapeHtml(eid)}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-wb-ef="dnaTags" placeholder="long black hair, amber eyes, pale skin, silver hairpin..." autocorrect="off" autocapitalize="none" spellcheck="false" ${disAttr}>${escapeHtml(ent.dnaTags || '')}</textarea>
      </div>

      <div class="cf-subzone cf-stack--sm" data-cf-wb-outfits-box>
        <div class="cf-cluster cf-cluster--between">
          <span class="cf-label">基础衣着 <span class="cf-meta cf-num">(${outfits.length})</span></span>
          <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-entry-act="add-outfit" data-eid="${escapeHtml(eid)}" ${disAttr}>
            ${svgIcon('plus', { size: 12 })}<span>添加衣着</span>
          </button>
        </div>

        ${outfits.length === 0 ? `
          <p class="cf-hint">暂未配置基础衣着，点击右上角添加。</p>
        ` : `
          <div class="cf-stack--xs">
            ${outfits.map((of, oIdx) => `
              <div class="cf-outfit-item" data-cf-wb-outfit-row="${oIdx}">
                <div class="cf-inline">
                  <input class="cf-input cf-grow" type="text" data-cf-wb-of="label" value="${escapeHtml(of.label || '')}" placeholder="衣着名称，如：常服" aria-label="衣着名称" ${disAttr} />
                  <input class="cf-input cf-grow" type="text" data-cf-wb-of="sceneHint" value="${escapeHtml(of.sceneHint || '')}" placeholder="场景提示，如：日常外出" aria-label="场景提示" ${disAttr} />
                  <select class="cf-select cf-select--xs" data-cf-wb-of="rating" aria-label="衣着分级" ${disAttr}>
                    ${['S', 'R', 'X'].map((r) => `<option value="${r}" ${String(of.rating || 'S').toUpperCase() === r ? 'selected' : ''}>${r}</option>`).join('')}
                  </select>
                  <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb-entry-act="del-outfit" data-eid="${escapeHtml(eid)}" data-oidx="${oIdx}" aria-label="删除衣着" title="删除此套衣着" ${disAttr}>
                    ${svgIcon('close', { size: 12 })}
                  </button>
                </div>
                <input class="cf-input cf-mono" type="text" data-cf-wb-of="tagsEn" value="${escapeHtml(of.tagsEn || of.tags || '')}" placeholder="英文服装 Tag，如：cream wool cardigan, pleated skirt" aria-label="英文服装 Tag" autocorrect="off" autocapitalize="none" spellcheck="false" ${disAttr} />
              </div>
            `).join('')}
          </div>
        `}
      </div>

      <details class="cf-collapse" data-cf-det-id="${escapeHtml(charUcDetId)}" ${openDetailsSet?.has(charUcDetId) ? 'open' : ''}>
        <summary class="cf-collapse-sum">
          <span>角色专属负面词 (defaultUc)</span>
          <span class="cf-collapse-chev" aria-hidden="true">${svgIcon('chevronRight', { size: 13 })}</span>
        </summary>
        <div class="cf-collapse-body">
          <div class="cf-field">
            <label class="cf-label" for="cf-wbc-uc-${escapeHtml(eid)}">防串色 / 特征偏移负面词</label>
            <input id="cf-wbc-uc-${escapeHtml(eid)}" class="cf-input cf-mono" type="text" data-cf-wb-ef="defaultUc" value="${escapeHtml(ent.defaultUc || '')}" placeholder="如：short hair, blonde hair, blue eyes" autocorrect="off" autocapitalize="none" spellcheck="false" ${disAttr} />
          </div>
        </div>
      </details>

      ${delConfirm && !writerBusy ? renderConfirmBar({
        message: `确认删除角色「${displayName}」？`,
        confirmAttr: `data-cf-wb-entry-act="confirm-del-entry" data-eid="${escapeHtml(eid)}"`,
        cancelAttr: `data-cf-wb-entry-act="cancel-del-entry" data-eid="${escapeHtml(eid)}"`,
        confirmLabel: '确认删除',
        cancelLabel: '取消',
      }) : `
        <div class="cf-cluster cf-cluster--between">
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-entry-act="refresh-char" data-eid="${escapeHtml(eid)}" title="${escapeHtml(refreshTitle)}" ${refreshDisabled ? 'disabled' : ''}>
              ${svgIcon('refresh', { size: 12 })}<span>单角色刷新</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-entry-act="toggle-lock" data-eid="${escapeHtml(eid)}" aria-pressed="${Boolean(ent.locked)}" ${disAttr}>
              ${svgIcon(ent.locked ? 'lock' : 'unlock', { size: 12 })}<span>${ent.locked ? '已锁定' : '锁定防覆盖'}</span>
            </button>
          </div>
          <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-entry-act="ask-del-entry" data-eid="${escapeHtml(eid)}" ${disAttr}>
            ${svgIcon('trash', { size: 12 })}<span>删除角色</span>
          </button>
        </div>
      `}
    `;
  }

  function renderLoreEntryBody(ent, eid, delConfirm, writerBusy = false) {
    const trigMode = ent.triggerMode === 'constant' ? 'constant' : 'keyword';
    const ratingGate = ent.ratingGate === 'rx_only' ? 'rx_only' : 'all';
    const keysStr = Array.isArray(ent.keys) ? ent.keys.join(', ') : String(ent.keys || '');
    const secKeysStr = Array.isArray(ent.secondaryKeys) ? ent.secondaryKeys.join(', ') : String(ent.secondaryKeys || '');
    const excKeysStr = Array.isArray(ent.excludeKeys) ? ent.excludeKeys.join(', ') : String(ent.excludeKeys || '');
    const targetCharsStr = Array.isArray(ent.targetCharacters) ? ent.targetCharacters.join(', ') : String(ent.targetCharacters || '');
    const advDetId = `wb-lore-adv-${eid}`;
    const displayTitle = ent.title || '未命名词条';
    const disAttr = writerBusy ? 'disabled' : '';

    return `
      <div class="cf-grid-2">
        <div class="cf-field">
          <label class="cf-label" for="cf-wbl-title-${escapeHtml(eid)}">词条标题</label>
          <input id="cf-wbl-title-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="title" value="${escapeHtml(ent.title || '')}" placeholder="输入词条名称" ${disAttr} />
        </div>
        <div class="cf-field">
          <label class="cf-label" for="cf-wbl-cat-${escapeHtml(eid)}">分类</label>
          <select id="cf-wbl-cat-${escapeHtml(eid)}" class="cf-select" data-cf-wb-ef="category" ${disAttr}>
            ${LORE_CATEGORIES.map((c) => `<option value="${escapeHtml(c.value)}" ${(ent.category || 'world') === c.value ? 'selected' : ''}>${escapeHtml(c.label)}</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="cf-grid-2">
        <div class="cf-row">
          <span class="cf-row-label">触发模式</span>
          <div class="cf-row-ctrl">
            <div class="cf-seg" role="group" aria-label="词条触发模式">
              <button type="button" class="cf-seg-btn" data-cf-wb-ef-seg="triggerMode" data-val="constant" aria-pressed="${trigMode === 'constant'}" ${disAttr}>常驻</button>
              <button type="button" class="cf-seg-btn" data-cf-wb-ef-seg="triggerMode" data-val="keyword" aria-pressed="${trigMode === 'keyword'}" ${disAttr}>关键词</button>
            </div>
          </div>
        </div>
        <div class="cf-row">
          <label class="cf-row-label" for="cf-wbl-order-${escapeHtml(eid)}">优先级</label>
          <div class="cf-row-ctrl">
            <input id="cf-wbl-order-${escapeHtml(eid)}" class="cf-input cf-input--xs cf-num" type="text" inputmode="numeric" data-cf-wb-ef="order" value="${escapeHtml(ent.order ?? 100)}" ${disAttr} />
          </div>
        </div>
      </div>

      ${trigMode === 'keyword' ? `
        <div class="cf-field">
          <label class="cf-label" for="cf-wbl-keys-${escapeHtml(eid)}">触发关键词（逗号分隔，自动扫正文、状态栏与分镜）</label>
          <input id="cf-wbl-keys-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="keys" value="${escapeHtml(keysStr)}" placeholder="如：古典庭院, 石拱桥, 长廊, 雨夜" ${disAttr} />
        </div>

        <div class="cf-row">
          <span class="cf-row-label">分级门控</span>
          <div class="cf-row-ctrl">
            <div class="cf-seg" role="group" aria-label="词条分级门控">
              <button type="button" class="cf-seg-btn" data-cf-wb-ef-seg="ratingGate" data-val="all" aria-pressed="${ratingGate === 'all'}" ${disAttr}>全部可触发</button>
              <button type="button" class="cf-seg-btn" data-cf-wb-ef-seg="ratingGate" data-val="rx_only" aria-pressed="${ratingGate === 'rx_only'}" ${disAttr}>仅 R/X 触发</button>
            </div>
          </div>
        </div>
      ` : ''}

      <div class="cf-subzone cf-stack--sm">
        <div class="cf-cluster">
          <span class="cf-label">注入目标</span>
          <label class="cf-check">
            <input type="checkbox" data-cf-wb-ef-check="injectStep2" ${ent.injectStep2 ? 'checked' : ''} ${disAttr} />
            <span>注入 ②（分镜）</span>
          </label>
          <label class="cf-check">
            <input type="checkbox" data-cf-wb-ef-check="injectStep3" ${ent.injectStep3 ? 'checked' : ''} ${disAttr} />
            <span>注入 ③（扩词）</span>
          </label>
        </div>

        ${ent.injectStep2 ? `
          <div class="cf-field">
            <label class="cf-label" for="cf-wbl-c2-${escapeHtml(eid)}">给 ② 分镜师的中文设定 / 景别构图要求</label>
            <textarea id="cf-wbl-c2-${escapeHtml(eid)}" class="cf-textarea cf-textarea--sm" data-cf-wb-ef="contentStep2" placeholder="如：古典庭院青石长廊与灯笼微光，雨夜适合中景或过肩镜头衬托纵深感..." ${disAttr}>${escapeHtml(ent.contentStep2 || '')}</textarea>
          </div>
        ` : ''}

        ${ent.injectStep3 ? `
          <div class="cf-field">
            <label class="cf-label" for="cf-wbl-c3-${escapeHtml(eid)}">给 ③ 扩词师的英文标准 Tag 配方</label>
            <textarea id="cf-wbl-c3-${escapeHtml(eid)}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-wb-ef="contentStep3" placeholder="chinese courtyard, stone corridor, lantern light, light rain..." autocorrect="off" autocapitalize="none" spellcheck="false" ${disAttr}>${escapeHtml(ent.contentStep3 || '')}</textarea>
          </div>
        ` : ''}

        ${(!ent.injectStep2 && !ent.injectStep3) ? `
          <p class="cf-hint">当前未勾选注入 ② 或 ③，此词条暂不参与提示词拼装。</p>
        ` : ''}
      </div>

      <details class="cf-collapse" data-cf-det-id="${escapeHtml(advDetId)}" ${openDetailsSet?.has(advDetId) ? 'open' : ''}>
        <summary class="cf-collapse-sum">
          <span>高阶触发与锁轨护栏</span>
          <span class="cf-collapse-chev" aria-hidden="true">${svgIcon('chevronRight', { size: 13 })}</span>
        </summary>
        <div class="cf-collapse-body">
          ${trigMode === 'keyword' ? `
            <div class="cf-field">
              <label class="cf-label" for="cf-wbl-skeys-${escapeHtml(eid)}">次级“与”词 (secondaryKeys)</label>
              <input id="cf-wbl-skeys-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="secondaryKeys" value="${escapeHtml(secKeysStr)}" placeholder="可选：需同时出现才触发的词（逗号分隔）" ${disAttr} />
            </div>
            <div class="cf-grid-2">
              <div class="cf-field">
                <label class="cf-label" for="cf-wbl-ekeys-${escapeHtml(eid)}">排除“非”词 (excludeKeys)</label>
                <input id="cf-wbl-ekeys-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="excludeKeys" value="${escapeHtml(excKeysStr)}" placeholder="出现则不触发" ${disAttr} />
              </div>
              <div class="cf-field">
                <label class="cf-label" for="cf-wbl-mutex-${escapeHtml(eid)}">互斥组名 (mutexGroup)</label>
                <input id="cf-wbl-mutex-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="mutexGroup" value="${escapeHtml(ent.mutexGroup || '')}" placeholder="如：场景地点 / 女主衣着" ${disAttr} />
              </div>
            </div>
          ` : ''}
          <div class="cf-field">
            <label class="cf-label" for="cf-wbl-tchars-${escapeHtml(eid)}">指定生效角色 (targetCharacters)</label>
            <input id="cf-wbl-tchars-${escapeHtml(eid)}" class="cf-input" type="text" data-cf-wb-ef="targetCharacters" value="${escapeHtml(targetCharsStr)}" placeholder="留空则自动按关键词识别或全局生效，多角色用逗号分隔" ${disAttr} />
          </div>
          <div class="cf-field">
            <label class="cf-label" for="cf-wbl-prot-${escapeHtml(eid)}">必带硬锁英文 Tag (protectedTags)</label>
            <input id="cf-wbl-prot-${escapeHtml(eid)}" class="cf-input cf-mono" type="text" data-cf-wb-ef="protectedTags" value="${escapeHtml(ent.protectedTags || '')}" placeholder="如：silver hairpin, jade pendant" autocorrect="off" autocapitalize="none" spellcheck="false" ${disAttr} />
          </div>
          <div class="cf-field">
            <label class="cf-label" for="cf-wbl-strip-${escapeHtml(eid)}">自动剔除冲突负面词 (stripUcTags)</label>
            <input id="cf-wbl-strip-${escapeHtml(eid)}" class="cf-input cf-mono" type="text" data-cf-wb-ef="stripUcTags" value="${escapeHtml(ent.stripUcTags || '')}" placeholder="若与默认负面词冲突需临时剔除的 Tag" autocorrect="off" autocapitalize="none" spellcheck="false" ${disAttr} />
          </div>
        </div>
      </details>

      ${delConfirm && !writerBusy ? renderConfirmBar({
        message: `确认删除词条「${displayTitle}」？`,
        confirmAttr: `data-cf-wb-entry-act="confirm-del-entry" data-eid="${escapeHtml(eid)}"`,
        cancelAttr: `data-cf-wb-entry-act="cancel-del-entry" data-eid="${escapeHtml(eid)}"`,
        confirmLabel: '确认删除',
        cancelLabel: '取消',
      }) : `
        <div class="cf-cluster cf-cluster--between">
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-entry-act="duplicate-entry" data-eid="${escapeHtml(eid)}" ${disAttr}>
              ${svgIcon('copy', { size: 12 })}<span>复制词条</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-entry-act="toggle-lock" data-eid="${escapeHtml(eid)}" aria-pressed="${Boolean(ent.locked)}" ${disAttr}>
              ${svgIcon(ent.locked ? 'lock' : 'unlock', { size: 12 })}<span>${ent.locked ? '已锁定' : '锁定防覆盖'}</span>
            </button>
          </div>
          <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-entry-act="ask-del-entry" data-eid="${escapeHtml(eid)}" ${disAttr}>
            ${svgIcon('trash', { size: 12 })}<span>删除词条</span>
          </button>
        </div>
      `}
    `;
  }

  function renderEntriesListHtml(book) {
    const st = getState();
    const entries = Array.isArray(book?.entries) ? book.entries : [];
    const filtered = filterWorldbookEntries(entries);

    if (!entries.length) {
      return `
        <div class="cf-empty">
          ${svgIcon('bookOpen', { size: 18 })}
          <span>本书暂无条目，可点上方「一键写世界书」自动生成，或手工新建角色与词条。</span>
        </div>`;
    }

    if (!filtered.length) {
      return `
        <div class="cf-empty">
          ${svgIcon('search', { size: 16 })}
          <span>当前筛选或搜索条件下无匹配条目。</span>
        </div>`;
    }

    return `
      <div class="cf-entry-list">
        ${filtered.map((ent) => {
          const eid = String(ent.id || '');
          const isOpen = expandedEntryIds.has(eid);
          const isChar = ent.kind === 'character';
          const isConstant = ent.triggerMode === 'constant';
          const kindIcon = isChar ? 'user' : (isConstant ? 'circleDot' : 'hash');
          const kindIconCls = isChar ? '' : (isConstant ? 'is-accent' : 'is-ok');
          const displayTitle = isChar
            ? (ent.name || ent.title || '未命名角色')
            : (ent.title || '未命名词条');
          const summaryText = buildEntrySummary(ent);
          const badge = getInjectBadgeInfo(ent);
          const delConfirm = confirmDeleteEntryIds.has(eid);

          return `
            <article class="cf-entry ${ent.locked ? 'is-locked' : ''} ${ent.enabled === false ? 'is-disabled' : ''} ${isOpen ? 'is-open' : ''}" data-cf-wb-entry-id="${escapeHtml(eid)}">
              <div class="cf-entry-head">
                <input type="checkbox" data-cf-wb-entry-enable="${escapeHtml(eid)}" ${ent.enabled !== false ? 'checked' : ''} ${st.writerBusy ? 'disabled' : ''} aria-label="启用条目 ${escapeHtml(displayTitle)}" />
                <button type="button" class="cf-entry-toggle" data-cf-wb-entry-toggle="${escapeHtml(eid)}" aria-expanded="${isOpen}" aria-controls="cf-wb-body-${escapeHtml(eid)}">
                  <span class="cf-entry-icon ${kindIconCls}" aria-hidden="true">${svgIcon(kindIcon, { size: 13 })}</span>
                  <span class="cf-entry-title" data-cf-wb-entry-title>${escapeHtml(displayTitle)}</span>
                  <span class="cf-entry-sub" data-cf-wb-entry-sub>${escapeHtml(summaryText)}</span>
                </button>
                <div class="cf-entry-right">
                  <span class="cf-badge ${badge.cls}">${badge.text}</span>
                  ${isChar ? `
                    <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb-entry-act="refresh-char" data-eid="${escapeHtml(eid)}" title="${escapeHtml(ent.locked ? '已锁定角色不可刷新，请先解锁' : '从原卡与近期对话独立刷新此角色')}" aria-label="刷新角色 ${escapeHtml(displayTitle)}" ${(st.writerBusy || ent.locked) ? 'disabled' : ''}>
                      ${svgIcon('refresh', { size: 12 })}
                    </button>
                  ` : ''}
                  <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb-entry-act="toggle-lock" data-eid="${escapeHtml(eid)}" title="${ent.locked ? '已锁定（AI 写入不会覆盖）' : '点击锁定防覆盖'}" aria-label="${ent.locked ? '解锁' : '锁定'}条目 ${escapeHtml(displayTitle)}" aria-pressed="${Boolean(ent.locked)}" ${st.writerBusy ? 'disabled' : ''}>
                    ${svgIcon(ent.locked ? 'lock' : 'unlock', { size: 12 })}
                  </button>
                  <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb-entry-toggle="${escapeHtml(eid)}" aria-label="${isOpen ? '收起' : '展开'} ${escapeHtml(displayTitle)}" aria-expanded="${isOpen}">
                    <span class="cf-entry-chev" aria-hidden="true">${svgIcon('chevronDown', { size: 13 })}</span>
                  </button>
                </div>
              </div>

              ${isOpen ? `
                <div id="cf-wb-body-${escapeHtml(eid)}" class="cf-entry-body cf-stack--sm">
                  ${isChar
                    ? renderCharacterEntryBody(ent, eid, delConfirm, st.writerBusy)
                    : renderLoreEntryBody(ent, eid, delConfirm, st.writerBusy)}
                </div>
              ` : ''}
            </article>`;
        }).join('')}
      </div>`;
  }

  /* ==========================================================================
   * 渲染：主面板（面板 1 书架 / 面板 2 AI 书写与条目流 / 面板 3 折叠高级设定）
   * ======================================================================== */

  function renderInlineSubzone({ curBook, cardSlug, cardName, cardWbEntries }) {
    if (!wbInlineMode) return '';

    if (wbInlineMode === 'new-book') {
      return `
        <div class="cf-subzone cf-subzone--accent cf-stack--sm">
          <span class="cf-label">新建绘图世界书</span>
          <div class="cf-inline">
            <label class="cf-sr-only" for="cf-wb-new-name">新世界书名称</label>
            <input id="cf-wb-new-name" class="cf-input cf-grow" type="text" data-cf-wb-input="new-name" value="${escapeHtml(wbNewBookName)}" placeholder="输入名称，如：${escapeHtml(cardName)} · 绘幕世界书" />
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="confirm-new">创建</button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-act="cancel-inline">取消</button>
          </div>
          ${wbNewBookDup ? `
            <div class="cf-banner is-warn" role="status">
              <span class="cf-inline">${svgIcon('alert', { size: 13 })}<span>已存在同名世界书「${escapeHtml(wbNewBookDup.name)}」，请改名或直接切换过去</span></span>
              <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="switch-dup-book" data-book-id="${escapeHtml(wbNewBookDup.id)}">切换到该书</button>
            </div>
          ` : ''}
          ${cardSlug ? `
            <label class="cf-check">
              <input type="checkbox" data-cf-wb-check="new-bind" ${wbNewBookBind ? 'checked' : ''} />
              <span>创建后立即绑定当前卡「${escapeHtml(cardName)}」</span>
            </label>
          ` : ''}
        </div>`;
    }

    if (wbInlineMode === 'rename-book' && curBook) {
      return `
        <div class="cf-subzone cf-subzone--accent cf-stack--sm">
          <span class="cf-label">重命名当前世界书</span>
          <div class="cf-inline">
            <label class="cf-sr-only" for="cf-wb-rename-name">世界书新名称</label>
            <input id="cf-wb-rename-name" class="cf-input cf-grow" type="text" data-cf-wb-input="rename-name" value="${escapeHtml(wbRenameBookName)}" placeholder="输入新名称" />
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="confirm-rename">确认重命名</button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-act="cancel-inline">取消</button>
          </div>
        </div>`;
    }

    if (wbInlineMode === 'confirm-del-book' && curBook) {
      return renderConfirmBar({
        message: `确定永久删除世界书「${curBook.name || '未命名'}」？删除后不可恢复。`,
        confirmAttr: 'data-cf-wb-act="confirm-del-book"',
        cancelAttr: 'data-cf-wb-act="cancel-inline"',
        confirmLabel: '确认删除',
        cancelLabel: '取消',
      });
    }

    if (wbInlineMode === 'import') {
      return `
        <div class="cf-subzone cf-stack--sm">
          <div class="cf-cluster cf-cluster--between">
            <div class="cf-seg" role="group" aria-label="选择导入来源">
              <button type="button" class="cf-seg-btn" data-cf-wb-imp-mode="json" aria-pressed="${wbImportMode === 'json'}">JSON 文件 / 文本</button>
              <button type="button" class="cf-seg-btn" data-cf-wb-imp-mode="card-wb" aria-pressed="${wbImportMode === 'card-wb'}">
                ${svgIcon('folderInput', { size: 12 })}<span>从当前卡提取 <span class="cf-num">(${cardWbEntries.length})</span></span>
              </button>
            </div>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-act="cancel-inline">收起</button>
          </div>

          ${wbImportMode === 'json' ? `
            <div class="cf-cluster cf-cluster--between">
              <span class="cf-hint">兼容 .cinebook.json、酒馆原生世界书与旧版角色档案 JSON</span>
              <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-act="pick-import-file">
                ${svgIcon('upload', { size: 12 })}<span>选择 .json 文件</span>
              </button>
              <input type="file" accept=".json,application/json" data-cf-wb-import-file hidden />
            </div>
            <label class="cf-sr-only" for="cf-wb-import-json">粘贴 JSON 内容</label>
            <textarea id="cf-wb-import-json" class="cf-textarea cf-textarea--md cf-mono" data-cf-wb-input="import-json" placeholder="粘贴世界书 JSON 内容，或点击右上角选择 .json 文件..." autocorrect="off" autocapitalize="none" spellcheck="false">${escapeHtml(wbImportJsonText)}</textarea>
            <fieldset class="cf-fieldset">
              <legend class="cf-label">导入合并方式</legend>
              <div class="cf-cluster">
                <label class="cf-check" for="cf-wb-imp-merge-create">
                  <input id="cf-wb-imp-merge-create" type="radio" name="cf-wb-merge" value="create" data-cf-wb-imp-merge="create" ${wbImportMergeMode === 'create' || !curBook ? 'checked' : ''} />
                  <span>新建独立世界书</span>
                </label>
                <label class="cf-check" for="cf-wb-imp-merge-overwrite">
                  <input id="cf-wb-imp-merge-overwrite" type="radio" name="cf-wb-merge" value="overwrite" data-cf-wb-imp-merge="overwrite" ${wbImportMergeMode === 'overwrite' && curBook ? 'checked' : ''} ${!curBook ? 'disabled' : ''} />
                  <span>覆盖替换当前书${curBook ? `「${escapeHtml(curBook.name)}」` : '（需先选书）'}</span>
                </label>
                <label class="cf-check" for="cf-wb-imp-merge-append">
                  <input id="cf-wb-imp-merge-append" type="radio" name="cf-wb-merge" value="append" data-cf-wb-imp-merge="append" ${wbImportMergeMode === 'append' && curBook ? 'checked' : ''} ${!curBook ? 'disabled' : ''} />
                  <span>追加合并词条至当前书${curBook ? `「${escapeHtml(curBook.name)}」` : '（需先选书）'}</span>
                </label>
              </div>
            </fieldset>
            ${(wbImportMergeMode === 'create' || !curBook) && cardSlug ? `
              <label class="cf-check" for="cf-wb-imp-bind-current">
                <input id="cf-wb-imp-bind-current" type="checkbox" data-cf-wb-check="import-bind" ${wbImportBindCurrent ? 'checked' : ''} />
                <span>导入后绑定当前角色卡</span>
              </label>
            ` : ''}
            <div class="cf-cluster">
              <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="confirm-import-json">
                ${svgIcon('folderInput', { size: 12 })}<span>解析并导入</span>
              </button>
            </div>
          ` : `
            ${cardWbEntries.length === 0 ? `
              <div class="cf-empty">
                ${svgIcon('bookOpen', { size: 16 })}
                <span>当前角色卡未附带酒馆原生世界书条目。</span>
              </div>
            ` : `
              <div class="cf-cluster cf-cluster--between">
                <span class="cf-hint" data-cf-wb-extract-count>已选 <span class="cf-num">${wbCardExtractSelected.size} / ${cardWbEntries.length}</span> 条</span>
                <div class="cf-cluster">
                  <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-act="extract-all">全选</button>
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-act="extract-none">清空</button>
                </div>
              </div>
              <div class="cf-checklist">
                ${cardWbEntries.map((ce, cIdx) => {
                  const cTitle = ce.name || (Array.isArray(ce.keys) && ce.keys.length ? ce.keys.join(', ') : `条目 #${cIdx + 1}`);
                  const preview = String(ce.content || '').replace(/\s+/g, ' ').slice(0, 72);
                  return `
                    <label class="cf-check-item">
                      <input type="checkbox" data-cf-wb-extract-idx="${cIdx}" ${wbCardExtractSelected.has(cIdx) ? 'checked' : ''} />
                      <div class="cf-grow cf-stack--xs">
                        <div class="cf-cluster">
                          <span class="cf-label">${escapeHtml(cTitle)}</span>
                          <span class="cf-badge">
                            <span class="cf-dot ${ce.constant ? 'is-accent' : 'is-ok'}" aria-hidden="true"></span>
                            <span>${ce.constant ? '常驻' : '关键词'}</span>
                          </span>
                        </div>
                        <span class="cf-hint">${escapeHtml(preview)}</span>
                      </div>
                    </label>`;
                }).join('')}
              </div>
              <fieldset class="cf-fieldset">
                <legend class="cf-label">导入合并方式</legend>
                <div class="cf-cluster">
                  <label class="cf-check" for="cf-wb-ext-merge-create">
                    <input id="cf-wb-ext-merge-create" type="radio" name="cf-wb-ext-merge" value="create" data-cf-wb-imp-merge="create" ${wbImportMergeMode === 'create' || !curBook ? 'checked' : ''} />
                    <span>新建独立世界书</span>
                  </label>
                  <label class="cf-check" for="cf-wb-ext-merge-overwrite">
                    <input id="cf-wb-ext-merge-overwrite" type="radio" name="cf-wb-ext-merge" value="overwrite" data-cf-wb-imp-merge="overwrite" ${wbImportMergeMode === 'overwrite' && curBook ? 'checked' : ''} ${!curBook ? 'disabled' : ''} />
                    <span>覆盖替换当前书</span>
                  </label>
                  <label class="cf-check" for="cf-wb-ext-merge-append">
                    <input id="cf-wb-ext-merge-append" type="radio" name="cf-wb-ext-merge" value="append" data-cf-wb-imp-merge="append" ${wbImportMergeMode === 'append' && curBook ? 'checked' : ''} ${!curBook ? 'disabled' : ''} />
                    <span>追加合并词条至当前书</span>
                  </label>
                </div>
              </fieldset>
              <div class="cf-cluster">
                <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="confirm-extract-card">
                  ${svgIcon('folderInput', { size: 12 })}<span>提取选中条目</span>
                </button>
              </div>
            `}
          `}
        </div>`;
    }

    return '';
  }

  function formatWriterPresetLabel(wp) {
    const raw = String(wp?.name || '未命名预设').trim();
    const cleaned = raw
      .replace(/(?:\s*[（(\[]\s*(?:默认|内置|自定义)\s*[）)\]])+\s*$/g, '')
      .trim() || raw;
    return `${cleaned} · ${wp?.builtin ? '内置' : '自定义'}`;
  }

  function getKnowledgeBookState() {
    const st = getState();
    const srv = getServerConfig();
    const modulesMeta = Array.isArray(st.writerKnowledgeModules) ? st.writerKnowledgeModules : [];
    const rawKb = srv.writerKnowledge && typeof srv.writerKnowledge === 'object' ? srv.writerKnowledge : {};
    const rawMods = rawKb.modules && typeof rawKb.modules === 'object' ? rawKb.modules : {};
    const modules = {};
    for (const m of modulesMeta) {
      modules[m.id] = rawMods[m.id] !== undefined ? Boolean(rawMods[m.id]) : (m.defaultEnabled !== false);
    }
    const enabled = rawKb.enabled !== undefined ? Boolean(rawKb.enabled) : true;
    const customNotes = kbDraftCustomNotes !== null
      ? kbDraftCustomNotes
      : String(rawKb.customNotes || '');
    const totalCount = modulesMeta.length;
    const enabledCount = modulesMeta.filter((m) => modules[m.id] === true).length;
    return {
      modulesMeta,
      enabled,
      modules,
      customNotes,
      enabledCount,
      totalCount,
    };
  }

  function buildKnowledgeSavePayload(overrides = {}) {
    const kb = getKnowledgeBookState();
    return {
      enabled: overrides.enabled !== undefined ? Boolean(overrides.enabled) : kb.enabled,
      modules: { ...kb.modules, ...(overrides.modules || {}) },
      customNotes: overrides.customNotes !== undefined ? String(overrides.customNotes) : kb.customNotes,
    };
  }

  async function persistKnowledgeConfig(nextKb, toastMsg = '') {
    const srv = getServerConfig();
    const prevSnapshot = JSON.parse(JSON.stringify(srv.writerKnowledge || {}));
    srv.writerKnowledge = nextKb;
    const res = await saveServerConfig({ writerKnowledge: nextKb });
    if (res?.ok === false) {
      srv.writerKnowledge = prevSnapshot;
      requestRender();
      return false;
    }
    kbDraftCustomNotes = String(res?.config?.writerKnowledge?.customNotes ?? nextKb.customNotes ?? '');
    kbDirty = false;
    if (toastMsg) showToast?.(toastMsg, 'ok');
    return true;
  }

  function renderKnowledgeDrawerHtml(writerBusy) {
    if (!wbKnowledgeOpen) return '';
    const kb = getKnowledgeBookState();
    const disAttr = writerBusy ? 'disabled' : '';

    return `
      <div id="cf-wb-knowledge-drawer" class="cf-subzone cf-subzone--accent cf-kb-drawer cf-stack--sm" role="region" aria-label="AI 写书视觉转译知识书">
        <div class="cf-cluster cf-cluster--between">
          <label class="cf-switch" for="cf-wb-kb-enabled">
            <input id="cf-wb-kb-enabled" type="checkbox" data-cf-wb-kb-master ${kb.enabled ? 'checked' : ''} ${disAttr} />
            <span>启用写书视觉转译知识书</span>
          </label>
          <div class="cf-cluster">
            <span class="cf-badge cf-badge--warn" data-cf-wb-kb-dirty-badge ${kbDirty ? '' : 'hidden'}>
              <span class="cf-dot is-warn" aria-hidden="true"></span><span>未保存</span>
            </span>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-act="kb-reset" ${disAttr}>
              ${svgIcon('rotateCcw', { size: 12 })}<span>恢复默认</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="kb-save" ${disAttr}>
              ${svgIcon('save', { size: 12 })}<span>保存知识书设置</span>
            </button>
          </div>
        </div>

        <p class="cf-hint">勾选的分册会在「一键写世界书 / 精修补完 / 补新角色 / 单角色刷新」时自动附入写书系统提示词，精确锚定脸型五官、罩杯权重梯度、全身比例与衣料受力张力。</p>

        ${kb.modulesMeta.length === 0 ? `
          <div class="cf-empty">
            ${svgIcon('book', { size: 16 })}
            <span>尚未获取到内置知识分册清单，请确认服务端插件版本已同步。</span>
          </div>
        ` : `
          <div class="cf-kb-list">
            ${kb.modulesMeta.map((mod, idx) => {
              const checked = kb.modules[mod.id] === true;
              const isPreview = kbPreviewIds.has(mod.id);
              const offCls = (!kb.enabled || !checked) ? 'is-off' : '';
              return `
                <div class="cf-kb-item ${offCls}">
                  <div class="cf-kb-item-head">
                    <label class="cf-check cf-kb-item-check" for="cf-wb-kb-mod-${escapeHtml(mod.id)}">
                      <input id="cf-wb-kb-mod-${escapeHtml(mod.id)}" type="checkbox" data-cf-wb-kb-mod="${escapeHtml(mod.id)}" ${checked ? 'checked' : ''} ${(!kb.enabled || writerBusy) ? 'disabled' : ''} />
                      <span class="cf-kb-item-title">${idx + 1}. ${escapeHtml(mod.title || mod.id)}</span>
                    </label>
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb-kb-preview="${escapeHtml(mod.id)}" aria-expanded="${isPreview}" aria-controls="cf-wb-kb-pre-${escapeHtml(mod.id)}">
                      ${svgIcon(isPreview ? 'chevronDown' : 'chevronRight', { size: 12 })}<span>${isPreview ? '收起词典' : '预览词典'}</span>
                    </button>
                  </div>
                  ${mod.summary ? `<p class="cf-hint cf-kb-item-summary">${escapeHtml(mod.summary)}</p>` : ''}
                  ${isPreview ? `<pre id="cf-wb-kb-pre-${escapeHtml(mod.id)}" class="cf-kb-pre">${escapeHtml(mod.content || '')}</pre>` : ''}
                </div>`;
            }).join('')}
          </div>
        `}

        <div class="cf-field">
          <label class="cf-label" for="cf-wb-kb-notes">个人补充知识页（Custom Notes）</label>
          <textarea id="cf-wb-kb-notes" class="cf-textarea cf-textarea--sm" data-cf-wb-kb-notes placeholder="填写个人偏好的写书补充词条、身材习惯或特定画风模型的提示词约定（启用知识书时自动随分册一并注入写书 AI）..." ${(!kb.enabled || writerBusy) ? 'disabled' : ''}>${escapeHtml(kb.customNotes)}</textarea>
        </div>
      </div>`;
  }

  function renderWriterFeedbackBar(curBookId, writerBusy) {
    if (!wbWriterLastReport) return '';
    if (wbWriterLastReport.bookId && wbWriterLastReport.bookId !== curBookId) return '';
    const {
      round = 1,
      addedCount = 0,
      updatedCount = 0,
      roundSummary = '',
      nextRoundFocus = '',
    } = wbWriterLastReport;
    if (!roundSummary && !nextRoundFocus) return '';
    const isComplete = nextRoundFocus.includes('已全面完备');

    return `
      <div class="cf-subzone ${isComplete ? '' : 'cf-subzone--accent'} cf-stack--xs" role="status" aria-live="polite" data-cf-wb-writer-feedback>
        <div class="cf-cluster cf-cluster--between">
          <div class="cf-cluster">
            ${isComplete ? `
              <span class="cf-badge cf-badge--ok">
                <span class="cf-dot is-ok" aria-hidden="true"></span>
                <span>已全面完备</span>
              </span>
            ` : `
              <span class="cf-badge cf-badge--accent">
                <span class="cf-dot is-accent" aria-hidden="true"></span>
                <span>第 <span class="cf-num">${round}</span> 轮成果</span>
              </span>
            `}
            <span class="cf-meta">本轮新增 <span class="cf-num">${addedCount}</span> 条 · 精修升级 <span class="cf-num">${updatedCount}</span> 条</span>
          </div>
          <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb-act="dismiss-writer-report" aria-label="关闭本轮反馈" title="关闭本轮反馈">
            ${svgIcon('close', { size: 12 })}
          </button>
        </div>
        ${roundSummary ? `
          <p class="cf-hint">${escapeHtml(roundSummary)}</p>
        ` : ''}
        ${nextRoundFocus ? `
          <hr class="cf-divider" />
          <div class="cf-toolbar">
            <div class="cf-toolbar-grow cf-stack--xs">
              <span class="cf-label">${isComplete ? '完备度评估' : '下一轮可补充建议'}</span>
              <p class="cf-hint">${escapeHtml(nextRoundFocus)}</p>
            </div>
            ${!isComplete ? `
              <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="writer-adopt-next" ${writerBusy ? 'disabled' : ''}>
                ${svgIcon('wand', { size: 12 })}<span>采纳建议并继续下一轮</span>
              </button>
            ` : ''}
          </div>
        ` : ''}
      </div>`;
  }

  function renderWriterErrorBar(curBookId, writerBusy) {
    if (writerBusy || !wbWriterLastError) return '';
    if (wbWriterLastError.bookId && wbWriterLastError.bookId !== curBookId) return '';
    const msg = String(wbWriterLastError.message || '').trim();
    if (!msg) return '';
    return `
      <div class="cf-banner is-err" role="alert" data-cf-wb-writer-error>
        <span class="cf-inline cf-grow">
          ${svgIcon('xCircle', { size: 14 })}
          <span>上次书写未落盘：${escapeHtml(msg)}</span>
        </span>
        <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb-act="dismiss-writer-error" aria-label="关闭失败提示" title="关闭失败提示">
          ${svgIcon('close', { size: 12 })}
        </button>
      </div>`;
  }

  function render() {
    const st = getState();
    const srv = getServerConfig();
    const bundle = st.currentCardBundle;
    const cardSlug = bundle?.cardSlug || '';
    const cardName = bundle?.cardName || '未打开角色卡';
    const worldbooks = Array.isArray(st.worldbooks) ? st.worldbooks : [];
    const cardWorldbookMap = st.cardWorldbookMap || srv.cardWorldbookMap || {};
    const rawBoundId = cardSlug ? resolveCardBoundBookRawId(cardWorldbookMap, cardSlug, bundle?.cardName || '') : '';
    const boundBookId = rawBoundId && rawBoundId !== '__none__' ? rawBoundId : '';
    const primaryBook = st.activeWorldbook;
    const matchReason = st.activeWorldbookMatchReason || 'none';
    const globalCount = worldbooks.filter((b) => b.isGlobal).length
      || (Array.isArray(st.globalWorldbooks) ? st.globalWorldbooks.length : 0);

    const curBook = st.editingWorldbook ? ensureWorldbookObjectFields(st.editingWorldbook) : null;
    const curBookId = curBook?.id || '__none__';
    if (lastRenderedBookId !== '__init__' && lastRenderedBookId !== curBookId) {
      setWbDirty(false);
      wbInlineMode = null;
      wbCategoryFilter = 'all';
      confirmDeleteEntryIds.clear();
      if (wbWriterLastReport && wbWriterLastReport.bookId && wbWriterLastReport.bookId !== curBookId) {
        wbWriterLastReport = null;
      }
      if (wbWriterLastError && wbWriterLastError.bookId && wbWriterLastError.bookId !== curBookId) {
        wbWriterLastError = null;
      }
      wbWriterFocusHint = '';
    }
    lastRenderedBookId = curBookId;
    const isViewingBoundToCurrent = isWorldbookBoundToCard(curBook, cardSlug, bundle?.cardName || '', boundBookId, rawBoundId);

    let bindStatusBadge = '';
    if (boundBookId || EXPLICIT_MATCH_REASONS.has(matchReason)) {
      bindStatusBadge = `<span class="cf-badge cf-badge--accent">${svgIcon('pin', { size: 11 })}<span>已绑当前卡</span></span>`;
    } else if (primaryBook && primaryBook.id) {
      bindStatusBadge = `<span class="cf-badge cf-badge--accent">${svgIcon('link', { size: 11 })}<span>别名匹配</span></span>`;
    } else {
      bindStatusBadge = `<span class="cf-badge"><span class="cf-dot is-muted" aria-hidden="true"></span><span>未挂书 · 原卡直出</span></span>`;
    }

    const writerPresets = getWriterPresetsAll?.() || [];
    const activeWriterPreset = getActiveWriterPreset?.() || writerPresets[0] || null;

    const entries = Array.isArray(curBook?.entries) ? curBook.entries : [];
    const countAll = entries.length;
    const countChar = entries.filter((e) => e?.kind === 'character').length;
    const countConst = entries.filter((e) => e?.triggerMode === 'constant').length;
    const countKw = entries.filter((e) => e?.kind === 'lore' && e?.triggerMode === 'keyword').length;
    const prefs = getPrefs?.() || {};
    const curScope = normalizeCharacterScope(prefs.characterScope, 'all');
    const isWbScopeOn = isWbCharacterScope(curScope);
    const scopeStats = computeScopeCharacterStats(curBook, st);
    const dirtyNow = isWbDirty();
    const scopeHintText = buildScopeHintText(curScope, scopeStats, dirtyNow);
    const renderWbScopeBarHtml = () => `
      <div class="cf-wb-scope-bar ${isWbScopeOn ? 'is-active' : ''}" role="region" aria-label="已勾选角色出图联动控制">
        <div class="cf-wb-scope-ctrl">
          <label class="cf-switch" for="cf-wb-scope-switch">
            <input id="cf-wb-scope-switch" type="checkbox" role="switch" aria-checked="${isWbScopeOn}" data-cf-wb-scope-toggle ${isWbScopeOn ? 'checked' : ''} />
            <span>仅绘制已勾选角色</span>
          </label>
          ${isWbScopeOn ? `
            <div class="cf-seg" role="group" aria-label="已勾选角色同框模式">
              <button type="button" class="cf-seg-btn" data-cf-wb-scope-mode="wb_enabled_solo" aria-pressed="${curScope === 'wb_enabled_solo'}">纯净立绘</button>
              <button type="button" class="cf-seg-btn" data-cf-wb-scope-mode="wb_enabled_focus" aria-pressed="${curScope === 'wb_enabled_focus'}">允许同框</button>
            </div>
          ` : ''}
        </div>
        <span class="cf-wb-scope-hint" data-cf-wb-scope-hint>${escapeHtml(scopeHintText)}</span>
      </div>
    `;
    const loreInTriggerScope = entries.filter((e) => {
      if (!e || e.kind !== 'lore') return false;
      if (wbFilterMode === 'constant') return e.triggerMode === 'constant';
      if (wbFilterMode === 'keyword') return e.triggerMode === 'keyword';
      return true;
    });
    const loreCatCounts = {};
    for (const e of loreInTriggerScope) {
      const cat = e.category || 'world';
      loreCatCounts[cat] = (loreCatCounts[cat] || 0) + 1;
    }
    const hasEntries = Boolean(curBook && countAll > 0);
    const writerMainLabel = hasEntries ? '继续精修补完' : '一键写世界书';
    const writerMainTitle = hasEntries
      ? '基于现有世界书非破坏性查漏补缺，自动补全未建档角色与多场合服装；已锁定条目绝不改动'
      : '按原卡自动对齐角色外貌、世界背景与多套服装（保留锁定与手写条目）';

    const cardWbEntries = Array.isArray(bundle?.worldbookEntries) ? bundle.worldbookEntries : [];
    const chains = getAllChains?.() || [];
    const playerEntry = curBook?.playerEntry || {
      enabled: true,
      name: bundle?.userName || '玩家',
      gender: '',
      framePreference: 'auto',
      appearanceCn: '',
      dnaTags: '',
    };
    const normPlayerPref = normalizePlayerFramePref(playerEntry.framePreference);
    const playerActive = playerEntry.enabled !== false && normPlayerPref !== 'hidden';
    const writerBusy = Boolean(st.writerBusy);
    const busyDisAttr = (writerBusy || wbSaving) ? 'disabled' : '';
    const kbState = getKnowledgeBookState();
    const kbBadgeText = !kbState.enabled
      ? '已关'
      : (kbState.totalCount > 0 ? `${kbState.enabledCount}/${kbState.totalCount}` : '已启');
    const kbBadgeCls = !kbState.enabled
      ? ''
      : (kbState.enabledCount > 0 ? 'cf-badge--accent' : '');
    const writerProviderId = srv.llm?.slots?.writer || srv.llm?.slots?.step1 || 'tavern_host';
    const writerIsTavernHost = writerProviderId === 'tavern_host';
    const writerEffort = normalizeReasoningEffort(
      srv.llm?.slotReasoningEffort?.writer ?? srv.llm?.slotReasoningEffort?.step1,
      { allowInherit: true, fallback: 'inherit' },
    );

    return `
      <div class="cf-stack">
        <!-- 面板 1：书架切换与绑卡状态栏 -->
        <section class="cf-panel" aria-label="世界书书架与绑卡管理">
          <div class="cf-panel-head">
            <div class="cf-cluster">
              <h2 class="cf-panel-title">${svgIcon('bookOpen', { size: 14 })}<span>${escapeHtml(cardName)}</span></h2>
              ${bindStatusBadge}
              ${globalCount > 0 ? `<span class="cf-badge cf-badge--ok">${svgIcon('globe', { size: 11 })}<span>全局附加 <span class="cf-num">${globalCount}</span></span></span>` : ''}
            </div>
            <div class="cf-panel-actions">
              ${curBook ? `
                <span class="cf-badge cf-badge--warn" data-cf-wb-dirty-badge ${dirtyNow ? '' : 'hidden'}>
                  <span class="cf-dot is-warn" aria-hidden="true"></span><span>未保存</span>
                </span>
              ` : ''}
            </div>
          </div>

          <div class="cf-panel-body cf-stack--sm">
            <div class="cf-toolbar">
              <div class="cf-toolbar-grow">
                <label class="cf-sr-only" for="cf-wb-shelf-select">绘图世界书书架</label>
                <select id="cf-wb-shelf-select" class="cf-select" data-cf-wb-select ${busyDisAttr}>
                  <option value="__none__" ${curBookId === '__none__' ? 'selected' : ''}>不使用世界书（原卡直出）</option>
                  ${worldbooks.map((b) => {
                    const isB = isWorldbookBoundToCard(b, cardSlug, bundle?.cardName || '', boundBookId, rawBoundId);
                    const tags = `${isB ? ' · 当前卡' : ''}${b.isGlobal ? ' · 全局' : ''} (${b.entryCount ?? 0}条)`;
                    return `<option value="${escapeHtml(b.id)}" ${curBookId === b.id ? 'selected' : ''}>${escapeHtml(`${b.name || '未命名'}${tags}`)}</option>`;
                  }).join('')}
                </select>
              </div>

              <div class="cf-cluster">
                ${curBook ? `
                  <button type="button" class="cf-btn cf-btn--sm ${isViewingBoundToCurrent ? 'cf-btn--soft' : ''}" data-cf-wb-act="toggle-bind" ${(!cardSlug || writerBusy) ? 'disabled' : ''} title="${isViewingBoundToCurrent ? '解除本书与当前角色卡的绑定' : '将本书绑定到当前角色卡'}">
                    ${svgIcon(isViewingBoundToCurrent ? 'unlink' : 'pin', { size: 12 })}<span>${isViewingBoundToCurrent ? '解绑' : '绑定当前卡'}</span>
                  </button>
                  <button type="button" class="cf-btn cf-btn--sm ${curBook.isGlobal ? 'cf-btn--soft' : ''}" data-cf-wb-act="toggle-global" aria-pressed="${Boolean(curBook.isGlobal)}" title="开启后本书词条将对所有角色卡生效" ${busyDisAttr}>
                    ${svgIcon('globe', { size: 12 })}<span>全局附加</span><span class="cf-dot ${curBook.isGlobal ? 'is-ok' : 'is-muted'}" aria-hidden="true"></span>
                  </button>
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-wb-act="save-book" ${busyDisAttr}>
                    ${svgIcon('save', { size: 12 })}<span>保存世界书</span><span class="cf-dot is-warn" data-cf-wb-save-dot ${dirtyNow ? '' : 'hidden'} aria-hidden="true"></span>
                  </button>
                ` : `
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="toggle-new" ${busyDisAttr}>
                    ${svgIcon('plus', { size: 12 })}<span>新建世界书</span>
                  </button>
                `}

                <details class="cf-menu">
                  <summary class="cf-icon-btn cf-icon-btn--sm" aria-label="更多世界书操作" title="更多操作">
                    ${svgIcon('more', { size: 14 })}
                  </summary>
                  <div class="cf-menu-pop" role="menu">
                    ${curBook ? `
                      <button type="button" class="cf-menu-item" role="menuitem" data-cf-wb-act="toggle-new" ${busyDisAttr}>
                        ${svgIcon('plus', { size: 13 })}<span>新建世界书</span>
                      </button>
                      <button type="button" class="cf-menu-item" role="menuitem" data-cf-wb-act="toggle-rename" ${busyDisAttr}>
                        ${svgIcon('edit', { size: 13 })}<span>重命名当前书</span>
                      </button>
                    ` : ''}
                    <button type="button" class="cf-menu-item" role="menuitem" data-cf-wb-act="toggle-import" ${busyDisAttr}>
                      ${svgIcon('folderInput', { size: 13 })}<span>导入 / 从卡提取</span>
                    </button>
                    ${curBook ? `
                      <button type="button" class="cf-menu-item" role="menuitem" data-cf-wb-act="export-book">
                        ${svgIcon('folderOutput', { size: 13 })}<span>导出 .cinebook.json</span>
                      </button>
                      <div class="cf-menu-sep" role="separator"></div>
                      <button type="button" class="cf-menu-item is-danger" role="menuitem" data-cf-wb-act="ask-del-book" ${busyDisAttr}>
                        ${svgIcon('trash', { size: 13 })}<span>删除当前世界书</span>
                      </button>
                    ` : ''}
                  </div>
                </details>
              </div>
            </div>

            ${renderInlineSubzone({ curBook, cardSlug, cardName, cardWbEntries })}
          </div>
        </section>

        <!-- 面板 2：AI 书写与条目检视流 -->
        <section class="cf-panel" aria-label="AI 书写与词条检视">
          <div class="cf-panel-body cf-stack--sm">
            <!-- 顶部 AI 书写紧凑条 -->
            <div class="cf-toolbar">
              <div class="cf-toolbar-grow">
                <label class="cf-sr-only" for="cf-wb-writer-preset">AI 书写预设</label>
                <select id="cf-wb-writer-preset" class="cf-select" data-cf-wb-writer-preset title="AI 写世界书系统提示词预设" ${busyDisAttr}>
                  ${writerPresets.map((wp) => `<option value="${escapeHtml(wp.id)}" ${activeWriterPreset?.id === wp.id ? 'selected' : ''}>${escapeHtml(formatWriterPresetLabel(wp))}</option>`).join('')}
                </select>
              </div>
              <div class="cf-wb-effort-wrap">
                <label class="cf-wb-effort-label" for="cf-wb-writer-effort">思考</label>
                <select
                  id="cf-wb-writer-effort"
                  class="cf-select cf-select--sm cf-wb-effort-select"
                  data-cf-wb-writer-effort
                  title="${writerIsTavernHost ? '当前写书槽位为「跟随酒馆主接口」，思考等级跟随酒馆主预设' : '快捷切换写世界书思考等级（同步保存至写书槽位）'}"
                  ${(writerBusy || writerIsTavernHost) ? 'disabled' : ''}
                >
                  ${writerIsTavernHost
                    ? '<option value="inherit" selected>跟随酒馆</option>'
                    : SLOT_REASONING_EFFORT_OPTIONS.map((opt) => `<option value="${escapeHtml(opt.value)}" ${writerEffort === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`).join('')}
                </select>
              </div>
              <div class="cf-cluster">
                <button type="button" class="cf-btn cf-btn--sm ${wbKnowledgeOpen ? 'cf-btn--soft' : ''}" data-cf-wb-act="toggle-knowledge" aria-expanded="${wbKnowledgeOpen}" aria-controls="cf-wb-knowledge-drawer" title="配置 AI 写世界书时注入的视觉转译知识书">
                  ${svgIcon('book', { size: 12 })}<span>知识书</span><span class="cf-badge cf-btn-badge ${kbBadgeCls}" data-cf-wb-kb-badge>${escapeHtml(kbBadgeText)}</span>
                </button>
                ${writerBusy ? `
                  <span class="cf-badge cf-badge--accent"><span class="cf-dot is-accent" aria-hidden="true"></span><span>AI 书写中</span></span>
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-wb-act="writer-abort">
                    ${svgIcon('stop', { size: 12 })}<span>中止生成</span>
                  </button>
                ` : `
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="writer-full" title="${escapeHtml(writerMainTitle)}">
                    ${svgIcon('sparkles', { size: 12 })}<span>${escapeHtml(writerMainLabel)}</span>
                  </button>
                  <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-act="writer-inc" title="结合近期对话补写新登场角色追加到当前书">
                    ${svgIcon('userPlus', { size: 12 })}<span>补新角色</span>
                  </button>
                `}
              </div>
            </div>

            ${renderKnowledgeDrawerHtml(writerBusy)}

            ${writerBusy ? `
              <div class="cf-banner is-warn" role="status" aria-live="polite" data-cf-wb-writer-lock-banner>
                <span class="cf-inline">
                  ${svgIcon('alert', { size: 14 })}
                  <span>AI 正在书写世界书，编辑已暂时锁定（可随时点击中止）</span>
                </span>
              </div>
            ` : ''}

            <!-- 本轮补充重点紧凑输入行 -->
            <div class="cf-inline">
              <label class="cf-sr-only" for="cf-wb-writer-focus">本轮补充重点</label>
              <input id="cf-wb-writer-focus" class="cf-input cf-input--sm cf-grow" type="text" data-cf-wb-input="writer-focus" value="${escapeHtml(wbWriterFocusHint)}" placeholder="本轮补充重点（选填，如：补充角色居家服与礼服、细化某角色外貌与穿搭...）" ${busyDisAttr} />
            </div>

            ${renderWriterFeedbackBar(curBookId, writerBusy)}
            ${renderWriterErrorBar(curBookId, writerBusy)}

            <hr class="cf-divider" />

            ${!curBook ? `
              ${scopeStats.globalTotal > 0 ? renderWbScopeBarHtml() : ''}
              <div class="cf-empty">
                ${svgIcon('bookOpen', { size: 20 })}
                <span>${scopeStats.globalTotal > 0
                  ? '当前未挂载主绘图世界书，但已开启全局附加世界书（出图将合并全局世界书与角色卡原文）。'
                  : '当前未挂载绘图世界书，出图时将直接参考角色卡原文。'}</span>
                <div class="cf-cluster">
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="toggle-new" ${busyDisAttr}>
                    ${svgIcon('plus', { size: 12 })}<span>新建空白书</span>
                  </button>
                  <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-act="toggle-import" ${busyDisAttr}>
                    ${svgIcon('folderInput', { size: 12 })}<span>导入 / 从卡提取</span>
                  </button>
                </div>
              </div>
            ` : `
              <!-- 筛选、搜索与新建条目工具条 -->
              <div class="cf-toolbar">
                <div class="cf-seg" role="group" aria-label="词条类型筛选">
                  <button type="button" class="cf-seg-btn" data-cf-wb-filter="all" aria-pressed="${wbFilterMode === 'all'}">
                    <span>全部</span><span class="cf-num">${countAll}</span>
                  </button>
                  <button type="button" class="cf-seg-btn" data-cf-wb-filter="character" aria-pressed="${wbFilterMode === 'character'}">
                    ${svgIcon('user', { size: 12 })}<span>角色</span><span class="cf-num">${countChar}</span>
                  </button>
                  <button type="button" class="cf-seg-btn" data-cf-wb-filter="constant" aria-pressed="${wbFilterMode === 'constant'}">
                    ${svgIcon('circleDot', { size: 12 })}<span>常驻</span><span class="cf-num">${countConst}</span>
                  </button>
                  <button type="button" class="cf-seg-btn" data-cf-wb-filter="keyword" aria-pressed="${wbFilterMode === 'keyword'}">
                    ${svgIcon('hash', { size: 12 })}<span>关键词</span><span class="cf-num">${countKw}</span>
                  </button>
                </div>

                <div class="cf-toolbar-grow">
                  <label class="cf-sr-only" for="cf-wb-search-inp">搜索条目</label>
                  <input id="cf-wb-search-inp" class="cf-input" type="search" data-cf-wb-search value="${escapeHtml(wbSearchQuery)}" placeholder="搜索标题、角色名或关键词..." />
                </div>

                <div class="cf-cluster">
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-wb-act="add-char-entry" ${busyDisAttr}>
                    ${svgIcon('plus', { size: 12 })}<span>角色</span>
                  </button>
                  <button type="button" class="cf-btn cf-btn--sm" data-cf-wb-act="add-lore-entry" ${busyDisAttr}>
                    ${svgIcon('plus', { size: 12 })}<span>词条</span>
                  </button>
                </div>
              </div>

              <!-- 普通词条 6 大分类二级筛选条（零 Emoji · 实时计数） -->
              <div class="cf-cluster cf-cluster--chips" role="group" aria-label="普通词条分类筛选">
                ${LORE_FILTER_CATEGORIES.map((cat) => {
                  const isActive = wbFilterMode !== 'character' && wbCategoryFilter === cat.value;
                  const cnt = cat.value === 'all' ? loreInTriggerScope.length : (loreCatCounts[cat.value] || 0);
                  return `
                    <button type="button" class="cf-chip" data-cf-wb-cat-filter="${escapeHtml(cat.value)}" aria-pressed="${isActive}">
                      <span>${escapeHtml(cat.label)}</span><span class="cf-num">${cnt}</span>
                    </button>`;
                }).join('')}
              </div>

              <!-- 角色出图范围快捷联动控制条（与总控页签实时双向同步） -->
              ${renderWbScopeBarHtml()}

              <!-- 浅层级条目列表 -->
              <div data-cf-wb-entries-wrap>
                ${renderEntriesListHtml(curBook)}
              </div>
            `}
          </div>
        </section>

        ${curBook ? `
          <!-- 面板 3：底部折叠高级设定（玩家入画 & 本书全局选项） -->
          <section class="cf-panel" aria-label="玩家入画设定与本书全局选项">
            <details class="cf-collapse" data-cf-det-id="wb-player-opts" ${openDetailsSet?.has('wb-player-opts') ? 'open' : ''}>
              <summary class="cf-collapse-sum">
                <span class="cf-panel-title">${svgIcon('user', { size: 14 })}<span>玩家入画设定与本书全局选项</span></span>
                <span class="cf-cluster">
                  <span class="cf-badge ${playerActive ? 'cf-badge--ok' : ''}" data-cf-wb-player-badge>${playerActive ? '入画启用' : '不入画'}</span>
                  <span class="cf-collapse-chev" aria-hidden="true">${svgIcon('chevronRight', { size: 13 })}</span>
                </span>
              </summary>

              <div class="cf-panel-body cf-stack--sm">
                <div class="cf-cluster cf-cluster--between">
                  <label class="cf-switch" for="cf-wb-pl-enabled">
                    <input id="cf-wb-pl-enabled" type="checkbox" data-cf-wb-pl-check="enabled" ${playerEntry.enabled !== false ? 'checked' : ''} ${busyDisAttr} />
                    <span>启用玩家 ({{user}}) 入画设定</span>
                  </label>
                  <label class="cf-check" for="cf-wb-pl-locked">
                    <input id="cf-wb-pl-locked" type="checkbox" data-cf-wb-pl-check="locked" ${playerEntry.locked ? 'checked' : ''} ${busyDisAttr} />
                    <span>锁定玩家设定防覆盖</span>
                  </label>
                </div>

                <div class="cf-grid-3">
                  <div class="cf-field">
                    <label class="cf-label" for="cf-wb-pl-name">玩家称呼</label>
                    <input id="cf-wb-pl-name" class="cf-input" type="text" data-cf-wb-pl="name" value="${escapeHtml(playerEntry.name || '')}" ${busyDisAttr} />
                  </div>
                  <div class="cf-field">
                    <label class="cf-label" for="cf-wb-pl-gender">性别</label>
                    <input id="cf-wb-pl-gender" class="cf-input" type="text" data-cf-wb-pl="gender" value="${escapeHtml(playerEntry.gender || '')}" placeholder="男 / 女 / 其他" ${busyDisAttr} />
                  </div>
                  <div class="cf-field">
                    <label class="cf-label" for="cf-wb-pl-pref">入画偏好</label>
                    <select id="cf-wb-pl-pref" class="cf-select" data-cf-wb-pl="framePreference" ${busyDisAttr}>
                      ${USER_APPEARANCE_PREFS.map((p) => `<option value="${escapeHtml(p.value)}" ${normPlayerPref === p.value ? 'selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}
                    </select>
                  </div>
                </div>

                <div class="cf-field">
                  <label class="cf-label" for="cf-wb-pl-cn">玩家中文外貌（→ ② 分镜参考）</label>
                  <input id="cf-wb-pl-cn" class="cf-input" type="text" data-cf-wb-pl="appearanceCn" value="${escapeHtml(playerEntry.appearanceCn || '')}" placeholder="如：黑短发青年，常穿深蓝风衣或浅色衬衫" ${busyDisAttr} />
                </div>

                <div class="cf-field">
                  <label class="cf-label" for="cf-wb-pl-dna">玩家英文 DNA（→ ③ 提示词硬锁）</label>
                  <input id="cf-wb-pl-dna" class="cf-input cf-mono" type="text" data-cf-wb-pl="dnaTags" value="${escapeHtml(playerEntry.dnaTags || '')}" placeholder="short black hair, dark coat..." autocorrect="off" autocapitalize="none" spellcheck="false" ${busyDisAttr} />
                </div>

                <hr class="cf-divider" />

                <div class="cf-grid-2">
                  <div class="cf-field">
                    <label class="cf-label" for="cf-wb-opt-chain">推荐画师串软绑定</label>
                    <select id="cf-wb-opt-chain" class="cf-select" data-cf-wb-opt="recommendedChainId" ${busyDisAttr}>
                      <option value="" ${!curBook.recommendedChainId ? 'selected' : ''}>跟随全局默认</option>
                      ${chains.filter((c) => c.id !== 'none').map((c) => `<option value="${escapeHtml(c.id)}" ${curBook.recommendedChainId === c.id ? 'selected' : ''}>${escapeHtml(c.name || c.id)}</option>`).join('')}
                    </select>
                  </div>
                  <div class="cf-field">
                    <label class="cf-label" for="cf-wb-opt-max">单次关键词最大激活条数</label>
                    <input id="cf-wb-opt-max" class="cf-input cf-num" type="text" inputmode="numeric" data-cf-wb-opt="maxTriggeredEntries" value="${escapeHtml(curBook.maxTriggeredEntries ?? 8)}" ${busyDisAttr} />
                  </div>
                </div>

                <div class="cf-field">
                  <label class="cf-label" for="cf-wb-opt-aliases">关联卡名别名（逗号分隔，用于自动匹配同名卡）</label>
                  <input id="cf-wb-opt-aliases" class="cf-input" type="text" data-cf-wb-opt="cardAliases" value="${escapeHtml(Array.isArray(curBook.cardAliases) ? curBook.cardAliases.join(', ') : '')}" placeholder="如：苏婉宁, 江南烟雨录" ${busyDisAttr} />
                </div>
              </div>
            </details>
          </section>
        ` : ''}
      </div>
    `;
  }

  /* ==========================================================================
   * 事件绑定（独立局部刷新 + IME 保护 + 无损状态回写）
   * ======================================================================== */

  function wireLocalDetailsMemory(container, listenerOpts) {
    if (!container || !openDetailsSet) return;
    container.querySelectorAll('details[data-cf-det-id]').forEach((det) => {
      if (det.dataset.cfDetWired === '1') return;
      det.dataset.cfDetWired = '1';
      det.addEventListener('toggle', () => {
        const id = det.dataset.cfDetId;
        if (!id) return;
        if (det.open) openDetailsSet.add(id);
        else openDetailsSet.delete(id);
      }, listenerOpts);
    });
  }

  function wireEntriesContainer(wrapEl, rootEl, listenerOpts) {
    if (!wrapEl) return;
    const srv = getServerConfig();
    const findLiveBookAndEntry = (eid) => {
      const bookNow = getState().editingWorldbook;
      if (!bookNow) return { book: null, ent: null };
      ensureWorldbookObjectFields(bookNow);
      const ent = bookNow.entries.find((e) => String(e.id) === String(eid)) || null;
      return { book: bookNow, ent };
    };
    if (!getState().editingWorldbook) return;

    // 启用/禁用条目勾选
    wrapEl.querySelectorAll('[data-cf-wb-entry-enable]').forEach((chk) => {
      chk.addEventListener('change', () => {
        if (getState().writerBusy || wbSaving) {
          chk.checked = !chk.checked;
          return;
        }
        const eid = chk.dataset.cfWbEntryEnable;
        const { book: curBookNow, ent } = findLiveBookAndEntry(eid);
        if (!ent || !curBookNow) return;
        ent.enabled = Boolean(chk.checked);
        markDirty(rootEl);
        const cardEl = chk.closest('[data-cf-wb-entry-id]');
        cardEl?.classList.toggle('is-disabled', !ent.enabled);
        const hintEl = rootEl.querySelector('[data-cf-wb-scope-hint]');
        if (hintEl && ent.kind === 'character') {
          const prefsNow = getPrefs?.() || {};
          const scopeNow = normalizeCharacterScope(prefsNow.characterScope, 'all');
          const stats = computeScopeCharacterStats(curBookNow, getState());
          hintEl.textContent = buildScopeHintText(scopeNow, stats, isWbDirty());
        }
      }, listenerOpts);
    });

    // 折叠/展开条目
    wrapEl.querySelectorAll('[data-cf-wb-entry-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        readWorldbookEditsFromDom(rootEl);
        const eid = btn.dataset.cfWbEntryToggle;
        if (expandedEntryIds.has(eid)) expandedEntryIds.delete(eid);
        else expandedEntryIds.add(eid);
        confirmDeleteEntryIds.delete(eid);
        requestRender();
      }, listenerOpts);
    });

    // 分段按钮字段（gender / triggerMode / ratingGate）
    wrapEl.querySelectorAll('[data-cf-wb-ef-seg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (getState().writerBusy || wbSaving) return;
        const cardEl = btn.closest('[data-cf-wb-entry-id]');
        const eid = cardEl?.dataset.cfWbEntryId;
        const { ent } = findLiveBookAndEntry(eid);
        if (!ent) return;
        const field = btn.dataset.cfWbEfSeg;
        const val = btn.dataset.val;
        if (ent[field] === val) return;
        readWorldbookEditsFromDom(rootEl);
        ent[field] = val;
        wbDraftVersion += 1;
        setWbDirty(true);
        requestRender();
      }, listenerOpts);
    });

    // 常规输入 / 下拉字段
    wrapEl.querySelectorAll('[data-cf-wb-ef]').forEach((el) => {
      const cardEl = el.closest('[data-cf-wb-entry-id]');
      const eid = cardEl?.dataset.cfWbEntryId;

      const syncField = () => {
        if (getState().writerBusy || wbSaving) return;
        const { ent } = findLiveBookAndEntry(eid);
        if (!ent) return;
        markDirty(rootEl);
        const k = el.dataset.cfWbEf;
        if (k === 'aliases' || k === 'keys' || k === 'secondaryKeys' || k === 'excludeKeys' || k === 'targetCharacters') {
          ent[k] = splitUniqueCommaList(el.value);
          if (k === 'keys') {
            const subEl = cardEl?.querySelector('[data-cf-wb-entry-sub]');
            if (subEl) subEl.textContent = buildEntrySummary(ent);
          }
        } else if (k === 'order') {
          const rawOrder = String(el.value ?? '').trim();
          const n = rawOrder === '' ? NaN : Number(rawOrder);
          ent.order = Number.isFinite(n) ? Math.round(n) : 100;
        } else if (k === 'name') {
          ent.name = el.value.trim();
          if (ent.name) {
            ent.title = ent.name;
            delete ent._pendingEmptyName;
          } else {
            ent._pendingEmptyName = true;
          }
          const titleSpan = cardEl?.querySelector('[data-cf-wb-entry-title]');
          if (titleSpan) titleSpan.textContent = ent.name || '未命名角色';
        } else if (k === 'title') {
          ent.title = el.value.trim();
          const titleSpan = cardEl?.querySelector('[data-cf-wb-entry-title]');
          if (titleSpan) titleSpan.textContent = ent.title || '未命名词条';
        } else {
          ent[k] = el.value;
        }

        if (k === 'triggerMode' || k === 'gender' || k === 'category') {
          requestRender();
        }
      };

      if (el.tagName !== 'SELECT') {
        el.addEventListener('input', syncField, listenerOpts);
      }
      el.addEventListener('change', syncField, listenerOpts);
    });

    // 词条注入目标复选框
    wrapEl.querySelectorAll('[data-cf-wb-ef-check]').forEach((chk) => {
      chk.addEventListener('change', () => {
        if (getState().writerBusy || wbSaving) {
          chk.checked = !chk.checked;
          return;
        }
        readWorldbookEditsFromDom(rootEl);
        const eid = chk.closest('[data-cf-wb-entry-id]')?.dataset.cfWbEntryId;
        const { ent } = findLiveBookAndEntry(eid);
        if (!ent) return;
        wbDraftVersion += 1;
        setWbDirty(true);
        const k = chk.dataset.cfWbEfCheck;
        ent[k] = Boolean(chk.checked);
        requestRender();
      }, listenerOpts);
    });

    // 角色衣着行字段
    wrapEl.querySelectorAll('[data-cf-wb-of]').forEach((el) => {
      const syncOutfit = () => {
        if (getState().writerBusy || wbSaving) return;
        markDirty(rootEl);
        const cardEl = el.closest('[data-cf-wb-entry-id]');
        const rowEl = el.closest('[data-cf-wb-outfit-row]');
        const { ent } = findLiveBookAndEntry(cardEl?.dataset.cfWbEntryId);
        const oIdx = Number(rowEl?.dataset.cfWbOutfitRow);
        if (!ent || !Array.isArray(ent.baseOutfits) || !ent.baseOutfits[oIdx]) return;
        ent.baseOutfits[oIdx][el.dataset.cfWbOf] = el.value;
      };
      if (el.tagName !== 'SELECT') el.addEventListener('input', syncOutfit, listenerOpts);
      el.addEventListener('change', syncOutfit, listenerOpts);
    });

    // 条目动作按钮（锁定 / 刷新单角色 / 增删衣着 / 复制 / 行内确认删除）
    wrapEl.querySelectorAll('[data-cf-wb-entry-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (getState().writerBusy || wbSaving) return;
        readWorldbookEditsFromDom(rootEl);
        const eid = btn.dataset.eid;
        const act = btn.dataset.cfWbEntryAct;
        const curBook = getState().editingWorldbook;
        if (!curBook) return;
        ensureWorldbookObjectFields(curBook);
        const idx = curBook.entries.findIndex((e) => String(e.id) === String(eid));
        const ent = idx >= 0 ? curBook.entries[idx] : null;
        if (!ent) return;

        if (act === 'toggle-lock') {
          ent.locked = !ent.locked;
          wbDraftVersion += 1;
          setWbDirty(true);
          requestRender();
        } else if (act === 'add-outfit') {
          if (!Array.isArray(ent.baseOutfits)) ent.baseOutfits = [];
          ent.baseOutfits.push({ label: '新场合', sceneHint: '新场合', tagsEn: '', rating: 'S' });
          wbDraftVersion += 1;
          setWbDirty(true);
          requestRender();
        } else if (act === 'del-outfit') {
          const oIdx = Number(btn.dataset.oidx);
          ent.baseOutfits?.splice(oIdx, 1);
          wbDraftVersion += 1;
          setWbDirty(true);
          requestRender();
        } else if (act === 'ask-del-entry') {
          confirmDeleteEntryIds.add(eid);
          requestRender();
        } else if (act === 'cancel-del-entry') {
          confirmDeleteEntryIds.delete(eid);
          requestRender();
        } else if (act === 'confirm-del-entry') {
          curBook.entries.splice(idx, 1);
          expandedEntryIds.delete(eid);
          confirmDeleteEntryIds.delete(eid);
          wbDraftVersion += 1;
          setWbDirty(true);
          requestRender();
        } else if (act === 'duplicate-entry') {
          const copy = JSON.parse(JSON.stringify(ent));
          copy.id = `${ent.kind === 'character' ? 'char' : 'lore'}_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
          copy.title = `${ent.title || ent.name || '词条'} (副本)`;
          if (copy.kind === 'character') copy.name = copy.title;
          curBook.entries.splice(idx + 1, 0, copy);
          expandedEntryIds.add(copy.id);
          wbDraftVersion += 1;
          setWbDirty(true);
          requestRender();
        } else if (act === 'refresh-char') {
          if (ent.locked) {
            showToast?.('已锁定角色不可刷新，请先解锁', 'warn');
            return;
          }
          const stNow = getState();
          if (stNow.writerBusy) return;
          stNow.writerBusy = true;
          wbWriterLastError = null;
          requestRender();
          try {
            if (isWbDirty() && curBook.id) {
              await saveWorldbookSerialized(curBook, { rootEl });
            }
            if (kbDirty) {
              await persistKnowledgeConfig(buildKnowledgeSavePayload());
            }
            wbWriterAbortCtrl?.abort();
            wbWriterAbortCtrl = new AbortController();
            const effSel = rootEl.querySelector('[data-cf-wb-writer-effort]');
            const writerIsHost = (srv.llm?.slots?.writer || srv.llm?.slots?.step1 || 'tavern_host') === 'tavern_host';
            const writerEffortVal = (!writerIsHost && effSel)
              ? normalizeReasoningEffort(effSel.value, { allowInherit: true, fallback: 'inherit' })
              : undefined;
            const res = await onRunWriter?.({
              mode: 'refresh_single_char',
              bookId: curBook.id || '',
              targetEntryId: ent.id,
              targetCharacterName: ent.name || ent.title || '',
              writerPresetId: srv.activeWriterPresetId || '',
              ...(writerEffortVal ? { reasoningEffort: writerEffortVal } : {}),
              signal: wbWriterAbortCtrl.signal,
            });
            setWbDirty(false);
            clearStashedWorldbookDraft(curBook.id);
            clearStashedWorldbookDraft(res?.worldbook?.id);
            showToast?.(`已刷新角色「${ent.name || ent.title || ''}」（更新 ${res?.updatedCount ?? 1} 条）`, 'ok');
          } catch (err) {
            if (err.name !== 'AbortError') {
              const errMsg = err.message || '刷新角色失败';
              wbWriterLastError = { bookId: curBook?.id || '', message: errMsg, mode: 'refresh_single_char' };
              showToast?.(errMsg, 'err');
            }
          } finally {
            stNow.writerBusy = false;
            wbWriterAbortCtrl = null;
            syncHeader?.();
            requestRender();
          }
        }
      }, listenerOpts);
    });

    wireLocalDetailsMemory(wrapEl, listenerOpts);
  }

  async function runWriterAction(mode, { focusHint } = {}) {
    const st = getState();
    if (st.writerBusy) return;
    st.writerBusy = true;

    const srv = getServerConfig();
    const rootEl = getScopeRoot();
    const curBook = st.editingWorldbook;
    const hadEntriesBefore = Boolean(curBook && Array.isArray(curBook.entries) && curBook.entries.length > 0);

    const focusInp = rootEl?.querySelector('[data-cf-wb-input="writer-focus"]');
    const effFocusHint = String(
      focusHint !== undefined ? focusHint : (focusInp ? focusInp.value : wbWriterFocusHint),
    ).trim();
    wbWriterFocusHint = effFocusHint;
    wbWriterLastError = null;
    requestRender();

    try {
      if (isWbDirty() && curBook?.id) {
        readWorldbookEditsFromDom(rootEl);
        await saveWorldbookSerialized(curBook, { rootEl });
      }
      if (kbDirty) {
        const notesInp = rootEl?.querySelector('[data-cf-wb-kb-notes]');
        if (notesInp) kbDraftCustomNotes = notesInp.value;
        await persistKnowledgeConfig(buildKnowledgeSavePayload());
      }
      wbWriterAbortCtrl?.abort();
      wbWriterAbortCtrl = new AbortController();
      const effSel = rootEl?.querySelector('[data-cf-wb-writer-effort]');
      const writerIsHost = (srv.llm?.slots?.writer || srv.llm?.slots?.step1 || 'tavern_host') === 'tavern_host';
      const writerEffortVal = (!writerIsHost && effSel)
        ? normalizeReasoningEffort(effSel.value, { allowInherit: true, fallback: 'inherit' })
        : undefined;
      const res = await onRunWriter?.({
        mode,
        bookId: curBook?.id || '',
        writerPresetId: srv.activeWriterPresetId || '',
        focusHint: effFocusHint,
        ...(writerEffortVal ? { reasoningEffort: writerEffortVal } : {}),
        signal: wbWriterAbortCtrl.signal,
      });
      setWbDirty(false);
      clearStashedWorldbookDraft(curBook?.id);
      clearStashedWorldbookDraft(res?.worldbook?.id);
      wbWriterLastError = null;
      const addedCount = Number(res?.addedCount ?? 0);
      const updatedCount = Number(res?.updatedCount ?? 0);
      const roundSummary = String(res?.roundSummary || '').trim();
      const nextRoundFocus = String(res?.nextRoundFocus || '').trim();
      const nextBookId = res?.worldbook?.id || getState().editingWorldbook?.id || curBook?.id || '';

      if (!hadEntriesBefore && addedCount > 0) {
        wbFilterMode = 'all';
        wbCategoryFilter = 'all';
        wbSearchQuery = '';
      }

      if (roundSummary || nextRoundFocus) {
        const prevRound = (wbWriterLastReport && wbWriterLastReport.bookId === nextBookId)
          ? (wbWriterLastReport.round || 0)
          : 0;
        wbWriterLastReport = {
          bookId: nextBookId,
          round: prevRound + 1,
          addedCount,
          updatedCount,
          roundSummary,
          nextRoundFocus,
        };
      } else {
        wbWriterLastReport = null;
      }

      wbWriterFocusHint = '';
      const actionPrefix = mode === 'full_skeleton'
        ? (hadEntriesBefore ? '精修补完完成' : '一键写世界书完成')
        : '补新角色完成';
      showToast?.(`${actionPrefix} · 本轮新增 ${addedCount} 条 · 精修升级 ${updatedCount} 条`, 'ok');
    } catch (err) {
      if (err?.name !== 'AbortError') {
        const errMsg = err?.message || 'AI 写世界书失败';
        wbWriterLastError = { bookId: curBook?.id || '', message: errMsg, mode };
        showToast?.(errMsg, 'err');
      }
    } finally {
      st.writerBusy = false;
      wbWriterAbortCtrl = null;
      syncHeader?.();
      requestRender();
    }
  }

  function wire(rootEl, { signal } = {}) {
    lastRootEl = rootEl;
    const listenerOpts = signal ? { signal } : undefined;
    const srv = getServerConfig();

    const wbEntriesWrap = rootEl.querySelector('[data-cf-wb-entries-wrap]');
    if (wbEntriesWrap) {
      wireEntriesContainer(wbEntriesWrap, rootEl, listenerOpts);
    }

    // 1. 书架下拉切换
    rootEl.querySelector('[data-cf-wb-select]')?.addEventListener('change', async (e) => {
      const st = getState();
      const prevBookId = st.editingWorldbook?.id || '__none__';
      if (st.writerBusy || wbSaving) {
        e.target.value = prevBookId;
        showToast?.(st.writerBusy ? 'AI 正在书写世界书期间不可切换书本' : '正在保存世界书，请稍候', 'warn');
        return;
      }
      const val = e.target.value;
      const bundle = st.currentCardBundle;
      const cardSlug = bundle?.cardSlug || '';
      const cardName = bundle?.cardName || '';
      const map = st.cardWorldbookMap || srv.cardWorldbookMap || {};
      const rawBoundId = cardSlug ? resolveCardBoundBookRawId(map, cardSlug, cardName) : '';
      const boundBookId = rawBoundId && rawBoundId !== '__none__' ? rawBoundId : '';
      try {
        await saveDirtyWorldbookIfNeeded(rootEl);
        if (val === '__none__') {
          const activeIdToUnbind = boundBookId || st.activeWorldbook?.id || '';
          if (cardSlug && (activeIdToUnbind || rawBoundId !== '__none__')) {
            await onBindWorldbook?.({ cardSlug, cardName, bookId: activeIdToUnbind, action: 'unbind' });
            showToast?.('已解除绑定，切换为原卡直出', 'ok');
          }
          await onSelectWorldbook?.('__none__');
        } else {
          await onSelectWorldbook?.(val);
        }
        wbInlineMode = null;
        wbNewBookDup = null;
        setWbDirty(false);
        if (val && val !== '__none__') clearStashedWorldbookDraft(val);
        wbWriterLastReport = null;
        wbWriterFocusHint = '';
        confirmDeleteEntryIds.clear();
        expandedEntryIds.clear();
        syncHeader?.();
        requestRender();
      } catch (err) {
        e.target.value = prevBookId;
        showToast?.(err.message || '切换世界书失败', 'err');
      }
    }, listenerOpts);

    // 2. 实时搜索过滤（严格局部重绘列表 + 中文 IME 组合期保护，绝不丢焦点）
    const wbSearchInp = rootEl.querySelector('[data-cf-wb-search]');
    if (wbSearchInp) {
      let isComposing = false;
      const applySearchLocal = () => {
        wbSearchQuery = wbSearchInp.value;
        const curBook = getState().editingWorldbook;
        if (wbEntriesWrap && curBook) {
          readWorldbookEditsFromDom(rootEl);
          wbEntriesWrap.innerHTML = renderEntriesListHtml(curBook);
          wireEntriesContainer(wbEntriesWrap, rootEl, listenerOpts);
        }
      };

      wbSearchInp.addEventListener('compositionstart', () => {
        isComposing = true;
      }, listenerOpts);

      wbSearchInp.addEventListener('compositionend', () => {
        isComposing = false;
        applySearchLocal();
      }, listenerOpts);

      wbSearchInp.addEventListener('input', () => {
        wbSearchQuery = wbSearchInp.value;
        if (!isComposing) applySearchLocal();
      }, listenerOpts);

      wbSearchInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          applySearchLocal();
        }
      }, listenerOpts);
    }

    // 3. 四段筛选切换 + 词条 6 分类二次筛选
    rootEl.querySelectorAll('[data-cf-wb-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        readWorldbookEditsFromDom(rootEl);
        wbFilterMode = btn.dataset.cfWbFilter || 'all';
        if (wbFilterMode === 'character') {
          wbCategoryFilter = 'all';
        }
        requestRender();
      }, listenerOpts);
    });

    rootEl.querySelectorAll('[data-cf-wb-cat-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        readWorldbookEditsFromDom(rootEl);
        const cat = btn.dataset.cfWbCatFilter || 'all';
        if (wbFilterMode === 'character') {
          wbFilterMode = 'all';
        }
        wbCategoryFilter = cat;
        requestRender();
      }, listenerOpts);
    });

    // 3b. 世界书页签「仅绘制已勾选角色」双端联动控制条
    rootEl.querySelector('[data-cf-wb-scope-toggle]')?.addEventListener('change', async (e) => {
      if (getState()?.writerBusy || wbSaving) {
        e.target.checked = !e.target.checked;
        return;
      }
      readWorldbookEditsFromDom(rootEl);
      const prefs = getPrefs?.();
      if (!prefs) return;
      const checked = Boolean(e.target.checked);
      const cur = normalizeCharacterScope(prefs.characterScope, 'all');
      if (checked) {
        if (!isWbCharacterScope(cur)) {
          prefs.prevGeneralCharacterScope = normalizeGeneralCharacterScope(cur, 'all');
        }
        prefs.characterScope = normalizeWbCharacterScope(prefs.prevWbCharacterScope, 'wb_enabled_solo');
      } else {
        if (isWbCharacterScope(cur)) {
          prefs.prevWbCharacterScope = normalizeWbCharacterScope(cur, 'wb_enabled_solo');
        }
        prefs.characterScope = normalizeGeneralCharacterScope(prefs.prevGeneralCharacterScope, 'all');
      }
      savePrefs?.();
      if (isWbDirty() && getState()?.editingWorldbook?.id) {
        await flushWorldbookDraftIfNeeded({ silent: true, scopeEl: rootEl });
      }
      requestRender();
    }, listenerOpts);

    rootEl.querySelectorAll('[data-cf-wb-scope-mode]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (getState()?.writerBusy || wbSaving) return;
        readWorldbookEditsFromDom(rootEl);
        const prefs = getPrefs?.();
        if (!prefs) return;
        const nextMode = btn.dataset.cfWbScopeMode === 'wb_enabled_focus' ? 'wb_enabled_focus' : 'wb_enabled_solo';
        const cur = normalizeCharacterScope(prefs.characterScope, 'all');
        if (!isWbCharacterScope(cur)) {
          prefs.prevGeneralCharacterScope = normalizeGeneralCharacterScope(cur, 'all');
        }
        const changed = cur !== nextMode;
        prefs.characterScope = nextMode;
        prefs.prevWbCharacterScope = nextMode;
        savePrefs?.();
        if (isWbDirty() && getState()?.editingWorldbook?.id) {
          await flushWorldbookDraftIfNeeded({ silent: true, scopeEl: rootEl });
        }
        if (changed || !isWbDirty()) requestRender();
      }, listenerOpts);
    });

    // 4. 书架内联表单输入、Enter 提交与导入勾选
    const newNameInp = rootEl.querySelector('[data-cf-wb-input="new-name"]');
    newNameInp?.addEventListener('input', (e) => {
      wbNewBookName = e.target.value;
      if (wbNewBookDup) {
        wbNewBookDup = null;
        const warnEl = rootEl.querySelector('[data-cf-wb-act="switch-dup-book"]')?.closest('.cf-banner');
        warnEl?.remove();
      }
    }, listenerOpts);
    newNameInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        rootEl.querySelector('[data-cf-wb-act="confirm-new"]')?.click();
      }
    }, listenerOpts);

    const renameNameInp = rootEl.querySelector('[data-cf-wb-input="rename-name"]');
    renameNameInp?.addEventListener('input', (e) => {
      wbRenameBookName = e.target.value;
    }, listenerOpts);
    renameNameInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        rootEl.querySelector('[data-cf-wb-act="confirm-rename"]')?.click();
      }
    }, listenerOpts);

    rootEl.querySelector('[data-cf-wb-input="import-json"]')?.addEventListener('input', (e) => {
      wbImportJsonText = e.target.value;
    }, listenerOpts);

    rootEl.querySelector('[data-cf-wb-check="new-bind"]')?.addEventListener('change', (e) => {
      wbNewBookBind = Boolean(e.target.checked);
    }, listenerOpts);

    rootEl.querySelector('[data-cf-wb-check="import-bind"]')?.addEventListener('change', (e) => {
      wbImportBindCurrent = Boolean(e.target.checked);
    }, listenerOpts);

    rootEl.querySelectorAll('[data-cf-wb-imp-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        wbImportMode = btn.dataset.cfWbImpMode;
        requestRender();
      }, listenerOpts);
    });

    rootEl.querySelectorAll('[data-cf-wb-imp-merge]').forEach((el) => {
      el.addEventListener('change', () => {
        wbImportMergeMode = el.value;
        requestRender();
      }, listenerOpts);
    });

    rootEl.querySelectorAll('[data-cf-wb-extract-idx]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.cfWbExtractIdx);
        if (chk.checked) wbCardExtractSelected.add(idx);
        else wbCardExtractSelected.delete(idx);
        const countEl = rootEl.querySelector('[data-cf-wb-extract-count]');
        const total = getState().currentCardBundle?.worldbookEntries?.length || 0;
        if (countEl) {
          countEl.innerHTML = `已选 <span class="cf-num">${wbCardExtractSelected.size} / ${total}</span> 条`;
        }
      }, listenerOpts);
    });

    const wbImportFileInp = rootEl.querySelector('[data-cf-wb-import-file]');
    wbImportFileInp?.addEventListener('change', async () => {
      const file = wbImportFileInp.files?.[0];
      if (!file) return;
      try {
        wbImportJsonText = await file.text();
        requestRender();
      } catch (err) {
        showToast?.(err.message || '读取 JSON 文件失败', 'err');
      }
    }, listenerOpts);

    // 5. AI 书写预设切换与本轮深挖重点输入
    rootEl.querySelector('[data-cf-wb-writer-preset]')?.addEventListener('change', async (e) => {
      if (getState().writerBusy) {
        e.target.value = srv.activeWriterPresetId || '';
        return;
      }
      const prevId = srv.activeWriterPresetId;
      const nextId = e.target.value;
      srv.activeWriterPresetId = nextId;
      const res = await saveServerConfig({ activeWriterPresetId: nextId });
      if (res?.ok === false) {
        srv.activeWriterPresetId = prevId;
        requestRender();
        return;
      }
      showToast?.('已切换世界书书写预设', 'ok');
    }, listenerOpts);

    rootEl.querySelector('[data-cf-wb-writer-effort]')?.addEventListener('change', async (e) => {
      const prevVal = normalizeReasoningEffort(
        srv.llm?.slotReasoningEffort?.writer ?? srv.llm?.slotReasoningEffort?.step1,
        { allowInherit: true, fallback: 'inherit' },
      );
      if (getState().writerBusy) {
        e.target.value = prevVal;
        return;
      }
      if (!srv.llm) srv.llm = { profiles: [], slots: {}, slotReasoningEffort: {} };
      const prevLlm = JSON.parse(JSON.stringify(srv.llm));
      if (!srv.llm.slotReasoningEffort || typeof srv.llm.slotReasoningEffort !== 'object') {
        srv.llm.slotReasoningEffort = {};
      }
      const nextVal = normalizeReasoningEffort(e.target.value, { allowInherit: true, fallback: 'inherit' });
      srv.llm.slotReasoningEffort.writer = nextVal;
      srv.llm.slotReasoningEffort.step1 = nextVal;
      const res = await saveServerConfig({ llm: srv.llm });
      if (res?.ok === false) {
        srv.llm = prevLlm;
        requestRender();
        return;
      }
      showToast?.('已切换写世界书思考等级', 'ok');
    }, listenerOpts);

    const writerFocusInp = rootEl.querySelector('[data-cf-wb-input="writer-focus"]');
    writerFocusInp?.addEventListener('input', (e) => {
      wbWriterFocusHint = e.target.value;
    }, listenerOpts);
    writerFocusInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        runWriterAction('full_skeleton');
      }
    }, listenerOpts);

    // 5b. 写书知识书开关、预览词典与个人补充知识页
    rootEl.querySelector('[data-cf-wb-kb-master]')?.addEventListener('change', async (e) => {
      if (getState().writerBusy) {
        e.target.checked = !e.target.checked;
        return;
      }
      const nextEnabled = Boolean(e.target.checked);
      const nextKb = buildKnowledgeSavePayload({ enabled: nextEnabled });
      const ok = await persistKnowledgeConfig(nextKb, nextEnabled ? '已开启写书知识书' : '已关闭写书知识书');
      if (ok) requestRender();
    }, listenerOpts);

    rootEl.querySelectorAll('[data-cf-wb-kb-mod]').forEach((chk) => {
      chk.addEventListener('change', async () => {
        if (getState().writerBusy) {
          chk.checked = !chk.checked;
          return;
        }
        const modId = chk.dataset.cfWbKbMod;
        if (!modId) return;
        const checked = Boolean(chk.checked);
        const modMeta = (getState().writerKnowledgeModules || []).find((m) => m.id === modId);
        const nextKb = buildKnowledgeSavePayload({ modules: { [modId]: checked } });
        const label = modMeta?.title || modId;
        const ok = await persistKnowledgeConfig(nextKb, checked ? `已启用「${label}」` : `已停用「${label}」`);
        if (ok) requestRender();
      }, listenerOpts);
    });

    rootEl.querySelectorAll('[data-cf-wb-kb-preview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const modId = btn.dataset.cfWbKbPreview;
        if (!modId) return;
        const notesInp = rootEl.querySelector('[data-cf-wb-kb-notes]');
        if (notesInp) kbDraftCustomNotes = notesInp.value;
        if (kbPreviewIds.has(modId)) kbPreviewIds.delete(modId);
        else kbPreviewIds.add(modId);
        requestRender();
      }, listenerOpts);
    });

    rootEl.querySelector('[data-cf-wb-kb-notes]')?.addEventListener('input', (e) => {
      kbDraftCustomNotes = e.target.value;
      kbDirty = true;
      const kbDirtyBadge = rootEl.querySelector('[data-cf-wb-kb-dirty-badge]');
      if (kbDirtyBadge) kbDirtyBadge.hidden = false;
    }, listenerOpts);

    // 6. 玩家入画设定与本书全局选项
    rootEl.querySelectorAll('[data-cf-wb-pl-check], [data-cf-wb-pl], [data-cf-wb-opt]').forEach((el) => {
      const syncPlayerAndOpts = () => {
        if (getState().writerBusy) return;
        markDirty(rootEl);
        const book = readWorldbookEditsFromDom(rootEl);
        const badgeEl = rootEl.querySelector('[data-cf-wb-player-badge]');
        if (badgeEl && book?.playerEntry) {
          const pref = normalizePlayerFramePref(book.playerEntry.framePreference);
          const active = book.playerEntry.enabled !== false && pref !== 'hidden';
          badgeEl.textContent = active ? '入画启用' : '不入画';
          badgeEl.classList.toggle('cf-badge--ok', active);
        }
      };
      if (el.tagName === 'INPUT' && el.type !== 'checkbox') {
        el.addEventListener('input', syncPlayerAndOpts, listenerOpts);
      }
      el.addEventListener('change', syncPlayerAndOpts, listenerOpts);
    });

    // 7. 顶栏 / 菜单 / AI 书写 / 新增条目动作按钮
    const WRITER_BUSY_ALLOWED_ACTS = new Set([
      'writer-abort',
      'dismiss-writer-report',
      'dismiss-writer-error',
      'export-book',
      'cancel-inline',
      'toggle-knowledge',
    ]);
    rootEl.querySelectorAll('[data-cf-wb-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const menuDetails = btn.closest('details.cf-menu');
        if (menuDetails) menuDetails.open = false;

        const act = btn.dataset.cfWbAct;
        const st = getState();
        if (st.writerBusy && !WRITER_BUSY_ALLOWED_ACTS.has(act)) {
          showToast?.('AI 正在书写世界书，编辑已暂时锁定（可点击中止）', 'warn');
          return;
        }
        if (wbSaving && !WRITER_BUSY_ALLOWED_ACTS.has(act)) {
          showToast?.('正在保存世界书，请稍候', 'warn');
          return;
        }
        const curBook = st.editingWorldbook;
        const bundle = st.currentCardBundle;
        const cardSlug = bundle?.cardSlug || '';
        const cardName = bundle?.cardName || '';
        const map = st.cardWorldbookMap || srv.cardWorldbookMap || {};
        const rawBoundId = cardSlug ? resolveCardBoundBookRawId(map, cardSlug, cardName) : '';
        const boundBookId = rawBoundId && rawBoundId !== '__none__' ? rawBoundId : '';

        if (act === 'toggle-knowledge') {
          const notesInp = rootEl.querySelector('[data-cf-wb-kb-notes]');
          if (notesInp) kbDraftCustomNotes = notesInp.value;
          readWorldbookEditsFromDom(rootEl);
          wbKnowledgeOpen = !wbKnowledgeOpen;
          requestRender();
          return;
        }
        if (act === 'kb-save') {
          const notesInp = rootEl.querySelector('[data-cf-wb-kb-notes]');
          if (notesInp) kbDraftCustomNotes = notesInp.value;
          const nextKb = buildKnowledgeSavePayload();
          const ok = await persistKnowledgeConfig(nextKb, '已保存知识书设置');
          if (ok) requestRender();
          return;
        }
        if (act === 'kb-reset') {
          const kb = getKnowledgeBookState();
          const defaultMods = {};
          for (const m of kb.modulesMeta) {
            defaultMods[m.id] = m.defaultEnabled !== false;
          }
          kbDraftCustomNotes = '';
          const nextKb = {
            enabled: true,
            modules: defaultMods,
            customNotes: '',
          };
          const ok = await persistKnowledgeConfig(nextKb, '已恢复知识书默认设置');
          if (ok) requestRender();
          return;
        }
        if (act === 'dismiss-writer-report') {
          wbWriterLastReport = null;
          requestRender();
          return;
        }
        if (act === 'dismiss-writer-error') {
          wbWriterLastError = null;
          requestRender();
          return;
        }
        if (act === 'cancel-inline') {
          wbInlineMode = null;
          wbNewBookDup = null;
          requestRender();
          return;
        }
        if (act === 'pick-import-file') {
          wbImportFileInp?.click();
          return;
        }
        if (act === 'extract-all') {
          const list = bundle?.worldbookEntries || [];
          list.forEach((_, i) => wbCardExtractSelected.add(i));
          requestRender();
          return;
        }
        if (act === 'extract-none') {
          wbCardExtractSelected.clear();
          requestRender();
          return;
        }

        if (act === 'toggle-new') {
          readWorldbookEditsFromDom(rootEl);
          wbNewBookName = cardName ? `${cardName} · 绘幕世界书` : '新建绘幕世界书';
          wbNewBookBind = Boolean(cardSlug);
          wbNewBookDup = null;
          wbInlineMode = wbInlineMode === 'new-book' ? null : 'new-book';
          requestRender();
        } else if (act === 'switch-dup-book') {
          const targetBookId = btn.dataset.bookId || wbNewBookDup?.id || '';
          if (!targetBookId) return;
          try {
            await saveDirtyWorldbookIfNeeded(rootEl);
            await onSelectWorldbook?.(targetBookId);
            wbInlineMode = null;
            wbNewBookDup = null;
            setWbDirty(false);
            clearStashedWorldbookDraft(targetBookId);
            wbWriterLastReport = null;
            wbWriterFocusHint = '';
            confirmDeleteEntryIds.clear();
            expandedEntryIds.clear();
            showToast?.('已切换到同名世界书', 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '切换世界书失败', 'err');
          }
        } else if (act === 'confirm-new') {
          const name = wbNewBookName.trim();
          if (!name) {
            showToast?.('请输入世界书名称', 'err');
            return;
          }
          const dupBook = (st.worldbooks || []).find(
            (b) => String(b?.name || '').trim().toLowerCase() === name.toLowerCase(),
          );
          if (dupBook) {
            wbNewBookDup = { id: dupBook.id, name: dupBook.name || name };
            showToast?.(`已存在同名世界书「${wbNewBookDup.name}」，请改名或直接切换过去`, 'warn');
            requestRender();
            return;
          }
          try {
            await saveDirtyWorldbookIfNeeded(rootEl);
            const tpl = createEmptyWorldbookTemplate(name, bundle, (wbNewBookBind && cardSlug) ? cardSlug : '');
            const createdRes = await onCreateWorldbook?.({
              name,
              boundCards: (wbNewBookBind && cardSlug) ? [cardSlug] : [],
              isGlobal: false,
              worldbook: tpl,
            });
            const newId = createdRes?.worldbook?.id || createdRes?.id || getState()?.editingWorldbook?.id || '';
            wbInlineMode = null;
            wbNewBookDup = null;
            setWbDirty(false);
            if (newId) clearStashedWorldbookDraft(newId);
            wbWriterLastReport = null;
            wbWriterFocusHint = '';
            expandedEntryIds.clear();
            confirmDeleteEntryIds.clear();
            showToast?.(`已创建世界书「${name}」`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '创建世界书失败', 'err');
          }
        } else if (act === 'toggle-rename') {
          if (!curBook) return;
          readWorldbookEditsFromDom(rootEl);
          wbRenameBookName = curBook.name || '';
          wbInlineMode = wbInlineMode === 'rename-book' ? null : 'rename-book';
          requestRender();
        } else if (act === 'confirm-rename') {
          if (!curBook) return;
          const nextName = wbRenameBookName.trim();
          if (!nextName) {
            showToast?.('请输入新名称', 'err');
            return;
          }
          try {
            readWorldbookEditsFromDom(rootEl);
            curBook.name = nextName;
            await saveWorldbookSerialized(curBook, { rootEl });
            wbInlineMode = null;
            setWbDirty(false);
            showToast?.(`已重命名为「${nextName}」`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '重命名失败', 'err');
          }
        } else if (act === 'toggle-import') {
          readWorldbookEditsFromDom(rootEl);
          wbImportMergeMode = 'create';
          wbInlineMode = wbInlineMode === 'import' ? null : 'import';
          requestRender();
        } else if (act === 'confirm-import-json') {
          const rawTxt = wbImportJsonText.trim();
          if (!rawTxt) {
            showToast?.('请先选择文件或粘贴 JSON 内容', 'err');
            return;
          }
          try {
            const parsedJson = JSON.parse(rawTxt);
            await saveDirtyWorldbookIfNeeded(rootEl);
            const mergeMode = (curBook?.id && (wbImportMergeMode === 'overwrite' || wbImportMergeMode === 'append'))
              ? wbImportMergeMode
              : 'create';
            const res = await onImportWorldbook?.({
              rawData: parsedJson,
              targetBookId: mergeMode === 'create' ? '' : curBook.id,
              mergeMode,
              bindCardSlug: (mergeMode === 'create' && wbImportBindCurrent) ? cardSlug : '',
              bindCardName: (mergeMode === 'create' && wbImportBindCurrent) ? cardName : '',
            });
            wbInlineMode = null;
            wbImportJsonText = '';
            setWbDirty(false);
            clearStashedWorldbookDraft(res?.worldbook?.id);
            showToast?.(`已导入 ${res?.importedCount ?? 0} 条词条（识别格式：${res?.sourceType || res?.formatDetected || 'JSON'}）`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '导入 JSON 失败', 'err');
          }
        } else if (act === 'confirm-extract-card') {
          const list = bundle?.worldbookEntries || [];
          const picked = Array.from(wbCardExtractSelected)
            .sort((a, b) => a - b)
            .map((i) => list[i])
            .filter(Boolean);
          if (!picked.length) {
            showToast?.('请先勾选至少 1 条酒馆世界书条目', 'err');
            return;
          }
          try {
            await saveDirtyWorldbookIfNeeded(rootEl);
            const mergeMode = (curBook?.id && (wbImportMergeMode === 'overwrite' || wbImportMergeMode === 'append'))
              ? wbImportMergeMode
              : 'create';
            const rawData = {
              name: cardName ? `${cardName} · 提取词条` : '酒馆世界书提取',
              entries: picked.map((e, idx) => ({
                uid: e.uid ?? idx,
                comment: e.name || `条目 ${idx + 1}`,
                key: Array.isArray(e.keys) ? e.keys : [],
                constant: Boolean(e.constant),
                content: e.content || '',
                disable: false,
              })),
            };
            const res = await onImportWorldbook?.({
              rawData,
              targetBookId: mergeMode === 'create' ? '' : curBook.id,
              mergeMode,
              bindCardSlug: mergeMode === 'create' ? cardSlug : '',
              bindCardName: mergeMode === 'create' ? cardName : '',
            });
            wbInlineMode = null;
            wbCardExtractSelected.clear();
            setWbDirty(false);
            clearStashedWorldbookDraft(res?.worldbook?.id);
            showToast?.(`已提取并转入 ${res?.importedCount ?? picked.length} 条词条`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '提取世界书条目失败', 'err');
          }
        } else if (act === 'export-book') {
          if (!curBook) return;
          readWorldbookEditsFromDom(rootEl);
          const safeName = (curBook.name || curBook.id || 'worldbook').replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
          downloadJsonFile?.(`${safeName}.cinebook.json`, curBook);
          showToast?.(`已导出「${curBook.name || '世界书'}」`, 'ok');
        } else if (act === 'save-book') {
          if (!curBook) return;
          try {
            readWorldbookEditsFromDom(rootEl);
            const hasEmptyCharName = Array.isArray(curBook.entries) && curBook.entries.some(
              (ent) => ent && ent.kind === 'character' && (ent._pendingEmptyName || !String(ent.name || '').trim()),
            );
            if (hasEmptyCharName) {
              showToast?.('存在未填写角色名的角色条目，请补充后再保存', 'err');
              return;
            }
            if (curBook.id) {
              await saveWorldbookSerialized(curBook, { rootEl });
            } else {
              const res = await onSaveWorldbook?.(stripInternalDraftFlags(curBook));
              setWbDirty(false);
              clearStashedWorldbookDraft(res?.worldbook?.id);
            }
            showToast?.(`已保存世界书「${curBook.name}」`, 'ok');
            announce?.('世界书已保存');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '保存世界书失败', 'err');
          }
        } else if (act === 'ask-del-book') {
          if (!curBook) return;
          wbInlineMode = 'confirm-del-book';
          requestRender();
        } else if (act === 'confirm-del-book') {
          if (!curBook) return;
          try {
            const name = curBook.name;
            const delId = curBook.id;
            await onDeleteWorldbook?.(delId);
            wbInlineMode = null;
            setWbDirty(false);
            clearStashedWorldbookDraft(delId);
            wbWriterLastReport = null;
            wbWriterFocusHint = '';
            expandedEntryIds.clear();
            confirmDeleteEntryIds.clear();
            showToast?.(`已删除世界书「${name}」`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '删除世界书失败', 'err');
          }
        } else if (act === 'toggle-bind') {
          if (!curBook || !cardSlug) return;
          const isBound = isWorldbookBoundToCard(curBook, cardSlug, cardName, boundBookId, rawBoundId);
          try {
            await saveDirtyWorldbookIfNeeded(rootEl);
            await onBindWorldbook?.({
              cardSlug,
              cardName,
              bookId: curBook.id,
              action: isBound ? 'unbind' : 'bind',
            });
            showToast?.(isBound ? `已解除当前卡与「${curBook.name}」的绑定` : `已将「${curBook.name}」绑定到当前卡`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '更新绑定失败', 'err');
          }
        } else if (act === 'toggle-global') {
          if (!curBook) return;
          try {
            const nextGlobal = !curBook.isGlobal;
            await saveDirtyWorldbookIfNeeded(rootEl);
            await onBindWorldbook?.({
              cardSlug,
              cardName,
              bookId: curBook.id,
              action: 'toggle_global',
            });
            showToast?.(`全局附加已${nextGlobal ? '开启' : '关闭'}`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '切换全局状态失败', 'err');
          }
        } else if (act === 'add-char-entry') {
          if (!curBook) return;
          readWorldbookEditsFromDom(rootEl);
          ensureWorldbookObjectFields(curBook);
          const charCount = curBook.entries.filter((e) => e?.kind === 'character').length + 1;
          const entry = createBlankCharacterEntry(charCount);
          curBook.entries.unshift(entry);
          expandedEntryIds.add(entry.id);
          wbDraftVersion += 1;
          setWbDirty(true);
          requestRender();
        } else if (act === 'add-lore-entry') {
          if (!curBook) return;
          readWorldbookEditsFromDom(rootEl);
          ensureWorldbookObjectFields(curBook);
          const loreCount = curBook.entries.filter((e) => e?.kind === 'lore').length + 1;
          const entry = createBlankLoreEntry(loreCount);
          curBook.entries.push(entry);
          expandedEntryIds.add(entry.id);
          wbDraftVersion += 1;
          setWbDirty(true);
          requestRender();
        } else if (act === 'writer-full' || act === 'writer-inc') {
          const mode = act === 'writer-full' ? 'full_skeleton' : 'incremental_chars';
          await runWriterAction(mode);
        } else if (act === 'writer-adopt-next') {
          const nextFocus = String(wbWriterLastReport?.nextRoundFocus || '').trim();
          if (!nextFocus) return;
          wbWriterFocusHint = nextFocus;
          await runWriterAction('full_skeleton', { focusHint: nextFocus });
        } else if (act === 'writer-abort') {
          wbWriterAbortCtrl?.abort();
          wbWriterAbortCtrl = null;
          showToast?.('已中止书写任务', 'info');
        }
      }, listenerOpts);
    });
  }

  function beforeLeave() {
    const scopeEl = getScopeRoot();
    const notesInp = scopeEl?.querySelector('[data-cf-wb-kb-notes]');
    if (notesInp) kbDraftCustomNotes = notesInp.value;
    readWorldbookEditsFromDom(scopeEl);
    const st = getState();
    if (isWbDirty() && st?.editingWorldbook?.id) {
      const flushPromise = flushWorldbookDraftIfNeeded({ silent: true, scopeEl });
      if (st && typeof st === 'object') {
        const wrappedPending = Promise.resolve(st.pendingWbSavePromise)
          .then(() => flushPromise)
          .catch(() => {});
        st.pendingWbSavePromise = wrappedPending;
        wrappedPending.finally(() => {
          if (st.pendingWbSavePromise === wrappedPending) {
            st.pendingWbSavePromise = null;
          }
        });
      }
    }
  }

  return {
    id: 'worldbook',
    label: '世界书',
    icon: 'bookOpen',
    render,
    wire,
    beforeLeave,
  };
}
