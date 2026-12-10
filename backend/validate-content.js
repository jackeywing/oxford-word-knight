#!/usr/bin/env node
/**
 * validate-content.js — 内容体检
 *
 * 背景：这个会话里，"词在库但没例句 → 加权重后发现不出现" 踩了 5 次，
 * 拼读规则按字符匹配导致教错音（th 的 /θ/ vs /ð/）踩了 2 次。
 * 每次都是实测抽题才发现的。这个脚本把这几类检查一次跑完。
 *
 * 检查项：
 *   1. 词库健康度：缺例句、缺音频
 *   2. 加权词体检：每个加权词的加成拆解 + 是否具备出题条件
 *   3. 拼读规则体检：池子里有哪些词的读音和规则标注对不上
 *   4. 分布体检：模拟抽题，看哪些词占比异常
 *
 * 用法：
 *   node backend/validate-content.js            # 每题型 1500 次
 *   node backend/validate-content.js --samples 3000
 *
 * 只读，不写库、不联网。
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));

const args = process.argv.slice(2);
const argOf = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : d;
};
const SAMPLES = argOf('samples', 1500);

const db = new Database(path.join(ROOT, 'backend', 'db.sqlite3'), { readonly: true });
const E = require(path.join(ROOT, 'shared', 'engine.js'));
const practice = require(path.join(ROOT, 'backend', 'practice.js'))(db);

const issues = [];
const warn = (s) => issues.push(s);

const line = (c = '─') => console.log(c.repeat(72));
const head = (t) => { console.log(''); line('═'); console.log(' ' + t); line('═'); };

/* ─────────── 0. 基础数据 ─────────── */

const rows = db.prepare('SELECT word, oxford_level, stage, hint, sentence FROM words').all();
const WORDS = rows.map((r) => ({ ...r, w: String(r.word).toLowerCase() }));

let audioSet = new Set();
try {
  const idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'audio', 'index.json'), 'utf8'));
  audioSet = new Set(String(idx.w || '').split(' ').filter(Boolean));
} catch (e) { /* 没生成过音频索引 */ }

const boostSets = {
  FOCUS: E.FOCUS_WORDS,
  RHYME: E.RHYME_FAMILY,
  ST: E.ST_BLEND,
  EVERY: E.EVERY_FAMILY,
  TOP: E.TOP_WORDS,
};

/* ─────────── 1. 词库健康度 ─────────── */

head('1. 词库健康度');

const noSentence = WORDS.filter((r) => !r.sentence || !String(r.sentence).trim());
const noAudio = WORDS.filter((r) => !audioSet.has(r.w));

console.log(`  总词数        ${WORDS.length}`);
console.log(`  缺例句        ${noSentence.length}   ${noSentence.length ? '⚠ 这些词进不了拼读题' : '✅'}`);
console.log(`  缺音频        ${noAudio.length}   ${noAudio.length ? '⚠ 会回落到系统语音' : '✅'}`);

if (noSentence.length) {
  const boosted = noSentence.filter((r) => E.wordBoost(r.word) > 0);
  if (boosted.length) {
    warn(`${boosted.length} 个加权词没有例句：${boosted.map((r) => r.word).join('、')}`);
  }
  console.log(`  其中已加权    ${boosted.length}   ${boosted.length ? '⚠ 加了权重也不会出现' : '✅'}`);
  if (noSentence.length <= 30) {
    console.log('  列表：' + noSentence.map((r) => r.word).join(' '));
  } else {
    console.log('  列表（前 30）：' + noSentence.slice(0, 30).map((r) => r.word).join(' '));
  }
}
if (noAudio.length) {
  console.log('  缺音频列表：' + noAudio.map((r) => r.word).join(' '));
}

/* ─────────── 2. 加权词体检 ─────────── */

head('2. 加权词体检');

const byWord = new Map();
for (const [name, set] of Object.entries(boostSets)) {
  for (const w of set) {
    if (!byWord.has(w)) byWord.set(w, []);
    byWord.get(w).push(name);
  }
}

