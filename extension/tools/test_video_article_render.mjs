// Requires devDependency jsdom (npm ci)
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { formatAnswer } from '../lib/markdown.js';
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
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
  assert(!msg.text.includes('v2a_aaaa'));
  const banner = root.querySelector('.pl-shot-undo');
  assert(banner && banner.textContent.includes('已移除配图'));
  assert.equal(root.querySelector('figure.pl-shot-card'), null);
  banner.querySelector('.pl-shot-undo-btn').click();
  assert.equal(msg.text, beforeDelete);
  await new Promise((r) => setTimeout(r, 10));
  assert(root.querySelector('figure.pl-shot-card'), 'figure restored after undo');

  // detached placeholder is not hydrated
  const root2 = render('![图一](asset:v2a_aaaa "00:10")');
  const pending = hydrateArticleShots(root2, { pool, getAssetImpl: async () => assets.v2a_aaaa });
  root2.querySelector('button.pl-shot').remove();
  await pending;
  assert.equal(root2.querySelector('figure'), null);
}

dom.window.close();
console.log('PASS video article render: safe placeholders, XSS, LRU pool, hydration, micro-edit and markdown helpers');
