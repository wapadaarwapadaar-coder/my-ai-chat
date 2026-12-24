const express = require("express");
const path = require("path");
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "6mb" }));
app.use(express.static(path.join(__dirname, "public")));

const SYSTEM = "You are ALAM AI, a helpful, accurate assistant. Always reply in the same language the user writes in (Pashto, Dari/Persian, Arabic, Urdu, English, Turkish, Hindi, Russian, Chinese, Spanish, French, German or any other). You can help with any request: writing, translation, coding, math, analysis, study, business, and images or files the user attaches. Format with Markdown and use ``` fences for code.";
const SVG_SYS = "You create SVG illustrations. Output ONLY one complete <svg> element with viewBox=\"0 0 512 512\", rich gradients and layered shapes, no scripts, no external images, no markdown, no explanation.";
const cfg = () => ({
  openai: { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL || "gpt-4o-mini" },
  claude: { key: process.env.ANTHROPIC_API_KEY, model: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5" },
  gemini: { key: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL || "gemini-flash-latest" },
});
class HttpErr extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
function fail(r) {
  if (r.status === 401 || r.status === 403) throw new HttpErr(502, "provider_auth");
  if (r.status === 429) throw new HttpErr(429, "rate_limited");
  throw new HttpErr(502, "provider_error");
}
const P = {
  openai: { url: () => "https://api.openai.com/v1/chat/completions", h: (c) => ({ Authorization: "Bearer " + c.key }),
    body: (c, m, s, st) => ({ model: c.model, stream: st, messages: [{ role: "system", content: s }, ...m.map((x) => (x.images ? { role: x.role, content: [{ type: "text", text: x.content }, ...x.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mime};base64,${i.data}` } }))] } : { role: x.role, content: x.content }))] }),
    once: (d) => d.choices?.[0]?.message?.content || "", chunk: (d) => d.choices?.[0]?.delta?.content || "" },
  claude: { url: () => "https://api.anthropic.com/v1/messages", h: (c) => ({ "x-api-key": c.key, "anthropic-version": "2023-06-01" }),
    body: (c, m, s, st) => ({ model: c.model, max_tokens: 4000, stream: st, system: s, messages: m.map((x) => (x.images ? { role: x.role, content: [...x.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })), { type: "text", text: x.content }] } : { role: x.role, content: x.content })) }),
    once: (d) => (d.content || []).map((b) => b.text || "").join(""), chunk: (d) => (d.type === "content_block_delta" ? d.delta?.text || "" : "") },
  gemini: { url: (c, st) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(c.model)}:${st ? "streamGenerateContent?alt=sse" : "generateContent"}`,
    h: (c) => ({ "x-goog-api-key": c.key }),
    body: (c, m, s) => ({ systemInstruction: { parts: [{ text: s }] }, contents: m.map((x) => ({ role: x.role === "assistant" ? "model" : "user", parts: [...(x.images || []).map((i) => ({ inlineData: { mimeType: i.mime, data: i.data } })), { text: x.content }] })) }),
    once: (d) => (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join(""),
    chunk: (d) => (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("") },
};
async function* sse(r) {
  const rd = r.body.getReader(), dec = new TextDecoder(); let b = "";
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    b += dec.decode(value, { stream: true }); let i;
    while ((i = b.indexOf("\n")) >= 0) { const l = b.slice(0, i).trim(); b = b.slice(i + 1); if (l.startsWith("data:")) yield l.slice(5).trim(); }
  }
}
const hits = new Map();
function limited(ip, max = 20) { const n = Date.now(), a = (hits.get(ip) || []).filter((t) => n - t < 60000); a.push(n); hits.set(ip, a); return a.length > max; }

const IMG = {
  gemini: { url: () => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image")}:generateContent`,
    h: (c) => ({ "x-goog-api-key": c.key }),
    body: (c, p) => ({ contents: [{ parts: [{ text: p }] }], generationConfig: { responseModalities: ["TEXT", "IMAGE"] } }),
    pick: (d) => { for (const p of d.candidates?.[0]?.content?.parts || []) { const i = p.inlineData || p.inline_data; if (i && i.data) return { mime: i.mimeType || i.mime_type || "image/png", data: i.data }; } return null; } },
  openai: { url: () => "https://api.openai.com/v1/images/generations", h: (c) => ({ Authorization: "Bearer " + c.key }),
    body: (c, p) => ({ model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-1", prompt: p, size: "1024x1024" }),
    pick: (d) => (d.data?.[0]?.b64_json ? { mime: "image/png", data: d.data[0].b64_json } : null) },
};
app.post("/api/image", async (req, res) => {
  const ac = new AbortController(); res.on("close", () => ac.abort());
  try {
    if (limited("img:" + req.ip, 6)) throw new HttpErr(429, "rate_limited");
    const { provider = "gemini", prompt } = req.body || {};
    const c = cfg()[provider];
    if (!c) throw new HttpErr(400, "bad_provider");
    const g = IMG[provider];
    if (!g) throw new HttpErr(400, "no_image_support");
    const text = String(prompt || "").trim().slice(0, 2000);
    if (!text) throw new HttpErr(400, "bad_messages");
    if (!c.key) throw new HttpErr(503, "missing_key");
    const r = await fetch(g.url(c), { method: "POST", signal: ac.signal, headers: { "Content-Type": "application/json", ...g.h(c) }, body: JSON.stringify(g.body(c, text)) });
    if (!r.ok) fail(r);
    const img = g.pick(await r.json());
    if (!img) throw new HttpErr(422, "no_image");
    res.json(img);
  } catch (e) {
    if (res.headersSent || ac.signal.aborted) return res.end();
    if (!e.status) console.error("image error:", e.message);
    res.status(e.status || 502).json({ error: e.code || "provider_error" });
  }
});

app.get("/api/providers", (_q, res) => { const c = cfg(); res.json(Object.fromEntries(Object.keys(c).map((k) => [k, !!c[k].key]))); });

app.post("/api/chat", async (req, res) => {
  const ac = new AbortController(); res.on("close", () => ac.abort());
  try {
    if (limited(req.ip)) throw new HttpErr(429, "rate_limited");
    const { provider = "openai", messages, mode = "chat" } = req.body || {};
    const c = cfg()[provider], p = P[provider];
    if (!c) throw new HttpErr(400, "bad_provider");
    if (!Array.isArray(messages) || !messages.length || messages.length > 40) throw new HttpErr(400, "bad_messages");
    const okM = /^image\/(png|jpeg|webp|gif)$/;
    const clean = messages.map((m, i) => {
      const o = { role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 60000) };
      if (i === messages.length - 1 && Array.isArray(m.images)) {
        const im = m.images.slice(0, 3).filter((x) => x && okM.test(x.mime) && typeof x.data === "string" && x.data.length < 4000000 && /^[A-Za-z0-9+/=]+$/.test(x.data));
        if (im.length) { o.images = im; if (!o.content) o.content = "Describe this image."; }
      }
      return o;
    });
    if (!c.key) throw new HttpErr(503, "missing_key");
    const st = !!req.body.stream && mode !== "svg";
    const r = await fetch(p.url(c, st), { method: "POST", signal: ac.signal, headers: { "Content-Type": "application/json", ...p.h(c) },
      body: JSON.stringify(p.body(c, clean, mode === "svg" ? SVG_SYS : SYSTEM, st)) });
    if (!r.ok) fail(r);
    if (!st) return res.json({ text: p.once(await r.json()) });
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" }); res.flushHeaders();
    try {
      for await (const d of sse(r)) {
        if (d === "[DONE]") break; let j; try { j = JSON.parse(d); } catch { continue; }
        const t = p.chunk(j); if (t) res.write("data: " + JSON.stringify({ t }) + "\n\n");
      }
      res.write("data: [DONE]\n\n");
    } catch (e) { if (!ac.signal.aborted) res.write("data: " + JSON.stringify({ error: "provider_error" }) + "\n\n"); }
    res.end();
  } catch (e) {
    if (res.headersSent || ac.signal.aborted) return res.end();
    if (!e.status) console.error("chat error:", e.message);
    res.status(e.status || 502).json({ error: e.code || "provider_error" });
  }
});
if (require.main === module) { const port = process.env.PORT || 3000; app.listen(port, () => console.log("ALAM AI on " + port)); }
module.exports = app;
