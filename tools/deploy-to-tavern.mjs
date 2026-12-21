#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBrowserCore } from './build-browser-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { dryRun: false, stRoot: 'D:\\SillyTavern', userHandle: 'default-user' };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run' || a === '-n') args.dryRun = true;
    else if (a === '--st-root' && argv[i + 1]) {
      args.stRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (a === '--user' && argv[i + 1]) {
      args.userHandle = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

const EXCLUDE_NAMES = new Set(['.git', '.data', 'node_modules', '.DS_Store', 'Thumbs.db']);

async function collectFiles(dir, baseDir = dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    if (EXCLUDE_NAMES.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = path.relative(baseDir, full);
    if (ent.isDirectory()) {
      files.push(...(await collectFiles(full, baseDir)));
    } else if (ent.isFile()) {
      files.push({ full, rel });
    }
  }
  return files;
}

export function stripUtf8Bom(rawText) {
  return String(rawText ?? '').replace(/^\uFEFF/, '');
}

export function parseJsonWithBom(rawText, filePath = 'settings.json') {
  const cleaned = stripUtf8Bom(rawText);
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`${filePath} 解析 JSON 失败（请检查文件是否损坏）: ${err.message}`);
  }
}

export function detectLegacyForgeDirector(stRoot, userHandle) {
  const candidates = [
    path.join(stRoot, 'data', userHandle, 'extensions', 'third-party', 'st-forge-director'),
    path.join(stRoot, 'data', userHandle, 'extensions', 'st-forge-director'),
    path.join(stRoot, 'public', 'scripts', 'extensions', 'third-party', 'st-forge-director'),
  ];
  return candidates.some((dir) => fs.existsSync(dir));
}

async function syncDirectory(srcDir, destDir, dryRun, { preserveRelSet = new Set() } = {}) {
  const srcFiles = await collectFiles(srcDir);
  const srcRelSet = new Set(srcFiles.map((f) => f.rel));

  let existingFiles = [];
  if (fs.existsSync(destDir)) {
    existingFiles = await collectFiles(destDir);
  }
  const staleFiles = existingFiles.filter((f) => !srcRelSet.has(f.rel) && !preserveRelSet.has(f.rel));

  let copyCount = 0;
  let unchangedCount = 0;
  for (const f of srcFiles) {
    const targetPath = path.join(destDir, f.rel);
    let same = false;
    if (fs.existsSync(targetPath)) {
      const [a, b] = await Promise.all([fsp.readFile(f.full), fsp.readFile(targetPath)]);
      if (a.equals(b)) same = true;
    }
    if (same) {
      unchangedCount += 1;
      continue;
    }
    copyCount += 1;
    if (!dryRun) {
      await fsp.mkdir(path.dirname(targetPath), { recursive: true });
      await fsp.copyFile(f.full, targetPath);
    }
  }

  if (!dryRun) {
    for (const stale of staleFiles) {
      await fsp.unlink(stale.full).catch(() => {});
    }
  }

  return {
    total: srcFiles.length,
    copyCount,
    unchangedCount,
    staleCount: staleFiles.length,
  };
}

