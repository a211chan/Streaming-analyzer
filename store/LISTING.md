# Chrome ウェブストア 提出メモ（Streaming Analyzer 2.0.0）

旧「WebRTC Analyzer」「HLS Analyzer」を 1 つにまとめた新しいアイテムとして出す。
旧 2 本の公開停止は、この拡張が公開されたあとに行う（#9）。

## 基本情報
- 名前: Streaming Analyzer
- 概要（manifest の description, 132 文字以内）: 視聴中のページが WebRTC か HLS かを自動判定し、配信の品質メトリクスを小窓にリアルタイム表示します。
- カテゴリ: デベロッパーツール
- 言語: 日本語
- プライバシーポリシー URL: https://github.com/a211chan/Streaming-analyzer/blob/main/PRIVACY.md
  （リポジトリが private のままだと審査担当者が開けない。提出前に public にするか、同じ文面を GitHub Pages など公開の場所に置く）
- パッケージ: `./scripts/package.sh` → `dist/streaming-analyzer-2.0.0.zip`

## 詳細説明（案）
視聴中・通話中のページで使われている配信方式（WebRTC / HLS）を自動で判定し、品質メトリクスをページ上の小窓にリアルタイム表示します。両方が使われているページでは、小窓のタブで切り替えられます。

WebRTC（会議・低遅延配信）
- 解像度、フレームレート、ビットレート、ジッター、パケットロス、往復遅延、接続種別
- 再送・フリーズ関連の指標（NACK / RTX / PLI / ドロップフレーム / フリーズ時間）
- タブの表示状態・画面構成・品質制限の理由（CPU / 帯域）から、解像度やフレームレートが上がらない原因を切り分け

HLS（HTTP Live Streaming）
- 再生中のバリアント（何段目か・宣言ビットレート）と実際の表示解像度
- バッファ長、ダウンロード余裕度（セグメント尺 ÷ ダウンロード時間。stall の予兆）、実測スループット
- stall（リバッファ）とフリーズ（バッファがあるのに映像が止まる）を区別して検出
- ドロップフレーム率、ライブ遅延、プレイリスト再読込間隔、HTTP エラー
- hls.js / video.js / Shaka Player などプレーヤーを問わず、拡張子のない署名付き URL・バイトレンジ・fMP4・低遅延 HLS（LL-HLS）でも動作

共通
- しきい値を超えた項目を色で警告
- 小窓を Picture-in-Picture または別ウィンドウ（ログウィンドウ）に表示。ログウィンドウは開くディスプレイ・位置・大きさを指定でき、動画とは別のモニターに出しておける
- 表示倍率（50〜200%）を変更
- 計測履歴をブラウザ内に保存し、CSV / JSON で書き出し。書き出しには AI に分析させるための説明文（プロンプト）が付く
- 品質レポート（総合判定・所見・主要指標・時系列グラフ・イベント一覧）を開き、PDF に保存
- 設定画面でバージョンを確認し、新しい版があればその場で更新

データは一切外部へ送信しません。

HLS および HTTP Live Streaming は Apple Inc. の商標です。本拡張は Apple とは無関係の非公式ツールです。

## 単一用途（Single purpose）
Web ページで再生・通話に使われている配信（WebRTC / HLS）の品質メトリクスを、そのページ上に可視化すること。

## 権限の正当化
管理画面「プライバシーへの取り組み」の各欄に貼る。

