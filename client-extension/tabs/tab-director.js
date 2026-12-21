/**
 * 绘幕 (CineFrame) v2.0 总控页签 (tabs/tab-director.js)
 * 四步流水线态势 + 快捷开拍 + 核心画风画幅检视 + 引擎高阶参数 + 导演调度 + 试拍沙盒
 */
import { svgIcon } from '../icons.js?v=2.1.1';
import {
  COMFY_SAMPLERS,
  COMFY_SCHEDULERS,
  NAI_MODELS,
  NAI_NOISE_SCHEDULES,
  NAI_SAMPLERS,
  NAI_SIZE_PRESETS,
  NAI_UC_PRESETS,
  escapeHtml,
} from '../shared.js?v=2.1.1';

const CHARACTER_SCOPE_OPTIONS = [
  { value: 'all', label: '不限（人物与空境皆可）' },
  { value: 'characters_only', label: '仅有人物登场时' },
  { value: 'female_only', label: '仅含女性角色登场时' },
  { value: 'male_only', label: '仅含男性角色登场时' },
];

const PAUSE_MODE_OPTIONS = [
  { value: 'none', label: '一气呵成' },
  { value: 'after_step2', label: '②分镜后停' },
  { value: 'after_step3', label: '③扩词后停' },
];

const ENRICHMENT_SEG_OPTIONS = [
  { value: 'restrained', label: '克制还原' },
  { value: 'cinematic', label: '电影升维' },
  { value: 'lavish', label: '华丽精绘' },
];

const PROMPT_FORMAT_SEG_OPTIONS = [
  { value: 'mixed', label: '混合双轨' },
  { value: 'tags', label: '纯标签流' },
];

const RATING_CAP_OPTIONS = [
  { value: 'S', label: 'S · 全年龄' },
  { value: 'R', label: 'R · 轻微亲密' },
  { value: 'X', label: 'X · 不设限' },
];

function cloneJsonSafe(val) {
  if (!val || typeof val !== 'object') return {};
  try {
    return structuredClone(val);
  } catch {
    return JSON.parse(JSON.stringify(val));
  }
}

