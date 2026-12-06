/*
 * Streaming Analyzer — WebRTC コレクターの定義（ISOLATED world / 拡張ページ）
 *
 * docs/architecture.md §3.2 の契約に沿う。旧 WebRTC-analyzer から移植（#6）。
 *   defaults : 旧 src/common/config.js の fields / thresholds
 *   sanitize : 旧 src/content/bridge.js の検証（既知のフィールドだけを写し取って作り直す）
 *   exportCols : 旧 src/common/export.js の CSV / JSON の列
 *
 * 小窓の行の組み立て（rows）とレポート判定は #3 / #5 で移植する。
 */
(() => {
  'use strict';

  /*
   * ページ側は同じ world から偽のメトリクスを postMessage できる。素通しすると、
   *   - inbound / outbound が配列でないと描画層の spread が投げ、小窓が止まる
   *   - pc.id を毎回変えられると描画層の Map が無制限に増える
   *   - 長大な文字列を小窓に出せる
   * の3つが成立する。信用するのではなく、既知のフィールドだけを写し取って作り直す。
   */

  const MAX_PCS = 8;
  const MAX_STREAMS = 8;
  const MAX_STR = 64;

  function str(v, max = MAX_STR) {
    return typeof v === 'string' && v ? v.slice(0, max) : null;
  }

  function num(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  function sanitize(pcs) {
    return pcs.slice(0, MAX_PCS).map(pcRow).filter(Boolean);
  }

  function pcRow(pc) {
    if (!pc || typeof pc !== 'object') return null;
    const id = str(pc.id, 32);
    if (!id) return null;

    return {
      id,
      state: str(pc.state, 32) || 'unknown',
      ice: str(pc.ice, 32),
      route: str(pc.route, 64),
      protocol: str(pc.protocol, 16),
      rttMs: num(pc.rttMs),
      availOutBps: num(pc.availOutBps),
      availInBps: num(pc.availInBps),
      pairChanges: num(pc.pairChanges),
      // 描画層は必ず配列として spread する。ここで配列であることを保証する。
      inbound: streamRows(pc.inbound, 'in'),
      outbound: streamRows(pc.outbound, 'out'),
    };
  }

  function streamRows(list, dir) {
    if (!Array.isArray(list)) return [];
    return list
      .slice(0, MAX_STREAMS)
      .map((s) => streamRow(s, dir))
      .filter(Boolean);
  }

  function streamRow(s, dir) {
    if (!s || typeof s !== 'object') return null;
    return {
      dir,
      kind: str(s.kind, 16) || '?',
      ssrc: num(s.ssrc),
      mid: str(s.mid, 16),
      rid: str(s.rid, 32),
      w: num(s.w),
      h: num(s.h),
      srcW: num(s.srcW),
      srcH: num(s.srcH),
      srcFps: num(s.srcFps),
      audioLevel: num(s.audioLevel),
      fps: num(s.fps),
      bps: num(s.bps),
      targetBps: num(s.targetBps),
      jitterMs: num(s.jitterMs),
      jbMs: num(s.jbMs),
      lossPct: num(s.lossPct),
      freezes: num(s.freezes),
      nack: num(s.nack),
      pli: num(s.pli),
      rtx: num(s.rtx),
      dropped: num(s.dropped),
      freezeMs: num(s.freezeMs),
      fir: num(s.fir),
      keyFrames: num(s.keyFrames),
      discarded: num(s.discarded),
      pauses: num(s.pauses),
      pauseMs: num(s.pauseMs),
      decodeMs: num(s.decodeMs),
      encodeMs: num(s.encodeMs),
      pktRecv: num(s.pktRecv),
      pktLost: num(s.pktLost),
      concealPct: num(s.concealPct),
      concealEvents: num(s.concealEvents),
      limitCpuMs: num(s.limitCpuMs),
      limitBwMs: num(s.limitBwMs),
      resChanges: num(s.resChanges),
      rttMs: num(s.rttMs),
      limit: str(s.limit, 32),
      limCpuPct: pct(s.limCpuPct),
      limBwPct: pct(s.limBwPct),
      limOtherPct: pct(s.limOtherPct),
      codec: str(s.codec, 64),
    };
  }

  function pct(v) {
    const n = num(v);
    return n === null ? null : Math.min(100, Math.max(0, n));
  }

  function bool(v) {
    return typeof v === 'boolean' ? v : null;
  }

  function envRow(e) {
    if (!e || typeof e !== 'object') return null;
    return {
      vis: e.vis === 'hidden' || e.vis === 'visible' ? e.vis : null,
      hiddenPct: pct(e.hiddenPct),
      visChanges: num(e.visChanges),
      focus: bool(e.focus),
      extended: bool(e.extended),
      dpr: num(e.dpr),
      scrW: num(e.scrW),
      scrH: num(e.scrH),
      winX: num(e.winX),
      winY: num(e.winY),
      vidW: num(e.vidW),
      vidH: num(e.vidH),
      elW: num(e.elW),
      elH: num(e.elH),
    };
  }

  /**
   * inject.js の stats ペイロード { pcs, env } を作り直す。
   * ページの表示状態はフレーム単位だが、描画層は PC 単位で持つので各 PC に載せる。
   * 不正な形なら null（bridge が捨てる）。
   */
  function sanitizePayload(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pcs)) return null;
    const pcs = sanitize(raw.pcs);
    if (!pcs.length) return null;
    const env = envRow(raw.env);
    for (const pc of pcs) pc.env = env;
    return { pcs };
  }


  // ------------------------------------------------------------ エクスポートの列

  /*
   * CSV / JSON の列（旧 WebRTC-analyzer の export.js から移植。列の並びは変えていない）。
   * [列名, (meta, sample) => 値]。値の丸めと日時の整形は SA.export の部品を使う。
   */
  const { round, localStamp } = globalThis.SA.exportFmt;
  const EXPORT_COLS = [
    ['time_local', (m, s) => localStamp(s.t)],
    ['time_iso', (m, s) => new Date(s.t).toISOString()],
    ['host', (m) => m.host],
    ['pc', (m) => m.pcId],
    ['direction', (m) => (m.dir === 'in' ? 'inbound' : 'outbound')],
    ['kind', (m) => m.kind],
    ['rid', (m) => m.rid],
    ['codec', (m, s) => s.codec],
    ['width', (m, s) => s.w],
    ['height', (m, s) => s.h],
    ['fps', (m, s) => round(s.fps, 1)],
    ['bitrate_bps', (m, s) => round(s.bps, 0)],
    ['target_bps', (m, s) => round(s.targetBps, 0)],
    ['jitter_ms', (m, s) => round(s.jitterMs, 2)],
    ['jitter_buffer_ms', (m, s) => round(s.jbMs, 1)],
    ['loss_pct', (m, s) => round(s.lossPct, 3)],
    ['freeze_count', (m, s) => s.freezes],
    ['freeze_duration_ms', (m, s) => round(s.freezeMs, 0)],
    ['nack_count', (m, s) => s.nack],
    ['retransmitted_packets', (m, s) => s.rtx],
    ['pli_count', (m, s) => s.pli],
    ['frames_dropped', (m, s) => s.dropped],
    ['rtt_ms', (m, s) => round(s.rttMs, 2)],
    ['quality_limitation', (m, s) => s.limit],
    ['avail_out_bps', (m, s) => round(s.availOutBps, 0)],
    ['avail_in_bps', (m, s) => round(s.availInBps, 0)],
    ['route', (m, s) => s.route],
    ['state', (m, s) => s.state],
    /*
     * 0.6.0 で追加。既存の列の位置を変えないよう末尾に足している。
     * nack / pli / fir / 再送は、受信行では「自分が出した数」、送信行では「相手から届いた数（と再送した数）」。
     */
    ['visible', (m, s) => (s.visible == null ? null : s.visible ? 1 : 0)],
    ['ssrc', (m, s) => s.ssrc],
    ['mid', (m, s) => s.mid],
    ['packets_received', (m, s) => s.pktRecv],
    ['packets_lost', (m, s) => s.pktLost],
    ['packets_discarded', (m, s) => s.discarded],
    ['fir_count', (m, s) => s.fir],
    ['key_frames', (m, s) => s.keyFrames],
    ['pause_count', (m, s) => s.pauses],
    ['pause_duration_ms', (m, s) => round(s.pauseMs, 0)],
    ['decode_ms_per_frame', (m, s) => round(s.decodeMs, 2)],
    ['concealed_pct', (m, s) => round(s.concealPct, 3)],
    ['concealment_events', (m, s) => s.concealEvents],
    ['source_width', (m, s) => s.srcW],
    ['source_height', (m, s) => s.srcH],
    ['source_fps', (m, s) => round(s.srcFps, 1)],
    ['audio_level', (m, s) => round(s.audioLevel, 4)],
    ['encode_ms_per_frame', (m, s) => round(s.encodeMs, 2)],
    ['limit_cpu_ms', (m, s) => round(s.limitCpuMs, 0)],
    ['limit_bandwidth_ms', (m, s) => round(s.limitBwMs, 0)],
    ['resolution_changes', (m, s) => s.resChanges],
    ['candidate_pair_changes', (m, s) => s.pairChanges],
    // 表示状態・画面構成と、制限理由ごとの時間割合（マルチディスプレイでの遮蔽誤判定の切り分け用）
    ['limit_cpu_pct', (m, s) => round(s.limCpuPct, 1)],
    ['limit_bandwidth_pct', (m, s) => round(s.limBwPct, 1)],
    ['limit_other_pct', (m, s) => round(s.limOtherPct, 1)],
    ['page_visibility', (m, s) => s.vis],
    ['page_hidden_pct', (m, s) => round(s.hiddenPct, 1)],
    ['page_visibility_changes', (m, s) => s.visChanges],
    ['page_focus', (m, s) => s.focus],
    ['screen_extended', (m, s) => s.extended],
    ['screen_width', (m, s) => s.scrW],
    ['screen_height', (m, s) => s.scrH],
    ['device_pixel_ratio', (m, s) => s.dpr],
    ['window_x', (m, s) => s.winX],
    ['window_y', (m, s) => s.winY],
    ['video_element_px_w', (m, s) => s.elW],
    ['video_element_px_h', (m, s) => s.elH],
    ['video_intrinsic_w', (m, s) => s.vidW],
    ['video_intrinsic_h', (m, s) => s.vidH],
  ];

  // ------------------------------------------------------------ 設定画面の表示

  /** 表示項目のラベル。defaults.fields のキーと対応する（旧 options.js から移植） */
  const FIELD_LABELS = {
    route: 'route（接続経路）',
    avail: 'avail（利用可能帯域）',
    codec: 'codec（コーデック）',
    resolution: '解像度',
    fps: 'FPS',
    bitrate: 'bitrate（ビットレート）',
    target: 'target（目標ビットレート）',
    jitter: 'jitter（ジッター）',
    buffer: 'buffer（ジッターバッファ遅延）',
    loss: 'loss（パケットロス）',
    freeze: 'freeze（フリーズ回数）',
    rtt: 'rtt（往復遅延）',
    limit: 'limit（送信品質の制限理由）',
    src: 'src（送信元解像度）',
    page: 'page（タブの表示状態・画面構成・表示サイズ）',
    limShare: 'lim（制限理由ごとの時間割合・解像度変更回数）',
    nack: 'nack（再送要求の回数）',
    pli: 'pli（キーフレーム要求の回数）',
    rtx: 'rtx（再送で回復したパケット数）',
    dropped: 'dropped（表示を捨てたフレーム数）',
    freezeDur: 'freeze時間（フリーズの長さ）',
    conceal: 'conceal（音声の補間率）',
  };

  /** しきい値の行定義 [キー, 表示名, 単位, 補足]。dir は defaults 側の仕様で、ここでは表示のみ */
  const THRESHOLDS = [
    ['jitterMs', 'jitter', 'ms', '到着間隔のばらつき。平均が低くてもバーストで乱れることがある'],
    ['bufferMs', 'buffer', 'ms', '実効遅延。jitter に対して大きすぎるならロスや順序入れ替わりの痕跡'],
    ['lossPct', 'loss', '%', '直近1サンプルでのパケットロス率'],
    ['rttMs', 'rtt', 'ms', '往復遅延'],
    ['freeze', 'freeze', '回', '直近1サンプルでのフリーズ増分（累積値ではない）。レポートでは期間中の合計回数と比べる'],
    ['fps', 'fps', 'fps', '受信映像のフレームレート。配信側が 15fps などの場合は、それに合わせて下げるか空欄にする'],
    ['concealPct', 'conceal', '%', '受信音声のうち、欠けて推測で埋めたサンプルの割合。音声の途切れ・ノイズの目安'],
    ['limitPct', '品質制限', '%', '送信レポート用。期間中に CPU・帯域による品質制限がかかっていた時間の割合（小窓では使わない）'],
  ];

  globalThis.SA.registry.register({
    id: 'webrtc',
    label: 'WebRTC',
    defaults: {
      /** 表示項目。false にすると小窓から消える */
      fields: {
        route: true,
        avail: true,
        codec: true,
        resolution: true,
        fps: true,
        bitrate: true,
        target: true,
        jitter: true,
        buffer: true,
        loss: true,
        freeze: true,
        rtt: true,
        limit: true,
        src: true,
        // 裏タブ／ウィンドウ遮蔽の誤判定（マルチディスプレイ）を見抜くための表示状態
        page: true,
        // 送信品質の制限理由ごとの時間割合と、それによる解像度変更回数
        limShare: true,
        // 再送・フリーズの切り分け用。小窓が縦に伸びるので既定では出さない
        nack: false,
        pli: false,
        rtx: false,
        dropped: false,
        freezeDur: false,
        // 受信音声の補間率。音声の途切れは他の項目に出ないので既定で出す
        conceal: true,
      },

      /*
       * しきい値。値がこれ以上になると warn / crit で色が変わる。
       *
       * buffer と rtt は WebRTC CDN 経由の実測に合わせてある。平常時の
       * ジッターバッファが 250〜300ms あるスタックでは 300ms を warn にすると
       * 常時警告になって役に立たない。逆に RTT は平常 50〜60ms なので、
       * 上昇の兆候を掴むには 150ms では遅すぎる。
       */
      thresholds: {
        jitterMs: { dir: 'above', warn: 30, crit: 50 },
        bufferMs: { dir: 'above', warn: 450, crit: 700 },
        lossPct: { dir: 'above', warn: 0.5, crit: 2 },
        rttMs: { dir: 'above', warn: 100, crit: 200 },
        /** 直近1サンプルでのフリーズ増分 */
        freeze: { dir: 'above', warn: 1, crit: 3 },
        /*
         * 受信映像のフレームレート。ほかと違い「低いほど悪い」ので dir: 'below'。
         * dir は仕様なので設定画面からは変えられない。15fps で配信している場合は
         * 常に警告になるので、配信側の fps に合わせて下げるか空欄にする。
         */
        fps: { dir: 'below', warn: 20, crit: 10 },
        /** 受信音声の補間率(%)。欠けた音声を推測で埋めたサンプルの割合 */
        concealPct: { dir: 'above', warn: 1, crit: 5 },
        /*
         * 送信映像に CPU・帯域による品質制限がかかっていた時間の割合(%)。
         * 期間全体で1つの値なので送信レポートだけが使う（小窓は limit の理由を色で出す）。
         */
        limitPct: { dir: 'above', warn: 10, crit: 30 },
      },
      /** 品質レポートの種類ごとの題名と時系列グラフ（collectors/webrtc/report.js） */
      report: {
        in: { title: 'WebRTC 受信品質レポート', charts: { bitrate: true, fps: true, buffer: true, loss: true, rtt: true, conceal: true } },
        out: { title: 'WebRTC 送信品質レポート', charts: { bitrate: true, fps: true, loss: true, rtt: true } },
      },
    },
    sanitize: sanitizePayload,
    exportCols: EXPORT_COLS,
    ui: Object.freeze({
      fieldLabels: FIELD_LABELS,
      thresholds: THRESHOLDS,
      /** 品質レポートの種類（設定画面と保存済みの履歴のボタン）。dir はその向きの記録がある履歴だけで開く */
      reports: {
        in: {
          label: '受信品質レポート',
          short: '受信',
          dir: 'in',
          charts: {
            bitrate: '受信ビットレート（映像）',
            fps: 'フレームレート',
            buffer: 'ジッターバッファ遅延',
            loss: 'パケットロス率',
            rtt: '往復遅延（RTT）',
            conceal: '音声の補間率',
          },
        },
        out: {
          label: '送信品質レポート',
          short: '送信',
          dir: 'out',
          charts: {
            bitrate: '送信ビットレートと推定上り帯域',
            fps: '送信とカメラのフレームレート',
            loss: 'パケットロス率（受け手の報告）',
            rtt: '往復遅延（RTT）',
          },
        },
      },
    }),
  });
})();
