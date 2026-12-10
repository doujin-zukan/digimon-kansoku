#!/usr/bin/env python3
"""フルアヘッド買取（fullahead-buy.com）の収集（デジカ）。

買取表はJSアプリだが、裏側のJSON API（kintone連携プロキシ
fetchRecords.php, app=38）を通常HTTPで取得できる。APIトークンは
同サイトの公開JS（getProductRecords.js）内に埋め込まれている
ものを実行時に読み取って使う（このスクリプトには値を保持しない）。
デジカ分は ORGIN_CODE 接頭辞 digimoncg- で抽出する。
source = 'fullahead'。

注意: このVMから urllib でAPIを読むと IncompleteRead が多発する
（2026-12-10 実測、約64KBで切断）。curl --compressed では安定
するため、API取得は curl 経由で行う。

同定（実測 1,791件）: PRODUCT_NAME =
  [【パラレル】/【希少パラレル】/【プロモーション】/【AD-01】等の
   接頭辞] 型番 名前 レアリティ[★/★★] [【配布元】/【箔押し】等]
  ★=parallel、★★・希少パラレル・箔押し・スペシャルカード=special、
  【パラレル】=parallel、無印=normal。接頭辞・末尾の【】は配布元
  ヒントとして resolve に渡す（パラレル等の仕様語は除く）。
"""
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " \
     "(KHTML, like Gecko) Chrome/120 Safari/537.36 digimon-kansoku/0.1"
SITE = "https://fullahead-buy.com"
API = SITE + "/wp-content/themes/fullahead_purchasing/include/system/fetchRecords.php"
JS_URL = SITE + "/wp-content/themes/fullahead_purchasing/include/system/getProductRecords.js"
FIELDS = ["ORGIN_CODE", "PRODUCT_NAME", "PURCHASE_PRICE", "VALID_INVALID"]

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_util import build_index, resolve, norm_name  # noqa: E402
from db_io import store_price  # noqa: E402

CORE_RE = re.compile(
    r"^([A-Za-z]{1,4}\d*-[A-Za-z0-9]+)\s+(.+?)\s+"
    r"(C|U|R|SR|SEC|UR|P)(★{1,2})?$")
PREFIX_RE = re.compile(r"^【([^】]*)】")
SUFFIX_RE = re.compile(r"【((?:[^【】]|【[^】]*】)*)】\s*$")
IGNORE_TAGS = ("予約", "宅配便のみ", "プレバン限定", "60枚入り")


def parse_name(pname):
    """PRODUCT_NAME を (型番, 名前, レアリティ, tier, ヒント列,
    set_hint) に分解する。型番が無い商品（サプライ等）は None。"""
    s = unicodedata.normalize("NFKC", pname).strip()
    tier = None
    hints = []
    set_hint = None
    while True:
        m = PREFIX_RE.match(s)
        if not m:
            break
        tag = m.group(1).strip()
        if tag == "希少パラレル" or tag == "スペシャルカード":
            tier = "special"
        elif tag == "パラレル" or tag == "LM仕様":
            if tier is None:
                tier = "parallel"
        elif tag in IGNORE_TAGS:
            pass
        elif tag == "金枠":
            tier = "special"
        else:
            hints.append(tag)
            ms = re.fullmatch(r"(BT|EX|ST|LM|RB|AD)-?(\d{1,2})", tag)
            if ms:
                if ms.group(1) == "ST":
                    set_hint = "ST%d" % int(ms.group(2))
                else:
                    set_hint = "%s%02d" % (ms.group(1), int(ms.group(2)))
        s = s[m.end():].strip()
    while True:
        m = SUFFIX_RE.search(s)
        if not m:
            break
        tag = m.group(1).strip()
        if ("箔押し" in tag or tag in ("イラスト違い", "特別仕様")
                or "背景" in tag or "シルバー" in tag
                or "ゴールド" in tag):
            tier = "special"
        elif tag in IGNORE_TAGS:
            pass
        else:
            hints.append(tag)
        s = s[:m.start()].strip()
    m = CORE_RE.match(s)
    if not m:
        # 型番・名前・レアリティが空白なしで連結した表記や
        # レアリティ欠落表記へのフォールバック（名前照合で確定）
        m2 = re.match(r"^([A-Za-z]{1,4}\d*-[A-Za-z0-9]+)\s*(.+)$", s)
        if not m2 or "デジモンカードゲーム" in s:
            return None
        name = m2.group(2).strip()
        rarity = ""
        mr = re.search(r"\s(C|U|R|SR|SEC|UR|P)(★{1,2})?$", name)
        if mr:
            rarity = mr.group(1)
            name = name[:mr.start()].strip()
            if mr.group(2):
                tier = "special" if len(mr.group(2)) == 2 else "parallel"
        elif re.search(r"(SEC|SR|UR)$", name):
            rarity = re.search(r"(SEC|SR|UR)$", name).group(1)
            name = name[:-len(rarity)].strip()
        elif re.search(r"[CURP]$", name) and len(name) > 2:
            rarity = name[-1]
            name = name[:-1].strip()
        if tier is None:
            tier = "normal"
        return (m2.group(1).upper(), name, rarity, tier, hints, set_hint)
    if m.group(4):
        tier = "special" if len(m.group(4)) == 2 else "parallel"
    if tier is None:
        tier = "normal"
    return (m.group(1).upper(), m.group(2).strip(), m.group(3),
            tier, hints, set_hint)


