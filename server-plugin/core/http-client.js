'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');

const DEFAULT_TEXT_MAX_BYTES = 12 * 1024 * 1024;
const DEFAULT_BINARY_MAX_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_LOCAL_PROXY_URL = 'http://127.0.0.1:7890';
const ROUTE_PREFERENCE_TTL_MS = 180 * 1000;
const FALLBACK_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'ERR_PROXY_CONNECT',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const RETRYABLE_PROXY_CONNECT_STATUSES = new Set([407, 408, 502, 503, 504]);
const routePreferenceCache = new Map();

function normalizeHostForCheck(hostname) {
  let host = String(hostname || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx);
  }
  return host;
}

function extractMappedIpv4FromIpv6(host) {
  const mDotted = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(host);
  if (mDotted) return mDotted[1];
  const mHex = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (mHex) {
    const hi = parseInt(mHex[1], 16);
    const lo = parseInt(mHex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return '';
}

function isBlockedOutboundHost(hostname) {
  const host = normalizeHostForCheck(hostname);
  if (!host) return true;
  if (host === '0.0.0.0' || host === '::' || host === '0:0:0:0:0:0:0:0') return true;
  if (host === 'metadata.google.internal' || host === 'metadata') return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  // IPv6 link-local fe80::/10 (fe80 ~ febf)
  if (/^fe[89ab][0-9a-f](?::|$)/i.test(host)) return true;
  const mappedV4 = extractMappedIpv4FromIpv6(host);
  if (mappedV4) {
    if (mappedV4 === '0.0.0.0') return true;
    if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(mappedV4)) return true;
  }
  return false;
}

function isLocalHostname(hostname) {
  const host = normalizeHostForCheck(hostname);
  if (!host) return false;
  if (isBlockedOutboundHost(host)) return false;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.endsWith('.local')) return true;
  const v4 = extractMappedIpv4FromIpv6(host) || host;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(v4)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(v4);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

const isLocalOrLanHost = isLocalHostname;

function assertSafeTargetUrl(rawUrl, label = '请求 URL') {
  const text = String(rawUrl || '').trim();
  if (!text) {
    throw Object.assign(new Error(`${label} 不能为空`), { statusCode: 400 });
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw Object.assign(new Error(`${label} 格式无效`), { statusCode: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error(`禁止访问非 HTTP/HTTPS 协议 (${parsed.protocol})`), { statusCode: 400, code: 'ERR_UNSAFE_PROTOCOL' });
  }
  if (isBlockedOutboundHost(parsed.hostname)) {
    throw Object.assign(new Error(`禁止访问链路本地或元数据保留地址 (${parsed.hostname})`), { statusCode: 400, code: 'ERR_BLOCKED_HOST' });
  }
  return parsed;
}

function normalizeHeadersMap(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((val, key) => {
      out[String(key).toLowerCase()] = String(val);
    });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function wrapHttpResponse(status, headersMap, buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const lowerHeaders = normalizeHeadersMap(headersMap);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: lowerHeaders,
    buffer: buf,
    text() {
      return buf.toString('utf8');
    },
    json() {
      return JSON.parse(buf.toString('utf8'));
    },
  };
}

function resolveResponseLimit(options = {}, targetUrl = '', headers = {}, responseHeaders = null) {
  if (Number.isFinite(Number(options.maxResponseBytes)) && Number(options.maxResponseBytes) > 0) {
    return Math.floor(Number(options.maxResponseBytes));
  }
  const respCt = String(responseHeaders?.['content-type'] || responseHeaders?.get?.('content-type') || '').toLowerCase();
  if (
    respCt.startsWith('image/')
    || respCt.includes('zip')
    || respCt.includes('octet-stream')
  ) {
    return DEFAULT_BINARY_MAX_BYTES;
  }
  const accept = String(headers.Accept || headers.accept || '').toLowerCase();
  if (accept.includes('image/') || accept.includes('zip') || accept.includes('octet-stream')) {
    return DEFAULT_BINARY_MAX_BYTES;
  }
  if (/\/(?:ai\/generate-image|view)(?:$|\?)/i.test(String(targetUrl || ''))) {
    return DEFAULT_BINARY_MAX_BYTES;
  }
  return DEFAULT_TEXT_MAX_BYTES;
}

function decodeContentEncoding(buf, encodingHeader, maxOutputLength = DEFAULT_TEXT_MAX_BYTES) {
  const enc = String(encodingHeader || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return buf;
  const zlibOpts = { maxOutputLength };
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf, zlibOpts);
    if (enc.includes('deflate')) return zlib.inflateSync(buf, zlibOpts);
    if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
      return zlib.brotliDecompressSync(buf, zlibOpts);
    }
  } catch (err) {
    const outErr = new Error(`响应解压失败 (${enc}): ${err.message}`);
    outErr.code = err.code || 'ERR_DECOMPRESS_FAILED';
    throw outErr;
  }
  return buf;
}

