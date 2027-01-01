// ClipSaverのYouTube取得係。PCの側からWorkerへつなぎ、頼まれた動画をyt-dlpで取って送り返す。
// 使い方: node local/yt_agent.mjs <WorkerのURL> <合鍵ファイル>
import { spawn } from 'node:child_process';
import { mkdirSync, openAsBlob, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [base, keyFile] = process.argv.slice(2);
if (!base || !keyFile) {
  console.error('使い方: node local/yt_agent.mjs <WorkerのURL> <合鍵ファイル>');
  process.exit(2);
}
const auth = { Authorization: `Bearer ${readFileSync(keyFile, 'utf8').trim()}` };
const YTDLP = process.env.CLIPSAVER_YTDLP || 'yt-dlp';
const CACHE = process.env.CLIPSAVER_YT_CACHE || join(tmpdir(), 'clipsaver-yt');
const ID = /^[A-Za-z0-9_-]{11}$/;
const MAX_SECONDS = 30 * 60;
const MAX_RUNNING = 2;
const MAX_PER_HOUR = 60;
const KEEP_MS = 30 * 60_000;
const PART = 4 * 1024 * 1024;
const PARALLEL = 6;
// iPhoneの写真に入るのはH.264+AACのMP4。大きすぎる物は端末のメモリに載らないので画質を下げて選ぶ
const FORMAT = ['[filesize<180M]', '[height<=720][filesize<350M]', '[height<=480]']
  .map((limit) => `bv*[vcodec^=avc1]${limit}+ba[ext=m4a]`).join('/') + '/b[ext=mp4][vcodec^=avc1]';
// 直接の取得は時々403で断られる。その時は分割配信(HLS)の側から取り直す。大きさが事前に出ないので長さで画質を決める
const retryFormat = (seconds) => `bv*[protocol^=m3u8][vcodec^=avc1][height<=${seconds <= 300 ? 1920 : seconds <= 900 ? 720 : 480}]+ba[ext=m4a]/${FORMAT}`;

mkdirSync(CACHE, { recursive: true });
const log = (...words) => console.log(new Date().toISOString(), ...words);
const fail = (code, detail = '') => Object.assign(new Error(detail || code), { code });

let running = 0;
let starts = [];
function ytdlp(args, timeoutMs) {
  starts = starts.filter((at) => Date.now() - at < 3600_000);
  if (running >= MAX_RUNNING || starts.length >= MAX_PER_HOUR) return Promise.reject(fail('YT_BUSY'));
  running += 1;
  starts.push(Date.now());
  return new Promise((resolve, reject) => {
    const child = spawn(YTDLP, ['--ignore-config', '--no-playlist', '--no-warnings', '--no-progress', '--js-runtimes', 'node', ...args], { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (text) => { out += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { err += text; });
    child.on('error', (error) => { clearTimeout(timer); reject(fail('YT_FAILED', error.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      const gone = /private video|video unavailable|removed|members-only|sign in to confirm your age|not available|not made this video available/i.test(err);
      reject(fail(gone ? 'YT_UNAVAILABLE' : 'YT_FAILED', err.trim().slice(-300)));
    });
  }).finally(() => { running -= 1; });
}

// 情報→動画の順に同じidが来るので、動画の用意は情報を返した時点で始めておく
const files = new Map();
function prepare(id, infoFile, seconds = MAX_SECONDS) {
  let entry = files.get(id);
  if (!entry) {
    const path = join(CACHE, `${id}.mp4`);
    const page = ['--match-filters', `!is_live & duration<=${MAX_SECONDS}`, `https://www.youtube.com/watch?v=${id}`];
    const get = (format, source) => ytdlp(['-f', format, '-S', 'res:1080', '-N', '4', '--merge-output-format', 'mp4', '--postprocessor-args', 'Merger:-movflags +faststart', '--force-overwrites', '-o', path, ...source], 10 * 60_000);
    entry = get(FORMAT, infoFile ? ['--load-info-json', infoFile] : page)
      .catch((error) => {
        if (error.code !== 'YT_FAILED') throw error;
        log('取り直す', id, error.message);
        return get(retryFormat(seconds), page);
      })
      .then(() => { statSync(path); return path; });
    files.set(id, entry);
    entry.catch(() => files.delete(id));
  }
  return entry;
}

async function info(id) {
  const infoFile = join(CACHE, `${id}.info.json`);
  const out = await ytdlp(['--skip-download', '--no-simulate', '--ignore-no-formats-error', '--write-info-json', '-o', join(CACHE, id), '--print', '%(.{title,channel,uploader,uploader_id,description,duration,live_status})j', `https://www.youtube.com/watch?v=${id}`], 45_000);
  const data = JSON.parse(out);
  if (data.live_status === 'is_live' || data.live_status === 'is_upcoming') throw fail('YT_LIVE');
  // 削除済み・非公開の動画は、長さが空のまま返ってくる
  if (!data.duration) throw fail('YT_UNAVAILABLE');
  if (data.duration > MAX_SECONDS) throw fail('YT_TOO_LONG');
  prepare(id, infoFile, data.duration).catch((error) => log('用意できず', id, error.code, error.message));
  return { title: data.title, author: data.channel || data.uploader, channelId: (data.uploader_id || '').replace(/^@/, ''), desc: data.description };
}

// 1本ずつ送ると往復の待ちで細くなるので、小さく分けて並べて送る。順番はWorkerの側で揃える
async function upload(job, path) {
  const blob = await openAsBlob(path);
  const count = Math.ceil(blob.size / PART);
  let next = 0;
  let open = true;
  async function lane() {
    while (open && next < count) {
      const seq = next;
      next += 1;
      const query = new URLSearchParams({ job, seq, size: blob.size, last: seq === count - 1 ? 1 : 0 });
      const response = await fetch(new URL(`/api/relay/part?${query}`, base), { method: 'POST', headers: auth, body: blob.slice(seq * PART, (seq + 1) * PART) });
      if (response.status === 410) open = false;
      else if (!response.ok) throw fail('YT_FAILED', `送信失敗(status=${response.status})`);
    }
  }
  try {
    await Promise.all(Array.from({ length: PARALLEL }, lane));
  } catch (error) {
    open = false;
    throw error;
  }
  return open;
}

function sweep() {
  for (const name of readdirSync(CACHE)) {
    if (!/^[A-Za-z0-9_-]{11}\./.test(name)) continue;
    try {
      if (Date.now() - statSync(join(CACHE, name)).mtimeMs < KEEP_MS) continue;
      files.delete(name.slice(0, 11));
      unlinkSync(join(CACHE, name));
    } catch {
      // 送信中のファイルは次の回に消す
    }
  }
}
sweep();
setInterval(sweep, 5 * 60_000);

let retryMs = 1000;
function connect() {
  const socket = new WebSocket(new URL('/api/relay/connect', base.replace(/^http/, 'ws')), { headers: auth });
  let alive = Date.now();
  const beat = setInterval(() => {
    if (Date.now() - alive > 75_000) return finish();
    if (socket.readyState === WebSocket.OPEN) socket.send('ping');
  }, 25_000);
  let finished = false;
  // 回線が黙って切れた時はcloseが来ないので、返事が途絶えたら自分でつなぎ直す
  function finish() {
    if (finished) return;
    finished = true;
    clearInterval(beat);
    try { socket.close(); } catch { /* すでに閉じている */ }
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 60_000);
  }
  socket.addEventListener('open', () => { retryMs = 1000; log('接続した'); });
  socket.addEventListener('close', (event) => {
    // 別の取得係に替わった時は、取り合いにならないよう身を引く
    if (event.code === 4000) { log('別の取得係に替わったので終了'); process.exit(0); }
    finish();
  });
  socket.addEventListener('error', finish);
  socket.addEventListener('message', async ({ data }) => {
    alive = Date.now();
    if (data === 'pong') return;
    const { t, job, id } = JSON.parse(data);
    if (!ID.test(id)) return;
    try {
      if (t === 'info') socket.send(JSON.stringify({ t, job, ...await info(id) }));
      else if (t === 'file') log('送信', id, await upload(job, await prepare(id)) ? '完了' : '端末が閉じた');
    } catch (error) {
      log('失敗', t, id, error.code, error.message);
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'fail', job, code: error.code || 'YT_FAILED' }));
    }
  });
}
connect();
