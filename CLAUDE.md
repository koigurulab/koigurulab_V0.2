# CLAUDE.md — 恋ぐるラボ（Koigurulab）V0.2

> AI アシスタント向けのコードベース解説・開発規約・プロダクト戦略ドキュメント

---

## 1. プロダクト概要

**恋ぐるラボ（恋愛仙人チャット）** は、MBTI × 独自「恋愛16タイプ」を掛け合わせた恋愛相談AIサービス。
"恋愛仙人"というキャラクターがチャットで悩みを聞き、パーソナライズされた「恋ぐるレポート」を生成する。

- **ターゲット**: 18〜28歳、スマホ中心の恋愛悩み層（現状フォロワー 63% 男性・37% 女性）
- **収益モデル**: フリーミアム（無料チャット6ターン + 無料レポート → 有料フルレポート 3プラン買い切り：攻略レポート¥980／個別戦略書¥1,980／仙人の秘伝書¥3,980。¥480は2026/12/4に廃止）
- **集客チャネル**: TikTok → Web LP → チャット → 課金

---

## 2. リポジトリ構成

```
koigurulab_V0.2/
├── index.html              # LP（ランディングページ）
├── chat.html               # メインのチャット画面（インテーク → 対話 → ペイウォール）
├── paid-success.html        # Stripe 決済後のフルレポート生成画面
├── paid-cancel.html         # 決済キャンセル画面
├── dev-report.html          # 開発用レポートテスト画面
├── sennin-icon.png          # 仙人アイコン（1.3MB）
├── assets/
│   └── senin_320.webp       # 仙人キャラクター画像（軽量版）
└── api/
    ├── _openai.js           # 用途ごとのモデル設定とOpenAI呼び出し（_ で始まるのでAPIにはならない）
    ├── chat.js              # チャット応答 API（gpt-6-luna）
    ├── paid-summary.js      # レポート設計図 JSON 生成（gpt-6-luna, strict schema）
    ├── paid-report.js       # 有料フルレポート生成（gpt-6-luna medium, streaming）
    ├── free-report-stream.js # 無料レポート生成（gpt-6.1-terra, streaming）
    ├── create-checkout-session.js  # Stripe Checkout Session 作成
    ├── verify-paid.js       # Stripe 支払い検証
    └── dev-paid-report.js   # 開発用レポート生成（Edge Runtime）
```

---

## 3. 技術スタック

| レイヤー | 技術 | 備考 |
|---------|------|------|
| **フロントエンド** | Vanilla HTML/CSS/JS | フレームワークなし、モバイルファースト |
| **バックエンド** | Vercel Functions (Node.js) | api/ ディレクトリが Vercel にデプロイされる |
| **LLM** | OpenAI API | 用途ごとに環境変数で差し替え（api/_openai.js）。既定：チャット・設計図・付録・有料レポート＝gpt-6-luna、無料レポート＝gpt-6.1-terra |
| **決済** | Stripe Checkout (REST, SDK不使用) | 3プラン（STRIPE_PRICE_ID_980 / _1980 / _3980。¥480のSTRIPE_PRICE_IDは旧画面用に残置）、一回払い。プランは支払額→metadata.tierの順で判定。知らないtierは400。LINEの月額（仙人の相談室 ¥980/月）は STRIPE_PRICE_ID_LINE_SUB |
| **アナリティクス** | GA4 (`G-PMRW6LK7YG`) | カスタムイベント多数 |
| **データ永続化** | ブラウザ localStorage のみ | サーバー側 DB なし（重大な制約） |
| **ホスティング** | Vercel | 静的 HTML + Serverless Functions |

### 環境変数（Vercel に設定が必要）

```
OPENAI_API_KEY          # OpenAI API キー
STRIPE_SECRET_KEY       # Stripe シークレットキー
STRIPE_PRICE_ID         # Stripe 価格オブジェクト ID（¥480、廃止済み・旧画面用）
STRIPE_PRICE_ID_980     # ¥980 攻略レポート
STRIPE_PRICE_ID_1980    # ¥1,980 個別戦略書
STRIPE_PRICE_ID_3980    # ¥3,980 仙人の秘伝書（2026/12/4〜）
NEXT_PUBLIC_APP_URL     # 本番 URL（例: https://koigurulab.vercel.app）
LINE_CHANNEL_SECRET     # LINE仙人：Webhookの署名検証（2026/12〜）
LINE_CHANNEL_ACCESS_TOKEN # LINE仙人：返信・考え中の表示
KV_REST_API_URL / KV_REST_API_TOKEN # Upstash Redis（LINE仙人の記憶・1日の回数・引き継ぎの合言葉）。Vercelの連携で自動設定
LINE_UNLIMITED_HASHES   # LINE仙人：回数の上限をかけない人（任意、テスト用）
STRIPE_PRICE_ID_LINE_SUB # LINE仙人の月額（仙人の相談室 ¥980/月）。入れると月額の案内が始まる。空なら先行登録のまま
LINE_LAUNCH_NOTICE      # "1" の間だけ、先行登録した人へ月額開始のお知らせを送れる（GET /api/line-webhook?notify=waitlist、dry=1 で人数だけ）。1人1回
LINE_BROADCAST_NOTICE   # "1" の間だけ、友だち全員へ相談室のお知らせを一斉送信できる（GET /api/line-webhook?notify=all）。1回だけ。下見 ?notify=all&dry=1（友だち数・今月の残り通数）は LINE_LAUNCH_NOTICE=1 で動く
LINE_REPLY_MODEL / LINE_REPLY_EFFORT     # LINE仙人の返事（任意。既定 gpt-6-luna / low）
LINE_READ_MODEL / LINE_READ_EFFORT       # LINE仙人の読み解き（任意。既定 gpt-6.1-terra / low）
LINE_SUMMARY_MODEL / LINE_SUMMARY_EFFORT # LINE仙人の記憶の要約（任意。既定 gpt-6-luna / none）
CHAT_MODEL / CHAT_EFFORT                 # Web版のチャット（任意。既定 gpt-6-luna / low）
SUMMARY_MODEL / SUMMARY_EFFORT           # レポートの設計図（任意。既定 gpt-6-luna / low）
FREE_REPORT_MODEL / FREE_REPORT_EFFORT   # 無料レポート（任意。既定 gpt-6.1-terra / none）
PAID_REPORT_MODEL / PAID_REPORT_EFFORT   # 有料レポートの本文（任意。既定 gpt-6-luna / medium）
PAID_TOOLS_MODEL / PAID_TOOLS_EFFORT     # 有料レポートの付録（任意。既定 gpt-6-luna / low）
```

