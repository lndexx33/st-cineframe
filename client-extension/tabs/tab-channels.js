/**
 * 绘幕 (CineFrame) v2.0 页签 4：生图引擎通道与大模型三槽位路由
 * 专业开发工具级连接面板 · 密码/密钥池显隐切换 · ComfyUI 节点映射 · 行内二次确认 · 零 Emoji · 零内联 style
 */
import { svgIcon } from '../icons.js?v=2.1.3';
import {
  LLM_PROVIDER_PRESETS,
  REASONING_EFFORT_OPTIONS,
  SLOT_REASONING_EFFORT_OPTIONS,
  escapeHtml,
  formatReasoningEffortBadge,
  inspectComfyWorkflowNodes,
  normalizeReasoningEffort,
} from '../shared.js?v=2.1.3';

const COMFY_NODE_MAP_FIELDS = [
  ['positiveNodeId', '正面提示词节点'],
  ['negativeNodeId', '负面提示词节点'],
  ['samplerNodeId', 'KSampler 采样节点'],
  ['sizeNodeId', '尺寸潜空间节点'],
  ['checkpointNodeId', 'Checkpoint 模型节点'],
];

const LLM_SLOT_DEFS = [
  ['writer', '写世界书模型'],
  ['step2', '② 分镜导演模型'],
  ['step3', '③ 提示词扩充模型'],
];

const MASK_PREFIX = 'cf_masked::';
const BULLET_MASK_RE = /•{2,}/;

const PROTOCOL_DEFAULT_URLS = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini_native: 'https://generativelanguage.googleapis.com/v1beta',
};

const KNOWN_OFFICIAL_URLS = new Set([
  'https://api.openai.com/v1',
  'https://api.anthropic.com/v1',
  'https://generativelanguage.googleapis.com/v1beta',
  'https://generativelanguage.googleapis.com/v1beta/openai',
]);

function formatProtocolLabel(protocol) {
  if (protocol === 'anthropic') return 'Claude';
  if (protocol === 'gemini_native') return 'Gemini';
  return 'OpenAI';
}

function isMaskedToken(rawKey) {
  return String(rawKey || '').trim().startsWith(MASK_PREFIX);
}

function hasBulletMaskArtifact(rawKey) {
  const s = String(rawKey || '').trim();
  return Boolean(s && !isMaskedToken(s) && BULLET_MASK_RE.test(s));
}

function maskSecretKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return '';
  if (s.startsWith(MASK_PREFIX)) {
    const inner = s.slice(MASK_PREFIX.length).trim();
    if (!inner || inner === 'placeholder') {
      return '已配置密钥（服务端已脱敏）';
    }
    return inner;
  }
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function cloneJsonSafe(val) {
  return val == null ? val : JSON.parse(JSON.stringify(val));
}

function extractNaiKeys(nai) {
  if (Array.isArray(nai?.keys) && nai.keys.length) {
    return nai.keys.map((k) => String(k || '').trim()).filter(Boolean);
  }
  const single = String(nai?.apiKey || '').trim();
  return single ? [single] : [];
}

