import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    return next(/^\.\/(parser|x|instagram|youtube)$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  }
});
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const worker = (await import('../src/index.ts')).default;

const ID = '7675708755559959821';
const TOKEN = 'abc+DEF/123==';
const MEDIA = 'https://v16-webapp-prime.tiktok.com/video/a.mp4';
const env = { FILE_SIGNING_KEY: 'test-only', PUBLIC_API_FALLBACK: '' };
const page = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: { id: ID, desc: 'd', author: { uniqueId: 'u', nickname: 'n' }, video: { playAddr: MEDIA } } } } } })}</script>`;

// needed=trueのCDNは、一時Cookieが無ければ本物と同じく403を返す。
async function run(fn, { token = TOKEN, redirect = '' } = {}) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  const log = console.log;
  console.log = () => {};
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const cookie = init?.headers?.Cookie ?? '';
    if (url.hostname === 'www.tiktok.com') {
      const headers = new Headers();
      if (url.pathname.startsWith('/@')) {
        headers.append('Set-Cookie', `tt_chain_token=${token}; Path=/; Secure`);
        headers.append('Set-Cookie', 'ttwid=other; Path=/');
        return new Response(page, { headers });
      }
      return new Response('', { headers });
    }
    if (url.hostname.endsWith('tiktokv.com')) return new Response('', { status: 403 });
    calls.push({ host: url.hostname, cookie });
    if (redirect && url.href === MEDIA) return new Response(null, { status: 302, headers: { Location: redirect } });
    const ok = redirect || cookie === `tt_chain_token=${TOKEN}`;
    return new Response(ok ? 'movie' : '', { status: ok ? 206 : 403, headers: { 'Content-Type': 'video/mp4' } });
  };
  try { return await fn(calls); } finally { globalThis.fetch = originalFetch; console.log = log; }
}
// 回数制限(IPごと1分10回)に試験どうしで当たらないよう、要求ごとにIPを変える。
let ip = 0;
const headers = () => ({ 'CF-Connecting-IP': `test-${ip += 1}` });
const resolve = () => worker.fetch(new Request('https://c.test/api/resolve', { method: 'POST', headers: headers(), body: JSON.stringify({ url: `https://www.tiktok.com/@u/video/${ID}` }) }), env);
const file = (path) => worker.fetch(new Request(`https://c.test${path}`, { headers: headers() }), env);

test('ページの一時Cookieを確認と保存の両方でCDNへ付ける', () => run(async (calls) => {
  const data = await (await resolve()).json();
  assert.equal(data.strategy, 'A-page');
  const saved = await file(data.files.play);
  assert.equal(saved.status, 200);
  assert.equal(await saved.text(), 'movie');
  assert.deepEqual(calls.map((c) => c.cookie), [`tt_chain_token=${TOKEN}`, `tt_chain_token=${TOKEN}`]);
}));

test('一時Cookieを差し替え・削除した保存リンクを拒否する', () => run(async () => {
  const data = await (await resolve()).json();
  for (const change of [(q) => q.set('c', 'ZXZpbA'), (q) => q.delete('c')]) {
    const url = new URL(data.files.play, 'https://c.test');
    change(url.searchParams);
    assert.equal((await file(url.pathname + url.search)).status, 400);
  }
}));

test('TikTok以外の転送先へは一時Cookieを送らない', async () => {
  for (const redirect of ['https://video.twimg.com/a.mp4', 'https://scontent.cdninstagram.com/a.mp4', 'https://v45.tiktokcdn.com/a.mp4']) {
    await run(async (calls) => {
      const data = await (await resolve()).json();
      assert.equal((await file(data.files.play)).status, 200);
      const outside = calls.filter((c) => c.host === new URL(redirect).hostname);
      assert.equal(outside.length, 2);
      assert.ok(outside.every((c) => c.cookie === ''));
    }, { redirect });
  }
});

test('形のおかしい一時Cookieは使わない', () => run(async (calls) => {
  assert.equal((await resolve()).status, 502);
  assert.ok(calls.every((c) => c.cookie === ''));
}, { token: 'a b,c' }));
