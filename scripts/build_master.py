#!/usr/bin/env python3
"""バンダイ公式カードリスト（digimoncard.com）からマスターを構築する。

- 全81区分（ブースター/スターター/リミテッド/プロモ系5区分）を
  1区分1リクエストで取得。詳細（型番・名前・レアリティ・入手情報）
  までポップアップ形式でインライン収録されている。
- カテゴリIDはリストページの選択肢から実行時に実測する
  （ハードコードしない）。区分ラベルから set_code を決める
  （【BT-27】->BT27、【ST-9】->ST9、【LM-08】->LM08、
  プロモ系5区分->PROMO）。
- code = 型番そのまま（通常版）/ 型番_p1 / 型番_p2（公式IDの
  _P1/_P2 を小文字化）。finish = normal/p1/p2。
- 同一 code が複数区分に現れる場合（実測8件程度）は1行に束ね、
  set_code は本弾（ブースター等）優先、set_name（入手情報）は
  全区分分を " / " で併記する（配布元違いの同定に使うため）。
  プロモ系の同一型番×同一仕様・配布元違いもこの方式で束ねる
  （価格出典側は入手情報ヒントで照合し、特定できなければ不採用）。
- ただし同一 code で名前・レアリティ・画像URLが違う行は、別
  バリアント（イラスト違い等）が同じ仕様マーカーに潰れている
  可能性として衝突扱いにする（2026-12-17 ホロカ hBP04-012-SR
  バリアント欠落の横展開PDCA）。無言で先勝ちマージせず、stderr
  警告＋runs note の dup_conflicts に件数を記録する。分離には
  新しい _pN の割り当て判断が要るため自動分離はしない。
- HTMLは data/raw/list_<id>.html にキャッシュし再開可能。
  --fresh でキャッシュを捨てて再取得する。
"""
import html as html_lib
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
RAW = os.path.join(BASE, "data", "raw")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120 Safari/537.36 digimon-kansoku/0.1"}
SITE = "https://digimoncard.com"
INTERVAL = 1.1
FAIL_FAST = 5  # 連続失敗でこの出典を打ち切る

SCHEMA = """
CREATE TABLE IF NOT EXISTS cards (
  code TEXT PRIMARY KEY,
  base_code TEXT NOT NULL,
  name TEXT NOT NULL,
  set_code TEXT NOT NULL,
  set_name TEXT,
  collector_number TEXT NOT NULL,
  rarity TEXT,
  finish TEXT NOT NULL DEFAULT 'normal',
  image_url TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_base ON cards(base_code);
CREATE INDEX IF NOT EXISTS idx_cards_set ON cards(set_code, collector_number);
CREATE TABLE IF NOT EXISTS prices (
  code TEXT NOT NULL,
  source TEXT NOT NULL,
  date TEXT NOT NULL,
  price INTEGER,
  stock INTEGER,
  PRIMARY KEY (code, source, date)
);
CREATE TABLE IF NOT EXISTS furima_stats (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  mean INTEGER,
  median INTEGER,
  count INTEGER NOT NULL,
  min INTEGER,
  PRIMARY KEY (code, date)
);
CREATE TABLE IF NOT EXISTS runs (
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched INTEGER NOT NULL,
  stored INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (date, source)
);
"""

OPTION_RE = re.compile(r'<option[^>]*value="(\d{6})"[^>]*>([^<]*)</option>')
POPUP_RE = re.compile(r'<div class="popupCol" id="([^"]+)">')
CARDNO_RE = re.compile(r'<li class="cardNo">\s*([^<]+?)\s*</li>')
RARITY_RE = re.compile(r'<li class="cardRarity">\s*([^<]+?)\s*</li>')
TITLE_RE = re.compile(r'<div class="cardTitle">(.*?)</div>', re.S)
IMG_RE = re.compile(r'<img src="([^"]*images/cardlist/card/[^"]+)"')
SOURCE_RE = re.compile(
    r'<dt class="cardInfoTit">入手情報</dt>\s*<dd class="cardInfoData">(.*?)</dd>',
    re.S)


def fetch(url, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=90) as r:
                return r.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 429):
                raise
            last = e
            time.sleep(2 * (i + 1))
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 * (i + 1))
    raise last


