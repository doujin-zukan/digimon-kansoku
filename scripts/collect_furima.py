#!/usr/bin/env python3
"""Yahoo!フリマ相場収集（デジカ・日次）。

対象は「いずれかの出典で現在価格が ¥10,000 以上」の型番（ベース）
を価格の高い順に最大300型番（高額帯中心。VMのIPでは429/切断が
多い既知問題があるため、取れた分だけでよい運用）。
検索は型番単位（カード名＋型番）で行い、集計は仕様（バリアント）
単位で行う。同定条件:
  - タイトルにカード名と型番を含む
  - 除外語（鑑定品・複数枚セット・デッキ売り・グッズ等）を含まない
  - 仕様マーカーで tier を判定（希少パラレル/★★/SP/箔押し=
    special、パラレル/★=parallel、無印=normal）し、絶対写像
    （normal/parallel=_p1/special=_p2）でバリアントを決める
  - レアリティ表記があればバリアントのレアリティと一致すること
  - 価格が参照価格（現在価格の最大）の 0.15〜3倍の範囲内
    （マーカー無しの高額仕様出品の誤付着防止）
統計を furima_stats に、中央値を prices(source='furima') に
change-only で記録する。429/切断が続いたらこの出典を打ち切る。
"""
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " \
     "(KHTML, like Gecko) Chrome/120 Safari/537.36 digimon-kansoku/0.1"
SEARCH = "https://paypayfleamarket.yahoo.co.jp/search/"
BACKOFFS = [30, 90]
MIN_TARGET_PRICE = 10000
MAX_TARGETS = 300

EXCLUDES = [
    "PSA", "BGS", "ARS", "鑑定", "完美品", "セット", "まとめ売り",
    "一括", "引退品", "未開封", "カートン", "プロキシ", "オリカ",
    "レプリカ", "複製品", "スリーブ", "プレイマット", "デッキ",
    "ストレイジ", "フィギュア", "アクリル", "キーホルダー", "ポスター",
    "Tシャツ", "ピンバッジ", "ステッカー", "ジャンボ", "大判",
    "4コン", "コンプリート", "BOX", "ボックス", "パック",
]
MULTI_RE = re.compile(r"([2-9]|\d{2,})\s*枚|[×xX]\s*[2-9]")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_util import norm_rarity  # noqa: E402
from db_io import store_price  # noqa: E402


def norm(s):
    s = unicodedata.normalize("NFKC", s or "").upper()
    return re.sub(r"[\s\-‐・/、,。.()（）【】\[\]]+", "", s)


EXCLUDES_N = [norm(x) for x in EXCLUDES]


def title_tier(title):
    t = unicodedata.normalize("NFKC", title)
    if any(k in t for k in ("希少パラレル", "★★", "星2", "特別仕様",
                            "箔押し", "ゴールド")):
        return "special"
    if re.search(r"(?<![A-Z])SP(?![A-Z])", t.upper()):
        return "special"
    if "パラレル" in t or "★" in t:
        return "parallel"
    return "normal"


def title_rarity(title):
    t = unicodedata.normalize("NFKC", title).upper()
    for rar in ("SEC", "UR", "SR"):
        if re.search(r"(?<![A-Z])%s(?![A-Z])" % rar, t):
            return rar
    for rar in ("R", "U", "C", "P"):
        if re.search(r"(?<![A-Z])%s(?![A-Z])" % rar, t):
            return rar
    return None


def search(keyword, state):
    url = SEARCH + urllib.parse.quote(keyword)
    attempt = 0
    read_retries = 0
    while True:
        req = urllib.request.Request(url, headers={
            "User-Agent": UA, "Accept-Language": "ja",
            "Accept-Encoding": "gzip"})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                raw = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    import gzip
                    raw = gzip.decompress(raw)
                h = raw.decode("utf-8", errors="ignore")
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return []
            if e.code == 429 and attempt < len(BACKOFFS):
                wait = BACKOFFS[attempt]
                attempt += 1
                state["rate_limited"] += 1
                print("furima: 429 for %r, backoff %ds" % (keyword, wait),
                      file=sys.stderr, flush=True)
                time.sleep(wait)
                continue
            raise
        except Exception:
            read_retries += 1
            if read_retries > 2:
                raise
            time.sleep(5 * read_retries)
            continue
    items = {}
    for im in re.finditer(
            r'\{"id":"(z\d+)","title":"((?:[^"\\]|\\.)*)","price":(\d+)', h):
        title = im.group(2)
        if "\\u" in title:
            title = title.encode().decode("unicode_escape", errors="ignore")
        items[im.group(1)] = (title, int(im.group(3)))
    return [(i, t, p) for i, (t, p) in items.items()]


