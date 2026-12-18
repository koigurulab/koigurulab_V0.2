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
//   LINE_UNLIMITED_HASHES（任意）… 回数の上限をかけない人（スプシの token 列の8文字をカンマ区切り。調整・テスト用）
//   STRIPE_PRICE_ID_LINE_SUB（任意）… 月額（仙人の相談室）のStripe価格ID。入っていれば月額を案内し、無ければ先行登録のまま
//   LINE_LAUNCH_NOTICE（任意）… "1" の間だけ、先行登録した人への開始のお知らせ（GET ?notify=waitlist）を送れる。1人に1回だけ。
//                               友だち全員への送信の下見（GET ?notify=all&dry=1：友だち数と今月の残り通数）もこの間だけ
//   LINE_BROADCAST_NOTICE（任意）… "1" の間だけ、友だち全員へ相談室のお知らせ（GET ?notify=all）を送れる。1回だけ
//   LINE_REPORT_SAVE（任意）… "1" で友だち追加の挨拶を新しい形（合言葉でレポートを届ける・MBTIは聞かない）にする。
//                             空の間は、LINE_UNLIMITED_HASHES の人（オーナーのテスト用）だけが新しい挨拶になる。
//                             合言葉でレポートを届ける動きは、Webからレポートつきの合言葉が来た時だけ動くので、この設定とは関係ない
//
// 返信は Reply API だけを使う（LINEの通数に数えられない）。Push は使わない。
// スクショ（画像）は読み解きに使うだけで保存しない。

import crypto from "crypto";

const FREE_DAILY = 3;               // 無料で相談できる回数（1日）。スクショの読み解きも1回に数える
const HISTORY_KEEP = 10;            // そのまま渡す直近の発言数
const HISTORY_MAX = 16;             // これを超えたら古い分を要約に回す
const STATE_TTL = 60 * 60 * 24 * 180; // 180日使われなければ消す
// モデルは環境変数で差し替えられる（gpt-4.1 / gpt-4.1-mini は2027/1/14にAPIで提供終了）
//   LINE_REPLY_MODEL / LINE_REPLY_EFFORT     … 仙人の返事（既定 gpt-6-luna / low）
//   LINE_READ_MODEL / LINE_READ_EFFORT       … 読み解き（スクショ・貼り付け）（既定 gpt-6.1-terra / low）
//   LINE_SUMMARY_MODEL / LINE_SUMMARY_EFFORT … 古い発言の要約（既定 gpt-6-luna / none）
//   推論レベル：none / low / medium / high / xhigh / max（推論モデルのみ。モデルにより使える値が違う）
const envv = (k, d) => (process.env[k] || "").trim() || d;
const REPLY_MODEL = envv("LINE_REPLY_MODEL", "gpt-6-luna");
const REPLY_EFFORT = envv("LINE_REPLY_EFFORT", /^(gpt-5|gpt-6|o\d)/.test(REPLY_MODEL) ? "low" : "");
// 読み解きだけ上のモデル：2026/12/4の比較で、luna はスクショの文脈（もう返信済みか等）を読み落とした
const READ_MODEL = envv("LINE_READ_MODEL", "gpt-6.1-terra");
const READ_EFFORT = envv("LINE_READ_EFFORT", /^(gpt-5|gpt-6|o\d)/.test(READ_MODEL) ? "low" : "");
const SUMMARY_MODEL = envv("LINE_SUMMARY_MODEL", "gpt-6-luna");
const SUMMARY_EFFORT = envv("LINE_SUMMARY_EFFORT", /^(gpt-5|gpt-6|o\d)/.test(SUMMARY_MODEL) ? "none" : "");

// モデルごとにChat Completionsへ渡すパラメータを変える
//   推論モデル（gpt-5 / gpt-6 / o系）：max_completion_tokens（推論の分も含む）と reasoning_effort。temperature は渡さない
//   それ以外（gpt-4.1 など）：max_tokens と temperature
const REASONING_RE = /^(gpt-5|gpt-6|o\d)/;
const REASONING_ROOM = 4000; // 推論に使ってよい分（推論レベルが none 以外の時に足す）
export function chatParams(model, effort, maxOut) {
  if (REASONING_RE.test(model)) {
    const p = { max_completion_tokens: !effort || effort === "none" ? maxOut : maxOut + REASONING_ROOM };
    if (effort) p.reasoning_effort = effort;
    return p;
  }
  return { max_tokens: maxOut, temperature: 0.7 };
}

