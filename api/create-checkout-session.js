// /api/create-checkout-session.js

// 2026/12/13 に、PayPay で払った人が別のブラウザで決済後の画面に戻り、相談の設計図（localStorage）が見つからず、
// 完全版を受け取れなかった。決済の画面を作る時に設計図を7日間サーバーに置き、決済後の画面で見つからない時は
// verify-paid が支払いを確かめてから返す（koi:paidsrc:{token}）。置けなくても決済は止めない
const KV_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").trim();
const KV_TOKEN = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
const PAIDSRC_TTL = 60 * 60 * 24 * 7;
const TOKEN_RE = /^[A-Za-z0-9_-]{8,80}$/;
async function keepSummary(token, summaryJson) {
  if (!KV_URL || !KV_TOKEN || !TOKEN_RE.test(token)) return false;
  if (!summaryJson || typeof summaryJson !== "object" || Array.isArray(summaryJson)) return false;
  const s = JSON.stringify(summaryJson);
  if (s.length < 20 || s.length > 120000) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(KV_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(["SET", `koi:paidsrc:${token}`, s, "EX", String(PAIDSRC_TTL)]),
      signal: ctrl.signal,
    });
    const j = await r.json().catch(() => ({}));
    return r.ok && !j.error;
  } catch (e) {
    console.warn("[checkout] keep summary failed", String(e));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    const stripeSecretKey = (process.env.STRIPE_SECRET_KEY || "").trim();
    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "").trim(); // https://xxxxx.vercel.app

    if (!stripeSecretKey) return res.status(500).json({ error: "Missing STRIPE_SECRET_KEY" });
    if (!appUrl) return res.status(500).json({ error: "Missing NEXT_PUBLIC_APP_URL" });

    const { token, tier, summaryJson } = req.body || {};
    if (!token || typeof token !== "string") {
      return res.status(400).json({ error: "Invalid body. Expected { token }" });
    }

    // tier別の価格ID選択。知らないtierは断る（別の価格で決済されて、metadata.tierだけ違う値になるのを防ぐ）
    // ¥480は購入画面に出していないが、古い画面からの購入に備えて残す
    const tierStr = String(tier || "980");
    const priceMap = {
      "480":  (process.env.STRIPE_PRICE_ID || "").trim(),
      "980":  (process.env.STRIPE_PRICE_ID_980 || "").trim(),
      "1980": (process.env.STRIPE_PRICE_ID_1980 || "").trim(),
      "3980": (process.env.STRIPE_PRICE_ID_3980 || "").trim(),
    };
    if (!Object.prototype.hasOwnProperty.call(priceMap, tierStr)) {
      return res.status(400).json({ error: "Unknown tier: " + tierStr });
    }
    const priceId = priceMap[tierStr];
    if (!priceId) return res.status(500).json({ error: "Missing STRIPE_PRICE_ID for tier " + tierStr });

    // 成功/キャンセルの戻り先（同一ドメイン）
    const successUrl = `${appUrl}/paid-success.html?token=${encodeURIComponent(token)}&session_id={CHECKOUT_SESSION_ID}&tier=${encodeURIComponent(tierStr)}`;
    const cancelUrl = `${appUrl}/paid-cancel.html?token=${encodeURIComponent(token)}`;

    // Stripe REST APIでCheckout Session作成（SDK不要）
    const params = new URLSearchParams();
    params.append("mode", "payment");
    params.append("line_items[0][price]", priceId);
    params.append("line_items[0][quantity]", "1");
    params.append("success_url", successUrl);
    params.append("cancel_url", cancelUrl);

    // 追跡用（任意）
    params.append("client_reference_id", token);
    params.append("metadata[token]", token);
    params.append("metadata[tier]", tierStr);
    params.append("metadata[product]", "koiguru_paid_report");

    const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Bearer ${stripeSecretKey}`,
      },
      body: params.toString(),
    });

    const data = await stripeRes.json();
    if (!stripeRes.ok) {
      return res.status(500).json({ error: "Stripe API error", detail: data });
    }

    const kept = await keepSummary(token, summaryJson);
    return res.status(200).json({ url: data.url, kept });
  } catch (err) {
    return res.status(500).json({ error: "Unexpected server error", detail: String(err) });
  }
}
