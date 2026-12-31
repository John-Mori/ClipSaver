// X(旧Twitter)の投稿から動画・GIF・画像を取り出す。
// 経路1: X公式の埋め込み用API(cdn.syndication.twimg.com/tweet-result)。ssstwitter等と同じく、取得先はX公式CDN(video.twimg.com)。
// 経路2: 経路1で中身が取れない投稿(年齢制限・墓石化など)だけ、公開API api.fxtwitter.com に頼る(X_FALLBACK="fxtwitter" の時)。
import { TikTokParseError } from './parser';

export interface XVariant {
  url: string;
  width: number;
  height: number;
  bitrate: number;
}

export interface XMedia {
  type: 'video' | 'gif' | 'photo';
  thumb: string;
  // 動画・GIFは高画質順。画像は空。
  variants: XVariant[];
  // 画像の原寸URL。動画・GIFは空。
  photo: string;
}

export interface XItem {
  id: string;
  author: { name: string; uniqueId: string };
  desc: string;
  cover: string;
  media: XMedia[];
}

const X_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const X_HOSTS = new Set(['x.com', 'twitter.com', 'mobile.twitter.com', 'mobile.x.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com']);

export function isXHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  return X_HOSTS.has(host);
}

export function xStatusIdFromUrl(url: URL): string {
  return /\/status(?:es)?\/(\d{5,21})(?:\/|$)/.exec(url.pathname)?.[1] || '';
}

export function isXMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'video.twimg.com' || host === 'pbs.twimg.com';
}

function sizeFromUrl(url: string): { width: number; height: number } {
  const m = /\/(\d{2,5})x(\d{2,5})\//.exec(url);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 0, height: 0 };
}

function photoOriginal(url: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.hostname !== 'pbs.twimg.com') return url;
    const ext = /\.(jpg|jpeg|png|webp)$/i.exec(u.pathname)?.[1]?.toLowerCase();
    if (ext) {
      u.pathname = u.pathname.replace(/\.(jpg|jpeg|png|webp)$/i, '');
      u.search = `?format=${ext === 'jpeg' ? 'jpg' : ext}&name=orig`;
    } else {
      u.searchParams.set('name', 'orig');
    }
    return u.toString();
  } catch {
    return url;
  }
}

function sortVariants(list: XVariant[]): XVariant[] {
  const seen = new Set<string>();
  return list
    .filter((v) => v.url && !seen.has(v.url) && seen.add(v.url))
    .sort((a, b) => (b.bitrate - a.bitrate) || (b.width * b.height - a.width * a.height));
}

// 公式の埋め込み用APIのtoken。値の中身は検証されていないが、公式の埋め込みと同じ式で作る。
export function syndicationToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

// 埋め込み用APIの本文は記号がHTML表記・リンクがt.coの短縮形なので、投稿の見た目どおりに戻す。
function syndicationText(data: any): string {
  let text = String(data.text || '');
  const mediaLinks: string[] = [];
  for (const m of [...(data.entities?.media || []), ...(data.mediaDetails || [])]) {
    if (typeof m?.url === 'string' && m.url) mediaLinks.push(m.url);
  }
  for (const link of new Set(mediaLinks)) text = text.replaceAll(link, '');
  for (const u of data.entities?.urls || []) {
    if (u?.url && u?.expanded_url) text = text.replaceAll(String(u.url), () => String(u.expanded_url));
  }
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim();
}

export function parseSyndicationJson(data: any, id: string): XItem {
  if (!data || typeof data !== 'object') throw new TikTokParseError('PARSE_FAILED', 'Xの応答を解析できない');
  if (data.__typename === 'TweetTombstone') throw new TikTokParseError('X_RESTRICTED', 'Xが中身を出さない投稿(年齢制限・削除・非公開)');
  const media: XMedia[] = [];
  for (const m of Array.isArray(data.mediaDetails) ? data.mediaDetails : []) {
    if (m?.type === 'video' || m?.type === 'animated_gif') {
      const variants = sortVariants(
        (m.video_info?.variants || [])
          .filter((v: any) => v?.content_type === 'video/mp4' && typeof v.url === 'string')
          .map((v: any) => ({ url: v.url, bitrate: Number(v.bitrate) || 0, ...sizeFromUrl(v.url) }))
      );
      if (variants.length) media.push({ type: m.type === 'video' ? 'video' : 'gif', thumb: m.media_url_https || '', variants, photo: '' });
    } else if (m?.type === 'photo' && m.media_url_https) {
      media.push({ type: 'photo', thumb: m.media_url_https, variants: [], photo: photoOriginal(m.media_url_https) });
    }
  }
  return {
    id: String(data.id_str || id),
    author: { name: String(data.user?.name || ''), uniqueId: String(data.user?.screen_name || '') },
    desc: syndicationText(data),
    cover: media[0]?.thumb || '',
    media
  };
}