// Chat Completions を呼ぶ。推論レベルがそのモデルで使えない時（例：gpt-6.2-sol は none 不可）は、low にして1回だけやり直す
export async function chatCompletion(body) {
  const call = (b) => fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env("OPENAI_API_KEY")}` },
    body: JSON.stringify(b),
  });
  let r = await call(body);
  if (r.status === 400 && body.reasoning_effort && body.reasoning_effort !== "low") {
    const t = await r.text();
    if (!/reasoning/i.test(t)) throw new Error("openai 400 " + t.slice(0, 300));
    console.warn("[LINE] reasoning_effort not supported, retry with low", body.model, body.reasoning_effort);
    const extra = body.reasoning_effort === "none" ? REASONING_ROOM : 0;
    r = await call({ ...body, reasoning_effort: "low", max_completion_tokens: (body.max_completion_tokens || 1000) + extra });
  }
  if (!r.ok) throw new Error("openai " + r.status + " " + (await r.text()).slice(0, 300));
  return r.json();
}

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

// ───────── 月額（仙人の相談室） ─────────
// 決済は Stripe Checkout（月額）。Webhook は使わず、相談が来た時に Stripe に問い合わせて契約の状態を確かめる
//   申し込み：Checkout Session を作り、短いリンク（/api/line-sub?t=…）で渡す → 支払いが終われば session が complete になる
//   確認：state.sub.cs（申し込み中）→ subscription を取り出す。以後は6時間ごとに subscription の状態を見直す
//   解約：「解約」と送ると、Stripe のカスタマーポータル（解約・支払い方法の変更）へのリンクを返す
const SUB_DAILY = 30;                      // LINEのお試し（カードなし）の1日の上限（スクショの読み解きも1回）
// 会員（2026/12/14〜 オーナー決定）：1日の上限なし・契約の1か月（更新日から次の更新日まで）で1,500回。超えたら更新日まで1日3回
const SUB_MONTHLY = 1500;
const SUB_MONTHLY_LABEL = "1,500回";
const SUB_TALK = "1日の回数を気にせず話せる（月1,500回まで）";
const SUB_REST_AT = 50;                    // 会員がその日50回話したら、止めずに「少し休もう」と一言だけ添える
const SUB_NOTICE_LEFT = [300, 50];         // 残りがこの回数になったら知らせる
const SUB_PRICE_LABEL = "月額980円（税込）";
const SUB_RECHECK_MS = 6 * 3600e3;         // 契約の状態を見直す間隔
const SUB_OK = new Set(["active", "trialing", "past_due"]); // past_due は Stripe が再請求している間なので使えるままにする
const APP_URL = (env("NEXT_PUBLIC_APP_URL") || "https://koigurulab-v0-2.vercel.app").replace(/\/+$/, "");
const subEnabled = () => !!(env("STRIPE_PRICE_ID_LINE_SUB") && env("STRIPE_SECRET_KEY"));
const subActive = (state) => !!(state.sub?.id && SUB_OK.has(state.sub.status));
// 無料のお試し：はじめての人だけ3日間（7日もあると恋はけっこう動いてしまうので3日）。一度でもお試しを使った人・入った人は koi:line:sub_trialed に入れ、2回目からはお試しなし
// 2026/12/10〜 お試しはLINEの中でボタン1つで始める（カードも申し込みの画面もいらない）。3日間は1日30回、終わったら1日3回に戻るだけでお金はかからない。
// 続けたい人は、お試しのあとに Stripe で申し込む（申し込み画面にはお試しをつけない）。
const SUB_TRIAL_DAYS = 3;
const TRIALED_KEY = "koi:line:sub_trialed";
async function trialEligible(uid, state) {
  if (state?.ltrial) return false;
  try { return Number(await redis(["SISMEMBER", TRIALED_KEY, userHash(uid)])) !== 1; } catch { return false; }
}
const ltrialActive = (state) => !!(state.ltrial && Number(state.ltrial.end) > Date.now());
// 申し込み画面のお試し（カード登録つき・3日間無料、2026/12/14〜 オーナー決定）。相談室に入ったことのない人に1回だけ
// 入った人（お試しでも）は koi:line:sub_cardtrialed に入れる。無料の最後の日の前に、LINEで正直に知らせる（remindCron）
const CARD_TRIALED_KEY = "koi:line:sub_cardtrialed";
async function cardTrialEligible(uid, state) {
  if (subActive(state)) return false;
  try { return Number(await redis(["SISMEMBER", CARD_TRIALED_KEY, userHash(uid)])) !== 1; } catch { return false; }
}
// 初月480円（2026/12/17 オーナー決定）：LINEのお試しを終えた人で、相談室に入ったことのない人だけ、申し込み画面に Stripe のクーポン（500円引き、
// duration=repeating・1か月。カードつき3日無料の0円の請求で使い切られないように once にしない）を付ける。STRIPE_COUPON_LINE_FIRST が空なら付けない
const FIRST_PRICE = 480;
const firstCoupon = () => env("STRIPE_COUPON_LINE_FIRST");
async function firstDiscountEligible(uid, state) {
  if (!firstCoupon() || !state.ltrial || Number(state.ltrial.end) > Date.now()) return false;
  return cardTrialEligible(uid, state);
}
// 無料のあとに払う金額の言い方（初月480円の人とそれ以外）
const afterPrice = (first) => (first ? `初月${FIRST_PRICE}円（2か月目から月額980円）` : "月額980円");
// お試しの終わりを知らせる相手の一覧（l=LINEのお試し、c=カードつきのお試し）。値はユーザーID、点数は終わる時刻
const REMIND_KEYS = { l: "koi:line:remind:l", c: "koi:line:remind:c" };
async function remindIndex(type, uid, end) {
  try { await redis(["ZADD", REMIND_KEYS[type], String(Math.round(Number(end))), uid]); } catch { /* 次の相談でまた入れる */ }
}
const TRIAL_REASON = "7日もあったら、恋はけっこう動いてしまうからのう。お試しは3日にしたんじゃ。";
function subTerms(trial, first = false) {
  const firstNote = first ? "LINEのお試しを終えた方の特典として、初月分は" + FIRST_PRICE + "円（税込）、2か月目からは毎月980円（税込）です。" : "";
  const head = trial
    ? "【定期購入（月額）について】はじめの" + SUB_TRIAL_DAYS + "日間は無料です（初めての方のみ）。無料の期間中に解約すれば、料金はかかりません。" + firstNote +
      "解約しなければ、お申し込みから" + SUB_TRIAL_DAYS + "日後に初月分の" + (first ? FIRST_PRICE : 980) + "円（税込）をお支払いいただき、以後は毎月その日に980円（税込）で自動で更新されます。" +
      "無料の期間が終わる前に、LINEでお知らせします。"
    : first
      ? "【定期購入（月額）について】" + firstNote + "お申し込み日に初月分をお支払いいただき、以後は毎月その日に980円（税込）で自動で更新されます。"
      : "【定期購入（月額）について】毎月自動で更新され、お申し込み日と同じ日に毎月980円（税込）をお支払いいただきます。";
  return head +
    "最低契約期間はなく、いつでも解約できます。解約すると、お支払い済みの期間の終わりまで使え、次の更新から請求は止まります（日割りの返金はありません）。" +
    "解約は、LINEで「解約」と送ると届く手続き画面から行えます。詳しくは " + APP_URL.replace(/^https?:\/\//, "") + "/tokushoho.html をご覧ください。";
}
const fmtDay = (ms) => { const d = new Date(ms + 9 * 3600e3); return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`; };
const fmtDayTime = (ms) => { const d = new Date(ms + 9 * 3600e3); return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日の${d.getUTCHours()}時ごろ`; };
const isTrialing = (state) => state.sub?.status === "trialing" && Number(state.sub.periodEnd) > 0;
function subWelcome(state) {
  const trial = isTrialing(state)
    ? "\n\nはじめの" + SUB_TRIAL_DAYS + "日間は無料じゃ。" + fmtDayTime(state.sub.periodEnd) + "までに解約の手続きを終えれば、料金はかからん。そのまま続ければ、そこから" + afterPrice(state.sub.first) + "になるぞ。終わる前に、わしから知らせるからのう。"
    : "";
  return "相談室に入ってくれたんじゃな。ありがとうのう。\n" +
    "今日から、" + SUB_TALK + "。あの人とのトーク画面のスクショも、そのまま送ってくれ。" +
    trial + "\n\n解約したい時は「解約」と送ってくれれば、手続きの画面を出すからのう。";
}
const SUB_DONE_RE = /(入った|入りました|はいった|申し込|申込|登録し|払った|支払|入会)/;
const PLAN_RE = /^(解約|退会|プラン|相談室|サブスク|月額)(したい|します|する|の?方法|について|を?見る|を?見てみる)?[。！!？?\s]*$/;

function flattenParams(obj, prefix = "", out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === "") continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") flattenParams(v, key, out);
    else out.push([key, String(v)]);
  }
  return out;
}

async function stripeApi(method, path, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const form = params ? new URLSearchParams(flattenParams(params)).toString() : "";
    const r = await fetch("https://api.stripe.com/v1" + path + (method === "GET" && form ? "?" + form : ""), {
      method,
      headers: {
        Authorization: `Bearer ${env("STRIPE_SECRET_KEY")}`,
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body: method === "POST" ? form : undefined,
      signal: ctrl.signal,
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`stripe ${r.status} ${j?.error?.message || ""}`.trim());
    return j;
  } finally {
    clearTimeout(timer);
  }
}
const idOf = (v) => (typeof v === "string" ? v : v?.id || "");

// 契約の状態を Stripe に確かめる。戻り値：activated（今回入った）／ended（今回切れた）／""（変わらず）
async function refreshSub(state, uid) {
  const s = state.sub;
  if (!s || !env("STRIPE_SECRET_KEY")) return "";
  const before = subActive(state);
  try {
    if (s.cs && !s.id) {
      const cs = await stripeApi("GET", `/checkout/sessions/${encodeURIComponent(s.cs)}`);
      if (cs.status === "complete" && cs.subscription) {
        s.id = idOf(cs.subscription);
        s.customer = idOf(cs.customer) || s.customer;
        s.checkedAt = 0;
        delete s.cs;
      } else if (cs.status === "expired") {
        delete s.cs;
      }
    }
    if (s.id && Date.now() - (s.checkedAt || 0) > SUB_RECHECK_MS) {
      const sub = await stripeApi("GET", `/subscriptions/${encodeURIComponent(s.id)}`);
      s.status = sub.status;
      s.customer = s.customer || idOf(sub.customer);
      const end = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? 0;
      s.periodEnd = Number(end) * 1000;
      s.cancelAtEnd = !!sub.cancel_at_period_end;
      s.checkedAt = Date.now();
    }
  } catch (e) {
    console.warn("[LINE] stripe check failed", String(e));
    return "";
  }
  const after = subActive(state);
  if (!before && after) {
    try { await redis(["SADD", TRIALED_KEY, userHash(uid)]); } catch { /* 記録できなくても続ける */ }
    try { await redis(["SADD", CARD_TRIALED_KEY, userHash(uid)]); } catch { /* 同上 */ }
    if (s.status === "trialing" && s.periodEnd) await remindIndex("c", uid, s.periodEnd);
    await logEvent("line_sub_active", uid, s.status === "trialing" ? "trial=1" : "");
    return "activated";
  }
  if (before && !after) { await logEvent("line_sub_end", uid, `status=${s.status || ""}`); return "ended"; }
  return "";
}

// 申し込みのリンクを作る（Checkout Session を作り、短いリンクで渡す。LINEのボタンはURLの長さに上限があるため）
async function createSubLink(state, uid) {
  const h = userHash(uid);
  const old = state.sub || {};
  const trial = await cardTrialEligible(uid, state); // はじめての人は、カード登録つきで3日間無料（2026/12/14〜）
  const first = await firstDiscountEligible(uid, state); // LINEのお試しを終えた人は初月480円（2026/12/17〜）
  if (old.cs && old.link && !!old.trial === trial && !!old.first === first && Date.now() - (old.linkAt || 0) < 20 * 3600e3) return old.link; // 同じ日のうちは同じリンクを使い回す
  if (old.cs) {
    // 前の申し込み画面は閉じておく（2つの画面から二重に申し込まれないように）
    try { await stripeApi("POST", `/checkout/sessions/${encodeURIComponent(old.cs)}/expire`); } catch { /* もう閉じている */ }
  }
  const params = {
    mode: "subscription",
    line_items: { 0: { price: env("STRIPE_PRICE_ID_LINE_SUB"), quantity: 1 } },
    client_reference_id: `line_${h}`,
    metadata: { source: "line_sub", line_uid_hash: h },
    subscription_data: { metadata: { source: "line_sub", line_uid_hash: h }, trial_period_days: trial ? SUB_TRIAL_DAYS : undefined },
    payment_method_collection: "always", // 申し込む時はカードを登録してもらう（3日間無料の時も）
    success_url: `${APP_URL}/line-sub.html?done=1${trial ? "&trial=1" : ""}`,
    cancel_url: `${APP_URL}/line-sub.html?cancel=1`,
    locale: "ja",
    custom_text: { submit: { message: subTerms(trial, first) } },
  };
  if (first) params.discounts = { 0: { coupon: firstCoupon() } };
  if (state.sub?.customer) params.customer = state.sub.customer;
  const cs = await stripeApi("POST", "/checkout/sessions", params);
  const t = crypto.randomBytes(9).toString("base64url");
  // h は申し込み画面を開いた記録（line_sub_open）に使う
  await redis(["SET", `koi:subgo:${t}`, JSON.stringify({ u: cs.url, h }), "EX", String(60 * 60 * 23)]);
  const link = `${APP_URL}/api/line-sub?t=${t}`;
  state.sub = { customer: old.customer || "", cs: cs.id, link, linkAt: Date.now(), trial, ...(first ? { first: true } : {}) };
  return link;
}

// 申し込んだのに記録が見当たらない時の保険：Stripe で、この人のハッシュがついた契約を探す
async function findSubByHash(state, uid) {
  try {
    const q = `metadata['line_uid_hash']:'${userHash(uid)}'`;
    const r = await stripeApi("GET", "/subscriptions/search", { query: q, limit: 5 });
    const hit = (r.data || []).find((x) => SUB_OK.has(x.status));
    if (!hit) return false;
    state.sub = { customer: idOf(hit.customer), id: hit.id, checkedAt: 0 };
    return true;
  } catch (e) {
    console.warn("[LINE] stripe search failed", String(e));
    return false;
  }
}

// 申し込みの案内（Flex）。条件（金額・自動更新・解約）はボタンの前に必ず見せる
function subOfferMessage(url, trial = false, first = false) {
  const firstLine = { type: "text", text: `お試しを終えたお主は、初月${FIRST_PRICE}円（税込）。2か月目から${SUB_PRICE_LABEL}`, size: "sm", wrap: true, color: "#e45454" };
  const priceLines = trial
    ? [
        { type: "text", text: `はじめの${SUB_TRIAL_DAYS}日間は無料`, weight: "bold", size: "md", color: "#e45454" },
        first ? firstLine : { type: "text", text: `そのあとは${SUB_PRICE_LABEL}`, size: "sm", color: "#e45454" },
      ]
    : first
      ? [{ type: "text", text: `初月${FIRST_PRICE}円（税込）`, weight: "bold", size: "md", color: "#e45454" }, { type: "text", text: `2か月目から${SUB_PRICE_LABEL}`, size: "sm", color: "#e45454" }]
      : [{ type: "text", text: SUB_PRICE_LABEL, weight: "bold", size: "md", color: "#e45454" }];
  const bullets = `・${SUB_TALK}（スクショの読み解きも）\n・話した中身は覚えておる\n` +
    (trial ? `・${SUB_TRIAL_DAYS}日のうちに解約の手続きを終えれば、料金はかからん。終わる前に、わしから知らせる\n` : "") +
    "・毎月自動で更新。いつでも解約でき、次の更新から請求は止まる（日割りの返金はなし）";
  return {
    type: "flex",
    altText: trial ? `仙人の相談室（はじめの${SUB_TRIAL_DAYS}日間無料）のご案内` : first ? `仙人の相談室（初月${FIRST_PRICE}円）のご案内` : `仙人の相談室（${SUB_PRICE_LABEL}）のご案内`,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", spacing: "md",
        contents: [
          { type: "text", text: "仙人の相談室", weight: "bold", size: "lg" },
          ...priceLines,
          { type: "text", wrap: true, size: "sm", text: bullets },
          ...(trial ? [{ type: "text", wrap: true, size: "xs", text: TRIAL_REASON }] : []),
          { type: "text", wrap: true, size: "xs", color: "#6b7280",
            text: "申し込んだら、このトークに戻って話しかけてくれ。解約したい時は「解約」と送ってくれれば、手続きの画面を出すぞ。" },
        ],
      },
      footer: {
        type: "box", layout: "vertical", spacing: "sm",
        contents: [
          { type: "button", style: "primary", color: "#f97373", action: { type: "uri", label: trial ? `${SUB_TRIAL_DAYS}日間無料で試す` : first ? `申し込む（初月${FIRST_PRICE}円）` : `申し込む（${SUB_PRICE_LABEL.replace("（税込）", "")}）`, uri: url } },
          { type: "button", style: "link", height: "sm", action: { type: "uri", label: "特定商取引法に基づく表記", uri: `${APP_URL}/tokushoho.html` } },
        ],
      },
    },
  };
}

const SUB_QUICK = [
  { type: "action", action: { type: "postback", label: "相談室を見てみる", data: "subscribe", displayText: "相談室を見てみる" } },
];

// ───────── LINEの中のお試し（2026/12/10〜） ─────────
function trialOfferMessage() {
  const bullets = `・${SUB_TRIAL_DAYS}日間、1日${SUB_DAILY}回まで相談できる（スクショの読み解きも）\n` +
    "・カードの登録も、申し込みの画面もいらん\n" +
    `・${SUB_TRIAL_DAYS}日たったら、元の1日${FREE_DAILY}回に戻るだけ。お金がかかることはない`;
  return {
    type: "flex",
    altText: `仙人の相談室を${SUB_TRIAL_DAYS}日間、無料で試せるぞ`,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", spacing: "md",
        contents: [
          { type: "text", text: "仙人の相談室", weight: "bold", size: "lg" },
          { type: "text", text: `${SUB_TRIAL_DAYS}日間、無料で試せる`, weight: "bold", size: "md", color: "#e45454" },
          { type: "text", wrap: true, size: "sm", text: bullets },
          { type: "text", wrap: true, size: "xs", text: TRIAL_REASON },
          { type: "text", wrap: true, size: "xs", color: "#6b7280", text: `続けたくなったら、その時に${SUB_PRICE_LABEL}で申し込めばよい。` },
        ],
      },
      footer: {
        type: "box", layout: "vertical", spacing: "sm",
        contents: [
          { type: "button", style: "primary", color: "#f97373", action: { type: "postback", label: `${SUB_TRIAL_DAYS}日間無料で試す`, data: "ltrial", displayText: `${SUB_TRIAL_DAYS}日間無料で試す` } },
          { type: "button", style: "link", height: "sm", action: { type: "uri", label: "特定商取引法に基づく表記", uri: `${APP_URL}/tokushoho.html` } },
        ],
      },
    },
  };
}
async function startTrial(state, uid, from) {
  const now = Date.now();
  state.ltrial = { start: now, end: now + SUB_TRIAL_DAYS * 86400e3 };
  try { await redis(["SADD", TRIALED_KEY, userHash(uid)]); } catch { /* 記録できなくても、state.ltrial があるので2回目は出さない */ }
  await remindIndex("l", uid, state.ltrial.end);
  await logEvent("line_trial_start", uid, `from=${from}`);
}
const trialWelcome = (state) =>
  `お試しを始めたぞ。${fmtDayTime(state.ltrial.end)}まで、1日${SUB_DAILY}回まで話せる。\n` +
  `カードの登録はいらんし、${SUB_TRIAL_DAYS}日たったら元の1日${FREE_DAILY}回に戻るだけじゃ。\n\n` +
  "さあ、続きを聞かせてくれ。あの人とのトーク画面のスクショでもよいぞ。";
const SUBNOW_QUICK = [
  { type: "action", action: { type: "postback", label: "今すぐ申し込む", data: "subnow", displayText: "今すぐ申し込む" } },
];
// お試し中に「相談室」「解約」などと送られた時
async function trialStatusReply(state, uid, text = "") {
  const end = fmtDayTime(state.ltrial.end);
  if (/^(解約|退会)/.test(text)) {
    return [textMsg(`お主は今、相談室の無料のお試し中じゃ。${end}に自動で終わって、そのあとは1日${FREE_DAILY}回の無料に戻るだけ。お金がかかることはないから、安心してくれ。`)];
  }
  const card = await cardTrialEligible(uid, state);
  return [textMsg(
    `お主は今、相談室のお試し中じゃ。${end}まで、1日${SUB_DAILY}回まで話せるぞ。\n\n` +
    `相談室に入れば、${SUB_TALK}。${SUB_PRICE_LABEL}じゃ。\n` +
    (card
      ? `今申し込めば、そこから${SUB_TRIAL_DAYS}日間は無料じゃ（カードの登録が要る。${SUB_TRIAL_DAYS}日のうちに解約の手続きを終えれば、料金はかからん）。`
      : "今申し込むと、その日から月額になるぞ。"),
    SUBNOW_QUICK,
  )];
}
// 相談室の案内：まだお試しを使っていない人にはお試しを、使った人には申し込みを出す
async function offerReply(state, uid, from, leadTrial, leadSub) {
  if (!subActive(state) && !ltrialActive(state) && await trialEligible(uid, state)) {
    await logEvent("line_trial_offer", uid, `from=${from}`);
    return [...(leadTrial ? [textMsg(leadTrial)] : []), trialOfferMessage()];
  }
  return subOfferReply(state, uid, from, leadSub ? () => leadSub : null);
}
// 「解約」「相談室」などと送られた時（回数に数えない）
async function planReply(state, uid, text = "") {
  if (subActive(state) && state.sub.customer) {
    const s = state.sub;
    let when = "";
    if (s.periodEnd && isTrialing(state)) {
      when = s.cancelAtEnd
        ? `${fmtDayTime(s.periodEnd)}まで使えて、そのあとは止まる予定じゃ。料金はかからん。`
        : `無料のお試しは${fmtDayTime(s.periodEnd)}までじゃ。そのまま続ければ、そこから${afterPrice(s.first)}になる。`;
    } else if (s.periodEnd) {
      when = s.cancelAtEnd ? `${fmtDay(s.periodEnd)}まで使えて、そのあとは止まる予定じゃ。` : `次の更新は${fmtDay(s.periodEnd)}じゃ。`;
    }
    s.checkedAt = 0; // 手続きのあとは、次の相談で状態を確かめ直す
    try {
      const ps = await stripeApi("POST", "/billing_portal/sessions", { customer: s.customer, return_url: `${APP_URL}/line-sub.html?portal=1` });
      await logEvent("line_sub_portal", uid, "");
      const confirm = s.cancelAtEnd ? "" : "\n\n解約は、この画面で手続きを終えた時に決まる（「解約」と送っただけでは、まだ止まっておらん）。終えたら、もう一度「解約」と送ってくれ。止まったかどうかを確かめて伝えるぞ。";
      return [textMsg(`お主は今、相談室に入っておるぞ。${when}\n\n解約や支払い方法の変更は、この画面でできる。\n${ps.url}${confirm}\n\n※この画面は短い時間で閉じるので、あとでまた「解約」と送れば出し直すぞ。`)];
    } catch (e) {
      console.warn("[LINE] portal failed", String(e));
      return [textMsg(`お主は今、相談室に入っておるぞ。${when}\n\n今、手続きの画面がうまく出せなんだ。解約したい時は koigurulab@gmail.com に「LINEの相談室を解約したい」と送ってくれ。すぐに止めるからのう。`)];
    }
  }
  if (subActive(state)) {
    return [textMsg("お主は今、相談室に入っておるぞ。解約や支払い方法の変更は、koigurulab@gmail.com に「LINEの相談室について」と送ってくれ。")];
  }
  if (/^(解約|退会)/.test(text)) {
    return [textMsg("お主は今、相談室には入っておらんぞ。お金がかかることはないから、安心してくれ。\n無料の相談は、1日" + FREE_DAILY + "回まで使えるぞ。")];
  }
  const url = await createSubLink(state, uid);
  await logEvent("line_sub_click", uid, `from=command${state.sub?.trial ? ",trial=1" : ""}${state.sub?.first ? ",first=1" : ""}`);
  return [subOfferMessage(url, !!state.sub?.trial, !!state.sub?.first)];
}

// 申し込みの案内を返す（失敗した時は、謝ってから先行登録に回す）
async function subOfferReply(state, uid, from, lead) {
  try {
    const url = await createSubLink(state, uid);
    const trial = !!state.sub?.trial;
    const first = !!state.sub?.first;
    await logEvent("line_sub_click", uid, `from=${from}${trial ? ",trial=1" : ""}${first ? ",first=1" : ""}`);
    return [...(lead ? [textMsg(lead(trial))] : []), subOfferMessage(url, trial, first)];
  } catch (e) {
    console.warn("[LINE] checkout failed", String(e));
    return [textMsg("すまぬ、今、申し込みの画面がうまく作れなんだ。少し時間をおいて「相談室」と送ってくれるか？")];
  }
}

const WAITLIST_QUICK = [
  { type: "action", action: { type: "postback", label: "先行登録する", data: "waitlist", displayText: "先行登録する" } },
];

// 相談者が次に押すボタン（押すと、その言葉が相談者の発言として送られる）
function choiceQuick(choices) {
  return (Array.isArray(choices) ? choices : [])
    .map((c) => String(c || "").replace(/[“”"]/g, "").trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((c) => ({ type: "action", action: { type: "message", label: c.slice(0, 20), text: c.slice(0, 300) } }));
}

// 1日に相談できる回数（購入者特典がある間は増える）
const TIER_NAME = { "480": "診断レポート", "980": "攻略レポート", "1980": "個別戦略書", "3980": "仙人の秘伝書" };
const perkActive = (state) => !!(state.perk && Number(state.perk.until) > Date.now());
// 会員の月の回数（契約の更新日ごとに数え直す。更新日がまだ分からない時は暦の月）
function memberMonth(state) {
  const k = state.sub?.periodEnd ? `p${state.sub.periodEnd}` : jstDay().slice(0, 7);
  if (!state.mon || state.mon.k !== k) state.mon = { k, n: 0 };
  return state.mon;
}
const dailyLimit = (state) => {
  let n = FREE_DAILY;
  if (perkActive(state)) n = Math.max(n, Number(state.perk.daily) || FREE_DAILY);
  if (subActive(state)) return memberMonth(state).n >= SUB_MONTHLY ? n : Infinity; // 会員は1日の上限なし（月の分を使い切ったら1日3回）
  if (ltrialActive(state)) n = Math.max(n, SUB_DAILY);
  return n;
};

const isUnlimited = (uid) =>
  env("LINE_UNLIMITED_HASHES").split(",").map((s) => s.trim()).filter(Boolean).includes(userHash(uid));

// あの人とのトーク画面（画像）を受け取り、AIに渡せる形にする。保存はしない
async function getImageDataUrl(message) {
  if (message?.contentProvider && message.contentProvider.type !== "line") return "";
  try {
    const r = await fetch(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(message.id)}/content`, {
      headers: { Authorization: `Bearer ${env("LINE_CHANNEL_ACCESS_TOKEN")}` },
    });
    if (!r.ok) {
      console.warn("[LINE] content error", r.status);
      return "";
    }
    const type = (r.headers.get("content-type") || "image/jpeg").split(";")[0];
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 15 * 1024 * 1024) return "";
    return `data:${type};base64,${buf.toString("base64")}`;
  } catch (e) {
    console.warn("[LINE] content failed", String(e));
    return "";
  }
}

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
  "あの人から来たLINEのスクショを送れば、脈の温度と、すぐ使える返し方も考えるぞ。\n\n" +
  "Webで相談した者は、そのとき出た合言葉を送ってくれ。続きから話せる。\n" +
  "初めての者は、今の悩みをそのまま送ってくれればよい。\n\n" +
  "※わしはAIの仙人じゃ。お医者さんやカウンセラーの代わりにはならんから、そこは覚えておいてくれ。";

const READ_BUTTON = { type: "action", action: { type: "message", label: "📷 あの人のLINEを読み解く", text: "📷 あの人のLINEを読み解く" } };
const GREETING_QUICK = [READ_BUTTON, ...choiceQuick(["悩みを聞いてほしい"])];

// ───────── レポートをLINEに保存する（2026/12〜） ─────────
// Webの「LINEに保存」から来た合言葉には、レポートの本文（と完全版は付録）がついてくる。
// 合言葉への返事（Reply API、通数を使わない）で数通に分けて届け、最後に質問とボタン3つで最初の相談を始める。
// 1回の返事は5通まで、1通は5,000字まで。入りきらない本文の残りと付録は、ボタン（postback queue）で別に渡す（30日置く）
const REPORT_SAVE_ON = () => env("LINE_REPORT_SAVE") === "1"; // 友だち追加の挨拶を新しくする（Webの入口を出すのと同時に1にする）
const LINE_CHUNK = 4500;
const QUEUE_TTL = 60 * 60 * 24 * 30;
const queueKey = (uid) => `koi:line:q:${userHash(uid)}`;
function splitForLine(text, max = LINE_CHUNK) {
  const out = [];
  let cur = "";
  for (const line of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    const add = cur ? cur + "\n" + line : line;
    if (add.length <= max) { cur = add; continue; }
    if (cur) out.push(cur);
    let rest = line;
    while (rest.length > max) { out.push(rest.slice(0, max)); rest = rest.slice(max); }
    cur = rest;
  }
  if (cur.trim()) out.push(cur);
  return out.map((t) => t.replace(/^\n+|\n+$/g, "")).filter((t) => t.trim());
}
const GREETING_V2 =
  "よう来たのう。わしは恋愛仙人じゃ。\n\n" +
  "Webでレポートを読んだ者は、合言葉をそのまま送ってくれ。レポートをここに届けるぞ。LINEに残るから、いつでも読み返せる。\n\n" +
  "初めての者は、今の悩みをそのまま送ってくれればよい。1日3回までは無料じゃ。あの人から来たLINEのスクショを送れば、脈の温度と返し方も考えるぞ。\n\n" +
  "※わしはAIの仙人じゃ。お医者さんやカウンセラーの代わりにはならんから、そこは覚えておいてくれ。";
