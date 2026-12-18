// /pages/api/verify-paid.js
// 目的：Stripe Checkout の session_id が「支払い完了」かをサーバ側で検証する
// 前提：create-checkout-session.js で success_url に
//   ...paid-success.html?token=...&session_id={CHECKOUT_SESSION_ID}
// を付けていること（session_id がURLに来る）

import { notifyPurchase } from "./_paid.js";

// Stripe の Webhook もここで受ける（Vercel Hobby は関数12個が上限なので、新しいファイルにせず同居させる。2026/12/18〜）
// Stripe の管理画面で、エンドポイント {本番URL}/api/verify-paid に checkout.session.completed と
// checkout.session.async_payment_succeeded を送るよう登録する。届いた中身は信じず、session の id で Stripe に聞き直すので、
// 署名の秘密鍵は要らない（偽の通知では、本当に支払い済みの購入しか知らせられず、同じ購入は1回しか知らせない）
const WEBHOOK_TYPES = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);

// 決済後の画面に設計図が無い時（別のブラウザで戻った時など）、支払いを確かめてから、
// create-checkout-session が7日間置いた設計図（koi:paidsrc:{token}）を返す（restore: true の時だけ）
const KV_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").trim();
const KV_TOKEN = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
async function loadKeptSummary(token) {
  if (!KV_URL || !KV_TOKEN || !/^[A-Za-z0-9_-]{8,80}$/.test(String(token || ""))) return null;
  try {
    const r = await fetch(KV_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(["GET", `koi:paidsrc:${token}`]),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error || !j.result) return null;
    const sj = JSON.parse(j.result);
    return sj && typeof sj === "object" ? sj : null;
  } catch (e) {
    console.warn("[verify-paid] restore failed", String(e));
    return null;
  }
}

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }

    const stripeSecretKey = (process.env.STRIPE_SECRET_KEY || "").trim();
    if (!stripeSecretKey) {
      return res.status(500).json({ ok: false, error: "Missing STRIPE_SECRET_KEY" });
    }

    // Stripe の Webhook（event オブジェクト）
    if (req.body && req.body.object === "event") {
      const ev = req.body;
      const sid = ev.data?.object?.id;
      if (!WEBHOOK_TYPES.has(ev.type) || typeof sid !== "string" || !/^cs_[A-Za-z0-9_]{10,200}$/.test(sid)) {
        return res.status(200).json({ received: true, ignored: true });
      }
      try {
        const result = await notifyPurchase(sid);
        return res.status(200).json({ received: true, result });
      } catch (e) {
        // Stripe に聞けなかった時は 500 を返し、Stripe にやり直してもらう
        console.error("[verify-paid] webhook failed", String(e));
        return res.status(500).json({ received: false });
      }
    }

    const { session_id, token, restore } = req.body || {};
    if (!session_id || typeof session_id !== "string") {
      return res.status(400).json({ ok: false, error: "Invalid body. Expected { session_id, token? }" });
    }

    // Stripe Checkout Session を取得（REST API）
    // expand は必須ではないが、デバッグ/将来拡張用に付けておく
    const url =
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(session_id)}` +
      `?expand%5B%5D=payment_intent&expand%5B%5D=line_items`;

    const stripeRes = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${stripeSecretKey}`,
      },
    });

    const data = await stripeRes.json().catch(() => null);

    if (!stripeRes.ok || !data || typeof data !== "object") {
      // Stripeのエラーはdetailとして返す（フロントでは表示しない想定）
      return res.status(500).json({
        ok: false,
        error: "Stripe API error",
        detail: data || { message: "failed to parse stripe response" },
      });
    }

    // === ここから検証ロジック ===
    // Stripe Checkout Session オブジェクト例：
    // data.mode === "payment"
    // data.payment_status === "paid"
    // data.status === "complete" など（環境により）
    const mode = data.mode;
    const paymentStatus = data.payment_status;
    const status = data.status;

    if (mode !== "payment") {
      return res.status(200).json({
        ok: false,
        reason: "mode_is_not_payment",
        mode,
        payment_status: paymentStatus,
        status,
      });
    }

    // 支払い完了判定：payment_status が paid であること
    // （保守的に status=complete も参考値として返す）
    if (paymentStatus !== "paid") {
      return res.status(200).json({
        ok: false,
        reason: "payment_not_paid",
        mode,
        payment_status: paymentStatus,
        status,
      });
    }

    // token ひも付け検証（可能なら必ずやる）
    // create-checkout-session 側で
    //   params.append("client_reference_id", token);
    //   params.append("metadata[token]", token);
    // を設定している前提
    const metaToken = data.metadata?.token;
    const refToken = data.client_reference_id;

    if (token && typeof token === "string") {
      const match = token === metaToken || token === refToken;
      if (!match) {
        return res.status(200).json({
          ok: false,
          reason: "token_mismatch",
          payment_status: paymentStatus,
          status,
        });
      }
    }

    // （任意）商品整合性チェック：metadata.product を入れているなら照合
    // create-checkout-sessionで `metadata[product]=koiguru_paid_report` を付けている想定
    if (data.metadata?.product && data.metadata.product !== "koiguru_paid_report") {
      return res.status(200).json({
        ok: false,
        reason: "product_mismatch",
        payment_status: paymentStatus,
        status,
      });
    }

    // ここまで通ったら「支払い完了」判定
    // 設計図が手元に無い画面には、支払い済みのこの決済に結びついた設計図を返す
    const summaryJson = restore === true && token ? await loadKeptSummary(token) : null; // token は上で決済と一致を確かめ済み
    return res.status(200).json({
      ok: true,
      ...(restore === true ? { restored: !!summaryJson, summaryJson: summaryJson || undefined } : {}),
      payment_status: paymentStatus,
      status,
      // フロント側で必要なら参照できるように最小限返す
      session_id: data.id,
      // 実際に支払われた金額でプランを決める（金額が想定外の時だけmetadata.tierを使う）
      tier: ({ 480: "480", 980: "980", 1980: "1980", 3980: "3980" })[data.amount_total] || data.metadata?.tier || "480",
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: "Unexpected server error",
      detail: String(err),
    });
  }
}
