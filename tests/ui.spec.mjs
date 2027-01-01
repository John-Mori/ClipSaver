import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const mockResult = {
  ok: true,
  item: {
    id: '7675708755559959821',
    author: { name: 'Muffin Drama', uniqueId: 'muffindrama_us' },
    desc: 'The orange girl twist - see the banana reveal and the red pulp twist',
    cover: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="720" height="960"%3E%3Crect width="720" height="960" fill="%23f3d4bc"/%3E%3Ccircle cx="360" cy="430" r="190" fill="%23fb6a19"/%3E%3C/svg%3E'
  },
  files: {
    play: '/api/file?id=7675708755559959821&kind=play',
    download: '/api/file?id=7675708755559959821&kind=download',
    music: '/api/file?id=7675708755559959821&kind=music'
  }
};

const liveRun = Boolean(process.env.CLIPSAVER_BASE_URL);
const testVideoUrl = process.env.CLIPSAVER_TEST_URL
  || 'https://www.tiktok.com/@muffindrama_us/video/7675708755559959821';

test('URL貼付から保存ボタン表示まで横にはみ出さない', async ({ page }, testInfo) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });

  if (!liveRun) {
    await page.route('**/api/resolve', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(mockResult)
      });
    });
  }

  await page.goto('/');
  await page.locator('#video-url').fill(testVideoUrl);
  await page.locator('#resolve-button').click();

  await expect(page.locator('#result')).toBeVisible();
  if (liveRun) {
    await expect(page.locator('.save-link').first()).toBeVisible();
    await expect(page.getByRole('link', { name: '動画を保存(ロゴなし)' })).toHaveCount(1);
  } else {
    await expect(page.locator('.save-link')).toHaveCount(2);
    await expect(page.getByRole('link', { name: '動画を保存(ロゴあり)' })).toHaveCount(0);
  }
  await expect(page.locator('#status')).toContainText('取得した');

  const layout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth
  }));
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth);
  expect(errors).toEqual([]);

  const shotDir = resolve(process.cwd(), '_shots');
  await mkdir(shotDir, { recursive: true });
  if (testInfo.project.name === 'iphone-webkit') {
    await page.locator('.download-row').scrollIntoViewIfNeeded();
  }
  await page.screenshot({ path: resolve(shotDir, `${testInfo.project.name}.png`), fullPage: false });
});

test('共有メニュー対応の端末では「写真に保存」から動画ファイルを渡す', async ({ page }) => {
  test.skip(liveRun, '共有メニューは偽物で差し替えるためローカルだけ');
  await page.addInitScript(() => {
    window.__shared = [];
    navigator.canShare = (data) => Array.isArray(data?.files) && data.files.length > 0;
    navigator.share = async (data) => {
      window.__shared.push(data.files.map((f) => ({ name: f.name, type: f.type, size: f.size })));
    };
  });
  await page.route('**/api/resolve', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(mockResult)
  }));
  await page.route('**/api/file?*kind=play*', (route) => route.fulfill({
    status: 200,
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Disposition': 'attachment; filename="muffindrama_us_7675708755559959821.mp4"'
    },
    body: Buffer.alloc(4096, 1)
  }));

  await page.goto('/');
  await page.locator('#video-url').fill(testVideoUrl);
  await page.locator('#resolve-button').click();
  const share = page.getByRole('button', { name: '写真に保存' });
  await expect(share).toBeEnabled();
  await expect(page.getByRole('link', { name: '動画を保存(ロゴなし)' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '音声を保存' })).toHaveCount(1);
  await expect(page.locator('#ios-note')).toContainText('ビデオを保存');
  await share.click();
  const shared = await page.evaluate(() => window.__shared);
  expect(shared).toEqual([[{ name: 'muffindrama_us_7675708755559959821.mp4', type: 'video/mp4', size: 4096 }]]);
});

test('動画の読み込みに失敗したら保存リンクへ切り替える', async ({ page }) => {
  test.skip(liveRun, 'ローカルだけ');
  await page.addInitScript(() => {
    navigator.canShare = () => true;
    navigator.share = async () => {};
  });
  await page.route('**/api/resolve', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(mockResult)
  }));
  await page.route('**/api/file?*kind=play*', (route) => route.fulfill({
    status: 410,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ ok: false, error: { code: 'FILE_EXPIRED' } })
  }));
  await page.goto('/');
  await page.locator('#video-url').fill(testVideoUrl);
  await page.locator('#resolve-button').click();
  await expect(page.getByRole('link', { name: '動画を保存(ロゴなし)' })).toHaveCount(1);
  await expect(page.locator('.share-button')).toHaveCount(0);
  await expect(page.locator('#status')).toContainText('期限が切れた');
});

