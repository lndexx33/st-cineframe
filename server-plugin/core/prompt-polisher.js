'use strict';

const { splitTopLevelSegments } = require('./dialect-compiler');
const { extractCharacterNameKeys, buildPlayerKeySet } = require('./schema-guard');

/* ============================================================================
 * 1. 基础分词与权重外壳工具（完全保持 NAI :: / {} / [] 无损）
 * ============================================================================ */

function normalizeTagText(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wordRe(s) {
  return new RegExp(`(?:^|\\s)${escapeRe(normalizeTagText(s))}(?:$|\\s)`);
}

function parseSingleSegment(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;

  const dd = /^(-?\d+(?:\.\d+)?)?::([\s\S]*?)::$/.exec(s);
  if (dd) {
    const wRaw = dd[1];
    const weight = wRaw != null && wRaw !== '' ? Number(wRaw) : 1;
    return {
      raw: s,
      tag: dd[2].trim().replace(/,+$/, ''),
      weight: Number.isFinite(weight) ? weight : 1,
      weightRaw: wRaw || '',
      doubleColon: true,
    };
  }

  // 仅识别正规 SD 权重语法 (tag:1.25)，保护 ask_(askzy) 等合法括号
  const sd = /^\(([^()]+):(-?\d+(?:\.\d+)?)\)$/.exec(s);
  if (sd) {
    const weight = Number(sd[2]);
    return {
      raw: s,
      tag: sd[1].trim(),
      weight: Number.isFinite(weight) ? weight : 1,
      sdSyntax: true,
    };
  }

  const braces = /^(\{+)([\s\S]*?)(\}+)$/.exec(s);
  if (braces && braces[1].length === braces[3].length) {
    return {
      raw: s,
      tag: braces[2].trim(),
      weight: Math.pow(1.05, braces[1].length),
      braceOpen: braces[1],
      braceClose: braces[3],
    };
  }

  const brackets = /^(\[+)([\s\S]*?)(\]+)$/.exec(s);
  if (brackets && brackets[1].length === brackets[3].length) {
    return {
      raw: s,
      tag: brackets[2].trim(),
      weight: Math.pow(0.95, brackets[1].length),
      bracketOpen: brackets[1],
      bracketClose: brackets[3],
    };
  }

  return {
    raw: s,
    tag: s,
    weight: 1,
  };
}

function bareTagText(seg) {
  const parsed = parseSingleSegment(seg);
  return parsed ? parsed.tag.trim() : '';
}

function bareNorm(seg) {
  return normalizeTagText(bareTagText(seg));
}

function describeBlock(parsed) {
  if (!parsed) return null;
  if (parsed.doubleColon) return { kind: 'dd', prefix: `${parsed.weightRaw}::`, suffix: '::' };
  if (parsed.braceOpen) return { kind: 'brace', open: parsed.braceOpen, close: parsed.braceClose };
  if (parsed.bracketOpen) return { kind: 'bracket', open: parsed.bracketOpen, close: parsed.bracketClose };
  if (parsed.sdSyntax) return { kind: 'dd', prefix: `${parsed.weight}::`, suffix: '::' };
  return null;
}

function wrapBlock(block, keptParts) {
  const body = keptParts.join(', ');
  if (!block) return body;
  if (block.kind === 'dd') return `${block.prefix}${body}${block.suffix}`;
  if (block.kind === 'brace') return `${block.open}${body}${block.close}`;
  if (block.kind === 'bracket') return `${block.open}${body}${block.close}`;
  return body;
}

/* ============================================================================
 * 2. 16+ 簇标签互斥矩阵（提纯自 tag-conflict.mjs，新增袖长互斥，无损权重外壳）
 * ============================================================================ */

const DRESS_PATTERN = {
  pattern: 'dress',
  not: [/(?:^|\s)dress (?:shirts?|pants|shoes|uniforms?|code)(?:$|\s)/],
};

const HAIR_NOT_ACCESSORY = / hair (?:ribbons?|bows?|ornaments?|clips?|pins?|ties?|accessor(?:y|ies)|sticks?|forks?|rollers?|curlers?|bands?)(?:$| )/;
const hairColorMatcher = (color) => ({ pattern: `${color} hair`, not: [HAIR_NOT_ACCESSORY] });

const HAIR_COLORS_LIST = [
  'blonde', 'black', 'brown', 'silver', 'white', 'red',
  'blue', 'pink', 'purple', 'green', 'orange', 'grey', 'gray',
];
const HAIR_COLOR_PATTERNS = HAIR_COLORS_LIST.map(hairColorMatcher);

const EYE_COLORS_LIST = [
  'red eyes', 'blue eyes', 'amber eyes', 'yellow eyes', 'green eyes', 'purple eyes',
  'brown eyes', 'pink eyes', 'black eyes', 'grey eyes', 'gray eyes',
];

const ONE_PIECE_GOWN = [
  DRESS_PATTERN,
  'evening gown',
  'cheongsam',
  { pattern: 'qipao', key: 'cheongsam' },
];

const ONE_PIECE_ALL = [
  ...ONE_PIECE_GOWN,
  'bodysuit',
  { pattern: 'leotard', key: 'bodysuit' },
  { pattern: 'one-piece swimsuit', key: 'one-piece swimsuit' },
  { pattern: 'one piece swimsuit', key: 'one-piece swimsuit' },
];

const TAG_CONFLICT_CLUSTERS = [
  {
    clusterId: 'hair_color',
    exemptions: { suppress: ['multicolored hair', 'two-tone hair', 'gradient hair'] },
    rules: [{ within: HAIR_COLOR_PATTERNS }],
  },
  {
    clusterId: 'hair_length',
    rules: [{
      within: [
        { pattern: /(?:^|\s)very short(?:\s+[a-z-]+){0,3}\s+hair(?:$|\s)/, not: [HAIR_NOT_ACCESSORY], key: 'very short hair' },
        { pattern: /(?:^|\s)short(?:\s+[a-z-]+){0,3}\s+hair(?:$|\s)/, not: [HAIR_NOT_ACCESSORY], key: 'short hair' },
        { pattern: /(?:^|\s)medium(?:\s+[a-z-]+){0,3}\s+hair(?:$|\s)/, not: [HAIR_NOT_ACCESSORY], key: 'medium hair' },
        { pattern: /(?:^|\s)long(?:\s+[a-z-]+){0,3}\s+hair(?:$|\s)/, not: [HAIR_NOT_ACCESSORY], key: 'long hair' },
        { pattern: /(?:^|\s)very long(?:\s+[a-z-]+){0,3}\s+hair(?:$|\s)/, not: [HAIR_NOT_ACCESSORY], key: 'very long hair' },
        { pattern: /(?:^|\s)absurdly long(?:\s+[a-z-]+){0,3}\s+hair(?:$|\s)/, not: [HAIR_NOT_ACCESSORY], key: 'absurdly long hair' },
      ],
    }],
  },
  {
    clusterId: 'eye_color',
    exemptions: { suppress: ['heterochromia'] },
    rules: [{ within: EYE_COLORS_LIST }],
  },
  {
    clusterId: 'outfit_layer',
    rules: [
      { a: ONE_PIECE_GOWN, b: ['pants', 'jeans'] },
      { a: ONE_PIECE_ALL, b: ['shirt', 'blouse'] },
      { within: ONE_PIECE_ALL },
    ],
  },
  {
    clusterId: 'sleeve_length',
    rules: [{
      a: ['sleeveless', 'sleeveless dress', 'sleeveless shirt', 'sleeveless top'],
      b: ['long sleeves'],
    }],
  },
  {
    clusterId: 'legwear',
    rules: [
      {
        a: ['barefoot', 'no socks'],
        b: ['pantyhose', 'tights', 'thighhighs', 'thigh highs', 'stockings', 'knee highs', 'knee socks', 'ankle socks', 'socks'],
      },
      {
        within: [
          'pantyhose', 'tights', 'thighhighs', { pattern: 'thigh highs', key: 'thighhighs' }, 'stockings',
          'knee highs', { pattern: 'knee socks', key: 'knee highs' }, { pattern: 'knee high socks', key: 'knee highs' }, 'ankle socks',
        ],
      },
    ],
  },
  {
    clusterId: 'footwear',
    rules: [
      {
        a: ['barefoot', 'no shoes'],
        b: ['high heels', 'heels', 'mary janes', 'sneakers', 'sandals', 'loafers', 'boots', 'shoes', 'ballet flats', 'slippers'],
      },
      {
        within: ['high heels', { pattern: 'heels', key: 'high heels' }, 'mary janes', 'sneakers', 'sandals', 'loafers', 'boots', 'ballet flats', 'slippers'],
      },
    ],
  },
  {
    clusterId: 'swimwear_underwear',
    rules: [
      {
        within: [
          'bikini', { pattern: 'micro bikini', key: 'bikini' },
          'one-piece swimsuit', { pattern: 'one piece swimsuit', key: 'one-piece swimsuit' },
          'competition swimsuit', 'school swimsuit',
        ],
      },
      { a: ['no panties', 'bottomless'], b: ['panties'] },
      { a: ['no panties', 'bottomless'], b: ['skirt'] },
    ],
  },
  {
    clusterId: 'breast_size',
    rules: [{
      within: ['flat chest', 'small breasts', 'medium breasts', 'large breasts', 'huge breasts', 'gigantic breasts'],
    }],
  },
  {
    clusterId: 'pregnancy_belly',
    strategy: 'groups',
    groups: [
      { name: 'flat', patterns: ['flat stomach', 'abs'], conflictsWith: ['t1', 't2', 't3', 't4'] },
      { name: 't1', patterns: ['slight pregnant belly'], conflictsWith: ['flat', 't2', 't3', 't4'] },
      { name: 't2', patterns: ['pregnant belly', 'pregnant'], conflictsWith: ['flat', 't1', 't3', 't4'] },
      { name: 't3', patterns: ['large pregnant belly', 'big pregnant belly'], conflictsWith: ['flat', 't1', 't2', 't4'] },
      { name: 't4', patterns: ['huge pregnant belly'], conflictsWith: ['flat', 't1', 't2', 't3'] },
    ],
  },
  {
    clusterId: 'skin_tone',
    strategy: 'groups',
    groups: [
      { name: 'light', patterns: ['pale skin', 'fair skin', 'light skin'], conflictsWith: ['dark', 'tan', 'blue', 'purple', 'green', 'grey'] },
      { name: 'dark', patterns: ['dark skin'], conflictsWith: ['light', 'blue', 'purple', 'green', 'grey'] },
      { name: 'tan', patterns: ['tan', 'gyaru'], conflictsWith: ['light'] },
      { name: 'blue', patterns: ['blue skin'], conflictsWith: ['light', 'dark', 'purple', 'green', 'grey'] },
      { name: 'purple', patterns: ['purple skin'], conflictsWith: ['light', 'dark', 'blue', 'green', 'grey'] },
      { name: 'green', patterns: ['green skin'], conflictsWith: ['light', 'dark', 'blue', 'purple', 'grey'] },
      { name: 'grey', patterns: ['grey skin', 'gray skin'], conflictsWith: ['light', 'dark', 'blue', 'purple', 'green'] },
    ],
  },
  {
    clusterId: 'setting_inout',
    strategy: 'groups',
    groups: [
      { name: 'indoor', patterns: ['indoors', 'indoor'], conflictsWith: ['outdoor'] },
      { name: 'outdoor', patterns: ['outdoors', 'outdoor'], conflictsWith: ['indoor'] },
    ],
  },
  {
    clusterId: 'lighting_time',
    strategy: 'groups',
    groups: [
      { name: 'day', patterns: ['day', 'daytime', 'sunlight'], conflictsWith: ['night'] },
      {
        name: 'night',
        patterns: [
          'night', 'nighttime', 'night sky', 'midnight', 'moonlight', 'moonlit',
          'starry sky', 'starry night', 'darkness', 'dark lighting', 'dim lighting',
        ],
        conflictsWith: ['day'],
      },
    ],
  },
  {
    clusterId: 'subject_count',
    exemptions: { suppress: ['solo focus'] },
    rules: [{
      a: ['solo'],
      b: [/^(?:[2-9]\d*\+?|multiple)\s*(?:girls?|boys?|people|characters?)$/, 'duo', 'trio', 'group', 'crowd'],
    }],
  },
  {
    clusterId: 'framing_pov',
    rules: [
      { a: ['full body'], b: ['portrait', 'close-up', 'closeup', 'close up', 'extreme close-up', 'extreme closeup'] },
      { a: ['from above'], b: ['from below'] },
    ],
  },
  {
    clusterId: 'pose_posture',
    strategy: 'groups',
    groups: [
      { name: 'standing', patterns: ['standing'], conflictsWith: ['sitting', 'reclining'] },
      { name: 'sitting', patterns: ['sitting'], conflictsWith: ['standing', 'reclining'] },
      { name: 'reclining', patterns: ['lying', 'on back', 'on stomach', 'on side', 'all fours', 'on all fours', 'kneeling'], conflictsWith: ['standing', 'sitting'] },
    ],
  },
  {
    clusterId: 'pregnancy_safety',
    rules: [{
      a: ['slight pregnant belly', 'pregnant belly', 'pregnant', 'large pregnant belly', 'huge pregnant belly'],
      b: ['on stomach', 'prone bone', 'mating press', 'facing down'],
    }],
  },
];

const isPatternObject = (p) => Boolean(p) && typeof p === 'object' && !(p instanceof RegExp);

function patternKeyOf(pattern) {
  if (pattern instanceof RegExp) return pattern.source;
  if (isPatternObject(pattern)) return normalizeTagText(pattern.key || pattern.pattern);
  return normalizeTagText(pattern);
}

function compileMatcher(pattern) {
  const key = patternKeyOf(pattern);
  if (isPatternObject(pattern)) {
    const include = pattern.pattern instanceof RegExp ? pattern.pattern : wordRe(pattern.pattern);
    const excludes = (pattern.not || []).map((x) => (x instanceof RegExp ? x : wordRe(x)));
    return {
      key,
      test: (norm) => {
        const m = include.exec(norm);
        if (!m) return 0;
        return excludes.some((re) => re.test(norm)) ? 0 : m[0].length;
      },
    };
  }
  const re = pattern instanceof RegExp ? pattern : wordRe(pattern);
  return {
    key,
    test: (norm) => {
      const m = re.exec(norm);
      return m ? m[0].length : 0;
    },
  };
}

// 预编译全部 17 簇匹配器，避免运行时反复构建 RegExp（确保单帧精修 <1ms）
const COMPILED_CLUSTERS = TAG_CONFLICT_CLUSTERS.map((c) => {
  const ex = c.exemptions || {};
  return {
    clusterId: c.clusterId,
    strategy: c.strategy,
    suppressMatchers: (ex.suppress || []).map(compileMatcher),
    groups: (c.groups || []).map((g) => ({
      name: g.name,
      conflictsWith: g.conflictsWith,
      matchers: (g.patterns || []).map(compileMatcher),
    })),
    rules: (c.rules || []).map((r) => ({
      withinMatchers: r.within ? r.within.map(compileMatcher) : null,
      aMatchers: r.a ? r.a.map(compileMatcher) : null,
      bMatchers: r.b ? r.b.map(compileMatcher) : null,
    })),
  };
});

const PROSE_CONNECTOR_RE = /\b(?:while|as|beside|behind|across|next to|in front of|looking at|with|on the|against|toward|towards|into|onto|holding|wearing|leaning|resting|turning|reaching)\b/i;

function isNaturalProseSegment(normText) {
  const s = normalizeTagText(normText);
  if (!s) return false;
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length >= 5) return true;
  if (words.length >= 3 && PROSE_CONNECTOR_RE.test(s)) return true;
  return false;
}

