'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const {
  PROMPT_TEMPLATE_VERSION,
  DEFAULT_JAILBREAK_PROMPT,
  DEFAULT_WORLDBOOK_WRITER_PROMPT,
  DEFAULT_STEP1_RECOGNIZE_PROMPT,
  DEFAULT_STEP2_PLAN_PROMPT,
  DEFAULT_STEP3_EXPAND_PROMPT,
} = require('./assets/prompts');
const { BUILTIN_WRITER_KNOWLEDGE_MODULES } = require('./assets/writer-knowledge-book');
const { listChains } = require('./core/dialect-compiler');
const { LLM_PROVIDER_PRESETS, fetchModels, testLlmConnection } = require('./core/llm-gateway');
const { testNaiAndQuerySubscription } = require('./core/engine-nai');
const { inspectComfyServer, loadDefaultComfyWorkflow } = require('./core/engine-comfyui');
const { getVaultStats } = require('./core/vault-matcher');
const { loadAvailablePacks } = require('./core/pack-registry');
const {
  BUILTIN_WRITER_PRESETS,
  parseExternalArtistChain,
  maskConfigSecrets,
  resolveIncomingProxyUrl,
  resolveIncomingProfileCredentials,
  resolveIncomingNaiSecrets,
  redactSecrets,
  collectConfigSecrets,
  deepClone,
} = require('./core/schema-guard');
const {
  eventBus,
  resolveUserDirs,
  loadUserConfig,
  saveUserConfig,
  listCards,
  getCard,
  saveCard,
  deleteCard,
  queryGallery,
  deleteGalleryImage,
  pruneGallery,
  startJob,
  getJob,
  listJobs,
  ackJob,
  serializeJobSummary,
  waitForJob,
  cancelJob,
  buildStagePrompt,
  parseStageOutput,
  ensureWorldbookMigration,
} = require('./core/orchestrator');
const {
  listWorldbooks,
  getWorldbook,
  saveWorldbook,
  deleteWorldbook,
  summarizeWorldbook,
  resolveWorldbooksForCard,
  parseImportedWorldbook,
  getWorldbooksDir,
} = require('./core/worldbook-engine');
const {
  buildWriterPromptPayload,
  parseWriterOutputAndSave,
  runWorldbookWriter,
} = require('./core/worldbook-writer');
const { slugifyCardName } = require('./core/step1-card-recognizer');

let pkg = { version: '0.0.0' };
try {
  pkg = require('./package.json');
} catch {
  pkg = { version: '0.0.0' };
}

const info = {
  id: 'cineframe',
  name: '绘幕 (CineFrame)',
  version: pkg.version,
  description: 'SillyTavern 原生零依赖四步视觉导演与 NAI/ComfyUI 同源生图插件',
};

const MEDIA_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const sseClients = new Set();
let sseBusAttached = false;
let heartbeatTimer = null;

function sanitizeSafeSegment(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean === '.' || clean === '..' || clean.length > 160 || clean.includes('\0') || clean.includes('..') || /[\\/\x00-\x1f]/.test(clean)) {
    return '';
  }
  return clean;
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
    const byteLen = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
    if (byteLen > maxBytes) {
      throw Object.assign(new Error(`请求体超过大小限制 (${maxBytes} bytes)`), {
        statusCode: 413,
        code: 'ERR_PAYLOAD_TOO_LARGE',
      });
    }
    return req.body;
  }
  if (req.readableEnded) {
    return (req.body && typeof req.body === 'object') ? req.body : {};
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (c) => {
      if (settled) return;
      totalBytes += c.length;
      if (totalBytes > maxBytes) {
        settled = true;
        if (typeof req.pause === 'function') req.pause();
        req.res?.setHeader?.('Connection', 'close');
        req.res?.once?.('finish', () => {
          if (!req.destroyed) req.destroy();
        });
        reject(Object.assign(new Error(`请求体超过大小限制 (${maxBytes} bytes)`), {
          statusCode: 413,
          code: 'ERR_PAYLOAD_TOO_LARGE',
        }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) {
        resolve((req.body && typeof req.body === 'object') ? req.body : {});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), {
          statusCode: 400,
          code: 'ERR_INVALID_JSON',
        }));
      }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error('读取请求体失败'), { statusCode: 400 }));
    });
  });
}

function broadcastSse({ event, data, ownerKey = '' }) {
  if (sseClients.size === 0) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    const res = client?.res || client;
    const clientOwner = client?.ownerKey || '';
    if (!res || res.writableEnded || res.destroyed) {
      sseClients.delete(client);
      continue;
    }
    if (ownerKey && clientOwner && clientOwner !== ownerKey) {
      continue;
    }
    try {
      res.write(frame);
      if (typeof res.flush === 'function') res.flush();
    } catch {
      sseClients.delete(client);
    }
  }
}

