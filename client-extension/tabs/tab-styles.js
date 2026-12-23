/**
 * 绘幕 (CineFrame) v2.0 页签 3：画师串预设与导演系统提示词
 * 一体化画师串（正面串 + 正面后缀 + 负面提示词 UC）· 零 Emoji · 零内联 style · 零原生弹窗
 */
import { svgIcon } from '../icons.js?v=2.1.6';
import {
  CLIENT_VERSION,
  DEFAULT_NEGATIVE_PROMPT,
  apiFetch,
  convertBracesToNaiWeights,
  convertSdParensToNaiWeights,
  escapeHtml,
  extractTextFromPngBuffer,
  isReservedChainId,
  parseExternalArtistChain,
} from '../shared.js?v=2.1.6';

function cloneJsonSafe(val) {
  return val == null ? val : JSON.parse(JSON.stringify(val));
}

function ensureUniqueChainId(rawId, existingSet) {
  const fallback = `chain_${Date.now().toString(36)}`;
  let base = String(rawId || fallback).trim() || fallback;
  if (isReservedChainId(base)) {
    base = 'chain_none';
  }
  if (!existingSet.has(base) && !isReservedChainId(base)) return base;
  let n = 2;
  while (existingSet.has(`${base}_${n}`) || isReservedChainId(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

function looksLikeBrokenJsonText(rawText) {
  const s = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!s) return false;
  if (s.startsWith('{')) {
    return /^\{\s*(?:\/\/|\/\*|"[^"]*"\s*:|'[^']*'\s*:|\})/.test(s)
      || /"(?:chains|customChains|presets|drawingPresets|positive_prefix|prompt_config|v4_prompt|negative_prompt|uc)"\s*:/.test(s);
  }
  if (s.startsWith('[')) {
    return /^\[\s*(?:\{|"|'|\[|\])/.test(s);
  }
  return false;
}

export function createStylesTab(uiCtx) {
  const {
    getState,
    getPrefs,
    savePrefs,
    getServerConfig,
    saveServerConfig,
    showToast,
    announce,
    render: requestRender,
    syncHeader,
    openDetailsSet,
    getUserChains,
    getActiveChain,
    getWriterPresetsAll,
    getActiveWriterPreset,
    downloadJsonFile,
    confirmBarHtml,
  } = uiCtx;

  let activePromptStage = 'step2'; // 'step2' | 'step3' | 'writer'
  let chainInlineMode = null; // null | 'new' | 'rename' | 'import' | 'confirm-del' | 'confirm-restore'
  let chainDraftName = '';
  let chainDraftPrefix = '';
  let chainDraftSuffix = '';
  let chainDraftNeg = '';
  let chainImportText = '';
  let chainImportName = '';
  let chainDirty = false;
  let chainFieldDraft = null; // 隔离当前选中画师串的未保存编辑草稿，防止直改活对象

  let writerPresetInlineMode = null; // null | 'new' | 'confirm-del'
  let writerPresetNewName = '';
  let writerPresetNewDesc = '';

  function getChainDisplayValues(cur) {
    if (!cur || cur.id === 'none') return cur;
    if (chainFieldDraft && chainFieldDraft.id === cur.id) {
      return {
        ...cur,
        positive_prefix: chainFieldDraft.positive_prefix,
        positive_suffix: chainFieldDraft.positive_suffix,
        negative: chainFieldDraft.negative,
      };
    }
    return cur;
  }

  function ensureChainFieldDraft(cur) {
    if (!cur || cur.id === 'none') return null;
    if (!chainFieldDraft || chainFieldDraft.id !== cur.id) {
      chainFieldDraft = {
        id: cur.id,
        positive_prefix: String(cur.positive_prefix ?? ''),
        positive_suffix: String(cur.positive_suffix ?? ''),
        negative: String(cur.negative ?? ''),
      };
    }
    return chainFieldDraft;
  }

  function renderConfirmBar(opts) {
    if (typeof confirmBarHtml === 'function') {
      return confirmBarHtml(opts);
    }
    const {
      message = '',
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
      </div>
    `;
  }

  function renderChainInlineZone(cur, isNone) {
    if (chainInlineMode === 'new') {
      return `
        <div class="cf-subzone cf-subzone--accent cf-stack--sm">
          <div class="cf-cluster cf-cluster--between">
            <span class="cf-label">新建画师串预设</span>
            <div class="cf-cluster">
              ${!isNone ? `<button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-act="fill-from-cur">以当前为模板</button>` : ''}
              <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-act="clear-new-draft">空白新建</button>
            </div>
          </div>

          <div class="cf-field">
            <label class="cf-label" for="cf-chain-new-name">预设名称</label>
            <input
              id="cf-chain-new-name"
              class="cf-input"
              type="text"
              data-cf-chain-input="draft-name"
              value="${escapeHtml(chainDraftName)}"
              placeholder="输入画师串名称，如：清透日系水彩"
            />
          </div>

          <div class="cf-field">
            <label class="cf-label" for="cf-chain-new-prefix">正面画师串</label>
            <textarea
              id="cf-chain-new-prefix"
              class="cf-textarea cf-textarea--sm cf-mono"
              data-cf-chain-input="draft-prefix"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
              placeholder="输入画师与质量正面词，如 masterpiece, 1.1::artist:ask_(askzy)::..."
            >${escapeHtml(chainDraftPrefix)}</textarea>
          </div>

          <div class="cf-field">
            <label class="cf-label" for="cf-chain-new-suffix">正面补充后缀（选填）</label>
            <input
              id="cf-chain-new-suffix"
              class="cf-input cf-mono"
              type="text"
              data-cf-chain-input="draft-suffix"
              value="${escapeHtml(chainDraftSuffix)}"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
              placeholder="追加在画面末尾的画质或光影收尾词，如 very aesthetic, no text"
            />
          </div>

          <div class="cf-field">
            <label class="cf-label" for="cf-chain-new-neg">负面提示词 (UC)</label>
            <textarea
              id="cf-chain-new-neg"
              class="cf-textarea cf-textarea--sm cf-mono"
              data-cf-chain-input="draft-neg"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
              placeholder="该画师串配套的负面提示词..."
            >${escapeHtml(chainDraftNeg)}</textarea>
          </div>

          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-chain-act="confirm-new">
              ${svgIcon('check', { size: 12 })}<span>创建并启用</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm" data-cf-chain-act="cancel-inline">取消</button>
          </div>
        </div>
      `;
    }

    if (chainInlineMode === 'rename' && !isNone) {
      return `
        <div class="cf-subzone cf-subzone--accent cf-stack--xs">
          <label class="cf-label" for="cf-chain-rename-inp">重命名画师串「${escapeHtml(cur.name || cur.id)}」</label>
          <div class="cf-inline">
            <input
              id="cf-chain-rename-inp"
              class="cf-input cf-grow"
              type="text"
              data-cf-chain-input="draft-name"
              value="${escapeHtml(chainDraftName)}"
              placeholder="输入新名称..."
            />
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-chain-act="confirm-rename">确认</button>
            <button type="button" class="cf-btn cf-btn--sm" data-cf-chain-act="cancel-inline">取消</button>
          </div>
        </div>
      `;
    }

    if (chainInlineMode === 'import') {
      return `
        <div class="cf-subzone cf-subzone--accent cf-stack--sm">
          <div class="cf-cluster cf-cluster--between">
            <span class="cf-label">导入画师串预设</span>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-chain-act="pick-file">
              ${svgIcon('upload', { size: 12 })}<span>选择 .json / .txt / .png</span>
            </button>
            <input type="file" accept=".json,.txt,.png,application/json,text/plain,image/png" data-cf-chain-file hidden />
          </div>
          <p class="cf-hint">兼容绘幕画师串 JSON、智绘姬/酒馆 NAI 预设 JSON、NovelAI 原图 (.png) 元数据或纯文本画师串。</p>
          <div class="cf-field">
            <label class="cf-sr-only" for="cf-chain-import-name">导入画师串名称</label>
            <input
              id="cf-chain-import-name"
              class="cf-input"
              type="text"
              data-cf-chain-input="import-name"
              value="${escapeHtml(chainImportName)}"
              placeholder="画师串名称（JSON 内含名称时可留空自动识别）"
            />
          </div>
          <div class="cf-field">
            <label class="cf-sr-only" for="cf-chain-import-text">导入画师串内容</label>
            <textarea
              id="cf-chain-import-text"
              class="cf-textarea cf-textarea--md cf-mono"
              data-cf-chain-input="import-text"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
              placeholder="粘贴画师串 JSON、智绘姬预设、NAI 图片元数据或纯文本画师串，或选择 .png 原图提取..."
            >${escapeHtml(chainImportText)}</textarea>
          </div>
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-chain-act="confirm-import">
              ${svgIcon('folderInput', { size: 12 })}<span>解析并导入</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm" data-cf-chain-act="cancel-inline">取消</button>
          </div>
        </div>
      `;
    }

    if (chainInlineMode === 'confirm-restore') {
      const factoryReady = Array.isArray(getState()?.factoryChains) && getState().factoryChains.length > 0;
      return `
        <div class="cf-subzone cf-subzone--accent cf-stack--sm">
          <span class="cf-label">恢复出厂画师串</span>
          ${!factoryReady ? `
            <div class="cf-banner is-err" role="status">
              ${svgIcon('alert', { size: 14 })}
              <span class="cf-grow">出厂画师串列表尚未加载成功，请刷新页面重试（已拦截空列表覆盖）。</span>
            </div>
          ` : `
            <p class="cf-hint">「补回缺失出厂串」仅找回已删的预载出厂串，不影响自建或修改条目；「重置全部」将覆盖当前列表。</p>
          `}
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-chain-act="confirm-restore-missing">补回缺失出厂串</button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-chain-act="confirm-restore-reset">重置为出厂列表</button>
            <button type="button" class="cf-btn cf-btn--sm" data-cf-chain-act="cancel-inline">取消</button>
          </div>
        </div>
      `;
    }

    if (chainInlineMode === 'confirm-del' && !isNone) {
      return renderConfirmBar({
        message: `确定删除画师串「${cur.name || cur.id}」？含预载出厂串在内的任意预设均可删除。`,
        confirmAttr: 'data-cf-chain-act="confirm-del"',
        cancelAttr: 'data-cf-chain-act="cancel-inline"',
        confirmLabel: '确认删除',
        cancelLabel: '取消',
      });
    }

    return '';
  }

  function render() {
    const st = getState();
    const srv = getServerConfig();
    const userChains = getUserChains();
    const rawCur = getActiveChain();
    const isNone = !rawCur || rawCur.id === 'none';
    const cur = getChainDisplayValues(rawCur);
    const chainPos = srv.artistPlacement || 'after_prefix';
    const hasInlinePrimary = chainInlineMode === 'new'
      || chainInlineMode === 'rename'
      || chainInlineMode === 'import'
      || chainInlineMode === 'confirm-restore';

    const defaults = st.defaultPrompts || { writer: '', step1: '', step2: '', step3: '' };
    const prompts = {
      writer: String(srv.prompts?.writer || '').trim() ? srv.prompts.writer : (defaults.writer || ''),
      step2: String(srv.prompts?.step2 || '').trim() ? srv.prompts.step2 : (defaults.step2 || ''),
      step3: String(srv.prompts?.step3 || '').trim() ? srv.prompts.step3 : (defaults.step3 || ''),
    };

    const writerPresets = getWriterPresetsAll();
    const activeWriterPreset = getActiveWriterPreset();
    const isWriterCustom = Boolean(activeWriterPreset && !activeWriterPreset.builtin);
    const writerEditorText = isWriterCustom
      ? String(activeWriterPreset.systemPrompt || '')
      : (String(srv.prompts?.writer || '').trim()
        ? srv.prompts.writer
        : (activeWriterPreset?.systemPrompt || defaults.writer || ''));

    const curPromptLen = activePromptStage === 'writer'
      ? writerEditorText.length
      : String(prompts[activePromptStage] || '').length;

    const sysOpen = openDetailsSet?.has('styles-sys-prompts') ? 'open' : '';

    return `
      <div class="cf-stack">
        <!-- 面板 1：画师串预设工作区 -->
        <section class="cf-panel">
          <div class="cf-panel-head">
            <h2 class="cf-panel-title">
              ${svgIcon('palette', { size: 15 })}
              <span>画师串预设</span>
            </h2>
            <div class="cf-panel-actions">
              <span class="cf-badge is-warn" data-cf-chain-dirty ${chainDirty && !isNone ? '' : 'hidden'}>
                <span class="cf-dot is-warn" aria-hidden="true"></span>
                <span>未保存</span>
              </span>
              <span class="cf-badge cf-num">共 ${userChains.length} 套</span>
            </div>
          </div>

          <div class="cf-panel-body cf-stack--sm">
            <!-- 顶栏切换与精简动作条 -->
            <div class="cf-toolbar">
              <div class="cf-toolbar-grow cf-inline">
                <label class="cf-sr-only" for="cf-chain-select">选择画师串预设</label>
                <select id="cf-chain-select" class="cf-select cf-grow" data-cf-chain-select>
                  <option value="none" ${isNone ? 'selected' : ''}>不使用画师串</option>
                  ${userChains.map((c) => `<option value="${escapeHtml(c.id)}" ${cur?.id === c.id ? 'selected' : ''}>${escapeHtml(c.name || c.id)}</option>`).join('')}
                </select>
                <span
                  class="cf-dot is-warn"
                  data-cf-chain-dirty-dot
                  title="当前画师串有未保存修改"
                  aria-label="有未保存修改"
                  ${chainDirty && !isNone ? '' : 'hidden'}
                ></span>
              </div>

              <div class="cf-cluster">
                <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-chain-act="toggle-new">
                  ${svgIcon('plus', { size: 13 })}<span>新建</span>
                </button>
                <button type="button" class="cf-btn cf-btn--sm" data-cf-chain-act="toggle-import">
                  ${svgIcon('folderInput', { size: 13 })}<span>导入</span>
                </button>
                ${!isNone ? `
                  <button type="button" class="cf-btn cf-btn--sm ${hasInlinePrimary ? 'cf-btn--soft' : 'cf-btn--primary'}" data-cf-chain-act="save-cur">
                    ${svgIcon('save', { size: 13 })}<span>保存画师串</span>
                  </button>
                ` : ''}
                <details class="cf-menu" data-cf-chain-menu>
                  <summary class="cf-icon-btn cf-icon-btn--sm" aria-label="更多画师串操作" title="更多操作">
                    ${svgIcon('more', { size: 15 })}
                  </summary>
                  <div class="cf-menu-pop" role="menu">
                    ${!isNone ? `
                      <button type="button" class="cf-menu-item" role="menuitem" data-cf-chain-act="toggle-rename">
                        ${svgIcon('edit', { size: 13 })}<span>重命名</span>
                      </button>
                      <button type="button" class="cf-menu-item" role="menuitem" data-cf-chain-act="clone">
                        ${svgIcon('copy', { size: 13 })}<span>复制副本</span>
                      </button>
                      <button type="button" class="cf-menu-item" role="menuitem" data-cf-chain-act="export">
                        ${svgIcon('folderOutput', { size: 13 })}<span>导出当前串</span>
                      </button>
                    ` : ''}
                    ${userChains.length > 0 ? `
                      <button type="button" class="cf-menu-item" role="menuitem" data-cf-chain-act="export-all">
                        ${svgIcon('download', { size: 13 })}<span>导出全部画师串</span>
                      </button>
                    ` : ''}
                    <button type="button" class="cf-menu-item" role="menuitem" data-cf-chain-act="ask-restore-factory">
                      ${svgIcon('rotateCcw', { size: 13 })}<span>恢复出厂串</span>
                    </button>
                    ${!isNone ? `
                      <div class="cf-divider"></div>
                      <button type="button" class="cf-menu-item is-danger" role="menuitem" data-cf-chain-act="ask-del">
                        ${svgIcon('trash', { size: 13 })}<span>删除当前串</span>
                      </button>
                    ` : ''}
                  </div>
                </details>
              </div>
            </div>

            ${renderChainInlineZone(cur, isNone)}

            ${isNone ? `
              <div class="cf-banner">
                ${svgIcon('info', { size: 14 })}
                <span class="cf-grow">当前未启用画师串，生图时仅使用分镜画面标签与基础防崩坏负面词。</span>
              </div>
            ` : `
              <div class="cf-divider"></div>

              <!-- 挂载位置与权重工具行 -->
              <div class="cf-row">
                <span class="cf-row-label">画师串位置</span>
                <div class="cf-row-ctrl">
                  <div class="cf-cluster">
                    <div class="cf-seg" role="group" aria-label="画师串挂载位置">
                      <button type="button" class="cf-seg-btn" data-cf-chain-pos="after_prefix" aria-pressed="${chainPos === 'after_prefix'}">画面描述前</button>
                      <button type="button" class="cf-seg-btn" data-cf-chain-pos="after_base" aria-pressed="${chainPos === 'after_base'}">画面描述后</button>
                    </div>
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-tool="brace-to-nai" title="将正面画师串中的 {} / [] 转为 NAI 数值权重">{} → 数值:: ::</button>
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-tool="sd-to-nai" title="将正面画师串中的 SD () 权重转为 NAI 数值权重">SD () → NAI</button>
                  </div>
                </div>
              </div>

              ${cur.style_summary ? `<p class="cf-hint">${escapeHtml(cur.style_summary)}</p>` : ''}

              <!-- 三轨编辑器 -->
              <div class="cf-stack cf-stack--sm">
                <div class="cf-field">
                  <div class="cf-cluster cf-cluster--between">
                    <label class="cf-label" for="cf-chain-pos-prefix">正面画师串</label>
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-act="copy-prefix">
                      ${svgIcon('copy', { size: 12 })}<span>复制</span>
                    </button>
                  </div>
                  <textarea
                    id="cf-chain-pos-prefix"
                    class="cf-textarea cf-textarea--md cf-mono"
                    data-cf-chain-field="positive_prefix"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck="false"
                    placeholder="输入画师与质量正面词，如 1.2::artist:kurono_mitsuki::, masterpiece..."
                  >${escapeHtml(cur.positive_prefix || '')}</textarea>
                </div>

                <div class="cf-field">
                  <div class="cf-cluster cf-cluster--between">
                    <label class="cf-label" for="cf-chain-pos-suffix">正面补充后缀</label>
                    <span class="cf-meta">选填 · 追加于画面末尾</span>
                  </div>
                  <textarea
                    id="cf-chain-pos-suffix"
                    class="cf-textarea cf-textarea--sm cf-mono"
                    data-cf-chain-field="positive_suffix"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck="false"
                    placeholder="选填：追加在画面末尾的画质或光影收尾词，如 very aesthetic, no text"
                  >${escapeHtml(cur.positive_suffix || '')}</textarea>
                </div>

                <div class="cf-field">
                  <div class="cf-cluster cf-cluster--between">
                    <label class="cf-label" for="cf-chain-neg">负面提示词 (UC)</label>
                    <div class="cf-cluster">
                      <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-neg-tool="brace-to-nai" title="将负面词中的 {} / [] 转为 NAI 数值权重">{} → 数值:: ::</button>
                      <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-neg-tool="fill-default">填入通用基础负面</button>
                      <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-chain-neg-tool="clear">清空</button>
                    </div>
                  </div>
                  <textarea
                    id="cf-chain-neg"
                    class="cf-textarea cf-textarea--md cf-mono"
                    data-cf-chain-field="negative"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck="false"
                    placeholder="该画师串配套的负面提示词 (Undesired Content)..."
                  >${escapeHtml(cur.negative ?? '')}</textarea>
                </div>
              </div>
            `}
          </div>
        </section>

        <!-- 面板 2：高阶折叠区 — 导演系统提示词与写世界书预设 -->
        <section class="cf-panel">
          <details class="cf-collapse" data-cf-det-id="styles-sys-prompts" ${sysOpen}>
            <summary class="cf-collapse-sum">
              <span class="cf-panel-title">
                ${svgIcon('code', { size: 14 })}
                <span>导演系统提示词与写世界书预设</span>
              </span>
              <span class="cf-badge cf-num" data-cf-prompt-len>当前 ${curPromptLen} 字</span>
            </summary>

            <div class="cf-panel-body cf-stack--sm">
              <div class="cf-cluster cf-cluster--between">
              <div class="cf-seg" role="group" aria-label="选择系统提示词模板">
                <button type="button" class="cf-seg-btn" data-cf-prompt-stage="step2" aria-pressed="${activePromptStage === 'step2'}">② 分镜系统提示词</button>
                <button type="button" class="cf-seg-btn" data-cf-prompt-stage="step3" aria-pressed="${activePromptStage === 'step3'}">③ 扩词系统提示词</button>
                <button type="button" class="cf-seg-btn" data-cf-prompt-stage="writer" aria-pressed="${activePromptStage === 'writer'}">写世界书预设</button>
              </div>

              ${activePromptStage !== 'writer' ? `
                <div class="cf-cluster">
                  <button type="button" class="cf-btn cf-btn--sm" data-cf-style-act="reset-prompt">
                    ${svgIcon('rotateCcw', { size: 12 })}<span>恢复默认</span>
                  </button>
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-style-act="save-prompts">
                    ${svgIcon('save', { size: 12 })}<span>保存提示词</span>
                  </button>
                </div>
              ` : ''}
            </div>

            ${activePromptStage === 'writer' ? `
              <div class="cf-toolbar">
                <div class="cf-toolbar-grow">
                  <label class="cf-sr-only" for="cf-writer-preset-select">选择写世界书预设</label>
                  <select id="cf-writer-preset-select" class="cf-select" data-cf-writer-preset-select>
                    ${writerPresets.map((wp) => `<option value="${escapeHtml(wp.id)}" ${activeWriterPreset?.id === wp.id ? 'selected' : ''}>${escapeHtml(wp.name)}${wp.builtin ? '（内置）' : '（自定义）'}</option>`).join('')}
                  </select>
                </div>
                <div class="cf-cluster">
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-writer-act="toggle-new">
                    ${svgIcon('plus', { size: 12 })}<span>新建预设</span>
                  </button>
                  ${isWriterCustom ? `
                    <button type="button" class="cf-btn cf-btn--sm ${writerPresetInlineMode === 'new' ? 'cf-btn--soft' : 'cf-btn--primary'}" data-cf-writer-act="save-cur">
                      ${svgIcon('save', { size: 12 })}<span>保存预设</span>
                    </button>
                    <button type="button" class="cf-icon-btn cf-icon-btn--sm" data-cf-writer-act="ask-del" aria-label="删除自定义书写预设" title="删除预设">
                      ${svgIcon('trash', { size: 14 })}
                    </button>
                  ` : `
                    <button type="button" class="cf-btn cf-btn--sm" data-cf-writer-act="reset-default">
                      ${svgIcon('rotateCcw', { size: 12 })}<span>恢复内置默认</span>
                    </button>
                    <button type="button" class="cf-btn cf-btn--sm ${writerPresetInlineMode === 'new' ? 'cf-btn--soft' : 'cf-btn--primary'}" data-cf-writer-act="save-default">
                      ${svgIcon('save', { size: 12 })}<span>存为默认模板</span>
                    </button>
                  `}
                </div>
              </div>

              ${writerPresetInlineMode === 'new' ? `
                <div class="cf-subzone cf-subzone--accent cf-stack--sm">
                  <span class="cf-label">以当前内容为蓝本新建写世界书预设</span>
                  <div class="cf-grid-2">
                    <div class="cf-field">
                      <label class="cf-label" for="cf-writer-new-name">预设名称</label>
                      <input
                        id="cf-writer-new-name"
                        class="cf-input"
                        type="text"
                        data-cf-writer-input="new-name"
                        value="${escapeHtml(writerPresetNewName)}"
                        placeholder="如：古风群像精细拆词"
                      />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-writer-new-desc">预设简介（选填）</label>
                      <input
                        id="cf-writer-new-desc"
                        class="cf-input"
                        type="text"
                        data-cf-writer-input="new-desc"
                        value="${escapeHtml(writerPresetNewDesc)}"
                        placeholder="简述该书写预设的风格侧重"
                      />
                    </div>
                  </div>
                  <div class="cf-cluster">
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-writer-act="confirm-new">
                      ${svgIcon('check', { size: 12 })}<span>创建并启用</span>
                    </button>
                    <button type="button" class="cf-btn cf-btn--sm" data-cf-writer-act="cancel-inline">取消</button>
                  </div>
                </div>
              ` : ''}

              ${writerPresetInlineMode === 'confirm-del' && isWriterCustom ? renderConfirmBar({
                message: `确定删除自定义书写预设「${activeWriterPreset?.name || ''}」？`,
                confirmAttr: 'data-cf-writer-act="confirm-del"',
                cancelAttr: 'data-cf-writer-act="cancel-inline"',
                confirmLabel: '确认删除',
                cancelLabel: '取消',
              }) : ''}

              ${isWriterCustom ? `
                <div class="cf-grid-2">
                  <div class="cf-field">
                    <label class="cf-label" for="cf-wp-cname">预设名称</label>
                    <input id="cf-wp-cname" class="cf-input" type="text" data-cf-writer-field="name" value="${escapeHtml(activeWriterPreset.name || '')}" />
                  </div>
                  <div class="cf-field">
                    <label class="cf-label" for="cf-wp-cdesc">预设简介</label>
                    <input id="cf-wp-cdesc" class="cf-input" type="text" data-cf-writer-field="description" value="${escapeHtml(activeWriterPreset.description || '')}" />
                  </div>
                </div>
              ` : (activeWriterPreset?.description ? `<p class="cf-hint">${escapeHtml(activeWriterPreset.description)}（内置预设可另存为自定义预设）</p>` : '')}

              <div class="cf-field">
                <label class="cf-sr-only" for="cf-writer-prompt-tpl">写世界书系统提示词</label>
                <textarea
                  id="cf-writer-prompt-tpl"
                  class="cf-textarea cf-textarea--lg cf-mono"
                  data-cf-writer-prompt-editor
                  spellcheck="false"
                >${escapeHtml(writerEditorText)}</textarea>
              </div>
            ` : `
              <div class="cf-field">
                <label class="cf-sr-only" for="cf-prompt-tpl">${activePromptStage === 'step2' ? '分镜系统提示词' : '扩词系统提示词'}</label>
                <textarea
                  id="cf-prompt-tpl"
                  class="cf-textarea cf-textarea--lg cf-mono"
                  data-cf-prompt-editor
                  spellcheck="false"
                >${escapeHtml(prompts[activePromptStage] || '')}</textarea>
              </div>
            `}
          </div>
          </details>
        </section>
      </div>
    `;
  }

  function wire(rootEl, opts = {}) {
    if (!rootEl) return;
    const evOpts = opts?.signal ? { signal: opts.signal } : undefined;
    const srv = getServerConfig();
    const prefs = getPrefs();
    if (!Array.isArray(srv.chains)) srv.chains = [];

    const markChainDirty = () => {
      chainDirty = true;
      const badge = rootEl.querySelector('[data-cf-chain-dirty]');
      if (badge) badge.hidden = false;
      const dot = rootEl.querySelector('[data-cf-chain-dirty-dot]');
      if (dot) dot.hidden = false;
    };

    const updatePromptLenBadge = (len) => {
      const badge = rootEl.querySelector('[data-cf-prompt-len]');
      if (badge) badge.textContent = `当前 ${len} 字`;
    };

    // 更多菜单 Esc 关闭不误关父级 dialog
    const menuEl = rootEl.querySelector('[data-cf-chain-menu]');
    menuEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && menuEl.open) {
        e.preventDefault();
        e.stopPropagation();
        menuEl.removeAttribute('open');
        menuEl.querySelector('summary')?.focus();
      }
    }, evOpts);

    // 切换画师串
    rootEl.querySelector('[data-cf-chain-select]')?.addEventListener('change', async (e) => {
      const cid = e.target.value;
      const prevActiveId = srv.activeChainId;
      const prevPref = prefs.chainOverride;
      prefs.chainOverride = cid;
      savePrefs();
      srv.activeChainId = cid;
      chainInlineMode = null;
      chainDirty = false;
      chainFieldDraft = null;
      const res = await saveServerConfig({ activeChainId: cid });
      if (res?.ok === false) {
        srv.activeChainId = prevActiveId;
        prefs.chainOverride = prevPref;
        savePrefs();
        requestRender();
        return;
      }
      syncHeader?.();
      requestRender();
    }, evOpts);

    // 新建/重命名/导入草稿输入
    rootEl.querySelector('[data-cf-chain-input="draft-name"]')?.addEventListener('input', (e) => {
      chainDraftName = e.target.value;
    }, evOpts);
    rootEl.querySelector('#cf-chain-new-name')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        rootEl.querySelector('[data-cf-chain-act="confirm-new"]')?.click();
      }
    }, evOpts);
    rootEl.querySelector('#cf-chain-rename-inp')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        rootEl.querySelector('[data-cf-chain-act="confirm-rename"]')?.click();
      }
    }, evOpts);
    rootEl.querySelector('[data-cf-chain-input="draft-prefix"]')?.addEventListener('input', (e) => {
      chainDraftPrefix = e.target.value;
    }, evOpts);
    rootEl.querySelector('[data-cf-chain-input="draft-suffix"]')?.addEventListener('input', (e) => {
      chainDraftSuffix = e.target.value;
    }, evOpts);
    rootEl.querySelector('[data-cf-chain-input="draft-neg"]')?.addEventListener('input', (e) => {
      chainDraftNeg = e.target.value;
    }, evOpts);
    rootEl.querySelector('[data-cf-chain-input="import-name"]')?.addEventListener('input', (e) => {
      chainImportName = e.target.value;
    }, evOpts);
    rootEl.querySelector('[data-cf-chain-input="import-text"]')?.addEventListener('input', (e) => {
      chainImportText = e.target.value;
    }, evOpts);

    // 导入文件选择（支持 .json / .txt / .png）
    const chainFileInp = rootEl.querySelector('[data-cf-chain-file]');
    chainFileInp?.addEventListener('change', async () => {
      const file = chainFileInp.files?.[0];
      if (!file) return;
      try {
        const isPngExt = file.type === 'image/png' || /\.png$/i.test(file.name);
        if (isPngExt) {
          const buf = await file.arrayBuffer();
          const extracted = extractTextFromPngBuffer(buf);
          if (!extracted || !extracted.trim()) {
            showToast?.('该 PNG 图片不含可识别的提示词元数据', 'err');
            return;
          }
          chainImportText = extracted;
          if (!chainImportName.trim()) {
            chainImportName = file.name.replace(/\.png$/i, '');
          }
          showToast?.('已从 PNG 元数据提取提示词，请确认后点击「解析并导入」', 'ok');
          requestRender();
          return;
        }
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const isPngSig = bytes.length >= 8
          && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
          && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
        if (isPngSig) {
          const extracted = extractTextFromPngBuffer(buf);
          if (!extracted || !extracted.trim()) {
            showToast?.('该 PNG 图片不含可识别的提示词元数据', 'err');
            return;
          }
          chainImportText = extracted;
          if (!chainImportName.trim()) {
            chainImportName = file.name.replace(/\.(png|json|txt)$/i, '');
          }
          showToast?.('已从 PNG 元数据提取提示词，请确认后点击「解析并导入」', 'ok');
          requestRender();
          return;
        }
        chainImportText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        if (!chainImportName.trim()) {
          chainImportName = file.name.replace(/\.(json|txt)$/i, '');
        }
        requestRender();
      } catch (err) {
        showToast?.(err.message || '读取画师串文件失败', 'err');
      } finally {
        chainFileInp.value = '';
      }
    }, evOpts);

    // 挂载位置分段切换
    rootEl.querySelectorAll('[data-cf-chain-pos]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextPos = btn.dataset.cfChainPos;
        if (!nextPos || srv.artistPlacement === nextPos) return;
        const prevPos = srv.artistPlacement;
        srv.artistPlacement = nextPos;
        const res = await saveServerConfig({ artistPlacement: nextPos });
        if (res?.ok === false) {
          srv.artistPlacement = prevPos;
          requestRender();
          return;
        }
        requestRender();
      }, evOpts);
    });

    // 三轨字段实时编辑（写入隔离草稿，点保存时再合并提交）
    rootEl.querySelectorAll('[data-cf-chain-field]').forEach((el) => {
      el.addEventListener('input', () => {
        const cur = getActiveChain();
        const draft = ensureChainFieldDraft(cur);
        if (!draft) return;
        draft[el.dataset.cfChainField] = el.value;
        markChainDirty();
      }, evOpts);
    });

    // 正面串权重转换工具
    rootEl.querySelectorAll('[data-cf-chain-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cur = getActiveChain();
        const draft = ensureChainFieldDraft(cur);
        const prefixEl = rootEl.querySelector('#cf-chain-pos-prefix');
        if (!draft || !prefixEl) return;
        const tool = btn.dataset.cfChainTool;
        let next = prefixEl.value;
        if (tool === 'brace-to-nai') next = convertBracesToNaiWeights(next);
        else if (tool === 'sd-to-nai') next = convertSdParensToNaiWeights(next);
        prefixEl.value = next;
        draft.positive_prefix = next;
        markChainDirty();
      }, evOpts);
    });

    // 负面词辅助工具
    rootEl.querySelectorAll('[data-cf-chain-neg-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cur = getActiveChain();
        const draft = ensureChainFieldDraft(cur);
        const negEl = rootEl.querySelector('#cf-chain-neg');
        if (!draft || !negEl) return;
        const tool = btn.dataset.cfChainNegTool;
        let next = negEl.value;
        if (tool === 'brace-to-nai') next = convertBracesToNaiWeights(next);
        else if (tool === 'fill-default') next = DEFAULT_NEGATIVE_PROMPT;
        else if (tool === 'clear') next = '';
        negEl.value = next;
        draft.negative = next;
        markChainDirty();
      }, evOpts);
    });

    // 画师串全部动作分发
    rootEl.querySelectorAll('[data-cf-chain-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.cfChainAct;
        btn.closest('details.cf-menu')?.removeAttribute('open');
        const cur = getActiveChain();
        const st = getState();
        if (!Array.isArray(srv.chains)) srv.chains = [];

        if (act === 'toggle-new') {
          chainDraftName = '';
          chainDraftPrefix = '';
          chainDraftSuffix = '';
          chainDraftNeg = DEFAULT_NEGATIVE_PROMPT;
          chainInlineMode = chainInlineMode === 'new' ? null : 'new';
          requestRender();
        } else if (act === 'fill-from-cur') {
          if (cur && cur.id !== 'none') {
            chainDraftPrefix = cur.positive_prefix || '';
            chainDraftSuffix = cur.positive_suffix || '';
            chainDraftNeg = cur.negative ?? DEFAULT_NEGATIVE_PROMPT;
            requestRender();
          }
        } else if (act === 'clear-new-draft') {
          chainDraftPrefix = '';
          chainDraftSuffix = '';
          chainDraftNeg = DEFAULT_NEGATIVE_PROMPT;
          requestRender();
        } else if (act === 'toggle-rename') {
          if (!cur || cur.id === 'none') return;
          chainDraftName = cur.name || cur.id || '';
          chainInlineMode = chainInlineMode === 'rename' ? null : 'rename';
          requestRender();
        } else if (act === 'toggle-import') {
          chainInlineMode = chainInlineMode === 'import' ? null : 'import';
          requestRender();
        } else if (act === 'ask-del') {
          if (!cur || cur.id === 'none') return;
          chainInlineMode = 'confirm-del';
          requestRender();
        } else if (act === 'ask-restore-factory') {
          chainInlineMode = chainInlineMode === 'confirm-restore' ? null : 'confirm-restore';
          requestRender();
        } else if (act === 'cancel-inline') {
          chainInlineMode = null;
          requestRender();
        } else if (act === 'pick-file') {
          chainFileInp?.click();
        } else if (act === 'confirm-new') {
          const name = chainDraftName.trim();
          if (!name) {
            showToast?.('请输入画师串名称', 'err');
            rootEl.querySelector('#cf-chain-new-name')?.focus();
            return;
          }
          const prevChains = cloneJsonSafe(srv.chains);
          const prevInit = srv.chainsInitialized;
          const prevActiveId = srv.activeChainId;
          const prevPref = prefs.chainOverride;
          const existingIds = new Set(srv.chains.map((c) => c.id));
          const newId = ensureUniqueChainId(`chain_${Date.now().toString(36)}`, existingIds);
          srv.chains.push({
            id: newId,
            name,
            positive_prefix: chainDraftPrefix.trim(),
            positive_suffix: chainDraftSuffix.trim(),
            negative: chainDraftNeg,
            style_summary: '',
            aliases: [],
          });
          srv.chainsInitialized = true;
          srv.activeChainId = newId;
          prefs.chainOverride = newId;
          savePrefs();
          const res = await saveServerConfig({ chains: srv.chains, chainsInitialized: true, activeChainId: newId });
          if (res?.ok === false) {
            srv.chains = prevChains;
            srv.chainsInitialized = prevInit;
            srv.activeChainId = prevActiveId;
            prefs.chainOverride = prevPref;
            savePrefs();
            requestRender();
            return;
          }
          chainInlineMode = null;
          chainDirty = false;
          chainFieldDraft = null;
          showToast?.(`已创建画师串「${name}」`, 'ok');
          syncHeader?.();
          requestRender();
        } else if (act === 'confirm-rename') {
          if (!cur || cur.id === 'none') return;
          const name = chainDraftName.trim();
          if (!name) {
            showToast?.('请输入画师串名称', 'err');
            rootEl.querySelector('#cf-chain-rename-inp')?.focus();
            return;
          }
          const prevName = cur.name;
          cur.name = name;
          const res = await saveServerConfig({ chains: srv.chains, chainsInitialized: true });
          if (res?.ok === false) {
            cur.name = prevName;
            requestRender();
            return;
          }
          chainInlineMode = null;
          showToast?.(`已重命名为「${name}」`, 'ok');
          syncHeader?.();
          requestRender();
        } else if (act === 'clone') {
          if (!cur || cur.id === 'none') return;
          const viewCur = getChainDisplayValues(cur);
          const prevChains = cloneJsonSafe(srv.chains);
          const prevInit = srv.chainsInitialized;
          const prevActiveId = srv.activeChainId;
          const prevPref = prefs.chainOverride;
          const existingIds = new Set(srv.chains.map((c) => c.id));
          const newId = ensureUniqueChainId(`${cur.id}_copy`, existingIds);
          const copyName = `${cur.name || cur.id} (副本)`;
          const copy = {
            id: newId,
            name: copyName,
            positive_prefix: String(viewCur.positive_prefix ?? ''),
            positive_suffix: String(viewCur.positive_suffix ?? ''),
            negative: String(viewCur.negative ?? ''),
            style_summary: String(viewCur.style_summary || ''),
            aliases: [],
          };
          const idx = srv.chains.findIndex((c) => c.id === cur.id);
          srv.chains.splice(idx >= 0 ? idx + 1 : srv.chains.length, 0, copy);
          srv.chainsInitialized = true;
          srv.activeChainId = newId;
          prefs.chainOverride = newId;
          savePrefs();
          const res = await saveServerConfig({ chains: srv.chains, chainsInitialized: true, activeChainId: newId });
          if (res?.ok === false) {
            srv.chains = prevChains;
            srv.chainsInitialized = prevInit;
            srv.activeChainId = prevActiveId;
            prefs.chainOverride = prevPref;
            savePrefs();
            requestRender();
            return;
          }
          chainDirty = false;
          chainFieldDraft = null;
          showToast?.(`已复制画师串「${copyName}」`, 'ok');
          syncHeader?.();
          requestRender();
        } else if (act === 'confirm-import') {
          const rawText = String(chainImportText || '').trim();
          if (!rawText) {
            showToast?.('画师串内容不能为空', 'err');
            return;
          }
          let imported = null;
          try {
            imported = parseExternalArtistChain(rawText, chainImportName);
          } catch (localErr) {
            if (looksLikeBrokenJsonText(rawText)) {
              try {
                const srvRes = await apiFetch('/chains/parse', {
                  method: 'POST',
                  body: { raw: rawText, fallbackName: chainImportName.trim() },
                });
                if (srvRes?.ok && Array.isArray(srvRes.chains) && srvRes.chains.length > 0 && srvRes.sourceType !== 'plain_text') {
                  imported = srvRes.chains;
                } else {
                  showToast?.(srvRes?.error || localErr.message || 'JSON 格式有误，请检查后重试', 'err');
                  return;
                }
              } catch (srvErr) {
                showToast?.(srvErr.message || localErr.message || 'JSON 格式有误，请检查后重试', 'err');
                return;
              }
            } else {
              showToast?.(localErr.message || '导入画师串失败', 'err');
              return;
            }
          }
          try {
            const prevChains = cloneJsonSafe(srv.chains);
            const prevInit = srv.chainsInitialized;
            const prevActiveId = srv.activeChainId;
            const prevPref = prefs.chainOverride;
            const existingIds = new Set(srv.chains.map((c) => c.id));
            const normalizedImported = imported.map((item) => {
              const uid = ensureUniqueChainId(item.id, existingIds);
              existingIds.add(uid);
              return {
                id: uid,
                name: item.name,
                positive_prefix: String(item.positive_prefix ?? ''),
                positive_suffix: String(item.positive_suffix ?? ''),
                negative: String(item.negative ?? ''),
                style_summary: String(item.style_summary || ''),
                aliases: Array.isArray(item.aliases) ? item.aliases : [],
              };
            });
            srv.chains.push(...normalizedImported);
            srv.chainsInitialized = true;
            const first = normalizedImported[0];
            srv.activeChainId = first.id;
            prefs.chainOverride = first.id;
            savePrefs();
            const res = await saveServerConfig({ chains: srv.chains, chainsInitialized: true, activeChainId: first.id });
            if (res?.ok === false) {
              srv.chains = prevChains;
              srv.chainsInitialized = prevInit;
              srv.activeChainId = prevActiveId;
              prefs.chainOverride = prevPref;
              savePrefs();
              requestRender();
              return;
            }
            chainInlineMode = null;
            chainImportName = '';
            chainImportText = '';
            chainDirty = false;
            chainFieldDraft = null;
            showToast?.(`已导入 ${normalizedImported.length} 套画师串，当前启用「${first.name}」`, 'ok');
            syncHeader?.();
            requestRender();
          } catch (err) {
            showToast?.(err.message || '导入画师串失败', 'err');
          }
        } else if (act === 'copy-prefix') {
          const viewCur = getChainDisplayValues(cur);
          const text = String(viewCur?.positive_prefix || '');
          if (!text.trim()) {
            showToast?.('当前正面画师串为空', 'err');
            return;
          }
          try {
            await navigator.clipboard.writeText(text);
            showToast?.('正面画师串已复制到剪贴板', 'ok');
          } catch {
            showToast?.('复制失败，请手动选中文本框复制', 'err');
          }
        } else if (act === 'export') {
          if (!cur || cur.id === 'none') {
            showToast?.('请先选择一条画师串再导出', 'err');
            return;
          }
          const viewCur = getChainDisplayValues(cur);
          const safeName = (viewCur.name || viewCur.id).replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
          downloadJsonFile(`cineframe-chain-${safeName}.json`, {
            id: viewCur.id,
            name: viewCur.name,
            positive_prefix: String(viewCur.positive_prefix ?? ''),
            positive_suffix: String(viewCur.positive_suffix ?? ''),
            negative: String(viewCur.negative ?? ''),
            style_summary: viewCur.style_summary || '',
            aliases: Array.isArray(viewCur.aliases) ? viewCur.aliases : [],
          });
        } else if (act === 'export-all') {
          downloadJsonFile('cineframe-chains-bundle.json', {
            version: CLIENT_VERSION || '2.0.0',
            chains: srv.chains,
          });
        } else if (act === 'confirm-del') {
          if (!cur || cur.id === 'none') return;
          const delName = cur.name || cur.id;
          const prevChains = cloneJsonSafe(srv.chains);
          const prevInit = srv.chainsInitialized;
          const prevActiveId = srv.activeChainId;
          const prevPref = prefs.chainOverride;
          srv.chains = srv.chains.filter((c) => c.id !== cur.id);
          srv.chainsInitialized = true;
          const nextId = srv.chains[0]?.id || 'none';
          const needsActiveUpdate = srv.activeChainId === cur.id
            || prefs.chainOverride === cur.id
            || !srv.chains.some((c) => c.id === srv.activeChainId);
          if (needsActiveUpdate) {
            srv.activeChainId = nextId;
            prefs.chainOverride = nextId === 'none' ? '' : nextId;
            savePrefs();
          }
          const payload = {
            chains: srv.chains,
            chainsInitialized: true,
            activeChainId: srv.activeChainId,
            ...(srv.chains.length === 0 ? { _allowEmptyChains: true } : {}),
          };
          const res = await saveServerConfig(payload);
          if (res?.ok === false) {
            srv.chains = prevChains;
            srv.chainsInitialized = prevInit;
            srv.activeChainId = prevActiveId;
            prefs.chainOverride = prevPref;
            savePrefs();
            requestRender();
            return;
          }
          chainInlineMode = null;
          chainDirty = false;
          chainFieldDraft = null;
          showToast?.(`已删除画师串「${delName}」`, 'ok');
          syncHeader?.();
          requestRender();
        } else if (act === 'confirm-restore-missing') {
          const factory = Array.isArray(st.factoryChains) ? st.factoryChains : [];
          if (factory.length === 0) {
            showToast?.('出厂画师串列表尚未加载成功，请刷新页面重试', 'err');
            return;
          }
          const prevChains = cloneJsonSafe(srv.chains);
          const prevInit = srv.chainsInitialized;
          const existingIds = new Set(srv.chains.map((c) => c.id));
          let added = 0;
          for (const fc of factory) {
            if (!fc || !fc.id || existingIds.has(fc.id)) continue;
            const uid = ensureUniqueChainId(fc.id, existingIds);
            srv.chains.push({
              id: uid,
              name: fc.name || uid,
              positive_prefix: String(fc.positive_prefix ?? ''),
              positive_suffix: String(fc.positive_suffix ?? ''),
              negative: String(fc.negative ?? ''),
              style_summary: String(fc.style_summary || ''),
              aliases: Array.isArray(fc.aliases) ? [...fc.aliases] : [],
            });
            existingIds.add(uid);
            added += 1;
          }
          srv.chainsInitialized = true;
          const res = await saveServerConfig({ chains: srv.chains, chainsInitialized: true });
          if (res?.ok === false) {
            srv.chains = prevChains;
            srv.chainsInitialized = prevInit;
            requestRender();
            return;
          }
          chainInlineMode = null;
          showToast?.(added > 0 ? `已补回 ${added} 条缺失的出厂画师串` : '出厂画师串均已存在，无需补回', 'ok');
          syncHeader?.();
          requestRender();
        } else if (act === 'confirm-restore-reset') {
          const factory = Array.isArray(st.factoryChains) ? st.factoryChains : [];
          if (factory.length === 0) {
            showToast?.('出厂画师串列表尚未加载成功，请刷新页面重试', 'err');
            return;
          }
          const prevChains = cloneJsonSafe(srv.chains);
          const prevInit = srv.chainsInitialized;
          const prevActiveId = srv.activeChainId;
          const prevPref = prefs.chainOverride;
          const seenIds = new Set();
          srv.chains = factory.map((fc) => {
            const uid = ensureUniqueChainId(fc.id, seenIds);
            seenIds.add(uid);
            return {
              id: uid,
              name: fc.name || uid,
              positive_prefix: String(fc.positive_prefix ?? ''),
              positive_suffix: String(fc.positive_suffix ?? ''),
              negative: String(fc.negative ?? ''),
              style_summary: String(fc.style_summary || ''),
              aliases: Array.isArray(fc.aliases) ? [...fc.aliases] : [],
            };
          });
          srv.chainsInitialized = true;
          const nextId = srv.chains[0]?.id || 'none';
          srv.activeChainId = nextId;
          prefs.chainOverride = nextId;
          savePrefs();
          const res = await saveServerConfig({ chains: srv.chains, chainsInitialized: true, activeChainId: nextId });
          if (res?.ok === false) {
            srv.chains = prevChains;
            srv.chainsInitialized = prevInit;
            srv.activeChainId = prevActiveId;
            prefs.chainOverride = prevPref;
            savePrefs();
            requestRender();
            return;
          }
          chainInlineMode = null;
          chainDirty = false;
          chainFieldDraft = null;
          showToast?.(`已重置为出厂画师串列表（共 ${srv.chains.length} 条）`, 'ok');
          syncHeader?.();
          requestRender();
        } else if (act === 'save-cur') {
          if (!cur || cur.id === 'none') return;
          const target = srv.chains.find((c) => c && c.id === cur.id);
          if (!target) {
            showToast?.('未找到当前画师串，请刷新后重试', 'err');
            return;
          }
          const prevSnapshot = cloneJsonSafe(target);
          const prevInit = srv.chainsInitialized;
          if (chainFieldDraft && chainFieldDraft.id === cur.id) {
            target.positive_prefix = chainFieldDraft.positive_prefix;
            target.positive_suffix = chainFieldDraft.positive_suffix;
            target.negative = chainFieldDraft.negative;
          }
          srv.chainsInitialized = true;
          const res = await saveServerConfig({
            chains: srv.chains,
            chainsInitialized: true,
            activeChainId: cur.id,
            artistPlacement: srv.artistPlacement || 'after_prefix',
          });
          if (res?.ok === false) {
            Object.assign(target, prevSnapshot);
            srv.chainsInitialized = prevInit;
            requestRender();
            return;
          }
          chainDirty = false;
          chainFieldDraft = null;
          showToast?.(`画师串「${cur.name}」已保存`, 'ok');
          announce?.('画师串已保存');
          requestRender();
        }
      }, evOpts);
    });

    // 导演系统提示词与写世界书预设
    rootEl.querySelectorAll('[data-cf-prompt-stage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextStage = btn.dataset.cfPromptStage;
        if (!nextStage || nextStage === activePromptStage) return;
        activePromptStage = nextStage;
        writerPresetInlineMode = null;
        requestRender();
      }, evOpts);
    });

    rootEl.querySelector('[data-cf-prompt-editor]')?.addEventListener('input', (e) => {
      if (!srv.prompts) srv.prompts = {};
      srv.prompts[activePromptStage] = e.target.value;
      updatePromptLenBadge(e.target.value.length);
    }, evOpts);

    rootEl.querySelector('[data-cf-style-act="reset-prompt"]')?.addEventListener('click', () => {
      if (!srv.prompts) srv.prompts = {};
      srv.prompts[activePromptStage] = '';
      showToast?.('已恢复默认提示词，点击「保存提示词」生效', 'ok');
      requestRender();
    }, evOpts);

    rootEl.querySelector('[data-cf-style-act="save-prompts"]')?.addEventListener('click', async () => {
      const res = await saveServerConfig({ prompts: srv.prompts || {} });
      if (res?.ok === false) return;
      showToast?.('系统提示词模板已保存', 'ok');
      announce?.('系统提示词模板已保存');
    }, evOpts);

    // 写世界书预设多套管理
    rootEl.querySelector('[data-cf-writer-preset-select]')?.addEventListener('change', async (e) => {
      const prevWpId = srv.activeWriterPresetId;
      srv.activeWriterPresetId = e.target.value;
      writerPresetInlineMode = null;
      const res = await saveServerConfig({ activeWriterPresetId: srv.activeWriterPresetId });
      if (res?.ok === false) {
        srv.activeWriterPresetId = prevWpId;
        requestRender();
        return;
      }
      requestRender();
    }, evOpts);

    rootEl.querySelector('[data-cf-writer-input="new-name"]')?.addEventListener('input', (e) => {
      writerPresetNewName = e.target.value;
    }, evOpts);
    rootEl.querySelector('#cf-writer-new-name')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        rootEl.querySelector('[data-cf-writer-act="confirm-new"]')?.click();
      }
    }, evOpts);
    rootEl.querySelector('[data-cf-writer-input="new-desc"]')?.addEventListener('input', (e) => {
      writerPresetNewDesc = e.target.value;
    }, evOpts);

    rootEl.querySelectorAll('[data-cf-writer-field]').forEach((el) => {
      el.addEventListener('input', () => {
        const cur = getActiveWriterPreset();
        if (!cur || cur.builtin) return;
        const target = (srv.writerPresets || []).find((p) => p.id === cur.id);
        if (target) target[el.dataset.cfWriterField] = el.value;
      }, evOpts);
    });

    rootEl.querySelector('[data-cf-writer-prompt-editor]')?.addEventListener('input', (e) => {
      const cur = getActiveWriterPreset();
      if (cur && !cur.builtin) {
        const target = (srv.writerPresets || []).find((p) => p.id === cur.id);
        if (target) target.systemPrompt = e.target.value;
      } else {
        if (!srv.prompts) srv.prompts = {};
        srv.prompts.writer = e.target.value;
      }
      updatePromptLenBadge(e.target.value.length);
    }, evOpts);

    rootEl.querySelectorAll('[data-cf-writer-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.cfWriterAct;
        const cur = getActiveWriterPreset();
        if (!Array.isArray(srv.writerPresets)) srv.writerPresets = [];

        if (act === 'toggle-new') {
          writerPresetNewName = `${cur?.name || '书写预设'} (自定义)`;
          writerPresetNewDesc = cur?.description || '';
          writerPresetInlineMode = writerPresetInlineMode === 'new' ? null : 'new';
          requestRender();
        } else if (act === 'ask-del') {
          if (!cur || cur.builtin) return;
          writerPresetInlineMode = 'confirm-del';
          requestRender();
        } else if (act === 'cancel-inline') {
          writerPresetInlineMode = null;
          requestRender();
        } else if (act === 'confirm-new') {
          const name = writerPresetNewName.trim();
          if (!name) {
            showToast?.('请输入书写预设名称', 'err');
            rootEl.querySelector('#cf-writer-new-name')?.focus();
            return;
          }
          const prevPresets = cloneJsonSafe(srv.writerPresets);
          const prevWpId = srv.activeWriterPresetId;
          const editorEl = rootEl.querySelector('[data-cf-writer-prompt-editor]');
          const sysPrompt = editorEl
            ? editorEl.value
            : (cur?.systemPrompt || srv.prompts?.writer || getState().defaultPrompts?.writer || '');
          const newId = `wp_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
          srv.writerPresets.push({
            id: newId,
            name,
            description: writerPresetNewDesc.trim() || '自定义世界书书写预设',
            systemPrompt: sysPrompt,
          });
          srv.activeWriterPresetId = newId;
          const res = await saveServerConfig({ writerPresets: srv.writerPresets, activeWriterPresetId: newId });
          if (res?.ok === false) {
            srv.writerPresets = prevPresets;
            srv.activeWriterPresetId = prevWpId;
            requestRender();
            return;
          }
          writerPresetInlineMode = null;
          writerPresetNewName = '';
          writerPresetNewDesc = '';
          showToast?.(`已创建书写预设「${name}」`, 'ok');
          requestRender();
        } else if (act === 'save-cur') {
          if (!cur || cur.builtin) return;
          const res = await saveServerConfig({
            writerPresets: srv.writerPresets,
            activeWriterPresetId: srv.activeWriterPresetId,
          });
          if (res?.ok === false) return;
          showToast?.(`已保存书写预设「${cur.name}」`, 'ok');
          requestRender();
        } else if (act === 'confirm-del') {
          if (!cur || cur.builtin) return;
          const delName = cur.name || cur.id;
          const prevPresets = cloneJsonSafe(srv.writerPresets);
          const prevWpId = srv.activeWriterPresetId;
          srv.writerPresets = srv.writerPresets.filter((p) => p.id !== cur.id);
          const next = getWriterPresetsAll()[0];
          srv.activeWriterPresetId = next?.id || '';
          const res = await saveServerConfig({
            writerPresets: srv.writerPresets,
            activeWriterPresetId: srv.activeWriterPresetId,
          });
          if (res?.ok === false) {
            srv.writerPresets = prevPresets;
            srv.activeWriterPresetId = prevWpId;
            requestRender();
            return;
          }
          writerPresetInlineMode = null;
          showToast?.(`已删除书写预设「${delName}」`, 'ok');
          requestRender();
        } else if (act === 'save-default') {
          if (!srv.prompts) srv.prompts = {};
          const prevStep1 = srv.prompts.step1;
          srv.prompts.step1 = srv.prompts.writer || '';
          const res = await saveServerConfig({ prompts: srv.prompts });
          if (res?.ok === false) {
            srv.prompts.step1 = prevStep1;
            return;
          }
          showToast?.('默认书写模板已保存', 'ok');
          announce?.('默认书写模板已保存');
        } else if (act === 'reset-default') {
          if (!srv.prompts) srv.prompts = {};
          const prevPrompts = cloneJsonSafe(srv.prompts);
          srv.prompts.writer = '';
          srv.prompts.step1 = '';
          const res = await saveServerConfig({ prompts: srv.prompts });
          if (res?.ok === false) {
            srv.prompts = prevPrompts;
            requestRender();
            return;
          }
          showToast?.('已恢复内置默认书写模板', 'ok');
          requestRender();
        }
      }, evOpts);
    });
  }

  return {
    id: 'styles',
    label: '画师串',
    icon: 'palette',
    render,
    wire,
  };
}
