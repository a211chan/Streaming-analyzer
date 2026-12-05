/*
 * Streaming Analyzer — 表示層（ISOLATED world / 全フレーム / document_idle）
 *
 * 小窓（HUD）。検出したプロトコルごとのタブ、行・スパークライン・しきい値色を
 * コレクター定義（SA.registry）から描画する。#3 で旧2拡張の overlay.js から移植する。
 *
 * 雛形の段階では何も描画しない。
 */
(() => {
  'use strict';
  if (globalThis.SA.overlay) return;
  globalThis.SA.overlay = Object.freeze({ ready: false });
})();
