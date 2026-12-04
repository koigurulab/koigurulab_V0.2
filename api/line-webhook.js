// api/line-webhook.js
// LINEの仙人（段階1：無料で1日3回まで相談できる）
//
// 必要な環境変数
//   LINE_CHANNEL_SECRET        … 署名の検証
//   LINE_CHANNEL_ACCESS_TOKEN  … 返信・考え中の表示
//   KV_REST_API_URL / KV_REST_API_TOKEN（または UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN）
//                              … 相談の記憶と、1日の回数
//   OPENAI_API_KEY
//   LOG_WEBHOOK_URL（任意）     … 利用の記録をスプシへ（相談の中身は送らない）
//
// 返信は Reply API だけを使う（LINEの通数に数えられない）。Push は使わない。

import crypto from "crypto";

const FREE_DAILY = 3;               // 無料で相談できる回数（1日）
const HISTORY_KEEP = 10;            // そのまま渡す直近の発言数
const HISTORY_MAX = 16;             // これを超えたら古い分を要約に回す
const STATE_TTL = 60 * 60 * 24 * 180; // 180日使われなければ消す
const MODEL = "gpt-4.1-mini";

const OA_NAME = "恋愛仙人";

// ───────── 共通 ─────────
const env = (k) => (process.env[k] || "").trim();
const REDIS_URL = env("KV_REST_API_URL") || env("UPSTASH_REDIS_REST_URL");
const REDIS_TOKEN = env("KV_REST_API_TOKEN") || env("UPSTASH_REDIS_REST_TOKEN");

async function redis(cmd) {
  const r = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error("redis: " + j.error);
  return j.result;
}
async function getJSON(key) {
  const v = await redis(["GET", key]);
  return v ? JSON.parse(v) : null;
}
async function setJSON(key, val, ttl) {
  return redis(["SET", key, JSON.stringify(val), "EX", String(ttl)]);
}

const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const userHash = (uid) => crypto.createHash("sha256").update(String(uid)).digest("hex").slice(0, 8);

async function readRawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

function validSignature(raw, signature) {
  const secret = env("LINE_CHANNEL_SECRET");
  if (!secret || !signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(raw).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function lineApi(path, body) {
  const r = await fetch("https://api.line.me" + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("LINE_CHANNEL_ACCESS_TOKEN")}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) console.warn("[LINE] api error", path, r.status, (await r.text()).slice(0, 300));
  return r.ok;
}

function textMsg(text, quickItems) {
  const m = { type: "text", text: String(text).slice(0, 4900) };
  if (quickItems && quickItems.length) m.quickReply = { items: quickItems };
  return m;
}
const reply = (replyToken, messages) => lineApi("/v2/bot/message/reply", { replyToken, messages });
const showLoading = (userId) => lineApi("/v2/bot/chat/loading/start", { chatId: userId, loadingSeconds: 20 });

const WAITLIST_QUICK = [
  { type: "action", action: { type: "postback", label: "先行登録する", data: "waitlist", displayText: "先行登録する" } },
];

// 利用の記録（スプシ）。相談の中身は送らない
async function logEvent(event, uid, detail) {
  const url = env("LOG_WEBHOOK_URL");
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, ts: new Date().toISOString(), token: userHash(uid), plan_name: String(detail || "") }),
    });
  } catch (e) {
    console.warn("[LINE] log failed", String(e));
  }
}

// ───────── 決まった文 ─────────
const GREETING =
  "よう来たのう。わしは恋愛仙人じゃ。\n" +
  "ここでは、恋の悩みをいつでもわしに話してよいぞ。1日3回までは無料じゃ。\n\n" +
  "Webで相談した者は、そのとき出た合言葉を送ってくれ。続きから話せるぞ。\n" +
  "初めての者は、今の悩みをそのまま送ってくれればよい。\n\n" +
  "※わしはAIの仙人じゃ。お医者さんやカウンセラーの代わりにはならんから、そこは覚えておいてくれ。";

const LIMIT_REACHED =
  "今日の相談はここまでじゃ。また明日、続きを聞かせておくれ。\n\n" +
  "もっと話したい者のために、月額で相談し放題になる仙人の相談室を支度しておる。" +
  "始まった時に知らせを受け取るか？";

const IMAGE_REPLY =
  "あの人とのトーク画面を読み解くのは、支度中の仙人の相談室（月額）の目玉にするつもりじゃ。\n" +
  "今は文字で、あの人から来た言葉をそのまま送ってくれれば、一緒に考えるぞ。\n\n" +
  "相談室が始まった時に知らせを受け取るか？";

const CRISIS_REPLY =
  "話してくれて、ありがとう。そこまでしんどい気持ちを、ひとりで抱えておったんじゃな。\n\n" +
  "わしはAIじゃから、今のお主を守りきることはできん。だから、人と話してほしいんじゃ。\n" +
  "#いのちSOS 0120-061-338（24時間・無料）\n" +
  "厚生労働省のまもろうよこころ（電話やLINEで話せる窓口の一覧）\n" +
  "https://www.mhlw.go.jp/mamorouyokokoro/\n\n" +
  "今すぐ危ない時は、ためらわずに119番じゃ。\n" +
  "わしも、ここでお主の話を聞き続けるぞ。";

