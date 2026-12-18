// api/_paid.js（_ で始まるので API にはならない。Vercel Hobby の関数12個の上限に数えない）
// 有料レポートの支払い確認と、購入の知らせ（2026/12/18〜）
//   checkPaid … session_id と token で Stripe に支払い済みかを聞く（paid-report・paid-tools・verify-paid の Webhook で使う）
//   allowUse  … 1つの購入で有料の生成を呼べる回数の上限（Redis。つながらない時は止めない）
//   notifyPurchase … 購入を、ブラウザが決済後の画面に戻らなくても、オーナーのLINEとスプシに知らせる

const env = (k) => (process.env[k] || "").trim();
const KV_URL = () => env("KV_REST_API_URL") || env("UPSTASH_REDIS_REST_URL");
const KV_TOKEN = () => env("KV_REST_API_TOKEN") || env("UPSTASH_REDIS_REST_TOKEN");

export const TIER_NAME = { "480": "診断レポート", "980": "攻略レポート", "1980": "個別戦略書", "3980": "仙人の秘伝書" };
// verify-paid と同じ決め方：実際に支払われた金額でプランを決める（想定外の金額の時だけ metadata.tier）
export const tierOf = (cs) =>
  ({ 480: "480", 980: "980", 1980: "1980", 3980: "3980" })[cs?.amount_total] || cs?.metadata?.tier || "480";

async function kv(cmd) {
  if (!KV_URL() || !KV_TOKEN()) return { skipped: true };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(KV_URL(), {
      method: "POST",
      headers: { Authorization: `Bearer ${KV_TOKEN()}`, "Content-Type": "application/json" },
      body: JSON.stringify(cmd),
      signal: ctrl.signal,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) return { skipped: true };
    return { result: j.result };
  } catch (e) {
    console.warn("[paid] kv failed", String(e));
    return { skipped: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function getCheckoutSession(sessionId) {
  const key = env("STRIPE_SECRET_KEY");
  if (!key) throw new Error("Missing STRIPE_SECRET_KEY");
  const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data || typeof data !== "object") {
    const err = new Error(`stripe ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return data;
}

const SID_RE = /^cs_[A-Za-z0-9_]{10,200}$/;

// 戻り値：{ ok: true, tier, session } / { ok: false, status, reason }
export async function checkPaid(sessionId, token) {
  if (typeof sessionId !== "string" || !SID_RE.test(sessionId) || typeof token !== "string" || !token) {
    return { ok: false, status: 402, reason: "missing_payment" };
  }
  let cs;
  try {
    cs = await getCheckoutSession(sessionId);
  } catch (e) {
    // 存在しない session は 402、Stripe に聞けなかった時は 502（画面はやり直しを案内する）
    if (e.status === 404 || e.status === 400) return { ok: false, status: 402, reason: "unknown_session" };
    console.error("[paid] stripe check failed", String(e));
    return { ok: false, status: 502, reason: "stripe_unreachable" };
  }
  if (cs.mode !== "payment" || cs.payment_status !== "paid") return { ok: false, status: 402, reason: "payment_not_paid" };
  if (token !== cs.metadata?.token && token !== cs.client_reference_id) return { ok: false, status: 402, reason: "token_mismatch" };
  if (cs.metadata?.product && cs.metadata.product !== "koiguru_paid_report") return { ok: false, status: 402, reason: "product_mismatch" };
  return { ok: true, tier: tierOf(cs), session: cs };
}

// 1つの購入で呼べる回数（画面の「もう一度生成する」は最大2回、別のブラウザでの作り直し・付録の作り直しを足しても届かない数）
export async function allowUse(kind, sessionId, limit) {
  const key = `koi:paiduse:${kind}:${sessionId}`;
  const r = await kv(["INCR", key]);
  if (r.skipped) return true; // Redis が使えない時は止めない（支払いは確かめ済み）
  if (r.result === 1) await kv(["EXPIRE", key, String(60 * 60 * 24 * 30)]);
  return Number(r.result) <= limit;
}

// ───────── 購入の知らせ（Stripe の Webhook から） ─────────
// 決済後の画面に戻らなかった人にも完全版を届けられるよう、受け取りURLと購入者のメールをオーナーのLINEに送る。
// 送り先：LINE_OWNER_USER_ID（カンマ区切り）。空なら、LINE_UNLIMITED_HASHES の人が LINE で話した時に覚えた koi:line:owner_uids
async function ownerUids() {
  const fromEnv = env("LINE_OWNER_USER_ID").split(",").map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) return fromEnv;
  const r = await kv(["SMEMBERS", "koi:line:owner_uids"]);
  return Array.isArray(r.result) ? r.result.filter((s) => typeof s === "string" && s) : [];
}

async function pushOwner(text) {
  const tokenLine = env("LINE_CHANNEL_ACCESS_TOKEN");
  const to = await ownerUids();
  if (!tokenLine || !to.length) {
    console.error("[paid] owner notice skipped (no LINE token or owner id)");
    return false;
  }
  let ok = true;
  for (const uid of to.slice(0, 3)) {
    try {
      const r = await fetch("https://api.line.me/v2/bot/message/push", {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenLine}`, "Content-Type": "application/json" },
        body: JSON.stringify({ to: uid, messages: [{ type: "text", text: text.slice(0, 4900) }] }),
      });
      if (!r.ok) {
        ok = false;
        console.error("[paid] owner push failed", r.status, (await r.text()).slice(0, 200));
      }
    } catch (e) {
      ok = false;
      console.error("[paid] owner push failed", String(e));
    }
  }
  return ok;
}

