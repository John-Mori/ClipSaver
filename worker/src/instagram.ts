// Instagramの公開投稿(リール・動画・複数枚・画像)から、動画と画像の取得先を取り出す。ログイン情報は使わない。
// 経路1: 投稿ページ(/p/<code>/)に埋め込まれたJSON。
// 経路2: 経路1で中身が出ない時だけ、同じページがログイン前に使うGraphQL。
// どちらも data.xig_polaris_media という同じ形を返す。
import { TikTokParseError } from './parser';

export interface IgMedia {
  type: 'video' | 'photo';
  thumb: string;
  url: string;
}

export interface IgItem {
  id: string;
  author: { name: string; uniqueId: string };
  desc: string;
  cover: string;
  media: IgMedia[];
}

const IG_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IG_WEB_APP_ID = '936619743392459';
const IG_POST_DOC_ID = '27130156389949648';
const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export const IG_CODE_PATTERN = /^[A-Za-z0-9_-]{5,64}$/;

const PAGE_HEADERS: Record<string, string> = {
  'User-Agent': IG_USER_AGENT,
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Upgrade-Insecure-Requests': '1'
};

function cleanHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

export function isInstagramHost(hostname: string): boolean {
  const host = cleanHost(hostname).replace(/^(?:www|m)\./, '');
  return host === 'instagram.com' || host === 'instagr.am';
}

export function isInstagramMediaHost(hostname: string): boolean {
  const host = cleanHost(hostname);
  return host.endsWith('.cdninstagram.com') || host.endsWith('.fbcdn.net');
}

