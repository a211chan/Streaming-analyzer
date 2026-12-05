/*
 * Streaming Analyzer — HLS コレクターの定義（ISOLATED world / 拡張ページ）
 *
 * docs/architecture.md §3.2 の契約に沿う。表示項目・しきい値・sanitize・
 * 行の組み立て・レポート判定は #7 で旧 HLS-analyzer から移植する。
 */
(() => {
  globalThis.SA.registry.register({
    id: 'hls',
    label: 'HLS',
    defaults: {
      fields: {},
      thresholds: {},
    },
    /** MAIN world から来た値を既知の形に作り直す。#7 で実装するまでは何も通さない */
    sanitize(_raw) {
      return null;
    },
  });
})();
