#!/usr/bin/env python3
"""遊々亭（yuyu-tei.jp）の販売・買取価格の収集（デジカ・主出典）。

弾別一覧ページ（/sell/digi/s/<ver>、/buy/digi/s/<ver>）で一括取得
できることを実測済み（2026-12-10、BT20販売138件・買取62件）。
ver 一覧は一覧ページの検索フォーム（vers[]）から実行時に実測し、
取得できない場合は既知リストへフォールバックする。本弾系を先に、
プロモ系を後に処理する（同一バリアントへ別商品が寄った場合は
本弾版の価格を残し、衝突として数える）。

同定（実測）: alt="型番 レアリティ 名前(仕様注記)"
  通常版: レアリティそのまま・注記なし
  _p1:    レアリティに P- 接頭辞＋名前末尾 (パラレル)
  _p2:    (パラレル/特別仕様) または (パラレル/SP)（レアリティSP）
          ※ _p2 でも P- 接頭辞は付く（research の「付かない」は誤り）
  その他の末尾括弧は配布元ヒントとして扱う。
買取価格は <strong> の傷無し価格（<del> は旧価格）。販売は在庫数も
取る。source = 'yuyutei_sell' / 'yuyutei_buy'。
再開可能: data/raw/yuyutei_progress.json（--fresh で全件再取得）。
"""
import html as html_lib
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
import urllib.error
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
PROGRESS = os.path.join(BASE, "data", "raw", "yuyutei_progress.json")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120 Safari/537.36 digimon-kansoku/0.1"}
FAIL_FAST = 5  # アクセス拒否・失敗が連続したらこの出典を打ち切る

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_util import build_index, resolve, norm_name  # noqa: E402
from db_io import store_price  # noqa: E402

ALT_RE = re.compile(r'alt="([A-Za-z0-9\-]+) ([^"\s]+) ([^"]+)"')
PRICE_RE = re.compile(r"<strong[^>]*>\s*([\d,]+)\s*円")
STOCK_RE = re.compile(r"在庫\s*[:：]\s*(×|◯|(\d+)\s*点)")
TRAIL_PAREN_RE = re.compile(r"\(([^()]*)\)\s*$")
VERS_RE = re.compile(r'name="vers\[\]"[^>]*value="([^"]+)"')
LINK_RE = re.compile(r"/(?:sell|buy)/digi/card/([a-z0-9\-]+)/(\d+)")


class AccessDenied(Exception):
    """HTTP 401/403/429。リトライせず打ち切りカウンタ対象。"""


def fetch(url, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=90) as r:
                return r.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 429):
                raise AccessDenied("HTTP %d: %s" % (e.code, url)) from e
            last = e
            time.sleep(2 * (i + 1))
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 * (i + 1))
    raise last


def known_vers():
    vers = (["bt%02d" % i for i in range(1, 28)]
            + ["ex%02d" % i for i in range(1, 14)]
            + ["st%d" % i for i in range(1, 27)]
            + ["lm%02d" % i for i in range(1, 9)]
            + ["rb01", "ad01"]
            + ["promo-100", "promo-200", "promo-300", "promo-bt10",
               "promo-bt20", "promo-bt30", "promo-ex10", "promo-st10",
               "promo-rb10", "promo-lm10", "other-pr"])
    return vers


def sort_vers(vers):
    """本弾系を先、プロモ系を後（衝突時は本弾版を残す）。"""
    def key(v):
        promo = v.startswith("promo") or v == "other-pr"
        return (promo, v)
    return sorted(set(vers), key=key)


DIST_NOTE_WORDS = ("パック", "セット", "記念", "優勝", "参加", "付録",
                   "コレクション", "キャンペーン", "BOX", "PB-",
                   "大会", "イベント", "配布", "限定", "特典",
                   "バインダー", "デッキ", "カップ", "プロモ",
                   "店舗", "購入", "Ver", "VER", "シーズン", "SEASON",
                   "決勝", "入賞", "予選", "抽選", "景品", "コラボ",
                   "箔押し", "イラスト", "FEST", "EXPO", "版")
SETCODE_NOTE_RE = re.compile(r"^(BT|EX|ST|LM|RB|AD)\d+$")


