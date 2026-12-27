# Changelog

## [Unreleased]

### 追加
- HLS の重畳データのチェック: セグメント（MPEG-TS / fMP4 の emsg / 音声のみ）とプレイリスト（`#EXT-X-DATERANGE`・`#EXT-X-CUE-OUT` / `IN`）から SCTE-35 と ID3 を読み、件数・OUT / IN・直近の信号・CRC の異常を小窓・書き出し・レポートに出す。KLV・DVB字幕・文字放送は有無だけを表示。解析は `src/collectors/hls/data.js`、検証用の配信は `test/make-data-stream.py`。ID3 の値は記録しない
- LL-HLS 対応（#11）: `#EXT-X-PART` の部分セグメントを索引に入れ、余裕度をその尺で計算する。`#EXT-X-PRELOAD-HINT` で先に要求した取得は、出来上がるまでの待ち時間を除いてヘッダ到着からの時間で測る（待ち時間は `segment_wait_ms` 列）。ブロッキング再読込の `_HLS_msn` / `_HLS_part` / `_HLS_skip` を落とした URL でプレイリストを照合し、差分更新（`#EXT-X-SKIP`）は前回の一覧に重ねる。小窓は `LL-HLS` と表示し、ライブ遅延をサーバーの目標遅延（`PART-HOLD-BACK`）と並べる。列 `part_target_sec` / `target_latency_sec` / `segment_wait_ms` を追加。目標遅延が示された配信（LL-HLS など）では、バッファ長のしきい値を目標遅延の半分（警告）・4分の1（重大）までに下げて判定する（小窓とレポート）。検証用に `test/serve.py` の `/hls/ll/`（擬似ライブ）と `hls-player.html?src=ll` を追加
- 旧拡張からの移行（#9）: README に移行手順と旧版の設定の対応表を追加。`store/LISTING.md` に旧 2 拡張のストア説明へ足す案内文を追加（旧版の最終版は出さない）
- ストア申請の準備（#10）: プライバシーポリシー（`PRIVACY.md`）を両プロトコル向けに書き直し。提出メモ `store/LISTING.md`（詳細説明・単一用途・権限の正当化・データ使用の申告・審査用テスト手順・提出前の確認）と、ストア画像（スクリーンショット 4 枚・プロモーションタイル 2 枚、`node scripts/store-images.cjs` で再生成）を追加。アイコンを WebRTC（青・緑）と HLS（黄・橙）の 4 本の棒に変更
- 品質レポートの共通化（#5）: 印刷用レポート（ブラウザの「PDFに保存」）を `src/report/` に統合。章の枠組み・グラフ・判定の小道具は共通部品（`report-lib.js`）、判定と章の中身はコレクター側（`collectors/webrtc/report.js` の受信・送信、`collectors/hls/report.js` の再生）。小窓・ログウィンドウの ⋯ と、設定画面の保存済みの履歴から開ける。設定画面に「品質レポート（PDF）」の節と、プロトコルごとの題名・グラフの選択を追加
- 自動判定の確認（#8）: 配信の無いページの負荷と iframe 内の配信を計測し、`docs/architecture.md` §4.5 に記録。検証ページ `test/bench.html`（fetch / XHR の負荷）と `test/iframe.html`（別オリジンの iframe）を追加
- AI 用プロンプトの調整（#20）: 既定では配信品質の分析だけを依頼し、ツール自体への論評はさせない。設定「開発者向け: ツール自体の計測・集計の問題点も挙げさせる」で4つ目の質問を追加できる。ブラウザ名を実際の名前（Brave など）で出す
- 集計の修正（#21, #22）: 要約に最小値・p5 を追加し、低いほど悪い指標は下側の裾を表に出す。WebRTC の fps は表示中の行だけで要約。HLS は `segment_seq` 列を追加し、余裕度をセグメント単位・再生中のみで要約。stall / フリーズ / HTTP エラーは直近60秒の回数で判定し、HTTP エラーの crit を 3 件に
- HLS コレクター（#7）: 旧 HLS-analyzer の収集層（fetch / XHR ラップ、`.m3u8` 解析、`<video>` 観測）・検証・小窓の表示・CSV / JSON の列を移植。プレイリストを解析できた時点で検出する。AI 向けの説明（`collectors/hls/ai.js`）を追加。検証ページ `test/both.html`（WebRTC と HLS の同時再生）を追加
- ログウィンドウ（#4）: 小窓の ⧉ または「表示先: ログウィンドウ」で開く別ウィンドウ（`src/logwin/`）。ディスプレイ・置き場所・大きさを設定でき、手で動かした位置を記憶する。開いている間はページ内の小窓を消し、描画結果を映す。WebRTC / HLS 両方のタブ切替・保存・クリアもログウィンドウから操作できる。⧉ を Picture-in-Picture にする設定も残した
- リポジトリ雛形（#2）: manifest（MV3, v2.0.0）、共通コア（`SA.channel` / `SA.config` / `SA.registry`）、WebRTC / HLS コレクターの枠、Service Worker（表示ON/OFF・自動起動・バッジ）、最小の設定画面、検証ページ、パッケージスクリプト
- 履歴の保存と CSV / JSON 出力（#4）: `src/core/export.js`。保存キーは `sa:` 接頭辞、セッションはページ × プロトコル単位。小窓の ⋯ から開いているタブのプロトコルを書き出す
- 設定画面（#4）: バージョン・更新確認、起動、一般（間隔・スパークライン・倍率・履歴・保存・アラート）、プロトコル別の節（解析の対象・表示項目・しきい値）、保存済みの履歴（種類列、CSV / JSON はプロンプト付き、選択削除）
- 出力に AI 向けの分析依頼プロンプトを同梱（PR #16 の要望）: JSON は `{ format, prompt, thresholds, columns, rows }` の形、CSV は同名の `.prompt.md` を一緒に保存。いまのしきい値と実測の分布（p50 / p95 / 最大 / 超過件数）と列の説明を含む
- 小窓の共通化（#3）: 枠（ドラッグ・折りたたみ・倍率・PiP・全画面対応）を `src/content/overlay.js`、整形・スパークライン・しきい値判定を `src/core/hud-kit.js` に集約。WebRTC の本文描画は `collectors/webrtc/view.js`。WebRTC / HLS を両方検出したときのタブ切替
- WebRTC コレクター（#6）: `RTCPeerConnection` の Proxy ラップ + `getStats()` 収集と検証（sanitize）を移植。映像・音声のストリームを見たときだけ検出する。検証ページ `test/webrtc-datachannel.html` を追加
- アーキテクチャ設計（#1）: `docs/architecture.md`
