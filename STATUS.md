# デジモンカードゲーム観測所 出典調査 STATUS

## 2026-12-10 13:23 調査開始
- ディスク確認: `df -h` → /home/hatch (150G) 使用73G / 空き77G (49%)。空き30GB以上を確認、調査続行可。
- 前例: ~/workspace/gundam-kansoku/research-sources.md を読了。フォーマット（公式マスター/買取/販売/フリマ/ライバル/概算/申し送り）に倣う。
- 方針: すべて通常HTTP (curl, ブラウザUA, 間隔1秒以上) で実取得。ブラウザ巡回なし。支出ゼロ。
- 生データは /tmp/digimon-research に置き、検証後に削除する。保持は成果物ドキュメントのみ。

## チェックポイント
- [ ] 1. 公式カードマスター (digimoncard.com)
- [ ] 2. 買取出典 (フルアヘッド/遊々亭/カードラボ/PRICE BASE)
- [ ] 3. 販売出典 + Yahoo!フリマ
- [ ] 4. ライバル digimon-card-atari.jp 他
- [ ] 5. research-sources.md 完成 + 使用量見込み記載

## 2026-12-10 13:35 調査完了
- [x] 1. 公式マスター: 全81区分を全数カウント。一意バリアント7,711／ベース4,615型番
- [x] 2. 買取: 遊々亭(部分掲載)／フルアヘッドAPI 1,756件／PRICE BASE API 1,022件。カードラボは当VMから403で未検証
- [x] 3. 販売: 遊々亭(主)／フルアヘッド販売／カードラッシュ。カードラボは403。フリマは仕様単位で成立(実測)
- [x] 4. ライバル: digimon-card-atari.jp をサイトマップ＋個別ページまで実測
- [x] 5. research-sources.md 完成。使用量見込み記載済み
- 生データ (/tmp/digimon-research) は検証後に全削除済み。保持は research-sources.md と本STATUSのみ

## 2026-12-10 23:23 フェーズ1＋2（公開準備）開始
- 社長指示「デジモンも準備しとけ」。Galaxy準備と並行。目標：アイコン選択＋FTPパスワード入力だけで公開できる状態。
- 雛形：ガンダム観測所（カード系生成器・収集器一式）＋Pixel観測所（標準仕様）。スキーマはMTG同型（cards/prices/furima_stats/runs、change-only記録、画像 assets/card-img/<slug>.webp.b64 自前配信）。
- 出典構成（調査結論）：公式マスター（81区分）／遊々亭販売・買取（主）／フルアヘッド買取API／PRICE BASE目安API（genre=42）／Yahoo!フリマ（高額帯・仕様単位）。カードラボ・駿河屋はVM不可のためActions側IP検証を公開後課題とする（収集器はガード付きで任意出典として組み込むか判断）。
- 並行分担：A=データ基盤（マスター・収集・DB・画像）、B=生成器・ワークフロー・アイコン候補。統合検証は親担当。
- サブドメイン想定：digimon.kurousagi-investor.com。日次実行 07:30 JST。

## フェーズ1（データ基盤）
### 2026-12-10 23:23 フェーズ1開始
- 手本ガンダム収集器一式（build_master/collect_yuyutei/collect_fullahead/collect_pricebase/collect_furima/fetch_images/match_util/db_io/collect）を読了。スキーマ・change-only・打ち切りガード・衝突検出を流用し、出典固有部のみデジカ向けに適応する。
- 画像命名はガンダム実物確認：slugは非英数字をハイフン化（例 eb01-001-p1.webp.b64）。生成器互換のため同規則を採用。

