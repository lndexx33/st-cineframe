'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { requestWithOptionalProxy } = require('./http-client');
const { inspectImageBuffer } = require('./engine-nai');

const DEFAULT_WORKFLOW_PATH = path.resolve(__dirname, '..', 'assets', 'default-comfy-api.json');
let cachedDefaultWorkflow = null;

function loadDefaultComfyWorkflow() {
  if (cachedDefaultWorkflow) return JSON.parse(JSON.stringify(cachedDefaultWorkflow));
  const raw = fs.readFileSync(DEFAULT_WORKFLOW_PATH, 'utf8');
  cachedDefaultWorkflow = JSON.parse(raw);
  return JSON.parse(JSON.stringify(cachedDefaultWorkflow));
}

function normalizeComfyBaseUrl(rawUrl) {
  return String(rawUrl || 'http://127.0.0.1:8188')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/prompt$/i, '');
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function scanComfyWorkflowNodes(workflowInput) {
  let obj = workflowInput;
  if (typeof workflowInput === 'string') {
    const clean = workflowInput.trim();
    if (!clean) return { valid: false, nodes: [], suggestedNodeMap: {} };
    obj = JSON.parse(clean);
  }
  const graph = (obj && obj.prompt && typeof obj.prompt === 'object' && !Array.isArray(obj.prompt))
    ? obj.prompt
    : (obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null);

  if (!graph) return { valid: false, nodes: [], suggestedNodeMap: {} };

  const nodes = [];
  const clipNodes = [];
  let samplerNodeId = '';
  let sizeNodeId = '';
  let checkpointNodeId = '';

  for (const [nodeId, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const classType = String(node.class_type || '');
    const title = String(node._meta?.title || classType || `Node ${nodeId}`);
    const inputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {};
    nodes.push({ id: nodeId, classType, title, inputKeys: Object.keys(inputs) });

    if (/CLIPTextEncode/i.test(classType)) {
      clipNodes.push({ id: nodeId, title, text: String(inputs.text || '') });
    } else if (/KSampler/i.test(classType) && !samplerNodeId) {
      samplerNodeId = nodeId;
    } else if (/(?:EmptyLatentImage|EmptySD3LatentImage)/i.test(classType) && !sizeNodeId) {
      sizeNodeId = nodeId;
    } else if (/CheckpointLoader/i.test(classType) && !checkpointNodeId) {
      checkpointNodeId = nodeId;
    }
  }

  let positiveNodeId = '';
  let negativeNodeId = '';
  for (const cn of clipNodes) {
    const lowTitle = cn.title.toLowerCase();
    if (!positiveNodeId && (lowTitle.includes('positive') || lowTitle.includes('正向'))) positiveNodeId = cn.id;
    else if (!negativeNodeId && (lowTitle.includes('negative') || lowTitle.includes('负面'))) negativeNodeId = cn.id;
  }
  if (!positiveNodeId && clipNodes[0]) positiveNodeId = clipNodes[0].id;
  if (!negativeNodeId && clipNodes[1]) negativeNodeId = clipNodes[1].id;

  return {
    valid: true,
    nodes,
    suggestedNodeMap: {
      positiveNodeId,
      negativeNodeId,
      samplerNodeId,
      sizeNodeId,
      checkpointNodeId,
    },
  };
}

async function inspectComfyServer(baseUrl, customWorkflowJson = '', runtimeCfg = {}) {
  const origin = normalizeComfyBaseUrl(baseUrl);
  const timeoutMs = Math.min(15000, Number(runtimeCfg.timeoutMs) || 15000);

  let workflowScan = null;
  if (customWorkflowJson) {
    try {
      workflowScan = scanComfyWorkflowNodes(customWorkflowJson);
    } catch (err) {
      workflowScan = { valid: false, error: `工作流 JSON 解析失败: ${err.message}`, nodes: [], suggestedNodeMap: {} };
    }
  }

  try {
    const statsRes = await requestWithOptionalProxy(`${origin}/system_stats`, {
      method: 'GET',
      proxyUrl: runtimeCfg.proxyUrl || '',
      timeoutMs,
    });
    if (!statsRes.ok) {
      return {
        ok: false,
        message: `ComfyUI 连接失败 HTTP ${statsRes.status}`,
        workflowScan,
      };
    }
    const systemStats = safeParseJsonResponse(statsRes, 'ComfyUI /system_stats');

    let checkpoints = [];
    let samplers = [];
    let schedulers = [];

    const [ckptRes, ksamplerRes] = await Promise.all([
      requestWithOptionalProxy(`${origin}/object_info/CheckpointLoaderSimple`, {
        method: 'GET',
        proxyUrl: runtimeCfg.proxyUrl || '',
        timeoutMs,
      }).catch(() => null),
      requestWithOptionalProxy(`${origin}/object_info/KSampler`, {
        method: 'GET',
        proxyUrl: runtimeCfg.proxyUrl || '',
        timeoutMs,
      }).catch(() => null),
    ]);

    if (ckptRes && ckptRes.ok) {
      try {
        const ckptInfo = safeParseJsonResponse(ckptRes, 'ComfyUI /object_info/CheckpointLoaderSimple');
        const rawList = ckptInfo?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
        if (Array.isArray(rawList)) checkpoints = rawList.map(String);
      } catch {
        // ignore optional checkpoint probe parse failure
      }
    }
    if (ksamplerRes && ksamplerRes.ok) {
      try {
        const ksInfo = safeParseJsonResponse(ksamplerRes, 'ComfyUI /object_info/KSampler');
        const reqInputs = ksInfo?.KSampler?.input?.required || {};
        if (Array.isArray(reqInputs.sampler_name?.[0])) samplers = reqInputs.sampler_name[0].map(String);
        if (Array.isArray(reqInputs.scheduler?.[0])) schedulers = reqInputs.scheduler[0].map(String);
      } catch {
        // ignore optional sampler probe parse failure
      }
    }

    return {
      ok: true,
      baseUrl: origin,
      systemStats,
      checkpoints,
      samplers,
      schedulers,
      workflowScan,
      message: `ComfyUI 在线（发现 ${checkpoints.length} 个大模型）`,
    };
  } catch (err) {
    return {
      ok: false,
      baseUrl: origin,
      message: `ComfyUI 连接失败: ${err.message}`,
      workflowScan,
    };
  }
}

function safeParseJsonResponse(res, contextLabel) {
  const raw = typeof res.text === 'function' ? res.text() : '';
  try {
    return JSON.parse(raw);
  } catch (err) {
    const preview = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`${contextLabel} 返回非 JSON 响应 (HTTP ${res.status}): ${preview || err.message}`);
  }
}

