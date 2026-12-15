// api/line-handoff.js
// Webの相談を、LINEの仙人に引き継ぐための合言葉を作る
// 相談の要点（と、2026/12〜はレポートの本文・付録）を7日間サーバーに置き、LINEで合言葉が送られたら
// 仙人の記憶に移し、レポートはLINEに届けてから消す（届けた後の付録の残りだけ、受け取りボタン用に30日置く）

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
const REPORT_MAX = 24000;   // 完全版は約1.3万字。余裕をみて切る
const APPENDIX_MAX = 16000; // 付録（LINEテンプレ・判定表など）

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

  const { profile = {}, summary = {}, dialog = [], paid = null, report = null } = req.body || {};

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
  // レポートで伝えたお主の恋のクセ（題名だけ）。無料の人は無料レポートで見せた2つだけ、完全版の人は5つ全部
  const kuseAll = Array.isArray(summary.fortune_traits) ? summary.fortune_traits.map((t) => cut(typeof t === "string" ? t : t?.title, 40)).filter(Boolean) : [];
  const kuse = kuseAll.slice(0, perk || (report && report.kind === "paid") ? 5 : 2);
  const webSummary = [
    summary.title ? `タイトル：${cut(summary.title, 60)}` : "",
    summary.opening_current_position ? `現在地：${cut(summary.opening_current_position, 400)}` : "",
    traits.length ? `あの人の特徴：${traits.join("、")}` : "",
    kuse.length ? `レポートで伝えたお主の恋のクセ：${kuse.join("／")}` : "",
  ].filter(Boolean).join("\n");
  const keepDialog = (Array.isArray(dialog) ? dialog : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && m.text)
    .slice(-6)
    .map((m) => ({ role: m.role, content: cut(m.text, 600) }));

  // LINEに保存するレポート（無料レポート、または完全版と付録）。LINEの1通は5,000字までなので、届ける側で分ける
  let keepReport = null;
  if (report && typeof report.text === "string" && report.text.trim()) {
    const kind = report.kind === "paid" ? "paid" : "free";
    keepReport = {
      kind,
      title: cut(report.title, 80),
      text: cut(report.text, REPORT_MAX),
      appendix: kind === "paid" ? cut(report.appendix, APPENDIX_MAX) : "",
      tier: kind === "paid" ? cut(perk?.tier || report.tier, 8) : "",
      verified: kind === "paid" && !!perk, // 支払いを確かめられた時だけ、お礼（相談室のお試し）をつける
    };
  }

  let code = "";
  for (let i = 0; i < 5; i++) {
    code = Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
    const ok = await redis(["SET", `koi:handoff:${code}`, JSON.stringify({ profile: keepProfile, webSummary, dialog: keepDialog, perk, report: keepReport, createdAt: new Date().toISOString() }), "EX", String(TTL), "NX"]);
    if (ok === "OK") break;
    code = "";
  }
  if (!code) return res.status(500).json({ error: "could not create code" });

  return res.status(200).json({ code, perk: !!perk, report: !!keepReport });
}
