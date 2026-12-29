"""Read synthetic watermark pixels and round-trip the recording through FFV1."""

import os
from pathlib import Path
import re
import subprocess


WIDTH, HEIGHT = 270, 88
SCALE = 3
TILE_HEIGHT, GAP = 21, 12
GLYPHS = {
    ("###", "#.#", "#.#", "#.#", "###"): "0",
    (".#.", "##.", ".#.", ".#.", "###"): "1",
    ("###", "..#", "###", "#..", "###"): "2",
    ("###", "..#", "###", "..#", "###"): "3",
    ("#.#", "#.#", "###", "..#", "..#"): "4",
    ("###", "#..", "###", "..#", "###"): "5",
    ("###", "#..", "###", "#.#", "###"): "6",
    ("###", "..#", ".#.", ".#.", ".#."): "7",
    ("###", "#.#", "###", "#.#", "###"): "8",
    ("###", "#.#", "###", "..#", "###"): "9",
}


def run_ffmpeg(*args):
    return subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", *args],
        check=True, stdout=subprocess.PIPE, timeout=30,
    ).stdout


def read_pixels(path):
    size = WIDTH * HEIGHT * 4
    with path.open("rb") as source:
        pixels = source.read(size + 1)
    if len(pixels) != size:
        raise ValueError(f"{path.name}: expected one {WIDTH}x{HEIGHT} BGRA frame")
    return pixels


def recording_pixels(directory):
    video = directory / "recording.mkv"
    run_ffmpeg(
        "-n", "-protocol_whitelist", "file", "-f", "rawvideo", "-pixel_format", "bgra",
        "-video_size", f"{WIDTH}x{HEIGHT}", "-framerate", "1",
        "-i", str(directory / "recording.bgra"), "-frames:v", "1",
        "-c:v", "ffv1", "-pix_fmt", "bgra", "-f", "matroska", str(video),
    )
    decoded = run_ffmpeg(
        "-protocol_whitelist", "file", "-f", "matroska", "-i", str(video),
        "-map", "0:v:0", "-frames:v", "2", "-f", "rawvideo", "-pix_fmt", "bgra", "pipe:1",
    )
    if len(decoded) != WIDTH * HEIGHT * 4:
        raise ValueError("recording.mkv: expected exactly one decoded BGRA frame")
    return decoded


def pixel(frame, x, y):
    return frame[(y * WIDTH + x) * 4]


def read_tile(frame, x, y, columns):
    def cell(column, row):
        value = pixel(frame, x + column * SCALE + 1, y + row * SCALE + 1)
        if value <= 32:
            return "."
        if value >= 224:
            return "#"
        raise ValueError("missing or partial watermark cell")

    rows = ["".join(cell(column, row) for column in range(columns)) for row in range(7)]
    border = "." * columns
    if rows[0] != border or rows[-1] != border or any(row[0] != "." for row in rows):
        raise ValueError("invalid watermark border")
    digits = []
    for start in range(1, columns, 4):
        glyph = tuple(row[start:start + 3] for row in rows[1:-1])
        if glyph not in GLYPHS or any(row[start + 3] != "." for row in rows):
            raise ValueError("unknown watermark glyph or invalid separator")
        digits.append(GLYPHS[glyph])
    number = "".join(digits)
    if number.startswith("0") or int(number) > 2**32 - 1:
        raise ValueError("invalid trace number")
    return number


def decode_bitmap(frame):
    tile_width = next((x for x in range(WIDTH) if pixel(frame, x, 0) > 32), WIDTH)
    columns, remainder = divmod(tile_width, SCALE)
    if remainder or not 5 <= columns <= 41 or (columns - 1) % 4:
        raise ValueError("missing or partial watermark tile")
    numbers = [
        read_tile(frame, x, y, columns)
        for y in range(0, HEIGHT - TILE_HEIGHT + 1, TILE_HEIGHT + GAP)
        for x in range(0, WIDTH - tile_width + 1, tile_width + GAP)
    ]
    if len(numbers) < 2 or len(set(numbers)) != 1:
        raise ValueError("watermark tiles disagree or are insufficient")
    return numbers[0], tile_width


def recognize(frame):
    bitmap, tile_width = decode_bitmap(frame)
    # Enlarge and invert the first tile for Tesseract's single-line mode.
    width = tile_width * 3
    height = TILE_HEIGHT * 3
    pgm = f"P5\n{width} {height}\n255\n".encode() + bytes(
        255 - pixel(frame, x // 3, y // 3) for y in range(height) for x in range(width)
    )
    try:
        result = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "7",
             "-c", "tessedit_char_whitelist=0123456789"],
            input=pgm, capture_output=True, timeout=15, check=True,
        )
    except (FileNotFoundError, subprocess.SubprocessError):
        return bitmap, "bitmap fallback (Tesseract unavailable or failed)"
    text = result.stdout.strip()
    if re.fullmatch(rb"[0-9]+", text) and text.decode("ascii") == bitmap:
        return text.decode("ascii"), "Tesseract"
    return bitmap, "bitmap fallback (Tesseract did not read the tile reliably)"


def main():
    directory = Path(os.environ["RETE_WATERMARK_EVIDENCE_DIR"])
    if not directory.is_absolute() or not directory.is_dir():
        raise ValueError("set RETE_WATERMARK_EVIDENCE_DIR to the absolute fixture directory")
    screen = read_pixels(directory / "screen.bgra")
    recording = read_pixels(directory / "recording.bgra")
    recognition = read_pixels(directory / "recognition.bgra")
    decoded_recording = recording_pixels(directory)
    if decoded_recording != recording:
        raise ValueError("FFV1 did not preserve the recording pixels")
    numbers = []
    for source, frame in [
        ("screen", screen), ("recording", decoded_recording), ("recognition", recognition),
    ]:
        number, method = recognize(frame)
        numbers.append(number)
        print(f"{source}: {method}")
    if len(set(numbers)) != 1:
        raise ValueError("screen, recording, and recognition numbers differ")

    partial = bytearray(recognition)
    obscured_cell = (4 * WIDTH + 7) * 4
    partial[obscured_cell:obscured_cell + 3] = b"\x60\x60\x60"
    for label, unreadable in [
        ("blank frame", bytes([96, 96, 96, 255]) * (WIDTH * HEIGHT)),
        ("partial first tile", partial),
    ]:
        try:
            recognize(unreadable)
        except ValueError:
            continue
        raise ValueError(f"unexpected identification from {label}")

    with (directory / "decoded.txt").open("x", encoding="ascii") as output:
        output.write("\n".join(numbers) + "\n")
    print("PASS: synthetic pixel recognition and FFV1 round trip")


if __name__ == "__main__":
    main()
