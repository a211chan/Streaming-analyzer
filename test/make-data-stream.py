#!/usr/bin/env python3
"""重畳データ入りの検証用 HLS を作る（test/make-stream.sh から呼ばれる）。

ffmpeg は SCTE-35 を生成できないので、ffmpeg が作ったセグメントに後から書き足す。

    test/stream/v0/*.ts      → test/stream-data/ts/   PMT に SCTE-35 / ID3 / KLV の PID を足し、パケットを挿入
    test/stream-fmp4/*.m4s   → test/stream-data/fmp4/ 先頭に emsg ボックスを挿入

入れるもの（TS。fMP4 は CRC の壊れた信号と KLV を除いて同じ）:
    seg001  splice_insert OUT（30 秒。同じものを2回 = 送り直し。1 件と数えられるべき）
    seg003  splice_insert IN
    seg005  time_signal（提供元の広告開始）
    seg007  time_signal（提供元の広告終了）
    seg009  CRC の壊れた splice_insert（TS のみ）
    全部    splice_null（数えられないべき）と ID3（TXXX）、HLS の時刻合わせ用 ID3（同上）
プレイリストには OUT / IN と同じ信号を #EXT-X-DATERANGE で書く（time_signal の分は書かない）。
"""
import re
import shutil
import struct
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "stream-data"
SCTE_PID, ID3_PID, KLV_PID = 0x1F0, 0x1F1, 0x1F2


def crc32(data):
    c = 0xFFFFFFFF
    for b in data:
        c ^= b << 24
        for _ in range(8):
            c = ((c << 1) ^ 0x04C11DB7 if c & 0x80000000 else c << 1) & 0xFFFFFFFF
    return struct.pack(">I", c)


# ---------------------------------------------------------------- SCTE-35

def time33(pts):
    return struct.pack(">BI", 0xFE | (pts >> 32 & 1), pts & 0xFFFFFFFF)


def splice(command, body, descriptors=b""):
    rest = struct.pack(">BBIB", 0, 0, 0, 0) + struct.pack(">I", 0xFFF << 12 | len(body))[1:]
    # tier(12) と splice_command_length(12) は 3 バイトに詰まる
    rest += bytes([command]) + body + struct.pack(">H", len(descriptors)) + descriptors
    s = b"\xfc" + struct.pack(">H", 0x3000 | (len(rest) + 4)) + rest
    return s + crc32(s)


def splice_insert(event, out, pts, duration=None):
    flags = (0x80 if out else 0) | 0x40 | (0x20 if duration else 0) | 0x0F
    body = struct.pack(">IBB", event, 0x7F, flags) + time33(pts)
    if duration:
        body += time33(duration * 90000)
    return splice(5, body + struct.pack(">HBB", 1, 0, 0))


def time_signal(event, seg_type, pts, duration=None):
    d = b"CUEI" + struct.pack(">IBB", event, 0x7F, 0x80 | (0x40 if duration else 0) | 0x3F)
    if duration:
        d += struct.pack(">BI", 0, duration * 90000)
    d += bytes([0, 0, seg_type, 1, 1])
    return splice(6, time33(pts), bytes([2, len(d)]) + d)


# ---------------------------------------------------------------- ID3 / PES / TS

def syncsafe(n):
    return bytes([n >> 21 & 0x7F, n >> 14 & 0x7F, n >> 7 & 0x7F, n & 0x7F])


def id3(frame_id, body):
    frame = frame_id + syncsafe(len(body)) + b"\0\0" + body
    return b"ID3\x04\0\0" + syncsafe(len(frame)) + frame


def pes(pts, payload):
    p = bytes([0x21 | pts >> 29 & 0x0E, pts >> 22 & 0xFF, 1 | pts >> 14 & 0xFE, pts >> 7 & 0xFF, 1 | pts << 1 & 0xFE])
    return b"\0\0\1\xbd" + struct.pack(">H", 8 + len(payload)) + b"\x84\x80\x05" + p + payload


def packets(pid, data, cc):
    out = b""
    first = True
    while data:
        chunk, data = data[:184], data[184:]
        head = struct.pack(">BH", 0x47, (0x4000 if first else 0) | pid)
        pad = 184 - len(chunk)
        if pad:
            af = bytes([pad - 1]) + (b"\0" + b"\xff" * (pad - 2) if pad > 1 else b"")
            out += head + bytes([0x30 | cc[pid] & 15]) + af + chunk
        else:
            out += head + bytes([0x10 | cc[pid] & 15]) + chunk
        cc[pid] += 1
        first = False
    return out


def section_packets(pid, section, cc):
    return packets(pid, b"\0" + section, cc)


def add_streams(pmt):
    """PMT のセクションにデータ用の PID を3つ足して CRC を付け直す"""
    klv = b"\x05\x04KLVA"
    # metadata_descriptor（ID3）。ISO/IEC 13818-1 と Apple の仕様に沿った形
    meta = b"\x26\x0d\xff\xffID3 \xffID3 \0\x0f"
    es = b""
    for stype, pid, desc in ((0x86, SCTE_PID, b"\x05\x04CUEI"), (0x15, ID3_PID, meta), (0x06, KLV_PID, klv)):
        es += struct.pack(">BHH", stype, 0xE000 | pid, 0xF000 | len(desc)) + desc
    body = pmt[:-4] + es
    body = body[:1] + struct.pack(">H", 0xB000 | (len(body) + 4 - 3)) + body[3:]
    return body + crc32(body)


