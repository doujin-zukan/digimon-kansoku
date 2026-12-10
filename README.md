# デジモンカード買取＆販売価格観測所

https://digimon.kurousagi-investor.com/

デジモンカードゲーム（デジカ）のカードについて、遊々亭の販売価格・
買取価格、フルアヘッドの買取価格、PRICE BASEの買取目安、
Yahoo!フリマの相場を毎日記録する価格観測サイト。
同じ型番でも仕様（通常版／パラレル `_p1`／希少パラレル `_p2`）ごとに
分けて記録する。出典調査は `research-sources.md`、経緯は `STATUS.md`。

## 構成

- `scripts/collect.py` — 収集器（フェーズ1・データ基盤側）
- `scripts/db_io.py` — DBのSQLダンプ入出力（フェーズ1側。
  リポジトリには `data/kansoku.sql` を持つ）
- `scripts/generate_site.mjs` — サイト生成（`site-build/dist/` へ出力）
- `scripts/verify_site.mjs` — 生成後の検証（広告スロット・リンク切れ・
  ヒーローガード・JS構文・sitemap一致など）
- `scripts/deploy_ftp.py` — FTP差分同期デプロイ
- `assets/card-img/<code小文字>.webp.b64` — 自前配信カード画像
  （存在するものだけ配信。無いカードは画像なし表示で公開する）
- `assets/icon/*.b64` / `assets/header.webp.b64` — アイコン・
  ヘッダーバナー（存在する場合だけ生成器が挿入）
- `icon-candidates/` — アイコン候補（社長選択待ち）

## DBスキーマ契約

- `cards(code PK, base_code, name, set_code, set_name, collector_number,
  rarity, finish DEFAULT 'normal', image_url, first_seen, last_seen)`
- `prices(code, source, date, price, stock, PK(code,source,date))`
  change-only記録。source は `yuyutei_sell` / `yuyutei_buy` /
  `fullahead` / `pricebase` / `furima`
- `furima_stats(code, date, mean, median, count, min, PK(code,date))`
- `runs(date, source, fetched, stored, note, PK(date,source))`
- code形式: 通常版=型番（`BT27-103`）、パラレル=`BT27-103_p1` / `_p2`

## 表示ルール（観測所標準）

- 公開: 一度でも価格が付いたカードは全部公開（金額しきい値なし）。
  価格皆無だけ非公開。BOXは `/box/` のみ。
- 買取: 実買取（遊々亭・フルアヘッド）を店別に並べ最高買取を明示。
  無い場合だけPRICE BASE買取目安。
- 販売: 遊々亭最安が軸。在庫0は現在価格にせず直近在庫あり価格＋
  記録日。無ければ空欄（未取得ラベルなし）。
- フリマ相場: 中央値・最安・出品数。価格推移グラフは最後の記録価格を
  今日まで伸ばす。
- ランキング（総合・最高買取店別比較・販売最安・高騰/下落トレンド
  符号分離＋週間補完）、デジモン指数（上位100種固定バスケット、
  構成銘柄に型番併記）、弾・区分別／レアリティ別一覧、
  ポートフォリオ（`/mylist/`、localStorageキー `digimon-mylist`、
  販売/買取合計・外す→元に戻す・共有URL）、検索（カード名・型番）。
- 手動広告スロットは生成器既定値（Secrets非依存。
  `ADSENSE_CODE` / `ADSENSE_SLOT_HTML` があれば優先）。
  ヘッダー非追従、下部固定ナビ、姉妹サイト・法務・連絡先・aboutは
  サイドバー（スマホ☰）内のみ。

## 日次更新

GitHub Actions `daily-update` が毎日07:30 JSTに
収集→生成→検証→FTPデプロイ→IndexNow通知→DBコミットを実行する。
手動実行（workflow_dispatch）も可能。timeout 120分。

必要なSecrets: `FTP_HOST` / `FTP_USER` / `FTP_PASSWORD`
（`ADSENSE_CODE` / `ADSENSE_SLOT_HTML` は任意）。

IndexNowキー: `5bd188a3e426c670a7b760da9a716db0`
（生成時に dist ルートへ `<key>.txt` を出力）。

## ローカルでの生成・検証

```sh
python3 scripts/db_io.py restore   # kansoku.db が無い場合のみ
node scripts/generate_site.mjs     # KANSOKU_DB でDBパス上書き可
node scripts/verify_site.mjs
```
