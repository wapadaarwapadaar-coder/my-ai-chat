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
  stability: { key: process.env.STABILITY_API_KEY },
  cloudflare: { key: process.env.CLOUDFLARE_API_TOKEN, accountId: process.env.CLOUDFLARE_ACCOUNT_ID, model: process.env.CLOUDFLARE_IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell" },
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

app.get("/api/providers", (_q, res) => { const c = cfg(); res.json(Object.fromEntries(["openai", "claude", "gemini"].map((k) => [k, !!c[k].key]))); });

const IMAGE_PROVIDERS = {
  openai: {
    request: async (c, prompt) => {
      const r = await fetch("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + c.key },
        body: JSON.stringify({ model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.5-flare", prompt, size: "1024x1024" })
      });
      if (!r.ok) await fail(r, "openai-image");
      const d = await r.json();
      return d.data?.[0]?.b64_json ? { data: d.data[0].b64_json, mime: "image/png" } : null;
    }
  },
  gemini: {
    request: async (c, prompt) => {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image")}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": c.key },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Generate an image: " + prompt }] }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
        })
      });
      if (!r.ok) await fail(r, "gemini-image");
      const d = await r.json();
      for (const part of d.candidates?.[0]?.content?.parts || []) {
        const image = part.inlineData || part.inline_data;
        if (image?.data) return { data: image.data, mime: image.mimeType || image.mime_type || "image/png" };
      }
      return null;
    }
  },
  cloudflare: {
    request: async (c, prompt) => {
      if (!c.accountId) throw new HttpErr(503, "missing_cloudflare_account_id");
      const model = c.model;
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${c.accountId}/ai/run/${model}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + c.key },
        body: JSON.stringify({ prompt })
      });
      if (!r.ok) await fail(r, "cloudflare-image");
      const contentType = r.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const d = await r.json();
        const image = d.result?.image || d.image || d.result?.data;
        if (image) return { data: image, mime: d.result?.mimeType || d.result?.mime_type || "image/jpeg" };
        throw new HttpErr(502, "image_response_invalid");
      }
      const bytes = Buffer.from(await r.arrayBuffer());
      if (!bytes.length) throw new HttpErr(502, "image_response_invalid");
      return { data: bytes.toString("base64"), mime: contentType.split(";")[0] || "image/jpeg" };
    }
  },
  stability: {
    request: async (c, prompt) => {
      const form = new FormData();
      form.append("prompt", prompt);
      form.append("output_format", "png");
      const r = await fetch("https://api.stability.ai/v2beta/stable-image/generate/core", {
        method: "POST",
        headers: { Authorization: "Bearer " + c.key, Accept: "image/*" },
        body: form
      });
      if (!r.ok) await fail(r, "stability-image");
      const bytes = Buffer.from(await r.arrayBuffer());
      return { data: bytes.toString("base64"), mime: r.headers.get("content-type") || "image/png" };
    }
  }
};

app.post("/api/image", async (req, res) => {
  try {
    if (limited(req.ip)) throw new HttpErr(429, "server_rate_limited");
    const { provider: requestedProvider, prompt } = req.body || {};
    const text = String(prompt || "").trim().slice(0, 4000);
    if (!text) throw new HttpErr(400, "bad_prompt");
    const settings = cfg();
    const provider = requestedProvider || (settings.cloudflare.key && settings.cloudflare.accountId ? "cloudflare" : "openai");
    if (provider === "claude") throw new HttpErr(400, "image_provider_unsupported");
    if (!["openai", "gemini", "stability", "cloudflare"].includes(provider)) throw new HttpErr(400, "bad_provider");
    const order = [provider, "cloudflare", "openai", "gemini", "stability"].filter((name, i, all) => all.indexOf(name) === i);
    const attempted = [];
    let lastError = null;
    for (const name of order) {
      const key = settings[name]?.key;
      if (!key) continue;
      attempted.push(name);
      try {
        const image = await IMAGE_PROVIDERS[name].request(settings[name], text);
        if (image?.data) {
          if (name !== provider) console.warn("image provider fallback:", provider, "->", name);
          return res.json(image);
        }
        throw new HttpErr(502, "image_response_invalid");
      } catch (error) {
        lastError = error;
        console.warn("image provider unavailable:", name, error.code || error.status || "unknown");
      }
    }
    if (!attempted.length) throw new HttpErr(503, "missing_image_provider_key");
    if (lastError) throw lastError;
    throw new HttpErr(502, "image_error");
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
