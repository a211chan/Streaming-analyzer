/*
 * Streaming Analyzer — HLS コレクター 収集層（MAIN world / 全フレーム / document_start）
 *
 * 旧 HLS-analyzer v1.0.0 の src/inject/patch.js を移植したもの（#7）。
 * 変更点はメッセージの形（__saChannel / protocol / payload）と、検出の通知（detected）だけ。
 *
 * HLS には WebRTC の getStats() に相当する標準APIが無い。代わりに3つの層から集める。
 *
 *   1. ネットワーク : fetch / XMLHttpRequest をラップし、.m3u8 と セグメントの
 *                     バイト数・完全ダウンロード時間・HTTPステータスを測る
 *   2. プレイリスト : .m3u8 の中身を解析し、ビットレート階段（BANDWIDTH /
 *                     RESOLUTION）と、いまどのバリアントを再生中かを特定する
 *   3. 再生         : <video> 要素から解像度・バッファ長・stall・ドロップフレームを読む
 *
 * いずれもプレーヤー非依存。hls.js / video.js(VHS) / Shaka のどれでも動く。
 * Chrome デスクトップは <video> のネイティブHLS再生に対応しないため、HLS は必ず
 * JSプレーヤーが MSE 経由で再生する。つまり fetch/XHR を押さえれば取りこぼしが無い。
 *
 * 自動判定（docs/architecture.md §4）: フックは常に入れておき、プレイリスト（#EXTM3U）を
 * 解析できた時点で初めて detected を1回送る。それまでは何も送らない。
 */
