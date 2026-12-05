/*
 * Streaming Analyzer — Service Worker
 *
 * 雛形の段階で持つ役割
 *   1. ツールバーアイコンのクリックで表示ON/OFFを切り替える
 *   2. 自動起動（インストール時・ブラウザ起動時に表示状態を揃える）と ON バッジ
 *   3. 各フレームの bridge.js から届いたメッセージを、描画するフレームへ転送する
 *
 * ダウンロード・レポート・ログウィンドウ・更新確認は #3〜#5 で旧2拡張から移植する。
 * SW は非アクティブ化されるので、状態はすべて chrome.storage に置く。
 */

const CHANNEL = 'streaming-analyzer';
const KEY = '__saChannel';

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg[KEY] !== CHANNEL) return;

  if (msg.type === 'open-options') {
    chrome.runtime.openOptionsPage();
    return;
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

/** ツールバーアイコンに現在の状態を出す */
function paintBadge(enabled) {
  chrome.action.setBadgeText({ text: enabled ? 'ON' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#2e7d32' });
}
chrome.storage.local.get('enabled').then((v) => paintBadge(v.enabled === true));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.enabled) paintBadge(changes.enabled.newValue === true);
});
