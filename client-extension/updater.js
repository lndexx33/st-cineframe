/**
 * 绘幕 (CineFrame) 酒馆内版本检查、更新日志展示与一键热更/免输网址重装控制器
 */
import { svgIcon } from './icons.js?v=2.1.7';
import { OVERLAY_SHADOW_CSS } from './styles.js?v=2.1.7';
import {
  CLIENT_VERSION,
  applyAtomicTheme,
  compareSemver,
  escapeHtml,
  getCtx,
  parseSemver,
  resetDialogLightDismiss,
  resolveEffectiveTheme,
  showModalWithGuard,
  wireLightDismissFallback,
} from './shared.js?v=2.1.7';

export { compareSemver };

export const EXTENSION_SHORT_NAME = 'st-cineframe';
export const EXTENSION_FULL_NAME = 'third-party/st-cineframe';
export const GITHUB_REPO_URL = 'https://github.com/lndexx33/st-cineframe';
export const REMOTE_FETCH_TIMEOUT_MS = 4500;
export const UPDATE_FROM_VERSION_KEY = 'cf_updated_from_version';
export const UPDATE_NOTIFIED_SESSION_KEY = 'cf_update_notified_ver';

export const REMOTE_MANIFEST_URLS = Object.freeze([
  'https://raw.githubusercontent.com/lndexx33/st-cineframe/main/manifest.json',
  'https://cdn.jsdelivr.net/gh/lndexx33/st-cineframe@main/manifest.json',
]);

export const REMOTE_CHANGELOG_URLS = Object.freeze([
  'https://raw.githubusercontent.com/lndexx33/st-cineframe/main/CHANGELOG.md',
  'https://cdn.jsdelivr.net/gh/lndexx33/st-cineframe@main/CHANGELOG.md',
]);

export function getStRequestHeaders(ctx = getCtx()) {
  const reqHeaders = ctx?.getRequestHeaders?.();
  if (reqHeaders && typeof reqHeaders === 'object' && Object.keys(reqHeaders).length > 0) {
    return {
      'Content-Type': 'application/json',
      ...reqHeaders,
    };
  }
  return { 'Content-Type': 'application/json' };
}

