// Requires devDependency jsdom (npm ci)
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { formatAnswer } from '../lib/markdown.js';
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<main id="msgs"></main>', { url: 'https://pagelens.local/sidepanel/index.html', runScripts: 'outside-only' });
for (const file of ['marked.min.js', 'purify.min.js']) {
  dom.window.eval(readFileSync(new URL('../vendor/' + file, import.meta.url), 'utf8'));
}
for (const name of ['document', 'NodeFilter', 'marked', 'DOMPurify']) globalThis[name] = dom.window[name];
const {
  createObjectUrlPool,
  hydrateArticleShots,
  removeAssetFromMarkdown,
  updateAssetTimestampInMarkdown,
  revokeAllArticleObjectUrls,
  invalidateArticleAssetUrl,
} = await import('../sidepanel/video-article-cards.js');

const render = (md) => {
  const root = document.createElement('div');
  root.innerHTML = formatAnswer(md);
  return root;
};

// 1. asset placeholder
{
  const root = render('![架构图](asset:v2a_abc123 "01:23")');
  const btn = root.querySelector('button.pl-shot');
  assert(btn, 'placeholder button rendered');
  assert.equal(btn.dataset.asset, 'v2a_abc123');
  assert.equal(btn.dataset.t, '01:23');
  assert.equal(btn.dataset.caption, '架构图');
  assert.equal(btn.getAttribute('type'), 'button');
  assert.equal(root.querySelectorAll('img').length, 0);
  // invalid timestamp title is dropped; special chars survive without double-escaping
  const bad = render('![a & b](asset:v2a_abc123 "not a time")').querySelector('button.pl-shot');
  assert.equal(bad.dataset.t, undefined);
  assert.equal(bad.dataset.caption, 'a & b');
}