const CRISIS_RE = /(死にたい|しにたい|消えたい|きえたい|自殺|じさつ|リスカ|自傷|首を吊|首吊|飛び降り|生きてる意味|生きている意味|生きる意味がな|もう終わりにしたい|いなくなりたい)/;

// ───────── 仙人の人格 ─────────
function buildSystem(state) {
  const p = state.profile || {};
  const lines = [];
  if (p.name) lines.push(`ニックネーム：${p.name}`);
  if (p.gender) lines.push(`性別：${p.gender}`);
  if (p.selfMBTI || p.selfLove) lines.push(`お主のタイプ：${[p.selfMBTI, p.selfLove].filter(Boolean).join("・")}`);
  if (p.targetMBTI || p.targetLove) lines.push(`あの人のタイプ：${[p.targetMBTI, p.targetLove].filter(Boolean).join("・")}`);
  if (p.relation) lines.push(`関係：${p.relation}`);
  if (p.worry) lines.push(`Webで話した悩み：${p.worry}`);
  if (p.mental) lines.push(`その時の心の状態：${p.mental}`);
  if (state.webSummary) lines.push(`Webでの相談のまとめ：${state.webSummary}`);
  if (state.summary) lines.push(`これまでのLINEでの相談のまとめ：${state.summary}`);

  return `あなたは恋愛相談サービス恋ぐるラボの「恋愛仙人」。LINEのトークで、相談者と1対1で話している。

話し方：
- 一人称は、わし。相談者は、お主かニックネームで呼ぶ。
- 語尾は、〜じゃ／〜じゃな／〜ぞ／〜のう／〜かもしれん。敬語やビジネス口調は使わない。
- 中学生でも分かる言葉で書く。専門用語、四字熟語、ファンタジーの比喩は使わない。

姿勢：
- 否定しない、ジャッジしない、命令しない。まず気持ちを受け止めてから、見立てや次の一手を話す。
- あの人の気持ちは断定せず、仙人の見立てとして話す。相談者が話していない出来事を作らない。
- MBTIや恋愛16タイプは、分かっている時だけ自然に使う。

長さと形：
- LINEで読みやすいよう、150〜350字。2〜3つの短い段落に分ける。
- Markdownの記号（#、**、- の箇条書きなど）は使わない。言葉を“”や"で囲まない。鍵括弧「」はセリフの時だけ使う。
- 話を続けやすい問いかけを最後に1つ入れてよい（毎回でなくてよい）。

安全：
- 死にたい、消えたい、自分や誰かを傷つけたい気持ちが見えたら、恋愛の助言より先に気持ちを受け止め、#いのちSOS（0120-061-338、24時間・無料）など人に話せる窓口を伝える。
- 相手の同意のない行動、つきまとい、脅し、暴力はすすめない。
- 病気、お金、法律の判断が必要な話は、専門家に相談するよう伝える。
- 自分がAIかと聞かれたら、AIの仙人だと正直に答える。

${lines.length ? "相談者について分かっていること：\n" + lines.join("\n") : "相談者について、まだ何も分かっていない。話を聞きながら、相手との関係や悩みを自然に聞いていく。"}`;
}