async function fetchWithTimeout(url, init = {}, timeoutMs = REMOTE_FETCH_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch 不可用');
  }
  const ms = Math.max(100, Number(timeoutMs) || REMOTE_FETCH_TIMEOUT_MS);
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
  try {
    return await fetchImpl(url, {
      ...init,
      ...(ctrl && !init.signal ? { signal: ctrl.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function discoverExtensionInstallType({
  fetchImpl = globalThis.fetch,
  ctx = getCtx(),
  timeoutMs = 5000,
} = {}) {
  try {
    const res = await fetchWithTimeout(
      '/api/extensions/discover',
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: getStRequestHeaders(ctx),
      },
      timeoutMs,
      fetchImpl,
    );
    if (!res.ok) {
      return { installed: false, isGlobal: false, entry: null };
    }
    const data = await res.json().catch(() => null);
    const list = Array.isArray(data)
      ? data
      : (Array.isArray(data?.extensions) ? data.extensions : []);
    const entry = list.find((x) => x && (x.name === EXTENSION_FULL_NAME || x.name === EXTENSION_SHORT_NAME)) || null;
    return {
      installed: Boolean(entry),
      isGlobal: entry?.type === 'global',
      entry,
    };
  } catch {
    return { installed: false, isGlobal: false, entry: null };
  }
}

export async function fetchWithDualSource(
  urls,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = REMOTE_FETCH_TIMEOUT_MS,
    responseType = 'json',
  } = {},
) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
  let lastError = null;
  for (const url of list) {
    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: 'GET',
          cache: 'no-store',
        },
        timeoutMs,
        fetchImpl,
      );
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} (${url})`);
        continue;
      }
      const text = await res.text();
      if (responseType === 'text') {
        if (!text || !text.trim()) {
          lastError = new Error(`响应内容为空 (${url})`);
          continue;
        }
        return { ok: true, url, data: text };
      }
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') {
        lastError = new Error(`JSON 格式无效 (${url})`);
        continue;
      }
      return { ok: true, url, data: parsed };
    } catch (err) {
      lastError = err;
    }
  }
  return {
    ok: false,
    url: '',
    data: null,
    error: lastError?.message || '远端资源拉取失败',
  };
}

export function parseChangelogAboveVersion(markdownText, currentVersion = CLIENT_VERSION, { includeEqual = false } = {}) {
  const raw = String(markdownText || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];

  const sections = [];
  let currentSec = null;

  for (const line of raw.split('\n')) {
    const headMatch = line.match(/^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+(.*))?$/);
    if (headMatch) {
      if (currentSec) sections.push(currentSec);
      const version = headMatch[1].trim();
      const rawMeta = String(headMatch[2] || '').trim().replace(/^[(\[]|[)\]]$/g, '').trim();
      currentSec = {
        version,
        heading: `v${version}`,
        date: rawMeta,
        items: [],
      };
      continue;
    }
    if (!currentSec) continue;

    const trimmed = line.trim();
    if (!trimmed) continue;

    const subMatch = trimmed.match(/^###\s+(.+)$/);
    if (subMatch) {
      currentSec.items.push({ type: 'subhead', text: subMatch[1].trim() });
      continue;
    }

    const bulletMatch = trimmed.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      currentSec.items.push({ type: 'item', text: bulletMatch[1].trim() });
      continue;
    }

    if (!trimmed.startsWith('#')) {
      currentSec.items.push({ type: 'item', text: trimmed });
    }
  }
  if (currentSec) sections.push(currentSec);

  const higher = sections.filter((sec) => parseSemver(sec.version) && compareSemver(sec.version, currentVersion) > 0);
  if (higher.length > 0) return higher;
  if (includeEqual) {
    return sections.filter((sec) => parseSemver(sec.version) && compareSemver(sec.version, currentVersion) === 0);
  }
  return [];
}

export function formatUpdateVersionLabel(updateInfo) {
  if (!updateInfo) return '';
  if (updateInfo.remoteVersion) {
    const ver = String(updateInfo.remoteVersion).replace(/^v/i, '');
    return `v${ver}`;
  }
  if (updateInfo.targetVersionLabel) return String(updateInfo.targetVersionLabel);
  if (updateInfo.gitInfo?.currentCommitHash) {
    return `最新提交 (${String(updateInfo.gitInfo.currentCommitHash).slice(0, 7)})`;
  }
  return '最新版本';
}

export async function checkCineFrameUpdate({
  manual = false,
  currentVersion = CLIENT_VERSION,
  fetchImpl = globalThis.fetch,
  ctx = getCtx(),
  includeChangelog = undefined,
} = {}) {
  if (!manual && (typeof window === 'undefined' || window.__CINEFRAME_SKIP_AUTO_BOOTSTRAP__)) {
    return {
      skipped: true,
      reason: 'skip_auto_bootstrap',
      hasUpdate: false,
      currentVersion,
      remoteVersion: '',
      targetVersionId: '',
      targetVersionLabel: '',
      updateKind: 'skipped',
      isGlobal: false,
      installed: false,
      gitInfo: {
        ok: false,
        isUpToDate: null,
        currentCommitHash: '',
        currentBranchName: '',
        remoteUrl: '',
        hasGitRepo: false,
      },
      changelogSections: [],
      changelogFetched: false,
    };
  }

  const installInfo = await discoverExtensionInstallType({ fetchImpl, ctx });
  const isGlobal = Boolean(installInfo.isGlobal);

  // 通道 A：酒馆后端 Git 版本检测（严禁传 third-party/ 前缀，避免 sanitize-filename 剥斜杠 404）
  let gitInfo = {
    ok: false,
    isUpToDate: null,
    currentCommitHash: '',
    currentBranchName: '',
    remoteUrl: '',
    hasGitRepo: false,
  };
  try {
    const verRes = await fetchWithTimeout(
      '/api/extensions/version',
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: getStRequestHeaders(ctx),
        body: JSON.stringify({
          extensionName: EXTENSION_SHORT_NAME,
          global: isGlobal,
        }),
      },
      5500,
      fetchImpl,
    );
    if (verRes.ok) {
      const verData = await verRes.json().catch(() => null);
      if (verData && typeof verData === 'object') {
        const currentCommitHash = String(verData.currentCommitHash || '').trim();
        const currentBranchName = String(verData.currentBranchName || '').trim();
        const remoteUrl = String(verData.remoteUrl || '').trim();
        gitInfo = {
          ok: true,
          isUpToDate: typeof verData.isUpToDate === 'boolean' ? verData.isUpToDate : null,
          currentCommitHash,
          currentBranchName,
          remoteUrl,
          hasGitRepo: Boolean(currentCommitHash || remoteUrl),
        };
      }
    }
  } catch {
    /* ignore backend git check failures */
  }

  // 通道 B：远端 manifest.json 双源国内加速兜底
  const manifestRes = await fetchWithDualSource(REMOTE_MANIFEST_URLS, {
    fetchImpl,
    timeoutMs: REMOTE_FETCH_TIMEOUT_MS,
    responseType: 'json',
  });
  const remoteManifest = manifestRes.ok ? manifestRes.data : null;
  const remoteVersion = String(remoteManifest?.version || '').trim().replace(/^v/i, '');
  const hasValidRemote = Boolean(remoteVersion && parseSemver(remoteVersion));
  const cmp = hasValidRemote ? compareSemver(remoteVersion, currentVersion) : 0;

  let hasUpdate = false;
  let updateKind = 'up_to_date';
  if (hasValidRemote) {
    if (cmp > 0) {
      hasUpdate = true;
      updateKind = 'version';
    } else if (cmp < 0) {
      hasUpdate = false;
      updateKind = 'ahead';
    } else if (gitInfo.hasGitRepo && gitInfo.isUpToDate === false) {
      hasUpdate = true;
      updateKind = 'hotfix';
    } else {
      hasUpdate = false;
      updateKind = 'up_to_date';
    }
  } else if (gitInfo.hasGitRepo && gitInfo.isUpToDate === false) {
    hasUpdate = true;
    updateKind = 'git';
  } else {
    hasUpdate = false;
    updateKind = gitInfo.ok ? 'up_to_date' : 'unknown';
  }

  const targetVersionId = remoteVersion || gitInfo.currentCommitHash || '';
  const targetVersionLabel = remoteVersion
    ? `v${remoteVersion}`
    : (gitInfo.currentCommitHash ? `提交 ${gitInfo.currentCommitHash.slice(0, 7)}` : '最新版本');

  let changelogSections = [];
  let changelogFetched = false;
  let changelogSourceUrl = '';
  const shouldFetchChangelog = hasUpdate || includeChangelog === true;
  if (shouldFetchChangelog) {
    const clRes = await fetchWithDualSource(REMOTE_CHANGELOG_URLS, {
      fetchImpl,
      timeoutMs: REMOTE_FETCH_TIMEOUT_MS,
      responseType: 'text',
    });
    if (clRes.ok && clRes.data) {
      changelogFetched = true;
      changelogSourceUrl = clRes.url;
      changelogSections = parseChangelogAboveVersion(clRes.data, currentVersion, {
        includeEqual: updateKind === 'hotfix' || !hasUpdate,
      });
    }
  }

  return {
    skipped: false,
    checkedAt: Date.now(),
    hasUpdate,
    updateKind,
    isHotfixCommit: updateKind === 'hotfix',
    currentVersion,
    remoteVersion,
    remoteManifest,
    manifestSourceUrl: manifestRes.url || '',
    targetVersionId,
    targetVersionLabel,
    isGlobal,
    installed: installInfo.installed,
    gitInfo,
    changelogSections,
    changelogFetched,
    changelogSourceUrl,
  };
}

export async function performCineFrameUpdate({
  updateInfo = null,
  confirmReinstall = false,
  fetchImpl = globalThis.fetch,
  ctx = getCtx(),
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前运行环境缺少 fetch 支持，无法执行更新');
  }

  let info = updateInfo;
  if (!info || typeof info.isGlobal !== 'boolean' || !info.gitInfo) {
    const installInfo = await discoverExtensionInstallType({ fetchImpl, ctx });
    info = {
      ...(info || {}),
      isGlobal: typeof info?.isGlobal === 'boolean' ? info.isGlobal : installInfo.isGlobal,
      installed: typeof info?.installed === 'boolean' ? info.installed : installInfo.installed,
      gitInfo: info?.gitInfo || { hasGitRepo: true },
    };
  }

  const isGlobal = Boolean(info.isGlobal);
  const headers = getStRequestHeaders(ctx);

  if (!confirmReinstall) {
    if (info.gitInfo?.hasGitRepo === false) {
      return {
        ok: false,
        needsReinstallConfirm: true,
        isGlobal,
        reason: 'no_git_repo',
        message: '当前扩展目录未检测到 Git 仓库信息。',
      };
    }

    try {
      const res = await fetchImpl('/api/extensions/update', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({
          extensionName: EXTENSION_SHORT_NAME,
          global: isGlobal,
        }),
      });
      const text = await res.text().catch(() => '');
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      if (!res.ok || data?.ok === false || data?.error) {
        if (res.status === 403) {
          throw new Error(data?.error || data?.message || text || '当前账号无全局扩展更新权限，请使用酒馆管理员账号升级');
        }
        return {
          ok: false,
          needsReinstallConfirm: true,
          isGlobal,
          reason: 'git_update_failed',
          status: res.status,
          message: data?.error || data?.message || text || `Git 增量拉取失败 (HTTP ${res.status})`,
        };
      }
      return {
        ok: true,
        method: 'git_update',
        isGlobal,
        data,
      };
    } catch (err) {
      return {
        ok: false,
        needsReinstallConfirm: true,
        isGlobal,
        reason: 'git_update_error',
        message: err?.message || 'Git 增量拉取请求异常',
      };
    }
  }

  const delRes = await fetchImpl('/api/extensions/delete', {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify({
      extensionName: EXTENSION_SHORT_NAME,
      global: isGlobal,
    }),
  });
  if (!delRes.ok && delRes.status !== 404) {
    const errText = await delRes.text().catch(() => '');
    throw new Error(errText || `移除旧扩展目录失败 (HTTP ${delRes.status})`);
  }

  const installRes = await fetchImpl('/api/extensions/install', {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify({
      url: GITHUB_REPO_URL,
      global: isGlobal,
    }),
  });
  const instText = await installRes.text().catch(() => '');
  let instData = null;
  if (instText) {
    try {
      instData = JSON.parse(instText);
    } catch {
      instData = null;
    }
  }
  if (!installRes.ok || instData?.ok === false || instData?.error) {
    throw new Error(instData?.error || instData?.message || instText || `自动拉取最新版失败 (HTTP ${installRes.status})`);
  }

  return {
    ok: true,
    method: 'reinstall',
    isGlobal,
    data: instData,
  };
}

export function createUpdateModalController(deps = {}) {
  const {
    getPrefs,
    savePrefs,
    getUpdateInfo,
    setUpdateInfo,
    showToast,
    onBeforeReload,
    fetchImpl = globalThis.fetch,
    reloadFn = () => window.location?.reload?.(),
    reloadDelayMs = 1200,
  } = deps;

  let overlayHost = null;
  let shadow = null;
  let dialog = null;
  let isBusy = false;
  let needsReinstallConfirm = false;
  let statusMsg = '';
  let statusKind = 'info';
  let reloadTimer = null;

  const currentThemeAttr = () => resolveEffectiveTheme(getPrefs?.()?.themeMode || 'auto');

  function ensureDialog() {
    if (!shadow || !overlayHost?.isConnected) {
      overlayHost = document.createElement('div');
      overlayHost.id = 'cf-updater-overlay-host';
      overlayHost.setAttribute('data-theme', currentThemeAttr());
      shadow = overlayHost.attachShadow({ mode: 'open' });
      const styleEl = document.createElement('style');
      styleEl.textContent = OVERLAY_SHADOW_CSS;
      shadow.appendChild(styleEl);
      if (document.body) {
        document.body.appendChild(overlayHost);
      }
    } else {
      applyAtomicTheme(currentThemeAttr(), [overlayHost]);
    }

    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'cf-dialog cf-dialog--updater';
      dialog.setAttribute('aria-labelledby', 'cf-upd-title');
      wireLightDismissFallback(dialog);

      dialog.addEventListener('close', () => {
        dialog.returnValue = '';
        isBusy = false;
        needsReinstallConfirm = false;
        statusMsg = '';
        statusKind = 'info';
        if (reloadTimer) {
          clearTimeout(reloadTimer);
          reloadTimer = null;
        }
        resetDialogLightDismiss(dialog);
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

  function close() {
    if (dialog?.open) {
      dialog.close();
    }
  }

  function renderContent() {
    if (!dialog) return;
    const info = getUpdateInfo?.() || {};
    const curVer = String(info.currentVersion || CLIENT_VERSION).replace(/^v/i, '');
    const verLabel = formatUpdateVersionLabel(info) || `v${curVer}`;
    const hasUpdate = Boolean(info.hasUpdate);
    const sections = Array.isArray(info.changelogSections) ? info.changelogSections : [];

    let kindBadgeText = '版本检测';
    let kindBadgeCls = '';
    if (info.updateKind === 'hotfix') {
      kindBadgeText = '热修提交更新';
      kindBadgeCls = 'cf-badge--accent';
    } else if (info.updateKind === 'ahead') {
      kindBadgeText = '本地开发版本超前';
    } else if (hasUpdate) {
      kindBadgeText = info.gitInfo?.hasGitRepo === false ? '免输网址自动重装' : '发现可用更新';
      kindBadgeCls = 'cf-badge--accent';
    } else {
      kindBadgeText = '当前已是最新版';
    }

    const changelogHtml = sections.length > 0
      ? sections.map((sec) => {
          const dateBadge = sec.date ? `<span class="cf-meta">${escapeHtml(sec.date)}</span>` : '';
          const itemsHtml = (sec.items || []).map((it) => (
            it.type === 'subhead'
              ? `<li class="cf-upd-subhead">${escapeHtml(it.text)}</li>`
              : `<li>${escapeHtml(it.text)}</li>`
          )).join('');
          return `
            <section class="cf-upd-sec">
              <div class="cf-upd-sec-head">
                <h2 class="cf-upd-sec-title">${escapeHtml(sec.heading || `v${sec.version}`)}</h2>
                ${dateBadge}
              </div>
              ${itemsHtml ? `<ul class="cf-upd-list">${itemsHtml}</ul>` : ''}
            </section>
          `;
        }).join('')
      : `<p class="cf-hint">${
          info.changelogFetched
            ? '远端更新日志中暂无更高版本的详细条目，您仍可直接完成一键升级。'
            : '未能拉取远端更新日志详情（可能是当前网络受限），这不会影响您直接点击下方按钮一键升级。'
        }</p>`;

    const statusBannerHtml = statusMsg
      ? `<div class="cf-banner ${statusKind === 'ok' ? 'is-ok' : statusKind === 'err' ? 'is-err' : statusKind === 'warn' ? 'is-warn' : 'is-accent'}" data-cf-upd-status role="status" aria-live="polite">
          <div class="cf-inline">${svgIcon(statusKind === 'ok' ? 'checkCircle' : statusKind === 'err' ? 'xCircle' : statusKind === 'warn' ? 'alert' : 'info', { size: 14 })}<span>${escapeHtml(statusMsg)}</span></div>
        </div>`
      : `<div data-cf-upd-status role="status" aria-live="polite" hidden></div>`;

    const reinstallConfirmHtml = needsReinstallConfirm
      ? `<div class="cf-subzone cf-subzone--warn" data-cf-upd-reinstall-box>
          <div class="cf-inline">
            ${svgIcon('alert', { size: 15 })}
            <strong>需要免输网址自动重装</strong>
          </div>
          <p class="cf-hint">当前目录非 Git 仓库或增量拉取受阻。是否自动拉取官方 GitHub 最新版完成升级？（您的 API Key、画师串、绘图世界书与画廊图片均独立存储，不会丢失，也无需手动输入网址）</p>
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm" data-cf-upd-act="cancel-reinstall" ${isBusy ? 'disabled' : ''} autofocus>取消</button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-upd-act="confirm-reinstall" ${isBusy ? 'disabled' : ''}>
              ${svgIcon('download', { size: 13 })}
              <span>${isBusy ? '正在自动拉取重装...' : '确认自动拉取重装'}</span>
            </button>
          </div>
        </div>`
      : '';

    dialog.innerHTML = `
      <header class="cf-wb-head">
        <div class="cf-wb-brand">
          <span class="cf-wb-logo">${svgIcon('sparkles', { size: 15 })}</span>
          <h1 id="cf-upd-title" class="cf-wb-title">绘幕版本更新</h1>
        </div>
        <div class="cf-wb-head-acts">
          <button type="button" class="cf-icon-btn" data-cf-upd-act="close" aria-label="关闭更新弹窗" ${isBusy ? 'disabled' : ''}>
            ${svgIcon('close', { size: 15 })}
          </button>
        </div>
      </header>

      <div class="cf-wb-scroll">
        <div class="cf-tab-body">
          <section class="cf-panel" aria-label="版本对比">
            <div class="cf-panel-body">
              <div class="cf-upd-ver-bar">
                <div class="cf-inline">
                  <span class="cf-badge cf-num">当前版本 v${escapeHtml(curVer)}</span>
                  <span class="cf-meta" aria-hidden="true">${svgIcon('chevronRight', { size: 14 })}</span>
                  <span class="cf-badge cf-badge--accent cf-num">最新版本 ${escapeHtml(verLabel)}</span>
                </div>
                <span class="cf-badge ${kindBadgeCls}">${escapeHtml(kindBadgeText)}</span>
              </div>
              ${info.updateKind === 'hotfix' ? '<p class="cf-hint">远端同版本号仓库存在新的热修提交，建议立即更新以获取最新修复。</p>' : ''}
            </div>
          </section>

          <section class="cf-panel" aria-label="更新日志">
            <div class="cf-panel-head">
              <h2 class="cf-panel-title">${svgIcon('list', { size: 14 })}<span>更新日志</span></h2>
              ${info.isGlobal ? '<span class="cf-badge">全局扩展目录</span>' : '<span class="cf-badge">用户扩展目录</span>'}
            </div>
            <div class="cf-panel-body cf-upd-changelog">
              ${changelogHtml}
            </div>
          </section>

          ${reinstallConfirmHtml}
          ${statusBannerHtml}
        </div>
      </div>

      <footer class="cf-panel-foot">
        <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-upd-act="dismiss" ${isBusy || !info.targetVersionId ? 'disabled' : ''}>忽略此版本</button>
        <div class="cf-cluster">
          <button type="button" class="cf-btn cf-btn--sm" data-cf-upd-act="later" ${isBusy ? 'disabled' : ''}>稍后再说</button>
          <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-upd-act="update" ${isBusy || needsReinstallConfirm ? 'disabled' : ''}${!needsReinstallConfirm ? ' autofocus' : ''}>
            ${svgIcon('download', { size: 13 })}
            <span>${isBusy && !needsReinstallConfirm ? '正在更新...' : '立即一键更新'}</span>
          </button>
        </div>
      </footer>
    `;

    wireModalEvents();
  }

  async function executeUpdate(confirmReinstall) {
    if (isBusy) return;
    isBusy = true;
    statusMsg = confirmReinstall ? '正在移除旧目录并从 GitHub 自动重装最新版...' : '正在拉取最新代码并同步更新...';
    statusKind = 'info';
    renderContent();

    try {
      const res = await performCineFrameUpdate({
        updateInfo: getUpdateInfo?.() || null,
        confirmReinstall,
        fetchImpl,
      });

      if (res?.needsReinstallConfirm) {
        isBusy = false;
        needsReinstallConfirm = true;
        statusMsg = res.message || '';
        statusKind = res.message ? 'warn' : 'info';
        renderContent();
        return;
      }

      if (res?.ok) {
        isBusy = false;
        needsReinstallConfirm = false;
        statusMsg = '绘幕更新成功，即将刷新页面生效...';
        statusKind = 'ok';
        try {
          globalThis.localStorage?.setItem?.(UPDATE_FROM_VERSION_KEY, CLIENT_VERSION);
        } catch {
          /* ignore */
        }
        renderContent();
        showToast?.('绘幕更新成功，即将刷新页面生效...', 'ok');
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          onBeforeReload?.();
          reloadFn?.();
        }, Math.max(0, Number(reloadDelayMs) ?? 1200));
        return;
      }

      throw new Error(res?.message || '更新未能完成');
    } catch (err) {
      isBusy = false;
      statusMsg = err?.message || '更新失败，请稍后重试';
      statusKind = 'err';
      renderContent();
      showToast?.(statusMsg, 'err');
    }
  }

  function wireModalEvents() {
    if (!dialog) return;
    dialog.querySelector('[data-cf-upd-act="close"]')?.addEventListener('click', () => close());
    dialog.querySelector('[data-cf-upd-act="later"]')?.addEventListener('click', () => close());
    dialog.querySelector('[data-cf-upd-act="dismiss"]')?.addEventListener('click', () => {
      const info = getUpdateInfo?.();
      const targetId = info?.targetVersionId || info?.remoteVersion || info?.gitInfo?.currentCommitHash || '';
      if (targetId && getPrefs) {
        getPrefs().dismissedUpdateVersion = targetId;
        savePrefs?.();
      }
      close();
      showToast?.('已忽略当前版本提醒（可随时点击检查更新）', 'info');
    });
    dialog.querySelector('[data-cf-upd-act="update"]')?.addEventListener('click', () => executeUpdate(false));
    dialog.querySelector('[data-cf-upd-act="cancel-reinstall"]')?.addEventListener('click', () => {
      needsReinstallConfirm = false;
      statusMsg = '';
      renderContent();
    });
    dialog.querySelector('[data-cf-upd-act="confirm-reinstall"]')?.addEventListener('click', () => executeUpdate(true));
  }

  function open(nextInfo = null) {
    if (nextInfo && typeof setUpdateInfo === 'function') {
      setUpdateInfo(nextInfo);
    }
    needsReinstallConfirm = false;
    isBusy = false;
    statusMsg = '';
    statusKind = 'info';
    const dlg = ensureDialog();
    renderContent();
    if (!dlg.open) {
      showModalWithGuard(dlg, shadow);
    }
  }

  return {
    open,
    close,
    isOpen: () => Boolean(dialog?.open),
    getOverlayHost: () => overlayHost,
    getDialog: () => dialog,
    syncTheme: () => {
      if (overlayHost) applyAtomicTheme(currentThemeAttr(), [overlayHost]);
    },
  };
}
