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
  assert.deepEqual(Object.keys(body).sort(), ["claude", "cloudflare", "gemini", "openai"]);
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


test("Cloudflare Workers AI image route calls FLUX.1 schnell and returns image data", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const oldToken = process.env.CLOUDFLARE_API_TOKEN;
  const oldAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
  process.env.CLOUDFLARE_API_TOKEN = "test-cloudflare-token";
  process.env.CLOUDFLARE_ACCOUNT_ID = "test-account-id";
  const realFetch = global.fetch;
  let requestedUrl = "";
  let requestedOptions;
  global.fetch = async (url, options) => {
    requestedUrl = String(url);
    requestedOptions = options;
    return new Response(JSON.stringify({ result: { image: "aGVsbG8=" }, success: true }), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
  };
  try {
    const response = await realFetch("http://127.0.0.1:" + server.address().port + "/api/image", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "cloudflare", prompt: "A gold chair" })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { data: "aGVsbG8=", mime: "image/jpeg" });
    assert.equal(requestedUrl, "https://api.cloudflare.com/client/v4/accounts/test-account-id/ai/run/@cf/black-forest-labs/flux-1-schnell");
    assert.equal(requestedOptions.headers.Authorization, "Bearer test-cloudflare-token");
    assert.deepEqual(JSON.parse(requestedOptions.body), { prompt: "A gold chair" });
  } finally {
    global.fetch = realFetch;
    if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = oldToken;
    if (oldAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = oldAccount;
  }
});


test("Cloudflare API errors include the provider error code and message in logs", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const keys = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "OPENAI_API_KEY", "GEMINI_API_KEY"];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_API_TOKEN = "test-cloudflare-token";
  process.env.CLOUDFLARE_ACCOUNT_ID = "test-account-id";
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const realFetch = global.fetch;
  const realError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args.join(" "));
  global.fetch = async () => new Response(JSON.stringify({
    success: false,
    errors: [{ code: 10000, message: "Invalid account identifier" }]
  }), { status: 404, headers: { "Content-Type": "application/json" } });
  try {
    const response = await realFetch("http://127.0.0.1:" + server.address().port + "/api/image", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "cloudflare", prompt: "A gold chair" })
    });
    assert.equal(response.status, 502);
    assert.ok(logs.some((line) => line.includes("10000: Invalid account identifier")));
  } finally {
    global.fetch = realFetch;
    console.error = realError;
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  }
});