## フェーズ2（生成器・ワークフロー・アイコン候補）2026-12-10 完了
- 生成器 `scripts/generate_site.mjs`（ガンダム版を適応）：サイト名「デジモンカード買取＆販売価格観測所」／https://digimon.kurousagi-investor.com 。スキーマ契約（cards/prices/furima_stats/runs、source=yuyutei_sell/yuyutei_buy/fullahead/pricebase/furima、code=_p1/_p2）に対して実装。
- カードページ：買取は遊々亭・フルアヘッド店別＋最高明示、無い場合だけPRICE BASE目安。販売は遊々亭最安、在庫0は直近在庫あり価格＋記録日（現在在庫なし注記）、無ければ空欄。フリマ中央値・最安・出品数。推移グラフは最後の記録価格を今日まで延長。価格ボックスは `.hero-price`（line-height明示、`.hero`衝突なし）。
- ランキング（総合・最高買取店別比較・販売最安・高騰/下落符号分離＋週間補完をトップとランキング両方）、デジモン指数（上位100種固定バスケット、構成銘柄に型番併記）、弾・区分別（set_name表示、BT→EX→AD→RB→ST→LM順）／レアリティ別一覧、ポートフォリオ（/mylist/、digimon-mylist、販売/買取合計、外す→元に戻す、共有URL ?c= 取込）、検索（/search/、カード名・型番）、BOXは /box/ のみ（ランキング・一覧・指数・検索から除外、カードページは残置）。
- 公開ルール：一度でも価格が付いたカード全部公開、価格皆無のみ非公開。画像は assets/card-img/<code小文字>.webp.b64 があるものだけ自前配信、無いカードは画像なし表示で公開・一覧に残す（トップのランキング/トレンド/新着欄からは標準ガードで除外）。
- 広告：手動スロット9533069498（ca-pub-9549524315892885、auto＋全幅、main冒頭 div.ad-slot）を既定値化、ADSENSE_CODE/ADSENSE_SLOT_HTML優先。ヘッダー非追従、下部固定ナビ、姉妹13件（ラブカ/ホロカ/アイカツ/アイプリ/シャドバ/MTG/モトローラ/ガンダム/Pixel/Galaxy/デジモン＋本家＋ポイ活ラボ）・法務・連絡先・aboutはサイドバー（☰）内のみ。表はスマホ横スクロール、サムネイルalt=カード名。
- PWAマニフェスト常時参照、IndexNowキー `5bd188a3e426c670a7b760da9a716db0`（新規生成、distルートへキーファイル出力）。ヘッダーバナー・アイコンは assets/header.webp.b64 / assets/icon/ 存在時のみ挿入。
- 品質ガード：リンク切れ・画像なし公開件数・センチネル価格・重複・販売<買取逆転を生成時ログ＋警告。
- 検証 `scripts/verify_site.mjs`（Pixel版適応）：ページ数、リンク切れ0、広告全ページ、sticky 0、sitemap一致（404除く）、インラインJS構文全ページ、ヒーローガード全ページ、alt空なし、IndexNow、digimon-mylist。
- フィクスチャ検証：/tmpに54種（パラレル・BOX・価格なし・在庫0・目安のみ含む）＋価格履歴のDBとダミー画像10枚で生成79ページ→verify ALL PASS。BOXは/box/と自カードページのみ出現、価格なしは非公開を確認。スマホ幅390pxでトップ/カード/ランキングをヘッドレスChromium実レンダリング目視（カードページの箱閉じ忘れ・下部ナビ折り返し・統計グリッドを修正済み）。検証用dist・フィクスチャ・ダミー画像は削除済み。本番DB未接触。
- アイコン候補3案 `icon-candidates/`（README付き）：Aアグモン（黄・薄緑目・濃青背景）／Bガブモン（青白縞フード＋角・赤目・橙背景）／Cパタモン（翼耳・青目・青緑背景）。顔アップ・無地背景。社長選択待ち（未選択のため assets/icon 未作成＝アイコンlinkなしで生成される）。
- ワークフロー `.github/workflows/daily.yml`：cron "30 22 * * *"（07:30 JST）＋workflow_dispatch、DB復元→collect.py→生成→検証→FTP（scripts/deploy_ftp.py ガンダム版複製）→IndexNow→DBダンプ＆コミット（assets/card-img含む）、timeout 120分。YAML妥当性確認済み。
- README.md 作成。残課題：フェーズ1統合（collect.py/db_io.py/実DB・実画像での生成検証）、アイコン選択後のassets/icon・header作成、リポジトリ・サブドメイン・Secrets・FTPは未実施（指示どおり）。
### 2026-12-10 23:31 マスター構築完了
- 公式全81区分を取得（カテゴリIDは選択肢から実測、research記載と一致）。延べ7,719行→一意7,711バリアント、ベース4,615型番（research実測と完全一致）。
- 重複は8件のみ（P-049〜P-056、BT-07区分とプロモ区分に同一入手情報で重複）。配布元違いの同一型番×同一仕様は実データ上ほぼ存在せず、別配布は _P3以降の別バリアントとして公式に分かれている。判断：一意キーは型番×仕様（code）で足り、重複時は入手情報を併記して1行に束ねる。
- 重要発見（research訂正）：公式仕様は _P1/_P2 の2段階ではなく _P7 まで存在（p1=2,121 / p2=667 / p3=189 / p4=79 / p5=29 / p6=8 / p7=3）。finish は normal/p1〜p7 を保持する（308バリアントを落とさないため）。出典側の「パラレル/特別仕様/ゴールド」等は配布区分内での相対順位として読み解く設計に変更。
- set_code分布：PROMO 1,174、AD01 291、BT01〜27・EX01〜13・ST1〜26・LM01〜08・RB01。レアリティ欠落10件（トークン・2026優勝記念品等、公式表記なし）。
- 遊々亭は弾別一覧ページ（/sell|buy/digi/s/<ver>、84ver）で一括取得可能と実測（BT20販売138件）。型番検索×4,615は不要。_p2でもP-接頭辞は付く（research訂正）。買取の第2価格は旧価格（del）で傷有り価格ではない。
### 2026-12-10 23:55 価格収集（初回）
- 遊々亭：弾別一覧84→実測87ver×販売/買取を一括取得。初回 fetched=10,422 stored=9,817 unmatched=586 collision=19。未対応主因はイラストレーター版（BT05等、公式_p1〜_p4の対応順が特定不可のため厳密に不採用）、プロモ配布元表記ゆれ。&amp;実体参照・べ/ベ表記ゆれ・SPレアリティ＋(パラレル)注記の読み解きを修正し再収集中。
- フルアヘッド買取API：1,791件取得（urllibはIncompleteRead多発のためcurl経由、トークンは公開JSから実行時取得）。仕様表記は【パラレル】/【希少パラレル】/【スペシャルカード】/★/★★/【箔押し】。stored=1,663 unmatched=32 unparsed=83（サプライ等）collision=13。
- PRICE BASE目安API（genre=42）：1,022件（35ページ）stored=872 unmatched=61 unparsed=43（価格なし33＋illus表記等）collision=45（同一バリアントの重複掲載、先勝ち）。
- カードラボ・駿河屋：VM不可のため収集器なし。公開後にGitHub Actions側IPで取得可否を再検証する（残課題）。
### 2026-12-11 00:15 フリマ・異常監査・対応付け修正
- Yahoo!フリマ：対象188型番（現在価格1万円以上・高い順）で147バリアントの相場を取得。429なし。仕様マーカー（希少/★★/SP=特別、パラレル/★、無印）＋参照価格0.15〜3倍ガードで同定。
- 価格付き総数：7,400/7,711バリアント（96.0%）。出典別：遊々亭販売7,184・遊々亭買取2,891・フルアヘッド買取1,653・PRICE BASE目安839・フリマ147。
- 異常監査（販売<買取逆転・出典間乖離）：初回は逆転286件（>3倍30件）。主因と修正：
  1. PRICE BASE重複掲載の最大値先勝ち→最小価格採用に変更（EX13-016_p2等）。
  2. PRICE BASE無印表記C/U/R高額（BT19-010 Cに20,000円等、仕様マーカー欠落パラレル）→1,000円以上は不採用ガード追加。
  3. フルアヘッド【スペシャルカード】がLM/プロモ再録_p2へ付着（BT16-046、販売の9.4倍逆転）→本弾内パラレルが_p1のみの場合は_p1へ写像。
  4. 配布元ヒント中の型番（BT-20発売記念大会）で本弾版に誤一致（BT20-090優勝版7,000円が通常版へ付着）→セットコードトークンは先頭/【】内のみ有効化し、配布元一致度スコア（bigram重なり）で最良候補に絞る方式へ変更。