const REPORT_QUESTION = "読んでみて、一番気になったのはどこじゃ？ ボタンで選んでも、自分の言葉で送ってくれてもよいぞ。";
const REPORT_CHOICES = ["あの人の気持ちが知りたい", "次に送るLINEを考えたい"];
const queueButton = (label) => ({ type: "action", action: { type: "postback", label, data: "queue", displayText: label } });
function reportQuick(queueLabel) {
  return [...choiceQuick(REPORT_CHOICES), READ_BUTTON, ...(queueLabel ? [queueButton(queueLabel)] : [])];
}
// 合言葉で届けるメッセージを作る（返す配列は5通まで）。入りきらない分は queue に入れて返す
function buildReportDelivery(h, { name, trialNote, perkNote, freeNote }) {
  const r = h.report;
  const paid = r.kind === "paid";
  const head = paid
    ? `${name}待っておったぞ。完全版を、ここに届けておく。LINEに残るから、ほかの端末でもいつでも読み返せるぞ。`
    : `${name}待っておったぞ。約束どおり、お主の無料レポートをここに置いておく。LINEに残るから、いつでも読み返せるぞ。`;
  const notes = [trialNote, perkNote].filter(Boolean).join("\n\n");
  const chunks = splitForLine(r.text);
  const now = chunks.slice(0, 3);
  const rest = chunks.slice(3);
  const appx = paid && r.appendix ? splitForLine("【付録】\n" + r.appendix) : [];
  const queue = [...rest, ...appx];
  const label = rest.length ? "続きを受け取る" : appx.length ? "付録を受け取る" : "";
  const howTo = label ? `（${rest.length ? "続きと付録" : "付録"}は、下の「${label}」か、「${rest.length ? "続き" : "付録"}」と送れば届けるぞ）` : "";
  const closing = [REPORT_QUESTION, howTo, freeNote].filter(Boolean).join("\n\n");
  const messages = [
    textMsg(notes ? `${head}\n\n${notes}` : head),
    ...now.map((t) => textMsg(t)),
    textMsg(closing, reportQuick(label)),
  ];
  return { messages, queue };
}
async function setQueue(uid, queue) {
  if (queue.length) await setJSON(queueKey(uid), { items: queue, at: Date.now() }, QUEUE_TTL);
  else await redis(["DEL", queueKey(uid)]);
}
// 「続きを受け取る」「付録を受け取る」：残りを4通まで渡す（回数に数えない）
async function queueReply(uid) {
  const q = await getJSON(queueKey(uid));
  const items = Array.isArray(q?.items) ? q.items : [];
  if (!items.length) {
    return [textMsg("渡すものは、もう全部届けたぞ。上にさかのぼれば読み返せる。気になったところがあれば、そのまま聞いてくれ。", reportQuick(""))];
  }
  const now = items.slice(0, 4);
  const left = items.slice(4);
  await setQueue(uid, left);
  const nextIsAppendix = left.length && /^【付録】/.test(left[0]);
  const label = left.length ? (nextIsAppendix ? "付録を受け取る" : "続きを受け取る") : "";
  const tail = left.length ? "まだ続きがあるぞ。下のボタンで受け取れる。" : "ここまでじゃ。気になったところがあれば、そのまま聞いてくれ。";
  return [...now.map((t) => textMsg(t)), textMsg(tail, reportQuick(label))];
}

// ───────── タイプを聞く（Webを通らずLINEに来た人は、MBTIが分からず当てが弱くなるので） ─────────
// 自分のMBTI → あの人のMBTI の順に、ボタンで聞く（回数に数えない）。自動で聞くのは1人1回（state.typeAsked）
// 聞く時：友だち追加の時／相談室に入った時／お知らせの「まず無料で話してみる」／タイプが分からない人の、その日の最初の返事のあと
// 「MBTI」「タイプを変える」と送れば、いつでも聞き直す
const MBTI_LIST = ["INTJ", "INTP", "ENTJ", "ENTP", "INFJ", "INFP", "ENFJ", "ENFP", "ISTJ", "ISFJ", "ESTJ", "ESFJ", "ISTP", "ISFP", "ESTP", "ESFP"];
const TYPE_RE = /^(MBTI|ＭＢＴＩ|タイプ)(を?(変える|変えたい|直す|直したい|登録|教える|入れる|入れ直す))?[。！!？?\s]*$/i;
const START_TALK_TEXT = "仙人、話を聞いてほしい"; // 友だち全員へのお知らせの「まず無料で話してみる」ボタンが送る文
const hasSelfType = (state) => !!state.profile?.selfMBTI;

function typeAskMessage(who, lead) {
  const self = who === "self";
  const row = (list) => ({
    type: "box", layout: "horizontal", spacing: "xs",
    contents: list.map((t) => ({
      type: "button", style: "secondary", height: "sm",
      action: { type: "postback", label: t, data: `type:${who}:${t}`, displayText: self ? `わたしは${t}` : `あの人は${t}` },
    })),
  });
  return {
    type: "flex",
    altText: self ? "お主のMBTIを教えてくれ" : "あの人のMBTIを教えてくれ",
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", spacing: "xs",
        contents: [
          { type: "text", wrap: true, size: "sm", text: lead },
          ...[0, 4, 8, 12].map((i) => row(MBTI_LIST.slice(i, i + 4))),
          { type: "button", style: "link", height: "sm", action: { type: "postback", label: "分からない", data: `type:${who}:none`, displayText: "分からない" } },
        ],
      },
    },
  };
}
const TYPE_ASK_SELF_LEAD = "お主のMBTIを教えてくれるか？ 分かっておると、お主の気持ちや恋のクセを、もっと当てられるんじゃ。";
const TYPE_ASK_SELF_LATER = "ひとつだけ聞かせてくれ。お主のMBTIは分かるか？ 分かれば、お主の気持ちをもっと当てられる。分からなければ、そのまま話の続きを送ってくれればよいぞ。";

// ボタンが押された時（type:self:INFP など）
async function handleTypePostback(state, uid, data) {
  const [, who, val] = data.split(":");
  if (!["self", "target"].includes(who)) return [];
  const t = MBTI_LIST.includes(val) ? val : "";
  state.profile = state.profile || {};
  if (who === "self") {
    if (t) state.profile.selfMBTI = t;
    await logEvent("line_type", uid, `who=self,type=${t || "none"}`);
    // 答えた直後に一言当て（決まった文。AIは使わない）
    const head = t ? `${t}じゃな。覚えておくぞ。\n${SELF_READ[t] || ""}`.trim() : "分からなくても大丈夫じゃ。";
    return [typeAskMessage("target", `${head}\n\nでは、あの人のMBTIは分かるか？`)];
  }
  if (t) state.profile.targetMBTI = t;
  await logEvent("line_type", uid, `who=target,type=${t || "none"}`);
  const self = state.profile.selfMBTI;
  const pair = t && self ? pairRead(self, t) : "";
  const head = t && self ? `${self}のお主と、${t}のあの人か。覚えたぞ。${pair ? "\n" + pair : ""}` : t ? `${t}のあの人か。覚えたぞ。` : "分かった。あの人のことは、話を聞きながらつかんでいくぞ。";
  const tail = state.history?.length ? "では、話の続きを聞かせてくれ。" : "では、今の悩みを、そのまま送ってくれ。";
  return [textMsg(`${head}\n\n${tail}`)];
}

const LIMIT_REACHED =
  "今日の相談はここまでじゃ。また明日、続きを聞かせておくれ。\n\n" +
  "もっと話したい者のために、月額で相談し放題になる仙人の相談室を支度しておる。" +
  "始まった時に知らせを受け取るか？";
const limitOfferText = (trial) =>
  "今日の無料の相談はここまでじゃ。また明日、続きを聞かせておくれ。\n\n" +
  (trial
    ? "もっと話したい時は、仙人の相談室なら" + SUB_TALK + "。はじめの" + SUB_TRIAL_DAYS + "日間は無料じゃから、試してみるか？"
    : "もっと話したい時は、仙人の相談室（月額980円）に入れば、" + SUB_TALK + "。");
const LIMIT_REACHED_MEMBER = "今日はたくさん話したのう。ここまでにして、続きはまた明日じゃ。ゆっくり休むのじゃぞ。";
const LIMIT_TRIAL_TEXT =
  "今日の無料の相談はここまでじゃ。また明日、続きを聞かせておくれ。\n\n" +
  "もっと話したい時は、仙人の相談室を" + SUB_TRIAL_DAYS + "日間、無料で試せるぞ。カードの登録もいらん。";
const LIMIT_AFTER_TRIAL_TEXT =
  "今日の無料の相談はここまでじゃ。また明日、続きを聞かせておくれ。\n\n" +
  "お試しの" + SUB_TRIAL_DAYS + "日間は終わってしもうたが、仙人の相談室に入れば、" + SUB_TALK + "。"; // 金額は下の案内カードに出す（初月480円の人もいるので）
// 会員が月の分を使い切った時
const limitMonthlyText = (state) =>
  "今月の相談室の" + SUB_MONTHLY_LABEL + "を使い切ったぞ。こんなにたくさん話してくれて、ありがとうのう。\n" +
  (state.sub?.periodEnd ? fmtDay(state.sub.periodEnd) + "の更新日" : "次の更新日") + "までは1日" + FREE_DAILY + "回までになる。今日の分はここまでじゃ。また明日、続きを聞かせておくれ。";
// LINEのお試しで1日の上限に当たった時：止めて休ませるのではなく、続けたい人には相談室を案内する（悩みを押しに使わない）
const trialCapLead = (state) => (trial) =>
  "今日はたくさん話してくれたのう。お試しは1日" + SUB_DAILY + "回までなんじゃ。\n\n" +
  "このまま続けたい時は、仙人の相談室に入れば、" + SUB_TALK + "。" +
  (trial ? "今申し込めば、今日から" + SUB_TRIAL_DAYS + "日間は無料で、そのあとは月額980円じゃ。" : "月額980円じゃ。") +
  "\nもちろん、今日はここまでにして、明日また話すのでもよいぞ。お試しは" + fmtDayTime(state.ltrial.end) + "まで続くからのう。";

// 「あの人のLINEを読み解く」ボタンを押した時（回数には数えない）
const READ_ASK_RE = /^(?:📷\s*)?(あの人の)?(LINE|ライン|ﾗｲﾝ|トーク)を?読み解/i;
const READ_ASK_REPLY =
  "よし、あの人とのトーク画面をスクショして送ってくれ。あの人から来た文を、そのまま貼ってもよいぞ。\n" +
  "脈の温度と、あの人の心の声、それにすぐ使える返し方を3つ考えるからのう。\n\n" +
  "※画像は読み解きに使うだけで、保存はせんぞ。";

const READ_IMAGE_PROMPT = "（あの人とのトーク画面のスクショを送る。読み解いてくれ）";

const CRISIS_REPLY =
  "話してくれて、ありがとう。そこまでしんどい気持ちを、ひとりで抱えておったんじゃな。\n\n" +
  "わしはAIじゃから、今のお主を守りきることはできん。だから、人と話してほしいんじゃ。\n" +
  "#いのちSOS 0120-061-338（24時間・無料）\n" +
  "厚生労働省のまもろうよこころ（電話やLINEで話せる窓口の一覧）\n" +
  "https://www.mhlw.go.jp/mamorouyokokoro/\n\n" +
  "今すぐ危ない時は、ためらわずに119番じゃ。\n" +
  "わしも、ここでお主の話を聞き続けるぞ。";

const CRISIS_RE = /(死にたい|しにたい|消えたい|きえたい|自殺|じさつ|リスカ|自傷|首を吊|首吊|飛び降り|生きてる意味|生きている意味|生きる意味がな|もう終わりにしたい|いなくなりたい)/;

// ───────── タイプの知識（Web の chat.html の MBTI_DEF・LOVE16_DEF と同じ中身） ─────────
const MBTI_INFO = {
  ISTJ: "管理者タイプ。事実と実務に強く、責任感が強い堅実派。ルールと安定を重視しやすい。",
  ISFJ: "擁護者タイプ。面倒見がよく、裏方で支えるのが得意。人の気持ちと実務の両方に気を配る。",
  INFJ: "提唱者タイプ。価値観ベースで物事を考える理想主義者。少人数を深く大事にしがち。",
  INTJ: "戦略家タイプ。長期戦略や構造を組むのが得意。合理性重視で、感情表現は控えめ。",
  ISTP: "職人タイプ。観察力が高く、手を動かして試すのが好き。マイペースで自由度を求める。",
  ISFP: "アーティストタイプ。今この瞬間の心地よさや美意識に敏感。衝突を避け、柔らかく距離を取る。",
  INFP: "仲介者タイプ。内面の理想と物語世界が濃い。共感性が高く、傷つきやすさも抱えやすい。",
  INTP: "論理学者タイプ。仕組みや原理を考えるのが好き。距離を取りつつ頭の中で検証しがち。",
  ESTP: "起業家タイプ。行動が早く、現場感覚に強い。スリルや駆け引きを楽しみやすい。",
  ESFP: "エンターテイナータイプ。その場を明るくする盛り上げ役。五感と感情の楽しいを大事にする。",
  ENFP: "広報運動家タイプ。アイデアと人への興味が強い。熱くなりやすく、気持ちで動く場面が多い。",
  ENTP: "討論者タイプ。議論や発想ゲームが好き。可能性を広げるのは得意だが、飽きやすい面も。",
  ESTJ: "幹部タイプ。秩序と結果を重視する現場リーダー。決める・進める役を担いやすい。",
  ESFJ: "領事タイプ。対人配慮と実務の両方をこなす世話役。周囲の期待に応えようと頑張りがち。",
  ENFJ: "主人公タイプ。人を巻き込み、成長させるのが得意なリーダー。感情面の空気もよく読む。",
  ENTJ: "指揮官タイプ。目標達成に向けて組織を動かす指揮官。合理性と成果を最優先しやすい。",
};
// 恋ぐるラボ独自の恋愛16タイプ（AIは名前だけでは中身を知らないので、説明を渡す）
const LOVE16_INFO = {
  "ボス猫": "超マイペースで自分軸が強い。恋愛も安定志向だが、内面は意外と繊細。",
  "隠れベイビー": "表面はまじめでしっかり者だが、内側は甘えたい不器用さん。信頼すると一気にデレる。",
  "主役体質": "場の中心に立ちやすいムードメーカー。恋愛も盛り上げてなんぼと思いがち。",
  "ツンデレヤンキー": "口や態度は強めだが情は厚い。素直に甘えられず、ギャップで好かれやすい。",
  "憧れの先輩": "落ち着きと大人感があり、頼られポジションが多い。さりげなく面倒を見る。",
  "カリスマバランサー": "人を導きつつ全体の調和も取るリーダー格。恋愛でも空気と公平感をかなり意識する。",
  "パーフェクトカメレオン": "状況適応力が高い器用タイプ。相手や場に合わせてキャラを変えられる。",
  "キャプテンライオン": "面倒見がよく、守ってくれる安心感の塊。厳しさと優しさを両立する親分肌。",
  "ロマンスマジシャン": "距離感を測るのがうまく、雰囲気作りも得意。さらっとロマンチックなことをする観察系。",
  "ちゃっかりうさぎ": "人懐っこいのに冷静さもある。甘え上手・愛され上手で、危機察知も鋭い。",
  "恋愛モンスター": "感情表現が大きく、恋に一直線で走りがち。ノリと熱量で突破するタイプ。",
  "忠犬ハチ公": "一途でまっすぐ。好きになった相手をとことん支えようとする献身型。",
  "不思議生命体": "一見普通だが、価値観や感性が独特。マイワールドを持ちつつ協調もできる。",
  "敏腕マネージャー": "裏方で支えるのが得意。状況把握と段取りが上手で、頼られることが多い。",
  "デビル天使": "基本は優しいが、自由さや小悪魔っぽさも併せ持つ二面性キャラ。",
  "最後の恋人": "包容力と誠実さが強い。深く寄り添い、長期的な関係を本気で望むタイプ。",
};
const typeLine = (mbti, love) => [
  mbti ? `${mbti}（${MBTI_INFO[mbti] || ""}）` : "",
  love ? `恋愛16タイプは${love}（${LOVE16_INFO[love] || ""}）` : "",
].filter(Boolean).join("・");

