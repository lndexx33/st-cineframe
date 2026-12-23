/**
 * 绘幕 (CineFrame) SillyTavern 前端扩展主入口
 */
import { svgIcon } from './icons.js?v=2.1.7';
import { FLOATING_DOCK_CSS } from './styles.js?v=2.1.7';
import {
  AUTO_ANON_SLOT_PREFIX,
  CLIENT_VERSION,
  DEFAULT_LOCAL_PREFS,
  DOCK_POS_STORAGE_KEY,
  MODULE_NAME,
  PREF_STORAGE_KEY,
  apiFetch,
  applyAtomicTheme,
  compareSemver,
  escapeHtml,
  getCtx,
  getHostMvuObj,
  getHostTavernHelperObj,
  getRuntimeMode,
  getRuntimeVersionMismatch,
  installUniversalScriptToTavernHelper,
  isFloorDefaultSlotGroupId,
  isHostMvuExtraAnalysisConfigured,
  isHostMvuExtraAnalysisRunning,
  normalizeCharacterScope,
  normalizeGeneralCharacterScope,
  normalizeMaxFrames,
  normalizeWbCharacterScope,
  parseDeclarativeSlotOptions,
  resetRuntimeModeForTests,
  resolveEffectiveTheme,
  resolveSlotRatioPreset,
  safeImageUrl,
  slotMatchesGroupId,
  subscribeRuntimeLocalEvents,
  waitForHostMvuBeforeAutoDraw,
  waitForHostMvuExtraAnalysisSettled,
} from './shared.js?v=2.1.7';
import {
  collectDeclarativePortals,
  collectDisplaySlotsForSwipe,
  createFloorCardManager,
  getCineframeSwipeBucket,
  getMessageSwipeId,
  normalizeVersionRecord,
} from './floor-card-ui.js?v=2.1.7';
import { createWorkbenchManager } from './workbench-ui.js?v=2.1.7';
import {
  UPDATE_FROM_VERSION_KEY,
  UPDATE_NOTIFIED_SESSION_KEY,
  checkCineFrameUpdate,
  createUpdateModalController,
  formatUpdateVersionLabel,
  performCineFrameUpdate,
} from './updater.js?v=2.1.7';

const CLIENT_OWNER_TOKEN = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `cfo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
const PAUSED_JOB_TTL_MS = 2 * 60 * 60 * 1000;
const AUTO_EMBEDDED_SLOTS_CAP = 2;

const state = {
  initialized: false,
  bootstrapped: false,
  eventsWired: false,
  pagehideWired: false,
  visibilityWired: false,
  sse: null,
  sseReconnectTimer: null,
  sseBackoffMs: 2500,
  reconcileRaf: 0,
  chatObserver: null,
  saveChatChain: Promise.resolve(),
  activeJobs: new Map(), // localJobId -> jobObj
  serverJobMap: new Map(), // serverJobId -> localJobId
  recoveringJobIds: new Set(),
  inFlightAckSaveMap: new Map(), // serverJobId -> in-flight save promise
  inlineErrors: new Map(),
  dirtyHosts: new Set(),
  autoDrawnKeys: new Set(),
  unsavedWorldbookDrafts: new Map(),
  factoryChains: [],
  builtinWriterPresets: [],
  writerKnowledgeModules: [],
  defaultPrompts: { writer: '', step1: '', step2: '', step3: '' },
  defaultJailbreakPrompt: '',
  promptVersion: 8,
  defaultComfyWorkflow: null,
  activePacks: [],
  worldbooks: [],
  cardWorldbookMap: {},
  activeWorldbook: null,
  activeWorldbookMatchReason: 'none',
  globalWorldbooks: [],
  editingWorldbook: null,
  wbDirty: false,
  pendingWbSavePromise: null,
  wbSaveActiveDepth: 0,
  flushDirtyWorldbook: null,
  writerBusy: false,
  serverConfig: {
    activeEngine: 'nai',
    activeChainId: '2.5d串',
    ratingCap: 'X',
    reviewPauseStage: 'none',
    chainsInitialized: false,
    chains: [],
    activeWriterPresetId: '',
    enrichmentLevel: 'cinematic',
    promptFormat: 'mixed',
    artistPlacement: 'after_prefix',
    extraPositive: '',
    extraNegative: '',
    writerPresets: [],
    writerKnowledge: {
      enabled: true,
      modules: {
        translation_core: true,
        face_features: true,
        cup_to_bust: true,
        body_types: true,
        bust_dynamics_fit: true,
        extra_texture_uc: true,
      },
      customNotes: '',
    },
    cardWorldbookMap: {},
    prompts: { writer: '', step1: '', step2: '', step3: '' },
    nai: {
      baseUrl: 'https://image.novelai.net',
      proxyUrl: '',
      apiKey: '',
      keys: [],
      model: 'nai-diffusion-5-full',
      sampler: 'k_euler_ancestral',
      noiseSchedule: 'karras',
      steps: 28,
      scale: 5.5,
      cfgRescale: 0,
      variety: false,
      smea: false,
      dyn: false,
      ucPreset: 4,
      qualityToggle: false,
      seed: '',
      sizeMode: 'auto',
      width: 832,
      height: 1216,
      v5Compat: true,
      useCoords: true,
    },
    comfyui: {
      baseUrl: 'http://127.0.0.1:8188',
      workflowMode: 'builtin',
      ckptName: 'NoobAI-XL-v1.1.safetensors',
      samplerName: 'euler_ancestral',
      scheduler: 'normal',
      steps: 28,
      cfg: 5.5,
      seed: '',
      sizeMode: 'auto',
      sizeKey: '832x1216',
      width: 832,
      height: 1216,
      useBreakSeparator: true,
      customWorkflowJson: '',
      nodeMap: {
        positiveNodeId: '6',
        negativeNodeId: '7',
        samplerNodeId: '3',
        sizeNodeId: '5',
        checkpointNodeId: '4',
      },
    },
    llm: {
      profiles: [],
      slots: {
        writer: 'tavern_host',
        step1: 'tavern_host',
        step2: 'tavern_host',
        step3: 'tavern_host',
      },
      slotReasoningEffort: {
        writer: 'inherit',
        step1: 'inherit',
        step2: 'inherit',
        step3: 'inherit',
      },
      jailbreakOn: true,
      jailbreakPrompt: '',
      jailbreakInitialized: true,
    },
  },
  currentCardBundle: null,
  cardProfile: null,
  scanningCard: false,
  galleryItems: [],
  galleryTotal: 0,
  updateInfo: null,
  updateBannerDismissed: false,
  updateChecking: false,
};

let prefsCache = null;
let toastHost = null;
let toastShadow = null;
let dockHost = null;
let dockShadow = null;
let dockPos = null;
let dockAbortCtrl = null;
let floorCardMgr = null;
let workbenchMgr = null;
let updateModalCtrl = null;
let hasPendingChatSave = false;
let modalWbToastTimer = null;
let modalLbToastTimer = null;
let themeMediaWired = false;

function collectAllThemeHosts() {
  return [
    dockHost,
    toastHost,
    workbenchMgr?.getOverlayHost?.(),
    updateModalCtrl?.getOverlayHost?.(),
    ...(floorCardMgr?.getThemeHosts?.() || []),
  ];
}

function syncAllThemesAtomically() {
  const theme = resolveEffectiveTheme(getPrefs().themeMode);
  return applyAtomicTheme(theme, collectAllThemeHosts());
}

function getPrefs() {
  if (prefsCache) return prefsCache;
  let stored = {};
  try {
    const raw = localStorage.getItem(PREF_STORAGE_KEY);
    if (raw) stored = JSON.parse(raw);
  } catch {
    stored = {};
  }
  const ctx = getCtx();
  const extPrefs = ctx?.extensionSettings?.[MODULE_NAME] || {};
  prefsCache = { ...DEFAULT_LOCAL_PREFS, ...stored, ...extPrefs };
  prefsCache.characterScope = normalizeCharacterScope(prefsCache.characterScope, 'all');
  prefsCache.prevGeneralCharacterScope = normalizeGeneralCharacterScope(prefsCache.prevGeneralCharacterScope, 'all');
  prefsCache.prevWbCharacterScope = normalizeWbCharacterScope(prefsCache.prevWbCharacterScope, 'wb_enabled_solo');
  prefsCache.maxFrames = normalizeMaxFrames(prefsCache.maxFrames, 1);
  return prefsCache;
}

function savePrefs() {
  const p = getPrefs();
  try {
    localStorage.setItem(PREF_STORAGE_KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
  const ctx = getCtx();
  if (ctx?.extensionSettings) {
    ctx.extensionSettings[MODULE_NAME] = { ...p };
    ctx.saveSettingsDebounced?.();
  }
  ensureFloatingDockMounted({ syncTheme: false });
  syncAllThemesAtomically();
  syncExtPanelUI();
  updateFloatingDockUI();
}

function ensureToastHostMounted({ syncTheme = true } = {}) {
  const prefs = getPrefs();
  const theme = resolveEffectiveTheme(prefs.themeMode);
  if (toastShadow && toastHost?.isConnected) {
    if (syncTheme) applyAtomicTheme(theme, [toastHost]);
    return toastShadow;
  }
  toastHost = document.createElement('div');
  toastHost.id = 'cf-toast-host';
  toastHost.setAttribute('data-theme', theme);
  toastShadow = toastHost.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = FLOATING_DOCK_CSS;
  toastShadow.appendChild(styleEl);

  const toastStack = document.createElement('div');
  toastStack.className = 'cf-toast-stack';
  toastStack.setAttribute('role', 'region');
  toastStack.setAttribute('aria-label', '绘幕通知');
  toastStack.setAttribute('aria-live', 'polite');
  toastStack.setAttribute('data-cf-toast-stack', '');
  if (typeof toastStack.showPopover === 'function') {
    toastStack.setAttribute('popover', 'manual');
  }
  toastShadow.appendChild(toastStack);

  if (document.body) {
    document.body.appendChild(toastHost);
  }
  return toastShadow;
}

function showModalInlineToast(dialogEl, selector, message, kind, timerRef) {
  const toastEl = dialogEl?.querySelector?.(selector);
  if (!toastEl) return false;
  if (timerRef === 'lb' && modalLbToastTimer) {
    clearTimeout(modalLbToastTimer);
    modalLbToastTimer = null;
  }
  if (timerRef === 'wb' && modalWbToastTimer) {
    clearTimeout(modalWbToastTimer);
    modalWbToastTimer = null;
  }
  const normKind = kind === 'ok' || kind === 'warn' || kind === 'err' ? kind : 'info';
  const iconMap = { ok: 'checkCircle', warn: 'alert', err: 'xCircle', info: 'info' };
  toastEl.className = `cf-inline-toast${normKind !== 'info' ? ` is-${normKind}` : ''}`;
  toastEl.innerHTML = `${svgIcon(iconMap[normKind] || 'info', { size: 14 })}<span>${escapeHtml(String(message || ''))}</span>`;
  toastEl.hidden = false;
  const liveEl = dialogEl.querySelector('[data-cf-live]');
  if (liveEl) liveEl.textContent = String(message || '');
  const timer = setTimeout(() => {
    toastEl.hidden = true;
    toastEl.replaceChildren();
    if (timerRef === 'lb') modalLbToastTimer = null;
    if (timerRef === 'wb') modalWbToastTimer = null;
  }, 3000);
  if (timerRef === 'lb') modalLbToastTimer = timer;
  if (timerRef === 'wb') modalWbToastTimer = timer;
  return true;
}

function showToast(message, kind = 'info') {
  const text = String(message || '').trim();
  if (!text) return;

  // 1) 若灯箱 <dialog> 处于打开态，优先路由到灯箱内联 Toast
  const lbDialog = document.getElementById('cf-lightbox-overlay-host')?.shadowRoot?.querySelector('dialog.cf-dialog--lightbox');
  if (lbDialog?.open) {
    if (typeof floorCardMgr?.showLightboxToast === 'function') {
      floorCardMgr.showLightboxToast(text, kind);
      return;
    }
    if (showModalInlineToast(lbDialog, '[data-cf-lb-toast]', text, kind, 'lb')) {
      return;
    }
  }

  // 2) 若工作台 <dialog> 处于打开态，优先路由到工作台内联 Toast（规避外部 Top-Layer inert 阻断）
  if (workbenchMgr?.isOpen?.() && typeof workbenchMgr?.showToast === 'function') {
    workbenchMgr.showToast(text, kind);
    return;
  }
  const wbDialog = document.getElementById('cf-workbench-overlay-host')?.shadowRoot?.querySelector('dialog.cf-dialog');
  if (wbDialog?.open) {
    if (showModalInlineToast(wbDialog, '[data-cf-toast]', text, kind, 'wb')) {
      return;
    }
  }

  // 3) 全局独立通知宿主（与悬浮球开关完全解耦）
  const rootShadow = ensureToastHostMounted();
  const stack = rootShadow?.querySelector('[data-cf-toast-stack]');
  if (stack) {
    const el = document.createElement('div');
    const toneCls = kind === 'ok' ? 'is-ok' : kind === 'err' ? 'is-err' : kind === 'warn' ? 'is-warn' : '';
    el.className = `cf-toast${toneCls ? ` ${toneCls}` : ''}`;
    el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    el.textContent = text;
    stack.appendChild(el);
    if (typeof stack.showPopover === 'function') {
      try {
        if (stack.matches(':popover-open')) stack.hidePopover();
        stack.showPopover();
      } catch {
        stack.removeAttribute('popover');
      }
    }
    const removeToast = () => {
      el.remove();
      if (stack.children.length === 0 && typeof stack.hidePopover === 'function') {
        try {
          if (stack.matches(':popover-open')) stack.hidePopover();
        } catch {
          /* ignore */
        }
      }
    };
    let dismissTimer = setTimeout(removeToast, 3200);
    el.addEventListener('pointerenter', () => {
      if (dismissTimer) {
        clearTimeout(dismissTimer);
        dismissTimer = null;
      }
    });
    el.addEventListener('pointerleave', () => {
      if (!dismissTimer) {
        dismissTimer = setTimeout(removeToast, 1400);
      }
    });
    return;
  }

  if (kind === 'err') window.toastr?.error?.(text);
  else if (kind === 'ok') window.toastr?.success?.(text);
  else window.toastr?.info?.(text);
}

function getCurrentChatId() {
  const ctx = getCtx();
  return String(ctx?.getCurrentChatId?.() || ctx?.chatId || '').trim();
}

function ensureMessageUid(mes) {
  if (!mes || typeof mes !== 'object') return '';
  if (!mes.extra || typeof mes.extra !== 'object') mes.extra = {};
  if (!mes.extra.cineframe || typeof mes.extra.cineframe !== 'object') {
    mes.extra.cineframe = { swipes: {} };
  }
  if (!mes.extra.cineframe.__uid) {
    mes.extra.cineframe.__uid = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      ? `cfuid_${crypto.randomUUID()}`
      : `cfuid_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
  return String(mes.extra.cineframe.__uid);
}

function resolveMesIndexByUid(chat, targetUid, fallbackMesId = -1) {
  if (!Array.isArray(chat) || !chat.length) return -1;
  if (targetUid) {
    return chat.findIndex((m) => m?.extra?.cineframe?.__uid === targetUid);
  }
  return Number.isInteger(fallbackMesId) && fallbackMesId >= 0 && fallbackMesId < chat.length
    ? fallbackMesId
    : -1;
}

function scheduleReconcile() {
  if (state.reconcileRaf || typeof document === 'undefined') return;
  if (typeof requestAnimationFrame !== 'function') {
    state.reconcileRaf = setTimeout(() => {
      state.reconcileRaf = 0;
      if (typeof document === 'undefined') return;
      floorCardMgr?.reconcileAllMessages();
      updateFloatingDockUI();
    }, 0);
    return;
  }
  state.reconcileRaf = requestAnimationFrame(() => {
    state.reconcileRaf = 0;
    if (typeof document === 'undefined') return;
    floorCardMgr?.reconcileAllMessages();
    updateFloatingDockUI();
  });
}

let pendingChatSaveCount = 0;
const MVU_ANALYSIS_WAIT_MAX_MS = 90000;
let mvuReconcileWatchPromise = null;
let hookedMvuEventName = '';

function ensureMvuSettledReconcileWatcher() {
  if (mvuReconcileWatchPromise || !isHostMvuExtraAnalysisRunning()) return;
  mvuReconcileWatchPromise = waitForHostMvuExtraAnalysisSettled({ maxWaitMs: 95000 })
    .then(() => {
      scheduleReconcile();
    })
    .finally(() => {
      mvuReconcileWatchPromise = null;
    });
}

function ensureMvuEventHooked() {
  const mvu = getHostMvuObj();
  const evtName = mvu?.events?.VARIABLE_UPDATE_ENDED;
  if (!evtName || hookedMvuEventName === evtName) return;
  const ctx = getCtx();
  if (ctx?.eventSource && typeof ctx.eventSource.on === 'function') {
    hookedMvuEventName = evtName;
    ctx.eventSource.on(evtName, () => {
      scheduleReconcile();
    });
  }
}

function persistChatSafely(expectedChatId = getCurrentChatId()) {
  const ctx = getCtx();
  if (!ctx?.saveChat) return Promise.resolve(true);
  const targetChatId = String(expectedChatId || '').trim();
  pendingChatSaveCount += 1;
  hasPendingChatSave = true;
  const nextSave = state.saveChatChain
    .catch(() => {})
    .then(async () => {
      const checkChatMismatch = () => {
        const curChatId = getCurrentChatId();
        if (targetChatId && curChatId && curChatId !== targetChatId) {
          console.warn(`[CineFrame] 聊天档已切换 (${targetChatId} -> ${curChatId})，已中止错档 saveChat`);
          return true;
        }
        return false;
      };
      if (checkChatMismatch()) return false;
      if (isHostMvuExtraAnalysisRunning()) {
        await waitForHostMvuExtraAnalysisSettled({
          maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS,
          shouldAbort: checkChatMismatch,
        });
      }
      if (checkChatMismatch()) return false;
      const curCtx = getCtx();
      if (!curCtx?.saveChat) return true;
      await curCtx.saveChat();
      return true;
    })
    .catch((err) => {
      console.warn('[CineFrame] saveChat failed:', err);
      return false;
    })
    .finally(() => {
      pendingChatSaveCount = Math.max(0, pendingChatSaveCount - 1);
      hasPendingChatSave = pendingChatSaveCount > 0;
    });
  state.saveChatChain = nextSave.catch(() => false);
  return nextSave;
}

/* ============================================================================
 * 全向底座加载与酒馆助手安装
 * ========================================================================== */

async function ensureUniversalBridgeReady() {
  if (window.CineFrame && typeof window.CineFrame.collectTurnContext === 'function') {
    wireBridgeHandlers();
    return true;
  }
  try {
    const data = await apiFetch('/universal-script');
    const code = data?.script?.content || data?.content || '';
    if (code.trim()) {
      const fn = new Function(code);
      fn();
    }
  } catch {
    /* 服务端不可达时回退扩展同源静态脚本 */
  }

  if (!window.CineFrame || typeof window.CineFrame.collectTurnContext !== 'function') {
    try {
      const localUrl = new URL('./cf-universal-bridge.js', import.meta.url).href;
      const resp = await fetch(localUrl);
      if (resp.ok) {
        const code = await resp.text();
        if (code.trim()) {
          new Function(code)();
        }
      }
    } catch {
      /* 保持 null，绝不挂载空壳对象 */
    }
  }

  if (window.CineFrame && typeof window.CineFrame.collectTurnContext === 'function') {
    wireBridgeHandlers();
    return true;
  }
  return false;
}

function resolveTopWindowSafe() {
  if (typeof window === 'undefined') return null;
  try {
    if (window.parent && window.parent !== window && window.parent.SillyTavern) {
      return window.parent;
    }
  } catch {
    /* ignore cross-origin */
  }
  try {
    if (window.top && window.top !== window && window.top.SillyTavern) {
      return window.top;
    }
  } catch {
    /* ignore cross-origin */
  }
  return window;
}

function attachPublicSlotApi() {
  if (typeof window === 'undefined') return;
  const publicApi = {
    drawSlot,
    getSlotState,
    hasSlotImage,
    isSlotRunning,
  };
  window.CineFrame = Object.assign(window.CineFrame || {}, publicApi);
  const topWin = resolveTopWindowSafe();
  if (topWin && topWin !== window) {
    try {
      topWin.CineFrame = Object.assign(topWin.CineFrame || {}, publicApi);
    } catch {
      /* ignore cross-origin */
    }
  }
}

function wireBridgeHandlers() {
  attachPublicSlotApi();
  if (!window.CineFrame || typeof window.CineFrame.collectTurnContext !== 'function') return;
  window.CineFrame.__handlers = {
    draw: ({ mesId, userDemand, wait, source } = {}) => triggerDraw({ mesId, userDemand, wait, source }),
    openWorldbook: async () => {
      workbenchMgr?.open('worldbook');
    },
    openCharacters: async ({ autoScan } = {}) => {
      workbenchMgr?.open('worldbook', { autoScan: Boolean(autoScan) });
    },
    openWorkbench: () => {
      workbenchMgr?.open('director');
    },
  };
  window.CineFrame.registerSlashCommandsOnce?.();
}

async function handleInstallUniversalScript({ silentMissingTavernHelper = false, silentToast = false } = {}) {
  try {
    const data = await apiFetch('/universal-script');
    const scriptObj = data?.script || { content: data?.content || '' };
    const res = installUniversalScriptToTavernHelper(scriptObj);
    if (res?.ok === false) {
      if (!silentMissingTavernHelper && !silentToast) {
        showToast(res.message || '未检测到已启用的酒馆助手扩展', 'err');
      }
      return res;
    }
    if (!silentToast) {
      showToast(`全向底座脚本已${res?.action === 'updated' ? '更新' : '安装'}到酒馆助手`, 'ok');
    }
    syncExtPanelUI();
    return res;
  } catch (err) {
    if (!silentToast) {
      showToast(err.message || '安装全向底座脚本失败', 'err');
    }
    return { ok: false, error: err?.message || '安装全向底座脚本失败' };
  }
}

function ensureUpdateModalCtrl() {
  if (!updateModalCtrl) {
    updateModalCtrl = createUpdateModalController({
      getPrefs,
      savePrefs,
      getUpdateInfo: () => state.updateInfo,
      setUpdateInfo: (info) => {
        state.updateInfo = info;
      },
      showToast,
    });
  }
  return updateModalCtrl;
}

function openUpdateModal(info = null) {
  if (info) {
    state.updateInfo = info;
  }
  const ctrl = ensureUpdateModalCtrl();
  ctrl.open(state.updateInfo);
  return ctrl;
}

async function handleExtBridgeOrUpdateClick() {
  if (state.updateInfo?.hasUpdate === true) {
    openUpdateModal(state.updateInfo);
    return { action: 'opened_modal', updateInfo: state.updateInfo };
  }
  if (state.updateChecking) return { action: 'busy' };
  state.updateChecking = true;
  showToast('正在检查绘幕更新...', 'info');
  try {
    const info = await checkCineFrameUpdate({ manual: true });
    state.updateInfo = info;
    syncExtPanelUI();
    workbenchMgr?.syncUpdateStatus?.();
    if (info?.hasUpdate === true) {
      openUpdateModal(info);
      return { action: 'opened_modal', updateInfo: info };
    }
    const bridgeRes = await handleInstallUniversalScript({
      silentMissingTavernHelper: true,
      silentToast: true,
    });
    if (bridgeRes?.ok === true) {
      showToast(`绘幕已是最新版本 (v${CLIENT_VERSION})，全向底座已同步`, 'ok');
      return { action: 'synced_bridge', updateInfo: info, bridgeRes };
    }
    showToast(`绘幕已是最新版本 (v${CLIENT_VERSION})`, 'ok');
    return { action: 'up_to_date', updateInfo: info, bridgeRes };
  } finally {
    state.updateChecking = false;
  }
}

async function handleWorkbenchCheckUpdate() {
  if (state.updateInfo?.hasUpdate === true) {
    openUpdateModal(state.updateInfo);
    return { action: 'opened_modal', updateInfo: state.updateInfo };
  }
  if (state.updateChecking) return { action: 'busy' };
  state.updateChecking = true;
  showToast('正在检查绘幕更新...', 'info');
  try {
    const info = await checkCineFrameUpdate({ manual: true });
    state.updateInfo = info;
    syncExtPanelUI();
    workbenchMgr?.syncUpdateStatus?.();
    if (info?.hasUpdate === true) {
      openUpdateModal(info);
      return { action: 'opened_modal', updateInfo: info };
    }
    showToast(`绘幕已是最新版本 (v${CLIENT_VERSION})`, 'ok');
    return { action: 'up_to_date', updateInfo: info };
  } finally {
    state.updateChecking = false;
  }
}

async function runBackgroundUpdateCheck() {
  const info = await checkCineFrameUpdate({ manual: false });
  if (!info || info.skipped) return info;
  state.updateInfo = info;
  syncExtPanelUI();
  workbenchMgr?.syncUpdateStatus?.();

  if (info.hasUpdate === true) {
    const targetId = String(info.targetVersionId || info.remoteVersion || info.gitInfo?.currentCommitHash || '').trim();
    const prefs = getPrefs();
    if (targetId && prefs.dismissedUpdateVersion === targetId) {
      return info;
    }
    try {
      if (targetId && globalThis.sessionStorage?.getItem?.(UPDATE_NOTIFIED_SESSION_KEY) === targetId) {
        return info;
      }
      if (targetId) {
        globalThis.sessionStorage?.setItem?.(UPDATE_NOTIFIED_SESSION_KEY, targetId);
      }
    } catch {
      /* ignore sessionStorage errors */
    }
    const verLabel = formatUpdateVersionLabel(info);
    if (typeof window !== 'undefined' && typeof window.toastr?.info === 'function') {
      window.toastr.info(
        '点击查看更新内容并一键升级（无需重输网址）',
        `绘幕 (CineFrame) 发现新版本 ${verLabel}`,
        {
          timeOut: 12000,
          extendedTimeOut: 6000,
          onclick: () => openUpdateModal(info),
        },
      );
    }
  }
  return info;
}

/* ============================================================================
 * 酒馆主接口 (tavern_host) 与 四步混合编排器
 * ========================================================================== */

let warnedHostTokenFloorMax = 0;

