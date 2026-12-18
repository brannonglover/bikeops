/**
 * Signed tokens for the post-sign-up login and the confirm-email link. No
 * database and no network.
 *
 *   npm run test:security
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createSignedToken, readSignedToken } from "./signed-token";

before(() => {
  process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET || "test-secret-for-signed-tokens";
});

describe("signed tokens", () => {
  it("round-trips its data for the same purpose", () => {
    const token = createSignedToken("signup-login", { u: "user_1", s: "shop_1" }, 60);
    const data = readSignedToken(token, "signup-login");
    assert.equal(data?.u, "user_1");
    assert.equal(data?.s, "shop_1");
  });

  it("refuses a token minted for another purpose", () => {
    const token = createSignedToken("verify-email", { u: "user_1", e: "a@b.co" }, 60);
    assert.equal(readSignedToken(token, "signup-login"), null);
  });

  it("refuses an expired token", () => {
    const token = createSignedToken("signup-login", { u: "user_1", s: "shop_1" }, -1);
    assert.equal(readSignedToken(token, "signup-login"), null);
  });

  it("refuses a token whose data was changed", () => {
    const token = createSignedToken("signup-login", { u: "user_1", s: "shop_1" }, 60);
    const [, signature] = token.split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({ u: "someone_else", s: "shop_1", p: "signup-login", exp: 9999999999 }),
    ).toString("base64url");
    assert.equal(readSignedToken(`${forgedBody}.${signature}`, "signup-login"), null);
  });

  it("refuses a token signed with a different secret", () => {
    const token = createSignedToken("signup-login", { u: "user_1", s: "shop_1" }, 60);
    const original = process.env.NEXTAUTH_SECRET;
    process.env.NEXTAUTH_SECRET = "a-different-secret";
    try {
      assert.equal(readSignedToken(token, "signup-login"), null);
    } finally {
      process.env.NEXTAUTH_SECRET = original;
    }
  });

  it("refuses garbage", () => {
    for (const value of [undefined, null, "", "abc", "a.b.c", "....", "%%%.%%%"]) {
      assert.equal(readSignedToken(value as string | undefined, "signup-login"), null);
    }
  });
});