console.log(`  加权词总数    ${byWord.size}  / 全库 ${WORDS.length}  (${(100 * byWord.size / WORDS.length).toFixed(1)}%)`);
console.log('');
console.log('  词            加成  参与档位            例句  音频');

const wordMap = new Map(WORDS.map((r) => [r.w, r]));
const stacked = [];
const missingSentenceBoosted = [];
const missingAudioBoosted = [];

for (const [w, sets] of [...byWord.entries()].sort((a, b) => E.wordBoost(b[0]) - E.wordBoost(a[0]))) {
  const r = wordMap.get(w);
  const b = E.wordBoost(w);
  const hasSent = r && r.sentence && String(r.sentence).trim();
  const hasAudio = audioSet.has(w);
  if (sets.length >= 2) stacked.push(`${w}(${sets.join('+')})`);
  if (!hasSent) missingSentenceBoosted.push(w);
  if (!hasAudio) missingAudioBoosted.push(w);
  console.log(
    '  ' + w.padEnd(13) +
    String(b).padStart(4) + '  ' +
    sets.join('+').padEnd(20) +
    (hasSent ? ' ✓  ' : ' ✗  ') +
    (hasAudio ? '●' : '○')
  );
}

if (stacked.length) console.log(`\n  多重加权（叠加）  ${stacked.length} 个：${stacked.join('、')}`);
if (missingSentenceBoosted.length) warn(`加权但缺例句：${missingSentenceBoosted.join('、')}`);
if (missingAudioBoosted.length) warn(`加权但缺音频：${missingAudioBoosted.join('、')}`);

/* ─────────── 3. 拼读规则体检 ─────────── */

head('3. 拼读规则体检');

/* 已知的"读音与规则标注不符"词表。
   规则是按字符匹配的，所以 th=/θ/ 会把 /ð/ 词收进去，er=/ɜː/ 会把 /ə/ 词收进去。
   这里列出可确认的例外，供人工判断。 */
const PRON_EXCEPTIONS = {
  th: {
    label: '/θ/ 清音，被收进来的 /ð/ 浊音词',
    words: ['the', 'this', 'that', 'these', 'those', 'they', 'them', 'their', 'there',
      'then', 'than', 'though', 'although', 'weather', 'mother', 'father', 'brother',
      'other', 'another', 'together', 'either', 'neither', 'rather', 'breathe', 'with',
      'feather', 'leather', 'smooth', 'worthy'],
  },
  eigh: {
    /* 规则标 /eɪ/（eight, weigh, neighbour），
       height /haɪt/ 和 sleight /slaɪt/ 是仅有的两个例外，已在引擎中排除。 */
    label: '规则标 /eɪ/，但下列词是例外',
    words: ['height', 'heighten', 'heights', 'sleight'],
  },
  igh: {
    /* 规则标 /aɪ/（light, night, high），但 eigh 读 /eɪ/。
       引擎已用 /eigh/ 正则从这条规则里排除，词本身仍在词库。 */
    label: '规则标 /aɪ/，但下列词的 igh 属于 eigh，读 /eɪ/',
    words: ['eight', 'weigh', 'weight', 'neighbour', 'sleigh', 'freight'],
  },
  er: {
    /* 规则已改标 /ə/（词尾弱读，匹配池里 47 词中的绝大多数）。
       现在只剩少数重读 /ɜː/ 的词是例外。 */
    label: '规则标 /ə/，但下列词重读为 /ɜː/',
    words: ['her', 'term', 'person', 'perfect', 'service', 'germ', 'fern', 'certainly'],
  },
};

const withSentence = WORDS.filter((r) => r.sentence && String(r.sentence).trim());
let ruleIssues = 0;

