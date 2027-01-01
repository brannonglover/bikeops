/**
 * Which paths the staff middleware guards. Every page, API route and public/
 * file must be covered by exactly one list here, so adding one forces a
 * decision: staff-only, or excluded from the matcher in src/middleware.ts.
 *
 *   npm run test:security
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { config, middleware } from "../middleware";

const WEB_ROOT = path.join(__dirname, "../..");
const guarded = new RegExp(`^${config.matcher[0]}$`);

/** Reachable signed out: `/x/` covers everything below it, anything else is exact. */
const PUBLIC_PAGES = [
  "/login", "/login/", "/signup", "/signup/", "/admin", "/admin/",
  "/pay/", "/status/", "/preferences/", "/book", "/chat/c", "/chat/c/", "/widget/",
  "/open/", "/staff/chat/",
];
/** Not guarded by middleware; each authorizes itself or is meant to be public. */
const PUBLIC_API = [
  "/api/auth/", "/api/signup", "/api/signup/", "/api/platform/", "/api/shops/", "/api/releases",
  "/api/billing/apple/", "/api/webhooks/", "/api/cron/", "/api/jobs/", "/api/chat/", "/api/customer/",
  "/api/booking/", "/api/widget/", "/api/og-preview", "/api/push-tokens", "/api/version",
  "/api/settings/branding", "/api/blob", "/api/review-requests/x/redirect",
];
/** Staff-only sections, by first path segment after / or /api/. */
const STAFF_PAGES = [
  "", "archive", "billing", "calendar", "chat", "customers", "email-broadcast", "email-templates",
  "held-bookings", "jobs", "mechanics", "products", "rentals", "reviews", "services", "settings",
  "stats", "waitlist",
];
const STAFF_API = [
  "account", "bikes", "billing", "calls", "conversations", "customers", "debug", "email", "email-templates",
  "held-bookings", "imported-revenue", "jobs", "mechanics", "products", "realtime", "rentals",
  "review-requests", "services", "settings", "sms", "stats", "tax-set-aside", "terminal", "voice", "waitlist",
];

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]
  );
}

/** URL paths served by files named `file` under src/app, with params filled in. */
function routes(file: RegExp): string[] {
  const app = path.join(WEB_ROOT, "src/app");
  return walk(app)
    .filter((f) => file.test(path.basename(f)))
    .map((f) => {
      const segments = path.relative(app, path.dirname(f)).split(path.sep).filter((s) => s && !/^\(.*\)$/.test(s));
      return `/${segments.map((s) => (s.startsWith("[") ? "x" : s)).join("/")}`;
    });
}

const isPublic = (list: string[], url: string) =>
  list.some((p) => (p.endsWith("/") ? url.startsWith(p) : url === p));

describe("staff middleware", () => {
  it("lives where Next.js loads it", () => {
    assert.ok(existsSync(path.join(WEB_ROOT, "src/middleware.ts")));
    assert.ok(!existsSync(path.join(WEB_ROOT, "middleware.ts")), "a root middleware.ts is ignored when the app is in src/");
  });

  it("guards every page except the public ones", () => {
    const pages = routes(/^page\.tsx$/);
    assert.ok(pages.length > 40, "found the pages");
    for (const url of pages) {
      if (isPublic(PUBLIC_PAGES, url)) assert.equal(guarded.test(url), false, `${url} must be reachable signed out`);
      else {
        assert.ok(STAFF_PAGES.includes(url.split("/")[1]), `${url} is new: staff-only or public?`);
        assert.equal(guarded.test(url), true, `${url} must need a staff session`);
      }
    }
  });

  it("guards every API route except those that authorize themselves", () => {
    const apis = routes(/^route\.tsx?$/);
    assert.ok(apis.length > 100, "found the routes");
    for (const url of apis) {
      if (isPublic(PUBLIC_API, url)) assert.equal(guarded.test(url), false, `${url} must bypass the middleware`);
      else {
        assert.ok(STAFF_API.includes(url.split("/")[2]), `${url} is new: staff-only or public?`);
        assert.equal(guarded.test(url), true, `${url} must need a staff session`);
      }
    }
  });

  it("serves every file in public/ signed out", () => {
    const dir = path.join(WEB_ROOT, "public");
    const files = walk(dir).filter((f) => path.basename(f) !== ".DS_Store");
    assert.ok(files.length > 10, "found the files");
    for (const f of files) {
      const url = `/${path.relative(dir, f).split(path.sep).join("/")}`;
      assert.equal(guarded.test(url), false, `${url} must be reachable signed out`);
    }
    assert.equal(guarded.test("/bikeops-sw.js"), false, "generated at build");
  });

  it("keeps look-alike staff paths guarded", () => {
    for (const url of ["/api/customers", "/api/customers/x", "/api/settings/branding/upload", "/api/jobs", "/email-templates", "/email-broadcast", "/chat"]) {
      assert.equal(guarded.test(url), true, url);
    }
  });

  it("sends signed-out pages to /login with the way back, and answers APIs with 401", async () => {
    process.env.NEXTAUTH_SECRET ||= "middleware-matcher-test";
    for (const host of ["acme.bikeops.co", "app.bikeops.co"]) {
      const page = await middleware(new NextRequest(`https://${host}/customers?q=a`, { headers: { host } }));
      const location = new URL(page.headers.get("location")!);
      assert.equal(location.host, host);
      assert.equal(location.pathname, "/login");
      assert.equal(location.searchParams.get("callbackUrl"), "/customers?q=a");
      const api = await middleware(new NextRequest(`https://${host}/api/customers`, { headers: { host } }));
      assert.equal(api.status, 401);
    }
  });
});
