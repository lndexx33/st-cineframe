'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { requestWithOptionalProxy } = require('./http-client');
const { parseApiKeyPool } = require('./llm-gateway');
const { redactSecrets } = require('./schema-guard');

const naiPoolCursorMap = new Map();

function inspectImageBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (buf.length < 8) return null;

  // PNG
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : 0;
    const height = buf.length >= 24 ? buf.readUInt32BE(20) : 0;
    return { ext: 'png', mime: 'image/png', width, height };
  }

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width = 0;
    let height = 0;
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        i += 2;
        continue;
      }
      if (i + 4 > buf.length) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && i + 9 < buf.length) {
        height = buf.readUInt16BE(i + 5);
        width = buf.readUInt16BE(i + 7);
        break;
      }
      if (segLen < 2) break;
      i += 2 + segLen;
    }
    return { ext: 'jpg', mime: 'image/jpeg', width, height };
  }

  // WEBP
  if (buf.length >= 16 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    let width = 0;
    let height = 0;
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    } else if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    }
    return { ext: 'webp', mime: 'image/webp', width, height };
  }

  // GIF
  if (buf.length >= 10) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return {
        ext: 'gif',
        mime: 'image/gif',
        width: buf.readUInt16LE(6),
        height: buf.readUInt16LE(8),
      };
    }
  }

  return null;
}