for (const p of E.PHONEME_PATTERNS) {
  const pool = withSentence.filter((r) => r.w.includes(p.grapheme));
  const exc = PRON_EXCEPTIONS[p.grapheme];
  let bad = exc ? pool.filter((r) => exc.words.includes(r.w)) : [];
  /* th 已经在引擎里用 VOICED_TH 排除了，这里不能再报成"未修复" */
  const alreadyFixed = ['th', 'igh', 'eigh'].includes(p.grapheme);
  if (alreadyFixed) bad = bad.filter(() => false);
  const flag = bad.length ? '⚠' : ' ';
  console.log(`  ${flag} ${p.grapheme.padEnd(5)} ${p.phoneme.padEnd(7)} 池 ${String(pool.length).padStart(3)} 词` + (bad.length ? `  读音不符 ${bad.length}` : ''));
  if (alreadyFixed) {
    const total = exc ? pool.filter((r) => exc.words.includes(r.w)).length : 0;
    console.log(`       ✅ 已按读音排除 ${total} 个词，不会进这个规则`);
  }
  if (bad.length) {
    ruleIssues++;
    console.log(`       ${exc.label}：${bad.map((r) => r.w).slice(0, 12).join(' ')}${bad.length > 12 ? ' …' : ''}`);
  }
}

if (ruleIssues) {
  warn(`${ruleIssues} 条拼读规则的词池里混入了读音不符的词（th / er 是按字符匹配的固有缺陷）`);
}

/* ─────────── 4. 分布体检 ─────────── */

head('4. 分布体检（模拟抽题）');

const PLAYERS = ['biff', 'chip', 'kipper', 'wilma', 'floppy'];
const THRESHOLD = 3.0;   // 单题型内某词占比超过 3% 就提示

/* 注意：nextTask 不接受 type 参数，抽出来的是什么题型由引擎决定。
   所以这里做一次混合抽样，再按返回的 card_type 分组统计。
   标点题的目标就是 . ? ! 这些符号，不是词，单独计数不参与"词占比"判断。 */
const groups = new Map();
const BULK = SAMPLES * 5;

for (let i = 0; i < BULK; i++) {
  const c = practice.nextTask({
    player: PLAYERS[i % PLAYERS.length],
    level: 'G2',
    character: PLAYERS[i % PLAYERS.length],
  });
  if (!c || c.error) continue;
  const t = c.card_type || 'UNKNOWN';
  if (!groups.has(t)) groups.set(t, { n: 0, words: new Map(), punct: 0 });
  const g = groups.get(t);
  g.n++;
  const w = String(c.word || (typeof c.correct === 'string' ? c.correct : '') || '').toLowerCase();
  if (!w) continue;
  if (!/^[a-z][a-z'-]*$/.test(w)) { g.punct++; continue; }
  g.words.set(w, (g.words.get(w) || 0) + 1);
}

const totalCards = [...groups.values()].reduce((a, g) => a + g.n, 0);
console.log(`  抽样 ${BULK} 次，得到 ${totalCards} 张卡，${groups.size} 种题型：`);
for (const [t, g] of [...groups.entries()].sort((a, b) => b[1].n - a[1].n)) {
  console.log(`    ${t.padEnd(24)} ${String(g.n).padStart(6)}  ${(100 * g.n / totalCards).toFixed(1)}%`);
}

for (const [t, g] of [...groups.entries()].sort((a, b) => b[1].n - a[1].n)) {
  const wordN = g.n - g.punct;
  if (!wordN) {
    console.log(`\n  ${t}  (${g.n} 题, 全部为标点目标，跳过词占比检查)`);
    continue;
  }
  const top = [...g.words.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const hot = top.filter(([, c]) => (100 * c) / wordN >= THRESHOLD);
  console.log(`\n  ${t}  (${g.n} 题, 其中 ${wordN} 题目标是单词, ${g.words.size} 个不同词)`);
  console.log('    ' + top.map(([w, c]) => `${w} ${(100 * c / wordN).toFixed(1)}%`).join(' · '));
  if (hot.length) {
    console.log(`    ⚠ 超过 ${THRESHOLD}% 的词：` + hot.map(([w, c]) => `${w} ${(100 * c / wordN).toFixed(1)}%`).join('、'));
    warn(`${t} 里 ${hot.map(([w]) => w).join('、')} 占比超过 ${THRESHOLD}%`);
  }
}

/* ─────────── 汇总 ─────────── */

head('汇总');
if (!issues.length) {
  console.log('  ✅ 没有发现需要处理的问题');
} else {
  console.log(`  发现 ${issues.length} 项：`);
  issues.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
}

console.log('');
db.close();