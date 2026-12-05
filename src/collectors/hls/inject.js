/*
 * Streaming Analyzer — HLS コレクター 収集層（MAIN world / 全フレーム / document_start）
 *
 * 手段: fetch / XMLHttpRequest ラップ + .m3u8 解析 + <video> 観測
 * 旧 HLS-analyzer の src/inject/patch.js を #7 で移植する。
 *
 * 自動判定（#8, docs/architecture.md §4）のため、フックは常に入れておき、
 * シグナルが来るまでは何も送らない。
 */
(() => {
  'use strict';

  // 二重注入ガード（拡張の再読み込み時など）
  if (window.__SA_HLS__) return;
  window.__SA_HLS__ = true;

  /** src/core/channel.js と同じ値。MAIN world では globalThis.SA を共有しない */
  // eslint-disable-next-line no-unused-vars
  const CHANNEL = 'streaming-analyzer';
  // eslint-disable-next-line no-unused-vars
  const PROTOCOL = 'hls';
})();