function readZip64ExtraField(buf, extraStart, extraLen, needUncomp, needComp, needLocalOff) {
  let p = extraStart;
  const end = Math.min(buf.length, extraStart + extraLen);
  while (p + 4 <= end) {
    const headerId = buf.readUInt16LE(p);
    const dataSize = buf.readUInt16LE(p + 2);
    p += 4;
    if (headerId === 0x0001 && p + dataSize <= end) {
      let cursor = p;
      const out = {};
      if (needUncomp && cursor + 8 <= p + dataSize) {
        out.uncompSize = Number(buf.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (needComp && cursor + 8 <= p + dataSize) {
        out.compSize = Number(buf.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (needLocalOff && cursor + 8 <= p + dataSize) {
        out.localOff = Number(buf.readBigUInt64LE(cursor));
        cursor += 8;
      }
      return out;
    }
    p += dataSize;
  }
  return null;
}

function findNextZipSignatureOffset(buf, start, stopAtAnyBoundary) {
  for (let i = Math.max(0, start); i + 4 <= buf.length; i += 1) {
    if (buf[i] !== 0x50 || buf[i + 1] !== 0x4b) continue;
    const b2 = buf[i + 2];
    const b3 = buf[i + 3];
    if (b2 === 0x03 && b3 === 0x04) return i;
    if (b2 === 0x01 && b3 === 0x02) return stopAtAnyBoundary ? i : -1;
    if (b2 === 0x05 && b3 === 0x06) return stopAtAnyBoundary ? i : -1;
    if (stopAtAnyBoundary && ((b2 === 0x07 && b3 === 0x08) || (b2 === 0x06 && b3 === 0x06))) {
      return i;
    }
  }
  return -1;
}

function collectZipImageCandidates(zipBuf) {
  const minOff = Math.max(0, zipBuf.length - 65557);
  let eocdOff = -1;
  for (let i = zipBuf.length - 22; i >= minOff; i -= 1) {
    if (zipBuf[i] === 0x50 && zipBuf[i + 1] === 0x4b && zipBuf[i + 2] === 0x05 && zipBuf[i + 3] === 0x06) {
      eocdOff = i;
      break;
    }
  }

  const candidates = [];
  if (eocdOff !== -1) {
    const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
    let cdOff = zipBuf.readUInt32LE(eocdOff + 16);
    if (totalEntries !== 0xffff && cdOff !== 0xffffffff) {
      for (let idx = 0; idx < totalEntries && cdOff + 46 <= zipBuf.length; idx += 1) {
        if (zipBuf.readUInt32LE(cdOff) !== 0x02014b50) break;
        const method = zipBuf.readUInt16LE(cdOff + 10);
        let compSize = zipBuf.readUInt32LE(cdOff + 20);
        const uncompSize = zipBuf.readUInt32LE(cdOff + 24);
        const nameLen = zipBuf.readUInt16LE(cdOff + 28);
        const extraLen = zipBuf.readUInt16LE(cdOff + 30);
        const commentLen = zipBuf.readUInt16LE(cdOff + 32);
        let localOff = zipBuf.readUInt32LE(cdOff + 42);
        if (cdOff + 46 + nameLen > zipBuf.length) break;
        const name = zipBuf.subarray(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
        if ((compSize === 0xffffffff || localOff === 0xffffffff) && extraLen > 0) {
          const z64 = readZip64ExtraField(
            zipBuf,
            cdOff + 46 + nameLen,
            extraLen,
            uncompSize === 0xffffffff,
            compSize === 0xffffffff,
            localOff === 0xffffffff,
          );
          if (z64) {
            if (Number.isFinite(z64.compSize)) compSize = z64.compSize;
            if (Number.isFinite(z64.localOff)) localOff = z64.localOff;
          }
        }
        cdOff += 46 + nameLen + extraLen + commentLen;

        if (/\.(png|jpe?g|webp)$/i.test(name) && localOff !== 0xffffffff && localOff + 30 <= zipBuf.length) {
          if (zipBuf.readUInt32LE(localOff) === 0x04034b50) {
            const lNameLen = zipBuf.readUInt16LE(localOff + 26);
            const lExtraLen = zipBuf.readUInt16LE(localOff + 28);
            const dataStart = localOff + 30 + lNameLen + lExtraLen;
            const dataEnd = dataStart + compSize;
            if (compSize > 0 && compSize !== 0xffffffff && dataEnd <= zipBuf.length) {
              candidates.push({ name, method, slice: zipBuf.subarray(dataStart, dataEnd) });
            }
          }
        }
      }
    }
  }

  // 兜底直接扫描 Local File Header（兼容 Bit 3 compSize=0 与 ZIP64 0xFFFFFFFF）
  if (candidates.length === 0) {
    let off = 0;
    while (off + 30 <= zipBuf.length && zipBuf.readUInt32LE(off) === 0x04034b50) {
      const flags = zipBuf.readUInt16LE(off + 6);
      const method = zipBuf.readUInt16LE(off + 8);
      let compSize = zipBuf.readUInt32LE(off + 18);
      const uncompSize = zipBuf.readUInt32LE(off + 22);
      const nameLen = zipBuf.readUInt16LE(off + 26);
      const extraLen = zipBuf.readUInt16LE(off + 28);
      if (off + 30 + nameLen > zipBuf.length) break;
      const name = zipBuf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
      const dataStart = off + 30 + nameLen + extraLen;
      if (dataStart > zipBuf.length) break;

      if (compSize === 0xffffffff && extraLen > 0) {
        const z64 = readZip64ExtraField(
          zipBuf,
          off + 30 + nameLen,
          extraLen,
          uncompSize === 0xffffffff,
          true,
          false,
        );
        if (z64 && Number.isFinite(z64.compSize)) {
          compSize = z64.compSize;
        }
      }

      const isUnknownSize = (flags & 0x08) !== 0 || compSize === 0 || compSize === 0xffffffff;
      const isImageEntry = /\.(png|jpe?g|webp)$/i.test(name);

      if (!isUnknownSize && compSize > 0 && dataStart + compSize <= zipBuf.length) {
        if (isImageEntry) {
          candidates.push({ name, method, slice: zipBuf.subarray(dataStart, dataStart + compSize) });
        }
        off = dataStart + compSize;
        continue;
      }

      if (isImageEntry) {
        if (method === 8) {
          candidates.push({ name, method, slice: zipBuf.subarray(dataStart) });
        } else if (method === 0) {
          const boundary = findNextZipSignatureOffset(zipBuf, dataStart, true);
          const sliceEnd = boundary !== -1 ? boundary : zipBuf.length;
          if (sliceEnd > dataStart) {
            candidates.push({ name, method, slice: zipBuf.subarray(dataStart, sliceEnd) });
          }
        }
      }

      const nextLfhOff = findNextZipSignatureOffset(zipBuf, dataStart, false);
      if (nextLfhOff === -1 || nextLfhOff <= off) break;
      off = nextLfhOff;
    }
  }

  if (!candidates.length) {
    throw new Error('ZIP 压缩包内未找到 PNG/JPEG/WEBP 图片');
  }

  candidates.sort((a, b) => (a.name.toLowerCase().endsWith('.png') ? -1 : 1) - (b.name.toLowerCase().endsWith('.png') ? -1 : 1));
  return candidates;
}

function extractFirstImageFromZip(zipBuf) {
  const candidates = collectZipImageCandidates(zipBuf);
  let lastErr = null;
  for (const picked of candidates) {
    if (picked.method === 0) {
      const buf = Buffer.from(picked.slice);
      if (inspectImageBuffer(buf)) return buf;
      if (candidates.length === 1) return buf;
      continue;
    }
    if (picked.method === 8) {
      try {
        const buf = zlib.inflateRawSync(picked.slice);
        if (inspectImageBuffer(buf) || candidates.length === 1) return buf;
      } catch (err) {
        lastErr = err;
      }
      continue;
    }
    lastErr = new Error(`不支持的 ZIP 压缩方式: ${picked.method}`);
  }
  throw lastErr || new Error('ZIP 解包后的内容未通过图片魔数校验');
}

async function inflateRawCompat(slice) {
  if (typeof zlib.inflateRawAsync === 'function') {
    return zlib.inflateRawAsync(slice);
  }
  if (typeof zlib.inflateRawSync === 'function') {
    return zlib.inflateRawSync(slice);
  }
  throw new Error('当前运行环境缺少 deflate-raw 解压能力');
}

async function extractFirstImageFromZipAsync(zipBuf) {
  const candidates = collectZipImageCandidates(zipBuf);
  let lastErr = null;
  for (const picked of candidates) {
    if (picked.method === 0) {
      const buf = Buffer.from(picked.slice);
      if (inspectImageBuffer(buf)) return buf;
      if (candidates.length === 1) return buf;
      continue;
    }
    if (picked.method === 8) {
      try {
        const rawOut = await inflateRawCompat(picked.slice);
        const buf = Buffer.isBuffer(rawOut) ? rawOut : Buffer.from(rawOut);
        if (inspectImageBuffer(buf) || candidates.length === 1) return buf;
      } catch (err) {
        lastErr = err;
      }
      continue;
    }
    lastErr = new Error(`不支持的 ZIP 压缩方式: ${picked.method}`);
  }
  throw lastErr || new Error('ZIP 解包后的内容未通过图片魔数校验');
}

function tryExtractJsonErrorFromBuffer(rawBuf) {
  if (!rawBuf || rawBuf.length === 0 || rawBuf.length > 65536) return null;
  const text = rawBuf.toString('utf8').trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object') return null;
    const msg = obj.message || obj.error?.message || (typeof obj.error === 'string' ? obj.error : '') || obj.detail || obj.msg || '';
    const status = Number(obj.statusCode ?? obj.code ?? obj.status);
    const codeTag = Number.isFinite(status) ? status : (obj.code || '');
    const formatted = msg ? (codeTag ? `[${codeTag}] ${String(msg)}` : String(msg)) : text.slice(0, 200);
    return {
      message: formatted,
      statusCode: Number.isFinite(status) && status >= 400 && status <= 599 ? status : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 零依赖解包 ZIP / 直出图片校验
 */
function extractImageFromBuffer(input, secrets = []) {
  const raw = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (raw.length < 8) {
    throw new Error('NAI 返回图片数据过短或为空');
  }

  if (raw[0] === 0x50 && raw[1] === 0x4b && (raw[2] === 0x03 || raw[2] === 0x05)) {
    const extracted = extractFirstImageFromZip(raw);
    const info = inspectImageBuffer(extracted);
    if (!info) throw new Error('ZIP 解包后的内容未通过图片魔数校验');
    return { buffer: extracted, info, extractedFromZip: true };
  }

  const info = inspectImageBuffer(raw);
  if (!info) {
    const jsonErr = tryExtractJsonErrorFromBuffer(raw);
    if (jsonErr) {
      const err = new Error(redactSecrets(`NAI 上游返回错误: ${jsonErr.message}`, secrets));
      if (jsonErr.statusCode) err.statusCode = jsonErr.statusCode;
      throw err;
    }
    throw new Error('NAI 返回字节流不是有效的 PNG/JPEG/WEBP 图片');
  }
  return { buffer: raw, info, extractedFromZip: false };
}

async function extractImageFromBufferAsync(input, secrets = []) {
  const raw = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (raw.length < 8) {
    throw new Error('NAI 返回图片数据过短或为空');
  }

  if (raw[0] === 0x50 && raw[1] === 0x4b && (raw[2] === 0x03 || raw[2] === 0x05)) {
    const extracted = await extractFirstImageFromZipAsync(raw);
    const info = inspectImageBuffer(extracted);
    if (!info) throw new Error('ZIP 解包后的内容未通过图片魔数校验');
    return { buffer: extracted, info, extractedFromZip: true };
  }

  const info = inspectImageBuffer(raw);
  if (!info) {
    const jsonErr = tryExtractJsonErrorFromBuffer(raw);
    if (jsonErr) {
      const err = new Error(redactSecrets(`NAI 上游返回错误: ${jsonErr.message}`, secrets));
      if (jsonErr.statusCode) err.statusCode = jsonErr.statusCode;
      throw err;
    }
    throw new Error('NAI 返回字节流不是有效的 PNG/JPEG/WEBP 图片');
  }
  return { buffer: raw, info, extractedFromZip: false };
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

function resolveNaiKeySource(naiCfg = {}) {
  if (Array.isArray(naiCfg.keys) && naiCfg.keys.length > 0) {
    return naiCfg.keys;
  }
  return naiCfg.apiKey || '';
}

function resolveSubscriptionUrl(naiCfg = {}) {
  const base = String(naiCfg.baseUrl || 'https://image.novelai.net').trim().replace(/\/+$/, '');
  const cleanBase = base.replace(/\/ai\/generate-image$/i, '');
  if (!cleanBase || /^https?:\/\/(?:api|image)\.novelai\.net$/i.test(cleanBase)) {
    return 'https://image.novelai.net/user/subscription';
  }
  return `${cleanBase}/user/subscription`;
}

function isTransientNetworkError(err) {
  if (!err || err.statusCode) return false;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) {
    return true;
  }
  const msg = String(err.message || '');
  return /ECONNRESET|ETIMEDOUT|EPIPE|socket disconnected|socket hang up|TLS 握手失败|超时/i.test(msg);
}

function isRetryableNaiStatus(status) {
  return status === 401
    || status === 402
    || status === 403
    || status === 408
    || status === 429
    || (status >= 500 && status <= 599);
}

function pickNaiPoolStart(naiCfg = {}, explicitCursor) {
  const pool = parseApiKeyPool(resolveNaiKeySource(naiCfg));
  if (!pool.length) return { key: '', index: 0, nextCursor: 0, total: 0, pool, cursorKey: '' };
  const cursorKey = crypto.createHash('sha256').update(pool.join('\n')).digest('hex').slice(0, 16);
  const isPinned = explicitCursor !== undefined && explicitCursor !== null || Boolean(naiCfg.pinKeyCursor || naiCfg.fixedKeyCursor);
  const rawStart = isPinned
    ? (explicitCursor !== undefined && explicitCursor !== null ? explicitCursor : (naiCfg.keyCursor || 0))
    : (naiPoolCursorMap.has(cursorKey) ? naiPoolCursorMap.get(cursorKey) : (naiCfg.keyCursor || 0));
  const idx = Math.abs(Math.floor(Number(rawStart) || 0)) % pool.length;
  const nextCursor = (idx + 1) % pool.length;
  if (!isPinned) {
    naiPoolCursorMap.set(cursorKey, nextCursor);
  }
  return {
    key: pool[idx],
    index: idx,
    nextCursor,
    total: pool.length,
    pool,
    cursorKey,
    pinned: isPinned,
  };
}

async function testNaiAndQuerySubscription(naiCfg = {}, runtimeCfg = {}) {
  const keyInfo = pickNaiPoolStart(naiCfg);
  const secrets = keyInfo.pool || [];

  if (!keyInfo.key) {
    return { ok: false, tier: 0, anlas: 0, unlimited: false, message: '请先填写 NovelAI Persistent API Token' };
  }

  const subUrl = resolveSubscriptionUrl(naiCfg);
  const effectiveProxy = String(naiCfg.proxyUrl || runtimeCfg.proxyUrl || '').trim();
  try {
    const res = await requestWithOptionalProxy(subUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${keyInfo.key}`,
        Accept: 'application/json',
      },
      proxyUrl: effectiveProxy,
      timeoutMs: Math.min(20000, Number(runtimeCfg.timeoutMs) || 20000),
    });

    if (!res.ok) {
      return {
        ok: false,
        tier: 0,
        anlas: 0,
        unlimited: false,
        message: redactSecrets(`NAI 订阅查询失败 HTTP ${res.status}: ${res.text().slice(0, 200)}`, secrets),
      };
    }

    const data = res.json();
    const tier = Number(data?.tier ?? 0);
    const fixed = Number(data?.trainingStepsLeft?.fixedTrainingStepsLeft ?? 0);
    const purchased = Number(data?.trainingStepsLeft?.purchasedTrainingSteps ?? 0);
    const anlas = fixed + purchased;
    const unlimited = Boolean(data?.perks?.unlimitedImageGeneration) || tier >= 3;

    return {
      ok: true,
      tier,
      anlas,
      unlimited,
      active: Boolean(data?.active),
      message: `连接正常 (Tier ${tier}, Anlas ${anlas}${unlimited ? ', Opus无限小图' : ''})`,
    };
  } catch (err) {
    const causeDetail = err?.cause?.code || err?.cause?.message || '';
    const msg = causeDetail && !String(err?.message || '').includes(causeDetail)
      ? `${err.message || String(err)} (${causeDetail})`
      : (err?.message || String(err));
    return {
      ok: false,
      tier: 0,
      anlas: 0,
      unlimited: false,
      message: redactSecrets(`NAI 连通测试异常: ${msg}`, secrets),
    };
  }
}

async function generateViaNai(compiledSpec, naiCfg = {}, runtimeCfg = {}, { signal, onProgress, keyCursor } = {}) {
  const keyInfo = pickNaiPoolStart(naiCfg, keyCursor);
  const pool = keyInfo.pool && keyInfo.pool.length > 0 ? keyInfo.pool : [];
  if (!pool.length) {
    throw new Error('NAI API Token 未配置，请先在设置中填写 NovelAI Key');
  }

  const base = String(naiCfg.baseUrl || 'https://image.novelai.net').trim().replace(/\/+$/, '');
  const endpoint = /\/ai\/generate-image$/i.test(base) ? base : `${base}/ai/generate-image`;
  const effectiveProxy = String(naiCfg.proxyUrl || runtimeCfg.proxyUrl || '').trim();
  const payload = compiledSpec.payload;
  const p = payload.parameters || {};
  const maxAttempts = Math.max(Math.min(pool.length, 3), 2);

  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const keyIdx = (keyInfo.index + attempt) % pool.length;
    const apiKey = pool[keyIdx];
    onProgress?.({ stage: 'rendering', progressText: '正在调用 NAI 生图引擎...' });

    try {
      const res = await requestWithOptionalProxy(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/x-zip-compressed, image/png, application/octet-stream',
        },
        body: JSON.stringify(payload),
        proxyUrl: effectiveProxy,
        timeoutMs: Number(runtimeCfg.timeoutMs) || 120000,
        signal,
      });

      if (!res.ok) {
        const errText = redactSecrets(res.text().slice(0, 320), pool);
        const err = new Error(`NAI 生图失败 HTTP ${res.status}: ${errText}`);
        err.statusCode = res.status;
        if (!isRetryableNaiStatus(res.status)) {
          err.noRetry = true;
          throw err;
        }
        if (attempt + 1 < maxAttempts) {
          lastErr = err;
          if (res.status === 408 || res.status === 429 || res.status >= 500) {
            await sleepWithSignal(1500, signal);
          }
          continue;
        }
        throw err;
      }

      const { buffer, info, extractedFromZip } = await extractImageFromBufferAsync(res.buffer, pool);
      const nextCursor = (keyIdx + 1) % pool.length;
      if (!keyInfo.pinned && keyInfo.cursorKey) {
        naiPoolCursorMap.set(keyInfo.cursorKey, nextCursor);
      }
      return {
        engine: 'nai',
        mode: naiCfg.mode === 'relay' ? 'relay' : 'official',
        buffer,
        ext: `.${info.ext}`,
        mime: info.mime,
        width: info.width || p.width,
        height: info.height || p.height,
        seed: p.seed,
        extractedFromZip,
        nextKeyCursor: nextCursor,
      };
    } catch (err) {
      if (signal?.aborted || err.code === 'CANCELLED' || err.code === 'ABORT_ERR') {
        throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED', statusCode: 499 });
      }
      const causeDetail = err?.cause?.code || err?.cause?.message || '';
      const rawMsg = causeDetail && !String(err?.message || '').includes(causeDetail)
        ? `${err.message || String(err)} (${causeDetail})`
        : (err?.message || String(err));
      lastErr = new Error(redactSecrets(rawMsg, pool));
      if (err.statusCode) lastErr.statusCode = err.statusCode;
      if (err.code) lastErr.code = err.code;
      const isSingleKeyAuthFail = pool.length <= 1 && (err.statusCode === 401 || err.statusCode === 402 || err.statusCode === 403);
      const canRetryNetwork = !err.statusCode && isTransientNetworkError(err);
      const canRetryHttp = Boolean(err.statusCode && isRetryableNaiStatus(err.statusCode) && !isSingleKeyAuthFail);
      if (err.noRetry || (!canRetryNetwork && !canRetryHttp)) {
        throw lastErr;
      }
      if (attempt + 1 >= maxAttempts) break;
      if (canRetryNetwork) {
        await sleepWithSignal(600, signal);
      }
    }
  }

  throw lastErr || new Error('NAI 生图失败');
}

module.exports = {
  inspectImageBuffer,
  extractImageFromBuffer,
  extractImageFromBufferAsync,
  testNaiAndQuerySubscription,
  generateViaNai,
};
