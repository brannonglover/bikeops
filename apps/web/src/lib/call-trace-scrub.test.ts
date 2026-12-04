import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubData } from "./call-trace-scrub";

test("drops sensitive keys at any depth", () => {
  const out = scrubData({
    uuid: "550e8400-e29b-41d4-a716-446655440000",
    from: "+15551234567",
    nested: { token: "abc", displayName: "Pat", reason: "ok" },
  });
  assert.deepEqual(out, {
    uuid: "550e8400-e29b-41d4-a716-446655440000",
    nested: { reason: "ok" },
  });
});

test("masks numbers only in free text, tokens everywhere", () => {
  const out = scrubData({
    callSid: "CA12345678901234567890123456789012",
    message: "Call to +1 (555) 123-4567 failed",
    detail: "auth eyJhbGciOi.eyJzdWIiOi.sig123 rejected",
  });
  assert.equal(out.callSid, "CA12345678901234567890123456789012");
  assert.equal(out.message, "Call to [number] failed");
  assert.equal(out.detail, "auth [token] rejected");
});
