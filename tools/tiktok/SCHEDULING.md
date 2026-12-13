# 週次の投稿づくりと予約（TikTok / Instagram）

毎週土曜の自動実行で、翌週7本（毎日20:00 JST）を作って予約するための手順。
2026/11/27 の1週目で実際に通した手順をそのまま書いている。座標は画面サイズで変わるので、必ずスクリーンショットで位置を確かめてから押す。

## 1. 原稿をつくる
- `tools/tiktok/weekN_posts.py` に `WEEKN = [dict(...), ...]` を7本書く（形式は `week1_posts.py` と同じ）。
  - `key` / `label` / `fmt`（A=本音型、B=時系列型、C=相手目線型） / `bg`（背景画像のファイル名） / `title`（表紙、\nで改行） / `caption` / `cta`（CTA_SELF か CTA_PARTNER） / `slides`（中6枚）
  - 2枚目の見出しは【タイトル】。■=見出し、✔=チェック、""=空行。
  - 仙人の言葉（わし、お主、〜じゃ）。言葉を “ ” や " " で囲まない。
- `render_type_posts.py` は `week1_posts.py` を読む作りなので、新しい週のファイルも読むように1行足す。
- 背景画像はオーナーPCの `恋愛仙人/TikTok_恋愛仙人/背景画像/` から選ぶ（HEICは使わずJPG）。リポジトリには入れない。

## 2. 画像を書き出す（オーナーPCの device_bash で実行できる。python3 と Pillow あり）
```
python3 tools/tiktok/render_type_posts.py <背景画像フォルダ> <出力フォルダ> [key ...]
```
- 1本につき 01〜08.jpg（1080x1920）＋ caption.txt ＋ `<key>_sheet.jpg`（確認用の一覧）。
- 書き出したら必ず sheet を開いて、文字の切れ・はみ出し・“ ”の混入を目で確かめる。
- オーナーPCの `恋愛仙人/TikTok_恋愛仙人/投稿用/N週目/<D日目_TYPE>/` に 01〜08.jpg と 投稿文.txt を置く。

## 3. Instagram用（4:5）に変換
Instagramのカルーセルは縦長9:16だと上下が切れる。
```
python3 tools/tiktok/make_ig.py "<投稿用>/N週目" "<投稿用>/N週目_Instagram"
```
- 白いカードが中央1350pxに収まるスライドは中央を切り抜き、収まらないもの（最後のCTA）は縮小してぼかし背景に載せる。

## 4. オーナーのOKをもらう
- 7本の一覧（日付・タイプ・型・表紙の文言）と sheet 画像を見せて、予約してよいか聞く。OKが出るまで予約しない。

## 5. Claude in Chrome にファイルを渡す
- Chrome の file_upload は `/mnt/user-data/uploads/` 配下しか受け付けない（Macのパスや outputs は拒否）。
- `device_stage_files` で Mac の画像を取り込むと `/mnt/user-data/uploads/TikTok_恋愛仙人/投稿用/...` に入る。1回50件まで。
- file_upload は1回3.8MBまで（8枚で約1.5MBなので1回で足りる）。
- ファイル入力は read_page の interactive では見えない。JS で `aria-label` を付けてから `read_page filter=all` で ref を探す。

## 6. TikTok（TikTok Studio）
1. `https://www.tiktok.com/tiktokstudio/upload?from=upload&lang=ja-JP&tab=photo` を開く。
2. JS: `document.querySelectorAll('input[type=file]').forEach((f,i)=>f.setAttribute('aria-label','koi-upload-'+i))` → read_page(all) で ref → 8枚を file_upload。
3. タイトル：JS で `input[placeholder="キャッチーなタイトルを追加する"]` に focus して入力（表紙の文言の1文目）。
4. 説明：JS で `[contenteditable=true]` に focus して caption を入力。
5. 曲：ボタン「楽曲を追加」→ タブ「最近」→ RADWIMPS「デート」の Use。検索は結果がぶれるので「最近」を優先。
6. 予約：JS で `input[type=radio][value=schedule]` を scrollIntoView してクリック。
   - 日付：日付欄を開いて日を押す。月末の週は、翌月の1日〜も同じ画面の最終行に並ぶ。
   - 時刻：時刻欄を開き、時の列で20を押す。分の列は上にスクロールしてから00を押す。外をクリックして閉じる。
7. 押す前に JS で確認：日付の文字（2026年M月D日）、時刻（20:00）、タイトル、説明、曲（デート - RADWIMPS）、写真の数（Delete photo ボタンが8個）。
8. 「投稿予約する」を押す。`https://www.tiktok.com/tiktokstudio/content` で「M月D日 午後8:00 (GMT+9) Tokyo」と出ていれば完了。
- 予約できるのはおよそ10日先まで。

