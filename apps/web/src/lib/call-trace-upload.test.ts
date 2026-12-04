import { test } from "node:test";
import assert from "node:assert/strict";
import {
  logRejectedUpload,
  storeTraceUpload,
  type CallMatch,
  type Logger,
  type StoredTraceFields,
  type TraceStore,
} from "./call-trace-upload";

const SHOP_A = "shop_a";
const SHOP_B = "shop_b";
const ALICE = "user_alice"; // staff of shop A
const ANNA = "user_anna"; // also staff of shop A
const BOB = "user_bob"; // staff of shop B

const CALL_SID = "CA575a7ce4a7953555a91edd7d1fedab8b";
const CHILD_SID = "CA5913ec9a589af51a6ad0e268bf404eb7";
const OUT_SID = "CA0000000000000000000000000000beef";
const UUID_IN = "8F0E3A52-6C1B-4C9E-9C1D-2B7A51E0C001";
const UUID_OUT = "8F0E3A52-6C1B-4C9E-9C1D-2B7A51E0C002";
const T0 = Date.parse("2026-12-04T20:19:33.000Z");

/** A CallTrace table in memory, scoped by shop exactly like the Prisma store. */
function memoryStore(calls: Record<string, CallMatch[]> = {}) {
  const rows = new Map<string, StoredTraceFields & { shopId: string; traceId: string }>();
  const key = (shopId: string, traceId: string) => `${shopId}|${traceId}`;
  const store: TraceStore = {
    async findCalls(shopId, callIds, callSids) {
      return (calls[shopId] ?? []).filter(
        (c) =>
          callIds.includes(c.id) ||
          (c.twilioParentCallSid && callSids.includes(c.twilioParentCallSid)) ||
          (c.twilioChildCallSid && callSids.includes(c.twilioChildCallSid)) ||
          c.legCallSids.some((sid) => callSids.includes(sid)),
      );
    },
    async findExisting(shopId, traceIds) {
      return traceIds.flatMap((traceId) => {
        const row = rows.get(key(shopId, traceId));
        return row ? [{ traceId, userId: row.userId, kind: row.kind }] : [];
      });
    },
    async upsert(shopId, traceId, fields) {
      rows.set(key(shopId, traceId), { shopId, traceId, ...fields });
    },
    async prune() {},
  };
  return { store, rows, get: (shopId: string, traceId: string) => rows.get(key(shopId, traceId)) };
}

function captureLog() {
  const lines: { level: string; text: string }[] = [];
  const log: Logger = {
    info: (...args: unknown[]) => lines.push({ level: "info", text: args.map(String).join(" ") }),
    warn: (...args: unknown[]) => lines.push({ level: "warn", text: args.map(String).join(" ") }),
    error: (...args: unknown[]) => lines.push({ level: "error", text: args.map(String).join(" ") }),
  };
  return { log, lines, tagged: (tag: string) => lines.filter((l) => l.text.includes(tag)) };
}

/** BBM's call from the 2026-12-04 test, as shop A's Call row. */
const SHOP_A_CALLS: CallMatch[] = [
  { id: "cmx9fg6se0001kw08x0mbux1e", twilioParentCallSid: CALL_SID, twilioChildCallSid: CHILD_SID, legCallSids: [CHILD_SID] },
  { id: "call_outbound_1", twilioParentCallSid: OUT_SID, twilioChildCallSid: null, legCallSids: [] },
];

/*
 * Payloads shaped exactly as the current internal build's serialize() in
 * apps/mobile/src/lib/call-diagnostics.ts builds them: native events with
 * mono and appState from the patch, JS events with AppState.currentState,
 * NSNull values as null, ISO dates from toISOString().
 */
const native = (name: string, dt: number, data?: Record<string, unknown>, appState = "background") => ({
  name,
  t: T0 + dt,
  mono: 81_234_567.125 + dt,
  source: "native" as const,
  appState,
  ...(data ? { data } : {}),
});
const js = (name: string, dt: number, data?: Record<string, unknown>, appState: string | null = "active") => ({
  name,
  t: T0 + dt,
  source: "js" as const,
  appState,
  ...(data ? { data } : {}),
});

