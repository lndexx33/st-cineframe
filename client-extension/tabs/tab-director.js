/**
 * 绘幕 (CineFrame) v2.0 总控页签 (tabs/tab-director.js)
 * 四步流水线态势 + 快捷开拍 + 核心画风画幅检视 + 引擎高阶参数 + 导演调度 + 试拍沙盒
 */
import { svgIcon } from '../icons.js?v=2.1.7';
import {
  CHARACTER_SCOPE_OPTIONS,
  COMFY_SAMPLERS,
  COMFY_SCHEDULERS,
  NAI_MODELS,
  NAI_NOISE_SCHEDULES,
  NAI_SAMPLERS,
  NAI_SIZE_PRESETS,
  NAI_UC_PRESETS,
  SHOT_PRESETS,
  escapeHtml,
  isWbCharacterScope,
  normalizeCharacterScope,
  normalizeGeneralCharacterScope,
  normalizeMaxFrames,
  normalizeWbCharacterScope,
} from '../shared.js?v=2.1.7';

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

const WIZARD_MODE_OPTIONS = [
  { value: 'html', label: '纯正则 · 零代码' },
  { value: 'iframe', label: '小手机 · iframe 跨帧' },
  { value: 'js', label: '助手脚本 · 简写 JS' },
];

const WIZARD_RATIO_OPTIONS = [
  { value: 'landscape', label: '横屏封面 3:2' },
  { value: '16:9', label: '宽屏 16:9' },
  { value: 'portrait', label: '竖屏立绘 2:3' },
  { value: 'square', label: '方形头像 1:1' },
];

const WIZARD_TRIGGER_OPTIONS = [
  { value: 'auto', label: '随楼自动出图' },
  { value: 'click', label: '玩家点击出图' },
];

const WIZARD_UI_OPTIONS = [
  { value: 'compact', label: '悬浮微栏' },
  { value: 'frameless', label: '纯净无框' },
  { value: 'full', label: '完整底栏' },
];

const WIZARD_ASPECT_MAP = {
  landscape: '3 / 2',
  '16:9': '16 / 9',
  portrait: '2 / 3',
  square: '1 / 1',
};

