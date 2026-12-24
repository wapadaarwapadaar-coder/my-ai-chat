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

test("image route clearly rejects unsupported providers", async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/image", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "gemini", prompt: "test" })
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "image_provider_unsupported" });
});
