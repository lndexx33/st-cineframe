/**
 * 绘幕 (CineFrame) SillyTavern 前端扩展主入口
 */
import { svgIcon } from './icons.js?v=2.1.4';
import { FLOATING_DOCK_CSS } from './styles.js?v=2.1.4';
import {
  DEFAULT_LOCAL_PREFS,
  DOCK_POS_STORAGE_KEY,
  MODULE_NAME,
  PREF_STORAGE_KEY,
  apiFetch,
  applyAtomicTheme,
  escapeHtml,
  getCtx,
  getHostMvuObj,
  getRuntimeMode,
  installUniversalScriptToTavernHelper,
  isHostMvuExtraAnalysisConfigured,
  isHostMvuExtraAnalysisRunning,
  resetRuntimeModeForTests,
  resolveEffectiveTheme,
  subscribeRuntimeLocalEvents,
  waitForHostMvuBeforeAutoDraw,
  waitForHostMvuExtraAnalysisSettled,
} from './shared.js?v=2.1.4';
import {
  collectDisplaySlotsForSwipe,
  createFloorCardManager,
  getCineframeSwipeBucket,
  getMessageSwipeId,
} from './floor-card-ui.js?v=2.1.4';
import { createWorkbenchManager } from './workbench-ui.js?v=2.1.4';

const CLIENT_OWNER_TOKEN = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `cfo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
const PAUSED_JOB_TTL_MS = 30 * 60 * 1000;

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
  inlineErrors: new Map(),
  dirtyHosts: new Set(),
  autoDrawnKeys: new Set(),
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
let hasPendingChatSave = false;
let modalWbToastTimer = null;
let modalLbToastTimer = null;
let themeMediaWired = false;

function collectAllThemeHosts() {
  return [
    dockHost,
    toastHost,
    workbenchMgr?.getOverlayHost?.(),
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
  if (!ctx?.saveChat) return Promise.resolve();
  const targetChatId = String(expectedChatId || '').trim();
  pendingChatSaveCount += 1;
  hasPendingChatSave = true;
  state.saveChatChain = state.saveChatChain
    .then(async () => {
      const checkChatMismatch = () => {
        const curChatId = getCurrentChatId();
        if (targetChatId && curChatId && curChatId !== targetChatId) {
          console.warn(`[CineFrame] 聊天档已切换 (${targetChatId} -> ${curChatId})，已中止错档 saveChat`);
          return true;
        }
        return false;
      };
      if (checkChatMismatch()) return;
      if (isHostMvuExtraAnalysisRunning()) {
        await waitForHostMvuExtraAnalysisSettled({
          maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS,
          shouldAbort: checkChatMismatch,
        });
      }
      if (checkChatMismatch()) return;
      const curCtx = getCtx();
      if (!curCtx?.saveChat) return;
      await curCtx.saveChat();
    })
    .catch((err) => console.warn('[CineFrame] saveChat failed:', err))
    .finally(() => {
      pendingChatSaveCount = Math.max(0, pendingChatSaveCount - 1);
      hasPendingChatSave = pendingChatSaveCount > 0;
    });
  return state.saveChatChain;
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

function wireBridgeHandlers() {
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

async function handleInstallUniversalScript() {
  try {
    const data = await apiFetch('/universal-script');
    const scriptObj = data?.script || { content: data?.content || '' };
    const res = installUniversalScriptToTavernHelper(scriptObj);
    if (res?.ok === false) {
      showToast(res.message || '未检测到已启用的酒馆助手扩展', 'err');
      return;
    }
    showToast(`全向底座脚本已${res?.action === 'updated' ? '更新' : '安装'}到酒馆助手`, 'ok');
    syncExtPanelUI();
  } catch (err) {
    showToast(err.message || '安装全向底座脚本失败', 'err');
  }
}

/* ============================================================================
 * 酒馆主接口 (tavern_host) 与 四步混合编排器
 * ========================================================================== */

async function callTavernHostLlm(messages, { signal } = {}) {
  if (signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }

  const runCore = async () => {
    const normalizedMsgs = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && m.content != null && String(m.content).length > 0)
      .map((m) => ({
        role: m.role === 'assistant' || m.role === 'user' ? m.role : 'system',
        content: String(m.content),
      }));

    const th = window.TavernHelper;
    if (th && typeof th.generateRaw === 'function') {
      const res = await th.generateRaw({
        ordered_prompts: normalizedMsgs,
        should_silence: true,
        max_chat_history: 0,
      });
      return typeof res === 'string' ? res : String(res?.content || '');
    }

    const ctx = getCtx();
    if (ctx && typeof ctx.generateQuietPrompt === 'function') {
      const mergedPrompt = normalizedMsgs
        .map((m) => `[${String(m.role || 'system').toUpperCase()}]\n${String(m.content || '')}`)
        .join('\n\n---\n\n');
      let supportsOptsObj = false;
      try {
        const fnSrc = Function.prototype.toString.call(ctx.generateQuietPrompt);
        supportsOptsObj = /quietPrompt|typeof\s+\w+\s*===?\s*['"]object['"]|\{\s*quietPrompt/.test(fnSrc);
      } catch {
        supportsOptsObj = false;
      }
      let res;
      if (supportsOptsObj) {
        try {
          res = await ctx.generateQuietPrompt({
            quietPrompt: mergedPrompt,
            quietToLoud: false,
            skipWIAN: true,
          });
        } catch (err) {
          if (err instanceof TypeError) {
            res = await ctx.generateQuietPrompt(mergedPrompt, false, true);
          } else {
            throw err;
          }
        }
      } else {
        res = await ctx.generateQuietPrompt(mergedPrompt, false, true);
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
  return {
    id: String(frame.id || frame.imageId || `cf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    imageId: String(frame.imageId || frame.id || ''),
    cardSlug: String(frame.cardSlug || extraMeta.cardSlug || ''),
    imageUrl: imgUrl,
    seed: frame.seed ?? '',
    engine: frame.engine || extraMeta.engine || state.serverConfig.activeEngine || 'nai',
    chainId: frame.chainId || extraMeta.chainId || '',
    createdAt: frame.createdAt || Date.now(),
    storyboard: frame.storyboard || extraMeta.storyboard || {},
    baseCaption: frame.baseCaption ?? frame.promptPack?.base_caption ?? extraMeta.baseCaption ?? '',
    charCaptions: frame.charCaptions || frame.promptPack?.char_captions || extraMeta.charCaptions || [],
    negativePrompt: frame.negativePrompt ?? frame.promptPack?.negative_prompt ?? extraMeta.negativePrompt ?? '',
  };
}

