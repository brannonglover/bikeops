import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/sms/test/route";

// No case passes ?to=, so nothing can be sent even where Twilio is configured.
// 401 means locked; 400 (asks for ?to=) means the secret was accepted.
const call = async (query = "") =>
  (await GET(new NextRequest(`http://localhost/api/sms/test${query}`))).status;

describe("GET /api/sms/test", () => {
  const original = process.env.SMS_TEST_SECRET;
  afterEach(() => {
    if (original === undefined) delete process.env.SMS_TEST_SECRET;
    else process.env.SMS_TEST_SECRET = original;
  });

  it("stays locked when SMS_TEST_SECRET is missing or blank", async () => {
    delete process.env.SMS_TEST_SECRET;
    assert.equal(await call(), 401);
    assert.equal(await call("?secret="), 401);
    assert.equal(await call("?secret=undefined"), 401);
    process.env.SMS_TEST_SECRET = "  ";
    assert.equal(await call("?secret=%20%20"), 401);
  });

  it("accepts only the matching secret", async () => {
    process.env.SMS_TEST_SECRET = "right";
    assert.equal(await call(), 401);
    assert.equal(await call("?secret=wrong"), 401);
    assert.equal(await call("?secret=right"), 400);
  });
});
