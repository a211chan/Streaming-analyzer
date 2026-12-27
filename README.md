# Streaming Analyzer

視聴中のページの上に小窓（HUD）を重ね、配信の品質メトリクスをリアルタイム表示する Chrome 拡張。表示中のページが **WebRTC か HLS かを自動判定**して解析を始める。

[WebRTC Analyzer](https://github.com/a211chan/WebRTC-analyzer) と [HLS Analyzer](https://github.com/a211chan/HLS-analyzer) を統合したもの（v2.0.0 から）。

> 開発中。進め方は [Issues](https://github.com/a211chan/Streaming-analyzer/issues) とマイルストーン（Step 1〜4）、設計は [docs/architecture.md](docs/architecture.md) を参照。

## 旧 WebRTC Analyzer / HLS Analyzer からの移行

拡張機能の ID が違うため、旧版の設定と計測履歴は自動では引き継がれない。

1. 旧版で残したい計測履歴があれば、旧版の設定画面「保存済みの履歴」から CSV / JSON で書き出しておく（Streaming Analyzer には読み込めない。履歴は既定で 24 時間で消える）
2. Streaming Analyzer をインストールする
3. 旧版を無効にするか削除する（両方が動くと、同じページに小窓が 2 つ出る）
4. 旧版の設定を既定値から変えていた場合だけ、Streaming Analyzer の設定画面で入れ直す

| 旧版の設定 | Streaming Analyzer の設定画面 |
|---|---|
| 起動（表示 ON/OFF・自動起動・表示先） | 「起動」 |
| 一般（更新間隔・スパークライン・倍率・履歴・アラート） | 「一般」（WebRTC と HLS で共通） |
| ログウィンドウ（WebRTC のみ） | 「ログウィンドウ」（HLS でも使える） |
| 表示項目・しきい値 | 「WebRTC」「HLS」の節（項目名と既定値は旧版と同じ） |
| 品質レポートの作成者・まとめ方・裏タブ・章 | 「品質レポート（PDF）」（共通） |
| 品質レポートの題名・グラフ | 「WebRTC」「HLS」の節 |

既定値で旧版と違うのは HLS だけで、stall・フリーズ・HTTP エラーを直近 60 秒の回数で判定するようになり、HTTP エラーの重大値が 1 件から 3 件になった（#22）。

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
| `http://localhost:8732/test/hls-player.html` | hls.js で3段ビットレートの HLS を再生。`?src=noext` / `byterange` / `fmp4` / `ll`（LL-HLS のライブ）/ `data-ts` / `data-fmp4`（SCTE-35・ID3 入り）で配信形態を切り替え |
| `http://localhost:8732/test/both.html` | HLS と WebRTC を同時に再生（タブ切替の確認） |
| `http://localhost:8732/test/iframe.html` | 別オリジンの iframe 内で HLS と WebRTC を再生 |
| `http://localhost:8732/test/bench.html` | 配信の無いページで fetch / XHR の負荷を比べる |

## パッケージ

```sh
./scripts/package.sh   # dist/streaming-analyzer-<version>.zip
```

## ライセンス

MIT。`test/vendor/` の hls.js は Apache-2.0（[test/vendor/README.md](test/vendor/README.md)）。
