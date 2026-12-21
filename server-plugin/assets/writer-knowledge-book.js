'use strict';

const BUILTIN_WRITER_KNOWLEDGE_MODULES = Object.freeze([
  {
    id: 'translation_core',
    title: '原卡设定 → 提示词立体转译心法',
    summary: '去抽象化废词、忠实发瞳色事实顺人设补齐骨相基线、T5+Danbooru 与四要素服饰写法',
    defaultEnabled: true,
    content: [
      '1. 【去抽象化转译原则】严禁将“绝美、身材火辣、气质清冷、楚楚可怜”直译为模型无感的空洞抽象词（如 beautiful, sexy, cool, pretty）。必须拆解为可绘制的物理几何信息：脸型下颌线 + 眼尾/眉弓弧度 + 唇态微张力 + 骨肉比例与胸臀量感。',
      '2. 【忠实事实与合理补齐边界】发色、瞳色、标志疤痕、泪痣与固定配饰必须 100% 忠实原卡文本，原文未提及绝不瞎编；若原文只写了人物年龄段与气质原型（如“27 岁慵懒熟女上司”或“16 岁娇小元气学妹”）而未写细部轮廓，须顺着该人设原型补齐协调的脸型、眼型与身材骨架基准词，避免只剩单薄一两个词。',
      '3. 【T5 + Danbooru 双轨协同口径】`dna_tags` 统一使用全小写标准 Danbooru 原子标签（按需对高阶罩杯或核心识别特征使用 NAI 标准权重 `1.15::...::` ~ `2.5::...::`，不使用 SD 圆括号）；严禁写入 `masterpiece / best quality / artist:...` 等画质画风词，严禁写入人数头（`1girl / 1boy / solo / duo`）。',
      '4. 【四要素服饰写法】`base_outfits[].tags_en` 必须遵循「精确色彩 + 面料肌理 + 剪裁版型 + 身体贴合度/衣料张力」四要素写法，色彩词必须紧绑具体衣物名词（如 `ivory silk blouse, charcoal wool pencil skirt`），禁止游离裸色词，严禁混入手持道具与光效词。',
    ].join('\n'),
  },
  {
    id: 'face_features',
    title: '脸型轮廓、五官骨相与年龄气质词典',
    summary: '脸型下颌、猫眼/垂眼/半阖眼、唇态微特征与男女各年龄段面部比例锚定',
    defaultEnabled: true,
    content: [
      '在 `appearance_cn` 中写清人物五官骨相辨识度，并在 `dna_tags` 选用对应标准英文标签（严禁塞入临时情绪动作词）：',
      '- 【脸型与下颌骨相】鹅蛋脸/柔和瓜子脸 `oval face`｜幼态圆脸/柔和面颊 `round face, soft cheeks`｜冷艳立体骨相/清晰下颌线 `defined jawline, sharp features`｜成熟女性面部比例（区别于少女幼态脸）`mature female`｜男性硬朗下颌 `sharp jawline, defined cheekbones`',
      '- 【眼型与常态眼神基线】清冷丹凤眼/上挑猫系眼 `tsurime, upturned eyes, sharp eyes`｜温顺无辜下垂眼 `tareme, drooping eyes, gentle eyes`｜慵懒微醺/厌世半阖眼 `jitome, half-closed eyes, lidded eyes`｜灵动圆杏眼 `round eyes, bright eyes`｜狭长锐利眼 `narrowed eyes`｜浓密长睫毛 `long eyelashes, eyelashes`｜三白眼 `sanpaku`',
      '- 【唇态与面部微特征】饱满水润唇（丰润熟女/明艳系）`plump lips, glossy lips`｜精致唇珠/浅涂口红 `lipstick, soft lips`｜小虎牙/肉齿 `fang, skin fang`｜酒窝 `dimples`｜淡雀斑 `light freckles`｜泪痣 `mole under eye`｜眉型 `thin eyebrows` / `thick eyebrows` / `arched eyebrows`',
      '- 【年龄气质锚定与神态基线】少女系侧重 `youthful, oval face`；轻熟/御姐系明确使用 `mature female` 与更立体的眉眼间距及颧颌线；少年系用 `delicate features, slender face`；成年精英/硬汉男性用 `sharp jawline, mature male` 或 `rugged features`。常态神态基线（如“平视微敛、唇角淡笑意”）写进 `appearance_cn` 供下游分镜师驱动四维微表情。',
    ].join('\n'),
  },
  {
    id: 'cup_to_bust',
    title: '罩杯 → 胸部等级、胸型几何与 NAI 权重转换总表',
    summary: 'AA~L+ 8 档唯一基础尺寸主词、静态胸型几何与防腰粗配套锚定',
    defaultEnabled: true,
    content: [
      '【硬性互斥规则】下游精修引擎内置 `breast_size` 六级互斥簇（`flat chest` / `small breasts` / `medium breasts` / `large breasts` / `huge breasts` / `gigantic breasts`）。每位女性角色在 `dna_tags` 中**有且仅能写入 1 个基础尺寸主词**，严禁并列两个尺寸主词；通过「NAI 权重 + 非互斥静态胸型几何词」拉开从 AA 到 L+ 的 8 档精细梯度：',
      '1. 【AA ~ A- 杯｜平胸 / 少年感薄胸 / 稚嫩平板】',
      '   - 唯一主词：`flat chest`',
      '   - 配套锚定：`flat chest, collarbone, slender`',
      '2. 【A ~ B 杯｜小巧玲珑 / 微隆少女胸 / 清瘦修长】',
      '   - 唯一主词：`small breasts`（偏 A 杯可写 `1.15::small breasts::` 防止底模默认画大）',
      '   - 静态胸型选配：`perky breasts`',
      '3. 【C ~ D- 杯｜匀称适中 / 标准曲线 / 柔和饱满】',
      '   - 唯一主词：`medium breasts`',
      '   - 静态胸型选配：`perky breasts` 或 `round breasts, curvy`',
      '4. 【D ~ E 杯｜丰满挺拔 / 穿衣弧度明显】',
      '   - 唯一主词：`large breasts`（足量 E 杯写 `1.15::large breasts::`）',
      '   - 静态胸型选配：`perky breasts, cleavage` 或 `round breasts`',
      '5. 【F ~ G 杯｜硕大饱满 / 重度丰满 / 强存在感】',
      '   - 唯一主词：`huge breasts`（G 杯写 `1.2::huge breasts::`）',
      '   - 静态胸型选配：`teardrop-shaped breasts`（水滴饱满）或 `heavy breasts`（沉实量感），配 `narrow waist` 防躯干画粗',
      '6. 【H ~ I 杯｜巨乳压迫感 / 衣襟难以掩盖】',
      '   - 唯一主词：`gigantic breasts`（推荐 `1.15::gigantic breasts::` ~ `1.3::gigantic breasts::`）',
      '   - 静态胸型选配：`natural sagging breasts, heavy breasts`（自然重力沉坠）或 `full breasts`（极度饱满）',
      '7. 【J ~ K 杯｜超巨量感 / 夸张胸臀反差】',
      '   - 唯一主词：`gigantic breasts`（推荐 `1.45::gigantic breasts::, hyper breasts` 或 `1.35::gigantic breasts, hyper breasts::`）',
      '   - 静态胸型选配：`heavy breasts, narrow waist, wide hips`',
      '8. 【L 杯及以上｜殿堂级超巨设定】',
      '   - 唯一主词：`gigantic breasts`（推荐 `1.8::gigantic breasts, hyper breasts::` ~ `2.5::gigantic breasts, hyper breasts::`，封顶不超过 `3::`）',
      '   - 配套锚定：必须同写 `narrow waist, wide hips` 防止腰腹被画成水桶形，并在 `default_uc` 排除 `flat chest, small breasts, medium breasts`。',
    ].join('\n'),
  },
  {
    id: 'body_types',
    title: '全谱系女/男身材体型立体组合配方',
    summary: '从身高头身比、肩背锁骨、腰腹、臀胯大腿四切面精准组合九类男女体型',
    defaultEnabled: true,
    content: [
      '严禁只写单一笼统的 `slender`！必须从「纵向身高头身比 + 肩背锁骨 + 腰腹核心 + 臀胯大腿肉感」四个切面组合出立体体型：',
      '- 【女性 · 娇小纤细型（Petite & Delicate）】个头娇小、薄肩窄腰、腕踝纤巧：`petite, short stature, slender, narrow shoulders, delicate collarbone, thin waist`',
      '- 【女性 · 高挑清冷骨感型（Tall & Statuesque）】168cm+ 修长身段、天鹅颈平直肩、长腿窄胯：`tall female, long legs, slender, elegant posture, collarbone, slim waist`',
      '- 【女性 · 经典丰满沙漏型（Hourglass / Voluptuous）】胸臀饱满而腰肢纤细、凌厉 S 曲线：`curvy, hourglass figure, narrow waist, wide hips, thick thighs` + 对应 `large/huge/gigantic breasts`（铁律：写大胸沙漏身材必带 `narrow waist`，防止腰腹一并变粗）',
      '- 【女性 · 梨形宽胯蜜桃臀腿型（Pear-Shaped）】上身纤细适中（B~C 杯）、腰细胯宽、臀腿圆润丰腴：`small breasts` 或 `medium breasts`, `slender waist, wide hips, curvy hips, thick thighs, plump thighs`（穿袜配 `skindentation`）',
      '- 【女性 · 珠圆玉润微肉熟女型（Soft & Plump Mature）】皮肉饱满柔腻、小腹柔和圆润不干瘪、臀腿丰腴：`mature female, curvy, soft body, voluptuous, wide hips, thick thighs, slightly plump`（严禁误用病态肥胖词 `fat / obese`）',
      '- 【女性 · 健美紧致运动型（Toned & Athletic）】肩背舒展、马甲线紧实腹部、修长有力量感大腿：`athletic, toned, toned stomach, slight abs, long legs, taut body`',
      '- 【男性 · 清瘦少年/书卷气】`slender, lean build, narrow waist, delicate features`',
      '- 【男性 · 修长精英倒三角（穿衣显瘦脱衣有肉）】`tall male, broad shoulders, narrow waist, lean muscular, toned`',
      '- 【男性 · 魁梧肌肉硬汉/重装武夫】`muscular male, large pectorals, broad shoulders, thick neck, defined abs`',
    ].join('\n'),
  },
  {
    id: 'bust_dynamics_fit',
    title: '大胸物理动态与衣料张力双层词典',
    summary: '写书期静态衣料受力锚点 + 特殊换装词条与下游动态物理速查（严禁动静混写）',
    defaultEnabled: true,
    content: [
      '解决丰满/大胸角色“硬如假球、衣服无受力”的核心在于【动静分流】：',
      '【第一层：写书静态埋锚层（直入 base_outfits[].tags_en 与 appearance_cn）】',
      '- 当角色属于 `large / huge / gigantic breasts` 时，`base_outfits[].tags_en` 必须结合服装款式织入静态布料受力词：',
      '  - 贴身针织 / T 恤 / 连衣裙包裹：`form-fitting, taut clothes, clothes clinging to curves, breasts emphasizing sweater, underboob shadow`',
      '  - 贴身衬衫 / 制服扣隙张力：`tight shirt, straining buttons, button gap, taut fabric across chest`（得体职场正装改用 `tailored fit accentuating bust, taut bodice`）',
      '  - 低领 / 礼服 / 吊带承托：`deep cleavage, straps digging in slightly, draped fabric over bust`',
      '  - 丝袜 / 腿环 / 束腰微勒皮肉：`skindentation`（大幅提升臀腿软肉真实度）',
      '- 同时必须在 `appearance_cn` 中写清量感与物理响应基线（如“胸围沉实饱满，俯身或倚靠时有明显重力垂坠与柔和挤压形变”），专供下游 Step 2 分镜导演读取。',
      '【第二层：特殊换装词条与动态速查层（仅用于特殊情境 outfit 词条与下游动作调度）】',
      '- **严禁把运动晃动词死写进常驻 `dna_tags`**（否则角色安静端坐也在晃动）！仅在 `lore_entries[category="outfit"]` 的 `content_step3` 或下游动态构图时按动作选用：',
      '  - 自然重力承托：`heavy breasts`, `breasts resting on table`, `breasts on arm`',
      '  - 姿态形变与挤压聚拢：`arms under breasts`, `pushed-up breasts`, `breasts squeezed together`, `breast press`',
      '  - 俯身悬垂与运动惯性：`leaning forward, hanging breasts`, `bouncing breasts, breast motion`',
    ].join('\n'),
  },
  {
    id: 'extra_texture_uc',
    title: '点睛额外提示词与靶向防漂移 UC',
    summary: '发丝光泽碎发、肤质骨肉细节、高质感面料前缀与高低罩杯靶向 UC 公式',
    defaultEnabled: true,
    content: [
      '让角色档案自带商业立绘质感，同时严守红线（绝不输出 `masterpiece / best quality / artist` 画风画质词，绝不混入手持道具与光效词）：',
      '1. 【发丝层次与自然微细节】柔顺光泽发：`shiny hair, hair intakes, delicate hair strands`｜日常松弛碎发挽耳：`messy hair, stray hair, hair tucked behind ear`｜挑染/内染精准词：`two-tone hair` / `inner color hair` / `streaked hair`',
      '2. 【肤色肌理与骨肉高光点】按原卡选择准确肤色：`porcelain skin` / `fair skin` / `warm ivory skin` / `pale skin` / `tan` / `sun-kissed tan`；按领口/露肤倾向在合适衣着或基因中补足骨肉锚点：`collarbone`（锁骨）、`shoulder blades`（蝴蝶骨）、`navel`（肚脐）、`thigh gap` 或 `plump thighs, skindentation`。',
      '3. 【高质感面料前缀词表】拒绝裸写 `dress, coat, shirt`，强制升级面料前缀：`ribbed knit`（罗纹针织）、`sheer chiffon`（轻透雪纺）、`crisp poplin`（挺括府绸）、`brushed wool`（拉绒羊毛）、`satin sheen`（缎面光泽）、`matte leather`（哑光皮革）、`delicate floral lace`（精细花边蕾丝）。',
      '4. 【靶向防漂移 `default_uc` 公式】',
      '   - 常规反串：排除对立发长（如 `short hair` / `long hair`）、易串发瞳色；无须青年男性排 `beard, mustache, facial hair, stubble`；古风/奇幻排 `modern clothing, jeans, t-shirt, sneakers`。',
      '   - 高罩杯角色（F~L+）自动补入：`flat chest, small breasts`（J+ 杯再补 `medium breasts`），防止偏平画风把角色胸围画瘪。',
      '   - 平胸/小胸角色（AA~B）自动补入：`large breasts, huge breasts, gigantic breasts`，防止肉感底模把平胸少女自动画大。',
      '   - 成熟御姐/熟女补 `loli, child`；幼态/少女按需排过度苍老词；严禁写入 `1girl, 1boy, girl, boy, male, female, human`。',
    ].join('\n'),
  },
]);