- 修正後：逆転263件（>3倍17件）。残りは大半がPRICE BASE目安のSEC通常版高値（販売は在庫0・安値のまま等、目安側の古さ/仕様曖昧さ）で、補助出典として許容範囲と判断。買取出典間5倍以上乖離12件も大半がPRICE BASE目安の乖離。遊々亭内（販売 vs 買取）の大幅逆転はなし。
- 遊々亭再収集後：fetched=10,422 unmatched=344（586→344）collision=19。未対応主因はイラストレーター版・プロモ配布元表記ゆれ（厳密同定のため不採用）。
### 2026-12-11 01:09 フェーズ1完了
- 画像：価格付き7,400バリアント全件取得（失敗0）。公式PNG（430x600）を解像度維持でWebP化（quality=90）し assets/card-img/<slug>.webp.b64 に保存、計1.1GB（b64込み）。命名はガンダム方式（bt27-103-p1.webp.b64）。途中5,215件時点で公式サーバーがタイムアウト連発（レート制限とみられる）→一時停止後、並列3で再開して完走。日次収集でも並列を上げすぎないこと（fetch_images.py --workers、既定5。初回一括時は3推奨）。未取得は価格なし311バリアントのみ（画像なしでもカードは除外しない。価格が付いた時点で日次収集が取得する）。
- data/kansoku.sql ダンプ出力（20,585行・2.8MB）＋復元検証済み（cards=7,711 / prices=12,714 / furima_stats=147 / runs=5）。rawキャッシュ・一時ファイルは削除済み。保持物は scripts/ 一式（build_master / collect_yuyutei / collect_fullahead / collect_pricebase / collect_furima / fetch_images / match_util / db_io / collect）、data/kansoku.db・kansoku.sql・selfhost_checked.txt、assets/card-img/。
- runs の yuyutei stored=260 は再開実行分のみの挿入数（初回9,817＋修正再収集で追加・変更260。最終DBの遊々亭行数は販売7,184＋買取2,891）。
- 残課題：
  1. カードラボ・駿河屋はVM不可（403/TLS切断）。GitHub Actions側IPで取得可否を再検証し、取れれば販売出典を追加する。
  2. イラストレーター版（BT05等）・Memory Boost! Set等の配布元表記は公式_pNとの対応順が特定できず不採用のまま（遊々亭未対応344件の主因）。対応表が作れれば回収可能。
  3. PRICE BASE目安はSEC通常版等で販売価格を大きく上回る掲載が残る（逆転>3倍17件の大半）。補助出典として表示時に主出典と区別すること。
  4. フリマは1万円以上・最大300型番の設計（初回188型番→147件）。対象拡大は429状況を見て判断。
  5. 画像1.1GBはリポジトリ容量として重い。公開時の投入方法（分割push等）はフェーズ2で要検討。

