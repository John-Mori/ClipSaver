import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// ソースは拡張子なしで読み合うので、node で直接試す時だけ .ts を補う
registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === './parser' ? './parser.ts' : specifier, context);
  }
});
const { parseSyndicationJson, resolveX } = await import('../src/x.ts');

const video = {
  type: 'video',
  url: 'https://t.co/MEDIA1',
  media_url_https: 'https://pbs.twimg.com/a.jpg',
  video_info: { variants: [{ content_type: 'video/mp4', bitrate: 1, url: 'https://video.twimg.com/a/vid/720x720/a.mp4' }] }
};
const post = (extra) => ({ id_str: '1578401165338976258', user: { name: 'n', screen_name: 's' }, mediaDetails: [video], ...extra });

test('本文は記号とリンクを元の形に戻し、動画自身のリンクだけ外す', () => {
  const item = parseSyndicationJson(post({
    text: 'A &amp; B &lt;3\n\n詳しくは https://t.co/LINK1 https://t.co/MEDIA1',
    entities: { urls: [{ url: 'https://t.co/LINK1', expanded_url: 'https://example.com/?a=1&b=$&' }] }
  }), '1578401165338976258');
  assert.equal(item.desc, 'A & B <3\n\n詳しくは https://example.com/?a=1&b=$&');
});

test('長文の投稿は全文に差し替え、取れなければ短い本文のまま返す', async () => {
  const original = globalThis.fetch;
  try {
    for (const ok of [true, false]) {
      globalThis.fetch = async (url) => String(url).includes('syndication')
        ? new Response(JSON.stringify(post({ text: '途中まで', note_tweet: { id: 'x' } })))
        : new Response(JSON.stringify({ tweet: { text: '途中まで、の続きの全文' } }), { status: ok ? 200 : 500 });
      const { item, strategy } = await resolveX('1578401165338976258', 'fxtwitter');
      assert.equal(strategy, 'X-syndication');
      assert.equal(item.desc, ok ? '途中まで、の続きの全文' : '途中まで');
    }
  } finally {
    globalThis.fetch = original;
  }
});
