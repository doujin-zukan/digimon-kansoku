#!/usr/bin/env python3
"""公式カード画像の自前配信化（デジモンカード観測所）。

公開カード（価格が付いたカード）の画像をバンダイ公式サイトから
取得し、assets/card-img/<slug>.webp.b64 として保存する（他観測所
と同方式。生成器が .b64 を .webp に戻して dist へ配置する。
slug はガンダム方式: 小文字化し非英数字をハイフン化。例
BT27-103_p1 -> bt27-103-p1）。

公式画像は PNG（430x600）のため、解像度は落とさず WebP 変換で
ファイルサイズだけ圧縮する（quality=90、無加工の絵柄維持）。

再開可能: data/selfhost_checked.txt に処理済み code を追記する。
失敗が連続したら打ち切る（出典単位ガード）。

使い方: fetch_images.py [--all]  （既定は価格が付いたカードのみ）
"""
import base64
import io
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.request
import urllib.error

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DIR = os.path.join(BASE, "assets", "card-img")
CHECKED_PATH = os.path.join(BASE, "data", "selfhost_checked.txt")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120 Safari/537.36 digimon-kansoku/0.1"}
FAIL_FAST = 50  # 連続失敗で打ち切り


def slug(code):
    s = code.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s


def fetch_bytes(url, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404, 429):
                raise
            last = e
            time.sleep(2 * (i + 1))
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 * (i + 1))
    raise last


def to_webp(png_bytes):
    from PIL import Image
    img = Image.open(io.BytesIO(png_bytes))
    img.load()
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGBA" if "transparency" in img.info else "RGB")
    buf = io.BytesIO()
    img.save(buf, format="WEBP", quality=90, method=4)
    return buf.getvalue()


def load_checked():
    if os.path.exists(CHECKED_PATH):
        with open(CHECKED_PATH, encoding="utf-8") as f:
            return set(x.strip() for x in f if x.strip())
    return set()


def main():
    db_path = os.environ.get("KANSOKU_DB") or os.path.join(
        BASE, "data", "kansoku.db")
    all_cards = "--all" in sys.argv
    workers = 5
    if "--workers" in sys.argv:
        workers = int(sys.argv[sys.argv.index("--workers") + 1])
    conn = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
    if all_cards:
        rows = conn.execute(
            "SELECT code, image_url FROM cards "
            "WHERE image_url IS NOT NULL").fetchall()
    else:
        rows = conn.execute(
            "SELECT code, image_url FROM cards "
            "WHERE image_url IS NOT NULL AND code IN "
            "(SELECT code FROM prices)").fetchall()
    conn.close()
    print("targets: %d" % len(rows), flush=True)

    seen = {}
    collisions = []
    for code, _ in rows:
        s = slug(code)
        if s in seen and seen[s] != code:
            collisions.append((s, seen[s], code))
        seen[s] = code
    if collisions:
        print("SLUG COLLISIONS: %s" % collisions[:10], flush=True)
        return 1

    os.makedirs(IMG_DIR, exist_ok=True)
    os.makedirs(os.path.dirname(CHECKED_PATH), exist_ok=True)
    checked = load_checked()
    todo = []
    skipped = 0
    for code, url in rows:
        path = os.path.join(IMG_DIR, slug(code) + ".webp.b64")
        if code in checked and os.path.exists(path):
            skipped += 1
        else:
            todo.append((code, url))
    print("todo: %d (skipped %d)" % (len(todo), skipped), flush=True)

    abort = threading.Event()

    def fetch_one(item):
        code, url = item
        if abort.is_set():
            return code, None, "aborted"
        try:
            data = fetch_bytes(url)
            if len(data) < 1000 or data[:8] != b"\x89PNG\r\n\x1a\n":
                return code, None, "not a PNG (%d bytes)" % len(data)
            webp = to_webp(data)
        except Exception as e:  # noqa: BLE001
            return code, None, str(e)
        path = os.path.join(IMG_DIR, slug(code) + ".webp.b64")
        tmp = path + ".tmp.%d" % threading.get_ident()
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(base64.b64encode(webp).decode("ascii"))
        os.replace(tmp, path)
        return code, len(webp), None

    from concurrent.futures import ThreadPoolExecutor, as_completed
    done = failed = 0
    total_bytes = 0
    consec_fail = 0
    failed_names = []
    checked_f = open(CHECKED_PATH, "a", encoding="utf-8")
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futures = {ex.submit(fetch_one, it): it for it in todo}
        for fut in as_completed(futures):
            code, size, err = fut.result()
            if err:
                if err != "aborted":
                    print("FAILED %s: %s" % (code, err), flush=True)
                    failed += 1
                    failed_names.append(code)
                    consec_fail += 1
                    if consec_fail >= FAIL_FAST and not abort.is_set():
                        abort.set()
                        print("ABORTED: 連続失敗 %d 回で打ち切り"
                              % consec_fail, flush=True)
                continue
            consec_fail = 0
            total_bytes += size
            if code not in checked:
                checked_f.write(code + "\n")
                checked_f.flush()
                checked.add(code)
            done += 1
            if done % 500 == 0:
                print("progress: done=%d skipped=%d failed=%d (%.0f MB)"
                      % (done, skipped, failed, total_bytes / 1e6),
                      flush=True)
    checked_f.close()
    print("DONE fetched=%d skipped=%d failed=%d total=%.1f MB"
          % (done, skipped, failed, total_bytes / 1e6), flush=True)
    if failed_names:
        print("FAILED_CODES: %s" % ",".join(failed_names[:100]),
              flush=True)
    return 0 if failed == 0 else 2


if __name__ == "__main__":
    sys.exit(main())