function replacePlaceholdersInWorkflowString(jsonText, vars) {
  let out = String(jsonText || '');
  const numericVars = {
    seed: Number(vars.seed),
    steps: Number(vars.steps),
    cfg: Number(vars.cfg),
    width: Number(vars.width),
    height: Number(vars.height),
  };

  for (const [key, numVal] of Object.entries(numericVars)) {
    if (!Number.isFinite(numVal)) continue;
    const quotedRe = new RegExp(`"\\{\\{\\s*${key}\\s*\\}\\}"`, 'g');
    out = out.replace(quotedRe, () => String(numVal));
    const bareRe = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g');
    out = out.replace(bareRe, () => String(numVal));
  }

  const strVars = {
    positive: String(vars.positive || ''),
    negative: String(vars.negative || ''),
    char_1_prompt: String(vars.charPrompts?.[0] || ''),
    char_2_prompt: String(vars.charPrompts?.[1] || ''),
  };
  if (vars.ckpt_name != null || vars.checkpoint != null) {
    const ckpt = String(vars.ckpt_name ?? vars.checkpoint ?? '');
    strVars.ckpt_name = ckpt;
    strVars.checkpoint = ckpt;
  }
  if (vars.sampler_name != null) strVars.sampler_name = String(vars.sampler_name);
  if (vars.scheduler != null) strVars.scheduler = String(vars.scheduler);

  for (const [key, strVal] of Object.entries(strVars)) {
    const escapedInner = JSON.stringify(strVal).slice(1, -1);
    const re = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'g');
    out = out.replace(re, () => escapedInner);
  }

  try {
    return JSON.parse(out);
  } catch (err) {
    throw new Error(`自定义 ComfyUI 工作流 JSON 语法不合法: ${err.message}`);
  }
}

