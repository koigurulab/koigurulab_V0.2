// api/_funnel.js（_ で始まるので API にはならない。関数12個の上限に数えない）
// オーナー専用のファネル進捗（funnel.html）の集計。GET /api/log?action=funnel から呼ぶ（2026/12/18〜）
//   GA4 Data API … 段ごとの総ユーザー数（直近7日・その前の7日・今月）
//   Stripe       … 有料レポートの購入数と売上（GA4 の purchase は決済後の画面に戻らないと数えられないので使わない）
// 追加ライブラリなし。GA4 の認証はサービスアカウントの鍵で JWT を作り、Node の crypto で署名する
//
// 環境変数
//   FUNNEL_KEY      … ページを開く合言葉（必須。空ならこの機能は動かない）
//   GA4_PROPERTY_ID … GA4 のプロパティID（数字。恋ぐるラボは 520220861）
//   GA4_SA_JSON     … サービスアカウントの鍵の JSON（そのまま、または base64）。GA4 で「閲覧者」にしておく
//   STRIPE_SECRET_KEY … 既存

import crypto from "node:crypto";

const env = (k) => (process.env[k] || "").trim();

// kpi/targets.csv の Web の売上（web_revenue）と無料レポート（free_reports）。kpi/ は本番に出ないのでここに写す
// targets.csv を変えたらここも揃える
const TARGETS = {
  "2027-01": { plan: { web: 33000, free: 600 }, floor: { web: 22500, free: 450 } },
  "2027-02": { plan: { web: 55440, free: 900 }, floor: { web: 27500, free: 550 } },
  "2027-03": { plan: { web: 85800, free: 1300 }, floor: { web: 35000, free: 700 } },
  "2027-04": { plan: { web: 124200, free: 1800 }, floor: { web: 42500, free: 850 } },
  "2027-05": { plan: { web: 165600, free: 2400 }, floor: { web: 50000, free: 1000 } },
  "2027-06": { plan: { web: 207000, free: 3000 }, floor: { web: 60000, free: 1200 } },
};

// 並び順がファネルの段。visit は session_start（LP と10秒診断のどちらから来た人も数える）
export const STEPS = [
  { key: "visit", event: "session_start", label: "サイトに来た人" },
  { key: "chat", event: "chat_view", label: "相談を始めた人" },
  { key: "free", event: "free_report_shown", label: "無料レポートを見た人" },
  { key: "paywall", event: "paywall_shown", label: "購入画面を見た人" },
  { key: "checkout", event: "begin_checkout", label: "決済に進んだ人" },
];

const JST = 9 * 3600 * 1000;
const pad = (n) => String(n).padStart(2, "0");
// JST の日付（0時）を UTC の ms で返す。offsetDays 日前
function jstMidnight(nowMs, offsetDays = 0) {
  const j = new Date(nowMs + JST);
  return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate() - offsetDays) - JST;
}
const jstYmd = (ms) => {
  const j = new Date(ms + JST);
  return `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`;
};

export function periods(nowMs = Date.now()) {
  const today = jstMidnight(nowMs, 0);
  const j = new Date(nowMs + JST);
  const monthStart = Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), 1) - JST;
  const nextMonth = Date.UTC(j.getUTCFullYear(), j.getUTCMonth() + 1, 1) - JST;
  const day = 86400000;
  return {
    cur: { start: today - 6 * day, end: nowMs },
    prev: { start: today - 13 * day, end: today - 6 * day },
    month: { start: monthStart, end: nowMs },
    month_key: `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}`,
    days_in_month: Math.round((nextMonth - monthStart) / day),
    days_passed: Math.floor((today - monthStart) / day) + 1, // 今日を含む
  };
}

// ── GA4 ──
function saKey() {
  const raw = env("GA4_SA_JSON");
  if (!raw) throw new Error("Missing GA4_SA_JSON");
  const text = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  const j = JSON.parse(text);
  if (!j.client_email || !j.private_key) throw new Error("GA4_SA_JSON has no client_email/private_key");
  return { email: j.client_email, key: j.private_key.replace(/\\n/g, "\n") };
}

const b64url = (s) => Buffer.from(s).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

let tokenCache = { token: "", exp: 0 };
async function googleToken(fetchImpl) {
  if (tokenCache.token && tokenCache.exp > Date.now() + 60000) return tokenCache.token;
  const { email, key } = saKey();
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(
    JSON.stringify({
      iss: email,
      scope: "https://www.googleapis.com/auth/analytics.readonly",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const sig = crypto.createSign("RSA-SHA256").update(`${head}.${claim}`).sign(key);
  const jwt = `${head}.${claim}.${sig.toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}`;
  const r = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }).toString(),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`google token failed: ${r.status} ${j.error || ""}`);
  tokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}

