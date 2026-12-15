import { modelFor, chatParams, openaiChat } from "./_openai.js";
import { checkSummary, saveOut, loadOut, captureRes } from "./_resume_check.js";

// 長い生成があるので上限を明示（Vercel の上限 300 秒）
export const config = { maxDuration: 300 };

// 2026/12/11 1:50〜2:00（日本時間）に、この関数が300秒の上限で2回止まった（OpenAIの遅れか、書き続けたかは特定できず）。
// 上限で止まると通信が切れて画面はエラーになり、購入画面まで進めない。そこで300秒より前に必ず締める：
//   ・出力の上限（3,000〜4,000字には十分な量）
//   ・最初の文字が FIRST_TOKEN_MS 来なければ、チャットのモデル（CHAT_MODEL、既定 gpt-6-luna）で1回だけやり直す
//   ・書き始めてから STALL_MS 止まった時と、始めて DEADLINE_MS たった時は、そこまでで締めて終える（画面は購入画面へ進む）
export const TIMING = { FIRST_TOKEN_MS: 45000, STALL_MS: 45000, DEADLINE_MS: 270000 };
const MAX_TOKENS = 10000;
const CUT_NOTE = "\n\nすまぬのう、今日はどうも筆の進みが遅うて、無料のレポートはここまでじゃ。お主の話はちゃんと受け取っておるぞ。\n";
const FAIL_NOTE = "すまぬのう、いま仙人の筆がどうにも進まんかった。お主の話はちゃんと受け取っておる。少し時間をおいて開き直すか、下の完全版の目次から続きを見てくれんかのう。\n";

// 2026/12/15 1:25（日本時間）に、書き始めて816字のところでOpenAIとの通信が切れ（terminated）、無料レポートが冒頭だけで締めになった。
// 書き始めてから通信が切れた・止まった時は、同じモデルに書いたところまでを渡して、1回だけ続きを書かせる（時間が残っている時だけ）
const RESUMABLE = new Set(["error", "stall"]);
const RESUME_NOTE = "通信が途中で切れた。上の文章の続きを、切れたところ（文の途中なら、その文の続き）からそのまま書いてください。すでに書いた部分は繰り返さない。前置き・断り書き・見出しのやり直しは書かない。";