def split_notes(name, rarity):
    """名前末尾の括弧注記を分解し (名前, tier, 配布元ヒント列)。
    tier: normal/parallel/special（配布区分内の相対順位）。
    (覚醒) 等のカード名自体の一部は注記として扱わない。"""
    import unicodedata
    name = unicodedata.normalize("NFKC", name)
    tier = None
    dists = []
    while True:
        # 末尾の括弧注記を入れ子対応で取り出す
        if not name.endswith(")"):
            break
        depth = 0
        start = None
        for i in range(len(name) - 1, -1, -1):
            if name[i] == ")":
                depth += 1
            elif name[i] == "(":
                depth -= 1
                if depth == 0:
                    start = i
                    break
        if start is None:
            if name.count(")") > name.count("("):
                name = name[:-1].rstrip()  # 余分な閉じ括弧を落として再試行
                continue
            break
        note = name[start + 1:-1].strip()
        parts = [x.strip() for x in note.split("/")]
        if any("パラレル" in x or x in ("特別仕様", "SP") for x in parts):
            if any(x in ("特別仕様", "SP") or "ゴールド" in x
                   for x in parts):
                tier = "special"
            elif tier is None:
                tier = "parallel"
            for x in parts:
                if "パラレル" not in x and x not in ("特別仕様", "SP"):
                    dists.append(x)
        elif SETCODE_NOTE_RE.match(note):
            dists.append(note)
        elif any(w in note for w in DIST_NOTE_WORDS):
            dists.append(note)
        else:
            break
        name = name[:start].rstrip()
    if rarity == "SP":
        tier = "special"  # (パラレル)注記付きでもSPは特別仕様
    if tier is None:
        if rarity == "SP":
            tier = "special"
        elif rarity.startswith("P-"):
            tier = "parallel"
        else:
            tier = "normal"
    return name, tier, dists


def set_hint_of(ver):
    """遊々亭 ver -> (set_hint, require_pool)。"""
    if ver.startswith("promo") or ver == "other-pr":
        return "PROMO", True
    m = re.match(r"^(bt|ex|lm)(\d+)$", ver)
    if m:
        return "%s%02d" % (m.group(1).upper(), int(m.group(2))), False
    if ver in ("rb01", "ad01"):
        return ver.upper(), False
    m = re.match(r"^st(\d+)$", ver)
    if m:
        return "ST%d" % int(m.group(1)), False
    return None, False


def parse_products(html, want_stock):
    """商品ブロックを (型番, レアリティ, 名前, tier, 配布元, 価格,
    在庫, 商品ID) で返す。"""
    out = []
    for block in html.split("card-product")[1:]:
        ma = ALT_RE.search(block)
        mp = PRICE_RE.search(block)
        if not ma or not mp:
            continue
        base_code = ma.group(1).upper()
        if "-" not in base_code:
            continue  # 広告バナー等の alt を除外
        rarity, raw_name = ma.group(2), html_lib.unescape(ma.group(3))
        name, tier, dists = split_notes(raw_name, rarity)
        price = int(mp.group(1).replace(",", ""))
        stock = None
        if want_stock:
            ms = STOCK_RE.search(block)
            if ms:
                if ms.group(1) == "×":
                    stock = 0
                elif ms.group(1) == "◯":
                    stock = None
                else:
                    stock = int(ms.group(2))
        ml = LINK_RE.search(block)
        pid = "%s/%s" % ml.groups() if ml else raw_name
        out.append((base_code, rarity, name, tier, dists or None,
                    price, stock, pid))
    return out


def load_progress():
    if os.path.exists(PROGRESS):
        with open(PROGRESS, encoding="utf-8") as f:
            return json.load(f)
    return {"done": [], "fetched": 0, "stored": 0, "unmatched": 0,
            "collision": 0}


def save_progress(p):
    os.makedirs(os.path.dirname(PROGRESS), exist_ok=True)
    tmp = PROGRESS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(p, f, ensure_ascii=False)
    os.replace(tmp, PROGRESS)


