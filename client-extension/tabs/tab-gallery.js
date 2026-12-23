/**
 * 绘幕 (CineFrame) v2.0 画廊与全向底座页签 (tabs/tab-gallery.js)
 * 紧凑底座状态条 + 画廊筛选工具栏 + 零弹窗二次确认 + 极简缩略图网格
 */
import { svgIcon } from '../icons.js?v=2.1.7';
import { escapeHtml, safeImageUrl } from '../shared.js?v=2.1.7';

const GALLERY_PAGE_SIZE = 60;
const BROKEN_IMG_FALLBACK_SRC = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function getGalleryItemKey(item, idx) {
  return `${item?.cardSlug || 'card'}::${item?.imageId || item?.id || idx}`;
}

function getCurrentCardSlug(st) {
  return String(st?.currentCardBundle?.cardSlug || st?.currentCardSlug || st?.cardProfile?.cardSlug || '').trim();
}

export function createGalleryTab(uiCtx) {
  let galleryScope = 'current'; // 'current' | 'all'
  let confirmPrune = false;
  let confirmDeleteKey = '';
  let busyAction = '';
  let noMoreFallback = false;

  function onEnter() {
    confirmPrune = false;
    confirmDeleteKey = '';
    noMoreFallback = false;
    uiCtx.deps.onFetchGallery?.(galleryScope, { limit: GALLERY_PAGE_SIZE, offset: 0, append: false });
  }

  function render() {
    const st = uiCtx.getState();
    const currentCardSlug = getCurrentCardSlug(st);
    const noCurrentCard = galleryScope === 'current' && !currentCardSlug;
    const rawItems = Array.isArray(st.galleryItems) ? st.galleryItems : [];
    const items = noCurrentCard ? [] : rawItems;
    const hasExplicitTotal = st.galleryTotal !== undefined && st.galleryTotal !== null && Number.isFinite(Number(st.galleryTotal));
    const total = noCurrentCard
      ? 0
      : (hasExplicitTotal ? Math.max(items.length, Number(st.galleryTotal)) : items.length);
    const countLabel = noCurrentCard
      ? '0 张'
      : (hasExplicitTotal && total > items.length ? `已加载 ${items.length} / 共 ${total} 张` : `${total} 张`);
    const canLoadMore = !noCurrentCard && items.length > 0 && (
      hasExplicitTotal
        ? items.length < total
        : (!noMoreFallback && items.length % GALLERY_PAGE_SIZE === 0)
    );
    const bridgeReady = Boolean(window.CineFrame && typeof window.CineFrame.collectTurnContext === 'function');
    const bridgeVer = window.CineFrame?.version || '-';
    const packCount = Array.isArray(st.activePacks) ? st.activePacks.length : 0;

    return `
      <div class="cf-stack">
        <!-- 紧凑顶栏面板：全向底座状态 + 画廊工具栏 -->
        <section class="cf-panel" aria-label="画廊控制与全向底座">
          <div class="cf-panel-body cf-stack--sm">
            <!-- 第一行：紧凑全向底座状态条 -->
            <div class="cf-toolbar">
              <div class="cf-inline cf-grow">
                <span class="cf-dot ${bridgeReady ? 'is-ok' : 'is-warn'}" aria-hidden="true"></span>
                <span class="cf-label">全向底座</span>
                <span class="cf-meta">${bridgeReady ? `在线 v${escapeHtml(bridgeVer)}` : '内置降级'}</span>
                <span class="cf-badge cf-num">扩展包 ${packCount}</span>
              </div>
              <button
                type="button"
                class="cf-btn cf-btn--sm cf-btn--soft"
                data-cf-gal-act="install-bridge"
                ${busyAction === 'bridge' ? 'disabled' : ''}
              >
                ${svgIcon('download', { size: 12 })}
                <span>${busyAction === 'bridge' ? '处理中…' : '安装/更新底座脚本'}</span>
              </button>
            </div>

            <div class="cf-divider"></div>

            <!-- 第二行：画廊筛选与操作工具条 -->
            <div class="cf-toolbar">
              <div class="cf-inline">
                <div class="cf-seg" role="group" aria-label="画廊筛选范围">
                  <button type="button" class="cf-seg-btn" data-cf-gal-scope="current" aria-pressed="${galleryScope === 'current'}">当前角色卡</button>
                  <button type="button" class="cf-seg-btn" data-cf-gal-scope="all" aria-pressed="${galleryScope === 'all'}">全部画廊</button>
                </div>
                <span class="cf-badge cf-num">${escapeHtml(countLabel)}</span>
              </div>
              <span class="cf-spacer" aria-hidden="true"></span>
              <div class="cf-inline">
                <button
                  type="button"
                  class="cf-btn cf-btn--sm"
                  data-cf-gal-act="refresh"
                  ${busyAction === 'refresh' ? 'disabled' : ''}
                >
                  ${svgIcon('refresh', { size: 12 })}
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  class="cf-btn cf-btn--sm cf-btn--danger"
                  data-cf-gal-act="ask-prune"
                  title="${noCurrentCard ? '当前未打开角色卡，请切换至「全部画廊」' : '清理未引用的历史缓存图'}"
                  ${busyAction === 'prune' || noCurrentCard ? 'disabled' : ''}
                >
                  ${svgIcon('trash', { size: 12 })}
                  <span>清理缓存</span>
                </button>
              </div>
            </div>

            ${confirmPrune && !noCurrentCard ? uiCtx.confirmBarHtml({
              message: galleryScope === 'all'
                ? '高危操作：将清理全部角色卡中未被当前打开聊天引用的所有历史图片！清理后无法恢复，确定继续？'
                : '清理当前角色卡在当前聊天未引用的历史缓存图？清理后无法恢复。',
              confirmAttr: 'data-cf-gal-act="confirm-prune"',
              cancelAttr: 'data-cf-gal-act="cancel-prune"',
              confirmLabel: busyAction === 'prune' ? '清理中…' : '确认清理',
              cancelLabel: '取消',
            }) : ''}
          </div>
        </section>

        <!-- 画廊缩略图网格 -->
        ${items.length === 0 ? `
          <div class="cf-empty">
            ${svgIcon('gallery', { size: 15 })}
            <span>${noCurrentCard
              ? '当前未打开角色卡，请切换至「全部画廊」查看'
              : (galleryScope === 'current' ? '当前角色卡暂无已落盘插图' : '画廊暂无已落盘插图')}</span>
          </div>
        ` : `
          <div class="cf-gallery-grid">
            ${items.map((it, idx) => {
              const imgUrl = safeImageUrl(it.imageUrl || it.url || '');
              const itemKey = getGalleryItemKey(it, idx);
              const engineLabel = it.engine === 'comfyui' ? 'ComfyUI' : 'NAI';
              const seedText = it.seed !== undefined && it.seed !== null && it.seed !== '' ? String(it.seed) : '-';
              const dlName = `cineframe-${it.imageId || it.id || idx}.png`;
              const isConfirmingDel = confirmDeleteKey === itemKey;

              return `
                <article class="cf-gallery-card">
                  <button
                    type="button"
                    class="cf-gallery-thumb-btn"
                    data-cf-gal-act="zoom"
                    data-idx="${idx}"
                    aria-label="打开灯箱查看原图"
                  >
                    ${imgUrl ? `
                      <img class="cf-gallery-thumb" src="${escapeHtml(imgUrl)}" alt="画廊插图 ${idx + 1}" loading="lazy" />
                    ` : `
                      <div class="cf-gallery-thumb is-broken" role="img" aria-label="无效图片地址"></div>
                    `}
                  </button>
                  <div class="cf-gallery-meta">
                    ${isConfirmingDel ? uiCtx.confirmBarHtml({
                      message: '删除此图？',
                      confirmAttr: `data-cf-gal-act="confirm-del" data-idx="${idx}"`,
                      cancelAttr: 'data-cf-gal-act="cancel-del"',
                      confirmLabel: '删除',
                      cancelLabel: '取消',
                    }) : `
                      <div class="cf-cluster--between">
                        <div class="cf-inline cf-grow">
                          <span class="cf-badge">${engineLabel}</span>
                          <span class="cf-meta cf-num" title="Seed ${escapeHtml(seedText)}">${escapeHtml(seedText)}</span>
                        </div>
                        <div class="cf-inline">
                          ${imgUrl ? `
                            <a
                              class="cf-icon-btn cf-icon-btn--sm"
                              href="${escapeHtml(imgUrl)}"
                              download="${escapeHtml(dlName)}"
                              title="下载原图"
                              aria-label="下载原图"
                            >${svgIcon('download', { size: 13 })}</a>
                          ` : `
                            <button
                              type="button"
                              class="cf-icon-btn cf-icon-btn--sm"
                              disabled
                              title="图片链接无效"
                              aria-label="图片链接无效"
                            >${svgIcon('download', { size: 13 })}</button>
                          `}
                          <button
                            type="button"
                            class="cf-icon-btn cf-icon-btn--sm"
                            data-cf-gal-act="ask-del"
                            data-key="${escapeHtml(itemKey)}"
                            title="删除图片"
                            aria-label="删除图片"
                          >${svgIcon('trash', { size: 13 })}</button>
                        </div>
                      </div>
                    `}
                  </div>
                </article>
              `;
            }).join('')}
          </div>
          ${canLoadMore ? `
            <div class="cf-toolbar">
              <span class="cf-spacer" aria-hidden="true"></span>
              <button
                type="button"
                class="cf-btn cf-btn--sm cf-btn--soft"
                data-cf-gal-act="load-more"
                ${busyAction === 'more' ? 'disabled' : ''}
              >
                ${svgIcon('refresh', { size: 12 })}
                <span>${busyAction === 'more'
                  ? '加载中…'
                  : (hasExplicitTotal ? `加载更多（剩余 ${total - items.length} 张）` : '加载更多')}</span>
              </button>
              <span class="cf-spacer" aria-hidden="true"></span>
            </div>
          ` : ''}
        `}
      </div>
    `;
  }

  function wire(rootEl, { signal } = {}) {
    const opts = signal ? { signal } : undefined;

    // 图片破图降级兜底
    rootEl.querySelectorAll('img.cf-gallery-thumb').forEach((img) => {
      img.addEventListener('error', () => {
        if (img.dataset.cfBroken === '1') return;
        img.dataset.cfBroken = '1';
        img.classList.add('is-broken');
        img.style.opacity = '0.28';
        img.alt = '图片加载失败';
        img.title = '图片已缺失或无法加载';
        img.src = BROKEN_IMG_FALLBACK_SRC;
      }, opts);
    });

    // 范围切换（当前角色卡 / 全部画廊）
    rootEl.querySelectorAll('[data-cf-gal-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextScope = btn.dataset.cfGalScope;
        if (!nextScope || nextScope === galleryScope) return;
        galleryScope = nextScope;
        confirmPrune = false;
        confirmDeleteKey = '';
        noMoreFallback = false;
        uiCtx.render();
        uiCtx.deps.onFetchGallery?.(galleryScope, { limit: GALLERY_PAGE_SIZE, offset: 0, append: false });
      }, opts);
    });

    // 安装 / 更新全向底座
    rootEl.querySelector('[data-cf-gal-act="install-bridge"]')?.addEventListener('click', async () => {
      if (busyAction) return;
      busyAction = 'bridge';
      uiCtx.render();
      try {
        await uiCtx.deps.onInstallUniversalScript?.();
      } finally {
        busyAction = '';
        uiCtx.render();
      }
    }, opts);

    // 刷新画廊
    rootEl.querySelector('[data-cf-gal-act="refresh"]')?.addEventListener('click', async () => {
      if (busyAction) return;
      busyAction = 'refresh';
      confirmDeleteKey = '';
      noMoreFallback = false;
      uiCtx.render();
      try {
        await uiCtx.deps.onFetchGallery?.(galleryScope, { limit: GALLERY_PAGE_SIZE, offset: 0, append: false });
      } finally {
        busyAction = '';
        uiCtx.render();
      }
    }, opts);

    // 分页加载更多
    rootEl.querySelector('[data-cf-gal-act="load-more"]')?.addEventListener('click', async () => {
      if (busyAction) return;
      const prevLen = Array.isArray(uiCtx.getState().galleryItems) ? uiCtx.getState().galleryItems.length : 0;
      busyAction = 'more';
      uiCtx.render();
      try {
        await uiCtx.deps.onFetchGallery?.(galleryScope, {
          limit: GALLERY_PAGE_SIZE,
          offset: prevLen,
          append: true,
        });
        const nextLen = Array.isArray(uiCtx.getState().galleryItems) ? uiCtx.getState().galleryItems.length : 0;
        if (nextLen <= prevLen) {
          noMoreFallback = true;
        }
      } finally {
        busyAction = '';
        uiCtx.render();
      }
    }, opts);

    // 清理缓存：展开 / 取消 / 确认
    rootEl.querySelector('[data-cf-gal-act="ask-prune"]')?.addEventListener('click', () => {
      if (galleryScope === 'current' && !getCurrentCardSlug(uiCtx.getState())) return;
      confirmPrune = !confirmPrune;
      confirmDeleteKey = '';
      uiCtx.render();
    }, opts);

    rootEl.querySelector('[data-cf-gal-act="cancel-prune"]')?.addEventListener('click', () => {
      confirmPrune = false;
      uiCtx.render();
    }, opts);

    rootEl.querySelector('[data-cf-gal-act="confirm-prune"]')?.addEventListener('click', async () => {
      if (busyAction) return;
      if (galleryScope === 'current' && !getCurrentCardSlug(uiCtx.getState())) {
        uiCtx.showToast?.('当前未打开角色卡，无法执行当前卡缓存清理', 'err');
        confirmPrune = false;
        uiCtx.render();
        return;
      }
      busyAction = 'prune';
      uiCtx.render();
      try {
        await uiCtx.deps.onPruneGallery?.(galleryScope);
        confirmPrune = false;
        noMoreFallback = false;
        await uiCtx.deps.onFetchGallery?.(galleryScope, { limit: GALLERY_PAGE_SIZE, offset: 0, append: false });
      } finally {
        busyAction = '';
        uiCtx.render();
      }
    }, opts);

    // 缩略图点击开灯箱（先关闭工作台，避免双模态遮罩叠加）
    rootEl.querySelectorAll('[data-cf-gal-act="zoom"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = uiCtx.getState().galleryItems?.[Number(btn.dataset.idx)];
        if (!it) return;
        if (typeof uiCtx.closeDialog === 'function') uiCtx.closeDialog();
        else if (typeof uiCtx.close === 'function') uiCtx.close();
        uiCtx.deps.onOpenGalleryItem?.(it);
      }, opts);
    });

    // 单图删除：展开 / 取消 / 确认
    rootEl.querySelectorAll('[data-cf-gal-act="ask-del"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key || '';
        confirmDeleteKey = confirmDeleteKey === key ? '' : key;
        confirmPrune = false;
        uiCtx.render();
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-gal-act="cancel-del"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        confirmDeleteKey = '';
        uiCtx.render();
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-gal-act="confirm-del"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (busyAction) return;
        const it = uiCtx.getState().galleryItems?.[Number(btn.dataset.idx)];
        if (!it) return;
        busyAction = 'del';
        try {
          await uiCtx.deps.onDeleteGalleryItem?.(it);
          confirmDeleteKey = '';
          noMoreFallback = false;
          await uiCtx.deps.onFetchGallery?.(galleryScope, { limit: GALLERY_PAGE_SIZE, offset: 0, append: false });
        } finally {
          busyAction = '';
          uiCtx.render();
        }
      }, opts);
    });
  }

  return {
    id: 'gallery',
    label: '画廊',
    icon: 'gallery',
    render,
    wire,
    onEnter,
  };
}