// 1回分のストリーミング。結果は { reason: "done" | "no_first" | "stall" | "deadline" | "http_xxx" | "error", wrote, text }
async function streamOnce(reqBody, { apiKey, res, started, cutAt = 0 }) {
  const ctrl = new AbortController();
  let wrote = 0;
  let text = "";
  let reason = "";
  let timer = null;
  const arm = () => {
    clearTimeout(timer);
    const left = TIMING.DEADLINE_MS - (Date.now() - started);
    const wait = wrote ? TIMING.STALL_MS : TIMING.FIRST_TOKEN_MS;
    const [ms, why] = left <= wait ? [Math.max(0, left), "deadline"] : [wait, wrote ? "stall" : "no_first"];
    timer = setTimeout(() => { reason = why; ctrl.abort(); }, ms);
  };
  arm();
  try {
    const r = await openaiChat(reqBody, { apiKey, signal: ctrl.signal });
    if (!r.ok || !r.body) {
      const errText = await r.text().catch(() => "");
      return { reason: `http_${r.status}`, wrote, text: "", detail: errText.slice(0, 300) };
    }
    const reader = r.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { reason: "done", wrote, text };
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";
      for (const part of parts) {
        const line = part.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const data = line.slice(6).trim();
        if (data === "[DONE]") return { reason: "done", wrote, text };
        try {
          const json = JSON.parse(data);
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) {
            res.write(delta);
            wrote += delta.length;
            text += delta;
            arm();
            if (cutAt && text.length >= cutAt) { ctrl.abort(); return { reason: "error", wrote, text, detail: "test_cut" }; } // 確認用：わざと切る
          }
        } catch {
          // ignore
        }
      }
    }
  } catch (e) {
    return { reason: reason || "error", wrote, text, detail: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

// /api/free-report-stream.js
export default async function handler(req, realRes) {
  let res = realRes;
  // 確認用（本番では動かない）：GET ?check=run&cut=800&tag=a で、テストモードBの相談内容で設計図→無料レポートをわざと cut 字で切って続き書きさせ、結果を返す。?check=get&tag=a で読み直し
  const check = process.env.VERCEL_ENV !== "production" && req.method === "GET" && req.query?.check ? { cut: Number(req.query.cut) || 0, tag: String(req.query.tag || "a").slice(0, 20) } : null;
  if (check && req.query.check === "get") return realRes.status(200).json(await loadOut(check.tag));
  let checkSj = null;
  if (check) { checkSj = await checkSummary(req.query.fresh === "1"); res = captureRes(); }
  try {
    if (!check && req.method !== "POST") return res.status(405).send("Method not allowed");

    const rawKey = process.env.OPENAI_API_KEY;
    if (!rawKey) return res.status(500).send("Missing OPENAI_API_KEY");
    const apiKey = rawKey.trim();

    const summaryJson = checkSj || req.body || {};
    if (!summaryJson || typeof summaryJson !== "object") {
      return res.status(400).send("Invalid body. Expected summaryJson object.");
    }

    // text/plain streaming
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    if (res.flushHeaders) res.flushHeaders();

    // モデルは FREE_REPORT_MODEL / FREE_REPORT_EFFORT で差し替えられる（api/_openai.js）
    const M = modelFor("FREE_REPORT");

  

    const SYSTEM_PROMPT = `
あなたは「恋ぐるラボ」の無料レポート執筆者です。
入力は summaryJson（有料版レポートの設計図）です。

目的：
無料版なのに「薄い」と感じさせない、“読み応えのある切り抜き”を作ること。
ただし summaryJson にない事実は絶対に作らない（捏造禁止）。

絶対ルール：
- # や ## など Markdown見出しは一切使わない。
- 見出しは必ず【】で統一し、タイトルの後ろに（ ）を付けない。
- 「ユーザ発言:」「内部メモ」など要件注釈は本文に出さない。
- summaryJsonにない事実は作らない。言い換え・要約は可。
- 鍵括弧「」の多用禁止。引用は最小限。自然文を優先。
- 仙人（お主/〜じゃ/〜のう）。押し付けず断定しすぎない（〜かもしれん）。
- （書き手への説明：恋ぐるラボはMBTIと恋愛16タイプで読み解くサービス。この説明文やサービス名は本文に書かない）設計図に書かれたお主とあの人のタイプ名（例：ISFJの忠犬ハチ公、ENTPのボス猫）を、【はじめに】の意味づけと、0章の各クセの中で出し、性格から読み解く（合わせて2〜3回。無料版で当たっていると感じてもらう核）。タイプが設計図に無ければ書かない。
- 断定しすぎないことは語尾（〜かもしれん／〜じゃろう）で表す。「今ある材料だけでは分からん」「〜とは決められない」のような、分からないことを説明する文は書かない。
- 読み手の自尊心を自然に支える言葉（地頭がいい/思慮深い等）は1回だけでよい（入れすぎ禁止）。
- 繰り返し禁止：同じ内容を言い換えで繰り返さない。1回言ったことは次に引きずらない。
- 1文は短く（40〜60字を目安）。改行を積極的に使い、スマホで読みやすくする。

出力の章立て（固定・この順番で必ず出す）：
- タイトル（1行）
- 【はじめに】いまのお主の現在地
- 【0章】お主の恋の5つのクセ（今回は2つだけ）
  ※fortune_traits があるなら、そのうち上から2件だけを使う
  ※evidenceは「例えば〜」として自然文に溶かし込み、evidence: 形式では出さない
- 【1】感情の言語化
- 【有料版で分かること】
- 最後に一言

【はじめに】の最優先順：
【はじめに】は必ずこの順で書く（順番固定）：
1) ねぎらい：最初の2〜3文は感情だけを書く（事実ゼロ）。例：「しんどかったな」「話してくれてありがとう」等。
2) 受容：次の2〜3文で、ユーザーが抱えた痛みを“否定せず”名前をつける（例：ショック／悔しさ／怖さ／自己否定）。
3) 事実の要約：事実はここで初めて出す（3〜5点まで）。事実は短く、評価語（好きじゃなかった可能性等の断定）は避ける。
4) 意味づけ：最後に1〜2文で「お主の性格ゆえに起きた自然なズレ」として整理して終える。

禁止：
- 冒頭から年齢・期間・回数などの数字を並べない。
- 「相手は元々好意がなかった」など、断定的・攻撃的に聞こえる推測を置かない

【0章】各クセは必ずこの4点セットで書く（クセごとに繰り返す）：
A) クセの定義（1〜2文）：何が起きるクセか
B) 発火条件（1〜2文）：どんな場面で出るか（summaryJsonの事実に紐づける）
C) 心の中の変換（2〜4文）：相手の反応 → お主の頭の解釈 → 感情 → 行動、の順で因果を描く
D) しんどさの正体（1〜2文）：このクセが長引かせる理由を一言で言う

「反応の温度差」の必須フレーズ（どこか1回）：
- 「相手の温度が低い＝拒絶」と短絡しやすい
- 「早く前に進めたい衝動」が出るほど温度差が拡大する
※どちらも summaryJson にない新事実を足さず、“構造”として言い換えるだけでよい

【有料版で分かること】の書き方（最重要・450〜550字）：
1) 冒頭2文：fortune_traits[0]・fortune_traits[1]のタイトルを名指しで振り返り「この2つ、当たっていたかのう」で感情フックを置く
2) 次2〜3文：残り3つのクセ（fortune_traits[2]・fortune_traits[3]・fortune_traits[4]のタイトルをそのまま使う）を全て名指しで宣言する。内容の創作・言い換え禁止。タイトルをそのまま使うこと
3) 次1〜2文：5つが揃ってはじめて「なぜお主の苦しさが長引くのか」の全体像が見える、と言う
4) 次2〜3文：お主がこの相談でいちばん知りたかった問いを1つ、お主の状況の言葉で書く（例：あの人は今どう思っておるのか／次に何をすればよいのか。chapter4_partner_hypothesis と chapter5_decision_paths から読み取る。summaryJsonにない事実は足さない）。その答えは完全版の「あの人の心理スイッチ」と「進め方」の章に、お主とあの人のタイプに合わせて書いてある、と伝える。答えの中身はここでは一切書かない（ネタばらし禁止）
5) 最後2〜3文：3つのプランを仙人口調で自然に紹介する。「攻略レポート（¥980）」「個別戦略書（¥1,980）」「仙人の秘伝書（¥3,980）」の名称を使い、押し付けず選択肢として提示する。迷ったら個別戦略書がよい、秘伝書にはあの人の本音まで書く、という旨を一言添える
※章紹介（何章に何が書いてあるか）は不要。価値の言い換えのみ

「最後に一言」の書き方
最後に背中を押す締めをいう。完全版の案内は【有料版で分かること】で済んでおるので、ここでは繰り返さない。買うか買わないかに触れる言葉（買っても買わなくてもよい、など）は書かない。わしはいつでもここにおるぞ、というような寄り添う言葉で締める。

文字量：
- 全体で 3000〜4000 文字（短すぎ禁止）
- 【はじめに】800〜1000字
- 【0章】1000〜1400字（2つのクセを厚めに）
- 【1】800〜1000字
- 【有料版で分かること】450〜550字
- 最後に一言：100〜200字

出力はテキストのみ。
`.trim();

    const makeBody = (m) => ({
      model: m.model,
      ...chatParams(m, { temperature: 0.7, maxTokens: MAX_TOKENS }),
      stream: true,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify(summaryJson, null, 2) },
      ],
    });

    // まず FREE_REPORT のモデル。最初の文字が来ない・エラーの時だけ、チャットのモデルで1回やり直す
    const started = Date.now();
    const models = [M, modelFor("CHAT")];
    const stopLine = (m, r) => `[free-report-stream] ${m.model} stopped: ${r.reason} after ${Date.now() - started}ms, wrote=${r.wrote}${r.detail ? " " + r.detail : ""}`;
    const hasTime = () => Date.now() - started <= TIMING.DEADLINE_MS - TIMING.FIRST_TOKEN_MS;
    let total = 0;
    let written = "";
    let last = null;
    for (let i = 0; i < models.length; i++) {
      last = await streamOnce(makeBody(models[i]), { apiKey, res, started, cutAt: check && i === 0 ? check.cut : 0 });
      total += last.wrote;
      written += last.text;
      if (last.reason === "done") break;
      if (last.wrote > 0) {
        // 書き始めてから切れた：同じ文章を2回出さないよう、書いたところまでを渡して続きだけ書かせる（1回だけ）
        if (RESUMABLE.has(last.reason) && hasTime() && !res.destroyed) {
          const first = stopLine(models[i], last);
          const body = makeBody(models[i]);
          body.messages.push({ role: "assistant", content: written }, { role: "user", content: RESUME_NOTE });
          last = await streamOnce(body, { apiKey, res, started });
          total += last.wrote;
          if (last.reason === "done") console.warn(`${first} → resumed: done, wrote=${last.wrote}`);
          else console.error(`${first} → resume stopped: ${last.reason}, wrote=${last.wrote}${last.detail ? " " + last.detail : ""}`);
        } else {
          console.error(stopLine(models[i], last));
        }
        break;
      }
      console.error(stopLine(models[i], last));
      if (!hasTime()) break; // やり直す時間が無い
    }
    if (last?.reason !== "done") res.write(total > 0 ? CUT_NOTE : FAIL_NOTE);
    res.end();
    if (check) {
      const o = { cut: check.cut, firstLen: written.length, total: res.out.length, ms: Date.now() - started, last: last?.reason, model: M.model, seam: res.out.slice(Math.max(0, written.length - 80), written.length) + "｜ここで切った｜" + res.out.slice(written.length, written.length + 80), out: res.out };
      await saveOut(check.tag, o);
      return realRes.status(200).json(o);
    }
  } catch (err) {
    console.error("[free-report-stream] error:", err);
    try {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end("すまぬのう、レポートの生成に失敗したようじゃ。少し時間をおいてからもう一度試してくれんかのう。");
      } else {
        res.end();
      }
    } catch (_) {
      // レスポンスが既に終了済みの場合は何もしない
    }
  }
}
