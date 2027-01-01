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
const { isYouTubeHost, youtubeIdFromUrl } = await import('../src/youtube.ts');

const ID = 'vojaldr9SAk';
const info = { title: '題名', author: '投稿者', channelId: 'ch', desc: '説明' };

// 家のPCにつながる所だけを差し替え、Workerの振る舞いを見る
function makeEnv(reply, extra = {}) {
  const asked = [];
  const stub = { fetch: async (input) => { const url = new URL(typeof input === 'string' ? input : input.url); asked.push(url.pathname); return reply(url); } };
  return { asked, env: { FILE_SIGNING_KEY: 'test-only', RELAY_KEY: 'relay-test', YT_RELAY: { idFromName: () => 'id', get: () => stub }, ...extra } };
}
// 1分あたりの回数制限に掛からないよう、毎回別の端末として呼ぶ
let caller = 0;
const resolve = (env, body) => worker.fetch(new Request('https://clip.test/api/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `192.0.2.${caller += 1}` }, body: JSON.stringify(body) }), env);
const url = `https://youtube.com/shorts/${ID}?si=abc`;

test('YouTubeのURLの形から動画のidを取り出す', () => {
  for (const link of [url, `https://www.youtube.com/watch?v=${ID}&t=3`, `https://youtu.be/${ID}?si=x`, `https://m.youtube.com/live/${ID}`, `https://www.youtube.com/embed/${ID}`, `https://music.youtube.com/watch?v=${ID}`]) {
    assert.equal(isYouTubeHost(new URL(link).hostname), true, link);
    assert.equal(youtubeIdFromUrl(new URL(link)), ID, link);
  }
  for (const link of ['https://www.youtube.com/@user', 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/playlist?list=PL1']) assert.equal(youtubeIdFromUrl(new URL(link)), '', link);
  assert.equal(isYouTubeHost('youtube.com.evil.test'), false);
});

test('取得すると署名つきの保存リンクが返り、そのリンクだけが通る', async () => {
  const { env } = makeEnv((target) => target.pathname === '/info' ? Response.json(info) : new Response('movie', { headers: { 'Content-Length': '5' } }));
  const response = await resolve(env, { url });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.source, 'youtube');
  assert.equal(data.item.desc, '題名\n\n説明');
  const file = await worker.fetch(new Request(new URL(data.files.play, 'https://clip.test')), env);
  assert.equal(file.headers.get('Content-Type'), 'video/mp4');
  assert.match(file.headers.get('Content-Disposition'), new RegExp(`youtube_${ID}\\.mp4`));
  assert.equal(await file.text(), 'movie');
  const other = data.files.play.replace(ID, 'AAAAAAAAAAA');
  assert.equal((await worker.fetch(new Request(new URL(other, 'https://clip.test')), env)).status, 400);
});

test('用意中は202、取得係の理由はそのまま画面へ届く', async () => {
  let reply = () => Response.json(info);
  const { env } = makeEnv((target) => reply(target));
  const { files } = await (await resolve(env, { url })).json();
  reply = () => Response.json({ pending: true }, { status: 202 });
  assert.equal((await worker.fetch(new Request(new URL(files.play, 'https://clip.test')), env)).status, 202);
  for (const [code, status] of [['YT_OFFLINE', 503], ['YT_UNAVAILABLE', 404]]) {
    reply = () => Response.json({ code }, { status: 502 });
    const response = await resolve(env, { url });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
});

test('合言葉を置いた時は、合わない限り家のPCへ頼まない', async () => {
  const { env, asked } = makeEnv(() => Response.json(info), { YT_PASSPHRASE: 'ひみつ' });
  for (const pass of [undefined, '', 'ちがう', 5]) {
    const response = await resolve(env, { url, pass });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'YT_PASS');
  }
  assert.deepEqual(asked, []);
  assert.equal((await resolve(env, { url, pass: 'ひみつ' })).status, 200);
});

test('取得係の口は合鍵が無いと開かず、合鍵の設定が無ければYouTubeは使えない', async () => {
  const { env, asked } = makeEnv(() => new Response(null, { status: 204 }));
  const call = (key) => worker.fetch(new Request('https://clip.test/api/relay/part', { method: 'POST', headers: key ? { Authorization: `Bearer ${key}` } : {} }), env);
  assert.equal((await call()).status, 404);
  assert.equal((await call('ちがう'.length + 'x')).status, 404);
  assert.deepEqual(asked, []);
  assert.equal((await call('relay-test')).status, 204);
  const response = await resolve({ ...env, RELAY_KEY: undefined }, { url });
  assert.equal(response.status, 503);
});