## 2026-12-11 01:12 統合検証完了（公開準備完了）
- フェーズ1（データ）とフェーズ2（生成器）を統合。画像命名の不一致（実ファイル bt27-103-p1.webp.b64 ハイフン形式 vs 生成器の code小文字アンダースコア想定）を生成器側スラッグ変換（_→-）で修正。
- 実DBで生成：7,499ページ（カード7,400／シリーズ77／レアリティ8／指数構成100）。verify_site.mjs ALL PASS（リンク切れ0、広告スロット9533069498全ページ、position:sticky 0件、sitemap一致、ヒーローガード全7,500ページ異常0）。
- スマホ幅390pxでトップ／カード（BT27-103_p2）／ランキングをヘッドレスChromium実レンダリング目視：文字重なり・表のはみ出しなし、画像・価格表示正常。
- 品質ガード：画像なし公開カード0件。販売<買取224件（大半PRICE BASE目安の古さ、フェーズ1監査済み・許容）。
- 検証用dist（914MB）は削除済み。再生成は node scripts/generate_site.mjs。
- アイコン候補3案：Aアグモン／Bガブモン／Cパタモン（icon-candidates/、README付き）。選択後に assets/icon＋header.webp.b64 作成が必要。
- 残る公開作業（親＋社長）：アイコン選択→アイコン/ヘッダー組込、リポジトリ作成（画像1.1GBは分割push検討）、サブドメイン digimon.kurousagi-investor.com＋SSL＋FTP、Secrets登録（FTP_PASSWORDは社長入力）、初回実行→本番で広告タグ＋配信確認、Search Console送信、姉妹サイトへデジモン追加、カードラボ・駿河屋のActions側IP検証。

