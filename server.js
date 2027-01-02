const express = require("express");
const path = require("path");
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "200kb" }));
app.use(express.static(path.join(__dirname, "public")));

const SYSTEM = "You are ALAM AI, a helpful multilingual assistant. Reply in the same language the user writes in, across languages and scripts; do not restrict replies to a fixed language list. If the user mixes languages, follow their dominant language or request. Be clear, accurate, and respectful. Use ``` fences for code.";
const SVG_SYS = "You create SVG illustrations. Output ONLY one complete <svg> element with viewBox=\"0 0 512 512\", rich gradients and layered shapes, no scripts, no external images, no markdown, no explanation.";
const cfg = () => ({
  openai: { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL || "gpt-4o-mini" },
  claude: { key: process.env.ANTHROPIC_API_KEY, model: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5" },
  gemini: { key: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL || "gemini-flash-latest" },
});
class HttpErr extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
async function fail(r, provider) {
  let detail = "";
  try { const d = await r.json(); detail = d.error?.code || d.error?.type || d.error?.message || ""; } catch {}
  console.error("provider error:", provider, r.status, String(detail).slice(0, 180));
  if (r.status === 401 || r.status === 403) throw new HttpErr(502, "provider_auth");
  if (r.status === 429) throw new HttpErr(429, "provider_rate_limited");
  if (r.status === 400) throw new HttpErr(502, "provider_bad_request");
  throw new HttpErr(502, "provider_error");
}
const P = {
  openai: { url: () => "https://api.openai.com/v1/chat/completions", h: (c) => ({ Authorization: "Bearer " + c.key }),
    body: (c, m, s, st) => ({ model: c.model, stream: st, messages: [{ role: "system", content: s }, ...m] }),
    once: (d) => d.choices?.[0]?.message?.content || "", chunk: (d) => d.choices?.[0]?.delta?.content || "" },
  claude: { url: () => "https://api.anthropic.com/v1/messages", h: (c) => ({ "x-api-key": c.key, "anthropic-version": "2023-06-01" }),
    body: (c, m, s, st) => ({ model: c.model, max_tokens: 4000, stream: st, system: s, messages: m }),
    once: (d) => (d.content || []).map((b) => b.text || "").join(""), chunk: (d) => (d.type === "content_block_delta" ? d.delta?.text || "" : "") },
  gemini: { url: (c, st) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(c.model)}:${st ? "streamGenerateContent?alt=sse" : "generateContent"}`,
    h: (c) => ({ "x-goog-api-key": c.key }),
    body: (c, m, s) => ({ systemInstruction: { parts: [{ text: s }] }, contents: m.map((x) => ({ role: x.role === "assistant" ? "model" : "user", parts: [{ text: x.content }] })) }),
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
const MAX_CONTEXT_CHARS = 40000;
function contextChars(messages) { return messages.reduce((total, m) => total + m.content.length, 0); }
const hits = new Map();
function limited(ip) { const n = Date.now(), a = (hits.get(ip) || []).filter((t) => n - t < 60000); a.push(n); hits.set(ip, a); return a.length > 20; }

app.get("/api/providers", (_q, res) => { const c = cfg(); res.json(Object.fromEntries(Object.keys(c).map((k) => [k, !!c[k].key]))); });

const IMAGE_PROVIDERS = {
  openai: {
    url: () => "https://api.openai.com/v1/images/generations",
    headers: (c) => ({ Authorization: "Bearer " + c.key }),
    body: (c, prompt) => ({ model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-1", prompt, size: "1024x1024" }),
    pick: (d) => d.data?.[0]?.b64_json ? { data: d.data[0].b64_json, mime: "image/png" } : null
  },
  gemini: {
    url: () => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image")}:generateContent`,
    headers: (c) => ({ "x-goog-api-key": c.key }),
    body: (c, prompt) => ({
      contents: [{ role: "user", parts: [{ text: "Generate an image: " + prompt }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
    }),
    pick: (d) => {
      for (const part of d.candidates?.[0]?.content?.parts || []) {
        const image = part.inlineData || part.inline_data;
        if (image?.data) return { data: image.data, mime: image.mimeType || image.mime_type || "image/png" };
      }
      return null;
    }
  }
};

app.post("/api/image", async (req, res) => {
  try {
    if (limited(req.ip)) throw new HttpErr(429, "server_rate_limited");
    const { provider = "openai", prompt } = req.body || {};
    const c = cfg()[provider];
    const imageProvider = IMAGE_PROVIDERS[provider];
    if (!c) throw new HttpErr(400, "bad_provider");
    if (!imageProvider) throw new HttpErr(400, "image_provider_unsupported");
    const text = String(prompt || "").trim().slice(0, 4000);
    if (!text) throw new HttpErr(400, "bad_prompt");
    if (!c.key) throw new HttpErr(503, "missing_key");
    let activeImageProvider = provider;
    let r = await fetch(imageProvider.url(c), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...imageProvider.headers(c) },
      body: JSON.stringify(imageProvider.body(c, text))
    });
    if (!r.ok && activeImageProvider === "openai" && r.status === 429 && cfg().gemini.key) {
      await r.body?.cancel().catch(() => {});
      activeImageProvider = "gemini";
      const gc = cfg().gemini;
      const gp = IMAGE_PROVIDERS.gemini;
      console.warn("image provider fallback: openai -> gemini (429)");
      r = await fetch(gp.url(gc), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...gp.headers(gc) },
        body: JSON.stringify(gp.body(gc, text))
      });
    }
    if (!r.ok) await fail(r, activeImageProvider + "-image");
    const imageProviderUsed = IMAGE_PROVIDERS[activeImageProvider];
    const image = imageProviderUsed.pick(await r.json());
    if (!image) throw new HttpErr(502, "image_response_invalid");
    res.json(image);
  } catch (e) {
    if (!e.status) console.error("image error:", e.message);
    res.status(e.status || 502).json({ error: e.code || "image_error" });
  }
});

