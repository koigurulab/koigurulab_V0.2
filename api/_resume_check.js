// 確認用（ブランチ claude/free-report-resume-check だけ。main には入れない）
// 本物のモデルで、無料レポートを途中でわざと切り、続き書きが自然につながるかを見る
import summaryHandler from "./paid-summary.js";

const env = (k) => (process.env[k] || "").trim();
async function redis(cmd) {
  const r = await fetch(env("KV_REST_API_URL"), {
    method: "POST",
    headers: { Authorization: `Bearer ${env("KV_REST_API_TOKEN")}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error("redis: " + j.error);
  return j.result;
}

export const TEST_PROFILE = {
  name: "テスト", gender: "女性", selfMBTI: "ISFJ", selfLove: "忠犬ハチ公",
  targetGender: "男性", targetMBTI: "ENTP", targetLove: "ボス猫",
  ageRange: "20〜22", status: "大学生", relation: "片思い", meeting: "その他",
  known: "3〜6ヶ月",
  worry: "バイト先の先輩が好き。前はLINEの返信が早かったのに、最近は遅くて、3日前に送ったLINEが既読のまま返ってこない。何か気に障ることを言ったのか不安で、夜に考えすぎてしまう。",
  mental: "不安はあるが日常は回る", style: "1"
};
export const TEST_TURNS = [
  ["3日前に送ったLINEが既読のまま返ってこなくて、ずっと気になってます。", "ほう、3日も一人で抱えておったのか。よう話してくれたのう。返事が来ない時間を、お主は全部自分のせいにしてしまっておらんか。"],
  ["前はすぐ返ってきたので、何かしたのかなって。", "ISFJのお主は、相手の小さな変化に気づける。そのぶん、変化の理由を自分の中に探してしまうんじゃな。"],
  ["先輩は誰とでも仲がいいタイプです。", "ENTPのあの人は、会話が楽しい時は早い。じゃが、考えたい話題や気分が乗らん時は、平気で寝かせてしまうところがあるのう。"],
  ["二人で話す時は楽しそうにしてくれます。", "二人の時に楽しそうなら、それは大事な手がかりじゃ。既読の速さより、会った時の様子を信じてよいぞ。"],
  ["また送ってもいいのか迷ってます。", "答えを求める追いLINEは、今はやめておくのじゃ。返さなくてもいい軽い話題をひとつ、がちょうどよい。"],
  ["わかりました。少し気持ちが楽になりました。", "それでよい。お主が一番しんどいのは、考え続けて自分をすり減らすことじゃからのう。"]
];

const SJ_KEY = "koi:check:resume:sj";
const OUT_KEY = (tag) => `koi:check:resume:out:${tag}`;

// テストモードBと同じ相談内容で設計図を作る（1回作ったら1日使い回す）
export async function checkSummary(fresh) {
  if (!fresh) {
    const saved = await redis(["GET", SJ_KEY]);
    if (saved) return JSON.parse(saved);
  }
  const history = [];
  TEST_TURNS.forEach(([u, a]) => history.push({ role: "user", content: u }, { role: "assistant", content: a }));
  const fake = {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    send(o) { this.body = o; return this; },
    setHeader() {},
  };
  await summaryHandler({ method: "POST", body: { profile: TEST_PROFILE, history } }, fake);
  if (fake.statusCode !== 200 || !fake.body || fake.body.error) throw new Error("summary failed: " + JSON.stringify(fake.body).slice(0, 300));
  await redis(["SET", SJ_KEY, JSON.stringify(fake.body), "EX", 86400]);
  return fake.body;
}

export const saveOut = (tag, o) => redis(["SET", OUT_KEY(tag), JSON.stringify(o), "EX", 86400]);
export const loadOut = async (tag) => JSON.parse((await redis(["GET", OUT_KEY(tag)])) || "null");

export function captureRes() {
  return { out: "", destroyed: false, headersSent: false, statusCode: 200, write(s) { this.out += s; return true; }, end() {}, setHeader() {}, flushHeaders() {} };
}
