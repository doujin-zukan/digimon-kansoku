#!/usr/bin/env python3
"""マスター対応付けの共通ユーティリティ（デジモンカード観測所）。

同定は複合キー（型番＋カード名＋レアリティ＋仕様マーカー＋配布元）
で厳密に行う。名前が一致しないもの、仕様を一意に決められないもの
は不採用（高額仕様の価格が通常版へ付着する誤対応を防ぐ）。

公式仕様は _P1〜_P7 まで存在する（2026-12-10 実測。p3以降は
再録・別配布のバリアント）。出典側の仕様表記は配布区分内での
相対順位を表すため、tier（normal/parallel/special）として受け取り、
配布元・セットで絞った候補プール内での順位へ写像する:
  - プールに通常版がある場合: normal=通常版、parallel=最小のpN、
    special=2番目のpN（本弾の _p1/_p2 が典型）
  - プールに通常版が無い場合（再録プール）: normal=最小のpN
    （例 AD01再録 (AD01)）、parallel/special=最大のpN
    （例 (パラレル/AD01)・(ゴールドパラレル/AD01)）
  - プールが1件ならその1件（配布元が特定できている場合）
  - プールを絞れていない場合: normal=通常版、parallel=_p1、
    special=_p2 の絶対写像のみ許す
"""
import re
import unicodedata


def norm_rarity(s):
    """レアリティ正規化（NFKC・空白除去・大文字化・P-接頭辞/-P末尾除去）。"""
    if not s:
        return ""
    s = unicodedata.normalize("NFKC", str(s)).upper()
    s = re.sub(r"\s+", "", s)
    s = re.sub(r"^P-", "", s)
    s = re.sub(r"-P$", "", s)
    return s


def norm_name(s):
    """名前照合用正規化（NFKC、空白・中点・括弧・記号ゆれ除去）。"""
    if not s:
        return ""
    s = unicodedata.normalize("NFKC", str(s)).upper()
    # ひらがな->カタカナ（公式名の「べビドモン」等の表記ゆれ吸収）
    s = "".join(chr(ord(ch) + 0x60) if "ぁ" <= ch <= "ん" else ch
                for ch in s)
    s = s.replace("＆", "&")
    s = re.sub(r"[\s　・:：()（）\[\]【】!！?？|｜/／]+", "", s)
    return s


def dist_key(s):
    """配布元（入手情報）の照合キー。括弧の中身（【PB-23】等）は残し、
    空白・記号・ドットのゆれを吸収する。"""
    if not s:
        return ""
    s = unicodedata.normalize("NFKC", str(s)).upper()
    s = re.sub(r"\d{4}年\d{1,2}月", "", s)
    s = re.sub(r"開催|記念カード", "", s)
    s = re.sub(r"[\s　・:：/／()（）\[\]【】「」『』\-ー~〜.。、,'’‘`]+", "", s)
    return s


def build_index(conn):
    """base_code -> [(code, name, rarity_norm, finish, set_name,
    set_code)] の索引を作る。"""
    idx = {}
    for code, base, name, rar, finish, set_name, set_code in conn.execute(
            "SELECT code, base_code, name, rarity, finish, set_name, "
            "set_code FROM cards"):
        idx.setdefault(base, []).append(
            (code, name, norm_rarity(rar), finish, set_name, set_code))
    return idx


def _finish_rank(finish):
    return 0 if finish == "normal" else int(finish[1:])


# 配布元ヒントが「特殊な配布」を主張する語。これを含むヒントが候補の
# 入手情報のどれにも一致しない場合、その価格は特定できない別配布版
# のものとみなして不採用にする（ガンダム方式）。
_STRONG_DIST_WORDS = (
    "優勝", "入賞", "記念", "予選", "大会", "イベント", "プロモ",
    "キャンペーン", "限定", "特典", "来場", "参加賞", "上位",
    "TOP", "決勝", "配布", "抽選", "当選", "景品", "コラボ",
    "箔押し", "イラスト違い", "特別仕様", "ゴールド", "セット",
    "パック", "コレクション", "バインダー", "付録", "カップ",
    "SET", "BOX")


def _hint_is_strong(h):
    hn = unicodedata.normalize("NFKC", str(h)).upper()
    return any(w in hn for w in _STRONG_DIST_WORDS)


def _dist_score(cand, hint_keys, hints=()):
    """配布元ヒントと候補の入手情報の一致度（0=不一致）。
    セットコードトークンはヒント先頭または【】内にある場合のみ
    有効（「BT-20発売記念大会」のようなイベント名中の型番で
    本弾版に誤って一致させないため。監査で検出）。"""
    score = 0
    for h in hints:
        hn = unicodedata.normalize("NFKC", str(h)).upper()
        toks = re.findall(r"^(?:BT|EX|ST|LM|RB|AD)-?\d{1,2}", hn)
        toks += re.findall(r"【((?:BT|EX|ST|LM|RB|AD)-?\d{1,2})】", hn)
        for tok in toks:
            code = tok.replace("-", "")
            m = re.match(r"^(BT|EX|LM|RB|AD)(\d+)$", code)
            if m:
                code = "%s%02d" % (m.group(1), int(m.group(2)))
            if cand[5] == code:
                score = max(score, 4)
    ck = dist_key(cand[4])
    if not ck:
        return score
    for hk in hint_keys:
        if not hk:
            continue
        if ck == hk:
            score = max(score, 100)
        elif len(hk) >= 4 and hk in ck:
            score = max(score, len(hk))
        elif len(ck) >= 4 and ck in hk:
            score = max(score, len(ck))
        elif len(hk) >= 7 and len(ck) >= 7:
            # 文字bigramの重なり（例: アルティメットカップTOP4 と
            # アルティメットカップ入賞。優勝/参加賞のような末尾の
            # 区別語も重なりの差として効く）
            hb = set(hk[i:i + 2] for i in range(len(hk) - 1))
            cb = set(ck[i:i + 2] for i in range(len(ck) - 1))
            overlap = len(hb & cb)
            if overlap >= 6:
                score = max(score, overlap)
    return score