function inboundTrace(overrides: Record<string, unknown> = {}) {
  const ids = { uuid: UUID_IN, callSid: CHILD_SID };
  return {
    traceId: "mihx2a1k-3-q8z0rt",
    kind: "call",
    direction: "inbound",
    platform: "ios",
    osVersion: "18.6",
    appVersion: "1.47.0",
    callId: null,
    callSid: CHILD_SID,
    callkitUuid: UUID_IN,
    startedAt: new Date(T0).toISOString(),
    endedAt: new Date(T0 + 63_000).toISOString(),
    endReason: "call_disconnected",
    finalAudioHealth: "inactive",
    finalAudioReason: "call_ended",
    worstAudioHealth: "verified",
    worstAudioReason: null,
    inboundMedia: "flowing",
    outboundMedia: "flowing",
    events: [
      native("voip_push_received", 0, { payloadType: "PKPushTypeVoIP" }),
      native("invite_received", 12, ids),
      native("callkit_incoming_report_requested", 15, ids),
      native("voip_push_completion_called", 40, { afterReport: true }),
      native("callkit_incoming_reported", 61, { ...ids, error: null }),
      native("callkit_answer_action", 8_100, ids),
      native("callkit_answer_fulfilled", 8_420, ids),
      native("audio_session_activated", 8_470, {
        category: "AVAudioSessionCategoryPlayAndRecord",
        mode: "AVAudioSessionModeVoiceChat",
        categoryOptions: 0,
        outputs: ["Receiver"],
        inputs: ["MicrophoneBuiltIn"],
        otherAudioPlaying: false,
        twilioAudioEnabled: false,
      }),
      native("audio_device_enabled", 8_472, { enabled: true }),
      native("call_connected", 8_900, ids),
      js("sdk_connected", 8_950, { callSid: CHILD_SID }, "background"),
      native("call_completion_settled", 8_901, { uuid: UUID_IN, reason: "connected", success: true }),
      js("audio_health_changed", 10_900, { health: "verified", inbound: "flowing", outbound: "flowing" }, null),
      js("media_sample", 11_000, { rx: 112, tx: 109 }),
      native("call_disconnected", 63_000, { ...ids, error: null }),
      native("audio_claim_released", 63_010, { uuid: UUID_IN, reason: "disconnected" }),
      native("audio_session_deactivated", 63_200, { outputs: [], inputs: [], twilioAudioEnabled: false }),
      js("trace_finished", 63_300, { reason: "disconnected" }),
    ],
    ...overrides,
  };
}

function outboundTrace(overrides: Record<string, unknown> = {}) {
  const ids = { uuid: UUID_OUT, callSid: OUT_SID };
  return {
    traceId: "mihx3b2c-4-r9a1su",
    kind: "call",
    direction: "outbound",
    platform: "ios",
    osVersion: "18.6",
    appVersion: "1.47.0",
    callId: "call_outbound_1",
    callSid: OUT_SID,
    callkitUuid: UUID_OUT,
    startedAt: new Date(T0 + 120_000).toISOString(),
    endedAt: new Date(T0 + 150_000).toISOString(),
    endReason: "disconnected",
    finalAudioHealth: "inactive",
    finalAudioReason: "call_ended",
    worstAudioHealth: "verified",
    worstAudioReason: null,
    inboundMedia: "flowing",
    outboundMedia: "flowing",
    events: [
      js("trace_started", 120_000),
      js("dial_requested", 120_001),
      native("callkit_start_transaction", 120_010, { uuid: UUID_OUT, error: null }, "active"),
      native("callkit_start_action", 120_020, { uuid: UUID_OUT }, "active"),
      native("callkit_start_fulfilled", 120_400, ids, "active"),
      native("audio_session_activated", 120_450, { outputs: ["Receiver"], inputs: ["MicrophoneBuiltIn"] }, "active"),
      native("call_ringing", 121_000, ids, "active"),
      native("call_connected", 124_000, ids, "active"),
      native("call_disconnected", 150_000, { ...ids, error: null }, "active"),
    ],
    ...overrides,
  };
}

