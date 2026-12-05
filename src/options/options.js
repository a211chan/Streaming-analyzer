/*
 * Streaming Analyzer — 設定画面（雛形）
 *
 * 旧2拡張の設定画面（バージョン確認・更新、表示項目、しきい値、履歴、レポート、
 * ログウィンドウ）は #4 で移植する。ここでは共通の ON/OFF とプロトコル別の有効化だけを持つ。
 */
(async () => {
  'use strict';
  const SA = globalThis.SA;
  const $ = (id) => document.getElementById(id);

  $('version').textContent = 'v' + chrome.runtime.getManifest().version;

  let cfg = await SA.config.load();

  for (const id of ['enabled', 'autoStart']) {
    const el = $(id);
    el.checked = cfg[id] === true;
    el.addEventListener('change', () => chrome.storage.local.set({ [id]: el.checked }));
  }

  const box = $('collectors');
  for (const def of SA.registry.list()) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = cfg.collectors[def.id]?.enabled !== false;
    input.addEventListener('change', async () => {
      const { collectors = {} } = await chrome.storage.local.get('collectors');
      collectors[def.id] = { ...collectors[def.id], enabled: input.checked };
      await chrome.storage.local.set({ collectors });
    });
    label.append(input, ' ' + def.label);
    box.append(label);
  }

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    cfg = await SA.config.load();
    if (changes.enabled) $('enabled').checked = cfg.enabled === true;
    if (changes.autoStart) $('autoStart').checked = cfg.autoStart === true;
  });
})();