---

## 4. ユーザーフロー（現行）

```
TikTok 動画
  ↓ プロフ欄リンク
index.html（LP）
  ↓ 「無料で相談してみる」
chat.html（インテーク：16ステップの質問）
  ↓ インテーク完了
チャット（仙人との対話：最大 6 ターン）
  ├── フェーズ F（Feeling）: ターン 1-3 → 感情の言語化
  ├── フェーズ P（Partner）: ターン 4 → 相手の行動パターン分析
  └── フェーズ D（Direction）: ターン 5-6 → 方向性
  ↓ 6 ターン完了
/api/paid-summary → summaryJson 生成（設計図）
/api/free-report-stream → 無料レポート（3,000〜4,000 字）
  ↓ ペイウォール表示
「購入する」→ /api/create-checkout-session → Stripe Checkout
  ↓ 支払い完了
paid-success.html
  ├── /api/verify-paid → 支払い検証
  └── /api/paid-report → フルレポート（10,000〜13,000 字, streaming）
  ↓
レポート表示（TXT/PDF 保存・コピー可能）
```

---

## 5. コア機能の詳細

### 5.1 インテーク（chat.html: steps 配列）

16 ステップで以下の情報を収集：

| # | key | 種類 | 内容 |
|---|-----|------|------|
| 1 | name | input | ニックネーム |
| 2 | gender | choice | 性別（女性/男性/その他） |
| 3 | selfMBTI | choice | 自分の MBTI（16型 + わからない） |
| 4 | selfLove | choice | 自分の恋愛16タイプ（16型 + わからない） |
| 5 | targetGender | choice | 恋愛対象の性別 |
| 6 | targetMBTI | choice | 相手の MBTI |
| 7 | targetLove | choice | 相手の恋愛16タイプ |
| 8 | ageRange | input | 年齢レンジ |
| 9 | status | input | 学生/社会人 |
| 10 | relation | input | 関係性（片思い/交際中/元カレなど） |
| 11 | meeting | choice | 出会い方 |
| 12 | known | input | 知り合った期間 |
| 13 | contact | input | 連絡頻度 |
| 14 | worry | input | 一番の悩み（3行） |
| 15 | mental | input | 今の心の状態 |
| 16 | style | choice | 相談スタイル（もやもや整理/作戦会議） |

MBTI/Love16 選択時に **quickAcknowledge()** が LLM を呼び、占い風にタイプ解説する（350〜550字）。

### 5.2 恋愛16タイプ（独自フレームワーク）

```
ボス猫, 隠れベイビー, 主役体質, ツンデレヤンキー,
憧れの先輩, カリスマバランサー, パーフェクトカメレオン, キャプテンライオン,
ロマンスマジシャン, ちゃっかりうさぎ, 恋愛モンスター, 忠犬ハチ公,
不思議生命体, 敏腕マネージャー, デビル天使, 最後の恋人
```

各タイプは 4 文字コード（LCRO, FCPE 等）と恋愛傾向の summary を持つ。

### 5.3 チャットフェーズ（F → P → D）

| フェーズ | ターン | 焦点 | 禁止事項 |
|---------|--------|------|---------|
| **F** (Feeling) | 1-3 | ユーザー自身の感情 | 相手の行動推理、行動提案 |
| **P** (Partner) | 4 | 相手の行動パターン | 行動提案、進め方の質問 |
| **D** (Direction) | 5-6 | 今後の方向性 | 正解の決めつけ |

毎ターンの必須要素（COMMON_SYS_TEMPLATE）:
1. やわらかい共感とほめ
2. 性格当てを絡めた気持ちの言語化ブロック（6〜10 文）
3. タイプの掛け算で「二人の構図」を描写
4. 心の声セリフ + 番号付き選択肢で締め（final_turn 以外）

### 5.4 レポート生成パイプライン

```
profile + history
  ↓
/api/paid-summary（gpt-6-luna low, JSON Schema strict）
  → summaryJson = {
      title, opening_current_position,
      fortune_traits[5],   // 固定3 + 可変2
      chapter1〜7, ending_last_words
    }
  ↓
/api/paid-report（gpt-6-luna medium, streaming）
  → 10,000〜13,000 字のフルレポート

/api/free-report-stream（gpt-6.1-terra none, streaming）
  → 3,000〜4,000 字の無料レポート（2/5 のクセのみ公開）
```

**fortune_traits の固定3タイトル（厳密一致必須）:**
1. 反応の温度差で心がぐらぐらする
2. 小さな違和感を拾いすぎる
3. 次が決まらないと不安が増える

**可変2タイトル（6候補から選択）:**
A) 自分を責めすぎる / B) 相手の本心を推理しすぎる / C) 安心確認が止まらない
D) 距離の詰め方が加速しやすい / E) 失点を一発で取り返そうとする / F) 不安を頭の中で反芻し続ける

### 5.5 キャラクター仕様（恋愛仙人）

- **一人称**: わし
- **ユーザー呼称**: お主 / ニックネーム
- **語尾**: 〜じゃ / 〜じゃな / 〜ぞ / 〜のう / 〜かもしれん
- **禁止**: 敬語、ビジネス口調、メタ用語（セクション、フェーズ等）
- **文体**: 中学生でも分かる日本語、専門用語・四字熟語・ファンタジー比喩は回避
- **姿勢**: 否定しない、ジャッジしない、命令しない。占い師的に断定してよい場面あり

---

## 6. データ永続化（現行の重大な制約）

すべて **ブラウザ localStorage** に保存。サーバー側 DB は一切なし。

```
koi_session_${token}      # フルペイロード（profile + history + summaryJson）
koi_summaryJson_${token}  # レポート設計図（バックアップ）
koi_profile_${token}      # プロフィール（バックアップ）
koi_history_${token}      # 会話履歴（バックアップ）
koi_token                 # 現在のセッショントークン
koi_paid_done_${token}    # 生成完了フラグ（多重生成防止）
koi_paid_retry_${token}   # リトライ回数
ga_purchase_sent_${sid}   # GA4 purchase イベント重複防止
```

**既知の問題（chat.html のペイウォール前に警告文あり）:**
- Safari ↔ Chrome 切替でデータ消失
- 端末切替（スマホ → PC）でデータ消失
- シークレット/プライベートモードで閉じるとデータ消失
- ブラウザのデータ削除でデータ消失

---

## 7. GA4 イベント設計

