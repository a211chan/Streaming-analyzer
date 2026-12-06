/*
 * Streaming Analyzer — 小窓の描画部品（ISOLATED world）
 *
 * 旧2拡張の overlay.js に重複していた整形・スパークライン・しきい値判定・値の一覧を
 * まとめたもの。各コレクターの view.js がこれを使って自分のタブの本文を組み立てる。
 */
(() => {
  const SA = (globalThis.SA ||= {});
  if (SA.hud) return;

  // ------------------------------------------------------------- 整形

  function bps(v) {
    if (v == null) return null;
    if (v >= 1e6) return (v / 1e6).toFixed(2) + ' Mbps';
    if (v >= 1e3) return Math.round(v / 1e3) + ' kbps';
    return Math.round(v) + ' bps';
  }

  function ms(v) {
    if (v == null) return null;
    return (v >= 100 ? Math.round(v) : v.toFixed(1)) + ' ms';
  }

  function count(v) {
    return v == null ? null : String(v);
  }

  function share(v) {
    return v == null ? null : Math.round(v) + ' %';
  }

  function pct(v) {
    if (v == null) return null;
    return v.toFixed(2) + ' %';
  }

  function codec(mime) {
    return mime ? String(mime).replace(/^(video|audio)\//, '') : '';
  }

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  function esc(s) {
    return String(s ?? '').replace(/[&<>"]/g, (c) => ESCAPES[c]);
  }

  // ------------------------------------------------------------- 判定

  /**
   * しきい値の判定。thresholds はコレクターごとの設定（cfg.collectors.<id>.thresholds）。
   * fps のように「低いほど悪い」指標は dir: 'below'。
   */
  function level(cfg, thresholds, metric, v) {
    if (!cfg.alerts || v == null) return '';
    const t = thresholds?.[metric];
    if (!t) return '';
    const hit = (lim) => lim != null && (t.dir === 'below' ? v <= lim : v >= lim);
    if (hit(t.crit)) return 'crit';
    if (hit(t.warn)) return 'warn';
    return '';
  }

  // ------------------------------------------------------------- スパークライン

  const SPARK_W = 84;
  const SPARK_H = 13;

  function sparkline(cfg, samples, field) {
    const from = Date.now() - cfg.sparkSeconds * 1000;
    const pts = [];
    for (const s of samples) if (s.t >= from && s[field] != null) pts.push(s);
    if (pts.length < 2) return '';

    let min = Infinity;
    let max = -Infinity;
    for (const p of pts) {
      const v = p[field];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    // 平坦なら中央に一本引く（0除算も避ける）
    if (max === min) {
      min -= 0.5;
      max += 0.5;
    }

    const t0 = pts[0].t;
    const span = Math.max(1, pts[pts.length - 1].t - t0);
    const pad = 1;
    const d = pts
      .map((p) => {
        const x = pad + ((p.t - t0) / span) * (SPARK_W - pad * 2);
        const y = SPARK_H - pad - ((p[field] - min) / (max - min)) * (SPARK_H - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    return `<svg class="spark" width="${SPARK_W}" height="${SPARK_H}" viewBox="0 0 ${SPARK_W} ${SPARK_H}"><polyline points="${d}"/></svg>`;
  }

  // ------------------------------------------------------------- 値の一覧

  /**
   * 値の一覧を描く。スパークラインONなら 1列（ラベル・折れ線・値）、OFFなら 2列に詰める。
   * items: [{ key, label, value, level?, field? }]。fields[key] === false の項目は出さない。
   */
  function metrics(cfg, fields, items, samples) {
    const shown = items.filter((i) => i.value != null && i.value !== '' && fields?.[i.key] !== false);
    if (!shown.length) return '';

    if (!cfg.sparkline) {
      const cells = shown
        .map((i) => `<div><span class="k">${esc(i.label)}</span><span class="v ${i.level || ''}">${esc(i.value)}</span></div>`)
        .join('');
      return `<div class="kv">${cells}</div>`;
    }

    const rows = shown
      .map(
        (i) =>
          `<div><span class="k">${esc(i.label)}</span>` +
          `<span class="sp">${i.field ? sparkline(cfg, samples, i.field) : ''}</span>` +
          `<span class="v ${i.level || ''}">${esc(i.value)}</span></div>`
      )
      .join('');
    return `<div class="kvs">${rows}</div>`;
  }

  // ------------------------------------------------------------- 保持数

  /**
   * key が未登録で満杯なら、いちばん古い項目を捨てて枠を空ける（Map は挿入順）。
   * bridge が形を検証しても、ページ側は id を変えながら送り続けることで別キーを
   * 無限に作れる。最終的な保持数はここで頭打ちにする。
   */
  function cap(map, limit, key) {
    if (map.has(key) || map.size < limit) return;
    for (const k of map.keys()) {
      map.delete(k);
      if (map.size < limit) break;
    }
  }

  SA.hud = Object.freeze({ bps, ms, count, share, pct, codec, esc, level, sparkline, metrics, cap });
})();