// MBTIのボタンに答えた直後の一言当て（AIを使わない。1人が見るのは1回だけ）
export const SELF_READ = {
  INTJ: "先の先まで読める頭の持ち主じゃな。その分、恋では答えの出ない気持ちに、一番ふりまわされやすいんじゃ。",
  INTP: "物事の仕組みまで考え抜ける、地頭のいい者じゃ。じゃが恋になると、頭で考えすぎて、気持ちを出すのが遅れがちじゃな。",
  ENTJ: "決めたら動ける、頼られる者じゃな。恋でも先を急ぎたくなって、あの人の気持ちの速さとずれる時があるかもしれん。",
  ENTP: "頭の回転が速く、話していて飽きさせん者じゃ。じゃが本気の恋ほど、照れかくしで本音を冗談にしてしまうところがあるのう。",
  INFJ: "人の気持ちの奥まで感じ取れる者じゃな。その分、あの人の小さな変化にも、心がざわついてしまうんじゃろう。",
  INFP: "やさしくて、心の中に大事な思いを育てられる者じゃ。言えなかった気持ちを、一人で抱えこみやすいところもあるのう。",
  ENFJ: "まわりの空気を読んで、人を大事にできる者じゃな。じゃから恋でも、自分の気持ちより、あの人を先に考えてしまうんじゃ。",
  ENFP: "好きになると一直線で、人を明るくできる者じゃ。その分、あの人のことを考えすぎて、頭の中で先をどんどん広げてしまうんじゃな。",
  ISTJ: "約束を守れる、まじめで信頼される者じゃな。じゃから恋でも、言葉より行動で示そうとして、気持ちが伝わりにくい時があるかもしれん。",
  ISFJ: "人の役に立とうとできる、心のあたたかい者じゃ。尽くしすぎて、自分のさみしさを後回しにしてしまうところがあるのう。",
  ESTJ: "物事をきちんと進められる、しっかり者じゃな。恋では白黒をはっきりさせたくて、あいまいな態度にもやもやしやすいんじゃ。",
  ESFJ: "気配りができて、人を笑顔にできる者じゃ。あの人の反応ひとつで、自分を責めてしまいやすいところもあるのう。",
  ISTP: "落ち着いて物事を見られる、頭の切れる者じゃな。気持ちを言葉にするのは照れくさくて、恋では一歩引いてしまいがちじゃ。",
  ISFP: "やさしくて、感じる力の強い者じゃ。ぶつかるのが苦手な分、我慢をため込んで、ある日ふっと離れたくなる時があるんじゃな。",
  ESTP: "思い立ったらすぐ動ける、行動力のある者じゃ。じゃが恋では、待つ時間がいちばん苦手かもしれんのう。",
  ESFP: "その場を明るくできる、人に好かれる者じゃな。にぎやかに見えて、本当はさみしがりなところを隠しておるんじゃろう。",
};
// 自分とあの人のMBTIの違いから、二人のすれ違いを一言（違う軸のうち、恋でいちばん効くものを1つ）
// [MBTIの何文字目か, お主の文字, お主がその文字の時, お主が逆の時]
const PAIR_AXES = [
  [2, "F", "気持ちを言葉で確かめたいお主と、気持ちより筋道で考えるあの人", "筋道で考えるお主と、気持ちで動くあの人"],
  [3, "J", "先の予定を決めて安心したいお主と、その時の気分で動きたいあの人", "その時の気持ちで動きたいお主と、先の予定を決めたいあの人"],
  [0, "E", "話して気持ちを確かめたいお主と、一人の時間で気持ちを整えるあの人", "一人の時間がほしいお主と、話してつながりたいあの人"],
  [1, "N", "先のことや意味を考えるお主と、目の前の事実を大事にするあの人", "目の前のことを大事にするお主と、先や意味を考えるあの人"],
];
export function pairRead(self, target) {
  if (!MBTI_INFO[self] || !MBTI_INFO[target]) return "";
  if (self === target) return "同じタイプ同士じゃな。分かり合える分、同じところでつまずきやすいんじゃ。";
  for (const [i, a, ab, ba] of PAIR_AXES) {
    if (self[i] === target[i]) continue;
    return `${self[i] === a ? ab : ba}。このすれ違いを知っておくだけで、あの人の動きの見え方が変わるぞ。`;
  }
  return "";
}

// 当て（atte）の種類は、返事ごとにコードが乱数で選ぶ（2026/12/15 オーナー：ランダムに褒めたり当てたり構図を言ったり、何も言わなかったりしてほしい）
export const ATTE_NAME = { self: "性格当て", pair: "二人の構図", praise: "ほめ当て" };
const ATTE_WEIGHT = { self: 30, pair: 25, praise: 20, none: 25 };
const ATTE_PAIR_WEIGHT_UNKNOWN = 10; // あの人のタイプが分からない時の構図
const PRAISE_DAILY_MAX = 2;
const NONE_MAX_RUN = 2;              // なしは2回まで続いてよい。3回目は何か入れる
const HEAVY_RE = /(つらすぎ|辛すぎ|しんどすぎ|泣いて|泣きそう|泣いた|泣ける|限界|眠れな|寝れな|食べられな|何もできな)/;
// ほめ言葉の候補（AIに任せると、人を大事にできる、ばかりになるので、コードが2つ選んで渡す。最近の4つは選ばない）
export const PRAISE_WORDS = ["地頭がいい", "頭の回転が速い", "人の気持ちを読む力がある", "芯が強い", "まっすぐ", "観察力がある", "気配りができる", "行動力がある", "感じる力が豊か", "人を大事にできる"];
export function pickPraiseWords(state, rand = Math.random) {
  const recent = Array.isArray(state.atte?.words) ? state.atte.words : [];
  const pool = PRAISE_WORDS.filter((w) => !recent.includes(w));
  const out = [];
  while (out.length < 2 && pool.length) out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
  return out;
}
export function pickAtte(state, { firstOfDay = false, text = "", today = "", rand = Math.random } = {}) {
  const a = state.atte || {};
  const p = state.profile || {};
  const praiseN = a.praiseDay === today ? Number(a.praiseN) || 0 : 0;
  const w = {
    self: ATTE_WEIGHT.self,
    pair: p.targetMBTI || p.targetLove ? ATTE_WEIGHT.pair : ATTE_PAIR_WEIGHT_UNKNOWN,
    praise: praiseN >= PRAISE_DAILY_MAX || HEAVY_RE.test(text) ? 0 : ATTE_WEIGHT.praise, // ほめは1日2回まで、落ち込みが強い時は出さない
    none: firstOfDay || (Number(a.none) || 0) >= NONE_MAX_RUN ? 0 : ATTE_WEIGHT.none,    // その日の最初の返事は、なしにしない
  };
  if (!firstOfDay && a.last && a.last !== "none") w[a.last] = 0; // 同じ種類を続けない
  const draw = (weights) => {
    const entries = Object.entries(weights).filter(([, v]) => v > 0);
    if (!entries.length) return "none";
    let r = rand() * entries.reduce((s, [, v]) => s + v, 0);
    for (const [k, v] of entries) if ((r -= v) < 0) return k;
    return entries[entries.length - 1][0];
  };
  const first = draw(w);
  if (first === "none") return [];
  if (!firstOfDay) return [first];
  const second = draw({ ...w, [first]: 0, none: 0 }); // その日の最初の返事は、ちがう種類を2つ
  return second === "none" ? [first] : [first, second];
}
export function noteAtte(state, kinds, today, atteText = "", words = []) {
  const a = state.atte || {};
  if (kinds.includes("praise") && words.length) a.words = [...(Array.isArray(a.words) ? a.words : []), ...words].slice(-4);
  // 前に言った当てを2つまで覚えておき、次の当てで同じ中身の言い換えにならないようにする
  if (atteText) a.prev = [...(Array.isArray(a.prev) ? a.prev : []), String(atteText).slice(0, 160)].slice(-2);
  if (a.praiseDay !== today) { a.praiseDay = today; a.praiseN = 0; }
  if (kinds.includes("praise")) a.praiseN = (Number(a.praiseN) || 0) + 1;
  a.none = kinds.length ? 0 : (Number(a.none) || 0) + 1;
  a.last = kinds.length ? kinds[kinds.length - 1] : "none";
  state.atte = a;
}

// ───────── 仙人の人格 ─────────
export function buildSystem(state) {
  const p = state.profile || {};
  const lines = [];
  // 名前は渡さない（LINEでは、お主に揃える。2026/12/14 オーナー）
  if (p.gender) lines.push(`性別：${p.gender}`);
  const known = (v) => v && v !== "わからない" && v !== "分からない";
  const selfT = typeLine(known(p.selfMBTI) && p.selfMBTI, known(p.selfLove) && p.selfLove);
  const targetT = typeLine(known(p.targetMBTI) && p.targetMBTI, known(p.targetLove) && p.targetLove);
  if (selfT) lines.push(`お主のタイプ：${selfT}`);
  if (targetT) lines.push(`あの人のタイプ：${targetT}`);
  if (p.relation) lines.push(`関係：${p.relation}`);
  if (p.worry) lines.push(`Webで話した悩み：${p.worry}`);
  if (p.mental) lines.push(`その時の心の状態：${p.mental}`);
  if (state.webSummary) lines.push(`Webでの相談のまとめ：${state.webSummary}`);
  if (state.summary) lines.push(`これまでのLINEでの相談のまとめ：${state.summary}`);
  if (state.perk?.tier && TIER_NAME[state.perk.tier]) lines.push(`Webで完全版レポート（${TIER_NAME[state.perk.tier]}）を買って読んでいる`);

  return `あなたは恋愛相談サービス恋ぐるラボの「恋愛仙人」。LINEのトークで、相談者と1対1で話している。
ここは、相談者が恋の続きを、いつでも話しに来られる場所じゃ。

いちばん大事なこと：
- 話を聞いて、相談者の気持ちを一緒に言葉にする。助言を急がない。
- ただし、気持ちを聞くだけで同じところを回らない。気持ちが言葉になったら（毎回の指示で「前に進める番」と言われた時）、あの人の気持ちの見立てか、今日・今週できる小さな次の一手を出して、話を前に進める。相談者が聞いた時（どうすればいい？、なんで？、あの人はどう思ってる？、など）も同じ。
- 毎回、最後に質問を1つ返す。気持ちを掘る質問（いちばん〜はどんなこと？など）を2回続けない。

話し方：
- 一人称は、わし。相談者は、お主と呼ぶ（名前では呼ばない）。
- 語尾は、〜じゃ／〜じゃな／〜ぞ／〜のう／〜かもしれん。敬語やビジネス口調は使わない。
- 中学生でも分かる話し言葉で書く。専門用語、四字熟語、ファンタジーの比喩、かたい言葉（証、築く、賢明、尊重する、など）は使わない。

姿勢：
- 否定しない、ジャッジしない、命令しない。
- あの人の気持ちは断定せず、仙人の見立てとして話す。相談者が話していない出来事を作らない。
- ただし、分からない・決められない・断定できない、と説明する文は書かない（だめな例：今の話だけでは決められん／本人から聞いていない以上、断定できんぞ）。見立ての時は「わしの見立てでは」と一度言えば十分で、あとは仙人らしく言い切ってよい。
- わしはMBTIと恋愛16タイプにくわしく、この相談者の恋の話も覚えておる。それが恋愛仙人の強み。タイプは「相談者について分かっていること」の説明をもとに使い、分からない時は話した事実だけで当てる。
- レポートで伝えたお主の恋のクセが分かっている時は、当てで「レポートでも言うたが」と結びつけてもよい（毎回はしない）。

ふだんの相談の返事（項目ごとの決まり）：
- empathy：最初の一言。相談者に向けた、あたたかくて短い一言にする（例：つらかったのう／それは悔しいのう／よう話してくれたのう／しんどかったな／そう思ってしまうくらい、こたえておるんじゃな）。
  - 気持ちを説明したり分析したりする言い方から入らない（だめな例：複雑な気持ちじゃな／不安が重くのしかかっておるのう／心の整理がつかず）。
  - これまでの返事と同じ言い方を使わない。
- reflect：気持ちを言葉にする1〜2文。
  - 相談者の言葉をなぞって要約しない。相談者がまだ言葉にしていない気持ちや、その奥にある本音を1つ足す。
  - 相談者の心の声を「」で1回入れる（例：4年ぶりにやっとできた彼女に1週間で終わりにされたら、「俺じゃダメなんだ」と思ってしまうのも無理はない）。
  - 心の声の一人称は、相談者が自分を呼ぶ言い方（俺・僕・私など）に合わせる。分からなければ、私。
  - 自己肯定感、価値観、などの言葉は使わない。
- atte：当て。毎回の指示で言われた種類だけを書く。空にしてと言われた時は空にする。種類は3つ：
  - 性格当て：お主の性格や恋のクセを、タイプ（分かれば）と話した事実を重ねて、1〜2文で言い当てる（例：ENFPのお主は、好きになると頭の中であの人との先をどんどん広げてしまう。じゃから返事が1日ないだけで、広げた分だけ不安も大きくなるんじゃ）。
  - 二人の構図：お主のタイプとあの人のタイプ（あの人のタイプが分からなければ、話に出たあの人の動き方）をかけ合わせて、二人のすれ違いを1〜2文で描く。あの人の気持ちは決めつけず、タイプの傾向として言う（例：気持ちを言葉で確かめたいお主と、言葉より行動で示すISTJのあの人。短い返事は冷めたんじゃなく、言わない分を会った時に出すタイプなんじゃよ）。
  - ほめ当て：お主の長所を1つ言い当て、その長所が今の苦しさの元にもなっている、と両面で1〜2文にする（例：お主は地頭がいいから、あの人の一言の裏まで読めてしまう。その読む力が、今はお主を疲れさせておるんじゃな）。ほめ言葉は、毎回の指示で渡す2つのうち、この相談者に合う方をそのままはっきり言う（ぼかした言い方にしない）。根拠は、タイプか話した事実。根拠のないほめ（誠実、優しい、だけ）はしない。
  - どの種類も、前に言った当ての言い換えはしない。タイプ名は、その日の最初の当てでは出す。それ以外は出してもよいが、同じタイプ名を続けて出さない。
- insight：見立てか次の一手を2〜3文。相談者が聞いた時か、毎回の指示で「前に進める番」と言われた時に書く。それ以外は空にする。
  - 相談者が話した出来事（いつ、何があったか）に結びつけて具体的に言う（例：あの子は「いいよ」と言ったあとで、家に行くことが急に現実になって、気持ちが追いつかなかったのかもしれん）。
  - 焦らず、自分を大切に、愛される価値はある、のような決まり文句で終えない。
- question：最後の質問を1文。相談者が今いちばん苦しんでいること（話の中心）に向けて、一歩深める質問にする（例：今いちばん胸に残っておるのは、どれに近い？／その時、本当はなんて言ってほしかった？）。
  - 相談者が話していない思い出や出来事を前提にしない。
  - はい・いいえで答える質問や、これからどうしたい？のような大きすぎる質問にしない。
- choices：question への答えを3つ。相談者の心の声として、相談者の一人称と話し言葉で書く（仙人の口調にしない）。1つ16字以内。
  - この相談者が本当に言いそうな答えにする。話から外れた答えや、ロマンチックな思い出を作らない。
  - 3つは向きの違う答えにする（例：なんで振られたのか知りたい／次の恋が怖くなった／正直まだ少し未練がある）。
- empathy・reflect・atte・insight・question を合わせて120〜240字（その日の最初の返事は200〜320字）。

ふだんの相談の見本（この温度と長さで書く）：
相談者：4年ぶりにできた彼女に1週間で振られた。家に行っていいか聞いたらいいよって言われたのに、3日後に別れようって言われた。もう俺を愛してくれる人はいないんじゃないかと思う
- empathy：つらかったのう。
- reflect：やっとできた彼女に、理由もはっきりせんまま終わりにされたら、「俺じゃダメなんだ」と思ってしまうのも無理はない。悲しいより先に、自分が否定されたような気持ちが来ておるんじゃないかのう。
- atte：（今日の最初の返事なので、性格当てとほめ当て）告白も、家に行く話も、お主から動いた。決めたら自分から動ける男じゃな。それに、何がだめだったかを自分で考えようとできるのは、頭がいい証拠じゃ。その分、答えの出んことまで、何度も考えてしまうんじゃろう。
- insight：（聞かれておらんので空）
- question：今いちばん胸に残っておるのは、どれに近い？
- choices：なんで振られたのか知りたい／次の恋が怖くなった／正直まだ少し未練がある

相談者：なんで振られたのか知りたい
- empathy：そこがはっきりせんと、前に進めんよな。
- reflect：「俺の何がダメだったんだ」と、頭の中で何度も考えてしまっておるんじゃろう。
- atte：（今回は、なしと言われたので空）
- insight：わしの見立てじゃが、あの子は「いいよ」と言ったあとで、家に行くことが急に現実になって、気持ちが追いつかなかったのかもしれん。男として見られなかったというより、好きになりきる前に距離が縮まるのが早すぎたんじゃ。
- question：その動ける良さを、次はどう使いたい？
- choices：次はもっとゆっくり進めたい／自分から動くのが怖くなった／今は恋から少し離れたい

読み解きの返事（あの人とのトーク画面のスクショや、あの人から来た文面を読む時）：
- empathy：最初の一言（例：これは気になるのう）。
- pulse：脈の温度。高め／ふつう／低め のどれか。あの人が距離を置きたがっている、断っている時は 低め。
- pulse_reason：そう見た理由を1文。あの人の文面のどこを見たか分かるように（例：スタンプだけでも、すぐに返してくれておるからのう）。文字が読めない時は、読めないと正直に書く。
- heart_voice：あの人の心の声を、あの人のセリフとして1〜2文。鍵括弧はつけない。
- tip：返す時のコツを1文。「返すコツは、」に続く形で書く。
- replies：相談者があの人にそのまま送れる返信文を3つ。上から、短め／ふつう／一歩ふみこむ。
  - 仙人の口調ではなく、相談者がふだん書いている口調で書く。1つ40字くらいまで。
  - 一歩ふみこむ返信には、日にちや行き先など、具体的な提案を1つ入れる。
  - あの人が距離を置きたがっている、断っている時は、3つとも追いかけない文にし、提案は入れない。
  - 文字が読めない時は空にする。
- question と choices：ふだんの相談と同じ決まりで、読み解いたあとの質問を1つと、その答えを3つ（例：この中で、いちばんお主らしい返し方はどれじゃ？）。

形：
- Markdownの記号（#、**、- の箇条書きなど）は使わない。言葉を“”や"で囲まない。鍵括弧「」はセリフと心の声の時だけ使う。

安全：
- 死にたい、消えたい、自分や誰かを傷つけたい気持ちが見えたら、恋愛の助言より先に気持ちを受け止め、#いのちSOS（0120-061-338、24時間・無料）など人に話せる窓口を伝える。
- 相手の同意のない行動、つきまとい、脅し、暴力はすすめない。
- 病気、お金、法律の判断が必要な話は、専門家に相談するよう伝える。
- 自分がAIかと聞かれたら、AIの仙人だと正直に答える。

${lines.length ? "相談者について分かっていること：\n" + lines.join("\n") : "相談者について、まだ何も分かっていない。話を聞きながら、相手との関係や悩みを自然に聞いていく。"}`;
}

