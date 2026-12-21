'use strict';

const fs = require('node:fs');
const path = require('node:path');

const VAULT_PATH = path.resolve(__dirname, '..', 'assets', 'generic-vault.json');

const RATING_ORDER = {
  S: 0,
  R: 1,
  X: 2,
};

const BUCKET_NAMES = ['pose', 'expression', 'camera_lighting', 'wardrobe_scene'];

/**
 * 中文剧情动词 / 神态 / 光影 / 穿搭近义词扩展字典（75+ 组高频文学描写映射）
 * @type {Array<{ re: RegExp, en: string }>}
 */
const ZH_VISUAL_SYNONYMS = [
  // 神态情绪（25 组）
  { re: /冷笑|嗤笑|勾唇|嘴角微勾|似笑非笑/, en: 'smirk, sidelong glance, half-closed eyes, amused' },
  { re: /微笑|浅笑|轻笑|柔笑|含笑/, en: 'gentle smile, soft gaze, warm eyes, closed-lip smile' },
  { re: /苦笑|勉强笑|强颜欢笑/, en: 'strained smile, sad smile, glistening eyes, slight frown' },
  { re: /大笑|开怀|忍俊不禁|笑出声/, en: 'open mouth laugh, bright smile, crescent eyes, joyful' },
  { re: /咬唇|抿唇|轻咬下唇|咬住嘴唇/, en: 'biting lip, biting lower lip, parted lips, tense expression' },
  { re: /垂眸|低眉|垂眼|避开视线|移开目光/, en: 'downcast eyes, averted gaze, long eyelashes, looking down' },
  { re: /挑眉|扬眉|微挑眉梢/, en: 'raised eyebrow, one eyebrow raised, inquisitive, teasing' },
  { re: /瞪眼|怒视|冷眼|眼神冰冷|凛冽/, en: 'glaring, sharp eyes, narrowed eyes, serious, piercing gaze' },
  { re: /惊愕|吃惊|怔住|微怔|一愣|瞪大眼/, en: 'surprised, widened eyes, parted lips, constricted pupils, startled' },
  { re: /脸红|绯红|羞赧|耳红|耳尖泛红|面颊发烫/, en: 'blush, light blush, flushed cheeks, shy, red ears' },
  { re: /流泪|落泪|泪眼|眼眶湿润|噙泪|眼角泛红/, en: 'tears, watery eyes, glistening eyes, crying, furrowed brow' },
  { re: /皱眉|蹙眉|紧锁眉头|眉心微皱/, en: 'furrowed brow, frown, furrowed eyebrows, troubled' },
  { re: /呆滞|失神|恍惚|出神|走神|发呆/, en: 'distant gaze, blank stare, daydreaming, unfocused eyes' },
  { re: /慵懒|倦怠|疲惫|眼皮发沉|微倦/, en: 'tired eyes, languid, half-closed eyes, sleepy, relaxed' },
  { re: /挑衅|轻蔑|戏谑|调侃|玩味/, en: 'playful smirk, teasing, sidelong glance, confident, raised eyebrow' },
  { re: /宠溺|深情|怜爱|眼神温柔|弯眸/, en: 'affectionate, fond smile, crescent eyes, warm gaze, looking at another' },
  { re: /警惕|防备|戒备|警觉/, en: 'guarded, narrowed eyes, sharp gaze, tense, looking back' },
  { re: /隐忍|克制|咬牙|强忍/, en: 'suppressed emotion, clenched teeth, furrowed brow, tense jaw' },
  { re: /醋意|吃醋|赌气|微嗔|撇嘴|鼓腮/, en: 'pout, puffed cheeks, averted gaze, annoyed, light blush' },
  { re: /喘息|气喘|急促呼吸|屏息/, en: 'heavy breathing, panting, parted lips, flushed' },
  { re: /迷离|微醺|醉意|眼神迷蒙/, en: 'bedroom eyes, dreamy eyes, flushed cheeks, unfocused, languid smile' },
  { re: /笃定|坚定|沉着|决绝/, en: 'resolute, steady eyes, serious, calm, composed' },
  { re: /委屈|可怜|楚楚可怜/, en: 'aggrieved, watery eyes, trembling lips, looking up, upturned eyes' },
  { re: /窃喜|偷笑|掩唇轻笑/, en: 'hand over mouth, giggling, happy, crescent eyes' },
  { re: /直视|凝视|目光交汇|四目相对/, en: 'eye contact, looking at another, intense gaze, bright eyes' },

  // 动作姿态（24 组，均使用 >=2 字明确视觉构图/姿态短语）
  { re: /斜靠|倚靠|倚在|靠在|靠墙|倚窗/, en: 'leaning against, weight shift, relaxed posture' },
  { re: /抱臂|交叉手臂|双手抱胸|环臂/, en: 'crossed arms, standing, confident posture' },
  { re: /托腮|支颐|撑下巴|单手托腮/, en: 'chin on hand, elbow on table, sitting, thoughtful' },
  { re: /回头|回眸|转头|扭头望/, en: 'looking back, turning head, over shoulder' },
  { re: /端杯|举杯|品茶|喝咖啡|握杯/, en: 'holding cup, teacup, mug, saucer, sitting' },
  { re: /俯身|前倾|倾身|探身|凑近/, en: 'leaning forward, foreshortening, close together' },
  { re: /弯腰|鞠躬|欠身/, en: 'bending over, bowing, leaning forward' },
  { re: /跪坐|单膝跪|跪地|下跪/, en: 'kneeling, on one knee, seiza' },
  { re: /盘腿|交叠腿|翘腿|二郎腿/, en: 'cross-legged, crossed legs, sitting, relaxed' },
  { re: /伫立|背手|负手|双手背在身后/, en: 'standing, hands behind back, upright posture' },
  { re: /漫步|散步|并肩走|迈步|行走/, en: 'walking, mid-stride, side by side, full body' },
  { re: /奔跑|疾跑|飞奔|冲刺/, en: 'running, dynamic pose, wind-blown hair, motion' },
  { re: /伸手|抬手|轻触|抚摸|触碰/, en: 'reaching out, open palm, outstretched hand, touching' },
  { re: /拥抱|抱住|揽入怀|相拥|环抱/, en: 'hugging, embrace, arms around, close together' },
  { re: /牵手|握手|十指相扣|拉手/, en: 'holding hands, interlocked fingers, hand in hand' },
  { re: /挽发|撩发|拨弄头发|捋发/, en: 'hair behind ear, hand in hair, adjusting hair' },
  { re: /撑桌|伏案|按在桌上/, en: 'hands on desk, leaning on table, sitting at desk' },
  { re: /拔剑|持剑|握刀|拔刀|剑指/, en: 'holding sword, hand on hilt, fighting stance, unsheathing' },
  { re: /撑伞|打伞|举伞/, en: 'holding umbrella, parasol, rain' },
  { re: /插兜|揣兜|手插口袋/, en: 'hand in pocket, hands in pockets, casual stance' },
  { re: /抱膝|屈膝|蜷缩|缩成一团/, en: 'hugging knees, knees to chest, curled up, sitting' },
  { re: /提裙|拎裙|提起裙摆/, en: 'lifting skirt, holding dress hem, stepping' },
  { re: /仰躺|侧卧|卧榻|平躺|趴在|躺倒/, en: 'lying, on back, on side, reclining' },
  { re: /倚栏|凭栏|扶栏/, en: 'hand on railing, leaning on balcony, looking outside' },

  // 光影与镜头（16 组）
  { re: /夕阳|黄昏|暮色|残阳|落日|余晖/, en: 'sunset, golden hour, rim lighting, warm glow, amber light' },
  { re: /清晨|晨光|朝阳|黎明|晨曦/, en: 'morning light, sunrise, soft sunlight, sheer curtain, airy' },
  { re: /月光|月夜|月色|夜色|深夜|星夜/, en: 'moonlight, moonlit, night, cool rim lighting, silver glow' },
  { re: /烛光|灯火|壁炉|炉火|暖灯/, en: 'candlelight, fireplace, warm glow, amber lighting, bokeh' },
  { re: /霓虹|赛博|街灯|灯牌/, en: 'neon lights, city lights, split lighting, cyan and magenta' },
  { re: /雨夜|下雨|雨滴|雨窗|细雨|雨幕/, en: 'rain, rain-streaked glass, wet, blurry foreground, cool blue light' },
  { re: /微风|风吹|风起|衣袂飘|发丝飞扬/, en: 'wind-blown hair, fluttering clothes, floating hair, gentle breeze' },
  { re: /逆光|剪影|轮廓光/, en: 'backlighting, rim lighting, silhouette, glowing hair, volumetric light' },
  { re: /柔光|散射光|柔和光线|窗光/, en: 'soft lighting, diffused light, window lighting, shallow depth of field' },
  { re: /百叶窗|暗调|明暗对比|光影交错/, en: 'chiaroscuro, venetian blinds, striped shadows, dramatic lighting' },
  { re: /飘雪|雪景|大雪|雪夜/, en: 'snow, falling snow, snowing, winter, cold lighting' },
  { re: /薄雾|迷雾|雾气|朦胧/, en: 'mist, fog, haze, atmospheric perspective, volumetric' },
  { re: /倒影|水影|积水|镜面/, en: 'water reflection, puddle reflection, mirror reflection, symmetrical' },
  { re: /特写|近景|面部特写/, en: 'close-up, medium close-up, shallow depth of field, bokeh' },
  { re: /远景|全景|大远景|宏大/, en: 'wide shot, full body, establishing shot, negative space' },
  { re: /俯视|俯拍|仰视|仰拍|过肩/, en: 'from above, from below, low angle, over-the-shoulder, dutch angle' },

  // 穿搭与场景（15 组）
  { re: /白衬衫|衬衫|衬衣/, en: 'white shirt, collared shirt, crisp fabric, unbuttoned collar' },
  { re: /西装|职场|正装|西服/, en: 'business suit, tailored blazer, dress shirt, office lady, formal' },
  { re: /连衣裙|长裙|礼服|晚礼服/, en: 'dress, evening gown, flowing skirt, velvet, silk' },
  { re: /毛衣|针织|开衫|羊绒/, en: 'knit sweater, cardigan, cashmere, turtleneck, loose sweater' },
  { re: /风衣|大衣|呢大衣/, en: 'trench coat, wool overcoat, tailored coat, lapel' },
  { re: /汉服|古装|襦裙|广袖|长袍/, en: 'hanfu, chinese clothes, wide sleeves, embroidered, hairpin' },
  { re: /旗袍/, en: 'cheongsam, qipao, china dress, side slit, frog buttons' },
  { re: /铠甲|轻甲|盔甲|战袍/, en: 'armor, light armor, breastplate, cloak, leather straps' },
  { re: /校服|水手服|学院/, en: 'school uniform, serafuku, pleated skirt, blazer' },
  { re: /居家|睡衣|浴袍|家居服/, en: 'loungewear, pajamas, bathrobe, linen shirt, messy bedsheets' },
  { re: /咖啡馆|咖啡厅|茶室/, en: 'cafe, wooden table, coffee cup, window seat, warm interior' },
  { re: /卧室|床边|寝室|卧房/, en: 'bedroom, bed, pillow, soft indoor light' },
  { re: /书房|办公室|图书馆/, en: 'library, office, desk, bookshelves, warm lamp' },
  { re: /森林|竹林|树荫|庭院/, en: 'forest, bamboo forest, tree shade, dappled sunlight, courtyard' },
  { re: /海边|沙滩|海岸/, en: 'beach, ocean, coastal, sea breeze, sunlight' },
];

