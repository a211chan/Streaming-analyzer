/*
 * Streaming Analyzer — HLS コレクターの小窓表示（ISOLATED world / document_idle）
 *
 * 旧 HLS-analyzer の overlay.js のうち、HLS 固有の部分（履歴の積み方とフレームごとの描画）を
 * 移植したもの（#7）。枠・タブ・ドラッグは src/content/overlay.js、整形・スパークライン・
 * しきい値判定は src/core/hud-kit.js が持つ。
 *
 * 単位はフレーム（frameId）。1フレームに複数の <video> があっても、主たる1つ（再生中で
 * 解像度がいちばん大きいもの）を代表にする。網羅より読みやすさを取る（旧版と同じ判断）。
 */
(() => {
  'use strict';

  const H = globalThis.SA.hud;
  const { bps, pct, esc } = H;

  /** これだけ更新が途絶えたフレームは表示から落とす */
  const STALE_MS = 5000;
  /** ページ側は iframe を大量に作れば frameId を無限に増やせる。頭打ちにする */
  const MAX_FRAMES = 24;
  /** stall / フリーズ / HTTP エラーを数える窓(ms)。しきい値はこの窓の中の回数と比べる */
  const WINDOW_MS = 60000;

  function createModel(ctx) {
    /** 現在値。 key = frameId */
    const store = new Map();
    /** 履歴。 key = frameId */
    const history = new Map();

    function ingest(payload, frameId, host, now) {
      // 形の検証は bridge で済んでいるが、ここは Service Worker 越しの入口でもある
      if (!payload || !payload.net || typeof payload.net !== 'object' || !Array.isArray(payload.players)) return;
      const player = pickPlayer(payload.players);
      H.cap(store, MAX_FRAMES, frameId);
      store.set(frameId, { net: payload.net, player, host, at: now });
      record(frameId, host, payload.net, player, now);
    }

    function pickPlayer(players) {
      if (!players.length) return null;
      const playing = players.filter((p) => p && (p.state === 'playing' || p.state === 'stalled'));
      const pool = playing.length ? playing : players.filter(Boolean);
      return pool.slice().sort((a, b) => (b.w ?? 0) * (b.h ?? 0) - (a.w ?? 0) * (a.h ?? 0))[0] || null;
    }

    function record(frameId, host, net, player, now) {
      const key = String(frameId);
      let h = history.get(key);
      if (!h) {
        H.cap(history, MAX_FRAMES, key);
        // frame は「どのプレーヤーの行か」を復元する唯一の手がかり（iframe で複数並ぶ構成）
        h = { meta: { host, frame: frameId }, samples: [] };
        history.set(key, h);
      }
      const prev = h.samples[h.samples.length - 1];
      const sample = {
        t: now,
        state: player?.state ?? null,
        w: player?.w ?? null,
        h: player?.h ?? null,
        fps: player?.fps ?? null,
        bufferSec: player?.bufferSec ?? null,
        latencySec: player?.latencySec ?? null,
        stalls: player?.stalls ?? null,
        stallSec: player?.stallSec ?? null,
        stallDelta: player?.stallDelta ?? null,
        freezes: player?.freezes ?? null,
        freezeSec: player?.freezeSec ?? null,
        freezeDelta: player?.freezeDelta ?? null,
        visible: player?.visible ?? null,
        droppedPct: player?.droppedPct ?? null,
        cached: net.cached ?? null,
        repeat: net.repeat ?? null,
        live: net.live,
        variantIndex: net.variantIndex,
        variantCount: net.variantCount,
        variantBps: net.variantBps,
        variantRes: net.variantRes,
        codecs: net.codecs,
        switches: net.switches,
        downloadBps: net.downloadBps,
        segKind: net.segKind,
        segBytes: net.segBytes,
        segMs: net.segMs,
        segDur: net.segDur,
        targetDur: net.targetDur,
        headroom: net.headroom,
        plReloadSec: net.plReloadSec,
        errors: net.errors,
        // HTTP エラーは累積で届く。しきい値と AI 向けの要約は増分で見る（書き出しの列には出さない）
        errorDelta: net.errors != null && prev?.errors != null ? Math.max(0, net.errors - prev.errors) : null,
        segSeq: net.segSeq ?? null,
        // LL-HLS（#11）
        partTarget: net.partTarget ?? null,
        targetLatency: net.targetLatency ?? null,
        segWaitMs: net.segWaitMs ?? null,
        // 重畳データ
        dataKinds: net.data ? net.data.kinds.join(' ') : null,
        dataChecked: net.data?.checked ?? null,
        dataUnreadable: net.data?.unreadable ?? null,
        scteSeg: net.data?.scteSeg ?? null,
        sctePl: net.data?.sctePl ?? null,
        scteOut: net.data?.scteOut ?? null,
        scteIn: net.data?.scteIn ?? null,
        scteLast: net.data?.scteLast ?? null,
        id3: net.data?.id3 ?? null,
        id3Last: net.data?.id3Last ?? null,
        dataErrors: net.data?.errors ?? null,
        // 最初の1件目から数えたいので、前のサンプルが無ければ 0 からの増分とする
        dataErrorDelta: net.data?.errors != null ? Math.max(0, net.data.errors - (prev?.dataErrors ?? 0)) : null,
      };
      h.samples.push(sample);
      // 直近60秒の回数。1サンプルの増分だと crit（2回）にほぼ届かないので窓で数える（#22）
      sample.stallWin = windowSum(h.samples, 'stallDelta', now);
      sample.freezeWin = windowSum(h.samples, 'freezeDelta', now);
      sample.errorWin = windowSum(h.samples, 'errorDelta', now);
      sample.dataErrorWin = windowSum(h.samples, 'dataErrorDelta', now);

      const cutoff = now - ctx.cfg().historyMinutes * 60000;
      while (h.samples.length && h.samples[0].t < cutoff) h.samples.shift();

      ctx.persist?.(key, h.meta, sample);
    }

    function live() {
      const now = Date.now();
      for (const [k, v] of store) if (now - v.at > STALE_MS) store.delete(k);
      return [...store.entries()];
    }

    function prune() {
      const cutoff = Date.now() - ctx.cfg().historyMinutes * 60000;
      for (const [k, h] of history) {
        while (h.samples.length && h.samples[0].t < cutoff) h.samples.shift();
        if (!h.samples.length) history.delete(k);
      }
    }

    function compose() {
      const entries = live().sort((a, b) => a[1].host.localeCompare(b[1].host) || a[0] - b[0]);
      let alarms = 0;
      const html = entries.map(([frameId, entry]) => {
        const r = renderFrame(frameId, entry);
        alarms += r.crit;
        return r.html;
      });
      return { html: html.join('') || stopped(), alarms };
    }

    function stopped() {
      if (!history.size) return '<div class="empty">no active stream</div>';
      return '<div class="empty">配信が停止しました。<br>⋯ から、または設定画面の「保存済みの履歴」から書き出せます。</div>';
    }

    function cfgHls() {
      return ctx.cfg().collectors.hls;
    }

    /** 目標遅延の短い配信では、バッファのしきい値を目標遅延に合わせて抑える（def.js の effectiveThresholds） */
    let thNow = null;
    function level(metric, v) {
      return H.level(ctx.cfg(), thNow || cfgHls().thresholds, metric, v);
    }

    function renderFrame(frameId, entry) {
      const { net, player, host } = entry;
      thNow = globalThis.SA.registry.get('hls').effectiveThresholds(cfgHls().thresholds, net.targetLatency);
      const samples = history.get(String(frameId))?.samples ?? [];
      const state = player?.state ?? (net.errors ? 'error' : 'idle');

      const bufferLv = level('bufferSec', player?.bufferSec);
      const headroomLv = level('headroom', net.headroom);
      const droppedLv = level('droppedPct', player?.droppedPct);
      const latencyLv = level('latencySec', player?.latencySec);
      const latest = samples[samples.length - 1];
      const stallLv = level('stall', latest?.stallWin);
      const freezeLv = level('freeze', latest?.freezeWin);
      const errorLv = level('errors', latest?.errorWin);
      const dataLv = level('dataErrors', latest?.dataErrorWin);
      const d = net.data;
      const crit = [bufferLv, headroomLv, droppedLv, latencyLv, stallLv, freezeLv, errorLv, dataLv].filter((l) => l === 'crit').length;

      const mode = net.live === true ? (net.partTarget != null ? 'LL-HLS' : 'LIVE') : net.live === false ? 'VOD' : '';
      const variant =
        net.variantIndex != null && net.variantCount
          ? `${net.variantIndex + 1}/${net.variantCount}` + (net.variantBps ? ` · ${bps(net.variantBps)}` : '')
          : net.variantBps
            ? bps(net.variantBps)
            : null;

      const items = [
        { key: 'variant', label: 'variant', value: variant },
        { key: 'resolution', label: '解像度', value: player?.w && player?.h ? `${player.w}×${player.h}` : null },
        { key: 'fps', label: 'fps', value: player?.fps != null ? fmtFps(player.fps) : null, field: 'fps' },
        // HLS におけるジッターバッファ相当。痩せると stall する
        { key: 'buffer', label: 'buffer', value: sec(player?.bufferSec), level: bufferLv, field: 'bufferSec' },
        // 1.0 を割るとダウンロードが再生に追いつかない。HLS の健全性はまずここ
        {
          key: 'headroom',
          label: '余裕度',
          // 直近にキャッシュヒットがあったなら「回線を測れていない」ことを見えるようにする
          value: net.headroom != null ? ratio(net.headroom) + (net.cached || net.repeat ? ' (cache)' : '') : null,
          level: headroomLv,
          field: 'headroom',
        },
        { key: 'download', label: 'DL速度', value: bps(net.downloadBps), field: 'downloadBps' },
        { key: 'segment', label: 'segment', value: segLabel(net), field: 'segMs' },
        // サーバーが示す目標遅延（LL-HLS は PART-HOLD-BACK）と並べ、狙いどおり詰められているかを見せる
        {
          key: 'latency',
          label: 'ライブ遅延',
          value: player?.latencySec != null && net.targetLatency != null ? `${sec(player.latencySec)} / 目標 ${sec(net.targetLatency)}` : sec(player?.latencySec),
          level: latencyLv,
          field: 'latencySec',
        },
        { key: 'stall', label: 'stall', value: timesLabel(player?.stalls, player?.stallSec), level: stallLv, field: 'stalls' },
        // バッファがあるのに絵が止まった回数。stall とは別の失敗の仕方
        { key: 'freeze', label: 'フリーズ', value: timesLabel(player?.freezes, player?.freezeSec), level: freezeLv, field: 'freezes' },
        { key: 'dropped', label: 'ドロップ', value: pct(player?.droppedPct), level: droppedLv, field: 'droppedPct' },
        { key: 'switches', label: '切替', value: net.switches ? `${net.switches} 回` : null, field: 'switches' },
        { key: 'reload', label: 'PL再読込', value: net.live ? sec(net.plReloadSec) : null, field: 'plReloadSec' },
        { key: 'errors', label: 'HTTPエラー', value: net.errors ? `${net.errors} 件` : null, level: errorLv, field: 'errors' },
        { key: 'data', label: 'データ', value: dataLabel(d) },
        { key: 'scte35', label: 'SCTE-35', value: scteLabel(d) },
        { key: 'scte35', label: '直近の信号', value: d?.scteLast },
        { key: 'id3', label: 'ID3', value: d?.id3 ? `${d.id3} 件${d.id3Last ? ` · ${d.id3Last}` : ''}` : null },
        { key: 'dataErrors', label: 'データ異常', value: d?.errors ? `${d.errors} 件` : null, level: dataLv, field: 'dataErrors' },
      ];

      const c = ctx.cfg();
      return {
        crit,
        html: `<div class="pc">
          <div class="pc-head">
            <span class="src">${esc(host)}${mode ? ` · ${mode}` : ''}</span>
            <span class="state state-${esc(state)}">${esc(state)}</span>
          </div>
          ${net.variantRes || net.codecs ? headLine(net) : ''}
          ${H.metrics(c, cfgHls().fields, items, samples)}
        </div>`,
      };
    }

    function headLine(net) {
      return `<div class="stream-head">
        <span class="arrow in">↓</span>
        <span class="kind">HLS</span>
        <span class="head-main">${esc(net.variantRes || '')}</span>
        <span class="codec">${cfgHls().fields.codec ? esc(shortCodec(net.codecs)) : ''}</span>
      </div>`;
    }

    return {
      ingest,
      compose,
      prune,
      isLive: () => live().length > 0,
      hasHistory: () => history.size > 0,
      clear: () => history.clear(),
      allRows() {
        const rows = [];
        for (const h of history.values()) for (const s of h.samples) rows.push({ meta: h.meta, s });
        rows.sort((a, b) => a.s.t - b.s.t);
        return rows;
      },
    };
  }

  /** 直近 WINDOW_MS のあいだの増分の合計。値が1つも無ければ null */
  function windowSum(samples, field, now) {
    let sum = null;
    for (let i = samples.length - 1; i >= 0 && now - samples[i].t <= WINDOW_MS; i--) {
      const v = samples[i][field];
      if (v != null) sum = (sum ?? 0) + v;
    }
    return sum;
  }

  // ------------------------------------------------------------- 整形（HLS 固有）

  function bytes(v) {
    if (v == null) return null;
    if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(2) + ' MB';
    if (v >= 1024) return Math.round(v / 1024) + ' KB';
    return v + ' B';
  }

  function sec(v) {
    if (v == null) return null;
    return (v >= 100 ? Math.round(v) : v.toFixed(1)) + ' s';
  }

  function ratio(v) {
    if (v == null) return null;
    // ローカルやキャッシュヒットだと数千倍になる。判断に使うのは 1.0 付近なので頭打ちにする
    if (v >= 100) return '×99+';
    return '×' + v.toFixed(1);
  }

  function fmtFps(v) {
    return (v < 10 ? v.toFixed(1) : Math.round(v)) + ' fps';
  }

  function segLabel(net) {
    if (net.segBytes == null || net.segMs == null) return null;
    // LL-HLS の部分セグメントは「part」と付け、ヒントで待った時間があれば添える（DL時間には含めていない）
    const kind = net.segKind === 'part' ? 'part ' : '';
    const wait = net.segWaitMs ? ` (+待ち ${Math.round(net.segWaitMs)} ms)` : '';
    return `${kind}${bytes(net.segBytes)} / ${Math.round(net.segMs)} ms${wait}`;
  }

  /** 見つかった種類。「無い」と「読めなかった」は意味が違うので分けて出す */
  function dataLabel(d) {
    if (!d) return null;
    const names = globalThis.SA.registry.get('hls').dataKinds;
    // DATERANGE は入れ物なので、中の信号（SCTE-35）が分かっていれば省く
    const kinds = d.kinds.filter((k) => k !== 'daterange' || !d.kinds.includes('scte35'));
    if (kinds.length) return kinds.map((k) => names[k]).join(' / ');
    if (d.checked) return 'なし';
    return d.unreadable ? '読み取れない形式（暗号化など）' : null;
  }

  /** セグメント内とプレイリストの数を並べる。片方にしか無ければ、変換の途中で落ちた手がかりになる */
  function scteLabel(d) {
    if (!d || !(d.scteSeg || d.sctePl)) return null;
    return `映像内 ${d.scteSeg} / PL ${d.sctePl} · OUT ${d.scteOut} / IN ${d.scteIn}`;
  }

  function timesLabel(n, total) {
    if (n == null) return null;
    if (!n) return '0';
    return `${n} 回 / ${(total ?? 0).toFixed(1)} s`;
  }

  /** "avc1.640028,mp4a.40.2" → "avc1 / mp4a" */
  function shortCodec(codecs) {
    if (!codecs) return '';
    return String(codecs)
      .split(',')
      .map((c) => c.trim().split('.')[0])
      .filter(Boolean)
      .join(' / ');
  }

  globalThis.SA.registry.extend('hls', { createModel });
})();