// 2. XSS
{
  const payloads = [
    '![x](javascript:alert(1))',
    '![x](data:image/svg+xml,<svg onload=alert(1)>)',
    '![x](blob:https://evil/1)',
    '![x" onclick="alert(1)](asset:bad\'id)',
    '![x](asset:ab)',
    '![x" onerror="alert(1)](asset:v2a_abc123 "01:23\\" onclick=\\"x")',
    '![](asset:v2a_abc123 "01:23")![<img src=x onerror=alert(1)>](asset:v2a_abc123)',
  ];
  for (const md of payloads) {
    const root = render(md);
    const html = root.innerHTML;
    assert.equal(root.querySelectorAll('script').length, 0, md);
    for (const img of root.querySelectorAll('img')) {
      assert(!/^(javascript|data|blob|asset):/i.test(img.getAttribute('src') || ''), md);
    }
    for (const node of root.querySelectorAll('*')) {
      for (const attr of node.attributes) assert(!/^on/i.test(attr.name), `${md} -> ${attr.name}`);
    }
    assert(!/href="(javascript|data|blob)/i.test(html), md);
    assert(!/src="(javascript|data|blob|asset)/i.test(html), md);
  }
  assert.equal(render('![x](javascript:alert(1))').textContent.trim(), 'x');
  assert.equal(render('![x](blob:https://evil/1)').querySelectorAll('img').length, 0);
  assert.equal(render("![x](asset:bad'id)").querySelectorAll('button.pl-shot').length, 0);
  // plain http image keeps safe default behaviour
  const ok = render('![pic](https://example.com/a.png)').querySelector('img');
  assert.equal(ok.getAttribute('src'), 'https://example.com/a.png');
}

// 3. pool
{
  const created = [];
  const revoked = [];
  const pool = createObjectUrlPool({
    maxSize: 2,
    createUrl: (blob) => {
      const url = `blob:test/${created.length}`;
      created.push({ blob, url });
      return url;
    },
    revokeUrl: (url) => revoked.push(url),
  });
  const u1 = pool.acquire('a:1', 'A');
  pool.acquire('b:1', 'B');
  assert.equal(pool.acquire('a:1', 'A'), u1, 'same key reuses url');
  pool.acquire('c:1', 'C');
  assert.deepEqual(revoked, ['blob:test/1'], 'least recently used (b) evicted');
  assert.equal(pool.size(), 2);
  const u2 = pool.acquire('a:2', 'A2');
  assert.notEqual(u2, u1);
  assert(revoked.includes(u1) || pool.size() === 2);
  pool.invalidatePrefix('a');
  assert(revoked.includes(u2), 'invalidate revokes new asset urls');
  const before = revoked.length;
  pool.revokeAll();
  assert.equal(pool.size(), 0);
  assert.equal(revoked.length, before + 1);
  // singleton helpers are safe without a pool
  revokeAllArticleObjectUrls();
  invalidateArticleAssetUrl('x');
}

// 4. markdown mutation helpers
{
  const md = '# T\n\n段落一\n\n![图一](asset:v2a_aaaa "00:10")\n\n段落二\n\n![图二](asset:v2a_bbbb "00:20")\n\n结尾';
  assert.equal(
    removeAssetFromMarkdown(md, 'v2a_aaaa'),
    '# T\n\n段落一\n\n段落二\n\n![图二](asset:v2a_bbbb "00:20")\n\n结尾',
  );
  assert(!removeAssetFromMarkdown(md, 'v2a_bbbb').includes('asset:v2a_bbbb'));
  assert(!/\n{3,}/.test(removeAssetFromMarkdown(md, 'v2a_aaaa')));
  assert.equal(removeAssetFromMarkdown(md, 'v2a_none'), md);
  assert.equal(removeAssetFromMarkdown('![x](asset:v2a_aaaa "00:10")', 'v2a_aaaa'), '');
  assert.equal(
    updateAssetTimestampInMarkdown(md, 'v2a_aaaa', 71),
    md.replace('"00:10"', '"01:11"'),
  );
  assert.equal(updateAssetTimestampInMarkdown(md, 'v2a_bbbb', 3725).includes('"1:02:05"'), true);
}

// 5. hydrate
{
  const msg = { text: '![图一](asset:v2a_aaaa "00:10")\n\n![丢失](asset:v2a_gone "00:30")\n\n尾' };
  const root = render(msg.text);
  document.body.appendChild(root);
  const urls = [];
  const revoked = [];
  const pool = createObjectUrlPool({
    createUrl: () => { const u = `blob:t/${urls.length}`; urls.push(u); return u; },
    revokeUrl: (u) => revoked.push(u),
  });
  const assets = { v2a_aaaa: { id: 'v2a_aaaa', blob: new dom.window.Blob(['x']), tSec: 10, updatedAt: 1 } };
  const calls = [];
  let mutated = 0;
  await hydrateArticleShots(root, {
    msg,
    pool,
    getAssetImpl: async (id) => assets[id] || null,
    onSeekTimestamp: (s) => calls.push(['seek', s]),
    onNudgeAsset: async (id, d) => {
      calls.push(['nudge', id, d]);
      assets[id] = { ...assets[id], blob: new dom.window.Blob(['y']), tSec: 11, updatedAt: 2 };
      return { ok: true, asset: assets[id], tSec: 11 };
    },
    onCaptureCurrentFrame: async (id) => { calls.push(['cur', id]); return { ok: false, error: 'capture-failed' }; },
    onMutateMessage: () => { mutated += 1; },
  });
  assert.equal(root.querySelectorAll('button.pl-shot').length, 0);
  const fig = root.querySelector('figure.pl-shot-card');
  assert(fig, 'figure rendered');
  assert.equal(fig.dataset.asset, 'v2a_aaaa');
  const img = fig.querySelector('img.pl-shot-img');
  assert.equal(img.getAttribute('src'), 'blob:t/0');
  assert.equal(img.getAttribute('loading'), 'lazy');
  assert.deepEqual([...fig.querySelectorAll('.pl-shot-act')].map((b) => b.textContent), ['−1s', '+1s', '当前画面', '删除']);
  const ts = fig.querySelector('figcaption .pl-shot-ts');
  assert.equal(ts.dataset.t, '00:10');
  ts.click();
  assert.deepEqual(calls.pop(), ['seek', 10]);
  const missing = root.querySelector('.pl-shot-missing');
  assert(missing && missing.querySelector('.pl-shot-ts')?.dataset.t === '00:30');
  assert.equal(root.querySelectorAll('img').length, 1, 'no broken img for missing asset');

  // lightbox
  img.click();
  assert(fig.querySelector('dialog.pl-shot-lightbox img'), 'lightbox opens');
  fig.querySelector('.pl-shot-lightbox-close').click();
  assert.equal(fig.querySelector('dialog'), null);

  // nudge refreshes image, timestamp and markdown
  fig.querySelectorAll('.pl-shot-act')[1].click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.at(-1), ['nudge', 'v2a_aaaa', 1]);
  assert.equal(img.getAttribute('src'), 'blob:t/1');
  assert(revoked.includes('blob:t/0'), 'old url revoked on replace');
  assert.equal(fig.querySelector('.pl-shot-ts').dataset.t, '00:11');
  assert(msg.text.includes('![图一](asset:v2a_aaaa "00:11")'));
  assert.equal(mutated, 1);

  // current-frame failure shows inline error
  fig.querySelectorAll('.pl-shot-act')[2].click();
  await new Promise((r) => setTimeout(r, 10));
  assert(fig.querySelector('.pl-shot-status.is-error'));

  // delete + undo
  const beforeDelete = msg.text;
  fig.querySelectorAll('.pl-shot-act')[3].click();
  await new Promise((r) => setTimeout(r, 30));
  assert(!msg.text.includes('v2a_aaaa'));
  const banner = root.querySelector('.pl-shot-undo');
  assert(banner && banner.textContent.includes('已移除配图'));
  assert.equal(root.querySelector('figure.pl-shot-card'), null);
  banner.querySelector('.pl-shot-undo-btn').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(msg.text, beforeDelete);
  assert(root.querySelector('figure.pl-shot-card'), 'figure restored after undo');

  // detached placeholder is not hydrated
  const root2 = render('![图一](asset:v2a_aaaa "00:10")');
  const pending = hydrateArticleShots(root2, { pool, getAssetImpl: async () => assets.v2a_aaaa });
  root2.querySelector('button.pl-shot').remove();
  await pending;
  assert.equal(root2.querySelector('figure'), null);
}

// 6. unwrap <p><figure>, footer toolbar, visual class, missing retry/delete, positional undo
{
  const wrapped = document.createElement('div');
  const p = document.createElement('p');
  p.append(document.createTextNode('见图'));
  const ph = document.createElement('button');
  ph.className = 'pl-shot';
  ph.type = 'button';
  ph.dataset.asset = 'v2a_wrap';
  ph.dataset.caption = '嵌套';
  ph.dataset.t = '00:04';
  p.append(ph, document.createTextNode('之后'));
  wrapped.appendChild(p);
  const pool = createObjectUrlPool({
    createUrl: () => 'blob:t/wrap',
    revokeUrl: () => {},
  });
  await hydrateArticleShots(wrapped, {
    msg: { text: '![嵌套](asset:v2a_wrap "00:04")' },
    pool,
    getAssetImpl: async () => ({ blob: new dom.window.Blob(['w']), tSec: 4, updatedAt: 1, visualClass: 'diagram' }),
  });
  const wrappedFig = wrapped.querySelector('figure.pl-shot-card');
  assert(wrappedFig, 'wrapped figure rendered');
  assert.notEqual(wrappedFig.parentElement.tagName, 'P', 'figure is not left inside p');
  assert([...wrapped.querySelectorAll('p')].some((node) => node.textContent.includes('见图')));
  assert([...wrapped.querySelectorAll('p')].some((node) => node.textContent.includes('之后')));
  assert.equal(wrappedFig.querySelector('.pl-shot-media .pl-shot-toolbar'), null);
  assert(wrappedFig.querySelector('figcaption .pl-shot-toolbar'));
  assert.equal(wrappedFig.querySelector('.pl-shot-badge')?.textContent, '图解');

  const msg = { text: '甲\n\n![过期](asset:v2a_gone "00:30")\n\n乙\n\n![图二](asset:v2a_bbbb "00:20")\n\n结尾' };
  const root = render(msg.text);
  document.body.appendChild(root);
  assert.equal(root.querySelector('button.pl-shot').parentElement.tagName, 'P');
  const assets = {
    v2a_bbbb: { id: 'v2a_bbbb', blob: new dom.window.Blob(['b']), tSec: 20, updatedAt: 1, visualClass: 'code' },
  };
  await hydrateArticleShots(root, {
    msg,
    pool,
    getAssetImpl: async (id) => assets[id] || null,
  });
  const codeFig = root.querySelector('figure[data-asset="v2a_bbbb"]');
  assert.equal(codeFig.querySelector('.pl-shot-badge')?.textContent, '代码');
  assert.equal(codeFig.querySelector('.pl-shot-media .pl-shot-toolbar'), null);
  assert(codeFig.querySelector('.pl-shot-toolbar'));
  assert.notEqual(codeFig.parentElement.tagName, 'P');
  const missing = root.querySelector('.pl-shot-missing');
  assert(missing);
  assert.notEqual(missing.parentElement.tagName, 'P');
  const missingLabels = [...missing.querySelectorAll('button')].map((b) => b.textContent);
  assert(missingLabels.includes('重试') && missingLabels.includes('删除'));
  missing.querySelector('.pl-shot-missing-delete').click();
  await new Promise((r) => setTimeout(r, 30));
  assert(!msg.text.includes('v2a_gone'));
  msg.text = msg.text.replace('"00:20"', '"00:25"');
  root.querySelector('.pl-shot-undo-btn').click();
  await new Promise((r) => setTimeout(r, 30));
  const atGone = msg.text.indexOf('v2a_gone');
  const atYi = msg.text.indexOf('乙');
  const atB = msg.text.indexOf('v2a_bbbb');
  assert(atGone >= 0 && atGone < atYi && atYi < atB, msg.text);
  assert(msg.text.includes('"00:25"'));
  assets.v2a_gone = { id: 'v2a_gone', blob: new dom.window.Blob(['g']), tSec: 30, updatedAt: 2, visualClass: 'chart' };
  const again = root.querySelector('.pl-shot-missing');
  assert(again, 'undo restores a missing card when the blob is still absent');
  again.querySelector('.pl-shot-missing-retry').click();
  await new Promise((r) => setTimeout(r, 30));
  const retried = root.querySelector('figure[data-asset="v2a_gone"]');
  assert(retried, 'retry hydrates after the asset becomes readable');
  assert.equal(retried.querySelector('.pl-shot-badge')?.textContent, '图表');
  assert.equal(retried.querySelector('.pl-shot-media .pl-shot-toolbar'), null);
}

// 6b. undo restores a blob that reconcile deleted on save
{
  const blob = new dom.window.Blob(['kept']);
  const store = {
    v2a_keep: { id: 'v2a_keep', blob, tSec: 5, updatedAt: 1 },
  };
  const msg = { text: '![画面](asset:v2a_keep "00:05")' };
  const root = render(msg.text);
  document.body.appendChild(root);
  const pool = createObjectUrlPool({
    createUrl: () => 'blob:t/restore',
    revokeUrl: () => {},
  });
  const restored = [];
  await hydrateArticleShots(root, {
    msg,
    pool,
    getAssetImpl: async (id) => store[id] || null,
    onMutateMessage: () => {
      if (!msg.text.includes('v2a_keep')) delete store.v2a_keep;
    },
    onRestoreAsset: async (record) => {
      restored.push(record);
      store[record.id] = record;
    },
  });
  root.querySelector('.pl-shot-act.is-danger').click();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(store.v2a_keep, undefined);
  assert(!msg.text.includes('v2a_keep'));
  root.querySelector('.pl-shot-undo-btn').click();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, 'v2a_keep');
  assert.equal(restored[0].blob, blob);
  const fig = root.querySelector('figure[data-asset="v2a_keep"]');
  assert(fig?.querySelector('img'), 'undo rehydrates the restored blob');
  assert.equal(root.querySelector('.pl-shot-missing'), null);
}