### ads.txt 欠落修正（2026-12-11）
- 本番 /ads.txt が500（生成器が ads.txt を出力していなかった）。ラブカ・ホロカのみ生成器出力ありで200、他観測所は全て同じ欠陥だった。
- 修正：scripts/generate_site.mjs の robots.txt 出力直後に ads.txt 出力を追加（google.com, pub-9549524315892885, DIRECT, f08c47fec0942fa0）。
- 公開完了条件に ads.txt 200確認を含める（再発防止）。

## 2026-12-11 フェーズ3（アイコンB案ガブモン・ヘッダー組込、公開準備最終化）
- 社長がアイコンB案（ガブモン）を選択。`scripts/make_icon.py` でアイコン一式（favicon.ico/png・icon-192/512・maskable-512・apple-touch-icon、各 .b64、計約840KB）とヘッダーバナー（assets/header.webp.b64、2240×1120、Galaxy形式：左角丸フレームのガブモン＋右「デジモンカード／買取＆販売価格観測所」、橙グラデーション）を生成。プレビューは `icon-candidates/header-preview.webp`（社長確認用）。
- ads.txt 出力は生成器に組込済みを確認（robots.txt 直後、`google.com, pub-9549524315892885, DIRECT, f08c47fec0942fa0`）。dist/ads.txt の内容一致も確認。
- 再生成：7,499ページ（カード7,400）、verify_site.mjs ALL PASS（リンク切れ0、広告スロット9533069498全ページ、position:sticky 0件、sitemap一致、ヒーローガード全7,500ページ異常0）。distにアイコン6点・assets/header.webp・ads.txt が配置されることを確認。販売<買取224件の品質ガード警告はフェーズ1監査済み（PRICE BASE目安の古さ）で許容。
- スマホ幅390px実レンダリング目視（トップ／カード BT27-103_p2／ランキング）：ヘッダーバナー表示正常、文字重なり・表はみ出しなし。
- 検証用dist（915MB・14,916ファイル）は削除済み。

### アップロード計画（画像1.1GB）
- 方式は既存カード系（ガンダム等）と同一：カード画像は `assets/card-img/<slug>.webp.b64`（7,400ファイル・計1.1GB）としてリポジトリに同梱し、生成時に dist へ復元、日次コミットにも含める。別経路（LFS等）は使わない。
- リポジトリ投入は git直接push（AGENTS.md標準、承認カード回避）で分割コミットする：
  1. コミット1：コード一式（scripts/・data/kansoku.sql・assets/icon/・assets/header.webp.b64・README・STATUS・.github/workflows/daily.yml、計約9MB）。data/kansoku.db・site-build/・icon-candidates/ は入れない（DBはSQLから復元）。
  2. コミット2〜5：assets/card-img をファイル名順に約1,850ファイル（約275MB）ずつ4分割してpush。1回pushの上限（2GB）にも余裕があり、失敗時の再送範囲も小さい。
  3. git直接が使えない場合の代替：コードはコネクタ投入＋daily.yml のみブラウザ作成（Pixel方式）。ただし card-img 7,400ファイルはコネクタ投入が現実的でないため、画像だけは git直接が必須。
- リポジトリ総容量は約1.1GB（GitHub推奨1GBをやや超えるが上限5GB内）。日次Actionsのcheckoutは毎回約1.1GB取得で数分見込み、timeout 120分に対して問題なし。
- FTP初回転送：dist 14,916ファイル・915MBを全量アップロード。deploy_ftp.py は4並列＋マニフェスト差分同期＋25件ごとのチェックポイント保存。所要見込みは10〜30分程度（ファイル数律速）。途中で止まってもマニフェストがコミットされ（commitステップは if: always()）、再実行で残りだけ送れる。2回目以降は変更ページのみの差分転送。
- 公開完了条件：本番で広告タグ＋クリエイティブ配信＋ads.txt 200 を確認すること。

