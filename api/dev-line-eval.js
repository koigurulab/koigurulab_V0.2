// 一時的な評価用（プレビューだけで動く）。マージ前に削除する
import { buildSystem, senninReply, turnNote } from "./line-webhook.js";

export default async function handler(req, res) {
  if (process.env.VERCEL_ENV !== "preview") return res.status(404).end();
  if (req.method !== "POST") return res.status(405).end();
  const { state = {}, history = [], user = "", read = false, firstOfDay = true } = req.body || {};
  try {
    const out = await senninReply([
      { role: "system", content: buildSystem(state) },
      ...history,
      { role: "system", content: turnNote({ read, firstOfDay }) },
      { role: "user", content: user },
    ], { read, model: req.body?.model });
    return res.status(200).json(out);
  } catch (e) {
    return res.status(500).json({ error: String(e).slice(0, 300) });
  }
}