| イベント名 | 発火タイミング | パラメータ |
|-----------|---------------|-----------|
| `click_start_free` | LP の CTA クリック | `location: "header"/"hero"` |
| `chat_view` | chat.html 表示 | - |
| `intake_complete` | 16ステップ完了 | `step_count` |
| `free_report_begin` | 無料レポート生成開始 | - |
| `free_report_shown` | 無料レポート表示完了 | - |
| `paywall_shown` | ペイウォール表示 | - |
| `paywall_toc_shown` | 購入画面の目次表示 | `has_summary` |
| `free_report_toc_click` | 無料レポートの目次を押した時 | `item`（章の番号、完全版の目次へは more） |
| `click_buy` | 購入ボタンクリック | `token_present` |
| `begin_checkout` | Stripe Checkout 遷移前 | - |
| `purchase` | 決済確認直後 | `transaction_id, value: 980/1980/3980（verify-paidの判定tier）, currency: "JPY"` |
| `paid_report_complete` | 本文と付録の生成が最後まで終わった時 | `tier, tools_ok`（purchase との差が生成中の離脱） |
| `paid_tools_resumed` | 再訪時に、できていなかった付録を作り直した時 | `tier` |
| `paywall_decline` | 購入画面の「今は購入しない」を押した時 | - |
| `paywall_reopen` | 断った後に「やっぱり完全版を見る」を押した時 | - |
| `line_mini_click` | 購入画面の小さな「LINEでも仙人に相談できるぞ」を押した時 | - |
| `line_handoff_click` | LINEで仙人に続きを相談するボタン | `location: paywall/decline/paid`（paid は `tier` も） |
| `line_handoff_code` | 合言葉ができた時 | `location`（paid は `perk`） |
| `line_open` | LINEを開くリンクを押した時 | `with_code, location` |
| `line_sub_page` | 月額の申し込み後などのページ（line-sub.html）を開いた時 | `state: done/cancel/expired/portal, trial: 0/1` |
| `line_sub_back` | そのページの「LINEに戻る」ボタン | `state` |

---

## 8. 実績データ

### Stripe 実売（2026/01〜2026/11、完了43件）
- 3プラン化（2026/02/24〜）以降の27件：¥1,980 ×11、¥980 ×12、¥480 ×4。平均単価 約¥1,330、売上の約6割が¥1,980
- 最後の購入は 2026/08/02。以降は集客が止まり売上ゼロ（2026/11時点）
- 松竹梅（2026/12/4〜）：¥980 攻略レポート／¥1,980 個別戦略書（迷ったらコレ）／¥3,980 仙人の秘伝書。¥480は廃止。購入画面は上から¥3,980→¥1,980→¥980、LPはPCで¥1,980が真ん中、スマホは購入画面と同じ順
- プラン表示は全プラン同じ14行を並べ、上のプランほど緑チェックが増える（chat.html の PLAN_ROWS と index.html を揃える）
- 根拠（ログ3/3〜12/3、購入24件）：今後のアクションを決めたいを選んだ社会人の購入は12件中9件が¥1,980、もやもや整理を選んだ人は¥1,980ゼロ。心の状態がかなりしんどい人の購入率18.8%（社会人平均4.8%）
- 購入カードの上に、その人専用の完全版の目次を出す（設計図のタイトル、まだ見せていない3つのクセ、有料レポートの章立て。chat.html の buildPaywallToc、2026/12/3〜）

### 有料レポートの構成（2026/11/27〜）
- 本文（/api/paid-report）：はじめに、0章〜6章、¥980以上は【7】相手の心理スイッチ、¥1,980以上は【8】リスクシナリオ、¥3,980は【9】あの人の本音（あの人目線の心の声、仙人の見立てと断ってから書く）、結び。本文に付録は書かせない
- 付録カード（/api/paid-tools、¥980以上）：本文を渡して食い違いを防ぐ。¥980=LINE3本・NG・タイミング・今週やること／¥1,980=LINE10本・NG・タイミング・判定表・分岐シナリオ・7日間プラン／¥3,980=¥1,980の全部＋3ヶ月先の未来シナリオ・あの人の取扱説明書・相性マップ
- 生成した本文と付録は localStorage `koi_paid_report_${token}` に保存し、再訪時に表示。付録ができていなければ再訪時に作り直す（2026/12/4〜）
- スプシへの purchase ログは決済確認の直後に送る（2026/12/4〜。以前はレポート完成後だったため、生成中に画面を閉じた人の購入が記録されなかった）

### チャット画面（2026/12/4〜）
- 仙人の発言はLINE風（左にアイコン assets/senin_320.webp をそのまま、上に名前、しっぽ付き吹き出し）。chat.html の makeAssistantRow
- 無料レポートの冒頭（タイトルの直後）に目次。押すとその章へ飛び、最後のボタンで購入画面の完全版の目次へ飛ぶ（formatReportBubble）

### LINEの仙人（段階1：無料、2026/12〜）
- 方針：サブスクはLINEで。まず無料（1日3回）で出して継続率を見て、続けて使われれば月額980円（Stripe）をつける。LINEのメンバーシップは手数料（App内課金35%）が高いので使わない
- api/line-webhook.js：LINE公式 @255gxttc のWebhook。返信は Reply API だけ（LINEの通数に数えない）。1日3回まで、超えたら月額の先行登録（postback waitlist）を案内。強い落ち込みの言葉には回数に関係なく #いのちSOS（0120-061-338）とまもろうよこころを案内
- 役割（2026/12/4 作り直し）：話を聞いて、気持ちを一緒に言葉にするのが中心。助言は聞かれた時だけ。毎回の当てと助言はくどく、決まり文句になったのでやめた
- 返事の形：共感の一言（つらかったのう等、分析口調から入らない）→ 気持ちを言葉にする（要約せず、奥の本音を1つ足す。相談者の心の声を「」で1回）→ 当て（その日の最初の返事と、新しい話が出た時だけ。turnNote で毎回指示）→ 見立てか次の一手（聞かれた時だけ）→ 最後に質問1つ。ボタンはその質問への答えを相談者の心の声（一人称）で3つ。その日の最初の返事には読み解きボタンも
- 返事は項目ごとのJSON（strict schema。ふだん=TALK_SCHEMA、読み解き=READ_SCHEMA）で受け取り、composeReply で組み立てる。指示に見本の会話（振られた相談の2往復）を入れてある
- モデル（2026/12/4に比較して決定。すべて環境変数で差し替え可、コードの変更は不要）：ふだんの返事は gpt-6-luna（推論 low）、読み解きは gpt-6.1-terra（推論 low）、記憶の要約は gpt-6-luna（推論 none）
  - 比較：gpt-4.1 / gpt-6-luna / gpt-6.1-terra / gpt-6.2-sol を同じ指示と相談6本（スクショ1本を含む）で比べた。ふだんの返事は luna でも 4.1 や terra とほぼ同じ質で、費用は約1/10〜1/20、返事は2〜4秒で一番速い。スクショの読み解きでは luna が「もう返信済み」を読み落とし、脈を高めに見すぎた。terra と sol は読めた
  - 目安（1返信）：luna 約0.1円、terra 約0.8円、gpt-4.1 約1.3円、sol 約1.5円。1日30回使う人でも、luna＋読み解きterraなら月200円前後で、月額980円が成り立つ
  - 推論モデル（gpt-5/6系）は max_completion_tokens と reasoning_effort を渡し、temperature は渡さない（chatParams）。gpt-6.2-sol は推論 none が使えないので、使えない値の時は low で1回やり直す（chatCompletion）
  - gpt-4.1 に戻す時は LINE_REPLY_MODEL=gpt-4.1（推論レベルは空のまま）
