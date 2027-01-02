# プライバシーポリシー / Privacy Policy — Streaming Analyzer

最終更新: 2026-12-28

Streaming Analyzer は、閲覧中のページで再生されている配信（WebRTC / HLS）を自動判定して品質を計測し、ページ上の小窓や別ウィンドウに表示する拡張機能です。旧 WebRTC Analyzer と HLS Analyzer を1つにまとめたものです。

## 収集・送信するデータ
Streaming Analyzer は、個人情報・閲覧履歴・通信内容を含め、**いかなるデータも外部へ送信しません**。テレメトリや解析 SDK は含まれていません。

## 端末内で扱うデータ

### WebRTC
- ページが作成した `RTCPeerConnection` の `getStats()` が返す数値（解像度・フレームレート・ビットレート・ジッター・パケットロス・往復遅延など）を読み取ります。
- ICE candidate は種別（host / srflx / relay）のみを参照し、IP アドレスは読み取りません。SDP やメディアの内容は扱いません。
- 映像・音声のストリームを持たない接続（データチャネルだけの接続）は計測しません。

### HLS
- ページが行う `fetch` / `XMLHttpRequest` のうち、HLS のプレイリスト（`.m3u8`）とセグメントについて、バイト数・ダウンロード時間・HTTP ステータスを計測します。プレイリストは再生中のバリアントを特定するためにのみ解析します。
- HLS の取得かどうかを判別するため、URL から判別できない取得についてはレスポンスの `Content-Type` ヘッダのみを確認します。HLS 以外と判定した通信の本文やその他のヘッダは読み取りません。
- `<video>` 要素から解像度・フレームレート・バッファ長・停止（stall）回数などの数値を読み取ります。
- **セグメント・プレイリストの URL は保存しません**（署名付きトークンを含みうるため、計測用のメモリ内に留めます）。
- HLS と判定したページでは、映像・音声と一緒に運ばれるデータ（広告の切替信号 SCTE-35、時刻付きメタデータ ID3 など）の有無と件数を調べるため、セグメントの中身を端末内のメモリ上で一時的に読み取ります。映像・音声の復号や保存は行わず、調べ終えたセグメントは破棄します。
- 記録するのは、データの種類と件数、SCTE-35 の要約（向き・種類・イベント ID・長さ）、ID3 のフレームの種類と識別名（例: `TXXX:title`）のみです。**ID3 の値（曲名や任意の文字列）は記録しません**。

### 共通
- 品質低下の原因を切り分けるため、タブの表示状態（表示中／非表示）とフォーカスの有無、画面のサイズと拡大率、拡張ディスプレイの有無（`screen.isExtended`）、ウィンドウの画面上の位置、再生中の動画の表示サイズを数値として読み取ります。画面の内容は読み取りません。
- 配信を検出しないページでは、計測結果を作らず、何も保存しません。
- ログウィンドウ（別ウィンドウ）を開くディスプレイを選べるよう、`chrome.system.display` でディスプレイの一覧（名称・解像度・配置）を読み取ります。名称は設定画面の選択肢に表示するためだけに使い、保存するのは選んだディスプレイの識別子のみです。
- `chrome.storage.local` には設定値と計測履歴を保存します。履歴に含まれるのはホスト名・上記の数値・計測条件（ブラウザ名とバージョン、OS の種類、拡張のバージョン、計測間隔）と、重畳データの種類・要約のみで、URL のパスやクエリは含みません。最後の記録から一定時間（既定24時間）で自動的に削除され、設定画面から即時に全削除することもできます。
- 小窓の位置は保存しません。ログウィンドウの最後の位置と大きさは `chrome.storage.local` に、ログウィンドウが映しているタブは `chrome.storage.session`（メモリ上の領域。ブラウザを閉じると消去）に保持します。
- ストア版の更新の確認は Chrome 自身の更新の仕組み（`chrome.runtime.requestUpdateCheck`）を使い、拡張から外部へ通信することはありません。確認の結果（日時と新しい版の番号）だけを `chrome.storage.local` に保存します。

## 書き出し・レポート
- CSV / JSON への書き出しは、ユーザーが明示的に操作した場合にのみ、`chrome.downloads` で端末内に保存します。
- 書き出したファイルには、生成 AI に分析を依頼するための文章（プロンプト）と、しきい値・実測値の分布の要約が含まれます。これはファイルの中の文章にすぎず、拡張が AI サービスへ送信することはありません。ファイルをどこに渡すかはユーザーが決めます（ホスト名が含まれる点はプロンプト内でも注意しています）。
- 品質レポート（PDF）は、拡張機能内のページとして端末内で組み立てます。PDF への変換はブラウザの印刷機能で行い、外部のサービスやライブラリは使用しません。レポートに含まれるのは、上記の計測履歴（ホスト名と数値）と、ユーザーが設定画面で入力した題名・作成者のみです。
- 小窓からレポートを開く場合、そのページの計測履歴を `chrome.storage.session`（メモリ上の領域）に一時的に置き、レポートのタブが読み込んだ時点で削除します（再読み込みに備えてレポートのタブ内にだけ控えを残し、タブを閉じると消去されます）。この受け渡しはページの DOM を経由しないため、閲覧中のサイトから内容を読み取ることはできません。

## 第三者提供
データを第三者へ提供・販売・譲渡することはありません。

---

Streaming Analyzer does not collect or transmit any data off the device. It reads numbers from `RTCPeerConnection.getStats()` (WebRTC) and measures sizes, download times and HTTP status of HLS playlists and segments plus `<video>` playback state (HLS). On HLS pages, segments are briefly read in memory to count embedded data such as SCTE-35 cues and ID3 tags; only the data types, counts, cue summaries and ID3 frame identifiers (never ID3 values) are recorded. This is used only to render the on-page overlay and log window. IP addresses, SDP, media content and HLS segment/playlist URLs are never stored. Settings and measurement history (host name, embedded-data types and summaries, numbers including tab visibility and screen layout, and measurement conditions such as browser name/version and OS type only, auto-deleted after 24 hours by default) are stored in `chrome.storage.local`. The display list from `chrome.system.display` is used only to let you choose where the log window opens (only the chosen display's id is stored). Exports (CSV / JSON, including an AI analysis prompt as plain text) and print-to-PDF reports are created on the device only when you ask for them; the extension never sends them anywhere. Update checks use Chrome's own update mechanism and the extension itself makes no network requests. No data is sold or shared with third parties.

連絡先 / Contact: https://github.com/a211chan/Streaming-analyzer/issues