## 2026-12-11 リポジトリ投入（コード一式のみ完了、画像は未投入）
- git直接pushは不可と実測：SSH（22/443とも）は egress proxy に切断され、HTTPS push 用トークンも無い（gh未認証、GH_TOKEN等なし）。SSH鍵はあるが経路が無い。
- 代替としてコード一式25ファイル（約4.1MB）を GitHub コネクタ push_files で投入済み。commit `8920978913cf45232de538ba8dc7ce000726d554`（main）。内訳：scripts/13点、data/kansoku.sql、data/selfhost_checked.txt、assets/icon/6点、assets/header.webp.b64、README.md、STATUS.md、research-sources.md。リポジトリのツリーで25ファイルを確認済み。
- `.github/workflows/daily.yml` は未投入（コネクタ経由はAppにworkflows権限が無く403。親がブラウザで作成する）。
- カード画像 `assets/card-img/*.webp.b64`（7,400ファイル・1.1GB）は未投入。コネクタ push_files の上限は1回2,000ファイル・16MiBのため、最低でも69回以上の承認付きpushが必要で現実的でない。投入経路は親判断（例：Actions側で fetch_images.py を実行して公式から再取得しコミットさせる／ブラウザアップロード／git経路の確保）。再取得時は公式サーバーのレート制限（初回5,215件でタイムアウト連発、並列3で完走）に注意。
- 同期記録：~/workspace/digimon-kansoku.muse-github-snapshot-sync.json

## 2026-12-11 画像再取得ワークフロー（Actions側で公式から取得してコミット）
- 方針：画像7,400ファイル・1.1GBはローカルから投入せず、GitHub Actions側で `scripts/fetch_images.py` を実行して公式から再取得し、`assets/card-img/` へコミットさせる。
- `fetch_images.py` 改修：`--start/--count` 分割実行（対象は価格付き7,400種をcode順にスライス）、既定 `--workers 3`（初回5,215件でタイムアウト連発した実績のため。日次collect経由も3になる）、既存ファイル（1KB超）はスキップして再実行で未取得分だけ取得、失敗は `data/fetch_images_failed.txt` に記録して継続、一部でも取得できれば終了コード0（コミットを止めない）。命名・形式は従来どおり `<slug>.webp.b64`（WebP quality=90）。
- ローカル検証：dry-runで対象7,400件・スライス件数一致。実取得6件（並列3・約5秒）が既存ファイルとバイト完全一致（430x600 WebP）。1件あたり実効約1.5〜2.4秒/ワーカー見込みで、1,850件×並列3は約15〜25分＋push（約275MB）数分、timeout 120分に十分収まる。
- `.github/workflows/fetch-images.yml` をローカル作成（workflow_dispatch入力 start/count/workers、permissions contents:write、concurrencyはdaily-updateと同グループで直列化、checkout→Python 3.12→Pillow→DB復元→取得→`assets/card-img`＋checked/failedをコミット＆push）。コネクタ経由ではworkflows権限が無く投入できないため、親がブラウザで作成する。
- 実行手順（4分割、順に1回ずつ）：start=0/1850/3700/5550、count=1850、workers=3。失敗範囲は同じ入力で再実行（既存スキップで残りだけ取得）。全完了後に `assets/card-img` が7,400ファイルであることを確認する。
- 注意：`daily.yml` にはPillowインストールが無く、日次collectの画像取得ステップはActions上で失敗する（生成は前回データで継続するが、新規カード画像は付かない）。daily.yml作成時に `pip install Pillow` ステップ追加が必要。

- 2026-12-11：存在しないURLが404でなく500になる欠陥の横展開修正。生成器に `writePage(".htaccess", "ErrorDocument 404 /404.html\n")` をads.txt出力直後へ追加（node --check OK）。本番反映はdaily-update実行後。

## 2026-12-11 広告枠3枠化
- 社長指示（PVを下回る表示回数のサイトは広告数を増やし本家並みに近づける）を受け、生成器のlayoutに中盤枠（本文のh2区切り・約45%地点）と下部枠（フッター直前）を追加。main冒頭枠と合わせて1ページ3枠。ユニットは既存9533069498を再利用、追従型は使わない。ホロカのカードページ下部枠9754032555は維持し重複させない。ラブカは表示回数が本家並み（約3.9回/ページ）のため対象外。
