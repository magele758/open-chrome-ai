import assert from 'node:assert/strict';
import { summarizeTranscript, splitTranscript, SUMMARY_INPUT_TOKENS } from '../lib/summarize-transcript.js';
import { streamChat, estimateTokens } from '../lib/openai.js';
let active = 0, peak = 0, calls = 0;
const deltas = [];
const text = ['BEGIN', 'MIDDLE', 'END'].map(s => s + '文'.repeat(100000)).join('\n');
const result = await summarizeTranscript({ text, model: {}, onDelta: d => deltas.push(d),
  complete: async (_model, { messages }) => {
    const index = calls++;
    active++; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, index === 0 ? 25 : 1));
    active--;
    const body = messages.at(-1).content;
    return [...body.matchAll(/BEGIN|MIDDLE|END/g)].map(m => m[0]).join(' ');
  },
  stream: async (_model, { messages }, onDelta) => {
    assert.equal(active, 0, 'final synthesis waits for all reading');
    const prompt = messages.at(-1).content;
    assert(prompt.indexOf('BEGIN') < prompt.indexOf('MIDDLE') && prompt.indexOf('MIDDLE') < prompt.indexOf('END'), 'out-of-order responses preserve source order and the ending');
    assert.match(prompt, /主体按主题/);
    assert.match(prompt, /论据或实例/);
    assert.match(prompt, /时间轴仅作为文末/);
    assert.match(prompt, /没有时间戳就省略/);
    onDelta('主题总结'); onDelta('与论据');
    return '主题总结与论据';
  },
});
assert.equal(peak, 2);
assert.equal(result, deltas.join(''));
let shortCalls = 0;
await summarizeTranscript({ text: '完整的短视频文稿', model: {}, complete: async () => { shortCalls++; return '总结'; } });
assert.equal(shortCalls, 1, 'short transcripts use a single model request');

const chineseTranscript = [
  '[0:00] 今天带大家看一看社区里的共享菜园。小区楼下原来有一块闲置的空地，每逢下雨就积水，居民经过时都得绕路。我们先把后来发生的变化讲清楚。',
  '[0:32] 最先提议的是住在一楼的赵阿姨。她以前在阳台种薄荷，看到孩子们总问菜叶长什么样，就想把种植搬到楼下，让大家都能看见从播种到收获的过程。',
  '[1:04] 物业带着几位居民量了场地，发现下午只有靠墙的一半能晒到太阳。大家决定把怕晒的叶菜放在另一边，留出中间的小路，推婴儿车的人也能通过。',
  '[1:39] 第一批木箱装好之后，大家才发现直接填满新土会超出预算。志愿者联系了附近的园艺店，先在底部铺树枝和落叶，再把混好的土放到上面。',
  '[2:11] 每个箱子旁边挂一块牌子，写上播种日期和负责浇水的人。这样住户临时出门时，接班的人只要看牌子就知道什么时候浇过水，避免一天浇好几次。',
  '[2:46] 第一个月的问题是蚜虫。有人建议喷药，负责讲解的老师先带着孩子观察叶背，再用剪刀去掉受害最重的叶片。过几天就能看见新叶慢慢长出来。',
  '[3:19] 暑假有两场暴雨，原来那条小路又淹了。居民没有加高所有木箱，而是挖了一个浅沟，把水引到低洼处的花坛。下一场雨过后，他们再去看水流到了哪里。',
  '[3:54] 到了第一次收菜的周末，三十多位邻居来帮忙。大家把菜按品种称重，留一点供现场比较，其余分给平时参加维护的住户和附近独居的老人。',
  '[4:28] 我们原以为只要把菜种出来就容易维持，实际最难安排的是平日早上的轮值。有住户工作时间很固定，也有人每周都会换班，同一份排班表很快就不够用了。',
  '[5:06] 后来他们把排班改成一周一次认领，每个人只承诺自己确定有空的那个时段。当天没领到志愿者的地块，由住在最近的两户商量着处理。',
  '[5:43] 秋天我们请志愿者把花费重新算了一遍。木箱占了第一年的大头，水费和补苗的支出相对稳定。把这两项分开记录，第二年讨论经费时就容易一些。',
  '[6:20] 有人问这样的菜园能不能提供一家人的蔬菜。按大家实际称出来的重量，偶尔做一顿饭没问题，长期供应几乎不可能，尤其换季时常常连续几周没有收成。',
  '[6:58] 对四五岁孩子来说，最有意思的是比较种子。老师准备了扁豆和萝卜，让他们各画一张发芽记录。一个星期以后，两张画看起来已经很不一样。',
  '[7:36] 有些住户不愿意分一块箱子自己种，但乐意偶尔帮忙搬土或者修工具。现在工具柜贴着归还时间，谁从柜里拿走剪刀，邻居一看就能找到人。',
  '[8:16] 冬天叶菜变少后，维修组趁空箱换掉了开裂的边板。相同尺寸的旧木板还能继续用在小路两侧，弄清楚剩余材料的尺寸以后，他们才决定要买多少。',
  '[8:55] 到年底，有人建议在另一栋楼下照着做一块。我们一起看了日照和打水的距离，那边早晨很亮，下午却没阳光，现有品种和浇水时间都需要重新选。',
  '[9:35] 社区最后同意先试两个箱子，等到春天再讨论是否扩大。如果周末来的人多，也要看工作日能不能找到人照料，几次热闹的活动无法回答这个问题。',
  '[10:12] 回过头看，孩子们对种子更熟了，原先不认识的邻居也有了聊天的机会。至于场地利用率和长期成本，还要再过几个季节，才能判断效果稳不稳定。',
  '[10:51] 想借鉴的社区可以先约一次实地观察，记录几点有光、雨水往哪里走，再找几位愿意轮值的人谈谈每周能投入多少时间。把这些问题问完，再考虑怎么买材料。',
  '[11:30] 资料的最后一页有简单的场地记录表，需要的话可以照着填。',
  '[11:35] 今天就聊到这里，咱们下次再见。',
].join('\n');

