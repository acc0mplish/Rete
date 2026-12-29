"""Decode native synthetic fixture frames selected by the local transition model."""

import json
import os
from pathlib import Path
import stat
import subprocess

CLIENT = Path(__file__).resolve().parents[2]
WIDTH, HEIGHT = 254, 130
PLANES = WIDTH * HEIGHT
FLAGS = {
    "VITE_RETE_COLOR_MODE": "1",
    "VITE_RETE_COLOR_MODE_POLICY": "allow",
    "VITE_RETE_AV1_HIGH_SYNTHETIC": "1",
}
SDR_STEPS = {
    "unsupported-host": "hostMissing",
    "unsupported-decoder": "decoder",
    "lost-support": "hostMissing",
    "restored-with-old-responses": "selectAgain",
    "fresh-selection-with-old-responses": "requestPending",
    "congested": "congested",
    "clear-with-old-responses": "selectAgain",
    "sdr-encoder-report": "otherEncoder",
    "revoked": "policyDenied",
    "policy-restored-with-old-responses": "selectAgain",
}
COLOR_STEPS = {
    "color", "color-after-reselection", "color-after-congestion",
    "color-after-policy-reselection",
}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def run(*args):
    return subprocess.run(args, cwd=CLIENT, check=True, capture_output=True, timeout=30).stdout


def fixture_directory():
    path = Path(os.environ["RETE_AV1_HIGH_FIXTURE_DIR"])
    require(path.is_absolute() and path.resolve(strict=True) == path,
            "fixture directory must be canonical and absolute")
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
            and info.st_uid == os.geteuid(), "fixture directory must be owned and mode 0700")
    require({entry.name for entry in path.iterdir()} == {"high.obu", "sdr.h264"},
            "expected exactly the two native fixture files")
    for entry in path.iterdir():
        info = entry.lstat()
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.geteuid() and 0 < info.st_size <= 1024 * 1024,
                f"invalid fixture file: {entry.name}")
    return path


def decode(path, high):
    fmt, codec, pix_fmt = ("obu", "av1", "yuv444p") if high else ("h264", "h264", "yuv420p")
    source = ("-protocol_whitelist", "file", "-f", fmt, "-i", str(path))
    probe = json.loads(run("ffprobe", "-v", "error", *source, "-show_streams", "-of", "json"))
    streams = probe["streams"]
    require(len(streams) == 1, f"{path.name}: expected one stream")
    stream = streams[0]
    require((stream["codec_name"], stream["pix_fmt"], stream["width"], stream["height"])
            == (codec, pix_fmt, WIDTH, HEIGHT), f"{path.name}: unexpected stream format")
    if high:
        require(stream.get("profile") == "High", "AV1 stream profile must be High")
        require(all(stream.get(key) == value for key, value in {
            "color_range": "tv", "color_space": "bt709",
            "color_primaries": "bt709", "color_transfer": "bt709",
        }.items()), "expected limited-range BT.709 AV1 High")

    raw = run("ffmpeg", "-nostdin", "-v", "error", "-xerror", "-err_detect", "explode",
              "-hwaccel", "none", "-threads", "1", "-c:v", "libdav1d" if high else "h264",
              *source, "-map", "0:v:0", "-frames:v", "2", "-pix_fmt", pix_fmt,
              "-threads", "1", "-f", "rawvideo", "pipe:1")
    require(len(raw) == (3 * PLANES if high else PLANES * 3 // 2),
            f"{path.name}: expected exactly one decoded frame")
    require(raw[64 * WIDTH + 32] >= 205 and raw[64 * WIDTH + 184] <= 75,
            f"{path.name}: decoded luma does not match the card")
    if high:
        check_chroma(raw)


def check_chroma(raw):
    def mean(plane, x, rows):
        return sum(raw[plane * PLANES + y * WIDTH + x] for y in rows) / len(rows)

    rows = range(48, 80)
    for plane, x, color in ((2, 65, "red"), (1, 81, "blue")):
        require(mean(plane, x, rows) >= 190, f"{color} stroke lost decoded chroma")
        for adjacent in (x - 1, x + 1):
            require(abs(mean(plane, adjacent, rows) - 128) <= 32,
                    f"{color} stroke bled into its neighbor")
    require(mean(2, 103, range(33, 42)) < 100 and abs(mean(2, 102, range(33, 42)) - 128) <= 32,
            "green glyph stem lost decoded chroma separation")


def main():
    require(all(os.environ.get(key) == value for key, value in FLAGS.items()),
            "explicit color, policy and synthetic feature flags are required")
    path = fixture_directory()
    trace = json.loads(run("node", "--input-type=module", "--eval", """
        import { deliveryTrace } from './tests/browser/av1-high-delivery.js';
        console.log(JSON.stringify(deliveryTrace()));
    """))
    expected = COLOR_STEPS | SDR_STEPS.keys()
    require(len(trace) == len(expected) and {row["step"] for row in trace} == expected,
            "transition trace missing or repeated steps")
    decoded = set()
    for row in trace:
        step = row["step"]
        high = step in COLOR_STEPS
        codec = "av1High" if high else "h264"
        require((row["mode"], row["reason"], row["codec"])
                == ("color" if high else "sdr", SDR_STEPS.get(step), codec),
                f"{step}: unexpected transition {row}")
        if codec not in decoded:
            decode(path / ("high.obu" if high else "sdr.h264"), high)
            decoded.add(codec)
    print(f"PASS: {len(trace)} delivery steps, one native AV1 High frame and one native SDR frame decoded")


if __name__ == "__main__":
    main()
