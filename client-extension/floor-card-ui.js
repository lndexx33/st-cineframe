/**
 * 绘幕 (CineFrame) 楼层画框、四步步进骨架屏、审片/单步重跑抽屉与全屏对比灯箱 (v2.0)
 */
import { svgIcon } from './icons.js?v=2.1.7';
import { CARD_SHADOW_CSS, OVERLAY_SHADOW_CSS } from './styles.js?v=2.1.7';
import {
  QUICK_PATCH_CHIPS,
  SHOT_PRESETS,
  applyAtomicTheme,
  escapeHtml,
  getCtx,
  isHostMvuExtraAnalysisRunning,
  parseDeclarativeSlotOptions,
  previewSdxlPromptFromTracks,
  resetDialogLightDismiss,
  resolveEffectiveTheme,
  safeImageUrl,
  showModalWithGuard,
  slotMatchesGroupId,
  wireLightDismissFallback,
} from './shared.js?v=2.1.7';

export const ANCHOR_EXCLUDE_SELECTOR = [
  '.cf-illust-host',
  '.fd-illust-host',
  '.mes_reasoning_details',
  '.mes_reasoning',
  '.TH-render',
  '.TH-collapse-code-block-button',
  '.xiaobaix-iframe-wrapper',
  '.xiaobaix-iframe',
  '[id^="TH-message--"]',
  '[data-qy-mount]',
  '[data-st-ui]',
  '[data-zb-forum="1"]',
  '[data-zb-dm-board="1"]',
  '[data-zb-dm-band="1"]',
  '[data-cf-slot-portal]',
  '[data-cf-slot]',
  'style',
  'script',
  'details',
  'summary',
  'iframe',
  'pre',
  'code',
  'table',
  'button',
].join(', ');

const TRAILING_FRONTEND_SELECTOR = [
  '.TH-render',
  '.TH-collapse-code-block-button',
  '.xiaobaix-iframe-wrapper',
  '.xiaobaix-iframe',
  '[id^="TH-message--"]',
  '[data-qy-mount]',
  '[data-st-ui]',
  '[data-zb-forum="1"]',
  '[data-zb-dm-board="1"]',
  '[data-zb-dm-band="1"]',
  '[data-cf-slot-portal]',
  '[data-cf-slot]',
  'iframe',
  'pre',
  'style',
  'script',
].join(', ');

const FRONTEND_DESCENDANT_SELECTOR = [
  '.TH-render',
  '.TH-collapse-code-block-button',
  '.xiaobaix-iframe-wrapper',
  '.xiaobaix-iframe',
  '[id^="TH-message--"]',
  '[data-qy-mount]',
  '[data-st-ui]',
  '[data-zb-forum="1"]',
  '[data-zb-dm-board="1"]',
  '[data-zb-dm-band="1"]',
  '[data-cf-slot-portal]',
  '[data-cf-slot]',
  'iframe',
  'pre',
].join(', ');

const HEURISTIC_UI_SELECTOR = [
  '[class*="status"]',
  '[class*="hud"]',
  '[class*="panel"]',
  '[class*="phone"]',
  '[class*="terminal"]',
].join(', ');

