// api/line-sub.js
// LINEの「申し込む」ボタンから Stripe の申し込み画面へ送る短いリンク
// LINEのボタンはURLの長さに上限があるので、Checkout のURLは Redis に置き、ここで読み替える（23時間で消える）

const env = (k) => (process.env[k] || "").trim();
const REDIS_URL = env("KV_REST_API_URL") || env("UPSTASH_REDIS_REST_URL");
const REDIS_TOKEN = env("KV_REST_API_TOKEN") || env("UPSTASH_REDIS_REST_TOKEN");

async function redisGet(key) {
  const r = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(["GET", key]),
  });
  const j = await r.json();
  if (j.error) throw new Error("redis: " + j.error);
  return j.result;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  const t = String(req.query?.t || "");
  let url = "";
  if (/^[A-Za-z0-9_-]{8,32}$/.test(t) && REDIS_URL && REDIS_TOKEN) {
    try {
      url = String((await redisGet(`koi:subgo:${t}`)) || "");
    } catch (e) {
      console.warn("[line-sub] redis failed", String(e));
    }
  }
  // Stripe の申し込み画面にだけ送る（それ以外のURLには飛ばさない）
  if (/^https:\/\/checkout\.stripe\.com\//.test(url)) {
    res.statusCode = 302;
    res.setHeader("Location", url);
    return res.end();
  }
  res.statusCode = 302;
  res.setHeader("Location", "/line-sub.html?expired=1");
  return res.end();
}
