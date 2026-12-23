/**
 * 绘幕 (CineFrame) v2.0 持久化 <dialog> 工作台外壳与五页签协调器
 * 架构：单次建壳 + 五独立 [role="tabpanel"] + AbortController 零重复绑定 + Top-Layer 内联轻提示
 */
import { svgIcon } from './icons.js?v=2.1.6';
import { OVERLAY_SHADOW_CSS } from './styles.js?v=2.1.6';
import {
  NAI_SIZE_PRESETS,
  applyAtomicTheme,
  escapeHtml,
  resetDialogLightDismiss,
  resolveEffectiveTheme,
  showModalWithGuard,
  wireLightDismissFallback,
  wireRovingTabs,
} from './shared.js?v=2.1.6';
import { createDirectorTab } from './tabs/tab-director.js?v=2.1.6';
import { createWorldbookTab } from './tabs/tab-worldbook.js?v=2.1.6';
import { createStylesTab } from './tabs/tab-styles.js?v=2.1.6';
import { createChannelsTab } from './tabs/tab-channels.js?v=2.1.6';
import { createGalleryTab } from './tabs/tab-gallery.js?v=2.1.6';

const NONE_CHAIN = Object.freeze({
  id: 'none', name: '不使用画师串', positive_prefix: '', positive_suffix: '', negative: '',
  style_summary: '当前未启用画师串，生图时仅使用分镜画面标签与基础防崩坏负面词。', aliases: [],
});
const THEME_CYCLE = ['auto', 'light', 'dark'];
const THEME_META = {
  auto: { label: '跟随', nextLabel: '浅色' },
  light: { label: '浅色', nextLabel: '深色' },
  dark: { label: '深色', nextLabel: '跟随' },
};
const TOAST_ICONS = { ok: 'checkCircle', warn: 'alert', err: 'xCircle', info: 'info' };
const TOAST_AUTO_HIDE_MS = 2800;
const TOAST_RESUME_MS = 1200;

function downloadJsonFile(filename, dataObj) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(dataObj, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const splitCommaList = (raw) => String(raw || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);

function normalizeGenderChoice(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'female' || s === '1girl' || s === '女') return '女';
  if (s === 'male' || s === '1boy' || s === '男') return '男';
  if (s === 'other' || s === '其他') return '其他';
  return String(raw || '').trim() || '女';
}

function isEditableElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return !el.disabled && !el.readOnly;
  }
  return Boolean(el.isContentEditable);
}

/** 统一行内二次确认条，同时兼容 confirmAttr/cancelAttr 与 confirmAction/cancelAction/targetId */
function confirmBarHtml({
  message = '确认执行此操作？', confirmAttr = '', cancelAttr = '',
  confirmAction = '', cancelAction = '', targetId = '',
  confirmLabel = '确认删除', cancelLabel = '取消',
} = {}) {
  const hasTarget = targetId !== undefined && targetId !== null && String(targetId) !== '';
  const idAttrs = hasTarget ? ` data-id="${escapeHtml(targetId)}" data-target-id="${escapeHtml(targetId)}"` : '';
  const resolveAttrs = (rawAttr, action, fallback) => {
    if (rawAttr) {
      const t = String(rawAttr).trim();
      return `${t}${hasTarget && !t.includes('data-id=') ? idAttrs : ''}`;
    }
    if (action) {
      const act = escapeHtml(action);
      return `data-cf-act="${act}" data-cf-confirm-action="${act}"${idAttrs}`;
    }
    return `data-cf-confirm="${fallback}"${idAttrs}`;
  };
  return `<div class="cf-confirm-bar" role="group" aria-label="操作确认"><span class="cf-confirm-msg">${svgIcon('alert', { size: 14 })}<span>${escapeHtml(message)}</span></span><div class="cf-cluster"><button type="button" class="cf-btn cf-btn--sm" ${resolveAttrs(cancelAttr, cancelAction, 'cancel')}>${escapeHtml(cancelLabel)}</button><button type="button" class="cf-btn cf-btn--sm cf-btn--danger" ${resolveAttrs(confirmAttr, confirmAction, 'ok')}>${escapeHtml(confirmLabel)}</button></div></div>`;
}

