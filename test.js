const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("./server");

test("health: provider configuration endpoint returns known providers", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const address = server.address();
  const response = await fetch("http://127.0.0.1:" + address.port + "/api/providers");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ["claude", "gemini", "openai"]);
  for (const value of Object.values(body)) assert.equal(typeof value, "boolean");
});

test("chat rejects an unknown provider without contacting an AI service", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "unknown", messages: [{ role: "user", content: "test" }] })
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "bad_provider" });
});

test("Gemini image route returns generated inline image data", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-gemini-key";
  const realFetch = global.fetch;
  let requestedUrl = "";
  let requestedBody;
  global.fetch = async (url, options) => {
    requestedUrl = String(url);
    requestedBody = JSON.parse(options.body);
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [
        { text: "Generated." },
        { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } }
      ] } }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const response = await realFetch("http://127.0.0.1:" + server.address().port + "/api/image", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "gemini", prompt: "A gold chair" })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { data: "aGVsbG8=", mime: "image/png" });
    assert.match(requestedUrl, /gemini-3\.1-flash-image:generateContent$/);
    assert.deepEqual(requestedBody.generationConfig.responseModalities, ["TEXT", "IMAGE"]);
  } finally {
    global.fetch = realFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

test("image route clearly rejects providers without image support", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/image", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "claude", prompt: "test" })
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "image_provider_unsupported" });
});
