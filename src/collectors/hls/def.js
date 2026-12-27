/*
 * Streaming Analyzer — HLS コレクターの定義（ISOLATED world / 拡張ページ）
 *
 * docs/architecture.md §3.2 の契約に沿う。旧 HLS-analyzer v1.0.0 から移植（#7）。
 *   defaults   : 旧 src/common/config.js の fields / thresholds
 *   sanitize   : 旧 src/content/bridge.js の検証（既知のフィールドだけを写し取って作り直す）
 *   exportCols : 旧 src/common/export.js の CSV / JSON の列（並びは変えていない）
 *   ui         : 旧 src/options/options.js の表示項目・しきい値のラベル
 *
 * 小窓の描画は view.js、AI 向けの説明は ai.js、レポート判定は #5 で移植する。
 */
(() => {
  'use strict';

  /*
   * ページ側は同じ world から偽のメトリクスを postMessage できる。信用せず、
   * 既知のフィールドだけを写し取って作り直す（players の上限・文字列長の制限も同じ理由）。
   */
  const MAX_PLAYERS = 8;
  const MAX_STR = 64;

  function str(v, max = MAX_STR) {
    return typeof v === 'string' && v ? v.slice(0, max) : null;
  }

  function num(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  function bool(v) {
    return typeof v === 'boolean' ? v : null;
  }

  const STATES = new Set(['playing', 'paused', 'stalled', 'frozen', 'ended']);

  function netRow(n) {
    if (!n || typeof n !== 'object') return null;
    return {
      live: bool(n.live),
      targetDur: num(n.targetDur),
      segDur: num(n.segDur),
      variantIndex: num(n.variantIndex),
      variantCount: num(n.variantCount),
      variantBps: num(n.variantBps),
      variantRes: str(n.variantRes, 24),
      codecs: str(n.codecs, 64),
      switches: num(n.switches),
      cached: bool(n.cached),
      repeat: bool(n.repeat),
      downloadBps: num(n.downloadBps),
      segKind: n.segKind === 'init' || n.segKind === 'segment' || n.segKind === 'part' ? n.segKind : null,
      // LL-HLS（#11）
      partTarget: num(n.partTarget),
      targetLatency: num(n.targetLatency),
      blockingReload: bool(n.blockingReload),
      segWaitMs: num(n.segWaitMs),
      segBytes: num(n.segBytes),
      segMs: num(n.segMs),
      segSeq: num(n.segSeq),
      headroom: num(n.headroom),
      plReloadSec: num(n.plReloadSec),
      errors: num(n.errors),
      data: dataRow(n.data),
    };
  }

  /** 重畳データの種類。ここに無い値は捨てる */
  const DATA_KINDS = Object.freeze({
    scte35: 'SCTE-35',
    id3: 'ID3',
    klv: 'KLV',
    dvbsub: 'DVB字幕',
    teletext: '文字放送',
    emsg: 'emsg',
    daterange: 'DATERANGE',
    other: 'その他',
  });

  function dataRow(d) {
    if (!d || typeof d !== 'object') return null;
    return {
      checked: num(d.checked),
      unreadable: num(d.unreadable),
      kinds: Array.isArray(d.kinds) ? Object.keys(DATA_KINDS).filter((k) => d.kinds.includes(k)) : [],
      scteSeg: num(d.scteSeg),
      sctePl: num(d.sctePl),
      scteOut: num(d.scteOut),
      scteIn: num(d.scteIn),
      scteLast: str(d.scteLast, 96),
      id3: num(d.id3),
      id3Last: str(d.id3Last, 96),
      errors: num(d.errors),
    };
  }

  function playerRow(p) {
    if (!p || typeof p !== 'object') return null;
    const id = str(p.id, 32);
    if (!id) return null;
    return {
      id,
      state: STATES.has(p.state) ? p.state : 'unknown',
      w: num(p.w),
      h: num(p.h),
      fps: num(p.fps),
      bufferSec: num(p.bufferSec),
      latencySec: num(p.latencySec),
      stalls: num(p.stalls),
      stallSec: num(p.stallSec),
      stallDelta: num(p.stallDelta),
      freezes: num(p.freezes),
      freezeSec: num(p.freezeSec),
      freezeDelta: num(p.freezeDelta),
      visible: bool(p.visible),
      droppedPct: num(p.droppedPct),
    };
  }

  /** inject.js の stats ペイロード { net, players } を作り直す。不正な形なら null（bridge が捨てる） */
  function sanitizePayload(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.players)) return null;
    const net = netRow(raw.net);
    if (!net) return null;
    return { net, players: raw.players.slice(0, MAX_PLAYERS).map(playerRow).filter(Boolean) };
  }

  // ------------------------------------------------------------ エクスポートの列

  const { round, localStamp } = globalThis.SA.exportFmt;
  const tf = (v) => (v == null ? '' : v ? 'true' : 'false');
  /** [列名, (meta, sample) => 値]。旧 HLS-analyzer と同じ並び・同じ表記 */
  const EXPORT_COLS = [
    ['time_local', (m, s) => localStamp(s.t)],
    ['time_iso', (m, s) => new Date(s.t).toISOString()],
    ['host', (m) => m.host],
    ['frame', (m) => m.frame],
    ['mode', (m, s) => (s.live === true ? 'LIVE' : s.live === false ? 'VOD' : '')],
    ['state', (m, s) => s.state],
    ['width', (m, s) => s.w],
    ['height', (m, s) => s.h],
    ['fps', (m, s) => round(s.fps, 1)],
    ['variant_index', (m, s) => (s.variantIndex != null ? s.variantIndex + 1 : null)],
    ['variant_count', (m, s) => s.variantCount],
    ['variant_bps', (m, s) => s.variantBps],
    ['variant_resolution', (m, s) => s.variantRes],
    ['codecs', (m, s) => s.codecs],
    ['variant_switches', (m, s) => s.switches],
    ['buffer_sec', (m, s) => round(s.bufferSec, 2)],
    ['headroom', (m, s) => round(s.headroom, 2)],
    ['download_bps', (m, s) => round(s.downloadBps, 0)],
    // init（#EXT-X-MAP）は尺を持たない。segment_duration_sec が空の行を見分けるため
    ['segment_kind', (m, s) => s.segKind],
    ['segment_bytes', (m, s) => s.segBytes],
    ['segment_download_ms', (m, s) => round(s.segMs, 0)],
    ['segment_duration_sec', (m, s) => round(s.segDur, 3)],
    ['target_duration_sec', (m, s) => s.targetDur],
    ['live_latency_sec', (m, s) => round(s.latencySec, 2)],
    ['stall_count', (m, s) => s.stalls],
    ['stall_total_sec', (m, s) => round(s.stallSec, 2)],
    ['freeze_count', (m, s) => s.freezes],
    ['freeze_total_sec', (m, s) => round(s.freezeSec, 2)],
    ['visible', (m, s) => tf(s.visible)],
    ['dropped_pct', (m, s) => round(s.droppedPct, 3)],
    // キャッシュ由来の行は回線の実力を表さない。true の行は DL速度・余裕度の評価から外す
    ['from_cache', (m, s) => tf(s.cached)],
    // 2回目以降の取得（VOD の巡回監視など）。キャッシュを判定できない配信での代替
    ['segment_repeat', (m, s) => tf(s.repeat)],
    ['playlist_reload_sec', (m, s) => round(s.plReloadSec, 2)],
    ['http_errors', (m, s) => s.errors],
    // 2.0.0 で追加（既存の列の位置を変えないよう末尾に足す）。同じ値が続く行を見分けるため
    ['segment_seq', (m, s) => s.segSeq],
    // LL-HLS（#11）。LL-HLS でない配信では空欄
    ['part_target_sec', (m, s) => s.partTarget],
    ['target_latency_sec', (m, s) => s.targetLatency],
    ['segment_wait_ms', (m, s) => round(s.segWaitMs, 0)],
    // 重畳データ。どれも計測開始からの累計（同じ信号は1回だけ数える）
    ['data_kinds', (m, s) => s.dataKinds],
    ['data_segments_checked', (m, s) => s.dataChecked],
    ['data_segments_unreadable', (m, s) => s.dataUnreadable],
    ['scte35_segment_count', (m, s) => s.scteSeg],
    ['scte35_playlist_count', (m, s) => s.sctePl],
    ['scte35_out_count', (m, s) => s.scteOut],
    ['scte35_in_count', (m, s) => s.scteIn],
    ['scte35_last', (m, s) => s.scteLast],
    ['id3_count', (m, s) => s.id3],
    ['id3_last', (m, s) => s.id3Last],
    ['data_errors', (m, s) => s.dataErrors],
  ];

  // ------------------------------------------------------------ 設定画面の表示

  const FIELD_LABELS = {
    variant: 'variant（バリアントと宣言ビットレート）',
    codec: 'codec（コーデック）',
    resolution: '解像度（実際に再生中のもの）',
    fps: 'FPS',
    buffer: 'buffer（バッファ長）',
    headroom: '余裕度（セグメント尺 ÷ DL時間）',
    download: 'DL速度（実測スループット）',
    segment: 'segment（直近セグメントのサイズとDL時間）',
    latency: 'ライブ遅延',
    stall: 'stall（リバッファ）',
    freeze: 'フリーズ（バッファがあるのに絵が止まる）',
    dropped: 'ドロップフレーム率',
    switches: 'バリアント切替回数',
    errors: 'HTTPエラー件数',
    reload: 'プレイリスト再読込間隔',
    data: '重畳データの種類（SCTE-35・ID3・KLV など）',
    scte35: 'SCTE-35（広告の切替信号の数）',
    id3: 'ID3（時刻付きメタデータの数）',
    dataErrors: '重畳データの異常件数',
  };

  /** しきい値の行定義 [キー, 表示名, 単位, 補足]。dir は defaults 側の仕様で、ここでは表示のみ */
  const THRESHOLDS = [
    ['bufferSec', 'buffer', '秒', 'バッファ長。痩せると stall する。HLS におけるジッターバッファ相当'],
    ['headroom', '余裕度', '倍', 'セグメント尺 ÷ ダウンロード時間。1.0 を割ると再生に追いつかず必ず stall する'],
    ['droppedPct', 'ドロップ', '%', 'デコードしたが表示を捨てたフレームの割合'],
    ['latencySec', 'ライブ遅延', '秒', 'ライブ端からの距離。LIVE のときのみ意味がある'],
    ['stall', 'stall', '回', '直近60秒の stall 回数（累積値ではない）'],
    ['freeze', 'フリーズ', '回', 'バッファは足りているのにデコードが進まなかった直近60秒の回数。タブが非表示のときは数えない'],
    ['errors', 'HTTPエラー', '件', '直近60秒の HTTP エラー件数（累積値ではない）'],
    ['dataErrors', 'データ異常', '件', 'SCTE-35 の CRC 不一致や、途中で切れた SCTE-35 / ID3 の直近60秒の件数'],
  ];

  /*
   * 低遅延の配信では、バッファは目標遅延より長くなりえない（ライブ端より先は取れない）。
   * LL-HLS の目標遅延 1.5 秒の配信に「5 秒以下で警告」を当てると、正常でも常に不良になる（#11）。
   * サーバーが目標遅延（PART-HOLD-BACK / HOLD-BACK）を示しているときは、バッファのしきい値を
   * その半分（警告）・4 分の 1（重大）までに抑える。通常の LIVE（HOLD-BACK は数十秒）や VOD では変わらない。
   */
  const LL_BUFFER = Object.freeze({ warn: 0.5, crit: 0.25 });

  function effectiveThresholds(th, targetLatency) {
    if (!(targetLatency > 0) || !th?.bufferSec) return th;
    const b = th.bufferSec;
    const cap = (v, k) => (v == null ? v : Math.min(v, +(targetLatency * k).toFixed(2)));
    const warn = cap(b.warn, LL_BUFFER.warn);
    const crit = cap(b.crit, LL_BUFFER.crit);
    if (warn === b.warn && crit === b.crit) return th;
    return { ...th, bufferSec: { ...b, warn, crit, adjusted: targetLatency } };
  }

  globalThis.SA.registry.register({
    id: 'hls',
    effectiveThresholds,
    dataKinds: DATA_KINDS,
    label: 'HLS',
    defaults: {
      /** 表示項目。false にすると小窓から消える */
      fields: {
        variant: true,
        codec: true,
        resolution: true,
        fps: true,
        buffer: true,
        headroom: true,
        download: true,
        segment: true,
        latency: true,
        stall: true,
        freeze: true,
        dropped: true,
        switches: true,
        errors: true,
        reload: true,
        data: true,
        scte35: true,
        id3: true,
        dataErrors: true,
      },
      /*
       * しきい値。HLS には「低いほど悪い」指標がある（バッファ長・余裕度）。
       * dir: 'below' がその向きを表す。dir は仕様なので設定画面からは変更できない。
       */
      thresholds: {
        bufferSec: { dir: 'below', warn: 5, crit: 2 },
        headroom: { dir: 'below', warn: 2, crit: 1 },
        droppedPct: { dir: 'above', warn: 1, crit: 5 },
        latencySec: { dir: 'above', warn: 30, crit: 60 },
        /*
         * stall / フリーズ / HTTP エラーは直近60秒の回数で判定する（#22）。1サンプルの増分では
         * 1秒に2回増えることがほぼ無く、crit が事実上鳴らなかった。
         */
        stall: { dir: 'above', warn: 1, crit: 2 },
        freeze: { dir: 'above', warn: 1, crit: 2 },
        errors: { dir: 'above', warn: 1, crit: 3 },
        dataErrors: { dir: 'above', warn: 1, crit: 3 },
      },
      /** 品質レポートの題名と時系列グラフ（collectors/hls/report.js） */
      report: {
        play: { title: 'HLS 再生品質レポート', charts: { buffer: true, bitrate: true, headroom: true, latency: true, dropped: true } },
      },
    },
    sanitize: sanitizePayload,
    exportCols: EXPORT_COLS,
    ui: Object.freeze({
      fieldLabels: FIELD_LABELS,
      thresholds: THRESHOLDS,
      /** 品質レポートの種類（設定画面と保存済みの履歴のボタン） */
      reports: {
        play: {
          label: '再生品質レポート',
          short: 'レポート',
          charts: {
            buffer: 'バッファ長',
            bitrate: 'ビットレートとDL速度',
            headroom: '余裕度',
            latency: 'ライブ遅延（LIVEのみ）',
            dropped: 'ドロップフレーム率',
          },
        },
      },
    }),
  });
})();
