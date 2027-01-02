# Streaming Analyzer アーキテクチャ設計（#1）

[WebRTC-analyzer](https://github.com/a211chan/WebRTC-analyzer) v1.1.0 と [HLS-analyzer](https://github.com/a211chan/HLS-analyzer) v1.0.0 を1つの Chrome 拡張に統合する。共通部品（小窓・設定・履歴・エクスポート・レポート）を1本化し、表示中のページが WebRTC か HLS かを自動判定して解析を始める。

---

## 1. 現状の棚卸し

### 1.1 構成は同じ、中身は分岐済み

両拡張とも同じ4層構成をとる。

| 層 | world / 実行場所 | 役割 | ファイル |
|---|---|---|---|
| 収集 | MAIN / document_start | ページの API をフックしてメトリクスを作る | `src/inject/patch.js` |
| 中継 | ISOLATED / document_start | 形を作り直して SW へ送る、設定を MAIN へ渡す | `src/content/bridge.js` |
| 集約 | Service Worker | アイコン・バッジ・ダウンロード・タブ間の取りまとめ | `src/bg/sw.js` |
| 表示 | ISOLATED / document_idle | 小窓（HUD）、スパークライン、しきい値色 | `src/content/overlay*.js` |
| 共通 | 各所 | 設定（`config.js`）、履歴とエクスポート（`export.js`） | `src/common/` |
| 拡張ページ | 拡張のページ | 設定画面、品質レポート、（WebRTC のみ）ログウィンドウ | `src/options/` `src/report/` `src/logwin/` |

ただし派生後に個別に改修されており、同名ファイルでも差分が大きい（`diff` の変更行数）。

| ファイル | 差分行数 | 備考 |
|---|---|---|
| `content/overlay.js` | 712 | 表示項目・行の組み立てが別物 |
| `bg/sw.js` | 234 | WebRTC だけがログウィンドウ・更新確認・`system.display` を持つ |
| `common/export.js` | 225 | 行の形がプロトコル別 |
| `common/config.js` | 195 | 共通キー（enabled, intervalMs, sparkline, history…）＋プロトコル別 `fields` / しきい値 |
| `content/bridge.js` | 176 | `sanitize` の対象が別（WebRTC: `pcs[]` / HLS: `players[]` + `net`） |
| `content/overlay-style.js` | 21 | ほぼ共通 |

→ **どちらかをコピーして他方を足す方式は取らない。** 共通部分を「コア」として切り出し、プロトコル固有部分を「コレクター」に寄せる。

### 1.2 機能の差（統合後は和集合にする）

| 機能 | WebRTC | HLS | 統合後 |
|---|---|---|---|
| 小窓・スパークライン・しきい値 | ○ | ○ | コア |
| 履歴保存・CSV/JSON | ○ | ○ | コア（`protocol` 列を追加） |
| 品質レポート（印刷/PDF） | ○ 受信/送信 | ○ 再生 | 枠はコア、判定はコレクター |
| ログウィンドウ（別窓 / PiP） | ○ | × | コア（HLS でも使えるようになる） |
| 設定画面でのバージョン確認・更新 | ○ | × | コア |
| マルチディスプレイ切り分け | ○ | × | WebRTC コレクター（`system.display` はコアの権限） |

---

## 2. 目標構成

```
src/
  core/                    … プロトコルに依存しない部品
    config.js              … 共通設定＋コレクター設定の合成
    registry.js            … コレクター定義の登録と取得
    channel.js             … メッセージ形式・チャネル名の定数
    history.js / export.js … 履歴保存・CSV/JSON
    overlay/               … 小窓（タブ・行描画・スパークライン・しきい値色）
  collectors/
    webrtc/
      inject.js            … MAIN world（RTCPeerConnection Proxy + getStats）
      def.js               … 表示項目・しきい値既定値・sanitize・レポート判定
    hls/
      inject.js            … MAIN world（fetch/XHR ラップ + m3u8 解析 + video）
      data.js              … MAIN world（重畳データ SCTE-35 / ID3 の解析。inject.js の直前に読む）
      def.js
  content/bridge.js        … 共通の中継（コレクターの sanitize を呼ぶだけ）
  bg/sw.js                 … 共通の SW
  options/ report/ logwin/ … 拡張ページ（コア＋コレクター定義から組み立て）
```

### 2.1 ビルドなし（現行どおり）を維持する

コンテンツスクリプトは ES Modules を使えないため、現行は `globalThis.WRA_CONFIG` のように名前空間で受け渡している。統合後も**バンドラーを入れず** `globalThis.SA`（Streaming Analyzer）の下に `SA.config` / `SA.registry` などを置く。

- 理由：旧2拡張の資産（テストページ、`package.sh`）をそのまま流用でき、ストア審査で「難読化されていない」ことの説明も不要
- 代替案：Vite などで ESM → 1ファイルにバンドルする。型チェックやテスト基盤は入れやすいが、移植コストが増える。**今回は見送り、必要になったら別イシューにする**

---

## 3. コレクターの契約

各コレクターは2つの部品で構成する。

### 3.1 `inject.js`（MAIN world）

| 責務 | 内容 |
|---|---|
| フック | ページの API を `document_start` で包む。二重注入ガード（`window.__SA_<ID>__`）を持つ |
| 待機 | シグナルが来るまでポーリングもメッセージ送信もしない |
| 検出通知 | 初回シグナルで `detected` を1回送る |
| 計測 | `intervalMs` ごとに `stats` を送る。対象が消えたら一定時間後に停止 |
| 設定受信 | bridge から `config`（`intervalMs` など）を受ける |

### 3.2 `def.js`（ISOLATED world と拡張ページで共有）

```js
SA.registry.register({
  id: 'webrtc',                // 'webrtc' | 'hls'（将来 'dash' など）
  label: 'WebRTC',             // タブの表示名
  defaults: {                  // config.collectors.webrtc に入る既定値
    fields: { resolution: true, fps: true, /* … */ },
    thresholds: { /* … */ },
  },
  sanitize(raw) { /* MAIN から来た値を既知の形へ作り直す。不正なら null */ },
  rows(snapshot, cfg) { /* 小窓に出す行 [{key,label,value,unit,level,spark}] */ },
  exportRows(snapshot) { /* CSV/JSON の行 */ },
  report: { /* 判定ロジックと節の定義 */ },
});
```

- `sanitize` は**必ずコレクター側に置く**。MAIN world はページのスクリプトと同居しており、`event.source === window` は偽装できる（現行 bridge.js のコメントどおり）
- コアは `rows` の戻り値だけを見て描画する。プロトコル固有の名前（`pcs`, `players`）をコアに持ち込まない

---

## 4. 自動判定

### 4.1 前提：「判定してから仕掛ける」はできない

フックはページのスクリプトより先（`document_start`）に入れないと、プレーヤーが作った `RTCPeerConnection` や `fetch` を取りこぼす。したがって**両コレクターを常に待機させ、最初のシグナルで有効化する**。

| プロトコル | シグナル | 誤検出の扱い |
|---|---|---|
| WebRTC | `new RTCPeerConnection()` | DataChannel だけの接続（ゲーム・チャット等）もある。**映像または音声の track / inbound-rtp / outbound-rtp を1つでも見たら「配信あり」**とし、それまではタブを出さない |
| HLS | `.m3u8` の取得、または `application/vnd.apple.mpegurl` / `application/x-mpegURL` のレスポンス | プレイリストを解析できて初めて「配信あり」とする |

### 4.2 メッセージ

チャネルは1本にまとめ、`protocol` で振り分ける。

```js
// MAIN → ISOLATED（window.postMessage）
{ __saChannel: 'streaming-analyzer', protocol: 'hls', type: 'detected' | 'stats' | 'hello', payload }
// ISOLATED → SW（chrome.runtime.sendMessage）
{ __saChannel: 'streaming-analyzer', protocol: 'hls', type: 'stats', frameId, payload /* sanitize 済み */ }
```

### 4.3 小窓のタブ（決定済み：タブ切り替え）

- 検出したプロトコルの数だけタブを出す。1つだけならタブ自体を出さない（現行と同じ見た目）
- **初期タブ：最初に検出したもの**。後から別のプロトコルを検出したらタブを追加し、タブ見出しに点を付けて知らせる（勝手に切り替えない）
- しきい値超過があるタブは、選択していなくても見出しを警告色にする
- 何も検出していないときは「配信未検出」と表示する

### 4.4 負荷とプライバシー

- 統合後は**すべてのページで `RTCPeerConnection` と `fetch`/XHR の両方を包む**。HLS 側は現行でも「ヘッダを1回見るだけ」に抑えているが、WebRTC しか見ないページでも HLS のフックが常駐する点は増える
- 対策：(1) 表示 OFF のときも収集層は入る（現行どおり、後から ON にしたとき取りこぼさないため）が、シグナルがなければ送信しない (2) #8 で未検出ページのオーバーヘッドを計測した（§4.5）
- PRIVACY.md：取得データは端末内（`chrome.storage.local`）のみで外部送信しない旨を、両方のフック範囲を明記して書き直す（#10）

### 4.5 計測結果（#8、2026-12-06）

headless Chromium 158 / Linux、ローカルの検証サーバ（`test/serve.py`）で測った。

| 項目 | 結果 |
|---|---|
| 配信の無いページの負荷（`test/bench.html`、2KB の JSON を fetch / XHR で各300回、5回の中央値を3組） | 拡張あり−なしの差は fetch −0.59〜+0.39 ms、XHR −0.60〜+0.18 ms / 回。どちらも計測のばらつき（同じ条件で ±0.6 ms）の範囲で、差は検出できなかった |
| 配信の無いページで拡張が送るメッセージ | ページを開いたときの `logwin-get`（ログウィンドウが開いているかの問い合わせ）1回だけ。`detected` / `stats` は送らず、ポーリングのタイマーも動かない |
| 自動判定（`test/webrtc-loopback.html` / `test/hls-player.html`） | 操作なしで検出し、小窓に出る |
| 同時再生（`test/both.html`） | 両方のタブが出て、最初に検出したほうが選ばれる |
| 別オリジンの iframe 内の配信（`test/iframe.html`） | トップのページに小窓が1つだけ出る（iframe の中には出ない）。ホスト名は iframe 側（`127.0.0.1:8732`） |

注意: ローカルの短い往復での比較なので、実際のサイトのように1ページで数百件の取得が並ぶ場合の影響は、ここからは言えない。気になるサイトがあれば `bench.html` と同じ方法で実機で比べる。

---

## 5. 設定と保存データ

```js
{
  // 共通（現行の共通キーをそのまま引き継ぐ）
  enabled, autoStart, display, scale, logWindow, intervalMs,
  sparkline, sparkSeconds, historyMinutes, persist, persistHours, alerts,
  // 追加
  activeTab: 'auto',          // 'auto' | 'webrtc' | 'hls'
  collectors: {
    webrtc: { enabled: true, fields: {…}, thresholds: {…} },
    hls:    { enabled: true, fields: {…}, thresholds: {…} },
  },
}
```

- `collectors.<id>.enabled` で特定プロトコルの検出を止められるようにする（負荷やサイト都合で片方だけ使いたい利用者向け）
- 履歴は `protocol` をキーに含め、エクスポートは「全部」または「プロトコル別」を選べるようにする
- 旧拡張とは拡張IDが違うため `chrome.storage` は引き継げない。旧拡張の CSV/JSON を読み込むインポートで移行する（#4, #9）

---

## 6. manifest（#2 で作成）

- `permissions`: `storage`, `unlimitedStorage`, `downloads`, `system.display`（和集合）
- `content_scripts`: MAIN world に `collectors/webrtc/inject.js` と `collectors/hls/inject.js` を `document_start` / `all_frames` / `match_origin_as_fallback` で並べる。以降の ISOLATED 側は現行と同じ2段（document_start の bridge、document_idle の overlay）

---

## 7. 移植の順番

| 順 | イシュー | 理由 |
|---|---|---|
| 1 | #2 雛形 | 読み込める状態を先に作る |
| 2 | #6 WebRTC コレクター | 機能が多い方を先に。コア側の要件が出揃う |
| 3 | #3 HUD / #4 設定・出力 | #6 の def を描画できる最小コアを作り、HLS で一般化を確かめる |
| 4 | #7 HLS コレクター | |
| 5 | #8 自動判定 | 両方そろってから |
| 6 | #5 レポート | 判定ロジックが最も分岐しているため最後 |

---

## 8. 決定事項（PR #12 のレビューで決定）

| # | 論点 | 決定 |
|---|---|---|
| 1 | ビルド方式（§2.1） | **ビルドなしを維持**（`globalThis.SA` 名前空間） |
| 2 | WebRTC の検出条件（§4.1） | **映像または音声のデータがある場合のみ**「配信あり」とする。DataChannel のみの接続は表示しない |
| 3 | 初期タブ（§4.3） | **最初に検出したもの** |
| 4 | バージョン番号 | **2.0.0 から開始**（旧拡張 v1.x の後継として） |
