#!/usr/bin/env python3
"""PRICE BASE 買取目安APIの収集（デジカ・補助出典）。

WP REST API: /useful/wp-json/pb-price/v1/toreca?genre=42
（per_page=30固定、全ページ。2026-12-10 実測 1,022件・価格付き989件）
source = 'pricebase'。

同定: model（型番）＋rarity＋title内仕様表記。
  rarity: P-SR/SR-P/★SR/パラレル = parallel、SP/★★ = special
  title: 【パラレル】/(パラレル) = parallel、【希少パラレル】/
         【スペシャルカード】/(箔押し)/(パラレル/金箔押し)/
         【イラスト違い】 = special、【プロモーション】+【配布元】
  model が空のレコードは title がフルアヘッド形式
  （【希少パラレル】BT20-102 名前 SEC【箔押し】）のため
  collect_fullahead.parse_name で読み解く。
  pack はセットヒント（BT-20等）または配布元ヒント（弾名）として使う。
曖昧なものは推測で寄せず不採用（resolve の厳密判定）。
"""
import html as html_lib
import json
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.request
import urllib.error
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120 Safari/537.36 digimon-kansoku/0.1"}
API = "https://price-base.com/useful/wp-json/pb-price/v1/toreca"
FAIL_FAST = 5

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_util import build_index, resolve, norm_name  # noqa: E402
from db_io import store_price  # noqa: E402
from collect_fullahead import parse_name as parse_fullahead_name  # noqa: E402


def fetch_page(page, retries=3):
    url = "%s?genre=42&page=%d&per_page=30" % (API, page)
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 429):
                raise
            last = e
            time.sleep(2 * (i + 1))
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 * (i + 1))
    raise last


def rarity_tier(rarity):
    r = unicodedata.normalize("NFKC", rarity or "").upper()
    if "★★" in r or r == "SP":
        return "special"
    if "★" in r or r.startswith("P-") or r.endswith("-P") \
            or "パラレル" in r:
        return "parallel"
    return None


def parse_title(title, rarity):
    """title を (名前, tier, ヒント列) に分解する。"""
    s = unicodedata.normalize("NFKC", title).strip()
    tier = rarity_tier(rarity)
    hints = []
    # 接頭辞【...】
    while True:
        m = re.match(r"^【([^】]*)】\s*", s)
        if not m:
            break
        tag = m.group(1).strip()
        if tag in ("希少パラレル", "スペシャルカード"):
            tier = "special"
        elif tag == "パラレル":
            if tier is None:
                tier = "parallel"
        elif tag == "プロモーション":
            hints.append(tag)
        else:
            hints.append(tag)
        s = s[m.end():].strip()
    # 末尾【...】
    while True:
        m = re.search(r"【((?:[^【】]|【[^】]*】)*)】\s*$", s)
        if not m:
            break
        tag = m.group(1).strip()
        if "箔押し" in tag or tag in ("イラスト違い", "SP"):
            tier = "special"
        elif tag == "パラレル":
            if tier is None:
                tier = "parallel"
        elif tag == "プレバン限定":
            pass
        else:
            hints.append(tag)
        s = s[:m.start()].strip()
    # 末尾括弧注記（パラレル/金箔押し）等
    while s.endswith(")"):
        depth = 0
        start = None
        for i in range(len(s) - 1, -1, -1):
            if s[i] == ")":
                depth += 1
            elif s[i] == "(":
                depth -= 1
                if depth == 0:
                    start = i
                    break
        if start is None:
            break
        note = s[start + 1:-1].strip()
        parts = [x.strip() for x in note.split("/")]
        if any("パラレル" in x or "箔押し" in x or x in ("特別仕様", "SP")
               for x in parts):
            if any("箔押し" in x or x in ("特別仕様", "SP")
                   or "ゴールド" in x for x in parts):
                tier = "special"
            elif tier is None:
                tier = "parallel"
            for x in parts:
                if "パラレル" not in x and "箔押し" not in x \
                        and x not in ("特別仕様", "SP"):
                    hints.append(x)
            s = s[:start].rstrip()
        else:
            break
    if tier is None:
        tier = "normal"
    return s, tier, hints


def pack_hint(pack):
    """pack -> (set_hint, dist_hint)。"""
    if not pack:
        return None, None
    m = re.search(r"(BT|EX|ST|LM|RB|AD)-?(\d{1,2})", pack.upper())
    if m:
        if m.group(1) == "ST":
            return "ST%d" % int(m.group(2)), None
        return "%s%02d" % (m.group(1), int(m.group(2))), None
    return None, pack