export function buildUpdatedSettings(rawSettings, bridgeCode, { disableLegacyForgeDirector = false } = {}) {
  const next = JSON.parse(JSON.stringify(rawSettings || {}));
  if (!next.extension_settings || typeof next.extension_settings !== 'object') {
    next.extension_settings = {};
  }
  const ext = next.extension_settings;

  // 1. disabledExtensions：仅当检测到旧 st-forge-director 目录存在时停用，同时确保不禁用 third-party/st-cineframe
  const prevDisabled = Array.isArray(ext.disabledExtensions) ? [...ext.disabledExtensions] : [];
  const filteredDisabled = prevDisabled.filter((id) => id !== 'third-party/st-cineframe');
  if (disableLegacyForgeDirector && !filteredDisabled.includes('third-party/st-forge-director')) {
    filteredDisabled.push('third-party/st-forge-director');
  }
  ext.disabledExtensions = filteredDisabled;

  // 2. tavern_helper.script.scripts：幂等安装/更新 绘幕·全向底座
  if (!ext.tavern_helper || typeof ext.tavern_helper !== 'object') {
    ext.tavern_helper = {};
  }
  if (!ext.tavern_helper.script || typeof ext.tavern_helper.script !== 'object') {
    ext.tavern_helper.script = { enabled: { global: true, presets: [], characters: [] }, scripts: [] };
  }
  if (!ext.tavern_helper.script.enabled || typeof ext.tavern_helper.script.enabled !== 'object') {
    ext.tavern_helper.script.enabled = { global: true, presets: [], characters: [] };
  } else if (ext.tavern_helper.script.enabled.global === undefined) {
    ext.tavern_helper.script.enabled.global = true;
  }
  if (!Array.isArray(ext.tavern_helper.script.scripts)) {
    ext.tavern_helper.script.scripts = [];
  }

  const scriptId = 'cineframe_universal_bridge';
  const scriptName = '绘幕·全向底座 (CineFrame Bridge)';
  const scripts = ext.tavern_helper.script.scripts;
  const idx = scripts.findIndex((s) => s && (s.id === scriptId || s.name === scriptName));

  const nextEntry = {
    type: 'script',
    enabled: true,
    name: scriptName,
    id: scriptId,
    content: bridgeCode,
    info: '绘幕 (CineFrame) 全向底座脚本：零延迟提取前序 MVU 状态与本楼净水正文，支持任意角色卡自动认卡与 /cf-draw、/cf-wb、/cf-card、/cf-open 斜杠命令。',
    button: { enabled: false, buttons: [] },
    data: idx >= 0 && scripts[idx]?.data ? scripts[idx].data : {},
    export_with: { data: false, button: false },
  };

  let scriptAction = 'install';
  if (idx >= 0) {
    scripts[idx] = { ...scripts[idx], ...nextEntry };
    scriptAction = 'update';
  } else {
    scripts.push(nextEntry);
  }

  return {
    nextSettings: next,
    prevDisabled,
    nextDisabled: filteredDisabled,
    scriptAction,
  };
}

async function syncSingleFile(srcFile, destFile, dryRun) {
  const srcBuf = await fsp.readFile(srcFile);
  let inSync = false;
  if (fs.existsSync(destFile)) {
    const destBuf = await fsp.readFile(destFile);
    inSync = destBuf.equals(srcBuf);
  }
  if (!dryRun && !inSync) {
    await fsp.mkdir(path.dirname(destFile), { recursive: true });
    await fsp.writeFile(destFile, srcBuf);
  }
  return { inSync };
}