def fetch_text(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8", errors="replace")


def get_token():
    js = fetch_text(JS_URL)
    m = re.search(r"fetchAllRecords\(\s*38,\s*`[^`]*`,\s*'([^']+)'", js)
    if not m:
        raise RuntimeError("api token not found in public JS")
    return m.group(1)


def fetch_json_curl(url, retries=4):
    last = None
    for i in range(retries):
        r = subprocess.run(
            ["curl", "-sS", "--compressed", "--max-time", "120",
             "-A", UA, "-H", "Accept: application/json", url],
            capture_output=True, timeout=150)
        if r.returncode == 0 and len(r.stdout) > 100:
            return json.loads(r.stdout.decode("utf-8"))
        last = "curl rc=%d bytes=%d %s" % (
            r.returncode, len(r.stdout), r.stderr[:200])
        time.sleep(3 * (i + 1))
    raise RuntimeError("fullahead API fetch failed: %s" % last)


def fetch_records(token):
    query = ('ORGIN_CODE like "digimoncg-" and PURCHASE_PRICE > 0 '
             'and VALID_INVALID in ("有効")')
    records = []
    last = -1
    pages = 0
    while True:
        pages += 1
        if pages > 30:
            raise RuntimeError(
                "fullahead pagination exceeded 30 pages; aborted")
        params = [("app", "38"), ("query", query), ("apiToken", token),
                  ("lastRecId", str(last))]
        for f in FIELDS + ["$id"]:
            params.append(("fields[]", f))
        url = API + "?" + urllib.parse.urlencode(params)
        data = fetch_json_curl(url)
        recs = data["json"]["records"]
        records.extend(recs)
        print("fullahead page %d: %d (total %d)"
              % (pages, len(recs), len(records)), flush=True)
        if len(recs) < 500:
            break
        last = max(int(x["$id"]["value"]) for x in recs)
        time.sleep(1.1)
    return records


def val(rec, key):
    v = rec.get(key)
    return v.get("value") if isinstance(v, dict) else v


def main():
    token = get_token()
    time.sleep(1.1)
    records = fetch_records(token)
    print("fullahead records (digimon):", len(records), flush=True)
    conn = sqlite3.connect(DB_PATH)
    idx = build_index(conn)
    stored = unmatched = unparsed = collision = 0
    reasons = {"no_base": 0, "name_mismatch": 0, "ambiguous": 0}
    samples = []
    seen_products = {}
    for rec in records:
        pname = (val(rec, "PRODUCT_NAME") or "").strip()
        try:
            price = int(str(val(rec, "PURCHASE_PRICE")).replace(",", ""))
        except (TypeError, ValueError):
            unparsed += 1
            continue
        parsed = parse_name(pname)
        if not parsed:
            unparsed += 1
            continue
        base_code, name, rarity, tier, hints, set_hint = parsed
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
                samples.append("UNMATCHED: %s (price=%d)" % (pname, price))
            continue
        prev = seen_products.get(code)
        if prev is not None and prev != pname:
            collision += 1
            if len(samples) < 30:
                samples.append("COLLISION: %s <- %r (kept %r) price=%d"
                               % (code, pname, prev, price))
            continue
        seen_products[code] = pname
        if store_price(conn, code, "fullahead", TODAY, price, None):
            stored += 1
        conn.execute("UPDATE cards SET last_seen=? WHERE code=?",
                     (TODAY, code))
    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "fullahead", len(records), stored,
         "unmatched=%d unparsed=%d collision=%d reasons=%s"
         % (unmatched, unparsed, collision, reasons)))
    conn.commit()
    conn.close()
    for s in samples:
        print(s, flush=True)
    print("DONE fullahead fetched=%d stored=%d unmatched=%d "
          "unparsed=%d collision=%d reasons=%s"
          % (len(records), stored, unmatched, unparsed, collision,
             reasons), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