async function callTavernHostLlm(messages, { signal, minTokensFloor = 0 } = {}) {
  if (signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }

  const floorNum = Math.max(0, Math.floor(Number(minTokensFloor) || 0));
  const th = getHostTavernHelperObj();
  if (floorNum > warnedHostTokenFloorMax) {
    const ctxNow = getCtx();
    const hostMax = Number(
      ctxNow?.chatCompletionSettings?.openai_max_tokens
      ?? ctxNow?.oai_settings?.openai_max_tokens
      ?? 0,
    );
    if (Number.isFinite(hostMax) && hostMax > 0 && hostMax < floorNum) {
      warnedHostTokenFloorMax = floorNum;
      showToast(`酒馆主接口预设回复上限 (${hostMax}) 低于 ${floorNum}，多帧长内容可能被截断`, 'warn');
    } else if ((!th || typeof th.generateRaw !== 'function') && (!Number.isFinite(hostMax) || hostMax <= 0)) {
      warnedHostTokenFloorMax = floorNum;
      showToast(`当前未检测到酒馆助手 (TavernHelper)，酒馆原生接口不支持自动抬升 max_tokens (${floorNum})，多帧长内容可能截断`, 'warn');
    }
  }

  const runCore = async () => {
    const normalizedMsgs = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && m.content != null && String(m.content).length > 0)
      .map((m) => ({
        role: m.role === 'assistant' || m.role === 'user' ? m.role : 'system',
        content: String(m.content),
      }));

    if (th && typeof th.generateRaw === 'function') {
      const rawOpts = {
        ordered_prompts: normalizedMsgs,
        should_silence: true,
        max_chat_history: 0,
      };
      if (floorNum > 0) {
        rawOpts.custom_api = {
          ...(rawOpts.custom_api && typeof rawOpts.custom_api === 'object' ? rawOpts.custom_api : {}),
          max_tokens: floorNum,
        };
      }
      const res = await th.generateRaw(rawOpts);
      return typeof res === 'string' ? res : String(res?.content || '');
    }

    const ctx = getCtx();
    if (ctx && typeof ctx.generateQuietPrompt === 'function') {
      const mergedPrompt = normalizedMsgs
        .map((m) => `[${String(m.role || 'system').toUpperCase()}]\n${String(m.content || '')}`)
        .join('\n\n---\n\n');
      let res;
      try {
        // 优先使用标准位置参数签名 (quietPrompt, quietToLoud, skipWIAN)，避免位置参数函数把对象字符串化为 [object Object]
        res = await ctx.generateQuietPrompt(mergedPrompt, false, true);
      } catch (err) {
        res = await ctx.generateQuietPrompt({
          quietPrompt: mergedPrompt,
          quietToLoud: false,
          skipWIAN: true,
        });
      }
      return String(res || '');
    }

    throw new Error('酒馆主接口与 TavernHelper.generateRaw 均不可用，请在「接口与通道」配置独立大模型档案');
  };

  if (!signal) return runCore();

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('已取消', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    runCore().then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function getSlotProvider(stepNum) {
  const slots = state.serverConfig.llm?.slots || {};
  if (stepNum === 'writer') {
    return slots.writer || slots.step1 || 'tavern_host';
  }
  if (stepNum === 1 || stepNum === 'step1') {
    return slots.step1 || slots.writer || 'tavern_host';
  }
  const key = typeof stepNum === 'string' && stepNum.startsWith('step') ? stepNum : `step${stepNum}`;
  return slots[key] || 'tavern_host';
}

function collectRecentChatMessages(limit = 8) {
  const ctx = getCtx();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const out = [];
  for (let i = chat.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const m = chat[i];
    if (!m || m.is_system) continue;
    const raw = Array.isArray(m.swipes) && Number.isInteger(m.swipe_id) && typeof m.swipes[m.swipe_id] === 'string'
      ? m.swipes[m.swipe_id]
      : String(m.mes || '');
    const cleaned = window.CineFrame?.stripNoiseText ? window.CineFrame.stripNoiseText(raw) : raw.trim();
    if (!cleaned) continue;
    out.unshift({
      role: m.is_user ? 'user' : 'assistant',
      name: m.name || (m.is_user ? (ctx?.name1 || '玩家') : (ctx?.name2 || '角色')),
      content: cleaned.length > 900 ? `${cleaned.slice(0, 900)}...` : cleaned,
    });
  }
  return out;
}

function collectRecentShots(chat, beforeMesId, limit = 2) {
  if (!Array.isArray(chat) || !chat.length) return [];
  const upperBound = Number.isInteger(beforeMesId) && beforeMesId >= 0
    ? Math.min(beforeMesId - 1, chat.length - 1)
    : chat.length - 1;
  const results = [];
  for (let i = upperBound; i >= 0 && results.length < limit; i -= 1) {
    const mes = chat[i];
    if (!mes?.extra?.cineframe) continue;
    const swipeId = getMessageSwipeId(mes);
    const swipeBucket = mes.extra.cineframe.swipes?.[String(swipeId)];
    const slots = Array.isArray(swipeBucket?.slots) ? swipeBucket.slots : [];
    let pickedShot = '';
    let pickedAngle = '';
    for (let sIdx = slots.length - 1; sIdx >= 0; sIdx -= 1) {
      const slot = slots[sIdx];
      const versions = Array.isArray(slot?.versions) ? slot.versions : [];
      const activeVer = versions.find((v) => v.id === slot.activeVersionId) || versions[versions.length - 1] || slot;
      const sb = activeVer?.storyboard || activeVer?.sceneState || {};
      const frame = Array.isArray(sb?.frames) ? sb.frames[0] : (Array.isArray(sb) ? sb[0] : sb);
      if (!frame || typeof frame !== 'object') continue;
      const shot = String(frame.camera?.shot || frame.shot || '').trim();
      const angle = String(frame.camera?.angle || frame.angle || '').trim();
      if (shot || angle) {
        pickedShot = shot;
        pickedAngle = angle;
        break;
      }
    }
    if (pickedShot || pickedAngle) {
      results.push({ mesId: i, shot: pickedShot, angle: pickedAngle });
    }
  }
  return results;
}

function normalizeServerFrameToVersion(frame, extraMeta = {}) {
  const imgUrl = frame.imageUrl || frame.url || (
    frame.cardSlug && frame.imageId
      ? `/api/plugins/cineframe/gallery/file/${encodeURIComponent(frame.cardSlug)}/${encodeURIComponent(frame.imageId)}`
      : ''
  );
  const resolvedSize = frame.size ?? frame.promptPack?.size ?? extraMeta.size ?? '';
  const resolvedRating = frame.rating ?? frame.promptPack?.rating ?? extraMeta.rating ?? '';
  const resolvedFrameId = frame.frameId ?? frame.frame_id ?? frame.promptPack?.frame_id ?? extraMeta.frameId ?? '';
  const resolvedTitle = frame.title ?? frame.promptPack?.title ?? extraMeta.title ?? '';
  return {
    id: String(frame.id || frame.imageId || `cf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    imageId: String(frame.imageId || frame.id || ''),
    cardSlug: String(frame.cardSlug || extraMeta.cardSlug || ''),
    imageUrl: imgUrl,
    seed: frame.seed ?? '',
    engine: frame.engine || extraMeta.engine || state.serverConfig.activeEngine || 'nai',
    chainId: frame.chainId || extraMeta.chainId || '',
    createdAt: frame.createdAt || Date.now(),
    ...(resolvedSize ? { size: resolvedSize } : {}),
    ...(resolvedRating ? { rating: resolvedRating } : {}),
    ...(resolvedFrameId ? { frameId: resolvedFrameId } : {}),
    ...(resolvedTitle ? { title: resolvedTitle } : {}),
    storyboard: frame.storyboard || extraMeta.storyboard || {},
    baseCaption: frame.baseCaption ?? frame.promptPack?.base_caption ?? extraMeta.baseCaption ?? '',
    charCaptions: frame.charCaptions || frame.promptPack?.char_captions || extraMeta.charCaptions || [],
    negativePrompt: frame.negativePrompt ?? frame.promptPack?.negative_prompt ?? extraMeta.negativePrompt ?? '',
  };
}

function findLegacySlotEntry(mes, swipeId, mesId, slotGroupId) {
  const key = String(swipeId ?? getMessageSwipeId(mes));
  const list = mes?.extra?.forgeDirector?.swipes?.[key]?.slots;
  if (!Array.isArray(list)) return { list: null, slot: null, index: -1 };
  const mesKey = mesId !== '' && mesId !== undefined && mesId !== null ? String(mesId) : 'x';
  const targetGid = String(slotGroupId || '').trim();
  const index = list.findIndex((s, idx) => {
    if (!s || typeof s !== 'object') return false;
    const derived = String(s.slotGroupId || (s.id ? `legacy_${s.id}` : `legacy_fd_${mesKey}_${key}_${idx}`)).trim();
    return derived === targetGid;
  });
  return { list, slot: index >= 0 ? list[index] : null, index };
}

function getFrameIdentityUrl(frameLike) {
  if (!frameLike || typeof frameLike !== 'object') return '';
  return String(frameLike.imageUrl || frameLike.url || frameLike.stImageUrl || frameLike.filePath || '').trim();
}

function hasImageInSwipeBucket(mes, swipeId, imageId, fallbackFrame = null) {
  if (!mes) return false;
  const targetId = String(imageId || '').trim();
  const targetUrl = getFrameIdentityUrl(fallbackFrame);
  if (!targetId && !targetUrl) return false;
  const bucket = getCineframeSwipeBucket(mes, swipeId, false);
  const slots = Array.isArray(bucket?.slots) ? bucket.slots : [];
  for (const slot of slots) {
    const versions = Array.isArray(slot?.versions) ? slot.versions : [];
    if (versions.some((v) => {
      if (!v || typeof v !== 'object') return false;
      const vid = String(v.imageId || v.id || '').trim();
      if (targetId && vid && vid === targetId) return true;
      if (!targetId && targetUrl) {
        const vUrl = getFrameIdentityUrl(v);
        if (vUrl && vUrl === targetUrl) return true;
      }
      return false;
    })) {
      return true;
    }
  }
  return false;
}

function hasAckedJobId(mes, jobId) {
  const jid = String(jobId || '').trim();
  if (!mes || !jid) return false;
  const list = mes?.extra?.cineframe?.__ackedJobIds;
  return Array.isArray(list) && list.includes(jid);
}

function recordAckedJobId(mes, jobId) {
  const jid = String(jobId || '').trim();
  if (!mes || !jid) return false;
  if (!mes.extra || typeof mes.extra !== 'object') mes.extra = {};
  if (!mes.extra.cineframe || typeof mes.extra.cineframe !== 'object') {
    mes.extra.cineframe = { swipes: {} };
  }
  if (!Array.isArray(mes.extra.cineframe.__ackedJobIds)) {
    mes.extra.cineframe.__ackedJobIds = [];
  }
  const list = mes.extra.cineframe.__ackedJobIds;
  if (!list.includes(jid)) {
    list.push(jid);
    if (list.length > 60) {
      list.splice(0, list.length - 60);
    }
    return true;
  }
  return false;
}

function removeAckedJobId(mes, jobId) {
  const jid = String(jobId || '').trim();
  const list = mes?.extra?.cineframe?.__ackedJobIds;
  if (!jid || !Array.isArray(list)) return false;
  const idx = list.indexOf(jid);
  if (idx >= 0) {
    list.splice(idx, 1);
    return true;
  }
  return false;
}

function trackInFlightAckSave(jobId, savePromise) {
  const jid = String(jobId || '').trim();
  if (!jid || !savePromise) return savePromise;
  const tracked = Promise.resolve(savePromise)
    .then((v) => v !== false, () => false)
    .finally(() => {
      if (state.inFlightAckSaveMap.get(jid) === tracked) {
        state.inFlightAckSaveMap.delete(jid);
      }
    });
  state.inFlightAckSaveMap.set(jid, tracked);
  return tracked;
}

function ackServerJob(serverJobId) {
  const jid = String(serverJobId || '').trim();
  if (!jid) return Promise.resolve(null);
  return apiFetch(`/jobs/${encodeURIComponent(jid)}/ack`, {
    method: 'POST',
    timeoutMs: 8000,
  }).catch(() => null);
}

function upsertResultsIntoMessage({
  mesId,
  targetUid = '',
  expectedChatId = '',
  swipeId,
  slotGroupId = '',
  items = [],
  ackJobId = '',
}) {
  const ctx = getCtx();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const curChatId = getCurrentChatId();
  const resolvedByUid = targetUid ? resolveMesIndexByUid(chat, targetUid, -1) : -1;
  if (resolvedByUid < 0 && expectedChatId && curChatId && expectedChatId !== curChatId) {
    console.warn(`[CineFrame] 聊天已切换 (${expectedChatId} -> ${curChatId})，放弃写入过期生图结果`);
    return { ok: false, writtenCount: 0, reason: 'chat_changed', savePromise: Promise.resolve() };
  }
  const resolvedMesId = resolvedByUid >= 0 ? resolvedByUid : resolveMesIndexByUid(chat, '', mesId);
  const mes = resolvedMesId >= 0 ? chat[resolvedMesId] : null;
  if (!mes) {
    console.warn('[CineFrame] 目标消息已被删除或不存在，已放弃回写防错位');
    return { ok: false, writtenCount: 0, reason: 'mes_missing', savePromise: Promise.resolve() };
  }
  if (targetUid) ensureMessageUid(mes);
  const bucket = getCineframeSwipeBucket(mes, swipeId, true);
  const list = Array.isArray(items) ? items : [];
  let writtenCount = 0;

  const normalizedDefaultSlotGroupId = String(slotGroupId || '').trim();
  const isGenericFloorDefaultSlot = isFloorDefaultSlotGroupId(normalizedDefaultSlotGroupId);
  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx] || {};
    const frame = item.frame || item;
    const ver = normalizeServerFrameToVersion(frame);
    if ((ver.imageId || getFrameIdentityUrl(ver)) && hasImageInSwipeBucket(mes, swipeId, ver.imageId, ver)) {
      continue;
    }

    const itemSlotGroupId = item.slotGroupId !== undefined
      ? String(item.slotGroupId || '').trim()
      : (isGenericFloorDefaultSlot ? (idx === 0 ? normalizedDefaultSlotGroupId : '') : normalizedDefaultSlotGroupId);
    const anchorQuote = item.anchorQuote || '';
    const anchorFingerprint = item.anchorFingerprint || '';

    let slot = itemSlotGroupId
      ? bucket.slots.find((s) => String(s?.slotGroupId || '').trim() === itemSlotGroupId)
      : null;

    const applySlotOverrides = (targetSlot, src) => {
      if (!targetSlot || !src) return;
      const textOv = String(src.targetTextOverride || '');
      if (textOv.trim()) targetSlot.targetTextOverride = textOv;
      const sizeOv = String(src.sizeModeOverride || '').trim();
      if (sizeOv) targetSlot.sizeModeOverride = sizeOv;
      const wOv = Number(src.widthOverride);
      if (Number.isFinite(wOv) && wOv > 0) targetSlot.widthOverride = wOv;
      const hOv = Number(src.heightOverride);
      if (Number.isFinite(hOv) && hOv > 0) targetSlot.heightOverride = hOv;
      const scopeOv = String(src.characterScopeOverride || '').trim();
      if (scopeOv) targetSlot.characterScopeOverride = normalizeCharacterScope(scopeOv, 'all');
      if (src.persistMaxFramesOverride !== false) {
        const mfOv = Number(src.maxFramesOverride);
        if (Number.isFinite(mfOv) && mfOv > 0) targetSlot.maxFramesOverride = normalizeMaxFrames(mfOv, 1);
      }
    };

    if (!slot) {
      const migratedLegacyVersions = [];
      let inheritedAnchorText = anchorQuote;
      let inheritedAnchorFp = anchorFingerprint;
      if (itemSlotGroupId) {
        const { slot: legacySlot } = findLegacySlotEntry(mes, swipeId, resolvedMesId, itemSlotGroupId);
        if (legacySlot) {
          inheritedAnchorText = inheritedAnchorText || legacySlot.anchorText || '';
          inheritedAnchorFp = inheritedAnchorFp || legacySlot.anchorFingerprint || '';
          if (Array.isArray(legacySlot.versions) && legacySlot.versions.length > 0) {
            for (const lv of legacySlot.versions) {
              if (lv && typeof lv === 'object') migratedLegacyVersions.push({ ...lv });
            }
          } else if (legacySlot.imageUrl || legacySlot.url || legacySlot.filePath || legacySlot.imageId) {
            migratedLegacyVersions.push(normalizeServerFrameToVersion(legacySlot));
          }
        }
      }
      const createdSlotId = itemSlotGroupId
        || `${AUTO_ANON_SLOT_PREFIX}${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      const isItemNamed = Boolean(itemSlotGroupId) && !isFloorDefaultSlotGroupId(itemSlotGroupId);
      slot = {
        slotGroupId: createdSlotId,
        slotKind: isItemNamed ? 'named' : 'default',
        anchorText: inheritedAnchorText,
        anchorFingerprint: inheritedAnchorFp,
        activeVersionId: ver.id,
        versions: [...migratedLegacyVersions, ver],
      };
      applySlotOverrides(slot, item);
      bucket.slots.push(slot);
    } else {
      if (!Array.isArray(slot.versions)) slot.versions = [];
      slot.versions.push(ver);
      slot.activeVersionId = ver.id;
      if (anchorQuote && !slot.anchorText) slot.anchorText = anchorQuote;
      applySlotOverrides(slot, item);
    }

    state.dirtyHosts.add(`${resolvedMesId}:${slot.slotGroupId}`);
    writtenCount += 1;
  }

  const ackRecorded = ackJobId ? recordAckedJobId(mes, ackJobId) : false;
  if (writtenCount > 0 || ackRecorded) {
    ensureMessageUid(mes);
    const saveChatId = resolvedByUid >= 0 ? curChatId : (expectedChatId || curChatId);
    const savePromise = persistChatSafely(saveChatId).then((savedOk) => {
      if (savedOk === false && ackRecorded) {
        removeAckedJobId(mes, ackJobId);
      }
      return savedOk !== false;
    });
    if (ackJobId) {
      trackInFlightAckSave(ackJobId, savePromise);
    }
    if (writtenCount > 0) {
      for (const item of list) {
        const sId = item?.slotGroupId !== undefined ? String(item.slotGroupId || '').trim() : normalizedDefaultSlotGroupId;
        pushSlotStateToFloorIframes(resolvedMesId, swipeId, sId);
      }
    }
    scheduleReconcile();
    return { ok: true, writtenCount, mesId: resolvedMesId, savePromise };
  }
  const existingAckSave = ackJobId ? (state.inFlightAckSaveMap.get(ackJobId) || Promise.resolve(true)) : Promise.resolve(true);
  return { ok: true, writtenCount: 0, mesId: resolvedMesId, savePromise: existingAckSave };
}

function upsertResultIntoMessage({
  mesId,
  targetUid = '',
  expectedChatId = '',
  swipeId,
  slotGroupId,
  frame,
  anchorQuote,
  anchorFingerprint,
  ackJobId = '',
}) {
  const res = upsertResultsIntoMessage({
    mesId,
    targetUid,
    expectedChatId,
    swipeId,
    slotGroupId,
    ackJobId,
    items: [{ frame, slotGroupId, anchorQuote, anchorFingerprint }],
  });
  return Boolean(res?.ok);
}

function updateJobState(localJobId, patch) {
  const job = state.activeJobs.get(localJobId);
  if (!job) return;
  Object.assign(job, patch);
  state.dirtyHosts.add(`${job.mesId}:job_${localJobId}`);
  pushSlotStateToFloorIframes(job.mesId, job.swipeId, job.slotGroupId || '');
  scheduleReconcile();
  workbenchMgr?.renderIfOpen?.();
}

function sleepWithAbort(ms, signal, wakeTarget = null) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new DOMException('已取消', 'AbortError'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (wakeTarget && wakeTarget.wakePoll === onWake) {
        wakeTarget.wakePoll = null;
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(new DOMException('已取消', 'AbortError'));
    };
    const onWake = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    if (wakeTarget) wakeTarget.wakePoll = onWake;
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function enrichCharCaptionsWithExpFrame(rawCharCaptions, expFrame, sbFrame) {
  const list = Array.isArray(rawCharCaptions) ? rawCharCaptions : [];
  const expChars = Array.isArray(expFrame?.characters)
    ? expFrame.characters
    : (Array.isArray(expFrame?.char_captions) ? expFrame.char_captions : []);
  const sbSubs = Array.isArray(sbFrame?.subjects) ? sbFrame.subjects : [];
  return list.map((cc, i) => {
    if (!cc || typeof cc !== 'object') return cc;
    const expC = expChars[i] && typeof expChars[i] === 'object' ? expChars[i] : {};
    const sbS = sbSubs[i] && typeof sbSubs[i] === 'object' ? sbSubs[i] : {};
    return {
      ...cc,
      ...(cc.name || expC.name || sbS.name ? { name: cc.name || expC.name || sbS.name } : {}),
      ...(cc.uc !== undefined ? { uc: cc.uc } : (expC.uc !== undefined ? { uc: expC.uc } : {})),
    };
  });
}

function buildBatchItemsFromServerJob({
  images = [],
  storyboard = null,
  expandedFrames = null,
  slotGroupId = '',
  cardSlug = '',
  engine = '',
  chainId = '',
  overrides = {},
  persistMaxFramesOverride = true,
  mes = null,
  swipeId = 0,
  skipExisting = false,
} = {}) {
  const sbFrames = Array.isArray(storyboard?.frames)
    ? storyboard.frames
    : (Array.isArray(storyboard) ? storyboard : (storyboard ? [storyboard] : []));
  const expFrames = Array.isArray(expandedFrames?.frames)
    ? expandedFrames.frames
    : (Array.isArray(expandedFrames) ? expandedFrames : (expandedFrames ? [expandedFrames] : []));
  const resolvedSlotGroupId = String(slotGroupId || '').trim();
  const isNamedPortalOrCustomSlot = Boolean(
    resolvedSlotGroupId && !isFloorDefaultSlotGroupId(resolvedSlotGroupId),
  );
  const items = [];
  const seenInBatch = new Set();
  for (let idx = 0; idx < images.length; idx += 1) {
    const img = images[idx];
    if (!img) continue;
    const imgId = String(img?.imageId || img?.id || '').trim();
    const imgIdentityUrl = getFrameIdentityUrl(img);
    const batchKey = imgId ? `id:${imgId}` : (imgIdentityUrl ? `url:${imgIdentityUrl}` : '');
    if (batchKey) {
      if (seenInBatch.has(batchKey)) continue;
      seenInBatch.add(batchKey);
    }
    if (skipExisting && mes && (imgId || imgIdentityUrl) && hasImageInSwipeBucket(mes, swipeId, imgId, img)) {
      continue;
    }
    const sbFrame = sbFrames[idx] || sbFrames[0] || {};
    const expFrame = expFrames[idx] || expFrames[0] || {};
    const rawCharCaptions = img.charCaptions ?? expFrame?.char_captions ?? expFrame?.characters;
    const enrichedCharCaptions = enrichCharCaptionsWithExpFrame(rawCharCaptions, expFrame, sbFrame);
    const applyOverride = idx === 0;
    const ovText = String(overrides.targetTextOverride || '');
    const ovSize = String(overrides.sizeModeOverride || '').trim();
    const ovW = Number(overrides.widthOverride);
    const ovH = Number(overrides.heightOverride);
    const ovScope = String(overrides.characterScopeOverride || '').trim();
    const ovMf = Number(overrides.maxFramesOverride);
    items.push({
      slotGroupId: isNamedPortalOrCustomSlot ? resolvedSlotGroupId : (idx === 0 ? resolvedSlotGroupId : ''),
      ...(applyOverride && ovText.trim() ? { targetTextOverride: ovText } : {}),
      ...(applyOverride && ovSize ? { sizeModeOverride: ovSize } : {}),
      ...(applyOverride && Number.isFinite(ovW) && ovW > 0 ? { widthOverride: ovW } : {}),
      ...(applyOverride && Number.isFinite(ovH) && ovH > 0 ? { heightOverride: ovH } : {}),
      ...(applyOverride && ovScope ? { characterScopeOverride: ovScope } : {}),
      ...(applyOverride && persistMaxFramesOverride && Number.isFinite(ovMf) && ovMf > 0
        ? { maxFramesOverride: normalizeMaxFrames(ovMf, 1) }
        : {}),
      persistMaxFramesOverride,
      frame: {
        ...img,
        cardSlug: img.cardSlug || cardSlug || '',
        engine: img.engine || engine || '',
        chainId: img.chainId || chainId || '',
        size: img.size ?? expFrame?.size ?? sbFrame?._sizeModeOverride ?? '',
        rating: img.rating ?? expFrame?.rating ?? sbFrame?.rating ?? '',
        frameId: img.frameId ?? expFrame?.frame_id ?? sbFrame?.frame_id ?? '',
        title: img.title ?? expFrame?.title ?? sbFrame?.title ?? '',
        storyboard: img.storyboard || sbFrame,
        baseCaption: img.baseCaption ?? expFrame?.base_caption,
        charCaptions: enrichedCharCaptions,
        negativePrompt: img.negativePrompt ?? expFrame?.negative_prompt ?? expFrame?.negative_extra,
      },
      anchorQuote: sbFrame?.anchor_quote || img.anchorQuote || '',
      anchorFingerprint: img.anchorFingerprint || '',
    });
  }
  return items;
}

async function runStageViaHost({ stage, payload, job }) {
  if (job?.cancelled || job?.signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }
  const enrichedPayload = {
    ...(payload || {}),
    chatId: payload?.chatId ?? job?.chatId ?? getCurrentChatId() ?? '',
    mesId: payload?.mesId ?? job?.mesId ?? null,
  };
  const built = await apiFetch('/stages/build-prompt', {
    method: 'POST',
    body: { stage, ...enrichedPayload },
    signal: job?.signal,
  });
  if (built?.skip || built?.skipped) return built;
  if (job?.cancelled || job?.signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }

  const messages = Array.isArray(built?.messages) ? built.messages : [];
  if (!messages.length) throw new Error(`阶段 ${stage} 未返回提示词消息`);

  const minTokensFloor = Number(built?.minTokensFloor) || 0;
  const rawOutput = await callTavernHostLlm(messages, {
    signal: job?.signal,
    minTokensFloor,
  });
  if (job?.cancelled || job?.signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }

  try {
    return await apiFetch('/stages/parse-output', {
      method: 'POST',
      body: { stage, rawOutput, ...enrichedPayload },
      signal: job?.signal,
    });
  } catch (err) {
    if (minTokensFloor > 0 && /json|截断|解析/i.test(String(err?.message || ''))) {
      err.message = `${err.message}（建议检查酒馆主接口预设 max_tokens ≥ ${minTokensFloor} 或改用独立大模型）`;
    }
    throw err;
  }
}

async function waitForServerJobCompletion(serverJobId, localJobId, { maxFrames = 0 } = {}) {
  state.serverJobMap.set(serverJobId, localJobId);
  const localAtStart = state.activeJobs.get(localJobId);
  const framesCount = Math.max(1, Math.min(4, Number(maxFrames || localAtStart?.maxFrames || 1) || 1));
  const DEADLINE_MS = Math.max(240000, 180000 + framesCount * 210000);
  const MAX_CONSECUTIVE_POLL_ERRORS = Math.max(24, framesCount * 8);
  let lastProgressAt = Date.now();
  let lastProgressSig = '';
  let consecutiveErrors = 0;
  let terminalReached = false;
  let cancelRequested = false;

  const requestServerCancel = () => {
    if (cancelRequested || terminalReached) return;
    cancelRequested = true;
    apiFetch(`/jobs/${encodeURIComponent(serverJobId)}/cancel`, {
      method: 'POST',
      timeoutMs: 8000,
    }).catch(() => {});
  };

  const handleServerSnapshot = (sj) => {
    const sig = `${sj?.updatedAt || ''}|${sj?.step || ''}|${sj?.message || sj?.progressText || ''}|${Array.isArray(sj?.images) ? sj.images.length : 0}`;
    if (sig !== lastProgressSig) {
      lastProgressSig = sig;
      lastProgressAt = Date.now();
    }
    if (sj?.step) {
      updateJobState(localJobId, {
        step: sj.step,
        message: sj.message || sj.progressText || `正在执行第 ${sj.step} 步...`,
        ...(sj.storyboard ? { storyboard: sj.storyboard } : {}),
        ...(sj.expandedFrames ? { expandedFrames: sj.expandedFrames } : {}),
      });
    }
    if (sj?.status === 'done' || sj?.status === 'completed' || sj?.status === 'paused' || sj?.status === 'skipped') {
      terminalReached = true;
      return { done: true, result: sj.result || sj };
    }
    if (sj?.status === 'failed' || sj?.status === 'error') {
      terminalReached = true;
      throw Object.assign(new Error(sj.error || '服务端任务失败'), {
        isServerTerminalError: true,
        images: Array.isArray(sj.images) ? sj.images : [],
        serverJob: sj,
      });
    }
    if (sj?.status === 'cancelled') {
      terminalReached = true;
      throw Object.assign(new Error('已取消'), {
        isUserCancelled: true,
        images: Array.isArray(sj.images) ? sj.images : [],
        serverJob: sj,
      });
    }
    return { done: false };
  };

  try {
    while (Date.now() - lastProgressAt < DEADLINE_MS) {
      const local = state.activeJobs.get(localJobId);
      if (!local || local.cancelled || local.signal?.aborted) {
        requestServerCancel();
        throw Object.assign(new Error('已取消'), { isUserCancelled: true });
      }
      if (local.serverTerminalResult) {
        const handled = handleServerSnapshot(local.serverTerminalResult);
        if (handled.done) return handled.result;
      }

      try {
        const res = await apiFetch(`/jobs/${encodeURIComponent(serverJobId)}`, {
          signal: local.signal,
          timeoutMs: 15000,
        });
        consecutiveErrors = 0;
        const sj = res?.job || res;
        const handled = handleServerSnapshot(sj);
        if (handled.done) return handled.result;
        await sleepWithAbort(900, local.signal, local);
      } catch (pollErr) {
        if (pollErr?.isServerTerminalError || pollErr?.isUserCancelled) {
          throw pollErr;
        }
        if (local.cancelled || local.signal?.aborted) {
          requestServerCancel();
          throw Object.assign(new Error('已取消'), { isUserCancelled: true });
        }
        if (local.serverTerminalResult) {
          const handled = handleServerSnapshot(local.serverTerminalResult);
          if (handled.done) return handled.result;
        }
        if (pollErr?.status === 404) {
          throw pollErr;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors > MAX_CONSECUTIVE_POLL_ERRORS) {
          throw Object.assign(
            new Error(pollErr?.message || '网络连接波动，任务仍在后台运行或等待恢复'),
            { isTransientNetworkExhausted: true, cause: pollErr },
          );
        }
        const backoffMs = Math.min(10000, Math.round(900 * Math.pow(1.4, consecutiveErrors - 1)));
        const remainingMs = DEADLINE_MS - (Date.now() - lastProgressAt);
        if (remainingMs <= 0) break;
        await sleepWithAbort(Math.min(backoffMs, remainingMs), local.signal, local);
      }
    }
    const localAtEnd = state.activeJobs.get(localJobId);
    if (localAtEnd?.serverTerminalResult) {
      const handled = handleServerSnapshot(localAtEnd.serverTerminalResult);
      if (handled.done) return handled.result;
    }
    requestServerCancel();
    throw Object.assign(new Error('生成任务超时'), { isHardTimeout: true });
  } catch (err) {
    const localNow = state.activeJobs.get(localJobId);
    if (!terminalReached && (localNow?.cancelled || localNow?.signal?.aborted || err?.isHardTimeout)) {
      requestServerCancel();
    }
    if (err?.name === 'AbortError' || err?.isUserCancelled) {
      if (err && typeof err === 'object') {
        err.isUserCancelled = true;
        throw err;
      }
      throw Object.assign(new Error('已取消'), { isUserCancelled: true });
    }
    throw err;
  }
}

function parseExplicitFloorIndex(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) ? n : NaN;
}

async function flushWorldbookDraftForDraw({ skipPendingSaveWait = false } = {}) {
  if (!skipPendingSaveWait && state.pendingWbSavePromise) {
    await state.pendingWbSavePromise.catch(() => {});
  }
  if (state.writerBusy) {
    return { ok: true, skipped: true };
  }
  if (!state.wbDirty || !state.editingWorldbook?.id) {
    return { ok: true };
  }
  if (typeof state.flushDirtyWorldbook === 'function') {
    return state.flushDirtyWorldbook({ silent: true });
  }
  const entries = Array.isArray(state.editingWorldbook.entries) ? state.editingWorldbook.entries : [];
  if (entries.some((e) => e && e.kind === 'character' && (e._pendingEmptyName || !String(e.name || '').trim()))) {
    return {
      ok: false,
      skipped: true,
      validationFailed: true,
      error: new Error('存在未填写角色名的角色条目'),
    };
  }
  try {
    const res = await apiFetch(`/worldbooks/${encodeURIComponent(state.editingWorldbook.id)}`, {
      method: 'PUT',
      body: { worldbook: state.editingWorldbook },
    });
    state.unsavedWorldbookDrafts.delete(state.editingWorldbook.id);
    if (res?.worldbook?.id) state.unsavedWorldbookDrafts.delete(res.worldbook.id);
    applyWorldbookSyncResult(res, { updateEditing: true });
    await resolveWorldbookForCurrentCard({ preserveViewing: true, skipPendingSaveWait: true });
    state.wbDirty = false;
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err };
  }
}

function checkStep4KeyReady(effectivePauseMode = 'none') {
  const mode = effectivePauseMode === 'step2_next' ? 'none' : effectivePauseMode;
  if (mode !== 'none') return true;
  const prefs = getPrefs();
  const srv = state.serverConfig;
  const engine = prefs.engineOverride || srv.activeEngine || 'nai';
  const naiCfg = srv.nai || {};
  const hasNaiKey = Boolean(
    String(naiCfg.apiKey || '').trim()
    || (Array.isArray(naiCfg.keys) && naiCfg.keys.some((k) => String(k || '').trim())),
  );
  if (engine === 'nai' && !hasNaiKey) {
    const msg = '请先在「接口与通道」填写 NovelAI API 密钥（或切换至 ComfyUI）';
    showToast(msg, 'err');
    workbenchMgr?.open('channels', { notice: msg });
    return false;
  }
  return true;
}

async function executePipeline({
  mesId,
  swipeId,
  slotGroupId = '',
  anchorHint = '',
  userDemand = '',
  targetTextOverride = '',
  sizeModeOverride = '',
  widthOverride = 0,
  heightOverride = 0,
  characterScopeOverride = '',
  characterScope = '',
  maxFramesOverride = 0,
  maxFrames = 0,
  persistMaxFramesOverride = true,
  startStep = 1,
  stopAfterStep = 4,
  storyboard = null,
  baseStoryboard = null,
  expandedFrames = null,
  seed = '',
  forceNew = false,
  isAuto = false,
  autoDedupKey = '',
  skipPreMvuWait = false,
  pauseModeOverride = undefined,
  isSandbox = false,
  sandboxContext = null,
}) {
  const autoDedupKeys = new Set(autoDedupKey ? [autoDedupKey] : []);
  const rollbackAutoDedup = () => {
    for (const key of autoDedupKeys) {
      state.autoDrawnKeys.delete(key);
    }
  };

  const prefs = getPrefs();
  const srv = state.serverConfig;
  const engine = prefs.engineOverride || srv.activeEngine || 'nai';
  const chainId = (prefs.chainOverride !== undefined && prefs.chainOverride !== '')
    ? prefs.chainOverride
    : (srv.activeChainId || '2.5d串');
  const normalizedTargetTextOverride = String(targetTextOverride || '');
  const isOverrideSlot = Boolean(normalizedTargetTextOverride.trim());
  const isNamedSlot = Boolean(String(slotGroupId || '').trim());
  const rawExplicitMaxFrames = Number(maxFramesOverride || maxFrames);
  const hasExplicitMaxFramesOverride = Number.isFinite(rawExplicitMaxFrames) && rawExplicitMaxFrames > 0;
  const sbFrameCount = (startStep >= 3 && Array.isArray(storyboard?.frames)) ? storyboard.frames.length : 0;
  const expFrameCount = (startStep === 4 && Array.isArray(expandedFrames)) ? expandedFrames.length : 0;
  const inferredContinuationFrames = expFrameCount > 0 ? expFrameCount : sbFrameCount;
  const effectiveMaxFrames = hasExplicitMaxFramesOverride
    ? normalizeMaxFrames(rawExplicitMaxFrames, 1)
    : (inferredContinuationFrames > 0
      ? normalizeMaxFrames(inferredContinuationFrames, 1)
      : ((isNamedSlot || isOverrideSlot) ? 1 : normalizeMaxFrames(prefs.maxFrames, 1)));
  const shouldPersistMaxFramesOverride = Boolean(
    persistMaxFramesOverride !== false && (hasExplicitMaxFramesOverride || isNamedSlot || isOverrideSlot),
  );
  const cleanSizeModeOverride = String(sizeModeOverride || '').trim();
  const hasWidthOverride = Number.isFinite(Number(widthOverride)) && Number(widthOverride) > 0;
  const hasHeightOverride = Number.isFinite(Number(heightOverride)) && Number(heightOverride) > 0;
  const sizeMode = cleanSizeModeOverride || ((hasWidthOverride && hasHeightOverride) ? 'custom' : (prefs.sizeMode || prefs.resolutionMode || 'auto'));
  const enrichmentLevel = prefs.enrichmentLevel || srv.enrichmentLevel || 'cinematic';
  const promptFormat = prefs.promptFormat || srv.promptFormat || 'mixed';
  const ratingCap = srv.ratingCap || 'X';
  const effectivePauseMode = isSandbox ? 'none' : (pauseModeOverride !== undefined ? pauseModeOverride : (prefs.pauseMode || 'none'));
  const customWidth = hasWidthOverride ? Number(widthOverride) : (Number(prefs.customWidth) || 832);
  const customHeight = hasHeightOverride ? Number(heightOverride) : (Number(prefs.customHeight) || 1216);
  const rawScopeOverride = String(characterScopeOverride || characterScope || '').trim();
  const cleanScopeOverride = rawScopeOverride ? normalizeCharacterScope(rawScopeOverride, '') : '';
  const hasExplicitScopeOverride = Boolean(cleanScopeOverride);
  const effectiveCharacterScope = cleanScopeOverride
    || (isOverrideSlot ? 'all' : normalizeCharacterScope(prefs.characterScope, 'all'));
  if (!isSandbox && stopAfterStep === 4 && !checkStep4KeyReady(effectivePauseMode)) {
    rollbackAutoDedup();
    return { ok: false, missingNaiKey: true };
  }

  const localJobId = `cfj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const ctx = getCtx();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const parsedMesId = parseExplicitFloorIndex(mesId);
  let initialMesId = -1;
  if (!isSandbox) {
    if (parsedMesId !== null) {
      if (Number.isNaN(parsedMesId) || parsedMesId < 0 || parsedMesId >= chat.length) {
        rollbackAutoDedup();
        const msg = chat.length > 0
          ? `楼层号 #${mesId} 超出当前聊天范围（有效范围 0~${chat.length - 1}）`
          : '当前没有聊天记录可供配图';
        showToast(msg, 'err');
        return { ok: false, error: msg };
      }
      initialMesId = parsedMesId;
    } else if (chat.length > 0) {
      for (let i = chat.length - 1; i >= 0; i -= 1) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system) {
          initialMesId = i;
          break;
        }
      }
      if (initialMesId < 0) initialMesId = chat.length - 1;
    }
  }

  const initialMes = initialMesId >= 0 ? chat[initialMesId] : null;
  const initialSwipeId = Number.isInteger(swipeId)
    ? swipeId
    : (initialMes ? getMessageSwipeId(initialMes) : 0);
  const mvuRunningAtStart = !isSandbox && !skipPreMvuWait && isHostMvuExtraAnalysisRunning();
  const shouldWaitMvuPre = !isSandbox && !skipPreMvuWait && initialMesId >= 0 && (
    Boolean(isAuto)
      ? (mvuRunningAtStart || isHostMvuExtraAnalysisConfigured(ctx))
      : mvuRunningAtStart
  );
  const existingInitialUid = String(initialMes?.extra?.cineframe?.__uid || '');
  const initialUid = (!isSandbox && initialMes)
    ? (existingInitialUid || (shouldWaitMvuPre ? '' : ensureMessageUid(initialMes)))
    : '';
  const expectedChatId = isSandbox ? '' : getCurrentChatId();

  let targetMesId = isSandbox ? -1 : initialMesId;
  let targetSwipeId = initialSwipeId;
  let targetUid = initialUid;

  const startMessages = {
    1: '绘幕已启动：① 正在认卡挂书与准备分镜...',
    2: '绘幕已启动：② 正在微调分镜剧本...',
    3: '绘幕已启动：③ 正在扩充双轨提示词...',
    4: '绘幕已启动：④ 正在直接出图...',
  };

  const abortCtrl = new AbortController();
  const job = {
    jobId: localJobId,
    mesId: initialMesId,
    swipeId: initialSwipeId,
    targetUid: initialUid,
    chatId: expectedChatId,
    slotGroupId,
    anchorHint: String(anchorHint || ''),
    userDemand: String(userDemand || ''),
    seed: seed ?? '',
    targetTextOverride: normalizedTargetTextOverride,
    sizeModeOverride: cleanSizeModeOverride,
    widthOverride: hasWidthOverride ? Number(widthOverride) : 0,
    heightOverride: hasHeightOverride ? Number(heightOverride) : 0,
    characterScopeOverride: cleanScopeOverride,
    maxFrames: effectiveMaxFrames,
    maxFramesOverride: shouldPersistMaxFramesOverride ? effectiveMaxFrames : 0,
    persistMaxFramesOverride: persistMaxFramesOverride !== false,
    step: shouldWaitMvuPre ? 0 : startStep,
    status: 'running',
    message: shouldWaitMvuPre ? '⏳ 等待变量解析...' : '正在准备流水线...',
    startedAt: Date.now(),
    pausedAt: 0,
    waitingMvu: Boolean(shouldWaitMvuPre),
    mvuPhase: shouldWaitMvuPre ? 'pre' : '',
    storyboard,
    expandedFrames,
    cancelled: false,
    abortCtrl,
    signal: abortCtrl.signal,
    serverJobId: '',
    cancelPromise: null,
  };

  if (!isSandbox && initialMesId >= 0) {
    for (const [oldJid, oldJob] of Array.from(state.activeJobs.entries())) {
      if (oldJob && oldJob.status?.startsWith?.('paused')
        && Number(oldJob.mesId) === initialMesId
        && Number(oldJob.swipeId) === initialSwipeId
        && slotMatchesGroupId({ slotGroupId: oldJob.slotGroupId || '' }, slotGroupId)) {
        state.activeJobs.delete(oldJid);
        if (oldJob.serverJobId) state.serverJobMap.delete(oldJob.serverJobId);
      }
    }
    state.activeJobs.set(localJobId, job);
    state.inlineErrors.delete(`${initialMesId}:${initialSwipeId}:${slotGroupId || 'main'}`);
    if (!shouldWaitMvuPre) {
      showToast(startMessages[startStep] || startMessages[1], 'info');
    }
    pushSlotStateToFloorIframes(initialMesId, initialSwipeId, slotGroupId || '');
    floorCardMgr?.reconcileAllMessages();
    updateFloatingDockUI();
    workbenchMgr?.renderIfOpen?.();
  }

  let turnCtx = sandboxContext || null;
  let curStoryboard = storyboard;
  let curExpanded = expandedFrames;

  try {
    if (shouldWaitMvuPre) {
      const shouldAbortPreWait = () => (
        job.cancelled
        || job.signal.aborted
        || Boolean(expectedChatId && getCurrentChatId() && getCurrentChatId() !== expectedChatId)
      );
      if (isAuto) {
        await waitForHostMvuBeforeAutoDraw({
          maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS,
          shouldAbort: shouldAbortPreWait,
        });
      } else {
        await waitForHostMvuExtraAnalysisSettled({
          maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS,
          shouldAbort: shouldAbortPreWait,
        });
      }
      if (shouldAbortPreWait()) {
        throw new Error('已取消');
      }

      const postWaitChat = Array.isArray(getCtx()?.chat) ? getCtx().chat : [];
      const postWaitMes = postWaitChat[initialMesId] || null;
      if (!postWaitMes || postWaitMes.is_user || postWaitMes.is_system) {
        throw new Error('已取消');
      }
      const postWaitSwipeId = getMessageSwipeId(postWaitMes);
      if (postWaitSwipeId !== initialSwipeId) {
        throw new Error('已取消');
      }

      job.waitingMvu = false;
      job.mvuPhase = '';
      job.step = startStep;
      job.message = '正在准备流水线...';
      targetSwipeId = postWaitSwipeId;
      const postWaitUid = String(postWaitMes?.extra?.cineframe?.__uid || '')
        || (isHostMvuExtraAnalysisRunning() ? '' : ensureMessageUid(postWaitMes));
      targetUid = postWaitUid;
      job.targetUid = postWaitUid;
      if (autoDedupKey && postWaitUid) {
        const slotSuffix = slotGroupId ? `:${slotGroupId}` : '';
        const uidDedupKey = autoDedupKey.startsWith('slot_auto:')
          ? `slot_auto:${expectedChatId}:${postWaitUid}:${postWaitSwipeId}:${slotGroupId}`
          : `${expectedChatId}:${postWaitUid}:${postWaitSwipeId}${slotSuffix}`;
        state.autoDrawnKeys.add(uidDedupKey);
        autoDedupKeys.add(uidDedupKey);
        if (autoDedupKey !== uidDedupKey) {
          state.autoDrawnKeys.delete(autoDedupKey);
        }
      }
      showToast(startMessages[startStep] || startMessages[1], 'info');
      floorCardMgr?.reconcileAllMessages();
      updateFloatingDockUI();
      workbenchMgr?.renderIfOpen?.();
    }

    if (!isSandbox) {
      const wbFlushRes = await flushWorldbookDraftForDraw();
      if (wbFlushRes?.ok === false) {
        const reason = wbFlushRes?.error?.message || '自动保存未完成';
        showToast(`世界书草稿未保存（已按已落盘版本继续出图）：${reason}`, 'warn');
      }
    }

    turnCtx = sandboxContext;
    if (!turnCtx) {
      const bridgeReady = await ensureUniversalBridgeReady();
      if (!bridgeReady || typeof window.CineFrame?.collectTurnContext !== 'function') {
        throw new Error('绘幕全向底座未就绪，请检查扩展脚本或点击「安装/更新底座脚本」后重试');
      }
      turnCtx = await window.CineFrame.collectTurnContext({
        mesId: initialMesId >= 0 ? initialMesId : mesId,
        contextFloors: prefs.contextFloors ?? 4,
        userDemand,
        swipeId: initialSwipeId,
        slotGroupId,
        targetTextOverride: normalizedTargetTextOverride,
        isOverrideSlot,
      });
    }

    targetMesId = turnCtx.mesId;
    targetSwipeId = turnCtx.swipeId ?? initialSwipeId ?? 0;
    const latestChat = Array.isArray(getCtx()?.chat) ? getCtx().chat : chat;
    if (!isSandbox && targetMesId >= 0 && latestChat[targetMesId]) {
      const curExistingUid = String(latestChat[targetMesId]?.extra?.cineframe?.__uid || '');
      targetUid = curExistingUid || (isHostMvuExtraAnalysisRunning() ? '' : ensureMessageUid(latestChat[targetMesId]));
      job.targetUid = targetUid;
      job.chatId = turnCtx.chatId || expectedChatId;
    }

    const cardSlug = turnCtx.cardBundle?.cardSlug || 'default_card';
    const effectiveTargetText = isOverrideSlot
      ? normalizedTargetTextOverride
      : turnCtx.targetText;
    const effectiveHistoryText = (isOverrideSlot && turnCtx?.keepHistoryOnOverride !== true)
      ? ''
      : turnCtx.historyText;
    const recentShots = (isSandbox || isOverrideSlot)
      ? []
      : collectRecentShots(latestChat, targetMesId >= 0 ? targetMesId : initialMesId, 2);

    if (!isSandbox && targetMesId >= 0 && (job.mesId !== targetMesId || job.swipeId !== targetSwipeId || !state.activeJobs.has(localJobId))) {
      job.mesId = targetMesId;
      job.swipeId = targetSwipeId;
      state.activeJobs.set(localJobId, job);
      state.inlineErrors.delete(`${targetMesId}:${targetSwipeId}:${slotGroupId || 'main'}`);
      floorCardMgr?.reconcileAllMessages();
      updateFloatingDockUI();
    }
    curStoryboard = storyboard;
    curExpanded = expandedFrames;
    let curStep = startStep;

    while (curStep <= stopAfterStep) {
      if (job.cancelled || job.signal.aborted) throw new Error('已取消');

      const stepNames = {
        1: '① 认卡挂书中...',
        2: '② 正在撰写分镜剧本...',
        3: '③ 正在扩充双轨提示词...',
        4: `④ 正在通过 ${engine === 'comfyui' ? 'ComfyUI' : 'NovelAI'} 出图...`,
      };
      updateJobState(localJobId, { step: curStep, message: stepNames[curStep] });

      const useHostLlm = curStep <= 3 && getSlotProvider(curStep) === 'tavern_host';

      if (useHostLlm) {
        const res = await runStageViaHost({
          stage: curStep,
          job,
          payload: {
            cardSlug,
            cardBundle: turnCtx.cardBundle,
            targetText: effectiveTargetText,
            historyText: effectiveHistoryText,
            stateVars: turnCtx.stateVars,
            mvuStateSummary: turnCtx.mvuStateSummary || '',
            userDemand: turnCtx.userDemand,
            storyboard: curStoryboard,
            ...(baseStoryboard ? { baseStoryboard } : {}),
            maxFrames: effectiveMaxFrames,
            hasExplicitMaxFrames: hasExplicitMaxFramesOverride,
            hasExplicitMaxFramesOverride,
            ...(hasExplicitMaxFramesOverride ? { maxFramesOverride: effectiveMaxFrames } : {}),
            persistMaxFramesOverride: persistMaxFramesOverride !== false,
            characterScope: effectiveCharacterScope,
            ...(cleanScopeOverride ? { characterScopeOverride: cleanScopeOverride } : {}),
            hasExplicitScopeOverride,
            isSlotOverride: isOverrideSlot,
            ratingCap,
            reviewPauseStage: effectivePauseMode,
            enrichmentLevel,
            promptFormat,
            recentShots,
            engine,
            chainId,
            sizeMode,
            resolutionMode: sizeMode,
            ...((sizeMode === 'custom' || (hasWidthOverride && hasHeightOverride)) ? { width: customWidth, height: customHeight } : {}),
            chatId: turnCtx.chatId || expectedChatId,
            mesId: targetMesId,
            swipeId: targetSwipeId,
            slotGroupId,
            ...(anchorHint ? { anchorHint: String(anchorHint) } : {}),
          },
        });
        if (curStep !== 1 && res?.skipped) {
          state.activeJobs.delete(localJobId);
          scheduleReconcile();
          workbenchMgr?.renderIfOpen?.();
          if (!isSandbox) showToast(res.reason || '已按出图范围设定跳过本楼配图', 'info');
          return { skipped: true, reason: res.reason || '' };
        }
        if (curStep === 1 && (res?.cardProfile || res?.cardArchive)) {
          state.cardProfile = res.cardProfile || res.cardArchive;
          workbenchMgr?.renderIfOpen();
        }
        if (curStep === 2) {
          curStoryboard = res?.storyboard || res?.frames || res;
          job.storyboard = curStoryboard;
          if (!isSandbox && effectivePauseMode === 'after_step2') {
            updateJobState(localJobId, {
              status: 'paused_step2',
              step: 2,
              pausedAt: Date.now(),
              storyboard: curStoryboard,
              message: '已完成分镜，等待您的审片确认',
            });
            return { paused: true, step: 2, storyboard: curStoryboard };
          }
        }
        if (curStep === 3) {
          curExpanded = res?.expandedFrames || res?.frames || (Array.isArray(res) ? res : [res]);
          job.expandedFrames = curExpanded;
          if (!isSandbox && effectivePauseMode === 'after_step3') {
            updateJobState(localJobId, {
              status: 'paused_step3',
              step: 3,
              pausedAt: Date.now(),
              expandedFrames: curExpanded,
              message: '已完成提示词扩充，等待您的审片确认',
            });
            return { paused: true, step: 3, expandedFrames: curExpanded };
          }
        }
        curStep += 1;
      } else {
        // 计算可连续交给服务端执行的最大步数
        let batchEnd = curStep;
        while (batchEnd < stopAfterStep && (batchEnd + 1 === 4 || getSlotProvider(batchEnd + 1) !== 'tavern_host')) {
          if (!isSandbox && effectivePauseMode === 'after_step2' && batchEnd === 2) break;
          if (!isSandbox && effectivePauseMode === 'after_step3' && batchEnd === 3) break;
          batchEnd += 1;
        }

        const runRes = await apiFetch('/jobs/run', {
          method: 'POST',
          signal: job.signal,
          body: {
            cardSlug,
            cardBundle: turnCtx.cardBundle,
            targetText: effectiveTargetText,
            historyText: effectiveHistoryText,
            stateVars: turnCtx.stateVars,
            mvuStateSummary: turnCtx.mvuStateSummary || '',
            userDemand: turnCtx.userDemand,
            startStep: curStep,
            stopAfterStep: batchEnd,
            storyboard: curStoryboard,
            ...(baseStoryboard ? { baseStoryboard } : {}),
            expandedFrames: curExpanded,
            seed,
            chainId,
            engine,
            maxFrames: effectiveMaxFrames,
            hasExplicitMaxFrames: hasExplicitMaxFramesOverride,
            hasExplicitMaxFramesOverride,
            ...(hasExplicitMaxFramesOverride ? { maxFramesOverride: effectiveMaxFrames } : {}),
            persistMaxFramesOverride: persistMaxFramesOverride !== false,
            characterScope: effectiveCharacterScope,
            ...(cleanScopeOverride ? { characterScopeOverride: cleanScopeOverride } : {}),
            hasExplicitScopeOverride,
            isSlotOverride: isOverrideSlot,
            ratingCap,
            reviewPauseStage: effectivePauseMode,
            enrichmentLevel,
            promptFormat,
            recentShots,
            sizeMode,
            resolutionMode: sizeMode,
            ...((sizeMode === 'custom' || (hasWidthOverride && hasHeightOverride)) ? { width: customWidth, height: customHeight } : {}),
            ownerToken: CLIENT_OWNER_TOKEN,
            forceNew: Boolean(forceNew),
            slotGroupId,
            ...(anchorHint ? { anchorHint: String(anchorHint) } : {}),
            insertPosition: prefs.insertPosition || 'anchor',
            chatId: turnCtx.chatId || expectedChatId,
            mesId: targetMesId,
            swipeId: targetSwipeId,
            targetUid,
          },
        });

        let stageResult = runRes;
        if (runRes?.jobId && !runRes?.completed && !runRes?.frames && !runRes?.images && !runRes?.skipped && runRes?.status !== 'paused') {
          job.serverJobId = runRes.jobId;
          stageResult = await waitForServerJobCompletion(runRes.jobId, localJobId, { maxFrames: effectiveMaxFrames });
        }
        if (stageResult?.skipped) {
          state.activeJobs.delete(localJobId);
          if (job.serverJobId) state.serverJobMap.delete(job.serverJobId);
          scheduleReconcile();
          workbenchMgr?.renderIfOpen?.();
          if (!isSandbox) showToast(stageResult.reason || '已按出图范围设定跳过本楼配图', 'info');
          return { skipped: true, reason: stageResult.reason || '' };
        }

        if (stageResult?.cardProfile) {
          state.cardProfile = stageResult.cardProfile;
          workbenchMgr?.renderIfOpen();
        }
        if (stageResult?.storyboard) {
          curStoryboard = stageResult.storyboard;
          job.storyboard = curStoryboard;
        }
        if (stageResult?.expandedFrames) {
          curExpanded = stageResult.expandedFrames;
          job.expandedFrames = curExpanded;
        }

        if (!isSandbox && effectivePauseMode === 'after_step2' && (batchEnd === 2 || stageResult?.pauseStage === 'after_step2')) {
          updateJobState(localJobId, {
            status: 'paused_step2',
            step: 2,
            pausedAt: Date.now(),
            storyboard: curStoryboard,
            message: '已完成分镜，等待您的审片确认',
          });
          return { paused: true, step: 2, storyboard: curStoryboard };
        }
        if (!isSandbox && effectivePauseMode === 'after_step3' && (batchEnd === 3 || stageResult?.pauseStage === 'after_step3')) {
          updateJobState(localJobId, {
            status: 'paused_step3',
            step: 3,
            pausedAt: Date.now(),
            expandedFrames: curExpanded,
            message: '已完成提示词扩充，等待您的审片确认',
          });
          return { paused: true, step: 3, expandedFrames: curExpanded };
        }

        if (stageResult?.status === 'paused' && batchEnd === 4 && effectivePauseMode === 'none') {
          const pausedAtStep = Number(stageResult?.step) || curStep;
          if (pausedAtStep < 4) {
            curStep = pausedAtStep + 1;
            continue;
          }
        }

        if (batchEnd === 4) {
          const rawImages = stageResult?.images || stageResult?.frames || (stageResult?.imageUrl ? [stageResult] : []);
          const images = (hasExplicitMaxFramesOverride && effectiveMaxFrames === 1 && persistMaxFramesOverride === false && rawImages.length > 1)
            ? rawImages.slice(0, 1)
            : rawImages;
          if (!Array.isArray(images) || images.length === 0) {
            throw new Error(stageResult?.error || '出图阶段未返回任何图片结果');
          }
          if (isSandbox) {
            const first = images[0] || {};
            return {
              imageUrl: normalizeServerFrameToVersion(first, { cardSlug, engine, chainId }).imageUrl,
              prompt: first.baseCaption || first.promptPack?.base_caption || first.positivePrompt || '',
              storyboard: curStoryboard,
            };
          }
          if (isHostMvuExtraAnalysisRunning()) {
            updateJobState(localJobId, {
              step: 4,
              status: 'running',
              waitingMvu: true,
              mvuPhase: 'post',
              message: '④ 等待状态栏结算…',
            });
            await waitForHostMvuExtraAnalysisSettled({
              maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS,
              shouldAbort: () => (
                job.cancelled
                || job.signal.aborted
                || Boolean(expectedChatId && getCurrentChatId() && getCurrentChatId() !== expectedChatId)
              ),
            });
            if (job.cancelled || job.signal.aborted) {
              throw new Error('已取消');
            }
            if (expectedChatId && getCurrentChatId() && getCurrentChatId() !== expectedChatId) {
              throw new Error('已取消');
            }
            job.waitingMvu = false;
            job.mvuPhase = '';
          }

          const batchItems = buildBatchItemsFromServerJob({
            images,
            storyboard: curStoryboard,
            expandedFrames: curExpanded,
            slotGroupId,
            cardSlug,
            engine,
            chainId,
            persistMaxFramesOverride: persistMaxFramesOverride !== false,
            overrides: {
              ...(isOverrideSlot ? { targetTextOverride: normalizedTargetTextOverride } : {}),
              ...(cleanSizeModeOverride ? { sizeModeOverride: cleanSizeModeOverride } : {}),
              ...(hasWidthOverride ? { widthOverride: Number(widthOverride) } : {}),
              ...(hasHeightOverride ? { heightOverride: Number(heightOverride) } : {}),
              ...(cleanScopeOverride ? { characterScopeOverride: cleanScopeOverride } : {}),
              ...(shouldPersistMaxFramesOverride ? { maxFramesOverride: effectiveMaxFrames } : {}),
            },
          });
          const batchWrite = upsertResultsIntoMessage({
            mesId: targetMesId,
            targetUid,
            expectedChatId: job.chatId || expectedChatId,
            swipeId: targetSwipeId,
            slotGroupId,
            ackJobId: job.serverJobId || '',
            items: batchItems,
          });
          if (job.serverJobId && batchWrite.ok) {
            Promise.resolve(batchWrite.savePromise)
              .then((savedOk) => {
                if (savedOk !== false) return ackServerJob(job.serverJobId);
                return null;
              })
              .catch(() => {});
          }
        }
        curStep = batchEnd + 1;
      }
    }

    state.activeJobs.delete(localJobId);
    if (job.serverJobId) state.serverJobMap.delete(job.serverJobId);
    if (!isSandbox && targetMesId >= 0) {
      pushSlotStateToFloorIframes(targetMesId, targetSwipeId, slotGroupId || '');
    }
    scheduleReconcile();
    workbenchMgr?.renderIfOpen?.();
    return { ok: true };
  } catch (err) {
    rollbackAutoDedup();
    let salvagedCount = 0;
    let alreadyPresentCount = 0;
    const salvagedServerJobId = String(
      job.serverJobId || err?.jobId || err?.serverJob?.id || err?.job?.id || err?.details?.jobId || '',
    ).trim();
    if (salvagedServerJobId && !job.serverJobId) {
      job.serverJobId = salvagedServerJobId;
    }
    const directErrImages = Array.isArray(err?.images)
      ? err.images
      : (Array.isArray(err?.details?.images) ? err.details.images : []);
    if (!isSandbox && (salvagedServerJobId || directErrImages.length > 0)) {
      if (job.cancelPromise) {
        await Promise.race([job.cancelPromise, new Promise((r) => setTimeout(r, 1200))]).catch(() => {});
      }
      let salvageSj = err?.serverJob || err?.job || err?.details?.job || job.serverTerminalResult || null;
      if (!salvageSj && directErrImages.length > 0) {
        salvageSj = { id: salvagedServerJobId, images: directErrImages, storyboard: curStoryboard, expandedFrames: curExpanded };
      }
      if (!salvageSj && salvagedServerJobId && !job.status?.startsWith?.('paused')) {
        const fetched = await apiFetch(`/jobs/${encodeURIComponent(salvagedServerJobId)}`, { timeoutMs: 2500 }).catch(() => null);
        salvageSj = fetched?.job || fetched || null;
      }
      const salvageImagesRaw = Array.isArray(salvageSj?.images) ? salvageSj.images : directErrImages;
      const salvageImages = (hasExplicitMaxFramesOverride && effectiveMaxFrames === 1 && persistMaxFramesOverride === false && salvageImagesRaw.length > 1)
        ? salvageImagesRaw.slice(0, 1)
        : salvageImagesRaw;
      if (salvageImages.length > 0) {
        const lockAcquired = Boolean(salvagedServerJobId && !state.recoveringJobIds.has(salvagedServerJobId));
        if (lockAcquired) state.recoveringJobIds.add(salvagedServerJobId);
        try {
          if (!salvagedServerJobId || lockAcquired) {
            if (isHostMvuExtraAnalysisRunning()) {
              await waitForHostMvuExtraAnalysisSettled({ maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS }).catch(() => {});
            }
            const curChatSalvage = Array.isArray(getCtx()?.chat) ? getCtx().chat : [];
            const salvageMesId = resolveMesIndexByUid(curChatSalvage, targetUid, targetMesId);
            const salvageMes = salvageMesId >= 0 ? curChatSalvage[salvageMesId] : null;
            if (salvageMes && (!salvagedServerJobId || !hasAckedJobId(salvageMes, salvagedServerJobId))) {
              const salvageItems = buildBatchItemsFromServerJob({
                images: salvageImages,
                storyboard: salvageSj?.storyboard || curStoryboard,
                expandedFrames: salvageSj?.expandedFrames || curExpanded,
                slotGroupId,
                cardSlug: salvageSj?.cardSlug || turnCtx?.cardBundle?.cardSlug || '',
                engine: salvageSj?.engine || engine,
                chainId: salvageSj?.chainId || chainId,
                persistMaxFramesOverride: persistMaxFramesOverride !== false,
                overrides: {
                  ...(isOverrideSlot ? { targetTextOverride: normalizedTargetTextOverride } : {}),
                  ...(cleanSizeModeOverride ? { sizeModeOverride: cleanSizeModeOverride } : {}),
                  ...(hasWidthOverride ? { widthOverride: Number(widthOverride) } : {}),
                  ...(hasHeightOverride ? { heightOverride: Number(heightOverride) } : {}),
                  ...(cleanScopeOverride ? { characterScopeOverride: cleanScopeOverride } : {}),
                  ...(shouldPersistMaxFramesOverride ? { maxFramesOverride: effectiveMaxFrames } : {}),
                },
                mes: salvageMes,
                swipeId: targetSwipeId,
                skipExisting: true,
              });
              if (salvageItems.length > 0) {
                const wr = upsertResultsIntoMessage({
                  mesId: salvageMesId,
                  targetUid,
                  expectedChatId: job.chatId || expectedChatId,
                  swipeId: targetSwipeId,
                  slotGroupId,
                  ackJobId: salvagedServerJobId,
                  items: salvageItems,
                });
                if (wr.ok) {
                  salvagedCount = wr.writtenCount || 0;
                  const savedOk = await Promise.resolve(wr.savePromise).then((v) => v !== false, () => false);
                  if (savedOk && salvagedServerJobId) {
                    await ackServerJob(salvagedServerJobId);
                  } else if (!savedOk) {
                    console.warn('[CineFrame] 挽救成图持久化失败，已保留未 ack 状态以便重试恢复');
                  }
                }
              }
            }
            if (salvageMes && salvagedCount === 0) {
              alreadyPresentCount = salvageImages.filter((img) => hasImageInSwipeBucket(
                salvageMes,
                targetSwipeId,
                img?.imageId || img?.id || '',
                img,
              )).length;
            }
          } else {
            // SSE 或恢复路径正在处理同一 jobId，统计是否已落盘以免吞掉取消反馈
            const curChatSalvage = Array.isArray(getCtx()?.chat) ? getCtx().chat : [];
            const salvageMesId = resolveMesIndexByUid(curChatSalvage, targetUid, targetMesId);
            const salvageMes = salvageMesId >= 0 ? curChatSalvage[salvageMesId] : null;
            if (salvageMes) {
              alreadyPresentCount = salvageImages.filter((img) => hasImageInSwipeBucket(
                salvageMes,
                targetSwipeId,
                img?.imageId || img?.id || '',
                img,
              )).length;
            }
          }
        } catch (salvageErr) {
          console.warn('[CineFrame] 挽救部分已成图失败:', salvageErr?.message || salvageErr);
        } finally {
          if (lockAcquired) state.recoveringJobIds.delete(salvagedServerJobId);
        }
      }
    }

    const displaySalvagedCount = Math.max(salvagedCount, alreadyPresentCount);
    state.activeJobs.delete(localJobId);
    if (job.serverJobId) state.serverJobMap.delete(job.serverJobId);
    const curChatNow = Array.isArray(getCtx()?.chat) ? getCtx().chat : [];
    const liveMesId = resolveMesIndexByUid(curChatNow, targetUid, targetMesId);
    const isCancelledErr = err?.message === '已取消' || err?.isUserCancelled || job.cancelled;
    if (!isCancelledErr && !isSandbox && liveMesId >= 0) {
      const errKey = `${liveMesId}:${targetSwipeId}:${slotGroupId || 'main'}`;
      const errMsg = displaySalvagedCount > 0
        ? `部分失败（已保留前 ${displaySalvagedCount} 张）：${err.message || '生成失败'}`
        : (err.message || '生成失败');
      state.inlineErrors.set(errKey, {
        key: errKey,
        mesId: liveMesId,
        targetUid,
        swipeId: targetSwipeId,
        slotGroupId,
        message: errMsg,
        retryParams: {
          mesId: liveMesId,
          swipeId: targetSwipeId,
          slotGroupId,
          userDemand,
          ...(isOverrideSlot ? { targetTextOverride: normalizedTargetTextOverride } : {}),
          ...(cleanSizeModeOverride ? { sizeModeOverride: cleanSizeModeOverride } : {}),
          ...(hasWidthOverride ? { widthOverride: Number(widthOverride) } : {}),
          ...(hasHeightOverride ? { heightOverride: Number(heightOverride) } : {}),
          ...(cleanScopeOverride ? { characterScopeOverride: cleanScopeOverride } : {}),
          ...(shouldPersistMaxFramesOverride ? { maxFramesOverride: effectiveMaxFrames } : {}),
        },
      });
      pushSlotStateToFloorIframes(liveMesId, targetSwipeId, slotGroupId || '');
    }
    scheduleReconcile();
    workbenchMgr?.renderIfOpen?.();
    if (isSandbox) throw err;
    if (isCancelledErr) {
      if (displaySalvagedCount > 0) {
        showToast(`已取消后续出图，已保留并挂载前 ${displaySalvagedCount} 张成图`, 'warn');
      }
      return { ok: false, cancelled: true, ...(displaySalvagedCount > 0 ? { partialCount: displaySalvagedCount } : {}) };
    }
    if (displaySalvagedCount > 0) {
      showToast(`部分出图失败（已保留前 ${displaySalvagedCount} 张）：${err.message || '配图失败'}`, 'warn');
    } else {
      showToast(err.message || '配图失败', 'err');
    }
    return { ok: false, error: err.message, ...(displaySalvagedCount > 0 ? { partialCount: displaySalvagedCount } : {}) };
  }
}