def _dist_matches(cand, hint_keys, hints=()):
    return _dist_score(cand, hint_keys, hints) > 0


def resolve(idx, base_code, name=None, rarity=None, tier=None,
            dist=None, set_hint=None, require_pool=False):
    """(型番, 名前, レアリティ, tier, 配布元ヒント, セットヒント) から
    バリアントを一意に決める。決められなければ None（不採用）。

    tier: 'normal' / 'parallel' / 'special' / None（仕様主張なし）
    set_hint: 'BT20' 等の set_code、または 'PROMO'。
    require_pool: True の場合、配布元・セットでプールを絞れなければ
      不採用（プロモ系ページ等、絶対写像が危険な出典用）。
    """
    orig = list(idx.get(base_code, []))
    if not orig:
        return None
    cands = list(orig)
    if name:
        nn = norm_name(name)
        named = [c for c in cands if norm_name(c[1]) == nn]
        if not named:
            return None
        cands = named
    rar = norm_rarity(rarity)
    if rar and rar != "SP":
        rc = [c for c in cands if c[2] == rar]
        if rc:
            cands = rc
        # 全候補と食い違う場合は出典側の表記差異として許容する
        # （例: 公式Pを出典がSRと表記。名前・仕様・配布元で決める）
    pool_restricted = False
    dist_matched = False
    hints = []
    if dist:
        hints = [dist] if isinstance(dist, str) else [d for d in dist if d]
    if hints:
        hint_keys = [dist_key(h) for h in hints]
        scored = [(c, _dist_score(c, hint_keys, hints)) for c in cands]
        best = max((sc for _c, sc in scored), default=0)
        matched = [c for c, sc in scored if sc == best and sc > 0]
        if matched:
            cands = matched
            pool_restricted = True
            dist_matched = True
        elif any(_hint_is_strong(h) for h in hints) and len(cands) > 1:
            return None
    if set_hint:
        sc = [c for c in cands if c[5] == set_hint]
        if sc:
            cands = sc
            pool_restricted = True
        elif require_pool and not pool_restricted:
            return None
    elif require_pool and not pool_restricted:
        return None

    if len(cands) == 1:
        only = cands[0]
        # パラレル主張の商品が通常版バリアントを指すことはない
        # （配布元が一致しても別仕様。例: 記念パックのパラレル版が
        # マスターに無い場合に通常版へ付着させない）
        if tier in ("parallel", "special") and only[3] == "normal":
            return None
        if not pool_restricted and tier == "normal" \
                and only[3] != "normal":
            return None
        return only[0]

    if tier is None:
        return None
    finishes = sorted(set(c[3] for c in cands), key=_finish_rank)
    if hints and not dist_matched and tier in ("parallel", "special"):
        parallels = [f for f in finishes if f != "normal"]
        if len(parallels) > 1:
            return None
    if not pool_restricted:
        want = {"normal": "normal", "parallel": "p1",
                "special": "p2"}[tier]
        fc = [c for c in cands if c[3] == want]
        if tier == "special" and len(fc) == 1:
            # _p2 が LM/プロモ再録で、本弾内パラレルが _p1 のみの場合、
            # 本弾のスペシャルカードは _p1 を指す（例 BT16-046。
            # 監査で _p2 への付着が販売価格の9倍逆転として検出）
            p1 = [c for c in cands if c[3] == "p1"]
            if p1 and fc[0][5] in ("PROMO",) or \
                    (p1 and fc[0][5].startswith("LM")):
                return p1[0][0]
        return fc[0][0] if len(fc) == 1 else None
    if "normal" in finishes:
        parallels = [f for f in finishes if f != "normal"]
        if tier == "normal":
            want = "normal"
        elif tier == "parallel":
            if not parallels:
                return None
            want = parallels[0]
        else:  # special
            if not parallels:
                return None
            # プール内のパラレルが1種だけならそれが特別仕様
            # （例: EX11-047 (パラレル/特別仕様) = _p1 のみ存在）
            want = parallels[1] if len(parallels) >= 2 else parallels[0]
    else:
        if tier == "normal":
            want = finishes[0]
        else:  # parallel / special は再録プールの上位仕様
            want = finishes[-1]
    fc = [c for c in cands if c[3] == want]
    return fc[0][0] if len(fc) == 1 else None
