/*
 * Streaming Analyzer — 表示層（ISOLATED world / 全フレーム / document_idle）
 *
 * Service Worker から届いたメトリクスを Shadow DOM の小窓に描画する。
 * 旧2拡張の overlay.js のうち、プロトコルに依存しない「枠」を移植したもの（#3）。
 *   - 枠（ヘッダー・ドラッグ・折りたたみ・倍率・PiP・全画面対応・描画タイマー）… このファイル
 *   - プロトコルごとの履歴と本文の描画 … collectors/<id>/view.js の createModel()
 *   - 整形・スパークライン・しきい値判定 … core/hud-kit.js
 *
 * タブ（docs/architecture.md §4.3、PR #12 で決定）
 *   検出したプロトコルの数だけタブを出す。1つだけならタブ自体を出さない。
 *   初期タブは最初に検出したもの。後から検出したものは勝手に切り替えず、見出しに点を付ける。
 *   選んでいないタブにしきい値超過（crit）があれば、見出しを警告色にする。
 *
 * 全フレームで動かしているのは、フルスクリーン対策のため。
 *   - 通常時   : トップフレームが全フレームぶんを集約して表示する
 *   - 全画面時 : フルスクリーンになった要素を含むフレームだけが表示する
 *     （position: fixed の要素はトップレイヤーの下に潜るので、フルスクリーン要素の
 *       配下に小窓を appendChild し直す必要がある。相手が iframe だと親からは
 *       重ねられないため、その iframe 自身に描かせる）
 *
 * ログウィンドウ（chrome.windows で開く別窓）がこのタブを映している間は、ページ内の小窓を出さず、
 * 描画結果（タブの見出しと本文の HTML）を runtime.sendMessage でログウィンドウへ流す。
 * ログウィンドウの操作（保存・クリア・タブ切替）は logwin-cmd で受ける。
 */
