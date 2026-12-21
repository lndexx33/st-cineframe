'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VISUAL_VAULT_DIR = 'E:/ZC/02-素材/视觉基底/vault';
const OUTPUT_PATH = path.resolve(__dirname, '../server-plugin/assets/generic-vault.json');

const RATING_ORDER = { S: 0, R: 1, X: 2 };

// 过滤特定单卡私有世界/特定版权作品或专有角色名，保持词库 100% 面向全体玩家通用
const PRIVATE_OR_IP_RE = /(?:归期迟迟|南风过梧桐|心动狩猎|仙缘劫|天玄|修仙大世界|原神|星穹铁道|崩坏|明日方舟|碧蓝航线|绝区零|fgo|fate\/|genshin|honkai|blue archive|arknights|azur lane|nikke|touhou|vocaloid|hololive|nijisanji|雷电将军|刻晴|甘雨|胡桃|芙宁娜|神里绫华|钟离|宵宫|纳西妲|八重神子|初音未来|顾沉舟|林晚|苏绾|陈默|黎知|谢凛|江浸月|沈清漪)/i;

// 不适用于通用场景词库的极端偏离分类
const EXCLUDED_CATEGORIES = new Set(['04b_兽交']);

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function normalizeRating(r) {
  const up = String(r || 'S').trim().toUpperCase();
  if (up === 'X' || up === 'R' || up === 'S') return up;
  return 'S';
}

function cleanTagsString(raw) {
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t || '').trim()).filter(Boolean).join(', ');
  }
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');
}

function isGenericSafeEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.enabled === false) return false;
  if (EXCLUDED_CATEGORIES.has(String(entry.category || '').trim())) return false;
  const probe = [
    entry.id,
    entry.zh,
    entry.title,
    entry.en,
    Array.isArray(entry.tags) ? entry.tags.join(', ') : entry.tags,
    Array.isArray(entry.keywords) ? entry.keywords.join(', ') : entry.keywords,
    entry.prose_en,
  ].filter(Boolean).join(' ');
  if (PRIVATE_OR_IP_RE.test(probe)) return false;
  return true;
}

const KEYWORD_STOPWORDS = new Set([
  '今天', '天气', '不错', '坐在', '房间', '里面', '喝水', '看书', '说话', '看着',
  '起来', '知道', '什么', '没有', '自己', '他们', '她们', '我们', '你们', '一个',
]);

function dedupeStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || '').trim();
    if (!s || s.length < 2) continue;
    const key = s.toLowerCase();
    if (KEYWORD_STOPWORDS.has(s) || KEYWORD_STOPWORDS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function extractFashionDetail(content = '') {
  const src = String(content || '').trim();
  if (!src) return '';
  const grab = (label) => {
    const re = new RegExp(`(?:^|\\n)\\s*${label}:\\s*([^\\n]+)`, 'i');
    const m = re.exec(src);
    return m ? m[1].trim() : '';
  };
  const parts = [];
  const items = grab('单品');
  const colors = grab('配色');
  const acc = grab('可选配饰');
  const tips = grab('搭配技巧');
  if (items) parts.push(`单品:${items.slice(0, 48)}`);
  if (colors) parts.push(`配色:${colors.slice(0, 32)}`);
  if (acc) parts.push(`配饰:${acc.slice(0, 36)}`);
  if (!parts.length && tips) parts.push(tips.slice(0, 72));
  return parts.join(' | ').slice(0, 140);
}

function buildExpressionDetailFromTags(tagsStr = '', gaze = '') {
  const tags = cleanTagsString(tagsStr).toLowerCase();
  const dims = [];
  if (/(bright|glistening|watery|widened|narrowed|upturned|downcast|half-closed|lidded|crescent|unfocused|sharp|soft|piercing)\s+(?:eyes|gaze|pupils)|eyelashes|constricted pupils/.test(tags)) {
    dims.push('眼神眉眼已锚定');
  }
  if (/(smile|smirk|parted lips|biting lip|pout|frown|open mouth|closed-lip|lips|grimace)/.test(tags)) {
    dims.push('唇态微动');
  }
  if (/(blush|flushed|tears|sweat|brow|eyebrow|head tilt|averted)/.test(tags)) {
    dims.push('面部微反应');
  }
  if (gaze) dims.unshift(gaze.split('—')[0].trim());
  return dims.join(' / ');
}

/* ============================================================================
 * 高美学精选补充条目（v2 新增通用电影感配方）
 * ============================================================================ */

const EXTRA_CAMERA_LIGHTING = [
  {
    id: 'ccl-v2-01-ots-depth-frame',
    zh: '过肩景深框景特写',
    en: 'over-the-shoulder, medium close-up, shallow depth of field, blurry foreground shoulder, soft key light, bokeh',
    rating: 'S',
    keywords: ['过肩', '景深', '框景', '对话', '偷看', 'over-the-shoulder', 'depth of field'],
    meta: {
      shot: 'medium close-up',
      angle: 'over-the-shoulder, eye-level',
      foreground: 'blurry foreground shoulder silhouette framing the edge',
      lighting: 'soft natural side key light, subtle hair rim light',
      color_temp: 'warm neutral interior light against soft cool depth shadows',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-02-rain-window-bokeh',
    zh: '雨窗水痕前景虚化',
    en: 'upper body, looking through window, rain-streaked glass, blurry foreground, condensation, cool blue ambient light, warm indoor rim light',
    rating: 'S',
    keywords: ['雨窗', '水痕', '玻璃', '雨夜', '前景虚化', 'rain', 'window', 'bokeh'],
    meta: {
      shot: 'upper body',
      angle: 'eye-level, slight side angle through glass',
      foreground: 'blurry foreground, rain-streaked windowpane and water droplets',
      lighting: 'cool overcast rain key light, warm indoor lamp rim lighting',
      color_temp: 'misty slate-blue rain exterior contrasting warm amber interior',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-03-venetian-chiaroscuro',
    zh: '百叶窗明暗对照光影',
    en: 'medium shot, venetian blinds, chiaroscuro, striped shadows, dramatic lighting, high contrast, moody indoor light',
    rating: 'S',
    keywords: ['百叶窗', '明暗', '光影', '条纹阴影', '深沉', 'chiaroscuro', 'venetian blinds', 'shadows'],
    meta: {
      shot: 'medium shot',
      angle: 'three-quarter view, slightly low eye-level',
      foreground: 'sharp striped window blind shadows falling across mid-frame',
      lighting: 'directional hard sunlight through blinds, chiaroscuro key light, deep shadow fill',
      color_temp: 'crisp golden sunbeams slicing cool charcoal indoor shadows',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-04-tyndall-volumetric-rim',
    zh: '丁达尔体积逆光轮廓',
    en: 'cowboy shot, volumetric lighting, god rays, backlighting, rim lighting, floating dust, atmospheric haze',
    rating: 'S',
    keywords: ['丁达尔', '体积光', '逆光', '光束', '尘埃', 'volumetric', 'god rays', 'rim light'],
    meta: {
      shot: 'cowboy shot',
      angle: 'eye-level, slight wide perspective',
      foreground: 'floating dust particles illuminated in foreground light shafts',
      lighting: 'strong volumetric backlighting, crisp golden rim light on hair and shoulders',
      color_temp: 'luminous honey-gold rays piercing cool dusty shadows',
      aspect: '1024x1024',
    },
  },
  {
    id: 'ccl-v2-05-dutch-angle-tension',
    zh: '倾斜轴线张力构图',
    en: 'cowboy shot, dutch angle, dynamic angle, dramatic shadows, side lighting, cinematic composition',
    rating: 'S',
    keywords: ['倾斜', '张力', '对峙', '压迫', '动荡', 'dutch angle', 'dynamic', 'tension'],
    meta: {
      shot: 'cowboy shot',
      angle: 'dutch angle, slight low tilt',
      foreground: 'tilted architectural edge leading into frame',
      lighting: 'hard side key light, sharp rim separation against dark background',
      color_temp: 'cool steel-blue shadows with pale amber highlight edge',
      aspect: '1216x832',
    },
  },
  {
    id: 'ccl-v2-06-water-reflection-symmetry',
    zh: '水面倒影对称框景',
    en: 'wide shot, water reflection, puddle reflection, symmetrical composition, soft twilight light, atmospheric',
    rating: 'S',
    keywords: ['水面', '倒影', '积水', '对称', '镜像', 'reflection', 'puddle', 'water'],
    meta: {
      shot: 'wide shot',
      angle: 'low angle near water surface',
      foreground: 'rippling puddle surface mirroring lights in foreground',
      lighting: 'soft twilight ambient light with shimmering specular reflections',
      color_temp: 'lavender-blue dusk sky balanced by warm streetlamp reflections',
      aspect: '1216x832',
    },
  },
  {
    id: 'ccl-v2-07-dual-temp-neon-candle',
    zh: '冷暖双色温霓虹夜影',
    en: 'medium close-up, split lighting, warm amber light, cool cyan rim light, neon night, bokeh, shallow depth of field',
    rating: 'S',
    keywords: ['冷暖', '双色温', '霓虹', '夜影', '赛博', 'neon', 'split lighting'],
    meta: {
      shot: 'medium close-up',
      angle: 'three-quarter profile, eye-level',
      foreground: 'out-of-focus neon orbs in foreground edge',
      lighting: 'warm amber-magenta key on cheek, cool electric-cyan rim light',
      color_temp: 'warm coral-amber key clashing crisply against icy teal night rim',
      aspect: '1024x1024',
    },
  },
  {
    id: 'ccl-v2-08-doorway-natural-frame',
    zh: '门框廊柱天然画框纵深',
    en: 'cowboy shot, framing, doorway, foreground architecture, depth of field, warm interior light, silhouette edges',
    rating: 'S',
    keywords: ['门框', '廊柱', '画框', '窥探', '纵深', 'doorway', 'framing'],
    meta: {
      shot: 'cowboy shot',
      angle: 'eye-level looking through architectural threshold',
      foreground: 'darkened doorframe edge creating natural frame-within-frame',
      lighting: 'warm interior spill light illuminating subject from the side',
      color_temp: 'dim cool hallway foreground into warm golden inner room',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-09-low-angle-authority',
    zh: '仰角权势压迫轮廓光',
    en: 'cowboy shot, from below, low angle, dramatic lighting, rim lighting, imposing presence, deep shadows',
    rating: 'S',
    keywords: ['仰角', '俯视', '压迫感', '气场', 'low angle', 'from below'],
    meta: {
      shot: 'cowboy shot',
      angle: 'from below, low-angle upward perspective',
      foreground: 'minimal foreground space emphasizing vertical stature',
      lighting: 'overhead cool key with sharp backlit rim outlining silhouette',
      color_temp: 'cool slate-indigo contrast with crisp silver edge highlights',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-10-high-angle-solitude',
    zh: '俯角孤寂大留白构图',
    en: 'wide shot, from above, high angle, negative space, soft shadows, quiet atmosphere, lonely',
    rating: 'S',
    keywords: ['俯角', '留白', '孤寂', '高视角', 'high angle', 'from above', 'negative space'],
    meta: {
      shot: 'wide shot',
      angle: 'from above, high-angle downward gaze',
      foreground: 'clean architectural floor or foliage edge leaving negative space',
      lighting: 'diffused overcast daylight with soft elongated floor shadows',
      color_temp: 'muted cool grey-blue daylight with desaturated earth tones',
      aspect: '1216x832',
    },
  },
  {
    id: 'ccl-v2-11-backlit-glowing-hair',
    zh: '逆光发丝透光辉柔边',
    en: 'upper body, backlighting, glowing hair, sunlight, subtle lens flare, warm light, shallow depth of field',
    rating: 'S',
    keywords: ['逆光', '发丝', '发光', '柔光', '午后', 'backlighting', 'glowing hair', 'lens flare'],
    meta: {
      shot: 'upper body',
      angle: 'eye-level, slight side profile',
      foreground: 'soft sunlit haze and airy bokeh flecks',
      lighting: 'strong golden sun backlighting piercing hair strands, gentle bounce fill on face',
      color_temp: 'warm champagne-gold halo over soft ivory skin tones',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-12-wet-street-neon-reflection',
    zh: '雨后湿街霓虹光斑远景',
    en: 'full body, wide shot, wet street, reflections, night, neon lights, city lights bokeh, atmospheric',
    rating: 'S',
    keywords: ['雨后', '湿街', '街景', '夜晚', '倒影', 'wet street', 'night', 'reflections'],
    meta: {
      shot: 'full body',
      angle: 'slightly low street-level wide framing',
      foreground: 'slick asphalt mirroring colorful streetlamps',
      lighting: 'ambient neon signage key light with cool misty street backlight',
      color_temp: 'deep midnight navy pavement streaked with warm amber and cyan reflections',
      aspect: '1216x832',
    },
  },
  {
    id: 'ccl-v2-13-fireplace-warm-bokeh',
    zh: '炉火微醺暖调浅景深',
    en: 'medium close-up, fireplace, warm glow, amber lighting, shallow depth of field, soft shadows, intimate atmosphere',
    rating: 'S',
    keywords: ['炉火', '壁炉', '暖调', '微醺', '室内', 'fireplace', 'warm glow'],
    meta: {
      shot: 'medium close-up',
      angle: 'eye-level, relaxed three-quarter framing',
      foreground: 'warm floating ember bokeh in foreground corner',
      lighting: 'flickering warm hearth key light, subtle cool window moonlight fill',
      color_temp: 'rich burnt-orange hearth glow against muted slate shadows',
      aspect: '1024x1024',
    },
  },
  {
    id: 'ccl-v2-14-dappled-tree-sunlight',
    zh: '林荫斑驳碎金光影',
    en: 'cowboy shot, dappled sunlight, tree shade, soft breeze, warm summer light, blurry leaves foreground',
    rating: 'S',
    keywords: ['树影', '斑驳', '林荫', '阳光', '夏日', 'dappled sunlight', 'tree shade'],
    meta: {
      shot: 'cowboy shot',
      angle: 'eye-level, natural candid framing',
      foreground: 'soft-focus swaying green leaves at top frame edge',
      lighting: 'dappled afternoon sunlight filtering through canopy',
      color_temp: 'fresh emerald-green foliage tones warmed by golden sunlight flecks',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-15-moonlit-mist-silver-rim',
    zh: '月下薄雾冷银轮廓光',
    en: 'full body, moonlight, mist, fog, cool rim lighting, silver glow, night, atmospheric perspective',
    rating: 'S',
    keywords: ['月光', '薄雾', '冷银', '夜雾', '古风夜色', 'moonlight', 'mist', 'silver'],
    meta: {
      shot: 'full body',
      angle: 'eye-level wide atmospheric framing',
      foreground: 'low drifting mist wisps along the ground',
      lighting: 'cool silver moonlight rim light, soft ambient night fill',
      color_temp: 'silvery pale-blue moonlight cutting through deep indigo mist',
      aspect: '832x1216',
    },
  },
  {
    id: 'ccl-v2-16-corridor-vanishing-depth',
    zh: '长廊纵深透视框景',
    en: 'wide shot, corridor, vanishing point, depth of field, dim lighting, architectural symmetry, silhouette',
    rating: 'S',
    keywords: ['走廊', '长廊', '纵深', '透视', '对称', 'corridor', 'vanishing point'],
    meta: {
      shot: 'wide shot',
      angle: 'eye-level centered one-point perspective',
      foreground: 'softly blurred corridor pillars framing left and right edges',
      lighting: 'distant doorway light backlighting figure down the hall',
      color_temp: 'cool shadowed hallway receding toward pale warm exit light',
      aspect: '1216x832',
    },
  },
  {
    id: 'ccl-v2-17-car-window-motion-blur',
    zh: '车窗掠影动态虚化',
    en: 'medium close-up, car interior, looking out window, motion blur, city lights bokeh, moody lighting',
    rating: 'S',
    keywords: ['车窗', '车内', '动态模糊', '夜景', '行驶', 'car interior', 'motion blur'],
    meta: {
      shot: 'medium close-up',
      angle: 'interior side angle near car window',
      foreground: 'dark window pillar frame and glass reflection',
      lighting: 'passing streetlamp streaks casting warm-cool rhythmic highlights',
      color_temp: 'cool dark cabin interior lit by fleeting amber city streaks',
      aspect: '1216x832',
    },
  },
  {
    id: 'ccl-v2-18-stage-spotlight-haze',
    zh: '舞台聚光烟雾穿透',
    en: 'cowboy shot, spotlight, stage lights, haze, volumetric rays, dramatic rim light, dark background',
    rating: 'S',
    keywords: ['舞台', '聚光灯', '烟雾', '光束', 'spotlight', 'stage', 'haze'],
    meta: {
      shot: 'cowboy shot',
      angle: 'slightly low audience-eye angle',
      foreground: 'wispy stage haze catching stray rim light',
      lighting: 'crisp overhead spotlight beam cutting smoky dark background',
      color_temp: 'cool white spotlight core fading into deep violet-black stage air',
      aspect: '832x1216',
    },
  },
];

const EXTRA_EXPRESSIONS = [
  {
    id: 've-v2-01-restrained-gentle-smile',
    zh: '克制浅笑眼底微暖',
    en: 'restrained gentle smile, soft eyes, relaxed eyebrows, closed-lip smile, warm gaze',
    rating: 'S',
    keywords: ['克制', '浅笑', '微笑', '温柔', '含蓄', 'restrained smile', 'gentle smile'],
    meta: {
      gaze: 'direct_soft — 柔和平视对方，眼底微暖',
      detail: '眼神高光柔和 / 眉眼舒展微弯 / 唇角克制轻扬闭合 / 神态松弛不假笑',
    },
  },
  {
    id: 've-v2-02-cool-appraising-gaze',
    zh: '疏离审视半垂眼帘',
    en: 'coolly appraising gaze, half-lidded eyes, unsmiling, slight chin tilt, sharp eyes, composed',
    rating: 'S',
    keywords: ['疏离', '审视', '冷淡', '打量', '平静', 'appraising', 'half-lidded', 'aloof'],
    meta: {
      gaze: 'sidelong_appraising — 微抬下颌冷静审视来人',
      detail: '微收细高光 / 上眼睑半垂眉峰平直 / 双唇轻抿平直 / 冷静疏离压迫感',
    },
  },
  {
    id: 've-v2-03-suppressed-biting-lip',
    zh: '隐忍咬唇蹙眉微颤',
    en: 'biting lower lip, furrowed brow, glistening eyes, suppressed emotion, averted gaze, tense jaw',
    rating: 'S',
    keywords: ['隐忍', '咬唇', '克制情绪', '委屈', '忍耐', 'biting lip', 'furrowed brow'],
    meta: {
      gaze: 'averted_tense — 微微侧目回避视线压抑情绪',
      detail: '眼眶微湿润反光 / 眉头轻蹙 / 轻咬下唇 / 下颌线微绷',
    },
  },
  {
    id: 've-v2-04-startled-constricted-pupils',
    zh: '惊愕瞳孔微缩启唇',
    en: 'widened eyes, constricted pupils, parted lips, startled expression, raised eyebrows, subtle intake of breath',
    rating: 'S',
    keywords: ['惊愕', '震惊', '瞳孔微缩', '愣住', '吃惊', 'startled', 'widened eyes'],
    meta: {
      gaze: 'locked_shock — 骤然定格直视前方',
      detail: '睁大双眸瞳孔微缩 / 眉梢骤抬 / 唇瓣微张似欲言又止 / 屏息停顿',
    },
  },
  {
    id: 've-v2-05-tender-downcast-lashes',
    zh: '温柔垂眸长睫微敛',
    en: 'downcast eyes, long eyelashes, soft tender smile, serene expression, gentle head tilt',
    rating: 'S',
    keywords: ['垂眸', '低眉', '温柔', '宁静', '长睫', 'downcast eyes', 'serene'],
    meta: {
      gaze: 'downward_tender — 视线低垂落在手边或对方肩侧',
      detail: '垂眸长睫投下淡影 / 眉宇松缓 / 嘴角含一抹极淡柔意 / 沉静呼吸感',
    },
  },
  {
    id: 've-v2-06-playful-raised-brow-smirk',
    zh: '挑眉戏谑勾唇斜睨',
    en: 'one eyebrow raised, playful smirk, sidelong glance, amused eyes, slight head tilt',
    rating: 'S',
    keywords: ['挑眉', '戏谑', '勾唇', '冷笑', '嗤笑', '坏笑', 'smirk', 'raised eyebrow'],
    meta: {
      gaze: 'sidelong_teasing — 眼尾斜睨带着审视与调侃',
      detail: '眼波微闪含笑意 / 单侧挑眉 / 一侧嘴角微勾起弧度 / 微歪头',
    },
  },
  {
    id: 've-v2-07-weary-relaxed-sigh',
    zh: '疲惫松弛轻叹微倦',
    en: 'tired eyes, slightly drooped eyelids, parted lips, soft sigh, relaxed expression, subtle fatigue',
    rating: 'S',
    keywords: ['疲惫', '松弛', '倦怠', '轻叹', '乏力', 'tired', 'weary'],
    meta: {
      gaze: 'unfocused_resting — 视线略显涣散望向空处',
      detail: '眼底微倦少许黯淡 / 眼睑微沉眉心舒开 / 唇微启轻吐气息 / 肩颈卸力',
    },
  },
  {
    id: 've-v2-08-fragile-strained-smile',
    zh: '强颜欢笑眼眶微红',
    en: 'strained smile, glistening eyes, slight frown, sad smile, vulnerable, faint blush',
    rating: 'S',
    keywords: ['强颜欢笑', '苦笑', '眼眶微红', '勉强', '脆弱', 'strained smile', 'sad smile'],
    meta: {
      gaze: 'direct_vulnerable — 勉力注视对方掩饰动摇',
      detail: '眼底水光微漾 / 眉尾微垂八字 / 嘴角硬扯起浅笑 / 鼻尖微红',
    },
  },
  {
    id: 've-v2-09-pouting-jealous-averted',
    zh: '微嗔醋意轻撇嘴角',
    en: 'slight pout, averted gaze, furrowed brows, light blush, puffed cheeks, annoyed yet cute',
    rating: 'S',
    keywords: ['吃醋', '微嗔', '赌气', '撇嘴', '鼓腮', '别过脸', 'pout', 'averted gaze'],
    meta: {
      gaze: 'averted_side — 刻意别开视线不看对方',
      detail: '眼尾微挑带着别扭 / 轻蹙双眉 / 双唇微撅轻撇 / 耳尖与脸颊薄红',
    },
  },
  {
    id: 've-v2-10-sharp-resolute-stare',
    zh: '笃定锋锐沉着直视',
    en: 'sharp piercing gaze, steady eyes, serious expression, firm lips, calm composed',
    rating: 'S',
    keywords: ['坚定', '锋锐', '严肃', '沉着', '决意', 'sharp gaze', 'resolute', 'serious'],
    meta: {
      gaze: 'direct_piercing — 目光如炬毫不动摇直视前方',
      detail: '眸光锐利聚神 / 眉宇压低定格 / 唇线紧抿果决 / 气场稳重',
    },
  },
  {
    id: 've-v2-11-distant-absentminded-stare',
    zh: '失神出神远望微怔',
    en: 'distant gaze, blank stare, slightly parted lips, daydreaming, soft focus eyes',
    rating: 'S',
    keywords: ['失神', '出神', '发呆', '恍惚', '望远', 'distant gaze', 'daydreaming'],
    meta: {
      gaze: 'far_unfocused — 视线穿透窗景落在虚空远处',
      detail: '高光散漫微柔 / 眉目全然放松 / 唇瓣无意识微启 / 思绪抽离感',
    },
  },
  {
    id: 've-v2-12-tipsy-dreamy-flush',
    zh: '微醺迷蒙醺笑眼波',
    en: 'flushed cheeks, unfocused dreamy eyes, languid smile, half-closed eyes, glossy lips, warm blush',
    rating: 'S',
    keywords: ['微醺', '醉意', '迷蒙', '脸红', '慵懒', 'tipsy', 'flushed', 'languid'],
    meta: {
      gaze: 'soft_hazy — 眼神迷蒙湿润慢半拍对焦',
      detail: '眼波荡漾水润 / 眼帘慵懒半阖 / 唇瓣微润弯起惬意弧度 / 颧骨至耳廓酡红',
    },
  },
  {
    id: 've-v2-13-teary-holding-back',
    zh: '噙泪强忍下唇微颤',
    en: 'watery eyes, trembling lower lip, looking down, faint blush, holding back tears, furrowed brow',
    rating: 'S',
    keywords: ['噙泪', '含泪', '泪眼', '哭腔', '哽咽', 'watery eyes', 'holding back tears'],
    meta: {
      gaze: 'downcast_glistening — 低垂眼睑不让泪水落下',
      detail: '下睑蓄满泪光未落 / 眉头委屈微蹙 / 下唇轻颤抿住 / 眼尾微红',
    },
  },
  {
    id: 've-v2-14-radiant-genuine-laugh',
    zh: '眉眼弯弯爽朗真笑',
    en: 'bright genuine smile, crescent eyes, open mouth laugh, crinkled eyes, radiant, joyful',
    rating: 'S',
    keywords: ['大笑', '开怀', '爽朗', '笑眼', '真挚', 'laughing', 'joyful', 'crescent eyes'],
    meta: {
      gaze: 'bright_open — 眼神亮起眉眼弯成月牙望向对方',
      detail: '眼尾笑纹自然弯起 / 眉梢飞扬 / 爽朗露齿轻笑 / 脸颊微红鲜活',
    },
  },
];

const EXTRA_POSES = [
  {
    id: 'kp-v2-01-window-lean-lookback',
    zh: '倚窗回眸微风拂发',
    en: 'standing, leaning against windowsill, looking back over shoulder, wind-blown hair, weight shifted on one hip',
    rating: 'S',
    keywords: ['倚窗', '回眸', '微风', '斜靠', '窗边', 'leaning', 'looking back'],
    meta: {
      prose_en: 'leaning lightly with one hip against the sunlit windowsill, turning head back over shoulder as breeze catches loose hair strands',
    },
  },
  {
    id: 'kp-v2-02-chin-rest-thoughtful',
    zh: '俯案支颐托腮沉思',
    en: 'sitting, leaning forward, elbow on table, chin resting on hand, other hand resting near notebook',
    rating: 'S',
    keywords: ['托腮', '支颐', '撑下巴', '伏案', '沉思', 'chin on hand', 'sitting'],
    meta: {
      prose_en: 'seated at the wooden table, leaning forward slightly with one elbow propped on the surface and chin resting softly on curled fingers',
    },
  },
  {
    id: 'kp-v2-03-crossed-legs-holding-cup',
    zh: '交叠双腿优雅端杯',
    en: 'sitting, crossed legs, holding teacup, one hand on saucer, relaxed upright posture',
    rating: 'S',
    keywords: ['端杯', '喝茶', '喝咖啡', '交叠腿', '翘腿', '优雅坐姿', 'holding cup', 'crossed legs'],
    meta: {
      prose_en: 'sitting poised with ankles or knees gracefully crossed, lifting a ceramic cup near collarbone with relaxed wrist and composed shoulders',
    },
  },
  {
    id: 'kp-v2-04-hands-leaning-on-desk',
    zh: '俯身双手撑桌逼近',
    en: 'standing, leaning forward, hands on desk, palms flat on table, intense forward posture',
    rating: 'S',
    keywords: ['撑桌', '俯身', '前倾', '压迫', '办公桌', 'leaning forward', 'hands on desk'],
    meta: {
      prose_en: 'leaning forward over the desk with both palms planted firmly on the tabletop, shoulders angled down in focused proximity',
    },
  },
  {
    id: 'kp-v2-05-walking-side-by-side',
    zh: '并肩缓步街头漫行',
    en: 'walking, full body, mid-stride, relaxed swinging arms, side by side, looking at another',
    rating: 'S',
    keywords: ['并肩', '漫步', '散步', '走路', '同行', 'walking', 'side by side'],
    meta: {
      prose_en: 'walking at an unhurried mid-stride pace side by side, weight shifting smoothly forward with natural arm swing and turned head',
    },
  },
  {
    id: 'kp-v2-06-hands-behind-back-tilt',
    zh: '背手微倾俏皮贴近',
    en: 'standing, hands behind back, leaning forward slightly, head tilt, playful posture',
    rating: 'S',
    keywords: ['背手', '微倾', '贴近', '俏皮', 'hands behind back', 'leaning forward'],
    meta: {
      prose_en: 'standing close with wrists clasped loosely behind the back, torso tilted forward slightly and head cocked in playful curiosity',
    },
  },
  {
    id: 'kp-v2-07-cross-legged-lounging-home',
    zh: '盘腿居家松弛倚靠',
    en: 'sitting, cross-legged, leaning back on cushions, relaxed shoulders, hands resting on lap',
    rating: 'S',
    keywords: ['盘腿', '居家', '沙发', '盘坐', '松弛', 'cross-legged', 'lounging'],
    meta: {
      prose_en: 'sitting cross-legged against soft sofa cushions, shoulders dropped in unguarded comfort with fingers loosely laced over knee',
    },
  },
  {
    id: 'kp-v2-08-sword-draw-confrontation',
    zh: '侧身拔剑压低重心对峙',
    en: 'fighting stance, holding sword, hand on hilt, crouched ready posture, flowing cloak, dynamic tension',
    rating: 'S',
    keywords: ['拔剑', '持剑', '对峙', '战斗', '起手式', 'holding sword', 'fighting stance'],
    meta: {
      prose_en: 'anchoring weight into a low side-angled stance, one hand gripping the hilt mid-draw while fabric and hair sweep back in tension',
    },
  },
  {
    id: 'kp-v2-09-pocket-lean-against-wall',
    zh: '单手插兜斜倚墙畔',
    en: 'standing, leaning against wall, one hand in pocket, crossed ankles, casual cool posture',
    rating: 'S',
    keywords: ['插兜', '靠墙', '斜倚', '等待', '随性', 'leaning against wall', 'hand in pocket'],
    meta: {
      prose_en: 'leaning one shoulder lazily against the wall with one hand slipped into trouser pocket and ankles loosely crossed',
    },
  },
  {
    id: 'kp-v2-10-lifting-skirt-ascending-stairs',
    zh: '提裙轻步拾级而上',
    en: 'walking up stairs, hand lifting skirt hem, looking back, graceful step, flowing dress',
    rating: 'S',
    keywords: ['提裙', '上楼', '楼梯', '拾级', '回眸', 'stairs', 'lifting skirt'],
    meta: {
      prose_en: 'stepping lightly up the stone staircase while pinching the outer skirt hem gently at one side, glancing back mid-ascent',
    },
  },
  {
    id: 'kp-v2-11-hugging-knees-quiet',
    zh: '屈膝抱腿静坐凝望',
    en: 'sitting, hugging own knees, knees to chest, bare feet or socks, chin resting on knee',
    rating: 'S',
    keywords: ['抱膝', '屈膝', '蜷缩', '静坐', '窗台', 'hugging knees', 'sitting'],
    meta: {
      prose_en: 'curled up sitting with knees drawn toward chest and arms wrapped securely around shins, chin resting lightly on one knee',
    },
  },
  {
    id: 'kp-v2-12-reaching-hand-for-petals',
    zh: '仰首伸手轻接落雨花瓣',
    en: 'standing, reaching out, open palm upward, looking up, falling petals, gentle wrist turn',
    rating: 'S',
    keywords: ['伸手', '接雨', '接花瓣', '抬手', '仰望', 'reaching out', 'open palm'],
    meta: {
      prose_en: 'extending one slender arm outward with open palm turned skyward to catch drifting raindrops or petals, gaze following fingertips',
    },
  },
  {
    id: 'kp-v2-13-bust-resting-table',
    zh: '伏案倚靠桌面承托微压',
    en: 'leaning forward, breasts resting on table, heavy breasts, elbows on desk',
    rating: 'S',
    keywords: ['伏案承托', '桌面承重', '搁靠桌面', '胸口倚靠', 'breasts resting on table', 'heavy breasts'],
    meta: {
      prose_en: 'leaning forward at the desk with upper torso resting lightly against the tabletop edge, soft tissue compressing naturally under gravity',
    },
  },
  {
    id: 'kp-v2-14-arms-under-bust',
    zh: '双臂交叠抱胸轻托聚拢',
    en: 'crossed arms, arms under breasts, pushed-up breasts',
    rating: 'S',
    keywords: ['双臂抱胸', '抱胸挤压', '交叉抱臂', '手臂承托', 'arms under breasts', 'pushed-up breasts'],
    meta: {
      prose_en: 'folding forearms across the midriff right beneath the bust, lifting and gathering curves slightly upward with composed poise',
    },
  },
  {
    id: 'kp-v2-15-bust-leaning-gravity',
    zh: '俯身前倾沉实重力垂坠',
    en: 'leaning forward, heavy breasts, hanging breasts, gravity',
    rating: 'R',
    keywords: ['俯身垂坠', '前倾悬垂', '沉实微垂', '重力垂坠', 'hanging breasts', 'leaning forward'],
    meta: {
      prose_en: 'tilting the torso forward so fullness shifts naturally downward under gravity with soft weight and realistic fabric drape',
    },
  },
  {
    id: 'kp-v2-16-bust-squeeze-press',
    zh: '贴靠挤压聚拢柔软形变',
    en: 'breasts squeezed together, breast press, soft compression',
    rating: 'R',
    keywords: ['贴靠挤压', '挤压形变', '聚拢压扁', '软肉挤压', 'breasts squeezed together', 'breast press'],
    meta: {
      prose_en: 'pressing upper body close against an arm, chest, or surface so soft contours compress and gather inward naturally',
    },
  },
  {
    id: 'kp-v2-17-bust-stride-motion',
    zh: '迈步转身惯性微晃动态',
    en: 'walking, turning around, bouncing breasts, breast motion',
    rating: 'R',
    keywords: ['迈步晃动', '转身惯性', '步伐微晃', '胸部晃动', 'bouncing breasts', 'breast motion'],
    meta: {
      prose_en: 'mid-stride turn creating subtle inertia and natural motion across upper torso and draped fabric',
    },
  },
];

const EXTRA_WARDROBE_SCENE = [
  {
    id: 'ws-v2-01-modern-quiet-cashmere',
    zh: '现代松弛羊绒针织叠穿',
    en: 'beige cashmere turtleneck sweater, tailored camel wool coat, draped scarf, leather tote, minimalist gold earrings, crisp autumn street',
    rating: 'S',
    keywords: ['羊绒', '大衣', '现代日常', '秋冬', '叠穿', '极简', 'cashmere', 'wool coat'],
    meta: {
      category: '现代高定日常',
      detail: '软糯羊绒高领内搭叠穿挺括驼色双面呢大衣，配垂坠围巾与极简金饰，兼具呼吸感与高级质感',
    },
  },
  {
    id: 'ws-v2-02-intellectual-silk-blazer',
    zh: '职场智性真丝衬衫西装',
    en: 'ivory silk blouse, structured charcoal blazer, high-waist wide-leg trousers, leather belt with brass buckle, thin-rimmed glasses, wristwatch',
    rating: 'S',
    keywords: ['职场', '西装', '真丝衬衫', '智性', '干练', '办公室', 'blazer', 'silk blouse'],
    meta: {
      category: '职场智性',
      detail: '流动感象牙白真丝衬衫搭配垫肩碳灰西装与高腰阔腿西裤，金属腰扣与细框眼镜勾勒克制精英气场',
    },
  },
  {
    id: 'ws-v2-03-evening-velvet-gown',
    zh: '晚宴丝绒露背礼服与珍珠',
    en: 'deep burgundy velvet evening gown, bare back, delicate pearl drop earrings, slender silver bracelet, opera gloves, chandelier banquet hall',
    rating: 'S',
    keywords: ['礼服', '晚宴', '丝绒', '珍珠', '露背', '舞会', 'evening gown', 'velvet'],
    meta: {
      category: '礼服晚宴',
      detail: '酒红哑光丝绒曳地礼服贴合腰线与露背弧度，点缀垂坠淡水珍珠耳饰与银质细链，适配宴会厅暖烛吊灯',
    },
  },
  {
    id: 'ws-v2-04-home-linen-loungewear',
    zh: '居家松弛水洗棉麻睡衣',
    en: 'oversized soft sage linen lounge shirt, rolled sleeves, loose drawstring shorts, bare feet, sunlit messy bedsheets, morning coffee',
    rating: 'S',
    keywords: ['居家', '睡衣', '松弛', '棉麻', '清晨', '卧室', 'loungewear', 'linen'],
    meta: {
      category: '居家松弛',
      detail: '微皱水洗亚麻宽松居家衬衫半挽袖口，垂坠柔和贴合肩线，赤足踩在晨光暖被与木地板间',
    },
  },
  {
    id: 'ws-v2-05-hanfu-cloud-gauze',
    zh: '古风清雅云纱广袖襦裙',
    en: 'hanfu, chinese clothes, sheer embroidered cloud gauze wide sleeves, celadon high-waist pleated skirt, jade hairpin, silk ribbon belt, bamboo courtyard',
    rating: 'S',
    keywords: ['汉服', '古风', '仙侠', '广袖', '襦裙', '发簪', 'hanfu', 'jade hairpin'],
    meta: {
      category: '古风汉服/仙侠',
      detail: '半透暗纹云纱广袖交领叠青瓷色高腰百褶襦裙，腰系素绢丝绦并簪玉枝步摇，配竹影青石庭院',
    },
  },
  {
    id: 'ws-v2-06-xianxia-martial-robe',
    zh: '仙侠劲装织锦长袍与护腕',
    en: 'chinese martial robes, dark indigo silk brocade, silver-embroidered lapel, leather bracers, jade pendant at waist, misty mountain cliff',
    rating: 'S',
    keywords: ['仙侠', '侠客', '劲装', '织锦', '长袍', '剑修', 'martial robe', 'brocade'],
    meta: {
      category: '古风仙侠劲装',
      detail: '玄青暗纹织锦交领劲装，银线滚边配皮革束腕与腰间玉佩，衣袂随山巅云雾翻涌',
    },
  },
  {
    id: 'ws-v2-07-fantasy-light-armor',
    zh: '西幻礼装轻甲与披肩斗篷',
    en: 'fantasy light armor, engraved silver breastplate over pleated linen tunic, leather straps, hooded wool cloak, stone cathedral corridor',
    rating: 'S',
    keywords: ['西幻', '轻甲', '骑士', '斗篷', '礼装', '教堂', 'light armor', 'cloak'],
    meta: {
      category: '西幻礼装/轻甲',
      detail: '雕花银质胸甲与肩甲叠搭亚麻褶裥内衬与植鞣革扣带，外披深色毛呢短披肩，立于石砌拱廊光影中',
    },
  },
  {
    id: 'ws-v2-08-fantasy-gothic-lace',
    zh: '西幻哥特蕾丝宫廷礼服',
    en: 'gothic victorian dress, black jacquard corset bodice, sheer lace sleeves, silver filigree choker, candlelit library',
    rating: 'S',
    keywords: ['哥特', '西幻', '宫廷', '蕾丝', '束腰', '古堡', 'gothic', 'corset'],
    meta: {
      category: '西幻宫廷',
      detail: '黑提花塑身束腰叠穿繁复透肤蕾丝袖摆，颈间点缀银丝镂空choker，融入烛火旧书库氛围',
    },
  },
  {
    id: 'ws-v2-09-scifi-techwear-jacket',
    zh: '科幻机能防水风壳与战术扣',
    en: 'techwear, matte black waterproof shell jacket, asymmetric zipper, tactical webbing straps, reflective piping, rain-slick cyberpunk alley',
    rating: 'S',
    keywords: ['科幻', '机能风', '赛博', '风壳', '战术', 'techwear', 'cyberpunk'],
    meta: {
      category: '科幻机能',
      detail: '哑光防风防水压胶机能外套搭配斜拉链、尼龙织带扣具与微反光压条，雨夜霓虹街巷高对比质感',
    },
  },
  {
    id: 'ws-v2-10-scifi-pilot-bodysuit',
    zh: '科幻流线型星舰制服与金属接缝',
    en: 'sci-fi pilot suit, matte charcoal paneling, subtle cyan seam glow, high collar, metallic buckle harness, starship bridge',
    rating: 'S',
    keywords: ['星舰', '驾驶服', '宇航', '科幻制服', '太空', 'sci-fi', 'pilot suit'],
    meta: {
      category: '科幻星际',
      detail: '碳灰哑光分段剪裁宇航驾驶服，肩线与腰侧嵌微弱冷青导光接缝及金属插扣，搭配星舰舰桥冷调光影',
    },
  },
  {
    id: 'ws-v2-11-rainy-cafe-trench',
    zh: '阴雨咖啡馆卡其风衣与格纹围巾',
    en: 'classic khaki gabardine trench coat, unbuttoned over white knit top, horn buttons, warm cafe interior, steamed glass window',
    rating: 'S',
    keywords: ['风衣', '咖啡馆', '下雨', '卡其', '街角', 'trench coat', 'cafe'],
    meta: {
      category: '现代都市氛围',
      detail: '挺括斜纹卡其风衣敞怀叠穿软白针织，牛角扣与腰带垂落，坐于飘散咖啡香与雾气玻璃窗旁',
    },
  },
  {
    id: 'ws-v2-12-summer-breeze-sundress',
    zh: '盛夏海风亚麻白裙与草编配饰',
    en: 'white cotton eyelet sundress, thin straps, delicate silver anklet, woven straw hat held in hand, sunlit coastal boardwalk',
    rating: 'S',
    keywords: ['夏装', '白裙', '海边', '度假', '微风', 'sundress', 'coastal'],
    meta: {
      category: '夏日度假',
      detail: '轻盈纯棉镂空刺绣细肩带白裙随海风翻飞，手提草编帽配细银链，盛夏海岸栈道清透日光',
    },
  },
  {
    id: 'ws-v2-13-mens-smart-tailored-coat',
    zh: '男性修身黑色长款呢大衣与高领毛衣',
    en: 'tailored black wool overcoat, charcoal fine-knit turtleneck, leather watch strap, dark tailored trousers, evening city street',
    rating: 'S',
    keywords: ['男装', '黑大衣', '高领毛衣', '儒雅', '都市', 'overcoat', 'turtleneck'],
    meta: {
      category: '现代男装/冷感精英',
      detail: '剪裁利落的黑色长款精纺呢大衣内搭深灰细针织高领，腕间皮革表带冷峻内敛，夜色街灯映衬',
    },
  },
  {
    id: 'ws-v2-14-mens-traditional-scholar-robe',
    zh: '男性古风素雅月白长衫与竹纹暗绣',
    en: 'chinese mens hanfu, moon-white silk cross-collar robe, subtle bamboo embroidery, dark jade belt ornament, ink-wash pavilion',
    rating: 'S',
    keywords: ['男装古风', '长衫', '月白', '君子', '书生', '汉服男', 'mens hanfu', 'jade'],
    meta: {
      category: '古风男装/清雅君子',
      detail: '月白真丝暗竹纹交领长衫外罩薄纱大袖，腰悬墨玉环佩，立于水墨山岚廊亭之中',
    },
  },
  {
    id: 'ws-v2-15-taut-shirt-button-gap',
    zh: '贴身衬衫扣隙微绷张力',
    en: 'tight shirt, straining buttons, button gap, taut fabric across chest, tailored fit',
    rating: 'S',
    keywords: ['扣隙微绷', '衬衫紧绷', '纽扣微张', '前襟张力', 'straining buttons', 'button gap'],
    meta: {
      category: '衣料张力/修身衬衫',
      detail: '合身衬衫受胸围弧度牵引，前襟纽扣间呈自然微绷张力与细密放射衣褶',
    },
  },
  {
    id: 'ws-v2-16-form-fitting-knit-curves',
    zh: '贴身罗纹针织包裹曲线',
    en: 'form-fitting, ribbed sweater, taut clothes, clothes clinging to curves, underboob shadow',
    rating: 'S',
    keywords: ['针织包裹', '贴身包裹', '曲线勾勒', '衣料贴合', 'form-fitting', 'taut clothes'],
    meta: {
      category: '衣料张力/贴身针织',
      detail: '细腻罗纹针织紧密包裹肩胸与纤腰曲线，下缘呈现自然承托阴影与立体量感',
    },
  },
  {
    id: 'ws-v2-17-thighhighs-skindentation',
    zh: '袜口腿环微勒皮肉质感',
    en: 'thighhighs, garter straps, skindentation, sheer legwear',
    rating: 'S',
    keywords: ['袜口勒肉', '腿环微勒', '过膝袜勒痕', '大腿勒肉', 'skindentation', 'garter straps'],
    meta: {
      category: '腿部衣态/微勒质感',
      detail: '过膝袜口与腿环轻勒丰润大腿软肉形成柔和凹陷，凸显皮肉真实柔软质感',
    },
  },
];

function buildVault() {
  const start = Date.now();

  const cclData = readJsonSafe(path.join(VISUAL_VAULT_DIR, 'cinematic-camera-lighting.json'), { items: [] });
  const veData = readJsonSafe(path.join(VISUAL_VAULT_DIR, 'vivid-expressions.json'), { items: [] });
  const kpData = readJsonSafe(path.join(VISUAL_VAULT_DIR, 'kinematic-poses.json'), { items: [] });
  const fsData = readJsonSafe(path.join(VISUAL_VAULT_DIR, 'fashion-styles.json'), { items: [] });
  const plData = readJsonSafe(path.join(VISUAL_VAULT_DIR, 'prompt-library.json'), { items: [] });
  const lexiconData = readJsonSafe(path.join(VISUAL_VAULT_DIR, 'danbooru-lexicon.json'), { canonicalTags: [] });
  const oldVaultData = readJsonSafe(OUTPUT_PATH, { buckets: {} });

  const buckets = {
    pose: [],
    expression: [],
    camera_lighting: [],
    wardrobe_scene: [],
  };

  // 用于按 normalized en / id 去重（优先保留带 meta 的高定词条）
  const seenIds = new Set();
  const seenKeysByBucket = {
    pose: new Map(),
    expression: new Map(),
    camera_lighting: new Map(),
    wardrobe_scene: new Map(),
  };

  const upsertEntry = (bucketName, entry) => {
    if (!isGenericSafeEntry(entry)) return;
    const enClean = cleanTagsString(entry.en);
    const zhClean = String(entry.zh || '').trim();
    if (!enClean || !zhClean) return;

    const normalized = {
      id: String(entry.id || `${bucketName}-${buckets[bucketName].length + 1}`),
      zh: zhClean,
      en: enClean,
      rating: normalizeRating(entry.rating),
      keywords: dedupeStrings([
        ...(Array.isArray(entry.keywords) ? entry.keywords : []),
        zhClean,
      ]).slice(0, 18),
    };
    if (entry.meta && typeof entry.meta === 'object' && Object.keys(entry.meta).length > 0) {
      normalized.meta = entry.meta;
    }

    const normEnKey = enClean.toLowerCase().replace(/\s+/g, ' ');
    const bucketSeen = seenKeysByBucket[bucketName];
    if (bucketSeen.has(normEnKey)) {
      const existingIdx = bucketSeen.get(normEnKey);
      const existing = buckets[bucketName][existingIdx];
      // 若新条目带 meta 而旧条目不带 meta，则覆盖替换
      if (normalized.meta && !existing.meta) {
        buckets[bucketName][existingIdx] = normalized;
      }
      return;
    }
    if (seenIds.has(normalized.id)) {
      normalized.id = `${normalized.id}-${buckets[bucketName].length + 1}`;
    }
    seenIds.add(normalized.id);
    bucketSeen.set(normEnKey, buckets[bucketName].length);
    buckets[bucketName].push(normalized);
  };

  // 1. 优先写入新增精选与原生结构化库（保证优先位和元数据完整）
  for (const item of EXTRA_CAMERA_LIGHTING) upsertEntry('camera_lighting', item);
  for (const item of (cclData.items || [])) {
    upsertEntry('camera_lighting', {
      id: item.id,
      zh: item.title,
      en: item.tags,
      rating: item.rating,
      keywords: item.keywords,
      meta: {
        shot: item.shot || '',
        angle: item.angle || '',
        foreground: item.foreground_layer || '',
        lighting: item.lighting_key_rim || '',
        color_temp: item.color_temp_prose || '',
        aspect: item.recommended_aspect || '',
      },
    });
  }

  for (const item of EXTRA_EXPRESSIONS) upsertEntry('expression', item);
  for (const item of (veData.items || [])) {
    upsertEntry('expression', {
      id: item.id,
      zh: item.title,
      en: item.tags,
      rating: item.rating,
      keywords: item.keywords,
      meta: {
        gaze: item.gaze_target || '',
        detail: buildExpressionDetailFromTags(item.tags, item.gaze_target),
      },
    });
  }

  for (const item of EXTRA_POSES) upsertEntry('pose', item);
  for (const item of (kpData.items || [])) {
    upsertEntry('pose', {
      id: item.id,
      zh: item.title,
      en: item.tags,
      rating: item.rating,
      keywords: item.keywords,
      meta: {
        prose_en: item.prose_en || '',
      },
    });
  }

  for (const item of EXTRA_WARDROBE_SCENE) upsertEntry('wardrobe_scene', item);
  for (const item of (fsData.items || [])) {
    const detail = extractFashionDetail(item.content);
    upsertEntry('wardrobe_scene', {
      id: item.id,
      zh: item.title,
      en: item.tags,
      rating: item.rating,
      keywords: item.keywords,
      meta: {
        category: item.category || '穿搭风格',
        ...(detail ? { detail } : {}),
      },
    });
  }

  // 2. 合并 prompt-library.json 中的通用词条按分类落桶
  const plCategoryToBucket = (cat) => {
    const c = String(cat || '');
    if (c.startsWith('03_') || c.startsWith('04_') || c.startsWith('05_') || c.startsWith('06_') || c.startsWith('07_')) return 'pose';
    if (c.startsWith('09_')) return 'expression';
    if (c.startsWith('11_')) return 'camera_lighting';
    if (c.startsWith('01_') || c.startsWith('02_') || c.startsWith('10_') || c.startsWith('14_')) return 'wardrobe_scene';
    return null;
  };

  for (const item of (plData.items || [])) {
    const targetBucket = plCategoryToBucket(item.category);
    if (!targetBucket) continue;
    upsertEntry(targetBucket, {
      id: item.id,
      zh: item.title,
      en: item.tags,
      rating: item.rating,
      keywords: item.keywords,
    });
  }

  // 3. 回填原 generic-vault.json 中尚未收录且泛用安全的词条（100% 向后兼容旧 ID/词条）
  for (const bucketName of Object.keys(buckets)) {
    const oldList = Array.isArray(oldVaultData?.buckets?.[bucketName]) ? oldVaultData.buckets[bucketName] : [];
    for (const item of oldList) {
      upsertEntry(bucketName, item);
    }
  }

  // 4. 从 danbooru-lexicon.json 提炼高频通用 verifiedTags 词表索引（控制体积）
  const tagSet = new Set();
  for (const rawTag of (lexiconData.canonicalTags || [])) {
    const clean = String(rawTag || '').trim().toLowerCase();
    if (!clean || clean.length < 2 || clean.length > 34) continue;
    if (PRIVATE_OR_IP_RE.test(clean)) continue;
    // 跳过过多描述句式的长串，保留规范 Danbooru Tag
    if (clean.split(' ').length > 4) continue;
    tagSet.add(clean);
  }
  for (const list of Object.values(buckets)) {
    for (const entry of list) {
      for (const part of String(entry.en || '').split(',')) {
        const bare = part.replace(/^-?\d+(?:\.\d+)?::|::$/g, '').replace(/^\{+|\}+$/g, '').replace(/^\[+|\]+$/g, '').trim().toLowerCase();
        if (bare && bare.length >= 2 && bare.length <= 34 && bare.split(' ').length <= 4) {
          tagSet.add(bare);
        }
      }
    }
  }
  const verifiedTags = Array.from(tagSet).sort();

  const output = {
    version: '2.0.0',
    generatedAt: new Date().toISOString(),
    stats: {
      totalEntries: Object.values(buckets).reduce((s, a) => s + a.length, 0),
      pose: buckets.pose.length,
      expression: buckets.expression.length,
      camera_lighting: buckets.camera_lighting.length,
      wardrobe_scene: buckets.wardrobe_scene.length,
      structuredEntries: Object.values(buckets).reduce((s, a) => s + a.filter((x) => Boolean(x.meta)).length, 0),
      verifiedTags: verifiedTags.length,
    },
    buckets,
    verifiedTags,
  };

  // 使用单行紧凑 JSON 写出，确保整包远小于 800KB 且内存解析极快 (<15ms)
  const serialized = JSON.stringify(output);
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, serialized, 'utf8');

  const bytes = Buffer.byteLength(serialized, 'utf8');
  const elapsedMs = Date.now() - start;
  console.log(JSON.stringify({
    ok: true,
    outputPath: OUTPUT_PATH,
    sizeBytes: bytes,
    sizeKB: Math.round((bytes / 1024) * 100) / 100,
    elapsedMs,
    stats: output.stats,
  }, null, 2));
}

buildVault();
