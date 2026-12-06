/*
 * Streaming Analyzer — WebRTC の AI 向け説明（エクスポートに同梱するプロンプト用）
 *
 * PR #16 のレビュー要望: 出力した CSV / JSON を生成AIに渡して「改善ポイント」と
 * 「しきい値・記録設定のアドバイス」を聞きやすくする。
 *   glossary : 列の意味と単位。AI が列名だけで推測して誤読するのを防ぐ
 *   metrics  : しきい値と突き合わせて分布（p50 / p95 / 最大）を要約する指標
 *   focus    : プロンプトで観点として渡す、WebRTC 固有の切り分けの手がかり
 */
(() => {
  'use strict';

  const glossary = {
    time_local: '計測時刻（ローカル時刻）',
    time_iso: '計測時刻（UTC, ISO 8601）',
    host: '計測したページのホスト',
    pc: 'RTCPeerConnection の識別子（ページ内の連番）',
    direction: 'inbound = 受信 / outbound = 送信',
    kind: 'video / audio',
    rid: 'サイマルキャストのレイヤーID（送信のみ）',
    codec: 'コーデック',
    width: '解像度・幅(px)',
    height: '解像度・高さ(px)',
    fps: 'フレームレート',
    bitrate_bps: 'ビットレート(bps)',
    target_bps: '送信側エンコーダの目標ビットレート(bps)',
    jitter_ms: 'パケット到着間隔のゆらぎ(ms)。送信行は相手からのRTCP報告値',
    jitter_buffer_ms: 'ジッターバッファでの平均待ち時間(ms)。体感遅延に近い',
    loss_pct: 'パケットロス率(%)。直近1サンプル内の比率',
    freeze_count: '映像フリーズの累積回数',
    freeze_duration_ms: '直近1サンプルで映像がフリーズしていた時間(ms)',
    nack_count: '再送要求(NACK)の数（受信行=送った数、送信行=受け取った数）。直近1サンプルの増分',
    retransmitted_packets: '再送パケット数。直近1サンプルの増分',
    pli_count: 'キーフレーム要求(PLI)の数。直近1サンプルの増分',
    frames_dropped: 'デコード後に捨てたフレーム数。直近1サンプルの増分',
    rtt_ms: '往復遅延(ms)',
    quality_limitation: '送信品質の制限理由（cpu / bandwidth / other）。瞬間値',
    avail_out_bps: '推定送信可能帯域(bps)',
    avail_in_bps: '推定受信可能帯域(bps)。Chrome 系ではほぼ常に空（ブラウザが値を返さない）。空でも異常ではない',
    route: '経路（ローカル候補→リモート候補。host / srflx / relay）',
    state: '接続状態',
    visible: 'タブが表示されていたか（1/0）。0 の間はブラウザが描画を間引く',
    ssrc: 'RTP ストリームの SSRC',
    mid: 'SDP の mid',
    packets_received: '受信パケット数。直近1サンプルの増分',
    packets_lost: '損失パケット数。直近1サンプルの増分',
    packets_discarded: 'ジッターバッファで破棄したパケット数。直近1サンプルの増分',
    fir_count: 'キーフレーム要求(FIR)の数。直近1サンプルの増分',
    key_frames: 'キーフレーム数。直近1サンプルの増分',
    pause_count: '5秒以上フレームが来なかった回数（累積）',
    pause_duration_ms: '直近1サンプルで途切れていた時間(ms)',
    decode_ms_per_frame: '1フレームあたりのデコード時間(ms)。端末性能の切り分け用',
    concealed_pct: '受信音声のうち補間で埋めた割合(%)。音の途切れの指標',
    concealment_events: '音声補間の発生回数。直近1サンプルの増分',
    source_width: '送信元（カメラ等）の幅(px)',
    source_height: '送信元（カメラ等）の高さ(px)',
    source_fps: '送信元のフレームレート',
    audio_level: 'マイク入力レベル(0〜1)',
    encode_ms_per_frame: '1フレームあたりのエンコード時間(ms)',
    limit_cpu_ms: '直近1サンプルで CPU により品質制限されていた時間(ms)',
    limit_bandwidth_ms: '直近1サンプルで帯域により品質制限されていた時間(ms)',
    resolution_changes: '品質制限による解像度変更の回数。直近1サンプルの増分',
    candidate_pair_changes: '経路（candidate pair）の切り替わり回数（累積）',
    limit_cpu_pct: '直近区間のうち CPU 制限だった時間の割合(%)',
    limit_bandwidth_pct: '直近区間のうち帯域制限だった時間の割合(%)',
    limit_other_pct: '直近区間のうちその他の理由で制限されていた時間の割合(%)',
    page_visibility: 'ページの表示状態（visible / hidden）',
    page_hidden_pct: '直近区間のうち hidden だった割合(%)。マルチディスプレイの遮蔽誤判定の手がかり',
    page_visibility_changes: '直近区間での表示状態の切り替わり回数',
    page_focus: 'ページにフォーカスがあったか',
    screen_extended: '拡張ディスプレイがあるか',
    screen_width: '画面の幅(px)',
    screen_height: '画面の高さ(px)',
    device_pixel_ratio: '画面のピクセル倍率',
    window_x: 'ウィンドウ左上の X 座標',
    window_y: 'ウィンドウ左上の Y 座標',
    video_element_px_w: '再生中 <video> の表示幅（物理px）',
    video_element_px_h: '再生中 <video> の表示高さ（物理px）',
    video_intrinsic_w: '再生中 <video> の実映像の幅',
    video_intrinsic_h: '再生中 <video> の実映像の高さ',
  };

  /*
   * しきい値（cfg.collectors.webrtc.thresholds のキー）と、履歴サンプルのフィールドの対応。
   * filter で対象の行を絞る（fps は受信映像だけ判定している、など小窓の判定と同じ条件）。
   */
  const metrics = [
    { threshold: 'jitterMs', field: 'jitterMs', label: 'ジッター', unit: 'ms', filter: (m) => m.dir === 'in' },
    { threshold: 'bufferMs', field: 'jbMs', label: 'ジッターバッファ遅延', unit: 'ms', filter: (m) => m.dir === 'in' },
    { threshold: 'lossPct', field: 'lossPct', label: 'パケットロス', unit: '%', filter: (m) => m.dir === 'in' },
    { threshold: 'rttMs', field: 'rttMs', label: '往復遅延', unit: 'ms' },
    // 非表示のタブではブラウザが描画を間引くので、fps は表示中の行だけで要約する（#21）
    { threshold: 'fps', field: 'fps', label: '受信映像フレームレート', unit: 'fps', filter: (m, s) => m.dir === 'in' && m.kind === 'video' && s.visible !== false },
    { threshold: 'concealPct', field: 'concealPct', label: '受信音声の補間率', unit: '%', filter: (m) => m.dir === 'in' && m.kind === 'audio' },
    { threshold: 'limitPct', field: 'limBwPct', label: '送信映像の帯域制限の時間割合', unit: '%', filter: (m) => m.dir === 'out' && m.kind === 'video' },
  ];

  const focus = [
    'loss_pct が 0 なのに freeze が増える場合は、nack_count / retransmitted_packets / jitter_buffer_ms で「再送で回復したが遅延した」かを見る',
    'visible = 0 や page_hidden_pct > 0 の区間は、ブラウザが描画を間引くため fps・frames_dropped を品質評価から外す',
    '送信側の解像度・fps が上がらない場合は quality_limitation と limit_*_pct で CPU と帯域のどちらが原因かを切り分ける',
    'route が relay（TURN 経由）だと rtt_ms が増えやすい。candidate_pair_changes の増加は経路の不安定さを示す',
  ];

  globalThis.SA.registry.extend('webrtc', { ai: Object.freeze({ glossary, metrics, focus }) });
})();