for (const width of [320, 375, 390, 430, 820, 1280]) {
  test(`見出しは幅${width}pxで1行に収まる`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    const box = await page.evaluate(() => {
      const h1 = document.querySelector('h1');
      const range = document.createRange();
      range.selectNodeContents(h1);
      const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
      const rect = range.getBoundingClientRect();
      return { text: h1.textContent, lines: lines.size, right: rect.right, vw: document.documentElement.clientWidth, fontSize: parseFloat(getComputedStyle(h1).fontSize) };
    });
    expect(box.text).toBe('SNSの動画を、手元へ。');
    expect(box.lines).toBe(1);
    expect(box.right).toBeLessThanOrEqual(box.vw - 12);
    console.log(`h1 width=${width} fontSize=${box.fontSize} right=${Math.round(box.right)}`);
  });
}

for (const width of [320, 390, 1280]) {
  test(`貼り付けと取得は幅${width}pxで同じ行に並ぶ`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    const paste = await page.locator('#paste-button').boundingBox();
    const resolveBox = await page.locator('#resolve-button').boundingBox();
    expect(Math.abs(paste.y - resolveBox.y)).toBeLessThan(2);
    expect(resolveBox.x).toBeGreaterThan(paste.x + paste.width);
    expect(resolveBox.x + resolveBox.width).toBeLessThanOrEqual(width);
  });
}

const xMock = {
  ok: true,
  strategy: 'X-syndication',
  source: 'x',
  item: {
    id: '943590594491772928',
    author: { name: 'Marshall Mathers', uniqueId: 'Eminem' },
    desc: 'test',
    cover: mockResult.item.cover,
    sourceUrl: 'https://x.com/Eminem/status/943590594491772928'
  },
  files: {
    play: '/api/file?id=943590594491772928&kind=x&u=a1',
    videos: [
      { label: '動画 1280x720', url: '/api/file?id=943590594491772928&kind=x&u=a1', group: 1, best: true },
      { label: '動画 640x360', url: '/api/file?id=943590594491772928&kind=x&u=a2', group: 1, best: false },
      { label: '動画 320x180', url: '/api/file?id=943590594491772928&kind=x&u=a3', group: 1, best: false }
    ],
    photos: [{ label: '画像を保存', url: '/api/file?id=943590594491772928&kind=x&u=p1' }]
  }
};

for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
  test(`Xの投稿は最高画質+ほかの画質+画像を並べる(幅${size.width}px)`, async ({ page }) => {
    test.skip(liveRun, 'ローカルだけ');
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize(size);
    await page.route('**/api/resolve', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(xMock)
    }));
    await page.goto('/');
    await page.locator('#video-url').fill('https://x.com/Eminem/status/943590594491772928');
    await page.locator('#resolve-button').click();
    await expect(page.locator('#result')).toBeVisible();
    await expect(page.getByRole('link', { name: '動画を保存(最高画質)' })).toHaveCount(1);
    await expect(page.locator('#more-row .save-link')).toHaveCount(3);
    await expect(page.getByRole('link', { name: '動画 640x360' })).toHaveCount(1);
    await expect(page.getByRole('link', { name: '画像を保存' })).toHaveCount(1);
    await expect(page.getByRole('link', { name: '動画 1280x720' })).toHaveCount(0);
    const layout = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect(layout.sw).toBeLessThanOrEqual(layout.cw);
    expect(errors).toEqual([]);
    if (size.width === 390) {
      await page.locator('#more-row').scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(process.cwd(), '_shots', 'x-390.png'), fullPage: false });
    }
  });
}