const DEFAULT_WRITER_KNOWLEDGE_CONFIG = Object.freeze({
  enabled: true,
  modules: Object.freeze(
    Object.fromEntries(BUILTIN_WRITER_KNOWLEDGE_MODULES.map((m) => [m.id, m.defaultEnabled !== false])),
  ),
  customNotes: '',
});

function normalizeWriterKnowledgeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_WRITER_KNOWLEDGE_CONFIG.enabled;
  const rawModules = src.modules && typeof src.modules === 'object' && !Array.isArray(src.modules)
    ? src.modules
    : {};
  const modules = {};
  for (const mod of BUILTIN_WRITER_KNOWLEDGE_MODULES) {
    modules[mod.id] = rawModules[mod.id] !== undefined
      ? Boolean(rawModules[mod.id])
      : (mod.defaultEnabled !== false);
  }
  const customNotes = src.customNotes != null
    ? String(src.customNotes).replace(/\r\n/g, '\n').trim().slice(0, 8000)
    : '';
  return {
    enabled,
    modules,
    customNotes,
  };
}

function compileWriterKnowledgeBlock(cfgKnowledge) {
  const norm = normalizeWriterKnowledgeConfig(cfgKnowledge);
  if (!norm.enabled) return '';

  const enabledModules = BUILTIN_WRITER_KNOWLEDGE_MODULES.filter((mod) => norm.modules[mod.id] === true);
  if (enabledModules.length === 0 && !norm.customNotes) {
    return '';
  }

  const lines = [
    '================================================================',
    '附：绘幕角色视觉转译知识书（撰写 appearance_cn / dna_tags / base_outfits 权威参考词典）',
    '================================================================',
  ];

  enabledModules.forEach((mod, idx) => {
    lines.push(`\n[分册 ${idx + 1} · ${mod.title}]`);
    lines.push(mod.content);
  });

  if (norm.customNotes) {
    lines.push('\n[个人补充知识页 · Custom Notes]');
    lines.push(norm.customNotes);
  }

  return lines.join('\n');
}

module.exports = {
  BUILTIN_WRITER_KNOWLEDGE_MODULES,
  DEFAULT_WRITER_KNOWLEDGE_CONFIG,
  normalizeWriterKnowledgeConfig,
  compileWriterKnowledgeBlock,
};
