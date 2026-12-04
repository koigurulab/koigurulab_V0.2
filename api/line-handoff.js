// api/line-handoff.js
// Webの相談を、LINEの仙人に引き継ぐための合言葉を作る
// 相談の要点だけを7日間サーバーに置き、LINEで合言葉が送られたら仙人の記憶に移して消す

import crypto from "crypto";

const TTL = 60 * 60 * 24 * 7; // 7日
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 見間違えやすい I O 0 1 を除く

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

const cut = (v, n) => String(v ?? "").slice(0, n);

// 購入者特典：30日間、1日5回まで（ふつうは3回）。Stripeで支払い済みを確かめてからつける
const PERK_DAYS = 30;
const PERK_DAILY = 5;
const PERK_MAX_CODES = 3; // 1つの購入で特典つきの合言葉を作れる回数（作り直し用に少し余裕をもたせる）
const TIER_BY_AMOUNT = { 480: "480", 980: "980", 1980: "1980", 3980: "3980" };

async function verifyPurchase(sessionId) {
  const key = (process.env.STRIPE_SECRET_KEY || "").trim();
  if (!key || !/^cs_[A-Za-z0-9_]+$/.test(String(sessionId || ""))) return null;
  try {
    const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!r.ok) return null;
    const s = await r.json();
    if (s.payment_status !== "paid") return null;
    return { tier: TIER_BY_AMOUNT[s.amount_total] || String(s.metadata?.tier || "") };
  } catch (e) {
    console.warn("[handoff] stripe check failed", String(e));
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ error: "storage not ready" });

  const { profile = {}, summary = {}, dialog = [], paid = null } = req.body || {};

  // 購入者特典（決済後のレポート画面から来た時だけ）
  let perk = null;
  if (paid && paid.session_id) {
    const v = await verifyPurchase(paid.session_id);
    if (v) {
      const n = await redis(["INCR", `koi:perk:${paid.session_id}`]);
      if (n === 1) await redis(["EXPIRE", `koi:perk:${paid.session_id}`, String(60 * 60 * 24 * PERK_DAYS)]);
      if (n <= PERK_MAX_CODES) perk = { daily: PERK_DAILY, until: Date.now() + PERK_DAYS * 24 * 3600e3, tier: v.tier };
    }
  }

  // 仙人が続きを話すのに要るものだけを残す（長さも切る）
  const keepProfile = {};
  ["name", "gender", "selfMBTI", "selfLove", "targetGender", "targetMBTI", "targetLove",
   "ageRange", "status", "relation", "meeting", "worry", "mental", "style"].forEach((k) => {
    if (profile[k]) keepProfile[k] = cut(profile[k], k === "worry" || k === "mental" ? 400 : 40);
  });
  const traits = Array.isArray(summary.partner_key_traits) ? summary.partner_key_traits.slice(0, 5).map((t) => cut(t, 40)) : [];
  const webSummary = [
    summary.title ? `タイトル：${cut(summary.title, 60)}` : "",
    summary.opening_current_position ? `現在地：${cut(summary.opening_current_position, 400)}` : "",
    traits.length ? `あの人の特徴：${traits.join("、")}` : "",
  ].filter(Boolean).join("\n");
  const keepDialog = (Array.isArray(dialog) ? dialog : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && m.text)
    .slice(-6)
    .map((m) => ({ role: m.role, content: cut(m.text, 600) }));

  let code = "";
  for (let i = 0; i < 5; i++) {
    code = Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
    const ok = await redis(["SET", `koi:handoff:${code}`, JSON.stringify({ profile: keepProfile, webSummary, dialog: keepDialog, perk, createdAt: new Date().toISOString() }), "EX", String(TTL), "NX"]);
    if (ok === "OK") break;
    code = "";
  }
  if (!code) return res.status(500).json({ error: "could not create code" });

  return res.status(200).json({ code, perk: !!perk });
}