function uniqueWithCurrent(list, currentVal, fallbackList = []) {
  const base = Array.isArray(list) && list.length ? list : fallbackList;
  const out = [];
  const seen = new Set();
  for (const item of base) {
    const val = String(item || '').trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  const cur = String(currentVal || '').trim();
  if (cur && !seen.has(cur)) {
    out.unshift(cur);
  }
  return out;
}

function shortNaiModel(model) {
  const raw = String(model || 'nai-diffusion-5-full');
  const hit = NAI_MODELS.find((m) => m.value === raw);
  if (hit) return hit.label.replace(/^NAI\s+/i, '');
  return raw.replace(/^nai-diffusion-/i, 'V');
}

function shortCkptName(ckpt) {
  const raw = String(ckpt || '默认模型').replace(/\.safetensors$/i, '').replace(/\.ckpt$/i, '');
  return raw.length > 18 ? `${raw.slice(0, 17)}…` : raw;
}

async function copyTextSafe(text) {
  const str = String(text || '');
  if (!str) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      /* fallback below */
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.className = 'cf-sr-only';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function createDirectorTab(uiCtx) {
  let floorInputVal = '';
  let sandboxTextVal = '';
  let sandboxDemandVal = '';
  let sandboxBusy = false;
  let sandboxResult = null;
  let paramsDirty = false;
  let naiDraft = null;
  let comfyDraft = null;

  function render() {
    const prefs = uiCtx.getPrefs();
    const srv = uiCtx.getServerConfig();
    const st = uiCtx.getState();
    const engine = uiCtx.getActiveEngine();
    const chains = uiCtx.getAllChains();
    const activeChain = uiCtx.getActiveChain();

    if (!paramsDirty || !naiDraft) naiDraft = cloneJsonSafe(srv.nai || {});
    if (!paramsDirty || !comfyDraft) comfyDraft = cloneJsonSafe(srv.comfyui || {});

    const allJobs = Array.from(st.activeJobs?.values?.() || []);
    const runningJobs = allJobs.filter((j) => j.status === 'running');
    const curJob = runningJobs[0] || allJobs[0] || null;
    const jobStep = Number(curJob?.step || 0);

    const savedNai = srv.nai || {};
    const savedComfy = srv.comfyui || {};
    const nai = naiDraft;
    const comfy = comfyDraft;
    const naiReady = Boolean(savedNai.apiKey || (Array.isArray(savedNai.keys) && savedNai.keys.length));
    const comfyReady = Boolean(savedComfy.baseUrl);
    const engineReady = engine === 'comfyui' ? comfyReady : naiReady;

    const activeWb = st.activeWorldbook;
    const wbEnabledCount = activeWb
      ? (Array.isArray(activeWb.entries)
        ? activeWb.entries.filter((e) => e && e.enabled !== false).length
        : (activeWb.enabledEntryCount ?? 0))
      : 0;
    const hasWb = Boolean(activeWb && activeWb.id);
    const step1Sub = hasWb
      ? `${activeWb.name || '未命名'} (${wbEnabledCount}条)`
      : '原卡直出';

    const step2Sub = `${uiCtx.resolveSlotLabel('step2')}${prefs.pauseMode === 'after_step2' ? ' · 暂停' : ''}`;
    const step3Sub = `${uiCtx.resolveSlotLabel('step3')}${prefs.pauseMode === 'after_step3' ? ' · 暂停' : ''}`;
    const step4Sub = engine === 'comfyui'
      ? `ComfyUI · ${shortCkptName(comfy.ckptName)}`
      : `NovelAI · ${shortNaiModel(nai.model)}`;

    const stepClass = (stepNum, extra = '') => {
      const cls = ['cf-pipe-step'];
      if (curJob) {
        if (curJob.status === `paused_step${stepNum}`) cls.push('is-paused');
        else if (jobStep === stepNum) cls.push('is-active');
        else if (jobStep > stepNum) cls.push('is-done');
      }
      if (extra) cls.push(extra);
      return cls.join(' ');
    };

    const stepDotClass = (stepNum, fallback = 'is-muted') => {
      if (curJob) {
        if (curJob.status === `paused_step${stepNum}`) return 'is-warn';
        if (jobStep === stepNum) return 'is-accent';
        if (jobStep > stepNum) return 'is-ok';
      }
      return fallback;
    };

    const sizeMode = prefs.sizeMode || prefs.resolutionMode || 'auto';
    const enrichmentLevel = prefs.enrichmentLevel || srv.enrichmentLevel || 'cinematic';
    const promptFormat = prefs.promptFormat || srv.promptFormat || 'mixed';
    const maxFrames = Number(prefs.maxFrames) === 2 ? 2 : 1;
    const contextFloors = Number.isFinite(Number(prefs.contextFloors)) ? Number(prefs.contextFloors) : 4;
    const naiModelId = String(nai.model || 'nai-diffusion-5-full');
    const isNaiV3 = naiModelId === 'nai-diffusion-3';
    const isNaiV5 = /^nai-diffusion-5\b/i.test(naiModelId);
    const rawUc = nai.ucPreset !== undefined && nai.ucPreset !== '' ? Number(nai.ucPreset) : 4;
    const ucVal = isNaiV5 ? 4 : (Number.isInteger(rawUc) && rawUc >= 0 && rawUc <= 4 ? rawUc : 4);
    const v5CompatOn = isNaiV5 || nai.v5Compat !== false;
    const ratingCapRaw = String(srv.ratingCap || 'X').trim().toUpperCase();
    const ratingCap = RATING_CAP_OPTIONS.some((o) => o.value === ratingCapRaw) ? ratingCapRaw : 'X';

    const inspectCache = uiCtx.sharedCache?.comfyInspectStatus || null;
    const ckptList = uniqueWithCurrent(
      inspectCache?.checkpoints,
      comfy.ckptName || 'NoobAI-XL-v1.1.safetensors',
      ['NoobAI-XL-v1.1.safetensors'],
    );
    const samplerList = uniqueWithCurrent(
      inspectCache?.samplers,
      comfy.samplerName || 'euler_ancestral',
      COMFY_SAMPLERS,
    );
    const schedulerList = uniqueWithCurrent(
      inspectCache?.schedulers,
      comfy.scheduler || 'normal',
      COMFY_SCHEDULERS,
    );

    const paramSummary = engine === 'comfyui'
      ? `${comfy.steps ?? 28}步 · CFG ${comfy.cfg ?? 5.5} · ${comfy.samplerName || 'euler_ancestral'}`
      : `${nai.steps ?? 28}步 · CFG ${nai.scale ?? 5.5} · ${nai.sampler || 'k_euler_ancestral'}`;

    const engineParamsOpen = uiCtx.openDetailsSet?.has('dir-engine-params') ? 'open' : '';
    const sandboxOpen = uiCtx.openDetailsSet?.has('dir-sandbox') ? 'open' : '';

    return `
      <div class="cf-stack">
        <!-- 区块 1：四步状态与快捷开拍 -->
        <section class="cf-panel" aria-label="四步状态与快捷开拍">
          <div class="cf-panel-body cf-stack--sm">
            <div class="cf-pipe" aria-label="四步流水线状态">
              <button type="button" class="${stepClass(1)}" data-cf-dir-act="goto-worldbook" title="前往世界书页签管理挂载">
                <span class="cf-pipe-name">
                  <span class="cf-dot ${stepDotClass(1, hasWb ? 'is-ok' : 'is-muted')}" aria-hidden="true"></span>
                  <span>① 挂书</span>
                </span>
                <span class="cf-pipe-sub">${escapeHtml(step1Sub)}</span>
              </button>
              <div class="${stepClass(2)}">
                <span class="cf-pipe-name">
                  <span class="cf-dot ${stepDotClass(2, 'is-muted')}" aria-hidden="true"></span>
                  <span>② 分镜</span>
                </span>
                <span class="cf-pipe-sub">${escapeHtml(step2Sub)}</span>
              </div>
              <div class="${stepClass(3)}">
                <span class="cf-pipe-name">
                  <span class="cf-dot ${stepDotClass(3, 'is-muted')}" aria-hidden="true"></span>
                  <span>③ 扩词</span>
                </span>
                <span class="cf-pipe-sub">${escapeHtml(step3Sub)}</span>
              </div>
              <div class="${stepClass(4, engineReady ? '' : 'is-warn')}">
                <span class="cf-pipe-name">
                  <span class="cf-dot ${stepDotClass(4, engineReady ? 'is-ok' : 'is-warn')}" aria-hidden="true"></span>
                  <span>④ 出图</span>
                </span>
                <span class="cf-pipe-sub">${escapeHtml(step4Sub)}</span>
              </div>
            </div>

            ${curJob ? `
              <div class="cf-subzone cf-subzone--accent cf-cluster--between" role="status">
                <span class="cf-inline">
                  <span class="cf-dot ${curJob.status?.startsWith('paused') ? 'is-warn' : 'is-accent'}" aria-hidden="true"></span>
                  <span class="cf-label">第 ${escapeHtml(jobStep || 1)} 步</span>
                  <span class="cf-meta">${escapeHtml(curJob.message || '正在执行流水线…')}</span>
                </span>
                <span class="cf-badge cf-badge--accent cf-num">进行中 ${runningJobs.length}</span>
              </div>
            ` : ''}

            <div class="cf-divider"></div>

            <div class="cf-toolbar">
              <button type="button" class="cf-btn cf-btn--primary cf-grow" data-cf-dir-act="draw-latest">
                ${svgIcon('sparkles', { size: 14 })}
                <span>为最新楼配图</span>
              </button>
              <div class="cf-inline">
                <label class="cf-sr-only" for="cf-dir-floor-num">指定楼层号</label>
                <input
                  id="cf-dir-floor-num"
                  class="cf-input cf-input--xs cf-num"
                  type="text"
                  inputmode="numeric"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                  data-cf-dir-floor
                  value="${escapeHtml(floorInputVal)}"
                  placeholder="#楼层号"
                />
                <button type="button" class="cf-btn" data-cf-dir-act="draw-floor">指定配图</button>
              </div>
            </div>
          </div>
        </section>

        <!-- 区块 2：核心画风与画幅检视 -->
        <section class="cf-panel" aria-label="画风与画幅">
          <div class="cf-panel-head">
            <h2 class="cf-panel-title">${svgIcon('palette', { size: 14 })}<span>画风与画幅</span></h2>
            <div class="cf-panel-actions">
              <span class="cf-badge cf-num">${escapeHtml(paramSummary)}</span>
            </div>
          </div>
          <div class="cf-panel-body cf-stack--sm">
            <div class="cf-row">
              <span class="cf-row-label" id="cf-dir-engine-lbl">生图引擎</span>
              <div class="cf-row-ctrl">
                <div class="cf-seg" role="group" aria-labelledby="cf-dir-engine-lbl">
                  <button type="button" class="cf-seg-btn" data-cf-dir-engine="nai" aria-pressed="${engine === 'nai'}">NovelAI</button>
                  <button type="button" class="cf-seg-btn" data-cf-dir-engine="comfyui" aria-pressed="${engine === 'comfyui'}">ComfyUI</button>
                </div>
              </div>
            </div>

            <div class="cf-row">
              <label class="cf-row-label" for="cf-dir-chain">画师串预设</label>
              <div class="cf-row-ctrl cf-inline">
                <select id="cf-dir-chain" class="cf-select cf-grow" data-cf-dir-pref="chainOverride">
                  ${chains.map((c) => `<option value="${escapeHtml(c.id)}" ${activeChain?.id === c.id ? 'selected' : ''}>${escapeHtml(c.name || c.id)}</option>`).join('')}
                </select>
                <button type="button" class="cf-icon-btn" data-cf-dir-act="goto-styles" title="编辑画师串预设" aria-label="编辑画师串预设">
                  ${svgIcon('edit', { size: 14 })}
                </button>
              </div>
            </div>

            <div class="cf-row">
              <label class="cf-row-label" for="cf-dir-size">构图画幅</label>
              <div class="cf-row-ctrl">
                <select id="cf-dir-size" class="cf-select" data-cf-dir-pref="sizeMode">
                  ${NAI_SIZE_PRESETS.map((r) => `<option value="${escapeHtml(r.value)}" ${sizeMode === r.value ? 'selected' : ''}>${escapeHtml(r.label)}</option>`).join('')}
                </select>
              </div>
            </div>

            ${sizeMode === 'custom' ? `
              <div class="cf-row">
                <span class="cf-row-label">自定义宽×高</span>
                <div class="cf-row-ctrl cf-grid-num">
                  <div class="cf-field">
                    <label class="cf-label" for="cf-dir-cw">宽度 (px)</label>
                    <input id="cf-dir-cw" class="cf-input cf-num" type="text" inputmode="numeric" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-dir-pref-num="customWidth" value="${escapeHtml(prefs.customWidth || 832)}" />
                  </div>
                  <div class="cf-field">
                    <label class="cf-label" for="cf-dir-ch">高度 (px)</label>
                    <input id="cf-dir-ch" class="cf-input cf-num" type="text" inputmode="numeric" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-dir-pref-num="customHeight" value="${escapeHtml(prefs.customHeight || 1216)}" />
                  </div>
                </div>
              </div>
            ` : ''}

            <div class="cf-divider"></div>

            <details class="cf-collapse" data-cf-det-id="dir-engine-params" ${engineParamsOpen}>
              <summary class="cf-collapse-sum">
                <span class="cf-inline">
                  ${svgIcon('sliders', { size: 13 })}
                  <span>引擎采样与高阶参数（${engine === 'comfyui' ? 'ComfyUI' : 'NovelAI'}）</span>
                </span>
                <span class="cf-inline">
                  <span class="cf-badge cf-badge--warn" data-cf-dir-params-dirty ${paramsDirty ? '' : 'hidden'}>未保存</span>
                  <span class="cf-meta cf-num">${escapeHtml(uiCtx.resolveSizeLabel())}</span>
                </span>
              </summary>

              <div class="cf-subzone cf-stack--sm">
                ${engine === 'nai' ? `
                  <div class="cf-grid-3">
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-nai-model">生图模型</label>
                      <select id="cf-dir-nai-model" class="cf-select" data-cf-nai="model">
                        ${NAI_MODELS.map((m) => `<option value="${escapeHtml(m.value)}" ${(nai.model || 'nai-diffusion-5-full') === m.value ? 'selected' : ''}>${escapeHtml(m.label)}</option>`).join('')}
                      </select>
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-nai-sampler">采样器</label>
                      <select id="cf-dir-nai-sampler" class="cf-select" data-cf-nai="sampler">
                        ${NAI_SAMPLERS.map((s) => `<option value="${escapeHtml(s.value)}" ${(nai.sampler || 'k_euler_ancestral') === s.value ? 'selected' : ''}>${escapeHtml(s.label)}</option>`).join('')}
                      </select>
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-nai-sched">噪声调度</label>
                      <select id="cf-dir-nai-sched" class="cf-select" data-cf-nai="noiseSchedule">
                        ${NAI_NOISE_SCHEDULES.map((s) => `<option value="${escapeHtml(s.value)}" ${(nai.noiseSchedule || 'karras') === s.value ? 'selected' : ''}>${escapeHtml(s.label)}</option>`).join('')}
                      </select>
                    </div>
                  </div>

                  <div class="cf-grid-num">
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-nai-steps">步数 Steps</label>
                      <input id="cf-dir-nai-steps" class="cf-input cf-num" type="text" inputmode="numeric" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-nai="steps" value="${escapeHtml(nai.steps ?? 28)}" />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-nai-scale">引导 CFG</label>
                      <input id="cf-dir-nai-scale" class="cf-input cf-num" type="text" inputmode="decimal" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-nai="scale" value="${escapeHtml(nai.scale ?? 5.5)}" />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-nai-rescale">Rescale</label>
                      <input id="cf-dir-nai-rescale" class="cf-input cf-num" type="text" inputmode="decimal" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-nai="cfgRescale" value="${escapeHtml(nai.cfgRescale ?? 0)}" />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-nai-seed">固定 Seed</label>
                      <input id="cf-dir-nai-seed" class="cf-input cf-num" type="text" inputmode="numeric" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-nai="seed" value="${escapeHtml(nai.seed ?? '')}" placeholder="留空随机" />
                    </div>
                  </div>

                  <div class="cf-row">
                    <label class="cf-row-label" for="cf-dir-nai-uc">UC 预设档位</label>
                    <div class="cf-row-ctrl">
                      <select id="cf-dir-nai-uc" class="cf-select" data-cf-nai="ucPreset" ${isNaiV5 ? 'disabled' : ''}>
                        ${NAI_UC_PRESETS.map((u) => `<option value="${u.value}" ${ucVal === u.value ? 'selected' : ''}>${escapeHtml(u.label)}</option>`).join('')}
                      </select>
                    </div>
                  </div>

                  <div class="cf-cluster">
                    <label class="cf-check">
                      <input type="checkbox" data-cf-nai-check="variety" ${nai.variety ? 'checked' : ''} />
                      <span>Variety+</span>
                    </label>
                    <label class="cf-check">
                      <input type="checkbox" data-cf-nai-check="useCoords" ${nai.useCoords !== false ? 'checked' : ''} />
                      <span>多角色坐标</span>
                    </label>
                    <label class="cf-check">
                      <input type="checkbox" data-cf-nai-check="qualityToggle" ${(!isNaiV5 && nai.qualityToggle) ? 'checked' : ''} ${isNaiV5 ? 'disabled' : ''} />
                      <span>官方画质词</span>
                    </label>
                    <label class="cf-check">
                      <input type="checkbox" data-cf-nai-check="v5Compat" ${v5CompatOn ? 'checked' : ''} ${isNaiV5 ? 'disabled' : ''} />
                      <span>V5 中转净化</span>
                    </label>
                    ${isNaiV3 ? `
                      <label class="cf-check">
                        <input type="checkbox" data-cf-nai-check="smea" ${nai.smea ? 'checked' : ''} />
                        <span>SMEA</span>
                      </label>
                      <label class="cf-check">
                        <input type="checkbox" data-cf-nai-check="dyn" ${nai.dyn ? 'checked' : ''} />
                        <span>DYN</span>
                      </label>
                    ` : ''}
                  </div>
                  ${isNaiV5 ? `
                    <p class="cf-hint">当前使用 NAI V5 双轨模型：将自动采用无预设 (4) 并关闭官方画质词，严格匹配 V5 推理与中转契约。</p>
                  ` : (v5CompatOn ? `
                    <p class="cf-hint">已开启「V5 中转净化」：生图时将统一使用无预设 (4) 并关闭官方画质词，以兼容 V5 / 中转站接口；如需自选 UC 预设或官方画质词，请取消勾选。</p>
                  ` : '')}
                ` : `
                  <div class="cf-grid-3">
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-comfy-ckpt">Checkpoint</label>
                      <select id="cf-dir-comfy-ckpt" class="cf-select" data-cf-comfy="ckptName">
                        ${ckptList.map((ck) => `<option value="${escapeHtml(ck)}" ${comfy.ckptName === ck ? 'selected' : ''}>${escapeHtml(ck)}</option>`).join('')}
                      </select>
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-comfy-sampler">采样器</label>
                      <select id="cf-dir-comfy-sampler" class="cf-select" data-cf-comfy="samplerName">
                        ${samplerList.map((s) => `<option value="${escapeHtml(s)}" ${(comfy.samplerName || 'euler_ancestral') === s ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
                      </select>
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-comfy-sched">调度器</label>
                      <select id="cf-dir-comfy-sched" class="cf-select" data-cf-comfy="scheduler">
                        ${schedulerList.map((s) => `<option value="${escapeHtml(s)}" ${(comfy.scheduler || 'normal') === s ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
                      </select>
                    </div>
                  </div>

                  <div class="cf-grid-num">
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-comfy-steps">步数 Steps</label>
                      <input id="cf-dir-comfy-steps" class="cf-input cf-num" type="text" inputmode="numeric" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-comfy="steps" value="${escapeHtml(comfy.steps ?? 28)}" />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-comfy-cfg">CFG 引导</label>
                      <input id="cf-dir-comfy-cfg" class="cf-input cf-num" type="text" inputmode="decimal" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-comfy="cfg" value="${escapeHtml(comfy.cfg ?? 5.5)}" />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-comfy-seed">固定 Seed</label>
                      <input id="cf-dir-comfy-seed" class="cf-input cf-num" type="text" inputmode="numeric" autocorrect="off" autocapitalize="none" spellcheck="false" data-cf-comfy="seed" value="${escapeHtml(comfy.seed ?? '')}" placeholder="留空随机" />
                    </div>
                  </div>

                  <div class="cf-cluster">
                    <label class="cf-check">
                      <input type="checkbox" data-cf-comfy-check="useBreakSeparator" ${comfy.useBreakSeparator !== false ? 'checked' : ''} />
                      <span>BREAK 多角色分段</span>
                    </label>
                  </div>
                `}

                <div class="cf-cluster--between">
                  <span class="cf-hint" data-cf-dir-params-hint>${paramsDirty ? '参数已改动，请保存生效' : '修改后点击保存同步至服务端'}</span>
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-dir-act="save-engine-params">
                    ${svgIcon('save', { size: 13 })}
                    <span>保存引擎参数</span>
                  </button>
                </div>
              </div>
            </details>
          </div>
        </section>

        <!-- 区块 3：导演调度与自动化 -->
        <section class="cf-panel" aria-label="导演调度与自动化">
          <div class="cf-panel-head">
            <h2 class="cf-panel-title">${svgIcon('sliders', { size: 14 })}<span>导演调度与自动化</span></h2>
            <div class="cf-panel-actions">
              <span class="cf-meta">修改即时生效</span>
            </div>
          </div>
          <div class="cf-panel-body cf-stack--sm">
            <div class="cf-grid-2">
              <label class="cf-switch">
                <input type="checkbox" data-cf-dir-check="autoIllustrate" ${prefs.autoIllustrate ? 'checked' : ''} />
                <span>自动随楼配图</span>
              </label>
              <label class="cf-switch">
                <input type="checkbox" data-cf-dir-check="showFloatingDock" ${prefs.showFloatingDock !== false ? 'checked' : ''} />
                <span>显示桌面悬浮球</span>
              </label>
            </div>

            <div class="cf-divider"></div>

            <div class="cf-row">
              <span class="cf-row-label" id="cf-dir-pos-lbl">插图位置</span>
              <div class="cf-row-ctrl">
                <div class="cf-seg" role="group" aria-labelledby="cf-dir-pos-lbl">
                  <button type="button" class="cf-seg-btn" data-cf-dir-seg="insertPosition" data-val="anchor" aria-pressed="${(prefs.insertPosition || 'anchor') === 'anchor'}">正文锚点</button>
                  <button type="button" class="cf-seg-btn" data-cf-dir-seg="insertPosition" data-val="bottom" aria-pressed="${prefs.insertPosition === 'bottom'}">楼层底部</button>
                </div>
              </div>
            </div>

            <div class="cf-row">
              <label class="cf-row-label" for="cf-dir-scope">出图角色范围</label>
              <div class="cf-row-ctrl">
                <select id="cf-dir-scope" class="cf-select" data-cf-dir-pref="characterScope">
                  ${CHARACTER_SCOPE_OPTIONS.map((o) => `<option value="${escapeHtml(o.value)}" ${(prefs.characterScope || 'all') === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
                </select>
              </div>
            </div>

            <div class="cf-row">
              <span class="cf-row-label" id="cf-dir-rating-lbl">内容分级上限</span>
              <div class="cf-row-ctrl">
                <div class="cf-seg" role="group" aria-labelledby="cf-dir-rating-lbl">
                  ${RATING_CAP_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-dir-srv-seg="ratingCap" data-val="${escapeHtml(o.value)}" aria-pressed="${ratingCap === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                </div>
              </div>
            </div>

            <div class="cf-row">
              <span class="cf-row-label" id="cf-dir-pause-lbl">审片暂停点</span>
              <div class="cf-row-ctrl">
                <div class="cf-seg" role="group" aria-labelledby="cf-dir-pause-lbl">
                  ${PAUSE_MODE_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-dir-seg="pauseMode" data-val="${escapeHtml(o.value)}" aria-pressed="${(prefs.pauseMode || 'none') === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                </div>
              </div>
            </div>

            <div class="cf-row">
              <span class="cf-row-label" id="cf-dir-enrich-lbl">润色丰富度</span>
              <div class="cf-row-ctrl">
                <div class="cf-seg" role="group" aria-labelledby="cf-dir-enrich-lbl">
                  ${ENRICHMENT_SEG_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-dir-seg="enrichmentLevel" data-val="${escapeHtml(o.value)}" aria-pressed="${enrichmentLevel === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                </div>
              </div>
            </div>

            <div class="cf-row">
              <span class="cf-row-label" id="cf-dir-pfmt-lbl">提示词格式</span>
              <div class="cf-row-ctrl">
                <div class="cf-seg" role="group" aria-labelledby="cf-dir-pfmt-lbl">
                  ${PROMPT_FORMAT_SEG_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-dir-seg="promptFormat" data-val="${escapeHtml(o.value)}" aria-pressed="${promptFormat === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                </div>
              </div>
            </div>

            <div class="cf-row">
              <span class="cf-row-label" id="cf-dir-frames-lbl">单楼上限张数</span>
              <div class="cf-row-ctrl">
                <div class="cf-seg" role="group" aria-labelledby="cf-dir-frames-lbl">
                  <button type="button" class="cf-seg-btn cf-num" data-cf-dir-seg="maxFrames" data-val="1" aria-pressed="${maxFrames === 1}">1 张</button>
                  <button type="button" class="cf-seg-btn cf-num" data-cf-dir-seg="maxFrames" data-val="2" aria-pressed="${maxFrames === 2}">2 张</button>
                </div>
              </div>
            </div>

            <div class="cf-row">
              <label class="cf-row-label" for="cf-dir-ctx-floors">上下文参考楼数</label>
              <div class="cf-row-ctrl">
                <select id="cf-dir-ctx-floors" class="cf-select cf-num" data-cf-dir-pref="contextFloors">
                  ${[0, 1, 2, 3, 4, 5, 6].map((n) => `<option value="${n}" ${contextFloors === n ? 'selected' : ''}>${n === 0 ? '仅本楼' : `前 ${n} 楼`}</option>`).join('')}
                </select>
              </div>
            </div>
          </div>
        </section>

        <!-- 区块 4：可折叠试拍沙盒 -->
        <section class="cf-panel" aria-label="试拍沙盒">
          <div class="cf-panel-body">
            <details class="cf-collapse" data-cf-det-id="dir-sandbox" ${sandboxOpen}>
              <summary class="cf-collapse-sum">
                <span class="cf-inline">
                  ${svgIcon('play', { size: 13 })}
                  <span>试拍沙盒</span>
                </span>
                <span class="cf-inline">
                  <span class="cf-meta">独立试跑不改聊天记录</span>
                </span>
              </summary>

              <div class="cf-subzone cf-stack--sm">
                <div class="cf-field">
                  <label class="cf-label" for="cf-dir-sb-text">测试剧情片段</label>
                  <textarea
                    id="cf-dir-sb-text"
                    class="cf-textarea cf-textarea--md"
                    data-cf-sb="text"
                    placeholder="输入一段剧情描写，例如：黄昏时分，书房百叶窗透进斜阳，她靠在旧木书桌边低头翻看泛黄信笺…"
                  >${escapeHtml(sandboxTextVal)}</textarea>
                </div>

                <div class="cf-field">
                  <label class="cf-label" for="cf-dir-sb-demand">补充要求（可选）</label>
                  <div class="cf-inline">
                    <input
                      id="cf-dir-sb-demand"
                      class="cf-input cf-grow"
                      type="text"
                      data-cf-sb="demand"
                      value="${escapeHtml(sandboxDemandVal)}"
                      placeholder="例如：半身特写、暖逆光电影感"
                    />
                    <button type="button" class="cf-btn cf-btn--soft" data-cf-dir-act="run-sandbox" ${sandboxBusy ? 'disabled' : ''}>
                      ${svgIcon('play', { size: 13 })}
                      <span>${sandboxBusy ? '试拍中…' : '试拍'}</span>
                    </button>
                  </div>
                </div>

                ${sandboxResult ? renderSandboxResultHtml(sandboxResult) : ''}
              </div>
            </details>
          </div>
        </section>
      </div>
    `;
  }

  function renderSandboxResultHtml(res) {
    if (res.error) {
      return `
        <div class="cf-banner is-err" role="alert">
          <span class="cf-inline">${svgIcon('alert', { size: 14 })}<span>${escapeHtml(res.error)}</span></span>
        </div>
      `;
    }
    if (res.skipped) {
      return `
        <div class="cf-banner is-warn" role="status">
          <span class="cf-inline">${svgIcon('info', { size: 14 })}<span>${escapeHtml(res.reason || '按当前出图角色范围已跳过本段试拍')}</span></span>
        </div>
      `;
    }
    return `
      <div class="cf-stack--sm">
        <div class="cf-cluster--between">
          <span class="cf-badge cf-badge--ok">试拍完成</span>
          ${res.prompt ? `
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-dir-act="copy-sandbox-prompt">
              ${svgIcon('copy', { size: 12 })}
              <span>复制 Prompt</span>
            </button>
          ` : ''}
        </div>
        ${res.imageUrl ? `<img class="cf-media-img" src="${escapeHtml(res.imageUrl)}" alt="沙盒试拍生成预览" />` : ''}
        ${res.prompt ? `<pre class="cf-mono-pre">${escapeHtml(res.prompt)}</pre>` : ''}
      </div>
    `;
  }

  function wire(rootEl, { signal } = {}) {
    const opts = signal ? { signal } : undefined;
    const prefs = uiCtx.getPrefs();
    const srv = uiCtx.getServerConfig();

    const markParamsDirty = () => {
      if (paramsDirty) return;
      paramsDirty = true;
      const badge = rootEl.querySelector('[data-cf-dir-params-dirty]');
      if (badge) badge.hidden = false;
      const hint = rootEl.querySelector('[data-cf-dir-params-hint]');
      if (hint) hint.textContent = '参数已改动，请保存生效';
    };

    // 1. 跳转世界书 / 画师串
    rootEl.querySelector('[data-cf-dir-act="goto-worldbook"]')?.addEventListener('click', () => {
      uiCtx.switchTab('worldbook');
    }, opts);
    rootEl.querySelector('[data-cf-dir-act="goto-styles"]')?.addEventListener('click', () => {
      uiCtx.switchTab('styles');
    }, opts);

    // 2. 快捷开拍与指定楼层配图
    const floorInp = rootEl.querySelector('[data-cf-dir-floor]');
    floorInp?.addEventListener('input', () => {
      floorInputVal = floorInp.value;
    }, opts);

    rootEl.querySelector('[data-cf-dir-act="draw-latest"]')?.addEventListener('click', () => {
      uiCtx.closeDialog();
      uiCtx.deps.onTriggerDraw?.({});
    }, opts);

    const triggerFloorDraw = () => {
      const cleaned = String(floorInp?.value ?? '').trim().replace(/^#/, '');
      if (cleaned === '') {
        uiCtx.showToast?.('请输入有效的楼层号（从 0 开始）', 'err');
        floorInp?.focus();
        return;
      }
      const n = Number(cleaned);
      if (!Number.isInteger(n) || n < 0) {
        uiCtx.showToast?.('请输入有效的楼层号（从 0 开始）', 'err');
        floorInp?.focus();
        return;
      }
      const chat = window.SillyTavern?.getContext?.()?.chat;
      if (!Array.isArray(chat) || chat.length === 0) {
        uiCtx.showToast?.('当前没有聊天记录可供配图', 'err');
        return;
      }
      if (n >= chat.length) {
        uiCtx.showToast?.(`楼层号 #${n} 超出当前聊天范围（有效范围 0~${chat.length - 1}）`, 'err');
        floorInp?.focus();
        return;
      }
      uiCtx.closeDialog();
      uiCtx.deps.onTriggerDraw?.({ mesId: n });
    };

    rootEl.querySelector('[data-cf-dir-act="draw-floor"]')?.addEventListener('click', triggerFloorDraw, opts);
    floorInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        triggerFloorDraw();
      }
    }, opts);

    // 3. 生图引擎实时切换（调用 uiCtx.setActiveEngine）
    rootEl.querySelectorAll('[data-cf-dir-engine]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextEng = btn.dataset.cfDirEngine;
        if (!nextEng || nextEng === uiCtx.getActiveEngine()) return;
        await uiCtx.setActiveEngine?.(nextEng);
        uiCtx.syncHeader?.();
        uiCtx.render();
      }, opts);
    });

    // 4. 下拉偏好（画师串、画幅、角色范围、上下文楼数）
    rootEl.querySelectorAll('[data-cf-dir-pref]').forEach((el) => {
      el.addEventListener('change', async () => {
        const key = el.dataset.cfDirPref;
        const raw = el.value;
        if (key === 'sizeMode') {
          prefs.sizeMode = raw;
          prefs.resolutionMode = raw;
          uiCtx.savePrefs();
          uiCtx.render();
          return;
        }
        const prevPrefVal = prefs[key];
        prefs[key] = key === 'contextFloors' ? Number(raw) : raw;
        uiCtx.savePrefs();
        if (key === 'chainOverride') {
          const prevChainId = srv.activeChainId;
          srv.activeChainId = raw;
          const res = await uiCtx.saveServerConfig({ activeChainId: raw });
          if (res?.ok === false) {
            srv.activeChainId = prevChainId;
            prefs[key] = prevPrefVal;
            uiCtx.savePrefs();
            uiCtx.render();
          }
        }
      }, opts);
    });

    // 5. 自定义宽高数字输入
    rootEl.querySelectorAll('[data-cf-dir-pref-num]').forEach((el) => {
      el.addEventListener('input', () => {
        const key = el.dataset.cfDirPrefNum;
        const rawStr = String(el.value ?? '').trim();
        if (!rawStr) return;
        const n = Number(rawStr);
        if (Number.isFinite(n) && n >= 64 && n <= 4096) {
          prefs[key] = Math.round(n);
          uiCtx.savePrefs();
        }
      }, opts);
    });

    // 6. 引擎高阶参数（隔离草稿编辑，不直改 srv 活对象）
    rootEl.querySelectorAll('[data-cf-nai]').forEach((el) => {
      const apply = () => {
        if (!naiDraft) naiDraft = cloneJsonSafe(srv.nai || {});
        const k = el.dataset.cfNai;
        if (k === 'steps') {
          const raw = el.value.trim();
          naiDraft.steps = raw === '' ? 28 : Math.max(1, Math.min(50, Number(raw) || 28));
        } else if (k === 'scale' || k === 'cfgRescale') {
          const raw = el.value.trim();
          naiDraft[k] = raw === '' ? '' : Number(raw);
        } else if (k === 'ucPreset') {
          const n = Number(el.value);
          naiDraft.ucPreset = Number.isInteger(n) && n >= 0 && n <= 4 ? n : 4;
        } else if (k === 'model') {
          naiDraft.model = el.value;
          markParamsDirty();
          uiCtx.render();
          return;
        } else {
          naiDraft[k] = el.value.trim();
        }
        markParamsDirty();
      };
      if (el.tagName !== 'SELECT') {
        el.addEventListener('input', apply, opts);
      }
      el.addEventListener('change', apply, opts);
    });

    rootEl.querySelectorAll('[data-cf-nai-check]').forEach((el) => {
      el.addEventListener('change', () => {
        if (!naiDraft) naiDraft = cloneJsonSafe(srv.nai || {});
        const key = el.dataset.cfNaiCheck;
        naiDraft[key] = Boolean(el.checked);
        markParamsDirty();
        if (key === 'v5Compat') {
          uiCtx.render();
        }
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-comfy]').forEach((el) => {
      const apply = () => {
        if (!comfyDraft) comfyDraft = cloneJsonSafe(srv.comfyui || {});
        const k = el.dataset.cfComfy;
        comfyDraft[k] = (k === 'steps' || k === 'cfg') ? (Number(el.value) || el.value) : el.value;
        markParamsDirty();
      };
      if (el.tagName !== 'SELECT') {
        el.addEventListener('input', apply, opts);
      }
      el.addEventListener('change', apply, opts);
    });

    rootEl.querySelectorAll('[data-cf-comfy-check]').forEach((el) => {
      el.addEventListener('change', () => {
        if (!comfyDraft) comfyDraft = cloneJsonSafe(srv.comfyui || {});
        comfyDraft[el.dataset.cfComfyCheck] = Boolean(el.checked);
        markParamsDirty();
      }, opts);
    });

    rootEl.querySelector('[data-cf-dir-act="save-engine-params"]')?.addEventListener('click', async () => {
      const curSrv = uiCtx.getServerConfig();
      const draftModel = String(naiDraft?.model || curSrv.nai?.model || 'nai-diffusion-5-full');
      const savingV5 = /^nai-diffusion-5\b/i.test(draftModel);
      const nextNai = {
        ...(curSrv.nai || {}),
        ...(naiDraft ? {
          model: naiDraft.model,
          sampler: naiDraft.sampler,
          noiseSchedule: naiDraft.noiseSchedule,
          steps: naiDraft.steps,
          scale: naiDraft.scale,
          cfgRescale: naiDraft.cfgRescale,
          seed: naiDraft.seed,
          ucPreset: savingV5 ? 4 : naiDraft.ucPreset,
          variety: naiDraft.variety,
          useCoords: naiDraft.useCoords,
          qualityToggle: savingV5 ? false : naiDraft.qualityToggle,
          v5Compat: savingV5 ? true : naiDraft.v5Compat,
          smea: naiDraft.smea,
          dyn: naiDraft.dyn,
        } : {}),
      };
      const nextComfy = {
        ...(curSrv.comfyui || {}),
        ...(comfyDraft ? {
          ckptName: comfyDraft.ckptName,
          samplerName: comfyDraft.samplerName,
          scheduler: comfyDraft.scheduler,
          steps: comfyDraft.steps,
          cfg: comfyDraft.cfg,
          seed: comfyDraft.seed,
          useBreakSeparator: comfyDraft.useBreakSeparator,
        } : {}),
      };
      const res = await uiCtx.saveServerConfig({ nai: nextNai, comfyui: nextComfy });
      if (res?.ok === false) return;
      paramsDirty = false;
      const latestSrv = uiCtx.getServerConfig();
      naiDraft = cloneJsonSafe(latestSrv.nai || {});
      comfyDraft = cloneJsonSafe(latestSrv.comfyui || {});
      uiCtx.showToast?.('引擎参数已保存', 'ok');
      uiCtx.announce?.('引擎参数已保存');
      uiCtx.render();
    }, opts);

    // 7. 导演调度开关与分段控件（prefs.* 与服务端同步项）
    rootEl.querySelectorAll('[data-cf-dir-srv-seg]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.cfDirSrvSeg;
        const val = btn.dataset.val;
        const curSrv = uiCtx.getServerConfig();
        if (curSrv[key] === val) return;
        const prevVal = curSrv[key];
        curSrv[key] = val;
        const res = await uiCtx.saveServerConfig({ [key]: val });
        if (res?.ok === false) {
          curSrv[key] = prevVal;
          uiCtx.render();
          return;
        }
        uiCtx.showToast?.(`内容分级上限已设为 ${val}`, 'ok');
        uiCtx.render();
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-dir-check]').forEach((el) => {
      el.addEventListener('change', () => {
        prefs[el.dataset.cfDirCheck] = Boolean(el.checked);
        uiCtx.savePrefs();
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-dir-seg]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.cfDirSeg;
        const raw = btn.dataset.val;
        const val = key === 'maxFrames' ? Number(raw) : raw;
        if (prefs[key] === val) return;
        const prevPrefVal = prefs[key];
        prefs[key] = val;
        uiCtx.savePrefs();

        if (key === 'pauseMode') {
          const prevPause = srv.reviewPauseStage;
          srv.reviewPauseStage = raw;
          const res = await uiCtx.saveServerConfig({ reviewPauseStage: raw });
          if (res?.ok === false) {
            srv.reviewPauseStage = prevPause;
            prefs[key] = prevPrefVal;
            uiCtx.savePrefs();
          }
        } else if (key === 'enrichmentLevel' || key === 'promptFormat') {
          const prevVal = srv[key];
          srv[key] = raw;
          const res = await uiCtx.saveServerConfig({
            enrichmentLevel: prefs.enrichmentLevel || srv.enrichmentLevel || 'cinematic',
            promptFormat: prefs.promptFormat || srv.promptFormat || 'mixed',
          });
          if (res?.ok === false) {
            srv[key] = prevVal;
            prefs[key] = prevPrefVal;
            uiCtx.savePrefs();
          }
        }
        uiCtx.render();
      }, opts);
    });

    // 8. 试拍沙盒
    const sbTextEl = rootEl.querySelector('[data-cf-sb="text"]');
    const sbDemandEl = rootEl.querySelector('[data-cf-sb="demand"]');
    sbTextEl?.addEventListener('input', () => {
      sandboxTextVal = sbTextEl.value;
    }, opts);
    sbDemandEl?.addEventListener('input', () => {
      sandboxDemandVal = sbDemandEl.value;
    }, opts);

    const runSandbox = async () => {
      if (sandboxBusy) return;
      if (!sandboxTextVal.trim()) {
        uiCtx.showToast?.('请先输入测试剧情片段', 'err');
        sbTextEl?.focus();
        return;
      }
      sandboxBusy = true;
      sandboxResult = null;
      uiCtx.render();
      try {
        sandboxResult = await uiCtx.deps.onRunSandbox?.({
          text: sandboxTextVal,
          userDemand: sandboxDemandVal,
        });
      } catch (err) {
        sandboxResult = { error: err?.message || '试拍执行失败' };
      } finally {
        sandboxBusy = false;
        uiCtx.render();
      }
    };

    rootEl.querySelector('[data-cf-dir-act="run-sandbox"]')?.addEventListener('click', runSandbox, opts);
    sbDemandEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        runSandbox();
      }
    }, opts);

    rootEl.querySelector('[data-cf-dir-act="copy-sandbox-prompt"]')?.addEventListener('click', async () => {
      const ok = await copyTextSafe(sandboxResult?.prompt || '');
      uiCtx.showToast?.(ok ? '已复制最终 Prompt' : '复制失败，请手动选取', ok ? 'ok' : 'err');
    }, opts);
  }

  return {
    id: 'director',
    label: '总控',
    icon: 'film',
    render,
    wire,
  };
}