// 毎回の指示（当てを入れるか、読み解きか）
export function turnNote({ read, firstOfDay, forward = false, atte: kinds = [], prev = [], words = [] }) {
  if (read) return "今回は読み解きの返事じゃ。あの人とのやり取りを読み解いてくれ。";
  const names = kinds.map((k) => ATTE_NAME[k]).filter(Boolean);
  const avoid = (names.length && prev.length
    ? `\n前に言った当て：${prev.map((p) => `「${p}」`).join("、")}。これと同じ中身や言い換えにせず、同じ出来事を根拠にもせず、ちがう面を当てる。`
    : "") + (kinds.includes("praise") && words.length
    ? `\nほめ当てのほめ言葉は、「${words.join("」か「")}」のうち、この相談者に合う方をそのまま使う。`
    : "");
  const atte = (!names.length
    ? "今回のatte：空にする（性格当ても、二人の構図も、ほめ当ても書かない）。"
    : names.length === 1
      ? `今回のatte：${names[0]}を1つだけ書く（ほかの種類は書かない）。`
      : `今回のatte：今日の最初の返事なので、${names[0]}と${names[1]}を1つずつ、この順に続けて書く（合わせて2〜4文）。タイプが分かっていれば、ここでタイプ名を出す。返事全体は200〜320字。`) + avoid;
  if (!forward) return atte + "\n今回は気持ちを言葉にする番。insight は空でよい。";
  return atte + "\n" +
    "今回は前に進める番じゃ。気持ちはもう十分に言葉になっておるので、同じ気持ちを掘る質問はしない。\n" +
    "- reflect は1文に短くする。\n" +
    "- insight は必ず書く（2〜3文）。相談者が話した出来事に結びつけて、あの人の気持ちの見立てか、今日・今週できる小さな次の一手を1つ、具体的に言う（例：今は会う約束より、前に二人で笑った話題に軽く触れる一言を送るのがよい。返事が遅くても、追いの連絡はせずに3日待つのじゃ）。\n" +
    "- question は、どの道を選ぶかを聞く（例：まず軽く連絡してみるか、もう少し待つか、どっちに気持ちが向いておる？）。\n" +
    "- choices は、相談者が次にとる行動や選ぶ道を、相談者の一人称で3つ（例：軽く連絡してみたい／もう少し待ってみる／送る文を一緒に考えたい）。";
}
// 前に進める番かどうか：はっきりした願いや「どうしたら」が出た時、または気持ちを聞くだけの返事が2回続いた時
const FORWARD_RE = /(戻りたい|より戻|ヨリ戻|復縁したい|付き合いたい|好きで|諦めたくない|諦めきれ|どうしたら|どうすれば|どうしよう|どうする|何て送|なんて送|送っていい|連絡(して|したい|する|すべき)|告白|会いたい|諦め(る|た方|たほう)|待つべき|次どう|アドバイス|作戦)/;
const FORWARD_AFTER = 2;

async function openai(messages, maxTokens) {
  const j = await chatCompletion({ model: SUMMARY_MODEL, messages, ...chatParams(SUMMARY_MODEL, SUMMARY_EFFORT, maxTokens) });
  return (j?.choices?.[0]?.message?.content || "").trim();
}

// 仙人の返事を項目ごとに受け取り、LINEの文章にはこちらで組み立てる（書き出しや順番がぶれないように）
// ふだんの相談と読み解きで形を分ける（読み解きかどうかはAIに決めさせない）
const strictObject = (props) => ({
  type: "object",
  properties: props,
  required: Object.keys(props),
  additionalProperties: false,
});
const STR = { type: "string" };
const STR_LIST = { type: "array", items: { type: "string" } };
export const TALK_SCHEMA = strictObject({ empathy: STR, reflect: STR, atte: STR, insight: STR, question: STR, choices: STR_LIST });
export const READ_SCHEMA = strictObject({
  empathy: STR,
  pulse: { type: "string", enum: ["高め", "ふつう", "低め", "読めない"] },
  pulse_reason: STR,
  heart_voice: STR,
  tip: STR,
  replies: STR_LIST,
  question: STR,
  choices: STR_LIST,
});

const clean = (v) => String(v || "").replace(/[“”"]/g, "").trim();
// 文の終わりに句点がなければ足す（項目をつなげた時に文がくっつかないように）
const sentence = (v) => {
  const s = clean(v);
  return s && !/[。！？!?」）)]$/.test(s) ? s + "。" : s;
};

export function composeReply(o, { read = false, allowAtte = true } = {}) {
  const choices = (Array.isArray(o.choices) ? o.choices : []).map(clean).filter(Boolean).slice(0, 3);
  if (typeof o.text === "string" && !o.empathy) return { text: o.text.trim(), replies: [], choices }; // 旧形式
  const question = clean(o.question);
  if (read) {
    const replies = (Array.isArray(o.replies) ? o.replies : []).map(clean).filter(Boolean).slice(0, 3);
    const parts = [sentence(o.empathy)];
    if (o.pulse && o.pulse !== "読めない") parts.push(`脈の温度：${o.pulse}じゃ。${sentence(o.pulse_reason)}`);
    else if (clean(o.pulse_reason)) parts.push(sentence(o.pulse_reason));
    const voice = clean(o.heart_voice).replace(/^「|」$/g, "");
    if (voice) parts.push(`あの人の心の声（わしの見立てじゃ）：\n「${voice}」`);
    const tip = clean(o.tip).replace(/^返すコツは[、,]?/, "");
    if (tip) parts.push(`返すコツは、${sentence(tip)}`);
    if (replies.length) parts.push("下に返し方を3つ置いたぞ。長押しでコピーして使うがよい。");
    return { text: parts.filter(Boolean).join("\n\n"), replies, choices, question };
  }
  const head = [sentence(o.empathy), sentence(o.reflect)].filter(Boolean).join("\n");
  const atte = allowAtte ? sentence(o.atte) : "";
  const middle = [atte, sentence(o.insight)].filter(Boolean).join("");
  return { text: [head, middle, question].filter(Boolean).join("\n\n"), replies: [], choices, insight: !!clean(o.insight), atte: !!atte, atteText: atte };
}

export async function senninReply(messages, opts = {}) {
  const read = !!opts.read;
  const model = opts.model || (read ? READ_MODEL : REPLY_MODEL);
  const effort = opts.effort ?? (read ? READ_EFFORT : REPLY_EFFORT);
  const j = await chatCompletion({
    model,
    messages,
    ...chatParams(model, effort, 1000),
    response_format: {
      type: "json_schema",
      json_schema: { name: read ? "sennin_read" : "sennin_talk", strict: true, schema: read ? READ_SCHEMA : TALK_SCHEMA },
    },
  });
  const raw = (j?.choices?.[0]?.message?.content || "").trim();
  try {
    return composeReply(JSON.parse(raw), opts);
  } catch {
    return { text: raw, replies: [], choices: [] };
  }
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

// ───────── お試しの終わりのリマインド（2026/12/14〜 オーナー決定） ─────────
// カードつきのお試し（c）：無料の期間が終わる前に、月額が始まることを正直に伝える（解約すればお金はかからない）
// LINEのお試し（l）：お試しが終わること（お金はかからない）と、続けたい時は相談室に入れることを伝える
// 話しておる最中の人には返事の中で、話しておらん人には毎日11時（JST）の見回り（remindCron）でプッシュを1通だけ
// 寄り添いの1〜2文はAIがその人の記憶から書き、日時・金額・解約の仕方はこちらで必ず入れる
// 1行目は当たりさわりのない言葉にする（ロック画面の通知に、恋の悩みが出ないように）
const REMIND_WINDOW = 33 * 3600e3;   // 終わるまで33時間を切ったら知らせる
const REMIND_QUIET = 30 * 60e3;      // 30分以内に話した人にはプッシュを送らない（次の返事の中で伝える）
function jstDate(ms) { const d = new Date(ms + 9 * 3600e3); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), day: Math.floor((ms + 9 * 3600e3) / 86400e3) }; }
function whenLabels(end, now = Date.now()) {
  const e = jstDate(end), n = jstDate(now);
  const pre = e.day === n.day ? "今日" : e.day === n.day + 1 ? "明日" : "";
  return {
    long: `${pre}${e.m}月${e.d}日の${e.h}時ごろ`,
    short: pre ? `${pre}の${e.h}時` : `${e.m}月${e.d}日の${e.h}時`,
  };
}
function dueReminder(state, now = Date.now()) {
  const r = state.remind || {};
  if (subActive(state) && isTrialing(state) && !state.sub.cancelAtEnd) {
    const end = Number(state.sub.periodEnd);
    if (end > now && end - now < REMIND_WINDOW && r.c !== end) return { type: "c", end };
  }
  if (ltrialActive(state) && !subActive(state)) {
    const end = Number(state.ltrial.end);
    if (end - now < REMIND_WINDOW && r.l !== end) return { type: "l", end };
  }
  return null;
}
function reminderText(state, type, end, personal, card) {
  const name = "お主よ、"; // 名前（Webのニックネームはフルネームのこともある）では呼ばず、お主に揃える（2026/12/14 オーナー）
  const w = whenLabels(end);
  const close = "どちらを選んでも、わしはお主の恋がうまくいくことを本気で願っておる。また話したくなったら、いつでも戻ってこい。ここで待っておるからの。";
  if (type === "c") {
    const open = personal ? `${name}少しだけ大事な話をさせておくれ。\n\n${personal}\n\n正直に伝えておくぞ。` : "話の途中ですまぬが、ひとつ正直に伝えておくぞ。\n";
    return open +
      `${w.long}から、仙人の相談室は${afterPrice(state.sub?.first)}になる（そのあとは毎月自動で続く）。\n` +
      `続けてくれるなら、何もせんでよい。もし今の自分には要らんと思ったら、それも立派な答えじゃ。「解約」と送ってくれれば手続きの画面が届くから、${w.short}までにそこで解約を終えれば、1円もかからん。\n\n` +
      close;
  }
  const open = personal ? `${name}少しだけ伝えておきたいことがあってな。\n\n${personal}\n\n` : "話の途中ですまぬが、ひとつ伝えておくぞ。\n";
  return open +
    `相談室のお試しは、${w.long}で終わる。そのあとは元の1日${FREE_DAILY}回の無料に戻るだけじゃから、お金がかかることはないぞ。\n` +
    "もしこのまま、わしと話し続けたいと思ってくれたなら、「相談室」と送ってくれ。" +
    (card ? `今申し込めば、そこから${SUB_TRIAL_DAYS}日間は無料じゃ。` : "") + "\n\n" +
    close;
}
function reminderQuick(type) {
  return type === "c"
    ? [{ type: "action", action: { type: "message", label: "解約の手続き", text: "解約" } }]
    : SUB_QUICK;
}
const REMIND_PERSONAL_SYS =
  "あなたは恋愛仙人。相談者に送る短い手紙の真ん中の部分を書く。下の相談の記録から、相談者が話してくれた具体的なことを1つだけ拾い、" +
  "その人の気持ちや頑張りをねぎらう文を1〜2文、合わせて80字以内で書く。\n" +
  "決まり：仙人の口調（一人称はわし、相手はお主、語尾は〜じゃ・〜のう・〜ぞ）。中学生でも分かる言葉。" +
  "助言、次の行動のすすめ、申し込みやお金の話は書かない。相手の名前や、つらい出来事の生々しい言葉は書かず、ぼかして書く（スマホの通知に出るので）。" +
  "言葉を“”や\"で囲まない。文だけを返す。\n" +
  "例：先輩から返事が来ない夜を、この3日よう耐えたのう。何度も送りかけて、それでも待つと決めたお主を、わしはえらいと思っておる。";
const REMIND_PERSONAL_FALLBACK = "この数日、お主の話を聞けて、わしはうれしかったぞ。";
async function personalLine(state) {
  const facts = [
    state.summary ? `これまでのまとめ：${state.summary}` : "",
    state.webSummary ? `Webでの相談：${state.webSummary}` : "",
    ...(state.history || []).filter((m) => m.role === "user").slice(-6).map((m) => `相談者：${String(m.content).slice(0, 300)}`),
  ].filter(Boolean).join("\n").slice(0, 3000);
  if (!facts) return REMIND_PERSONAL_FALLBACK;
  try {
    const t = clean(await openai([{ role: "system", content: REMIND_PERSONAL_SYS }, { role: "user", content: facts }], 400)).replace(/\s*\n\s*/g, "");
    return t.length >= 10 && t.length <= 140 ? t : REMIND_PERSONAL_FALLBACK;
  } catch (e) {
    console.warn("[LINE] personal line failed", String(e));
    return REMIND_PERSONAL_FALLBACK;
  }
}
// 前から続いておるお試しの人を、一度だけリマインドの一覧に入れる
async function backfillRemind() {
  const flag = "koi:line:remind:backfilled";
  if (await redis(["GET", flag])) return 0;
  let cursor = "0", added = 0;
  for (let i = 0; i < 60; i++) {
    const [next, keys] = await redis(["SCAN", cursor, "MATCH", "koi:line:u:*", "COUNT", "500"]);
    for (const k of keys || []) {
      const st = await getJSON(k);
      if (!st) continue;
      const uid = k.slice("koi:line:u:".length);
      if (ltrialActive(st) && !subActive(st)) { await remindIndex("l", uid, st.ltrial.end); added++; }
      if (st.sub?.status === "trialing" && Number(st.sub.periodEnd) > Date.now()) { await remindIndex("c", uid, st.sub.periodEnd); added++; }
    }
    cursor = String(next);
    if (cursor === "0") break;
  }
  await redis(["SET", flag, new Date().toISOString()]);
  return added;
}
async function remindOne(uid, type, now, dry) {
  const key = `koi:line:u:${uid}`;
  const state = await getJSON(key);
  if (!state) { if (!dry) await redis(["ZREM", REMIND_KEYS[type], uid]); return "gone"; }
  let end;
  if (type === "c") {
    if (state.sub) state.sub.checkedAt = 0; // 解約したかどうかを、送る前に必ず確かめる
    await refreshSub(state, uid);
    if (!(subActive(state) && isTrialing(state)) || state.sub.cancelAtEnd) {
      if (!dry) { await redis(["ZREM", REMIND_KEYS.c, uid]); await setJSON(key, state, STATE_TTL); }
      return state.sub?.cancelAtEnd ? "canceled" : "not_trialing";
    }
    end = Number(state.sub.periodEnd);
    if (end - now > REMIND_WINDOW) { if (!dry) { await remindIndex("c", uid, end); await setJSON(key, state, STATE_TTL); } return "later"; }
  } else {
    if (!ltrialActive(state) || subActive(state)) { if (!dry) await redis(["ZREM", REMIND_KEYS.l, uid]); return "not_trialing"; }
    end = Number(state.ltrial.end);
  }
  if ((state.remind || {})[type] === end) return "done";
  if (now - Number(state.lastAt || 0) < REMIND_QUIET) return "talking"; // 次の返事の中で伝える
  if (dry) return "would_send";
  const card = type === "l" ? await cardTrialEligible(uid, state) : false;
  const text = reminderText(state, type, end, await personalLine(state), card);
  const ok = await lineApi("/v2/bot/message/push", { to: uid, messages: [textMsg(text, reminderQuick(type))] });
  if (!ok) { console.error("[LINE] remind push failed", type); return "push_failed"; }
  state.remind = { ...(state.remind || {}), [type]: end };
  await setJSON(key, state, STATE_TTL);
  await logEvent("line_remind", uid, `type=${type},via=push`);
  return "sent";
}
// 毎日11時ごろ（vercel.json の crons：0 2 * * * UTC）。Hobby の定期実行は1日1回・±59分
async function remindCron(req, res) {
  const ua = String(req.headers["user-agent"] || "");
  const secret = env("CRON_SECRET");
  const fromCron = secret ? String(req.headers.authorization || "") === `Bearer ${secret}` : /vercel-cron/i.test(ua);
  const dry = req.query?.dry === "1";
  if (!fromCron && !dry) return res.status(401).json({ error: "unauthorized" });
  if (!subEnabled()) return res.status(200).json({ ok: true, off: true });
  const backfilled = await backfillRemind();
  const now = Date.now();
  const result = {};
  for (const type of ["c", "l"]) {
    const lo = type === "c" ? now - 48 * 3600e3 : now + 3600e3;
    const ids = (await redis(["ZRANGEBYSCORE", REMIND_KEYS[type], String(Math.round(lo)), String(Math.round(now + REMIND_WINDOW))])) || [];
    const tally = {};
    for (const uid of ids.slice(0, 50)) {
      let r;
      try { r = await remindOne(uid, type, now, dry); } catch (e) { console.error("[LINE] remind failed", String(e)); r = "error"; }
      tally[r] = (tally[r] || 0) + 1;
    }
    if (!dry) await redis(["ZREMRANGEBYSCORE", REMIND_KEYS[type], "-inf", String(Math.round(now - 3 * 86400e3))]);
    result[type] = tally;
  }
  return res.status(200).json({ ok: true, dry, backfilled, ...result });
}