def main():
    interval = 1.1
    if "--interval" in sys.argv:
        interval = float(sys.argv[sys.argv.index("--interval") + 1])
    if "--fresh" in sys.argv and os.path.exists(PROGRESS):
        os.remove(PROGRESS)
    prog = load_progress()
    done = set(prog["done"])
    conn = sqlite3.connect(DB_PATH)
    idx = build_index(conn)

    # ver 一覧を実測（sell の既知弾ページの検索フォームから）
    vers = None
    try:
        html = fetch("https://yuyu-tei.jp/sell/digi/s/bt27")
        found = VERS_RE.findall(html)
        if len(found) >= 50:
            vers = sort_vers(found)
        time.sleep(interval)
    except Exception as e:  # noqa: BLE001
        print("yuyutei vers discovery failed: %s" % e, flush=True)
    if not vers:
        vers = sort_vers(known_vers())
        print("yuyutei vers: fallback known list", flush=True)
    print("yuyutei vers: %d" % len(vers), flush=True)

    fetched = prog["fetched"]
    stored = prog["stored"]
    unmatched = prog["unmatched"]
    collision = prog.get("collision", 0)
    reasons = {"no_base": 0, "name_mismatch": 0, "ambiguous": 0}
    samples = []
    seen_products = {"yuyutei_sell": {}, "yuyutei_buy": {}}
    consec_fail = 0
    aborted = False

    for kind in ("sell", "buy"):
        if aborted:
            break
        source = "yuyutei_sell" if kind == "sell" else "yuyutei_buy"
        for ver in vers:
            key = "%s:%s" % (kind, ver)
            if key in done:
                continue
            url = "https://yuyu-tei.jp/%s/digi/s/%s" % (kind, ver)
            try:
                html = fetch(url)
            except Exception as e:  # noqa: BLE001
                consec_fail += 1
                print("yuyutei %s FAILED: %s (consec %d)"
                      % (key, e, consec_fail), flush=True)
                if consec_fail >= FAIL_FAST:
                    aborted = True
                    print("yuyutei ABORTED: 失敗 %d 回連続で打ち切り"
                          % consec_fail, flush=True)
                    break
                time.sleep(interval)
                continue
            consec_fail = 0
            products = parse_products(html, kind == "sell")
            n_match = 0
            for (base_code, rarity, name, tier, dist, price, stock,
                 pid) in products:
                fetched += 1
                hint, require_pool = set_hint_of(ver)
                code = resolve(idx, base_code, name=name, rarity=rarity,
                               tier=tier, dist=dist, set_hint=hint,
                               require_pool=require_pool)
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
                        samples.append("UNMATCHED %s %s %s %s tier=%s "
                                       "dist=%s price=%d"
                                       % (key, base_code, rarity, name,
                                          tier, dist, price))
                    continue
                prev = seen_products[source].get(code)
                if prev is not None and prev != pid:
                    collision += 1
                    if len(samples) < 30:
                        samples.append("COLLISION %s %s <- %s (kept %s) "
                                       "price=%d"
                                       % (key, code, pid, prev, price))
                    continue
                seen_products[source][code] = pid
                if store_price(conn, code, source, TODAY, price,
                               stock if kind == "sell" else None):
                    stored += 1
                conn.execute("UPDATE cards SET last_seen=? WHERE code=?",
                             (TODAY, code))
                n_match += 1
            done.add(key)
            prog = {"done": sorted(done), "fetched": fetched,
                    "stored": stored, "unmatched": unmatched,
                    "collision": collision}
            save_progress(prog)
            conn.commit()
            print("yuyutei %s: products=%d matched=%d (done %d/%d)"
                  % (key, len(products), n_match, len(done),
                     len(vers) * 2), flush=True)
            time.sleep(interval)

    note = ("set-page bulk; unmatched=%d collision=%d reasons=%s"
            % (unmatched, collision, reasons))
    if aborted:
        note += "; ABORTED fail-fast"
    conn.execute("INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
                 (TODAY, "yuyutei", fetched, stored, note))
    conn.commit()
    conn.close()
    for s in samples:
        print(s, flush=True)
    print("DONE yuyutei fetched=%d stored=%d unmatched=%d collision=%d "
          "reasons=%s%s" % (fetched, stored, unmatched, collision,
                            reasons, " ABORTED" if aborted else ""),
          flush=True)
    return 1 if aborted else 0


if __name__ == "__main__":
    sys.exit(main())
