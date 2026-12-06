/*
 * Streaming Analyzer — 設定画面
 *
 * 旧 WebRTC-analyzer の options.js を移植し、プロトコル別の節（対象の ON/OFF・表示項目・
 * しきい値）をコレクター定義（def.ui）から組み立てるようにしたもの（#4）。
 * chrome.storage.local に書くだけ。小窓は storage.onChanged で追従し、
 * 収集間隔は bridge.js が MAIN world へ postMessage で流し込む。
 *
 * 品質レポート（#5）: 共通の設定（作成者・まとめ方・裏タブ・章）は「品質レポート」の節、
 * 題名とグラフの種類はプロトコルごとの節（def.ui.reports）。保存済みの履歴からレポートを開く。
 */
(() => {
  'use strict';

  const SA = globalThis.SA;
  const { KEYS, SCALE, LOGWIN_SIZE, merge, defaults, compareVersion } = SA.config;
  const DEFAULTS = defaults();

  const $ = (id) => document.getElementById(id);
  const statusEl = $('status');

  let cfg = structuredClone(DEFAULTS);

  /** レポートの章。cfg.report.sections のキーと対応する */
  const REPORT_SECTIONS = {
    summary: '総合判定と所見（文章）',
    kpi: '主要指標（数値カード）',
    judgement: 'しきい値判定の表',
    charts: '時系列グラフ',
    events: 'イベント一覧（停止・フリーズ・品質制限・再接続・画質切替など）',
    stream: '配信・ストリームの概要（コーデック・解像度・経路など）',
    conditions: '計測条件（ブラウザ・間隔・非表示時間など）',
    criteria: '判定基準（しきい値の一覧）',
  };

  // ------------------------------------------------------------ 組み立て

  function buildReport() {
    $('reportSections').innerHTML = Object.entries(REPORT_SECTIONS)
      .map(([k, l]) => `<label class="field"><input type="checkbox" data-rsec="${escapeHtml(k)}"> ${escapeHtml(l)}</label>`)
      .join('');
  }

  /** プロトコルの節に入れる、レポートの種類ごとの題名とグラフ */
  function reportBlock(def) {
    const kinds = Object.entries(def.ui?.reports || {});
    if (!kinds.length) return '';
    const id = escapeHtml(def.id);
    return (
      '<h3>品質レポート</h3>' +
      kinds
        .map(([kind, r]) => {
          const k = escapeHtml(kind);
          const charts = Object.entries(r.charts || {})
            .map(
              ([c, l]) =>
                `<label class="field"><input type="checkbox" data-col="${id}" data-rkind="${k}" data-rchart="${escapeHtml(c)}"> ${escapeHtml(l)}</label>`
            )
            .join('');
          return `
          <label class="row">
            <span class="label">題名（${escapeHtml(r.short)}）</span>
            <span class="ctl"><input type="text" maxlength="80" data-col="${id}" data-rkind="${k}" data-rtitle></span>
            <span class="hint">${escapeHtml(r.label)}の表紙の見出し</span>
          </label>
          <p class="lead">時系列グラフ（${escapeHtml(r.label)}）</p>
          <div class="fields">${charts}</div>`;
        })
        .join('')
    );
  }

  /** プロトコルごとの節。ui を持たないコレクター（移植前）は対象の ON/OFF だけ出す */
  function buildProtocols() {
    $('protocols').innerHTML = SA.registry
      .list()
      .map((def) => {
        const id = escapeHtml(def.id);
        const ui = def.ui;
        const fields = ui
          ? Object.keys(DEFAULTS.collectors[def.id].fields || {})
              .map(
                (k) =>
                  `<label class="field"><input type="checkbox" data-col="${id}" data-field="${escapeHtml(k)}"> ${escapeHtml(ui.fieldLabels?.[k] || k)}</label>`
              )
              .join('')
          : '';
        const rows = (ui?.thresholds || [])
          .map(([key, label, unit, desc]) => {
            // fps は「低いほど悪い」。向きを取り違えると意味が反転するので明示する。
            const below = DEFAULTS.collectors[def.id].thresholds?.[key]?.dir === 'below';
            const dirMark = `<span class="dir">${below ? '以下' : '以上'}</span>`;
            const input = (lv) =>
              `<input type="number" data-col="${id}" data-th="${escapeHtml(key)}" data-lv="${lv}" step="any" min="0"> <span class="unit">${escapeHtml(unit)}</span>${dirMark}`;
            return `
            <tr>
              <td class="name">${escapeHtml(label)}${below ? '<span class="inv" title="低いほど悪い指標">↓</span>' : ''}</td>
              <td>${input('warn')}</td>
              <td>${input('crit')}</td>
              <td class="desc">${escapeHtml(desc)}</td>
            </tr>`;
          })
          .join('');

        return `
        <section class="proto" data-proto="${id}">
          <h2>${escapeHtml(def.label)}</h2>
          <label class="row">
            <span class="label">解析の対象</span>
            <span class="ctl"><input type="checkbox" data-col="${id}" data-enabled> ${escapeHtml(def.label)} を自動判定して解析する</span>
            <span class="hint">OFF にすると、このプロトコルを検出しても小窓に出さない</span>
          </label>
          ${
            ui
              ? `
          <h3>表示項目</h3>
          <p class="lead">小窓に出す項目。チェックを外すと表示されなくなる（履歴とエクスポートには常に全項目が入る）。</p>
          <div class="fields">${fields}</div>
          <h3>しきい値</h3>
          <p class="lead">値が条件を満たすと色が変わる。空欄にするとその段階の判定を行わない。<br>
            <span class="inv">↓</span> が付いた項目は<strong>低いほど悪い</strong>ので「以下」で判定する。</p>
          <table class="thresholds">
            <thead><tr><th>項目</th><th>警告 (warn)</th><th>重大 (crit)</th><th class="desc">補足</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          ${reportBlock(def)}`
              : '<p class="lead">表示項目としきい値は、このプロトコルの移植後に設定できるようになる。</p>'
          }
        </section>`;
      })
      .join('');
  }

  // ------------------------------------------------------------ 反映

  function paint() {
    $('intervalMs').value = cfg.intervalMs;
    $('sparkSeconds').value = cfg.sparkSeconds;
    $('historyMinutes').value = cfg.historyMinutes;
    $('persist').checked = !!cfg.persist;
    $('persistHours').value = cfg.persistHours;
    $('sparkline').checked = !!cfg.sparkline;
    $('alerts').checked = !!cfg.alerts;
    $('aiToolReview').checked = cfg.aiToolReview === true;
    $('reportAuthor').value = cfg.report.author;
    $('reportExcludeBg').checked = !!cfg.report.excludeBackground;
    for (const el of document.querySelectorAll('input[name="reportMode"]')) el.checked = el.value === cfg.report.mode;
    for (const el of document.querySelectorAll('[data-rsec]')) el.checked = cfg.report.sections[el.dataset.rsec] !== false;
    for (const el of document.querySelectorAll('[data-rtitle]')) {
      el.value = cfg.collectors[el.dataset.col]?.report?.[el.dataset.rkind]?.title ?? '';
    }
    for (const el of document.querySelectorAll('[data-rchart]')) {
      el.checked = cfg.collectors[el.dataset.col]?.report?.[el.dataset.rkind]?.charts?.[el.dataset.rchart] !== false;
      // 時系列の章を外したら、グラフの選択は意味がない
      el.disabled = !cfg.report.sections.charts;
    }
    $('autoStart').checked = !!cfg.autoStart;
    $('scale').value = cfg.scale;
    $('toggleEnabled').textContent = cfg.enabled ? 'OFFにする' : 'ONにする';
    $('enabledState').textContent = cfg.enabled ? '現在: ON' : '現在: OFF';
    for (const el of document.querySelectorAll('input[name="display"]')) el.checked = el.value === cfg.display;
    paintLogwin();

    for (const el of document.querySelectorAll('[data-enabled]')) {
      el.checked = cfg.collectors[el.dataset.col]?.enabled !== false;
    }
    for (const el of document.querySelectorAll('[data-field]')) {
      el.checked = cfg.collectors[el.dataset.col]?.fields?.[el.dataset.field] !== false;
    }
    for (const el of document.querySelectorAll('[data-th]')) {
      const v = cfg.collectors[el.dataset.col]?.thresholds?.[el.dataset.th]?.[el.dataset.lv];
      el.value = v == null ? '' : v;
    }
    // 対象から外したプロトコルの項目は、触っても意味がない
    for (const sec of document.querySelectorAll('.proto')) {
      const off = cfg.collectors[sec.dataset.proto]?.enabled === false;
      for (const el of sec.querySelectorAll('[data-field], [data-th]')) el.disabled = off;
    }

    // スパークラインOFFなら範囲指定は意味がない
    $('sparkSeconds').disabled = !cfg.sparkline;
    $('persistHours').disabled = !cfg.persist;
  }

  // ------------------------------------------------------------ ログウィンドウ

  /** chrome.system.display の一覧。拡張なしのプレビューでは取れないので空 */
  let displays = [];
  let hasLast = false;

  async function loadDisplays() {
    try {
      displays = (await chrome.system.display.getInfo()) || [];
    } catch (_) {
      displays = [];
    }
    paintLogwin();
  }

  function displayLabel(d, i) {
    const name = d.name && d.name.trim() ? d.name.trim() : `ディスプレイ ${i + 1}`;
    return `${name}（${d.bounds.width}×${d.bounds.height}${d.isPrimary ? '・メイン' : ''}）`;
  }

  function paintLogwin() {
    const lw = cfg.logWindow;
    for (const el of document.querySelectorAll('input[name="lwMode"]')) el.checked = el.value === lw.mode;

    const sel = $('lwDisplay');
    const opts = [['', 'ブラウザと同じディスプレイ'], ...displays.map((d, i) => [d.id, displayLabel(d, i)])];
    // 保存したディスプレイが今は繋がっていなくても、選択は消さずに残す
    if (lw.displayId && !displays.some((d) => d.id === lw.displayId)) opts.push([lw.displayId, '接続されていないディスプレイ']);
    sel.innerHTML = opts.map(([v, l]) => `<option value="${escapeHtml(v)}">${escapeHtml(l)}</option>`).join('');
    sel.value = lw.displayId;
    $('lwDisplayHint').textContent = displays.length
      ? `${displays.length} 台を検出。指定したディスプレイが外れているときは、ブラウザと同じディスプレイに出す`
      : 'ディスプレイの一覧を取得できませんでした。ブラウザと同じディスプレイに出す';

    $('lwAnchor').value = lw.anchor;
    $('lwWidth').value = lw.width;
    $('lwHeight').value = lw.height;
    $('lwRemember').checked = !!lw.rememberLast;
    $('lwForget').disabled = !hasLast;
    $('lwLastHint').textContent = hasLast
      ? '手で動かした位置を記憶している。ディスプレイ・置き場所・大きさを変えると、記憶した位置は消える'
      : 'ディスプレイ・置き場所・大きさを変えると、記憶した位置は消える';

    // 配置はログウィンドウにだけ効く。⧉ が PiP で、表示先も小窓なら使われない
    const unused = lw.mode === 'pip' && cfg.display === 'hud';
    for (const id of ['lwDisplay', 'lwAnchor', 'lwWidth', 'lwHeight', 'lwRemember']) $(id).disabled = unused;
    paintPreview(unused);
  }

  /** ディスプレイの並びを縮小して描き、ログウィンドウを開く位置を重ねる */
  function paintPreview(unused) {
    const box = $('lwPreview');
    if (!displays.length || unused) {
      box.innerHTML = '';
      return;
    }
    const lw = cfg.logWindow;
    const l = Math.min(...displays.map((d) => d.bounds.left));
    const t = Math.min(...displays.map((d) => d.bounds.top));
    const r = Math.max(...displays.map((d) => d.bounds.left + d.bounds.width));
    const b = Math.max(...displays.map((d) => d.bounds.top + d.bounds.height));
    const H = 130;
    const k = Math.min(H / (b - t), (box.clientWidth || 600) / (r - l));
    const px = (v) => `${Math.round(v * k)}px`;
    const rect = (x) => `left:${px(x.left - l)};top:${px(x.top - t + 12 / k)};width:${px(x.width)};height:${px(x.height)}`;

    // 「ブラウザと同じ」は開くまで決まらないので、このページを開いているディスプレイで描く
    const here = displays.find((d) => {
      const x = window.screenX + window.outerWidth / 2;
      const y = window.screenY + window.outerHeight / 2;
      return x >= d.bounds.left && x < d.bounds.left + d.bounds.width && y >= d.bounds.top && y < d.bounds.top + d.bounds.height;
    });
    const target = displays.find((d) => d.id === lw.displayId) || here || displays.find((d) => d.isPrimary) || displays[0];
    const win = SA.config.logwinRect(lw, target);

    box.innerHTML =
      displays
        .map((d, i) => `<div class="disp${d === target ? ' on' : ''}" style="${rect(d.bounds)}">${escapeHtml(displayLabel(d, i))}</div>`)
        .join('') + `<div class="win" style="${rect(win)}" title="ログウィンドウ"></div>`;
  }

  async function refreshLast() {
    hasLast = !!(await chrome.storage.local.get('logwinLast')).logwinLast;
    paintLogwin();
  }

  async function forgetLast() {
    await chrome.storage.local.remove('logwinLast');
    hasLast = false;
  }

  // ------------------------------------------------------------ 収集と保存

  function collect() {
    const next = structuredClone(cfg);

    next.intervalMs = clampInt($('intervalMs').value, SA.config.MIN_INTERVAL_MS, 10000, DEFAULTS.intervalMs);
    next.sparkSeconds = clampInt($('sparkSeconds').value, 10, 600, DEFAULTS.sparkSeconds);
    next.historyMinutes = clampInt($('historyMinutes').value, 1, 240, DEFAULTS.historyMinutes);
    next.persist = $('persist').checked;
    next.persistHours = clampInt($('persistHours').value, 1, 720, DEFAULTS.persistHours);
    next.sparkline = $('sparkline').checked;
    next.alerts = $('alerts').checked;
    next.aiToolReview = $('aiToolReview').checked;
    next.report.author = $('reportAuthor').value.trim();
    next.report.excludeBackground = $('reportExcludeBg').checked;
    next.report.mode = document.querySelector('input[name="reportMode"]:checked')?.value || DEFAULTS.report.mode;
    for (const el of document.querySelectorAll('[data-rsec]')) next.report.sections[el.dataset.rsec] = el.checked;
    for (const el of document.querySelectorAll('[data-rtitle]')) {
      const r = next.collectors[el.dataset.col]?.report?.[el.dataset.rkind];
      if (r) r.title = el.value.trim() || DEFAULTS.collectors[el.dataset.col].report[el.dataset.rkind].title;
    }
    for (const el of document.querySelectorAll('[data-rchart]')) {
      const r = next.collectors[el.dataset.col]?.report?.[el.dataset.rkind];
      if (r?.charts) r.charts[el.dataset.rchart] = el.checked;
    }
    next.autoStart = $('autoStart').checked;
    // 倍率は刻みに揃える（⊖ / ⊕ と同じ段階にする）
    next.scale = Math.round(clampInt($('scale').value, SCALE.min, SCALE.max, DEFAULTS.scale) / SCALE.step) * SCALE.step;
    next.display = document.querySelector('input[name="display"]:checked')?.value || DEFAULTS.display;
    next.logWindow.mode = document.querySelector('input[name="lwMode"]:checked')?.value || DEFAULTS.logWindow.mode;
    next.logWindow.displayId = $('lwDisplay').value;
    next.logWindow.anchor = $('lwAnchor').value;
    next.logWindow.width = clampInt($('lwWidth').value, LOGWIN_SIZE.minW, LOGWIN_SIZE.maxW, DEFAULTS.logWindow.width);
    next.logWindow.height = clampInt($('lwHeight').value, LOGWIN_SIZE.minH, LOGWIN_SIZE.maxH, DEFAULTS.logWindow.height);
    next.logWindow.rememberLast = $('lwRemember').checked;

    for (const el of document.querySelectorAll('[data-enabled]')) {
      next.collectors[el.dataset.col].enabled = el.checked;
    }
    for (const el of document.querySelectorAll('[data-field]')) {
      next.collectors[el.dataset.col].fields[el.dataset.field] = el.checked;
    }
    for (const el of document.querySelectorAll('[data-th]')) {
      const raw = el.value.trim();
      const v = raw === '' ? null : Number(raw);
      next.collectors[el.dataset.col].thresholds[el.dataset.th][el.dataset.lv] = Number.isFinite(v) ? v : null;
    }
    return next;
  }

  function clampInt(raw, lo, hi, fallback) {
    const v = Math.round(Number(raw));
    if (!Number.isFinite(v)) return fallback;
    return Math.min(hi, Math.max(lo, v));
  }

  async function save() {
    const prev = cfg;
    cfg = collect();
    // 配置を変えたら、手で動かして記憶した位置は捨てる（新しい配置が効かなくなるため）
    const a = prev.logWindow;
    const b = cfg.logWindow;
    if (a.displayId !== b.displayId || a.anchor !== b.anchor || a.width !== b.width || a.height !== b.height || !b.rememberLast) {
      await forgetLast();
    }
    // enabled は小窓の × とツールバーのアイコンが持つ状態なので、ここでは書かない
    const { enabled, ...rest } = cfg;
    await chrome.storage.local.set(rest);
    paint();
    flash('保存しました');
  }

  function flash(text) {
    statusEl.textContent = text;
    statusEl.classList.add('on');
    clearTimeout(flash.t);
    flash.t = setTimeout(() => statusEl.classList.remove('on'), 1600);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  }

  // ------------------------------------------------------------ バージョンと更新

  /*
   * ストア版だけ。zip 版（展開して読み込み）はバージョン表記のみで、更新の確認も外部への通信もしない。
   * 外部へは問い合わせない。確認は Chrome 自身の更新経路（requestUpdateCheck）を使う。
   */
  const UPDATE_EVERY_MS = 6 * 3600 * 1000;
  const VERSION = chrome.runtime.getManifest().version;
  const INSTALL_LABEL = { normal: 'Chrome ウェブストア版', admin: '管理者による配布', development: 'zip 版' };
  let checking = false;

  async function initVersion() {
    const self = await chrome.management?.getSelf?.().catch(() => null);
    const type = self?.installType || 'development';
    const label = INSTALL_LABEL[type] || 'zip 版';
    $('version').textContent = `v${VERSION}（${label}）`;
    // 管理者による配布もストアと同じ更新経路に乗る
    if (type !== 'normal' && type !== 'admin') return;

    $('updateRow').hidden = false;
    $('checkUpdate').addEventListener('click', () => checkUpdate());
    $('applyUpdate').addEventListener('click', applyUpdate);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes.updatePending || changes.updateCheck)) paintUpdate();
    });

    const { updateCheck } = await chrome.storage.local.get('updateCheck');
    // 前回の確認から版が変わっていれば（その間に更新が当たった）結果は使えない
    const fresh = updateCheck?.ver === VERSION && Date.now() - updateCheck.at < UPDATE_EVERY_MS;
    if (fresh) paintUpdate();
    else checkUpdate();
  }

  async function checkUpdate() {
    if (checking) return;
    checking = true;
    paintUpdate();
    let r;
    try {
      r = await chrome.runtime.requestUpdateCheck();
    } catch (e) {
      r = { status: 'error' };
    }
    checking = false;
    // 結果は storage に置き、6時間以内に開き直したときは問い合わせない（短時間に何度も呼ぶと throttled になる）
    await chrome.storage.local.set({
      updateCheck: { at: Date.now(), ver: VERSION, status: r.status, latest: r.version || null },
    });
    paintUpdate();
  }

  async function paintUpdate() {
    const { updateCheck: c, updatePending } = await chrome.storage.local.get(['updateCheck', 'updatePending']);
    const newer = (v) => v && compareVersion(v, VERSION) > 0;
    const state = $('updateState');
    let text;
    let cls = '';
    let ready = false;

    if (newer(updatePending)) {
      // onUpdateAvailable を受けた（ダウンロード済み）ので、再起動すれば当たる
      text = `v${updatePending} があります`;
      cls = 'new';
      ready = true;
    } else if (checking) {
      text = '確認しています…';
    } else if (c?.ver !== VERSION) {
      text = '';
    } else if (c.status === 'update_available' && newer(c.latest)) {
      text = `v${c.latest} をダウンロードしています…`;
      cls = 'new';
    } else if (c.status === 'no_update') {
      text = `最新です（最終確認 ${stamp(c.at)}）`;
      cls = 'ok';
    } else if (c.status === 'throttled') {
      text = '確認が続いたため Chrome に断られました。しばらくしてから試してください';
      cls = 'warn';
    } else {
      text = '確認できませんでした';
      cls = 'warn';
    }

    state.textContent = text;
    state.className = 'update-state ' + cls;
    $('checkUpdate').disabled = checking;
    $('checkUpdate').hidden = ready;
    $('applyUpdate').hidden = !ready;
    $('updateHint').textContent = ready
      ? '再起動すると、開いているページの小窓はページを再読み込みするまで止まる。まだ保存していない直近数秒の履歴は失われる'
      : 'Chrome ウェブストアに新しい版があるかを確認する。設定画面を開いたときにも自動で確認する（6時間に1回まで）';
  }

  function applyUpdate() {
    const msg =
      '拡張を更新して再起動します。\n\n' +
      '開いているページの小窓は、ページを再読み込みするまで止まります。' +
      'まだ保存していない直近数秒の履歴は失われます。\n\nよろしいですか？';
    if (!confirm(msg)) return;
    // 再起動で設定画面も閉じる。保留中の更新はこの再起動で当たる
    chrome.runtime.reload();
  }

  function stamp(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // ------------------------------------------------------------ 保存済みの履歴

  const X = SA.export;
  const { localStamp } = SA.exportFmt;
  let sessions = [];

  async function paintSessions() {
    sessions = await X.listSessions();
    $('pickAll').checked = false;
    const tbody = document.querySelector('#sessions tbody');
    if (!sessions.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="desc">まだありません</td></tr>';
      return;
    }
    tbody.innerHTML = sessions
      .map((s, i) => {
        const def = SA.registry.get(s.protocol);
        // 書き出せるのは列定義を持つプロトコルだけ（移植前のプロトコルや未知の記録は削除だけできる）
        const can = def?.exportCols ? '' : 'disabled';
        return `
      <tr>
        <td><input type="checkbox" data-pick="${i}"></td>
        <td>${escapeHtml(def?.label || s.protocol || '?')}</td>
        <td title="${escapeHtml(localStamp(s.start).slice(0, 19))}">${escapeHtml(localStamp(s.start).slice(5, 19))}</td>
        <td title="${escapeHtml(localStamp(s.end).slice(0, 19))}">${escapeHtml(localStamp(s.end).slice(5, 19))}</td>
        <td class="name">${escapeHtml(s.host)}</td>
        <td>${Number(s.rows) || 0}</td>
        <td class="ops">
          ${Object.entries(def?.ui?.reports || {})
            .map(
              ([kind, r]) =>
                `<button data-sess="${i}" data-op="report" data-kind="${escapeHtml(kind)}" ${hasDir(s, r.dir) ? '' : 'disabled'} title="${escapeHtml(r.label)}">${escapeHtml(r.short)}</button>`
            )
            .join('')}
          <button data-sess="${i}" data-op="csv" ${can}>CSV</button>
          <button data-sess="${i}" data-op="json" ${can}>JSON</button>
          <button data-sess="${i}" data-op="del" class="danger">削除</button>
        </td>
      </tr>`;
      })
      .join('');
  }

  async function onSession(e) {
    const btn = e.target.closest('[data-sess]');
    if (!btn) return;
    const s = sessions[Number(btn.dataset.sess)];
    if (!s) return;
    const op = btn.dataset.op;
    if (op === 'report') {
      openReports([s], btn.dataset.kind);
      return;
    }
    if (op === 'del') {
      await X.removeSessions([s]);
      await paintSessions();
      flash('削除しました');
      return;
    }
    const def = SA.registry.get(s.protocol);
    if (!def?.exportCols) return;
    const rows = await X.loadRows(s);
    if (!rows.length) {
      flash('データがありません');
      return;
    }
    // AI 向けの文脈（プロンプト・しきい値と分布・列の説明）。小窓からの書き出しと同じ形
    const context = X.buildContext(def, cfg, rows, def.exportCols, s);
    const { text, mime } = X.build(op, rows, def.exportCols, context);
    // 設定画面は拡張のページなので chrome.downloads を直接呼べる
    await chrome.downloads.download({ url: X.dataUrl(text, mime), filename: X.filename(def.id, op, s.start), saveAs: false });
    if (op === 'csv') {
      await chrome.downloads.download({
        url: X.dataUrl(X.promptFile(context), 'text/markdown;charset=utf-8'),
        filename: X.filename(def.id, 'prompt', s.start),
        saveAs: false,
      });
    }
    flash(`${rows.length} 行を書き出しました`);
  }

  /** セッションがその向き（in / out）の記録を含むか。向きを持たないレポート（HLS）は常に true */
  function hasDir(s, dir) {
    return !dir || !s.dirs || s.dirs[dir] === true;
  }

  /*
   * レポートは拡張内のページ（src/report/report.html）として開く。セッション ID だけを URL で渡し、
   * 中身は向こうで storage から読み直す。kind を省くと、選んだセッションのプロトコルごとに
   * そのプロトコルの全種類（記録のある向きだけ）を開く。「分ける」ときはセッションごとにタブを開く。
   */
  function openReports(list, kind = null) {
    if (!list.length) return flash('セッションを選んでください');
    let opened = 0;
    const byProto = new Map();
    for (const s of [...list].sort((a, b) => a.start - b.start)) {
      if (!byProto.has(s.protocol)) byProto.set(s.protocol, []);
      byProto.get(s.protocol).push(s);
    }
    for (const [protocol, group] of byProto) {
      const reports = SA.registry.get(protocol)?.ui?.reports || {};
      for (const [k, r] of Object.entries(reports)) {
        if (kind && k !== kind) continue;
        const usable = group.filter((s) => hasDir(s, r.dir));
        if (!usable.length) continue;
        const groups = cfg.report.mode === 'separate' ? usable.map((s) => [s]) : [usable];
        for (const g of groups) {
          const q = new URLSearchParams({ p: protocol, k, s: g.map((s) => s.id).join(',') });
          chrome.tabs.create({ url: chrome.runtime.getURL('src/report/report.html') + '?' + q });
          opened++;
        }
      }
    }
    if (!opened) flash('レポートを作れる記録がありません');
  }

  function picked() {
    return [...document.querySelectorAll('#sessions tbody [data-pick]:checked')]
      .map((el) => sessions[Number(el.dataset.pick)])
      .filter(Boolean);
  }

  // ------------------------------------------------------------ 起動

  (async () => {
    buildProtocols();
    buildReport();
    cfg = await SA.config.load();
    paint();
    initVersion();

    loadDisplays();
    await refreshLast();
    chrome.system?.display?.onDisplayChanged?.addListener(loadDisplays);
    addEventListener('resize', () => paintLogwin());
    $('lwForget').addEventListener('click', async () => {
      await forgetLast();
      paintLogwin();
    });

    $('toggleEnabled').addEventListener('click', async () => {
      await chrome.storage.local.set({ enabled: !cfg.enabled });
    });

    // アイコン・小窓の × や ⊖ / ⊕ で変わった値も追従させる
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.enabled) cfg.enabled = changes.enabled.newValue === true;
      if (changes.scale) cfg.scale = merge({ scale: changes.scale.newValue }).scale;
      if (changes.enabled || changes.scale) paint();
      if (changes.logwinLast) refreshLast();
    });

    document.addEventListener('change', (e) => {
      // 履歴の選択チェックは設定ではない
      if (e.target.matches('input:not([data-pick]), select')) save();
    });

    await paintSessions();
    document.querySelector('#sessions').addEventListener('click', onSession);
    $('refreshSessions').addEventListener('click', paintSessions);
    $('reportSelected').addEventListener('click', () => openReports(picked()));
    $('pickAll').addEventListener('change', (e) => {
      for (const el of document.querySelectorAll('#sessions tbody [data-pick]')) el.checked = e.target.checked;
    });
    $('deleteSelected').addEventListener('click', async () => {
      const list = picked();
      if (!list.length) return flash('セッションを選んでください');
      await X.removeSessions(list);
      await paintSessions();
      flash(`${list.length} 件を削除しました`);
    });
    $('clearSessions').addEventListener('click', async () => {
      if (!confirm('保存済みの履歴をすべて削除しますか？')) return;
      await X.removeSessions(await X.listSessions());
      await paintSessions();
      flash('すべて削除しました');
    });

    $('reset').addEventListener('click', async () => {
      await chrome.storage.local.remove([...KEYS.filter((k) => k !== 'enabled'), 'logwinLast']);
      hasLast = false;
      cfg = { ...defaults(), enabled: cfg.enabled };
      paint();
      flash('既定値に戻しました');
    });
  })();
})();
