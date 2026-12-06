#!/usr/bin/env python3
"""検証ページ用の静的サーバ。

python3 -m http.server だとブラウザが JS をキャッシュし、書き換えたはずの
コードが反映されずに嵌まる。常に no-store を返してそれを防ぐ。

test/stream/ の VOD を、配信形態を変えて出し直すモードも持つ（HLS-analyzer #1 の検証用）。

    /hls/noext/master      拡張子なしURL。セグメントは ?token= 付き・application/octet-stream
    /hls/byterange/master  バリアントごとに1ファイル（all.ts）を #EXT-X-BYTERANGE で分割
    /hls/ll/master         test/stream-ll/ の部分セグメントを LL-HLS のライブ配信として出す（#11）。
                           #EXT-X-PART / #EXT-X-PRELOAD-HINT / ブロッキング再読込（_HLS_msn / _HLS_part）に対応。
                           最初の要求から時計が進み、10 秒間要求が無いと最初からやり直す

    python3 test/serve.py [port]
"""
import re
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STREAM = ROOT / "test" / "stream"
M3U8 = "application/vnd.apple.mpegurl"


def segments(variant):
    """バリアントの (尺, セグメントファイル) を順に返す"""
    out, dur = [], None
    for line in (STREAM / variant / "index.m3u8").read_text().splitlines():
        if line.startswith("#EXTINF"):
            dur = line
        elif line and not line.startswith("#"):
            out.append((dur, STREAM / variant / line))
    return out


def media_header():
    return ["#EXTM3U", "#EXT-X-VERSION:4", "#EXT-X-TARGETDURATION:4",
            "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD"]


LL = ROOT / "test" / "stream-ll"
LL_PART = 0.5          # 部分セグメントの尺（make-stream.sh の -hls_time と同じ）
LL_PER_SEG = 4         # 1 セグメント = 4 部分（2 秒）
LL_WINDOW = 6          # プレイリストに残すセグメント数
LL_PART_SEGS = 3       # #EXT-X-PART を併記する直近のセグメント数
LL_START = 8           # 配信開始時点ですでに出ている部分の数（プレーヤーがすぐ始められるように）


class LiveClock:
    """LL-HLS の擬似ライブの時計。最初の要求で動き出し、しばらく要求が無ければ巻き戻す"""

    def __init__(self):
        self.lock = threading.Lock()
        self.t0 = None
        self.last = 0.0

    def parts(self):
        """いま出ている部分セグメントの数"""
        now = time.monotonic()
        with self.lock:
            if self.t0 is None or now - self.last > 10:
                self.t0 = now
            self.last = now
            return LL_START + int((now - self.t0) / LL_PART)


CLOCK = LiveClock()


def ll_total():
    return len(list(LL.glob("part*.m4s")))


class NoCacheHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/hls/ll/"):
            return self.ll()
        m = re.match(r"^/hls/(noext|byterange)/(.*?)(\?.*)?$", self.path)
        if m:
            return self.hls(m.group(1), m.group(2))
        return super().do_GET()

    # ------------------------------------------------------------ 配信モード

    def hls(self, mode, rest):
        if rest == "master":
            text = (STREAM / "master.m3u8").read_text()
            # "v0/index.m3u8" → "v0/index"（拡張子を外す）
            text = re.sub(r"(v\d+)/index\.m3u8", r"\1/index", text)
            return self.send(text.encode(), M3U8)

        m = re.match(r"^(v\d+)/(index|seg(\d+)|all)$", rest)
        if not m:
            return self.send_error(404)
        variant, what = m.group(1), m.group(2)
        segs = segments(variant)

        if what == "index":
            lines = media_header()
            if mode == "noext":
                for i, (dur, _) in enumerate(segs):
                    lines += [dur, f"seg{i:03d}?token=t{i}"]
            else:
                for dur, f in segs:
                    lines += [dur, f"#EXT-X-BYTERANGE:{f.stat().st_size}", "all"]
            lines.append("#EXT-X-ENDLIST")
            return self.send(("\n".join(lines) + "\n").encode(), M3U8)

        if what == "all":
            body = b"".join(f.read_bytes() for _, f in segs)
            return self.send(body, "video/mp2t", ranged=True)

        i = int(m.group(3))
        if i >= len(segs):
            return self.send_error(404)
        # CDN にありがちな汎用型。Content-Type では判別できない状態を作る
        return self.send(segs[i][1].read_bytes(), "application/octet-stream")

    # ------------------------------------------------------------ LL-HLS（#11）

    def ll(self):
        u = urlsplit(self.path)
        name = u.path[len("/hls/ll/"):]
        total = ll_total()
        if not total:
            return self.send_error(404, "run ./test/make-stream.sh")
        if name == "master":
            text = "\n".join([
                "#EXTM3U", "#EXT-X-VERSION:9",
                '#EXT-X-STREAM-INF:BANDWIDTH=2300000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
                "index", ""])
            return self.send(text.encode(), M3U8)
        if name == "init.mp4":
            return self.send((LL / "init.mp4").read_bytes(), "video/mp4")

        m = re.match(r"^(part|seg)(\d+)\.m4s$", name)
        if m:
            k = int(m.group(2))
            # 末尾の部分（PRELOAD-HINT）は、出るまで待ってから返す（ブロッキング）
            last = (k + 1) * LL_PER_SEG - 1 if m.group(1) == "seg" else k
            if last >= total:
                return self.send_error(404)
            self.wait_until(lambda: CLOCK.parts() > last)
            if CLOCK.parts() <= last:
                return self.send_error(404)
            files = [LL / f"part{i:04d}.m4s" for i in range(last - (LL_PER_SEG - 1 if m.group(1) == "seg" else 0), last + 1)]
            return self.send(b"".join(f.read_bytes() for f in files), "video/iso.segment")

        if name != "index":
            return self.send_error(404)
        # ブロッキング再読込: 求められた部分（msn の part 番目、part が無ければ msn の全体）が出るまで待つ
        q = parse_qs(u.query)
        if "_HLS_msn" in q:
            msn = int(q["_HLS_msn"][0])
            part = int(q["_HLS_part"][0]) if "_HLS_part" in q else LL_PER_SEG - 1
            self.wait_until(lambda: CLOCK.parts() > msn * LL_PER_SEG + part)
        return self.send(self.ll_playlist(min(CLOCK.parts(), total), total).encode(), M3U8)

    @staticmethod
    def wait_until(ok, limit=3 * LL_PART * LL_PER_SEG):
        end = time.monotonic() + limit
        while not ok() and time.monotonic() < end:
            time.sleep(0.02)

    @staticmethod
    def ll_playlist(avail, total):
        done = avail // LL_PER_SEG             # 出そろったセグメントの数
        first = max(0, done - LL_WINDOW)
        seg_dur = LL_PART * LL_PER_SEG
        lines = ["#EXTM3U", "#EXT-X-VERSION:9", f"#EXT-X-TARGETDURATION:{int(seg_dur)}",
                 f"#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK={LL_PART * 3:.1f},HOLD-BACK={seg_dur * 3:.1f}",
                 f"#EXT-X-PART-INF:PART-TARGET={LL_PART}",
                 f"#EXT-X-MEDIA-SEQUENCE:{first}", '#EXT-X-MAP:URI="init.mp4"']

        def parts_of(n, upto):
            for k in range(n * LL_PER_SEG, upto):
                lines.append(f'#EXT-X-PART:DURATION={LL_PART},URI="part{k:04d}.m4s",INDEPENDENT=YES')

        for n in range(first, done):
            if n >= done - LL_PART_SEGS:
                parts_of(n, (n + 1) * LL_PER_SEG)
            lines += [f"#EXTINF:{seg_dur:.3f},", f"seg{n:04d}.m4s"]
        if avail >= total:
            lines.append("#EXT-X-ENDLIST")
        else:
            parts_of(done, avail)               # 作りかけのセグメント
            lines.append(f'#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part{avail:04d}.m4s"')
        return "\n".join(lines) + "\n"

    def send(self, body, ctype, ranged=False):
        rng = self.headers.get("Range") if ranged else None
        m = re.match(r"bytes=(\d+)-(\d*)$", rng or "")
        if m:
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else len(body) - 1
            part = body[start:end + 1]
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(body)}")
            body = part
        else:
            self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if ranged:
            self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # アクセスログは不要


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8732
    handler = partial(NoCacheHandler, directory=str(ROOT))
    print(f"http://localhost:{port}/test/webrtc-loopback.html")
    print(f"http://localhost:{port}/test/webrtc-datachannel.html")
    print(f"http://localhost:{port}/test/hls-player.html")
    ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()