def rewrite_ts(src, extra, cc):
    """PMT を差し替え、最初の PMT の直後に extra のパケットを挟む"""
    out = b""
    pmt_pid = None
    done = False
    for i in range(0, len(src), 188):
        pkt = src[i:i + 188]
        pid = struct.unpack(">H", pkt[1:3])[0] & 0x1FFF
        if pid == 0 and pmt_pid is None:
            pmt_pid = struct.unpack(">H", pkt[15:17])[0] & 0x1FFF
        if pid == pmt_pid and pkt[1] & 0x40:
            sec = pkt[5:]
            sec = add_streams(sec[:3 + (struct.unpack(">H", sec[1:3])[0] & 0xFFF)])
            out += pkt[:4] + (b"\0" + sec).ljust(184, b"\xff")
            if not done:
                out += extra
                done = True
            continue
        out += pkt
    assert done, "PMT が見つかりません"
    return out


# ---------------------------------------------------------------- fMP4

def emsg(scheme, ident, pts, payload):
    body = b"\1\0\0\0" + struct.pack(">IQII", 90000, pts, 0, ident) + scheme + b"\0" + b"\0" + payload
    return struct.pack(">I", 8 + len(body)) + b"emsg" + body


# ---------------------------------------------------------------- 組み立て

def cues(i, start):
    """セグメント i に入れる SCTE-35（TS / fMP4 共通）"""
    if i == 1:
        return [splice_insert(0x1001, True, start, 30)] * 2
    if i == 3:
        return [splice_insert(0x1001, False, start)]
    if i == 5:
        return [time_signal(0x2001, 0x30, start, 15)]
    if i == 7:
        return [time_signal(0x2001, 0x31, start)]
    return []


def playlist(lines, name):
    """OUT / IN を DATERANGE で書き足す"""
    text, i = [], 0
    for l in lines:
        if l.startswith("#EXTINF"):
            for sec, attr in ((1, "OUT"), (3, "IN")):
                if i == sec:
                    cue = cues(i, i * 4 * 90000)[0].hex().upper()
                    text.append(f'#EXT-X-DATERANGE:ID="ad-1",START-DATE="2026-01-01T00:00:{i * 4:02d}Z",SCTE35-{attr}=0x{cue}')
            if i == 0:
                text.append("#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z")
            i += 1
        text.append(l)
    (OUT / name / "index.m3u8").write_text("\n".join(text) + "\n")


def main():
    shutil.rmtree(OUT, ignore_errors=True)
    apple = id3(b"PRIV", b"com.apple.streaming.transportStreamTimestamp\0" + bytes(8))
    null = splice(0, b"")

    (OUT / "ts").mkdir(parents=True)
    cc = {SCTE_PID: 0, ID3_PID: 0, KLV_PID: 0}
    for f in sorted((HERE / "stream" / "v0").glob("seg*.ts")):
        i = int(re.search(r"\d+", f.name)[0])
        start = i * 4 * 90000
        extra = section_packets(SCTE_PID, null, cc)
        for c in cues(i, start):
            extra += section_packets(SCTE_PID, c, cc)
        if i == 9:
            bad = bytearray(splice_insert(0x3001, True, start))
            bad[-1] ^= 0xFF
            extra += section_packets(SCTE_PID, bytes(bad), cc)
        # 2 パケットにまたがる長さにして、組み立ても確かめる
        extra += packets(ID3_PID, pes(start, id3(b"TXXX", b"\x03segment\0" + f"no-{i}-".encode() + b"x" * 250)), cc)
        extra += packets(ID3_PID, pes(start, apple), cc)
        (OUT / "ts" / f.name).write_bytes(rewrite_ts(f.read_bytes(), extra, cc))
    playlist((HERE / "stream" / "v0" / "index.m3u8").read_text().splitlines(), "ts")

    (OUT / "fmp4").mkdir()
    shutil.copy(HERE / "stream-fmp4" / "init.mp4", OUT / "fmp4")
    for f in sorted((HERE / "stream-fmp4").glob("seg*.m4s")):
        i = int(re.search(r"\d+", f.name)[0])
        start = i * 4 * 90000
        boxes = b"".join(emsg(b"urn:scte:scte35:2013:bin", 100 + i, start, c) for c in [null] + cues(i, start))
        boxes += emsg(b"https://aomedia.org/emsg/ID3", 200 + i, start, id3(b"TXXX", b"\x03segment\0" + f"no-{i}".encode()))
        (OUT / "fmp4" / f.name).write_bytes(boxes + f.read_bytes())
    playlist((HERE / "stream-fmp4" / "index.m3u8").read_text().splitlines(), "fmp4")


if __name__ == "__main__":
    main()
