/**
 * Self-serve sign-up. The web form passes a bot check and gets its shop at once;
 * the phone app cannot show that check, so it gets an emailed link instead.
 * Every attempt leaves one "[signup]" log line without personal details.
 *
 *   npm run test:security:db
 *
 * Runs only with RUN_CATALOG_DB_TESTS=1 and refuses a production database.
 * Cloudflare and Resend are stubbed, so no email is sent.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadTestEnv, request } from "./test-support/route-harness";

const ENABLED = process.env.RUN_CATALOG_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const HOST = "app.bikeops.co";
const PASSWORD = "correct-horse-1";

let prisma: typeof import("@/lib/db")["prisma"];
let route: typeof import("@/app/api/signup/route");

const realFetch = globalThis.fetch;
const realLog = console.log;
let botCheckPasses = true;
let emails: string[] = [];
let logs: string[] = [];

function details(name: string) {
  return {
    shopName: `Shop ${name}`,
    subdomain: `${name}-${RUN}`,
    ownerName: "Pat Tester",
    email: `${name}-${RUN}@example.test`,
    password: PASSWORD,
  };
}

const post = (body: unknown) => route.POST(request("POST", "/api/signup", { host: HOST, body }));
const findShop = (subdomain: string) => prisma.shop.findUnique({ where: { subdomain } });

function lastAttempt(): Record<string, unknown> {
  assert.equal(logs.length, 1, "exactly one [signup] line per attempt");
  return JSON.parse(logs[0]);
}

describe("sign-up", { skip: !ENABLED && "set RUN_CATALOG_DB_TESTS=1" }, () => {
  before(async () => {
    loadTestEnv();
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    process.env.RESEND_API_KEY = "re_test";
    delete process.env.EMAIL_DISABLE;
    process.env.EMAIL_REDIRECT_TO = "inbox@example.test";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("challenges.cloudflare.com")) {
        return Response.json({ success: botCheckPasses, action: "signup" });
      }
      if (url.includes("api.resend.com")) {
        emails.push(String(init?.body));
        return Response.json({ id: "email_test" });
      }
      throw new Error(`Unexpected outbound request to ${url}`);
    }) as typeof fetch;
    console.log = (...args: unknown[]) => {
      if (args[0] === "[signup]") logs.push(String(args[1]));
      else realLog(...args);
    };
    ({ prisma } = await import("@/lib/db"));
    route = await import("@/app/api/signup/route");
  });

  beforeEach(() => {
    botCheckPasses = true;
    emails = [];
    logs = [];
  });

  after(async () => {
    globalThis.fetch = realFetch;
    console.log = realLog;
    await prisma.shop.deleteMany({ where: { subdomain: { endsWith: `-${RUN}` } } });
    await prisma.pendingSignup.deleteMany({ where: { subdomain: { endsWith: `-${RUN}` } } });
  });

  it("creates the shop at once for the web form", async () => {
    const body = details("web");
    const res = await post({ ...body, turnstileToken: "token" });
    assert.equal(res.status, 201);
    assert.match((await res.json()).welcomeUrl, /\/signup\/welcome\?token=/);
    assert.ok(await findShop(body.subdomain));
    assert.deepEqual(lastAttempt(), { client: "web", outcome: "shop_created", subdomain: body.subdomain });
  });

  it("refuses the web form when the bot check fails or is missing", async () => {
    const body = details("bot");
    botCheckPasses = false;
    for (const turnstileToken of ["bad", null]) {
      logs = [];
      const res = await post({ ...body, turnstileToken });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).reason, "bot_check");
      assert.equal(lastAttempt().reason, "bot_check");
    }
    assert.equal(await findShop(body.subdomain), null);
  });

  it("emails the phone app a link, and creates the shop only once it is opened", async () => {
    const body = details("app");
    const res = await post(body);
    assert.equal(res.status, 202);
    assert.equal((await res.json()).email, body.email);
    assert.equal(await findShop(body.subdomain), null);
    assert.equal(emails.length, 1);
    assert.equal(lastAttempt().outcome, "confirmation_sent");

    const pending = await prisma.pendingSignup.findFirstOrThrow({ where: { subdomain: body.subdomain } });
    assert.ok(emails[0].includes(pending.token));

    logs = [];
    const verified = await route.PUT(
      request("PUT", "/api/signup", { host: HOST, body: { token: pending.token } }),
    );
    assert.equal(verified.status, 200);
    assert.ok(await findShop(body.subdomain));
    assert.equal(lastAttempt().outcome, "shop_created");
  });

  it("says why an attempt failed, without logging personal details", async () => {
    const taken = await post({ ...details("web"), turnstileToken: "token" });
    assert.equal(taken.status, 409);
    assert.equal(lastAttempt().reason, "subdomain_taken");

    logs = [];
    const invalid = await post({ ...details("typo"), email: "not-an-email", turnstileToken: "token" });
    assert.equal(invalid.status, 400);
    assert.equal(lastAttempt().reason, "invalid_email");
    for (const secret of ["not-an-email", "Pat Tester", PASSWORD]) assert.ok(!logs[0].includes(secret));
  });
});