function sanitizeSlotAttrValue(raw) {
  return String(raw || '').trim().replace(/["'<>`]/g, '');
}

function escapeRegexLiteral(raw) {
  return String(raw || '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function generateUuidV4() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
}

function buildHtmlSlotTag(draft, { withTextPlaceholder = false } = {}) {
  const slotId = sanitizeSlotAttrValue(draft?.slotId);
  const ratio = WIZARD_RATIO_OPTIONS.some((o) => o.value === draft?.ratio) ? draft.ratio : 'landscape';
  const ui = WIZARD_UI_OPTIONS.some((o) => o.value === draft?.ui) ? draft.ui : 'compact';
  const isAuto = draft?.trigger === 'auto';
  const attrs = [slotId ? `data-cf-slot="${slotId}"` : 'data-cf-slot'];
  if (isAuto) attrs.push('data-cf-auto');
  attrs.push(`data-cf-ratio="${ratio}"`);
  attrs.push(`data-cf-ui="${ui}"`);
  if (withTextPlaceholder) attrs.push('data-cf-text="$1"');
  return `<div ${attrs.join(' ')}></div>`;
}

function buildWizardSnippet(draft) {
  const mode = draft?.mode || 'html';
  const slotId = sanitizeSlotAttrValue(draft?.slotId);
  const ratio = WIZARD_RATIO_OPTIONS.some((o) => o.value === draft?.ratio) ? draft.ratio : 'landscape';
  if (mode === 'iframe') {
    const jsSlot = slotId || 'slot_1';
    const aspect = WIZARD_ASPECT_MAP[ratio] || '3 / 2';
    return [
      `<div id="cf-box" style="aspect-ratio: ${aspect};">`,
      `  <img id="cf-img" hidden alt="剧情配图" style="width:100%;height:100%;object-fit:cover;" />`,
      `  <button type="button" id="cf-btn">生成配图</button>`,
      `</div>`,
      `<script>`,
      `(() => {`,
      `  const SLOT = '${jsSlot}';`,
      `  const img = document.getElementById('cf-img');`,
      `  const btn = document.getElementById('cf-btn');`,
      `  btn.onclick = () => {`,
      `    btn.disabled = true; btn.textContent = '绘制中…';`,
      `    window.parent.postMessage({ type: 'cineframe:draw-slot', slotId: SLOT, text: '画面描述', ratio: '${ratio}' }, '*');`,
      `  };`,
      `  window.addEventListener('message', (e) => {`,
      `    const d = e.data;`,
      `    if (!d || d.type !== 'cineframe:slot-state' || (d.slotId ?? d.slotGroupId) !== SLOT) return;`,
      `    if ((d.status === 'filled' || d.hasImage) && d.imageUrl) {`,
      `      img.src = d.imageUrl; img.hidden = false; btn.hidden = true;`,
      `    } else if (d.status === 'running') {`,
      `      btn.disabled = true; btn.textContent = d.message || '绘制中…';`,
      `    } else if (d.status === 'error') {`,
      `      btn.disabled = false; btn.textContent = d.error || '重试配图';`,
      `    }`,
      `  });`,
      `  window.parent.postMessage({ type: 'cineframe:get-slot', slotId: SLOT }, '*');`,
      `})();`,
      `</script>`,
    ].join('\n');
  }
  if (mode === 'js') {
    const jsSlot = slotId || 'forum_cover';
    return `window.CineFrame?.drawSlot('${jsSlot}', '画面描述', { ratio: '${ratio}' });`;
  }
  return buildHtmlSlotTag(draft, { withTextPlaceholder: false });
}

function buildTavernRegexScript(draft) {
  const slotId = sanitizeSlotAttrValue(draft?.slotId);
  const rawPrefix = String(draft?.prefix ?? '').trim() || '插图';
  const escapedPrefix = escapeRegexLiteral(rawPrefix);
  const nameSuffix = slotId || rawPrefix;
  return {
    id: generateUuidV4(),
    scriptName: `绘幕内嵌画框 · ${nameSuffix}`,
    findRegex: `/\\[${escapedPrefix}\\s*[:：]\\s*([^\\]]+?)\\]/g`,
    replaceString: buildHtmlSlotTag(draft, { withTextPlaceholder: true }),
    trimStrings: [],
    placement: [2],
    disabled: false,
    markdownOnly: true,
    promptOnly: false,
    runOnEdit: true,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
  };
}

function getHostRegexTarget() {
  try {
    const ctx = window.SillyTavern?.getContext?.();
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext !== 'object') return null;
    const disabled = Array.isArray(ext.disabledExtensions) ? ext.disabledExtensions : [];
    if (disabled.includes('regex') || !Array.isArray(ext.regex)) return null;
    return { ctx, list: ext.regex };
  } catch {
    return null;
  }
}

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
  let reviewDraftJobId = '';
  let reviewStoryboardDraft = null;
  let reviewExpandedDraft = null;
  const wizardDraft = {
    mode: 'html',
    ratio: 'landscape',
    trigger: 'click',
    ui: 'compact',
    slotId: 'forum_cover',
    prefix: '插图',
  };

  function normalizeStoryboardForEditor(rawSb) {
    const src = rawSb && typeof rawSb === 'object' ? cloneJsonSafe(rawSb) : {};
    const rawFrames = Array.isArray(src.frames)
      ? src.frames
      : (Array.isArray(rawSb) ? cloneJsonSafe(rawSb) : (Object.keys(src).length ? [src] : []));
    const frames = rawFrames.map((f, idx) => {
      const frame = f && typeof f === 'object' ? f : {};
      const cam = frame.camera && typeof frame.camera === 'object' ? frame.camera : {};
      const env = frame.environment && typeof frame.environment === 'object' ? frame.environment : {};
      const rawSubs = Array.isArray(frame.subjects)
        ? frame.subjects
        : (Array.isArray(frame.characters) ? frame.characters : []);
      const subjects = rawSubs.map((s, sIdx) => ({
        ...(s && typeof s === 'object' ? s : {}),
        name: String(s?.name || `角色${sIdx + 1}`),
        wardrobe_plan: String(s?.wardrobe_plan || s?.outfit_desc || s?.outfit || ''),
        kinematic_completion: String(s?.kinematic_completion || s?.posture_and_hands || s?.action || ''),
        micro_expression: String(s?.micro_expression || s?.expression_and_gaze || s?.expression || ''),
      }));
      return {
        ...frame,
        frame_id: String(frame.frame_id || `f${idx + 1}`),
        title: String(frame.title || `瞬间定格 ${idx + 1}`),
        anchor_quote: String(frame.anchor_quote || frame.anchorText || ''),
        camera: {
          ...cam,
          shot: String(cam.shot || frame.shot || ''),
          angle: String(cam.angle || ''),
        },
        environment: {
          ...env,
          location: String(env.location || frame.environment_zh || ''),
          lighting: String(env.lighting || ''),
        },
        interaction_desc: String(frame.interaction_desc || frame.scene_zh || ''),
        subjects,
      };
    });
    return {
      skipped: false,
      skip_reason: '',
      ...(Array.isArray(rawSb) ? {} : src),
      frames,
    };
  }

  function normalizeExpandedForEditor(rawExp, rawSb) {
    const sb = normalizeStoryboardForEditor(rawSb);
    const rawArr = Array.isArray(rawExp)
      ? cloneJsonSafe(rawExp)
      : (Array.isArray(rawExp?.frames) ? cloneJsonSafe(rawExp.frames) : (rawExp && typeof rawExp === 'object' ? [cloneJsonSafe(rawExp)] : []));
    return rawArr.map((ef, idx) => {
      const f = ef && typeof ef === 'object' ? ef : {};
      const sbFrame = sb.frames[idx] || sb.frames[0] || {};
      const rawChars = Array.isArray(f.char_captions)
        ? f.char_captions
        : (Array.isArray(f.characters) ? f.characters : []);
      const charCaptions = rawChars.map((cc, cIdx) => {
        const txt = String(cc?.char_caption ?? cc?.caption ?? cc?.prompt ?? '');
        const name = String(cc?.name || sbFrame.subjects?.[cIdx]?.name || `角色 #${cIdx + 1}`);
        return {
          ...(cc && typeof cc === 'object' ? cc : {}),
          name,
          char_caption: txt,
          prompt: txt,
        };
      });
      const neg = String(f.negative_prompt ?? f.negativePrompt ?? f.negative_extra ?? '');
      return {
        ...f,
        frame_id: String(f.frame_id || sbFrame.frame_id || `f${idx + 1}`),
        title: String(f.title || sbFrame.title || `瞬间定格 ${idx + 1}`),
        base_caption: String(f.base_caption ?? f.baseCaption ?? f.positive ?? ''),
        char_captions: charCaptions,
        characters: charCaptions,
        negative_prompt: neg,
        negative_extra: neg,
      };
    });
  }

  function syncReviewDraft(curJob) {
    if (!curJob || !curJob.status?.startsWith('paused')) {
      reviewDraftJobId = '';
      reviewStoryboardDraft = null;
      reviewExpandedDraft = null;
      return;
    }
    if (curJob.jobId !== reviewDraftJobId) {
      reviewDraftJobId = curJob.jobId;
      reviewStoryboardDraft = curJob.status === 'paused_step2'
        ? (curJob._draftStoryboard ? cloneJsonSafe(curJob._draftStoryboard) : normalizeStoryboardForEditor(curJob.storyboard))
        : null;
      reviewExpandedDraft = curJob.status === 'paused_step3'
        ? (curJob._draftExpandedFrames ? cloneJsonSafe(curJob._draftExpandedFrames) : normalizeExpandedForEditor(curJob.expandedFrames, curJob.storyboard))
        : null;
    }
  }

  function renderActiveTaskOrReviewHtml(curJob, runningJobs, errItems) {
    if (curJob && curJob.status === 'running') {
      const sec = Math.max(0, Math.floor((Date.now() - (curJob.startedAt || Date.now())) / 1000));
      const floorText = Number.isInteger(curJob.mesId) && curJob.mesId >= 0 ? `#第 ${curJob.mesId} 楼` : '沙盒';
      return `
        <div class="cf-subzone cf-subzone--accent cf-stack--xs" role="status" aria-live="polite" data-cf-dir-active-job="${escapeHtml(curJob.jobId)}">
          <div class="cf-cluster--between">
            <span class="cf-inline">
              <span class="cf-dot is-accent" aria-hidden="true"></span>
              <span class="cf-badge">${escapeHtml(floorText)}</span>
              <span class="cf-label">第 ${escapeHtml(curJob.step || 1)} 步</span>
              ${runningJobs.length > 1 ? `<span class="cf-badge cf-num">队列 ${runningJobs.length}</span>` : ''}
            </span>
            <span class="cf-cluster">
              <span class="cf-badge cf-badge--accent cf-num" data-cf-dir-elapsed>${sec}s</span>
              <button type="button" class="cf-btn cf-btn--sm cf-btn--danger" data-cf-dir-act="cancel-job" data-job-id="${escapeHtml(curJob.jobId)}">
                ${svgIcon('stop', { size: 12 })}<span>取消生成</span>
              </button>
            </span>
          </div>
          <span class="cf-meta">${escapeHtml(curJob.message || '正在执行流水线…')}</span>
        </div>
      `;
    }

    if (curJob && curJob.status === 'paused_step2') {
      const sb = reviewStoryboardDraft || normalizeStoryboardForEditor(curJob.storyboard);
      const floorText = Number.isInteger(curJob.mesId) && curJob.mesId >= 0 ? `#第 ${curJob.mesId} 楼` : '当前楼层';
      return `
        <div class="cf-subzone cf-subzone--warn cf-stack--sm" role="region" aria-label="分镜审片确认">
          <div class="cf-cluster--between">
            <span class="cf-inline">
              <span class="cf-dot is-warn" aria-hidden="true"></span>
              <span class="cf-badge cf-badge--warn">② 待审片</span>
              <span class="cf-badge">${escapeHtml(floorText)}</span>
              <span class="cf-meta">可微调分镜后再扩词出图</span>
            </span>
          </div>
          ${sb.frames.map((frame, fIdx) => {
            const shotVal = String(frame.camera?.shot || '');
            const hasPreset = SHOT_PRESETS.some((p) => p.value === shotVal);
            return `
              <div class="cf-stack--xs" data-cf-rev2-frame-box="${fIdx}">
                ${sb.frames.length > 1 ? `<span class="cf-label">第 ${fIdx + 1} 帧</span>` : ''}
                <div class="cf-grid-2">
                  <div class="cf-field">
                    <label class="cf-label" for="cf-rev2-title-${fIdx}">帧标题</label>
                    <input id="cf-rev2-title-${fIdx}" class="cf-input" type="text" data-cf-rev2-frame="${fIdx}" data-cf-rev2-field="title" value="${escapeHtml(frame.title || '')}" />
                  </div>
                  <div class="cf-field">
                    <label class="cf-label" for="cf-rev2-shot-${fIdx}">景别机位</label>
                    <select id="cf-rev2-shot-${fIdx}" class="cf-select" data-cf-rev2-frame="${fIdx}" data-cf-rev2-field="shot">
                      ${SHOT_PRESETS.map((p) => `<option value="${escapeHtml(p.value)}" ${shotVal === p.value ? 'selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}
                      ${shotVal && !hasPreset ? `<option value="${escapeHtml(shotVal)}" selected>${escapeHtml(shotVal)}</option>` : ''}
                    </select>
                  </div>
                </div>
                <div class="cf-grid-2">
                  <div class="cf-field">
                    <label class="cf-label" for="cf-rev2-anchor-${fIdx}">正文锚点原句</label>
                    <input id="cf-rev2-anchor-${fIdx}" class="cf-input" type="text" data-cf-rev2-frame="${fIdx}" data-cf-rev2-field="anchor_quote" value="${escapeHtml(frame.anchor_quote || '')}" />
                  </div>
                  <div class="cf-field">
                    <label class="cf-label" for="cf-rev2-loc-${fIdx}">环境与光影</label>
                    <input id="cf-rev2-loc-${fIdx}" class="cf-input" type="text" data-cf-rev2-frame="${fIdx}" data-cf-rev2-field="location" value="${escapeHtml(frame.environment?.location || '')}" />
                  </div>
                </div>
                <div class="cf-field">
                  <label class="cf-label" for="cf-rev2-desc-${fIdx}">画面与互动描写</label>
                  <textarea id="cf-rev2-desc-${fIdx}" class="cf-textarea cf-textarea--sm" data-cf-rev2-frame="${fIdx}" data-cf-rev2-field="interaction_desc">${escapeHtml(frame.interaction_desc || '')}</textarea>
                </div>
                ${(frame.subjects || []).map((sub, sIdx) => `
                  <div class="cf-grid-3" data-cf-rev2-sub-box="${fIdx}:${sIdx}">
                    <div class="cf-field">
                      <label class="cf-label" for="cf-rev2-act-${fIdx}-${sIdx}">${escapeHtml(sub.name)} · 动作姿态</label>
                      <input id="cf-rev2-act-${fIdx}-${sIdx}" class="cf-input" type="text" data-cf-rev2-sub="${fIdx}:${sIdx}" data-cf-rev2-sfield="action" value="${escapeHtml(sub.kinematic_completion || '')}" />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-rev2-outfit-${fIdx}-${sIdx}">${escapeHtml(sub.name)} · 衣着穿搭</label>
                      <input id="cf-rev2-outfit-${fIdx}-${sIdx}" class="cf-input" type="text" data-cf-rev2-sub="${fIdx}:${sIdx}" data-cf-rev2-sfield="outfit" value="${escapeHtml(sub.wardrobe_plan || '')}" />
                    </div>
                    <div class="cf-field">
                      <label class="cf-label" for="cf-rev2-exp-${fIdx}-${sIdx}">${escapeHtml(sub.name)} · 神态表情</label>
                      <input id="cf-rev2-exp-${fIdx}-${sIdx}" class="cf-input" type="text" data-cf-rev2-sub="${fIdx}:${sIdx}" data-cf-rev2-sfield="expression" value="${escapeHtml(sub.micro_expression || '')}" />
                    </div>
                  </div>
                `).join('')}
              </div>
            `;
          }).join('<div class="cf-divider"></div>')}
          <div class="cf-field">
            <label class="cf-label" for="cf-rev2-demand">附加画面需求 (可选)</label>
            <input id="cf-rev2-demand" class="cf-input" type="text" data-cf-rev-demand="${escapeHtml(curJob.jobId)}" value="${escapeHtml(curJob.userDemand || '')}" placeholder="例如：雨夜打伞、特写眼神、暖色调光影..." />
          </div>
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-dir-act="confirm-step2" data-job-id="${escapeHtml(curJob.jobId)}">
              ${svgIcon('play', { size: 12 })}<span>确认并继续扩词出图</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-dir-act="rerun-step2" data-job-id="${escapeHtml(curJob.jobId)}">
              ${svgIcon('refresh', { size: 12 })}<span>重跑分镜</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-dir-act="cancel-job" data-job-id="${escapeHtml(curJob.jobId)}">取消</button>
          </div>
        </div>
      `;
    }

    if (curJob && curJob.status === 'paused_step3') {
      const frames = reviewExpandedDraft || normalizeExpandedForEditor(curJob.expandedFrames, curJob.storyboard);
      const floorText = Number.isInteger(curJob.mesId) && curJob.mesId >= 0 ? `#第 ${curJob.mesId} 楼` : '当前楼层';
      return `
        <div class="cf-subzone cf-subzone--warn cf-stack--sm" role="region" aria-label="提示词审阅确认">
          <div class="cf-cluster--between">
            <span class="cf-inline">
              <span class="cf-dot is-warn" aria-hidden="true"></span>
              <span class="cf-badge cf-badge--warn">③ 待审词</span>
              <span class="cf-badge">${escapeHtml(floorText)}</span>
              <span class="cf-meta">可编辑双轨英文提示词后再出图</span>
            </span>
          </div>
          ${frames.map((frame, fIdx) => `
            <div class="cf-stack--xs" data-cf-rev3-frame-box="${fIdx}">
              ${frames.length > 1 ? `<span class="cf-label">第 ${fIdx + 1} 帧 · ${escapeHtml(frame.title || '')}</span>` : ''}
              <div class="cf-field">
                <label class="cf-label" for="cf-rev3-base-${fIdx}">主画面词 (base_caption)</label>
                <textarea id="cf-rev3-base-${fIdx}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-rev3-frame="${fIdx}" data-cf-rev3-field="base_caption" autocorrect="off" autocapitalize="none" spellcheck="false">${escapeHtml(frame.base_caption || '')}</textarea>
              </div>
              ${(frame.char_captions || []).map((ch, cIdx) => `
                <div class="cf-field">
                  <label class="cf-label" for="cf-rev3-char-${fIdx}-${cIdx}">${escapeHtml(ch.name || `角色 #${cIdx + 1}`)} (char_caption)</label>
                  <textarea id="cf-rev3-char-${fIdx}-${cIdx}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-rev3-char="${fIdx}:${cIdx}" autocorrect="off" autocapitalize="none" spellcheck="false">${escapeHtml(ch.char_caption || '')}</textarea>
                </div>
              `).join('')}
              <div class="cf-field">
                <label class="cf-label" for="cf-rev3-neg-${fIdx}">负面排除词 (negative_prompt)</label>
                <textarea id="cf-rev3-neg-${fIdx}" class="cf-textarea cf-textarea--sm cf-mono" data-cf-rev3-frame="${fIdx}" data-cf-rev3-field="negative_prompt" autocorrect="off" autocapitalize="none" spellcheck="false">${escapeHtml(frame.negative_prompt || '')}</textarea>
              </div>
            </div>
          `).join('<div class="cf-divider"></div>')}
          <div class="cf-field">
            <label class="cf-label" for="cf-rev3-demand">附加画面需求 (可选)</label>
            <input id="cf-rev3-demand" class="cf-input" type="text" data-cf-rev-demand="${escapeHtml(curJob.jobId)}" value="${escapeHtml(curJob.userDemand || '')}" placeholder="继续或退回重扩词时保留的画面要求..." />
          </div>
          <div class="cf-cluster">
            <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-dir-act="confirm-step3" data-job-id="${escapeHtml(curJob.jobId)}">
              ${svgIcon('play', { size: 12 })}<span>确认并开始出图</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-dir-act="rerun-step3" data-job-id="${escapeHtml(curJob.jobId)}">
              ${svgIcon('refresh', { size: 12 })}<span>退回重扩词</span>
            </button>
            <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-dir-act="cancel-job" data-job-id="${escapeHtml(curJob.jobId)}">取消</button>
          </div>
        </div>
      `;
    }

    if (errItems.length > 0) {
      const latestFirst = errItems.slice().reverse();
      return latestFirst.map((err) => {
        const floorText = Number.isInteger(err.mesId) && err.mesId >= 0 ? `#第 ${err.mesId} 楼` : '配图任务';
        return `
          <div class="cf-banner is-err" role="alert">
            <div class="cf-inline cf-grow">
              ${svgIcon('alert', { size: 15 })}
              <div class="cf-stack--xs cf-grow">
                <span class="cf-inline">
                  <strong class="cf-label">配图失败</strong>
                  <span class="cf-badge cf-badge--err">${escapeHtml(floorText)}</span>
                </span>
                <span class="cf-meta">${escapeHtml(err.message || '未知错误')}</span>
              </div>
            </div>
            <div class="cf-cluster">
              <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-dir-act="retry-err" data-err-key="${escapeHtml(err.key)}">
                ${svgIcon('refresh', { size: 12 })}<span>立即重试</span>
              </button>
              <button type="button" class="cf-btn cf-btn--sm cf-btn--ghost" data-cf-dir-act="dismiss-err" data-err-key="${escapeHtml(err.key)}">忽略</button>
            </div>
          </div>
        `;
      }).join('');
    }

    return '';
  }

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
    const pausedJobs = allJobs.filter((j) => j.status?.startsWith('paused'));
    const curJob = runningJobs[0] || pausedJobs[0] || null;
    const errItems = Array.from(st.inlineErrors?.values?.() || []);
    const jobStep = Number(curJob?.step || 0);
    syncReviewDraft(curJob);

    const savedNai = srv.nai || {};
    const savedComfy = srv.comfyui || {};
    const nai = naiDraft;
    const comfy = comfyDraft;
    const naiReady = Boolean(savedNai.apiKey || (Array.isArray(savedNai.keys) && savedNai.keys.length));
    const comfyReady = Boolean(savedComfy.baseUrl);
    const engineReady = engine === 'comfyui' ? comfyReady : naiReady;

    const activeWb = (st.wbDirty && st.editingWorldbook?.id && st.activeWorldbook?.id === st.editingWorldbook.id)
      ? st.editingWorldbook
      : st.activeWorldbook;
    const wbEnabledCount = activeWb
      ? (Array.isArray(activeWb.entries)
        ? activeWb.entries.filter((e) => e && e.enabled !== false).length
        : (activeWb.enabledEntryCount ?? 0))
      : 0;
    const hasWb = Boolean(activeWb && activeWb.id);
    const wbDirtySuffix = st.wbDirty ? ' · 草稿未保存' : '';
    const step1Sub = hasWb
      ? `${activeWb.name || '未命名'} (${wbEnabledCount}条)${wbDirtySuffix}`
      : `原卡直出${wbDirtySuffix}`;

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
    const maxFrames = normalizeMaxFrames(prefs.maxFrames, 1);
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
    const slotWizardOpen = uiCtx.openDetailsSet?.has('dir-slot-wizard') ? 'open' : '';
    const wizMode = wizardDraft.mode || 'html';
    const wizRatio = wizardDraft.ratio || 'landscape';
    const wizTrigger = wizardDraft.trigger || 'click';
    const wizUi = wizardDraft.ui || 'compact';
    const wizSnippet = buildWizardSnippet(wizardDraft);
    const wizPrefixDisplay = String(wizardDraft.prefix ?? '').trim() || '插图';
    const wizSlotClean = sanitizeSlotAttrValue(wizardDraft.slotId);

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

            ${renderActiveTaskOrReviewHtml(curJob, runningJobs, errItems)}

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

            <div class="cf-stack--xs">
              <label class="cf-switch">
                <input type="checkbox" data-cf-dir-check="allowCardAutoSlots" ${prefs.allowCardAutoSlots !== false ? 'checked' : ''} />
                <span>响应卡片自动画框</span>
              </label>
              <p class="cf-hint">允许角色卡内嵌的自动画框在最新楼随剧情出图（单楼最多自动 2 框）</p>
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
                  ${CHARACTER_SCOPE_OPTIONS.map((o) => `<option value="${escapeHtml(o.value)}" ${normalizeCharacterScope(prefs.characterScope, 'all') === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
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
                  ${[1, 2, 3, 4].map((n) => `<button type="button" class="cf-seg-btn cf-num" data-cf-dir-seg="maxFrames" data-val="${n}" aria-pressed="${maxFrames === n}">${n} 张</button>`).join('')}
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

        <!-- 区块 5：角色卡内嵌画框向导 -->
        <section class="cf-panel" aria-label="角色卡内嵌画框向导">
          <div class="cf-panel-body">
            <details class="cf-collapse" data-cf-det-id="dir-slot-wizard" ${slotWizardOpen}>
              <summary class="cf-collapse-sum">
                <span class="cf-inline">
                  ${svgIcon('code', { size: 13 })}
                  <span>角色卡内嵌画框向导</span>
                </span>
                <span class="cf-inline">
                  <span class="cf-meta">三档代码生成与正则导出</span>
                </span>
              </summary>

              <div class="cf-subzone cf-stack--sm">
                <div class="cf-row">
                  <span class="cf-row-label" id="cf-dir-wiz-mode-lbl">接入方式</span>
                  <div class="cf-row-ctrl">
                    <div class="cf-seg" role="group" aria-labelledby="cf-dir-wiz-mode-lbl">
                      ${WIZARD_MODE_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-wiz-seg="mode" data-val="${escapeHtml(o.value)}" aria-pressed="${wizMode === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                    </div>
                  </div>
                </div>

                <div class="cf-row">
                  <span class="cf-row-label" id="cf-dir-wiz-ratio-lbl">画幅比例</span>
                  <div class="cf-row-ctrl">
                    <div class="cf-seg" role="group" aria-labelledby="cf-dir-wiz-ratio-lbl">
                      ${WIZARD_RATIO_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-wiz-seg="ratio" data-val="${escapeHtml(o.value)}" aria-pressed="${wizRatio === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                    </div>
                  </div>
                </div>

                ${wizMode === 'html' ? `
                  <div class="cf-row">
                    <span class="cf-row-label" id="cf-dir-wiz-trig-lbl">触发时机</span>
                    <div class="cf-row-ctrl">
                      <div class="cf-seg" role="group" aria-labelledby="cf-dir-wiz-trig-lbl">
                        ${WIZARD_TRIGGER_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-wiz-seg="trigger" data-val="${escapeHtml(o.value)}" aria-pressed="${wizTrigger === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                      </div>
                    </div>
                  </div>

                  <div class="cf-row">
                    <span class="cf-row-label" id="cf-dir-wiz-ui-lbl">画框外观</span>
                    <div class="cf-row-ctrl">
                      <div class="cf-seg" role="group" aria-labelledby="cf-dir-wiz-ui-lbl">
                        ${WIZARD_UI_OPTIONS.map((o) => `<button type="button" class="cf-seg-btn" data-cf-wiz-seg="ui" data-val="${escapeHtml(o.value)}" aria-pressed="${wizUi === o.value}">${escapeHtml(o.label)}</button>`).join('')}
                      </div>
                    </div>
                  </div>
                ` : ''}

                <div class="${wizMode === 'html' ? 'cf-grid-2' : 'cf-field'}">
                  <div class="cf-field">
                    <label class="cf-label" for="cf-dir-wiz-slot">槽位名称（可选）</label>
                    <input
                      id="cf-dir-wiz-slot"
                      class="cf-input cf-mono"
                      type="text"
                      autocorrect="off"
                      autocapitalize="none"
                      spellcheck="false"
                      data-cf-wiz-input="slotId"
                      value="${escapeHtml(wizardDraft.slotId)}"
                      placeholder="留空自动编号，如 forum_cover"
                    />
                    <p class="cf-hint" data-cf-wiz-slot-hint>${wizSlotClean ? '同一楼层多个画框请使用不同槽位名称' : '已留空：运行时将由绘幕自动按序编号'}</p>
                  </div>

                  ${wizMode === 'html' ? `
                    <div class="cf-field">
                      <label class="cf-label" for="cf-dir-wiz-prefix">正文触发前缀</label>
                      <input
                        id="cf-dir-wiz-prefix"
                        class="cf-input"
                        type="text"
                        data-cf-wiz-input="prefix"
                        value="${escapeHtml(wizardDraft.prefix)}"
                        placeholder="插图"
                      />
                      <p class="cf-hint" data-cf-wiz-prefix-hint>匹配 [${escapeHtml(wizPrefixDisplay)}: 画面描述]，导出正则自动注入画面文本</p>
                    </div>
                  ` : ''}
                </div>

                <div class="cf-field">
                  <div class="cf-field-head">
                    <span class="cf-label">接入代码预览</span>
                    <span class="cf-meta">${wizMode === 'html' ? '嵌入卡片或正则替换目标' : (wizMode === 'iframe' ? '贴入小手机 iframe 页面' : '在脚本中直接调用')}</span>
                  </div>
                  <pre class="cf-kb-pre" data-cf-wiz-code tabindex="0">${escapeHtml(wizSnippet)}</pre>
                </div>

                <div class="cf-cluster">
                  <button type="button" class="cf-btn cf-btn--sm cf-btn--primary" data-cf-dir-act="wiz-copy-code">
                    ${svgIcon('copy', { size: 12 })}
                    <span>复制接入代码</span>
                  </button>
                  ${wizMode === 'html' ? `
                    <button type="button" class="cf-btn cf-btn--sm cf-btn--soft" data-cf-dir-act="wiz-download-regex">
                      ${svgIcon('download', { size: 12 })}
                      <span>下载酒馆正则 JSON</span>
                    </button>
                    <button type="button" class="cf-btn cf-btn--sm" data-cf-dir-act="wiz-apply-regex">
                      ${svgIcon('plug', { size: 12 })}
                      <span>一键写入酒馆正则</span>
                    </button>
                  ` : ''}
                </div>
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

    // 1b. 在线任务取消 / 分镜与提示词审片编辑 / 报错重试与忽略
    rootEl.querySelectorAll('[data-cf-dir-act="cancel-job"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const jid = btn.dataset.jobId;
        if (!jid) return;
        uiCtx.deps.onCancelJob?.(jid);
        uiCtx.showToast?.('已取消配图', 'info');
      }, opts);
    });

    const touchCurrentPausedJob = (jobId = reviewDraftJobId) => {
      if (!jobId) return;
      const curJob = uiCtx.getState()?.activeJobs?.get?.(jobId);
      if (curJob && curJob.status?.startsWith?.('paused')) {
        curJob.pausedAt = Date.now();
        if (curJob.status === 'paused_step2' && reviewStoryboardDraft) {
          curJob._draftStoryboard = reviewStoryboardDraft;
        } else if (curJob.status === 'paused_step3' && reviewExpandedDraft) {
          curJob._draftExpandedFrames = reviewExpandedDraft;
        }
      }
      uiCtx.deps?.touchPausedJob?.(jobId);
    };

    rootEl.querySelectorAll('[data-cf-rev-demand]').forEach((el) => {
      const syncDemand = () => {
        const jid = el.dataset.cfRevDemand || reviewDraftJobId;
        const curJob = uiCtx.getState()?.activeJobs?.get?.(jid);
        if (curJob) {
          curJob.userDemand = el.value;
          touchCurrentPausedJob(jid);
        }
      };
      el.addEventListener('input', syncDemand, opts);
      el.addEventListener('change', syncDemand, opts);
    });

    rootEl.querySelectorAll('[data-cf-rev2-frame]').forEach((el) => {
      const syncField = () => {
        if (!reviewStoryboardDraft?.frames) return;
        const fIdx = Number(el.dataset.cfRev2Frame);
        const field = el.dataset.cfRev2Field;
        const frame = reviewStoryboardDraft.frames[fIdx];
        if (!frame) return;
        if (field === 'shot') {
          frame.shot = el.value;
          frame.camera = { ...(frame.camera || {}), shot: el.value };
        } else if (field === 'location') {
          frame.environment_zh = el.value;
          frame.environment = { ...(frame.environment || {}), location: el.value };
        } else if (field === 'interaction_desc') {
          frame.interaction_desc = el.value;
          frame.scene_zh = el.value;
        } else {
          frame[field] = el.value;
        }
        touchCurrentPausedJob(reviewDraftJobId);
      };
      el.addEventListener('input', syncField, opts);
      el.addEventListener('change', syncField, opts);
    });

    rootEl.querySelectorAll('[data-cf-rev2-sub]').forEach((el) => {
      const syncSub = () => {
        if (!reviewStoryboardDraft?.frames) return;
        const [fIdxStr, sIdxStr] = String(el.dataset.cfRev2Sub || '').split(':');
        const sub = reviewStoryboardDraft.frames[Number(fIdxStr)]?.subjects?.[Number(sIdxStr)];
        if (!sub) return;
        const sf = el.dataset.cfRev2Sfield;
        const val = el.value;
        if (sf === 'action') {
          sub.kinematic_completion = val;
          sub.posture_and_hands = val;
          sub.action = val;
        } else if (sf === 'outfit') {
          sub.wardrobe_plan = val;
          sub.outfit_desc = val;
          sub.outfit = val;
        } else if (sf === 'expression') {
          sub.micro_expression = val;
          sub.expression_and_gaze = val;
          sub.expression = val;
        }
        touchCurrentPausedJob(reviewDraftJobId);
      };
      el.addEventListener('input', syncSub, opts);
      el.addEventListener('change', syncSub, opts);
    });

    rootEl.querySelector('[data-cf-dir-act="confirm-step2"]')?.addEventListener('click', (e) => {
      const jid = e.currentTarget.dataset.jobId;
      const job = uiCtx.getState()?.activeJobs?.get?.(jid);
      if (!job) {
        uiCtx.showToast?.('该审片任务已超时或已结束，请重新发起配图', 'warn');
        requestRender();
        return;
      }
      touchCurrentPausedJob(jid);
      const demandEl = rootEl.querySelector(`[data-cf-rev-demand="${jid}"]`);
      const nextDemand = demandEl ? demandEl.value : (job.userDemand || '');
      const editedSb = reviewStoryboardDraft || job._draftStoryboard || normalizeStoryboardForEditor(job.storyboard);
      uiCtx.deps.onContinueFromStep2?.({
        jobId: jid,
        mesId: job.mesId,
        swipeId: job.swipeId,
        slotGroupId: job.slotGroupId,
        userDemand: nextDemand,
        seed: job.seed ?? '',
        storyboard: cloneJsonSafe(editedSb),
      });
    }, opts);

    rootEl.querySelector('[data-cf-dir-act="rerun-step2"]')?.addEventListener('click', (e) => {
      const jid = e.currentTarget.dataset.jobId;
      const job = uiCtx.getState()?.activeJobs?.get?.(jid);
      if (!job) {
        uiCtx.showToast?.('该审片任务已超时或已结束，请重新发起配图', 'warn');
        requestRender();
        return;
      }
      touchCurrentPausedJob(jid);
      const demandEl = rootEl.querySelector(`[data-cf-rev-demand="${jid}"]`);
      const nextDemand = demandEl ? demandEl.value : (job.userDemand || '');
      const editedSb = reviewStoryboardDraft || job._draftStoryboard || normalizeStoryboardForEditor(job.storyboard);
      uiCtx.deps.onRerunStep2?.({
        jobId: jid,
        mesId: job.mesId,
        swipeId: job.swipeId,
        slotGroupId: job.slotGroupId,
        userDemand: nextDemand,
        seed: job.seed ?? '',
        storyboard: cloneJsonSafe(editedSb),
      });
    }, opts);

    rootEl.querySelectorAll('[data-cf-rev3-frame]').forEach((el) => {
      el.addEventListener('input', () => {
        if (!Array.isArray(reviewExpandedDraft)) return;
        const fIdx = Number(el.dataset.cfRev3Frame);
        const field = el.dataset.cfRev3Field;
        const frame = reviewExpandedDraft[fIdx];
        if (!frame) return;
        if (field === 'negative_prompt') {
          frame.negative_prompt = el.value;
          frame.negative_extra = el.value;
        } else {
          frame[field] = el.value;
        }
        touchCurrentPausedJob(reviewDraftJobId);
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-rev3-char]').forEach((el) => {
      el.addEventListener('input', () => {
        if (!Array.isArray(reviewExpandedDraft)) return;
        const [fIdxStr, cIdxStr] = String(el.dataset.cfRev3Char || '').split(':');
        const frame = reviewExpandedDraft[Number(fIdxStr)];
        const cc = frame?.char_captions?.[Number(cIdxStr)];
        if (cc) {
          cc.char_caption = el.value;
          cc.prompt = el.value;
        }
        if (frame?.characters?.[Number(cIdxStr)]) {
          frame.characters[Number(cIdxStr)].char_caption = el.value;
          frame.characters[Number(cIdxStr)].prompt = el.value;
        }
        touchCurrentPausedJob(reviewDraftJobId);
      }, opts);
    });

    rootEl.querySelector('[data-cf-dir-act="confirm-step3"]')?.addEventListener('click', (e) => {
      const jid = e.currentTarget.dataset.jobId;
      const job = uiCtx.getState()?.activeJobs?.get?.(jid);
      if (!job) {
        uiCtx.showToast?.('该审片任务已超时或已结束，请重新发起配图', 'warn');
        requestRender();
        return;
      }
      touchCurrentPausedJob(jid);
      const demandEl = rootEl.querySelector(`[data-cf-rev-demand="${jid}"]`);
      const nextDemand = demandEl ? demandEl.value : (job.userDemand || '');
      const editedFrames = reviewExpandedDraft || job._draftExpandedFrames || normalizeExpandedForEditor(job.expandedFrames, job.storyboard);
      uiCtx.deps.onContinueFromStep3?.({
        jobId: jid,
        mesId: job.mesId,
        swipeId: job.swipeId,
        slotGroupId: job.slotGroupId,
        userDemand: nextDemand,
        seed: job.seed ?? '',
        storyboard: job.storyboard,
        expandedFrames: cloneJsonSafe(editedFrames),
      });
    }, opts);

    rootEl.querySelector('[data-cf-dir-act="rerun-step3"]')?.addEventListener('click', (e) => {
      const jid = e.currentTarget.dataset.jobId;
      const job = uiCtx.getState()?.activeJobs?.get?.(jid);
      if (!job) {
        uiCtx.showToast?.('该审片任务已超时或已结束，请重新发起配图', 'warn');
        requestRender();
        return;
      }
      touchCurrentPausedJob(jid);
      const demandEl = rootEl.querySelector(`[data-cf-rev-demand="${jid}"]`);
      const nextDemand = demandEl ? demandEl.value : (job.userDemand || '');
      uiCtx.deps.onRerunStep3?.({
        jobId: jid,
        mesId: job.mesId,
        swipeId: job.swipeId,
        slotGroupId: job.slotGroupId,
        userDemand: nextDemand,
        seed: job.seed ?? '',
        storyboard: job.storyboard,
      });
    }, opts);

    rootEl.querySelectorAll('[data-cf-dir-act="retry-err"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.errKey;
        const errItem = uiCtx.getState()?.inlineErrors?.get?.(key);
        if (errItem) uiCtx.deps.onRetryError?.(errItem);
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-dir-act="dismiss-err"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.errKey;
        if (key) uiCtx.deps.onDismissError?.(key);
      }, opts);
    });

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
        if (key === 'characterScope') {
          const nextScope = normalizeCharacterScope(raw, 'all');
          if (!isWbCharacterScope(nextScope)) {
            prefs.prevGeneralCharacterScope = normalizeGeneralCharacterScope(nextScope, 'all');
          } else {
            prefs.prevWbCharacterScope = normalizeWbCharacterScope(nextScope, 'wb_enabled_solo');
          }
          prefs.characterScope = nextScope;
          uiCtx.savePrefs();
          uiCtx.render();
          return;
        } else {
          prefs[key] = key === 'contextFloors' ? Number(raw) : raw;
        }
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
        const val = key === 'maxFrames' ? normalizeMaxFrames(raw, 1) : raw;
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

    // 9. 角色卡内嵌画框向导
    const syncWizardPreviewDom = () => {
      const codeEl = rootEl.querySelector('[data-cf-wiz-code]');
      if (codeEl) codeEl.textContent = buildWizardSnippet(wizardDraft);
      const slotHintEl = rootEl.querySelector('[data-cf-wiz-slot-hint]');
      if (slotHintEl) {
        slotHintEl.textContent = sanitizeSlotAttrValue(wizardDraft.slotId)
          ? '同一楼层多个画框请使用不同槽位名称'
          : '已留空：运行时将由绘幕自动按序编号';
      }
      const prefixHintEl = rootEl.querySelector('[data-cf-wiz-prefix-hint]');
      if (prefixHintEl) {
        const p = String(wizardDraft.prefix ?? '').trim() || '插图';
        prefixHintEl.textContent = `匹配 [${p}: 画面描述]，导出正则自动注入画面文本`;
      }
    };

    rootEl.querySelectorAll('[data-cf-wiz-seg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.cfWizSeg;
        const val = btn.dataset.val;
        if (!key || wizardDraft[key] === val) return;
        wizardDraft[key] = val;
        uiCtx.render();
      }, opts);
    });

    rootEl.querySelectorAll('[data-cf-wiz-input]').forEach((el) => {
      el.addEventListener('input', () => {
        const key = el.dataset.cfWizInput;
        if (!key) return;
        wizardDraft[key] = el.value;
        syncWizardPreviewDom();
      }, opts);
    });

    rootEl.querySelector('[data-cf-dir-act="wiz-copy-code"]')?.addEventListener('click', async () => {
      const ok = await copyTextSafe(buildWizardSnippet(wizardDraft));
      uiCtx.showToast?.(ok ? '已复制接入代码' : '复制失败，请手动选取', ok ? 'ok' : 'err');
    }, opts);

    const downloadWizardRegexJson = () => {
      const scriptObj = buildTavernRegexScript(wizardDraft);
      const rawTag = sanitizeSlotAttrValue(wizardDraft.slotId) || String(wizardDraft.prefix ?? '').trim() || 'slot';
      const safeFile = rawTag.replace(/[\\/:*?"<>|\s]+/g, '_').toLowerCase() || 'slot';
      if (typeof uiCtx.downloadJsonFile === 'function') {
        uiCtx.downloadJsonFile(`cineframe-regex-${safeFile}.json`, scriptObj);
        return true;
      }
      return false;
    };

    rootEl.querySelector('[data-cf-dir-act="wiz-download-regex"]')?.addEventListener('click', () => {
      if (downloadWizardRegexJson()) {
        uiCtx.showToast?.('已生成酒馆正则 JSON 文件', 'ok');
      } else {
        uiCtx.showToast?.('当前环境不支持触发文件下载', 'err');
      }
    }, opts);

    rootEl.querySelector('[data-cf-dir-act="wiz-apply-regex"]')?.addEventListener('click', () => {
      const target = getHostRegexTarget();
      if (!target) {
        const downloaded = downloadWizardRegexJson();
        uiCtx.showToast?.(
          downloaded ? '当前酒馆未启用原生正则扩展，已自动转为下载 JSON' : '当前酒馆未启用原生正则扩展',
          'warn',
        );
        return;
      }
      const scriptObj = buildTavernRegexScript(wizardDraft);
      const idx = target.list.findIndex((s) => s && s.scriptName === scriptObj.scriptName);
      if (idx >= 0) {
        if (target.list[idx].id) scriptObj.id = target.list[idx].id;
        target.list[idx] = scriptObj;
      } else {
        target.list.push(scriptObj);
      }
      target.ctx.saveSettingsDebounced?.();
      uiCtx.showToast?.(
        idx >= 0 ? '已更新酒馆全局正则，刷新楼层或新消息生效' : '已写入酒馆全局正则，刷新楼层或新消息生效',
        'ok',
      );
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