def clean(s):
    s = re.sub(r"<ul.*?</ul>", "", s or "", flags=re.S)
    s = re.sub(r"<[^>]+>", "", s)
    return re.sub(r"\s+", " ", html_lib.unescape(s)).strip()


def set_code_of(label):
    """区分ラベル -> set_code。プロモ系（【】なし）は PROMO。"""
    m = re.search(r"【([A-Z]+)-(\d+)】", label)
    if not m:
        return "PROMO"
    prefix, num = m.group(1), m.group(2)
    if prefix == "ST":
        return "ST%d" % int(num)      # ST1, ST9, ST26（ゼロ詰めなし）
    return "%s%02d" % (prefix, int(num))  # BT27, EX13, LM01, AD01, RB01


def split_code(official_id):
    """BT27-103_P2 -> (code, base, num, finish)"""
    m = re.match(r"^(.*?)(?:_P(\d+))?$", official_id)
    base = m.group(1)
    finish = "p" + m.group(2) if m.group(2) else "normal"
    code = base + ("_" + finish if finish != "normal" else "")
    num = base.split("-", 1)[1] if "-" in base else ""
    return code, base, num, finish


def parse_category(html):
    """ポップアップ単位で (公式ID, 型番, 名前, レアリティ, 入手情報,
    画像URL) を返す。"""
    out = []
    starts = [(m.start(), m.group(1)) for m in POPUP_RE.finditer(html)]
    for i, (pos, oid) in enumerate(starts):
        end = starts[i + 1][0] if i + 1 < len(starts) else len(html)
        block = html[pos:end]
        mno = CARDNO_RE.search(block)
        mrar = RARITY_RE.search(block)
        mtitle = TITLE_RE.search(block)
        mimg = IMG_RE.search(block)
        msrc = SOURCE_RE.search(block)
        img_url = None
        if mimg:
            img_url = urllib.request.urljoin(
                SITE + "/cards/", mimg.group(1)).split("?")[0]
        out.append((
            oid,
            clean(mno.group(1)) if mno else "",
            clean(mtitle.group(1)) if mtitle else "",
            clean(mrar.group(1)) if mrar else "",
            clean(msrc.group(1)) if msrc else "",
            img_url,
        ))
    return out