function hasImageInSwipeBucket(mes, swipeId, imageId) {
  if (!mes || !imageId) return false;
  const bucket = getCineframeSwipeBucket(mes, swipeId, false);
  const slots = Array.isArray(bucket?.slots) ? bucket.slots : [];
  const targetId = String(imageId);
  for (const slot of slots) {
    const versions = Array.isArray(slot?.versions) ? slot.versions : [];
    if (versions.some((v) => String(v?.imageId || v?.id || '') === targetId)) {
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

  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx] || {};
    const frame = item.frame || item;
    const ver = normalizeServerFrameToVersion(frame);
    if (ver.imageId && hasImageInSwipeBucket(mes, swipeId, ver.imageId)) {
      continue;
    }

    const itemSlotGroupId = item.slotGroupId !== undefined ? item.slotGroupId : (idx === 0 ? slotGroupId : '');
    const anchorQuote = item.anchorQuote || '';
    const anchorFingerprint = item.anchorFingerprint || '';

    let slot = itemSlotGroupId
      ? bucket.slots.find((s) => s.slotGroupId === itemSlotGroupId)
      : null;

    if (!slot) {
      slot = {
        slotGroupId: itemSlotGroupId || `slot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        anchorText: anchorQuote,
        anchorFingerprint,
        activeVersionId: ver.id,
        versions: [ver],
      };
      bucket.slots.push(slot);
    } else {
      if (!Array.isArray(slot.versions)) slot.versions = [];
      slot.versions.push(ver);
      slot.activeVersionId = ver.id;
      if (anchorQuote && !slot.anchorText) slot.anchorText = anchorQuote;
    }

    state.dirtyHosts.add(`${resolvedMesId}:${slot.slotGroupId}`);
    writtenCount += 1;
  }

  const ackRecorded = ackJobId ? recordAckedJobId(mes, ackJobId) : false;
  if (writtenCount > 0 || ackRecorded) {
    ensureMessageUid(mes);
    const saveChatId = resolvedByUid >= 0 ? curChatId : (expectedChatId || curChatId);
    const savePromise = persistChatSafely(saveChatId);
    scheduleReconcile();
    return { ok: true, writtenCount, mesId: resolvedMesId, savePromise };
  }
  return { ok: true, writtenCount: 0, mesId: resolvedMesId, savePromise: Promise.resolve() };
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

async function runStageViaHost({ stage, payload, job }) {
  if (job?.cancelled || job?.signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }
  const built = await apiFetch('/stages/build-prompt', {
    method: 'POST',
    body: { stage, ...payload },
    signal: job?.signal,
  });
  if (built?.skip || built?.skipped) return built;
  if (job?.cancelled || job?.signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }

  const messages = Array.isArray(built?.messages) ? built.messages : [];
  if (!messages.length) throw new Error(`阶段 ${stage} 未返回提示词消息`);

  const rawOutput = await callTavernHostLlm(messages, { signal: job?.signal });
  if (job?.cancelled || job?.signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }

  return apiFetch('/stages/parse-output', {
    method: 'POST',
    body: { stage, rawOutput, ...payload },
    signal: job?.signal,
  });
}

async function waitForServerJobCompletion(serverJobId, localJobId) {
  state.serverJobMap.set(serverJobId, localJobId);
  const start = Date.now();
  const DEADLINE_MS = 240000;
  const MAX_CONSECUTIVE_POLL_ERRORS = 12;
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
    if (sj?.step) {
      updateJobState(localJobId, {
        step: sj.step,
        message: sj.message || sj.progressText || `正在执行第 ${sj.step} 步...`,
      });
    }
    if (sj?.status === 'done' || sj?.status === 'completed' || sj?.status === 'paused' || sj?.status === 'skipped') {
      terminalReached = true;
      return { done: true, result: sj.result || sj };
    }
    if (sj?.status === 'failed' || sj?.status === 'error') {
      terminalReached = true;
      throw Object.assign(new Error(sj.error || '服务端任务失败'), { isServerTerminalError: true });
    }
    if (sj?.status === 'cancelled') {
      terminalReached = true;
      throw Object.assign(new Error('已取消'), { isUserCancelled: true });
    }
    return { done: false };
  };

  try {
    while (Date.now() - start < DEADLINE_MS) {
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
        const remainingMs = DEADLINE_MS - (Date.now() - start);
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
      throw new Error('已取消');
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

async function executePipeline({
  mesId,
  swipeId,
  slotGroupId = '',
  userDemand = '',
  startStep = 1,
  stopAfterStep = 4,
  storyboard = null,
  expandedFrames = null,
  seed = '',
  forceNew = false,
  isAuto = false,
  autoDedupKey = '',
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
  const sizeMode = prefs.sizeMode || prefs.resolutionMode || 'auto';
  const enrichmentLevel = prefs.enrichmentLevel || srv.enrichmentLevel || 'cinematic';
  const promptFormat = prefs.promptFormat || srv.promptFormat || 'mixed';
  const ratingCap = srv.ratingCap || 'X';
  const effectivePauseMode = isSandbox ? 'none' : (pauseModeOverride !== undefined ? pauseModeOverride : (prefs.pauseMode || 'none'));
  const customWidth = Number(prefs.customWidth) || 832;
  const customHeight = Number(prefs.customHeight) || 1216;
  const naiCfg = srv.nai || {};
  const hasNaiKey = Boolean(
    String(naiCfg.apiKey || '').trim()
    || (Array.isArray(naiCfg.keys) && naiCfg.keys.some((k) => String(k || '').trim())),
  );
  if (!isSandbox && stopAfterStep === 4 && engine === 'nai' && !hasNaiKey && effectivePauseMode === 'none') {
    rollbackAutoDedup();
    const msg = '请先在「接口与通道」填写 NovelAI API 密钥（或切换至 ComfyUI）';
    showToast(msg, 'err');
    workbenchMgr?.open('channels', { notice: msg });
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
  const mvuRunningAtStart = !isSandbox && isHostMvuExtraAnalysisRunning();
  const shouldWaitMvuPre = !isSandbox && initialMesId >= 0 && (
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
    userDemand: String(userDemand || ''),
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
  };

  if (!isSandbox && initialMesId >= 0) {
    state.activeJobs.set(localJobId, job);
    state.inlineErrors.delete(`${initialMesId}:${initialSwipeId}:${slotGroupId || 'main'}`);
    if (!shouldWaitMvuPre) {
      showToast(startMessages[startStep] || startMessages[1], 'info');
    }
    floorCardMgr?.reconcileAllMessages();
    updateFloatingDockUI();
    workbenchMgr?.renderIfOpen?.();
  }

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
        const uidDedupKey = `${expectedChatId}:${postWaitUid}:${postWaitSwipeId}`;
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

    let turnCtx = sandboxContext;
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
    const recentShots = isSandbox ? [] : collectRecentShots(latestChat, targetMesId >= 0 ? targetMesId : initialMesId, 2);

    if (!isSandbox && targetMesId >= 0 && (job.mesId !== targetMesId || job.swipeId !== targetSwipeId || !state.activeJobs.has(localJobId))) {
      job.mesId = targetMesId;
      job.swipeId = targetSwipeId;
      state.activeJobs.set(localJobId, job);
      state.inlineErrors.delete(`${targetMesId}:${targetSwipeId}:${slotGroupId || 'main'}`);
      floorCardMgr?.reconcileAllMessages();
      updateFloatingDockUI();
    }
    let curStoryboard = storyboard;
    let curExpanded = expandedFrames;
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
            targetText: turnCtx.targetText,
            historyText: turnCtx.historyText,
            stateVars: turnCtx.stateVars,
            mvuStateSummary: turnCtx.mvuStateSummary || '',
            userDemand: turnCtx.userDemand,
            storyboard: curStoryboard,
            maxFrames: Number(prefs.maxFrames) || 1,
            characterScope: prefs.characterScope || 'all',
            ratingCap,
            enrichmentLevel,
            promptFormat,
            recentShots,
            engine,
            chainId,
            sizeMode,
            resolutionMode: sizeMode,
            ...(sizeMode === 'custom' ? { width: customWidth, height: customHeight } : {}),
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
            targetText: turnCtx.targetText,
            historyText: turnCtx.historyText,
            stateVars: turnCtx.stateVars,
            mvuStateSummary: turnCtx.mvuStateSummary || '',
            userDemand: turnCtx.userDemand,
            startStep: curStep,
            stopAfterStep: batchEnd,
            storyboard: curStoryboard,
            expandedFrames: curExpanded,
            seed,
            chainId,
            engine,
            maxFrames: Number(prefs.maxFrames) || 1,
            characterScope: prefs.characterScope || 'all',
            ratingCap,
            reviewPauseStage: effectivePauseMode,
            enrichmentLevel,
            promptFormat,
            recentShots,
            sizeMode,
            resolutionMode: sizeMode,
            ...(sizeMode === 'custom' ? { width: customWidth, height: customHeight } : {}),
            ownerToken: CLIENT_OWNER_TOKEN,
            forceNew: Boolean(forceNew),
            slotGroupId,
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
          stageResult = await waitForServerJobCompletion(runRes.jobId, localJobId);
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
            if (state.bootstrapped && srv.reviewPauseStage !== 'none') {
              saveServerConfig({ reviewPauseStage: 'none' }, { silent: true }).catch(() => {});
            }
            curStep = pausedAtStep + 1;
            continue;
          }
        }

        if (batchEnd === 4) {
          const images = stageResult?.images || stageResult?.frames || (stageResult?.imageUrl ? [stageResult] : []);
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

          const sbFrames = Array.isArray(curStoryboard?.frames)
            ? curStoryboard.frames
            : (Array.isArray(curStoryboard) ? curStoryboard : (curStoryboard ? [curStoryboard] : []));
          const expFrames = Array.isArray(curExpanded?.frames)
            ? curExpanded.frames
            : (Array.isArray(curExpanded) ? curExpanded : (curExpanded ? [curExpanded] : []));
          const batchItems = images.map((img, idx) => {
            const sbFrame = sbFrames[idx] || sbFrames[0] || {};
            const expFrame = expFrames[idx] || expFrames[0] || {};
            return {
              slotGroupId: idx === 0 ? slotGroupId : '',
              frame: {
                ...img,
                cardSlug,
                engine,
                chainId,
                storyboard: img.storyboard || sbFrame,
                baseCaption: img.baseCaption ?? expFrame?.base_caption,
                charCaptions: img.charCaptions ?? expFrame?.char_captions ?? expFrame?.characters,
                negativePrompt: img.negativePrompt ?? expFrame?.negative_prompt ?? expFrame?.negative_extra,
              },
              anchorQuote: sbFrame?.anchor_quote || img.anchorQuote || '',
              anchorFingerprint: img.anchorFingerprint || '',
            };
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
              .then(() => ackServerJob(job.serverJobId))
              .catch(() => {});
          }
        }
        curStep = batchEnd + 1;
      }
    }

    state.activeJobs.delete(localJobId);
    if (job.serverJobId) state.serverJobMap.delete(job.serverJobId);
    scheduleReconcile();
    workbenchMgr?.renderIfOpen?.();
    return { ok: true };
  } catch (err) {
    rollbackAutoDedup();
    state.activeJobs.delete(localJobId);
    if (job.serverJobId) state.serverJobMap.delete(job.serverJobId);
    const curChatNow = Array.isArray(getCtx()?.chat) ? getCtx().chat : [];
    const liveMesId = resolveMesIndexByUid(curChatNow, targetUid, targetMesId);
    if (err.message !== '已取消' && !isSandbox && liveMesId >= 0) {
      const errKey = `${liveMesId}:${targetSwipeId}:${slotGroupId || 'main'}`;
      state.inlineErrors.set(errKey, {
        key: errKey,
        mesId: liveMesId,
        targetUid,
        swipeId: targetSwipeId,
        slotGroupId,
        message: err.message || '生成失败',
        retryParams: { mesId: liveMesId, swipeId: targetSwipeId, slotGroupId, userDemand },
      });
    }
    scheduleReconcile();
    workbenchMgr?.renderIfOpen?.();
    if (isSandbox) throw err;
    showToast(err.message || '配图失败', 'err');
    return { ok: false, error: err.message };
  }
}

async function triggerDraw({ mesId, userDemand = '', isAuto = false, forceNew = false, autoDedupKey = '' } = {}) {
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
  const swipeId = mes ? getMessageSwipeId(mes) : 0;
  const hasRunningSameSlot = Array.from(state.activeJobs.values()).some(
    (j) => j.status === 'running' && Number(j.mesId) === targetMesId && Number(j.swipeId) === swipeId,
  );
  if (hasRunningSameSlot) {
    if (!isAuto) {
      showToast('该楼层当前已有配图任务正在进行中', 'warn');
    }
    return { ok: false, duplicate: true };
  }

  return executePipeline({
    mesId: targetMesId,
    swipeId,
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
  try {
    job.abortCtrl?.abort(new DOMException('已取消', 'AbortError'));
  } catch {
    /* ignore */
  }
  if (job.serverJobId) {
    apiFetch(`/jobs/${encodeURIComponent(job.serverJobId)}/cancel`, { method: 'POST', timeoutMs: 8000 }).catch(() => {});
    state.serverJobMap.delete(job.serverJobId);
  }
  state.activeJobs.delete(localJobId);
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

async function resolveWorldbookForCurrentCard({ preserveViewing = false } = {}) {
  const bundle = state.currentCardBundle || await window.CineFrame?.collectCardBundle?.().catch(() => null);
  if (bundle) state.currentCardBundle = bundle;
  const cardSlug = bundle?.cardSlug || '';
  const cardName = bundle?.cardName || '';
  if (!cardSlug && !cardName) {
    state.activeWorldbook = null;
    state.globalWorldbooks = [];
    state.activeWorldbookMatchReason = 'none';
    if (!preserveViewing) state.editingWorldbook = null;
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
    if (!preserveViewing) {
      state.editingWorldbook = state.activeWorldbook ? cloneBookSafe(state.activeWorldbook) : null;
    } else if (state.editingWorldbook?.id) {
      if (state.activeWorldbook?.id === state.editingWorldbook.id) {
        state.editingWorldbook = cloneBookSafe(state.activeWorldbook);
      }
    }
    return res;
  } catch (err) {
    console.warn('[CineFrame] resolveWorldbookForCurrentCard failed:', err);
    if (!preserveViewing) {
      state.activeWorldbook = null;
      state.editingWorldbook = null;
    }
    return null;
  }
}

async function syncCurrentCardProfile() {
  try {
    const bridgeReady = await ensureUniversalBridgeReady();
    if (!bridgeReady || typeof window.CineFrame?.collectCardBundle !== 'function') {
      return;
    }
    const bundle = await window.CineFrame.collectCardBundle();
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
    state.inlineErrors.delete(`${mesId}:${swipeId}:main`);
  }
}

async function resumeRecoveredRunningJob(sj, localJobId) {
  const local = state.activeJobs.get(localJobId);
  if (!local) return;
  try {
    const doneResult = await waitForServerJobCompletion(sj.id, localJobId);
    const images = Array.isArray(doneResult?.images)
      ? doneResult.images
      : (Array.isArray(sj.images) ? sj.images : []);
    if (images.length > 0) {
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
          shouldAbort: () => local.cancelled || local.signal?.aborted,
        });
        if (local.cancelled || local.signal?.aborted) {
          throw new Error('已取消');
        }
        local.waitingMvu = false;
        local.mvuPhase = '';
      }
      const sbFrames = Array.isArray(doneResult?.storyboard?.frames)
        ? doneResult.storyboard.frames
        : (Array.isArray(sj.storyboard?.frames) ? sj.storyboard.frames : []);
      const expFrames = Array.isArray(doneResult?.expandedFrames)
        ? doneResult.expandedFrames
        : (Array.isArray(sj.expandedFrames) ? sj.expandedFrames : []);
      const items = images.map((img, idx) => {
        const sbFrame = sbFrames[idx] || sbFrames[0] || {};
        const expFrame = expFrames[idx] || expFrames[0] || {};
        return {
          slotGroupId: idx === 0 ? (sj.slotGroupId || '') : '',
          frame: {
            ...img,
            cardSlug: img.cardSlug || sj.cardSlug || '',
            engine: img.engine || sj.engine || '',
            chainId: img.chainId || sj.chainId || '',
            storyboard: img.storyboard || sbFrame,
            baseCaption: img.baseCaption ?? expFrame?.base_caption,
            charCaptions: img.charCaptions ?? expFrame?.char_captions ?? expFrame?.characters,
            negativePrompt: img.negativePrompt ?? expFrame?.negative_prompt ?? expFrame?.negative_extra,
          },
          anchorQuote: sbFrame?.anchor_quote || img.anchorQuote || '',
          anchorFingerprint: img.anchorFingerprint || '',
        };
      });
      const wr = upsertResultsIntoMessage({
        mesId: local.mesId,
        targetUid: local.targetUid,
        expectedChatId: local.chatId || getCurrentChatId(),
        swipeId: local.swipeId,
        slotGroupId: sj.slotGroupId || '',
        ackJobId: sj.id,
        items,
      });
      if (wr.ok) {
        await Promise.resolve(wr.savePromise).catch(() => {});
        await ackServerJob(sj.id);
      }
    }
    state.activeJobs.delete(localJobId);
    state.serverJobMap.delete(sj.id);
    scheduleReconcile();
  } catch (err) {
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
  const savePromises = [];
  const ackQueue = [];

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
      const recJob = {
        jobId: localJobId,
        serverJobId: sj.id,
        mesId: resolvedMesId,
        targetUid: sj.targetUid || ensureMessageUid(mes),
        chatId: sj.chatId || curChatId,
        swipeId,
        slotGroupId: sj.slotGroupId || '',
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
      state.inlineErrors.delete(`${resolvedMesId}:${swipeId}:main`);
      resumedCount += 1;
      scheduleReconcile();
      resumeRecoveredRunningJob(sj, localJobId);
      continue;
    }

    if (sj.status === 'completed' || sj.status === 'done') {
      if (sj.ackedAt) continue;
      if (hasAckedJobId(mes, sj.id)) {
        ackQueue.push(sj.id);
        continue;
      }
      const images = Array.isArray(sj.images) ? sj.images : [];
      if (!images.length) continue;

      const sbFrames = Array.isArray(sj.storyboard?.frames)
        ? sj.storyboard.frames
        : (Array.isArray(sj.storyboard) ? sj.storyboard : (sj.storyboard ? [sj.storyboard] : []));
      const expFrames = Array.isArray(sj.expandedFrames) ? sj.expandedFrames : [];

      const missingItems = [];
      for (let idx = 0; idx < images.length; idx += 1) {
        const img = images[idx];
        const imgId = String(img?.imageId || img?.id || '');
        if (imgId && hasImageInSwipeBucket(mes, swipeId, imgId)) {
          continue;
        }
        const sbFrame = sbFrames[idx] || sbFrames[0] || {};
        const expFrame = expFrames[idx] || expFrames[0] || {};
        missingItems.push({
          slotGroupId: idx === 0 ? (sj.slotGroupId || '') : '',
          frame: {
            ...img,
            cardSlug: img.cardSlug || sj.cardSlug || '',
            engine: img.engine || sj.engine || '',
            chainId: img.chainId || sj.chainId || '',
            storyboard: img.storyboard || sbFrame,
            baseCaption: img.baseCaption ?? expFrame?.base_caption,
            charCaptions: img.charCaptions ?? expFrame?.char_captions ?? expFrame?.characters,
            negativePrompt: img.negativePrompt ?? expFrame?.negative_prompt ?? expFrame?.negative_extra,
          },
          anchorQuote: sbFrame?.anchor_quote || img.anchorQuote || '',
          anchorFingerprint: img.anchorFingerprint || '',
        });
      }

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
          savePromises.push(wr.savePromise);
          ackQueue.push(sj.id);
        }
      } else {
        if (isHostMvuExtraAnalysisRunning()) {
          await waitForHostMvuExtraAnalysisSettled({ maxWaitMs: MVU_ANALYSIS_WAIT_MAX_MS });
        }
        const recorded = recordAckedJobId(mes, sj.id);
        if (recorded) {
          savePromises.push(persistChatSafely(curChatId || sj.chatId));
        }
        ackQueue.push(sj.id);
      }
    }
  }

  if (savePromises.length > 0) {
    await Promise.allSettled(savePromises);
  }
  for (const jobIdToAck of ackQueue) {
    await ackServerJob(jobIdToAck);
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
  if (!local && sj && (sj.status === 'completed' || sj.status === 'done')) {
    recoverCompletedJobsForChat({ reason: 'sse_job_completed' });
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
      else if (evt.event === 'job_completed') handleRealtimeJobCompleted(evt.data);
      else if (evt.event === 'image_created') handleRealtimeImageCreated();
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

    es.addEventListener('job_completed', (ev) => {
      try {
        handleRealtimeJobCompleted(JSON.parse(ev.data));
      } catch {
        /* ignore */
      }
    });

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
        <b>绘幕 (CineFrame)</b>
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
              ${svgIcon('download', { size: 14 })}<span>更新全向底座</span>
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
  block.querySelector('[data-cf-ext-act="install-bridge"]')?.addEventListener('click', handleInstallUniversalScript);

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
    const readyText = mode === 'standalone'
      ? '在线就绪 · 直装模式'
      : (mode === 'server' ? '在线就绪 · 服务端模式' : '在线就绪');
    statusEl.textContent = hasRunning ? '管线运行中' : (hasPaused ? '审片待确认' : readyText);
  }
  if (engEl) {
    engEl.textContent = engine === 'comfyui' ? 'ComfyUI' : 'NovelAI';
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
  if (existing.length > 0) return;
  if (Array.from(state.activeJobs.values()).some((j) => (
    (j.status === 'running' || j.status?.startsWith('paused'))
    && Number(j.mesId) === mesId
    && Number(j.swipeId) === swipeId
  ))) {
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
    }
    scheduleReconcile();
  });

  bindEvent('CHARACTER_MESSAGE_RENDERED', (mesId, type) => {
    ensureMvuEventHooked();
    scheduleReconcile();
    const id = parseExplicitFloorIndex(mesId);
    if (type !== 'first_message' && id !== null && !Number.isNaN(id) && id >= 0) {
      maybeAutoIllustrate(id);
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

  floorCardMgr = createFloorCardManager({
    getState: () => state,
    getPrefs,
    getActiveEngine: () => getPrefs().engineOverride || state.serverConfig.activeEngine || 'nai',
    onTriggerDraw: ({ mesId }) => triggerDraw({ mesId }),
    onRerollFromStep3: ({ mesId, swipeId, slotGroupId, jobId, storyboard }) => {
      if (jobId) cancelJobById(jobId);
      executePipeline({ mesId, swipeId, slotGroupId, startStep: 3, stopAfterStep: 4, storyboard, forceNew: true });
    },
    onRerollFromStep4: ({ mesId, swipeId, slotGroupId, jobId, storyboard, expandedFrames }) => {
      if (jobId) cancelJobById(jobId);
      executePipeline({ mesId, swipeId, slotGroupId, startStep: 4, stopAfterStep: 4, storyboard, expandedFrames, forceNew: true });
    },
    onRerollSeed: ({ mesId, swipeId, slotGroupId, version }) => {
      const nextSeed = String(Math.floor(Math.random() * 2147483647) + 1);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        startStep: 4,
        stopAfterStep: 4,
        storyboard: version.storyboard,
        expandedFrames: [{
          base_caption: version.baseCaption,
          char_captions: version.charCaptions,
          negative_prompt: version.negativePrompt,
        }],
        seed: nextSeed,
        forceNew: true,
      });
    },
    onPatchImage: ({ mesId, swipeId, slotGroupId, version, instruction }) => {
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        userDemand: instruction,
        startStep: 2,
        stopAfterStep: 4,
        storyboard: version.storyboard,
        forceNew: true,
      });
    },
    onSetActiveVersion: (mesId, swipeId, slotGroupId, versionId, isLegacy) => {
      const mes = getCtx()?.chat?.[mesId];
      if (!mes) return;
      if (isLegacy) {
        const legacySlot = mes.extra?.forgeDirector?.swipes?.[String(swipeId)]?.slots?.find((s) => s.slotGroupId === slotGroupId);
        if (legacySlot) legacySlot.activeVersionId = versionId;
      } else {
        const bucket = getCineframeSwipeBucket(mes, swipeId, false);
        const slot = bucket?.slots?.find((s) => s.slotGroupId === slotGroupId);
        if (slot) slot.activeVersionId = versionId;
      }
      state.dirtyHosts.add(`${mesId}:${slotGroupId}`);
      persistChatSafely();
      scheduleReconcile();
    },
    onDeleteVersion: async (mesId, swipeId, slotGroupId, versionId) => {
      const mes = getCtx()?.chat?.[mesId];
      const bucket = getCineframeSwipeBucket(mes, swipeId, false);
      const slot = bucket?.slots?.find((s) => s.slotGroupId === slotGroupId);
      if (!slot || !Array.isArray(slot.versions)) return;
      const target = slot.versions.find((v) => v.id === versionId);
      slot.versions = slot.versions.filter((v) => v.id !== versionId);
      if (!slot.versions.length) {
        bucket.slots = bucket.slots.filter((s) => s.slotGroupId !== slotGroupId);
      } else if (slot.activeVersionId === versionId) {
        slot.activeVersionId = slot.versions[slot.versions.length - 1].id;
      }
      if (target?.cardSlug && target?.imageId) {
        apiFetch(`/gallery/${encodeURIComponent(target.cardSlug)}/${encodeURIComponent(target.imageId)}`, { method: 'DELETE' }).catch(() => {});
      }
      state.dirtyHosts.add(`${mesId}:${slotGroupId}`);
      await persistChatSafely();
      scheduleReconcile();
    },
    onMvuSkippedReconcile: () => {
      ensureMvuSettledReconcileWatcher();
    },
    showToast,
  });

  workbenchMgr = createWorkbenchManager({
    getState: () => state,
    getPrefs,
    savePrefs,
    getServerConfig: () => state.serverConfig,
    saveServerConfig,
    onTriggerDraw: ({ mesId }) => triggerDraw({ mesId }),
    onCancelJob: (jobId) => cancelJobById(jobId),
    onContinueFromStep2: ({ jobId, mesId, swipeId, slotGroupId, storyboard }) => {
      if (jobId) cancelJobById(jobId);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        startStep: 3,
        stopAfterStep: 4,
        storyboard,
        forceNew: true,
        pauseModeOverride: 'none',
      });
    },
    onRerunStep2: ({ jobId, mesId, swipeId, slotGroupId, userDemand }) => {
      if (jobId) cancelJobById(jobId);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        userDemand: userDemand || '',
        startStep: 2,
        stopAfterStep: 4,
        forceNew: true,
        pauseModeOverride: 'after_step2',
      });
    },
    onContinueFromStep3: ({ jobId, mesId, swipeId, slotGroupId, storyboard, expandedFrames }) => {
      if (jobId) cancelJobById(jobId);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        startStep: 4,
        stopAfterStep: 4,
        storyboard,
        expandedFrames,
        forceNew: true,
        pauseModeOverride: 'none',
      });
    },
    onRerunStep3: ({ jobId, mesId, swipeId, slotGroupId, storyboard }) => {
      if (jobId) cancelJobById(jobId);
      executePipeline({
        mesId,
        swipeId,
        slotGroupId,
        startStep: 3,
        stopAfterStep: 4,
        storyboard,
        forceNew: true,
        pauseModeOverride: 'after_step3',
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
      const res = await apiFetch('/worldbooks');
      applyWorldbookSyncResult(res, { updateEditing: false });
      return res;
    },
    onSelectWorldbook: async (bookId) => {
      if (!bookId || bookId === '__none__') {
        state.editingWorldbook = null;
        return null;
      }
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
      applyWorldbookSyncResult(res, { updateEditing: true });
      await resolveWorldbookForCurrentCard({ preserveViewing: true });
      return res;
    },
    onSaveWorldbook: async (worldbook) => {
      if (!worldbook?.id) throw new Error('缺少世界书 ID');
      const res = await apiFetch(`/worldbooks/${encodeURIComponent(worldbook.id)}`, {
        method: 'PUT',
        body: { worldbook },
      });
      applyWorldbookSyncResult(res, { updateEditing: true });
      await resolveWorldbookForCurrentCard({ preserveViewing: true });
      return res;
    },
    onDeleteWorldbook: async (bookId) => {
      if (state.writerBusy) {
        throw new Error('AI 正在书写世界书期间禁止删除当前书');
      }
      const res = await apiFetch(`/worldbooks/${encodeURIComponent(bookId)}`, {
        method: 'DELETE',
      });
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
      await resolveWorldbookForCurrentCard({ preserveViewing: true });
      return res;
    },
    onImportWorldbook: async ({ rawData, targetBookId, mergeMode, bindCardSlug, bindCardName }) => {
      const res = await apiFetch('/worldbooks/import', {
        method: 'POST',
        body: { rawData, targetBookId, mergeMode, bindCardSlug, bindCardName },
      });
      applyWorldbookSyncResult(res, { updateEditing: true });
      await resolveWorldbookForCurrentCard({ preserveViewing: true });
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

        applyWorldbookSyncResult(res, { updateEditing: true });
        await resolveWorldbookForCurrentCard({ preserveViewing: true });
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
    onThemeChanged: () => {
      syncAllThemesAtomically();
    },
    showToast,
  });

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

  await fetchBootstrapData();
  connectSse();
  syncExtPanelUI();
  await ensureUniversalBridgeReady();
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
  connectSse,
  maybeAutoIllustrate,
  executePipeline,
  triggerDraw,
  cancelJobById,
  updateFloatingDockUI,
  ensureFloatingDockMounted,
  teardownFloatingDock,
  scheduleReconcile,
  getOrbDisplayModel,
  resetRuntimeModeForTests,
  bootstrap,
};

if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__CINEFRAME_SKIP_AUTO_BOOTSTRAP__) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
}