test('Xの画像だけの投稿は画像保存を主ボタンに置く', async ({ page }) => {
  test.skip(liveRun, 'ローカルだけ');
  await page.route('**/api/resolve', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ ...xMock, files: { videos: [], photos: [{ label: '画像1を保存', url: '/api/file?x=1' }, { label: '画像2を保存', url: '/api/file?x=2' }] } })
  }));
  await page.goto('/');
  await page.locator('#video-url').fill('https://x.com/Eminem/status/943590594491772928');
  await page.locator('#resolve-button').click();
  await expect(page.locator('#download-row .save-link')).toHaveCount(1);
  await expect(page.locator('#more-row .save-link')).toHaveCount(1);
  await expect(page.locator('#status')).toContainText('取得した');
});

const igFile = (name) => `/api/file?id=Chunk8-jurw&kind=ig&u=${name}`;
const igMock = (videos, photos) => ({
  ok: true,
  strategy: 'IG-page',
  source: 'instagram',
  item: { ...mockResult.item, id: 'Chunk8-jurw', sourceUrl: 'https://www.instagram.com/p/Chunk8-jurw/' },
  files: { ...(videos[0] ? { play: videos[0].url } : {}), videos, photos }
});

for (const width of [320, 390, 1280]) {
  test(`Instagramの複数枚の投稿は動画と画像を全部並べる(幅${width}px)`, async ({ page }) => {
    test.skip(liveRun, 'ローカルだけ');
    await page.setViewportSize({ width, height: 844 });
    await page.route('**/api/resolve', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(igMock(
        [{ label: '動画1を保存', url: igFile('v1'), group: 1, best: true }, { label: '動画2を保存', url: igFile('v2'), group: 2, best: true }],
        [{ label: '画像を保存', url: igFile('p1') }]
      ))
    }));
    await page.goto('/');
    await page.locator('#video-url').fill('https://www.instagram.com/reel/Chunk8-jurw/');
    await page.locator('#resolve-button').click();
    await expect(page.locator('#download-row .save-link')).toHaveText(['動画1を保存', '動画2を保存']);
    await expect(page.locator('#more-row .save-link')).toHaveText(['画像を保存']);
    const layout = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect(layout.sw).toBeLessThanOrEqual(layout.cw);
  });
}

test('Instagramの見られない投稿は理由を出す', async ({ page }) => {
  test.skip(liveRun, 'ローカルだけ');
  await page.route('**/api/resolve', (route) => route.fulfill({
    status: 404,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ ok: false, error: { code: 'IG_UNAVAILABLE', message: 'x' } })
  }));
  await page.goto('/');
  await page.locator('#video-url').fill('https://www.instagram.com/p/AAAAAAAAAAA/');
  await page.locator('#resolve-button').click();
  await expect(page.locator('#status')).toContainText('非公開');
});

const ytMock = {
  ok: true,
  strategy: 'YT-relay',
  source: 'youtube',
  item: { ...mockResult.item, id: 'vojaldr9SAk', sourceUrl: 'https://www.youtube.com/watch?v=vojaldr9SAk' },
  files: { play: '/api/file?id=vojaldr9SAk&kind=yt' }
};

test('YouTubeは初回だけ合言葉を聞き、用意ができるまで待って保存できる', async ({ page }, testInfo) => {
  test.skip(liveRun, 'ローカルだけ');
  const phone = testInfo.project.name === 'iphone-webkit';
  await page.addInitScript((share) => {
    window.__shared = [];
    navigator.canShare = () => share;
    navigator.share = async (data) => { window.__shared.push(data.files.map((f) => [f.name, f.size])); };
  }, phone);
  const sent = [];
  await page.route('**/api/resolve', (route) => {
    const body = route.request().postDataJSON();
    sent.push(body.pass);
    return body.pass === 'aikotoba'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ytMock) })
      : route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'YT_PASS', message: 'x' } }) });
  });
  let asked = 0;
  await page.route('**/api/file?*', (route) => {
    asked += 1;
    return asked === 1
      ? route.fulfill({ status: 202, contentType: 'application/json', body: '{"ok":true,"pending":true}' })
      : route.fulfill({ status: 200, contentType: 'video/mp4', body: Buffer.alloc(2048) });
  });
  const get = async () => {
    await page.locator('#video-url').fill('https://youtube.com/shorts/vojaldr9SAk');
    await page.locator('#resolve-button').click();
  };
  await page.goto('/');
  await expect(page.locator('#pass-row')).toBeHidden();
  await get();
  await expect(page.locator('#status')).toContainText('合言葉');
  await page.locator('#pass-input').fill('chigau');
  await page.locator('#resolve-button').click();
  await expect(page.locator('#status')).toContainText('通らなかった');
  await page.locator('#pass-input').fill('aikotoba');
  await page.locator('#resolve-button').click();
  await expect(page.locator('#pass-row')).toBeHidden();
  if (phone) {
    const save = page.getByRole('button', { name: '写真に保存' });
    await expect(save).toBeEnabled();
    await save.click();
    expect(await page.evaluate(() => window.__shared)).toEqual([[['vojaldr9SAk.mp4', 2048]]]);
  } else {
    const save = page.locator('#download-row a.save-link');
    await expect(save).toHaveText('動画を保存');
    const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
    expect(download.suggestedFilename()).toBe('vojaldr9SAk.mp4');
  }
  expect(asked).toBe(2);
  await page.reload();
  await get();
  await expect(page.locator('#status')).toContainText('取得した');
  expect(sent).toEqual([undefined, 'chigau', 'aikotoba', 'aikotoba']);
});