(() => {
  'use strict';

  const SA = globalThis.SA;
  if (SA.overlay) return;

  const { NAME, KEY } = SA.channel;
  const IS_TOP = window.top === window;
  const RENDER_MS = 500;
  /** 受信が途切れている間の描画間隔。値は動かないので落としてよい */
  const IDLE_MS = 5000;

  let cfg = SA.config.defaults();

  /**
   * プロトコルごとのモデル。挿入順 = 検出順（Map は挿入順を保つ）。
   * @type {Map<string, { model: object, unseen: boolean, alarms: number }>}
   */
  const tabs = new Map();
  /** 利用者がタブを選んだら、以降はそれを優先する（ページ単位。保存しない） */
  let chosenTab = null;

  let collapsed = false;
  /*
   * ドラッグで動かした位置 {left, top}。保存はしない。表示を OFF にしたとき・
   * ページを読み直したときは右上（拡張アイコンの近く）に戻す。
   */
  let pos = null;
  let hud = null;
  let body = null;
  let tabsEl = null;
  let hostEl = null;
  let menuEl = null;
  let ticking = null;
  let tickMs = 0;
  /** Document Picture-in-Picture で開いた別ウィンドウ。null なら通常のページ内表示 */
  let pipWin = null;
  const CAN_PIP = IS_TOP && 'documentPictureInPicture' in window;
  /*
   * ログウィンドウがこのタブを映しているか。true の間はページ内の小窓を出さず、描画結果を
   * runtime.sendMessage でログウィンドウへ流す。Service Worker が全フレームへ知らせるので、
   * 子フレームも全画面時の小窓を出さなくなる。
   */
  let mirrored = false;
  /** 直前に流した描画結果。変化が無ければ送らない */
  let lastMirror = '';

  SA.overlay = Object.freeze({ ready: true });

  // ------------------------------------------------------------- 受信

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg[KEY] !== NAME) return;
    if (msg.type === 'logwin') {
      setMirrored(msg.open === true);
      return;
    }
    if (msg.type === 'logwin-cmd') {
      if (!IS_TOP) return;
      runCommand(msg.cmd).then((text) => sendResponse({ note: text }));
      return true; // 非同期で応答する
    }
    if (msg.type !== 'detected' && msg.type !== 'stats') return;

    const def = SA.registry.get(msg.protocol);
    if (!def || typeof def.createModel !== 'function') return;
    if (cfg.collectors[def.id]?.enabled === false) return;

    const tab = ensureTab(def);
    if (msg.type === 'stats') {
      const frameId = Number.isInteger(msg.frameId) ? msg.frameId : 0;
      const host = typeof msg.host === 'string' && msg.host ? msg.host : 'frame';
      try {
        tab.model.ingest(msg.payload, frameId, host, Date.now());
      } catch (_) {
        /* 1プロトコルの取り込み失敗で小窓全体を止めない */
      }
    }
    tick(RENDER_MS);
  });

  function ensureTab(def) {
    let tab = tabs.get(def.id);
    if (tab) return tab;
    // 履歴の永続化はトップフレームだけ（子フレームのぶんもトップに集約されている）
    const persister = IS_TOP ? SA.export.createPersister(def.id, () => cfg) : null;
    const model = def.createModel({ cfg: () => cfg, isTop: IS_TOP, persist: persister?.push });
    // 2つ目以降は勝手に切り替えず、見出しの点で知らせる
    tab = { model, persister, unseen: tabs.size > 0, alarms: 0 };
    tabs.set(def.id, tab);
    return tab;
  }

  /** いま表示するタブの id */
  function activeId() {
    if (chosenTab && tabs.has(chosenTab)) return chosenTab;
    if (cfg.activeTab !== 'auto' && tabs.has(cfg.activeTab)) return cfg.activeTab;
    return tabs.keys().next().value ?? null;
  }

  // 離脱時に残りを書く。完了を待てないので最善努力
  addEventListener('pagehide', () => {
    for (const { persister } of tabs.values()) persister?.flush();
  });

  // ------------------------------------------------------------- 設定

  SA.config.load().then((c) => {
    cfg = c;
    if (hud) applyState();
    render();
  });

  // ページを読み直したときに、ログウィンドウがこのタブを映しているかを確かめる
  chrome.runtime
    .sendMessage({ [KEY]: NAME, type: 'logwin-get' })
    .then((v) => {
      if (v?.open === true) setMirrored(true);
    })
    .catch(() => {});

  chrome.storage.local.get('collapsed').then((v) => {
    collapsed = v.collapsed === true;
    if (hud) applyState();
  });

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    if (changes.collapsed) collapsed = changes.collapsed.newValue === true;
    // ON/OFF を切り替えたら、動かした位置は捨てて右上から出し直す
    if (changes.enabled) pos = null;
    cfg = await SA.config.load();
    // 対象から外したプロトコルのタブは閉じる
    for (const id of [...tabs.keys()]) if (cfg.collectors[id]?.enabled === false) tabs.delete(id);
    if (hud) applyState();
    render();
  });

  document.addEventListener('fullscreenchange', () => render());

  // ------------------------------------------------------------- 表示判定

  function fullscreenEl() {
    return document.fullscreenElement || null;
  }

  /** どれかのタブに、届いている値か残っている履歴があるか */
  function hasContent() {
    for (const { model } of tabs.values()) if (model.isLive() || model.hasHistory()) return true;
    return false;
  }

  function anyLive() {
    for (const { model } of tabs.values()) if (model.isLive()) return true;
    return false;
  }

  function shouldShow() {
    if (!cfg.enabled) return false;
    // 別ウィンドウに出しているあいだはページの全画面状態に左右されない
    if (pipWin || mirrored) return hasContent();

    const fs = fullscreenEl();
    // <video> や <iframe> は子要素を描画しないので、その上には重ねられない。
    // iframe が全画面なら、その iframe 自身のオーバーレイが担当する。
    // <video> の場合はどのフレームからも重ねられないので、⧉ で別ウィンドウに出してもらう。
    if (fs && (fs.tagName === 'VIDEO' || fs.tagName === 'IFRAME')) return false;
    // 子フレームは全画面のときだけ出る（通常時はトップの小窓と二重になる）
    if (!IS_TOP && !fs) return false;

    // 配信が止まっても、履歴が残っているうちは閉じない。止まった瞬間に消えると
    // 肝心の「落ちたときのログ」を保存できないまま小窓が無くなってしまう。
    return hasContent();
  }

  // ------------------------------------------------------------- DOM 構築

  function build() {
    hostEl = document.createElement('div');
    hostEl.setAttribute('data-streaming-analyzer', '');
    // ページのCSSが html > div などで我々のホストを掴んで transform を掛けると
    // 子の position: fixed が壊れる。インラインの !important で封じる。
    hostEl.style.cssText = 'all: initial !important;';

    // open にしておくと DevTools のコンソールから
    // document.querySelector('[data-streaming-analyzer]').shadowRoot で中身を触れる。
    // closed にしてもページ側はホスト要素ごと消せるので、防御としては大差ない。
    const root = hostEl.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = SA.overlayStyle + SA.registry.list().map((d) => d.style || '').join('\n');

    hud = document.createElement('div');
    hud.className = 'hud';
    hud.innerHTML = `
      <header>
        <span class="title">Streaming Analyzer</span>
        <span class="alarm" hidden></span>
        <button data-act="zoom-out" title="縮小">⊖</button>
        <button data-act="zoom-in"  title="拡大">⊕</button>
        ${IS_TOP ? '<button data-act="pip">⧉</button>' : ''}
        <button data-act="menu"     title="エクスポート・履歴">⋯</button>
        <button data-act="options"  title="設定">⚙</button>
        <button data-act="collapse" title="折りたたみ">–</button>
        <button data-act="close"    title="非表示（ツールバーのアイコンで戻せます）">×</button>
      </header>
      <div class="menu" hidden>
        <button data-act="csv">CSV で保存</button>
        <button data-act="json">JSON で保存</button>
        <button data-act="report">品質レポート</button>
        <button data-act="clear">履歴をクリア</button>
        <div class="menu-note"></div>
      </div>
      <nav class="tabs" hidden></nav>
      <div class="body"></div>`;

    body = hud.querySelector('.body');
    menuEl = hud.querySelector('.menu');
    tabsEl = hud.querySelector('.tabs');

    hud.addEventListener('click', onClick);
    enableDrag(hud.querySelector('header'));
    // 小窓の外をクリックしたらメニューを閉じる
    document.addEventListener('click', (e) => {
      if (!menuEl.hidden && !e.composedPath().includes(hud)) menuEl.hidden = true;
    });

    root.append(style, hud);
    applyState();
  }

  function onClick(e) {
    const el = e.target.closest?.('[data-act]');
    const act = el?.dataset.act;
    if (!act) return;
    if (act === 'tab') {
      chosenTab = el.dataset.id;
      render();
    } else if (act === 'collapse') chrome.storage.local.set({ collapsed: !collapsed });
    else if (act === 'close') chrome.storage.local.set({ enabled: false });
    else if (act === 'options') chrome.runtime.sendMessage({ [KEY]: NAME, type: 'open-options' });
    else if (act === 'menu') menuEl.hidden = !menuEl.hidden;
    else if (act === 'pip') openWindow();
    else if (act === 'zoom-in' || act === 'zoom-out') zoom(act === 'zoom-in' ? 1 : -1);
    else if (act === 'csv' || act === 'json') exportFile(act);
    else if (act === 'report') openReport();
    else if (act === 'clear') {
      for (const { model } of tabs.values()) model.clear();
      note('履歴をクリアしました（保存済みの履歴は設定画面から消せます）');
      render();
    }
  }

  /** ⧉。設定に応じてログウィンドウか PiP を開く */
  function openWindow() {
    if (cfg.logWindow.mode === 'pip') {
      if (CAN_PIP) togglePip();
      else note('このブラウザは Picture-in-Picture の別ウィンドウに対応していません');
      return;
    }
    menuEl.hidden = true;
    chrome.runtime
      .sendMessage({ [KEY]: NAME, type: 'logwin-open' })
      .catch(() => note('別ウィンドウを開けませんでした。拡張を再読み込みしてください'));
  }

  function setMirrored(on) {
    if (mirrored === on) return;
    mirrored = on;
    lastMirror = '';
    // ログウィンドウから戻ったら右上から出し直す
    if (!on) pos = null;
    if (hud) applyState();
    render();
  }

  /** ログウィンドウのボタンから。結果の文言を返してログウィンドウ側に出してもらう */
  async function runCommand(cmd) {
    if (cmd === 'csv' || cmd === 'json') return exportFile(cmd);
    if (cmd === 'report') return openReport();
    if (cmd === 'clear') {
      for (const { model } of tabs.values()) model.clear();
      render();
      return note('履歴をクリアしました（保存済みの履歴は設定画面から消せます）');
    }
    if (typeof cmd === 'string' && cmd.startsWith('tab:') && tabs.has(cmd.slice(4))) {
      chosenTab = cmd.slice(4);
      render();
      return '';
    }
    // ログウィンドウが開いた直後。それまでに送った描画結果は届いていないので出し直す
    if (cmd === 'refresh') {
      lastMirror = '';
      render();
    }
    return '';
  }

  /** 表示倍率を1段階変える。storage に書くので設定画面・他のタブも追従する */
  function zoom(dir) {
    const { min, max, step } = SA.config.SCALE;
    const next = Math.min(max, Math.max(min, (cfg.scale || 100) + dir * step));
    if (next !== cfg.scale) chrome.storage.local.set({ scale: next });
  }

  /**
   * いま開いているタブのプロトコルの履歴を書き出す。CSV の列はプロトコルで違うので、
   * 両方検出しているときはタブを切り替えてそれぞれ保存する。
   *
   * ページの DOM に <a href="blob:..."> を挿してクリックする方法は使わない。
   * blob URL はページの origin で発行されるので、ページ側が MutationObserver で
   * href を拾えば、収集した履歴をそのまま読み取れてしまう。Service Worker の
   * chrome.downloads に投げれば、ページ側からは保存の事実すら見えない。
   */
  function exportFile(kind) {
    const id = activeId();
    const def = id && SA.registry.get(id);
    const rows = def ? tabs.get(id).model.allRows() : [];
    if (!rows.length || !def.exportCols) return Promise.resolve(note('まだ履歴がありません'));

    // AI 向けの文脈（プロンプト・しきい値と分布・列の説明）。JSON には同梱、CSV には別ファイルで添える
    const context = SA.export.buildContext(def, cfg, rows, def.exportCols);
    const { text, mime } = SA.export.build(kind, rows, def.exportCols, context);
    const stamp = Date.now();
    const files = [{ url: SA.export.dataUrl(text, mime), filename: SA.export.filename(id, kind, stamp) }];
    if (kind === 'csv') {
      files.push({
        url: SA.export.dataUrl(SA.export.promptFile(context), 'text/markdown;charset=utf-8'),
        filename: SA.export.filename(id, 'prompt', stamp),
      });
    }
    return Promise.all(files.map((f) => chrome.runtime.sendMessage({ [KEY]: NAME, type: 'download', ...f })))
      .then((res) => {
        const bad = res.find((r) => !r || !r.ok);
        if (bad) return note(`保存できませんでした: ${bad?.error ?? '不明なエラー'}`);
        return note(`${def.label}: ${rows.length} 行を書き出しました` + (kind === 'csv' ? '（AI 用の説明 .prompt.md も保存）' : '（AI 用のプロンプト入り）'));
      })
      .catch(() => note('保存できませんでした。拡張を再読み込みしてください'));
  }

  /*
   * 表示中のタブのプロトコルで品質レポートを開く（#5）。保存設定が OFF でも使えるよう、
   * メモリ上の履歴を Service Worker 経由で storage.session に預け、拡張のページで読む。
   * CSV と同じく、ページの DOM には何も渡さない。WebRTC は記録のある向き（受信 / 送信）ごとに開く。
   */
  function openReport() {
    const id = activeId();
    const def = id && SA.registry.get(id);
    const rows = def ? tabs.get(id).model.allRows() : [];
    if (!rows.length) return Promise.resolve(note('まだ履歴がありません'));
    const kinds = Object.entries(def.ui?.reports || {})
      .filter(([, r]) => !r.dir || rows.some((x) => x.meta.dir === r.dir))
      .map(([k]) => k);
    if (!kinds.length) return Promise.resolve(note('このプロトコルのレポートはありません'));
    return chrome.runtime
      .sendMessage({ [KEY]: NAME, type: 'report', protocol: id, kinds, host: location.host || 'page', rows })
      .then((res) => {
        if (res && res.ok) return note(kinds.length > 1 ? 'レポートを別タブで開きました（受信・送信）' : 'レポートを別タブで開きました');
        return note(`開けませんでした: ${res?.error ?? '不明なエラー'}`);
      })
      .catch(() => note('開けませんでした。拡張を再読み込みしてください'));
  }

  /** メニューの下に結果を出す */
  function note(text) {
    if (menuEl) {
      const el = menuEl.querySelector('.menu-note');
      el.textContent = text;
      clearTimeout(note.t);
      note.t = setTimeout(() => (el.textContent = ''), 4000);
    }
    return text;
  }

  /*
   * Document Picture-in-Picture。<video> 要素そのものが全画面になると、
   * video は子要素を描画しないためページ内のどこにも小窓を重ねられない。
   * 常に最前面に出る別ウィンドウへ小窓ごと移しておけば、全画面の上にも見える。
   * requestWindow() はユーザー操作起点でしか呼べないので、ボタンで開く。
   */
  async function togglePip() {
    if (pipWin) {
      pipWin.close();
      return;
    }
    try {
      const w = await documentPictureInPicture.requestWindow({ width: 340, height: 440 });
      w.document.title = 'Streaming Analyzer';
      w.document.body.style.cssText = 'margin:0;background:#121418;';
      // 閉じられたらページ内の表示に戻す
      w.addEventListener('pagehide', () => {
        pipWin = null;
        hud.classList.remove('pip');
        pos = null;
        applyState();
        render();
      });
      pipWin = w;
      hud.classList.add('pip');
      menuEl.hidden = true;
      render();
    } catch (_) {
      note('別ウィンドウを開けませんでした');
    }
  }

  function applyState() {
    hud.classList.toggle('collapsed', collapsed);
    hud.classList.toggle('spark', !!cfg.sparkline);
    /*
     * CSS の zoom は要素自身の left / top / right にも掛かるので、位置は倍率で割って指定する。
     * ドラッグの座標（clientX）と getBoundingClientRect() は倍率込みの実寸で来る。
     */
    const z = (cfg.scale || 100) / 100;
    hud.style.zoom = String(z);
    const split = hud.querySelector('[data-act="pip"]');
    if (split) {
      split.title =
        cfg.logWindow.mode === 'pip'
          ? '別ウィンドウに出す（常に最前面。動画を直接全画面にするプレーヤーでも見える）'
          : '別ウィンドウに出す（設定画面で指定したディスプレイ・位置に開く）';
    }
    if (collapsed) menuEl.hidden = true;
    // ウィンドウいっぱいに広げる高さも zoom で拡大されるので、倍率で割る
    hud.style.minHeight = pipWin ? `${100 / z}vh` : '';
    body.style.maxHeight = pipWin ? `calc(${100 / z}vh - 56px)` : '';
    if (pipWin) {
      // 別ウィンドウ内ではウィンドウ自体を動かすので、位置指定は使わない
      hud.style.left = hud.style.top = hud.style.right = '';
    } else if (pos) {
      hud.style.left = clamp(pos.left, 0, Math.max(0, innerWidth - 120 * z)) / z + 'px';
      hud.style.top = clamp(pos.top, 0, Math.max(0, innerHeight - 28 * z)) / z + 'px';
      hud.style.right = 'auto';
    } else {
      // 既定は右上。ツールバーの拡張アイコンにいちばん近い場所
      hud.style.left = 'auto';
      hud.style.right = 12 / z + 'px';
      hud.style.top = 12 / z + 'px';
    }
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function enableDrag(handle) {
    let dx = 0;
    let dy = 0;

    handle.addEventListener('pointerdown', (e) => {
      if (e.target.tagName === 'BUTTON' || pipWin) return;
      const r = hud.getBoundingClientRect();
      dx = e.clientX - r.left;
      dy = e.clientY - r.top;
      handle.setPointerCapture(e.pointerId);
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp, { once: true });
      e.preventDefault();
    });

    function onMove(e) {
      pos = { left: e.clientX - dx, top: e.clientY - dy };
      applyState();
    }
    function onUp(e) {
      handle.removeEventListener('pointermove', onMove);
      handle.releasePointerCapture(e.pointerId);
    }
  }

  // ------------------------------------------------------------- 描画

  function render() {
    // 拡張が更新・再読み込みされると、このスクリプトは拡張から切り離される（chrome.runtime.id が消える）。
    // 新しい版はページを再読み込みするまで入らないので、止まった理由を出して描画をやめる
    if (!chrome.runtime?.id) return detached();

    if (!shouldShow()) {
      if (hostEl && hostEl.parentNode) hostEl.remove();
      // 表示は ON のまま何も無いときも、ログウィンドウには「未検出」を出す
      if (mirrored && IS_TOP && cfg.enabled) mirror('', '<div class="empty">配信を検出していません</div>', 0);
      if (!anyLive()) idle();
      return;
    }

    if (!hostEl) build();

    const { tabsHtml, html, alarms } = compose();

    // ログウィンドウに映している間は、ページ内の小窓は外して描画結果だけ流す
    if (mirrored) {
      if (hostEl.parentNode) hostEl.remove();
      if (IS_TOP) mirror(tabsHtml, html, alarms);
      if (!anyLive()) idle();
      return;
    }

    // フルスクリーン要素があればその配下へ移す（トップレイヤーに入れるため）
    const parent = pipWin ? pipWin.document.body : fullscreenEl() || document.documentElement;
    if (hostEl.parentNode !== parent) parent.appendChild(hostEl);

    tabsEl.hidden = !tabsHtml;
    tabsEl.innerHTML = tabsHtml ? tabsHtml.replace(/^<nav class="tabs">|<\/nav>$/g, '') : '';
    body.innerHTML = html;

    const alarm = hud.querySelector('.alarm');
    alarm.hidden = !(cfg.alerts && alarms > 0);
    alarm.textContent = alarms > 0 ? `⚠ ${alarms}` : '';

    // 受信が途切れたら描画を緩める。小窓自体は履歴を保存できるよう残したまま。
    if (!anyLive()) idle();
  }

  /** タブの見出し・本文の HTML と、重大(crit)の合計。ページ内の小窓とログウィンドウで共通 */
  function compose() {
    const current = activeId();
    let alarms = 0;
    for (const [id, tab] of tabs) {
      if (id === current) continue;
      // 選んでいないタブも、警告色を出すために判定だけは回す
      tab.alarms = tab.model.compose().alarms;
      alarms += tab.alarms;
    }
    const active = tabs.get(current);
    const { html, alarms: activeAlarms } = active.model.compose();
    active.alarms = activeAlarms;
    active.unseen = false;
    alarms += activeAlarms;
    return { tabsHtml: tabsHtmlOf(current), html, alarms };
  }

  /** 2つ以上検出しているときだけタブの見出しを出す */
  function tabsHtmlOf(current) {
    if (tabs.size < 2) return '';
    const esc = SA.hud.esc;
    const buttons = [...tabs]
      .map(([id, tab]) => {
        const cls = [
          id === current ? 'active' : '',
          id !== current && tab.unseen ? 'unseen' : '',
          id !== current && cfg.alerts && tab.alarms > 0 ? 'alarm' : '',
        ].filter(Boolean).join(' ');
        const label = SA.registry.get(id)?.label || id;
        return `<button data-act="tab" data-id="${esc(id)}" class="${cls}">${esc(label)}</button>`;
      })
      .join('');
    return `<nav class="tabs">${buttons}</nav>`;
  }

  /*
   * ログウィンドウへ描画結果を流す。ログウィンドウは拡張のページなので runtime.sendMessage が
   * そのまま届き、送り元のタブは sender.tab で分かる。ページ側からは見えない経路。
   * 中身が変わらないあいだは送らない（受信停止後の5秒ごとの再描画など）。
   */
  function mirror(tabsHtml, html, alarms) {
    const key = alarms + '|' + tabsHtml + '|' + html;
    if (key === lastMirror) return;
    lastMirror = key;
    chrome.runtime
      .sendMessage({ [KEY]: NAME, type: 'mirror', tabs: tabsHtml, html, alarms, host: location.host || 'page' })
      .catch(() => {});
  }

  function detached() {
    tick(0);
    if (!hud || !hostEl?.isConnected) return;
    body.innerHTML = '<div class="empty">拡張が更新されました。<br>ページを再読み込みしてください。</div>';
    hud.querySelector('.alarm').hidden = true;
  }

  function tick(ms) {
    if (tickMs === ms) return;
    if (ticking) clearInterval(ticking);
    tickMs = ms;
    ticking = ms ? setInterval(render, ms) : null;
  }

  /*
   * 受信が止まったあとの後始末。履歴が保持期間を過ぎて空になったら、そこで
   * ようやく小窓を閉じてタイマーも止める。保存する時間は十分に残る。
   */
  function idle() {
    let left = false;
    for (const { model } of tabs.values()) {
      model.prune();
      if (model.hasHistory()) left = true;
    }
    tick(left ? IDLE_MS : 0);
  }
})();