/** The app's catch-all for events that belong to no call. Always "unknown". */
function deviceTrace(overrides: Record<string, unknown> = {}) {
  return {
    traceId: "mihx0z9y-1-k2b7cd",
    kind: "device",
    direction: "unknown",
    platform: "ios",
    osVersion: "18.6",
    appVersion: "1.47.0",
    callId: null,
    callSid: null,
    callkitUuid: null,
    startedAt: new Date(T0 - 600_000).toISOString(),
    endedAt: null,
    endReason: null,
    finalAudioHealth: "inactive",
    finalAudioReason: "no_call_audio_requested",
    worstAudioHealth: null,
    worstAudioReason: null,
    inboundMedia: "unknown",
    outboundMedia: "unknown",
    events: [
      native("callkit_provider_created", -600_000, { supportsVideo: false }, "active"),
      js("audio_session_release", -599_000, { outcome: "skipped_no_session" }),
      native("audio_route_changed", -500_000, { reason: 3, outputs: ["Speaker"] }, "active"),
    ],
    ...overrides,
  };
}

const upload = (
  store: TraceStore,
  traces: unknown[],
  as: { shopId: string; userId: string } = { shopId: SHOP_A, userId: ALICE },
  log: Logger = captureLog().log,
) => storeTraceUpload({ ...as, raw: { traces } }, store, log);

test("stores a valid inbound trace, linked to its call by the child CallSid", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const result = await upload(db.store, [inboundTrace()]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, stored: 1 });
  const row = db.get(SHOP_A, "mihx2a1k-3-q8z0rt");
  assert.equal(row?.direction, "inbound");
  assert.equal(row?.callId, "cmx9fg6se0001kw08x0mbux1e");
  assert.equal(row?.twilioParentCallSid, CALL_SID);
  assert.equal(row?.userId, ALICE);
  assert.equal(row?.eventCount, 18);
});

test("stores a valid outbound trace, linked by our call id", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const result = await upload(db.store, [outboundTrace()]);
  assert.equal(result.status, 200);
  const row = db.get(SHOP_A, "mihx3b2c-4-r9a1su");
  assert.equal(row?.direction, "outbound");
  assert.equal(row?.callId, "call_outbound_1");
});

test("stores a device trace with direction unknown as null, linked to no call", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const result = await upload(db.store, [deviceTrace()]);
  assert.equal(result.status, 200);
  const row = db.get(SHOP_A, "mihx0z9y-1-k2b7cd");
  assert.equal(row?.kind, "device");
  assert.equal(row?.direction, null);
  assert.equal(row?.callId, null);
  assert.equal(row?.callSid, null);
  assert.equal(row?.userId, ALICE);
});

test("a device trace that names a CallSid is still not linked to that call", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  await upload(db.store, [deviceTrace({ callSid: CALL_SID, callId: "cmx9fg6se0001kw08x0mbux1e" })]);
  const row = db.get(SHOP_A, "mihx0z9y-1-k2b7cd");
  assert.equal(row?.callId, null);
  assert.equal(row?.callSid, null);
  assert.equal(row?.twilioParentCallSid, null);
});

test("a call trace whose direction was never learned is stored with null direction", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const result = await upload(db.store, [inboundTrace({ direction: "unknown" })]);
  assert.equal(result.status, 200);
  const row = db.get(SHOP_A, "mihx2a1k-3-q8z0rt");
  assert.equal(row?.direction, null);
  assert.equal(row?.callId, "cmx9fg6se0001kw08x0mbux1e", "call linking is unaffected");
});

