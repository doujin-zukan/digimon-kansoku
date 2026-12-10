#!/usr/bin/env python3
"""アイコン一式とヘッダーバナーを生成する（B案ガブモン、社長選択 2026-12-11）。

出力:
  assets/icon/{favicon.ico,favicon.png,icon-192.png,icon-512.png,
               icon-maskable-512.png,apple-touch-icon.png}.b64
  assets/header.webp.b64
  icon-candidates/header-preview.webp （社長確認用プレビュー）
方式は Pixel/Galaxy と同じ（リポジトリには .b64 で同梱）。
"""
import base64
import io
import os

from PIL import Image, ImageDraw, ImageFilter, ImageFont

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(BASE, "icon-candidates", "candidate-b-gabumon.webp")
FONT_BOLD = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"


def font(size):
    return ImageFont.truetype(FONT_BOLD, size, index=0)  # JP


def save_b64(img, path, fmt="PNG", **kw):
    buf = io.BytesIO()
    img.save(buf, fmt, **kw)
    data = buf.getvalue()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(base64.b64encode(data).decode())
    print(f"{os.path.relpath(path, BASE)}: {img.size} {len(data)} bytes")


def main():
    src = Image.open(SRC).convert("RGB")
    assert src.size[0] == src.size[1]
    # 角丸の外側の白を背景の橙で埋める（四隅からフラッドフィル）
    orange = src.getpixel((60, src.size[1] // 2))
    filled = src.copy()
    for xy in [(0, 0), (src.size[0] - 1, 0), (0, src.size[1] - 1),
               (src.size[0] - 1, src.size[1] - 1)]:
        ImageDraw.floodfill(filled, xy, orange, thresh=40)

    icon_dir = os.path.join(BASE, "assets", "icon")
    save_b64(filled.resize((512, 512), Image.LANCZOS),
             os.path.join(icon_dir, "favicon.png.b64"))
    save_b64(filled.resize((512, 512), Image.LANCZOS),
             os.path.join(icon_dir, "icon-512.png.b64"))
    save_b64(filled.resize((192, 192), Image.LANCZOS),
             os.path.join(icon_dir, "icon-192.png.b64"))
    save_b64(filled.resize((180, 180), Image.LANCZOS),
             os.path.join(icon_dir, "apple-touch-icon.png.b64"))
    # maskable: セーフゾーン確保のため 80% に縮小して橙地に置く
    mask = Image.new("RGB", (512, 512), orange)
    inner = filled.resize((410, 410), Image.LANCZOS)
    mask.paste(inner, (51, 51))
    save_b64(mask, os.path.join(icon_dir, "icon-maskable-512.png.b64"))
    # favicon.ico (16/32/48)
    ico = filled.resize((48, 48), Image.LANCZOS)
    buf = io.BytesIO()
    ico.save(buf, "ICO", sizes=[(16, 16), (32, 32), (48, 48)])
    with open(os.path.join(icon_dir, "favicon.ico.b64"), "w") as f:
        f.write(base64.b64encode(buf.getvalue()).decode())
    print(f"assets/icon/favicon.ico.b64: {len(buf.getvalue())} bytes")

    # ---- ヘッダーバナー 2240x1120（Galaxy形式）----
    W, H = 2240, 1120
    # 背景: 橙グラデーション（左上明るく右下濃く）＋薄い円
    bg = Image.new("RGB", (W, H), orange)
    grad = Image.linear_gradient("L").resize((W, H)).rotate(0)
    dark = Image.new("RGB", (W, H), (198, 96, 8))
    bg = Image.composite(dark, bg, grad.point(lambda v: int(v * 0.55)))
    deco = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dd = ImageDraw.Draw(deco)
    for (cx, cy, r, a) in [(1960, 120, 300, 36), (2140, 980, 380, 30),
                           (1180, 1060, 220, 26), (1080, 60, 150, 22)]:
        dd.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(255, 255, 255, a))
    bg = Image.alpha_composite(bg.convert("RGBA"), deco).convert("RGB")

    # 左: 角丸フレーム入りキャラ
    fx, fy, fs = 90, 120, 880
    frame = Image.new("RGBA", (fs, fs), (0, 0, 0, 0))
    char = filled.resize((fs, fs), Image.LANCZOS)
    mask_r = Image.new("L", (fs, fs), 0)
    ImageDraw.Draw(mask_r).rounded_rectangle([0, 0, fs - 1, fs - 1],
                                             radius=64, fill=255)
    frame.paste(char, (0, 0), mask_r)
    ImageDraw.Draw(frame).rounded_rectangle([3, 3, fs - 4, fs - 4],
                                            radius=64, outline=(255, 255, 255),
                                            width=7)
    bg.paste(frame, (fx, fy), frame)

    # 右: タイトル＋黄色ライン＋サブタイトル
    d = ImageDraw.Draw(bg)
    tx = 1080
    title = "デジモンカード"
    tf = font(215)
    while d.textlength(title, font=tf) > W - tx - 70:
        tf = font(tf.size - 5)
    ty = 300
    d.text((tx, ty), title, font=tf, fill=(255, 255, 255),
           stroke_width=6, stroke_fill=(120, 52, 0))
    line_y = ty + tf.size + 55
    d.rounded_rectangle([tx + 4, line_y, W - 90, line_y + 22], radius=11,
                        fill=(250, 204, 21))
    sub = "買取＆販売価格観測所"
    sf = font(128)
    while d.textlength(sub, font=sf) > W - tx - 70:
        sf = font(sf.size - 4)
    d.text((tx, line_y + 70), sub, font=sf, fill=(255, 255, 255),
           stroke_width=5, stroke_fill=(120, 52, 0))

    save_b64(bg, os.path.join(BASE, "assets", "header.webp.b64"),
             fmt="WEBP", quality=88)
    preview = os.path.join(BASE, "icon-candidates", "header-preview.webp")
    bg.save(preview, "WEBP", quality=88)
    print(f"preview: {preview}")


if __name__ == "__main__":
    main()