- 読み解き（2026/12/4〜、無料の1日3回の中で使える）：あの人とのトーク画面のスクショ、または貼った文面 → 脈の温度・あの人の心の声・返すコツ ＋ 返信案3つ（1つずつ別の吹き出し、長押しでコピー）＋ 最後に質問とボタン。画像は保存しない。読み解きにするのは、スクショが届いた時と、「📷 あの人のLINEを読み解く」ボタン（回数に数えない、state.awaitRead を立てる）の次に、あの人の文面らしきもの（「」や改行、15字以上）が来た時だけ。AIには判断させない（以前、スクショも文面もないのに元恋人への返信案が出た）
- LINE_UNLIMITED_HASHES：回数の上限をかけない人（スプシ token 列の8文字、カンマ区切り）。オーナーの調整・テスト用
- タイプを聞く（2026/12/6〜）：Webを通らずLINEに来た人（友だち全員へのお知らせの42人など）はMBTIが分からず当てが弱いので、自分のMBTI → あの人のMBTIの順にボタン（4×4＋分からない、postback type:self:INFP など）で聞く。回数に数えない。自動で聞くのは1人1回（state.typeAsked）：友だち追加の時、相談室に入った時、お知らせの「まず無料で話してみる」（仙人、話を聞いてほしい）、タイプが分からない人のその日の最初の返事のあと（返事のボタンは聞く吹き出しの下に移す）。「MBTI」「タイプを変える」と送れば聞き直す。合言葉でWebの内容が来たら、LINEで聞いたタイプは残してWebの内容で上書き。分かっている時は当てにもタイプを使う（指示に例あり）。スプシ：line_type（who=self/target,type=INFP/none）、お知らせの「まず無料で話してみる」を押した時は line_start_tap（type=known/ask。2026/12/6 23:2x〜、それより前は記録なし）
- 記憶：Upstash Redis（koigurulab-redis-shared、東京、無料。占いばあやと共用。ばあやのキーは paid: free: share: rl: ip: sess: ua:、仙人は koi:）の koi:line:u:{userId}（プロフィール、Webのまとめ、LINEのまとめ、直近10発言、1日の回数）。16発言を超えたら古い分を要約。180日で消える。無料のUpstashは使われない期間が続くと休止される（旧DBは2026/11に休止）
- 引き継ぎ：/api/line-handoff が合言葉（6文字）を作り、要点を koi:handoff:{合言葉} に7日間保存 → LINEで合言葉を送ると記憶に移して削除
- WebからLINEへの入口（2026/12/4〜）：①購入画面は目立たない小さなリンクだけ（無料のLINEに逃げて買う人が減らないように）②「今は購入しない」を押すと、仙人がLINEの続きを案内して大きな緑ボタン＋「やっぱり完全版を見る」③購入後のレポート画面（paid-success.html の showLineCard、本文の後ろ＋冒頭にリンク）。TikTokから直接LINEに入る道は作らない（Webで有料レポートを買うほど悩みが深い人を、LINEの月額につなげたいので）
- 購入者特典：決済後の画面から作った合言葉は、line-handoff が Stripe で支払い済みを確かめて perk（30日間・1日5回、tier）をつける。1つの購入で特典つきの合言葉は3つまで（koi:perk:{session_id}）。LINEの仙人は state.perk がある間、上限を5回にし、購入したレポート名を知った上で話す
- スプシへの記録（相談の中身は送らない）：event が line_follow / line_msg / line_limit / line_image / line_waitlist / line_handoff / line_crisis（月額は段階2を参照）。token列はユーザーIDのハッシュ8文字、plan_name列に day=回数,total=累計（読み解きの時は ,mode=read、スクショは line_image で ,mode=image）
- 段階1の成功指標：LINEで相談した人のうち、1週間以内に別の日にまた相談した人が3割以上

### LINEの仙人（段階2：月額 仙人の相談室 ¥980/月、2026/12/6 実装）
- 環境変数 STRIPE_PRICE_ID_LINE_SUB を入れた時だけ動く（空なら段階1のまま。先行登録のボタンも残る）
- 中身：1日30回まで（読み解きも1回）。無料は1日3回、購入者特典は5回のまま。会員が30回に達したら勧誘せず休むよう伝える
- 無料のお試し（2026/12/10〜 LINEの中で始める。オーナー承認）：初めての人だけ3日間・1日30回（7日もあると恋はけっこう動いてしまうので3日）。上限に達した時・「相談室」と送った時・「相談室を見てみる」のボタンで、お試しの案内（Flex、postback ltrial）を出し、押すとその場で始まる。カードの登録も申し込み画面もいらない。state.ltrial（start, end）と Redis koi:line:sub_trialed（ユーザーIDのハッシュ、消えない）に記録し、2回目はなし。終わったら1日3回に戻るだけでお金はかからない。最後の日（残り24時間を切った日）はその日の最初の返事で一言、終わった後の最初の1回で無料に戻ったと伝える（どちらも返事の中で、プッシュは使わない）。お試し中の「相談室」は状態＋「今すぐ申し込む」（postback subnow、申し込むとその日から月額）、「解約」はお金がかからないと伝える
  - 変えた理由：12/6〜12/10に Stripe でカード登録つきの3日間無料を3人に案内して、申し込み0人。外の申し込み画面とカード入力の手前で離れていると見た。失うもの：解約を忘れた人からの980円（カードなしでは、自分で申し込んだ人からしか入らない）。Stripe 側でカード不要のお試しにする案は、申し込み画面が残り、終わると自動で解約になってカードを入れてもらう知らせ（プッシュ）が要るので見送り
  - 前の仕組み（12/6〜12/10、Checkout に trial_period_days=3・カード必須）のコードは、Stripe の trialing の人のために残してある（歓迎の言葉・「解約」の時の日時）。申し込み画面にはもうお試しをつけない