def main():
    fresh = "--fresh" in sys.argv
    os.makedirs(RAW, exist_ok=True)
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)

    top_cache = os.path.join(RAW, "list_top.html")
    if os.path.exists(top_cache) and not fresh:
        with open(top_cache, encoding="utf-8") as f:
            top_html = f.read()
    else:
        top_html = fetch(SITE + "/cards/")
        with open(top_cache, "w", encoding="utf-8") as f:
            f.write(top_html)
        time.sleep(INTERVAL)
    categories = [(int(cid), label.strip())
                  for cid, label in OPTION_RE.findall(top_html)]
    # カテゴリID形式が変わった場合に無言で取りこぼさないよう、
    # 【XX-n】ラベルなのに6桁IDで拾えなかった選択肢を検出する
    # （2026-12-13 PDCA、ラブカBP8 LLE欠落の横展開）
    missed_opts = [(v, label.strip()) for v, label in re.findall(
        r'<option[^>]*value="([^"]*)"[^>]*>([^<]*)</option>', top_html)
        if re.search(r"【[A-Z]+-\d+】", label)
        and not re.fullmatch(r"\d{6}", v)]
    if missed_opts:
        print("WARNING: category options not captured by OPTION_RE: %s"
              % (missed_opts,), file=sys.stderr, flush=True)
    categories.sort(key=lambda c: set_code_of(c[1]) == "PROMO")
    print("categories: %d" % len(categories), flush=True)
    if len(categories) < 50:
        print("ABORT: category list too small (%d)" % len(categories),
              flush=True)
        return 1

    variants = {}
    dup_notes = []
    dup_conflicts = []
    zero_cats = []
    no_rarity = 0
    total_rows = 0
    consec_fail = 0
    aborted = False
    for cid, label in categories:
        cache = os.path.join(RAW, "list_%d.html" % cid)
        if os.path.exists(cache) and not fresh:
            with open(cache, encoding="utf-8") as f:
                html = f.read()
        else:
            try:
                html = fetch("%s/cards/?search=true&category=%d"
                             % (SITE, cid))
            except Exception as e:  # noqa: BLE001
                consec_fail += 1
                print("category %d (%s) FAILED: %s (consec %d)"
                      % (cid, label, e, consec_fail), flush=True)
                if consec_fail >= FAIL_FAST:
                    aborted = True
                    print("ABORTED: 連続失敗 %d 回で打ち切り" % consec_fail,
                          flush=True)
                    break
                continue
            consec_fail = 0
            with open(cache, "w", encoding="utf-8") as f:
                f.write(html)
            time.sleep(INTERVAL)
        rows = parse_category(html)
        if not rows:
            # マークアップ変更等でカテゴリ丸ごと0件になっても
            # 気づけるよう警告＋runs記録する
            print("WARNING: category %d (%s) parsed 0 rows"
                  % (cid, label), file=sys.stderr, flush=True)
            zero_cats.append(str(cid))
        total_rows += len(rows)
        sc = set_code_of(label)
        for oid, cardno, name, rarity, source, img_url in rows:
            code, base, num, finish = split_code(oid)
            if cardno and cardno != base:
                note = ("ID/型番不一致 %s vs %s (%s)"
                        % (oid, cardno, label))
                dup_notes.append(note)
                dup_conflicts.append(note)
            if code in variants:
                v = variants[code]
                if source and source not in v["sources"]:
                    v["sources"].append(source)
                # 同一 code（型番＋仕様マーカー）でも名前・レアリティ・
                # 画像が違えば別バリアントの潰れを疑い、衝突として
                # 警告・記録する（入手情報だけの違いは従来どおり束ねる）
                diffs = []
                if v["name"] != name:
                    diffs.append("name %r != %r" % (v["name"], name))
                if (v["rarity"] or "") != (rarity or ""):
                    diffs.append("rarity %r != %r"
                                 % (v["rarity"], rarity))
                if (v["image_url"] or "") != (img_url or ""):
                    diffs.append("image %r != %r"
                                 % (v["image_url"], img_url))
                note = ("重複 %s: %s / %s (name=%s rarity=%s src=%s)"
                        % (code, v["label"], label, name, rarity, source))
                if diffs:
                    note += " CONFLICT " + "; ".join(diffs)
                    dup_conflicts.append(note)
                dup_notes.append(note)
                continue
            if not rarity:
                no_rarity += 1
            variants[code] = {
                "base": base, "name": name, "set_code": sc,
                "label": label, "num": num, "rarity": rarity,
                "finish": finish, "image_url": img_url,
                "sources": [source] if source else [label],
            }
        print("category %d [%s] %s: rows=%d unique_total=%d"
              % (cid, sc, label, len(rows), len(variants)), flush=True)

    for note in dup_notes:
        if note in dup_conflicts:
            print("WARNING: variant collision:", note,
                  file=sys.stderr, flush=True)
        else:
            print("NOTE", note, flush=True)

    conn = sqlite3.connect(DB_PATH)
    conn.executescript(SCHEMA)
    done = 0
    for code in sorted(variants):
        v = variants[code]
        set_name = " / ".join(v["sources"])
        conn.execute(
            "INSERT INTO cards VALUES (?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(code) DO UPDATE SET name=excluded.name, "
            "set_code=excluded.set_code, set_name=excluded.set_name, "
            "rarity=excluded.rarity, image_url=excluded.image_url, "
            "last_seen=excluded.last_seen",
            (code, v["base"], v["name"], v["set_code"], set_name,
             v["num"], v["rarity"] or None, v["finish"], v["image_url"],
             TODAY, TODAY))
        done += 1
    conn.commit()
    n = conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]
    nb = conn.execute(
        "SELECT COUNT(DISTINCT base_code) FROM cards").fetchone()[0]
    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "master", total_rows, done,
         "categories=%d variants=%d base=%d dups=%d dup_conflicts=%d "
         "zero_cats=%s no_rarity=%d missed_opts=%d%s"
         % (len(categories), n, nb, len(dup_notes),
            len(dup_conflicts),
            ",".join(zero_cats) or "none", no_rarity,
            len(missed_opts), " ABORTED" if aborted else "")))
    conn.commit()
    conn.close()
    print("DONE master rows=%d variants=%d base_codes=%d dup_notes=%d "
          "dup_conflicts=%d%s"
          % (total_rows, n, nb, len(dup_notes), len(dup_conflicts),
             " ABORTED" if aborted else ""), flush=True)
    return 1 if aborted else 0


if __name__ == "__main__":
    sys.exit(main())
