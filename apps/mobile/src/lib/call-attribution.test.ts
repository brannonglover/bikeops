/**
 * Run with: npx tsx --test src/lib/call-attribution.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TEARDOWN_WINDOW_MS,
  attributeSessionEvent,
  audioCallUuidOf,
  type AttributionCandidate,
} from "./call-attribution";

const T0 = 1_796_000_000_000;

const callA: AttributionCandidate = {
  traceId: "trace-a",
  callkitUuid: "UUID-A",
  startedAt: T0,
  endedAt: T0 + 26_000,
};
const callB: AttributionCandidate = {
  traceId: "trace-b",
  callkitUuid: "UUID-B",
  startedAt: T0 + 27_000,
  endedAt: null,
};

test("an explicit CallKit UUID decides, even for a finished call", () => {
  // Phase 0C: the deactivation and the route change back to the receiver
  // landed after call A's trace finished, and went to the device trace.
  const late = { t: T0 + 26_400, audioCallUuid: "UUID-A" };
  assert.deepEqual(attributeSessionEvent(late, [callA]), { traceId: "trace-a", by: "callkit_uuid" });
});

test("a previous call's late event never goes to a newer call", () => {
  // Call B is already ringing when call A's teardown events are drained.
  const late = { t: T0 + 28_000, audioCallUuid: "UUID-A" };
  assert.deepEqual(attributeSessionEvent(late, [callA, callB]), {
    traceId: "trace-a",
    by: "callkit_uuid",
  });
  // Without an identity the same event is ambiguous: neither call gets it.
  assert.equal(attributeSessionEvent({ t: T0 + 28_000, audioCallUuid: null }, [callA, callB]), null);
});

test("an explicit UUID for a call not in memory is not guessed at", () => {
  assert.equal(attributeSessionEvent({ t: T0 + 30_000, audioCallUuid: "UUID-GONE" }, [callB]), null);
});

test("time is a fallback only when exactly one call could own the event", () => {
  const during = { t: T0 + 5_000, audioCallUuid: null };
  assert.deepEqual(attributeSessionEvent(during, [callA]), { traceId: "trace-a", by: "time" });

  const teardown = { t: callA.endedAt! + TEARDOWN_WINDOW_MS, audioCallUuid: null };
  assert.deepEqual(attributeSessionEvent(teardown, [callA]), { traceId: "trace-a", by: "time" });

  const tooLate = { t: callA.endedAt! + TEARDOWN_WINDOW_MS + 1, audioCallUuid: null };
  assert.equal(attributeSessionEvent(tooLate, [callA]), null);

  // A call that started after the event can't own it.
  const before = { t: T0 - 1, audioCallUuid: null };
  assert.equal(attributeSessionEvent(before, [callA]), null);

  assert.equal(attributeSessionEvent(during, []), null);
});

test("audioCallUuidOf reads only a non-empty string", () => {
  assert.equal(audioCallUuidOf({ audioCallUuid: "X" }), "X");
  assert.equal(audioCallUuidOf({ audioCallUuid: null }), null);
  assert.equal(audioCallUuidOf({ audioCallUuid: "" }), null);
  assert.equal(audioCallUuidOf({ audioCallUuid: 3 }), null);
  assert.equal(audioCallUuidOf(undefined), null);
});