app.post("/api/chat", async (req, res) => {
  const ac = new AbortController(); res.on("close", () => ac.abort());
  try {
    if (limited(req.ip)) throw new HttpErr(429, "server_rate_limited");
    const { provider = "openai", messages, mode = "chat" } = req.body || {};
    let activeProvider = provider;
    let c = cfg()[activeProvider], p = P[activeProvider];
    if (!c || !p) throw new HttpErr(400, "bad_provider");
    if (!Array.isArray(messages) || !messages.length || messages.length > 40) throw new HttpErr(400, "bad_messages");
    const clean = messages.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 8000) }));
    if (contextChars(clean) > MAX_CONTEXT_CHARS) throw new HttpErr(413, "context_too_large");
    if (!c.key) throw new HttpErr(503, "missing_key");
    const st = !!req.body.stream && mode !== "svg";
    let r = await fetch(p.url(c, st), { method: "POST", signal: ac.signal, headers: { "Content-Type": "application/json", ...p.h(c) },
      body: JSON.stringify(p.body(c, clean, mode === "svg" ? SVG_SYS : SYSTEM, st)) });

    // If OpenAI has exhausted its quota/rate limit, transparently retry with Gemini.
    if (!r.ok && activeProvider === "openai" && r.status === 429 && cfg().gemini.key) {
      await r.body?.cancel().catch(() => {});
      activeProvider = "gemini";
      c = cfg()[activeProvider];
      p = P[activeProvider];
      console.warn("provider fallback: openai -> gemini (429)");
      r = await fetch(p.url(c, st), { method: "POST", signal: ac.signal, headers: { "Content-Type": "application/json", ...p.h(c) },
        body: JSON.stringify(p.body(c, clean, mode === "svg" ? SVG_SYS : SYSTEM, st)) });
    }
    if (!r.ok) await fail(r, activeProvider);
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
module.exports.contextChars = contextChars;