(() => {
  'use strict';

  /** src/core/channel.js と同じ値。MAIN world では globalThis.SA を共有しない */
  const CHANNEL = 'streaming-analyzer';
  const PROTOCOL = 'hls';
  /** 監視対象が無くなってからポーリングを止めるまでの猶予 */
  const IDLE_STOP_MS = 5000;
  /** スループット算出に使う直近セグメント数 */
  const SEG_WINDOW = 5;

  // ポーリング間隔は設定画面から変えられる。MAIN world からは chrome.storage を
  // 読めないので、ISOLATED world の bridge.js が postMessage で送り込んでくる。
  let intervalMs = 1000;

  // 重畳データの解析（data.js）。受け取ったらページから見えないように消す
  const DATA = window.__SA_HLS_DATA__;
  delete window.__SA_HLS_DATA__;

  // 二重注入ガード（拡張の再読み込み時など）
  if (window.__SA_HLS__) return;
  window.__SA_HLS__ = true;

  /** プレイリストを解析できたら true。以後 detected は送らない */
  let detected = false;

  let timer = null;
  let idleSince = 0;

  // ---------------------------------------------------------------- 収集状態

  /** 直近のセグメント取得。{t, url, kind, bytes, ms, status, dur, cached, repeat} */
  const segments = [];
  /*
   * 一度取得したセグメントURL。VOD を巡回監視する構成では同じURLを何度も踏み、
   * 2回目以降はまず確実にキャッシュから返る。Timing-Allow-Origin が無い配信では
   * Resource Timing でキャッシュを判定できないため、この事実を補助に使う。
   * LIVE ではURLが再出現しないので、この判定は何も変えない。
   */
  const seenSegments = new Set();
  /** 直近のプレイリスト取得。再読込間隔の算出に使う */
  const playlistFetches = [];
  /** マスタープレイリストのバリアント一覧（ビットレート昇順） */
  let variants = [];
  /** メディアプレイリスト url -> {targetDuration, isLive, entries, segDuration, lastAt} */
  const mediaPlaylists = new Map();
  /*
   * プレイリストに載っている全URLの索引。拡張子に頼らずセグメントを判別するための
   * 主たる手がかり。 key -> {kind, dur, plUrl}
   *   key は絶対URL。#EXT-X-BYTERANGE で1ファイルを分割している場合は
   *   "URL|開始-終了" にして、同じURLの別範囲を区別する。
   * byPath はクエリを落としたURLでの副索引。プレーヤーや CDN が後からトークンを
   * 付け足しても引けるようにする。
   */
  let segIndex = new Map();
  let byPath = new Map();
  const MAX_INDEX = 2000;
  /** 現在再生中のバリアント index。判別できなければ null */
  let currentVariant = null;
  let variantSwitches = 0;
  let httpErrors = 0;
  /** 最後に観測したセグメントの尺（EXTINF 由来、秒） */
  let lastSegDuration = null;
  /** 取得したセグメントの通し番号。毎秒の行に同じセグメントの値が載るので、行の重複を見分けるため */
  let segSeq = 0;
  /*
   * LL-HLS の #EXT-X-PRELOAD-HINT に載ったことのある URL（#11）。プレーヤーはヒントの部分セグメントを
   * サーバーで作られる前から要求し、サーバーは出来上がるまで応答を保留する（ブロッキング）。
   * その待ち時間はダウンロード時間ではないので、この集合に入っている取得はヘッダ到着からの時間で測る。
   */
  const hintUrls = new Set();

  /*
   * 重畳データ（SCTE-35 / ID3 など）の累計。
   * 同じ信号は、ビットレートの違うバリアント・送り直し・プレイリストの再読込で何度も現れるので、
   * 指紋（events[].key）で重複を除いて数える。
   */
  const data = {
    /** 中身を読めたセグメント数 / 読めなかったセグメント数（暗号化など） */
    checked: 0,
    unreadable: 0,
    kinds: new Set(),
    scte: { seg: newScte(), pl: newScte() },
    scteLast: null,
    id3: 0,
    id3Last: null,
    /** CRC の不一致・途中で切れたデータの数 */
    errors: 0,
  };
  const seenData = new Set();
  const MAX_SEEN_DATA = 5000;
  /** 読み取りの対象にするセグメントの上限。これより大きいものは中身を見ない */
  const MAX_DATA_BYTES = 32 * 1024 * 1024;

  function newScte() {
    return { count: 0, out: 0, in: 0 };
  }

  /** 初めて見る指紋なら true */
  function firstSeen(key) {
    if (seenData.has(key)) return false;
    seenData.add(key);
    if (seenData.size > MAX_SEEN_DATA) seenData.delete(seenData.values().next().value);
    return true;
  }

  /** セグメントの中身から重畳データを数える。プレーヤーがバッファを手放す前に同期で読み切る */
  function inspectSegment(bytes) {
    try {
      const r = DATA?.parseSegment(bytes);
      if (!r) {
        data.unreadable++;
        return;
      }
      data.checked++;
      for (const k of r.kinds) data.kinds.add(k);
      for (const e of r.errors) if (firstSeen('err|' + e.key)) data.errors++;
      for (const e of r.events) {
        if (!firstSeen('seg|' + e.key)) continue;
        if (e.kind === 'id3') {
          data.id3++;
          data.id3Last = e.label;
        } else countScte(data.scte.seg, e.dirs, e.label);
      }
    } catch (_) {
      /* 解析に失敗してもページの再生には影響させない */
    }
  }

  function countScte(to, dirs, label) {
    to.count++;
    for (const d of dirs) to[d]++;
    data.scteLast = label;
  }

  /** プレイリストの #EXT-X-DATERANGE。SCTE35-OUT / IN / CMD を信号として数える */
  function inspectDateRange(attrs) {
    data.kinds.add('daterange');
    for (const [name, dir] of [['SCTE35-OUT', 'out'], ['SCTE35-IN', 'in'], ['SCTE35-CMD', null]]) {
      if (!attrs[name]) continue;
      data.kinds.add('scte35');
      const c = readCue(attrs[name]);
      if (!firstSeen(`pl|${attrs.ID}|${name}`)) continue;
      const dirs = dir ? [dir] : c?.dirs ?? [];
      countScte(data.scte.pl, dirs, c?.label ?? `${dir ? dir.toUpperCase() : 'CMD'}（DATERANGE）`);
    }
  }

  /** プレイリストに文字で載った splice_info_section を検査する。壊れていれば数えて null */
  function readCue(text) {
    const bytes = DATA?.decodeCue(text);
    const c = bytes ? DATA.parseScte35(bytes) : null;
    if (c?.ok) return c;
    if (firstSeen('err|pl|' + text)) data.errors++;
    return null;
  }

  /** 集計して小窓へ送る形 */
  function dataRow() {
    return {
      checked: data.checked,
      unreadable: data.unreadable,
      kinds: [...data.kinds],
      scteSeg: data.scte.seg.count,
      sctePl: data.scte.pl.count,
      // OUT / IN は、セグメントから取れていればそちらを、無ければプレイリストの数を使う
      scteOut: (data.scte.seg.count ? data.scte.seg : data.scte.pl).out,
      scteIn: (data.scte.seg.count ? data.scte.seg : data.scte.pl).in,
      scteLast: data.scteLast,
      id3: data.id3,
      id3Last: data.id3Last,
      errors: data.errors,
    };
  }

  // ------------------------------------------------------------ URL の分類

  const SEGMENT_EXT = /\.(ts|m4s|mp4|m4v|m4a|aac|mp3|cmfv|cmfa|cmft)$/;
  const PLAYLIST_TYPE = /^(application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/(x-)?mpegurl)\b/i;
  const SEGMENT_TYPE = /^(video\/(mp2t|mp4|iso\.segment)|audio\/(mp4|aac|mpeg))\b/i;

  /**
   * 取得を始める前の判別。返り値は 'playlist' / 'segment' / 'init' / null。
   *   1. プレイリストに載っているURLか（拡張子に依存しない）
   *   2. URL の拡張子
   * どちらでも決まらなければ null を返し、レスポンスヘッダ到着時に
   * classifyByType() でもう一度だけ判定する。
   */
  function classify(rawUrl, range) {
    const e = lookup(rawUrl, range);
    if (e) return e.kind;
    try {
      const path = new URL(rawUrl, location.href).pathname.toLowerCase();
      if (path.endsWith('.m3u8')) return 'playlist';
      if (SEGMENT_EXT.test(path)) return 'segment';
    } catch (_) {
      /* 壊れたURLは無視 */
    }
    return null;
  }

  /**
   * Content-Type による判別。application/octet-stream を返す CDN は多いので、
   * それだけではセグメントとみなさない（索引での照合に任せる）。
   */
  function classifyByType(type) {
    if (!type) return null;
    if (PLAYLIST_TYPE.test(type)) return 'playlist';
    if (SEGMENT_TYPE.test(type)) return 'segment';
    return null;
  }

  /** 索引を引く。範囲付き → URL 完全一致 → クエリを落としたURL の順 */
  function lookup(rawUrl, range) {
    if (!segIndex.size) return null;
    const abs = absolute(rawUrl);
    if (range) {
      const hit = segIndex.get(abs + '|' + range);
      if (hit) return hit;
    }
    return segIndex.get(abs) || byPath.get(stripQuery(abs)) || null;
  }

  /*
   * LL-HLS のブロッキング再読込は「index.m3u8?_HLS_msn=12&_HLS_part=3」のように毎回クエリが変わる（#11）。
   * そのまま鍵にするとプレイリストが要求のたびに別物になり、バリアントの照合も再読込間隔も壊れるので、
   * 配信制御用の引数（_HLS_msn / _HLS_part / _HLS_skip）を落とした URL をプレイリストの鍵にする。
   */
  function playlistKey(url) {
    try {
      const u = new URL(url, location.href);
      if (!/[?&]_HLS_(msn|part|skip)=/.test(u.search)) return u.href;
      // 他の引数の書き方（%エンコードなど）を変えないよう、文字列のまま取り除く
      const q = u.search.slice(1).split('&').filter((kv) => !/^_HLS_(msn|part|skip)=/.test(kv));
      u.search = q.length ? '?' + q.join('&') : '';
      return u.href;
    } catch (_) {
      return url;
    }
  }

  function stripQuery(url) {
    const i = url.search(/[?#]/);
    return i < 0 ? url : url.slice(0, i);
  }

  /** "bytes=100-199" → "100-199"。開始のみ（"100-"）は照合できないので捨てる */
  function parseRange(v) {
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(v || '').trim());
    return m ? `${m[1]}-${m[2]}` : null;
  }

  /** fetch の引数から Range ヘッダを取り出す */
  function rangeOf(input, init) {
    try {
      const h = init?.headers ?? (input instanceof Request ? input.headers : null);
      if (!h) return null;
      if (h instanceof Headers) return parseRange(h.get('range'));
      if (Array.isArray(h)) return parseRange(h.find(([k]) => /^range$/i.test(k))?.[1]);
      for (const k of Object.keys(h)) if (/^range$/i.test(k)) return parseRange(h[k]);
    } catch (_) {}
    return null;
  }

  function absolute(url) {
    try {
      return new URL(url, location.href).href;
    } catch (_) {
      return url;
    }
  }

  // ------------------------------------------------------- 記録（共通の入口）

  function recordSegment(url, bytes, ms, status, t0, range, kind, headMs = null) {
    if (status >= 400 || status === 0) httpErrors++;
    const abs = absolute(url);
    const entry = lookup(abs, range);
    /*
     * ヒント（PRELOAD-HINT）で先に要求した部分セグメントは、サーバーが作り終えるまで応答を保留する。
     * 要求からの時間には待ち時間が入り、余裕度が実態より小さく出るので、ヘッダ到着からの時間に切り替える。
     */
    const hinted = hintUrls.has(abs) || entry?.kind === 'hint';
    const waitMs = hinted && headMs != null && headMs >= 0 && headMs <= ms ? headMs : 0;
    /*
     * cached は undefined（未判定）で積む。Resource Timing のエントリは本文を
     * 読み終えた直後にはまだ登録されていないことがあり、この場で引くと取り逃す。
     * 集計時に解決し、それでも分からなければ諦めて null（不明）にする。
     */
    // バイトレンジ配信では同じURLの別範囲を順に取るので、範囲込みで「2回目か」を見る。
    // URLだけで見ると2本目以降が全部「再取得」扱いになり、計測から外れてしまう。
    const seenKey = range ? abs + '|' + range : abs;
    const repeat = seenSegments.has(seenKey);
    seenSegments.add(seenKey);
    if (seenSegments.size > 500) seenSegments.delete(seenSegments.values().next().value);
    segments.push({
      seq: ++segSeq,
      t: Date.now(),
      url: abs,
      // init（#EXT-X-MAP）は尺を持たない。計測に混ぜると余裕度が桁で狂う
      // LL-HLS の部分セグメントは 'part'。ヒントの段階で引いたものも、中身は部分セグメント
      kind: entry?.kind === 'hint' ? 'part' : entry?.kind ?? (kind === 'init' ? 'init' : 'segment'),
      bytes,
      ms: ms - waitMs,
      waitMs,
      hinted,
      status,
      t0,
      dur: entry?.dur ?? null,
      cached: undefined,
      repeat,
    });
    if (segments.length > 60) segments.shift();
    detectVariant(entry);
    start();
  }

  /*
   * キャッシュから返ったか。VOD を巡回監視する構成では同じセグメントを繰り返し
   * 取得するため、キャッシュヒットを実測に混ぜると DL速度も余裕度も桁が狂う。
   *
   * transferSize が 0 でも「キャッシュ」とは限らない。Timing-Allow-Origin の無い
   * クロスオリジンでは全サイズが 0 に潰れるため、本文サイズが取れている場合だけを
   * キャッシュと判定する。判別できないときは null（不明）を返し、除外はしない。
   */
  function fromCache(url, t0) {
    try {
      // 同じURLを何度も取りに行くので、この取得より後に始まったエントリに絞る。
      // 絞らないと最初のネットワーク取得のエントリを読み続け、キャッシュを
      // 取り逃した上に「キャッシュではない」と誤って断定してしまう。
      // エントリは時系列順に並ぶ。この取得に対応するのは t0 以降の「最初」の1本。
      // 最後の1本を取ると、後続の取得の結果を今回の判定に使ってしまう。
      const e = performance.getEntriesByName(url, 'resource').find((x) => x.startTime >= t0 - 1);
      if (!e) return null; // まだ登録されていない / バッファが満杯
      if (e.encodedBodySize === 0) return null; // TAO 無しでサイズが非公開
      return e.transferSize === 0;
    } catch (_) {
      return null;
    }
  }

  /** 未判定のセグメントを解決する。一定時間で諦めて「不明」に固定する */
  function resolveCache(now) {
    for (const s of segments) {
      if (s.cached !== undefined) continue;
      const v = fromCache(s.url, s.t0);
      if (v !== null) s.cached = v;
      else if (now - s.t > 5000) s.cached = null;
    }
  }

  function recordPlaylist(url, ms, status, text) {
    if (status >= 400 || status === 0) httpErrors++;
    playlistFetches.push({ t: Date.now(), url: playlistKey(absolute(url)) });
    if (playlistFetches.length > 40) playlistFetches.shift();
    if (text) parsePlaylist(absolute(url), text);
    start();
  }

  // ------------------------------------------------------- プレイリスト解析

  function parsePlaylist(url, text) {
    if (!text.includes('#EXTM3U')) return;
    if (!detected) {
      detected = true;
      send('detected', null);
    }
    if (text.includes('#EXT-X-STREAM-INF')) parseMaster(url, text);
    else parseMedia(url, text, playlistKey(url));
  }

  /** マスタープレイリスト → ビットレート階段 */
  function parseMaster(url, text) {
    const lines = text.split(/\r?\n/);
    const found = [];

    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const attrs = parseAttrs(lines[i].slice(lines[i].indexOf(':') + 1));

      // 属性行の次に来る非コメント行が、そのバリアントのプレイリストURL
      let uri = null;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j].trim();
        if (!l) continue;
        if (l.startsWith('#')) break;
        uri = l;
        break;
      }
      if (!uri) continue;

      found.push({
        bandwidth: num(attrs.BANDWIDTH),
        avgBandwidth: num(attrs['AVERAGE-BANDWIDTH']),
        resolution: attrs.RESOLUTION || null,
        codecs: attrs.CODECS || null,
        frameRate: num(attrs['FRAME-RATE']),
        plUrl: playlistKey(absolute(new URL(uri, url).href)),
      });
    }

    if (found.length) {
      found.sort((a, b) => (a.bandwidth ?? 0) - (b.bandwidth ?? 0));
      variants = found;
    }
  }

  /**
   * メディアプレイリスト → セグメント一覧・尺・LIVE/VOD。
   * url は相対 URI の基準（実際に取得した URL）、key は保存の鍵（配信制御の引数を落としたもの）。
   */
  function parseMedia(url, text, key = url) {
    const lines = text.split(/\r?\n/);
    /*
     * key → {kind, dur}。#EXTINF は直後の URI 行に係るので、その対応をそのまま
     * 記録する（尺が不揃いな配信でも、測ったセグメントと尺の出どころを一致させる）。
     * #EXT-X-MAP は init として登録する。拡張子（.mp4）だけで判別すると尺の無い
     * セグメントとして扱われ、余裕度がプレイリストの代表尺で割られて狂う。
     */
    /*
     * 差分更新（_HLS_skip=YES → #EXT-X-SKIP）では古いセグメントが省かれて届く。
     * 前回の一覧に重ねないと、まだ取得中のセグメントが索引から消えてしまう。
     */
    const prev = mediaPlaylists.get(key);
    const entries = text.includes('#EXT-X-SKIP') && prev ? new Map(prev.entries) : new Map();
    let targetDuration = null;
    /** LL-HLS（#11）。#EXT-X-PART-INF の PART-TARGET と、#EXT-X-SERVER-CONTROL の目標遅延 */
    let partTarget = null;
    let partHoldBack = null;
    let holdBack = null;
    let canBlockReload = false;
    /** 直前の #EXTINF。URI 行に係ったら消費する */
    let pending = null;
    /** 直前の #EXT-X-BYTERANGE。"長さ@開始" の開始は省略されうる */
    let pendingRange = null;
    /** 開始が省略されたときに使う、URLごとの直前の終端 */
    const nextOffset = new Map();
    /*
     * いま読んでいるセグメントの番号。#EXT-X-CUE-OUT / IN には識別子が無いので、
     * どのセグメントの前に付いたかで重複（再読込・別のバリアント）を見分ける
     */
    let msn = 0;
    /*
     * 同じ切替を #EXT-X-DATERANGE と #EXT-X-CUE-OUT / IN の両方で書く配信がある（Unified Streaming など）。
     * 同じセグメント・同じ向きなら1件とみなすため、CUE はセグメントの行まで数えるのを待つ
     */
    let rangeDirs = new Set();
    let cues = [];
    const flushCues = () => {
      for (const c of cues) {
        if (!rangeDirs.has(c.dir) && firstSeen(`pl|cue|${c.dir}|${msn}`)) countScte(data.scte.pl, [c.dir], c.label);
      }
      rangeDirs = new Set();
      cues = [];
    };
    /** 消費した最後の尺。プレイリスト単位の代表値・フォールバックとして残す */
    let lastDur = null;

    const keyOf = (abs, len, off) => {
      if (len == null) return abs;
      const start = off ?? nextOffset.get(abs) ?? 0;
      nextOffset.set(abs, start + len);
      return `${abs}|${start}-${start + len - 1}`;
    };

    for (const raw of lines) {
      const l = raw.trim();
      if (l.startsWith('#EXT-X-TARGETDURATION')) {
        targetDuration = num(l.split(':')[1]);
      } else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
        msn = num(l.split(':')[1]) ?? 0;
      } else if (l.startsWith('#EXT-X-SKIP')) {
        msn += num(parseAttrs(l.slice(l.indexOf(':') + 1))['SKIPPED-SEGMENTS']) ?? 0;
      } else if (l.startsWith('#EXT-X-DATERANGE')) {
        const attrs = parseAttrs(l.slice(l.indexOf(':') + 1));
        if (attrs['SCTE35-OUT']) rangeDirs.add('out');
        if (attrs['SCTE35-IN']) rangeDirs.add('in');
        inspectDateRange(attrs);
      } else if (/^#EXT-X-CUE-(OUT|IN)(:|$)/.test(l)) {
        // 標準外だが広く使われるタグ。継続を示す CUE-OUT-CONT は数えない
        const dir = l.startsWith('#EXT-X-CUE-OUT') ? 'out' : 'in';
        data.kinds.add('scte35');
        const dur = /^#EXT-X-CUE-OUT:(?:DURATION=)?([\d.]+)/.exec(l)?.[1];
        cues.push({ dir, label: `${dir.toUpperCase()}（CUE-${dir.toUpperCase()}）${dur ? ` ${Number(dur).toFixed(1)}s` : ''}` });
      } else if (l.startsWith('#EXT-OATCLS-SCTE35:')) {
        // CUE-OUT に添えられる本体。数は CUE-OUT 側で数えるので、ここでは壊れていないかだけを見る
        data.kinds.add('scte35');
        readCue(l.slice(l.indexOf(':') + 1));
      } else if (l.startsWith('#EXTINF')) {
        pending = num(l.slice(l.indexOf(':') + 1).split(',')[0]);
      } else if (l.startsWith('#EXT-X-PART-INF')) {
        partTarget = num(parseAttrs(l.slice(l.indexOf(':') + 1))['PART-TARGET']);
      } else if (l.startsWith('#EXT-X-SERVER-CONTROL')) {
        const a = parseAttrs(l.slice(l.indexOf(':') + 1));
        partHoldBack = num(a['PART-HOLD-BACK']);
        holdBack = num(a['HOLD-BACK']);
        canBlockReload = a['CAN-BLOCK-RELOAD'] === 'YES';
      } else if (l.startsWith('#EXT-X-PART:')) {
        // 部分セグメント。尺は親セグメントの #EXTINF ではなく、自身の DURATION を使う
        const a = parseAttrs(l.slice(l.indexOf(':') + 1));
        if (a.URI) {
          try {
            const abs = new URL(a.URI, url).href;
            const br = a.BYTERANGE ? byteRange(a.BYTERANGE) : null;
            entries.set(keyOf(abs, br?.len, br?.off), { kind: 'part', dur: num(a.DURATION) });
          } catch (_) {}
        }
      } else if (l.startsWith('#EXT-X-PRELOAD-HINT')) {
        // まだ出来ていない次の部分セグメント。投機的な取得なので、記録時に待ち時間を除く
        const a = parseAttrs(l.slice(l.indexOf(':') + 1));
        if (a.URI && a.TYPE === 'PART') {
          try {
            const abs = new URL(a.URI, url).href;
            hintUrls.add(abs);
            if (hintUrls.size > 200) hintUrls.delete(hintUrls.values().next().value);
            if (!entries.has(abs)) entries.set(abs, { kind: 'hint', dur: partTarget });
          } catch (_) {}
        }
      } else if (l.startsWith('#EXT-X-BYTERANGE')) {
        pendingRange = byteRange(l.slice(l.indexOf(':') + 1));
      } else if (l.startsWith('#EXT-X-MAP')) {
        const attrs = parseAttrs(l.slice(l.indexOf(':') + 1));
        if (attrs.URI) {
          try {
            const abs = new URL(attrs.URI, url).href;
            const br = attrs.BYTERANGE ? byteRange(attrs.BYTERANGE) : null;
            entries.set(keyOf(abs, br?.len, br?.off ?? 0), { kind: 'init', dur: null });
          } catch (_) {}
        }
      } else if (l && !l.startsWith('#')) {
        try {
          const abs = new URL(l, url).href;
          entries.set(keyOf(abs, pendingRange?.len, pendingRange?.off), { kind: 'segment', dur: pending });
        } catch (_) {}
        flushCues();
        msn++;
        if (pending != null) lastDur = pending;
        // #EXTINF を伴わない URI 行が続いても直前の尺を使い回さない
        pending = null;
        pendingRange = null;
      }
    }
    flushCues();

    // 差分更新を重ねたときは、古いものから捨てて大きさを保つ
    while (entries.size > MAX_INDEX) entries.delete(entries.keys().next().value);
    mediaPlaylists.set(key, {
      targetDuration,
      partTarget,
      partHoldBack,
      holdBack,
      canBlockReload,
      // #EXT-X-ENDLIST があれば VOD、無ければ LIVE
      isLive: !text.includes('#EXT-X-ENDLIST'),
      entries,
      segDuration: lastDur,
      lastAt: Date.now(),
    });
    if (lastDur != null) lastSegDuration = lastDur;
    rebuildIndex();
  }

  /** "長さ@開始" / "長さ" */
  function byteRange(v) {
    const [len, off] = String(v).split('@').map(num);
    return len != null ? { len, off: off ?? null } : null;
  }

  /*
   * 索引の作り直し。LIVE ではプレイリストを読み直すたびに古いURLが流れていくので、
   * 差分を管理するより「いま持っているプレイリストの中身」から毎回作るほうが単純で
   * 古いURLも自然に消える。プレイリストは高々バリアント数ぶんなので軽い。
   * 新しく読んだプレイリストから詰め、上限で打ち切る。
   */
  function rebuildIndex() {
    const idx = new Map();
    const paths = new Map();
    const pls = [...mediaPlaylists.entries()].sort((a, b) => b[1].lastAt - a[1].lastAt);
    outer: for (const [plUrl, pl] of pls) {
      for (const [key, e] of pl.entries) {
        if (idx.size >= MAX_INDEX) break outer;
        const hit = { kind: e.kind, dur: e.dur, plUrl };
        idx.set(key, hit);
        const bare = key.split('|')[0];
        // クエリ違いの副索引は範囲の無いURLだけ。範囲付きは範囲で引き分ける必要がある
        if (bare === key) paths.set(stripQuery(bare), hit);
      }
    }
    segIndex = idx;
    byPath = paths;
  }

  /**
   * いま取得したセグメントがどのバリアントのものかを、プレイリスト索引の照合で
   * 特定する。プレーヤーのAPIに一切依存しない。
   */
  function detectVariant(entry) {
    if (!variants.length || !entry || entry.kind === 'init') return;
    const idx = variants.findIndex((v) => v.plUrl === entry.plUrl);
    if (idx < 0) return;
    if (currentVariant != null && currentVariant !== idx) variantSwitches++;
    currentVariant = idx;
  }

  function parseAttrs(s) {
    const out = {};
    // 値はクォート付き / 無しの両方がありうる
    const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
    let m;
    while ((m = re.exec(s))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
    return out;
  }

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  // ------------------------------------------------------------- fetch 差替

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : input?.url ?? String(input);
      const range = rangeOf(input, init);
      const kind = classify(url, range);
      const t0 = performance.now();

      if (!kind) {
        /*
         * URL では決まらなかった。拡張子の無い署名付きURLなどがここに来る。
         * 本文は読まず、ヘッダが届いた時点の Content-Type だけで判定し、
         * 当たったものだけ計測する。HLS と無関係な取得のコストはヘッダを1回見るだけ。
         */
        return nativeFetch.apply(this, arguments).then((res) => {
          try {
            const k = classifyByType(res.headers.get('content-type'));
            if (k) measureBody(res.clone(), k, url, t0, res.status, range, performance.now() - t0);
          } catch (_) {}
          return res;
        });
      }

      return nativeFetch.apply(this, arguments).then(
        (res) => {
          // fetch の Promise はヘッダ到着で解決する。本文を読み切った時刻まで
          // 測らないと「ダウンロード時間」にならないので、clone を消化して計る。
          measureBody(res.clone(), kind, url, t0, res.status, range, performance.now() - t0);
          return res;
        },
        (err) => {
          if (kind !== 'playlist') recordSegment(url, 0, performance.now() - t0, 0, t0, range, kind);
          else recordPlaylist(url, performance.now() - t0, 0, '');
          throw err;
        }
      );
    };
  }

  /** headMs は要求からヘッダ到着までの時間（LL-HLS のヒントの待ち時間を除くため） */
  async function measureBody(res, kind, url, t0, status, range, headMs) {
    try {
      if (kind === 'playlist') {
        const text = await res.text();
        recordPlaylist(url, performance.now() - t0, status, text);
        return;
      }
      // バイト数を数えながら、重畳データを読むあいだだけ中身を持つ。
      // 巨大なセグメントは途中で諦め、メモリを抱え込まない。
      let bytes = 0;
      // HLS と分かる前（mp4 を直接再生するページなど）は中身を持たない
      const inspect = detected && kind !== 'init' && status < 400;
      let chunks = inspect ? [] : null;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_DATA_BYTES) chunks = null;
          chunks?.push(value);
        }
      } else {
        const buf = await res.arrayBuffer();
        bytes = buf.byteLength;
        if (bytes <= MAX_DATA_BYTES) chunks?.push(new Uint8Array(buf));
        else chunks = null;
      }
      if (inspect && bytes) {
        if (chunks) inspectSegment(joinChunks(chunks, bytes));
        else data.unreadable++;
      }
      recordSegment(url, bytes, performance.now() - t0, status, t0, range, kind, headMs);
    } catch (_) {
      /* 測定に失敗してもページの再生には影響させない */
    }
  }

  function joinChunks(chunks, bytes) {
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(bytes);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }

  // --------------------------------------------------------------- XHR 差替

  // hls.js は既定で XHR を使う。fetch だけでは取りこぼす。
  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;
  const xhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__saHlsUrl = url;
    this.__saHlsRange = null;
    this.__saHlsInspect = false;
    /*
     * 受信完了の通知を、ページのハンドラーより先に受けるため open の時点で登録する。
     * hls.js は受け取った ArrayBuffer を Worker へ移譲（transfer）するので、loadend まで待つと空になっている。
     */
    if (!this.__saHlsHooked) {
      this.__saHlsHooked = true;
      this.addEventListener('readystatechange', inspectXhr);
    }
    return xhrOpen.apply(this, arguments);
  };

  // バイトレンジ配信の判別に Range が要る
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (/^range$/i.test(name)) this.__saHlsRange = parseRange(value);
    return xhrSetHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const url = this.__saHlsUrl;
    if (url) {
      const range = this.__saHlsRange;
      const kind = classify(url, range);
      const t0 = performance.now();
      if (kind) {
        watchXhr(this, kind, url, range, t0);
      } else {
        // URL で決まらなければ、ヘッダ到着時（readyState 2）に Content-Type で一度だけ判定する
        const onState = () => {
          if (this.readyState < 2) return;
          this.removeEventListener('readystatechange', onState);
          let k = null;
          try {
            k = classifyByType(this.getResponseHeader('content-type'));
          } catch (_) {}
          if (k) watchXhr(this, k, url, range, t0);
        };
        this.addEventListener('readystatechange', onState);
      }
    }
    return xhrSend.apply(this, arguments);
  };

  function inspectXhr() {
    if (this.readyState !== 4 || !this.__saHlsInspect) return;
    this.__saHlsInspect = false;
    if (!detected) return;
    try {
      if (this.status < 200 || this.status >= 400 || this.responseType !== 'arraybuffer') return;
      const buf = this.response;
      if (buf?.byteLength > 0 && buf.byteLength <= MAX_DATA_BYTES) inspectSegment(new Uint8Array(buf));
      else data.unreadable++;
    } catch (_) {}
  }

  function watchXhr(xhr, kind, url, range, t0) {
    if (kind === 'segment' || kind === 'part' || kind === 'hint') xhr.__saHlsInspect = true;
    // ヘッダ到着の時刻（LL-HLS のヒントの待ち時間を除くため）。Content-Type で判定した経路ではすでに届いている
    let headMs = xhr.readyState >= 2 ? performance.now() - t0 : null;
    const onHead = () => {
      if (xhr.readyState < 2 || headMs != null) return;
      headMs = performance.now() - t0;
      xhr.removeEventListener('readystatechange', onHead);
    };
    if (headMs == null) xhr.addEventListener('readystatechange', onHead);
    // loadend は本文を受け切ってから発火するので、そのままDL時間になる
    xhr.addEventListener('loadend', (e) => {
      const ms = performance.now() - t0;
      if (kind === 'playlist') {
        let text = '';
        try {
          if (xhr.responseType === '' || xhr.responseType === 'text') text = xhr.responseText;
        } catch (_) {}
        recordPlaylist(url, ms, xhr.status, text);
      } else {
        recordSegment(url, e.loaded || byteLengthOf(xhr), ms, xhr.status, t0, range, kind, headMs);
      }
    });
  }

  function byteLengthOf(xhr) {
    try {
      const r = xhr.response;
      if (r instanceof ArrayBuffer) return r.byteLength;
      if (r && typeof r.size === 'number') return r.size;
      if (typeof r === 'string') return r.length;
    } catch (_) {}
    return 0;
  }

  // ------------------------------------------------------------ <video> 追跡

  /** video要素ごとの累積状態。要素が消えたらGCされるよう WeakMap で持つ */
  const videoState = new WeakMap();
  let videoSeq = 0;

  function trackedVideos() {
    const out = [];
    for (const v of document.querySelectorAll('video')) {
      let st = videoState.get(v);
      if (!st) {
        st = {
          id: 'v' + ++videoSeq,
          stalls: 0, stallMs: 0, stallAt: 0, prev: null, prevStalls: 0,
          // レンダリング停止（フリーズ）。stall とは別物なので分けて数える
          freezes: 0, freezeSec: 0, frozen: false, prevFreezes: 0,
        };
        videoState.set(v, st);
        attach(v, st);
      }
      out.push([v, st]);
    }
    return out;
  }

  function attach(v, st) {
    // stall（リバッファ）は HLS におけるフリーズ相当。waiting→playing の間隔を測る。
    v.addEventListener('waiting', () => {
      if (st.stallAt) return;
      st.stallAt = performance.now();
      st.stalls++;
    });
    const end = () => {
      if (!st.stallAt) return;
      st.stallMs += performance.now() - st.stallAt;
      st.stallAt = 0;
    };
    v.addEventListener('playing', end);
    v.addEventListener('pause', end);
  }

  function bufferAhead(v) {
    const b = v.buffered;
    for (let i = 0; i < b.length; i++) {
      if (v.currentTime >= b.start(i) - 0.1 && v.currentTime <= b.end(i)) return b.end(i) - v.currentTime;
    }
    return 0;
  }

  /**
   * ライブ端からの距離。seekable の終端を live edge とみなす。
   * VOD では seekable.end は単なる総尺なので、この計算は「残り時間」になってしまう。
   * 意味を持つのは LIVE のときだけなので、それ以外は null を返す。
   */
  function liveLatency(v, isLive) {
    if (isLive !== true) return null;
    const s = v.seekable;
    if (!s.length) return null;
    const d = s.end(s.length - 1) - v.currentTime;
    return Number.isFinite(d) && d >= 0 ? d : null;
  }

  function playerRow(v, st, now, isLive) {
    const q = typeof v.getVideoPlaybackQuality === 'function' ? v.getVideoPlaybackQuality() : null;
    const prev = st.prev;
    const dt = prev ? (now - prev.t) / 1000 : 0;
    // 裏タブや画面消灯ではブラウザが描画自体を止める。可視でないフレーム停止は
    // 異常ではないので、これを条件に入れないと誤検知だらけになる。
    const visible = document.visibilityState === 'visible';

    let fps = null;
    let droppedPct = null;
    let frozen = false;
    if (q && prev && dt > 0) {
      const dTotal = q.totalVideoFrames - prev.total;
      const dDropped = q.droppedVideoFrames - prev.dropped;
      if (dTotal >= 0) fps = dTotal / dt;
      if (dTotal > 0 && dDropped >= 0) droppedPct = (dDropped / dTotal) * 100;

      /*
       * バッファが潤沢だとリバッファは起きず waiting も発火しないが、それでも
       * デコードフレームが1枚も進まないことがある。再生時計だけ進んで絵が止まる
       * この状態は、視聴者にとってはフリーズそのものなのに従来は完全に素通りし、
       * しかも dTotal が 0 のせいで droppedPct まで欠測になっていた。
       *
       * 「再生時計が進んだこと」を条件に入れるのが肝。これが無いと、一時停止から
       * 再生に戻った直後のサンプルを必ずフリーズと誤判定する（区間の大半が停止中
       * なので時計もフレームも進まない）。真のフリーズでは時計だけは進み続ける。
       */
      const advanced = prev.time != null ? v.currentTime - prev.time : 0;
      frozen = dTotal === 0 && visible && !v.paused && !v.ended && advanced > dt * 0.2;
    }
    if (q) st.prev = { t: now, total: q.totalVideoFrames, dropped: q.droppedVideoFrames, time: v.currentTime };

    if (frozen) {
      if (!st.frozen) {
        st.frozen = true;
        st.freezes++;
      }
      st.freezeSec += dt;
    } else {
      st.frozen = false;
    }

    // stall / freeze は累積値なので、しきい値判定に使えるよう増分も出しておく
    const stallDelta = st.stalls - st.prevStalls;
    st.prevStalls = st.stalls;
    const freezeDelta = st.freezes - st.prevFreezes;
    st.prevFreezes = st.freezes;

    return {
      id: st.id,
      state: v.ended
        ? 'ended'
        : st.stallAt
          ? 'stalled'
          : frozen
            ? 'frozen'
            : v.paused
              ? 'paused'
              : 'playing',
      visible,
      freezes: st.freezes,
      freezeSec: st.freezeSec,
      freezeDelta,
      w: v.videoWidth || null,
      h: v.videoHeight || null,
      fps,
      // HLS におけるジッターバッファ相当。これが痩せると stall する。
      bufferSec: bufferAhead(v),
      latencySec: liveLatency(v, isLive),
      stalls: st.stalls,
      stallSec: st.stallMs / 1000,
      stallDelta,
      droppedPct,
    };
  }

  // ---------------------------------------------------------- ネットワーク集計

  function netRow() {
    resolveCache(Date.now());

    // キャッシュから返ったものは回線の実力を表さないので集計から外す。
    // 未判定・不明は「除外しない」側に倒す（測れた可能性を捨てないため）。
    // 計測できたと言えるのは「キャッシュと判定されておらず」かつ「初回取得」のもの。
    // 判定不能でも再取得なら回線の実力は測れていないので外す。
    // init（#EXT-X-MAP）は尺を持たない小さな取得なので、回線の計測にも使わない。
    const measured = segments.filter((s) => s.kind !== 'init' && s.bytes > 0 && s.ms > 0 && s.cached !== true && !s.repeat);
    const recent = measured.slice(-SEG_WINDOW);

    let downloadBps = null;
    if (recent.length) {
      const bytes = recent.reduce((a, s) => a + s.bytes, 0);
      const ms = recent.reduce((a, s) => a + s.ms, 0);
      if (ms > 0) downloadBps = (bytes * 8) / (ms / 1000);
    }

    const last = recent[recent.length - 1] || null;
    /*
     * 直近の取得がキャッシュだったか。3値で持つ。
     *   true  = キャッシュ / false = 実ダウンロード / null = 判定できず
     * some() で畳むと「全部不明」が false になり、判定できていないことを
     * 「キャッシュではない」と言い切ってしまうので、最新の1本をそのまま出す。
     */
    const newest = segments[segments.length - 1];
    const cached = newest ? (newest.cached ?? null) : null;
    const repeat = newest ? newest.repeat : null;
    const v = currentVariant != null ? variants[currentVariant] : null;
    const plUrl = v ? v.plUrl : null;
    const pl = plUrl ? mediaPlaylists.get(plUrl) : lastMediaPlaylist();
    // プレイリスト由来の代表値。セグメント個別の尺が取れないときだけ使う。
    const plSegDur = pl?.segDuration ?? lastSegDuration;

    // プレイリストの再読込間隔（LIVE のみ意味がある）
    // 余裕度の計算に実際に使った尺。書き出しでも同じ値が見えるようにする。
    const segDur = last?.dur ?? plSegDur;

    const times = playlistFetches.filter((p) => p.url === (plUrl ?? pl?.url)).map((p) => p.t);
    const plReloadSec = times.length >= 2 ? (times[times.length - 1] - times[times.length - 2]) / 1000 : null;

    return {
      live: pl ? pl.isLive : null,
      targetDur: pl?.targetDuration ?? null,
      segDur,
      variantIndex: currentVariant,
      variantCount: variants.length || null,
      variantBps: v?.avgBandwidth ?? v?.bandwidth ?? null,
      variantRes: v?.resolution ?? null,
      codecs: v?.codecs ?? null,
      switches: variantSwitches,
      downloadBps,
      /** 直近の取得の種別（segment / part / init）。書き出しで init を見分けるため */
      segKind: newest ? newest.kind : null,
      /*
       * LL-HLS（#11）。部分セグメントの目標尺と、サーバーが示す目標遅延（PART-HOLD-BACK。
       * LL でなければ HOLD-BACK）。ライブ遅延をこの値と比べれば、プレーヤーが狙いどおりに詰められているか分かる
       */
      partTarget: pl?.partTarget ?? null,
      targetLatency: pl ? (pl.partTarget != null ? pl.partHoldBack : pl.holdBack) ?? null : null,
      blockingReload: pl ? pl.canBlockReload : null,
      /** segMs から除いた、ヒントの部分セグメントが出来上がるのを待った時間 */
      segWaitMs: last?.hinted ? last.waitMs : null,
      segBytes: last?.bytes ?? null,
      segMs: last?.ms ?? null,
      /** segBytes / segMs / headroom の元になったセグメントの通し番号（同じ値の行を見分ける） */
      segSeq: last?.seq ?? null,
      /*
       * 余裕度 = そのセグメント自身の尺 ÷ ダウンロードにかかった時間。
       * 1.0 を割るとダウンロードが再生に追いつかず、いずれ必ず stall する。
       * HLS の健全性を1つの数字で見るならこれ。
       *
       * 尺は測ったセグメント自身の #EXTINF を使う。取れないときだけプレイリスト
       * 由来の値に落とす。キャッシュ由来の計測は last に入らないので混ざらない。
       */
      headroom: headroomOf(last, plSegDur),
      /** 直近の取得がキャッシュだったか（true/false/null）。数値の読み方が変わる */
      cached,
      /** 直近の取得が2回目以降のURLだったか。キャッシュを判定できない配信での代替 */
      repeat,
      plReloadSec,
      errors: httpErrors,
      data: dataRow(),
    };
  }

  /** 尺 ÷ DL時間。尺は測ったセグメント自身のものを優先し、無ければプレイリスト由来 */
  function headroomOf(last, fallbackDur) {
    if (!last || !(last.ms > 0)) return null;
    const dur = last.dur ?? fallbackDur;
    return dur > 0 ? dur / (last.ms / 1000) : null;
  }

  function lastMediaPlaylist() {
    let best = null;
    for (const [url, pl] of mediaPlaylists) {
      if (!best || pl.lastAt > best.lastAt) best = { ...pl, url };
    }
    return best;
  }

  // ------------------------------------------------------------- ポーリング

  function start() {
    if (!timer) timer = setInterval(tick, intervalMs);
    idleSince = 0;
  }

  function tick() {
    const now = Date.now();
    const net = netRow();
    const players = trackedVideos()
      .filter(([v]) => v.readyState > 0 || !v.paused)
      .map(([v, st]) => playerRow(v, st, now, net.live));

    // プレイリストを解析するまでは HLS と言えないので送らない
    if (detected) send('stats', { net, players });

    // 再生も取得も無くなったら止める（非HLSページのコストをゼロにする）
    const lastSeg = segments.length ? segments[segments.length - 1].t : 0;
    if (players.length === 0 && now - lastSeg > IDLE_STOP_MS) {
      if (!idleSince) idleSince = now;
      if (now - idleSince > IDLE_STOP_MS) {
        clearInterval(timer);
        timer = null;
        idleSince = 0;
      }
    } else {
      idleSince = 0;
    }
  }

  // --------------------------------------------------------------- 設定受信

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const d = event.data;
    if (!d || d.__saChannel !== CHANNEL || d.type !== 'config') return;

    const v = Number(d.intervalMs);
    // 下限を設けないとページを巻き込んで重くなる
    if (!Number.isFinite(v) || v < 200 || v === intervalMs) return;
    intervalMs = v;
    if (timer) {
      clearInterval(timer);
      timer = setInterval(tick, intervalMs);
    }
  });

  // bridge.js より先に読み込まれた場合に備えて、こちらからも設定を要求する
  window.postMessage({ __saChannel: CHANNEL, protocol: PROTOCOL, type: 'hello' }, '*');

  /** bridge.js へ。同じウィンドウ内の postMessage なので origin は問わない（bridge 側で検証する） */
  function send(type, payload) {
    window.postMessage({ __saChannel: CHANNEL, protocol: PROTOCOL, type, payload }, '*');
  }

  /*
   * ポーリング再開のきっかけ。
   *
   * セグメント取得は start() を呼ぶが、それだけでは足りない。VOD を全部
   * バッファし終えると新規の取得が起きなくなり、その状態で hls.js が
   * レベル切替でメディアを一瞬デタッチすると readyState が 0 に落ちて
   * 「監視対象なし」と判定され、タイマーが止まったまま復帰しなくなる。
   *
   * メディア系イベントはバブリングしないが、キャプチャ段階なら document で
   * 拾える。ポーリングを増やさずに再開できる。
   */
  for (const type of ['play', 'playing', 'waiting', 'loadedmetadata', 'loadeddata', 'seeking']) {
    document.addEventListener(type, (e) => {
      // m3u8 を一度も踏んでいないページ（ただの mp4 等）では回さない。
      // <all_urls> に注入される以上、非HLSページのコストはゼロにしておく。
      if (mediaPlaylists.size && e.target instanceof HTMLMediaElement) start();
    }, true);
  }
})();