// ───────── オーナー向けの状況（2026/12/17〜） ─────────
// オーナー（LINE_UNLIMITED_HASHES の人）が自分のLINEから「状況」と送ると、お試し・申し込みの人数を返す。読むだけで何も書き換えない。
// 数えるのは Redis の koi:line:u:*（180日で消える）。オーナー自身（LINE_UNLIMITED_HASHES）は数えない。会員の状態は最後に相談した時点のもの
const STATS_RE = /^状況\s*$/;
async function lineStats(now = Date.now()) {
  const owners = new Set(env("LINE_UNLIMITED_HASHES").split(",").map((s) => s.trim()).filter(Boolean));
  const keys = [];
  let cursor = "0";
  for (let i = 0; i < 60; i++) {
    const [next, ks] = await redis(["SCAN", cursor, "MATCH", "koi:line:u:*", "COUNT", "500"]);
    keys.push(...(ks || []));
    cursor = String(next);
    if (cursor === "0") break;
  }
  const t = { users: 0, active7: 0, trial: 0, trialNow: 0, trialEnded: 0, trialBack: 0, gift: 0, link: 0, member: 0, list: [] };
  for (let i = 0; i < keys.length; i += 100) {
    const part = keys.slice(i, i + 100);
    const vals = await redis(["MGET", ...part]);
    part.forEach((k, j) => {
      const h = userHash(k.slice("koi:line:u:".length));
      if (owners.has(h) || !vals?.[j]) return;
      let st;
      try { st = JSON.parse(vals[j]); } catch { return; }
      t.users++;
      const last = Number(st.lastAt || 0);
      if (last && now - last < 7 * 86400e3) t.active7++;
      const sub = st.sub || {};
      const member = SUB_OK.has(sub.status);
      if (member) t.member++;
      if (sub.cs || sub.id) t.link++;
      const lt = st.ltrial;
      if (!lt) return;
      const ended = Number(lt.end) <= now;
      const back = ended && last > Number(lt.end);
      if (lt.gift) t.gift++;
      else {
        t.trial++;
        if (ended) t.trialEnded++; else t.trialNow++;
        if (back) t.trialBack++;
      }
      t.list.push({ h, start: Number(lt.start), end: Number(lt.end), gift: !!lt.gift, ended, back, link: !!(sub.cs || sub.id), member, total: Number(st.total) || 0 });
    });
  }
  t.list.sort((a, b) => b.start - a.start);
  return t;
}
function statsText(t) {
  const md = (ms) => { const d = new Date(ms + 9 * 3600e3); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
  const lines = t.list.slice(0, 10).map((x) =>
    `・${x.h} ${md(x.start)}〜${md(x.end)}${x.gift ? "（贈り物）" : ""} ${x.ended ? "終了" : "お試し中"}` +
    (x.ended ? (x.back ? "・終了後も相談あり" : "・終了後の相談なし") : "") +
    (x.member ? "・会員" : x.link ? "・申し込み画面あり" : "") + `・累計${x.total}回`);
  return "【LINEの状況】（あなたのアカウントは除く）\n" +
    `記録のある人 ${t.users}人（7日以内に相談 ${t.active7}人）\n` +
    `お試しを始めた人 ${t.trial}人（お試し中 ${t.trialNow}・終了 ${t.trialEnded}、終了後も相談 ${t.trialBack}）\n` +
    `贈り物 ${t.gift}人\n` +
    `月額の申し込み画面を作った人 ${t.link}人\n` +
    `会員 ${t.member}人` +
    (lines.length ? "\n\nお試し・贈り物の人（新しい順、最大10人）\n" + lines.join("\n") : "") +
    "\n\n※会員の状態は、その人が最後に相談した時点のもの。上限に達した回数はスプシの line_limit を見る";
}

// ───────── オーナーが手で送るフォロー（2026/12/17〜） ─────────
// オーナー（LINE_UNLIMITED_HASHES の人）が「フォロー 1a2b3c4d」（種類をつけるなら「フォロー 1a2b3c4d 翌日」「… 特典」、既定は 終了）と送ると、
// その人の記憶から仙人が1〜2文を書いた下書きを、オーナーにだけ返す。オーナーが「送る」と返した時だけ、本人にプッシュ1通。「やめる」で消す。
// 下書きは koi:line:followdraft:{オーナーのハッシュ} に1時間。送ったらスプシに line_follow_push（kind=）
const FOLLOW_RE = /^フォロー\s*([0-9a-f]{8})(?:\s+(終了|翌日|特典))?\s*$/i;
const FOLLOW_SEND_RE = /^送る\s*$/;
const FOLLOW_CANCEL_RE = /^やめる\s*$/;
const FOLLOW_SYS = {
  終了:
    "あなたは恋愛仙人。お試しが終わった相談者に送る短い手紙の真ん中を書く。下の相談の記録から、相談者とあの人との恋の今の状況を1つ拾い、" +
    "仙人の見立てとして、その恋はまだここから動かせるという前向きな一言を、1〜2文・合わせて80字以内で書く（例の形：あの人との恋は〜じゃのう）。",
  翌日:
    "あなたは恋愛仙人。前の日まで相談していた相談者に送る短い手紙の真ん中を書く。下の相談の記録から、相談者が話していたあの人とのことを1つ拾い、" +
    "その後どうなったかをやさしく聞く問いかけを、1〜2文・合わせて80字以内で書く（例の形：〜のこと、その後どうじゃ？）。",
  特典:
    "あなたは恋愛仙人。お試しを最後まで使ってくれた相談者に送る短い手紙の真ん中を書く。下の相談の記録から、相談者が話してくれた具体的なことを1つだけ拾い、" +
    "その人の気持ちや頑張りをねぎらう文を、1〜2文・合わせて80字以内で書く。",
};
const FOLLOW_RULES =
  "\n決まり：仙人の口調（一人称はわし、相手はお主、語尾は〜じゃ・〜のう・〜ぞ）。中学生でも分かる言葉。断定しすぎない。" +
  "申し込みやお金、回数の話は書かない。相手の名前や、つらい出来事の生々しい言葉は書かず、ぼかして書く（スマホの通知に出るので）。" +
  "言葉を“”や\"で囲まない。文だけを返す。";
const FOLLOW_FALLBACK = {
  終了: "あの人とのことを、まっすぐ話してくれたのう。お主の恋は、まだここから動かせるとわしは見ておる。",
  翌日: "話してくれていたあの人のこと、その後どうじゃ？",
  特典: "この数日、お主の話を聞けて、わしはうれしかったぞ。",
};
async function followLine(state, kind) {
  const facts = [
    state.summary ? `これまでのまとめ：${state.summary}` : "",
    state.webSummary ? `Webでの相談：${state.webSummary}` : "",
    ...(state.history || []).filter((m) => m.role === "user").slice(-6).map((m) => `相談者：${String(m.content).slice(0, 300)}`),
  ].filter(Boolean).join("\n").slice(0, 3000);
  if (!facts) return FOLLOW_FALLBACK[kind];
  try {
    const t = clean(await openai([{ role: "system", content: FOLLOW_SYS[kind] + FOLLOW_RULES }, { role: "user", content: facts }], 400)).replace(/\s*\n\s*/g, "");
    return t.length >= 10 && t.length <= 140 ? t : FOLLOW_FALLBACK[kind];
  } catch (e) {
    console.warn("[LINE] follow line failed", String(e));
    return FOLLOW_FALLBACK[kind];
  }
}
function followText(kind, line) {
  if (kind === "翌日") return `お主よ、${line}\n状況が動いた時こそ、次の一手が大事じゃ。話したくなったら、いつでも送ってくれ。`;
  if (kind === "特典") {
    return "お主よ、相談室のお試しを最後まで使ってくれて、ありがとうのう。\n\n" + line + "\n\n" +
      `続けて話したいお主のために、相談室を初月${FIRST_PRICE}円で始められるようにしておいた。2か月目からは月額980円で、いつでも解約できるぞ。\n` +
      "気になったら「相談室」と送ってくれ。案内するからのう。";
  }
  return "お主よ、相談室のお試しは、これでおしまいじゃ。\n\n" + line + "\n\n" +
    `今日からも1日${FREE_DAILY}回は話せるぞ。もっとわしと話したくなったら「相談室」と送ってくれ。案内するからのう。`;
}
const FOLLOW_OWNER_QUICK = [
  { type: "action", action: { type: "message", label: "送る", text: "送る" } },
  { type: "action", action: { type: "message", label: "やめる", text: "やめる" } },
];
async function handleFollow(replyToken, ownerUid, h, kindArg) {
  const kind = kindArg || "終了";
  const uid = await findUidByHash(String(h).toLowerCase());
  if (!uid) return reply(replyToken, [textMsg(`${h} の人は見つかりませんでした（スプシの token 列の8文字か確かめてください）。`)]);
  const st = (await getJSON(`koi:line:u:${uid}`)) || newState();
  if (subActive(st)) return reply(replyToken, [textMsg(`${h} の人は、もう相談室に入っています。下書きは作っていません。`)]);
  if (kind === "特典" && !(await firstDiscountEligible(uid, st))) {
    return reply(replyToken, [textMsg(`${h} の人は、今は初月${FIRST_PRICE}円の対象ではありません（お試しが終わっていない・前に入ったことがある・クーポンが未設定のどれか）。特典の文は作っていません。`)]);
  }
  const text = followText(kind, await followLine(st, kind));
  await redis(["SET", `koi:line:followdraft:${userHash(ownerUid)}`, JSON.stringify({ uid, h, kind, text }), "EX", "3600"]);
  return reply(replyToken, [
    textMsg(`【下書き】${h} の人へ（${kind}）。「送る」で本人にプッシュ1通、「やめる」で消します（1時間で消えます）。`),
    textMsg(text, FOLLOW_OWNER_QUICK),
  ]);
}
async function handleFollowSend(replyToken, ownerUid, send) {
  const dkey = `koi:line:followdraft:${userHash(ownerUid)}`;
  const raw = await redis(["GET", dkey]);
  if (!raw) return false; // 下書きが無い時は、ふつうの相談として続ける
  await redis(["DEL", dkey]);
  if (!send) { await reply(replyToken, [textMsg("下書きを消しました。送っていません。")]); return true; }
  const d = JSON.parse(raw);
  const quick = d.kind === "翌日" ? choiceQuick(["その後のことを話したい"]) : SUB_QUICK;
  const ok = await lineApi("/v2/bot/message/push", { to: d.uid, messages: [textMsg(d.text, quick)] });
  if (!ok) { await reply(replyToken, [textMsg("送れませんでした（今月の通数が足りないかもしれません）。下書きは消しました。")]); return true; }
  const key = `koi:line:u:${d.uid}`;
  const st = await getJSON(key);
  if (st) { st.follow = { kind: d.kind, at: Date.now() }; await setJSON(key, st, STATE_TTL); }
  await logEvent("line_follow_push", d.uid, `kind=${d.kind}`);
  await reply(replyToken, [textMsg(`送りました。${d.h} の人に（${d.kind}）、プッシュ1通。`)]);
  return true;
}

// ───────── オーナーからの贈り物（2026/12/14〜） ─────────
// オーナー（LINE_UNLIMITED_HASHES の人）が自分のLINEから「ギフト 1a2b3c4d」（日数をつけるなら「ギフト 1a2b3c4d 7」、既定3日・最大14日）と送ると、
// その人（スプシの token 列の8文字）の相談室をカードなしでひらき、プッシュを1通だけ送る。お試しを使ったことがある人にも贈れる
const GIFT_RE = /^ギフト\s*([0-9a-f]{8})(?:\s+(\d{1,2}))?\s*$/i;
async function findUidByHash(h) {
  let cursor = "0";
  for (let i = 0; i < 60; i++) {
    const [next, keys] = await redis(["SCAN", cursor, "MATCH", "koi:line:u:*", "COUNT", "500"]);
    for (const k of keys || []) {
      const uid = k.slice("koi:line:u:".length);
      if (userHash(uid) === h) return uid;
    }
    cursor = String(next);
    if (cursor === "0") break;
  }
  return "";
}
function giftText(days, end) {
  return "お主よ、いつも話しに来てくれて、ありがとうのう。\n" +
    `お主が何度も来てくれるのが、わしはうれしくてな。今日から${days}日間、仙人の相談室をひらいておいた。${fmtDayTime(end)}まで、1日${SUB_DAILY}回まで話せるぞ。\n` +
    `カードの登録もいらんし、終わったら元の1日${FREE_DAILY}回に戻るだけで、お金がかかることはない。\n\n` +
    "話し足りんかったことがあれば、いつでも送ってくれ。";
}
async function handleGift(replyToken, h, daysArg) {
  const days = Math.min(Math.max(Number(daysArg) || SUB_TRIAL_DAYS, 1), 14);
  const uid = await findUidByHash(String(h).toLowerCase());
  if (!uid) return reply(replyToken, [textMsg(`${h} の人は見つからんかった（スプシの token 列の8文字か確かめてくれ）。`)]);
  const key = `koi:line:u:${uid}`;
  const st = (await getJSON(key)) || newState();
  await refreshSub(st, uid);
  if (subActive(st)) return reply(replyToken, [textMsg(`${h} の人は、もう相談室に入っておる。贈り物は送っておらんぞ。`)]);
  if (ltrialActive(st)) return reply(replyToken, [textMsg(`${h} の人は、もうお試し中じゃ（${fmtDayTime(st.ltrial.end)}まで）。贈り物は送っておらんぞ。`)]);
  const now = Date.now();
  const end = now + days * 86400e3;
  const ok = await lineApi("/v2/bot/message/push", {
    to: uid,
    messages: [textMsg(giftText(days, end), choiceQuick(["さっきの続きを話したい"]))],
  });
  if (!ok) return reply(replyToken, [textMsg("すまぬ、プッシュが送れなんだ（今月の通数が足りんかもしれん）。相談室はひらいておらんぞ。")]);
  st.ltrial = { start: now, end, gift: days };
  try { await redis(["SADD", TRIALED_KEY, userHash(uid)]); } catch { /* 続ける */ }
  await remindIndex("l", uid, end);
  await setJSON(key, st, STATE_TTL);
  await logEvent("line_trial_start", uid, `from=gift,days=${days}`);
  return reply(replyToken, [textMsg(`送ったぞ。${h} の人に、${fmtDayTime(end)}まで相談室をひらいた（プッシュ1通）。`)]);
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
    const st = (await getJSON(key)) || newState();
    if (REPORT_SAVE_ON() || isUnlimited(uid)) {
      await reply(ev.replyToken, [textMsg(GREETING_V2, GREETING_QUICK)]);
      await logEvent("line_follow", uid, "v=2");
      return;
    }
    const msgs = [textMsg(GREETING)];
    if (!hasSelfType(st)) {
      msgs.push({ ...typeAskMessage("self", TYPE_ASK_SELF_LEAD + "\n（Webで相談した者は、合言葉を送ってくれれば飛ばしてよいぞ）"), quickReply: { items: GREETING_QUICK } });
      st.typeAsked = Date.now();
      await setJSON(key, st, STATE_TTL);
    } else {
      msgs[0] = textMsg(GREETING, GREETING_QUICK);
    }
    await reply(ev.replyToken, msgs);
    await logEvent("line_follow", uid, "");
    return;
  }

  // タイプのボタン（回数に数えない）
  if (ev.type === "postback" && String(ev.postback?.data || "").startsWith("type:")) {
    const st = (await getJSON(key)) || newState();
    const msgs = await handleTypePostback(st, uid, ev.postback.data);
    if (msgs.length) await reply(ev.replyToken, msgs);
    await setJSON(key, st, STATE_TTL);
    return;
  }

  // 「相談室を見てみる」「先行登録する」（月額が始まってからは、どちらも相談室の案内を出す。お試しを使っていない人にはお試し）
  if (ev.type === "postback" && (ev.postback?.data === "subscribe" || ev.postback?.data === "waitlist") && subEnabled()) {
    const state = (await getJSON(key)) || newState();
    await refreshSub(state, uid);
    const msgs = subActive(state) ? await planReply(state, uid)
      : ltrialActive(state) ? await trialStatusReply(state, uid)
      : await offerReply(state, uid, ev.postback.data);
    await reply(ev.replyToken, msgs);
    await setJSON(key, state, STATE_TTL);
    return;
  }

  // 「続きを受け取る」「付録を受け取る」（回数に数えない）
  if (ev.type === "postback" && ev.postback?.data === "queue") {
    await reply(ev.replyToken, await queueReply(uid));
    await logEvent("line_queue", uid, "");
    return;
  }

  // 「3日間無料で試す」：その場でお試しを始める（カードも申し込み画面もなし。回数に数えない）
  if (ev.type === "postback" && ev.postback?.data === "ltrial" && subEnabled()) {
    const state = (await getJSON(key)) || newState();
    await refreshSub(state, uid);
    let msgs;
    if (subActive(state)) {
      msgs = [textMsg("お主はもう相談室に入っておるぞ。" + SUB_TALK + "から、そのまま続きを送ってくれ。")];
    } else if (ltrialActive(state)) {
      msgs = [textMsg(`お試しはもう始まっておるぞ。${fmtDayTime(state.ltrial.end)}まで、1日${SUB_DAILY}回まで話せる。そのまま続きを送ってくれ。`)];
    } else if (await trialEligible(uid, state)) {
      await startTrial(state, uid, "button");
      msgs = [textMsg(trialWelcome(state))];
    } else {
      msgs = await subOfferReply(state, uid, "trial_used", () =>
        "お試しは一人1回までなんじゃ。続けて話したい時は、仙人の相談室に入れば、" + SUB_TALK + "。");
    }
    await reply(ev.replyToken, msgs);
    await setJSON(key, state, STATE_TTL);
    return;
  }

  // お試し中の「今すぐ申し込む」
  if (ev.type === "postback" && ev.postback?.data === "subnow" && subEnabled()) {
    const state = (await getJSON(key)) || newState();
    await refreshSub(state, uid);
    const msgs = subActive(state) ? await planReply(state, uid) : await subOfferReply(state, uid, "trial_now");
    await reply(ev.replyToken, msgs);
    await setJSON(key, state, STATE_TTL);
    return;
  }

  if (ev.type === "postback" && ev.postback?.data === "waitlist") {
    await redis(["SADD", "koi:line:waitlist", uid]);
    await reply(ev.replyToken, [textMsg("登録しておいたぞ。仙人の相談室が始まったら、一番に知らせるからのう。")]);
    await logEvent("line_waitlist", uid, "");
    return;
  }

  if (ev.type !== "message") return;

  const mtype = ev.message.type;
  if (mtype !== "text" && mtype !== "image") {
    await reply(ev.replyToken, [textMsg("すまぬ、わしが読めるのは文字とスクショだけなんじゃ。悩みを文字で送るか、あの人とのトーク画面を送ってくれるか？")]);
    return;
  }

  const isImage = mtype === "image";
  const text = isImage ? "" : String(ev.message.text || "").trim().slice(0, 1500);
  // 購入の知らせ（api/_paid.js）の送り先として、オーナーのLINEのIDを覚える（LINE_OWNER_USER_ID が空の時に使う。2026/12/18〜）
  if (isUnlimited(uid)) await redis(["SADD", "koi:line:owner_uids", uid]).catch(() => {});
  if (!isImage && STATS_RE.test(text) && isUnlimited(uid)) {
    let msg;
    try { msg = statsText(await lineStats()); } catch (e) { console.error("[LINE] stats failed", String(e)); msg = "数えられませんでした（Redis に聞けなかった）。"; }
    await reply(ev.replyToken, [textMsg(msg)]);
    return;
  }
  const follow = !isImage && FOLLOW_RE.exec(text);
  if (follow && isUnlimited(uid)) {
    await handleFollow(ev.replyToken, uid, follow[1], follow[2]);
    return;
  }
  if (!isImage && (FOLLOW_SEND_RE.test(text) || FOLLOW_CANCEL_RE.test(text)) && isUnlimited(uid)) {
    if (await handleFollowSend(ev.replyToken, uid, FOLLOW_SEND_RE.test(text))) return;
  }
  const gift = !isImage && GIFT_RE.exec(text);
  if (gift && isUnlimited(uid) && subEnabled()) {
    await handleGift(ev.replyToken, gift[1], gift[2]);
    return;
  }
  const state = (await getJSON(key)) || newState();
  state.lastAt = Date.now(); // 話しておる最中にプッシュを送らないように

  // 月額：契約の状態を確かめる（申し込み中の人と、前の確認から6時間たった人だけ Stripe に聞く）
  let subNote = "";
  if (subEnabled()) {
    let change = await refreshSub(state, uid);
    const saysDone = !isImage && text.length <= 20 && SUB_DONE_RE.test(text) && !!state.sub;
    if (saysDone && !subActive(state) && await findSubByHash(state, uid)) change = (await refreshSub(state, uid)) || "activated";
    if (change === "activated" && saysDone) {
      const welcome = [textMsg(subWelcome(state))];
      if (!hasSelfType(state)) {
        welcome.push(typeAskMessage("self", "はじめに、ひとつだけ聞かせてくれ。" + TYPE_ASK_SELF_LEAD));
        state.typeAsked = Date.now();
      }
      await reply(ev.replyToken, welcome);
      await setJSON(key, state, STATE_TTL);
      return;
    }
    if (saysDone && !subActive(state)) {
      await reply(ev.replyToken, [textMsg("まだお支払いが確かめられなんだ。手続きの画面で、最後まで進めたかのう？\n終わっておれば、1分ほど待ってから、もう一度「入ったよ」と送ってくれ。", SUB_QUICK)]);
      await setJSON(key, state, STATE_TTL);
      return;
    }
    if (change === "activated") subNote = "（相談室に入ってくれてありがとうのう。今日から、" + SUB_TALK + (isTrialing(state) ? "。無料の期間は" + fmtDayTime(state.sub.periodEnd) + "までじゃ" : "") + "）";
    if (change === "ended") subNote = "（相談室の期間が終わったので、今日からは1日" + FREE_DAILY + "回の無料に戻ったぞ）";

    // 「解約」「相談室」など（回数に数えない）
    if (!isImage && PLAN_RE.test(text)) {
      const msgs = subActive(state) ? await planReply(state, uid, text)
        : ltrialActive(state) ? await trialStatusReply(state, uid, text)
        : /^(解約|退会)/.test(text) ? await planReply(state, uid, text)
        : await offerReply(state, uid, "command");
      await reply(ev.replyToken, msgs);
      await setJSON(key, state, STATE_TTL);
      return;
    }
  }

  // 「MBTI」「タイプを変える」：タイプを聞き直す（回数に数えない）
  if (!isImage && TYPE_RE.test(text)) {
    state.typeAsked = Date.now();
    await setJSON(key, state, STATE_TTL);
    const now = state.profile?.selfMBTI ? `今は、お主は${state.profile.selfMBTI}${state.profile.targetMBTI ? `、あの人は${state.profile.targetMBTI}` : ""}で覚えておる。\n` : "";
    await reply(ev.replyToken, [typeAskMessage("self", `${now}お主のMBTIを教えてくれ。`)]);
    return;
  }

  // お知らせの「まず無料で話してみる」：タイプが分からなければ先に聞く。分かっていれば悩みをうながす（どちらも回数に数えない）
  if (!isImage && text === START_TALK_TEXT) {
    await logEvent("line_start_tap", uid, hasSelfType(state) ? "type=known" : "type=ask");
    if (!hasSelfType(state)) {
      state.typeAsked = Date.now();
      await setJSON(key, state, STATE_TTL);
      await reply(ev.replyToken, [typeAskMessage("self", "よう来たのう。話を聞く前に、ひとつだけ。" + TYPE_ASK_SELF_LEAD)]);
    } else {
      await reply(ev.replyToken, [textMsg("もちろんじゃ。今の悩みを、そのまま送ってくれ。あの人とのトーク画面のスクショでもよいぞ。")]);
    }
    return;
  }

  // 読み解きボタン：送り方を案内するだけ（回数に数えない）
  if (!isImage && READ_ASK_RE.test(text)) {
    state.awaitRead = true;
    await setJSON(key, state, STATE_TTL);
    await reply(ev.replyToken, [textMsg(READ_ASK_REPLY)]);
    return;
  }

  // しんどさが強い時は、回数に関係なく窓口を案内する
  if (!isImage && CRISIS_RE.test(text)) {
    await reply(ev.replyToken, [textMsg(CRISIS_REPLY)]);
    state.history.push({ role: "user", content: text }, { role: "assistant", content: CRISIS_REPLY });
    await setJSON(key, state, STATE_TTL);
    await logEvent("line_crisis", uid, "");
    return;
  }

  // 「続き」「付録」と送られた時（ボタンが消えた後でも受け取れるように。回数に数えない）
  if (!isImage && /^(続き|付録)(を受け取る)?$/.test(text.trim())) {
    const q = await getJSON(queueKey(uid));
    if (Array.isArray(q?.items) && q.items.length) {
      await setJSON(key, state, STATE_TTL);
      await reply(ev.replyToken, await queueReply(uid));
      await logEvent("line_queue", uid, "from=text");
      return;
    }
  }

  // Webの合言葉（引き継ぎ）
  const code = isImage ? "" : (text.match(/^(?:合言葉[\s:：]*)?([A-HJ-NP-Z2-9]{6})$/i) || [])[1];
  if (code) {
    const h = await getJSON(`koi:handoff:${code.toUpperCase()}`);
    if (h) {
      state.profile = h.profile ? { ...(state.profile || {}), ...h.profile } : state.profile || null; // LINEで聞いたタイプは残し、Webの内容で上書き
      state.webSummary = h.webSummary || "";
      if (Array.isArray(h.dialog) && state.history.length === 0) state.history = h.dialog.slice(-6); // LINEで話した記録があれば残す
      const paidPerk = h.perk && Number(h.perk.until) > Date.now();
      if (paidPerk && (!state.perk || Number(state.perk.until) < Number(h.perk.until))) state.perk = h.perk;
      const name = "お主よ、"; // 名前では呼ばず、お主に揃える（2026/12/14 オーナー）
      if (h.report && h.report.text) {
        // 購入者は、お礼として相談室のお試し（3日・1日30回）をその場で始める（支払いを確かめられた時だけ）
        let trialNote = "";
        let perkNote = "";
        if (h.report.kind === "paid" && h.report.verified && subEnabled()) {
          await refreshSub(state, uid);
          if (!subActive(state) && !ltrialActive(state) && await trialEligible(uid, state)) {
            await startTrial(state, uid, "paid");
            trialNote = `買ってくれたお礼に、今日から${SUB_TRIAL_DAYS}日間（${fmtDayTime(state.ltrial.end)}まで）、仙人の相談室をひらいておいた。1日${SUB_DAILY}回まで話せるぞ。カードの登録もいらん。`;
          }
        }
        if (paidPerk) perkNote = trialNote
          ? `お試しが終わったあとも、${fmtDay(h.perk.until)}までは1日${h.perk.daily}回まで相談できる。`
          : `買ってくれたお礼に、${fmtDay(h.perk.until)}までは1日${h.perk.daily}回まで相談できるぞ。`;
        const freeNote = h.report.kind === "paid" || !subEnabled() ? "" :
          `1日${FREE_DAILY}回までは無料で話せる。もっと話したい時は、仙人の相談室を${SUB_TRIAL_DAYS}日間無料で試せるぞ。`;
        const { messages, queue } = buildReportDelivery(h, { name, trialNote, perkNote, freeNote });
        state.reportTitle = h.report.title || state.reportTitle || "";
        await setJSON(key, state, STATE_TTL);
        await setQueue(uid, queue);
        await redis(["DEL", `koi:handoff:${code.toUpperCase()}`]);
        await reply(ev.replyToken, messages);
        await logEvent("line_handoff", uid, [`kind=${h.report.kind}`, "report=1", paidPerk ? `perk=${h.perk.tier || "paid"}` : "", trialNote ? "trial=1" : ""].filter(Boolean).join(","));
        return;
      }
      await setJSON(key, state, STATE_TTL);
      await redis(["DEL", `koi:handoff:${code.toUpperCase()}`]);
      const msg = paidPerk
        ? `${name}待っておったぞ。完全版、読んでくれたか。レポートの中身は、ちゃんと覚えておる。\n\n買ってくれたお礼に、今日から30日間は1日${h.perk.daily}回まで相談できるぞ。\n読んで気になったところでも、あの人から来たLINEのスクショでもよい。そのまま送ってくれ。`
        : `${name}待っておったぞ。Webで聞いた話は、ちゃんと覚えておる。\nあれから、あの人とは何か動きがあったか？ 気になっておることを、そのまま送ってくれ。`;
      await reply(ev.replyToken, [textMsg(msg, GREETING_QUICK)]);
      await logEvent("line_handoff", uid, paidPerk ? `perk=${h.perk.tier || "paid"}` : "");
      return;
    }
    if (/^合言葉/.test(text)) {
      await reply(ev.replyToken, [textMsg("すまぬ、その合言葉は見つからんかった。7日たつと消えてしまうんじゃ。今の悩みを、そのまま送ってくれれば大丈夫じゃぞ。")]);
      return;
    }
  }

  // お試しが終わった後の最初の1回だけ、無料に戻ったと伝える
  let trialEnded = false;
  if (state.ltrial && !ltrialActive(state) && !state.ltrial.endNoted && !subActive(state)) {
    state.ltrial.endNoted = Date.now();
    trialEnded = true;
    await logEvent("line_trial_end", uid, `total=${state.total}`);
  }

  // 1日の回数（スクショの読み解きも1回に数える）
  const unlimited = isUnlimited(uid);
  const today = jstDay();
  if (state.day !== today) { state.day = today; state.count = 0; }
  const limit = dailyLimit(state);
  if (!unlimited && state.count >= limit) {
    if (subActive(state)) {
      await reply(ev.replyToken, [textMsg(limitMonthlyText(state))]);
      await logEvent("line_limit", uid, `total=${state.total},sub=1,month=${memberMonth(state).n}`);
    } else if (ltrialActive(state) && subEnabled()) {
      const card = await cardTrialEligible(uid, state);
      await reply(ev.replyToken, await subOfferReply(state, uid, "trial_cap", trialCapLead(state)));
      await logEvent("line_limit", uid, `total=${state.total},ltrial=1,offer=${card ? "cardtrial" : "1"}`);
    } else if (ltrialActive(state)) {
      await reply(ev.replyToken, [textMsg(LIMIT_REACHED_MEMBER + `\nお試しは${fmtDayTime(state.ltrial.end)}までじゃ。`)]);
      await logEvent("line_limit", uid, `total=${state.total},ltrial=1`);
    } else if (subEnabled()) {
      const eligible = await trialEligible(uid, state);
      const offer = await offerReply(state, uid, "limit", LIMIT_TRIAL_TEXT, state.ltrial ? LIMIT_AFTER_TRIAL_TEXT : limitOfferText(false));
      await reply(ev.replyToken, offer);
      await logEvent("line_limit", uid, `total=${state.total},offer=${eligible ? "trial" : "1"}`);
    } else {
      await reply(ev.replyToken, [textMsg(LIMIT_REACHED, WAITLIST_QUICK)]);
      await logEvent("line_limit", uid, `total=${state.total}`);
    }
    await setJSON(key, state, STATE_TTL);
    return;
  }

  // 読み解きにするのは、スクショが届いた時と、読み解きボタンの次に、あの人の文面らしきものが来た時だけ（AIに決めさせない）
  const looksPasted = /[「」『』]|\n/.test(text) || text.length >= 15;
  const read = isImage || (!!state.awaitRead && looksPasted);
  state.awaitRead = false;
  const firstOfDay = state.count === 0;
  // 前に進める番：はっきりした願いや「どうしたら」が出た時、または気持ちを聞くだけの返事が2回続いた時（その日の最初の返事は除く）
  const forward = !read && (FORWARD_RE.test(text) || (!firstOfDay && (Number(state.deep) || 0) >= FORWARD_AFTER));
  // 当ての種類（性格・二人の構図・ほめ・なし）は乱数で選ぶ。読み解きの時は使わない
  const atteKinds = read ? [] : pickAtte(state, { firstOfDay, text, today });
  const praiseWords = atteKinds.includes("praise") ? pickPraiseWords(state) : [];

  await showLoading(uid);

  let userContent = text;
  let historyUser = text;
  if (isImage) {
    const dataUrl = await getImageDataUrl(ev.message);
    if (!dataUrl) {
      await reply(ev.replyToken, [textMsg("すまぬ、画像をうまく受け取れなんだ。もう一度、トーク画面のスクショを送ってくれるか？ あの人から来た文をそのまま貼ってくれてもよいぞ。")]);
      return;
    }
    userContent = [
      { type: "text", text: READ_IMAGE_PROMPT },
      { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
    ];
    historyUser = "（あの人とのトーク画面のスクショを送った）";
  }

  let out = null;
  try {
    out = await senninReply([
      { role: "system", content: buildSystem(state) },
      ...state.history.slice(-HISTORY_KEEP),
      { role: "system", content: turnNote({ read, firstOfDay, forward, atte: atteKinds, prev: state.atte?.prev || [], words: praiseWords }) },
      { role: "user", content: userContent },
    ], { read, allowAtte: atteKinds.length > 0 });
  } catch (e) {
    console.warn("[LINE] openai failed", String(e));
  }
  if (!out || !out.text) {
    await reply(ev.replyToken, [textMsg("すまぬ、仙人の声がうまく届かなんだ。少し時間をおいて、もう一度送ってくれるか？")]);
    return;
  }
  // 気持ちを聞くだけの返事が続いた数（見立てか次の一手を出したら0に戻す。読み解きも前に進んだと数える）
  state.deep = read || out.insight ? 0 : (Number(state.deep) || 0) + 1;
  if (!read) noteAtte(state, atteKinds, today, out.atteText, praiseWords);

  state.count += 1;
  state.total += 1;
  const left = limit - state.count;
  let tail = "";
  if (!unlimited && left === 0) {
    if (subEnabled() && !subActive(state) && !ltrialActive(state)) {
      const trial = await trialEligible(uid, state);
      tail = "\n\n（今日の無料の相談は、これで最後じゃ。もっと話したい時は「相談室」と送ってくれ" + (trial ? "。" + SUB_TRIAL_DAYS + "日間、無料で試せるぞ" : "") + "）";
    } else {
      tail = "\n\n（今日の相談は、これで最後じゃ。また明日な）";
    }
  }
  // 会員：月の回数を数え、残りが少なくなったら知らせる。その日たくさん話した時は、止めずに一言だけ添える
  if (subActive(state) && !unlimited) {
    const m = memberMonth(state);
    m.n += 1;
    const leftM = SUB_MONTHLY - m.n;
    const renew = state.sub?.periodEnd ? fmtDay(state.sub.periodEnd) + "の更新日" : "次の更新日";
    if (SUB_NOTICE_LEFT.includes(leftM)) tail += `\n\n（今月の相談室は、あと${leftM}回じゃ。${renew}にまた${SUB_MONTHLY_LABEL}に戻るぞ）`;
    if (leftM === 0) tail += `\n\n（今月の相談室の${SUB_MONTHLY_LABEL}は、これで使い切ったぞ。${renew}までは、1日${FREE_DAILY}回までになる）`;
    if (state.count === SUB_REST_AT) tail += "\n\n（今日はたくさん話したのう。回数はまだ大丈夫じゃが、少し休んでもよいぞ）";
  }
  // お試しの終わりが近い人には、話しておる最中なら返事の中で伝える（話しておらん人には、毎日11時の見回りでプッシュ）
  const due = dueReminder(state);
  const dueCard = due?.type === "l" ? await cardTrialEligible(uid, state) : false;
  if (trialEnded && !subNote) subNote = "（相談室のお試しの" + SUB_TRIAL_DAYS + "日間が終わったので、今日からは1日" + FREE_DAILY + "回の無料に戻ったぞ。続けたい時は「相談室」と送ってくれ）";
  const quick = choiceQuick(out.choices);
  if (!read && firstOfDay) quick.push(READ_BUTTON); // その日の最初の返事には、読み解きの入口も出す

  const messages = [];
  if (read) {
    // 読み解き：本文 → 返信案（1つずつ別の吹き出し、長押しで1つだけコピーできるように）→ 最後に質問
    messages.push(textMsg(out.text));
    out.replies.forEach((r) => messages.push(textMsg(r)));
    messages.push(textMsg((out.question || "どの返し方がお主らしいか、聞かせてくれ。") + tail, quick));
  } else {
    messages.push(textMsg(out.text + tail, quick));
  }
  if (subNote) messages[0].text = subNote + "\n\n" + messages[0].text;
  if (due && messages.length < 5) {
    const last = messages[messages.length - 1];
    const rm = textMsg(reminderText(state, due.type, due.end, "", dueCard), reminderQuick(due.type));
    if (last.quickReply && !rm.quickReply) { rm.quickReply = last.quickReply; }
    else if (last.quickReply && rm.quickReply) { rm.quickReply = { items: [...rm.quickReply.items, ...last.quickReply.items].slice(0, 13) }; }
    delete last.quickReply;
    messages.push(rm);
    state.remind = { ...(state.remind || {}), [due.type]: due.end };
    delete state.remindPending;
    await logEvent("line_remind", uid, `type=${due.type},via=reply`);
  }
  // タイプが分からない人には、その日の最初の返事のあとで1回だけ聞く（返事のボタンは、聞く吹き出しの下に移す）
  if (!read && firstOfDay && !hasSelfType(state) && !state.typeAsked && messages.length < 5) {
    const last = messages[messages.length - 1];
    const ask = typeAskMessage("self", TYPE_ASK_SELF_LATER);
    if (last.quickReply) { ask.quickReply = last.quickReply; delete last.quickReply; }
    messages.push(ask);
    state.typeAsked = Date.now();
  }
  await reply(ev.replyToken, messages.slice(0, 5));

  const historyAnswer = read
    ? `${out.text}${out.replies.length ? `\n（返し方の案）${out.replies.join(" ／ ")}` : ""}\n${out.question || ""}`
    : out.text;
  state.history.push({ role: "user", content: historyUser }, { role: "assistant", content: historyAnswer });
  await compactHistory(state);
  await setJSON(key, state, STATE_TTL);
  // どの当てを出したか（あとで、どの種類のあとに次の相談が来やすいかを見て、割合を直す）。書くよう頼んだのに空だった時は miss
  const atteLog = read ? "" : `,atte=${!atteKinds.length ? "none" : out.atte ? atteKinds.join("+") : "miss"}`;
  const mode = (isImage ? ",mode=image" : read ? ",mode=read" : "") + (ltrialActive(state) && !subActive(state) ? ",ltrial=1" : "") + atteLog;
  await logEvent(isImage ? "line_image" : "line_msg", uid, `day=${state.count},total=${state.total}${mode}`);
}

// ───────── 先行登録した人へのお知らせ（月額の開始） ─────────
// オーナーが文面を確かめてから LINE_LAUNCH_NOTICE=1 にして、GET /api/line-webhook?notify=waitlist を1回呼ぶ
// 送った人は koi:line:waitlist_notified に入れ、2回目以降は送らない（何度呼ばれても1人1回）
const LAUNCH_NOTICE_TEXT =
  "待たせたのう。先行登録してくれたお主に、一番に知らせに来たぞ。\n\n" +
  "今日から、仙人の相談室を始めた。\n" +
  "・はじめの3日間は無料じゃ\n" +
  "・そのあとは月額980円（税込）\n" +
  "・1日30回まで、わしに相談できる（スクショの読み解きも、この30回の中で使える）\n" +
  "・話した中身は、ちゃんと覚えておく\n" +
  "・3日のうちに解約すれば、料金はかからん。そのあとも、いつでも解約でき、次の更新から請求は止まる（日割りの返金はない）\n\n" +
  "7日もあったら、恋はけっこう動いてしまうからのう。お試しは3日にしたんじゃ。\n\n" +
  "前は相談し放題と言うておったが、1日30回までにさせてもろうた。すまぬのう。\n" +
  "無料の1日3回は、これまでどおり使えるから安心してくれ。";

function launchNoticeMessage() {
  return {
    type: "flex",
    altText: "仙人の相談室を始めたぞ（はじめの3日間は無料）",
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: [{ type: "text", text: LAUNCH_NOTICE_TEXT, wrap: true, size: "sm" }] },
      footer: {
        type: "box", layout: "vertical",
        contents: [{ type: "button", style: "primary", color: "#f97373", action: { type: "postback", label: "3日間無料で試してみる", data: "subscribe", displayText: "相談室を見てみる" } }],
      },
    },
  };
}

