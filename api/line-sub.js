// api/line-sub.js
// LINEの「申し込む」ボタンから Stripe の申し込み画面へ送る短いリンク
// LINEのボタンはURLの長さに上限があるので、Checkout のURLは Redis に置き、ここで読み替える（23時間で消える）
// 2026/12/10〜 開いた記録（line_sub_open）をスプシに送る。案内を見た人のうち、申し込み画面まで来た人を数えるため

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

// 開いた記録を送る（待ちすぎないよう1.5秒で打ち切る。失敗しても申し込み画面には進める）
async function logOpen(h) {
  const url = env("LOG_WEBHOOK_URL");
  if (!url) return;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "line_sub_open", ts: new Date().toISOString(), token: h || "", plan_name: "" }),
      signal: ac.signal,
    });
  } catch (e) {
    console.warn("[line-sub] log failed", String(e));
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  const t = String(req.query?.t || "");
  let url = "";
  let h = "";
  if (/^[A-Za-z0-9_-]{8,32}$/.test(t) && REDIS_URL && REDIS_TOKEN) {
    try {
      const raw = String((await redisGet(`koi:subgo:${t}`)) || "");
      if (raw.startsWith("{")) {
        // 2026/12/10〜 の形：{ u: 申し込み画面のURL, h: ユーザーIDのハッシュ8文字 }
        try { const j = JSON.parse(raw); url = String(j.u || ""); h = /^[0-9a-f]{8}$/.test(String(j.h || "")) ? String(j.h) : ""; } catch { url = ""; }
      } else {
        url = raw; // それより前に作ったリンク
      }
    } catch (e) {
      console.warn("[line-sub] redis failed", String(e));
    }
  }
  // Stripe の申し込み画面にだけ送る（それ以外のURLには飛ばさない）
  if (/^https:\/\/checkout\.stripe\.com\//.test(url)) {
    await logOpen(h);
    res.statusCode = 302;
    res.setHeader("Location", url);
    return res.end();
  }
  res.statusCode = 302;
  res.setHeader("Location", "/line-sub.html?expired=1");
  return res.end();
}
