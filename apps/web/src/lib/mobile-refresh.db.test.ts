/**
 * The staff app's token renewal against staging: a valid token is traded for
 * a fresh 30-day one that the API accepts, and anything the app should treat
 * as signed out — no token, an expired one, another shop's, or one from
 * before a password reset — is a 401.
 *
 *   npm run test:security:db
 *
 * Runs only with RUN_CATALOG_DB_TESTS=1 and refuses a production database.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { decode, encode } from "next-auth/jwt";
import { createTestShop, loadTestEnv, request, type TestShop } from "./test-support/route-harness";

const ENABLED = process.env.RUN_CATALOG_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const DAY = 24 * 60 * 60;

type Prisma = typeof import("@/lib/db")["prisma"];
let prisma: Prisma;
let refresh: typeof import("@/app/api/auth/mobile-refresh/route");
let mechanics: typeof import("@/app/api/mechanics/route");
let A: TestShop;
let B: TestShop;

function bearerOf(shop: TestShop): string {
  return shop.cookie.split("=")[1];
}

async function renew(host: string, bearer?: string): Promise<{ status: number; token?: string }> {
  const headers: Record<string, string> = bearer ? { authorization: `Bearer ${bearer}` } : {};
  const res = await refresh.POST(request("POST", "/api/auth/mobile-refresh", { host, headers }));
  const body = (await res.json()) as { token?: string };
  return { status: res.status, token: body.token };
}

async function mechanicsStatus(shop: TestShop, bearer: string): Promise<number> {
  const headers = { authorization: `Bearer ${bearer}` };
  return (await mechanics.GET(request("GET", "/api/mechanics", { host: shop.host, headers }))).status;
}

describe("staff token renewal", { skip: !ENABLED && "set RUN_CATALOG_DB_TESTS=1" }, () => {
  before(async () => {
    loadTestEnv();
    ({ prisma } = await import("@/lib/db"));
    refresh = await import("@/app/api/auth/mobile-refresh/route");
    mechanics = await import("@/app/api/mechanics/route");
    A = await createTestShop(prisma, `mra-${RUN}`);
    B = await createTestShop(prisma, `mrb-${RUN}`);
  });

  after(async () => {
    await prisma.shop.deleteMany({ where: { id: { in: [A?.id, B?.id].filter(Boolean) } } });
  });

  it("trades a valid token for a fresh 30-day one the API accepts", async () => {
    // A token with 2 days left, like a phone near the end of its session.
    const user = await prisma.user.findUniqueOrThrow({ where: { id: A.userId } });
    const ageing = await encode({
      token: { id: user.id, email: user.email, shopId: A.id, shopSubdomain: A.subdomain, sessionVersion: user.sessionVersion },
      secret: process.env.NEXTAUTH_SECRET!,
      maxAge: 2 * DAY,
    });

    const renewed = await renew(A.host, ageing);
    assert.equal(renewed.status, 200);
    assert.ok(renewed.token);

    const claims = await decode({ token: renewed.token, secret: process.env.NEXTAUTH_SECRET! });
    assert.equal(claims?.id, A.userId);
    assert.equal(claims?.shopId, A.id);
    const daysLeft = ((claims?.exp as number) - Date.now() / 1000) / DAY;
    assert.ok(daysLeft > 29 && daysLeft <= 30, `expected ~30 days left, got ${daysLeft}`);

    assert.equal(await mechanicsStatus(A, renewed.token), 200);
  });

  it("refuses no token and a junk one", async () => {
    assert.equal((await renew(A.host)).status, 401);
    assert.equal((await renew(A.host, "junk")).status, 401);
  });

  it("refuses an expired token", async () => {
    const expired = await encode({
      token: { id: A.userId, shopId: A.id, shopSubdomain: A.subdomain },
      secret: process.env.NEXTAUTH_SECRET!,
      maxAge: -60,
    });
    assert.equal((await renew(A.host, expired)).status, 401);
  });

  it("refuses a token on another shop's host", async () => {
    assert.equal((await renew(B.host, bearerOf(A))).status, 401);
  });

  it("refuses a token from before a password reset", async () => {
    const before = bearerOf(B);
    assert.equal((await renew(B.host, before)).status, 200);
    await prisma.user.update({ where: { id: B.userId }, data: { sessionVersion: { increment: 1 } } });
    assert.equal((await renew(B.host, before)).status, 401);
  });
});