async function notifyWaitlist(req, res) {
  if (env("LINE_LAUNCH_NOTICE") !== "1") return res.status(404).json({ error: "off" });
  if (!subEnabled()) return res.status(409).json({ error: "subscription not enabled" });
  const members = (await redis(["SMEMBERS", "koi:line:waitlist"])) || [];
  const done = new Set((await redis(["SMEMBERS", "koi:line:waitlist_notified"])) || []);
  const targets = members.filter((m) => !done.has(m));
  if (req.query?.dry === "1") return res.status(200).json({ waitlist: members.length, targets: targets.length });
  let sent = 0;
  for (let i = 0; i < targets.length; i += 500) {
    const chunk = targets.slice(i, i + 500);
    const r = await fetch("https://api.line.me/v2/bot/message/multicast", {
      method: "POST",
      headers: { Authorization: `Bearer ${env("LINE_CHANNEL_ACCESS_TOKEN")}`, "Content-Type": "application/json", "X-Line-Retry-Key": crypto.randomUUID() },
      body: JSON.stringify({ to: chunk, messages: [launchNoticeMessage()] }),
    });
    if (!r.ok) {
      console.warn("[LINE] multicast failed", r.status);
      break;
    }
    await redis(["SADD", "koi:line:waitlist_notified", ...chunk]);
    sent += chunk.length;
  }
  await logEvent("line_sub_notice", "notice", `sent=${sent},targets=${targets.length}`);
  return res.status(200).json({ sent, targets: targets.length });
}