test('取得係のPCにつながらない時は、そのことを伝える', async ({ page }) => {
  test.skip(liveRun, 'ローカルだけ');
  await page.route('**/api/resolve', (route) => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, error: { code: 'YT_OFFLINE', message: 'x' } })
  }));
  await page.goto('/');
  await page.locator('#video-url').fill('https://youtu.be/vojaldr9SAk');
  await page.locator('#resolve-button').click();
  await expect(page.locator('#status')).toContainText('取得係のPCにつながらなかった');
  const layout = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(layout.sw).toBeLessThanOrEqual(layout.cw);
});

test('「消す」で欄の文字だけが消え、取得結果は残る', async ({ page }) => {
  test.skip(liveRun, '取得結果を偽物で差し替えるためローカルだけ');
  await page.route('**/api/resolve', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(mockResult)
  }));
  await page.goto('/');
  const input = page.locator('#video-url');
  const clear = page.locator('#clear-button');
  await expect(clear).toBeDisabled();

  await input.fill('これはURLではない文字');
  await expect(clear).toBeEnabled();
  await clear.click();
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(clear).toBeDisabled();

  await input.fill(testVideoUrl);
  await page.locator('#resolve-button').click();
  await expect(page.locator('#result')).toBeVisible();
  await clear.click();
  await expect(input).toHaveValue('');
  await expect(page.locator('#result')).toBeVisible();

  // 3つのボタンが同じ段に並び、画面からはみ出さない
  const boxes = await page.locator('.input-row button').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().toJSON()));
  expect(boxes).toHaveLength(3);
  expect(new Set(boxes.map((b) => Math.round(b.top))).size).toBe(1);
  expect(Math.max(...boxes.map((b) => b.right))).toBeLessThanOrEqual(page.viewportSize().width);
});

test('「貼り付け」で入れた文字も「消す」で消せる', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => ' https://x.com/a/status/1 ' } });
  });
  await page.goto('/');
  await page.locator('#paste-button').click();
  await expect(page.locator('#video-url')).toHaveValue('https://x.com/a/status/1');
  await page.locator('#clear-button').click();
  await expect(page.locator('#video-url')).toHaveValue('');
});

const manyVideosMock = {
  ...xMock,
  item: { ...xMock.item, desc: '1行目 & <記号>\n\n3行目 https://example.com/a?b=1&c=2 #タグ' },
  files: {
    play: '/api/file?id=1&kind=x&u=v1a',
    videos: [
      { label: '動画1 720x720', url: '/api/file?id=1&kind=x&u=v1a', group: 1, best: true },
      { label: '動画1 540x540', url: '/api/file?id=1&kind=x&u=v1b', group: 1, best: false },
      { label: '動画2 720x720', url: '/api/file?id=1&kind=x&u=v2a', group: 2, best: true },
      { label: '動画2 540x540', url: '/api/file?id=1&kind=x&u=v2b', group: 2, best: false },
      { label: 'GIF3 標準', url: '/api/file?id=1&kind=x&u=v3a', group: 3, best: true }
    ],
    photos: []
  }
};