function slotHasValidImageUrl(slot) {
  if (!slot || typeof slot !== 'object') return false;
  const direct = safeImageUrl(slot.imageUrl || slot.url || '');
  if (direct) return true;
  const versions = Array.isArray(slot.versions) ? slot.versions : [];
  if (!versions.length) return false;
  const activeId = slot.activeVersionId;
  const activeVer = activeId ? versions.find((v) => v && v.id === activeId) : null;
  const targetVer = activeVer || versions[versions.length - 1];
  return Boolean(safeImageUrl(targetVer?.imageUrl || targetVer?.url || targetVer?.filePath || ''));
}

function resolveFloorAndSwipe(mesId, swipeId) {
  const ctx = getCtx();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  if (!chat.length) return { chat, targetMesId: -1, mes: null, effectiveSwipeId: 0 };
  const parsed = parseExplicitFloorIndex(mesId);
  let targetMesId = -1;
  if (parsed !== null) {
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed < chat.length) {
      targetMesId = parsed;
    }
  } else {
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      const m = chat[i];
      if (m && !m.is_user && !m.is_system) {
        targetMesId = i;
        break;
      }
    }
    if (targetMesId < 0) targetMesId = chat.length - 1;
  }
  const mes = targetMesId >= 0 ? chat[targetMesId] : null;
  const parsedSwipe = parseExplicitFloorIndex(swipeId);
  const effectiveSwipeId = parsedSwipe !== null && !Number.isNaN(parsedSwipe)
    ? parsedSwipe
    : (mes ? getMessageSwipeId(mes) : 0);
  return { chat, targetMesId, mes, effectiveSwipeId };
}

