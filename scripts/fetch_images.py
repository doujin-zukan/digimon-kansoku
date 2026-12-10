#!/usr/bin/env python3
"""公式カード画像の自前配信化（デジモンカード観測所）。

公開カード（価格が付いたカード）の画像をバンダイ公式サイトから
取得し、assets/card-img/<slug>.webp.b64 として保存する（他観測所
と同方式。生成器が .b64 を .webp に戻して dist へ配置する。
slug はガンダム方式: 小文字化し非英数字をハイフン化。例
BT27-103_p1 -> bt27-103-p1）。

公式画像は PNG（430x600）のため、解像度は落とさず WebP 変換で
ファイルサイズだけ圧縮する（quality=90、無加工の絵柄維持）。

再開可能: 既存ファイル（1KB超）があればスキップするので、再実行
すれば未取得分だけ取得する。data/selfhost_checked.txt にも処理済み
code を追記する。失敗は data/fetch_images_failed.txt に記録して
継続し、連続失敗が続いたら打ち切る（出典単位ガード）。

公式サーバーは初回一括取得時に5,215件付近でタイムアウト連発
（レート制限とみられる）したため、既定の並列は3。

使い方:
  fetch_images.py [--all] [--workers 3]
  fetch_images.py --start 1850 --count 1850   # 分割実行（code順）
  fetch_images.py --dry-run                   # 対象件数だけ表示
分割は対象リスト（code順）への start/count スライス。スライス内で
既存ファイルはスキップされるため、同じ範囲を再実行しても安全。
"""
import argparse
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
IMG_DIR = os.environ.get("KANSOKU_IMG_DIR") or os.path.join(
    BASE, "assets", "card-img")
CHECKED_PATH = os.path.join(BASE, "data", "selfhost_checked.txt")
FAILED_PATH = os.path.join(BASE, "data", "fetch_images_failed.txt")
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
        with open(encoding="utf-8", file=CHECKED_PATH) as f:
            return set(x.strip() for x in f if x.strip())
    return set()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true",
                    help="価格なしカードも含める（既定は価格付きのみ）")
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--start", type=int, default=0,
                    help="対象リスト（code順）の開始インデックス")
    ap.add_argument("--count", type=int, default=0,
                    help="この実行で処理する最大件数（0=最後まで）")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    db_path = os.environ.get("KANSOKU_DB") or os.path.join(
        BASE, "data", "kansoku.db")
    conn = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
    if args.all:
        rows = conn.execute(
            "SELECT code, image_url FROM cards "
            "WHERE image_url IS NOT NULL ORDER BY code").fetchall()
    else:
        rows = conn.execute(
            "SELECT code, image_url FROM cards "
            "WHERE image_url IS NOT NULL AND code IN "
            "(SELECT code FROM prices) ORDER BY code").fetchall()
    conn.close()
    print("targets total: %d" % len(rows), flush=True)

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

    end = args.start + args.count if args.count > 0 else len(rows)
    rows = rows[args.start:end]
    print("slice: start=%d count=%d -> %d rows"
          % (args.start, args.count, len(rows)), flush=True)

    os.makedirs(IMG_DIR, exist_ok=True)
    os.makedirs(os.path.dirname(CHECKED_PATH), exist_ok=True)
    checked = load_checked()
    todo = []
    skipped = 0
    for code, url in rows:
        path = os.path.join(IMG_DIR, slug(code) + ".webp.b64")
        if os.path.exists(path) and os.path.getsize(path) > 1000:
            skipped += 1
        else:
            todo.append((code, url))
    print("todo: %d (skipped existing %d)" % (len(todo), skipped),
          flush=True)
    if args.dry_run:
        print("dry-run: no fetch", flush=True)
        return 0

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
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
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
            if done % 200 == 0:
                print("progress: done=%d skipped=%d failed=%d (%.0f MB)"
                      % (done, skipped, failed, total_bytes / 1e6),
                      flush=True)
    checked_f.close()
    with open(FAILED_PATH, "w", encoding="utf-8") as f:
        for code in sorted(failed_names):
            f.write(code + "\n")
    print("DONE fetched=%d skipped=%d failed=%d total=%.1f MB"
          % (done, skipped, failed, total_bytes / 1e6), flush=True)
    if failed_names:
        print("FAILED_CODES: %s" % ",".join(failed_names[:100]),
              flush=True)
    # 一部でも取得できていれば成功扱い（コミットを止めない）。
    # 全滅（打ち切り含む）のときだけ失敗を返す。
    if done == 0 and failed > 0:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
