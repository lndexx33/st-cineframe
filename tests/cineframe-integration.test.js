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
const {
  stripCardVersionSuffix,
  parseStep1Output,
  saveCardArchive,
  readCardArchiveSync,
} = require('../server-plugin/core/step1-card-recognizer');
const { parseStep2Output, buildStep2PromptPayload } = require('../server-plugin/core/step2-storyboard');
const {
  pickBestOutfitForCharacter,
  buildStep3PromptPayload,
  collectMatchedDnaRecords,
  parseStep3Output,
} = require('../server-plugin/core/step3-prompt-expander');
const {
  listChains,
  findChainById,
  filterNegativeConflictsForRating,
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
  resolveEffectiveCharacterScope,
  enforceStoryboardCharacterScope,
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
  assert.equal(LEGACY_PROMPT_HASHES.step2.length, 7);
  assert.ok(LEGACY_PROMPT_HASHES.step2.includes('c14dd00f1ea3d5215ce62b44ea7695c43616ca1e49e18ad99ecdd85745dc7919'));
  assert.ok(LEGACY_PROMPT_HASHES.step2.includes('6134a4106b67dee3b8539d4a12e651252ec41af26ea80173118fbfa4a2094b2b'));
  assert.ok(LEGACY_PROMPT_HASHES.step2.includes('fe5e0050d304732440af0ef7ba378ef62fbf2eb7b462093c0cb260228c249a58'));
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

  const rootManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../manifest.json'), 'utf8'));
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  assert.equal(sharedMod.CLIENT_VERSION, rootManifest.version);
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
  const v7Step2Snapshot = DEFAULT_STEP2_PLAN_PROMPT
    .replace('输出 1~4 帧（严格不超过控制参数中的最大帧数上限）', '输出 1~2 帧')
    .replace(
      '\n     - 结合角色 `appearance_cn` 中的身材量感特征，在俯身、倚靠、侧卧、手臂交叠或转身迈步等动作中，自然补全胸臀软组织的重力垂坠、接触挤压形变或衣料紧绷动态。',
      '',
    )
    .replace(
      '（**最高优先级豁免**：当【导演控制参数】存在角色白名单、禁画黑名单或玩家 `hidden` 禁入约束时，严格优先服从限制，不为受限角色建 `featured` 槽或单独拆帧）',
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
  const rootManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../manifest.json'), 'utf8'));
  assert.equal(sharedMod.CLIENT_VERSION, rootManifest.version);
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
    hasAttribute(k) { return this._attrs.has(String(k)); }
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
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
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
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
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
  const sharedVerMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  assert.match(rootManifest.version, /^\d+\.\d+\.\d+/);
  assert.equal(extManifest.version, rootManifest.version);
  assert.equal(srvPkg.version, rootManifest.version);
  assert.equal(sharedVerMod.CLIENT_VERSION, rootManifest.version);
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
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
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
  const sharedVerMod213 = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  assert.equal(rootManifest.loading_order, 150);
  assert.equal(extManifest.loading_order, 150);
  assert.equal(extManifest.version, rootManifest.version);
  assert.equal(sharedVerMod213.CLIENT_VERSION, rootManifest.version);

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
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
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

test('v2.1.5 集成：data-cf-slot-portal 定点内嵌挂载、防抽离回退、同楼多槽并存与 window.CineFrame.drawSlot 公开接口', async (t) => {
  const stylesMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/styles.js')).href);
  assert.match(stylesMod.CARD_SHADOW_CSS, /:host\(\[data-cf-variant="embedded"\]\)/);
  assert.match(stylesMod.CARD_SHADOW_CSS, /border-radius:\s*inherit/);

  const floorMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/floor-card-ui.js')).href);
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevFetch = globalThis.fetch;
  const prevRAF = globalThis.requestAnimationFrame;

  // 验证防误插选择器已覆盖论坛与弹幕标识
  const forumEl = doc.createElement('div');
  forumEl.setAttribute('data-zb-forum', '1');
  const dmBoardEl = doc.createElement('div');
  dmBoardEl.setAttribute('data-zb-dm-board', '1');
  const dmBandEl = doc.createElement('div');
  dmBandEl.setAttribute('data-zb-dm-band', '1');
  const portalSampleEl = doc.createElement('div');
  portalSampleEl.setAttribute('data-cf-slot-portal', 'zb_forum_cover');
  assert.equal(forumEl.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), true);
  assert.equal(dmBoardEl.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), true);
  assert.equal(dmBandEl.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), true);
  assert.equal(portalSampleEl.matches(floorMod.ANCHOR_EXCLUDE_SELECTOR), true);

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

  const curChatId = 'chat_v215_portal_multislot';
  const chatMessages = [
    { is_user: true, mes: '打开星海论坛看看置顶帖。', swipe_id: 0 },
    {
      is_user: false,
      is_system: false,
      mes: '她们靠在露台栏杆旁小声交谈。',
      swipe_id: 0,
      swipes: ['她们靠在露台栏杆旁小声交谈。', '另一条分支：客厅沙发上的对谈。'],
    },
  ];

  const extensionSettings = {
    'st-cineframe': {
      autoIllustrate: false,
      showFloatingDock: false,
      insertPosition: 'anchor',
      engineOverride: 'comfyui',
      pauseMode: 'none',
    },
    disabledExtensions: [],
  };

  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      name1: '玩家',
      name2: '双姝',
      characters: [{ name: '双姝', description: '双女主设定' }],
      characterId: 0,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'v215-csrf' }),
      saveChat: async () => {},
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
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
  const extPanelContainer = doc.createElement('div');
  extPanelContainer.id = 'extensions_settings2';
  doc.body.appendChild(extPanelContainer);

  const mesEl1 = doc.createElement('div');
  mesEl1.className = 'mes';
  mesEl1.setAttribute('mesid', '1');
  const mesBtns1 = doc.createElement('div');
  mesBtns1.className = 'mes_buttons';
  mesEl1.appendChild(mesBtns1);
  const mesTextEl1 = doc.createElement('div');
  mesTextEl1.className = 'mes_text';
  const pStory1 = doc.createElement('p');
  pStory1.textContent = '她们靠在露台栏杆旁小声交谈。';
  mesTextEl1.appendChild(pStory1);
  const zbForum = doc.createElement('div');
  zbForum.setAttribute('data-zb-forum', '1');
  const zbPortal = doc.createElement('div');
  zbPortal.setAttribute('data-cf-slot-portal', 'zb_forum_cover');
  zbForum.appendChild(zbPortal);
  mesTextEl1.appendChild(zbForum);
  mesEl1.appendChild(mesTextEl1);
  chatEl.appendChild(mesEl1);

  const jobRunPayloads = [];
  const deferredResponses = [];
  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({
        ok: true,
        config: {
          activeEngine: 'comfyui',
          nai: { sizeMode: 'auto', width: 832, height: 1216 },
          comfyui: { baseUrl: 'http://127.0.0.1:8188', sizeMode: 'auto', width: 832, height: 1216 },
          llm: { slots: { writer: 'mock', step1: 'mock', step2: 'mock', step3: 'mock' } },
        },
        chains: [{ id: '2.5d串', name: '2.5d串' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      jobRunPayloads.push(body);
      const seq = jobRunPayloads.length;
      const slotId = body.slotGroupId || '';
      return new Promise((resolve) => {
        deferredResponses.push({
          slotGroupId: slotId,
          finish: () => resolve(new Response(JSON.stringify({
            ok: true,
            completed: true,
            jobId: `srv_v215_${seq}`,
            storyboard: {
              frames: [{
                frame_id: 'f1',
                title: slotId === 'zb_forum_cover' ? '论坛封面' : '主线剧情',
                anchor_quote: slotId === 'zb_forum_cover' ? '' : '她们靠在露台栏杆旁小声交谈。',
              }],
            },
            expandedFrames: [{
              frame_id: 'f1',
              base_caption: slotId === 'zb_forum_cover' ? '2girls, forum cover' : '2girls, balcony, night',
              char_captions: [],
              negative_prompt: 'lowres',
            }],
            images: [{
              id: `cf_v215_${slotId || 'main'}_${seq}`,
              imageId: `cf_v215_${slotId || 'main'}_${seq}`,
              cardSlug: 'shuangzhu_card',
              imageUrl: `/user/images/cineframe/shuangzhu_card/cf_v215_${slotId || 'main'}_${seq}.png`,
              engine: 'comfyui',
              seed: 215000 + seq,
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
        });
      });
    }
    if (urlStr.includes('/ack')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const parentWinMock = { SillyTavern: stObj };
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
    parent: parentWinMock,
    top: parentWinMock,
  };

  const bridgeCode = await fsp.readFile(path.resolve(__dirname, '../universal-script/cf-universal-bridge.js'), 'utf8');
  new Function(bridgeCode)();
  // 注册一个测试 Adapter，验证 drawSlot 时照常触发 Adapter.enrichContext 拿到 mvuStateSummary
  parentWinMock.CineFrame.registerCardAdapter({
    id: 'v215_test_adapter',
    match: () => true,
    enrichContext: (bundle) => ({
      ...bundle,
      mvuStateSummary: '角色A身穿礼服、角色B身穿风衣',
    }),
  });
  globalThis.window.CineFrame = parentWinMock.CineFrame;

  t.after(async () => {
    for (const d of deferredResponses) {
      try { d.finish(); } catch { /* ignore */ }
    }
    for (const jid of Array.from(idxMod.state.activeJobs.keys())) {
      await idxMod.cancelJobById(jid);
    }
    idxMod.teardownFloatingDock();
    idxMod.state.activeJobs.clear();
    idxMod.state.inlineErrors.clear();
    idxMod.state.autoDrawnKeys.clear();
    idxMod.state.eventsWired = false;
    idxMod.state.initialized = false;
    await new Promise((r) => setTimeout(r, 30));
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

  // 1. 公开 API 必须挂载到 window.CineFrame 与 topWin.CineFrame
  assert.equal(typeof globalThis.window.CineFrame?.drawSlot, 'function');
  assert.equal(typeof globalThis.window.CineFrame?.hasSlotImage, 'function');
  assert.equal(typeof globalThis.window.CineFrame?.isSlotRunning, 'function');
  assert.equal(typeof parentWinMock.CineFrame?.drawSlot, 'function');

  assert.equal(globalThis.window.CineFrame.hasSlotImage(1, 0, ''), false);
  assert.equal(globalThis.window.CineFrame.hasSlotImage(1, 0, 'zb_forum_cover'), false);

  // 2. 同楼并发：先触发默认主线槽 ''，运行期间再触发 'zb_forum_cover' 槽（不互锁）
  const mainDrawPromise = globalThis.window.CineFrame.drawSlot({ mesId: 1, swipeId: 0, slotGroupId: '' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(globalThis.window.CineFrame.isSlotRunning(1, 0, ''), true);
  assert.equal(globalThis.window.CineFrame.isSlotRunning(1, 0, 'zb_forum_cover'), false, '主线槽运行中不应阻塞具名封面槽');

  const coverDrawPromise = globalThis.window.CineFrame.drawSlot({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'zb_forum_cover',
    targetTextOverride: '星海论坛置顶帖封面：双姝夜间海边合影',
    sizeModeOverride: 'custom',
    widthOverride: 1216,
    heightOverride: 832,
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(globalThis.window.CineFrame.isSlotRunning(1, 0, 'zb_forum_cover'), true);
  assert.equal(jobRunPayloads.length, 2, '同一楼默认槽与封面槽必须能独立并行进入管线');

  // 再次对运行中的 'zb_forum_cover' 触发必须返回 duplicate: true
  const dupRes = await globalThis.window.CineFrame.drawSlot({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'zb_forum_cover',
  });
  assert.deepEqual(dupRes, { ok: false, duplicate: true });

  // 核验封面槽请求参数覆写 & Adapter 保留 & 全局配置零污染
  const coverPayload = jobRunPayloads.find((p) => p.slotGroupId === 'zb_forum_cover');
  assert.ok(coverPayload);
  assert.equal(coverPayload.targetText, '星海论坛置顶帖封面：双姝夜间海边合影');
  assert.equal(coverPayload.mvuStateSummary, '角色A身穿礼服、角色B身穿风衣', 'Adapter.enrichContext 必须照常触发');
  assert.equal(coverPayload.sizeMode, 'custom');
  assert.equal(coverPayload.width, 1216);
  assert.equal(coverPayload.height, 832);
  assert.equal(idxMod.state.serverConfig.nai.sizeMode, 'auto', '局部覆盖尺寸不得修改用户全局 serverConfig');

  // 释放两路生图响应并等待落盘 + DOM reconcile
  for (const d of deferredResponses) d.finish();
  const [mainRes, coverRes] = await Promise.all([mainDrawPromise, coverDrawPromise]);
  assert.equal(mainRes.ok, true);
  assert.equal(coverRes.ok, true);
  await new Promise((r) => setTimeout(r, 40));

  // 3. 验证 hasSlotImage 与多槽位共存
  assert.equal(globalThis.window.CineFrame.hasSlotImage(1, 0, ''), true);
  assert.equal(globalThis.window.CineFrame.hasSlotImage(1, 0, 'zb_forum_cover'), true);
  assert.equal(chatMessages[1].extra.cineframe.swipes['0'].slots.length, 2, '同楼必须同时保留主线槽与封面槽');

  // 4. 验证 isAuto 缓存命中
  const cachedRes = await globalThis.window.CineFrame.drawSlot({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'zb_forum_cover',
    isAuto: true,
  });
  assert.deepEqual(cachedRes, { ok: true, cached: true });
  assert.equal(jobRunPayloads.length, 2, 'isAuto 命中缓存后不得再发起请求');

  // 5. 验证 Portal 定点挂载、data-cf-portal-filled="1" 及防抽离
  const portalHost = zbPortal.querySelector('.cf-illust-host[data-cf-kind="slot"]');
  assert.ok(portalHost, 'zb_forum_cover 槽必须精准挂入 [data-cf-slot-portal="zb_forum_cover"] 内部');
  assert.equal(portalHost.dataset.cfSlotId, 'zb_forum_cover');
  assert.equal(portalHost.dataset.cfMountMode, 'portal');
  assert.equal(portalHost.dataset.cfVariant, 'embedded');
  assert.equal(zbPortal.getAttribute('data-cf-portal-filled'), '1');

  // 主线槽必须在论坛外侧，绝不掉进论坛或被论坛吞掉
  const allMesHosts = mesTextEl1.querySelectorAll('.cf-illust-host[data-cf-kind="slot"]');
  assert.equal(allMesHosts.length, 2);
  const mainHost = allMesHosts.find((h) => h.dataset.cfSlotId !== 'zb_forum_cover');
  assert.ok(mainHost);
  assert.equal(zbForum.contains(mainHost), false, '主线正文插图不得误插进论坛内部');

  // 多次 reconcile 后，portalHost 仍稳留在 zbPortal 内（防抽离）
  idxMod.scheduleReconcile();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(portalHost.parentElement, zbPortal, 'ensureHostClearOfTrailingFrontend 不得将 portal 内画框抽离');
  assert.equal(zbPortal.getAttribute('data-cf-portal-filled'), '1');

  // 6. 验证切换 Swipe 到尚无图的 Swipe 1 时，清理 host 并自动移除 data-cf-portal-filled
  chatMessages[1].swipe_id = 1;
  eventSource.emit('MESSAGE_SWIPED', 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(zbPortal.querySelector('.cf-illust-host[data-cf-kind="slot"]'), null);
  assert.equal(zbPortal.getAttribute('data-cf-portal-filled'), null, '无图 Swipe 时必须移除 data-cf-portal-filled 以回退拟态占位层');

  // 切回 Swipe 0 后恢复挂载
  chatMessages[1].swipe_id = 0;
  eventSource.emit('MESSAGE_SWIPED', 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(zbPortal.querySelector('.cf-illust-host[data-cf-kind="slot"]'));
  assert.equal(zbPortal.getAttribute('data-cf-portal-filled'), '1');

  // 7. 验证 compileForNai 支持 landscape 关键词编译为 1216x832
  const { compileForNai } = await import(pathToFileURL(path.resolve(__dirname, '../server-plugin/core/dialect-compiler.js')).href);
  const compiledLandscape = compileForNai(
    { frame_id: 'f_land', rating: 'S', base_caption: '2girls, sea', _sizeModeOverride: 'landscape' },
    null,
    { sizeMode: 'auto', width: 832, height: 1216 },
  );
  assert.equal(compiledLandscape.width, 1216);
  assert.equal(compiledLandscape.height, 832);
});

test('v2.1.5 Phase 1 回归：认卡去版本后缀 / 伴随媒介清洗与槽位隔离 / 重跑持久化与Portal清理 / Polisher群像与非人隔离 / Step3外部换装豁免', async (t) => {
  // 1. 认卡与世界书绑定支持剥离版本号后缀兜底匹配
  assert.equal(stripCardVersionSuffix('星海双姝录_v2.2.0.png'), '星海双姝录');
  assert.equal(stripCardVersionSuffix('星海双姝录 (v2.2.0)'), '星海双姝录');
  assert.equal(stripCardVersionSuffix('星海双姝录-2.2.0-beta'), '星海双姝录');
  assert.equal(stripCardVersionSuffix('绿皮车37小时'), '绿皮车37小时');

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-p1-wb-'));
  t.after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });
  const wbDir = path.join(tmpRoot, 'worldbooks');
  await fsp.mkdir(wbDir, { recursive: true });
  const userDirs = { cineframeDir: tmpRoot };

  await fsp.writeFile(
    path.join(wbDir, 'wb_star_base.json'),
    JSON.stringify({
      id: 'wb_star_base',
      name: '星海双姝录 · 绘图世界书',
      boundCards: ['星海双姝录'],
      cardAliases: [],
      entries: [],
    }),
    'utf8',
  );
  await fsp.writeFile(
    path.join(wbDir, 'wb_star_alias.json'),
    JSON.stringify({
      id: 'wb_star_alias',
      name: '别名测试书',
      boundCards: [],
      cardAliases: ['月海交响'],
      entries: [],
    }),
    'utf8',
  );
  await fsp.writeFile(
    path.join(wbDir, 'wb_star_exact.json'),
    JSON.stringify({
      id: 'wb_star_exact',
      name: '星海双姝录_v2.2.0 专属书',
      boundCards: [],
      cardAliases: [],
      entries: [],
    }),
    'utf8',
  );

  // 1a. 精确未命中时通过剥离版本后缀命中 boundCards: ["星海双姝录"]
  const resBoundVer = resolveWorldbooksForCard({
    cardSlug: '星海双姝录_v2.2.0',
    cardName: '星海双姝录_v2.2.0',
    cfg: {},
    userDirs,
  });
  assert.equal(resBoundVer.primaryBook?.id, 'wb_star_base');
  assert.equal(resBoundVer.matchReason, 'bound_card');

  const resBoundBaseName = resolveWorldbooksForCard({
    cardSlug: '星海双姝录_v2.2.0',
    cardName: '星海双姝录',
    cfg: {},
    userDirs,
  });
  assert.equal(resBoundBaseName.primaryBook?.id, 'wb_star_base');
  assert.equal(resBoundBaseName.matchReason, 'bound_card');

  // 1a-2. cardAliases 剥离版本后缀命中 alias_match
  const resAliasVer = resolveWorldbooksForCard({
    cardSlug: '月海交响_v3.0.1',
    cardName: '月海交响_v3.0.1',
    cfg: {},
    userDirs,
  });
  assert.equal(resAliasVer.primaryBook?.id, 'wb_star_alias');
  assert.equal(resAliasVer.matchReason, 'alias_match');

  // 1b. 精确映射第一优先级高于去版本兜底
  const resExactMap = resolveWorldbooksForCard({
    cardSlug: '星海双姝录_v2.2.0',
    cardName: '星海双姝录_v2.2.0',
    cfg: { cardWorldbookMap: { '星海双姝录_v2.2.0': 'wb_star_exact', '星海双姝录': 'wb_star_base' } },
    userDirs,
  });
  assert.equal(resExactMap.primaryBook?.id, 'wb_star_exact');
  assert.equal(resExactMap.matchReason, 'explicit_bind');

  // 1c. 显式解绑 __none__ 不被去版本兜底覆盖
  const resUnbound = resolveWorldbooksForCard({
    cardSlug: '星海双姝录_v2.2.0',
    cardName: '星海双姝录',
    cfg: { cardWorldbookMap: { '星海双姝录_v2.2.0': '__none__' } },
    userDirs,
  });
  assert.equal(resUnbound.primaryBook, null);
  assert.equal(resUnbound.matchReason, 'unbound_explicit');

  // 1d. 基名映射兜底命中 explicit_bind
  const resBaseMap = resolveWorldbooksForCard({
    cardSlug: '星海双姝录_v2.2.0',
    cardName: '星海双姝录_v2.2.0',
    cfg: { cardWorldbookMap: { '星海双姝录': 'wb_star_exact' } },
    userDirs,
  });
  assert.equal(resBaseMap.primaryBook?.id, 'wb_star_exact');
  assert.equal(resBaseMap.matchReason, 'explicit_bind');

  // 2 & 3. stripNoiseText / collectTurnContext / executePipeline 隔离 / 重跑持久化 / Portal 清理
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevFetch = globalThis.fetch;
  const prevRAF = globalThis.requestAnimationFrame;

  const { doc } = createMiniDomHarness();
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreateElement(tag);
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'innerHTML');
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,
      get() {
        return desc.get.call(this);
      },
      set(v) {
        desc.set.call(this, v);
        const html = String(v ?? '');
        if (html.includes('cf-card-mount') || html.includes('data-cf-act="reroll-seed"') || html.includes('data-cf-act="submit-patch"')) {
          this.children = [];
        }
        if (html.includes('cf-card-mount')) {
          const mount = doc.createElement('div');
          mount.className = 'cf-card-mount';
          this.appendChild(mount);
        }
        if (html.includes('data-cf-act="reroll-seed"')) {
          const rerollBtn = doc.createElement('button');
          rerollBtn.setAttribute('data-cf-act', 'reroll-seed');
          this.appendChild(rerollBtn);
          const togglePatchBtn = doc.createElement('button');
          togglePatchBtn.setAttribute('data-cf-act', 'toggle-patch');
          this.appendChild(togglePatchBtn);
        }
        if (html.includes('data-cf-act="submit-patch"')) {
          const patchInp = doc.createElement('input');
          patchInp.setAttribute('data-cf-patch-input', '');
          patchInp.value = '';
          this.appendChild(patchInp);
          const submitPatchBtn = doc.createElement('button');
          submitPatchBtn.setAttribute('data-cf-act', 'submit-patch');
          this.appendChild(submitPatchBtn);
        }
      },
    });
    el.click = function clickMock() {
      const list = this._listeners?.get('click') || [];
      for (const fn of [...list]) {
        fn({ type: 'click', target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
      }
    };
    el.focus = function focusMock() {};
    return el;
  };
  const eventHandlers = new Map();
  const eventSource = {
    on(evt, fn) {
      if (!eventHandlers.has(evt)) eventHandlers.set(evt, []);
      eventHandlers.get(evt).push(fn);
    },
    emit(evt, ...args) {
      for (const fn of [...(eventHandlers.get(evt) || [])]) fn(...args);
    },
  };

  const curChatId = 'chat_v215_p1_isolation';
  const chatMessages = [
    { is_user: false, mes: '前情提要：她们在雨夜老宅客厅喝热茶。', swipe_id: 0 },
    {
      is_user: false,
      is_system: false,
      mes: '她们在舞台后台整理琴谱。\n```论坛\n【置顶帖】网友热烈讨论\n```\n<div data-zb-forum="1">论坛HTML噪音</div>',
      swipe_id: 0,
      extra: {
        cineframe: {
          swipes: {
            0: {
              slots: [
                {
                  slotGroupId: '',
                  activeVersionId: 'v_prev',
                  versions: [{
                    id: 'v_prev',
                    imageUrl: '/user/images/prev_main.png',
                    storyboard: { frames: [{ frame_id: 'f0', title: '前情客厅喝茶', shot_size: 'medium shot' }] },
                  }],
                },
              ],
            },
          },
        },
      },
    },
  ];

  const extensionSettings = {
    'st-cineframe': {
      autoIllustrate: false,
      showFloatingDock: false,
      insertPosition: 'anchor',
      engineOverride: 'comfyui',
      pauseMode: 'none',
    },
    disabledExtensions: [],
  };

  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      name1: '玩家',
      name2: '双姝',
      characters: [{ name: '双姝', description: '双女主设定' }],
      characterId: 0,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'p1-csrf' }),
      saveChat: async () => {},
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
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
  const extPanelContainer = doc.createElement('div');
  extPanelContainer.id = 'extensions_settings2';
  doc.body.appendChild(extPanelContainer);

  const mesEl1 = doc.createElement('div');
  mesEl1.className = 'mes';
  mesEl1.setAttribute('mesid', '1');
  const mesBtns1 = doc.createElement('div');
  mesBtns1.className = 'mes_buttons';
  mesEl1.appendChild(mesBtns1);
  const mesTextEl1 = doc.createElement('div');
  mesTextEl1.className = 'mes_text';
  const pStory1 = doc.createElement('p');
  pStory1.textContent = '她们在舞台后台整理琴谱。';
  mesTextEl1.appendChild(pStory1);
  const zbForum = doc.createElement('div');
  zbForum.setAttribute('data-zb-forum', '1');
  const zbPortal = doc.createElement('div');
  zbPortal.setAttribute('data-cf-slot-portal', 'zb_forum_cover');
  const fallbackImg = doc.createElement('img');
  fallbackImg.setAttribute('src', 'fallback_temp.png');
  zbPortal.appendChild(fallbackImg);
  zbForum.appendChild(zbPortal);
  mesTextEl1.appendChild(zbForum);
  mesEl1.appendChild(mesTextEl1);
  chatEl.appendChild(mesEl1);

  const jobRunPayloads = [];
  let seqCounter = 0;
  const mockFetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({
        ok: true,
        config: {
          activeEngine: 'comfyui',
          nai: { sizeMode: 'auto', width: 832, height: 1216 },
          comfyui: { baseUrl: 'http://127.0.0.1:8188', sizeMode: 'auto', width: 832, height: 1216 },
          llm: { slots: { writer: 'mock', step1: 'mock', step2: 'mock', step3: 'mock' } },
        },
        chains: [{ id: '2.5d串', name: '2.5d串' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      jobRunPayloads.push(body);
      seqCounter += 1;
      return new Response(JSON.stringify({
        ok: true,
        completed: true,
        jobId: `srv_p1_${seqCounter}`,
        storyboard: { frames: [{ frame_id: 'f1', title: '论坛封面', anchor_quote: '' }] },
        expandedFrames: [{ frame_id: 'f1', base_caption: '2girls, forum cover', char_captions: [], negative_prompt: 'lowres' }],
        images: [{
          id: `cf_p1_${seqCounter}`,
          imageId: `cf_p1_${seqCounter}`,
          cardSlug: 'star_card',
          imageUrl: `/user/images/cineframe/star_card/cf_p1_${seqCounter}.png`,
          engine: 'comfyui',
          seed: 315000 + seqCounter,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const parentWinMock = { SillyTavern: stObj };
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
    parent: parentWinMock,
    top: parentWinMock,
  };

  const bridgeCode = await fsp.readFile(path.resolve(__dirname, '../universal-script/cf-universal-bridge.js'), 'utf8');
  new Function(bridgeCode)();

  const adapterReceivedBundles = [];
  let adapterKeepHistory = false;
  parentWinMock.CineFrame.registerCardAdapter({
    id: 'p1_test_adapter',
    match: () => true,
    enrichContext: (bundle) => {
      adapterReceivedBundles.push({
        slotGroupId: bundle.slotGroupId,
        targetTextOverride: bundle.targetTextOverride,
        isOverrideSlot: bundle.isOverrideSlot,
      });
      return {
        ...bundle,
        mvuStateSummary: '角色A礼服、角色B风衣',
        ...(adapterKeepHistory ? { keepHistoryOnOverride: true } : {}),
      };
    },
  });
  globalThis.window.CineFrame = parentWinMock.CineFrame;

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  sharedMod.resetRuntimeModeForTests();
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  idxMod.resetRuntimeModeForTests();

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
    await new Promise((r) => setTimeout(r, 30));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.Element = prevElProto;
    globalThis.fetch = prevFetch;
    globalThis.requestAnimationFrame = prevRAF;
  });

  // 2a. 验证 stripNoiseText 剥离伴随媒介围栏代码块、随场飘屏与论坛/弹幕 HTML 容器
  const noisySample = [
    '主线前段：星野和月见走进后台。',
    '```论坛\n【热帖】星海论坛热议\n楼层1：好漂亮\n```',
    '```弹幕公屏\n弹幕公屏刷屏\n```',
    '```弹幕\n弹幕测试\n```',
    '```档案\n角色档案摘要\n```',
    '  【飘屏·全服公告】欢迎来到演唱会现场',
    '<div data-zb-forum="1"><p>论坛帖子DOM内容</p></div>',
    '<section data-zb-dm-board="1"><div>弹幕墙DOM</div></section>',
    '<aside data-zb-dm-band="1">飘屏带DOM</aside>',
    '<div data-cf-slot-portal="zb_forum_cover"><img src="x.png" /></div>',
    '主线后段：灯光暗了下来。',
  ].join('\n');
  const cleanedText = globalThis.window.CineFrame.stripNoiseText(noisySample);
  assert.ok(cleanedText.includes('主线前段：星野和月见走进后台。'));
  assert.ok(cleanedText.includes('主线后段：灯光暗了下来。'));
  for (const leak of ['热帖', '弹幕公屏刷屏', '弹幕测试', '角色档案摘要', '飘屏·全服公告', '论坛帖子DOM内容', '弹幕墙DOM', '飘屏带DOM']) {
    assert.ok(!cleanedText.includes(leak), `stripNoiseText 必须剥离伴随媒介文本: ${leak}`);
  }

  idxMod.state.activeJobs.clear();
  idxMod.state.inlineErrors.clear();
  idxMod.state.autoDrawnKeys.clear();
  idxMod.state.eventsWired = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap();

  // 2b. drawSlot 触发具名覆写槽：验证 Adapter 上下文透传 + historyText/recentShots 隔离 + Portal 临时 img 清理 + slot 持久化
  const coverRes = await globalThis.window.CineFrame.drawSlot({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'zb_forum_cover',
    targetTextOverride: '星海论坛置顶帖：双姝排练室合影',
    sizeModeOverride: 'landscape',
    widthOverride: 1216,
    heightOverride: 832,
    characterScopeOverride: 'wb_enabled_focus',
  });
  assert.equal(coverRes.ok, true);
  await new Promise((r) => setTimeout(r, 40));

  assert.deepEqual(adapterReceivedBundles[0], {
    slotGroupId: 'zb_forum_cover',
    targetTextOverride: '星海论坛置顶帖：双姝排练室合影',
    isOverrideSlot: true,
  });
  assert.equal(jobRunPayloads[0].targetText, '星海论坛置顶帖：双姝排练室合影');
  assert.equal(jobRunPayloads[0].characterScope, 'wb_enabled_focus');
  assert.equal(jobRunPayloads[0].isSlotOverride, true);
  assert.equal(jobRunPayloads[0].historyText, '', '覆写槽默认不得注入前序主线历史');
  assert.deepEqual(jobRunPayloads[0].recentShots, [], '覆写槽不得继承主线前两镜 recentShots');
  assert.equal(jobRunPayloads[0].mvuStateSummary, '角色A礼服、角色B风衣', 'Adapter.enrichContext 必须保留透传');

  const coverSlot = chatMessages[1].extra.cineframe.swipes['0'].slots.find((s) => s.slotGroupId === 'zb_forum_cover');
  assert.ok(coverSlot);
  assert.equal(coverSlot.targetTextOverride, '星海论坛置顶帖：双姝排练室合影');
  assert.equal(coverSlot.sizeModeOverride, 'landscape');
  assert.equal(coverSlot.widthOverride, 1216);
  assert.equal(coverSlot.heightOverride, 832);
  assert.equal(coverSlot.characterScopeOverride, 'wb_enabled_focus');

  // Portal 临时回显 <img> 必须已被移除，只留 Shadow Host
  const nonHostImgs = zbPortal.children.filter((el) => el.tagName === 'IMG' && !el.classList.contains('cf-illust-host'));
  assert.equal(nonHostImgs.length, 0, '挂载 Shadow Host 后必须移除 portal 内临时 <img>');
  const portalHost = zbPortal.querySelector('.cf-illust-host[data-cf-kind="slot"]');
  assert.ok(portalHost);

  // 3. 点击重绘/微调按钮时，必须保留 slotGroupId 与覆写参数（不退回整楼正文竖图）
  const rerollBtn = portalHost.shadowRoot.querySelector('[data-cf-act="reroll-seed"]');
  assert.ok(rerollBtn);
  rerollBtn.click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(jobRunPayloads.length, 2);
  assert.equal(jobRunPayloads[1].slotGroupId, 'zb_forum_cover');
  assert.equal(jobRunPayloads[1].targetText, '星海论坛置顶帖：双姝排练室合影');
  assert.equal(jobRunPayloads[1].sizeMode, 'landscape');
  assert.equal(jobRunPayloads[1].width, 1216);
  assert.equal(jobRunPayloads[1].height, 832);
  assert.equal(jobRunPayloads[1].characterScope, 'wb_enabled_focus');
  assert.equal(jobRunPayloads[1].historyText, '');
  assert.deepEqual(jobRunPayloads[1].recentShots, []);

  // Adapter 显式设置 keepHistoryOnOverride: true 时允许保留 historyText
  adapterKeepHistory = true;
  const liveHost = zbPortal.querySelector('.cf-illust-host[data-cf-kind="slot"]');
  const togglePatchBtn = liveHost.shadowRoot.querySelector('[data-cf-act="toggle-patch"]');
  togglePatchBtn.click();
  const patchInp = liveHost.shadowRoot.querySelector('[data-cf-patch-input]');
  patchInp.value = '增加舞台聚光灯';
  const submitPatchBtn = liveHost.shadowRoot.querySelector('[data-cf-act="submit-patch"]');
  submitPatchBtn.click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(jobRunPayloads.length, 3);
  assert.equal(jobRunPayloads[2].slotGroupId, 'zb_forum_cover');
  assert.equal(jobRunPayloads[2].targetText, '星海论坛置顶帖：双姝排练室合影');
  assert.equal(jobRunPayloads[2].sizeMode, 'landscape');
  assert.ok(jobRunPayloads[2].historyText.includes('雨夜老宅客厅'), 'keepHistoryOnOverride: true 时应保留 historyText');

  // 4. Polisher：显式群像豁免单人删词 & 非人槽位跨轨 UC 隔离
  const groupSinglePolished = polishExpandedFrame({
    frame_id: 'p1_group_exempt',
    rating: 'S',
    base_caption: '1girl, 2boys, group, indoors',
    negative_extra: 'lowres',
    characters: [{ name: '白汐', prompt: 'girl, silver hair, blue eyes', uc: '' }],
  }, {
    cardArchive: { characters: [{ name: '白汐', gender: 'female', dna: 'silver hair, blue eyes' }] },
    promptFormat: 'mixed',
  });
  assert.match(groupSinglePolished.base_caption, /\b2boys\b/, '显式男性群像时单人槽不得剥离 2boys');
  assert.match(groupSinglePolished.base_caption, /\bgroup\b/, '显式男性群像时单人槽不得剥离 group');
  assert.ok(!/\bduo\b|\b2people\b/i.test(groupSinglePolished.negative_extra), '显式群像时不得向 negative_extra 压入 duo/2people');

  const pureSinglePolished = polishExpandedFrame({
    frame_id: 'p1_pure_single',
    rating: 'S',
    base_caption: '1girl, duo, couple, cafe',
    negative_extra: 'lowres',
    characters: [{ name: '白汐', prompt: 'girl, silver hair, blue eyes', uc: '' }],
  }, {
    cardArchive: { characters: [{ name: '白汐', gender: 'female', dna: 'silver hair, blue eyes' }] },
    promptFormat: 'mixed',
  });
  assert.ok(!/\bduo\b|\bcouple\b/i.test(pureSinglePolished.base_caption), '纯单人无群像信号时仍应剥离误加 duo/couple');
  assert.match(pureSinglePolished.negative_extra, /\bduo\b/);
  assert.match(pureSinglePolished.negative_extra, /\b2people\b/);

  const nonHumanSlotPolished = polishExpandedFrame({
    frame_id: 'p1_nonhuman',
    rating: 'S',
    base_caption: '2girls, horse, outdoors',
    negative_extra: 'lowres',
    characters: [
      { name: '白汐', prompt: 'girl, silver hair, blue eyes', uc: '' },
      { name: '墨璃', prompt: 'girl, black hair, red eyes', uc: '' },
      { name: 'stallion', prompt: 'horse, brown fur, yellow eyes', uc: '' },
    ],
  }, {
    cardArchive: {
      characters: [
        { name: '白汐', gender: 'female', dna: 'silver hair, blue eyes' },
        { name: '墨璃', gender: 'female', dna: 'black hair, red eyes' },
        { name: 'stallion', gender: 'other', dna: 'horse, yellow eyes' },
      ],
    },
    promptFormat: 'mixed',
  });
  assert.match(nonHumanSlotPolished.characters[0].uc, /\bblack hair\b/);
  assert.ok(!/\byellow eyes\b/i.test(nonHumanSlotPolished.characters[0].uc), '人类角色 UC 不得被注入非人槽瞳色');
  assert.ok(!/\bsilver hair\b|\bblack hair\b|\bblue eyes\b|\bred eyes\b/i.test(nonHumanSlotPolished.characters[2].uc), '非人槽不得被注入人类角色发瞳色');

  // 5. Step 3 外部换装豁免强塞 baseOutfits
  const outfitArchive = {
    characters: [
      {
        name: '林晚',
        gender: 'female',
        dna: 'black hair',
        outfits: [{ name: '日常白衬衫', rating: 'S', scene_hint: '办公室日常', tags: 'white shirt, skirt' }],
      },
      {
        name: '苏晴',
        gender: 'female',
        dna: 'blonde hair',
        outfits: [{ name: '学院风毛衣', rating: 'S', scene_hint: '校园图书馆', tags: 'sweater, plaid skirt' }],
      },
    ],
  };
  const sbTwoChars = {
    frames: [{
      frame_id: 'f_ext',
      rating: 'S',
      environment: { location: '夜色天台', atmosphere: '微风' },
      subjects: [
        { name: '林晚', wardrobe_plan: '黑色舞台演出服' },
        { name: '苏晴', wardrobe_plan: '浅色针织毛衣' },
      ],
    }],
  };

  // 5a. stateSummary 仅对林晚标明 [外部专属换装] 时，林晚豁免，苏晴仍匹配 baseOutfits
  const matchedStateExternal = collectMatchedDnaRecords(sbTwoChars, outfitArchive, 'X', {
    stateSummary: '林晚: [外部专属换装] 英文穿搭: black stage dress\n苏晴: 常规校服',
  });
  assert.equal(matchedStateExternal[0].matched_outfit, undefined, '林晚处于 [外部专属换装] 状态时不应强塞常服');
  assert.equal(matchedStateExternal[1].matched_outfit?.name, '学院风毛衣', '未穿外部换装的苏晴应正常匹配常服');

  // 5b. bestKeywordScore <= 0 且本轮 step3LoreBlock 已激活外部 outfit 词条时返回 null
  const matchedLoreExternal = collectMatchedDnaRecords(
    {
      frames: [{
        frame_id: 'f_lore',
        rating: 'S',
        environment: { location: '游轮甲板' },
        subjects: [{ name: '林晚', wardrobe_plan: '定制晚宴礼服' }],
      }],
    },
    outfitArchive,
    'X',
    {
      worldbookCtx: {
        step3LoreBlock: '[晚宴高定礼服] evening gown, velvet dress',
        activeSummary: {
          activatedLore: [{ id: 'l1', title: '晚宴高定礼服', category: 'outfit', injectStep3: true }],
        },
      },
    },
  );
  assert.equal(matchedLoreExternal[0].matched_outfit, undefined, '外部 outfit 词条已激活且未命中任何常服关键词时不应强塞 baseOutfits');

  // 5c. 常规无外部换装激活时，老卡仍照常返回默认首套常服兜底
  const matchedDefaultFallback = collectMatchedDnaRecords(
    {
      frames: [{
        frame_id: 'f_default',
        rating: 'S',
        environment: { location: '陌生场景' },
        subjects: [{ name: '林晚', wardrobe_plan: '随性便装' }],
      }],
    },
    outfitArchive,
    'X',
  );
  assert.equal(matchedDefaultFallback[0].matched_outfit?.name, '日常白衬衫', '常规无外部换装时必须保留默认常服兜底');
});

test('v2.1.6 专项：世界书已勾选白名单 + 取消勾选黑名单 + 双端联动 + Post-Step 2 硬守门 + 直装同步', async (t) => {
  // 1. 世界书名单提取、跨书同名保护与 isSmallRosterFallback 元数据
  const primaryBook = {
    id: 'wb_roster_main',
    name: '三姝演武',
    boundCards: ['tri_heroines'],
    playerEntry: {
      enabled: true,
      name: '陈默',
      gender: 'male',
      framePreference: 'auto',
      appearanceCn: '黑发青年',
      dnaTags: 'short black hair',
    },
    entries: [
      {
        id: 'c_qinghan',
        kind: 'character',
        enabled: true,
        name: '苏清寒',
        aliases: ['师尊', '清寒'],
        gender: 'female',
        triggerMode: 'character_present',
        appearanceCn: '银白长发，冷清凤眸',
        dnaTags: 'long silver hair, blue eyes, 1girl',
        baseOutfits: [{ label: '月白道袍', sceneHint: '日常', tagsEn: 'white hanfu', rating: 'S' }],
      },
      {
        id: 'c_linwan',
        kind: 'character',
        enabled: false,
        name: '林晚',
        aliases: ['晚晚', '师尊'], // 故意含与已启用角色苏清寒撞名的别名「师尊」
        gender: 'female',
        triggerMode: 'character_present',
        appearanceCn: '栗色长卷发',
        dnaTags: 'long brown hair, amber eyes, 1girl',
        baseOutfits: [],
      },
      {
        id: 'c_shenmo',
        kind: 'character',
        enabled: false,
        name: '沈墨',
        aliases: ['少主'],
        gender: 'male',
        triggerMode: 'character_present',
        appearanceCn: '黑发少年',
        dnaTags: 'black hair, 1boy',
        baseOutfits: [],
      },
    ],
  };
  const globalSameNameBook = {
    id: 'wb_global_collide',
    name: '全局撞名防护书',
    isGlobal: true,
    entries: [
      {
        id: 'g_qinghan_disabled',
        kind: 'character',
        enabled: false,
        name: '苏清寒',
        aliases: ['寒月仙子'],
        gender: 'female',
        triggerMode: 'character_present',
        dnaTags: 'silver hair',
      },
      {
        id: 'g_qinghan_dup_enabled',
        kind: 'character',
        enabled: true,
        name: '苏清寒',
        aliases: ['寒剑仙'],
        gender: 'female',
        triggerMode: 'character_present',
        dnaTags: 'silver hair',
      },
    ],
  };

  const wbCtxSmallFallback = activateWorldbookContext({
    primaryBook,
    globalBooks: [globalSameNameBook],
    matchReason: 'explicit_bind',
    input: {
      cardSlug: 'tri_heroines',
      cardName: '三姝演武',
      targetText: '庭院之中，晚辈们正在演练基础剑式，无人唤出师长姓名。',
    },
  });
  assert.equal(wbCtxSmallFallback.enabledRoster.length, 1);
  assert.equal(wbCtxSmallFallback.enabledRoster[0].name, '苏清寒');
  assert.ok(wbCtxSmallFallback.enabledRoster[0].aliases.includes('师尊'));
  assert.ok(wbCtxSmallFallback.enabledRoster[0].aliases.includes('寒剑仙'), '跨书同名启用应合并别名');
  assert.equal(wbCtxSmallFallback.disabledRoster.length, 2, '已启用的苏清寒在全局书中禁用条目不得进入 disabledRoster');
  const linwanDisabled = wbCtxSmallFallback.disabledRoster.find((r) => r.name === '林晚');
  assert.ok(linwanDisabled);
  assert.ok(!linwanDisabled.aliases.includes('师尊'), '与已启用角色撞名的别名「师尊」必须从禁用角色别名中剥离');
  assert.ok(linwanDisabled.aliases.includes('晚晚'));
  assert.equal(wbCtxSmallFallback.isSmallRosterFallback, true);
  assert.deepEqual(wbCtxSmallFallback.directMatchedCharacterNames, []);

  // 2. Step 2 Prompt 制导校验（白名单/黑名单/宁缺毋滥/isSmallRosterFallback）
  const s2SoloPrompt = buildStep2PromptPayload(
    {
      messageText: '长廊上苏清寒独自立于梅树下，不远处林晚与沈墨正在低声交谈。',
      triggerScope: 'wb_enabled_solo',
      maxFrames: 2,
    },
    wbCtxSmallFallback.resolvedArchive,
    {},
    '',
    wbCtxSmallFallback,
  );
  assert.match(s2SoloPrompt.userPrompt, /triggerScope: "wb_enabled_solo"/);
  assert.match(s2SoloPrompt.userPrompt, /出图角色白名单（纯净立绘档）: 苏清寒/);
  assert.match(s2SoloPrompt.userPrompt, /禁画角色黑名单（世界书已手动取消勾选）: 林晚\(别名:晚晚\)、沈墨\(别名:少主\)/);
  assert.match(s2SoloPrompt.userPrompt, /最大帧数\(2\)是上限而非定额/);
  assert.match(s2SoloPrompt.userPrompt, /在场真值预警/);
  assert.match(s2SoloPrompt.userPrompt, /自动收敛为镜头外第一人称或无脸局部 pov_ambient/);

  // 3. 双档差异验证（wb_enabled_solo vs wb_enabled_focus）与括号后缀/别名对齐
  const soloMultiFrame = enforceStoryboardCharacterScope(
    {
      skipped: false,
      frames: [
        {
          frame_id: 'f1',
          title: '梅下抚剑与旁人同框',
          subjects: [
            { name: '苏清寒（师尊）', gender: 'female', presence_mode: 'featured' },
            { name: '陈默', gender: 'male', presence_mode: 'featured' },
            { name: '路人师妹', gender: 'female', presence_mode: 'featured' },
            { name: '林晚', gender: 'female', presence_mode: 'featured' },
          ],
        },
        {
          frame_id: 'f2',
          title: '玩家单人思考特写',
          subjects: [
            { name: '陈默', gender: 'male', presence_mode: 'featured' },
          ],
        },
      ],
    },
    {
      triggerScope: 'wb_enabled_solo',
      worldbookCtx: wbCtxSmallFallback,
      cardArchive: wbCtxSmallFallback.resolvedArchive,
    },
  );
  assert.equal(soloMultiFrame.skipped, false);
  assert.equal(soloMultiFrame.frames.length, 1, 'wb_enabled_solo 必须整帧砍掉无白名单主角的 F2');
  assert.equal(soloMultiFrame.frames[0].frame_id, 'F1');
  assert.deepEqual(
    soloMultiFrame.frames[0].subjects.map((s) => `${s.name}:${s.presence_mode}`),
    ['苏清寒（师尊）:featured', '陈默:pov_ambient'],
    'wb_enabled_solo 必须剥离禁用角色与非白名单 featured 路人，并将 auto 玩家降为 pov_ambient',
  );

  // 验证留下带括号后缀的「苏清寒（师尊）」可在 Step 3 顺畅匹配 DNA
  const s3DnaMatched = collectMatchedDnaRecords(soloMultiFrame, wbCtxSmallFallback.resolvedArchive, 'X');
  assert.equal(s3DnaMatched.length, 2);
  assert.equal(s3DnaMatched[0].name, '苏清寒');
  assert.match(s3DnaMatched[0].dna, /long silver hair/);

  // 玩家设为 featured 且与白名单主角同框时允许保留，但无主角单人帧仍被砍
  const archivePlayerFeatured = {
    ...wbCtxSmallFallback.resolvedArchive,
    player: { ...wbCtxSmallFallback.resolvedArchive.player, framePreference: 'featured' },
    user_persona: { ...wbCtxSmallFallback.resolvedArchive.user_persona, default_mode: 'featured' },
  };
  const soloPlayerFeatured = enforceStoryboardCharacterScope(
    {
      skipped: false,
      frames: [
        {
          frame_id: 'f1',
          subjects: [
            { name: '苏清寒', gender: 'female', presence_mode: 'featured' },
            { name: '陈默', gender: 'male', presence_mode: 'featured' },
          ],
        },
        {
          frame_id: 'f2',
          subjects: [{ name: '陈默', gender: 'male', presence_mode: 'featured' }],
        },
      ],
    },
    { triggerScope: 'wb_enabled_solo', worldbookCtx: wbCtxSmallFallback, cardArchive: archivePlayerFeatured },
  );
  assert.equal(soloPlayerFeatured.frames.length, 1);
  assert.equal(soloPlayerFeatured.frames[0].subjects[1].presence_mode, 'featured');

  // wb_enabled_focus：允许非拉黑配角同框，但依然剔除 disabledRoster 并砍掉配角独立单人帧
  const focusRes = enforceStoryboardCharacterScope(
    {
      skipped: false,
      frames: [
        {
          frame_id: 'f1',
          subjects: [
            { name: '苏清寒', gender: 'female', presence_mode: 'featured' },
            { name: '路人师妹', gender: 'female', presence_mode: 'featured' },
            { name: '晚晚', gender: 'female', presence_mode: 'featured' }, // 林晚别名（禁用）
          ],
        },
        {
          frame_id: 'f2',
          subjects: [{ name: '路人师妹', gender: 'female', presence_mode: 'featured' }],
        },
      ],
    },
    { triggerScope: 'wb_enabled_focus', worldbookCtx: wbCtxSmallFallback, cardArchive: wbCtxSmallFallback.resolvedArchive },
  );
  assert.equal(focusRes.frames.length, 1);
  assert.deepEqual(
    focusRes.frames[0].subjects.map((s) => s.name),
    ['苏清寒', '路人师妹'],
    'wb_enabled_focus 应保留非拉黑同框配角，同时剔除禁用角色林晚别名',
  );

  // 4. 默认模式 all 下：黑名单（含括号后缀与别名）精确拦截，但书外新登场野生角色放行
  const defaultAllRes = enforceStoryboardCharacterScope(
    {
      skipped: false,
      frames: [
        {
          frame_id: 'f1',
          subjects: [{ name: '林晚（反派）', gender: 'female', presence_mode: 'featured' }],
        },
        {
          frame_id: 'f2',
          subjects: [{ name: '山野剑客', gender: 'male', presence_mode: 'featured' }],
        },
      ],
    },
    { triggerScope: 'all', worldbookCtx: wbCtxSmallFallback, cardArchive: wbCtxSmallFallback.resolvedArchive },
  );
  assert.equal(defaultAllRes.skipped, false);
  assert.equal(defaultAllRes.frames.length, 1, '默认模式应砍掉仅含禁用角色的 F1，保留书外野生角色 F2');
  assert.equal(defaultAllRes.frames[0].frame_id, 'F1');
  assert.equal(defaultAllRes.frames[0].subjects[0].name, '山野剑客');

  // 5. 未登场过滤后 0 帧自动翻转为 skipped: true；无书/0启用角色平滑回退 characters_only
  const allFilteredSkipped = enforceStoryboardCharacterScope(
    {
      skipped: false,
      frames: [
        { frame_id: 'f1', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] },
        { frame_id: 'f2', subjects: [{ name: '路人甲', gender: 'male', presence_mode: 'featured' }] },
      ],
    },
    { triggerScope: 'wb_enabled_solo', worldbookCtx: wbCtxSmallFallback, cardArchive: wbCtxSmallFallback.resolvedArchive },
  );
  assert.equal(allFilteredSkipped.skipped, true);
  assert.deepEqual(allFilteredSkipped.frames, []);
  assert.match(allFilteredSkipped.skip_reason, /自动跳过/);

  const rawCardScope = resolveEffectiveCharacterScope('wb_enabled_solo', { fallbackMode: 'raw_card', enabledRoster: [] });
  assert.equal(rawCardScope.effectiveScope, 'characters_only');
  assert.equal(rawCardScope.fallbackFromWbScope, true);

  const allDisabledBook = {
    id: 'wb_all_off',
    name: '全取消勾选书',
    entries: primaryBook.entries.map((e) => ({ ...e, enabled: false })),
  };
  const allDisabledCtx = activateWorldbookContext({
    primaryBook: allDisabledBook,
    globalBooks: [],
    matchReason: 'explicit_bind',
    input: { cardSlug: 'tri_off', cardName: '全关测试', targetText: '苏清寒与山野剑客在廊下擦肩。' },
  });
  const allDisabledScope = resolveEffectiveCharacterScope('wb_enabled_solo', allDisabledCtx);
  assert.equal(allDisabledScope.effectiveScope, 'characters_only');
  assert.equal(allDisabledScope.fallbackFromWbScope, true);
  const allDisabledEnforced = enforceStoryboardCharacterScope(
    {
      skipped: false,
      frames: [
        { frame_id: 'f1', subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }] },
        { frame_id: 'f2', subjects: [{ name: '山野剑客', gender: 'male', presence_mode: 'featured' }] },
      ],
    },
    { triggerScope: 'wb_enabled_solo', worldbookCtx: allDisabledCtx, cardArchive: allDisabledCtx.resolvedArchive },
  );
  assert.equal(allDisabledEnforced.frames.length, 1);
  assert.equal(allDisabledEnforced.frames[0].subjects[0].name, '山野剑客', '全员取消勾选回退 characters_only 后黑名单依然生效');

  // 6. Orchestrator 全管线短路（3人仅启1人 + maxFrames=2 -> 砍掉F2仅出1图；全过滤 -> skipped=true 零Step3/4调用）+ pause_step2 + parseStageOutput
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-wb-gate-'));
  const stRoot = path.join(tmpDir, 'st');
  const cineDir = path.join(stRoot, 'cineframe');
  await fsp.mkdir(path.join(cineDir, 'worldbooks'), { recursive: true });
  await fsp.writeFile(
    path.join(cineDir, 'worldbooks', 'wb_roster_main.json'),
    JSON.stringify(primaryBook, null, 2),
    'utf8',
  );

  let step2Count = 0;
  let step3Count = 0;
  let comfyCount = 0;
  let step2UserPromptSeen = '';
  let mockStep2Frames = [];

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/llm/v1/chat/completions') {
      const parsed = JSON.parse(bodyText);
      const allMsgs = (parsed.messages || []).map((m) => String(m?.content || '')).join('\n');
      if (allMsgs.includes('Visual Storyboard Director')) {
        step2Count += 1;
        step2UserPromptSeen = String(parsed.messages?.[parsed.messages.length - 1]?.content || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({ skipped: false, skip_reason: '', frames: mockStep2Frames }),
            },
          }],
        }));
        return;
      }
      step3Count += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              frames: [{
                frame_id: 'F1',
                rating: 'S',
                size: '832x1216',
                base_caption: 'rating:general, 1girl, solo, upper body, courtyard',
                characters: [{ name: '苏清寒', gender: 'female', prompt: 'girl, long silver hair, blue eyes, white hanfu' }],
                negative_extra: 'lowres',
              }],
            }),
          },
        }],
      }));
      return;
    }
    if (req.url === '/comfy/object_info/CheckpointLoaderSimple') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['NoobAI-XL-v1.1.safetensors']] } } } }));
      return;
    }
    if (req.url === '/comfy/object_info/KSampler') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ KSampler: { input: { required: { sampler_name: [['euler_ancestral']], scheduler: [['normal', 'karras']] } } } }));
      return;
    }
    if (req.url === '/comfy/queue') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.url === '/comfy/prompt') {
      comfyCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: `p_${comfyCount}` }));
      return;
    }
    if (req.url.startsWith('/comfy/history/')) {
      const pid = req.url.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        [pid]: {
          status: { status_str: 'success', completed: true },
          outputs: { 9: { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } },
        },
      }));
      return;
    }
    if (req.url.startsWith('/comfy/view')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(createValidPngBuffer(64, 64));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;

  const userDirs = {
    userRoot: stRoot,
    cineframeDir: cineDir,
    imagesBaseDir: path.join(stRoot, 'images', 'cineframe'),
  };
  const baseCfg = {
    schemaVersion: 4,
    activeEngine: 'comfyui',
    triggerScope: 'wb_enabled_solo',
    cardWorldbookMap: { tri_heroines: 'wb_roster_main' },
    comfyui: { baseUrl: `http://127.0.0.1:${port}/comfy`, workflowMode: 'builtin', steps: 20, cfg: 6 },
    llm: {
      activeProfileId: 'mock_llm',
      profiles: [{ id: 'mock_llm', name: 'Mock', providerId: 'openai_compat', protocol: 'openai', baseUrl: `http://127.0.0.1:${port}/llm/v1`, apiKey: 'k', model: 'm' }],
      slots: { step1: 'mock_llm', writer: 'mock_llm', step2: 'mock_llm', step3: 'mock_llm' },
    },
  };
  await fsp.writeFile(path.join(cineDir, 'config.json'), JSON.stringify(baseCfg, null, 2), 'utf8');

  const { router, server: appServer } = createMiniExpressRouter(userDirs);
  await plugin.init(router);
  const appBase = await startServer(appServer);

  t.after(async () => {
    await plugin.exit();
    appServer.closeAllConnections?.();
    mockServer.closeAllConnections?.();
    await Promise.all([
      new Promise((resolve) => appServer.close(resolve)),
      new Promise((resolve) => mockServer.close(resolve)),
    ]);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const api = async (subPath, opts = {}) => {
    const res = await fetch(`${appBase}/api/plugins/cineframe${subPath}`, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    return { statusCode: res.status, data: await res.json() };
  };

  // 6a. 2帧输入（F1 苏清寒，F2 未勾选的林晚） -> 确定性砍掉 F2，仅 1 帧进入 Step 3/4
  mockStep2Frames = [
    {
      frame_id: 'f1',
      title: '清寒立于廊下',
      anchor_quote: '苏清寒站在檐下。',
      rating: 'S',
      size: '832x1216',
      subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }],
    },
    {
      frame_id: 'f2',
      title: '林晚在院中练剑',
      anchor_quote: '林晚独自在院中练剑。',
      rating: 'S',
      size: '832x1216',
      subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }],
    },
  ];
  const run1 = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'tri_heroines',
      cardName: '三姝演武',
      targetText: '苏清寒站在檐下。林晚独自在院中练剑。',
      maxFrames: 2,
      characterScope: 'wb_enabled_solo',
      wait: true,
    },
  });
  assert.equal(run1.statusCode, 200);
  assert.equal(run1.data.completed, true);
  assert.equal(run1.data.storyboard.frames.length, 1);
  assert.equal(run1.data.storyboard.frames[0].frame_id, 'F1');
  assert.equal(step2Count, 1);
  assert.equal(step3Count, 1);
  assert.equal(comfyCount, 1, '被砍掉的 F2 绝不进入 Step 4 生图');
  assert.match(step2UserPromptSeen, /出图角色白名单（纯净立绘档）: 苏清寒/);

  // 6b. 仅非选中角色登场 -> 0 帧后整楼 skipped: true 且零 Step 3 / Step 4 消耗
  step3Count = 0;
  comfyCount = 0;
  mockStep2Frames = [
    {
      frame_id: 'f1',
      title: '林晚与沈墨交谈',
      anchor_quote: '林晚与沈墨低声商议。',
      rating: 'S',
      size: '832x1216',
      subjects: [
        { name: '林晚', gender: 'female', presence_mode: 'featured' },
        { name: '沈墨', gender: 'male', presence_mode: 'featured' },
      ],
    },
  ];
  const runSkip = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'tri_heroines',
      cardName: '三姝演武',
      targetText: '林晚与沈墨低声商议。',
      maxFrames: 2,
      characterScope: 'wb_enabled_solo',
      wait: true,
    },
  });
  assert.equal(runSkip.statusCode, 200);
  assert.equal(runSkip.data.skipped, true);
  assert.equal(runSkip.data.storyboard.frames.length, 0);
  assert.equal(step3Count, 0, '硬守门转 skipped 后绝不调用 Step 3');
  assert.equal(comfyCount, 0, '硬守门转 skipped 后绝不调用 Step 4');

  // 6c. pauseMode === 'after_step2' 审片面板收到的也是洗净后的分镜单
  mockStep2Frames = [
    {
      frame_id: 'f1',
      title: '清寒独坐',
      anchor_quote: '苏清寒独坐石阶。',
      rating: 'S',
      size: '832x1216',
      subjects: [
        { name: '苏清寒', gender: 'female', presence_mode: 'featured' },
        { name: '林晚', gender: 'female', presence_mode: 'featured' },
      ],
    },
    {
      frame_id: 'f2',
      title: '沈墨背影',
      anchor_quote: '沈墨转身离去。',
      rating: 'S',
      size: '832x1216',
      subjects: [{ name: '沈墨', gender: 'male', presence_mode: 'featured' }],
    },
  ];
  const runPaused = await api('/jobs/run', {
    method: 'POST',
    body: {
      cardSlug: 'tri_heroines',
      cardName: '三姝演武',
      targetText: '苏清寒独坐石阶。沈墨转身离去。',
      stopAfterStep: 2,
      characterScope: 'wb_enabled_solo',
      wait: true,
    },
  });
  assert.equal(runPaused.data.status, 'paused');
  assert.equal(runPaused.data.storyboard.frames.length, 1);
  assert.deepEqual(runPaused.data.storyboard.frames[0].subjects.map((s) => s.name), ['苏清寒']);

  // 6d. /stages/parse-output (tavern_host Step 2 API) 同样过硬守门
  const parsedStage2 = await api('/stages/parse-output', {
    method: 'POST',
    body: {
      stage: 2,
      cardSlug: 'tri_heroines',
      cardName: '三姝演武',
      targetText: '林晚独自练剑。',
      characterScope: 'wb_enabled_solo',
      rawOutput: JSON.stringify({
        skipped: false,
        frames: [{ frame_id: 'f1', anchor_quote: '林晚独自练剑。', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] }],
      }),
    },
  });
  assert.equal(parsedStage2.statusCode, 200);
  assert.equal(parsedStage2.data.skipped, true);
  assert.equal(parsedStage2.data.storyboard.frames.length, 0);

  // 7. 直装端 local-backend + cineframe-core.bundle.js 同步验证
  const stFiles = new Map();
  const mockLocalFetch = async (input, init = {}) => {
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
    return new Response('Not Found', { status: 404 });
  };
  const { createLocalBackend } = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/local-backend.js')).href);
  const localBackend = createLocalBackend({ fetchImpl: mockLocalFetch });
  await localBackend.initLocalBackend();
  await localBackend.dispatchApiRequest('/config', {
    method: 'POST',
    body: { triggerScope: 'wb_enabled_solo', cardWorldbookMap: { tri_heroines: 'wb_roster_main' } },
  });
  const localCfg = await localBackend.dispatchApiRequest('/config', { method: 'GET' });
  assert.equal(localCfg.config.triggerScope, 'wb_enabled_solo', 'bundle 与 local-backend 必须保留新枚举 wb_enabled_solo');
  await localBackend.dispatchApiRequest('/worldbooks', { method: 'POST', body: primaryBook });
  await localBackend.dispatchApiRequest('/worldbooks/bind', {
    method: 'POST',
    body: { cardSlug: 'tri_heroines', cardName: '三姝演武', bookId: 'wb_roster_main', action: 'bind' },
  });
  const localStage2 = await localBackend.dispatchApiRequest('/stages/parse-output', {
    method: 'POST',
    body: {
      stage: 2,
      cardSlug: 'tri_heroines',
      cardName: '三姝演武',
      targetText: '林晚在院中练剑。',
      characterScope: 'wb_enabled_solo',
      rawOutput: JSON.stringify({
        skipped: false,
        frames: [
          { frame_id: 'f1', anchor_quote: '林晚在院中练剑。', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] },
          { frame_id: 'f2', anchor_quote: '苏清寒站在廊下。', subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }] },
        ],
      }),
    },
  });
  assert.equal(localStage2.skipped, false);
  assert.equal(localStage2.storyboard.frames.length, 1);
  assert.equal(localStage2.storyboard.frames[0].subjects[0].name, '苏清寒');

  // 8. 前端 shared.js / tab-director.js / tab-worldbook.js 双端联动与零 Emoji 校验
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  const dirMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-director.js')).href);
  const wbMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-worldbook.js')).href);

  assert.equal(sharedMod.CHARACTER_SCOPE_OPTIONS.length, 6);
  assert.equal(sharedMod.DEFAULT_LOCAL_PREFS.prevGeneralCharacterScope, 'all');
  assert.equal(sharedMod.normalizeCharacterScope('female_present'), 'female_only');
  assert.equal(sharedMod.normalizeCharacterScope('wb_enabled_focus'), 'wb_enabled_focus');

  let savePrefsCount = 0;
  let renderCount = 0;
  const prefsState = { ...sharedMod.DEFAULT_LOCAL_PREFS, characterScope: 'female_only', prevGeneralCharacterScope: 'female_only' };
  const fakeUiCtx = {
    deps: {},
    getState: () => ({
      activeJobs: new Map(),
      inlineErrors: new Map(),
      worldbooks: [primaryBook],
      editingWorldbook: primaryBook,
      activeWorldbook: primaryBook,
      activeWorldbookMatchReason: 'explicit_bind',
      currentCardBundle: { cardSlug: 'tri_heroines', cardName: '三姝演武', worldbookEntries: [] },
      writerKnowledgeModules: [],
    }),
    getPrefs: () => prefsState,
    savePrefs: () => { savePrefsCount += 1; },
    getServerConfig: () => ({ activeEngine: 'nai', chains: [], nai: {}, comfyui: {}, llm: { profiles: [], slots: {} } }),
    saveServerConfig: async () => ({ ok: true }),
    getActiveEngine: () => 'nai',
    getAllChains: () => [],
    getActiveChain: () => ({ id: '2.5d串', name: '2.5D' }),
    getActiveChain: () => ({ id: 'none', name: '不使用画师串' }),
    getWriterPresetsAll: () => [{ id: 'builtin_writer_standard', name: '标准', builtin: true }],
    getActiveWriterPreset: () => ({ id: 'builtin_writer_standard', name: '标准', builtin: true }),
    resolveSlotLabel: () => '酒馆主接口',
    resolveSizeLabel: () => '智能随分镜',
    showToast: () => {},
    announce: () => {},
    render: () => { renderCount += 1; },
    syncHeader: () => {},
  };

  const dirTab = dirMod.createDirectorTab(fakeUiCtx);
  const wbTab = wbMod.createWorldbookTab(fakeUiCtx);
  const dirHtmlOff = dirTab.render();
  assert.match(dirHtmlOff, /value="wb_enabled_solo"/);
  assert.match(dirHtmlOff, /value="wb_enabled_focus"/);
  const wbHtmlOff = wbTab.render();
  assert.match(wbHtmlOff, /仅绘制已勾选角色/);
  assert.ok(!wbHtmlOff.includes('data-cf-wb-scope-mode'), '关闭开关时不显示两档分段按钮');

  // 通过真实 wire() 交互验证双端联动与 prevGeneralCharacterScope 保存/恢复
  const makeMiniNode = (dataset = {}, initProps = {}) => {
    const listeners = new Map();
    return {
      dataset,
      ...initProps,
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      trigger(evt, extra = {}) {
        for (const fn of (listeners.get(evt) || [])) {
          fn({ target: this, currentTarget: this, preventDefault() {}, ...extra });
        }
      },
    };
  };
  const toggleNode = makeMiniNode({}, { checked: false });
  const soloBtnNode = makeMiniNode({ cfWbScopeMode: 'wb_enabled_solo' });
  const focusBtnNode = makeMiniNode({ cfWbScopeMode: 'wb_enabled_focus' });
  const wbRootStub = {
    querySelector(sel) {
      if (sel === '[data-cf-wb-scope-toggle]') return toggleNode;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-cf-wb-scope-mode]') return [soloBtnNode, focusBtnNode];
      return [];
    },
  };
  wbTab.wire(wbRootStub);

  // 开启世界书开关 -> 保存 female_only 到 prevGeneralCharacterScope，切到 wb_enabled_solo
  toggleNode.checked = true;
  toggleNode.trigger('change');
  assert.equal(prefsState.prevGeneralCharacterScope, 'female_only');
  assert.equal(prefsState.characterScope, 'wb_enabled_solo');
  assert.equal(savePrefsCount, 1);
  assert.equal(renderCount, 1);

  const wbHtmlOn = wbTab.render();
  assert.match(wbHtmlOn, /data-cf-wb-scope-mode="wb_enabled_solo" aria-pressed="true"/);
  assert.match(wbHtmlOn, /data-cf-wb-scope-mode="wb_enabled_focus" aria-pressed="false"/);
  assert.match(wbHtmlOn, /当前仅绘制已勾选的 1\/3 名角色/);
  const dirHtmlOn = dirTab.render();
  assert.match(dirHtmlOn, /<option value="wb_enabled_solo" selected>/, '切回总控页签时下拉框自动同步为 wb_enabled_solo');

  // 切换到允许同框分段按钮 -> wb_enabled_focus
  focusBtnNode.trigger('click');
  assert.equal(prefsState.characterScope, 'wb_enabled_focus');
  assert.equal(savePrefsCount, 2);
  assert.equal(renderCount, 2);
  assert.match(dirTab.render(), /<option value="wb_enabled_focus" selected>/);

  // 关闭世界书开关 -> 恢复此前常规范围 female_only
  toggleNode.checked = false;
  toggleNode.trigger('change');
  assert.equal(prefsState.characterScope, 'female_only');
  assert.equal(savePrefsCount, 3);
  assert.equal(renderCount, 3);
  assert.match(dirTab.render(), /<option value="female_only" selected>/, '关闭世界书开关后应恢复此前常规范围');

  // 在总控页签切换常规选项 -> 同步更新 prevGeneralCharacterScope
  const dirSelectNode = makeMiniNode({ cfDirPref: 'characterScope' }, { value: 'male_only' });
  const dirRootStub = {
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === '[data-cf-dir-pref]') return [dirSelectNode];
      return [];
    },
  };
  dirTab.wire(dirRootStub);
  dirSelectNode.trigger('change');
  assert.equal(prefsState.characterScope, 'male_only');
  assert.equal(prefsState.prevGeneralCharacterScope, 'male_only');

  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.ok(!emojiRe.test(wbHtmlOn), '世界书新增联动 UI 严禁出现 Emoji');
  assert.ok(!emojiRe.test(dirHtmlOn), '总控页签新增选项严禁出现 Emoji');
});

test('disembodied 局部构图：负面冲突豁免与单女主群像交互保真', () => {
  const sampleNeg = 'lowres, nsfw, explicit, disconnected limbs, disconnected limb, disembodied limb, disembodied limbs, disembodied hand, disembodied hands, floating limbs, floating limb, bad anatomy';

  // 1. 正向无 disembodied 且为 S 级：保留 disconnected limbs 与 nsfw
  const negNormalS = filterNegativeConflictsForRating(sampleNeg, {
    rating: 'S',
    positiveText: '1girl, solo, holding camera, indoors',
  });
  assert.match(negNormalS, /\bdisconnected limbs\b/);
  assert.match(negNormalS, /\bnsfw\b/);

  // 2. 正向含 disembodied hand（S 级）：精准剥离断连肢体拦截词，同时保留 nsfw/explicit
  const negDisembodiedS = filterNegativeConflictsForRating(sampleNeg, {
    rating: 'S',
    positiveText: '1girl, disembodied hand, holding camera, indoors',
  });
  assert.ok(!/\b(?:disconnected limbs?|disembodied limbs?|disembodied hands?|floating limbs?)\b/i.test(negDisembodiedS));
  assert.match(negDisembodiedS, /\bnsfw\b/);
  assert.match(negDisembodiedS, /\bexplicit\b/);
  assert.match(negDisembodiedS, /\blowres\b/);

  // 3. 正向含 disembodied hand（X 级）：剥离断连肢体拦截词的同时叠加剥离 nsfw/explicit
  const negDisembodiedX = filterNegativeConflictsForRating(sampleNeg, {
    rating: 'X',
    positiveText: '1girl, disembodied hand, indoors',
  });
  assert.ok(!/\b(?:disconnected limbs?|disembodied limbs?|disembodied hands?|floating limbs?)\b/i.test(negDisembodiedX));
  assert.ok(!/\b(?:nsfw|explicit)\b/i.test(negDisembodiedX));
  assert.match(negDisembodiedX, /\blowres\b/);

  // 4. Polisher：单角色槽搭配 disembodied hand/limb 与 crowd/silhouette 时完整保留且不误塞 duo/2people
  const disembodiedPolished = polishExpandedFrame({
    frame_id: 'disembodied_single_slot',
    rating: 'X',
    base_caption: '1girl, disembodied hand, disembodied limb, crowd, silhouette, indoors',
    negative_extra: 'lowres',
    characters: [{ name: '白汐', prompt: 'girl, silver hair, blue eyes', uc: '' }],
  }, {
    cardArchive: { characters: [{ name: '白汐', gender: 'female', dna: 'silver hair, blue eyes' }] },
    promptFormat: 'mixed',
  });
  assert.match(disembodiedPolished.base_caption, /\bdisembodied hand\b/);
  assert.match(disembodiedPolished.base_caption, /\bdisembodied limb\b/);
  assert.match(disembodiedPolished.base_caption, /\bcrowd\b/);
  assert.match(disembodiedPolished.base_caption, /\bsilhouette\b/);
  assert.ok(!/\bduo\b|\b2people\b/i.test(disembodiedPolished.negative_extra));

  // 5. Polisher：单角色槽搭配 surrounded by 与 threesome 时同样识别为显式群像语境
  const surroundedPolished = polishExpandedFrame({
    frame_id: 'surrounded_single_slot',
    rating: 'X',
    base_caption: '1girl, surrounded by silhouette, threesome, indoors',
    negative_extra: 'lowres',
    characters: [{ name: '白汐', prompt: 'girl, silver hair, blue eyes', uc: '' }],
  }, {
    cardArchive: { characters: [{ name: '白汐', gender: 'female', dna: 'silver hair, blue eyes' }] },
    promptFormat: 'mixed',
  });
  assert.match(surroundedPolished.base_caption, /\bsurrounded by silhouette\b/);
  assert.match(surroundedPolished.base_caption, /\bthreesome\b/);
  assert.ok(!/\bduo\b|\b2people\b/i.test(surroundedPolished.negative_extra));
});

test('单楼上限 1~4 张全链路验证（UI 四档分段 + 偏好清洗 + Step2/Step3 max_tokens 保底 + 4 帧出图与过滤）', async (t) => {
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  const dirMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-director.js')).href);

  // 1. normalizeMaxFrames 清洗与 tab-director 四档按钮渲染交互
  assert.equal(sharedMod.normalizeMaxFrames(undefined, 1), 1);
  assert.equal(sharedMod.normalizeMaxFrames(0, 1), 1);
  assert.equal(sharedMod.normalizeMaxFrames(3, 1), 3);
  assert.equal(sharedMod.normalizeMaxFrames(4, 1), 4);
  assert.equal(sharedMod.normalizeMaxFrames(9, 1), 4);

  const prefsState = { ...sharedMod.DEFAULT_LOCAL_PREFS, maxFrames: 1 };
  let saveCalls = 0;
  const dirTab = dirMod.createDirectorTab({
    deps: {},
    getState: () => ({ activeJobs: new Map(), inlineErrors: new Map() }),
    getPrefs: () => prefsState,
    savePrefs: () => { saveCalls += 1; },
    getServerConfig: () => ({ activeEngine: 'nai', chains: [], nai: {}, comfyui: {}, llm: { profiles: [], slots: {} } }),
    saveServerConfig: async () => ({ ok: true }),
    getActiveEngine: () => 'nai',
    getAllChains: () => [],
    getActiveChain: () => ({ id: '2.5d串', name: '2.5D' }),
    getActiveChain: () => ({ id: 'none', name: '不使用画师串' }),
    resolveSlotLabel: () => '酒馆主接口',
    resolveSizeLabel: () => '智能随分镜',
    showToast: () => {},
    announce: () => {},
    render: () => {},
    syncHeader: () => {},
  });

  const html1 = dirTab.render();
  for (const n of [1, 2, 3, 4]) {
    assert.match(html1, new RegExp(`data-cf-dir-seg="maxFrames" data-val="${n}"`));
  }
  const makeBtn = (val) => {
    const ls = [];
    return {
      dataset: { cfDirSeg: 'maxFrames', val: String(val) },
      addEventListener(evt, fn) { if (evt === 'click') ls.push(fn); },
      click() { ls.forEach((fn) => fn({ currentTarget: this })); },
    };
  };
  const btn3 = makeBtn(3);
  const btn4 = makeBtn(4);
  dirTab.wire({
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-cf-dir-seg]' ? [btn3, btn4] : []),
  });
  btn3.click();
  assert.equal(prefsState.maxFrames, 3);
  assert.equal(saveCalls, 1);
  assert.match(dirTab.render(), /data-cf-dir-seg="maxFrames" data-val="3" aria-pressed="true"/);
  btn4.click();
  assert.equal(prefsState.maxFrames, 4);
  assert.equal(saveCalls, 2);
  assert.match(dirTab.render(), /data-cf-dir-seg="maxFrames" data-val="4" aria-pressed="true"/);

  // 2. 服务端 normalizeConfig / normalizeStoryboardPlan 放开 1~4 帧
  const normCfg4 = normalizeConfig({ runtime: { maxImagesPerTurn: 4 } });
  assert.equal(normCfg4.runtime.maxImagesPerTurn, 4);
  const normCfgClamp = normalizeConfig({ runtime: { maxImagesPerTurn: 8 } });
  assert.equal(normCfgClamp.runtime.maxImagesPerTurn, 4);

  // 3. 端到端 4 帧管线 + max_tokens 动态保底验证 + 4 帧砍 2 帧保 2 帧
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-max4-'));
  const stRoot = path.join(tmpDir, 'st');
  const cineDir = path.join(stRoot, 'cineframe');
  await fsp.mkdir(path.join(cineDir, 'worldbooks'), { recursive: true });

  const book4 = {
    id: 'wb_max4',
    name: '四帧测试书',
    boundCards: ['quad_card'],
    entries: [
      {
        id: 'c_su',
        kind: 'character',
        enabled: true,
        name: '苏清寒',
        gender: 'female',
        triggerMode: 'keyword',
        dnaTags: 'long silver hair, blue eyes',
        defaultUc: 'short hair',
      },
      {
        id: 'c_lin',
        kind: 'character',
        enabled: false,
        name: '林晚',
        gender: 'female',
        triggerMode: 'keyword',
        dnaTags: 'short black hair, red eyes',
        defaultUc: 'long hair',
      },
    ],
  };
  await fsp.writeFile(path.join(cineDir, 'worldbooks', 'wb_max4.json'), JSON.stringify(book4, null, 2), 'utf8');

  const step2MaxTokensSeen = [];
  const step3MaxTokensSeen = [];
  let comfyPromptCount = 0;
  let mockSbFrames = [];
  let mockExpFrames = [];

  const mockSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/llm/v1/chat/completions') {
      const parsed = JSON.parse(bodyText);
      const msgsText = (parsed.messages || []).map((m) => String(m?.content || '')).join('\n');
      if (msgsText.includes('Visual Storyboard Director')) {
        step2MaxTokensSeen.push(parsed.max_tokens);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ skipped: false, frames: mockSbFrames }) } }],
        }));
        return;
      }
      step3MaxTokensSeen.push(parsed.max_tokens);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ frames: mockExpFrames }) } }],
      }));
      return;
    }
    if (req.url === '/comfy/object_info/CheckpointLoaderSimple') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['NoobAI-XL-v1.1.safetensors']] } } } }));
      return;
    }
    if (req.url === '/comfy/object_info/KSampler') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ KSampler: { input: { required: { sampler_name: [['euler_ancestral']], scheduler: [['normal']] } } } }));
      return;
    }
    if (req.url === '/comfy/queue') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.url === '/comfy/prompt') {
      comfyPromptCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: `q_${comfyPromptCount}` }));
      return;
    }
    if (req.url.startsWith('/comfy/history/')) {
      const pid = req.url.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        [pid]: {
          status: { status_str: 'success', completed: true },
          outputs: { 9: { images: [{ filename: `${pid}.png`, subfolder: '', type: 'output' }] } },
        },
      }));
      return;
    }
    if (req.url.startsWith('/comfy/view')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(createValidPngBuffer(64, 64));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const port = mockSrv.address().port;
  const userDirs = {
    userRoot: stRoot,
    cineframeDir: cineDir,
    imagesBaseDir: path.join(stRoot, 'images', 'cineframe'),
  };
  await fsp.writeFile(path.join(cineDir, 'config.json'), JSON.stringify({
    schemaVersion: 4,
    activeEngine: 'comfyui',
    triggerScope: 'wb_enabled_solo',
    cardWorldbookMap: { quad_card: 'wb_max4' },
    comfyui: { baseUrl: `http://127.0.0.1:${port}/comfy`, workflowMode: 'builtin', steps: 20, cfg: 6 },
    llm: {
      activeProfileId: 'mock_llm',
      profiles: [{
        id: 'mock_llm',
        name: 'Mock',
        providerId: 'openai_compat',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/llm/v1`,
        apiKey: 'k',
        model: 'gpt-4.1',
        maxTokens: 2400,
        lockMaxTokens: false,
      }],
      slots: { step1: 'mock_llm', writer: 'mock_llm', step2: 'mock_llm', step3: 'mock_llm' },
    },
  }, null, 2), 'utf8');

  const { router, server: appSrv } = createMiniExpressRouter(userDirs);
  await plugin.init(router);
  const appBase = await startServer(appSrv);
  t.after(async () => {
    await plugin.exit();
    appSrv.closeAllConnections?.();
    mockSrv.closeAllConnections?.();
    await Promise.all([
      new Promise((resolve) => appSrv.close(resolve)),
      new Promise((resolve) => mockSrv.close(resolve)),
    ]);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const api = async (subPath, body) => {
    const res = await fetch(`${appBase}/api/plugins/cineframe${subPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { statusCode: res.status, data: await res.json() };
  };

  // 3a. 4 帧全部合法 -> 完整输出 4 帧且 max_tokens >= 6144 保底
  mockSbFrames = [1, 2, 3, 4].map((i) => ({
    frame_id: `f${i}`,
    title: `镜头 ${i}`,
    anchor_quote: `第${i}句正文。`,
    rating: 'S',
    size: '832x1216',
    subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }],
  }));
  mockExpFrames = [1, 2, 3, 4].map((i) => ({
    frame_id: `F${i}`,
    base_caption: 'rating:general, 1girl, solo, indoors',
    characters: [{ name: '苏清寒', gender: 'female', prompt: 'girl, long silver hair, blue eyes' }],
    negative_extra: 'lowres',
  }));
  const run4 = await api('/jobs/run', {
    cardSlug: 'quad_card',
    cardName: '四帧卡',
    targetText: '第1句正文。第2句正文。第3句正文。第4句正文。',
    maxFrames: 4,
    characterScope: 'wb_enabled_solo',
    wait: true,
  });
  assert.equal(run4.statusCode, 200);
  assert.equal(run4.data.completed, true);
  assert.equal(run4.data.storyboard.frames.length, 4);
  assert.equal(run4.data.images.length, 4, '单楼 4 帧应完整出 4 张图');
  assert.equal(comfyPromptCount, 4);
  assert.ok(step2MaxTokensSeen[0] >= 6144, `4帧 Step 2 max_tokens 应保底 >= 6144，实际 ${step2MaxTokensSeen[0]}`);
  assert.ok(step3MaxTokensSeen[0] >= 6144, `4帧 Step 3 max_tokens 应保底 >= 6144，实际 ${step3MaxTokensSeen[0]}`);

  // 3b. maxFrames=3 时保底 >= 4096；4 帧含 2 帧违规林晚 -> 砍 2 帧仅留 F1/F2 出 2 图
  comfyPromptCount = 0;
  mockSbFrames = [
    { frame_id: 'f1', title: '苏1', anchor_quote: '第1句正文。', subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }] },
    { frame_id: 'f2', title: '林2', anchor_quote: '第2句正文。', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] },
    { frame_id: 'f3', title: '苏3', anchor_quote: '第3句正文。', subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }] },
    { frame_id: 'f4', title: '林4', anchor_quote: '第4句正文。', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] },
  ];
  mockExpFrames = [1, 2].map((i) => ({
    frame_id: `F${i}`,
    base_caption: 'rating:general, 1girl, solo, indoors',
    characters: [{ name: '苏清寒', gender: 'female', prompt: 'girl, long silver hair, blue eyes' }],
    negative_extra: 'lowres',
  }));
  const run3Filter = await api('/jobs/run', {
    cardSlug: 'quad_card',
    cardName: '四帧卡',
    targetText: '第1句正文。第2句正文。第3句正文。第4句正文。',
    maxFrames: 4,
    characterScope: 'wb_enabled_solo',
    wait: true,
  });
  assert.equal(run3Filter.data.completed, true);
  assert.equal(run3Filter.data.storyboard.frames.length, 2);
  assert.deepEqual(run3Filter.data.storyboard.frames.map((f) => f.frame_id), ['F1', 'F2']);
  assert.equal(run3Filter.data.images.length, 2);

  // maxFrames=3 验证 >= 4096 保底
  step2MaxTokensSeen.length = 0;
  step3MaxTokensSeen.length = 0;
  mockSbFrames = [1, 2, 3].map((i) => ({
    frame_id: `f${i}`,
    title: `苏${i}`,
    anchor_quote: `第${i}句正文。`,
    subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }],
  }));
  mockExpFrames = [1, 2, 3].map((i) => ({
    frame_id: `F${i}`,
    base_caption: 'rating:general, 1girl, solo, indoors',
    characters: [{ name: '苏清寒', gender: 'female', prompt: 'girl, long silver hair, blue eyes' }],
    negative_extra: 'lowres',
  }));
  const run3 = await api('/jobs/run', {
    cardSlug: 'quad_card',
    cardName: '四帧卡',
    targetText: '第1句正文。第2句正文。第3句正文。',
    maxFrames: 3,
    characterScope: 'wb_enabled_solo',
    wait: true,
  });
  assert.equal(run3.data.images.length, 3);
  assert.ok(step2MaxTokensSeen[0] >= 4096, `3帧 Step 2 max_tokens 应保底 >= 4096，实际 ${step2MaxTokensSeen[0]}`);
  assert.ok(step3MaxTokensSeen[0] >= 4096, `3帧 Step 3 max_tokens 应保底 >= 4096，实际 ${step3MaxTokensSeen[0]}`);
});

test('首轮3路捉虫全量回归：防借尸还魂 / 审片台覆写 & isSlotOverride / startStep>=3 守门 / 玩家宏与防覆盖 / 跨书别名与多层括号 / 常规空境性别与UI细节', async (t) => {
  const {
    extractCharacterNameKeys,
    enforceStoryboardCharacterScope,
    normalizeExpandedPrompt,
  } = require('../server-plugin/core/schema-guard');
  const { buildStep3PromptPayload, parseStep3Output, collectMatchedDnaRecords } = require('../server-plugin/core/step3-prompt-expander');
  const { activateWorldbookContext, convertWorldbookToCardArchive } = require('../server-plugin/core/worldbook-engine');
  const { polishExpandedFrame } = require('../server-plugin/core/prompt-polisher');
  const orchestrator = require('../server-plugin/core/orchestrator');

  // --- Bug 5a: extractCharacterNameKeys 多层及嵌套括号 + 不拆括号内文字 ---
  assert.ok(extractCharacterNameKeys('苏清寒（常服）(Alter)').includes('苏清寒'));
  assert.ok(extractCharacterNameKeys('Alice (Alter (Summer))').includes('alice'));
  const assassinKeys = extractCharacterNameKeys('暗中窥视的刺客（盯着苏清寒）');
  assert.ok(!assassinKeys.includes('苏清寒'), '括号内部文字绝不可拆成独立 key');
  assert.ok(assassinKeys.includes('暗中窥视的刺客'));

  // --- Bug 5b: Polisher 括号后缀槽名命中 DNA / default_uc / characterGuards ---
  const bracketArchive = {
    characters: [{
      name: '苏清寒',
      aliases: ['清寒'],
      gender: 'female',
      dna: 'long silver hair, amber eyes',
      default_uc: 'short hair, blue eyes',
    }],
  };
  const polishedBracket = polishExpandedFrame({
    frame_id: 'F1',
    base_caption: 'rating:general, 1girl, solo, indoors',
    characters: [{ name: '苏清寒（师尊）', prompt: 'girl, white hanfu', uc: '' }],
  }, {
    cardArchive: bracketArchive,
    storyboardFrame: { subjects: [{ name: '苏清寒（师尊）', gender: 'female', presence_mode: 'featured', explicit_locks: '持长剑(sword)' }] },
    worldbookGuards: {
      characterGuards: {
        '苏清寒': { protectedTags: ['long silver hair'], stripUcTags: ['blue eyes'] },
      },
    },
  });
  assert.match(polishedBracket.characters[0].prompt, /long silver hair/);
  assert.match(polishedBracket.characters[0].prompt, /amber eyes/);
  assert.match(polishedBracket.characters[0].uc, /short hair/);
  assert.ok(!/\bblue eyes\b/.test(polishedBracket.characters[0].uc), 'characterGuards.stripUcTags 应精确剥离对应角色 UC');

  // --- Bug 4a & 5c: 空白默认 playerEntry 放行全局书/常规玩家 vs 主书显式 hidden/禁用配置锁死全局覆盖 + 跨书同名别名合并 + 空名角色跳过 ---
  const primaryHiddenEmpty = {
    id: 'wb_p_blank',
    name: '空白主书',
    playerEntry: { enabled: false, name: '', dnaTags: '', appearanceCn: '', framePreference: 'auto' },
    entries: [
      { id: 'e_empty', kind: 'character', enabled: true, name: '', aliases: [] },
      { id: 'e_su', kind: 'character', enabled: true, name: '苏清寒', aliases: ['清寒'], gender: 'female', dnaTags: 'long silver hair', defaultUc: 'short hair' },
      { id: 'e_lin', kind: 'character', enabled: false, name: '林晚', aliases: ['晚晚'], gender: 'female', dnaTags: 'short black hair' },
    ],
  };
  const primaryExplicitHidden = {
    ...primaryHiddenEmpty,
    id: 'wb_p',
    name: '主书',
    playerEntry: { enabled: false, name: '陈默', dnaTags: 'short black hair', framePreference: 'auto' },
  };
  const globalWithPlayerAndAlias = {
    id: 'wb_g',
    name: '全局书',
    playerEntry: { enabled: true, name: 'GlobalHero', dnaTags: 'blonde hair, green eyes', framePreference: 'featured' },
    entries: [
      { id: 'e_su_g', kind: 'character', enabled: true, name: '苏清寒', aliases: ['师尊'], gender: 'female', dnaTags: 'long silver hair' },
    ],
  };
  const wbCtxBlankPassGlobal = activateWorldbookContext({
    primaryBook: primaryHiddenEmpty,
    globalBooks: [globalWithPlayerAndAlias],
    input: { targetText: '师尊正在院中等候玩家。', userPersonaName: '陈默' },
  });
  assert.equal(wbCtxBlankPassGlobal.resolvedArchive.player.enabled, true, '未配置空白默认主书 playerEntry 不得锁死玩家');
  assert.equal(wbCtxBlankPassGlobal.resolvedArchive.player.name, 'GlobalHero', '空白默认主书应放行全局附加书 playerEntry');
  assert.equal(wbCtxBlankPassGlobal.resolvedArchive.player.framePreference, 'featured');

  const wbCtxBlankAlone = activateWorldbookContext({
    primaryBook: primaryHiddenEmpty,
    globalBooks: [],
    input: { targetText: '苏清寒看着陈默。', userPersonaName: '陈默' },
  });
  assert.equal(wbCtxBlankAlone.resolvedArchive.player.enabled, true);
  assert.equal(wbCtxBlankAlone.resolvedArchive.player.framePreference, 'auto');

  const wbCtxMerged = activateWorldbookContext({
    primaryBook: primaryExplicitHidden,
    globalBooks: [globalWithPlayerAndAlias],
    input: { targetText: '师尊正在院中等候玩家。', userPersonaName: '陈默' },
  });
  assert.equal(wbCtxMerged.enabledRoster.length, 1, '空名角色条目绝不可进入 enabledRoster');
  assert.ok(wbCtxMerged.enabledRoster[0].aliases.includes('师尊'));
  const suArchiveChar = wbCtxMerged.resolvedArchive.characters.find((c) => c.name === '苏清寒');
  assert.ok(suArchiveChar?.aliases?.includes('师尊'), '跨书同名合并别名必须同步进 resolvedArchive.characters');
  assert.equal(wbCtxMerged.resolvedArchive.player.enabled, false, '主书已填写玩家且显式禁用(enabled=false)绝不可被全局书覆盖');
  assert.equal(wbCtxMerged.resolvedArchive.player.framePreference, 'hidden');

  const convHidden = convertWorldbookToCardArchive({
    id: 'wb_conv_hidden',
    name: '测试',
    playerEntry: { enabled: true, name: '', dnaTags: '', framePreference: 'hidden' },
    entries: [],
  });
  assert.equal(convHidden.player.enabled, false);
  assert.equal(convHidden.player.framePreference, 'hidden');

  // {{user}} 宏回退与通用代称识别
  const wbUserMacro = activateWorldbookContext({
    primaryBook: {
      id: 'wb_macro',
      name: '宏测试',
      playerEntry: { enabled: true, name: '{{user}}', dnaTags: 'short black hair, brown eyes', framePreference: 'featured' },
      entries: [
        { id: 'e_su', kind: 'character', enabled: true, name: '苏清寒', gender: 'female', dnaTags: 'long silver hair' },
      ],
    },
    input: { targetText: '苏清寒看着陈默。', userPersonaName: '陈默' },
  });
  assert.equal(wbUserMacro.resolvedArchive.player.name, '陈默');
  const matchedPlayerDna = collectMatchedDnaRecords({
    frames: [{ frame_id: 'F1', subjects: [{ name: '玩家', gender: 'male', presence_mode: 'featured' }] }],
  }, wbUserMacro.resolvedArchive);
  assert.ok(matchedPlayerDna.some((c) => c.dna.includes('short black hair')), '玩家未写明真名代称 "玩家" 也必须匹配到 player DNA');

  // --- Bug 1 & Bug 5d: 合写名拦截 + 防借尸还魂（Step 3 强对齐与 base_caption 剥离双人词） ---
  const rawSbMixed = {
    skipped: false,
    frames: [{
      frame_id: 'f1',
      anchor_quote: '苏清寒与林晚并肩站在窗前。',
      camera: { shot: 'cowboy shot', composition: '双人并立构图，苏清寒与林晚同框' },
      interaction_desc: '苏清寒牵着林晚的手',
      vault_queries: { pose: '苏清寒站姿, 林晚牵手', expression: '林晚微笑', camera_lighting: '暖光', wardrobe_scene: '窗边' },
      subjects: [
        { name: '苏清寒/林晚', gender: 'female', presence_mode: 'featured' },
        { name: '林晚', gender: 'female', presence_mode: 'featured' },
        { name: '玩家', gender: 'male', presence_mode: 'featured' },
      ],
    }],
  };
  const scopedSb = enforceStoryboardCharacterScope(rawSbMixed, {
    triggerScope: 'wb_enabled_solo',
    worldbookCtx: wbCtxMerged,
    cardArchive: wbCtxMerged.resolvedArchive,
  });
  assert.equal(scopedSb.skipped, false);
  assert.deepEqual(scopedSb.frames[0].subjects.map((s) => s.name), ['苏清寒'], '合写名 "苏清寒/林晚" 应清洗为 "苏清寒"，且 hidden 玩家 "玩家" 与黑名单 "林晚" 均被剔除');
  assert.ok(scopedSb.frames[0]._strippedSubjects.includes('林晚'));
  assert.ok(!scopedSb.frames[0].vault_queries.pose.includes('林晚'));

  const s3PromptSpec = buildStep3PromptPayload(scopedSb, wbCtxMerged.resolvedArchive, {}, '', {
    worldbookCtx: wbCtxMerged,
    triggerScope: 'wb_enabled_solo',
  });
  assert.match(s3PromptSpec.userPrompt, /角色入轨严格守则/);
  assert.match(s3PromptSpec.userPrompt, /林晚/);

  // 模拟 Step 3 LLM 擅自复活林晚并在 base_caption 残留 2girls, duo, two girls
  const parsedS3 = parseStep3Output(JSON.stringify({
    frames: [{
      frame_id: 'F1',
      base_caption: 'rating:general, 2girls, duo, two girls, cowboy shot, indoors',
      characters: [
        { name: '林晚', gender: 'female', prompt: 'girl, short black hair, red eyes' },
        { name: '苏清寒', gender: 'female', prompt: 'girl, white hanfu' },
      ],
      negative_extra: 'lowres',
    }],
  }), scopedSb, wbCtxMerged.resolvedArchive, {
    worldbookCtx: wbCtxMerged,
    triggerScope: 'wb_enabled_solo',
  });
  assert.equal(parsedS3.frames[0].characters.length, 1, 'Step 3 复活的林晚轨必须被强制裁除');
  assert.equal(parsedS3.frames[0].characters[0].name, '苏清寒');
  assert.ok(!/\b(?:2girls|duo|two girls)\b/i.test(parsedS3.frames[0].base_caption), `base_caption 不可残留双人词: ${parsedS3.frames[0].base_caption}`);
  assert.match(parsedS3.frames[0].base_caption, /\b1girl\b/);
  assert.match(parsedS3.frames[0].base_caption, /\bsolo\b/);

  // --- Bug 6a: characters_only 空境拦截 & female_only/male_only 性别拦截 ---
  const emptyScenerySb = { skipped: false, frames: [{ frame_id: 'f1', subjects: [] }] };
  assert.equal(enforceStoryboardCharacterScope(emptyScenerySb, { triggerScope: 'characters_only' }).skipped, true);
  assert.equal(enforceStoryboardCharacterScope(emptyScenerySb, { triggerScope: 'female_only' }).skipped, true);
  const maleOnlyInFemaleScope = {
    skipped: false,
    frames: [{ frame_id: 'f1', subjects: [{ name: '沈墨', gender: 'male', presence_mode: 'featured' }] }],
  };
  assert.equal(enforceStoryboardCharacterScope(maleOnlyInFemaleScope, { triggerScope: 'female_only' }).skipped, true);
  assert.equal(enforceStoryboardCharacterScope(maleOnlyInFemaleScope, { triggerScope: 'male_only' }).skipped, false);

  // --- Bug 2b: isSlotOverride 豁免语义 ---
  const propSlotRes = enforceStoryboardCharacterScope(emptyScenerySb, {
    triggerScope: 'wb_enabled_solo',
    worldbookCtx: wbCtxMerged,
    cardArchive: wbCtxMerged.resolvedArchive,
    isSlotOverride: true,
    hasExplicitScopeOverride: false,
  });
  assert.equal(propSlotRes.skipped, false, '具名覆写槽未显式指定范围时，空境道具特写不被全局 wb_enabled_solo 误杀');
  const propSlotExplicitRes = enforceStoryboardCharacterScope(emptyScenerySb, {
    triggerScope: 'wb_enabled_solo',
    worldbookCtx: wbCtxMerged,
    cardArchive: wbCtxMerged.resolvedArchive,
    isSlotOverride: true,
    hasExplicitScopeOverride: true,
  });
  assert.equal(propSlotExplicitRes.skipped, true, '具名覆写槽显式指定 wb_enabled_solo 时严格执行');

  // --- Bug 3: startStep: 3 / buildStagePrompt / parseStageOutput(3) / recordRecentShots 隔离 ---
  const tmpOrchDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-bug3-'));
  const orchCine = path.join(tmpOrchDir, 'cineframe');
  await fsp.mkdir(path.join(orchCine, 'worldbooks'), { recursive: true });
  await fsp.writeFile(path.join(orchCine, 'worldbooks', 'wb_p.json'), JSON.stringify(primaryHiddenEmpty, null, 2), 'utf8');
  await fsp.writeFile(path.join(orchCine, 'config.json'), JSON.stringify({
    schemaVersion: 4,
    triggerScope: 'wb_enabled_solo',
    cardWorldbookMap: { bug3_card: 'wb_p' },
  }, null, 2), 'utf8');
  const orchUserDirs = { userRoot: tmpOrchDir, cineframeDir: orchCine, imagesBaseDir: path.join(tmpOrchDir, 'images') };
  t.after(async () => fsp.rm(tmpOrchDir, { recursive: true, force: true }));

  const emptyTargetPrompt = orchestrator.buildStagePrompt({
    step: 2,
    payload: { cardSlug: 'bug3_card', targetText: '   ' },
    userDirs: orchUserDirs,
  });
  assert.equal(emptyTargetPrompt.skip, true);
  assert.equal(emptyTargetPrompt.skipped, true);

  const s3SkipPrompt = orchestrator.buildStagePrompt({
    step: 3,
    payload: {
      cardSlug: 'bug3_card',
      characterScope: 'wb_enabled_solo',
      storyboard: {
        skipped: false,
        frames: [{ frame_id: 'f1', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] }],
      },
    },
    userDirs: orchUserDirs,
  });
  assert.equal(s3SkipPrompt.skip, true);
  assert.equal(s3SkipPrompt.skipped, true);

  const s3ParseRes = await orchestrator.parseStageOutput({
    step: 3,
    rawOutput: JSON.stringify({
      frames: [{
        frame_id: 'F1',
        base_caption: 'rating:general, 2girls, duo, indoors',
        characters: [
          { name: '林晚', gender: 'female', prompt: 'girl, short black hair' },
          { name: '苏清寒', gender: 'female', prompt: 'girl, long silver hair' },
        ],
      }],
    }),
    payload: {
      cardSlug: 'bug3_card',
      characterScope: 'wb_enabled_solo',
      storyboard: {
        skipped: false,
        frames: [{
          frame_id: 'f1',
          subjects: [
            { name: '苏清寒', gender: 'female', presence_mode: 'featured' },
            { name: '林晚', gender: 'female', presence_mode: 'featured' },
          ],
        }],
      },
    },
    userDirs: orchUserDirs,
  });
  assert.equal(s3ParseRes.skipped, false);
  assert.equal(s3ParseRes.expandedFrames[0].characters.length, 1);
  assert.equal(s3ParseRes.expandedFrames[0].characters[0].name, '苏清寒');

  const start3Job = orchestrator.startJob({
    cardSlug: 'bug3_card',
    startStep: 3,
    stopAfterStep: 4,
    characterScope: 'wb_enabled_solo',
    storyboard: {
      skipped: false,
      frames: [{ frame_id: 'f1', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] }],
    },
  }, orchUserDirs);
  const finishedStart3 = await orchestrator.waitForJob(start3Job.id);
  assert.equal(finishedStart3.status, 'skipped');
  assert.equal(finishedStart3.skipped, true);

  // after_step2 暂停前不得污染 sessionRecentShots（暂停确认前再建 Step2 提示词不应含未确认镜头的近期已用镜头记录）
  const tmpPauseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-pause-recent-'));
  const pauseCine = path.join(tmpPauseDir, 'cineframe');
  await fsp.mkdir(path.join(pauseCine, 'worldbooks'), { recursive: true });
  await fsp.writeFile(path.join(pauseCine, 'worldbooks', 'wb_p.json'), JSON.stringify(primaryHiddenEmpty, null, 2), 'utf8');
  const mockPauseSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            skipped: false,
            frames: [{
              frame_id: 'f1',
              anchor_quote: '苏清寒独坐窗边。',
              camera: { shot: 'extreme close-up', angle: 'dutch angle' },
              subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }],
            }],
          }),
        },
      }],
    }));
  });
  await new Promise((resolve) => mockPauseSrv.listen(0, '127.0.0.1', resolve));
  const pausePort = mockPauseSrv.address().port;
  t.after(async () => {
    mockPauseSrv.closeAllConnections?.();
    await new Promise((resolve) => mockPauseSrv.close(resolve));
    await fsp.rm(tmpPauseDir, { recursive: true, force: true });
  });
  await fsp.writeFile(path.join(pauseCine, 'config.json'), JSON.stringify({
    schemaVersion: 4,
    reviewPauseStage: 'after_step2',
    cardWorldbookMap: { pause_recent_card: 'wb_p' },
    llm: {
      activeProfileId: 'p_mock',
      profiles: [{ id: 'p_mock', name: 'Mock', providerId: 'openai_compat', protocol: 'openai', baseUrl: `http://127.0.0.1:${pausePort}/v1`, apiKey: 'k', model: 'm' }],
      slots: { step2: 'p_mock' },
    },
  }, null, 2), 'utf8');
  const pauseDirs = { userRoot: tmpPauseDir, cineframeDir: pauseCine, imagesBaseDir: path.join(tmpPauseDir, 'images') };
  const pauseJob = orchestrator.startJob({
    cardSlug: 'pause_recent_card',
    targetText: '苏清寒独坐窗边。',
    startStep: 1,
    stopAfterStep: 4,
    chatId: 'chat_pause_test',
  }, pauseDirs);
  const pausedDone = await orchestrator.waitForJob(pauseJob.id);
  assert.equal(pausedDone.status, 'paused');
  const nextStep2Spec = orchestrator.buildStagePrompt({
    step: 2,
    payload: { cardSlug: 'pause_recent_card', targetText: '苏清寒抬头看过来。', chatId: 'chat_pause_test' },
    userDirs: pauseDirs,
  });
  assert.ok(!nextStep2Spec.promptSpec.userPrompt.includes('近期已用镜头记录'), 'after_step2 审片未确认前不得污染 sessionRecentShots');

  // --- Bug 2a & 3b: 前端 workbenchMgr 保留 slotOverrides + tavern_host 0帧 skipped 端到端闭环 ---
  const clientMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  const { resetRuntimeModeForTests, bootstrap, state } = clientMod;
  resetRuntimeModeForTests();

  const savedWin = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLocalStorage = globalThis.localStorage;
  t.after(() => {
    resetRuntimeModeForTests();
    if (savedWin === undefined) delete globalThis.window;
    else globalThis.window = savedWin;
    if (savedDoc === undefined) delete globalThis.document;
    else globalThis.document = savedDoc;
    if (savedLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = savedLocalStorage;
  });

  const lsMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => { lsMap.set(k, String(v)); },
    removeItem: (k) => { lsMap.delete(k); },
  };
  const chatArr = [
    { is_user: true, mes: '你好' },
    {
      is_user: false,
      mes: '林晚独自在院中练剑。',
      swipe_id: 0,
      extra: {
        cineframe: {
          __uid: 'uid_m1',
          swipes: {
            0: {
              slots: [{
                slotGroupId: 'forum_pin',
                targetTextOverride: '定制置顶插槽正文',
                sizeModeOverride: '1216x832',
                characterScopeOverride: 'wb_enabled_focus',
                versions: [],
              }],
            },
          },
        },
      },
    },
  ];
  const mockStCtx = {
    chatId: 'chat_bug2_bug3',
    chat: chatArr,
    characters: [{ name: '测试卡', avatar: 'test_card.png' }],
    this_chid: 0,
    extensionSettings: {
      cineframe: {
        characterScope: 'wb_enabled_solo',
        pauseMode: 'none',
        maxFrames: 2,
      },
    },
    saveSettingsDebounced: () => {},
    saveChat: async () => {},
    eventSource: { on: () => {} },
    event_types: { MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', CHAT_CHANGED: 'CHAT_CHANGED' },
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'test-token' }),
  };
  let generateRawCalls = 0;
  mockStCtx.generateRaw = async () => {
    generateRawCalls += 1;
    return JSON.stringify({
      skipped: false,
      frames: [{ frame_id: 'f1', anchor_quote: '林晚独自在院中练剑。', subjects: [{ name: '林晚', gender: 'female', presence_mode: 'featured' }] }],
    });
  };
  const noopEl = () => ({
    id: '',
    className: '',
    style: { setProperty() {} },
    dataset: {},
    children: [],
    isConnected: false,
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    appendChild() {},
    insertBefore() {},
    replaceChildren() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 36, height: 36 }),
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    remove() {},
  });
  globalThis.document = {
    readyState: 'complete',
    body: noopEl(),
    getElementById: () => null,
    createElement: () => {
      const el = noopEl();
      el.attachShadow = () => noopEl();
      return el;
    },
    addEventListener() {},
    querySelectorAll: () => [],
  };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    SillyTavern: { getContext: () => mockStCtx },
    TavernHelper: { generateRaw: mockStCtx.generateRaw },
    CineFrame: {
      collectCardBundle: async () => ({
        cardSlug: 'bug2_card',
        cardName: '测试卡',
        worldbookEntries: [],
      }),
      collectTurnContext: async ({ mesId: mId, swipeId: sId }) => ({
        mesId: mId,
        swipeId: sId ?? 0,
        chatId: 'chat_bug2_bug3',
        targetText: '林晚独自在院中练剑。',
        historyText: '',
        stateVars: {},
        mvuStateSummary: '',
        userDemand: '',
        cardBundle: {
          cardSlug: 'bug2_card',
          cardName: '测试卡',
          worldbookEntries: [],
        },
      }),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  // 使用直接测试 tab-worldbook UI 的 switch 属性与 hint 文案
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  const wbMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-worldbook.js')).href);
  const wbPrefs = { ...sharedMod.DEFAULT_LOCAL_PREFS, characterScope: 'wb_enabled_solo' };
  const bookZeroEnabled = {
    id: 'wb_zero',
    name: '零勾选书',
    entries: [{ id: 'c1', kind: 'character', enabled: false, name: '苏清寒', gender: 'female' }],
  };
  const wbStateObj = {
    activeJobs: new Map(),
    inlineErrors: new Map(),
    worldbooks: [bookZeroEnabled],
    editingWorldbook: bookZeroEnabled,
    activeWorldbook: bookZeroEnabled,
    currentCardBundle: { cardSlug: 'bug2_card', cardName: '测试卡' },
    writerKnowledgeModules: [],
    wbDirty: false,
  };
  const wbTabTest = wbMod.createWorldbookTab({
    deps: {},
    getState: () => wbStateObj,
    getPrefs: () => wbPrefs,
    savePrefs: () => {},
    getServerConfig: () => ({ activeEngine: 'nai', chains: [], nai: {}, comfyui: {}, llm: { profiles: [], slots: {} } }),
    saveServerConfig: async () => ({ ok: true }),
    getWriterPresetsAll: () => [],
    getActiveWriterPreset: () => null,
    getAllChains: () => [],
    showToast: () => {},
    announce: () => {},
    render: () => {},
    syncHeader: () => {},
  });
  const wbZeroHtml = wbTabTest.render();
  assert.ok(!/<input id="cf-wb-scope-switch"[^>]*\s+switch(?=\s|>)/i.test(wbZeroHtml), '#cf-wb-scope-switch 不得携带 bare switch 属性');
  assert.match(wbZeroHtml, /<input id="cf-wb-scope-switch"[^>]*role="switch"/);
  assert.match(wbZeroHtml, /当前无已勾选角色，出图时将自动回退为仅有人物登场时/);
  wbStateObj.wbDirty = true;
  const wbDirtyHtml = wbTabTest.render();
  assert.match(wbDirtyHtml, /勾选改动请保存世界书后生效/);

  // 验证 index.js 中的 workbenchMgr 回调代码包含 resolveSlotOverrides
  const indexSrc = await fsp.readFile(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')), 'utf8');
  for (const cbName of ['onContinueFromStep2', 'onRerunStep2', 'onContinueFromStep3', 'onRerunStep3']) {
    const idx = indexSrc.indexOf(`${cbName}:`);
    assert.ok(idx > 0, `必须存在 ${cbName}`);
    const block = indexSrc.slice(idx, idx + 360);
    const ovPos = block.indexOf('resolveSlotOverrides(mesId, swipeId, slotGroupId, jobId)');
    const cancelPos = block.indexOf('cancelJobById(jobId)');
    assert.ok(ovPos > 0 && cancelPos > ovPos, `${cbName} 必须在 cancelJobById 之前调用 resolveSlotOverrides`);
    assert.ok(block.includes('...overrides'), `${cbName} 必须透传 ...overrides`);
  }

  // 端到端 tavern_host executePipeline 0 帧 skipped 闭环验证
  const savedFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = savedFetch; });
  const stHostFiles = new Map();
  const { createLocalBackend } = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/local-backend.js')).href);
  const hostLocalBackend = createLocalBackend({
    fetchImpl: async (input, init = {}) => {
      const urlStr = typeof input === 'string' ? input : String(input?.url || input);
      const method = String(init?.method || 'GET').toUpperCase();
      if (urlStr.startsWith('file://')) {
        const buf = await fsp.readFile(new URL(urlStr));
        return new Response(buf, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      if (urlStr === '/api/files/upload' && method === 'POST') {
        const body = JSON.parse(init.body);
        stHostFiles.set(body.name, Buffer.from(body.data, 'base64').toString('utf8'));
        return new Response(JSON.stringify({ path: `user/files/${body.name}` }), { status: 200 });
      }
      if (urlStr.startsWith('/user/files/') && method === 'GET') {
        const name = urlStr.slice('/user/files/'.length).split('?')[0];
        if (!stHostFiles.has(name)) return new Response('Not Found', { status: 404 });
        return new Response(stHostFiles.get(name), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('Not Found', { status: 404 });
    },
  });
  await hostLocalBackend.initLocalBackend();
  await hostLocalBackend.dispatchApiRequest('/worldbooks', {
    method: 'POST',
    body: { ...primaryHiddenEmpty, id: 'wb_p', boundCards: ['bug2_card'] },
  });
  await hostLocalBackend.dispatchApiRequest('/worldbooks/bind', {
    method: 'POST',
    body: { cardSlug: 'bug2_card', cardName: '测试卡', bookId: 'wb_p', action: 'bind' },
  });

  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/health') {
      return new Response('Not Found', { status: 404 });
    }
    if (urlStr.startsWith('/api/plugins/cineframe/')) {
      const subPath = urlStr.slice('/api/plugins/cineframe'.length);
      const body = init.body ? JSON.parse(init.body) : undefined;
      const out = await hostLocalBackend.dispatchApiRequest(subPath, { method: init.method || 'GET', body });
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('Not Found', { status: 404 });
  };

  state.serverConfig.activeEngine = 'comfyui';
  state.serverConfig.llm.slots = { writer: 'tavern_host', step1: 'tavern_host', step2: 'tavern_host', step3: 'tavern_host' };
  const hostPipeRes = await clientMod.executePipeline({
    mesId: 1,
    swipeId: 0,
    characterScope: 'wb_enabled_solo',
    startStep: 1,
    stopAfterStep: 4,
    pauseModeOverride: 'none',
  });
  assert.equal(hostPipeRes.skipped, true, `tavern_host 全流程过滤为 0 帧后 executePipeline 必须 cleanly skipped，实际: ${JSON.stringify(hostPipeRes)}`);
  assert.equal(generateRawCalls, 1, 'tavern_host Step 2 过滤为 0 帧后绝不触发 Step 3 generateRaw');
  void bootstrap;
});

test('终审3项收口回归：drawSlot默认单帧 / Step4 i/N进度前缀与超时扩容 / 异性降单人1boy/1girl剥离与正则边界', async (t) => {
  const {
    enforceStoryboardCharacterScope,
    normalizeExpandedPrompt,
  } = require('../server-plugin/core/schema-guard');
  const orchestrator = require('../server-plugin/core/orchestrator');

  // 1. 异性双人降单人时异侧 1boy/1girl 剥离 & A-and-B / a couple of 正则边界
  const mixedSb = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [
        { name: '苏清寒', gender: 'female', presence_mode: 'featured' },
        { name: '玩家', gender: 'male', presence_mode: 'featured' },
      ],
    }],
  }, {
    triggerScope: 'wb_enabled_solo',
    worldbookCtx: { enabledRoster: [{ name: '苏清寒', aliases: [] }], disabledRoster: [] },
    cardArchive: {
      characters: [{ name: '苏清寒', gender: 'female', dna: 'long silver hair' }],
      player: { enabled: false, name: '陈默', framePreference: 'hidden' },
    },
  });
  const expFemaleOnly = normalizeExpandedPrompt({
    frames: [{
      frame_id: 'F1',
      base_caption: 'rating:general, 1girl, 1boy, couple, woman holding a couple of books, indoors',
      characters: [{ name: '苏清寒', gender: 'female', prompt: 'girl, white dress' }],
    }],
  }, mixedSb, { characters: [{ name: '苏清寒', gender: 'female', dna: 'long silver hair' }] });
  assert.ok(!/\b1boy\b/i.test(expFemaleOnly.frames[0].base_caption), `女性单人帧不得残留 1boy: ${expFemaleOnly.frames[0].base_caption}`);
  assert.match(expFemaleOnly.frames[0].base_caption, /\ba couple of books\b/, '不得误剥 a couple of books');
  assert.ok(!/(?:^|,\s*)couple(?:\s*,|$)/i.test(expFemaleOnly.frames[0].base_caption), '独立 couple 词必须剥离');

  const maleSb = {
    skipped: false,
    frames: [{ frame_id: 'F1', subjects: [{ name: '沈墨', gender: 'male', presence_mode: 'featured' }], _strippedSubjects: ['林晚'] }],
  };
  const expMaleOnly = normalizeExpandedPrompt({
    frames: [{
      frame_id: 'F1',
      base_caption: 'rating:general, 1girl, 1boy, indoors',
      characters: [{ name: '沈墨', gender: 'male', prompt: 'boy, black coat' }],
    }],
  }, maleSb, { characters: [{ name: '沈墨', gender: 'male', dna: 'short black hair' }] });
  assert.ok(!/\b1girl\b/i.test(expMaleOnly.frames[0].base_caption), `男性单人帧不得残留 1girl: ${expMaleOnly.frames[0].base_caption}`);
  assert.match(expMaleOnly.frames[0].base_caption, /\b1boy\b/);

  // A-and-B 不被 \s+and\s+ 误拆
  const hyphenNameRes = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [
        { name: 'A-and-B', gender: 'female', presence_mode: 'featured' },
        { name: '林晚', gender: 'female', presence_mode: 'featured' },
      ],
    }],
  }, {
    triggerScope: 'all',
    worldbookCtx: { enabledRoster: [], disabledRoster: [{ name: '林晚', aliases: [] }] },
  });
  assert.deepEqual(hyphenNameRes.frames[0].subjects.map((s) => s.name), ['A-and-B']);

  // 2. 服务端 normalizeStageInput：isSlotOverride 未显式传 maxFrames 时默认 1，显式传时尊重
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-closure-'));
  const cineDir = path.join(tmpDir, 'cineframe');
  await fsp.mkdir(path.join(cineDir, 'worldbooks'), { recursive: true });
  await fsp.writeFile(path.join(cineDir, 'config.json'), JSON.stringify({
    schemaVersion: 4,
    runtime: { maxImagesPerTurn: 4 },
    activeEngine: 'comfyui',
  }, null, 2), 'utf8');
  const uDirs = { userRoot: tmpDir, cineframeDir: cineDir, imagesBaseDir: path.join(tmpDir, 'images') };
  t.after(async () => fsp.rm(tmpDir, { recursive: true, force: true }));

  const s2DefaultOverride = orchestrator.buildStagePrompt({
    step: 2,
    payload: { cardSlug: 'c1', isSlotOverride: true, targetText: '道具特写正文', targetTextOverride: '道具特写正文' },
    userDirs: uDirs,
  });
  assert.equal(s2DefaultOverride.promptSpec.maxFrames, 1, 'isSlotOverride 未显式指定 maxFrames 时默认锁定 1');

  const s2ExplicitOverride = orchestrator.buildStagePrompt({
    step: 2,
    payload: { cardSlug: 'c1', isSlotOverride: true, targetText: '道具特写正文', targetTextOverride: '道具特写正文', maxFrames: 2 },
    userDirs: uDirs,
  });
  assert.equal(s2ExplicitOverride.promptSpec.maxFrames, 2, 'isSlotOverride 显式指定 maxFrames=2 时尊重 2');

  // 3. Step 4 多帧进度子事件必须保留 i/N 前缀供悬浮球显示
  const mockComfySrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    if (req.url === '/comfy/object_info/CheckpointLoaderSimple') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['NoobAI-XL-v1.1.safetensors']] } } } }));
      return;
    }
    if (req.url === '/comfy/object_info/KSampler') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ KSampler: { input: { required: { sampler_name: [['euler_ancestral']], scheduler: [['normal']] } } } }));
      return;
    }
    if (req.url === '/comfy/queue') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.url === '/comfy/prompt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: `cp_${Math.random().toString(36).slice(2, 6)}` }));
      return;
    }
    if (req.url.startsWith('/comfy/history/')) {
      const pid = req.url.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        [pid]: {
          status: { status_str: 'success', completed: true },
          outputs: { 9: { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } },
        },
      }));
      return;
    }
    if (req.url.startsWith('/comfy/view')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(createValidPngBuffer(64, 64));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockComfySrv.listen(0, '127.0.0.1', resolve));
  const cPort = mockComfySrv.address().port;
  t.after(async () => {
    mockComfySrv.closeAllConnections?.();
    await new Promise((resolve) => mockComfySrv.close(resolve));
  });
  await fsp.writeFile(path.join(cineDir, 'config.json'), JSON.stringify({
    schemaVersion: 4,
    activeEngine: 'comfyui',
    comfyui: { baseUrl: `http://127.0.0.1:${cPort}/comfy`, workflowMode: 'builtin', steps: 20, cfg: 6 },
  }, null, 2), 'utf8');

  const step4Msgs = [];
  const onProg = (evt) => {
    if (evt?.event === 'job_progress' && evt?.data?.step === 4) {
      step4Msgs.push(String(evt.data.progressText || evt.data.message || ''));
    }
  };
  orchestrator.eventBus.on('sse', onProg);
  t.after(() => orchestrator.eventBus.off('sse', onProg));

  const j4 = orchestrator.startJob({
    cardSlug: 'c_prog',
    startStep: 4,
    stopAfterStep: 4,
    storyboard: {
      skipped: false,
      frames: [
        { frame_id: 'F1', title: '一' },
        { frame_id: 'F2', title: '二' },
        { frame_id: 'F3', title: '三' },
      ],
    },
    expandedFrames: [
      { frame_id: 'F1', base_caption: '1girl, solo, indoors', characters: [{ name: 'A', prompt: 'girl' }] },
      { frame_id: 'F2', base_caption: '1girl, solo, indoors', characters: [{ name: 'A', prompt: 'girl' }] },
      { frame_id: 'F3', base_caption: '1girl, solo, indoors', characters: [{ name: 'A', prompt: 'girl' }] },
    ],
  }, uDirs);
  const j4Res = await orchestrator.waitForJob(j4.id);
  assert.equal(j4Res.status, 'completed');
  assert.ok(step4Msgs.some((m) => m.includes('2/3') && !m.includes('正在绘制第 2/3 帧')), `Step 4 子引擎进度消息应保留 2/3 前缀: ${JSON.stringify(step4Msgs)}`);
  assert.ok(step4Msgs.some((m) => m.includes('3/3')), `Step 4 进度消息应包含 3/3: ${JSON.stringify(step4Msgs)}`);

  // 4. 前端 drawSlot 默认锁定 maxFrames=1（即便全局 prefs.maxFrames=4）+ shared.js /jobs/run 900000ms 超时 + waitForServerJobCompletion 源码心跳扩容
  const clientMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  const { resetRuntimeModeForTests, drawSlot, state } = clientMod;
  resetRuntimeModeForTests();

  const savedWin = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLs = globalThis.localStorage;
  const savedFetch = globalThis.fetch;
  t.after(() => {
    resetRuntimeModeForTests();
    globalThis.fetch = savedFetch;
    if (savedWin === undefined) delete globalThis.window;
    else globalThis.window = savedWin;
    if (savedDoc === undefined) delete globalThis.document;
    else globalThis.document = savedDoc;
    if (savedLs === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = savedLs;
  });

  const ls = new Map();
  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
  };
  const chat = [
    { is_user: true, mes: 'hi' },
    { is_user: false, mes: '正文', swipe_id: 0, extra: {} },
  ];
  const stCtx = {
    chatId: 'chat_drawslot_1',
    chat,
    characters: [{ name: '卡', avatar: 'c.png' }],
    this_chid: 0,
    extensionSettings: { cineframe: { maxFrames: 4, pauseMode: 'none' } },
    saveSettingsDebounced: () => {},
    saveChat: async () => {},
    eventSource: { on: () => {} },
    event_types: {},
  };
  const noopEl = () => ({
    id: '', className: '', style: { setProperty() {} }, dataset: {}, children: [], isConnected: false,
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    appendChild() {}, insertBefore() {}, replaceChildren() {},
    addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 36, height: 36 }),
    remove() {},
  });
  globalThis.document = {
    readyState: 'complete',
    body: noopEl(),
    getElementById: () => null,
    createElement: () => { const el = noopEl(); el.attachShadow = () => noopEl(); return el; },
    addEventListener() {},
    querySelectorAll: () => [],
  };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    SillyTavern: { getContext: () => stCtx },
    CineFrame: {
      collectCardBundle: async () => ({ cardSlug: 'slot_c', cardName: '卡', worldbookEntries: [] }),
      collectTurnContext: async ({ mesId: mId, swipeId: sId }) => ({
        mesId: mId, swipeId: sId ?? 0, chatId: 'chat_drawslot_1',
        targetText: '正文', historyText: '', stateVars: {}, mvuStateSummary: '', userDemand: '',
        cardBundle: { cardSlug: 'slot_c', cardName: '卡', worldbookEntries: [] },
      }),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  const seenRunBodies = [];
  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({ ok: true, config: { activeEngine: 'comfyui', llm: { profiles: [], slots: { step1: 'p1', step2: 'p1', step3: 'p1' } } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const b = JSON.parse(init.body);
      seenRunBodies.push(b);
      return new Response(JSON.stringify({ ok: true, completed: true, skipped: true, reason: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  state.serverConfig.activeEngine = 'comfyui';
  state.serverConfig.llm.slots = { step1: 'p1', step2: 'p1', step3: 'p1' };

  await drawSlot({ mesId: 1, slotGroupId: 'forum_cover', targetTextOverride: '置顶帖' });
  assert.equal(seenRunBodies[0].maxFrames, 1, 'drawSlot 具名槽未传 maxFrames 时必须强制锁定 1');

  await drawSlot({ mesId: 1, slotGroupId: 'forum_cover', targetTextOverride: '置顶帖', maxFramesOverride: 2 });
  assert.equal(seenRunBodies[1].maxFrames, 2, 'drawSlot 显式传 maxFramesOverride=2 时尊重 2');

  const sharedSrc = await fsp.readFile(path.resolve(__dirname, '../client-extension/shared.js'), 'utf8');
  assert.match(sharedSrc, /jobs\\\/run[\s\S]{0,80}return 900000/);
  const idxSrc = await fsp.readFile(path.resolve(__dirname, '../client-extension/index.js'), 'utf8');
  assert.match(idxSrc, /180000\s*\+\s*framesCount\s*\*\s*210000/);
  assert.match(idxSrc, /lastProgressAt\s*=\s*Date\.now\(\)/);
});

test('v2.1.7 后端内核交叉裁决回归：空白 playerEntry 放行全局书 / 缺省性别回查男性档案 / 全合法复合名拆分 / NAI 权重块无损剥离 / 单帧 baseStoryboard 微调 / /bootstrap serverVersion', async (t) => {
  const { normalizeExpandedPrompt, normalizeStoryboardPlan } = require('../server-plugin/core/schema-guard');
  const orchestrator = require('../server-plugin/core/orchestrator');

  // 1. WB-01: 主书空白占位 playerEntry 放行全局书自定义玩家条目
  const primaryBlankPlayerBook = {
    id: 'wb_primary_blank_pl',
    name: '主书',
    playerEntry: { enabled: false, name: '', gender: '', framePreference: 'auto', appearanceCn: '', dnaTags: '' },
    entries: [{ id: 'c_su', kind: 'character', enabled: true, name: '苏清寒', gender: 'female' }],
  };
  const globalCustomPlayerBook = {
    id: 'wb_global_custom_pl',
    name: '全局书',
    isGlobal: true,
    playerEntry: { enabled: true, name: '旅者', gender: 'male', framePreference: 'auto', appearanceCn: '银发青年', dnaTags: 'silver hair, 1boy' },
    entries: [],
  };
  const wbBlankCtx = activateWorldbookContext({
    primaryBook: primaryBlankPlayerBook,
    globalBooks: [globalCustomPlayerBook],
    matchReason: 'explicit_bind',
    input: { targetText: '旅者和苏清寒并肩走在长廊。', userPersonaName: '旅者' },
  });
  assert.equal(wbBlankCtx.resolvedArchive?.player?.name, '旅者', '空白占位主书 playerEntry 不得锁死隐藏，应放行全局书玩家档案');
  assert.equal(wbBlankCtx.resolvedArchive?.player?.framePreference, 'auto');

  // 2. WB-04: 缺省性别不被 normalizeStoryboardPlan 强填 female，male_only 能回查男性档案
  const rawMaleSb = normalizeStoryboardPlan({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      anchor_quote: '陆沉站在窗前。',
      subjects: [{ name: '陆沉', gender: '', presence_mode: 'featured' }],
    }],
  });
  assert.equal(rawMaleSb.frames[0].subjects[0].gender, '', '缺省性别应保留空串供下游回查');
  const maleScoped = enforceStoryboardCharacterScope(rawMaleSb, {
    triggerScope: 'male_only',
    cardArchive: { characters: [{ name: '陆沉', gender: 'male', dna: 'black hair' }] },
  });
  assert.equal(maleScoped.skipped, false, 'male_only 下缺省性别回查档案确认男性后不得被误判跳过');
  const maleScopedFemale = enforceStoryboardCharacterScope(rawMaleSb, {
    triggerScope: 'female_only',
    cardArchive: { characters: [{ name: '陆沉', gender: 'male', dna: 'black hair' }] },
  });
  assert.equal(maleScopedFemale.skipped, true, 'female_only 下回查确认男性后应判定跳过');

  // 3. WB-03: wb_enabled_solo 下全合法复合名拆分为独立合法槽而不整帧误删
  const wbCompositeCtx = activateWorldbookContext({
    primaryBook: {
      id: 'wb_comp',
      name: '复合名测试书',
      entries: [
        { id: 'c1', kind: 'character', enabled: true, name: '苏清寒', gender: 'female' },
        { id: 'c2', kind: 'character', enabled: true, name: '林晚', gender: 'female' },
      ],
    },
    matchReason: 'explicit_bind',
    input: { targetText: '苏清寒与林晚坐在咖啡厅。' },
  });
  const compScoped = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      anchor_quote: '苏清寒与林晚坐在咖啡厅。',
      subjects: [{ name: '苏清寒, 林晚', gender: 'female', presence_mode: 'featured' }],
    }],
  }, {
    triggerScope: 'wb_enabled_solo',
    worldbookCtx: wbCompositeCtx,
    cardArchive: wbCompositeCtx.resolvedArchive,
  });
  assert.equal(compScoped.skipped, false, '全合法复合名不得整帧误删');
  assert.deepEqual(compScoped.frames[0].subjects.map((s) => s.name), ['苏清寒', '林晚']);

  // 4. POL-02: NAI 权重块 1.2::1girl, duo:: 减员剥离不劈碎 :: 语法
  const expWeighted = normalizeExpandedPrompt({
    frames: [{
      frame_id: 'f1',
      rating: 'S',
      base_caption: '1.2::1girl, duo::, cafe',
      characters: [{ name: '苏清寒', gender: 'female', prompt: 'silver hair' }],
    }],
  }, {
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }],
      _strippedSubjects: ['路人乙'],
    }],
  }, { characters: [{ name: '苏清寒', gender: 'female', dna: 'silver hair' }] });
  const capW = expWeighted.frames[0].base_caption;
  assert.ok(!/\bduo\b/i.test(capW), '应剥离权重块内的 duo');
  assert.match(capW, /1\.2::1girl::/, `不得劈碎 NAI 权重块语法: ${capW}`);

  // 5. PIPE-01: orchestrator.buildStagePrompt(step=2) 消费 baseStoryboard 作为单帧微调基准
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-v217-be-'));
  t.after(async () => { await fsp.rm(tmpDir, { recursive: true, force: true }); });
  const userDirs = { cineframeDir: tmpDir, worldbooksDir: path.join(tmpDir, 'worldbooks'), cardsDir: path.join(tmpDir, 'cards'), galleryDir: path.join(tmpDir, 'gallery') };
  await fsp.mkdir(userDirs.worldbooksDir, { recursive: true });
  const f3BaseSb = {
    skipped: false,
    frames: [{
      frame_id: 'f3',
      title: '天台黄昏',
      anchor_quote: '她独自站在天台栏杆边望向晚霞。',
      interaction_desc: '晚风吹动长发',
      subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }],
    }],
  };
  const step2PatchPrompt = orchestrator.buildStagePrompt({
    step: 2,
    userDirs,
    payload: {
      cardSlug: 'v217_be',
      targetText: '第一段无关内容。\n\n她独自站在天台栏杆边望向晚霞。',
      userDemand: '改为黄昏暖逆光',
      maxFrames: 1,
      baseStoryboard: f3BaseSb,
    },
  });
  const userPromptStr = step2PatchPrompt.messages.map((m) => m.content).join('\n');
  assert.match(userPromptStr, /待微调的原帧分镜基准/);
  assert.match(userPromptStr, /她独自站在天台栏杆边望向晚霞。/);

  // 6. 双模 /bootstrap 返回 serverVersion
  const { createLocalBackend } = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/local-backend.js')).href);
  const localBe = createLocalBackend({ fetchImpl: async () => new Response('{}', { status: 200 }) });
  const localBoot = await localBe.dispatchApiRequest('/bootstrap', { method: 'GET' });
  assert.ok(typeof localBoot.serverVersion === 'string' && localBoot.serverVersion.length > 0, '直装模式 /bootstrap 必须返回 serverVersion');

  const srvUserDirs = { root: tmpDir, userImages: path.join(tmpDir, 'user_images') };
  const { router, server: srvApp } = createMiniExpressRouter(srvUserDirs);
  await plugin.init(router);
  const appBase = await startServer(srvApp);
  t.after(async () => {
    await plugin.exit();
    await new Promise((r) => srvApp.close(r));
  });
  const srvBootRes = await fetch(`${appBase}/api/plugins/cineframe/bootstrap`);
  const srvBoot = await srvBootRes.json();
  assert.equal(srvBoot.serverVersion, localBoot.serverVersion, '服务端与直装模式 serverVersion 必须对齐');
});

test('v2.1.7 前端管线与审片台回归：Step4 部分失败/取消挽救前N帧 / 孤儿恢复 failed & cancelled & running maxFrames / tavern_host 传参 / 审片缺Key保稿与继传', async (t) => {
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const prevElProto = globalThis.Element;
  const prevSetTimeout = globalThis.setTimeout;
  const prevRAF = globalThis.requestAnimationFrame;

  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.setTimeout = (fn, ms, ...args) => prevSetTimeout(fn, ms >= 500 && ms <= 5000 ? 5 : ms, ...args);
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  const chatMessages = [
    { is_user: true, mes: '你好', swipe_id: 0 },
    { is_user: false, mes: '正文第一段。\n\n正文第二段。\n\n正文第三段。\n\n正文第四段。', swipe_id: 0, extra: {} },
  ];
  let curChatId = 'chat_v217_pipe';
  let saveChatCount = 0;
  const ackedServerJobs = [];
  const fetchLogs = [];
  let serverJobStore = new Map();
  let generateRawCalls = [];

  const stCtx = {
    chat: chatMessages,
    chatId: curChatId,
    getCurrentChatId: () => curChatId,
    saveChat: async () => { saveChatCount += 1; },
    extensionSettings: {},
    chatCompletionSettings: { openai_max_tokens: 1024 },
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }),
    eventSource: { on: () => {} },
    event_types: { MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', CHAT_CHANGED: 'CHAT_CHANGED' },
  };

  globalThis.SillyTavern = { getContext: () => stCtx };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: { getContext: () => stCtx },
    TavernHelper: {
      generateRaw: async (opts) => {
        // 模拟真实 JS-Slash-Runner fromGenerateRawConfig 白名单提取（顶层 max_tokens 被丢弃）
        const extracted = {
          ordered_prompts: opts?.ordered_prompts,
          should_silence: opts?.should_silence,
          max_chat_history: opts?.max_chat_history,
          custom_api: opts?.custom_api,
        };
        generateRawCalls.push({ raw: opts, extracted });
        return JSON.stringify({
          skipped: false,
          frames: [{ frame_id: 'f1', anchor_quote: '正文第一段。', subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }] }],
        });
      },
    },
    CineFrame: {
      collectCardBundle: async () => ({ cardSlug: 'card_v217', cardName: '测试卡', worldbookEntries: [] }),
      collectTurnContext: async ({ mesId: mId, swipeId: sId, userDemand }) => ({
        mesId: mId,
        swipeId: sId ?? 0,
        chatId: curChatId,
        targetText: chatMessages[mId]?.mes || '',
        historyText: '',
        stateVars: {},
        mvuStateSummary: '',
        userDemand: userDemand || '',
        cardBundle: { cardSlug: 'card_v217', cardName: '测试卡', worldbookEntries: [] },
      }),
    },
  };

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
  const mesEl = doc.createElement('div');
  mesEl.className = 'mes';
  mesEl.setAttribute('mesid', '1');
  const mesBtns = doc.createElement('div');
  mesBtns.className = 'mes_buttons';
  mesEl.appendChild(mesBtns);
  const mesTextEl = doc.createElement('div');
  mesTextEl.className = 'mes_text';
  for (const txt of ['正文第一段。', '正文第二段。', '正文第三段。', '正文第四段。']) {
    const p = doc.createElement('p');
    p.textContent = txt;
    mesTextEl.appendChild(p);
  }
  mesEl.appendChild(mesTextEl);
  chatEl.appendChild(mesEl);

  const sharedModPipe = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  let nextJobSeq = 1;
  let nextRunMode = 'partial_fail';
  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    const bodyObj = init.body ? JSON.parse(init.body) : null;
    fetchLogs.push({ url: urlStr, method: init.method || 'GET', body: bodyObj });

    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({ ok: true, serverVersion: sharedModPipe.CLIENT_VERSION, config: { activeEngine: 'comfyui', llm: { profiles: [], slots: { step1: 'p1', step2: 'p1', step3: 'p1' } } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const jid = `sj_v217_${nextJobSeq++}`;
      if (nextRunMode === 'partial_fail') {
        serverJobStore.set(jid, {
          id: jid,
          status: 'failed',
          error: 'HTTP 429',
          step: 4,
          maxFrames: 4,
          images: [
            { imageId: 'img_pf_1', cardSlug: 'card_v217', imageUrl: '/user/images/cineframe/card_v217/img_pf_1.png', seed: 11 },
            { imageId: 'img_pf_2', cardSlug: 'card_v217', imageUrl: '/user/images/cineframe/card_v217/img_pf_2.png', seed: 12 },
          ],
          storyboard: { frames: [{ frame_id: 'f1', anchor_quote: '正文第一段。' }, { frame_id: 'f2', anchor_quote: '正文第二段。' }] },
        });
      } else if (nextRunMode === 'partial_cancel') {
        serverJobStore.set(jid, {
          id: jid,
          status: 'running',
          step: 4,
          maxFrames: 4,
          images: [
            { imageId: 'img_pc_1', cardSlug: 'card_v217', imageUrl: '/user/images/cineframe/card_v217/img_pc_1.png', seed: 21 },
            { imageId: 'img_pc_2', cardSlug: 'card_v217', imageUrl: '/user/images/cineframe/card_v217/img_pc_2.png', seed: 22 },
          ],
          storyboard: { frames: [{ frame_id: 'f1', anchor_quote: '正文第三段。' }, { frame_id: 'f2', anchor_quote: '正文第四段。' }] },
        });
      } else if (nextRunMode === 'skip_ok') {
        return new Response(JSON.stringify({ ok: true, completed: true, skipped: true, reason: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, jobId: jid, job: { id: jid, status: 'running' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const cancelMatch = urlStr.match(/^\/api\/plugins\/cineframe\/jobs\/([^/]+)\/cancel$/);
    if (cancelMatch) {
      const sj = serverJobStore.get(cancelMatch[1]);
      if (sj) sj.status = 'cancelled';
      return new Response(JSON.stringify({ ok: true, jobId: cancelMatch[1] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const ackMatch = urlStr.match(/^\/api\/plugins\/cineframe\/jobs\/([^/]+)\/ack$/);
    if (ackMatch) {
      ackedServerJobs.push(ackMatch[1]);
      const sj = serverJobStore.get(ackMatch[1]);
      if (sj) sj.ackedAt = new Date().toISOString();
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const getMatch = urlStr.match(/^\/api\/plugins\/cineframe\/jobs\/([^/?]+)$/);
    if (getMatch) {
      const sj = serverJobStore.get(getMatch[1]);
      return new Response(JSON.stringify({ ok: true, job: sj }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (urlStr.startsWith('/api/plugins/cineframe/jobs?')) {
      const list = Array.from(serverJobStore.values()).filter((j) => !j.ackedAt);
      return new Response(JSON.stringify({ ok: true, jobs: list }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/stages/build-prompt') {
      return new Response(JSON.stringify({
        ok: true,
        minTokensFloor: bodyObj?.maxFrames >= 4 ? 6144 : 0,
        messages: [{ role: 'user', content: 'build prompt' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/stages/parse-output') {
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: 'host_parsed' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let idxMod = null;
  t.after(async () => {
    idxMod?.teardownFloatingDock?.();
    if (idxMod?.state?.sseReconnectTimer) {
      clearTimeout(idxMod.state.sseReconnectTimer);
      idxMod.state.sseReconnectTimer = null;
    }
    idxMod?.state?.activeJobs?.clear();
    idxMod?.state?.serverJobMap?.clear();
    await new Promise((r) => prevSetTimeout(r, 30));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
    globalThis.Element = prevElProto;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.requestAnimationFrame = prevRAF;
  });

  idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  idxMod.resetRuntimeModeForTests('server');
  idxMod.state.activeJobs.clear();
  idxMod.state.serverJobMap.clear();
  idxMod.state.inlineErrors.clear();
  idxMod.state.initialized = false;
  idxMod.state.eventsWired = false;
  await idxMod.bootstrap();
  idxMod.state.serverConfig.activeEngine = 'comfyui';
  idxMod.state.serverConfig.llm.slots = { step1: 'p1', step2: 'p1', step3: 'p1' };

  // 1. PIPE-05: Step 4 半途第3帧失败时前2帧保底落盘挂载并 ack
  nextRunMode = 'partial_fail';
  const pfRes = await idxMod.executePipeline({ mesId: 1, swipeId: 0, maxFramesOverride: 4 });
  assert.equal(pfRes.ok, false);
  assert.equal(pfRes.partialCount, 2, '半途失败时必须挽救前 2 张成图');
  assert.equal(chatMessages[1].extra.cineframe.swipes['0'].slots.length, 2);
  await new Promise((r) => prevSetTimeout(r, 20));
  assert.equal(ackedServerJobs.includes('sj_v217_1'), true);

  // 2. PIPE-05: 用户点取消时已成图前2帧一样保底落盘挂载
  nextRunMode = 'partial_cancel';
  const pcPromise = idxMod.executePipeline({ mesId: 1, swipeId: 0, maxFramesOverride: 4 });
  await new Promise((r) => prevSetTimeout(r, 15));
  const runningLocalId = Array.from(idxMod.state.activeJobs.keys())[0];
  assert.ok(runningLocalId);
  await idxMod.cancelJobById(runningLocalId);
  const pcRes = await pcPromise;
  assert.equal(pcRes.cancelled, true);
  assert.equal(pcRes.partialCount, 2, '用户取消时也必须挽救已落盘的前 2 张');
  assert.equal(chatMessages[1].extra.cineframe.swipes['0'].slots.length, 4);

  // 3. PIPE-05/06: 孤儿恢复对 failed 含部分图任务补挂载，以及对 running 4 帧任务恢复 maxFrames 与覆写元数据
  serverJobStore.set('sj_orphan_partial_fail', {
    id: 'sj_orphan_partial_fail',
    chatId: curChatId,
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'cover_orphan',
    targetTextOverride: '封面场景',
    sizeModeOverride: 'landscape',
    characterScopeOverride: 'wb_enabled_focus',
    maxFrames: 4,
    status: 'failed',
    error: '429',
    images: [{ imageId: 'img_of_1', cardSlug: 'card_v217', imageUrl: '/user/images/cineframe/card_v217/img_of_1.png' }],
    storyboard: { frames: [{ frame_id: 'f1', anchor_quote: '封面' }] },
  });
  const recRes = await idxMod.recoverCompletedJobsForChat({ reason: 'test_partial' });
  assert.equal(recRes.recoveredCount, 1);
  const coverSlot = chatMessages[1].extra.cineframe.swipes['0'].slots.find((s) => s.slotGroupId === 'cover_orphan');
  assert.ok(coverSlot);
  assert.equal(coverSlot.targetTextOverride, '封面场景');
  assert.equal(coverSlot.sizeModeOverride, 'landscape');
  assert.equal(coverSlot.characterScopeOverride, 'wb_enabled_focus');

  // 4. LLM-04 / PAR-03: tavern_host 管线 B 补传 chatId/mesId 与消费 minTokensFloor (6144)
  idxMod.state.serverConfig.llm.slots = { step1: 'p1', step2: 'tavern_host', step3: 'tavern_host' };
  await idxMod.executePipeline({ mesId: 1, swipeId: 0, startStep: 2, stopAfterStep: 3, maxFramesOverride: 4 });
  const buildReq = fetchLogs.find((f) => f.url.endsWith('/stages/build-prompt'));
  const parseReq = fetchLogs.find((f) => f.url.endsWith('/stages/parse-output'));
  assert.equal(buildReq.body.chatId, curChatId);
  assert.equal(buildReq.body.mesId, 1);
  assert.equal(parseReq.body.chatId, curChatId);
  assert.equal(parseReq.body.mesId, 1);
  assert.equal(generateRawCalls[0].raw.max_tokens, undefined, '不得向 TavernHelper.generateRaw 顶层传 max_tokens');
  assert.equal(generateRawCalls[0].extracted.custom_api?.max_tokens, 6144, '4 帧 tavern_host 必须通过 custom_api.max_tokens 透传 minTokensFloor=6144');

  // 5. 审片台源码级契约核查：缺 NAI Key 先校验保稿、透传 userDemand/seed、onContinueFromStep2 不硬编码覆盖 pauseMode
  const idxSrc = await fsp.readFile(path.resolve(__dirname, '../client-extension/index.js'), 'utf8');
  const s2Idx = idxSrc.indexOf('onContinueFromStep2:');
  const s2Block = idxSrc.slice(s2Idx, s2Idx + 420);
  assert.ok(s2Block.indexOf('checkStep4KeyReady') > 0 && s2Block.indexOf('checkStep4KeyReady') < s2Block.indexOf('cancelJobById'));
  assert.ok(s2Block.includes('userDemand') && s2Block.includes('seed'));
  assert.ok(!idxSrc.includes("saveServerConfig({ reviewPauseStage: 'none' }"), '不得再静默覆盖服务端 reviewPauseStage');
  const patchIdx = idxSrc.indexOf('onPatchImage:');
  const patchBlock = idxSrc.slice(patchIdx, patchIdx + 650);
  assert.ok(patchBlock.includes('baseStoryboard: version.storyboard'));
  assert.ok(patchBlock.includes('persistMaxFramesOverride: false'));
  const reroll3Idx = idxSrc.indexOf('onRerollFromStep3:');
  const reroll3Block = idxSrc.slice(reroll3Idx, reroll3Idx + 700);
  assert.ok(reroll3Block.includes("pauseModeOverride: 'none'"));
  assert.ok(reroll3Block.includes('persistMaxFramesOverride: false'));
});

test('v2.1.7 Portal 与多锚点挂载回归：[data-cf-slot-portal] 同父容器不倒置 / 多帧同槽隔离 / 删空恢复占位 img / 嵌套 Portal 隔离 / 报错横幅互不误删 / legacy_ 切删', async (t) => {
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const prevElProto = globalThis.Element;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevSetTimeout = globalThis.setTimeout;

  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  const chatMessages = [
    { is_user: true, mes: 'hi', swipe_id: 0 },
    {
      is_user: false,
      mes: 'story',
      swipe_id: 0,
      extra: {
        cineframe: {
          swipes: {
            0: {
              slots: [
                { slotGroupId: 's1', anchorText: '段落一的描写内容', activeVersionId: 'v1', versions: [{ id: 'v1', imageId: 'i1', imageUrl: '/u/1.png', storyboard: {} }] },
                { slotGroupId: 's2', anchorText: '段落二的描写内容', activeVersionId: 'v2', versions: [{ id: 'v2', imageId: 'i2', imageUrl: '/u/2.png', storyboard: {} }] },
                { slotGroupId: 's3', anchorText: '段落三的描写内容', activeVersionId: 'v3', versions: [{ id: 'v3', imageId: 'i3', imageUrl: '/u/3.png', storyboard: {} }] },
                { slotGroupId: 's4', anchorText: '段落四的描写内容', activeVersionId: 'v4', versions: [{ id: 'v4', imageId: 'i4', imageUrl: '/u/4.png', storyboard: {} }] },
                { slotGroupId: 'inner_cover', activeVersionId: 'vc1', versions: [{ id: 'vc1', imageId: 'ic1', imageUrl: '/u/c1.png', storyboard: {} }] },
              ],
            },
          },
        },
        forgeDirector: {
          swipes: {
            0: {
              slots: [
                { id: 'fd_old', activeVersionId: 'lv1', versions: [{ id: 'lv1', imageUrl: '/u/lv1.png' }, { id: 'lv2', imageUrl: '/u/lv2.png' }] },
              ],
            },
          },
        },
      },
    },
  ];
  const stCtx = {
    chat: chatMessages,
    chatId: 'chat_portal_v217',
    getCurrentChatId: () => 'chat_portal_v217',
    saveChat: async () => {},
    extensionSettings: {},
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }),
    eventSource: { on: () => {} },
    event_types: {},
  };
  globalThis.SillyTavern = { getContext: () => stCtx };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: { getContext: () => stCtx },
  };
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });

  t.after(async () => {
    await new Promise((r) => prevSetTimeout(r, 20));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
    globalThis.Element = prevElProto;
    globalThis.requestAnimationFrame = prevRAF;
  });

  const floorMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/floor-card-ui.js')).href);
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
  const mesEl = doc.createElement('div');
  mesEl.className = 'mes';
  mesEl.setAttribute('mesid', '1');
  const mesTextEl = doc.createElement('div');
  mesTextEl.className = 'mes_text';

  // BUG-4B + P3: 同一个 story-card 父容器包裹 4 段正文 <p> 和嵌套 portal
  const storyCard = doc.createElement('div');
  storyCard.className = 'story-card';
  const p1 = doc.createElement('p'); p1.textContent = '段落一的描写内容足够长以作为可靠锚点。';
  const p2 = doc.createElement('p'); p2.textContent = '段落二的描写内容足够长以作为可靠锚点。';
  const p3 = doc.createElement('p'); p3.textContent = '段落三的描写内容足够长以作为可靠锚点。';
  const p4 = doc.createElement('p'); p4.textContent = '段落四的描写内容足够长以作为可靠锚点。';
  const outerPortal = doc.createElement('div');
  outerPortal.setAttribute('data-cf-slot-portal', 'outer_panel');
  const outerPh = doc.createElement('img');
  outerPh.setAttribute('src', 'outer_ph.png');
  const innerPortal = doc.createElement('div');
  innerPortal.setAttribute('data-cf-slot-portal', 'inner_cover');
  const innerPh = doc.createElement('img');
  innerPh.setAttribute('src', 'inner_ph.png');
  innerPortal.appendChild(innerPh);
  outerPortal.appendChild(outerPh);
  outerPortal.appendChild(innerPortal);

  storyCard.appendChild(p1);
  storyCard.appendChild(p2);
  storyCard.appendChild(p3);
  storyCard.appendChild(p4);
  storyCard.appendChild(outerPortal);
  mesTextEl.appendChild(storyCard);
  mesEl.appendChild(mesTextEl);
  chatEl.appendChild(mesEl);

  // 1. BUG-4B: storyCard 不得被误判为尾部前端容器
  assert.equal(floorMod.findTrailingFrontendBoundary(mesTextEl), null);

  let deletedCall = null;
  let setActiveCall = null;
  const stateStub = idxMod.state;
  const mgr = floorMod.createFloorCardManager({
    getState: () => stateStub,
    getPrefs: () => ({ insertPosition: 'anchor', themeMode: 'dark' }),
    getActiveEngine: () => 'nai',
    showToast: () => {},
    onSetActiveVersion: (...args) => { setActiveCall = args; },
    onDeleteVersion: (...args) => { deletedCall = args; },
  });
  mgr.reconcileAllMessages();

  // 2. 4 帧锚点顺序保持 P1 -> F1 -> P2 -> F2 -> P3 -> F3 -> P4 -> F4
  assert.equal(p1.nextElementSibling?.dataset?.cfSlotId, 's1');
  assert.equal(p2.nextElementSibling?.dataset?.cfSlotId, 's2');
  assert.equal(p3.nextElementSibling?.dataset?.cfSlotId, 's3');
  assert.equal(p4.nextElementSibling?.dataset?.cfSlotId, 's4');
  assert.equal(p1.nextElementSibling?.dataset?.cfMountMode, 'anchor');

  // 3. P3: 嵌套 Portal 互不冒名填充
  assert.equal(innerPortal.getAttribute('data-cf-portal-filled'), '1');
  assert.equal(outerPortal.getAttribute('data-cf-portal-filled'), null, '内层填充不得误标外层 portal');
  assert.ok(outerPortal.children.includes(outerPh), '外层占位 <img> 必须完好保留');

  // 4. P2: 删空 inner_cover 版本后，data-cf-portal-filled 移除且占位 <img> 归位
  chatMessages[1].extra.cineframe.swipes['0'].slots = chatMessages[1].extra.cineframe.swipes['0'].slots.filter((s) => s.slotGroupId !== 'inner_cover');
  mgr.reconcileAllMessages();
  assert.equal(innerPortal.getAttribute('data-cf-portal-filled'), null);
  assert.ok(innerPortal.children.includes(innerPh), '删空 Portal 槽后占位 <img> 必须恢复归位');

  // 5. PIPE-04: 具名 Portal 槽位 4 帧回写全收拢进同槽，绝不泄漏匿名正文槽
  idxMod.upsertResultsIntoMessage({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'inner_cover',
    items: [
      { frame: { imageId: 'p4_1', cardSlug: 'c', url: '/u/p4_1.png' } },
      { frame: { imageId: 'p4_2', cardSlug: 'c', url: '/u/p4_2.png' } },
      { frame: { imageId: 'p4_3', cardSlug: 'c', url: '/u/p4_3.png' } },
      { frame: { imageId: 'p4_4', cardSlug: 'c', url: '/u/p4_4.png' } },
    ],
  });
  const innerSlots = chatMessages[1].extra.cineframe.swipes['0'].slots.filter((s) => s.slotGroupId === 'inner_cover');
  assert.equal(innerSlots.length, 1);
  assert.equal(innerSlots[0].versions.length, 4, '具名 Portal 4 帧必须全部收纳在同一槽 versions 中');
  const strayAnonSlots = chatMessages[1].extra.cineframe.swipes['0'].slots.filter((s) => /^slot_/.test(s.slotGroupId));
  assert.equal(strayAnonSlots.length, 0, '具名 Portal 多帧不得向正文泄漏匿名槽');

  // 6. BUG-4D: 清理具名槽不得误删 :main 错误横幅
  idxMod.state.inlineErrors.set('1:0:main', { key: '1:0:main', message: 'main err' });
  idxMod.state.inlineErrors.set('1:0:inner_cover', { key: '1:0:inner_cover', message: 'cover err' });
  idxMod.clearTrackedJobsAndErrorsForServerJob('sj_c', 1, 0, 'inner_cover');
  assert.equal(idxMod.state.inlineErrors.has('1:0:inner_cover'), false);
  assert.equal(idxMod.state.inlineErrors.has('1:0:main'), true, '具名槽完成不得误删 :main 报错');

  // 7. P5/P6: legacy_ 槽通过 index.js 真实回调可切换版本 & 删除版本
  const legacyHost = mesTextEl.querySelector('.cf-illust-host[data-cf-slot-id="legacy_fd_old"]');
  assert.ok(legacyHost, 'legacy_fd_old 应被挂载');
  const idxBootSrc = await fsp.readFile(path.resolve(__dirname, '../client-extension/index.js'), 'utf8');
  assert.ok(idxBootSrc.includes('findLegacySlotEntry'), 'onSetActiveVersion 与 onDeleteVersion 必须支持 legacy_ 槽定位');
  void deletedCall; void setActiveCall;
});

test('v2.1.7 世界书脏状态与双端联动回归：勾选 + scope 开关自动静默保存同步 activeWorldbook / prevWbCharacterScope 记忆 / 全局书显示 / alias_match 解绑', async (t) => {
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = doc;
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  const wbMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-worldbook.js')).href);
  const dirMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-director.js')).href);

  const bookDisk = {
    id: 'wb_v217_sync',
    name: '同步测试书',
    entries: [
      { id: 'c1', kind: 'character', enabled: true, name: '角色A', gender: 'female' },
      { id: 'c2', kind: 'character', enabled: true, name: '角色B', gender: 'female' },
    ],
  };
  const globalBook = {
    id: 'wb_global_v217',
    name: '全局测试书',
    isGlobal: true,
    entries: [
      { id: 'gc1', kind: 'character', enabled: true, name: '全局角色G1', gender: 'female' },
      { id: 'gc2', kind: 'character', enabled: true, name: '全局角色G2', gender: 'male' },
    ],
  };

  const stObj = {
    activeJobs: new Map(),
    inlineErrors: new Map(),
    worldbooks: [bookDisk, globalBook],
    globalWorldbooks: [globalBook],
    editingWorldbook: JSON.parse(JSON.stringify(bookDisk)),
    activeWorldbook: JSON.parse(JSON.stringify(bookDisk)),
    activeWorldbookMatchReason: 'alias_match',
    currentCardBundle: { cardSlug: 'card_wb_217', cardName: '同步卡' },
    writerKnowledgeModules: [],
    wbDirty: false,
  };
  const prefsObj = {
    ...sharedMod.DEFAULT_LOCAL_PREFS,
    characterScope: 'all',
    prevGeneralCharacterScope: 'all',
    prevWbCharacterScope: 'wb_enabled_solo',
  };
  const savedBooks = [];
  const bindCalls = [];
  let dirRenders = 0;

  const uiCtx = {
    deps: {
      onSaveWorldbook: async (b) => {
        savedBooks.push(JSON.parse(JSON.stringify(b)));
        stObj.activeWorldbook = JSON.parse(JSON.stringify(b));
        stObj.editingWorldbook = JSON.parse(JSON.stringify(b));
      },
      onSelectWorldbook: async (id) => {
        if (id === '__none__') stObj.editingWorldbook = null;
      },
      onBindWorldbook: async (payload) => { bindCalls.push(payload); },
    },
    getState: () => stObj,
    getPrefs: () => prefsObj,
    savePrefs: () => {},
    getServerConfig: () => ({ activeEngine: 'nai', chains: [], nai: {}, comfyui: {}, llm: { profiles: [], slots: {} } }),
    saveServerConfig: async () => ({ ok: true }),
    getWriterPresetsAll: () => [],
    getActiveWriterPreset: () => null,
    getAllChains: () => [],
    showToast: () => {},
    announce: () => {},
    render: (arg) => { if (arg === 'director') dirRenders += 1; },
    syncHeader: () => {},
  };

  const wbTab = wbMod.createWorldbookTab(uiCtx);
  const makeMiniNode = (dataset = {}, initProps = {}) => {
    const listeners = new Map();
    const classSet = new Set();
    return {
      dataset,
      ...initProps,
      classList: {
        toggle: (cls, force) => {
          const on = force !== undefined ? Boolean(force) : !classSet.has(cls);
          if (on) classSet.add(cls);
          else classSet.delete(cls);
        },
        contains: (cls) => classSet.has(cls),
      },
      closest: () => null,
      querySelector: () => null,
      addEventListener: (ev, fn) => {
        const arr = listeners.get(ev) || [];
        arr.push(fn);
        listeners.set(ev, arr);
      },
      async trigger(ev) {
        for (const fn of listeners.get(ev) || []) {
          await fn({ target: this, currentTarget: this });
        }
      },
    };
  };

  const renderWbHtml = wbTab.render();

  // 1. 徽标类名必须使用 cf-badge--warn / cf-badge--ok
  assert.ok(!renderWbHtml.includes('cf-badge is-warn'), '不得使用无效类名 cf-badge is-warn');
  assert.ok(!renderWbHtml.includes('cf-badge is-ok'), '不得使用无效类名 cf-badge is-ok');
  assert.ok(renderWbHtml.includes('cf-badge cf-badge--warn'));

  // 2. 取消勾选角色B -> state.wbDirty 为 true -> 点击 .cf-wb-scope-bar 开关 -> 自动持久化并同步 activeWorldbook
  const chkB = makeMiniNode({ cfWbEntryEnable: 'c2' }, { checked: true });
  const scopeHintNode = makeMiniNode({}, { textContent: '' });
  const dirtyBadgeNode = makeMiniNode({}, { hidden: true });
  const scopeToggle = makeMiniNode({}, { checked: false });
  const focusBtn = makeMiniNode({ cfWbScopeMode: 'wb_enabled_focus' });
  const shelfSel = makeMiniNode({}, { value: 'wb_v217_sync' });
  const wbRootStub = {
    isConnected: true,
    querySelector: (sel) => {
      if (sel === '[data-cf-wb-scope-toggle]') return scopeToggle;
      if (sel === '[data-cf-wb-scope-hint]') return scopeHintNode;
      if (sel === '[data-cf-wb-dirty-badge]') return dirtyBadgeNode;
      if (sel === '[data-cf-wb-select]') return shelfSel;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-cf-wb-entry-enable]') return [chkB];
      if (sel === '[data-cf-wb-scope-mode]') return [focusBtn];
      return [];
    },
  };
  const entriesWrapStub = {
    querySelectorAll: (sel) => (sel === '[data-cf-wb-entry-enable]' ? [chkB] : []),
  };
  wbRootStub.querySelector = (sel) => {
    if (sel === '[data-cf-wb-entries-wrap]') return entriesWrapStub;
    if (sel === '[data-cf-wb-scope-toggle]') return scopeToggle;
    if (sel === '[data-cf-wb-scope-hint]') return scopeHintNode;
    if (sel === '[data-cf-wb-dirty-badge]') return dirtyBadgeNode;
    if (sel === '[data-cf-wb-select]') return shelfSel;
    return null;
  };
  wbTab.wire(wbRootStub, {});

  chkB.checked = false;
  await chkB.trigger('change');
  assert.equal(stObj.wbDirty, true, '勾选变更必须同步到全局 state.wbDirty');

  scopeToggle.checked = true;
  await scopeToggle.trigger('change');
  assert.equal(savedBooks.length, 1, '开启 scope 开关时若有脏草稿必须自动保存落盘');
  assert.equal(savedBooks[0].entries.find((e) => e.id === 'c2').enabled, false);
  assert.equal(stObj.activeWorldbook.entries.find((e) => e.id === 'c2').enabled, false);
  assert.equal(stObj.wbDirty, false);
  assert.equal(prefsObj.characterScope, 'wb_enabled_solo');

  // 3. prevWbCharacterScope 记忆：切允许同框 -> 关掉开关 -> 再开开关，恢复 wb_enabled_focus
  await focusBtn.trigger('click');
  assert.equal(prefsObj.characterScope, 'wb_enabled_focus');
  assert.equal(prefsObj.prevWbCharacterScope, 'wb_enabled_focus');

  scopeToggle.checked = false;
  await scopeToggle.trigger('change');
  assert.equal(prefsObj.characterScope, 'all');

  scopeToggle.checked = true;
  await scopeToggle.trigger('change');
  assert.equal(prefsObj.characterScope, 'wb_enabled_focus', '重开开关必须记忆并恢复 wb_enabled_focus');

  // 4. alias_match 时下拉选 __none__ 必须调用 unbind
  shelfSel.value = '__none__';
  await shelfSel.trigger('change');
  assert.equal(bindCalls.length, 1);
  assert.equal(bindCalls[0].action, 'unbind');

  // 5. 未挂主书但有全局附加书时，仍然渲染 .cf-wb-scope-bar 并计入全局角色数
  stObj.editingWorldbook = null;
  const globalOnlyWbHtml = wbTab.render();
  assert.ok(globalOnlyWbHtml.includes('data-cf-wb-scope-toggle'), '仅挂载全局附加书时也必须展示 .cf-wb-scope-bar');
  assert.match(globalOnlyWbHtml, /2\/2/);

  // 6. tab-director 切换 characterScope 触发 render()
  const dirTab = dirMod.createDirectorTab({ ...uiCtx, render: () => { dirRenders += 1; } });
  const dirScopeSel = makeMiniNode({ cfDirPref: 'characterScope' }, { value: 'all' });
  const dirRootStub = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-cf-dir-pref]' ? [dirScopeSel] : []),
  };
  dirTab.wire(dirRootStub, {});
  const rendersBefore = dirRenders;
  dirScopeSel.value = 'wb_enabled_solo';
  await dirScopeSel.trigger('change');
  assert.ok(dirRenders > rendersBefore, '总控切换 characterScope 后必须触发 uiCtx.render()');
  void dirRenders;
});

test('Wave 1 红队二轮对抗回归：ADV-R01~R20 与核心 P1（权重空壳 / 全局别名反吞禁用 / 同位语不误劈 / POV放行2girls / /bootstrap限时防死锁 / 画廊>200与直出 / 自我发色防自伤 / NAI V5 负向剥离 / 网关SSE与400诊断）', async (t) => {
  const { normalizeExpandedPrompt } = require('../server-plugin/core/schema-guard');
  const { registerHook, runHooks } = require('../server-plugin/core/pack-registry');
  const orchestrator = require('../server-plugin/core/orchestrator');
  const { isOpenAiFixedTempModel } = require('../server-plugin/core/llm-gateway');

  // 1. ADV-R01: SD/WebUI/NAI 权重块剥除不留 (:1.2) / {:1.2} / [:0.9] / 1.2::::
  const r01Plan = {
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }],
      _strippedSubjects: ['路人甲'],
    }],
  };
  const r01Exp = normalizeExpandedPrompt({
    frames: [{
      frame_id: 'f1',
      rating: 'S',
      base_caption: '(duo:1.2), {2girls:1.2}, [duo:0.9], [1boy:0.8], 1.2::duo::::, (1girl, duo:1.2), blue sky',
      characters: [{ name: '苏清寒', gender: 'female', prompt: 'silver hair' }],
    }],
  }, r01Plan, { characters: [{ name: '苏清寒', gender: 'female', dna: 'silver hair' }] });
  const r01Cap = r01Exp.frames[0].base_caption;
  assert.ok(!/[:(\[{]\s*:\s*\d|::\s*::|\(\s*\)|\{\s*\}|\[\s*\]/.test(r01Cap), `不得残留悬空权重空壳: ${r01Cap}`);
  assert.ok(!/\b(?:duo|2girls|1boy)\b/i.test(r01Cap), `应剥除全部多余人数/群像词: ${r01Cap}`);
  assert.match(r01Cap, /\(1girl:1\.2\)/, `混合权重块应保留有效标签与权重: ${r01Cap}`);
  assert.match(r01Cap, /\bblue sky\b/);

  // 2. ADV-R02 + B-6/B-9/B-20: 主书禁用 "Saber" 不被全局 "Saber (Alter)" 别名吞掉，全角括号归一，二级回退优先 __none__
  const saberPrimary = {
    id: 'wb_saber_main',
    name: '主书',
    entries: [
      { id: 'c_dis', kind: 'character', enabled: false, name: 'Saber', aliases: [] },
      { id: 'l_dis', kind: 'lore', enabled: true, triggerMode: 'constant', targetCharacters: ['Saber'], contentStep2: '禁止激活的Saber设定' },
    ],
  };
  const saberGlobal = {
    id: 'wb_saber_global',
    name: '全局书',
    isGlobal: true,
    entries: [
      { id: 'g_alt', kind: 'character', enabled: true, name: 'Saber (Alter)', aliases: ['Saber', '黑呆'], dnaTags: 'pale skin, yellow eyes' },
    ],
  };
  const saberCtx = activateWorldbookContext({
    primaryBook: saberPrimary,
    globalBooks: [saberGlobal],
    input: { targetText: 'Saber 站在窗边，剑尖朝下。' },
  });
  assert.ok(saberCtx.activeSummary.disabledRoster.some((d) => d.name === 'Saber'), '主书禁用 Saber 绝不可被全局别名吞掉');
  const alterInRoster = saberCtx.activeSummary.enabledRoster.find((r) => r.name === 'Saber (Alter)');
  assert.ok(alterInRoster && !alterInRoster.aliases.includes('Saber'), '全局启用角色应剥离与主书禁用撞车的别名 Saber');
  assert.equal(saberCtx.directMatchedCharacterNames.length, 0, '正文仅出现 Saber 时不得直接激活全局 Saber (Alter)');
  assert.equal(saberCtx.isSmallRosterFallback, true);
  assert.ok(!saberCtx.step2LoreBlock.includes('禁止激活的Saber设定'), '指向被禁用角色 Saber 的 Lore 不得因 Saber (Alter) 裸名激活');

  const fullwidthDisCtx = activateWorldbookContext({
    primaryBook: { id: 'wb_fw', name: '全角', entries: [{ id: 'd1', kind: 'character', enabled: false, name: 'Saber（Alter）' }] },
    globalBooks: [{ id: 'wb_hw', name: '半角', isGlobal: true, entries: [{ id: 'e1', kind: 'character', enabled: true, name: 'Saber (Alter)', dnaTags: 'pale skin' }] }],
    input: { targetText: 'Saber (Alter) 站在窗边。' },
  });
  assert.equal(fullwidthDisCtx.activeSummary.enabledRoster.length, 0, '全角与半角括号差异不得绕过主书禁用');

  const unbindTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-adv-wb-'));
  t.after(async () => { await fsp.rm(unbindTmpDir, { recursive: true, force: true }); });
  const wbTestDirs = { cineframeDir: unbindTmpDir };
  await fsp.mkdir(path.join(unbindTmpDir, 'worldbooks'), { recursive: true });
  await fsp.writeFile(path.join(unbindTmpDir, 'worldbooks', 'wb_mycard.json'), JSON.stringify({ id: 'wb_mycard', name: 'MyCard · 绘图世界书', boundCards: ['MyCard v2.0'], entries: [] }));
  const unbindRes = resolveWorldbooksForCard({
    cardSlug: 'MyCard_v3.0',
    cardName: 'MyCard v3.0',
    cfg: { cardWorldbookMap: { 'MyCard v2.0': 'wb_mycard', 'MyCard v1.0': '__none__' } },
    userDirs: wbTestDirs,
  });
  assert.equal(unbindRes.matchReason, 'unbound_explicit', '二级回退应优先尊重同基名 __none__ 解绑');
  assert.equal(unbindRes.primaryBook, null);

  // 3. ADV-R03: 逗号同位语 / 头衔 / & 专名绝不误劈
  const r03WbCtx = {
    enabledRoster: [{ id: 'e1', name: '苏清寒', aliases: [], gender: 'female' }, { id: 'e2', name: '林晚', aliases: [], gender: 'female' }],
    disabledRoster: [{ id: 'd1', name: '李慕白', aliases: [], gender: 'male' }],
  };
  const r03Sb = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      title: '与李慕白的对峙',
      subjects: [
        { name: 'Jack, the Ripper', gender: 'male', presence_mode: 'featured' },
        { name: 'R&D', gender: 'other', presence_mode: 'featured' },
        { name: '李慕白，剑阁首席', gender: 'male', presence_mode: 'featured' },
        { name: '苏清寒, 林晚', gender: 'female', presence_mode: 'featured' },
      ],
    }],
  }, { triggerScope: 'all', worldbookCtx: r03WbCtx });
  const r03Names = r03Sb.frames[0].subjects.map((s) => s.name);
  assert.ok(r03Names.includes('Jack, the Ripper'), '英文逗号同位语不得被拆成两人');
  assert.ok(r03Names.includes('R&D'), '& 专名不得被劈成 R 与 D');
  assert.ok(!r03Names.includes('剑阁首席') && !r03Names.some((n) => n.includes('李慕白')), '禁用角色带头衔应整槽剔除，绝不留下幻影头衔');
  assert.ok(r03Names.includes('苏清寒') && r03Names.includes('林晚'), '全已知多角色逗号复合槽仍应正常拆分');
  assert.ok(!r03Sb.frames[0].title.includes('李慕白') && r03Sb.frames[0].title.length > 0, 'ADV-R15: title 净化为空时不得回退含禁用角色的原值');

  // 4. ADV-R04 + ADV-R05: finalizeKeptFrame 不短路居中 + POV 上下文仅豁免异性单人词并仍剥 2girls + 对称识别 pov hands
  const r04Sb = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [
        { name: '苏清寒', gender: 'female', position: 'left', presence_mode: 'featured' },
        { name: '林晚', gender: 'female', presence_mode: 'background' },
      ],
    }],
  }, { triggerScope: 'wb_enabled_solo', worldbookCtx: { enabledRoster: [{ name: '苏清寒', gender: 'female' }], disabledRoster: [] } });
  assert.equal(r04Sb.frames[0].subjects.find((s) => s.name === '苏清寒').position, 'center', 'ADV-R04: 唯一 featured + pov_ambient 应居中');

  const r05Exp = normalizeExpandedPrompt({
    frames: [{
      frame_id: 'f1',
      rating: 'S',
      base_caption: '2girls, 1boy, male hands on her hips, bedroom',
      characters: [{ name: '苏清寒', gender: 'female', prompt: 'silver hair' }],
    }],
  }, {
    skipped: false,
    frames: [{ frame_id: 'f1', subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }] }],
  }, { characters: [{ name: '苏清寒', gender: 'female', dna: 'silver hair' }] });
  assert.ok(!/\b2girls\b/i.test(r05Exp.frames[0].base_caption), `ADV-R05: 命中 POV 手部上下文仍应剥离 2girls: ${r05Exp.frames[0].base_caption}`);
  assert.match(r05Exp.frames[0].base_caption, /\b1boy\b/, 'ADV-R05: 命中 POV 手部上下文应保留异性单人词 1boy');
  assert.match(r05Exp.frames[0].base_caption, /\b1girl\b/, 'ADV-R05: 应补齐主体 1girl');
  assert.ok(!/\bsolo\b/i.test(r05Exp.frames[0].base_caption), 'ADV-R05: POV 手部上下文不得强插冲突 solo');

  const r05bExp = normalizeExpandedPrompt({
    frames: [{
      frame_id: 'f1',
      rating: 'S',
      base_caption: '2girls, 1boy, bedroom',
      characters: [{ name: '男主', gender: 'male', prompt: 'pov_hands, male hands reaching' }],
    }],
  }, {
    skipped: false,
    frames: [{ frame_id: 'f1', subjects: [{ name: '男主', gender: 'male', presence_mode: 'featured' }] }],
  }, {});
  assert.match(r05bExp.frames[0].base_caption, /\b1boy\b/, 'characters[].prompt 含 pov_hands 时应豁免 1boy 不被剥离');

  // 5. ADV-R08 / R09 / R10: Polisher 非人槽、自指发色不自伤、混合帧剥 solo
  const r08NonHuman = polishExpandedFrame({
    frame_id: 'f_nh',
    rating: 'S',
    base_caption: '1girl, extreme close-up, outdoors',
    characters: [
      { name: '苏清寒', gender: 'female', prompt: '1girl, black hair, amber eyes' },
      { name: '布丁', gender: 'female', prompt: 'a large fluffy golden retriever dog, brown fur, yellow eyes' },
    ],
  }, { cardArchive: { characters: [{ name: '苏清寒', gender: 'female', dna: 'black hair, amber eyes' }] } });
  assert.match(r08NonHuman.base_caption, /\bextreme close-up\b/, '宠物槽不得按双人把特写改写为 upper body');
  assert.ok(!/\byellow eyes\b/i.test(r08NonHuman.characters[0].uc), '宠物槽发瞳色不得注入人类 UC');

  const r08HumanOther = polishExpandedFrame({
    frame_id: 'f_ho',
    rating: 'S',
    base_caption: '2people, dusk',
    characters: [
      { name: '阿澄', gender: 'other', prompt: 'androgynous figure walking her dog, silver hair, blue eyes' },
      { name: '苏清寒', gender: 'female', prompt: '1girl, black hair, amber eyes' },
    ],
  }, {});
  assert.match(r08HumanOther.characters[1].uc, /\bsilver hair\b/, 'gender=other 人类 walking her dog 不得误判非人，应参与跨轨防串色');
  assert.ok(!/\bgirl\b/i.test(r08HumanOther.characters[0].prompt), 'gender=other 缺头时不得强补 girl');

  const r09SelfHair = polishExpandedFrame({
    frame_id: 'f_sh',
    rating: 'S',
    base_caption: '2girls, balcony',
    characters: [
      { name: '角色A', gender: 'female', prompt: '1girl, one hand brushing her own long blonde hair, blue eyes' },
      { name: '角色B', gender: 'female', prompt: '1girl, blonde hair, green eyes' },
    ],
  }, {});
  assert.ok(!/\bblonde hair\b/i.test(r09SelfHair.characters[0].uc), 'ADV-R09: 自指梳发动作绝不可把自身 blonde hair 塞入自己负向 UC');

  const r10Mixed = polishExpandedFrame({
    frame_id: 'f_mix',
    rating: 'S',
    base_caption: 'solo, 1girl, upper body',
    characters: [
      { name: '苏清寒', gender: 'female', prompt: '1girl, silver hair' },
      { name: '玩家', gender: 'male', prompt: 'pov, head out of frame, 1boy, male hand' },
    ],
  }, {
    storyboardFrame: {
      subjects: [
        { name: '苏清寒', gender: 'female', presence_mode: 'featured' },
        { name: '玩家', gender: 'male', presence_mode: 'pov_ambient' },
      ],
    },
  });
  assert.ok(!/\bsolo\b/i.test(r10Mixed.base_caption), 'ADV-R10: 1 featured + 1 pov_ambient 混合帧必须剥离互斥 solo');

  // 6. r2_04 B-09 & B-10: dialect-compiler 过滤空轨 + NAI V5 负向自冲突剥离
  const naiEmptyTrackSpec = compileForNai({
    frame_id: 'f_v5',
    rating: 'S',
    base_caption: '1girl, solo, silver hair',
    negative_extra: 'lowres, silver hair, red eyes',
    characters: [
      { name: '白汐', prompt: '1girl, silver hair, blue eyes', uc: 'silver hair, black hair, bad hands' },
      { name: '空轨角色', prompt: '', uc: 'bad anatomy' },
    ],
  }, null, { model: 'nai-diffusion-5-full', seed: 12345 });
  assert.equal(naiEmptyTrackSpec.payload.parameters.v4_prompt.caption.char_captions.length, 1, 'B-09: 空 prompt 轨道必须过滤');
  assert.equal(naiEmptyTrackSpec.payload.parameters.v4_negative_prompt.caption.char_captions.length, 1, 'B-09: 正负轨道必须同步过滤保持 1:1');
  assert.ok(!/\bsilver hair\b/i.test(naiEmptyTrackSpec.payload.parameters.negative_prompt), 'B-10: NAI V5 全局负向不得保留正向已有发色');
  const v5TrackNeg = naiEmptyTrackSpec.payload.parameters.v4_negative_prompt.caption.char_captions[0].char_caption;
  assert.ok(!/\bsilver hair\b/i.test(v5TrackNeg), 'B-10: NAI V5 角色负向不得压制自身正向 silver hair');
  assert.match(v5TrackNeg, /\bblack hair\b/, 'NAI V5 角色负向应保留他角防串色 black hair');

  // 7. ADV-R11 & ADV-R12: Step 3 外部换装归属精确边界与去粘滞
  const outfits = [{ name: '默认校服', scene_hint: '日常', tags: 'school uniform', rating: 'S' }];
  const pickedGenericLine = pickBestOutfitForCharacter(outfits, [{ subjects: [{ name: '清寒' }] }], ['清寒'], {
    otherCharNames: ['苏清寒', '玩家'],
    stateSummary: '林晚: 刚从外面回来\n\n- 当前换装: [外部专属换装] 黑色夜行衣',
  });
  assert.equal(pickedGenericLine, null, 'ADV-R11: 通用字段前缀 "- 当前换装:" + 空行清零应正确豁免卡面衣橱');
  const pickedOtherSubstr = pickBestOutfitForCharacter(outfits, [{ subjects: [{ name: '清寒' }] }], ['清寒'], {
    otherCharNames: ['苏清寒', '玩家'],
    stateSummary: '苏清寒: [外部专属换装] 红色长裙',
  });
  assert.ok(pickedOtherSubstr && pickedOtherSubstr.name === '默认校服', 'ADV-R12: 第三方 "苏清寒" 不得子串误伤 "清寒"');

  // 8. ADV-R13 / R14: female_only 缺省性别放行 & male_only 排除 pov_ambient & 通用玩家代称保护
  const femUnknown = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{ frame_id: 'f1', subjects: [{ name: '书外新女主', gender: '', presence_mode: 'featured' }] }],
  }, { triggerScope: 'female_only' });
  assert.equal(femUnknown.skipped, false, 'ADV-R13: female_only 下缺省性别书外角色不得静默整帧丢弃');

  const malePovOnly = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [
        { name: '白汐', gender: 'female', presence_mode: 'featured' },
        { name: '玩家', gender: 'male', presence_mode: 'pov_ambient' },
      ],
    }],
  }, { triggerScope: 'male_only' });
  assert.equal(malePovOnly.skipped, true, 'ADV-R13: male_only 下无脸 pov_ambient 男手不得单独放行纯女性主体帧');

  const playerAliasArchive = {
    characters: [{ name: '路人甲', aliases: ['你', 'user'], gender: 'female', dna: 'brown hair' }],
    player: { enabled: false, name: '主角', framePreference: 'hidden' },
  };
  const hiddenAliasSb = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [
        { name: '苏清寒', gender: 'female', presence_mode: 'featured' },
        { name: '你', gender: 'male', presence_mode: 'featured' },
      ],
    }],
  }, { cardArchive: playerAliasArchive });
  assert.deepEqual(hiddenAliasSb.frames[0].subjects.map((s) => s.name), ['苏清寒'], 'ADV-R14: NPC 别名含 "你" 不得反杀隐藏玩家通用代称识别');

  // 9. ADV-R16~R19: runHooks null 防护 / reviewPauseStage 空串统一 / job_cancelled 单发去重 / llm-gateway SSE与400诊断
  const unregNull = registerHook('afterPlan', () => null);
  try {
    const hookVal = await runHooks('afterPlan', { skipped: false, frames: [{ frame_id: 'f1' }] });
    assert.ok(hookVal && Array.isArray(hookVal.frames), 'ADV-R16: runHooks 必须忽略返回 null');
  } finally {
    unregNull();
  }

  assert.equal(isOpenAiFixedTempModel('gpt-5.1'), true);
  assert.equal(isOpenAiFixedTempModel('my-o3-proxy'), true);
  assert.equal(isOpenAiFixedTempModel('gpt-4o'), false);

  // LLM 400 "max_tokens is not permitted" 应走参数切换而非降级上限；"must be > 1024" 不得下调至 1024；SSE 提取 usage & finishReason
  const llmBodiesSeen = [];
  let llmMockMode = 'param_switch';
  const advLlmSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { llmBodiesSeen.push(JSON.parse(raw || '{}')); } catch { llmBodiesSeen.push({}); }
      if (llmMockMode === 'param_switch') {
        if (llmBodiesSeen.length === 1) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid parameter: max_tokens is not permitted for this model' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }));
        return;
      }
      if (llmMockMode === 'lower_bound') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'max_tokens is invalid: must be > 1024' } }));
        return;
      }
      if (llmMockMode === 'sse_reasoning') {
        const sseBody = [
          'data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}',
          'data: {"choices":[{"delta":{"content":""},"finish_reason":"length"}],"usage":{"total_tokens":42}}',
          'data: [DONE]',
          '',
        ].join('\n');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sseBody);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => advLlmSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => advLlmSrv.close());
  const advLlmBase = `http://127.0.0.1:${advLlmSrv.address().port}/v1`;

  const swRes = await callLlmStructured({
    profile: { id: 'p_adv', protocol: 'openai', baseUrl: advLlmBase, apiKey: 'sk-test-123', model: 'gpt-4o', maxTokens: 4096 },
    systemPrompt: 'sys',
    userPrompt: 'usr',
  });
  assert.equal(swRes.text, 'OK');
  assert.ok(Object.prototype.hasOwnProperty.call(llmBodiesSeen[1], 'max_completion_tokens'), 'ADV-R17: "max_tokens is not permitted" 必须切换为 max_completion_tokens');
  assert.ok(!swRes.warnings.some((w) => w.includes('上限较低')), 'ADV-R17: 不得误报输出上限较低');

  llmMockMode = 'lower_bound';
  llmBodiesSeen.length = 0;
  await assert.rejects(
    () => callLlmStructured({
      profile: { id: 'p_adv2', protocol: 'openai', baseUrl: advLlmBase, apiKey: 'sk-test-123', model: 'gpt-4o', maxTokens: 4096 },
      systemPrompt: 'sys',
      userPrompt: 'usr',
    }),
    /LLM HTTP 400/,
  );
  assert.equal(llmBodiesSeen.length, 1, 'ADV-R17: "must be > 1024" 不得向错误方向降级 max_tokens 重发');

  llmMockMode = 'sse_reasoning';
  await assert.rejects(
    () => callLlmStructured({
      profile: { id: 'p_adv3', protocol: 'openai', baseUrl: advLlmBase, apiKey: 'sk-test-123', model: 'deepseek-reasoner', stream: true },
      systemPrompt: 'sys',
      userPrompt: 'usr',
    }),
    /思考阶段耗尽输出上限/,
  );

  // ADV-R18: cancelJob 仅发单次 job_cancelled 且不双序列化 images
  const cancelledEvents = [];
  const onSseEvt = (evt) => {
    if (evt?.event === 'job_cancelled') cancelledEvents.push(evt.data);
  };
  orchestrator.eventBus.on('sse', onSseEvt);
  t.after(() => { orchestrator.eventBus.off('sse', onSseEvt); });
  const jobTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-adv-job-'));
  t.after(async () => { await fsp.rm(jobTmpDir, { recursive: true, force: true }); });
  const jobUdirs = {
    ownerKey: jobTmpDir,
    userRoot: jobTmpDir,
    userImages: path.join(jobTmpDir, 'user_images'),
    cineframeDir: path.join(jobTmpDir, 'cineframe'),
    imagesBaseDir: path.join(jobTmpDir, 'user_images', 'cineframe'),
  };
  const cancelTargetJob = orchestrator.startJob({
    cardSlug: 'adv_cancel',
    startStep: 2,
    stopAfterStep: 2,
    targetText: '测试取消',
  }, jobUdirs);
  orchestrator.cancelJob(cancelTargetJob.id, jobTmpDir);
  await orchestrator.waitForJob(cancelTargetJob.id);
  const matchedCancelEvts = cancelledEvents.filter((e) => e.jobId === cancelTargetJob.id);
  assert.equal(matchedCancelEvts.length, 1, 'ADV-R18: 单次取消仅应广播 1 次 job_cancelled');
  assert.equal(Object.prototype.hasOwnProperty.call(matchedCancelEvts[0], 'images'), false, 'ADV-R18: job_cancelled 顶层不得重复序列化 images');

  // 10. ADV-R06 / ADV-R07 / ADV-R20: local-backend /bootstrap 不被挂起上传锁死、/gallery/file 超200与dot-id、parseBodyObj对象校验、ST代理abort与forceStream
  const { createLocalBackend } = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/local-backend.js')).href);
  const manyItems = [];
  for (let i = 0; i < 215; i += 1) {
    const imgId = i === 210 ? 'img.v2.old' : `img_${i}`;
    manyItems.push({
      id: imgId,
      imageId: imgId,
      cardSlug: 'adv_card',
      fileName: `${imgId}.png`,
      imageUrl: `/user/images/cineframe_adv_card/${imgId}.png`,
    });
  }
  const hangingBe = createLocalBackend({
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/user/files/cineframe_history_v1.json')) {
        return new Response(JSON.stringify({ version: 1, items: manyItems }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/user/files/')) {
        return new Response('Not Found', { status: 404 });
      }
      if (u.includes('/api/files/upload')) {
        // 模拟 ST 上传永久挂起（监听 abort 清理）
        return new Promise((_, reject) => {
          init.signal?.addEventListener?.('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      if (u.includes('/user/images/cineframe_adv_card/img.v2.old.png')) {
        return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (u.includes('/api/backends/chat-completions/generate')) {
        const body = JSON.parse(init.body || '{}');
        if (body.stream) {
          const sse = 'data: {"choices":[{"delta":{"content":"stream_ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
      }
      if (u.startsWith('https://workbuddy.cn/')) {
        throw new TypeError('Failed to fetch');
      }
      return new Response('{}', { status: 200 });
    },
  });

  // 触发一次配置写盘使上传挂起，然后调用 /bootstrap 验证限时放行不死锁
  await assert.doesNotReject(async () => {
    await hangingBe.dispatchApiRequest('/bootstrap', { method: 'GET', timeoutMs: 3000 });
  }, 'ADV-R06: /bootstrap 不得被挂起的 ST 文件上传锁死');

  // ADV-R07: 超 200 项与含点号 imageId 仍可命中
  const gFile = await hangingBe.dispatchApiRequest('/gallery/file/adv_card/img.v2.old', { method: 'GET' });
  assert.equal(gFile.ok, true);
  assert.equal(gFile.contentType, 'image/png');
  assert.ok(gFile.buffer instanceof Uint8Array && gFile.buffer.length === 4, 'ADV-R07: 超 200 条且含点号的 imageId 必须命中并返回二进制');

  // ADV-R20(c): parseBodyObj 对象体超 2MB 必须 413
  await assert.rejects(
    () => hangingBe.dispatchApiRequest('/config', { method: 'POST', body: { oversized: 'a'.repeat(2.2 * 1024 * 1024) } }),
    (err) => err?.statusCode === 413 && err?.code === 'ERR_PAYLOAD_TOO_LARGE',
  );

  // ADV-R20(b): forceStream / workbuddy 走 ST 代理必须透传 stream:true 并正确解包 SSE
  const wbProxyRes = await hangingBe.core.llmGateway.callLlmStructured({
    profile: { id: 'p_wb', providerId: 'workbuddy', protocol: 'openai', baseUrl: 'https://workbuddy.cn/v2', apiKey: 'sk-wb', model: 'glm-5' },
    systemPrompt: 'sys',
    userPrompt: 'usr',
  });
  assert.equal(wbProxyRes.text, 'stream_ok', 'ADV-R20: workbuddy 走 ST 代理时必须保留 stream:true 并正确返回 SSE 正文');
});

test('Wave 2 前端二轮对抗回归：世界书容错/持久化先于ack/generateRaw与iframe探测/审片保稿与TTL/直装err.images挽救/对账persistMaxFramesOverride/Portal与状态栏防误判', async (t) => {
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const prevElProto = globalThis.Element;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevLocalStorage = globalThis.localStorage;
  const prevSetTimeout = globalThis.setTimeout;

  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(k, String(v)); },
    removeItem: (k) => { lsStore.delete(k); },
  };
  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  const chatMessages = [
    { is_user: true, mes: 'hi', swipe_id: 0 },
    {
      is_user: false,
      mes: '正文第一段足够长。\n正文第二段足够长。',
      swipe_id: 0,
      extra: {
        cineframe: {
          __uid: 'uid_w2_m1',
          swipes: {
            0: {
              slots: [
                {
                  slotGroupId: 'slot_cover',
                  slotKind: 'named',
                  maxFramesOverride: 2,
                  activeVersionId: 'v_cov_1',
                  versions: [{
                    id: 'v_cov_1',
                    imageId: 'img_cov_1',
                    cardSlug: 'card_w2',
                    imageUrl: '/u/cov1.png',
                    storyboard: { frames: [{ frame_id: 'f1', title: '封面' }] },
                    charCaptions: [{ name: '苏清寒', char_caption: '1girl, white hair', centers: [{ x: 0.5, y: 0.5 }] }],
                  }],
                },
              ],
            },
          },
        },
        forgeDirector: {
          swipes: {
            0: {
              slots: [
                { id: 'fd_old', imageId: 'img_fd_old', imageUrl: '/u/fd_old.png', title: '旧存档图' },
              ],
            },
          },
        },
      },
    },
  ];

  let curChatId = 'chat_w2_main';
  let failNextSaveChat = false;
  let saveChatAttempts = 0;
  const ackedJobIds = [];
  const parentGenerateRawCalls = [];
  const serverJobs = new Map();
  let nextFetchOverride = null;

  const stCtx = {
    chat: chatMessages,
    chatId: curChatId,
    getCurrentChatId: () => curChatId,
    saveChat: async () => {
      saveChatAttempts += 1;
      if (failNextSaveChat) {
        failNextSaveChat = false;
        throw new Error('DISK_WRITE_CONFLICT');
      }
    },
    extensionSettings: {},
    chatCompletionSettings: { openai_max_tokens: 1024 },
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'w2-csrf' }),
    eventSource: { on: () => {} },
    event_types: { MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', CHAT_CHANGED: 'CHAT_CHANGED' },
  };

  globalThis.SillyTavern = { getContext: () => stCtx };
  // P1-12: 模拟 iframe 环境，TavernHelper 仅挂在 window.parent 上
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: { getContext: () => stCtx },
    parent: {
      TavernHelper: {
        generateRaw: async (opts) => {
          parentGenerateRawCalls.push(opts);
          return JSON.stringify({
            skipped: false,
            frames: [{ frame_id: 'f1', anchor_quote: '正文第一段足够长。', subjects: [{ name: '苏清寒', gender: 'female', presence_mode: 'featured' }] }],
          });
        },
      },
    },
    CineFrame: {
      collectCardBundle: async () => ({ cardSlug: 'card_w2', cardName: 'W2卡', worldbookEntries: [] }),
      collectTurnContext: async ({ mesId: mId, swipeId: sId, userDemand }) => ({
        mesId: mId,
        swipeId: sId ?? 0,
        chatId: curChatId,
        targetText: chatMessages[mId]?.mes || '',
        historyText: '',
        stateVars: {},
        mvuStateSummary: '',
        userDemand: userDemand || '',
        cardBundle: { cardSlug: 'card_w2', cardName: 'W2卡', worldbookEntries: [] },
      }),
    },
  };

  const sharedModW2 = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (nextFetchOverride) {
      const handler = nextFetchOverride;
      const customRes = await handler(u, init);
      if (customRes) return customRes;
    }
    if (u.endsWith('/bootstrap')) {
      return new Response(JSON.stringify({
        ok: true,
        serverVersion: sharedModW2.CLIENT_VERSION,
        config: { activeEngine: 'nai', nai: { apiKey: '' }, llm: { profiles: [], slots: { step1: 'p1', step2: 'tavern_host', step3: 'tavern_host' } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/worldbooks/resolve')) {
      return new Response(JSON.stringify({ ok: true, primaryBook: null, globalBooks: [], matchReason: 'none' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/stages/build-prompt')) {
      return new Response(JSON.stringify({
        ok: true,
        minTokensFloor: 6144,
        messages: [{ role: 'user', content: 'prompt' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/stages/parse-output')) {
      return new Response(JSON.stringify({
        ok: true,
        storyboard: { frames: [{ frame_id: 'f1', title: '一帧', anchor_quote: '正文第一段足够长。', subjects: [] }] },
        expandedFrames: [{ frame_id: 'f1', base_caption: '1girl', char_captions: [] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const ackMatch = /\/jobs\/([^/]+)\/ack$/.exec(u);
    if (ackMatch) {
      const jid = decodeURIComponent(ackMatch[1]);
      ackedJobIds.push(jid);
      const sj = serverJobs.get(jid);
      if (sj) sj.ackedAt = new Date().toISOString();
      return new Response(JSON.stringify({ ok: true, jobId: jid }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/jobs?')) {
      return new Response(JSON.stringify({ ok: true, jobs: Array.from(serverJobs.values()) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const jobGet = /\/jobs\/([^/?]+)$/.exec(u);
    if (jobGet && (!init.method || init.method === 'GET')) {
      const sj = serverJobs.get(decodeURIComponent(jobGet[1])) || { id: decodeURIComponent(jobGet[1]), status: 'running', images: [] };
      return new Response(JSON.stringify({ ok: true, job: sj }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/jobs/run')) {
      return new Response(JSON.stringify({ ok: true, completed: true, skipped: true, reason: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  t.after(async () => {
    await new Promise((r) => prevSetTimeout(r, 20));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
    globalThis.Element = prevElProto;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.localStorage = prevLocalStorage;
  });

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  const floorMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/floor-card-ui.js')).href);
  const wbMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-worldbook.js')).href);
  const dirMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-director.js')).href);
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  const localBeMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/local-backend.js')).href);
  const orchMod = await import(pathToFileURL(path.resolve(__dirname, '../server-plugin/core/orchestrator.js')).href);

  // 初始化扩展挂载 DOM 容器
  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extSettingsEl = doc.createElement('div');
  extSettingsEl.id = 'extensions_settings';
  doc.body.appendChild(extSettingsEl);
  await idxMod.bootstrap();

  // 1. P0-3 & P1-12: iframe 下探测 parent.TavernHelper 并传 custom_api.max_tokens=6144
  idxMod.state.serverConfig.llm.slots = { step1: 'p1', step2: 'tavern_host', step3: 'tavern_host' };
  await idxMod.executePipeline({ mesId: 1, swipeId: 0, startStep: 2, stopAfterStep: 3, maxFramesOverride: 4 });
  assert.equal(parentGenerateRawCalls.length, 2, 'P1-12: Step2 与 Step3 均必须探测并命中 window.parent.TavernHelper');
  assert.equal(parentGenerateRawCalls[0].max_tokens, undefined, 'P0-3: 禁止顶层传 max_tokens');
  assert.equal(parentGenerateRawCalls[0].custom_api?.max_tokens, 6144, 'P0-3: Step2 必须通过 custom_api.max_tokens 传 6144');
  assert.equal(parentGenerateRawCalls[1].custom_api?.max_tokens, 6144, 'P0-3: Step3 必须通过 custom_api.max_tokens 传 6144');

  // 2. P0-1 & P1-10: 世界书静默自动保存失败/半成品空名不阻断出图 + silent:true 不弹红错 + 保留 wbDirty
  const wbToasts = [];
  let wbSaveAttempts = 0;
  const wbSt = {
    wbDirty: true,
    writerBusy: false,
    editingWorldbook: {
      id: 'wb_w2_1',
      name: '测试书',
      entries: [{ id: 'c1', kind: 'character', name: '', _pendingEmptyName: true }],
    },
    activeWorldbook: { id: 'wb_w2_1', name: '测试书', entries: [{ id: 'c1', kind: 'character', name: '苏清寒' }] },
  };
  const wbTab = wbMod.createWorldbookTab({
    getState: () => wbSt,
    getPrefs: () => ({ characterScope: 'all', prevGeneralCharacterScope: 'all', prevWbCharacterScope: 'wb_enabled_solo' }),
    savePrefs: () => {},
    getServerConfig: () => ({}),
    getCardBundle: () => ({ cardSlug: 'card_w2', cardName: 'W2卡' }),
    showToast: (msg, type) => wbToasts.push({ msg, type }),
    onSaveWorldbook: async () => {
      wbSaveAttempts += 1;
      throw new Error('409 CONFLICT');
    },
  });
  void wbTab;
  const silentEmptyRes = await wbSt.flushDirtyWorldbook({ silent: true });
  assert.equal(silentEmptyRes?.ok, false);
  assert.equal(silentEmptyRes?.validationFailed, true, 'P1-10: 空名半成品不得静默覆写落盘');
  assert.equal(wbSaveAttempts, 0, 'P1-10: 预检拦截时不得调用 onSaveWorldbook');
  assert.equal(wbSt.wbDirty, true, 'P1-10: 预检拦截后必须保留 wbDirty=true');
  assert.equal(wbToasts.filter((x) => x.type === 'err').length, 0, 'P0-1: silent:true 不得再受 || true 影响弹红错');

  // 即使保存抛出 409，executePipeline 出图主流程也不得 throw 硬阻断
  idxMod.state.wbDirty = true;
  idxMod.state.editingWorldbook = { id: 'wb_w2_1', name: '测试书', entries: [{ id: 'c1', kind: 'character', name: '苏清寒' }] };
  idxMod.state.flushDirtyWorldbook = async () => ({ ok: false, error: new Error('409_WORLDBOOK_CONFLICT') });
  const pipeWithBrokenWb = await idxMod.executePipeline({ mesId: 1, swipeId: 0, startStep: 2, stopAfterStep: 3, maxFramesOverride: 1 });
  assert.equal(pipeWithBrokenWb?.ok, true, 'P0-1: 世界书自动保存失败不得硬阻断正常出图');

  // 3. P0-2: 恢复/挽救路径在 saveChat 失败时绝不 ackServerJob，成功重试后才 ack
  failNextSaveChat = true;
  serverJobs.set('sj_w2_savefail', {
    id: 'sj_w2_savefail',
    chatId: curChatId,
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'salvage_slot',
    status: 'failed',
    error: '429',
    images: [{ imageId: 'img_sf_1', cardSlug: 'card_w2', imageUrl: '/u/sf1.png' }],
    storyboard: { frames: [{ frame_id: 'f1', anchor_quote: '正文第一段足够长。' }] },
  });
  await idxMod.recoverCompletedJobsForChat({ reason: 'w2_save_fail_test' });
  assert.ok(!ackedJobIds.includes('sj_w2_savefail'), 'P0-2: saveChat 失败时绝不允许 ackServerJob');
  assert.equal(serverJobs.get('sj_w2_savefail').ackedAt, undefined, 'P0-2: 服务端任务 ackedAt 必须保持未确认以便下次重试');

  // 下一次恢复时（本地如果因刷新丢失但图片未持久化，或重新校验）saveChat 成功即正常 ack
  chatMessages[1].extra.cineframe.swipes['0'].slots = chatMessages[1].extra.cineframe.swipes['0'].slots.filter(
    (s) => s.slotGroupId !== 'salvage_slot',
  );
  await idxMod.recoverCompletedJobsForChat({ reason: 'w2_save_retry_ok' });
  assert.ok(ackedJobIds.includes('sj_w2_savefail'), 'P0-2: saveChat 真正成功后必须正常 ackServerJob');

  // 4. P1-7: serializeJobSummary 透传 persistMaxFramesOverride:false，断线恢复不篡改具名槽 maxFramesOverride:2
  const startedSingleRerollJob = orchMod.startJob({
    chatId: curChatId,
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'slot_cover',
    maxFramesOverride: 1,
    persistMaxFramesOverride: false,
    startStep: 4,
    stopAfterStep: 4,
  }, { userRoot: 'test_root', cineframeDir: 'test_cf' });
  const serializedSingle = orchMod.serializeJobSummary(startedSingleRerollJob);
  assert.equal(serializedSingle.persistMaxFramesOverride, false, 'P1-7: 后端序列化摘要必须保留 persistMaxFramesOverride:false');
  await orchMod.cancelJob(startedSingleRerollJob.id, 'test_root');

  serverJobs.set('sj_w2_reroll_cov', {
    id: 'sj_w2_reroll_cov',
    chatId: curChatId,
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'slot_cover',
    maxFrames: 1,
    persistMaxFramesOverride: false,
    status: 'completed',
    images: [{ imageId: 'img_cov_2', cardSlug: 'card_w2', imageUrl: '/u/cov2.png' }],
    storyboard: { frames: [{ frame_id: 'f1', anchor_quote: '封面' }] },
  });
  await idxMod.recoverCompletedJobsForChat({ reason: 'w2_reroll_recover' });
  const covSlotAfterRecover = chatMessages[1].extra.cineframe.swipes['0'].slots.find((s) => s.slotGroupId === 'slot_cover');
  assert.equal(covSlotAfterRecover.versions.length, 2);
  assert.equal(covSlotAfterRecover.maxFramesOverride, 2, 'P1-7: 单帧重绘对账恢复不得把具名槽原有 maxFramesOverride=2 篡改成 1');

  // 5. P1-8: 具名槽位 slot_1_cg / legacy_cg 不拆匿名槽；slot_cover 运行中不阻塞默认槽 ''；legacy_fd_0_0_0 微调迁移保留原图
  idxMod.upsertResultsIntoMessage({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'slot_1_cg',
    items: [
      { frame: { imageId: 's1_1', cardSlug: 'card_w2', url: '/u/s1_1.png' } },
      { frame: { imageId: 's1_2', cardSlug: 'card_w2', url: '/u/s1_2.png' } },
      { frame: { imageId: 's1_3', cardSlug: 'card_w2', url: '/u/s1_3.png' } },
      { frame: { imageId: 's1_4', cardSlug: 'card_w2', url: '/u/s1_4.png' } },
    ],
  });
  const s1CgSlots = chatMessages[1].extra.cineframe.swipes['0'].slots.filter((s) => s.slotGroupId === 'slot_1_cg');
  assert.equal(s1CgSlots.length, 1);
  assert.equal(s1CgSlots[0].versions.length, 4, 'P1-8: slot_1_cg 具名槽 4 帧必须全部收入同槽，绝不拆帧泄漏');

  assert.equal(sharedMod.slotMatchesGroupId({ slotGroupId: 'slot_cover', slotKind: 'named' }, ''), false, 'P1-8: slot_cover 不得匹配默认槽 ""');
  assert.equal(sharedMod.slotMatchesGroupId({ slotGroupId: 'slot_main' }, ''), true, '向后兼容 slot_main 默认槽');

  idxMod.upsertResultsIntoMessage({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'legacy_fd_old',
    items: [{ frame: { imageId: 'img_fd_new', cardSlug: 'card_w2', url: '/u/fd_new.png' } }],
  });
  const migratedLegacy = chatMessages[1].extra.cineframe.swipes['0'].slots.find((s) => s.slotGroupId === 'legacy_fd_old');
  assert.ok(migratedLegacy, 'P1-8: legacy_fd_old 微调应迁移进 cineframe 槽');
  assert.equal(migratedLegacy.versions.length, 2, 'P1-8: legacy 迁移后必须保留原历史版本与新微调版本（2/2 分页）');

  // 6. P1-9 & P2-14: hasSubstantiveStoryContent 不误放行含 [data-st-ui] 的底部包装容器；restorePortalFallbackImages 保持原位顺序
  const testMesText = doc.createElement('div');
  testMesText.className = 'mes_text';
  const storyP = doc.createElement('p');
  storyP.textContent = '这是正文第一段，描写月光照在甲板上的情景。';
  const bottomBar = doc.createElement('div');
  bottomBar.className = 'bottom-bar';
  const statusP = doc.createElement('p');
  statusP.textContent = '第3日 · 夜 · 码头 · 潮汐退去，栈桥空无一人';
  const stUi = doc.createElement('div');
  stUi.setAttribute('data-st-ui', '1');
  bottomBar.appendChild(statusP);
  bottomBar.appendChild(stUi);
  testMesText.appendChild(storyP);
  testMesText.appendChild(bottomBar);
  assert.equal(floorMod.findTrailingFrontendBoundary(testMesText), bottomBar, 'P1-9: 含状态句+[data-st-ui]的底部包装盒必须识别为尾部边界');

  // P2-14: 嵌套 Portal 占位图恢复保持 [outerPh, innerPortal] 原始子节点顺序，且不误摘装饰图
  const pOrderMes = doc.createElement('div');
  pOrderMes.className = 'mes';
  pOrderMes.setAttribute('mesid', '1');
  const pOrderText = doc.createElement('div');
  pOrderText.className = 'mes_text';
  const pOuter = doc.createElement('div');
  pOuter.setAttribute('data-cf-slot-portal', 'slot_cover');
  const pOuterPh = doc.createElement('img');
  pOuterPh.setAttribute('src', 'outer_ph.png');
  const pDecorImg = doc.createElement('img');
  pDecorImg.className = 'portal-frame';
  pDecorImg.setAttribute('src', 'frame.png');
  const pInner = doc.createElement('div');
  pInner.setAttribute('data-cf-slot-portal', 'inner_sub');
  pOuter.appendChild(pOuterPh);
  pOuter.appendChild(pDecorImg);
  pOuter.appendChild(pInner);
  pOrderText.appendChild(pOuter);
  pOrderMes.appendChild(pOrderText);
  chatEl.appendChild(pOrderMes);

  const pFloorMgr = floorMod.createFloorCardManager({
    getState: () => idxMod.state,
    getPrefs: () => ({ insertPosition: 'anchor', themeMode: 'dark' }),
    getActiveEngine: () => 'nai',
    showToast: () => {},
  });
  pFloorMgr.reconcileAllMessages();
  assert.ok(pOuter.children.includes(pDecorImg), 'P2-14: 带 portal-frame 类的装饰图不得在填充期被误摘除');
  assert.ok(!pOuter.children.includes(pOuterPh), '填充期占位图应被暂时摘除');
  const savedCovSlots = chatMessages[1].extra.cineframe.swipes['0'].slots;
  chatMessages[1].extra.cineframe.swipes['0'].slots = savedCovSlots.filter((s) => s.slotGroupId !== 'slot_cover');
  pFloorMgr.reconcileAllMessages();
  assert.equal(pOuter.children[0], pOuterPh, 'P2-14: 删空后占位图必须恢复到原位索引 0（在 innerPortal 之前），而非追加到末尾');
  assert.equal(pOuter.children[2], pInner);
  chatMessages[1].extra.cineframe.swipes['0'].slots = savedCovSlots;
  pOrderMes.remove();

  // 7. P1-11: 空 imageId 批次内及跨次落盘基于 imageUrl 去重
  idxMod.upsertResultsIntoMessage({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'dup_url_slot',
    items: [
      { frame: { url: '/u/no_id_1.png' } },
      { frame: { url: '/u/no_id_1.png' } },
    ],
  });
  const dupUrlSlot = chatMessages[1].extra.cineframe.swipes['0'].slots.find((s) => s.slotGroupId === 'dup_url_slot');
  assert.equal(dupUrlSlot.versions.length, 1, 'P1-11: 无 imageId 时必须按 imageUrl 兜底去重，绝不写双份');

  // 8. P1-6: /jobs/run 直接 reject 且携带 err.images（即使 job.serverJobId 为空）也必须触发 catch 挽救写入楼层
  nextFetchOverride = async (u) => {
    if (u.endsWith('/jobs/run')) {
      return new Response(JSON.stringify({
        ok: false,
        code: 'JOB_ERROR',
        error: '第2帧出错',
        jobId: 'sj_run_reject_with_imgs',
        images: [{ imageId: 'img_rej_1', cardSlug: 'card_w2', imageUrl: '/u/rej1.png' }],
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return null;
  };
  idxMod.state.serverConfig.llm.slots = { step1: 'p1', step2: 'p1', step3: 'p1' };
  const rejectSalvageRes = await idxMod.executePipeline({
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'salvage_reject_slot',
    startStep: 4,
    stopAfterStep: 4,
    storyboard: { frames: [{ frame_id: 'f1', anchor_quote: '正文第一段足够长。' }] },
    expandedFrames: [{ frame_id: 'f1', base_caption: '1girl', char_captions: [] }],
  });
  nextFetchOverride = null;
  assert.equal(rejectSalvageRes?.partialCount, 1, 'P1-6: /jobs/run 直接 reject 但 err.images 非空时必须挽救成功');
  const rejSlot = chatMessages[1].extra.cineframe.swipes['0'].slots.find((s) => s.slotGroupId === 'salvage_reject_slot');
  assert.ok(rejSlot && rejSlot.versions.length === 1 && rejSlot.versions[0].imageId === 'img_rej_1');
  void localBeMod;

  // 9. P2-16: 200 + text/html 代理回退页必须明确抛错而非当作成功对象返回
  nextFetchOverride = async (u) => {
    if (u.endsWith('/ping-html')) {
      return new Response('<html><body>Proxy Fallback</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return null;
  };
  await assert.rejects(
    () => sharedMod.apiFetch('/ping-html'),
    (e) => e?.code === 'ERR_NON_JSON_RESPONSE',
    'P2-16: 200 + text/html 回退页必须抛 ERR_NON_JSON_RESPONSE 错误',
  );
  nextFetchOverride = null;

  // 10. P0-4 & P0-5 & P2-13: 审片台在 after_step3 缺 Key 拦截不丢稿 + isSlotRunning 不跨槽误杀 + 审片续期
  const pausedTsOld = Date.now() - (3 * 60 * 60 * 1000);
  idxMod.state.activeJobs.set('job_slot_a_paused', {
    jobId: 'job_slot_a_paused',
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'slot_a',
    status: 'paused_step2',
    pausedAt: pausedTsOld,
    startedAt: pausedTsOld,
    anchorHint: '旧锚点提示',
    userDemand: '初始要求',
    storyboard: { frames: [{ frame_id: 'f1', title: '原始', subjects: [] }] },
  });
  // 检查无关槽位 slot_b 不得清理 slot_a 的暂停任务
  const bRunning = idxMod.isSlotRunning(1, 0, 'slot_b');
  assert.equal(bRunning, false);
  assert.equal(idxMod.state.activeJobs.has('job_slot_a_paused'), true, 'P0-5: 检查槽位 B 时不得跨槽误删槽位 A 的暂停任务');

  // 验证 tab-director 在缺 Key 拦截切页后草稿仍在，且编辑触发 touchPausedJob
  let touchedJobId = '';
  const dirTab = dirMod.createDirectorTab({
    getState: () => idxMod.state,
    getPrefs: () => ({ pauseMode: 'after_step3', characterScope: 'all', engineOverride: '' }),
    savePrefs: () => {},
    getServerConfig: () => ({ activeEngine: 'nai', nai: { apiKey: '' }, llm: { profiles: [], slots: {} } }),
    getActiveEngine: () => 'nai',
    getAllChains: () => [],
    getActiveChain: () => ({ id: '2.5d串', name: '2.5D' }),
    getWriterPresetsAll: () => [],
    getActiveWriterPreset: () => null,
    getCardBundle: () => ({ cardSlug: 'card_w2', cardName: 'W2卡' }),
    resolveSlotLabel: () => '随酒馆',
    resolveSizeLabel: () => '自动',
    openDetailsSet: new Set(),
    showToast: () => {},
    render: () => {},
    deps: {
      touchPausedJob: (jid) => {
        touchedJobId = jid;
        const j = idxMod.state.activeJobs.get(jid);
        if (j) j.pausedAt = Date.now();
      },
      onContinueFromStep2: () => {},
    },
  });
  const titleInp = { dataset: { cfRev2Frame: '0', cfRev2Field: 'title' }, value: '玩家手改标题', _listeners: new Map(), addEventListener(ev, fn) { const a = this._listeners.get(ev) || []; a.push(fn); this._listeners.set(ev, a); }, async trigger(ev) { for (const f of this._listeners.get(ev) || []) await f({ target: this, currentTarget: this }); } };
  const dirRootStub = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-cf-rev2-frame]' ? [titleInp] : []),
  };
  const dirRenderedHtml = dirTab.render();
  assert.ok(dirRenderedHtml.includes('草稿未保存'), 'P2-17: 世界书有脏草稿时，导演总控必须显示草稿未保存提示');
  dirTab.wire(dirRootStub, {});
  await titleInp.trigger('input');
  assert.equal(touchedJobId, 'job_slot_a_paused', 'P0-5: 审片输入必须触发 touchPausedJob 续期 pausedAt');
  assert.equal(idxMod.state.activeJobs.get('job_slot_a_paused')._draftStoryboard?.frames?.[0]?.title, '玩家手改标题', 'P0-4: 手改分镜草稿必须同步保存到 job._draftStoryboard 防切页丢稿');
});

test('Wave 3 五项 P1 收口回归：inFlightAckSave 防抢先裸ack / 世界书草稿清理不复活 / /gallery/file 含点号ID / deleteGalleryImage 双键匹配 / 前置头衔复合名拦截与绑定', async (t) => {
  // --- 1. P1-3 & P1-4: 服务端 /gallery/file 含点号 imageId + deleteGalleryImage id/imageId/fileName 双键匹配 ---
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cineframe-w3-p1-'));
  const rawUserDirs = {
    root: tempRoot,
    userImages: path.join(tempRoot, 'user_images'),
  };
  const { router, server: appServer } = createMiniExpressRouter(rawUserDirs);
  await plugin.init(router);
  const appBase = await startServer(appServer);
  const orchMod = require('../server-plugin/core/orchestrator');
  const resolvedDirs = orchMod.resolveUserDirs({ user: { directories: rawUserDirs } });

  t.after(async () => {
    await plugin.exit();
    await new Promise((r) => appServer.close(r));
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const validPng = createValidPngBuffer(16, 16);
  const cardImgDir = path.join(resolvedDirs.imagesBaseDir, 'w3_card');
  await fsp.mkdir(cardImgDir, { recursive: true });
  await fsp.mkdir(resolvedDirs.cineframeDir, { recursive: true });
  await fsp.writeFile(path.join(cardImgDir, 'job.v1.png'), validPng);
  await fsp.writeFile(path.join(cardImgDir, 'img_real_2.webp'), Buffer.from('RIFFWEBP'));
  await fsp.writeFile(
    path.join(resolvedDirs.cineframeDir, 'history-index.json'),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: 'hist_rec_dot_1',
          imageId: 'job.v1',
          cardSlug: 'w3_card',
          fileName: 'job.v1.png',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'hist_rec_2',
          imageId: 'img_real_2',
          cardSlug: 'w3_card',
          fileName: 'img_real_2.webp',
          createdAt: new Date().toISOString(),
        },
      ],
    }),
    'utf8',
  );

  // P1-3: 含点号 imageId (`job.v1`) 不应被 path.extname 误判扩展名而返回 404
  const dotFileRes = await fetch(`${appBase}/api/plugins/cineframe/gallery/file/w3_card/job.v1`);
  assert.equal(dotFileRes.status, 200, 'P1-3: /gallery/file 含点号 imageId(job.v1) 必须匹配 job.v1.png 返回 200');
  assert.equal(dotFileRes.headers.get('content-type'), 'image/png');
  const dotBytes = Buffer.from(await dotFileRes.arrayBuffer());
  assert.equal(dotBytes.equals(validPng), true);

  const missingDotRes = await fetch(`${appBase}/api/plugins/cineframe/gallery/file/w3_card/job.missing.v1`);
  assert.equal(missingDotRes.status, 404);

  // P1-4: 按 imageId (`job.v1`) 删除（与记录 id `hist_rec_dot_1` 不同），必须删索引且删文件
  const delByImageIdRes = await fetch(`${appBase}/api/plugins/cineframe/gallery/w3_card/job.v1`, { method: 'DELETE' });
  assert.equal(delByImageIdRes.status, 200);
  const delByImageIdJson = await delByImageIdRes.json();
  assert.equal(delByImageIdJson.deleted, true, 'P1-4: DELETE /gallery/:slug/:imageId 按 imageId 必须命中并删除');
  assert.equal(fs.existsSync(path.join(cardImgDir, 'job.v1.png')), false, 'P1-4: 对应磁盘图片文件必须被同步 unlink');

  // P1-4: 按 fileName (`img_real_2.webp`) 也能双键匹配删除
  const delByFileRes = await fetch(`${appBase}/api/plugins/cineframe/gallery/w3_card/img_real_2.webp`, { method: 'DELETE' });
  const delByFileJson = await delByFileRes.json();
  assert.equal(delByFileJson.deleted, true, 'P1-4: DELETE /gallery 按 fileName/imageId/id 均可命中删除');
  assert.equal(fs.existsSync(path.join(cardImgDir, 'img_real_2.webp')), false);
  const idxAfterDel = JSON.parse(fs.readFileSync(path.join(resolvedDirs.cineframeDir, 'history-index.json'), 'utf8'));
  assert.equal(idxAfterDel.items.length, 0);

  // --- 2. P1-5: 前置头衔同位语复合名（如 "剑阁首席，李慕白"）识别已知角色 ---
  const scopeGuardDisRes = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      title: '剑阁首席李慕白现身',
      subjects: [
        { name: '苏婉', gender: 'female', presence_mode: 'featured' },
        { name: '剑阁首席，李慕白', gender: 'male', presence_mode: 'featured' },
      ],
    }],
  }, {
    triggerScope: 'all',
    worldbookCtx: {
      enabledRoster: [{ id: 'e_su', name: '苏婉', aliases: [], gender: 'female' }],
      disabledRoster: [{ id: 'd_li', name: '李慕白', aliases: [], gender: 'male' }],
    },
  });
  const disNames = scopeGuardDisRes.frames[0].subjects.map((s) => s.name);
  assert.deepEqual(disNames, ['苏婉'], 'P1-5: 头衔在前的禁用复合名 "剑阁首席，李慕白" 必须整槽拦截，绝不放行头衔或本人');

  const scopeGuardEnRes = enforceStoryboardCharacterScope({
    skipped: false,
    frames: [{
      frame_id: 'f1',
      subjects: [{ name: '剑阁首席，李慕白', gender: 'male', presence_mode: 'featured' }],
    }],
  }, {
    triggerScope: 'wb_enabled_solo',
    worldbookCtx: {
      enabledRoster: [{ id: 'e_li', name: '李慕白', aliases: [], gender: 'male' }],
      disabledRoster: [],
    },
  });
  assert.equal(scopeGuardEnRes.frames[0].subjects.length, 1, 'P1-5: 仅 1 个片段命中启用角色时必须保持单槽不拆成两人');
  assert.equal(scopeGuardEnRes.frames[0].subjects[0].name, '剑阁首席，李慕白');

  // --- 3. P1-1 & P1-2: 前端竞态防提前 ack 与世界书草稿清理不复活 ---
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const prevElProto = globalThis.Element;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevLocalStorage = globalThis.localStorage;
  const prevSetTimeout = globalThis.setTimeout;

  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(k, String(v)); },
    removeItem: (k) => { lsStore.delete(k); },
  };
  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  const chatMessages = [
    { is_user: true, mes: 'hi', swipe_id: 0 },
    {
      is_user: false,
      mes: '长剧情正文段落。',
      swipe_id: 0,
      extra: { cineframe: { __uid: 'uid_w3_m1', swipes: { 0: { slots: [] } } } },
    },
  ];
  const curChatId = 'chat_w3_p1';
  let activeCardSlug = 'card_a';
  let activeCardName = '卡A';
  let saveGate = null;
  let saveChatFinishedAt = 0;
  let ackCallTime = 0;
  const ackedJobIds = [];
  const serverJobs = new Map();
  const serverBooks = new Map([
    ['wb_a', { id: 'wb_a', name: '卡A世界书', entries: [{ id: 'c_a', kind: 'character', name: '卡A旧服务端名' }] }],
    ['wb_b', { id: 'wb_b', name: '卡B世界书', entries: [{ id: 'c_b', kind: 'character', name: '卡B角色' }] }],
  ]);

  const stCtx = {
    chat: chatMessages,
    chatId: curChatId,
    getCurrentChatId: () => curChatId,
    saveChat: async () => {
      if (saveGate) {
        await saveGate;
      }
      saveChatFinishedAt = Date.now();
    },
    extensionSettings: {},
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'w3-csrf' }),
    eventSource: { on: () => {} },
    event_types: { MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', CHAT_CHANGED: 'CHAT_CHANGED' },
  };

  globalThis.SillyTavern = { getContext: () => stCtx };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: { getContext: () => stCtx },
    CineFrame: {
      collectCardBundle: async () => ({ cardSlug: activeCardSlug, cardName: activeCardName, worldbookEntries: [] }),
    },
  };

  const sharedModW3 = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/bootstrap')) {
      return new Response(JSON.stringify({
        ok: true,
        serverVersion: sharedModW3.CLIENT_VERSION,
        config: { activeEngine: 'nai', nai: { apiKey: '' }, llm: { profiles: [], slots: {} } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/worldbooks/resolve')) {
      const bookId = activeCardSlug === 'card_a' ? 'wb_a' : 'wb_b';
      const book = serverBooks.get(bookId) || null;
      return new Response(JSON.stringify({
        ok: true,
        primaryBook: book,
        globalBooks: [],
        matchReason: book ? 'explicit_bind' : 'none',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const wbPutMatch = /\/worldbooks\/([^/?]+)$/.exec(u);
    if (wbPutMatch && init.method === 'PUT') {
      const bid = decodeURIComponent(wbPutMatch[1]);
      const parsedBody = JSON.parse(init.body || '{}');
      const savedBook = JSON.parse(JSON.stringify(parsedBody.worldbook));
      serverBooks.set(bid, savedBook);
      return new Response(JSON.stringify({ ok: true, worldbook: savedBook }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const ackMatch = /\/jobs\/([^/]+)\/ack$/.exec(u);
    if (ackMatch) {
      const jid = decodeURIComponent(ackMatch[1]);
      ackCallTime = Date.now();
      ackedJobIds.push(jid);
      const sj = serverJobs.get(jid);
      if (sj) sj.ackedAt = new Date().toISOString();
      return new Response(JSON.stringify({ ok: true, jobId: jid }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/jobs?')) {
      return new Response(JSON.stringify({ ok: true, jobs: Array.from(serverJobs.values()) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  const wbMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-worldbook.js')).href);

  t.after(async () => {
    await new Promise((r) => prevSetTimeout(r, 20));
    idxMod.state.unsavedWorldbookDrafts.clear();
    idxMod.state.inFlightAckSaveMap.clear();
    idxMod.state.wbDirty = false;
    idxMod.state.editingWorldbook = null;
    idxMod.state.activeWorldbook = null;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
    globalThis.Element = prevElProto;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.localStorage = prevLocalStorage;
  });

  // P1-1(a): 主路径 persistChatSafely 正在排队写盘且最终失败时，并发触发的 recoverCompletedJobsForChat 绝不能提前 ackServerJob
  let rejectSaveGate;
  saveGate = new Promise((_, rej) => { rejectSaveGate = rej; });
  serverJobs.set('sj_w3_inflight_fail', {
    id: 'sj_w3_inflight_fail',
    chatId: curChatId,
    targetUid: 'uid_w3_m1',
    mesId: 1,
    swipeId: 0,
    slotGroupId: 'slot_w3_fail',
    status: 'completed',
    images: [{ imageId: 'img_w3_1', cardSlug: 'card_a', imageUrl: '/u/w3_1.png' }],
  });

  const mainWrite = idxMod.upsertResultsIntoMessage({
    mesId: 1,
    targetUid: 'uid_w3_m1',
    expectedChatId: curChatId,
    swipeId: 0,
    slotGroupId: 'slot_w3_fail',
    ackJobId: 'sj_w3_inflight_fail',
    items: [{ frame: { imageId: 'img_w3_1', cardSlug: 'card_a', url: '/u/w3_1.png' } }],
  });
  assert.equal(idxMod.hasAckedJobId(chatMessages[1], 'sj_w3_inflight_fail'), true);
  assert.equal(idxMod.state.inFlightAckSaveMap.has('sj_w3_inflight_fail'), true, 'P1-1: 正在写盘中的 ackJobId 必须登记到 inFlightAckSaveMap');

  const concurrentRecoverPromise = idxMod.recoverCompletedJobsForChat({ reason: 'w3_inflight_race' });
  await new Promise((r) => prevSetTimeout(r, 15));
  assert.equal(ackedJobIds.includes('sj_w3_inflight_fail'), false, 'P1-1: persistChatSafely 尚未落盘前绝不能抢先裸 ackServerJob');

  rejectSaveGate(new Error('DISK_TIMEOUT'));
  saveGate = null;
  const savedOkFail = await mainWrite.savePromise;
  await concurrentRecoverPromise;
  assert.equal(savedOkFail, false);
  assert.equal(ackedJobIds.includes('sj_w3_inflight_fail'), false, 'P1-1: 写盘失败后并发恢复也不得 ackServerJob');
  assert.equal(idxMod.hasAckedJobId(chatMessages[1], 'sj_w3_inflight_fail'), false, 'P1-1: 写盘失败必须回滚 __ackedJobIds');

  // P1-1(b): 主路径写盘延迟但最终成功时，并发恢复必须等到 saveChat 真正落盘之后才允许 ackServerJob
  let resolveSaveGate;
  saveGate = new Promise((res) => { resolveSaveGate = res; });
  saveChatFinishedAt = 0;
  ackCallTime = 0;
  const okWrite = idxMod.upsertResultsIntoMessage({
    mesId: 1,
    targetUid: 'uid_w3_m1',
    expectedChatId: curChatId,
    swipeId: 0,
    slotGroupId: 'slot_w3_fail',
    ackJobId: 'sj_w3_inflight_fail',
    items: [{ frame: { imageId: 'img_w3_1', cardSlug: 'card_a', url: '/u/w3_1.png' } }],
  });
  const okRecoverPromise = idxMod.recoverCompletedJobsForChat({ reason: 'w3_inflight_ok' });
  await new Promise((r) => prevSetTimeout(r, 15));
  assert.equal(ackedJobIds.includes('sj_w3_inflight_fail'), false, 'P1-1: saveChat 未结束前仍不得提前 ack');
  resolveSaveGate();
  saveGate = null;
  assert.equal(await okWrite.savePromise, true);
  await okRecoverPromise;
  assert.equal(ackedJobIds.includes('sj_w3_inflight_fail'), true, 'P1-1: saveChat 落盘后必须正常 ack');
  assert.ok(ackCallTime >= saveChatFinishedAt, 'P1-1: ackServerJob 必须严格发生在 saveChat 落盘之后');

  // P1-2: 世界书 unsavedWorldbookDrafts 恢复后与保存成功后彻底清理，绝不幽灵复活旧草稿
  idxMod.state.unsavedWorldbookDrafts.clear();
  activeCardSlug = 'card_a';
  activeCardName = '卡A';
  idxMod.state.currentCardBundle = { cardSlug: 'card_a', cardName: '卡A', worldbookEntries: [] };
  await idxMod.resolveWorldbookForCurrentCard({ preserveViewing: false });

  // 制造卡 A 空角色名未保存草稿 -> 切卡 B 触发暂存
  idxMod.state.editingWorldbook = {
    id: 'wb_a',
    name: '卡A世界书',
    entries: [{ id: 'c_a', kind: 'character', name: '', _pendingEmptyName: true }],
  };
  idxMod.state.wbDirty = true;
  activeCardSlug = 'card_b';
  activeCardName = '卡B';
  idxMod.state.currentCardBundle = { cardSlug: 'card_b', cardName: '卡B', worldbookEntries: [] };
  await idxMod.resolveWorldbookForCurrentCard({ preserveViewing: false });
  assert.equal(idxMod.state.unsavedWorldbookDrafts.has('wb_a'), true, '切走卡A时应暂存含空名的未保存草稿');

  // 切回卡 A：恢复暂存草稿后应立即清理暂存键
  activeCardSlug = 'card_a';
  activeCardName = '卡A';
  idxMod.state.currentCardBundle = { cardSlug: 'card_a', cardName: '卡A', worldbookEntries: [] };
  await idxMod.resolveWorldbookForCurrentCard({ preserveViewing: false });
  assert.equal(idxMod.state.wbDirty, true);
  assert.equal(idxMod.state.editingWorldbook.entries[0].name, '');
  assert.equal(idxMod.state.unsavedWorldbookDrafts.has('wb_a'), false, 'P1-2: 切回恢复暂存草稿后必须消费并清理 unsavedWorldbookDrafts');

  // 补全角色名后通过 tab-worldbook 保存（并故意再塞回一个陈旧草稿校验保存回调也会清理）
  idxMod.state.editingWorldbook.entries[0].name = '卡A新正名';
  delete idxMod.state.editingWorldbook.entries[0]._pendingEmptyName;
  idxMod.state.unsavedWorldbookDrafts.set('wb_a', {
    id: 'wb_a',
    name: '陈旧幽灵草稿',
    entries: [{ id: 'c_a', kind: 'character', name: '幽灵旧名' }],
  });
  const wbTab = wbMod.createWorldbookTab({
    getState: () => idxMod.state,
    getPrefs: () => ({ characterScope: 'all', prevGeneralCharacterScope: 'all', prevWbCharacterScope: 'wb_enabled_solo' }),
    savePrefs: () => {},
    getServerConfig: () => idxMod.state.serverConfig,
    getCardBundle: () => idxMod.state.currentCardBundle,
    showToast: () => {},
    deps: {
      onSaveWorldbook: async (book) => {
        const saved = JSON.parse(JSON.stringify(book));
        serverBooks.set(saved.id, saved);
        idxMod.state.unsavedWorldbookDrafts.delete(saved.id);
        return { ok: true, worldbook: saved };
      },
    },
  });
  void wbTab;
  const saveRes = await idxMod.state.flushDirtyWorldbook({ silent: false });
  assert.equal(saveRes?.ok, true);
  assert.equal(idxMod.state.wbDirty, false);
  assert.equal(idxMod.state.unsavedWorldbookDrafts.has('wb_a'), false, 'P1-2: 世界书保存成功后必须清理对应 unsavedWorldbookDrafts');

  // 再次切走卡 B 并切回卡 A：绝不能复活旧草稿
  activeCardSlug = 'card_b';
  activeCardName = '卡B';
  idxMod.state.currentCardBundle = { cardSlug: 'card_b', cardName: '卡B', worldbookEntries: [] };
  await idxMod.resolveWorldbookForCurrentCard({ preserveViewing: false });

  activeCardSlug = 'card_a';
  activeCardName = '卡A';
  idxMod.state.currentCardBundle = { cardSlug: 'card_a', cardName: '卡A', worldbookEntries: [] };
  await idxMod.resolveWorldbookForCurrentCard({ preserveViewing: false });
  assert.equal(idxMod.state.wbDirty, false, 'P1-2: 保存后切走再切回不得强置 wbDirty=true');
  assert.equal(idxMod.state.editingWorldbook.entries[0].name, '卡A新正名', 'P1-2: 切回卡A必须读取新保存内容，绝不复活旧草稿');
});

test('终验热修回归：tab-worldbook confirm-new 不抛 targetBookId ReferenceError & allPovOnly 剥离伪群像计数词且不注入 no humans', async () => {
  // --- 1. P1-A: tab-worldbook confirm-new 实测完整走完并清理新建世界书草稿 ---
  const wbMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-worldbook.js')).href);

  const makeStubEl = (tagName = 'button', attrs = {}) => {
    const listeners = new Map();
    const dataset = {};
    for (const [k, v] of Object.entries(attrs.dataset || {})) dataset[k] = v;
    return {
      tagName: String(tagName).toUpperCase(),
      type: attrs.type || '',
      value: attrs.value ?? '',
      checked: Boolean(attrs.checked),
      dataset,
      style: {},
      classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
      closest: () => null,
      addEventListener(ev, fn) {
        const arr = listeners.get(ev) || [];
        arr.push(fn);
        listeners.set(ev, arr);
      },
      async trigger(ev, extra = {}) {
        for (const fn of listeners.get(ev) || []) {
          await fn({ target: this, currentTarget: this, preventDefault() {}, ...extra });
        }
      },
    };
  };

  const st = {
    worldbooks: [],
    editingWorldbook: null,
    activeWorldbook: null,
    currentCardBundle: { cardSlug: 'card_hotfix_new', cardName: '热修卡', worldbookEntries: [] },
    cardWorldbookMap: {},
    wbDirty: true,
    writerBusy: false,
    unsavedWorldbookDrafts: new Map([
      ['wb_created_hotfix', { id: 'wb_created_hotfix', name: '陈旧幽灵草稿', entries: [] }],
    ]),
  };
  const toasts = [];
  let createCalls = 0;
  let createdPayload = null;
  let syncHeaderCalls = 0;
  let renderCalls = 0;

  const wbTab = wbMod.createWorldbookTab({
    getState: () => st,
    getPrefs: () => ({ characterScope: 'all', prevGeneralCharacterScope: 'all', prevWbCharacterScope: 'wb_enabled_solo' }),
    savePrefs: () => {},
    getServerConfig: () => ({ activeWriterPresetId: '', llm: { slots: {} }, cardWorldbookMap: {} }),
    getCardBundle: () => st.currentCardBundle,
    showToast: (msg, kind) => { toasts.push({ msg, kind }); },
    syncHeader: () => { syncHeaderCalls += 1; },
    render: () => { renderCalls += 1; },
    deps: {
      onCreateWorldbook: async ({ name, boundCards, isGlobal, worldbook }) => {
        createCalls += 1;
        createdPayload = { name, boundCards, isGlobal, worldbook };
        const createdBook = { ...worldbook, id: 'wb_created_hotfix', name };
        st.worldbooks.push(createdBook);
        st.editingWorldbook = createdBook;
        st.activeWorldbook = createdBook;
        return { ok: true, worldbook: createdBook };
      },
    },
  });

  const toggleNewBtn = makeStubEl('button', { dataset: { cfWbAct: 'toggle-new' } });
  const newNameInp = makeStubEl('input', { value: '' });
  const confirmNewBtn = makeStubEl('button', { dataset: { cfWbAct: 'confirm-new' } });
  const rootStub = {
    querySelector: (sel) => {
      if (sel === '[data-cf-wb-input="new-name"]') return newNameInp;
      if (sel === '[data-cf-wb-act="confirm-new"]') return confirmNewBtn;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-cf-wb-act]') return [toggleNewBtn, confirmNewBtn];
      return [];
    },
  };

  wbTab.wire(rootStub, {});
  await toggleNewBtn.trigger('click');
  newNameInp.value = '全新热修世界书';
  await newNameInp.trigger('input');
  await confirmNewBtn.trigger('click');

  assert.equal(createCalls, 1, 'P1-A: 点击 confirm-new 必须调用一次 onCreateWorldbook');
  assert.equal(createdPayload?.name, '全新热修世界书');
  assert.equal(toasts.some((item) => item.kind === 'err'), false, `P1-A: confirm-new 绝不能抛 ReferenceError 触发错误 toast: ${JSON.stringify(toasts)}`);
  assert.ok(toasts.some((item) => item.kind === 'ok' && item.msg.includes('全新热修世界书')), 'P1-A: confirm-new 必须触发成功创建 toast');
  assert.equal(st.wbDirty, false, 'P1-A: confirm-new 成功后必须清零 wbDirty');
  assert.equal(st.unsavedWorldbookDrafts.has('wb_created_hotfix'), false, 'P1-A: confirm-new 成功后必须清理新建书 ID 对应的暂存草稿');
  assert.ok(syncHeaderCalls >= 1 && renderCalls >= 2, 'P1-A: confirm-new 成功后必须触发 syncHeader 与 requestRender');

  // --- 2. P1-B: allPovOnly 全 POV 帧剥离伪群像/多余人数计数词且绝不注入 no humans ---
  const povOnlyPolished = polishExpandedFrame({
    frame_id: 'f_pov_only_strip',
    rating: 'S',
    base_caption: '2girls, duo, trio, couple, group, multiple girls, 1boy, 1girl, solo, warm sunlight, teacup on wooden table',
    characters: [
      {
        name: '玩家',
        gender: 'male',
        presence_mode: 'pov_ambient',
        prompt: 'pov, head out of frame, pov hands, slender hands holding teacup',
      },
    ],
  }, {
    storyboardFrame: {
      subjects: [{ name: '玩家', gender: 'male', presence_mode: 'pov_ambient' }],
    },
    promptFormat: 'mixed',
  });
  assert.ok(
    !/\b(?:2girls|duo|trio|couple|group|multiple girls|1boy|1girl|solo)\b/i.test(povOnlyPolished.base_caption),
    `P1-B: allPovOnly 帧必须剥除 2girls/duo/trio/1boy/1girl/solo 等计数词: ${povOnlyPolished.base_caption}`,
  );
  assert.ok(
    !/\bno humans\b/i.test(povOnlyPolished.base_caption),
    `P1-B: allPovOnly 帧绝不得注入 no humans: ${povOnlyPolished.base_caption}`,
  );
  assert.match(povOnlyPolished.base_caption, /\bwarm sunlight\b/);
  assert.match(povOnlyPolished.base_caption, /\bteacup on wooden table\b/);
  assert.match(povOnlyPolished.characters[0].prompt, /\bpov hands\b/);

  const povWeightedPolished = polishExpandedFrame({
    frame_id: 'f_pov_weighted_strip',
    rating: 'S',
    base_caption: '(2girls:1.2), {duo}, [trio], 1.2::3boys::, 2characters, indoors, rain on window',
    characters: [
      {
        name: '玩家左手',
        gender: 'female',
        presence_mode: 'pov_ambient',
        prompt: 'pov, head out of frame, pov hands, hand resting on windowsill',
      },
      {
        name: '路人背影',
        gender: 'male',
        presence_mode: 'pov_ambient',
        prompt: 'pov, head out of frame, blurred back silhouette outside window',
      },
    ],
  }, {
    storyboardFrame: {
      subjects: [
        { name: '玩家左手', gender: 'female', presence_mode: 'pov_ambient' },
        { name: '路人背影', gender: 'male', presence_mode: 'pov_ambient' },
      ],
    },
    promptFormat: 'mixed',
  });
  assert.ok(
    !/\b(?:2girls|duo|trio|3boys|2characters)\b/i.test(povWeightedPolished.base_caption),
    `P1-B: 加权或多 POV 帧同样必须剥除伪群像计数词: ${povWeightedPolished.base_caption}`,
  );
  assert.ok(!/[:(\[{]\s*:\s*\d|\(\s*\)|\{\s*\}/.test(povWeightedPolished.base_caption), 'P1-B: 剥除加权计数词后不得残留空壳');
  assert.ok(!/\bno humans\b/i.test(povWeightedPolished.base_caption), 'P1-B: 多 POV 帧同样不得注入 no humans');
  assert.match(povWeightedPolished.base_caption, /\brain on window\b/);

  const sceneryPolished = polishExpandedFrame({
    frame_id: 'f_pure_scenery',
    rating: 'S',
    base_caption: '2girls, 1girl, empty classroom at dusk',
    characters: [],
  }, { promptFormat: 'mixed' });
  assert.ok(!/\b(?:2girls|1girl)\b/i.test(sceneryPolished.base_caption));
  assert.match(sceneryPolished.base_caption, /\bno humans\b/, '纯空境仍应正常注入 no humans');
});

test('终验第5轮 P0-1 死锁根除回归：真实 saveWorldbookFromUi / resolveWorldbookForCurrentCard / flushWorldbookDraftForDraw / saveWorldbookSerialized 三路毫秒级完成不自锁', async (t) => {
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const prevElProto = globalThis.Element;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevLocalStorage = globalThis.localStorage;
  const prevSetTimeout = globalThis.setTimeout;

  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(k, String(v)); },
    removeItem: (k) => { lsStore.delete(k); },
  };
  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);

  const serverBooks = new Map([
    ['wb_a', {
      id: 'wb_a',
      name: '卡A世界书',
      entries: [{ id: 'c_a', kind: 'character', name: '林晚晴', enabled: true, gender: 'female', dnaTags: 'black hair' }],
    }],
    ['wb_b', {
      id: 'wb_b',
      name: '卡B世界书',
      entries: [{ id: 'c_b', kind: 'character', name: '沈清秋', enabled: true, gender: 'female', dnaTags: 'silver hair' }],
    }],
  ]);

  let activeCardSlug = 'card_a';
  let activeCardName = '卡A';
  let putGate = null;
  let putCount = 0;
  let resolveCount = 0;

  const stCtx = {
    chat: [
      { is_user: true, mes: 'hi', swipe_id: 0 },
      { is_user: false, mes: '一段用于测试的剧情正文。', swipe_id: 0, extra: { cineframe: { __uid: 'uid_r5_1', swipes: { 0: { slots: [] } } } } },
    ],
    chatId: 'chat_r5_deadlock',
    getCurrentChatId: () => 'chat_r5_deadlock',
    saveChat: async () => {},
    extensionSettings: {},
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'r5-csrf' }),
    eventSource: { on: () => {} },
    event_types: { MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', CHAT_CHANGED: 'CHAT_CHANGED' },
  };

  globalThis.SillyTavern = { getContext: () => stCtx };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:8000' },
    SillyTavern: { getContext: () => stCtx },
    CineFrame: {
      collectCardBundle: async () => ({ cardSlug: activeCardSlug, cardName: activeCardName, worldbookEntries: [] }),
    },
  };

  const sharedModR5 = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/bootstrap')) {
      return new Response(JSON.stringify({
        ok: true,
        serverVersion: sharedModR5.CLIENT_VERSION,
        config: { activeEngine: 'nai', nai: { apiKey: '' }, llm: { profiles: [], slots: {} } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/worldbooks/resolve')) {
      resolveCount += 1;
      const bookId = activeCardSlug === 'card_a' ? 'wb_a' : 'wb_b';
      const book = serverBooks.get(bookId) || null;
      return new Response(JSON.stringify({
        ok: true,
        primaryBook: book,
        globalBooks: [],
        matchReason: book ? 'explicit_bind' : 'none',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const wbPutMatch = /\/worldbooks\/([^/?]+)$/.exec(u);
    if (wbPutMatch && init.method === 'PUT') {
      if (putGate) await putGate;
      putCount += 1;
      const bid = decodeURIComponent(wbPutMatch[1]);
      const parsedBody = JSON.parse(init.body || '{}');
      const savedBook = JSON.parse(JSON.stringify(parsedBody.worldbook));
      serverBooks.set(bid, savedBook);
      return new Response(JSON.stringify({ ok: true, worldbook: savedBook }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  const wbMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-worldbook.js')).href);

  const prevFlushDirty = idxMod.state.flushDirtyWorldbook;
  t.after(async () => {
    await new Promise((r) => prevSetTimeout(r, 20));
    idxMod.state.unsavedWorldbookDrafts.clear();
    idxMod.state.wbDirty = false;
    idxMod.state.wbSaveActiveDepth = 0;
    idxMod.state.pendingWbSavePromise = null;
    idxMod.state.flushDirtyWorldbook = prevFlushDirty;
    idxMod.state.editingWorldbook = null;
    idxMod.state.activeWorldbook = null;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
    globalThis.Element = prevElProto;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.localStorage = prevLocalStorage;
  });

  const withTimeout = (promise, label, ms = 2000) => {
    let timer;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = prevSetTimeout(() => reject(new Error(`${label} 超时死锁（>${ms}ms）`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  const makeStubEl = (tagName = 'button', attrs = {}) => {
    const listeners = new Map();
    const dataset = {};
    for (const [k, v] of Object.entries(attrs.dataset || {})) dataset[k] = v;
    return {
      tagName: String(tagName).toUpperCase(),
      type: attrs.type || '',
      value: attrs.value ?? '',
      checked: Boolean(attrs.checked),
      dataset,
      style: {},
      classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
      getAttribute: () => null,
      closest: () => null,
      querySelector: attrs.querySelector || (() => null),
      querySelectorAll: attrs.querySelectorAll || (() => []),
      addEventListener(ev, fn) {
        const arr = listeners.get(ev) || [];
        arr.push(fn);
        listeners.set(ev, arr);
      },
      async trigger(ev, extra = {}) {
        for (const fn of listeners.get(ev) || []) {
          await fn({ target: this, currentTarget: this, preventDefault() {}, ...extra });
        }
      },
    };
  };

  const toasts = [];
  const wbTab = wbMod.createWorldbookTab({
    getState: () => idxMod.state,
    getPrefs: () => ({ characterScope: 'all', prevGeneralCharacterScope: 'all', prevWbCharacterScope: 'wb_enabled_solo' }),
    savePrefs: () => {},
    getServerConfig: () => idxMod.state.serverConfig,
    getCardBundle: () => idxMod.state.currentCardBundle,
    showToast: (msg, kind) => { toasts.push({ msg, kind }); },
    syncHeader: () => {},
    render: () => {},
    deps: {
      onSaveWorldbook: idxMod.saveWorldbookFromUi,
    },
  });

  // --- 路径 ①：世界书页签勾选/修改后点击「保存世界书」（saveWorldbookSerialized -> 真实 saveWorldbookFromUi -> resolveWorldbookForCurrentCard({ preserveViewing: true })） ---
  activeCardSlug = 'card_a';
  activeCardName = '卡A';
  idxMod.state.currentCardBundle = { cardSlug: 'card_a', cardName: '卡A', worldbookEntries: [] };
  await idxMod.resolveWorldbookForCurrentCard({ preserveViewing: false });
  idxMod.state.wbDirty = true;

  const enableCheckbox = makeStubEl('input', { type: 'checkbox', checked: false });
  const nameInput = makeStubEl('input', { value: '林晚晴_已改' });
  const bodyEl = makeStubEl('div', {
    querySelector: (sel) => (sel === '[data-cf-wb-ef="name"]' ? nameInput : null),
    querySelectorAll: () => [],
  });
  const cardEl = makeStubEl('div', {
    dataset: { cfWbEntryId: 'c_a' },
    querySelector: (sel) => {
      if (sel === '[data-cf-wb-entry-enable]') return enableCheckbox;
      if (sel === '.cf-entry-body') return bodyEl;
      return null;
    },
  });
  const saveBookBtn = makeStubEl('button', { dataset: { cfWbAct: 'save-book' } });
  const rootStub = {
    isConnected: true,
    querySelector: (sel) => (sel === '[data-cf-wb-act="save-book"]' ? saveBookBtn : null),
    querySelectorAll: (sel) => {
      if (sel === '[data-cf-wb-act]') return [saveBookBtn];
      if (sel === '[data-cf-wb-entry-id]') return [cardEl];
      return [];
    },
  };

  wbTab.wire(rootStub, {});
  const resolveBefore1 = resolveCount;
  await withTimeout(saveBookBtn.trigger('click'), '路径① 点击保存世界书');

  assert.equal(putCount, 1, '路径① 必须完成一次真实 PUT /worldbooks/wb_a');
  assert.ok(resolveCount > resolveBefore1, '路径① 真实 saveWorldbookFromUi 必须进入 resolveWorldbookForCurrentCard');
  assert.equal(serverBooks.get('wb_a').entries[0].name, '林晚晴_已改');
  assert.equal(serverBooks.get('wb_a').entries[0].enabled, false);
  assert.equal(idxMod.state.wbDirty, false);
  assert.equal(idxMod.state.wbSaveActiveDepth, 0);
  assert.equal(idxMod.state.pendingWbSavePromise, null);
  assert.equal(toasts.some((item) => item.kind === 'err'), false, `路径① 不应产生错误 toast: ${JSON.stringify(toasts)}`);

  // 双重重入保护兜底验证：即便回调中未传 skipPendingSaveWait:true 直接调 resolveWorldbookForCurrentCard，有 wbSaveActiveDepth > 0 也不自锁
  const wbTabNoSkip = wbMod.createWorldbookTab({
    getState: () => idxMod.state,
    getPrefs: () => ({ characterScope: 'all', prevGeneralCharacterScope: 'all', prevWbCharacterScope: 'wb_enabled_solo' }),
    savePrefs: () => {},
    getServerConfig: () => idxMod.state.serverConfig,
    getCardBundle: () => idxMod.state.currentCardBundle,
    showToast: () => {},
    deps: {
      onSaveWorldbook: async (book) => {
        assert.ok(idxMod.state.wbSaveActiveDepth > 0, 'run() 内部 wbSaveActiveDepth 必须 > 0');
        await idxMod.resolveWorldbookForCurrentCard({ preserveViewing: true });
        return { ok: true, worldbook: book };
      },
    },
  });
  void wbTabNoSkip;
  idxMod.state.wbDirty = true;
  await withTimeout(idxMod.state.flushDirtyWorldbook({ silent: false }), '路径① 双重重入计数保护');
  assert.equal(idxMod.state.wbSaveActiveDepth, 0);
  assert.equal(idxMod.state.pendingWbSavePromise, null);

  // 重新绑回真实 saveWorldbookFromUi（供路径 ②、③ 使用）
  const wbTabReal = wbMod.createWorldbookTab({
    getState: () => idxMod.state,
    getPrefs: () => ({ characterScope: 'all', prevGeneralCharacterScope: 'all', prevWbCharacterScope: 'wb_enabled_solo' }),
    savePrefs: () => {},
    getServerConfig: () => idxMod.state.serverConfig,
    getCardBundle: () => idxMod.state.currentCardBundle,
    showToast: (msg, kind) => { toasts.push({ msg, kind }); },
    deps: {
      onSaveWorldbook: idxMod.saveWorldbookFromUi,
    },
  });
  void wbTabReal;

  // --- 路径 ②：wbDirty = true 时出图前 flushWorldbookDraftForDraw() + 外部并发等待 pendingWbSavePromise ---
  idxMod.state.editingWorldbook.entries[0].name = '林晚晴_出图前草稿';
  idxMod.state.wbDirty = true;
  let releasePutGate;
  putGate = new Promise((resolve) => { releasePutGate = resolve; });

  const firstFlushP = idxMod.flushWorldbookDraftForDraw();
  assert.ok(idxMod.state.pendingWbSavePromise, '路径② 保存进行中必须暴露 pendingWbSavePromise 供出图门禁等待');
  let concurrentSettledEarly = false;
  const concurrentDrawWaitP = idxMod.flushWorldbookDraftForDraw().then((res) => {
    concurrentSettledEarly = true;
    return res;
  });
  await new Promise((r) => prevSetTimeout(r, 20));
  assert.equal(concurrentSettledEarly, false, '路径② 外部并发出图在保存落盘前必须正常等待 pendingWbSavePromise，不得提前放行');

  releasePutGate();
  putGate = null;
  const [flushRes2, waitRes2] = await withTimeout(
    Promise.all([firstFlushP, concurrentDrawWaitP]),
    '路径② 出图前 flush 与并发等待 pendingWbSavePromise',
  );
  assert.equal(flushRes2?.ok, true);
  assert.equal(waitRes2?.ok, true);
  assert.equal(serverBooks.get('wb_a').entries[0].name, '林晚晴_出图前草稿');
  assert.equal(idxMod.state.wbDirty, false);
  assert.equal(idxMod.state.wbSaveActiveDepth, 0);
  assert.equal(idxMod.state.pendingWbSavePromise, null);

  // --- 路径 ③：wbDirty = true 时切卡调用 resolveWorldbookForCurrentCard({ preserveViewing: false }) 自动静默保存并切换新卡世界书 ---
  idxMod.state.editingWorldbook.entries[0].name = '林晚晴_切卡静默保存';
  idxMod.state.wbDirty = true;
  activeCardSlug = 'card_b';
  activeCardName = '卡B';
  idxMod.state.currentCardBundle = { cardSlug: 'card_b', cardName: '卡B', worldbookEntries: [] };

  await withTimeout(
    idxMod.resolveWorldbookForCurrentCard({ preserveViewing: false }),
    '路径③ 切卡自动静默保存并切换新卡世界书',
  );
  assert.equal(serverBooks.get('wb_a').entries[0].name, '林晚晴_切卡静默保存', '路径③ 切卡时必须先静默保存旧卡修改');
  assert.equal(idxMod.state.editingWorldbook?.id, 'wb_b', '路径③ 静默保存后必须切换到新卡世界书 wb_b');
  assert.equal(idxMod.state.wbDirty, false);
  assert.equal(idxMod.state.wbSaveActiveDepth, 0);
  assert.equal(idxMod.state.pendingWbSavePromise, null);
});

test('v2.1.6 酒馆内自动更新弹窗、更新键复用、免输网址重装兜底与双模版本错位自动保护全链路测试', async (t) => {
  // 1. manifest auto_update 与 server-plugin 零外部依赖校验
  const rootManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../manifest.json'), 'utf8'));
  const extManifest = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../client-extension/manifest.json'), 'utf8'));
  const srvPkg = JSON.parse(await fsp.readFile(path.resolve(__dirname, '../server-plugin/package.json'), 'utf8'));
  const currentVer = rootManifest.version;
  assert.match(currentVer, /^\d+\.\d+\.\d+/);
  assert.equal(rootManifest.auto_update, true);
  assert.equal(rootManifest.homePage, 'https://github.com/lndexx33/st-cineframe');
  assert.equal(extManifest.version, currentVer);
  assert.equal(extManifest.auto_update, true);
  assert.equal(extManifest.homePage, 'https://github.com/lndexx33/st-cineframe');
  assert.equal(srvPkg.version, currentVer);
  assert.deepEqual(srvPkg.dependencies, {}, 'server-plugin/package.json 必须保持零外部依赖');

  const sharedMod = await import(`${pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href}?v=${rootManifest.version}`);
  const updaterMod = await import(`${pathToFileURL(path.resolve(__dirname, '../client-extension/updater.js')).href}?v=${rootManifest.version}`);
  assert.equal(sharedMod.CLIENT_VERSION, currentVer);

  // 2. compareSemver 严谨对比测试
  assert.equal(updaterMod.compareSemver('2.1.6', '2.1.5'), 1);
  assert.equal(updaterMod.compareSemver('v2.10.0', 'v2.2.9'), 1);
  assert.equal(updaterMod.compareSemver('2.1.6', '2.1.6'), 0);
  assert.equal(updaterMod.compareSemver('2.1.5', '2.1.6'), -1);
  assert.equal(updaterMod.compareSemver('2.1.6', '2.1.6-beta.1'), 1);
  assert.equal(updaterMod.compareSemver('2.1.6-beta.2', '2.1.6-beta.1'), 1);

  // 3. 测试隔离护栏：__CINEFRAME_SKIP_AUTO_BOOTSTRAP__=true 且 manual=false 时绝不发任何网络请求
  const { doc } = createMiniDomHarness();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const prevElProto = globalThis.Element;
  const prevSetTimeout = globalThis.setTimeout;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevLocalStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;

  const lsStore = new Map();
  const ssStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(k, String(v)); },
    removeItem: (k) => { lsStore.delete(k); },
  };
  globalThis.sessionStorage = {
    getItem: (k) => (ssStore.has(k) ? ssStore.get(k) : null),
    setItem: (k, v) => { ssStore.set(k, String(v)); },
    removeItem: (k) => { ssStore.delete(k); },
  };

  // 为 MiniElement 增强简单 HTML 解析与 <dialog> showModal/close 能力，真实驱动面板与模态框 DOM
  const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'path', 'circle', 'line', 'rect', 'polygon', 'polyline', 'ellipse']);
  function decodeBasicHtml(str) {
    return String(str || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }
  function populateFromHtml(rootEl, html) {
    rootEl.children = [];
    rootEl._textContent = '';
    const stack = [rootEl];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(String(html || '')))) {
      const parent = stack[stack.length - 1] || rootEl;
      if (match[1]) {
        const closeTag = match[1].toUpperCase();
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName === closeTag) {
            stack.length = i;
            break;
          }
        }
      } else if (match[2]) {
        const tag = match[2].toLowerCase();
        const attrRaw = match[3] || '';
        const selfClose = Boolean(match[4]) || VOID_TAGS.has(tag);
        const node = enhanceEl(doc.createElement(tag));
        const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
        let am;
        while ((am = attrRe.exec(attrRaw))) {
          const k = am[1];
          const v = am[2] ?? am[3] ?? am[4] ?? '';
          node.setAttribute(k, decodeBasicHtml(v));
          if (k === 'hidden') node.hidden = true;
          if (k === 'disabled') node.disabled = true;
          if (k === 'checked') node.checked = true;
        }
        parent.appendChild(node);
        if (!selfClose) stack.push(node);
      } else if (match[5]) {
        const txt = decodeBasicHtml(match[5]).trim();
        if (txt) {
          parent._textContent = parent._textContent ? `${parent._textContent} ${txt}` : txt;
        }
      }
    }
  }
  function enhanceEl(el) {
    if (!el || el._cfEnhanced) return el;
    el._cfEnhanced = true;
    Object.defineProperty(el, 'isConnected', {
      configurable: true,
      get() {
        let cur = el;
        while (cur) {
          if (cur === doc.body || cur === doc.documentElement) return true;
          cur = cur.parentElement || cur.host || null;
        }
        return false;
      },
    });
    const origSetAttr = el.setAttribute.bind(el);
    const origRemAttr = el.removeAttribute.bind(el);
    el.setAttribute = (k, v) => {
      origSetAttr(k, v);
      if (k === 'hidden') el.hidden = true;
      if (k === 'disabled') el.disabled = true;
    };
    el.removeAttribute = (k) => {
      origRemAttr(k);
      if (k === 'hidden') el.hidden = false;
      if (k === 'disabled') el.disabled = false;
    };
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,
      get() { return el._innerHTML; },
      set(v) {
        el._innerHTML = String(v ?? '');
        populateFromHtml(el, el._innerHTML);
      },
    });
    if (el.tagName === 'DIALOG') {
      el.open = false;
      el.returnValue = '';
      el.showModal = () => { el.open = true; };
      el.close = (val) => {
        el.open = false;
        if (val !== undefined) el.returnValue = String(val);
        for (const fn of el._listeners.get('close') || []) fn({ target: el });
      };
    }
    el.click = async () => {
      for (const fn of el._listeners.get('click') || []) {
        await fn({ target: el, currentTarget: el, preventDefault() {}, stopPropagation() {} });
      }
    };
    const origAttachShadow = el.attachShadow.bind(el);
    el.attachShadow = (opts) => {
      const sr = origAttachShadow(opts);
      sr.host = el;
      return sr;
    };
    return el;
  }
  const origCreateEl = doc.createElement.bind(doc);
  doc.createElement = (tag) => enhanceEl(origCreateEl(tag));
  enhanceEl(doc.body);
  enhanceEl(doc.documentElement);

  const extSettingsContainer = doc.createElement('div');
  extSettingsContainer.id = 'extensions_settings2';
  doc.body.appendChild(extSettingsContainer);

  const toastrCalls = [];
  let reloadCount = 0;
  const stCtx = {
    chat: [],
    chatId: 'chat_updater_test',
    getCurrentChatId: () => 'chat_updater_test',
    saveChat: async () => {},
    extensionSettings: {
      tavern_helper: { enabled: true, script: { enabled: { global: true }, scripts: [] } },
    },
    saveSettingsDebounced: () => {},
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'upd-csrf-123' }),
    eventSource: { on: () => {} },
    event_types: { MESSAGE_RECEIVED: 'MESSAGE_RECEIVED', CHAT_CHANGED: 'CHAT_CHANGED' },
  };

  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.requestAnimationFrame = (fn) => prevSetTimeout(fn, 1);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.SillyTavern = { getContext: () => stCtx };
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { origin: 'http://127.0.0.1:8000', reload: () => { reloadCount += 1; } },
    SillyTavern: { getContext: () => stCtx },
    TavernHelper: { generateRaw: async () => '{}' },
    toastr: {
      info: (msg, title, opts) => { toastrCalls.push({ msg, title, opts }); },
      success: () => {},
      error: () => {},
    },
  };

  let fetchGuardCount = 0;
  const mockGuardFetch = async () => {
    fetchGuardCount += 1;
    throw new Error('guard test should not fetch');
  };
  const skippedRes = await updaterMod.checkCineFrameUpdate({ manual: false, fetchImpl: mockGuardFetch });
  assert.equal(skippedRes.skipped, true);
  assert.equal(skippedRes.hasUpdate, false);
  assert.equal(fetchGuardCount, 0, '离线测试模式下 manual=false 不得发任何外网请求');

  // 4. 双源降级拉取、global=true 参数严格校验（禁传 third-party/）与更新决策矩阵
  const apiLog = [];
  let discoverEntries = [{ name: 'third-party/st-cineframe', type: 'global' }];
  let gitVersionReply = { isUpToDate: true, currentCommitHash: 'abc1234', currentBranchName: 'main', remoteUrl: 'https://github.com/lndexx33/st-cineframe' };
  let rawManifestBehavior = () => new Response('down', { status: 502 });
  let jsdelivrManifestBehavior = () => new Response(JSON.stringify({ version: '2.2.0' }), { status: 200, headers: { 'content-type': 'application/json' } });
  let rawChangelogBehavior = () => new Response('down', { status: 504 });
  let jsdelivrChangelogBehavior = () => new Response(
    `# 更新日志\n\n## v2.2.0 (2026-12-30)\n\n- 新增更新测试条目 A\n- 支持双源回退\n\n## v${currentVer} (2026-12-23)\n\n- 旧条目不应截取\n`,
    { status: 200, headers: { 'content-type': 'text/plain' } },
  );
  let gitUpdateBehavior = () => new Response(JSON.stringify({ ok: true, shortCommitHash: 'def5678' }), { status: 200, headers: { 'content-type': 'application/json' } });
  let deleteBehavior = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  let installBehavior = () => new Response(JSON.stringify({ ok: true, version: '2.2.0' }), { status: 200, headers: { 'content-type': 'application/json' } });
  let bootstrapServerVer = currentVer;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    apiLog.push({ url: u, method: init.method || 'GET', headers: init.headers || {}, body });

    if (u === '/api/extensions/discover') {
      return new Response(JSON.stringify(discoverEntries), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === '/api/extensions/version') {
      assert.equal(body.extensionName, 'st-cineframe', '/api/extensions/version 严禁传 third-party/st-cineframe');
      return new Response(JSON.stringify(gitVersionReply), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === '/api/extensions/update') {
      assert.equal(body.extensionName, 'st-cineframe', '/api/extensions/update 严禁传 third-party/st-cineframe');
      return gitUpdateBehavior(body);
    }
    if (u === '/api/extensions/delete') {
      assert.equal(body.extensionName, 'st-cineframe');
      return deleteBehavior(body);
    }
    if (u === '/api/extensions/install') {
      return installBehavior(body);
    }
    if (u.startsWith('https://raw.githubusercontent.com/lndexx33/st-cineframe/main/manifest.json')) {
      return rawManifestBehavior();
    }
    if (u.startsWith('https://cdn.jsdelivr.net/gh/lndexx33/st-cineframe@main/manifest.json')) {
      return jsdelivrManifestBehavior();
    }
    if (u.startsWith('https://raw.githubusercontent.com/lndexx33/st-cineframe/main/CHANGELOG.md')) {
      return rawChangelogBehavior();
    }
    if (u.startsWith('https://cdn.jsdelivr.net/gh/lndexx33/st-cineframe@main/CHANGELOG.md')) {
      return jsdelivrChangelogBehavior();
    }
    if (u.endsWith('/bootstrap')) {
      return new Response(JSON.stringify({
        ok: true,
        serverVersion: bootstrapServerVer,
        config: { activeEngine: 'nai', nai: { apiKey: '' }, llm: { profiles: [], slots: {} } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/universal-script')) {
      return new Response(JSON.stringify({
        ok: true,
        script: { id: 'cineframe_universal_bridge', name: '绘幕·全向底座', content: 'window.CineFrame = window.CineFrame || {};' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  t.after(async () => {
    idxMod.state.initialized = false;
    idxMod.state.updateInfo = null;
    idxMod.state.updateBannerDismissed = false;
    idxMod.state.updateChecking = false;
    idxMod.resetRuntimeModeForTests();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
    globalThis.Element = prevElProto;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.localStorage = prevLocalStorage;
    globalThis.sessionStorage = prevSessionStorage;
  });

  // 4a. 主源挂掉降级 jsDelivr + global=true + CHANGELOG 仅截取 > 2.1.6 段落
  const checkRes = await updaterMod.checkCineFrameUpdate({ manual: true });
  assert.equal(checkRes.hasUpdate, true);
  assert.equal(checkRes.isGlobal, true);
  assert.equal(checkRes.remoteVersion, '2.2.0');
  assert.match(checkRes.manifestSourceUrl, /cdn\.jsdelivr\.net/);
  assert.match(checkRes.changelogSourceUrl, /cdn\.jsdelivr\.net/);
  assert.equal(checkRes.changelogSections.length, 1);
  assert.equal(checkRes.changelogSections[0].version, '2.2.0');
  assert.equal(checkRes.changelogSections[0].items.length, 2);
  const verReq = apiLog.find((r) => r.url === '/api/extensions/version');
  assert.equal(verReq.body.extensionName, 'st-cineframe');
  assert.equal(verReq.body.global, true);
  assert.equal(verReq.headers['X-CSRF-Token'], 'upd-csrf-123');

  // 4b. 本地开发超前版本不误报更新；同版本热修 commit 与断网 Git 过期均可触发更新
  jsdelivrManifestBehavior = () => new Response(JSON.stringify({ version: '2.1.5' }), { status: 200 });
  const aheadRes = await updaterMod.checkCineFrameUpdate({ manual: true });
  assert.equal(aheadRes.hasUpdate, false);
  assert.equal(aheadRes.updateKind, 'ahead');

  jsdelivrManifestBehavior = () => new Response(JSON.stringify({ version: currentVer }), { status: 200 });
  gitVersionReply = { isUpToDate: false, currentCommitHash: 'hotfix99', currentBranchName: 'main', remoteUrl: 'https://github.com/lndexx33/st-cineframe' };
  const hotfixRes = await updaterMod.checkCineFrameUpdate({ manual: true });
  assert.equal(hotfixRes.hasUpdate, true);
  assert.equal(hotfixRes.updateKind, 'hotfix');

  jsdelivrManifestBehavior = () => new Response('offline', { status: 503 });
  const gitOnlyRes = await updaterMod.checkCineFrameUpdate({ manual: true });
  assert.equal(gitOnlyRes.hasUpdate, true);
  assert.equal(gitOnlyRes.updateKind, 'git');

  // 5. 复用 [data-cf-ext-act="install-bridge"]：已是最新版顺滑同步底座 vs 有新版弹出更新弹窗
  discoverEntries = [{ name: 'third-party/st-cineframe', type: 'local' }];
  gitVersionReply = { isUpToDate: true, currentCommitHash: 'same123', remoteUrl: 'https://github.com/lndexx33/st-cineframe' };
  rawManifestBehavior = () => new Response(JSON.stringify({ version: currentVer }), { status: 200 });
  jsdelivrManifestBehavior = () => new Response(JSON.stringify({ version: currentVer }), { status: 200 });

  idxMod.state.updateInfo = null;
  idxMod.mountSettingsPanel();
  const extPanel = doc.getElementById('cf-ext-panel');
  assert.ok(extPanel);
  const bridgeBtn = extPanel.querySelector('[data-cf-ext-act="install-bridge"]');
  const badgeEl = extPanel.querySelector('[data-cf-ext-update-badge]');
  assert.ok(bridgeBtn, '必须保留原有 data-cf-ext-act="install-bridge" 选择器');
  assert.ok(badgeEl);
  assert.equal(badgeEl.hidden, true);
  assert.match(bridgeBtn.innerHTML, /检查更新 · 同步底座/);

  // 5a. 最新版 + 已装酒馆助手 -> 自动同步全向底座
  const latestClickRes = await idxMod.handleExtBridgeOrUpdateClick();
  assert.equal(latestClickRes.action, 'synced_bridge');
  assert.equal(stCtx.extensionSettings.tavern_helper.script.scripts.length, 1);
  assert.equal(stCtx.extensionSettings.tavern_helper.script.scripts[0].id, 'cineframe_universal_bridge');

  // 5b. 最新版 + 未装酒馆助手 -> 不误报错误
  const savedTh = stCtx.extensionSettings.tavern_helper;
  delete stCtx.extensionSettings.tavern_helper;
  const noThRes = await idxMod.handleExtBridgeOrUpdateClick();
  assert.equal(noThRes.action, 'up_to_date');
  stCtx.extensionSettings.tavern_helper = savedTh;

  // 5c. 发现新版 v2.2.0 -> 徽标与按钮动态升级，并弹出 Shadow DOM 更新弹窗
  rawManifestBehavior = () => new Response(JSON.stringify({ version: '2.2.0' }), { status: 200 });
  rawChangelogBehavior = () => new Response('## v2.2.0 (2026-12-30)\n\n- <script>alert(1)</script> 安全转义测试\n', { status: 200 });
  const newClickRes = await idxMod.handleExtBridgeOrUpdateClick();
  assert.equal(newClickRes.action, 'opened_modal');
  assert.equal(badgeEl.hidden, false);
  assert.equal(badgeEl.textContent, '有更新 v2.2.0');
  assert.ok(bridgeBtn.classList.contains('cf-ext-btn--update'));
  assert.match(bridgeBtn.innerHTML, /更新绘幕 v2\.2\.0/);

  const updHost = doc.getElementById('cf-updater-overlay-host');
  assert.ok(updHost?.shadowRoot, '必须挂载 #cf-updater-overlay-host Shadow DOM');
  const updDialog = updHost.shadowRoot.querySelector('dialog.cf-dialog--updater');
  assert.ok(updDialog?.open, '更新弹窗 <dialog> 必须通过 showModal 打开');
  assert.equal(updDialog.getAttribute('role'), null, '原生 <dialog> 不应冗余设置 role="dialog"');
  assert.equal(updDialog.getAttribute('aria-modal'), null, '原生 <dialog> 不应冗余设置 aria-modal');
  assert.equal(updDialog.getAttribute('aria-labelledby'), 'cf-upd-title');
  assert.ok(!updDialog.innerHTML.includes('<script>alert(1)</script>'), '更新日志 HTML 必须经过 escapeHtml 转义');
  assert.ok(updDialog.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  // 5d. 忽略此版本写入 prefs.dismissedUpdateVersion，且后台检查不重复弹窗提醒
  const dismissBtn = updDialog.querySelector('[data-cf-upd-act="dismiss"]');
  assert.ok(dismissBtn);
  await dismissBtn.click();
  assert.equal(updDialog.open, false);
  assert.equal(stCtx.extensionSettings['st-cineframe'].dismissedUpdateVersion, '2.2.0');

  delete globalThis.window.__CINEFRAME_SKIP_AUTO_BOOTSTRAP__;
  toastrCalls.length = 0;
  await idxMod.runBackgroundUpdateCheck();
  assert.equal(toastrCalls.length, 0, '已忽略版本不得再弹出自动更新提示');

  // 新版本 2.3.0 应正常触发带 onclick 的 toastr.info
  rawManifestBehavior = () => new Response(JSON.stringify({ version: '2.3.0' }), { status: 200 });
  await idxMod.runBackgroundUpdateCheck();
  assert.equal(toastrCalls.length, 1);
  assert.match(toastrCalls[0].title, /v2\.3\.0/);
  assert.equal(typeof toastrCalls[0].opts?.onclick, 'function');
  globalThis.window.__CINEFRAME_SKIP_AUTO_BOOTSTRAP__ = true;

  // 6. Git 主路更新 & 非 Git 目录 /delete + /install 免输网址自动重装兜底
  apiLog.length = 0;
  const gitUpdRes = await updaterMod.performCineFrameUpdate({
    updateInfo: { isGlobal: false, gitInfo: { hasGitRepo: true } },
    confirmReinstall: false,
  });
  assert.equal(gitUpdRes.ok, true);
  assert.equal(gitUpdRes.method, 'git_update');
  const updReq = apiLog.find((r) => r.url === '/api/extensions/update');
  assert.deepEqual(updReq.body, { extensionName: 'st-cineframe', global: false });

  gitVersionReply = { isUpToDate: false, currentCommitHash: '', currentBranchName: '', remoteUrl: '' };
  const nonGitInfo = await updaterMod.checkCineFrameUpdate({ manual: true });
  assert.equal(nonGitInfo.gitInfo.hasGitRepo, false);
  const preReinstallRes = await updaterMod.performCineFrameUpdate({
    updateInfo: nonGitInfo,
    confirmReinstall: false,
  });
  assert.equal(preReinstallRes.ok, false);
  assert.equal(preReinstallRes.needsReinstallConfirm, true);

  apiLog.length = 0;
  const modalCtrl = updaterMod.createUpdateModalController({
    getPrefs: () => ({ themeMode: 'light', dismissedUpdateVersion: '' }),
    savePrefs: () => {},
    getUpdateInfo: () => nonGitInfo,
    setUpdateInfo: () => {},
    showToast: () => {},
    reloadFn: () => { reloadCount += 1; },
    reloadDelayMs: 5,
  });
  modalCtrl.open(nonGitInfo);
  const mDlg = modalCtrl.getDialog();
  assert.ok(mDlg.open);
  await mDlg.querySelector('[data-cf-upd-act="update"]').click();
  const confirmReinstallBtn = mDlg.querySelector('[data-cf-upd-act="confirm-reinstall"]');
  assert.ok(confirmReinstallBtn, '非 Git 目录点击一键更新后必须出现免输网址自动重装确认按钮');
  await confirmReinstallBtn.click();

  const delIdx = apiLog.findIndex((r) => r.url === '/api/extensions/delete');
  const instIdx = apiLog.findIndex((r) => r.url === '/api/extensions/install');
  assert.ok(delIdx >= 0 && instIdx > delIdx, '确认重装必须先调用 /delete 再调用 /install');
  assert.deepEqual(apiLog[delIdx].body, { extensionName: 'st-cineframe', global: false });
  assert.deepEqual(apiLog[instIdx].body, { url: 'https://github.com/lndexx33/st-cineframe', global: false });
  assert.equal(lsStore.get('cf_updated_from_version'), currentVer);
  await new Promise((r) => prevSetTimeout(r, 25));
  assert.ok(reloadCount >= 1, '更新成功后必须自动触发页面 reload');
  modalCtrl.close();

  // 7. bootstrap 检测到 cf_updated_from_version 后自动清除并同步全向底座，同时验证双模版本错位保护
  idxMod.state.activeJobs.clear();
  idxMod.state.serverJobMap.clear();
  idxMod.state.inlineErrors.clear();
  stCtx.extensionSettings.tavern_helper.script.scripts = [];
  lsStore.set('cf_updated_from_version', '2.1.5');
  idxMod.state.initialized = false;
  idxMod.resetRuntimeModeForTests();
  bootstrapServerVer = '2.1.5'; // 模拟前端已升级到新版本，但服务端插件仍停留在 2.1.5

  await idxMod.bootstrap();
  assert.equal(lsStore.get('cf_updated_from_version'), undefined, 'bootstrap 启动后必须清除升级标记');
  assert.equal(stCtx.extensionSettings.tavern_helper.script.scripts.length, 1, '升级重载后必须自动静默同步全向底座');
  assert.equal(sharedMod.getRuntimeMode(), 'standalone', `CLIENT_VERSION (${currentVer}) > serverVersion (2.1.5) 时必须自动切换 standalone 直装新核`);
  assert.deepEqual(sharedMod.getRuntimeVersionMismatch(), { clientVersion: currentVer, serverVersion: '2.1.5' });
  const extStatusAfter = doc.getElementById('cf-ext-panel')?.querySelector('[data-cf-ext-status]');
  assert.equal(extStatusAfter?.textContent, '在线就绪 · 直装新核 (服务端插件待同步)');
});

function createEnhancedDeclarativeDom() {
  const { doc, stats } = createMiniDomHarness();
  const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'meta', 'link', 'source']);
  const decodeBasicHtml = (s) => String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

  function populateFromHtml(rootEl, html) {
    rootEl.children = [];
    rootEl._textContent = '';
    const stack = [rootEl];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(String(html || '')))) {
      const parent = stack[stack.length - 1] || rootEl;
      if (match[1]) {
        const closeTag = match[1].toUpperCase();
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName === closeTag) {
            stack.length = i;
            break;
          }
        }
      } else if (match[2]) {
        const tag = match[2].toLowerCase();
        const attrRaw = match[3] || '';
        const selfClose = Boolean(match[4]) || VOID_TAGS.has(tag);
        const node = enhanceEl(doc.createElement(tag));
        const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
        let am;
        while ((am = attrRe.exec(attrRaw))) {
          const k = am[1];
          const v = am[2] ?? am[3] ?? am[4] ?? '';
          node.setAttribute(k, decodeBasicHtml(v));
          if (k === 'hidden') node.hidden = true;
          if (k === 'disabled') node.disabled = true;
          if (k === 'checked') node.checked = true;
          if (k === 'value') node.value = decodeBasicHtml(v);
        }
        parent.appendChild(node);
        if (!selfClose) stack.push(node);
      } else if (match[5]) {
        const txt = decodeBasicHtml(match[5]).trim();
        if (txt) {
          parent._textContent = parent._textContent ? `${parent._textContent} ${txt}` : txt;
        }
      }
    }
  }

  function enhanceEl(el) {
    if (!el || el._cfDeclEnhanced) return el;
    el._cfDeclEnhanced = true;
    const origSetAttr = el.setAttribute.bind(el);
    const origRemAttr = el.removeAttribute.bind(el);
    el.setAttribute = (k, v) => {
      origSetAttr(k, v);
      if (k === 'hidden') el.hidden = true;
      if (k === 'disabled') el.disabled = true;
    };
    el.removeAttribute = (k) => {
      origRemAttr(k);
      if (k === 'hidden') el.hidden = false;
      if (k === 'disabled') el.disabled = false;
    };
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,
      get() { return el._innerHTML; },
      set(v) {
        el._innerHTML = String(v ?? '');
        if (el._isShadowMount) stats.shadowInnerHtmlWrites += 1;
        populateFromHtml(el, el._innerHTML);
      },
    });
    el.click = async () => {
      let stopped = false;
      const ev = {
        target: el,
        currentTarget: el,
        preventDefault() {},
        stopPropagation() { stopped = true; },
      };
      let cur = el;
      while (cur && !stopped) {
        ev.currentTarget = cur;
        for (const fn of [...(cur._listeners.get('click') || [])]) {
          await fn(ev);
        }
        cur = cur.parentElement;
      }
    };
    el.dispatch = async (type, extra = {}) => {
      const ev = { target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...extra };
      for (const fn of [...(el._listeners.get(type) || [])]) {
        await fn(ev);
      }
    };
    const origAttachShadow = el.attachShadow.bind(el);
    el.attachShadow = (opts) => {
      const sr = origAttachShadow(opts);
      sr.host = el;
      return sr;
    };
    return el;
  }

  const origCreateEl = doc.createElement.bind(doc);
  doc.createElement = (tag) => enhanceEl(origCreateEl(tag));
  enhanceEl(doc.body);
  enhanceEl(doc.documentElement);
  return { doc, stats };
}

test('集成测试 1：语义画幅解析与声明式属性解析（resolveSlotRatioPreset & parseDeclarativeSlotOptions）', async () => {
  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  const floorMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/floor-card-ui.js')).href);
  const { doc } = createEnhancedDeclarativeDom();

  // 1. 语义画幅映射与 64 倍数对齐
  assert.deepEqual(sharedMod.resolveSlotRatioPreset('landscape'), {
    sizeModeOverride: 'landscape',
    widthOverride: 1216,
    heightOverride: 832,
    aspectCss: '1216 / 832',
    label: '横屏 3:2',
  });
  assert.deepEqual(sharedMod.resolveSlotRatioPreset('16:9'), {
    sizeModeOverride: 'custom',
    widthOverride: 1280,
    heightOverride: 768,
    aspectCss: '1280 / 768',
    label: '宽屏 16:9',
  });
  assert.deepEqual(sharedMod.resolveSlotRatioPreset('portrait'), {
    sizeModeOverride: 'portrait',
    widthOverride: 832,
    heightOverride: 1216,
    aspectCss: '832 / 1216',
    label: '竖屏 2:3',
  });
  assert.deepEqual(sharedMod.resolveSlotRatioPreset('square'), {
    sizeModeOverride: 'square',
    widthOverride: 1024,
    heightOverride: 1024,
    aspectCss: '1 / 1',
    label: '方图 1:1',
  });
  assert.deepEqual(sharedMod.resolveSlotRatioPreset('9:16'), {
    sizeModeOverride: 'custom',
    widthOverride: 768,
    heightOverride: 1280,
    aspectCss: '768 / 1280',
    label: '竖长屏 9:16',
  });
  assert.deepEqual(sharedMod.resolveSlotRatioPreset('1200x800'), {
    sizeModeOverride: 'custom',
    widthOverride: 1216,
    heightOverride: 832,
    aspectCss: '1216 / 832',
    label: '1216×832',
  });

  // 2. 空值 [data-cf-slot] 自动按序生成 slot_auto_1、slot_auto_2
  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const mesEl = doc.createElement('div');
  mesEl.className = 'mes';
  mesEl.setAttribute('mesid', '0');
  const mesTextEl = doc.createElement('div');
  mesTextEl.className = 'mes_text';
  mesEl.appendChild(mesTextEl);
  chatEl.appendChild(mesEl);

  const auto1 = doc.createElement('div');
  auto1.setAttribute('data-cf-slot', '');
  const auto2 = doc.createElement('div');
  auto2.setAttribute('data-cf-slot', '');
  mesTextEl.appendChild(auto1);
  mesTextEl.appendChild(auto2);

  const portals = floorMod.collectDeclarativePortals(mesTextEl);
  assert.equal(portals.length, 2);
  assert.equal(portals[0].options.slotGroupId, 'slot_auto_1');
  assert.equal(portals[1].options.slotGroupId, 'slot_auto_2');

  // 3. data-cf-text-from="closest:.forum-card" 提取局部文本并剔除噪音，且越界选择器被安全拦截
  const forumCard = doc.createElement('div');
  forumCard.className = 'forum-card';
  const pCard = doc.createElement('p');
  pCard.textContent = '霓虹雨夜街角，暖灯橱窗';
  const noiseScript = doc.createElement('script');
  noiseScript.textContent = 'console.log("noise_script")';
  const noiseStyle = doc.createElement('style');
  noiseStyle.textContent = '.x{color:red}';
  const noiseTrig = doc.createElement('button');
  noiseTrig.setAttribute('data-cf-trigger', 'forum_cover');
  noiseTrig.textContent = '忽略按钮文本';
  const noiseHost = doc.createElement('div');
  noiseHost.className = 'cf-illust-host';
  noiseHost.textContent = '忽略宿主文本';
  const slotFromCard = doc.createElement('div');
  slotFromCard.setAttribute('data-cf-slot', 'forum_cover');
  slotFromCard.setAttribute('data-cf-text-from', 'closest:.forum-card');
  forumCard.appendChild(pCard);
  forumCard.appendChild(noiseScript);
  forumCard.appendChild(noiseStyle);
  forumCard.appendChild(noiseTrig);
  forumCard.appendChild(noiseHost);
  forumCard.appendChild(slotFromCard);
  mesTextEl.appendChild(forumCard);

  const parsedCard = sharedMod.parseDeclarativeSlotOptions(slotFromCard, { mesTextEl });
  assert.equal(parsedCard.targetTextOverride, '霓虹雨夜街角，暖灯橱窗');
  assert.ok(!parsedCard.targetTextOverride.includes('noise_script'));
  assert.ok(!parsedCard.targetTextOverride.includes('忽略按钮文本'));
  assert.ok(!parsedCard.targetTextOverride.includes('忽略宿主文本'));

  // 越出 .mes_text 边界拦截（closest:#chat 与外部节点）
  const outsideNode = doc.createElement('div');
  outsideNode.className = 'outside-secret';
  outsideNode.textContent = '绝密外部节点内容';
  doc.body.appendChild(outsideNode);
  const slotEscapeChat = doc.createElement('div');
  slotEscapeChat.setAttribute('data-cf-slot', 'esc1');
  slotEscapeChat.setAttribute('data-cf-text-from', 'closest:#chat');
  mesTextEl.appendChild(slotEscapeChat);
  assert.equal(sharedMod.parseDeclarativeSlotOptions(slotEscapeChat, { mesTextEl }).targetTextOverride, '');

  const slotEscapeOutside = doc.createElement('div');
  slotEscapeOutside.setAttribute('data-cf-slot', 'esc2');
  slotEscapeOutside.setAttribute('data-cf-text-from', '.outside-secret');
  mesTextEl.appendChild(slotEscapeOutside);
  assert.equal(sharedMod.parseDeclarativeSlotOptions(slotEscapeOutside, { mesTextEl }).targetTextOverride, '');

  // 4. 新旧属性默认 placeholderMode 与 uiMode
  assert.equal(parsedCard.placeholderMode, 'auto');
  assert.equal(parsedCard.uiMode, 'compact');
  const legacySlot = doc.createElement('div');
  legacySlot.setAttribute('data-cf-slot-portal', 'legacy_cover');
  const parsedLegacy = sharedMod.parseDeclarativeSlotOptions(legacySlot, { mesTextEl });
  assert.equal(parsedLegacy.placeholderMode, 'none');
  assert.equal(parsedLegacy.uiMode, 'full');
});

test('集成测试 2：四态原地 DOM 挂载、三档皮肤与 [data-cf-trigger] 点击委托闭环', async (t) => {
  const { doc } = createEnhancedDeclarativeDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevFetch = globalThis.fetch;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevLocalStorage = globalThis.localStorage;

  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: (k) => lsStore.delete(k),
  };

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extPanel = doc.createElement('div');
  extPanel.id = 'extensions_settings2';
  doc.body.appendChild(extPanel);

  const curChatId = 'chat_int_dom_states';
  const chatMessages = [
    { is_user: true, mes: '看看论坛封面。', swipe_id: 0 },
    { is_user: false, is_system: false, mes: '雨夜路灯闪烁着微弱的暖光。', swipe_id: 0 },
  ];

  const mesEl = doc.createElement('div');
  mesEl.className = 'mes';
  mesEl.setAttribute('mesid', '1');
  const mesBtns = doc.createElement('div');
  mesBtns.className = 'mes_buttons';
  mesEl.appendChild(mesBtns);
  const mesTextEl = doc.createElement('div');
  mesTextEl.className = 'mes_text';
  mesTextEl.innerHTML = `
    <p>雨夜路灯闪烁着微弱的暖光。</p>
    <div id="slot-compact" data-cf-slot="forum_cover" data-cf-ratio="16:9" data-cf-ui="compact" data-cf-text="咖啡馆外雨夜霓虹" data-cf-demand="电影感暖光" data-cf-scope="female_only"></div>
    <div id="slot-frameless" data-cf-slot="portrait_mini" data-cf-ratio="portrait" data-cf-ui="frameless" data-cf-text="窗边少女侧脸"></div>
    <div id="slot-legacy" data-cf-slot-portal="legacy_box"><img id="legacy-fallback-img" data-cf-portal-fallback src="/fallback.png" /></div>
    <button type="button" id="ext-trigger-btn" data-cf-trigger="forum_cover" data-cf-demand="覆盖强调雨滴反光">冲印配图</button>
  `;
  mesEl.appendChild(mesTextEl);
  chatEl.appendChild(mesEl);

  const eventHandlers = new Map();
  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      name1: '玩家',
      name2: '苏念',
      characters: [{ name: '苏念', description: '女主' }],
      characterId: 0,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'dom-csrf' }),
      saveChat: async () => {},
      extensionSettings: {
        'st-cineframe': {
          autoIllustrate: false,
          allowCardAutoSlots: false,
          showFloatingDock: false,
          engineOverride: 'comfyui',
          pauseMode: 'none',
        },
      },
      eventSource: {
        on(evt, fn) {
          const arr = eventHandlers.get(evt) || [];
          arr.push(fn);
          eventHandlers.set(evt, arr);
        },
      },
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

  let runMode = 'defer_ok'; // 'defer_ok' | 'fail' | 'ok'
  const jobPayloads = [];
  const deferredResolvers = [];
  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({
        ok: true,
        config: {
          activeEngine: 'comfyui',
          nai: { sizeMode: 'auto', width: 832, height: 1216 },
          comfyui: { baseUrl: 'http://127.0.0.1:8188', sizeMode: 'auto', width: 832, height: 1216 },
          llm: { slots: { writer: 'mock', step1: 'mock', step2: 'mock', step3: 'mock' } },
        },
        chains: [{ id: '2.5d串', name: '2.5d串' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const body = JSON.parse(String(init.body || '{}'));
      jobPayloads.push(body);
      const seq = jobPayloads.length;
      if (runMode === 'fail') {
        return new Response(JSON.stringify({ ok: false, error: '上游生图节点超时' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const makeOkRes = () => new Response(JSON.stringify({
        ok: true,
        completed: true,
        jobId: `srv_dom_${seq}`,
        storyboard: { frames: [{ frame_id: 'f1', title: '封面', anchor_quote: '' }] },
        expandedFrames: [{ frame_id: 'f1', base_caption: 'rainy night', char_captions: [], negative_prompt: 'lowres' }],
        images: [{
          id: `img_dom_${seq}`,
          imageId: `img_dom_${seq}`,
          cardSlug: 'sunian_card',
          imageUrl: `/user/images/cineframe/sunian_card/img_dom_${seq}.png`,
          engine: 'comfyui',
          seed: 9000 + seq,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (runMode === 'defer_ok') {
        return new Promise((resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException('已取消', 'AbortError'));
            return;
          }
          const onAbort = () => reject(new DOMException('已取消', 'AbortError'));
          init?.signal?.addEventListener?.('abort', onAbort, { once: true });
          deferredResolvers.push(() => {
            init?.signal?.removeEventListener?.('abort', onAbort);
            resolve(makeOkRes());
          });
        });
      }
      return makeOkRes();
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.SillyTavern = stObj;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: true }),
    location: { origin: 'http://127.0.0.1:8000', href: 'http://127.0.0.1:8000/' },
    SillyTavern: stObj,
  };
  globalThis.window.parent = globalThis.window;
  globalThis.window.top = globalThis.window;

  const bridgeCode = await fsp.readFile(path.resolve(__dirname, '../universal-script/cf-universal-bridge.js'), 'utf8');
  new Function(bridgeCode)();

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  sharedMod.resetRuntimeModeForTests();
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  idxMod.resetRuntimeModeForTests();

  t.after(async () => {
    for (const r of deferredResolvers) {
      try { r(); } catch { /* ignore */ }
    }
    for (const jid of Array.from(idxMod.state.activeJobs.keys())) {
      await idxMod.cancelJobById(jid);
    }
    idxMod.teardownFloatingDock();
    idxMod.state.activeJobs.clear();
    idxMod.state.inlineErrors.clear();
    idxMod.state.autoDrawnKeys.clear();
    idxMod.state.eventsWired = false;
    idxMod.state.initialized = false;
    await new Promise((r) => setTimeout(r, 20));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.Element = prevElProto;
    globalThis.fetch = prevFetch;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.localStorage = prevLocalStorage;
  });

  idxMod.state.activeJobs.clear();
  idxMod.state.inlineErrors.clear();
  idxMod.state.autoDrawnKeys.clear();
  idxMod.state.eventsWired = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap();
  await new Promise((r) => setTimeout(r, 25));

  // 1. empty 状态：新版 [data-cf-slot] 渲染占位卡，旧版 [data-cf-slot-portal] 不渲染占位卡且保留 fallback img
  const compactSlotEl = doc.getElementById('slot-compact');
  const framelessSlotEl = doc.getElementById('slot-frameless');
  const legacySlotEl = doc.getElementById('slot-legacy');
  const emptyHost = compactSlotEl.querySelector('.cf-illust-host[data-cf-kind="portal-state"]');
  assert.ok(emptyHost, '[data-cf-slot] 未出图时必须挂载 portal-state 占位卡');
  assert.equal(emptyHost.dataset.cfState, 'empty');
  assert.equal(emptyHost.dataset.cfUi, 'compact');
  assert.ok(emptyHost.shadowRoot.querySelector('.cf-slot-empty-card[data-cf-act="draw-slot-empty"]'));
  assert.equal(legacySlotEl.querySelector('.cf-illust-host'), null, '旧版 [data-cf-slot-portal] 未出图时不应注入占位卡');
  assert.ok(doc.getElementById('legacy-fallback-img'), '旧版作者 fallback <img> 不得被误删');

  // 2. 点击外部 <button data-cf-trigger="forum_cover"> 触发绘制 -> running (aria-busy="true") -> filled (compact)
  const triggerBtn = doc.getElementById('ext-trigger-btn');
  await triggerBtn.click();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(jobPayloads.length, 1);
  assert.equal(jobPayloads[0].slotGroupId, 'forum_cover');
  assert.equal(jobPayloads[0].targetText, '咖啡馆外雨夜霓虹');
  assert.equal(jobPayloads[0].userDemand, '覆盖强调雨滴反光');
  assert.equal(jobPayloads[0].width, 1280);
  assert.equal(jobPayloads[0].height, 768);
  assert.equal(jobPayloads[0].characterScopeOverride, 'female_only');

  const runningHost = compactSlotEl.querySelector('.cf-illust-host[data-cf-kind="portal-state"]');
  assert.equal(runningHost?.dataset.cfState, 'running');
  assert.equal(runningHost?.shadowRoot?.querySelector('.cf-slot-skel')?.getAttribute('aria-busy'), 'true');

  deferredResolvers.shift()();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(compactSlotEl.getAttribute('data-cf-portal-filled'), '1');
  const filledHost = compactSlotEl.querySelector('.cf-illust-host[data-cf-kind="slot"]');
  assert.ok(filledHost, '成图后必须挂载 slot 宿主');
  assert.equal(filledHost.dataset.cfVariant, 'embedded');
  assert.equal(filledHost.dataset.cfUi, 'compact');

  // 3. 点击空态占位卡绘制 frameless 槽位（先 fail 验 error 卡片 + 重试 -> filled + frameless）
  runMode = 'fail';
  const framelessEmptyBtn = framelessSlotEl
    .querySelector('.cf-illust-host[data-cf-kind="portal-state"]')
    .shadowRoot.querySelector('[data-cf-act="draw-slot-empty"]');
  await framelessEmptyBtn.click();
  await new Promise((r) => setTimeout(r, 40));

  const errHost = framelessSlotEl.querySelector('.cf-illust-host[data-cf-kind="portal-state"]');
  assert.equal(errHost?.dataset.cfState, 'error');
  const errCard = errHost.shadowRoot.querySelector('.cf-slot-err');
  assert.ok(errCard, '报错时必须渲染框内 error 卡片');

  // 验证重试按钮能清空错误并成功成图，应用 data-cf-ui="frameless"
  runMode = 'ok';
  const retryBtn = errHost.shadowRoot.querySelector('[data-cf-act="retry-slot-err"]');
  await retryBtn.click();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(framelessSlotEl.getAttribute('data-cf-portal-filled'), '1');
  const framelessFilledHost = framelessSlotEl.querySelector('.cf-illust-host[data-cf-kind="slot"]');
  assert.equal(framelessFilledHost?.dataset.cfUi, 'frameless');

  // 4. 额外验证错误卡片关闭按钮 [data-cf-act="dismiss-slot-err"] 恢复 empty 态
  runMode = 'fail';
  await idxMod.drawSlot({ mesId: 1, swipeId: 0, slotGroupId: 'legacy_box', text: '旧盒报错测试' });
  await new Promise((r) => setTimeout(r, 30));
  // 新建一个 auto placeholder slot 验证 error -> dismiss
  const errSlotEl = doc.createElement('div');
  errSlotEl.setAttribute('data-cf-slot', 'dismiss_test');
  errSlotEl.setAttribute('data-cf-text', '测试关闭错误');
  mesTextEl.appendChild(errSlotEl);
  await idxMod.drawSlot({ mesId: 1, swipeId: 0, slotGroupId: 'dismiss_test', text: '测试关闭错误' });
  await new Promise((r) => setTimeout(r, 35));
  const dismissErrHost = errSlotEl.querySelector('.cf-illust-host[data-cf-kind="portal-state"]');
  assert.equal(dismissErrHost?.dataset.cfState, 'error');
  await dismissErrHost.shadowRoot.querySelector('[data-cf-act="dismiss-slot-err"]').click();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(errSlotEl.querySelector('.cf-illust-host[data-cf-kind="portal-state"]')?.dataset.cfState, 'empty');
});

test('集成测试 3：最新楼 data-cf-auto 安全自动触发、双事件飞行锁幂等与防炸账单护栏', async (t) => {
  const { doc } = createEnhancedDeclarativeDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevFetch = globalThis.fetch;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevLocalStorage = globalThis.localStorage;

  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: (k) => lsStore.delete(k),
  };

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extPanel = doc.createElement('div');
  extPanel.id = 'extensions_settings2';
  doc.body.appendChild(extPanel);

  const curChatId = 'chat_int_auto_slots';
  const chatMessages = [
    { is_user: true, mes: '进群看看。', swipe_id: 0 },
    { is_user: false, is_system: false, mes: '历史旧楼：她坐在吧台边。', swipe_id: 0 },
    { is_user: false, is_system: false, mes: '最新 AI 楼：三条动态帖子同时刷新。', swipe_id: 0 },
  ];

  // 历史旧楼 mesid=1
  const oldMesEl = doc.createElement('div');
  oldMesEl.className = 'mes';
  oldMesEl.setAttribute('mesid', '1');
  const oldTextEl = doc.createElement('div');
  oldTextEl.className = 'mes_text';
  oldTextEl.innerHTML = `<div data-cf-slot="old_auto" data-cf-auto data-cf-text="旧楼自动槽"></div>`;
  oldMesEl.appendChild(oldTextEl);
  chatEl.appendChild(oldMesEl);

  // 最新 AI 楼 mesid=2 含 3 个 data-cf-auto
  const newMesEl = doc.createElement('div');
  newMesEl.className = 'mes';
  newMesEl.setAttribute('mesid', '2');
  const newTextEl = doc.createElement('div');
  newTextEl.className = 'mes_text';
  newTextEl.innerHTML = `
    <div data-cf-slot="auto_a" data-cf-auto data-cf-text="图A"></div>
    <div data-cf-slot="auto_b" data-cf-auto data-cf-text="图B"></div>
    <div data-cf-slot="auto_c" data-cf-auto data-cf-text="图C"></div>
  `;
  newMesEl.appendChild(newTextEl);
  chatEl.appendChild(newMesEl);

  const eventHandlers = new Map();
  const eventSource = {
    on(evt, fn) {
      const arr = eventHandlers.get(evt) || [];
      arr.push(fn);
      eventHandlers.set(evt, arr);
    },
    emit(evt, ...args) {
      for (const fn of [...(eventHandlers.get(evt) || [])]) fn(...args);
    },
  };

  let mvuRunning = false;
  let mvuStartCount = 0;
  const extSettings = {
    'st-cineframe': {
      autoIllustrate: false,
      allowCardAutoSlots: true,
      showFloatingDock: false,
      engineOverride: 'comfyui',
      pauseMode: 'none',
    },
    mvu_settings: {
      '更新方式': '额外模型解析',
    },
  };
  let naiKeyConfigured = true;
  let comfyBaseUrl = 'http://127.0.0.1:8188';
  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      name1: '玩家',
      name2: '林溪',
      characters: [{ name: '林溪', description: '女主' }],
      characterId: 0,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'auto-csrf' }),
      saveChat: async () => {},
      extensionSettings: extSettings,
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

  const jobCalls = [];
  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({
        ok: true,
        config: {
          activeEngine: 'comfyui',
          nai: { apiKey: naiKeyConfigured ? 'sk-test' : '', sizeMode: 'auto', width: 832, height: 1216 },
          comfyui: { baseUrl: comfyBaseUrl, sizeMode: 'auto', width: 832, height: 1216 },
          llm: { slots: { writer: 'mock', step1: 'mock', step2: 'mock', step3: 'mock' } },
        },
        chains: [{ id: '2.5d串', name: '2.5d串' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const body = JSON.parse(String(init.body || '{}'));
      jobCalls.push(body);
      const seq = jobCalls.length;
      return new Response(JSON.stringify({
        ok: true,
        completed: true,
        jobId: `srv_auto_${seq}`,
        storyboard: { frames: [{ frame_id: 'f1', title: '自动配图', anchor_quote: '' }] },
        expandedFrames: [{ frame_id: 'f1', base_caption: 'auto slot', char_captions: [], negative_prompt: 'lowres' }],
        images: [{
          id: `img_auto_${seq}`,
          imageId: `img_auto_${seq}`,
          cardSlug: 'linxi_card',
          imageUrl: `/user/images/cineframe/linxi_card/img_auto_${seq}.png`,
          engine: 'comfyui',
          seed: 3100 + seq,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.SillyTavern = stObj;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: true }),
    location: { origin: 'http://127.0.0.1:8000', href: 'http://127.0.0.1:8000/' },
    SillyTavern: stObj,
    Mvu: {
      events: {
        VARIABLE_UPDATE_STARTED: 'mvu_started',
        VARIABLE_UPDATE_ENDED: 'mvu_ended',
      },
      isExtraModelAnalysisRunning: () => mvuRunning,
    },
  };
  globalThis.window.parent = globalThis.window;
  globalThis.window.top = globalThis.window;

  const bridgeCode = await fsp.readFile(path.resolve(__dirname, '../universal-script/cf-universal-bridge.js'), 'utf8');
  new Function(bridgeCode)();

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  sharedMod.resetRuntimeModeForTests();
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  idxMod.resetRuntimeModeForTests();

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
    await new Promise((r) => setTimeout(r, 20));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.Element = prevElProto;
    globalThis.fetch = prevFetch;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.localStorage = prevLocalStorage;
  });

  idxMod.state.activeJobs.clear();
  idxMod.state.inlineErrors.clear();
  idxMod.state.autoDrawnKeys.clear();
  idxMod.state.eventsWired = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap();

  // 1. 历史旧楼 mesid=1 绝不自动触发
  await idxMod.maybeAutoDrawEmbeddedSlots(1);
  assert.equal(jobCalls.length, 0, '非最新 AI 楼的 data-cf-auto 绝不得自动触发');

  // 2. allowCardAutoSlots = false 时静默不触发
  extSettings['st-cineframe'].allowCardAutoSlots = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap(); // 重新加载 prefs 缓存
  await idxMod.maybeAutoDrawEmbeddedSlots(2);
  assert.equal(jobCalls.length, 0, 'allowCardAutoSlots=false 时不得自动触发');

  // 3. 未配置生图 Key / ComfyUI baseUrl 时静默不触发不报错
  extSettings['st-cineframe'].allowCardAutoSlots = true;
  comfyBaseUrl = '';
  naiKeyConfigured = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap();
  await idxMod.maybeAutoDrawEmbeddedSlots(2);
  assert.equal(jobCalls.length, 0, '未配置生图 Key/地址时应静默跳过');

  // 4. 恢复生图地址，模拟 MVU 运行中 + MESSAGE_RECEIVED 与 CHARACTER_MESSAGE_RENDERED 毫秒级双连发
  comfyBaseUrl = 'http://127.0.0.1:8188';
  idxMod.state.initialized = false;
  await idxMod.bootstrap();

  mvuRunning = true;
  mvuStartCount += 1;
  const t0 = Date.now();
  eventSource.emit('MESSAGE_RECEIVED', 2);
  eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'normal');

  // 在 160ms 时模拟 MVU 解析完成，随后检验无需额外再等 900ms 观察窗即可秒发请求
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(jobCalls.length, 0, 'MVU 运行期间不得抢跑');
  mvuRunning = false;
  eventSource.emit('mvu_ended');

  await new Promise((r) => setTimeout(r, 180));
  const elapsed = Date.now() - t0;
  assert.equal(jobCalls.length, 2, '双事件连发且含 3 个 data-cf-auto 时，严格仅前 2 个触发且绝不重复');
  assert.deepEqual(jobCalls.map((c) => c.slotGroupId), ['auto_a', 'auto_b']);
  assert.ok(chatMessages[2]?.extra?.cineframe?.__uid, 'MVU settle 后必须固化 __uid，防止 prefix 漂移');
  assert.ok(elapsed < 850, `skipPreMvuWait 应跳过重复 900ms MVU 观察窗（实际 ${elapsed}ms）`);

  // 第 3 个 auto_c 必须保持 empty 点击出图态
  const thirdSlotEl = newTextEl.querySelector('[data-cf-slot="auto_c"]');
  assert.equal(thirdSlotEl.getAttribute('data-cf-portal-filled'), null);
  assert.equal(thirdSlotEl.querySelector('.cf-illust-host[data-cf-kind="portal-state"]')?.dataset.cfState, 'empty');

  // 再次重复触发 CHARACTER_MESSAGE_RENDERED，验证严格幂等
  eventSource.emit('CHARACTER_MESSAGE_RENDERED', 2, 'normal');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(jobCalls.length, 2, '再次触发 RENDERED 不得重复发起请求');
  void mvuStartCount;
});

test('集成测试 4：跨 iframe postMessage 双工安全桥、同源代理与简写 JS API', async (t) => {
  const { doc } = createEnhancedDeclarativeDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevST = globalThis.SillyTavern;
  const prevElProto = globalThis.Element;
  const prevFetch = globalThis.fetch;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevLocalStorage = globalThis.localStorage;

  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: (k) => lsStore.delete(k),
  };

  const chatEl = doc.createElement('div');
  chatEl.id = 'chat';
  doc.body.appendChild(chatEl);
  const extPanel = doc.createElement('div');
  extPanel.id = 'extensions_settings2';
  doc.body.appendChild(extPanel);

  const curChatId = 'chat_int_iframe_bridge';
  const chatMessages = [
    { is_user: true, mes: '打开小手机。', swipe_id: 0 },
    { is_user: false, is_system: false, mes: '第 1 楼故事正文。', swipe_id: 0 },
  ];

  const mesEl1 = doc.createElement('div');
  mesEl1.className = 'mes';
  mesEl1.setAttribute('mesid', '1');
  const mesTextEl1 = doc.createElement('div');
  mesTextEl1.className = 'mes_text';
  mesTextEl1.innerHTML = '<p>第 1 楼故事正文。</p>';

  // 同源 iframe 与 srcdoc iframe 挂载在 #chat .mes[mesid="1"]
  const iframeReceivedMsgs = [];
  const iframeWin = {
    document: { body: {} },
    frames: [],
    postMessage(payload, targetOrigin) {
      iframeReceivedMsgs.push({ payload, targetOrigin });
    },
  };
  const sameOriginIframe = doc.createElement('iframe');
  sameOriginIframe.contentWindow = iframeWin;
  mesTextEl1.appendChild(sameOriginIframe);

  const srcdocReceivedMsgs = [];
  const srcdocWin = {
    frames: [],
    postMessage(payload, targetOrigin) {
      srcdocReceivedMsgs.push({ payload, targetOrigin });
    },
  };
  const srcdocIframe = doc.createElement('iframe');
  srcdocIframe.contentWindow = srcdocWin;
  mesTextEl1.appendChild(srcdocIframe);

  mesEl1.appendChild(mesTextEl1);
  chatEl.appendChild(mesEl1);

  // 非 #chat 伪造源 window
  const forgedWin = {
    postMessage() {},
  };

  const stObj = {
    getContext: () => ({
      chat: chatMessages,
      chatId: curChatId,
      name1: '玩家',
      name2: '小安',
      characters: [{ name: '小安', description: '女主' }],
      characterId: 0,
      getCurrentChatId: () => curChatId,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'bridge-csrf' }),
      saveChat: async () => {},
      extensionSettings: {
        'st-cineframe': {
          autoIllustrate: false,
          allowCardAutoSlots: false,
          showFloatingDock: false,
          engineOverride: 'comfyui',
          pauseMode: 'none',
        },
      },
      eventSource: { on() {} },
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

  const jobPayloads = [];
  const deferredResolvers = [];
  let deferMode = false;
  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr === '/api/plugins/cineframe/bootstrap') {
      return new Response(JSON.stringify({
        ok: true,
        config: {
          activeEngine: 'comfyui',
          nai: { sizeMode: 'auto', width: 832, height: 1216 },
          comfyui: { baseUrl: 'http://127.0.0.1:8188', sizeMode: 'auto', width: 832, height: 1216 },
          llm: { slots: { writer: 'mock', step1: 'mock', step2: 'mock', step3: 'mock' } },
        },
        chains: [{ id: '2.5d串', name: '2.5d串' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr === '/api/plugins/cineframe/jobs/run') {
      const body = JSON.parse(String(init.body || '{}'));
      jobPayloads.push(body);
      const seq = jobPayloads.length;
      const makeRes = () => new Response(JSON.stringify({
        ok: true,
        completed: true,
        jobId: `srv_bridge_${seq}`,
        storyboard: { frames: [{ frame_id: 'f1', title: '跨帧配图', anchor_quote: '' }] },
        expandedFrames: [{ frame_id: 'f1', base_caption: 'rainy window', char_captions: [], negative_prompt: 'lowres' }],
        images: [{
          id: `img_bridge_${seq}`,
          imageId: `img_bridge_${seq}`,
          cardSlug: 'xiaoan_card',
          imageUrl: `/user/images/cineframe/xiaoan_card/img_bridge_${seq}.png`,
          engine: 'comfyui',
          seed: 7100 + seq,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (deferMode) {
        return new Promise((resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException('已取消', 'AbortError'));
            return;
          }
          const onAbort = () => reject(new DOMException('已取消', 'AbortError'));
          init?.signal?.addEventListener?.('abort', onAbort, { once: true });
          deferredResolvers.push(() => {
            init?.signal?.removeEventListener?.('abort', onAbort);
            resolve(makeRes());
          });
        });
      }
      return makeRes();
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const winListeners = new Map();
  globalThis.document = doc;
  globalThis.Element = { prototype: { moveBefore: () => {} } };
  globalThis.SillyTavern = stObj;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.window = {
    __CINEFRAME_SKIP_AUTO_BOOTSTRAP__: true,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: true }),
    location: { origin: 'http://127.0.0.1:8000', href: 'http://127.0.0.1:8000/' },
    SillyTavern: stObj,
    addEventListener(type, fn) {
      const arr = winListeners.get(type) || [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
  };
  globalThis.window.parent = globalThis.window;
  globalThis.window.top = globalThis.window;

  const dispatchWindowMessage = async (eventObj) => {
    for (const fn of [...(winListeners.get('message') || [])]) {
      await fn(eventObj);
    }
  };

  const bridgeCode = await fsp.readFile(path.resolve(__dirname, '../universal-script/cf-universal-bridge.js'), 'utf8');
  new Function(bridgeCode)();

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  sharedMod.resetRuntimeModeForTests();
  const idxMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/index.js')).href);
  idxMod.resetRuntimeModeForTests();

  t.after(async () => {
    for (const r of deferredResolvers) {
      try { r(); } catch { /* ignore */ }
    }
    for (const jid of Array.from(idxMod.state.activeJobs.keys())) {
      await idxMod.cancelJobById(jid);
    }
    idxMod.teardownFloatingDock();
    idxMod.state.activeJobs.clear();
    idxMod.state.inlineErrors.clear();
    idxMod.state.autoDrawnKeys.clear();
    idxMod.state.eventsWired = false;
    idxMod.state.initialized = false;
    await new Promise((r) => setTimeout(r, 20));
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    globalThis.Element = prevElProto;
    globalThis.fetch = prevFetch;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.localStorage = prevLocalStorage;
  });

  idxMod.state.activeJobs.clear();
  idxMod.state.inlineErrors.clear();
  idxMod.state.autoDrawnKeys.clear();
  idxMod.state.eventsWired = false;
  idxMod.state.initialized = false;
  await idxMod.bootstrap();
  await new Promise((r) => setTimeout(r, 25));

  // 1. 简写 JS API: CineFrame.drawSlot('cover', '雨夜橱窗', { ratio: '16:9' }) & getSlotState('cover')
  const quickRes = await globalThis.window.CineFrame.drawSlot('cover', '雨夜橱窗', { ratio: '16:9' });
  assert.equal(quickRes.ok, true);
  assert.equal(jobPayloads[0].slotGroupId, 'cover');
  assert.equal(jobPayloads[0].targetText, '雨夜橱窗');
  assert.equal(jobPayloads[0].width, 1280);
  assert.equal(jobPayloads[0].height, 768);
  const coverState = globalThis.window.CineFrame.getSlotState('cover');
  assert.equal(coverState.ok, true);
  assert.equal(coverState.slotId, 'cover');
  assert.equal(coverState.slotGroupId, 'cover');
  assert.equal(coverState.status, 'filled');
  assert.equal(coverState.hasImage, true);
  assert.match(coverState.imageUrl, /img_bridge_1\.png$/);

  // 2. 非法跨域 origin 与非 #chat 伪造 source 必须 100% 静默拦截
  await dispatchWindowMessage({
    origin: 'https://evil.example',
    source: iframeWin,
    data: { type: 'cineframe:draw-slot', slotId: 'evil_slot', text: '攻击' },
  });
  await dispatchWindowMessage({
    origin: 'http://127.0.0.1:8000',
    source: forgedWin,
    data: { type: 'cineframe:draw-slot', slotId: 'forged_slot', text: '伪造' },
  });
  assert.equal(jobPayloads.length, 1, '跨域或非 #chat 来源请求不得启动任何任务');

  // 3. srcdoc iframe (origin: 'null') 全流程闭环：ping -> draw-slot -> slot-state 推送 -> get-slot -> get-slots -> cancel-slot
  await dispatchWindowMessage({
    origin: 'null',
    source: srcdocWin,
    data: { type: 'cineframe:ping', requestId: 'req_ping' },
  });
  const pong = srcdocReceivedMsgs.find((m) => m.payload?.type === 'cineframe:pong');
  assert.ok(pong);
  assert.equal(pong.targetOrigin, '*');
  assert.equal(pong.payload.mesId, 1);
  assert.equal(pong.payload.swipeId, 0);

  deferMode = true;
  srcdocReceivedMsgs.length = 0;
  const drawMsgPromise = dispatchWindowMessage({
    origin: 'null',
    source: srcdocWin,
    data: { type: 'cineframe:draw-slot', requestId: 'req_draw', slotId: 'phone_card', text: '手机屏幕自拍', ratio: 'portrait' },
  });
  await new Promise((r) => setTimeout(r, 30));
  const runningPush = srcdocReceivedMsgs.find((m) => m.payload?.type === 'cineframe:slot-state' && m.payload?.slotId === 'phone_card');
  assert.ok(runningPush, '启动绘制后必须向所在楼层 iframe 推送 running slot-state');
  assert.equal(runningPush.payload.status, 'running');
  assert.equal(runningPush.payload.slotGroupId, 'phone_card');

  deferredResolvers.shift()();
  await drawMsgPromise;
  await new Promise((r) => setTimeout(r, 20));

  const filledPush = srcdocReceivedMsgs.find((m) => m.payload?.type === 'cineframe:slot-state' && m.payload?.status === 'filled' && m.payload?.slotId === 'phone_card');
  assert.ok(filledPush, '绘制完成后必须主动推送 status="filled" 的 cineframe:slot-state');
  assert.equal(filledPush.payload.slotGroupId, 'phone_card');
  assert.equal(filledPush.payload.hasImage, true);
  const drawResultMsg = srcdocReceivedMsgs.find((m) => m.payload?.type === 'cineframe:draw-slot-result' && m.payload?.requestId === 'req_draw');
  assert.equal(drawResultMsg?.payload?.ok, true);
  assert.equal(drawResultMsg?.payload?.status, 'filled');

  srcdocReceivedMsgs.length = 0;
  await dispatchWindowMessage({
    origin: 'null',
    source: srcdocWin,
    data: { type: 'cineframe:get-slot', requestId: 'req_get1', slotId: 'phone_card' },
  });
  const getSlotReply = srcdocReceivedMsgs.find((m) => m.payload?.requestId === 'req_get1');
  assert.equal(getSlotReply?.payload?.type, 'cineframe:slot-state');
  assert.equal(getSlotReply?.payload?.slotId, 'phone_card');
  assert.equal(getSlotReply?.payload?.slotGroupId, 'phone_card');
  assert.equal(getSlotReply?.payload?.status, 'filled');

  await dispatchWindowMessage({
    origin: 'null',
    source: srcdocWin,
    data: { type: 'cineframe:get-slots', requestId: 'req_all' },
  });
  const getSlotsReply = srcdocReceivedMsgs.find((m) => m.payload?.requestId === 'req_all');
  assert.equal(getSlotsReply?.payload?.type, 'cineframe:slots-snapshot');
  assert.ok(getSlotsReply.payload.slots.some((s) => s.slotId === 'cover' && s.status === 'filled'));
  assert.ok(getSlotsReply.payload.slots.some((s) => s.slotId === 'phone_card' && s.status === 'filled'));

  // cancel-slot 取消进行中任务
  const cancelTargetPromise = dispatchWindowMessage({
    origin: 'http://127.0.0.1:8000',
    source: iframeWin,
    data: { type: 'cineframe:draw-slot', requestId: 'req_cancel_run', slotId: 'cancel_me', text: '待取消图' },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(idxMod.isSlotRunning(1, 0, 'cancel_me'), true);
  await dispatchWindowMessage({
    origin: 'http://127.0.0.1:8000',
    source: iframeWin,
    data: { type: 'cineframe:cancel-slot', requestId: 'req_cancel_act', slotId: 'cancel_me' },
  });
  await cancelTargetPromise;
  assert.equal(idxMod.isSlotRunning(1, 0, 'cancel_me'), false);
  const cancelReply = iframeReceivedMsgs.find((m) => m.payload?.requestId === 'req_cancel_act');
  assert.equal(cancelReply?.payload?.type, 'cineframe:slot-state');
  assert.equal(cancelReply?.payload?.status, 'empty');

  // 4. 同源 iframe 自动获注绑定当楼 mesId 的 contentWindow.CineFrame 代理
  idxMod.injectSameOriginIframeProxies();
  assert.equal(iframeWin.__cfProxyMesBound, 1);
  assert.equal(typeof iframeWin.CineFrame?.drawSlot, 'function');
  assert.equal(typeof iframeWin.CineFrame?.getSlotState, 'function');
  const proxyState = iframeWin.CineFrame.getSlotState('phone_card');
  assert.equal(proxyState.mesId, 1);
  assert.equal(proxyState.slotId, 'phone_card');
  assert.equal(proxyState.status, 'filled');

  deferMode = false;
  const proxyDrawRes = await iframeWin.CineFrame.drawSlot('proxy_slot', '代理直接调用', { ratio: 'square' });
  assert.equal(proxyDrawRes.ok, true);
  assert.equal(iframeWin.CineFrame.getSlotState('proxy_slot').status, 'filled');
});

test('集成测试 5：总控页「角色卡内嵌画框向导」三模式代码生成、开关持久化与酒馆正则幂等写入', async (t) => {
  const { doc } = createEnhancedDeclarativeDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNav = globalThis.navigator;
  const prevST = globalThis.SillyTavern;

  const sharedMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/shared.js')).href);
  const dirMod = await import(pathToFileURL(path.resolve(__dirname, '../client-extension/tabs/tab-director.js')).href);

  const regexList = [];
  let saveSettingsCalls = 0;
  const stObj = {
    getContext: () => ({
      extensionSettings: {
        disabledExtensions: [],
        regex: regexList,
      },
      saveSettingsDebounced: () => { saveSettingsCalls += 1; },
    }),
  };

  globalThis.document = doc;
  globalThis.SillyTavern = stObj;
  globalThis.window = { SillyTavern: stObj };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async () => {} } },
  });

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.SillyTavern = prevST;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
  });

  const prefs = {
    allowCardAutoSlots: true,
    pauseMode: 'none',
    enrichmentLevel: 'cinematic',
    promptFormat: 'mixed',
    characterScope: 'all',
    maxFrames: 1,
  };
  let savePrefsCalls = 0;
  const toasts = [];
  const rootEl = doc.createElement('div');
  doc.body.appendChild(rootEl);

  let tab;
  const uiCtx = {
    getPrefs: () => prefs,
    savePrefs: () => { savePrefsCalls += 1; },
    getServerConfig: () => ({ activeEngine: 'nai', nai: {}, comfyui: {}, llm: { slots: {} } }),
    saveServerConfig: async () => ({ ok: true }),
    getState: () => ({ activeJobs: new Map(), inlineErrors: new Map(), activeWorldbook: null }),
    getActiveEngine: () => 'nai',
    getAllChains: () => [{ id: '2.5d串', name: '2.5d串' }],
    getActiveChain: () => ({ id: '2.5d串', name: '2.5d串' }),
    resolveSlotLabel: () => '默认',
    resolveSizeLabel: () => '自动',
    openDetailsSet: new Set(),
    showToast: (msg, kind) => toasts.push({ msg, kind }),
    announce: () => {},
    render: () => {
      rootEl.innerHTML = tab.render();
      tab.wire(rootEl, {});
    },
    deps: {},
  };

  tab = dirMod.createDirectorTab(uiCtx);
  uiCtx.render();

  // 1. allowCardAutoSlots 开关持久化
  const autoChk = rootEl.querySelector('[data-cf-dir-check="allowCardAutoSlots"]');
  assert.ok(autoChk);
  assert.equal(autoChk.checked, true);
  autoChk.checked = false;
  await autoChk.dispatch('change');
  assert.equal(prefs.allowCardAutoSlots, false);
  assert.equal(savePrefsCalls, 1);

  // 2. HTML 模式默认与切换参数生成代码
  let wizCode = rootEl.querySelector('[data-cf-wiz-code]').textContent;
  assert.equal(wizCode, '<div data-cf-slot="forum_cover" data-cf-ratio="landscape" data-cf-ui="compact"></div>');

  await rootEl.querySelector('[data-cf-wiz-seg="trigger"][data-val="auto"]').click();
  await rootEl.querySelector('[data-cf-wiz-seg="ui"][data-val="frameless"]').click();
  await rootEl.querySelector('[data-cf-wiz-seg="ratio"][data-val="16:9"]').click();
  wizCode = rootEl.querySelector('[data-cf-wiz-code]').textContent;
  assert.equal(wizCode, '<div data-cf-slot="forum_cover" data-cf-auto data-cf-ratio="16:9" data-cf-ui="frameless"></div>');

  // 3. iframe 模式生成对齐协议的代码（filled/hasImage + get-slot + slotId + text）
  await rootEl.querySelector('[data-cf-wiz-seg="mode"][data-val="iframe"]').click();
  wizCode = rootEl.querySelector('[data-cf-wiz-code]').textContent;
  assert.match(wizCode, /type:\s*'cineframe:draw-slot',\s*slotId:\s*SLOT,\s*text:\s*'画面描述',\s*ratio:\s*'16:9'/);
  assert.match(wizCode, /\(d\.status === 'filled' \|\| d\.hasImage\) && d\.imageUrl/);
  assert.match(wizCode, /type:\s*'cineframe:get-slot',\s*slotId:\s*SLOT/);

  // 4. js 模式空 slotId 兜底为 'forum_cover'
  await rootEl.querySelector('[data-cf-wiz-seg="mode"][data-val="js"]').click();
  const slotInput = rootEl.querySelector('[data-cf-wiz-input="slotId"]');
  slotInput.value = '';
  await slotInput.dispatch('input');
  wizCode = rootEl.querySelector('[data-cf-wiz-code]').textContent;
  assert.equal(wizCode, "window.CineFrame?.drawSlot('forum_cover', '画面描述', { ratio: '16:9' });");

  // 5. 一键写入酒馆正则：幂等写入 + 实际正则替换结果可被 parseDeclarativeSlotOptions 解析
  await rootEl.querySelector('[data-cf-wiz-seg="mode"][data-val="html"]').click();
  const slotInput2 = rootEl.querySelector('[data-cf-wiz-input="slotId"]');
  slotInput2.value = 'forum_cover';
  await slotInput2.dispatch('input');
  const prefixInput = rootEl.querySelector('[data-cf-wiz-input="prefix"]');
  prefixInput.value = '插画';
  await prefixInput.dispatch('input');

  const applyBtn = rootEl.querySelector('[data-cf-dir-act="wiz-apply-regex"]');
  await applyBtn.click();
  assert.equal(regexList.length, 1);
  assert.equal(saveSettingsCalls, 1);
  const firstId = regexList[0].id;
  // 幂等二次点击：覆盖更新同一条目而不是重复追加
  await applyBtn.click();
  assert.equal(regexList.length, 1);
  assert.equal(regexList[0].id, firstId);
  assert.equal(saveSettingsCalls, 2);

  // 将 findRegex 字符串解析为 RegExp 并在真实文本上执行替换
  const rawRegexStr = regexList[0].findRegex;
  const lastSlash = rawRegexStr.lastIndexOf('/');
  const re = new RegExp(rawRegexStr.slice(1, lastSlash), rawRegexStr.slice(lastSlash + 1));
  const aiText = '推开木门。[插画：雨夜古刹石阶与微弱灯笼]';
  const replacedHtml = aiText.replace(re, regexList[0].replaceString);
  const hostBox = doc.createElement('div');
  hostBox.className = 'mes_text';
  hostBox.innerHTML = replacedHtml;
  const renderedSlotEl = hostBox.querySelector('[data-cf-slot]');
  assert.ok(renderedSlotEl, '正则替换后必须产出带 data-cf-slot 的元素');
  const parsed = sharedMod.parseDeclarativeSlotOptions(renderedSlotEl, { mesTextEl: hostBox });
  assert.equal(parsed.slotGroupId, 'forum_cover');
  assert.equal(parsed.autoDraw, true);
  assert.equal(parsed.uiMode, 'frameless');
  assert.equal(parsed.ratioPreset?.widthOverride, 1280);
  assert.equal(parsed.ratioPreset?.heightOverride, 768);
  assert.equal(parsed.targetTextOverride, '雨夜古刹石阶与微弱灯笼');
});