## 7. Instagram（instagram.com、Meta Business Suite は不要）
1. `https://www.instagram.com/koi_sennin/` → 左の「作成」→「投稿」。
2. ダイアログ内の `input[type=file]` に JS で aria-label → read_page で ref → 4:5版の8枚を file_upload。
3. 切り取り：左下の比率アイコン → 4:5。ダイアログの外を押すと「投稿を破棄しますか？」が出るので、出たら「キャンセル」。
4. 「次へ」→（フィルター）「次へ」→ キャプション欄に caption を入力。
5. 「コンテンツを日時指定」をオン → 少しスクロール → 日付欄（翌月は右矢印） → 時刻は Hours 欄を押して 20、Minutes 欄を押して 00 と入力。
6. JS で確認：`input[aria-label=Hours]` と `Minutes` の aria-valuenow が 20 / 0、日付の文字、キャプション。
7. 右上「投稿日時を指定」→ 15秒ほど待つ →「あなたの投稿が日時指定されました」→「完了」。
8. `https://www.instagram.com/scheduled_content/` で7本並んでいれば完了。
- Instagramには曲を付けていない。

## 7.5 Instagramリール（作らない。2026/12/7 オーナー判断）
- 12/7にカルーセルの8枚を約22秒の動画にして3本予約したが、オーナーが見て「ださすぎる、これは見られない」と判断し、3本とも予約を取り消した。文字の多いカードが3秒ごとに替わるだけで、動きも音もないスライドショーだった。
- 決定：Instagramのリールはやめる。Instagramはカルーセルだけにして、力はTikTokに寄せる。Claudeは動画を作らない（make_reel.py は使わない）。
- instagram.com の予約・閲覧は Claude in Chrome（deviceId dc2457e4）でできる（12/7確認）。

## 8. 後片付け
- 自分で開いたタブを閉じる。
- ロードマップ（Claude Docs）の「作業ボード」と「実験ログ」を更新する。

## 9. 2つのChromeと占いばあや（2026/11/27〜）
- Claude in Chrome につながるChromeは2つ。投稿先を間違えないよう、予約の前に必ずどちらを使うかオーナーに聞いて select_browser で切り替え、TikTok Studio 左上のアカウント名を確かめてから進める。
  - Browser 1（deviceId dc2457e4-54f8-401e-8048-edf9f5537e2f、プロファイル「仙人」）：恋愛仙人の TikTok（@sincos51）と Instagram（@koi_sennin）
  - Browser 2（deviceId 9fced75e-6f47-496a-9436-d0c0605005c7、プロファイル「占いばあや」）：占いばあやの TikTok（@user027042330）
- 占いばあや：サイト https://fortune-baya.vercel.app/ （四柱推命の相性診断、¥480 / ¥980 / ¥1,980）。12/5から週3本、毎日ではなく恋愛仙人と重ならない日の20:00。
  - 表紙は予言型（見た人に起きることを言い切る）。伸びた例：「好きな人の名前」を心の中で3回呼んでみて（いいね3,915）、「ごめん、やっぱり好き」と連絡が来て恋の立場が逆転します（3,797）、冷められた相手に振り向いてもらう最後のチャンスかも（2,497）、飛ばすと明日「大失恋」するかも（1,670）。
  - 口調は占いばあや（〜ですわ、〜わよ、貴方）。最後はプロフのリンクから無料で占う案内。
  - 背景に映画・ドラマの場面、俳優や有名人、アニメやディズニーのキャラクターの写真は使わない（Macの「TikTok_占いばあや/占い背景」の13枚はすべて映画の場面なので使わない）。恋愛仙人の背景画像フォルダか、オーナーが足したフリー素材を使う。
- 占いばあやの書き出し：`python3 tools/tiktok/render_baya.py <背景画像フォルダ> <出力フォルダ>`（原稿は baya_posts.py、18枚形式）。1本の合計が3.8MBを超えたら JPEG の画質を80に落とす。
- 曲は OKOJO「一生のお願い」（検索で出る）。「かたわれ時」は検索で出なかった。
- 注意（2026/11/28）：占いばあやで3本を十数分で続けて予約したところ、TikTok側から「Access Denied」が出て TikTok Studio が開けなくなった。1本ごとに5分ほど間を空け、Access Denied が出たらその日はやめる（何度も開き直さない）。写真のアップロードが「0枚の写真がアップロードされました」のまま進まない時は、「破棄」で下書きを消してからやり直す。