// 7. live stage, warnings, reopened tab, rich clipboard
{
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = globalThis.CSS || { escape: (s) => String(s) };
  globalThis.chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: { getURL: (p) => p },
    tabs: {
      async get(id) {
        if (id === 42) throw new Error('No tab with id');
        return { id, url: 'https://example.com/other' };
      },
      async query() {
        return [{ id: 7, url: 'https://www.youtube.com/watch?v=abcdefghijk' }];
      },
    },
  };
  const { describeLive, guardArticleTab, fillBotBody, buildVideoArticleClipboard } = await import('../sidepanel/messages.js');
  const planning = describeLive({
    text: '正在获取字幕并规划图文…',
    streaming: true,
    articleMeta: { liveStage: { stage: 'plan', label: '规划结构', detail: '整理章节', progress: 0.25 } },
  }, 1_700_000_000_000);
  assert.equal(planning.phase, '规划结构');
  assert(!String(planning.phase).includes('正在写'));
  assert(!String(planning.pace).includes('正在写'));
  const capture = describeLive({
    text: '正在获取字幕并规划图文…',
    streaming: true,
    articleMeta: { liveStage: { stage: 'capture', label: '提取关键画面', detail: '2/6', progress: 0.5 } },
  });
  assert.equal(capture.phase, '提取关键画面');
  assert.equal(describeLive({ text: '你好世界', streaming: true }).phase, '正在写');

  const streamingBody = document.createElement('div');
  fillBotBody(streamingBody, '![图一](asset:v2a_aaaa "00:10")', {
    msg: {
      streaming: true,
      text: '![图一](asset:v2a_aaaa "00:10")',
      articleMeta: { liveStage: { stage: 'capture', label: '提取关键画面' }, warnings: ['流式阶段不展示'] },
    },
  });
  assert(streamingBody.querySelector('button.pl-shot.pl-shot-pending'));
  assert.equal(streamingBody.querySelector('.pl-article-warnings'), null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(streamingBody.querySelector('figure, .pl-shot-missing'), null);

  const delta = document.createElement('div');
  fillBotBody(delta, '![图一](asset:v2a_aaaa "00:10")');
  await new Promise((r) => setTimeout(r, 20));
  assert(delta.querySelector('button.pl-shot'));
  assert.equal(delta.querySelector('figure, .pl-shot-missing'), null);

  const warned = document.createElement('div');
  fillBotBody(warned, '# 标题\n\n正文', {
    msg: {
      text: '# 标题\n\n正文',
      articleMeta: {
        warnings: [
          { code: 'DRM_PROTECTED', message: '该视频受版权保护（DRM），已生成纯文字介绍文档' },
          '视觉筛选未完成，剩余画面沿用本地筛选结果',
        ],
      },
    },
  });
  const banner = warned.querySelector('.pl-article-warnings');
  assert(banner && warned.firstElementChild === banner);
  assert(banner.textContent.includes('DRM'));
  assert(banner.textContent.includes('视觉筛选未完成'));

  const closed = {
    articleMeta: {
      tabId: 42,
      url: 'https://www.youtube.com/watch?v=abcdefghijk',
      videoKey: 'yt:abcdefghijk',
    },
  };
  const recovered = await guardArticleTab(closed);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.tabId, 7);
  assert.equal(closed.articleMeta.tabId, 7);
  const stillClosed = {
    articleMeta: { tabId: 42, url: 'https://www.youtube.com/watch?v=zzzzzzzzzzz', videoKey: 'yt:zzzzzzzzzzz' },
  };
  const missed = await guardArticleTab(stillClosed);
  assert.equal(missed.ok, false);
  assert.equal(stillClosed.articleMeta.tabId, 42);

  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const blob = new dom.window.Blob([png], { type: 'image/png' });
  const copied = await buildVideoArticleClipboard({
    articleMeta: { title: '介绍' },
    text: '前文\n\n![架构图](asset:v2a_shot1 "01:02")\n\n后文\n\n![缺失](asset:v2a_miss "02:03")',
  }, {
    getAsset: async (id) => (id === 'v2a_shot1' ? { blob } : null),
  });
  assert(!copied.text.includes('asset:v2a_'));
  assert(copied.text.includes('架构图'));
  assert(copied.html.includes('<img'));
  assert(copied.html.includes('data:image/png;base64,'));
  assert(copied.html.includes('缺失'));
  assert(!copied.html.includes('asset:v2a_miss'));
  assert(!copied.html.includes('asset:v2a_shot1'));

  const css = readFileSync(new URL('../sidepanel/video-article.css', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../sidepanel/styles.css', import.meta.url), 'utf8');
  for (const token of ['--code-bg', '--subtle-bg', '--warning-bg', '--warning-border', '--warning-text', '--success-bg', '--success-text']) {
    assert(styles.includes(token), token);
  }
  assert(styles.includes('html[data-theme="cyber"]'));
  assert(styles.includes('html[data-theme="terminal"]'));
  assert(/\.msg\.bot \.msg-actions\s*\{[^}]*flex-wrap:\s*wrap/.test(styles));
  assert(styles.includes('.btn-export-video-article') || css.includes('.btn-export-video-article'));
  assert(/\.pl-shot-toolbar\s*\{[^}]*position:\s*static/.test(css));
  assert(!/\.pl-shot-toolbar\s*\{[^}]*position:\s*absolute/.test(css));
  assert(css.includes('min-height: 24px'));
  assert(css.includes('.pl-article-warnings'));
  assert(css.includes('.pl-shot-badge'));

  // Regression: clicking Undo while delete's async save/reconcile is still in-flight must wait and restore the blob.
  const store = new Map([
    ['v2a_race1', { id: 'v2a_race1', blob: new dom.window.Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' }), mime: 'image/webp', tSec: 12 }],
  ]);
  const racePool = createObjectUrlPool({ createUrl: () => 'blob:race/0', revokeUrl: () => {} });
  let releaseDeleteSave = null;
  let saveCalls = 0;
  let restoreCalls = 0;
  const raceMsg = { text: '开头\n\n![竞态图](asset:v2a_race1 "00:12")\n\n结尾' };
  const raceHost = render(raceMsg.text);
  await hydrateArticleShots(raceHost, {
    msg: raceMsg,
    pool: racePool,
    getAssetImpl: async (id) => store.get(id) || null,
    onMutateMessage: () => {
      saveCalls += 1;
      if (saveCalls === 1) {
        return new Promise((resolve) => {
          releaseDeleteSave = () => {
            store.delete('v2a_race1');
            resolve();
          };
        });
      }
      return Promise.resolve();
    },
    onRestoreAsset: async (record) => {
      restoreCalls += 1;
      store.set(record.id, record);
    },
  });
  const delBtn = [...raceHost.querySelectorAll('.pl-shot-act')].find((b) => b.textContent === '删除');
  assert(delBtn, 'delete button present');
  delBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  const undoBtn = raceHost.querySelector('.pl-shot-undo-btn');
  assert(undoBtn, 'undo button present while save #1 is in flight');
  undoBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert(typeof releaseDeleteSave === 'function');
  releaseDeleteSave();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(restoreCalls, 1, 'undo waits for delete save then restores asset');
  assert(store.has('v2a_race1'), 'restored asset survives earlier delete reconciliation');
  assert(raceHost.querySelector('figure.pl-shot-card img.pl-shot-img'), 'hydrated image restored instead of missing card');
  assert.equal(raceHost.querySelector('.pl-shot-missing'), null);
}

dom.window.close();
console.log('PASS video article render: safe placeholders, XSS, LRU pool, hydration, micro-edit and markdown helpers');