// /p/・/reel/・/reels/・/tv/ と、前にユーザー名が付いた形。アプリの共有リンク(/share/…)は投稿の符号ではないので空を返す。
export function instagramCodeFromUrl(url: URL): string {
  if (isInstagramShareUrl(url)) return '';
  const code = /^\/(?:[A-Za-z0-9._]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(url.pathname)?.[1] || '';
  return IG_CODE_PATTERN.test(code) ? code : '';
}

export function isInstagramShareUrl(url: URL): boolean {
  return /^\/share\/(?:(?:p|reel|reels|tv)\/)?[A-Za-z0-9_-]+\/?$/.test(url.pathname);
}

export function instagramMediaId(code: string): string {
  // 非公開投稿の共有リンクは、本来の符号の後ろに28文字が足される。
  const short = code.length > 28 ? code.slice(0, -28) : code;
  let value = 0n;
  for (const char of short) value = value * 64n + BigInt(SHORTCODE_ALPHABET.indexOf(char));
  return value.toString();
}

function findKey(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  if (!Array.isArray(value) && key in value) return (value as Record<string, unknown>)[key];
  for (const child of Object.values(value)) {
    const found = findKey(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

// ページは80万字を超えるので、目的の<script>だけを切り出して読む。
export function extractInstagramMedia(html: string): unknown {
  let at = html.indexOf('"xig_polaris_media"');
  while (at >= 0) {
    const open = html.lastIndexOf('<script', at);
    const start = open < 0 ? -1 : html.indexOf('>', open) + 1;
    const end = html.indexOf('</script>', at);
    if (start <= 0 || end < 0) return undefined;
    try {
      const found = findKey(JSON.parse(html.slice(start, end)), 'xig_polaris_media');
      if (found) return found;
    } catch {
      // JSONでないscriptに名前だけ出ている場合は次を探す
    }
    at = html.indexOf('"xig_polaris_media"', end);
  }
  return undefined;
}

function httpsUrl(value: unknown): string {
  return typeof value === 'string' && value.startsWith('https://') ? value : '';
}

// 候補には正方形に切り抜いた版も混ざる。元の縦横比に合う中で一番大きいものを選ぶ。
function bestImage(node: any): string {
  const list = (Array.isArray(node?.image_versions2?.candidates) ? node.image_versions2.candidates : [])
    .filter((c: any) => httpsUrl(c?.url));
  const ratio = Number(node?.original_width) / Number(node?.original_height);
  const area = (c: any) => (Number(c.width) || 0) * (Number(c.height) || 0);
  const same = list.filter((c: any) => ratio > 0 && area(c) > 0 && Math.abs(c.width / c.height / ratio - 1) < 0.03);
  const best = same.sort((a: any, b: any) => area(b) - area(a))[0] || list[0];
  return httpsUrl(best?.url) || httpsUrl(node?.display_uri);
}

export function parseInstagramMedia(data: any, code: string): IgItem {
  if (!data || typeof data !== 'object') throw new TikTokParseError('IG_UNAVAILABLE', '投稿が見つからないか、ログインが必要');
  const post = data.if_not_gated_logged_out;
  if (!post || typeof post !== 'object') throw new TikTokParseError('IG_UNAVAILABLE', 'Instagramがログイン無しでは中身を出さない投稿');
  const nodes: any[] = Array.isArray(post.carousel_media) && post.carousel_media.length ? post.carousel_media : [post];
  const media: IgMedia[] = [];
  for (const node of nodes) {
    const thumb = bestImage(node);
    // video_versionsは番号違いで並ぶが中身は同じ。音声つきのmp4が1本。
    const video = (Array.isArray(node?.video_versions) ? node.video_versions : []).map((v: any) => httpsUrl(v?.url)).find(Boolean);
    if (video) media.push({ type: 'video', thumb, url: video });
    else if (thumb && Number(node?.media_type) !== 2) media.push({ type: 'photo', thumb, url: thumb });
  }
  return {
    id: String(post.code || data.code || code),
    author: { name: String(post.user?.full_name || post.user?.username || ''), uniqueId: String(post.user?.username || '') },
    desc: String(post.caption?.text || ''),
    cover: media.find((m) => m.type === 'video')?.thumb || media[0]?.thumb || bestImage(post),
    media
  };
}

function logIg(strategy: string, status: number, ok: boolean, count: number): void {
  console.log(JSON.stringify({ event: 'clipsaver-strategy', strategy, status, ok, media: count }));
}

// 転送先が投稿ならその符号。ログイン画面へ送られた時は、戻り先(next)に入っている投稿を見る。
export function instagramCodeFromRedirect(url: URL): string {
  if (!isInstagramHost(url.hostname)) return '';
  const next = url.pathname.startsWith('/accounts/login') ? url.searchParams.get('next') : '';
  if (!next) return instagramCodeFromUrl(url);
  try {
    const target = new URL(next, url);
    return isInstagramHost(target.hostname) ? instagramCodeFromUrl(target) : '';
  } catch {
    return '';
  }
}

async function fetchInstagramPage(input: URL, headers = PAGE_HEADERS, stopAtPost = false): Promise<{ response: Response; code: string }> {
  let current = input;
  for (let hop = 0; hop < 6; hop += 1) {
    const response = await fetch(current.toString(), { redirect: 'manual', headers });
    if (response.status < 300 || response.status >= 400) return { response, code: '' };
    await response.body?.cancel();
    const location = response.headers.get('Location');
    if (!location) throw new TikTokParseError('UPSTREAM_FAILED', 'Instagramの転送先が空');
    const next = new URL(location, current);
    if (next.protocol !== 'https:' || !isInstagramHost(next.hostname)) {
      throw new TikTokParseError('UPSTREAM_FAILED', 'Instagram外の転送先を拒否した');
    }
    const code = stopAtPost ? instagramCodeFromRedirect(next) : '';
    if (code) return { response, code };
    if (next.pathname.startsWith('/accounts/login') || next.pathname.startsWith('/challenge')) {
      throw new TikTokParseError('IG_BLOCKED', 'Instagramがログイン画面へ転送した');
    }
    current = next;
  }
  throw new TikTokParseError('UPSTREAM_FAILED', 'Instagramの転送回数が多すぎる');
}

// アプリの共有リンクを、投稿の符号に直す。投稿のページまでは開かず、転送先のURLから読む。
export async function resolveInstagramShare(input: URL): Promise<string> {
  // ブラウザを名乗ると転送ではなくページが返る。短い名乗りだと投稿のURLへそのまま転送される。
  const { response, code: direct } = await fetchInstagramPage(input, { 'User-Agent': 'Mozilla/5.0' }, true);
  if (direct) return direct;
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    await response.body?.cancel();
    throw new TikTokParseError('IG_BLOCKED', `Instagramが取得を拒否した(status=${response.status})`);
  }
  const html = await response.text();
  const canonical = /<(?:link|meta)\b[^>]*(?:rel="canonical"|property="og:url")[^>]*(?:href|content)="([^"]+)"/i.exec(html)?.[1];
  if (canonical) {
    try {
      const url = new URL(canonical);
      const code = isInstagramHost(url.hostname) ? instagramCodeFromUrl(url) : '';
      if (code) return code;
    } catch {
      // 下の理由で返す
    }
  }
  throw new TikTokParseError('IG_UNAVAILABLE', '共有リンクから投稿を特定できない');
}

export async function resolveInstagram(code: string): Promise<{ item: IgItem; strategy: 'IG-page' | 'IG-graphql' }> {
  let lsd = '';
  try {
    const { response } = await fetchInstagramPage(new URL(`https://www.instagram.com/p/${code}/`));
    const html = await response.text();
    lsd = /"LSD",\[\],\{"token":"([^"]+)"/.exec(html)?.[1] || '';
    const data = response.ok ? extractInstagramMedia(html) : undefined;
    const item = data ? parseInstagramMedia(data, code) : null;
    logIg('IG-page', response.status, Boolean(item?.media.length), item?.media.length || 0);
    if (item?.media.length) return { item, strategy: 'IG-page' };
  } catch {
    // ページが読めなくてもGraphQLは通ることがあるので続ける
    logIg('IG-page', 0, false, 0);
  }

  let status = 0;
  let payload: any;
  try {
    const token = lsd || 'AVqbxe3J_YA';
    const response = await fetch('https://www.instagram.com/api/graphql', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'User-Agent': IG_USER_AGENT,
        'Accept': '*/*',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Origin': 'https://www.instagram.com',
        'Referer': `https://www.instagram.com/p/${code}/`,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
        'X-FB-Friendly-Name': 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
        'X-FB-LSD': token,
        'X-IG-App-ID': IG_WEB_APP_ID
      },
      body: new URLSearchParams({
        lsd: token,
        server_timestamps: 'true',
        variables: JSON.stringify({ media_id: instagramMediaId(code) }),
        doc_id: IG_POST_DOC_ID
      })
    });
    status = response.status;
    payload = JSON.parse(await response.text());
  } catch {
    payload = undefined;
  }
  // 「投稿が無い・非公開」は data.xig_polaris_media が null で返る。それ以外の失敗は遮断として分ける。
  if (!payload?.data || !('xig_polaris_media' in payload.data)) {
    logIg('IG-graphql', status, false, 0);
    throw new TikTokParseError('IG_BLOCKED', `Instagramが取得を拒否した(status=${status})`);
  }
  let item: IgItem;
  try {
    item = parseInstagramMedia(payload.data.xig_polaris_media, code);
  } catch (error) {
    logIg('IG-graphql', status, false, 0);
    throw error;
  }
  logIg('IG-graphql', status, item.media.length > 0, item.media.length);
  if (!item.media.length) throw new TikTokParseError('NO_MEDIA', 'この投稿には保存できる動画や画像が無い');
  return { item, strategy: 'IG-graphql' };
}