- **storage**: 表示 ON/OFF・表示項目・しきい値・レポート設定と、計測履歴を保存するため（chrome.storage.local）。小窓の位置とログウィンドウが映しているタブは chrome.storage.session に一時保存し、ブラウザ終了時に消える。小窓から品質レポートを開くときは、表示中の履歴を chrome.storage.session に一時的に置き、レポートのタブが読んだ時点で消す。
- **unlimitedStorage**: 長時間の計測履歴を chrome.storage.local に保存し、後から書き出せるようにするため（既定の容量上限を超えることがあるため）。データは端末内にのみ保存し、送信しない。
- **downloads**: ユーザーが小窓または設定画面で書き出しを操作したときに、計測履歴を CSV / JSON ファイル（と分析用の説明文 .prompt.md）として保存するため。自動でダウンロードすることはない。ページ側に書き出し内容を渡さないため、ページ DOM 経由ではなくこの API を使う。品質レポートの PDF 化はブラウザの印刷機能で行い、この API は使わない。
- **system.display**: デュアルモニター環境で、ログウィンドウ（計測値を出す別ウィンドウ）を開くディスプレイと位置を設定画面で選べるようにするため。ディスプレイの名称と解像度は選択肢の表示にのみ使い、保存するのは選んだディスプレイの識別子だけ。外部へは送信しない。
- **ホスト権限 (http://*/*, https://*/*) / コンテンツスクリプト**: WebRTC や HLS を使うサイトは特定できず（配信サービス・会議・社内ポータル・独自プレーヤー等、iframe 埋め込みを含む）、任意のページで品質を計測・表示する必要があるため。取得した値は端末内での表示・履歴保存・書き出しにのみ使用し、外部へは一切送信しない。
- **MAIN world スクリプト（src/collectors/*/inject.js）**: ページのコンテキストで実行する必要があるため。
  - WebRTC: ページが生成する RTCPeerConnection を捕捉し、getStats() を呼んで統計値を読む。通話の内容（音声・映像・データ）には触れない。
  - HLS: プレーヤーが行うプレイリスト／セグメントの取得（fetch / XMLHttpRequest）の時間とサイズを計測し、`<video>` の再生状態を読む。リクエストの内容は変更しない。URL で判別できない取得はレスポンスの Content-Type だけを見て HLS かどうかを判定し、HLS 以外の通信の本文は読まない。
- **リモートコード**: 使用しない（すべてのコードをパッケージに同梱。ビルド工程もない）。
- 参考（権限不要の API）: 設定画面のバージョン表示に `chrome.management.getSelf()`、更新の確認に `chrome.runtime.requestUpdateCheck()` を使う。どちらも Chrome 自身の更新経路で、拡張から外部へは通信しない。

## データ使用の申告
「収集するデータ」はすべて未チェック（開発者のサーバーへ送るデータはない）。
3 つの開示事項（販売しない / 無関係な用途に使わない / 信用判断に使わない）にチェック。

補足: 計測値は通信の時間・サイズ・統計値で、閲覧履歴や個人情報として外部に出ることはない。ただし履歴には計測したページのホスト名が残る（端末内のみ）。審査で問われたらこの点を説明する。

## 画像素材（store/images/）
`node scripts/store-images.cjs` で作り直せる（テストサーバー `python3 test/serve.py` を先に起動）。

| ファイル | 大きさ | 内容 |
|---|---|---|
| screenshot-1-hud.png | 1280x800 | WebRTC と HLS を同時に使うページで、小窓のタブ表示 |
| screenshot-2-hls.png | 1280x800 | HLS の再生ページと小窓 |
| screenshot-3-report.png | 1280x800 | 品質レポート |
| screenshot-4-options.png | 1280x800 | 設定画面 |
| promo-small-440x280.png | 440x280 | 小プロモーションタイル |
| promo-marquee-1400x560.png | 1400x560 | マーキープロモーションタイル |
| アイコン | 128x128 | icons/icon128.png |

## テスト手順（審査担当向け）
ストア管理画面の「テスト手順」欄に貼り付ける。
```
ログインやアカウントは不要です。公開されているデモページで確認できます。

1. 拡張機能をインストールし、ツールバーの Streaming Analyzer のアイコンを 1 回クリックします。
   インストール直後は表示 OFF です。クリックするとアイコンに「ON」バッジが付きます。

[HLS]
2. 公開されている hls.js のデモページを開きます。
   https://hlsjs.video-dev.org/demo/?src=https%3A%2F%2Ftest-streams.mux.dev%2Fx36xhzz%2Fx36xhzz.m3u8
   自動で再生されない場合は再生を開始してください。
3. 数秒でページ右上に小窓が表示され、HLS の variant・解像度・buffer・余裕度・DL速度などが更新されます。

[WebRTC]
4. https://webrtc.github.io/samples/src/content/peerconnection/pc1/ を開き、
   「Start」→ カメラを許可 →「Call」をクリックします（ブラウザ内で完結するループバック通話です）。
5. 小窓に WebRTC の解像度・ビットレート・ジッター等が表示されます。

[共通]
6. 小窓の「⋯」から CSV / JSON で計測履歴を保存できます。「品質レポート」で新しいタブにレポートが開き、
   ブラウザの印刷機能で PDF に保存できます。
7. 小窓の「⧉」で、計測値を別ウィンドウ（ログウィンドウ）または Picture-in-Picture に表示します。
   設定画面でログウィンドウを開くディスプレイ・位置・大きさを指定できます
   （system.display 権限はこのディスプレイ一覧のためだけに使います）。
8. 「⚙」で設定画面が開き、表示項目・しきい値・保存済み履歴の書き出し・レポートを操作できます。
9. ツールバーのアイコンをもう一度クリックすると小窓が消えます。

小窓は WebRTC（音声・映像）または HLS を使っているページにだけ表示されます。
全サイトへのホスト権限は、任意のサイト上の配信品質を計測するために必要です。
取得したデータは端末内（chrome.storage）にのみ保存され、外部へ送信しません。
```

## 提出前の自己確認
**提出する zip を展開したものを読み込むこと**（作業ツリーではなく、実際に出すファイルで確かめる）。

```bash
./test/make-stream.sh 48     # HLS のテスト配信（初回のみ）
./scripts/package.sh
rm -rf /tmp/sa-check && mkdir /tmp/sa-check && unzip -q dist/streaming-analyzer-*.zip -d /tmp/sa-check
python3 test/serve.py        # http://localhost:8732/
```

`chrome://extensions` → デベロッパーモード ON →「パッケージ化されていない拡張機能を読み込む」で `/tmp/sa-check` を選ぶ（旧 2 本と開発版は先に無効化）。

| # | 開くページ / 操作 | 期待する結果 |
|---|---|---|
| 0 | 読み込んだ直後のツールバーアイコン | バッジなし。クリックで `ON` |
| 1 | /test/webrtc-loopback.html | 小窓に WebRTC の受信・送信が出る |
| 2 | /test/hls-player.html | 小窓に HLS の variant・buffer・余裕度が出る |
| 3 | /test/both.html | 小窓にタブが 2 つ。最初に検出した方が選ばれている |
| 4 | /test/iframe.html | 別オリジンの iframe 内の配信も検出し、小窓は最上位に 1 つだけ |
| 5 | /test/webrtc-datachannel.html | 小窓は出ない（音声・映像がない WebRTC は対象外） |
| 6 | https://example.com | 小窓は出ない。コンソールにエラーが出ない |
| 7 | `⋯` → CSV / JSON | ダウンロードされる。CSV には `.prompt.md` が付く |
| 8 | `⋯` → 品質レポート | 新しいタブにレポート。印刷プレビューが A4 で崩れない |
| 9 | `⧉` | ログウィンドウ（または PiP）に表示が移り、閉じると小窓が戻る |
| 10 | 設定画面 → 保存済みの履歴 | CSV / JSON / レポート / 削除ができる |
| 11 | 審査用の公開デモ 2 つ | 上のテスト手順どおりに動く |

## 提出手順
1. `main` に最新が入っていることを確認（プライバシーポリシー URL が main を指すため）
2. プライバシーポリシー URL が外から開けることを確認（private リポジトリのままでは不可）
3. `./scripts/package.sh` → `dist/streaming-analyzer-2.0.0.zip`
4. https://chrome.google.com/webstore/devconsole で「新しいアイテム」→ zip をアップロード
5. 「ストアの掲載情報」に詳細説明・カテゴリ・言語・画像を入力
6. 「プライバシーへの取り組み」に単一用途・権限の正当化・データ使用の申告を入力
7. 「テスト手順」に上のブロックを貼る
8. 「配布」で公開範囲（公開 / 限定公開）を選び、審査に提出

## 旧 2 拡張のストア説明に足す文面（#9）
Streaming Analyzer が公開されたら、旧 WebRTC Analyzer / HLS Analyzer の「詳細説明」の先頭に足してから公開停止する。<URL> は Streaming Analyzer のストアページ。
```
【このアイテムは今後更新されません】
WebRTC Analyzer と HLS Analyzer は「Streaming Analyzer」に統合されました。WebRTC と HLS を自動で判定し、同じ小窓で表示します。
こちらからインストールしてください: <URL>
設定は引き継がれないため、変更していた場合は Streaming Analyzer の設定画面で入れ直してください。移行の手順: https://github.com/a211chan/Streaming-analyzer#旧-webrtc-analyzer--hls-analyzer-からの移行
```