export async function ga4Counts(p, fetchImpl = fetch) {
  const prop = env("GA4_PROPERTY_ID").replace(/^properties\//, "");
  if (!prop) throw new Error("Missing GA4_PROPERTY_ID");
  const token = await googleToken(fetchImpl);
  const ranges = ["cur", "prev", "month"].map((name) => ({
    name,
    startDate: jstYmd(p[name].start),
    endDate: jstYmd(p[name].end - 1),
  }));
  const r = await fetchImpl(`https://analyticsdata.googleapis.com/v1beta/properties/${prop}:runReport`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      dateRanges: ranges,
      dimensions: [{ name: "eventName" }],
      metrics: [{ name: "totalUsers" }],
      dimensionFilter: {
        filter: { fieldName: "eventName", inListFilter: { values: STEPS.map((s) => s.event) } },
      },
      limit: 100,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`ga4 runReport failed: ${r.status} ${j?.error?.message || ""}`);
  // 日付の範囲が2つ以上ある時、行の最後の dimension が範囲の名前になる
  const out = { cur: {}, prev: {}, month: {} };
  for (const row of j.rows || []) {
    const ev = row.dimensionValues?.[0]?.value;
    const range = row.dimensionValues?.[1]?.value;
    const v = Number(row.metricValues?.[0]?.value || 0);
    if (out[range] && ev) out[range][ev] = v;
  }
  return out;
}

// ── Stripe ──
// 有料レポート（metadata.product=koiguru_paid_report、無い古い決済は金額で判断）だけ。ばあやと同じアカウントなので絞る
const PAID_AMOUNTS = new Set([480, 980, 1980, 3980]);
export const isKoiReport = (cs) =>
  cs?.mode === "payment" &&
  cs?.payment_status === "paid" &&
  (cs?.metadata?.product === "koiguru_paid_report" ||
    (!cs?.metadata?.product && cs?.metadata?.token && PAID_AMOUNTS.has(cs?.amount_total)));

export async function stripeSales(p, fetchImpl = fetch) {
  const key = env("STRIPE_SECRET_KEY");
  if (!key) throw new Error("Missing STRIPE_SECRET_KEY");
  const since = Math.floor(Math.min(p.prev.start, p.month.start) / 1000);
  const sessions = [];
  let after = "";
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ limit: "100", status: "complete", "created[gte]": String(since) });
    if (after) q.set("starting_after", after);
    const r = await fetchImpl(`https://api.stripe.com/v1/checkout/sessions?${q}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`stripe list failed: ${r.status} ${j?.error?.message || ""}`);
    sessions.push(...(j.data || []));
    if (!j.has_more || !j.data?.length) break;
    after = j.data[j.data.length - 1].id;
  }
  const out = {};
  for (const name of ["cur", "prev", "month"]) {
    const s = Math.floor(p[name].start / 1000);
    const e = Math.floor(p[name].end / 1000);
    const hit = sessions.filter((cs) => isKoiReport(cs) && cs.created >= s && cs.created < e);
    out[name] = { count: hit.length, revenue: hit.reduce((a, cs) => a + (cs.amount_total || 0), 0) };
  }
  return out;
}

// ── まとめ ──
let cache = { at: 0, data: null };
const CACHE_MS = 10 * 60 * 1000;

export async function buildFunnel({ refresh = false, nowMs = Date.now(), fetchImpl = fetch } = {}) {
  if (!refresh && cache.data && nowMs - cache.at < CACHE_MS) return { ...cache.data, cached: true };
  const p = periods(nowMs);
  const [ga, st] = await Promise.allSettled([ga4Counts(p, fetchImpl), stripeSales(p, fetchImpl)]);
  const errors = [];
  if (ga.status === "rejected") errors.push(String(ga.reason?.message || ga.reason));
  if (st.status === "rejected") errors.push(String(st.reason?.message || st.reason));
  const g = ga.status === "fulfilled" ? ga.value : null;
  const s = st.status === "fulfilled" ? st.value : null;

  const stepsFor = (name) => [
    ...STEPS.map((x) => ({ key: x.key, label: x.label, users: g ? g[name][x.event] || 0 : null })),
    { key: "purchase", label: "購入した人（Stripe）", users: s ? s[name].count : null },
  ];
  const t = TARGETS[p.month_key] || null;
  const monthRev = s ? s.month.revenue : null;
  const left = p.days_in_month - p.days_passed + 1; // 今日を含む残り日数
  const data = {
    ok: errors.length === 0,
    errors,
    generated_at: new Date(nowMs).toISOString(),
    ranges: {
      cur: [jstYmd(p.cur.start), jstYmd(p.cur.end - 1)],
      prev: [jstYmd(p.prev.start), jstYmd(p.prev.end - 1)],
      month: [jstYmd(p.month.start), jstYmd(p.month.end - 1)],
    },
    cur: { steps: stepsFor("cur"), revenue: s ? s.cur.revenue : null },
    prev: { steps: stepsFor("prev"), revenue: s ? s.prev.revenue : null },
    month: {
      key: p.month_key,
      days_passed: p.days_passed,
      days_in_month: p.days_in_month,
      revenue: monthRev,
      purchases: s ? s.month.count : null,
      free_reports: g ? g.month.free_report_shown || 0 : null,
      target: t,
      need_per_day: t && monthRev != null ? Math.max(0, Math.ceil((t.plan.web - monthRev) / Math.max(1, left))) : null,
    },
  };
  if (data.ok) cache = { at: nowMs, data };
  return data;
}

export function keyOk(given) {
  const want = env("FUNNEL_KEY");
  if (!want || !given) return false;
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(want).digest();
  return crypto.timingSafeEqual(a, b);
}