function hasSlotImage(mesId, swipeId, slotGroupId = '') {
  const { mes, effectiveSwipeId } = resolveFloorAndSwipe(mesId, swipeId);
  if (!mes) return false;
  const slots = collectDisplaySlotsForSwipe(mes, effectiveSwipeId, mesId);
  return slots.some((s) => slotMatchesGroupId(s, slotGroupId) && slotHasValidImageUrl(s));
}

function touchPausedJob(jobId) {
  const jid = String(jobId || '').trim();
  if (!jid) return;
  const job = state.activeJobs.get(jid);
  if (job && job.status?.startsWith?.('paused')) {
    job.pausedAt = Date.now();
  }
}

function isSlotRunning(mesId, swipeId, slotGroupId = '') {
  const normalizedSlot = String(slotGroupId || '').trim();
  const parsedMes = parseExplicitFloorIndex(mesId);
  const parsedSwipe = parseExplicitFloorIndex(swipeId);
  const resolved = resolveFloorAndSwipe(mesId, swipeId);
  const checkMesId = parsedMes !== null && !Number.isNaN(parsedMes) ? parsedMes : resolved.targetMesId;
  if (checkMesId < 0) return false;
  const checkSwipeId = parsedSwipe !== null && !Number.isNaN(parsedSwipe) ? parsedSwipe : resolved.effectiveSwipeId;
  const now = Date.now();

  let running = false;
  for (const [jid, j] of Array.from(state.activeJobs.entries())) {
    if (!j) continue;
    const isSameTarget = Number(j.mesId) === checkMesId
      && Number(j.swipeId) === checkSwipeId
      && slotMatchesGroupId({ slotGroupId: j.slotGroupId || '' }, normalizedSlot);
    if (j.status?.startsWith?.('paused')) {
      if (isSameTarget) {
        const refTs = Number(j.pausedAt || j.startedAt || 0);
        if (refTs > 0 && now - refTs > PAUSED_JOB_TTL_MS) {
          state.activeJobs.delete(jid);
          if (j.serverJobId) state.serverJobMap.delete(j.serverJobId);
        }
      }
      continue;
    }
    if (j.status !== 'running') continue;
    if (isSameTarget) {
      running = true;
    }
  }
  return running;
}

function normalizeDrawSlotArgs(slotOrOpts, textArg, extraOpts) {
  let opts;
  if (typeof slotOrOpts === 'string') {
    if (typeof textArg === 'string') {
      opts = {
        ...(extraOpts && typeof extraOpts === 'object' ? extraOpts : {}),
        slotGroupId: slotOrOpts,
        targetTextOverride: textArg,
      };
    } else if (textArg && typeof textArg === 'object') {
      opts = { ...textArg, slotGroupId: slotOrOpts };
    } else {
      opts = { slotGroupId: slotOrOpts };
    }
  } else {
    opts = slotOrOpts && typeof slotOrOpts === 'object' ? { ...slotOrOpts } : {};
  }

  if (opts.slotGroupId === undefined && opts.slotId !== undefined) {
    opts.slotGroupId = opts.slotId;
  }
  if (opts.targetTextOverride === undefined && opts.text !== undefined) {
    opts.targetTextOverride = opts.text;
  }
  if (opts.userDemand === undefined && opts.demand !== undefined) {
    opts.userDemand = opts.demand;
  }
  if (opts.characterScopeOverride === undefined && opts.characterScope === undefined && opts.scope !== undefined) {
    opts.characterScopeOverride = opts.scope;
  }
  if (opts.ratio !== undefined && String(opts.ratio || '').trim()) {
    const preset = resolveSlotRatioPreset(opts.ratio);
    if (preset) {
      if (!String(opts.sizeModeOverride || '').trim()) {
        opts.sizeModeOverride = preset.sizeModeOverride;
      }
      if (!(Number(opts.widthOverride) > 0)) {
        opts.widthOverride = preset.widthOverride;
      }
      if (!(Number(opts.heightOverride) > 0)) {
        opts.heightOverride = preset.heightOverride;
      }
    }
  }
  return opts;
}

function normalizeGetSlotStateArgs(slotIdOrOpts, maybeOpts) {
  if (typeof slotIdOrOpts === 'string') {
    return {
      ...(maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {}),
      slotGroupId: slotIdOrOpts,
    };
  }
  if (slotIdOrOpts && typeof slotIdOrOpts === 'object') {
    return { ...slotIdOrOpts };
  }
  return {};
}

function getSlotState(slotIdOrOpts, maybeOpts) {
  const opts = normalizeGetSlotStateArgs(slotIdOrOpts, maybeOpts);
  const slotId = String(opts.slotGroupId ?? opts.slotId ?? '').trim();
  const { targetMesId, mes, effectiveSwipeId } = resolveFloorAndSwipe(opts.mesId, opts.swipeId);

  let activeVer = null;
  if (mes && targetMesId >= 0) {
    const slots = collectDisplaySlotsForSwipe(mes, effectiveSwipeId, targetMesId);
    const matchedSlot = slots.find((s) => slotMatchesGroupId(s, slotId)) || null;
    if (matchedSlot) {
      const rawVers = Array.isArray(matchedSlot.versions) && matchedSlot.versions.length
        ? matchedSlot.versions
        : (matchedSlot.imageUrl || matchedSlot.url ? [matchedSlot] : []);
      const normVers = rawVers.map((v, i) => normalizeVersionRecord(v, i));
      const activeId = matchedSlot.activeVersionId || normVers[normVers.length - 1]?.id || '';
      const cand = normVers.find((v) => v.id === activeId) || normVers[0] || null;
      if (cand && safeImageUrl(cand.imageUrl)) {
        activeVer = cand;
      }
    }
  }

  let activeJob = null;
  if (targetMesId >= 0) {
    for (const j of state.activeJobs.values()) {
      if (!j) continue;
      if (Number(j.mesId) === targetMesId
        && Number(j.swipeId) === effectiveSwipeId
        && slotMatchesGroupId({ slotGroupId: j.slotGroupId || '' }, slotId)) {
        if (j.status === 'running' || j.status?.startsWith?.('paused')) {
          activeJob = j;
          break;
        }
      }
    }
  }

  const errKey = `${targetMesId}:${effectiveSwipeId}:${slotId || 'main'}`;
  const inlineErr = targetMesId >= 0 ? (state.inlineErrors.get(errKey) || null) : null;
  const hasImage = Boolean(activeVer && activeVer.imageUrl);

  let status = 'empty';
  if (activeJob?.status === 'running') {
    status = 'running';
  } else if (activeJob?.status?.startsWith?.('paused')) {
    status = activeJob.status;
  } else if (hasImage) {
    status = 'filled';
  } else if (inlineErr) {
    status = 'error';
  }

  return {
    ok: true,
    slotId,
    slotGroupId: slotId,
    mesId: targetMesId,
    swipeId: effectiveSwipeId,
    status,
    step: activeJob?.step || 0,
    message: activeJob?.message || '',
    hasImage,
    imageUrl: activeVer?.imageUrl || '',
    seed: activeVer?.seed ?? '',
    versionId: activeVer?.id || '',
    error: inlineErr?.message || '',
  };
}

async function drawSlot(slotOrOpts, textArg, extraOpts) {
  const {
    mesId,
    swipeId,
    slotGroupId = '',
    userDemand = '',
    targetTextOverride = '',
    sizeModeOverride = '',
    widthOverride = 0,
    heightOverride = 0,
    characterScopeOverride = '',
    characterScope = '',
    maxFramesOverride = 0,
    maxFrames = 0,
    isAuto = false,
    forceNew = false,
    autoDedupKey = '',
    skipPreMvuWait = false,
  } = normalizeDrawSlotArgs(slotOrOpts, textArg, extraOpts);
  const ctx = getCtx();
  if (!ctx?.chat?.length) {
    if (autoDedupKey) state.autoDrawnKeys.delete(autoDedupKey);
    if (!isAuto) showToast('当前没有聊天记录可供配图', 'err');
    return { ok: false, error: '当前没有聊天记录' };
  }

  const chat = ctx.chat;
  const parsedMesId = parseExplicitFloorIndex(mesId);
  let targetMesId;
  if (parsedMesId !== null) {
    if (Number.isNaN(parsedMesId) || parsedMesId < 0 || parsedMesId >= chat.length) {
      if (autoDedupKey) state.autoDrawnKeys.delete(autoDedupKey);
      if (!isAuto) showToast(`楼层号超出有效范围（0~${chat.length - 1}）`, 'err');
      return { ok: false, error: '楼层号越界' };
    }
    targetMesId = parsedMesId;
  } else {
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      const m = chat[i];
      if (m && !m.is_user && !m.is_system) {
        targetMesId = i;
        break;
      }
    }
    if (targetMesId === undefined) targetMesId = chat.length - 1;
  }

  const mes = chat[targetMesId];
  const parsedSwipe = parseExplicitFloorIndex(swipeId);
  const effectiveSwipeId = parsedSwipe !== null && !Number.isNaN(parsedSwipe)
    ? parsedSwipe
    : (mes ? getMessageSwipeId(mes) : 0);
  const normalizedSlotGroupId = String(slotGroupId || '');

  if (isAuto && hasSlotImage(targetMesId, effectiveSwipeId, normalizedSlotGroupId)) {
    return { ok: true, cached: true };
  }
  if (isSlotRunning(targetMesId, effectiveSwipeId, normalizedSlotGroupId)) {
    if (!isAuto) {
      showToast('该画框当前已有配图任务正在进行中', 'warn');
    }
    return { ok: false, duplicate: true };
  }

  return executePipeline({
    mesId: targetMesId,
    swipeId: effectiveSwipeId,
    slotGroupId: normalizedSlotGroupId,
    userDemand,
    targetTextOverride,
    sizeModeOverride,
    widthOverride,
    heightOverride,
    characterScopeOverride: characterScopeOverride || characterScope || '',
    maxFramesOverride,
    maxFrames,
    startStep: 1,
    stopAfterStep: 4,
    forceNew: Boolean(forceNew),
    isAuto: Boolean(isAuto),
    autoDedupKey,
    skipPreMvuWait: Boolean(skipPreMvuWait),
  });
}

async function triggerDraw({ mesId, swipeId, slotGroupId = '', userDemand = '', isAuto = false, forceNew = false, autoDedupKey = '' } = {}) {
  const ctx = getCtx();
  if (!ctx?.chat?.length) {
    if (autoDedupKey) state.autoDrawnKeys.delete(autoDedupKey);
    showToast('当前没有聊天记录可供配图', 'err');
    return { ok: false, error: '当前没有聊天记录' };
  }
  const chat = ctx.chat;
  const parsedMesId = parseExplicitFloorIndex(mesId);
  let targetMesId;
  if (parsedMesId !== null) {
    if (Number.isNaN(parsedMesId) || parsedMesId < 0 || parsedMesId >= chat.length) {
      if (autoDedupKey) state.autoDrawnKeys.delete(autoDedupKey);
      showToast(`楼层号超出有效范围（0~${chat.length - 1}）`, 'err');
      return { ok: false, error: '楼层号越界' };
    }
    targetMesId = parsedMesId;
  } else {
    for (let i = chat.length - 1; i >= 0; i -= 1) {
      const m = chat[i];
      if (m && !m.is_user && !m.is_system) {
        targetMesId = i;
        break;
      }
    }
    if (targetMesId === undefined) targetMesId = chat.length - 1;
  }

  const mes = chat[targetMesId];
  const parsedSwipe = parseExplicitFloorIndex(swipeId);
  const effectiveSwipeId = parsedSwipe !== null && !Number.isNaN(parsedSwipe)
    ? parsedSwipe
    : (mes ? getMessageSwipeId(mes) : 0);
  const normalizedSlotGroupId = String(slotGroupId || '');
  const hasRunningSameSlot = isSlotRunning(targetMesId, effectiveSwipeId, normalizedSlotGroupId);
  if (hasRunningSameSlot) {
    if (!isAuto) {
      showToast('该楼层当前已有配图任务正在进行中', 'warn');
    }
    return { ok: false, duplicate: true };
  }

  return executePipeline({
    mesId: targetMesId,
    swipeId: effectiveSwipeId,
    slotGroupId: normalizedSlotGroupId,
    userDemand,
    startStep: 1,
    stopAfterStep: 4,
    forceNew: Boolean(forceNew),
    isAuto: Boolean(isAuto),
    autoDedupKey,
  });
}

async function cancelJobById(localJobId) {
  const job = state.activeJobs.get(localJobId);
  if (!job) return;
  job.cancelled = true;
  if (job.serverJobId) {
    job.cancelPromise = apiFetch(`/jobs/${encodeURIComponent(job.serverJobId)}/cancel`, {
      method: 'POST',
      timeoutMs: 8000,
    }).catch(() => null);
    state.serverJobMap.delete(job.serverJobId);
  }
  try {
    job.abortCtrl?.abort(new DOMException('已取消', 'AbortError'));
  } catch {
    /* ignore */
  }
  state.activeJobs.delete(localJobId);
  pushSlotStateToFloorIframes(job.mesId, job.swipeId, job.slotGroupId || '');
  if (typeof document !== 'undefined') updateFloatingDockUI();
  scheduleReconcile();
  workbenchMgr?.renderIfOpen?.();
}

/* ============================================================================
 * 业务回调（认卡、通道测试、画廊、SSE）
 * ========================================================================== */

function cloneBookSafe(book) {
  if (!book || typeof book !== 'object') return null;
  try {
    return structuredClone(book);
  } catch {
    return JSON.parse(JSON.stringify(book));
  }
}

function applyWorldbookSyncResult(res, { updateEditing = true } = {}) {
  if (!res || typeof res !== 'object') return;
  if (Array.isArray(res.worldbooks)) {
    state.worldbooks = res.worldbooks;
  }
  if (res.cardWorldbookMap && typeof res.cardWorldbookMap === 'object') {
    state.cardWorldbookMap = { ...res.cardWorldbookMap };
    state.serverConfig.cardWorldbookMap = { ...res.cardWorldbookMap };
  }
  if (res.config) {
    mergeServerConfigInPlace(state.serverConfig, res.config);
    if (res.config.cardWorldbookMap && typeof res.config.cardWorldbookMap === 'object') {
      state.cardWorldbookMap = { ...res.config.cardWorldbookMap };
    }
  }
  if (res.worldbook !== undefined) {
    if (updateEditing) {
      state.editingWorldbook = res.worldbook ? cloneBookSafe(res.worldbook) : null;
    }
    if (state.activeWorldbook && res.worldbook && state.activeWorldbook.id === res.worldbook.id) {
      state.activeWorldbook = cloneBookSafe(res.worldbook);
    }
  }
}

async function saveWorldbookFromUi(worldbook) {
  if (!worldbook?.id) throw new Error('缺少世界书 ID');
  const res = await apiFetch(`/worldbooks/${encodeURIComponent(worldbook.id)}`, {
    method: 'PUT',
    body: { worldbook },
  });
  state.unsavedWorldbookDrafts.delete(worldbook.id);
  if (res?.worldbook?.id) state.unsavedWorldbookDrafts.delete(res.worldbook.id);
  applyWorldbookSyncResult(res, { updateEditing: true });
  await resolveWorldbookForCurrentCard({ preserveViewing: true, skipPendingSaveWait: true });
  return res;
}

async function resolveWorldbookForCurrentCard({
  preserveViewing = false,
  skipPendingSaveWait = false,
} = {}) {
  const inSaveReentry = Boolean(skipPendingSaveWait || Number(state.wbSaveActiveDepth) > 0);
  if (!inSaveReentry && state.pendingWbSavePromise) {
    await state.pendingWbSavePromise.catch(() => {});
  }
  const bundle = state.currentCardBundle || await window.CineFrame?.collectCardBundle?.().catch(() => null);
  if (bundle) state.currentCardBundle = bundle;
  const cardSlug = bundle?.cardSlug || '';
  const cardName = bundle?.cardName || '';
  const prevEditingId = state.editingWorldbook?.id || '';
  if (!cardSlug && !cardName) {
    if (state.wbDirty && prevEditingId && !preserveViewing) {
      if (!skipPendingSaveWait) {
        await flushWorldbookDraftForDraw().catch(() => null);
      }
      if (state.wbDirty && state.editingWorldbook) {
        state.unsavedWorldbookDrafts.set(prevEditingId, cloneBookSafe(state.editingWorldbook));
      }
    }
    state.activeWorldbook = null;
    state.globalWorldbooks = [];
    state.activeWorldbookMatchReason = 'none';
    if (!preserveViewing) {
      state.editingWorldbook = null;
      state.wbDirty = false;
    }
    return null;
  }

  try {
    const q = `cardSlug=${encodeURIComponent(cardSlug)}&cardName=${encodeURIComponent(cardName)}`;
    const res = await apiFetch(`/worldbooks/resolve?${q}`);
    state.activeWorldbook = res?.primaryBook ? cloneBookSafe(res.primaryBook) : null;
    state.globalWorldbooks = Array.isArray(res?.globalBooks) ? res.globalBooks : [];
    state.activeWorldbookMatchReason = res?.matchReason || (res?.primaryBook ? 'bound' : 'none');
    if (res?.cardWorldbookMap && typeof res.cardWorldbookMap === 'object') {
      state.cardWorldbookMap = { ...res.cardWorldbookMap };
      state.serverConfig.cardWorldbookMap = { ...res.cardWorldbookMap };
    }
    const nextActiveId = state.activeWorldbook?.id || '';
    if (!preserveViewing) {
      if (state.wbDirty && prevEditingId && prevEditingId === nextActiveId) {
        // 同书未保存草稿在同卡切聊天时予以保留，不静默覆盖
      } else {
        if (state.wbDirty && prevEditingId && state.editingWorldbook) {
          const flushRes = skipPendingSaveWait
            ? { ok: false }
            : await flushWorldbookDraftForDraw().catch(() => ({ ok: false }));
          if (state.wbDirty || flushRes?.ok === false) {
            state.unsavedWorldbookDrafts.set(prevEditingId, cloneBookSafe(state.editingWorldbook));
            showToast('原世界书存在未保存草稿（可能因未填完名称），已为您暂存草稿', 'warn');
          } else {
            state.unsavedWorldbookDrafts.delete(prevEditingId);
          }
        }
        const stashedForNext = nextActiveId ? state.unsavedWorldbookDrafts.get(nextActiveId) : null;
        if (stashedForNext) {
          state.editingWorldbook = cloneBookSafe(stashedForNext);
          state.wbDirty = true;
          state.unsavedWorldbookDrafts.delete(nextActiveId);
        } else {
          state.editingWorldbook = state.activeWorldbook ? cloneBookSafe(state.activeWorldbook) : null;
          state.wbDirty = false;
        }
      }
    } else if (state.editingWorldbook?.id) {
      if (state.activeWorldbook?.id === state.editingWorldbook.id && !state.wbDirty) {
        state.editingWorldbook = cloneBookSafe(state.activeWorldbook);
      }
    }
    return res;
  } catch (err) {
    console.warn('[CineFrame] resolveWorldbookForCurrentCard failed:', err);
    if (!preserveViewing && !state.wbDirty) {
      state.activeWorldbook = null;
      state.editingWorldbook = null;
    }
    return null;
  }
}

async function syncCurrentCardProfile() {
  try {
    const prevSlug = state.currentCardBundle?.cardSlug || '';
    const bridgeReady = await ensureUniversalBridgeReady();
    if (!bridgeReady || typeof window.CineFrame?.collectCardBundle !== 'function') {
      return;
    }
    const bundle = await window.CineFrame.collectCardBundle();
    const nextSlug = bundle?.cardSlug || '';
    if (state.wbDirty && state.editingWorldbook?.id && (!prevSlug || !nextSlug || prevSlug !== nextSlug)) {
      await flushWorldbookDraftForDraw().catch(() => {});
    }
    state.currentCardBundle = bundle;
    await resolveWorldbookForCurrentCard({ preserveViewing: false });
    workbenchMgr?.renderIfOpen();
  } catch (err) {
    console.warn('[CineFrame] syncCurrentCardProfile error:', err);
  }
}