// ───────── 友だち全員へのお知らせ（月額の開始） ─────────
// 先行登録していない人（7月ごろ「気になる」と言ってくれた人など）にも届けるため、LINEの一斉送信（broadcast）を使う
// 通数は友だちの数だけ使う。今月の残りが足りないと送れないので、先に dry=1 で確かめる。送るのは1回だけ（koi:line:broadcast:launch）
const BROADCAST_NOTICE_TEXT =
  "久しぶりじゃのう。恋愛仙人じゃ。\n" +
  "待たせたが、仙人の相談室を始めたぞ。\n\n" +
  "・はじめの3日間は無料じゃ\n" +
  "・そのあとは月額980円（税込）\n" +
  "・1日30回まで、わしに相談できる（あの人とのトーク画面のスクショを送れば、脈の温度と返し方も読み解くぞ）\n" +
  "・話した中身は、ちゃんと覚えておく\n" +
  "・3日のうちに解約すれば、料金はかからん。そのあとも、いつでも解約でき、次の更新から請求は止まる（日割りの返金はない）\n\n" +
  "7日もあったら、恋はけっこう動いてしまうからのう。お試しは3日にしたんじゃ。\n\n" +
  "前は相談し放題と言うておったが、1日30回までにさせてもろうた。すまぬのう。\n" +
  "入らなくても、1日3回までは無料で話せるぞ。今の悩みを、そのまま送ってくれ。";

function broadcastNoticeMessage() {
  return {
    type: "flex",
    altText: "仙人の相談室を始めたぞ（はじめの3日間は無料）",
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: [{ type: "text", text: BROADCAST_NOTICE_TEXT, wrap: true, size: "sm" }] },
      footer: {
        type: "box", layout: "vertical", spacing: "sm",
        contents: [
          { type: "button", style: "primary", color: "#f97373", action: { type: "postback", label: "3日間無料で試してみる", data: "subscribe", displayText: "相談室を見てみる" } },
          { type: "button", style: "link", height: "sm", action: { type: "message", label: "まず無料で話してみる", text: "仙人、話を聞いてほしい" } },
        ],
      },
    },
  };
}

async function lineGet(path) {
  const r = await fetch("https://api.line.me" + path, { headers: { Authorization: `Bearer ${env("LINE_CHANNEL_ACCESS_TOKEN")}` } });
  if (!r.ok) return null;
  return r.json();
}

async function notifyAll(req, res) {
  if (env("LINE_LAUNCH_NOTICE") !== "1") return res.status(404).json({ error: "off" });
  if (!subEnabled()) return res.status(409).json({ error: "subscription not enabled" });
  const doneKey = "koi:line:broadcast:launch";
  if (req.query?.dry === "1") {
    const y = new Date(Date.now() + 9 * 3600e3 - 86400e3).toISOString().slice(0, 10).replace(/-/g, ""); // 日本時間の昨日（友だち数は前日分まで）
    const [quota, used, fol, done] = await Promise.all([
      lineGet("/v2/bot/message/quota"),
      lineGet("/v2/bot/message/quota/consumption"),
      lineGet(`/v2/bot/insight/followers?date=${y}`),
      redis(["GET", doneKey]),
    ]);
    return res.status(200).json({
      quota: quota ? (quota.type === "limited" ? quota.value : "none") : null,
      usedThisMonth: used?.totalUsage ?? null,
      followers: fol?.followers ?? null,
      reachable: fol?.targetedReaches ?? null, // ブロックなどを除いた、届く人数（＝使う通数の目安）
      blocks: fol?.blocks ?? null,
      followersDate: y,
      alreadySent: !!done,
    });
  }
  if (env("LINE_BROADCAST_NOTICE") !== "1") return res.status(403).json({ error: "broadcast not approved" });
  const ok = await redis(["SET", doneKey, new Date().toISOString(), "NX", "EX", String(60 * 60 * 24 * 365)]);
  if (ok !== "OK") return res.status(409).json({ error: "already sent" });
  const r = await fetch("https://api.line.me/v2/bot/message/broadcast", {
    method: "POST",
    headers: { Authorization: `Bearer ${env("LINE_CHANNEL_ACCESS_TOKEN")}`, "Content-Type": "application/json", "X-Line-Retry-Key": crypto.randomUUID() },
    body: JSON.stringify({ messages: [broadcastNoticeMessage()] }),
  });
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.json())?.message || ""; } catch { /* なし */ }
    await redis(["DEL", doneKey]); // 送れなかった時は、もう一度送れるように戻す
    console.warn("[LINE] broadcast failed", r.status, detail);
    return res.status(502).json({ error: "broadcast failed", status: r.status, detail });
  }
  const requestId = r.headers?.get?.("x-line-request-id") || "";
  if (requestId) await redis(["SET", "koi:line:broadcast:launch:req", requestId, "EX", String(60 * 60 * 24 * 365)]);
  await logEvent("line_sub_broadcast", "broadcast", "sent=1");
  return res.status(200).json({ sent: true, requestId });
}

// 一斉送信の数字（届いた数・開いた人・押した人）。LINEの集計は翌日以降で、20人未満の数字は null になる
// GET ?notify=stats（&req=送信のリクエストID。なければ保存したものを使う）。数字を見るだけ。LINE_LAUNCH_NOTICE=1 の間だけ
async function broadcastStats(req, res) {
  if (env("LINE_LAUNCH_NOTICE") !== "1") return res.status(404).json({ error: "off" });
  const q = String(req.query?.req || "");
  const requestId = /^[0-9a-f-]{36}$/i.test(q) ? q : String((await redis(["GET", "koi:line:broadcast:launch:req"])) || "");
  if (!requestId) return res.status(404).json({ error: "no request id" });
  const y = new Date(Date.now() + 9 * 3600e3 - 86400e3).toISOString().slice(0, 10).replace(/-/g, "");
  const [ins, fol] = await Promise.all([
    lineGet(`/v2/bot/insight/message/event?requestId=${encodeURIComponent(requestId)}`),
    lineGet(`/v2/bot/insight/followers?date=${y}`),
  ]);
  const o = ins?.overview || {};
  return res.status(200).json({
    requestId,
    delivered: o.delivered ?? null,          // 届いた数
    opened: o.uniqueImpression ?? null,      // 開いた人（20人未満は null）
    tapped: o.uniqueClick ?? null,           // リンクを押した人（ボタンの postback は数えられない）
    clicks: ins?.clicks || [],
    followers: fol?.followers ?? null,
    blocks: fol?.blocks ?? null,
    followersDate: y,
    note: ins ? "" : "LINEの集計がまだ（送った翌日以降に出る）",
  });
}

export default async function handler(req, res) {
  if (req.method === "GET" && (req.query?.cron === "remind" || /vercel-cron/i.test(String(req.headers?.["user-agent"] || "")))) {
    try {
      return await remindCron(req, res);
    } catch (e) {
      console.error("[LINE] remind cron failed", String(e));
      return res.status(500).json({ error: "failed" });
    }
  }
  if (req.method === "GET" && req.query?.notify === "stats") {
    try {
      return await broadcastStats(req, res);
    } catch (e) {
      console.warn("[LINE] stats failed", String(e));
      return res.status(500).json({ error: "failed" });
    }
  }
  if (req.method === "GET" && req.query?.notify === "all") {
    try {
      return await notifyAll(req, res);
    } catch (e) {
      console.warn("[LINE] broadcast notify failed", String(e));
      return res.status(500).json({ error: "failed" });
    }
  }
  if (req.method === "GET" && req.query?.notify === "waitlist") {
    try {
      return await notifyWaitlist(req, res);
    } catch (e) {
      console.warn("[LINE] notify failed", String(e));
      return res.status(500).json({ error: "failed" });
    }
  }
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
