// YouTubeの動画を、家のPCで動く取得係(local/yt_agent.mjs)に取ってもらい、そのまま端末へ流す。
// YouTubeはCloudflareからの接続をbot確認で止める(2027-01-01 実測)ため、Workerが直接取りに行く経路は無い。
// PCの側から外向きにWebSocketをつなぐので、家の回線に外からの入口は作らない。動画はどこにも保存しない。
import { TikTokParseError } from './parser';

export const YT_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = new Set(['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'youtu.be']);
const WAIT_MS = 25_000;
// PCが混んでいる時は情報だけで20秒を超える(本番で24秒を実測)
const INFO_WAIT_MS = 50_000;
const STALL_MS = 60_000;
const MAX_BYTES = 400 * 1024 * 1024;
// 取得係の側のPART・PARALLELと揃える。並べて持つ分がDurable Objectのメモリ(128MB)に収まる大きさにする
const PART_BYTES = 4 * 1024 * 1024;
const MAX_AHEAD = 6;

export interface YouTubeInfo {
  title: string;
  author: string;
  channelId: string;
  desc: string;
}

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

export function isYouTubeHost(hostname: string): boolean {
  return YT_HOSTS.has(bareHost(hostname));
}

export function youtubeIdFromUrl(url: URL): string {
  const id = bareHost(url.hostname) === 'youtu.be'
    ? url.pathname.split('/')[1] || ''
    : /^\/(?:shorts|live|embed|v)\/([^/]+)/.exec(url.pathname)?.[1] || (url.pathname === '/watch' ? url.searchParams.get('v') || '' : '');
  return YT_ID_PATTERN.test(id) ? id : '';
}

// 取得係が返す理由のうち、画面に言葉を用意してあるものだけを通す
const AGENT_CODES = new Set(['YT_UNAVAILABLE', 'YT_TOO_LONG', 'YT_LIVE', 'YT_BUSY', 'YT_FAILED']);

function agentError(code: unknown): TikTokParseError {
  const known = typeof code === 'string' && AGENT_CODES.has(code) ? code : 'YT_FAILED';
  return new TikTokParseError(known as never, 'YouTubeの動画を取得できない');
}

interface InfoJob {
  resolve(info: YouTubeInfo): void;
  reject(error: Error): void;
}

interface FileJob {
  start(size: number): WritableStream<Uint8Array>;
  reject(error: Error): void;
  writer?: WritableStreamDefaultWriter<Uint8Array>;
  nextSeq: number;
  turns: Map<number, () => void>;
  stall?: ReturnType<typeof setTimeout>;
}

// 取得係との接続を1本だけ持つDurable Object。待っている端末と、PCから届く動画の中身をつなぐ。
export class YouTubeRelay {
  private infoJobs = new Map<string, InfoJob>();
  private fileJobs = new Map<string, FileJob>();

  private ctx: DurableObjectState;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    // つながっているかの確認は、DOを起こさずに返す
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/relay/connect') return this.connect(request);
      if (url.pathname === '/api/relay/part') return await this.part(request, url);
      const id = url.searchParams.get('id') || '';
      if (!YT_ID_PATTERN.test(id)) return Response.json({ code: 'INVALID_URL' }, { status: 400 });
      if (url.pathname === '/info') return Response.json(await this.info(id));
      if (url.pathname === '/file') return await this.file(id);
      return new Response(null, { status: 404 });
    } catch (error) {
      const code = error instanceof TikTokParseError ? error.code : 'YT_FAILED';
      return Response.json({ code }, { status: 502 });
    }
  }

  private connect(request: Request): Response {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426 });
    for (const old of this.ctx.getWebSockets()) old.close(4000, 'replaced');
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private send(message: Record<string, string>): void {
    const socket = this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).pop();
    if (!socket) throw new TikTokParseError('YT_OFFLINE' as never, 'YouTubeの取得係につながっていない');
    socket.send(JSON.stringify(message));
  }

  private async info(id: string): Promise<YouTubeInfo> {
    const job = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<YouTubeInfo>((resolve, reject) => {
        this.infoJobs.set(job, { resolve, reject });
        timer = setTimeout(() => reject(new TikTokParseError('YT_OFFLINE' as never, '取得係から返事が無い')), INFO_WAIT_MS);
        this.send({ t: 'info', job, id });
      });
    } finally {
      clearTimeout(timer);
      this.infoJobs.delete(job);
    }
  }

  // 動画の用意が25秒で終わらない時は202を返し、端末にもう一度聞きに来てもらう(取得係は用意を続けている)
  private async file(id: string): Promise<Response> {
    const job = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Response>((resolve, reject) => {
        this.fileJobs.set(job, {
          nextSeq: 0,
          turns: new Map(),
          reject,
          start: (size) => {
            const { readable, writable } = new FixedLengthStream(size);
            resolve(new Response(readable, { headers: { 'Content-Length': String(size) } }));
            return writable;
          }
        });
        timer = setTimeout(() => {
          this.drop(job);
          resolve(Response.json({ pending: true }, { status: 202 }));
        }, WAIT_MS);
        this.send({ t: 'file', job, id });
      });
    } catch (error) {
      this.drop(job);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // 1本ずつ順に受けると往復の待ちで細くなる(本番で毎秒0.5MB)。小さく分けた続きを並べて受け、順番どおりに端末へ書く
  private async part(request: Request, url: URL): Promise<Response> {
    const key = url.searchParams.get('job') || '';
    const seq = Number(url.searchParams.get('seq'));
    const size = Number(url.searchParams.get('size'));
    const job = this.fileJobs.get(key);
    if (!(Number(request.headers.get('Content-Length')) <= PART_BYTES)) return new Response(null, { status: 400 });
    if (!job) {
      // 読まずに断ると接続ごと切れて、取得係には通信の失敗に見える
      await request.arrayBuffer().catch(() => undefined);
      return new Response(null, { status: 410 });
    }
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES || !Number.isInteger(seq) || seq < job.nextSeq || seq >= job.nextSeq + MAX_AHEAD || job.turns.has(seq)) {
      return new Response(null, { status: 400 });
    }
    const last = url.searchParams.get('last') === '1';
    try {
      const turn = seq === job.nextSeq ? undefined : new Promise<void>((resolve) => job.turns.set(seq, resolve));
      const data = new Uint8Array(await request.arrayBuffer());
      await turn;
      if (this.fileJobs.get(key) !== job) return new Response(null, { status: 410 });
      clearTimeout(job.stall);
      job.writer ??= job.start(size).getWriter();
      await job.writer.write(data);
      if (last) {
        await job.writer.close();
        this.drop(key);
      } else {
        job.nextSeq += 1;
        job.stall = setTimeout(() => this.abort(key), STALL_MS);
        job.turns.get(job.nextSeq)?.();
        job.turns.delete(job.nextSeq);
      }
      return new Response(null, { status: 204 });
    } catch {
      // 端末が途中で閉じた時など
      this.abort(key);
      return new Response(null, { status: 410 });
    }
  }

  // 順番を待っている続きも起こして、やめたことを知らせる
  private drop(key: string): void {
    const job = this.fileJobs.get(key);
    if (!job) return;
    clearTimeout(job.stall);
    this.fileJobs.delete(key);
    for (const wake of job.turns.values()) wake();
  }

  // 続きが届かなくなった時は端末側も終わらせる。黙って待たせ続けない
  private abort(key: string): void {
    const writer = this.fileJobs.get(key)?.writer;
    this.drop(key);
    void writer?.abort(new Error('relay stopped')).catch(() => undefined);
  }

  webSocketMessage(_socket: WebSocket, raw: string | ArrayBuffer): void {
    if (typeof raw !== 'string') return;
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message?.t === 'info') {
      const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');
      this.infoJobs.get(message.job)?.resolve({
        title: text(message.title, 300),
        author: text(message.author, 200),
        channelId: text(message.channelId, 100),
        desc: text(message.desc, 6000)
      });
    } else if (message?.t === 'fail') {
      this.infoJobs.get(message.job)?.reject(agentError(message.code));
      this.fileJobs.get(message.job)?.reject(agentError(message.code));
      this.abort(message.job);
    }
  }

  webSocketClose(socket: WebSocket, code: number): void {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // すでに閉じている
    }
  }
}