test("stores a mixed batch of inbound, outbound and device traces (the app's real batch)", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const result = await upload(db.store, [inboundTrace(), outboundTrace(), deviceTrace()]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, stored: 3 });
  assert.equal(db.rows.size, 3);
});

test("the batch as the app sends it survives a JSON round trip", async () => {
  // The app sends JSON.stringify(serialize(...)): undefined keys vanish, NSNull is null.
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const wire = JSON.parse(JSON.stringify({ traces: [deviceTrace(), inboundTrace(), outboundTrace()] }));
  const result = await storeTraceUpload({ shopId: SHOP_A, userId: ALICE, raw: wire }, db.store, captureLog().log);
  assert.equal(result.status, 200);
  assert.equal(result.body.stored, 3);
});

test("re-sending the same batch replaces rather than duplicates", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const batch = [inboundTrace(), outboundTrace(), deviceTrace()];
  assert.equal((await upload(db.store, batch)).status, 200);
  const again = await upload(db.store, batch);
  assert.equal(again.status, 200);
  assert.equal(again.body.stored, 3);
  assert.equal(db.rows.size, 3);

  // A later copy with more events (late events after the call) replaces the first.
  const fuller = inboundTrace();
  fuller.events.push(native("audio_route_changed", 64_000, { reason: 2 }));
  await upload(db.store, [fuller]);
  assert.equal(db.get(SHOP_A, "mihx2a1k-3-q8z0rt")?.eventCount, 19);
  assert.equal(db.rows.size, 3);
});

test("a device trace cannot overwrite a call trace stored under the same id", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  await upload(db.store, [inboundTrace()]);
  const { log, tagged } = captureLog();
  const result = await upload(db.store, [deviceTrace({ traceId: "mihx2a1k-3-q8z0rt" })], undefined, log);
  assert.equal(result.status, 200);
  assert.equal(result.body.stored, 0);
  const row = db.get(SHOP_A, "mihx2a1k-3-q8z0rt");
  assert.equal(row?.kind, "call");
  assert.equal(row?.callId, "cmx9fg6se0001kw08x0mbux1e");
  assert.equal(row?.eventCount, 18);
  assert.equal(tagged("device_trace_kind_mismatch").length, 1);
});

test("a call trace cannot overwrite a device trace stored under the same id", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  await upload(db.store, [deviceTrace()]);
  const result = await upload(db.store, [inboundTrace({ traceId: "mihx0z9y-1-k2b7cd" })]);
  assert.equal(result.body.stored, 0);
  assert.equal(db.get(SHOP_A, "mihx0z9y-1-k2b7cd")?.kind, "device");
});

test("another staff member of the same shop cannot overwrite someone's trace", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  await upload(db.store, [inboundTrace()]);
  const { log, tagged } = captureLog();
  const result = await upload(
    db.store,
    [inboundTrace({ endReason: "tampered" })],
    { shopId: SHOP_A, userId: ANNA },
    log,
  );
  assert.equal(result.body.stored, 0);
  assert.equal(db.get(SHOP_A, "mihx2a1k-3-q8z0rt")?.endReason, "call_disconnected");
  assert.equal(db.get(SHOP_A, "mihx2a1k-3-q8z0rt")?.userId, ALICE);
  assert.equal(tagged("device_trace_owner_mismatch").length, 1);
});

test("cross-shop: another shop's staff cannot link to, or overwrite, shop A's traces", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS, [SHOP_B]: [] });
  await upload(db.store, [inboundTrace()]);

  // Shop B uploads the same trace id, claiming shop A's call by id and CallSid.
  const result = await upload(
    db.store,
    [inboundTrace({ callId: "cmx9fg6se0001kw08x0mbux1e", endReason: "from_shop_b" })],
    { shopId: SHOP_B, userId: BOB },
  );
  assert.equal(result.status, 200);

  const shopA = db.get(SHOP_A, "mihx2a1k-3-q8z0rt");
  assert.equal(shopA?.endReason, "call_disconnected", "shop A's row is untouched");
  assert.equal(shopA?.userId, ALICE);

  const shopB = db.get(SHOP_B, "mihx2a1k-3-q8z0rt");
  assert.equal(shopB?.callId, null, "shop A's call is not linked from shop B");
  assert.equal(shopB?.twilioParentCallSid, null);
  assert.equal(shopB?.userId, BOB);
});