async function autoScanCurrentCard() {
  state.scanningCard = true;
  workbenchMgr?.renderIfOpen();
  try {
    const bridgeReady = await ensureUniversalBridgeReady();
    if (!bridgeReady || typeof window.CineFrame?.collectCardBundle !== 'function') {
      throw new Error('绘幕全向底座未就绪，无法识别当前角色卡');
    }
    const bundle = await window.CineFrame.collectCardBundle();
    state.currentCardBundle = bundle;
    const useHost = getSlotProvider(1) === 'tavern_host';

    let profile = null;
    if (useHost) {
      const res = await runStageViaHost({
        stage: 1,
        payload: { cardSlug: bundle.cardSlug, cardBundle: bundle, forceRescan: true },
      });
      profile = res?.cardProfile || res;
    } else {
      const res = await apiFetch('/jobs/run', {
        method: 'POST',
        body: {
          cardSlug: bundle.cardSlug,
          cardBundle: bundle,
          startStep: 1,
          stopAfterStep: 1,
          forceRescan: true,
        },
      });
      profile = res?.cardProfile || res?.cardArchive || res?.job?.cardProfile || res?.job?.cardArchive;
      if (!profile && res?.jobId) {
        const started = Date.now();
        while (Date.now() - started < 120000) {
          const jr = await apiFetch(`/jobs/${encodeURIComponent(res.jobId)}`);
          const sj = jr?.job || jr;
          if (sj?.status === 'completed' || sj?.status === 'done') {
            profile = sj.cardProfile || sj.cardArchive || null;
            break;
          }
          if (sj?.status === 'failed' || sj?.status === 'cancelled') {
            throw new Error(sj.error || '自动认卡失败');
          }
          await new Promise((r) => setTimeout(r, 600));
        }
      }
    }

    if (profile && typeof profile === 'object') {
      // 保护人工锁定角色不被覆盖
      const prevChars = state.cardProfile?.characters || [];
      const lockedMap = new Map(prevChars.filter((c) => c.locked).map((c) => [c.name, c]));
      if (Array.isArray(profile.characters)) {
        profile.characters = profile.characters.map((nc) => lockedMap.get(nc.name) || nc);
      }
      state.cardProfile = profile;
      await apiFetch(`/cards/${encodeURIComponent(bundle.cardSlug)}`, {
        method: 'PUT',
        body: { card: profile },
      });
      showToast('角色卡自动认卡完成', 'ok');
    }
  } catch (err) {
    showToast(err.message || '自动认卡失败', 'err');
  } finally {
    state.scanningCard = false;
    workbenchMgr?.renderIfOpen();
  }
}

function mergeServerConfigInPlace(target, nextCfg) {
  if (!nextCfg || typeof nextCfg !== 'object') return;
  const prev = target;
  const mergedSlots = { ...(prev.llm?.slots || {}), ...(nextCfg.llm?.slots || {}) };
  if (mergedSlots.writer && !mergedSlots.step1) mergedSlots.step1 = mergedSlots.writer;
  if (!mergedSlots.writer && mergedSlots.step1) mergedSlots.writer = mergedSlots.step1;
  const mergedSlotReasoning = {
    writer: 'inherit',
    step1: 'inherit',
    step2: 'inherit',
    step3: 'inherit',
    ...(prev.llm?.slotReasoningEffort || {}),
    ...(nextCfg.llm?.slotReasoningEffort || {}),
  };
  if (nextCfg.llm?.slotReasoningEffort) {
    if (nextCfg.llm.slotReasoningEffort.writer !== undefined && nextCfg.llm.slotReasoningEffort.step1 === undefined) {
      mergedSlotReasoning.step1 = nextCfg.llm.slotReasoningEffort.writer;
    } else if (nextCfg.llm.slotReasoningEffort.step1 !== undefined && nextCfg.llm.slotReasoningEffort.writer === undefined) {
      mergedSlotReasoning.writer = nextCfg.llm.slotReasoningEffort.step1;
    }
  }
  const nextChains = Array.isArray(nextCfg.chains)
    ? nextCfg.chains.map((c) => ({ ...c, aliases: Array.isArray(c?.aliases) ? [...c.aliases] : [] }))
    : (Array.isArray(prev.chains) ? prev.chains : []);
  Object.assign(prev, nextCfg, {
    chainsInitialized: nextCfg.chainsInitialized !== undefined ? Boolean(nextCfg.chainsInitialized) : Boolean(prev.chainsInitialized),
    chains: nextChains,
    cardWorldbookMap: nextCfg.cardWorldbookMap && typeof nextCfg.cardWorldbookMap === 'object'
      ? { ...nextCfg.cardWorldbookMap }
      : { ...(prev.cardWorldbookMap || {}) },
    writerKnowledge: nextCfg.writerKnowledge && typeof nextCfg.writerKnowledge === 'object'
      ? {
          enabled: nextCfg.writerKnowledge.enabled !== undefined
            ? Boolean(nextCfg.writerKnowledge.enabled)
            : (prev.writerKnowledge?.enabled !== false),
          modules: {
            ...(prev.writerKnowledge?.modules || {}),
            ...(nextCfg.writerKnowledge.modules && typeof nextCfg.writerKnowledge.modules === 'object'
              ? nextCfg.writerKnowledge.modules
              : {}),
          },
          customNotes: nextCfg.writerKnowledge.customNotes !== undefined
            ? String(nextCfg.writerKnowledge.customNotes)
            : String(prev.writerKnowledge?.customNotes || ''),
        }
      : prev.writerKnowledge,
    prompts: { ...(prev.prompts || {}), ...(nextCfg.prompts || {}) },
    nai: { ...(prev.nai || {}), ...(nextCfg.nai || {}) },
    comfyui: {
      ...(prev.comfyui || {}),
      ...(nextCfg.comfyui || {}),
      nodeMap: { ...(prev.comfyui?.nodeMap || {}), ...(nextCfg.comfyui?.nodeMap || {}) },
    },
    llm: {
      ...(prev.llm || {}),
      ...(nextCfg.llm || {}),
      slots: mergedSlots,
      slotReasoningEffort: mergedSlotReasoning,
    },
  });
}

async function fetchBootstrapData() {
  try {
    const boot = await apiFetch('/bootstrap');
    if (!boot || boot.ok === false) return false;
    if (boot.config) {
      mergeServerConfigInPlace(state.serverConfig, boot.config);
      if (boot.config.cardWorldbookMap && typeof boot.config.cardWorldbookMap === 'object') {
        state.cardWorldbookMap = { ...boot.config.cardWorldbookMap };
      }
    }
    if (boot.promptVersion) state.promptVersion = boot.promptVersion;
    if (Array.isArray(boot.factoryChains)) state.factoryChains = boot.factoryChains;
    else if (Array.isArray(boot.builtinChains)) state.factoryChains = boot.builtinChains;
    if (!state.serverConfig.chainsInitialized && Array.isArray(boot.chains)) {
      state.serverConfig.chains = boot.chains.map((c) => ({ ...c, aliases: Array.isArray(c?.aliases) ? [...c.aliases] : [] }));
      state.serverConfig.chainsInitialized = true;
    }
    if (Array.isArray(boot.worldbooks)) state.worldbooks = boot.worldbooks;
    if (Array.isArray(boot.builtinWriterPresets)) state.builtinWriterPresets = boot.builtinWriterPresets;
    if (Array.isArray(boot.writerKnowledgeModules)) state.writerKnowledgeModules = boot.writerKnowledgeModules;
    if (boot.defaultPrompts) {
      state.defaultPrompts = { writer: '', step1: '', step2: '', step3: '', ...boot.defaultPrompts };
    }
    if (typeof boot.defaultJailbreakPrompt === 'string') {
      state.defaultJailbreakPrompt = boot.defaultJailbreakPrompt;
    }
    if (boot.defaultComfyWorkflow) state.defaultComfyWorkflow = boot.defaultComfyWorkflow;
    if (Array.isArray(boot.activePacks)) state.activePacks = boot.activePacks;
    else if (Array.isArray(boot.packs)) state.activePacks = boot.packs;
    state.bootstrapped = true;
    return true;
  } catch (err) {
    console.warn('[CineFrame] Bootstrap fetch failed (offline fallback mode):', err);
    return false;
  }
}

async function saveServerConfig(patch, opts = {}) {
  if (!state.bootstrapped) {
    const ok = await fetchBootstrapData();
    if (!ok || !state.bootstrapped) {
      const msg = '服务端配置尚未同步完成，已阻止覆盖保存';
      if (!opts.silent) showToast(msg, 'err');
      return { ok: false, error: msg };
    }
  }

  const prevSnapshot = cloneBookSafe(state.serverConfig);
  const cleanPatch = patch && typeof patch === 'object' ? { ...patch } : {};
  const transientFlags = {};
  for (const fk of ['_allowEmptyKeys', '_allowEmptyChains', '_allowEmptyProfiles', '_clear']) {
    if (Object.prototype.hasOwnProperty.call(cleanPatch, fk)) {
      transientFlags[fk] = cleanPatch[fk];
      delete cleanPatch[fk];
    }
  }
  Object.assign(state.serverConfig, cleanPatch);
  try {
    const res = await apiFetch('/config', {
      method: 'POST',
      body: {
        ...state.serverConfig,
        ...transientFlags,
        _bootstrapped: true,
      },
    });
    if (res?.config) {
      mergeServerConfigInPlace(state.serverConfig, res.config);
    }
    return { ok: true, config: state.serverConfig };
  } catch (err) {
    if (prevSnapshot) {
      for (const k of Object.keys(state.serverConfig)) {
        if (!(k in prevSnapshot)) delete state.serverConfig[k];
      }
      mergeServerConfigInPlace(state.serverConfig, prevSnapshot);
    }
    const msg = err?.message || '保存配置失败';
    if (!opts.silent) showToast(msg, 'err');
    return { ok: false, error: msg };
  }
}

function clearTrackedJobsAndErrorsForServerJob(serverJobId, mesId, swipeId, slotGroupId) {
  const localId = serverJobId ? state.serverJobMap.get(serverJobId) : '';
  if (localId) {
    state.activeJobs.delete(localId);
    state.serverJobMap.delete(serverJobId);
  }
  if (mesId >= 0) {
    state.inlineErrors.delete(`${mesId}:${swipeId}:${slotGroupId || 'main'}`);
  }
}

function extractSlotOverridesFromServerJob(sj) {
  if (!sj || typeof sj !== 'object') return {};
  const out = {};
  if (String(sj.targetTextOverride || '').trim()) out.targetTextOverride = String(sj.targetTextOverride);
  if (String(sj.sizeModeOverride || '').trim()) out.sizeModeOverride = String(sj.sizeModeOverride).trim();
  if (Number.isFinite(Number(sj.widthOverride)) && Number(sj.widthOverride) > 0) {
    out.widthOverride = Number(sj.widthOverride);
  }
  if (Number.isFinite(Number(sj.heightOverride)) && Number(sj.heightOverride) > 0) {
    out.heightOverride = Number(sj.heightOverride);
  }
  if (String(sj.characterScopeOverride || '').trim()) {
    out.characterScopeOverride = String(sj.characterScopeOverride).trim();
  }
  if (sj.persistMaxFramesOverride !== false && Number.isFinite(Number(sj.maxFrames)) && Number(sj.maxFrames) > 0) {
    const mf = normalizeMaxFrames(sj.maxFrames, 1);
    if (String(sj.slotGroupId || '').trim() || String(sj.targetTextOverride || '').trim()) {
      out.maxFramesOverride = mf;
    }
  }
  return out;
}

async function commitRecoveredServerJobImages(sj, localJob, resultLike = null) {
  const images = Array.isArray(resultLike?.images)
    ? resultLike.images
    : (Array.isArray(sj?.images) ? sj.images : []);
  if (!images.length || !sj?.id) return 0;

  if (state.recoveringJobIds.has(sj.id)) return 0;
  state.recoveringJobIds.add(sj.id);
  try {
    const ctx = getCtx();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const resolvedMesId = localJob.targetUid
      ? resolveMesIndexByUid(chat, localJob.targetUid, localJob.mesId)
      : resolveMesIndexByUid(chat, '', localJob.mesId);
    const mes = resolvedMesId >= 0 ? chat[resolvedMesId] : null;
    if (!mes) return 0;
    const pendingAckSave = state.inFlightAckSaveMap.get(sj.id);
    if (pendingAckSave) {
      await pendingAckSave.catch(() => false);
    }
    if (hasAckedJobId(mes, sj.id)) return 0;

    if (isHostMvuExtraAnalysisRunning()) {
      updateJobState(localJob.jobId, {
        step: 4,
        status: 'running',
        waitingMvu: true,
        mvuPhase: 'post',
        message: '④ 等待状态栏结算…',
      });
      await waitForHostMvuExtraAnalysisSettled({
        maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS,
        shouldAbort: () => localJob.cancelled || localJob.signal?.aborted,
      });
      if (localJob.cancelled || localJob.signal?.aborted) {
        throw new Error('已取消');
      }
      localJob.waitingMvu = false;
      localJob.mvuPhase = '';
    }

    const shouldPersistMf = sj.persistMaxFramesOverride !== false
      && Boolean(String(sj.slotGroupId || '').trim() || String(sj.targetTextOverride || '').trim());
    const items = buildBatchItemsFromServerJob({
      images,
      storyboard: resultLike?.storyboard || sj.storyboard,
      expandedFrames: resultLike?.expandedFrames || sj.expandedFrames,
      slotGroupId: sj.slotGroupId || '',
      cardSlug: sj.cardSlug || '',
      engine: sj.engine || '',
      chainId: sj.chainId || '',
      overrides: extractSlotOverridesFromServerJob(sj),
      persistMaxFramesOverride: shouldPersistMf,
      mes,
      swipeId: localJob.swipeId,
      skipExisting: true,
    });
    if (!items.length) return 0;

    const wr = upsertResultsIntoMessage({
      mesId: resolvedMesId,
      targetUid: localJob.targetUid,
      expectedChatId: localJob.chatId || getCurrentChatId(),
      swipeId: localJob.swipeId,
      slotGroupId: sj.slotGroupId || '',
      ackJobId: sj.id,
      items,
    });
    if (wr.ok) {
      const savedOk = await Promise.resolve(wr.savePromise).then((v) => v !== false, () => false);
      if (savedOk) {
        await ackServerJob(sj.id);
      }
      return wr.writtenCount || 0;
    }
    return 0;
  } finally {
    state.recoveringJobIds.delete(sj.id);
  }
}

async function resumeRecoveredRunningJob(sj, localJobId) {
  const local = state.activeJobs.get(localJobId);
  if (!local) return;
  try {
    const doneResult = await waitForServerJobCompletion(sj.id, localJobId, {
      maxFrames: sj.maxFrames || local.maxFrames || 1,
    });
    await commitRecoveredServerJobImages(sj, local, doneResult);
    state.activeJobs.delete(localJobId);
    state.serverJobMap.delete(sj.id);
    scheduleReconcile();
  } catch (err) {
    const errSj = err?.serverJob || local.serverTerminalResult || null;
    const salvageImages = Array.isArray(errSj?.images)
      ? errSj.images
      : (Array.isArray(err?.images) ? err.images : []);
    if (salvageImages.length > 0) {
      const mergedSj = errSj ? { ...sj, ...errSj } : { ...sj, images: salvageImages };
      const savedCnt = await commitRecoveredServerJobImages(mergedSj, local, mergedSj).catch(() => 0);
      if (savedCnt > 0 && err?.message !== '已取消') {
        showToast(`后台任务部分完成（已保留前 ${savedCnt} 张）：${err.message}`, 'warn');
      }
    }
    state.activeJobs.delete(localJobId);
    state.serverJobMap.delete(sj.id);
    scheduleReconcile();
    if (err?.message !== '已取消') {
      console.warn('[CineFrame] 恢复运行中任务轮询失败:', err?.message || err);
    }
  }
}

let recoverInFlightPromise = null;
let recoverPendingAgain = false;

async function runRecoverCompletedJobsOnce() {
  const ctx = getCtx();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  if (!chat.length) return { recoveredCount: 0, resumedCount: 0 };

  const curChatId = getCurrentChatId();
  const targetUids = chat.map((m) => m?.extra?.cineframe?.__uid).filter(Boolean);
  if (!curChatId && !targetUids.length) return { recoveredCount: 0, resumedCount: 0 };

  const qs = new URLSearchParams({ limit: '60' });
  if (curChatId) qs.set('chatId', curChatId);
  if (targetUids.length) qs.set('targetUids', targetUids.join(','));

  const data = await apiFetch(`/jobs?${qs.toString()}`, { timeoutMs: 12000 }).catch(() => null);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  if (!jobs.length) return { recoveredCount: 0, resumedCount: 0 };

  let recoveredCount = 0;
  let resumedCount = 0;
  const ackTasks = [];

  for (const sj of jobs) {
    if (!sj?.id) continue;
    const uidIdx = sj.targetUid ? resolveMesIndexByUid(chat, sj.targetUid, -1) : -1;
    const chatMatched = Boolean(sj.chatId && curChatId && sj.chatId === curChatId);
    const resolvedMesId = uidIdx >= 0 ? uidIdx : (chatMatched ? resolveMesIndexByUid(chat, '', sj.mesId) : -1);
    const mes = resolvedMesId >= 0 ? chat[resolvedMesId] : null;
    if (!mes) continue;

    const swipeId = Number.isInteger(sj.swipeId) ? sj.swipeId : getMessageSwipeId(mes);

    if (sj.status === 'running') {
      if (state.serverJobMap.has(sj.id)) {
        const existingLocalId = state.serverJobMap.get(sj.id);
        updateJobState(existingLocalId, {
          step: sj.step || 1,
          message: sj.message || sj.progressText || '',
        });
        continue;
      }
      const alreadyTrackedSlot = Array.from(state.activeJobs.values()).some(
        (j) => j.status === 'running'
          && Number(j.mesId) === resolvedMesId
          && Number(j.swipeId) === swipeId
          && String(j.slotGroupId || '') === String(sj.slotGroupId || ''),
      );
      if (alreadyTrackedSlot) continue;

      const localJobId = `rec_${sj.id}`;
      const abortCtrl = new AbortController();
      const jobOverrides = extractSlotOverridesFromServerJob(sj);
      const createdTs = sj.createdAt ? (Date.parse(sj.createdAt) || Date.now()) : Date.now();
      const recJob = {
        jobId: localJobId,
        serverJobId: sj.id,
        mesId: resolvedMesId,
        targetUid: sj.targetUid || ensureMessageUid(mes),
        chatId: sj.chatId || curChatId,
        swipeId,
        slotGroupId: sj.slotGroupId || '',
        ...jobOverrides,
        maxFrames: normalizeMaxFrames(sj.maxFrames, 1),
        startedAt: createdTs,
        status: 'running',
        step: sj.step || 1,
        message: sj.message || sj.progressText || '正在后台继续绘制...',
        cancelled: false,
        abortCtrl,
        signal: abortCtrl.signal,
      };
      state.activeJobs.set(localJobId, recJob);
      state.serverJobMap.set(sj.id, localJobId);
      state.inlineErrors.delete(`${resolvedMesId}:${swipeId}:${sj.slotGroupId || 'main'}`);
      resumedCount += 1;
      scheduleReconcile();
      resumeRecoveredRunningJob(sj, localJobId);
      continue;
    }

    if (sj.status === 'paused' && !sj.ackedAt) {
      if (!state.serverJobMap.has(sj.id)) {
        const localJobId = `rec_p_${sj.id}`;
        const abortCtrl = new AbortController();
        const jobOverrides = extractSlotOverridesFromServerJob(sj);
        const pauseStep = sj.pauseStage === 'after_step3' || Number(sj.step) === 3 ? 3 : 2;
        const pausedStatus = pauseStep === 3 ? 'paused_step3' : 'paused_step2';
        state.activeJobs.set(localJobId, {
          jobId: localJobId,
          serverJobId: sj.id,
          mesId: resolvedMesId,
          targetUid: sj.targetUid || ensureMessageUid(mes),
          chatId: sj.chatId || curChatId,
          swipeId,
          slotGroupId: sj.slotGroupId || '',
          ...jobOverrides,
          maxFrames: normalizeMaxFrames(sj.maxFrames, 1),
          startedAt: sj.createdAt ? (Date.parse(sj.createdAt) || Date.now()) : Date.now(),
          pausedAt: sj.updatedAt ? (Date.parse(sj.updatedAt) || Date.now()) : Date.now(),
          status: pausedStatus,
          step: pauseStep,
          storyboard: sj.storyboard || null,
          expandedFrames: sj.expandedFrames || null,
          message: sj.message || '等待您的审片确认',
          cancelled: false,
          abortCtrl,
          signal: abortCtrl.signal,
        });
        state.serverJobMap.set(sj.id, localJobId);
        resumedCount += 1;
      }
      continue;
    }

    const isTerminalWithRecoverableImages = sj.status === 'completed'
      || sj.status === 'done'
      || ((sj.status === 'failed' || sj.status === 'cancelled') && Array.isArray(sj.images) && sj.images.length > 0);

    if (isTerminalWithRecoverableImages) {
      if (sj.ackedAt) continue;
      if (state.recoveringJobIds.has(sj.id)) continue;
      if (hasAckedJobId(mes, sj.id)) {
        const pendingSave = state.inFlightAckSaveMap.get(sj.id) || null;
        ackTasks.push({ jobId: sj.id, waitSave: pendingSave });
        continue;
      }
      const images = Array.isArray(sj.images) ? sj.images : [];
      if (!images.length) continue;

      state.recoveringJobIds.add(sj.id);
      try {
        const shouldPersistMf = sj.persistMaxFramesOverride !== false
          && Boolean(String(sj.slotGroupId || '').trim() || String(sj.targetTextOverride || '').trim());
        const missingItems = buildBatchItemsFromServerJob({
          images,
          storyboard: sj.storyboard,
          expandedFrames: sj.expandedFrames,
          slotGroupId: sj.slotGroupId || '',
          cardSlug: sj.cardSlug || '',
          engine: sj.engine || '',
          chainId: sj.chainId || '',
          overrides: extractSlotOverridesFromServerJob(sj),
          persistMaxFramesOverride: shouldPersistMf,
          mes,
          swipeId,
          skipExisting: true,
        });

        clearTrackedJobsAndErrorsForServerJob(sj.id, resolvedMesId, swipeId, sj.slotGroupId);

        if (missingItems.length > 0) {
          if (isHostMvuExtraAnalysisRunning()) {
            await waitForHostMvuExtraAnalysisSettled({ maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS });
          }
          const wr = upsertResultsIntoMessage({
            mesId: resolvedMesId,
            targetUid: sj.targetUid || ensureMessageUid(mes),
            expectedChatId: sj.chatId || curChatId,
            swipeId,
            slotGroupId: sj.slotGroupId || '',
            ackJobId: sj.id,
            items: missingItems,
          });
          if (wr.ok) {
            recoveredCount += wr.writtenCount;
            ackTasks.push({ jobId: sj.id, waitSave: wr.savePromise });
          }
        } else {
          if (isHostMvuExtraAnalysisRunning()) {
            await waitForHostMvuExtraAnalysisSettled({ maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS });
          }
          const recorded = recordAckedJobId(mes, sj.id);
          if (recorded) {
            const p = persistChatSafely(curChatId || sj.chatId).then((savedOk) => {
              if (savedOk === false) removeAckedJobId(mes, sj.id);
              return savedOk !== false;
            });
            trackInFlightAckSave(sj.id, p);
            ackTasks.push({ jobId: sj.id, waitSave: p });
          } else {
            const pendingSave = state.inFlightAckSaveMap.get(sj.id) || null;
            ackTasks.push({ jobId: sj.id, waitSave: pendingSave });
          }
        }
      } finally {
        state.recoveringJobIds.delete(sj.id);
      }
    }
  }

  for (const t of ackTasks) {
    if (!t.waitSave) {
      await ackServerJob(t.jobId);
    } else {
      const savedOk = await Promise.resolve(t.waitSave).then((v) => v !== false, () => false);
      if (savedOk) {
        await ackServerJob(t.jobId);
      }
    }
  }
  if (recoveredCount > 0 || resumedCount > 0) {
    scheduleReconcile();
  }
  return { recoveredCount, resumedCount };
}

async function recoverCompletedJobsForChat(opts = {}) {
  if (recoverInFlightPromise) {
    recoverPendingAgain = true;
    return recoverInFlightPromise;
  }
  recoverInFlightPromise = (async () => {
    let totalRecovered = 0;
    let totalResumed = 0;
    do {
      recoverPendingAgain = false;
      const res = await runRecoverCompletedJobsOnce(opts).catch((err) => {
        console.warn('[CineFrame] 补挂载后台任务失败:', err?.message || err);
        return { recoveredCount: 0, resumedCount: 0 };
      });
      totalRecovered += res.recoveredCount || 0;
      totalResumed += res.resumedCount || 0;
    } while (recoverPendingAgain);
    return { recoveredCount: totalRecovered, resumedCount: totalResumed };
  })().finally(() => {
    recoverInFlightPromise = null;
  });
  return recoverInFlightPromise;
}

function handleRealtimeJobProgress(data) {
  if (!data) return;
  const localId = state.serverJobMap.get(data.jobId);
  if (localId) {
    const patch = {
      step: data.step || 1,
      message: data.message || data.progressText || '',
    };
    if (data.status === 'paused') {
      patch.status = patch.step === 2 ? 'paused_step2' : (patch.step === 3 ? 'paused_step3' : 'paused');
    }
    if (data.storyboard) patch.storyboard = data.storyboard;
    if (data.expandedFrames) patch.expandedFrames = data.expandedFrames;
    updateJobState(localId, patch);
  }
}

function handleRealtimeJobCompleted(data) {
  const sj = data?.job || data;
  const jobId = data?.jobId || sj?.id;
  const localId = jobId ? state.serverJobMap.get(jobId) : '';
  const local = localId ? state.activeJobs.get(localId) : null;
  if (local && sj) {
    local.serverTerminalResult = sj;
    local.wakePoll?.();
  }
  if (workbenchMgr) workbenchMgr.renderIfOpen();
  const hasRecoverable = Boolean(
    sj && (
      sj.status === 'completed'
      || sj.status === 'done'
      || ((sj.status === 'failed' || sj.status === 'cancelled') && Array.isArray(sj.images) && sj.images.length > 0)
    ),
  );
  if (!local && hasRecoverable) {
    recoverCompletedJobsForChat({ reason: 'sse_job_terminal' });
  }
}

function handleRealtimeImageCreated() {
  if (workbenchMgr) workbenchMgr.renderIfOpen();
}

function connectSse() {
  if (getRuntimeMode() === 'standalone') {
    if (state.localEventsWired) return;
    state.localEventsWired = true;
    subscribeRuntimeLocalEvents((evt) => {
      if (!evt || !evt.event) return;
      if (evt.event === 'job_progress') handleRealtimeJobProgress(evt.data);
      else if (evt.event === 'job_completed' || evt.event === 'job_failed' || evt.event === 'job_cancelled') {
        handleRealtimeJobCompleted(evt.data);
      } else if (evt.event === 'image_created') handleRealtimeImageCreated();
    }).catch(() => {
      state.localEventsWired = false;
    });
    return;
  }

  if (state.sse) return;
  try {
    const es = new EventSource('/api/plugins/cineframe/events');
    state.sse = es;
    es.onopen = () => {
      state.sseBackoffMs = 2500;
      recoverCompletedJobsForChat({ reason: 'sse_open' });
    };

    es.addEventListener('job_progress', (ev) => {
      try {
        handleRealtimeJobProgress(JSON.parse(ev.data));
      } catch {
        /* ignore */
      }
    });

    for (const evtName of ['job_completed', 'job_failed', 'job_cancelled']) {
      es.addEventListener(evtName, (ev) => {
        try {
          handleRealtimeJobCompleted(JSON.parse(ev.data));
        } catch {
          /* ignore */
        }
      });
    }

    es.addEventListener('image_created', () => {
      handleRealtimeImageCreated();
    });

    es.onerror = () => {
      es.close();
      state.sse = null;
      if (!state.sseReconnectTimer) {
        state.sseReconnectTimer = setTimeout(() => {
          state.sseReconnectTimer = null;
          connectSse();
        }, state.sseBackoffMs);
        state.sseBackoffMs = Math.min(30000, state.sseBackoffMs * 1.6);
      }
    };
  } catch {
    /* SSE 不可用时轮询兜底 */
  }
}

/* ============================================================================
 * 灵动悬浮球与扩展菜单栏双入口
 * ========================================================================== */

function loadDockPos() {
  if (dockPos) return dockPos;
  try {
    const raw = localStorage.getItem(DOCK_POS_STORAGE_KEY);
    if (raw) dockPos = JSON.parse(raw);
  } catch {
    dockPos = null;
  }
  if (!dockPos || typeof dockPos.xRatio !== 'number') {
    dockPos = { xRatio: 0.94, yRatio: 0.72 };
  }
  return dockPos;
}