- 申し込みの流れ：お試しを使った人（または前に入った人）が上限に達する／「相談室」と送る／「今すぐ申し込む」 → Stripe Checkout（mode=subscription、お試しなし、custom_text に自動更新と解約の条件、metadata.line_uid_hash）を作り、短いリンク /api/line-sub?t=…（Redis koi:subgo:、23時間。値は {u: URL, h: ハッシュ}）で渡す。開いた時に line-sub.js が line_sub_open を記録する。同じ日は同じリンクを使い回し、作り直す時は前の画面を expire（二重申し込み防止）
- 確認は Webhook なし：相談が来た時に、申し込み中なら Checkout Session、会員なら6時間ごとに Subscription を Stripe に聞いて state.sub（id, customer, status, periodEnd, cancelAtEnd）を更新。active / trialing / past_due を会員とみなす。「入ったよ」と送られて記録が無い時は subscriptions/search（metadata の line_uid_hash）で探す
- 支払い後は line-sub.html?done=1 → 「LINEに戻って『入ったよ』と送る」ボタン（oaMessage）→ 歓迎の言葉
- 解約：「解約」と送ると Stripe のカスタマーポータルのリンク（期間の終わりに解約、支払い方法の変更）。ポータルが作れない時はメールで受ける。日割りの返金なし
- Stripe が落ちていても相談は止めない（確認に失敗したら前の状態のまま）
- スプシ：line_trial_offer（from=limit/command/subscribe/waitlist）、line_trial_start（from=button）、line_trial_end、line_msg に ,ltrial=1（お試し中）、line_sub_click（月額の案内を出した時。from=limit/command/subscribe/waitlist/trial_used/trial_now）、line_sub_open（申し込み画面を開いた時、2026/12/10〜）、line_sub_active（Stripeのお試しで入った時は trial=1）、line_sub_end（status=）、line_sub_portal、line_limit に offer=trial（お試しを案内）/ offer=1（月額を案内）/ ltrial=1 / sub=1
- 段階2の成功指標：上限に達した人のうち申し込んだ人 5%以上、M1→M2 継続 60%以上
- お試しの成功指標（2026/12/10〜）：上限に達した人のうちお試しを始めた人 50%以上、お試しを始めた人のうち終わった後に月額を申し込んだ人 10%以上。週次でスプシの line_limit・line_trial_start・line_sub_open・line_sub_active を人数で数える。だめなら：お試しは始まるのに申し込み0 → 初月を安くする案、お試しすら始まらない → 上限の時の案内の文を見直す
  - 2026/12/11 12:15 にオーナーが本番のLINEでお試しを試し、案内のカード → ボタン → 開始の返事まで動くのを確かめた。このお試し開始の1件はテストなので数えない
- 特商法（tokushoho.html）とプライバシーポリシーに月額の項目を追加済み
- Stripe（本番、2026/12/6作成）：価格 price_1UjeMvHXAtJwNAKdMxxCEOKR（lookup_key line_sennin_sub_980、商品 prod_VlAi2RmZvnP9i7）、カスタマーポータル bpc_1UjeN7HXAtJwNAKd7SGljtC8（既定。期間の終わりに解約、支払い方法の変更、請求履歴、解約理由の選択）
- 先行登録した人へのお知らせ：文面は line-webhook.js の LAUNCH_NOTICE_TEXT。送った人は koi:line:waitlist_notified（2回目以降は送らない）。ボタンは postback subscribe
  - 2026/12/6 に先行登録の1人へ送信済み
- 友だち全員へのお知らせ（2026/12/6 実装）：7月ごろ「気になる」と言ってくれた人（旧ボットが「相談し放題プランを作る」と返していた）にも届けるため、broadcast で全員に。文面は BROADCAST_NOTICE_TEXT、ボタンは「3日間無料で試してみる」（postback subscribe）と「まず無料で話してみる」（message）。通数は届く人数ぶん使い、今月の残りが足りないと失敗する（失敗したら koi:line:broadcast:launch を消して、もう一度送れるように戻す）
  - 2026/12/6 21:48 に送信済み（友だち66人・ブロック23人、使った通数42。今月の上限200通のうち43通使用）。効果は12/12の週次で、送信後の line_msg と line_sub_active を数える
  - 送信のリクエストID：8242fd60-534d-4485-96c9-b09e024acbb0。数字は GET /api/line-webhook?notify=stats&req=（このID）で見る（届いた数・開いた人・リンクを押した人・前日の友だち数とブロック数）。LINEの集計は翌日以降、20人未満は null。ボタン（postback）を押した数はLINEでは数えられないので、スプシの line_sub_click（from=subscribe）と line_start_tap で数える。12/6 23:18時点で、3日間無料のボタンから作られた申し込み画面は0件
- Vercel は Hobby のまま（関数は12個で上限ちょうど。api/ にファイルを増やすとデプロイが失敗するので、増やす時は既存の関数にまとめる）。利益が確かめられたら Pro にする