test("an unverified call id from the device is dropped, not stored", async () => {
  const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
  const { log, tagged } = captureLog();
  await upload(db.store, [inboundTrace({ callSid: "CAnotours", callId: "someone_elses_call" })], undefined, log);
  assert.equal(db.get(SHOP_A, "mihx2a1k-3-q8z0rt")?.callId, null);
  const [line] = tagged('"tag":"[voice] device_trace"');
  assert.equal(JSON.parse(line.text).callIdUnverified, true);
});

for (const direction of ["Inbound", "incoming", "out", "", "both", 1, true]) {
  test(`rejects the whole batch for direction ${JSON.stringify(direction)}`, async () => {
    const db = memoryStore({ [SHOP_A]: SHOP_A_CALLS });
    const { log, tagged } = captureLog();
    const result = await upload(db.store, [deviceTrace(), inboundTrace({ direction })], undefined, log);
    assert.equal(result.status, 400);
    assert.equal(db.rows.size, 0, "nothing in a rejected batch is stored");
    const [line] = tagged("device_trace_rejected");
    const parsed = JSON.parse(line.text);
    assert.equal(parsed.reason, "invalid_payload");
    assert.equal(parsed.traceCount, 2);
    assert.deepEqual(parsed.issues[0], { path: "traces.1.direction", code: "invalid_value" });
  });
}

test("rejects a body that is not JSON, and logs it", async () => {
  const db = memoryStore();
  const { log, tagged } = captureLog();
  const result = await storeTraceUpload({ shopId: SHOP_A, userId: ALICE, raw: null }, db.store, log);
  assert.equal(result.status, 400);
  const parsed = JSON.parse(tagged("device_trace_rejected")[0].text);
  assert.equal(parsed.reason, "invalid_json");
  assert.equal(parsed.traceCount, null);
});

test("rejection logs carry no field values, numbers, tokens or URLs", async () => {
  const db = memoryStore();
  const { log, lines } = captureLog();
  const secretish = {
    traceId: "short",
    kind: "call",
    direction: "+15551234567",
    platform: "ios",
    callSid: "https://evil.example/?token=abc123",
    startedAt: "not a date",
    events: [{ name: "x", t: 1, source: "js", data: { from: "+15551234567", token: "abc123" } }],
  };
  const result = await upload(db.store, [secretish], undefined, log);
  assert.equal(result.status, 400);
  const text = lines.map((l) => l.text).join("\n");
  for (const leak of ["+15551234567", "5551234567", "abc123", "evil.example", "https://", "not a date"]) {
    assert.ok(!text.includes(leak), `log must not contain ${leak}`);
  }
});

test("the unauthorized rejection line carries only the reason, status and count", () => {
  const { log, lines } = captureLog();
  logRejectedUpload(log, { reason: "unauthorized", status: 401, traceCount: null });
  assert.deepEqual(JSON.parse(lines[0].text), {
    tag: "[voice] device_trace_rejected",
    reason: "unauthorized",
    status: 401,
    shopId: null,
    userId: null,
    traceCount: null,
  });
});

test("an empty batch and an oversized batch are rejected", async () => {
  const db = memoryStore();
  assert.equal((await upload(db.store, [])).status, 400);
  const many = Array.from({ length: 26 }, (_, i) => deviceTrace({ traceId: `mihx0z9y-${i}-k2b7cd` }));
  assert.equal((await upload(db.store, many)).status, 400);
  assert.equal(db.rows.size, 0);
});