function applyDockPos(wrap) {
  if (!wrap) return;
  const pos = loadDockPos();
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  const orb = wrap.querySelector('[data-cf-orb]');
  const orbRect = orb?.getBoundingClientRect?.();
  const orbW = orbRect?.width > 0 ? orbRect.width : 36;
  const orbH = orbRect?.height > 0 ? orbRect.height : 36;
  const rawOrbLeft = pos.xRatio * vw;
  const isRight = rawOrbLeft + orbW / 2 >= vw / 2;
  wrap.classList.toggle('is-right', isRight);
  wrap.classList.toggle('is-left', !isRight);

  const wrapRect = wrap.getBoundingClientRect?.() || { width: orbW, height: orbH };
  const wrapW = Math.max(orbW, wrapRect.width || orbW);
  const wrapH = Math.max(orbH, wrapRect.height || orbH);
  const desiredLeft = isRight ? rawOrbLeft - Math.max(0, wrapW - orbW) : rawOrbLeft;
  const maxLeft = Math.max(8, vw - wrapW - 8);
  const maxTop = Math.max(8, vh - wrapH - 8);
  const left = Math.max(8, Math.min(maxLeft, desiredLeft));
  const top = Math.max(8, Math.min(maxTop, pos.yRatio * vh));
  if (wrap.style) {
    wrap.style.left = `${left}px`;
    wrap.style.top = `${top}px`;
  }
}

let orbTickTimer = null;

function hasFloatingDockActivity() {
  for (const j of state.activeJobs.values()) {
    if (j && (j.status === 'running' || j.status?.startsWith('paused'))) return true;
  }
  return state.inlineErrors.size > 0;
}

function getOrbDisplayModel() {
  const jobs = Array.from(state.activeJobs.values());
  const runningJobs = jobs.filter((j) => j.status === 'running');
  const pausedJobs = jobs.filter((j) => j.status?.startsWith('paused'));
  const cur = runningJobs[0] || pausedJobs[0] || null;
  if (cur) {
    const isPreWaitingMvu = Boolean(cur.waitingMvu && (cur.mvuPhase === 'pre' || Number(cur.step) === 0));
    const step = isPreWaitingMvu ? 0 : Math.min(4, Math.max(1, Number(cur.step) || 1));
    const isPaused = Boolean(cur.status?.startsWith('paused'));
    if (isPaused) {
      const text = cur.status === 'paused_step3' ? '③ 待审词 · 点击继续' : '② 待审片 · 点击继续';
      const pct = cur.status === 'paused_step3' ? 75 : 50;
      return {
        mode: 'paused',
        pct,
        text,
        ariaLabel: `绘幕待审：${text}`,
        title: `绘幕 · ${text}`,
        showCancel: false,
        cancelAriaLabel: '',
        cancelTitle: '',
        job: cur,
        errItem: null,
      };
    }

    const pctMap = { 0: 10, 1: 25, 2: 50, 3: 75, 4: 90 };
    const pct = pctMap[step] ?? 25;
    const sec = Math.max(0, Math.floor((Date.now() - (cur.startedAt || Date.now())) / 1000));
    const msg = String(cur.message || '');
    let text = '';
    if (isPreWaitingMvu) {
      text = `⏳ 等待变量解析 · ${sec}s`;
    } else if (step === 1) text = `① 认卡挂书 · ${sec}s`;
    else if (step === 2) text = `② 撰写分镜 · ${sec}s`;
    else if (step === 3) text = `③ 扩充词条 · ${sec}s`;
    else if (cur.waitingMvu || /等待状态栏结算|待状态栏落盘/.test(msg)) {
      text = '④ 待状态栏落盘…';
    } else {
      const fm = msg.match(/(\d+\s*\/\s*\d+)/);
      const frameProgress = fm ? fm[1].replace(/\s+/g, '') : '';
      text = frameProgress ? `④ 出图中 ${frameProgress} · ${sec}s` : `④ 出图中 · ${sec}s`;
    }
    return {
      mode: 'running',
      pct,
      text,
      ariaLabel: `绘幕运行中：${text}（点击打开总控）`,
      title: `绘幕 · ${text} · 点击打开总控`,
      showCancel: true,
      cancelAriaLabel: '取消当前配图',
      cancelTitle: '取消配图',
      job: cur,
      errItem: null,
    };
  }

  const errList = Array.from(state.inlineErrors.values());
  const latestErr = errList[errList.length - 1] || null;
  if (latestErr) {
    return {
      mode: 'err',
      pct: 100,
      text: '配图失败 · 点击查看',
      ariaLabel: '绘幕配图失败（点击打开总控查看或重试）',
      title: `绘幕配图失败：${latestErr.message || '点击查看'}`,
      showCancel: true,
      cancelAriaLabel: '忽略失败提醒',
      cancelTitle: '忽略',
      job: null,
      errItem: latestErr,
    };
  }

  return {
    mode: 'idle',
    pct: 0,
    text: '',
    ariaLabel: '打开绘幕工作台（可拖拽移动）',
    title: '绘幕工作台 · 点击打开，拖拽贴边',
    showCancel: false,
    cancelAriaLabel: '',
    cancelTitle: '',
    job: null,
    errItem: null,
  };
}

function stopOrbTickTimer() {
  if (orbTickTimer) {
    clearInterval(orbTickTimer);
    orbTickTimer = null;
  }
}

function syncOrbTickTimer() {
  const hasRunning = Array.from(state.activeJobs.values()).some((j) => j.status === 'running');
  if (!hasRunning) {
    stopOrbTickTimer();
    return;
  }
  if (orbTickTimer) return;
  orbTickTimer = setInterval(() => {
    const stillRunning = Array.from(state.activeJobs.values()).some((j) => j.status === 'running');
    if (!stillRunning) {
      stopOrbTickTimer();
      return;
    }
    const model = getOrbDisplayModel();
    const pillTextEl = dockShadow?.querySelector('[data-cf-orb-pill-text]');
    if (pillTextEl && model.mode === 'running' && pillTextEl.textContent !== model.text) {
      pillTextEl.textContent = model.text;
    }
    const wbOverlay = workbenchMgr?.getOverlayHost?.();
    const dirElapsedEl = wbOverlay?.shadowRoot?.querySelector?.('[data-cf-dir-elapsed]');
    if (dirElapsedEl && model.job) {
      const sec = Math.max(0, Math.floor((Date.now() - (model.job.startedAt || Date.now())) / 1000));
      const nextElapsed = `${sec}s`;
      if (dirElapsedEl.textContent !== nextElapsed) {
        dirElapsedEl.textContent = nextElapsed;
      }
    }
  }, 1000);
}

function teardownFloatingDock() {
  stopOrbTickTimer();
  if (state.reconcileRaf) {
    if (typeof cancelAnimationFrame === 'function') {
      try { cancelAnimationFrame(state.reconcileRaf); } catch { /* ignore */ }
    }
    try { clearTimeout(state.reconcileRaf); } catch { /* ignore */ }
    state.reconcileRaf = 0;
  }
  dockAbortCtrl?.abort();
  dockAbortCtrl = null;
  dockHost?.remove();
  dockHost = null;
  dockShadow = null;
}

function ensureFloatingDockMounted({ syncTheme = true, skipUiSync = false } = {}) {
  const prefs = getPrefs();
  ensureToastHostMounted({ syncTheme });
  const shouldShow = prefs.showFloatingDock !== false || hasFloatingDockActivity();
  if (!shouldShow) {
    teardownFloatingDock();
    return;
  }
  if (dockShadow && dockHost?.isConnected) {
    if (syncTheme) applyAtomicTheme(resolveEffectiveTheme(prefs.themeMode), [dockHost]);
    return;
  }

  dockAbortCtrl?.abort();
  dockAbortCtrl = new AbortController();
  const { signal } = dockAbortCtrl;

  dockHost = document.createElement('div');
  dockHost.id = 'cf-floating-dock-host';
  dockHost.setAttribute('data-theme', resolveEffectiveTheme(prefs.themeMode));
  dockShadow = dockHost.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = FLOATING_DOCK_CSS;
  dockShadow.appendChild(styleEl);

  const wrap = document.createElement('div');
  wrap.className = 'cf-dock-wrap';

  const orb = document.createElement('button');
  orb.type = 'button';
  orb.className = 'cf-orb';
  orb.setAttribute('data-cf-orb', '');
  orb.setAttribute('aria-label', '打开绘幕工作台（可拖拽移动）');
  orb.title = '绘幕工作台 · 点击打开，拖拽贴边';
  orb.innerHTML = svgIcon('brush', { size: 16 });
  const orbRing = document.createElement('span');
  orbRing.className = 'cf-orb-ring';
  orbRing.setAttribute('aria-hidden', 'true');
  orb.insertBefore(orbRing, orb.firstChild);

  const pill = document.createElement('div');
  pill.className = 'cf-orb-pill';
  pill.setAttribute('data-cf-orb-pill', '');
  pill.hidden = true;

  const pillMain = document.createElement('button');
  pillMain.type = 'button';
  pillMain.className = 'cf-orb-pill-main cf-num';
  pillMain.setAttribute('data-cf-orb-pill-main', '');
  pillMain.setAttribute('aria-label', '查看当前生成进度');

  const pillText = document.createElement('span');
  pillText.className = 'cf-orb-pill-text';
  pillText.setAttribute('data-cf-orb-pill-text', '');
  pillMain.appendChild(pillText);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'cf-orb-pill-close';
  cancelBtn.setAttribute('data-cf-orb-cancel', '');
  cancelBtn.hidden = true;
  cancelBtn.setAttribute('aria-label', '取消当前配图');
  cancelBtn.title = '取消';
  cancelBtn.innerHTML = svgIcon('close', { size: 12 });

  pill.appendChild(pillMain);
  pill.appendChild(cancelBtn);
  wrap.appendChild(orb);
  wrap.appendChild(pill);

  dockShadow.appendChild(wrap);
  if (document.body) {
    document.body.appendChild(dockHost);
    applyDockPos(wrap);
  }

  let dragState = null;
  let suppressClickUntil = 0;

  orb.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const rect = wrap.getBoundingClientRect?.() || { left: 0, top: 0, width: 36, height: 36 };
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      wrapW: rect.width || 36,
      wrapH: rect.height || 36,
      dragging: false,
    };
  }, { signal });

  window.addEventListener?.('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.dragging) {
      if (Math.hypot(dx, dy) < 10) return;
      dragState.dragging = true;
      wrap.classList.add('is-dragging');
      try { orb.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const maxLeft = Math.max(8, vw - dragState.wrapW - 8);
    const maxTop = Math.max(8, vh - dragState.wrapH - 8);
    const nx = Math.max(8, Math.min(maxLeft, dragState.startLeft + dx));
    const ny = Math.max(8, Math.min(maxTop, dragState.startTop + dy));
    if (wrap.style) {
      wrap.style.left = `${nx}px`;
      wrap.style.top = `${ny}px`;
    }
  }, { signal });

  const endDrag = (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const wasDragging = dragState.dragging;
    dragState = null;
    wrap.classList.remove('is-dragging');
    if (!wasDragging) return;
    try { orb.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const orbRect = orb.getBoundingClientRect?.() || { left: 0, top: 0, width: 36 };
    const orbW = orbRect.width || 36;
    const isRight = orbRect.left + orbW / 2 >= vw / 2;
    const snappedOrbLeft = isRight ? Math.max(8, vw - orbW - 12) : 12;
    dockPos = { xRatio: snappedOrbLeft / vw, yRatio: orbRect.top / vh };
    try { localStorage.setItem(DOCK_POS_STORAGE_KEY, JSON.stringify(dockPos)); } catch { /* ignore */ }
    applyDockPos(wrap);
    suppressClickUntil = Date.now() + 320;
  };
  window.addEventListener?.('pointerup', endDrag, { signal });
  window.addEventListener?.('pointercancel', endDrag, { signal });

  const handleDockClick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (Date.now() < suppressClickUntil) {
      suppressClickUntil = 0;
      return;
    }
    workbenchMgr?.open('director');
  };
  orb.addEventListener('click', handleDockClick, { signal });
  pillMain?.addEventListener('click', handleDockClick, { signal });
  cancelBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const model = getOrbDisplayModel();
    if (model.mode === 'running' && model.job) {
      cancelJobById(model.job.jobId);
      showToast('已取消配图', 'info');
    } else if (model.mode === 'err' && model.errItem) {
      state.inlineErrors.delete(model.errItem.key);
      updateFloatingDockUI();
      workbenchMgr?.renderIfOpen?.();
    }
  }, { signal });

  window.addEventListener?.('resize', () => {
    if (wrap.isConnected) applyDockPos(wrap);
  }, { signal });

  if (!skipUiSync) {
    updateFloatingDockUI();
  }
}

function pruneExpiredPausedJobs() {
  const now = Date.now();
  let removed = false;
  for (const [jid, job] of state.activeJobs.entries()) {
    if (!job) {
      state.activeJobs.delete(jid);
      removed = true;
      continue;
    }
    if (job.status?.startsWith('paused')) {
      const refTime = Number(job.pausedAt || job.startedAt || 0);
      if (refTime > 0 && now - refTime > PAUSED_JOB_TTL_MS) {
        if (job.serverJobId) {
          apiFetch(`/jobs/${encodeURIComponent(job.serverJobId)}/cancel`, { method: 'POST', timeoutMs: 8000 }).catch(() => {});
          state.serverJobMap.delete(job.serverJobId);
        }
        state.activeJobs.delete(jid);
        removed = true;
      }
    }
  }
  if (removed) scheduleReconcile();
}

function updateFloatingDockUI() {
  pruneExpiredPausedJobs();
  syncExtPanelUI();
  const prefs = getPrefs();
  const shouldShow = prefs.showFloatingDock !== false || hasFloatingDockActivity();
  if (!shouldShow) {
    teardownFloatingDock();
    return;
  }
  if (!dockShadow || !dockHost?.isConnected) {
    ensureFloatingDockMounted({ syncTheme: true, skipUiSync: true });
  }
  if (!dockShadow) return;
  const wrap = dockShadow.querySelector('.cf-dock-wrap');
  const orb = dockShadow.querySelector('[data-cf-orb]');
  const pill = dockShadow.querySelector('[data-cf-orb-pill]');
  const pillMain = dockShadow.querySelector('[data-cf-orb-pill-main]');
  const pillText = dockShadow.querySelector('[data-cf-orb-pill-text]');
  const cancelBtn = dockShadow.querySelector('[data-cf-orb-cancel]');
  if (!wrap || !orb || !pill) return;

  const model = getOrbDisplayModel();
  orb.classList.toggle('is-busy', model.mode === 'running');
  orb.classList.toggle('is-paused', model.mode === 'paused');
  orb.classList.toggle('is-err', model.mode === 'err');
  orb.style.setProperty('--cf-step-pct', String(model.pct));
  orb.setAttribute('aria-label', model.ariaLabel);
  orb.title = model.title;

  if (model.mode === 'idle') {
    pill.hidden = true;
    pill.classList.remove('is-busy', 'is-paused', 'is-err');
    if (pillText) pillText.textContent = '';
    if (cancelBtn) cancelBtn.hidden = true;
  } else {
    pill.hidden = false;
    pill.classList.toggle('is-busy', model.mode === 'running');
    pill.classList.toggle('is-paused', model.mode === 'paused');
    pill.classList.toggle('is-err', model.mode === 'err');
    if (pillText) pillText.textContent = model.text;
    if (pillMain) pillMain.setAttribute('aria-label', model.ariaLabel);
    if (cancelBtn) {
      cancelBtn.hidden = !model.showCancel;
      if (model.showCancel) {
        cancelBtn.setAttribute('aria-label', model.cancelAriaLabel);
        cancelBtn.title = model.cancelTitle;
      }
    }
  }

  syncOrbTickTimer();
  applyDockPos(wrap);
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (wrap.isConnected) applyDockPos(wrap);
    });
  }
}