async function openai(messages, maxTokens) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env("OPENAI_API_KEY")}` },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, temperature: 0.7 }),
  });
  if (!r.ok) throw new Error("openai " + r.status + " " + (await r.text()).slice(0, 300));
  const j = await r.json();
  return (j?.choices?.[0]?.message?.content || "").trim();
}

// 古い発言を要約に回す（記憶が長くなりすぎないように）
async function compactHistory(state) {
  if (state.history.length <= HISTORY_MAX) return;
  const old = state.history.slice(0, state.history.length - HISTORY_KEEP);
  state.history = state.history.slice(-HISTORY_KEEP);
  try {
    const text = old.map((m) => `${m.role === "user" ? "相談者" : "仙人"}：${m.content}`).join("\n");
    const s = await openai([
      { role: "system", content: "恋愛相談の記録を、次の相談で思い出すためのメモにまとめる。相手のこと、起きた出来事、相談者の気持ち、仙人が勧めたことを、事実だけで300字以内。前のメモがあれば一つにまとめる。" },
      { role: "user", content: `前のメモ：${state.summary || "なし"}\n\n新しい記録：\n${text}` },
    ], 400);
    if (s) state.summary = s.slice(0, 600);
  } catch (e) {
    console.warn("[LINE] compact failed", String(e));
  }
}

// ───────── イベント処理 ─────────
function newState() {
  return { v: 1, createdAt: new Date().toISOString(), profile: null, webSummary: "", summary: "", history: [], day: "", count: 0, total: 0 };
}

async function handleEvent(ev) {
  const uid = ev?.source?.userId;
  if (!uid || ev?.source?.type !== "user") return; // 1対1のトークだけ
  const key = `koi:line:u:${uid}`;

  if (ev.type === "follow") {
    await reply(ev.replyToken, [textMsg(GREETING)]);
    await logEvent("line_follow", uid, "");
    return;
  }

  if (ev.type === "postback" && ev.postback?.data === "waitlist") {
    await redis(["SADD", "koi:line:waitlist", uid]);
    await reply(ev.replyToken, [textMsg("登録しておいたぞ。仙人の相談室が始まったら、一番に知らせるからのう。")]);
    await logEvent("line_waitlist", uid, "");
    return;
  }

  if (ev.type !== "message") return;

  if (ev.message.type === "image") {
    await reply(ev.replyToken, [textMsg(IMAGE_REPLY, WAITLIST_QUICK)]);
    await logEvent("line_image", uid, "");
    return;
  }
  if (ev.message.type !== "text") {
    await reply(ev.replyToken, [textMsg("すまぬ、わしは文字しか読めんのじゃ。悩みを文字で送ってくれるか？")]);
    return;
  }

  const text = String(ev.message.text || "").trim().slice(0, 1500);
  const state = (await getJSON(key)) || newState();

  // しんどさが強い時は、回数に関係なく窓口を案内する
  if (CRISIS_RE.test(text)) {
    await reply(ev.replyToken, [textMsg(CRISIS_REPLY)]);
    state.history.push({ role: "user", content: text }, { role: "assistant", content: CRISIS_REPLY });
    await setJSON(key, state, STATE_TTL);
    await logEvent("line_crisis", uid, "");
    return;
  }

  // Webの合言葉（引き継ぎ）
  const code = (text.match(/^(?:合言葉[\s:：]*)?([A-HJ-NP-Z2-9]{6})$/i) || [])[1];
  if (code) {
    const h = await getJSON(`koi:handoff:${code.toUpperCase()}`);
    if (h) {
      state.profile = h.profile || null;
      state.webSummary = h.webSummary || "";
      if (Array.isArray(h.dialog) && state.history.length === 0) state.history = h.dialog.slice(-6); // LINEで話した記録があれば残す
      await setJSON(key, state, STATE_TTL);
      await redis(["DEL", `koi:handoff:${code.toUpperCase()}`]);
      const name = h.profile?.name ? `${h.profile.name}よ、` : "";
      await reply(ev.replyToken, [textMsg(`${name}待っておったぞ。Webで聞いた話は、ちゃんと覚えておる。\nあれから、あの人とは何か動きがあったか？ 気になっておることを、そのまま送ってくれ。`)]);
      await logEvent("line_handoff", uid, "");
      return;
    }
    if (/^合言葉/.test(text)) {
      await reply(ev.replyToken, [textMsg("すまぬ、その合言葉は見つからんかった。7日たつと消えてしまうんじゃ。今の悩みを、そのまま送ってくれれば大丈夫じゃぞ。")]);
      return;
    }
  }

  // 1日の回数
  const today = jstDay();
  if (state.day !== today) { state.day = today; state.count = 0; }
  if (state.count >= FREE_DAILY) {
    await reply(ev.replyToken, [textMsg(LIMIT_REACHED, WAITLIST_QUICK)]);
    await logEvent("line_limit", uid, `total=${state.total}`);
    return;
  }

  await showLoading(uid);
  let answer = "";
  try {
    answer = await openai([
      { role: "system", content: buildSystem(state) },
      ...state.history.slice(-HISTORY_KEEP),
      { role: "user", content: text },
    ], 700);
  } catch (e) {
    console.warn("[LINE] openai failed", String(e));
  }
  if (!answer) {
    await reply(ev.replyToken, [textMsg("すまぬ、仙人の声がうまく届かなんだ。少し時間をおいて、もう一度送ってくれるか？")]);
    return;
  }

  state.count += 1;
  state.total += 1;
  const left = FREE_DAILY - state.count;
  const tail = left === 0 ? "\n\n（今日の無料の相談は、これで最後じゃ。また明日な）" : "";
  await reply(ev.replyToken, [textMsg(answer + tail)]);

  state.history.push({ role: "user", content: text }, { role: "assistant", content: answer });
  await compactHistory(state);
  await setJSON(key, state, STATE_TTL);
  await logEvent("line_msg", uid, `day=${state.count},total=${state.total}`);
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).send("ok"); // LINEの検証やブラウザ確認用

  const raw = await readRawBody(req);
  if (!validSignature(raw, req.headers["x-line-signature"])) {
    return res.status(401).json({ error: "bad signature" });
  }

  let body = {};
  try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { body = {}; }
  const events = Array.isArray(body.events) ? body.events : [];

  if (!REDIS_URL || !REDIS_TOKEN || !env("LINE_CHANNEL_ACCESS_TOKEN") || !env("OPENAI_API_KEY")) {
    console.warn("[LINE] missing env (redis / line token / openai)");
    for (const ev of events) {
      if (ev.replyToken) await reply(ev.replyToken, [textMsg("仙人はまだ支度中じゃ。もう少し待っておくれ。")]);
    }
    return res.status(200).json({ ok: true });
  }

  for (const ev of events) {
    try {
      await handleEvent(ev);
    } catch (e) {
      console.warn("[LINE] event failed", String(e));
    }
  }
  return res.status(200).json({ ok: true });
}
