/*
 * Streaming Analyzer — エクスポートと履歴の永続化（docs/architecture.md §5）
 *
 * 旧 WebRTC-analyzer の src/common/export.js をプロトコル共通にしたもの（#4）。
 * 小窓（overlay.js）と設定画面の両方から使う。
 *   - CSV / JSON の組み立て（列はコレクターの def.exportCols が持つ）
 *   - chrome.storage.local に書き出した履歴の読み書き
 *
 * 保存形式（キーはすべて "sa:" で始まる。設定のキーとは衝突しない）
 *   sa:s:<sid>      セッションの概要 { id, protocol, host, start, end, rows, chunks, browser, version, intervalMs, dirs }
 *   sa:c:<sid>:<n>  n 番目の書き出し分 { metas: {k: meta}, rows: [[k, sample], ...] }
 *
 * 1ページ × 1プロトコル = 1セッション。CSV の列はプロトコルで違うので、
 * セッションもエクスポートもプロトコル単位に分ける。
 * 書き出しのたびに概要と新しいチャンクを足すだけで、既存のキーは読み直さない。
 */
(() => {
  const SA = (globalThis.SA ||= {});
  if (SA.export) return;

  const SESSION = 'sa:s:';
  const CHUNK = 'sa:c:';
  /** ファイル名に使ってよい接頭辞。SW はこれ以外のファイル名を拒否する */
  const FILE_PREFIX = /^[a-z][a-z0-9-]{0,15}$/;

  // ------------------------------------------------------------ 整形

  function csvCell(v) {
    if (v == null) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function round(v, digits) {
    return typeof v === 'number' && Number.isFinite(v) ? +v.toFixed(digits) : null;
  }

  function pad(n, w = 2) {
    return String(n).padStart(w, '0');
  }

  /** Excel がそのまま日時として解釈できる形式 */
  function localStamp(t) {
    const d = new Date(t);
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    );
  }

  /** ファイル名に使う日時（ローカル時刻）。YYYYMMDD-HHMMSS */
  function fileStamp(t = Date.now()) {
    const d = new Date(t);
    return (
      `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
      `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    );
  }

  // コレクターの def.js が列定義で使うので、先に公開しておく
  SA.exportFmt = Object.freeze({ round, localStamp, pad });

  // ------------------------------------------------------------ 組み立て

  /**
   * rows: [{ meta, s }] を時刻順に並べ済みで受け取り、{ text, mime } を返す。
   * JSON は context（buildContext の戻り値）を渡すと、AI 向けのプロンプト・しきい値・列の説明を
   * 先頭に持つ形 { format, prompt, ..., rows } になる。渡さなければ旧拡張と同じ行の配列。
   */
  function build(kind, rows, cols, context) {
    if (kind === 'csv') {
      const lines = [cols.map((c) => c[0]).join(',')];
      for (const { meta, s } of rows) lines.push(cols.map((c) => csvCell(c[1](meta, s))).join(','));
      // BOM(U+FEFF) + CRLF。Excel で開いたときに文字化けせず、行も崩れない。
      return { text: '﻿' + lines.join('\r\n'), mime: 'text/csv;charset=utf-8' };
    }
    const out = rows.map(({ meta, s }) => Object.fromEntries(cols.map((c) => [c[0], c[1](meta, s) ?? null])));
    const doc = context ? { ...context, rows: out } : out;
    return { text: JSON.stringify(doc, null, 1), mime: 'application/json' };
  }

  // ------------------------------------------------------------ AI 向けの文脈（PR #16 の要望）

  /*
   * 出力を生成AIに渡して「改善ポイント」と「しきい値・記録設定のアドバイス」を聞きやすくする。
   * プロンプトの本文と、AI が誤読しないための材料（いまのしきい値・列の意味・分布の要約）をまとめる。
   * 材料はコレクターの def.ai（glossary / metrics / focus）が持つ。
   */
  const FORMAT = 'streaming-analyzer/v1';

  /** 数値の分位点（線形補間なしの最近傍）。値が無ければ null */
  function quantile(sorted, q) {
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  }

  /** しきい値と突き合わせる指標ごとの分布の要約 */
  function summarize(def, cfg, rows) {
    const th = cfg.collectors?.[def.id]?.thresholds || {};
    return (def.ai?.metrics || []).map((m) => {
      const vals = [];
      /*
       * dedupe は「同じ観測を何行にもわたって繰り返し載せる」指標のため（HLS のセグメント由来の値は、
       * 次のセグメントを取るまで毎秒同じ値が載る）。キーが同じ行は1回だけ数える。
       */
      const seen = m.dedupe ? new Set() : null;
      for (const { meta, s } of rows) {
        if (m.filter && !m.filter(meta, s)) continue;
        if (seen) {
          const k = m.dedupe(meta, s);
          if (k == null || seen.has(k)) continue;
          seen.add(k);
        }
        const v = s[m.field];
        if (typeof v === 'number' && Number.isFinite(v)) vals.push(v);
      }
      vals.sort((a, b) => a - b);
      const t = th[m.threshold] || {};
      const lim = (x) => (x == null ? null : x);
      const over = (x) => (x == null || !vals.length ? null : vals.filter((v) => (t.dir === 'below' ? v <= x : v >= x)).length);
      return {
        metric: m.label,
        unit: m.unit,
        threshold_key: m.threshold,
        direction: t.dir === 'below' ? '低いほど悪い' : '高いほど悪い',
        warn: lim(t.warn),
        crit: lim(t.crit),
        samples: vals.length,
        // 「低いほど悪い」指標は下側の裾（最小・p5）が要る。高いほど悪い指標は p95・最大を見る
        min: round(vals[0] ?? null, 3),
        p5: round(quantile(vals, 0.05), 3),
        p50: round(quantile(vals, 0.5), 3),
        p95: round(quantile(vals, 0.95), 3),
        max: round(vals[vals.length - 1] ?? null, 3),
        over_warn: over(t.warn),
        over_crit: over(t.crit),
      };
    });
  }

  /**
   * AI 向けの文脈。{ format, protocol, generated_at, period, settings, prompt, thresholds, columns }
   * session は保存済みセッションの概要（設定画面からの書き出し）。小窓からなら null。
   */
  function buildContext(def, cfg, rows, cols, session = null) {
    const t0 = rows[0]?.s.t;
    const t1 = rows[rows.length - 1]?.s.t;
    const summary = summarize(def, cfg, rows);
    const glossary = def.ai?.glossary || {};
    const ctx = {
      format: FORMAT,
      protocol: def.id,
      generated_at: new Date().toISOString(),
      extension_version: chrome.runtime.getManifest?.().version ?? null,
      browser: session?.browser ?? browserLabel(),
      period: t0 ? { from: new Date(t0).toISOString(), to: new Date(t1).toISOString(), rows: rows.length } : null,
      settings: {
        interval_ms: session?.intervalMs ?? cfg.intervalMs,
        history_minutes: cfg.historyMinutes,
        persist: cfg.persist,
        persist_hours: cfg.persistHours,
        alerts: cfg.alerts,
        ai_tool_review: cfg.aiToolReview === true,
      },
      thresholds: summary,
      columns: cols.map((c) => ({ name: c[0], description: glossary[c[0]] ?? null })),
    };
    ctx.prompt = promptText(def, ctx);
    return ctx;
  }

  function promptText(def, ctx) {
    const below = (m) => m.direction === '低いほど悪い';
    const th = ctx.thresholds
      .map((m) => {
        // 向きに合わせて「悪い側の裾」を出す。低いほど悪い指標で最大値を見ても意味がない
        const tail = below(m) ? `p5 ${m.p5 ?? '—'} / 最小 ${m.min ?? '—'}` : `p95 ${m.p95 ?? '—'} / 最大 ${m.max ?? '—'}`;
        return `| ${m.metric} | ${m.unit} | ${m.direction} | ${m.warn ?? '—'} | ${m.crit ?? '—'} | ${m.p50 ?? '—'} | ${tail} | ${m.over_warn ?? '—'} / ${m.samples} |`;
      })
      .join('\n');
    const focus = (def.ai?.focus || []).map((f) => `- ${f}`).join('\n');
    const period = ctx.period ? `${ctx.period.from} 〜 ${ctx.period.to}（${ctx.period.rows} 行）` : '不明';
    const review = ctx.settings.ai_tool_review === true;
    const questions = [
      `1. **改善ポイント**: 品質が落ちた時間帯と、その原因として考えられるもの（ネットワーク・配信側・受信端末・ブラウザの表示状態のどれか）。根拠にした列と時刻を添えてください。`,
      `2. **しきい値の見直し**: 下の「いまのしきい値と実測の分布」を見て、警告(warn)・重大(crit)の値を変えるべきか。平常時に警告が出続けていないか、逆に劣化を見逃していないかの観点で、推奨値と理由を示してください。`,
      `3. **記録設定のアドバイス**: 計測間隔 ${ctx.settings.interval_ms} ms・履歴の保持 ${ctx.settings.history_minutes} 分・保存 ${ctx.settings.persist ? `ON（${ctx.settings.persist_hours} 時間）` : 'OFF'} で、今回の切り分けに足りたか。変えるならどの値をどう変えるか。`,
    ];
    if (review) {
      questions.push(
        `4. **ツールの計測・集計の問題点**（開発者向け）: Streaming Analyzer 自体の計測方法・集計方法・列の定義に誤りや不足がないか。値の矛盾など根拠を添え、確度（事実か推測か）を分けてください。`
      );
    }
    const scope = review
      ? '- 1〜3 は配信品質についての回答にしてください。ツール自体への指摘は 4 にまとめてください。'
      : [
          '- 回答の対象は配信品質だけです。Streaming Analyzer 自体の計測方法・集計方法・列の定義の良し悪しは論評しないでください（改修の提案も不要です）。',
          '- ログから判断できないことは、推測で埋めずに「このログでは判断できない」とだけ書いてください。',
        ].join('\n');
    return `# ${def.label} 配信品質ログの分析依頼

あなたは ${def.label} の配信品質に詳しいエンジニアです。添付のログ（Streaming Analyzer v${ctx.extension_version ?? '?'} が ${ctx.browser ?? 'Chromium 系ブラウザ'} で計測）を読み、次の${questions.length === 4 ? '4' : '3'}点を日本語で答えてください。

${questions.join('\n')}

## 回答の範囲
${scope}

## 計測の条件
- 期間: ${period}
- ブラウザ: ${ctx.browser ?? '不明'}

## いまのしきい値と実測の分布
「悪い側の裾」は、高いほど悪い指標なら p95 と最大、低いほど悪い指標なら p5 と最小です。
| 指標 | 単位 | 向き | warn | crit | p50 | 悪い側の裾 | warn 超過 / 件数 |
|---|---|---|---|---|---|---|---|
${th || '| （対象なし） | | | | | | | |'}

## 読み方の注意
- 列の意味は JSON の \`columns\`（CSV の場合は同時に保存した説明）を参照してください。「直近1サンプルの増分」と書いた列は累積値ではありません。
${focus}

## 取り扱い
- ログには計測したページのホスト名が含まれます。社外のサービスに渡す前に、必要ならホスト名を伏せてください。
`;
  }

  /** UTF-8 の文字列を data: URL にする。chrome.downloads は data: を受け付ける */
  function dataUrl(text, mime) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    // 一度に渡すと引数が多すぎて RangeError になるので分割して詰める
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return `data:${mime};base64,${btoa(bin)}`;
  }

  /**
   * 例: webrtc-20261206-091500.csv（旧拡張と同じ形。プロトコル名が接頭辞）。
   * kind 'prompt' は CSV に添える AI 向けの説明（webrtc-20261206-091500.prompt.md）。
   */
  function filename(protocol, kind, t = Date.now()) {
    if (!FILE_PREFIX.test(protocol)) throw new Error('不正なプロトコル名です');
    return `${protocol}-${fileStamp(t)}.${kind === 'prompt' ? 'prompt.md' : kind}`;
  }

  /** CSV に添える説明ファイルの本文。プロンプトの後ろに列の説明を付ける */
  function promptFile(context) {
    const cols = context.columns.map((c) => `| ${c.name} | ${c.description ?? ''} |`).join('\n');
    return `${context.prompt}
## 列の説明（CSV）
| 列 | 意味 |
|---|---|
${cols}
`;
  }

  // ------------------------------------------------------------ 永続化

  function newSessionId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  /** 1回ぶんの書き出し。概要とチャンクを同時に set する */
  function writeChunk(session, metas, rows) {
    const n = session.chunks++;
    session.rows += rows.length;
    session.end = Date.now();
    return chrome.storage.local.set({
      [SESSION + session.id]: { ...session },
      [CHUNK + session.id + ':' + n]: { metas, rows },
    });
  }

  async function allKeys() {
    if (chrome.storage.local.getKeys) return chrome.storage.local.getKeys();
    return Object.keys(await chrome.storage.local.get(null));
  }

  /** 保存済みセッションの概要一覧（新しい順）。protocol を渡すとそのプロトコルだけ */
  async function listSessions(protocol) {
    const keys = (await allKeys()).filter((k) => k.startsWith(SESSION));
    if (!keys.length) return [];
    const got = await chrome.storage.local.get(keys);
    return Object.values(got)
      .filter((v) => v && typeof v.id === 'string' && (!protocol || v.protocol === protocol))
      .sort((a, b) => b.start - a.start);
  }

  /** セッションの全サンプルを { meta, s } の時刻順で返す */
  async function loadRows(session) {
    const keys = [];
    for (let i = 0; i < session.chunks; i++) keys.push(CHUNK + session.id + ':' + i);
    const got = await chrome.storage.local.get(keys);
    const rows = [];
    for (const k of keys) {
      const c = got[k];
      if (!c || !Array.isArray(c.rows)) continue;
      for (const [mk, s] of c.rows) if (c.metas[mk]) rows.push({ meta: c.metas[mk], s });
    }
    rows.sort((a, b) => a.s.t - b.s.t);
    return rows;
  }

  async function removeSessions(sessions) {
    const keys = [];
    for (const s of sessions) {
      keys.push(SESSION + s.id);
      for (let i = 0; i < s.chunks; i++) keys.push(CHUNK + s.id + ':' + i);
    }
    // 概要を書き損ねたチャンクが残らないよう、同じ接頭辞のキーも拾って消す
    const ids = new Set(sessions.map((s) => s.id));
    for (const k of await allKeys()) {
      if (k.startsWith(CHUNK) && ids.has(k.slice(CHUNK.length).split(':')[0])) keys.push(k);
    }
    if (keys.length) await chrome.storage.local.remove([...new Set(keys)]);
  }

  /** 最後の書き込みから hours 時間を過ぎたセッションを消す */
  async function prune(hours) {
    const cutoff = Date.now() - hours * 3600000;
    const old = (await listSessions()).filter((s) => s.end < cutoff);
    if (old.length) await removeSessions(old);
  }

  /*
   * 履歴はメモリ上にもあるが、ページを離れると消える。障害に気づいた時点で
   * 再生し直していても事後に追えるよう、トップフレームだけが一定間隔で
   * chrome.storage.local へ差分を書き足す（子フレームのぶんもトップに集約済み）。
   */
  const PERSIST_MS = 10000;

  /**
   * プロトコル1つぶんの書き出し係を作る。モデルは push() するだけでよい。
   * getCfg() は最新の設定（persist / persistHours / intervalMs を読む）。
   */
  function createPersister(protocol, getCfg) {
    const st = { session: null, metas: {}, rows: [], timer: null };

    function push(key, meta, sample) {
      if (!getCfg().persist) return;
      st.metas[key] = meta;
      st.rows.push([key, compact(sample)]);
      if (!st.timer) st.timer = setTimeout(flush, PERSIST_MS);
    }

    function flush() {
      clearTimeout(st.timer);
      st.timer = null;
      if (!st.rows.length) return;
      const cfg = getCfg();
      if (!st.session) {
        st.session = {
          id: newSessionId(),
          protocol,
          host: location.host || 'page',
          start: Date.now(),
          end: 0,
          rows: 0,
          chunks: 0,
          // レポートの「計測条件」用。URL のパスは載せない（PRIVACY.md）
          browser: browserLabel(),
          version: chrome.runtime.getManifest?.().version ?? null,
          intervalMs: cfg.intervalMs,
        };
        // 新しいセッションを始めるついでに、保持期限を過ぎたものを掃除する
        prune(cfg.persistHours).catch(() => {});
      }
      const { metas, rows } = st;
      // 設定画面が「受信 / 送信レポート」のボタンを出し分けるために、含む向きを概要に持たせる
      st.session.dirs ||= {};
      for (const m of Object.values(metas)) if (m.dir) st.session.dirs[m.dir] = true;
      st.metas = {};
      st.rows = [];
      writeChunk(st.session, metas, rows).catch(() => {
        // 拡張の再読み込み直後など。取りこぼしは許容する（メモリ上の履歴は残っている）
      });
    }

    return { push, flush };
  }

  /**
   * 保存用に null の項目を落とす。向き・種別で使う項目が違うため、1行の半分以上は
   * null になる。読み出し側（エクスポート / レポート）は欠けた項目を null と同じに扱う。
   */
  function compact(sample) {
    const out = {};
    for (const k in sample) if (sample[k] != null) out[k] = sample[k];
    return out;
  }

  /** 「Chrome 141 / Windows」の形。userAgentData が無い環境は UA 文字列から拾う */
  function browserLabel() {
    const ua = navigator.userAgentData;
    const brand =
      ua?.brands?.find((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand)) || ua?.brands?.find((b) => /Chromium/i.test(b.brand));
    // Brave は userAgentData に自分の名前を出さない版があるので、navigator.brave でも見分ける
    const name = navigator.brave && !/brave/i.test(brand?.brand || '')
      ? `Brave${brand ? ` (${brand.brand} ${brand.version})` : ''}`
      : brand
      ? `${brand.brand} ${brand.version}`
      : (navigator.userAgent.match(/(Edg|Chrome)\/(\d+)/) || []).slice(1).join(' ') || null;
    const os = ua?.platform || null;
    return [name, os].filter(Boolean).join(' / ') || null;
  }

  SA.export = Object.freeze({
    FORMAT,
    build,
    buildContext,
    promptFile,
    dataUrl,
    filename,
    fileStamp,
    newSessionId,
    writeChunk,
    listSessions,
    loadRows,
    removeSessions,
    prune,
    createPersister,
  });
})();
