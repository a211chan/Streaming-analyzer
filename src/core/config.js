/*
 * Streaming Analyzer — 設定の単一の出どころ（docs/architecture.md §5）
 *
 * 共通キーは旧 WebRTC / HLS Analyzer の共通部分をそのまま引き継ぐ。
 * プロトコル固有の既定値（fields / thresholds）は各コレクターの def.js が持ち、
 * SA.config.defaults() が registry から集めて collectors.<id> に合成する。
 *
 * 表示項目・しきい値・ログウィンドウ設定の中身は #3 / #4 で移植する。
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

  /** storage.local の値を既定値に重ねる（collectors は1段深くまで重ねる） */
  function merge(stored) {
    const base = defaults();
    const out = { ...base, ...stored };
    out.collectors = { ...base.collectors };
    for (const [id, v] of Object.entries(stored?.collectors || {})) {
      if (base.collectors[id]) out.collectors[id] = { ...base.collectors[id], ...v };
    }
    const iv = Number(out.intervalMs);
    const sc = Number(out.scale);
    out.scale = Number.isFinite(sc) ? Math.min(SCALE.max, Math.max(SCALE.min, Math.round(sc))) : COMMON.scale;
    out.intervalMs = Number.isFinite(iv) && iv >= MIN_INTERVAL_MS ? iv : COMMON.intervalMs;
    return out;
  }

  async function load() {
    const stored = await chrome.storage.local.get(null);
    return merge(stored);
  }

  SA.config = Object.freeze({ COMMON, SCALE, MIN_INTERVAL_MS, defaults, merge, load });
})();
