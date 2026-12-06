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
    /** 小窓の表示倍率(%) */
    scale: 100,
    /** 小窓のタブ。'auto' は最初に検出したプロトコル（PR #12 で決定） */
    activeTab: 'auto',
  });

  /** 表示倍率の範囲（小窓の ⊖ / ⊕） */
  const SCALE = Object.freeze({ min: 50, max: 200, step: 10 });

  /** inject.js が受け付ける間隔の下限。下げるとページを巻き込んで重くなる */
  const MIN_INTERVAL_MS = 200;

  function defaults() {
    const collectors = {};
    for (const def of SA.registry?.list() || []) {
      collectors[def.id] = { enabled: true, ...structuredClone(def.defaults || {}) };
    }
    return { ...COMMON, collectors };
  }

  /**
   * storage.local の値を既定値に重ねる。
   * collectors.<id> は項目単位で重ねる（fields は真偽値だけ、thresholds は warn / crit だけ。
   * dir は仕様なので保存値で上書きさせない）。未知のキーは捨てる。
   */
  function merge(stored) {
    const base = defaults();
    const out = { ...base };
    for (const k of Object.keys(COMMON)) if (stored?.[k] != null) out[k] = stored[k];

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
    }

    const iv = Number(out.intervalMs);
    const sc = Number(out.scale);
    out.scale = Number.isFinite(sc) ? Math.min(SCALE.max, Math.max(SCALE.min, Math.round(sc))) : COMMON.scale;
    out.intervalMs = Number.isFinite(iv) && iv >= MIN_INTERVAL_MS ? iv : COMMON.intervalMs;
    return out;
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

  SA.config = Object.freeze({ COMMON, KEYS, SCALE, MIN_INTERVAL_MS, defaults, merge, load, compareVersion });
})();