function parseProxyUrl(proxyUrlRaw) {
  const trimmed = String(proxyUrlRaw || '').trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    throw Object.assign(new Error('代理地址仅支持 http 或 https 协议'), { statusCode: 400, code: 'ERR_UNSAFE_PROXY' });
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = assertSafeTargetUrl(withScheme, '代理 URL');
  const proxyAuth = (parsed.username || parsed.password)
    ? `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64')}`
    : '';
  return {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80),
    proxyAuth,
  };
}

function buildBodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  return Buffer.from(JSON.stringify(body), 'utf8');
}

function stripCrossOriginAuthHeaders(headers) {
  const next = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const low = k.toLowerCase();
    if (
      low === 'authorization'
      || low === 'proxy-authorization'
      || low === 'x-api-key'
      || low === 'x-goog-api-key'
      || low === 'x-opencode-session'
      || low === 'cookie'
      || low === 'set-cookie'
      || low === 'host'
      || /(?:auth|token|api[-_]?key|secret|session|cookie|credential)/i.test(low)
    ) {
      continue;
    }
    next[k] = v;
  }
  return next;
}

function stripBodyHeaders(headers) {
  const next = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const low = k.toLowerCase();
    if (low === 'content-length' || low === 'content-type') continue;
    next[k] = v;
  }
  return next;
}

function stripIpv6Brackets(hostname) {
  const host = String(hostname || '').trim();
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function formatNetworkError(err, targetParsed, label = '网络请求失败') {
  if (!err) {
    return new Error(`${label}${targetParsed?.host ? ` (${targetParsed.host})` : ''}`);
  }
  if (
    err.code === 'ABORT_ERR'
    || err.code === 'ERR_RESPONSE_TOO_LARGE'
    || err.code === 'ERR_DECOMPRESS_FAILED'
  ) {
    return err;
  }
  const code = err.code || err.cause?.code || '';
  const baseMsg = err.message || String(err);
  const causeMsg = err.cause?.message || '';
  const detail = (causeMsg && causeMsg !== baseMsg)
    ? (baseMsg === 'fetch failed' ? causeMsg : `${baseMsg}: ${causeMsg}`)
    : baseMsg;
  const hostTag = targetParsed?.host ? ` (${targetParsed.host})` : '';
  const codeTag = code ? ` [${code}]` : '';
  const formatted = new Error(`${label}${hostTag}${codeTag}: ${detail}`);
  if (code) formatted.code = code;
  if (err.statusCode) formatted.statusCode = err.statusCode;
  if (err.cause || err) formatted.cause = err.cause || err;
  return formatted;
}

function isFallbackEligibleTransportError(err) {
  if (!err) return false;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (code === 'ABORT_ERR' || code === 'ERR_RESPONSE_TOO_LARGE' || code === 'ERR_DECOMPRESS_FAILED') {
    return false;
  }
  if (err.statusCode) {
    return code === 'ERR_PROXY_CONNECT' && RETRYABLE_PROXY_CONNECT_STATUSES.has(Number(err.statusCode));
  }
  if (code && FALLBACK_TRANSPORT_CODES.has(code)) {
    return true;
  }
  const msg = String(err.message || '');
  return /Client network socket disconnected before secure TLS connection|socket hang up|代理 TLS 握手失败|代理 HTTPS 握手失败|连接代理失败|代理 CONNECT 握手失败|代理连接\/TLS 握手超时|直连连接\/TLS 握手超时/i.test(msg);
}

function canTcpConnect(hostname, port, timeoutMs = 250) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!sock.destroyed) sock.destroy();
      resolve(ok);
    };
    const sock = net.createConnection({
      host: stripIpv6Brackets(hostname),
      port: Number(port),
    });
    const timer = setTimeout(() => finish(false), Math.max(50, Number(timeoutMs) || 250));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

