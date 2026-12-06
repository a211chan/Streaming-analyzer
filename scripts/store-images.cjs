// Chrome ウェブストア用の画像を store/images/ に作る。
// 前提: `python3 test/serve.py`（http://localhost:8732/）と `./test/make-stream.sh` 済みであること。
// 使い方: node scripts/store-images.cjs
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'store/images');
const base = 'http://localhost:8732/test/';
const size = { width: 1280, height: 800 };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// 検証用の説明文・ログを隠し、見出しだけを残す（ストア向けの見た目にする）
const tidy = (pg, title) => pg.evaluate((t) => {
  document.querySelector('h1').textContent = t;
  for (const el of document.querySelectorAll('body > p, #log, .note')) {
    if (!el.querySelector('video')) el.style.display = 'none';
  }
}, title);

async function tiles(browser) {
  const icon = fs.readFileSync(path.join(root, 'store/src/icon.svg'), 'utf8');
  const tile = (w, h, iconPx, titlePx, subPx) => `<!doctype html><meta charset="utf-8">
    <style>
      body{margin:0;width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:center;
        background:radial-gradient(circle at 30% 20%,#1c2430,#0d1117 70%);color:#e6edf3;
        font-family:"Noto Sans JP","Noto Sans CJK JP",system-ui,sans-serif}
      .wrap{display:flex;flex-direction:${w > 1000 ? 'row' : 'column'};align-items:center;gap:${w > 1000 ? 56 : 14}px;text-align:${w > 1000 ? 'left' : 'center'}}
      svg{width:${iconPx}px;height:${iconPx}px}
      h1{margin:0;font-size:${titlePx}px;font-weight:800;letter-spacing:.01em}
      p{margin:${w > 1000 ? 16 : 8}px 0 0;font-size:${subPx}px;color:#9da7b3}
      .tags{margin-top:${w > 1000 ? 22 : 10}px;display:flex;gap:10px;justify-content:${w > 1000 ? 'flex-start' : 'center'}}
      .tags span{font-size:${subPx * 0.85}px;padding:3px 12px;border-radius:999px;border:1px solid #30363d}
      .rtc{color:#60a5fa}.hls{color:#f97316}
    </style>
    <div class="wrap">${icon}<div><h1>Streaming Analyzer</h1>
      <p>配信の品質をページ上でリアルタイム表示</p>
      <div class="tags"><span class="rtc">WebRTC</span><span class="hls">HLS</span></div></div></div>`;
  const pg = await browser.newPage();
  for (const [name, w, h, a, b, c] of [['promo-small-440x280', 440, 280, 96, 34, 15], ['promo-marquee-1400x560', 1400, 560, 260, 84, 30]]) {
    await pg.setViewportSize({ width: w, height: h });
    await pg.setContent(tile(w, h, a, b, c));
    await pg.screenshot({ path: path.join(out, name + '.png') });
  }
  await pg.close();
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  await tiles(browser);
  await browser.close();

  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync('/tmp/sa-store-'), {
    channel: 'chromium', headless: true, viewport: size,
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
  });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  await wait(1200);
  await sw.evaluate(() => chrome.storage.local.set({ enabled: true }));
  const id = sw.url().split('/')[2];

  // 1. WebRTC と HLS を同時に使うページ（タブ表示）
  const both = await ctx.newPage();
  await both.goto(base + 'both.html');
  await wait(15000);
  await tidy(both, 'WebRTC と HLS を同時に使うページ — タブで切り替え');
  await both.screenshot({ path: path.join(out, 'screenshot-1-hud.png') });

  // 2. HLS の再生ページ
  const hls = await ctx.newPage();
  await hls.goto(base + 'hls-player.html');
  await wait(40000);
  await tidy(hls, 'HLS の再生品質（バリアント・バッファ・余裕度・stall）');
  await hls.screenshot({ path: path.join(out, 'screenshot-2-hls.png') });

  // 3. 品質レポート（HLS の再生ページから開く）
  const opened = [];
  ctx.on('page', (p) => opened.push(p));
  if (!(await hls.locator('[data-act="report"]').isVisible())) await hls.locator('[data-act="menu"]').click();
  await hls.locator('[data-act="report"]').click();
  await wait(3000);
  const rep = opened[0];
  await rep.setViewportSize(size);
  await rep.waitForTimeout(1500);
  await rep.screenshot({ path: path.join(out, 'screenshot-3-report.png') });

  // 4. 設定画面
  await both.close(); await hls.close(); await wait(1500);
  const op = await ctx.newPage();
  await op.goto(`chrome-extension://${id}/src/options/options.html`);
  await op.waitForTimeout(1200);
  await op.screenshot({ path: path.join(out, 'screenshot-4-options.png') });

  await ctx.close();
  console.log(fs.readdirSync(out).join('\n'));
})().catch((e) => { console.error(e); process.exit(1); });
