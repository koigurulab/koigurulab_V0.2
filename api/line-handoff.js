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

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ error: "storage not ready" });

  const { profile = {}, summary = {}, dialog = [] } = req.body || {};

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
    const ok = await redis(["SET", `koi:handoff:${code}`, JSON.stringify({ profile: keepProfile, webSummary, dialog: keepDialog, createdAt: new Date().toISOString() }), "EX", String(TTL), "NX"]);
    if (ok === "OK") break;
    code = "";
  }
  if (!code) return res.status(500).json({ error: "could not create code" });

  return res.status(200).json({ code });
}
