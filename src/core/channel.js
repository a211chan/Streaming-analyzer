/*
 * Streaming Analyzer — メッセージの約束事（docs/architecture.md §4.2）
 *
 * コンテンツスクリプトは ES Modules を使えないので globalThis.SA に置く。
 * 同一フレームに複数エントリから注入されるため、先頭で二重定義を避ける。
 *
 * MAIN world（collectors/<id>/inject.js）はページと同居しており globalThis.SA を
 * 共有できない（共有するとページから書き換えられる）ため、同じ値を各 inject.js に
 * 直書きしている。ここを変えるときは inject.js 側も合わせること。
 */
(() => {
  const SA = (globalThis.SA ||= {});
  if (SA.channel) return;

  SA.channel = Object.freeze({
    /** window.postMessage / chrome.runtime.sendMessage で共通のチャネル名 */
    NAME: 'streaming-analyzer',
    /** メッセージ上のチャネル名のキー */
    KEY: '__saChannel',
    /** MAIN → ISOLATED / ISOLATED → SW のメッセージ種別 */
    TYPES: Object.freeze(['hello', 'detected', 'stats', 'config']),
  });
})();
