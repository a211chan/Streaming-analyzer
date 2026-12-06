/*
 * 配信の無いページで、拡張のフック（fetch / XHR の差し替え）がどれだけ時間を足すかを測る。
 * 取得するのは JSON（HLS と無関係の Content-Type）。拡張はヘッダを1回見るだけで計測しないはず。
 */
(() => {
  const N = 300;
  const url = 'bench.json';
  const log = (m) => (document.getElementById('log').textContent = m);

  async function viaFetch() {
    const t0 = performance.now();
    for (let i = 0; i < N; i++) await (await fetch(`${url}?f=${i}`)).text();
    return (performance.now() - t0) / N;
  }

  function viaXhr() {
    return new Promise((resolve) => {
      const t0 = performance.now();
      let i = 0;
      const next = () => {
        if (i >= N) return resolve((performance.now() - t0) / N);
        const x = new XMLHttpRequest();
        x.open('GET', `${url}?x=${i++}`);
        x.onloadend = next;
        x.send();
      };
      next();
    });
  }

  /** 同期の呼び出しコストだけ（ネットワークを待たない）: fetch を呼んで Promise を受け取るまで */
  function callCost() {
    const M = 2000;
    const t0 = performance.now();
    const ps = [];
    for (let i = 0; i < M; i++) ps.push(fetch(`data:application/json,${i}`));
    const us = ((performance.now() - t0) / M) * 1000;
    return Promise.all(ps).then(() => us);
  }

  async function run() {
    log('計測中…');
    // 1回目は接続の確立やキャッシュの温まりで遅いので捨てる
    await viaFetch();
    const fetchMs = await viaFetch();
    const xhrMs = await viaXhr();
    const callUs = await callCost();
    const hooked = window.fetch.toString().indexOf('[native code]') < 0;
    window.__bench = { fetchMs, xhrMs, callUs, hooked };
    log(
      `fetch:  ${fetchMs.toFixed(3)} ms / 回（${N} 回）\n` +
        `XHR:    ${xhrMs.toFixed(3)} ms / 回（${N} 回）\n` +
        `fetch() 呼び出しのみ: ${callUs.toFixed(2)} µs / 回\n` +
        `fetch が差し替えられているか: ${hooked ? 'はい（拡張あり）' : 'いいえ（拡張なし）'}`
    );
  }

  document.getElementById('run').addEventListener('click', run);
})();