### Webのファネル（週次、2026/12/10 オーナーが任せた）
- GA4（恋ぐるラボ G-PMRW6LK7YG）の「データ探索 → 目標到達プロセス」に、view_lp → click_start_free → chat_view → intake_complete → free_report_shown → paywall_shown → begin_checkout → purchase を順に並べて保存し（名前：週次ファネル）、毎週7日分を前の週と並べて、一番落ちている段を見る。10秒診断（start.html）は view_start → select_mbti → show_quick_result → click_continue → chat_view
- 見方（2026/12/12〜。データ探索は作らず、ふつうのレポートで足りる）：GA4（恋ぐるラボ p520220861）のレポート → ユーザー エンゲージメント → イベント。期間を直近7日（前日まで）にし、比較をオンにして前の期間と並べ、1ページ100行にする。各イベントの総ユーザー数を段ごとに見る。内蔵ブラウザはGA4にログイン済み
- 12/12の週次（12/5〜12/11、かっこ内は前の7日）：view_start 193（108）→ click_continue 167（89）→ chat_view 176（100）→ intake_complete 127（70）→ free_report_shown 88（49）→ paywall_shown 88（50）→ click_buy 0（2）→ begin_checkout 0（2）→ purchase 0（2）。LPから入る人（view_lp）は28人で、ほとんどは10秒診断から
- 12/12に分かったこと：最後の購入は12/4 14:47。その後、チャットの見た目と無料レポートの目次（12/4 15:02、#34）、購入画面のLINE入口と今は購入しない（12/4 17:37、#37）、チャット・設計図・無料レポートのモデルを gpt-6 系へ（12/5 07:51）が入り、購入画面まで来た88人のうち購入ボタンを押した人は0。決済の仕組み（/api/create-checkout-session）は12/12に本番で動くのを確かめた。相談者の学生の割合は約半分で、前と変わらない。12/5より前のモデルは CHAT_MODEL=gpt-4.1-mini、SUMMARY_MODEL=gpt-4.1-mini、FREE_REPORT_MODEL=gpt-4.1（推論レベルは空）。環境変数で戻せる（生成の流れの変更なのでオーナーのOKが要る）
- 12/12 統計の確認（オーナーと）：先週2/50と今週0/88はフィッシャーの正確検定で p=0.13、過去の平均（3〜12月、無料レポート1,010人で購入25件＝2.5%）でも88人で0件は約11%。5%を下回らず、偶然の範囲。今週の購入率の95%信頼区間は0〜4.1%。購入率が半分に下がったかを見分けるには各約700人が要る。オーナー判断：gpt-4.1 は1/14で終わり費用も上がるので、モデルは戻さない
- 判定のルール：購入率が2.5%のままなら、購入画面を見た人が続けて0件になるのは約120人まで（5%）。12/5以降の購入画面の人数（GA4 paywall_shown の総ユーザー数）が120人を超えても購入0なら偶然では説明しにくいので、原因探し（無料レポートの締めの文、購入画面の変更）に移る
- 12/12に分かったこと（スプシ、JSTの週）：無料レポート57 → 107件、うち社会人25 → 49件と倍。社会人も増えたのに購入0なので、来る人の層より、買う理由の弱さを疑う。無料レポートは12/5から約25%長い（中央値2,700 → 3,400字）。締めの「最後に一言」は前から毎回「有料レポートは買っても買わなくてもよい」系（プロンプトの指示どおり）で、【有料版で分かること】は残り3つのクセ（自己分析）だけを売り、作戦会議の人が知りたい、あの人の気持ちと次の一手に触れていなかった
- PR #39（ブランチ claude/free-report-cta、2026/12/12、OK待ち）：無料レポートのプロンプトだけを変える。【有料版で分かること】で、その人がいちばん知りたかった問いを状況の言葉で1つ書き、答えは完全版の「あの人の心理スイッチ」と「進め方」にあると伝える。締めで買う・買わないに触れない。確認用の公開版で test=1 のBを通した（3,440字、“ ” なし）。モデルを戻す案と同時に入れると効果が切り分けられないので、先にモデルを戻して1週間、それでも0ならPR #39、の順をすすめている。成功：購入画面→購入ボタン3%以上・購入2件以上（7日）

### TikTok（2026/12/11 の振り返りと 12/12〜12/18 の案）
- 12/5〜12/10：MBTIの20:00は6本で中央値11,500（前の週は5,000）。直近7日の再生17.2万（前の週の約2.5倍）、プロフィール表示2,020（約2.9倍）、流入はおすすめ86%
- 強い言い方は「〇〇が本気で好きになった時」「〇〇が恋で一番しんどいこと」（12月の中央値 約1.5万）。ほかの言い方は中央値4,200。12月に1万を超えたタイプは ESFJ・ENFP・ISFJ・ISFP・ENFJ。ESFP は2回とも弱い
- 復縁：伸びたのは元恋人の気持ちの題材（戻ってきやすい恋愛タイプ1.9万、未練のサイン1.3万、時間でこう変わる6,400）。恋愛16タイプの名前だけの題材（冷めやすい・本命にだけ甘える・クリスマス前に連絡したくなる）は1,000未満。いいね率は約1%（MBTIは2.6〜4.4%）
- 時間：12:30は5本の中央値773、22:30は6本の中央値4,100。12:30はやめる
- 1月も1投稿6,300ほどで、毎日続けた2月に3.5万、4〜5月に7万。12/7の「弱い投稿が全体を下げる」仮説は今週は当てはまらず（復縁を続けたままMBTIが伸びた）
- 12/12〜12/18の案（オーナーと相談中）：20:00にMBTI 7本（うち2本は春に伸びた頃の言葉「〇〇の恋愛傾向」「やっかいすぎる〇〇の本性」をENFP・ESFJで試す、1本はT型の試し）、22:30に復縁3本（伸びた題材を恋愛16タイプからMBTIに置き換えた2本＋年末の1本）、計10本
- 週次PDCAへ：TikTokの予約一覧に12/12〜12/18の投稿がもう入っていれば、新しく作らない（確かめるだけ）。入っていなければ、オーナーとのチャットで決めた内容、なければ上の案で作る
- 12/11 予約済み（オーナーOK）：上の案どおり10本をTikTokとInstagramの両方に予約。TikTokはタイトル＋本文＋タグ5つ、音楽は デート - RADWIMPS、写真8枚。Instagramは同じ画像の4:5版。題材と本文は tools/tiktok/week3_posts.py（ブランチ claude/tiktok-type-posts）、画像はMacの 投稿用/3週目 と 3週目_2本目
  - 20:00：12/12 ENFP（恋愛傾向）、12/13 ISFJ（しんどい）、12/14 ESTP（本気）、12/15 ESFJ（本性）、12/16 ENFJ（本気）、12/17 ISFP（本気）、12/18 INFJ（本気）
  - 22:30：12/12 未練のサインMBTI、12/15 戻ってきやすいMBTI、12/17 年末に連絡が来やすい人
- 差し替えの決まり：12/12の週次で、12/11のENTP（本気）が3,000再生に届いていなければ、12/14のESTPをINFP（本気）に差し替える（T型の試しは見送り）。画像はMacの 投稿用/3週目/_差し替え用_12月14日_INFP_本気、本文は week3_posts.py の W3_ALT。TikTokとInstagramの両方で、ESTPの予約を消してから同じ時間に入れる
- 12/12の週次：ENTP（12/11）は公開から約17時間で2,398再生。差し替えの決まりでは3,000未満なのでINFPに替える対象だが、オーナーが投稿の作業はしなくてよいと言ったので、替えるかはオーナーに確認中。占いばあやは来週の予約が入っていない（同じく確認中）
- 12/12の別の実行で分かったこと：差し替え用のINFPの画像はMacにしかなく、この実行ではMacの投稿用フォルダの許可の画面が時間切れになり読めなかった。差し替えるなら、Claudeのデスクトップアプリで 恋愛仙人/TikTok_恋愛仙人/投稿用 を許可してもらってから。Instagram（@koi_sennin）の直近7日は閲覧71・リーチ6・インタラクション8で、流入はほぼ0（GA4の instagram / social は8セッション）。占いばあやの12/6・12/8・12/10は814・709・928再生、購入0
- 振り返り（12/19の週次、投稿から2日以上たったもので見る）：20:00の中央値1.5万以上、春の言葉（恋愛傾向・本性）が同じタイプの今の言い方と同じか上、22:30の復縁の中央値5,000以上、プロフィール表示2,500以上

