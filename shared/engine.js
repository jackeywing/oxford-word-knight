#!/usr/bin/env node
/**
 * shared/engine.js — 特训引擎的唯一实现
 *
 * 为什么有这个文件：
 *   之前 backend/practice.js 有一份引擎，build-pages.js 里又手工抄了一份，
 *   改了一边另一边不生效（"本地改了、线上没变"就是这么来的）。
 *   现在引擎只有这一份，两边都从这里取：
 *     - Node:    require('../shared/engine.js')
 *     - 浏览器:  build-pages.js 把这个文件原样内联进 <script>，得到 window.OWK
 *
 * 设计约束：
 *   - 本文件**不允许** require / import 任何东西，也不许碰数据库或 localStorage。
 *     所有外部数据通过 createEngine(env) 注入，这样同一份代码能在服务端和静态页跑。
 *   - env 需要提供三个方法：
 *       wordsInBank(level)   -> [{ word, hint, sentence, oxford_level }]
 *       weakPhonemes(player) -> [{ phoneme, grapheme, error_weight }]
 *       wordErrors(player)   -> { [word]: { e: 错误次数 } } 或 Map
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OWK = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ───────────────────────── 常量 ───────────────────────── */

  const SYLLABLE_OVERRIDES = {
    // 常见不规则词：算法会数错的，显式纠正（值 = 音节切分）
    orange: ['or', 'ange'], every: ['ev', 'ery'],
    everything: ['ev', 'ery', 'thing'], everyone: ['ev', 'ery', 'one'],
    everybody: ['ev', 'ery', 'bod', 'y'], somewhere: ['some', 'where'], interesting: ['in', 'ter', 'est', 'ing'],
    chocolate: ['choc', 'o', 'late'], family: ['fam', 'i', 'ly'], animal: ['an', 'i', 'mal'],
    camera: ['cam', 'er', 'a'], vegetable: ['veg', 'e', 'ta', 'ble'], favourite: ['fa', 'vour', 'ite'],
    favorite: ['fa', 'vor', 'ite'], beautiful: ['beau', 'ti', 'ful'], business: ['busi', 'ness'],
    people: ['peo', 'ple'], water: ['wa', 'ter'], fire: ['fire'], hour: ['hour'], our: ['our'],
    science: ['sci', 'ence'], quiet: ['qui', 'et'], lion: ['li', 'on'], poem: ['po', 'em'],
    area: ['ar', 'e', 'a'], idea: ['i', 'de', 'a'], real: ['re', 'al'], being: ['be', 'ing'],
    comfortable: ['comf', 'ta', 'ble'],
    flower: ['flow', 'er'], power: ['pow', 'er'], tower: ['tow', 'er'], shower: ['show', 'er'],
  };

  const CHARACTERS = {
    biff:   { label: 'Biff',   emoji: '👧🏻', pet: false },
    chip:   { label: 'Chip',   emoji: '🧒🏻', pet: false },
    kipper: { label: 'Kipper', emoji: '👦🏻', pet: false },
    wilma:  { label: 'Wilma',  emoji: '👧🏽', pet: false },
    floppy: { label: 'Floppy', emoji: '🐶',  pet: true },
  };
  const ALL_NAMES = ['biff', 'chip', 'kipper', 'wilma', 'floppy', 'wilf', 'gran', 'mum', 'dad', 'nadim', 'anneena'];

  const VOWELS = 'aeiouy';
  const isVowel = (c) => VOWELS.includes(c);

  /* ───────────────────────── 拼读规则表 ───────────────────────── */

  const PHONEME_PATTERNS = [
    { phoneme: '/aɪ/', grapheme: 'igh', articulation: '嘴张开滑动到 /i/，像 "I"', example: 'night', kind: 'vowel' },
    /* eigh 四个字母合起来读 /eɪ/（eight, weigh, weight, neighbour）。
       例外只有 height /haɪt/ 和 sleight /slaɪt/，在候选筛选处排除。 */
    { phoneme: '/eɪ/', grapheme: 'eigh', articulation: 'e i g h 四个字母合起来读 /eɪ/，和字母 A 的名字一样', example: 'eight', kind: 'vowel' },
    { phoneme: '/iː/', grapheme: 'ee', articulation: '嘴角向两边拉平，长音', example: 'see', kind: 'vowel' },
    { phoneme: '/iː/', grapheme: 'ea', articulation: '嘴角向两边拉平，长音', example: 'tea', kind: 'vowel' },
    { phoneme: '/uː/', grapheme: 'oo', articulation: '嘴唇收圆前突', example: 'moon', kind: 'vowel' },
    { phoneme: '/eɪ/', grapheme: 'ai', articulation: '从 /e/ 滑到 /ɪ/，双元音', example: 'rain', kind: 'vowel' },
    { phoneme: '/eɪ/', grapheme: 'ay', articulation: '从 /e/ 滑到 /ɪ/，和 ai 同音，多出现在词尾', example: 'play', kind: 'vowel' },
    { phoneme: '/ɔː/', grapheme: 'au', articulation: '嘴唇收圆，像 "奥"', example: 'sauce', kind: 'vowel' },
    { phoneme: '/ɪl/', grapheme: 'ill', articulation: '短 /ɪ/ 收到舌侧音 /l/，词尾不拖长', example: 'still', kind: 'vowel' },
    { phoneme: '/eɪd/', grapheme: 'ade', articulation: 'a_e 拆读：/eɪ/ 收在 /d/ 上，词尾 e 不发音', example: 'made', kind: 'vowel' },
    { phoneme: '/st/', grapheme: 'st', articulation: '舌尖抵住上齿龈，/s/ 直接滑到 /t/，中间不插元音', example: 'start', kind: 'consonant' },
    { phoneme: '/əʊ/', grapheme: 'oa', articulation: '从 /ə/ 滑到 /ʊ/', example: 'boat', kind: 'vowel' },
    { phoneme: '/aʊ/', grapheme: 'ou', articulation: '从 /a/ 滑到 /ʊ/', example: 'house', kind: 'vowel' },
    { phoneme: '/aʊ/', grapheme: 'ow', articulation: '从 /a/ 滑到 /ʊ/，和 ou 同音；grow / snow 里读 /əʊ/', example: 'cow', kind: 'vowel' },
    { phoneme: '/ɔɪ/', grapheme: 'oi', articulation: '从 /ɔ/ 滑到 /ɪ/', example: 'coin', kind: 'vowel' },
    { phoneme: '/ɔɪ/', grapheme: 'oy', articulation: '从 /ɔ/ 滑到 /ɪ/，和 oi 同音，多出现在词尾', example: 'boy', kind: 'vowel' },
    { phoneme: '/ɑː/', grapheme: 'ar', articulation: '嘴张大，舌后缩', example: 'car', kind: 'vowel' },
    { phoneme: '/ɔː/', grapheme: 'or', articulation: '圆唇，舌后缩', example: 'fork', kind: 'vowel' },
    /* er 在词尾几乎都是弱读 /ə/（water, brother, after），只有重读时才读 /ɜː/（her, term）。
       原来标 /ɜː/ 并拿 her 当例子，但池子里 47 个词有 23 个读 /ə/——等于教错一半。
       这里按多数情况标 /ə/，重读的情况在 articulation 里补一句，不推翻它。 */
    { phoneme: '/ə/', grapheme: 'er', articulation: '舌头平放在口腔中央，嘴巴轻轻张开，像很轻很短的「呃」。注意：her、term 这类重读时才读长一点的 /ɜː/', example: 'water', kind: 'vowel' },
    { phoneme: '/ɜː/', grapheme: 'ir', articulation: '和 er 同音，但拼写不同：ir 多在词中，如 bird / girl', example: 'bird', kind: 'vowel' },
    { phoneme: '/ɜː/', grapheme: 'ur', articulation: '和 er 同音，常见于词中，如 hurt / turn', example: 'turn', kind: 'vowel' },
    { phoneme: '/ʃ/', grapheme: 'sh', articulation: '嘴唇微前突，气流摩擦，不振动声带', example: 'ship', kind: 'consonant' },
    { phoneme: '/tʃ/', grapheme: 'ch', articulation: '先堵住再释放，像打喷嚏前一刻', example: 'chip', kind: 'consonant' },
    { phoneme: '/θ/', grapheme: 'th', articulation: '舌尖轻放上下齿之间，送气', example: 'think', kind: 'consonant' },
    { phoneme: '/ŋ/', grapheme: 'ng', articulation: '舌根抵住软腭，鼻音', example: 'king', kind: 'consonant' },
    { phoneme: '/f/', grapheme: 'ph', articulation: '上齿轻咬下唇送气', example: 'phone', kind: 'consonant' },
    { phoneme: '/dʒ/', grapheme: 'j', articulation: '同 ch 但声带振动', example: 'jump', kind: 'consonant' },
    { phoneme: '/r/', grapheme: 'r', articulation: '舌尖卷起但不碰上颚', example: 'red', kind: 'consonant' },
    { phoneme: '/l/', grapheme: 'l', articulation: '舌尖抵上齿龈，气流从两侧出', example: 'leg', kind: 'consonant' },
    { phoneme: '/v/', grapheme: 'v', articulation: '上齿咬下唇，声带振动', example: 'van', kind: 'consonant' },
    { phoneme: '/w/', grapheme: 'w', articulation: '双唇收圆再放开', example: 'wet', kind: 'consonant' },
  ];

  const MINIMAL_PAIRS = [
    { a: 'ship', b: 'sheep', pa: '/ɪ/', pb: '/iː/', zh_a: '船', zh_b: '羊', tip: '短音 vs 长音' },
    { a: 'ship', b: 'chip', pa: '/ʃ/', pb: '/tʃ/', zh_a: '船', zh_b: '薯条', tip: '摩擦音 vs 破擦音' },
    { a: 'think', b: 'sink', pa: '/θ/', pb: '/s/', zh_a: '想', zh_b: '水槽', tip: '咬舌 vs 不咬舌' },
    { a: 'three', b: 'tree', pa: '/θ/', pb: '/t/', zh_a: '三', zh_b: '树', tip: '咬舌 vs 不咬舌' },
    { a: 'rice', b: 'lice', pa: '/r/', pb: '/l/', zh_a: '米饭', zh_b: '虱子', tip: '卷舌 vs 舌尖抵齿龈' },
    { a: 'right', b: 'light', pa: '/r/', pb: '/l/', zh_a: '右边', zh_b: '光', tip: '卷舌 vs 舌尖抵齿龈' },
    { a: 'red', b: 'led', pa: '/r/', pb: '/l/', zh_a: '红色', zh_b: '带领(过去式)', tip: '卷舌 vs 舌尖抵齿龈' },
    { a: 'vet', b: 'wet', pa: '/v/', pb: '/w/', zh_a: '兽医', zh_b: '湿的', tip: '咬唇 vs 圆唇' },
    { a: 'fan', b: 'van', pa: '/f/', pb: '/v/', zh_a: '风扇', zh_b: '货车', tip: '清音 vs 浊音' },
    { a: 'pin', b: 'pen', pa: '/ɪ/', pb: '/e/', zh_a: '别针', zh_b: '钢笔', tip: '短 i vs 短 e' },
    { a: 'bat', b: 'bet', pa: '/æ/', pb: '/e/', zh_a: '球棒', zh_b: '打赌', tip: '嘴张更大 vs 更小' },
    { a: 'coat', b: 'goat', pa: '/k/', pb: '/g/', zh_a: '外套', zh_b: '山羊', tip: '清音 vs 浊音' },
    // /aɪ/ 专项：IGH 最容易和 /eɪ/、/e/ 混
    { a: 'white', b: 'wait',  pa: '/aɪ/', pb: '/eɪ/', zh_a: '白色', zh_b: '等待', tip: '/aɪ/ 滑到 /ɪ/，/eɪ/ 滑到 /ɪ/ 但起点不同，wh-i-te 不要读成 wait' },
    { a: 'light', b: 'late',  pa: '/aɪ/', pb: '/eɪ/', zh_a: '光', zh_b: '晚的', tip: 'igh 读 /aɪ/，a_e 读 /eɪ/' },
    { a: 'sight', b: 'seat',  pa: '/aɪ/', pb: '/iː/', zh_a: '视力', zh_b: '座位', tip: 'igh 是双元音 /aɪ/，ea 是长音 /iː/' },
    { a: 'high',  b: 'hay',   pa: '/aɪ/', pb: '/eɪ/', zh_a: '高的', zh_b: '干草', tip: 'gh 不发音，high 只读 /haɪ/' },
    { a: 'night', b: 'net',   pa: '/aɪ/', pb: '/e/',  zh_a: '夜晚', zh_b: '网', tip: 'igh 拉长成双元音，e 是短音' },
  ];

  /* ─────────── /aɪ/ 重点音 ───────────
   * 用户要求把 IGH 这个音在自然拼读题里加权。
   * /aɪ/ 在英语里由四条拼写路径实现，只盯 igh 会漏掉 write / bike 这类：
   *   igh  → night / light / high
   *   i_e  → write / white / kite
   *   y 结尾 → my / fly / sky
   *   i 开音节 → hi
   * 注意 eight / weigh 虽然含 igh 但读 /eɪ/，必须排除。
   */
  const AI_END_Y = ['my', 'by', 'fly', 'sky', 'try', 'cry', 'dry', 'why', 'shy', 'spy', 'hi'];
  const AI_EXCLUDE = /^(eight|eighth|weight|weigh|neighbour|neighbor|height)$/;
  function isAISound(word) {
    const w = norm(word);
    if (!w || AI_EXCLUDE.test(w)) return false;
    if (w.includes('igh')) return true;
    if (/^[a-z]*i[a-z]e$/.test(w)) return true;      // i_e
    if (AI_END_Y.includes(w)) return true;
    return false;
  }
  /* ─────────── 用户指定的高频词 ───────────
   * 这些词在闯关和特训里都要提高出现率（特训里 +6.0 分，主游戏里 FOCUS_BOOST）。
   * 主游戏（backend/pick.js）与特训（本文件）共用同一份名单，避免两边不一致。
   * 系数各自不同是因为两边的分数量纲不同，不是笔误。
   *
   * 第一批 11 个：show last even left pass eye should shall would wrong try
   * 第四批 2 个：lost mistake
   * 第三批 3 个：made after her
   * 第二批 16 个：different reading content idea detail august sauce shape
   *              now at answer mean time begin succeed along
   * （last 两批都有，只算一次）
   */
  const FOCUS_WORDS = new Set([
    'show', 'last', 'even', 'left', 'pass', 'eye', 'should', 'shall', 'would', 'wrong', 'try',
    'different', 'reading', 'content', 'idea', 'detail', 'august', 'sauce', 'shape',
    'now', 'at', 'answer', 'mean', 'time', 'begin', 'succeed', 'along',
    'made', 'after', 'her', 'water',
    'lost', 'mistake',
  ]);

  /* ─────────── 押韵词族 ───────────
   * still 这类词单独看只是普通词，但作为一个「词族」连着练才有迁移价值：
   * 孩子记住的是 ill 这个形，不是某一个单词。
   * 库里的 -ill 家族：fill / hill / still / will / spill / drill / chill / skill
   */
  const RHYME_FAMILY = new Set([
    'fill', 'hill', 'still', 'will', 'spill', 'drill', 'chill', 'skill',
  ]);
  const RHYME_BOOST = 14.0;

  /* ─────────── st- 辅音连缀词族 ───────────
   * start / stop / still / street 这类词共同点是词首 st 连读，
   * 中间不能插元音（不是 s-t-art）。按词首聚成一组练，迁移到其他 st 词更快。
   */
  const ST_BLEND = new Set([
    'stand', 'star', 'start', 'station', 'stay', 'stick', 'still', 'stop', 'storm',
    'strange', 'street', 'strong', 'study', 'stairs', 'stamp', 'stone', 'story',
    'stretch', 'state', 'steal',
  ]);
  const ST_BOOST = 8.0;

  /* ─────────── every- 词族 ───────────
   * every / everything / everyone / everyday / everywhere / everybody
   * 拆开是六个词，但共用同一个词根 every，语义都是「每一个 / 所有」。
   * 连起来练才建立词族感，而不是当成六个孤立的生词背。
   */
  const EVERY_FAMILY = new Set([
    'every', 'everything', 'everyone', 'everywhere', 'everyday', 'everybody',
  ]);
  const EVERY_BOOST = 10.0;

  /* ─────────── 最高优先级 ───────────
   * 词库 900+ 时，2 个词就算加满权重也只能占百分之零点几——
   * 摊不开是数学问题，不是系数问题。所以单开一档，只给用户最近点名要的词。
   */
  const TOP_WORDS = new Set(['lost', 'mistake', 'after', 'before', 'other']);
  const TOP_BOOST = 48.0;

  /* 统一的词汇加权入口：高频词 + 押韵词族，两边加成叠加。
     三处生成器（音节 / 拼读 / 视觉词）都调这一个函数，避免各写一份系数。 */
  function wordBoost(w) {
    const k = String(w || '').toLowerCase();
    let b = 0;
    if (FOCUS_WORDS.has(k)) b += 12.0;
    if (RHYME_FAMILY.has(k)) b += RHYME_BOOST;
    if (ST_BLEND.has(k)) b += ST_BOOST;
    if (EVERY_FAMILY.has(k)) b += EVERY_BOOST;
    if (TOP_WORDS.has(k)) b += TOP_BOOST;
    return b;
  }

  /** 音素加权表：数值 = 相对权重倍数，1 = 不加权 */
  const PHONEME_BOOST = { '/aɪ/': 4.5 };   // igh 专项：3.4 → 4.5

  /* ─────────── 浊音 th（/ð/）───────────
   * th 有两种读音：/θ/（think, tooth）和 /ð/（this, brother）。
   * 引擎里的 th 规则教的是 /θ/，如果把 /ð/ 词混进它的题池，
   * 等于一边告诉孩子"th 发 /θ/"，一边让他听 /ð/——教错了。
   * 这里列出 /ð/ 词，从 th 规则的候选里排除。
   */
  const VOICED_TH = new Set([
    'the', 'this', 'that', 'these', 'those', 'they', 'them', 'their', 'theirs',
    'there', 'then', 'than', 'though', 'although', 'weather', 'mother', 'father',
    'brother', 'other', 'another', 'together', 'either', 'neither', 'rather',
    'breathe', 'with', 'feather', 'leather', 'wither', 'smooth', 'clothe', 'worthy',
  ]);

  /** 可能混淆的拼写组合（用于干扰项，逼孩子真的分辨音而不是猜形） */
  const CONFUSABLE_GRAPHEMES = {
    igh: ['ai', 'ay', 'ee', 'ea', 'oo'],
    'i_e': ['igh', 'ai', 'ay', 'ee', 'ea'],
  };


  /* ─────────── 标点填空（句末 + 句中） ───────────
   * 设计原则：每个空的正确答案必须**唯一**。
   * 英语里 "." 和 "!" 经常都说得通，所以每条都带明确线索：
   *   疑问 → asked / what / where / why
   *   感叹 → What a… / How… / shouted
   *   冒号 → 后面紧跟列举
   *   引号 → 有 said / asked + 引述内容
   * 干扰项只放"看起来可能对、实际不合适"的标点。
   */
  const PUNCT_BANK = [
    // 句末：问号
    { s: '"Where is my key{}" asked Biff.',       mark: '?', options: ['?', '.', '!'],   tip: '疑问句用问号' },
    { s: '"What is in the box{}" asked Chip.',    mark: '?', options: ['?', '.', ','],   tip: '直接提问用问号' },
    { s: '"Can you help me{}" said Kipper.',      mark: '?', options: ['?', '!', '.'],   tip: 'Can 开头的疑问句' },
    { s: '"Why did the dog run away{}" asked Wilma.', mark: '?', options: ['?', '.', ':'], tip: 'Why 提问用问号' },
    { s: '"Who is at the door{}" asked Mum.',     mark: '?', options: ['?', '.', '!'],   tip: 'Who 提问用问号' },
    // 句末：感叹号
    { s: '"What a big dog{}" said Chip.',         mark: '!', options: ['!', '.', '?'],   tip: 'What a… 是感叹句' },
    { s: '"How fast you run{}" said Biff.',       mark: '!', options: ['!', '.', ','],   tip: 'How… 是感叹句' },
    { s: '"Look out{}" shouted Wilma.',           mark: '!', options: ['!', '.', '?'],   tip: 'shouted + 提醒，用感叹号' },
    { s: '"Stop{}" shouted the guard.',           mark: '!', options: ['!', '.', ','],   tip: '命令 + shouted' },
    // 句末：句号
    { s: 'These are my books{}',                  mark: '.', options: ['.', '?', '!'],   tip: '陈述一件事用句号' },
    { s: 'The key was under the mat{}',           mark: '.', options: ['.', '?', ':'],   tip: '陈述句用句号' },
    { s: 'Floppy slept by the fire all night{}',  mark: '.', options: ['.', '!', '?'],   tip: '陈述句用句号' },
    // 句中：逗号
    { s: 'Biff bought a map{} a rope and a torch.', mark: ',', options: [',', '.', ':'], tip: '列举中间用逗号' },
    { s: 'First we ran{} then we hid.',            mark: ',', options: [',', '.', ';'],  tip: '两个短句之间用逗号' },
    { s: 'Chip{} Kipper and Wilma went outside.',  mark: ',', options: [',', '.', ':'],  tip: '并列人名用逗号隔开' },
    // 句中：冒号（引出列举）
    { s: 'She had three things{} a map, a rope and a torch.', mark: ':', options: [':', ',', '.'], tip: '冒号后面引出列举' },
    { s: 'We need two things{} water and food.',   mark: ':', options: [':', ',', ';'],  tip: '冒号引出要说明的内容' },
    // 引号
    { s: 'Biff said, {}Come here!{}',              mark: '"', options: ['"', "'", '('],   tip: '人物说的话要用双引号' },
    { s: '{}Look at that{} said Chip.',            mark: '"', options: ['"', "'", ')'],   tip: '引述原话用双引号' },
    // 撇号
    { s: 'Biff{}s bag is on the table.',           mark: "'", options: ["'", '"', ','],   tip: '表示"某人的"要用撇号' },
    { s: 'Kipper can{}t find his sock.',           mark: "'", options: ["'", '"', '-'],   tip: 'can not 缩写成 can\'t，用撇号' },
    { s: 'It{}s time to go home.',                 mark: "'", options: ["'", '"', '.'],   tip: 'it is 缩写成 it\'s' },
    // 分号（较难，少量）
    { s: 'It was cold{} we went inside.',          mark: ';', options: [';', ',', ':'],   tip: '两个完整句子相连用分号' },
    { s: 'Biff ran fast{} she still missed the bus.', mark: ';', options: [';', '.', ','], tip: '分号连接两个完整句子' },
  ];

  const SIGHT_WORDS = [
    ['the', 1, '这个'], ['and', 2, '和'], ['you', 3, '你'], ['that', 4, '那个'], ['was', 5, '是(过去)'],
    ['for', 6, '为了'], ['are', 7, '是'], ['with', 8, '和…一起'], ['they', 9, '他们'], ['have', 10, '有'],
    ['this', 11, '这个'], ['from', 12, '从'], ['one', 13, '一'], ['had', 14, '有(过去)'], ['word', 15, '单词'],
    ['what', 16, '什么'], ['were', 17, '是(过去)'], ['when', 18, '什么时候'], ['your', 19, '你的'], ['said', 20, '说(过去)'],
    ['there', 21, '那里'], ['each', 22, '每个'], ['which', 23, '哪一个'], ['she', 24, '她'], ['how', 25, '怎样'],
    ['their', 26, '他们的'], ['will', 27, '将要'], ['other', 28, '其他的'], ['about', 29, '关于'], ['many', 30, '许多'],
    ['then', 31, '然后'], ['them', 32, '他们(宾)'], ['these', 33, '这些'], ['some', 34, '一些'], ['would', 35, '将会'],
    ['make', 36, '制作'], ['like', 37, '喜欢'], ['him', 38, '他(宾)'], ['into', 39, '进入'], ['time', 40, '时间'],
  ];

  /* ───────────────────────── 纯函数 ───────────────────────── */

  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

  /** 句子里出现了哪些牛津树人物（小写数组） */
  function charactersIn(text) {
    const s = String(text || '').toLowerCase();
    const out = [];
    for (const n of ALL_NAMES) if (new RegExp('\\b' + n + '\\b').test(s) && !out.includes(n)) out.push(n);
    return out;
  }
  const characterLabel = (c) => (CHARACTERS[c] || {}).label || '';

  /** 把单词切成音节数组。算法与判定同源，保证"显示=判定"。 */
  function syllabify(word) {
    const raw = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!raw) return [String(word || '')];
    if (SYLLABLE_OVERRIDES[raw]) return SYLLABLE_OVERRIDES[raw].slice();
    if (raw.length <= 3) return [raw];
    if (raw.length <= 4 && /[^aeiouy]y$/.test(raw)) return [raw];

    let w = raw;
    if (w.endsWith('e') && !/([aeiouy])e$/.test(w)) {
      const beforeE = w[w.length - 2];
      const isConsLe = w.endsWith('le') && beforeE !== 'e' && !isVowel(w[w.length - 3] || '');
      if (!isConsLe) w = w.slice(0, -1);
    }

    const groups = [];
    let start = -1;
    for (let i = 0; i < w.length; i++) {
      if (isVowel(w[i])) { if (start < 0) start = i; }
      else if (start >= 0) { groups.push([start, i - 1]); start = -1; }
    }
    if (start >= 0) groups.push([start, w.length - 1]);
    if (groups.length <= 1) return [raw];

    const cuts = [];
    for (let g = 0; g < groups.length - 1; g++) {
      const endV = groups[g][1];
      const startNext = groups[g + 1][0];
      const cluster = startNext - endV - 1;
      cuts.push(cluster === 0 ? startNext : endV + 1 + Math.floor(cluster / 2));
    }

    const parts = [];
    let prev = 0;
    cuts.forEach((c) => { parts.push(raw.slice(prev, c)); prev = c; });
    parts.push(raw.slice(prev));
    return parts.filter(Boolean);
  }
  const syllableCount = (word) => syllabify(word).length;

  /** 该词命中的可教学音素（拼写模式匹配） */
  function phonemesOf(word) {
    const w = norm(word);
    const out = [];
    for (const p of PHONEME_PATTERNS) {
      if (w.includes(p.grapheme)) {
        if (!out.some((o) => o.phoneme === p.phoneme && o.grapheme === p.grapheme)) out.push(p);
      }
    }
    return out;
  }

  /**
   * 全池加权抽样。
   * 不能写成"先排序再只在前 K 个里抽"——那样 903 词的库实际只剩 4~5 个候选，
   * 是相邻两轮大量重复的根因。
   */
  function weightedPick(arr, weightOf) {
    if (!arr || !arr.length) return null;
    const ws = arr.map((x) => Math.max(1e-6, Number(weightOf(x)) || 0));
    const total = ws.reduce((a, b) => a + b, 0);
    if (!(total > 0)) return arr[Math.floor(Math.random() * arr.length)];
    let r = Math.random() * total;
    for (let i = 0; i < arr.length; i++) { r -= ws[i]; if (r <= 0) return arr[i]; }
    return arr[arr.length - 1];
  }

  /** 取一张卡"考的是哪个词"：音节/视觉词用 word，音素/拼读用 correct / audio_text */
  function cardWord(c) {
    return String((c && (c.word || c.correct || c.audio_text)) || '').trim().toLowerCase();
  }


  /* ───────────────────────── 判定 / 反馈 / 学情（纯逻辑） ─────────────────────────
   * 这些之前在后端 practice.js 和 build-pages.js 各有一份，改一处忘一处
   * （标点题的 undefined 反馈就是这么来的）。现在只在这里定义，
   * 适配层负责把"增量"写进 SQLite 或 localStorage。
   */

  /** 判对错。音节题比数字，其余比字符串。 */
  function gradeAnswer(card, response) {
    if (!card) return false;
    if (card.card_type === 'SYLLABLE_COUNTING') return Number(response) === Number(card.correct);
    return String(response) === String(card.correct);
  }

  /** 面向 8–9 岁的即时反馈文案 */
  /* 答题耗时 → 一句可读的进度反馈。
     只跟"同一个词的上一次"比：跟全库平均比没有意义，孩子关心的是自己有没有变快。 */
  function timingNote(ms, prevMs) {
    const cur = Number(ms) || 0;
    if (cur <= 0) return '';
    const sec = (cur / 1000).toFixed(1);
    const prev = Number(prevMs) || 0;
    if (prev > 0) {
      const d = (prev - cur) / 1000;          // 正数 = 变快了
      if (Math.abs(d) < 0.3) return `${sec} 秒 · 和上次差不多`;
      return d > 0
        ? `${sec} 秒 · 比上次快 ${d.toFixed(1)} 秒`
        : `${sec} 秒 · 比上次慢 ${Math.abs(d).toFixed(1)} 秒`;
    }
    return `${sec} 秒`;
  }

  function buildFeedback(card, ok, ms = 0, prevMs = 0) {
    const fb = buildFeedbackInner(card, ok, ms);
    const t = timingNote(ms, prevMs);
    if (t) fb.timing = t;
    return fb;
  }

  function buildFeedbackInner(card, ok, ms = 0) {
    const t = card.card_type;
    if (t === 'PUNCTUATION_MARK') {
      const mk = (card.reveal || {}).mark || card.correct;
      return ok
        ? { message: `答对了！这里用 ${mk}`, type: 'encouragement', effect: 'star' }
        : { message: `这里应该用 ${mk}`, type: 'correction', hint: (card.reveal || {}).tip || '', effect: 'shake', next_action: 'retry' };
    }
    if (ok && ms < 2000) return { message: '太棒了！秒答！', type: 'encouragement', effect: 'confetti' };
    if (ok) return { message: '答对了！做得好！', type: 'encouragement', effect: 'star' };
    if (t === 'SYLLABLE_COUNTING')
      return { message: `这个词要这样切：${card.reveal.display}`, type: 'hint', hint: `拍着手跟着读：${card.reveal.display}`, effect: 'bounce', next_action: 'retry' };
    if (t === 'PHONEME_DISCRIMINATION')
      return { message: `注意听：${card.reveal.phonemes[0]} 和 ${card.reveal.phonemes[1]} 是不同的音`, type: 'correction', hint: `${card.reveal.tip}！再听一遍`, effect: 'shake', next_action: 'retry' };
    if (t === 'PHONICS_CONTEXT_MATCH') {
      const art = (card.reveal && card.reveal.articulation) || '';
      return {
        message: `${card.reveal.grapheme} 通常发 ${card.reveal.phoneme}`,
        type: 'hint',
        hint: `同家族的词还有：${card.reveal.family.join('、')}`,
        effect: 'glow',
        next_action: 'review_rule',
      };
    }
    if (t === 'SIGHT_WORD_FLASH')
      return { message: `再记一次：${card.reveal.word} = ${card.reveal.zh}`, type: 'hint', hint: card.reveal.tip, effect: 'bounce', next_action: 'retry' };
    return { message: '再试一次', type: 'hint', hint: '', effect: 'bounce', next_action: 'retry' };
  }

  /**
   * 学情增量：告诉适配层"该给哪些音素/单词加多少分"。
   * 纯函数，不碰数据库。返回结构：
   *   phonemes: [{ phoneme, grapheme, delta, correct }]
   *   words:    [{ word, error, correct, expected?, actual? }]
   */
  function learningDeltas(card, ok, ms = 0, response) {
    const t = card.card_type;
    const hesitant = ms > 5000;
    const phonemes = [];
    const words = [];
    const pushPh = (phoneme, grapheme, delta, correct) => {
      if (!phoneme) return;
      phonemes.push({ phoneme, grapheme: grapheme || '', delta, correct: !!correct });
    };

    if (t === 'SYLLABLE_COUNTING') {
      words.push({ word: card.word, error: ok ? 0 : 1, correct: ok ? 1 : 0, expected: card.correct, actual: Number(response) || 0 });
      if (!ok) {
        for (const g of (card.meta.graphemes || [])) {
          const ph = PHONEME_PATTERNS.find((x) => x.grapheme === g);
          if (ph) pushPh(ph.phoneme, ph.grapheme, 0.3, false);
        }
      }
    } else if (t === 'PHONEME_DISCRIMINATION') {
      const rv = card.reveal || {};
      const pair = rv.phonemes || [];
      const idx = card.correct === (rv.pair || [])[0] ? 0 : 1;
      pushPh(pair[idx], (card.meta.graphemes || [])[0] || '', ok ? -0.5 : 1.6, ok);
      if (!ok) {
        const otherSym = pair[1 - idx];
        const otherG = (PHONEME_PATTERNS.find((x) => x.phoneme === otherSym) || {}).grapheme || '';
        pushPh(otherSym, otherG, 0.6, false);
      }
      words.push({ word: card.correct, error: ok ? 0 : 1, correct: ok ? 1 : 0 });
    } else if (t === 'PHONICS_CONTEXT_MATCH') {
      const g = (card.reveal || {}).grapheme;
      const ph = PHONEME_PATTERNS.find((x) => x.grapheme === g);
      if (ph) pushPh(ph.phoneme, ph.grapheme, ok ? (hesitant ? -0.3 : -0.7) : 1.2, ok);
      words.push({ word: card.correct, error: ok ? 0 : 1, correct: ok ? 1 : 0 });
    } else if (t === 'SIGHT_WORD_FLASH') {
      words.push({ word: card.word, error: ok ? 0 : 1, correct: ok ? 1 : 0 });
    }
    // PUNCTUATION_MARK：不写学情（标点不是词汇/音素节点）

    return { phonemes, words, hesitant };
  }

  /** 把适配层读到的原始数据整理成统一的学情画像结构 */
  function buildProfile({ player, weakPhonemes = [], words = [], totals = {}, byType = [] }) {
    const n = Number(totals.n || 0);
    const okN = Number(totals.ok || 0);
    return {
      player,
      total: n,
      correct: okN,
      accuracy: n ? Math.round((okN / n) * 100) : 0,
      avg_ms: totals.avg_ms || 0,
      weak_phonemes: weakPhonemes,
      trouble_words: words.filter((w) => w.error_count > 0),
      by_type: byType,
    };
  }

  /**
   * 靶向推荐：诊断（focus）与匹配（找词）分开。
   *   allWeak  —— 所有薄弱音素，含没有字母组合的（如 /ʃ/），用来说明"弱在哪"
   *   weak     —— 其中带字母组合的，才可能在词库里匹配到词
   * fallbackWords 由适配层提供（DB 或 localStorage 里错过的词）。
   */
  function buildRecommendation({ allWeak = [], bank = [], fallbackWords = [] }) {
    const focus = allWeak.map((w) => ({
      grapheme: w.grapheme || '',
      phoneme: w.phoneme,
      weight: Math.round((w.error_weight || 0) * 100) / 100,
    }));

    if (!allWeak.length) {
      return fallbackWords.length
        ? { reason: '这些词你错过，先回去读一遍', focus: [], words: fallbackWords.slice(0, 8) }
        : { reason: '还没有明显薄弱点，继续按进度练习就好', focus: [], words: [] };
    }

    const weak = allWeak.filter((w) => w.grapheme);
    const picked = [], reasons = [];
    for (const w of weak) {
      const hits = bank.filter((r) => w.grapheme && norm(r.word).includes(w.grapheme));
      if (hits.length) {
        reasons.push(`「${w.grapheme}」${w.phoneme} 错误权重 ${Math.round((w.error_weight || 0) * 100) / 100}`);
        hits.slice(0, 6).forEach((r) => {
          if (!picked.some((x) => x.word === r.word)) {
            picked.push({ word: r.word, hint: r.hint, grapheme: w.grapheme, phoneme: w.phoneme });
          }
        });
      }
    }

    // 薄弱组合在本级字库里一个词都没有 → 退回"错过的词"，但诊断结论不能丢
    if (!picked.length && fallbackWords.length) {
      return { reason: '这些词你错过，先回去读一遍', focus, words: fallbackWords.slice(0, 8) };
    }

    return {
      reason: reasons.length ? '优先补这些音：' + reasons.join('；') : '继续巩固',
      focus,
      words: picked.slice(0, 12),
    };
  }

  /* ───────────────────────── 引擎 ───────────────────────── */

  /**
   * @param {object} env
   * @param {(level:string)=>Array} env.wordsInBank
   * @param {(player:string)=>Array} env.weakPhonemes
   * @param {(player:string)=>object} env.wordErrors  word -> { e }
   */
  function createEngine(env) {
    const E = env || {};
    const wordsInBank = E.wordsInBank || (() => []);
    const weakPhonemes = E.weakPhonemes || (() => []);
    const wordErrors = E.wordErrors || (() => ({}));
    const priorityWeight = E.priorityWeight || (() => 0);   // 人工权重 ★1–5，0 = 无

    function errOf(player, word) {
      const m = wordErrors(player) || {};
      const v = m instanceof Map ? m.get(word) : m[word];
      if (v == null) return 0;
      return Number(v.e != null ? v.e : v) || 0;
    }

    /* 1. 音节计数 */
    function makeSyllableCard(player, level, character) {
      /*
       * /aɪ/ 专项要跨级别：
       * write / high / light / right 这些都在 G1，只取当前级别的话，
       * 无论权重加多高都不会出现。所以把全库的 /aɪ/ 词并进候选池。
       */
      const base = wordsInBank(level).filter((r) => /^[a-z]{3,}$/i.test(String(r.word).trim()));
      /* /aɪ/ 词和用户指定高频词大多在 G1，必须跨级并入，否则加权无效 */
      const aiExtra = wordsInBank('')
        .filter((r) => /^[a-z]{3,}$/i.test(String(r.word).trim()))
        .filter((r) => isAISound(r.word) || wordBoost(r.word) > 0);   // 高频词 + 押韵词族都要跨级并入
      const seenW = new Set(base.map((r) => String(r.word).toLowerCase()));
      const bank = base.concat(aiExtra.filter((r) => !seenW.has(String(r.word).toLowerCase())));
      if (!bank.length) return null;
      const weak = weakPhonemes(player) || [];
      const weakSet = new Set(weak.map((w) => w.grapheme).filter(Boolean));

      const scored = bank.map((r) => {
        const ph = phonemesOf(r.word);
        const hit = ph.filter((p) => weakSet.has(p.grapheme)).length;
        const syl = syllableCount(r.word);
        const aiBoost = isAISound(r.word) ? 6.0 : 0;      // /aɪ/ 专项加权
        const focusBoost = wordBoost(r.word);
        return { row: r, score: 1 + syl * 0.8 + hit * 1.5 + aiBoost + focusBoost + priorityWeight(r.word) * 1.6 + Math.random() * 0.8, syl, ph };
      });

      const pick = weightedPick(scored, (x) => x.score);
      const n = pick.syl;
      const opts = [];
      if (n > 1) opts.push(n - 1);
      opts.push(n + 1);
      if (n > 2 && Math.random() < 0.5) opts.push(n - 2);
      const options = [...new Set([...opts, n])].sort((a, b) => a - b);

      const parts = syllabify(pick.row.word);
      return {
        card_type: 'SYLLABLE_COUNTING',
        word: pick.row.word,
        hint: pick.row.hint,
        speaker: CHARACTERS[character] || null,
        prompt: (characterLabel(character) ? characterLabel(character) + ' 想考考你：' : '') + '这个词有几个音节？拍着手读一读',
        options,
        correct: n,
        focus: 'syllable',
        reveal: {
          syllables: parts,
          display: parts.join(' · '),
          tip: n >= 3 ? '长单词可以分段读，先读第一部分再读第二部分。' : '每个元音组通常就是一个音节。',
        },
        meta: { oxford_level: pick.row.oxford_level, graphemes: pick.ph.map((p) => p.grapheme) },
      };
    }

    /* 2. 音素辨析（最小对立对） */
    function makePhonemeCard(player, level) {
      const bank = new Set(wordsInBank(level).map((r) => norm(r.word)));
      const weak = weakPhonemes(player) || [];
      const weakMap = new Map(weak.map((w) => [w.phoneme, w.error_weight]));

      const scored = MINIMAL_PAIRS.map((p) => {
        const weight = Math.max(weakMap.get(p.pa) || 0, weakMap.get(p.pb) || 0);
        const inBank = (bank.has(norm(p.a)) ? 1 : 0) + (bank.has(norm(p.b)) ? 1 : 0);
        // /aɪ/ 对立对加权
        const aiPair = (p.pa === '/aɪ/' || p.pb === '/aɪ/') ? 2.4 : 0;
        return { p, score: 1 + weight * 2 + inBank * 0.6 + aiPair + Math.random() * 0.7 };
      });

      const { p } = weightedPick(scored, (x) => x.score);
      const targetIsA = Math.random() < 0.5;
      const target = targetIsA ? p.a : p.b;
      return {
        card_type: 'PHONEME_DISCRIMINATION',
        audio_text: target,
        prompt: '听一听，选出你听到的词',
        options: [p.a, p.b],
        correct: target,
        focus: targetIsA ? p.pa : p.pb,
        reveal: {
          pair: [p.a, p.b],
          phonemes: [p.pa, p.pb],
          meanings: [p.zh_a, p.zh_b],
          tip: p.tip,
          target,
        },
        meta: {
          phoneme_a: p.pa, phoneme_b: p.pb,
          graphemes: PHONEME_PATTERNS.filter((x) => x.phoneme === (targetIsA ? p.pa : p.pb)).map((x) => x.grapheme),
        },
      };
    }

    /* 3. 拼读规则（语境选词） */
    function makePhonicsCard(player, level, character) {
      /*
       * 跨级并入加权词：高频词和押韵词族大多在 G1，
       * 只取当前级别的话，加多少权重都出不来（和 makeSyllableCard 同一个坑）。
       */
      const base = wordsInBank(level).filter((r) => r.sentence);
      const boosted = wordsInBank('').filter((r) => r.sentence && wordBoost(r.word) > 0);
      const seenP = new Set(base.map((r) => norm(r.word)));
      const all = base.concat(boosted.filter((r) => !seenP.has(norm(r.word))));
      if (!all.length) return makeSyllableCard(player, level, character);
      let bank = character
        ? all.filter((r) => {
            const cs = charactersIn(r.sentence);
            return cs.length === 0 || cs.includes(character);
          })
        : all;
      if (bank.length < 4) bank = all;
      /*
       * eigh 族词（eight / eighteen / eighty / eighth / weigh / weight / neighbour）
       * 全部在 G1，而关卡大多在 G2。不跨级取词的话，这条规则连
       * hits.length >= 2 的候选门槛都过不了，永远出不了题。
       */
      const crossBank = wordsInBank('').filter((r) => r.sentence)
        .filter((r) => {
          const cs = charactersIn(r.sentence);
          return !character || cs.length === 0 || cs.includes(character);
        });
      const isOwnLine = (r) => !!character && charactersIn(r.sentence).includes(character);
      const weak = weakPhonemes(player) || [];
      const weakMap = new Map(weak.map((w) => [w.phoneme, w.error_weight]));

      const candidates = [];
      for (const p of PHONEME_PATTERNS) {
        if (p.grapheme.length < 2) continue;
        let hits = (p.grapheme === 'eigh' ? crossBank : bank)
          .filter((r) => norm(r.word).includes(p.grapheme));
        // th 规则只教 /θ/，把浊音 /ð/ 词排除，否则音和规则对不上
        if (p.grapheme === 'th') hits = hits.filter((r) => !VOICED_TH.has(norm(r.word)));
        /*
         * igh 规则只教 /aɪ/（light, night, high）。
         * 但 eight / weigh / weight 里的 igh 属于 eigh，读 /eɪ/。
         * 按字符匹配会把它们收进来，等于让孩子听 /eɪt/ 却被告知"igh 发 /aɪ/"。
         * 这里只从这条规则里排除——词本身仍在词库，音节题、视觉词题照样出现。
         */
        if (p.grapheme === 'igh') hits = hits.filter((r) => !/eigh/.test(norm(r.word)));
        // eigh 规则只教 /eɪ/；height /haɪt/ 和 sleight /slaɪt/ 是仅有的两个例外
        if (p.grapheme === 'eigh') hits = hits.filter((r) => !/height|sleight/i.test(norm(r.word)));
        if (hits.length >= 2) candidates.push({ p, hits });
      }
      if (!candidates.length) return makeSyllableCard(player, level, character);

      const ownCount = (hits) => hits.filter(isOwnLine).length;
      const scored = candidates.map((c) => ({
        ...c,
        score: 1 + (weakMap.get(c.p.phoneme) || 0) * 2 + Math.min(c.hits.length, 6) * 0.3
               + ownCount(c.hits) * 3.0
               + ((PHONEME_BOOST[c.p.phoneme] || 1) - 1) * 4.2   // /aɪ/ 规则加权
               + c.hits.filter((r) => FOCUS_WORDS.has(norm(r.word))).length * 1.2  // 高频词扎堆的规则优先
               + Math.random() * 0.8,
      }));

      /*
       * IGH 专项：光靠得分加权会被 26 条规则稀释（实测只到 13%）。
       * 改成按概率直接指定规则——目标是把 igh 稳定拉到 ~40%，
       * 同时留 60% 给其他规则，不至于变成单一题型。
       */
      const ighRule = candidates.find((c) => c.p.grapheme === 'igh');
      const illRule = candidates.find((c) => c.p.grapheme === 'ill');
      const stRule = candidates.find((c) => c.p.grapheme === 'st');
      const eighRule = candidates.find((c) => c.p.grapheme === 'eigh');
      const FORCE_IGH_RATE = 0.45;
      const FORCE_ILL_RATE = 0.15;   // -ill 词族：和 still 押韵的一组，连着练才有迁移
      const FORCE_ST_RATE = 0.15;    // st- 词首连缀：start / stop / street
      const FORCE_EIGH_RATE = 0.05;  // eigh 读 /eɪ/：eight / weigh / neighbour
      const roll = Math.random();
      const chosen = (ighRule && roll < FORCE_IGH_RATE) ? ighRule
        : (illRule && roll < FORCE_IGH_RATE + FORCE_ILL_RATE) ? illRule
        : (stRule && roll < FORCE_IGH_RATE + FORCE_ILL_RATE + FORCE_ST_RATE) ? stRule
        : (eighRule && roll < FORCE_IGH_RATE + FORCE_ILL_RATE + FORCE_ST_RATE + FORCE_EIGH_RATE) ? eighRule
        : weightedPick(scored, (x) => x.score);

      /*
       * IGH 专项要跨级别取词：G2 里带例句的 igh 词只有 night / frighten / lightning，
       * right、high、light、bright、tonight 全在 G1。不跨级的话专项题永远是那两三个词。
       * 其他规则仍只在当前级别内取，避免打乱分级难度。
       */
      let hits = chosen.hits;
      if (chosen.p.grapheme === 'igh' || chosen.p.grapheme === 'ill' || chosen.p.grapheme === 'st') {
        const full = wordsInBank('').filter((r) => r.sentence)
          .filter((r) => {
            const cs = charactersIn(r.sentence);
            return cs.length === 0 || cs.includes(character);
          });
        let wide = full.filter((r) => norm(r.word).includes(chosen.p.grapheme));
        // 跨级取词会把刚才排除的 eigh 词重新捞回来，这里要再过滤一次
        if (chosen.p.grapheme === 'igh') wide = wide.filter((r) => !/eigh/.test(norm(r.word)));
        if (wide.length >= 2) hits = wide;
      }

      const ownHits = hits.filter(isOwnLine);
      /*
       * 本人台词优先，但用户指定要加权的词不能被挤出题池。
       * 这些词的例句多半是中立的旁白（"She put her book in the bag."），
       * 一旦本轮有本人台词的候选，它们就会被整个排除，权重再高也抽不到。
       */
      const boostedHits = hits.filter((r) => wordBoost(r.word) > 0 && !ownHits.includes(r));
      /*
       * 本人台词优先，但池子太小就别独占。
       * Floppy 只有「Floppy had a fright in the dark.」这一条 igh 句子，
       * 一旦独占，整条规则的题池就塌缩成 fright 一个词——实测占到拼读题的 10%。
       * 少于 3 条时不独占，退回该规则的完整词池。
       */
      const preferOwn = ownHits.length >= 3;
      const preferred = preferOwn
        ? ownHits.concat(boostedHits)
        : (hits.length ? hits.concat(boostedHits.filter((r) => !hits.includes(r))) : hits);
      const hitsSingle = preferred.filter((r) => /^[a-z]+$/i.test(String(r.word).trim()));
      const poolSingle = bank.filter((r) => /^[a-z]+$/i.test(String(r.word).trim()));
      const usePool = hitsSingle.length >= 2 ? hitsSingle : (preferred.length ? preferred : poolSingle);
      const targetRow = weightedPick(usePool, (r) => 1 + priorityWeight(r.word) * 1.6
        + wordBoost(r.word));
      const target = targetRow.word;
      const sameRule = usePool.filter((r) => norm(r.word) !== norm(target)).slice(0, 2);

      /*
       * 干扰项：优先选「词性不同」的词。
       * 之前随便挑一个不含目标字母组合的词，会出现 "I can see the _____" 里
       * mirror（名词）和 airport（名词）都成立的情况——句子本身区分不了。
       * 词性不同至少能排除一部分语法上同样成立的干扰项；真正消歧靠前端展示中文释义。
       */
      const tPos = String(targetRow.pos || '').toLowerCase();
      const decoys = (() => {
        const notSameRule = poolSingle.filter((r) => !norm(r.word).includes(chosen.p.grapheme)
          && norm(r.word) !== norm(target));
        // 先找"听起来像"的拼写组合（igh ↔ ai/ay/ee/ea/oo），逼孩子真的分辨音
        const conf = CONFUSABLE_GRAPHEMES[chosen.p.grapheme] || [];
        const confusable = conf.length
          ? notSameRule.filter((r) => conf.some((g) => norm(r.word).includes(g)))
          : [];
        if (confusable.length) return confusable.slice(0, 1);
        const diffPos = tPos ? notSameRule.filter((r) => String(r.pos || '').toLowerCase() && String(r.pos).toLowerCase() !== tPos) : [];
        return (diffPos.length ? diffPos : notSameRule).slice(0, 1);
      })();

      let options = [target, ...sameRule.map((r) => r.word), ...decoys.map((r) => r.word)];
      options = [...new Set(options)];
      while (options.length < 3 && bank.length > options.length) {
        const extra = bank[Math.floor(Math.random() * bank.length)].word;
        if (!options.includes(extra)) options.push(extra);
      }
      options.sort(() => Math.random() - 0.5);

      const blanked = targetRow.sentence.replace(
        new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
        '_____'
      );

      return {
        card_type: 'PHONICS_CONTEXT_MATCH',
        speaker: CHARACTERS[character] || null,
        speaker_is_own_line: isOwnLine(targetRow),
        prompt: (characterLabel(character) && isOwnLine(targetRow))
          ? characterLabel(character) + ' 说的这句话缺了一个词'
          : '这句话里的空格应该填哪个词？',
        sentence: blanked.includes('_____') ? blanked : `${blanked} ( _____ )`,
        hint: targetRow.hint,
        options,
        correct: target,
        focus: chosen.p.grapheme,
        reveal: {
          grapheme: chosen.p.grapheme,
          phoneme: chosen.p.phoneme,
          articulation: chosen.p.articulation,
          family: usePool.map((r) => r.word).slice(0, 6),
          tip: `字母组合 ${chosen.p.grapheme} 通常发 ${chosen.p.phoneme}`,
        },
        meta: { rule: chosen.p.grapheme },
      };
    }

    /* 4. 视觉词闪卡 */
    function makeSightWordCard(player) {
      // 全池加权：错过的词权重高，高频词（rank 小）略高，其余均匀
      const pool = SIGHT_WORDS.map(([word, rank, zh]) => ({ word, rank, zh, err: errOf(player, word) }));
      /* 视觉词池只有 ~200 个词，比全库小五倍，同一档加权在这里会被放大五倍。
         所以这里对 wordBoost 设上限，避免一个 TOP_WORDS 词把整轮闪卡统治掉。 */
      const target = weightedPick(pool, (x) => 1 + x.err * 6 + 6 / Math.max(1, x.rank)
        + priorityWeight(x.word) * 1.6
        + Math.min(wordBoost(x.word), 10.0));

      const others = SIGHT_WORDS.filter(([w]) => w !== target.word)
        .sort(() => Math.random() - 0.5).slice(0, 3).map(([, , zh]) => zh);
      const options = [target.zh, ...others].sort(() => Math.random() - 0.5);

      return {
        card_type: 'SIGHT_WORD_FLASH',
        word: target.word,
        prompt: '闪现！快选它的意思',
        flash_ms: 800,
        options,
        correct: target.zh,
        focus: `sight:${target.word}`,
        reveal: { word: target.word, zh: target.zh, rank: target.rank, tip: '高频词靠"整体认读"，不用逐字母拼。' },
        meta: { frequency_rank: target.rank },
      };
    }

    /* 5. 标点填空（句末 + 句中） */
    function makePunctuationCard(player, level) {
      const item = weightedPick(PUNCT_BANK, () => 1);
      if (!item) return null;
      const shown = item.s.replace(/\{\}/g, '_____');
      const full = item.s.replace(/\{\}/g, item.mark);
      return {
        card_type: 'PUNCTUATION_MARK',
        word: item.mark,                       // 供 cardWord 去重（同轮不重复同一标点）
        sentence: shown,
        prompt: '空格里应该填哪个标点？',
        options: item.options.slice().sort(() => Math.random() - 0.5),
        correct: item.mark,
        focus: 'punct:' + item.mark,
        reveal: {
          mark: item.mark,
          tip: item.tip,
          full,
        },
        meta: { mark: item.mark },
      };
    }

    /* 出题入口 */
    function nextTask({ player, level = 'G1', type, character, exclude } = {}) {
      const p = player || 'guest';
      const TYPES = ['syllable', 'phoneme', 'phonics', 'sight', 'punctuation'];
      const T = type && TYPES.includes(type)
        ? type
        : TYPES[Math.floor(Math.random() * TYPES.length)];

      // 本轮已考过的词：跨题型也要排除（同一个词换个题型不能再出现）
      const skip = new Set(
        String(exclude || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)
      );

      const gen = () => {
        let c = null;
        if (T === 'syllable') c = makeSyllableCard(p, level, character);
        else if (T === 'phoneme') c = makePhonemeCard(p, level);
        else if (T === 'phonics') c = makePhonicsCard(p, level, character);
        else if (T === 'punctuation') c = makePunctuationCard(p, level);
        else c = makeSightWordCard(p, level);
        if (!c) c = makeSyllableCard(p, level, character) || makePhonemeCard(p, level);
        return c;
      };

      let card = gen();
      if (card && skip.size) {
        for (let i = 0; i < 14 && skip.has(cardWord(card)); i++) {
          const nx = gen();
          if (!nx) break;
          card = nx;
        }
      }
      if (!card) return { error: 'NO_TASK', message: '字库为空，请先导入 CSV 字库' };

      return {
        id: `${T}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        player: p,
        level,
        ...card,
      };
    }

    return {
      nextTask, makeSyllableCard, makePhonemeCard, makePhonicsCard, makeSightWordCard, makePunctuationCard,
      cardWord, errOf,
    };
  }

  return {
    createEngine,
    // 常量与纯函数同时导出，服务端（answer/profile/recommend）和构建脚本都要用
    SYLLABLE_OVERRIDES, CHARACTERS, ALL_NAMES, PHONEME_PATTERNS, MINIMAL_PAIRS, SIGHT_WORDS, PUNCT_BANK,
    charactersIn, characterLabel, syllabify, syllableCount, phonemesOf, weightedPick, cardWord, norm,
    gradeAnswer, buildFeedback, learningDeltas, buildProfile, buildRecommendation,
    isAISound, PHONEME_BOOST, CONFUSABLE_GRAPHEMES, FOCUS_WORDS,
    /* 下面这些只给 validate-content.js 做体检用，前端不依赖 */
    wordBoost, RHYME_FAMILY, ST_BLEND, EVERY_FAMILY, TOP_WORDS: (typeof TOP_WORDS !== 'undefined' ? TOP_WORDS : new Set()),
  };
});
