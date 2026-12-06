/*
 * Streaming Analyzer — 設定の単一の出どころ（docs/architecture.md §5）
 *
 * 共通キーは旧 WebRTC / HLS Analyzer の共通部分をそのまま引き継ぐ。
 * プロトコル固有の既定値（fields / thresholds）は各コレクターの def.js が持ち、
 * SA.config.defaults() が registry から集めて collectors.<id> に合成する。
 *
 */
(() => {
  const SA = (globalThis.SA ||= {});
  if (SA.config) return;

  const COMMON = Object.freeze({
    /** 小窓の表示ON/OFF。ツールバーのアイコンと設定画面のボタンが切り替える */
    enabled: false,
    /** ブラウザ起動時・インストール時に自動で表示ONにするか */
    autoStart: false,
    /** 収集と描画の間隔(ms)。inject.js へ postMessage で伝える */
    intervalMs: 1000,
    /** スパークライン（折れ線）を出すか */
    sparkline: true,
    /** スパークラインが遡る秒数 */
    sparkSeconds: 60,
    /** エクスポート用に履歴を保持する分数 */
    historyMinutes: 30,
    /** 履歴を chrome.storage.local に書き出し、ページを離れても残すか */
    persist: true,
    /** 書き出した履歴を残す時間 */
    persistHours: 24,
    /** しきい値による色分けを行うか */
    alerts: true,
    /*
     * 書き出しに同梱する AI 向けプロンプトで、ツール自体（計測・集計の方法）の問題点も挙げさせるか。
     * 利用者向けの分析には不要なので既定は OFF（#20）。開発・検証のときだけ ON にする。
     */
    aiToolReview: false,
    /*
     * 品質レポート（印刷用 HTML → ブラウザの「PDFに保存」）の共通設定。
     * 題名とグラフの種類はレポートごとに違うので、collectors.<id>.report.<種類> に置く（def.js の既定値）。
     * 判定はしきい値をそのまま使う。レポート専用のしきい値は持たない。
     */
    report: Object.freeze({
      /** 作成者・提出先など。空なら出さない */
      author: '',
      /** 複数セッションを選んだとき: 'combined' = 1冊にまとめる / 'separate' = セッションごとに別タブ */
      mode: 'combined',
      /*
       * 裏タブの間と、戻った直後を判定から外す。ブラウザは裏タブの描画や再生を省電力のために
       * 間引くので、配信の品質ではない劣化が記録される。既定では判定から外して所見とイベントに残す。
       */
      excludeBackground: true,
      /** 出す章。false にすると章ごと省く */
      sections: Object.freeze({
        summary: true,
        kpi: true,
        judgement: true,
        charts: true,
        events: true,
        stream: true,
        conditions: true,
        criteria: true,
      }),
    }),
    /** 表示を ON にしたときの表示先。'hud' = ページ内の小窓 / 'window' = ログウィンドウ */
    display: 'hud',
    /** 小窓・ログウィンドウの表示倍率(%) */
    scale: 100,
    /*
     * 別ウィンドウ（小窓の ⧉）。
     *   mode 'window' : 拡張のページを chrome.windows で開く。ディスプレイと位置を指定できる
     *   mode 'pip'    : Document Picture-in-Picture。常に最前面だが位置は指定できない
     * display: 'window' で ON にしたときは、PiP がユーザー操作なしでは開けないため常に 'window' で開く。
     */
    logWindow: Object.freeze({
      mode: 'window',
      /** chrome.system.display の id。空なら小窓を開いたブラウザウィンドウと同じディスプレイ */
      displayId: '',
      /** ディスプレイの作業領域内での置き場所 */
      anchor: 'top-right',
      width: 360,
      height: 480,
      /** 手で動かした・広げた位置と大きさを次回に使う（保存先は logwinLast） */
      rememberLast: true,
    }),
    /** 小窓のタブ。'auto' は最初に検出したプロトコル（PR #12 で決定） */
    activeTab: 'auto',
  });

  /** 表示倍率の範囲（小窓の ⊖ / ⊕） */
  const SCALE = Object.freeze({ min: 50, max: 200, step: 10 });
  const ANCHORS = Object.freeze(['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']);
  const LOGWIN_SIZE = Object.freeze({ minW: 240, maxW: 1600, minH: 200, maxH: 1600 });

  /** inject.js が受け付ける間隔の下限。下げるとページを巻き込んで重くなる */
  const MIN_INTERVAL_MS = 200;

  function defaults() {
    const collectors = {};
    for (const def of SA.registry?.list() || []) {
      collectors[def.id] = { enabled: true, ...structuredClone(def.defaults || {}) };
    }
    return {
      ...COMMON,
      logWindow: { ...COMMON.logWindow },
      report: { ...COMMON.report, sections: { ...COMMON.report.sections } },
      collectors,
    };
  }

  /**
   * storage.local の値を既定値に重ねる。
   * collectors.<id> は項目単位で重ねる（fields は真偽値だけ、thresholds は warn / crit だけ。
   * dir は仕様なので保存値で上書きさせない）。未知のキーは捨てる。
   */
  function merge(stored) {
    const base = defaults();
    const out = { ...base };
    for (const k of Object.keys(COMMON)) {
      if (k === 'display' || k === 'logWindow' || k === 'report') continue;
      if (stored?.[k] != null) out[k] = stored[k];
    }
    if (stored?.display === 'hud' || stored?.display === 'window') out.display = stored.display;
    const w = stored?.logWindow;
    if (w && typeof w === 'object') {
      const lw = out.logWindow;
      if (w.mode === 'window' || w.mode === 'pip') lw.mode = w.mode;
      if (typeof w.displayId === 'string') lw.displayId = w.displayId;
      if (ANCHORS.includes(w.anchor)) lw.anchor = w.anchor;
      if (Number.isFinite(w.width)) lw.width = clamp(Math.round(w.width), LOGWIN_SIZE.minW, LOGWIN_SIZE.maxW);
      if (Number.isFinite(w.height)) lw.height = clamp(Math.round(w.height), LOGWIN_SIZE.minH, LOGWIN_SIZE.maxH);
      if (typeof w.rememberLast === 'boolean') lw.rememberLast = w.rememberLast;
    }
    const r = stored?.report;
    if (r && typeof r === 'object') {
      const o = out.report;
      if (typeof r.author === 'string') o.author = r.author.slice(0, 200);
      if (r.mode === 'combined' || r.mode === 'separate') o.mode = r.mode;
      if (typeof r.excludeBackground === 'boolean') o.excludeBackground = r.excludeBackground;
      for (const [k, on] of Object.entries(r.sections || {})) if (k in o.sections) o.sections[k] = on === true;
    }

    out.collectors = structuredClone(base.collectors);
    for (const [id, v] of Object.entries(stored?.collectors || {})) {
      const c = out.collectors[id];
      if (!c || !v || typeof v !== 'object') continue;
      if (typeof v.enabled === 'boolean') c.enabled = v.enabled;
      for (const [k, on] of Object.entries(v.fields || {})) if (c.fields && k in c.fields) c.fields[k] = on === true;
      for (const [k, t] of Object.entries(v.thresholds || {})) {
        if (!c.thresholds?.[k] || !t || typeof t !== 'object') continue;
        if ('warn' in t) c.thresholds[k].warn = num(t.warn);
        if ('crit' in t) c.thresholds[k].crit = num(t.crit);
      }
      // レポートの種類ごとの題名とグラフ（collectors.<id>.report.<種類>）
      for (const [kind, rv] of Object.entries(v.report || {})) {
        const rc = c.report?.[kind];
        if (!rc || !rv || typeof rv !== 'object') continue;
        if (typeof rv.title === 'string' && rv.title.trim()) rc.title = rv.title.slice(0, 200);
        for (const [k, on] of Object.entries(rv.charts || {})) if (rc.charts && k in rc.charts) rc.charts[k] = on === true;
      }
    }

    const iv = Number(out.intervalMs);
    const sc = Number(out.scale);
    out.scale = Number.isFinite(sc) ? Math.min(SCALE.max, Math.max(SCALE.min, Math.round(sc))) : COMMON.scale;
    out.intervalMs = Number.isFinite(iv) && iv >= MIN_INTERVAL_MS ? iv : COMMON.intervalMs;
    return out;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  /** ログウィンドウをディスプレイの端から離す距離 */
  const LOGWIN_MARGIN = 16;

  /**
   * ログウィンドウを開く矩形。display は chrome.system.display.getInfo() の1件。
   * Service Worker（実際に開く）と設定画面（配置図）で同じ計算を使う。
   */
  function logwinRect(lw, display) {
    const a = display.workArea;
    const m = LOGWIN_MARGIN;
    const width = Math.max(1, Math.min(lw.width, a.width - m * 2));
    const height = Math.max(1, Math.min(lw.height, a.height - m * 2));
    const right = a.left + a.width - width - m;
    const bottom = a.top + a.height - height - m;
    const [left, top] = {
      'top-left': [a.left + m, a.top + m],
      'top-right': [right, a.top + m],
      'bottom-left': [a.left + m, bottom],
      'bottom-right': [right, bottom],
      center: [a.left + (a.width - width) / 2, a.top + (a.height - height) / 2],
    }[lw.anchor] || [right, a.top + m];
    return { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
  }

  function num(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  /** 設定として storage に置くキー（「既定値に戻す」で消す対象） */
  const KEYS = Object.freeze([...Object.keys(COMMON), 'collectors']);

  /**
   * 拡張の版（"2.10.0" など）を数値として比べる。a が新しければ正、同じなら 0。
   * 文字列のまま比べると "2.10.0" < "2.9.0" になる。
   */
  function compareVersion(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  }

  async function load() {
    try {
      return merge(await chrome.storage.local.get(KEYS));
    } catch (_) {
      return defaults();
    }
  }

  SA.config = Object.freeze({ COMMON, KEYS, SCALE, ANCHORS, LOGWIN_SIZE, MIN_INTERVAL_MS, defaults, merge, load, compareVersion, logwinRect });
})();
