// デジモンカード買取＆販売価格観測所 静的生成器
// 構成は既存観測所（ホーム/カード一覧/指数/ポートフォリオ）と
// 同型の自前実装。文言・デザインは自作。
// 入力: 公開DB（環境変数 KANSOKU_DB、既定 data/kansoku.db）
// 出力: site-build/dist/
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const BASE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(BASE, "site-build", "dist");
const SITE = "デジモンカード買取＆販売価格観測所";
const ORIGIN = "https://digimon.kurousagi-investor.com";
const INDEXNOW_KEY = "5bd188a3e426c670a7b760da9a716db0"; // IndexNow（Bing系への即時通知）用キー。<key>.txt として公開配信する前提の値で秘密情報ではない。

// AdSense差し込み口: 既定値はユニット「rabuka-top」（ラブカと共用）。
// 環境変数 ADSENSE_CODE（head内）/ ADSENSE_SLOT_HTML（main冒頭）で
// 上書き可能。"none" を指定すると無効化できる。
const DEFAULT_ADSENSE_CODE =
  `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-9549524315892885" crossorigin="anonymous"></script>`;
const DEFAULT_ADSENSE_SLOT_HTML =
  `<!-- rabuka-top -->\n<ins class="adsbygoogle" style="display:block" data-ad-client="ca-pub-9549524315892885" data-ad-slot="9533069498" data-ad-format="auto" data-full-width-responsive="true"></ins>\n<script>(adsbygoogle = window.adsbygoogle || []).push({});</script>`;
function adsenseEnv(name, fallback) {
  const v = process.env[name];
  if (v === "none") return "";
  return v || fallback;
}
const ADSENSE_CODE = adsenseEnv("ADSENSE_CODE", DEFAULT_ADSENSE_CODE);
const ADSENSE_SLOT_HTML =
  adsenseEnv("ADSENSE_SLOT_HTML", DEFAULT_ADSENSE_SLOT_HTML);

// 手動広告は1ページ4枠（2026-12-17 社長指示）: top＋mid1/mid2＋bottom。自動広告は維持。
function adSlotDiv(pos) {
  if (!ADSENSE_SLOT_HTML) return "";
  const html = ADSENSE_SLOT_HTML.replace(/<!--[^>]*-->/, `<!-- observatory-${pos} -->`);
  return `<div class="ad-slot ad-slot-${pos}">${html}</div>\n`;
}

// 手動広告4枠（2026-12-17 社長指示「観測所も本家並みに」）:
// main冒頭(top)＋本文中盤2枠(mid1/mid2)＋main末尾(bottom)。
// 中盤はscript外のセクション/表/リストの閉じタグ直後に入れる
// （script内文字列の見出しに当てない。2026-12-13比較ページバグの教訓）。
function withMidAds(body) {
  if (!ADSENSE_SLOT_HTML || body.length < 1800) return body;
  const scriptRanges = [];
  for (const m of body.matchAll(/<script[\s>][\s\S]*?<\/script>/g))
    scriptRanges.push([m.index, m.index + m[0].length]);
  const inScript = (i) => scriptRanges.some(([a, b]) => i >= a && i < b);
  const bounds = [];
  for (const m of body.matchAll(/<\/(?:section|table|ul|details)>|<h2[\s>]|<details[\s>]/g)) {
    const pos = m[0].startsWith("</") ? m.index + m[0].length : m.index;
    if (!inScript(m.index) && pos > body.length * 0.15 &&
        pos < body.length * 0.9) bounds.push(pos);
  }
  if (!bounds.length) return body;
  const pick = (frac) => bounds.reduce((best, b) =>
    Math.abs(b - body.length * frac) < Math.abs(best - body.length * frac)
      ? b : best, bounds[0]);
  const spots = [...new Set([pick(0.38), pick(0.68)])]
    .filter((s) => s > 0).sort((a, b) => b - a);
  let out = body;
  spots.forEach((s, i) => {
    out = out.slice(0, s) + "\n" +
      adSlotDiv(spots.length === 2 && i === 0 ? "mid2" : "mid1") + out.slice(s);
  });
  return out;
}


// レアリティの表示順（格の高い順）。デジカのレアリティ表記はそのまま使う。
const RARITY_ORDER = ["SEC", "UR", "SR", "SP", "R", "U", "C", "P"];
const rarityLabel = (r) => r || "—";
const INDEX_SIZE = 100; // デジモン指数の構成銘柄数（基準価格上位）

// 収録区分（set_code/set_name）。弾・区分名はDBの set_name を正とし、
// 無ければ set_code を表示する。並びは BT→EX→AD→RB→ST→LM→その他、
// 同系統内は番号の新しい順。
const SET_PREFIX_RANK = { BT: 0, EX: 1, AD: 2, RB: 3, ST: 4, LM: 5 };
function setSortKey(code) {
  const m = String(code || "").match(/^([A-Z]+)-?(\d+)?/);
  const rank = m && SET_PREFIX_RANK[m[1]] != null ? SET_PREFIX_RANK[m[1]] : 9;
  return [rank, -(m && m[2] ? Number(m[2]) : 0), String(code || "")];
}

const DB_PATH = process.env.KANSOKU_DB
  ? path.resolve(process.env.KANSOKU_DB)
  : path.join(BASE, "data", "kansoku.db");
const db = new DatabaseSync(DB_PATH, { readOnly: true });
const cards = db.prepare("SELECT * FROM cards").all();
const priceRows = db.prepare(
  "SELECT * FROM prices ORDER BY code, source, date").all();
const furimaRows = db.prepare(
  "SELECT * FROM furima_stats ORDER BY code, date").all();
const runs = db.prepare("SELECT * FROM runs ORDER BY date").all();

// ---------- デジカ カード属性の正規化 ----------
// series = set_code（URLキーは小文字）、card_code = 型番（code その
// もの。_p1/_p2 サフィックス込みで仕様まで一意）。
for (const c of cards) {
  c.series = String(c.set_code || "other").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  c.series_name = c.set_name || c.set_code || "その他";
  c.card_code = c.code;
  c.dist = "";
  c.variant = c.finish === "p1" ? "パラレル"
    : c.finish === "p2" ? "希少パラレル" : "";
  c.isBox = /BOX|ボックス/i.test(c.name || "") ||
    /^BOX/i.test(c.set_code || "");
}

const today = new Date(Date.now() + 9 * 3600 * 1000)
  .toISOString().slice(0, 10);
const firstDate = runs.length ? runs[0].date : today;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
              "'": "&#39;" }[c]));
}
function yen(n) {
  return n == null ? "—" : "¥" + n.toLocaleString("ja-JP");
}
function slug(code) {
  // デジカの code は {型番}[_pN] で一意。ファイル名・URL は小文字化し
  // 「_」を「-」に寄せる（公式画像ファイル名と同規則）。
  return String(code)
    .toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function raritySlug(r) {
  return r.toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "none";
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}
function addDays(date, n) {
  const d = new Date(Date.parse(date) + n * 86400000);
  return d.toISOString().slice(0, 10);
}
function dateRange(a, b) {
  const out = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------- 価格履歴の束ねと派生値 ----------
const SOURCES = ["yuyutei_sell", "yuyutei_buy", "fullahead",
  "pricebase", "furima"];
const byCode = new Map();
for (const c of cards) {
  byCode.set(c.code, {
    ...c,
    hist: Object.fromEntries(SOURCES.map((s) => [s, []])),
    fstats: [],
  });
}
for (const p of priceRows) {
  const c = byCode.get(p.code);
  if (c && c.hist[p.source]) c.hist[p.source].push(p);
}
for (const f of furimaRows) {
  const c = byCode.get(f.code);
  if (c) c.fstats.push(f);
}

function latest(hist) {
  return hist.length ? hist[hist.length - 1] : null;
}
// 価格 NULL 行（売り切れ等）を飛ばして直近の実価格行を返す。
function latestPriced(hist) {
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].price != null) return hist[i];
  }
  return null;
}
// 販売価格用：在庫 0 の行は「現在は在庫なし」であり、その価格を
// 現在価格として表示しない（全観測所共通ルール： 在庫0は販売価格
// を表示せず、直近の在庫あり価格＋記録日を出す）。在庫数が不明
// （NULL）の行は価格ありとして扱う。
function latestInStock(hist) {
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].price != null && hist[i].stock !== 0) return hist[i];
  }
  return null;
}
// 変化記録方式のため、任意日の価格は「その日以前の最終記録」で引く
function valueAt(hist, date) {
  let v = null;
  for (const h of hist) {
    if (h.date <= date) v = h.price;
    else break;
  }
  return v;
}
function changePct(hist, days) {
  if (!hist.length) return null;
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const past = valueAt(hist, addDays(today, -days));
  if (past == null || past === 0) return null;
  if (hist[0].date > addDays(today, -days)) return null; // 観測期間不足
  return (cur - past) / past * 100;
}

// トレンド補充専用の変動率（2026-12-10 PDCA）: changePct は観測期間が
// days に満たないと常に null を返すため、週間補充（chg7）は観測開始から
// 7日間一度も効かず、その間は価格変化の記録があってもトレンド欄が
// 「記録され次第表示」のプレースホルダに戻り続けた（社長指摘）。
// 期間不足のときだけ、最初の記録価格（観測開始時点）を基準にした
// 変動率で補う。通常の chg7（カードページの7日変動バッジ等）は
// 従来どおり changePct のまま変えない。
function changePctFill(hist, days) {
  if (!hist.length) return null;
  if (hist[0].date <= addDays(today, -days)) return changePct(hist, days);
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const first = hist.find((h) => h.price != null);
  if (!first || !first.price) return null;
  if (first.date >= latest(hist).date) return null; // 比較できる2時点が無い
  return (cur - first.price) / first.price * 100;
}
function weightedAvg(hist) {
  if (!hist.length) return null;
  let sum = 0, days = 0;
  for (let i = 0; i < hist.length; i++) {
    const end = i + 1 < hist.length ? hist[i + 1].date : today;
    const d = Math.max(1, daysBetween(hist[i].date, end) +
      (i + 1 === hist.length ? 1 : 0));
    if (hist[i].price != null) { // 価格なし期間は加重に含めない
      sum += hist[i].price * d;
      days += d;
    }
  }
  return days ? Math.round(sum / days) : null;
}
// 判定・変動の基準履歴（販売価格→フリマ相場→実買取→買取目安）
function baseHist(card) {
  if (card.hist.yuyutei_sell.length) return card.hist.yuyutei_sell;
  if (card.hist.furima.length) return card.hist.furima;
  if (card.hist.fullahead.length) return card.hist.fullahead;
  if (card.hist.yuyutei_buy.length) return card.hist.yuyutei_buy;
  return card.hist.pricebase;
}
function baseSrc(card) {
  if (card.hist.yuyutei_sell.length) return "yuyutei_sell";
  if (card.hist.furima.length) return "furima";
  if (card.hist.fullahead.length) return "fullahead";
  if (card.hist.yuyutei_buy.length) return "yuyutei_buy";
  return "pricebase";
}
const SRC_LABEL = {
  yuyutei_sell: "販売価格（遊々亭）",
  yuyutei_buy: "買取価格（遊々亭）",
  fullahead: "買取価格（フルアヘッド）",
  pricebase: "買取目安（PRICE BASE）",
  furima: "フリマ相場（中央値）",
};
const SHOP_LABEL = {
  yuyutei_sell: "遊々亭",
  yuyutei_buy: "遊々亭", fullahead: "フルアヘッド",
  pricebase: "PRICE BASE",
};
function judge(card) {
  const src = baseSrc(card);
  const hist = baseHist(card);
  if (!hist.length) return { key: "none", label: "", src };
  const days = daysBetween(card.first_seen, today) + 1;
  const cur = latest(hist).price;
  // 現在価格が NULL（売り切れ等で価格なし）のときは判定しない
  if (cur == null) return { key: "none", label: "", src };
  const min = Math.min(...hist.filter((h) => h.price != null && h.price > 0)
    .map((h) => h.price));
  if (days < 14) {
    return { key: "pending", label: "観測中", src, days, cur, min,
      reason: `観測${days}日目。買い時判定は観測14日経過後から表示します。` };
  }
  const dist = min > 0 ? (cur - min) / min * 100 : 0;
  let key, label;
  if (dist <= 5) { key = "buy"; label = "買い時（最安圏）"; }
  else if (dist <= 15) { key = "fair"; label = "まずまず"; }
  else if (dist <= 30) { key = "wait"; label = "様子見"; }
  else { key = "high"; label = "高値圏"; }
  return { key, label, src, days, cur, min, dist,
    reason: `史上最安${yen(min)}との距離は+${dist.toFixed(1)}%です。` };
}

for (const c of byCode.values()) {
  c.furima = latest(c.hist.furima);
  // 販売： 店別（在庫あり直近）と最安
  c.sellYuyu = latestInStock(c.hist.yuyutei_sell);
  c.sellYuyuNow = latest(c.hist.yuyutei_sell);
  const sellCand = [
    { src: "yuyutei_sell", row: c.sellYuyu },
  ].filter((x) => x.row);
  c.sellBest = sellCand.length
    ? sellCand.reduce((a, b) => (b.row.price < a.row.price ? b : a))
    : null;
  // 買取： 店別（実買取）と最高、買取目安
  c.buyYuyu = latest(c.hist.yuyutei_buy);
  c.buyFull = latest(c.hist.fullahead);
  c.buyPb = latest(c.hist.pricebase);
  const buyCand = [
    { src: "yuyutei_buy", row: c.buyYuyu },
    { src: "fullahead", row: c.buyFull },
  ].filter((x) => x.row);
  c.buyReal = buyCand.length
    ? buyCand.reduce((a, b) => (b.row.price > a.row.price ? b : a))
    : null;
  c.fstat = c.fstats.length ? c.fstats[c.fstats.length - 1] : null;
  c.judge = judge(c);
  const bh = baseHist(c);
  c.chg1 = changePct(bh, 1);
  c.chg7 = changePct(bh, 7);
  c.chg7f = changePctFill(bh, 7); // トレンド補充専用（期間不足時は開始時点比）
  c.chg30 = changePct(bh, 30);
  c.basePrice = c.sellBest?.row.price ?? c.furima?.price ??
    c.buyReal?.row.price ?? c.buyPb?.price ?? 0;
}
// 表示・合計用の買取価格は、実買取（フルアヘッド・遊々亭の最高値）
// を優先し、無い場合だけ買取目安（PRICE BASE）を使う
// （2026-12-08 社長決定、全観測所共通）。
const buyOf = (c) => c.buyReal
  ? { price: c.buyReal.row.price, date: c.buyReal.row.date,
      src: c.buyReal.src }
  : (c.buyPb ? { price: c.buyPb.price, date: c.buyPb.date,
                 src: "pricebase" } : null);
const buyLabel = (c) => c.buyReal
  ? `買取価格（${SHOP_LABEL[c.buyReal.src]}）`
  : "買取目安（PRICE BASE）";
const sellLabel = (c) => c.sellBest
  ? `販売価格（${SHOP_LABEL[c.sellBest.src]}）` : "販売価格";

