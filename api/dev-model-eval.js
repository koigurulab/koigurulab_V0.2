// 一時的なモデル比較用（プレビューだけで動く）。マージ前に削除する
// 本物のハンドラをそのまま呼び、モデルだけ差し替えて、時間・トークン・費用・出力を記録する
import { modelOverride } from "./_openai.js";
import { FX } from "./_eval-fixtures.js";
import chatHandler from "./chat.js";
import summaryHandler from "./paid-summary.js";
import freeHandler from "./free-report-stream.js";
import paidHandler from "./paid-report.js";
import toolsHandler from "./paid-tools.js";

export const config = { maxDuration: 300 };

const PRICE = { // USD / 1M tokens（Standard）
  "gpt-4.1": [2, 0.5, 8], "gpt-4.1-mini": [0.4, 0.1, 1.6],
  "gpt-6-luna": [0.1, 0.01, 0.5], "gpt-6.1-terra": [1, 0.05, 5], "gpt-6.2-sol": [2, 0.1, 10],
};
const yen = (model, u) => {
  const p = PRICE[model]; if (!p || !u) return null;
  const cached = u.prompt_tokens_details?.cached_tokens || 0;
  return Math.round((((u.prompt_tokens - cached) * p[0] + cached * p[1] + u.completion_tokens * p[2]) / 1e6) * 150 * 100) / 100;
};

// OpenAI への呼び出しを横から見て、使ったトークンを記録する（この関数の中だけ）
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opt = {}) => {
  const st = modelOverride.getStore();
  if (!st || !String(url).includes("api.openai.com")) return realFetch(url, opt);
  const body = JSON.parse(opt.body);
  if (body.stream) body.stream_options = { include_usage: true };
  st.__req.push({ model: body.model, effort: body.reasoning_effort || "", params: Object.keys(body).filter((k) => !["messages", "response_format", "model"].includes(k)) });
  const r = await realFetch(url, { ...opt, body: JSON.stringify(body) });
  if (!r.ok) return r;
  if (!body.stream) { r.clone().json().then((j) => { st.__usage = j.usage; }).catch(() => {}); return r; }
  const [a, b] = r.body.tee();
  st.__usageDone = (async () => {
    const rd = b.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) { const { done, value } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true });
      const parts = buf.split("\n\n"); buf = parts.pop() || "";
      for (const p of parts) { const l = p.split("\n").find((x) => x.startsWith("data: ")); if (!l) continue; const d = l.slice(6).trim(); if (d === "[DONE]") continue;
        try { const j = JSON.parse(d); if (j.usage) st.__usage = j.usage; } catch {} } }
  })();
  return new Response(a, { status: r.status, headers: r.headers });
};

function fakeRes() {
  const r = { statusCode: 200, headersSent: false, chunks: [], t0: Date.now(), tFirst: null, tEnd: null };
  r.setHeader = () => {}; r.flushHeaders = () => { r.headersSent = true; };
  r.status = (c) => { r.statusCode = c; return r; };
  r.write = (s) => { if (r.tFirst == null) r.tFirst = Date.now(); r.chunks.push(String(s)); r.headersSent = true; return true; };
  r.end = (s) => { if (s) r.write(s); r.tEnd = Date.now(); };
  r.send = (s) => { r.body = s; r.tEnd = Date.now(); return r; };
  r.json = (o) => { r.body = o; r.tEnd = Date.now(); return r; };
  return r;
}

async function run(key, cfg, handler, body) {
  const [model, effort = ""] = cfg.split(":");
  const st = { [key]: { model, effort }, __req: [], __usage: null, __usageDone: null };
  const res = fakeRes();
  await modelOverride.run(st, () => handler({ method: "POST", body }, res));
  if (st.__usageDone) await st.__usageDone.catch(() => {});
  const text = res.chunks.join("");
  const out = res.body !== undefined ? res.body : text;
  return {
    cfg, status: res.statusCode, req: st.__req,
    ms: (res.tEnd || Date.now()) - res.t0, firstMs: res.tFirst ? res.tFirst - res.t0 : null,
    chars: typeof out === "string" ? out.length : JSON.stringify(out).length,
    usage: st.__usage ? { in: st.__usage.prompt_tokens, out: st.__usage.completion_tokens, reasoning: st.__usage.completion_tokens_details?.reasoning_tokens || 0 } : null,
    yen: yen(model, st.__usage), out,
  };
}

const kv = async (cmd) => {
  const r = await realFetch(process.env.KV_REST_API_URL, { method: "POST", headers: { Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}` }, body: JSON.stringify(cmd) });
  return (await r.json()).result;
};
const save = (k, v) => kv(["SET", `koi:eval:${k}`, JSON.stringify(v), "EX", 172800]);
const load = async (k) => { const s = await kv(["GET", `koi:eval:${k}`]); return s ? JSON.parse(s) : null; };

export default async function handler(req, res) {
  if (process.env.VERCEL_ENV !== "preview") return res.status(404).end();
  const q = req.query || {};
  try {
    if (q.get) return res.status(200).json((await load(q.get)) || { missing: q.get });
    // 比較は終わったので、新しく生成するのは止めておく（共有リンクから費用が発生しないように）
    if (!process.env.EVAL_RUN_ENABLED) return res.status(403).json({ error: "生成は止めてある" });
    const cfg = String(q.cfg || "");
    if (q.step === "chat") {
      const results = await Promise.all(FX.chat.map((b, i) => run("CHAT", cfg, chatHandler, b).then((r) => ({ label: FX.chatLabels[i], ...r }))));
      await save(`chat:${cfg}`, { cfg, results });
      return res.status(200).json({ cfg, results });
    }
    if (q.step === "summary") {
      const r = await run("SUMMARY", cfg, summaryHandler, FX.summaryBody);
      await save(`summary:${cfg}`, r);
      return res.status(200).json(r);
    }
    const src = await load(`summary:${q.src}`);
    if (!src || typeof src.out !== "object") return res.status(400).json({ error: "no summary " + q.src });
    const tier = String(q.tier || "3980");
    if (q.step === "free") {
      const r = await run("FREE_REPORT", cfg, freeHandler, src.out);
      await save(`free:${cfg}:${q.src}`, r); return res.status(200).json(r);
    }
    if (q.step === "paid") {
      const r = await run("PAID_REPORT", cfg, paidHandler, { summaryJson: src.out, tier });
      await save(`paid:${tier}:${cfg}:${q.src}`, r); return res.status(200).json(r);
    }
    if (q.step === "tools") {
      const rep = await load(`paid:${tier}:${q.report}:${q.src}`);
      const r = await run("PAID_TOOLS", cfg, toolsHandler, { summaryJson: src.out, tier, reportText: rep?.out || "" });
      await save(`tools:${tier}:${cfg}:${q.src}`, r); return res.status(200).json(r);
    }
    return res.status(400).json({ error: "step" });
  } catch (e) {
    return res.status(500).json({ error: String(e).slice(0, 500) });
  }
}
