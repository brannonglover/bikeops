/**
 * POST /api/calls/diagnostics through the real route handler and real
 * sign-in check: signed-out and cross-shop uploads are refused and store
 * nothing, and the app's real batch (device trace with direction "unknown")
 * is stored.
 *
 *   RUN_CATALOG_DB_TESTS=1 npx tsx --tsconfig scripts/tsconfig.route-tests.json --test src/lib/call-diagnostics-route.db.test.ts
 *
 * Runs only with RUN_CATALOG_DB_TESTS=1, against a database that has the
 * CallTrace migration, and refuses a production database. The storage rules
 * themselves are covered without a database in call-trace-upload.test.ts.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestShop, loadTestEnv, request, type TestShop } from "./test-support/route-harness";

const ENABLED = process.env.RUN_CATALOG_DB_TESTS === "1";
const RUN = Date.now().toString(36);

type Prisma = typeof import("@/lib/db")["prisma"];
let prisma: Prisma;
let route: typeof import("@/app/api/calls/diagnostics/route");
let A: TestShop;
let B: TestShop;

const trace = (traceId: string, kind: "call" | "device", direction: string) => ({
  traceId,
  kind,
  direction,
  platform: "ios",
  osVersion: "18.6",
  appVersion: "1.47.0",
  callId: null,
  callSid: null,
  callkitUuid: null,
  startedAt: new Date().toISOString(),
  endedAt: null,
  endReason: null,
  events: [{ name: "callkit_provider_created", t: Date.now(), source: "native", appState: "active" }],
});

const post = (host: string, as: TestShop | null, traces: unknown[]) =>
  route.POST(request("POST", "/api/calls/diagnostics", { host, as, body: { traces } }));

describe("POST /api/calls/diagnostics", { skip: !ENABLED && "set RUN_CATALOG_DB_TESTS=1" }, () => {
  before(async () => {
    loadTestEnv();
    ({ prisma } = await import("@/lib/db"));
    route = await import("@/app/api/calls/diagnostics/route");
    A = await createTestShop(prisma, `zzdiag-a-${RUN}`);
    B = await createTestShop(prisma, `zzdiag-b-${RUN}`);
  });

  after(async () => {
    if (!prisma) return;
    await prisma.shop.deleteMany({ where: { id: { in: [A?.id, B?.id].filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("refuses a signed-out upload and stores nothing", async () => {
    const res = await post(A.host, null, [trace(`signedout-${RUN}`, "device", "unknown")]);
    assert.equal(res.status, 401);
    assert.equal(await prisma.callTrace.count({ where: { shopId: A.id } }), 0);
  });

  it("refuses shop B's staff on shop A's host and stores nothing", async () => {
    const res = await post(A.host, B, [trace(`crossshop-${RUN}`, "device", "unknown")]);
    assert.ok(res.status === 401 || res.status === 403, `got ${res.status}`);
    assert.equal(await prisma.callTrace.count({ where: { shopId: { in: [A.id, B.id] } } }), 0);
  });

  it("stores the app's mixed batch for its own staff, device direction as null", async () => {
    const res = await post(A.host, A, [
      trace(`device-${RUN}`, "device", "unknown"),
      trace(`inbound-${RUN}`, "call", "inbound"),
      trace(`outbound-${RUN}`, "call", "outbound"),
    ]);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, stored: 3 });
    const device = await prisma.callTrace.findUnique({
      where: { shopId_traceId: { shopId: A.id, traceId: `device-${RUN}` } },
    });
    assert.equal(device?.direction, null);
    assert.equal(device?.userId, A.userId);
  });

  it("keeps shop A's trace when shop B sends the same trace id", async () => {
    const res = await post(B.host, B, [trace(`inbound-${RUN}`, "device", "unknown")]);
    assert.equal(res.status, 200);
    const a = await prisma.callTrace.findUnique({
      where: { shopId_traceId: { shopId: A.id, traceId: `inbound-${RUN}` } },
    });
    assert.equal(a?.kind, "call");
    assert.equal(a?.userId, A.userId);
  });

  it("rejects an unsupported direction with 400 and stores nothing from the batch", async () => {
    const res = await post(A.host, A, [
      trace(`ok-${RUN}`, "device", "unknown"),
      trace(`bad-${RUN}`, "call", "sideways"),
    ]);
    assert.equal(res.status, 400);
    const stored = await prisma.callTrace.count({
      where: { shopId: A.id, traceId: { in: [`ok-${RUN}`, `bad-${RUN}`] } },
    });
    assert.equal(stored, 0);
  });
});
