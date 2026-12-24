import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// instagram.ts は './parser' を拡張子なしで読むので、試験の間だけ .ts を補う。
registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === './parser' ? './parser.ts' : specifier, context);
  }
});
const { extractInstagramMedia, instagramCodeFromUrl, instagramMediaId, isInstagramHost, isInstagramMediaHost, isInstagramShareUrl, parseInstagramMedia, resolveInstagram, resolveInstagramShare } = await import('../src/instagram.ts');

const cdn = (name) => `https://scontent.cdninstagram.com/${name}`;
const image = (name) => ({ original_width: 720, original_height: 1280, image_versions2: { candidates: [
  { url: cdn(`${name}_square.jpg`), width: 1080, height: 1080 },
  { url: cdn(`${name}_small.jpg`), width: 360, height: 640 },
  { url: cdn(`${name}_big.jpg`), width: 720, height: 1280 }
] } });
const video = (name) => ({ ...image(name), media_type: 2, video_versions: [{ type: 101, url: cdn(`${name}.mp4`) }, { type: 102, url: cdn(`${name}_b.mp4`) }] });
const post = (extra) => ({ if_not_gated_logged_out: { code: 'Chunk8-jurw', user: { username: 'someone' }, caption: { text: '説明' }, ...extra } });
const page = (data) => `<html><script>var a="xig_polaris_media";</script><script type="application/json" data-sjs>${JSON.stringify({ require: [[{ result: { data: { xig_polaris_media: data } } }]] })}</script></html>`;

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  const log = console.log;
  globalThis.fetch = async (url, init) => handler(String(url), init);
  console.log = () => {};
  try { return await run(); } finally { globalThis.fetch = original; console.log = log; }
}

test('InstagramのURLから投稿の符号を読む', () => {
  const code = (path) => instagramCodeFromUrl(new URL(path, 'https://www.instagram.com'));
  for (const path of ['/p/Chunk8-jurw/', '/reel/Chunk8-jurw/?igsh=abc', '/reels/Chunk8-jurw', '/tv/Chunk8-jurw/', '/some.one/reel/Chunk8-jurw/']) assert.equal(code(path), 'Chunk8-jurw');
  for (const path of ['/some.one/', '/stories/some.one/123456/', '/share/reel/BAKO-f_Mje/', '/share/p/BAKO-f_Mje']) assert.equal(code(path), '', path);
  assert.equal(isInstagramShareUrl(new URL('https://www.instagram.com/share/reel/BAKO-f_Mje/')), true);
  assert.equal(isInstagramShareUrl(new URL('https://www.instagram.com/share/BAKO-f_Mje')), true);
  assert.equal(instagramMediaId('BA'), '64');
  assert.equal(instagramMediaId('Chunk8-jurw'), instagramMediaId('Chunk8-jurw' + 'A'.repeat(28)));
});

test('Instagramに似せた別ホストは通さない', () => {
  assert.equal(isInstagramHost('www.instagram.com'), true);
  assert.equal(isInstagramHost('instagram.com.evil.example'), false);
  assert.equal(isInstagramHost('evilinstagram.com'), false);
  assert.equal(isInstagramMediaHost('scontent-nrt1-1.cdninstagram.com'), true);
  assert.equal(isInstagramMediaHost('evilcdninstagram.com'), false);
});

test('ページから動画1本を取り、サムネは切り抜きでない一番大きい版を選ぶ', () => {
  const item = parseInstagramMedia(extractInstagramMedia(page(post(video('a')))), 'x');
  assert.equal(item.id, 'Chunk8-jurw');
  assert.deepEqual(item.media, [{ type: 'video', thumb: cdn('a_big.jpg'), url: cdn('a.mp4') }]);
});

test('複数枚の投稿は動画と画像を順番どおり並べる', () => {
  const item = parseInstagramMedia(post({ carousel_media: [{ ...image('p'), media_type: 1 }, video('v')] }), 'x');
  assert.deepEqual(item.media.map((m) => m.type), ['photo', 'video']);
  assert.equal(item.cover, cdn('v_big.jpg'));
});

test('ページで出なければGraphQLへ回り、無い投稿と遮断を分ける', async () => {
  const run = (graphql) => withFetch((url) => url.endsWith('/api/graphql') ? graphql() : new Response('<title>Instagram</title>'), () => resolveInstagram('Chunk8-jurw'));
  const ok = await run(() => Response.json({ data: { xig_polaris_media: post(video('g')) } }));
  assert.equal(ok.strategy, 'IG-graphql');
  await assert.rejects(run(() => Response.json({ data: { xig_polaris_media: null } })), { code: 'IG_UNAVAILABLE' });
  await assert.rejects(run(() => new Response('denied', { status: 403 })), { code: 'IG_BLOCKED' });
});

test('共有リンクはInstagramの中だけ転送を追う', async () => {
  const share = new URL('https://www.instagram.com/share/reel/BAKO-f_Mje/');
  const to = (location) => (url) => url.includes('/share/') ? new Response(null, { status: 302, headers: { Location: location } }) : new Response('ok');
  assert.equal(await withFetch(to('/reel/Chunk8-jurw/?igsh=1'), () => resolveInstagramShare(share)), 'Chunk8-jurw');
  assert.equal(await withFetch(to('https://www.instagram.com/accounts/login/?next=%2Freel%2FChunk8-jurw%2F'), () => resolveInstagramShare(share)), 'Chunk8-jurw');
  await assert.rejects(withFetch(to('https://www.instagram.com/accounts/login/?next=https%3A%2F%2Fevil.example%2Freel%2FChunk8-jurw%2F'), () => resolveInstagramShare(share)), { code: 'IG_BLOCKED' });
  await assert.rejects(withFetch(to('https://evil.example/reel/Chunk8-jurw/'), () => resolveInstagramShare(share)), { code: 'UPSTREAM_FAILED' });
  await assert.rejects(withFetch(to('https://www.instagram.com/accounts/login/'), () => resolveInstagramShare(share)), { code: 'IG_BLOCKED' });
});