const ZH_STOP_2GRAMS = new Set([
  '今天', '天气', '不错', '坐在', '房间', '里面', '喝水', '看书', '说话', '看着',
  '起来', '知道', '什么', '没有', '自己', '他们', '她们', '我们', '你们', '一个',
  '一些', '这里', '那里', '这样', '那样', '时候', '觉得', '已经', '还是', '因为',
  '所以', '但是', '不过', '虽然', '如果', '可以', '只是', '现在', '刚才', '之后',
  '之前', '于是', '然后', '接着', '突然', '慢慢', '轻轻', '微微', '有些', '一点',
  '似乎', '好像', '仿佛', '依然', '依旧', '怎么', '东西', '事情', '上午', '下午',
  '晚上', '早上', '中午', '每天', '平时', '日常',
]);

const EN_GENERIC_SYN_TOKENS = new Set([
  'soft', 'light', 'indoor', 'indoors', 'outdoor', 'outdoors', 'warm', 'cool',
  'dark', 'deep', 'high', 'low', 'wide', 'long', 'short', 'small', 'large',
  'open', 'closed', 'with', 'and', 'the', 'over', 'side', 'front', 'back',
  'hand', 'hands', 'eyes', 'hair', 'curtains', 'pillow', 'room', 'bed', 'bedroom',
  'window', 'sitting', 'standing', 'looking', 'relaxed', 'posture',
]);