function removeCharPromptFromPositive(positiveText, charPromptText) {
  const pos = String(positiveText || '').trim();
  const target = String(charPromptText || '').trim();
  if (!pos || !target) return pos;
  if (pos.includes(' BREAK ')) {
    const parts = pos.split(/\s+BREAK\s+/);
    const idx = parts.findIndex((p) => p.trim() === target);
    if (idx !== -1) {
      parts.splice(idx, 1);
      return parts.filter((p) => p.trim()).join(' BREAK ');
    }
  }
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|,\\s*)${escaped}(?=\\s*,|$)`);
  const next = pos.replace(re, '').replace(/^\s*,\s*|\s*,\s*$/g, '').replace(/\s*,\s*,\s*/g, ', ');
  return next.trim();
}

function injectNodeMapValues(workflowGraph, nodeMap, compiledSpec, checkpoint, options = {}) {
  const g = JSON.parse(JSON.stringify(workflowGraph));
  const map = nodeMap || {};
  const placeholderFlags = options.placeholderFlags || {};
  const TEXT_INPUT_KEYS = ['text', 'prompt', 'positive', 'string'];

  const setTextInput = (nodeId, value) => {
    const id = String(nodeId ?? '').trim();
    if (!id) return { skipped: true, written: false };
    const node = g[id];
    if (!node || typeof node !== 'object' || !node.inputs || typeof node.inputs !== 'object') {
      return { skipped: false, written: false, reason: 'missing' };
    }
    const existingStrKey = TEXT_INPUT_KEYS.find((k) => typeof node.inputs[k] === 'string');
    if (existingStrKey) {
      node.inputs[existingStrKey] = value;
      return { skipped: false, written: true, key: existingStrKey };
    }
    const classType = String(node.class_type || '');
    const isTextClass = /(?:CLIPTextEncode|Prompt|Text|String)/i.test(classType);
    if (isTextClass) {
      const fallbackKey = TEXT_INPUT_KEYS.find((k) => k in node.inputs && !Array.isArray(node.inputs[k])) || 'text';
      node.inputs[fallbackKey] = value;
      return { skipped: false, written: true, key: fallbackKey };
    }
    return { skipped: false, written: false, reason: 'not_text_node' };
  };

  const posId = String(map.positiveNodeId ?? '').trim();
  const routedCharIndices = [];

  if (placeholderFlags.char1 && compiledSpec.charPrompts?.[0]) {
    routedCharIndices.push(0);
  } else if (map.char1NodeId && compiledSpec.charPrompts?.[0]) {
    const c1Id = String(map.char1NodeId).trim();
    if (c1Id && c1Id !== posId) {
      const r1 = setTextInput(c1Id, compiledSpec.charPrompts[0]);
      if (r1.written) routedCharIndices.push(0);
    }
  }

  if (placeholderFlags.char2 && compiledSpec.charPrompts?.[1]) {
    routedCharIndices.push(1);
  } else if (map.char2NodeId && compiledSpec.charPrompts?.[1]) {
    const c2Id = String(map.char2NodeId).trim();
    if (c2Id && c2Id !== posId) {
      const r2 = setTextInput(c2Id, compiledSpec.charPrompts[1]);
      if (r2.written) routedCharIndices.push(1);
    }
  }

  if (!placeholderFlags.positive && posId) {
    let effectivePositive = compiledSpec.positive;
    for (const idx of routedCharIndices) {
      effectivePositive = removeCharPromptFromPositive(effectivePositive, compiledSpec.charPrompts?.[idx]);
    }
    const posRes = setTextInput(posId, effectivePositive);
    if (!posRes.written) {
      throw new Error(`ComfyUI 正向提示词节点映射无效 (positiveNodeId="${posId}")：未命中有效文本编码节点，请检查节点映射或改用 {{positive}} 占位符`);
    }
  }

  if (!placeholderFlags.negative) {
    setTextInput(map.negativeNodeId, compiledSpec.negative);
  }

  const samplerId = String(map.samplerNodeId ?? '').trim();
  if (samplerId && g[samplerId]?.inputs) {
    const inp = g[samplerId].inputs;
    if (!placeholderFlags.seed) {
      if ('seed' in inp) inp.seed = compiledSpec.seed;
      if ('noise_seed' in inp) inp.noise_seed = compiledSpec.seed;
    }
    if (!placeholderFlags.steps && 'steps' in inp) inp.steps = compiledSpec.steps;
    if (!placeholderFlags.cfg && 'cfg' in inp) inp.cfg = compiledSpec.cfg;
    if (!placeholderFlags.samplerName && 'sampler_name' in inp && compiledSpec.sampler_name) inp.sampler_name = compiledSpec.sampler_name;
    if (!placeholderFlags.scheduler && 'scheduler' in inp && compiledSpec.scheduler) inp.scheduler = compiledSpec.scheduler;
  }

  const sizeId = String(map.sizeNodeId ?? '').trim();
  if (sizeId && g[sizeId]?.inputs) {
    if (!placeholderFlags.width && 'width' in g[sizeId].inputs) g[sizeId].inputs.width = compiledSpec.width;
    if (!placeholderFlags.height && 'height' in g[sizeId].inputs) g[sizeId].inputs.height = compiledSpec.height;
  }

  const ckptId = String(map.checkpointNodeId ?? '').trim();
  if (!placeholderFlags.ckptName && ckptId && checkpoint && g[ckptId]?.inputs && 'ckpt_name' in g[ckptId].inputs) {
    g[ckptId].inputs.ckpt_name = checkpoint;
  }

  return g;
}

function extractComfyErrorMessage(historyEntry) {
  const msgs = historyEntry?.status?.messages;
  if (Array.isArray(msgs)) {
    for (const m of msgs) {
      if (Array.isArray(m) && m[0] === 'execution_error' && m[1]) {
        const d = m[1];
        const nodeInfo = d.node_type ? `[${d.node_type}#${d.node_id || '?'}]` : '';
        return `${nodeInfo} ${d.exception_message || d.exception_type || '执行错误'}`.trim();
      }
    }
  }
  return 'ComfyUI 工作流执行失败';
}

