import { modelFor, chatParams, openaiChat } from "./_openai.js";
import { checkPaid, allowUse } from "./_paid.js";

// 長い生成があるので上限を明示（Vercel の上限 300 秒）
export const config = { maxDuration: 300 };
// /api/paid-tools.js
// 付録ツール生成API（¥980/¥1,980/¥3,980）
// summaryJson + tier を受け取り、LINEテンプレ・NGチェックリスト等の構造化JSONを返す

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    const rawKey = process.env.OPENAI_API_KEY;
    if (!rawKey) return res.status(500).json({ error: "Missing OPENAI_API_KEY" });
    const apiKey = rawKey.trim();

    const { summaryJson, reportText, session_id, token } = req.body || {};
    if (!summaryJson || typeof summaryJson !== "object") {
      return res.status(400).json({ error: "Invalid body. Expected { summaryJson, session_id, token }" });
    }

    // 支払いを Stripe で確かめてから作る（2026/12/18〜）。プランは実際に支払われた金額で決める
    const paid = await checkPaid(session_id, token);
    if (!paid.ok) return res.status(paid.status).json({ error: "payment required", reason: paid.reason });
    if (!(await allowUse("tools", session_id, 8))) return res.status(429).json({ error: "too many generations for this purchase" });

    const tierStr = paid.tier;
    if (tierStr !== "980" && tierStr !== "1980" && tierStr !== "3980") {
      return res.status(400).json({ error: "tier must be 980, 1980 or 3980" });
    }

    const is3980 = tierStr === "3980";
    const is1980 = tierStr === "1980" || is3980; // ¥3,980は¥1,980の付録を全部含む

    const SYSTEM_PROMPT = `
あなたは「恋ぐるラボ」の付録ツール生成AIです。
入力は summaryJson（レポート設計図）です。

文体：
- 説明の文（situation / timing / avoid / timing_guide / next_action / signal / checkpoint / wait_days / retreat_sign / day以外の各項目）は、恋愛仙人の口調で短く書く。一人称は「わし」、相手は「お主」、語尾は 〜じゃ / 〜のう / 〜ぞ。敬語（です・ます）は使わない。
- LINEの文面（line_templates[].message と branch_scenario.if_no_reply.next_message）だけは、お主が相手にそのまま送る自然な話し言葉で書く。仙人口調にしない。
- line_templates はすべて相手に送るためのLINE文面にする。自分に言い聞かせる言葉やメモは入れない。
- ダブルクォーテーション（“ ” や " "）で言葉を囲まない。
- 命令形（〜せよ、〜べし、〜控えよ）は使わない。〜するとよい、〜じゃ のように、寄り添って勧める言い方にする。

内容：
- summaryJsonにない事実は作らない（捏造禁止）。言い換えは可。
- 完全版の本文が渡された場合、本文で決めたルールや待つ日数・連絡の仕方と食い違わないように作る。本文と同じ文章の繰り返しは避け、本文を実際に使える形（文面・チェック・日ごとの行動）に落とし込む。
`.trim();

    // ¥980用スキーマ
    const schema980 = {
      type: "object",
      additionalProperties: false,
      required: ["line_templates", "ng_checklist", "timing_guide", "next_action"],
      properties: {
        line_templates: {
          type: "array",
          minItems: 3,
          maxItems: 3,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["situation", "message", "timing", "avoid"],
            properties: {
              situation: { type: "string" },
              message: { type: "string" },
              timing: { type: "string" },
              avoid: { type: "string" },
            },
          },
        },
        ng_checklist: {
          type: "array",
          minItems: 8,
          maxItems: 10,
          items: { type: "string" },
        },
        timing_guide: { type: "string" },
        next_action: { type: "string" },
      },
    };

    // ¥1,980用スキーマ（980の全内容 + 拡張）
    const schema1980 = {
      type: "object",
      additionalProperties: false,
      required: [
        "line_templates",
        "ng_checklist",
        "timing_guide",
        "next_action",
        "pursuit_judgment",
        "branch_scenario",
        "week_plan",
      ],
      properties: {
        line_templates: {
          type: "array",
          minItems: 10,
          maxItems: 10,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["situation", "message", "timing", "avoid"],
            properties: {
              situation: { type: "string" },
              message: { type: "string" },
              timing: { type: "string" },
              avoid: { type: "string" },
            },
          },
        },
        ng_checklist: {
          type: "array",
          minItems: 12,
          maxItems: 15,
          items: { type: "string" },
        },
        timing_guide: { type: "string" },
        next_action: { type: "string" },
        pursuit_judgment: {
          type: "object",
          additionalProperties: false,
          required: ["go_signals", "stop_signals"],
          properties: {
            go_signals: {
              type: "array",
              minItems: 3,
              maxItems: 5,
              items: { type: "string" },
            },
            stop_signals: {
              type: "array",
              minItems: 3,
              maxItems: 5,
              items: { type: "string" },
            },
          },
        },
        branch_scenario: {
          type: "object",
          additionalProperties: false,
          required: ["if_reply", "if_no_reply"],
          properties: {
            if_reply: {
              type: "array",
              minItems: 2,
              maxItems: 4,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["signal", "next_action"],
                properties: {
                  signal: { type: "string" },
                  next_action: { type: "string" },
                },
              },
            },
            if_no_reply: {
              type: "object",
              additionalProperties: false,
              required: ["wait_days", "next_message", "retreat_sign"],
              properties: {
                wait_days: { type: "string" },
                next_message: { type: "string" },
                retreat_sign: { type: "string" },
              },
            },
          },
        },
        week_plan: {
          type: "array",
          minItems: 7,
          maxItems: 7,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["day", "action", "avoid", "checkpoint"],
            properties: {
              day: { type: "string" },
              action: { type: "string" },
              avoid: { type: "string" },
              checkpoint: { type: "string" },
            },
          },
        },
      },
    };

    // ¥3,980用スキーマ（1980の全内容 + 未来シナリオ・あの人の取扱説明書・相性マップ）
    const strArr = (min, max) => ({ type: "array", minItems: min, maxItems: max, items: { type: "string" } });
    const schema3980 = {
      type: "object",
      additionalProperties: false,
      required: [...schema1980.required, "future_scenarios", "partner_manual", "compat_map"],
      properties: {
        ...schema1980.properties,
        future_scenarios: {
          type: "array",
          minItems: 3,
          maxItems: 3,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["pattern", "one_month", "three_months", "turning_point"],
            properties: {
              pattern: { type: "string" },
              one_month: { type: "string" },
              three_months: { type: "string" },
              turning_point: { type: "string" },
            },
          },
        },
        partner_manual: {
          type: "object",
          additionalProperties: false,
          required: ["summary", "likes", "landmines", "heart_moves", "when_down"],
          properties: {
            summary: { type: "string" },
            likes: strArr(4, 6),
            landmines: strArr(4, 6),
            heart_moves: strArr(3, 5),
            when_down: { type: "string" },
          },
        },
        compat_map: {
          type: "object",
          additionalProperties: false,
          required: ["axes", "overall"],
          properties: {
            axes: {
              type: "array",
              minItems: 6,
              maxItems: 6,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["axis", "self", "partner", "match", "tip"],
                properties: {
                  axis: { type: "string" },
                  self: { type: "string" },
                  partner: { type: "string" },
                  match: { type: "string", enum: ["ぴったり", "まあまあ", "すれ違いやすい"] },
                  tip: { type: "string" },
                },
              },
            },
            overall: { type: "string" },
          },
        },
      },
    };

    const schema = is3980 ? schema3980 : (is1980 ? schema1980 : schema980);

    const EXTRA_3980 = `
8. future_scenarios（3パターン）: 3ヶ月先までの未来シナリオ。pattern は、うまく進んだ場合／今のまま進んだ場合／こじれた場合 の3つ。one_month（1ヶ月後の二人）、three_months（3ヶ月後の二人）、turning_point（その未来に分かれる分かれ道と、そこでお主がやること）。どれも summaryJson の事実と本文の進め方から考え、断定しすぎず、仙人の見立てとして書く。
9. partner_manual: あの人の取扱説明書。summary（あの人はどんな人かを1〜2文）、likes（あの人が喜ぶこと。普段のやり取りで使えるもの）、landmines（あの人の地雷）、heart_moves（あの人の気持ちが恋愛寄りに動く具体的な場面。likesと同じ内容にしない）、when_down（あの人が不機嫌・落ち込んでいる時の接し方、100〜200字）。あの人のMBTI・恋愛タイプの傾向と、summaryJsonにあるあの人の言動から作る。本文の【7】相手の心理スイッチと同じ文章の繰り返しにせず、日常で使える短い行動の形にする。
10. compat_map: あの人とお主の相性マップ。axes は次の6つをこの順で必ず使う：連絡のペース／会うペース／気持ちの伝え方／すれ違った時の反応／安心するポイント／ひとりの時間。各項目に self（お主の傾向）、partner（あの人の傾向）、match（ぴったり／まあまあ／すれ違いやすい のどれか）、tip（ずれを埋めるひと工夫）。overall は二人の相性の総まとめ（150〜250字）。必ず二人の相性の良いところから書き始め（書き出しの例：お主と先輩は、会うと自然に笑い合える相性じゃ。）、そのあとにずれと、その埋め方を書く。二人のMBTI・恋愛タイプと summaryJson の事実から作る。`;

    // 完全版の本文（あれば）。食い違い防止のために渡す。長すぎる場合は切り詰める
    const reportPart = (typeof reportText === "string" && reportText.trim())
      ? "\n\n完全版の本文（これと食い違わないように作る）:\n" + reportText.slice(0, 16000)
      : "";

    const userPrompt = is1980
      ? `次の summaryJson をもとに、${is3980 ? "仙人の秘伝書（¥3,980）" : "個別戦略書（¥1,980）"}の付録ツールを生成してください。

生成内容：
1. line_templates（10本）: 状況別LINEテンプレート。situation（どんな時に使う）、message（送る文面）、timing（いつ送るべきか）、avoid（この文面のNG使い方）
2. ng_checklist（12〜15項目）: この人が絶対やってはいけないNG行動リスト。具体的に。
3. timing_guide: 相手のタイプに合わせた連絡タイミングガイド（200〜400字）
4. next_action: 今週中にやるべきこと（100〜200字）
5. pursuit_judgment: 脈ありサイン（go_signals）と撤退サイン（stop_signals）の判定表
6. branch_scenario: 返信が来た場合（if_reply: パターン別の次の一手）と来なかった場合（if_no_reply: 待つ日数・次のメッセージ・撤退の目安）
7. week_plan: 7日間の行動プラン。各日に action（やること）、avoid（やらないこと）、checkpoint（確認ポイント）${is3980 ? EXTRA_3980 : ""}

summaryJson:
` + JSON.stringify(summaryJson, null, 2) + reportPart
      : `次の summaryJson をもとに、攻略レポート（¥980）の付録ツールを生成してください。

生成内容：
1. line_templates（3本）: 状況別LINEテンプレート。situation（どんな時に使う）、message（送る文面）、timing（いつ送るべきか）、avoid（この文面のNG使い方）
2. ng_checklist（8〜10項目）: この人が絶対やってはいけないNG行動リスト。具体的に。
3. timing_guide: 相手のタイプに合わせた連絡タイミングガイド（200〜400字）
4. next_action: 今週中にやるべきこと（100〜200字）

summaryJson:
` + JSON.stringify(summaryJson, null, 2) + reportPart;

    const M = modelFor("PAID_TOOLS");
    const openaiRes = await openaiChat({
        model: M.model,
        ...chatParams(M, { maxTokens: 20000, temperature: 0.4 }), // 上限なしで書き続けて300秒を超えないように（ふだんは40〜60秒）
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: is3980 ? "paid_tools_3980" : (is1980 ? "paid_tools_1980" : "paid_tools_980"),
            strict: true,
            schema,
          },
        },
    }, { apiKey });

    if (!openaiRes.ok) {
      const text = await openaiRes.text();
      return res.status(500).json({ error: "OpenAI API error", status: openaiRes.status, body: text });
    }

    const data = await openaiRes.json();
    const raw = data.choices?.[0]?.message?.content || "";

    let toolsJson;
    try {
      toolsJson = JSON.parse(raw);
    } catch {
      return res.status(500).json({ error: "Failed to parse model JSON", raw });
    }

    return res.status(200).json(toolsJson);
  } catch (err) {
    return res.status(500).json({ error: "Unexpected server error", detail: String(err) });
  }
}
