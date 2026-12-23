'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BUILTIN_PACKS_DIR = path.resolve(__dirname, '..', 'packs');
const VALID_HOOK_STAGES = new Set([
  'enrichContext',
  'afterRecognize',
  'beforePlan',
  'afterPlan',
  'beforeExpand',
  'afterExpand',
]);

const registeredHooks = {
  enrichContext: [],
  afterRecognize: [],
  beforePlan: [],
  afterPlan: [],
  beforeExpand: [],
  afterExpand: [],
};

function registerHook(stage, fn) {
  if (!VALID_HOOK_STAGES.has(stage)) {
    throw new Error(`不支持的扩展钩子阶段: ${stage}`);
  }
  if (typeof fn !== 'function') {
    throw new Error('钩子处理函数必须是 function');
  }
  registeredHooks[stage].push(fn);
  return () => {
    const idx = registeredHooks[stage].indexOf(fn);
    if (idx !== -1) registeredHooks[stage].splice(idx, 1);
  };
}

async function runHooks(stage, initialPayload, context = {}) {
  if (!VALID_HOOK_STAGES.has(stage)) return initialPayload;
  let current = initialPayload;
  for (const fn of registeredHooks[stage]) {
    const next = await fn(current, context);
    if (next !== undefined && next !== null) current = next;
  }
  return current;
}

function scanPacksInDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const results = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const packJsonPath = path.join(dirPath, ent.name, 'pack.json');
    if (!fs.existsSync(packJsonPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(packJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        results.push({
          id: String(parsed.id || ent.name),
          name: String(parsed.name || ent.name),
          dir: path.join(dirPath, ent.name),
          card_aliases: Array.isArray(parsed.card_aliases) ? parsed.card_aliases.map(String) : [],
          characters: Array.isArray(parsed.characters) ? parsed.characters : [],
          wardrobe_hints: Array.isArray(parsed.wardrobe_hints) ? parsed.wardrobe_hints : [],
          location_hints: Array.isArray(parsed.location_hints) ? parsed.location_hints : [],
          prompt_addendum: String(parsed.prompt_addendum || ''),
        });
      }
    } catch {
      // ignore invalid pack.json
    }
  }
  return results;
}

function loadAvailablePacks(userCineframeDir = '') {
  const builtinPacks = scanPacksInDir(BUILTIN_PACKS_DIR);
  const userPacksDir = userCineframeDir ? path.join(userCineframeDir, 'packs') : '';
  const userPacks = scanPacksInDir(userPacksDir);

  const byId = new Map();
  for (const p of builtinPacks) byId.set(p.id, p);
  for (const p of userPacks) byId.set(p.id, p);
  return Array.from(byId.values());
}

function findMatchingPacks({ cardName = '', cardSlug = '', userCineframeDir = '' } = {}) {
  const packs = loadAvailablePacks(userCineframeDir);
  const keys = [cardName, cardSlug].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
  if (!keys.length) return [];

  return packs.filter((pack) => {
    const aliases = pack.card_aliases.map((a) => a.trim().toLowerCase()).filter(Boolean);
    if (aliases.includes('*')) return true;
    return keys.some((k) => aliases.some((a) => k.includes(a) || a.includes(k)));
  });
}

function applyPacksToArchive(cardArchive, packs = []) {
  if (!packs.length) return cardArchive;
  const cloned = JSON.parse(JSON.stringify(cardArchive || { characters: [] }));
  if (!Array.isArray(cloned.characters)) cloned.characters = [];

  for (const pack of packs) {
    for (const pChar of pack.characters) {
      if (!pChar || !pChar.name) continue;
      const pName = String(pChar.name).trim().toLowerCase();
      const idx = cloned.characters.findIndex((c) => {
        const names = [c.name, ...(c.aliases || [])].map((n) => String(n || '').trim().toLowerCase());
        return names.includes(pName);
      });
      if (idx === -1) {
        cloned.characters.push(Object.assign({ locked: true }, pChar));
      } else if (!cloned.characters[idx].locked) {
        cloned.characters[idx] = Object.assign({}, cloned.characters[idx], pChar, { locked: true });
      }
    }
  }
  return cloned;
}

function buildPackContextAddendum(packs = []) {
  if (!packs.length) return '';
  const blocks = [];
  for (const p of packs) {
    const lines = [`[扩展包: ${p.name}]`];
    if (p.wardrobe_hints.length) lines.push(`专属衣橱参考: ${p.wardrobe_hints.join(' | ')}`);
    if (p.location_hints.length) lines.push(`专属地点词参考: ${p.location_hints.join(' | ')}`);
    if (p.prompt_addendum) lines.push(p.prompt_addendum);
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

module.exports = {
  BUILTIN_PACKS_DIR,
  registerHook,
  runHooks,
  loadAvailablePacks,
  findMatchingPacks,
  applyPacksToArchive,
  buildPackContextAddendum,
};