function parseNaiKeysText(raw) {
  return String(raw || '')
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createChannelsTab(uiCtx) {
  const {
    deps,
    getState,
    getServerConfig,
    saveServerConfig,
    showToast,
    announce,
    render: requestRender,
    syncHeader,
    sharedCache,
    getActiveEngine,
    setActiveEngine,
    confirmBarHtml,
  } = uiCtx;

  const {
    onTestNai,
    onInspectComfy,
    onFetchLlmModels,
    onTestLlmProfile,
  } = deps || {};

  let naiTestStatus = null; // null | { ok: boolean, message: string, busy?: boolean }
  let naiBusy = false;
  let naiKeysVisible = false;
  let naiDraft = null;
  let naiDraftDirty = false;
  let naiSavedMaskedKeys = [];
  let naiPlainInputText = '';
  let naiKeysCleared = false;

  let comfyBusy = false;
  let comfyDraft = null;
  let comfyDraftDirty = false;

  let editingProfileId = null; // null | 'new' | profile.id
  let selectedProviderPresetId = 'openai_compat';
  let profileDraft = null; // 保留编辑态输入，防止探活/拉取/切换显隐时丢失
  const profileDraftCache = new Map();
  let llmKeyVisible = false;
  let fetchedModelsCache = [];
  let llmTestStatus = null; // null | { ok: boolean, message: string, busy?: boolean }
  let llmFetchBusy = false;
  let llmTestBusy = false;
  let confirmDeleteProfileId = null;

  let jbPreviewOpen = false;
  let jbDraftText = '';
  let jbDraftDirty = false;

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

  function getNaiWorkingState(srvNai) {
    if (!naiDraft || !naiDraftDirty) {
      const rawKeys = extractNaiKeys(srvNai);
      const hasMasked = rawKeys.some(isMaskedToken);
      naiSavedMaskedKeys = hasMasked ? rawKeys.filter(isMaskedToken) : [];
      const plainList = rawKeys.filter((k) => !isMaskedToken(k));
      naiPlainInputText = plainList.join('\n');
      naiKeysCleared = false;
      naiDraft = {
        ...(srvNai || {}),
        baseUrl: srvNai?.baseUrl || 'https://image.novelai.net',
        proxyUrl: srvNai?.proxyUrl || '',
        keys: [...rawKeys],
        apiKey: rawKeys[0] || '',
      };
    }
    return naiDraft;
  }

  function getComfyWorkingState(srvComfy) {
    if (!comfyDraft || !comfyDraftDirty) {
      comfyDraft = {
        ...(srvComfy || {}),
        baseUrl: srvComfy?.baseUrl || 'http://127.0.0.1:8188',
        workflowMode: srvComfy?.workflowMode === 'custom' ? 'custom' : 'builtin',
        customWorkflowJson: srvComfy?.customWorkflowJson || '',
        nodeMap: { ...(srvComfy?.nodeMap || {}) },
      };
    }
    return comfyDraft;
  }

  function makeDraftFromPreset(presetId) {
    const p = LLM_PROVIDER_PRESETS.find((x) => x.id === presetId) || LLM_PROVIDER_PRESETS[0];
    return {
      id: '',
      name: p.name,
      providerId: p.id,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      apiKey: '',
      savedMaskedKey: '',
      keyInputText: '',
      keyCleared: false,
      model: p.defaultModel,
      reasoningEffort: 'auto',
      maxTokens: p.id === 'opencode' ? 16384 : 8192,
      dirty: false,
    };
  }

  function buildDraftFromProfile(found) {
    const rawKey = String(found.apiKey || '').trim();
    const masked = isMaskedToken(rawKey);
    return {
      id: found.id,
      name: found.name || '',
      providerId: found.providerId || 'openai_compat',
      protocol: found.protocol || 'openai',
      baseUrl: found.baseUrl || '',
      apiKey: rawKey,
      savedMaskedKey: masked ? rawKey : '',
      keyInputText: masked ? '' : rawKey,
      keyCleared: false,
      model: found.model || '',
      reasoningEffort: normalizeReasoningEffort(found.reasoningEffort, { allowInherit: false, fallback: 'auto' }),
      maxTokens: Number(found.maxTokens) || 2400,
      dirty: false,
    };
  }

  function getActiveEditDraft(profiles) {
    if (!editingProfileId) return null;
    if (editingProfileId === 'new') {
      if (!profileDraft || profileDraft.id !== '') {
        profileDraft = profileDraftCache.get('new') || makeDraftFromPreset(selectedProviderPresetId);
      }
      return { ...profileDraft, _isNew: true };
    }
    const found = profiles.find((p) => p && p.id === editingProfileId);
    if (!found) {
      editingProfileId = null;
      profileDraft = null;
      return null;
    }
    if (!profileDraft || profileDraft.id !== found.id) {
      const cached = profileDraftCache.get(found.id);
      profileDraft = cached && cached.dirty ? cached : buildDraftFromProfile(found);
    }
    return { ...profileDraft, _isNew: false };
  }

  function renderStatusBanner(status) {
    if (!status || !status.message) return '';
    const toneClass = status.busy ? '' : (status.ok ? 'is-ok' : 'is-err');
    const iconName = status.busy ? 'clock' : (status.ok ? 'checkCircle' : 'xCircle');
    return `
      <div class="cf-banner ${toneClass}" role="status">
        ${svgIcon(iconName, { size: 14 })}
        <span class="cf-grow">${escapeHtml(status.message)}</span>
      </div>
    `;
  }

  function renderNaiView(nai) {
    const keyList = extractNaiKeys(nai);
    const keyCount = keyList.length;
    const isMultiKey = keyCount > 1;
    const hasSavedMasked = naiSavedMaskedKeys.length > 0 && !naiKeysCleared && !naiPlainInputText.trim();
    const hasAnyKey = keyCount > 0 || Boolean(naiPlainInputText.trim());

    return `
      <div class="cf-panel-body cf-stack--sm">
        <div class="cf-row">
          <label class="cf-row-label" for="cf-nai-url">接口地址</label>
          <div class="cf-row-ctrl">
            <input
              id="cf-nai-url"
              class="cf-input cf-mono"
              type="url"
              data-cf-nai="baseUrl"
              value="${escapeHtml(nai.baseUrl || 'https://image.novelai.net')}"
              placeholder="https://image.novelai.net"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </div>
        </div>

        <div class="cf-row">
          <label class="cf-row-label" for="cf-nai-proxy">反代 / 代理地址</label>
          <div class="cf-row-ctrl">
            <input
              id="cf-nai-proxy"
              class="cf-input cf-mono"
              type="text"
              data-cf-nai="proxyUrl"
              value="${escapeHtml(nai.proxyUrl || '')}"
              placeholder="选填，如 http://127.0.0.1:7890"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </div>
        </div>

        <div class="cf-row cf-row--top">
          <div class="cf-row-label">
            <label for="cf-nai-keys">API 密钥池</label>
          </div>
          <div class="cf-row-ctrl">
            <div class="cf-stack cf-stack--xs cf-grow">
              <div class="cf-cluster cf-cluster--between">
                <span class="cf-badge cf-num" data-cf-nai-key-badge>
                  ${svgIcon('key', { size: 11 })}
                  <span>${keyCount > 0 ? `已配置 ${keyCount} 个 Key` : '未填写密钥'}</span>
                </span>
                <div class="cf-cluster">
                  ${hasAnyKey ? `
                    <button
                      type="button"
                      class="cf-btn cf-btn--sm cf-btn--ghost"
                      data-cf-ch-act="clear-nai-keys"
                      title="清空已保存或输入的 NovelAI 密钥"
                    >清空密钥</button>
                  ` : ''}
                  <button
                    type="button"
                    class="cf-btn cf-btn--sm cf-btn--ghost"
                    data-cf-ch-act="toggle-nai-keys-vis"
                    aria-pressed="${naiKeysVisible}"
                    aria-label="${naiKeysVisible ? '隐藏并折叠 API 密钥池' : '显示或编辑多行 API 密钥池'}"
                  >
                    ${svgIcon(naiKeysVisible ? 'eyeOff' : 'eye', { size: 13 })}
                    <span>${naiKeysVisible ? '隐藏密钥' : (isMultiKey ? '替换 / 多行池' : '显隐 / 多行池')}</span>
                  </button>
                </div>
              </div>

              ${naiKeysVisible ? `
                <textarea
                  id="cf-nai-keys"
                  class="cf-textarea cf-textarea--sm cf-mono"
                  data-cf-nai="keysText"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                  aria-describedby="cf-nai-keys-hint"
                  placeholder="${hasSavedMasked
                    ? `已保存 ${naiSavedMaskedKeys.length} 个密钥（留空保持不变，输入新密钥每行一个可替换）`
                    : '支持单 Key 或每行一个 Key 轮询，如 pst-...'}"
                >${escapeHtml(naiPlainInputText)}</textarea>
              ` : (isMultiKey ? `
                <div class="cf-input-group">
                  <input
                    id="cf-nai-keys"
                    class="cf-input cf-mono"
                    type="text"
                    readonly
                    value="${escapeHtml(keyList.map(maskSecretKey).join(' · '))}"
                    aria-describedby="cf-nai-keys-hint"
                  />
                  <button
                    type="button"
                    class="cf-icon-btn cf-icon-btn--sm"
                    data-cf-ch-act="toggle-nai-keys-vis"
                    aria-pressed="false"
                    aria-label="替换或编辑多行密钥池"
                    title="替换或编辑密钥池"
                  >${svgIcon('eye', { size: 14 })}</button>
                </div>
              ` : `
                <div class="cf-input-group">
                  <input
                    id="cf-nai-keys"
                    class="cf-input cf-mono"
                    type="password"
                    data-cf-nai="keysSingle"
                    value="${escapeHtml(naiPlainInputText)}"
                    placeholder="${hasSavedMasked
                      ? '已保存密钥（留空保持不变，输入新值替换）'
                      : 'pst-...（可直接粘贴单 Key 或多行 Key 池）'}"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck="false"
                    aria-describedby="cf-nai-keys-hint"
                  />
                  <button
                    type="button"
                    class="cf-icon-btn cf-icon-btn--sm"
                    data-cf-ch-act="toggle-nai-keys-vis"
                    aria-pressed="false"
                    aria-label="显示 API 密钥"
                    title="显示明文或切换多行密钥池"
                  >${svgIcon('eye', { size: 14 })}</button>
                </div>
              `)}

              <p id="cf-nai-keys-hint" class="cf-hint">${hasSavedMasked
                ? '已配置服务端密钥；未输入新密钥且未点「清空密钥」时，保存配置将原样保留现有密钥。'
                : '支持单条 Persistent API Token 或多行轮询 Key 池；点右上角「测试连接」可即时验证余额与连通性。'}</p>
            </div>
          </div>
        </div>

        ${renderStatusBanner(naiTestStatus)}
      </div>
    `;
  }

  function renderComfyView(comfy) {
    const workflowMode = comfy.workflowMode === 'custom' ? 'custom' : 'builtin';
    const comfyInspectStatus = comfyBusy
      ? { ok: true, busy: true, message: '正在连接 ComfyUI 并拉取本地模型列表...' }
      : (sharedCache?.comfyInspectStatus || null);

    const comfyNodesInfo = workflowMode === 'custom' && comfy.customWorkflowJson
      ? (() => {
        try {
          return inspectComfyWorkflowNodes(JSON.parse(comfy.customWorkflowJson));
        } catch {
          return { valid: false, nodes: [], suggestedMap: {} };
        }
      })()
      : { valid: false, nodes: [], suggestedMap: {} };

    return `
      <div class="cf-panel-body cf-stack--sm">
        <div class="cf-row">
          <label class="cf-row-label" for="cf-comfy-url">服务地址</label>
          <div class="cf-row-ctrl">
            <input
              id="cf-comfy-url"
              class="cf-input cf-mono"
              type="url"
              data-cf-comfy="baseUrl"
              value="${escapeHtml(comfy.baseUrl || 'http://127.0.0.1:8188')}"
              placeholder="http://127.0.0.1:8188"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </div>
        </div>

        ${renderStatusBanner(comfyInspectStatus)}

        <div class="cf-row">
          <span class="cf-row-label">工作流模式</span>
          <div class="cf-row-ctrl">
            <div class="cf-seg" role="group" aria-label="ComfyUI 工作流模式">
              <button type="button" class="cf-seg-btn" data-cf-comfy-mode="builtin" aria-pressed="${workflowMode === 'builtin'}">内置标准工作流</button>
              <button type="button" class="cf-seg-btn" data-cf-comfy-mode="custom" aria-pressed="${workflowMode === 'custom'}">自定义 API JSON</button>
            </div>
          </div>
        </div>

        ${workflowMode === 'custom' ? `
          <div class="cf-subzone cf-stack--sm">
            <div class="cf-field">
              <div class="cf-cluster cf-cluster--between">
                <label class="cf-label" for="cf-comfy-json">自定义 API 工作流 JSON</label>
                <div class="cf-cluster">
                  <button type="button" class="cf-btn cf-btn--sm" data-cf-ch-act="upload-comfy-json">
                    ${svgIcon('upload', { size: 12 })}<span>上传 .json</span>
                  </button>
                  <input type="file" accept=".json,application/json" data-cf-comfy-file hidden />
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-ch-act="auto-map-comfy">
                    ${svgIcon('wand', { size: 12 })}<span>自动识别节点</span>
                  </button>
                </div>
              </div>
              <p class="cf-hint">支持下方 5 项节点映射覆盖，或在 JSON 中直接使用 {{positive}}、{{negative}}、{{char_1_prompt}} 占位符。</p>
              ${!String(comfy.customWorkflowJson || '').trim() ? `
                <div class="cf-banner is-warn" role="status">
                  ${svgIcon('alert', { size: 14 })}
                  <span class="cf-grow">当前为自定义 API JSON 模式，请粘贴或上传有效工作流 JSON，否则无法保存或生图。</span>
                </div>
              ` : ''}
              <textarea
                id="cf-comfy-json"
                class="cf-textarea cf-textarea--md cf-mono"
                data-cf-comfy="customWorkflowJson"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                placeholder="粘贴 ComfyUI 导出的 API Format 工作流 JSON..."
              >${escapeHtml(comfy.customWorkflowJson || '')}</textarea>
            </div>

            ${comfyNodesInfo.valid ? `
              <div class="cf-divider"></div>
              <div class="cf-stack cf-stack--xs">
                <div class="cf-cluster cf-cluster--between">
                  <span class="cf-label">节点映射</span>
                  <span class="cf-badge cf-num">已识别 ${comfyNodesInfo.nodes.length} 个节点</span>
                </div>
                ${COMFY_NODE_MAP_FIELDS.map(([k, lbl]) => `
                  <div class="cf-row">
                    <label class="cf-row-label" for="cf-nmap-${k}">${lbl}</label>
                    <div class="cf-row-ctrl">
                      <select id="cf-nmap-${k}" class="cf-select" data-cf-comfy-nmap="${k}">
                        <option value="">不覆盖</option>
                        ${comfyNodesInfo.nodes.map((n) => `<option value="${escapeHtml(n.id)}" ${(comfy.nodeMap?.[k] || '') === n.id ? 'selected' : ''}>${escapeHtml(n.label)}</option>`).join('')}
                      </select>
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : ''}
          </div>
        ` : `
          <p class="cf-hint">当前使用内置标准工作流，Checkpoint、采样器、步数与 CFG 可在「总控」参数面板随时调节；探活成功后会自动同步本地模型下拉列表。</p>
        `}
      </div>
    `;
  }

  function renderProfileEditor(draft) {
    if (!draft) return '';
    const activePreset = LLM_PROVIDER_PRESETS.find((x) => x.id === (draft.providerId || selectedProviderPresetId))
      || LLM_PROVIDER_PRESETS[0];
    const datalistModels = fetchedModelsCache.length
      ? fetchedModelsCache
      : (Array.isArray(activePreset?.recommendedModels) ? activePreset.recommendedModels : []);
    const hasSavedMasked = isMaskedToken(draft.savedMaskedKey) && !draft.keyCleared && !String(draft.keyInputText || '').trim();
    const hasAnyKey = hasSavedMasked || Boolean(String(draft.keyInputText || '').trim());
    const urlPlaceholder = draft.protocol === 'anthropic'
      ? 'https://api.anthropic.com/v1'
      : (draft.protocol === 'gemini_native'
        ? 'https://generativelanguage.googleapis.com/v1beta'
        : (activePreset?.placeholderUrl || 'https://api.example.com/v1'));

    return `
      <div class="cf-subzone cf-subzone--accent cf-stack--sm">
        <div class="cf-cluster cf-cluster--between">
          <span class="cf-panel-title">
            ${svgIcon('settings', { size: 14 })}
            <span>${draft._isNew ? '新建接口档案' : `编辑档案：${escapeHtml(draft.name || '')}`}</span>
          </span>
          <button
            type="button"
            class="cf-icon-btn cf-icon-btn--sm"
            data-cf-llm-act="close-editor"
            aria-label="收起接口档案编辑器"
            title="收起"
          >${svgIcon('close', { size: 14 })}</button>
        </div>

        ${draft._isNew ? `
          <div class="cf-field">
            <span class="cf-label">厂商快捷填充</span>
            <div class="cf-provider-grid">
              ${LLM_PROVIDER_PRESETS.map((pr) => `
                <button
                  type="button"
                  class="cf-provider-item"
                  data-cf-llm-act="pick-preset"
                  data-preset="${escapeHtml(pr.id)}"
                  aria-pressed="${selectedProviderPresetId === pr.id}"
                >
                  <span class="cf-label">${escapeHtml(pr.name)}</span>
                  <span class="cf-meta cf-mono">${escapeHtml(pr.defaultModel)}</span>
                </button>
              `).join('')}
            </div>
          </div>
        ` : ''}

        <div class="cf-stack cf-stack--xs">
          <div class="cf-row">
            <label class="cf-row-label" for="cf-llm-name">档案名称</label>
            <div class="cf-row-ctrl">
              <input
                id="cf-llm-name"
                class="cf-input"
                type="text"
                data-cf-llm-f="name"
                value="${escapeHtml(draft.name || '')}"
                placeholder="如：DeepSeek 分镜专线"
              />
            </div>
          </div>

          <div class="cf-row">
            <label class="cf-row-label" for="cf-llm-proto">接口协议</label>
            <div class="cf-row-ctrl">
              <select id="cf-llm-proto" class="cf-select" data-cf-llm-f="protocol">
                <option value="openai" ${(draft.protocol || 'openai') === 'openai' ? 'selected' : ''}>OpenAI 兼容</option>
                <option value="anthropic" ${draft.protocol === 'anthropic' ? 'selected' : ''}>Claude (Anthropic 原生)</option>
                <option value="gemini_native" ${draft.protocol === 'gemini_native' ? 'selected' : ''}>Gemini 原生</option>
              </select>
            </div>
          </div>

          <div class="cf-row">
            <label class="cf-row-label" for="cf-llm-url">Base URL</label>
            <div class="cf-row-ctrl">
              <input
                id="cf-llm-url"
                class="cf-input cf-mono"
                type="url"
                data-cf-llm-f="baseUrl"
                value="${escapeHtml(draft.baseUrl || '')}"
                placeholder="${escapeHtml(urlPlaceholder)}"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
              />
            </div>
          </div>

          <div class="cf-row">
            <label class="cf-row-label" for="cf-llm-key">API Key</label>
            <div class="cf-row-ctrl">
              <div class="cf-stack cf-stack--xs cf-grow">
                <div class="cf-input-group">
                  <input
                    id="cf-llm-key"
                    class="cf-input cf-mono"
                    type="${llmKeyVisible ? 'text' : 'password'}"
                    data-cf-llm-f="apiKey"
                    value="${escapeHtml(draft.keyInputText || '')}"
                    placeholder="${hasSavedMasked
                      ? '已保存密钥（留空保持不变，输入新值替换）'
                      : (activePreset?.noKey ? '本机免密钥服务可留空' : 'sk-...')}"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck="false"
                  />
                  <button
                    type="button"
                    class="cf-icon-btn cf-icon-btn--sm"
                    data-cf-llm-act="toggle-key-vis"
                    aria-pressed="${llmKeyVisible}"
                    aria-label="${llmKeyVisible ? '隐藏 API 密钥' : '显示 API 密钥'}"
                    title="${llmKeyVisible ? '隐藏密钥' : '显示密钥'}"
                  >${svgIcon(llmKeyVisible ? 'eyeOff' : 'eye', { size: 14 })}</button>
                  ${hasAnyKey ? `
                    <button
                      type="button"
                      class="cf-btn cf-btn--sm cf-btn--ghost"
                      data-cf-llm-act="clear-key"
                      title="清空已保存或输入的 API 密钥"
                    >清空密钥</button>
                  ` : ''}
                </div>
                ${hasSavedMasked ? `<p class="cf-hint">已配置服务端密钥；未输入新密钥且未点「清空密钥」时，保存或探活将原样保留原密钥。</p>` : ''}
              </div>
            </div>
          </div>

          <div class="cf-row">
            <label class="cf-row-label" for="cf-llm-model">Model</label>
            <div class="cf-row-ctrl">
              <div class="cf-input-group">
                <input
                  id="cf-llm-model"
                  class="cf-input cf-mono"
                  list="cf-llm-models-datalist"
                  type="text"
                  data-cf-llm-f="model"
                  value="${escapeHtml(draft.model || '')}"
                  placeholder="输入或拉取模型 ID"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                />
                <button
                  type="button"
                  class="cf-btn cf-btn--sm cf-btn--soft"
                  data-cf-llm-act="fetch-models"
                  ${llmFetchBusy ? 'disabled' : ''}
                >
                  ${svgIcon('refresh', { size: 12 })}
                  <span>${llmFetchBusy ? '拉取中...' : '拉取模型'}</span>
                </button>
              </div>
              <datalist id="cf-llm-models-datalist">
                ${datalistModels.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('')}
              </datalist>
            </div>
          </div>

          <div class="cf-row">
            <label class="cf-row-label" for="cf-llm-reasoning">思考等级</label>
            <div class="cf-row-ctrl">
              <div class="cf-stack cf-stack--xs cf-grow">
                <select id="cf-llm-reasoning" class="cf-select" data-cf-llm-f="reasoningEffort">
                  ${REASONING_EFFORT_OPTIONS.map((opt) => `
                    <option value="${escapeHtml(opt.value)}" ${(draft.reasoningEffort || 'auto') === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>
                  `).join('')}
                </select>
                <p class="cf-hint">「跟随模型默认」不主动注入思考参数；若上游不支持所选等级，网关将自动剥离参数无损回退。</p>
              </div>
            </div>
          </div>

          <div class="cf-row">
            <label class="cf-row-label" for="cf-llm-max-tokens">Max Tokens</label>
            <div class="cf-row-ctrl">
              <div class="cf-stack cf-stack--xs cf-grow">
                <input
                  id="cf-llm-max-tokens"
                  class="cf-input cf-num"
                  type="number"
                  min="128"
                  max="131072"
                  step="1024"
                  data-cf-llm-f="maxTokens"
                  value="${escapeHtml(String(draft.maxTokens || 2400))}"
                  placeholder="2400"
                />
                <p class="cf-hint">单次最大输出 Token；书写器在非锁定下会自动按模型档位保底（推理模型 16384~24576）。</p>
              </div>
            </div>
          </div>
        </div>

        <div class="cf-cluster cf-cluster--between">
          <button
            type="button"
            class="cf-btn cf-btn--sm"
            data-cf-llm-act="test-profile"
            ${llmTestBusy ? 'disabled' : ''}
          >
            ${svgIcon('zap', { size: 12 })}
            <span>${llmTestBusy ? '探活中...' : '对话探活'}</span>
          </button>

          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-llm-act="close-editor">取消</button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-llm-act="save-profile">
              ${svgIcon('save', { size: 12 })}<span>保存档案</span>
            </button>
          </div>
        </div>

        ${renderStatusBanner(llmTestStatus)}
      </div>
    `;
  }

  function getJbWorkingPrompt(llm) {
    if (!jbDraftDirty) {
      jbDraftText = String(llm?.jailbreakPrompt || '');
    }
    return jbDraftText;
  }

  function renderJailbreakPanel(llm) {
    const jbOn = llm?.jailbreakOn !== false;
    const jbPromptText = getJbWorkingPrompt(llm);
    const hasCustom = Boolean(jbPromptText.trim());
    const defaultKernel = String(getState?.()?.defaultJailbreakPrompt || '').trim();
    const statusLabel = jbOn ? (hasCustom ? '已开启 · 自定义' : '已开启 · 内置默认') : '已关闭';

    return `
      <section class="cf-panel" aria-label="前置创作内核（破限头）">
        <div class="cf-panel-head">
          <div class="cf-cluster">
            <h2 class="cf-panel-title">
              ${svgIcon('code', { size: 15 })}
              <span>前置创作内核（破限头）</span>
            </h2>
            <span class="cf-badge ${jbOn ? 'is-ok' : ''}" data-cf-jb-badge>${escapeHtml(statusLabel)}</span>
          </div>

          <div class="cf-panel-actions">
            <button
              type="button"
              class="cf-btn cf-btn--sm cf-btn--ghost"
              data-cf-jb-act="toggle-preview"
              aria-expanded="${jbPreviewOpen}"
              aria-controls="cf-jb-preview-box"
            >
              ${svgIcon('eye', { size: 13 })}
              <span>${jbPreviewOpen ? '收起内置内核' : '预览内置内核'}</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-jb-act="save">
              ${svgIcon('save', { size: 13 })}<span>保存内核设置</span>
            </button>
          </div>
        </div>

        <div class="cf-panel-body cf-stack--sm">
          <div class="cf-cluster cf-cluster--between">
            <label class="cf-switch" for="cf-jb-enabled">
              <input id="cf-jb-enabled" type="checkbox" data-cf-jb-enabled ${jbOn ? 'checked' : ''} />
              <span>启用写词 AI 置顶前置破限头</span>
            </label>
            ${hasCustom ? `
              <button
                type="button"
                class="cf-btn cf-btn--sm cf-btn--ghost"
                data-cf-jb-act="reset-default"
              >
                ${svgIcon('rotateCcw', { size: 12 })}<span>清空恢复内置默认</span>
              </button>
            ` : ''}
          </div>

          <p class="cf-hint">覆盖写世界书、认卡、分镜导演与提示词扩充全部写词 LLM 请求（作为置顶 system 消息前置发送）；开启且下方自定义框留空时，自动前置内置 <code>&lt;cineframe_kernel&gt;</code>。</p>

          ${jbPreviewOpen ? `
            <div id="cf-jb-preview-box" class="cf-stack cf-stack--xs">
              <div class="cf-cluster cf-cluster--between">
                <span class="cf-label">内置默认前置内核（只读预览）</span>
                <span class="cf-badge">CineFrame Kernel v1</span>
              </div>
              <pre class="cf-mono-pre" role="region" aria-label="内置前置创作内核只读预览" tabindex="0"><code>${escapeHtml(defaultKernel || '（等待服务端初始化下发内置内核文本）')}</code></pre>
            </div>
          ` : ''}

          <div class="cf-stack cf-stack--xs">
            <label class="cf-label" for="cf-jb-prompt">自定义破限头覆盖（留空自动采用内置默认内核）</label>
            <textarea
              id="cf-jb-prompt"
              class="cf-textarea cf-textarea--md cf-mono"
              data-cf-jb-prompt
              placeholder="留空则自动置顶前置内置 <cineframe_kernel>；如需覆盖，在此输入自定义系统前置指令..."
            >${escapeHtml(jbPromptText)}</textarea>
          </div>
        </div>
      </section>
    `;
  }

  function render() {
    const srv = getServerConfig();
    const engine = getActiveEngine();
    const nai = getNaiWorkingState(srv.nai || {});
    const comfy = getComfyWorkingState(srv.comfyui || {});
    const llm = srv.llm || { profiles: [], slots: {} };
    const profiles = Array.isArray(llm.profiles) ? llm.profiles : [];
    const customProfiles = profiles.filter((p) => p && p.id && p.id !== 'tavern_host');
    const slots = llm.slots || {};
    const slotReMap = llm.slotReasoningEffort || {};
    const editDraft = getActiveEditDraft(customProfiles);

    return `
      <div class="cf-stack">
        <!-- 面板 1：生图引擎通道 -->
        <section class="cf-panel">
          <div class="cf-panel-head">
            <div class="cf-cluster">
              <h2 class="cf-panel-title">
                ${svgIcon('plug', { size: 15 })}
                <span>生图引擎通道</span>
              </h2>
              <div class="cf-seg" role="group" aria-label="切换配置并激活的生图引擎">
                <button type="button" class="cf-seg-btn" data-cf-ch-engine="nai" aria-pressed="${engine === 'nai'}">NovelAI</button>
                <button type="button" class="cf-seg-btn" data-cf-ch-engine="comfyui" aria-pressed="${engine === 'comfyui'}">ComfyUI</button>
              </div>
            </div>

            <div class="cf-panel-actions">
              ${engine === 'nai' ? `
                <button type="button" class="cf-btn cf-btn--sm" data-cf-ch-act="test-nai" ${naiBusy ? 'disabled' : ''}>
                  ${svgIcon('power', { size: 13 })}
                  <span>${naiBusy ? '探测中...' : '测试连接'}</span>
                </button>
              ` : `
                <button type="button" class="cf-btn cf-btn--sm" data-cf-ch-act="inspect-comfy" ${comfyBusy ? 'disabled' : ''}>
                  ${svgIcon('refresh', { size: 13 })}
                  <span>${comfyBusy ? '探活中...' : '探活拉取'}</span>
                </button>
              `}
              <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-ch-act="save-config">
                ${svgIcon('save', { size: 13 })}<span>保存通道配置</span>
              </button>
            </div>
          </div>

          ${engine === 'nai' ? renderNaiView(nai) : renderComfyView(comfy)}
        </section>

        <!-- 面板 2：大模型三槽位路由与独立档案库 -->
        <section class="cf-panel">
          <div class="cf-panel-head">
            <h2 class="cf-panel-title">
              ${svgIcon('cpu', { size: 15 })}
              <span>大模型三槽位路由</span>
            </h2>
            <div class="cf-panel-actions">
              <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-llm-act="new-profile">
                ${svgIcon('plus', { size: 13 })}<span>新建接口档案</span>
              </button>
            </div>
          </div>

          <div class="cf-panel-body cf-stack--sm">
            <div class="cf-stack cf-stack--xs">
              ${LLM_SLOT_DEFS.map(([slotKey, label]) => {
                const curVal = slots[slotKey] || (slotKey === 'writer' ? slots.step1 : '') || 'tavern_host';
                const isTavernHost = curVal === 'tavern_host';
                const rawEffort = slotKey === 'writer'
                  ? (slotReMap.writer ?? slotReMap.step1)
                  : slotReMap[slotKey];
                const curEffort = normalizeReasoningEffort(rawEffort, { allowInherit: true, fallback: 'inherit' });
                return `
                  <div class="cf-row">
                    <label class="cf-row-label" for="cf-slot-${slotKey}">${label}</label>
                    <div class="cf-row-ctrl">
                      <div class="cf-slot-ctrl">
                        <select id="cf-slot-${slotKey}" class="cf-select" data-cf-llm-slot="${slotKey}">
                          <option value="tavern_host" ${isTavernHost ? 'selected' : ''}>跟随酒馆当前主接口</option>
                          ${customProfiles.map((p) => `<option value="${escapeHtml(p.id)}" ${curVal === p.id ? 'selected' : ''}>${escapeHtml(p.model ? `${p.name} · ${p.model}` : p.name)}</option>`).join('')}
                        </select>
                        <select
                          id="cf-slot-effort-${slotKey}"
                          class="cf-select"
                          data-cf-llm-slot-effort="${slotKey}"
                          aria-label="${escapeHtml(label)}思考等级"
                          title="${isTavernHost ? '跟随酒馆主接口时，思考等级由酒馆自身主预设控制' : '设置该槽位的独立思考等级（优先于档案默认）'}"
                          ${isTavernHost ? 'disabled' : ''}
                        >
                          ${isTavernHost
                            ? '<option value="inherit" selected>跟随酒馆主预设</option>'
                            : SLOT_REASONING_EFFORT_OPTIONS.map((opt) => `<option value="${escapeHtml(opt.value)}" ${curEffort === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`).join('')}
                        </select>
                      </div>
                    </div>
                  </div>
                `;
              }).join('')}
              <p class="cf-hint">「跟随酒馆当前主接口」由酒馆主预设控制思考行为；切换为独立档案后，可按档案默认或分槽位独立调节思考等级。</p>
            </div>

            <div class="cf-divider"></div>

            <div class="cf-stack cf-stack--sm">
              <div class="cf-cluster cf-cluster--between">
                <span class="cf-label">独立大模型接口档案库</span>
                <span class="cf-badge cf-badge--accent">内置：酒馆主接口（免填密钥）</span>
              </div>

              ${customProfiles.length === 0 ? `
                <div class="cf-empty">
                  ${svgIcon('database', { size: 14 })}
                  <span>暂无独立接口档案，点击「新建接口档案」可为各槽位配置专属大模型。</span>
                </div>
              ` : `
                <div class="cf-profile-list">
                  ${customProfiles.map((p) => {
                    const isEditing = editingProfileId === p.id;
                    const isConfirmDel = confirmDeleteProfileId === p.id;
                    const effortBadge = formatReasoningEffortBadge(p.reasoningEffort);
                    return `
                      <div class="cf-stack cf-stack--xs">
                        <div class="cf-profile-item ${isEditing ? 'is-active' : ''}">
                          <div class="cf-grow cf-cluster">
                            <span class="cf-label">${escapeHtml(p.name || '未命名档案')}</span>
                            <span class="cf-badge">${escapeHtml(formatProtocolLabel(p.protocol))}</span>
                            <span class="cf-badge cf-mono">${escapeHtml(p.model || '未设模型')}</span>
                            ${effortBadge ? `<span class="cf-badge cf-badge--accent">${escapeHtml(effortBadge)}</span>` : ''}
                          </div>
                          <div class="cf-cluster">
                            <button
                              type="button"
                              class="cf-btn cf-btn--sm ${isEditing ? 'cf-btn--soft' : 'cf-btn--ghost'}"
                              data-cf-llm-act="edit-profile"
                              data-id="${escapeHtml(p.id)}"
                            >
                              ${svgIcon('edit', { size: 12 })}
                              <span>${isEditing ? '编辑中' : '编辑'}</span>
                            </button>
                            <button
                              type="button"
                              class="cf-icon-btn cf-icon-btn--sm"
                              data-cf-llm-act="ask-del-profile"
                              data-id="${escapeHtml(p.id)}"
                              aria-label="删除档案 ${escapeHtml(p.name || p.id)}"
                              title="删除档案"
                            >${svgIcon('trash', { size: 14 })}</button>
                          </div>
                        </div>

                        ${isConfirmDel ? renderConfirmBar({
                          message: `确定删除接口档案「${p.name || p.id}」？绑定到该档案的槽位将自动回退至酒馆主接口。`,
                          confirmAttr: `data-cf-llm-act="confirm-del-profile" data-id="${escapeHtml(p.id)}"`,
                          cancelAttr: 'data-cf-llm-act="cancel-del-profile"',
                          confirmLabel: '确认删除',
                          cancelLabel: '取消',
                        }) : ''}
                      </div>
                    `;
                  }).join('')}
                </div>
              `}

              ${renderProfileEditor(editDraft)}
            </div>
          </div>
        </section>

        <!-- 面板 3：前置创作内核（破限头） -->
        ${renderJailbreakPanel(llm)}
      </div>
    `;
  }

  function wire(rootEl, opts = {}) {
    if (!rootEl) return;
    const evOpts = opts?.signal ? { signal: opts.signal } : undefined;
    const srv = getServerConfig();
    const curNai = getNaiWorkingState(srv.nai || {});
    const curComfy = getComfyWorkingState(srv.comfyui || {});

    const updateNaiKeyBadge = () => {
      const badge = rootEl.querySelector('[data-cf-nai-key-badge] span');
      if (!badge) return;
      const count = extractNaiKeys(curNai).length;
      badge.textContent = count > 0 ? `已配置 ${count} 个 Key` : '未填写密钥';
    };

    // 1. 切换生图引擎
    rootEl.querySelectorAll('[data-cf-ch-engine]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextEngine = btn.dataset.cfChEngine;
        if (!nextEngine || nextEngine === getActiveEngine()) return;
        setActiveEngine?.(nextEngine);
        syncHeader?.();
        requestRender();
      }, evOpts);
    });

    // 2. NovelAI 字段同步（隔离草稿，防直改活对象与误清掩码）
    rootEl.querySelectorAll('[data-cf-nai]').forEach((el) => {
      const k = el.dataset.cfNai;
      const apply = () => {
        naiDraftDirty = true;
        if (k === 'keysText' || k === 'keysSingle') {
          naiPlainInputText = el.value;
          const entered = parseNaiKeysText(el.value);
          if (entered.length > 0) {
            naiKeysCleared = false;
            curNai.keys = entered;
            curNai.apiKey = entered[0] || '';
          } else if (naiSavedMaskedKeys.length > 0 && !naiKeysCleared) {
            curNai.keys = [...naiSavedMaskedKeys];
            curNai.apiKey = naiSavedMaskedKeys[0] || '';
          } else {
            curNai.keys = [];
            curNai.apiKey = '';
          }
          updateNaiKeyBadge();
        } else {
          curNai[k] = el.value.trim();
        }
      };

      // 单行密码框粘贴多行 Key 池时自动拆分为多行轮询池
      if (k === 'keysSingle') {
        el.addEventListener('paste', (e) => {
          const pasted = e.clipboardData?.getData('text') || '';
          if (/[\r\n]/.test(pasted)) {
            const keys = parseNaiKeysText(pasted);
            if (keys.length > 1) {
              e.preventDefault();
              if (keys.some(hasBulletMaskArtifact)) {
                showToast?.('检测到脱敏掩码字符（••••），请粘贴真实 NovelAI API 密钥', 'err');
                return;
              }
              naiDraftDirty = true;
              naiKeysCleared = false;
              naiPlainInputText = keys.join('\n');
              curNai.keys = keys;
              curNai.apiKey = keys[0] || '';
              showToast?.(`已识别并载入 ${keys.length} 个轮询密钥`, 'ok');
              requestRender();
            }
          }
        }, evOpts);
      }

      el.addEventListener('input', apply, evOpts);
      el.addEventListener('change', apply, evOpts);
    });

    // 3. ComfyUI 字段与模式（隔离草稿）
    rootEl.querySelectorAll('[data-cf-comfy]').forEach((el) => {
      const apply = () => {
        comfyDraftDirty = true;
        const k = el.dataset.cfComfy;
        curComfy[k] = k === 'baseUrl' ? el.value.trim() : el.value;
      };
      el.addEventListener('input', apply, evOpts);
      el.addEventListener('change', apply, evOpts);
    });

    rootEl.querySelectorAll('[data-cf-comfy-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.cfComfyMode;
        if (!mode) return;
        if ((curComfy.workflowMode || 'builtin') === mode) return;
        comfyDraftDirty = true;
        curComfy.workflowMode = mode;
        requestRender();
      }, evOpts);
    });

    rootEl.querySelectorAll('[data-cf-comfy-nmap]').forEach((el) => {
      el.addEventListener('change', () => {
        comfyDraftDirty = true;
        if (!curComfy.nodeMap) curComfy.nodeMap = {};
        curComfy.nodeMap[el.dataset.cfComfyNmap] = el.value;
      }, evOpts);
    });

    // 4. 通道操作按钮
    const comfyFileInp = rootEl.querySelector('[data-cf-comfy-file]');
    comfyFileInp?.addEventListener('change', async () => {
      const file = comfyFileInp.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        comfyDraftDirty = true;
        curComfy.customWorkflowJson = text;
        const info = inspectComfyWorkflowNodes(parsed);
        if (info.valid) {
          curComfy.nodeMap = { ...(curComfy.nodeMap || {}), ...info.suggestedMap };
        }
        requestRender();
        showToast?.(
          info.valid ? `已载入并识别 ${info.nodes.length} 个工作流节点` : '已载入 JSON，未自动识别到标准节点',
          'ok',
        );
      } catch (err) {
        showToast?.(err.message || '工作流 JSON 解析失败', 'err');
      } finally {
        comfyFileInp.value = '';
      }
    }, evOpts);

    rootEl.querySelectorAll('[data-cf-ch-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.cfChAct;

        if (act === 'toggle-nai-keys-vis') {
          naiKeysVisible = !naiKeysVisible;
          requestRender();
        } else if (act === 'clear-nai-keys') {
          naiDraftDirty = true;
          naiKeysCleared = true;
          naiSavedMaskedKeys = [];
          naiPlainInputText = '';
          curNai.keys = [];
          curNai.apiKey = '';
          showToast?.('已清空待保存的 NovelAI 密钥，点击「保存通道配置」后生效', 'info');
          requestRender();
        } else if (act === 'test-nai') {
          if (naiBusy) return;
          if (extractNaiKeys(curNai).some(hasBulletMaskArtifact)) {
            naiTestStatus = { ok: false, message: '检测到脱敏掩码字符（••••），请输入真实 NovelAI API 密钥' };
            showToast?.(naiTestStatus.message, 'err');
            requestRender();
            return;
          }
          naiBusy = true;
          naiTestStatus = { ok: true, busy: true, message: '正在探测 NovelAI 通道与点数余额...' };
          requestRender();
          try {
            const res = await onTestNai?.(curNai);
            naiTestStatus = res || { ok: false, message: 'NovelAI 探活未返回结果' };
          } catch (err) {
            naiTestStatus = { ok: false, message: err.message || 'NovelAI 测试连接失败' };
          } finally {
            naiBusy = false;
            requestRender();
            announce?.(naiTestStatus?.message || '');
          }
        } else if (act === 'inspect-comfy') {
          if (comfyBusy) return;
          if (!String(curComfy.baseUrl || '').trim()) {
            const msg = '请先填写 ComfyUI 服务地址';
            if (sharedCache) sharedCache.comfyInspectStatus = { ok: false, message: msg };
            showToast?.(msg, 'err');
            rootEl.querySelector('#cf-comfy-url')?.focus();
            requestRender();
            return;
          }
          comfyBusy = true;
          requestRender();
          try {
            const res = await onInspectComfy?.(curComfy);
            const finalStatus = res || { ok: false, message: 'ComfyUI 探活未返回结果' };
            if (sharedCache) {
              sharedCache.comfyInspectStatus = finalStatus;
            }
          } catch (err) {
            if (sharedCache) {
              sharedCache.comfyInspectStatus = { ok: false, message: err.message || 'ComfyUI 探活失败' };
            }
          } finally {
            comfyBusy = false;
            requestRender();
            announce?.(sharedCache?.comfyInspectStatus?.message || '');
          }
        } else if (act === 'upload-comfy-json') {
          comfyFileInp?.click();
        } else if (act === 'auto-map-comfy') {
          try {
            const rawJson = String(curComfy.customWorkflowJson || '').trim();
            if (!rawJson) throw new Error('请先粘贴或上传自定义工作流 JSON');
            const parsed = JSON.parse(rawJson);
            const info = inspectComfyWorkflowNodes(parsed);
            if (!info.valid) throw new Error('未检测到有效 ComfyUI API 节点');
            comfyDraftDirty = true;
            curComfy.nodeMap = { ...(curComfy.nodeMap || {}), ...info.suggestedMap };
            requestRender();
            showToast?.(`已自动绑定 ${info.nodes.length} 个工作流节点`, 'ok');
          } catch (err) {
            showToast?.(err.message || '工作流 JSON 格式无效', 'err');
          }
        } else if (act === 'save-config') {
          const activeEng = getActiveEngine();
          if (extractNaiKeys(curNai).some(hasBulletMaskArtifact)) {
            showToast?.('检测到脱敏掩码字符（••••），请输入真实 NovelAI API 密钥', 'err');
            rootEl.querySelector('#cf-nai-keys')?.focus();
            return;
          }
          if (activeEng === 'comfyui') {
            if (!String(curComfy.baseUrl || '').trim()) {
              showToast?.('请先填写 ComfyUI 服务地址', 'err');
              rootEl.querySelector('#cf-comfy-url')?.focus();
              return;
            }
            if (curComfy.workflowMode === 'custom') {
              const rawJson = String(curComfy.customWorkflowJson || '').trim();
              if (!rawJson) {
                showToast?.('自定义工作流模式下，请先上传或粘贴 ComfyUI API 工作流 JSON', 'err');
                rootEl.querySelector('#cf-comfy-json')?.focus();
                return;
              }
              try {
                JSON.parse(rawJson);
              } catch {
                showToast?.('自定义工作流 JSON 语法无效，请检查后再保存', 'err');
                rootEl.querySelector('#cf-comfy-json')?.focus();
                return;
              }
            }
          }
          const prevNai = cloneJsonSafe(srv.nai);
          const prevComfy = cloneJsonSafe(srv.comfyui);
          const payload = {
            activeEngine: activeEng,
            nai: cloneJsonSafe(curNai),
            comfyui: cloneJsonSafe(curComfy),
            ...(naiKeysCleared ? { _allowEmptyKeys: true } : {}),
          };
          const res = await saveServerConfig(payload);
          if (res?.ok === false) {
            srv.nai = prevNai;
            srv.comfyui = prevComfy;
            requestRender();
            return;
          }
          naiDraftDirty = false;
          comfyDraftDirty = false;
          naiDraft = null;
          comfyDraft = null;
          naiKeysCleared = false;
          showToast?.('通道配置已保存', 'ok');
          announce?.('通道配置已保存');
          syncHeader?.();
          requestRender();
        }
      }, evOpts);
    });

    // 5. 大模型三槽位路由（切换即时保存）
    rootEl.querySelectorAll('[data-cf-llm-slot]').forEach((el) => {
      el.addEventListener('change', async () => {
        if (!srv.llm) srv.llm = { profiles: [], slots: {} };
        const prevLlm = cloneJsonSafe(srv.llm);
        if (!srv.llm.slots) srv.llm.slots = {};
        const sk = el.dataset.cfLlmSlot;
        srv.llm.slots[sk] = el.value;
        if (sk === 'writer') {
          srv.llm.slots.step1 = el.value;
        }
        const res = await saveServerConfig({ llm: srv.llm });
        if (res?.ok === false) {
          srv.llm = prevLlm;
          requestRender();
          return;
        }
        showToast?.('大模型槽位路由已更新', 'ok');
        syncHeader?.();
        requestRender();
      }, evOpts);
    });

    rootEl.querySelectorAll('[data-cf-llm-slot-effort]').forEach((el) => {
      el.addEventListener('change', async () => {
        if (!srv.llm) srv.llm = { profiles: [], slots: {}, slotReasoningEffort: {} };
        const prevLlm = cloneJsonSafe(srv.llm);
        if (!srv.llm.slotReasoningEffort || typeof srv.llm.slotReasoningEffort !== 'object') {
          srv.llm.slotReasoningEffort = {};
        }
        const sk = el.dataset.cfLlmSlotEffort;
        const val = normalizeReasoningEffort(el.value, { allowInherit: true, fallback: 'inherit' });
        srv.llm.slotReasoningEffort[sk] = val;
        if (sk === 'writer') {
          srv.llm.slotReasoningEffort.step1 = val;
        }
        const res = await saveServerConfig({ llm: srv.llm });
        if (res?.ok === false) {
          srv.llm = prevLlm;
          requestRender();
          return;
        }
        showToast?.('槽位思考等级已更新', 'ok');
        syncHeader?.();
      }, evOpts);
    });

    // 6. 大模型接口档案表单输入同步到 profileDraft
    rootEl.querySelectorAll('[data-cf-llm-f]').forEach((el) => {
      const k = el.dataset.cfLlmF;
      const syncField = () => {
        if (!profileDraft) {
          profileDraft = makeDraftFromPreset(selectedProviderPresetId);
        }
        profileDraft.dirty = true;
        if (k === 'apiKey') {
          profileDraft.keyInputText = el.value;
          const trimmed = el.value.trim();
          if (trimmed) {
            profileDraft.keyCleared = false;
            profileDraft.apiKey = trimmed;
          } else if (!profileDraft.keyCleared && isMaskedToken(profileDraft.savedMaskedKey)) {
            profileDraft.apiKey = profileDraft.savedMaskedKey;
          } else {
            profileDraft.apiKey = '';
          }
        } else if (k === 'protocol') {
          const prevProto = profileDraft.protocol || 'openai';
          const nextProto = el.value || 'openai';
          profileDraft.protocol = nextProto;
          if (prevProto !== nextProto) {
            const curUrl = String(profileDraft.baseUrl || '').trim().replace(/\/+$/, '');
            if (curUrl === 'https://generativelanguage.googleapis.com/v1beta/openai' && nextProto === 'gemini_native') {
              profileDraft.baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
              showToast?.('已自动切换为 Gemini 原生官方端点', 'info');
            } else if (curUrl === 'https://generativelanguage.googleapis.com/v1beta' && nextProto === 'openai') {
              profileDraft.baseUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
              showToast?.('已自动切换为 Gemini OpenAI 兼容端点', 'info');
            } else if (!curUrl || KNOWN_OFFICIAL_URLS.has(curUrl)) {
              profileDraft.baseUrl = PROTOCOL_DEFAULT_URLS[nextProto] || '';
              showToast?.(`已更新为 ${formatProtocolLabel(nextProto)} 官方默认端点`, 'info');
            } else if (nextProto === 'gemini_native' && /\/openai$/i.test(curUrl)) {
              showToast?.('提示：Gemini 原生协议端点通常不含末尾 /openai', 'warn');
            }
            profileDraftCache.set(editingProfileId || 'new', { ...profileDraft });
            requestRender();
            return;
          }
        } else {
          profileDraft[k] = el.value;
        }
        profileDraftCache.set(editingProfileId || 'new', { ...profileDraft });
      };
      if (k !== 'protocol') {
        el.addEventListener('input', syncField, evOpts);
      }
      el.addEventListener('change', syncField, evOpts);
    });

    // 回车快捷保存档案（检查 !e.isComposing 防中文输入法误提交）
    rootEl.querySelectorAll('#cf-llm-name, #cf-llm-url, #cf-llm-key, #cf-llm-model').forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          rootEl.querySelector('[data-cf-llm-act="save-profile"]')?.click();
        }
      }, evOpts);
    });

    const readEditorValues = () => {
      const rawKeyInput = (rootEl.querySelector('[data-cf-llm-f="apiKey"]')?.value ?? profileDraft?.keyInputText ?? '').trim();
      let effectiveKey = '';
      if (rawKeyInput) {
        effectiveKey = rawKeyInput;
      } else if (!profileDraft?.keyCleared && isMaskedToken(profileDraft?.savedMaskedKey)) {
        effectiveKey = profileDraft.savedMaskedKey;
      }
      return {
        ...(editingProfileId && editingProfileId !== 'new' ? { id: editingProfileId } : {}),
        name: (rootEl.querySelector('[data-cf-llm-f="name"]')?.value ?? profileDraft?.name ?? '').trim() || '独立接口档案',
        providerId: profileDraft?.providerId || selectedProviderPresetId,
        protocol: rootEl.querySelector('[data-cf-llm-f="protocol"]')?.value || profileDraft?.protocol || 'openai',
        baseUrl: (rootEl.querySelector('[data-cf-llm-f="baseUrl"]')?.value ?? profileDraft?.baseUrl ?? '').trim(),
        apiKey: effectiveKey,
        model: (rootEl.querySelector('[data-cf-llm-f="model"]')?.value ?? profileDraft?.model ?? '').trim(),
        reasoningEffort: normalizeReasoningEffort(
          rootEl.querySelector('[data-cf-llm-f="reasoningEffort"]')?.value ?? profileDraft?.reasoningEffort,
          { allowInherit: false, fallback: 'auto' },
        ),
        maxTokens: (() => {
          const rawMax = Number(rootEl.querySelector('[data-cf-llm-f="maxTokens"]')?.value ?? profileDraft?.maxTokens ?? 2400);
          return Number.isFinite(rawMax) && rawMax >= 128 ? Math.floor(rawMax) : 2400;
        })(),
      };
    };

    const validateLlmDraft = (draft, { requireModel = false } = {}) => {
      if (!draft.baseUrl) {
        rootEl.querySelector('#cf-llm-url')?.focus();
        return '请先填写 Base URL 接口地址';
      }
      if (!/^https?:\/\/\S+/i.test(draft.baseUrl)) {
        rootEl.querySelector('#cf-llm-url')?.focus();
        return 'Base URL 格式无效，须以 http:// 或 https:// 开头';
      }
      if (hasBulletMaskArtifact(draft.apiKey)) {
        rootEl.querySelector('#cf-llm-key')?.focus();
        return '检测到脱敏掩码字符（••••），请输入真实 API 密钥';
      }
      if (requireModel && !draft.model) {
        rootEl.querySelector('#cf-llm-model')?.focus();
        return '请先填写或拉取 Model 模型 ID';
      }
      return '';
    };

    // 7. 独立大模型档案库动作
    rootEl.querySelectorAll('[data-cf-llm-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.cfLlmAct;
        if (!srv.llm) srv.llm = { profiles: [], slots: {} };
        if (!Array.isArray(srv.llm.profiles)) srv.llm.profiles = [];

        if (act === 'new-profile') {
          if (profileDraft && editingProfileId) {
            profileDraftCache.set(editingProfileId, { ...profileDraft });
          }
          editingProfileId = 'new';
          confirmDeleteProfileId = null;
          llmKeyVisible = false;
          llmTestStatus = null;
          fetchedModelsCache = [];
          profileDraft = profileDraftCache.get('new') || makeDraftFromPreset(selectedProviderPresetId);
          requestRender();
        } else if (act === 'close-editor') {
          profileDraftCache.delete(editingProfileId || 'new');
          editingProfileId = null;
          profileDraft = null;
          llmKeyVisible = false;
          llmTestStatus = null;
          requestRender();
        } else if (act === 'edit-profile') {
          const id = btn.dataset.id;
          const found = srv.llm.profiles.find((p) => p && p.id === id);
          if (!found) return;
          if (profileDraft && editingProfileId) {
            profileDraftCache.set(editingProfileId, { ...profileDraft });
          }
          editingProfileId = id;
          confirmDeleteProfileId = null;
          llmKeyVisible = false;
          llmTestStatus = null;
          fetchedModelsCache = [];
          const cached = profileDraftCache.get(id);
          profileDraft = cached && cached.dirty ? cached : buildDraftFromProfile(found);
          requestRender();
        } else if (act === 'ask-del-profile') {
          const id = btn.dataset.id;
          confirmDeleteProfileId = confirmDeleteProfileId === id ? null : id;
          requestRender();
        } else if (act === 'cancel-del-profile') {
          confirmDeleteProfileId = null;
          requestRender();
        } else if (act === 'confirm-del-profile') {
          const id = btn.dataset.id;
          const target = srv.llm.profiles.find((p) => p && p.id === id);
          const delName = target?.name || id;
          const prevLlm = cloneJsonSafe(srv.llm);
          srv.llm.profiles = srv.llm.profiles.filter((p) => p && p.id !== id);
          for (const k of ['writer', 'step1', 'step2', 'step3']) {
            if (srv.llm.slots?.[k] === id) srv.llm.slots[k] = 'tavern_host';
          }
          confirmDeleteProfileId = null;
          const res = await saveServerConfig({ llm: srv.llm });
          if (res?.ok === false) {
            srv.llm = prevLlm;
            requestRender();
            return;
          }
          profileDraftCache.delete(id);
          if (editingProfileId === id) {
            editingProfileId = null;
            profileDraft = null;
          }
          showToast?.(`已删除接口档案「${delName}」`, 'ok');
          syncHeader?.();
          requestRender();
        } else if (act === 'pick-preset') {
          const presetId = btn.dataset.preset;
          if (!presetId) return;
          selectedProviderPresetId = presetId;
          profileDraft = {
            ...makeDraftFromPreset(presetId),
            apiKey: profileDraft?.apiKey || '',
            savedMaskedKey: profileDraft?.savedMaskedKey || '',
            keyInputText: profileDraft?.keyInputText || '',
            keyCleared: Boolean(profileDraft?.keyCleared),
            dirty: true,
          };
          profileDraftCache.set('new', { ...profileDraft });
          fetchedModelsCache = [];
          llmTestStatus = null;
          requestRender();
        } else if (act === 'toggle-key-vis') {
          llmKeyVisible = !llmKeyVisible;
          requestRender();
        } else if (act === 'clear-key') {
          if (!profileDraft) {
            profileDraft = makeDraftFromPreset(selectedProviderPresetId);
          }
          profileDraft.apiKey = '';
          profileDraft.savedMaskedKey = '';
          profileDraft.keyInputText = '';
          profileDraft.keyCleared = true;
          profileDraft.dirty = true;
          profileDraftCache.set(editingProfileId || 'new', { ...profileDraft });
          showToast?.('已清空密钥，点击「保存档案」后生效', 'info');
          requestRender();
        } else if (act === 'fetch-models') {
          if (llmFetchBusy) return;
          const draft = readEditorValues();
          const errMsg = validateLlmDraft(draft, { requireModel: false });
          if (errMsg) {
            llmTestStatus = { ok: false, message: errMsg };
            showToast?.(errMsg, 'err');
            requestRender();
            return;
          }
          llmFetchBusy = true;
          llmTestStatus = { ok: true, busy: true, message: '正在拉取接口可用模型列表...' };
          requestRender();
          try {
            const res = await onFetchLlmModels?.(draft);
            fetchedModelsCache = Array.isArray(res?.models)
              ? res.models.map((m) => (typeof m === 'string' ? m : (m?.id || m?.name || ''))).filter(Boolean)
              : [];
            llmTestStatus = res?.ok
              ? { ok: true, message: `已拉取 ${fetchedModelsCache.length} 个模型，可在 Model 输入框下拉选择` }
              : { ok: false, message: res?.error || res?.message || '拉取模型列表失败' };
          } catch (err) {
            llmTestStatus = { ok: false, message: err.message || '拉取模型列表失败' };
          } finally {
            llmFetchBusy = false;
            requestRender();
          }
        } else if (act === 'test-profile') {
          if (llmTestBusy) return;
          const draft = readEditorValues();
          const errMsg = validateLlmDraft(draft, { requireModel: true });
          if (errMsg) {
            llmTestStatus = { ok: false, message: errMsg };
            showToast?.(errMsg, 'err');
            requestRender();
            return;
          }
          llmTestBusy = true;
          llmTestStatus = { ok: true, busy: true, message: '正在测试大模型对话连通性...' };
          requestRender();
          try {
            const res = await onTestLlmProfile?.(draft);
            llmTestStatus = res || { ok: false, message: '对话探活未返回结果' };
          } catch (err) {
            llmTestStatus = { ok: false, message: err.message || '对话探活失败' };
          } finally {
            llmTestBusy = false;
            requestRender();
            announce?.(llmTestStatus?.message || '');
          }
        } else if (act === 'save-profile') {
          const draft = readEditorValues();
          const errMsg = validateLlmDraft(draft, { requireModel: false });
          if (errMsg) {
            showToast?.(errMsg, 'err');
            return;
          }
          const prevLlm = cloneJsonSafe(srv.llm);
          const wasKeyCleared = Boolean(profileDraft?.keyCleared);
          let targetId = editingProfileId;
          if (editingProfileId === 'new') {
            const newId = `llm_${Date.now()}`;
            targetId = newId;
            srv.llm.profiles.push({ id: newId, ...draft });
          } else {
            const idx = srv.llm.profiles.findIndex((p) => p && p.id === editingProfileId);
            if (idx < 0) {
              showToast?.('未找到正在编辑的接口档案，可能已被删除，请刷新或重新新建', 'err');
              profileDraftCache.delete(editingProfileId);
              editingProfileId = null;
              profileDraft = null;
              requestRender();
              return;
            }
            srv.llm.profiles[idx] = { ...srv.llm.profiles[idx], ...draft };
          }
          const payload = {
            llm: srv.llm,
            ...(wasKeyCleared ? { _allowEmptyKeys: true } : {}),
          };
          const res = await saveServerConfig(payload);
          if (res?.ok === false) {
            srv.llm = prevLlm;
            requestRender();
            return;
          }
          profileDraftCache.delete('new');
          profileDraftCache.delete(targetId);
          editingProfileId = targetId;
          const savedFound = srv.llm.profiles.find((p) => p && p.id === targetId);
          profileDraft = savedFound ? buildDraftFromProfile(savedFound) : buildDraftFromProfile({ id: targetId, ...draft });
          showToast?.(`接口档案「${draft.name}」已保存`, 'ok');
          announce?.('大模型接口档案已保存');
          syncHeader?.();
          requestRender();
        }
      }, evOpts);
    });

    // 8. 前置创作内核（破限头）总开关、预览、重置与保存
    const jbToggleEl = rootEl.querySelector('[data-cf-jb-enabled]');
    const jbPromptEl = rootEl.querySelector('[data-cf-jb-prompt]');

    jbPromptEl?.addEventListener('input', () => {
      jbDraftDirty = true;
      jbDraftText = jbPromptEl.value;
    }, evOpts);

    const persistJailbreakConfig = async ({ nextOn, nextPrompt, successMsg }) => {
      if (!srv.llm) srv.llm = { profiles: [], slots: {} };
      const prevLlm = cloneJsonSafe(srv.llm);
      const cleanPrompt = String(nextPrompt ?? '').trim();
      srv.llm.jailbreakOn = Boolean(nextOn);
      srv.llm.jailbreakPrompt = cleanPrompt;
      srv.llm.jailbreakInitialized = true;
      const res = await saveServerConfig({ llm: srv.llm });
      if (res?.ok === false) {
        srv.llm = prevLlm;
        requestRender();
        return;
      }
      jbDraftDirty = false;
      jbDraftText = cleanPrompt;
      if (successMsg) {
        showToast?.(successMsg, 'ok');
        announce?.(successMsg);
      }
      requestRender();
    };

    jbToggleEl?.addEventListener('change', async () => {
      const nextOn = Boolean(jbToggleEl.checked);
      const curPrompt = String(jbPromptEl ? jbPromptEl.value : getJbWorkingPrompt(srv.llm || {})).trim();
      await persistJailbreakConfig({
        nextOn,
        nextPrompt: curPrompt,
        successMsg: nextOn ? '已开启写词 AI 置顶前置破限头' : '已关闭写词 AI 置顶前置破限头',
      });
    }, evOpts);

    rootEl.querySelectorAll('[data-cf-jb-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.cfJbAct;
        if (act === 'toggle-preview') {
          jbPreviewOpen = !jbPreviewOpen;
          requestRender();
        } else if (act === 'reset-default') {
          const curOn = jbToggleEl ? Boolean(jbToggleEl.checked) : (srv.llm?.jailbreakOn !== false);
          await persistJailbreakConfig({
            nextOn: curOn,
            nextPrompt: '',
            successMsg: '已清空自定义文本并恢复内置默认前置内核',
          });
        } else if (act === 'save') {
          const curOn = jbToggleEl ? Boolean(jbToggleEl.checked) : (srv.llm?.jailbreakOn !== false);
          const curPrompt = String(jbPromptEl ? jbPromptEl.value : getJbWorkingPrompt(srv.llm || {})).trim();
          await persistJailbreakConfig({
            nextOn: curOn,
            nextPrompt: curPrompt,
            successMsg: '前置创作内核设置已保存',
          });
        }
      }, evOpts);
    });
  }

  return {
    id: 'channels',
    label: '通道',
    icon: 'plug',
    render,
    wire,
  };
}