async function main() {
  const opts = parseArgs(process.argv);
  const modeTag = opts.dryRun ? '[DRY-RUN]' : '[APPLY]';

  const bridgeSrc = path.join(PROJECT_ROOT, 'universal-script', 'cf-universal-bridge.js');
  const bridgeAsset = path.join(PROJECT_ROOT, 'server-plugin', 'assets', 'cf-universal-bridge.js');
  const serverPluginSrc = path.join(PROJECT_ROOT, 'server-plugin');
  const clientExtSrc = path.join(PROJECT_ROOT, 'client-extension');

  const serverPluginDest = path.join(opts.stRoot, 'plugins', 'cineframe');
  const clientExtDest = path.join(opts.stRoot, 'data', opts.userHandle, 'extensions', 'st-cineframe');
  const clientBridgeDest = path.join(clientExtDest, 'cf-universal-bridge.js');
  const settingsPath = path.join(opts.stRoot, 'data', opts.userHandle, 'settings.json');

  // 0. 前置同步构建浏览器端核心包与静态资产（保障 client-extension/vendor 与 assets 一致）
  if (!opts.dryRun) {
    const buildRes = await buildBrowserCore();
    console.log(
      `${modeTag} 0. 浏览器核心包同步: ${buildRes.bundlePath} (${buildRes.moduleCount} 模块, ${(buildRes.bundleBytes / 1024).toFixed(1)} KB)`,
    );
  } else {
    console.log(`${modeTag} 0. [预演] 跳过写入 client-extension/vendor/cineframe-core.bundle.js`);
  }

  // 前置只读全校验：确保源目录全部存在且 settings.json（若存在）可读合法，失败立即中止不删任何文件
  for (const p of [bridgeSrc, serverPluginSrc, clientExtSrc]) {
    if (!fs.existsSync(p)) {
      throw new Error(`源路径不存在: ${p}`);
    }
  }
  const bridgeCode = stripUtf8Bom(await fsp.readFile(bridgeSrc, 'utf8'));

  const hasSettingsFile = fs.existsSync(settingsPath);
  let initialSettingsMtimeMs = 0;
  let prevalidatedSettings = null;
  if (hasSettingsFile) {
    const stat = await fsp.stat(settingsPath);
    initialSettingsMtimeMs = stat.mtimeMs;
    const rawSettingsText = await fsp.readFile(settingsPath, 'utf8');
    prevalidatedSettings = parseJsonWithBom(rawSettingsText, settingsPath);
  }

  const hasLegacyForgeDirector = detectLegacyForgeDirector(opts.stRoot, opts.userHandle);

  // 1. 同步全向底座至服务端插件 assets 与前端扩展目录
  const assetRes = await syncSingleFile(bridgeSrc, bridgeAsset, opts.dryRun);
  console.log(`${modeTag} 1. 全向底座同步: ${bridgeSrc} -> ${bridgeAsset} (${assetRes.inSync ? '已一致' : '需同步更新'})`);

  const pluginPlan = await syncDirectory(serverPluginSrc, serverPluginDest, opts.dryRun);
  console.log(
    `${modeTag} 2. 服务端插件部署: ${serverPluginSrc} -> ${serverPluginDest} ` +
    `(总计 ${pluginPlan.total} 个文件, 待写入/更新 ${pluginPlan.copyCount}, 未变化 ${pluginPlan.unchangedCount}, 清理陈旧 ${pluginPlan.staleCount})`,
  );

  const extPlan = await syncDirectory(clientExtSrc, clientExtDest, opts.dryRun, {
    preserveRelSet: new Set(['cf-universal-bridge.js']),
  });
  const clientBridgeRes = await syncSingleFile(bridgeSrc, clientBridgeDest, opts.dryRun);
  console.log(
    `${modeTag} 3. 前端扩展部署: ${clientExtSrc} -> ${clientExtDest} ` +
    `(总计 ${extPlan.total} 个文件, 待写入/更新 ${extPlan.copyCount}, 未变化 ${extPlan.unchangedCount}, 清理陈旧 ${extPlan.staleCount}, 底座镜像 ${clientBridgeRes.inSync ? '已一致' : '已同步'})`,
  );

  if (!hasSettingsFile) {
    console.warn(`${modeTag} 4. 未找到 settings.json (${settingsPath})，跳过配置更新`);
    return;
  }

  let { nextSettings, prevDisabled, nextDisabled, scriptAction } = buildUpdatedSettings(
    prevalidatedSettings,
    bridgeCode,
    { disableLegacyForgeDirector: hasLegacyForgeDirector },
  );

  const addedDisable = nextDisabled.filter((x) => !prevDisabled.includes(x));
  const removedDisable = prevDisabled.filter((x) => !nextDisabled.includes(x));
  const backupPath = `${settingsPath}.cineframe.bak`;

  console.log(`${modeTag} 4. 更新酒馆设置: ${settingsPath}`);
  console.log(`   - 备份目标: ${backupPath}`);
  console.log(`   - 旧扩展检测 (st-forge-director): ${hasLegacyForgeDirector ? '存在，将停用' : '未检测到，保持 disabledExtensions 不变'}`);
  console.log(`   - disabledExtensions: +[${addedDisable.join(', ')}] -[${removedDisable.join(', ')}]`);
  console.log(`   - tavern_helper.script.scripts: ${scriptAction} "cineframe_universal_bridge" (enabled: true)`);

  if (!opts.dryRun) {
    // 写回前核对 mtimeMs，若酒馆进程刚并发改写则重读合并一次
    const curStat = await fsp.stat(settingsPath);
    if (curStat.mtimeMs !== initialSettingsMtimeMs) {
      console.warn('[APPLY] 检测到 settings.json 在部署期间被并发修改，正在重读并重新合并...');
      const latestText = await fsp.readFile(settingsPath, 'utf8');
      const latestSettings = parseJsonWithBom(latestText, settingsPath);
      ({ nextSettings } = buildUpdatedSettings(latestSettings, bridgeCode, {
        disableLegacyForgeDirector: hasLegacyForgeDirector,
      }));
    }

    await fsp.copyFile(settingsPath, backupPath);
    const tmpPath = `${settingsPath}.${process.pid}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(nextSettings, null, 2), 'utf8');
    await fsp.rename(tmpPath, settingsPath);
    console.log('[APPLY] 全部部署步骤已完成！');
  } else {
    console.log('[DRY-RUN] 预演检查通过（未对目标目录或 settings.json 进行任何写入）。');
  }
}

const isDirectRun = Boolean(process.argv[1] && path.resolve(process.argv[1]) === __filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('部署脚本执行失败:', err);
    process.exitCode = 1;
  });
}