## 10. 復縁シリーズ（2026/11/29〜、MBTI以外の切り口の実験）
- 原稿は `fukuen_posts.py`（A=別れ方チェック型 B=やめておけ型 C=時間軸型 D=相談実演型 E=恋愛16タイプ型）。書き出しは `render_fukuen.py <背景画像フォルダ> <出力フォルダ>`。
- 1日2本：MBTIは毎日20:00、復縁は夜22:30と昼12:30を混ぜる（1週目：11/29 22:30 D、11/30 12:30 A、12/1 22:30 E、12/2 12:30 B、12/3 22:30 C）。TikTokとInstagramの両方に同じ日時で予約。
- TikTokのタイトル欄は `tiktok_title`、説明は `caption`。曲はTikTokだけ「デート - RADWIMPS」（「最近」タブ）。
- Browser 1（恋愛仙人）の Claude in Chrome は `find` が使えない（OAuthのエラー）。ファイル入力は JS で aria-label を付け、`read_page filter=all` で ref を探す（TikTokは ref_86〜87、Instagramはダイアログの ref_35 を ref_id 指定で読むと ref_42）。
- Instagramのキャプション入力後に Escape を押すと「投稿を破棄しますか？」が出る。押さない（出たら「キャンセル」）。日付は右矢印で翌月、時刻は `[aria-label=Hours]` と `[aria-label=Minutes]` を JS で focus してから入力（24時間表記）。
- 画面の高さが 720 の時の座標：TikTok の日付欄 (387,498)、時刻欄 (583,498)、カレンダー最終行 y=445、投稿予約ボタンは JS で scrollIntoView してから (380,670)。

## 11. 2週目（12/5〜12/11）
- 書き出しは共通スクリプト `render_set.py <モジュール:リスト名> <背景画像フォルダ> <出力フォルダ>`（01〜08.jpg と投稿文.txt。投稿文.txt の1行目は TikTok のタイトル欄、2行目が説明）。
  - MBTI 20:00：`week2_posts:WEEK2`。表紙の型（本気で好きになった時／恋で一番しんどいこと）とタイプを掛け合わせた実験（ESFJ本気・ENFPしんどい・ISFJ本気・INFJしんどい・ESFP本気・ISFPしんどい・ENTP本気）。初案はMacの 投稿用/_旧案 に退避
  - 2本目：`week2_slot2_posts:WEEK2_SLOT2`（各 dict の `slot` が予約日時。昼12:30と夜22:30を交互に置き、時間帯を比べる）
  - 占いばあや：`render_baya.py <背景> <出力> baya_w2_1 baya_w2_2 baya_w2_3`（12/6・12/8・12/10 の21:00）
- 書き出し後の確認：`render_tiktok.layout` で各行が折り返していないか、“ ” が入っていないかを機械的に見てから、一覧画像を目で見る。表紙は1行9文字前後までにする（それ以上は写真の端に触れる）。
- 背景 0fee03… は右下に他人のSNSのすかしが入っているので使わない。
- Macへの保存は zip を `投稿用/_受け渡し/` に置いて解凍する。Python の zipfile で解凍すると日本語名が化けるので、名前を cp437→utf-8 に戻す（またはzip作成時にUTF-8フラグを付ける）。

## 12. 予約の早い手順（2026/12/3、画面 1404x776 で31件通した）
- 画像は `/home/claude/up/...` に置けば file_upload に渡せる（Macからの取り込みは不要）。
- TikTok：アップロード画面を開いて JS で input に aria-label → `read_page(all, max_chars=100)` の後 `read_page(ref_id=ref_85)` で `ref_86` が file input。
  - 曲は JS で「楽曲を追加」ボタンを click → 「最近」タブ (685,259) → Use (865,317)。
  - 予約ラジオを JS で click した後、日付欄・時刻欄の位置は JS で取る（たいてい日付 (390,555)、時刻 (582,555)）。
  - 時刻の選択肢は1行36px。開いた直後は今の時刻（5分刻み）が中央 y=402。中央の上3行目 (y=294) を押すとその値が中央に来るので、離れた時刻は上端を何度か押してから近くの行を押す。時の列 x=547、分の列 x=691。押したら zoom で確認。
  - 時刻欄を閉じるのは「設定」見出し (295,427)。カレンダーは日付欄の y-160 が2行目（例：12/6〜12/12 は y=395、x は 日328 月367 火403 水442 木480 金517 土555）。
  - 「投稿予約する」は JS で scrollIntoView すると (380,726)。予約一覧は1件遅れて表示されることがある。
- Instagram：プロフィールで JS `svg[aria-label="新しい投稿"]` の親を click →「投稿」の要素を JS で click → ダイアログの input に aria-label → `read_page(interactive, max_chars=100)` の後 `read_page(ref_id=ref_35)` で `ref_42`。
  - 比率 (448,655) → 4:5 (470,551) → 次へ (942,108) → 次へ (1112,108) → キャプション (940,200) → 日時指定 (1090,610) → 下へ3スクロール → 日付 (964,490)。カレンダーの行は 12/6〜12/12 が y=314（x は 日856 月902 火948 水994 木1038 金1084）、12/5 は (1130,274)。→ 投稿日時を指定 (1078,108)。
