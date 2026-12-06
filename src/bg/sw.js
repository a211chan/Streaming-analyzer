/*
 * Streaming Analyzer — Service Worker
 *
 * 雛形の段階で持つ役割
 *   1. ツールバーアイコンのクリックで表示ON/OFFを切り替える
 *   2. 自動起動（インストール時・ブラウザ起動時に表示状態を揃える）と ON バッジ
 *   3. 各フレームの bridge.js から届いたメッセージを、描画するフレームへ転送する
 *   4. 小窓から頼まれたエクスポートを chrome.downloads で保存する
 *   5. ストア版の更新が届いたことを控え、設定画面の「更新して再起動」に出す
 *
 * レポート・ログウィンドウは #4・#5 で旧2拡張から移植する。
 * SW は非アクティブ化されるので、状態はすべて chrome.storage に置く。
 */

const CHANNEL = 'streaming-analyzer';
const KEY = '__saChannel';

/** 自分で組み立てたファイル名だけを通す（core/export.js の filename()）。ページ由来の文字列をパスに使わない */
const FILENAME = /^[a-z][a-z0-9-]{0,15}-\d{8}-\d{6}\.(csv|json|prompt\.md)$/;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg[KEY] !== CHANNEL) return;

  if (msg.type === 'open-options') {
    chrome.runtime.openOptionsPage();
    return;
  }

  if (msg.type === 'download') {
    save(msg).then(sendResponse);
    return true; // 非同期で応答する
  }

  if (msg.type !== 'detected' && msg.type !== 'stats') return;
  const tabId = sender.tab?.id;
  if (tabId == null) return;

  const payload = { ...msg, frameId: sender.frameId ?? 0 };
  // トップフレームには全フレームぶんを集約して表示する
  send(tabId, payload, 0);
  // 報告元フレーム自身にも返す（iframe 内のプレーヤーが全画面になったとき用）
  if (sender.frameId) send(tabId, payload, sender.frameId);
});

/*
 * ページの DOM に <a href="blob:..."> を挿す方法は使わない。blob URL は
 * ページの origin で発行されるため、ページ側が MutationObserver で href を拾えば
 * 収集した履歴をそのまま読み取れてしまう。data: URL を SW に渡して
 * chrome.downloads に流せば、ページからは一切見えない。
 */
async function save(msg) {
  try {
    if (typeof msg.url !== 'string' || !msg.url.startsWith('data:')) throw new Error('不正なデータです');
    if (typeof msg.filename !== 'string' || !FILENAME.test(msg.filename)) throw new Error('不正なファイル名です');
    await chrome.downloads.download({ url: msg.url, filename: msg.filename, saveAs: false });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function send(tabId, payload, frameId) {
  chrome.tabs.sendMessage(tabId, payload, { frameId }).catch(() => {
    // 該当フレームにオーバーレイが未注入 / 遷移直後などは黙って捨てる
  });
}

chrome.action.onClicked.addListener(async () => {
  const { enabled = false } = await chrome.storage.local.get('enabled');
  await chrome.storage.local.set({ enabled: !enabled });
});

/*
 * 自動起動。インストール直後とブラウザ起動時に、enabled を autoStart に揃える。
 * autoStart が OFF（既定）なら、ユーザーがアイコンか設定画面で ON にするまで小窓は出ない。
 */
async function applyAutoStart() {
  const { autoStart = false } = await chrome.storage.local.get('autoStart');
  await chrome.storage.local.set({ enabled: autoStart === true });
}
chrome.runtime.onInstalled.addListener((d) => {
  // 拡張の更新や Chrome 自体の更新では、いまの表示状態を勝手に変えない
  if (d.reason === 'install') applyAutoStart();
});
chrome.runtime.onStartup.addListener(applyAutoStart);

// ------------------------------------------------------------- 更新

/*
 * ストア版で新しい版が届いたとき。計測中のタブは毎秒メッセージを送ってくるので SW が止まらず、
 * Chrome は更新を当てられないまま待つ。設定画面に「更新して再起動」を出せるよう版を控えておく。
 * 何もしなければ、これまでどおり SW が止まったときかブラウザの次回起動時に当たる。
 */
chrome.runtime.onUpdateAvailable.addListener((d) => {
  chrome.storage.local.set({ updatePending: d.version });
});
// 当たったあと（SW の起動時）は控えを消す。古い版が残っていると設定画面に出続ける
chrome.storage.local.get('updatePending').then(({ updatePending }) => {
  if (updatePending && compareVersion(updatePending, chrome.runtime.getManifest().version) <= 0) {
    chrome.storage.local.remove('updatePending');
  }
});

/** core/config.js の compareVersion と同じ（SW は content script の名前空間を読まない） */
function compareVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** ツールバーアイコンに現在の状態を出す */
function paintBadge(enabled) {
  chrome.action.setBadgeText({ text: enabled ? 'ON' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#2e7d32' });
}
chrome.storage.local.get('enabled').then((v) => paintBadge(v.enabled === true));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.enabled) paintBadge(changes.enabled.newValue === true);
});