def main():
    interval = 1.1
    items = []
    page = 1
    consec_fail = 0
    aborted = False
    while True:
        if page > 100:
            print("pricebase ABORTED: pagination exceeded 100 pages",
                  flush=True)
            aborted = True
            break
        try:
            data = fetch_page(page)
        except Exception as e:  # noqa: BLE001
            consec_fail += 1
            print("pricebase page %d FAILED: %s (consec %d)"
                  % (page, e, consec_fail), flush=True)
            if consec_fail >= FAIL_FAST:
                aborted = True
                print("pricebase ABORTED: 失敗 %d 回連続で打ち切り"
                      % consec_fail, flush=True)
                break
            time.sleep(interval)
            continue
        consec_fail = 0
        items.extend(data.get("items", []))
        print("pricebase page %d: total=%s fetched=%d"
              % (page, data.get("total"), len(items)), flush=True)
        if not data.get("has_more"):
            break
        page += 1
        time.sleep(interval)

    conn = sqlite3.connect(DB_PATH)
    idx = build_index(conn)
    stored = unmatched = unparsed = collision = 0
    reasons = {"no_base": 0, "name_mismatch": 0, "ambiguous": 0}
    samples = []
    seen_products = {}
    for item in items:
        price = item.get("price_numeric")
        if not price:
            unparsed += 1
            continue
        model = (item.get("model") or "").strip().upper()
        title = html_lib.unescape(item.get("title") or "")
        rarity = item.get("rarity") or ""
        set_hint, pack_dist = pack_hint(item.get("pack") or "")
        if model:
            base_code = model
            name, tier, hints = parse_title(title, rarity)
            if pack_dist:
                hints.append(pack_dist)
        else:
            parsed = parse_fullahead_name(title)
            if not parsed:
                unparsed += 1
                if len(samples) < 30:
                    samples.append("UNPARSED: %s" % title)
                continue
            base_code, name, rarity, tier, hints, fh_hint = parsed
            if fh_hint and not set_hint:
                set_hint = fh_hint
            if pack_dist:
                hints.append(pack_dist)
        # 無印表記なのに C/U/R で高額なものは、仕様マーカー欠落の
        # パラレル掲載とみなして不採用（監査: BT19-010 C 通常版に
        # 20,000円が付着。遊々亭買取の通常版C/U/R上限は600円）
        if tier == "normal" and rarity.upper() in ("C", "U", "R") \
                and int(price) >= 1000:
            unmatched += 1
            reasons["ambiguous"] += 1
            if len(samples) < 30:
                samples.append("UNMATCHED(normal-high): %s %s %s price=%s"
                               % (base_code, rarity, title, price))
            continue
        code = resolve(idx, base_code, name=name, rarity=rarity,
                       tier=tier, dist=hints or None, set_hint=set_hint)
        if not code:
            unmatched += 1
            if base_code not in idx:
                reasons["no_base"] += 1
            elif not any(norm_name(c[1]) == norm_name(name)
                         for c in idx[base_code]):
                reasons["name_mismatch"] += 1
            else:
                reasons["ambiguous"] += 1
            if len(samples) < 30:
                samples.append("UNMATCHED: %s %s %s tier=%s hints=%s "
                               "pack=%s price=%s"
                               % (base_code, rarity, title, tier, hints,
                                  item.get("pack"), price))
            continue
        ident = (base_code, rarity, title)
        prev = seen_products.get(code)
        if prev is not None and prev[0] != ident:
            # 同一バリアントの重複掲載（表記違い・古い価格が混在）。
            # 目安として最小価格を採用する（監査: 最大値先勝ちでは
            # EX13-016_p2 に販売価格の約2倍の目安が付着した）
            collision += 1
            if len(samples) < 30:
                samples.append("COLLISION: %s <- %r price=%s (kept min)"
                               % (code, ident, price))
            if int(price) >= prev[1]:
                continue
        seen_products[code] = (ident, int(price))
        if store_price(conn, code, "pricebase", TODAY, int(price), None):
            stored += 1
        conn.execute("UPDATE cards SET last_seen=? WHERE code=?",
                     (TODAY, code))
    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "pricebase", len(items), stored,
         "unmatched=%d unparsed=%d collision=%d reasons=%s%s"
         % (unmatched, unparsed, collision, reasons,
            " ABORTED" if aborted else "")))
    conn.commit()
    conn.close()
    for s in samples:
        print(s, flush=True)
    print("DONE pricebase fetched=%d stored=%d unmatched=%d "
          "unparsed=%d collision=%d reasons=%s%s"
          % (len(items), stored, unmatched, unparsed, collision,
             reasons, " ABORTED" if aborted else ""), flush=True)
    return 1 if aborted else 0


if __name__ == "__main__":
    sys.exit(main())