export function hasMatchingAncestorWithin(el, boundaryEl, selector) {
  let cur = el;
  while (cur && cur !== boundaryEl) {
    if (cur.nodeType === 1 && typeof cur.matches === 'function' && cur.matches(selector)) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

export function isEmbeddedUiElement(el) {
  if (!el || el.nodeType !== 1 || typeof el.matches !== 'function') return false;
  if (!el.matches(HEURISTIC_UI_SELECTOR)) return false;
  if (el.querySelector?.('iframe, pre')) return true;
  const textParagraphs = Array.from(el.querySelectorAll?.('p') || []).filter((p) => {
    if (p.querySelector?.('iframe, pre, script, style, button')) return false;
    return (p.textContent || '').trim().length > 0;
  });
  if (textParagraphs.length > 2) {
    const totalLen = textParagraphs.reduce((sum, p) => sum + (p.textContent || '').trim().length, 0);
    if (totalLen >= 200) return false;
  }
  return true;
}

function isAnchorExcludedWithin(el, mesTextEl) {
  let cur = el;
  while (cur && cur !== mesTextEl) {
    if (cur.nodeType === 1 && typeof cur.matches === 'function') {
      if (cur.matches(ANCHOR_EXCLUDE_SELECTOR) || isEmbeddedUiElement(cur)) {
        return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

function isIgnorableTrailingSpacer(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  if (tag === 'BR') return true;
  if (tag === 'P' || tag === 'DIV' || tag === 'SPAN') {
    if (el.querySelector?.('img, video, canvas, iframe, pre, .cf-illust-host, .TH-render, .xiaobaix-iframe-wrapper')) {
      return false;
    }
    return !(el.textContent || '').trim();
  }
  return false;
}

const STRONG_EMBEDDED_UI_DESCENDANT_SELECTOR = [
  '.TH-render',
  '.TH-collapse-code-block-button',
  '.xiaobaix-iframe-wrapper',
  '.xiaobaix-iframe',
  '[id^="TH-message--"]',
  '[data-qy-mount]',
  '[data-st-ui]',
  '[data-zb-forum="1"]',
  '[data-zb-dm-board="1"]',
  '[data-zb-dm-band="1"]',
  'iframe',
].join(', ');

const STATUS_LINE_TEXT_RE = /^(?:第?\s*\d+\s*[日夜天回章节]|时间|地点|日期|状态|好感|体力|精神|数值|SAN|HP|MP)\b/i;

export function hasSubstantiveStoryContent(el) {
  if (!el || typeof el.querySelectorAll !== 'function') return false;
  const hasStrongUiDescendant = Boolean(el.querySelector?.(STRONG_EMBEDDED_UI_DESCENDANT_SELECTOR));
  const paras = Array.from(el.querySelectorAll('p, blockquote, li'));
  let count = 0;
  let totalLen = 0;
  for (const p of paras) {
    if (isAnchorExcludedWithin(p, el)) continue;
    if (p.querySelector?.('iframe, pre, script, style, button')) continue;
    const t = (p.textContent || '').trim();
    if (t.length < 15) continue;
    if (t.length < 60 && (STATUS_LINE_TEXT_RE.test(t) || (t.match(/[·|]/g) || []).length >= 2)) {
      continue;
    }
    count += 1;
    totalLen += t.length;
    if (hasStrongUiDescendant) {
      if ((count >= 2 && totalLen >= 100) || (count >= 1 && totalLen >= 200)) return true;
    } else if ((count >= 2 && totalLen >= 50) || (count >= 1 && totalLen >= 120)) {
      return true;
    }
  }
  return false;
}

export function isTrailingFrontendContainer(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.classList?.contains('cf-illust-host') || el.classList?.contains('fd-illust-host')) return false;
  if (typeof el.matches === 'function' && el.matches(TRAILING_FRONTEND_SELECTOR)) return true;
  if (isEmbeddedUiElement(el)) return true;
  if (typeof el.querySelector === 'function' && el.querySelector(FRONTEND_DESCENDANT_SELECTOR)) {
    if (hasSubstantiveStoryContent(el)) return false;
    return true;
  }
  return false;
}

export function findTrailingFrontendBoundary(mesTextEl) {
  if (!mesTextEl) return null;
  let boundary = null;
  let cur = mesTextEl.lastElementChild;
  while (cur) {
    if (cur.classList?.contains('cf-illust-host') || cur.classList?.contains('fd-illust-host')) {
      cur = cur.previousElementSibling;
      continue;
    }
    if (isTrailingFrontendContainer(cur)) {
      boundary = cur;
      cur = cur.previousElementSibling;
      continue;
    }
    if (!boundary && isIgnorableTrailingSpacer(cur)) {
      cur = cur.previousElementSibling;
      continue;
    }
    break;
  }
  return boundary;
}

function isNodeAfter(node, refNode) {
  if (!node || !refNode || node === refNode) return false;
  if (typeof refNode.compareDocumentPosition === 'function') {
    return Boolean(refNode.compareDocumentPosition(node) & 4);
  }
  const parent = refNode.parentElement;
  if (parent && node.parentElement === parent && Array.isArray(parent.children || [...parent.children])) {
    const list = Array.from(parent.children);
    const refIdx = list.indexOf(refNode);
    const nodeIdx = list.indexOf(node);
    return refIdx >= 0 && nodeIdx > refIdx;
  }
  return false;
}

function moveNodeBeforeSafely(parent, node, refNode) {
  if (!parent || !node) return;
  if (refNode && refNode.parentElement === parent) {
    if (node.parentElement === parent && node.nextElementSibling === refNode) return;
    if (node.parentElement === parent && typeof parent.moveBefore === 'function') {
      try {
        parent.moveBefore(node, refNode);
        return;
      } catch {
        /* fallback to insertBefore */
      }
    }
    parent.insertBefore(node, refNode);
    return;
  }
  if (node.parentElement === parent && !node.nextElementSibling) return;
  if (node.parentElement === parent && typeof parent.moveBefore === 'function') {
    try {
      parent.moveBefore(node, null);
      return;
    } catch {
      /* fallback to appendChild */
    }
  }
  parent.appendChild(node);
}

export function insertBeforeTrailingFrontend(mesTextEl, host) {
  if (!mesTextEl || !host) return;
  const boundary = findTrailingFrontendBoundary(mesTextEl);
  if (host.parentElement === mesTextEl) {
    let cur = host.nextElementSibling;
    while (cur && cur.classList?.contains('cf-illust-host')) {
      cur = cur.nextElementSibling;
    }
    if ((boundary && cur === boundary) || (!boundary && cur === null)) {
      return;
    }
  }
  if (boundary && boundary.parentElement === mesTextEl) {
    moveNodeBeforeSafely(mesTextEl, host, boundary);
  } else {
    moveNodeBeforeSafely(mesTextEl, host, null);
  }
}

function normalizeTextForMatch(raw) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[“”"'`‘’《》【】\[\]()（）,.，。！？!?:：;；…—\-·\s]+/g, '')
    .trim()
    .toLowerCase();
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.92;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const c = bigrams.get(bg) || 0;
    if (c > 0) {
      overlap += 1;
      bigrams.set(bg, c - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

export function findAnchorTarget(mesTextEl, anchorQuote, anchorFingerprint) {
  if (!mesTextEl) return null;
  const query = normalizeTextForMatch(anchorQuote);
  const fpParts = String(anchorFingerprint || '').split('||').map(normalizeTextForMatch).filter(Boolean);
  if (!query && !fpParts.length) return null;

  const candidates = Array.from(mesTextEl.querySelectorAll('p, blockquote, li, div'))
    .filter((el) => {
      if (isAnchorExcludedWithin(el, mesTextEl)) return false;
      if (hasMatchingAncestorWithin(el, mesTextEl, 'td, th, summary')) return false;
      if (el.querySelector('button, iframe, pre, .TH-render, .xiaobaix-iframe-wrapper, [data-qy-mount], [data-st-ui], [data-zb-forum="1"], [data-zb-dm-board="1"], [data-zb-dm-band="1"], [data-cf-slot-portal], [data-cf-slot]')) return false;
      if (el.tagName === 'DIV' && el.querySelector('p, blockquote, li, table, details')) return false;
      return (el.textContent || '').trim().length >= 6;
    });

  let bestEl = null;
  let bestScore = 0;
  for (const el of candidates) {
    const text = normalizeTextForMatch(el.textContent || '');
    if (!text) continue;
    let score = 0;
    if (query) {
      if (text.includes(query)) score = 1.0;
      else if (query.includes(text) && text.length >= 12) score = 0.88;
      else score = diceSimilarity(text.slice(0, 260), query.slice(0, 260));
    }
    if (score < 0.7 && fpParts.length) {
      let hits = 0;
      for (const part of fpParts) {
        if (part.length >= 4 && text.includes(part)) hits += 1;
      }
      if (hits > 0) score = Math.max(score, 0.45 + 0.25 * (hits / fpParts.length));
    }
    if (score > bestScore) {
      bestScore = score;
      bestEl = el;
    }
  }
  return bestScore >= 0.32 ? bestEl : null;
}

export function getMessageSwipeId(mes) {
  return Number.isInteger(mes?.swipe_id) ? mes.swipe_id : 0;
}

/**
 * 读取/创建新版 cineframe 消息扩展存储桶
 */
export function getCineframeSwipeBucket(mes, swipeId, create = false) {
  if (!mes) return null;
  const key = String(swipeId ?? getMessageSwipeId(mes));
  if (!mes.extra || typeof mes.extra !== 'object') {
    if (!create) return null;
    mes.extra = {};
  }
  if (!mes.extra.cineframe || typeof mes.extra.cineframe !== 'object') {
    if (!create) return null;
    mes.extra.cineframe = { swipes: {} };
  }
  if (!mes.extra.cineframe.swipes || typeof mes.extra.cineframe.swipes !== 'object') {
    if (!create) return null;
    mes.extra.cineframe.swipes = {};
  }
  if (!mes.extra.cineframe.swipes[key] || typeof mes.extra.cineframe.swipes[key] !== 'object') {
    if (!create) return null;
    mes.extra.cineframe.swipes[key] = { slots: [] };
  }
  if (!Array.isArray(mes.extra.cineframe.swipes[key].slots)) {
    mes.extra.cineframe.swipes[key].slots = [];
  }
  return mes.extra.cineframe.swipes[key];
}

/**
 * 合并读取新版 cineframe 与只读兼容旧版 forgeDirector 历史插槽
 */
export function collectDisplaySlotsForSwipe(mes, swipeId, mesId = '') {
  const key = String(swipeId ?? getMessageSwipeId(mes));
  const mesKey = mesId !== '' && mesId !== undefined && mesId !== null ? String(mesId) : 'x';
  const cfSlots = Array.isArray(mes?.extra?.cineframe?.swipes?.[key]?.slots)
    ? mes.extra.cineframe.swipes[key].slots
        .filter((s) => s && typeof s === 'object')
        .map((s, idx) => ({
          ...s,
          slotGroupId: String(s.slotGroupId || s.id || `slot_${idx}`).trim(),
          legacySource: '',
        }))
    : [];

  const legacyRaw = mes?.extra?.forgeDirector?.swipes?.[key]?.slots;
  const legacySlots = Array.isArray(legacyRaw)
    ? legacyRaw
        .filter((s) => s && typeof s === 'object')
        .map((s, idx) => ({
          ...s,
          slotGroupId: String(s.slotGroupId || (s.id ? `legacy_${s.id}` : `legacy_fd_${mesKey}_${key}_${idx}`)).trim(),
          legacySource: 'legacy_fd',
        }))
    : [];

  const cfIds = new Set(cfSlots.map((s) => s.slotGroupId));
  return [...cfSlots, ...legacySlots.filter((ls) => !cfIds.has(ls.slotGroupId))];
}

export function sanitizeCenterCoord(v, fallback = 0.5) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, Number(n.toFixed(2))));
}

function sanitizeCharCaptionItem(cc) {
  if (!cc || typeof cc !== 'object') {
    return { char_caption: String(cc ?? ''), centers: [] };
  }
  const centers = Array.isArray(cc.centers)
    ? cc.centers
        .filter((pt) => pt && typeof pt === 'object')
        .map((pt) => ({
          x: sanitizeCenterCoord(pt.x, 0.5),
          y: sanitizeCenterCoord(pt.y, 0.5),
        }))
    : [];
  return { ...cc, centers };
}

function normalizeImageUrl(ver) {
  if (!ver || typeof ver !== 'object') return '';
  if (ver.imageUrl) return ver.imageUrl;
  if (ver.url) return ver.url;
  if (ver.cardSlug && ver.imageId) {
    return `/api/plugins/cineframe/gallery/file/${encodeURIComponent(ver.cardSlug)}/${encodeURIComponent(ver.imageId)}`;
  }
  if (ver.filePath) return ver.filePath;
  return '';
}

export function normalizeVersionRecord(raw, fallbackIdx = 0) {
  if (!raw || typeof raw !== 'object') {
    return {
      id: `ver_invalid_${fallbackIdx}`,
      imageId: '',
      cardSlug: '',
      imageUrl: '',
      seed: '',
      engine: 'nai',
      chainId: '',
      createdAt: 0,
      storyboard: {},
      baseCaption: '',
      charCaptions: [],
      negativePrompt: '',
      positivePrompt: '',
      rawData: null,
    };
  }
  const storyboard = (raw.storyboard && typeof raw.storyboard === 'object')
    ? raw.storyboard
    : (raw.sceneState && typeof raw.sceneState === 'object' ? raw.sceneState : {});
  const promptPack = (raw.promptPack && typeof raw.promptPack === 'object') ? raw.promptPack : {};
  const baseCaption = raw.baseCaption ?? promptPack.base_caption ?? raw.positivePrompt ?? '';
  const rawCharCaptions = Array.isArray(raw.charCaptions)
    ? raw.charCaptions
    : Array.isArray(promptPack.char_captions)
      ? promptPack.char_captions
      : [];
  const charCaptions = rawCharCaptions.map(sanitizeCharCaptionItem);
  const negativePrompt = raw.negativePrompt ?? promptPack.negative_prompt ?? '';

  return {
    id: String(raw.id || raw.imageId || `ver_${fallbackIdx}_${Date.now()}`),
    imageId: String(raw.imageId || raw.id || ''),
    cardSlug: String(raw.cardSlug || ''),
    imageUrl: safeImageUrl(normalizeImageUrl(raw)),
    seed: raw.seed ?? '',
    engine: raw.engine || raw.channel || 'nai',
    chainId: raw.chainId || '',
    createdAt: raw.createdAt || Date.now(),
    storyboard,
    baseCaption,
    charCaptions,
    negativePrompt,
    positivePrompt: raw.positivePrompt || baseCaption,
    rawData: raw,
  };
}

function resolveSlotVersions(slot) {
  const rawVers = Array.isArray(slot?.versions) && slot.versions.length
    ? slot.versions
    : slot?.imageUrl || slot?.url
      ? [slot]
      : [];
  const versions = rawVers.map((v, i) => normalizeVersionRecord(v, i));
  const activeId = slot?.activeVersionId || versions[versions.length - 1]?.id || '';
  const activeIdx = Math.max(0, versions.findIndex((v) => v.id === activeId));
  return {
    versions,
    activeIdx,
    activeVer: versions[activeIdx] || versions[0] || null,
  };
}

function unwrapFirstFrame(sb) {
  if (!sb || typeof sb !== 'object') return {};
  if (Array.isArray(sb)) return sb[0] && typeof sb[0] === 'object' ? sb[0] : {};
  if (Array.isArray(sb.frames)) return sb.frames[0] && typeof sb.frames[0] === 'object' ? sb.frames[0] : {};
  return sb;
}

function extractStoryboardView(sb) {
  const s = unwrapFirstFrame(sb);
  const envObj = s.environment && typeof s.environment === 'object' ? s.environment : {};
  const envJoined = [envObj.location, envObj.lighting, envObj.atmosphere].filter(Boolean).join(' · ');
  const formatLocks = (v) => (
    Array.isArray(v)
      ? v.map((x) => String(x || '').trim()).filter(Boolean).join('、')
      : String(v || '')
  );
  const normalizeCharView = (c, fallbackName = '角色') => {
    const explicitLocks = formatLocks(c?.explicit_locks);
    const wardrobePlan = String(c?.wardrobe_plan || '');
    const kinematicCompletion = String(c?.kinematic_completion || '');
    const microExpression = String(c?.micro_expression || '');
    return {
      name: String(c?.name || c?.id || fallbackName),
      gender: String(c?.gender || 'female'),
      presence_mode: String(c?.presence_mode || 'featured'),
      position: String(c?.position || 'center'),
      explicit_locks: explicitLocks,
      wardrobe_plan: wardrobePlan,
      kinematic_completion: kinematicCompletion,
      micro_expression: microExpression,
      outfit: String(wardrobePlan || c?.outfit_desc || c?.outfit || c?.clothing || ''),
      action: String(kinematicCompletion || c?.posture_and_hands || c?.action || c?.pose || ''),
      expression: String(microExpression || c?.expression_and_gaze || c?.expression || ''),
      has4d: Boolean(explicitLocks || wardrobePlan || kinematicCompletion || microExpression),
    };
  };

  let chars = [];
  if (Array.isArray(s.subjects)) {
    chars = s.subjects.map((sub) => normalizeCharView(sub));
  } else if (Array.isArray(s.characters)) {
    chars = s.characters.map((c) => normalizeCharView(c));
  } else if (s.subjects && typeof s.subjects === 'object') {
    chars = Object.entries(s.subjects).map(([name, info]) => normalizeCharView(info, name));
  }

  const foreground = String(s.camera?.foreground || s.foreground || '');
  const angle = String(s.camera?.angle || s.angle || '');
  const colorTemp = String(envObj.color_temp || s.color_temp || '');

  return {
    shot: String(s.camera?.shot || s.shot || ''),
    angle,
    foreground,
    color_temp: colorTemp,
    environment: String(s.environment_zh || envJoined || envObj.place || s.lighting || ''),
    scene_zh: String(s.scene_zh || s.interaction_desc || s.camera?.composition || s.title || s.summary || s.description || ''),
    anchor_quote: String(s.anchor_quote || s.anchorText || ''),
    has4d: Boolean(foreground || colorTemp || chars.some((c) => c.has4d)),
    characters: chars,
  };
}

export function collectReviewEdits(root, origStoryboard, origCharCaptions, origExpandedFrames = []) {
  const origFrames = Array.isArray(origStoryboard?.frames)
    ? origStoryboard.frames
    : (Array.isArray(origStoryboard) ? origStoryboard : (origStoryboard && typeof origStoryboard === 'object' ? [origStoryboard] : []));
  const origFrame = unwrapFirstFrame(origStoryboard);
  const sbFrame = { ...origFrame };

  const shotEl = root.querySelector('[data-cf-sb="shot"]');
  const envEl = root.querySelector('[data-cf-sb="environment"]');
  const fgEl = root.querySelector('[data-cf-sb="foreground"]');
  const ctEl = root.querySelector('[data-cf-sb="color_temp"]');
  const sceneEl = root.querySelector('[data-cf-sb="scene_zh"]');
  if (shotEl) {
    const shotVal = shotEl.value.trim();
    sbFrame.shot = shotVal;
    sbFrame.camera = { ...(origFrame.camera && typeof origFrame.camera === 'object' ? origFrame.camera : {}), shot: shotVal };
  }
  if (fgEl) {
    const fgVal = fgEl.value.trim();
    sbFrame.foreground = fgVal;
    sbFrame.camera = { ...(sbFrame.camera && typeof sbFrame.camera === 'object' ? sbFrame.camera : (origFrame.camera && typeof origFrame.camera === 'object' ? origFrame.camera : {})), foreground: fgVal };
  }
  if (envEl) {
    const envVal = envEl.value.trim();
    sbFrame.environment_zh = envVal;
    sbFrame.environment = {
      ...(origFrame.environment && typeof origFrame.environment === 'object' ? origFrame.environment : {}),
      location: envVal,
    };
  }
  if (ctEl) {
    const ctVal = ctEl.value.trim();
    sbFrame.color_temp = ctVal;
    sbFrame.environment = {
      ...(sbFrame.environment && typeof sbFrame.environment === 'object' ? sbFrame.environment : (origFrame.environment && typeof origFrame.environment === 'object' ? origFrame.environment : {})),
      color_temp: ctVal,
    };
  }
  if (sceneEl) {
    const sceneVal = sceneEl.value.trim();
    sbFrame.scene_zh = sceneVal;
    sbFrame.interaction_desc = sceneVal;
  }

  const charBoxes = root.querySelectorAll('[data-cf-sb-char]');
  if (charBoxes.length) {
    const origChars = extractStoryboardView(origFrame).characters;
    const origSubs = Array.isArray(origFrame.subjects)
      ? origFrame.subjects
      : (Array.isArray(origFrame.characters) ? origFrame.characters : []);
    const updatedChars = Array.from(charBoxes).map((box, idx) => {
      const base = origChars[idx] || { name: `角色${idx + 1}`, gender: 'female', presence_mode: 'featured', position: 'center' };
      const origSub = origSubs[idx] || {};
      const locksEl = box.querySelector('[data-cf-sb-char-field="explicit_locks"]');
      const outfit = box.querySelector('[data-cf-sb-char-field="outfit"]')?.value?.trim() || '';
      const action = box.querySelector('[data-cf-sb-char-field="action"]')?.value?.trim() || '';
      const expression = box.querySelector('[data-cf-sb-char-field="expression"]')?.value?.trim() || '';
      const nextSub = {
        ...origSub,
        name: base.name,
        gender: base.gender || 'female',
        presence_mode: base.presence_mode || 'featured',
        position: base.position || 'center',
        outfit_desc: outfit,
        posture_and_hands: action,
        expression_and_gaze: expression,
        outfit,
        action,
        expression,
        ...(origSub.wardrobe_plan !== undefined || outfit ? { wardrobe_plan: outfit } : {}),
        ...(origSub.kinematic_completion !== undefined || action ? { kinematic_completion: action } : {}),
        ...(origSub.micro_expression !== undefined || expression ? { micro_expression: expression } : {}),
      };
      if (locksEl) {
        const locksRaw = locksEl.value.trim();
        nextSub.explicit_locks = Array.isArray(origSub.explicit_locks)
          ? (locksRaw ? locksRaw.split(/[、,，]+/).map((s) => s.trim()).filter(Boolean) : [])
          : locksRaw;
      }
      return nextSub;
    });
    sbFrame.subjects = updatedChars;
    sbFrame.characters = updatedChars;
  }

  const baseCaption = root.querySelector('[data-cf-pr="baseCaption"]')?.value?.trim() || '';
  const negativePrompt = root.querySelector('[data-cf-pr="negativePrompt"]')?.value?.trim() || '';
  const charCapNodes = root.querySelectorAll('[data-cf-pr-char]');
  const charCaptions = Array.from(charCapNodes).map((node, idx) => {
    const prev = Array.isArray(origCharCaptions) ? (origCharCaptions[idx] || {}) : {};
    const txt = node.querySelector('[data-cf-pr-char-caption]')?.value?.trim() || '';
    return { ...prev, char_caption: txt, prompt: txt };
  });

  if (!sbFrame.frame_id) sbFrame.frame_id = 'f1';
  if (negativePrompt) sbFrame.negative_prompt = negativePrompt;
  const storyboardOut = {
    skipped: false,
    skip_reason: '',
    frames: [sbFrame, ...origFrames.slice(1)],
    ...(negativePrompt ? { negativePrompt } : {}),
  };

  const firstExpandedFrame = {
    frame_id: sbFrame.frame_id || 'f1',
    title: sbFrame.title || '',
    anchor_quote: sbFrame.anchor_quote || '',
    rating: sbFrame.rating || 'S',
    size: sbFrame.size || '832x1216',
    base_caption: baseCaption,
    char_captions: charCaptions,
    characters: charCaptions,
    negative_prompt: negativePrompt,
    negative_extra: negativePrompt,
  };

  const trailingSource = Array.isArray(origExpandedFrames) ? origExpandedFrames.slice(1) : [];
  const trailingExpanded = trailingSource.map((ef, idx) => {
    const obj = (ef && typeof ef === 'object') ? ef : {};
    const sf = origFrames[idx + 1] || {};
    const chars = Array.isArray(obj.char_captions)
      ? obj.char_captions
      : (Array.isArray(obj.characters) ? obj.characters : []);
    const neg = obj.negative_prompt ?? obj.negativePrompt ?? obj.negative_extra ?? negativePrompt;
    return {
      ...obj,
      frame_id: obj.frame_id || sf.frame_id || `f${idx + 2}`,
      title: obj.title || sf.title || '',
      anchor_quote: obj.anchor_quote || sf.anchor_quote || '',
      rating: obj.rating || sf.rating || 'S',
      size: obj.size || sf.size || '832x1216',
      base_caption: obj.base_caption ?? obj.baseCaption ?? obj.positive ?? '',
      char_captions: chars,
      characters: chars,
      negative_prompt: neg,
      negative_extra: obj.negative_extra ?? neg,
    };
  });

  return {
    storyboard: storyboardOut,
    negativePrompt,
    expandedFrames: [firstExpandedFrame, ...trailingExpanded],
  };
}

export function collectDeclarativePortals(mesTextEl) {
  if (!mesTextEl || typeof mesTextEl.querySelectorAll !== 'function') return [];
  const nodes = Array.from(mesTextEl.querySelectorAll('[data-cf-slot], [data-cf-slot-portal]'));
  const results = [];
  let emptyAutoSeq = 0;
  for (const el of nodes) {
    if (!el || typeof el.hasAttribute !== 'function') continue;
    const hasNew = el.hasAttribute('data-cf-slot');
    const rawNew = hasNew ? String(el.getAttribute('data-cf-slot') ?? '').trim() : '';
    const rawLegacy = el.hasAttribute('data-cf-slot-portal') ? String(el.getAttribute('data-cf-slot-portal') ?? '').trim() : '';
    let autoIndex = 1;
    if (hasNew && !rawNew && !rawLegacy) {
      emptyAutoSeq += 1;
      autoIndex = emptyAutoSeq;
    }
    const options = parseDeclarativeSlotOptions(el, { mesTextEl, autoIndex });
    if (options && options.slotGroupId) {
      results.push({ portalEl: el, options });
    }
  }
  return results;
}

export function findSlotPortalEntry(mesTextEl, slotGroupId) {
  const gid = String(slotGroupId || '').trim();
  if (!mesTextEl || !gid) return null;
  const portals = collectDeclarativePortals(mesTextEl);
  return portals.find((entry) => entry.options.slotGroupId === gid) || null;
}

export function findSlotPortal(mesTextEl, slotGroupId) {
  return findSlotPortalEntry(mesTextEl, slotGroupId)?.portalEl || null;
}

export function createFloorCardManager(deps) {
  const {
    getState,
    getPrefs,
    getActiveEngine,
    onTriggerDraw,
    onDrawDeclarativeSlot,
    onCancelJob,
    onRetrySlotError,
    onDismissSlotError,
    onRerollFromStep3,
    onRerollFromStep4,
    onRerollSeed,
    onPatchImage,
    onSetActiveVersion,
    onDeleteVersion,
    onMvuSkippedReconcile,
    onAfterReconcile,
    showToast,
  } = deps;

  const openDrawerKeys = new Set(); // `${mesId}:${swipeId}:${slotGroupId}`
  const openPatchBarKeys = new Set();
  const confirmDeleteMap = new Map(); // drawerKey -> versionId
  const pendingActionLocks = new Map(); // lockKey -> expiresAt
  let lightboxOverlayHost = null;
  let lightboxShadow = null;

  const lightboxState = {
    dialog: null,
    mode: 'slot', // 'slot' | 'gallery'
    mesId: null,
    swipeId: 0,
    slotGroupId: null,
    galleryItem: null,
    selectedVersionId: null,
    confirmDeleteVerId: null,
    compareEnabled: false,
    compareLeftId: null,
    compareRightId: null,
    splitPct: 50,
    toastTimer: null,
    activeToast: null,
    patchDraft: '',
    isDraggingCompare: false,
    pendingDragRerender: false,
    lastRenderedFingerprint: '',
  };

  function runWithActionLock(lockKey, btnEl, fn, cooldownMs = 900) {
    const now = Date.now();
    const until = pendingActionLocks.get(lockKey) || 0;
    if (until > now) return null;
    if (btnEl && btnEl.disabled) return null;
    pendingActionLocks.set(lockKey, now + Math.max(cooldownMs, 400));
    if (btnEl) btnEl.disabled = true;

    let releaseTimer = setTimeout(() => {
      releaseTimer = null;
      if (pendingActionLocks.get(lockKey) <= Date.now()) {
        pendingActionLocks.delete(lockKey);
      }
      if (btnEl && btnEl.isConnected) btnEl.disabled = false;
    }, cooldownMs);

    try {
      const ret = fn();
      if (ret && typeof ret.then === 'function') {
        return ret.finally(() => {
          if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
          pendingActionLocks.delete(lockKey);
          if (btnEl && btnEl.isConnected) btnEl.disabled = false;
        });
      }
      return ret;
    } catch (err) {
      if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
      pendingActionLocks.delete(lockKey);
      if (btnEl && btnEl.isConnected) btnEl.disabled = false;
      throw err;
    }
  }

  function hasRunningJobForSlot(mesId, swipeId, slotGroupId) {
    const jobs = getState()?.activeJobs;
    if (!jobs) return false;
    const targetSlot = String(slotGroupId || '').trim();
    for (const j of jobs.values()) {
      if (!j || j.status !== 'running') continue;
      if (Number(j.mesId) === Number(mesId) && Number(j.swipeId) === Number(swipeId)) {
        if (slotMatchesGroupId({ slotGroupId: j.slotGroupId || '' }, targetSlot)) {
          return true;
        }
      }
    }
    return false;
  }

  function currentThemeAttr() {
    return resolveEffectiveTheme(getPrefs().themeMode || 'auto');
  }

  function ensureOverlayShadow() {
    if (lightboxShadow && lightboxOverlayHost?.isConnected) {
      applyAtomicTheme(currentThemeAttr(), [lightboxOverlayHost]);
      return lightboxShadow;
    }
    const host = document.createElement('div');
    host.id = 'cf-lightbox-overlay-host';
    host.setAttribute('data-theme', currentThemeAttr());
    const shadow = host.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = OVERLAY_SHADOW_CSS;
    shadow.appendChild(styleEl);
    document.body.appendChild(host);
    lightboxOverlayHost = host;
    lightboxShadow = shadow;
    return shadow;
  }

  function clearLightboxToast() {
    if (lightboxState.toastTimer) {
      clearTimeout(lightboxState.toastTimer);
      lightboxState.toastTimer = null;
    }
    lightboxState.activeToast = null;
    const toastEl = lightboxState.dialog?.querySelector('[data-cf-lb-toast]');
    if (toastEl) {
      toastEl.className = 'cf-inline-toast';
      toastEl.textContent = '';
      toastEl.hidden = true;
    }
  }

  function applyLightboxToastDom(toastEl, message, kind, remainMs) {
    if (!toastEl) return;
    if (lightboxState.toastTimer) {
      clearTimeout(lightboxState.toastTimer);
      lightboxState.toastTimer = null;
    }
    toastEl.className = `cf-inline-toast${kind === 'ok' ? ' is-ok' : kind === 'err' ? ' is-err' : kind === 'warn' ? ' is-warn' : ''}`;
    toastEl.textContent = String(message || '');
    toastEl.hidden = false;
    lightboxState.toastTimer = setTimeout(() => {
      lightboxState.toastTimer = null;
      lightboxState.activeToast = null;
      toastEl.hidden = true;
    }, Math.max(200, remainMs));
  }

  function showLightboxToast(message, kind = 'info') {
    const dialog = lightboxState.dialog;
    const text = String(message || '');
    if (dialog?.open) {
      const toastEl = dialog.querySelector('[data-cf-lb-toast]');
      if (toastEl) {
        const duration = 2800;
        lightboxState.activeToast = { message: text, kind, expiresAt: Date.now() + duration };
        applyLightboxToastDom(toastEl, text, kind, duration);
        return;
      }
    }
    showToast?.(text, kind);
  }

  function createShadowHost(kind, mesId, swipeId, slotId) {
    const host = document.createElement('div');
    host.className = 'cf-illust-host';
    host.dataset.cfKind = kind;
    host.dataset.cfMesId = String(mesId);
    host.dataset.cfSwipeId = String(swipeId);
    host.dataset.cfSlotId = String(slotId);
    host.setAttribute('data-theme', currentThemeAttr());
    const shadow = host.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = CARD_SHADOW_CSS;
    shadow.appendChild(styleEl);
    const root = document.createElement('div');
    root.className = 'cf-card-mount';
    shadow.appendChild(root);
    return host;
  }

  function buildReviewDrawerHtml({ slotGroupId, storyboardRaw, baseCaption, charCaptions, negativePrompt, canStep3 = true }) {
    const sb = extractStoryboardView(storyboardRaw);
    const origFramesCount = Array.isArray(storyboardRaw?.frames)
      ? storyboardRaw.frames.length
      : (Array.isArray(storyboardRaw) ? storyboardRaw.length : 1);
    const engine = getActiveEngine();
    const chars = Array.isArray(charCaptions) ? charCaptions : [];
    const sdxlPreview = engine === 'comfyui'
      ? previewSdxlPromptFromTracks(baseCaption, chars)
      : '';
    const safeSlotId = escapeHtml(slotGroupId);

    return `
      <div class="cf-drawer" data-cf-drawer="${safeSlotId}">
        <div class="cf-subzone cf-stack--sm">
          <div class="cf-drawer-head">
            <div class="cf-cluster">
              <h3 class="cf-drawer-title">中文分镜</h3>
              ${origFramesCount > 1 ? `<span class="cf-badge cf-num">共 ${origFramesCount} 帧（编辑第 1 帧，其余保留）</span>` : ''}
            </div>
            ${canStep3 ? `<button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-act="rerun-step34">
              ${svgIcon('wand', { size: 13 })}<span>按分镜重跑 ③+④</span>
            </button>` : ''}
          </div>
          <div class="cf-grid-2">
            <div class="cf-field">
              <label class="cf-label" for="cf-sb-shot-${safeSlotId}">景别与机位</label>
              <select id="cf-sb-shot-${safeSlotId}" class="cf-select" data-cf-sb="shot">
                ${SHOT_PRESETS.map((p) => `<option value="${escapeHtml(p.value)}" ${sb.shot === p.value ? 'selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}
                ${sb.shot && !SHOT_PRESETS.some((p) => p.value === sb.shot) ? `<option value="${escapeHtml(sb.shot)}" selected>${escapeHtml(sb.shot)}</option>` : ''}
              </select>
            </div>
            <div class="cf-field">
              <label class="cf-label" for="cf-sb-env-${safeSlotId}">环境与光影</label>
              <input id="cf-sb-env-${safeSlotId}" class="cf-input" type="text" data-cf-sb="environment" value="${escapeHtml(sb.environment)}" />
            </div>
          </div>
          ${(sb.foreground || sb.color_temp) ? `
            <div class="cf-grid-2">
              ${sb.foreground ? `
                <div class="cf-field">
                  <label class="cf-label" for="cf-sb-fg-${safeSlotId}">前景层次</label>
                  <input id="cf-sb-fg-${safeSlotId}" class="cf-input" type="text" data-cf-sb="foreground" value="${escapeHtml(sb.foreground)}" />
                </div>` : ''}
              ${sb.color_temp ? `
                <div class="cf-field">
                  <label class="cf-label" for="cf-sb-ct-${safeSlotId}">色温基调</label>
                  <input id="cf-sb-ct-${safeSlotId}" class="cf-input" type="text" data-cf-sb="color_temp" value="${escapeHtml(sb.color_temp)}" />
                </div>` : ''}
            </div>` : ''}
          <div class="cf-field">
            <label class="cf-label" for="cf-sb-scene-${safeSlotId}">画面主体描述</label>
            <textarea id="cf-sb-scene-${safeSlotId}" class="cf-textarea cf-textarea--sm" data-cf-sb="scene_zh">${escapeHtml(sb.scene_zh)}</textarea>
          </div>
          ${sb.characters.length ? `<div class="cf-grid-2">${sb.characters.map((ch, idx) => `
            <div class="cf-subzone cf-stack--xs" data-cf-sb-char="${idx}">
              <span class="cf-label">${escapeHtml(ch.name)}</span>
              ${ch.explicit_locks ? `<input class="cf-input" type="text" data-cf-sb-char-field="explicit_locks" value="${escapeHtml(ch.explicit_locks)}" aria-label="${escapeHtml(ch.name)} 原文锁定细节" placeholder="原文锁定细节" />` : ''}
              <input class="cf-input" type="text" data-cf-sb-char-field="outfit" value="${escapeHtml(ch.outfit)}" aria-label="${escapeHtml(ch.name)} 衣着" placeholder="${ch.wardrobe_plan ? '衣着规划' : '衣着穿搭'}" />
              <input class="cf-input" type="text" data-cf-sb-char-field="action" value="${escapeHtml(ch.action)}" aria-label="${escapeHtml(ch.name)} 动作姿态" placeholder="${ch.kinematic_completion ? '动态补全' : '动作姿态'}" />
              <input class="cf-input" type="text" data-cf-sb-char-field="expression" value="${escapeHtml(ch.expression)}" aria-label="${escapeHtml(ch.name)} 神态表情" placeholder="${ch.micro_expression ? '微表情与视线' : '神态表情'}" />
            </div>`).join('')}</div>` : ''}
        </div>

        <div class="cf-divider" aria-hidden="true"></div>

        <div class="cf-subzone cf-stack--sm">
          <div class="cf-drawer-head">
            <h3 class="cf-drawer-title">双轨英文提示词</h3>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-act="rerun-step4">
              ${svgIcon('play', { size: 13 })}<span>按提示词直出 ④</span>
            </button>
          </div>
          <div class="cf-field">
            <label class="cf-label" for="cf-pr-base-${safeSlotId}">全局构图与环境轨</label>
            <textarea id="cf-pr-base-${safeSlotId}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-pr="baseCaption" autocorrect="off" autocapitalize="none" spellcheck="false">${escapeHtml(baseCaption || '')}</textarea>
          </div>
          ${chars.map((cc, idx) => {
            const c0 = Array.isArray(cc?.centers) && cc.centers[0] ? cc.centers[0] : null;
            const coordText = c0
              ? `坐标 (${escapeHtml(sanitizeCenterCoord(c0.x, 0.5).toFixed(2))}, ${escapeHtml(sanitizeCenterCoord(c0.y, 0.5).toFixed(2))})`
              : '自动构图';
            return `
            <div class="cf-field" data-cf-pr-char="${idx}">
              <div class="cf-cluster cf-cluster--between">
                <label class="cf-label" for="cf-pr-char-${safeSlotId}-${idx}">角色分区 #${idx + 1}</label>
                <span class="cf-meta cf-num">${coordText}</span>
              </div>
              <textarea id="cf-pr-char-${safeSlotId}-${idx}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-pr-char-caption autocorrect="off" autocapitalize="none" spellcheck="false">${escapeHtml(cc?.char_caption || cc?.caption || cc?.prompt || '')}</textarea>
            </div>`;
          }).join('')}
          <div class="cf-field">
            <label class="cf-label" for="cf-pr-neg-${safeSlotId}">负面排除词</label>
            <textarea id="cf-pr-neg-${safeSlotId}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-pr="negativePrompt" autocorrect="off" autocapitalize="none" spellcheck="false">${escapeHtml(negativePrompt || '')}</textarea>
          </div>
          ${engine === 'comfyui' ? `
            <div class="cf-field">
              <span class="cf-label">ComfyUI / SDXL 实时转译预览</span>
              <pre class="cf-mono-pre" data-cf-sdxl-preview>${escapeHtml(sdxlPreview)}</pre>
            </div>` : ''}
        </div>
      </div>
    `;
  }

  function wireReviewDrawerEvents(root, { mesId, swipeId, slotGroupId, storyboardRaw, charCaptions, origExpandedFrames = [], jobId }) {
    const previewEl = root.querySelector('[data-cf-sdxl-preview]');
    if (previewEl) {
      const updatePreview = () => {
        const edited = collectReviewEdits(root, storyboardRaw, charCaptions, origExpandedFrames);
        const f = edited.expandedFrames[0];
        previewEl.textContent = previewSdxlPromptFromTracks(f.base_caption, f.char_captions);
      };
      root.querySelectorAll('[data-cf-pr], [data-cf-pr-char-caption]').forEach((el) => {
        el.addEventListener('input', updatePreview);
      });
    }

    const step3Btn = root.querySelector('[data-cf-act="rerun-step34"]');
    step3Btn?.addEventListener('click', () => {
      runWithActionLock(`step34:${mesId}:${swipeId}:${slotGroupId}`, step3Btn, () => {
        const edited = collectReviewEdits(root, storyboardRaw, charCaptions, origExpandedFrames);
        return onRerollFromStep3?.({
          mesId,
          swipeId,
          slotGroupId,
          jobId,
          storyboard: edited.storyboard,
          negativePrompt: edited.negativePrompt,
          expandedFrames: edited.expandedFrames,
        });
      });
    });

    const step4Btn = root.querySelector('[data-cf-act="rerun-step4"]');
    step4Btn?.addEventListener('click', () => {
      const edited = collectReviewEdits(root, storyboardRaw, charCaptions, origExpandedFrames);
      if (!edited.expandedFrames?.[0]?.base_caption && !(edited.expandedFrames?.[0]?.char_captions || []).some((c) => c.char_caption)) {
        showToast?.('当前尚无英文提示词，请先填写或点击「按分镜重跑 ③+④」', 'err');
        return;
      }
      runWithActionLock(`step4:${mesId}:${swipeId}:${slotGroupId}`, step4Btn, () => onRerollFromStep4?.({
        mesId,
        swipeId,
        slotGroupId,
        jobId,
        storyboard: edited.storyboard,
        expandedFrames: edited.expandedFrames,
      }));
    });
  }

  function formatSlotJobStepLabel(job) {
    if (!job) return '正在准备绘幕...';
    if (job.status === 'paused_step2') return '已完成分镜，等待审片确认';
    if (job.status === 'paused_step3') return '已完成词条扩充，等待审片确认';
    const rawMsg = String(job.message || '').replace(/^[\u2300-\u27BF\u{1F300}-\u{1FAFF}\uFE0F\u200D\s]+/u, '').trim();
    if (rawMsg) return rawMsg;
    const stepMap = {
      0: '等待变量解析...',
      1: '① 认卡挂书...',
      2: '② 撰写分镜...',
      3: '③ 扩充词条...',
      4: '④ 出图中...',
    };
    return stepMap[Number(job.step) || 1] || '正在生成插图...';
  }

  function renderSlotHost(host, mesId, swipeId, slot, renderOpts = {}) {
    applyAtomicTheme(currentThemeAttr(), [host]);
    const root = host.shadowRoot.querySelector('.cf-card-mount');
    const { versions, activeIdx, activeVer } = resolveSlotVersions(slot);
    if (!activeVer) {
      root.innerHTML = '';
      if (host.isConnected) host.remove();
      return;
    }

    const uiMode = host.dataset.cfVariant === 'embedded'
      ? (renderOpts.uiMode || host.dataset.cfUi || 'full')
      : 'full';
    const runningJob = renderOpts.runningJob || null;
    const drawerKey = `${mesId}:${swipeId}:${slot.slotGroupId}`;
    const isDrawerOpen = openDrawerKeys.has(drawerKey);
    const isPatchOpen = openPatchBarKeys.has(drawerKey);
    const isConfirmDel = confirmDeleteMap.get(drawerKey) === activeVer.id;
    const isLegacy = slot.legacySource === 'legacy_fd';
    const engineLabel = activeVer.engine === 'comfyui' ? 'ComfyUI' : 'NovelAI';
    const safeImg = safeImageUrl(activeVer.imageUrl);

    const topBadgesHtml = (isLegacy || runningJob)
      ? `<div class="cf-media-top-badges">
          ${isLegacy ? '<span class="cf-glass-pill">历史存档</span>' : ''}
          ${runningJob ? `<span class="cf-glass-pill"><span class="cf-dot is-accent" aria-hidden="true"></span><span>${escapeHtml(formatSlotJobStepLabel(runningJob))}</span></span>` : ''}
        </div>`
      : '';

    const compactToolsHtml = uiMode === 'compact'
      ? `<div class="cf-compact-tools">
          ${versions.length > 1 ? `
            <div class="cf-compact-ver">
              <button type="button" class="cf-compact-btn" data-cf-act="prev-ver" aria-label="上一版本" title="上一版本">
                ${svgIcon('chevronLeft', { size: 13 })}
              </button>
              <span class="cf-compact-ver-txt cf-num">${activeIdx + 1}/${versions.length}</span>
              <button type="button" class="cf-compact-btn" data-cf-act="next-ver" aria-label="下一版本" title="下一版本">
                ${svgIcon('chevronRight', { size: 13 })}
              </button>
            </div>` : ''}
          <button type="button" class="cf-compact-btn" data-cf-act="toggle-patch" aria-expanded="${isPatchOpen}" aria-pressed="${isPatchOpen}" aria-label="微调改图" title="微调改图">
            ${svgIcon('wand', { size: 13 })}
          </button>
          <button type="button" class="cf-compact-btn" data-cf-act="reroll-seed" aria-label="换 Seed 重绘" title="换种重绘（不消耗大模型）">
            ${svgIcon('refresh', { size: 13 })}
          </button>
          <button type="button" class="cf-compact-btn" data-cf-act="zoom" aria-label="全屏灯箱" title="全屏放大与版本对比">
            ${svgIcon('maximize', { size: 13 })}
          </button>
        </div>`
      : '';

    const patchDrawerHtml = (uiMode !== 'frameless' && isPatchOpen)
      ? `<div class="cf-drawer" data-cf-patch-bar>
          <div class="cf-subzone cf-stack--sm">
            <div class="cf-cluster cf-cluster--chips">
              ${QUICK_PATCH_CHIPS.map((c) => `<button type="button" class="cf-chip" data-cf-chip="${escapeHtml(c.text)}"><span>${escapeHtml(c.label)}</span></button>`).join('')}
            </div>
            <div class="cf-inline">
              <label class="cf-sr-only" for="cf-inline-patch-${escapeHtml(slot.slotGroupId)}">输入画面微调要求</label>
              <input id="cf-inline-patch-${escapeHtml(slot.slotGroupId)}" class="cf-input cf-grow" type="text" data-cf-patch-input placeholder="描述微调要求，例如：推近半身特写、改为黄昏暖逆光" />
              <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-act="submit-patch">
                ${svgIcon('send', { size: 13 })}<span>微调</span>
              </button>
            </div>
          </div>
        </div>`
      : '';

    const fullBarAndDrawersHtml = uiMode === 'full'
      ? `
        <div class="cf-card-bar">
          <div class="cf-cluster">
            ${versions.length > 1 ? `
              <div class="cf-ver-pager">
                <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-act="prev-ver" aria-label="上一版本" title="上一版本">
                  ${svgIcon('chevronLeft', { size: 13 })}
                </button>
                <span class="cf-ver-pager-txt cf-num">${activeIdx + 1}/${versions.length}</span>
                <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-act="next-ver" aria-label="下一版本" title="下一版本">
                  ${svgIcon('chevronRight', { size: 13 })}
                </button>
              </div>` : ''}
            <span class="cf-badge">${escapeHtml(engineLabel)}</span>
            ${activeVer.seed ? `<span class="cf-meta cf-num">#${escapeHtml(activeVer.seed)}</span>` : ''}
          </div>

          <div class="cf-cluster">
            <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-act="toggle-patch" aria-expanded="${isPatchOpen}" aria-pressed="${isPatchOpen}" aria-label="微调改图" title="微调改图">
              ${svgIcon('wand', { size: 14 })}
            </button>
            <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-act="toggle-drawer" aria-expanded="${isDrawerOpen}" aria-pressed="${isDrawerOpen}" aria-label="审片与单步重跑" title="分镜 / 提示词审片抽屉">
              ${svgIcon('sliders', { size: 14 })}
            </button>
            <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-act="reroll-seed" aria-label="换 Seed 重绘" title="换种重绘（不消耗大模型）">
              ${svgIcon('refresh', { size: 14 })}
            </button>
            <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-act="zoom" aria-label="全屏对比灯箱" title="全屏放大与版本对比">
              ${svgIcon('maximize', { size: 14 })}
            </button>
            ${!isLegacy ? `<button type="button" class="cf-icon-btn cf-icon-btn--sm is-danger" data-cf-act="ask-del-ver" aria-expanded="${isConfirmDel}" aria-pressed="${isConfirmDel}" aria-label="删除当前版本" title="删除当前版本">
              ${svgIcon('trash', { size: 14 })}
            </button>` : ''}
          </div>
        </div>

        ${(!isLegacy && isConfirmDel) ? `
          <div class="cf-drawer">
            <div class="cf-confirm-bar" role="alert">
              <span class="cf-confirm-msg">确认删除${versions.length > 1 ? `当前版本（${activeIdx + 1}/${versions.length}）` : '此插图（删除后将移除画框）'}？</span>
              <div class="cf-cluster">
                <button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-act="confirm-del-ver">
                  ${svgIcon('trash', { size: 13 })}<span>确认删除</span>
                </button>
                <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-act="cancel-del-ver">取消</button>
              </div>
            </div>
          </div>` : ''}

        ${patchDrawerHtml}

        ${isDrawerOpen ? buildReviewDrawerHtml({
          slotGroupId: slot.slotGroupId,
          storyboardRaw: activeVer.storyboard,
          baseCaption: activeVer.baseCaption,
          charCaptions: activeVer.charCaptions,
          negativePrompt: activeVer.negativePrompt,
          canStep3: true,
        }) : ''}`
      : patchDrawerHtml;

    root.innerHTML = `
      <article class="cf-card" aria-label="绘幕插图画框">
        <div class="cf-media-wrap" data-cf-act="zoom-media" role="button" tabindex="0" aria-label="点击打开全屏对比灯箱">
          <img class="cf-media-img" src="${escapeHtml(safeImg)}" alt="剧情插图" loading="lazy"${safeImg ? '' : ' hidden'} />
          <div class="cf-media-fallback" data-cf-media-fallback${safeImg ? ' hidden' : ''}>
            ${svgIcon('alert', { size: 22 })}
            <div class="cf-media-fallback-title">图片文件已缺失或已被清理</div>
            <div class="cf-meta">可重绘本帧或移除此失效版本</div>
            <div class="cf-cluster">
              <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-act="reroll-broken">
                ${svgIcon('refresh', { size: 13 })}<span>重绘本帧</span>
              </button>
              ${!isLegacy ? `<button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-act="remove-broken-ver">
                ${svgIcon('trash', { size: 13 })}<span>移除失效版本</span>
              </button>` : ''}
            </div>
          </div>
          ${topBadgesHtml}
          ${compactToolsHtml}
        </div>
        ${fullBarAndDrawersHtml}
      </article>
    `;

    const mediaImg = root.querySelector('.cf-media-img');
    const mediaFallback = root.querySelector('[data-cf-media-fallback]');
    if (mediaImg) {
      mediaImg.addEventListener('error', () => {
        mediaImg.hidden = true;
        if (mediaFallback) mediaFallback.hidden = false;
      });
    }

    const zoomMediaEl = root.querySelector('[data-cf-act="zoom-media"]');
    const openZoom = () => openLightboxForSlot({ mesId, swipeId, slotGroupId: slot.slotGroupId, versionId: activeVer.id });
    zoomMediaEl?.addEventListener('click', (e) => {
      if (e.target?.closest?.('[data-cf-media-fallback], button, .cf-compact-tools')) return;
      openZoom();
    });
    zoomMediaEl?.addEventListener('keydown', (e) => {
      if (e.target?.closest?.('[data-cf-media-fallback], button, .cf-compact-tools')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openZoom();
      }
    });
    root.querySelector('[data-cf-act="zoom"]')?.addEventListener('click', openZoom);

    const triggerSeedReroll = (btnEl) => {
      if (hasRunningJobForSlot(mesId, swipeId, slot.slotGroupId)) {
        showToast?.('当前画框已有任务正在生成，请稍候', 'warn');
        return;
      }
      runWithActionLock(`seed:${mesId}:${swipeId}:${slot.slotGroupId}`, btnEl, () => (
        onRerollSeed?.({ mesId, swipeId, slotGroupId: slot.slotGroupId, version: activeVer })
      ));
    };

    const rerollBtn = root.querySelector('[data-cf-act="reroll-seed"]');
    rerollBtn?.addEventListener('click', () => triggerSeedReroll(rerollBtn));

    const rerollBrokenBtn = root.querySelector('[data-cf-act="reroll-broken"]');
    rerollBrokenBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerSeedReroll(rerollBrokenBtn);
    });

    const removeBrokenBtn = root.querySelector('[data-cf-act="remove-broken-ver"]');
    removeBrokenBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      confirmDeleteMap.delete(drawerKey);
      runWithActionLock(`del:${mesId}:${swipeId}:${slot.slotGroupId}:${activeVer.id}`, removeBrokenBtn, () => (
        onDeleteVersion?.(mesId, swipeId, slot.slotGroupId, activeVer.id)
      ));
    });

    const rerenderSelf = () => {
      host.dataset.cfRenderSig = computeSlotRenderSig(slot, mesId, swipeId, uiMode, runningJob);
      renderSlotHost(host, mesId, swipeId, slot, renderOpts);
    };

    root.querySelector('[data-cf-act="toggle-patch"]')?.addEventListener('click', () => {
      if (openPatchBarKeys.has(drawerKey)) openPatchBarKeys.delete(drawerKey);
      else openPatchBarKeys.add(drawerKey);
      rerenderSelf();
    });

    root.querySelector('[data-cf-act="toggle-drawer"]')?.addEventListener('click', () => {
      if (openDrawerKeys.has(drawerKey)) openDrawerKeys.delete(drawerKey);
      else openDrawerKeys.add(drawerKey);
      rerenderSelf();
    });

    root.querySelector('[data-cf-act="prev-ver"]')?.addEventListener('click', () => {
      confirmDeleteMap.delete(drawerKey);
      const prevIdx = (activeIdx - 1 + versions.length) % versions.length;
      onSetActiveVersion?.(mesId, swipeId, slot.slotGroupId, versions[prevIdx].id, isLegacy);
    });

    root.querySelector('[data-cf-act="next-ver"]')?.addEventListener('click', () => {
      confirmDeleteMap.delete(drawerKey);
      const nextIdx = (activeIdx + 1) % versions.length;
      onSetActiveVersion?.(mesId, swipeId, slot.slotGroupId, versions[nextIdx].id, isLegacy);
    });

    root.querySelector('[data-cf-act="ask-del-ver"]')?.addEventListener('click', () => {
      if (confirmDeleteMap.get(drawerKey) === activeVer.id) confirmDeleteMap.delete(drawerKey);
      else confirmDeleteMap.set(drawerKey, activeVer.id);
      rerenderSelf();
    });

    root.querySelector('[data-cf-act="cancel-del-ver"]')?.addEventListener('click', () => {
      confirmDeleteMap.delete(drawerKey);
      rerenderSelf();
    });

    const confirmDelBtn = root.querySelector('[data-cf-act="confirm-del-ver"]');
    confirmDelBtn?.addEventListener('click', () => {
      confirmDeleteMap.delete(drawerKey);
      runWithActionLock(`del:${mesId}:${swipeId}:${slot.slotGroupId}:${activeVer.id}`, confirmDelBtn, () => (
        onDeleteVersion?.(mesId, swipeId, slot.slotGroupId, activeVer.id)
      ));
    });

    if (uiMode !== 'frameless' && isPatchOpen) {
      const inp = root.querySelector('[data-cf-patch-input]');
      const submitBtn = root.querySelector('[data-cf-act="submit-patch"]');
      root.querySelectorAll('[data-cf-chip]').forEach((chip) => {
        chip.addEventListener('click', () => {
          if (!inp) return;
          const cur = inp.value.trim();
          const add = chip.dataset.cfChip || '';
          inp.value = cur ? `${cur}；${add}` : add;
          inp.focus();
        });
      });
      const submitPatch = () => {
        if (hasRunningJobForSlot(mesId, swipeId, slot.slotGroupId)) {
          showToast?.('当前画框已有任务正在生成，请稍候', 'warn');
          return;
        }
        const instruction = inp?.value?.trim() || '';
        if (!instruction) {
          showToast?.('请先输入或点选微调要求', 'err');
          inp?.focus();
          return;
        }
        const dispatched = runWithActionLock(`patch:${mesId}:${swipeId}:${slot.slotGroupId}`, submitBtn, () => {
          openPatchBarKeys.delete(drawerKey);
          rerenderSelf();
          return onPatchImage?.({
            mesId,
            swipeId,
            slotGroupId: slot.slotGroupId,
            version: activeVer,
            instruction,
          });
        });
        if (dispatched === null) return;
      };
      submitBtn?.addEventListener('click', submitPatch);
      inp?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          submitPatch();
        }
      });
    }

    if (uiMode === 'full' && isDrawerOpen) {
      wireReviewDrawerEvents(root, {
        mesId,
        swipeId,
        slotGroupId: slot.slotGroupId,
        storyboardRaw: activeVer.storyboard,
        charCaptions: activeVer.charCaptions,
        origExpandedFrames: [activeVer.rawData || activeVer],
      });
    }
  }

  function ensureMessageActionButton(mesEl, hasBusyJob) {
    const btnBar = mesEl.querySelector('.mes_buttons');
    if (!btnBar) return;
    let btn = btnBar.querySelector('.cf-mes-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mes_button cf-mes-btn';
      btn.title = '绘幕 · 为此楼层配图';
      btn.setAttribute('aria-label', '绘幕配图');
      btn.innerHTML = svgIcon('brush', { size: 14 });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const targetMesId = Number(mesEl.getAttribute('mesid'));
        if (Number.isNaN(targetMesId)) return;
        runWithActionLock(`mes_draw:${targetMesId}`, btn, () => onTriggerDraw?.({ mesId: targetMesId }), 1000);
      });
      const editBtn = btnBar.querySelector('.mes_edit');
      if (editBtn) btnBar.insertBefore(btn, editBtn);
      else btnBar.appendChild(btn);
    }
    btn.classList.toggle('is-busy', Boolean(hasBusyJob));
  }

  function computeSlotRenderSig(slot, mesId, swipeId, uiMode = 'full', runningJob = null) {
    const drawerKey = `${mesId}:${swipeId}:${slot.slotGroupId}`;
    const { versions, activeVer } = resolveSlotVersions(slot);
    const verSig = versions.map((v) => `${v.id || ''}:${v.imageUrl || ''}:${v.seed ?? ''}`).join('|');
    const jobSig = runningJob ? `${runningJob.jobId}:${runningJob.step}:${runningJob.status}:${runningJob.message || ''}` : '';
    return [
      slot.slotGroupId,
      uiMode,
      slot.activeVersionId || '',
      activeVer?.id || '',
      activeVer?.imageUrl || '',
      slot.legacySource || '',
      openDrawerKeys.has(drawerKey) ? 'D1' : 'D0',
      openPatchBarKeys.has(drawerKey) ? 'P1' : 'P0',
      confirmDeleteMap.get(drawerKey) || '',
      jobSig,
      verSig,
    ].join('::');
  }

  const portalFallbackBackupMap = new WeakMap();

  function isPortalFallbackCandidateImg(el) {
    if (!el || String(el.tagName || '').toUpperCase() !== 'IMG') return false;
    if (el.classList?.contains('cf-illust-host')) return false;
    if (el.getAttribute?.('data-cf-portal-keep') != null || el.getAttribute?.('data-cf-decorative') != null) {
      return false;
    }
    if (el.getAttribute?.('data-cf-portal-fallback') != null) return true;
    const cls = String(el.className || '');
    if (/\b(?:decor|decorative|portal-frame|portal-bg|portal-skin|skin|border)\b/i.test(cls)) {
      return false;
    }
    return true;
  }

  function hasPortalDirectFallbackImage(portalEl) {
    if (!portalEl) return false;
    const directChildren = Array.isArray(portalEl.children) || portalEl.children?.[Symbol.iterator]
      ? Array.from(portalEl.children)
      : [];
    const candidates = directChildren.length > 0
      ? directChildren
      : Array.from(portalEl.querySelectorAll?.(':scope > img') || []);
    return candidates.some((el) => isPortalFallbackCandidateImg(el));
  }

  function isHostOwnedByPortal(hostEl, portalEl) {
    if (!hostEl || !portalEl) return false;
    if (typeof hostEl.closest === 'function') {
      return hostEl.closest('[data-cf-slot], [data-cf-slot-portal]') === portalEl;
    }
    let cur = hostEl.parentElement;
    while (cur) {
      if (cur.getAttribute?.('data-cf-slot') != null || cur.getAttribute?.('data-cf-slot-portal') != null) {
        return cur === portalEl;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function cleanupPortalFallbackImages(portalEl) {
    if (!portalEl) return;
    const directChildren = Array.isArray(portalEl.children) || portalEl.children?.[Symbol.iterator]
      ? Array.from(portalEl.children)
      : [];
    const candidates = directChildren.length > 0
      ? directChildren
      : Array.from(portalEl.querySelectorAll?.(':scope > img') || []);
    const fallbackImgs = candidates.filter((el) => isPortalFallbackCandidateImg(el));
    if (fallbackImgs.length > 0) {
      const fallbackSet = new Set(fallbackImgs);
      const items = fallbackImgs.map((imgEl) => {
        const idx = directChildren.indexOf(imgEl);
        let nextNonFallback = null;
        if (idx >= 0) {
          for (let j = idx + 1; j < directChildren.length; j += 1) {
            const sib = directChildren[j];
            if (sib && !fallbackSet.has(sib) && !sib.classList?.contains('cf-illust-host')) {
              nextNonFallback = sib;
              break;
            }
          }
        }
        return { node: imgEl, index: idx >= 0 ? idx : 0, nextSibling: nextNonFallback };
      });
      const preservedSiblings = directChildren.filter(
        (el) => el && !fallbackSet.has(el) && !el.classList?.contains('cf-illust-host'),
      );
      portalFallbackBackupMap.set(portalEl, { items, preservedSiblings });
      for (const imgEl of fallbackImgs) {
        imgEl.remove();
      }
    }
  }

  function restorePortalFallbackImages(portalEl) {
    if (!portalEl) return;
    const backup = portalFallbackBackupMap.get(portalEl);
    const items = Array.isArray(backup?.items) ? backup.items : [];
    if (items.length === 0) return;
    const directChildren = Array.isArray(portalEl.children) || portalEl.children?.[Symbol.iterator]
      ? Array.from(portalEl.children)
      : [];
    const hasDirectImg = directChildren.some(
      (el) => isPortalFallbackCandidateImg(el),
    );
    if (hasDirectImg) {
      // 宿主已放入新的直接 <img>，放弃并清理旧一代备份
      portalFallbackBackupMap.delete(portalEl);
      return;
    }
    const preserved = Array.isArray(backup?.preservedSiblings) ? backup.preservedSiblings : [];
    const wasRewrittenInPlace = preserved.length > 0
      && preserved.every((sib) => sib && sib.parentElement !== portalEl);
    if (wasRewrittenInPlace || portalEl.querySelector?.('picture, svg')) {
      // Portal 节点被外部就地重写了 innerHTML，丢弃陈旧备份防旧节点回填
      portalFallbackBackupMap.delete(portalEl);
      return;
    }
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const entry = items[i];
      const imgEl = entry?.node;
      if (!imgEl) continue;
      let refNode = null;
      if (entry.nextSibling && entry.nextSibling.parentElement === portalEl) {
        refNode = entry.nextSibling;
      } else {
        const curKids = Array.isArray(portalEl.children) || portalEl.children?.[Symbol.iterator]
          ? Array.from(portalEl.children)
          : [];
        if (entry.index >= 0 && entry.index < curKids.length) {
          refNode = curKids[entry.index];
        }
      }
      if (typeof portalEl.insertBefore === 'function') {
        portalEl.insertBefore(imgEl, refNode);
      } else {
        portalEl.appendChild(imgEl);
      }
    }
    portalFallbackBackupMap.delete(portalEl);
  }

  function renderPortalStateHost(host, mesId, swipeId, portalEl, slotOpts, stateInfo) {
    applyAtomicTheme(currentThemeAttr(), [host]);
    const root = host.shadowRoot.querySelector('.cf-card-mount');
    const kind = stateInfo.kind; // 'running' | 'error' | 'empty' | 'empty-fallback'
    host.dataset.cfVariant = 'embedded';
    host.dataset.cfUi = slotOpts.uiMode || 'compact';
    host.dataset.cfState = kind;
    host.dataset.cfMountMode = 'portal';

    const aspectStyle = slotOpts.ratioPreset?.aspectCss
      ? ` style="--cf-slot-aspect:${escapeHtml(slotOpts.ratioPreset.aspectCss)}"`
      : '';

    if (kind === 'running') {
      const stepLabel = formatSlotJobStepLabel(stateInfo.job);
      const isPaused = Boolean(stateInfo.job?.status?.startsWith?.('paused'));
      root.innerHTML = `
        <p class="cf-sr-only" role="status">${escapeHtml(stepLabel)}</p>
        <div class="cf-slot-skel" aria-busy="true"${aspectStyle}>
          <div class="cf-slot-skel-bars" aria-hidden="true">
            <div class="cf-slot-skel-bar is-w85"></div>
            <div class="cf-slot-skel-bar is-w62"></div>
            <div class="cf-slot-skel-bar is-w40"></div>
          </div>
          <div class="cf-slot-skel-foot">
            <span class="cf-slot-skel-status">
              <span class="cf-dot ${isPaused ? 'is-warn' : 'is-accent'}" aria-hidden="true"></span>
              <span class="cf-truncate">${escapeHtml(stepLabel)}</span>
            </span>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-act="cancel-slot-job">
              ${svgIcon('close', { size: 12 })}<span>取消</span>
            </button>
          </div>
        </div>
      `;
      root.querySelector('[data-cf-act="cancel-slot-job"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (stateInfo.job?.jobId) {
          onCancelJob?.(stateInfo.job.jobId);
        }
      });
      return;
    }

    if (kind === 'error') {
      const errMsg = String(stateInfo.errItem?.message || '插图生成失败');
      root.innerHTML = `
        <div class="cf-slot-err" role="alert">
          <div class="cf-slot-err-head">
            ${svgIcon('alert', { size: 15 })}
            <span>${escapeHtml(errMsg)}</span>
          </div>
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-act="retry-slot-err">
              ${svgIcon('refresh', { size: 12 })}<span>重试</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-act="dismiss-slot-err">关闭</button>
          </div>
        </div>
      `;
      root.querySelector('[data-cf-act="retry-slot-err"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (stateInfo.errItem) {
          onRetrySlotError?.(stateInfo.errItem);
        } else {
          onDrawDeclarativeSlot?.({ mesId, swipeId, slotOpts, portalEl });
        }
      });
      root.querySelector('[data-cf-act="dismiss-slot-err"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (stateInfo.errItem?.key) {
          onDismissSlotError?.(stateInfo.errItem.key);
        }
      });
      return;
    }

    if (kind === 'empty-fallback') {
      if (portalEl && typeof globalThis.getComputedStyle === 'function') {
        try {
          if (globalThis.getComputedStyle(portalEl).position === 'static') {
            portalEl.style.position = 'relative';
            portalEl.dataset.cfPortalPositioned = '1';
          }
        } catch {
          /* ignore */
        }
      }
      root.innerHTML = `
        <button type="button" class="cf-slot-empty-pill" data-cf-act="draw-slot-empty" aria-label="${escapeHtml(slotOpts.label)}">
          ${svgIcon('brush', { size: 13 })}
          <span>绘制插图</span>
        </button>
      `;
      root.querySelector('[data-cf-act="draw-slot-empty"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        onDrawDeclarativeSlot?.({ mesId, swipeId, slotOpts, portalEl });
      });
      return;
    }

    root.innerHTML = `
      <button type="button" class="cf-slot-empty-card" data-cf-act="draw-slot-empty"${aspectStyle} aria-label="${escapeHtml(slotOpts.label)}">
        <span class="cf-slot-empty-icon">${svgIcon('brush', { size: 18 })}</span>
        <span class="cf-slot-empty-title">${escapeHtml(slotOpts.label)}</span>
        ${slotOpts.ratioPreset?.label ? `<span class="cf-badge">${escapeHtml(slotOpts.ratioPreset.label)}</span>` : ''}
      </button>
    `;
    root.querySelector('[data-cf-act="draw-slot-empty"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      onDrawDeclarativeSlot?.({ mesId, swipeId, slotOpts, portalEl });
    });
  }

  function mountHostInMessage(mesTextEl, host, anchorQuote, anchorFingerprint, slotGroupId = '') {
    const portalEntry = findSlotPortalEntry(mesTextEl, slotGroupId || host.dataset.cfSlotId);
    const portalEl = portalEntry?.portalEl || null;
    if (portalEl) {
      cleanupPortalFallbackImages(portalEl);
      if (host.parentElement !== portalEl) {
        portalEl.appendChild(host);
      }
      host.dataset.cfMountMode = 'portal';
      host.dataset.cfVariant = 'embedded';
      host.dataset.cfUi = portalEntry.options?.uiMode || 'full';
      portalEl.setAttribute('data-cf-portal-filled', '1');
      return;
    }
    if (host.dataset.cfVariant === 'embedded') {
      host.removeAttribute('data-cf-variant');
    }
    if (host.dataset.cfUi) {
      host.removeAttribute('data-cf-ui');
    }
    const insertPos = getPrefs().insertPosition || 'anchor';
    if (insertPos === 'bottom') {
      insertBeforeTrailingFrontend(mesTextEl, host);
      host.dataset.cfMountMode = 'bottom';
      return;
    }
    const boundary = findTrailingFrontendBoundary(mesTextEl);
    const anchorEl = findAnchorTarget(mesTextEl, anchorQuote, anchorFingerprint);
    if (anchorEl && anchorEl.parentElement) {
      const insideOrAfterFrontend = Boolean(
        boundary && (anchorEl === boundary || boundary.contains(anchorEl) || isNodeAfter(anchorEl, boundary)),
      );
      if (!insideOrAfterFrontend) {
        let ref = anchorEl;
        while (ref.nextElementSibling && ref.nextElementSibling.classList?.contains('cf-illust-host')) {
          if (ref.nextElementSibling === host) {
            host.dataset.cfMountMode = 'anchor';
            return;
          }
          ref = ref.nextElementSibling;
        }
        if (ref !== host) {
          ref.after(host);
        }
        host.dataset.cfMountMode = 'anchor';
        return;
      }
    }
    insertBeforeTrailingFrontend(mesTextEl, host);
    host.dataset.cfMountMode = 'fallback';
  }

  function ensureHostClearOfTrailingFrontend(mesTextEl, host, allowRelocateAfterBoundary = false) {
    if (!mesTextEl || !host || !host.isConnected) return;
    const parentEl = host.parentElement;
    const parentIsPortal = Boolean(
      parentEl?.hasAttribute?.('data-cf-slot')
      || parentEl?.hasAttribute?.('data-cf-slot-portal')
      || parentEl?.getAttribute?.('data-cf-slot') != null
      || parentEl?.getAttribute?.('data-cf-slot-portal') != null,
    );
    if (host.dataset.cfMountMode === 'portal' && parentIsPortal) {
      return;
    }
    if (hasMatchingAncestorWithin(host, mesTextEl, '.TH-render, .xiaobaix-iframe-wrapper, [data-qy-mount], [data-st-ui]')) {
      insertBeforeTrailingFrontend(mesTextEl, host);
      return;
    }
    if (!allowRelocateAfterBoundary) return;
    const boundary = findTrailingFrontendBoundary(mesTextEl);
    if (boundary && isNodeAfter(host, boundary)) {
      insertBeforeTrailingFrontend(mesTextEl, host);
    }
  }

  function reconcileAllMessages() {
    const ctx = getCtx();
    const chatEl = document.getElementById('chat');
    if (!ctx || !chatEl) return;

    const st = getState();
    const jobsByMsgSwipe = new Map();
    for (const j of st.activeJobs?.values?.() || []) {
      if (!j) continue;
      const k = `${Number(j.mesId)}:${Number(j.swipeId)}`;
      let arr = jobsByMsgSwipe.get(k);
      if (!arr) { arr = []; jobsByMsgSwipe.set(k, arr); }
      arr.push(j);
    }

    const mvuBusy = isHostMvuExtraAnalysisRunning();
    const latestMesIdx = Array.isArray(ctx.chat) ? ctx.chat.length - 1 : -1;
    let skippedLatestForMvu = false;

    const insertPos = getPrefs().insertPosition || 'anchor';
    const mesNodes = chatEl.querySelectorAll('.mes[mesid]');
    for (const mesEl of mesNodes) {
      const mesId = Number(mesEl.getAttribute('mesid'));
      if (Number.isNaN(mesId)) continue;
      try {
        const mes = ctx.chat?.[mesId];
        if (!mes) continue;

        const swipeId = getMessageSwipeId(mes);
        const bucketKey = `${mesId}:${swipeId}`;
        const jobs = jobsByMsgSwipe.get(bucketKey) || [];
        const waitingMvuPre = jobs.some((j) => j.status === 'running' && j.waitingMvu && j.mvuPhase === 'pre');
        if ((mvuBusy && mesId === latestMesIdx && !mes.is_user && !mes.is_system) || waitingMvuPre) {
          skippedLatestForMvu = true;
          continue;
        }
        ensureMessageActionButton(mesEl, jobs.some((j) => j.status === 'running'));

        const mesTextEl = mesEl.querySelector('.mes_text');
        if (!mesTextEl) continue;

        const declarativePortals = collectDeclarativePortals(mesTextEl);
        const portalBySlotId = new Map();
        for (const entry of declarativePortals) {
          if (!portalBySlotId.has(entry.options.slotGroupId)) {
            portalBySlotId.set(entry.options.slotGroupId, entry);
          }
        }

        const slots = collectDisplaySlotsForSwipe(mes, swipeId, mesId);
        const filledSlotIds = new Set();
        const desiredSlotKeys = new Set();
        for (const s of slots) {
          const { activeVer } = resolveSlotVersions(s);
          if (activeVer) {
            desiredSlotKeys.add(`slot:${s.slotGroupId}`);
            filledSlotIds.add(String(s.slotGroupId || '').trim());
          }
        }

        const desiredPortalStateEntries = [];
        const desiredPortalStateKeys = new Set();
        for (const [slotId, entry] of portalBySlotId.entries()) {
          if (filledSlotIds.has(slotId)) continue;
          if (entry.options.placeholderMode !== 'auto') continue;
          desiredPortalStateKeys.add(`portal-state:${slotId}`);
          desiredPortalStateEntries.push(entry);
        }

        const existingHosts = Array.from(mesTextEl.querySelectorAll(':scope .cf-illust-host'));
        const hostMap = new Map();
        for (const h of existingHosts) {
          const kind = h.dataset.cfKind;
          const k = `${kind}:${String(h.dataset.cfSlotId || '').trim()}`;
          const validKind = (kind === 'slot' && desiredSlotKeys.has(k))
            || (kind === 'portal-state' && desiredPortalStateKeys.has(k));
          if (!validKind || h.dataset.cfSwipeId !== String(swipeId) || hostMap.has(k)) {
            h.remove();
          } else {
            hostMap.set(k, h);
          }
        }

        const processedSlotKeys = new Set();
        for (const slot of slots) {
          const key = `slot:${slot.slotGroupId}`;
          if (processedSlotKeys.has(key)) continue;
          processedSlotKeys.add(key);
          let host = hostMap.get(key);
          const dirtyKey = `${mesId}:${slot.slotGroupId}`;
          const { activeVer } = resolveSlotVersions(slot);
          if (!activeVer) {
            if (host) host.remove();
            st.dirtyHosts.delete(dirtyKey);
            continue;
          }
          const portalEntry = portalBySlotId.get(String(slot.slotGroupId || '').trim()) || null;
          const portalEl = portalEntry?.portalEl || null;
          const uiMode = portalEntry ? (portalEntry.options.uiMode || 'full') : 'full';
          const runningJob = portalEl
            ? (jobs.find((j) => (j.status === 'running' || j.status?.startsWith?.('paused'))
              && slotMatchesGroupId({ slotGroupId: j.slotGroupId || '' }, slot.slotGroupId)) || null)
            : null;
          const sig = computeSlotRenderSig(slot, mesId, swipeId, uiMode, runningJob);
          const sb = extractStoryboardView(activeVer.storyboard);
          const anchorQuote = slot.anchorText || sb.anchor_quote || '';

          if (!host || !host.isConnected) {
            host = createShadowHost('slot', mesId, swipeId, slot.slotGroupId);
            if (portalEl) {
              host.dataset.cfVariant = 'embedded';
              host.dataset.cfUi = uiMode;
            }
            host.dataset.cfRenderSig = sig;
            renderSlotHost(host, mesId, swipeId, slot, { uiMode, runningJob });
            mountHostInMessage(mesTextEl, host, anchorQuote, slot.anchorFingerprint, slot.slotGroupId);
            st.dirtyHosts.delete(dirtyKey);
          } else {
            if (portalEl) {
              host.dataset.cfVariant = 'embedded';
              host.dataset.cfUi = uiMode;
            } else {
              host.removeAttribute('data-cf-variant');
              host.removeAttribute('data-cf-ui');
            }
            if (host.dataset.cfRenderSig !== sig || st.dirtyHosts.has(dirtyKey)) {
              host.dataset.cfRenderSig = sig;
              renderSlotHost(host, mesId, swipeId, slot, { uiMode, runningJob });
            }
            if (portalEl) {
              cleanupPortalFallbackImages(portalEl);
              if (host.parentElement !== portalEl || host.dataset.cfMountMode !== 'portal' || host.dataset.cfVariant !== 'embedded') {
                mountHostInMessage(mesTextEl, host, anchorQuote, slot.anchorFingerprint, slot.slotGroupId);
              } else if (portalEl.getAttribute('data-cf-portal-filled') !== '1') {
                portalEl.setAttribute('data-cf-portal-filled', '1');
              }
            } else {
              if (host.dataset.cfMountMode === 'portal' || host.dataset.cfVariant === 'embedded') {
                host.removeAttribute('data-cf-variant');
                host.removeAttribute('data-cf-ui');
                mountHostInMessage(mesTextEl, host, anchorQuote, slot.anchorFingerprint, slot.slotGroupId);
              } else if (insertPos === 'bottom') {
                if (host.dataset.cfMountMode !== 'bottom') {
                  mountHostInMessage(mesTextEl, host, anchorQuote, slot.anchorFingerprint, slot.slotGroupId);
                }
              } else if (host.dataset.cfMountMode !== 'anchor' && anchorQuote) {
                mountHostInMessage(mesTextEl, host, anchorQuote, slot.anchorFingerprint, slot.slotGroupId);
              }
            }
            ensureHostClearOfTrailingFrontend(mesTextEl, host, host.dataset.cfMountMode !== 'anchor');
            st.dirtyHosts.delete(dirtyKey);
          }
        }

        // 声明式内嵌槽位未成图三态（running / error / empty）
        for (const entry of desiredPortalStateEntries) {
          const { portalEl, options } = entry;
          const slotId = options.slotGroupId;
          const stateKey = `portal-state:${slotId}`;
          const activeJob = jobs.find(
            (j) => (j.status === 'running' || j.status?.startsWith?.('paused'))
              && slotMatchesGroupId({ slotGroupId: j.slotGroupId || '' }, slotId),
          ) || null;
          const errKey = `${mesId}:${swipeId}:${slotId || 'main'}`;
          const errItem = st.inlineErrors?.get?.(errKey) || null;

          let stateKind = 'empty';
          if (activeJob) {
            stateKind = 'running';
            cleanupPortalFallbackImages(portalEl);
          } else if (errItem) {
            stateKind = 'error';
            cleanupPortalFallbackImages(portalEl);
          } else {
            restorePortalFallbackImages(portalEl);
            if (hasPortalDirectFallbackImage(portalEl)) {
              stateKind = 'empty-fallback';
            }
          }

          if (portalEl.getAttribute('data-cf-portal-filled') != null) {
            portalEl.removeAttribute('data-cf-portal-filled');
          }

          const stateSig = [
            stateKind,
            options.uiMode,
            options.label,
            options.ratioPreset?.aspectCss || '',
            options.ratioPreset?.label || '',
            activeJob ? `${activeJob.jobId}:${activeJob.status}:${activeJob.step}:${activeJob.message || ''}` : '',
            errItem ? `${errItem.key}:${errItem.message || ''}` : '',
          ].join('::');

          let stateHost = hostMap.get(stateKey);
          if (!stateHost || !stateHost.isConnected) {
            stateHost = createShadowHost('portal-state', mesId, swipeId, slotId);
            stateHost.dataset.cfRenderSig = stateSig;
            renderPortalStateHost(stateHost, mesId, swipeId, portalEl, options, {
              kind: stateKind,
              job: activeJob,
              errItem,
            });
            portalEl.appendChild(stateHost);
          } else {
            if (stateHost.parentElement !== portalEl) {
              portalEl.appendChild(stateHost);
            }
            if (stateHost.dataset.cfRenderSig !== stateSig) {
              stateHost.dataset.cfRenderSig = stateSig;
              renderPortalStateHost(stateHost, mesId, swipeId, portalEl, options, {
                kind: stateKind,
                job: activeJob,
                errItem,
              });
            }
          }
        }

        for (const entry of declarativePortals) {
          const portalEl = entry.portalEl;
          const hasSlotHost = Array.from(portalEl.querySelectorAll('.cf-illust-host[data-cf-kind="slot"]'))
            .some((h) => isHostOwnedByPortal(h, portalEl));
          const hasStateHost = Array.from(portalEl.querySelectorAll('.cf-illust-host[data-cf-kind="portal-state"]'))
            .some((h) => isHostOwnedByPortal(h, portalEl));
          if (hasSlotHost) {
            cleanupPortalFallbackImages(portalEl);
            if (portalEl.getAttribute('data-cf-portal-filled') !== '1') {
              portalEl.setAttribute('data-cf-portal-filled', '1');
            }
          } else if (!hasStateHost) {
            if (portalEl.getAttribute('data-cf-portal-filled') != null) {
              portalEl.removeAttribute('data-cf-portal-filled');
            }
            restorePortalFallbackImages(portalEl);
          }
        }
      } catch (err) {
        console.warn(`[CineFrame] reconcile message #${mesId} failed:`, err);
      }
    }

    if (skippedLatestForMvu) {
      onMvuSkippedReconcile?.();
    }
    if (lightboxState.dialog?.open) {
      try {
        renderLightbox();
      } catch (err) {
        console.warn('[CineFrame] renderLightbox failed:', err);
      }
    }
    try {
      onAfterReconcile?.();
    } catch (err) {
      console.warn('[CineFrame] onAfterReconcile failed:', err);
    }
  }

  function ensureLightboxDialog() {
    const shadow = ensureOverlayShadow();
    let dialog = lightboxState.dialog;
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'cf-dialog cf-dialog--lightbox';
      dialog.setAttribute('aria-labelledby', 'cf-lb-title');
      wireLightDismissFallback(dialog);
      dialog.addEventListener('close', () => {
        dialog.returnValue = '';
        lightboxState.confirmDeleteVerId = null;
        lightboxState.patchDraft = '';
        lightboxState.isDraggingCompare = false;
        lightboxState.pendingDragRerender = false;
        lightboxState.lastRenderedFingerprint = '';
        clearLightboxToast();
        resetDialogLightDismiss(dialog);
      });
      shadow.appendChild(dialog);
      lightboxState.dialog = dialog;
    } else if (!dialog.isConnected) {
      if (dialog.open) {
        try { dialog.close(); } catch { /* ignore */ }
      }
      shadow.appendChild(dialog);
    }
    return dialog;
  }

  function openLightboxForSlot({ mesId, swipeId, slotGroupId, versionId }) {
    lightboxState.mode = 'slot';
    lightboxState.mesId = mesId;
    lightboxState.swipeId = swipeId;
    lightboxState.slotGroupId = slotGroupId;
    lightboxState.selectedVersionId = versionId || null;
    lightboxState.confirmDeleteVerId = null;
    lightboxState.compareEnabled = false;
    lightboxState.splitPct = 50;
    lightboxState.patchDraft = '';
    lightboxState.isDraggingCompare = false;
    lightboxState.pendingDragRerender = false;
    lightboxState.lastRenderedFingerprint = '';
    const dialog = ensureLightboxDialog();
    const ok = renderLightbox({ force: true });
    if (!ok) {
      showToast?.('未找到可预览的插图版本', 'warn');
      return false;
    }
    if (!dialog.open) showModalWithGuard(dialog, lightboxShadow);
    return true;
  }

  function openLightboxForGalleryItem(item) {
    lightboxState.mode = 'gallery';
    lightboxState.galleryItem = item;
    lightboxState.confirmDeleteVerId = null;
    lightboxState.compareEnabled = false;
    lightboxState.splitPct = 50;
    lightboxState.patchDraft = '';
    lightboxState.isDraggingCompare = false;
    lightboxState.pendingDragRerender = false;
    lightboxState.lastRenderedFingerprint = '';
    const dialog = ensureLightboxDialog();
    const ok = renderLightbox({ force: true });
    if (!ok) {
      showToast?.('未找到可预览的图片内容', 'warn');
      return false;
    }
    if (!dialog.open) showModalWithGuard(dialog, lightboxShadow);
    return true;
  }

  function renderLightbox({ force = false } = {}) {
    const dialog = lightboxState.dialog;
    if (!dialog) return false;

    let slot = null;
    let versions = [];
    let ver = null;
    let activeSlotVerId = '';
    let isLegacy = false;

    if (lightboxState.mode === 'gallery') {
      if (!lightboxState.galleryItem || typeof lightboxState.galleryItem !== 'object') {
        if (dialog.open) dialog.close();
        return false;
      }
      ver = normalizeVersionRecord(lightboxState.galleryItem, 0);
      versions = [ver];
      activeSlotVerId = ver.id;
    } else {
      const mes = getCtx()?.chat?.[lightboxState.mesId];
      if (!mes) {
        if (dialog.open) dialog.close();
        return false;
      }
      const slots = collectDisplaySlotsForSwipe(mes, lightboxState.swipeId, lightboxState.mesId);
      slot = slots.find((s) => s.slotGroupId === lightboxState.slotGroupId) || null;
      if (!slot) {
        if (dialog.open) dialog.close();
        return false;
      }
      isLegacy = slot.legacySource === 'legacy_fd';
      const resolved = resolveSlotVersions(slot);
      versions = resolved.versions;
      activeSlotVerId = resolved.activeVer?.id || '';
      ver = versions.find((v) => v.id === lightboxState.selectedVersionId) || resolved.activeVer;
      if (!ver) {
        if (dialog.open) dialog.close();
        return false;
      }
      lightboxState.selectedVersionId = ver.id;
    }

    const canCompare = versions.length >= 2;
    const compareOn = canCompare && lightboxState.compareEnabled;
    if (compareOn) {
      if (!versions.some((v) => v.id === lightboxState.compareLeftId)) {
        lightboxState.compareLeftId = versions[0].id;
      }
      if (!versions.some((v) => v.id === lightboxState.compareRightId)) {
        lightboxState.compareRightId = ver.id === versions[0].id ? versions[versions.length - 1].id : ver.id;
      }
    }

    const isSlotBusy = lightboxState.mode === 'slot'
      ? hasRunningJobForSlot(lightboxState.mesId, lightboxState.swipeId, lightboxState.slotGroupId)
      : false;
    const nextFingerprint = JSON.stringify({
      mode: lightboxState.mode,
      mesId: lightboxState.mesId,
      swipeId: lightboxState.swipeId,
      slotGroupId: lightboxState.slotGroupId,
      isLegacy,
      activeSlotVerId,
      selectedVerId: ver.id,
      verUrl: ver.imageUrl,
      verSeed: ver.seed,
      versionsSig: versions.map((v) => `${v.id}:${v.imageUrl}:${v.seed}`).join('|'),
      compareOn,
      compareLeftId: compareOn ? lightboxState.compareLeftId : '',
      compareRightId: compareOn ? lightboxState.compareRightId : '',
      confirmDel: lightboxState.confirmDeleteVerId || '',
      isSlotBusy,
    });

    if (!force && dialog.open) {
      if (lightboxState.isDraggingCompare) {
        lightboxState.pendingDragRerender = true;
        return true;
      }
      if (lightboxState.lastRenderedFingerprint === nextFingerprint) {
        return true;
      }
    }

    const existingPatchInp = dialog.querySelector('[data-cf-lb="patch-input"]');
    const hadPatchFocus = Boolean(
      existingPatchInp
      && (lightboxShadow?.activeElement === existingPatchInp || dialog.getRootNode?.()?.activeElement === existingPatchInp),
    );
    const patchSelStart = hadPatchFocus ? existingPatchInp.selectionStart : null;
    const patchSelEnd = hadPatchFocus ? existingPatchInp.selectionEnd : null;
    if (existingPatchInp) {
      lightboxState.patchDraft = existingPatchInp.value;
    }

    lightboxState.lastRenderedFingerprint = nextFingerprint;

    const leftVer = versions.find((v) => v.id === lightboxState.compareLeftId) || versions[0];
    const rightVer = versions.find((v) => v.id === lightboxState.compareRightId) || ver;
    const safeImg = safeImageUrl(ver.imageUrl);
    const safeLeftImg = safeImageUrl(leftVer.imageUrl);
    const safeRightImg = safeImageUrl(rightVer.imageUrl);
    const sb = extractStoryboardView(ver.storyboard);
    const engineLabel = ver.engine === 'comfyui' ? 'ComfyUI' : 'NovelAI';
    const isConfirmDel = !isLegacy && lightboxState.confirmDeleteVerId === ver.id;
    const isCurrentActive = ver.id === activeSlotVerId;
    const metaParts = [
      sb.shot ? `${sb.shot}${sb.angle ? ` (${sb.angle})` : ''}` : '',
      sb.environment,
      sb.foreground ? `前景 ${sb.foreground}` : '',
      sb.color_temp ? `色温 ${sb.color_temp}` : '',
    ].filter(Boolean);

    const lbFallbackHtml = (hidden = true) => `
      <div class="cf-media-fallback" data-cf-lb-fallback${hidden ? ' hidden' : ''}>
        ${svgIcon('alert', { size: 24 })}
        <div class="cf-media-fallback-title">图片文件已缺失或已被清理</div>
        <div class="cf-meta">可能已在画廊清理或磁盘中删除</div>
        ${lightboxState.mode === 'slot' ? `
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-lb="reroll-seed">
              ${svgIcon('refresh', { size: 13 })}<span>重绘本帧</span>
            </button>
            ${!isLegacy ? `<button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-lb="remove-broken-ver">
              ${svgIcon('trash', { size: 13 })}<span>移除失效版本</span>
            </button>` : ''}
          </div>` : ''}
      </div>
    `;

    dialog.innerHTML = `
      <header class="cf-wb-head">
        <div class="cf-wb-brand">
          <span class="cf-wb-logo">${svgIcon('gallery', { size: 15 })}</span>
          <h1 id="cf-lb-title" class="cf-wb-title">画框检视</h1>
          <span class="cf-badge">${escapeHtml(engineLabel)}</span>
          ${isLegacy ? '<span class="cf-badge">历史存档</span>' : ''}
        </div>
        <div class="cf-wb-head-acts">
          ${canCompare ? `<button type="button" class="cf-btn cf-btn--sm ${compareOn ? 'cf-btn--primary' : ''}" data-cf-lb="toggle-compare" aria-label="${compareOn ? '退出对比' : '滑块对比'}">
            ${svgIcon('compare', { size: 14 })}<span>${compareOn ? '退出对比' : '滑块对比'}</span>
          </button>` : ''}
          ${safeImg ? `<a class="cf-btn cf-btn--sm" href="${escapeHtml(safeImg)}" download="cineframe-${escapeHtml(ver.imageId || 'image')}.png" aria-label="下载原图">
            ${svgIcon('download', { size: 14 })}<span>下载原图</span>
          </a>` : `<button type="button" class="cf-btn cf-btn--sm" disabled aria-label="原图不可用">
            ${svgIcon('download', { size: 14 })}<span>下载原图</span>
          </button>`}
          <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-lb="close" aria-label="关闭灯箱" autofocus>
            ${svgIcon('close', { size: 15 })}
          </button>
        </div>
      </header>

      <div class="cf-inline-toast" data-cf-lb-toast role="status" aria-live="polite" hidden></div>

      <div class="cf-lb-body">
        <div class="cf-lb-stage">
          ${compareOn ? `
            <div class="cf-compare-box" data-cf-compare-box style="--cf-split:${lightboxState.splitPct}%">
              <img class="cf-compare-base" src="${escapeHtml(safeRightImg)}" alt="右侧对比版本"${safeRightImg ? '' : ' hidden'} />
              <img class="cf-compare-top" src="${escapeHtml(safeLeftImg)}" alt="左侧对比版本"${safeLeftImg ? '' : ' hidden'} />
              <button type="button" class="cf-compare-handle" data-cf-compare-handle role="slider" aria-label="左右拖拽滑块对比版本" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(lightboxState.splitPct)}"></button>
            </div>
            ${lbFallbackHtml(Boolean(safeLeftImg && safeRightImg))}
          ` : `
            <img class="cf-lb-img" src="${escapeHtml(safeImg)}" alt="高清原图预览"${safeImg ? '' : ' hidden'} />
            ${lbFallbackHtml(Boolean(safeImg))}
          `}
        </div>

        <aside class="cf-lb-side cf-stack--sm">
          ${compareOn ? `
            <div class="cf-subzone cf-stack--sm">
              <div class="cf-cluster cf-cluster--between">
                <h2 class="cf-panel-title">对比版本</h2>
                <span class="cf-badge cf-num" data-cf-split-pct>${Math.round(lightboxState.splitPct)}%</span>
              </div>
              <div class="cf-grid-2">
                <div class="cf-field">
                  <label class="cf-label" for="cf-lb-left">左侧图</label>
                  <select id="cf-lb-left" class="cf-select" data-cf-lb="compare-left">
                    ${versions.map((v, i) => `<option value="${escapeHtml(v.id)}" ${v.id === leftVer.id ? 'selected' : ''}>版本 ${i + 1} (${escapeHtml(v.seed || '-')})</option>`).join('')}
                  </select>
                </div>
                <div class="cf-field">
                  <label class="cf-label" for="cf-lb-right">右侧图</label>
                  <select id="cf-lb-right" class="cf-select" data-cf-lb="compare-right">
                    ${versions.map((v, i) => `<option value="${escapeHtml(v.id)}" ${v.id === rightVer.id ? 'selected' : ''}>版本 ${i + 1} (${escapeHtml(v.seed || '-')})</option>`).join('')}
                  </select>
                </div>
              </div>
            </div>` : ''}

          ${versions.length > 1 ? `
            <div class="cf-subzone cf-stack--sm">
              <div class="cf-cluster cf-cluster--between">
                <span class="cf-cluster">
                  <h2 class="cf-panel-title">版本序列</h2>
                  <span class="cf-badge cf-num">${versions.length}</span>
                </span>
                <button type="button" class="cf-btn cf-btn--sm ${isCurrentActive ? 'cf-btn--ghost' : 'cf-btn--soft'}" data-cf-lb="set-active" ${isCurrentActive ? 'disabled' : ''}>
                  ${isCurrentActive ? '当前展示图' : '设为当前展示图'}
                </button>
              </div>
              <div class="cf-cluster cf-cluster--chips">
                ${versions.map((v, i) => `<button type="button" class="cf-chip cf-num" data-cf-lb="pick-ver" data-ver-id="${escapeHtml(v.id)}" aria-pressed="${v.id === ver.id}"><span>版本 ${i + 1}</span></button>`).join('')}
              </div>
            </div>` : ''}

          ${lightboxState.mode === 'slot' ? `
            <div class="cf-subzone cf-stack--sm">
              <h2 class="cf-panel-title">重绘与微调</h2>
              <div class="cf-cluster">
                <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-lb="reroll-seed"${isSlotBusy ? ' disabled' : ''}>
                  ${svgIcon('refresh', { size: 13 })}<span>换 Seed 重绘</span>
                </button>
                ${!isLegacy ? `<button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-lb="ask-del-ver" aria-expanded="${isConfirmDel}">
                  ${svgIcon('trash', { size: 13 })}<span>删除版本</span>
                </button>` : ''}
              </div>
              ${isConfirmDel ? `
                <div class="cf-confirm-bar" role="alert">
                  <span class="cf-confirm-msg">确认删除此版本？</span>
                  <div class="cf-cluster">
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-lb="confirm-del-ver">确认删除</button>
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-lb="cancel-del-ver">取消</button>
                  </div>
                </div>` : ''}
              <div class="cf-inline">
                <label class="cf-sr-only" for="cf-lb-patch-input">输入画面微调要求</label>
                <input id="cf-lb-patch-input" class="cf-input cf-grow" type="text" data-cf-lb="patch-input" placeholder="输入微调要求..." />
                <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-lb="run-patch"${isSlotBusy ? ' disabled' : ''}>
                  ${svgIcon('send', { size: 13 })}<span>微调</span>
                </button>
              </div>
            </div>` : ''}

          <div class="cf-subzone cf-stack--sm">
            <div class="cf-cluster cf-cluster--between">
              <h2 class="cf-panel-title">分镜记录</h2>
              <span class="cf-badge cf-num">Seed ${escapeHtml(ver.seed || '-')}</span>
            </div>
            ${metaParts.length ? `<div class="cf-meta">${escapeHtml(metaParts.join(' · '))}</div>` : ''}
            <div>${escapeHtml(sb.scene_zh || '无中文分镜记录')}</div>
            ${sb.characters.some((c) => c.has4d) ? `
              <div class="cf-stack--xs">
                ${sb.characters.filter((c) => c.has4d).map((c) => `
                  <div class="cf-divider" aria-hidden="true"></div>
                  <div class="cf-stack--xs">
                    <span class="cf-label">${escapeHtml(c.name)}</span>
                    ${c.explicit_locks ? `<div class="cf-meta">锁定：${escapeHtml(c.explicit_locks)}</div>` : ''}
                    ${c.wardrobe_plan ? `<div class="cf-meta">衣着：${escapeHtml(c.wardrobe_plan)}</div>` : ''}
                    ${c.kinematic_completion ? `<div class="cf-meta">动态：${escapeHtml(c.kinematic_completion)}</div>` : ''}
                    ${c.micro_expression ? `<div class="cf-meta">神态：${escapeHtml(c.micro_expression)}</div>` : ''}
                  </div>`).join('')}
              </div>` : ''}
          </div>

          <div class="cf-subzone cf-stack--sm">
            <div class="cf-cluster cf-cluster--between">
              <h2 class="cf-panel-title">双轨提示词</h2>
              <button type="button" class="cf-btn cf-btn--sm" data-cf-lb="copy-prompt">
                ${svgIcon('copy', { size: 13 })}<span>复制提示词</span>
              </button>
            </div>
            <pre class="cf-mono-pre">${escapeHtml(ver.baseCaption || ver.positivePrompt || '（无记录）')}</pre>
            ${ver.charCaptions?.length ? ver.charCaptions.map((cc, idx) => `<pre class="cf-mono-pre">角色 #${idx + 1}: ${escapeHtml(cc.char_caption || cc.caption || '')}</pre>`).join('') : ''}
            ${ver.negativePrompt ? `<pre class="cf-mono-pre">负面词: ${escapeHtml(ver.negativePrompt)}</pre>` : ''}
          </div>
        </aside>
      </div>
    `;

    const lbFallbackEl = dialog.querySelector('[data-cf-lb-fallback]');
    const lbCompareBox = dialog.querySelector('[data-cf-compare-box]');
    dialog.querySelectorAll('.cf-lb-img, .cf-compare-base, .cf-compare-top').forEach((imgEl) => {
      imgEl.addEventListener('error', () => {
        imgEl.hidden = true;
        if (lbCompareBox && imgEl.classList.contains('cf-compare-base')) {
          lbCompareBox.hidden = true;
        }
        if (lbFallbackEl) lbFallbackEl.hidden = false;
      });
    });

    if (lightboxState.activeToast && lightboxState.activeToast.expiresAt > Date.now()) {
      const toastEl = dialog.querySelector('[data-cf-lb-toast]');
      const remain = lightboxState.activeToast.expiresAt - Date.now();
      applyLightboxToastDom(toastEl, lightboxState.activeToast.message, lightboxState.activeToast.kind, remain);
    }

    dialog.querySelector('[data-cf-lb="close"]')?.addEventListener('click', () => dialog.close());
    dialog.querySelector('[data-cf-lb="toggle-compare"]')?.addEventListener('click', () => {
      lightboxState.compareEnabled = !lightboxState.compareEnabled;
      renderLightbox({ force: true });
    });
    dialog.querySelector('[data-cf-lb="compare-left"]')?.addEventListener('change', (e) => {
      lightboxState.compareLeftId = e.target.value;
      renderLightbox({ force: true });
    });
    dialog.querySelector('[data-cf-lb="compare-right"]')?.addEventListener('change', (e) => {
      lightboxState.compareRightId = e.target.value;
      renderLightbox({ force: true });
    });
    dialog.querySelectorAll('[data-cf-lb="pick-ver"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        lightboxState.selectedVersionId = btn.dataset.verId;
        lightboxState.confirmDeleteVerId = null;
        renderLightbox({ force: true });
      });
    });
    dialog.querySelector('[data-cf-lb="set-active"]')?.addEventListener('click', () => {
      onSetActiveVersion?.(lightboxState.mesId, lightboxState.swipeId, lightboxState.slotGroupId, ver.id, isLegacy);
      showLightboxToast('已设为当前展示图', 'ok');
    });
    dialog.querySelectorAll('[data-cf-lb="reroll-seed"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (hasRunningJobForSlot(lightboxState.mesId, lightboxState.swipeId, lightboxState.slotGroupId)) {
          showLightboxToast('当前画框已有任务正在生成，请稍候', 'warn');
          return;
        }
        runWithActionLock(`seed:${lightboxState.mesId}:${lightboxState.swipeId}:${lightboxState.slotGroupId}`, btn, () => {
          const payload = { mesId: lightboxState.mesId, swipeId: lightboxState.swipeId, slotGroupId: lightboxState.slotGroupId, version: ver };
          dialog.close();
          return onRerollSeed?.(payload);
        });
      });
    });
    dialog.querySelector('[data-cf-lb="remove-broken-ver"]')?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      runWithActionLock(`del:${lightboxState.mesId}:${lightboxState.swipeId}:${lightboxState.slotGroupId}:${ver.id}`, btn, async () => {
        await onDeleteVersion?.(lightboxState.mesId, lightboxState.swipeId, lightboxState.slotGroupId, ver.id);
        renderLightbox({ force: true });
      });
    });
    dialog.querySelector('[data-cf-lb="ask-del-ver"]')?.addEventListener('click', () => {
      lightboxState.confirmDeleteVerId = isConfirmDel ? null : ver.id;
      renderLightbox({ force: true });
    });
    dialog.querySelector('[data-cf-lb="cancel-del-ver"]')?.addEventListener('click', () => {
      lightboxState.confirmDeleteVerId = null;
      renderLightbox({ force: true });
    });
    const lbConfirmDelBtn = dialog.querySelector('[data-cf-lb="confirm-del-ver"]');
    lbConfirmDelBtn?.addEventListener('click', () => {
      runWithActionLock(`del:${lightboxState.mesId}:${lightboxState.swipeId}:${lightboxState.slotGroupId}:${ver.id}`, lbConfirmDelBtn, async () => {
        lightboxState.confirmDeleteVerId = null;
        await onDeleteVersion?.(lightboxState.mesId, lightboxState.swipeId, lightboxState.slotGroupId, ver.id);
        renderLightbox({ force: true });
      });
    });
    dialog.querySelector('[data-cf-lb="copy-prompt"]')?.addEventListener('click', async () => {
      const full = [
        ver.baseCaption || ver.positivePrompt || '',
        ...(ver.charCaptions || []).map((c, i) => `Char${i + 1}: ${c.char_caption || c.caption || ''}`),
      ].filter(Boolean).join('\n');
      try {
        await navigator.clipboard.writeText(full);
        showLightboxToast('提示词已复制到剪贴板', 'ok');
      } catch {
        showLightboxToast('复制失败，请手动选中复制', 'err');
      }
    });

    const lbPatchInp = dialog.querySelector('[data-cf-lb="patch-input"]');
    if (lbPatchInp) {
      if (lightboxState.patchDraft) {
        lbPatchInp.value = lightboxState.patchDraft;
      }
      if (hadPatchFocus) {
        lbPatchInp.focus();
        if (patchSelStart !== null && patchSelEnd !== null) {
          try { lbPatchInp.setSelectionRange(patchSelStart, patchSelEnd); } catch { /* ignore */ }
        }
      }
      lbPatchInp.addEventListener('input', () => {
        lightboxState.patchDraft = lbPatchInp.value;
      });
    }
    const lbPatchBtn = dialog.querySelector('[data-cf-lb="run-patch"]');
    const runLbPatch = () => {
      if (hasRunningJobForSlot(lightboxState.mesId, lightboxState.swipeId, lightboxState.slotGroupId)) {
        showLightboxToast('当前画框已有任务正在生成，请稍候', 'warn');
        return;
      }
      const instruction = lbPatchInp?.value?.trim() || '';
      if (!instruction) {
        showLightboxToast('请输入微调要求', 'err');
        lbPatchInp?.focus();
        return;
      }
      runWithActionLock(`patch:${lightboxState.mesId}:${lightboxState.swipeId}:${lightboxState.slotGroupId}`, lbPatchBtn, () => {
        const payload = {
          mesId: lightboxState.mesId,
          swipeId: lightboxState.swipeId,
          slotGroupId: lightboxState.slotGroupId,
          version: ver,
          instruction,
        };
        lightboxState.patchDraft = '';
        dialog.close();
        return onPatchImage?.(payload);
      });
    };
    lbPatchBtn?.addEventListener('click', runLbPatch);
    lbPatchInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        runLbPatch();
      }
    });

    // 拖拽对比滑块（GPU clip-path + setPointerCapture + 左右方向键）
    const compareBox = dialog.querySelector('[data-cf-compare-box]');
    const handle = dialog.querySelector('[data-cf-compare-handle]');
    const pctBadge = dialog.querySelector('[data-cf-split-pct]');
    if (compareBox && handle) {
      const updateSplit = (clientX) => {
        const r = compareBox.getBoundingClientRect();
        if (!r.width) return;
        const pct = Math.min(100, Math.max(0, ((clientX - r.left) / r.width) * 100));
        lightboxState.splitPct = pct;
        compareBox.style.setProperty('--cf-split', `${pct}%`);
        handle.setAttribute('aria-valuenow', String(Math.round(pct)));
        if (pctBadge) pctBadge.textContent = `${Math.round(pct)}%`;
      };
      let dragging = false;
      compareBox.addEventListener('pointerdown', (e) => {
        dragging = true;
        lightboxState.isDraggingCompare = true;
        compareBox.setPointerCapture(e.pointerId);
        updateSplit(e.clientX);
      });
      compareBox.addEventListener('pointermove', (e) => {
        if (dragging) updateSplit(e.clientX);
      });
      const endDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        lightboxState.isDraggingCompare = false;
        try {
          compareBox.releasePointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        if (lightboxState.pendingDragRerender) {
          lightboxState.pendingDragRerender = false;
          renderLightbox({ force: true });
        }
      };
      compareBox.addEventListener('pointerup', endDrag);
      compareBox.addEventListener('pointercancel', endDrag);
      handle.addEventListener('keydown', (e) => {
        const step = e.shiftKey ? 10 : 3;
        if (e.key === 'ArrowLeft') lightboxState.splitPct = Math.max(0, lightboxState.splitPct - step);
        else if (e.key === 'ArrowRight') lightboxState.splitPct = Math.min(100, lightboxState.splitPct + step);
        else return;
        e.preventDefault();
        compareBox.style.setProperty('--cf-split', `${lightboxState.splitPct}%`);
        handle.setAttribute('aria-valuenow', String(Math.round(lightboxState.splitPct)));
        if (pctBadge) pctBadge.textContent = `${Math.round(lightboxState.splitPct)}%`;
      });
    }
    return true;
  }

  function closeLightbox() {
    lightboxState.confirmDeleteVerId = null;
    lightboxState.patchDraft = '';
    lightboxState.isDraggingCompare = false;
    lightboxState.pendingDragRerender = false;
    lightboxState.lastRenderedFingerprint = '';
    clearLightboxToast();
    if (lightboxState.dialog?.open) lightboxState.dialog.close();
  }

  function clearTransientUiState() {
    openDrawerKeys.clear();
    openPatchBarKeys.clear();
    confirmDeleteMap.clear();
    pendingActionLocks.clear();
    closeLightbox();
  }

  return {
    reconcileAllMessages,
    mountHostInMessage,
    openLightboxForSlot,
    openLightboxForGalleryItem,
    closeLightbox,
    clearTransientUiState,
    showLightboxToast,
    getThemeHosts: () => [
      lightboxOverlayHost,
      ...document.querySelectorAll('.cf-illust-host'),
    ],
    syncTheme: () => {
      applyAtomicTheme(currentThemeAttr(), [
        lightboxOverlayHost,
        ...document.querySelectorAll('.cf-illust-host'),
      ]);
    },
  };
}