- 占いばあやの18枚は合計3.8MBを超えるので、JPEG画質を70〜80に落としてから渡す。

## 13. X（@koigurulab、2026/12/12〜）
- 毎日1本。TikTokの20:00の投稿と同じ題材・同じ画像8枚（Instagram用4:5の 01〜08.jpg を順に）で、その日の21:00に予約する（2026/12/13 オーナーの指示で1枚から8枚に。Xは1投稿に8枚付けられる）。22:30の復縁はXに出さない。原稿は `x_posts_week<N>.py`。
- 型：題名 → ✔3つ（画像と別の項目）→ 仙人の一言 → 「〇〇のお主、当てはまるのはいくつ？」などの問いかけ → `#タイプ #MBTI`。280以内（日本語・✔は1字2、改行は1）。本文にリンクは入れない（プロフィールのリンク start.html?utm_source=x に任せる）。
- 恋愛仙人のChrome（deviceId dc2457e4）でXにログイン済み。画面 1176x1031 の時の手順：
  1. 画像は Mac の `投稿用/N週目_Instagram/<日付_時刻_タイプ_型>/01〜08.jpg` を device_stage_files で取り込む（`/mnt/user-data/uploads/投稿用/...` に入る）。4:5版が無い投稿（差し替え用など）は、9:16の8枚を make_ig.py で4:5にしてから使う。`https://x.com/compose/post` を開き、find「file input inside the Create post dialog」で出る2つ目の file-input に、8枚を01から順に1回で file_upload する。
  2. ダイアログの textbox を押して本文を type（改行はそのまま）。ハッシュタグの候補が出るので、本文の1行目 (560,322) を押して閉じる。
  3. JS `document.querySelector('[role=dialog] [aria-label="Schedule post"]').click()` で予約の画面を出す。
  4. カレンダーで日付を押す（12/13〜12/19 の行が y≈780、x は 日603 月635 火667 水698 木730 金762 土793）。時刻欄の「時」の部分 (851,675) を押して `2100` と打つ（欄をトリプルクリックして打つと分に入ってしまう）。zoom で 21:00 を確かめて Schedule (896,923)。
  5. JS でダイアログの文字に「Will send on <曜日>, Dec <日>, 2026 at 9:00 PM」と本文、画像8枚（aria-hidden の外にある「Remove 01.jpg」〜「Remove 08.jpg」の8個）があるのを確かめ、ダイアログの Schedule ボタン（innerText が Schedule）を押す。アップロード直後の数秒は Schedule が押せない。ハッシュタグの候補が開いていると Schedule が効かないので、本文の1行目を押して閉じてから押す。
  6. 全部終わったら `https://x.com/compose/post/unsent/scheduled` で日時と題名を確かめ、タブを閉じる。
- 予約済みの投稿を直す（2026/12/13 に12/14〜12/18の5本で通した）：予約一覧で投稿の本文を押すと編集画面（`compose/post?scheduled_tweet_id=<ID>`）が開く。前の画像の「Remove <名前>.jpg」を押して消し、8枚を file_upload して Schedule を押すと、同じ予約（同じID・同じ日時）のまま上書きされる。予約一覧で本数が増えていない（二重になっていない）ことと、開き直して画像が8枚あることを確かめる。編集画面を開いたまま別のページへ移ると「Leave site?」が出るが、何も変えていなければ保存済みの予約は消えない。

## 14. Xの文字だけの投稿と返信（2026/12/12〜）
- 文字だけの投稿：毎日12:30。原稿は `x_text_posts_week<N>.py`（(日付, 種類, 本文)）。週1本はリプ企画（お主と好きな人のMBTIをリプで→二人の恋のクセを当てる）。ほかは、あるある（・で3つ）、軸の題材（J/P、E/I、F/T を「J「…」P「…」」の掛け合いで）、二択（〇〇派？△△派？リプで教えてくれ）、仙人の一言。人間らしく（わしも若い頃は…、など）、仙人の口調は崩さない。280以内、本文にリンクなし、タグは2つ。
- 予約は13章と同じ手順で、時刻は `1230` と打つ。画像が無いので予約の画面の位置が投稿の長さで変わる（12/13〜12/19の行が y≈658/675/707、時刻欄の「時」は x=819・y は行の約105上、Schedule は x=868・行の約143下）。毎回スクリーンショットで位置を見てから押す。
- 返信：定期実行「恋愛仙人 Xの返信（毎晩）」が21:46に、自分の投稿についた返信へ仙人として返す（決まりは CLAUDE.md の X の項と定期実行の指示）。返信を望まない人は `x_optout.txt` に入れ、以後どの投稿でも返さない。
- 大きいMBTIアカウントへの返信（リプ周り）は、CLAUDE.md の X の項が「開始」になってから。同じアカウントには7日に1回、1日3アカウントまで、共感かまとめ。
