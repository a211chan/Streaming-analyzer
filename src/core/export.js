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

  /** rows: [{ meta, s }] を時刻順に並べ済みで受け取り、{ text, mime } を返す */
  function build(kind, rows, cols) {
    if (kind === 'csv') {
      const lines = [cols.map((c) => c[0]).join(',')];
      for (const { meta, s } of rows) lines.push(cols.map((c) => csvCell(c[1](meta, s))).join(','));
      // BOM(U+FEFF) + CRLF。Excel で開いたときに文字化けせず、行も崩れない。
      return { text: '﻿' + lines.join('\r\n'), mime: 'text/csv;charset=utf-8' };
    }
    const out = rows.map(({ meta, s }) => Object.fromEntries(cols.map((c) => [c[0], c[1](meta, s) ?? null])));
    return { text: JSON.stringify(out, null, 1), mime: 'application/json' };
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

  /** 例: webrtc-20261206-091500.csv（旧拡張と同じ形。プロトコル名が接頭辞） */
  function filename(protocol, kind, t = Date.now()) {
    if (!FILE_PREFIX.test(protocol)) throw new Error('不正なプロトコル名です');
    return `${protocol}-${fileStamp(t)}.${kind}`;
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
    const name = brand
      ? `${brand.brand} ${brand.version}`
      : (navigator.userAgent.match(/(Edg|Chrome)\/(\d+)/) || []).slice(1).join(' ') || null;
    const os = ua?.platform || null;
    return [name, os].filter(Boolean).join(' / ') || null;
  }

  SA.export = Object.freeze({
    build,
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
