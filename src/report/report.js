/*
 * Streaming Analyzer — 品質レポートの入口（#5）
 *
 * 履歴から印刷用の HTML を組み立てる。PDF 化はブラウザの印刷（「PDFに保存」）に任せるので、
 * ライブラリもフォントも同梱しない。
 *
 * URL:
 *   report.html?p=<protocol>&k=<種類>&s=<sessionId>,...   設定画面の保存済みの履歴から
 *   report.html?p=<protocol>&k=<種類>&r=<id>               小窓から（行は SW が storage.session に預けたもの）
 *
 *   p = webrtc / hls。k = レポートの種類（webrtc: in = 受信 / out = 送信、hls: play = 再生）。
 *   セッションが複数あれば1冊にまとめる（冒頭に比較表）。分けるかどうかは設定画面が決め、
 *   分けるときはセッションごとにこのページを開く。
 *
 * 判定・章の中身はコレクターごとの report.js（def.reports.<種類>）が持つ。ここは読み込みと、
 * 設定を旧版と同じ形に組み直す橋渡しと、表紙・セッション一覧などの共通の枠だけを持つ。
 * 総合判定は、重大が1つでもあれば「不良」、警告が1つでもあれば「注意」、それ以外は「良好」。
 */
(() => {
  'use strict';

  const SA = globalThis.SA;
  const R = SA.report;
  const { listSessions, loadRows, fileStamp } = SA.export;
  const { esc, stamp, verdictTag } = R;

  const $ = (id) => document.getElementById(id);

  (async () => {
    $('print').addEventListener('click', () => window.print());
    const root = $('report');
    try {
      const q = new URLSearchParams(location.search);
      const def = SA.registry.get(q.get('p') || '');
      const reports = def?.reports || {};
      const kind = q.get('k') && reports[q.get('k')] ? q.get('k') : Object.keys(reports)[0];
      const K = reports[kind];
      if (!K) {
        root.innerHTML = '<p class="loading">レポートの種類が分かりません。設定画面または小窓のメニューから開き直してください。</p>';
        return;
      }
      const cfg = kindConfig(await SA.config.load(), def.id, kind);

      const loaded = q.get('r') ? await fromOverlay(q.get('r'), def.id) : await fromSessions(q.get('s'), def.id);
      if (!loaded) {
        root.innerHTML = q.get('r')
          ? '<p class="loading">レポートのデータが見つかりません。小窓のメニューからもう一度開いてください。</p>'
          : '<p class="loading">対象のセッションが見つかりません。保存期間を過ぎて削除された可能性があります。</p>';
        return;
      }

      const sessions = loaded.map(({ session, rows }) => ({ session, ...K.analyzeSession(rows, cfg) }));
      root.innerHTML = K.render ? K.render(sessions, cfg) : render(K, sessions, cfg);
      // 「PDFに保存」の既定のファイル名になる
      document.title = `${K.filePrefix}-${fileStamp(loaded[0].session.start)}${loaded.length > 1 ? `-${loaded.length}` : ''}`;
    } catch (e) {
      root.innerHTML = `<p class="loading">レポートを作れませんでした: ${esc(e && e.message)}</p>`;
    }
  })();

  /*
   * 統合版の設定を、旧版のレポートが読む形に組み直す。
   *   cfg.thresholds          ← collectors.<id>.thresholds
   *   cfg.report.title/charts ← collectors.<id>.report.<種類>
   *   （WebRTC の送信レポートは旧版どおり sendTitle / sendCharts を読む）
   */
  function kindConfig(cfg, id, kind) {
    const col = cfg.collectors[id] || {};
    const kr = col.report?.[kind] || {};
    const report = { ...cfg.report, title: kr.title, charts: kr.charts || {} };
    if (id === 'webrtc') {
      report.title = col.report?.in?.title;
      report.charts = col.report?.in?.charts || {};
      report.sendTitle = col.report?.out?.title;
      report.sendCharts = col.report?.out?.charts || {};
    }
    return { ...cfg, thresholds: col.thresholds || {}, fields: col.fields || {}, report };
  }

  async function fromSessions(param, protocol) {
    const ids = (param || '').split(',').filter(Boolean);
    const all = await listSessions(protocol);
    const picked = ids.map((id) => all.find((s) => s.id === id)).filter(Boolean).sort((a, b) => a.start - b.start);
    if (!picked.length) return null;
    const out = [];
    for (const session of picked) out.push({ session, rows: await loadRows(session) });
    return out;
  }

  /**
   * 小窓から預かった行を読む。一度きりのデータなので、読んだ時点でページ内に控えて
   * storage からは消す（再読み込みしても表示できるよう sessionStorage に残す）。
   */
  async function fromOverlay(id, protocol) {
    if (!/^[a-z0-9-]{1,40}$/.test(id)) return null;
    const key = `sa:r:${id}`;
    let data = null;
    try {
      data = JSON.parse(sessionStorage.getItem(key) || 'null');
    } catch (_) {}
    if (!data) {
      data = (await chrome.storage.session.get(key))[key] || null;
      if (!data) return null;
      chrome.storage.session.remove(key).catch(() => {});
      try {
        sessionStorage.setItem(key, JSON.stringify(data));
      } catch (_) {}
    }
    if (data.protocol !== protocol) return null;
    const rows = (data.rows || []).filter((r) => r && r.meta && r.s && typeof r.s.t === 'number');
    if (!rows.length) return null;
    const session = { id, protocol, host: String(data.host || 'page'), start: rows[0].s.t, end: rows[rows.length - 1].s.t };
    return [{ session, rows }];
  }

  // ------------------------------------------------------------ 共通の枠（WebRTC のレポートが使う）

  function render(K, sessions, cfg) {
    const r = cfg.report;
    const sec = r.sections;
    const S = K.sections;
    const other = sessions.some((x) => x.other);
    const items = sessions.flatMap(({ session, other, items }) => items.map((p) => ({ session, other, p }))).filter((x) => x.p.n);
    const footer = `<footer class="foot">Streaming Analyzer ${esc(R.version())} で作成。${esc(K.footer)}</footer>`;
    const title = K.title(cfg);

    if (!items.length) {
      return (
        R.cover({ title, sessions: sessions.map((x) => x.session), scope: K.scope(other), author: r.author }) +
        `<section><p class="lead">${esc(K.empty(other))}</p></section>` +
        footer
      );
    }

    const worst = Math.max(...items.map((x) => x.p.verdict));
    const multi = items.length > 1;
    let html = R.cover({
      title,
      sessions: items.map((x) => ({ host: x.session.host, start: x.p.start, end: x.p.end })),
      scope: K.scope(other),
      author: r.author,
      worst,
      multi,
      showBadge: sec.summary,
    });
    if (multi) html += compareTable(K, items);

    items.forEach(({ session, other, p }, i) => {
      html += `<article class="${multi ? 'player paged' : 'player'}">`;
      if (multi) html += `<h2 class="ptitle">${esc(`${i + 1}. ${session.host}　${stamp(p.start)} 〜 ${stamp(p.end).slice(11)}（${p.pcs.join(' → ')}）`)}</h2>`;
      if (sec.summary) html += S.summary(p, cfg, multi);
      if (sec.kpi) html += S.kpi(p);
      if (sec.judgement) html += S.judgement(p, cfg);
      if (sec.charts) html += S.charts(p, cfg);
      if (sec.events) html += S.events(p);
      if (sec.stream) html += S.stream(p);
      if (sec.conditions) html += S.conditions(p, session, other, cfg);
      html += '</article>';
    });

    if (sec.criteria) html += S.criteria(cfg);
    return html + footer;
  }

  function compareTable(K, items) {
    return `
      <section>
        <h2>セッション一覧</h2>
        <table class="grid">
          <thead><tr><th>#</th><th>開始</th><th>対象</th>${K.compare.heads.map((h) => `<th>${esc(h)}</th>`).join('')}<th>判定</th></tr></thead>
          <tbody>
          ${items
            .map(
              ({ session, p }, i) => `
            <tr>
              <td>${i + 1}</td>
              <td>${esc(stamp(p.start))}</td>
              <td>${esc(session.host)}</td>
              ${K.compare.cells(p).map((c) => `<td>${esc(c)}</td>`).join('')}
              <td>${verdictTag(p.verdict)}</td>
            </tr>`
            )
            .join('')}
          </tbody>
        </table>
      </section>`;
  }
})();