### テストモード
- `chat.html?test=1`：A=サンプルで表示（AIなし）／B=6往復を省略してAIで無料レポート／C=通常。GA4・ログ・下書き保存なし、購入ボタンは決済に進まない

### 旧データ（2025/01/17 〜 2025/02/17）

### TikTok（週次 2/9〜2/15）

| 指標 | 値 |
|------|-----|
| 動画再生数 | 283,000 |
| プロフィール閲覧 | 3,507 |
| いいね | 12,000 |
| コメント | 47 |
| シェア | 275 |
| フォロワー | 800 |
| 性別比 | 男性 63% / 女性 37% |
| 年齢層 | 18-24歳 55.6% / 25-34歳 33.7% |

### GA4 ファネル（1ヶ月間）

```
page_view / session_start    310   (100%)
 ↓ 56.8%
click_start_free             176
 ↓ 70.5%
chat_view                    124
 ↓ 82.3%
intake_complete              102
 ↓ 86.3%
free_report_begin             88
 ↓ 83.0%
free_report_shown             73
 ↓ 11.0%
purchase (¥480)                8

売上: ¥3,840 / 月
Visit → Purchase CVR: 2.6%
Free Report → Purchase CVR: 11.0%
```

### ファネル分析

- **LP → CTA クリック（56.8%）**: 最大のドロップ。LP のコピーまたはファーストビューの改善余地
- **CTA → チャット表示（70.5%）**: chat.html の読み込み完了率。許容範囲
- **チャット → インテーク完了（82.3%）**: 良好。16ステップにもかかわらず離脱が少ない
- **インテーク → レポート表示（83.0%）**: 6ターンの対話を経由しても離脱が少ない（プロダクトの強み）
- **レポート → 購入（11.0%）**: フリーミアムとしては優秀。無料レポートの「続きが見たい」設計が機能

### TikTok → Web 流入の課題

```
動画再生 283K → プロフ閲覧 3,507（1.24%）
プロフ閲覧 → Web 訪問（推定 310/月 vs 3,507×4/月 = 14,028）→ 約 2.2%
```

**ボトルネック**: TikTok → Web への誘導効率が極めて低い（1.24% × 2.2%）。

### 自律運用のルール（2026/12/7 オーナー決定）
- Claude は指示を待たずに改善と集客を回す。定期作業：毎朝の見回り（恋愛仙人 毎朝の見回り）、毎週土曜のPDCA（恋愛仙人 週次PDCA）。オーナーの手間は週5〜10分、OKがほしいことは週1通にまとめる
- OKなしでやってよい（事後報告）：
  - 文言・表示・バグ直し・計測の追加など小さな修正で、仮のテストと本番の確認が通ったもの → main にマージ
  - 型の決まったTikTok・Instagramの投稿（恋愛仙人のMBTI恋愛カルーセル、占いばあやの予言型）を、画像を開いて確かめてから20:00で予約
  - ブランチ・確認用の公開版・下書き・分析・ドキュメント
- 必ずOKを待つ：お金を使うこと（プランの格上げ・広告など）、値段やプランの変更、Stripeの商品の変更、LINEの一斉送信・プッシュ、決済と生成の流れ（api/ の決済・生成、chat.html の対話と購入画面、paid-success.html、line-webhook.js の月額の部分）の変更、新しいアカウントを作ること、データの削除
- 安全確認の仕組みが止めた操作は無理に進めず、OKリストに入れる
- オーナーへの報告・チャットはふつうの口調で書く（2026/12/11 オーナーの指示）。仙人の言葉（わし、お主、〜じゃ）はサイト・LINE・投稿の文章だけに使う
- やらない：暗号資産の採掘（Vercelの規約で禁止、2026年は採算割れ）、売買Bot（Claudeは売買を実行しない）

---

## 9. 開発規約・コーディングルール

### プロンプト変更時の注意

1. **キャラクター整合性**: 仙人の口調（〜じゃ/〜のう）が崩れないか必ず確認
2. **fortune_traits の固定3タイトル**: 完全一致で変更禁止（paid-summary.js）
3. **文字数レンジ**: 各章の文字数指定は有料レポートの品質に直結する
4. **Markdown 見出し禁止**: レポート内で `#` `##` を使うとフォーマット崩れ
5. **捏造禁止**: summaryJson にない事実は作らない（プロンプトに明記済み）

### API 変更時の注意

1. **Stripe の token 紐付け**: `client_reference_id` と `metadata.token` の両方に token をセット
2. **OpenAI リトライ**: 429/504 のみ指数バックオフ（800ms, 1600ms）、最大2回
3. **タイムアウト**: チャット 120秒、レポートはストリーミングで実質無制限
4. **環境変数**: OPENAI_API_KEY に不可視文字が混入する事故が過去にあった（chat.js に検査コードあり）

### フロントエンド変更時の注意

1. **iOS ズーム防止**: input/textarea は `font-size: 16px` 以上（chat.html で対応済み）
2. **localStorage 依存**: すべてのセッションデータは localStorage。サーバー保存なし
3. **GA4 イベント**: 新機能追加時は必ず `track()` でイベントを送信
4. **CSS 変数**: `--accent: #f97373` 等を使う。ハードコード禁止
5. **100dvh**: chat-card の高さは `100dvh` ベース（Safari のアドレスバー対応）

### デプロイ

- **Vercel にプッシュすると自動デプロイ**
- `api/` ディレクトリは Vercel Serverless Functions として自動認識
- 静的ファイル（HTML, assets）はそのまま配信
- 環境変数は Vercel ダッシュボードで管理

---

## 10. アプリ化戦略（React Native / Expo, iOS優先）

### 10.1 なぜアプリ化するのか

現行 Web の限界:
- **localStorage 依存**: ブラウザ/端末切替でデータ消失（paid-success.html に長大な復旧手順が必要になっている）
- **継続エンゲージメントの仕掛けがゼロ**: 再訪を促す手段がない
- **TikTok → Web の流入効率が低い**: プロフ閲覧率 1.24%、そこからの Web 訪問率 2.2%
- **買い切り ¥480 のみ**: LTV が 1 回で止まる