// 市況解説文（2026-12-11 社長承認、ホロカ実装 be51ddc と同仕様）:
// 価格データからテンプレートで自動生成する。文章量を増やして自動
// 広告のページ内ディスプレイを差し込まれやすくし、検索インデックス
// の材料も増やすのが目的。実データがある項目だけで文を組み立て、
// 無い項目の文は出さない。派生数値（増減率・差額・比率）はここで
// 機械的に計算する。価格はカードページの表示値（販売＝sellBest＝
// 在庫あり直近の最安、買取＝buyOf＝実買取最高→買取目安）と一致させる。
function marketCommentary(c) {
  const sents = [];
  const introParts = [];
  if (c.set_name || c.set_code) introParts.push(`${esc(c.series_name)}収録`);
  if (c.rarity) introParts.push(`レアリティ${esc(c.rarity)}`);
  if (c.variant) introParts.push(`${esc(c.variant)}仕様`);
  if (introParts.length) {
    sents.push(`${esc(c.name)}（${esc(c.card_code)}）は${introParts.join("、")}のカードです。`);
  }
  const sellDisp = c.sellBest?.row.price ?? null;
  if (sellDisp != null) {
    const sellRow = c.sellBest.row;
    const label = sellLabel(c);
    const outOfStock = c.sellYuyuNow &&
      (c.sellYuyuNow.price == null || c.sellYuyuNow.stock === 0);
    if (outOfStock) {
      sents.push(`在庫があった${sellRow.date}時点の${label}は${yen(sellDisp)}で、現在は在庫がありません。`);
    } else {
      sents.push(`${label}は${sellRow.date}記録で${yen(sellDisp)}です。`);
    }
  }
  // 価格推移（販売価格の在庫あり記録が2時点以上ある場合のみ。
  // 在庫0行の価格は表示価格に使わないため推移の基準にも含めない）
  const priced = c.hist.yuyutei_sell
    .filter((h) => h.price != null && h.stock !== 0);
  if (priced.length >= 2) {
    const cur = priced[priced.length - 1];
    let past = null, period = "";
    for (const days of [30, 7]) {
      const target = addDays(cur.date, -days);
      if (priced[0].date <= target) {
        const v = valueAt(priced, target);
        if (v != null && v > 0) { past = v; period = `直近${days}日`; break; }
      }
    }
    if (past == null && priced[0].date < cur.date && priced[0].price > 0) {
      past = priced[0].price;
      period = `観測開始（${priced[0].date}）から現在まで`;
    }
    if (past != null) {
      const pct = (cur.price - past) / past * 100;
      const pctAbs = Math.abs(pct).toFixed(1);
      if (pct >= 5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%上昇しており、相場は強含みです。`);
      } else if (pct > 0.5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な上昇となっています。`);
      } else if (pct <= -5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%下落しており、相場は弱含みです。`);
      } else if (pct < -0.5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な下落となっています。`);
      } else {
        sents.push(`${period}の価格は${yen(past)}から${yen(cur.price)}で、大きな変動はなく横ばいです。`);
      }
    }
  }
  // 買取との比較（販売価格が無いカードは買取価格だけを述べる）
  const buy = buyOf(c);
  if (buy?.price != null) {
    const buyLbl = buy.src === "pricebase"
      ? "買取目安（PRICE BASE）" : `買取価格（${SHOP_LABEL[buy.src]}）`;
    if (sellDisp == null) {
      sents.push(`${buyLbl}は${buy.date}記録で${yen(buy.price)}です。`);
    } else if (buy.price < sellDisp) {
      const ratio = Math.round(buy.price / sellDisp * 100);
      sents.push(`${buyLbl}は${yen(buy.price)}で、販売価格との差は${yen(sellDisp - buy.price)}（買取は販売価格の約${ratio}%）です。`);
    } else if (buy.price > sellDisp) {
      sents.push(`${buyLbl}は${yen(buy.price)}で、販売価格を上回っています。`);
    } else {
      sents.push(`${buyLbl}は${yen(buy.price)}で、販売価格と同額です。`);
    }
  }
  // フリマ相場（枠が余る場合のみ）
  if (sents.length < 4 && c.fstat && c.fstat.count > 0 &&
      c.fstat.median != null) {
    sents.push(`Yahoo!フリマでは出品${c.fstat.count}件、出品価格の中央値は${yen(c.fstat.median)}です。`);
  }
  if (sents.length < 2) return "";
  return `<h2>市況解説</h2>\n<p>${sents.slice(0, 4).join("")}</p>\n`;
}

// 価格判定（2026-12-12 社長指示）: カードページで価格を入力すると、
// 記録と比べて割高・割安を判定する。判定はクライアント側JS
// （assets/app.js）で完結し、必要な価格データは生成時に
// data-* 属性としてページへ埋め込む。実データがある項目だけを
// 埋め込み、無い項目は表示しない。使える記録が皆無のカードは
// 判定できない旨だけを表示する。
// 過去30日平均: 販売価格（在庫あり記録）の日数加重平均。窓は直近の
// 在庫あり記録日から過去30日で、観測が30日に満たない場合は
// 観測日数を併記する（表示側）。1日分だけでは販売最安と同額に
// なり重複するため出さない。
function sellAvg30(c) {
  const priced = c.hist.yuyutei_sell
    .filter((h) => h.price != null && h.stock !== 0);
  if (!priced.length) return null;
  const end = priced[priced.length - 1].date;
  const winStart = addDays(end, -29);
  const start = priced[0].date > winStart ? priced[0].date : winStart;
  const days = daysBetween(start, end) + 1;
  if (days < 2) return null;
  let sum = 0;
  for (const d of dateRange(start, end)) sum += valueAt(priced, d);
  return { price: Math.round(sum / days), days, end };
}
function priceCheckerHtml(c) {
  const sell = c.sellBest ? {
    price: c.sellBest.row.price, date: c.sellBest.row.date,
    label: `販売最安（${SHOP_LABEL[c.sellBest.src]}）`,
    out: !!(c.sellYuyuNow &&
      (c.sellYuyuNow.price == null || c.sellYuyuNow.stock === 0)),
  } : null;
  const avg = sellAvg30(c);
  const buy = buyOf(c);
  const furima = (c.fstat && c.fstat.count > 0 && c.fstat.median != null)
    ? { price: c.fstat.median, count: c.fstat.count, date: c.fstat.date }
    : null;
  if (!sell && !avg && !buy && !furima) {
    return `<h2>この価格は割高？割安？</h2>\n<div class="panel muted">判定に使える価格記録がまだないため、このカードは割高・割安を判定できません。</div>\n`;
  }
  // 判定の基準価格は販売最安を優先し、無ければフリマ中央値。
  // どちらも無い（買取のみ）場合は基準を埋め込まず、表示側で
  // 「判定はできません」と出して買取との距離だけを示す。
  const ref = sell ? { price: sell.price, label: "販売最安" }
    : furima ? { price: furima.price, label: "フリマ中央値" } : null;
  const buyLbl = c.buyReal
    ? `最高買取価格（${SHOP_LABEL[c.buyReal.src]}）`
    : "買取目安（PRICE BASE）";
  const attrs = [];
  if (ref) attrs.push(`data-ref="${ref.price}" data-ref-label="${esc(ref.label)}"`);
  if (sell) attrs.push(`data-sell="${sell.price}" data-sell-label="${esc(sell.label)}" data-sell-date="${sell.date}"${sell.out ? ` data-sell-out="1"` : ""}`);
  if (avg) attrs.push(`data-avg="${avg.price}" data-avg-days="${avg.days}" data-avg-end="${avg.end}"`);
  if (buy) attrs.push(`data-buy="${buy.price}" data-buy-label="${esc(buyLbl)}" data-buy-date="${buy.date}"`);
  if (furima) attrs.push(`data-furima="${furima.price}" data-furima-count="${furima.count}" data-furima-date="${furima.date}"`);
  return `<h2>この価格は割高？割安？</h2>
<div class="panel price-check" data-price-check ${attrs.join(" ")}>
<p class="muted small" style="margin-top:0">気になる価格を入力すると、当観測所の記録（販売最安・過去30日平均・買取価格など）と比べて割高・割安を判定します。判定はこの端末内だけで行われ、入力した価格は送信されません。</p>
<div class="pc-form"><label for="pc-input">価格（円）</label><input id="pc-input" class="pc-input" type="text" inputmode="numeric" autocomplete="off" placeholder="例：5000"><button class="btn" type="button" data-pc-btn>判定する</button></div>
<div class="pc-result" data-pc-result aria-live="polite"></div>
</div>
`;
}

// ---------- 自前配信画像の解決 ----------
// 画像は assets/card-img/<slug>.webp.b64 が存在するものだけ
// 自前配信する。slug は code 小文字化＋「_」→「-」（fetch_images.py
// の命名規則、ガンダム方式）。無いカードは画像なし表示とし、公開・
// 一覧から除外しない（型番＋仕様の複合キーで対応付けるため code
// 全体を使う）。
for (const c of byCode.values()) {
  const slug = String(c.code).toLowerCase().replace(/_/g, "-");
  const local = `/assets/card-img/${slug}.webp`;
  c.image_url = fs.existsSync(path.join(BASE, local + ".b64")) ? local : null;
}

// 公開対象は「価格データが付いたカード」のみ（全観測所共通の
// 公開条件、2026-12-07 社長決定：金額しきい値なしで全部公開し、
// 価格が皆無のカードだけ非公開）。
const pubs = [...byCode.values()].filter((c) =>
  Object.values(c.hist).some((h) => h.some((r) => r.price != null)) ||
  c.fstats.length > 0);
// BOX商品は /box/ のみに掲載し、ランキング・一覧・指数・検索には出さない。
const nonBox = pubs.filter((c) => !c.isBox);
const boxCards = pubs.filter((c) => c.isBox);

// ---------- 品質ガード（PDCA 2026-12-07、全観測所共通） ----------
// (1) 画像なし公開カードはトップのランキング/トレンド/新着欄から
//     除外する（カードページ自体はプレースホルダのまま残す）。
// (2) 売り切れダミー価格（¥99,999 等のセンチネル価格）と
//     「販売 < 買取」の異常を検出して警告する。
// プレースホルダ画像URLは「画像あり」と扱わない（PDCA 2026-12-09）。
const PLACEHOLDER_IMG_RE = /coming[-_]?soon|no[-_]?image|placeholder/i;
for (const c of pubs) {
  if (c.image_url && PLACEHOLDER_IMG_RE.test(c.image_url)) {
    c.image_url = null;
  }
  c.hasImage = !!(c.image_url && String(c.image_url).trim());
}
const imagelessPubs = pubs.filter((c) => !c.hasImage);
const isSentinelPrice = (p) => p != null && /^9{5,}$/.test(String(p));
const sentinelHits = [];
const inversionHits = [];
for (const c of pubs) {
  const lat = {};
  for (const [src, h] of Object.entries(c.hist)) {
    const p = latest(h)?.price;
    if (p != null) lat[src] = p;
  }
  for (const [src, p] of Object.entries(lat)) {
    if (isSentinelPrice(p)) {
      sentinelHits.push(`${c.code} [${src}] センチネル価格 ¥${p.toLocaleString()}`);
    }
  }
  // 逆転判定は「販売価格（最安・在庫あり）」と買取各店で行う
  const sellP = c.sellBest?.row.price;
  if (sellP != null) {
    for (const s of ["yuyutei_buy", "fullahead", "pricebase"]) {
      if (lat[s] != null && lat[s] > sellP) {
        inversionHits.push(
          `${c.code} 販売価格（最安） ¥${sellP.toLocaleString()} < 買取[${s}] ¥${lat[s].toLocaleString()}` +
          (lat[s] >= sellP * 2 ? "（大幅逆転）" : ""));
      }
    }
  }
}
const severeHits = [...sentinelHits,
  ...inversionHits.filter((l) => l.includes("（大幅逆転）"))];
// 同一カードの重複掲載の検出（PDCA 2026-12-07）: 同一
// (型番ベース, レアリティ, 仕様) が2レコード化すると、ランキング
// で同じカードが2行出る。データ側の寄せ漏れをビルド時に可視化する。
const dupGroups = new Map();
for (const c of pubs) {
  const k = `${c.base_code}|${c.rarity}|${c.finish}`;
  if (!dupGroups.has(k)) dupGroups.set(k, []);
  dupGroups.get(k).push(c.code);
}
const dupHits = [...dupGroups.entries()]
  .filter(([, v]) => v.length > 1)
  .map(([k, v]) => `${k}: ${v.join(", ")}`);