async function openManyVideos(page, failing = '') {
  await page.addInitScript(() => {
    window.__shared = [];
    navigator.canShare = (data) => Array.isArray(data?.files) && data.files.length > 0;
    navigator.share = async (data) => { window.__shared.push(data.files.map((f) => [f.name, f.size])); };
  });
  await page.route('**/api/resolve', (route) => route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(manyVideosMock) }));
  await page.route('**/api/file?*', (route) => {
    const u = new URL(route.request().url()).searchParams.get('u');
    if (u === failing) return route.fulfill({ status: 410, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'FILE_EXPIRED' } }) });
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Disposition': `attachment; filename="${u}.mp4"` }, body: Buffer.alloc(1000 + Number(u[1]), 1) });
  });
  await page.goto('/');
  await page.locator('#video-url').fill('https://x.com/Eminem/status/943590594491772928');
  await page.locator('#resolve-button').click();
  await expect(page.locator('#result')).toBeVisible();
}

for (const width of [320, 390, 1280]) {
  test(`動画が複数の投稿は同じ保存ボタンを並べ、それぞれの動画を渡す(幅${width}px)`, async ({ page }) => {
    test.skip(liveRun, 'ローカルだけ');
    await page.setViewportSize({ width, height: 844 });
    await openManyVideos(page);
    const buttons = page.locator('#download-row .share-button');
    await expect(buttons).toHaveText(['動画1を保存', '動画2を保存', 'GIF3を保存']);
    for (const index of [1, 0, 2]) {
      await expect(buttons.nth(index)).toBeEnabled();
      await buttons.nth(index).click();
    }
    expect(await page.evaluate(() => window.__shared)).toEqual([[['v2a.mp4', 1002]], [['v1a.mp4', 1001]], [['v3a.mp4', 1003]]]);
    await expect(page.locator('#more-row .save-link')).toHaveText(['動画1 540x540', '動画2 540x540']);
    const look = await buttons.evaluateAll((nodes) => nodes.map((n) => {
      const c = getComputedStyle(n);
      return { color: c.backgroundColor, height: n.offsetHeight, top: n.offsetTop };
    }));
    expect(new Set(look.map((b) => b.color))).toEqual(new Set(['rgb(251, 106, 25)']));
    expect(new Set(look.map((b) => b.height)).size).toBe(1);
    if (width >= 390) expect(look[0].top).toBe(look[1].top);
    const layout = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    expect(layout[0]).toBeLessThanOrEqual(layout[1]);
  });
}

test('複数のうち1本だけ読み込めない時は、その場所だけ保存リンクに替わる', async ({ page }) => {
  test.skip(liveRun, 'ローカルだけ');
  await openManyVideos(page, 'v2a');
  await expect(page.locator('#download-row > *')).toHaveText(['動画1を保存', '動画2を保存', 'GIF3を保存']);
  await expect(page.locator('#download-row > .save-link')).toHaveText(['動画2を保存']);
  await expect(page.locator('#download-row > .share-button')).toHaveCount(2);
  await expect(page.locator('#status')).toContainText('動画2: ');
});

for (const denied of [false, true]) {
  test(`「本文をコピー」で本文が丸ごと入る(${denied ? '許可なしの予備経路' : '通常'})`, async ({ page }) => {
    test.skip(liveRun, 'ローカルだけ');
    await page.addInitScript((deny) => {
      window.__copied = null;
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { if (deny) throw new Error('denied'); window.__copied = t; } } });
      document.execCommand = (name) => {
        const el = document.activeElement;
        window.__copied = name === 'copy' ? el.value.slice(el.selectionStart, el.selectionEnd) : null;
        return true;
      };
    }, denied);
    await openManyVideos(page);
    const copy = page.locator('#copy-button');
    await expect(copy).toHaveText('本文をコピー');
    await copy.click();
    await expect(copy).toHaveText('コピーした');
    expect(await page.evaluate(() => window.__copied)).toBe(manyVideosMock.item.desc);
    await expect(copy).toHaveText('本文をコピー');
  });
}

test('本文が無い投稿ではコピーのボタンを出さない', async ({ page }) => {
  test.skip(liveRun, 'ローカルだけ');
  await page.route('**/api/resolve', (route) => route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ...xMock, item: { ...xMock.item, desc: '' } }) }));
  await page.goto('/');
  await page.locator('#video-url').fill('https://x.com/Eminem/status/943590594491772928');
  await page.locator('#resolve-button').click();
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#copy-button')).toBeHidden();
});