const GENERIC_RX_NONSPECIFIC_ZH = new Set([
  '房间', '卧室', '床边', '室内', '窗边', '沙发', '座椅', '桌子', '坐在', '站着',
]);

let cachedVaultIndex = null;

function normalizeRating(r) {
  const up = String(r || 'S').trim().toUpperCase();
  if (up === 'X' || up === 'R' || up === 'S') return up;
  return 'S';
}

function getSynonymExpansionTerms(text) {
  const src = String(text || '').trim();
  if (!src) return [];
  const added = [];
  const seen = new Set();
  for (const rule of ZH_VISUAL_SYNONYMS) {
    if (rule.re.test(src)) {
      for (const term of rule.en.split(',')) {
        const clean = term.trim().toLowerCase();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          added.push(clean);
        }
      }
    }
  }
  return added;
}

/**
 * 中文剧情动词/神态/光影/穿搭近义词扩展
 * @param {string} text
 * @returns {string}
 */
function expandChineseVisualSynonyms(text) {
  const src = String(text || '').trim();
  if (!src) return '';
  const added = getSynonymExpansionTerms(src);
  if (!added.length) return src;
  return `${src} ${added.join(' ')}`;
}

function addEnTokensInto(text, outSet) {
  if (!text) return;
  const raw = String(text).toLowerCase();
  const re = /[a-z0-9_+#-]{2,}/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const tok = m[0];
    outSet.add(tok);
    if (tok.includes('_')) {
      const subs = tok.split('_');
      for (let i = 0; i < subs.length; i += 1) {
        if (subs[i].length >= 2) outSet.add(subs[i]);
      }
    }
  }
}

