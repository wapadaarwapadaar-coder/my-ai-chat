const test = require("node:test");
const assert = require("node:assert/strict");
const { contextChars } = require("../server");

test("counts characters across chat messages", () => {
  assert.equal(contextChars([{ content: "hello" }, { content: "سلام" }]), 9);
});

test("accepts a context at the configured 40000-character boundary", () => {
  assert.equal(contextChars([{ content: "x".repeat(40000) }]), 40000);
});

test("detects context exceeding the 40000-character boundary", () => {
  assert.ok(contextChars([{ content: "x".repeat(40001) }]) > 40000);
});
