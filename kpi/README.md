# 恋愛仙人のKPI管理（2027年1〜6月：月30万円を安定して出す）

2026/12/15 オーナー決定：2027年6月末まで新規事業に手を広げず、恋愛仙人の集客・収益化に集中する。オーナーの作業は1日1時間まで。データの取得・分析・改善案は定期実行が自動で行う。

## ファイル
| ファイル | 中身 | 書く人 |
|---|---|---|
| targets.csv | 2027-01〜06の月別目標。plan＝30万ライン（計画）、floor＝修正ライン（2か月続けて割ったら戦略を見直す） | 月次レビュー（変えるのはオーナーのOK後） |
| daily.csv | 日次の実績（Stripe・LINE・エラー） | 毎朝の見回り |
| weekly.csv | 週次の実績（TikTok・GA4ファネル・Stripe・LINE・作業時間） | 週次PDCA（土曜） |
| monthly.csv | 月次の売上・MRR・費用・粗利・作業時間 | 月次レビュー（毎月1日） |
| experiments.csv | 施策の台帳（効くKPI・期待・費用・成功の条件・判定日・検証方法・だめな時の次手・優先の理由・結果） | 週次PDCA・提案した人 |
| hours.csv | オーナーの作業時間（週） | 週次PDCA（オーナーの返事、なければ「未記録」） |
| KPI.md | 上のCSVから `python3 tools/kpi/kpi_report.py --write` で作る一覧（目標と実績、前週・前月との差、ボトルネック、検証期限の来た施策） | 生成物。手で直さない |

kpi/ は .vercelignore で本番に出さない（売上と目標を含むため）。

## 指標の定義と取り方
| 指標 | 定義 | 取り方 | 自動 |
|---|---|---|---|
| 購入・Web売上 | 恋愛仙人の完了した Checkout（mode=payment、metadata に token）。JST | Stripe（acct_1SanJpHXAtJwNAKd、livemode） | ○ |
| 月額の新規・会員・解約 | LINEの月額（metadata.source=line_sub / price line_sennin_sub_980）の active・trialing・past_due | Stripe | ○ |
| MRR | 月額の会員数 × ¥980（お試し中は含めない） | Stripe | ○ |
| 粗利 | 売上 − Stripe手数料 − OpenAI費用 − 固定費（Vercel等） − 返金 | Stripe＋OpenAIの請求（月1回オーナーの画面で確認） | △ |
| LINE友だち・ブロック | 前日の数 | GET /api/line-webhook?notify=all&dry=1（Vercel MCP） | ○ |
| Web訪問者・ファネル | GA4（p520220861）イベントの総ユーザー数：view_start, chat_view, intake_complete, free_report_shown, paywall_shown, click_buy, begin_checkout, purchase | 内蔵ブラウザのGA4（Macが起きている時だけ） | △ |
| 流入経路別 | GA4 の参照元／utm_source（tiktok / instagram / x / line） | 同上 | △ |
| TikTok投稿数・再生・プロフィール表示 | TikTok Studio の直近7日と投稿別 | Claude in Chrome（Macが起きている時だけ） | △ |
| LINEのお試し・上限・合言葉 | スプシのログ（line_trial_start, line_limit, line_handoff） | スプシ（/api/log の書き込み先） | ✕（読み方が未設定） |
| オーナーの作業時間 | 週の合計 | オーナーの返事（週次レポートの最後に1行で聞く） | ✕ |

取れなかった欄は空のままにし、推測で埋めない。note に理由を書く。

## 運用
- 日次（毎朝の見回り）：daily.csv に前日の1行を足す（売上・件数・プラン別・月額・返金・LINE友だち・ブロック・エラー数・サイトの応答）。異常がある時だけ報告。
- 週次（土曜の週次PDCA）：weekly.csv に1行（土曜〜金曜）。experiments.csv の判定日が来た施策に結果を書き、続ける／やめる／次手を決める。kpi_report.py で KPI.md を作り直し、報告は「目標との差、前週との差、一番の詰まり、未達の原因、やった施策と効果、次にやること」。
- 月次（毎月1日の月次レビュー）：monthly.csv に前月の1行。targets.csv との差を見て、戦略そのもの（集客経路・価格・月額）が合っているかを判断し、変えるならオーナーにOKを求める。修正ラインを2か月続けて割ったら、戦略の見直し案を必ず出す。

## 提案のルール（2026/12/15 オーナーの指示）
新しい機能・施策を提案する時は必ず書く：①どのKPIを改善するか ②期待される効果（数字） ③実装・運用のコスト（オーナーの時間・Claudeの作業・お金） ④効果の検証方法と判定日 ⑤他の施策より優先する理由。技術的に面白いだけの機能は出さない。新規事業・新サービスは2027/6末まで提案しない。提案は experiments.csv に1行足してから出す。
