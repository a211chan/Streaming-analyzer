/*
 * Streaming Analyzer — ログウィンドウ
 *
 * chrome.windows で開く拡張のページ。ページ内の小窓と違ってディスプレイと位置を指定できるので、
 * 動画とは別のモニターにメトリクスを出しておける。
 *
 * 計測・履歴・エクスポートは対象タブの overlay.js が持ったまま。ここは overlay.js が
 * 描いたタブの見出しと本文の HTML を映すだけで、保存・クリア・タブ切替は
 * tabs.sendMessage（logwin-cmd）で overlay.js に頼む。描画処理を2か所に持たず、履歴も分かれない。
 *
 * どのタブを映すかは Service Worker が決め、storage.session の logwin に置く。
 *   { windowId, tabId, follow }  follow = アクティブなタブを追いかける（ON で開いたとき）
 */
(() => {
  'use strict';

  const SA = globalThis.SA;
  const CHANNEL = 'streaming-analyzer';
  const KEY = '__saChannel';
  const APP = 'Streaming Analyzer';
  const WAITING = '<div class="empty">配信を待っています…</div>';

  let cfg = SA.config.defaults();
  let target = null;
  let host = '';
  let closedTab = false;

  // ------------------------------------------------------------- DOM

  const style = document.createElement('style');
  style.textContent = SA.overlayStyle;
  document.head.appendChild(style);

  const hud = document.createElement('div');
  hud.className = 'hud pip';
  hud.innerHTML = `
    <header>
      <span class="title">${APP}</span>
      <span class="alarm" hidden></span>
      <button data-act="zoom-out" title="縮小">⊖</button>
      <button data-act="zoom-in"  title="拡大">⊕</button>
      <button data-act="export"   title="エクスポート">⤓</button>
      <button data-act="options"  title="設定">⚙</button>
      <button data-act="close"    title="閉じてページ内の小窓に戻す">×</button>
    </header>
    <div class="menu" hidden>
      <button data-act="csv">CSV で保存（表示中のタブ）</button>
      <button data-act="json">JSON で保存（表示中のタブ）</button>
      <button data-act="report">品質レポート（表示中のタブ）</button>
      <button data-act="clear">履歴をクリア</button>
      <div class="menu-note"></div>
    </div>
    <nav class="tabs" hidden></nav>
    <div class="body">${WAITING}</div>`;
  document.body.appendChild(hud);

  const titleEl = hud.querySelector('.title');
  const alarmEl = hud.querySelector('.alarm');
  const menuEl = hud.querySelector('.menu');
  const tabsEl = hud.querySelector('.tabs');
  const bodyEl = hud.querySelector('.body');

  hud.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-act]');
    const act = btn?.dataset.act;
    if (!act) return;
    if (act === 'close') window.close();
    else if (act === 'options') chrome.runtime.openOptionsPage();
    else if (act === 'export') menuEl.hidden = !menuEl.hidden;
    else if (act === 'zoom-in' || act === 'zoom-out') zoom(act === 'zoom-in' ? 1 : -1);
    else if (act === 'csv' || act === 'json' || act === 'clear' || act === 'report') command(act);
    else if (act === 'tab' && btn.dataset.id) command('tab:' + btn.dataset.id);
  });

  function zoom(dir) {
    const { min, max, step } = SA.config.SCALE;
    const next = Math.min(max, Math.max(min, (cfg.scale || 100) + dir * step));
    if (next !== cfg.scale) chrome.storage.local.set({ scale: next });
  }

  function applyScale() {
    const z = (cfg.scale || 100) / 100;
    hud.style.zoom = String(z);
    // ウィンドウいっぱいに広げる高さも zoom で拡大されるので、倍率で割る
    hud.style.minHeight = `${100 / z}vh`;
    bodyEl.style.maxHeight = `calc(${100 / z}vh - 56px)`;
  }

  function paintTitle() {
    const name = host || APP;
    if (closedTab) titleEl.textContent = `${name} · 元のタブが閉じられました`;
    else titleEl.textContent = target?.follow ? `${name} · アクティブなタブ` : name;
    document.title = host ? `${host} — ${APP}` : APP;
  }

  function note(text) {
    if (!text) return;
    const el = menuEl.querySelector('.menu-note');
    el.textContent = text;
    clearTimeout(note.t);
    note.t = setTimeout(() => (el.textContent = ''), 4000);
  }

  // ------------------------------------------------------------- 対象タブ

  async function command(cmd) {
    if (target?.tabId == null || closedTab) {
      note('対象のタブがありません');
      return;
    }
    try {
      const res = await chrome.tabs.sendMessage(target.tabId, { [KEY]: CHANNEL, type: 'logwin-cmd', cmd }, { frameId: 0 });
      note(res?.note);
    } catch (_) {
      note('対象のタブに届きませんでした。ページを再読み込みしてください');
    }
  }

  function setTarget(next) {
    const changed = next?.tabId !== target?.tabId;
    target = next;
    if (!changed) {
      paintTitle();
      return;
    }
    host = '';
    closedTab = false;
    alarmEl.hidden = true;
    tabsEl.hidden = true;
    tabsEl.replaceChildren();
    bodyEl.innerHTML = WAITING;
    paintTitle();
    // このページが開く前に送られた描画結果は届いていないので、出し直してもらう
    if (target?.tabId != null) command('refresh');
  }

  chrome.storage.session.get('logwin').then((v) => setTarget(v.logwin || null));

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'session' && changes.logwin) setTarget(changes.logwin.newValue || null);
    if (area === 'local' && SA.config.KEYS.some((k) => k in changes)) {
      cfg = await SA.config.load();
      applyScale();
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId !== target?.tabId || target.follow) return;
    // 最後の表示は残し、閉じられたことだけ知らせる
    closedTab = true;
    paintTitle();
  });

  // ------------------------------------------------------------- 受信

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg[KEY] !== CHANNEL || msg.type !== 'mirror') return;
    // 映すのは対象タブのトップフレームだけ（子フレームは描画結果を送らない）
    if (sender.tab?.id !== target?.tabId || sender.frameId !== 0) return;
    if (typeof msg.html !== 'string') return;

    host = typeof msg.host === 'string' ? msg.host.slice(0, 200) : '';
    paintTitle();
    const tabsHtml = typeof msg.tabs === 'string' ? msg.tabs : '';
    // 見出しは <nav class="tabs">…</nav> で届くので、中身のボタンだけ移す
    const nav = sanitize(tabsHtml).querySelector('nav.tabs');
    tabsEl.replaceChildren(...(nav ? nav.childNodes : []));
    tabsEl.hidden = !nav;
    bodyEl.replaceChildren(sanitize(msg.html));
    const alarms = Number.isInteger(msg.alarms) ? msg.alarms : 0;
    alarmEl.hidden = !(cfg.alerts && alarms > 0);
    alarmEl.textContent = alarms > 0 ? `⚠ ${alarms}` : '';
  });

  /*
   * overlay.js が esc() 済みで組み立てた HTML だが、ここは拡張のページ（権限を持つ側）なので
   * 念のため実行されうるもの・外へ出ていくものを落とす。MV3 の既定の CSP でインラインスクリプトはもともと動かない。
   */
  const DROP = new Set(['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'STYLE', 'META', 'BASE', 'FORM', 'IMG', 'A', 'IMAGE', 'USE', 'FOREIGNOBJECT']);
  function sanitize(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_ELEMENT);
    const drop = [];
    for (let el = walker.nextNode(); el; el = walker.nextNode()) {
      if (DROP.has(el.tagName.toUpperCase())) {
        drop.push(el);
        continue;
      }
      for (const a of [...el.attributes]) {
        const n = a.name.toLowerCase();
        if (n.startsWith('on') || n === 'href' || n === 'xlink:href' || n === 'src' || n === 'srcset' || n === 'style') el.removeAttribute(a.name);
      }
    }
    for (const el of drop) el.remove();
    return tpl.content;
  }

  // ------------------------------------------------------------- 起動

  SA.config.load().then((c) => {
    cfg = c;
    applyScale();
  });
})();
