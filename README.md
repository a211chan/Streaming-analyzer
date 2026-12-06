# Streaming Analyzer

視聴中のページの上に小窓（HUD）を重ね、配信の品質メトリクスをリアルタイム表示する Chrome 拡張。表示中のページが **WebRTC か HLS かを自動判定**して解析を始める。

[WebRTC Analyzer](https://github.com/a211chan/WebRTC-analyzer) と [HLS Analyzer](https://github.com/a211chan/HLS-analyzer) を統合したもの（v2.0.0 から）。

> 開発中。進め方は [Issues](https://github.com/a211chan/Streaming-analyzer/issues) とマイルストーン（Step 1〜4）、設計は [docs/architecture.md](docs/architecture.md) を参照。

## 構成

```
src/
  core/          プロトコルに依存しない部品（channel / config / registry、今後 overlay・history・export）
  collectors/
    webrtc/      inject.js（MAIN world の収集層）と def.js（表示・しきい値・sanitize）
    hls/
  content/       bridge.js（中継層）、overlay.js（小窓）
  bg/sw.js       Service Worker
  options/       設定画面
test/            検証ページとローカルサーバ
scripts/         パッケージ作成
```

ビルド工程は持たない（PR #12 で決定）。コンテンツスクリプト間は `globalThis.SA` で受け渡す。

## ソースから読み込む

1. Chrome で `chrome://extensions` を開く
2. 右上の「デベロッパーモード」を ON
3. 「パッケージ化されていない拡張機能を読み込む」→ このフォルダを選択

## 検証ページ

```sh
./test/make-stream.sh        # HLS の検証用ストリームを生成（要 ffmpeg、初回のみ）
python3 test/serve.py 8732   # キャッシュ無効の静的サーバ
```

| ページ | 内容 |
|---|---|
| `http://localhost:8732/test/webrtc-loopback.html` | canvas → RTCPeerConnection ループバック（カメラ不要） |
| `http://localhost:8732/test/webrtc-datachannel.html` | DataChannel のみ。WebRTC として検出されないことの確認用 |
| `http://localhost:8732/test/hls-player.html` | hls.js で3段ビットレートの HLS を再生 |
| `http://localhost:8732/test/both.html` | HLS と WebRTC を同時に再生（タブ切替の確認） |
| `http://localhost:8732/test/iframe.html` | 別オリジンの iframe 内で HLS と WebRTC を再生 |
| `http://localhost:8732/test/bench.html` | 配信の無いページで fetch / XHR の負荷を比べる |

## パッケージ

```sh
./scripts/package.sh   # dist/streaming-analyzer-<version>.zip
```

## ライセンス

MIT。`test/vendor/` の hls.js は Apache-2.0（[test/vendor/README.md](test/vendor/README.md)）。