アプリで解決できること:
- Push 通知による再訪促進
- サーバーサイド保存によるデータ永続化
- IAP/サブスクによる LTV 最大化
- ASO（App Store Optimization）による検索流入
- ホーム画面アイコンによるブランド認知

### 10.2 推奨スタック

```
フロントエンド:  React Native + Expo
認証:           Supabase Auth（Apple Sign-In 必須 + Google）
DB:             Supabase (PostgreSQL)
レート制限:     Upstash Redis
バックエンド:   現行 Vercel Functions を継続利用
Push 通知:      Firebase Cloud Messaging (FCM) + expo-notifications
IAP:            expo-in-app-purchases
分析:           Mixpanel または Firebase Analytics
```

### 10.3 推奨課金モデル（フリーミアム + 月額サブスク + コイン併用）

```
【フリープラン】
  月3回まで相談セッション + 無料レポートのみ

【スタンダード】¥480/月 or ¥3,800/年
  月10回セッション + フルレポート + 履歴保存

【コイン制】100コイン = ¥120
  フルレポート = 50コイン / 追質問 = 20コイン/ターン

【プレミアム】¥980/月
  無制限 + 月次分析レポート + Push カスタマイズ
```

コスト試算（スタンダード ¥480/月）:
- LLM コスト: ¥168/ユーザー/月
- ストア手数料（30%）: ¥144
- 粗利: ¥168（粗利率 35%）

### 10.4 MVP スコープ

**Week 1:**
- Expo プロジェクト初期化
- Supabase Auth + users テーブル
- オンボーディング 3 画面
- プロフィール設定画面

**Week 2:**
- チャット UI 移植（ストリーミング対応）
- Vercel API 接続
- フリーレポート表示
- Apple IAP（コイン買い切り）
- TestFlight 配布

### 10.5 ストア審査の注意点

- 「占い」「予言」系の表現は全て NG
- 免責文言必須:「AIによる対話サービスです。専門家の診断を代替するものではありません」
- Apple Sign-In 必須
- 「購入を復元」ボタン必須
- WebView ラップは拒否される → ネイティブ UI 必須

---

## 11. KPI 設計（AARRR）

| ファネル | 指標 | MVP 初月目標 |
|---------|------|-------------|
| Acquisition | Store → Install | CVR 10〜20% |
| Activation | Install → オンボーディング完了 | 70% |
| Activation | オンボーディング → 初回相談完了 | 60% |
| Revenue | 初回相談 → 課金 | 5〜10% |
| Retention | D7 リテンション | 25%+ |
| Retention | M1 → M2 サブスク継続率 | 60%+ |
| Referral | シェアカード生成率 | 15% |

---

## 12. 注意事項・既知の問題

0. **gpt-4.1 / gpt-4.1-mini / gpt-4o-mini はAPIで2027/1/14に提供終了**: LINEの仙人（2026/12/4）、Web版と占いばあや（2026/12/5）は gpt-6 系に移行済み。ばあやは FORTUNE_FREE_MODEL / FORTUNE_PAID_MODEL（と _EFFORT）で差し替え可（既定：無料 gpt-6-luna low、有料 gpt-6-luna medium）
0. **Web版のモデルの決め方（2026/12/5、架空の相談で gpt-4.1 系と比較）**:
   - チャット：luna low は 4.1-mini と同等以上で、2倍速く1/4の費用
   - 設計図：GPT-6 は指示がないとMBTI・恋愛16タイプを使わず、仙人の見立てを訂正までした。プロンプトに「見立ての扱い」を明記して解決。luna low で45秒（4.1-miniは81秒）
   - 無料レポート：terra が一番なめらか（約3円・60秒、ストリーミングなので待ち時間は最初の1.5秒）
   - 無料レポート（本番確認で発覚）：terra は指示がないとタイプ名を使わず、「今ある材料だけでは分からん」と断り書きを入れた。【はじめに】と0章でタイプ名を出す・分からないことの説明文は書かない、をプロンプトに明記して解決（2026/12/5）
   - 有料レポート：terra は1万字超で約5分かかり、関数の上限300秒を超えるので不採用。luna medium は文字数を守り、92秒・約1円（4.1は約13円）。書き出しまで約11秒
   - 付録：luna low（42秒・約0.7円）。terra は112秒で一部空欄
   - 1人の購入までの原価：約22円 → 約6円
   - GPT-6 は推論レベル none 以外だと max_completion_tokens に推論分が含まれる。temperature は渡せない（_openai.js の chatParams が自動で切り替える）
0. **設計図の時間切れ（2026/12/6 14:10 に1回、/api/paid-summary が300秒で止まった）**: 原因は特定できず（Hobbyはログが1時間で消える）。OpenAIの遅れか、出力の上限なしで書き続けたかのどちらか。両方に効くよう、_openai.js の openaiJSON で1回110秒で打ち切って1回やり直す（5xx・429・時間切れ・JSON破損のみ）＋出力の上限16,000（推論込み20,000）。付録（/api/paid-tools）にも上限20,000（推論込み24,000）をつけた。あきらめた時は console.error を出すので get_runtime_errors に残る
0. **無料レポートの時間切れ（2026/12/11 1:50〜2:00 に2回、/api/free-report-stream が300秒で止まった）**: 止まると通信が切れて画面がエラーになり、購入画面に進めない。原因は特定できず。同日、出力の上限10,000、最初の文字が45秒来なければ CHAT のモデル（gpt-6-luna）で1回やり直し、書き始めて45秒止まった時と270秒たった時はそこまでで締めの一言を足して終える（購入画面へは進む）ようにした。止まった時は console.error（[free-report-stream] … stopped: no_first/stall/deadline）が get_runtime_errors に残る
0. **有料APIに決済確認がない**: /api/paid-report と /api/paid-tools は summaryJson さえあれば誰でも呼べる（決済後ページ側はStripeで検証済み）。必要ならAPI側でもsession_idを検証する
0. **プライバシーポリシー・特商法表記が未掲載**: 相談内容（悩み・心の状態）を /api/log 経由でGoogleスプレッドシートに保存している

1. **sennin-icon.png が 1.3MB**: アプリ用に圧縮が必要
2. **chat.html の関数重複定義**: 修正済み。`buildCommonSystem` 等6関数の重複を解消。`initDialogSummary` が `selfSummary`/`partnerSummary` を正しく設定するバージョンを残した
3. **paid-success.html の GA4 ID**: 修正済み（`G-PMRW6LK7YG` に置換完了）
4. **Stripe SDK 不使用**: REST API 直接呼び出し。SDK 導入で保守性向上の余地あり
5. **エラーハンドリング**: 一部の catch ブロックが空（`catch {}` のパターン）
