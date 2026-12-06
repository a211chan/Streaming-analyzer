/*
 * Streaming Analyzer — WebRTC の品質レポート（受信 / 送信）（#5）
 *
 * 旧 WebRTC-analyzer の report-recv.js / report-send.js と、report-lib.js のうち WebRTC 固有の集計
 * （PeerConnection ごとのまとめ・接続の出来事・経路の割合）をまとめたもの。
 * 章の枠組み・グラフ・しきい値判定は src/report/report-lib.js（SA.report）を使う。
 *
 * 設定は report.js が旧版と同じ形（cfg.thresholds / cfg.report.title / charts / sendTitle / sendCharts）に
 * 組み直して渡すので、判定のコードは旧版から変えていない。
 */
(() => {
  'use strict';

  const { num } = globalThis.SA.report;
  const KINDS = {};

  // ------------------------------------------------------------ WebRTC 固有の集計

  const W = (() => {
  /**
   * 1セッション（1ページ）の行を、指定した向きのストリームだけ PeerConnection ごとに束ね、
   * 時間の重ならない PeerConnection を再接続とみなして「視聴（送信なら配信）」の単位につなぐ。
   * 返り値: { other: 反対向きの行があったか, units: [[pc, pc, ...], ...] }
   *   pc = { pcId, host, start, end, rows: { [kind]: { [streamKey]: samples[] } } }
   */
  function groupByConnection(rows, dir, streamKey) {
    const pcs = new Map();
    let other = false;
    for (const { meta, s } of rows) {
      if (meta.dir !== dir) {
        other = true;
        continue;
      }
      if (meta.kind !== 'video' && meta.kind !== 'audio') continue;
      const k = `${meta.host}|${meta.pcId}`;
      let g = pcs.get(k);
      if (!g) pcs.set(k, (g = { pcId: meta.pcId, host: meta.host, start: s.t, end: s.t, rows: { video: {}, audio: {} } }));
      const sk = streamKey(meta, s);
      (g.rows[meta.kind][sk] ||= []).push({ ...s, pc: meta.pcId, rid: meta.rid || '' });
      if (s.t < g.start) g.start = s.t;
      if (s.t > g.end) g.end = s.t;
    }
    const units = [];
    for (const pc of [...pcs.values()].sort((a, b) => a.start - b.start)) {
      const u = units.find((x) => x.end < pc.start);
      if (u) {
        u.pcs.push(pc);
        u.end = pc.end;
      } else {
        units.push({ pcs: [pc], end: pc.end });
      }
    }
    return { other, units: units.map((u) => u.pcs) };
  }
  /** 接続の切断（connected から外れた区間）と経路の切り替えを出来事にする */
  function connectionEvents(base) {
    const events = [];
    let down = null, prevRoute = null, prevPairs = null, prevPc = null;
    for (const s of base) {
      if (s.pc !== prevPc) {
        down = null;
        prevRoute = prevPairs = null;
        prevPc = s.pc;
      }
      const bad = s.state === 'disconnected' || s.state === 'failed';
      if (bad && !down) {
        down = { t: s.t, end: s.t, kind: 'disconnect', state: s.state };
        events.push(down);
      } else if (bad && down) {
        down.end = s.t;
        if (s.state === 'failed') down.state = 'failed';
      } else if (!bad && down) {
        down.sec = (s.t - down.t) / 1000;
        down = null;
      }
      const routeChanged = s.route && prevRoute && s.route !== prevRoute;
      const pairChanged = num(s.pairChanges) && num(prevPairs) && s.pairChanges > prevPairs;
      if (routeChanged || pairChanged) events.push({ t: s.t, kind: 'route', from: prevRoute, to: s.route });
      if (s.route) prevRoute = s.route;
      if (num(s.pairChanges)) prevPairs = s.pairChanges;
    }
    return events;
  }
  /** 再接続（PeerConnection のつなぎ目）を出来事にする */
  function reconnectEvents(pcs) {
    const out = [];
    for (let i = 1; i < pcs.length; i++) {
      out.push({ t: pcs[i].start, kind: 'reconnect', gap: (pcs[i].start - pcs[i - 1].end) / 1000, from: pcs[i - 1].pcId, to: pcs[i].pcId });
    }
    return out;
  }
  /** 接続経路ごとの時間 */
  function routeShare(base, startT) {
    const routes = new Map();
    for (const s of base) if (s.route && s.t >= startT) routes.set(s.route, (routes.get(s.route) || 0) + s._dt);
    const total = [...routes.values()].reduce((a, v) => a + v, 0);
    const relay = [...routes].filter(([r]) => /relay/.test(r)).reduce((a, [, v]) => a + v, 0);
    return {
      routes: [...routes].map(([route, sec]) => ({ route, sec })).sort((a, b) => b.sec - a.sec),
      relayRatio: total ? relay / total : null,
    };
  }

    return { groupByConnection, connectionEvents, reconnectEvents, routeShare };
  })();

/*
 * WebRTC Analyzer — 受信品質レポート（report.html?dir=in）
 *
 * 評価の対象は受信（inbound）だけ。送信したストリームの行は読み飛ばす。
 *
 * 集計の単位は「視聴」。1セッション（1ページ）の中で、時間の重ならない PeerConnection は
 * 再接続とみなして1つの視聴につなぐ。同時に張られていた PeerConnection は別の視聴として扱う。
 * 1つの PeerConnection に同じ種類の受信が複数ある（会議など）ときは、サンプル数の
 * 最も多いもの（mid 単位）を評価し、ほかは件数だけ計測条件に出す。
 *
 * 判定（しきい値は設定画面の値）
 *   - 連続値（ジッターバッファ・ロス率・fps・音声の補間率・RTT）
 *       上位5%値、低いほど悪い fps は下位5%値をしきい値と比べる。
 *       受信開始前（最初に connected でビットレートが出るまで）のサンプルは除く。
 *   - 回数（フリーズ）
 *       期間中の合計回数をしきい値と比べる。タブが非表示の間は数えない。
 *
 * 裏タブ（cfg.report.excludeBackground、既定 ON）
 *   タブが非表示だった間と、戻ってから5秒は判定から外す。受信だけのタブでは実機で値の変化は
 *   見られなかったが、同じタブで canvas などページ内の描画を送っていると送信が 1fps 前後まで
 *   落ち、それを受けた側もフリーズ・低 fps になる。外した出来事はイベント一覧に残す。
 *   OFF のときも、fps とフリーズだけは従来どおり非表示の間を数えない（描画が間引かれるため）。
 */
(() => {
  'use strict';

  const R = { ...globalThis.SA.report, ...W };
  const { LV, num, median, fix, pct, bps, dur, stamp, esc } = R;

  /** 連続値の指標。key は cfg.thresholds と p.series のキー */
  const CONT = [
    { key: 'bufferMs', label: 'ジッターバッファ遅延', unit: 'ms', digits: 0 },
    { key: 'lossPct', label: 'パケットロス率', unit: '%', digits: 2 },
    { key: 'fps', label: 'フレームレート（映像）', unit: 'fps', digits: 1 },
    { key: 'concealPct', label: '音声の補間率', unit: '%', digits: 2 },
    { key: 'rttMs', label: '往復遅延（RTT）', unit: 'ms', digits: 0 },
  ];

  // ------------------------------------------------------------ 集計

  function analyzeSession(rows, cfg) {
    const { other, units } = R.groupByConnection(rows, 'in', (meta, s) => s.mid ?? '');
    const all = units.map((pcs) => analyze(pcs, cfg));
    // 受信が一度も始まらなかったもの（接続だけ張られた予備の PC など）は落とす。全滅なら一番長いものだけ残す
    const live = all.filter((p) => p.activeSec > 0);
    const items = live.length ? live.sort((a, b) => a.start - b.start) : all.sort((a, b) => b.n - a.n).slice(0, 1);
    return { other, items };
  }

  function analyze(pcs, cfg) {
    // 種類ごとに、PeerConnection の中で一番サンプルの多いストリーム（mid）を評価対象にする
    const video = [];
    const audio = [];
    const extra = { video: 0, audio: 0 };
    for (const pc of pcs) {
      for (const kind of ['video', 'audio']) {
        const groups = Object.values(pc.rows[kind]).sort((a, b) => b.length - a.length);
        if (!groups.length) continue;
        extra[kind] = Math.max(extra[kind], groups.length - 1);
        (kind === 'video' ? video : audio).push(...groups[0]);
      }
    }
    video.sort((a, b) => a.t - b.t);
    audio.sort((a, b) => a.t - b.t);

    // 時間の重みは映像を基準にする（音声だけの受信なら音声）
    const base = video.length ? video : audio;
    const { step, holes } = R.weigh(base);
    if (base !== audio) R.weigh(audio);
    const n = base.length;

    let totalSec = 0, activeSec = 0;
    for (const s of base) {
      totalSec += s._dt;
      if (s.state === 'connected' && num(s.bps) && s.bps > 0) activeSec += s._dt;
    }
    const hiddenSec = R.hiddenTime(base, step);
    const bgSpans = cfg.report.excludeBackground ? R.backgroundSpans(base) : [];
    const isBg = (t) => R.inSpans(bgSpans, t);
    // 受信開始。ここより前は ICE やキーフレーム待ちで値が荒れるので連続値の集計から除く
    const startT = base.find((s) => s.state === 'connected' && num(s.bps) && s.bps > 0)?.t ?? Infinity;
    const th = cfg.thresholds;

    // 連続値の系列。null は「値なし」で、グラフではそこで線を切る
    const ser = (arr, f, visibleOnly) =>
      arr.map((s) => ({
        t: s.t,
        pc: s.pc,
        w: s._dt,
        v: s.t >= startT && num(s[f]) && !(visibleOnly && s.visible === false) ? s[f] : null,
      }));
    const series = {
      bps: ser(video, 'bps'),
      bufferMs: ser(video.length ? video : audio, 'jbMs'),
      lossPct: lossSeries(video, audio, startT, base),
      // 非表示のタブはブラウザが描画を間引くので、fps は当てにならない
      fps: ser(video, 'fps', true),
      concealPct: ser(audio, 'concealPct'),
      rttMs: ser(base, 'rttMs'),
    };

    // 判定は裏タブの時間帯を除いて行う（グラフには全部描き、その時間帯に灰色の帯を敷く）
    const cont = {};
    for (const m of CONT) cont[m.key] = R.seriesStats(series[m.key].filter((q) => !isBg(q.t)), th[m.key]);

    // ---- 出来事
    const events = [];
    const medBps = median(series.bps.filter((q) => q.v != null).map((q) => q.v));

    // フリーズと途切れ（pause）。累積値なので PeerConnection が変わったら数え直す
    const fz = { total: 0, sec: 0, bgTotal: 0, bgSec: 0 };
    const pause = { total: 0, sec: 0, bgTotal: 0 };
    let prevF = null, prevP = null, prevPc = null;
    video.forEach((s, i) => {
      if (s.pc !== prevPc) {
        prevF = prevP = null;
        prevPc = s.pc;
      }
      if (num(s.freezes)) {
        const d = prevF == null ? 0 : s.freezes >= prevF ? s.freezes - prevF : s.freezes;
        prevF = s.freezes;
        if (d > 0) {
          const sec = num(s.freezeMs) ? s.freezeMs / 1000 : null;
          // 回数と時間はフリーズが明けたときに増えるので、始まりは時間ぶん遡る
          const t = s.t - (sec || 0) * 1000;
          const bg = s.visible === false || isBg(t) || isBg(s.t);
          if (bg) {
            fz.bgTotal += d;
            fz.bgSec += sec || 0;
          } else {
            fz.total += d;
            fz.sec += sec || 0;
          }
          events.push({ t, end: s.t, kind: 'freeze', n: d, sec, bg, cause: bg ? null : freezeCause(video, i, medBps) });
        }
      }
      if (num(s.pauses)) {
        const d = prevP == null ? 0 : s.pauses >= prevP ? s.pauses - prevP : s.pauses;
        prevP = s.pauses;
        if (d > 0) {
          const sec = num(s.pauseMs) ? s.pauseMs / 1000 : null;
          const t = s.t - (sec || 0) * 1000;
          const bg = s.visible === false || isBg(t) || isBg(s.t);
          if (bg) pause.bgTotal += d;
          else {
            pause.total += d;
            pause.sec += sec || 0;
          }
          events.push({ t, end: s.t, kind: 'pause', n: d, sec, bg });
        }
      }
    });
    fz.level = R.levelOf(th.freeze, fz.total);

    events.push(...R.reconnectEvents(pcs), ...R.connectionEvents(base));

    // 解像度の変化
    let up = 0, dn = 0, prevRes = null;
    prevPc = null;
    const resolutions = new Map();
    for (const s of video) {
      if (s.pc !== prevPc) {
        prevRes = null;
        prevPc = s.pc;
      }
      if (!num(s.w) || !num(s.h) || !s.w || !s.h) continue;
      const res = `${s.w}×${s.h}`;
      if (s.t >= startT) resolutions.set(res, (resolutions.get(res) || 0) + s._dt);
      if (prevRes && prevRes.res !== res) {
        const isUp = s.w * s.h > prevRes.w * prevRes.h;
        const bg = isBg(s.t);
        if (!bg) isUp ? up++ : dn++;
        events.push({ t: s.t, kind: isUp ? 'resUp' : 'resDown', from: prevRes.res, to: res, bg });
      }
      prevRes = { res, w: s.w, h: s.h };
    }
    events.sort((a, b) => a.t - b.t);

    const pick = (arr, f) => arr.filter((s) => s.t >= startT).map((s) => s[f]).filter(num);
    const sum = (arr, f) => arr.reduce((a, s) => a + (num(s[f]) ? s[f] : 0), 0);
    const levels = [...CONT.filter((m) => cont[m.key].n).map((m) => cont[m.key].level), fz.level];

    return {
      pcs: pcs.map((p) => p.pcId),
      video,
      audio,
      series,
      extra,
      n,
      step,
      holes,
      start: Math.min(base[0]?.t ?? Infinity, audio[0]?.t ?? Infinity),
      end: Math.max(base[n - 1]?.t ?? 0, audio[audio.length - 1]?.t ?? 0),
      totalSec,
      activeSec,
      hiddenSec,
      bgSpans,
      bgSec: R.spansSec(bgSpans, base[0]?.t ?? 0, base[n - 1]?.t ?? 0),
      cont,
      freeze: fz,
      pause,
      events,
      up,
      down: dn,
      reconnects: pcs.length - 1,
      disconnects: events.filter((e) => e.kind === 'disconnect').length,
      loss: {
        video: lossRatio(video, startT),
        audio: lossRatio(audio, startT),
        all: lossRatio([...video, ...audio], startT),
      },
      avgBps: R.weightedMean(video, 'bps', startT),
      avgAudioBps: R.weightedMean(audio, 'bps', startT),
      jitter: { video: median(pick(video, 'jitterMs')), audio: median(pick(audio, 'jitterMs')) },
      decodeMs: median(pick(video, 'decodeMs')),
      codecs: {
        video: [...new Set(video.map((s) => s.codec).filter(Boolean))],
        audio: [...new Set(audio.map((s) => s.codec).filter(Boolean))],
      },
      resolutions: [...resolutions].map(([res, sec]) => ({ res, sec })).sort((a, b) => b.sec - a.sec),
      ...R.routeShare(base, startT),
      recovery: {
        nack: sum(video, 'nack'),
        rtx: sum(video, 'rtx'),
        pli: sum(video, 'pli'),
        fir: sum(video, 'fir'),
        dropped: sum(video, 'dropped'),
        discarded: sum(video, 'discarded') + sum(audio, 'discarded'),
      },
      verdict: Math.max(LV.ok, ...levels),
    };
  }

  /**
   * サンプルごとのロス率。映像と音声のパケット数を同じ時刻で足し合わせる。
   * 0.6.0 より前の記録にはパケット数が無いので、映像（無ければ音声）の lossPct で代用する。
   */
  function lossSeries(video, audio, startT, base) {
    const at = new Map();
    for (const s of [...video, ...audio]) {
      if (!num(s.pktRecv) || !num(s.pktLost)) continue;
      let e = at.get(s.t);
      if (!e) at.set(s.t, (e = { t: s.t, pc: s.pc, w: s._dt, lost: 0, recv: 0 }));
      e.lost += s.pktLost;
      e.recv += s.pktRecv;
    }
    if (!at.size) {
      return base.map((s) => ({ t: s.t, pc: s.pc, w: s._dt, v: s.t >= startT && num(s.lossPct) ? s.lossPct : null }));
    }
    return [...at.values()]
      .sort((a, b) => a.t - b.t)
      .map((e) => ({ t: e.t, pc: e.pc, w: e.w, v: e.t >= startT && e.lost + e.recv > 0 ? (e.lost / (e.lost + e.recv)) * 100 : null }));
  }

  /** 期間全体の損失率（0〜1）。パケット数が記録されていなければ null */
  function lossRatio(arr, startT) {
    let lost = 0, recv = 0, any = false;
    for (const s of arr) {
      if (s.t < startT || !num(s.pktRecv) || !num(s.pktLost)) continue;
      lost += s.pktLost;
      recv += s.pktRecv;
      any = true;
    }
    return any && lost + recv > 0 ? lost / (lost + recv) : null;
  }

  /**
   * フリーズの直前（フリーズ時間 + 5秒）を見て、原因の手がかりを1つ返す。
   * 断定はしない。レポートの文面でも「推定」と書く。README の切り分け表と同じ考え方。
   */
  function freezeCause(video, i, medBps) {
    const s = video[i];
    const from = s.t - (num(s.freezeMs) ? s.freezeMs : 0) - 5000;
    let net = false, starve = false, key = false, dev = false;
    for (let j = i; j >= 0 && video[j].t >= from && video[j].pc === s.pc; j--) {
      const q = video[j];
      if (q.pktLost > 0 || q.nack > 0 || q.rtx > 0) net = true;
      if (medBps && num(q.bps) && q.bps < medBps * 0.1) starve = true;
      if (q.pli > 0 || q.fir > 0) key = true;
      if (q.dropped > 0) dev = true;
      // 1フレームのデコードにフレーム間隔の8割以上かかっていれば、端末が追いついていない
      if (num(q.decodeMs) && num(q.fps) && q.fps > 0 && q.decodeMs > (1000 / q.fps) * 0.8) dev = true;
    }
    if (net) return 'ネットワーク';
    if (starve) return '供給停止';
    if (key) return 'キーフレーム待ち';
    if (dev) return '端末側';
    return null;
  }

  // ------------------------------------------------------------ 描画

  /** 冒頭の比較表の列 */
  const compare = {
    heads: ['受信時間', 'フリーズ', 'パケットロス率', '平均ビットレート'],
    cells: (p) => [dur(p.activeSec), `${p.freeze.total} 回 / ${fix(p.freeze.sec, 1)} 秒`, pct(p.loss.all, 2), bps(p.avgBps ?? p.avgAudioBps)],
  };

  function summary(p, cfg, withBadge) {
    const findings = findingsOf(p, cfg);
    const lead = R.leadText(
      p.verdict,
      '受信',
      p.activeSec,
      findings.filter((f) => f.lv === LV.crit).length,
      findings.filter((f) => f.lv === LV.warn).length
    );
    const notes = [];
    if (p.reconnects) notes.push(`接続が ${p.reconnects} 回張り直されました（再接続）。途切れていた時間はイベント一覧にあります。`);
    if (p.disconnects) notes.push(`接続が切れかけた（disconnected / failed）区間が ${p.disconnects} 回ありました。`);
    if (p.pause.total) notes.push(`5秒以上映像が届かない途切れが ${p.pause.total} 回（合計 ${fix(p.pause.sec, 1)} 秒）ありました。`);
    if (p.down > 0) notes.push(`受信解像度の引き下げが ${p.down} 回ありました（引き上げ ${p.up} 回）。`);
    if (p.bgSec > 0) {
      const ex = [];
      if (p.freeze.bgTotal) ex.push(`フリーズ ${p.freeze.bgTotal} 回`);
      if (p.pause.bgTotal) ex.push(`途切れ ${p.pause.bgTotal} 回`);
      notes.push(
        `タブが裏に回っていた時間と戻った直後（計 ${dur(p.bgSec)}）は、ブラウザの省電力動作（タイマーや描画の間引き）の影響を受けうるため判定から除きました` +
          (ex.length ? `（除外したもの: ${ex.join('、')}。イベント一覧に「裏タブ由来」として記載）。` : '。')
      );
    } else if (p.hiddenSec > p.totalSec * 0.1) {
      notes.push(`タブが非表示だった時間が ${pct(p.hiddenSec / Math.max(p.totalSec, 1))} あり、その間のフレームレートとフリーズは集計から除いています。`);
    }
    return R.summarySection({ verdict: p.verdict, lead, findings, notes, withBadge });
  }

  function findingsOf(p, cfg) {
    const th = cfg.thresholds;
    const out = [];
    const c = p.cont;
    const lim = (key, lv) => th[key][R.lvKey(lv)];

    const fz = p.freeze;
    if (fz.level) {
      const causes = p.events.filter((e) => e.kind === 'freeze').map((e) => e.cause);
      const cnt = (x) => causes.filter((y) => y === x).length;
      let text = `映像のフリーズが ${fz.total} 回（合計 ${fix(fz.sec, 1)} 秒、受信時間の ${pct(fz.sec / Math.max(p.activeSec, 1))}）発生しました。`;
      if (cnt('ネットワーク')) text += `うち ${cnt('ネットワーク')} 回は直前にパケットロスや再送があり、回線または配信経路での損失・遅延が原因と推定されます。`;
      if (cnt('供給停止')) text += `うち ${cnt('供給停止')} 回はロスが無いまま受信ビットレートが落ちており、送信側（エンコーダ・配信サーバー）からの供給が止まっていたと推定されます。`;
      if (cnt('キーフレーム待ち')) text += `うち ${cnt('キーフレーム待ち')} 回は直前にキーフレーム要求（PLI / FIR）が出ており、キーフレームの到着待ちで止まっていたと推定されます。`;
      if (cnt('端末側')) text += `うち ${cnt('端末側')} 回は直前に表示を捨てたフレームやデコードの遅れがあり、端末側（デコード・描画）の処理不足が原因と推定されます。`;
      out.push({ lv: fz.level, text });
    }
    if (c.lossPct.level) {
      out.push({
        lv: c.lossPct.level,
        text:
          `パケットロス率の上位5%値が ${fix(c.lossPct.rep, 2)}% で、${R.lvName(c.lossPct.level)}（${lim('lossPct', c.lossPct.level)}%）以上でした。` +
          (p.loss.all != null ? `期間全体の損失率は ${pct(p.loss.all, 2)} です。` : '') +
          '回線または配信経路で損失が起きています。',
      });
    }
    if (c.bufferMs.level) {
      out.push({
        lv: c.bufferMs.level,
        text: `ジッターバッファ遅延の上位5%値が ${fix(c.bufferMs.rep, 0)} ms で、${R.lvName(c.bufferMs.level)}（${lim('bufferMs', c.bufferMs.level)} ms）以上でした（警告値以上だった時間 ${pct(c.bufferMs.warnRatio)}）。到着の揺らぎを吸収するために受信側が遅延を積み増しており、その分だけ映像が遅れて表示されます。`,
      });
    }
    if (c.fps.level) {
      const slowDecode = p.decodeMs != null && c.fps.median > 0 && p.decodeMs > (1000 / c.fps.median) * 0.5;
      out.push({
        lv: c.fps.level,
        text:
          `受信映像のフレームレートの下位5%値が ${fix(c.fps.rep, 1)} fps で、${R.lvName(c.fps.level)}（${lim('fps', c.fps.level)} fps）以下でした（タブ非表示中を除く）。` +
          (slowDecode
            ? `1フレームのデコードに中央値で ${fix(p.decodeMs, 1)} ms かかっており、端末の処理能力不足が疑われます。`
            : '送信側でフレームを間引いているか、受信が途切れがちだったと考えられます。配信側の設定 fps も確認してください。'),
      });
    }
    if (c.concealPct.level) {
      out.push({
        lv: c.concealPct.level,
        text: `音声の補間率の上位5%値が ${fix(c.concealPct.rep, 2)}% で、${R.lvName(c.concealPct.level)}（${lim('concealPct', c.concealPct.level)}%）以上でした。届かなかった音声を推測で埋めた区間があり、途切れやノイズとして聞こえた可能性があります。`,
      });
    }
    if (c.rttMs.level) {
      out.push({
        lv: c.rttMs.level,
        text:
          `往復遅延（RTT）の上位5%値が ${fix(c.rttMs.rep, 0)} ms で、${R.lvName(c.rttMs.level)}（${lim('rttMs', c.rttMs.level)} ms）以上でした。` +
          (p.relayRatio ? `経路が relay（TURN 経由）だった時間が ${pct(p.relayRatio)} あります。` : '') +
          '経路が長いか、途中で混雑しています。',
      });
    }
    return out.sort((a, b) => b.lv - a.lv);
  }

  function kpi(p) {
    const c = p.cont;
    const fz = p.freeze;
    return R.kpiSection([
      ['受信時間', dur(p.activeSec), `記録 ${dur(p.totalSec)}`, null],
      ['フリーズ', `${fz.total} 回`, `${fix(fz.sec, 1)} 秒 / 受信時間の ${pct(fz.sec / Math.max(p.activeSec, 1))}`, fz.level],
      ['パケットロス率', pct(p.loss.all, 2), c.lossPct.n ? `上位5% ${fix(c.lossPct.rep, 2)}%` : '', c.lossPct.level],
      p.avgBps != null
        ? ['平均ビットレート（映像）', bps(p.avgBps), p.avgAudioBps != null ? `音声 ${bps(p.avgAudioBps)}` : '', null]
        : ['平均ビットレート（音声）', bps(p.avgAudioBps), '映像の受信なし', null],
      ['フレームレート', c.fps.n ? `${fix(c.fps.median, 1)} fps` : '—', c.fps.n ? `下位5% ${fix(c.fps.rep, 1)} fps` : '', c.fps.level],
      ['ジッターバッファ', c.bufferMs.n ? `${fix(c.bufferMs.median, 0)} ms` : '—', c.bufferMs.n ? `上位5% ${fix(c.bufferMs.rep, 0)} ms` : '', c.bufferMs.level],
      ['音声の補間率', c.concealPct.n ? `${fix(c.concealPct.mean, 2)}%` : '—', c.concealPct.n ? `上位5% ${fix(c.concealPct.rep, 2)}%` : '', c.concealPct.level],
      ['RTT', c.rttMs.n ? `${fix(c.rttMs.median, 0)} ms` : '—', c.rttMs.n ? `上位5% ${fix(c.rttMs.rep, 0)} ms` : '', c.rttMs.level],
    ]);
  }

  function judgement(p, cfg) {
    const th = cfg.thresholds;
    return R.judgementSection([
      ...CONT.map((m) => R.contRow(m, p.cont[m.key], th[m.key])),
      ['フリーズ', `${p.freeze.total} 回（合計）`, R.limits(th.freeze, '回'), '—', `合計 ${fix(p.freeze.sec, 1)} 秒`, p.freeze.level],
    ]);
  }

  function charts(p, cfg) {
    const c = cfg.report.charts;
    const th = cfg.thresholds;
    const s = p.series;
    const bands = p.events.filter((e) => (e.kind === 'freeze' || e.kind === 'pause') && !e.bg);
    const marks = p.events.filter((e) => e.kind === 'reconnect' || e.kind === 'disconnect').map((e) => e.t);
    const bgSpans = p.bgSpans;
    const one = (title, pts, opt = {}) => ({ title, series: [{ pts, cls: 's1', scale: opt.scale }], th: opt.th, cap: opt.cap, bands, marks, bgSpans });
    const list = [];
    if (c.bitrate && p.video.length) list.push(one('受信ビットレート（映像、Mbps）', s.bps, { scale: 1e-6 }));
    if (c.fps && p.video.length) list.push(one('フレームレート（fps、タブ非表示中を除く）', s.fps, { th: th.fps }));
    if (c.buffer) list.push(one('ジッターバッファ遅延（ms）', s.bufferMs, { th: th.bufferMs }));
    if (c.loss) list.push(one('パケットロス率（%、20% で頭打ち）', s.lossPct, { th: th.lossPct, cap: 20 }));
    if (c.rtt) list.push(one('往復遅延 RTT（ms）', s.rttMs, { th: th.rttMs }));
    if (c.conceal && p.audio.length) list.push(one('音声の補間率（%、50% で頭打ち）', s.concealPct, { th: th.concealPct, cap: 50 }));
    return R.chartsSection(
      p,
      list,
      '<span class="lg band"></span>フリーズ・途切れ <span class="lg err"></span>再接続・切断' + (p.bgSpans.length ? ' <span class="lg bg"></span>裏タブ（判定対象外）' : '')
    );
  }

  const EVENT_DEFS = {
    freeze: ['フリーズ', 'warn'],
    pause: ['途切れ', 'crit'],
    reconnect: ['再接続', 'crit'],
    disconnect: ['切断', 'crit'],
    resUp: ['解像度↑', ''],
    resDown: ['解像度↓', 'warn'],
    route: ['経路変更', ''],
  };

  function eventList(p) {
    const detail = (e) => {
      if (e.kind === 'freeze') return `${e.sec != null ? `${fix(e.sec, 2)} 秒` : ''}${e.n > 1 ? `（${e.n} 回）` : ''}${e.cause ? `　推定原因: ${e.cause}` : ''}`;
      if (e.kind === 'pause') return e.sec != null ? `${fix(e.sec, 1)} 秒` : '';
      return R.commonDetail(e);
    };
    return R.eventSection(p.events, EVENT_DEFS, detail, 'フリーズ・途切れ・再接続・切断・解像度の変化・経路の切り替えはありませんでした。');
  }

  function stream(p) {
    const rc = p.recovery;
    const routeTotal = p.routes.reduce((a, x) => a + x.sec, 0) || 1;
    return R.kvSection(
      '受信ストリーム',
      [
        ['映像コーデック', p.codecs.video.join(', ') || '—'],
        ['音声コーデック', p.codecs.audio.join(', ') || '—'],
        ['平均ビットレート', `映像 ${bps(p.avgBps)} / 音声 ${bps(p.avgAudioBps)}`],
        ['接続', `${p.pcs.join(' → ')}${p.reconnects ? `（再接続 ${p.reconnects} 回）` : ''}`],
        ['経路', p.routes.length ? p.routes.map((r) => `${r.route} ${pct(r.sec / routeTotal)}`).join(' / ') : '—'],
        ['ジッター', `映像 ${fix(p.jitter.video, 1)} ms / 音声 ${fix(p.jitter.audio, 1)} ms（中央値）`],
        ['デコード時間', p.decodeMs != null ? `${fix(p.decodeMs, 2)} ms / フレーム（中央値）` : '—'],
        ['期間全体の損失率', `映像 ${pct(p.loss.video, 2)} / 音声 ${pct(p.loss.audio, 2)}`],
        ['再送・回復（映像）', `NACK ${rc.nack} / 再送で回復 ${rc.rtx} / PLI ${rc.pli} / FIR ${rc.fir}`],
        ['捨てた量', `表示しなかったフレーム ${rc.dropped} / 破棄パケット ${rc.discarded}`],
      ],
      R.shareTable(['受信解像度', '受信時間の割合'], p.resolutions.map((v) => [v.res, v.sec]))
    );
  }

  function conditions(p, session, other, cfg) {
    const others = [];
    if (p.extra.video) others.push(`映像 ${p.extra.video} 本`);
    if (p.extra.audio) others.push(`音声 ${p.extra.audio} 本`);
    return R.kvSection('計測条件', [
      ['対象ホスト', session.host],
      ['ブラウザ', session.browser || '記録なし'],
      ['記録期間', `${stamp(p.start)} 〜 ${stamp(p.end)}（${dur(p.totalSec)}）`],
      ['サンプル', `${p.n} 件 / 間隔 ${fix(p.step / 1000, 1)} 秒${p.holes ? `（記録の欠け ${p.holes} 箇所）` : ''}`],
      ['受信していない時間', `${dur(Math.max(0, p.totalSec - p.activeSec))}（接続前・切断中を含む）`],
      ['タブ非表示', `${dur(p.hiddenSec)}`],
      ['判定から除いた時間', p.bgSpans.length ? `${dur(p.bgSec)}（裏タブの間と、戻ってから5秒）` : cfg.report.excludeBackground ? 'なし' : '除かない設定（fps とフリーズだけ非表示の間を除く）'],
      ['評価の対象', `受信のみ${other ? '（送信したストリームは対象外）' : ''}`],
      ['集計外の受信', others.length ? `${others.join('・')}（同じ接続で並行して受信していたもの）` : 'なし'],
      ['計測した拡張', session.version ? `v${session.version}` : '0.6.0 より前'],
    ]);
  }

  function criteria(cfg) {
    const th = cfg.thresholds;
    return R.criteriaSection(
      'しきい値は WebRTC Analyzer の設定画面の値です。連続値は受信開始後のサンプルだけを使い、一時的な跳ねで判定が振れないよう分布の端（5%点）をしきい値と比べます。重大が1つでもあれば「不良」、警告が1つでもあれば「注意」、それ以外を「良好」とします。ジッター（到着間隔のばらつき）は参考値として受信ストリームの章に載せ、判定には使いません。' +
        R.backgroundRule(cfg),
      [
        ['フリーズ', th.freeze, '回', '期間中の合計（タブ非表示中は常に除く）'],
        ['パケットロス率', th.lossPct, '%', '上位5%値（サンプルごと、映像と音声の合算）'],
        ['ジッターバッファ遅延', th.bufferMs, 'ms', '上位5%値（映像。映像が無ければ音声）'],
        ['フレームレート', th.fps, 'fps', '下位5%値（映像、タブ非表示中を除く）'],
        ['音声の補間率', th.concealPct, '%', '上位5%値'],
        ['往復遅延（RTT）', th.rttMs, 'ms', '上位5%値'],
      ]
    );
  }

  KINDS.in = {
    label: '受信',
    title: (cfg) => cfg.report.title,
    scope: (other) => `受信した映像・音声${other ? '（送信したストリームは対象外）' : ''}`,
    empty: (other) => `受信した映像・音声の記録がありません。${other ? '送信だけのセッションは、送信品質レポートで評価してください。' : ''}`,
    footer: '数値はブラウザの getStats() による受信側の実測で、配信サーバーや送信側の記録とは一致しない場合があります。',
    filePrefix: 'webrtc-recv-report',
    analyzeSession,
    compare,
    sections: { summary, kpi, judgement, charts, events: eventList, stream, conditions, criteria },
  };
})();

/*
 * WebRTC Analyzer — 送信品質レポート（report.html?dir=out）
 *
 * 評価の対象は送信（outbound）だけ。受信したストリームの行は読み飛ばす。
 * 「送り出した映像・音声が、意図した品質のまま出ていたか」を見る。受け手の見え方は受信レポートの範囲。
 *
 * 集計の単位は「配信」。受信と同じく、時間の重ならない PeerConnection は再接続とみなしてつなぐ。
 * サイマルキャスト（rid ごとのレイヤー）は、最も解像度の高いレイヤーを評価の対象にし、
 * ビットレートは全レイヤーの合計を出す。レイヤーの内訳は送信ストリームの章に表で出す。
 *
 * 判定（しきい値は設定画面の値）
 *   - 品質制限: CPU・帯域による制限（qualityLimitationDurations）がかかっていた時間の割合を limitPct と比べる
 *   - 連続値（送信 fps・ロス率・RTT）: 上位5%値、低いほど悪い fps は下位5%値をしきい値と比べる
 *       ロス率と RTT は受け手からの受信報告（RTCP の remote-inbound-rtp）。SFU や配信サーバーを
 *       経由する場合、受け手はサーバーなので「送信者からサーバーまで」の区間の値になる。
 *   送信開始前（最初に connected でビットレートが出るまで）のサンプルは除く。
 *
 * 裏タブ（cfg.report.excludeBackground、既定 ON）
 *   ブラウザは裏タブのタイマーと描画を省電力のために間引く。ページ内で描いた映像（canvas・
 *   requestAnimationFrame で作るエフェクトなど）を送っていると、送信 fps が 1fps 前後まで落ちる
 *   （実機で確認。カメラを直接送る場合は落ちない）。配信経路や端末性能の問題ではないので、
 *   非表示の間と戻ってから5秒は判定から外す。ただし受け手にはその映像がそのまま届いているので、
 *   落ちていたことは所見に必ず書く。外した出来事はイベント一覧に残す。
 */
(() => {
  'use strict';

  const R = { ...globalThis.SA.report, ...W };
  const { LV, num, median, fix, pct, bps, dur, stamp } = R;

  const CONT = [
    { key: 'fps', label: 'フレームレート（送信映像）', unit: 'fps', digits: 1 },
    { key: 'lossPct', label: 'パケットロス率（受け手の報告）', unit: '%', digits: 2 },
    { key: 'rttMs', label: '往復遅延（RTT）', unit: 'ms', digits: 0 },
  ];

  /** マイクの入力レベルがこれ未満なら無音とみなす（audioLevel は 0〜1） */
  const SILENT_LEVEL = 0.001;

  // ------------------------------------------------------------ 集計

  function analyzeSession(rows, cfg) {
    const { other, units } = R.groupByConnection(rows, 'out', (meta, s) => s.mid ?? '');
    const all = units.map((pcs) => analyze(pcs, cfg));
    const live = all.filter((p) => p.activeSec > 0);
    const items = live.length ? live.sort((a, b) => a.start - b.start) : all.sort((a, b) => b.n - a.n).slice(0, 1);
    return { other, items };
  }

  function analyze(pcs, cfg) {
    // 映像はサンプルの多い mid を選び、その中を rid（レイヤー）で分ける
    const layers = new Map();
    const audio = [];
    for (const pc of pcs) {
      const v = Object.values(pc.rows.video).sort((a, b) => b.length - a.length)[0] || [];
      for (const s of v) {
        if (!layers.has(s.rid)) layers.set(s.rid, []);
        layers.get(s.rid).push(s);
      }
      const a = Object.values(pc.rows.audio).sort((x, y) => y.length - x.length)[0] || [];
      audio.push(...a);
    }
    for (const arr of layers.values()) arr.sort((a, b) => a.t - b.t);
    audio.sort((a, b) => a.t - b.t);

    // 評価の対象は、解像度（無ければビットレート）の中央値が最も大きいレイヤー
    const size = (arr) => median(arr.filter((s) => num(s.w) && num(s.h)).map((s) => s.w * s.h)) ?? median(arr.map((s) => s.bps).filter(num)) ?? 0;
    const ranked = [...layers].sort((a, b) => size(b[1]) - size(a[1]));
    const topRid = ranked[0]?.[0] ?? '';
    const video = ranked[0]?.[1] ?? [];

    const base = video.length ? video : audio;
    const { step, holes } = R.weigh(base);
    for (const [, arr] of ranked) if (arr !== base) R.weigh(arr);
    if (base !== audio) R.weigh(audio);
    const n = base.length;

    let totalSec = 0, activeSec = 0;
    for (const s of base) {
      totalSec += s._dt;
      if (s.state === 'connected' && num(s.bps) && s.bps > 0) activeSec += s._dt;
    }
    const hiddenSec = R.hiddenTime(base, step);
    const bgSpans = cfg.report.excludeBackground ? R.backgroundSpans(base) : [];
    const isBg = (t) => R.inSpans(bgSpans, t);
    const startT = base.find((s) => s.state === 'connected' && num(s.bps) && s.bps > 0)?.t ?? Infinity;
    const th = cfg.thresholds;

    const ser = (arr, f) => arr.map((s) => ({ t: s.t, pc: s.pc, w: s._dt, v: s.t >= startT && num(s[f]) ? s[f] : null }));
    const series = {
      // 全レイヤーの合計
      bps: sumByTime(ranked.map(([, arr]) => arr), 'bps', startT),
      availBps: ser(base, 'availOutBps'),
      fps: ser(video, 'fps'),
      srcFps: ser(video, 'srcFps'),
      // 映像と音声の報告のうち悪い方
      lossPct: maxByTime([video, audio], 'lossPct', startT),
      rttMs: ser(base, 'rttMs'),
    };

    const cont = {};
    // 判定は裏タブの時間帯を除いて行う（グラフには全部描き、その時間帯に灰色の帯を敷く）
    for (const m of CONT) cont[m.key] = R.seriesStats(series[m.key].filter((q) => !isBg(q.t)), th[m.key]);

    // ---- 品質制限
    const limit = { cpuSec: 0, bwSec: 0 };
    const hasDur = video.some((s) => num(s.limitCpuMs) || num(s.limitBwMs));
    for (const s of video) {
      if (s.t < startT || isBg(s.t)) continue;
      if (hasDur) {
        limit.cpuSec += (s.limitCpuMs || 0) / 1000;
        limit.bwSec += (s.limitBwMs || 0) / 1000;
      } else if (s.limit === 'cpu') {
        // 0.6.0 より前の記録は制限時間を持たないので、その時点の理由で近似する
        limit.cpuSec += s._dt;
      } else if (s.limit === 'bandwidth') {
        limit.bwSec += s._dt;
      }
    }
    const videoSec = video.filter((s) => s.t >= startT && s.state === 'connected' && !isBg(s.t)).reduce((a, s) => a + s._dt, 0);
    limit.baseSec = videoSec;
    limit.ratio = videoSec ? Math.min(1, (limit.cpuSec + limit.bwSec) / videoSec) : null;
    limit.level = limit.ratio == null ? LV.ok : R.levelOf(th.limitPct, limit.ratio * 100);

    // ---- 出来事
    const events = [...R.reconnectEvents(pcs), ...R.connectionEvents(base)];

    // 制限がかかっていた区間（理由が変わるたびに区切る）
    let cur = null, prevPc = null;
    for (const s of video) {
      if (s.pc !== prevPc) {
        cur = null;
        prevPc = s.pc;
      }
      const reason = s.limit === 'cpu' || s.limit === 'bandwidth' ? s.limit : null;
      if (reason && (!cur || cur.reason !== reason)) {
        cur = { t: s.t, end: s.t, kind: 'limit', reason, minRes: null, bg: isBg(s.t) };
        events.push(cur);
      } else if (!reason) {
        cur = null;
      }
      if (cur) {
        cur.end = s.t;
        cur.sec = (cur.end - cur.t) / 1000 + s._dt;
        if (num(s.w) && num(s.h) && (!cur.minRes || s.w * s.h < cur.minRes.w * cur.minRes.h)) cur.minRes = { w: s.w, h: s.h };
      }
    }

    // 送信停止（接続中なのに映像のビットレートがほぼ 0）。カメラを止めた・タブを切り替えたなど
    const medBps = median(video.filter((s) => s.t >= startT).map((s) => s.bps).filter(num));
    let stop = null;
    prevPc = null;
    for (const s of video) {
      if (s.pc !== prevPc) {
        stop = null;
        prevPc = s.pc;
      }
      const idle = s.t >= startT && s.state === 'connected' && medBps && num(s.bps) && s.bps < medBps * 0.02;
      if (idle && !stop) {
        stop = { t: s.t, end: s.t, kind: 'stop' };
        events.push(stop);
      } else if (idle) {
        stop.end = s.t;
      } else {
        stop = null;
      }
    }
    for (const e of events) {
      if (e.kind !== 'stop') continue;
      e.sec = (e.end - e.t) / 1000 + step / 1000;
      e.bg = isBg(e.t);
    }

    // 解像度の変化（評価対象のレイヤー）
    let up = 0, dn = 0, prevRes = null;
    prevPc = null;
    const resolutions = new Map();
    for (const s of video) {
      if (s.pc !== prevPc) {
        prevRes = null;
        prevPc = s.pc;
      }
      if (!num(s.w) || !num(s.h) || !s.w || !s.h) continue;
      const res = `${s.w}×${s.h}`;
      if (s.t >= startT) resolutions.set(res, (resolutions.get(res) || 0) + s._dt);
      if (prevRes && prevRes.res !== res) {
        const isUp = s.w * s.h > prevRes.w * prevRes.h;
        const bg = isBg(s.t);
        if (!bg) isUp ? up++ : dn++;
        events.push({ t: s.t, kind: isUp ? 'resUp' : 'resDown', from: prevRes.res, to: res, reason: s.limit || null, bg });
      }
      prevRes = { res, w: s.w, h: s.h };
    }
    events.sort((a, b) => a.t - b.t);

    // ---- 送信ストリームの概要
    const after = (arr) => arr.filter((s) => s.t >= startT);
    const pick = (arr, f) => after(arr).map((s) => s[f]).filter(num);
    const sum = (arr, f) => arr.reduce((a, s) => a + (num(s[f]) ? s[f] : 0), 0);
    const srcW = median(pick(video, 'srcW'));
    const srcH = median(pick(video, 'srcH'));
    const levels = (aud) => after(aud).filter((s) => num(s.audioLevel));
    const lv = levels(audio);
    const silentSec = lv.filter((s) => s.audioLevel < SILENT_LEVEL).reduce((a, s) => a + s._dt, 0);
    const lvSec = lv.reduce((a, s) => a + s._dt, 0);

    const verdict = Math.max(LV.ok, limit.level, ...CONT.filter((m) => cont[m.key].n).map((m) => cont[m.key].level));

    return {
      pcs: pcs.map((p) => p.pcId),
      video,
      audio,
      series,
      n,
      step,
      holes,
      start: Math.min(base[0]?.t ?? Infinity, audio[0]?.t ?? Infinity),
      end: Math.max(base[n - 1]?.t ?? 0, audio[audio.length - 1]?.t ?? 0),
      totalSec,
      activeSec,
      hiddenSec,
      bgSpans,
      bgSec: R.spansSec(bgSpans, base[0]?.t ?? 0, base[n - 1]?.t ?? 0),
      // 裏タブの間の送信 fps とカメラ fps。落ちていたら所見で「受け手にも届いていた」と書く
      bgFps: median(after(video).filter((s) => s.visible === false).map((s) => s.fps).filter(num)),
      bgSrcFps: median(after(video).filter((s) => s.visible === false).map((s) => s.srcFps).filter(num)),
      cont,
      limit,
      events,
      up,
      down: dn,
      stops: events.filter((e) => e.kind === 'stop' && !e.bg),
      bgStops: events.filter((e) => e.kind === 'stop' && e.bg).length,
      reconnects: pcs.length - 1,
      disconnects: events.filter((e) => e.kind === 'disconnect').length,
      topRid,
      layers: ranked.map(([rid, arr]) => ({
        rid,
        res: resLabel(median(pick(arr, 'w')), median(pick(arr, 'h'))),
        bps: R.weightedMean(arr, 'bps', startT),
        fps: median(pick(arr, 'fps')),
        sec: after(arr).filter((s) => num(s.bps) && s.bps > 0).reduce((a, s) => a + s._dt, 0),
      })),
      avgBps: weightedMeanSeries(series.bps),
      avgAudioBps: R.weightedMean(audio, 'bps', startT),
      avgTargetBps: R.weightedMean(video, 'targetBps', startT),
      availBps: median(pick(base, 'availOutBps')),
      res: resLabel(median(pick(video, 'w')), median(pick(video, 'h'))),
      src: resLabel(srcW, srcH),
      srcFps: median(after(video).filter((s) => !isBg(s.t)).map((s) => s.srcFps).filter(num)),
      encodeMs: median(pick(video, 'encodeMs')),
      codecs: {
        video: [...new Set(video.map((s) => s.codec).filter(Boolean))],
        audio: [...new Set(audio.map((s) => s.codec).filter(Boolean))],
      },
      resolutions: [...resolutions].map(([res, sec]) => ({ res, sec })).sort((a, b) => b.sec - a.sec),
      ...R.routeShare(base, startT),
      requests: {
        nack: sum(video, 'nack') + sum(audio, 'nack'),
        pli: sum(video, 'pli'),
        fir: sum(video, 'fir'),
        rtx: sum(video, 'rtx') + sum(audio, 'rtx'),
        keyFrames: sum(video, 'keyFrames'),
      },
      silentRatio: lvSec ? silentSec / lvSec : null,
      verdict,
    };
  }

  /** 同じ時刻の値を足し合わせた系列（サイマルキャストの全レイヤー合計） */
  function sumByTime(arrs, f, startT) {
    const at = new Map();
    for (const arr of arrs) {
      for (const s of arr) {
        if (!num(s[f])) continue;
        const e = at.get(s.t);
        if (e) e.v += s[f];
        else at.set(s.t, { t: s.t, pc: s.pc, w: s._dt, v: s[f] });
      }
    }
    return [...at.values()].sort((a, b) => a.t - b.t).map((e) => (e.t >= startT ? e : { ...e, v: null }));
  }

  /** 同じ時刻の値のうち大きい方をとった系列 */
  function maxByTime(arrs, f, startT) {
    const at = new Map();
    for (const arr of arrs) {
      for (const s of arr) {
        if (s.t < startT || !num(s[f])) continue;
        const e = at.get(s.t);
        if (e) e.v = Math.max(e.v, s[f]);
        else at.set(s.t, { t: s.t, pc: s.pc, w: s._dt, v: s[f] });
      }
    }
    return [...at.values()].sort((a, b) => a.t - b.t);
  }

  function weightedMeanSeries(pts) {
    let sum = 0, w = 0;
    for (const q of pts) {
      if (q.v == null) continue;
      sum += q.v * q.w;
      w += q.w;
    }
    return w ? sum / w : null;
  }

  function resLabel(w, h) {
    return num(w) && num(h) && w && h ? `${Math.round(w)}×${Math.round(h)}` : null;
  }

  // ------------------------------------------------------------ 描画

  const compare = {
    heads: ['送信時間', '品質制限', '平均ビットレート', '送信解像度'],
    cells: (p) => [dur(p.activeSec), pct(p.limit.ratio), bps(p.avgBps ?? p.avgAudioBps), p.res || '—'],
  };

  function summary(p, cfg, withBadge) {
    const findings = findingsOf(p, cfg);
    const lead = R.leadText(
      p.verdict,
      '送信',
      p.activeSec,
      findings.filter((f) => f.lv === LV.crit).length,
      findings.filter((f) => f.lv === LV.warn).length
    );
    const notes = [];
    if (p.reconnects) notes.push(`接続が ${p.reconnects} 回張り直されました（再接続）。途切れていた時間はイベント一覧にあります。`);
    if (p.disconnects) notes.push(`接続が切れかけた（disconnected / failed）区間が ${p.disconnects} 回ありました。`);
    const bgNote = backgroundNote(p);
    if (bgNote) notes.unshift(bgNote);
    if (p.stops.length) notes.push(`接続中に映像の送信がほぼ止まった区間が ${p.stops.length} 回（合計 ${fix(p.stops.reduce((a, e) => a + e.sec, 0), 1)} 秒）ありました。カメラの停止や映像 OFF の操作でも起きます。`);
    if (p.down > 0) notes.push(`送信解像度の引き下げが ${p.down} 回ありました（引き上げ ${p.up} 回）。`);
    if (p.requests.pli > 0) notes.push(`受け手からキーフレーム要求（PLI）が ${p.requests.pli} 回届きました。受け手側で映像が欠けていた目安です。`);
    if (p.silentRatio != null && p.silentRatio > 0.1) notes.push(`マイクの入力が無音だった時間が ${pct(p.silentRatio)} あります。ミュートしていたか、入力デバイスを確認してください。`);
    return R.summarySection({ verdict: p.verdict, lead, findings, notes, withBadge });
  }

  /**
   * 裏タブについての所見。判定からは外しても、送信 fps が落ちていたなら受け手にもそのまま
   * 届いているので、黙って消さずに原因と対処を書く。
   */
  function backgroundNote(p) {
    const fg = p.cont.fps.median;
    const dropped = p.bgFps != null && fg != null && fg > 0 && p.bgFps < fg * 0.5;
    if (dropped) {
      return (
        `タブが裏に回っていた間（${dur(p.hiddenSec)}）、送信のフレームレートが中央値 ${fix(p.bgFps, 1)} fps（表示中は ${fix(fg, 1)} fps）に落ちており、受け手にもそのまま届いていました。` +
        (p.bgSrcFps != null && p.bgSrcFps < fg * 0.5 ? '映像の元（キャプチャ）の時点で落ちているので、' : '') +
        'ページ内で描いた映像（canvas・背景ぼかしなどのエフェクト）は、裏タブではブラウザが描画を省電力のために間引くためです。配信中は送信しているタブを前面に置くか、別ウィンドウに分けてください。' +
        (p.bgSpans.length ? 'この時間帯（戻ってから5秒を含む）は判定から除いています。' : '')
      );
    }
    if (p.bgSec > 0) {
      return `タブが裏に回っていた時間と戻った直後（計 ${dur(p.bgSec)}）は、ブラウザの省電力動作の影響を受けうるため判定から除きました。この間の送信フレームレートに低下は見られませんでした。`;
    }
    return null;
  }

  function findingsOf(p, cfg) {
    const th = cfg.thresholds;
    const out = [];
    const c = p.cont;
    const lim = (key, lv) => th[key][R.lvKey(lv)];

    const L = p.limit;
    if (L.level) {
      const cpu = L.cpuSec >= L.bwSec;
      const active = Math.max(L.baseSec, 1);
      let text = `送信品質に制限がかかっていた時間が ${pct(L.ratio)}（CPU ${pct(L.cpuSec / active)} / 帯域 ${pct(L.bwSec / active)}）あり、${R.lvName(L.level)}（${lim('limitPct', L.level)}%）以上でした。`;
      text += cpu
        ? `主に CPU 不足で、エンコーダが解像度やフレームレートを落としています${p.encodeMs != null ? `（1フレームのエンコードに中央値 ${fix(p.encodeMs, 1)} ms）` : ''}。配信する端末の負荷を下げるか、エンコード設定を軽くしてください。`
        : `主に上り帯域の不足で、送信ビットレートを絞っています${p.availBps != null ? `（推定上り帯域の中央値 ${bps(p.availBps)}）` : ''}。配信する回線を確認してください。`;
      const mins = p.events.filter((e) => e.kind === 'limit' && e.minRes).map((e) => e.minRes);
      if (p.src && mins.length) {
        const m = mins.reduce((a, b) => (b.w * b.h < a.w * a.h ? b : a));
        text += `その間、解像度は元の ${p.src} に対して最小 ${m.w}×${m.h} まで下がりました。`;
      }
      out.push({ lv: L.level, text });
    }
    if (c.fps.level) {
      const camLow = p.srcFps != null && R.levelOf(th.fps, p.srcFps) > LV.ok;
      out.push({
        lv: c.fps.level,
        text:
          `送信映像のフレームレートの下位5%値が ${fix(c.fps.rep, 1)} fps で、${R.lvName(c.fps.level)}（${lim('fps', c.fps.level)} fps）以下でした。` +
          (camLow
            ? `カメラ（キャプチャ）の fps も中央値 ${fix(p.srcFps, 1)} fps と低く、入力の時点で不足しています。カメラの設定や照明（暗いと fps が落ちる機種がある）を確認してください。`
            : p.limit.cpuSec > p.limit.bwSec && p.limit.cpuSec > 0
              ? 'カメラの fps は足りており、CPU 不足によるエンコーダの間引きが原因と考えられます。'
              : 'カメラの fps は足りており、送信の過程でフレームが間引かれています。品質制限や送信停止の区間と照らし合わせてください。'),
      });
    }
    if (c.lossPct.level) {
      out.push({
        lv: c.lossPct.level,
        text: `受け手から報告されたパケットロス率の上位5%値が ${fix(c.lossPct.rep, 2)}% で、${R.lvName(c.lossPct.level)}（${lim('lossPct', c.lossPct.level)}%）以上でした。送信者から受け手までの経路（SFU や配信サーバーを経由する場合はサーバーまでの上り区間）で損失が起きています。`,
      });
    }
    if (c.rttMs.level) {
      out.push({
        lv: c.rttMs.level,
        text:
          `往復遅延（RTT）の上位5%値が ${fix(c.rttMs.rep, 0)} ms で、${R.lvName(c.rttMs.level)}（${lim('rttMs', c.rttMs.level)} ms）以上でした。` +
          (p.relayRatio ? `経路が relay（TURN 経由）だった時間が ${pct(p.relayRatio)} あります。` : '') +
          '経路が長いか、上り回線が混雑しています。',
      });
    }
    return out.sort((a, b) => b.lv - a.lv);
  }

  function kpi(p) {
    const c = p.cont;
    const L = p.limit;
    const active = Math.max(L.baseSec, 1);
    return R.kpiSection([
      ['送信時間', dur(p.activeSec), `記録 ${dur(p.totalSec)}`, null],
      p.video.length
        ? ['平均ビットレート（映像）', bps(p.avgBps), p.avgAudioBps != null ? `音声 ${bps(p.avgAudioBps)}` : '', null]
        : ['平均ビットレート（音声）', bps(p.avgAudioBps), '映像の送信なし', null],
      ['送信解像度', p.res || '—', p.src ? `元 ${p.src}` : '', null],
      ['フレームレート', c.fps.n ? `${fix(c.fps.median, 1)} fps` : '—', c.fps.n ? `下位5% ${fix(c.fps.rep, 1)} fps` : '', c.fps.level],
      ['品質制限', pct(L.ratio), L.ratio != null ? `CPU ${pct(L.cpuSec / active)} / 帯域 ${pct(L.bwSec / active)}` : '', L.level],
      ['パケットロス率', c.lossPct.n ? `${fix(c.lossPct.mean, 2)}%` : '—', c.lossPct.n ? `上位5% ${fix(c.lossPct.rep, 2)}%` : '', c.lossPct.level],
      ['RTT', c.rttMs.n ? `${fix(c.rttMs.median, 0)} ms` : '—', c.rttMs.n ? `上位5% ${fix(c.rttMs.rep, 0)} ms` : '', c.rttMs.level],
      ['受け手からの要求', `PLI ${p.requests.pli} 回`, `NACK ${p.requests.nack} / 再送 ${p.requests.rtx} パケット`, null],
    ]);
  }

  function judgement(p, cfg) {
    const th = cfg.thresholds;
    const L = p.limit;
    const active = Math.max(L.baseSec, 1);
    return R.judgementSection([
      [
        '品質制限（CPU・帯域）',
        L.ratio != null ? `${fix(L.ratio * 100, 1)} %（期間中の割合）` : '—',
        R.limits(th.limitPct, '%'),
        '—',
        L.ratio != null ? `CPU ${fix(L.cpuSec, 0)} 秒（${pct(L.cpuSec / active)}）/ 帯域 ${fix(L.bwSec, 0)} 秒（${pct(L.bwSec / active)}）` : 'データなし',
        L.ratio != null ? L.level : null,
      ],
      ...CONT.map((m) => R.contRow(m, p.cont[m.key], th[m.key])),
    ]);
  }

  function charts(p, cfg) {
    const c = cfg.report.sendCharts;
    const th = cfg.thresholds;
    const s = p.series;
    const bands = p.events.filter((e) => (e.kind === 'limit' || e.kind === 'stop') && !e.bg);
    const bgSpans = p.bgSpans;
    const marks = p.events.filter((e) => e.kind === 'reconnect' || e.kind === 'disconnect').map((e) => e.t);
    const list = [];
    if (c.bitrate && p.video.length) {
      list.push({
        title: '送信ビットレート（映像・全レイヤー合計、Mbps）',
        series: [
          { pts: s.bps, cls: 's1', scale: 1e-6, name: '送信' },
          { pts: s.availBps, cls: 's2', scale: 1e-6, name: '推定上り帯域' },
        ],
        bands,
        marks,
      });
    }
    if (c.fps && p.video.length) {
      list.push({
        title: 'フレームレート（fps）',
        series: [
          { pts: s.fps, cls: 's1', name: '送信' },
          { pts: s.srcFps, cls: 's2', name: 'カメラ' },
        ],
        th: th.fps,
        bands,
        marks,
      });
    }
    if (c.loss) list.push({ title: 'パケットロス率（受け手の報告、%、20% で頭打ち）', series: [{ pts: s.lossPct, cls: 's1' }], th: th.lossPct, cap: 20, bands, marks });
    if (c.rtt) list.push({ title: '往復遅延 RTT（ms）', series: [{ pts: s.rttMs, cls: 's1' }], th: th.rttMs, bands, marks });
    for (const ch of list) ch.bgSpans = bgSpans;
    return R.chartsSection(
      p,
      list,
      '<span class="lg band"></span>品質制限・送信停止 <span class="lg err"></span>再接続・切断' + (bgSpans.length ? ' <span class="lg bg"></span>裏タブ（判定対象外）' : '')
    );
  }

  const EVENT_DEFS = {
    limit: ['品質制限', 'warn'],
    stop: ['送信停止', 'crit'],
    reconnect: ['再接続', 'crit'],
    disconnect: ['切断', 'crit'],
    resUp: ['解像度↑', ''],
    resDown: ['解像度↓', 'warn'],
    route: ['経路変更', ''],
  };
  const REASON = { cpu: 'CPU', bandwidth: '帯域' };

  function eventList(p) {
    const detail = (e) => {
      if (e.kind === 'limit') return `${REASON[e.reason]}　${fix(e.sec, 0)} 秒${e.minRes ? `　最小 ${e.minRes.w}×${e.minRes.h}` : ''}`;
      if (e.kind === 'stop') return `${fix(e.sec, 0)} 秒`;
      if (e.kind === 'resUp' || e.kind === 'resDown') return `${e.from} → ${e.to}${e.reason ? `（${REASON[e.reason] || e.reason}による制限中）` : ''}`;
      return R.commonDetail(e);
    };
    return R.eventSection(p.events, EVENT_DEFS, detail, '品質制限・送信停止・再接続・切断・解像度の変化・経路の切り替えはありませんでした。');
  }

  function stream(p) {
    const rq = p.requests;
    const routeTotal = p.routes.reduce((a, x) => a + x.sec, 0) || 1;
    // レイヤーは同時に送るものなので、割合ではなく送信していた時間そのものを出す
    const layers =
      p.layers.length > 1
        ? R.table(
            ['レイヤー（rid）', '解像度（中央値）', '平均ビットレート', 'fps（中央値）', '送信していた時間'],
            p.layers.map((l) => [`${l.rid || '—'}${l.rid === p.topRid ? '（評価対象）' : ''}`, l.res || '—', bps(l.bps), fix(l.fps, 1), dur(l.sec)])
          )
        : '';
    return R.kvSection(
      '送信ストリーム',
      [
        ['映像コーデック', p.codecs.video.join(', ') || '—'],
        ['音声コーデック', p.codecs.audio.join(', ') || '—'],
        ['平均ビットレート', `映像 ${bps(p.avgBps)} / 音声 ${bps(p.avgAudioBps)}`],
        ['目標ビットレート', `${bps(p.avgTargetBps)}（エンコーダの目標、平均）`],
        ['推定上り帯域', `${bps(p.availBps)}（中央値）`],
        ['送信元', `${p.src || '—'} / カメラ ${fix(p.srcFps, 1)} fps（中央値）`],
        ['エンコード時間', p.encodeMs != null ? `${fix(p.encodeMs, 2)} ms / フレーム（中央値）` : '—'],
        ['接続', `${p.pcs.join(' → ')}${p.reconnects ? `（再接続 ${p.reconnects} 回）` : ''}`],
        ['経路', p.routes.length ? p.routes.map((r) => `${r.route} ${pct(r.sec / routeTotal)}`).join(' / ') : '—'],
        ['受け手からの要求', `NACK ${rq.nack} / PLI ${rq.pli} / FIR ${rq.fir}`],
        ['再送・キーフレーム', `再送 ${rq.rtx} パケット / キーフレーム ${rq.keyFrames} 枚`],
        ['マイクの無音', p.silentRatio != null ? `${pct(p.silentRatio)}（入力レベル ${SILENT_LEVEL} 未満の時間）` : '—'],
      ],
      layers + R.shareTable(['送信解像度' + (p.layers.length > 1 ? '（評価対象のレイヤー）' : ''), '送信時間の割合'], p.resolutions.map((v) => [v.res, v.sec]))
    );
  }

  function conditions(p, session, other, cfg) {
    return R.kvSection('計測条件', [
      ['対象ホスト', session.host],
      ['ブラウザ', session.browser || '記録なし'],
      ['記録期間', `${stamp(p.start)} 〜 ${stamp(p.end)}（${dur(p.totalSec)}）`],
      ['サンプル', `${p.n} 件 / 間隔 ${fix(p.step / 1000, 1)} 秒${p.holes ? `（記録の欠け ${p.holes} 箇所）` : ''}`],
      ['送信していない時間', `${dur(Math.max(0, p.totalSec - p.activeSec))}（接続前・切断中を含む）`],
      ['タブ非表示', dur(p.hiddenSec)],
      ['判定から除いた時間', p.bgSpans.length ? `${dur(p.bgSec)}（裏タブの間と、戻ってから5秒）` : cfg.report.excludeBackground ? 'なし' : '除かない設定'],
      ['評価の対象', `送信のみ${other ? '（受信したストリームは対象外）' : ''}`],
      ['評価したレイヤー', p.layers.length > 1 ? `${p.topRid || '—'}（全 ${p.layers.length} レイヤーのうち最も解像度の高いもの）` : '単一'],
      ['計測した拡張', session.version ? `v${session.version}` : '0.6.0 より前'],
    ]);
  }

  function criteria(cfg) {
    const th = cfg.thresholds;
    return R.criteriaSection(
      'しきい値は WebRTC Analyzer の設定画面の値です。連続値は送信開始後のサンプルだけを使い、一時的な跳ねで判定が振れないよう分布の端（5%点）をしきい値と比べます。パケットロス率と RTT は受け手からの受信報告（RTCP）に基づき、SFU や配信サーバーを経由する場合はサーバーまでの区間の値です。重大が1つでもあれば「不良」、警告が1つでもあれば「注意」、それ以外を「良好」とします。' +
        R.backgroundRule(cfg),
      [
        ['品質制限', th.limitPct, '%', '期間中に CPU・帯域の制限がかかっていた時間の割合（映像）'],
        ['フレームレート', th.fps, 'fps', '下位5%値（送信映像。サイマルキャストは最上位レイヤー）'],
        ['パケットロス率', th.lossPct, '%', '上位5%値（受け手の報告。映像と音声の悪い方）'],
        ['往復遅延（RTT）', th.rttMs, 'ms', '上位5%値'],
      ]
    );
  }

  KINDS.out = {
    label: '送信',
    title: (cfg) => cfg.report.sendTitle,
    scope: (other) => `送信した映像・音声${other ? '（受信したストリームは対象外）' : ''}`,
    empty: (other) => `送信した映像・音声の記録がありません。${other ? '受信だけのセッションは、受信品質レポートで評価してください。' : ''}`,
    footer: '数値はブラウザの getStats() による送信側の実測と、受け手からの受信報告（RTCP）です。受け手や配信サーバー側の記録とは一致しない場合があります。',
    filePrefix: 'webrtc-send-report',
    analyzeSession,
    compare,
    sections: { summary, kpi, judgement, charts, events: eventList, stream, conditions, criteria },
  };
})();

  KINDS.in.label = '受信品質レポート';
  KINDS.out.label = '送信品質レポート';
  globalThis.SA.registry.extend('webrtc', { reports: Object.freeze(KINDS) });
})();