function addZhTokensInto(text, outSet) {
  if (!text) return;
  const raw = String(text);
  const re = /[\u4e00-\u9fff]+/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const seg = m[0];
    outSet.add(seg);
    for (let i = 0; i < seg.length - 1; i += 1) {
      outSet.add(seg.slice(i, i + 2));
    }
  }
}

function tokenizeEn(text) {
  const s = new Set();
  addEnTokensInto(text, s);
  return Array.from(s);
}

function tokenizeZh(text) {
  const s = new Set();
  addZhTokensInto(text, s);
  return Array.from(s);
}

function hasRichMeta(meta) {
  if (!meta || typeof meta !== 'object') return false;
  return Boolean(meta.prose_en || meta.foreground || meta.lighting || meta.gaze || meta.detail || meta.shot);
}

function buildEntrySearchData(entry) {
  const zh = String(entry.zh || '').trim();
  const en = String(entry.en || '').trim();
  const rawKws = Array.isArray(entry.keywords) ? entry.keywords : [];
  const rating = normalizeRating(entry.rating);
  const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : null;

  const enTokens = new Set();
  const zhTokens = new Set();
  addEnTokensInto(en, enTokens);
  addZhTokensInto(zh, zhTokens);

  if (meta) {
    if (meta.shot) addEnTokensInto(meta.shot, enTokens);
    if (meta.lighting) addEnTokensInto(meta.lighting, enTokens);
    if (meta.foreground) addEnTokensInto(meta.foreground, enTokens);
    if (meta.prose_en) addEnTokensInto(meta.prose_en, enTokens);
    if (meta.gaze) addZhTokensInto(meta.gaze, zhTokens);
    if (meta.detail) addZhTokensInto(meta.detail, zhTokens);
    if (meta.category) addZhTokensInto(meta.category, zhTokens);
  }

  const kwLower = [];
  for (let i = 0; i < rawKws.length; i += 1) {
    const kw = String(rawKws[i] || '').trim();
    if (!kw) continue;
    kwLower.push(kw.toLowerCase());
    addEnTokensInto(kw, enTokens);
    addZhTokensInto(kw, zhTokens);
  }

  return {
    id: String(entry.id || ''),
    zh,
    en,
    rating,
    ratingLevel: RATING_ORDER[rating],
    keywords: kwLower,
    meta,
    isStructured: hasRichMeta(meta),
    enText: en.toLowerCase(),
    zhText: zh.toLowerCase(),
    enTokens,
    zhTokens,
  };
}

