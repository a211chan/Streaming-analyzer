/*
 * Streaming Analyzer — HLS の重畳データの解析（MAIN world / document_start、inject.js の直前に読む）
 *
 * 映像・音声と一緒に運ばれるデータ（広告の切替信号 SCTE-35、時刻付きメタデータ ID3 など）を、
 * セグメントとプレイリストから読み取る。ここは入力バイト列 → 結果 の純粋な関数だけを置き、
 * 数え上げと重複の除去は inject.js が行う。
 *
 *   MPEG-TS : PAT → PMT でデータ用の PID を見つけ、SCTE-35 のセクションと ID3 の PES を組み立てる
 *   fMP4    : トップレベルの emsg ボックスを読む
 *   音声だけのセグメント（packed audio）: 先頭の ID3
 *
 * ID3 の値（曲名や任意の文字列）は読み出さない。フレームの種類と識別名だけを返す（PRIVACY.md）。
 */
(() => {
  'use strict';

  const TS = 188;
  /** HLS がセグメントの時刻合わせに使う ID3。配信者が載せたデータではないので数えない */
  const HLS_TIMESTAMP_OWNER = 'com.apple.streaming.transportStreamTimestamp';

  // ------------------------------------------------------------ 小道具

  const u16 = (b, i) => (b[i] << 8) | b[i + 1];
  const u32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const latin = (b, from, to) => {
    let s = '';
    for (let i = from; i < to; i++) s += String.fromCharCode(b[i]);
    return s;
  };

  /** 重複の除去に使う短い指紋（FNV-1a）。長さも混ぜる */
  function hash(b) {
    let h = 0x811c9dc5;
    for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193);
    return (h >>> 0).toString(16) + '.' + b.length;
  }

  /** MPEG-2 のセクションの CRC32。末尾の CRC まで含めて計算すると、正しければ 0 になる */
  function crc32(b) {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) {
      c ^= b[i] << 24;
      for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    }
    return c >>> 0;
  }

  function concat(parts) {
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  // ------------------------------------------------------------ SCTE-35

  /** 区切りの種類（segmentation_type_id）の名前。開始は偶数、終了は開始 + 1 */
  const SEG_TYPES = {
    0x10: '番組開始', 0x11: '番組終了', 0x20: 'チャプター開始', 0x21: 'チャプター終了',
    0x22: 'ブレイク開始', 0x23: 'ブレイク終了',
    0x30: '提供元の広告開始', 0x31: '提供元の広告終了', 0x32: '配信先の広告開始', 0x33: '配信先の広告終了',
    0x34: '提供元の差替枠開始', 0x35: '提供元の差替枠終了', 0x36: '配信先の差替枠開始', 0x37: '配信先の差替枠終了',
  };

  /** 広告枠の出入り。番組やチャプターの区切りは null */
  function segDirection(type) {
    const isBreak = type === 0x22 || type === 0x23 || (type >= 0x30 && type <= 0x3b) || (type >= 0x44 && type <= 0x47);
    return isBreak ? (type & 1 ? 'in' : 'out') : null;
  }

  /** 33bit の時刻（先頭 1bit がフラグの後ろに入っている形） */
  const ticks33 = (b, i) => (b[i] & 1) * 4294967296 + u32(b, i + 1);
  const hexId = (v) => '0x' + v.toString(16).padStart(8, '0');

  /**
   * splice_info_section を読む。壊れていれば { ok: false }。
   * 返り値: { ok, command, heartbeat, dirs: ['out'|'in'…], label }
   */
  function parseScte35(b) {
    try {
      if (b.length < 15 || b[0] !== 0xfc) return { ok: false };
      const len = 3 + (u16(b, 1) & 0x0fff);
      if (len > b.length) return { ok: false };
      const s = b.subarray(0, len);
      if (crc32(s) !== 0) return { ok: false };
      // 暗号化されたものは CRC だけ確かめる
      if (s[4] & 0x80) return { ok: true, heartbeat: false, dirs: [], label: '暗号化' };

      const cmdLen = u16(s, 11) & 0x0fff;
      const command = s[13];
      let p = 14;
      const dirs = [];
      const labels = [];

      if (command === 0x00) return { ok: true, heartbeat: true, dirs, label: 'splice_null' };
      if (command === 0x05) {
        const id = hexId(u32(s, p));
        if (s[p + 4] & 0x80) {
          labels.push(`取消 ${id}`);
        } else {
          const f = s[p + 5];
          const out = !!(f & 0x80);
          let q = p + 6;
          if (f & 0x40) {
            // 番組全体の切替。immediate でなければ splice_time が続く
            if (!(f & 0x10)) q += s[q] & 0x80 ? 5 : 1;
          } else {
            const n = s[q++];
            for (let i = 0; i < n; i++) {
              q += 1;
              if (!(f & 0x10)) q += s[q] & 0x80 ? 5 : 1;
            }
          }
          const dur = f & 0x20 ? ticks33(s, q) / 90000 : null;
          dirs.push(out ? 'out' : 'in');
          labels.push(`${out ? 'OUT' : 'IN'} ${id}${dur != null ? ` ${dur.toFixed(1)}s` : ''}`);
        }
      }

      // 記述子。time_signal は意味がここ（segmentation_descriptor）に入る
      if (cmdLen !== 0x0fff) p = 14 + cmdLen;
      else if (command === 0x06) p += s[p] & 0x80 ? 5 : 1;
      else p = len; // 長さが省略された旧い形式。splice_insert は本体だけで足りる
      const end = p + 2 <= len - 4 ? Math.min(p + 2 + u16(s, p), len - 4) : 0;
      for (p += 2; p + 2 <= end; ) {
        const tag = s[p];
        const next = p + 2 + s[p + 1];
        if (next > end) return { ok: false };
        if (command === 0x06 && tag === 0x02 && latin(s, p + 2, p + 6) === 'CUEI' && next - p >= 11) {
          const id = hexId(u32(s, p + 6));
          if (s[p + 10] & 0x80) labels.push(`取消 ${id}`);
          else {
            const f = s[p + 11];
            let q = p + 12;
            if (!(f & 0x80)) q += 1 + s[q] * 6;
            let dur = null;
            if (f & 0x40) {
              dur = (s[q] * 4294967296 + u32(s, q + 1)) / 90000;
              q += 5;
            }
            q += 1;
            q += 1 + s[q];
            if (q >= next) return { ok: false };
            const type = s[q];
            const dir = segDirection(type);
            if (dir) dirs.push(dir);
            const name = SEG_TYPES[type] || `type 0x${type.toString(16).padStart(2, '0')}`;
            labels.push(`${dir ? dir.toUpperCase() + ' ' : ''}${name} ${id}${dur != null ? ` ${dur.toFixed(1)}s` : ''}`);
          }
        }
        p = next;
      }
      return { ok: true, heartbeat: false, dirs, label: labels.join(', ') || `command 0x${command.toString(16).padStart(2, '0')}` };
    } catch (_) {
      return { ok: false };
    }
  }

  /** プレイリストの属性 "0xFC30…" / base64 を splice_info_section のバイト列にする。読めなければ null */
  function decodeCue(text) {
    try {
      const v = String(text).trim();
      if (/^0x/i.test(v)) {
        const hex = v.slice(2);
        if (!hex || hex.length % 2 || /[^0-9a-f]/i.test(hex)) return null;
        return Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
      }
      return Uint8Array.from(atob(v), (c) => c.charCodeAt(0));
    } catch (_) {
      return null;
    }
  }

  // ------------------------------------------------------------ ID3

  const syncsafe = (b, i) => ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);

  /**
   * ID3v2 タグを1つ読む。返り値は { ok, size, names, internal } / ID3 でなければ null。
   * names はフレームの種類と識別名（"TXXX:key" "PRIV:owner"）だけで、値は含めない。
   */
  function parseId3(b, at = 0) {
    if (b.length < at + 10 || b[at] !== 0x49 || b[at + 1] !== 0x44 || b[at + 2] !== 0x33) return null;
    const ver = b[at + 3];
    const size = 10 + syncsafe(b, at + 6);
    if (at + size > b.length) return { ok: false, size: b.length - at, names: [], internal: false };
    const names = [];
    let internal = 0;
    let p = at + 10;
    if (b[at + 5] & 0x40) p += ver === 4 ? syncsafe(b, p) : 4 + u32(b, p);
    const end = at + size;
    while (p + 10 <= end && b[p] !== 0) {
      const id = latin(b, p, p + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) return { ok: false, size, names, internal: false };
      const n = ver === 4 ? syncsafe(b, p + 4) : u32(b, p + 4);
      const from = p + 10;
      const to = from + n;
      if (to > end) return { ok: false, size, names, internal: false };
      let name = id;
      // PRIV は所有者、TXXX は説明が先頭にあり、どちらも識別名として使われる
      if (id === 'PRIV') name += ':' + untilNul(b, from, to);
      else if (id === 'TXXX' && (b[from] === 0 || b[from] === 3)) name += ':' + untilNul(b, from + 1, to);
      if (name === 'PRIV:' + HLS_TIMESTAMP_OWNER) internal++;
      else names.push(name.slice(0, 48));
      p = to;
    }
    return { ok: true, size, names, internal: internal > 0 && !names.length };
  }

  function untilNul(b, from, to) {
    let e = from;
    while (e < to && b[e] !== 0) e++;
    // 識別名は ASCII の範囲だけ残す（文字化けした値を画面に出さない）
    return latin(b, from, e).replace(/[^\x20-\x7e]/g, '?');
  }

  // ------------------------------------------------------------ 結果の組み立て

  function newResult(container) {
    return { container, kinds: new Set(), events: [], errors: [] };
  }

  function addScte(r, section, extraKey = '') {
    r.kinds.add('scte35');
    const c = parseScte35(section);
    const key = 'scte35|' + extraKey + hash(section);
    if (!c.ok) r.errors.push({ kind: 'scte35', key });
    else if (!c.heartbeat) r.events.push({ kind: 'scte35', key, dirs: c.dirs, label: c.label });
  }

  function addId3(r, payload, time) {
    let at = 0;
    // 1つの PES に複数のタグが並ぶことがある
    for (let tag; (tag = parseId3(payload, at)); at += tag.size) {
      if (tag.internal) continue;
      r.kinds.add('id3');
      const key = `id3|${time}|${hash(payload.subarray(at, at + tag.size))}`;
      if (!tag.ok) r.errors.push({ kind: 'id3', key });
      else r.events.push({ kind: 'id3', key, dirs: [], label: tag.names.join(', ') || '（空のタグ）' });
    }
    if (!at && payload.length) {
      r.kinds.add('id3');
      r.errors.push({ kind: 'id3', key: `id3|${time}|${hash(payload)}` });
    }
  }

  // ------------------------------------------------------------ MPEG-TS

  /** 同期バイトの並びを探す。TS でなければ -1 */
  function tsOffset(b) {
    for (let o = 0; o < TS && o + TS * 2 < b.length; o++) {
      if (b[o] === 0x47 && b[o + TS] === 0x47 && b[o + TS * 2] === 0x47) return o;
    }
    return b.length === TS && b[0] === 0x47 ? 0 : -1;
  }

  /** PMT の1ストリームの種別。映像・音声は null */
  function streamKind(type, desc) {
    let reg = null;
    for (let i = 0; i + 2 <= desc.length; i += 2 + desc[i + 1]) {
      const t = desc[i];
      // 0x05 registration_descriptor / 0x26 metadata_descriptor（format_identifier は 0xFFFF の後ろ）
      if (t === 0x05 && desc[i + 1] >= 4) reg = latin(desc, i + 2, i + 6);
      if (t === 0x26 && desc[i + 1] >= 9 && desc[i + 4] === 0xff) reg = latin(desc, i + 5, i + 9);
      if (type === 0x06 && t === 0x59) return 'dvbsub';
      if (type === 0x06 && t === 0x56) return 'teletext';
    }
    if (type === 0x86) return 'scte35';
    if (reg === 'KLVA') return 'klv';
    if (type === 0x15) return reg === null || reg === 'ID3 ' ? 'id3' : 'other';
    return null;
  }

  function parsePat(s) {
    const pids = [];
    const end = 3 + (u16(s, 1) & 0x0fff) - 4;
    for (let p = 8; p + 4 <= end; p += 4) if (u16(s, p)) pids.push(u16(s, p + 2) & 0x1fff);
    return pids;
  }

  function parsePmt(s) {
    const out = new Map();
    const end = 3 + (u16(s, 1) & 0x0fff) - 4;
    let p = 12 + (u16(s, 10) & 0x0fff);
    while (p + 5 <= end) {
      const n = u16(s, p + 3) & 0x0fff;
      const kind = streamKind(s[p], s.subarray(p + 5, Math.min(p + 5 + n, end)));
      if (kind) out.set(u16(s, p + 1) & 0x1fff, kind);
      p += 5 + n;
    }
    return out;
  }

  /** PES のヘッダを外して { pts, body } を返す。壊れていれば null */
  function parsePes(b) {
    if (b.length < 9 || b[0] !== 0 || b[1] !== 0 || b[2] !== 1) return null;
    const len = u16(b, 4);
    const from = 9 + b[8];
    const end = len ? Math.min(b.length, 6 + len) : b.length;
    // PES の途中でセグメントが終わっているものは壊れているのではなく、判定できない
    if (len && 6 + len > b.length) return null;
    const pts = b[7] & 0x80 ? ((b[9] >> 1) & 7) * 1073741824 + ((b[10] << 22) | ((b[11] >> 1) << 15) | (b[12] << 7) | (b[13] >> 1)) : null;
    return { pts, body: b.subarray(from, end) };
  }

  function parseTs(b, offset, r) {
    let pmtPids = new Set();
    /** データ用の PID → 種別 */
    let data = new Map();
    /** 組み立て中の PES / セクション。 pid -> Uint8Array[] */
    const open = new Map();

    const section = (pid, bytes) => {
      if (pid === 0) pmtPids = new Set(parsePat(bytes));
      else if (pmtPids.has(pid)) {
        for (const [k, v] of parsePmt(bytes)) {
          data.set(k, v);
          r.kinds.add(v);
        }
      } else addScte(r, bytes);
    };
    /** たまったバイト列から、そろったセクションを取り出す（残りは続きのパケットを待つ） */
    const drain = (pid) => {
      let buf = concat(open.get(pid));
      while (buf.length >= 3 && buf[0] !== 0xff) {
        const len = 3 + (u16(buf, 1) & 0x0fff);
        if (buf.length < len) break;
        section(pid, buf.subarray(0, len));
        buf = buf.subarray(len);
      }
      if (buf.length && buf[0] !== 0xff) open.set(pid, [buf]);
      else open.delete(pid);
    };
    const pes = (pid) => {
      const parts = open.get(pid);
      open.delete(pid);
      const x = parts && parsePes(concat(parts));
      if (x) addId3(r, x.body, x.pts);
    };

    for (let i = offset; i + TS <= b.length; i += TS) {
      if (b[i] !== 0x47) break;
      const pid = u16(b, i + 1) & 0x1fff;
      const kind = data.get(pid);
      const psi = pid === 0 || pmtPids.has(pid);
      if (!psi && kind !== 'scte35' && kind !== 'id3') continue;
      const afc = (b[i + 3] >> 4) & 3;
      if (!(afc & 1)) continue;
      let p = i + 4;
      if (afc & 2) p += 1 + b[p];
      const end = i + TS;
      if (p >= end) continue;
      const start = !!(b[i + 1] & 0x40);

      if (kind === 'id3') {
        if (start) {
          pes(pid);
          open.set(pid, [b.subarray(p, end)]);
        } else if (open.has(pid)) open.get(pid).push(b.subarray(p, end));
        continue;
      }
      if (start) {
        const ptr = b[p++];
        if (p + ptr > end) continue;
        if (ptr && open.has(pid)) {
          open.get(pid).push(b.subarray(p, p + ptr));
          drain(pid);
        }
        open.set(pid, [b.subarray(p + ptr, end)]);
        drain(pid);
      } else if (open.has(pid)) {
        open.get(pid).push(b.subarray(p, end));
        drain(pid);
      }
    }
    for (const [pid, kind] of data) if (kind === 'id3') pes(pid);
  }

  // ------------------------------------------------------------ fMP4

  /** トップレベルのボックスが並んでいるか（先頭の種別で見分ける） */
  function isMp4(b) {
    return b.length >= 8 && /^(styp|ftyp|sidx|moof|emsg|prft|moov|free|skip|mdat)$/.test(latin(b, 4, 8));
  }

  function parseMp4(b, r) {
    for (let p = 0; p + 8 <= b.length; ) {
      let size = u32(b, p);
      let head = 8;
      if (size === 1 && p + 16 <= b.length) {
        size = u32(b, p + 8) * 4294967296 + u32(b, p + 12);
        head = 16;
      } else if (size === 0) size = b.length - p;
      if (size < head) return;
      if (latin(b, p + 4, p + 8) === 'emsg' && p + size <= b.length) emsg(b.subarray(p + head, p + size), r);
      p += size;
    }
  }

  function emsg(b, r) {
    const version = b[0];
    let p = 4;
    const cstr = () => {
      const s = untilNul(b, p, b.length);
      p += s.length + 1;
      return s;
    };
    let scheme, time, id;
    if (version === 0) {
      scheme = cstr();
      cstr();
      p += 4;
      time = 'd' + u32(b, p); // セグメント先頭からの差
      id = u32(b, p + 8);
      p += 12;
    } else if (version === 1) {
      p += 4;
      time = u32(b, p) * 4294967296 + u32(b, p + 4);
      id = u32(b, p + 12);
      p += 16;
      scheme = cstr();
      cstr();
    } else return;
    const body = b.subarray(p);
    if (/scte35/i.test(scheme)) {
      // scte35:2013:bin は splice_info_section そのもの。XML 表現は種別だけ数える
      if (body[0] === 0xfc) addScte(r, body);
      else r.kinds.add('scte35');
    } else if (/\/ID3$/i.test(scheme)) addId3(r, body, `${id}.${time}`);
    else r.kinds.add('emsg');
  }

  // ------------------------------------------------------------ 入口

  /**
   * セグメント1つを読む。返り値は { container, kinds, events, errors }。
   * 形式が分からないもの（暗号化されたセグメントなど）は null。
   */
  function parseSegment(b) {
    const o = tsOffset(b);
    if (o >= 0) {
      const r = newResult('ts');
      parseTs(b, o, r);
      return r;
    }
    if (isMp4(b)) {
      const r = newResult('mp4');
      parseMp4(b, r);
      return r;
    }
    const tag = parseId3(b);
    if (tag) {
      const r = newResult('audio');
      addId3(r, b.subarray(0, tag.size), 'head');
      return r;
    }
    // ID3 の無い ADTS / MP3
    if (b.length > 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return newResult('audio');
    return null;
  }

  /*
   * inject.js に渡す。MAIN world はページと同居しているので、受け取った側がすぐに消す。
   */
  Object.defineProperty(window, '__SA_HLS_DATA__', {
    value: Object.freeze({ parseSegment, parseScte35, decodeCue, hash }),
    configurable: true,
    enumerable: false,
  });
})();