function collectConflictItems(text) {
  const tokens = splitTopLevelSegments(String(text == null ? '' : text));
  const items = [];
  const tokenParts = new Map();

  tokens.forEach((rawOuter, index) => {
    const p = parseSingleSegment(rawOuter);
    if (!p || p.weight < 0) return;
    const bare = String(p.tag || '').trim();
    if (!bare) return;

    const innerParts = splitTopLevelSegments(bare).map((s) => s.trim()).filter(Boolean);
    if (innerParts.length > 1) {
      const block = describeBlock(p);
      tokenParts.set(index, { parts: innerParts, block });
      innerParts.forEach((sub, innerIndex) => {
        const norm = normalizeTagText(sub);
        items.push({
          raw: sub,
          bare: sub,
          norm,
          isProse: isNaturalProseSegment(norm),
          weight: p.weight,
          index,
          innerIndex,
        });
      });
      return;
    }

    const norm = normalizeTagText(bare);
    items.push({
      raw: rawOuter,
      bare,
      norm,
      isProse: isNaturalProseSegment(norm),
      weight: p.weight,
      index,
      innerIndex: -1,
    });
  });

  return { tokens, items, tokenParts };
}

function matchConflictItems(items, matchers) {
  const out = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const it = items[idx];
    let best = null;
    for (let mIdx = 0; mIdx < matchers.length; mIdx += 1) {
      const m = matchers[mIdx];
      const len = m.test(it.norm);
      if (len && (!best || len > best.len)) best = { key: m.key, len };
    }
    if (best) out.push({ ...it, canonical: best.key });
  }
  return out;
}

function buildProtectedSet(protectedTags = []) {
  const set = new Set();
  for (const raw of (Array.isArray(protectedTags) ? protectedTags : [])) {
    for (const seg of splitTopLevelSegments(String(raw || ''))) {
      const parsed = parseSingleSegment(seg);
      if (!parsed || parsed.weight < 0) continue;
      for (const sub of splitTopLevelSegments(parsed.tag)) {
        const norm = normalizeTagText(sub);
        if (norm) set.add(norm);
      }
    }
  }
  return set;
}

function groupsConflict(ga, gb) {
  if (!ga || !gb || ga.name === gb.name) return false;
  const aList = Array.isArray(ga.conflictsWith) ? ga.conflictsWith : [];
  const bList = Array.isArray(gb.conflictsWith) ? gb.conflictsWith : [];
  return aList.includes(gb.name) || bList.includes(ga.name);
}

function pickKeeper(involved, isProtected) {
  const protectedHits = involved.filter(isProtected);
  if (protectedHits.length > 0) {
    return protectedHits.slice().sort((a, b) => (b.weight - a.weight) || (a.index - b.index) || (a.innerIndex - b.innerIndex))[0];
  }
  return involved.slice().sort((a, b) => (b.weight - a.weight) || (a.index - b.index) || (a.innerIndex - b.innerIndex))[0];
}