function ensureSseInfrastructure() {
  if (!sseBusAttached) {
    eventBus.on('sse', broadcastSse);
    sseBusAttached = true;
  }
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(() => {
      if (sseClients.size === 0) return;
      for (const client of sseClients) {
        const res = client?.res || client;
        if (!res || res.writableEnded || res.destroyed) {
          sseClients.delete(client);
          continue;
        }
        try {
          res.write(': ping\n\n');
          if (typeof res.flush === 'function') res.flush();
        } catch {
          sseClients.delete(client);
        }
      }
    }, 20000);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  }
}

function formatChainForClient(c) {
  return {
    id: String(c.id || '').trim(),
    name: String(c.name || c.label || c.id || '').trim(),
    positive_prefix: String(c.positive_prefix ?? ''),
    positive_suffix: String(c.positive_suffix ?? ''),
    negative: String(c.negative ?? ''),
    style_summary: String(c.style_summary || c.notes || '').trim(),
    aliases: Array.isArray(c.aliases) ? c.aliases.map((a) => String(a).trim()).filter(Boolean) : [],
  };
}

async function init(router) {
  ensureSseInfrastructure();

  // 1. Bootstrap 聚合初始化
  router.get('/bootstrap', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      const latestCfg = mig?.updatedConfig ? loadUserConfig(userDirs) : cfg;
      const factoryChains = listChains().map(formatChainForClient);
      const chains = Array.isArray(latestCfg.chains)
        ? latestCfg.chains.map(formatChainForClient)
        : factoryChains;
      const packSummaries = loadAvailablePacks(userDirs.cineframeDir).map((p) => ({
        id: p.id,
        name: p.name,
        card_aliases: p.card_aliases,
      }));
      const gallery = queryGallery(userDirs, { limit: 24, offset: 0 });
      let vaultStats;
      try {
        vaultStats = getVaultStats();
      } catch (vaultErr) {
        vaultStats = { totalCount: 0, error: vaultErr.message };
      }
      res.json({
        ok: true,
        plugin: info,
        serverVersion: pkg.version,
        promptVersion: PROMPT_TEMPLATE_VERSION,
        config: maskConfigSecrets(latestCfg),
        builtinWriterPresets: BUILTIN_WRITER_PRESETS,
        writerKnowledgeModules: BUILTIN_WRITER_KNOWLEDGE_MODULES,
        chains,
        factoryChains,
        defaultPrompts: {
          step1: DEFAULT_STEP1_RECOGNIZE_PROMPT,
          writer: DEFAULT_WORLDBOOK_WRITER_PROMPT,
          step2: DEFAULT_STEP2_PLAN_PROMPT,
          step3: DEFAULT_STEP3_EXPAND_PROMPT,
        },
        defaultJailbreakPrompt: DEFAULT_JAILBREAK_PROMPT,
        defaultComfyWorkflow: loadDefaultComfyWorkflow(),
        activePacks: packSummaries,
        packs: packSummaries,
        llmPresets: LLM_PROVIDER_PRESETS,
        vaultStats,
        worldbooks: listWorldbooks(userDirs),
        cards: listCards(userDirs),
        recentGallery: gallery,
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  // 2. 配置读写 & 多格式画师串解析
  const handleParseChain = async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const result = parseExternalArtistChain(body, body?.fallbackName || '');
      if (!result.ok) {
        return res.status(400).json(result);
      }
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, chains: [] });
    }
  };
  router.post('/chains/parse', handleParseChain);
  router.post('/presets/parse', handleParseChain);

  router.get('/config', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      res.json({ ok: true, config: maskConfigSecrets(cfg) });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  const handleSaveConfig = async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const body = await readJsonBody(req);
      const incoming = body.config || body;
      const saved = await saveUserConfig(userDirs, incoming);
      res.json({ ok: true, config: maskConfigSecrets(saved) });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  };
  router.post('/config', handleSaveConfig);
  router.put('/config', handleSaveConfig);

  // 3. SSE 实时事件流
  router.get('/events', (req, res) => {
    let userDirs;
    try {
      userDirs = resolveUserDirs(req);
    } catch (err) {
      return res.status(err.statusCode || 401).json({ ok: false, error: err.message });
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const client = { res, ownerKey: userDirs.userRoot };
    sseClients.add(client);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
    if (typeof res.flush === 'function') res.flush();

    req.on('close', () => {
      sseClients.delete(client);
    });
  });

  // 4. LLM 拉取模型与连测
  router.post('/llm/models', async (req, res) => {
    let secrets = [];
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      secrets = collectConfigSecrets(cfg);
      const body = await readJsonBody(req);
      let rawProf = body.profile || (body.baseUrl !== undefined || body.protocol !== undefined || body.providerId !== undefined ? body : null)
        || (cfg.llm.profiles || []).find((p) => p.id === (body.profileId || cfg.llm.activeProfileId));
      if (rawProf && !rawProf.id && body.profileId) {
        rawProf = Object.assign({}, rawProf, { id: body.profileId });
      }
      const prof = resolveIncomingProfileCredentials(rawProf, cfg, { allowOmittedSecretInherit: true });
      const result = await fetchModels(prof, cfg.runtime);
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        models: [],
        message: redactSecrets(err.message, secrets),
        code: err.code,
      });
    }
  });

  router.post('/llm/test', async (req, res) => {
    let secrets = [];
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      secrets = collectConfigSecrets(cfg);
      const body = await readJsonBody(req);
      let rawProf = body.profile || (body.baseUrl !== undefined || body.protocol !== undefined || body.providerId !== undefined ? body : null)
        || (cfg.llm.profiles || []).find((p) => p.id === (body.profileId || cfg.llm.activeProfileId));
      if (rawProf && !rawProf.id && body.profileId) {
        rawProf = Object.assign({}, rawProf, { id: body.profileId });
      }
      const prof = resolveIncomingProfileCredentials(rawProf, cfg, { allowOmittedSecretInherit: true });
      const result = await testLlmConnection(prof, cfg.runtime);
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        message: redactSecrets(err.message, secrets),
        code: err.code,
      });
    }
  });

  // 5. NAI 连测与订阅/Anlas 查询
  router.post('/nai/test', async (req, res) => {
    let secrets = [];
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      secrets = collectConfigSecrets(cfg);
      const body = await readJsonBody(req);
      const incNai = (body.nai && typeof body.nai === 'object') ? body.nai : body;
      const resolvedKeys = resolveIncomingNaiSecrets(cfg.nai, incNai, { allowOmittedSecretInherit: true });
      const naiCfg = Object.assign({}, cfg.nai, incNai, resolvedKeys);
      const rawProxy = incNai.proxyUrl !== undefined ? incNai.proxyUrl : body.proxyUrl;
      const resolvedProxy = rawProxy !== undefined
        ? resolveIncomingProxyUrl(cfg.nai?.proxyUrl || cfg.runtime?.proxyUrl || '', rawProxy)
        : (cfg.nai?.proxyUrl || cfg.runtime?.proxyUrl || '');
      naiCfg.proxyUrl = resolvedProxy;
      const runtimeCfg = Object.assign({}, cfg.runtime, { proxyUrl: resolvedProxy });
      const result = await testNaiAndQuerySubscription(naiCfg, runtimeCfg);
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        message: redactSecrets(err.message, secrets),
        code: err.code,
      });
    }
  });

  // 6. ComfyUI 服务探查与工作流扫描
  router.post('/comfy/inspect', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const body = await readJsonBody(req);
      const comfyCfg = cfg.comfyui || cfg.image?.comfyui || {};
      const baseUrl = body.baseUrl || comfyCfg.baseUrl;
      const customWorkflowJson = body.customWorkflowJson !== undefined ? body.customWorkflowJson : (comfyCfg.customWorkflowJson ?? '');
      const result = await inspectComfyServer(baseUrl, customWorkflowJson, cfg.runtime);
      res.json(result);
    } catch (err) {
      res.status(400).json({ ok: false, message: err.message });
    }
  });

  // 7. 绘图世界书引擎 & 独立书写器路由组
  const { inspectWorldbookFile, waitForPendingConfigSave } = require('./core/worldbook-engine');

  router.get('/worldbooks', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      if (mig?.configSavePromise) await mig.configSavePromise;
      await waitForPendingConfigSave(userDirs);
      res.json({ ok: true, worldbooks: listWorldbooks(userDirs) });
    } catch (err) {
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.get('/worldbooks/resolve', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      if (mig?.configSavePromise) await mig.configSavePromise;
      await waitForPendingConfigSave(userDirs);
      const latestCfg = loadUserConfig(userDirs);
      const cardSlug = String(req.query.cardSlug || '').trim();
      const cardName = String(req.query.cardName || '').trim();
      const resolved = resolveWorldbooksForCard({ cardSlug, cardName, cfg: latestCfg, userDirs });
      res.json({
        ok: true,
        primaryBook: resolved.primaryBook,
        globalBooks: resolved.globalBooks,
        matchReason: resolved.matchReason,
        cardWorldbookMap: latestCfg.cardWorldbookMap || {},
        primarySummary: resolved.primaryBook ? summarizeWorldbook(resolved.primaryBook) : null,
        globalSummaries: resolved.globalBooks.map(summarizeWorldbook),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.post('/worldbooks/bind', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      if (mig?.configSavePromise) await mig.configSavePromise;
      await waitForPendingConfigSave(userDirs);
      const latestCfg = loadUserConfig(userDirs);
      const body = await readJsonBody(req);
      const action = String(body.action || 'bind').trim().toLowerCase();
      const rawSlug = String(body.cardSlug || body.cardName || '').trim();
      const cardSlug = rawSlug ? slugifyCardName(rawSlug) : '';
      const bookId = sanitizeSafeSegment(body.bookId);

      let updatedBook = null;
      let savedCfg = latestCfg;

      if (action === 'toggle_global') {
        if (!bookId) return res.status(400).json({ ok: false, error: '缺少 bookId' });
        const book = getWorldbook(userDirs, bookId);
        if (!book) return res.status(404).json({ ok: false, error: '绘图世界书不存在' });
        const nextBook = deepClone(book);
        nextBook.isGlobal = body.isGlobal !== undefined ? Boolean(body.isGlobal) : !nextBook.isGlobal;
        updatedBook = await saveWorldbook(userDirs, nextBook);
      } else if (action === 'unbind') {
        if (!cardSlug) return res.status(400).json({ ok: false, error: '缺少 cardSlug' });
        const prevMap = latestCfg.cardWorldbookMap || {};
        const prevBookId = prevMap[cardSlug] || prevMap[rawSlug] || bookId;
        if (prevBookId && prevBookId !== '__none__') {
          const prevBook = getWorldbook(userDirs, prevBookId);
          if (prevBook && Array.isArray(prevBook.boundCards)) {
            const cleaned = prevBook.boundCards.filter((c) => c !== cardSlug && c !== rawSlug);
            if (cleaned.length !== prevBook.boundCards.length) {
              prevBook.boundCards = cleaned;
              updatedBook = await saveWorldbook(userDirs, prevBook);
            }
          }
        }
        savedCfg = await saveUserConfig(userDirs, (currCfg) => {
          const nextMap = Object.assign({}, currCfg.cardWorldbookMap || {});
          nextMap[cardSlug] = '__none__';
          if (rawSlug && rawSlug !== cardSlug) delete nextMap[rawSlug];
          return { cardWorldbookMap: nextMap };
        });
      } else {
        if (!cardSlug) return res.status(400).json({ ok: false, error: '缺少 cardSlug' });
        if (!bookId) return res.status(400).json({ ok: false, error: '缺少 bookId' });
        const book = getWorldbook(userDirs, bookId);
        if (!book) return res.status(404).json({ ok: false, error: '绘图世界书不存在' });
        // 清理其他世界书 boundCards 中的同卡残余绑定，确保单卡仅指向最新主书
        for (const summary of listWorldbooks(userDirs)) {
          if (summary.id === book.id) continue;
          const other = getWorldbook(userDirs, summary.id);
          if (other && Array.isArray(other.boundCards) && other.boundCards.includes(cardSlug)) {
            other.boundCards = other.boundCards.filter((c) => c !== cardSlug);
            await saveWorldbook(userDirs, other);
          }
        }
        const nextBook = deepClone(book);
        if (!Array.isArray(nextBook.boundCards)) nextBook.boundCards = [];
        if (!nextBook.boundCards.includes(cardSlug)) {
          nextBook.boundCards.push(cardSlug);
        }
        updatedBook = await saveWorldbook(userDirs, nextBook);
        savedCfg = await saveUserConfig(userDirs, (currCfg) => {
          const nextMap = Object.assign({}, currCfg.cardWorldbookMap || {}, { [cardSlug]: book.id });
          return { cardWorldbookMap: nextMap };
        });
      }

      res.json({
        ok: true,
        action,
        cardSlug,
        bookId: updatedBook?.id || bookId,
        worldbook: updatedBook,
        worldbooks: listWorldbooks(userDirs),
        config: maskConfigSecrets(savedCfg),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  router.post('/worldbooks/import', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      if (mig?.configSavePromise) await mig.configSavePromise;
      await waitForPendingConfigSave(userDirs);
      const latestCfg = loadUserConfig(userDirs);
      const body = await readJsonBody(req, 8 * 1024 * 1024);

      const rawData = body.rawData !== undefined ? body.rawData : (body.data !== undefined ? body.data : body);
      const bindCardSlug = body.bindCardSlug ? slugifyCardName(body.bindCardSlug) : '';
      const bindCardName = String(body.bindCardName || '').trim();
      const targetBookId = sanitizeSafeSegment(body.targetBookId);
      const mergeMode = String(body.mergeMode || (targetBookId ? 'append' : 'create')).trim().toLowerCase();

      const parsed = parseImportedWorldbook(rawData, {
        name: body.name,
        bindCardSlug,
        bindCardName,
      });

      let bookToSave = parsed.book;
      let saveOpts = {};
      if (mergeMode === 'create') {
        saveOpts = { createOnly: true, autoRenameOnConflict: true };
      } else if (targetBookId) {
        const existing = getWorldbook(userDirs, targetBookId);
        if (!existing) {
          return res.status(404).json({ ok: false, error: '目标绘图世界书不存在' });
        }
        if (mergeMode === 'overwrite') {
          const preservedBoundCards = Array.isArray(existing.boundCards) ? [...existing.boundCards] : [];
          if (bindCardSlug && !preservedBoundCards.includes(bindCardSlug)) {
            preservedBoundCards.push(bindCardSlug);
          }
          const replaced = deepClone(parsed.book);
          replaced.id = existing.id;
          replaced.boundCards = preservedBoundCards;
          replaced.createdAt = existing.createdAt;
          bookToSave = replaced;
          saveOpts = { overwrite: true };
        } else {
          const merged = deepClone(existing);
          if (mergeMode === 'replace') {
            const lockedEntries = (merged.entries || []).filter((e) => e && e.locked);
            const lockedIds = new Set(lockedEntries.map((e) => e.id));
            const lockedKindTitles = new Set(
              lockedEntries.map((e) => `${e.kind}:${String(e.title || '').trim().toLowerCase()}`),
            );
            const incomingUnlocked = (parsed.book.entries || []).filter((e) => (
              e
              && !lockedIds.has(e.id)
              && !lockedKindTitles.has(`${e.kind}:${String(e.title || '').trim().toLowerCase()}`)
            ));
            merged.entries = [...deepClone(lockedEntries), ...incomingUnlocked];
          } else if (mergeMode === 'append') {
            const existingIdxById = new Map();
            merged.entries.forEach((e, idx) => {
              if (e?.id) existingIdxById.set(e.id, idx);
            });
            for (const ent of parsed.book.entries) {
              const copy = deepClone(ent);
              const existingIdx = copy.id ? existingIdxById.get(copy.id) : undefined;
              if (existingIdx !== undefined) {
                const exEnt = merged.entries[existingIdx];
                if (!exEnt?.locked) {
                  merged.entries[existingIdx] = Object.assign({}, copy, { id: exEnt.id });
                }
              } else {
                if (copy.id) existingIdxById.set(copy.id, merged.entries.length);
                merged.entries.push(copy);
              }
            }
          } else {
            const nextEntries = deepClone(merged.entries);
            for (const ent of parsed.book.entries) {
              const idx = nextEntries.findIndex((ex) => (
                ex.id === ent.id
                || (ex.kind === ent.kind && String(ex.title || '').trim().toLowerCase() === String(ent.title || '').trim().toLowerCase())
              ));
              if (idx === -1) {
                nextEntries.push(deepClone(ent));
              } else if (!nextEntries[idx].locked && nextEntries[idx].source !== 'manual') {
                nextEntries[idx] = Object.assign({}, deepClone(ent), { id: nextEntries[idx].id });
              }
            }
            merged.entries = nextEntries;
          }
          if (existing.playerEntry?.locked === true) {
            merged.playerEntry = deepClone(existing.playerEntry);
          }
          if (bindCardSlug && !merged.boundCards.includes(bindCardSlug)) {
            merged.boundCards.push(bindCardSlug);
          }
          bookToSave = merged;
        }
      } else if (mergeMode === 'append' || mergeMode === 'overwrite') {
        return res.status(400).json({
          ok: false,
          error: mergeMode === 'overwrite' ? '覆盖模式需要指定 targetBookId' : '追加模式需要指定 targetBookId',
        });
      } else {
        saveOpts = { createOnly: true, autoRenameOnConflict: true };
      }

      const savedBook = await saveWorldbook(userDirs, bookToSave, saveOpts);
      let savedCfg = latestCfg;
      if (bindCardSlug) {
        savedCfg = await saveUserConfig(userDirs, (currCfg) => ({
          cardWorldbookMap: Object.assign({}, currCfg.cardWorldbookMap || {}, { [bindCardSlug]: savedBook.id }),
        }));
      }

      res.json({
        ok: true,
        sourceType: parsed.sourceType,
        importedCount: parsed.book.entries.length,
        worldbook: savedBook,
        worldbooks: listWorldbooks(userDirs),
        config: maskConfigSecrets(savedCfg),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  router.post('/worldbooks/writer/build-prompt', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      if (mig?.configSavePromise) await mig.configSavePromise;
      await waitForPendingConfigSave(userDirs);
      const latestCfg = loadUserConfig(userDirs);
      const body = await readJsonBody(req);
      const result = buildWriterPromptPayload(body, latestCfg, userDirs);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  router.post('/worldbooks/writer/parse-output', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      if (mig?.configSavePromise) await mig.configSavePromise;
      await waitForPendingConfigSave(userDirs);
      const latestCfg = loadUserConfig(userDirs);
      const body = await readJsonBody(req);
      const result = await parseWriterOutputAndSave({
        ...body,
        userDirs,
        cfg: latestCfg,
      });
      res.json({
        ...result,
        worldbooks: listWorldbooks(userDirs),
        config: maskConfigSecrets(loadUserConfig(userDirs)),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  router.post('/worldbooks/writer/run', async (req, res) => {
    let secrets = [];
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort(new Error('客户端已中止请求'));
    };
    res.on('close', onClose);
    try {
      const userDirs = resolveUserDirs(req);
      const cfg = loadUserConfig(userDirs);
      const mig = ensureWorldbookMigration(userDirs, cfg);
      if (mig?.configSavePromise) await mig.configSavePromise;
      await waitForPendingConfigSave(userDirs);
      const latestCfg = loadUserConfig(userDirs);
      secrets = collectConfigSecrets(latestCfg);
      const body = await readJsonBody(req);
      const result = await runWorldbookWriter({ ...body, signal: ac.signal }, userDirs, latestCfg);
      res.json({
        ...result,
        worldbooks: listWorldbooks(userDirs),
        config: maskConfigSecrets(loadUserConfig(userDirs)),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        error: redactSecrets(err.message, secrets),
        code: err.code || undefined,
      });
    } finally {
      res.off('close', onClose);
    }
  });

  router.get('/worldbooks/:bookId', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const bookId = sanitizeSafeSegment(req.params.bookId);
      if (!bookId) return res.status(400).json({ ok: false, error: '非法 bookId' });
      const inspected = inspectWorldbookFile(userDirs, bookId);
      if (inspected.corrupt) {
        return res.status(422).json({
          ok: false,
          error: `绘图世界书文件已损坏（${inspected.error}），已自动备份`,
          code: 'ERR_WORLDBOOK_CORRUPT',
          backupPath: inspected.backupPath || undefined,
        });
      }
      if (!inspected.book) return res.status(404).json({ ok: false, error: '绘图世界书不存在' });
      res.json({ ok: true, worldbook: inspected.book });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  router.post('/worldbooks', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const body = await readJsonBody(req);
      const incoming = body.worldbook || body;
      const isCreateIntent = !String(incoming?.id || '').trim() || body.createOnly === true;
      const saveOpts = isCreateIntent
        ? {
          createOnly: true,
          autoRenameOnConflict: body.autoRenameOnConflict !== undefined ? Boolean(body.autoRenameOnConflict) : true,
        }
        : {};
      const saved = await saveWorldbook(userDirs, incoming, saveOpts);
      const bindSlug = body.bindCardSlug
        ? slugifyCardName(body.bindCardSlug)
        : (Array.isArray(saved.boundCards) && saved.boundCards[0] ? slugifyCardName(saved.boundCards[0]) : '');
      let savedCfg = loadUserConfig(userDirs);
      if (bindSlug) {
        savedCfg = await saveUserConfig(userDirs, (currCfg) => ({
          cardWorldbookMap: Object.assign({}, currCfg.cardWorldbookMap || {}, { [bindSlug]: saved.id }),
        }));
      }
      res.json({
        ok: true,
        worldbook: saved,
        summary: summarizeWorldbook(saved),
        worldbooks: listWorldbooks(userDirs),
        config: maskConfigSecrets(savedCfg),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  router.put('/worldbooks/:bookId', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const bookId = sanitizeSafeSegment(req.params.bookId);
      if (!bookId) return res.status(400).json({ ok: false, error: '非法 bookId' });
      const body = await readJsonBody(req);
      const incoming = Object.assign({}, body.worldbook || body, { id: bookId });
      const expectedUpdatedAt = body.expectedUpdatedAt !== undefined
        ? String(body.expectedUpdatedAt || '').trim()
        : undefined;
      const saved = await saveWorldbook(userDirs, incoming, { expectedUpdatedAt });
      res.json({
        ok: true,
        worldbook: saved,
        summary: summarizeWorldbook(saved),
        worldbooks: listWorldbooks(userDirs),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  router.delete('/worldbooks/:bookId', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const bookId = sanitizeSafeSegment(req.params.bookId);
      if (!bookId) return res.status(400).json({ ok: false, error: '非法 bookId' });
      const deleted = await deleteWorldbook(userDirs, bookId);
      const cfg = loadUserConfig(userDirs);
      const nextMap = Object.assign({}, cfg.cardWorldbookMap || {});
      let mapChanged = false;
      for (const [k, v] of Object.entries(nextMap)) {
        if (v === bookId) {
          delete nextMap[k];
          mapChanged = true;
        }
      }
      const savedCfg = mapChanged ? await saveUserConfig(userDirs, { cardWorldbookMap: nextMap }) : cfg;
      res.json({
        ok: true,
        deleted,
        worldbooks: listWorldbooks(userDirs),
        config: maskConfigSecrets(savedCfg),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // 7B. 角色档案管理（向后兼容桥接）
  router.get('/cards', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      res.json({ ok: true, cards: listCards(userDirs) });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.get('/cards/:cardSlug', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const slug = sanitizeSafeSegment(req.params.cardSlug);
      if (!slug) return res.status(400).json({ ok: false, error: '非法 cardSlug' });
      const card = getCard(userDirs, slug);
      if (!card) return res.status(404).json({ ok: false, error: '角色档案不存在' });
      res.json({ ok: true, card });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.put('/cards/:cardSlug', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const slug = sanitizeSafeSegment(req.params.cardSlug);
      if (!slug) return res.status(400).json({ ok: false, error: '非法 cardSlug' });
      const body = await readJsonBody(req);
      const saved = await saveCard(userDirs, slug, body.card || body);
      res.json({ ok: true, card: saved });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.delete('/cards/:cardSlug', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const slug = sanitizeSafeSegment(req.params.cardSlug);
      if (!slug) return res.status(400).json({ ok: false, error: '非法 cardSlug' });
      const deleted = await deleteCard(userDirs, slug);
      res.json({ ok: true, deleted });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  // 8. 任务编排、查询与取消
  router.post('/jobs/run', async (req, res) => {
    let secrets = [];
    try {
      const userDirs = resolveUserDirs(req);
      secrets = collectConfigSecrets(loadUserConfig(userDirs));
      const body = await readJsonBody(req);
      const job = startJob(body, userDirs);
      const effStartStep = Math.max(1, Math.min(4, Number(body.startStep) || 1));
      const shouldWait = (effStartStep === 1 && Number(body.stopAfterStep) === 1) || body.wait === true || body.wait === 'true';
      if (shouldWait) {
        const doneJob = await waitForJob(job.id);
        if (!doneJob) {
          return res.status(404).json({ ok: false, error: '任务已过期或不存在', jobId: job.id });
        }
        const doneSummary = serializeJobSummary(doneJob);
        if (doneJob.status === 'failed') {
          return res.status(400).json({
            ok: false,
            error: doneJob.error || '任务执行失败',
            code: doneJob.errorCode || 'JOB_ERROR',
            jobId: doneJob.id,
            job: doneSummary,
            images: Array.isArray(doneJob.images) ? doneJob.images : [],
          });
        }
        return res.json({
          ok: true,
          jobId: doneJob.id,
          job: doneSummary,
          status: doneJob.status,
          completed: doneJob.status === 'completed',
          skipped: Boolean(doneJob.skipped),
          reason: doneJob.reason || '',
          cardProfile: doneJob.cardProfile || null,
          activeWorldbookSummary: doneJob.activeWorldbookSummary || null,
          storyboard: doneJob.storyboard || null,
          expandedFrames: doneJob.expandedFrames || null,
          images: doneJob.images || [],
        });
      }
      res.json({ ok: true, jobId: job.id, job: serializeJobSummary(job) });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: redactSecrets(err.message, secrets) });
    }
  });

  router.get('/jobs', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const chatId = String(req.query?.chatId || '').trim();
      const status = String(req.query?.status || '').trim();
      const unackedOnly = req.query?.unacked === '1' || req.query?.unacked === 'true';
      const targetUidsRaw = String(req.query?.targetUids || '').trim();
      const targetUids = targetUidsRaw
        ? targetUidsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const limit = Number(req.query?.limit) || 60;
      const jobs = listJobs({
        ownerKey: userDirs.userRoot,
        chatId,
        status,
        unackedOnly,
        targetUids,
        limit,
      });
      res.json({ ok: true, jobs });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.get('/jobs/:jobId', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const job = getJob(req.params.jobId, userDirs.userRoot);
      if (!job) return res.status(404).json({ ok: false, error: '任务不存在或已过期' });
      res.json({ ok: true, job: serializeJobSummary(job) });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.post('/jobs/:jobId/ack', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const job = ackJob(req.params.jobId, userDirs.userRoot);
      if (!job) return res.status(404).json({ ok: false, error: '任务不存在或已过期' });
      res.json({ ok: true, jobId: req.params.jobId, job });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.post('/jobs/:jobId/cancel', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const ok = cancelJob(req.params.jobId, userDirs.userRoot);
      if (!ok) return res.status(404).json({ ok: false, error: '任务不存在' });
      res.json({ ok: true, jobId: req.params.jobId });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  // 9. tavern_host 分步协同 & 沙盒 Prompt 预览
  router.post('/stages/build-prompt', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const body = await readJsonBody(req);
      const stage = body.stage ?? body.step;
      const result = buildStagePrompt({
        step: stage,
        payload: body,
        userDirs,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post('/stages/parse-output', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const body = await readJsonBody(req);
      const stage = body.stage ?? body.step;
      const parsed = await parseStageOutput({
        step: stage,
        rawOutput: body.rawOutput,
        payload: body,
        userDirs,
      });
      res.json({ ok: true, ...parsed });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // 10. 画廊检索、删除与清理
  router.get('/gallery', (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const result = queryGallery(userDirs, {
        cardSlug: req.query.cardSlug || '',
        rating: req.query.rating || '',
        limit: req.query.limit,
        offset: req.query.offset,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.get('/gallery/file/:cardSlug/:imageId', async (req, res) => {
    let userDirs;
    try {
      userDirs = resolveUserDirs(req);
    } catch (err) {
      return res.status(err.statusCode || 401).send(err.message);
    }
    const slug = sanitizeSafeSegment(req.params.cardSlug);
    const imageId = sanitizeSafeSegment(req.params.imageId);
    if (!slug || !imageId) return res.status(400).send('Bad Request');

    const baseDir = path.resolve(userDirs.imagesBaseDir, slug);
    const hasImgExt = /\.(?:png|jpe?g|webp|gif)$/i.test(imageId);
    const candidates = hasImgExt
      ? [imageId]
      : [`${imageId}.png`, `${imageId}.jpg`, `${imageId}.jpeg`, `${imageId}.webp`, `${imageId}.gif`];

    for (const fileName of candidates) {
      const targetPath = path.resolve(baseDir, fileName);
      if (!targetPath.startsWith(`${baseDir}${path.sep}`)) {
        return res.status(403).send('Forbidden');
      }
      try {
        const stat = await fsp.stat(targetPath);
        if (!stat.isFile()) continue;
        const ext = path.extname(fileName).toLowerCase();
        res.setHeader('Content-Type', MEDIA_MIME[ext] || 'application/octet-stream');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        const buf = await fsp.readFile(targetPath);
        return res.send(buf);
      } catch {
        // try next extension
      }
    }
    return res.status(404).send('Not Found');
  });

  router.delete('/gallery/:cardSlug/:imageId', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const slug = sanitizeSafeSegment(req.params.cardSlug);
      const imageId = sanitizeSafeSegment(req.params.imageId);
      if (!slug || !imageId) return res.status(400).json({ ok: false, error: '非法参数' });
      const deleted = await deleteGalleryImage(userDirs, slug, imageId);
      res.json({ ok: true, deleted });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  router.post('/gallery/prune', async (req, res) => {
    try {
      const userDirs = resolveUserDirs(req);
      const body = await readJsonBody(req);
      const result = await pruneGallery(userDirs, body);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message, code: err.code });
    }
  });

  // 11. 媒体安全兜底直出
  router.get('/media/:cardSlug/:fileName', async (req, res) => {
    let userDirs;
    try {
      userDirs = resolveUserDirs(req);
    } catch (err) {
      return res.status(err.statusCode || 401).send(err.message);
    }
    const slug = sanitizeSafeSegment(req.params.cardSlug);
    const fileName = sanitizeSafeSegment(req.params.fileName);
    if (!slug || !fileName) return res.status(400).send('Bad Request');

    const baseDir = path.resolve(userDirs.imagesBaseDir, slug);
    const targetPath = path.resolve(baseDir, fileName);
    if (!targetPath.startsWith(`${baseDir}${path.sep}`)) {
      return res.status(403).send('Forbidden');
    }

    try {
      const stat = await fsp.stat(targetPath);
      if (!stat.isFile()) return res.status(404).send('Not Found');
      const ext = path.extname(fileName).toLowerCase();
      res.setHeader('Content-Type', MEDIA_MIME[ext] || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const buf = await fsp.readFile(targetPath);
      res.send(buf);
    } catch {
      res.status(404).send('Not Found');
    }
  });

  // 12. 通用酒馆助手桥接脚本分发
  router.get('/universal-script', (req, res) => {
    const assetScriptPath = path.resolve(__dirname, 'assets', 'cf-universal-bridge.js');
    const fallbackScriptPath = path.resolve(__dirname, '..', 'universal-script', 'cf-universal-bridge.js');
    const scriptPath = fs.existsSync(assetScriptPath) ? assetScriptPath : fallbackScriptPath;
    const exists = fs.existsSync(scriptPath);
    const code = exists ? fs.readFileSync(scriptPath, 'utf8') : '';
    res.json({
      ok: true,
      exists,
      script: {
        id: 'cineframe_universal_bridge',
        name: '绘幕·全向底座 (CineFrame Bridge)',
        type: 'script',
        enabled: true,
        info: '绘幕 (CineFrame) 全向底座脚本：零延迟提取前序 MVU 状态与本楼净水正文，支持任意角色卡自动认卡与 /cf-draw、/cf-wb、/cf-card、/cf-open 斜杠命令。',
        content: code,
        button: { enabled: false, buttons: [] },
        data: {},
        export_with: { data: false, button: false },
      },
    });
  });
}

async function exit() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const client of sseClients) {
    const res = client?.res || client;
    try {
      res?.end();
    } catch {
      // ignore
    }
  }
  sseClients.clear();
}

module.exports = {
  info,
  init,
  exit,
};
