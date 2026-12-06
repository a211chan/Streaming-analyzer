/*
 * Streaming Analyzer — 中継層（ISOLATED world / 全フレーム / document_start）
 *
 * 双方向の橋渡し（旧2拡張の bridge.js を共通化したもの）。
 *   上り: MAIN world の collectors/<id>/inject.js が postMessage したメトリクス → SW
 *   下り: chrome.storage の設定（間隔）→ MAIN world の inject.js
 *
 * MAIN world はページのスクリプトと同居しており、event.source === window は
 * 偽装できる。届いた値はコレクターの sanitize() で必ず作り直し、以降の層には
 * 既知の形しか流さない。
 */
(() => {
  'use strict';

  const { NAME, KEY } = globalThis.SA.channel;
  const registry = globalThis.SA.registry;

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data[KEY] !== NAME) return;
    if (typeof data.protocol !== 'string' || !registry.has(data.protocol)) return;

    // inject.js が先に立ち上がっていた場合の設定要求
    if (data.type === 'hello') {
      pushConfig();
      return;
    }

    if (data.type !== 'detected' && data.type !== 'stats') return;

    const def = registry.get(data.protocol);
    const payload = data.type === 'stats' ? def.sanitize(data.payload) : null;
    if (data.type === 'stats' && payload == null) return;

    try {
      chrome.runtime.sendMessage({
        [KEY]: NAME,
        protocol: def.id,
        type: data.type,
        payload,
        // 複数フレームの計測を区別するためのラベル。about:blank / blob: では host が空になる
        host: (location.host || location.protocol || 'frame').slice(0, 64),
      });
    } catch {
      // 拡張の再読み込み後は古いコンテンツスクリプトの文脈が無効になる
    }
  });

  async function pushConfig() {
    let intervalMs;
    try {
      ({ intervalMs } = await globalThis.SA.config.load());
    } catch {
      return;
    }
    // 宛先は同じウィンドウの MAIN world。ページからも読めるので設定値以外は載せない
    window.postMessage({ [KEY]: NAME, type: 'config', intervalMs }, location.origin === 'null' ? '*' : location.origin);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.intervalMs) pushConfig();
  });
  pushConfig();
})();
