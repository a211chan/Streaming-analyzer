/*
 * Streaming Analyzer — HLS の AI 向け説明（エクスポートに同梱するプロンプト用）
 *
 * WebRTC の ai.js と同じ形（PR #16 の要望）。
 *   glossary : 列の意味と単位
 *   metrics  : しきい値と突き合わせて分布（p50 / p95 / 最大）を要約する指標
 *   focus    : プロンプトで観点として渡す、HLS 固有の切り分けの手がかり
 */
(() => {
  'use strict';

  const glossary = {
    time_local: '計測時刻（ローカル時刻）',
    time_iso: '計測時刻（UTC, ISO 8601）',
    host: '計測したページ（またはフレーム）のホスト',
    frame: 'フレームの番号。0 がトップ。iframe で複数のプレーヤーが並ぶ構成の見分けに使う',
    mode: 'LIVE / VOD（#EXT-X-ENDLIST の有無で判定）',
    state: '再生状態（playing / paused / stalled = リバッファ中 / frozen = バッファはあるのに絵が止まっている / ended）',
    width: '再生中の映像の幅(px)',
    height: '再生中の映像の高さ(px)',
    fps: '描画されたフレームレート（getVideoPlaybackQuality 由来）',
    variant_index: '再生中のバリアントの番号（ビットレート昇順で 1 始まり）',
    variant_count: 'マスタープレイリストのバリアント数',
    variant_bps: '再生中バリアントの宣言ビットレート(bps)。AVERAGE-BANDWIDTH があればそれ',
    variant_resolution: '再生中バリアントの宣言解像度',
    codecs: '再生中バリアントの CODECS 属性',
    variant_switches: 'バリアント切替の累積回数（ABR の上下動）',
    buffer_sec: '再生位置より先にバッファされている秒数。痩せると stall する',
    headroom: '余裕度 = セグメント尺 ÷ ダウンロード時間。1.0 未満はダウンロードが再生に追いつかない',
    download_bps: '直近5セグメントの実測スループット(bps)。キャッシュと再取得は除外',
    segment_kind: '直近の取得の種別（segment / part / init）。part は LL-HLS の部分セグメント（尺は #EXT-X-PART の DURATION）、init は #EXT-X-MAP で尺を持たない',
    segment_bytes: '直近に計測したセグメントのバイト数',
    segment_download_ms: '直近に計測したセグメントのダウンロード時間(ms)',
    segment_duration_sec: '余裕度の計算に使った尺(秒)。セグメントは #EXTINF、部分セグメントは #EXT-X-PART の DURATION',
    target_duration_sec: 'プレイリストの #EXT-X-TARGETDURATION(秒)',
    live_latency_sec: 'ライブ端（seekable の終端）からの遅れ(秒)。LIVE のときだけ',
    stall_count: 'stall（リバッファ）の累積回数',
    stall_total_sec: 'stall していた累積秒数',
    freeze_count: 'フリーズ（バッファはあるのにフレームが進まない）の累積回数',
    freeze_total_sec: 'フリーズしていた累積秒数',
    visible: 'タブが表示されていたか。false の間はブラウザが描画を止めるので fps・dropped は評価に使えない',
    dropped_pct: 'デコードしたが表示を捨てたフレームの割合(%)。直近1サンプル',
    from_cache: '直近の取得がキャッシュから返ったか（true / false / 空 = 判定不能）。配信側が Timing-Allow-Origin を付けていない別オリジンでは判定できず、常に空になる',
    segment_repeat: '直近の取得が2回目以降の同じURLか（VOD の巡回監視など）',
    playlist_reload_sec: 'メディアプレイリストの再読込間隔(秒)。LIVE のときだけ意味がある',
    http_errors: 'プレイリスト・セグメント取得の HTTP エラー累積件数',
    part_target_sec: 'LL-HLS の部分セグメントの目標尺（#EXT-X-PART-INF の PART-TARGET、秒）。空なら LL-HLS ではない',
    target_latency_sec: 'サーバーが示す目標遅延(秒)。LL-HLS は PART-HOLD-BACK、それ以外は HOLD-BACK。live_latency_sec と比べる',
    segment_wait_ms: 'PRELOAD-HINT で先に要求した部分セグメントが出来上がるのを待った時間(ms)。segment_download_ms には含めていない',
    segment_seq: 'segment_bytes・segment_download_ms・headroom の元になったセグメントの通し番号。次のセグメントを取るまで同じ値の行が続くので、セグメント単位で見るときはこの列で重複を除く',
  };

  Object.assign(glossary, {
    data_kinds: '見つかった重畳データの種類（空白区切り）。scte35 = 広告の切替信号、id3 = 時刻付きメタデータ、klv = KLV、dvbsub / teletext = 字幕、emsg = その他の fMP4 イベント、daterange = プレイリストの #EXT-X-DATERANGE',
    data_segments_checked: '重畳データの有無を調べられたセグメントの累計',
    data_segments_unreadable: '形式が読めず調べられなかったセグメントの累計（暗号化など）',
    scte35_segment_count: 'セグメント内（TS / emsg）で見つかった SCTE-35 の累計。同じ内容の送り直しは1回と数え、splice_null は数えない',
    scte35_playlist_count: 'プレイリスト（SCTE35 付きの DATERANGE、CUE-OUT / CUE-IN）で見つかった信号の累計',
    scte35_out_count: '広告枠に入る信号（OUT）の累計',
    scte35_in_count: '広告枠から戻る信号（IN）の累計',
    scte35_last: '直近に見つかった SCTE-35 の要約（向き・種類・イベントID・長さ）',
    id3_count: 'ID3 タグの累計（HLS の時刻合わせ用のものは除く）',
    id3_last: '直近の ID3 のフレームの種類と識別名。値は記録していない',
    data_errors: 'SCTE-35 の CRC 不一致や、途中で切れた SCTE-35 / ID3 の累計',
  });

  const metrics = [
    { threshold: 'bufferSec', field: 'bufferSec', label: 'バッファ長', unit: '秒', filter: (m, s) => s.state === 'playing' || s.state === 'stalled' },
    // セグメント単位で数える（同じセグメントの値が毎秒の行に繰り返し載るため）。一時停止中の行も外す（#22）
    {
      threshold: 'headroom',
      field: 'headroom',
      label: '余裕度（尺÷DL時間、セグメント単位）',
      unit: '倍',
      filter: (m, s) => s.cached !== true && s.repeat !== true && s.state !== 'paused',
      dedupe: (m, s) => (s.segSeq == null ? null : `${m.frame}|${s.segSeq}`),
    },
    { threshold: 'droppedPct', field: 'droppedPct', label: 'ドロップフレーム率', unit: '%', filter: (m, s) => s.visible !== false },
    { threshold: 'latencySec', field: 'latencySec', label: 'ライブ遅延', unit: '秒', filter: (m, s) => s.live === true },
    { threshold: 'stall', field: 'stallWin', label: 'stall（直近60秒の回数）', unit: '回' },
    { threshold: 'freeze', field: 'freezeWin', label: 'フリーズ（直近60秒の回数）', unit: '回', filter: (m, s) => s.visible !== false },
    { threshold: 'errors', field: 'errorWin', label: 'HTTPエラー（直近60秒の件数）', unit: '件' },
    { threshold: 'dataErrors', field: 'dataErrorWin', label: 'データ異常（直近60秒の件数）', unit: '件' },
  ];

  const focus = [
    'headroom が 1.0 付近まで下がる区間と buffer_sec の減少・stall_count の増加が連動しているかを見る（回線・CDN 側の不足）',
    'buffer_sec は十分なのに freeze_count が増える場合は、ネットワークではなくデコード・描画側（端末性能やタブの非表示）を疑う',
    'variant_switches が頻繁に増える場合は ABR が不安定。download_bps と variant_bps の比を見て、バリアント階段の間隔や ABR の設定を検討する',
    'from_cache = true または segment_repeat = true の行は回線の実力を表さないので、download_bps・headroom の評価から外す',
    'segment_bytes・segment_download_ms・headroom は次のセグメントを取るまで同じ値が続く。セグメント単位で数えるときは segment_seq で重複を除く',
    'LIVE では live_latency_sec と playlist_reload_sec、target_duration_sec の関係からセグメント尺と遅延のトレードオフを検討する',
    'part_target_sec がある（LL-HLS）なら、live_latency_sec が target_latency_sec からどれだけ離れているかと、離れ始めた時刻の stall・headroom を見る。バッファは目標遅延より長くなりえないので、buffer_sec の短さだけで不良とはしない。部分セグメントは小さいので download_bps は回線の実力より低く出やすい',
    '重畳データは「見つかった時刻」がダウンロードの時刻であり、再生の時刻ではない。scte35_segment_count と scte35_playlist_count の差は、変換の途中で信号が落ちた手がかりになるが、片方の方式しか使わない配信もあるので断定しない',
    'scte35_out_count が scte35_in_count より多くても、長さ付きの OUT で自動復帰する運用や広告枠の途中なら正常。data_segments_checked が 0 のときは「データが無い」と結論しない',
  ];

  globalThis.SA.registry.extend('hls', { ai: Object.freeze({ glossary, metrics, focus }) });
})();
