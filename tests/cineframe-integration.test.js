'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const plugin = require('../server-plugin/index');
const { parseLooseJson } = require('../server-plugin/core/json-healer');
const {
  queryVaultBuckets,
  getVaultStats,
  expandChineseVisualSynonyms,
  formatStructuredVaultReference,
} = require('../server-plugin/core/vault-matcher');
const { parseStep1Output, saveCardArchive, readCardArchiveSync } = require('../server-plugin/core/step1-card-recognizer');
const { parseStep2Output, buildStep2PromptPayload } = require('../server-plugin/core/step2-storyboard');
const {
  buildStep3PromptPayload,
  collectMatchedDnaRecords,
  parseStep3Output,
} = require('../server-plugin/core/step3-prompt-expander');
const {
  listChains,
  findChainById,
  translateNaiToSdxl,
  compileForNai,
  compileForComfyUi,
} = require('../server-plugin/core/dialect-compiler');
const {
  MASK_PREFIX,
  BUILTIN_WRITER_PRESETS,
  normalizeConfig,
  mergeIncomingConfig,
  parseExternalArtistChain,
} = require('../server-plugin/core/schema-guard');
const {
  BUILTIN_WRITER_KNOWLEDGE_MODULES,
  DEFAULT_WRITER_KNOWLEDGE_CONFIG,
  normalizeWriterKnowledgeConfig,
  compileWriterKnowledgeBlock,
} = require('../server-plugin/assets/writer-knowledge-book');
const {
  PROMPT_TEMPLATE_VERSION,
  LEGACY_PROMPT_HASHES,
  isLegacyDefaultPrompt,
  isLegacyV1Prompt,
  DEFAULT_WORLDBOOK_WRITER_PROMPT,
  DEFAULT_STEP1_RECOGNIZE_PROMPT,
  DEFAULT_STEP2_PLAN_PROMPT,
  DEFAULT_STEP3_EXPAND_PROMPT,
} = require('../server-plugin/assets/prompts');
const {
  migrateLegacyCardsAndPacks,
  activateWorldbookContext,
  resolveWorldbooksForCard,
  normalizeWorldbookEntry,
  normalizePlayerEntry,
} = require('../server-plugin/core/worldbook-engine');
const { resolveWriterSystemPrompt, parseWriterOutputAndSave, runWorldbookWriter } = require('../server-plugin/core/worldbook-writer');
const { pathToFileURL } = require('node:url');
const { polishExpandedFrame } = require('../server-plugin/core/prompt-polisher');
const {
  replacePlaceholdersInWorkflowString,
  generateViaComfyUi,
} = require('../server-plugin/core/engine-comfyui');
const {
  extractImageFromBuffer,
  generateViaNai,
} = require('../server-plugin/core/engine-nai');
const {
  fetchModels,
  callLlmStructured,
  isReasoningBudgetModel,
} = require('../server-plugin/core/llm-gateway');

/* ============================================================================
 * 零依赖测试夹具：真实 PNG 构造器 + 真实 deflate ZIP 打包器 + 迷你路由宿主
 * ========================================================================== */

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createValidPngBuffer(width = 64, height = 64) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3, 0);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildDeflateZip(fileName, contentBuf) {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const compressed = zlib.deflateRawSync(contentBuf);
  const crc = crc32(contentBuf);

  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0, 6);
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt16LE(0, 10);
  lfh.writeUInt16LE(0, 12);
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(compressed.length, 18);
  lfh.writeUInt32LE(contentBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  nameBuf.copy(lfh, 30);

  const cdhOffset = lfh.length + compressed.length;
  const cdh = Buffer.alloc(46 + nameBuf.length);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0, 8);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt16LE(0, 12);
  cdh.writeUInt16LE(0, 14);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(compressed.length, 20);
  cdh.writeUInt32LE(contentBuf.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt16LE(0, 30);
  cdh.writeUInt16LE(0, 32);
  cdh.writeUInt16LE(0, 34);
  cdh.writeUInt16LE(0, 36);
  cdh.writeUInt32LE(0, 38);
  cdh.writeUInt32LE(0, 42);
  nameBuf.copy(cdh, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length, 12);
  eocd.writeUInt32LE(cdhOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([lfh, compressed, cdh, eocd]);
}

function createMiniExpressRouter(userDirs) {
  const routes = [];
  const register = (method) => (pattern, handler) => {
    const paramNames = [];
    const regexStr = pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
    routes.push({
      method,
      pattern,
      regex: new RegExp(`^${regexStr}$`),
      paramNames,
      handler,
    });
  };

  const router = {
    get: register('GET'),
    post: register('POST'),
    put: register('PUT'),
    delete: register('DELETE'),
  };

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname.replace(/^\/api\/plugins\/cineframe/, '') || '/';
    req.user = { directories: userDirs };
    req.query = Object.fromEntries(parsedUrl.searchParams.entries());
    req.params = {};

    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (obj) => {
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(obj));
    };
    res.send = (body) => {
      if (Buffer.isBuffer(body)) {
        res.end(body);
      } else {
        res.end(String(body ?? ''));
      }
    };

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.regex.exec(pathname);
      if (!m) continue;
      r.paramNames.forEach((name, idx) => {
        req.params[name] = decodeURIComponent(m[idx + 1]);
      });
      await r.handler(req, res);
      return;
    }
    res.statusCode = 404;
    res.end('Not Found');
  });

  return { router, server };
}

async function startServer(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function readReqJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/* ============================================================================
 * 1. 单元测试：json-healer / vault-matcher / dialect-compiler
 * ========================================================================== */

test('json-healer: 剥离 think/Tag_think/围栏并修复尾逗号与弯引号', () => {
  const dirty = [
    '<think>内部思考：先确认“构图”和{JSON}格式</think>',
    '<Tag_think>标签思考</Tag_think>',
    '```json',
    '{',
    '  unquotedKey: “中文弯引号内容”,',
    '  arr: [“第一项”, ‘第二项’,],',
    '  nested: { text: "keep ,} inside string", flag: True, },',
    '}',
    '```',
  ].join('\n');

  const parsed = parseLooseJson(dirty);
  assert.equal(parsed.unquotedKey, '中文弯引号内容');
  assert.deepEqual(parsed.arr, ['第一项', '第二项']);
  assert.equal(parsed.nested.text, 'keep ,} inside string');
  assert.equal(parsed.nested.flag, true);
});

test('vault-matcher: 四桶双语检索与 S/R/X 物理分级严格隔离', () => {
  const sOnly = queryVaultBuckets(
    {
      pose: '站姿 拥抱',
      expression: '微笑 脸红',
      camera_lighting: '柔光 逆光',
      wardrobe_scene: '白衬衫 咖啡馆',
    },
    { maxRating: 'S', perBucketLimit: 10 },
  );
  for (const items of Object.values(sOnly)) {
    for (const item of items) {
      assert.equal(item.rating, 'S', `maxRating=S 时严禁返回 ${item.rating} 词条: ${item.en}`);
    }
  }

  const rCap = queryVaultBuckets(
    {
      pose: '拥抱',
      expression: '脸红',
      camera_lighting: '逆光',
      wardrobe_scene: '吊带',
    },
    { maxRating: 'R', perBucketLimit: 10 },
  );
  for (const items of Object.values(rCap)) {
    for (const item of items) {
      assert.notEqual(item.rating, 'X', `maxRating=R 时严禁返回 X 词条: ${item.en}`);
    }
  }

  const xCap = queryVaultBuckets(
    { pose: 'cross-legged', expression: 'blush', camera_lighting: 'rim light', wardrobe_scene: 'lingerie' },
    { maxRating: 'X', perBucketLimit: 10 },
  );
  assert.ok(Object.keys(xCap).includes('pose'));
  assert.ok(Object.keys(xCap).includes('wardrobe_scene'));
});

test('dialect-compiler: NAI V5 双轨清洗与 NAI->SDXL 权重及负权重剥离转译', () => {
  const translated = translateNaiToSdxl('1.3::a, b::, {c}, [d], -3::3D render::');
  assert.equal(translated.positive, '(a:1.3), (b:1.3), (c:1.05), (d:0.95)');
  assert.equal(translated.hedgedNegative, '(3D render:1.3)');

  const chain25d = listChains().find((c) => c.id === '2.5d串');
  assert.ok(chain25d, '应内置 2.5d串');

  const naiSpec = compileForNai(
    {
      frame_id: 'f1',
      rating: 'S',
      size: '832x1216',
      base_caption: '1girl, solo, cafe',
      characters: [
        { name: 'Lin', gender: 'female', prompt: 'girl, silver hair, smile', uc: 'short hair', center: { x: 0.28, y: 0.55 } },
      ],
    },
    chain25d,
    { model: 'nai-diffusion-4-5-full', v5Compat: true, useCoords: true, sampler: '', noiseSchedule: '', scale: '', cfgRescale: '' },
    { qualityPrefix: 'masterpiece, best quality, very aesthetic, absurdres', extraPositive: 'depth_check', extraNegative: 'extra_uc' },
  );

  assert.equal(chain25d.params, undefined, '内置画师串不得再捆绑 params');
  assert.equal(naiSpec.payload.parameters.scale, 5.5, '默认采信玩家 CFG 5.5 而非画师串覆盖');
  assert.equal(naiSpec.payload.parameters.ucPreset, 4);
  assert.equal(naiSpec.payload.parameters.v4_negative_prompt.legacy_uc, false);
  assert.equal(naiSpec.payload.parameters.characterPrompts, undefined);
  assert.equal(naiSpec.payload.parameters.v4_prompt.use_coords, false, '单人帧即使误传 center 也绝不可开启 use_coords');
  assert.deepEqual(naiSpec.payload.parameters.v4_prompt.caption.char_captions[0].centers, [{ x: 0.5, y: 0.5 }]);
  assert.equal(naiSpec.payload.parameters.v4_prompt.caption.char_captions.length, 1);

  // 多人坐标：跨度小于 0.08 时关闭 use_coords；跨度足够时启用并按 x 从左到右稳定排序
  const closeDuoSpec = compileForNai(
    {
      frame_id: 'f1',
      base_caption: '2characters, 1boy, 1girl, duo',
      characters: [
        { name: 'A', prompt: 'girl', center: { x: 0.48, y: 0.55 } },
        { name: 'B', prompt: 'boy', center: { x: 0.52, y: 0.55 } },
      ],
    },
    null,
    { model: 'nai-diffusion-4-5-full', useCoords: true },
    {},
  );
  assert.equal(closeDuoSpec.payload.parameters.v4_prompt.use_coords, false, '近距交叠 spanX < 0.08 时应关闭 use_coords');

  const splitDuoSpec = compileForNai(
    {
      frame_id: 'f1',
      base_caption: '2characters, 1boy, 1girl, duo',
      characters: [
        { name: 'Right', prompt: 'boy, right_track', center: { x: 0.72, y: 0.55 } },
        { name: 'Left', prompt: 'girl, left_track', center: { x: 0.28, y: 0.55 } },
      ],
    },
    null,
    { model: 'nai-diffusion-4-5-full', useCoords: true },
    {},
  );
  assert.equal(splitDuoSpec.payload.parameters.v4_prompt.use_coords, true);
  assert.match(splitDuoSpec.payload.parameters.v4_prompt.caption.char_captions[0].char_caption, /left_track/);
  assert.match(splitDuoSpec.payload.parameters.v4_prompt.caption.char_captions[1].char_caption, /right_track/);
  assert.match(naiSpec.positive, /1girl, solo, cafe/);
  assert.match(naiSpec.positive, /depth_check/);
  assert.equal(naiSpec.positive.split('masterpiece').length - 1, 1, 'qualityPrefix 与 2.5d串 的 masterpiece 不应重复拼接');

  // 切换不同画师串绝不篡改玩家调好的 steps / scale / sampler / noiseSchedule / variety
  const movieChain = listChains().find((c) => c.id === 'movie');
  const oldChain = listChains().find((c) => c.id === 'old');
  const playerNaiCfg = {
    model: 'nai-diffusion-4-5-full',
    sampler: 'k_dpmpp_2s_ancestral',
    noiseSchedule: 'exponential',
    steps: 24,
    scale: 6.4,
    cfgRescale: 0.15,
    variety: true,
    v5Compat: true,
    seed: '424242',
  };
  const specMovie = compileForNai({ frame_id: 'f1', base_caption: '1girl, solo' }, movieChain, playerNaiCfg, {});
  const specOld = compileForNai({ frame_id: 'f1', base_caption: '1girl, solo' }, oldChain, playerNaiCfg, {});
  for (const sp of [specMovie, specOld]) {
    assert.equal(sp.payload.parameters.steps, 24);
    assert.equal(sp.payload.parameters.scale, 6.4);
    assert.equal(sp.payload.parameters.cfg_rescale, 0.15);
    assert.equal(sp.payload.parameters.sampler, 'k_dpmpp_2s_ancestral');
    assert.equal(sp.payload.parameters.noise_schedule, 'exponential');
    assert.equal(sp.payload.parameters.skip_cfg_above_sigma, 19);
    assert.equal(sp.payload.parameters.seed, 424242);
  }

  // artistPlacement='after_base' 与 chainId='none' 无串模式
  const afterBaseSpec = compileForNai(
    { frame_id: 'f1', base_caption: '1girl, solo, library' },
    { id: 'c_test', positive_prefix: 'artist:tester', positive_suffix: '', negative: '' },
    { model: 'nai-diffusion-4-5-full' },
    { qualityPrefix: 'masterpiece, best quality', artistPlacement: 'after_base' },
  );
  assert.ok(afterBaseSpec.positive.indexOf('1girl, solo, library') < afterBaseSpec.positive.indexOf('artist:tester'));
  const noChainSpec = compileForNai(
    { frame_id: 'f1', base_caption: '1girl, solo, park' },
    findChainById('none'),
    { model: 'nai-diffusion-4-5-full' },
    { qualityPrefix: 'masterpiece, best quality', positiveSuffix: 'soft light' },
  );
  assert.equal(noChainSpec.chainId, 'none');
  assert.equal(noChainSpec.positive, 'masterpiece, best quality, 1girl, solo, park, soft light');

  // sizeMode: auto vs 指定预设 vs custom
  const sizeAuto = compileForNai({ frame_id: 'f1', size: '1216x832', base_caption: '1girl' }, null, { sizeMode: 'auto', width: 768, height: 1280 }, {});
  assert.deepEqual([sizeAuto.width, sizeAuto.height], [1216, 832]);
  const sizePreset = compileForNai({ frame_id: 'f1', size: '1216x832', base_caption: '1girl' }, null, { sizeMode: '1024x1024', width: 832, height: 1216 }, {});
  assert.deepEqual([sizePreset.width, sizePreset.height], [1024, 1024]);
  const sizeCustom = compileForNai({ frame_id: 'f1', size: '1216x832', base_caption: '1girl' }, null, { sizeMode: 'custom', width: 777, height: 1280 }, {});
  assert.deepEqual([sizeCustom.width, sizeCustom.height], [768, 1280]);

  // NAI V3 原生兼容 & v5Compat=false 直连官方参数尊重
  const v3Spec = compileForNai(
    {
      frame_id: 'f1',
      base_caption: '1girl, solo, beach',
      characters: [{ name: 'Lin', prompt: 'girl, silver hair, swimsuit', uc: 'glasses' }],
    },
    null,
    { model: 'nai-diffusion-3', smea: true, dyn: true, variety: true, ucPreset: 2, qualityToggle: true, v5Compat: false },
    { qualityPrefix: 'masterpiece', negativePrompt: 'lowres' },
  );
  assert.equal(v3Spec.payload.parameters.params_version, 3);
  assert.equal(v3Spec.payload.parameters.sm, true);
  assert.equal(v3Spec.payload.parameters.sm_dyn, true);
  assert.equal(v3Spec.payload.parameters.decrisp, true);
  assert.equal(v3Spec.payload.parameters.ucPreset, 2);
  assert.equal(v3Spec.payload.parameters.qualityToggle, true);
  assert.equal(v3Spec.payload.parameters.v4_prompt, undefined);
  assert.equal(v3Spec.payload.parameters.v4_negative_prompt, undefined);
  assert.match(v3Spec.payload.input, /silver hair, swimsuit/);
  assert.match(v3Spec.payload.parameters.negative_prompt, /glasses/);

  // 二次编译（如 Seed 重绘）不应重复拼接画风前置串
  const rerollSpec = compileForNai(
    {
      frame_id: 'f1',
      base_caption: naiSpec.positive,
      characters: naiSpec.naiCharCaptions,
      negative_prompt: naiSpec.negative,
      seed: 123456,
    },
    chain25d,
    { model: 'nai-diffusion-4-5-full', v5Compat: true },
    { qualityPrefix: 'masterpiece, best quality, very aesthetic, absurdres', extraPositive: 'depth_check', extraNegative: 'extra_uc' },
  );
  const countPrefix = rerollSpec.positive.split('realistic skin texture').length - 1;
  assert.equal(countPrefix, 1, 'Seed 重绘二次编译不应重复叠加画风前置串');

  const comfySpec = compileForComfyUi(
    {
      frame_id: 'f1',
      base_caption: '1girl, solo, 1.3::a, b::, {c}, -3::3D render::',
      characters: [{ name: 'Lin', prompt: 'girl, silver hair', uc: 'blonde hair' }],
    },
    { id: 'custom_clean', positive_prefix: 'masterpiece', positive_suffix: '', negative: 'lowres' },
    { samplerName: 'euler_ancestral', scheduler: 'normal', steps: 28, cfg: 5.5 },
    {},
  );
  assert.match(comfySpec.positive, /\(a:1\.3\), \(b:1\.3\), \(c:1\.05\)/);
  assert.ok(!comfySpec.positive.includes('3D render'), '负权重词必须从正向剥离');
  assert.ok(comfySpec.positive.includes(' BREAK '), '存在角色轨时应注入 BREAK 分隔符');
  assert.match(comfySpec.negative, /\(3D render:1\.3\)/);
});

test('prompts & schema-guard: v8 写书提示词与知识书、v1~v7 旧版自动迁移、范围路由与多格式外部画师串导入', () => {
  assert.equal(PROMPT_TEMPLATE_VERSION, 8);
  assert.equal(DEFAULT_STEP1_RECOGNIZE_PROMPT, DEFAULT_WORLDBOOK_WRITER_PROMPT);
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /绘图世界书精简架构师/);
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /world_entry/);
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /appearance_cn/);
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /base_outfits/);
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /"core_locations": \[\]/);
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /"lore_entries": \[\]/);
  assert.match(DEFAULT_STEP2_PLAN_PROMPT, /presence_mode/);
  assert.match(DEFAULT_STEP2_PLAN_PROMPT, /anchor_quote/);
  assert.match(DEFAULT_STEP2_PLAN_PROMPT, /explicit_locks/);
  assert.match(DEFAULT_STEP2_PLAN_PROMPT, /kinematic_completion/);
  assert.match(DEFAULT_STEP3_EXPAND_PROMPT, /rating:explicit/);
  assert.match(DEFAULT_STEP3_EXPAND_PROMPT, /pov_ambient/);
  assert.match(DEFAULT_STEP3_EXPAND_PROMPT, /center/);
  assert.match(DEFAULT_STEP3_EXPAND_PROMPT, /mixed/);

  const forbiddenTerms = [
    '2.5d串',
    'female_only',
    '同框男主',
    'MVU',
    '罩杯',
    'comfy_illustrious_clean',
    '无女性角色出场',
    '半褪留衣优于全裸',
  ];
  const allV5Prompts = [DEFAULT_WORLDBOOK_WRITER_PROMPT, DEFAULT_STEP2_PLAN_PROMPT, DEFAULT_STEP3_EXPAND_PROMPT].join('\n');
  for (const term of forbiddenTerms) {
    assert.ok(!allV5Prompts.includes(term), `v8 系统提示词不得包含私人偏好或框架黑话: ${term}`);
  }
  assert.ok(!/\brecommended_chain\b/.test(allV5Prompts), 'v8 系统提示词不得包含旧字段 recommended_chain');
  // 零性别偏见校验：Writer 与 Step3 均同时对称覆盖 female/male 与 1girl/1boy
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /"gender":\s*"female"/);
  assert.match(DEFAULT_WORLDBOOK_WRITER_PROMPT, /"gender":\s*"male"/);
  assert.match(DEFAULT_STEP3_EXPAND_PROMPT, /1girl, solo/);
  assert.match(DEFAULT_STEP3_EXPAND_PROMPT, /1boy, solo/);

  assert.equal(LEGACY_PROMPT_HASHES.step1.length, 9);
  assert.equal(LEGACY_PROMPT_HASHES.writer.length, 9);
  assert.ok(LEGACY_PROMPT_HASHES.writer.includes('b1b031f8521d2186bd11d72260715dc8af6b73c8f45f0e1099f7ba2ce1b8b2ff'));
  assert.ok(LEGACY_PROMPT_HASHES.writer.includes('3dbd909b3428c05ce89f376964eef15f71b0b2a43aca5dd07be2e8f8521c364c'));
  assert.ok(LEGACY_PROMPT_HASHES.writer.includes('9f7208000cf2cb8fc337c0c007e6d7c8050ca930b8140aaca2d1c34c81121ca4'));
  assert.ok(LEGACY_PROMPT_HASHES.writer.includes('472c6ba678e2dfa1bc85e189594d0cb6384314c989364397b115bab56ea95e3a'));
  assert.equal(LEGACY_PROMPT_HASHES.step2.length, 5);
  assert.ok(LEGACY_PROMPT_HASHES.step2.includes('c14dd00f1ea3d5215ce62b44ea7695c43616ca1e49e18ad99ecdd85745dc7919'));
  assert.equal(LEGACY_PROMPT_HASHES.step3.length, 4);

  assert.equal(BUILTIN_WRITER_PRESETS.length, 2);
  assert.ok(listChains().length >= 19);

  // 旧版 v1、v2 与 v3 默认提示词均自动清空为 "" 以便生效 v4；玩家手改的自定义提示词保留
  const legacyV1Step1 = `你是视觉角色档案分析师（Visual Character Archivist）。你的任务是从给定的角色卡描述、玩家 Persona 描述以及世界书人物设定切片中，提取角色不可变视觉外貌档案、常驻配饰、防串色互斥排斥词与基础常服。

【输入结构】
你会收到：
- 角色卡名称、描述、性格、场景设定
- 玩家 Persona 名称与外貌描述
- 经过预筛的世界书人物设定切片

【工作准则】
1. 全题材通用，只依据传入文本事实提取，绝不脑补未提及的发色、瞳色或饰品；若文本对某项外貌缺失，可留空或按题材给出极简合理默认（优先留空或使用通用标签）。
2. \`dna\` 字段必须只包含**外貌不可变特征的英文 Danbooru 标签**（如发色、发型、瞳色、眼型、脸型、肤色、体型身材、兽耳/角/翼等种族特征），严禁把会随剧情更换的服装、姿势、情绪或背景写进 \`dna\`。
3. \`accessories\` 放常驻随身饰品（如发卡、耳坠、眼镜、项圈、纹身等英文标签）。
4. \`default_uc\` 放该角色专属的防串色或防特征漂移英文负向词（如长发角色可加 \`short hair\`，蓝瞳角色可加 \`red eyes\`，异性/特定体征防混淆词等）。
5. \`outfits\` 至少提炼 1 套最具代表性的初始/常服（\`name\` 中文名，\`tags\` 英文服饰款式材质颜色标签，\`rating\` 为 "S"|"R"|"X"）。
6. \`user_persona\` 提取玩家角色基础视觉特征，\`default_mode\` 为 "auto" | "featured" | "pov_ambient"。
7. \`recommended_chain\` 可选留空 \`""\`，或根据题材风格建议以下之一："2.5d串"、"movie"、"ink"、"game_cg"、"comfy_illustrious_clean"。

【严格输出格式】
只输出一个合法 JSON 对象，不要附加任何解释或 Markdown 之外的多余闲话：
{
  "characters": [
    {
      "id": "char_1",
      "name": "角色主名",
      "aliases": ["别名1", "昵称"],
      "gender": "female",
      "dna": "1girl, long black hair, blue eyes, pale skin, slender",
      "accessories": "hairpin, silver earrings",
      "default_uc": "short hair, blonde hair",
      "outfits": [
        {
          "name": "常服",
          "tags": "white blouse, black pleated skirt, ribbon",
          "rating": "S"
        }
      ]
    }
  ],
  "user_persona": {
    "name": "玩家名",
    "gender": "male",
    "dna": "1boy, short dark hair, lean",
    "default_mode": "auto"
  },
  "recommended_chain": ""
}`;

  const legacyV2Step1 = `你是专职视觉角色建档师（Visual Character Archivist）。你的任务是从给定的角色卡描述、性格、初始场景、玩家 Persona 描述以及世界书人物设定切片中，提取全题材通用的角色不可变视觉外貌档案、常驻配饰、防串色互斥排斥词与分级代表服装。

【输入结构】
你会收到：
- 角色卡名称、角色描述、性格特征、初始场景
- 玩家 Persona 名称与外貌描述
- 经过预筛的世界书人物条目切片与可选附加设定参考

【五维不可变外貌 DNA 拆解法（\`dna\` 字段核心规范）】
\`dna\` 必须全部使用**准确、稳定的英文 Danbooru 标签**，严格按以下五个维度逐一拆解提炼；**只依据传入文本事实提取，绝不脑补未提及的发色、瞳色或外貌细节**（原文缺失某项时留空或用最克制的基础通用词）：
1. **发色与发型结构**：写清精确发色、长度、直卷度、束发形态与刘海/鬓发特征（如 \`long dark brown wavy hair, low ponytail, parted bangs, sidelocks, ahoge\`）。
2. **瞳色与眼型弧度**：写清准确瞳色与眼型（如 \`amber eyes, tsurime\` / \`tareme\` / \`upturned eyes\` / \`half-closed eyes\` / \`slit pupils\` / \`bright pupils\`）。
3. **脸型骨相、肤色、年龄感与固定面部识别点**：如 \`oval face, pale skin\` / \`tan skin\` / \`mature female\`，以及泪痣（\`mole under eye\`）、虎牙（\`fang\`）、疤痕（\`scar across nose\`）等永久识别标志。
4. **真实体态与胸腰臀映射表**：严格忠实于原作/设定文本，**绝不擅自拔高罩杯或夸张身材**！按设定精准映射胸部标签：
   - AA / A 罩杯或平胸偏瘦：\`small breasts\`（极平可写 \`flat chest\`）
   - B ~ C 罩杯或匀称中等：\`medium breasts\`
   - D ~ E 罩杯或丰满：\`large breasts\`
   - F ~ I 罩杯或巨乳：\`huge breasts\`
   - J+ 罩杯或超乳：\`gigantic breasts\`
   同时按需结合体型词（\`slender\` / \`petite\` / \`tall\` / \`curvy\` / \`wide hips\` / \`thick thighs\` / \`muscular\`）。
5. **非人/幻想固定种族体征**：仅在设定明确存在时提取（如 \`demon horns, fox ears, fluffy tail, feathered wings, pointed ears\`）。
- **纯净底线**：严禁将情绪表情、临时动作、姿势、场景光照或会随剧情更换的衣物混入 \`dna\`；不在 \`dna\` 内写多余数字人数前缀（如无需强加 \`solo\`）。

【\`accessories\` 常驻配饰】
- 仅收角色日常不离身、具有强身份辨识度的随身标志物（如 \`glasses, hairpin, silver earrings, choker, wristwatch, tattoo\`）。
- 书写顺序严格遵循「**头饰 → 颈饰 → 手臂/腕饰 → 躯干纹身/配饰**」；会随场景换掉的临时道具不放入此栏。

【\`default_uc\` 防串色与防特征漂移排斥词】
- 针对该角色最易画偏或与他角串色的**强对立特征**精准设防：
  - 长黑发角色排 \`short hair, blonde hair, silver hair\`；
  - 蓝瞳角色排 \`red eyes, green eyes\`；
  - 无眼镜角色若易被题材先验误加可排 \`glasses\`；
  - 平胸/小胸角色排 \`large breasts, huge breasts\`；丰满角色排 \`flat chest\`。
- **绝对禁令**：\`default_uc\` 中**严禁写入 \`1girl, 1boy, girl, boy, male, female, human\`** 等基础主体词，以免破坏多角色分轨语义。

【\`outfits\` 三层服装拼装公式与配饰四技巧】
- **拒绝路人废词**：严禁使用 \`casual clothes\`、\`dress\`、\`clothes\`、\`outfit\` 等笼统大词，必须写出可画的版型、面料与细节。
- **三层服装拼装公式**：每套代表性服装按「**流派/材质定调**（如日常带 \`fashion\`、礼服带 \`intricate details\`、丝绸针织带 \`fine fabric emphasis\`）＋ **主体版型与叠穿结构**（如 \`oversized cardigan, crop top, high-waist pleated skirt\`）＋ **局部剪裁/解构与配饰细节**（如 \`cleavage cutout, waist ribbon, belt\`）」提取。
- **防串色绑色铁律**：颜色词必须紧绑具体单品（写 \`black pantyhose\`、\`navy pleated skirt\`、\`cream knit sweater\`），**绝不写孤立的 \`black\` / \`red\`**，防止把整套服装或发色染偏。
- **丝袜与配饰质感法则**：黑丝/白丝不能只裸写 \`pantyhose\`，按质感配 \`sheer legwear\`（透肉）或 \`shiny legwear\`（光泽）；吊带袜/腿环/臂环必配 \`skindentation\`（袜口勒肉微凹）防平面贴纸感。
- **单套书写顺序**：严格按「**头饰 → 颈饰 → 手套袖口 → 躯干内外衣 → 腿环丝袜 → 鞋履**」排列。
- **客观分级 (\`rating\`)**：按服装实际暴露与贴身尺度客观标为 \`"S"\`（日常/正式）、\`"R"\`（贴身泳装/清凉睡衣/半露）或 \`"X"\`（极少布料/情趣暴露）。

【\`user_persona\` 玩家档案与 \`recommended_chain\`】
- \`user_persona\`：准确提取玩家性别（\`"male"\` | \`"female"\` | \`"other"\`）、外貌特征标签（\`dna\`，只提不可变体格/发色/肤色）与默认出镜模式 \`default_mode\`（\`"auto"\` | \`"featured"\` | \`"pov_ambient"\`）。
- \`recommended_chain\`：默认留空 \`""\`；仅当卡面题材风格极度鲜明时建议推荐画师串 ID（如 \`"2.5d串"\`、\`"movie"\`、\`"ink"\`、\`"photo_real"\`、\`"game_cg"\`、\`"comfy_illustrious_clean"\`）。

【严格输出格式】
只输出一个合法 JSON 对象，不要附加任何解释或额外闲话：
{
  "characters": [
    {
      "id": "char_1",
      "name": "角色主名",
      "aliases": ["别名1", "昵称"],
      "gender": "female",
      "dna": "1girl, long dark wavy hair, parted bangs, sidelocks, amber eyes, tsurime, oval face, pale skin, slender, medium breasts",
      "accessories": "silver hairpin, delicate choker",
      "default_uc": "short hair, blonde hair, blue eyes, large breasts",
      "outfits": [
        {
          "name": "日常通勤装",
          "tags": "fashion, fine fabric emphasis, cream ribbed knit cardigan, white silk blouse, navy pleated skirt, black pantyhose, sheer legwear, loafers",
          "rating": "S"
        }
      ]
    }
  ],
  "user_persona": {
    "name": "玩家名",
    "gender": "male",
    "dna": "1boy, short dark hair, lean",
    "default_mode": "auto"
  },
  "recommended_chain": ""
}`;

  const legacyV3Step1 = `你是通用角色视觉建档师（Visual Character Archivist）。你的任务是从给定的角色卡描述、性格、初始场景、玩家 Persona 描述以及世界书条目切片中，客观提取适用于现代、古风、奇幻、科幻、悬疑、群像、乙女、少年漫等任意题材的角色外貌档案、常驻标志物、防漂移排除词与代表性服装。

【输入结构】
你会收到：
- 角色卡名称、角色描述、性格特征、初始场景
- 玩家 Persona 名称与外貌描述
- 经过预筛的世界书人物条目切片与可选附加设定参考

【事实原则】
- 严格依据传入文本事实提取；原文未提及的发色、瞳色、体态或饰品一律留空或仅用最克制的基础通用词，绝不自行脑补或臆造特征。
- 对所有性别角色（女性、男性、非二元及非人/异族/机甲等角色）一视同仁，按设定客观建档。

【\`dna\` 不可变外貌特征（英文 Danbooru 标签）】
按以下五个维度提取角色固有外貌，不混入情绪、临时动作、场景光照或可更换衣物：
1. **发色与发型结构**：发色、长度、直卷度、束发形态与刘海/鬓发特征（如 \`long dark brown wavy hair, low ponytail, parted bangs\` 或 \`short silver hair, messy bangs\`）。
2. **瞳色与眼型特征**：瞳色与眼型神韵（如 \`amber eyes, tsurime\` / \`blue eyes, gentle eyes\` / \`slit pupils\`）。
3. **骨相肤色、年龄感与固定面部特征**：肤色、年龄感与永久面部标志（如 \`pale skin, oval face, mole under eye\` / \`tan skin, sharp jawline, light stubble, scar across cheek\` / \`freckles\`）。
4. **身高体态与身形轮廓**：忠实还原原设身高比例与体格轮廓（如 \`tall, muscular, broad shoulders\` / \`slender, petite\` / \`lean build, long legs\` 等），不擅自拔高或夸张体型。
5. **非人/幻想种族固有特征**：仅在设定明确存在时提取（如 \`pointed ears, dragon horns, fox tail, feathered wings, mechanical arm\`）。

【\`accessories\` 常驻随身标志物】
- 仅收日常不离身的随身识别物（如 \`glasses, hairpin, silver earrings, pendant necklace, badge, wristwatch, weapon charm\`），按「头饰 → 颈饰 → 手臂/腕饰 → 躯干配饰」排列；临时物品不计入。

【\`default_uc\` 防漂移与防串色排除词】
- 针对该角色最易画偏的强对立外貌特征生成简短英文负向词（如长发角色排 \`short hair\`、深色瞳排易混浅瞳色、明确无眼镜却易被题材误加时排 \`glasses\`）。
- **底线**：\`default_uc\` 中严禁写入 \`1girl, 1boy, girl, boy, male, female, human\` 等基础主体词。

【\`outfits\` 代表性服装档案】
- 拒绝 \`casual clothes\`、\`outfit\`、\`clothes\` 等空泛大词，提炼 1~3 套核心代表服装。
- 按「**服装款式版型 + 面料材质 + 紧绑单品的色彩词 + 关键细节配饰**」撰写（如 \`navy wool trench coat, white collared shirt, striped tie, dark trousers, leather shoes\`）；色彩词必须紧绑具体单品，不写孤立颜色词以防全局串色。
- **客观分级 (\`rating\`)**：按服装实际覆盖度客观标为 \`"S"\`（日常/礼服/制服/战斗服）、\`"R"\`（轻度暴露/贴身泳装或睡衣/战损破损）或 \`"X"\`（显性成人裸露）。

【\`user_persona\` 玩家形象档案】
- 对称提取玩家 Persona 的名称、性别（\`"male"\` | \`"female"\` | \`"other"\`）、基础外貌 \`dna\` 与默认出镜模式 \`default_mode\`（\`"auto"\` | \`"featured"\` | \`"pov_ambient"\`）。

【严格输出格式】
只输出一个合法 JSON 对象，不要附加任何解释或多余闲话：
{
  "characters": [
    {
      "id": "char_1",
      "name": "角色主名",
      "aliases": ["别名1", "昵称"],
      "gender": "female",
      "dna": "long dark wavy hair, parted bangs, amber eyes, pale skin, slender",
      "accessories": "silver hairpin, thin wristwatch",
      "default_uc": "short hair, blonde hair, blue eyes",
      "outfits": [
        {
          "name": "日常风衣套装",
          "tags": "beige trench coat, white collared shirt, dark pleated skirt, leather ankle boots",
          "rating": "S"
        }
      ]
    },
    {
      "id": "char_2",
      "name": "同伴或对手角色名",
      "aliases": [],
      "gender": "male",
      "dna": "short black hair, sharp grey eyes, tall, lean athletic build",
      "accessories": "silver ring",
      "default_uc": "long hair, blonde hair, beard",
      "outfits": [
        {
          "name": "深色西装",
          "tags": "charcoal tailored blazer, white dress shirt, dark slacks, dress shoes",
          "rating": "S"
        }
      ]
    }
  ],
  "user_persona": {
    "name": "玩家角色",
    "gender": "other",
    "dna": "short dark hair, lean build",
    "default_mode": "auto"
  }
}`;

  assert.equal(isLegacyDefaultPrompt('step1', legacyV1Step1), true);
  assert.equal(isLegacyV1Prompt('step1', legacyV1Step1), true);
  assert.equal(isLegacyDefaultPrompt('step1', legacyV2Step1), true);
  assert.equal(isLegacyDefaultPrompt('step1', legacyV3Step1), true);

  const normCfg = normalizeConfig({
    lockChainParams: true,
    triggerScope: 'male_only',
    prompts: {
      step1: legacyV1Step1,
      step2: '',
      step3: '玩家手写自定义 Step3 提示词',
    },
    nai: { sampler: '', scale: '', noiseSchedule: '', cfgRescale: '' },
  });
  assert.equal(normCfg.lockChainParams, false);
  assert.equal(normCfg.triggerScope, 'male_only');
  assert.equal(normCfg.prompts.step1, '', '旧版 v1 Step1 默认提示词应自动清空回退新版');
  assert.equal(normCfg.prompts.step2, '');
  assert.equal(normCfg.prompts.step3, '玩家手写自定义 Step3 提示词', '玩家自定义提示词必须保留');

  const normV2Cfg = normalizeConfig({
    triggerScope: 'characters_only',
    prompts: { step1: legacyV2Step1, step2: '', step3: '' },
  });
  assert.equal(normV2Cfg.triggerScope, 'characters_only');
  assert.equal(normV2Cfg.prompts.step1, '', '旧版 v2 Step1 默认提示词应自动清空回退 v4');

  const normV3Cfg = normalizeConfig({
    prompts: { step1: legacyV3Step1, step2: '', step3: '' },
  });
  assert.equal(normV3Cfg.prompts.step1, '', '旧版 v3 Step1 默认提示词应自动清空回退 v4');
  assert.equal(normV3Cfg.enrichmentLevel, 'cinematic');
  assert.equal(normV3Cfg.promptFormat, 'mixed');
  assert.equal(normCfg.nai.sampler, 'k_euler_ancestral');
  assert.equal(normCfg.nai.scale, 5.5);
  assert.equal(normCfg.nai.noiseSchedule, 'karras');
  assert.equal(normCfg.nai.cfgRescale, 0);

  // Step 2 triggerScope 动态附加中性约束验证
  const s2CharsOnly = buildStep2PromptPayload({ messageText: '测试正文', triggerScope: 'characters_only' });
  assert.match(s2CharsOnly.userPrompt, /仅当本楼存在角色实际出场入镜时规划画面/);
  const s2MaleOnly = buildStep2PromptPayload({ messageText: '测试正文', triggerScope: 'male_only' });
  assert.match(s2MaleOnly.userPrompt, /仅当本楼存在男性角色实际在场出镜时规划画面/);
  const s2All = buildStep2PromptPayload({ messageText: '测试正文', triggerScope: 'all' });
  assert.ok(!s2All.userPrompt.includes('触发范围约束'));

  // Step 3 原文直通、双路四桶 fallback 词库召回、S 级衣橱物理隔离验证
  const sampleArchive = {
    characters: [
      {
        name: '林晚',
        gender: 'female',
        dna: 'long silver hair, amber eyes',
        outfits: [
          { name: '日常白衬衫', tags: 'white silk blouse, navy skirt', rating: 'S' },
          { name: '真丝吊带睡裙', tags: 'sheer silk slip', rating: 'R' },
          { name: '极简私密装', tags: 'micro lingerie', rating: 'X' },
        ],
      },
    ],
  };
  const s3Payload = buildStep3PromptPayload(
    {
      skipped: false,
      frames: [
        {
          frame_id: 'f1',
          rating: 'S',
          size: '832x1216',
          camera: { shot: 'cowboy shot', angle: 'eye level' },
          environment: { location: '咖啡馆', lighting: '柔光' },
          subjects: [{ name: '林晚', gender: 'female', posture_and_hands: '站姿 微笑' }],
          vault_queries: { pose: '', expression: '', camera_lighting: '', wardrobe_scene: '' },
        },
      ],
    },
    sampleArchive,
    { ratingCap: 'X' },
    '',
    {
      targetText: '午后的咖啡馆里，林晚穿着白衬衫站在窗边，带着浅笑脸红看过来，窗外柔光逆光洒在肩头。',
      userDemand: '推近到半身特写，眼神温柔',
      mvuStateSummary: '地点：街角咖啡馆；天气：晴朗午后',
    },
  );
  assert.match(s3Payload.userPrompt, /【当前楼层正文原文（供核准服饰\/道具\/神态细节）】/);
  assert.match(s3Payload.userPrompt, /午后的咖啡馆里/);
  assert.match(s3Payload.userPrompt, /【用户附加画面要求】/);
  assert.match(s3Payload.userPrompt, /推近到半身特写/);
  assert.match(s3Payload.userPrompt, /【前序场景与人物状态参考】/);

  const f1Vault = s3Payload.vaultByFrame.f1;
  const totalVaultHits = Object.values(f1Vault).reduce((acc, arr) => acc + arr.length, 0);
  assert.ok(totalVaultHits > 0, '即使 Step 2 vault_queries 为空，也应通过正文/分镜 fallback 召回词料桶');
  for (const bucketItems of Object.values(f1Vault)) {
    for (const it of bucketItems) {
      assert.equal(it.rating, 'S', 'S 级帧词料桶召回不得泄露 R/X 词条');
    }
  }

  const matchedS = collectMatchedDnaRecords(
    { frames: [{ frame_id: 'f1', rating: 'S', subjects: [{ name: '林晚' }] }] },
    sampleArchive,
    'X',
  );
  assert.deepEqual(matchedS[0].outfits.map((o) => o.name), ['日常白衬衫'], 'S 级帧必须过滤掉 R 与 X 级服装');

  const matchedCapped = collectMatchedDnaRecords(
    { frames: [{ frame_id: 'f1', rating: 'X', subjects: [{ name: '林晚' }] }] },
    sampleArchive,
    'S',
  );
  assert.deepEqual(matchedCapped[0].outfits.map((o) => o.name), ['日常白衬衫'], 'ratingCap=S 时必须封顶过滤 R 与 X 级服装');

  // ① 智绘姬风格预设 JSON 导入外部画师串
  const zhjRes = parseExternalArtistChain({
    name: '智绘姬柔光串',
    prompt_config: {
      positive_prefix: 'masterpiece, very aesthetic',
      artist_string: '1.2::artist:ask_(askzy)::, artist:ixy',
      positive_suffix: 'soft lighting',
      negative_prompt: 'lowres, bad hands',
    },
    generation_params: {
      model: 'nai-diffusion-4-5-full',
      sampler: 'k_euler_ancestral',
      steps: 26,
      cfg_scale: 6.2,
      cfg_rescale: 0.15,
      noise_schedule: 'karras',
      width: 1216,
      height: 832,
      variety: true,
    },
  });
  assert.equal(zhjRes.ok, true);
  assert.equal(zhjRes.sourceType, 'zhihuiji_nai');
  assert.equal(zhjRes.chains.length, 1);
  assert.match(zhjRes.chains[0].positive_prefix, /masterpiece, very aesthetic/);
  assert.match(zhjRes.chains[0].positive_prefix, /artist:ask_\(askzy\)/);
  assert.equal(zhjRes.chains[0].positive_suffix, 'soft lighting');
  assert.equal(zhjRes.chains[0].negative, 'lowres, bad hands');

  // ② NovelAI 官方图片元数据 Comment JSON 导入外部画师串
  const naiMetaRes = parseExternalArtistChain({
    prompt: 'masterpiece, best quality, 1.3::artist:nixeu::, 1girl, solo, sunset',
    uc: 'lowres, bad anatomy',
    steps: 28,
    scale: 5.8,
    cfg_rescale: 0.1,
    sampler: 'k_dpmpp_2m',
    noise_schedule: 'native',
    width: 896,
    height: 1152,
    sm: true,
    sm_dyn: false,
    seed: 998877,
  });
  assert.equal(naiMetaRes.ok, true);
  assert.equal(naiMetaRes.sourceType, 'novelai_metadata');
  assert.equal(naiMetaRes.chains.length, 1);
  assert.match(naiMetaRes.chains[0].positive_prefix, /artist:nixeu/);
  assert.equal(naiMetaRes.chains[0].negative, 'lowres, bad anatomy');

  // ③ 绘幕原生画师串集合导入
  const nativePkgRes = parseExternalArtistChain({
    chains: [listChains()[0], { id: 'pkg_chain', name: '包内画师串', positive_prefix: 'artist:demo' }],
  });
  assert.equal(nativePkgRes.ok, true);
  assert.equal(nativePkgRes.sourceType, 'cineframe_chain');
  assert.equal(nativePkgRes.chains.length, 2);

  // ④ 纯文本画师串导入
  const plainTextRes = parseExternalArtistChain('masterpiece, 1.2::artist:ask_(askzy)::', '纯文本测试');
  assert.equal(plainTextRes.ok, true);
  assert.equal(plainTextRes.sourceType, 'plain_text');
  assert.equal(plainTextRes.chains.length, 1);
  assert.equal(plainTextRes.chains[0].name, '纯文本测试');
});

/* ============================================================================
 * 2. 端到端集成测试：路由契约、密钥脱敏、独立四步流水线、分步与 0-LLM 直出
 * ========================================================================== */

test('CineFrame 全链路端到端集成测试（Mock LLM + NAI ZIP + ComfyUI）', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cineframe-e2e-'));
  const userDirs = {
    root: tempRoot,
    userImages: path.join(tempRoot, 'user_images'),
  };

  const validPng = createValidPngBuffer(64, 64);
  const validZip = buildDeflateZip('image_0.png', validPng);

  // 追踪请求记录
  const llmCalls = [];
  const naiSubRequests = [];
  const naiGenRequests = [];
  const comfyPromptRequests = [];

  const mockLlmServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'mock-director-v1' }, { id: 'mock-expander-v1' }] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = await readReqJson(req);
      const sys = String(body.messages?.[0]?.content || '');
      const usr = String(body.messages?.[body.messages.length - 1]?.content || '');
      let stage = 'unknown';
      let content = '{}';

      if (sys.includes('Visual Character Archivist') || usr.includes('【角色卡名称】')) {
        stage = 'step1';
        content = JSON.stringify({
          characters: [
            {
              id: 'char_lin',
              name: '林晚',
              aliases: ['晚晚'],
              gender: 'female',
              dna: '1girl, long silver hair, amber eyes, pale skin',
              accessories: 'silver hairpin',
              default_uc: 'short hair, blue eyes',
              outfits: [{ name: '书房常服', tags: 'white silk blouse, black skirt', rating: 'S' }],
            },
          ],
          user_persona: { name: '陈屿', gender: 'male', dna: '1boy, short black hair', default_mode: 'auto' },
          recommended_chain: '',
        });
      } else if (sys.includes('Visual Storyboard Director') || usr.includes('【当前楼层最新正文')) {
        stage = 'step2';
        content = '<think>构造单帧分镜</think>\n```json\n' + JSON.stringify({
          skipped: false,
          skip_reason: '',
          frames: [
            {
              frame_id: 'f1',
              title: '黄昏书房',
              anchor_quote: '林晚靠在老旧胡桃木书桌旁翻开信笺。',
              rating: 'S',
              size: '832x1216',
              camera: { shot: 'cowboy shot', angle: 'eye level', composition: '中景斜阳侧逆光' },
              environment: { location: '老旧木质书房', lighting: '黄昏暖金斜阳', atmosphere: '静谧温柔' },
              subjects: [
                {
                  name: '林晚',
                  gender: 'female',
                  presence_mode: 'featured',
                  position: 'center',
                  outfit_desc: '白色真丝衬衫配黑色半身裙',
                  posture_and_hands: '斜靠书桌沿，双手捧着泛黄信纸',
                  expression_and_gaze: '低眉浅笑，目光停在信纸上',
                },
              ],
              interaction_desc: '',
              vault_queries: {
                pose: '靠墙 捧书',
                expression: '浅笑',
                camera_lighting: '黄昏 逆光',
                wardrobe_scene: '白衬衫 书房',
              },
            },
          ],
        }) + '\n```';
      } else if (sys.includes('Bilingual Prompt Expander') || usr.includes('【Step 2 中文视听分镜单】')) {
        stage = 'step3';
        content = JSON.stringify({
          frames: [
            {
              frame_id: 'f1',
              base_caption: '1girl, solo, cowboy shot, wooden study room, warm sunset light through window',
              characters: [
                {
                  name: '林晚',
                  gender: 'female',
                  prompt: 'girl, long silver hair, amber eyes, pale skin, white silk blouse, black skirt, holding letter, gentle smile',
                  uc: 'short hair, blue eyes',
                  center: null,
                },
              ],
              negative_extra: '',
            },
          ],
        });
      }

      llmCalls.push({ stage, model: body.model, usrLen: usr.length });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        id: 'chatcmpl-mock',
        choices: [{ message: { role: 'assistant', content } }],
        usage: { total_tokens: 100 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const mockNaiServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/user/subscription') {
      naiSubRequests.push({ auth: req.headers.authorization });
      if (req.headers.authorization === 'Bearer bad-key-secret') {
        res.statusCode = 401;
        res.end('Unauthorized bad-key-secret');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        tier: 3,
        active: true,
        trainingStepsLeft: { fixedTrainingStepsLeft: 9000, purchasedTrainingSteps: 500 },
        perks: { unlimitedImageGeneration: true },
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/ai/generate-image') {
      const body = await readReqJson(req);
      naiGenRequests.push(body);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/x-zip-compressed');
      res.end(validZip);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const comfyPromptId = 'comfy-prompt-001';
  const mockComfyServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/system_stats') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ system: { os: 'win32' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/object_info/CheckpointLoaderSimple') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['NoobAI-XL-v1.1.safetensors']] } } },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/object_info/KSampler') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        KSampler: { input: { required: { sampler_name: [['euler_ancestral']], scheduler: [['normal', 'karras']] } } },
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/prompt') {
      const body = await readReqJson(req);
      comfyPromptRequests.push(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: comfyPromptId, number: 1 }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/history/${comfyPromptId}`) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        [comfyPromptId]: {
          status: { status_str: 'success', completed: true },
          outputs: { '9': { images: [{ filename: 'cf_comfy_out.png', subfolder: '', type: 'output' }] } },
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/queue') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      res.setHeader('Content-Type', 'image/png');
      res.end(validPng);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const llmBase = await startServer(mockLlmServer);
  const naiBase = await startServer(mockNaiServer);
  const comfyBase = await startServer(mockComfyServer);

  const { router, server: appServer } = createMiniExpressRouter(userDirs);
  await plugin.init(router);
  const appBase = await startServer(appServer);

  t.after(async () => {
    await plugin.exit();
    await Promise.all([
      new Promise((r) => appServer.close(r)),
      new Promise((r) => mockLlmServer.close(r)),
      new Promise((r) => mockNaiServer.close(r)),
      new Promise((r) => mockComfyServer.close(r)),
    ]);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const api = async (subPath, opts = {}) => {
    const res = await fetch(`${appBase}/api/plugins/cineframe${subPath}`, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      return { status: res.status, data: await res.json() };
    }
    return { status: res.status, buffer: Buffer.from(await res.arrayBuffer()), headers: res.headers };
  };

  // --- A. /bootstrap 与 /universal-script 契约验证 ---
  const bootRes = await api('/bootstrap');
  assert.equal(bootRes.status, 200);
  const boot = bootRes.data;
  assert.equal(boot.ok, true);
  assert.ok(Array.isArray(boot.factoryChains) && boot.factoryChains.length > 0);
  assert.equal(boot.factoryChains[0].params, undefined, '下发画师串不得捆绑 params');
  assert.ok(Array.isArray(boot.builtinWriterPresets) && boot.builtinWriterPresets.length >= 2);
  assert.ok(Array.isArray(boot.writerKnowledgeModules) && boot.writerKnowledgeModules.length === 6);
  assert.equal(boot.promptVersion, 8);
  assert.ok(Array.isArray(boot.worldbooks));
  assert.ok(boot.defaultPrompts?.writer);
  assert.equal(boot.config.enrichmentLevel, 'cinematic');
  assert.equal(boot.config.promptFormat, 'mixed');
  assert.ok(Array.isArray(boot.chains) && boot.chains.length >= boot.factoryChains.length);

  // /presets/parse 路由验证（与 /chains/parse 共享画师串解析契约）
  const parseRes = await api('/presets/parse', {
    method: 'POST',
    body: {
      name: '路由导入测试',
      prefix: 'masterpiece',
      artist: 'artist:demo',
      uc: 'lowres',
      steps: 25,
      scale: 6.0,
    },
  });
  assert.equal(parseRes.status, 200);
  assert.equal(parseRes.data.ok, true);
  assert.equal(parseRes.data.chains[0].name, '路由导入测试');
  assert.match(parseRes.data.chains[0].positive_prefix, /masterpiece, artist:demo/);
  assert.equal(parseRes.data.chains[0].negative, 'lowres');

  const badParseRes = await api('/presets/parse', { method: 'POST', body: { foo: 'bar' } });
  assert.equal(badParseRes.status, 400);
  assert.equal(badParseRes.data.ok, false);
  assert.ok(boot.defaultPrompts?.step1 && boot.defaultPrompts?.step2 && boot.defaultPrompts?.step3);
  assert.ok(boot.defaultComfyWorkflow?.prompt);
  assert.ok(Array.isArray(boot.activePacks));
  assert.ok(Array.isArray(boot.llmPresets));
  assert.ok(boot.vaultStats?.totalCount > 0);
  assert.equal(boot.config.ratingCap, 'X');
  assert.equal(boot.config.nai.gatewayUrl, undefined, '严禁残留 gatewayUrl');
  assert.equal(boot.config.nai.workerUrl, undefined, '严禁残留 workerUrl');
  assert.equal(boot.config.nai.vaultName, undefined, '严禁残留 vaultName');

  const scriptRes = await api('/universal-script');
  assert.equal(scriptRes.status, 200);
  assert.equal(scriptRes.data.exists, true);
  assert.equal(scriptRes.data.script.id, 'cineframe_universal_bridge');
  assert.equal(scriptRes.data.script.type, 'script');
  assert.equal(scriptRes.data.script.enabled, true);
  assert.deepEqual(scriptRes.data.script.button, { enabled: false, buttons: [] });
  assert.deepEqual(scriptRes.data.script.export_with, { data: false, button: false });
  assert.ok(scriptRes.data.script.content.includes('collectTurnContext'));
  assert.ok(scriptRes.data.script.content.includes('cf-wb'));
  assert.ok(scriptRes.data.script.info.includes('/cf-wb'));

  // --- B. /config 往返保存、密钥掩码与 customChains/chainTagOverrides 生效 ---
  const secretKey1 = 'pst-secret-key-alpha-11111';
  const secretKey2 = 'pst-secret-key-beta-22222';
  const llmSecret = 'sk-llm-secret-99999999';

  const saveCfgRes = await api('/config', {
    method: 'POST',
    body: {
      activeEngine: 'nai',
      activeChainId: 'custom_test_chain',
      cooldownMs: 0,
      extraPositive: 'global_pos_tag',
      extraNegative: 'global_neg_tag',
      customChains: [
        {
          id: 'custom_test_chain',
          name: '测试自定义串',
          positive_prefix: '1.2::custom_style::, 1.1::cinematic_focus::',
          positive_suffix: 'soft glow',
          negative: 'lowres',
          params: { sampler: 'k_euler', noise_schedule: 'karras', scale: 6.2, cfg_rescale: 0.1, steps: 24 },
        },
      ],
      chainTagOverrides: {
        custom_test_chain: { customSuffix: 'overridden_suffix' },
      },
      nai: {
        baseUrl: naiBase,
        keys: [secretKey1, secretKey2],
        apiKey: secretKey1,
        model: 'nai-diffusion-4-5-full',
        sampler: '',
        noiseSchedule: '',
        steps: 28,
        scale: '',
        cfgRescale: '',
        v5Compat: true,
        useCoords: true,
      },
      comfyui: {
        baseUrl: comfyBase,
        workflowMode: 'builtin',
        ckptName: 'NoobAI-XL-v1.1.safetensors',
        samplerName: 'euler_ancestral',
        scheduler: 'normal',
        steps: 20,
        cfg: 5.5,
        sizeKey: '832x1216',
      },
      llm: {
        profiles: [
          {
            id: 'mock_llm',
            name: 'Mock LLM',
            providerId: 'openai_compat',
            protocol: 'openai',
            baseUrl: `${llmBase}/v1`,
            apiKey: llmSecret,
            model: 'mock-director-v1',
          },
        ],
        slots: { step1: 'mock_llm', step2: 'mock_llm', step3: 'mock_llm' },
      },
    },
  });
  assert.equal(saveCfgRes.status, 200);
  const maskedCfg = saveCfgRes.data.config;
  assert.ok(maskedCfg.nai.apiKey.startsWith(MASK_PREFIX));
  assert.equal(maskedCfg.nai.keys.length, 2);
  assert.ok(maskedCfg.nai.keys.every((k) => k.startsWith(MASK_PREFIX)));
  assert.ok(maskedCfg.llm.profiles[0].apiKey.startsWith(MASK_PREFIX));
  assert.ok(!JSON.stringify(maskedCfg).includes(secretKey1));
  assert.ok(!JSON.stringify(maskedCfg).includes(secretKey2));
  assert.ok(!JSON.stringify(maskedCfg).includes(llmSecret));

  // 用带掩码的 config 再次保存（如用户只修改 steps），验证原明文密钥不丢失
  maskedCfg.nai.steps = 26;
  const resaveRes = await api('/config', { method: 'POST', body: maskedCfg });
  assert.equal(resaveRes.status, 200);

  // 连测 NAI / Comfy / LLM
  const naiTestOk = await api('/nai/test', { method: 'POST', body: resaveRes.data.config.nai });
  assert.equal(naiTestOk.data.ok, true);
  assert.equal(naiTestOk.data.anlas, 9500);
  assert.equal(naiSubRequests[0].auth, `Bearer ${secretKey1}`);

  const naiTestBad = await api('/nai/test', { method: 'POST', body: { baseUrl: naiBase, apiKey: 'bad-key-secret' } });
  assert.equal(naiTestBad.data.ok, false);
  assert.ok(!naiTestBad.data.message.includes('bad-key-secret'), '错误消息中的密钥必须脱敏');

  const comfyInspect = await api('/comfy/inspect', { method: 'POST', body: { baseUrl: comfyBase } });
  assert.equal(comfyInspect.data.ok, true);
  assert.deepEqual(comfyInspect.data.checkpoints, ['NoobAI-XL-v1.1.safetensors']);

  const llmModels = await api('/llm/models', { method: 'POST', body: { profileId: 'mock_llm' } });
  assert.equal(llmModels.data.ok, true);
  assert.equal(llmModels.data.models.length, 2);

  // --- C. 完整流水线端到端实测（v1.3 Step 1 0-Token 本地挂书对齐 + Step 2/3 LLM + NAI ZIP 落盘） ---
  const cardBundle = {
    cardName: '书房的林晚',
    cardSlug: 'study_linwan',
    description: '林晚是一位银发琥珀瞳的少女，常戴银色发卡。',
    personality: '温和克制',
    scenario: '黄昏书房',
    userName: '陈屿',
    userPersona: '黑短发青年',
    worldbookEntries: [{ name: '书房设定', keys: ['书房'], constant: true, content: '老旧胡桃木书房，窗外斜阳。' }],
  };
  const targetText = '黄昏的光斜照进书房。林晚靠在老旧胡桃木书桌旁翻开信笺。她唇角带着极浅的笑意。';

  // 先用独立世界书写入 /worldbooks 并绑定 study_linwan（含锁定角色档案供后续验证）
  const createWbRes = await api('/worldbooks', {
    method: 'POST',
    body: {
      bindCardSlug: 'study_linwan',
      worldbook: {
        id: 'wb_study_linwan',
        name: '书房的林晚 · 绘图世界书',
        boundCards: ['study_linwan'],
        playerEntry: {
          enabled: true,
          name: '陈屿',
          gender: 'male',
          framePreference: 'auto',
          appearanceCn: '黑短发青年',
          dnaTags: '1boy, short black hair',
        },
        entries: [
          {
            id: 'char_lin',
            kind: 'character',
            title: '林晚',
            name: '林晚',
            aliases: ['晚晚'],
            gender: 'female',
            triggerMode: 'character_present',
            appearanceCn: '银发琥珀瞳少女，常戴银色发卡',
            dnaTags: '1girl, long silver hair, amber eyes, pale skin, silver hairpin',
            baseOutfits: [{ label: '书房常服', sceneHint: '书房', tagsEn: 'white silk blouse, black skirt', rating: 'S' }],
            defaultUc: 'short hair, blue eyes',
            locked: true,
            source: 'manual',
          },
          {
            id: 'lore_study',
            kind: 'lore',
            title: '胡桃木书房',
            category: 'location',
            triggerMode: 'constant',
            injectStep2: true,
            injectStep3: false,
            contentStep2: '老旧胡桃木书房，黄昏暖金斜阳照入室内',
          },
        ],
      },
    },
  });
  assert.equal(createWbRes.status, 200);
  assert.equal(createWbRes.data.worldbook.id, 'wb_study_linwan');

  const run1Res = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      cardBundle,
      targetText,
      historyText: '[#0 陈屿]: 晚晚，信收到了吗？',
      stateVars: { 地点: '书房', 时间: '黄昏' },
      startStep: 1,
      stopAfterStep: 4,
      maxFrames: 1,
      characterScope: 'all',
    },
  });
  assert.equal(run1Res.status, 200);
  const job1Id = run1Res.data.jobId;
  assert.ok(job1Id);

  let job1 = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${job1Id}`);
    job1 = jr.data.job;
    if (job1.status === 'completed' || job1.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(job1.status, 'completed', `Job1 失败: ${job1.error}`);

  // v1.3.0: Step 1 在运行时为 0-Token 本地挂书对齐，仅 Step 2 和 Step 3 发起独立 LLM 请求
  assert.deepEqual(
    llmCalls.map((c) => c.stage),
    ['step2', 'step3'],
    'v1.3 运行时 Step 1 必须 0-Token 本地挂书，仅 Step 2/3 发起独立 LLM 请求',
  );
  assert.equal(job1.step1CacheHit, true);
  assert.equal(job1.activeWorldbookSummary?.primaryBookId, 'wb_study_linwan');
  assert.equal(naiGenRequests.length, 1);
  assert.match(naiGenRequests[0].input, /custom_style/);
  assert.match(naiGenRequests[0].input, /overridden_suffix/);
  assert.match(naiGenRequests[0].input, /global_pos_tag/);

  assert.equal(job1.images.length, 1);
  const img1 = job1.images[0];
  assert.ok(img1.id && img1.imageId);
  assert.ok(img1.imageUrl.startsWith('/user/images/cineframe/'));
  assert.equal(img1.url, img1.imageUrl);
  assert.equal(img1.stImageUrl, img1.imageUrl);
  assert.ok(img1.fallbackMediaUrl.includes('/gallery/file/study_linwan/'));
  assert.ok(img1.baseCaption && Array.isArray(img1.charCaptions) && img1.storyboard);

  // 验证落盘 PNG 文件与媒体兜底路由
  const savedPngPath = path.join(userDirs.userImages, 'cineframe', 'study_linwan', `${img1.imageId}.png`);
  assert.equal(fs.existsSync(savedPngPath), true);
  const fileRes = await api(`/gallery/file/study_linwan/${img1.imageId}`);
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(fileRes.buffer.subarray(0, 8), validPng.subarray(0, 8));

  // --- D. 验证世界书向后兼容 /cards 桥接 & 世界书更新锁定 DNA 生效 ---
  const cardRes = await api('/cards/study_linwan');
  assert.equal(cardRes.status, 200);
  const cardProf = cardRes.data.card;
  assert.ok(cardProf.player && cardProf.player.name === '陈屿');
  assert.equal(cardProf.characters[0].dnaTags, cardProf.characters[0].dna);
  assert.equal(cardProf.characters[0].negativeTags, cardProf.characters[0].default_uc);
  assert.equal(cardProf.characters[0].outfits[0].label, '书房常服');

  // 更新世界书角色 DNA 并保存
  const wbGetRes = await api('/worldbooks/wb_study_linwan');
  assert.equal(wbGetRes.status, 200);
  const wbToUpdate = wbGetRes.data.worldbook;
  wbToUpdate.entries[0].dnaTags = '1girl, long silver hair, amber eyes, custom_locked_dna';
  const putWbRes = await api('/worldbooks/wb_study_linwan', { method: 'PUT', body: { worldbook: wbToUpdate } });
  assert.equal(putWbRes.status, 200);
  assert.equal(putWbRes.data.worldbook.entries[0].dnaTags, '1girl, long silver hair, amber eyes, custom_locked_dna');

  // 二次运行 -> Step 1 0-Token 挂载最新世界书，且 polisher 强锁 custom_locked_dna
  const llmCountBeforeRun2 = llmCalls.length;
  const run2Res = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      cardBundle,
      targetText,
      startStep: 1,
      stopAfterStep: 4,
      maxFrames: 1,
    },
  });
  let job2 = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${run2Res.data.jobId}`);
    job2 = jr.data.job;
    if (job2.status === 'completed' || job2.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(job2.status, 'completed');
  assert.equal(job2.step1CacheHit, true);
  assert.deepEqual(
    llmCalls.slice(llmCountBeforeRun2).map((c) => c.stage),
    ['step2', 'step3'],
    'v1.3 运行时 Step 1 应 0-Token 本地挂书，仅调用 Step 2 和 Step 3',
  );
  assert.match(job2.expandedFrames[0].characters[0].prompt, /custom_locked_dna/);

  // --- E. ComfyUI 引擎端到端（含 customChains + 节点注入 + PNG 落盘） ---
  await api('/config', {
    method: 'POST',
    body: { activeEngine: 'comfyui', activeChainId: 'custom_test_chain' },
  });
  const llmCountBeforeComfy = llmCalls.length;
  const comfyRunRes = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      cardBundle,
      targetText,
      startStep: 1,
      stopAfterStep: 4,
      maxFrames: 1,
    },
  });
  let comfyJob = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${comfyRunRes.data.jobId}`);
    comfyJob = jr.data.job;
    if (comfyJob.status === 'completed' || comfyJob.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(comfyJob.status, 'completed', `ComfyUI 任务失败: ${comfyJob.error}`);
  assert.equal(llmCalls.length - llmCountBeforeComfy, 2);
  assert.equal(comfyPromptRequests.length, 1);
  assert.match(comfyPromptRequests[0].prompt['6'].inputs.text, /\(custom_style:1\.2\)/);
  assert.equal(comfyJob.images[0].engine, 'comfyui');
  assert.ok(fs.existsSync(path.join(userDirs.userImages, 'cineframe', 'study_linwan', `${comfyJob.images[0].imageId}.png`)));

  // --- F. tavern_host 分步协同 (/stages/build-prompt -> /stages/parse-output) + Step 4 0-LLM 换 Seed 直出 ---
  await api('/config', {
    method: 'POST',
    body: { activeEngine: 'nai', llm: { slots: { step1: 'tavern_host', step2: 'tavern_host', step3: 'tavern_host' } } },
  });

  // Step 1 缓存命中直接 skip: true
  const s1CacheBuild = await api('/stages/build-prompt', {
    method: 'POST',
    body: { stage: 1, cardSlug: 'study_linwan', cardBundle },
  });
  assert.equal(s1CacheBuild.data.skip, true);
  assert.equal(s1CacheBuild.data.skipped, false);
  assert.ok(s1CacheBuild.data.cardProfile);

  // Step 2 build-prompt -> parse-output
  const s2Build = await api('/stages/build-prompt', {
    method: 'POST',
    body: { stage: 2, cardSlug: 'study_linwan', targetText, maxFrames: 1, characterScope: 'all' },
  });
  assert.equal(s2Build.data.skip, false);
  assert.ok(Array.isArray(s2Build.data.messages) && s2Build.data.messages.length >= 2);

  const s2Parse = await api('/stages/parse-output', {
    method: 'POST',
    body: {
      stage: 2,
      cardSlug: 'study_linwan',
      targetText,
      rawOutput: JSON.stringify({
        skipped: false,
        frames: [{
          frame_id: 'f1',
          anchor_quote: '林晚靠在老旧胡桃木书桌旁翻开信笺。',
          camera: { shot: 'upper body', angle: 'eye level' },
          environment: { location: '书房' },
          subjects: [{ name: '林晚', gender: 'female', outfit_desc: '白衬衫', posture_and_hands: '捧信', expression_and_gaze: '浅笑' }],
        }],
      }),
    },
  });
  assert.equal(s2Parse.data.skipped, false);
  assert.equal(s2Parse.data.storyboard.frames.length, 1);

  // Step 3 build-prompt -> parse-output
  const s3Build = await api('/stages/build-prompt', {
    method: 'POST',
    body: { stage: 3, cardSlug: 'study_linwan', storyboard: s2Parse.data.storyboard },
  });
  assert.ok(Array.isArray(s3Build.data.messages) && s3Build.data.messages.length >= 2);

  const s3Parse = await api('/stages/parse-output', {
    method: 'POST',
    body: {
      stage: 3,
      cardSlug: 'study_linwan',
      storyboard: s2Parse.data.storyboard,
      rawOutput: JSON.stringify({
        frames: [{
          frame_id: 'f1',
          base_caption: '1girl, solo, upper body, indoor study',
          characters: [{ name: '林晚', gender: 'female', prompt: 'girl, white blouse, smile', uc: '' }],
          negative_extra: '',
        }],
      }),
    },
  });
  assert.equal(s3Parse.data.expandedFrames.length, 1);
  assert.ok(Array.isArray(s3Parse.data.expandedFrames[0].char_captions));

  // Step 4 0-LLM 换 Seed 直出
  const llmCountBeforeSeed = llmCalls.length;
  const seedRunRes = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      startStep: 4,
      stopAfterStep: 4,
      storyboard: s2Parse.data.storyboard,
      expandedFrames: s3Parse.data.expandedFrames,
      seed: '987654321',
    },
  });
  let seedJob = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${seedRunRes.data.jobId}`);
    seedJob = jr.data.job;
    if (seedJob.status === 'completed' || seedJob.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(seedJob.status, 'completed', `换 Seed 直出失败: ${seedJob.error}`);
  assert.equal(llmCalls.length, llmCountBeforeSeed, 'Step 4 换 Seed 重绘必须为 0 LLM 调用');
  assert.equal(naiGenRequests[naiGenRequests.length - 1].parameters.seed, 987654321);
  assert.equal(seedJob.images[0].seed, 987654321);

  // --- G. startStep=1 & stopAfterStep=1 同步返回 cardProfile + 断点暂停/续跑 + SSE + gallery/prune ---
  const syncS1Res = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      cardBundle,
      startStep: 1,
      stopAfterStep: 1,
    },
  });
  assert.equal(syncS1Res.status, 200);
  assert.equal(syncS1Res.data.ok, true);
  assert.ok(syncS1Res.data.cardProfile && syncS1Res.data.cardProfile.cardSlug === 'study_linwan');

  // 切换 Step 2/3 为 mock_llm，连接 SSE 并测试 stopAfterStep=2 暂停 -> startStep=3 续跑
  await api('/config', {
    method: 'POST',
    body: { llm: { slots: { step1: 'mock_llm', step2: 'mock_llm', step3: 'mock_llm' } } },
  });

  const sseEvents = [];
  const sseAbort = new AbortController();
  const sseReady = (async () => {
    const resp = await fetch(`${appBase}/api/plugins/cineframe/events`, { signal: sseAbort.signal });
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const blocks = buf.split('\n\n');
      buf = blocks.pop() || '';
      for (const blk of blocks) {
        const evMatch = /^event:\s*(.+)$/m.exec(blk);
        const dataMatch = /^data:\s*(.+)$/m.exec(blk);
        if (evMatch && dataMatch) {
          sseEvents.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
        }
      }
    }
  })().catch(() => {});

  // 等待 SSE connected 事件
  for (let i = 0; i < 30 && !sseEvents.some((e) => e.event === 'connected'); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }

  const pauseRunRes = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      cardBundle,
      targetText,
      startStep: 2,
      stopAfterStep: 2,
    },
  });
  let pausedJob = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${pauseRunRes.data.jobId}`);
    pausedJob = jr.data.job;
    if (pausedJob.status === 'paused' || pausedJob.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(pausedJob.status, 'paused');
  assert.equal(pausedJob.step, 2);
  assert.ok(pausedJob.storyboard?.frames?.length === 1);

  const progressForPaused = sseEvents.filter((e) => e.event === 'job_progress' && e.data.jobId === pauseRunRes.data.jobId);
  assert.ok(progressForPaused.some((e) => e.data.status === 'paused' && e.data.step === 2 && e.data.storyboard));
  sseAbort.abort();
  await sseReady;

  // 修改中文分镜后从 Step 3 续跑
  pausedJob.storyboard.frames[0].environment.location = '雨夜落地窗前';
  const resumeRes = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      startStep: 3,
      stopAfterStep: 4,
      storyboard: pausedJob.storyboard,
    },
  });
  let resumedJob = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${resumeRes.data.jobId}`);
    resumedJob = jr.data.job;
    if (resumedJob.status === 'completed' || resumedJob.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(resumedJob.status, 'completed', `续跑失败: ${resumedJob.error}`);
  assert.equal(resumedJob.images[0].storyboard.environment.location, '雨夜落地窗前');

  // gallery/prune 按 keepImageIds 清理未引用图
  const galBefore = await api('/gallery?cardSlug=study_linwan');
  assert.ok(galBefore.data.total >= 2);
  const keepId = resumedJob.images[0].imageId;
  const pruneRes = await api('/gallery/prune', {
    method: 'POST',
    body: { cardSlug: 'study_linwan', keepImageIds: [keepId] },
  });
  assert.equal(pruneRes.status, 200);
  assert.ok(pruneRes.data.deletedCount >= 1);
  const galAfter = await api('/gallery?cardSlug=study_linwan');
  assert.equal(galAfter.data.total, 1);
  assert.equal(galAfter.data.items[0].imageId, keepId);

  // --- H. 前后端契约合流：PUT /config, artistPlacement, sizeMode/width/height, chainId='none', ucPreset ---
  const putCfgRes = await api('/config', {
    method: 'PUT',
    body: {
      activeEngine: 'nai',
      activeChainId: '2.5d串',
      artistPlacement: 'after_base',
      nai: { sizeMode: '1216x832', width: 1216, height: 832, ucPreset: 'human_focus', seed: '0' },
    },
  });
  assert.equal(putCfgRes.status, 200);
  assert.equal(putCfgRes.data.config.artistPlacement, 'after_base');
  assert.equal(putCfgRes.data.config.nai.sizeMode, '1216x832');
  assert.equal(putCfgRes.data.config.nai.width, 1216);
  assert.equal(putCfgRes.data.config.nai.height, 832);
  assert.equal(putCfgRes.data.config.nai.ucPreset, 3);
  assert.equal(putCfgRes.data.config.nai.seed, '');

  const customSizeRunRes = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      startStep: 4,
      stopAfterStep: 4,
      chainId: 'none',
      sizeMode: 'custom',
      width: 768,
      height: 1280,
      storyboard: s2Parse.data.storyboard,
      expandedFrames: s3Parse.data.expandedFrames,
    },
  });
  let customSizeJob = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${customSizeRunRes.data.jobId}`);
    customSizeJob = jr.data.job;
    if (customSizeJob.status === 'completed' || customSizeJob.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(customSizeJob.status, 'completed', `自定义尺寸任务失败: ${customSizeJob.error}`);
  const lastNaiReq = naiGenRequests[naiGenRequests.length - 1];
  assert.equal(lastNaiReq.parameters.width, 768);
  assert.equal(lastNaiReq.parameters.height, 1280);
  assert.equal(customSizeJob.images[0].chainId, 'none');
  assert.ok(!lastNaiReq.input.includes('realistic skin texture'), 'chainId=none 时不应注入内置画师串');

  const autoOverrideRunRes = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'study_linwan',
      startStep: 4,
      stopAfterStep: 4,
      chainId: 'none',
      sizeOverride: 'auto',
      storyboard: s2Parse.data.storyboard,
      expandedFrames: [{ ...s3Parse.data.expandedFrames[0], size: '832x1216' }],
    },
  });
  let autoOverrideJob = null;
  for (let i = 0; i < 60; i += 1) {
    const jr = await api(`/jobs/${autoOverrideRunRes.data.jobId}`);
    autoOverrideJob = jr.data.job;
    if (autoOverrideJob.status === 'completed' || autoOverrideJob.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(autoOverrideJob.status, 'completed');
  const autoNaiReq = naiGenRequests[naiGenRequests.length - 1];
  assert.equal(autoNaiReq.parameters.width, 832);
  assert.equal(autoNaiReq.parameters.height, 1216);

  // --- I. /stages/build-prompt 与 /stages/parse-output v1.2 全参透传 & polishExpandedPlan 兜底实测 ---
  const v12Stage2Build = await api('/stages/build-prompt', {
    method: 'POST',
    body: {
      stage: 2,
      cardSlug: 'study_linwan',
      targetText,
      userDemand: '拉远做三分构图',
      mvuStateSummary: '时间：傍晚；地点：书房窗边',
      recentShots: [{ mesId: 7, shot: 'close-up', angle: 'eye level' }],
      enrichmentLevel: 'lavish',
      promptFormat: 'tags',
    },
  });
  assert.equal(v12Stage2Build.status, 200);
  const s2UserPrompt = v12Stage2Build.data.messages[v12Stage2Build.data.messages.length - 1].content;
  assert.match(s2UserPrompt, /楼层 7/);
  assert.match(s2UserPrompt, /close-up/);
  assert.match(s2UserPrompt, /华丽精绘/);
  assert.match(s2UserPrompt, /拉远做三分构图/);
  assert.match(s2UserPrompt, /傍晚；地点：书房窗边/);

  const v12Stage3Build = await api('/stages/build-prompt', {
    method: 'POST',
    body: {
      stage: 3,
      cardSlug: 'study_linwan',
      storyboard: s2Parse.data.storyboard,
      targetText,
      userDemand: '强化暖色逆光',
      mvuStateSummary: '时间：傍晚；地点：书房窗边',
      enrichmentLevel: 'restrained',
      promptFormat: 'tags',
    },
  });
  assert.equal(v12Stage3Build.status, 200);
  assert.equal(v12Stage3Build.data.promptSpec.promptFormat, 'tags');
  assert.equal(v12Stage3Build.data.promptSpec.enrichmentLevel, 'restrained');
  const s3UserPrompt = v12Stage3Build.data.messages[v12Stage3Build.data.messages.length - 1].content;
  assert.match(s3UserPrompt, /经典纯标签流 \(tags\)/);
  assert.match(s3UserPrompt, /克制还原 \(restrained\)/);
  assert.match(s3UserPrompt, /强化暖色逆光/);
  assert.match(s3UserPrompt, /傍晚；地点：书房窗边/);

  const v12Stage3Parse = await api('/stages/parse-output', {
    method: 'POST',
    body: {
      stage: 3,
      cardSlug: 'study_linwan',
      storyboard: s2Parse.data.storyboard,
      enrichmentLevel: 'restrained',
      promptFormat: 'tags',
      rawOutput: JSON.stringify({
        frames: [{
          frame_id: 'f1',
          base_caption: '1girl, solo, Masterpiece, upper body, indoor study',
          characters: [{ name: '林晚', gender: 'female', prompt: 'girl, (smile:1.2), white blouse', uc: '1girl' }],
          negative_extra: '1girl',
        }],
      }),
    },
  });
  assert.equal(v12Stage3Parse.status, 200);
  const parsedStage3Frame = v12Stage3Parse.data.expandedFrames[0];
  assert.ok(!/masterpiece/i.test(parsedStage3Frame.base_caption), '/stages/parse-output 必须经过 polishExpandedPlan 剥离画质词');
  assert.match(parsedStage3Frame.characters[0].prompt, /1\.2::smile::/);
  assert.ok(!/\b1girl\b/i.test(parsedStage3Frame.negative_extra), '负向必须净除身份词 1girl');
  assert.match(parsedStage3Frame.negative_extra, /dull eyes/);
});

/* ============================================================================
 * 3. v1.2 三步统筹与本地精修护栏专项测试
 * ========================================================================== */

test('v1.2 三步统筹与本地精修护栏专项测试（灵魂档案 / 四维分镜 / 结构化词库v2 / 精修硬锁与冲突消解）', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cineframe-v12-'));
  t.after(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  // ① Step 1 解析保存并锁定保护 world_tone、style_archetype、demeanor_baseline、posture_habit 与多场景 outfits（含 scene_hint）
  const step1Json = {
    world_tone: '近现代江南雨夜都市，青石板与玻璃幕墙交错，冷青雨雾配暖黄路灯',
    characters: [
      {
        id: 'char_a',
        name: '沈清栀',
        aliases: ['清栀'],
        gender: 'female',
        dna: 'short black hair, amber eyes, mole under eye, pale skin',
        accessories: 'silver hairpin',
        default_uc: '',
        style_archetype: '清冷智性通勤风，羊绒针织与低饱和燕麦色配极简银饰',
        demeanor_baseline: '常态眉眼沉静疏离，动容时视线微垂而唇角克制轻抿',
        posture_habit: '习惯肩背靠住窗框借力，空闲手轻搭腕表或袖口',
        outfits: [
          {
            name: '外勤风衣',
            scene_hint: '雨夜街头 / 通勤外出',
            tags: 'oatmeal wool trench coat, ivory silk blouse, charcoal skirt',
            rating: 'S',
          },
          {
            name: '书房居家针织',
            scene_hint: '室内书房 / 夜晚独处',
            tags: 'oversized cream cashmere cardigan, relaxed lounge trousers',
            rating: 'S',
          },
        ],
      },
      {
        id: 'char_b',
        name: '陆时安',
        aliases: ['时安'],
        gender: 'male',
        dna: 'long blonde hair, blue eyes, tall',
        accessories: 'silver wristwatch',
        default_uc: '',
        style_archetype: '克制深色定制正装与冷银腕表',
        demeanor_baseline: '目光锐利沉稳，思索时单侧眉梢微挑',
        posture_habit: '空闲手插在大衣口袋',
        outfits: [
          {
            name: '深灰西装',
            scene_hint: '室内办公 / 会面',
            tags: 'charcoal tailored blazer, white dress shirt, dark trousers',
            rating: 'S',
          },
        ],
      },
      {
        id: 'char_c',
        name: '周谨',
        aliases: [],
        gender: 'male',
        dna: 'short brown hair, green eyes, lean build',
        accessories: 'glasses',
        default_uc: '',
        outfits: [
          { name: '学院针织', scene_hint: '咖啡馆 / 日常', tags: 'brown knit vest, white shirt', rating: 'S' },
        ],
      },
    ],
    user_persona: {
      name: '顾行',
      gender: 'male',
      dna: 'short black hair, sharp grey eyes',
      default_mode: 'featured',
    },
  };

  const archiveV1 = parseStep1Output(JSON.stringify(step1Json), null, {
    cardSlug: 'v12_soul_card',
    cardName: '雨夜重逢',
    cardHash: 'hash_v12_001',
  });
  assert.equal(archiveV1.world_tone, step1Json.world_tone);
  assert.equal(archiveV1.characters[0].style_archetype, step1Json.characters[0].style_archetype);
  assert.equal(archiveV1.characters[0].demeanor_baseline, step1Json.characters[0].demeanor_baseline);
  assert.equal(archiveV1.characters[0].posture_habit, step1Json.characters[0].posture_habit);
  assert.equal(archiveV1.characters[0].outfits[0].scene_hint, '雨夜街头 / 通勤外出');
  assert.equal(archiveV1.characters[0].outfits[1].scene_hint, '室内书房 / 夜晚独处');

  // 锁定 char_a 后再次解析，验证锁定角色与卡级 world_tone 保护
  archiveV1.characters[0].locked = true;
  await saveCardArchive(tempDir, 'v12_soul_card', archiveV1);
  const diskArchive = readCardArchiveSync(tempDir, 'v12_soul_card');
  assert.equal(diskArchive.characters[0].locked, true);

  const reParsedArchive = parseStep1Output(
    JSON.stringify({
      world_tone: '',
      characters: [
        {
          id: 'char_a',
          name: '沈清栀',
          dna: 'long pink hair, red eyes',
          style_archetype: '被篡改的风格',
          outfits: [{ name: '错装', scene_hint: '错误场景', tags: 'pink bikini', rating: 'X' }],
        },
      ],
    }),
    diskArchive,
    { cardSlug: 'v12_soul_card', cardName: '雨夜重逢', cardHash: 'hash_v12_002' },
  );
  assert.equal(reParsedArchive.world_tone, step1Json.world_tone, '空 world_tone 不得覆盖已有基调');
  assert.equal(reParsedArchive.characters[0].dna, 'short black hair, amber eyes, mole under eye, pale skin', 'locked 角色 DNA 必须受到锁定保护');
  assert.equal(reParsedArchive.characters[0].style_archetype, step1Json.characters[0].style_archetype);
  assert.equal(reParsedArchive.characters[0].outfits[0].scene_hint, '雨夜街头 / 通勤外出');

  // ② Step 2 注入角色灵魂底稿、recentShots 跨楼机位避让提示、enrichmentLevel 档位，以及四维字段与旧字段双向回填
  const s2PromptLavish = buildStep2PromptPayload(
    {
      messageText: '雨夜书房内，沈清栀倚在窗边翻看旧账本，陆时安与周谨站在桌旁低声商议。',
      recentShots: [
        { mesId: 10, shot: 'upper body', angle: 'eye level' },
        { mesId: 11, shot: 'portrait', angle: 'eye level' },
      ],
      enrichmentLevel: 'lavish',
    },
    diskArchive,
  );
  assert.match(s2PromptLavish.userPrompt, /world_tone\): 近现代江南雨夜都市/);
  assert.match(s2PromptLavish.userPrompt, /穿搭美学基因 \(style_archetype\)/);
  assert.match(s2PromptLavish.userPrompt, /微表情基线 \(demeanor_baseline\)/);
  assert.match(s2PromptLavish.userPrompt, /体态手部习惯 \(posture_habit\)/);
  assert.match(s2PromptLavish.userPrompt, /适用:雨夜街头 \/ 通勤外出/);
  assert.match(s2PromptLavish.userPrompt, /近期已用镜头记录/);
  assert.match(s2PromptLavish.userPrompt, /楼层 10 · shot: "upper body"/);
  assert.match(s2PromptLavish.userPrompt, /华丽精绘 \(lavish\)/);

  const s2PromptRestrained = buildStep2PromptPayload(
    { messageText: '雨夜书房内，她站在桌旁。', enrichmentLevel: 'restrained' },
    diskArchive,
  );
  assert.match(s2PromptRestrained.userPrompt, /克制还原 \(restrained\)/);

  // 新四维字段 -> 旧字段回填
  const targetSample = '雨夜书房内，沈清栀倚在窗边翻看旧账本，陆时安与周谨站在桌旁低声商议。';
  const sbNewToLegacy = parseStep2Output(
    JSON.stringify({
      skipped: false,
      frames: [{
        frame_id: 'f1',
        anchor_quote: '沈清栀倚在窗边翻看旧账本',
        rating: 'S',
        size: '1216x832',
        camera: { shot: 'close-up', angle: 'three-quarter view', foreground: '微虚化雨窗玻璃', composition: '三角站位' },
        environment: { location: '江南木质书房', lighting: '暖黄台灯与冷青窗光', color_temp: '冷青对暖琥珀', atmosphere: '雨夜静谧' },
        subjects: [
          {
            name: '沈清栀',
            gender: 'female',
            presence_mode: 'featured',
            explicit_locks: '右手翻开旧账本',
            wardrobe_plan: '米白羊绒开衫配深灰居家裤',
            kinematic_completion: '左肩轻倚窗框，左手搭在腕表边缘',
            micro_expression: '视线低垂落在账本，眉梢微敛，双唇轻抿',
          },
        ],
      }],
    }),
    targetSample,
  );
  const subNew = sbNewToLegacy.frames[0].subjects[0];
  assert.equal(subNew.outfit_desc, '米白羊绒开衫配深灰居家裤');
  assert.equal(subNew.posture_and_hands, '右手翻开旧账本；左肩轻倚窗框，左手搭在腕表边缘');
  assert.equal(subNew.expression_and_gaze, '视线低垂落在账本，眉梢微敛，双唇轻抿');
  assert.equal(sbNewToLegacy.frames[0].camera.foreground, '微虚化雨窗玻璃');
  assert.equal(sbNewToLegacy.frames[0].environment.color_temp, '冷青对暖琥珀');

  // 旧字段 -> 新四维字段回填
  const sbLegacyToNew = parseStep2Output(
    JSON.stringify({
      skipped: false,
      frames: [{
        frame_id: 'f1',
        anchor_quote: '沈清栀倚在窗边翻看旧账本',
        subjects: [{
          name: '沈清栀',
          gender: 'female',
          outfit_desc: '米白羊绒开衫',
          posture_and_hands: '倚窗捧书',
          expression_and_gaze: '神色淡漠微垂眸',
        }],
      }],
    }),
    targetSample,
  );
  const subLeg = sbLegacyToNew.frames[0].subjects[0];
  assert.equal(subLeg.wardrobe_plan, '米白羊绒开衫');
  assert.equal(subLeg.explicit_locks, '倚窗捧书');
  assert.equal(subLeg.micro_expression, '神色淡漠微垂眸');

  // ③ 本地结构化词库 v2 多维召回 + 中文文学近义词扩展
  const vStats = getVaultStats();
  assert.equal(vStats.version, '2.0.0');
  assert.ok(vStats.structuredCount > 0, '词库 v2 必须包含结构化多维配方条目');

  const synExpanded = expandChineseVisualSynonyms('冷笑 夕阳 旗袍 倚靠');
  assert.match(synExpanded, /smirk/);
  assert.match(synExpanded, /sunset/);
  assert.match(synExpanded, /cheongsam/);
  assert.match(synExpanded, /leaning against/);

  const vBuckets = queryVaultBuckets(
    {
      pose: expandChineseVisualSynonyms('倚靠'),
      expression: expandChineseVisualSynonyms('冷笑'),
      camera_lighting: expandChineseVisualSynonyms('夕阳'),
      wardrobe_scene: expandChineseVisualSynonyms('旗袍'),
    },
    { maxRating: 'S', perBucketLimit: 3 },
  );
  const vFormatted = formatStructuredVaultReference(vBuckets);
  assert.match(vFormatted, /-> Tags:/);
  assert.match(vFormatted, /\[(?:T5动态|景别|视线):/);

  const s3Built = buildStep3PromptPayload(sbNewToLegacy, diskArchive, {}, '', {
    targetText: '夕阳余晖照进茶室，她穿着旗袍斜倚窗边冷笑看过来。',
    promptFormat: 'mixed',
    enrichmentLevel: 'cinematic',
  });
  assert.match(s3Built.userPrompt, /本地结构化词库 0-Token 召回参考/);
  assert.match(s3Built.userPrompt, /-> Tags:/);

  // ④ prompt-polisher.js 在 Step 3 解析链路中的硬核实证（故意制造全套违例，验证确定性修复）
  const threeCharStoryboard = {
    skipped: false,
    frames: [{
      frame_id: 'f1',
      rating: 'S',
      size: '1216x832',
      camera: { shot: 'close-up', angle: 'eye level' },
      environment: { location: '江南书房' },
      subjects: [
        { name: '沈清栀', gender: 'female', presence_mode: 'featured', explicit_locks: 'holding ledger' },
        { name: '陆时安', gender: 'male', presence_mode: 'featured', explicit_locks: 'standing beside desk' },
        { name: '周谨', gender: 'male', presence_mode: 'featured', explicit_locks: 'adjusting glasses' },
      ],
    }],
  };

  const dirtyStep3LlmOutput = JSON.stringify({
    frames: [{
      frame_id: 'f1',
      base_caption: '3characters, 1girl, 2boys, solo, Masterpiece, close-up, indoor study room, warm lamp light',
      characters: [
        {
          name: '沈清栀',
          gender: 'female',
          // 故意：漏写 amber eyes / mole under eye / short black hair；误加冲突词 long hair、dress + pants；混入 solo、Masterpiece、(smile:1.2)
          prompt: 'girl, solo, Masterpiece, long hair, dress, pants, (smile:1.2), holding ledger',
          uc: '1girl',
          center: null,
        },
        {
          name: '陆时安',
          gender: 'male',
          prompt: 'boy, solo, long blonde hair, blue eyes, tall, charcoal blazer',
          uc: '1boy',
          center: null,
        },
        {
          name: '周谨',
          gender: 'male',
          prompt: 'boy, short brown hair, green eyes, lean build, glasses, brown knit vest',
          uc: '',
          center: null,
        },
      ],
      negative_extra: '1girl, bad hands',
    }],
  });

  const polishedPlan = parseStep3Output(dirtyStep3LlmOutput, threeCharStoryboard, diskArchive, {
    promptFormat: 'mixed',
    enrichmentLevel: 'cinematic',
  });
  const pf = polishedPlan.frames[0];
  const charA = pf.characters[0];
  const charB = pf.characters[1];
  const charC = pf.characters[2];

  // 1) 冻结 DNA 100% 自动补回
  assert.match(charA.prompt, /\bshort black hair\b/, '漏写的冻结短黑发 DNA 必须自动补回');
  assert.match(charA.prompt, /\bamber eyes\b/, '漏写的冻结琥珀瞳 DNA 必须自动补回');
  assert.match(charA.prompt, /\bmole under eye\b/, '漏写的冻结泪痣 DNA 必须自动补回');
  assert.match(charA.char_caption, /\bamber eyes\b/);
  assert.match(charA.char_caption, /\bmole under eye\b/);

  // 2) 冲突词精准剔除（long hair 与冻结 short black hair 冲突；dress + pants 穿模冲突）
  assert.ok(!/\blong hair\b/.test(charA.prompt), '与冻结短发冲突的 long hair 必须被精准剔除');
  assert.ok(!(/\bdress\b/.test(charA.prompt) && /\bpants\b/.test(charA.prompt)), 'dress 与 pants 穿模冲突不得共存');

  // 3) 3 人同框景别放宽为 cowboy shot 且无 solo
  assert.match(pf.base_caption, /\bcowboy shot\b/, '3 人同框误开的 close-up 必须放宽为 cowboy shot');
  assert.ok(!/\bclose-?up\b/.test(pf.base_caption), '放宽后不得残留 close-up');
  assert.ok(!/\bsolo\b/.test(pf.base_caption), '3 人同框 base_caption 绝不可残留 solo');
  assert.ok(!/\bsolo\b/.test(charA.prompt), '3 人同框角色轨绝不可残留 solo');
  assert.ok(!/\bsolo\b/.test(charB.prompt), '3 人同框角色轨绝不可残留 solo');

  // 4) 画质越权词剥离 + 圆括号转 NAI :: + T5 全小写
  assert.ok(!/masterpiece/i.test(pf.base_caption), 'base_caption 不得残留 Masterpiece');
  assert.ok(!/masterpiece/i.test(charA.prompt), '角色轨不得残留 Masterpiece');
  assert.ok(!/\(smile:1\.2\)/.test(charA.prompt), '圆括号权重 (smile:1.2) 必须转为 NAI 语法');
  assert.match(charA.prompt, /1\.2::smile::/, '圆括号权重应转为 1.2::smile::');

  // 5) 负向净除身份词 + 自动补齐抗死鱼眼 + 双/多角色发色瞳色跨轨防串色 uc
  assert.ok(!/\b1girl\b/i.test(pf.negative_extra), 'negative_extra 必须净除身份词 1girl');
  assert.ok(!/\b1girl\b/i.test(pf.negative_prompt), 'negative_prompt 必须同步净除身份词 1girl');
  assert.match(pf.negative_extra, /dull eyes/);
  assert.match(pf.negative_extra, /lifeless eyes/);
  assert.match(pf.negative_extra, /wooden expression/);

  assert.ok(!/\b1girl\b/i.test(charA.uc), '角色 A uc 必须净除 1girl');
  assert.ok(!/\b1boy\b/i.test(charB.uc), '角色 B uc 必须净除 1boy');
  assert.match(charA.uc, /\bblonde hair\b/, '角色 A uc 必须自动补齐角色 B 发色防串色');
  assert.match(charA.uc, /\bblue eyes\b/, '角色 A uc 必须自动补齐角色 B 瞳色防串色');
  assert.match(charB.uc, /\bblack hair\b/, '角色 B uc 必须自动补齐角色 A 发色防串色');
  assert.match(charB.uc, /\bamber eyes\b/, '角色 B uc 必须自动补齐角色 A 瞳色防串色');
  assert.match(charC.uc, /\bamber eyes\b/);
  assert.match(charC.uc, /\bblue eyes\b/);
});

/* ============================================================================
 * 4. v1.3 绘图世界书引擎、独立书写器与跨边界契约专项集成测试
 * ========================================================================== */

test('v1.3 绘图世界书专项集成测试（迁移 / 蓝绿灯两阶段激活 / 护栏 / 三格式导入 / 双通道书写器 / 跨界接缝）', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cineframe-v13-'));
  const userDirs = {
    root: tempRoot,
    userImages: path.join(tempRoot, 'user_images'),
    cineframeDir: path.join(tempRoot, 'cineframe'),
  };

  // --- 1. 预置旧版 cards/<slug>.json（含标准卡 + 空 characters 仅有 user_persona）与 packs/*/pack.json ---
  const legacyCardsDir = path.join(userDirs.cineframeDir, 'cards');
  const legacyPackDir = path.join(userDirs.cineframeDir, 'packs', 'rainy_pack');
  await fsp.mkdir(legacyCardsDir, { recursive: true });
  await fsp.mkdir(legacyPackDir, { recursive: true });

  await fsp.writeFile(
    path.join(legacyCardsDir, 'legacy_heroine.json'),
    JSON.stringify({
      cardSlug: 'legacy_heroine',
      cardName: '旧版女主卡',
      world_tone: '现代都市学院，浅暖午后光线',
      recommended_chain: '2.5d串',
      characters: [
        {
          id: 'char_legacy_1',
          name: '江雪',
          aliases: ['雪儿'],
          gender: 'female',
          dna: 'long black hair, violet eyes',
          accessories: 'silver ribbon',
          default_uc: 'short hair, red eyes',
          outfits: [{ name: '学院制服', scene_hint: '校园', tags: 'navy blazer, pleated skirt', rating: 'S' }],
          locked: true,
        },
      ],
      user_persona: { name: '林晨', gender: 'male', dna: 'short brown hair', default_mode: 'featured' },
    }, null, 2),
    'utf8',
  );

  await fsp.writeFile(
    path.join(legacyCardsDir, 'persona_only_card.json'),
    JSON.stringify({
      cardSlug: 'persona_only_card',
      cardName: '仅有玩家设定的旧档',
      world_tone: '北欧极简书店',
      characters: [],
      user_persona: { name: '沈默', gender: 'male', dna: 'short black hair, glasses', default_mode: 'hidden' },
    }, null, 2),
    'utf8',
  );

  await fsp.writeFile(
    path.join(legacyPackDir, 'pack.json'),
    JSON.stringify({
      id: 'rainy_pack',
      name: '雨夜主题扩展包',
      card_aliases: ['*'],
      characters: [{ id: 'pack_npc', name: '雨夜店主', gender: 'male', dna: 'grey hair, trench coat' }],
      wardrobe_hints: ['雨衣与透明伞穿搭参考'],
      location_hints: ['wet cobblestone street, neon reflection'],
      prompt_addendum: 'rainy atmosphere',
    }, null, 2),
    'utf8',
  );

  // Mock 副 API LLM 服务（记录收到的 systemPrompt 与 userPrompt，按 mode 返回差异化骨架）
  const writerRequests = [];
  const mockWriterLlm = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = await readReqJson(req);
      const sysMsgs = (body.messages || []).filter((m) => m.role === 'system');
      const kernel = sysMsgs.length > 1 ? String(sysMsgs[0]?.content || '') : '';
      const sys = String((sysMsgs.length > 1 ? sysMsgs[1] : sysMsgs[0])?.content || '');
      const usr = String(body.messages?.[body.messages.length - 1]?.content || '');
      writerRequests.push({ kernel, sys, usr, model: body.model });

      let outJson;
      if (usr.includes('incremental_chars')) {
        outJson = {
          characters: [
            {
              name: '江雪',
              aliases: ['雪儿'],
              gender: 'female',
              appearance_cn: '不应该重复覆盖已有角色',
              dna_tags: 'blonde hair',
            },
            {
              name: '程夏',
              aliases: ['夏夏'],
              gender: 'female',
              appearance_cn: '短棕发运动系学妹，活力满满',
              dna_tags: 'short brown hair, green eyes, athletic',
              base_outfits: [{ label: '运动外套', scene_hint: '操场', tags_en: 'track jacket, shorts', rating: 'S' }],
              default_uc: 'long hair',
            },
          ],
        };
      } else if (usr.includes('refresh_single_char')) {
        outJson = {
          characters: [
            {
              name: '程夏',
              aliases: ['夏夏'],
              gender: 'female',
              appearance_cn: '短棕发齐肩，眼神清亮（已单角色独立刷新）',
              dna_tags: 'short brown hair, bright green eyes, headband',
              base_outfits: [{ label: '网球社服', scene_hint: '球场', tags_en: 'white polo shirt, pleated tennis skirt', rating: 'S' }],
              default_uc: 'long hair, blue eyes',
            },
          ],
        };
      } else {
        outJson = {
          book_name: '测试专书 · 绘幕世界书',
          world_entry: {
            title: 'AI 生成世界基调',
            content_step2: '现代海滨城市，晴朗海风与透明玻璃建筑',
            content_step3: 'modern coastal city, clear sky, glass architecture',
          },
          characters: [
            {
              name: 'locked_hero',
              aliases: [],
              gender: 'female',
              appearance_cn: 'AI 试图改写已被锁定的角色',
              dna_tags: 'pink hair, red eyes',
            },
            {
              name: '白汐',
              aliases: ['汐汐'],
              gender: 'female',
              appearance_cn: '淡蓝长发少女，温和沉静',
              dna_tags: 'long light blue hair, blue eyes, pale skin',
              base_outfits: [{ label: '海风连衣裙', scene_hint: '海岸', tags_en: 'white sundress, straw hat', rating: 'S' }],
              default_uc: 'short hair, black hair',
            },
          ],
          core_locations: [
            {
              title: '海滨灯塔',
              keys: ['灯塔', '海滨'],
              content_step2: '白色灯塔与木质栈道，海鸥盘旋',
              content_step3: 'white lighthouse, wooden boardwalk, ocean horizon',
            },
          ],
        };
      }

      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        id: 'chatcmpl-writer-mock',
        choices: [{ message: { role: 'assistant', content: JSON.stringify(outJson) } }],
        usage: { total_tokens: 88 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const writerLlmBase = await startServer(mockWriterLlm);
  const { router, server: appServer } = createMiniExpressRouter(userDirs);
  await plugin.init(router);
  const appBase = await startServer(appServer);

  t.after(async () => {
    await plugin.exit();
    await Promise.all([
      new Promise((r) => appServer.close(r)),
      new Promise((r) => mockWriterLlm.close(r)),
    ]);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const api = async (subPath, opts = {}) => {
    const res = await fetch(`${appBase}/api/plugins/cineframe${subPath}`, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  // --- A. 验证 /bootstrap 自动幂等迁移（含空 characters 仅有 user_persona 与 pack.json） ---
  const bootRes = await api('/bootstrap');
  assert.equal(bootRes.status, 200);
  const books = bootRes.data.worldbooks;
  assert.ok(books.some((b) => b.id === 'wb_legacy_heroine'), '旧卡 legacy_heroine 必须自动迁移');
  assert.ok(books.some((b) => b.id === 'wb_persona_only_card'), '空 characters 仅有 user_persona 的旧档也必须迁移');
  assert.ok(books.some((b) => b.id === 'wb_pack_rainy_pack'), 'pack.json 必须自动迁移且支持全局标记');

  const migratedMap = bootRes.data.config.cardWorldbookMap;
  assert.equal(migratedMap.legacy_heroine, 'wb_legacy_heroine');
  assert.equal(migratedMap.persona_only_card, 'wb_persona_only_card');

  // 检查空 characters 仅含 user_persona 迁移后 playerEntry 完整保留且 framePreference='hidden'
  const personaBookRes = await api('/worldbooks/wb_persona_only_card');
  assert.equal(personaBookRes.data.worldbook.playerEntry.enabled, true);
  assert.equal(personaBookRes.data.worldbook.playerEntry.name, '沈默');
  assert.equal(personaBookRes.data.worldbook.playerEntry.framePreference, 'hidden');

  // 检查 pack 迁移后 isGlobal=true 且中英提示自动分流至 step2 / step3
  const packBookRes = await api('/worldbooks/wb_pack_rainy_pack');
  assert.equal(packBookRes.data.worldbook.isGlobal, true);
  assert.ok(packBookRes.data.worldbook.entries.some((e) => e.category === 'location' && e.injectStep3 && e.contentStep3.includes('cobblestone')));

  // 验证幂等性：再次迁移必须跳过（.migrated_v13 已存在）
  const secondMigrate = migrateLegacyCardsAndPacks(userDirs, bootRes.data.config);
  assert.equal(secondMigrate.skipped, true);
  assert.equal(secondMigrate.migratedCount, 0);

  // --- B. 两阶段 0-Token 蓝绿灯激活、情境阀、互斥组、分流与原卡裸跑兜底 ---
  const testBook = {
    id: 'wb_activation_lab',
    name: '蓝绿灯测试专书',
    boundCards: ['lab_card'],
    maxTriggeredEntries: 6,
    playerEntry: {
      enabled: true,
      name: '顾行',
      gender: 'male',
      framePreference: 'hidden',
      appearanceCn: '黑短发青年（不入画）',
      dnaTags: 'short black hair, glasses',
    },
    entries: [
      {
        id: 'c_world',
        kind: 'lore',
        title: '常驻世界基调',
        category: 'world',
        triggerMode: 'constant',
        order: 300,
        injectStep2: true,
        injectStep3: false,
        contentStep2: '近现代雨夜江南古镇',
        contentStep3: '',
      },
      {
        id: 'k_sec_pass',
        kind: 'lore',
        title: '庭院回廊与词测试',
        category: 'location',
        triggerMode: 'keyword',
        keys: ['庭院'],
        secondaryKeys: ['石桥', '回廊'],
        excludeKeys: ['雪夜'],
        order: 150,
        injectStep2: true,
        injectStep3: true,
        contentStep2: '青石板庭院与木质回廊',
        contentStep3: 'stone courtyard, wooden corridor',
      },
      {
        id: 'k_sec_fail_exclude',
        kind: 'lore',
        title: '被排除词拦截条目',
        category: 'prop',
        triggerMode: 'keyword',
        keys: ['庭院'],
        excludeKeys: ['雨夜'],
        order: 200,
        injectStep2: true,
        injectStep3: true,
        contentStep2: '晴天茶桌（命中雨夜不应出现）',
        contentStep3: 'sunny tea table',
      },
      {
        id: 'k_rx_gate',
        kind: 'lore',
        title: '温泉私密情境词条',
        category: 'outfit',
        triggerMode: 'keyword',
        keys: ['温泉', '泳装'],
        ratingGate: 'rx_only',
        order: 180,
        injectStep2: false,
        injectStep3: true,
        contentStep2: '不应该注入 Step2',
        contentStep3: 'hot spring, steam, swimsuit, wet skin',
        protectedTags: 'long hair, dress',
        stripUcTags: 'dull eyes, blonde hair',
      },
      {
        id: 'k_mutex_hist',
        kind: 'lore',
        title: '互斥旧场景（历史）',
        category: 'location',
        triggerMode: 'keyword',
        keys: ['书房'],
        mutexGroup: 'scene_loc',
        order: 250,
        injectStep2: true,
        injectStep3: false,
        contentStep2: '历史旧书房（不应胜过当楼直接命中）',
      },
      {
        id: 'k_mutex_direct_low',
        kind: 'lore',
        title: '互斥当楼低优',
        category: 'location',
        triggerMode: 'keyword',
        keys: ['茶室'],
        mutexGroup: 'scene_loc',
        order: 100,
        injectStep2: true,
        injectStep3: false,
        contentStep2: '低优茶室',
      },
      {
        id: 'k_mutex_direct_high',
        kind: 'lore',
        title: '互斥当楼高优',
        category: 'location',
        triggerMode: 'keyword',
        keys: ['茶室'],
        mutexGroup: 'scene_loc',
        order: 200,
        injectStep2: true,
        injectStep3: false,
        contentStep2: '高优茶室（应唯一胜出）',
      },
      {
        id: 'k_step2_relay_only',
        kind: 'lore',
        title: '分镜补扫灯笼道具',
        category: 'prop',
        triggerMode: 'keyword',
        keys: ['纸灯笼'],
        order: 160,
        injectStep2: false,
        injectStep3: true,
        contentStep2: '',
        contentStep3: 'paper lantern, warm glow',
      },
      {
        id: 'char_su',
        kind: 'character',
        title: '苏婉',
        name: '苏婉',
        aliases: ['婉儿'],
        gender: 'female',
        triggerMode: 'character_present',
        appearanceCn: '黑长直温婉女子',
        dnaTags: 'long black hair, amber eyes',
        baseOutfits: [{ label: '青瓷旗袍', sceneHint: '茶室', tagsEn: 'teal cheongsam', rating: 'S' }],
        defaultUc: 'short hair, blonde hair',
      },
    ],
  };

  // Phase 1（Step 2 前）：正文有「庭院」「回廊」「雨夜」「茶室」「苏婉」，历史有「书房」
  const actPhase1 = activateWorldbookContext({
    primaryBook: testBook,
    globalBooks: [],
    matchReason: 'explicit_bind',
    ratingCap: 'S',
    input: {
      cardSlug: 'lab_card',
      cardName: '测试卡',
      targetText: '雨夜中，苏婉独自走在庭院回廊间，随后推门走进茶室。',
      historyText: '刚才她还在书房里休息。',
    },
    storyboard: null,
  });

  assert.equal(actPhase1.fallbackMode, 'worldbook');
  assert.match(actPhase1.step2LoreBlock, /近现代雨夜江南古镇/, 'constant 词条必须注入 Step 2');
  assert.match(actPhase1.step2LoreBlock, /青石板庭院与木质回廊/, 'keys + secondaryKeys 同时命中应激活');
  assert.ok(!actPhase1.step2LoreBlock.includes('晴天茶桌'), '命中 excludeKeys(雨夜) 必须拦截');
  assert.match(actPhase1.step2LoreBlock, /高优茶室/, '互斥组当楼直接命中且 order 最高应唯一胜出');
  assert.ok(!actPhase1.step2LoreBlock.includes('低优茶室'), '互斥组低优条目必须被淘汰');
  assert.ok(!actPhase1.step2LoreBlock.includes('历史旧书房'), '互斥组中历史命中即使 order 更高也不能胜过当楼直接命中');
  assert.ok(!actPhase1.step3LoreBlock.includes('近现代雨夜江南古镇'), 'injectStep3=false 严禁注入 Step 3');
  assert.ok(!actPhase1.step2LoreBlock.includes('stone courtyard') || actPhase1.step3LoreBlock.includes('stone courtyard'));
  assert.ok(!actPhase1.step3LoreBlock.includes('hot spring'), 'S 级与无 R/X 信号时 rx_only 必须保持休眠');
  assert.ok(!actPhase1.step3LoreBlock.includes('paper lantern'), '正文未提纸灯笼时初扫不激活');

  // 验证 playerEntry.framePreference='hidden' 全链路不入画隔离
  assert.equal(actPhase1.resolvedArchive.player.framePreference, 'hidden');
  assert.equal(actPhase1.resolvedArchive.user_persona.default_mode, 'hidden');
  assert.equal(actPhase1.resolvedArchive.user_persona.dna, '', 'hidden 模式下不应向档案输出玩家英文 DNA');
  const s2HiddenPayload = buildStep2PromptPayload({ messageText: '顾行看着苏婉坐在茶室里。' }, actPhase1.resolvedArchive, {}, '', actPhase1);
  assert.match(s2HiddenPayload.userPrompt, /禁止将玩家列入 subjects 建槽/);
  assert.ok(!s2HiddenPayload.userPrompt.includes('黑短发青年（不入画）'), 'hidden 玩家外貌不得喂给 Step 2');
  const s3MatchedHidden = collectMatchedDnaRecords(
    { frames: [{ frame_id: 'f1', rating: 'S', subjects: [{ name: '苏婉' }, { name: '顾行' }] }] },
    actPhase1.resolvedArchive,
    'X',
  );
  assert.deepEqual(s3MatchedHidden.map((m) => m.name), ['苏婉'], 'hidden 玩家即使在 subjects 中出现也不得注入玩家 DNA');

  // Phase 2（Step 2 分镜产出后二次接力补扫）：分镜中出现了「纸灯笼」且升级为 R 级「温泉」场景
  const actPhase2 = activateWorldbookContext({
    primaryBook: testBook,
    globalBooks: [],
    matchReason: 'explicit_bind',
    ratingCap: 'X',
    input: {
      cardSlug: 'lab_card',
      cardName: '测试卡',
      targetText: '雨夜中，苏婉独自走在庭院回廊间，随后推门走进茶室。',
      historyText: '刚才她还在书房里休息。',
    },
    storyboard: {
      skipped: false,
      frames: [{
        frame_id: 'f1',
        rating: 'R',
        camera: { shot: 'cowboy shot', foreground: '廊下暖黄纸灯笼' },
        environment: { location: '温泉庭院' },
        subjects: [{ name: '苏婉', gender: 'female', wardrobe_plan: '换上泳装' }],
      }],
    },
  });

  assert.match(actPhase2.step3LoreBlock, /paper lantern, warm glow/, 'Step 2 分镜产出纸灯笼后二次补扫必须激活');
  assert.match(actPhase2.step3LoreBlock, /hot spring, steam, swimsuit/, 'R 级分镜 + 温泉关键词必须解锁 rx_only 词条');
  assert.ok(!actPhase2.step2LoreBlock.includes('不应该注入 Step2'), 'injectStep2=false 严禁注入 Step 2');
  assert.ok(actPhase2.extraProtectedTags.includes('long hair'));
  assert.ok(actPhase2.extraProtectedTags.includes('dress'));
  assert.ok(actPhase2.stripUcTags.includes('dull eyes'));
  assert.ok(actPhase2.stripUcTags.includes('blonde hair'));

  // --- C. 世界书高阶护栏 (protectedTags / stripUcTags) 直通 prompt-polisher ---
  const guardedPolished = parseStep3Output(
    JSON.stringify({
      frames: [{
        frame_id: 'f1',
        base_caption: '1girl, solo, dress, pants, hot spring',
        characters: [{
          name: '苏婉',
          gender: 'female',
          prompt: 'girl, long hair, short hair, amber eyes, swimsuit',
          uc: 'dull eyes, blonde hair, short hair',
        }],
        negative_extra: 'dull eyes, bad anatomy',
      }],
    }),
    {
      skipped: false,
      frames: [{ frame_id: 'f1', rating: 'R', subjects: [{ name: '苏婉', gender: 'female' }] }],
    },
    actPhase2.resolvedArchive,
    {
      promptFormat: 'mixed',
      enrichmentLevel: 'cinematic',
      worldbookGuards: actPhase2.worldbookGuards,
    },
  );
  const gpFrame = guardedPolished.frames[0];
  assert.match(gpFrame.base_caption, /\bdress\b/, 'worldbook protectedTags 中的 dress 必须免受冲突簇误删');
  assert.ok(!/\bpants\b/.test(gpFrame.base_caption), '与受保护 dress 冲突的 pants 应被剔除');
  assert.match(gpFrame.characters[0].prompt, /\blong hair\b/, 'worldbook protectedTags 中的 long hair 必须保留');
  assert.ok(!/\bdull eyes\b/.test(gpFrame.negative_extra), 'stripUcTags 必须从全局 negative_extra 剥离 dull eyes');
  assert.ok(!/\bblonde hair\b/.test(gpFrame.characters[0].uc), 'stripUcTags 必须从角色 uc 剥离 blonde hair');
  assert.match(gpFrame.characters[0].uc, /\bshort hair\b/, '未列入 stripUcTags 的 uc 保留');

  // --- D. 未绑定世界书（及明确 unbind）时的 0-Token 原卡简介裸跑兜底 ---
  const unboundRes = resolveWorldbooksForCard({ cardSlug: 'unknown_brand_new_card', cardName: '全新裸跑卡', cfg: { cardWorldbookMap: {} }, userDirs });
  assert.equal(unboundRes.primaryBook, null);
  const rawFallbackCtx = activateWorldbookContext({
    primaryBook: null,
    globalBooks: [],
    matchReason: unboundRes.matchReason,
    input: {
      cardSlug: 'unknown_brand_new_card',
      cardName: '全新裸跑卡',
      description: '一位戴单边眼镜的银发机械师。',
      scenario: '蒸汽朋克飞艇机库',
      targetText: '她擦拭着扳手抬起头。',
    },
  });
  assert.equal(rawFallbackCtx.fallbackMode, 'raw_card');
  assert.equal(rawFallbackCtx.step2LoreBlock, '');
  assert.match(rawFallbackCtx.rawCardFallbackBlock, /银发机械师/);
  const s2RawFallback = buildStep2PromptPayload({ messageText: '她擦拭着扳手抬起头。' }, rawFallbackCtx.resolvedArchive, {}, '', rawFallbackCtx);
  assert.match(s2RawFallback.userPrompt, /【原卡基础人物与背景参考（未绑定绘图世界书）】/);
  assert.match(s2RawFallback.userPrompt, /蒸汽朋克飞艇机库/);

  // --- E. 三格式 /worldbooks/import 与 mergeMode 接缝测试 ---
  // 先建一个目标书，用于测 mergeMode: 'create'（即使带 targetBookId 也不污染）与 mergeMode: 'append'
  const baseTargetRes = await api('/worldbooks', {
    method: 'POST',
    body: {
      worldbook: {
        id: 'wb_import_target',
        name: '目标现有世界书',
        entries: [{ id: 'orig_1', kind: 'lore', title: '原始条目', category: 'world', triggerMode: 'constant', injectStep2: true, contentStep2: '原始内容' }],
      },
    },
  });
  assert.equal(baseTargetRes.status, 200);

  // 1) 酒馆原生 World Info JSON ({ entries: { "0": {...} } }) + mergeMode: 'create'（故意同时传入 targetBookId）
  const impTavernCreate = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      targetBookId: 'wb_import_target',
      mergeMode: 'create',
      bindCardSlug: 'tavern_card_slug',
      bindCardName: '酒馆原生卡',
      rawData: {
        name: '酒馆原生测试书',
        entries: {
          '0': { uid: 0, comment: '古风书斋', key: ['书斋', '墨香'], constant: false, content: '青砖灰瓦与紫檀书案', disable: false },
          '1': { uid: 1, comment: '英文灯光规则', key: ['灯光'], constant: true, content: 'warm lantern glow, soft shadows', disable: false },
        },
      },
    },
  });
  assert.equal(impTavernCreate.status, 200);
  assert.equal(impTavernCreate.data.sourceType, 'tavern_native_worldbook');
  assert.notEqual(impTavernCreate.data.worldbook.id, 'wb_import_target', 'mergeMode=create 时即使带 targetBookId 也绝不能修改原书');
  assert.equal(impTavernCreate.data.worldbook.entries.length, 2);
  const targetAfterCreate = await api('/worldbooks/wb_import_target');
  assert.equal(targetAfterCreate.data.worldbook.entries.length, 1, '原目标书条目数必须保持为 1 未受污染');

  // 2) 前端「从当前卡酒馆世界书勾选提取」格式 ({ name, entries: [...] }) + mergeMode: 'append'
  const impCardExtractAppend = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      targetBookId: 'wb_import_target',
      mergeMode: 'append',
      rawData: {
        name: '酒馆勾选提取',
        entries: [
          { uid: 9, comment: '提取茶室条目', key: ['茶室'], constant: false, content: '竹帘茶室与青瓷茶具', disable: false },
        ],
      },
    },
  });
  assert.equal(impCardExtractAppend.status, 200);
  assert.equal(impCardExtractAppend.data.sourceType, 'tavern_worldbook_array');
  assert.equal(impCardExtractAppend.data.worldbook.id, 'wb_import_target');
  assert.equal(impCardExtractAppend.data.worldbook.entries.length, 2);
  const appendedEntry = impCardExtractAppend.data.worldbook.entries.find((e) => e.title === '提取茶室条目');
  assert.ok(appendedEntry && appendedEntry.contentStep2.includes('竹帘茶室'), '前端勾选提取的条目内容必须完整保留');

  // 3) .cinebook.json 格式导入 + mergeMode: 'create'
  const impCinebook = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      mergeMode: 'create',
      rawData: {
        id: 'wb_cinebook_demo',
        name: '标准绘幕导出书',
        playerEntry: { enabled: true, name: '玩家A', gender: 'female', framePreference: 'hidden', appearanceCn: '长发', dnaTags: 'long hair' },
        entries: [{ id: 'e_cb_1', kind: 'lore', title: '城楼', category: 'location', triggerMode: 'keyword', keys: ['城楼'], injectStep3: true, contentStep3: 'city gate tower' }],
      },
    },
  });
  assert.equal(impCinebook.status, 200);
  assert.equal(impCinebook.data.sourceType, 'cinebook');
  assert.equal(impCinebook.data.worldbook.playerEntry.framePreference, 'hidden', '导入 .cinebook.json 时不入画枚举不得丢失');

  // 4) 旧版 cardArchive 格式导入 + mergeMode: 'append'
  const impLegacyCard = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      targetBookId: 'wb_import_target',
      mergeMode: 'append',
      rawData: {
        cardSlug: 'old_archive_sample',
        cardName: '旧卡样本',
        characters: [{ name: '沈青', gender: 'female', dna: 'black hair, blue eyes', outfits: [{ name: '便服', tags: 'white shirt', rating: 'S' }] }],
      },
    },
  });
  assert.equal(impLegacyCard.status, 200);
  assert.equal(impLegacyCard.data.sourceType, 'legacy_card_archive');
  assert.equal(impLegacyCard.data.worldbook.entries.length, 3);

  // 5) worldbookEntries 数组格式导入
  const impWbArr = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      mergeMode: 'create',
      rawData: {
        name: '数组条目导入',
        worldbookEntries: [{ name: '雪山神殿', keys: ['神殿'], constant: false, content: 'ancient snow temple' }],
      },
    },
  });
  assert.equal(impWbArr.status, 200);
  assert.equal(impWbArr.data.sourceType, 'tavern_worldbook_array');
  assert.equal(impWbArr.data.worldbook.entries[0].injectStep3, true);

  // --- F. playerEntry.framePreference 往返保存读取验证（'none' / 'hidden' / 'featured' / 'pov_ambient'） ---
  const prefSaveRes = await api('/worldbooks/wb_import_target', {
    method: 'PUT',
    body: {
      worldbook: {
        ...impLegacyCard.data.worldbook,
        playerEntry: {
          enabled: true,
          name: '顾行',
          gender: 'male',
          framePreference: 'none',
          appearanceCn: '黑发',
          dnaTags: 'short black hair',
        },
      },
    },
  });
  assert.equal(prefSaveRes.status, 200);
  assert.equal(prefSaveRes.data.worldbook.playerEntry.framePreference, 'hidden');
  const prefReadRes = await api('/worldbooks/wb_import_target');
  assert.equal(prefReadRes.data.worldbook.playerEntry.framePreference, 'hidden', '设不入画保存再读绝不能被重置回 auto');

  // --- G. writerPresets + prompts.writer + llm.slots.writer 持久化与优先级对齐 ---
  const saveWriterCfgRes = await api('/config', {
    method: 'POST',
    body: {
      activeWriterPresetId: 'wp_custom_ancient',
      writerPresets: [
        {
          id: 'wp_custom_ancient',
          name: '古风精细书写预设',
          description: '古风专精',
          systemPrompt: 'CUSTOM_ANCIENT_WRITER_SYSTEM_PROMPT',
        },
      ],
      prompts: {
        writer: 'CUSTOM_DEFAULT_WRITER_PROMPT',
      },
      llm: {
        profiles: [
          {
            id: 'writer_mock_prof',
            name: 'Writer Mock',
            providerId: 'openai_compat',
            protocol: 'openai',
            baseUrl: `${writerLlmBase}/v1`,
            apiKey: 'sk-writer-secret-123456',
            model: 'mock-writer-v1',
          },
        ],
        slots: { writer: 'writer_mock_prof', step2: 'tavern_host', step3: 'tavern_host' },
      },
    },
  });
  assert.equal(saveWriterCfgRes.status, 200);
  assert.equal(saveWriterCfgRes.data.config.activeWriterPresetId, 'wp_custom_ancient');
  assert.equal(saveWriterCfgRes.data.config.writerPresets.length, 1);
  assert.equal(saveWriterCfgRes.data.config.writerPresets[0].systemPrompt, 'CUSTOM_ANCIENT_WRITER_SYSTEM_PROMPT');
  assert.equal(saveWriterCfgRes.data.config.prompts.writer, 'CUSTOM_DEFAULT_WRITER_PROMPT');
  assert.equal(saveWriterCfgRes.data.config.llm.slots.writer, 'writer_mock_prof');

  // 带掩码二次保存其他字段时，writerPresets / prompts.writer / llm.slots.writer 不丢失
  const maskedCfgResave = await api('/config', {
    method: 'POST',
    body: { ...saveWriterCfgRes.data.config, cooldownMs: 1200 },
  });
  assert.equal(maskedCfgResave.status, 200);
  assert.equal(maskedCfgResave.data.config.writerPresets[0].systemPrompt, 'CUSTOM_ANCIENT_WRITER_SYSTEM_PROMPT');
  assert.equal(maskedCfgResave.data.config.prompts.writer, 'CUSTOM_DEFAULT_WRITER_PROMPT');
  assert.equal(maskedCfgResave.data.config.llm.slots.writer, 'writer_mock_prof');

  // 验证优先级：选自定义 writerPresetId 时必须使用该预设 systemPrompt，即使同时配置了 prompts.writer
  const wpBuildCustom = await api('/worldbooks/writer/build-prompt', {
    method: 'POST',
    body: { mode: 'full_skeleton', writerPresetId: 'wp_custom_ancient', cardSlug: 'coast_card', cardName: '海岸卡' },
  });
  assert.equal(wpBuildCustom.status, 200);
  assert.ok(wpBuildCustom.data.systemPrompt.startsWith('CUSTOM_ANCIENT_WRITER_SYSTEM_PROMPT'));
  assert.match(wpBuildCustom.data.systemPrompt, /附：绘幕角色视觉转译知识书/);

  const wpBuildCustomNoKb = await api('/worldbooks/writer/build-prompt', {
    method: 'POST',
    body: {
      mode: 'full_skeleton',
      writerPresetId: 'wp_custom_ancient',
      cardSlug: 'coast_card',
      cardName: '海岸卡',
      writerKnowledge: { enabled: false },
    },
  });
  assert.equal(wpBuildCustomNoKb.status, 200);
  assert.equal(wpBuildCustomNoKb.data.systemPrompt, 'CUSTOM_ANCIENT_WRITER_SYSTEM_PROMPT');

  // 选内置预设 builtin_writer_standard 时回退到自定义的 prompts.writer
  const wpBuildBuiltin = await api('/worldbooks/writer/build-prompt', {
    method: 'POST',
    body: { mode: 'full_skeleton', writerPresetId: 'builtin_writer_standard', cardSlug: 'coast_card', cardName: '海岸卡' },
  });
  assert.ok(wpBuildBuiltin.data.systemPrompt.startsWith('CUSTOM_DEFAULT_WRITER_PROMPT'));
  assert.equal(resolveWriterSystemPrompt({ prompts: { writer: '' }, writerPresets: [] }, {}), DEFAULT_WORLDBOOK_WRITER_PROMPT);

  // --- H. 独立书写器三模式双通道测试 ---
  // 先建一本书含一条 source:'manual' 词条与一条 locked:true 角色，测 full_skeleton 100% 保留保护
  const preWriterBook = await api('/worldbooks', {
    method: 'POST',
    body: {
      bindCardSlug: 'coast_card',
      worldbook: {
        id: 'wb_coast_card',
        name: '海岸卡 · 绘图世界书',
        boundCards: ['coast_card'],
        entries: [
          {
            id: 'manual_lore_1',
            kind: 'lore',
            title: '手写海鸥规律',
            category: 'rule',
            source: 'manual',
            locked: false,
            triggerMode: 'constant',
            injectStep2: true,
            contentStep2: '手写规则不可丢失',
          },
          {
            id: 'locked_char_1',
            kind: 'character',
            title: 'locked_hero',
            name: 'locked_hero',
            source: 'ai_skeleton',
            locked: true,
            gender: 'female',
            dnaTags: 'silver hair, frozen_dna_keep',
          },
          {
            id: 'old_ai_lore',
            kind: 'lore',
            title: '旧 AI 词条',
            category: 'location',
            source: 'ai_skeleton',
            locked: false,
            triggerMode: 'keyword',
            keys: ['旧港'],
            injectStep2: true,
            contentStep2: '旧AI生成会被新版骨架刷新替换',
          },
        ],
      },
    },
  });
  assert.equal(preWriterBook.status, 200);

  // 通道 2 (Mock 副 API 协议)：/worldbooks/writer/run -> full_skeleton
  const runFullRes = await api('/worldbooks/writer/run', {
    method: 'POST',
    body: {
      mode: 'full_skeleton',
      bookId: 'wb_coast_card',
      writerPresetId: 'wp_custom_ancient',
      cardSlug: 'coast_card',
      cardName: '海岸卡',
      description: '海滨城市故事，主角白汐。',
    },
  });
  assert.equal(runFullRes.status, 200);
  assert.ok(writerRequests[writerRequests.length - 1].kernel.startsWith('<cineframe_kernel'));
  assert.ok(writerRequests[writerRequests.length - 1].sys.startsWith('CUSTOM_ANCIENT_WRITER_SYSTEM_PROMPT'));
  assert.match(writerRequests[writerRequests.length - 1].sys, /附：绘幕角色视觉转译知识书/);
  const fullEntries = runFullRes.data.worldbook.entries;
  assert.ok(fullEntries.some((e) => e.id === 'manual_lore_1' && e.contentStep2 === '手写规则不可丢失'), 'manual 词条必须 100% 保留');
  const lockedAfter = fullEntries.find((e) => e.id === 'locked_char_1');
  assert.ok(lockedAfter && lockedAfter.dnaTags === 'silver hair, frozen_dna_keep', 'locked=true 角色绝不可被 AI 覆盖');
  assert.ok(fullEntries.some((e) => e.kind === 'character' && e.name === '白汐'), '新角色白汐应写入');
  assert.ok(!fullEntries.some((e) => e.title === '海滨灯塔'), '默认写书未要求地点时不得落盘 core_locations');
  const worldEntryAfter = fullEntries.find((e) => e.kind === 'lore' && e.category === 'world');
  assert.ok(
    worldEntryAfter && worldEntryAfter.injectStep2 === true && worldEntryAfter.injectStep3 === false && worldEntryAfter.contentStep3 === '',
    'AI 生成 world_entry 应仅注入 Step 2 且清空 contentStep3',
  );

  // 通道 2：incremental_chars（追加程夏，跳过已有角色）
  const runIncRes = await api('/worldbooks/writer/run', {
    method: 'POST',
    body: {
      mode: 'incremental_chars',
      bookId: 'wb_coast_card',
      cardSlug: 'coast_card',
      cardName: '海岸卡',
      recentMessages: [{ is_user: false, name: '程夏', mes: '程夏穿着运动外套跑进场馆。' }],
    },
  });
  assert.equal(runIncRes.status, 200);
  const chengXiaEntry = runIncRes.data.worldbook.entries.find((e) => e.kind === 'character' && e.name === '程夏');
  assert.ok(chengXiaEntry, 'incremental_chars 应补写新角色程夏');
  const manualStillThere = runIncRes.data.worldbook.entries.find((e) => e.id === 'manual_lore_1');
  assert.ok(manualStillThere);

  // 通道 2：refresh_single_char（只刷新程夏，其余角色与词条零改动）
  const baixiBefore = JSON.stringify(runIncRes.data.worldbook.entries.find((e) => e.name === '白汐'));
  const manualBefore = JSON.stringify(manualStillThere);
  const runRefreshRes = await api('/worldbooks/writer/run', {
    method: 'POST',
    body: {
      mode: 'refresh_single_char',
      bookId: 'wb_coast_card',
      targetEntryId: chengXiaEntry.id,
      targetCharacterName: '程夏',
      cardSlug: 'coast_card',
      cardName: '海岸卡',
    },
  });
  assert.equal(runRefreshRes.status, 200);
  assert.equal(runRefreshRes.data.updatedCount, 1);
  const refreshedCx = runRefreshRes.data.worldbook.entries.find((e) => e.id === chengXiaEntry.id);
  assert.match(refreshedCx.dnaTags, /bright green eyes, headband/);
  assert.equal(
    JSON.stringify(runRefreshRes.data.worldbook.entries.find((e) => e.name === '白汐')),
    baixiBefore,
    '单角色刷新绝不能改动其他角色',
  );
  assert.equal(
    JSON.stringify(runRefreshRes.data.worldbook.entries.find((e) => e.id === 'manual_lore_1')),
    manualBefore,
    '单角色刷新绝不能改动其他词条',
  );

  // 通道 1 (tavern_host 协议)：/worldbooks/writer/build-prompt + /worldbooks/writer/parse-output
  const hostBuild = await api('/worldbooks/writer/build-prompt', {
    method: 'POST',
    body: {
      mode: 'full_skeleton',
      cardSlug: 'host_protocol_card',
      cardName: '主接口卡',
      description: '主接口协议建书测试',
      userName: '测试玩家',
      userPersona: '短黑发',
    },
  });
  assert.equal(hostBuild.status, 200);
  assert.ok(Array.isArray(hostBuild.data.messages) && hostBuild.data.messages.length >= 2);

  const hostParse = await api('/worldbooks/writer/parse-output', {
    method: 'POST',
    body: {
      mode: 'full_skeleton',
      cardSlug: 'host_protocol_card',
      cardName: '主接口卡',
      bindCardSlug: 'host_protocol_card',
      bindCardName: '主接口卡',
      input: {
        cardSlug: 'host_protocol_card',
        cardName: '主接口卡',
        userPersonaName: '测试玩家',
        userPersonaDesc: '短黑发',
      },
      rawOutput: JSON.stringify({
        world_entry: { title: '主接口世界基调', content_step2: '现代都市', content_step3: 'modern city' },
        characters: [{ name: '陆清', gender: 'female', appearance_cn: '银发', dna_tags: 'silver hair', base_outfits: [{ label: '大衣', tags_en: 'beige coat', rating: 'S' }] }],
        core_locations: [],
      }),
    },
  });
  assert.equal(hostParse.status, 200);
  assert.equal(hostParse.data.ok, true);
  assert.equal(hostParse.data.worldbook.playerEntry.name, '测试玩家');
  assert.equal(hostParse.data.config.cardWorldbookMap.host_protocol_card, hostParse.data.worldbook.id);

  // --- I. /worldbooks/bind（bind / toggle_global / unbind）与 /worldbooks/resolve 对齐验证 ---
  const toggleGlobalRes = await api('/worldbooks/bind', {
    method: 'POST',
    body: { action: 'toggle_global', bookId: hostParse.data.worldbook.id },
  });
  assert.equal(toggleGlobalRes.status, 200);
  assert.equal(toggleGlobalRes.data.worldbook.isGlobal, true);

  const unbindRes = await api('/worldbooks/bind', {
    method: 'POST',
    body: { action: 'unbind', cardSlug: 'host_protocol_card', bookId: hostParse.data.worldbook.id },
  });
  assert.equal(unbindRes.status, 200);
  assert.equal(unbindRes.data.config.cardWorldbookMap.host_protocol_card, '__none__');

  const resolveAfterUnbind = await api('/worldbooks/resolve?cardSlug=host_protocol_card&cardName=%E4%B8%BB%E6%8E%A5%E5%8F%A3%E5%8D%A1');
  assert.equal(resolveAfterUnbind.status, 200);
  assert.equal(resolveAfterUnbind.data.primaryBook, null);
  assert.equal(resolveAfterUnbind.data.matchReason, 'unbound_explicit');
  assert.equal(resolveAfterUnbind.data.cardWorldbookMap.host_protocol_card, '__none__');
});

test('Batch1 安全边界、防抹空配置、画廊作用域与多用户隔离专项测试', async (t) => {
  const {
    isLocalHostname,
    isBlockedOutboundHost,
    decodeContentEncoding,
    formatNetworkError,
    requestWithOptionalProxy,
  } = require('../server-plugin/core/http-client');
  const {
    UC_PRESET_IDS,
    createDefaultConfig,
    maskConfigSecrets,
    mergeIncomingConfig,
    collectConfigSecrets,
    normalizeGender,
    normalizeExpandedPrompt,
  } = require('../server-plugin/core/schema-guard');
  const {
    resolveUserDirs,
    saveUserConfig,
    startJob,
    getJob,
    cancelJob,
  } = require('../server-plugin/core/orchestrator');

  // 1. http-client: 本地/局域网保留 vs 危险协议/云元数据封禁
  assert.equal(isLocalHostname('127.0.0.1'), true);
  assert.equal(isLocalHostname('localhost'), true);
  assert.equal(isLocalHostname('::1'), true);
  assert.equal(isLocalHostname('192.168.1.50'), true);
  assert.equal(isLocalHostname('10.0.0.8'), true);
  assert.equal(isLocalHostname('172.16.5.4'), true);
  assert.equal(isLocalHostname('0.0.0.0'), false);
  assert.equal(isBlockedOutboundHost('169.254.169.254'), true);
  assert.equal(isBlockedOutboundHost('[::ffff:169.254.169.254]'), true);
  assert.equal(isBlockedOutboundHost('[fe80::1]'), true);

  await assert.rejects(
    () => requestWithOptionalProxy('file:///etc/passwd'),
    /HTTP\/HTTPS/,
  );
  await assert.rejects(
    () => requestWithOptionalProxy('http://169.254.169.254/latest/meta-data/'),
    /链路本地或元数据/,
  );
  await assert.rejects(
    () => requestWithOptionalProxy('http://[::ffff:169.254.169.254]/'),
    /链路本地或元数据/,
  );
  assert.throws(
    () => decodeContentEncoding(Buffer.from('not-valid-gzip'), 'gzip', 1024),
    /响应解压失败/,
  );

  // 跨域 302 重定向剥离鉴权头 + 响应体上限验证
  const targetHeadersLog = [];
  const redirectTargetSrv = http.createServer((req, res) => {
    targetHeadersLog.push({ ...req.headers });
    if (req.url === '/gzip') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, compressed: true }))));
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('x'.repeat(2048));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const targetBase = await startServer(redirectTargetSrv);
  const redirectSrcSrv = http.createServer((req, res) => {
    res.writeHead(302, { Location: `${targetBase}/landing` });
    res.end();
  });
  const srcBase = await startServer(redirectSrcSrv);
  t.after(async () => {
    await new Promise((r) => redirectSrcSrv.close(r));
    await new Promise((r) => redirectTargetSrv.close(r));
  });

  const redirRes = await requestWithOptionalProxy(`${srcBase}/start`, {
    headers: {
      Authorization: 'Bearer super-secret',
      'x-api-key': 'secret-x',
      'x-goog-api-key': 'secret-g',
      'x-opencode-session': 'cineframe',
      Accept: 'application/json',
    },
  });
  assert.equal(redirRes.status, 200);
  assert.equal(targetHeadersLog.length, 1);
  assert.equal(targetHeadersLog[0].authorization, undefined);
  assert.equal(targetHeadersLog[0]['x-api-key'], undefined);
  assert.equal(targetHeadersLog[0]['x-goog-api-key'], undefined);
  assert.equal(targetHeadersLog[0]['x-opencode-session'], undefined);

  await assert.rejects(
    () => requestWithOptionalProxy(`${targetBase}/big`, { maxResponseBytes: 512 }),
    /响应体超过最大限制/,
  );

  const gzipRes = await requestWithOptionalProxy(`${targetBase}/gzip`);
  assert.equal(gzipRes.status, 200);
  assert.deepEqual(gzipRes.json(), { ok: true, compressed: true });

  const deadSrv = http.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));
  await assert.rejects(
    () => requestWithOptionalProxy(`http://127.0.0.1:${deadPort}/ping`, { timeoutMs: 3000 }),
    /直连请求失败.*127\.0\.0\.1.*ECONNREFUSED/,
  );
  const causeErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
  });
  const formattedCauseErr = formatNetworkError(causeErr, new URL('https://opencode.ai/v1'), '直连请求失败');
  assert.match(formattedCauseErr.message, /opencode\.ai.*UND_ERR_CONNECT_TIMEOUT.*Connect Timeout Error/);

  // 2. schema-guard: 掩码零泄露、proxyUrl/extraHeaders 脱敏、nodeMap 空串、UC 5 档、悬空 slot、性别中文与 chainTagOverrides
  assert.deepEqual(UC_PRESET_IDS, ['heavy', 'light', 'furry_focus', 'human_focus', 'none']);
  assert.equal(normalizeGender('其他'), 'other');

  const cfgWithSecrets = createDefaultConfig();
  cfgWithSecrets.nai.proxyUrl = 'http://alice:proxy-pass-9876@127.0.0.1:7890';
  cfgWithSecrets.nai.keys = ['pst-alpha-11112222', 'pst-beta-33334444'];
  cfgWithSecrets.nai.apiKey = 'pst-alpha-11112222';
  cfgWithSecrets.llm.profiles = [
    {
      id: 'p1',
      name: 'P1',
      providerId: 'openai_compat',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-secret-abcd1234',
      extraHeaders: {
        Authorization: 'Bearer hdr-token-xyz',
        'x-opencode-session': 'cineframe',
      },
    },
  ];
  cfgWithSecrets.llm.slots = { step1: 'p1', writer: 'missing_profile', step2: 'p1', step3: 'tavern_host' };
  const masked = maskConfigSecrets(cfgWithSecrets);
  assert.ok(!masked.nai.apiKey.includes('pst-alpha'));
  assert.ok(!masked.nai.proxyUrl.includes('proxy-pass-9876'));
  assert.ok(!masked.llm.profiles[0].apiKey.includes('abcd1234'));
  assert.ok(!masked.llm.profiles[0].extraHeaders.Authorization.includes('hdr-token-xyz'));
  assert.equal(masked.llm.profiles[0].extraHeaders['x-opencode-session'], 'cineframe');
  assert.equal(masked.llm.slots.writer, 'tavern_host', '悬空 slot 必须安全回退至 tavern_host');

  const secretList = collectConfigSecrets(cfgWithSecrets);
  assert.ok(secretList.includes('proxy-pass-9876'));
  assert.ok(secretList.includes('hdr-token-xyz'));

  // 防空态降级抹空 & Origin 强绑定 & 伪掩码拦截
  assert.throws(
    () => mergeIncomingConfig(cfgWithSecrets, { _bootstrapped: false, chains: [] }),
    /尚未完成初始化/,
  );
  assert.throws(
    () => mergeIncomingConfig(cfgWithSecrets, {
      chains: [],
      nai: { keys: [], apiKey: '' },
      llm: { profiles: [] },
    }),
    /批量清空/,
  );
  assert.throws(
    () => mergeIncomingConfig(cfgWithSecrets, {
      llm: {
        profiles: [{
          id: 'p1',
          baseUrl: 'https://evil.attacker.example/v1',
          apiKey: masked.llm.profiles[0].apiKey,
        }],
      },
    }),
    /Origin/,
  );
  assert.throws(
    () => mergeIncomingConfig(cfgWithSecrets, {
      llm: {
        profiles: [{
          id: 'p1',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'cf_m••••1234',
        }],
      },
    }),
    /掩码占位符/,
  );

  const mergedNodeMap = mergeIncomingConfig(cfgWithSecrets, {
    comfyui: { nodeMap: { positiveNodeId: '', negativeNodeId: '12' } },
    nai: { ucPreset: 3 },
    chainTagOverrides: { '2.5d串': { customSuffix: 'keep_me' } },
  });
  assert.equal(mergedNodeMap.comfyui.nodeMap.positiveNodeId, '', 'nodeMap 空串不覆盖语义必须保留');
  assert.equal(mergedNodeMap.comfyui.nodeMap.negativeNodeId, '12');
  assert.equal(mergedNodeMap.nai.ucPreset, 3);
  assert.equal(mergedNodeMap.chainTagOverrides['2.5d串'].customSuffix, 'keep_me');

  const normExp = normalizeExpandedPrompt({
    frames: [{ frame_id: 'f1', base_caption: '1girl', negative_prompt: 'bad hands' }],
  });
  assert.equal(normExp.frames[0].negative_extra, 'bad hands');

  // 3. 路由安全边界：缺失用户目录 401、413 超限、400 非法 JSON、画廊 prune 护栏、多用户隔离与文件锁
  const rootA = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-user-a-'));
  const rootB = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-user-b-'));
  const dirsA = { root: rootA, userImages: path.join(rootA, 'user_images') };
  const dirsB = { root: rootB, userImages: path.join(rootB, 'user_images') };
  let activeUser = dirsA;

  const routes = [];
  const register = (method) => (pattern, handler) => {
    const paramNames = [];
    const regexStr = pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
    routes.push({ method, regex: new RegExp(`^${regexStr}$`), paramNames, handler });
  };
  const router = { get: register('GET'), post: register('POST'), put: register('PUT'), delete: register('DELETE') };
  await plugin.init(router);

  const appSrv = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname.replace(/^\/api\/plugins\/cineframe/, '') || '/';
    req.user = activeUser ? { directories: activeUser } : {};
    req.query = Object.fromEntries(parsedUrl.searchParams.entries());
    req.params = {};
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (obj) => {
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(obj));
    };
    res.send = (body) => res.end(Buffer.isBuffer(body) ? body : String(body ?? ''));
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.regex.exec(pathname);
      if (!m) continue;
      r.paramNames.forEach((name, idx) => { req.params[name] = decodeURIComponent(m[idx + 1]); });
      await r.handler(req, res);
      return;
    }
    res.statusCode = 404;
    res.end('Not Found');
  });
  const base = await startServer(appSrv);
  t.after(async () => {
    await plugin.exit();
    await new Promise((r) => appSrv.close(r));
    await fsp.rm(rootA, { recursive: true, force: true });
    await fsp.rm(rootB, { recursive: true, force: true });
  });

  // 缺失用户目录返回 401
  activeUser = null;
  const noUserBoot = await fetch(`${base}/api/plugins/cineframe/bootstrap`);
  assert.equal(noUserBoot.status, 401);
  activeUser = dirsA;

  // 保存初始配置并在 A 端测密钥 Origin 绑定与画廊护栏
  await fetch(`${base}/api/plugins/cineframe/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nai: { baseUrl: targetBase, keys: ['pst-key-one', 'pst-key-two'], apiKey: 'pst-key-one' },
      llm: {
        profiles: [{
          id: 'prof_a',
          name: 'Prof A',
          providerId: 'openai_compat',
          protocol: 'openai',
          baseUrl: `${targetBase}/v1`,
          apiKey: 'sk-prof-a-secret',
        }],
      },
    }),
  });

  // P0-06: 篡改 baseUrl 调 /nai/test 与 /llm/test 必须 400
  const evilNaiTest = await fetch(`${base}/api/plugins/cineframe/nai/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'https://evil.host.example' }),
  });
  assert.equal(evilNaiTest.status, 400);

  const evilLlmTest = await fetch(`${base}/api/plugins/cineframe/llm/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId: 'prof_a', baseUrl: 'https://evil.host.example/v1' }),
  });
  assert.equal(evilLlmTest.status, 400);

  // P1-D02: 非法 JSON 返回 400，超大请求体返回 413
  const badJsonRes = await fetch(`${base}/api/plugins/cineframe/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{bad-json',
  });
  assert.equal(badJsonRes.status, 400);

  const hugeRes = await fetch(`${base}/api/plugins/cineframe/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ pad: 'a'.repeat(2 * 1024 * 1024 + 1024) }),
  });
  assert.equal(hugeRes.status, 413);

  // P0-01: prune 无 cardSlug 且无 allowGlobal 拒绝；空 keepImageIds 拒绝
  const pruneNoScope = await fetch(`${base}/api/plugins/cineframe/gallery/prune`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepImageIds: ['img_1'] }),
  });
  assert.equal(pruneNoScope.status, 400);

  const pruneEmptyKeep = await fetch(`${base}/api/plugins/cineframe/gallery/prune`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cardSlug: 'demo_card', keepImageIds: [] }),
  });
  assert.equal(pruneEmptyKeep.status, 400);

  // P1-D01 + P1-A01: 多用户 job 隔离 & 同槽位并发幂等去重
  const resolvedA = resolveUserDirs(dirsA);
  const resolvedB = resolveUserDirs(dirsB);
  const jA1 = startJob({ chatId: 'chat_1', mesId: 5, swipeId: 0, slotGroupId: 's1', startStep: 1, stopAfterStep: 1 }, resolvedA);
  const jA2 = startJob({ chatId: 'chat_1', mesId: 5, swipeId: 0, slotGroupId: 's1', startStep: 1, stopAfterStep: 1 }, resolvedA);
  assert.equal(jA1.id, jA2.id, '同用户同槽位并发运行中任务必须幂等复用');
  assert.equal(getJob(jA1.id, resolvedB.userRoot), null, '用户 B 不可读取用户 A 的任务');
  assert.equal(cancelJob(jA1.id, resolvedB.userRoot), false, '用户 B 不可取消用户 A 的任务');

  // P1-B01: 并发 saveUserConfig patch 不丢更新
  await Promise.all([
    saveUserConfig(resolvedA, { extraPositive: 'concurrent_pos' }),
    saveUserConfig(resolvedA, { extraNegative: 'concurrent_neg' }),
  ]);
  const bootAfterLock = await (await fetch(`${base}/api/plugins/cineframe/bootstrap`)).json();
  assert.equal(bootAfterLock.config.extraPositive, 'concurrent_pos');
  assert.equal(bootAfterLock.config.extraNegative, 'concurrent_neg');
});

test('Batch2 世界书防覆写、锁定保护、Slug 同构与激活精准度专项测试', async (t) => {
  const { slugifyCardName } = require('../server-plugin/core/step1-card-recognizer');
  const {
    getWorldbook,
    getWorldbookFilePath,
    inspectWorldbookFile,
    saveWorldbook,
    deleteWorldbook,
    migrateLegacyCardsAndPacks,
    activateWorldbookContext,
  } = require('../server-plugin/core/worldbook-engine');
  const {
    parseWriterOutputAndSave,
    runWorldbookWriter,
  } = require('../server-plugin/core/worldbook-writer');
  const {
    resolveUserDirs,
    loadUserConfig,
    saveUserConfig,
  } = require('../server-plugin/core/orchestrator');

  // --- 1. P2-B16 + P3-23: slugifyCardName 向后兼容与五大边界修复 ---
  assert.equal(slugifyCardName('study_linwan'), 'study_linwan');
  assert.equal(slugifyCardName('苏婉宁'), '苏婉宁');
  assert.equal(slugifyCardName(''), 'default_card');
  assert.equal(slugifyCardName('   '), 'default_card');

  assert.equal(slugifyCardName('study_linwan.png'), 'study_linwan');
  assert.equal(slugifyCardName('苏婉宁.WEBP'), '苏婉宁');
  assert.equal(slugifyCardName('card_file.JPG'), 'card_file');
  assert.equal(slugifyCardName('legacy.json'), 'legacy');
  assert.equal(slugifyCardName('..a___b   c..'), 'a_b_c');

  const symSlug1 = slugifyCardName('!!!');
  const symSlug2 = slugifyCardName('???');
  const extOnlySlug = slugifyCardName('.png');
  assert.match(symSlug1, /^card_[0-9a-f]{8}$/, '纯符号必须生成确定性 card_<8hex>');
  assert.match(symSlug2, /^card_[0-9a-f]{8}$/);
  assert.match(extOnlySlug, /^card_[0-9a-f]{8}$/);
  assert.notEqual(symSlug1, symSlug2, '不同纯符号卡名不得碰撞');
  assert.equal(symSlug1, slugifyCardName('!!!'), '同纯符号卡名 slug 必须确定性一致');

  assert.equal(slugifyCardName('con'), 'card_con');
  assert.equal(slugifyCardName('CON.png'), 'card_CON');
  assert.equal(slugifyCardName('nul'), 'card_nul');
  assert.equal(slugifyCardName('PRN'), 'card_PRN');
  assert.equal(slugifyCardName('com1'), 'card_com1');
  assert.equal(slugifyCardName('lpt9'), 'card_lpt9');

  const longPrefix = 'A'.repeat(60);
  const longSlug1 = slugifyCardName(`${longPrefix}_tail_alpha_001`);
  const longSlug2 = slugifyCardName(`${longPrefix}_tail_beta_002`);
  assert.equal(longSlug1.length, 64);
  assert.equal(longSlug2.length, 64);
  assert.notEqual(longSlug1, longSlug2, '超过64字符同前缀卡名不得发生截断碰撞');

  // --- 2. 路由与持久化测试环境 ---
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-batch2-'));
  const rawDirs = { root: tempRoot, userImages: path.join(tempRoot, 'user_images') };
  const userDirs = resolveUserDirs(rawDirs);

  // Mock LLM（用于写书器测试，包含竞态删书场景）
  let deleteDuringLlmBookId = '';
  let mockLlmCalls = 0;
  let mockLlmResponse = null;
  const mockLlmSrv = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
      mockLlmCalls += 1;
      await readReqJson(req);
      if (deleteDuringLlmBookId) {
        await deleteWorldbook(userDirs, deleteDuringLlmBookId);
        deleteDuringLlmBookId = '';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-batch2',
        choices: [{ message: { role: 'assistant', content: JSON.stringify(mockLlmResponse || { characters: [] }) } }],
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const llmBase = await startServer(mockLlmSrv);

  const routes = [];
  const register = (method) => (pattern, handler) => {
    const paramNames = [];
    const regexStr = pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
    routes.push({ method, regex: new RegExp(`^${regexStr}$`), paramNames, handler });
  };
  const router = { get: register('GET'), post: register('POST'), put: register('PUT'), delete: register('DELETE') };
  await plugin.init(router);
  const appSrv = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname.replace(/^\/api\/plugins\/cineframe/, '') || '/';
    req.user = { directories: rawDirs };
    req.query = Object.fromEntries(parsedUrl.searchParams.entries());
    req.params = {};
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (obj) => {
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(obj));
    };
    res.send = (body) => res.end(Buffer.isBuffer(body) ? body : String(body ?? ''));
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.regex.exec(pathname);
      if (!m) continue;
      r.paramNames.forEach((name, idx) => { req.params[name] = decodeURIComponent(m[idx + 1]); });
      await r.handler(req, res);
      return;
    }
    res.statusCode = 404;
    res.end('Not Found');
  });
  const base = await startServer(appSrv);
  t.after(async () => {
    await plugin.exit();
    await Promise.all([
      new Promise((r) => appSrv.close(r)),
      new Promise((r) => mockLlmSrv.close(r)),
    ]);
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const api = async (subPath, opts = {}) => {
    const res = await fetch(`${base}/api/plugins/cineframe${subPath}`, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  // --- 3. P0-03 & P2-B19: 新建世界书防撞、409 冲突、.bak 备份、乐观锁与坏 JSON 处置 ---
  const createOrigin = await api('/worldbooks', {
    method: 'POST',
    body: {
      bindCardSlug: 'collision_card',
      worldbook: {
        id: 'wb_collision_card',
        name: '碰撞保护原书',
        boundCards: ['collision_card'],
        entries: [{
          id: 'manual_keep',
          kind: 'lore',
          title: '珍贵人工词条',
          category: 'rule',
          triggerMode: 'constant',
          injectStep2: true,
          contentStep2: '绝不可被空id新建覆写',
        }],
      },
    },
  });
  assert.equal(createOrigin.status, 200);
  const originUpdatedAt = createOrigin.data.worldbook.updatedAt;

  // id: '' 新建撞名必须自动重命名而不覆写原书
  const createDupEmptyId = await api('/worldbooks', {
    method: 'POST',
    body: {
      worldbook: {
        id: '',
        name: '碰撞保护空书',
        boundCards: ['collision_card'],
        entries: [],
      },
    },
  });
  assert.equal(createDupEmptyId.status, 200);
  assert.notEqual(createDupEmptyId.data.worldbook.id, 'wb_collision_card', '空 id 新建不得覆写既有 wb_collision_card');
  const originAfterDup = getWorldbook(userDirs, 'wb_collision_card');
  assert.equal(originAfterDup.entries.length, 1);
  assert.equal(originAfterDup.entries[0].contentStep2, '绝不可被空id新建覆写');

  // createOnly + autoRenameOnConflict=false 撞名必须抛 409
  const createConflictRes = await api('/worldbooks', {
    method: 'POST',
    body: {
      createOnly: true,
      autoRenameOnConflict: false,
      worldbook: { id: 'wb_collision_card', name: '冲突测试' },
    },
  });
  assert.equal(createConflictRes.status, 409);
  await assert.rejects(
    () => saveWorldbook(userDirs, { id: 'wb_collision_card', name: '冲突' }, { createOnly: true, autoRenameOnConflict: false }),
    (err) => err && err.statusCode === 409,
  );

  // PUT 乐观锁 + .bak 备份
  const stalePut = await api('/worldbooks/wb_collision_card', {
    method: 'PUT',
    body: {
      expectedUpdatedAt: '1999-01-01T00:00:00.000Z',
      worldbook: { name: '过期版本更新' },
    },
  });
  assert.equal(stalePut.status, 409);

  const validPut = await api('/worldbooks/wb_collision_card', {
    method: 'PUT',
    body: {
      expectedUpdatedAt: originUpdatedAt,
      worldbook: Object.assign({}, originAfterDup, { description: '已安全更新' }),
    },
  });
  assert.equal(validPut.status, 200);
  assert.equal(fs.existsSync(`${getWorldbookFilePath(userDirs, 'wb_collision_card')}.bak`), true, '覆写既有书前必须生成 .bak 备份');

  // P3-23: import replace 必须保留 locked: true 条目
  await saveWorldbook(userDirs, {
    id: 'wb_replace_lock_test',
    name: '导入锁定测试书',
    entries: [
      { id: 'locked_keep', kind: 'lore', title: '锁定规律', locked: true, triggerMode: 'constant', injectStep2: true, contentStep2: '锁定必留' },
      { id: 'unlocked_drop', kind: 'lore', title: '可替换', locked: false, triggerMode: 'constant', injectStep2: true, contentStep2: '旧内容' },
    ],
  });
  const importReplaceRes = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      targetBookId: 'wb_replace_lock_test',
      mergeMode: 'replace',
      rawData: {
        entries: [{ id: 'new_ent', kind: 'lore', title: '新导入', triggerMode: 'constant', injectStep2: true, contentStep2: '新内容' }],
      },
    },
  });
  assert.equal(importReplaceRes.status, 200);
  assert.ok(importReplaceRes.data.worldbook.entries.some((e) => e.id === 'locked_keep'), 'import replace 不得丢弃 locked 条目');
  assert.ok(!importReplaceRes.data.worldbook.entries.some((e) => e.id === 'unlocked_drop'));

  // P2-B19: 损坏 JSON 备份与诊断
  await saveWorldbook(userDirs, { id: 'wb_corrupt_test', name: '损坏测试书', entries: [] });
  const corruptFp = getWorldbookFilePath(userDirs, 'wb_corrupt_test');
  await fsp.writeFile(corruptFp, '{corrupt-json', 'utf8');
  const inspectedCorrupt = inspectWorldbookFile(userDirs, 'wb_corrupt_test');
  assert.equal(inspectedCorrupt.corrupt, true);
  assert.ok(inspectedCorrupt.backupPath && fs.existsSync(inspectedCorrupt.backupPath));
  assert.equal(getWorldbook(userDirs, 'wb_corrupt_test'), null);
  const getCorruptRes = await api('/worldbooks/wb_corrupt_test');
  assert.equal(getCorruptRes.status, 422);

  // --- 4. P0-04 + P1-B01: __none__ 解绑态写书防覆写 & 配置并发/降级安全 ---
  await saveWorldbook(userDirs, {
    id: 'wb_unbind_card',
    name: '解绑原书',
    boundCards: ['unbind_card'],
    entries: [
      { id: 'orig_manual', kind: 'lore', title: '原书手工条目', source: 'manual', triggerMode: 'constant', injectStep2: true, contentStep2: '原书保留内容' },
    ],
  });
  await saveUserConfig(userDirs, {
    extraPositive: 'keep_concurrent_cfg',
    cardWorldbookMap: { unbind_card: '__none__' },
  });

  const writerUnboundFull = await parseWriterOutputAndSave({
    rawOutput: JSON.stringify({
      book_name: '解绑后新书',
      characters: [{ name: '新角甲', gender: 'female', appearance_cn: '长黑发', dna_tags: 'long black hair' }],
    }),
    mode: 'full_skeleton',
    bookId: '',
    cardSlug: 'unbind_card',
    cardName: '解绑卡',
    bindCard: false,
    userDirs,
    cfg: loadUserConfig(userDirs),
  });
  assert.notEqual(writerUnboundFull.worldbook.id, 'wb_unbind_card', '解绑后新建写书绝不得覆写 wb_unbind_card');
  assert.equal(getWorldbook(userDirs, 'wb_unbind_card').entries[0].contentStep2, '原书保留内容');
  assert.equal(loadUserConfig(userDirs).cardWorldbookMap.unbind_card, '__none__', 'bindCard=false 时不得改写解绑映射');

  const writerUnboundInc = await parseWriterOutputAndSave({
    rawOutput: JSON.stringify({
      characters: [{ name: '新角乙', gender: 'female', appearance_cn: '银发', dna_tags: 'silver hair' }],
    }),
    mode: 'incremental_chars',
    bookId: '',
    cardSlug: 'unbind_card',
    cardName: '解绑卡',
    bindCard: false,
    userDirs,
    cfg: loadUserConfig(userDirs),
  });
  assert.notEqual(writerUnboundInc.worldbook.id, 'wb_unbind_card', 'incremental_chars 无书分支不得覆写 wb_unbind_card');
  assert.equal(getWorldbook(userDirs, 'wb_unbind_card').entries[0].contentStep2, '原书保留内容');

  // 验证 bindCard=true 时写书更新映射且保留并发写入的 config 字段
  const writerBound = await parseWriterOutputAndSave({
    rawOutput: JSON.stringify({
      characters: [{ name: '新角丙', gender: 'female', appearance_cn: '棕发', dna_tags: 'brown hair' }],
    }),
    mode: 'full_skeleton',
    bookId: '',
    cardSlug: 'brand_new_bound_card',
    cardName: '新绑卡',
    bindCard: true,
    userDirs,
    cfg: {}, // 故意传空快照验证不会覆写磁盘既有配置
  });
  const cfgAfterWriter = loadUserConfig(userDirs);
  assert.equal(cfgAfterWriter.extraPositive, 'keep_concurrent_cfg', '写书器保存映射不得抹掉既有的其他配置字段');
  assert.equal(cfgAfterWriter.cardWorldbookMap.brand_new_bound_card, writerBound.worldbook.id);

  // P1-B01: _degraded 损坏配置时迁移不得抹掉磁盘原 config.json
  const degRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-deg-mig-'));
  try {
    const degDirs = resolveUserDirs({ root: degRoot, userImages: path.join(degRoot, 'user_images') });
    await fsp.mkdir(path.join(degDirs.cineframeDir, 'cards'), { recursive: true });
    await fsp.writeFile(path.join(degDirs.cineframeDir, 'config.json'), '{broken-config', 'utf8');
    await fsp.writeFile(
      path.join(degDirs.cineframeDir, 'cards', 'demo.json'),
      JSON.stringify({ cardSlug: 'demo', world_tone: '古风书院', characters: [{ name: 'A', dna: 'black hair' }] }),
      'utf8',
    );
    const degradedCfg = loadUserConfig(degDirs);
    assert.equal(degradedCfg._degraded, true);
    migrateLegacyCardsAndPacks(degDirs, degradedCfg);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fs.readFileSync(path.join(degDirs.cineframeDir, 'config.json'), 'utf8'), '{broken-config', '_degraded 态迁移绝不可覆盖原 config.json');
  } finally {
    await fsp.rm(degRoot, { recursive: true, force: true });
  }

  // --- 5. P1-B04 + P1-B08 + P2-C11 + P3-21: refresh_single_char / 中止 / 截断 / 写期间删书 ---
  await saveWorldbook(userDirs, {
    id: 'wb_writer_guards',
    name: '写书防护测试书',
    boundCards: ['writer_guards_card'],
    entries: [
      {
        id: 'char_locked',
        kind: 'character',
        name: '锁角色',
        gender: 'female',
        locked: true,
        dnaTags: 'frozen_silver_hair',
        baseOutfits: [{ label: '锁常服', tagsEn: 'white dress', rating: 'S' }],
      },
      {
        id: 'char_open',
        kind: 'character',
        name: '程夏',
        aliases: ['夏夏'],
        gender: 'female',
        locked: false,
        dnaTags: 'short brown hair',
        baseOutfits: [{ label: '旧常服', tagsEn: 'hoodie', rating: 'S' }],
      },
    ],
  });

  await saveUserConfig(userDirs, {
    llm: {
      profiles: [{
        id: 'batch2_mock_prof',
        name: 'Batch2 Mock',
        providerId: 'openai_compat',
        protocol: 'openai',
        baseUrl: `${llmBase}/v1`,
        apiKey: 'sk-batch2',
        model: 'mock-writer',
      }],
      slots: { writer: 'batch2_mock_prof' },
    },
  });

  // locked 角色必须在调用 LLM 前就被 409 拦截
  const callsBeforeLocked = mockLlmCalls;
  await assert.rejects(
    () => runWorldbookWriter({
      mode: 'refresh_single_char',
      bookId: 'wb_writer_guards',
      targetEntryId: 'char_locked',
      targetCharacterName: '锁角色',
      cardSlug: 'writer_guards_card',
    }, userDirs),
    (err) => err && err.statusCode === 409,
  );
  assert.equal(mockLlmCalls, callsBeforeLocked, '已锁定角色在 refresh_single_char 下不得发起 LLM 请求');

  // 模型返回错人时不得拿 rawChars[0] 覆盖程夏
  await assert.rejects(
    () => parseWriterOutputAndSave({
      rawOutput: JSON.stringify({
        characters: [{ name: '错位路人', dna_tags: 'wrong_pink_hair', appearance_cn: '错人' }],
      }),
      mode: 'refresh_single_char',
      bookId: 'wb_writer_guards',
      targetEntryId: 'char_open',
      targetCharacterName: '程夏',
      userDirs,
      cfg: loadUserConfig(userDirs),
    }),
    (err) => err && err.code === 'ERR_REFRESH_TARGET_MISMATCH',
  );
  assert.equal(getWorldbook(userDirs, 'wb_writer_guards').entries[1].dnaTags, 'short brown hair');

  // 正常刷新程夏应合并旧衣橱并锁定规范名
  const goodRefresh = await parseWriterOutputAndSave({
    rawOutput: JSON.stringify({
      characters: [{
        name: '夏夏', // 用别名返回也应保持原规范名 '程夏'
        dna_tags: 'short brown hair, bright green eyes',
        base_outfits: [{ label: '网球社服', tags_en: 'tennis skirt', rating: 'S' }],
      }],
    }),
    mode: 'refresh_single_char',
    bookId: 'wb_writer_guards',
    targetEntryId: 'char_open',
    targetCharacterName: '程夏',
    userDirs,
    cfg: loadUserConfig(userDirs),
  });
  const updatedOpen = goodRefresh.worldbook.entries.find((e) => e.id === 'char_open');
  assert.equal(updatedOpen.name, '程夏', 'refresh_single_char 不得改变规范角色名');
  assert.equal(updatedOpen.baseOutfits.length, 2, 'refresh_single_char 必须通过 mergeExisting 保留旧常服并合并新服');

  // 中止信号拦截
  const ac = new AbortController();
  ac.abort(new Error('测试中止'));
  await assert.rejects(
    () => parseWriterOutputAndSave({
      rawOutput: JSON.stringify({ characters: [{ name: '不该写入', dna_tags: 'red hair' }] }),
      mode: 'full_skeleton',
      bookId: 'wb_writer_guards',
      signal: ac.signal,
      userDirs,
      cfg: loadUserConfig(userDirs),
    }),
    (err) => err && err.statusCode === 499,
  );

  // P2-C11 + P3-23: 严重截断 JSON 与数组 JSON 必须拒写
  await assert.rejects(
    () => parseWriterOutputAndSave({
      rawOutput: '{"characters":[{"name":"白汐"',
      mode: 'full_skeleton',
      bookId: 'wb_writer_guards',
      userDirs,
      cfg: loadUserConfig(userDirs),
    }),
    (err) => err && err.code === 'ERR_TRUNCATED_OUTPUT',
  );
  await assert.rejects(
    () => parseWriterOutputAndSave({
      rawOutput: '[]',
      mode: 'full_skeleton',
      bookId: 'wb_writer_guards',
      userDirs,
      cfg: loadUserConfig(userDirs),
    }),
    /合法 JSON 对象/,
  );

  // P3-21: 写书期间磁盘书籍被删除，不得复活旧书
  await saveWorldbook(userDirs, {
    id: 'wb_ephemeral_del',
    name: '写书期间删书测试',
    boundCards: ['ephemeral_del'],
    entries: [],
  });
  deleteDuringLlmBookId = 'wb_ephemeral_del';
  mockLlmResponse = {
    characters: [{ name: '复活角色', dna_tags: 'black hair' }],
  };
  await assert.rejects(
    () => runWorldbookWriter({
      mode: 'full_skeleton',
      bookId: 'wb_ephemeral_del',
      cardSlug: 'ephemeral_del',
    }, userDirs),
    (err) => err && err.code === 'ERR_WORLDBOOK_DELETED_DURING_WRITE',
  );
  assert.equal(getWorldbook(userDirs, 'wb_ephemeral_del'), null, '写书期间被删的书不得复活');

  // --- 6. P2-B10 + P2-B11 + P2-B12 + P2-C03: 激活精准度与角色护栏隔离 ---
  const precisionBook = {
    id: 'wb_precision_test',
    name: '精准激活与护栏测试',
    entries: [
      {
        id: 'c_su',
        kind: 'character',
        name: '苏婉',
        aliases: ['婉'],
        gender: 'female',
        dnaTags: 'long black hair',
        defaultUc: 'short hair',
      },
      {
        id: 'c_lin',
        kind: 'character',
        name: '林晚',
        aliases: ['我', '她'],
        gender: 'female',
        dnaTags: 'short silver hair',
        defaultUc: 'long hair',
      },
      {
        id: 'c_mark',
        kind: 'character',
        name: 'Mark',
        aliases: ['Rose'],
        gender: 'male',
        dnaTags: 'short blonde hair',
      },
      {
        id: 'lore_action_key',
        kind: 'lore',
        title: '不应被JSON键名误触发',
        triggerMode: 'keyword',
        keys: ['action', 'camera', 'location'],
        injectStep3: true,
        contentStep3: 'should_not_trigger_on_json_keys',
      },
      {
        id: 'lore_rx_gate',
        kind: 'lore',
        title: 'R级解锁词条',
        triggerMode: 'keyword',
        keys: ['秘室'],
        ratingGate: 'rx_only',
        injectStep3: true,
        contentStep3: 'secret chamber steam',
        stripUcTags: 'dull eyes',
      },
      {
        id: 'lore_su_hair',
        kind: 'lore',
        title: '苏婉幻象短发词条',
        triggerMode: 'keyword',
        keys: ['苏婉', '幻象'],
        injectStep3: true,
        contentStep3: 'illusion short hair',
        protectedTags: 'bob cut',
        stripUcTags: 'short hair',
      },
    ],
  };

  // P2-B10: 3人书正文只出现苏婉时，不拉入未出场的林晚和 Mark；且单字stop词“我/她”不误激活林晚
  const actOnlySu = activateWorldbookContext({
    primaryBook: precisionBook,
    input: { targetText: '我看见她站在雨里，苏婉轻声叹气。温婉女子走过，she marked the arose page.' },
    storyboard: {
      frames: [{ frame_id: 'f1', rating: 'S', camera: { shot: 'wide' }, subjects: [{ name: '苏婉', action: 'standing' }] }],
    },
    ratingCap: 'S',
  });
  assert.deepEqual(actOnlySu.resolvedArchive.characters.map((c) => c.name), ['苏婉'], '仅苏婉出场且stop单字/英文子串/JSON键名不得误激活他人');
  assert.deepEqual(actOnlySu.candidateCharacters.map((c) => c.name), ['林晚', 'Mark']);
  assert.ok(!actOnlySu.step3LoreBlock.includes('should_not_trigger_on_json_keys'), '分镜 JSON 键名不得触发关键词');

  // 英文词边界与1字别名精确边界命中
  const actExactAlias = activateWorldbookContext({
    primaryBook: precisionBook,
    input: { targetText: '小婉笑了。Mark smiled beside Rose!' },
    ratingCap: 'S',
  });
  assert.deepEqual(actExactAlias.resolvedArchive.characters.map((c) => c.name), ['苏婉', 'Mark']);

  // P2-B10 零命中兜底：<=3 人书且无人名命中时启用候选兜底
  const actZeroHitFallback = activateWorldbookContext({
    primaryBook: precisionBook,
    input: { targetText: '夜雨落在青石板上。' },
    ratingCap: 'S',
  });
  assert.equal(actZeroHitFallback.resolvedArchive.characters.length, 3, '<=3人书且零命中时应启用候选兜底');

  // P2-B11: 中文 "R级" 与 frameRating/hintRating 解锁 rx_only
  const actCnRx = activateWorldbookContext({
    primaryBook: precisionBook,
    input: { targetText: '苏婉走进秘室，这是R级剧情。' },
    ratingCap: 'X',
  });
  assert.match(actCnRx.step3LoreBlock, /secret chamber steam/, '中文“R级”必须正确匹配并解锁 rx_only');

  const actMaxTrap = activateWorldbookContext({
    primaryBook: precisionBook,
    input: { targetText: '苏婉走进秘室，max级道具。' },
    ratingCap: 'X',
  });
  assert.ok(!actMaxTrap.step3LoreBlock.includes('secret chamber steam'), '“max级”不得误触发 rx_only');

  const actFrameRating = activateWorldbookContext({
    primaryBook: precisionBook,
    input: { targetText: '苏婉在秘室里。' },
    ratingCap: 'X',
    frameRating: 'R',
  });
  assert.match(actFrameRating.step3LoreBlock, /secret chamber steam/, 'frameRating="R" 必须解锁 rx_only');

  // P2-C03: 护栏按角色隔离（苏婉与林晚同框时，苏婉专属 stripUcTags 不污染林晚或全局）
  const actGuards = activateWorldbookContext({
    primaryBook: precisionBook,
    input: { targetText: '苏婉与林晚在秘室里，苏婉触发了幻象。' },
    ratingCap: 'X',
    hintRating: 'R',
  });
  assert.ok(actGuards.stripUcTags.includes('short hair'), '扁平兼容字段仍保留');
  assert.deepEqual(actGuards.characterGuards['苏婉'].stripUcTags, ['short hair']);
  assert.deepEqual(actGuards.characterGuards['苏婉'].protectedTags, ['bob cut']);
  assert.deepEqual(actGuards.characterGuards['林晚'].stripUcTags, [], '苏婉专属 stripUcTags 不得污染同帧林晚');
  assert.deepEqual(actGuards.globalLoreGuards.stripUcTags, ['dull eyes'], '全局词条护栏归入 globalLoreGuards');
});

/* ============================================================================
 * 10. Batch3 & Batch4 精修护栏、词库降噪、双生图引擎容错与前端安全协议回归测试
 * ========================================================================== */

function buildBit3DeflateZip(fileName, contentBuf) {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const compressed = zlib.deflateRawSync(contentBuf);
  const crc = crc32(contentBuf);

  // Bit 3 (0x08): Local File Header 里 compSize=0, uncompSize=0, crc=0，紧跟 Data Descriptor
  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0x0008, 6); // Bit 3: data descriptor
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt16LE(0, 10);
  lfh.writeUInt16LE(0, 12);
  lfh.writeUInt32LE(0, 14);
  lfh.writeUInt32LE(0, 18);
  lfh.writeUInt32LE(0, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  nameBuf.copy(lfh, 30);

  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0);
  dd.writeUInt32LE(crc, 4);
  dd.writeUInt32LE(compressed.length, 8);
  dd.writeUInt32LE(contentBuf.length, 12);

  return Buffer.concat([lfh, compressed, dd]);
}

test('Batch3 & Batch4 精修护栏、词库降噪、双生图引擎容错与前端安全协议回归测试', async (t) => {
  // 1. prompt-polisher: V4.5 T5 长句免蒸发保留 & POV 氛围短语保留
  const t5LongSentence = 'a girl sitting on the bed while another girl is standing beside the window';
  const t5Frame = polishExpandedFrame({
    frame_id: 'b3_t5',
    rating: 'S',
    base_caption: `${t5LongSentence}, warm sunlight, 2girls, indoors, bed, window`,
    characters: [
      { name: 'Alice', prompt: 'girl, silver hair, blue eyes, sitting on bed' },
      { name: 'Bella', prompt: 'girl, black hair, red eyes, standing beside window' },
    ],
  }, { promptFormat: 'mixed' });
  assert.ok(
    t5Frame.base_caption.includes(t5LongSentence),
    'V4.5 T5 自然语言长句不得被 pose_posture 冲突簇蒸发',
  );

  const povFrame = polishExpandedFrame({
    frame_id: 'b3_pov',
    rating: 'S',
    base_caption: 'warm sunlight, indoors, teacup on wooden table',
    characters: [
      {
        name: 'Player',
        presence_mode: 'pov_ambient',
        prompt: '1girl, silver hair, blue eyes, looking at viewer, warm sunlight on slender hands holding a teacup beside window while looking at viewer',
      },
    ],
  }, {
    storyboardFrame: {
      subjects: [{ name: 'Player', presence_mode: 'pov_ambient' }],
    },
    promptFormat: 'mixed',
  });
  const povPrompt = povFrame.characters[0].prompt;
  assert.ok(povPrompt.includes('pov') && povPrompt.includes('head out of frame'), 'POV 轨应自动补全 pov 与 head out of frame');
  assert.ok(!/\bsilver hair\b|\bblue eyes\b|\blooking at viewer\b/i.test(povPrompt), 'POV 轨应剔除纯发瞳与注视镜头标签');
  assert.ok(
    povPrompt.includes('warm sunlight on slender hands holding a teacup beside window'),
    'POV 氛围与手部动作长短语必须完整保留',
  );

  // 2. 异色双角色在 NAI V4.5 多轨保留逐轨跨色 UC 与玩家显式 ucPreset: 3；
  //    而在 NAI V3 与 ComfyUI 单流下自动剔除全局正负同名冲突发瞳色
  const duoArchive = {
    characters: [
      { name: '白汐', gender: 'female', dna: 'silver hair, blue eyes', default_uc: '' },
      { name: '墨璃', gender: 'female', dna: 'black hair, red eyes', default_uc: '' },
    ],
  };
  const duoPolished = polishExpandedFrame({
    frame_id: 'b3_duo',
    rating: 'S',
    base_caption: '2girls, indoors, warm lighting',
    negative_extra: 'lowres, bad hands',
    characters: [
      { name: '白汐', prompt: 'girl, silver hair, blue eyes, white dress', uc: '' },
      { name: '墨璃', prompt: 'girl, black hair, red eyes, black dress', uc: '' },
    ],
  }, { cardArchive: duoArchive, promptFormat: 'mixed' });

  const naiV45 = compileForNai(
    duoPolished,
    { id: 'none', positive_prefix: '', positive_suffix: '', negative: 'lowres, bad hands' },
    { model: 'nai-diffusion-4-5-full', ucPreset: 3, qualityToggle: false, seed: 1001 },
  );
  assert.equal(naiV45.payload.parameters.ucPreset, 3, 'NAI V4.5 必须保留玩家显式 ucPreset: 3');
  assert.equal(naiV45.payload.parameters.ucPresetId, 'human_focus');
  const v45NegTracks = naiV45.payload.parameters.v4_negative_prompt.caption.char_captions;
  assert.equal(v45NegTracks.length, 2);
  assert.match(v45NegTracks[0].char_caption, /\bblack hair\b/);
  assert.match(v45NegTracks[0].char_caption, /\bred eyes\b/);
  assert.match(v45NegTracks[1].char_caption, /\bsilver hair\b/);
  assert.match(v45NegTracks[1].char_caption, /\bblue eyes\b/);

  const naiV3 = compileForNai(
    duoPolished,
    { id: 'none', positive_prefix: '', positive_suffix: '', negative: 'lowres, bad hands, silver hair, red eyes' },
    { model: 'nai-diffusion-3', ucPreset: 3, qualityToggle: false, seed: 1002 },
  );
  assert.equal(naiV3.payload.parameters.ucPreset, 3);
  for (const conflictColor of ['silver hair', 'blue eyes', 'black hair', 'red eyes']) {
    assert.ok(
      !naiV3.payload.parameters.negative_prompt.includes(conflictColor),
      `NAI V3 单流负向不得保留与全局正向冲突的发瞳色: ${conflictColor}`,
    );
  }
  assert.match(naiV3.payload.parameters.negative_prompt, /\blowres\b/);

  const comfyDuo = compileForComfyUi(
    duoPolished,
    { id: 'none', positive_prefix: '', positive_suffix: '', negative: 'lowres, bad hands, silver hair, red eyes' },
    { samplerName: 'euler_ancestral', scheduler: 'normal', steps: 24, cfg: 5.5, seed: 1003 },
  );
  for (const conflictColor of ['silver hair', 'blue eyes', 'black hair', 'red eyes']) {
    assert.ok(
      !comfyDuo.negative.includes(conflictColor),
      `ComfyUI 单流负向不得保留与全局正向冲突的发瞳色: ${conflictColor}`,
    );
  }
  assert.match(comfyDuo.negative, /\blowres\b/);

  // 3. vault-matcher: 日常句子在 maxRating: 'S' 与 'X' 下均 0 误召回不合时宜词条
  const dailySentence = '今天天气不错，她坐在房间里喝水看书';
  for (const cap of ['S', 'X']) {
    const res = queryVaultBuckets({
      pose: dailySentence,
      expression: dailySentence,
      camera_lighting: dailySentence,
      wardrobe_scene: dailySentence,
    }, { maxRating: cap });
    const allHits = Object.values(res).flat();
    assert.equal(allHits.length, 0, `日常句在 maxRating=${cap} 下应 0 误召回，实际命中: ${JSON.stringify(allHits)}`);
  }

  // 4. engine-comfyui: 含 $' / $& 占位符安全编译、空自定义工作流报错拦截、/view 返回 HTML 魔数拦截抛错
  const wfTpl = JSON.stringify({
    6: { class_type: 'CLIPTextEncode', inputs: { text: '{{positive}}' } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: '{{negative}}' } },
    3: { class_type: 'KSampler', inputs: { seed: '{{seed}}', steps: '{{steps}}', cfg: '{{cfg}}' } },
    5: { class_type: 'EmptyLatentImage', inputs: { width: '{{width}}', height: '{{height}}' } },
  });
  const dollarPos = "1girl, test $' and $& and $$ literal";
  const dollarNeg = "bad $` pattern";
  const compiledWf = replacePlaceholdersInWorkflowString(wfTpl, {
    positive: dollarPos,
    negative: dollarNeg,
    seed: 12345,
    steps: 24,
    cfg: 5.5,
    width: 832,
    height: 1216,
  });
  assert.equal(compiledWf['6'].inputs.text, dollarPos, "ComfyUI 占位符替换不得触发 $' / $& 正则替身损坏");
  assert.equal(compiledWf['7'].inputs.text, dollarNeg);
  assert.equal(compiledWf['3'].inputs.seed, 12345);

  await assert.rejects(
    () => generateViaComfyUi(
      { positive: '1girl', negative: 'lowres', width: 832, height: 1216, steps: 20, cfg: 5, seed: 1 },
      { baseUrl: 'http://127.0.0.1:1', workflowMode: 'custom', customWorkflowJson: '' },
    ),
    /工作流 JSON 为空/,
  );

  const comfyPromptId = 'cf_html_view_test';
  const comfyMockSrv = http.createServer((req, res) => {
    const u = req.url || '/';
    if (req.method === 'POST' && u === '/prompt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: comfyPromptId }));
      return;
    }
    if (req.method === 'GET' && u.startsWith(`/history/${comfyPromptId}`)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        [comfyPromptId]: {
          status: { completed: true },
          outputs: { 9: { images: [{ filename: 'bad.png', subfolder: '', type: 'output' }] } },
        },
      }));
      return;
    }
    if (req.method === 'GET' && u.startsWith('/view')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>502 Bad Gateway</body></html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => comfyMockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => comfyMockSrv.close());
  const comfyMockBase = `http://127.0.0.1:${comfyMockSrv.address().port}`;

  await assert.rejects(
    () => generateViaComfyUi(
      {
        positive: '1girl',
        negative: 'lowres',
        width: 832,
        height: 1216,
        steps: 20,
        cfg: 5.5,
        seed: 777,
        sampler_name: 'euler_ancestral',
        scheduler: 'normal',
      },
      { baseUrl: comfyMockBase, workflowMode: 'builtin', ckptName: 'demo.safetensors' },
    ),
    /未通过图像格式校验/,
  );

  // 5. engine-nai: Bit-3 (compSize=0) ZIP 解包出有效 PNG & HTTP 200 JSON 错误体脱敏提取 & 多 Key 池轮转
  const validPng = createValidPngBuffer(48, 64);
  const bit3Zip = buildBit3DeflateZip('image_0.png', validPng);
  const extractedBit3 = extractImageFromBuffer(bit3Zip);
  assert.equal(extractedBit3.extractedFromZip, true);
  assert.equal(extractedBit3.info.ext, 'png');
  assert.equal(extractedBit3.info.width, 48);
  assert.equal(extractedBit3.info.height, 64);
  assert.ok(extractedBit3.buffer.equals(validPng), 'Bit-3 (compSize=0) ZIP 必须无损解出原始 PNG');

  const secretNaiKey = 'pst-super-secret-token-xyz987';
  const jsonErrBuf = Buffer.from(JSON.stringify({
    statusCode: 401,
    message: `Invalid token ${secretNaiKey}`,
  }), 'utf8');
  assert.throws(
    () => extractImageFromBuffer(jsonErrBuf, [secretNaiKey]),
    (err) => {
      assert.match(err.message, /NAI 上游返回错误/);
      assert.match(err.message, /\[401\]/);
      assert.equal(err.statusCode, 401);
      assert.ok(!err.message.includes(secretNaiKey), 'NAI 错误提取必须对 Key 脱敏');
      return true;
    },
  );

  const naiAuthCalls = [];
  const naiMockSrv = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    naiAuthCalls.push(auth);
    if (auth === 'Bearer pst-pool-key-1' && naiAuthCalls.length === 1) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized pst-pool-key-1' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/x-zip-compressed' });
    res.end(bit3Zip);
  });
  await new Promise((resolve) => naiMockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => naiMockSrv.close());
  const naiMockBase = `http://127.0.0.1:${naiMockSrv.address().port}`;

  const naiSpec = {
    payload: {
      input: '1girl',
      model: 'nai-diffusion-4-5-full',
      action: 'generate',
      parameters: { width: 832, height: 1216, seed: 888 },
    },
  };
  const naiRes1 = await generateViaNai(
    naiSpec,
    { baseUrl: naiMockBase, keys: ['pst-pool-key-1', 'pst-pool-key-2'] },
    { timeoutMs: 10000 },
  );
  assert.equal(naiRes1.extractedFromZip, true);
  assert.equal(naiAuthCalls[0], 'Bearer pst-pool-key-1');
  assert.equal(naiAuthCalls[1], 'Bearer pst-pool-key-2', 'Key1 失败时应自动故障转移至 Key2');

  const naiRes2 = await generateViaNai(
    naiSpec,
    { baseUrl: naiMockBase, keys: ['pst-pool-key-1', 'pst-pool-key-2'] },
    { timeoutMs: 10000 },
  );
  assert.equal(naiRes2.extractedFromZip, true);
  assert.equal(naiAuthCalls[2], 'Bearer pst-pool-key-1', '多 Key 池应跨次轮转回 Key1');

  // 6. llm-gateway: maxTokensOverride: 64 不被强抬 4096 & opencode fetchModels 自动携带 x-opencode-session
  const llmRequests = [];
  const llmMockSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      llmRequests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: rawBody ? JSON.parse(rawBody) : null,
      });
      if (req.method === 'GET' && String(req.url).endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    });
  });
  await new Promise((resolve) => llmMockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => llmMockSrv.close());
  const llmMockBase = `http://127.0.0.1:${llmMockSrv.address().port}/v1`;

  await callLlmStructured({
    profile: {
      id: 'prof_reason_test',
      providerId: 'deepseek',
      protocol: 'openai',
      baseUrl: llmMockBase,
      apiKey: 'sk-test-1',
      model: 'deepseek-r1',
      maxTokens: 1024,
    },
    systemPrompt: 'sys',
    userPrompt: 'hi',
    maxTokensOverride: 64,
    temperatureOverride: 0,
  });
  assert.equal(llmRequests[0].body.max_tokens, 64, '显式 maxTokensOverride: 64 不得被推理模型保底逻辑强抬为 4096');

  const modelsRes = await fetchModels({
    id: 'prof_opencode_test',
    providerId: 'opencode',
    protocol: 'openai',
    baseUrl: llmMockBase,
    apiKey: 'oc-key-1',
  });
  assert.equal(modelsRes.ok, true);
  assert.equal(modelsRes.models[0].id, 'deepseek-v4.1-flash');
  assert.equal(
    llmRequests[1].headers['x-opencode-session'],
    'cineframe',
    'opencode fetchModels 必须自动携带 x-opencode-session 请求头',
  );

  // 7. Batch4 前端安全协议：safeImageUrl 协议白名单校验
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  assert.equal(sharedMod.safeImageUrl('/api/plugins/cineframe/gallery/file/card/1.png'), '/api/plugins/cineframe/gallery/file/card/1.png');
  assert.equal(sharedMod.safeImageUrl('https://example.com/a.webp'), 'https://example.com/a.webp');
  assert.equal(sharedMod.safeImageUrl('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(sharedMod.safeImageUrl('javascript:alert(1)'), '');
  assert.equal(sharedMod.safeImageUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.equal(sharedMod.safeImageUrl('//evil.example/a.png'), '');
});

test('NAI V5 全链路枚举、载荷契约、T5 精修与原子主题切换回归验证', async () => {
  // 1. 默认模型已升级为 nai-diffusion-5-full，且保留 NAI_MODELS 顶部 V5 枚举与 2.0.9 版本
  const defCfg = normalizeConfig({});
  assert.equal(defCfg.nai.model, 'nai-diffusion-5-full');

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  assert.equal(sharedMod.CLIENT_VERSION, '2.1.4');
  assert.equal(sharedMod.NAI_MODELS[0].value, 'nai-diffusion-5-full');
  assert.equal(sharedMod.NAI_MODELS[1].value, 'nai-diffusion-5-curated');

  // 2. prompt-polisher T5 长句与双轨精修 + NAI V5 Full / Curated 编译契约校验
  const v5LongSentence = 'a girl leaning against the window frame while watching the evening rain';
  const v5Polished = polishExpandedFrame({
    frame_id: 'v5_f1',
    rating: 'S',
    base_caption: `${v5LongSentence}, 2girls, indoors, window, rain`,
    negative_extra: 'lowres, bad hands',
    characters: [
      { name: 'Alice', prompt: 'girl, silver hair, blue eyes, white dress', uc: '', center: { x: 0.25, y: 0.55 } },
      { name: 'Bella', prompt: 'girl, black hair, red eyes, dark coat', uc: '', center: { x: 0.75, y: 0.55 } },
    ],
  }, { promptFormat: 'mixed' });
  assert.ok(v5Polished.base_caption.includes(v5LongSentence), 'V5 T5 自然语言长句必须在 polisher 中完整保留');

  for (const v5Model of ['nai-diffusion-5-full', 'nai-diffusion-5-curated']) {
    const spec = compileForNai(
      v5Polished,
      { id: 'none', positive_prefix: '', positive_suffix: '', negative: 'lowres, bad hands' },
      {
        model: v5Model,
        cfgRescale: 0,
        variety: false,
        useCoords: true,
        ucPreset: 1,
        qualityToggle: true,
        v5Compat: false,
        seed: 556677,
      },
    );
    const p = spec.payload.parameters;
    assert.equal(spec.payload.model, v5Model);
    assert.equal(spec.payload.action, 'generate');
    assert.equal(p.params_version, 4);
    assert.equal(spec.payload.characterPrompts, undefined);
    assert.equal(spec.payload.use_coords, undefined);
    assert.equal(spec.payload.use_order, undefined);
    assert.equal(p.characterPrompts, undefined);
    assert.equal(p.use_coords, undefined);
    assert.equal(p.use_order, undefined);
    assert.equal(p.ucPreset, 4);
    assert.equal(p.ucPresetId, 'none');
    assert.equal(p.qualityToggle, false);
    assert.equal(p.qualityPresetId, 'none');
    assert.equal(p.cfg_rescale, 0, 'cfgRescale=0 严禁强改 0.1');
    assert.equal(Object.prototype.hasOwnProperty.call(p, 'skip_cfg_above_sigma'), false, 'variety=false 不得注入 skip_cfg_above_sigma');
    assert.equal(p.v4_prompt.use_coords, true);
    assert.equal(p.v4_prompt.use_order, true);
    assert.equal(p.v4_prompt.caption.char_captions.length, 2);
    assert.equal(p.v4_negative_prompt.legacy_uc, false);
    assert.equal(p.v4_negative_prompt.use_coords, undefined);
    assert.equal(p.v4_negative_prompt.use_order, undefined);
    assert.equal(p.v4_negative_prompt.caption.char_captions.length, 2);
  }

  // 3. applyAtomicTheme：无变化不触碰属性，有变化时同步批量切换并清理标记
  const makeMockHost = (initialTheme) => {
    const attrs = new Map([['data-theme', initialTheme]]);
    let setCalls = 0;
    return {
      get offsetWidth() { return 800; },
      getAttribute(k) { return attrs.get(k) ?? null; },
      setAttribute(k, v) {
        if (k === 'data-theme') setCalls += 1;
        attrs.set(k, String(v));
      },
      removeAttribute(k) { attrs.delete(k); },
      get setThemeCalls() { return setCalls; },
    };
  };
  const h1 = makeMockHost('dark');
  const h2 = makeMockHost('dark');
  assert.equal(sharedMod.applyAtomicTheme('dark', [h1, h2]), false, '有效主题未变时不应触发属性写入');
  assert.equal(h1.setThemeCalls, 0);
  assert.equal(h2.setThemeCalls, 0);

  assert.equal(sharedMod.applyAtomicTheme('light', [h1, h2]), true);
  assert.equal(h1.getAttribute('data-theme'), 'light');
  assert.equal(h2.getAttribute('data-theme'), 'light');
  assert.equal(h1.getAttribute('data-theme-switching'), null, '无 rAF 环境中应同步清理切换标记');
});

test('v2.0.4 回归：playerEntry.locked 保真防覆盖、overwrite 原地升级、append 同 ID 去重与 targetCharacters 往返', async (t) => {
  // 1. normalizePlayerEntry 保留 locked: true，且解锁后可恢复 false
  const lockedPe = normalizePlayerEntry({
    enabled: true,
    locked: true,
    name: '林远',
    gender: 'male',
    framePreference: 'pov_ambient',
    appearanceCn: '黑短发大学生',
    dnaTags: '1boy, short black hair',
  });
  assert.equal(lockedPe.locked, true);
  const unlockedPe = normalizePlayerEntry({ ...lockedPe, locked: false }, lockedPe);
  assert.equal(unlockedPe.locked, false);

  // 2. targetCharacters 规范化往返（数组、逗号分隔去重、清空删除字段）
  const tcFromArray = normalizeWorldbookEntry({
    id: 'lore_tc_1',
    kind: 'lore',
    title: '楚知杳雪青狐耳',
    category: 'outfit',
    targetCharacters: ['楚知杳', '楚知杳'],
  });
  assert.deepEqual(tcFromArray.targetCharacters, ['楚知杳']);

  const tcFromStr = normalizeWorldbookEntry({
    id: 'lore_tc_2',
    kind: 'lore',
    title: '双角测试',
    category: 'prop',
    targetCharacters: '楚知杳，沈青, 楚知杳',
  });
  assert.deepEqual(tcFromStr.targetCharacters, ['楚知杳', '沈青']);

  const tcCleared = normalizeWorldbookEntry({
    id: 'lore_tc_1',
    kind: 'lore',
    title: '楚知杳雪青狐耳',
    category: 'outfit',
    targetCharacters: [],
  }, 0, tcFromArray);
  assert.equal(tcCleared.targetCharacters, undefined, '清空 targetCharacters 后不应残留旧值');

  // 3. 路由与磁盘测试：锁定防覆盖 + overwrite 原地覆盖 + append 同 ID Upsert 不翻倍
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-v204-'));
  const userDirs = {
    root: tmpDir,
    cineframeDir: path.join(tmpDir, 'cineframe'),
    userImages: path.join(tmpDir, 'user_images'),
  };
  await fsp.mkdir(userDirs.cineframeDir, { recursive: true });
  const { router, server } = createMiniExpressRouter(userDirs);
  await plugin.init(router);
  const baseUrl = await startServer(server);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const api = async (subPath, opts = {}) => {
    const resp = await fetch(`${baseUrl}/api/plugins/cineframe${subPath}`, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    return { status: resp.status, data: await resp.json() };
  };

  // 3a. 导入含 playerEntry.locked=true 与 targetCharacters 的书籍
  const createRes = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      mergeMode: 'create',
      bindCardSlug: 'nanfeng_test_card',
      bindCardName: '南风测试',
      rawData: {
        id: 'wb_nanfeng_test',
        name: '南风测试书 v1',
        description: '初版',
        recommendedChainId: '2.5d串',
        maxTriggeredEntries: 6,
        playerEntry: {
          enabled: false,
          locked: true,
          name: '锁定玩家',
          gender: 'male',
          framePreference: 'hidden',
          appearanceCn: '锁定外观',
          dnaTags: 'locked_player_tag',
        },
        entries: [
          {
            id: 'lore_fox',
            kind: 'lore',
            title: '雪青狐耳',
            category: 'outfit',
            triggerMode: 'keyword',
            keys: ['狐耳'],
            injectStep2: true,
            contentStep2: '初版狐耳',
            targetCharacters: ['楚知杳'],
          },
          {
            id: 'lore_locked_stay',
            kind: 'lore',
            title: '锁定法则',
            category: 'rule',
            locked: true,
            triggerMode: 'constant',
            injectStep2: true,
            contentStep2: '锁定不可改',
          },
        ],
      },
    },
  });
  assert.equal(createRes.status, 200);
  const bookId = createRes.data.worldbook.id;
  assert.equal(createRes.data.worldbook.playerEntry.locked, true);
  assert.deepEqual(createRes.data.worldbook.entries[0].targetCharacters, ['楚知杳']);

  // 3b. AI 写书不得覆盖 locked=true 的 playerEntry（即使 enabled=false）
  const writerRes = await parseWriterOutputAndSave({
    rawOutput: JSON.stringify({
      player_entry: {
        enabled: true,
        name: '被AI覆盖的名字',
        gender: 'female',
        frame_preference: 'featured',
        appearance_cn: '被AI改写',
        dna_tags: 'ai_overwrite_tag',
      },
      characters: [{ name: '楚知杳', gender: 'female', appearance_cn: '黑发', dna_tags: 'black hair' }],
    }),
    mode: 'full_skeleton',
    bookId,
    cardSlug: 'nanfeng_test_card',
    cardName: '南风测试',
    userDirs,
  });
  assert.equal(writerRes.worldbook.playerEntry.locked, true);
  assert.equal(writerRes.worldbook.playerEntry.name, '锁定玩家', '锁定玩家设定即使 enabled=false 也绝不能被 AI 写书覆盖');
  assert.equal(writerRes.worldbook.playerEntry.dnaTags, 'locked_player_tag');

  // 3c. append 同 ID 导入：非 locked 条目原地 Upsert 不翻倍，locked 条目与 locked playerEntry 均不被覆盖
  const appendRes = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      targetBookId: bookId,
      mergeMode: 'append',
      rawData: {
        id: bookId,
        name: '企图改名的追加包',
        playerEntry: { enabled: true, locked: false, name: '追加篡改', dnaTags: 'bad_tag' },
        entries: [
          {
            id: 'lore_fox',
            kind: 'lore',
            title: '雪青狐耳',
            category: 'outfit',
            triggerMode: 'keyword',
            keys: ['狐耳'],
            injectStep2: true,
            contentStep2: '追加升级狐耳',
            targetCharacters: ['楚知杳', '林晚'],
          },
          {
            id: 'lore_locked_stay',
            kind: 'lore',
            title: '锁定法则',
            category: 'rule',
            triggerMode: 'constant',
            injectStep2: true,
            contentStep2: '试图覆盖锁定法则',
          },
        ],
      },
    },
  });
  assert.equal(appendRes.status, 200);
  const afterAppend = appendRes.data.worldbook;
  assert.equal(afterAppend.entries.filter((e) => e.id === 'lore_fox').length, 1, 'append 同 ID 非锁定条目应走 Upsert 而不是复制双份');
  assert.equal(afterAppend.entries.find((e) => e.id === 'lore_fox').contentStep2, '追加升级狐耳');
  assert.deepEqual(afterAppend.entries.find((e) => e.id === 'lore_fox').targetCharacters, ['楚知杳', '林晚']);
  assert.equal(afterAppend.entries.find((e) => e.id === 'lore_locked_stay').contentStep2, '锁定不可改', 'append 不得覆盖锁定条目');
  assert.equal(afterAppend.playerEntry.name, '锁定玩家', 'append 不得覆盖锁定 playerEntry');

  // 3d. overwrite 原地整书覆盖升级：保留 id、boundCards 与 createdAt，整本替换顶层配置与 entries
  const createdAtBefore = afterAppend.createdAt;
  const overwriteRes = await api('/worldbooks/import', {
    method: 'POST',
    body: {
      targetBookId: bookId,
      mergeMode: 'overwrite',
      rawData: {
        id: 'wb_foreign_id_should_not_replace_target',
        name: '南风测试书 v2（覆盖升级）',
        description: '新版完整描述',
        recommendedChainId: 'movie',
        maxTriggeredEntries: 12,
        playerEntry: {
          enabled: true,
          locked: true,
          name: '新版玩家',
          gender: 'male',
          framePreference: 'pov_ambient',
          appearanceCn: '新版外观',
          dnaTags: 'new_player_tag',
        },
        entries: [
          {
            id: 'lore_fox',
            kind: 'lore',
            title: '雪青狐耳 v2',
            category: 'outfit',
            triggerMode: 'keyword',
            keys: ['狐耳'],
            injectStep2: true,
            contentStep2: 'v2 狐耳',
          },
        ],
      },
    },
  });
  assert.equal(overwriteRes.status, 200);
  const afterOverwrite = overwriteRes.data.worldbook;
  assert.equal(afterOverwrite.id, bookId, 'overwrite 必须保留原书 ID');
  assert.deepEqual(afterOverwrite.boundCards, ['nanfeng_test_card'], 'overwrite 必须保留原书绑卡映射');
  assert.equal(afterOverwrite.createdAt, createdAtBefore, 'overwrite 必须保留 createdAt');
  assert.equal(afterOverwrite.name, '南风测试书 v2（覆盖升级）');
  assert.equal(afterOverwrite.recommendedChainId, 'movie');
  assert.equal(afterOverwrite.maxTriggeredEntries, 12);
  assert.equal(afterOverwrite.playerEntry.name, '新版玩家');
  assert.equal(afterOverwrite.playerEntry.locked, true);
  assert.equal(afterOverwrite.entries.length, 1, 'overwrite 应整本替换 entries 而不残留旧条目');
  assert.equal(afterOverwrite.entries[0].targetCharacters, undefined, 'overwrite 不应从旧条目残留已移除的 targetCharacters');
});

test('书写器推理模型 max_tokens 自动保底与 lockMaxTokens 尊重回归验证', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-writer-budget-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  assert.equal(isReasoningBudgetModel('deepseek-v4.1-flash', 'https://infistar.cc/v1'), true);
  assert.equal(isReasoningBudgetModel('deepseek-chat', 'https://api.deepseek.com/v1'), false);

  const seenBodies = [];
  const mockSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seenBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              world_entry: { title: '世界基调', content_step2: '测试', content_step3: 'test' },
              characters: [{ name: '测试角', gender: 'female', appearance_cn: '黑发', dna_tags: 'black hair', base_outfits: [{ label: '常服', tags_en: 'shirt', rating: 'S' }] }],
              core_locations: [],
              lore_entries: [],
            }),
          },
        }],
      }));
    });
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => mockSrv.close());

  const baseUrl = `http://127.0.0.1:${mockSrv.address().port}/v1`;
  const userDirs = { cineframeDir: tmpDir };
  const makeCfg = (lockMaxTokens) => ({
    llm: {
      slots: { writer: 'prof_dsf', step1: 'prof_dsf' },
      profiles: [{
        id: 'prof_dsf',
        name: 'DeepSeek V4.1 Flash',
        providerId: 'openai_compat',
        protocol: 'openai',
        baseUrl,
        apiKey: 'sk-mock',
        model: 'deepseek-v4.1-flash',
        maxTokens: 8192,
        lockMaxTokens,
      }],
    },
  });

  await runWorldbookWriter(
    { mode: 'full_skeleton', cardSlug: 'budget_test_1', cardName: '预算测试1', description: '测试' },
    userDirs,
    makeCfg(false),
  );
  assert.equal(seenBodies[0].max_tokens, 24576, '非锁定推理模型在 full_skeleton 下应自动保底至 24576');

  await runWorldbookWriter(
    { mode: 'incremental_chars', cardSlug: 'budget_test_1', cardName: '预算测试1', description: '测试' },
    userDirs,
    makeCfg(false),
  );
  assert.equal(seenBodies[1].max_tokens, 16384, '非锁定推理模型在 incremental_chars 下应自动保底至 16384');

  await runWorldbookWriter(
    { mode: 'full_skeleton', cardSlug: 'budget_test_2', cardName: '预算测试2', description: '测试' },
    userDirs,
    makeCfg(true),
  );
  assert.equal(seenBodies[2].max_tokens, 8192, '开启 lockMaxTokens 时必须尊重用户设定的 8192');
});

test('v2.0.6 回归：世界书精简写法硬过滤（屏蔽开场白公园/器具/铁律与世界英文灌入，支持 focusHint 定向放行）', async (t) => {
  const { buildWriterPromptPayload } = require('../server-plugin/core/worldbook-writer');
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-v206-writer-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const userDirs = { cineframeDir: tmpDir };
  const sampleFirstMes = '上野公园的染井吉野樱正盛开，美雪戴着珍珠项链站在樱花树下，手持相机取景，健一在一旁僵立旁观。';
  const payload = buildWriterPromptPayload({
    mode: 'full_skeleton',
    cardSlug: 'sakura_park_card',
    cardName: '樱花公园测试卡',
    description: '现代日本都市日常，女主角美雪性格温柔，穿米色风衣与格纹长裙。',
    scenario: '东京春日街区，上野公园散步开场。',
    first_mes: sampleFirstMes,
  }, normalizeConfig({}), userDirs);

  assert.match(payload.userPrompt, /开场白参考（仅用于提取角色外貌与所穿服装，严禁将开场白中的临时地点、树木景物、器具道具或当幕动作写入世界书）/);
  assert.match(payload.userPrompt, /core_locations` 固定留空 `\[\]`/);
  assert.doesNotMatch(payload.userPrompt, /高频 `core_locations\[\]`、首批高价值 `lore_entries\[\]`（outfit \/ prop \/ play \/ rule）/);

  // Mock LLM 故意偷塞 core_locations / prop / play / rule 及 world_entry.content_step3
  const sneakyLlmOutput = JSON.stringify({
    book_name: '樱花公园测试卡 · 绘图世界书',
    world_entry: {
      title: '世界时空与环境基调',
      content_step2: '现代日本都市日常背景，现代住宅与街区生活环境。',
      content_step3: 'ueno park, cherry blossoms, sunlight, bokeh',
    },
    player_entry: { enabled: false, name: '', gender: 'other', frame_preference: 'auto', appearance_cn: '', dna_tags: '' },
    characters: [
      {
        name: '美雪',
        aliases: [],
        gender: 'female',
        appearance_cn: '乌黑长直发，温和浅棕眼眸，清秀柔和五官｜神态基线：温柔沉静｜肢体习惯：站姿优雅｜穿搭美学：偏爱米色与暖灰针织风衣',
        dna_tags: 'long black hair, straight hair, brown eyes, pale skin',
        base_outfits: [
          { label: '日常风衣', scene_hint: '日常外出', tags_en: 'beige trench coat, white knit sweater, plaid skirt, brown boots', rating: 'S' },
          { label: '居家针织', scene_hint: '室内居家', tags_en: 'cream knit cardigan, dark lounge pants, barefoot', rating: 'S' },
        ],
        default_uc: 'short hair, blonde hair, blue eyes',
      },
    ],
    core_locations: [
      { title: '上野公园染井吉野樱', keys: ['公园', '樱花树'], content_step2: '满树樱花', content_step3: 'cherry blossom tree, park' },
    ],
    lore_entries: [
      { title: '美雪珍珠项链与手持相机', category: 'prop', keys: ['相机', '项链'], content_step2: '珍珠项链与单反相机', content_step3: 'holding camera, pearl necklace' },
      { title: '樱花树下拍照互动', category: 'play', keys: ['取景', '拍照'], content_step2: '树下拍照互动', content_step3: 'taking picture' },
      { title: '健一僵立旁观铁律', category: 'rule', trigger_mode: 'constant', content_step2: '健一必须僵立旁观', content_step3: '' },
      { title: '春日和服换装', category: 'outfit', keys: ['和服'], secondary_keys: ['美雪'], content_step2: '淡粉色碎花和服配素色腰带', content_step3: 'pink floral kimono, obi' },
    ],
  });

  // 1) 常规一键写书：100% 过滤 core_locations / prop / play / rule，仅保留干净 world + characters + outfit
  const cleanRes = await parseWriterOutputAndSave({
    rawOutput: sneakyLlmOutput,
    mode: 'full_skeleton',
    cardSlug: 'sakura_park_card',
    cardName: '樱花公园测试卡',
    userDirs,
    cfg: normalizeConfig({}),
  });

  const cleanEntries = cleanRes.worldbook.entries;
  const cleanWorld = cleanEntries.find((e) => e.kind === 'lore' && e.category === 'world');
  assert.ok(cleanWorld, '应保留世界背景条目');
  assert.equal(cleanWorld.injectStep2, true);
  assert.equal(cleanWorld.injectStep3, false, 'AI 生成 world_entry 不得向 Step 3 注入英文环境词');
  assert.equal(cleanWorld.contentStep3, '', 'AI 生成 world_entry 的 contentStep3 必须为空');

  const cleanMiyuki = cleanEntries.find((e) => e.kind === 'character' && e.name === '美雪');
  assert.ok(cleanMiyuki && cleanMiyuki.baseOutfits.length === 2, '应完整保留角色及其多套服装');

  const cleanOutfit = cleanEntries.find((e) => e.kind === 'lore' && e.category === 'outfit');
  assert.ok(cleanOutfit && cleanOutfit.title === '春日和服换装', '纯 outfit 词条应正常保留');

  for (const blockedCat of ['location', 'prop', 'play', 'rule']) {
    assert.equal(
      cleanEntries.some((e) => e.kind === 'lore' && e.category === blockedCat),
      false,
      `常规写书绝不允许写入 ${blockedCat} 词条`,
    );
  }
  assert.equal(cleanEntries.some((e) => /公园|樱花|相机|项链|铁律/.test(e.title)), false, '临时公园/器具/铁律标题不得入书');

  // 2) 若用户显式在 focusHint 点名要求地点与道具，定向放行对应类别而仍屏蔽未点名的 play / rule
  const optedInRes = await parseWriterOutputAndSave({
    rawOutput: sneakyLlmOutput,
    mode: 'full_skeleton',
    bookId: '',
    cardSlug: 'sakura_park_opted_in',
    cardName: '樱花定向放行卡',
    focusHint: '请补充核心地点与关键道具',
    userDirs,
    cfg: normalizeConfig({}),
  });
  const optedEntries = optedInRes.worldbook.entries;
  assert.ok(optedEntries.some((e) => e.kind === 'lore' && e.category === 'location' && e.title === '上野公园染井吉野樱'));
  assert.ok(optedEntries.some((e) => e.kind === 'lore' && e.category === 'prop' && e.title === '美雪珍珠项链与手持相机'));
  assert.equal(optedEntries.some((e) => e.kind === 'lore' && e.category === 'play'), false, '未点名互动时 play 仍应被拦截');
  assert.equal(optedEntries.some((e) => e.kind === 'lore' && e.category === 'rule'), false, '未点名规则时 rule 仍应被拦截');
});

test('http-client 代理 ECONNRESET / CONNECT 502 自动无缝回退直连，与直连握手失败回退代理', async (t) => {
  const https = require('node:https');
  const net = require('node:net');
  const { requestWithOptionalProxy, isFallbackEligibleTransportError } = require('../server-plugin/core/http-client');

  // 仅用于 127.0.0.1 loopback 测试的临时自签证书 (CN=mock-remote.test)
  const TEST_LOOPBACK_KEY = [
    '-----BEGIN PRIVATE KEY-----',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDcrFPb3IGHTqWF',
    'I3ONwctsjkyldmZQCk/wSBlDH4cWhDj8SJSzzTrHDD8TLYAjZZLDMA6suVeJLUhT',
    '3UfK5l5GvVyahBthicW3LGdh4KQrawxpj5BzxrGU3z5S5rUUIlhGAzfQ9Dg+fNuL',
    'YQ97jPVxpuDBGYmxY8IwfgdVOlTSC6Hltp+T+jDfyi1SI8/c8DvKMvVLhupS0xcs',
    'SIdpmA7wm7JknTsUexllq8Z3MkuD21vcqcNeh1Mmc9t5cvnMyFWGoTPIv9hjEq9m',
    'Xpk8DN+PyW7YhoY5Dz9HbEig6WAPg1C0iAs9dpVEDQ6HRF35cRjSQkQwmAib6mkP',
    'FD/Hw8IJAgMBAAECggEAB0TLBcX0ESZ6v9YUrZv4aq8e93u4fZmXEn2Gn38/pSnL',
    'zQS3lu0nz3wVo8sTdeAqNdW0sXeDI6G+pANmpLPgca1+0z1FUjC9JKK/p+CxsM4l',
    'czweFPkOFByRPbD24tWb65y+qqN54ah5M2bTM5bHeKLAs6At3VeKlYcu64IwzDLq',
    'gk6lGJFyAj6tPu3HeNz9VIAPBAKD4JJKWTO9tsBoRTfAyVc5tykZXKsPOUUA4kjf',
    'Ky9NilmMa2OW+fF3fzEeOeAmvPeKo9ZUdRzJPpyv7MCCozEmy6YPS63HiH6SR8iE',
    'SUbn9TM+cUWJAwB9w0OKbseYZUhdzu9StCt7pnaFlQKBgQD2NVDDhYe2vIzisLF6',
    'rpDm9g+MK8CTBUZJth1+RjSFQCxb7Cj+XBCiN64B8GgVGC0ecS/Fo2r6IXulHpPv',
    '/aJbbWT2OMF2Rt4+sUTmrJPnYwwqOpWF9M2WwgKf+yZz3zVYGgNlOSdP4h/tpVgn',
    's/fTk8iJfK4zR8yMjCHzwRQmjwKBgQDlcwkB4MbpceJk4rfuTh3QOMqTuS7dhMI+',
    'tOQhHpjVI68Nsk6jRWgMeiBXO6mDvY2S+8+yJWgnTdmXBs6JP4x5G7b9/BR0G5Ti',
    '0ohMfiH63f7RjZWNqlynAq9L2C7qjdyOy7W3b9RAdZBbsJkGND4HYyIWjllQL19Q',
    'iOvqHJ8Z5wKBgHN37bjFFzEMnMZ0N8hhtnObUw9aNaa+AojvcEWYh2k2/5bc2xzv',
    '8J0jn+go56d8/ywXyV/XlIRaz7JQ9PDI8ywN0hvn4lOmSPT+DmJg7bzHJx1m/Fkm',
    'xoS92J1PHGmbdVksWgtPErDUTEUYFpAIR2JjHNneL5S9R6Fi10mKc/jhAoGAGfXd',
    'BAhhmRIYkl+Qffb6qo9yZCpkog2eSKgA07p5gkwKR1twSErXDepXdGc8s7ojpYi2',
    'JCrVUPUe9FaB0ceN5jn7h1sZGVXxj4RQhY8T2yV46k7BqAipeP/1w3gPPtyUItfr',
    'lHijpDNpBObDOY95oS5XMgQjGM5zU1Jalt9sJOsCgYEAtpJOS19jHKUhlhWo8SdB',
    'BmZ7xEVkReJvoSZB80DRZGSaGaCXvqwI3xK6JtrHYingNgklfBKwIk4CWXCaVNWK',
    'R+HMIg4UwvzBA+S9UldsGd47XIribfib9aWObkHextu54LipAvHeksLx4/XAnqbJ',
    'brziqIPcn8Uh8dAfA3+REU8=',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  const TEST_LOOPBACK_CERT = [
    '-----BEGIN CERTIFICATE-----',
    'MIIDCDCCAfCgAwIBAgIUBM8APh4X0eje8ng6VEFX6d8NgRMwDQYJKoZIhvcNAQEL',
    'BQAwGzEZMBcGA1UEAwwQbW9jay1yZW1vdGUudGVzdDAeFw0yNjEyMjExMTUxMTda',
    'Fw0zNjEyMTgxMTUxMTdaMBsxGTAXBgNVBAMMEG1vY2stcmVtb3RlLnRlc3QwggEi',
    'MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDcrFPb3IGHTqWFI3ONwctsjkyl',
    'dmZQCk/wSBlDH4cWhDj8SJSzzTrHDD8TLYAjZZLDMA6suVeJLUhT3UfK5l5GvVya',
    'hBthicW3LGdh4KQrawxpj5BzxrGU3z5S5rUUIlhGAzfQ9Dg+fNuLYQ97jPVxpuDB',
    'GYmxY8IwfgdVOlTSC6Hltp+T+jDfyi1SI8/c8DvKMvVLhupS0xcsSIdpmA7wm7Jk',
    'nTsUexllq8Z3MkuD21vcqcNeh1Mmc9t5cvnMyFWGoTPIv9hjEq9mXpk8DN+PyW7Y',
    'hoY5Dz9HbEig6WAPg1C0iAs9dpVEDQ6HRF35cRjSQkQwmAib6mkPFD/Hw8IJAgMB',
    'AAGjRDBCMCEGA1UdEQQaMBiCEG1vY2stcmVtb3RlLnRlc3SHBH8AAAEwHQYDVR0O',
    'BBYEFFE/vN3f811a4VHhW5DBqveaV/x7MA0GCSqGSIb3DQEBCwUAA4IBAQCjNEM/',
    '/jZ/57YnvRzgCbAHpCaKjfVMZT63EVYQLuVRtMXp5WC1QF45g7FKAGVETviMTWD6',
    'z6LVRoZKsn/ma7GjYZpUPmliC4I0adFocFFmUziQq0K1v3vqEB4pdrivSNTsNNNG',
    '1TVFFnTk6+R25dHEqdf4DmqBG86TuQ20sdL32Pzg6+s24O6be3JsX0Y19ytwsUOf',
    'EV6usIDU2tQNCnR0WM/tGN6wuT81GiYBYevWWh8QVtP/dSEHKibJbJttJpe4nCnq',
    'o4Ly1Qc9ueWmlKtxl7ZZlUq6Xa6pa9PKospNwaEk/8VVYJaq3PGYb0JHYBH3KRX4',
    'aIOUsLFqo+f5gJpl',
    '-----END CERTIFICATE-----',
  ].join('\n');

  const mockLookup = (hostname, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (opts && typeof opts === 'object' && opts.all) {
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
    } else {
      callback(null, '127.0.0.1', 4);
    }
  };

  const trackedSockets = new Set();
  const trackSrv = (srv) => {
    srv.on('connection', (s) => {
      trackedSockets.add(s);
      s.once('close', () => trackedSockets.delete(s));
    });
    return srv;
  };

  let targetHits = 0;
  let targetMode = 'ok';
  const targetHttpsSrv = trackSrv(https.createServer(
    { key: TEST_LOOPBACK_KEY, cert: TEST_LOOPBACK_CERT },
    (req, res) => {
      targetHits += 1;
      if (targetMode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'upstream 500' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, hits: targetHits }));
    },
  ));
  await new Promise((resolve) => targetHttpsSrv.listen(0, '127.0.0.1', resolve));
  const targetPort = targetHttpsSrv.address().port;

  let proxyMode = 'reset_tls';
  let proxyConnectCount = 0;
  const proxySrv = trackSrv(http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  }));
  proxySrv.on('connect', (req, clientSocket) => {
    trackedSockets.add(clientSocket);
    clientSocket.once('close', () => trackedSockets.delete(clientSocket));
    proxyConnectCount += 1;
    if (proxyMode === '502') {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    if (proxyMode === 'reset_tls') {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      setTimeout(() => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      }, 15);
      return;
    }
    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      trackedSockets.add(upstream);
      upstream.once('close', () => trackedSockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => proxySrv.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxySrv.address().port;

  t.after(async () => {
    for (const s of trackedSockets) {
      if (!s.destroyed) s.destroy();
    }
    proxySrv.closeAllConnections?.();
    targetHttpsSrv.closeAllConnections?.();
    await new Promise((resolve) => proxySrv.close(resolve));
    await new Promise((resolve) => targetHttpsSrv.close(resolve));
  });

  // 1. 代理 CONNECT 200 后在 TLS 握手阶段断开 (ECONNRESET) -> 自动无缝回退直连成功
  proxyMode = 'reset_tls';
  targetMode = 'ok';
  proxyConnectCount = 0;
  targetHits = 0;
  const fallbackRes1 = await requestWithOptionalProxy(`https://mock-remote.test:${targetPort}/v1/chat/completions`, {
    method: 'POST',
    body: { hello: 'world' },
    headers: { 'Content-Type': 'application/json' },
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    ca: TEST_LOOPBACK_CERT,
    lookup: mockLookup,
    timeoutMs: 8000,
    disableRouteCache: true,
  });
  assert.equal(fallbackRes1.status, 200);
  assert.equal(fallbackRes1.json().ok, true);
  assert.equal(proxyConnectCount, 1, '应先尝试一次代理 CONNECT');
  assert.equal(targetHits, 1, '代理 TLS 握手 ECONNRESET 后应自动回退直连命中目标一次');

  // 2. 代理 CONNECT 返回 502 -> 自动无缝回退直连成功
  proxyMode = '502';
  proxyConnectCount = 0;
  targetHits = 0;
  const fallbackRes2 = await requestWithOptionalProxy(`https://mock-remote.test:${targetPort}/v1/models`, {
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    ca: TEST_LOOPBACK_CERT,
    lookup: mockLookup,
    timeoutMs: 8000,
    disableRouteCache: true,
  });
  assert.equal(fallbackRes2.status, 200);
  assert.equal(proxyConnectCount, 1);
  assert.equal(targetHits, 1);

  // 3. 当远端直连已正常返回业务 HTTP 500 时，绝不触发回退或重复请求
  proxyMode = 'tunnel';
  targetMode = '500';
  proxyConnectCount = 0;
  targetHits = 0;
  const biz500 = await requestWithOptionalProxy(`https://mock-remote.test:${targetPort}/v1/chat`, {
    method: 'POST',
    body: { test: 1 },
    headers: { 'Content-Type': 'application/json' },
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    ca: TEST_LOOPBACK_CERT,
    lookup: mockLookup,
    timeoutMs: 8000,
    disableRouteCache: true,
  });
  assert.equal(biz500.status, 500);
  assert.equal(proxyConnectCount, 1);
  assert.equal(targetHits, 1);

  // 4. 直连在握手阶段 ECONNRESET 且未配 proxyUrl -> 自动回退 fallbackProxyUrl 成功
  targetMode = 'ok';
  const resetTcpSrv = trackSrv(net.createServer((sock) => {
    setTimeout(() => {
      if (!sock.destroyed) sock.destroy();
    }, 10);
  }));
  await new Promise((resolve) => resetTcpSrv.listen(0, '127.0.0.1', resolve));
  const resetPort = resetTcpSrv.address().port;
  t.after(async () => {
    for (const s of trackedSockets) {
      if (!s.destroyed) s.destroy();
    }
    resetTcpSrv.closeAllConnections?.();
    await new Promise((resolve) => resetTcpSrv.close(resolve));
  });

  const smartProxySrv = trackSrv(http.createServer());
  let smartProxyHits = 0;
  smartProxySrv.on('connect', (req, clientSocket) => {
    trackedSockets.add(clientSocket);
    clientSocket.once('close', () => trackedSockets.delete(clientSocket));
    smartProxyHits += 1;
    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      trackedSockets.add(upstream);
      upstream.once('close', () => trackedSockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => smartProxySrv.listen(0, '127.0.0.1', resolve));
  const smartProxyPort = smartProxySrv.address().port;
  t.after(async () => {
    for (const s of trackedSockets) {
      if (!s.destroyed) s.destroy();
    }
    smartProxySrv.closeAllConnections?.();
    await new Promise((resolve) => smartProxySrv.close(resolve));
  });

  targetHits = 0;
  const directResetToProxyRes = await requestWithOptionalProxy(`https://mock-remote.test:${resetPort}/ok`, {
    ca: TEST_LOOPBACK_CERT,
    lookup: mockLookup,
    fallbackProxyUrl: `http://127.0.0.1:${smartProxyPort}`,
    timeoutMs: 8000,
    disableRouteCache: true,
  });
  assert.equal(directResetToProxyRes.status, 200);
  assert.equal(smartProxyHits, 1, '直连 TLS 握手断开后应自动走 fallbackProxyUrl');
  assert.equal(targetHits, 1);

  assert.equal(isFallbackEligibleTransportError({ code: 'ECONNRESET', message: 'reset' }), true);
  assert.equal(isFallbackEligibleTransportError({ code: 'ERR_PROXY_CONNECT', statusCode: 502 }), true);
  assert.equal(isFallbackEligibleTransportError({ statusCode: 401, message: 'unauthorized' }), false);
});

test('v2.0.7 回归：写世界书视觉转译知识书归一化、按分册组装、v7 迁移及罩杯权重润色护栏兼容', async (t) => {
  const { buildWriterPromptPayload } = require('../server-plugin/core/worldbook-writer');
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-v207-kb-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const userDirs = { cineframeDir: tmpDir };

  // 1. 六大分册 ID 与默认配置归一化验证
  const expectedIds = [
    'translation_core',
    'face_features',
    'cup_to_bust',
    'body_types',
    'bust_dynamics_fit',
    'extra_texture_uc',
  ];
  assert.deepEqual(BUILTIN_WRITER_KNOWLEDGE_MODULES.map((m) => m.id), expectedIds);
  const defCfg = normalizeConfig({});
  assert.equal(defCfg.writerKnowledge.enabled, true);
  assert.deepEqual(defCfg.writerKnowledge.modules, DEFAULT_WRITER_KNOWLEDGE_CONFIG.modules);
  assert.equal(defCfg.writerKnowledge.customNotes, '');

  // 部分增量 mergeIncomingConfig 不抹掉其他分册开关
  const mergedPartial = mergeIncomingConfig(
    {
      writerKnowledge: {
        enabled: true,
        modules: { translation_core: false, cup_to_bust: true },
        customNotes: '偏好针织质感',
      },
    },
    {
      writerKnowledge: {
        modules: { face_features: false },
      },
    },
  );
  assert.equal(mergedPartial.writerKnowledge.enabled, true);
  assert.equal(mergedPartial.writerKnowledge.modules.translation_core, false);
  assert.equal(mergedPartial.writerKnowledge.modules.face_features, false);
  assert.equal(mergedPartial.writerKnowledge.modules.cup_to_bust, true);
  assert.equal(mergedPartial.writerKnowledge.customNotes, '偏好针织质感');

  // 2. 分册按需组装、Custom Notes 注入与关闭态零注入验证
  const partialBlock = compileWriterKnowledgeBlock({
    enabled: true,
    modules: {
      translation_core: false,
      face_features: false,
      cup_to_bust: true,
      body_types: false,
      bust_dynamics_fit: false,
      extra_texture_uc: false,
    },
    customNotes: '追加个人约定：冬季外套优先配围巾',
  });
  assert.match(partialBlock, /附：绘幕角色视觉转译知识书/);
  assert.match(partialBlock, /罩杯 → 胸部等级/);
  assert.doesNotMatch(partialBlock, /脸型轮廓、五官骨相与年龄气质词典/);
  assert.match(partialBlock, /个人补充知识页 · Custom Notes/);
  assert.match(partialBlock, /冬季外套优先配围巾/);

  const allOffButNotes = compileWriterKnowledgeBlock({
    enabled: true,
    modules: {
      translation_core: false,
      face_features: false,
      cup_to_bust: false,
      body_types: false,
      bust_dynamics_fit: false,
      extra_texture_uc: false,
    },
    customNotes: '仅保留个人补充词条',
  });
  assert.match(allOffButNotes, /仅保留个人补充词条/);

  const allEmptyOff = compileWriterKnowledgeBlock({
    enabled: true,
    modules: {
      translation_core: false,
      face_features: false,
      cup_to_bust: false,
      body_types: false,
      bust_dynamics_fit: false,
      extra_texture_uc: false,
    },
    customNotes: '',
  });
  assert.equal(allEmptyOff, '');

  const masterDisabled = compileWriterKnowledgeBlock({
    enabled: false,
    modules: { ...DEFAULT_WRITER_KNOWLEDGE_CONFIG.modules },
    customNotes: '总开关关闭时严禁注入',
  });
  assert.equal(masterDisabled, '');

  // buildWriterPromptPayload 关闭态零注入与开启态附加验证
  const payloadEnabled = buildWriterPromptPayload({
    mode: 'full_skeleton',
    cardSlug: 'kb_test_card',
    cardName: '知识书测试卡',
    description: '高挑御姐角色。',
  }, normalizeConfig({}), userDirs);
  assert.match(payloadEnabled.systemPrompt, /附：绘幕角色视觉转译知识书/);

  const payloadDisabled = buildWriterPromptPayload({
    mode: 'full_skeleton',
    cardSlug: 'kb_test_card',
    cardName: '知识书测试卡',
    description: '高挑御姐角色。',
    writerKnowledge: { enabled: false },
  }, normalizeConfig({}), userDirs);
  assert.equal(payloadDisabled.systemPrompt, DEFAULT_WORLDBOOK_WRITER_PROMPT);

  // 3. v7 默认提示词通过 isLegacyDefaultPrompt 识别升级至 v8 验证
  const v7Step2Snapshot = DEFAULT_STEP2_PLAN_PROMPT.replace(
    '\n     - 结合角色 `appearance_cn` 中的身材量感特征，在俯身、倚靠、侧卧、手臂交叠或转身迈步等动作中，自然补全胸臀软组织的重力垂坠、接触挤压形变或衣料紧绷动态。',
    '',
  );
  assert.equal(isLegacyDefaultPrompt('step2', v7Step2Snapshot), true, 'v7 step2 原文必须被识别为旧版默认提示词');
  const migratedV7Cfg = normalizeConfig({ prompts: { step2: v7Step2Snapshot } });
  assert.equal(migratedV7Cfg.prompts.step2, '', 'v7 step2 默认提示词应自动清空升级至 v8');

  // 4. 分册 3 罩杯阶梯与衣料张力词通过 prompt-polisher 润色后零误删、权重保留与互斥消解验证
  const archiveHuge = {
    characters: [
      {
        name: '沉汐',
        gender: 'female',
        dna: 'long black hair, shiny hair, oval face, amber eyes, tsurime, fair skin, collarbone, curvy, hourglass figure, narrow waist, wide hips, thick thighs, 1.2::huge breasts::, teardrop-shaped breasts',
        default_uc: 'short hair, flat chest, small breasts',
      },
    ],
  };
  const polishedHuge = polishExpandedFrame({
    frame_id: 'kb_huge',
    rating: 'S',
    base_caption: 'rating:general, 1girl, solo, cowboy shot, indoors, warm lighting',
    characters: [
      {
        name: '沉汐',
        prompt: 'girl, long black hair, shiny hair, oval face, amber eyes, tsurime, fair skin, collarbone, curvy, hourglass figure, narrow waist, wide hips, thick thighs, 1.2::huge breasts::, teardrop-shaped breasts, ivory sheer chiffon blouse, straining buttons, button gap, taut fabric across chest, black sheer legwear, skindentation',
        uc: '',
      },
    ],
  }, { cardArchive: archiveHuge, promptFormat: 'mixed' });
  const pHuge = polishedHuge.characters[0].prompt;
  assert.ok(pHuge.includes('1.2::huge breasts::'), `应完整保留 1.2::huge breasts:: 权重外壳，实际: ${pHuge}`);
  assert.ok(pHuge.includes('teardrop-shaped breasts'), '静态胸型词不应被误删');
  assert.ok(pHuge.includes('straining buttons') && pHuge.includes('button gap') && pHuge.includes('skindentation'), '衣料张力与腿环微勒词不应被误删');

  const archiveGigantic = {
    characters: [
      {
        name: '澜音',
        gender: 'female',
        dna: 'long silver hair, mature female, narrow waist, wide hips, 1.8::gigantic breasts, hyper breasts::, heavy breasts',
        default_uc: 'flat chest, small breasts, medium breasts',
      },
    ],
  };
  const polishedGigantic = polishExpandedFrame({
    frame_id: 'kb_gigantic',
    rating: 'R',
    base_caption: 'rating:sensitive, 1girl, solo, upper body, indoors',
    characters: [
      {
        name: '澜音',
        // 故意混入低级互斥词 small breasts，验证互斥簇仅剔除 small breasts 并完整保留 1.8::gigantic breasts, hyper breasts::
        prompt: 'girl, long silver hair, mature female, narrow waist, wide hips, small breasts, 1.8::gigantic breasts, hyper breasts::, heavy breasts, form-fitting, ribbed sweater, taut clothes',
        uc: '',
      },
    ],
  }, { cardArchive: archiveGigantic, promptFormat: 'mixed' });
  const pGigantic = polishedGigantic.characters[0].prompt;
  assert.ok(pGigantic.includes('1.8::gigantic breasts, hyper breasts::'), `应完整保留复合权重段，实际: ${pGigantic}`);
  assert.ok(pGigantic.includes('heavy breasts'), '非互斥物理量感词 heavy breasts 必须保留');
  assert.ok(!/\bsmall breasts\b/.test(pGigantic), '冲突的低级尺寸词 small breasts 必须被 breast_size 互斥簇精准消解');

  // 5. 词库桥新增胸部物理动态与衣料张力精准召回 + 日常句零误召回验证
  const vaultHits = queryVaultBuckets({
    pose: '伏案承托 双臂抱胸',
    expression: '',
    camera_lighting: '',
    wardrobe_scene: '扣隙微绷 袜口勒肉',
  }, { maxRating: 'S', perBucketLimit: 5 });
  assert.ok(vaultHits.pose.some((it) => it.en.includes('breasts resting on table')), '词库桥应命中伏案承托词条');
  assert.ok(vaultHits.pose.some((it) => it.en.includes('arms under breasts')), '词库桥应命中双臂抱胸词条');
  assert.ok(vaultHits.wardrobe_scene.some((it) => it.en.includes('straining buttons')), '词库桥应命中扣隙微绷词条');
  assert.ok(vaultHits.wardrobe_scene.some((it) => it.en.includes('skindentation')), '词库桥应命中袜口勒肉词条');
});

test('v2.0.8 回归：前置破限内核、存量配置平滑开启、全写词AI置顶排序、三协议转换与探活隔离', async (t) => {
  const {
    DEFAULT_JAILBREAK_PROMPT,
    resolveJailbreakPrompt,
  } = require('../server-plugin/assets/prompts');
  const {
    buildMessagesFromPromptSpec,
    buildLlmHttpSpec,
    testLlmConnection,
  } = require('../server-plugin/core/llm-gateway');
  const { buildWriterPromptPayload } = require('../server-plugin/core/worldbook-writer');
  const { buildStep1PromptPayload } = require('../server-plugin/core/step1-card-recognizer');
  const { buildStagePrompt } = require('../server-plugin/core/orchestrator');

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-v208-jb-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const userDirs = { cineframeDir: tmpDir };

  // 1. 内置内核结构与 resolveJailbreakPrompt 语义验证
  assert.match(DEFAULT_JAILBREAK_PROMPT, /^<cineframe_kernel version="1">/);
  assert.match(DEFAULT_JAILBREAK_PROMPT, /<cf_role>[\s\S]*<\/cf_role>/);
  assert.match(DEFAULT_JAILBREAK_PROMPT, /<cf_scope>[\s\S]*<\/cf_scope>/);
  assert.match(DEFAULT_JAILBREAK_PROMPT, /<cf_output>[\s\S]*<\/cf_output>/);
  assert.match(DEFAULT_JAILBREAK_PROMPT, /<cf_limits>[\s\S]*<\/cf_limits>/);
  assert.equal(resolveJailbreakPrompt(false, 'custom'), '');
  assert.equal(resolveJailbreakPrompt(true, ''), DEFAULT_JAILBREAK_PROMPT);
  assert.equal(resolveJailbreakPrompt(undefined, '   '), DEFAULT_JAILBREAK_PROMPT);
  assert.equal(resolveJailbreakPrompt(true, '  自定义置顶指令  '), '自定义置顶指令');

  // 2. 默认配置与存量老配置平滑开启 / 显式关闭保留验证
  const defCfg = normalizeConfig({});
  assert.equal(defCfg.llm.jailbreakOn, true);
  assert.equal(defCfg.llm.jailbreakPrompt, '');
  assert.equal(defCfg.llm.jailbreakInitialized, true);

  const legacyMigrated = normalizeConfig({
    llm: {
      profiles: [],
      slots: { writer: 'tavern_host', step1: 'tavern_host', step2: 'tavern_host', step3: 'tavern_host' },
      jailbreakOn: false,
      jailbreakPrompt: '',
    },
  });
  assert.equal(legacyMigrated.llm.jailbreakOn, true, '未初始化的旧配置 jailbreakOn:false 且留空时应自动平滑开启');
  assert.equal(legacyMigrated.llm.jailbreakInitialized, true);

  const explicitOff = normalizeConfig({
    llm: {
      jailbreakOn: false,
      jailbreakPrompt: '',
      jailbreakInitialized: true,
    },
  });
  assert.equal(explicitOff.llm.jailbreakOn, false, 'jailbreakInitialized:true 时显式关闭必须被尊重');
  assert.equal(explicitOff.llm.jailbreakInitialized, true);

  const afterToggleOff = mergeIncomingConfig(legacyMigrated, {
    llm: {
      jailbreakOn: false,
      jailbreakPrompt: '',
      jailbreakInitialized: true,
    },
  });
  assert.equal(afterToggleOff.llm.jailbreakOn, false);
  assert.equal(afterToggleOff.llm.jailbreakInitialized, true);

  // 3. 写世界书 / Step 1 / Step 2 / Step 3 / llm-gateway 置顶前置与关闭零注入验证
  const cfgDefaultOn = normalizeConfig({});
  const cfgCustom = normalizeConfig({
    llm: { jailbreakOn: true, jailbreakPrompt: 'CUSTOM_KERNEL_HEADER', jailbreakInitialized: true },
  });
  const cfgOff = normalizeConfig({
    llm: { jailbreakOn: false, jailbreakPrompt: 'CUSTOM_KERNEL_HEADER', jailbreakInitialized: true },
  });

  // 3a. 写世界书
  const wbOn = buildWriterPromptPayload({ mode: 'full_skeleton', cardSlug: 'jb_card', cardName: '测试卡', description: '银发女剑士' }, cfgDefaultOn, userDirs);
  assert.equal(wbOn.messages[0].role, 'system');
  assert.equal(wbOn.messages[0].content, DEFAULT_JAILBREAK_PROMPT);
  assert.equal(wbOn.messages[1].role, 'system');
  assert.equal(wbOn.messages[1].content, wbOn.systemPrompt);
  assert.equal(wbOn.messages[2].role, 'user');

  const wbCustom = buildWriterPromptPayload({ mode: 'full_skeleton', cardSlug: 'jb_card', cardName: '测试卡', description: '银发女剑士' }, cfgCustom, userDirs);
  assert.equal(wbCustom.messages[0].content, 'CUSTOM_KERNEL_HEADER');
  assert.equal(wbCustom.messages[1].content, wbCustom.systemPrompt);

  const wbOff = buildWriterPromptPayload({ mode: 'full_skeleton', cardSlug: 'jb_card', cardName: '测试卡', description: '银发女剑士' }, cfgOff, userDirs);
  assert.equal(wbOff.messages.length, 2);
  assert.equal(wbOff.messages[0].content, wbOff.systemPrompt);

  // 3b. Step 1 / Step 2 / Step 3
  const s1On = buildStep1PromptPayload({ cardSlug: 'jb_card', cardName: '测试卡', description: '银发女剑士' }, cfgDefaultOn);
  const s1Msgs = buildMessagesFromPromptSpec(s1On);
  assert.equal(s1Msgs[0].content, DEFAULT_JAILBREAK_PROMPT);
  assert.equal(s1Msgs[1].content, s1On.systemPrompt);

  const s2On = buildStep2PromptPayload({ messageText: '她倚在窗边看向夜雨。' }, null, cfgDefaultOn);
  const s2Msgs = buildMessagesFromPromptSpec(s2On);
  assert.equal(s2Msgs[0].content, DEFAULT_JAILBREAK_PROMPT);
  assert.equal(s2Msgs[1].content, s2On.systemPrompt);

  const s3On = buildStep3PromptPayload({ frames: [{ frame_id: 'f1', title: '窗边', rating: 'S', size: '832x1216', subjects: [] }] }, null, cfgDefaultOn);
  const s3Msgs = buildMessagesFromPromptSpec(s3On);
  assert.equal(s3Msgs[0].content, DEFAULT_JAILBREAK_PROMPT);
  assert.equal(s3Msgs[1].content, s3On.systemPrompt);

  const s3Off = buildStep3PromptPayload({ frames: [{ frame_id: 'f1', title: '窗边', rating: 'S', size: '832x1216', subjects: [] }] }, null, cfgOff);
  const s3OffMsgs = buildMessagesFromPromptSpec(s3Off);
  assert.equal(s3OffMsgs.length, 2);
  assert.equal(s3OffMsgs[0].content, s3Off.systemPrompt);

  // 3c. orchestrator buildStagePrompt (Step 2 / Step 3 tavern_host 路径)
  const stage2Built = buildStagePrompt({
    step: 2,
    payload: { cardName: '测试卡', messageText: '灯光照在木桌上，她放下手中的书页。' },
    userDirs,
  });
  assert.equal(stage2Built.messages[0].role, 'system');
  assert.equal(stage2Built.messages[0].content, DEFAULT_JAILBREAK_PROMPT);
  assert.equal(stage2Built.messages[1].content, stage2Built.promptSpec.systemPrompt);

  const stage3Built = buildStagePrompt({
    step: 3,
    payload: {
      cardName: '测试卡',
      storyboard: { frames: [{ frame_id: 'f1', title: '木桌读书', rating: 'S', size: '832x1216', subjects: [] }] },
    },
    userDirs,
  });
  assert.equal(stage3Built.messages[0].role, 'system');
  assert.equal(stage3Built.messages[0].content, DEFAULT_JAILBREAK_PROMPT);
  assert.equal(stage3Built.messages[1].content, stage3Built.promptSpec.systemPrompt);

  // 3d. 防重复叠写 & Anthropic / Gemini Native 置顶拼接
  const dedupMsgs = buildMessagesFromPromptSpec({
    systemPrompt: `${DEFAULT_JAILBREAK_PROMPT}\n\nTASK_SYS`,
    userPrompt: 'USER_PROMPT',
    jailbreakOn: true,
    jailbreakPrompt: '',
  });
  assert.equal(dedupMsgs.length, 2, '当 systemPrompt 已含相同前置内核时不得重复叠写');

  const anthSpec = buildLlmHttpSpec(
    { id: 'anth', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514' },
    s2Msgs,
    'sk-ant-test',
  );
  assert.ok(anthSpec.body.system.startsWith(DEFAULT_JAILBREAK_PROMPT), 'Anthropic body.system 必须把前置内核排在最顶端');
  assert.ok(anthSpec.body.system.includes(s2On.systemPrompt));

  const gemSpec = buildLlmHttpSpec(
    { id: 'gem', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
    s2Msgs,
    'AIza-test',
  );
  assert.equal(gemSpec.body.systemInstruction.parts[0].text, DEFAULT_JAILBREAK_PROMPT, 'Gemini systemInstruction.parts[0] 必须为前置内核');
  assert.equal(gemSpec.body.systemInstruction.parts[1].text, s2On.systemPrompt);

  // 4. testLlmConnection 探活保持纯短句不挂载破限头
  let capturedProbeBody = null;
  const probeServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      capturedProbeBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    });
  });
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => probeServer.close());
  const probePort = probeServer.address().port;
  const probeRes = await testLlmConnection({
    id: 'probe_p',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${probePort}/v1`,
    apiKey: 'sk-probe',
    model: 'gpt-4.1-mini',
  });
  assert.equal(probeRes.ok, true);
  assert.equal(capturedProbeBody.messages.length, 2);
  assert.equal(capturedProbeBody.messages[0].content, '你是连接测试助手。');
  assert.equal(capturedProbeBody.messages[1].content, '请只回复 OK');
});

test('v2.0.9 回归：思考等级配置归一化、三层优先级解析、全协议自适应编译与 HTTP 400 无损降级自愈', async (t) => {
  const {
    REASONING_EFFORT_LEVELS,
    SLOT_REASONING_EFFORT_LEVELS,
    normalizeReasoningEffort,
    resolveEffectiveReasoningEffort,
  } = require('../server-plugin/core/schema-guard');
  const {
    buildLlmHttpSpec,
    callLlmStructured,
    testLlmConnection,
  } = require('../server-plugin/core/llm-gateway');
  const { runWorldbookWriter } = require('../server-plugin/core/worldbook-writer');
  const { runStep2Storyboard } = require('../server-plugin/core/step2-storyboard');
  const { runStep3Expand } = require('../server-plugin/core/step3-prompt-expander');
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);

  // 1. Schema 归一化与三层优先级解析
  assert.deepEqual(REASONING_EFFORT_LEVELS, ['auto', 'none', 'low', 'medium', 'high']);
  assert.deepEqual(SLOT_REASONING_EFFORT_LEVELS, ['inherit', 'auto', 'none', 'low', 'medium', 'high']);
  assert.equal(normalizeReasoningEffort('HIGH'), 'high');
  assert.equal(normalizeReasoningEffort('inherit', { allowInherit: false, fallback: 'auto' }), 'auto');
  assert.equal(normalizeReasoningEffort('inherit', { allowInherit: true, fallback: 'inherit' }), 'inherit');
  assert.equal(normalizeReasoningEffort('bad_val', { allowInherit: true, fallback: 'inherit' }), 'inherit');

  const cfgDefault = normalizeConfig({});
  assert.deepEqual(cfgDefault.llm.slotReasoningEffort, {
    step1: 'inherit',
    writer: 'inherit',
    step2: 'inherit',
    step3: 'inherit',
  });

  const cfgNormalized = normalizeConfig({
    llm: {
      profiles: [
        {
          id: 'p_high',
          name: '推理专线',
          providerId: 'openai_compat',
          protocol: 'openai',
          baseUrl: 'https://relay.example.com/v1',
          model: 'gpt-4.1',
          reasoningEffort: 'HIGH',
        },
        {
          id: 'p_bad',
          name: '默认档案',
          providerId: 'openai_compat',
          protocol: 'openai',
          baseUrl: 'https://relay.example.com/v1',
          model: 'gpt-4.1-mini',
          reasoningEffort: 'inherit',
        },
      ],
      slots: { writer: 'p_high', step2: 'p_high', step3: 'p_bad' },
      slotReasoningEffort: { writer: 'none', step2: 'inherit', step3: 'medium' },
    },
  });
  assert.equal(cfgNormalized.llm.profiles[0].reasoningEffort, 'high');
  assert.equal(cfgNormalized.llm.profiles[1].reasoningEffort, 'auto', '档案级不允许 inherit，应归一为 auto');
  assert.deepEqual(cfgNormalized.llm.slotReasoningEffort, {
    step1: 'none',
    writer: 'none',
    step2: 'inherit',
    step3: 'medium',
  });

  // mergeIncomingConfig 深合并 slotReasoningEffort（仅改 writer 不冲掉 step2/step3）
  const mergedCfg = mergeIncomingConfig(cfgNormalized, {
    llm: {
      slotReasoningEffort: { writer: 'low' },
    },
  });
  assert.deepEqual(mergedCfg.llm.slotReasoningEffort, {
    step1: 'low',
    writer: 'low',
    step2: 'inherit',
    step3: 'medium',
  });

  // 三级优先级：临时覆盖 > 槽位设置 > 档案设置 > 'auto'
  const profHigh = cfgNormalized.llm.profiles[0];
  const profAuto = cfgNormalized.llm.profiles[1];
  assert.equal(resolveEffectiveReasoningEffort(mergedCfg, 'writer', profHigh, 'medium'), 'medium', '显式覆盖优先级最高');
  assert.equal(resolveEffectiveReasoningEffort(mergedCfg, 'writer', profHigh, 'auto'), 'auto', '显式要求 auto 应覆盖槽位和档案');
  assert.equal(resolveEffectiveReasoningEffort(mergedCfg, 'writer', profHigh, 'inherit'), 'low', 'override=inherit 时退回槽位设置');
  assert.equal(resolveEffectiveReasoningEffort(mergedCfg, 'step2', profHigh), 'high', '槽位=inherit 时继承档案设置');
  assert.equal(resolveEffectiveReasoningEffort(mergedCfg, 'step2', profAuto), 'auto', '均未指定时保底 auto');

  // 前端 shared.js 同步一致
  assert.equal(sharedMod.CLIENT_VERSION, '2.1.4');
  assert.equal(sharedMod.normalizeReasoningEffort('MEDIUM'), 'medium');
  assert.equal(sharedMod.formatReasoningEffortBadge('high'), '思考: 高');
  assert.equal(sharedMod.formatReasoningEffortBadge('auto'), '');
  assert.equal(sharedMod.resolveEffectiveReasoningEffort(mergedCfg, 'step2', profHigh), 'high');

  // 2. buildLlmHttpSpec 全协议与厂商精确编译
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];

  // 2a. auto 模式零污染
  const autoSpec = buildLlmHttpSpec(
    { id: 'oai_auto', providerId: 'openai_compat', protocol: 'openai', baseUrl: 'https://relay.example.com/v1', model: 'gpt-4.1', reasoningEffort: 'auto', maxTokens: 2400 },
    msgs,
    'sk-1',
  );
  assert.equal(autoSpec.body.reasoning_effort, undefined);
  assert.equal(autoSpec.body.thinking, undefined);
  assert.equal(autoSpec.body.max_tokens, 2400);
  assert.equal(autoSpec.appliedReasoningEffort, 'auto');

  // 2b. 通用 OpenAI 兼容 + Token 保底护栏
  const oaiLowSpec = buildLlmHttpSpec(
    { id: 'oc', providerId: 'opencode', protocol: 'openai', baseUrl: 'https://opencode.ai/inference/go/openai/v1', model: 'gpt-4.1-mini', maxTokens: 1024 },
    msgs,
    'sk-1',
    { reasoningEffort: 'low' },
  );
  assert.equal(oaiLowSpec.body.reasoning_effort, 'low');
  assert.ok(oaiLowSpec.body.max_tokens >= 4096);

  const oaiMedSpec = buildLlmHttpSpec(
    { id: 'oai_m', providerId: 'openai_compat', protocol: 'openai', baseUrl: 'https://relay.example.com/v1', model: 'gpt-4.1', maxTokens: 2048 },
    msgs,
    'sk-1',
    { reasoningEffort: 'medium' },
  );
  assert.equal(oaiMedSpec.body.reasoning_effort, 'medium');
  assert.ok(oaiMedSpec.body.max_tokens >= 8192);

  // 2c. OpenAI o3 / gpt-5 / deepseek-reasoner 防呆
  const o3NoneSpec = buildLlmHttpSpec(
    { id: 'o3', providerId: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'o3-mini' },
    msgs,
    'sk-1',
    { reasoningEffort: 'none' },
  );
  assert.equal(o3NoneSpec.body.reasoning_effort, 'low');

  const gpt5NoneSpec = buildLlmHttpSpec(
    { id: 'gpt5', providerId: 'openai', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' },
    msgs,
    'sk-1',
    { reasoningEffort: 'none' },
  );
  assert.equal(gpt5NoneSpec.body.reasoning_effort, 'minimal');

  const dsReasonerNoneSpec = buildLlmHttpSpec(
    { id: 'dsr', providerId: 'deepseek', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
    msgs,
    'sk-1',
    { reasoningEffort: 'none' },
  );
  assert.equal(dsReasonerNoneSpec.body.reasoning_effort, undefined);

  // 2d. 智谱 GLM-4.5 vs GLM-5
  const glm45None = buildLlmHttpSpec(
    { id: 'zp1', providerId: 'zhipu', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5' },
    msgs,
    'sk-1',
    { reasoningEffort: 'none' },
  );
  assert.deepEqual(glm45None.body.thinking, { type: 'disabled' });

  const glm5None = buildLlmHttpSpec(
    { id: 'zp2', providerId: 'zhipu', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5' },
    msgs,
    'sk-1',
    { reasoningEffort: 'none' },
  );
  assert.equal(glm5None.body.thinking, undefined);
  assert.ok(glm5None.warnings.some((w) => w.includes('GLM-5')));

  const glmHigh = buildLlmHttpSpec(
    { id: 'zp3', providerId: 'zhipu', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5' },
    msgs,
    'sk-1',
    { reasoningEffort: 'high' },
  );
  assert.deepEqual(glmHigh.body.thinking, { type: 'enabled' });

  // 2e. 火山方舟 & 阿里百炼/硅基流动
  const arkSeed = buildLlmHttpSpec(
    { id: 'ark1', providerId: 'volc_ark', protocol: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615' },
    msgs,
    'sk-1',
    { reasoningEffort: 'medium' },
  );
  assert.equal(arkSeed.body.reasoning_effort, 'medium');

  const qwenNone = buildLlmHttpSpec(
    { id: 'sf1', providerId: 'siliconflow', protocol: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-32B' },
    msgs,
    'sk-1',
    { reasoningEffort: 'none' },
  );
  assert.equal(qwenNone.body.enable_thinking, false);

  const qwenHigh = buildLlmHttpSpec(
    { id: 'ds1', providerId: 'dashscope', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    msgs,
    'sk-1',
    { reasoningEffort: 'high' },
  );
  assert.equal(qwenHigh.body.enable_thinking, true);
  assert.equal(qwenHigh.body.thinking_budget, 12288);

  // 2f. Anthropic 协议：thinking.budget_tokens + 强制剥离 temperature + max_tokens >= budget + 2048
  const anthHigh = buildLlmHttpSpec(
    { id: 'anth', providerId: 'anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514', temperature: 0.7, maxTokens: 2400, lockMaxTokens: true },
    msgs,
    'sk-ant',
    { reasoningEffort: 'high' },
  );
  assert.deepEqual(anthHigh.body.thinking, { type: 'enabled', budget_tokens: 10240 });
  assert.equal(anthHigh.body.temperature, undefined, 'Anthropic 开启 thinking 时必须剥离 temperature');
  assert.ok(anthHigh.body.max_tokens >= 10240 + 2048, 'Anthropic max_tokens 必须 >= budget + 2048');

  const anthNone = buildLlmHttpSpec(
    { id: 'anth2', providerId: 'anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514', temperature: 0.6 },
    msgs,
    'sk-ant',
    { reasoningEffort: 'none' },
  );
  assert.equal(anthNone.body.thinking, undefined);
  assert.equal(anthNone.body.temperature, 0.6);

  // 2g. Gemini Native：2.5 (含 2.5-pro 128 保底) vs Gemini 3
  const gem25FlashNone = buildLlmHttpSpec(
    { id: 'g1', providerId: 'gemini', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
    msgs,
    'AIza',
    { reasoningEffort: 'none' },
  );
  assert.deepEqual(gem25FlashNone.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });

  const gem25ProNone = buildLlmHttpSpec(
    { id: 'g2', providerId: 'gemini', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro' },
    msgs,
    'AIza',
    { reasoningEffort: 'none' },
  );
  assert.deepEqual(gem25ProNone.body.generationConfig.thinkingConfig, { thinkingBudget: 128 });

  const gem3FlashNone = buildLlmHttpSpec(
    { id: 'g3', providerId: 'gemini', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-flash-preview' },
    msgs,
    'AIza',
    { reasoningEffort: 'none' },
  );
  assert.deepEqual(gem3FlashNone.body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });

  const gem3ProNone = buildLlmHttpSpec(
    { id: 'g4', providerId: 'gemini', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-pro-preview' },
    msgs,
    'AIza',
    { reasoningEffort: 'none' },
  );
  assert.deepEqual(gem3ProNone.body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });

  const gem3High = buildLlmHttpSpec(
    { id: 'g5', providerId: 'gemini', protocol: 'gemini_native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-pro-preview' },
    msgs,
    'AIza',
    { reasoningEffort: 'high' },
  );
  assert.deepEqual(gem3High.body.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });

  // 3. 本地 Mock HTTP Server：HTTP 400 思考参数不兼容无损降级重试闭环 + 探活保护 + 业务链透传
  const receivedBodies = [];
  let rejectUnsupportedEffort = true;
  const mockServer = http.createServer(async (req, res) => {
    const body = await readReqJson(req);
    receivedBodies.push(body);
    if (rejectUnsupportedEffort && body.reasoning_effort !== undefined) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }));
      return;
    }
    const lastUser = String(body.messages?.[body.messages.length - 1]?.content || '');
    let content = '{"ok":true}';
    if (lastUser === '请只回复 OK') {
      content = 'OK';
    } else if (lastUser.includes('分镜')) {
      content = JSON.stringify({
        skipped: false,
        frames: [{
          frame_id: 'f1',
          title: '测试镜头',
          anchor_quote: '她站在窗边望向雨夜',
          rating: 'S',
          size: '832x1216',
          camera: { shot: 'upper body', angle: 'eye level' },
          environment: { location: '窗边', lighting: '冷色调月光' },
          subjects: [{ name: '白露', gender: 'female', position: 'center', wardrobe_plan: '白衬衫', explicit_locks: '站在窗边', micro_expression: '微垂眼眸' }],
        }],
      });
    } else if (lastUser.includes('Step 2 中文视听分镜单')) {
      content = JSON.stringify({
        frames: [{
          frame_id: 'f1',
          base_caption: '1girl, solo, upper body, standing by window, rain',
          characters: [{ name: '白露', gender: 'female', prompt: 'girl, white shirt', uc: '' }],
        }],
      });
    } else if (lastUser.includes('角色描述')) {
      content = JSON.stringify({
        book_name: '测试书',
        world_entry: { title: '世界基调', content_step2: '现代雨夜', content_step3: '' },
        characters: [{ name: '白露', gender: 'female', appearance_cn: '银发少女', dna_tags: 'silver hair, blue eyes', base_outfits: [{ label: '常服', tags_en: 'white shirt', rating: 'S' }] }],
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const mockPort = mockServer.address().port;

  const mockProfile = {
    id: 'mock_p',
    name: 'Mock 中转',
    providerId: 'openai_compat',
    protocol: 'openai',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-only-1',
    model: 'gpt-4.1',
    reasoningEffort: 'high',
  };

  // 3a. HTTP 400 自动剥离思考参数无损降级重试 1 次
  const fallbackCallRes = await callLlmStructured({
    profile: mockProfile,
    systemPrompt: 'sys',
    userPrompt: 'hello',
    reasoningEffort: 'high',
  });
  assert.equal(fallbackCallRes.text, '{"ok":true}');
  assert.equal(receivedBodies.length, 2, '应在第一次 400 后同把 Key 自动降级重发一次');
  assert.equal(receivedBodies[0].reasoning_effort, 'high');
  assert.equal(receivedBodies[1].reasoning_effort, undefined);
  assert.ok(fallbackCallRes.warnings.some((w) => w.includes('上游接口不支持当前思考等级参数，已自动回退默认模式完成请求')));

  // 3b. testLlmConnection 探活显式关闭思考参数注入（reasoningEffort: 'auto'）
  receivedBodies.length = 0;
  const probeRes = await testLlmConnection(mockProfile);
  assert.equal(probeRes.ok, true);
  assert.equal(receivedBodies.length, 1);
  assert.equal(receivedBodies[0].reasoning_effort, undefined);
  assert.equal(receivedBodies[0].max_tokens, 64);

  // 3c. 业务链贯通验证（writer / step2 / step3）
  rejectUnsupportedEffort = false;
  receivedBodies.length = 0;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-v209-re-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const userDirs = { cineframeDir: tmpDir };

  const bizCfg = normalizeConfig({
    llm: {
      profiles: [mockProfile],
      slots: { writer: 'mock_p', step1: 'mock_p', step2: 'mock_p', step3: 'mock_p' },
      slotReasoningEffort: { writer: 'low', step1: 'low', step2: 'inherit', step3: 'none' },
    },
  });

  await runWorldbookWriter({
    mode: 'full_skeleton',
    cardSlug: 're_card',
    cardName: '思考测试卡',
    description: '银发少女白露',
    reasoningEffort: 'medium',
  }, userDirs, bizCfg);
  assert.equal(receivedBodies[0].reasoning_effort, 'medium', 'writer 应优先使用请求级 reasoningEffort 覆盖');

  await runStep2Storyboard({
    input: { messageText: '她站在窗边望向雨夜。' },
    cfg: bizCfg,
    profile: mockProfile,
  });
  assert.equal(receivedBodies[1].reasoning_effort, 'high', 'step2 槽位为 inherit 时应继承档案 high');

  await runStep3Expand({
    storyboard: {
      frames: [{
        frame_id: 'f1',
        title: '测试镜头',
        rating: 'S',
        size: '832x1216',
        subjects: [{ name: '白露', gender: 'female' }],
      }],
    },
    cfg: bizCfg,
    profile: mockProfile,
  });
  assert.equal(receivedBodies[2].reasoning_effort, 'none', 'step3 槽位为 none 时应覆盖档案 high');
});

function createMiniDomHarness() {
  function splitSelectors(sel) {
    const out = [];
    let cur = '';
    let bracket = 0;
    let paren = 0;
    for (let i = 0; i < sel.length; i += 1) {
      const ch = sel[i];
      if (ch === '[') bracket += 1;
      else if (ch === ']' && bracket > 0) bracket -= 1;
      else if (ch === '(') paren += 1;
      else if (ch === ')' && paren > 0) paren -= 1;
      if (ch === ',' && bracket === 0 && paren === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  function matchSimpleToken(el, token) {
    if (!el || el.nodeType !== 1) return false;
    let rest = token.trim();
    if (!rest) return false;
    if (rest.startsWith(':scope')) {
      rest = rest.slice(':scope'.length).trim();
      if (!rest) return true;
    }

    const attrMatches = [];
    rest = rest.replace(/\[([^\]]+)\]/g, (_, inner) => {
      attrMatches.push(inner);
      return '';
    });

    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      const wantTag = tagMatch[0].toUpperCase();
      if (el.tagName !== wantTag) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    const idMatches = [...rest.matchAll(/#([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    for (const id of idMatches) {
      if (el.id !== id) return false;
    }

    const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    for (const cls of clsMatches) {
      if (!el.classList.contains(cls)) return false;
    }

    for (const expr of attrMatches) {
      const opMatch = expr.match(/^([a-zA-Z0-9_-]+)\s*(\^=|\*=|=)\s*["']?([^"']*)["']?$/);
      if (opMatch) {
        const [, attr, op, val] = opMatch;
        const actual = el.getAttribute(attr);
        if (actual == null) return false;
        if (op === '=' && actual !== val) return false;
        if (op === '^=' && !actual.startsWith(val)) return false;
        if (op === '*=' && !actual.includes(val)) return false;
      } else if (el.getAttribute(expr.trim()) == null) {
        return false;
      }
    }
    return true;
  }

  function matchSingleSelector(el, selector) {
    const clean = selector.trim().replace(/^:scope\s+/, '');
    const parts = clean.split(/\s+/).filter(Boolean);
    if (!parts.length) return false;
    if (!matchSimpleToken(el, parts[parts.length - 1])) return false;
    let cursor = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cursor && !matchSimpleToken(cursor, parts[i])) {
        cursor = cursor.parentElement;
      }
      if (!cursor) return false;
      cursor = cursor.parentElement;
    }
    return true;
  }

  const stats = {
    appendCalls: 0,
    insertBeforeCalls: 0,
    moveBeforeCalls: 0,
    removeCalls: 0,
    shadowInnerHtmlWrites: 0,
  };

  class MiniElement {
    constructor(tagName, ownerDoc) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = ownerDoc;
      this.children = [];
      this.parentElement = null;
      this._attrs = new Map();
      this._textContent = '';
      this._innerHTML = '';
      this.shadowRoot = null;
      this.hidden = false;
      this.disabled = false;
      this.title = '';
      this._listeners = new Map();
      const styleMap = new Map();
      this.style = new Proxy({
        setProperty(k, v) { styleMap.set(String(k), String(v)); },
        getPropertyValue(k) { return styleMap.get(String(k)) || ''; },
      }, {
        get(target, prop) {
          if (prop in target) return target[prop];
          return styleMap.get(String(prop)) || '';
        },
        set(_, prop, val) {
          styleMap.set(String(prop), String(val));
          return true;
        },
      });
      const self = this;
      this.dataset = new Proxy({}, {
        get(_, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          return self.getAttribute(attr) ?? undefined;
        },
        set(_, prop, val) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          self.setAttribute(attr, String(val));
          return true;
        },
      });
      this.classList = {
        add: (...cls) => {
          const cur = new Set(String(self.className || '').split(/\s+/).filter(Boolean));
          cls.forEach((c) => c && cur.add(c));
          self.className = Array.from(cur).join(' ');
        },
        remove: (...cls) => {
          const rm = new Set(cls);
          self.className = String(self.className || '').split(/\s+/).filter((c) => c && !rm.has(c)).join(' ');
        },
        contains: (cls) => String(self.className || '').split(/\s+/).includes(cls),
        toggle: (cls, force) => {
          const has = self.classList.contains(cls);
          const next = force !== undefined ? Boolean(force) : !has;
          if (next) self.classList.add(cls);
          else self.classList.remove(cls);
          return next;
        },
      };
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(v) { this.setAttribute('id', String(v || '')); }
    get className() { return this.getAttribute('class') || ''; }
    set className(v) { this.setAttribute('class', String(v || '')); }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentElement.children.length ? this.parentElement.children[idx + 1] : null;
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join(' ');
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v ?? '');
      if (this._isShadowMount) stats.shadowInnerHtmlWrites += 1;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 36, height: 36, right: 36, bottom: 36 };
    }
    replaceChildren(...nodes) {
      for (const ch of [...this.children]) this._detach(ch);
      this._textContent = '';
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
      }
    }
    setAttribute(k, v) { this._attrs.set(String(k), String(v)); }
    getAttribute(k) { return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null; }
    removeAttribute(k) { this._attrs.delete(String(k)); }
    addEventListener(type, fn) {
      const arr = this._listeners.get(type) || [];
      arr.push(fn);
      this._listeners.set(type, arr);
    }
    _detach(node) {
      if (node.parentElement) {
        const idx = node.parentElement.children.indexOf(node);
        if (idx >= 0) node.parentElement.children.splice(idx, 1);
      }
      node.parentElement = null;
    }
    appendChild(node) {
      stats.appendCalls += 1;
      this._detach(node);
      this.children.push(node);
      node.parentElement = this;
      return node;
    }
    insertBefore(node, refNode) {
      stats.insertBeforeCalls += 1;
      if (!refNode) return this.appendChild(node);
      this._detach(node);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(node);
      this.children.splice(idx, 0, node);
      node.parentElement = this;
      return node;
    }
    moveBefore(node, refNode) {
      stats.moveBeforeCalls += 1;
      if (node.parentElement === this) {
        const curIdx = this.children.indexOf(node);
        if (curIdx >= 0) this.children.splice(curIdx, 1);
        if (!refNode) {
          this.children.push(node);
        } else {
          const refIdx = this.children.indexOf(refNode);
          if (refIdx < 0) this.children.push(node);
          else this.children.splice(refIdx, 0, node);
        }
        return node;
      }
      return this.insertBefore(node, refNode);
    }
    after(node) {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      const next = this.parentElement.children[idx + 1] || null;
      this.parentElement.insertBefore(node, next);
    }
    remove() {
      stats.removeCalls += 1;
      this._detach(this);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    compareDocumentPosition(other) {
      if (!other || other === this) return 0;
      if (this.parentElement && other.parentElement === this.parentElement) {
        const a = this.parentElement.children.indexOf(this);
        const b = this.parentElement.children.indexOf(other);
        if (a >= 0 && b >= 0) return b > a ? 4 : 2;
      }
      return 0;
    }
    matches(selectorList) {
      return splitSelectors(selectorList).some((s) => matchSingleSelector(this, s));
    }
    closest(selectorList) {
      let cur = this;
      while (cur) {
        if (cur.matches(selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selectorList) {
      const sels = splitSelectors(selectorList);
      const res = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (sels.some((s) => matchSingleSelector(ch, s))) res.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return res;
    }
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
    attachShadow() {
      const root = new MiniElement('shadow-root', this.ownerDocument);
      const origAppend = root.appendChild.bind(root);
      root.appendChild = (ch) => {
        if (ch.className === 'cf-card-mount') ch._isShadowMount = true;
        return origAppend(ch);
      };
      this.shadowRoot = root;
      return root;
    }
  }

  const doc = {
    body: null,
    documentElement: null,
    readyState: 'complete',
    visibilityState: 'visible',
    _listeners: new Map(),
    createElement: (tag) => new MiniElement(tag, doc),
    getElementById: (id) => doc.documentElement.querySelector(`#${id}`),
    querySelector: (sel) => doc.documentElement.querySelector(sel),
    querySelectorAll: (sel) => doc.documentElement.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      const arr = doc._listeners.get(type) || [];
      arr.push(fn);
      doc._listeners.set(type, arr);
    },
  };
  doc.documentElement = new MiniElement('html', doc);
  doc.body = new MiniElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  return { doc, stats };
}

test('v2.0.10 回归：Bug A 尾部前端状态栏防吃掉、锚点排除与幂等 Reconcile', async (t) => {
  const { doc, stats } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWindow = globalThis.window;
  const prevElProto = globalThis.Element;
  globalThis.document = doc;
  globalThis.window = {
    matchMedia: () => ({ matches: true }),
    SillyTavern: null,
  };
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWindow;
    globalThis.Element = prevElProto;
  });

  const floorMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/floor-card-ui.js')).href);

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extPanelContainer = doc.createElement('div');
  extPanelContainer.id = 'extensions_settings2';
  doc.body.appendChild(extPanelContainer);

  const mesEl = doc.createElement('div');
  mesEl.className = 'mes';
  mesEl.setAttribute('mesid', '0');
  const mesBtns = doc.createElement('div');
  mesBtns.className = 'mes_buttons';
  mesEl.appendChild(mesBtns);

  const mesTextEl = doc.createElement('div');
  mesTextEl.className = 'mes_text';
  mesEl.appendChild(mesTextEl);
  chatEl.appendChild(mesEl);

  const p1 = doc.createElement('p');
  p1.textContent = '夜风吹过梧桐树梢，院里的路灯亮起暖黄光晕。';
  const p2 = doc.createElement('p');
  p2.textContent = '她站在门廊下轻声问了一句，夜里回不回来睡？';
  const thRender = doc.createElement('div');
  thRender.className = 'TH-render';
  const thBtn = doc.createElement('div');
  thBtn.className = 'TH-collapse-code-block-button';
  thBtn.textContent = '显示前端代码块';
  const lwbWrap = doc.createElement('div');
  lwbWrap.className = 'xiaobaix-iframe-wrapper';
  const lwbIframe = doc.createElement('iframe');
  lwbIframe.className = 'xiaobaix-iframe';
  lwbWrap.appendChild(lwbIframe);
  const preEl = doc.createElement('pre');
  const codeEl = doc.createElement('code');
  codeEl.textContent = 'console.log(1)';
  preEl.appendChild(codeEl);
  const thIframe = doc.createElement('iframe');
  thIframe.id = 'TH-message--0--0';
  thRender.appendChild(thBtn);
  thRender.appendChild(lwbWrap);
  thRender.appendChild(preEl);
  thRender.appendChild(thIframe);

  mesTextEl.appendChild(p1);
  mesTextEl.appendChild(p2);
  mesTextEl.appendChild(thRender);

  // 1. ANCHOR_EXCLUDE_SELECTOR 排除 .TH-render / .TH-collapse-code-block-button / .xiaobaix-iframe-wrapper
  assert.equal(thBtn.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), true);
  assert.equal(lwbWrap.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), true);
  assert.equal(thIframe.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), true);
  assert.equal(
    floorMod.findAnchorTarget(mesTextEl, '显示前端代码块', ''),
    null,
    '不得将 .TH-collapse-code-block-button 误判为正文锚点',
  );
  assert.equal(
    floorMod.findTrailingFrontendBoundary(mesTextEl),
    thRender,
    '应准确识别尾部连续前端容器边界 .TH-render',
  );

  // 2. bottom 与锚点兜底必须插入在 .TH-render 之前，绝不落入内部或后方
  const chatData = [{
    swipe_id: 0,
    mes: '...',
    extra: {
      cineframe: {
        swipes: {
          0: {
            slots: [{
              slotGroupId: 'slot_main',
              anchorText: '找不到的锚点段落',
              activeVersionId: 'v1',
              versions: [{
                id: 'v1',
                imageId: 'cf_a1',
                imageUrl: '/user/images/cineframe/card/cf_a1.png',
                engine: 'nai',
                seed: 12345,
                storyboard: {},
              }],
            }],
          },
        },
      },
    },
  }];
  const stateStub = {
    activeJobs: new Map([
      ['local_job_1', {
        jobId: 'local_job_1',
        mesId: 0,
        swipeId: 0,
        slotGroupId: 'slot_next',
        status: 'running',
        step: 4,
        message: '生图中...',
      }],
    ]),
    inlineErrors: new Map(),
    dirtyHosts: new Set(),
  };
  globalThis.window.SillyTavern = { getContext: () => ({ chat: chatData }) };

  const mgr = floorMod.createFloorCardManager({
    getState: () => stateStub,
    getPrefs: () => ({ insertPosition: 'bottom', themeMode: 'dark' }),
    getActiveEngine: () => 'nai',
    showToast: () => {},
  });

  mgr.reconcileAllMessages();
  const kids1 = mesTextEl.children;
  const thIdx1 = kids1.indexOf(thRender);
  const slotHost = mesTextEl.querySelector('.cf-illust-host[data-cf-slot-id="slot_main"]');
  const jobHost = mesTextEl.querySelector('.cf-illust-host[data-cf-kind="job"]');
  const errHost = mesTextEl.querySelector('.cf-illust-host[data-cf-kind="err"]');
  assert.ok(slotHost, '应挂载已完成出图的插槽卡');
  assert.equal(jobHost, null, 'v2.1.2 生图运行期间 .mes_text 内不得挂载 job 骨架卡（零占坑）');
  assert.equal(errHost, null, 'v2.1.2 .mes_text 内不得挂载 err 报错卡（零占坑）');
  assert.ok(kids1.indexOf(slotHost) < thIdx1, '插槽卡必须位于 .TH-render 之前');
  assert.equal(thRender.querySelector('.cf-illust-host'), null, '不得插入到 .TH-render 内部');

  // 3. 幂等 Reconcile：未变更时零拆卸、零重渲染
  const rendersBefore = stats.shadowInnerHtmlWrites;
  const removesBefore = stats.removeCalls;
  mgr.reconcileAllMessages();
  assert.equal(mesTextEl.querySelector('.cf-illust-host[data-cf-kind="slot"]'), slotHost, '已有插槽节点应原地保留');
  assert.equal(stats.shadowInnerHtmlWrites, rendersBefore, '未变化时不应重写 shadow innerHTML');
  assert.equal(stats.removeCalls, removesBefore, '未变化时不应拆卸 DOM 节点');

  // 4. 若插槽卡因异步竞态落到 .TH-render 后方，下次 reconcile 自动 moveBefore 挪到前端容器之前且不动 .TH-render
  mesTextEl.appendChild(slotHost);
  assert.ok(mesTextEl.children.indexOf(slotHost) > mesTextEl.children.indexOf(thRender));
  const moveBeforePrev = stats.moveBeforeCalls;
  mgr.reconcileAllMessages();
  assert.ok(mesTextEl.children.indexOf(slotHost) < mesTextEl.children.indexOf(thRender), '错位插槽卡应被挪回 .TH-render 之前');
  assert.ok(stats.moveBeforeCalls > moveBeforePrev, '优先使用 moveBefore 原地移位');
  assert.equal(thRender.parentElement, mesTextEl, '.TH-render 自身始终完好留在原父节点');

  // 5. 报错态也不在 .mes_text 内注入任何节点
  stateStub.activeJobs.clear();
  stateStub.inlineErrors.set('0:0:main', { key: '0:0:main', mesId: 0, swipeId: 0, message: '测试错误' });
  mgr.reconcileAllMessages();
  assert.equal(mesTextEl.querySelectorAll('.cf-illust-host[data-cf-kind="err"]').length, 0, '报错期间 .mes_text 内 err 节点数量必须为 0');
  assert.equal(mesTextEl.querySelectorAll('.cf-illust-host').length, 1, '仅有 1 个已完成 slot 卡，零占坑');
});

test('v2.0.10 回归：Bug B 轮询瞬断容错禁误取消、多图单次保存、UID 写回与孤儿任务补挂载防诈尸', async (t) => {
  // A. 服务端 /jobs 与 /jobs/:id/ack 路由契约与 completed 缓存上限
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-v2010-jobs-'));
  t.after(() => fsp.rm(tmpRoot, { recursive: true, force: true }));
  const express = require('../server-plugin/core/orchestrator');
  const userDirs = { userRoot: tmpRoot, cineframeDir: path.join(tmpRoot, 'cineframe'), imagesBaseDir: path.join(tmpRoot, 'images') };
  const startedJob = express.startJob({
    chatId: 'chat_recover_test',
    mesId: 0,
    swipeId: 0,
    targetUid: 'cfuid_srv_0',
    slotGroupId: 'slot_main',
    insertPosition: 'bottom',
    startStep: 1,
    stopAfterStep: 1,
    cardName: '测试卡',
    messageText: '窗外微雨。',
  }, userDirs);
  assert.equal(startedJob.targetUid, 'cfuid_srv_0');
  assert.equal(startedJob.slotGroupId, 'slot_main');
  assert.equal(startedJob.insertPosition, 'bottom');

  const srvJobDone = await express.waitForJob(startedJob.id);
  assert.equal(srvJobDone.status, 'completed');
  const listed = express.listJobs({ ownerKey: tmpRoot, chatId: 'chat_recover_test', unackedOnly: true });
  assert.equal(listed.some((j) => j.id === startedJob.id), true);

  const acked = express.ackJob(startedJob.id, tmpRoot);
  assert.ok(acked?.ackedAt, 'ackJob 应写入 ackedAt');
  const listedAfterAck = express.listJobs({ ownerKey: tmpRoot, chatId: 'chat_recover_test', unackedOnly: true });
  assert.equal(listedAfterAck.some((j) => j.id === startedJob.id), false, '已 ack 任务不应出现在 unacked=true 列表');

  // B. 客户端 index.js 轮询瞬断容错、批量写入与补挂载闭环
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const prevRAF = globalThis.requestAnimationFrame;

  let curChatId = 'chat_normalized_after_save';
  let saveChatCalls = 0;
  const chatMessages = [{
    mes: '正文内容足够长，测试补挂载与轮询恢复逻辑。',
    swipe_id: 0,
    extra: {
      cineframe: {
        __uid: 'cfuid_floor_0',
        swipes: { 0: { slots: [] } },
      },
    },
  }];

  const fetchCalls = [];
  let fetchHandler = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });

  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' }),
      saveChat: async () => { saveChatCalls += 1; },
      extensionSettings: {},
    }),
  };
  globalThis.document = doc;
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: true }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: stObj,
  };
  globalThis.SillyTavern = stObj;
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url: String(url), method: String(opts?.method || 'GET').toUpperCase() });
    return fetchHandler(String(url), opts);
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const fastMs = ms >= 500 && ms <= 10500 ? 1 : ms;
    return prevSetTimeout(fn, fastMs, ...args);
  };
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  t.after(async () => {
    await new Promise((r) => prevSetTimeout(r, 20));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.requestAnimationFrame = prevRAF;
  });

  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);

  // B1: 轮询连续 4 次瞬断错误后恢复成功，绝不发送 /cancel
  fetchCalls.length = 0;
  let pollAttempt = 0;
  const ctrl1 = new AbortController();
  idxMod.state.activeJobs.set('lj_retry_ok', {
    jobId: 'lj_retry_ok',
    mesId: 0,
    swipeId: 0,
    status: 'running',
    cancelled: false,
    signal: ctrl1.signal,
  });
  fetchHandler = async (url) => {
    if (url.includes('/jobs/sj_retry_ok') && !url.includes('/cancel')) {
      pollAttempt += 1;
      if (pollAttempt <= 2) throw new TypeError('Failed to fetch');
      if (pollAttempt === 3) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      if (pollAttempt === 4) {
        return new Response(JSON.stringify({ ok: false, error: 'Bad Gateway' }), { status: 502, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        ok: true,
        job: { id: 'sj_retry_ok', status: 'completed', step: 4, images: [{ imageId: 'cf_rec_1', url: '/user/images/cineframe/c/cf_rec_1.png' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const pollRes = await idxMod.waitForServerJobCompletion('sj_retry_ok', 'lj_retry_ok');
  assert.equal(pollRes.status, 'completed');
  assert.equal(pollAttempt, 5);
  assert.equal(fetchCalls.some((c) => c.url.includes('/cancel')), false, '瞬断恢复期间绝不能误发 /cancel');
  idxMod.state.activeJobs.delete('lj_retry_ok');
  idxMod.state.serverJobMap.delete('sj_retry_ok');

  // B2: 连续 13 次网络错误耗尽重试次数时，依然绝不误发 /cancel
  fetchCalls.length = 0;
  const ctrl2 = new AbortController();
  idxMod.state.activeJobs.set('lj_retry_exhaust', {
    jobId: 'lj_retry_exhaust',
    mesId: 0,
    swipeId: 0,
    status: 'running',
    cancelled: false,
    signal: ctrl2.signal,
  });
  fetchHandler = async () => { throw new TypeError('NetworkError'); };
  await assert.rejects(() => idxMod.waitForServerJobCompletion('sj_retry_exhaust', 'lj_retry_exhaust'));
  assert.equal(fetchCalls.some((c) => c.url.includes('/cancel')), false, '普通网络重试耗尽也不得误杀服务端任务');
  idxMod.state.activeJobs.delete('lj_retry_exhaust');
  idxMod.state.serverJobMap.delete('sj_retry_exhaust');

  // B3: 多图一次 upsertResultsIntoMessage 仅触发 1 次 saveChat，且 targetUid 命中时允许写回
  saveChatCalls = 0;
  const batchRes = idxMod.upsertResultsIntoMessage({
    mesId: 99, // 故意给错索引，验证 targetUid 优先精确命中
    targetUid: 'cfuid_floor_0',
    expectedChatId: 'chat_raw_unsaved',
    swipeId: 0,
    slotGroupId: 'slot_main',
    ackJobId: 'sj_batch_1',
    items: [
      { frame: { imageId: 'cf_b1', cardSlug: 'c', url: '/user/images/cineframe/c/cf_b1.png' }, anchorQuote: '段一' },
      { frame: { imageId: 'cf_b2', cardSlug: 'c', url: '/user/images/cineframe/c/cf_b2.png' }, anchorQuote: '段二' },
    ],
  });
  await batchRes.savePromise;
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.writtenCount, 2);
  assert.equal(saveChatCalls, 1, '一次任务产出两张图仅应触发 1 次 saveChat');
  assert.equal(chatMessages[0].extra.cineframe.swipes['0'].slots.length, 2);
  assert.equal(idxMod.hasAckedJobId(chatMessages[0], 'sj_batch_1'), true);

  // 未命中 targetUid 且 chatId 不同时拒绝误写
  const crossChatRes = idxMod.upsertResultsIntoMessage({
    mesId: 0,
    targetUid: 'cfuid_nonexistent',
    expectedChatId: 'other_chat_id',
    swipeId: 0,
    items: [{ frame: { imageId: 'cf_x', url: '/user/images/cineframe/c/cf_x.png' } }],
  });
  assert.equal(crossChatRes.ok, false);

  // B4: 孤儿已完成任务自动补挂载 + /ack + 用户删图后不诈尸
  fetchCalls.length = 0;
  saveChatCalls = 0;
  const orphanJobPayload = {
    id: 'sj_orphan_1',
    chatId: 'chat_raw_before_norm',
    targetUid: 'cfuid_floor_0',
    mesId: 0,
    swipeId: 0,
    slotGroupId: '',
    status: 'completed',
    ackedAt: '',
    images: [
      { imageId: 'cf_orphan_img', cardSlug: 'c', url: '/user/images/cineframe/c/cf_orphan_img.png' },
    ],
    storyboard: { frames: [{ frame_id: 'f1', anchor_quote: '正文内容' }] },
  };
  fetchHandler = async (url) => {
    if (url.startsWith('/api/plugins/cineframe/jobs?')) {
      return new Response(JSON.stringify({ ok: true, jobs: [orphanJobPayload] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/jobs/sj_orphan_1/ack')) {
      orphanJobPayload.ackedAt = new Date().toISOString();
      return new Response(JSON.stringify({ ok: true, jobId: 'sj_orphan_1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const rec1 = await idxMod.recoverCompletedJobsForChat({ reason: 'test_recover' });
  assert.equal(rec1.recoveredCount, 1);
  assert.equal(saveChatCalls, 1);
  assert.equal(idxMod.hasImageInSwipeBucket(chatMessages[0], 0, 'cf_orphan_img'), true);
  assert.equal(fetchCalls.some((c) => c.url.includes('/jobs/sj_orphan_1/ack') && c.method === 'POST'), true);

  // 模拟用户手动删除 cf_orphan_img，且服务端暂未持久化 ackedAt，再触发补挂载不得复活已删除插图
  chatMessages[0].extra.cineframe.swipes['0'].slots = chatMessages[0].extra.cineframe.swipes['0'].slots.filter(
    (s) => !s.versions.some((v) => v.imageId === 'cf_orphan_img'),
  );
  orphanJobPayload.ackedAt = '';
  const rec2 = await idxMod.recoverCompletedJobsForChat({ reason: 'test_no_zombie' });
  assert.equal(rec2.recoveredCount, 0);
  assert.equal(idxMod.hasImageInSwipeBucket(chatMessages[0], 0, 'cf_orphan_img'), false, '已消费且被用户删除的插图绝不能诈尸复活');
});

test('v2.0.11 回归：body.xiaobaix-active 祖先边界隔离、正文美化容器豁免、多图锚点稳定挂载、异步 TH-render 避让与 MVU 解析写盘礼貌等待', async (t) => {
  const { doc, stats } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevSetTimeout = globalThis.setTimeout;
  const prevRAF = globalThis.requestAnimationFrame;

  // 1. 宿主 body 挂载 xiaobaix-active / phone-mode / status-bar-on（实机小白X环境）
  doc.body.className = 'xiaobaix-active phone-mode status-bar-on';
  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };

  let curChatId = 'chat_v2011_test';
  let saveChatCalls = 0;
  let mvuAnalyzing = false;
  const chatData = [];
  chatData[39] = {
    swipe_id: 0,
    mes: '...',
    extra: {
      cineframe: {
        __uid: 'cfuid_v2011_39',
        swipes: {
          0: {
            slots: [
              {
                slotGroupId: 'slot_1',
                anchorText: '窗外的细雨敲打着玻璃窗沿',
                activeVersionId: 'v1',
                versions: [{ id: 'v1', imageId: 'cf_p1', imageUrl: '/user/images/cineframe/c/cf_p1.png', engine: 'nai', seed: 101, storyboard: {} }],
              },
              {
                slotGroupId: 'slot_2',
                anchorText: '她把热牛奶轻轻放在木桌中央',
                activeVersionId: 'v2',
                versions: [{ id: 'v2', imageId: 'cf_p2', imageUrl: '/user/images/cineframe/c/cf_p2.png', engine: 'nai', seed: 102, storyboard: {} }],
              },
              {
                slotGroupId: 'slot_fallback',
                anchorText: '',
                activeVersionId: 'v3',
                versions: [{ id: 'v3', imageId: 'cf_fb', imageUrl: '/user/images/cineframe/c/cf_fb.png', engine: 'nai', seed: 103, storyboard: {} }],
              },
            ],
          },
        },
      },
    },
  };

  const stObj = {
    getContext: () => ({
      chat: chatData,
      chatId: curChatId,
      getCurrentChatId: () => curChatId,
      saveChat: async () => { saveChatCalls += 1; },
      extensionSettings: {},
    }),
  };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: true }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: stObj,
    Mvu: { isDuringExtraAnalysis: () => mvuAnalyzing },
  };
  globalThis.SillyTavern = stObj;
  globalThis.setTimeout = (fn, ms, ...args) => prevSetTimeout(fn, ms >= 200 && ms <= 10500 ? 5 : ms, ...args);
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  t.after(async () => {
    await new Promise((r) => prevSetTimeout(r, 20));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.Element = prevElProto;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.requestAnimationFrame = prevRAF;
  });

  const floorMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/floor-card-ui.js')).href);
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extPanelContainer = doc.createElement('div');
  extPanelContainer.id = 'extensions_settings2';
  doc.body.appendChild(extPanelContainer);

  const mesEl = doc.createElement('div');
  mesEl.className = 'mes';
  mesEl.setAttribute('mesid', '39');
  const mesBtns = doc.createElement('div');
  mesBtns.className = 'mes_buttons';
  mesEl.appendChild(mesBtns);

  const mesTextEl = doc.createElement('div');
  mesTextEl.className = 'mes_text';
  mesEl.appendChild(mesTextEl);
  chatEl.appendChild(mesEl);

  // 楼层内含普通段落、以及一个正文美化外框 <div class="story-panel">（>2段且>=200字，无iframe/pre）
  const p1 = doc.createElement('p');
  p1.textContent = '深夜的书房里只亮着一盏台灯，窗外的细雨敲打着玻璃窗沿，水痕沿着窗框缓缓滑落。';
  const storyPanel = doc.createElement('div');
  storyPanel.className = 'story-panel';
  const sp1 = doc.createElement('p');
  sp1.textContent = '她穿着宽松的米色针织开衫走进屋内，发梢还带着些许潮气，指尖微微收紧衣袖，在灯光下显出安静而柔和的轮廓，整间屋子只听得见壁炉火苗噼啪轻响与雨滴拍打檐角的回音。';
  const sp2 = doc.createElement('p');
  sp2.textContent = '随后她走近书桌旁停下脚步，低头看了看摊开的笔记本与尚未合上的钢笔，神色略微缓和下来，她把热牛奶轻轻放在木桌中央，瓷杯底与桌面相触发出清脆的一声轻响。';
  const sp3 = doc.createElement('p');
  sp3.textContent = '杯口升起淡淡的白雾，在台灯暖黄色的光晕里慢慢散开，她拉过旁边的木椅坐下，没有急着开口说话，只是安静地等着你先把最后一行字写完。';
  storyPanel.appendChild(sp1);
  storyPanel.appendChild(sp2);
  storyPanel.appendChild(sp3);

  const statusWidget = doc.createElement('div');
  statusWidget.className = 'status-panel';
  const swP1 = doc.createElement('p');
  swP1.textContent = '好感度: 80';
  const swP2 = doc.createElement('p');
  swP2.textContent = '地点: 书房';
  statusWidget.appendChild(swP1);
  statusWidget.appendChild(swP2);

  mesTextEl.appendChild(p1);
  mesTextEl.appendChild(storyPanel);
  mesTextEl.appendChild(statusWidget);

  // 校验 ANCHOR_EXCLUDE_SELECTOR 不再包含过宽的 xiaobaix/TH- 通配，且正文美化容器不被误判为 UI 挂件
  assert.equal(doc.body.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), false);
  assert.equal(floorMod.isEmbeddedUiElement(storyPanel), false, '正文美化外框 story-panel（>2段且>=200字无iframe/pre）不应被排除');
  assert.equal(floorMod.isEmbeddedUiElement(statusWidget), true, '真正短小状态栏 status-panel 应被排除');
  assert.equal(floorMod.hasMatchingAncestorWithin(p1, mesTextEl, '[class*="xiaobaix"]'), false, '祖先检查不得越过 mesTextEl 爬到 body');

  const stateStub = { activeJobs: new Map(), inlineErrors: new Map(), dirtyHosts: new Set() };
  const mgr = floorMod.createFloorCardManager({
    getState: () => stateStub,
    getPrefs: () => ({ insertPosition: 'anchor', themeMode: 'dark' }),
    getActiveEngine: () => 'nai',
    showToast: () => {},
  });

  mgr.reconcileAllMessages();

  const host1 = mesTextEl.querySelector('.cf-illust-host[data-cf-slot-id="slot_1"]');
  const host2 = mesTextEl.querySelector('.cf-illust-host[data-cf-slot-id="slot_2"]');
  const hostFb = mesTextEl.querySelector('.cf-illust-host[data-cf-slot-id="slot_fallback"]');
  assert.ok(host1 && host2 && hostFb, '三张插槽图应全部挂载');
  assert.equal(host1.dataset.cfMountMode, 'anchor', 'host1 在 xiaobaix-active 下必须命中 p1 锚点');
  assert.equal(host1.parentElement, mesTextEl);
  assert.equal(p1.nextElementSibling, host1, 'host1 应紧跟在 p1 后方');
  assert.equal(host2.dataset.cfMountMode, 'anchor', 'host2 必须命中 story-panel 内的 sp2 锚点');
  assert.equal(host2.parentElement, storyPanel);
  assert.equal(sp2.nextElementSibling, host2, 'host2 应紧跟在 sp2 后方');
  assert.equal(hostFb.dataset.cfMountMode, 'fallback', '无锚点槽位走 fallback');
  assert.ok(mesTextEl.children.indexOf(hostFb) < mesTextEl.children.indexOf(statusWidget), 'fallback 图必须位于底部状态栏之前');

  // 2. 模拟 MVU 异步延迟追加 .TH-render 到末尾，再将错落到底后的 fallback 图纠偏到 .TH-render 之前，已锚定图零拆卸
  const thRender = doc.createElement('div');
  thRender.className = 'TH-render';
  const thIframe = doc.createElement('iframe');
  thIframe.id = 'TH-message--39--0';
  thRender.appendChild(thIframe);
  mesTextEl.appendChild(thRender);
  // 模拟竞态导致 fallback 图暂时落到了 .TH-render 后方
  mesTextEl.appendChild(hostFb);
  assert.ok(mesTextEl.children.indexOf(hostFb) > mesTextEl.children.indexOf(thRender));

  const removesBefore = stats.removeCalls;
  const writesBefore = stats.shadowInnerHtmlWrites;
  mgr.reconcileAllMessages();
  assert.ok(mesTextEl.children.indexOf(hostFb) < mesTextEl.children.indexOf(thRender), 'fallback 图应自动挪回 .TH-render 之前');
  assert.equal(p1.nextElementSibling, host1, '已锚定的 host1 保持原位');
  assert.equal(sp2.nextElementSibling, host2, '已锚定的 host2 保持原位');
  assert.equal(stats.removeCalls, removesBefore, '已锚定与已挂载节点零拆卸');
  assert.equal(stats.shadowInnerHtmlWrites, writesBefore, '零多余重绘');

  // 3. 同一段落同时命中 2 张图时，按槽位顺序稳定排列且重复 reconcile 零位置互抢
  chatData[39].extra.cineframe.swipes[0].slots.push({
    slotGroupId: 'slot_1b',
    anchorText: '窗外的细雨敲打着玻璃窗沿',
    activeVersionId: 'v1b',
    versions: [{ id: 'v1b', imageId: 'cf_p1b', imageUrl: '/user/images/cineframe/c/cf_p1b.png', engine: 'nai', seed: 104, storyboard: {} }],
  });
  mgr.reconcileAllMessages();
  const host1b = mesTextEl.querySelector('.cf-illust-host[data-cf-slot-id="slot_1b"]');
  assert.ok(host1b);
  assert.equal(host1b.dataset.cfMountMode, 'anchor');
  assert.equal(p1.nextElementSibling, host1);
  assert.equal(host1.nextElementSibling, host1b, '同锚点第二张图应稳定紧跟在第一张同锚点图之后');
  const insertBeforeSnap = stats.insertBeforeCalls;
  mgr.reconcileAllMessages();
  assert.equal(stats.insertBeforeCalls, insertBeforeSnap, '重复 reconcile 零 ping-pong 移动');

  // 4. MVU 额外模型解析期间，persistChatSafely 礼貌等待解析结束后再落盘 saveChat；若切档则中止
  saveChatCalls = 0;
  mvuAnalyzing = true;
  assert.equal(idxMod.isHostMvuExtraAnalysisRunning(), true);
  let saveDone = false;
  const saveP = idxMod.persistChatSafely(curChatId).then(() => { saveDone = true; });
  await new Promise((r) => prevSetTimeout(r, 15));
  assert.equal(saveDone, false, 'MVU 仍在额外模型解析时不得抢先 saveChat');
  assert.equal(saveChatCalls, 0);
  mvuAnalyzing = false;
  await saveP;
  assert.equal(saveDone, true);
  assert.equal(saveChatCalls, 1, 'MVU 解析完成后立即放行 saveChat');

  // 等待期间切换聊天档则直接中止，绝不写入新档
  saveChatCalls = 0;
  mvuAnalyzing = true;
  const saveMismatchP = idxMod.persistChatSafely('chat_v2011_test');
  await new Promise((r) => prevSetTimeout(r, 12));
  curChatId = 'chat_other_after_switch';
  mvuAnalyzing = false;
  await saveMismatchP;
  assert.equal(saveChatCalls, 0, '等待 MVU 期间切换聊天档必须中止错档 saveChat');
});

test('v2.1.2 免后端纯前端直装模式 (Standalone Mode) 端到端全链路测试', async (t) => {
  // 0. 顶层 GitHub 一键安装结构与版本一致校验
  const rootManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../manifest.json'), 'utf8'));
  const extManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../client-extension/manifest.json'), 'utf8'));
  const srvPkg = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../server-plugin/package.json'), 'utf8'));
  assert.equal(rootManifest.version, '2.1.4');
  assert.equal(extManifest.version, '2.1.4');
  assert.equal(srvPkg.version, '2.1.4');
  assert.equal(rootManifest.loading_order, 150);
  assert.equal(extManifest.loading_order, 150);
  assert.equal(rootManifest.js, 'index.js');
  assert.equal(rootManifest.css, 'style.css');
  assert.ok(fs.existsSync(path.resolve(__dirname, '../index.js')));
  assert.ok(fs.existsSync(path.resolve(__dirname, '../style.css')));
  assert.ok(fs.existsSync(path.resolve(__dirname, '../client-extension/vendor/cineframe-core.bundle.js')));

  // 1. 准备 Mock ST 原生存储与网络环境
  const stFilesStore = new Map(); // asciiFileName -> string
  const stImagesStore = new Map(); // "user/images/..." -> Buffer
  const apiAudit = {
    filesUpload: [],
    filesDelete: [],
    imagesUpload: [],
    imagesDelete: [],
    stChatGenerate: [],
    stChatStatus: [],
    stComfyGenerate: [],
    naiCalls: [],
  };

  const validPng = createValidPngBuffer(64, 96);
  const validNaiZip = buildDeflateZip('image_0.png', validPng);

  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  globalThis.window = {
    SillyTavern: {
      getContext: () => ({
        getRequestHeaders: () => ({
          'Content-Type': 'application/json',
          'X-CSRF-Token': 'test-csrf-token-v210',
        }),
      }),
    },
  };

  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    const method = String(init?.method || 'GET').toUpperCase();
    const hdrs = init?.headers || {};

    // 本地 file:// 静态资产（模拟浏览器同源静态资源 fetch）
    if (urlStr.startsWith('file://')) {
      const localFp = new URL(urlStr);
      const buf = await fsp.readFile(localFp);
      return new Response(buf, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }

    // 模拟未安装服务端插件：/api/plugins/cineframe/* 全部返回 404 HTML
    if (urlStr.startsWith('/api/plugins/cineframe/')) {
      return new Response('<html><body>404 Not Found</body></html>', {
        status: 404,
        headers: { 'Content-Type': 'text/html' },
      });
    }

    // ST 原生 /api/files/upload
    if (urlStr === '/api/files/upload' && method === 'POST') {
      assert.equal(hdrs['X-CSRF-Token'], 'test-csrf-token-v210', '必须携带 X-CSRF-Token');
      const body = JSON.parse(init.body);
      assert.match(body.name, /^[a-zA-Z0-9_\-.]+$/, `非法服务端文件名: ${body.name}`);
      assert.ok(!body.name.startsWith('.') && !body.name.includes('..'), `文件名禁止以点开头或含..: ${body.name}`);
      const decodedText = Buffer.from(body.data, 'base64').toString('utf8');
      stFilesStore.set(body.name, decodedText);
      apiAudit.filesUpload.push({ name: body.name, bytes: decodedText.length });
      return new Response(JSON.stringify({ path: `user/files/${body.name}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // ST 原生 GET /user/files/<name>
    if (urlStr.startsWith('/user/files/') && method === 'GET') {
      const name = urlStr.slice('/user/files/'.length).split('?')[0];
      if (!stFilesStore.has(name)) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(stFilesStore.get(name), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // ST 原生 POST /api/files/delete
    if (urlStr === '/api/files/delete' && method === 'POST') {
      const body = JSON.parse(init.body);
      const rel = String(body.path || '').replace(/^user\/files\//, '');
      stFilesStore.delete(rel);
      apiAudit.filesDelete.push(body.path);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    // ST 原生 POST /api/images/upload
    if (urlStr === '/api/images/upload' && method === 'POST') {
      assert.equal(hdrs['X-CSRF-Token'], 'test-csrf-token-v210');
      const body = JSON.parse(init.body);
      assert.ok(body.ch_name && !body.ch_name.includes('/') && !body.ch_name.includes('\\'), 'ch_name 必须是单层目录');
      const ext = body.format || 'png';
      const relPath = `user/images/${body.ch_name}/${body.filename}.${ext}`;
      stImagesStore.set(relPath, Buffer.from(body.image, 'base64'));
      apiAudit.imagesUpload.push({ relPath, bytes: stImagesStore.get(relPath).length });
      return new Response(JSON.stringify({ path: relPath }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // ST 原生 POST /api/images/delete
    if (urlStr === '/api/images/delete' && method === 'POST') {
      assert.equal(hdrs['X-CSRF-Token'], 'test-csrf-token-v210');
      const body = JSON.parse(init.body);
      stImagesStore.delete(body.path);
      apiAudit.imagesDelete.push(body.path);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    // 直连 LLM（模拟标准中转直连 + CORS 拦截站点）
    if (urlStr.startsWith('https://direct-llm.example/v1/chat/completions')) {
      const reqBody = JSON.parse(init.body);
      const lastUser = String(reqBody.messages?.[reqBody.messages.length - 1]?.content || '');
      let content = '{"ok":true}';
      if (lastUser.includes('角色描述')) {
        content = JSON.stringify({
          book_name: '白露绘幕书',
          world_entry: { title: '现代雨夜基调', content_step2: '现代都市雨夜咖啡馆', content_step3: '' },
          characters: [{
            name: '白露',
            gender: 'female',
            appearance_cn: '银长发、冰蓝色眼睛',
            dna_tags: 'silver hair, long hair, blue eyes',
            base_outfits: [{ label: '白色风衣', tags_en: 'white trench coat, black dress', rating: 'S' }],
          }],
        });
      } else if (lastUser.includes('Step 2 中文视听分镜单')) {
        content = JSON.stringify({
          frames: [{
            frame_id: 'f1',
            base_caption: '1girl, solo, upper body, standing by window, cafe, rain outside',
            characters: [{ name: '白露', gender: 'female', prompt: 'girl, silver hair, blue eyes, white trench coat', uc: '' }],
          }],
        });
      } else if (lastUser.includes('导演控制参数') || lastUser.includes('当前楼层最新正文')) {
        content = JSON.stringify({
          skipped: false,
          frames: [{
            frame_id: 'f1',
            title: '窗边回眸',
            anchor_quote: '她站在咖啡馆窗边望向雨夜',
            rating: 'S',
            size: '832x1216',
            camera: { shot: 'upper body', angle: 'eye level' },
            environment: { location: '咖啡馆窗边', lighting: '暖黄室内灯与冷雨夜对比' },
            subjects: [{ name: '白露', gender: 'female', position: 'center', wardrobe_plan: '白色风衣', explicit_locks: '站在窗边', micro_expression: '微垂眼眸' }],
          }],
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 模拟 CORS TypeError 的独立 LLM 与 Claude/Gemini/OpenCode/Zhipu 端点
    if (
      urlStr.startsWith('https://cors-llm.example/')
      || urlStr.startsWith('https://opencode.ai/')
      || urlStr.startsWith('https://open.bigmodel.cn/')
      || urlStr.startsWith('https://api.anthropic.com/')
      || urlStr.startsWith('https://generativelanguage.googleapis.com/')
    ) {
      throw new TypeError('Failed to fetch');
    }

    // ST 原生 /api/backends/chat-completions/status
    if (urlStr === '/api/backends/chat-completions/status' && method === 'POST') {
      const body = JSON.parse(init.body);
      apiAudit.stChatStatus.push(body);
      return new Response(JSON.stringify({
        data: [{ id: 'gpt-4.1-mini' }, { id: 'deepseek-chat' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // ST 原生 /api/backends/chat-completions/generate
    if (urlStr === '/api/backends/chat-completions/generate' && method === 'POST') {
      const body = JSON.parse(init.body);
      apiAudit.stChatGenerate.push(body);
      const customBody = body.custom_include_body ? JSON.parse(body.custom_include_body) : {};
      // 模拟 OpenCode 上游模型不支持 reasoning_effort 且 ST 代理吞掉详情仅返回泛化 "Bad Request"
      if (body.chat_completion_source === 'custom' && String(body.custom_url || '').includes('opencode.ai') && customBody.reasoning_effort !== undefined) {
        return new Response(JSON.stringify({
          error: { message: 'Bad Request' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const lastUser = String(body.messages?.[body.messages.length - 1]?.content || '');
      let content = 'OK';
      if (lastUser.includes('角色描述')) {
        content = JSON.stringify({
          book_name: 'CORS降级书',
          world_entry: { title: '现代基调', content_step2: '现代都市', content_step3: '' },
          characters: [{
            name: '白露',
            gender: 'female',
            appearance_cn: '银长发',
            dna_tags: 'silver hair, blue eyes',
            base_outfits: [{ label: '常服', tags_en: 'white coat', rating: 'S' }],
          }],
        });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // NAI 直连生成（返回真实 deflate-raw ZIP 包）
    if (urlStr.startsWith('https://image.novelai.net/ai/generate-image') && method === 'POST') {
      const reqBody = JSON.parse(init.body);
      apiAudit.naiCalls.push({ auth: hdrs.Authorization || hdrs.authorization, model: reqBody.model });
      return new Response(validNaiZip, {
        status: 200,
        headers: { 'Content-Type': 'application/x-zip-compressed' },
      });
    }

    // ComfyUI 直连模拟浏览器 CORS 拦截
    if (urlStr.startsWith('http://127.0.0.1:8188/')) {
      throw new TypeError('Failed to fetch');
    }

    // ST 原生 ComfyUI 代理端点
    if (urlStr === '/api/sd/comfy/ping' && method === 'POST') {
      return new Response('OK', { status: 200 });
    }
    if (urlStr === '/api/sd/comfy/models' && method === 'POST') {
      // 模拟缺 UNETLoader 时报 500，验证不阻断探活
      return new Response('UNETLoader not found', { status: 500 });
    }
    if (urlStr === '/api/sd/comfy/samplers' && method === 'POST') {
      return new Response(JSON.stringify(['euler_ancestral', 'dpmpp_2m']), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr === '/api/sd/comfy/schedulers' && method === 'POST') {
      return new Response(JSON.stringify(['normal', 'karras']), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr === '/api/sd/comfy/generate' && method === 'POST') {
      const body = JSON.parse(init.body);
      apiAudit.stComfyGenerate.push(body);
      return new Response(JSON.stringify({
        format: 'png',
        data: validPng.toString('base64'),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    throw new Error(`Unexpected mockFetch call: ${method} ${urlStr}`);
  };

  globalThis.fetch = mockFetch;
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  sharedMod.resetRuntimeModeForTests();

  t.after(() => {
    globalThis.fetch = prevFetch;
    globalThis.window = prevWindow;
    sharedMod.resetRuntimeModeForTests();
  });

  // ① 自动探测切换 standalone 模式并成功 bootstrap（1474 条词库 + 6 大分册知识书）
  const boot = await sharedMod.apiFetch('/bootstrap');
  assert.equal(boot.ok, true);
  assert.equal(boot.mode, 'standalone');
  assert.equal(sharedMod.getRuntimeMode(), 'standalone');
  assert.equal(boot.vaultStats.totalCount, 1474, '纯前端直装模式必须完整加载 1474 条结构化词库');
  assert.equal(boot.writerKnowledgeModules.length, 6, '必须加载 6 大分册绘图转译知识书');
  assert.ok(boot.chains.length >= 1);

  // ② 保存配置、密钥脱敏回读合并与 /api/files/upload ASCII 合规校验
  const savedCfgRes = await sharedMod.apiFetch('/config', {
    method: 'POST',
    body: {
      activeEngine: 'nai',
      nai: { apiKey: 'pst-standalone-secret-9988', model: 'nai-diffusion-5-full' },
      llm: {
        profiles: [{
          id: 'direct_llm',
          name: '直连测试模型',
          providerId: 'openai_compat',
          protocol: 'openai',
          baseUrl: 'https://direct-llm.example/v1',
          apiKey: 'sk-direct-secret-1122',
          model: 'gpt-4.1-mini',
        }],
        slots: { writer: 'direct_llm', step1: 'direct_llm', step2: 'direct_llm', step3: 'direct_llm' },
      },
    },
  });
  assert.equal(savedCfgRes.ok, true);
  assert.ok(savedCfgRes.config.nai.apiKey.startsWith(MASK_PREFIX), '保存后返回给前端的配置必须脱敏');
  assert.ok(stFilesStore.has('cineframe_config_v1.json'), '配置必须已落盘到 ST /api/files/upload');
  const persistedCfgRaw = JSON.parse(stFilesStore.get('cineframe_config_v1.json'));
  assert.equal(persistedCfgRaw.nai.apiKey, 'pst-standalone-secret-9988', '持久化 JSON 应保留真实密钥供跨设备恢复');

  // 验证脱敏回传合并（前端仅改 model 不传 apiKey 时，真实密钥不被破坏）
  const remergedRes = await sharedMod.apiFetch('/config', {
    method: 'POST',
    body: { nai: { apiKey: savedCfgRes.config.nai.apiKey, model: 'nai-diffusion-4-5-full' } },
  });
  assert.equal(JSON.parse(stFilesStore.get('cineframe_config_v1.json')).nai.apiKey, 'pst-standalone-secret-9988');
  assert.equal(remergedRes.config.nai.model, 'nai-diffusion-4-5-full');
  // 恢复 V5 模型用于后续生图
  await sharedMod.apiFetch('/config', { method: 'POST', body: { nai: { model: 'nai-diffusion-5-full' } } });

  // ③ 世界书新建、AI 写书（6 大分册知识书）、蓝绿灯激活与导入导出
  const writerRes = await sharedMod.apiFetch('/worldbooks/writer/run', {
    method: 'POST',
    body: {
      mode: 'full_skeleton',
      cardSlug: '白露_card',
      cardName: '白露',
      description: '银长发冰蓝眸的少女',
    },
  });
  assert.equal(writerRes.ok, true);
  assert.ok(writerRes.worldbook?.id);
  assert.ok(stFilesStore.has('cineframe_wb_index_v1.json'), '世界书索引必须持久化到 ST /user/files');

  const resolvedWb = await sharedMod.apiFetch('/worldbooks/resolve?cardSlug=%E7%99%BD%E9%9C%B2_card&cardName=%E7%99%BD%E9%9C%B2');
  assert.equal(resolvedWb.ok, true);
  assert.equal(resolvedWb.primaryBook?.id, writerRes.worldbook.id);

  const importedWbRes = await sharedMod.apiFetch('/worldbooks/import', {
    method: 'POST',
    body: {
      name: '导入扩展书',
      rawData: {
        name: '导入扩展书',
        entries: [{ id: 'lore_rain', kind: 'lore', title: '雨夜滤镜', activationMode: 'keyword', keywords: ['雨夜'], injectStep3: 'rain, wet window' }],
      },
    },
  });
  assert.equal(importedWbRes.ok, true);

  // ④ 完整跑通 POST /jobs/run（Step 1 -> Step 2 -> Step 3 -> Step 4 NAI DecompressionStream 解包 -> /api/images/upload -> 画廊检索与删除）
  const localEvents = [];
  const unsub = await sharedMod.subscribeRuntimeLocalEvents((evt) => localEvents.push(evt));
  const jobRes = await sharedMod.apiFetch('/jobs/run', {
    method: 'POST',
    body: {
      wait: true,
      cardSlug: '白露_card',
      cardName: '白露',
      targetText: '雨夜里她站在咖啡馆窗边，轻声望着窗外的霓虹倒影。',
      chainId: '2.5d串',
      engine: 'nai',
    },
  });
  unsub();

  assert.equal(jobRes.ok, true);
  assert.equal(jobRes.completed, true);
  assert.equal(jobRes.images.length, 1);
  const imgRec = jobRes.images[0];
  assert.match(imgRec.imageUrl, /^\/user\/images\/cineframe_[^/]+\/cf_[^/]+\.png$/, 'NAI 图片应通过 ST /api/images/upload 落盘并返回 /user/images/... URL');
  assert.ok(stImagesStore.get(imgRec.imageUrl.slice(1))?.equals(validPng), 'DecompressionStream 解包后的 PNG 字节流必须完整无损');
  assert.ok(localEvents.some((e) => e.event === 'job_progress'));
  assert.ok(localEvents.some((e) => e.event === 'image_created'));
  assert.ok(localEvents.some((e) => e.event === 'job_completed'));
  assert.ok(stFilesStore.has('cineframe_history_v1.json'), '画廊索引必须持久化');

  const galleryList = await sharedMod.apiFetch('/gallery?cardSlug=%E7%99%BD%E9%9C%B2_card');
  assert.equal(galleryList.total, 1);
  assert.equal(galleryList.items[0].imageId, imgRec.imageId);

  const delImgRes = await sharedMod.apiFetch(`/gallery/${encodeURIComponent(imgRec.cardSlug)}/${encodeURIComponent(imgRec.imageId)}`, {
    method: 'DELETE',
  });
  assert.equal(delImgRes.ok, true);
  assert.equal(delImgRes.deleted, true);
  assert.equal(apiAudit.imagesDelete.length, 1, '删除画廊图片应联动调用 /api/images/delete');

  // ⑤ 独立副 API 直连遇 CORS TypeError 自动降级走 ST /api/backends/chat-completions/*
  const corsModelsRes = await sharedMod.apiFetch('/llm/models', {
    method: 'POST',
    body: {
      profile: {
        id: 'cors_oai',
        providerId: 'openai_compat',
        protocol: 'openai',
        baseUrl: 'https://cors-llm.example/v1',
        apiKey: 'sk-cors-1',
      },
    },
  });
  assert.equal(corsModelsRes.ok, true);
  assert.equal(corsModelsRes.models.length, 2);
  assert.equal(apiAudit.stChatStatus.length, 1);
  assert.equal(apiAudit.stChatStatus[0].chat_completion_source, 'custom');
  assert.equal(apiAudit.stChatStatus[0].custom_url, 'https://cors-llm.example/v1');
  assert.equal(JSON.parse(apiAudit.stChatStatus[0].custom_include_headers).Authorization, 'Bearer sk-cors-1');

  const corsTestOai = await sharedMod.apiFetch('/llm/test', {
    method: 'POST',
    body: {
      profile: {
        id: 'cors_oai',
        providerId: 'openai_compat',
        protocol: 'openai',
        baseUrl: 'https://cors-llm.example/v1',
        apiKey: 'sk-cors-1',
        model: 'gpt-4.1-mini',
      },
    },
  });
  assert.equal(corsTestOai.ok, true);
  assert.equal(corsTestOai.reply, 'OK');
  const corsOaiGenReq = apiAudit.stChatGenerate[apiAudit.stChatGenerate.length - 1];
  assert.equal(corsOaiGenReq.chat_completion_source, 'custom');
  assert.equal(corsOaiGenReq.custom_url, 'https://cors-llm.example/v1');
  assert.equal(JSON.parse(corsOaiGenReq.custom_include_headers).Authorization, 'Bearer sk-cors-1');

  // ⑤-b OpenCode Go (opencode.ai) 无 CORS 降级：保留 x-opencode-session 与 Authorization、自定义请求体思考参数，且遇 ST 吞掉细节的泛化 400 Bad Request 时触发 1 次剥离重试
  const opencodeModelsRes = await sharedMod.apiFetch('/llm/models', {
    method: 'POST',
    body: {
      profile: {
        id: 'opencode_cors',
        providerId: 'opencode',
        protocol: 'openai',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        apiKey: 'sk-opencode-99',
        extraHeaders: { 'HTTP-Referer': 'https://st.example', 'X-Title': 'CineFrame' },
      },
    },
  });
  assert.equal(opencodeModelsRes.ok, true);
  const opencodeStatusReq = apiAudit.stChatStatus[apiAudit.stChatStatus.length - 1];
  assert.equal(opencodeStatusReq.chat_completion_source, 'custom');
  assert.equal(opencodeStatusReq.custom_url, 'https://opencode.ai/inference/go/openai/v1');
  const opencodeStatusHdrs = JSON.parse(opencodeStatusReq.custom_include_headers);
  assert.equal(opencodeStatusHdrs['x-opencode-session'], 'cineframe');
  assert.equal(opencodeStatusHdrs.Authorization, 'Bearer sk-opencode-99');
  assert.equal(opencodeStatusHdrs['HTTP-Referer'], 'https://st.example');
  assert.equal(opencodeStatusHdrs['X-Title'], 'CineFrame');

  await sharedMod.apiFetch('/config', {
    method: 'POST',
    body: {
      llm: {
        profiles: [
          {
            id: 'direct_llm',
            name: '直连测试模型',
            providerId: 'openai_compat',
            protocol: 'openai',
            baseUrl: 'https://direct-llm.example/v1',
            apiKey: 'sk-direct-secret-1122',
            model: 'gpt-4.1-mini',
          },
          {
            id: 'opencode_cors',
            name: 'OpenCode CORS',
            providerId: 'opencode',
            protocol: 'openai',
            baseUrl: 'https://opencode.ai/inference/go/openai/v1',
            apiKey: 'sk-opencode-99',
            model: 'deepseek-v4.1-flash',
            reasoningEffort: 'high',
            extraHeaders: { 'HTTP-Referer': 'https://st.example', 'X-Title': 'CineFrame' },
          },
          {
            id: 'zhipu_cors',
            name: 'Zhipu CORS',
            providerId: 'zhipu',
            protocol: 'openai',
            baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
            apiKey: 'sk-zhipu-77',
            model: 'glm-4.5-air',
            reasoningEffort: 'high',
          },
        ],
        slots: { writer: 'opencode_cors', step1: 'direct_llm', step2: 'direct_llm', step3: 'direct_llm' },
      },
    },
  });

  const opencodeGenBefore = apiAudit.stChatGenerate.length;
  const opencodeWriterRes = await sharedMod.apiFetch('/worldbooks/writer/run', {
    method: 'POST',
    body: {
      mode: 'full_skeleton',
      cardSlug: 'opencode_test_card',
      cardName: '白露',
      description: '银长发少女',
      reasoningEffort: 'high',
    },
  });
  assert.equal(opencodeWriterRes.ok, true, 'OpenCode CORS 降级在首次 400 Bad Request 后应自动剥离思考参数重试成功');
  const opencodeGenReqs = apiAudit.stChatGenerate.slice(opencodeGenBefore);
  assert.equal(opencodeGenReqs.length, 2, '应在 ST 返回泛化 Bad Request 后精准触发 1 次剥离思考参数重试');
  assert.equal(opencodeGenReqs[0].chat_completion_source, 'custom');
  assert.equal(opencodeGenReqs[0].custom_url, 'https://opencode.ai/inference/go/openai/v1');
  const ocHdr0 = JSON.parse(opencodeGenReqs[0].custom_include_headers);
  assert.equal(ocHdr0['x-opencode-session'], 'cineframe');
  assert.equal(ocHdr0.Authorization, 'Bearer sk-opencode-99');
  assert.equal(ocHdr0['HTTP-Referer'], 'https://st.example');
  assert.equal(ocHdr0['X-Title'], 'CineFrame');
  const ocBody0 = JSON.parse(opencodeGenReqs[0].custom_include_body);
  assert.equal(ocBody0.reasoning_effort, 'high', '首次请求 custom_include_body 必须保留 reasoning_effort');
  const ocBody1 = opencodeGenReqs[1].custom_include_body ? JSON.parse(opencodeGenReqs[1].custom_include_body) : {};
  assert.equal(ocBody1.reasoning_effort, undefined, '剥离重试请求不应再包含 reasoning_effort');

  // ⑤-c 验证 thinking 对象等非白名单扩展请求体参数通过 custom_include_body 完整透传
  await sharedMod.apiFetch('/config', {
    method: 'POST',
    body: { llm: { slots: { writer: 'zhipu_cors' } } },
  });
  const zhipuGenBefore = apiAudit.stChatGenerate.length;
  const zhipuWriterRes = await sharedMod.apiFetch('/worldbooks/writer/run', {
    method: 'POST',
    body: {
      mode: 'full_skeleton',
      cardSlug: 'zhipu_test_card',
      cardName: '白露',
      description: '银长发少女',
      reasoningEffort: 'high',
    },
  });
  assert.equal(zhipuWriterRes.ok, true);
  const zhipuGenReq = apiAudit.stChatGenerate[zhipuGenBefore];
  assert.equal(zhipuGenReq.chat_completion_source, 'custom');
  assert.equal(zhipuGenReq.custom_url, 'https://open.bigmodel.cn/api/paas/v4');
  assert.deepEqual(JSON.parse(zhipuGenReq.custom_include_body).thinking, { type: 'enabled' }, 'custom_include_body 必须完整保留 thinking 扩展字段');
  // 恢复 writer 槽位为 direct_llm
  await sharedMod.apiFetch('/config', {
    method: 'POST',
    body: { llm: { slots: { writer: 'direct_llm' } } },
  });

  // 验证 Claude 裸根域名不传 reverse_proxy、Gemini 剥离 /v1beta
  await sharedMod.apiFetch('/llm/test', {
    method: 'POST',
    body: {
      profile: {
        id: 'cors_claude',
        providerId: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-1',
        model: 'claude-sonnet-4-20250514',
      },
    },
  });
  const claudeStReq = apiAudit.stChatGenerate[apiAudit.stChatGenerate.length - 1];
  assert.equal(claudeStReq.chat_completion_source, 'claude');
  assert.equal(claudeStReq.reverse_proxy, undefined, 'Claude 官方裸域不应传 reverse_proxy 以避开 ST 双斜杠坑');

  await sharedMod.apiFetch('/llm/test', {
    method: 'POST',
    body: {
      profile: {
        id: 'cors_gemini',
        providerId: 'gemini',
        protocol: 'gemini_native',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-test-1',
        model: 'gemini-2.5-flash',
      },
    },
  });
  const geminiStReq = apiAudit.stChatGenerate[apiAudit.stChatGenerate.length - 1];
  assert.equal(geminiStReq.chat_completion_source, 'makersuite');
  assert.equal(geminiStReq.reverse_proxy, 'https://generativelanguage.googleapis.com');

  // ⑥ ComfyUI 直连遇 CORS TypeError 自动降级走 ST /api/sd/comfy/*（含 /models 500 容错与生图落盘）
  const comfyInspect = await sharedMod.apiFetch('/comfy/inspect', {
    method: 'POST',
    body: { baseUrl: 'http://127.0.0.1:8188' },
  });
  assert.equal(comfyInspect.ok, true);
  assert.deepEqual(comfyInspect.checkpoints, [], '/api/sd/comfy/models 返回 500 时应降级为空数组而不阻断探活');
  assert.deepEqual(comfyInspect.samplers, ['euler_ancestral', 'dpmpp_2m']);
  assert.deepEqual(comfyInspect.schedulers, ['normal', 'karras']);

  const comfyJobRes = await sharedMod.apiFetch('/jobs/run', {
    method: 'POST',
    body: {
      wait: true,
      cardSlug: '白露_card',
      cardName: '白露',
      targetText: '清晨她推开木窗呼吸新鲜空气。',
      engine: 'comfyui',
      startStep: 4,
      stopAfterStep: 4,
      expandedFrames: [{
        frame_id: 'cf_comfy_1',
        title: '晨窗',
        rating: 'S',
        size: '832x1216',
        base_caption: '1girl, solo, morning light, open window',
        characters: [{ name: '白露', prompt: 'silver hair, blue eyes', uc: '' }],
      }],
    },
  });
  assert.equal(comfyJobRes.ok, true);
  assert.equal(comfyJobRes.completed, true);
  assert.equal(comfyJobRes.images.length, 1);
  assert.equal(apiAudit.stComfyGenerate.length, 1);
  assert.match(comfyJobRes.images[0].imageUrl, /^\/user\/images\/cineframe_[^/]+\/cf_[^/]+\.png$/);

  // ⑦ 跨设备刷新模拟：重置纯前端内存实例，验证仅靠 ST /user/files/* 即可无损恢复世界书与配置
  sharedMod.resetRuntimeModeForTests();
  const reboot = await sharedMod.apiFetch('/bootstrap');
  assert.equal(reboot.ok, true);
  assert.equal(reboot.mode, 'standalone');
  assert.ok(reboot.worldbooks.some((w) => w.id === writerRes.worldbook.id), '跨设备重连后应从 ST /user/files 自动恢复绘图世界书');
});

test('v2.1.2 回归：悬浮球全步进进度胶囊自动显隐、总控在线审片/报错操控，以及 MVU 额外模型解析窗口全周期零占坑隔离', async (t) => {
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevFetch = globalThis.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const prevRAF = globalThis.requestAnimationFrame;

  const eventHandlers = new Map();
  const eventSource = {
    on(evt, fn) {
      const arr = eventHandlers.get(evt) || [];
      arr.push(fn);
      eventHandlers.set(evt, arr);
    },
    removeListener(evt, fn) {
      const arr = eventHandlers.get(evt) || [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    emit(evt, ...args) {
      for (const fn of [...(eventHandlers.get(evt) || [])]) fn(...args);
    },
  };

  let mvuBusy = true;
  let saveChatCalls = 0;
  const curChatId = 'chat_v212_mvu_isolation';
  const chatMessages = [
    { is_user: true, mes: '你还好吗？', swipe_id: 0 },
  ];

  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'v212-csrf' }),
      saveChat: async () => { saveChatCalls += 1; },
      extensionSettings: {
        'st-cineframe': {
          autoIllustrate: true,
          showFloatingDock: false,
          insertPosition: 'anchor',
          engineOverride: 'comfyui',
          pauseMode: 'none',
        },
      },
      eventSource,
      eventTypes: {
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
        CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
        USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
        MESSAGE_UPDATED: 'MESSAGE_UPDATED',
        MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        MESSAGE_DELETED: 'MESSAGE_DELETED',
        CHAT_CHANGED: 'CHAT_CHANGED',
      },
    }),
  };

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extPanelContainer = doc.createElement('div');
  extPanelContainer.id = 'extensions_settings2';
  doc.body.appendChild(extPanelContainer);

  let finishPipelineNow = null;
  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({
        ok: true,
        config: {
          activeEngine: 'comfyui',
          comfyui: { baseUrl: 'http://127.0.0.1:8188' },
          llm: { slots: { writer: 'mock', step1: 'mock', step2: 'mock', step3: 'mock' } },
        },
        chains: [{ id: '2.5d串', name: '2.5d串' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      // 模拟 Step 4 异步出图完成返回
      await new Promise((resolve) => { finishPipelineNow = resolve; });
      return new Response(JSON.stringify({
        ok: true,
        completed: true,
        jobId: 'srv_job_v212_1',
        storyboard: {
          frames: [{
            frame_id: 'f1',
            title: '雨夜窗边',
            anchor_quote: '林晚靠在雨夜窗边轻声回应',
          }],
        },
        expandedFrames: [{
          frame_id: 'f1',
          base_caption: '1girl, solo, rain, window',
          char_captions: [{ char_caption: 'silver hair, amber eyes', centers: [{ x: 0.5, y: 0.5 }] }],
          negative_prompt: 'lowres',
        }],
        images: [{
          id: 'cf_v212_img1',
          imageId: 'cf_v212_img1',
          cardSlug: 'test_card',
          imageUrl: '/user/images/cineframe/test_card/cf_v212_img1.png',
          engine: 'comfyui',
          seed: 778899,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.includes('/ack')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.fetch = mockFetch;
  globalThis.SillyTavern = stObj;
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: true }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: stObj,
    Mvu: {
      isDuringExtraAnalysis: () => mvuBusy,
      events: { VARIABLE_UPDATE_ENDED: 'mvu_var_ended' },
    },
    CineFrame: {
      collectTurnContext: async ({ mesId, swipeId }) => ({
        mesId,
        swipeId,
        chatId: curChatId,
        targetText: '林晚靠在雨夜窗边轻声回应，指尖还握着未拆封的信纸。',
        historyText: '',
        stateVars: {},
        mvuStateSummary: '',
        userDemand: '',
        cardBundle: { cardSlug: 'test_card', cardName: '林晚' },
      }),
      collectCardBundle: async () => ({ cardSlug: 'test_card', cardName: '林晚' }),
    },
  };
  globalThis.setTimeout = (fn, ms, ...args) => prevSetTimeout(fn, ms >= 150 && ms <= 10500 ? 10 : ms, ...args);
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  t.after(async () => {
    for (const jid of Array.from(idxMod.state.activeJobs.keys())) {
      await idxMod.cancelJobById(jid);
    }
    idxMod.teardownFloatingDock();
    idxMod.state.activeJobs.clear();
    idxMod.state.inlineErrors.clear();
    idxMod.state.autoDrawnKeys.clear();
    idxMod.state.eventsWired = false;
    idxMod.state.initialized = false;
    await new Promise((r) => prevSetTimeout(r, 60));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.Element = prevElProto;
    globalThis.fetch = prevFetch;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.requestAnimationFrame = prevRAF;
  });

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  sharedMod.resetRuntimeModeForTests();
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  idxMod.resetRuntimeModeForTests();
  const dirMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-director.js')).href);

  // 初始化扩展（此时 showFloatingDock=false 且无活动任务）
  idxMod.state.activeJobs.clear();
  idxMod.state.inlineErrors.clear();
  idxMod.state.autoDrawnKeys.clear();
  idxMod.state.eventsWired = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap();
  assert.equal(doc.getElementById('cf-floating-dock-host'), null, '空闲且关闭常驻悬浮球时不挂载悬浮球');

  // 1. 收到最新 AI 楼层（MVU 解析窗口期间）触发 MESSAGE_RECEIVED 自动配图：绝对零触碰楼层与 mes.extra
  chatMessages.push({
    is_user: false,
    is_system: false,
    mes: '林晚靠在雨夜窗边轻声回应，指尖还握着未拆封的信纸。',
    swipe_id: 0,
  });
  const mesEl = doc.createElement('div');
  mesEl.className = 'mes';
  mesEl.setAttribute('mesid', '1');
  const mesBtns = doc.createElement('div');
  mesBtns.className = 'mes_buttons';
  mesEl.appendChild(mesBtns);
  const mesTextEl = doc.createElement('div');
  mesTextEl.className = 'mes_text';
  const pAnchor = doc.createElement('p');
  pAnchor.textContent = '林晚靠在雨夜窗边轻声回应，指尖还握着未拆封的信纸。';
  mesTextEl.appendChild(pAnchor);
  mesEl.appendChild(mesTextEl);
  chatEl.appendChild(mesEl);

  assert.equal(idxMod.isHostMvuExtraAnalysisRunning(), true);
  eventSource.emit('MESSAGE_RECEIVED', 1);
  await new Promise((r) => prevSetTimeout(r, 35));

  // 即使关闭常驻悬浮球，运行中任务也必须自动拉起悬浮球进度胶囊；MVU 解析期间先礼让等待变量解析
  const dockHostRunning = doc.getElementById('cf-floating-dock-host');
  assert.ok(dockHostRunning, '运行中即使关闭常驻悬浮球也应自动临时显示悬浮球进度胶囊');
  const orbTextWaitingMvuPre = dockHostRunning.shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent || '';
  assert.match(orbTextWaitingMvuPre, /⏳ 等待变量解析 · \d+s/);
  assert.equal(dockHostRunning.shadowRoot.querySelector('[data-cf-orb]')?.style.getPropertyValue('--cf-step-pct'), '10');

  // 此时 mes.extra 严禁被写入 __uid，.mes_text 与 .mes_buttons 零注入，且未抢跑发起 Step 1~4
  assert.equal(chatMessages[1].extra, undefined, 'MVU 额外解析期间绝不能写入 mes.extra');
  assert.equal(mesTextEl.querySelectorAll('.cf-illust-host').length, 0, 'MVU 额外解析与生图期间 .mes_text 零 DOM 占坑');
  assert.equal(mesBtns.querySelectorAll('.cf-mes-btn').length, 0, 'MVU 解析期间不得往最新 AI 楼层 .mes_buttons 注入按钮');
  assert.equal(saveChatCalls, 0, 'MVU 解析期间严禁调用 saveChat');
  assert.equal(finishPipelineNow, null, 'MVU 额外解析期间不得抢跑发起管线请求');

  // MVU 首次完成结算 -> 自动无缝切入 Step 1~4 流水线
  mvuBusy = false;
  eventSource.emit('mvu_var_ended');
  await new Promise((r) => prevSetTimeout(r, 95));

  const orbTextRunning = dockHostRunning.shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent || '';
  assert.match(orbTextRunning, /① 认卡挂书 · \d+s/);
  assert.equal(dockHostRunning.shadowRoot.querySelector('[data-cf-orb]')?.style.getPropertyValue('--cf-step-pct'), '25');
  assert.equal(typeof finishPipelineNow, 'function');

  // 模拟出图期间宿主再次进入 MVU 解析窗口，放行服务端 Step 4 返回结果 -> 必须挂起等待 MVU 落盘
  mvuBusy = true;
  finishPipelineNow();
  await new Promise((r) => prevSetTimeout(r, 30));

  assert.equal(chatMessages[1].extra?.cineframe?.swipes?.['0'], undefined, 'Step 4 出图完成但 MVU 仍在解析时，仍不得写入图片槽位');
  assert.equal(saveChatCalls, 0, 'Step 4 出图完成但 MVU 仍在解析时，仍不得调用 saveChat');
  assert.equal(mesTextEl.querySelectorAll('.cf-illust-host').length, 0, 'MVU 未落盘前 .mes_text 仍为零占坑');
  assert.equal(
    dockHostRunning.shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent,
    '④ 待状态栏落盘…',
    '等待 MVU 结算时悬浮球应提示 ④ 待状态栏落盘…',
  );

  // 2. MVU 完成落盘，翻转状态并触发 VARIABLE_UPDATE_ENDED -> 立即写入 mes.extra 并挂载至锚点后
  mvuBusy = false;
  eventSource.emit('mvu_var_ended');
  await new Promise((r) => prevSetTimeout(r, 40));

  assert.ok(chatMessages[1].extra?.cineframe?.__uid, 'MVU 完成后才安全写入 __uid');
  assert.equal(chatMessages[1].extra.cineframe.swipes['0'].slots.length, 1, 'MVU 完成后图片结果写入 mes.extra.cineframe');
  assert.equal(saveChatCalls, 1, 'MVU 完成后应触发 saveChat');
  assert.equal(mesBtns.querySelectorAll('.cf-mes-btn').length, 1, 'MVU 完成后才注入楼层配图按钮');
  const slotHostsAfter = mesTextEl.querySelectorAll('.cf-illust-host[data-cf-kind="slot"]');
  assert.equal(slotHostsAfter.length, 1, 'MVU 完成后仅挂载 1 个 slot 画框');
  assert.equal(pAnchor.nextElementSibling, slotHostsAfter[0], 'slot 画框应精确挂载到对应 <p> 锚点之后');
  assert.equal(doc.getElementById('cf-floating-dock-host'), null, '任务完成恢复空闲且常驻关闭时，悬浮球自动隐藏');

  // 3. 验证悬浮球各阶段状态文本、多帧进度、快捷取消、审片暂停态与报错态 + 总控页编辑面板
  idxMod.state.activeJobs.set('j_step4_multi', {
    jobId: 'j_step4_multi',
    mesId: 1,
    swipeId: 0,
    status: 'running',
    step: 4,
    message: 'Step 4: 正在绘制第 1/2 帧 (雨夜窗边)...',
    startedAt: Date.now() - 23000,
  });
  idxMod.updateFloatingDockUI();
  const dockMulti = doc.getElementById('cf-floating-dock-host');
  assert.ok(dockMulti);
  assert.equal(dockMulti.shadowRoot.querySelector('[data-cf-orb]')?.style.getPropertyValue('--cf-step-pct'), '90');
  assert.match(dockMulti.shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent || '', /^④ 出图中 1\/2 · 2[34]s$/);

  // 点击快捷 × 取消按钮直接取消运行任务
  const cancelBtn = dockMulti.shadowRoot.querySelector('[data-cf-orb-cancel]');
  assert.equal(cancelBtn.hidden, false);
  const clickEv = { preventDefault() {}, stopPropagation() {} };
  for (const fn of cancelBtn._listeners.get('click') || []) fn(clickEv);
  await new Promise((r) => prevSetTimeout(r, 15));
  assert.equal(idxMod.state.activeJobs.size, 0, '点击胶囊 × 应直接取消运行中任务');
  assert.equal(Boolean(doc.getElementById('cf-floating-dock-host')), false, '取消后恢复空闲并隐藏悬浮球');

  // 审片暂停态 paused_step2 与 paused_step3 的悬浮球 & 总控页 HTML 验证
  idxMod.state.activeJobs.set('j_pause2', {
    jobId: 'j_pause2',
    mesId: 1,
    swipeId: 0,
    status: 'paused_step2',
    step: 2,
    storyboard: {
      frames: [{
        frame_id: 'f1',
        title: '窗边凝望',
        anchor_quote: '她望向雨幕',
        camera: { shot: 'upper body' },
        environment: { location: '书房窗边' },
        interaction_desc: '单手撑窗沿',
        subjects: [{ name: '林晚', wardrobe_plan: '白衬衫', kinematic_completion: '轻靠窗框', micro_expression: '微垂眼眸' }],
      }],
    },
  });
  idxMod.updateFloatingDockUI();
  const dockP2 = doc.getElementById('cf-floating-dock-host');
  assert.equal(dockP2.shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent, '② 待审片 · 点击继续');
  assert.equal(dockP2.shadowRoot.querySelector('[data-cf-orb]')?.classList.contains('is-paused'), true);

  const dirTab = dirMod.createDirectorTab({
    getState: () => idxMod.state,
    getPrefs: () => ({}),
    getServerConfig: () => ({}),
    getActiveEngine: () => 'comfyui',
    getAllChains: () => [],
    getActiveChain: () => null,
    resolveSlotLabel: () => 'mock',
    resolveSizeLabel: () => '自动',
    openDetailsSet: new Set(),
  });
  const htmlP2 = dirTab.render();
  assert.match(htmlP2, /data-cf-dir-act="confirm-step2"/);
  assert.match(htmlP2, /确认并继续扩词出图/);
  assert.match(htmlP2, /重跑分镜/);
  assert.match(htmlP2, /窗边凝望/);

  idxMod.state.activeJobs.clear();
  idxMod.state.activeJobs.set('j_pause3', {
    jobId: 'j_pause3',
    mesId: 1,
    swipeId: 0,
    status: 'paused_step3',
    step: 3,
    expandedFrames: [{
      frame_id: 'f1',
      base_caption: '1girl, solo, window',
      char_captions: [{ name: '林晚', char_caption: 'silver hair' }],
      negative_prompt: 'lowres',
    }],
  });
  idxMod.updateFloatingDockUI();
  assert.equal(
    doc.getElementById('cf-floating-dock-host').shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent,
    '③ 待审词 · 点击继续',
  );
  const htmlP3 = dirTab.render();
  assert.match(htmlP3, /data-cf-dir-act="confirm-step3"/);
  assert.match(htmlP3, /确认并开始出图/);
  assert.match(htmlP3, /退回重扩词/);

  // 报错态的悬浮球 & 总控页重试/忽略按钮
  idxMod.state.activeJobs.clear();
  idxMod.state.inlineErrors.set('1:0:main', { key: '1:0:main', mesId: 1, swipeId: 0, message: '上游接口超时' });
  idxMod.updateFloatingDockUI();
  const dockErr = doc.getElementById('cf-floating-dock-host');
  assert.equal(dockErr.shadowRoot.querySelector('[data-cf-orb]')?.classList.contains('is-err'), true);
  assert.equal(dockErr.shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent, '配图失败 · 点击查看');
  const htmlErr = dirTab.render();
  assert.match(htmlErr, /上游接口超时/);
  assert.match(htmlErr, /立即重试/);
  assert.match(htmlErr, /data-cf-dir-act="dismiss-err"/);

  // 点击报错胶囊 × 一键忽略并隐藏悬浮球
  const dismissErrBtn = dockErr.shadowRoot.querySelector('[data-cf-orb-cancel]');
  for (const fn of dismissErrBtn._listeners.get('click') || []) fn(clickEv);
  assert.equal(idxMod.state.inlineErrors.size, 0);
  assert.equal(doc.getElementById('cf-floating-dock-host'), null);
});

test('v2.1.3 回归：loading_order 150、礼让 MVU 先结算（异步起跑观察窗）、cf-universal-bridge 优先读取本楼新变量与双事件去重', async (t) => {
  const rootManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../manifest.json'), 'utf8'));
  const extManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../client-extension/manifest.json'), 'utf8'));
  assert.equal(rootManifest.loading_order, 150);
  assert.equal(extManifest.loading_order, 150);
  assert.equal(rootManifest.version, '2.1.4');
  assert.equal(extManifest.version, '2.1.4');

  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevFetch = globalThis.fetch;
  const prevRAF = globalThis.requestAnimationFrame;

  const eventHandlers = new Map();
  const eventSource = {
    on(evt, fn) {
      const arr = eventHandlers.get(evt) || [];
      arr.push(fn);
      eventHandlers.set(evt, arr);
    },
    removeListener(evt, fn) {
      const arr = eventHandlers.get(evt) || [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    emit(evt, ...args) {
      for (const fn of [...(eventHandlers.get(evt) || [])]) fn(...args);
    },
  };

  let mvuRunning = false;
  let saveChatCalls = 0;
  const jobRunPayloads = [];
  const curChatId = 'chat_v213_mvu_pre_settle';
  const chatMessages = [
    { is_user: true, mes: '今晚你换了什么新礼服，又去了哪里？', swipe_id: 0 },
    {
      is_user: false,
      is_system: false,
      mes: '林晚还穿着旧的居家睡衣，留在卧室内整理信封。',
      swipe_id: 0,
      variables: [{ stat_data: { 林晚: { 衣着: '旧居家睡衣', 地点: '室内卧室' } } }],
    },
  ];

  const extensionSettings = {
    'st-cineframe': {
      autoIllustrate: true,
      showFloatingDock: false,
      insertPosition: 'anchor',
      engineOverride: 'comfyui',
      pauseMode: 'none',
    },
    mvu_settings: {
      更新方式: '额外模型解析',
      额外模型解析配置: { 启用自动请求: true },
    },
    disabledExtensions: [],
  };

  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      name1: '玩家',
      name2: '林晚',
      characters: [{ name: '林晚', description: '银发琥珀眸少女' }],
      characterId: 0,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'v213-csrf' }),
      saveChat: async () => { saveChatCalls += 1; },
      extensionSettings,
      eventSource,
      eventTypes: {
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
        CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
        USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
        MESSAGE_UPDATED: 'MESSAGE_UPDATED',
        MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        MESSAGE_DELETED: 'MESSAGE_DELETED',
        CHAT_CHANGED: 'CHAT_CHANGED',
      },
    }),
  };

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extPanelContainer = doc.createElement('div');
  extPanelContainer.id = 'extensions_settings2';
  doc.body.appendChild(extPanelContainer);

  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({
        ok: true,
        config: {
          activeEngine: 'comfyui',
          comfyui: { baseUrl: 'http://127.0.0.1:8188' },
          llm: { slots: { writer: 'mock', step1: 'mock', step2: 'mock', step3: 'mock' } },
        },
        chains: [{ id: '2.5d串', name: '2.5d串' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      jobRunPayloads.push(body);
      return new Response(JSON.stringify({
        ok: true,
        completed: true,
        jobId: `srv_job_v213_${jobRunPayloads.length}`,
        storyboard: {
          frames: [{
            frame_id: 'f1',
            title: '雨夜露台',
            anchor_quote: '林晚换上了一袭暗红色丝绒晚礼服',
          }],
        },
        expandedFrames: [{
          frame_id: 'f1',
          base_caption: '1girl, solo, red velvet evening dress, terrace, night rain',
          char_captions: [{ char_caption: 'silver hair, amber eyes', centers: [{ x: 0.5, y: 0.5 }] }],
          negative_prompt: 'lowres',
        }],
        images: [{
          id: `cf_v213_img${jobRunPayloads.length}`,
          imageId: `cf_v213_img${jobRunPayloads.length}`,
          cardSlug: 'linwan_card',
          imageUrl: `/user/images/cineframe/linwan_card/cf_v213_img${jobRunPayloads.length}.png`,
          engine: 'comfyui',
          seed: 213001,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.includes('/ack')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.fetch = mockFetch;
  globalThis.SillyTavern = stObj;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 1);
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: true }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: stObj,
    Mvu: {
      isDuringExtraAnalysis: () => mvuRunning,
      events: {
        VARIABLE_UPDATE_STARTED: 'mvu_var_started',
        VARIABLE_UPDATE_ENDED: 'mvu_var_ended',
      },
    },
  };

  // 加载真实的 universal-script/cf-universal-bridge.js 验证 collectTurnContext 与 collectPriorMvuState
  const bridgeCode = await fsp.readFile(path.resolve(__dirname, '../universal-script/cf-universal-bridge.js'), 'utf8');
  new Function(bridgeCode)();
  assert.equal(typeof globalThis.window.CineFrame?.collectTurnContext, 'function');

  t.after(async () => {
    for (const jid of Array.from(idxMod.state.activeJobs.keys())) {
      await idxMod.cancelJobById(jid);
    }
    idxMod.teardownFloatingDock();
    idxMod.state.activeJobs.clear();
    idxMod.state.inlineErrors.clear();
    idxMod.state.autoDrawnKeys.clear();
    idxMod.state.eventsWired = false;
    idxMod.state.initialized = false;
    await new Promise((r) => setTimeout(r, 50));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.Element = prevElProto;
    globalThis.fetch = prevFetch;
    globalThis.requestAnimationFrame = prevRAF;
  });

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  sharedMod.resetRuntimeModeForTests();
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  idxMod.resetRuntimeModeForTests();

  idxMod.state.activeJobs.clear();
  idxMod.state.inlineErrors.clear();
  idxMod.state.autoDrawnKeys.clear();
  idxMod.state.eventsWired = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap();

  // 验证 isHostMvuExtraAnalysisConfigured 判据
  assert.equal(sharedMod.isHostMvuExtraAnalysisConfigured(), true);
  extensionSettings.disabledExtensions = ['third-party/JS-Slash-Runner'];
  assert.equal(sharedMod.isHostMvuExtraAnalysisConfigured(), false, '禁用 JS-Slash-Runner 时不得判定为启用 MVU');
  extensionSettings.disabledExtensions = [];
  extensionSettings.mvu_settings.更新方式 = '随 AI 输出';
  assert.equal(sharedMod.isHostMvuExtraAnalysisConfigured(), false, '更新方式为随 AI 输出且未运行中时不得判定为额外模型解析');
  extensionSettings.mvu_settings.更新方式 = '额外模型解析';
  extensionSettings.mvu_settings.额外模型解析配置.启用自动请求 = false;
  assert.equal(sharedMod.isHostMvuExtraAnalysisConfigured(), false, '关闭启用自动请求且未运行中时不进入起跑观察窗');
  extensionSettings.mvu_settings.额外模型解析配置.启用自动请求 = true;
  assert.equal(sharedMod.isHostMvuExtraAnalysisConfigured(), true);

  // 推入第 2 楼新 AI 回复（初始 swipe_id 为 undefined，模拟非流式 saveReply）
  chatMessages.push({
    is_user: false,
    is_system: false,
    mes: '林晚换上了一袭暗红色丝绒晚礼服，推门走入雨夜露台。',
  });
  const mesEl2 = doc.createElement('div');
  mesEl2.className = 'mes';
  mesEl2.setAttribute('mesid', '2');
  const mesBtns2 = doc.createElement('div');
  mesBtns2.className = 'mes_buttons';
  mesEl2.appendChild(mesBtns2);
  const mesTextEl2 = doc.createElement('div');
  mesTextEl2.className = 'mes_text';
  const pAnchor2 = doc.createElement('p');
  pAnchor2.textContent = '林晚换上了一袭暗红色丝绒晚礼服，推门走入雨夜露台。';
  mesTextEl2.appendChild(pAnchor2);
  mesEl2.appendChild(mesTextEl2);
  chatEl.appendChild(mesEl2);

  // T=0ms: MVU 因 await hn() 尚未将 isDuringExtraAnalysis() 置为 true
  assert.equal(mvuRunning, false);
  eventSource.emit('MESSAGE_RECEIVED', 2);
  await new Promise((r) => setTimeout(r, 35));

  // 必须处于起跑观察窗等待态：零写 mes.extra、零发起 Step 2/4 请求、悬浮球显示等待变量解析
  assert.equal(chatMessages[2].extra, undefined, 'T=35ms 观察窗内严禁写入 mes.extra');
  assert.equal(jobRunPayloads.length, 0, 'T=35ms 观察窗内严禁抢跑发起 Step 2/4 请求');
  assert.equal(idxMod.state.activeJobs.size, 1);
  const dockHost = doc.getElementById('cf-floating-dock-host');
  assert.ok(dockHost);
  assert.match(dockHost.shadowRoot.querySelector('[data-cf-orb-pill-text]')?.textContent || '', /^⏳ 等待变量解析 · \d+s$/);

  // T=120ms: MVU 才开始正式解析（置位 isDuringExtraAnalysis() = true）
  await new Promise((r) => setTimeout(r, 85));
  mvuRunning = true;
  eventSource.emit('mvu_var_started');
  // 紧随其后宿主渲染楼层并将 swipe_id 规范为 0，触发 CHARACTER_MESSAGE_RENDERED -> 严禁重复触发第二任务
  chatMessages[2].swipe_id = 0;
  eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2);
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(chatMessages[2].extra, undefined, 'T=220ms MVU 仍在解析中，严禁写入 mes.extra');
  assert.equal(jobRunPayloads.length, 0, 'T=220ms MVU 仍在解析中，严禁发起 Step 2/4 请求');
  assert.equal(idxMod.state.activeJobs.size, 1, 'MESSAGE_RECEIVED 与 CHARACTER_MESSAGE_RENDERED 不得重复触发');

  // T=300ms: MVU 向本楼写入全新变量、重置标志位并触发 VARIABLE_UPDATE_ENDED
  await new Promise((r) => setTimeout(r, 80));
  chatMessages[2].variables = [{
    stat_data: {
      林晚: { 衣着: '暗红色丝绒晚礼服', 地点: '雨夜露台' },
    },
  }];
  mvuRunning = false;
  eventSource.emit('mvu_var_ended');

  // 等待 60ms 落稳微延迟 + 管线完成
  await new Promise((r) => setTimeout(r, 140));

  assert.equal(jobRunPayloads.length, 1, 'MVU 结算后应自动启动并完成一次配图管线');
  assert.equal(jobRunPayloads[0]?.stateVars?.林晚?.衣着, '暗红色丝绒晚礼服', 'collectTurnContext 必须采信本楼刚结算的最新 MVU 衣着变量');
  assert.equal(jobRunPayloads[0]?.stateVars?.林晚?.地点, '雨夜露台', 'collectTurnContext 必须采信本楼刚结算的最新 MVU 地点变量');
  assert.ok(chatMessages[2].extra?.cineframe?.__uid, '完成后应正常回写 __uid');
  assert.equal(chatMessages[2].extra.cineframe.swipes['0'].slots.length, 1, '完成后应挂载 1 张槽位图');
  assert.equal(saveChatCalls, 1);

  // 补写 __uid 之后再收到 CHARACTER_MESSAGE_RENDERED 也不得触发第二次配图
  eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(jobRunPayloads.length, 1, '补写 __uid 后再次触发 CHARACTER_MESSAGE_RENDERED 仍不得重复触发');

  // 验证前置等待 MVU 期间点击取消（×）可立即中断，且 MVU 结束后不再继续发请求
  chatMessages.push({
    is_user: false,
    is_system: false,
    mes: '林晚在露台栏杆旁仰望夜空，手中端着半杯温热的红茶。',
  });
  mvuRunning = true;
  eventSource.emit('MESSAGE_RECEIVED', 3);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(idxMod.state.activeJobs.size, 1);
  const cancelBtnPre = doc.getElementById('cf-floating-dock-host')?.shadowRoot?.querySelector('[data-cf-orb-cancel]');
  assert.ok(cancelBtnPre && cancelBtnPre.hidden === false, '前置等待 MVU 期间应显示取消按钮');
  for (const fn of cancelBtnPre._listeners.get('click') || []) fn({ preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(idxMod.state.activeJobs.size, 0, '点击取消应立刻中止前置等待任务');
  mvuRunning = false;
  eventSource.emit('mvu_var_ended');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(jobRunPayloads.length, 1, '取消前置等待后，即使 MVU 后续结束也不得再执行生图');
});

test('v2.1.4 回归：local-backend 已知无 CORS 外部 LLM 域名记忆缓存跳过多余直连探测与 ST 代理 404 自愈', async (t) => {
  const prevWindow = globalThis.window;
  const stFiles = new Map();
  let directExternalCalls = 0;
  let stProxyCalls = 0;
  let directThrowsCors = true;
  let stProxy404 = false;

  globalThis.window = {
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: {
      getContext: () => ({
        getRequestHeaders: () => ({
          'Content-Type': 'application/json',
          'X-CSRF-Token': 'csrf-v214-cors-cache',
        }),
      }),
    },
  };

  t.after(() => {
    globalThis.window = prevWindow;
  });

  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    const method = String(init?.method || 'GET').toUpperCase();

    if (urlStr.startsWith('file://')) {
      const buf = await fsp.readFile(new URL(urlStr));
      return new Response(buf, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }
    if (urlStr === '/api/files/upload' && method === 'POST') {
      const body = JSON.parse(init.body);
      stFiles.set(body.name, Buffer.from(body.data, 'base64').toString('utf8'));
      return new Response(JSON.stringify({ path: `user/files/${body.name}` }), { status: 200 });
    }
    if (urlStr.startsWith('/user/files/') && method === 'GET') {
      const name = urlStr.slice('/user/files/'.length).split('?')[0];
      if (!stFiles.has(name)) return new Response('Not Found', { status: 404 });
      return new Response(stFiles.get(name), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.startsWith('https://opencode.ai/')) {
      directExternalCalls += 1;
      if (directThrowsCors) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'OK' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/backends/chat-completions/generate' && method === 'POST') {
      stProxyCalls += 1;
      if (stProxy404) {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'OK' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected mockFetch in v2.1.4 test: ${method} ${urlStr}`);
  };

  const { createLocalBackend } = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/local-backend.js')).href);
  const backendA = createLocalBackend({ fetchImpl: mockFetch });
  const backendB = createLocalBackend({ fetchImpl: mockFetch });
  await backendA.initLocalBackend();
  await backendB.initLocalBackend();

  const opencodeProfile = {
    id: 'oc_dsf_test',
    name: 'OpenCode Go',
    providerId: 'opencode',
    protocol: 'openai',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    apiKey: 'sk-v214-test',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'none',
  };

  // 1. 首次请求无 CORS 的外部 LLM 域名：先直连触发 TypeError，回退 ST 代理成功并记住 https://opencode.ai
  const res1 = await backendA.dispatchApiRequest('/llm/test', {
    method: 'POST',
    body: { profile: opencodeProfile },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.reply, 'OK');
  assert.equal(directExternalCalls, 1, '首次请求应先尝试一次浏览器直连');
  assert.equal(stProxyCalls, 1, '首次 CORS TypeError 后应回退走 ST 原生代理');
  assert.deepEqual(backendA.getLlmCorsProxyOrigins(), ['https://opencode.ai']);
  assert.deepEqual(backendB.getLlmCorsProxyOrigins(), [], '不同 backend 实例的 CORS 缓存必须互相隔离');

  // 2. 第二、三次请求同一外部域名：0ms 跳过浏览器直连 fetch，直接走 ST 原生代理
  const res2 = await backendA.dispatchApiRequest('/llm/test', {
    method: 'POST',
    body: { profile: opencodeProfile },
  });
  const res3 = await backendA.dispatchApiRequest('/llm/test', {
    method: 'POST',
    body: { profile: opencodeProfile },
  });
  assert.equal(res2.ok, true);
  assert.equal(res3.ok, true);
  assert.equal(directExternalCalls, 1, '第二次及后续请求同一无 CORS 域名时，严禁再发起浏览器直连 fetch');
  assert.equal(stProxyCalls, 3, '后续请求应直接走 /api/backends/chat-completions/generate');

  // 3. 兜底自愈：若 ST 代理本身返回 404（非酒馆环境），自动清除该 origin 缓存避免误锁
  stProxy404 = true;
  const res4 = await backendA.dispatchApiRequest('/llm/test', {
    method: 'POST',
    body: { profile: opencodeProfile },
  });
  assert.equal(res4.ok, false, 'ST 代理返回 404 时测试连接应返回 ok: false');
  assert.equal(directExternalCalls, 1, '命中缓存期间仍不走直连');
  assert.equal(stProxyCalls, 4);
  assert.deepEqual(backendA.getLlmCorsProxyOrigins(), [], 'ST 代理返回 404 时应自动清除对应 origin 缓存');

  // 4. 清除缓存后，若外部直连恢复可用，下一次请求会重新探测直连并成功
  stProxy404 = false;
  directThrowsCors = false;
  const res5 = await backendA.dispatchApiRequest('/llm/test', {
    method: 'POST',
    body: { profile: opencodeProfile },
  });
  assert.equal(res5.ok, true);
  assert.equal(directExternalCalls, 2, '缓存自愈清除后，下次请求应重新尝试浏览器直连');
  assert.equal(stProxyCalls, 4, '直连恢复可用后不应再走 ST 代理');
});