def main():
    interval = 3.0
    if "--interval" in sys.argv:
        interval = float(sys.argv[sys.argv.index("--interval") + 1])
    max_targets = MAX_TARGETS
    if "--max-targets" in sys.argv:
        max_targets = int(sys.argv[sys.argv.index("--max-targets") + 1])
    conn = sqlite3.connect(DB_PATH)
    # 現在価格（出典ごとの直近）の最大が下限以上の型番を高い順に
    rows = conn.execute(
        "SELECT c.base_code, MAX(c.name), MAX(p.price) FROM cards c "
        "JOIN prices p ON p.code = c.code AND p.price IS NOT NULL "
        "AND p.date = (SELECT MAX(p2.date) FROM prices p2 "
        "              WHERE p2.code = p.code AND p2.source = p.source "
        "              AND p2.price IS NOT NULL) "
        "GROUP BY c.base_code HAVING MAX(p.price) >= ? "
        "ORDER BY MAX(p.price) DESC LIMIT ?",
        (MIN_TARGET_PRICE, max_targets)).fetchall()
    targets = [(r[0], r[1]) for r in rows]
    print("furima targets (base codes): %d" % len(targets), flush=True)
    # バリアント索引: base -> {finish: (code, rarity_norm, ref_price)}
    variants = {}
    for code, base, rar, finish in conn.execute(
            "SELECT code, base_code, rarity, finish FROM cards"):
        variants.setdefault(base, {})[finish] = [code, norm_rarity(rar), None]
    for code, price in conn.execute(
            "SELECT p.code, MAX(p.price) FROM prices p "
            "WHERE p.price IS NOT NULL AND p.date = "
            "(SELECT MAX(p2.date) FROM prices p2 WHERE p2.code = p.code "
            " AND p2.source = p.source AND p2.price IS NOT NULL) "
            "GROUP BY p.code"):
        base = code.split("_p")[0] if "_p" in code else code
        finish = "p" + code.rsplit("_p", 1)[1] if "_p" in code else "normal"
        if base in variants and finish in variants[base]:
            variants[base][finish][2] = price
    state = {"rate_limited": 0}
    stored = with_stats = 0
    consec_failures = 0
    aborted = False
    for base_code, name in targets:
        query = "%s %s" % (name, base_code)
        try:
            items = search(query, state)
            consec_failures = 0
        except Exception as e:  # noqa: BLE001
            print("furima search failed %r: %s" % (query, e),
                  file=sys.stderr, flush=True)
            items = None
            consec_failures += 1
            if consec_failures >= 3:
                aborted = True
                print("furima ABORTED: 検索失敗が %d 回連続したため"
                      "この出典の収集を打ち切ります" % consec_failures,
                      file=sys.stderr, flush=True)
                break
        time.sleep(interval)
        if not items:
            continue
        nbase = norm(base_code)
        nname = norm(name)
        buckets = {}
        for _id, title, price in items:
            nt = norm(title)
            if any(x in nt for x in EXCLUDES_N):
                continue
            if MULTI_RE.search(unicodedata.normalize("NFKC", title)):
                continue
            if nbase not in nt or nname not in nt:
                continue
            tier = title_tier(title)
            finish = {"normal": "normal", "parallel": "p1",
                      "special": "p2"}[tier]
            var = variants.get(base_code, {}).get(finish)
            if not var:
                continue
            code, rar_norm, ref = var
            trar = title_rarity(title)
            if trar and rar_norm and trar != rar_norm:
                continue
            if ref and not (ref * 0.15 <= price <= ref * 3):
                continue
            buckets.setdefault(code, []).append(price)
        for code, prices in buckets.items():
            prices.sort()
            n = len(prices)
            median = prices[n // 2] if n % 2 else \
                (prices[n // 2 - 1] + prices[n // 2]) // 2
            mean = sum(prices) // n
            conn.execute(
                "INSERT OR REPLACE INTO furima_stats VALUES (?,?,?,?,?,?)",
                (code, TODAY, mean, median, n, prices[0]))
            if store_price(conn, code, "furima", TODAY, median, None):
                stored += 1
            conn.execute("UPDATE cards SET last_seen=? WHERE code=?",
                         (TODAY, code))
            with_stats += 1
        conn.commit()
    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "furima", len(targets), stored,
         "targets>=%d yen max=%d; with_stats=%d; rate_limited=%d%s"
         % (MIN_TARGET_PRICE, max_targets, with_stats,
            state["rate_limited"],
            "; ABORTED consecutive-failures fail-fast" if aborted else "")))
    conn.commit()
    conn.close()
    print("DONE furima targets=%d with_stats=%d stored=%d "
          "rate_limited=%d%s"
          % (len(targets), with_stats, stored, state["rate_limited"],
             " ABORTED(consecutive-failures)" if aborted else ""),
          flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