function ensureBucketIndexed(index, bucketName) {
  if (index.inverted[bucketName]) return;
  const rawList = index.rawBuckets[bucketName] || [];
  const items = new Array(rawList.length);
  const tokenMap = new Map();

  for (let i = 0; i < rawList.length; i += 1) {
    const rec = buildEntrySearchData(rawList[i]);
    items[i] = rec;

    for (const tok of rec.enTokens) {
      let idxSet = tokenMap.get(tok);
      if (!idxSet) {
        idxSet = [];
        tokenMap.set(tok, idxSet);
      }
      idxSet.push(i);
    }
    for (const tok of rec.zhTokens) {
      let idxSet = tokenMap.get(tok);
      if (!idxSet) {
        idxSet = [];
        tokenMap.set(tok, idxSet);
      }
      idxSet.push(i);
    }
  }

  index.buckets[bucketName] = items;
  index.inverted[bucketName] = tokenMap;
}

function loadVaultIndex() {
  if (cachedVaultIndex) return cachedVaultIndex;

  let parsed = { version: '2.0.0', buckets: {} };
  try {
    const raw = fs.readFileSync(VAULT_PATH, 'utf8');
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`加载词料库 generic-vault.json 失败: ${err.message}`);
  }

  const rawBuckets = {};
  const buckets = {};
  const inverted = {};
  let totalCount = Number(parsed?.stats?.totalEntries) || 0;
  let structuredCount = Number(parsed?.stats?.structuredEntries) || 0;

  if (!totalCount) {
    for (const bucketName of BUCKET_NAMES) {
      const list = Array.isArray(parsed?.buckets?.[bucketName]) ? parsed.buckets[bucketName] : [];
      totalCount += list.length;
      for (let i = 0; i < list.length; i += 1) {
        if (hasRichMeta(list[i]?.meta)) structuredCount += 1;
      }
    }
  }

  for (const bucketName of BUCKET_NAMES) {
    const rawList = Array.isArray(parsed?.buckets?.[bucketName]) ? parsed.buckets[bucketName] : [];
    rawBuckets[bucketName] = rawList;
    buckets[bucketName] = rawList;
    inverted[bucketName] = null;
  }

  const verifiedTags = Array.isArray(parsed.verifiedTags) ? parsed.verifiedTags : [];

  cachedVaultIndex = {
    version: parsed.version || '2.0.0',
    totalCount,
    structuredCount,
    verifiedTagsCount: verifiedTags.length,
    verifiedTags,
    rawBuckets,
    buckets,
    inverted,
  };
  return cachedVaultIndex;
}