export function createWorkbenchManager(deps) {
  const { getState, getPrefs, savePrefs, getServerConfig, saveServerConfig, onThemeChanged, showToast: fallbackShowToast } = deps;

  let overlayHost = null;
  let shadow = null;
  let dialog = null;
  let activeTab = 'director';
  let openNotice = '';
  let toastTimer = null;
  let toastPaused = false;
  let isImeComposing = false;
  let pendingBackgroundRender = false;

  const tabAbortCtrls = new Map();
  const dirtyTabs = new Set();
  const tabScrollMemory = { director: 0, worldbook: 0, styles: 0, channels: 0, gallery: 0 };
  const openDetailsSet = new Set();
  const sharedCache = { comfyInspectStatus: null };
  const currentThemeAttr = () => resolveEffectiveTheme(getPrefs()?.themeMode || 'auto');

  function abortTabListeners(tabId) {
    if (!tabId) return;
    const ctrl = tabAbortCtrls.get(tabId);
    if (ctrl) {
      ctrl.abort();
      tabAbortCtrls.delete(tabId);
    }
  }

  function sampleActiveScroll() {
    if (!dialog?.open || !activeTab) return;
    const scrollEl = dialog.querySelector('.cf-wb-scroll');
    if (scrollEl) tabScrollMemory[activeTab] = scrollEl.scrollTop;
  }

  function requestDialogClose() {
    if (!dialog?.open) return;
    sampleActiveScroll();
    dialog.close();
  }

  function announce(msg) {
    const region = dialog?.querySelector('[data-cf-live]');
    if (!region) return;
    region.textContent = '';
    requestAnimationFrame(() => { region.textContent = String(msg || ''); });
  }

  function clearInlineToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    toastPaused = false;
    const el = dialog?.querySelector('[data-cf-toast]');
    if (!el) return;
    el.className = 'cf-inline-toast';
    el.hidden = true;
    el.replaceChildren();
  }

  function scheduleToastHide(delayMs = TOAST_AUTO_HIDE_MS) {
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastTimer = null; if (!toastPaused) clearInlineToast(); }, delayMs);
  }

  function showWorkbenchToast(message, kind = 'info') {
    const text = String(message || '').trim();
    if (!text) return;
    announce(text);
    const toastEl = dialog?.open ? dialog.querySelector('[data-cf-toast]') : null;
    if (!toastEl) { fallbackShowToast?.(text, kind); return; }
    const normKind = kind === 'ok' || kind === 'warn' || kind === 'err' ? kind : 'info';
    toastEl.className = `cf-inline-toast${normKind !== 'info' ? ` is-${normKind}` : ''}`;
    toastEl.innerHTML = `${svgIcon(TOAST_ICONS[normKind] || 'info', { size: 14 })}<span>${escapeHtml(text)}</span>`;
    toastEl.hidden = false;
    toastPaused = false;
    scheduleToastHide(TOAST_AUTO_HIDE_MS);
  }

  const getActiveEngine = () => (getPrefs()?.engineOverride || getServerConfig()?.activeEngine || 'nai');
  const getUserChains = () => (Array.isArray(getServerConfig()?.chains) ? getServerConfig().chains : []);
  const getAllChains = () => [NONE_CHAIN, ...getUserChains()];

  function setActiveEngine(engine) {
    const next = engine === 'comfyui' ? 'comfyui' : 'nai';
    const prefs = getPrefs();
    const srv = getServerConfig();
    if (prefs && typeof prefs === 'object') prefs.engineOverride = next;
    if (srv && typeof srv === 'object') srv.activeEngine = next;
    savePrefs?.();
    const ret = saveServerConfig?.({ activeEngine: next });
    syncHeader();
    return ret;
  }

  function getActiveChain() {
    const prefs = getPrefs() || {};
    const srv = getServerConfig() || {};
    const all = getAllChains();
    const id = prefs.chainOverride !== undefined && prefs.chainOverride !== '' ? prefs.chainOverride : (srv.activeChainId || all[1]?.id || 'none');
    return all.find((c) => c.id === id) || all[0] || NONE_CHAIN;
  }

  function resolveSlotLabel(slotKey) {
    const srv = getServerConfig() || {};
    const slots = srv.llm?.slots || {};
    const profileId = slots[slotKey] || (slotKey === 'writer' ? slots.step1 : '') || 'tavern_host';
    if (profileId === 'tavern_host') return '酒馆主接口';
    const found = (srv.llm?.profiles || []).find((p) => p.id === profileId);
    return found ? `${found.name}` : '酒馆主接口';
  }

  function getWriterPresetsAll() {
    const st = getState() || {};
    const srv = getServerConfig() || {};
    const builtins = Array.isArray(st.builtinWriterPresets) && st.builtinWriterPresets.length
      ? st.builtinWriterPresets.map((p) => ({ ...p, builtin: true }))
      : [{ id: 'builtin_writer_standard', name: '标准精炼建书 (默认)', description: '通用绘幕世界书 AI 书写默认模板', systemPrompt: st.defaultPrompts?.writer || '', builtin: true }];
    const customs = Array.isArray(srv.writerPresets) ? srv.writerPresets.filter((p) => p && p.id).map((p) => ({ ...p, builtin: false })) : [];
    return [...builtins, ...customs];
  }

  function getActiveWriterPreset() {
    const all = getWriterPresetsAll();
    const id = getServerConfig()?.activeWriterPresetId || all[0]?.id || '';
    return all.find((p) => p.id === id) || all[0] || null;
  }

  function resolveSizeLabel() {
    const prefs = getPrefs() || {};
    const mode = prefs.sizeMode || prefs.resolutionMode || 'auto';
    if (mode === 'custom') return `${prefs.customWidth || 832}×${prefs.customHeight || 1216}`;
    return NAI_SIZE_PRESETS.find((s) => s.value === mode)?.label || mode;
  }

  const uiCtx = {
    deps, getState, getPrefs, savePrefs, getServerConfig, saveServerConfig,
    showToast: showWorkbenchToast, announce,
    render: (arg1, arg2) => {
      let targetTabId = '';
      let opts = {};
      if (typeof arg1 === 'string') {
        targetTabId = normalizeTabId(arg1);
        opts = (arg2 && typeof arg2 === 'object') ? arg2 : {};
      } else if (arg1 && typeof arg1 === 'object') {
        opts = arg1;
        targetTabId = normalizeTabId(arg1.tabId || arg1.targetTab || '');
      }
      if (targetTabId && targetTabId !== activeTab) {
        dirtyTabs.add(targetTabId);
        syncHeader();
        return;
      }
      syncHeaderAndTabs();
      renderPanel(opts);
    },
    syncHeader: () => syncHeader(),
    switchTab: (tabId, opts) => switchTab(tabId, opts),
    close: () => requestDialogClose(),
    closeDialog: () => requestDialogClose(),
    getDialog: () => dialog,
    openDetailsSet, sharedCache, NONE_CHAIN,
    getActiveEngine, setActiveEngine, getUserChains, getAllChains, getActiveChain,
    resolveSlotLabel, getWriterPresetsAll, getActiveWriterPreset, resolveSizeLabel,
    downloadJsonFile, splitCommaList, normalizeGenderChoice, confirmBarHtml,
  };

  const tabs = [
    createDirectorTab(uiCtx), createWorldbookTab(uiCtx), createStylesTab(uiCtx),
    createChannelsTab(uiCtx), createGalleryTab(uiCtx),
  ].filter(Boolean);
  const tabMap = new Map(tabs.map((t) => [t.id, t]));
  const normalizeTabId = (rawId) => {
    const id = rawId === 'characters' ? 'worldbook' : rawId;
    return id && tabMap.has(id) ? id : '';
  };

  function leaveTabSafely(tabId) {
    if (dialog?.open) {
      const scrollEl = dialog.querySelector('.cf-wb-scroll');
      if (scrollEl) tabScrollMemory[tabId] = scrollEl.scrollTop;
    }
    try {
      tabMap.get(tabId)?.beforeLeave?.();
    } catch (err) {
      console.error('[CineFrame] tab beforeLeave error:', err);
    }
  }

  function scheduleFlushPendingBackgroundRender() {
    if (!pendingBackgroundRender) return;
    setTimeout(() => {
      if (!pendingBackgroundRender || !dialog?.open) return;
      const activeEl = shadow?.activeElement || dialog.getRootNode?.()?.activeElement || null;
      if (isImeComposing || isEditableElement(activeEl)) return;
      pendingBackgroundRender = false;
      syncHeaderAndTabs();
      renderPanel({ background: true });
    }, 0);
  }

  function ensureDialog() {
    if (!shadow || !overlayHost?.isConnected) {
      overlayHost = document.createElement('div');
      overlayHost.id = 'cf-workbench-overlay-host';
      overlayHost.setAttribute('data-theme', currentThemeAttr());
      shadow = overlayHost.attachShadow({ mode: 'open' });
      const styleEl = document.createElement('style');
      styleEl.textContent = OVERLAY_SHADOW_CSS;
      shadow.appendChild(styleEl);
      document.body.appendChild(overlayHost);
    } else {
      applyAtomicTheme(currentThemeAttr(), [overlayHost]);
    }

    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'cf-dialog';
      dialog.setAttribute('aria-labelledby', 'cf-wb-title');
      wireLightDismissFallback(dialog);

      dialog.addEventListener('close', () => {
        leaveTabSafely(activeTab);
        abortTabListeners(activeTab);
        isImeComposing = false;
        pendingBackgroundRender = false;
        dialog.returnValue = '';
        openNotice = '';
        clearInlineToast();
        resetDialogLightDismiss(dialog);
      });

      dialog.addEventListener('compositionstart', () => {
        isImeComposing = true;
      });
      dialog.addEventListener('compositionend', () => {
        isImeComposing = false;
        scheduleFlushPendingBackgroundRender();
      });
      dialog.addEventListener('focusout', () => {
        scheduleFlushPendingBackgroundRender();
      });

      dialog.addEventListener('toggle', (e) => {
        const menu = e.target;
        if (!menu?.matches?.('details.cf-menu')) return;
        if (!menu.open) {
          menu.classList.remove('is-align-start');
          return;
        }
        const dlgRect = dialog.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const popW = Math.max(176, Math.ceil(menu.querySelector('.cf-menu-pop')?.getBoundingClientRect?.().width || 0));
        menu.classList.toggle('is-align-start', menuRect.right - popW < dlgRect.left + 8);
      }, { capture: true });

      dialog.innerHTML = `
        <header class="cf-wb-head">
          <div class="cf-wb-brand">
            <span class="cf-wb-logo">${svgIcon('brush', { size: 15 })}</span>
            <h1 id="cf-wb-title" class="cf-wb-title">绘幕 <span class="cf-wb-brand-en">CineFrame</span></h1>
            <div class="cf-cluster" data-cf-wb-status></div>
          </div>
          <div class="cf-wb-head-acts">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb="check-update" aria-label="检查绘幕版本更新"></button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-wb="cycle-theme" aria-label="切换界面明暗主题"></button>
            <button type="button" class="cf-icon-btn" data-cf-wb="close" aria-label="关闭工作台" autofocus>
              ${svgIcon('close', { size: 15 })}
            </button>
          </div>
        </header>

        <div class="cf-tablist" role="tablist" aria-label="绘幕工作台功能页签">
          ${tabs.map((t) => {
            const sel = t.id === activeTab;
            return `<button type="button" class="cf-tab" id="cf-tab-${escapeHtml(t.id)}" role="tab" aria-selected="${sel ? 'true' : 'false'}" tabindex="${sel ? '0' : '-1'}" data-cf-tab="${escapeHtml(t.id)}">${svgIcon(t.icon, { size: 14 })}<span>${escapeHtml(t.label)}</span></button>`;
          }).join('')}
        </div>

        <div class="cf-inline-toast" data-cf-toast hidden></div>

        <div class="cf-wb-scroll">
          <div data-cf-update-banner-slot></div>
          <div data-cf-notice-slot></div>
          ${tabs.map((t) => `<section class="cf-tabpanel" role="tabpanel" id="cf-panel-${escapeHtml(t.id)}" aria-labelledby="cf-tab-${escapeHtml(t.id)}" data-cf-panel="${escapeHtml(t.id)}"${t.id === activeTab ? '' : ' hidden'}></section>`).join('')}
        </div>

        <div class="cf-sr-only" role="status" aria-live="polite" data-cf-live></div>
      `;

      dialog.querySelector('.cf-wb-scroll')?.addEventListener('scroll', (e) => {
        if (dialog.open && activeTab) {
          tabScrollMemory[activeTab] = e.currentTarget.scrollTop;
        }
      }, { passive: true });

      dialog.querySelector('[data-cf-wb="close"]')?.addEventListener('click', () => {
        requestDialogClose();
      });

      dialog.querySelector('[data-cf-wb="check-update"]')?.addEventListener('click', () => {
        deps.onCheckUpdate?.();
      });

      dialog.querySelector('[data-cf-wb="cycle-theme"]')?.addEventListener('click', () => {
        const prefs = getPrefs();
        const cur = THEME_CYCLE.includes(prefs.themeMode) ? prefs.themeMode : 'auto';
        prefs.themeMode = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
        savePrefs?.();
        onThemeChanged?.();
        if (overlayHost) applyAtomicTheme(currentThemeAttr(), [overlayHost]);
        syncHeader();
      });

      const toastEl = dialog.querySelector('[data-cf-toast]');
      if (toastEl) {
        const pauseToast = () => {
          toastPaused = true;
          if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
        };
        const resumeToast = () => {
          toastPaused = false;
          if (!toastEl.hidden) scheduleToastHide(TOAST_RESUME_MS);
        };
        toastEl.addEventListener('mouseenter', pauseToast);
        toastEl.addEventListener('focusin', pauseToast);
        toastEl.addEventListener('mouseleave', resumeToast);
        toastEl.addEventListener('focusout', resumeToast);
        toastEl.addEventListener('click', clearInlineToast);
      }

      wireRovingTabs(dialog.querySelector('[role="tablist"]'), (tabEl) => {
        const nextTab = tabEl.dataset.cfTab;
        if (nextTab && nextTab !== activeTab) switchTab(nextTab, { focusTab: false });
      });

      shadow.appendChild(dialog);
    } else if (!dialog.isConnected) {
      if (dialog.open) {
        try { dialog.close(); } catch { /* ignore */ }
      }
      shadow.appendChild(dialog);
    }

    return dialog;
  }

  function syncHeader() {
    if (!dialog) return;
    const prefs = getPrefs() || {};
    const srv = getServerConfig() || {};
    const st = getState() || {};

    const updateBtn = dialog.querySelector('[data-cf-wb="check-update"]');
    if (updateBtn) {
      const upd = st.updateInfo;
      const hasUpdate = Boolean(upd?.hasUpdate);
      const verLabel = upd?.targetVersionLabel || (upd?.remoteVersion ? `v${String(upd.remoteVersion).replace(/^v/i, '')}` : '新版本');
      if (hasUpdate) {
        updateBtn.className = 'cf-btn cf-btn--sm cf-btn--soft';
        updateBtn.innerHTML = `${svgIcon('sparkles', { size: 13 })}<span>发现新版本 ${escapeHtml(verLabel)}</span>`;
        updateBtn.setAttribute('aria-label', `发现新版本 ${verLabel}，点击查看更新内容`);
        updateBtn.setAttribute('title', `发现绘幕新版本 ${verLabel}`);
      } else {
        updateBtn.className = 'cf-btn cf-btn--sm cf-btn--ghost';
        updateBtn.innerHTML = `${svgIcon('refresh', { size: 13 })}<span>检查更新</span>`;
        updateBtn.setAttribute('aria-label', '检查绘幕版本更新');
        updateBtn.setAttribute('title', '检查绘幕版本更新');
      }
    }

    const mode = THEME_CYCLE.includes(prefs.themeMode) ? prefs.themeMode : 'auto';
    const meta = THEME_META[mode];
    const themeIcon = mode === 'light' ? 'sun' : mode === 'dark' ? 'moon' : (currentThemeAttr() === 'dark' ? 'moon' : 'sun');
    const themeBtn = dialog.querySelector('[data-cf-wb="cycle-theme"]');
    if (themeBtn) {
      themeBtn.innerHTML = `${svgIcon(themeIcon, { size: 13 })}<span>${meta.label}</span>`;
      themeBtn.setAttribute('aria-label', `当前主题：${meta.label}，点击切换至${meta.nextLabel}`);
      themeBtn.setAttribute('title', `切换主题（当前：${meta.label}）`);
    }

    const statusSlot = dialog.querySelector('[data-cf-wb-status]');
    if (statusSlot) {
      const engine = getActiveEngine();
      const nai = srv.nai || {};
      const comfy = srv.comfyui || {};
      const engineReady = engine === 'comfyui'
        ? Boolean(comfy.baseUrl)
        : Boolean(nai.apiKey || (Array.isArray(nai.keys) && nai.keys.length));
      const activeWb = st.activeWorldbook;
      const wbBound = Boolean(activeWb && activeWb.id);
      const wbName = wbBound ? String(activeWb.name || '世界书').trim() : '原卡直出';
      const wbShort = wbName.length > 14 ? `${wbName.slice(0, 14)}…` : wbName;

      statusSlot.innerHTML = `
        <span class="cf-badge">
          <span class="cf-dot ${engineReady ? 'is-ok' : 'is-warn'}" aria-hidden="true"></span>
          <span>${engine === 'comfyui' ? 'ComfyUI' : 'NovelAI'}</span>
        </span>
        <span class="cf-badge cf-wb-sub-badge ${wbBound ? 'cf-badge--accent' : ''}" title="${escapeHtml(wbName)}">
          <span class="cf-dot ${wbBound ? 'is-accent' : 'is-muted'}" aria-hidden="true"></span>
          <span>${escapeHtml(wbShort)}</span>
        </span>
      `;
    }
  }

  function syncNoticeSlot() {
    const noticeSlot = dialog?.querySelector('[data-cf-notice-slot]');
    if (!noticeSlot || noticeSlot.dataset.cfNoticeVal === openNotice) return;
    noticeSlot.dataset.cfNoticeVal = openNotice;
    if (!openNotice) {
      noticeSlot.replaceChildren();
      return;
    }
    noticeSlot.innerHTML = `
      <div class="cf-banner is-warn" role="status">
        <div class="cf-inline">${svgIcon('alert', { size: 14 })}<span>${escapeHtml(openNotice)}</span></div>
        <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb="dismiss-notice" aria-label="关闭提示">
          ${svgIcon('close', { size: 13 })}
        </button>
      </div>
    `;
    noticeSlot.querySelector('[data-cf-wb="dismiss-notice"]')?.addEventListener('click', () => {
      openNotice = '';
      syncNoticeSlot();
    });
  }

  function syncUpdateBannerSlot() {
    const slot = dialog?.querySelector('[data-cf-update-banner-slot]');
    if (!slot) return;
    const st = getState() || {};
    const prefs = getPrefs() || {};
    const upd = st.updateInfo;
    const hasUpdate = Boolean(upd?.hasUpdate);
    const targetId = String(upd?.targetVersionId || upd?.remoteVersion || upd?.gitInfo?.currentCommitHash || '');
    const dismissed = Boolean(st.updateBannerDismissed) || (targetId && prefs.dismissedUpdateVersion === targetId);
    const sig = hasUpdate && !dismissed ? `${targetId}:${upd?.targetVersionLabel || ''}` : '';
    if (slot.dataset.cfUpdSig === sig) return;
    slot.dataset.cfUpdSig = sig;
    if (!sig) {
      slot.replaceChildren();
      return;
    }
    const verLabel = upd?.targetVersionLabel || (upd?.remoteVersion ? `v${String(upd.remoteVersion).replace(/^v/i, '')}` : '最新版本');
    slot.innerHTML = `
      <div class="cf-banner is-accent" role="status">
        <div class="cf-inline">${svgIcon('sparkles', { size: 14 })}<span>绘幕发现新版本 <strong>${escapeHtml(verLabel)}</strong>，支持一键热更。</span></div>
        <div class="cf-cluster">
          <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-wb="open-update-modal">查看更新并升级</button>
          <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-wb="dismiss-update-banner" aria-label="暂时收起更新提示">
            ${svgIcon('close', { size: 13 })}
          </button>
        </div>
      </div>
    `;
    slot.querySelector('[data-cf-wb="open-update-modal"]')?.addEventListener('click', () => {
      deps.onOpenUpdateModal?.(upd);
    });
    slot.querySelector('[data-cf-wb="dismiss-update-banner"]')?.addEventListener('click', () => {
      st.updateBannerDismissed = true;
      syncUpdateBannerSlot();
    });
  }

  function syncHeaderAndTabs() {
    if (!dialog) return;
    syncHeader();
    syncUpdateBannerSlot();
    dialog.querySelectorAll('[role="tab"]').forEach((t) => {
      const sel = t.dataset.cfTab === activeTab;
      t.setAttribute('aria-selected', sel ? 'true' : 'false');
      t.tabIndex = sel ? 0 : -1;
    });
    dialog.querySelectorAll('[role="tabpanel"]').forEach((panel) => {
      panel.hidden = panel.dataset.cfPanel !== activeTab;
    });
    syncNoticeSlot();
  }

  function wireDetailsMemory(scopeEl, signal) {
    scopeEl.querySelectorAll('details[data-cf-det-id]').forEach((det) => {
      const id = det.dataset.cfDetId;
      if (!id) return;
      if (openDetailsSet.has(id) && !det.open) det.open = true;
      det.addEventListener('toggle', () => {
        if (det.open) openDetailsSet.add(id);
        else openDetailsSet.delete(id);
      }, { signal });
    });
  }

  function renderPanel(opts = {}) {
    if (!dialog) return;
    const { restoreTargetScroll, background } = opts || {};
    if (background === true) {
      const activeEl = shadow?.activeElement || dialog.getRootNode?.()?.activeElement || null;
      if (isImeComposing || isEditableElement(activeEl)) {
        pendingBackgroundRender = true;
        return;
      }
    }
    pendingBackgroundRender = false;

    const scrollEl = dialog.querySelector('.cf-wb-scroll');
    const panelEl = dialog.querySelector(`[data-cf-panel="${activeTab}"]`);
    const tabCtrl = tabMap.get(activeTab);
    if (!scrollEl || !panelEl || !tabCtrl) return;

    const prevTop = restoreTargetScroll !== undefined
      ? restoreTargetScroll
      : (dialog.open ? scrollEl.scrollTop : (tabScrollMemory[activeTab] || 0));
    dirtyTabs.delete(activeTab);
    abortTabListeners(activeTab);
    const nextCtrl = new AbortController();
    tabAbortCtrls.set(activeTab, nextCtrl);
    const { signal } = nextCtrl;

    const freshBody = document.createElement('div');
    freshBody.className = 'cf-tab-body';
    freshBody.innerHTML = tabCtrl.render() || '';
    panelEl.replaceChildren(freshBody);

    wireDetailsMemory(freshBody, signal);
    tabCtrl.wire?.(freshBody, { signal });

    if (dialog.open) {
      scrollEl.scrollTop = prevTop;
      tabScrollMemory[activeTab] = prevTop;
    }
  }

  function switchTab(nextTab, opts = {}) {
    const normalized = normalizeTabId(nextTab);
    if (!normalized) return;
    if (!dialog) {
      activeTab = normalized;
      return;
    }
    if (normalized === activeTab) {
      if (opts?.notice) {
        openNotice = String(opts.notice);
        syncNoticeSlot();
      }
      if (opts?.forceRender || dirtyTabs.has(normalized)) {
        syncHeaderAndTabs();
        renderPanel();
      }
      return;
    }

    leaveTabSafely(activeTab);
    abortTabListeners(activeTab);
    isImeComposing = false;
    pendingBackgroundRender = false;
    openNotice = opts?.notice ? String(opts.notice) : '';
    activeTab = normalized;
    syncHeaderAndTabs();
    renderPanel({ restoreTargetScroll: tabScrollMemory[normalized] || 0 });

    const tabBtn = dialog.querySelector(`#cf-tab-${activeTab}`);
    tabBtn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (opts?.focusTab !== false) tabBtn?.focus();
    tabMap.get(activeTab)?.onEnter?.(opts);
  }

  function open(tabId = '', opts = {}) {
    const prevTab = activeTab;
    const normalized = normalizeTabId(tabId);
    if (dialog?.open && normalized && normalized !== prevTab) {
      leaveTabSafely(prevTab);
      abortTabListeners(prevTab);
    }
    if (normalized) activeTab = normalized;
    openNotice = opts?.notice ? String(opts.notice) : '';

    const dlg = ensureDialog();
    const targetTop = prevTab !== activeTab
      ? (tabScrollMemory[activeTab] || 0)
      : (dlg.open ? (dlg.querySelector('.cf-wb-scroll')?.scrollTop ?? (tabScrollMemory[activeTab] || 0)) : (tabScrollMemory[activeTab] || 0));

    syncHeaderAndTabs();
    renderPanel({ restoreTargetScroll: targetTop });
    if (!dlg.open) showModalWithGuard(dlg, shadow);

    const scrollEl = dlg.querySelector('.cf-wb-scroll');
    if (scrollEl) {
      scrollEl.scrollTop = targetTop;
      tabScrollMemory[activeTab] = targetTop;
      requestAnimationFrame(() => {
        if (dlg.open && scrollEl.isConnected) {
          scrollEl.scrollTop = targetTop;
        }
      });
    }

    dlg.querySelector(`#cf-tab-${activeTab}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    tabMap.get(activeTab)?.onEnter?.(opts);
  }

  return {
    open,
    isOpen: () => Boolean(dialog?.open),
    showToast: showWorkbenchToast,
    renderIfOpen: () => {
      if (dialog?.open) {
        syncHeaderAndTabs();
        renderPanel({ background: true });
      }
    },
    close: () => requestDialogClose(),
    getOverlayHost: () => overlayHost,
    syncTheme: () => {
      if (overlayHost) applyAtomicTheme(currentThemeAttr(), [overlayHost]);
      if (dialog) syncHeader();
    },
    syncUpdateStatus: () => {
      if (!dialog) return;
      syncHeader();
      syncUpdateBannerSlot();
    },
  };
}
