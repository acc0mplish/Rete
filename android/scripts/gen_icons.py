"""生成 Android 的位图图标：旧版（Android 7.x）启动图标、自适应图标前景和电视桌面的横幅。

Android 8+ 的自适应图标背景是 res/drawable/ic_launcher_background.xml 的白色矢量底，
前景由这里按 108dp 画布生成（图标居中，落在 66dp 安全区内）。
位图图标直接缩放桌面客户端的 client/src-tauri/icons/icon.png（源文件是 assets/icon.svg）。

用法（在仓库根目录）：python android/scripts/gen_icons.py
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[2]
RES = ROOT / "android/app/src/main/res"
ICON = ROOT / "client/src-tauri/icons/icon.png"

SIZES = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
FOREGROUND_SIZES = {"mdpi": 108, "hdpi": 162, "xhdpi": 216, "xxhdpi": 324, "xxxhdpi": 432}
# 108dp 自适应画布中放 58dp 的图标，可见轮廓正好落在中央 66dp 安全圆内
FOREGROUND_ART_DP = 58


def gradient(w: int, h: int) -> Image.Image:
    """深蓝横幅底色，与图标的蓝色屏幕呼应"""
    stops = [(0.0, (0x0B, 0x12, 0x20)), (0.55, (0x10, 0x24, 0x48)), (1.0, (0x0A, 0x16, 0x2E))]
    img = Image.new("RGB", (w, h))
    px = img.load()
    for y in range(h):
        for x in range(w):
            t = (x / (w - 1) + y / (h - 1)) / 2
            for (t0, c0), (t1, c1) in zip(stops, stops[1:]):
                if t <= t1:
                    k = (t - t0) / (t1 - t0)
                    px[x, y] = tuple(round(a + (b - a) * k) for a, b in zip(c0, c1))
                    break
    return img


def load_banner_font(size: int):
    for name in (
        "segoeuib.ttf",
        "arialbd.ttf",
        "DejaVuSans-Bold.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size)
    except TypeError:
        return ImageFont.load_default()


def adaptive_foreground(icon: Image.Image, canvas: int) -> Image.Image:
    """把完整图标居中放进自适应图标前景画布，四周留透明安全区。"""
    art = round(canvas * FOREGROUND_ART_DP / 108)
    mark = icon.resize((art, art), Image.LANCZOS)
    out = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    out.alpha_composite(mark, ((canvas - art) // 2, (canvas - art) // 2))
    return out


def main() -> None:
    icon = Image.open(ICON).convert("RGBA")
    for density, px in SIZES.items():
        out = RES / f"mipmap-{density}"
        out.mkdir(parents=True, exist_ok=True)
        icon.resize((px, px), Image.LANCZOS).save(out / "ic_launcher.png")

    for density, canvas in FOREGROUND_SIZES.items():
        out = RES / f"drawable-{density}"
        out.mkdir(parents=True, exist_ok=True)
        adaptive_foreground(icon, canvas).save(out / "ic_launcher_foreground.png")

    # 电视横幅：320×180（xhdpi），深蓝渐变底 + 白色圆角图标块 + 名称
    w, h = 320, 180
    banner = gradient(w, h).convert("RGBA")
    tile = 112
    tx, ty = 28, (h - tile) // 2
    d = ImageDraw.Draw(banner)
    d.rounded_rectangle((tx, ty, tx + tile, ty + tile), radius=24, fill=(255, 255, 255, 255))
    art_size = 100
    mark = icon.resize((art_size, art_size), Image.LANCZOS)
    banner.alpha_composite(mark, (tx + (tile - art_size) // 2, ty + (tile - art_size) // 2))
    font = load_banner_font(46)
    text = "Rete"
    tw = d.textlength(text, font=font)
    x = tx + tile + 18
    x = min(x, w - tw - 16)
    d.text((x, h / 2), text, font=font, fill=(255, 255, 255, 255), anchor="lm")
    out = RES / "drawable-xhdpi"
    out.mkdir(parents=True, exist_ok=True)
    banner.convert("RGB").save(out / "tv_banner.png")
    print("ok")


if __name__ == "__main__":
    main()