function resolveSingleCluster(parsedState, srcText, cluster, protectedSet) {
  const { tokens, items, tokenParts } = parsedState;
  if (!items.length) return { text: srcText, removed: 0 };

  if (cluster.suppressMatchers.length > 0) {
    const suppressed = items.some((it) => cluster.suppressMatchers.some((m) => m.test(it.norm) > 0));
    if (suppressed) return { text: srcText, removed: 0 };
  }

  const isProtected = (it) => protectedSet.has(it.norm);
  const itemKey = (it) => `${it.index}|${it.innerIndex}|${it.raw}`;
  const removedKeys = new Set();
  const involvedByToken = new Map();

  const markInvolved = (list) => {
    for (const it of list) {
      const arr = involvedByToken.get(it.index) || [];
      if (!arr.some((x) => itemKey(x) === itemKey(it))) arr.push(it);
      involvedByToken.set(it.index, arr);
    }
  };

  if (cluster.strategy === 'groups') {
    const active = cluster.groups
      .map((g) => ({ g, hits: matchConflictItems(items, g.matchers) }))
      .filter((x) => x.hits.length);
    if (active.length < 2) return { text: srcText, removed: 0 };

    const conflictPairs = [];
    for (let i = 0; i < active.length; i += 1) {
      for (let j = i + 1; j < active.length; j += 1) {
        if (groupsConflict(active[i].g, active[j].g)) {
          conflictPairs.push([active[i], active[j]]);
        }
      }
    }
    if (!conflictPairs.length) return { text: srcText, removed: 0 };

    const allHits = active.flatMap((x) => x.hits);
    const keeper = pickKeeper(allHits, isProtected);
    const keeperGroup = active.find((x) => x.hits.some((h) => itemKey(h) === itemKey(keeper)));
    for (const grp of active) {
      if (grp === keeperGroup || !groupsConflict(keeperGroup.g, grp.g)) continue;
      for (const it of grp.hits) {
        // 绝不因双动作/多主体同句让 keeper 自身或 T5 自然语言长句陪葬蒸发
        if (itemKey(it) === itemKey(keeper) || isProtected(it) || it.isProse) continue;
        removedKeys.add(itemKey(it));
      }
    }
    markInvolved(allHits);
  } else {
    for (const rule of cluster.rules) {
      if (rule.withinMatchers) {
        const hits = matchConflictItems(items, rule.withinMatchers);
        if (hits.length < 2) continue;
        const distinctKeys = new Set(hits.map((it) => it.canonical));
        if (distinctKeys.size < 2) continue;
        const keeper = pickKeeper(hits, isProtected);
        for (const it of hits) {
          if (itemKey(it) === itemKey(keeper) || isProtected(it) || it.isProse || it.canonical === keeper.canonical) continue;
          removedKeys.add(itemKey(it));
        }
        markInvolved(hits);
        continue;
      }

      const a = matchConflictItems(items, rule.aMatchers || []);
      if (!a.length) continue;
      const aKeys = new Set(a.map(itemKey));
      const b = matchConflictItems(items, rule.bMatchers || []).filter((it) => !aKeys.has(itemKey(it)));
      if (!b.length) continue;

      const combined = [...a, ...b];
      const keeper = pickKeeper(combined, isProtected);
      const keeperInA = a.some((it) => itemKey(it) === itemKey(keeper));
      const losers = keeperInA ? b : a;
      for (const it of losers) {
        if (itemKey(it) === itemKey(keeper) || isProtected(it) || it.isProse) continue;
        removedKeys.add(itemKey(it));
      }
      markInvolved(combined);
    }
  }

  if (removedKeys.size === 0) return { text: srcText, removed: 0 };

  const drop = new Set();
  const rewrite = new Map();
  involvedByToken.forEach((list, index) => {
    const partsInfo = tokenParts.get(index);
    if (!partsInfo) {
      if (list.some((it) => !it.isProse && removedKeys.has(itemKey(it)))) drop.add(index);
      return;
    }
    const keptParts = partsInfo.parts.filter((_, innerIndex) => {
      const hit = list.find((it) => it.innerIndex === innerIndex);
      return !(hit && !hit.isProse && removedKeys.has(itemKey(hit)));
    });
    if (!keptParts.length) drop.add(index);
    else if (keptParts.length !== partsInfo.parts.length) rewrite.set(index, wrapBlock(partsInfo.block, keptParts));
  });

  const out = [];
  tokens.forEach((raw, index) => {
    if (drop.has(index)) return;
    out.push(rewrite.has(index) ? rewrite.get(index) : raw);
  });

  return { text: out.join(', '), removed: removedKeys.size };
}

function resolveTagConflictsDetailed(rawPrompt, { protectedTags = [] } = {}) {
  let current = String(rawPrompt == null ? '' : rawPrompt).trim();
  if (!current) return { prompt: '', resolved: 0 };

  const protectedSet = buildProtectedSet(protectedTags);
  let resolved = 0;
  let parsedState = collectConflictItems(current);

  for (let i = 0; i < COMPILED_CLUSTERS.length; i += 1) {
    const res = resolveSingleCluster(parsedState, current, COMPILED_CLUSTERS[i], protectedSet);
    if (res.removed > 0) {
      current = res.text;
      resolved += res.removed;
      parsedState = collectConflictItems(current);
    }
  }

  return { prompt: current, resolved };
}

/**
 * 16+ 簇标签互斥冲突消解（对外导出签名）
 * @param {string} rawPrompt
 * @param {{ protectedTags?: string[] }} [options]
 * @returns {string}
 */
function resolveTagConflicts(rawPrompt, { protectedTags = [] } = {}) {
  return resolveTagConflictsDetailed(rawPrompt, { protectedTags }).prompt;
}

/* ============================================================================
 * 3. 角色档案匹配与 DNA 强制锁死 / POV 去五官保护
 * ============================================================================ */

function findArchiveCharacter(name, cardArchive) {
  const queryKeys = extractCharacterNameKeys(name);
  if (queryKeys.length === 0 || !cardArchive || typeof cardArchive !== 'object') return null;
  const querySet = new Set(queryKeys);

  const list = Array.isArray(cardArchive.characters) ? cardArchive.characters : [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const names = [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])]
      .flatMap((n) => extractCharacterNameKeys(n));
    if (names.some((k) => querySet.has(k))) return c;
  }

  const persona = cardArchive.user_persona || (cardArchive.player ? {
    name: cardArchive.player.name,
    gender: cardArchive.player.gender,
    dna: cardArchive.player.appearance || cardArchive.player.dna,
    accessories: cardArchive.player.accessories || '',
    default_uc: cardArchive.player.default_uc || '',
    default_mode: cardArchive.player.framePreference,
  } : null);
  const personaHidden = Boolean(
    persona && (
      persona.default_mode === 'hidden'
      || persona.default_mode === 'none'
      || cardArchive.player?.enabled === false
      || cardArchive.player?.framePreference === 'hidden'
      || cardArchive.player?.framePreference === 'none'
    ),
  );

  if (persona && !personaHidden) {
    const pKeys = buildPlayerKeySet(cardArchive);
    if (Array.isArray(persona.aliases)) {
      for (const a of persona.aliases) {
        for (const k of extractCharacterNameKeys(a)) pKeys.add(k);
      }
    }
    if (queryKeys.some((k) => pKeys.has(k))) return persona;
  }

  return null;
}

const PERSON_HEAD_STRIP_RE = /^(?:1girl|1boy|solo|duo|trio|group|couple|girl|boy|woman|man|(?:[2-9]\d*\+?|multiple)\s*(?:girls?|boys?|people|characters?))$/i;
const SUBJECT_HEAD_RE = /^(?:1girl|1boy|girl|boy|woman|man)$/i;

const CN_EXPLICIT_LOCK_TAG_MAP = [
  [/金丝眼镜|细框眼镜|半框眼镜|眼镜/, ['glasses']],
  [/墨镜|太阳镜/, ['sunglasses']],
  [/独眼罩|单眼罩|眼罩/, ['eyepatch']],
  [/蒙眼|眼布/, ['blindfold']],
  [/泪痣/, ['mole under eye']],
  [/伤疤|疤痕|刀疤/, ['scar']],
  [/雀斑/, ['freckles']],
  [/雨伞|撑伞|打伞|油纸伞|阳伞/, ['umbrella']],
  [/长剑|佩剑|拔剑|握剑|持剑/, ['sword', 'holding sword']],
  [/短剑|匕首/, ['dagger']],
  [/太刀|武士刀|握刀|长刀/, ['katana']],
  [/手枪|枪械|持枪/, ['gun', 'holding gun']],
  [/法杖|魔杖/, ['staff', 'wand']],
  [/草帽/, ['straw hat']],
  [/贝雷帽/, ['beret']],
  [/兜帽/, ['hood']],
  [/帽子|礼帽/, ['hat']],
  [/发簪|玉簪|步摇/, ['hairpin']],
  [/发卡|发夹/, ['hairclip']],
  [/蝴蝶结|发带/, ['hair ribbon']],
  [/赤足|光脚|裸足/, ['barefoot']],
  [/连裤袜|丝袜/, ['pantyhose']],
  [/黑丝/, ['black pantyhose']],
  [/白丝/, ['white pantyhose']],
  [/过膝袜|长筒袜/, ['thighhighs']],
  [/短袜/, ['socks']],
  [/孕肚|大肚|怀孕/, ['pregnant', 'pregnant belly']],
  [/耳环|耳坠|耳饰/, ['earrings']],
  [/口罩|面罩/, ['mask']],
  [/轮椅/, ['wheelchair']],
  [/项圈|颈环/, ['choker', 'collar']],
  [/手铐/, ['handcuffs']],
  [/围裙/, ['apron']],
  [/围巾/, ['scarf']],
  [/手套/, ['gloves']],
  [/淋湿|湿衣|湿透/, ['wet clothes']],
  [/湿发/, ['wet hair']],
  [/流泪|落泪|泪水/, ['tears']],
  [/脸红|绯红/, ['blush']],
  [/香烟|抽烟|叼烟/, ['cigarette']],
  [/茶杯|端杯/, ['teacup', 'holding cup']],
  [/咖啡杯/, ['coffee mug', 'holding cup']],
  [/怀表/, ['pocket watch']],
  [/书本|捧书|看书/, ['book', 'holding book']],
  [/信纸|信笺|信封/, ['letter']],
  [/翅膀|羽翼/, ['wings']],
  [/龙角|恶魔角|鹿角/, ['horns']],
  [/兽耳|狐耳|猫耳/, ['animal ears']],
  [/尾巴/, ['tail']],
  [/绷带|纱布/, ['bandages']],
  [/戒指/, ['ring']],
  [/耳机/, ['headphones']],
  [/灯笼|提灯/, ['lantern']],
  [/折扇|团扇/, ['hand fan']],
];