function resolveEnvProxyUrl() {
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const k of keys) {
    const raw = String(process.env[k] || '').trim();
    if (!raw) continue;
    try {
      const parsed = parseProxyUrl(raw);
      if (parsed) return raw;
    } catch {
      // ignore unsupported/unsafe env proxy scheme such as socks5://
    }
  }
  return '';
}

function getRouteCacheKey(targetParsed, proxyInfo) {
  if (!targetParsed || !proxyInfo) return '';
  return `${String(targetParsed.host || '').toLowerCase()}@@${proxyInfo.hostname}:${proxyInfo.port}`;
}

function shouldPreferDirectFromCache(cacheKey) {
  if (!cacheKey) return false;
  const entry = routePreferenceCache.get(cacheKey);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    routePreferenceCache.delete(cacheKey);
    return false;
  }
  return entry.prefer === 'direct';
}

function markRoutePreference(cacheKey, prefer) {
  if (!cacheKey) return;
  if (!prefer) {
    routePreferenceCache.delete(cacheKey);
    return;
  }
  routePreferenceCache.set(cacheKey, {
    prefer,
    expiresAt: Date.now() + ROUTE_PREFERENCE_TTL_MS,
  });
  if (routePreferenceCache.size > 200) {
    const oldest = routePreferenceCache.keys().next().value;
    if (oldest) routePreferenceCache.delete(oldest);
  }
}