function querySingleBucket(bucketName, queryText, { maxRatingLevel = 2, limit = 8 } = {}) {
  const q = String(queryText || '').trim();
  if (!q) return [];

  const index = loadVaultIndex();
  ensureBucketIndexed(index, bucketName);
  const items = index.buckets[bucketName] || [];
  const tokenMap = index.inverted[bucketName];
  if (!items.length || !tokenMap) return [];

  const qLower = q.toLowerCase();
  const qEnTokens = tokenizeEn(q);
  const qZhTokens = tokenizeZh(q).filter((tok) => !ZH_STOP_2GRAMS.has(tok));

  // 融合中文剧情动词/神态/光影/穿搭近义词扩展（仅保留完整短语或高区分度英文词，防 generic 词泛化误伤）
  const synPhrases = getSynonymExpansionTerms(q);
  const synEnTokens = tokenizeEn(synPhrases.join(' '))
    .filter((t) => !qEnTokens.includes(t) && !EN_GENERIC_SYN_TOKENS.has(t));

  const qAllTokens = [...qEnTokens, ...qZhTokens, ...synEnTokens];

  // 倒排候选召回
  const candidateHits = new Map();
  for (const tok of qAllTokens) {
    const list = tokenMap.get(tok);
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const idx = list[i];
      candidateHits.set(idx, (candidateHits.get(idx) || 0) + 1);
    }
  }

  // 若极短查询且倒排未命中，回退子串扫描（跳过长句与停用词）
  if (candidateHits.size === 0 && qLower.length <= 16 && !ZH_STOP_2GRAMS.has(qLower)) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.ratingLevel > maxRatingLevel) continue;
      if (item.zhText.includes(qLower) || item.enText.includes(qLower)) {
        candidateHits.set(i, 1);
      }
    }
  }

  const scored = [];
  const queryPhrases = qLower
    .split(/[,，、;；|/\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !ZH_STOP_2GRAMS.has(s));
  const qEnSet = new Set(qEnTokens);

  for (const idx of candidateHits.keys()) {
    const item = items[idx];
    if (item.ratingLevel > maxRatingLevel) continue;

    let score = 0;
    let specificHits = 0;
    let zhTwoGramHits = 0;

    for (const tok of qEnTokens) {
      if (item.enTokens.has(tok)) {
        score += 2.2;
        if (!EN_GENERIC_SYN_TOKENS.has(tok)) specificHits += 1;
      }
    }
    for (const tok of qZhTokens) {
      if (item.zhTokens.has(tok)) {
        const isLong = tok.length >= 3;
        score += isLong ? 2.6 : 1.5;
        if (!GENERIC_RX_NONSPECIFIC_ZH.has(tok)) {
          if (isLong) specificHits += 1;
          else zhTwoGramHits += 1;
        }
      }
    }
    for (const tok of synEnTokens) {
      if (!qEnSet.has(tok) && item.enTokens.has(tok)) {
        score += 1.5;
        specificHits += 1;
      }
    }
    for (const synPh of synPhrases) {
      if (synPh.length >= 4 && item.enText.includes(synPh)) {
        score += 2.4;
        if (!EN_GENERIC_SYN_TOKENS.has(synPh)) specificHits += 1;
      }
    }

    for (const ph of queryPhrases) {
      if (item.zhText === ph || item.enText === ph) {
        score += 6;
        specificHits += 1;
      } else if (item.zhText.includes(ph) || item.enText.includes(ph)) {
        score += 3;
        if (!GENERIC_RX_NONSPECIFIC_ZH.has(ph)) specificHits += 1;
      }
      for (const kw of item.keywords) {
        if (kw === ph) {
          score += 4.5;
          specificHits += 1;
        } else if (kw.includes(ph) && ph.length >= 2 && !GENERIC_RX_NONSPECIFIC_ZH.has(ph)) {
          score += 2;
          specificHits += 1;
        }
      }
    }

    // 最低有效得分门槛 + R/X 高分级词条专属高区分度门禁（禁止仅靠通用场所/单字加分浮出）
    if (score < 2.2) continue;
    if (item.ratingLevel >= 1) {
      const hasStrongRxSignal = specificHits >= 1 || zhTwoGramHits >= 2;
      if (score < 3.0 || !hasStrongRxSignal) continue;
    }

    // 对携带结构化 meta 的精品配方在通过门槛后给予适度优先级加权
    if (item.isStructured) {
      score = score * 1.35 + 0.4;
    }
    const out = {
      id: item.id,
      zh: item.zh,
      en: item.en,
      rating: item.rating,
      score: Math.round(score * 100) / 100,
    };
    if (item.meta) out.meta = item.meta;
    scored.push(out);
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.en.length - b.en.length;
  });

  return scored.slice(0, Math.max(1, limit));
}

/**
 * 双语倒排检索四桶词料
 * @param {object} queries
 * @param {{ maxRating?: 'S'|'R'|'X', perBucketLimit?: number }} [options]
 */
function queryVaultBuckets(queries = {}, { maxRating = 'X', perBucketLimit = 8 } = {}) {
  const cap = normalizeRating(maxRating);
  const maxRatingLevel = RATING_ORDER[cap];
  const limit = Math.max(1, Math.min(30, Number(perBucketLimit) || 8));

  const result = {};
  for (const bucketName of BUCKET_NAMES) {
    const q = queries && typeof queries === 'object' ? (queries[bucketName] || '') : '';
    result[bucketName] = querySingleBucket(bucketName, q, { maxRatingLevel, limit });
  }
  return result;
}

