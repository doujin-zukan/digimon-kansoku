// デジモンカード観測所 ステージング検証（生成後に実行する）
// 使い方: node scripts/generate_site.mjs && node scripts/verify_site.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(BASE, "site-build", "dist");
const htmlFiles = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".html")) htmlFiles.push(p);
  }
};
walk(DIST);
// 親ディレクトリ403対策のリダイレクト用フォールバック（meta refreshのみ、
// 広告・ナビなし、sitemap非掲載）は通常ページではないため全ページ検査から除外する。
const redirectStubs = htmlFiles.filter((f) =>
  /http-equiv="refresh"/.test(fs.readFileSync(f, "utf8")));
for (const f of redirectStubs) htmlFiles.splice(htmlFiles.indexOf(f), 1);

let fail = 0;
const check = (label, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${extra ? " " + extra : ""}`);
  if (!cond) fail++;
};
const texts = htmlFiles.map((f) => fs.readFileSync(f, "utf8"));
const count = (re) => texts.filter((t) => re.test(t)).length;
const n = htmlFiles.length;

check("生成ページ数", n > 0, `${n}ページ`);
check("親ディレクトリ用リダイレクトstub存在", redirectStubs.length >= 1,
  redirectStubs.map((f) => path.relative(DIST, f)).join(","));
check("手動広告スロット（div.ad-slot）全ページ", count(/class="ad-slot[ "]/) === n);
check("スロットID 9533069498 全ページ", count(/data-ad-slot="9533069498"/) === n);
check("手動広告2〜4枠 全ページ", texts.every((t) => { const c = (t.match(/data-ad-slot=/g) || []).length; return c >= 2 && c <= 4; }));
check("発行者 ca-pub-9549524315892885 全ページ",
  count(/ca-pub-9549524315892885/) === n);
check("auto+全幅レスポンシブ 全ページ",
  count(/data-ad-format="auto" data-full-width-responsive="true"/) === n);
check("ヘッダー追従なし（position:sticky 0件）",
  count(/position:\s*sticky/) === 0);
check("下部固定ナビ 全ページ", count(/class="bottom-nav"/) === n);
check("PWAマニフェスト参照 全ページ", count(/site\.webmanifest/) === n);
check("検索リンク 全ページ", count(/href="\/search\/"/) === n);
check("ポートフォリオリンク 全ページ", count(/href="\/mylist\/"/) === n);
check("未取得ラベルなし",
  count(/価格未取得|掲載中の価格はありません|現在、掲載中の買取価格/) === 0);
// ヒーローガード: .hero はヘッダーバナー専用（line-height:0）。
// テキスト要素が流用すると文字が重なるため、全ページで最大1件。
const heroBad = htmlFiles.filter((f, i) =>
  (texts[i].match(/class="hero"/g) || []).length > 1);
check("ヒーローガード全ページ（.hero は最大1件）", heroBad.length === 0,
  heroBad.map((f) => path.relative(DIST, f)).join(","));
// サムネイル alt が空でない（カード名入り）こと
check("サムネイルalt空なし", count(/<img class="thumb[^"]*"[^>]*alt=""/) === 0);
for (const f of ["site.webmanifest", "robots.txt", "sitemap.xml", "style.css",
  "assets/app.js", "assets/cards-data.js", "search/index.html",
  "mylist/index.html", "ranking/index.html", "box/index.html",
  "all-card/index.html", "chart-index/index.html",
  "series/index.html", "rarity/index.html"]) {
  check(`存在 ${f}`, fs.existsSync(path.join(DIST, f)));
}
const keyFiles = fs.readdirSync(DIST)
  .filter((f) => /^[0-9a-f]{32}\.txt$/.test(f));
check("IndexNowキーファイル", keyFiles.length === 1, keyFiles.join(","));
if (keyFiles.length === 1) {
  const body = fs.readFileSync(path.join(DIST, keyFiles[0]), "utf8").trim();
  check("IndexNowキー内容一致", body === keyFiles[0].replace(".txt", ""));
}
const sitemap = fs.readFileSync(path.join(DIST, "sitemap.xml"), "utf8");
// 404.html は sitemap に載せないため、ページ数-1 と一致するのが正常。
const sitemapN = (sitemap.match(/<url>/g) || []).length;
check("sitemap URL数=ページ数-1（404除く）", sitemapN === n - 1,
  `${sitemapN}/${n}`);
// 内部リンク切れ総点検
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
const dead = new Map();
for (const t of texts) {
  for (const m of t.matchAll(/href="(\/[^"]*)"/g)) {
    if (m[1].startsWith("//")) continue;
    if (!resolveInternal(m[1])) dead.set(m[1], (dead.get(m[1]) || 0) + 1);
  }
}
check("内部リンク切れ0", dead.size === 0,
  [...dead.entries()].map(([h, c]) => `${h}(${c})`).join(", "));
// インラインJSの構文チェック（全ページ。src付き・JSON-LDは除外）
let jsBad = 0;
htmlFiles.forEach((f, i) => {
  for (const m of texts[i].matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    try { new Function(m[1]); }
    catch (e) { jsBad++; console.log(`JS構文エラー ${path.relative(DIST, f)}: ${e.message}`); }
  }
});
check("インラインJS構文 全ページ", jsBad === 0);
for (const rel of ["assets/app.js", "assets/cards-data.js"]) {
  try {
    new Function(fs.readFileSync(path.join(DIST, rel), "utf8"));
    check(`${rel} 構文`, true);
  } catch (e) { check(`${rel} 構文`, false, e.message); }
}
check("localStorageキー digimon-mylist",
  fs.readFileSync(path.join(DIST, "assets/app.js"), "utf8")
    .includes("digimon-mylist"));
// 価格判定（2026-12-12 社長指示）: 全カードページに判定UI、または
// 記録皆無カード向けの「判定できません」表示があること。判定UIが
// あるページには入力欄と判定ボタンが揃い、app.js に判定処理がある。
const cardIdx = htmlFiles
  .map((f, i) => [f, i])
  .filter(([f]) => path.relative(DIST, f).startsWith("card" + path.sep));
const pcUi = cardIdx.filter(([, i]) => texts[i].includes("data-price-check"));
const pcNone = cardIdx.filter(([, i]) =>
  texts[i].includes("判定に使える価格記録がまだないため"));
check("カードページ価格判定UI（全カードページ）",
  cardIdx.length > 0 && pcUi.length + pcNone.length === cardIdx.length,
  `UI ${pcUi.length} / 判定不可表示 ${pcNone.length} / カード ${cardIdx.length}`);
check("価格判定UIに入力欄と判定ボタン",
  pcUi.every(([, i]) => texts[i].includes('class="pc-input"') &&
    texts[i].includes("data-pc-btn") && texts[i].includes("判定する")));
check("app.jsに価格判定処理",
  fs.readFileSync(path.join(DIST, "assets/app.js"), "utf8")
    .includes("data-price-check"));

console.log(fail ? `\n${fail}件 FAIL` : "\nALL PASS");
process.exit(fail ? 1 : 0);
