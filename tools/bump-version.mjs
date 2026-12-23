#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBrowserCore } from './build-browser-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const CACHE_BUST_RE = /(\.(?:js|css)\?v=)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g;

async function collectJsFiles(dir, { excludeDirs = new Set(['vendor', 'node_modules', '.git']) } = {}) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (excludeDirs.has(ent.name)) continue;
      files.push(...(await collectJsFiles(path.join(dir, ent.name), { excludeDirs })));
    } else if (ent.isFile() && ent.name.endsWith('.js')) {
      files.push(path.join(dir, ent.name));
    }
  }
  return files;
}

async function updateJsonVersion(relPath, nextVersion) {
  const absPath = path.join(PROJECT_ROOT, relPath);
  const raw = await fsp.readFile(absPath, 'utf8');
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  const changed = parsed.version !== nextVersion;
  parsed.version = nextVersion;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const nextText = `${JSON.stringify(parsed, null, 2).replace(/\n/g, eol)}${raw.endsWith('\n') ? eol : ''}`;
  if (raw !== nextText) {
    await fsp.writeFile(absPath, nextText, 'utf8');
  }
  return { relPath, changed: raw !== nextText || changed };
}

async function replaceTextInFile(relPath, replacer) {
  const absPath = path.join(PROJECT_ROOT, relPath);
  if (!fs.existsSync(absPath)) return { relPath, changed: false };
  const raw = await fsp.readFile(absPath, 'utf8');
  const next = replacer(raw);
  if (next !== raw) {
    await fsp.writeFile(absPath, next, 'utf8');
    return { relPath, changed: true };
  }
  return { relPath, changed: false };
}

export async function bumpVersion(nextVersionInput) {
  const nextVersion = String(nextVersionInput || '').trim().replace(/^v/i, '');
  if (!SEMVER_RE.test(nextVersion)) {
    throw new Error(`无效版本号 "${nextVersionInput}"，请传入合法 SemVer 版本（例如 2.1.6）`);
  }

  const results = [];

  // 1. JSON manifests & package.json
  for (const jsonRel of ['manifest.json', 'client-extension/manifest.json', 'server-plugin/package.json']) {
    results.push(await updateJsonVersion(jsonRel, nextVersion));
  }

  // 2. client-extension/shared.js (CLIENT_VERSION)
  results.push(await replaceTextInFile('client-extension/shared.js', (raw) => (
    raw.replace(
      /(export\s+const\s+CLIENT_VERSION\s*=\s*['"])[^'"]+(['"];)/,
      `$1${nextVersion}$2`,
    )
  )));

  // 3. client-extension/local-backend.js (STANDALONE_PLUGIN_INFO.version & header comment)
  results.push(await replaceTextInFile('client-extension/local-backend.js', (raw) => (
    raw
      .replace(/(绘幕\s*\(CineFrame\)\s*v)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/, `$1${nextVersion}`)
      .replace(/(const\s+STANDALONE_PLUGIN_INFO\s*=\s*\{[\s\S]*?version:\s*['"])[^'"]+(['"])/, `$1${nextVersion}$2`)
  )));

  // 4. Root entry index.js & style.css
  results.push(await replaceTextInFile('index.js', (raw) => raw.replace(CACHE_BUST_RE, `$1${nextVersion}`)));
  results.push(await replaceTextInFile('style.css', (raw) => raw.replace(CACHE_BUST_RE, `$1${nextVersion}`)));

  // 5. All JS files under client-extension/** (excluding vendor/)
  const clientDir = path.join(PROJECT_ROOT, 'client-extension');
  const clientJsFiles = await collectJsFiles(clientDir);
  for (const absPath of clientJsFiles) {
    const relPath = path.relative(PROJECT_ROOT, absPath).replace(/\\/g, '/');
    results.push(await replaceTextInFile(relPath, (raw) => raw.replace(CACHE_BUST_RE, `$1${nextVersion}`)));
  }

  // 6. README.md title version
  results.push(await replaceTextInFile('README.md', (raw) => (
    raw.replace(/(#\s*绘幕\s*\(CineFrame\)\s*v)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/, `$1${nextVersion}`)
  )));

  // 7. Rebuild browser core bundle & sync static assets
  const bundleRes = await buildBrowserCore();

  return {
    version: nextVersion,
    updatedFiles: results.filter((r) => r.changed).map((r) => r.relPath),
    checkedFiles: results.map((r) => r.relPath),
    bundleRes,
  };
}

const isDirectRun = Boolean(process.argv[1] && path.resolve(process.argv[1]) === __filename);
if (isDirectRun) {
  const targetVer = process.argv[2];
  if (!targetVer) {
    console.error('用法: node tools/bump-version.mjs <x.y.z>');
    process.exit(1);
  }
  bumpVersion(targetVer)
    .then((res) => {
      console.log(`[bump-version] 已同步全仓版本号至 v${res.version}`);
      console.log(`[bump-version] 已更新文件 (${res.updatedFiles.length}/${res.checkedFiles.length}):`);
      for (const f of res.updatedFiles) {
        console.log(`  - ${f}`);
      }
      console.log(
        `[bump-version] 浏览器核心包同步: ${res.bundleRes.bundlePath} (${res.bundleRes.moduleCount} 模块, ${(res.bundleRes.bundleBytes / 1024).toFixed(1)} KB)`,
      );
    })
    .catch((err) => {
      console.error('[bump-version] 执行失败:', err.message);
      process.exit(1);
    });
}