export function parseFxTwitterJson(data: any, id: string): XItem {
  const tweet = data?.tweet;
  if (!tweet) throw new TikTokParseError('NOT_FOUND', '投稿が見つからない');
  const media: XMedia[] = [];
  for (const m of Array.isArray(tweet.media?.all) ? tweet.media.all : []) {
    if (m?.type === 'video' || m?.type === 'gif') {
      const formats = Array.isArray(m.formats) ? m.formats : [];
      const list: XVariant[] = formats
        .filter((f: any) => f?.container === 'mp4' && typeof f.url === 'string')
        .map((f: any) => ({ url: f.url, bitrate: Number(f.bitrate) || 0, ...sizeFromUrl(f.url) }));
      if (!list.length && typeof m.url === 'string') list.push({ url: m.url, bitrate: 0, width: Number(m.width) || 0, height: Number(m.height) || 0 });
      const variants = sortVariants(list);
      if (variants.length) media.push({ type: m.type, thumb: m.thumbnail_url || '', variants, photo: '' });
    } else if (m?.type === 'photo' && typeof m.url === 'string') {
      media.push({ type: 'photo', thumb: m.url, variants: [], photo: photoOriginal(m.url) });
    }
  }
  return {
    id: String(tweet.id || id),
    author: { name: String(tweet.author?.name || ''), uniqueId: String(tweet.author?.screen_name || '') },
    desc: String(tweet.text || ''),
    cover: media[0]?.thumb || '',
    media
  };
}

function logX(strategy: string, status: number, ok: boolean, count: number): void {
  console.log(JSON.stringify({ event: 'clipsaver-strategy', strategy, status, ok, media: count }));
}

// 長文の投稿は埋め込み用APIだと途中で切れるので、本文だけ公開APIの全文に差し替える。取れなければ元のまま。
async function fullText(id: string, short: string): Promise<string> {
  try {
    const response = await fetch(`https://api.fxtwitter.com/i/status/${id}`, {
      headers: { 'User-Agent': 'ClipSaver/1.0', 'Accept': 'application/json' }
    });
    if (!response.ok) return short;
    const text = String(((await response.json()) as any)?.tweet?.text || '');
    return text.length > short.length ? text : short;
  } catch {
    return short;
  }
}

export async function resolveX(id: string, fallback: string | undefined): Promise<{ item: XItem; strategy: 'X-syndication' | 'X-fxtwitter' }> {
  let firstError: TikTokParseError | null = null;
  try {
    const response = await fetch(
      `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${syndicationToken(id)}&lang=ja`,
      { headers: { 'User-Agent': X_USER_AGENT, 'Accept': 'application/json' } }
    );
    const text = await response.text();
    if (response.status === 404 || (response.ok && !text.trim())) {
      firstError = new TikTokParseError('NOT_FOUND', '投稿が見つからない');
    } else if (!response.ok) {
      firstError = new TikTokParseError('X_BLOCKED', `Xが取得を拒否した(status=${response.status})`);
    } else {
      const data = JSON.parse(text);
      const item = parseSyndicationJson(data, id);
      if (data.note_tweet && item.media.length && fallback === 'fxtwitter') item.desc = await fullText(id, item.desc);
      logX('X-syndication', response.status, item.media.length > 0, item.media.length);
      if (item.media.length) return { item, strategy: 'X-syndication' };
      firstError = new TikTokParseError('NO_MEDIA', 'この投稿には保存できる動画や画像が無い');
    }
    logX('X-syndication', response.status, false, 0);
  } catch (error) {
    logX('X-syndication', 0, false, 0);
    firstError = error instanceof TikTokParseError ? error : new TikTokParseError('X_BLOCKED', 'Xから情報を取得できない');
  }

  if (fallback !== 'fxtwitter') throw firstError;
  try {
    const response = await fetch(`https://api.fxtwitter.com/i/status/${id}`, {
      headers: { 'User-Agent': 'ClipSaver/1.0', 'Accept': 'application/json' }
    });
    const text = await response.text();
    if (!response.ok) {
      logX('X-fxtwitter', response.status, false, 0);
      throw firstError;
    }
    const item = parseFxTwitterJson(JSON.parse(text), id);
    logX('X-fxtwitter', response.status, item.media.length > 0, item.media.length);
    if (!item.media.length) throw firstError;
    return { item, strategy: 'X-fxtwitter' };
  } catch (error) {
    if (error instanceof TikTokParseError) throw error;
    throw firstError;
  }
}
