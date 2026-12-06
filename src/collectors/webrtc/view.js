/*
 * Streaming Analyzer — WebRTC コレクターの小窓表示（ISOLATED world / document_idle）
 *
 * 旧 WebRTC-analyzer の overlay.js のうち、WebRTC 固有の部分（履歴の積み方と
 * PC・ストリームの描画）を移植したもの（#3）。小窓の枠・タブ・ドラッグ・全画面対応は
 * src/content/overlay.js、整形・スパークライン・しきい値判定は src/core/hud-kit.js が持つ。
 *
 * 履歴の永続化は ctx.persist（core/export.js の createPersister）に1サンプルずつ渡す。
 */
(() => {
  'use strict';

  const H = globalThis.SA.hud;
  const { bps, ms, count, share, pct, codec, esc } = H;

  /** これだけ更新が途絶えたPCは表示から落とす */
  const STALE_MS = 5000;
  /** Map の要素数の上限。実運用では 1タブに数本しか PC は無いので足りなくなることはない */
  const MAX_PCS = 24;
  const MAX_HISTORY = 96;

  /**
   * タブ1枚ぶんのモデルを作る。
   * ctx.cfg() は最新の設定（共通キー + collectors.webrtc）を返す。
   */
  function createModel(ctx) {
    /** 現在値。PC単位。 key = `${frameId}|${pcId}` */
    const store = new Map();
    /** 履歴。ストリーム単位。 key = `${frameId}|${pcId}|${dir}|${kind}|${rid}` */
    const history = new Map();

    function ingest(payload, frameId, host, now) {
      // 形の検証は bridge で済んでいるが、ここは Service Worker 越しの入口でもある。
      // 落ちると小窓が二度と復帰しないので、最低限の形だけは自分でも確かめる。
      if (!payload || !Array.isArray(payload.pcs)) return;
      for (const pc of payload.pcs) {
        if (!pc || !Array.isArray(pc.inbound) || !Array.isArray(pc.outbound)) continue;
        const key = `${frameId}|${pc.id}`;
        H.cap(store, MAX_PCS, key);
        store.set(key, { pc, host, at: now });
        for (const s of [...pc.inbound, ...pc.outbound]) record(frameId, host, pc, s, now);
      }
    }

    /** 1サンプルを履歴に積む。PC単位の値（rtt/route/帯域）も行に載せておくとCSVが扱いやすい */
    function record(frameId, host, pc, s, now) {
      const key = `${frameId}|${pc.id}|${s.dir}|${s.kind}|${s.rid ?? ''}`;
      let h = history.get(key);
      if (!h) {
        H.cap(history, MAX_HISTORY, key);
        h = { meta: { host, pcId: pc.id, dir: s.dir, kind: s.kind, rid: s.rid ?? '' }, samples: [] };
        history.set(key, h);
      }
      const sample = {
        t: now,
        w: s.w, h: s.h, fps: s.fps,
        bps: s.bps, targetBps: s.targetBps ?? null,
        jitterMs: s.jitterMs, jbMs: s.jbMs ?? null,
        lossPct: s.lossPct, freezes: s.freezes ?? null,
        nack: s.nack ?? null, pli: s.pli ?? null, rtx: s.rtx ?? null,
        dropped: s.dropped ?? null, freezeMs: s.freezeMs ?? null,
        fir: s.fir ?? null, keyFrames: s.keyFrames ?? null, discarded: s.discarded ?? null,
        pauses: s.pauses ?? null, pauseMs: s.pauseMs ?? null,
        decodeMs: s.decodeMs ?? null, encodeMs: s.encodeMs ?? null,
        pktRecv: s.pktRecv ?? null, pktLost: s.pktLost ?? null,
        concealPct: s.concealPct ?? null, concealEvents: s.concealEvents ?? null,
        srcW: s.srcW ?? null, srcH: s.srcH ?? null, srcFps: s.srcFps ?? null, audioLevel: s.audioLevel ?? null,
        limitCpuMs: s.limitCpuMs ?? null, limitBwMs: s.limitBwMs ?? null, resChanges: s.resChanges ?? null,
        // 再接続や SSRC 変更の検出用。履歴のキーには含めず、サンプルに載せる
        ssrc: s.ssrc ?? null, mid: s.mid ?? null,
        // 送信は remote-inbound-rtp 由来のRTT、受信はPC全体のRTTを使う
        rttMs: s.rttMs ?? pc.rttMs ?? null,
        limit: s.limit ?? null, codec: s.codec ?? null,
        limCpuPct: s.limCpuPct ?? null, limBwPct: s.limBwPct ?? null, limOtherPct: s.limOtherPct ?? null,
        // ページの表示状態。裏タブ／ウィンドウ遮蔽の誤判定で品質が落ちていないかを追う
        vis: pc.env?.vis ?? null, hiddenPct: pc.env?.hiddenPct ?? null,
        visChanges: pc.env?.visChanges ?? null, focus: pc.env?.focus ?? null,
        extended: pc.env?.extended ?? null, dpr: pc.env?.dpr ?? null,
        scrW: pc.env?.scrW ?? null, scrH: pc.env?.scrH ?? null,
        winX: pc.env?.winX ?? null, winY: pc.env?.winY ?? null,
        vidW: pc.env?.vidW ?? null, vidH: pc.env?.vidH ?? null,
        elW: pc.env?.elW ?? null, elH: pc.env?.elH ?? null,
        state: pc.state, route: pc.route ?? null, pairChanges: pc.pairChanges ?? null,
        /*
         * タブが表示されていたか。非表示のタブはブラウザが描画を間引くので、
         * 受信側の fps・dropped はその間の値を品質評価に使えない。
         */
        visible: !document.hidden,
        /*
         * availableOutgoingBitrate は candidate-pair の値で、送信が1本も無くても
         * 既定値（Chrome では 300kbps）が入ってくる。受信専用の接続でこれを載せると
         * 「送信できる帯域」を測ったように見えて誤読を招くので、送信が無ければ捨てる。
         * 受信側も同様。availableIncomingBitrate は Chrome がほぼ返さないため、
         * 多くの場合は元から null になる。
         */
        availOutBps: pc.outbound.length ? (pc.availOutBps ?? null) : null,
        availInBps: pc.inbound.length ? (pc.availInBps ?? null) : null,
      };
      h.samples.push(sample);

      const cutoff = now - ctx.cfg().historyMinutes * 60000;
      while (h.samples.length && h.samples[0].t < cutoff) h.samples.shift();

      // 履歴の永続化（トップフレームで persist が ON のときだけ ctx.persist が渡される）
      ctx.persist?.(key, h.meta, sample);
    }

    function streamKey(entryKey, s) {
      return `${entryKey}|${s.dir}|${s.kind}|${s.rid ?? ''}`;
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

    /** 小窓の本文の HTML と、重大(crit)の数 */
    function compose() {
      const entries = live().sort(
        (a, b) => a[1].host.localeCompare(b[1].host) || a[1].pc.id.localeCompare(b[1].pc.id)
      );
      let alarms = 0;
      const html = entries.map(([key, entry]) => {
        const r = renderPc(key, entry);
        alarms += r.crit;
        return r.html;
      });
      return { html: html.join('') || stopped(), alarms };
    }

    function stopped() {
      if (!history.size) return '<div class="empty">no active connection</div>';
      return '<div class="empty">配信が停止しました。<br>⋯ から、または設定画面の「保存済みの履歴」から書き出せます。</div>';
    }

    function level(metric, v) {
      const c = ctx.cfg();
      return H.level(c, c.collectors.webrtc.thresholds, metric, v);
    }

    function renderPc(key, entry) {
      const pc = entry.pc;
      const state = String(pc.state || 'unknown');
      let crit = 0;

      const rttLv = level('rttMs', pc.rttMs);
      if (rttLv === 'crit') crit++;

      const conn = metrics([
        { key: 'route', label: 'route', value: pc.route ? pc.route + (pc.protocol ? ` (${pc.protocol})` : '') : null },
        { key: 'rtt', label: 'rtt', value: ms(pc.rttMs), level: rttLv, field: 'rttMs' },
        { key: 'avail', label: 'avail↑', value: pc.outbound.length ? bps(pc.availOutBps) : null, field: 'availOutBps' },
        { key: 'avail', label: 'avail↓', value: pc.inbound.length ? bps(pc.availInBps) : null, field: 'availInBps' },
        ...pageItems(pc.env),
      ], firstSamples(key));
      if (pc.env?.vis === 'hidden' && ctx.cfg().alerts) crit++;

      const streams = [...pc.inbound, ...pc.outbound].map((s) => {
        const r = renderStream(key, s);
        crit += r.crit;
        return r.html;
      });

      return {
        crit,
        html: `<div class="pc">
          <div class="pc-head">
            <span class="src">${esc(entry.host)} · ${esc(pc.id)}</span>
            <span class="state state-${esc(state)}">${esc(state)}</span>
          </div>
          ${conn}
          ${streams.join('')}
        </div>`,
      };
    }

    function renderStream(entryKey, s) {
      const h = history.get(streamKey(entryKey, s));
      const samples = h ? h.samples : [];

      const jitterLv = level('jitterMs', s.jitterMs);
      const bufferLv = level('bufferMs', s.jbMs);
      const lossLv = level('lossPct', s.lossPct);
      const rttLv = level('rttMs', s.rttMs);
      const freezeLv = level('freeze', freezeDelta(samples));
      // fps は受信映像だけ判定する。送信側の fps は送り手の設定次第で、低くても劣化とは限らない
      const fpsLv = s.dir === 'in' && s.kind === 'video' ? level('fps', s.fps) : '';
      const concealLv = level('concealPct', s.concealPct);
      const crit = [jitterLv, bufferLv, lossLv, rttLv, freezeLv, fpsLv, concealLv].filter((l) => l === 'crit').length;

      const items =
        s.dir === 'in'
          ? [
              { key: 'bitrate', label: 'bitrate', value: bps(s.bps), field: 'bps' },
              { key: 'jitter', label: 'jitter', value: ms(s.jitterMs), level: jitterLv, field: 'jitterMs' },
              { key: 'loss', label: 'loss', value: pct(s.lossPct), level: lossLv, field: 'lossPct' },
              { key: 'buffer', label: 'buffer', value: ms(s.jbMs), level: bufferLv, field: 'jbMs' },
              { key: 'freeze', label: 'freeze', value: s.freezes != null ? String(s.freezes) : null, level: freezeLv, field: 'freezes' },
              { key: 'conceal', label: 'conceal', value: pct(s.concealPct), level: concealLv, field: 'concealPct' },
              // 以下は直近1サンプルでの増分。loss 0% なのに固まる原因の切り分けに使う
              { key: 'freezeDur', label: 'frz time', value: ms(s.freezeMs), level: s.freezeMs > 0 ? 'warn' : '', field: 'freezeMs' },
              { key: 'nack', label: 'nack', value: count(s.nack), field: 'nack' },
              { key: 'rtx', label: 'rtx', value: count(s.rtx), field: 'rtx' },
              { key: 'pli', label: 'pli', value: count(s.pli), level: s.pli > 0 ? 'warn' : '', field: 'pli' },
              { key: 'dropped', label: 'dropped', value: count(s.dropped), level: s.dropped > 0 ? 'warn' : '', field: 'dropped' },
            ]
          : [
              { key: 'bitrate', label: 'bitrate', value: bps(s.bps), field: 'bps' },
              { key: 'target', label: 'target', value: bps(s.targetBps), field: 'targetBps' },
              { key: 'rtt', label: 'rtt', value: ms(s.rttMs), level: rttLv, field: 'rttMs' },
              { key: 'jitter', label: 'jitter', value: ms(s.jitterMs), level: jitterLv, field: 'jitterMs' },
              { key: 'loss', label: 'loss', value: pct(s.lossPct), level: lossLv, field: 'lossPct' },
              // 送信品質が落ちた原因。ここが cpu / bandwidth なら送信側がボトルネック
              { key: 'limit', label: 'limit', value: s.limit, level: s.limit ? 'warn' : '' },
              { key: 'limShare', label: 'lim cpu', value: share(s.limCpuPct), level: s.limCpuPct > 0 ? 'warn' : '', field: 'limCpuPct' },
              { key: 'limShare', label: 'lim bw', value: share(s.limBwPct), level: s.limBwPct > 0 ? 'warn' : '', field: 'limBwPct' },
              { key: 'limShare', label: 'lim other', value: share(s.limOtherPct), level: s.limOtherPct > 0 ? 'warn' : '', field: 'limOtherPct' },
              { key: 'limShare', label: 'res chg', value: s.resChanges ? String(s.resChanges) : null, level: 'warn', field: 'resChanges' },
              { key: 'src', label: 'src', value: s.srcW && s.w && s.srcW !== s.w ? `${s.srcW}×${s.srcH}` : null, level: 'warn' },
            ];

      return {
        crit,
        html: `<div class="stream">
          ${streamHead(s.dir === 'in' ? '↓' : '↑', s.dir, s, fpsLv)}
          ${metrics(items, samples)}
        </div>`,
      };
    }

    function streamHead(arrow, dir, s, fpsLv) {
      const fields = ctx.cfg().collectors.webrtc.fields;
      const res = fields.resolution && s.w && s.h ? esc(`${s.w}×${s.h}`) : null;
      const f =
        fields.fps && s.fps != null
          ? `<span class="v ${fpsLv || ''}">${esc(`${s.fps < 10 ? s.fps.toFixed(1) : Math.round(s.fps)}fps`)}</span>`
          : null;
      // 音声には解像度もFPSも無い。ビットレートは下の一覧に出るので見出しは空でよい。
      const main = [res, f].filter(Boolean).join(' ');
      const kind = s.rid ? `${s.kind}·${s.rid}` : s.kind;
      return `<div class="stream-head">
        <span class="arrow ${dir}">${arrow}</span>
        <span class="kind">${esc(kind)}</span>
        <span class="head-main">${main}</span>
        <span class="codec">${fields.codec ? esc(codec(s.codec)) : ''}</span>
      </div>`;
    }

    function metrics(items, samples) {
      const c = ctx.cfg();
      return H.metrics(c, c.collectors.webrtc.fields, items, samples);
    }

    /**
     * ページの表示状態。hidden は「裏タブ」または「ウィンドウが隠れている」と
     * ブラウザが判定した状態で、マルチディスプレイでは誤判定のことがある。
     */
    function pageItems(env) {
      if (!env) return [];
      const hiddenNow = env.vis === 'hidden';
      const partly = !hiddenNow && env.hiddenPct > 0;
      const page = hiddenNow ? 'hidden' : partly ? `visible (hidden ${Math.round(env.hiddenPct)}%)` : env.vis;
      const screens =
        env.scrW && env.scrH
          ? `${env.extended ? 'multi' : env.extended === false ? 'single' : '?'} ${env.scrW}×${env.scrH}` +
            (env.dpr ? ` @${+env.dpr.toFixed(2)}x` : '')
          : null;
      // 表示サイズより実映像が大きければ問題ない。表示が小さいとレイヤーが下がりうる
      const view = env.elW && env.vidW ? `${env.elW}×${env.elH} ← ${env.vidW}×${env.vidH}` : null;
      return [
        { key: 'page', label: 'page', value: page, level: hiddenNow ? 'crit' : partly ? 'warn' : '', field: 'hiddenPct' },
        { key: 'page', label: 'focus', value: env.focus == null ? null : env.focus ? 'yes' : 'no' },
        { key: 'page', label: 'screen', value: screens, level: env.extended ? 'warn' : '' },
        { key: 'page', label: 'view', value: view, level: env.elW && env.vidW && env.elW < env.vidW / 2 ? 'warn' : '' },
      ];
    }

    /** PC単位の値（rtt/帯域）用に、そのPCのどれか1本のストリーム履歴を借りる */
    function firstSamples(entryKey) {
      for (const [k, h] of history) if (k.startsWith(entryKey + '|')) return h.samples;
      return [];
    }

    /** 直近1サンプルでのフリーズ増分。累積値のままではアラートに使えない */
    function freezeDelta(samples) {
      for (let i = samples.length - 1; i > 0; i--) {
        const a = samples[i - 1].freezes;
        const b = samples[i].freezes;
        if (a != null && b != null) return Math.max(0, b - a);
      }
      return null;
    }

    return {
      ingest,
      compose,
      prune,
      /** いま値が届いている PC があるか */
      isLive: () => live().length > 0,
      /** 履歴が残っているか（配信が止まっても、保持期間内は小窓を閉じない） */
      hasHistory: () => history.size > 0,
      clear: () => history.clear(),
      /** エクスポート用。全ストリームの { meta, s } を時刻順で */
      allRows() {
        const rows = [];
        for (const h of history.values()) for (const s of h.samples) rows.push({ meta: h.meta, s });
        rows.sort((a, b) => a.s.t - b.s.t);
        return rows;
      },
    };
  }

  globalThis.SA.registry.extend('webrtc', { createModel });
})();