// バリアント衝突ガード（PDCA 2026-12-17、ホロカ hBP04-012-SR
// イラスト違いバリアントが型番＋レアリティ主キーで潰れた件の横展開）:
// デジモンの主キーは code＝型番＋仕様マーカー（_p1〜_p7）で、
// 同一型番・同一レアリティでも仕様ごとに別レコードになる。生成側では
// 全カード（非公開含む）を対象に、code が base_code＋finish から
// 導出できること、(base_code, finish) と URL/画像 slug が一意なことを
// 検査する。DB投入前の潰れ自体は生成側では見えないため、同一 code で
// 名前・レアリティ・画像が違う行の検出は build_master.py 側が担う。
const variantHits = [];
{
  const byBaseFinish = new Map();
  const bySlug = new Map();
  for (const c of cards) {
    const expect = c.finish === "normal"
      ? c.base_code : `${c.base_code}_${c.finish}`;
    if (c.code !== expect) {
      variantHits.push(
        `code導出不一致 ${c.code} (base=${c.base_code} finish=${c.finish} name=${c.name})`);
    }
    const bk = `${c.base_code}|${c.finish}`;
    if (!byBaseFinish.has(bk)) byBaseFinish.set(bk, []);
    byBaseFinish.get(bk).push(c.code);
    const s = slug(c.code);
    if (!bySlug.has(s)) bySlug.set(s, []);
    bySlug.get(s).push(c.code);
  }
  for (const [k, v] of byBaseFinish) {
    if (v.length > 1) variantHits.push(`同一型番・同一仕様に複数code ${k}: ${v.join(", ")}`);
  }
  for (const [k, v] of bySlug) {
    if (v.length > 1) variantHits.push(`slug衝突 ${k}: ${v.join(", ")}`);
  }
}
console.log(`[品質ガード] 画像なし公開カード: ${imagelessPubs.length} 件 / センチネル価格: ${sentinelHits.length} 件 / 販売<買取: ${inversionHits.length} 件（うち大幅逆転 ${severeHits.length - sentinelHits.length} 件） / 重複カード: ${dupHits.length} 件 / バリアント衝突: ${variantHits.length} 件`);
if (imagelessPubs.length || severeHits.length || inversionHits.length || dupHits.length || variantHits.length) {
  const guardLines = [];
  if (imagelessPubs.length) {
    guardLines.push(`画像なし公開カード ${imagelessPubs.length} 件（トップ欄から除外）: ` +
      imagelessPubs.map((c) => c.code).join(", "));
  }
  for (const l of dupHits) guardLines.push(`重複カード（要対応）: ${l}`);
  for (const l of variantHits) guardLines.push(`バリアント衝突（要対応）: ${l}`);
  for (const l of severeHits) guardLines.push(`価格異常（要対応）: ${l}`);
  if (inversionHits.length) {
    guardLines.push(`販売<買取 ${inversionHits.length} 件: ` + inversionHits.join(" / "));
  }
  for (const l of guardLines) {
    if (!l.startsWith("販売<買取")) console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        guardLines.map((l) => `- ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

console.log(`[画像] 公開カードの自前配信画像あり: ${pubs.filter((c) => c.hasImage).length} 件 / 画像なし: ${imagelessPubs.length} 件`);

const seriesGroups = new Map();
for (const c of nonBox) {
  if (!seriesGroups.has(c.series)) seriesGroups.set(c.series, []);
  seriesGroups.get(c.series).push(c);
}
const seriesList = [...seriesGroups.entries()]
  .map(([key, members]) => ({
    key, members, name: members[0].series_name || key,
    code: members[0].set_code,
  }))
  .sort((a, b) => {
    const ka = setSortKey(a.code), kb = setSortKey(b.code);
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2].localeCompare(kb[2]);
  });

// カード一覧プルダウン用に表示名が同一の収録区分を1選択肢へまとめる
// （同名重複の除去。2026-12-16 ホロカ指摘の横展開、ラブカ方式）。
const seriesOptionGroups = [];
{
  const byName = new Map();
  for (const p of seriesList) {
    if (!byName.has(p.name)) {
      const g = { name: p.name, keys: [] };
      byName.set(p.name, g);
      seriesOptionGroups.push(g);
    }
    byName.get(p.name).keys.push(p.key);
  }
}

const rarityGroups = new Map();
for (const c of nonBox) {
  const r = c.rarity || "—";
  if (!rarityGroups.has(r)) rarityGroups.set(r, []);
  rarityGroups.get(r).push(c);
}
const rarityList = [...rarityGroups.entries()].sort((a, b) => {
  const ia = RARITY_ORDER.indexOf(a[0]);
  const ib = RARITY_ORDER.indexOf(b[0]);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
});

const recordDays = daysBetween(firstDate, today) + 1;
const todayStored = runs.filter((r) => r.date === today)
  .reduce((s, r) => s + r.stored, 0);

// ---------- 指数 ----------
// デジモン指数: 基準日（観測開始日）の基準価格上位100種を固定
// バスケットとし、各銘柄の価格比（当日価格/基準日価格）の単純
// 平均×100。基準日=100。価格は基準履歴を使う。
function buildIndex(members, baseDate) {
  const dates = dateRange(baseDate, today);
  const series = dates.map((date) => {
    let sum = 0, n = 0;
    for (const m of members) {
      const v = valueAt(m.hist, date);
      if (v != null && m.basePrice > 0) { sum += v / m.basePrice; n++; }
    }
    return { date, value: n ? Math.round(sum / n * 10000) / 100 : null, n };
  });
  return series;
}
function selectIndexMembers(baseDate) {
  return [...nonBox]
    .map((c) => { const h = baseHist(c); return { card: c, hist: h,
                   basePrice: valueAt(h, baseDate) }; })
    .filter((m) => m.basePrice != null)
    .sort((a, b) => b.basePrice - a.basePrice)
    .slice(0, INDEX_SIZE);
}
// 応急処置（2026-12-10 社長承認）: 基準日（runs最古）時点で価格が
// 存在するカードが無くバスケットが空になる場合に限り、prices の
// 最古日を実質の基準日として読み替えてバスケットを選定する。
// 価格誤対応監査の「全削除→再収集」で prices の最古日が基準日より
// 後ろにずれたケースへの対処。通常ケース（基準日に価格がある場合）
// では indexBaseDate === firstDate となり、動作は従来と同一。
let indexBaseDate = firstDate;
let indexMembers = selectIndexMembers(indexBaseDate);
if (!indexMembers.length) {
  let earliest = null;
  for (const c of nonBox) {
    const first = baseHist(c).find((h) => h.price != null);
    if (first && (earliest == null || first.date < earliest)) {
      earliest = first.date;
    }
  }
  if (earliest && earliest > firstDate) {
    indexBaseDate = earliest;
    indexMembers = selectIndexMembers(indexBaseDate);
    console.log(`[指数] ⚠ 基準日フォールバック発動: 基準日 ${firstDate} 時点の価格が全カードに無いため、最古の価格日 ${indexBaseDate} を実質の基準日として読み替えました（構成銘柄 ${indexMembers.length} 件）`);
  }
}
const indexSeries = buildIndex(indexMembers, indexBaseDate);
const indexNow = latest(indexSeries.filter((s) => s.value != null));
const indexPrev = indexSeries.length > 1
  ? indexSeries[indexSeries.length - 2] : null;

// ---------- 姉妹サイト相互リンク（2026-12-07 社長承認、2026-12-08 拡張） ----------
// リンクはメニュー（navHtml）にのみ置く（2026-12-08 社長指示）。
const SISTER_SITES = [
  { key: "rabuka", name: "ラブカ買取＆販売価格観測所", url: "https://rabuka.kurousagi-investor.com/", desc: "ラブライブ！カードゲーム（ラブカ）の販売価格・買取価格を毎日記録" },
  { key: "horoka", name: "ホロカ買取＆販売価格観測所", url: "https://horoka.kurousagi-investor.com/", desc: "ホロライブ オフィシャルカードゲーム（ホロカ）の販売価格・買取価格を毎日記録" },
  { key: "aikatsu", name: "アイカツ買取＆販売価格観測所", url: "https://aikatsu.kurousagi-investor.com/", desc: "アイカツカードの買取価格・フリマ相場を毎日記録" },
  { key: "aipri", name: "アイプリ買取＆販売価格観測所", url: "https://aipri.kurousagi-investor.com/", desc: "アイプリカードの買取価格・フリマ相場を毎日記録" },
  { key: "motorola", name: "モトローラ買取＆販売価格観測所", url: "https://motorola.kurousagi-investor.com/", desc: "モトローラ製スマートフォンの買取価格・販売価格を毎日記録" },
  { key: "digimon", name: "デジモンカード買取＆販売価格観測所", url: "https://digimon.kurousagi-investor.com/", desc: "デジモンカードゲームの買取価格・販売価格を毎日記録" },
  { key: "honke", name: "黒うさぎの秘密のアトリエ", url: "https://kurousagi-investor.com/", desc: "運営者の本家ブログ。資産運用とセミリタイアの記録" },
  { key: "poikatsu", name: "ポイ活ラボ", url: "https://poikatsu-lab.blog/", desc: "ポイ活のお得な紹介プログラムを横断比較するサイト" },
];

// ---------- レイアウト ----------
const CSS = `
.ad-slot{margin:18px 0;text-align:center;overflow:hidden;max-width:100%}\n.ad-slot ins.adsbygoogle{max-width:100%}\n*{box-sizing:border-box}
body{margin:0;font-family:"Hiragino Kaku Gothic ProN","Hiragino Sans",Meiryo,sans-serif;color:#1c2534;background:#f5f8fd;line-height:1.65}
a{color:#1d4ed8;text-decoration:none}
a:hover{text-decoration:underline}
header{background:#fff;border-bottom:1px solid #cfdef3}
.header-inner{max-width:1080px;margin:0 auto;padding:10px 16px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.site-title{font-size:19px;font-weight:800;color:#1c2534;white-space:nowrap}
.site-title a{color:#1c2534}
.site-title .accent{color:#2563eb}
.hero{max-width:1600px;margin:0 auto;line-height:0}
.hero img{width:100%;height:auto;display:block}
nav.main{display:flex;gap:4px;flex-wrap:wrap}
nav.main a{color:#3c4657;font-size:14px;font-weight:600;padding:6px 12px;border-radius:999px}
nav.main a:hover{background:#eff6ff;text-decoration:none}
nav.main a.active{background:#2563eb;color:#fff}
nav.main .nav-sep{flex-basis:100%;border-top:1px solid #cfdef3;margin:6px 0 2px}
nav.main .nav-subhead{flex-basis:100%;font-size:11px;font-weight:700;color:#94a3b8;letter-spacing:.1em;padding:2px 12px 0}
nav.main a.nav-text{border-radius:10px}
.menu-btn{display:none;margin-left:auto;background:#fff;border:1px solid #cfdef3;border-radius:10px;color:#3c4657;font-size:18px;line-height:1;padding:8px 13px;cursor:pointer;font-family:inherit}
main{max-width:1080px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:24px;margin:6px 0 12px;line-height:1.4}
h2{font-size:18px;margin:30px 0 12px;display:flex;align-items:center;gap:8px}
h2::before{content:"";width:5px;height:20px;background:#2563eb;border-radius:3px}
.hero-panel{background:linear-gradient(135deg,#eff6ff,#fff7ed);border:1px solid #a8c6f0;border-radius:16px;padding:26px 24px;margin-bottom:8px}
.hero-panel h1{font-size:28px;margin:0 0 8px}
.hero-panel p{margin:0;color:#475569;max-width:720px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(138px,1fr));gap:12px;margin-top:20px}
.stat{background:#fff;border:1px solid #dbe7f8;border-radius:12px;padding:12px 16px}
.stat .num{font-size:24px;font-weight:800;color:#1d4ed8;line-height:1.2}
.stat .label{font-size:12px;color:#64748b}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(248px,1fr));gap:12px}
.hscroll{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding:0 16px;margin:0 -16px;padding:2px 16px 10px;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.hscroll::-webkit-scrollbar{display:none}
.hscroll>.card{flex:none;scroll-snap-align:start}
.hscroll-cards>.card{width:min(232px,60vw)}
.hscroll-packs>.card{width:min(190px,52vw)}
.more-link{margin-left:auto;font-size:13px;font-weight:600;white-space:nowrap}
.card{background:#fff;border:1px solid #cfdef3;border-radius:12px;padding:14px 16px;box-shadow:0 1px 3px rgba(30,58,138,.06)}
.card .name{font-weight:700;font-size:15px;line-height:1.45}
.card .code{font-size:11px;color:#94a3b8;font-family:monospace}
.card-top{display:flex;gap:10px;align-items:flex-start}
.card-main{min-width:0;flex:1}
.thumb{width:54px;height:76px;object-fit:cover;border-radius:6px;background:#edf3fc;border:1px solid #dbe7f8;flex:none}
.thumb-l{width:80px;height:113px;object-fit:cover;border-radius:8px;background:#edf3fc;border:1px solid #dbe7f8;flex:none}
.thumb-s{width:32px;height:45px;object-fit:cover;border-radius:4px;background:#edf3fc;border:1px solid #dbe7f8;vertical-align:middle;margin-right:8px}
.thumb-xs{width:20px;height:28px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:5px}
.ph{display:inline-flex;align-items:center;justify-content:center;color:#93a7c9;font-size:10px;text-align:center;line-height:1.3}
.card-photo{width:190px;max-width:62vw;height:auto;border-radius:10px;border:1px solid #cfdef3;background:#edf3fc}
span.card-photo.ph{height:268px;font-size:12px;vertical-align:top}
.chip{display:inline-block;background:#eff6ff;color:#1d4ed8;border-radius:999px;padding:1px 9px;font-size:11px;margin:5px 4px 0 0}
.chip.rarity{background:#2563eb;color:#fff;font-weight:700}
.chip.series{background:#e2e8f0;color:#3c4657}
.price-row{display:flex;justify-content:space-between;align-items:baseline;margin-top:7px;font-size:13px;color:#475569}
.price-row b{font-size:17px;color:#1c2534}
.chg{font-size:12px;font-weight:700;border-radius:6px;padding:1px 7px;white-space:nowrap}
.chg.up{background:#fee2e2;color:#b91c1c}
.chg.down{background:#dbeafe;color:#1d4ed8}
.chg.flat{background:#f1f5f9;color:#64748b}
.ptag{display:inline-block;background:#ede9fe;color:#5b21b6;border-radius:6px;padding:1px 6px;font-size:11px;font-weight:700;white-space:nowrap}
.badge{display:inline-block;border-radius:6px;padding:1px 8px;font-size:12px;font-weight:700;background:#e2e8f0;color:#3c4657}
.badge.buy{background:#dcfce7;color:#166534}
.badge.fair{background:#fef9c3;color:#854d0e}
.badge.wait{background:#ffedd5;color:#9a3412}
.badge.high{background:#fee2e2;color:#991b1b}
.rank-badge{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;background:#e2e8f0;color:#3c4657;font-weight:800;font-size:13px;margin-right:8px;vertical-align:middle}
.rank-badge.r1{background:#2563eb;color:#fff}
.rank-badge.r2{background:#cbd5e1;color:#3c4657}
.rank-badge.r3{background:#93c5fd;color:#1e3a8a}
table{border-collapse:collapse;width:100%;background:#fff;font-size:14px;border-radius:12px;overflow:hidden}
@media(max-width:720px){table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}} /* 2026-12-10 文字バグ点検: スマホ幅で表が画面外へはみ出し文字が切れるのを防ぐ */
th,td{border-bottom:1px solid #dbe7f8;padding:8px 10px;text-align:left;vertical-align:middle}
th{background:#eff6ff;font-size:12px;color:#64748b}
.muted{color:#64748b;font-size:13px}
.small{font-size:12px}
.panel{background:#fff;border:1px solid #cfdef3;border-radius:12px;padding:16px}
.controls{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}
.controls input[type=search]{flex:1 1 240px;padding:10px 12px;font-size:16px;border:1px solid #cfdef3;border-radius:10px;background:#fff}
.controls select{padding:10px;font-size:14px;border:1px solid #cfdef3;border-radius:10px;background:#fff}
.btn{display:inline-block;background:#2563eb;color:#fff;font-weight:700;border:none;border-radius:10px;padding:9px 18px;font-size:14px;cursor:pointer}
.btn:hover{background:#1d4ed8;text-decoration:none}
.btn.ghost{background:#fff;color:#1d4ed8;border:1px solid #2563eb}
.btn.mylist-on{background:#1e3a8a;color:#fff}
.big-price{font-size:30px;font-weight:800;line-height:1.2}
.hero-price{background:#fff;border:2px solid #2563eb;border-radius:12px;padding:14px 16px;line-height:1.6}
.hero-price .big-price{line-height:1.25}
.undo-bar{background:#1f2937;color:#fff;border-radius:10px;padding:10px 12px;margin:10px 0;display:flex;justify-content:space-between;gap:12px;align-items:center;line-height:1.5}
.undo-bar button{background:#fff;border:0;border-radius:8px;padding:6px 12px;cursor:pointer;font-family:inherit}
.search-input{width:100%;font-size:16px;padding:10px 12px;border:1px solid #cfdef3;border-radius:10px;background:#fff}
.price-check{border-color:#a8c6f0}
.pc-form{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.pc-form label{font-weight:700;font-size:14px}
.pc-input{flex:1 1 160px;max-width:260px;font-size:16px;padding:9px 12px;border:1px solid #cfdef3;border-radius:10px;background:#fff;font-family:inherit}
.pc-result{margin-top:12px}
.pc-result:empty{margin-top:0}
.pc-verdict{font-size:16px;margin:0 0 8px}
.pc-row{display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;border-top:1px solid #dbe7f8;padding:7px 0;font-size:14px;color:#475569}
.pc-row b{color:#1c2534;text-align:right}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
footer{background:#fff;border-top:1px solid #cfdef3;padding:20px 16px 84px;font-size:12px;color:#64748b}
footer .inner{max-width:1080px;margin:0 auto}
footer nav{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px}
.bottom-nav{display:none}
.spark{display:block;margin-top:8px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#475569;margin:6px 0}
.legend .sw{display:inline-block;width:14px;height:4px;border-radius:2px;vertical-align:middle;margin-right:5px}
@media(max-width:720px){
  .site-title{font-size:16px}
  .hero-panel h1{font-size:22px}
  nav.main{display:none}
  .menu-btn{display:inline-block}
  nav.main.open{display:flex;flex-basis:100%;flex-direction:column;align-items:stretch;gap:2px;padding-top:8px}
  nav.main.open .nav-sep,nav.main.open .nav-subhead{flex-basis:auto}
  nav.main.open a{border-radius:10px;padding:9px 12px}
  footer{padding-bottom:96px}
  .bottom-nav{display:flex;position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #cfdef3;z-index:60;padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
  .bottom-nav a{flex:1;text-align:center;font-size:10px;font-weight:700;color:#64748b;padding:6px 1px;border-radius:8px;white-space:nowrap}
  .bottom-nav a.active{color:#1d4ed8;background:#eff6ff}
  .bottom-nav a .ico{display:block;font-size:17px;line-height:1.2}
}
`;

const APP_JS = `
// ポートフォリオ（localStorage）共通処理
(function(){
  var KEY = 'digimon-mylist';
  function load(){ try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch(e){ return []; } }
  function save(list){ try { localStorage.setItem(KEY, JSON.stringify(list)); } catch(e){} }
  window.DigimonMylist = {
    list: load,
    has: function(code){ return load().indexOf(code) >= 0; },
    toggle: function(code){
      var list = load(); var i = list.indexOf(code);
      if (i >= 0) list.splice(i,1); else list.push(code);
      save(list); return i < 0;
    }
  };
  function paint(btn){
    var on = window.DigimonMylist.has(btn.getAttribute('data-mylist'));
    btn.textContent = on ? '★ ポートフォリオ登録済み' : '☆ ポートフォリオに追加';
    btn.classList.toggle('mylist-on', on);
  }
  document.querySelectorAll('[data-mylist]').forEach(function(btn){
    paint(btn);
    btn.addEventListener('click', function(){
      window.DigimonMylist.toggle(btn.getAttribute('data-mylist'));
      paint(btn);
    });
  });
})();
// モバイル用メニュー開閉（720px以下でのみボタンが表示される）
(function(){
  var btn = document.getElementById('menu-btn');
  var nav = document.getElementById('main-nav');
  if (!btn || !nav) return;
  btn.addEventListener('click', function(){
    var open = nav.classList.toggle('open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'メニューを閉じる' : 'メニューを開く');
    btn.textContent = open ? '✕' : '☰';
  });
})();
// 価格判定（カードページ。生成時に埋め込んだ記録価格と入力価格を
// この端末内だけで比較する。データが無い項目は埋め込まれていない
// ため表示されず、基準価格が無い場合は判定できない旨を表示する）
(function(){
  var box = document.querySelector('[data-price-check]');
  if (!box) return;
  var input = box.querySelector('.pc-input');
  var btn = box.querySelector('[data-pc-btn]');
  var out = box.querySelector('[data-pc-result]');
  if (!input || !btn || !out) return;
  function num(name){
    var v = box.getAttribute(name);
    return v == null || v === '' ? null : Number(v);
  }
  function yen(n){ return '¥' + Math.round(n).toLocaleString('ja-JP'); }
  function signedPct(v, ref){
    var p = (v - ref) / ref * 100;
    return (p > 0 ? '+' : '') + p.toFixed(1) + '%';
  }
  function diffText(v, ref){
    if (v === ref) return '同額です';
    return yen(Math.abs(v - ref)) + '（' + signedPct(v, ref) + '）'
      + (v > ref ? '高い' : '安い');
  }
  function row(label, text){
    return '<div class="pc-row"><span>' + label + '</span><b>' + text + '</b></div>';
  }
  function judge(){
    var raw = input.value
      .replace(/[０-９]/g, function(ch){
        return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
      })
      .replace(/[,，¥￥円\s]/g, '');
    var v = Number(raw);
    if (!raw || !isFinite(v) || v <= 0) {
      out.innerHTML = '<p class="muted" style="margin:0">判定したい価格（円）を入力してください。</p>';
      return;
    }
    v = Math.round(v);
    var html = '';
    var ref = num('data-ref');
    if (ref) {
      var ratio = v / ref * 100;
      var label, cls;
      if (ratio <= 80) { label = 'かなり割安'; cls = 'buy'; }
      else if (ratio <= 95) { label = '割安'; cls = 'buy'; }
      else if (ratio <= 105) { label = '相場並み'; cls = 'fair'; }
      else if (ratio <= 120) { label = 'やや割高'; cls = 'wait'; }
      else { label = '割高'; cls = 'high'; }
      html += '<p class="pc-verdict"><span class="badge ' + cls
        + '" style="font-size:16px;padding:3px 14px">' + label + '</span> '
        + '入力価格 ' + yen(v) + ' は' + box.getAttribute('data-ref-label')
        + ' ' + yen(ref) + ' の約' + Math.round(ratio) + '%です。</p>';
    } else {
      html += '<p class="pc-verdict">基準にできる販売価格・フリマ相場の記録がないため、割高・割安の判定はできません。買取価格との距離だけ表示します。</p>';
    }
    var sell = num('data-sell');
    if (sell) {
      html += row(box.getAttribute('data-sell-label') + ' ' + yen(sell)
        + '（' + box.getAttribute('data-sell-date') + '記録'
        + (box.getAttribute('data-sell-out') ? '・現在在庫なし' : '') + '）',
        diffText(v, sell));
    }
    var avg = num('data-avg');
    if (avg) {
      var days = num('data-avg-days');
      html += row('過去30日平均 ' + yen(avg) + '（'
        + box.getAttribute('data-avg-end') + 'まで'
        + (days < 30 ? '・観測' + days + '日分' : '') + '）',
        diffText(v, avg));
    }
    var buy = num('data-buy');
    if (buy) {
      var buyText = v <= buy
        ? (v === buy ? '買取価格と同額です'
          : '買取価格より' + yen(buy - v) + '安い（買取価格以下）')
        : '買取価格より' + yen(v - buy) + '高い（買取価格の約'
          + Math.round(v / buy * 100) + '%）';
      html += row(box.getAttribute('data-buy-label') + ' ' + yen(buy)
        + '（' + box.getAttribute('data-buy-date') + '記録）', buyText);
    }
    var furima = num('data-furima');
    if (furima) {
      html += row('フリマ中央値 ' + yen(furima) + '（出品'
        + box.getAttribute('data-furima-count') + '件・'
        + box.getAttribute('data-furima-date') + '記録）',
        diffText(v, furima));
    }
    out.innerHTML = html;
  }
  btn.addEventListener('click', judge);
  input.addEventListener('keydown', function(e){
    if (e.key === 'Enter') { e.preventDefault(); judge(); }
  });
})();
`;

function navHtml(active) {
  const items = [
    ["home", "/", "ホーム"],
    ["all", "/all-card/", "カード一覧"],
    ["ranking", "/ranking/", "ランキング"],
    ["index", "/chart-index/", "指数"],
    ["search", "/search/", "検索"],
    ["mylist", "/mylist/", "ポートフォリオ"],
  ];
  // ユーティリティ/法務系と姉妹サイトはメニュー（サイドバー相当）に
  // 集約し、トップページ本体には出さない（2026-12-06 社長指示）。
  const sisterGroup = `<div class="nav-sep"></div><div class="nav-subhead">姉妹サイト</div>`
    + SISTER_SITES.map((s) => `<a class="nav-text" href="${s.url}">${s.name}</a>`).join("");
  const infoItems = [
    ["/about/", "このサイトについて"],
    ["/chart-index/about/", "指数の説明"],
    ["/pr/", "PR表記"],
    ["/privacy/", "プライバシーポリシー"],
    ["/contact/", "お問い合わせ"],
  ];
  const infoGroup = `<div class="nav-sep"></div>`
    + infoItems.map(([href, label]) =>
        `<a class="nav-text" href="${href}">${label}</a>`).join("");
  const main = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}>${label}</a>`
  ).join("") + sisterGroup + infoGroup;
  const icons = { home: "⌂", all: "▦", ranking: "🏆", index: "↗", search: "⌕", mylist: "★" };
  const bottom = items.filter(([k]) => k !== "search").map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}><span class="ico">${icons[k]}</span>${label}</a>`
  ).join("");
  return { main, bottom };
}

// ---------- アセット版数（キャッシュバスター） ----------
// 版数は「ビルド日＋内容の SHA-256 先頭8桁」で機械生成する。
// 内容が変われば URL が必ず変わり、日次ビルドでもビルド日成分で
// 毎日 URL が更新される（手書き版数の上げ忘れ事故の再発防止）。
const assetVer = (s) =>
  createHash("sha256").update(s).digest("hex").slice(0, 8);
const CSS_V = assetVer(CSS);
const APP_V = assetVer(APP_JS);
const ICON_DIR_P = path.join(BASE, "assets", "icon");
const ICON_FILES = fs.existsSync(ICON_DIR_P)
  ? fs.readdirSync(ICON_DIR_P).filter((f) => f.endsWith(".b64")).sort()
  : [];
const HAS_ICONS = ICON_FILES.length > 0;
const ICON_SRC_TEXT = ICON_FILES
  .map((f) => fs.readFileSync(path.join(ICON_DIR_P, f), "utf8")).join("");
const ICON_V = assetVer(ICON_SRC_TEXT);
// ヘッダーバナー（やらおん式のキャラ絵ヘッダー）はアセット
// （assets/header.webp.b64）が用意できた場合だけ挿入する。
const HEADER_B64 = path.join(BASE, "assets", "header.webp.b64");
const HAS_HEADER = fs.existsSync(HEADER_B64);

function layout({ title, desc, path: p, body, active = "",
                  extraHead = "", topPage = false }) {
  const fullTitle = title ? `${title} | ${SITE}` : SITE;
  const nav = navHtml(active);
  // フッターには案内リンク・出典/免責文を置かない（2026-12-08 社長指示）。
  const iconLinks = (HAS_ICONS ? `<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="icon" type="image/png" href="/favicon.png?v=${ICON_V}">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
` : "") + `<link rel="manifest" href="/site.webmanifest?v=${ICON_V}">
`;
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${ORIGIN}${p}">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"${SITE}","url":"${ORIGIN}/"}</script>
<link rel="preconnect" href="https://pagead2.googlesyndication.com" crossorigin>
<link rel="preload" as="image" href="/assets/header.webp" imagesrcset="/assets/header-800.webp 800w, /assets/header-1200.webp 1200w, /assets/header-1600.webp 1600w, /assets/header.webp 2240w" imagesizes="(max-width: 1600px) 100vw, 1600px" fetchpriority="high">
<link rel="stylesheet" href="/style.css?v=${CSS_V}">
${iconLinks}<meta name="theme-color" content="#1d4ed8">
${HAS_HEADER ? "<style>.site-title{display:none}</style>\n" : ""}${extraHead}${ADSENSE_CODE ? ADSENSE_CODE + "\n" : ""}</head>
<body>
<header>${HAS_HEADER ? `<div class="hero"><a href="/"><img src="/assets/header.webp" srcset="/assets/header-800.webp 800w, /assets/header-1200.webp 1200w, /assets/header-1600.webp 1600w, /assets/header.webp 2240w" sizes="(max-width: 1600px) 100vw, 1600px" width="2240" height="1120" alt="${SITE}" fetchpriority="high" decoding="async"></a></div>` : ""}<div class="header-inner">
<div class="site-title"><a href="/">デジモンカード<span class="accent">買取＆販売価格</span>観測所</a></div>
<button class="menu-btn" id="menu-btn" type="button" aria-label="メニューを開く" aria-expanded="false" aria-controls="main-nav">☰</button>
<nav class="main" id="main-nav">${nav.main}</nav>
</div></header>
<main>
${adSlotDiv("top")}${withMidAds(body)}${adSlotDiv("bottom")}
</main>
<footer><div class="inner">
${p === "/" ? `<section style="margin:8px 0 4px;text-align:left"><h2 style="font-size:22px;font-weight:700;color:#1c1917;margin:0 0 10px">運営者のブログ</h2><p style="margin:0 0 8px"><a href="https://kurousagi-investor.com/" style="font-size:20px;color:#1a73e8;text-decoration:none">黒うさぎの秘密のアトリエ</a></p><p style="font-size:16px;color:#6b7280;line-height:1.6;margin:0">31歳で資産6,000万円を突破したとある投資家のブログ。海外旅行、トレカ投資、子育てなどセミリタイア生活のリアルを記録しています</p></section>` : ""}
</div></footer>
<nav class="bottom-nav">${nav.bottom}</nav>
<script src="/assets/app.js?v=${APP_V}"></script>
</body>
</html>`;
}

// ---------- 表示ヘルパー ----------
function chgBadge(pct, label = "") {
  if (pct == null) return "";
  const cls = pct > 0.05 ? "up" : pct < -0.05 ? "down" : "flat";
  const arrow = pct > 0.05 ? "▲" : pct < -0.05 ? "▼" : "―";
  const sign = pct > 0 ? "+" : "";
  return `<span class="chg ${cls}">${label}${arrow}${sign}${pct.toFixed(1)}%</span>`;
}
function sparkline(hist, w = 200, h = 40, color = "#2563eb") {
  if (!hist.length) return "";
  const dates = dateRange(hist[0].date, today);
  const vals = dates.map((d) => valueAt(hist, d)).filter((v) => v != null);
  if (vals.length < 2) {
    return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="2" y1="${h / 2}" x2="${w - 2}" y2="${h / 2}" stroke="#e2e8f0" stroke-width="2" stroke-dasharray="4 4"/></svg>`;
  }
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) =>
    `${(2 + i / (vals.length - 1) * (w - 4)).toFixed(1)},${(h - 3 - (v - min) / span * (h - 6)).toFixed(1)}`);
  const up = vals[vals.length - 1] >= vals[0];
  const stroke = color || (up ? "#dc2626" : "#2563eb");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="2"/></svg>`;
}
// サムネイルの表示サイズ（クラス→[幅, 高さ] px）。端末側の古いCSS
// キャッシュ対策で、width/height 属性＋インライン style でも持たせる。
const THUMB_SIZE = {
  thumb: [54, 76], "thumb-l": [80, 113],
  "thumb-s": [32, 45], "thumb-xs": [20, 28],
};
function thumbHtml(item, cls = "thumb") {
  const s = THUMB_SIZE[cls];
  const isMain = cls === "card-photo";
  const sizeAttr = s
    ? ` width="${s[0]}" height="${s[1]}" style="width:${s[0]}px;height:${s[1]}px;object-fit:cover"`
    : isMain ? ` width="190" height="268"` : "";
  const phStyle = s
    ? ` style="width:${s[0]}px;height:${s[1]}px;display:inline-flex;align-items:center;justify-content:center"`
    : "";
  if (item.image_url) {
    return `<img class="${cls}" src="${esc(item.image_url)}" alt="${esc(item.name)} ${esc(item.card_code)} ${esc(rarityLabel(item.rarity))} カード画像" ${isMain ? `fetchpriority="high"` : `loading="lazy"`} decoding="async"${sizeAttr}>`;
  }
  return `<span class="${cls} ph"${phStyle}>画像なし</span>`;
}
function chipsHtml(c) {
  return `<span class="chip rarity">${esc(rarityLabel(c.rarity))}</span>` +
    `<span class="chip series">${esc(c.series_name)}</span>` +
    (c.variant ? `<span class="chip">${esc(c.variant)}</span>` : "");
}
// 判定バッジの描画。key="none"（価格未取得）は描画しない（2026-12-08
// 社長指示）。判定そのものの計算は従来どおりで、変えるのは描画だけ。
function judgeBadge(j, extra = "") {
  return j.key === "none" ? ""
    : `<span class="badge ${j.key}"${extra}>${esc(j.label)}</span>`;
}
// 品質ガード（PDCA 2026-12-13、全観測所共通）: 変動率バッジは
// カード行に表示する価格（表示価格）の横に出る。表示価格が無い
// （「—」）のに、別系列（買取等）の変動率だけが出ると「価格が
// 無いのに高騰」表示になる（アイカツ E1-79 社長指摘。原因は
// baseHist のフォールバック系列で chg を計算し、表示価格の有無を
// 選定・描画のどちらでも見ていなかったこと）。
// 対策は二重: (1) トレンド選定は表示価格があるカードだけ、
// (2) バッジ描画も表示価格が無ければ出さない。
function hasDispPrice(c) { return c.furima?.price > 0 && !(c.fstat && c.fstat.count === 0); }
function cardHtml(c, rank = null, thumbCls = "thumb", trend = null) {
  const bh = baseHist(c);
  // トレンド欄から呼ばれた場合のバッジ: 選定に使った期間（前日比 or
  // 週間比）の変動率を表示し、週間比のカードには「週間」タグを付ける。
  const trendBadge = !hasDispPrice(c) ? "" : trend
    ? chgBadge(trend.pct) + (trend.weekly ? ` <span class="ptag">週間</span>` : "")
    : (hasDispPrice(c) ? chgBadge(c.chg1) : "");
  const buy = buyOf(c);
  const sellRow = `<div class="price-row"><span>${sellLabel(c)}（最安）</span><b>${c.sellBest ? yen(c.sellBest.row.price) : "—"}</b></div>`;
  const buyRow = `<div class="price-row"><span>${buyLabel(c)}${c.buyReal ? "（最高）" : ""}</span><b>${buy ? yen(buy.price) : "—"}</b></div>`;
  return `<div class="card">
<div class="card-top">${thumbHtml(c, thumbCls)}<div class="card-main">
<div class="name">${rank != null ? `<span class="rank-badge${rank <= 3 ? " r" + rank : ""}">${rank}</span>` : ""}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a></div>
<div class="code">${esc(c.card_code)}</div>
${chipsHtml(c)}
</div></div>
<div class="price-row"><span>フリマ相場</span><span><b>${c.furima ? yen(c.furima.price) : "—"}</b> ${trendBadge}</span></div>
<div class="price-row"><span>出品数</span><b>${c.fstat ? c.fstat.count + "件" : "—"}</b></div>
${sellRow}
${buyRow}
${sparkline(bh)}
${c.judge.key === "none" ? "" : `<div style="margin-top:8px">${judgeBadge(c.judge)}</div>`}
</div>`;
}
// 価格チャート（軸ラベル付き）。series: [{label,color,hist}]
function priceChart(series, { height = 220 } = {}) {
  const all = series.flatMap((s) => s.hist);
  if (!all.length) return "";
  const W = 880, H = height, PL = 74, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  const needsPad = series.some((s) => {
    const r = s.hist.filter((h) => h.price != null && h.price > 0);
    return r.length && r[0].date >= today;
  });
  const t1 = Math.max(Date.parse(today), t0 + 86400000) + (needsPad ? 86400000 : 0);
  const prices = all.map((h) => h.price).filter((v) => v != null && v > 0);
  if (!prices.length) return "";
  let min = Math.min(...prices), max = Math.max(...prices);
  if (min === max) { min = Math.floor(min * 0.9); max = Math.ceil(max * 1.1) || 1; }
  const pad = (max - min) * 0.08;
  min = Math.max(0, min - pad); max = max + pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (p) => PT + (1 - (p - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#dbe7f8"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#94a3b8" text-anchor="end">${yen(Math.round(v))}</text>`;
  }).join("");
  // 描画は「最後に価格が付いた記録を当日まで繰り越し」で行う。
  // NULL 行は価格なしへの状態変化マーカーのため読み飛ばし、実記録
  // 点にはドットを打つ。
  const lines = series.map((s) => {
    const recs = s.hist.filter((h) => h.price != null && h.price > 0);
    if (!recs.length) return "";
    const chartVal = (d) => {
      let v = null;
      for (const h of s.hist) {
        if (h.date > d) break;
        if (h.price != null) v = h.price;
      }
      return v;
    };
    const dates = dateRange(recs[0].date, recs[0].date >= today ? addDays(today, 1) : today);
    const pts = dates.map((d) => `${x(d).toFixed(1)},${y(chartVal(d)).toFixed(1)}`);
    const dots = recs.map((h) =>
      `<circle cx="${x(h.date).toFixed(1)}" cy="${y(h.price).toFixed(1)}" r="4" fill="${s.color}" stroke="#fff" stroke-width="1.5"/>`);
    return `<polyline points="${pts.join(" ")}" fill="none" stroke="${s.color}" stroke-width="2.5"/>${dots.join("")}`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="価格推移グラフ">
${grid}${lines}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#94a3b8">${firstDate}</text>
<text x="${x(today)}" y="${H - 6}" font-size="11" fill="#94a3b8" text-anchor="end">${today}</text>
</svg>
<div class="legend">${series.filter((s) => s.hist.length).map((s) =>
  `<span><span class="sw" style="background:${s.color}"></span>${esc(s.label)}</span>`).join("")}</div>`;
}
// 指数チャート。series: [{date, value}]
function indexChart(series, color = "#1d4ed8") {
  const pts0 = series.filter((s) => s.value != null);
  if (!pts0.length) return "";
  const W = 880, H = 240, PL = 56, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  const t1 = Math.max(Date.parse(today), t0 + 86400000);
  let min = Math.min(...pts0.map((s) => s.value));
  let max = Math.max(...pts0.map((s) => s.value));
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.15;
  min -= pad; max += pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (v) => PT + (1 - (v - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#dbe7f8"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#94a3b8" text-anchor="end">${v.toFixed(1)}</text>`;
  }).join("");
  const pts = pts0.map((s) => `${x(s.date).toFixed(1)},${y(s.value).toFixed(1)}`);
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="指数推移グラフ">
${grid}
<line x1="${PL}" y1="${y(100)}" x2="${W - PR}" y2="${y(100)}" stroke="#cbd5e1" stroke-dasharray="4 4"/>
<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="2.5"/>
${pts0.map((s) => `<circle cx="${x(s.date).toFixed(1)}" cy="${y(s.value).toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="1.5"/>`).join("")}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#94a3b8">${firstDate}</text>
<text x="${W - PR}" y="${H - 6}" font-size="11" fill="#94a3b8" text-anchor="end">${today}</text>
</svg>`;
}

function writePage(relPath, html) {
  const full = path.join(DIST, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, html);
}
const sitemapUrls = [];
function page(relPath, urlPath, title, desc, body, opts = {}) {
  writePage(relPath, layout({ title, desc, path: urlPath, body, ...opts }));
  sitemapUrls.push(urlPath);
}

// ---------- トップ ----------
const byFurimaDesc = [...nonBox].sort((a, b) =>
  (b.furima?.price ?? 0) - (a.furima?.price ?? 0));
const bySellDesc = [...nonBox].sort((a, b) =>
  (b.sellBest?.row.price ?? 0) - (a.sellBest?.row.price ?? 0));
const byBuyPbDesc = [...nonBox].sort((a, b) =>
  (b.buyPb?.price ?? 0) - (a.buyPb?.price ?? 0));
const byBuyDesc = [...nonBox].sort((a, b) =>
  (buyOf(b)?.price ?? 0) - (buyOf(a)?.price ?? 0));
// 総合ランキング用：出典をまたいで各カードの最高記録価格を採用し、出典を明記する
// （2026-12-09 社長指示、MTG観測所からの横展開）
for (const c of nonBox) {
  const cand = [
    { label: "販売価格（遊々亭）", price: c.sellYuyu?.price, date: c.sellYuyu?.date },
    { label: "買取価格（フルアヘッド）", price: c.buyFull?.price, date: c.buyFull?.date },
    { label: "買取価格（遊々亭）", price: c.buyYuyu?.price, date: c.buyYuyu?.date },
    { label: "買取目安（PRICE BASE）", price: c.buyPb?.price, date: c.buyPb?.date },
    { label: "フリマ相場（中央値）", price: c.furima?.price, date: c.furima?.date },
  ].filter((x) => x.price != null && x.price > 0);
  c.overall = cand.length ? cand.reduce((a, b) => (b.price > a.price ? b : a)) : null;
}
const byOverallDesc = [...nonBox].sort((a, b) =>
  (b.overall?.price ?? 0) - (a.overall?.price ?? 0));
const movers = nonBox.filter((c) => c.hasImage && hasDispPrice(c) && c.chg1 != null && Math.abs(c.chg1) > 0.05);
// 高騰/下落は符号で分けてから並べる。前日比で 8 件に足りない分は
// 週間比（chg7）から同符号のカードを補充し、「週間」タグを付ける
// （2026-12-08 社長決定、全観測所共通）。
const TREND_MAX = 8;
function trendPicks(sign) {
  const inSign = (v) => v != null && (sign > 0 ? v > 0.05 : v < -0.05);
  const picks = movers.filter((c) => inSign(c.chg1))
    .sort((a, b) => Math.abs(b.chg1) - Math.abs(a.chg1))
    .slice(0, TREND_MAX)
    .map((c) => ({ c, pct: c.chg1, weekly: false }));
  if (picks.length < TREND_MAX) {
    const used = new Set(picks.map((p) => p.c.code));
    const fill = nonBox.filter((c) =>
      c.hasImage && hasDispPrice(c) && !used.has(c.code) && inSign(c.chg7f))
      .sort((a, b) => Math.abs(b.chg7f) - Math.abs(a.chg7f));
    for (const c of fill) {
      if (picks.length >= TREND_MAX) break;
      picks.push({ c, pct: c.chg7f, weekly: true });
    }
  }
  return picks;
}
const risers = trendPicks(1);
const fallers = trendPicks(-1);
// 再発防止ガード: 表示価格の無いカードがトレンドに混入したら警告
// （hasDispPrice フィルタが外れた場合に当日気づくため）。
for (const p of [...risers, ...fallers]) {
  if (!hasDispPrice(p.c)) {
    console.warn(`⚠⚠⚠ [品質ガード] 表示価格なしカードがトレンドに混入: ${p.c.code} ${p.c.name}`);
  }
}
const anyTrendMove = nonBox.some((c) => c.hasImage &&
  ((c.chg1 != null && Math.abs(c.chg1) > 0.05) ||
   (c.chg7f != null && Math.abs(c.chg7f) > 0.05)));
// 価格変化が一度でも記録されたか（プレースホルダ文の出し分け用）。
// 変化の記録があるのに「記録され次第表示します」と出すのは誤り
// （2026-12-10 社長指摘）。anyTrendMove が false でも、記録自体は
// 存在するケース（変動が相殺されて現在値が開始時点と同水準等）を
// 拾うため、履歴そのものを見る。
const anyRecordedChange = nonBox.some((c) => {
  const prices = baseHist(c).filter((h) => h.price != null)
    .map((h) => h.price);
  return prices.length > 1 &&
    Math.min(...prices) !== Math.max(...prices);
});
// 再発防止ガード: 履歴が2日以上あり価格変化の記録も存在するのに、
// トレンドが両方向とも空なら生成ロジック側の異常として警告する。
if (recordDays >= 2 && anyRecordedChange &&
    risers.length === 0 && fallers.length === 0) {
  console.warn("⚠⚠⚠ [品質ガード] 価格変化の記録があるのに高騰・下落トレンドが両方とも空です（トレンド生成ロジックの異常の可能性）");
}

const newest = [...nonBox].filter((c) => c.hasImage).sort((a, b) =>
  b.first_seen.localeCompare(a.first_seen) ||
  (b.basePrice ?? 0) - (a.basePrice ?? 0)).slice(0, 8);
const furimaCovered = nonBox.filter((c) => c.furima).length;
const indexChg = indexNow && indexPrev?.value
  ? (indexNow.value - indexPrev.value) / indexPrev.value * 100 : null;

// ---------- クライアント用データ ----------
const clientData = {
  generated: today,
  cards: nonBox.map((c) => {
    const buy = buyOf(c);
    return {
      code: c.code, name: c.name,
      rarity: rarityLabel(c.rarity), rarityKey: c.rarity || "—",
      variant: c.variant || "",
      cardCode: c.card_code,
      img: c.image_url ?? null,
      series: c.series_name, seriesKey: c.series,
      furima: c.furima?.price ?? null,
      mean: c.fstat?.mean ?? null,
      min: c.fstat?.min ?? null,
      count: c.fstat ? c.fstat.count : null,
      sell: c.sellBest?.row.price ?? null,
      sellYuyu: c.sellYuyu?.price ?? null,
      buyFull: c.buyFull?.price ?? null,
      buyYuyu: c.buyYuyu?.price ?? null,
      buyPb: c.buyPb?.price ?? null,
      buy: buy?.price ?? null,
      buyLabel: buy ? buyLabel(c) : "",
      chg1: c.chg1, chg7: c.chg7, chg30: c.chg30,
      // key="none"（価格未取得）のラベルはクライアントへも渡さない
      judgeKey: c.judge.key, judgeLabel: c.judge.key === "none" ? "" : c.judge.label,
      url: `/card/${slug(c.code)}/`,
      hist: baseHist(c).map((h) => [h.date, h.price]),
    };
  }),
};
const CARDS_DATA_JS =
  "window.DIGIMON_DATA = " + JSON.stringify(clientData) + ";\n";
const DATA_V = assetVer(CARDS_DATA_JS);

page("index.html", "/", "",
  `デジモンカードゲーム（デジカ）の買取価格・販売価格・フリマ相場を毎日記録。収録${nonBox.length}種、買取の店別比較・価格指数・高騰下落ランキング・買い時判定。`,
  `<div class="hero-panel">
<h1>デジモンカードの相場を、ひと目でチェック</h1>
<p>デジモンカードゲーム（デジカ）のカードについて、遊々亭とフルアヘッドの買取価格、遊々亭の販売価格、PRICE BASEの買取目安、Yahoo!フリマの出品相場を毎日記録し、価格の推移・高騰下落トレンド・買い時をカード別に確認できます。買取価格は店ごとに並べて比較でき、最高買取の店が分かります。同じ型番でも仕様（パラレル等）ごとに分けて記録します。記録は${firstDate}開始、現在${recordDays}日分です。</p>
<div class="stats">
<div class="stat"><div class="num">${nonBox.length.toLocaleString()}</div><div class="label">収録カード（種）</div></div>
<div class="stat"><div class="num">${furimaCovered.toLocaleString()}</div><div class="label">フリマ相場が立ったカード（種）</div></div>
<div class="stat"><div class="num">${todayStored.toLocaleString()}</div><div class="label">本日の変動記録（件）</div></div>
<div class="stat"><div class="num">${indexNow ? indexNow.value.toFixed(2) : "—"}</div><div class="label">デジモン指数 ${chgBadge(indexChg)}</div></div>
<div class="stat"><div class="num">${recordDays}日</div><div class="label">観測日数（更新中）</div></div>
</div>
</div>

<h2>総合高額ランキング</h2>
<div class="cards">${byOverallDesc.filter((c) => c.overall && c.hasImage).slice(0, 12).map((c, i) => cardHtml(c, i + 1, "thumb-l")).join("")}</div>
<p><a href="/ranking/">高額ランキングをもっと見る →</a>　<a href="/all-card/">カード一覧で探す →</a></p>

<h2>高騰トレンド（${risers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${risers.length
    ? `<div class="cards">${risers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が上昇したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します（高騰・下落は履歴2日目以降に有効化）。`}</div>`}

<h2>下落トレンド（${fallers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${fallers.length
    ? `<div class="cards">${fallers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が下落したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します。`}</div>`}

<h2>新着収録カード<a class="more-link" href="/all-card/">もっと見る</a></h2>
<div class="hscroll hscroll-cards">${newest.map((c) => cardHtml(c)).join("")}</div>

<h2>収録区分から探す<a class="more-link" href="/series/">もっと見る</a></h2>
<div class="hscroll hscroll-packs">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>

<h2>レアリティから探す<a class="more-link" href="/rarity/">もっと見る</a></h2>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>`,
  { active: "home", topPage: true });

// ---------- カード一覧 ----------
page("all-card/index.html", "/all-card/", "デジモンカード一覧｜カードの値段・買取価格・相場",
  `デジモンカード収録${nonBox.length}種の買取価格・販売価格・フリマ相場一覧。検索・区分/レアリティ絞り込み・価格/変動率ソート。`,
  `<h1>カード一覧</h1>
<p class="muted">価格が記録された${nonBox.length}種を収録。価格は${today}時点の記録です。</p>
<div class="controls">
<input type="search" id="q" placeholder="カード名・型番で検索（例：アルファモン / BT27-103）" aria-label="カード検索">
<select id="pack" aria-label="収録区分で絞り込み"><option value="">すべての収録区分</option>${seriesOptionGroups.map((g) =>
  `<option value="${esc(g.keys.join(","))}">${esc(g.name)}</option>`).join("")}</select>
<select id="rarity" aria-label="レアリティで絞り込み"><option value="">すべてのレアリティ</option>${rarityList.map(([r]) =>
  `<option value="${esc(r)}">${esc(rarityLabel(r))}</option>`).join("")}</select>
<select id="sort" aria-label="並び替え">
<option value="furima-desc">フリマ相場が高い順</option>
<option value="furima-asc">フリマ相場が安い順</option>
<option value="buy-desc">買取価格が高い順</option>
<option value="sell-asc">販売価格が安い順</option>
<option value="chg-desc">変動率（前日比）が高い順</option>
<option value="chg-asc">変動率（前日比）が低い順</option>
<option value="name">名前順</option>
</select>
</div>
<p class="muted" id="count"></p>
<div class="cards" id="results"></div>
<p style="text-align:center;margin-top:18px"><button class="btn ghost" id="more" type="button">もっと見る</button></p>
<details style="margin-top:24px"><summary>収録カード全${nonBox.length}種のリンク一覧</summary>
<ul>${[...nonBox].sort((a, b) => a.name.localeCompare(b.name, "ja")).map((c) =>
  `<li><a href="/card/${slug(c.code)}/">${esc(c.name)}（${esc(c.card_code)}）の値段・買取価格・販売価格</a></li>`).join("")}</ul>
</details>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
  var DATA = window.DIGIMON_DATA.cards;
  var q = document.getElementById('q'), pack = document.getElementById('pack'),
      rarity = document.getElementById('rarity'), sort = document.getElementById('sort'),
      results = document.getElementById('results'), count = document.getElementById('count'),
      more = document.getElementById('more');
  var shown = 60, current = DATA;
  function yen(n){ return n==null ? '—' : '¥' + n.toLocaleString('ja-JP'); }
  function chg(p){
    if (p==null) return '';
    var cls = p>0.05?'up':p<-0.05?'down':'flat';
    var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
    return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
  }
  function spark(hist){
    if (!hist || hist.length<2) return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><line x1="2" y1="20" x2="198" y2="20" stroke="#e2e8f0" stroke-width="2" stroke-dasharray="4 4"/></svg>';
    var vals = hist.map(function(h){return h[1];}).filter(function(v){return v!=null;});
    if (vals.length<2) return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><line x1="2" y1="20" x2="198" y2="20" stroke="#e2e8f0" stroke-width="2" stroke-dasharray="4 4"/></svg>';
    var min = Math.min.apply(null,vals), max = Math.max.apply(null,vals), span = (max-min)||1;
    var pts = vals.map(function(v,i){ return (2+i/(vals.length-1)*196).toFixed(1)+','+(37-(v-min)/span*34).toFixed(1); }).join(' ');
    return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><polyline points="'+pts+'" fill="none" stroke="#2563eb" stroke-width="2"/></svg>';
  }
  function thumb(c){
    return c.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+c.img+'" alt="'+c.name+' '+c.cardCode+' '+c.rarity+' カード画像" loading="lazy" decoding="async">'
                 : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
  }
  function render(){
    count.textContent = current.length + '件';
    results.innerHTML = current.slice(0, shown).map(function(c){
      return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
      '<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
      '<div class="code">'+c.cardCode+'</div>' +
      '<span class="chip rarity">'+c.rarity+'</span><span class="chip series">'+c.series+'</span></div></div>' +
      '<div class="price-row"><span>フリマ相場</span><span><b>'+yen(c.furima)+'</b> '+(c.furima==null?'':chg(c.chg1))+'</span></div>' +
      '<div class="price-row"><span>出品数</span><b>'+(c.count==null?'—':c.count+'件')+'</b></div>' +
      '<div class="price-row"><span>販売価格（最安）</span><b>'+yen(c.sell)+'</b></div>' +
      '<div class="price-row"><span>'+(c.buyLabel||'買取価格')+'</span><b>'+yen(c.buy)+'</b></div>' +
      spark(c.hist) +
      (c.judgeKey==='none' ? '' : '<div style="margin-top:8px"><span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span></div>')+'</div>';
    }).join('');
    more.style.display = current.length > shown ? '' : 'none';
  }
  function apply(){
    var s = q.value.trim().toLowerCase();
    current = DATA.filter(function(c){
      if (pack.value && pack.value.split(',').indexOf(c.seriesKey) < 0) return false;
      if (rarity.value && c.rarityKey !== rarity.value) return false;
      if (s && c.name.toLowerCase().indexOf(s)<0 && c.cardCode.toLowerCase().indexOf(s)<0 &&
          c.rarity.toLowerCase()!==s && c.series.toLowerCase().indexOf(s)<0) return false;
      return true;
    });
    var key = sort.value;
    current.sort(function(a,b){
      if (key==='furima-desc') return (b.furima??-1)-(a.furima??-1);
      if (key==='furima-asc') return (a.furima??1e12)-(b.furima??1e12);
      if (key==='buy-desc') return (b.buy??-1)-(a.buy??-1);
      if (key==='sell-asc') return (a.sell??1e12)-(b.sell??1e12);
      if (key==='chg-desc') return (b.chg1??-1e9)-(a.chg1??-1e9);
      if (key==='chg-asc') return (a.chg1??1e9)-(b.chg1??1e9);
      return a.name.localeCompare(b.name,'ja');
    });
    shown = 60;
    render();
  }
  [q,pack,rarity,sort].forEach(function(el){ el.addEventListener('input', apply); el.addEventListener('change', apply); });
  more.addEventListener('click', function(){ shown += 60; render(); });
  apply();
})();
</script>`,
  { active: "all" });

// ---------- 指数 ----------
function indexStats(series) {
  const vals = series.filter((s) => s.value != null);
  if (!vals.length) return "";
  const cur = vals[vals.length - 1].value;
  const chg = (days) => {
    const past = vals.filter((s) => s.date <= addDays(today, -days)).pop();
    if (!past || vals[0].date > addDays(today, -days)) return null;
    return (cur - past.value) / past.value * 100;
  };
  return `<div class="stats">
<div class="stat"><div class="num">${cur.toFixed(2)}</div><div class="label">現在値（${today}）</div></div>
<div class="stat"><div class="num">${chgBadge(chg(1)) || "—"}</div><div class="label">前日比</div></div>
<div class="stat"><div class="num">${chgBadge(chg(7)) || "—"}</div><div class="label">7日変動</div></div>
<div class="stat"><div class="num">${chgBadge(chg(30)) || "—"}</div><div class="label">30日変動</div></div>
</div>`;
}

page("chart-index/index.html", "/chart-index/", "デジモンカード指数｜カード価格指数・相場の動き",
  `デジモンカードの基準価格上位${INDEX_SIZE}種の価格指数。基準日${indexBaseDate}=100。`,
  `<h1>デジモン指数</h1>
<p class="muted">基準日（${indexBaseDate}）の基準価格（販売価格→フリマ相場→買取価格→買取目安の優先順で採用）上位${indexMembers.length}種を固定バスケットとし、各カードの価格比の平均を指数化したものです。基準日＝100。<a href="/chart-index/about/">指数の定義・計算方法 →</a></p>
${indexStats(indexSeries)}
<div class="panel" style="margin-top:16px">${indexChart(indexSeries)}</div>
<h2>構成銘柄（基準価格上位${indexMembers.length}種）</h2>
<table><tr><th>カード</th><th>レアリティ</th><th>基準日相場</th><th>現在相場</th><th>価格比</th></tr>
${indexMembers.map((m) => {
    const cur = valueAt(m.hist, today);
    const ratio = cur != null ? cur / m.basePrice : null;
    return `<tr><td><a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a><div class="code small muted">${esc(m.card.card_code)}</div></td><td>${esc(rarityLabel(m.card.rarity))}</td><td>${yen(m.basePrice)}</td><td>${yen(cur)}</td><td>${ratio != null ? (ratio * 100).toFixed(1) : "—"}</td></tr>`;
  }).join("")}
</table>`,
  { active: "index" });

page("chart-index/about/index.html", "/chart-index/about/", "指数の説明",
  "デジモン指数の定義・計算方法・構成銘柄の選定基準。",
  `<h1>指数の説明</h1>
<h2>デジモン指数とは</h2>
<p>デジモン指数は、デジモンカードゲームの高額カード全体の相場の動きをひとつの数字で表すための価格指数です。基準日（${indexBaseDate === firstDate ? `観測開始日の${firstDate}` : indexBaseDate}）を100とし、その後の価格変動を表します。</p>
<h2>計算方法</h2>
<ul>
<li><b>構成銘柄</b>：基準日に基準価格（販売価格・フリマ相場・買取価格・買取目安の優先順で採用した価格）が記録されたカードのうち、価格上位${INDEX_SIZE}種。銘柄は固定し、途中で入れ替えません（節目で見直す場合はこのページで告知します）。</li>
<li><b>指数値</b>：各銘柄について「当日相場 ÷ 基準日相場」を求め、全銘柄で単純平均したものに100を掛けた値です。価格の高いカードも低いカードも同じ重みで効きます。</li>
<li><b>価格の扱い</b>：価格は変化した日だけ記録するため、記録の無い日は前回記録の価格をその日の価格として扱います。</li>
<li><b>更新</b>：1日1回、価格記録と同時に再計算します。</li>
</ul>
<h2>注意</h2>
<p>指数は相場の方向感をつかむための目安です。個別カードの売買判断は、各カードページの価格推移と買い時判定をあわせてご覧ください。価格データの出典は<a href="/about/">このサイトについて</a>をご覧ください。</p>`,
  { active: "index" });

// ---------- ポートフォリオ（URL /mylist/ と保存キーは観測所標準で互換維持） ----------
page("mylist/index.html", "/mylist/", "ポートフォリオ",
"気になるデジモンカードを登録して価格と合計をまとめてチェック。",
`<h1>ポートフォリオ</h1>
<p class="muted">カードページの「ポートフォリオに追加」で登録したカードをここでまとめて確認できます。登録内容はこの端末のブラウザ内にだけ保存されます。</p>
<div id="totals" class="panel" style="display:none"></div>
<div id="pf-undo"></div>
<p><button class="btn ghost" type="button" id="pf-share">共有・引き継ぎ用URLをコピー</button></p>
<div id="empty" class="panel muted" style="display:none">まだ登録がありません。<a href="/all-card/">カード一覧</a>から気になるカードを追加してください。</div>
<div class="cards" id="results"></div>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
var cards = {}; window.DIGIMON_DATA.cards.forEach(function(c){ cards[c.code]=c;});
var lastRemoved = null;
var results = document.getElementById('results'), empty = document.getElementById('empty');
function yen(n){ return n==null? '—': '¥' + n.toLocaleString('ja-JP');}
function chg(p){
if (p==null) return '';
var cls = p>0.05?'up':p<-0.05?'down':'flat';
var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
}
function thumb(x){
return x.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+x.img+'" alt="'+x.name+' '+x.cardCode+' '+x.rarity+' カード画像" loading="lazy" decoding="async">'
             : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
}
function render(){
var list = window.DigimonMylist.list();
empty.style.display = list.length? 'none': '';
// 合計表示（2026-12-08 社長指示）：販売価格は販売最安（sell）、
// 買取価格は buy（実買取の最高値、無い場合は買取目安）。
// 価格が無いカードは合計に含めず件数を注記する。
var totals = document.getElementById('totals');
if (totals) {
var sellSum = 0, buySum = 0, sellMiss = 0, buyMiss = 0;
list.forEach(function(code){
var c = cards[code];
if (!c) return;
if (c.sell != null) sellSum += c.sell; else sellMiss++;
if (c.buy != null) buySum += c.buy; else buyMiss++;
});
totals.style.display = list.length? '': 'none';
var note = '登録 ' + list.length + ' 件の合計です。';
var miss = [];
if (sellMiss) miss.push('販売価格なし ' + sellMiss + ' 件');
if (buyMiss) miss.push('買取価格なし ' + buyMiss + ' 件');
if (miss.length) note += '（' + miss.join('・') + ' は合計に含めていません）';
totals.innerHTML = '<div class="price-row"><span>販売価格の合計（最安）</span><b>' + yen(sellSum) + '</b></div>' +
'<div class="price-row"><span>買取価格の合計（最高）</span><b>' + yen(buySum) + '</b></div>' +
'<p class="muted small" style="margin:6px 0 0">' + note + '</p>';
}
results.innerHTML = list.map(function(code){
var c = cards[code];
if (!c) return '';
return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
'<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
'<div class="code">'+c.cardCode+'</div>' +
'<span class="chip rarity">'+c.rarity+'</span><span class="chip series">'+c.series+'</span></div></div>' +
'<div class="price-row"><span>フリマ相場</span><span><b>'+yen(c.furima)+'</b> '+(c.furima==null?'':chg(c.chg1))+'</span></div>' +
'<div class="price-row"><span>'+(c.buyLabel||'買取価格')+'</span><b>'+yen(c.buy)+'</b></div>' +
'<div style="margin-top:8px">'+(c.judgeKey==='none'?'':'<span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span> ') +
'<button class="btn ghost" type="button" data-remove="'+code+'" style="padding:4px 12px;font-size:12px">外す</button></div></div>';
}).join('');
results.querySelectorAll('[data-remove]').forEach(function(btn){
btn.addEventListener('click', function(){
var code = btn.getAttribute('data-remove');
var idx = window.DigimonMylist.list().indexOf(code);
lastRemoved = { code: code, idx: idx };
window.DigimonMylist.toggle(code);
render();
var undo = document.getElementById('pf-undo');
if (undo) {
undo.innerHTML = '<div class="undo-bar"><span>外しました</span><button type="button" id="pf-undo-btn">元に戻す</button></div>';
document.getElementById('pf-undo-btn').addEventListener('click', function(){
if (!lastRemoved) return;
if (!window.DigimonMylist.has(lastRemoved.code)) window.DigimonMylist.toggle(lastRemoved.code);
lastRemoved = null;
undo.innerHTML = '';
render();
});
}
});
});
}
// app.js（DigimonMylist の定義）はレイアウト末尾で読み込まれるため、
// 初回描画は DOMContentLoaded まで遅延させる。
function init(){
var params = new URLSearchParams(location.search);
if (params.get('c')) {
params.get('c').split(',').forEach(function(code){
if (cards[code] && !window.DigimonMylist.has(code)) window.DigimonMylist.toggle(code);
});
}
var share = document.getElementById('pf-share');
if (share) share.addEventListener('click', function(){
var url = location.origin + '/mylist/?c=' + window.DigimonMylist.list().join(',');
if (navigator.clipboard && navigator.clipboard.writeText) {
navigator.clipboard.writeText(url).then(function(){ share.textContent = 'コピーしました'; });
} else { prompt('共有・引き継ぎ用URL', url); }
});
render();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
})();
</script>`,
{ active: "mylist"});

// 関連カード内部リンク（2026-12-12 社長指示）: カード詳細ページから
// 同じキャラクター名・同じカード名のカード、同じ型番系（パラレル等の
// 仕様違い）、名前包含（例: グレイモン⊂メタルグレイモン）、同じ弾・
// 同じレアリティのカードへ内部リンクを張り、クロールとインデックスを
// 助ける。リンク先は公開カード（pubs）のみで、実在するページだけを指す。
// 同弾・同レアリティ枠は型番順の近傍を選ぶことで、人気カードへの集中
// ではなく全カードページへ被リンクが分散する形にする。
let relatedIndex = null;
function relatedCardsHtml(c) {
  const coreName = (name) => String(name ?? "").normalize("NFKC")
    .replace(/[（(][^）)]*[）)]/g, "").replace(/【[^】]*】/g, "")
    .replace(/\s+/g, "").trim();
  const PAREN_STOP = new Set(["サイン", "パラレル", "EX", "通常", "特典"]);
  const parenName = (name) => {
    const m = String(name ?? "").normalize("NFKC").match(/[（(]([^）)]+)[）)]/);
    const v = m ? m[1].replace(/\s+/g, "") : "";
    return PAREN_STOP.has(v) ? "" : v;
  };
  const setKey = (x) => x.pack_key ?? x.series ?? x.set_code ?? x.product ?? "";
  const variantKey = (x) => x.base_code ?? x.card_code ?? "";
  if (!relatedIndex) {
    const byCore = new Map(), byParen = new Map(), byVariant = new Map(),
      bySetRarity = new Map(), bySet = new Map(), coreSet = new Set();
    const push = (map, key, x) => {
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(x);
    };
    for (const x of pubs) {
      x._core = coreName(x.name);
      x._paren = parenName(x.name);
      push(byCore, x._core, x);
      push(byParen, x._paren, x);
      push(byVariant, variantKey(x), x);
      push(bySetRarity, `${setKey(x)}|${x.rarity ?? ""}`, x);
      push(bySet, setKey(x), x);
      if (x._core.length >= 3) coreSet.add(x._core);
    }
    const byCodeSort = (a, b) => String(a.code).localeCompare(String(b.code));
    for (const map of [byCore, byParen, byVariant, bySetRarity, bySet])
      for (const list of map.values()) list.sort(byCodeSort);
    const contains = new Map();
    const coreList = [...coreSet];
    for (const core of coreList) {
      const hits = coreList
        .filter((o) => o !== core && (o.includes(core) || core.includes(o)))
        .sort((a, b) => Math.abs(a.length - core.length) -
          Math.abs(b.length - core.length));
      if (hits.length) contains.set(core, hits.slice(0, 12));
    }
    relatedIndex = { byCore, byParen, byVariant, bySetRarity, bySet, contains };
  }
  const idx = relatedIndex;
  const picked = [], seen = new Set([c.code]);
  const takeNeighbors = (list, max) => {
    if (!list || list.length < 2) return;
    const pos = list.findIndex((x) => x.code === c.code);
    const order = [];
    if (pos < 0) order.push(...list);
    else for (let d = 1; d < list.length; d++) {
      order.push(list[(pos + d) % list.length]);
      if (d < list.length - d)
        order.push(list[(pos - d + list.length) % list.length]);
    }
    let added = 0;
    for (const x of order) {
      if (added >= max || picked.length >= 8) break;
      if (seen.has(x.code)) continue;
      seen.add(x.code);
      picked.push(x);
      added++;
    }
  };
  takeNeighbors(idx.byVariant.get(variantKey(c)), 4);
  takeNeighbors(idx.byCore.get(c._core), 6);
  if (c._paren && c._paren.length >= 2)
    takeNeighbors(idx.byParen.get(c._paren), 4);
  for (const other of idx.contains.get(c._core) ?? []) {
    if (picked.length >= 8) break;
    takeNeighbors(idx.byCore.get(other), 2);
  }
  takeNeighbors(idx.bySetRarity.get(`${setKey(c)}|${c.rarity ?? ""}`), 8);
  takeNeighbors(idx.bySet.get(setKey(c)), 8);
  if (!picked.length) return "";
  const sameName = c._core && (idx.byCore.get(c._core)?.length ?? 0) > 1;
  const label = sameName ? `${esc(c._core)}の関連カード` : "関連カード";
  return `<h2>${label}</h2>\n<div class="cards">${picked.map((x) =>
    cardHtml(x)).join("")}</div>\n`;
}

// ---------- カード個別 ----------
function sellNoteFor(now, priced) {
  if (!priced) return "";
  return `${priced.date}記録の価格` +
    (now && (now.price == null || now.stock === 0)
      ? "／現在 在庫なし"
      : (priced.stock != null ? `／在庫 ${priced.stock}枚` : ""));
}
for (const c of pubs) {
const j = c.judge;
const bh = baseHist(c);
const prices = bh.map((h) => h.price).filter((p) => p != null && p > 0); // ¥0/価格なし記録を統計に入れない
const buy = buyOf(c);
page(`card/${slug(c.code)}/index.html`, `/card/${slug(c.code)}/`,
`${c.name}（${c.card_code}）の買取価格・販売価格・相場`,
(() => { const mp = [];
  if (c.sellBest?.row?.price > 0) mp.push(`販売価格は${yen(c.sellBest.row.price)}（${c.sellBest.row.date}記録）`);
  if (buy?.price > 0) mp.push(`買取価格は${yen(buy.price)}（${buy.date}記録）`);
  return mp.length
    ? `${c.name}（${c.card_code}・${rarityLabel(c.rarity)}）の値段・相場。${mp.join("、")}。価格推移と買い時判定、関連カードも掲載。買取は店別に比較できます。`
    : `${c.name}（${c.card_code}・${rarityLabel(c.rarity)}）の買取価格・販売価格・フリマ相場と価格推移、買い時判定。買取は店別に比較できます。`; })(),
`<h1>${esc(c.name)}</h1>
<p>${chipsHtml(c)}
<span class="chip">${esc(c.card_code)}</span></p>
${c.dist ? `<p class="muted small" style="margin-top:-4px">入手情報：${esc(c.dist)}</p>` : ""}
<p>${thumbHtml(c, "card-photo")}</p>
<div class="grid2">
<div class="hero-price"><div class="muted">${c.buyReal ? `買取価格（最高・${esc(SHOP_LABEL[c.buyReal.src])}）` : "買取目安（PRICE BASE）"}</div>
<div class="big-price">${buy ? yen(buy.price) : "—"}</div>
<div class="muted small">${buy ? `${buy.date}記録` : ""}</div>
${c.buyFull ? `<div class="price-row" style="margin-top:8px"><span>買取価格（フルアヘッド）</span><b>${yen(c.buyFull.price)}</b></div><div class="muted small">${c.buyFull.date}記録</div>` : ""}
${c.buyYuyu ? `<div class="price-row" style="margin-top:8px"><span>買取価格（遊々亭）</span><b>${yen(c.buyYuyu.price)}</b></div><div class="muted small">${c.buyYuyu.date}記録</div>` : ""}
${c.buyReal && c.buyPb ? `<div class="price-row" style="margin-top:8px"><span>買取目安（PRICE BASE）</span><b>${yen(c.buyPb.price)}</b></div><div class="muted small">${c.buyPb.date}記録</div>` : ""}</div>
<div class="hero-price"><div class="muted">販売価格（最安${c.sellBest ? "・" + esc(SHOP_LABEL[c.sellBest.src]) : ""}）</div>
<div class="big-price">${c.sellBest ? yen(c.sellBest.row.price) : "—"}</div>
<div class="muted small">${c.sellBest ? sellNoteFor(c.sellYuyuNow, c.sellBest.row) : ""} ${chgBadge(changePct(baseHist(c), 1), "前日比 ")}</div>
${c.sellYuyu ? `<div class="price-row" style="margin-top:8px"><span>販売価格（遊々亭）</span><b>${yen(c.sellYuyu.price)}</b></div><div class="muted small">${sellNoteFor(c.sellYuyuNow, c.sellYuyu)}</div>` : ""}</div>
<div class="card"><div class="muted">フリマ相場（Yahoo!フリマ中央値）</div>
<div class="big-price">${c.furima ? yen(c.furima.price) : "—"}</div>
<div class="muted small">${c.fstat ? `平均 ${yen(c.fstat.mean)}／最安 ${yen(c.fstat.min)}／出品 ${c.fstat.count}件／${c.fstat.date}記録` : "出品なし"} ${chgBadge(changePct(c.hist.furima, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">買い時判定（${esc(SRC_LABEL[j.src])}ベース）</div>
${j.key === "none" ? "" : `<div style="margin:8px 0">${judgeBadge(j, ' style="font-size:16px;padding:3px 14px"')}</div>`}
<div class="muted small">${esc(j.reason || "")}</div></div>
<div class="card"><div class="muted">統計（${esc(SRC_LABEL[j.src])}）</div>
<div class="price-row"><span>最安</span><b>${prices.length ? yen(Math.min(...prices)) : "—"}</b></div>
<div class="price-row"><span>最高</span><b>${prices.length ? yen(Math.max(...prices)) : "—"}</b></div>
<div class="price-row"><span>日数加重平均</span><b>${yen(weightedAvg(bh))}</b></div>
<div class="price-row"><span>7日変動</span><span>${chgBadge(c.chg7) || "—"}</span></div>
<div class="price-row"><span>30日変動</span><span>${chgBadge(c.chg30) || "—"}</span></div></div>
</div>
<p class="muted small" style="margin-top:10px">買取価格はフルアヘッドと遊々亭の買取表の価格で、2店のうち高い方を「最高」として表示しています。販売価格は遊々亭のオンラインショップ表示価格（最安）で、在庫がない場合は直近に在庫があった時点の価格とその記録日を表示しています。買取目安はPRICE BASEの高額買取表の価格で、実買取価格がないカードの目安として表示します。フリマ相場はYahoo!フリマに出品中の価格（型番＋レアリティで仕様ごとに集計）の統計です。出典ごとに性質が異なるため単純比較はできません。</p>
<p style="margin-top:14px"><button class="btn ghost" type="button" data-mylist="${esc(c.code)}">☆ ポートフォリオに追加</button></p>
${priceCheckerHtml(c)}${marketCommentary(c)}${relatedCardsHtml(c)}<h2>価格推移</h2>
<div class="panel">${priceChart([
{ label: "買取価格（フルアヘッド）", color: "#2563eb", hist: c.hist.fullahead },
{ label: "買取価格（遊々亭）", color: "#7c3aed", hist: c.hist.yuyutei_buy },
{ label: "販売価格（遊々亭）", color: "#059669", hist: c.hist.yuyutei_sell },
{ label: "買取目安（PRICE BASE）", color: "#d97706", hist: c.hist.pricebase },
{ label: "フリマ相場（中央値）", color: "#0f766e", hist: c.hist.furima },
])}</div>
${c.fstats.length ? `<h2>フリマ相場の記録（Yahoo!フリマ）</h2>
<table><tr><th>記録日</th><th>平均</th><th>中央値</th><th>最安</th><th>出品数</th></tr>
${[...c.fstats].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.mean)}</td><td>${yen(h.median)}</td><td>${yen(h.min)}</td><td>${h.count}件</td></tr>`).join("")}
</table>` : ""}
${c.hist.fullahead.length ? `<h2>買取価格の記録（フルアヘッド）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.fullahead].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
${c.hist.yuyutei_buy.length ? `<h2>買取価格の記録（遊々亭）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.yuyutei_buy].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
${c.hist.yuyutei_sell.length ? `<h2>販売価格の記録（遊々亭）</h2>
<table><tr><th>記録日</th><th>価格</th><th>在庫</th></tr>
${[...c.hist.yuyutei_sell].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td><td>${h.price == null || h.stock === 0 ? "在庫なし" : (h.stock != null ? h.stock + "枚" : "")}</td></tr>`).join("")}
</table>` : ""}
${c.hist.pricebase.length ? `<h2>買取目安の記録（PRICE BASE）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.pricebase].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
<p class="muted small">価格は変化した日だけ記録しています。記録の無い日は前回記録と同価格です。観測開始 ${c.first_seen}／最終確認 ${c.last_seen}。出典：<a href="https://yuyu-tei.jp/top/digi" rel="nofollow">遊々亭</a>（販売価格・買取価格）、<a href="https://fullahead-buy.com/" rel="nofollow">フルアヘッド</a>（買取価格）、<a href="https://price-base.com/useful/digimon-kaitori" rel="nofollow">PRICE BASE</a>（買取目安）、<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>（フリマ相場）。カード画像は<a href="https://digimoncard.com/" rel="nofollow">デジモンカードゲーム公式サイト</a>の画像を無加工で表示しています。</p>`);
}

// ---------- ランキング ----------
function rankCell(c) {
  return `${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}</div>`;
}
function rankBadge(i) {
  return `<span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span>`;
}
const byBuyRealDesc = [...nonBox].filter((c) => c.buyReal)
  .sort((a, b) => b.buyReal.row.price - a.buyReal.row.price);

// ---------- ランキングFAQ（検索意図対応） ----------
// 実データ（ランキング1位等）から生成し、データが無い問は出さない。
// 可視本文と FAQPage JSON-LD で同じ文面を使う（aHtml はリンク付き版）。
function faqSection(faqs) {
  if (!faqs.length) return { html: "", jsonLd: "" };
  const html = `<h2>よくある質問</h2>\n` + faqs.map((f) =>
    `<h3>${esc(f.q)}</h3>\n<p>${f.aHtml ?? esc(f.a)}</p>`).join("\n");
  const obj = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
  const jsonLd = `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>\n`;
  return { html, jsonLd };
}

const rankingFaqs = [];
const topOverall = byOverallDesc.find((c) => c.overall?.price > 0);
if (topOverall) {
  const o = topOverall.overall;
  const a = `当サイトの記録では、${topOverall.name}（${topOverall.card_code}・${rarityLabel(topOverall.rarity)}）が一番高く、${o.label}で${yen(o.price)}${o.date ? `（${o.date}記録）` : ""}です。販売価格・買取価格・買取目安・フリマ相場の中で最も高い記録価格を採用した総合ランキングの1位で、出典によって価格は異なります。`;
  rankingFaqs.push({
    q: "デジモンカードで一番高いカードは？",
    a,
    aHtml: esc(a).replace(esc(`${topOverall.name}（${topOverall.card_code}・${rarityLabel(topOverall.rarity)}）`),
      `<a href="/card/${slug(topOverall.code)}/">${esc(topOverall.name)}（${esc(topOverall.card_code)}・${esc(rarityLabel(topOverall.rarity))}）</a>`),
  });
}
const topBuyReal = byBuyRealDesc.find((c) => c.buyReal?.row.price > 0);
rankingFaqs.push({
  q: "デジモンカードの買取価格はどこで確認できますか？",
  a: "このページの「最高買取ランキング（店別比較）」と各カードページで確認できます。買取価格はフルアヘッドと遊々亭の買取表を毎日記録し、2店のうち高い方を最高買取として表示しています。" +
    (topBuyReal ? `現在の最高買取は${topBuyReal.name}（${topBuyReal.card_code}）の${yen(topBuyReal.buyReal.row.price)}（${SHOP_LABEL[topBuyReal.buyReal.src]}、${topBuyReal.buyReal.row.date}記録）です。` : "") +
    "実買取価格が無いカードは、PRICE BASEの買取目安を表示します。",
});
rankingFaqs.push({
  q: "ランキングの価格はいつ更新されますか？出典はどこですか？",
  a: "価格は毎日記録して更新しています。出典は、販売価格と買取価格が遊々亭、買取価格がフルアヘッド、買取目安がPRICE BASE、フリマ相場がYahoo!フリマの出品価格（中央値）です。在庫がないカードの販売価格は、直近に在庫があった時点の価格とその記録日を表示しています。出典ごとに性質が異なるため、価格は単純比較できません。",
});
const rankingFaq = faqSection(rankingFaqs);
page("ranking/index.html", "/ranking/", "デジモンカードで一番高いカード｜高額ランキング・買取価格・相場",
"デジモンカードで一番高いカードは？買取価格・販売価格・フリマ相場の高額ランキング。値段の高い順に毎日記録。",
`<h1>高額ランキング</h1>
<h2>高騰トレンド（${risers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${risers.length ? `<div class="cards">${risers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>` : `<div class="panel muted">前日比で価格が上昇したカードはありませんでした。</div>`}
<h2>下落トレンド（${fallers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${fallers.length ? `<div class="cards">${fallers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>` : `<div class="panel muted">前日比で価格が下落したカードはありませんでした。</div>`}
<h2>総合ランキング（出典横断・最高価格）</h2>
<p class="muted small">各カードについて、販売価格・買取価格・買取目安・フリマ相場の中で最も高い記録価格を採用し、出典を明記しています。</p>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>価格</th><th>出典</th><th>判定</th></tr>
${byOverallDesc.filter((c) => c.overall).slice(0, 100).map((c, i) =>
`<tr><td>${rankBadge(i)}</td><td>${rankCell(c)}</td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.overall.price)}</b></td><td>${esc(c.overall.label)}</td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>最高買取ランキング（店別比較）</h2>
<p class="muted small">買取価格は店によって差が大きいため、フルアヘッドと遊々亭の買取価格を並べて比較し、高い方を「最高買取」として並べています。</p>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>フルアヘッド買取</th><th>遊々亭買取</th><th>最高買取</th><th>判定</th></tr>
${byBuyRealDesc.slice(0, 100).map((c, i) =>
`<tr><td>${rankBadge(i)}</td><td>${rankCell(c)}</td><td>${esc(rarityLabel(c.rarity))}</td><td>${c.buyFull ? yen(c.buyFull.price) : "—"}</td><td>${c.buyYuyu ? yen(c.buyYuyu.price) : "—"}</td><td><b>${yen(c.buyReal.row.price)}</b><div class="small muted">${esc(SHOP_LABEL[c.buyReal.src])}</div></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>販売価格（最安）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>遊々亭販売（最安）</th><th>判定</th></tr>
${bySellDesc.filter((c) => c.sellBest).slice(0, 100).map((c, i) =>
`<tr><td>${rankBadge(i)}</td><td>${rankCell(c)}</td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.sellBest.row.price)}</b><div class="small muted">${c.sellBest.row.date}記録</div></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取価格（表示用・目安込み）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取価格</th><th>出典</th><th>判定</th></tr>
${byBuyDesc.filter((c) => buyOf(c)).slice(0, 100).map((c, i) => {
  const b = buyOf(c);
  return `<tr><td>${rankBadge(i)}</td><td>${rankCell(c)}</td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(b.price)}</b></td><td>${esc(buyLabel(c))}</td><td>${judgeBadge(c.judge)}</td></tr>`;
}).join("")}
</table>
<h2>フリマ相場（中央値）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>フリマ相場</th><th>最安出品</th><th>出品数</th><th>前日比</th><th>判定</th></tr>
${byFurimaDesc.filter((c) => c.furima).slice(0, 100).map((c, i) =>
`<tr><td>${rankBadge(i)}</td><td>${rankCell(c)}</td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.furima.price)}</b></td><td>${c.fstat ? yen(c.fstat.min) : "—"}</td><td>${c.fstat ? c.fstat.count + "件" : "—"}</td><td>${chgBadge(c.chg1) || "—"}</td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取目安（PRICE BASE）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取目安</th><th>判定</th></tr>
${byBuyPbDesc.filter((c) => c.buyPb).slice(0, 100).map((c, i) =>
`<tr><td>${rankBadge(i)}</td><td>${rankCell(c)}</td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.buyPb.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
${rankingFaq.html}`, { extraHead: rankingFaq.jsonLd });

// ---------- 収録区分・レアリティの一覧ハブ ----------
// /series/ と /rarity/ に index が無いとサーバが403を返し、ハブURLが死ぬため一覧ページを置く。
page("series/index.html", "/series/", "デジモンカード 弾・シリーズ別一覧｜買取価格・相場",
`デジモンカードの収録区分一覧。全${seriesList.length}区分、各区分の収録カードの買取価格・販売価格を観測中。`,
`<h1>収録区分一覧</h1>
<p class="muted">収録カードを弾・区分ごとに見る。</p>
<div class="cards">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>`);
page("rarity/index.html", "/rarity/", "デジモンカード レアリティ別一覧｜買取価格・相場",
`デジモンカードのレアリティ一覧。全${rarityList.length}種、各レアリティの収録カードの買取価格・販売価格を観測中。`,
`<h1>レアリティ一覧</h1>
<p class="muted">収録カードをレアリティごとに見る。</p>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>`);

// ---------- 収録区分別・レアリティ別 ----------
for (const p of seriesList) {
const members = [...p.members].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
page(`series/${p.key}/index.html`, `/series/${p.key}/`, p.name,
`${p.name}のカードの買取価格・販売価格と価格推移。${members.length}種収録。`,
`<h1>${esc(p.name)}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}
for (const [r, members0] of rarityList) {
const members = [...members0].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
const rslug = raritySlug(r);
page(`rarity/${rslug}/index.html`, `/rarity/${rslug}/`,
`レアリティ ${r}`,
`デジモンカード ${rarityLabel(r)} の買取価格・販売価格と価格推移。${members.length}種収録。`,
`<h1>レアリティ ${esc(rarityLabel(r))}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}

// ---------- 検索（カード名・型番） ----------
page("search/index.html", "/search/", "検索",
  "デジモンカードをカード名・型番で検索して買取価格・販売価格を確認。",
  `<h1>検索</h1>
<p><input class="search-input" id="q" type="search" placeholder="カード名・型番で検索（例：アルファモン / BT27-103）" autocomplete="off" aria-label="カード検索"></p>
<p class="muted" id="count"></p>
<div class="cards" id="results"></div>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
var DATA = window.DIGIMON_DATA.cards;
var q = document.getElementById('q'), out = document.getElementById('results'),
    count = document.getElementById('count');
function yen(n){ return n==null ? '—' : '¥' + n.toLocaleString('ja-JP'); }
function render(){
var t = q.value.trim().toLowerCase();
var hits = t ? DATA.filter(function(c){
return c.name.toLowerCase().indexOf(t) >= 0 ||
c.cardCode.toLowerCase().indexOf(t) >= 0 ||
c.code.toLowerCase().indexOf(t) >= 0;
}) : DATA.slice(0, 24);
count.textContent = hits.length + '件';
out.innerHTML = hits.slice(0, 100).map(function(c){
return '<div class="card"><div class="card-top">' +
(c.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+c.img+'" alt="'+c.name+' '+c.cardCode+' '+c.rarity+' カード画像" loading="lazy" decoding="async">'
       : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>') +
'<div class="card-main"><div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
'<div class="code">'+c.cardCode+'</div>' +
'<span class="chip rarity">'+c.rarity+'</span><span class="chip series">'+c.series+'</span></div></div>' +
'<div class="price-row"><span>販売価格（最安）</span><b>'+yen(c.sell)+'</b></div>' +
'<div class="price-row"><span>'+(c.buyLabel||'買取価格')+'</span><b>'+yen(c.buy)+'</b></div></div>';
}).join('') || '<p class="muted">該当するカードがありません。</p>';
}
q.addEventListener('input', render);
render();
})();
</script>`,
  { active: "search" });

// ---------- BOX（BOX商品はこのページのみ） ----------
page("box/index.html", "/box/", "BOX価格",
  "デジモンカードゲームのBOX（未開封ボックス）の買取価格・販売価格。",
  `<h1>BOX価格</h1>
<p class="muted">未開封BOXの価格はこのページにまとめて掲載しています。</p>
${boxCards.length
    ? `<div class="cards">${[...boxCards].sort((a, b) => (b.basePrice ?? 0) - (a.basePrice ?? 0)).map((c, i) => cardHtml(c, i + 1)).join("")}</div>`
    : `<div class="panel muted">現在、価格を記録しているBOXはありません。</div>`}`);

// ---------- about / privacy / contact ----------
page("about/index.html", "/about/", "このサイトについて",
"デジモンカード買取＆販売価格観測所の概要、価格データの出典と更新頻度、免責事項。",
`<h1>このサイトについて</h1>
<h2>概要</h2>
<p>デジモンカード買取＆販売価格観測所は、デジモンカードゲーム（デジカ）のカード価格を毎日記録し、推移を公開する個人サイトです。同じ型番のカードでも仕様（パラレル等）ごとに分けて記録しています。</p>
<h2>価格データの出典</h2>
<ul>
<li>買取価格：<a href="https://yuyu-tei.jp/top/digi" rel="nofollow">遊々亭</a>と<a href="https://fullahead-buy.com/" rel="nofollow">フルアヘッド</a>の買取表。2店の価格を並べて表示し、高い方を「最高買取」として表示しています。実買取価格がないカードはPRICE BASEの買取目安を表示します。</li>
<li>販売価格：<a href="https://yuyu-tei.jp/top/digi" rel="nofollow">遊々亭</a>のオンラインショップ表示価格（最安）。在庫がないカードは、直近に在庫があった時点の価格とその記録日を表示しています。</li>
<li>買取目安：<a href="https://price-base.com/useful/digimon-kaitori" rel="nofollow">PRICE BASE</a>の高額買取表に掲載された価格。実買取価格がないカードについて、買取相場の目安として表示します。</li>
<li>フリマ相場：<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>で現在出品中の価格（型番＋レアリティで仕様ごとに集計した平均・中央値・最安値・出品数）。</li>
<li>カード基本情報・画像：<a href="https://digimoncard.com/" rel="nofollow">デジモンカードゲーム公式サイト</a>のカードリスト。画像は無加工で表示しています。</li>
<li>更新頻度：価格記録は1日1回（朝）です。記録は「変化した日だけ」残す方式のため、価格が動いていない期間は記録が増えません。</li>
<li>価格は出典サイトの公開情報に基づく参考値です。実際の買取・販売価格は各店舗の査定・在庫状況によって変動します。</li>
</ul>
<h2>買い時判定について</h2>
<p>各カードの「買い時」判定は、基準価格（販売価格→フリマ相場→買取価格→買取目安の優先順で採用した価格）と史上最安値との距離をもとにした単純な目安です。投資助言ではありません。</p>
<h2>免責事項</h2>
<p>本サイトの情報は正確性・完全性を保証するものではありません。価格情報の利用により生じたいかなる損害についても、当サイトは責任を負いません。買取・購入の最終判断は、各店舗の最新情報をご確認のうえ、ご自身の責任で行ってください。</p>
<p>本サイトは個人が運営するファンサイトです。デジモンカードゲームおよび各カードの権利は、株式会社バンダイおよび各権利者に帰属します。</p>`);

page("privacy/index.html", "/privacy/", "プライバシーポリシー",
"デジモンカード買取＆販売価格観測所のプライバシーポリシー（広告・アクセス解析・個人情報の扱い）。",
`<h1>プライバシーポリシー</h1>
<p>本サイト（デジモンカード買取＆販売価格観測所）における個人情報の取り扱いについて、以下のとおり定めます。</p>
<h2>広告について</h2>
<p>本サイトでは、第三者配信の広告サービス「Google AdSense」を利用しています。広告配信事業者は、ユーザーの興味に応じた広告を表示するため Cookie を使用することがあります。Cookie を無効にする方法や Google AdSense の詳細は、Google の「広告 – ポリシーと規約」をご確認ください。</p>
<h2>アフィリエイトプログラムについて</h2>
<p>本サイトは、楽天アフィリエイト等のプログラムに参加しています。リンク経由で商品を購入された場合、本サイトに紹介料が支払われることがあります。詳細は<a href="/pr/">広告・アフィリエイトについて</a>をご覧ください。</p>
<h2>アクセス解析について</h2>
<p>本サイトでは、サイトの利用状況を把握するためにアクセス解析ツールを利用する場合があります。これらは Cookie を使用してトラフィックデータを収集しますが、個人を特定する情報は含まれません。</p>
<h2>個人情報の利用目的</h2>
<p>お問い合わせ等で取得した個人情報は、回答や必要な連絡のためにのみ利用し、それ以外の目的では利用しません。</p>
<h2>免責事項</h2>
<p>本サイトの情報は正確性・完全性を保証するものではありません。本サイトの利用により生じた損害について、当サイトは責任を負いかねます。価格情報は参考値であり、買取・購入の際は各店舗の最新情報をご確認ください。</p>
<h2>著作権について</h2>
<p>本サイトに掲載されている価格データの出典は各販売・買取サイトに、カード画像等の権利は株式会社バンダイおよび各権利者に帰属します。本サイトは個人が運営するファンサイトです。</p>
<h2>プライバシーポリシーの変更</h2>
<p>本ポリシーは、法令の変更等に応じて予告なく変更することがあります。変更後の内容は本ページに掲載した時点で効力を生じます。</p>`);

page("contact/index.html", "/contact/", "お問い合わせ",
  `${SITE}へのお問い合わせ。`,
  `<h1>お問い合わせ</h1>
<p>お問い合わせ：<a href="mailto:a84@muse.ai">a84@muse.ai</a></p>
<p>価格データの誤り・掲載内容に関するご指摘は、出典元の価格と照合のうえ、次回以降の記録で修正します。価格は1日1回の記録のため、現在の価格と異なる場合があります。あらかじめご了承ください。</p>
<p>権利者様からの掲載に関するご連絡がありましたら、内容を確認のうえ速やかに対応いたします。</p>
<p><a href="/about/">このサイトについて</a>／<a href="/">トップへ戻る</a></p>`);

page("pr/index.html", "/pr/", "PR表記",
  `${SITE}の広告・アフィリエイトプログラムに関する表記。`,
  `<h1>PR表記</h1>
<h2>広告について</h2>
<p>当サイトでは、第三者配信の広告サービス（Google AdSense）を利用しています。広告配信事業者は、ユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アフィリエイトプログラムについて</h2>
<p>当サイトの一部リンクには、楽天アフィリエイト等のアフィリエイトリンクが含まれる場合があります。リンク先の商品価格・在庫状況は変動しますので、最新の情報は各販売ページでご確認ください。</p>
<h2>価格データとの関係</h2>
<p>広告の掲載やアフィリエイトによる収益・手数料の有無が、当サイトが記録する価格データ・指数・買い時判定に影響することはありません。価格は出典元の公開価格をそのまま記録しています。</p>`);

// ---------- その他ファイル ----------
// サイトアイコンを dist ルートへ配置する。
// アイコンは社長承認後に scripts/make_icon.py で生成する想定で、
// リポジトリには base64 形式 (assets/icon/<name>.b64) で同梱し、
// ここで元のファイル名に戻す。未作成の間は配置もリンクもしない。
if (HAS_ICONS) {
  for (const fn of ICON_FILES) {
    const b64 = fs.readFileSync(path.join(ICON_DIR_P, fn), "utf8");
    fs.writeFileSync(path.join(DIST, fn.slice(0, -4)),
      Buffer.from(b64.replace(/\s+/g, ""), "base64"));
  }
}
// ヘッダーバナー（やらおん式のキャラ絵ヘッダー）を dist/assets/
// header.webp へ配置する。アセットが無い間は挿入しない。
if (HAS_HEADER) {
  const dst = path.join(DIST, "assets");
  fs.mkdirSync(dst, { recursive: true });
  fs.writeFileSync(path.join(dst, "header.webp"),
    Buffer.from(fs.readFileSync(HEADER_B64, "utf8").replace(/\s+/g, ""), "base64"));
  for (const w of [800, 1200, 1600]) {
    const vf = path.join(BASE, "assets", `header-${w}.webp.b64`);
    if (fs.existsSync(vf)) fs.writeFileSync(path.join(dst, `header-${w}.webp`),
      Buffer.from(fs.readFileSync(vf, "utf8").replace(/\s+/g, ""), "base64"));
  }
}
// 自前配信のカード画像を dist へ復元する（他観測所と同方式）。
// リポジトリには base64 形式 (assets/card-img/<slug>.webp.b64) で
// 同梱し、ここで .webp に戻す。
const CARD_IMG_SRC = path.join(BASE, "assets", "card-img");
if (fs.existsSync(CARD_IMG_SRC)) {
  const dst = path.join(DIST, "assets", "card-img");
  fs.mkdirSync(dst, { recursive: true });
  for (const fn of fs.readdirSync(CARD_IMG_SRC)) {
    if (fn.endsWith(".webp.b64")) {
      const b64 = fs.readFileSync(path.join(CARD_IMG_SRC, fn), "utf8");
      fs.writeFileSync(path.join(dst, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    }
  }
  // カード画像のブラウザキャッシュ再検証（2026-12-09、全観測所共通）:
  // Xserver のブラウザキャッシュ設定が画像に max-age=31536000（1年）を
  // 付けるため、差し替えた画像が訪問者のブラウザに届かない事故が
  // 起きた。画像URLは変えず（SEO配慮）、このディレクトリだけ
  // .htaccess で再検証ありにする。
  fs.writeFileSync(path.join(dst, ".htaccess"),
    "<IfModule mod_headers.c>\n" +
    "  Header set Cache-Control \"no-cache\"\n" +
    "</IfModule>\n" +
    "<IfModule mod_expires.c>\n" +
    "  ExpiresActive On\n" +
    "  ExpiresDefault \"access plus 0 seconds\"\n" +
    "</IfModule>\n");
}
// IndexNow キーファイルを dist ルートへ配置する（Bing系検索エンジンへの即時通知用）。
writePage(`${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
writePage("site.webmanifest", JSON.stringify({
  name: SITE,
  short_name: "デジモンカード買取＆販売価格観測所",
  start_url: "/",
  display: "standalone",
  background_color: "#eff6ff",
  theme_color: "#1d4ed8",
  icons: HAS_ICONS ? [
    { src: `/icon-192.png?v=${ICON_V}`, sizes: "192x192", type: "image/png" },
    { src: `/icon-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png" },
    { src: `/icon-maskable-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png",
      purpose: "maskable" },
  ] : [],
}, null, 2) + "\n");
writePage("style.css", CSS);
writePage("assets/app.js", APP_JS);
writePage("assets/cards-data.js", CARDS_DATA_JS);
writePage("404.html", layout({
  title: "ページが見つかりません", desc: "お探しのページは見つかりませんでした。",
  path: "/404.html",
  body: `<h1>ページが見つかりません</h1><p><a href="/">トップへ戻る</a>／<a href="/all-card/">カード一覧</a></p>`,
}));
writePage("robots.txt",
  `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`);
writePage("ads.txt",
  "google.com, pub-9549524315892885, DIRECT, f08c47fec0942fa0\n");
// 存在しないURLが500になる問題の修正（2026-12-11品質チェックで発見、全サイト共通）。
// ルートに ErrorDocument が無いと Xserver 側で 500 になるため、生成した
// 404.html を明示的に紐付ける。
// PDCA 2026-12-14 GSC通知対応：親ディレクトリ（/card/等）にindexが無く403になっていた。
// .htaccessの301が本線、index.htmlは301が効かない環境向けフォールバック（サイトマップには入れない）。
for (const [dir, target, label] of [["card","/all-card/","カード一覧"]]) {
  writePage(`${dir}/index.html`, `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>${label} | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}${target}">
<meta http-equiv="refresh" content="0; url=${target}">
</head><body><p><a href="${target}">${label}へ移動します</a></p></body></html>`);
}
// PDCA 2026-12-14: 存在しないURLが500になる問題。親public_html/.htaccessの
// WordPressリライト規則がサブドメインへ継承され、ErrorDocumentの内部
// リダイレクトを壊している疑い。まずデジモンでRewriteEngine Offを検証し、
// 効けば残りサイトへ横展開する。
writePage(".htaccess", "RewriteEngine Off\n" +
  "ErrorDocument 404 /404.html\n" +
  "RedirectMatch 301 ^/card/?$ /all-card/\n" +
  "<IfModule mod_headers.c>\n" +
  "  <FilesMatch \"\\.webp$\">\n" +
  "    Header set Cache-Control \"public, max-age=604800\"\n" +
  "  </FilesMatch>\n" +
  "</IfModule>\n");
writePage("sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  sitemapUrls.map((u) => `<url><loc>${ORIGIN}${u}</loc><lastmod>${today}</lastmod></url>`).join("\n") +
  `\n</urlset>\n`);

console.log(`generated: ${sitemapUrls.length} pages (cards=${pubs.length}, series=${seriesList.length}, rarities=${rarityList.length}, indexMembers=${indexMembers.length}) -> ${DIST}`);

// ---------- リンク整合性ガード（PDCA 2026-12-07、全観測所共通） ----------
// 生成した全 HTML の内部リンク（href="/..."）が、生成物ファイル
// として実在するかを生成直後に総点検する。
{
  const htmlFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html")) htmlFiles.push(p);
    }
  };
  walk(DIST);
  const resolveInternal = (raw) => {
    const p = raw.split("#")[0].split("?")[0];
    if (!p) return true;
    if (p === "/") return fs.existsSync(path.join(DIST, "index.html"));
    const rel = p.replace(/^\//, "");
    if (p.endsWith("/")) return fs.existsSync(path.join(DIST, rel, "index.html"));
    if (rel.split("/").pop().includes("."))
      return fs.existsSync(path.join(DIST, rel));
    return fs.existsSync(path.join(DIST, rel, "index.html")) ||
      fs.existsSync(path.join(DIST, rel));
  };
  const deadLinks = new Map(); // href -> 参照元ページ数
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    for (const m of html.matchAll(/href="(\/[^"]*)"/g)) {
      const href = m[1];
      if (href.startsWith("//")) continue;
      if (!resolveInternal(href)) {
        deadLinks.set(href, (deadLinks.get(href) || 0) + 1);
      }
    }
  }
  // ヒーロークラスガード（2026-12-10 文字重なりPDCA）: バナー専用
  // .hero（line-height:0）をテキスト要素が流用すると文字行が潰れて
  // 重なる。全ページで .hero はバナーの1件だけが正常（トップ限定の
  // 検査では詳細ページの価格ボックス流用を見逃したため全ページ検査）。
  let heroBad = 0;
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    const uses = (html.match(/class="hero"/g) || []).length;
    if (uses > 1) { // 0件はリダイレクト専用ページ等で正常
      heroBad++;
      const l = `${path.relative(DIST, f)}: .hero 使用 ${uses} 件（バナーの1件が正常。テキストは .hero-panel 等の別クラスを使うこと）`;
      console.log(`::warning::[ヒーローガード] ${l}`);
      console.warn(`⚠⚠⚠ [ヒーローガード] ${l}`);
    }
  }
  console.log(`[ヒーローガード] 全${htmlFiles.length}ページ検査 / 異常 ${heroBad} ページ`);
  console.log(`[リンクガード] 内部リンク総点検: 対象 ${htmlFiles.length} ページ / リンク切れ ${deadLinks.size} 件`);
  if (deadLinks.size) {
    const list = [...deadLinks.entries()]
      .map(([h, n]) => `${h}（${n}ページから参照）`).join(", ");
    const l = `内部リンク切れ ${deadLinks.size} 件: ${list}`;
    console.log(`::warning::[リンクガード] ${l}`);
    console.warn(`⚠⚠⚠ [リンクガード] ${l}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `\n### ⚠ リンクガード警告\n- ${l}\n`);
      } catch { /* サマリー書き込み失敗はビルドを止めない */ }
    }
  }
}