function requestMaterial(messages) {
  const match = messages.at(-1).content.match(/<material>\n([\s\S]*)\n<\/material>$/);
  assert(match, 'the summary request contains source material');
  return match[1];
}

let chineseFullCalls = 0;
await summarizeTranscript({
  text: chineseTranscript,
  model: {},
  complete: async (_model, { messages }) => {
    chineseFullCalls++;
    const material = requestMaterial(messages);
    assert.equal(material, chineseTranscript, 'the single request preserves every Chinese transcript line');
    assert.match(material, /\n\[11:35\] 今天就聊到这里，咱们下次再见。$/);
    return '社区共享菜园的经验总结';
  },
});
assert.equal(chineseFullCalls, 1, 'the timestamped Chinese transcript fits in a single request');

const chineseChunks = [];
const timestamps = /\[\d+:\d{2}\]/g;
let chineseSynthesisCalls = 0;
await summarizeTranscript({
  text: chineseTranscript,
  model: { summaryInputTokens: 1000 },
  onDelta: () => {},
  complete: async (_model, { messages }) => {
    const material = requestMaterial(messages);
    chineseChunks.push(material);
    return `时间位置 ${(material.match(timestamps) ?? []).join(' ')}`;
  },
  stream: async (_model, { messages }) => {
    chineseSynthesisCalls++;
    const material = requestMaterial(messages);
    assert.deepEqual(material.match(timestamps), chineseTranscript.match(timestamps), 'synthesis preserves timestamp order from [0:00] to [11:35]');
    return '社区共享菜园的分段总结';
  },
});
assert(chineseChunks.length > 1, 'the reduced input budget causes chunked reading');
assert.equal(chineseChunks.join(''), chineseTranscript, 'chunked reading preserves the complete Chinese source in order');
assert.equal(chineseSynthesisCalls, 1);
console.log('PASS timestamped Chinese transcript: complete single request and ordered chunk synthesis through [11:35]');

const abort = new AbortController();
abort.abort();
await assert.rejects(summarizeTranscript({ text, model: {}, signal: abort.signal, complete: async () => { throw Error('must not call'); } }), { name: 'AbortError' });

// Providers can reply with JSON even when streaming was requested.
globalThis.fetch = async (_url, options) => {
  const body = JSON.parse(options.body);
  assert.equal(body.stream, true); assert.equal(body.max_tokens, 16384);
  return Response.json({ choices: [{ message: { content: '完整总结' } }] });
};
const shown = [];
assert.equal(await streamChat({ baseUrl: 'https://model.test', model: 'm' }, { messages: [], maxTokens: 16384 }, d => shown.push(d)), '完整总结');
assert.deepEqual(shown, ['完整总结']);
console.log('PASS content summary: thematic format, bounded overlap, full coverage, streaming, cancellation and JSON fallback');

// The old 2/6 case now fits in a single request, with beginning and ending intact.
for (const body of ['文'.repeat(60000), 'x'.repeat(200000), 'x'.repeat(760000)]) {
  let requests = 0;
  const progress = [];
  await summarizeTranscript({ text: body, model: {}, onProgress: s => progress.push(s), complete: async (_m, { messages }) => {
    requests++;
    assert(messages.at(-1).content.includes(body), 'the complete source goes to the model');
    return '内容总结';
  } });
  assert.equal(requests, 1);
  assert(progress.every(s => !/\d+\/\d+/.test(s)), 'no misleading segmented-reading status');
}
assert.equal(estimateTokens('x'.repeat(760000)), SUMMARY_INPUT_TOKENS);
for (const body of ['x'.repeat(760001), '文'.repeat(170000), '😀'.repeat(400000)]) {
  const chunks = splitTranscript(body);
  assert(chunks.length > 1);
  assert.equal(chunks.join(''), body);
  assert(chunks.every(chunk => estimateTokens(chunk) <= SUMMARY_INPUT_TOKENS));
  assert(chunks.every(chunk => !/[\uD800-\uDBFF]$/.test(chunk)));
}
console.log('PASS enlarged context: 200k estimated token boundary, Chinese/English, intact Unicode and one-request summaries');

const { defaultSettings, normalizeSettings, saveSettings, loadSettings } = await import('../lib/storage.js');
assert.equal(defaultSettings().text.summaryInputTokens, 200000);
assert.equal(normalizeSettings({ text: { model: 'existing' } }).text.summaryInputTokens, 200000);
for (const invalid of [null, 0, -1, 'bad', Infinity]) assert.equal(normalizeSettings({ text: { summaryInputTokens: invalid } }).text.summaryInputTokens, 200000);
let saved;
globalThis.chrome = { storage: { local: { set: async value => { saved = value; }, get: async () => saved } } };
await saveSettings({ text: { summaryInputTokens: 8000 } });
const settings = await loadSettings();
assert.equal(settings.text.summaryInputTokens, 8000);
let customCalls = 0;
await summarizeTranscript({ text: '文'.repeat(9000), model: settings.text, complete: async () => { customCalls++; return '简明笔记'; } });
assert.equal(customCalls, 3, 'saved custom budget controls chunking and final synthesis');
console.log('PASS configurable summary budget: migration, normalization, persistence and execution');