function extractBareLeaves(text) {
  const leaves = [];
  for (const seg of splitTopLevelSegments(String(text || ''))) {
    const parsed = parseSingleSegment(seg);
    if (!parsed || parsed.weight < 0) continue;
    for (const sub of splitTopLevelSegments(parsed.tag)) {
      const norm = normalizeTagText(sub);
      if (norm) leaves.push(norm);
    }
  }
  return leaves;
}

function extractExplicitLockEnglishTags(explicitLocks) {
  const items = Array.isArray(explicitLocks)
    ? explicitLocks
    : (typeof explicitLocks === 'string' ? explicitLocks.split(/[,，、;；\n]+/) : []);
  const out = [];
  const seen = new Set();
  const pushTag = (rawTag) => {
    const clean = normalizeTagText(rawTag);
    if (clean && clean.length >= 2 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const raw of items) {
    const text = String(raw || '');
    const matches = text.match(/[a-zA-Z0-9][a-zA-Z0-9_\s'-]{1,40}/g) || [];
    for (const m of matches) {
      pushTag(m);
    }
    if (/[\u4e00-\u9fff]/.test(text)) {
      for (const [re, tags] of CN_EXPLICIT_LOCK_TAG_MAP) {
        if (re.test(text)) {
          for (const t of tags) pushTag(t);
        }
      }
    }
  }
  return out;
}

const POV_STRIP_HAIR_COLOR_RE = new RegExp(`^(?:${HAIR_COLORS_LIST.join('|')})\\s+hair$`, 'i');
const POV_STRIP_EYE_COLOR_RE = new RegExp(`^(?:${EYE_COLORS_LIST.join('|')})$`, 'i');
const POV_STRIP_EXACT_RE = /^(?:very short hair|short hair|medium hair|long hair|very long hair|absurdly long hair|hair over shoulder|hair over one eye|hair between eyes|floating hair|wind-blown hair|messy hair|wavy hair|curly hair|straight hair|spiky hair|drill hair|ponytail|high ponytail|low ponytail|side ponytail|twintails|twin braids|braid|braids|french braid|hair bun|double bun|side bun|bob cut|hime cut|pixie cut|wolf cut|bangs|blunt bangs|swept bangs|parted bangs|crossed bangs|asymmetrical bangs|sidelocks|ahoge|antenna hair|multicolored hair|two-tone hair|gradient hair|heterochromia|mole under eye|freckles|long eyelashes|eyelashes|eyebrows|thick eyebrows|furrowed brow|almond eyes|sharp eyes|upturned eyes|downcast eyes|half-closed eyes|closed eyes|widened eyes|narrowed eyes|crescent eyes|bright eyes|glistening eyes|watery eyes|tsurime|tareme|sanpaku|constricted pupils|dilated pupils|heart-shaped pupils|looking at viewer|looking at another|looking back|sidelong glance|averted gaze|eye contact|face|oval face|round face|sharp jawline|chin|cheeks|rosy cheeks|lips|parted lips|biting lip|biting lower lip|glossy lips|lipstick|smile|gentle smile|smirk|frown|pout|blush|light blush|nose blush|full-face blush|makeup)$/i;
const POV_KEEP_HAIR_ACCESSORY_RE = /\b(?:hairpin|hair\s+ribbon|hair\s+clip|hair\s+bow|hair\s+ornament|hair\s+tie|hair\s+stick|hairband)\b/i;
const POV_AMBIENT_CONTEXT_RE = /\b(?:wind|breeze|blown|blowing|fluttering|drifting|sunlight|moonlight|rim light|lighting|light|shadow|glow|hand|hands|finger|fingers|wrist|arm|arms|shoulder|shoulders|sleeve|sleeves|collar|waist|skirt|dress|coat|shirt|cup|teacup|letter|book|umbrella|railing|desk|table|window|windowsill|rain|snow|petals|strand|strands)\b/i;
const POV_PURE_FACE_GAZE_RE = /\b(?:looking at viewer|eye contact|staring at viewer|oval face|round face|eyebrows|eyelashes|pupils|lips|chin|forehead|parted bangs|blunt bangs)\b/i;
const POV_GAZE_CLAUSE_RE = /\s*(?:while|and|with)\s+(?:looking at viewer|staring at viewer|making eye contact|eye contact|a gentle smile|smiling at viewer)\b[^,;.]*/gi;

function isPovHeadOrFaceFeature(normBare) {
  if (!normBare) return false;
  if (POV_KEEP_HAIR_ACCESSORY_RE.test(normBare)) return false;
  if (POV_STRIP_HAIR_COLOR_RE.test(normBare) || POV_STRIP_EYE_COLOR_RE.test(normBare)) return true;
  if (POV_STRIP_EXACT_RE.test(normBare)) return true;
  if (isNaturalProseSegment(normBare)) {
    if (POV_AMBIENT_CONTEXT_RE.test(normBare)) return false;
    return POV_PURE_FACE_GAZE_RE.test(normBare)
      || /(?:^|\s)(?:hair|bangs|ponytail|twintails|sidelocks|ahoge|eyes|eyelashes|eyebrows|pupils)(?:$|\s)/i.test(normBare);
  }
  if (/(?:^|\s)(?:hair|bangs|ponytail|twintails|sidelocks|ahoge|eyes|eyelashes|eyebrows|pupils)(?:$|\s)/i.test(normBare)) {
    return true;
  }
  return false;
}

function sanitizePovProseSegment(rawSeg) {
  const s = String(rawSeg || '').trim();
  if (!s) return { kept: '', stripped: 0 };
  const norm = normalizeTagText(s);
  if (isNaturalProseSegment(norm) && POV_AMBIENT_CONTEXT_RE.test(norm)) {
    const cleaned = s.replace(POV_GAZE_CLAUSE_RE, '').replace(/\s+/g, ' ').replace(/,\s*$/, '').trim();
    if (cleaned && cleaned !== s) {
      return { kept: cleaned, stripped: 1 };
    }
    return { kept: s, stripped: 0 };
  }
  if (isPovHeadOrFaceFeature(norm)) {
    return { kept: '', stripped: 1 };
  }
  return { kept: s, stripped: 0 };
}

function stripPovHeadTags(prompt) {
  const segs = splitTopLevelSegments(prompt);
  const kept = [];
  let strippedCount = 0;

  for (const seg of segs) {
    const parsed = parseSingleSegment(seg);
    if (!parsed) continue;
    const innerParts = splitTopLevelSegments(parsed.tag);
    if (innerParts.length > 1) {
      const subKept = [];
      for (const sub of innerParts) {
        const res = sanitizePovProseSegment(sub);
        strippedCount += res.stripped;
        if (res.kept) subKept.push(res.kept);
      }
      if (subKept.length) {
        kept.push(wrapBlock(describeBlock(parsed), subKept));
      }
      continue;
    }
    const res = sanitizePovProseSegment(parsed.tag);
    strippedCount += res.stripped;
    if (res.kept) {
      kept.push(res.kept === parsed.tag ? seg : wrapBlock(describeBlock(parsed), [res.kept]));
    }
  }

  // 确保包含 pov 与 head out of frame
  const currentBare = new Set(kept.flatMap(extractBareLeaves));
  const prefix = [];
  if (!currentBare.has('pov')) prefix.push('pov');
  if (!currentBare.has('head out of frame')) prefix.push('head out of frame');

  return {
    prompt: [...prefix, ...kept].join(', '),
    strippedCount,
  };
}

function enforceCharacterDnaLock(charObj, storyboardSub, cardArchive) {
  const name = String(charObj?.name || storyboardSub?.name || '').trim();
  const archiveChar = findArchiveCharacter(name, cardArchive);
  const presenceMode = storyboardSub?.presence_mode || charObj?.presence_mode || 'featured';
  const rawPrompt = String(charObj?.prompt ?? charObj?.char_caption ?? charObj?.caption ?? '').trim();

  if (presenceMode === 'pov_ambient') {
    const povRes = stripPovHeadTags(rawPrompt);
    const explicitProt = extractExplicitLockEnglishTags(storyboardSub?.explicit_locks || charObj?.explicit_locks);
    return {
      prompt: povRes.prompt,
      presenceMode,
      archiveChar,
      sbSub: storyboardSub || null,
      protectedTags: explicitProt,
      dnaInjectedCount: 0,
      povStrippedCount: povRes.strippedCount,
    };
  }

  const dnaRaw = String(archiveChar?.dna || archiveChar?.dnaTags || archiveChar?.appearance || '').trim();
  const accRaw = String(archiveChar?.accessories || '').trim();
  const rawLocks = [...splitTopLevelSegments(dnaRaw), ...splitTopLevelSegments(accRaw)];

  const promptBareSet = new Set(extractBareLeaves(rawPrompt));
  const missingSegments = [];
  const protectedTags = new Set(extractExplicitLockEnglishTags(storyboardSub?.explicit_locks || charObj?.explicit_locks));

  for (const seg of rawLocks) {
    const parsed = parseSingleSegment(seg);
    if (!parsed) continue;
    const subBares = splitTopLevelSegments(parsed.tag)
      .map((s) => normalizeTagText(s))
      .filter(Boolean);
    if (!subBares.length) continue;

    // 跳过人数头词和单独性别头词（避免重复插到后面）
    const nonHeadBares = subBares.filter((b) => !PERSON_HEAD_STRIP_RE.test(b));
    if (!nonHeadBares.length) continue;

    for (const b of nonHeadBares) protectedTags.add(b);

    const allPresent = nonHeadBares.every((b) => promptBareSet.has(b));
    if (!allPresent) {
      // 如果原片段是含人数头的复合段，剥除人数头后保留原权重
      if (nonHeadBares.length !== subBares.length) {
        const keptRawSubs = splitTopLevelSegments(parsed.tag).filter((s) => !PERSON_HEAD_STRIP_RE.test(normalizeTagText(s)));
        if (keptRawSubs.length) {
          missingSegments.push(wrapBlock(describeBlock(parsed), keptRawSubs));
        }
      } else {
        missingSegments.push(seg.trim());
      }
      for (const b of nonHeadBares) promptBareSet.add(b);
    }
  }

  let finalPrompt = rawPrompt;
  if (missingSegments.length > 0) {
    const segs = splitTopLevelSegments(rawPrompt);
    const headIdx = segs.findIndex((s) => SUBJECT_HEAD_RE.test(bareNorm(s)));
    if (headIdx >= 0) {
      segs.splice(headIdx + 1, 0, ...missingSegments);
      finalPrompt = segs.join(', ');
    } else {
      const gender = String(charObj?.gender || archiveChar?.gender || storyboardSub?.gender || '').trim().toLowerCase();
      const head = gender === 'male' ? 'boy' : (gender === 'female' ? 'girl' : '');
      finalPrompt = [head, ...missingSegments, ...segs].filter(Boolean).join(', ');
    }
  }

  return {
    prompt: finalPrompt,
    presenceMode,
    archiveChar,
    sbSub: storyboardSub || null,
    protectedTags: Array.from(protectedTags),
    dnaInjectedCount: missingSegments.length,
    povStrippedCount: 0,
  };
}

/* ============================================================================
 * 4. 人数 × 景别防糊脸校准与单多人一致性
 * ============================================================================ */

const ZERO_CHAR_STRIP_RE = /^(?:solo|1girl|1boy|(?:[2-9]\d*\+?|multiple)\s*(?:girls?|boys?|people|characters?)|duo|trio|group|couple)$/i;
const SINGLE_CHAR_STRIP_RE = /^(?:duo|trio|group|couple|(?:[2-9]\d*\+?|multiple)\s*(?:girls?|boys?|people|characters?))$/i;
const EXPLICIT_GROUP_CONTEXT_RE = /\b(?:(?:[1-9]\d*\+?|multiple)\s*(?:boys?|males?|men|guys?)|threesome|gangbang|group(?:\s+sex)?|orgy|crowd|faceless\s+males?|mmf|disembodied|surrounded\s+by)\b/i;
const EXTREME_CLOSEUP_RE = /^extreme\s*close-?up$/i;
const ANY_CLOSEUP_RE = /^(?:extreme\s*)?close-?up$/i;
const NON_HUMAN_NAME_RE = /^(?:horse|dog|stallion|canine|animal|beast|monster|tentacle|cat|puppy|hound|wolf|fox|dragon|slime)s?$/i;
const NON_HUMAN_EXPLICIT_ENTITY_RE = /\b(?:stallion|canine|feral|quadruped|golden\s+retriever|tentacles?|slime)\b/i;
const NON_HUMAN_STANDALONE_SEG_RE = /^(?:horse|dog|stallion|canine|animal|beast|monster|tentacle|cat|puppy|hound|wolf|fox|dragon|slime)s?$/i;
const HUMAN_WITH_PET_ACTION_RE = /\b(?:walking|holding|petting|leading|feeding|hugging|cuddling|with)\s+(?:a|the|his|her|their|my)?\s*(?:[a-z]+\s+){0,2}(?:dog|horse|cat|puppy|hound|pet)s?\b/i;
const HUMAN_MARKER_RE = /\b(?:1girl|1boy|girl|boy|woman|man|kemonomimi|horse\s+girl|dog\s+girl|cat\s+girl|fox\s+girl|wolf\s+girl|bunny\s+girl|person|human|androgynous\s+figure)\b/i;

function hasExplicitGroupContext(baseCaption) {
  return EXPLICIT_GROUP_CONTEXT_RE.test(String(baseCaption || '').replace(/_/g, ' '));
}

function isNonHumanSlot(meta, charObj) {
  const rawName = String(meta?.sbSub?.name || meta?.archiveChar?.name || charObj?.name || '').trim();
  const gender = String(charObj?.gender || meta?.archiveChar?.gender || meta?.sbSub?.gender || '').trim().toLowerCase();
  const promptText = String(charObj?.prompt || charObj?.char_caption || '').trim();
  const dnaText = String(meta?.archiveChar?.dna || meta?.archiveChar?.dnaTags || meta?.archiveChar?.appearance || '').trim();
  const combined = [rawName, promptText, dnaText].filter(Boolean).join(', ');
  if (NON_HUMAN_NAME_RE.test(rawName)) return true;
  if (gender === 'animal' || gender === 'beast' || gender === 'creature' || gender === 'object') return true;
  if (meta?.archiveChar?.is_animal === true) return true;
  if (HUMAN_MARKER_RE.test(combined)) return false;
  if (HUMAN_WITH_PET_ACTION_RE.test(combined)) return false;
  const promptLeaves = extractBareLeaves(promptText);
  const dnaLeaves = extractBareLeaves(dnaText);
  const hasAnimalLeaf = [...promptLeaves, ...dnaLeaves].some((leaf) => NON_HUMAN_STANDALONE_SEG_RE.test(leaf));
  if (hasAnimalLeaf || NON_HUMAN_EXPLICIT_ENTITY_RE.test(combined)) return true;
  return false;
}

function filterSegmentsByPredicate(text, predicate) {
  const segs = splitTopLevelSegments(text);
  const out = [];
  let removed = 0;

  for (const seg of segs) {
    const parsed = parseSingleSegment(seg);
    if (!parsed) continue;
    const inner = splitTopLevelSegments(parsed.tag);
    if (inner.length > 1) {
      const kept = inner.filter((sub) => {
        const hit = predicate(normalizeTagText(sub));
        if (hit) removed += 1;
        return !hit;
      });
      if (kept.length) out.push(wrapBlock(describeBlock(parsed), kept));
      continue;
    }
    if (predicate(normalizeTagText(parsed.tag))) {
      removed += 1;
      continue;
    }
    out.push(seg);
  }
  return { text: out.join(', '), removed };
}

function replaceShotTags(text, re, replacement) {
  const segs = splitTopLevelSegments(text);
  let adjusted = 0;
  const out = segs.map((seg) => {
    const parsed = parseSingleSegment(seg);
    if (!parsed) return seg;
    const inner = splitTopLevelSegments(parsed.tag);
    if (inner.length > 1) {
      const mapped = inner.map((sub) => {
        if (re.test(normalizeTagText(sub))) {
          adjusted += 1;
          return replacement;
        }
        return sub;
      });
      return wrapBlock(describeBlock(parsed), mapped);
    }
    if (re.test(normalizeTagText(parsed.tag))) {
      adjusted += 1;
      return wrapBlock(describeBlock(parsed), [replacement]);
    }
    return seg;
  });
  return { text: out.join(', '), adjusted };
}

function calibrateCountAndShot(baseCaption, charPrompts, charCount, { stripSoloPrefixes = (charCount === 1), stripSoloForMultiTrack = (charCount >= 2), allPovOnly = false } = {}) {
  let base = String(baseCaption || '').trim();
  const chars = [...charPrompts];
  let shotAdjusted = 0;

  if (stripSoloForMultiTrack || charCount >= 2) {
    base = filterSegmentsByPredicate(base, (norm) => norm === 'solo').text;
    for (let i = 0; i < chars.length; i += 1) {
      chars[i] = filterSegmentsByPredicate(chars[i], (norm) => norm === 'solo').text;
    }
  }

  if (charCount === 0) {
    base = filterSegmentsByPredicate(base, (norm) => ZERO_CHAR_STRIP_RE.test(norm)).text;
    if (allPovOnly) {
      return { baseCaption: base, charPrompts: chars, shotAdjusted };
    }
    const bares = new Set(extractBareLeaves(base));
    if (!bares.has('no humans')) {
      base = base ? `no humans, ${base}` : 'no humans';
    }
    return { baseCaption: base, charPrompts: chars, shotAdjusted };
  }

  if (charCount === 1) {
    if (!hasExplicitGroupContext(base)) {
      base = filterSegmentsByPredicate(base, (norm) => SINGLE_CHAR_STRIP_RE.test(norm)).text;
    }
    if (stripSoloPrefixes && chars.length === 1) {
      // 单人轨剔除误加的 source# / target# / mutual# 前缀
      chars[0] = splitTopLevelSegments(chars[0])
        .map((seg) => seg.replace(/\b(?:source|target|mutual)\s*#\s*/gi, ''))
        .join(', ');
    }
    return { baseCaption: base, charPrompts: chars, shotAdjusted };
  }

  if (charCount >= 3) {
    const res = replaceShotTags(base, ANY_CLOSEUP_RE, 'cowboy shot');
    base = res.text;
    shotAdjusted += res.adjusted;
  } else if (charCount === 2) {
    const res = replaceShotTags(base, EXTREME_CLOSEUP_RE, 'upper body');
    base = res.text;
    shotAdjusted += res.adjusted;
  }

  return { baseCaption: base, charPrompts: chars, shotAdjusted };
}

/* ============================================================================
 * 5. NAI V5 / V4.5 T5 大小写净化、剥离画质越权词与写法整形
 * ============================================================================ */

const QUALITY_OVERREACH_SET = new Set([
  'masterpiece',
  'best quality',
  'very aesthetic',
  'absurdres',
  'highres',
  'ultra-detailed',
  'ultra detailed',
  '8k wallpaper',
  'amazing quality',
  'good quality',
  'normal quality',
  'aesthetic',
]);

const MJ_FLAG_RE = /--(?:ar|no|style|v|q|s|chaos|stylize|niji)\b[^,;]*/gi;

function convertSdWeightSegment(seg) {
  const s = String(seg || '').trim();
  const m = /^\(([^()]+):(-?\d+(?:\.\d+)?)\)$/.exec(s);
  if (!m) return { text: s, fixed: 0 };
  const inner = m[1].trim();
  const w = Number(m[2]);
  if (!inner || !Number.isFinite(w)) return { text: s, fixed: 0 };
  if (Math.abs(w - 1) < 1e-6) return { text: inner, fixed: 1 };
  const rounded = Math.round(w * 100) / 100;
  return { text: `${rounded}::${inner}::`, fixed: 1 };
}

function normalizeNaiT5Prompt(rawText, { promptFormat = 'mixed' } = {}) {
  let text = String(rawText == null ? '' : rawText).trim();
  if (!text) return { text: '', qualityStripped: 0, sdFixed: 0 };

  text = text.replace(MJ_FLAG_RE, ' ').trim();
  const isTagsOnly = String(promptFormat || 'mixed').toLowerCase() === 'tags';

  const segs = splitTopLevelSegments(text);
  const seen = new Set();
  const out = [];
  let qualityStripped = 0;
  let sdFixed = 0;

  const cleanLeaf = (leaf) => {
    let s = String(leaf || '').trim().replace(/\s+/g, ' ');
    if (!s) return '';
    // 修复 source# / target# / mutual# 空格
    s = s.replace(/^(source|target|mutual)\s*#\s*/i, '$1#');
    // 全量转标准小写，避免 NAI V5 / V4.5 T5 专有名词误解析
    s = s.toLowerCase();
    if (isTagsOnly) {
      s = s.replace(/[.。]+$/g, '').trim();
    } else {
      s = s.replace(/[。]+$/g, '').trim();
    }
    return s;
  };

  for (const rawSeg of segs) {
    const conv = convertSdWeightSegment(rawSeg);
    if (conv.fixed) sdFixed += conv.fixed;
    const parsed = parseSingleSegment(conv.text);
    if (!parsed) continue;

    const innerParts = splitTopLevelSegments(parsed.tag);
    if (innerParts.length > 1 || parsed.doubleColon || parsed.braceOpen || parsed.bracketOpen) {
      const innerKept = [];
      const innerSeen = new Set();
      for (const rawSub of innerParts) {
        const subParts = isTagsOnly ? rawSub.split(/\.\s+/) : [rawSub];
        for (const piece of subParts) {
          const cleaned = cleanLeaf(piece);
          if (!cleaned) continue;
          const bare = normalizeTagText(cleaned);
          if (parsed.weight >= 0 && QUALITY_OVERREACH_SET.has(bare)) {
            qualityStripped += 1;
            continue;
          }
          if (innerSeen.has(bare)) continue;
          innerSeen.add(bare);
          innerKept.push(cleaned);
        }
      }
      if (!innerKept.length) continue;

      const block = describeBlock(parsed);
      const rebuilt = wrapBlock(block, innerKept);
      const dedupeKey = `${parsed.weight < 0 ? 'neg::' : ''}${innerKept.map((x) => normalizeTagText(x)).join(',')}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(rebuilt);
      continue;
    }

    const subPieces = isTagsOnly ? parsed.tag.split(/\.\s+/) : [parsed.tag];
    for (const piece of subPieces) {
      const cleaned = cleanLeaf(piece);
      if (!cleaned) continue;
      const bare = normalizeTagText(cleaned);
      if (QUALITY_OVERREACH_SET.has(bare)) {
        qualityStripped += 1;
        continue;
      }
      if (seen.has(bare)) continue;
      seen.add(bare);
      out.push(cleaned);
    }
  }

  return {
    text: out.join(', '),
    qualityStripped,
    sdFixed,
  };
}

/* ============================================================================
 * 6. 五层智能负向、抗死鱼眼与跨轨防串色 UC 组装
 * ============================================================================ */

const IDENTITY_UC_SET = new Set([
  '1girl', '1boy', '2girls', '2boys', 'girl', 'boy',
  'male', 'female', 'man', 'woman', 'human', 'person', 'people',
]);

const ANTI_DEAD_EYE_TAGS = ['dull eyes', 'lifeless eyes', 'wooden expression'];
const ALLOW_DEAD_EYE_RE = /\b(?:empty eyes|lifeless|trance|expressionless|blank stare)\b/i;
const POS_BLUSH_RE = /\b(?:blush|blushing|flushed|ear blush|full-face blush)\b/i;
const POS_SWEAT_RE = /\b(?:sweat|sweating|sweaty|perspiring|sweatdrop)\b/i;
const POS_CLOTHED_RE = /\b(?:dress|shirt|blouse|skirt|coat|jacket|sweater|pants|jeans|uniform|robe|hanfu|cheongsam|qipao|bikini|lingerie|suit|blazer|hoodie|cardigan|armor|tunic|gown|pajamas|loungewear)\b/i;
const POS_FULL_NUDE_RE = /\b(?:completely naked|totally naked|full nudity|nude)\b/i;

function canonicalColorTag(tag) {
  return normalizeTagText(tag).replace(/\bgrey\b/g, 'gray');
}

const ACTION_OTHER_HAIR_EYE_RE = /\b(?:touching|holding|grabbing|pulling|stroking|brushing|combing|caressing|kissing|sniffing|tugging|petting|patting|twirling|braiding|looking\s+(?:at|into)|staring\s+(?:at|into)|gazing\s+(?:at|into)|target#)\b/i;

function extractPrimaryHairAndEyes(text, { includeAmbiguousSelfMentions = false } = {}) {
  const normList = extractBareLeaves(text);
  const hair = new Set();
  const eyes = new Set();
  let multiHair = false;
  let hetero = false;

  for (const norm of normList) {
    const cleanNorm = norm.replace(/^(?:source|mutual)\s*#\s*/i, '');
    if (/^(?:multicolored hair|two-tone hair|gradient hair)$/.test(cleanNorm)) multiHair = true;
    if (cleanNorm === 'heterochromia') hetero = true;
    if (/^target\s*#/i.test(norm) || /\btarget\s*#/i.test(norm)) continue;
    if (ACTION_OTHER_HAIR_EYE_RE.test(cleanNorm)) {
      const hasExplicitOther = /\b(?:other|another|someone|partner|target#)\b/i.test(cleanNorm);
      const hasExplicitOwn = /\b(?:own|self|my)\b/i.test(cleanNorm);
      if (hasExplicitOther) continue;
      if (!hasExplicitOwn && !includeAmbiguousSelfMentions) continue;
    }

    for (const col of HAIR_COLORS_LIST) {
      if (wordRe(`${col} hair`).test(cleanNorm) && !HAIR_NOT_ACCESSORY.test(cleanNorm)) {
        hair.add(canonicalColorTag(`${col} hair`));
      }
    }
    for (const eyeTag of EYE_COLORS_LIST) {
      if (wordRe(eyeTag).test(cleanNorm)) {
        eyes.add(canonicalColorTag(eyeTag));
      }
    }
  }

  return { hair, eyes, multiHair, hetero };
}

function buildStripUcSet(stripUcTags = []) {
  const set = new Set();
  const list = Array.isArray(stripUcTags) ? stripUcTags : splitTopLevelSegments(String(stripUcTags || ''));
  for (const raw of list) {
    for (const seg of splitTopLevelSegments(String(raw || ''))) {
      const parsed = parseSingleSegment(seg);
      const body = parsed ? parsed.tag : seg;
      for (const sub of splitTopLevelSegments(body)) {
        const norm = canonicalColorTag(sub);
        if (norm) set.add(norm);
      }
    }
  }
  return set;
}

function cleanAndDedupeUc(rawUc, { stripBlush = false, stripSweat = false, stripClothed = false, stripUcSet = null } = {}) {
  const segs = splitTopLevelSegments(String(rawUc || '').trim());
  const seen = new Set();
  const kept = [];
  let identityStripped = 0;

  for (const seg of segs) {
    const parsed = parseSingleSegment(seg);
    if (!parsed) continue;
    const inner = splitTopLevelSegments(parsed.tag);
    const subKept = [];

    for (const sub of inner) {
      const cleaned = sub.trim().toLowerCase().replace(/\s+/g, ' ');
      if (!cleaned) continue;
      const bare = normalizeTagText(cleaned);
      const canon = canonicalColorTag(cleaned);
      if (!bare) continue;
      if (IDENTITY_UC_SET.has(bare)) {
        identityStripped += 1;
        continue;
      }
      if (stripUcSet && (stripUcSet.has(bare) || stripUcSet.has(canon))) continue;
      if (stripBlush && (bare === 'blush' || bare === 'blushing' || bare === 'flushed')) continue;
      if (stripSweat && (bare === 'sweat' || bare === 'sweating' || bare === 'sweatdrop')) continue;
      if (stripClothed && (bare === 'clothed' || bare === 'dressed')) continue;
      if (seen.has(canon)) continue;
      seen.add(canon);
      subKept.push(cleaned);
    }

    if (!subKept.length) continue;
    kept.push(wrapBlock(describeBlock(parsed), subKept));
  }

  return { uc: kept.join(', '), seen, identityStripped };
}

function composeSmartUc(frame, charMetas, { stripUcTags = [], charStripUcList = null } = {}) {
  const allPosText = [frame.base_caption, ...frame.characters.map((c) => c.prompt)].filter(Boolean).join(', ');
  const charCount = frame.characters.length;
  const globalStripSet = buildStripUcSet(stripUcTags);

  const globalHasBlush = POS_BLUSH_RE.test(allPosText);
  const globalHasSweat = POS_SWEAT_RE.test(allPosText);
  const globalClothed = POS_CLOTHED_RE.test(allPosText) && !POS_FULL_NUDE_RE.test(allPosText);

  let identityUcStripped = 0;
  let antiDeadEyeAdded = false;
  let crossColorUcAdded = 0;

  // 1. 清洗全局 negative_extra
  const baseNeg = cleanAndDedupeUc(frame.negative_extra || frame.negative_prompt || '', {
    stripBlush: globalHasBlush,
    stripSweat: globalHasSweat,
    stripClothed: globalClothed,
    stripUcSet: globalStripSet,
  });
  identityUcStripped += baseNeg.identityStripped;
  const negExtraParts = baseNeg.uc ? splitTopLevelSegments(baseNeg.uc) : [];
  const negExtraSeen = baseNeg.seen;

  const pushGlobalNeg = (tag) => {
    const clean = normalizeTagText(tag);
    const canon = canonicalColorTag(tag);
    if (!clean || IDENTITY_UC_SET.has(clean) || globalStripSet.has(canon) || negExtraSeen.has(canon)) return false;
    negExtraSeen.add(canon);
    negExtraParts.push(clean);
    return true;
  };

  // 2. 抗死鱼眼补丁
  if (charCount >= 1 && !ALLOW_DEAD_EYE_RE.test(allPosText)) {
    for (const tag of ANTI_DEAD_EYE_TAGS) {
      if (pushGlobalNeg(tag)) antiDeadEyeAdded = true;
    }
  }

  // 3. 单人且非 pov_ambient、非非人槽、且无显式多人/男性群像信号时防鬼影路人
  const explicitGroup = hasExplicitGroupContext(frame.base_caption);
  const allFeaturedSingle = charCount === 1
    && charMetas[0]?.presenceMode !== 'pov_ambient'
    && !isNonHumanSlot(charMetas[0], frame.characters[0])
    && !explicitGroup;
  if (allFeaturedSingle) {
    pushGlobalNeg('duo');
    pushGlobalNeg('2people');
    pushGlobalNeg('couple');
    pushGlobalNeg('multiple people');
  }

  frame.negative_extra = negExtraParts.join(', ');
  if (Object.prototype.hasOwnProperty.call(frame, 'negative_prompt')) {
    frame.negative_prompt = frame.negative_extra;
  }

  // 4. 提取所有人类 featured 角色主发色与主瞳色，做多人跨轨防串色（grey/gray 统一归一）
  const featuredIndices = [];
  const charSelfGuardColors = [];
  const charColorProfiles = charMetas.map((meta, idx) => {
    const c = frame.characters[idx];
    const dnaSource = [
      meta?.archiveChar?.dna || meta?.archiveChar?.dnaTags || meta?.archiveChar?.appearance || '',
      c?.prompt || '',
    ].filter(Boolean).join(', ');
    const profile = extractPrimaryHairAndEyes(dnaSource);
    charSelfGuardColors.push(extractPrimaryHairAndEyes(dnaSource, { includeAmbiguousSelfMentions: true }));
    if (meta?.presenceMode !== 'pov_ambient' && !isNonHumanSlot(meta, c)) {
      featuredIndices.push(idx);
    }
    return profile;
  });

  // 5. 逐角色清理 UC + 跨轨防串色注入（按角色独立 stripUcSet + 标记跨轨 UC 供单流编译器分流）
  for (let i = 0; i < frame.characters.length; i += 1) {
    const c = frame.characters[i];
    const charStripSet = Array.isArray(charStripUcList) && charStripUcList[i]
      ? buildStripUcSet(charStripUcList[i])
      : globalStripSet;

    const cPos = `${frame.base_caption}, ${c.prompt}`;
    const cClothed = POS_CLOTHED_RE.test(cPos) && !POS_FULL_NUDE_RE.test(cPos);
    const cleaned = cleanAndDedupeUc(c.uc || c.negative || '', {
      stripBlush: POS_BLUSH_RE.test(cPos),
      stripSweat: POS_SWEAT_RE.test(cPos),
      stripClothed: cClothed,
      stripUcSet: charStripSet,
    });
    identityUcStripped += cleaned.identityStripped;

    const ucParts = cleaned.uc ? splitTopLevelSegments(cleaned.uc) : [];
    const ucSeen = cleaned.seen;
    const selfProf = charColorProfiles[i];
    const selfGuard = charSelfGuardColors[i];
    const crossAddedForChar = [];

    if (featuredIndices.length >= 2 && charMetas[i]?.presenceMode !== 'pov_ambient' && !isNonHumanSlot(charMetas[i], c)) {
      for (const j of featuredIndices) {
        if (i === j) continue;
        const otherProf = charColorProfiles[j];
        if (!selfProf.multiHair) {
          for (const hTag of otherProf.hair) {
            const canonH = canonicalColorTag(hTag);
            if (!selfProf.hair.has(canonH) && !selfGuard.hair.has(canonH) && !charStripSet.has(canonH) && !ucSeen.has(canonH)) {
              ucSeen.add(canonH);
              ucParts.push(hTag);
              crossAddedForChar.push(hTag);
              crossColorUcAdded += 1;
            }
          }
        }
        if (!selfProf.hetero) {
          for (const eTag of otherProf.eyes) {
            const canonE = canonicalColorTag(eTag);
            if (!selfProf.eyes.has(canonE) && !selfGuard.eyes.has(canonE) && !charStripSet.has(canonE) && !ucSeen.has(canonE)) {
              ucSeen.add(canonE);
              ucParts.push(eTag);
              crossAddedForChar.push(eTag);
              crossColorUcAdded += 1;
            }
          }
        }
      }
    }

    c.uc = ucParts.join(', ');
    c._positiveHairEyeTags = Array.from(new Set([...selfProf.hair, ...selfProf.eyes]));
    c._crossCharAntiBleedUc = crossAddedForChar;
    if (Array.isArray(frame.char_captions) && frame.char_captions[i]) {
      frame.char_captions[i].uc = c.uc;
      frame.char_captions[i]._positiveHairEyeTags = c._positiveHairEyeTags;
      frame.char_captions[i]._crossCharAntiBleedUc = c._crossCharAntiBleedUc;
    }
  }

  return { identityUcStripped, antiDeadEyeAdded, crossColorUcAdded };
}

/* ============================================================================
 * 7. 单帧与整套分镜 0-Token 精修入口
 * ============================================================================ */

function lookupCharacterGuard(charObj, sbSub, archiveChar, characterGuards) {
  if (!characterGuards || typeof characterGuards !== 'object') return null;
  const candidateKeys = new Set([
    charObj?.name,
    sbSub?.name,
    archiveChar?.name,
    ...(Array.isArray(archiveChar?.aliases) ? archiveChar.aliases : []),
  ].flatMap((n) => extractCharacterNameKeys(n)));
  if (candidateKeys.size === 0) return null;

  for (const [guardKey, guardVal] of Object.entries(characterGuards)) {
    if (!guardVal || typeof guardVal !== 'object') continue;
    const gKeys = extractCharacterNameKeys(guardKey);
    if (gKeys.some((k) => candidateKeys.has(k))) {
      return guardVal;
    }
  }
  return null;
}

function polishExpandedFrame(
  frame,
  { cardArchive = null, storyboardFrame = null, promptFormat = 'mixed', enrichmentLevel = 'cinematic', worldbookGuards = null } = {},
) {
  const startNs = process.hrtime.bigint();
  const src = frame && typeof frame === 'object' ? JSON.parse(JSON.stringify(frame)) : {};

  const sbSubs = Array.isArray(storyboardFrame?.subjects)
    ? storyboardFrame.subjects
    : (Array.isArray(storyboardFrame?.characters) ? storyboardFrame.characters : []);

  const rawChars = Array.isArray(src.characters)
    ? src.characters
    : (Array.isArray(src.char_captions) ? src.char_captions : []);

  const report = {
    enrichmentLevel,
    promptFormat,
    dnaInjected: 0,
    povStripped: 0,
    conflictsResolved: 0,
    shotAdjusted: 0,
    qualityStripped: 0,
    sdSyntaxFixed: 0,
    identityUcStripped: 0,
    antiDeadEyeAdded: false,
    crossColorUcAdded: 0,
    durationMs: 0,
  };

  // Step 1: 角色 DNA 强制锁死 / POV 去五官保护（两轮匹配防乱序音译轨道错拿到 pov_ambient 槽位）
  const charMetas = [];
  const matchedSbByCharIdx = new Array(rawChars.length).fill(null);
  const usedSbIndices = new Set();

  const buildSbSubKeySet = (sub) => {
    const keys = new Set();
    if (!sub || typeof sub !== 'object') return keys;
    for (const k of extractCharacterNameKeys(sub.name)) keys.add(k);
    const arch = findArchiveCharacter(sub.name, cardArchive);
    if (arch) {
      for (const n of [arch.name, ...(Array.isArray(arch.aliases) ? arch.aliases : [])]) {
        for (const k of extractCharacterNameKeys(n)) keys.add(k);
      }
    }
    return keys;
  };
  const sbKeySets = sbSubs.map(buildSbSubKeySet);
  const pKeys = buildPlayerKeySet(cardArchive);

  // Pass 1: 名称/别名/玩家精确配对
  rawChars.forEach((ch, idx) => {
    const cName = String(ch?.name || '').trim();
    if (!cName) return;
    const cKeys = extractCharacterNameKeys(cName);
    const isPlayer = cKeys.some((k) => pKeys.has(k));
    const hitIdx = sbSubs.findIndex((s, sIdx) => {
      if (usedSbIndices.has(sIdx)) return false;
      if (cKeys.some((k) => sbKeySets[sIdx].has(k))) return true;
      if (isPlayer && extractCharacterNameKeys(s?.name).some((k) => pKeys.has(k))) return true;
      return false;
    });
    if (hitIdx >= 0) {
      usedSbIndices.add(hitIdx);
      matchedSbByCharIdx[idx] = sbSubs[hitIdx];
    }
  });

  // Pass 2: 音译/匿名未匹配轨道按特征与未占用池顺序补位
  rawChars.forEach((ch, idx) => {
    if (matchedSbByCharIdx[idx]) return;
    const rawPrompt = String(ch?.prompt ?? ch?.char_caption ?? ch?.caption ?? '');
    const looksPov = /\b(?:pov|head\s+out\s+of\s+frame|faceless\s+(?:male|female))\b/i.test(rawPrompt);
    let freeIdx = -1;
    if (!usedSbIndices.has(idx) && sbSubs[idx] && (sbSubs[idx].presence_mode === 'pov_ambient') === looksPov) {
      freeIdx = idx;
    } else {
      freeIdx = sbSubs.findIndex((s, sIdx) => !usedSbIndices.has(sIdx) && (s?.presence_mode === 'pov_ambient') === looksPov);
      if (freeIdx < 0) {
        freeIdx = sbSubs.findIndex((_, sIdx) => !usedSbIndices.has(sIdx));
      }
    }
    if (freeIdx >= 0) {
      usedSbIndices.add(freeIdx);
      matchedSbByCharIdx[idx] = sbSubs[freeIdx];
    }
  });

  const charSbSubs = matchedSbByCharIdx;
  const characters = rawChars.map((ch, idx) => {
    const c = ch && typeof ch === 'object' ? { ...ch } : {};
    const sbSub = charSbSubs[idx] || null;
    const lockRes = enforceCharacterDnaLock(c, sbSub, cardArchive);
    report.dnaInjected += lockRes.dnaInjectedCount;
    report.povStripped += lockRes.povStrippedCount;
    c.prompt = lockRes.prompt;
    const archDefaultUc = String(lockRes.archiveChar?.default_uc ?? lockRes.archiveChar?.negativeTags ?? '').trim();
    const rawCharUc = String(c.uc ?? c.negative ?? '').trim();
    c.uc = [archDefaultUc, rawCharUc].filter(Boolean).join(', ');
    charMetas.push(lockRes);
    return c;
  });

  // Step 2: 17 簇互斥冲突消解（聚合 frame + 已建轨 subjects explicit_locks，并按 characterGuards 隔离角色级世界书护栏）
  const hasScopedGuards = Boolean(worldbookGuards && worldbookGuards.characterGuards && typeof worldbookGuards.characterGuards === 'object');
  const legacyProtectedTags = Array.isArray(worldbookGuards?.extraProtectedTags) ? worldbookGuards.extraProtectedTags : [];
  const legacyStripUcTags = Array.isArray(worldbookGuards?.stripUcTags) ? worldbookGuards.stripUcTags : [];
  const globalLoreProt = Array.isArray(worldbookGuards?.globalLoreGuards?.protectedTags)
    ? worldbookGuards.globalLoreGuards.protectedTags
    : [];
  const globalLoreStripUc = Array.isArray(worldbookGuards?.globalLoreGuards?.stripUcTags)
    ? worldbookGuards.globalLoreGuards.stripUcTags
    : [];

  const frameExplicitLocks = [
    ...extractExplicitLockEnglishTags(storyboardFrame?.explicit_locks),
    ...charSbSubs.filter(Boolean).flatMap((s) => extractExplicitLockEnglishTags(s?.explicit_locks)),
    ...rawChars.flatMap((c) => extractExplicitLockEnglishTags(c?.explicit_locks)),
  ];
  const baseGlobalProt = [
    ...frameExplicitLocks,
    ...(hasScopedGuards ? globalLoreProt : legacyProtectedTags),
  ];
  const baseConflictRes = resolveTagConflictsDetailed(src.base_caption ?? src.positive ?? '', {
    protectedTags: baseGlobalProt,
  });
  let baseCaption = baseConflictRes.prompt;
  report.conflictsResolved += baseConflictRes.resolved;

  const charStripUcList = [];
  for (let i = 0; i < characters.length; i += 1) {
    const charGuard = hasScopedGuards
      ? lookupCharacterGuard(characters[i], charSbSubs[i], charMetas[i]?.archiveChar, worldbookGuards.characterGuards)
      : null;
    const charGuardProt = Array.isArray(charGuard?.protectedTags) ? charGuard.protectedTags : [];
    const charGuardStrip = Array.isArray(charGuard?.stripUcTags) ? charGuard.stripUcTags : [];
    charStripUcList.push(
      hasScopedGuards
        ? [...globalLoreStripUc, ...charGuardStrip]
        : legacyStripUcTags,
    );

    const cConflictRes = resolveTagConflictsDetailed(characters[i].prompt, {
      protectedTags: [
        ...charMetas[i].protectedTags,
        ...(hasScopedGuards ? [...globalLoreProt, ...charGuardProt] : legacyProtectedTags),
      ],
    });
    characters[i].prompt = cConflictRes.prompt;
    report.conflictsResolved += cConflictRes.resolved;
  }

  // Step 3: 人数 × 景别防糊脸校准与单多人一致性（不将 pov_ambient 局部手/背影或非人槽算入完整露脸人数，但多轨混帧仍剥离互斥 solo）
  const nonPovHumanCount = charMetas.filter((m, idx) => m?.presenceMode !== 'pov_ambient' && !isNonHumanSlot(m, characters[idx])).length;
  const nonPovTotalCount = charMetas.filter((m) => m?.presenceMode !== 'pov_ambient').length;
  const allPovOnly = characters.length > 0 && nonPovTotalCount === 0;
  const calibrated = calibrateCountAndShot(
    baseCaption,
    characters.map((c) => c.prompt),
    nonPovHumanCount,
    { stripSoloPrefixes: characters.length === 1, stripSoloForMultiTrack: characters.length >= 2, allPovOnly },
  );
  baseCaption = calibrated.baseCaption;
  report.shotAdjusted += calibrated.shotAdjusted;
  for (let i = 0; i < characters.length; i += 1) {
    characters[i].prompt = calibrated.charPrompts[i];
  }

  // Step 4: NAI V5 / V4.5 T5 大小写净化、剥离画质越权词与写法整形
  const baseNormRes = normalizeNaiT5Prompt(baseCaption, { promptFormat });
  baseCaption = baseNormRes.text;
  report.qualityStripped += baseNormRes.qualityStripped;
  report.sdSyntaxFixed += baseNormRes.sdFixed;

  for (let i = 0; i < characters.length; i += 1) {
    const cNormRes = normalizeNaiT5Prompt(characters[i].prompt, { promptFormat });
    characters[i].prompt = cNormRes.text;
    report.qualityStripped += cNormRes.qualityStripped;
    report.sdSyntaxFixed += cNormRes.sdFixed;
    if (Object.prototype.hasOwnProperty.call(characters[i], 'char_caption')) {
      characters[i].char_caption = characters[i].prompt;
    }
  }

  src.base_caption = baseCaption;
  if (Object.prototype.hasOwnProperty.call(src, 'positive')) {
    src.positive = baseCaption;
  }
  src.characters = characters;
  if (Object.prototype.hasOwnProperty.call(src, 'char_captions')) {
    src.char_captions = characters.map((c) => ({
      name: c.name,
      char_caption: c.char_caption || c.prompt,
      centers: c.centers || (c.center ? [c.center] : [{ x: 0.5, y: 0.5 }]),
      uc: c.uc,
    }));
  }

  // Step 5: 五层智能负向、抗死鱼眼与跨轨防串色 UC 组装
  const ucRes = composeSmartUc(src, charMetas, {
    stripUcTags: hasScopedGuards ? globalLoreStripUc : legacyStripUcTags,
    charStripUcList,
  });
  report.identityUcStripped += ucRes.identityUcStripped;
  report.antiDeadEyeAdded = ucRes.antiDeadEyeAdded;
  report.crossColorUcAdded += ucRes.crossColorUcAdded;

  const endNs = process.hrtime.bigint();
  report.durationMs = Math.round((Number(endNs - startNs) / 1e6) * 1000) / 1000;
  src._polishReport = report;

  return src;
}

function polishExpandedPlan(
  expanded,
  { cardArchive = null, storyboard = null, promptFormat = 'mixed', enrichmentLevel = 'cinematic', worldbookGuards = null } = {},
) {
  if (!expanded || typeof expanded !== 'object') return expanded;
  const isSingleFrame = !Array.isArray(expanded.frames)
    && (expanded.base_caption !== undefined || expanded.positive !== undefined || Array.isArray(expanded.characters));

  const sbFrames = Array.isArray(storyboard?.frames) ? storyboard.frames : [];

  if (isSingleFrame) {
    return polishExpandedFrame(expanded, {
      cardArchive,
      storyboardFrame: sbFrames[0] || storyboard || null,
      promptFormat,
      enrichmentLevel,
      worldbookGuards,
    });
  }

  const cloned = JSON.parse(JSON.stringify(expanded));
  const rawFrames = Array.isArray(cloned.frames) ? cloned.frames : [];
  const summary = {
    frameCount: rawFrames.length,
    dnaInjected: 0,
    povStripped: 0,
    conflictsResolved: 0,
    shotAdjusted: 0,
    qualityStripped: 0,
    sdSyntaxFixed: 0,
    identityUcStripped: 0,
    antiDeadEyeFrames: 0,
    crossColorUcAdded: 0,
    totalDurationMs: 0,
  };

  cloned.frames = rawFrames.map((f, idx) => {
    const fIdNorm = String(f?.frame_id || '').trim().toLowerCase();
    const sbFrame = (fIdNorm
      ? sbFrames.find((sf) => String(sf?.frame_id || '').trim().toLowerCase() === fIdNorm)
      : null)
      || sbFrames[idx]
      || null;
    const polished = polishExpandedFrame(f, {
      cardArchive,
      storyboardFrame: sbFrame,
      promptFormat,
      enrichmentLevel,
      worldbookGuards,
    });
    const r = polished._polishReport;
    summary.dnaInjected += r.dnaInjected;
    summary.povStripped += r.povStripped;
    summary.conflictsResolved += r.conflictsResolved;
    summary.shotAdjusted += r.shotAdjusted;
    summary.qualityStripped += r.qualityStripped;
    summary.sdSyntaxFixed += r.sdSyntaxFixed;
    summary.identityUcStripped += r.identityUcStripped;
    if (r.antiDeadEyeAdded) summary.antiDeadEyeFrames += 1;
    summary.crossColorUcAdded += r.crossColorUcAdded;
    summary.totalDurationMs = Math.round((summary.totalDurationMs + r.durationMs) * 1000) / 1000;
    return polished;
  });

  cloned._polishReport = summary;
  return cloned;
}

module.exports = {
  polishExpandedPlan,
  polishExpandedFrame,
  resolveTagConflicts,
  isNaturalProseSegment,
  extractExplicitLockEnglishTags,
};