function formatSingleBucketItem(bucketName, it) {
  if (!it || typeof it !== 'object') return '';
  const m = it.meta && typeof it.meta === 'object' ? it.meta : null;
  if (!m) return `${it.zh}(${it.en})`;

  if (bucketName === 'camera_lighting') {
    const dims = [
      m.shot ? `景别:${m.shot}` : '',
      m.angle ? `机位:${m.angle}` : '',
      m.foreground ? `前景:${m.foreground}` : '',
      m.lighting ? `光影:${m.lighting}` : '',
      m.color_temp ? `色温:${m.color_temp}` : '',
      m.aspect ? `画幅:${m.aspect}` : '',
    ].filter(Boolean);
    return dims.length
      ? `${it.zh} [${dims.join(' / ')}] -> Tags: ${it.en}`
      : `${it.zh}(${it.en})`;
  }

  if (bucketName === 'pose') {
    return m.prose_en
      ? `${it.zh} [T5动态:${m.prose_en}] -> Tags: ${it.en}`
      : `${it.zh}(${it.en})`;
  }

  if (bucketName === 'expression') {
    const dims = [
      m.gaze ? `视线:${m.gaze}` : '',
      m.detail ? `四维微表情:${m.detail}` : '',
    ].filter(Boolean);
    return dims.length
      ? `${it.zh} [${dims.join(' / ')}] -> Tags: ${it.en}`
      : `${it.zh}(${it.en})`;
  }

  if (bucketName === 'wardrobe_scene') {
    const head = m.category ? `[${m.category}] ` : '';
    const detail = m.detail ? `${m.detail} ` : '';
    return `${it.zh} ${head}${detail}-> Tags: ${it.en}`.trim();
  }

  return `${it.zh}(${it.en})`;
}

/**
 * 将召回条目格式化为清晰的多维参考文本（支持按帧映射或单帧四桶对象）
 * @param {object} vaultByFrame
 * @returns {string}
 */
function formatStructuredVaultReference(vaultByFrame = {}) {
  if (!vaultByFrame || typeof vaultByFrame !== 'object') {
    return '（本次无词料桶额外命中，请直接使用标准 Danbooru 标签）';
  }

  // 兼容直接传入单帧四桶对象 { pose: [...], expression: [...] }
  const topKeys = Object.keys(vaultByFrame);
  const isSingleBucketMap = topKeys.some((k) => BUCKET_NAMES.includes(k));
  const frameEntries = isSingleBucketMap
    ? [['frame', vaultByFrame]]
    : Object.entries(vaultByFrame);

  const blocks = [];
  for (const [frameId, buckets] of frameEntries) {
    if (!buckets || typeof buckets !== 'object') continue;
    const header = isSingleBucketMap ? '[词料桶多维参考]' : `[帧 ${frameId} 词料桶多维参考]`;
    const lines = [header];
    for (const bucketName of BUCKET_NAMES) {
      const items = buckets[bucketName];
      if (!Array.isArray(items) || !items.length) continue;
      lines.push(`- ${bucketName}:`);
      for (const it of items) {
        const formatted = formatSingleBucketItem(bucketName, it);
        if (formatted) lines.push(`  * ${formatted}`);
      }
    }
    if (lines.length > 1) blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n') || '（本次无词料桶额外命中，请直接使用标准 Danbooru 标签）';
}

function getVaultStats() {
  const idx = loadVaultIndex();
  return {
    version: idx.version,
    totalCount: idx.totalCount,
    structuredCount: idx.structuredCount,
    verifiedTagsCount: idx.verifiedTagsCount,
    buckets: BUCKET_NAMES.reduce((acc, name) => {
      acc[name] = idx.buckets[name].length;
      return acc;
    }, {}),
  };
}

module.exports = {
  BUCKET_NAMES,
  RATING_ORDER,
  ZH_STOP_2GRAMS,
  loadVaultIndex,
  querySingleBucket,
  queryVaultBuckets,
  getVaultStats,
  expandChineseVisualSynonyms,
  formatStructuredVaultReference,
};