function mountSettingsPanel() {
  if (document.getElementById('cf-ext-panel')) return true;
  const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!container) return false;

  const prefs = getPrefs();
  const block = document.createElement('div');
  block.id = 'cf-ext-panel';
  block.className = 'extension_container';
  block.innerHTML = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <div class="cf-ext-header-title">
          <b>绘幕 (CineFrame)</b>
          <span class="cf-ext-update-badge" data-cf-ext-update-badge role="button" tabindex="0" hidden></span>
        </div>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <div class="cf-ext-body">
          <div class="cf-ext-status-card">
            <div class="cf-ext-status-left">
              <span class="cf-ext-dot" data-cf-ext-dot aria-hidden="true"></span>
              <span class="cf-ext-status-text" data-cf-ext-status>服务连接中</span>
            </div>
            <span class="cf-ext-engine" data-cf-ext-engine>NovelAI</span>
          </div>

          <div class="cf-ext-actions">
            <button type="button" class="cf-ext-btn cf-ext-btn--primary" data-cf-ext-act="open-wb">
              ${svgIcon('sliders', { size: 14 })}<span>打开绘幕工作台</span>
            </button>
            <button type="button" class="cf-ext-btn" data-cf-ext-act="draw-latest">
              ${svgIcon('brush', { size: 14 })}<span>最新楼配图</span>
            </button>
            <button type="button" class="cf-ext-btn" data-cf-ext-act="install-bridge">
              ${svgIcon('download', { size: 14 })}<span>检查更新 · 同步底座</span>
            </button>
          </div>

          <div class="cf-ext-toggles">
            <label class="checkbox_label">
              <input type="checkbox" data-cf-ext-check="autoIllustrate" ${prefs.autoIllustrate ? 'checked' : ''} />
              <span>自动随楼配图</span>
            </label>
            <label class="checkbox_label">
              <input type="checkbox" data-cf-ext-check="showFloatingDock" ${prefs.showFloatingDock !== false ? 'checked' : ''} />
              <span>显示悬浮入口</span>
            </label>
          </div>

          <p class="cf-ext-hint">命令：/cf-open · /cf-wb · /cf-draw</p>
        </div>
      </div>
    </div>
  `;
  container.appendChild(block);

  block.querySelector('[data-cf-ext-act="open-wb"]')?.addEventListener('click', () => workbenchMgr?.open('director'));
  block.querySelector('[data-cf-ext-act="draw-latest"]')?.addEventListener('click', () => triggerDraw({}));
  block.querySelector('[data-cf-ext-act="install-bridge"]')?.addEventListener('click', handleExtBridgeOrUpdateClick);
  const badgeEl = block.querySelector('[data-cf-ext-update-badge]');
  if (badgeEl) {
    badgeEl.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      openUpdateModal(state.updateInfo);
    });
    badgeEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.stopPropagation();
        e.preventDefault();
        openUpdateModal(state.updateInfo);
      }
    });
  }

  block.querySelectorAll('[data-cf-ext-check]').forEach((chk) => {
    chk.addEventListener('change', () => {
      getPrefs()[chk.dataset.cfExtCheck] = Boolean(chk.checked);
      savePrefs();
      ensureFloatingDockMounted();
    });
  });

  syncExtPanelUI();
  return true;
}

function syncExtPanelUI() {
  const panel = document.getElementById('cf-ext-panel');
  if (!panel) return;
  const prefs = getPrefs();
  const engine = prefs.engineOverride || state.serverConfig.activeEngine || 'nai';
  const dot = panel.querySelector('[data-cf-ext-dot]');
  const statusEl = panel.querySelector('[data-cf-ext-status]');
  const engEl = panel.querySelector('[data-cf-ext-engine]');
  const jobs = Array.from(state.activeJobs.values());
  const hasRunning = jobs.some((j) => j.status === 'running');
  const hasPaused = !hasRunning && jobs.some((j) => j.status?.startsWith('paused'));

  if (dot) {
    dot.classList.toggle('is-busy', hasRunning);
    dot.classList.toggle('is-on', !hasRunning);
  }
  if (statusEl) {
    const mode = getRuntimeMode();
    const mismatch = getRuntimeVersionMismatch();
    const readyText = mode === 'standalone'
      ? (mismatch ? '在线就绪 · 直装新核 (服务端插件待同步)' : '在线就绪 · 直装模式')
      : (mode === 'server' ? '在线就绪 · 服务端模式' : '在线就绪');
    statusEl.textContent = hasRunning ? '管线运行中' : (hasPaused ? '审片待确认' : readyText);
  }
  if (engEl) {
    engEl.textContent = engine === 'comfyui' ? 'ComfyUI' : 'NovelAI';
  }
  const hasUpdate = Boolean(state.updateInfo?.hasUpdate);
  const verLabel = formatUpdateVersionLabel(state.updateInfo);
  const badgeEl = panel.querySelector('[data-cf-ext-update-badge]');
  if (badgeEl) {
    if (hasUpdate) {
      badgeEl.hidden = false;
      badgeEl.textContent = `有更新 ${verLabel}`;
    } else {
      badgeEl.hidden = true;
      badgeEl.textContent = '';
    }
  }
  const bridgeBtn = panel.querySelector('[data-cf-ext-act="install-bridge"]');
  if (bridgeBtn) {
    bridgeBtn.classList.toggle('cf-ext-btn--update', hasUpdate);
    const nextStateKey = hasUpdate ? `update:${verLabel}` : 'idle';
    if (bridgeBtn.dataset.cfUpdState !== nextStateKey) {
      bridgeBtn.dataset.cfUpdState = nextStateKey;
      bridgeBtn.innerHTML = hasUpdate
        ? `${svgIcon('sparkles', { size: 14 })}<span>更新绘幕 ${escapeHtml(verLabel)}</span>`
        : `${svgIcon('download', { size: 14 })}<span>检查更新 · 同步底座</span>`;
    }
  }
  const autoChk = panel.querySelector('[data-cf-ext-check="autoIllustrate"]');
  if (autoChk) autoChk.checked = Boolean(prefs.autoIllustrate);
  const dockChk = panel.querySelector('[data-cf-ext-check="showFloatingDock"]');
  if (dockChk) dockChk.checked = prefs.showFloatingDock !== false;
}

/* ============================================================================
 * 酒馆事件监听（0 延迟自动配图 & Swipe/切档/删楼隔离）
 * ========================================================================== */

function realignTrackedStateWithChat(chat) {
  const list = Array.isArray(chat) ? chat : [];
  for (const [jid, job] of Array.from(state.activeJobs.entries())) {
    if (!job?.targetUid) continue;
    const nextIdx = resolveMesIndexByUid(list, job.targetUid, -1);
    if (nextIdx < 0) {
      cancelJobById(jid);
    } else if (nextIdx !== job.mesId) {
      job.mesId = nextIdx;
    }
  }
  for (const [errKey, errItem] of Array.from(state.inlineErrors.entries())) {
    if (!errItem?.targetUid) continue;
    const nextIdx = resolveMesIndexByUid(list, errItem.targetUid, -1);
    if (nextIdx < 0) {
      state.inlineErrors.delete(errKey);
    } else if (nextIdx !== errItem.mesId) {
      errItem.mesId = nextIdx;
      if (errItem.retryParams) errItem.retryParams.mesId = nextIdx;
    }
  }
  state.dirtyHosts.clear();
}

function isImageEngineCredentialsReady() {
  const prefs = getPrefs();
  const srv = state.serverConfig || {};
  const engine = prefs.engineOverride || srv.activeEngine || 'nai';
  if (engine === 'comfyui') {
    return Boolean(String(srv.comfyui?.baseUrl || '').trim());
  }
  const naiCfg = srv.nai || {};
  return Boolean(
    String(naiCfg.apiKey || '').trim()
    || (Array.isArray(naiCfg.keys) && naiCfg.keys.some((k) => String(k || '').trim())),
  );
}

function drawDeclarativeSlot({ mesId, swipeId, slotOpts, isAuto = false, autoDedupKey = '', skipPreMvuWait = false } = {}) {
  if (!slotOpts || !slotOpts.slotGroupId) {
    return Promise.resolve({ ok: false, error: '无效的插图槽位' });
  }
  return drawSlot({
    mesId,
    swipeId,
    slotGroupId: slotOpts.slotGroupId,
    targetTextOverride: slotOpts.targetTextOverride || '',
    userDemand: slotOpts.userDemand || '',
    ...(slotOpts.ratioPreset ? {
      sizeModeOverride: slotOpts.ratioPreset.sizeModeOverride,
      widthOverride: slotOpts.ratioPreset.widthOverride,
      heightOverride: slotOpts.ratioPreset.heightOverride,
    } : {}),
    ...(slotOpts.characterScopeOverride ? { characterScopeOverride: slotOpts.characterScopeOverride } : {}),
    isAuto: Boolean(isAuto),
    ...(autoDedupKey ? { autoDedupKey } : {}),
    ...(skipPreMvuWait ? { skipPreMvuWait: true } : {}),
  });
}

const wiredTriggerChatEls = new WeakSet();

function findNearestDeclarativeSlotEl(triggerEl, mesTextEl) {
  if (!triggerEl || !mesTextEl) return null;
  let cur = triggerEl;
  while (cur && cur !== mesTextEl) {
    if (cur.matches?.('[data-cf-slot], [data-cf-slot-portal]')) return cur;
    const desc = cur.querySelector?.('[data-cf-slot]');
    if (desc) return desc;
    cur = cur.parentElement;
  }
  return mesTextEl.querySelector?.('[data-cf-slot]') || mesTextEl.querySelector?.('[data-cf-slot-portal]') || null;
}

function handleChatTriggerClick(e) {
  const triggerEl = e?.target?.closest?.('[data-cf-trigger]');
  if (!triggerEl) return;
  const mesEl = triggerEl.closest?.('.mes[mesid]');
  const mesTextEl = triggerEl.closest?.('.mes_text') || mesEl?.querySelector?.('.mes_text');
  if (!mesEl || !mesTextEl) return;
  const mesId = parseExplicitFloorIndex(mesEl.getAttribute('mesid'));
  if (mesId === null || Number.isNaN(mesId)) return;
  const mes = getCtx()?.chat?.[mesId];
  if (!mes) return;
  const swipeId = getMessageSwipeId(mes);

  e.preventDefault?.();

  const portals = collectDeclarativePortals(mesTextEl);
  const rawTriggerVal = String(triggerEl.getAttribute('data-cf-trigger') || '').trim();
  const triggerOpts = parseDeclarativeSlotOptions(triggerEl, { mesTextEl }) || {};

  let resolvedOpts = null;
  if (rawTriggerVal) {
    const matched = portals.find((p) => p.options.slotGroupId === rawTriggerVal) || null;
    if (matched) {
      resolvedOpts = {
        ...matched.options,
        slotGroupId: matched.options.slotGroupId,
        targetTextOverride: triggerOpts.targetTextOverride || matched.options.targetTextOverride || '',
        userDemand: triggerOpts.userDemand || matched.options.userDemand || '',
        ratioPreset: triggerOpts.ratioPreset || matched.options.ratioPreset || null,
        characterScopeOverride: triggerOpts.characterScopeOverride || matched.options.characterScopeOverride || '',
      };
    } else {
      resolvedOpts = {
        ...triggerOpts,
        slotGroupId: rawTriggerVal,
      };
    }
  } else {
    const nearestEl = findNearestDeclarativeSlotEl(triggerEl, mesTextEl);
    if (!nearestEl) return;
    const matched = portals.find((p) => p.portalEl === nearestEl) || null;
    const baseOpts = matched?.options || parseDeclarativeSlotOptions(nearestEl, { mesTextEl });
    if (!baseOpts?.slotGroupId) return;
    resolvedOpts = {
      ...baseOpts,
      targetTextOverride: triggerOpts.targetTextOverride || baseOpts.targetTextOverride || '',
      userDemand: triggerOpts.userDemand || baseOpts.userDemand || '',
      ratioPreset: triggerOpts.ratioPreset || baseOpts.ratioPreset || null,
      characterScopeOverride: triggerOpts.characterScopeOverride || baseOpts.characterScopeOverride || '',
    };
  }

  drawDeclarativeSlot({ mesId, swipeId, slotOpts: resolvedOpts });
}

function wireChatTriggerDelegation() {
  if (typeof document === 'undefined') return;
  const chatEl = document.getElementById('chat');
  if (!chatEl || wiredTriggerChatEls.has(chatEl)) return;
  wiredTriggerChatEls.add(chatEl);
  chatEl.addEventListener?.('click', handleChatTriggerClick);
}

const inFlightAutoEmbeddedFloors = new Set();

async function maybeAutoDrawEmbeddedSlots(mesId) {
  const prefs = getPrefs();
  if (prefs.allowCardAutoSlots === false) return;
  if (!isImageEngineCredentialsReady()) return;

  const ctx0 = getCtx();
  const chat0 = Array.isArray(ctx0?.chat) ? ctx0.chat : [];
  if (mesId < 0 || mesId >= chat0.length) return;
  const mes0 = chat0[mesId];
  if (!mes0 || mes0.is_user || mes0.is_system) return;
  for (let i = mesId + 1; i < chat0.length; i += 1) {
    const later = chat0[i];
    if (later && !later.is_user && !later.is_system) return;
  }

  const expectedChatId = getCurrentChatId();
  const expectedSwipeId = getMessageSwipeId(mes0);
  const flightKey = `${expectedChatId}:${mesId}:${expectedSwipeId}`;
  if (inFlightAutoEmbeddedFloors.has(flightKey)) return;
  inFlightAutoEmbeddedFloors.add(flightKey);

  try {
    await new Promise((r) => setTimeout(r, 120));

    const checkAbort = () => {
      const curCtx = getCtx();
      const curChat = Array.isArray(curCtx?.chat) ? curCtx.chat : [];
      const curChatId = getCurrentChatId();
      if (expectedChatId && curChatId && curChatId !== expectedChatId) return true;
      const curMes = curChat[mesId];
      if (!curMes || curMes !== mes0) return true;
      if (getMessageSwipeId(curMes) !== expectedSwipeId) return true;
      return false;
    };
    if (checkAbort()) return;

    let didWaitMvu = false;
    if (isHostMvuExtraAnalysisRunning() || isHostMvuExtraAnalysisConfigured(getCtx())) {
      const mvuRes = await waitForHostMvuBeforeAutoDraw({
        maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS,
        shouldAbort: checkAbort,
      });
      if (!mvuRes?.settled || checkAbort()) return;
      didWaitMvu = true;
    }

    if (!isImageEngineCredentialsReady() || getPrefs().allowCardAutoSlots === false) return;
    if (typeof document === 'undefined') return;
    const chatEl = document.getElementById('chat');
    const mesEl = chatEl?.querySelector?.(`.mes[mesid="${mesId}"]`);
    const mesTextEl = mesEl?.querySelector?.('.mes_text');
    if (!mesTextEl) return;

    const portals = collectDeclarativePortals(mesTextEl);
    const autoPortals = portals.filter((p) => p.options?.autoDraw === true);
    if (!autoPortals.length) return;

    const existingUid = String(mes0?.extra?.cineframe?.__uid || '');
    const uid = existingUid || (!isHostMvuExtraAnalysisRunning() ? ensureMessageUid(mes0) : '');
    const prefix = `slot_auto:${expectedChatId}:${uid || mesId}:${expectedSwipeId}:`;

    let alreadyTriggeredCount = 0;
    const seenAutoSlotIds = new Set();
    for (const key of state.autoDrawnKeys) {
      if (typeof key === 'string' && key.startsWith(prefix)) {
        seenAutoSlotIds.add(key.slice(prefix.length));
        alreadyTriggeredCount += 1;
      }
    }
    if (alreadyTriggeredCount >= AUTO_EMBEDDED_SLOTS_CAP) return;

    for (const entry of autoPortals) {
      if (alreadyTriggeredCount >= AUTO_EMBEDDED_SLOTS_CAP) break;
      const opts = entry.options;
      const slotId = opts.slotGroupId;
      if (!slotId || seenAutoSlotIds.has(slotId)) continue;
      const dedupKey = `${prefix}${slotId}`;
      if (state.autoDrawnKeys.has(dedupKey)) continue;
      if (hasSlotImage(mesId, expectedSwipeId, slotId) || isSlotRunning(mesId, expectedSwipeId, slotId)) {
        continue;
      }
      state.autoDrawnKeys.add(dedupKey);
      seenAutoSlotIds.add(slotId);
      alreadyTriggeredCount += 1;
      drawDeclarativeSlot({
        mesId,
        swipeId: expectedSwipeId,
        slotOpts: opts,
        isAuto: true,
        autoDedupKey: dedupKey,
        ...(didWaitMvu ? { skipPreMvuWait: true } : {}),
      }).catch(() => {});
    }
  } finally {
    inFlightAutoEmbeddedFloors.delete(flightKey);
  }
}

function isSameHostOrigin(event) {
  try {
    const loc = globalThis.location || globalThis.window?.location;
    const hostRef = loc?.href || loc?.origin || '';
    if (!hostRef) return false;
    if ('Origin' in globalThis && typeof globalThis.Origin?.from === 'function') {
      const hostOrigin = globalThis.Origin.from(hostRef);
      let senderOrigin;
      try {
        senderOrigin = globalThis.Origin.from(event);
      } catch {
        senderOrigin = globalThis.Origin.from(event.origin);
      }
      return senderOrigin.isSameOrigin(hostOrigin);
    }
    const hostUrl = new URL(hostRef);
    const senderUrl = new URL(event.origin);
    return senderUrl.origin !== 'null' && senderUrl.origin === hostUrl.origin;
  } catch {
    return false;
  }
}

function findChatFloorByIframeSource(sourceWin) {
  if (!sourceWin || typeof document === 'undefined') return null;
  const chatEl = document.getElementById('chat');
  if (!chatEl) return null;
  const mesNodes = chatEl.querySelectorAll('.mes[mesid]');
  for (const mesEl of mesNodes) {
    const mesId = parseExplicitFloorIndex(mesEl.getAttribute('mesid'));
    if (mesId === null || Number.isNaN(mesId)) continue;
    const iframes = mesEl.querySelectorAll('iframe');
    for (const iframeEl of iframes) {
      let cw = null;
      try {
        cw = iframeEl.contentWindow;
      } catch {
        cw = null;
      }
      if (!cw) continue;
      if (cw === sourceWin) {
        return { mesEl, iframeEl, mesId };
      }
      try {
        const frames = cw.frames;
        const len = Number(frames?.length) || 0;
        for (let i = 0; i < len; i += 1) {
          if (frames[i] === sourceWin) {
            return { mesEl, iframeEl, mesId };
          }
        }
      } catch {
        /* 跨域嵌套 iframe 忽略 */
      }
    }
  }
  return null;
}

function pushSlotStateToFloorIframes(mesId, swipeId, slotGroupId = '') {
  if (typeof document === 'undefined') return;
  const parsedMesId = parseExplicitFloorIndex(mesId);
  if (parsedMesId === null || Number.isNaN(parsedMesId) || parsedMesId < 0) return;
  const chatEl = document.getElementById('chat');
  if (!chatEl) return;
  let targetMesEl = null;
  for (const el of chatEl.querySelectorAll('.mes[mesid]')) {
    if (Number(el.getAttribute('mesid')) === parsedMesId) {
      targetMesEl = el;
      break;
    }
  }
  if (!targetMesEl) return;
  const iframes = targetMesEl.querySelectorAll('iframe');
  if (!iframes.length) return;
  const snap = getSlotState(String(slotGroupId || '').trim(), { mesId: parsedMesId, swipeId });
  const payload = { type: 'cineframe:slot-state', ...snap };
  for (const iframeEl of iframes) {
    try {
      iframeEl.contentWindow?.postMessage?.(payload, '*');
    } catch {
      /* ignore postMessage error */
    }
  }
}

function injectSameOriginIframeProxies() {
  if (typeof document === 'undefined') return;
  const chatEl = document.getElementById('chat');
  if (!chatEl) return;
  for (const mesEl of chatEl.querySelectorAll('.mes[mesid]')) {
    const mesId = parseExplicitFloorIndex(mesEl.getAttribute('mesid'));
    if (mesId === null || Number.isNaN(mesId)) continue;
    for (const iframeEl of mesEl.querySelectorAll('iframe')) {
      if (!iframeEl.dataset.cfLoadHooked && typeof iframeEl.addEventListener === 'function') {
        iframeEl.dataset.cfLoadHooked = '1';
        iframeEl.addEventListener('load', () => {
          injectSameOriginIframeProxies();
        });
      }
      try {
        const w = iframeEl.contentWindow;
        if (!w || !w.document || w.__cfProxyMesBound === mesId) continue;
        const boundMesId = mesId;
        const resolveBoundSwipe = () => {
          const m = getCtx()?.chat?.[boundMesId];
          return m ? getMessageSwipeId(m) : 0;
        };
        const proxyApi = {
          drawSlot: (slotOrOpts, textArg, extraOpts) => {
            const opts = normalizeDrawSlotArgs(slotOrOpts, textArg, extraOpts);
            if (opts.mesId === undefined) opts.mesId = boundMesId;
            if (opts.swipeId === undefined) opts.swipeId = resolveBoundSwipe();
            return drawSlot(opts);
          },
          getSlotState: (slotIdOrOpts, maybeOpts) => {
            const opts = normalizeGetSlotStateArgs(slotIdOrOpts, maybeOpts);
            if (opts.mesId === undefined) opts.mesId = boundMesId;
            if (opts.swipeId === undefined) opts.swipeId = resolveBoundSwipe();
            return getSlotState(opts);
          },
          hasSlotImage: (slotOrMesId, maybeSwipeId, maybeSlotGroupId) => {
            if (typeof slotOrMesId === 'string') {
              return hasSlotImage(boundMesId, resolveBoundSwipe(), slotOrMesId);
            }
            if (slotOrMesId === undefined) {
              return hasSlotImage(boundMesId, resolveBoundSwipe(), '');
            }
            return hasSlotImage(slotOrMesId, maybeSwipeId, maybeSlotGroupId);
          },
          isSlotRunning: (slotOrMesId, maybeSwipeId, maybeSlotGroupId) => {
            if (typeof slotOrMesId === 'string') {
              return isSlotRunning(boundMesId, resolveBoundSwipe(), slotOrMesId);
            }
            if (slotOrMesId === undefined) {
              return isSlotRunning(boundMesId, resolveBoundSwipe(), '');
            }
            return isSlotRunning(slotOrMesId, maybeSwipeId, maybeSlotGroupId);
          },
        };
        w.CineFrame = Object.assign(w.CineFrame || {}, proxyApi);
        w.__cfProxyMesBound = boundMesId;
      } catch {
        /* 跨域 iframe 自动跳过 */
      }
    }
  }
}

async function handleCineFramePostMessage(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object' || typeof data.type !== 'string' || !data.type.startsWith('cineframe:')) {
    return;
  }
  if (event.origin && event.origin !== 'null' && !isSameHostOrigin(event)) {
    return;
  }
  const floorMatch = findChatFloorByIframeSource(event.source);
  if (!floorMatch) return;

  const ctx = getCtx();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const reqMesId = parseExplicitFloorIndex(data.mesId);
  const targetMesId = (reqMesId !== null && !Number.isNaN(reqMesId) && reqMesId >= 0 && reqMesId < chat.length)
    ? reqMesId
    : floorMatch.mesId;
  const targetMes = chat[targetMesId] || null;
  const reqSwipeId = parseExplicitFloorIndex(data.swipeId);
  const targetSwipeId = (reqSwipeId !== null && !Number.isNaN(reqSwipeId))
    ? reqSwipeId
    : (targetMes ? getMessageSwipeId(targetMes) : 0);
  const requestId = data.requestId;

  const reply = (payload) => {
    try {
      const targetOrigin = (event.origin && event.origin !== 'null') ? event.origin : '*';
      event.source?.postMessage?.(payload, targetOrigin);
    } catch {
      /* ignore postMessage failure */
    }
  };

  switch (data.type) {
    case 'cineframe:ping': {
      reply({
        type: 'cineframe:pong',
        requestId,
        version: CLIENT_VERSION,
        mesId: targetMesId,
        swipeId: targetSwipeId,
      });
      return;
    }
    case 'cineframe:get-slot': {
      const slotId = String(data.slotId ?? data.slotGroupId ?? '').trim();
      reply({
        type: 'cineframe:slot-state',
        requestId,
        ...getSlotState(slotId, { mesId: targetMesId, swipeId: targetSwipeId }),
      });
      return;
    }
    case 'cineframe:get-slots': {
      const seenIds = new Set();
      if (targetMes) {
        for (const s of collectDisplaySlotsForSwipe(targetMes, targetSwipeId, targetMesId)) {
          seenIds.add(String(s.slotGroupId || '').trim());
        }
      }
      for (const j of state.activeJobs.values()) {
        if (j && Number(j.mesId) === targetMesId && Number(j.swipeId) === targetSwipeId) {
          seenIds.add(String(j.slotGroupId || '').trim());
        }
      }
      for (const errItem of state.inlineErrors.values()) {
        if (errItem && Number(errItem.mesId) === targetMesId && Number(errItem.swipeId) === targetSwipeId) {
          seenIds.add(String(errItem.slotGroupId || '').trim());
        }
      }
      const slots = Array.from(seenIds).map((id) => getSlotState(id, { mesId: targetMesId, swipeId: targetSwipeId }));
      reply({
        type: 'cineframe:slots-snapshot',
        requestId,
        mesId: targetMesId,
        swipeId: targetSwipeId,
        slots,
      });
      return;
    }
    case 'cineframe:draw-slot': {
      const slotId = String(data.slotId ?? data.slotGroupId ?? '').trim() || 'iframe_slot_1';
      const drawPayload = { ...data };
      delete drawPayload.type;
      delete drawPayload.requestId;
      const res = await drawSlot({
        ...drawPayload,
        slotId,
        slotGroupId: slotId,
        mesId: targetMesId,
        swipeId: targetSwipeId,
      });
      const snap = getSlotState(slotId, { mesId: targetMesId, swipeId: targetSwipeId });
      reply({
        type: 'cineframe:draw-slot-result',
        requestId,
        ...snap,
        ok: Boolean(res?.ok),
        ...(res?.error ? { error: res.error } : {}),
        ...(res?.duplicate ? { duplicate: true } : {}),
        ...(res?.cached ? { cached: true } : {}),
        ...(res?.skipped ? { skipped: true, reason: res.reason || '' } : {}),
      });
      return;
    }
    case 'cineframe:cancel-slot': {
      const slotId = String(data.slotId ?? data.slotGroupId ?? '').trim();
      for (const [jid, j] of Array.from(state.activeJobs.entries())) {
        if (j && Number(j.mesId) === targetMesId && Number(j.swipeId) === targetSwipeId
          && slotMatchesGroupId({ slotGroupId: j.slotGroupId || '' }, slotId)) {
          await cancelJobById(jid);
          break;
        }
      }
      reply({
        type: 'cineframe:slot-state',
        requestId,
        ...getSlotState(slotId, { mesId: targetMesId, swipeId: targetSwipeId }),
      });
      return;
    }
    default:
      return;
  }
}

function wirePostMessageBridge() {
  if (typeof window === 'undefined' || window.__cfPostMessageBridgeWired) return;
  if (typeof window.addEventListener !== 'function') return;
  window.__cfPostMessageBridgeWired = true;
  window.addEventListener('message', handleCineFramePostMessage);
}

function maybeAutoIllustrate(mesId) {
  pruneExpiredPausedJobs();
  const prefs = getPrefs();
  if (!prefs.autoIllustrate) return;
  const ctx = getCtx();
  const mes = ctx?.chat?.[mesId];
  if (!mes || mes.is_user || mes.is_system) return;
  if (String(mes.mes || '').trim().length < 24) return;

  const swipeId = getMessageSwipeId(mes);
  const chatId = getCurrentChatId();
  const shouldDeferUid = isHostMvuExtraAnalysisRunning() || isHostMvuExtraAnalysisConfigured(ctx);
  const existingUid = String(mes?.extra?.cineframe?.__uid || '');
  const uid = existingUid || (shouldDeferUid ? '' : ensureMessageUid(mes));
  const dedupKey = `${chatId}:${uid || mesId}:${swipeId}`;
  if (state.autoDrawnKeys.has(dedupKey)) return;

  const existing = collectDisplaySlotsForSwipe(mes, swipeId);
  if (existing.some((s) => slotMatchesGroupId(s, ''))) return;
  if (isSlotRunning(mesId, swipeId, '')) {
    return;
  }

  state.autoDrawnKeys.add(dedupKey);
  triggerDraw({ mesId, isAuto: true, forceNew: false, autoDedupKey: dedupKey });
}

function wireEvents() {
  if (!state.pagehideWired) {
    state.pagehideWired = true;
    window.addEventListener?.('pagehide', () => {
      if (hasPendingChatSave) {
        try {
          getCtx()?.saveChat?.();
        } catch {
          /* ignore */
        }
      }
    });
  }

  if (!state.visibilityWired && typeof document !== 'undefined') {
    state.visibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        recoverCompletedJobsForChat({ reason: 'visibility_visible' });
      }
    });
  }

  if (state.eventsWired) return;
  const ctx = getCtx();
  if (!ctx?.eventSource || !ctx?.eventTypes) {
    console.warn('[CineFrame] SillyTavern eventSource/eventTypes 尚未就绪，跳过事件绑定');
    return;
  }
  state.eventsWired = true;
  const { eventSource, eventTypes } = ctx;

  const bindEvent = (eventKey, handler) => {
    const evtName = eventTypes[eventKey];
    if (!evtName) {
      console.warn(`[CineFrame] 宿主缺少事件类型 eventTypes.${eventKey}，已跳过绑定`);
      return;
    }
    eventSource.on(evtName, handler);
  };

  // 监听 MESSAGE_RECEIVED，若宿主启用 MVU 额外模型解析则礼让其先结算再启动管线
  ensureMvuEventHooked();
  bindEvent('MESSAGE_RECEIVED', (mesId) => {
    ensureMvuEventHooked();
    const id = parseExplicitFloorIndex(mesId);
    if (id !== null && !Number.isNaN(id) && id >= 0) {
      maybeAutoIllustrate(id);
      maybeAutoDrawEmbeddedSlots(id);
    }
    scheduleReconcile();
  });

  bindEvent('CHARACTER_MESSAGE_RENDERED', (mesId, type) => {
    ensureMvuEventHooked();
    scheduleReconcile();
    const id = parseExplicitFloorIndex(mesId);
    if (type !== 'first_message' && id !== null && !Number.isNaN(id) && id >= 0) {
      maybeAutoIllustrate(id);
      maybeAutoDrawEmbeddedSlots(id);
    }
  });

  bindEvent('USER_MESSAGE_RENDERED', () => scheduleReconcile());
  bindEvent('MESSAGE_UPDATED', () => scheduleReconcile());

  bindEvent('MESSAGE_SWIPED', (mesId) => {
    const id = parseExplicitFloorIndex(mesId);
    if (id === null || Number.isNaN(id) || id < 0) return;
    const mes = getCtx()?.chat?.[id];
    const newSwipe = getMessageSwipeId(mes);
    floorCardMgr?.closeLightbox?.();
    for (const [jid, job] of state.activeJobs.entries()) {
      if (Number(job.mesId) === id && Number(job.swipeId) !== newSwipe) {
        cancelJobById(jid);
      }
    }
    scheduleReconcile();
  });

  bindEvent('MESSAGE_DELETED', () => {
    realignTrackedStateWithChat(getCtx()?.chat);
    scheduleReconcile();
  });

  bindEvent('CHAT_CHANGED', () => {
    for (const jid of Array.from(state.activeJobs.keys())) {
      cancelJobById(jid);
    }
    state.inlineErrors.clear();
    state.dirtyHosts.clear();
    if (typeof floorCardMgr?.clearTransientUiState === 'function') {
      floorCardMgr.clearTransientUiState();
    } else {
      floorCardMgr?.closeLightbox?.();
    }
    syncCurrentCardProfile();
    scheduleReconcile();
    initChatObserver();
    recoverCompletedJobsForChat({ reason: 'chat_changed' });
  });
}

function initChatObserver() {
  wireChatTriggerDelegation();
  const chatEl = document.getElementById('chat');
  if (!chatEl || state.chatObserver || typeof MutationObserver !== 'function') return;
  const isOurs = (n) => n && n.nodeType === 1 && (n.classList?.contains('cf-illust-host') || n.classList?.contains('cf-mes-btn'));

  state.chatObserver = new MutationObserver((mutations) => {
    const hasForeign = mutations.some((m) => {
      if (isOurs(m.target)) return false;
      const changed = [...(m.addedNodes || []), ...(m.removedNodes || [])];
      return !changed.length || changed.some((n) => !isOurs(n));
    });
    if (hasForeign) scheduleReconcile();
  });
  state.chatObserver.observe(chatEl, { childList: true, subtree: true });
}

/* ============================================================================
 * 模块实例化与引导启动
 * ========================================================================== */

function collectReferencedImageIdsFromChat(chat) {
  const used = new Set();
  const addId = (raw) => {
    const s = String(raw || '').trim();
    if (s) used.add(s);
  };
  const addFromUrl = (rawUrl) => {
    const s = String(rawUrl || '').trim();
    if (!s) return;
    const m = /\/([^/?#]+?)(?:\.(?:png|jpe?g|webp|gif))?(?:[?#].*)?$/i.exec(s);
    if (m && m[1]) {
      try {
        addId(decodeURIComponent(m[1]));
      } catch {
        addId(m[1]);
      }
    }
  };
  const scanSwipes = (swipesObj) => {
    if (!swipesObj || typeof swipesObj !== 'object') return;
    for (const bucket of Object.values(swipesObj)) {
      for (const slot of bucket?.slots || []) {
        if (!slot || typeof slot !== 'object') continue;
        const vers = Array.isArray(slot.versions) && slot.versions.length ? slot.versions : [slot];
        for (const ver of vers) {
          if (!ver || typeof ver !== 'object') continue;
          addId(ver.imageId);
          addId(ver.id);
          addFromUrl(ver.imageUrl || ver.url || ver.filePath);
        }
      }
    }
  };
  for (const mes of chat || []) {
    scanSwipes(mes?.extra?.cineframe?.swipes);
    scanSwipes(mes?.extra?.forgeDirector?.swipes);
  }
  return Array.from(used);
}

function purgeDeletedImageFromChat(item) {
  const chat = getCtx()?.chat;
  if (!Array.isArray(chat) || !chat.length) return false;
  const targetId = String(item?.imageId || item?.id || '').trim();
  const targetUrls = new Set(
    [item?.imageUrl, item?.url, item?.stImageUrl, item?.fallbackMediaUrl]
      .map((u) => String(u || '').trim())
      .filter(Boolean),
  );
  const matchesVersion = (ver) => {
    if (!ver || typeof ver !== 'object') return false;
    const vid = String(ver.imageId || '').trim();
    const id = String(ver.id || '').trim();
    if (targetId && (vid === targetId || id === targetId)) return true;
    const vUrls = [ver.imageUrl, ver.url, ver.filePath].map((u) => String(u || '').trim()).filter(Boolean);
    if (vUrls.some((u) => targetUrls.has(u))) return true;
    if (targetId) {
      return vUrls.some((u) => {
        const m = /\/([^/?#]+?)(?:\.(?:png|jpe?g|webp|gif))?(?:[?#].*)?$/i.exec(u);
        if (!m || !m[1]) return false;
        try {
          return decodeURIComponent(m[1]) === targetId;
        } catch {
          return m[1] === targetId;
        }
      });
    }
    return false;
  };

  let changed = false;
  for (let mesIdx = 0; mesIdx < chat.length; mesIdx += 1) {
    const mes = chat[mesIdx];
    const cfSwipes = mes?.extra?.cineframe?.swipes;
    if (!cfSwipes || typeof cfSwipes !== 'object') continue;
    for (const bucket of Object.values(cfSwipes)) {
      if (!Array.isArray(bucket?.slots)) continue;
      const nextSlots = [];
      for (const slot of bucket.slots) {
        if (!slot || typeof slot !== 'object') continue;
        if (!Array.isArray(slot.versions)) {
          if (matchesVersion(slot)) {
            changed = true;
            state.dirtyHosts.add(`${mesIdx}:${slot.slotGroupId || ''}`);
            continue;
          }
          nextSlots.push(slot);
          continue;
        }
        const filtered = slot.versions.filter((v) => !matchesVersion(v));
        if (filtered.length !== slot.versions.length) {
          changed = true;
          state.dirtyHosts.add(`${mesIdx}:${slot.slotGroupId || ''}`);
          if (filtered.length === 0) {
            continue;
          }
          slot.versions = filtered;
          if (!filtered.some((v) => v.id === slot.activeVersionId)) {
            slot.activeVersionId = filtered[filtered.length - 1].id;
          }
        }
        nextSlots.push(slot);
      }
      bucket.slots = nextSlots;
    }
  }
  return changed;
}

async function bootstrap() {
  if (state.initialized) return;
  const ctx = getCtx();
  if (!ctx) {
    setTimeout(bootstrap, 250);
    return;
  }
  state.initialized = true;
  prefsCache = null;

  const relayMeta = (jobId = '') => {
    if (!jobId || !state.activeJobs.has(jobId)) return { userDemand: '', seed: '', anchorHint: '' };
    const activeJob = state.activeJobs.get(jobId);
    return {
      userDemand: String(activeJob?.userDemand || ''),
      seed: activeJob?.seed ?? '',
      anchorHint: String(activeJob?.anchorHint || ''),
    };
  };

  const resolveSlotOverrides = (mesId, swipeId, slotGroupId, jobId = '') => {
    const out = {};
    if (jobId && state.activeJobs.has(jobId)) {
      const activeJob = state.activeJobs.get(jobId);
      if (String(activeJob?.targetTextOverride || '').trim()) out.targetTextOverride = String(activeJob.targetTextOverride);
      if (String(activeJob?.anchorHint || '').trim()) out.anchorHint = String(activeJob.anchorHint);
      if (String(activeJob?.sizeModeOverride || '').trim()) out.sizeModeOverride = String(activeJob.sizeModeOverride).trim();
      if (Number.isFinite(Number(activeJob?.widthOverride)) && Number(activeJob.widthOverride) > 0) {
        out.widthOverride = Number(activeJob.widthOverride);
      }
      if (Number.isFinite(Number(activeJob?.heightOverride)) && Number(activeJob.heightOverride) > 0) {
        out.heightOverride = Number(activeJob.heightOverride);
      }
      if (String(activeJob?.characterScopeOverride || '').trim()) {
        out.characterScopeOverride = String(activeJob.characterScopeOverride).trim();
      }
      if (Number.isFinite(Number(activeJob?.maxFramesOverride)) && Number(activeJob.maxFramesOverride) > 0) {
        out.maxFramesOverride = normalizeMaxFrames(activeJob.maxFramesOverride, 1);
      }
    }
    const mes = getCtx()?.chat?.[mesId];
    if (!mes) return out;
    const bucket = getCineframeSwipeBucket(mes, swipeId, false);
    const gid = String(slotGroupId || '').trim();
    const slot = bucket?.slots?.find((s) => String(s?.slotGroupId || '').trim() === gid)
      || (gid === '' ? bucket?.slots?.find((s) => slotMatchesGroupId(s, '')) : null);
    if (!slot) return out;
    if (!out.targetTextOverride && String(slot.targetTextOverride || '').trim()) {
      out.targetTextOverride = String(slot.targetTextOverride);
    }
    if (!out.sizeModeOverride && String(slot.sizeModeOverride || '').trim()) {
      out.sizeModeOverride = String(slot.sizeModeOverride).trim();
    }
    if (!out.widthOverride && Number.isFinite(Number(slot.widthOverride)) && Number(slot.widthOverride) > 0) {
      out.widthOverride = Number(slot.widthOverride);
    }
    if (!out.heightOverride && Number.isFinite(Number(slot.heightOverride)) && Number(slot.heightOverride) > 0) {
      out.heightOverride = Number(slot.heightOverride);
    }
    if (!out.characterScopeOverride && String(slot.characterScopeOverride || '').trim()) {
      out.characterScopeOverride = String(slot.characterScopeOverride).trim();
    }
    if (!out.maxFramesOverride && Number.isFinite(Number(slot.maxFramesOverride)) && Number(slot.maxFramesOverride) > 0) {
      out.maxFramesOverride = normalizeMaxFrames(slot.maxFramesOverride, 1);
    }
    return out;
  };

  floorCardMgr = createFloorCardManager({
    getState: () => state,
    getPrefs,
    getActiveEngine: () => getPrefs().engineOverride || state.serverConfig.activeEngine || 'nai',
    onTriggerDraw: ({ mesId }) => triggerDraw({ mesId }),
    onDrawDeclarativeSlot: ({ mesId, swipeId, slotOpts }) => drawDeclarativeSlot({ mesId, swipeId, slotOpts }),
    onCancelJob: (jobId) => cancelJobById(jobId),
    onRetrySlotError: (errItem) => {
      if (!errItem) return;
      state.inlineErrors.delete(errItem.key);
      updateFloatingDockUI();
      scheduleReconcile();
      workbenchMgr?.renderIfOpen?.();
      executePipeline({ ...(errItem.retryParams || {}), startStep: 1, stopAfterStep: 4, forceNew: true });
    },
    onDismissSlotError: (errKey) => {
      if (!errKey) return;
      const errItem = state.inlineErrors.get(errKey);
      state.inlineErrors.delete(errKey);
      if (errItem) {
        pushSlotStateToFloorIframes(errItem.mesId, errItem.swipeId, errItem.slotGroupId || '');
      }
      updateFloatingDockUI();
      scheduleReconcile();
      workbenchMgr?.renderIfOpen?.();
    },
    onAfterReconcile: () => {
      injectSameOriginIframeProxies();
    },
    onRerollFromStep3: ({ mesId, swipeId, slotGroupId, jobId, storyboard }) => {
      if (!checkStep4KeyReady('none')) return;
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId, jobId);
      const relay = relayMeta(jobId);
      if (jobId) cancelJobById(jobId);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        ...overrides,
        userDemand: relay.userDemand,
        maxFramesOverride: 1,
        persistMaxFramesOverride: false,
        pauseModeOverride: 'none',
        startStep: 3,
        stopAfterStep: 4,
        storyboard,
        forceNew: true,
      });
    },
    onRerollFromStep4: ({ mesId, swipeId, slotGroupId, jobId, storyboard, expandedFrames }) => {
      if (!checkStep4KeyReady('none')) return;
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId, jobId);
      const relay = relayMeta(jobId);
      if (jobId) cancelJobById(jobId);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        ...overrides,
        userDemand: relay.userDemand,
        maxFramesOverride: 1,
        persistMaxFramesOverride: false,
        pauseModeOverride: 'none',
        startStep: 4,
        stopAfterStep: 4,
        storyboard,
        expandedFrames,
        forceNew: true,
      });
    },
    onRerollSeed: ({ mesId, swipeId, slotGroupId, version }) => {
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId);
      const nextSeed = String(Math.floor(Math.random() * 2147483647) + 1);
      const rawVer = version?.rawData && typeof version.rawData === 'object' ? version.rawData : {};
      const sbView = version?.storyboard && typeof version.storyboard === 'object' ? version.storyboard : {};
      const sbFrame = Array.isArray(sbView?.frames) ? (sbView.frames[0] || {}) : sbView;
      const resolvedSize = rawVer.size || version?.size || sbFrame?._sizeModeOverride || sbFrame?.size || overrides.sizeModeOverride || '';
      const resolvedRating = rawVer.rating || version?.rating || sbFrame?.rating || '';
      const resolvedFrameId = rawVer.frameId || rawVer.frame_id || version?.frameId || sbFrame?.frame_id || 'f1';
      const resolvedTitle = rawVer.title || version?.title || sbFrame?.title || '';
      const resolvedUserDemand = rawVer.userDemand ?? version?.userDemand ?? sbFrame?.userDemand ?? '';
      const rawBaseCaption = version?.baseCaption ?? rawVer.baseCaption ?? rawVer.promptPack?.base_caption ?? '';
      const rawChars = Array.isArray(rawVer.characters) && rawVer.characters.length
        ? rawVer.characters
        : (Array.isArray(rawVer.charCaptions) && rawVer.charCaptions.length
          ? rawVer.charCaptions
          : (Array.isArray(version?.charCaptions) ? version.charCaptions : []));
      const expFrameHint = (rawVer.promptPack && typeof rawVer.promptPack === 'object')
        ? rawVer.promptPack
        : (Array.isArray(rawVer.characters) ? { characters: rawVer.characters } : null);
      const enrichedChars = enrichCharCaptionsWithExpFrame(rawChars, expFrameHint, sbFrame);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        ...overrides,
        ...(resolvedUserDemand ? { userDemand: resolvedUserDemand } : {}),
        maxFramesOverride: 1,
        persistMaxFramesOverride: false,
        pauseModeOverride: 'none',
        startStep: 4,
        stopAfterStep: 4,
        storyboard: version.storyboard,
        expandedFrames: [{
          frame_id: resolvedFrameId,
          title: resolvedTitle,
          ...(resolvedRating ? { rating: resolvedRating } : {}),
          ...(resolvedSize ? { size: resolvedSize } : {}),
          base_caption: rawBaseCaption,
          char_captions: enrichedChars,
          characters: enrichedChars,
          negative_prompt: version?.negativePrompt ?? rawVer.negativePrompt ?? rawVer.promptPack?.negative_prompt ?? '',
        }],
        seed: nextSeed,
        forceNew: true,
      });
    },
    onPatchImage: ({ mesId, swipeId, slotGroupId, version, instruction }) => {
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        ...overrides,
        userDemand: instruction,
        maxFramesOverride: 1,
        persistMaxFramesOverride: false,
        pauseModeOverride: 'none',
        startStep: 2,
        stopAfterStep: 4,
        storyboard: version.storyboard,
        baseStoryboard: version.storyboard,
        forceNew: true,
      });
    },
    onSetActiveVersion: (mesId, swipeId, slotGroupId, versionId, isLegacy) => {
      const mes = getCtx()?.chat?.[mesId];
      if (!mes) return;
      const targetGid = String(slotGroupId || '').trim();
      if (isLegacy) {
        const { slot: legacySlot } = findLegacySlotEntry(mes, swipeId, mesId, targetGid);
        if (legacySlot) legacySlot.activeVersionId = versionId;
      } else {
        const bucket = getCineframeSwipeBucket(mes, swipeId, false);
        const slot = bucket?.slots?.find((s) => String(s?.slotGroupId || '').trim() === targetGid);
        if (slot) slot.activeVersionId = versionId;
      }
      state.dirtyHosts.add(`${mesId}:${targetGid}`);
      persistChatSafely();
      scheduleReconcile();
    },
    onDeleteVersion: async (mesId, swipeId, slotGroupId, versionId) => {
      const mes = getCtx()?.chat?.[mesId];
      if (!mes) return;
      const targetGid = String(slotGroupId || '').trim();
      const bucket = getCineframeSwipeBucket(mes, swipeId, false);
      const slot = bucket?.slots?.find((s) => String(s?.slotGroupId || '').trim() === targetGid);
      let target = null;
      if (slot && Array.isArray(slot.versions)) {
        target = slot.versions.find((v) => v.id === versionId) || null;
        slot.versions = slot.versions.filter((v) => v.id !== versionId);
        if (!slot.versions.length) {
          bucket.slots = bucket.slots.filter((s) => String(s?.slotGroupId || '').trim() !== targetGid);
        } else if (slot.activeVersionId === versionId) {
          slot.activeVersionId = slot.versions[slot.versions.length - 1].id;
        }
      } else {
        const { list: legacyList, slot: legacySlot, index: legacyIdx } = findLegacySlotEntry(mes, swipeId, mesId, targetGid);
        if (!legacySlot || !legacyList) return;
        if (Array.isArray(legacySlot.versions)) {
          target = legacySlot.versions.find((v) => v.id === versionId) || null;
          legacySlot.versions = legacySlot.versions.filter((v) => v.id !== versionId);
          if (!legacySlot.versions.length) {
            legacyList.splice(legacyIdx, 1);
          } else if (legacySlot.activeVersionId === versionId) {
            legacySlot.activeVersionId = legacySlot.versions[legacySlot.versions.length - 1].id;
          }
        } else {
          target = legacySlot;
          legacyList.splice(legacyIdx, 1);
        }
      }
      if (target?.cardSlug && target?.imageId) {
        apiFetch(`/gallery/${encodeURIComponent(target.cardSlug)}/${encodeURIComponent(target.imageId)}`, { method: 'DELETE' }).catch(() => {});
      }
      state.dirtyHosts.add(`${mesId}:${targetGid}`);
      await persistChatSafely();
      scheduleReconcile();
    },
    onMvuSkippedReconcile: () => {
      ensureMvuSettledReconcileWatcher();
    },
    showToast,
  });

  const buildContinueFrameOverride = (framesSource, overrides) => {
    if (overrides?.maxFramesOverride) return {};
    const list = Array.isArray(framesSource?.frames)
      ? framesSource.frames
      : (Array.isArray(framesSource) ? framesSource : []);
    return list.length > 1
      ? { maxFramesOverride: normalizeMaxFrames(list.length, 1), persistMaxFramesOverride: false }
      : {};
  };

  workbenchMgr = createWorkbenchManager({
    getState: () => state,
    getPrefs,
    savePrefs,
    getServerConfig: () => state.serverConfig,
    saveServerConfig,
    onTriggerDraw: ({ mesId }) => triggerDraw({ mesId }),
    onCancelJob: (jobId) => cancelJobById(jobId),
    touchPausedJob,
    onContinueFromStep2: (p) => {
      const { jobId, mesId, swipeId, slotGroupId, storyboard, userDemand, seed } = p;
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId, jobId);
      if (!checkStep4KeyReady('none')) return;
      const relay = relayMeta(jobId);
      if (jobId) cancelJobById(jobId);
      executePipeline({ ...overrides, ...buildContinueFrameOverride(storyboard, overrides),
        mesId, swipeId, slotGroupId, anchorHint: p.anchorHint ?? (overrides.anchorHint || relay.anchorHint || ''),
        userDemand: userDemand ?? relay.userDemand, seed: seed ?? relay.seed,
        startStep: 3, stopAfterStep: 4, storyboard, forceNew: true,
        pauseModeOverride: getPrefs().pauseMode === 'after_step3' ? 'after_step3' : 'none',
      });
    },
    onRerunStep2: (p) => {
      const { jobId, mesId, swipeId, slotGroupId, storyboard, userDemand, seed } = p;
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId, jobId);
      const relay = relayMeta(jobId);
      if (jobId) cancelJobById(jobId);
      executePipeline({ ...overrides, mesId, swipeId, slotGroupId,
        anchorHint: p.anchorHint ?? (overrides.anchorHint || relay.anchorHint || ''),
        userDemand: userDemand ?? relay.userDemand, seed: seed ?? relay.seed,
        startStep: 2, stopAfterStep: 4, ...(storyboard ? { baseStoryboard: storyboard } : {}),
        forceNew: true, pauseModeOverride: 'after_step2',
      });
    },
    onContinueFromStep3: (p) => {
      const { jobId, mesId, swipeId, slotGroupId } = p;
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId, jobId);
      if (!checkStep4KeyReady('none')) return;
      const relay = relayMeta(jobId);
      if (jobId) cancelJobById(jobId);
      executePipeline({ ...overrides, ...buildContinueFrameOverride(p.expandedFrames, overrides),
        mesId, swipeId, slotGroupId, anchorHint: p.anchorHint ?? (overrides.anchorHint || relay.anchorHint || ''),
        userDemand: p.userDemand ?? relay.userDemand, seed: p.seed ?? relay.seed,
        startStep: 4, stopAfterStep: 4, storyboard: p.storyboard, expandedFrames: p.expandedFrames, forceNew: true, pauseModeOverride: 'none',
      });
    },
    onRerunStep3: (p) => {
      const { jobId, mesId, swipeId, slotGroupId, storyboard, userDemand, seed } = p;
      const overrides = resolveSlotOverrides(mesId, swipeId, slotGroupId, jobId);
      const relay = relayMeta(jobId);
      if (jobId) cancelJobById(jobId);
      executePipeline({ ...overrides, mesId, swipeId, slotGroupId,
        anchorHint: p.anchorHint ?? (overrides.anchorHint || relay.anchorHint || ''),
        userDemand: userDemand ?? relay.userDemand, seed: seed ?? relay.seed,
        startStep: 3, stopAfterStep: 4, storyboard, forceNew: true, pauseModeOverride: 'after_step3',
      });
    },
    onRetryError: (errItem) => {
      if (!errItem) return;
      state.inlineErrors.delete(errItem.key);
      updateFloatingDockUI();
      workbenchMgr?.renderIfOpen?.();
      executePipeline({ ...(errItem.retryParams || {}), startStep: 1, stopAfterStep: 4, forceNew: true });
    },
    onDismissError: (key) => {
      state.inlineErrors.delete(key);
      updateFloatingDockUI();
      workbenchMgr?.renderIfOpen?.();
    },
    onRunSandbox: async ({ text, userDemand }) => {
      const bridgeReady = await ensureUniversalBridgeReady();
      if (!bridgeReady || typeof window.CineFrame?.collectCardBundle !== 'function') {
        throw new Error('绘幕全向底座未就绪，请检查扩展脚本后重试');
      }
      const cardBundle = await window.CineFrame.collectCardBundle();
      return executePipeline({
        mesId: -1,
        swipeId: 0,
        startStep: 1,
        stopAfterStep: 4,
        isSandbox: true,
        sandboxContext: {
          mesId: -1,
          swipeId: 0,
          chatId: '',
          targetText: text,
          historyText: '',
          stateVars: {},
          mvuStateSummary: '',
          userDemand: userDemand || '',
          cardBundle,
        },
      });
    },
    onRefreshWorldbooks: async () => {
      if (state.wbDirty && state.editingWorldbook?.id) {
        await flushWorldbookDraftForDraw().catch(() => null);
      }
      const res = await apiFetch('/worldbooks');
      applyWorldbookSyncResult(res, { updateEditing: false });
      if (!state.wbDirty) {
        if (state.editingWorldbook?.id) {
          state.unsavedWorldbookDrafts.delete(state.editingWorldbook.id);
          const curRes = await apiFetch(`/worldbooks/${encodeURIComponent(state.editingWorldbook.id)}`).catch(() => null);
          if (curRes?.worldbook) {
            state.editingWorldbook = cloneBookSafe(curRes.worldbook);
          }
        }
        await resolveWorldbookForCurrentCard({ preserveViewing: Boolean(state.editingWorldbook?.id) });
      } else {
        showToast('存在未保存的世界书草稿，已保留当前编辑内容', 'warn');
      }
      return res;
    },
    onSelectWorldbook: async (bookId) => {
      if (!bookId || bookId === '__none__') {
        state.editingWorldbook = null;
        return null;
      }
      state.unsavedWorldbookDrafts.delete(bookId);
      const res = await apiFetch(`/worldbooks/${encodeURIComponent(bookId)}`);
      state.editingWorldbook = res?.worldbook ? cloneBookSafe(res.worldbook) : null;
      return state.editingWorldbook;
    },
    onCreateWorldbook: async ({ name, boundCards, isGlobal, worldbook }) => {
      const bindCardSlug = Array.isArray(boundCards) && boundCards[0] ? boundCards[0] : '';
      const res = await apiFetch('/worldbooks', {
        method: 'POST',
        body: { name, boundCards, bindCardSlug, isGlobal, worldbook },
      });
      if (res?.worldbook?.id) state.unsavedWorldbookDrafts.delete(res.worldbook.id);
      applyWorldbookSyncResult(res, { updateEditing: true });
      await resolveWorldbookForCurrentCard({ preserveViewing: true, skipPendingSaveWait: true });
      return res;
    },
    onSaveWorldbook: saveWorldbookFromUi,
    onDeleteWorldbook: async (bookId) => {
      if (state.writerBusy) {
        throw new Error('AI 正在书写世界书期间禁止删除当前书');
      }
      const res = await apiFetch(`/worldbooks/${encodeURIComponent(bookId)}`, {
        method: 'DELETE',
      });
      state.unsavedWorldbookDrafts.delete(bookId);
      applyWorldbookSyncResult(res, { updateEditing: false });
      if (state.editingWorldbook?.id === bookId) state.editingWorldbook = null;
      await resolveWorldbookForCurrentCard({ preserveViewing: false });
      return res;
    },
    onBindWorldbook: async ({ cardSlug, cardName, bookId, action }) => {
      const res = await apiFetch('/worldbooks/bind', {
        method: 'POST',
        body: { cardSlug, cardName, bookId, action },
      });
      applyWorldbookSyncResult(res, {
        updateEditing: Boolean(res?.worldbook && (!state.editingWorldbook || state.editingWorldbook.id === res.worldbook.id)),
      });
      await resolveWorldbookForCurrentCard({ preserveViewing: true, skipPendingSaveWait: true });
      return res;
    },
    onImportWorldbook: async ({ rawData, targetBookId, mergeMode, bindCardSlug, bindCardName }) => {
      const res = await apiFetch('/worldbooks/import', {
        method: 'POST',
        body: { rawData, targetBookId, mergeMode, bindCardSlug, bindCardName },
      });
      if (targetBookId) state.unsavedWorldbookDrafts.delete(targetBookId);
      if (res?.worldbook?.id) state.unsavedWorldbookDrafts.delete(res.worldbook.id);
      applyWorldbookSyncResult(res, { updateEditing: true });
      await resolveWorldbookForCurrentCard({ preserveViewing: true, skipPendingSaveWait: true });
      return res;
    },
    onRunWriter: async ({
      mode,
      bookId = '',
      targetEntryId = '',
      targetCharacterName = '',
      writerPresetId = '',
      focusHint = '',
      reasoningEffort,
      signal,
    } = {}) => {
      state.writerBusy = true;
      workbenchMgr?.renderIfOpen();
      try {
        const bridgeReady = await ensureUniversalBridgeReady();
        if (!bridgeReady || typeof window.CineFrame?.collectCardBundle !== 'function') {
          throw new Error('绘幕全向底座未就绪，无法读取当前角色卡信息');
        }
        const bundle = await window.CineFrame.collectCardBundle();
        state.currentCardBundle = bundle;
        const recentMessages = collectRecentChatMessages(8);
        const effPresetId = writerPresetId || state.serverConfig.activeWriterPresetId || '';

        const payload = {
          mode,
          bookId,
          targetEntryId,
          targetCharacterName,
          writerPresetId: effPresetId,
          writerKnowledge: state.serverConfig.writerKnowledge,
          focusHint: String(focusHint || '').trim(),
          ...(reasoningEffort !== undefined && reasoningEffort !== '' ? { reasoningEffort } : {}),
          bindCardSlug: bundle?.cardSlug || '',
          bindCardName: bundle?.cardName || '',
          cardName: bundle?.cardName || '',
          cardSlug: bundle?.cardSlug || '',
          description: bundle?.description || '',
          personality: bundle?.personality || '',
          scenario: bundle?.scenario || '',
          first_mes: bundle?.first_mes || '',
          userName: bundle?.userName || '',
          userPersona: bundle?.userPersona || '',
          worldbookEntries: Array.isArray(bundle?.worldbookEntries) ? bundle.worldbookEntries : [],
          recentMessages,
        };

        const provider = getSlotProvider('writer');
        let res;
        if (provider === 'tavern_host') {
          const built = await apiFetch('/worldbooks/writer/build-prompt', {
            method: 'POST',
            body: payload,
            signal,
          });
          const rawOutput = await callTavernHostLlm(built?.messages || [], { signal });
          res = await apiFetch('/worldbooks/writer/parse-output', {
            method: 'POST',
            body: {
              mode,
              rawOutput,
              bookId,
              cardSlug: bundle?.cardSlug || '',
              cardName: bundle?.cardName || '',
              bindCardSlug: bundle?.cardSlug || '',
              bindCardName: bundle?.cardName || '',
              targetEntryId,
              targetCharacterName,
              focusHint: payload.focusHint,
              input: {
                cardSlug: bundle?.cardSlug || '',
                cardName: bundle?.cardName || '',
                userPersonaName: bundle?.userName || '',
                userPersonaDesc: bundle?.userPersona || '',
              },
            },
            signal,
          });
        } else {
          res = await apiFetch('/worldbooks/writer/run', {
            method: 'POST',
            body: payload,
            signal,
          });
        }

        if (bookId) state.unsavedWorldbookDrafts.delete(bookId);
        if (res?.worldbook?.id) state.unsavedWorldbookDrafts.delete(res.worldbook.id);
        applyWorldbookSyncResult(res, { updateEditing: true });
        await resolveWorldbookForCurrentCard({ preserveViewing: true, skipPendingSaveWait: true });
        return res;
      } finally {
        state.writerBusy = false;
        workbenchMgr?.renderIfOpen();
      }
    },
    onAutoScanCard: autoScanCurrentCard,
    onSaveCardProfile: async (profile) => {
      try {
        const slug = profile.cardSlug || state.currentCardBundle?.cardSlug || 'default_card';
        await apiFetch(`/cards/${encodeURIComponent(slug)}`, { method: 'PUT', body: { card: profile } });
        showToast('角色档案已保存', 'ok');
      } catch (err) {
        showToast(err.message || '保存角色档案失败', 'err');
      }
    },
    onTestNai: async (naiCfg) => {
      try {
        const res = await apiFetch('/nai/test', { method: 'POST', body: naiCfg });
        if (!res || res.ok === false) {
          return { ok: false, message: res?.message || res?.error || 'NovelAI 测试连接失败' };
        }
        const pts = res.anlas ?? res.balance ?? res.trainingStepsLeft;
        return {
          ok: true,
          message: `NovelAI 连接成功${pts !== undefined ? ` · 当前可用点数：${pts}` : ''}`,
        };
      } catch (err) {
        return { ok: false, message: err.message || 'NovelAI 测试连接失败' };
      }
    },
    onInspectComfy: async (comfyCfg) => {
      try {
        const res = await apiFetch('/comfy/inspect', { method: 'POST', body: comfyCfg });
        if (!res || res.ok === false) {
          return { ok: false, message: res?.message || res?.error || 'ComfyUI 探活失败' };
        }
        const ckpts = res.checkpoints || res.models || [];
        return {
          ok: true,
          checkpoints: ckpts,
          samplers: res.samplers || [],
          schedulers: res.schedulers || [],
          message: `ComfyUI 连接成功，发现 ${ckpts.length} 个大模型`,
        };
      } catch (err) {
        return { ok: false, message: err.message || 'ComfyUI 探活失败' };
      }
    },
    onFetchLlmModels: async (profile) => {
      try {
        const res = await apiFetch('/llm/models', { method: 'POST', body: profile });
        if (!res || res.ok === false) {
          return { ok: false, models: [], error: res?.message || res?.error || '获取模型列表失败' };
        }
        return res;
      } catch (err) {
        return { ok: false, models: [], error: err.message || '获取模型列表失败' };
      }
    },
    onTestLlmProfile: async (profile) => {
      try {
        const res = await apiFetch('/llm/test', { method: 'POST', body: profile });
        if (!res || res.ok === false) {
          return { ok: false, message: res?.message || res?.error || '对话测试失败' };
        }
        return {
          ok: true,
          message: `对话探活成功（延迟 ${res.latencyMs ?? '-'} ms）`,
        };
      } catch (err) {
        return { ok: false, message: err.message || '对话测试失败' };
      }
    },
    onFetchGallery: async (scope = 'current', pageOpts = {}) => {
      try {
        const effScope = scope === 'all' ? 'all' : 'current';
        const slug = effScope === 'current'
          ? String(state.currentCardBundle?.cardSlug || state.cardProfile?.cardSlug || '').trim()
          : '';
        if (effScope === 'current' && !slug) {
          state.galleryItems = [];
          state.galleryTotal = 0;
          workbenchMgr?.renderIfOpen();
          return;
        }
        const limit = Number.isFinite(Number(pageOpts?.limit)) && Number(pageOpts.limit) > 0
          ? Math.round(Number(pageOpts.limit))
          : 60;
        const offset = Number.isFinite(Number(pageOpts?.offset)) && Number(pageOpts.offset) >= 0
          ? Math.round(Number(pageOpts.offset))
          : 0;
        const append = Boolean(pageOpts?.append);
        const params = new URLSearchParams();
        if (slug) params.set('cardSlug', slug);
        params.set('limit', String(limit));
        params.set('offset', String(offset));
        const res = await apiFetch(`/gallery?${params.toString()}`);
        const fetched = Array.isArray(res?.items) ? res.items : [];
        let nextItems;
        if (append && Array.isArray(state.galleryItems)) {
          const seenKeys = new Set(state.galleryItems.map((it) => `${it?.cardSlug || ''}::${it?.imageId || it?.id || ''}`));
          nextItems = [...state.galleryItems];
          for (const it of fetched) {
            const k = `${it?.cardSlug || ''}::${it?.imageId || it?.id || ''}`;
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              nextItems.push(it);
            }
          }
        } else {
          nextItems = fetched;
        }
        state.galleryItems = nextItems;
        state.galleryTotal = Number.isFinite(Number(res?.total)) ? Number(res.total) : nextItems.length;
        workbenchMgr?.renderIfOpen();
      } catch (err) {
        showToast(err.message || '加载画廊失败', 'err');
      }
    },
    onDeleteGalleryItem: async (item) => {
      try {
        await apiFetch(`/gallery/${encodeURIComponent(item.cardSlug || 'default')}/${encodeURIComponent(item.imageId || item.id)}`, {
          method: 'DELETE',
        });
        const chatChanged = purgeDeletedImageFromChat(item);
        if (chatChanged) {
          await persistChatSafely();
          scheduleReconcile();
        }
        showToast('已删除图片', 'ok');
      } catch (err) {
        showToast(err.message || '删除失败', 'err');
      }
    },
    onPruneGallery: async (scope = 'current') => {
      try {
        const effScope = scope === 'all' ? 'all' : 'current';
        const usedIds = collectReferencedImageIdsFromChat(getCtx()?.chat || []);
        let body;
        if (effScope === 'all') {
          body = { allowGlobal: true, keepImageIds: usedIds, allowEmptyKeep: true };
        } else {
          const cardSlug = String(state.currentCardBundle?.cardSlug || state.cardProfile?.cardSlug || '').trim();
          if (!cardSlug) {
            showToast('当前未打开角色卡，无法执行当前卡缓存清理', 'err');
            return;
          }
          body = { cardSlug, keepImageIds: usedIds, allowEmptyKeep: true };
        }
        const res = await apiFetch('/gallery/prune', { method: 'POST', body });
        showToast(`缓存清理完成，释放 ${res.deletedCount ?? 0} 张未引用图片`, 'ok');
      } catch (err) {
        showToast(err.message || '清理缓存失败', 'err');
      }
    },
    onOpenGalleryItem: (item) => floorCardMgr?.openLightboxForGalleryItem(item),
    onInstallUniversalScript: handleInstallUniversalScript,
    onCheckUpdate: handleWorkbenchCheckUpdate,
    onOpenUpdateModal: (info) => openUpdateModal(info),
    onThemeChanged: () => {
      syncAllThemesAtomically();
    },
    showToast,
  });

  ensureUpdateModalCtrl();

  if (!themeMediaWired && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    themeMediaWired = true;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    mql.addEventListener?.('change', () => {
      if ((getPrefs().themeMode || 'auto') === 'auto') {
        syncAllThemesAtomically();
        workbenchMgr?.syncTheme?.();
      }
    });
  }

  // 提前绑定事件、独立 Toast 宿主与悬浮球，消除启动异步窗口期漏配图
  attachPublicSlotApi();
  wirePostMessageBridge();
  wireChatTriggerDelegation();
  wireEvents();
  initChatObserver();
  ensureToastHostMounted();
  ensureFloatingDockMounted();
  scheduleReconcile();

  if (!mountSettingsPanel()) {
    const retry = setInterval(() => {
      if (mountSettingsPanel()) clearInterval(retry);
    }, 400);
    setTimeout(() => clearInterval(retry), 15000);
  }

  let updatedFromVersion = '';
  try {
    updatedFromVersion = String(globalThis.localStorage?.getItem?.(UPDATE_FROM_VERSION_KEY) || '').trim();
    if (updatedFromVersion) {
      globalThis.localStorage?.removeItem?.(UPDATE_FROM_VERSION_KEY);
    }
  } catch {
    updatedFromVersion = '';
  }

  await fetchBootstrapData();
  connectSse();
  syncExtPanelUI();
  await ensureUniversalBridgeReady();
  if (updatedFromVersion) {
    const hasTavernHelper = Boolean(getHostTavernHelperObj() || getCtx()?.extensionSettings?.tavern_helper);
    if (hasTavernHelper) {
      const bridgeRes = await handleInstallUniversalScript({
        silentMissingTavernHelper: true,
        silentToast: true,
      });
      if (bridgeRes?.ok === true) {
        showToast(`绘幕已升级至 v${CLIENT_VERSION}，全向底座已同步`, 'ok');
      } else {
        showToast(`绘幕已升级至 v${CLIENT_VERSION}`, 'ok');
      }
    } else {
      showToast(`绘幕已升级至 v${CLIENT_VERSION}`, 'ok');
    }
  }
  await syncCurrentCardProfile();
  recoverCompletedJobsForChat({ reason: 'bootstrap' });

  initChatObserver();
  syncExtPanelUI();
  updateFloatingDockUI();
  scheduleReconcile();

  // 启动窗口期内若末楼在等待期间已渲染完成，补检一次自动配图
  const latestChat = getCtx()?.chat;
  if (getPrefs().autoIllustrate && Array.isArray(latestChat) && latestChat.length > 1) {
    for (let i = latestChat.length - 1; i >= 1; i -= 1) {
      const m = latestChat[i];
      if (m && !m.is_user && !m.is_system) {
        maybeAutoIllustrate(i);
        break;
      }
    }
  }

  if (typeof window !== 'undefined' && !window.__CINEFRAME_SKIP_AUTO_BOOTSTRAP__) {
    setTimeout(() => {
      runBackgroundUpdateCheck().catch(() => {});
    }, 2500);
  }
}

export {
  state,
  hasImageInSwipeBucket,
  hasAckedJobId,
  recordAckedJobId,
  isHostMvuExtraAnalysisConfigured,
  isHostMvuExtraAnalysisRunning,
  waitForHostMvuBeforeAutoDraw,
  waitForHostMvuExtraAnalysisSettled,
  persistChatSafely,
  upsertResultsIntoMessage,
  upsertResultIntoMessage,
  waitForServerJobCompletion,
  recoverCompletedJobsForChat,
  clearTrackedJobsAndErrorsForServerJob,
  connectSse,
  maybeAutoIllustrate,
  maybeAutoDrawEmbeddedSlots,
  executePipeline,
  triggerDraw,
  drawSlot,
  getSlotState,
  hasSlotImage,
  isSlotRunning,
  cancelJobById,
  handleCineFramePostMessage,
  injectSameOriginIframeProxies,
  wireChatTriggerDelegation,
  wirePostMessageBridge,
  updateFloatingDockUI,
  ensureFloatingDockMounted,
  teardownFloatingDock,
  scheduleReconcile,
  getOrbDisplayModel,
  flushWorldbookDraftForDraw,
  saveWorldbookFromUi,
  resolveWorldbookForCurrentCard,
  syncCurrentCardProfile,
  resetRuntimeModeForTests,
  mountSettingsPanel,
  syncExtPanelUI,
  handleInstallUniversalScript,
  handleExtBridgeOrUpdateClick,
  handleWorkbenchCheckUpdate,
  openUpdateModal,
  runBackgroundUpdateCheck,
  checkCineFrameUpdate,
  performCineFrameUpdate,
  compareSemver,
  bootstrap,
};

if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__CINEFRAME_SKIP_AUTO_BOOTSTRAP__) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
}