async function logPurchase(cs, tier) {
  const url = env("LOG_WEBHOOK_URL");
  if (!url) return;
  const token = String(cs.metadata?.token || cs.client_reference_id || "");
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // ブラウザから送る purchase と分けて数える（同じ購入が両方に出る。差が「決済後の画面に戻らなかった購入」）
        event: "purchase_server",
        ts: new Date().toISOString(),
        tier,
        price: String(cs.amount_total ?? ""),
        plan_name: TIER_NAME[tier] || "不明",
        token: token.slice(0, 8),
        report: `pm=${(cs.payment_method_types || []).join("+")}`,
      }),
    });
  } catch (e) {
    console.warn("[paid] purchase log failed", String(e));
  }
}

export function receiveUrl(cs, tier) {
  const app = env("NEXT_PUBLIC_APP_URL").replace(/\/+$/, "");
  const token = String(cs.metadata?.token || cs.client_reference_id || "");
  return `${app}/paid-success.html?token=${encodeURIComponent(token)}&session_id=${encodeURIComponent(cs.id)}&tier=${encodeURIComponent(tier)}`;
}

// 戻り値：sent（知らせた）／dup（同じ購入は知らせ済み）／skip（有料レポートの支払い済みではない）
export async function notifyPurchase(sessionId) {
  const cs = await getCheckoutSession(sessionId); // 届いた中身は信じず、Stripe に聞き直す
  if (cs.mode !== "payment" || cs.payment_status !== "paid") return "skip";
  if (cs.metadata?.product !== "koiguru_paid_report") return "skip";
  const once = await kv(["SET", `koi:paidnotice:${cs.id}`, "1", "NX", "EX", String(60 * 60 * 24 * 30)]);
  if (!once.skipped && once.result !== "OK") return "dup";

  const tier = tierOf(cs);
  await logPurchase(cs, tier);
  const yen = Number(cs.amount_total || 0).toLocaleString("ja-JP");
  const email = cs.customer_details?.email || "（メールなし）";
  const pm = (cs.payment_method_types || []).join("・");
  const text = [
    `【購入】¥${yen} ${TIER_NAME[tier] || ""}（${pm}）`,
    `購入者：${email}`,
    "",
    "決済後の画面に戻れなかった人には、この受け取りURLを送ってください（別の端末でも7日以内なら作れます）：",
    receiveUrl(cs, tier),
  ].join("\n");
  await pushOwner(text);
  return "sent";
}
