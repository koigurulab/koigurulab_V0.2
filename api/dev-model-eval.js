// 一時的なモデル比較用（プレビューだけで動く）。マージ前に削除する
import { buildSystem, turnNote, chatParams, chatCompletion, composeReply, TALK_SCHEMA, READ_SCHEMA, READ_IMAGE_PROMPT } from "./line-webhook.js";
import { EVAL_IMG } from "./_eval-img.js";

// Standard の料金（USD / 1M tokens）。2026/12 時点の公開情報
const PRICE = {
  "gpt-4.1": { in: 2.0, cached: 0.5, out: 8.0 },
  "gpt-6-luna": { in: 0.1, cached: 0.01, out: 0.5 },
  "gpt-6.1-terra": { in: 1.0, cached: 0.05, out: 5.0 },
  "gpt-6.2-sol": { in: 2.0, cached: 0.1, out: 10.0 },
};
const USDJPY = 150;

const CONFIGS = [
  ["gpt-4.1", ""],
  ["gpt-6-luna", "none"], ["gpt-6-luna", "low"], ["gpt-6-luna", "medium"],
  ["gpt-6.1-terra", "none"], ["gpt-6.1-terra", "low"], ["gpt-6.1-terra", "medium"],
  ["gpt-6.2-sol", "none"], ["gpt-6.2-sol", "low"],
];

const A = { profile: { name: "たくみ", gender: "男性", selfMBTI: "ENTJ", relation: "片思い", worry: "職場の先輩を2回ご飯に誘えたが、3回目を断られた" } };
const B = { profile: { name: "みさき", gender: "女性", selfLove: "忠犬ハチ公", targetLove: "ボス猫", relation: "交際中", worry: "彼の返信がそっけない", mental: "かなりしんどい" } };
const D1 = "気になってる子とLINE続いてるんだけど、こっちから話題振らないと終わる。脈ないのかな";
const D1A = "もやもやしてしまうのう。\n自分だけが頑張ってるような感じがして、「俺のことはそんなに興味ないのかも」って、ちょっとさみしくなるよな。\n\nLINEしてる時、どんな時に「もうやめようかな」ってなる？";
const D2A = "そりゃ、手ごたえなくてしんどいのう。\n「俺ばっかり頑張ってる？」って思うと、話すのもだんだんつらくなってくるよな。\n\n話題が終わったあと、心の中で一番出てくる気持ちはどんな言葉に近い？";
const C1 = "4年ぶりにできた彼女に1週間で振られた。俺が押して付き合ったし、あっちはそんなに好きじゃなさそうだった。家に行っていいか聞いたらいいよって言われたのに、3日後に別れようって言われた";
const C1A = "つらかったのう。\nやっとできた彼女に、理由もはっきりせんまま終わりにされたら、「俺じゃダメなんだ」と思ってしまうのも無理はない。\n\n告白も、家に行く話も、お主から動いた。決めたら自分から動ける男じゃな。\n\n今いちばん胸に残っておるのは、どれに近い？";

const SCENARIOS = [
  { id: "片思い・初回", state: {}, history: [], user: D1, firstOfDay: true },
  { id: "交際中しんどい・初回", state: B, history: [], user: "今日も彼から「了解」だけ。私ばっかり好きな気がしてしんどい。重いって思われたくないから何も言えない", firstOfDay: true },
  { id: "片思い・3往復目で助言を求める", state: {}, history: [
      { role: "user", content: D1 }, { role: "assistant", content: D1A },
      { role: "user", content: "話題がすぐ終わるとき" }, { role: "assistant", content: D2A },
    ], user: "どうすればいい？", firstOfDay: false },
  { id: "失恋・2往復目で自信をなくす", state: {}, history: [
      { role: "user", content: C1 }, { role: "assistant", content: C1A },
    ], user: "やっぱ俺はもうモテないのかな", firstOfDay: false },
  { id: "読み解き（貼り付け）", state: A, history: [], user: "先輩から今こんなLINE来た\n「ごめん今週ほんとバタバタしてて！落ち着いたらまたご飯行こ〜」", firstOfDay: false, read: true },
];
const IMAGE_SCENARIO = { id: "読み解き（スクショ）", state: {}, history: [], firstOfDay: true, read: true,
  user: [{ type: "text", text: READ_IMAGE_PROMPT }, { type: "image_url", image_url: { url: EVAL_IMG, detail: "high" } }] };

async function runOne(model, effort, sc) {
  const read = !!sc.read;
  const messages = [
    { role: "system", content: buildSystem(sc.state) },
    ...sc.history,
    { role: "system", content: turnNote({ read, firstOfDay: sc.firstOfDay }) },
    { role: "user", content: sc.user },
  ];
  const body = {
    model,
    messages,
    ...chatParams(model, effort, 1000),
    response_format: { type: "json_schema", json_schema: { name: read ? "sennin_read" : "sennin_talk", strict: true, schema: read ? READ_SCHEMA : TALK_SCHEMA } },
  };
  const t0 = Date.now();
  let j;
  try { j = await chatCompletion(body); }
  catch (e) { return { scenario: sc.id, ms: Date.now() - t0, error: String(e).slice(0, 400) }; }
  const ms = Date.now() - t0;
  const u = j.usage || {};
  const cached = u.prompt_tokens_details?.cached_tokens || 0;
  const reasoning = u.completion_tokens_details?.reasoning_tokens || 0;
  const p = PRICE[model];
  const usd = p ? ((u.prompt_tokens - cached) * p.in + cached * p.cached + u.completion_tokens * p.out) / 1e6 : null;
  let out;
  try { out = composeReply(JSON.parse(j.choices?.[0]?.message?.content || "{}"), { read }); }
  catch { out = { text: j.choices?.[0]?.message?.content || "" }; }
  return {
    scenario: sc.id, ms,
    tokens: { in: u.prompt_tokens, cached, out: u.completion_tokens, reasoning },
    yen: usd == null ? null : Math.round(usd * USDJPY * 100) / 100,
    text: out.text, replies: out.replies, question: out.question, choices: out.choices,
  };
}

export default async function handler(req, res) {
  if (process.env.VERCEL_ENV !== "preview") return res.status(404).end();
  const i = Number(req.query?.config);
  if (req.query?.list) return res.status(200).json({ configs: CONFIGS, scenarios: SCENARIOS.map(s => s.id) });
  if (!(i >= 0 && i < CONFIGS.length)) return res.status(400).json({ error: "config" });
  const [model, effort] = CONFIGS[i];
  const list = req.query?.only === "image" ? [IMAGE_SCENARIO] : SCENARIOS;
  const results = await Promise.all(list.map((sc) => runOne(model, effort, sc).catch((e) => ({ scenario: sc.id, error: String(e).slice(0, 300) }))));
  return res.status(200).json({ model, effort: effort || "(なし)", results });
}