function extractFirstOutputImageMeta(historyEntry) {
  const outputs = historyEntry?.outputs;
  if (!outputs || typeof outputs !== 'object') return null;
  let firstTemp = null;
  for (const nodeOut of Object.values(outputs)) {
    if (!nodeOut || !Array.isArray(nodeOut.images)) continue;
    for (const img of nodeOut.images) {
      if (!img || !img.filename) continue;
      if (img.type === 'output' || !img.type) {
        return img;
      }
      if (img.type !== 'temp') {
        return img;
      }
      if (!firstTemp) {
        firstTemp = img;
      }
    }
  }
  return firstTemp;
}

async function generateViaComfyUi(compiledSpec, comfyCfg = {}, runtimeCfg = {}, { signal, onProgress } = {}) {
  const origin = normalizeComfyBaseUrl(comfyCfg.baseUrl);
  const timeoutMs = Math.max(30000, Number(runtimeCfg.timeoutMs) || 240000);
  const wfMode = comfyCfg.workflowMode || comfyCfg.mode || 'builtin';
  const isCustomMode = wfMode === 'custom';
  const rawCustom = String(comfyCfg.customWorkflowJson || '').trim();

  if (isCustomMode && !rawCustom) {
    throw new Error('已启用自定义 ComfyUI 工作流，但工作流 JSON 为空，请在通道设置中导入有效 API 工作流');
  }

  const baseNodeMap = {
    positiveNodeId: '6',
    negativeNodeId: '7',
    samplerNodeId: '3',
    sizeNodeId: '5',
    checkpointNodeId: '4',
  };
  let effectiveNodeMap = Object.assign({}, baseNodeMap, comfyCfg.nodeMap || {});
  let chosenCheckpoint = String(comfyCfg.ckptName || comfyCfg.checkpoint || '').trim();
  let workflowGraph;

  if (isCustomMode) {
    const hasPlaceholder = (name) => new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(rawCustom);
    const placeholderFlags = {
      positive: hasPlaceholder('positive'),
      negative: hasPlaceholder('negative'),
      char1: hasPlaceholder('char_1_prompt'),
      char2: hasPlaceholder('char_2_prompt'),
      seed: hasPlaceholder('seed'),
      steps: hasPlaceholder('steps'),
      cfg: hasPlaceholder('cfg'),
      width: hasPlaceholder('width'),
      height: hasPlaceholder('height'),
      ckptName: hasPlaceholder('ckpt_name') || hasPlaceholder('checkpoint'),
      samplerName: hasPlaceholder('sampler_name'),
      scheduler: hasPlaceholder('scheduler'),
    };
    const anyPlaceholder = Object.values(placeholderFlags).some(Boolean);

    let parsedCustom;
    if (anyPlaceholder) {
      parsedCustom = replacePlaceholdersInWorkflowString(rawCustom, {
        ...compiledSpec,
        ckpt_name: chosenCheckpoint || undefined,
      });
    } else {
      try {
        parsedCustom = JSON.parse(rawCustom);
      } catch (err) {
        throw new Error(`自定义 ComfyUI 工作流 JSON 语法不合法: ${err.message}`);
      }
    }

    let templateNodeMap = null;
    if (parsedCustom && typeof parsedCustom === 'object' && !Array.isArray(parsedCustom) && parsedCustom.prompt && typeof parsedCustom.prompt === 'object' && !Array.isArray(parsedCustom.prompt)) {
      if (parsedCustom.nodeMap && typeof parsedCustom.nodeMap === 'object') {
        templateNodeMap = parsedCustom.nodeMap;
      }
      parsedCustom = parsedCustom.prompt;
    }

    if (!parsedCustom || typeof parsedCustom !== 'object' || Array.isArray(parsedCustom) || Object.keys(parsedCustom).length === 0) {
      throw new Error('已启用自定义 ComfyUI 工作流，但工作流 JSON 为空，请在通道设置中导入有效 API 工作流');
    }

    effectiveNodeMap = Object.assign(
      {},
      baseNodeMap,
      templateNodeMap || {},
      (comfyCfg.nodeMap && typeof comfyCfg.nodeMap === 'object') ? comfyCfg.nodeMap : {},
    );

    workflowGraph = injectNodeMapValues(parsedCustom, effectiveNodeMap, compiledSpec, chosenCheckpoint, {
      placeholderFlags,
    });
  } else {
    const def = loadDefaultComfyWorkflow();
    effectiveNodeMap = Object.assign({}, def.nodeMap || {}, comfyCfg.nodeMap || {});
    if (!chosenCheckpoint) {
      const probe = await inspectComfyServer(origin, '', runtimeCfg);
      if (probe.ok && Array.isArray(probe.checkpoints) && probe.checkpoints.length > 0) {
        chosenCheckpoint = probe.checkpoints[0];
      }
    }
    workflowGraph = injectNodeMapValues(def.prompt, effectiveNodeMap, compiledSpec, chosenCheckpoint);
  }

  const clientId = `cineframe_${crypto.randomUUID().slice(0, 8)}`;
  onProgress?.({ stage: 'rendering', progressText: '正在提交任务至 ComfyUI...' });

  const submitRes = await requestWithOptionalProxy(`${origin}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: workflowGraph, client_id: clientId }),
    proxyUrl: runtimeCfg.proxyUrl || '',
    timeoutMs: 30000,
    signal,
  });

  if (!submitRes.ok) {
    throw new Error(`ComfyUI 提交工作流失败 HTTP ${submitRes.status}: ${submitRes.text().slice(0, 300)}`);
  }

  const submitData = safeParseJsonResponse(submitRes, 'ComfyUI /prompt');
  if (submitData?.node_errors && Object.keys(submitData.node_errors).length > 0) {
    throw new Error(`ComfyUI 节点校验失败: ${JSON.stringify(submitData.node_errors).slice(0, 300)}`);
  }
  const promptId = String(submitData?.prompt_id || '').trim();
  if (!promptId) {
    throw new Error('ComfyUI 未返回 prompt_id');
  }

  const sendInterrupt = () => {
    requestWithOptionalProxy(`${origin}/interrupt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt_id: promptId }),
      proxyUrl: runtimeCfg.proxyUrl || '',
      timeoutMs: 5000,
    }).catch(() => {});
  };

  const startedAt = Date.now();
  let outputImageMeta = null;
  let consecutiveHistParseFailures = 0;
  let consecutiveQueueMissing = 0;

  while (Date.now() - startedAt < timeoutMs) {
    if (signal?.aborted) {
      sendInterrupt();
      throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED', statusCode: 499 });
    }

    let foundInHistory = false;
    try {
      const histRes = await requestWithOptionalProxy(`${origin}/history/${encodeURIComponent(promptId)}`, {
        method: 'GET',
        proxyUrl: runtimeCfg.proxyUrl || '',
        timeoutMs: 15000,
        signal,
      });

      if (histRes.ok) {
        let histJson = null;
        try {
          histJson = safeParseJsonResponse(histRes, 'ComfyUI /history');
          consecutiveHistParseFailures = 0;
        } catch (parseErr) {
          consecutiveHistParseFailures += 1;
          if (consecutiveHistParseFailures > 3) {
            throw parseErr;
          }
        }

        const entry = histJson?.[promptId];
        if (entry) {
          foundInHistory = true;
          consecutiveQueueMissing = 0;
          if (entry.status?.status_str === 'error') {
            throw new Error(extractComfyErrorMessage(entry));
          }
          const imgMeta = extractFirstOutputImageMeta(entry);
          if (imgMeta) {
            outputImageMeta = imgMeta;
            break;
          }
          if (entry.status?.completed === true) {
            throw new Error('ComfyUI 任务已完成但未产出任何图片节点输出');
          }
        }
      }

      // 查询排队状态反馈进度与队列丢失检测
      try {
        const qRes = await requestWithOptionalProxy(`${origin}/queue`, {
          method: 'GET',
          proxyUrl: runtimeCfg.proxyUrl || '',
          timeoutMs: 8000,
          signal,
        });
        if (qRes.status === 200) {
          let qJson = null;
          try {
            qJson = JSON.parse(qRes.text());
          } catch {
            qJson = null;
          }
          if (qJson && typeof qJson === 'object' && (Array.isArray(qJson.queue_running) || Array.isArray(qJson.queue_pending))) {
            const running = Array.isArray(qJson.queue_running) ? qJson.queue_running : [];
            const pending = Array.isArray(qJson.queue_pending) ? qJson.queue_pending : [];
            const isRunning = running.some((item) => Array.isArray(item) && item[1] === promptId);
            const pendingIdx = pending.findIndex((item) => Array.isArray(item) && item[1] === promptId);
            if (isRunning) {
              consecutiveQueueMissing = 0;
              onProgress?.({ stage: 'rendering', progressText: 'ComfyUI 正在渲染出图...' });
            } else if (pendingIdx >= 0) {
              consecutiveQueueMissing = 0;
              onProgress?.({ stage: 'rendering', progressText: `ComfyUI 排队中（前方 ${pendingIdx} 个任务）...` });
            } else if (!foundInHistory) {
              consecutiveQueueMissing += 1;
              if (consecutiveQueueMissing >= 3) {
                throw new Error('ComfyUI 任务已被取消或从服务端队列丢失');
              }
            }
          }
        }
      } catch (qErr) {
        if (signal?.aborted || qErr.code === 'ABORT_ERR' || qErr.name === 'AbortError' || qErr.code === 'CANCELLED') {
          throw qErr;
        }
        if (qErr.message === 'ComfyUI 任务已被取消或从服务端队列丢失') {
          throw qErr;
        }
      }

      await sleepWithSignal(1000, signal);
    } catch (err) {
      if (signal?.aborted || err.code === 'ABORT_ERR' || err.name === 'AbortError' || err.code === 'CANCELLED') {
        sendInterrupt();
        throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED', statusCode: 499 });
      }
      throw err;
    }
  }

  if (!outputImageMeta) {
    sendInterrupt();
    throw new Error(`ComfyUI 生成超时 (${timeoutMs}ms)`);
  }

  const viewParams = new URLSearchParams({
    filename: outputImageMeta.filename,
    subfolder: outputImageMeta.subfolder || '',
    type: outputImageMeta.type || 'output',
  });
  const viewRes = await requestWithOptionalProxy(`${origin}/view?${viewParams.toString()}`, {
    method: 'GET',
    proxyUrl: runtimeCfg.proxyUrl || '',
    timeoutMs: 60000,
    signal,
  });
  if (!viewRes.ok) {
    throw new Error(`拉取 ComfyUI 产出图像失败 HTTP ${viewRes.status}`);
  }

  const info = inspectImageBuffer(viewRes.buffer);
  if (!info) {
    const preview = viewRes.text().replace(/\s+/g, ' ').trim().slice(0, 120);
    throw new Error(`ComfyUI /view 返回内容未通过图像格式校验: ${preview || '未知非图像字节流'}`);
  }

  return {
    engine: 'comfyui',
    buffer: viewRes.buffer,
    ext: `.${info.ext}`,
    mime: info.mime,
    width: info.width || compiledSpec.width,
    height: info.height || compiledSpec.height,
    seed: compiledSpec.seed,
    checkpoint: chosenCheckpoint,
    promptId,
  };
}

module.exports = {
  loadDefaultComfyWorkflow,
  normalizeComfyBaseUrl,
  scanComfyWorkflowNodes,
  inspectComfyServer,
  replacePlaceholdersInWorkflowString,
  injectNodeMapValues,
  generateViaComfyUi,
};
