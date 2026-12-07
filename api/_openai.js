// /api/_openai.js — Web版のモデル設定とOpenAIの呼び出し（名前が _ で始まるので、Vercel の API にはならない）
//
// モデルは用途ごとに環境変数で差し替えられる（コードの変更は不要。gpt-4.1 / gpt-4.1-mini は2027/1/14にAPIで提供終了）
//   CHAT_MODEL / CHAT_EFFORT                 … 6往復の対話とタイプ解説（/api/chat）
//   SUMMARY_MODEL / SUMMARY_EFFORT           … レポートの設計図（/api/paid-summary）
//   FREE_REPORT_MODEL / FREE_REPORT_EFFORT   … 無料レポート（/api/free-report-stream）
//   PAID_REPORT_MODEL / PAID_REPORT_EFFORT   … 有料レポートの本文（/api/paid-report）
//   PAID_TOOLS_MODEL / PAID_TOOLS_EFFORT     … 有料レポートの付録（/api/paid-tools）
//   推論レベル：none / low / medium / high / xhigh / max（gpt-5 / gpt-6 / o系のみ。モデルにより使える値が違う）
import { AsyncLocalStorage } from "node:async_hooks";

// 既定（2026/12/5 に gpt-4.1 系と同じ相談で比べて決定）
//   チャット・設計図・付録：gpt-6-luna（速くて安い。質は 4.1 系と同等以上）
//   無料レポート：gpt-6.1-terra / none（購入につながる文章なので質を優先。1本約3円、60秒前後）
//   有料レポート：gpt-6-luna / medium（terra は1万字超で5分近くかかり、関数の上限300秒を超えるため。medium は文字数を守る）
export const MODEL_DEFAULTS = {
  CHAT: { model: "gpt-6-luna", effort: "low" },
  SUMMARY: { model: "gpt-6-luna", effort: "low" },
  FREE_REPORT: { model: "gpt-6.1-terra", effort: "none" },
  PAID_REPORT: { model: "gpt-6-luna", effort: "medium" },
  PAID_TOOLS: { model: "gpt-6-luna", effort: "low" },
};

const REASONING_RE = /^(gpt-5|gpt-6|o\d)/;
const REASONING_ROOM = 4000; // 推論レベルが none 以外の時、上限に足す分（推論のトークンも上限に含まれるため）
export const isReasoningModel = (model) => REASONING_RE.test(model);

// 比較の時だけ、呼び出しごとにモデルを差し替える（ふだんは空）
export const modelOverride = new AsyncLocalStorage();

export function modelFor(key) {
  const o = modelOverride.getStore()?.[key];
  if (o) return { model: o.model, effort: isReasoningModel(o.model) ? o.effort || "" : "" };
  const d = MODEL_DEFAULTS[key];
  const model = (process.env[`${key}_MODEL`] || "").trim() || d.model;
  const envEffort = (process.env[`${key}_EFFORT`] || "").trim();
  // モデルを環境変数で変えた時は、既定の推論レベルを引き継がない（gpt-4.1 などに推論レベルを渡さないため）
  const effort = envEffort || (model === d.model ? d.effort : isReasoningModel(model) ? "low" : "");
  return { model, effort: isReasoningModel(model) ? effort : "" };
}

// モデルに合わせて Chat Completions のパラメータを作る
//   推論モデル：max_completion_tokens（推論の分も含む）と reasoning_effort。temperature は渡せない
//   それ以外（gpt-4.1 など）：max_tokens と temperature
export function chatParams({ model, effort }, { maxTokens, temperature } = {}) {
  if (isReasoningModel(model)) {
    const p = {};
    if (maxTokens) p.max_completion_tokens = !effort || effort === "none" ? maxTokens : maxTokens + REASONING_ROOM;
    if (effort) p.reasoning_effort = effort;
    return p;
  }
  const p = {};
  if (maxTokens) p.max_tokens = maxTokens;
  if (temperature != null) p.temperature = temperature;
  return p;
}

// Chat Completions を呼ぶ（ストリーミングでも使える。Response をそのまま返す）
// 推論レベルがそのモデルで使えない時（例：gpt-6.2-sol は none 不可）は、low にして1回だけやり直す
export async function openaiChat(body, { apiKey, signal } = {}) {
  const call = (b) =>
    fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(b),
      signal,
    });
  const r = await call(body);
  if (r.status !== 400 || !body.reasoning_effort || body.reasoning_effort === "low") return r;
  const text = await r.text();
  if (!/reasoning/i.test(text)) return new Response(text, { status: 400, headers: r.headers });
  console.warn("[openai] reasoning_effort not supported, retry with low:", body.model, body.reasoning_effort);
  const retry = { ...body, reasoning_effort: "low" };
  if (body.max_completion_tokens && body.reasoning_effort === "none") retry.max_completion_tokens = body.max_completion_tokens + REASONING_ROOM;
  return call(retry);
}

// JSONで返す呼び出し（設計図・付録）を、時間を区切ってやり直す
//   1回の上限 timeoutMs で打ち切り、5xx・429・時間切れ・JSONが壊れた時は attempts 回までやり直す（400 などはやり直さない）
//   2026/12/6 に設計図が関数の上限300秒を超えて止まった（原因は特定できず。OpenAIの遅れか、出力の上限なしで書き続けたか）。
//   どちらでも利用者を5分待たせないように、出力の上限（maxTokens）とあわせて使う
export async function openaiJSON(body, { apiKey, timeoutMs = 100000, attempts = 2, label = "" } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = Date.now();
    let retryable = true;
    try {
      const r = await openaiChat(body, { apiKey, signal: ctrl.signal });
      const text = await r.text();
      if (!r.ok) {
        lastErr = Object.assign(new Error(`OpenAI API error ${r.status}`), { status: r.status, body: text });
        retryable = r.status >= 500 || r.status === 429;
      } else {
        const data = JSON.parse(text);
        const choice = data.choices?.[0];
        const raw = choice?.message?.content || "";
        try {
          return JSON.parse(raw);
        } catch {
          lastErr = Object.assign(new Error(`Failed to parse model JSON (finish_reason=${choice?.finish_reason || "?"})`), { raw });
        }
      }
    } catch (e) {
      lastErr = e?.name === "AbortError" ? new Error(`timed out after ${timeoutMs}ms`) : e;
    } finally {
      clearTimeout(timer);
    }
    console.warn(`[openai] ${label} attempt ${i + 1}/${attempts} failed after ${Date.now() - t0}ms: ${String(lastErr?.message || lastErr)}`);
    if (!retryable) break;
  }
  console.error(`[openai] ${label} gave up: ${String(lastErr?.message || lastErr)}`);
  throw lastErr;
}