function requestDirectOnce(targetParsed, { method, headers, bodyBuffer, timeoutMs, signal, maxBytes, options }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' }));
      return;
    }

    const isHttps = targetParsed.protocol === 'https:';
    const targetPort = Number(targetParsed.port) || (isHttps ? 443 : 80);
    const reqPath = `${targetParsed.pathname || '/'}${targetParsed.search || ''}`;
    const maxTotalMs = Math.max(timeoutMs * 2, 180000);
    const explicitHandshakeMs = Number(options?.handshakeTimeoutMs);
    const handshakeTimeoutMs = (Number.isFinite(explicitHandshakeMs) && explicitHandshakeMs > 0)
      ? Math.min(timeoutMs, explicitHandshakeMs)
      : Math.min(timeoutMs, 25000);

    let settled = false;
    let handshakeDone = false;
    let activeReq = null;
    let activeSocket = null;
    let handshakeTimer = null;
    let idleTimer = null;
    let totalTimer = null;

    const cleanup = () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (activeReq && !activeReq.destroyed) activeReq.destroy();
      if (activeSocket && !activeSocket.destroyed) activeSocket.destroy();
      reject(err);
    };

    const resetIdleTimer = () => {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(Object.assign(new Error(`请求超时 (${timeoutMs}ms, ${targetParsed.host})`), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
    };

    const markHandshakeDone = () => {
      if (handshakeDone || settled) return;
      handshakeDone = true;
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      resetIdleTimer();
    };

    const onAbort = () => {
      fail(Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' }));
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    handshakeTimer = setTimeout(() => {
      if (!handshakeDone) {
        fail(Object.assign(new Error(`直连连接/TLS 握手超时 (${handshakeTimeoutMs}ms, ${targetParsed.host})`), { code: 'ETIMEDOUT' }));
      }
    }, handshakeTimeoutMs);

    resetIdleTimer();
    totalTimer = setTimeout(() => {
      fail(Object.assign(new Error(`请求总时长超时 (${maxTotalMs}ms, ${targetParsed.host})`), { code: 'ETIMEDOUT' }));
    }, maxTotalMs);

    const outHeaders = Object.assign({}, headers || {});
    if (bodyBuffer !== null && method !== 'GET' && method !== 'HEAD') {
      if (outHeaders['Content-Length'] === undefined && outHeaders['content-length'] === undefined) {
        outHeaders['Content-Length'] = String(bodyBuffer.length);
      }
    }

    const transport = isHttps ? https : http;
    const reqOpts = {
      hostname: stripIpv6Brackets(targetParsed.hostname),
      port: targetPort,
      path: reqPath,
      method,
      headers: outHeaders,
      agent: false,
    };
    if (isHttps && options?.ca) reqOpts.ca = options.ca;
    if (typeof options?.lookup === 'function') reqOpts.lookup = options.lookup;

    const req = transport.request(
      reqOpts,
      (res) => {
        markHandshakeDone();
        const effectiveLimit = maxBytes || resolveResponseLimit(options, targetParsed.toString(), headers, res.headers);
        const chunks = [];
        let totalBytes = 0;
        resetIdleTimer();
        res.on('data', (chunk) => {
          if (settled) return;
          resetIdleTimer();
          totalBytes += chunk.length;
          if (totalBytes > effectiveLimit) {
            res.destroy();
            fail(Object.assign(new Error(`响应体超过最大限制 (${effectiveLimit} bytes)`), { code: 'ERR_RESPONSE_TOO_LARGE' }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            const rawBuf = Buffer.concat(chunks, totalBytes);
            const decoded = decodeContentEncoding(rawBuf, res.headers['content-encoding'], effectiveLimit);
            resolve(wrapHttpResponse(res.statusCode || 500, res.headers, decoded));
          } catch (err) {
            reject(err);
          }
        });
        res.on('error', (err) => {
          fail(formatNetworkError(err, targetParsed, '读取响应失败'));
        });
      },
    );

    activeReq = req;
    req.on('socket', (socket) => {
      if (!socket) return;
      activeSocket = socket;
      if (isHttps) {
        socket.once('secureConnect', markHandshakeDone);
      } else {
        socket.once('connect', markHandshakeDone);
      }
    });
    req.on('error', (err) => {
      fail(formatNetworkError(err, targetParsed, '直连请求失败'));
    });

    if (bodyBuffer !== null && method !== 'GET' && method !== 'HEAD') {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

function requestViaHttpProxyOnce(targetParsed, proxyInfo, { method, headers, bodyBuffer, timeoutMs, signal, maxBytes, options }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' }));
      return;
    }

    const isHttpsTarget = targetParsed.protocol === 'https:';
    const targetPort = Number(targetParsed.port) || (isHttpsTarget ? 443 : 80);
    const targetHostPort = `${targetParsed.hostname}:${targetPort}`;
    const maxTotalMs = Math.max(timeoutMs * 2, 180000);
    const explicitHandshakeMs = Number(options?.proxyHandshakeTimeoutMs ?? options?.handshakeTimeoutMs);
    const handshakeTimeoutMs = (Number.isFinite(explicitHandshakeMs) && explicitHandshakeMs > 0)
      ? Math.min(timeoutMs, explicitHandshakeMs)
      : Math.min(timeoutMs, 15000);

    let settled = false;
    let handshakeDone = false;
    let activeSocket = null;
    let activeReq = null;
    let handshakeTimer = null;
    let idleTimer = null;
    let totalTimer = null;

    const cleanup = () => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (activeReq && !activeReq.destroyed) activeReq.destroy();
      if (activeSocket && !activeSocket.destroyed) activeSocket.destroy();
      reject(err);
    };

    const resetIdleTimer = () => {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(Object.assign(new Error(`代理请求空闲超时 (${timeoutMs}ms, ${targetParsed.host})`), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
    };

    const markHandshakeDone = () => {
      if (handshakeDone || settled) return;
      handshakeDone = true;
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      resetIdleTimer();
    };

    const onAbort = () => {
      fail(Object.assign(new Error('任务已取消'), { code: 'ABORT_ERR', name: 'AbortError' }));
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    handshakeTimer = setTimeout(() => {
      if (!handshakeDone) {
        fail(Object.assign(
          new Error(`代理连接/TLS 握手超时 (${handshakeTimeoutMs}ms, ${targetParsed.host})`),
          { code: 'ERR_TLS_HANDSHAKE_TIMEOUT' },
        ));
      }
    }, handshakeTimeoutMs);

    resetIdleTimer();
    totalTimer = setTimeout(() => {
      fail(Object.assign(new Error(`代理请求总时长超时 (${maxTotalMs}ms, ${targetParsed.host})`), { code: 'ETIMEDOUT' }));
    }, maxTotalMs);

    const outHeaders = Object.assign({}, headers || {});
    if (bodyBuffer !== null && method !== 'GET' && method !== 'HEAD') {
      if (outHeaders['Content-Length'] === undefined && outHeaders['content-length'] === undefined) {
        outHeaders['Content-Length'] = String(bodyBuffer.length);
      }
    }
    if (!outHeaders.Host && !outHeaders.host) {
      outHeaders.Host = targetParsed.host;
    }

    const handleProxyRes = (res) => {
      markHandshakeDone();
      const effectiveLimit = maxBytes || resolveResponseLimit(options, targetParsed.toString(), headers, res.headers);
      const chunks = [];
      let totalBytes = 0;
      resetIdleTimer();
      res.on('data', (chunk) => {
        if (settled) return;
        resetIdleTimer();
        totalBytes += chunk.length;
        if (totalBytes > effectiveLimit) {
          res.destroy();
          fail(Object.assign(new Error(`代理响应体超过最大限制 (${effectiveLimit} bytes)`), { code: 'ERR_RESPONSE_TOO_LARGE' }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (activeSocket && !activeSocket.destroyed) {
          activeSocket.destroy();
        }
        try {
          const rawBuf = Buffer.concat(chunks, totalBytes);
          const decoded = decodeContentEncoding(rawBuf, res.headers['content-encoding'], effectiveLimit);
          resolve(wrapHttpResponse(res.statusCode || 500, res.headers, decoded));
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', (err) => {
        fail(formatNetworkError(err, targetParsed, '代理读取响应失败'));
      });
    };

    if (!isHttpsTarget) {
      if (proxyInfo.proxyAuth) {
        outHeaders['Proxy-Authorization'] = proxyInfo.proxyAuth;
      }
      const proxyModule = proxyInfo.protocol === 'https:' ? https : http;
      const reqOpts = {
        hostname: stripIpv6Brackets(proxyInfo.hostname),
        port: proxyInfo.port,
        method,
        path: targetParsed.toString(),
        headers: outHeaders,
        agent: false,
      };
      if (proxyInfo.protocol === 'https:' && options?.proxyCa) reqOpts.ca = options.proxyCa;
      const req = proxyModule.request(reqOpts, handleProxyRes);
      activeReq = req;
      req.on('socket', (sock) => {
        if (!sock) return;
        activeSocket = sock;
        sock.once('connect', markHandshakeDone);
      });
      req.on('error', (err) => {
        fail(formatNetworkError(err, targetParsed, '代理请求失败'));
      });
      if (bodyBuffer !== null && method !== 'GET' && method !== 'HEAD') {
        req.write(bodyBuffer);
      }
      req.end();
      return;
    }

    const connectHeaders = {
      Host: targetHostPort,
      Connection: 'Keep-Alive',
    };
    if (proxyInfo.proxyAuth) {
      connectHeaders['Proxy-Authorization'] = proxyInfo.proxyAuth;
    }

    const proxyTransport = proxyInfo.protocol === 'https:' ? https : http;
    const connectOpts = {
      hostname: stripIpv6Brackets(proxyInfo.hostname),
      port: proxyInfo.port,
      method: 'CONNECT',
      path: targetHostPort,
      headers: connectHeaders,
      agent: false,
    };
    if (proxyInfo.protocol === 'https:' && options?.proxyCa) connectOpts.ca = options.proxyCa;
    const connectReq = proxyTransport.request(connectOpts);
    activeReq = connectReq;

    connectReq.on('error', (err) => {
      fail(formatNetworkError(err, targetParsed, `连接代理失败 (${proxyInfo.hostname}:${proxyInfo.port})`));
    });

    connectReq.on('connect', (connectRes, socket, head) => {
      if (settled) {
        if (socket && !socket.destroyed) socket.destroy();
        return;
      }
      activeSocket = socket;
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        const connErr = Object.assign(
          new Error(`代理 CONNECT 握手失败 HTTP ${connectRes.statusCode} (${targetParsed.host})`),
          { code: 'ERR_PROXY_CONNECT', statusCode: connectRes.statusCode },
        );
        fail(connErr);
        return;
      }

      if (head && head.length > 0 && typeof socket.unshift === 'function') {
        socket.unshift(head);
      }

      const sniHost = stripIpv6Brackets(targetParsed.hostname);
      const tlsOpts = { socket };
      if (sniHost && !net.isIP(sniHost)) {
        tlsOpts.servername = sniHost;
      }
      if (options?.ca) {
        tlsOpts.ca = options.ca;
      }

      const tlsSocket = tls.connect(tlsOpts);
      activeSocket = tlsSocket;

      tlsSocket.on('error', (err) => {
        fail(formatNetworkError(err, targetParsed, '代理 HTTPS 握手失败'));
      });

      tlsSocket.once('secureConnect', () => {
        if (settled) return;
        markHandshakeDone();
        const reqPath = `${targetParsed.pathname || '/'}${targetParsed.search || ''}`;
        const httpsOpts = {
          hostname: sniHost,
          port: targetPort,
          path: reqPath,
          method,
          headers: outHeaders,
          createConnection: () => tlsSocket,
        };
        if (options?.ca) httpsOpts.ca = options.ca;

        const httpsReq = https.request(httpsOpts, handleProxyRes);
        activeReq = httpsReq;
        httpsReq.on('error', (err) => {
          fail(formatNetworkError(err, targetParsed, '代理 HTTPS 请求失败'));
        });
        if (bodyBuffer !== null && method !== 'GET' && method !== 'HEAD') {
          httpsReq.write(bodyBuffer);
        }
        httpsReq.end();
      });
    });

    connectReq.end();
  });
}

async function resolveFallbackProxyInfo(options = {}) {
  const explicitRaw = String(options.fallbackProxyUrl || '').trim();
  if (explicitRaw) {
    return parseProxyUrl(explicitRaw);
  }
  const envRaw = resolveEnvProxyUrl();
  if (envRaw) {
    return parseProxyUrl(envRaw);
  }
  if (options.probeDefaultProxy !== false) {
    const candidate = parseProxyUrl(DEFAULT_LOCAL_PROXY_URL);
    const alive = await canTcpConnect(candidate.hostname, candidate.port, 250);
    if (alive) {
      return candidate;
    }
  }
  return null;
}

async function executeHopWithSmartFallback(targetParsed, reqSpec, proxyInfo, options = {}) {
  if (isLocalHostname(targetParsed.hostname)) {
    return requestDirectOnce(targetParsed, reqSpec);
  }

  const useRouteCache = !options.disableRouteCache && typeof options.lookup !== 'function';
  const cacheKey = useRouteCache && proxyInfo ? getRouteCacheKey(targetParsed, proxyInfo) : '';

  if (proxyInfo) {
    const preferDirect = useRouteCache && shouldPreferDirectFromCache(cacheKey);
    const firstIsDirect = preferDirect;
    const runFirst = firstIsDirect
      ? () => requestDirectOnce(targetParsed, reqSpec)
      : () => requestViaHttpProxyOnce(targetParsed, proxyInfo, reqSpec);
    const runSecond = firstIsDirect
      ? () => requestViaHttpProxyOnce(targetParsed, proxyInfo, reqSpec)
      : () => requestDirectOnce(targetParsed, reqSpec);

    try {
      return await runFirst();
    } catch (firstErr) {
      const canFallback = !reqSpec.signal?.aborted
        && isFallbackEligibleTransportError(firstErr)
        && (firstIsDirect ? true : options.disableDirectFallback !== true);
      if (!canFallback) {
        throw firstErr;
      }

      try {
        const res = await runSecond();
        if (useRouteCache) {
          markRoutePreference(cacheKey, firstIsDirect ? '' : 'direct');
        }
        return res;
      } catch (secondErr) {
        const code = secondErr.code || firstErr.code || '';
        const combinedMsg = firstIsDirect
          ? `${firstErr.message}；回退代理失败: ${secondErr.message}`
          : `${firstErr.message}；回退直连失败: ${secondErr.message}`;
        const out = new Error(combinedMsg);
        if (code) out.code = code;
        out.cause = secondErr.cause || firstErr.cause || secondErr;
        throw out;
      }
    }
  }

  // 未配置显式 proxyUrl：优先直连，若在连接/TLS 握手层失败且未禁用代理回退，尝试可用系统/默认代理
  try {
    return await requestDirectOnce(targetParsed, reqSpec);
  } catch (directErr) {
    const canFallbackProxy = !reqSpec.signal?.aborted
      && options.disableProxyFallback !== true
      && isFallbackEligibleTransportError(directErr);
    if (!canFallbackProxy) {
      throw directErr;
    }

    let fbProxy = null;
    try {
      fbProxy = await resolveFallbackProxyInfo(options);
    } catch {
      fbProxy = null;
    }
    if (!fbProxy) {
      throw directErr;
    }

    try {
      return await requestViaHttpProxyOnce(targetParsed, fbProxy, reqSpec);
    } catch (proxyErr) {
      const code = directErr.code || proxyErr.code || '';
      const combined = new Error(`${directErr.message}；回退代理 (${fbProxy.hostname}:${fbProxy.port}) 失败: ${proxyErr.message}`);
      if (code) combined.code = code;
      combined.cause = directErr.cause || proxyErr.cause || directErr;
      throw combined;
    }
  }
}

/**
 * 自研零依赖 HTTP/HTTPS 请求封装（局域网/直连走原生 node:http/https 避免 undici 10s 连接硬超时，外网配代理走 CONNECT + TLS 隧道，支持代理 ↔ 直连智能互备回退）
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: any, proxyUrl?: string, fallbackProxyUrl?: string, timeoutMs?: number, handshakeTimeoutMs?: number, proxyHandshakeTimeoutMs?: number, disableDirectFallback?: boolean, disableProxyFallback?: boolean, disableRouteCache?: boolean, probeDefaultProxy?: boolean, signal?: AbortSignal, maxResponseBytes?: number }} [options]
 */
async function requestWithOptionalProxy(url, options = {}) {
  let currentParsed = assertSafeTargetUrl(url, '请求 URL');
  let currentMethod = String(options.method || 'GET').toUpperCase();
  let currentHeaders = Object.assign({}, options.headers || {});
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 60000);
  const signal = options.signal;
  let currentBodyBuffer = buildBodyBuffer(options.body);
  const explicitMaxBytes = Number.isFinite(Number(options.maxResponseBytes)) && Number(options.maxResponseBytes) > 0
    ? Math.floor(Number(options.maxResponseBytes))
    : 0;

  const proxyInfo = parseProxyUrl(options.proxyUrl);

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const res = await executeHopWithSmartFallback(
      currentParsed,
      {
        method: currentMethod,
        headers: currentHeaders,
        bodyBuffer: currentBodyBuffer,
        timeoutMs,
        signal,
        maxBytes: explicitMaxBytes,
        options,
      },
      proxyInfo,
      options,
    );

    const location = res.headers?.location;
    if (!REDIRECT_STATUSES.has(res.status) || !location) {
      return res;
    }

    if (hop >= MAX_REDIRECT_HOPS) {
      throw Object.assign(new Error(`重定向次数超过上限 (${MAX_REDIRECT_HOPS})`), { code: 'ERR_TOO_MANY_REDIRECTS' });
    }

    let nextRawUrl;
    try {
      nextRawUrl = new URL(location, currentParsed).toString();
    } catch {
      throw Object.assign(new Error(`无效的重定向目标地址: ${location}`), { code: 'ERR_INVALID_REDIRECT' });
    }

    const nextParsed = assertSafeTargetUrl(nextRawUrl, '重定向目标 URL');
    if (nextParsed.origin !== currentParsed.origin) {
      currentHeaders = stripCrossOriginAuthHeaders(currentHeaders);
    }

    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBodyBuffer = null;
      currentHeaders = stripBodyHeaders(currentHeaders);
    }

    currentParsed = nextParsed;
  }

  throw new Error('重定向处理异常中止');
}

module.exports = {
  isLocalHostname,
  isLocalOrLanHost,
  isBlockedOutboundHost,
  assertSafeTargetUrl,
  decodeContentEncoding,
  formatNetworkError,
  isFallbackEligibleTransportError,
  requestWithOptionalProxy,
};
