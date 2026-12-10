/**
 * Run with: npx tsx --test src/lib/call-audio-tracker.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyAudioEvent,
  applyMediaSample,
  newAudioTracking,
  refreshAudio,
  type AudioTracking,
  type HealthChange,
} from "./call-audio-tracker";
import type { MediaSample } from "./call-health";
import { pickTrace } from "./call-trace-match";

const IOS = { sessionTracked: true };
/** The R2 call's invite reached JS at T0 (2026-12-08 16:22 UTC); offsets are from its trace. */
const T0 = 1_796_746_935_000;

type Step =
  | { kind: "event"; name: string; at: number; explicit?: boolean; data?: Record<string, unknown> }
  | { kind: "sample"; at: number; rx: number | null; tx: number | null };

function sample(t: number, rx: number | null, tx: number | null): MediaSample {
  return {
    t,
    received: rx === null ? null : { "pc|remote|1": rx },
    sent: tx === null ? null : { "pc|local|2": tx },
  };
}

/** Feeds steps in the order given (arrival order, not timestamp order). */
function replay(steps: Step[], audio: AudioTracking = newAudioTracking()) {
  const changes: HealthChange[] = [];
  for (const step of steps) {
    if (step.kind === "event") {
      changes.push(
        ...applyAudioEvent(
          audio,
          { name: step.name, at: step.at, data: step.data, explicit: step.explicit ?? true },
          IOS
        )
      );
    } else {
      const change = applyMediaSample(audio, sample(step.at, step.rx, step.tx), IOS);
      if (change) changes.push(change);
    }
  }
  return { audio, changes };
}

const ev = (name: string, offset: number, extra: Partial<Step & { kind: "event" }> = {}): Step => ({
  kind: "event",
  name,
  at: T0 + offset,
  ...extra,
});

/** Media at 1 Hz from `from` to `to` (offsets), both directions flowing. */
function flowing(from: number, to: number, rate = 50): Step[] {
  const out: Step[] = [];
  for (let t = from, i = 0; t <= to; t += 1000, i += 1) {
    out.push({ kind: "sample", at: T0 + t, rx: i * rate, tx: i * rate });
  }
  return out;
}

// --- The R2 call, 2026-12-08 16:22 UTC (CA24f8…eedfb), from its trace. ---

/** Answer and connect: JS events live, native events drained just after connect. */
const R2_ANSWER: Step[] = [
  ev("invite_presented", 0),
  ev("audio_session_release", 12),
  ev("invite_accepted_event", 4268),
  ev("answer_requested", 4269),
  ev("listeners_attached", 4269),
  ev("sdk_connected", 5234),
  // Native batch, drained after sdk_connected.
  ev("voip_push_received", -41),
  ev("invite_received", -18),
  ev("callkit_incoming_report_requested", -17),
  ev("callkit_incoming_reported", 42),
  ev("voip_push_completion_called", 42),
  ev("callkit_answer_action", 4160),
  ev("invite_accepted", 4268),
  ev("callkit_answer_fulfilled", 4277),
  ev("audio_route_changed", 4479, { explicit: false }),
  ev("audio_session_activated", 4487, { explicit: false }),
  ev("audio_device_enabled", 4504, { explicit: false, data: { enabled: true } }),
  ev("call_connected", 5233),
];

const R2_MEDIA = flowing(6255, 16255);

/** The end as the app actually saw it: JS learns of the disconnect, then the native batch arrives. */
const R2_END_JS_FIRST: Step[] = [
  ev("sdk_disconnected", 16996),
  ev("trace_finished", 16996),
  ev("callkit_end_action", 16801),
  ev("audio_claim_released", 16802),
  ev("audio_session_deactivated", 16995, { explicit: false }),
  ev("call_disconnected", 16996),
];

/** The same end with the native batch drained first, in native order. */
const R2_END_NATIVE_FIRST: Step[] = [
  ev("callkit_end_action", 16801),
  ev("audio_claim_released", 16802),
  ev("audio_session_deactivated", 16995, { explicit: false }),
  ev("call_disconnected", 16996),
  ev("sdk_disconnected", 16996),
  ev("trace_finished", 16996),
];

for (const [label, end] of [
  ["JS disconnect first", R2_END_JS_FIRST],
  ["native batch first", R2_END_NATIVE_FIRST],
] as const) {
  test(`regression: R2 replay (${label}) keeps the live call's verdict`, () => {
    const { audio, changes } = replay([...R2_ANSWER, ...R2_MEDIA, ...end]);

    // Active-call health is the live call's, untouched by teardown.
    assert.equal(audio.health, "verified");
    assert.equal(audio.reason, "media_flowing");
    assert.equal(audio.inbound, "flowing");
    assert.equal(audio.outbound, "flowing");
    assert.notEqual(audio.worstHealth, "failed");
    assert.equal(audio.worstHealth, "ready");

    // Ending began at the CallKit end action, not the final disconnect.
    assert.equal(audio.endingAt, T0 + 16801);
    assert.equal(audio.endingEvent, "callkit_end_action");
    assert.equal(audio.phase, "ended");

    // Activation measurements survive the deactivation.
    assert.equal(audio.firstSessionActivatedAt, T0 + 4487);
    assert.equal(audio.sessionActivatedAt, T0 + 4487);
    assert.equal(audio.sessionDeactivatedAt, T0 + 16995);

    // Teardown is recorded, apart from the verdict.
    assert.ok(changes.some((c) => c.kind === "teardown"));
    assert.ok(changes.filter((c) => c.kind === "active").every((c) => c.health !== "failed"));
  });
}

test("remote hang-up: disconnect, then teardown, keeps the verdict", () => {
  const { audio } = replay([
    ...R2_ANSWER,
    ...R2_MEDIA,
    ev("call_disconnected", 17000),
    ev("audio_session_deactivated", 17150, { explicit: false }),
    ev("audio_route_changed", 17200, { explicit: false }),
    ev("sdk_disconnected", 17001),
  ]);
  assert.equal(audio.health, "verified");
  assert.equal(audio.endingEvent, "call_disconnected");
  // The teardown deactivation is recorded apart, as an interruption at most.
  assert.equal(audio.teardownHealth, "interrupted");
  assert.equal(audio.teardownReason, "audio_session_recovering");
});

test("local hang-up: the hang-up request starts ending before CallKit does", () => {
  const { audio } = replay([
    ...R2_ANSWER,
    ...R2_MEDIA,
    ev("hangup_requested", 16700),
    ev("callkit_end_action", 16705),
    ev("audio_session_deactivated", 16900, { explicit: false }),
    ev("call_disconnected", 16905),
  ]);
  assert.equal(audio.endingAt, T0 + 16700);
  assert.equal(audio.endingEvent, "hangup_requested");
  assert.equal(audio.health, "verified");
});

test("caller cancels before answer: no audio verdict at all", () => {
  const { audio, changes } = replay([
    ev("invite_presented", 0),
    ev("invite_cancelled", 5000),
    ev("invite_cancelled_event", 5010),
    ev("audio_route_changed", 5100, { explicit: false }),
  ]);
  assert.equal(audio.phase, "ended");
  assert.equal(audio.health, "inactive");
  assert.equal(audio.worstHealth, null);
  assert.equal(changes.filter((c) => c.kind === "active").length, 0);
});

test("caller cancels during the answer: activating, never failed", () => {
  const { audio } = replay([
    ev("invite_presented", 0),
    ev("callkit_answer_action", 4000),
    ev("callkit_answer_fulfilled", 4010),
    ev("audio_session_activated", 4200, { explicit: false }),
    ev("invite_cancelled_event", 4210),
    ev("audio_device_enabled", 4211, { explicit: false, data: { enabled: true } }),
    ev("audio_session_deactivated", 4400, { explicit: false }),
  ]);
  // Before the cancel: answering, session up, device not yet on.
  assert.equal(audio.health, "activating");
  assert.equal(audio.worstHealth, null);
  assert.equal(audio.endingEvent, "invite_cancelled_event");
  // Long after, the clock can't turn it into a failure either.
  refreshAudio(audio, T0 + 60_000, IOS);
  assert.equal(audio.health, "activating");
  assert.equal(audio.worstHealth, null);
});

test("genuine audio loss during a live call is a failure, and stays one", () => {
  const { audio } = replay([
    ...R2_ANSWER,
    ...flowing(6255, 10255),
    // Nothing is ending: the session just went away.
    ev("audio_session_deactivated", 11000, { explicit: false }),
    ev("hangup_requested", 15000),
    ev("call_disconnected", 15010),
  ]);
  assert.equal(audio.health, "failed");
  assert.equal(audio.reason, "audio_session_lost");
  assert.equal(audio.worstHealth, "failed");
  assert.equal(audio.worstReason, "audio_session_lost");
});

test("a failure stamped before the hang-up still counts when drained after it", () => {
  const { audio } = replay([
    ...R2_ANSWER,
    ...flowing(6255, 10255),
    ev("hangup_requested", 12000),
    // Native, drained after the JS hang-up, but it happened 1 s before it.
    ev("audio_device_enabled", 11000, { explicit: false, data: { enabled: false } }),
  ]);
  assert.equal(audio.health, "failed");
  assert.equal(audio.reason, "audio_device_disabled");
  assert.equal(audio.worstHealth, "failed");
});

test("late statistics after ending began never change the media verdict", () => {
  const { audio } = replay([
    ...R2_ANSWER,
    ...R2_MEDIA,
    ev("callkit_end_action", 16801),
    // A getStats() that resolves after the end, with counters that stopped.
    ...[17000, 18000, 19000, 20000, 21000, 22000, 23000, 24000, 25000].map(
      (t): Step => ({ kind: "sample", at: T0 + t, rx: 500, tx: 500 })
    ),
  ]);
  assert.equal(audio.health, "verified");
  assert.equal(audio.inbound, "flowing");
  assert.equal(audio.outbound, "flowing");
  // The samples are still kept as raw evidence.
  assert.equal(audio.samples.at(-1)?.t, T0 + 25000);
});

test("duplicate termination events are harmless", () => {
  const { audio, changes } = replay([
    ...R2_ANSWER,
    ...R2_MEDIA,
    ev("call_disconnected", 16996),
    ev("call_disconnected", 16996),
    ev("sdk_disconnected", 16997),
    ev("trace_finished", 16998),
    ev("trace_finished", 17500),
  ]);
  assert.equal(audio.endingAt, T0 + 16996);
  assert.equal(audio.phase, "ended");
  assert.equal(audio.health, "verified");
  const afterEnd = changes.filter((c) => c.kind === "active" && c.phase === "ended");
  assert.equal(afterEnd.length, 0);
});

test("a termination attributed only by recency never ends a call", () => {
  const { audio } = replay([
    ...R2_ANSWER,
    ...flowing(6255, 10255),
    ev("hangup_requested", 11000, { explicit: false }),
    ev("call_disconnected", 11001, { explicit: false }),
  ]);
  assert.equal(audio.endingAt, null);
  assert.equal(audio.phase, "connected");
});

test("a new call starting while the last call's teardown is still arriving", () => {
  type T = { name: string; callId: string; callSid: string | null; callkitUuid: string | null };
  // Two attempts at the same Call row (a callback): same callId, different legs.
  const first: T = { name: "first", callId: "call-1", callSid: "CA-old", callkitUuid: "UUID-OLD" };
  const second: T = { name: "second", callId: "call-1", callSid: "CA-new", callkitUuid: "UUID-NEW" };

  // The first call has finished; the second is open.
  const route = (ids: Partial<T>) => pickTrace([second], [first], ids)?.name ?? null;
  assert.equal(route({ callkitUuid: "UUID-OLD" }), "first", "late native teardown, by UUID");
  assert.equal(route({ callSid: "CA-old", callId: "call-1" }), "first", "stale SDK disconnect");
  assert.equal(route({ callkitUuid: "UUID-NEW" }), "second");
  // Call id alone goes to the open call, unless a leg id contradicts it.
  assert.equal(route({ callId: "call-1" }), "second");
  assert.equal(route({ callId: "call-1", callSid: "CA-unknown" }), null);

  // And what each trace's tracker sees: the old teardown ends only the old call.
  const old = replay([...R2_ANSWER, ...R2_MEDIA]).audio;
  const fresh = replay([...R2_ANSWER, ...R2_MEDIA]).audio;
  replay(R2_END_JS_FIRST, old);
  assert.equal(old.phase, "ended");
  assert.equal(fresh.phase, "connected");
  assert.equal(fresh.endingAt, null);
  assert.equal(fresh.health, "verified");
});

// --- Interruptions: legitimate pauses versus lost audio. ---

/** Samples every 2 s (the app's real cadence) from `from` to `to`, counters from `start`. */
function media(from: number, to: number, start: number, rate = 100): Step[] {
  const out: Step[] = [];
  for (let t = from, i = 0; t <= to; t += 2000, i += 1) {
    const n = start + i * rate;
    out.push({ kind: "sample", at: T0 + t, rx: n, tx: n });
  }
  return out;
}
/** Samples whose counters stand still: no media at all. */
const frozen = (from: number, to: number, at: number) => media(from, to, at, 0);

/** Answered, connected and verified by 10.3 s; counters at 500 by then. */
const LIVE: Step[] = [...R2_ANSWER, ...media(6255, 10255, 100)];

const refresh = (audio: AudioTracking, offset: number) => refreshAudio(audio, T0 + offset, IOS);
const activeChanges = (changes: HealthChange[]) => changes.filter((c) => c.kind === "active");

test("a route change (e.g. Bluetooth connecting) is recorded, not judged", () => {
  const { audio, changes } = replay([
    ...LIVE,
    ev("audio_route_changed", 10500, { explicit: false, data: { reason: 1 } }),
    ...media(12255, 18255, 700),
  ]);
  assert.equal(audio.health, "verified");
  assert.equal(audio.worstHealth, "ready");
  assert.ok(activeChanges(changes).every((c) => c.health !== "interrupted"));
});

test("a brief deactivation with no known cause is an interruption if it comes back", () => {
  const { audio } = replay([
    ...LIVE,
    ev("audio_session_deactivated", 11000, { explicit: false }),
  ]);
  refresh(audio, 12500);
  assert.equal(audio.health, "interrupted");
  assert.equal(audio.reason, "audio_session_recovering");

  replay(
    [
      ev("audio_session_activated", 13000, { explicit: false }),
      ev("audio_device_enabled", 13001, { explicit: false, data: { enabled: true } }),
      // The first sample after resuming has no baseline yet: waiting, not stalled.
      ...media(13255, 13255, 600),
    ],
    audio
  );
  assert.equal(audio.health, "ready");
  assert.equal(audio.reason, "waiting_for_media_samples");
  replay(media(15255, 21255, 700), audio);
  assert.equal(audio.health, "verified");
  assert.equal(audio.worstHealth, "interrupted");
  assert.equal(audio.worstReason, "audio_session_recovering");
});

test("a lost session with no known cause fails once the recovery time runs out", () => {
  const { audio } = replay([...LIVE, ev("audio_session_deactivated", 11000, { explicit: false })]);
  refresh(audio, 13900);
  assert.equal(audio.health, "interrupted");
  refresh(audio, 14100);
  assert.equal(audio.health, "failed");
  assert.equal(audio.reason, "audio_session_lost");
  assert.equal(audio.worstHealth, "failed");
});

test("a system interruption (Siri, an alarm) pauses the verdict, and media resumes cleanly", () => {
  const { audio, changes } = replay([
    ...LIVE,
    ev("audio_session_interruption", 11000, { explicit: false, data: { interruption: "began" } }),
    ev("audio_session_deactivated", 11001, { explicit: false }),
    // Twelve seconds without a packet: a stall, were it not explained.
    ...frozen(12255, 22255, 500),
  ]);
  assert.equal(audio.health, "interrupted");
  assert.equal(audio.reason, "system_interruption");
  assert.equal(audio.interruptions, 1);

  replay(
    [
      ev("audio_session_interruption", 23000, {
        explicit: false,
        data: { interruption: "ended", shouldResume: true },
      }),
      ev("audio_session_activated", 23050, { explicit: false }),
      ev("audio_device_enabled", 23051, { explicit: false, data: { enabled: true } }),
      ...media(24255, 30255, 600),
    ],
    audio
  );
  assert.equal(audio.health, "verified");
  assert.equal(audio.worstHealth, "interrupted");
  assert.equal(audio.worstReason, "system_interruption");
  assert.ok(
    activeChanges(changes).every((c) => c.health !== "failed" && c.health !== "degraded"),
    "the pause never read as a failure"
  );
});

test("an interruption iOS never ends is cleared when the session comes back", () => {
  const { audio } = replay([
    ...LIVE,
    ev("audio_session_interruption", 11000, { explicit: false, data: { interruption: "began" } }),
    ev("audio_session_deactivated", 11001, { explicit: false }),
    ev("audio_session_activated", 14000, { explicit: false }),
    ev("audio_device_enabled", 14001, { explicit: false, data: { enabled: true } }),
    ...media(14255, 20255, 600),
  ]);
  assert.equal(audio.interruptedSince, null);
  assert.equal(audio.health, "verified");
});

test("an interruption that never ends can't hide a dead call", () => {
  const { audio } = replay([
    ...LIVE,
    ev("audio_session_interruption", 11000, { explicit: false, data: { interruption: "began" } }),
    ev("audio_session_deactivated", 11001, { explicit: false }),
  ]);
  refresh(audio, 40_000);
  assert.equal(audio.health, "interrupted");
  refresh(audio, 41_001);
  assert.equal(audio.health, "failed");
  assert.equal(audio.reason, "audio_session_lost");
});

test("a call held through CallKit stays 'on hold' for as long as it's held", () => {
  const { audio, changes } = replay([
    ...LIVE,
    ev("callkit_set_held_action", 11000, { data: { onHold: true } }),
    ev("audio_session_deactivated", 11010, { explicit: false }),
    ...frozen(12255, 70255, 500),
  ]);
  refresh(audio, 71_000);
  assert.equal(audio.health, "interrupted");
  assert.equal(audio.reason, "call_on_hold");

  replay(
    [
      ev("callkit_set_held_action", 72000, { data: { onHold: false } }),
      ev("audio_session_activated", 72100, { explicit: false }),
      ev("audio_device_enabled", 72101, { explicit: false, data: { enabled: true } }),
      ...media(73255, 79255, 600),
    ],
    audio
  );
  assert.equal(audio.health, "verified");
  assert.equal(audio.worstReason, "call_on_hold");
  assert.ok(activeChanges(changes).every((c) => c.health !== "failed" && c.health !== "degraded"));
});

test("Twilio reconnecting is an interruption, and media is judged afresh after it", () => {
  const { audio } = replay([
    ...LIVE,
    ev("sdk_reconnecting", 11000),
    ...frozen(12255, 20255, 500),
  ]);
  assert.equal(audio.health, "interrupted");
  assert.equal(audio.reason, "reconnecting");

  replay([ev("sdk_reconnected", 21000), ...media(21255, 27255, 600)], audio);
  assert.equal(audio.health, "verified");
  assert.equal(audio.reconnectingSince, null);
});

test("an interruption while ringing changes nothing", () => {
  const { audio } = replay([
    ev("invite_presented", 0),
    ev("audio_session_interruption", 1000, { explicit: false, data: { interruption: "began" } }),
  ]);
  assert.equal(audio.health, "inactive");
  assert.equal(audio.worstHealth, null);
});

test("an interruption that begins after ending began is teardown only", () => {
  const { audio } = replay([
    ...LIVE,
    ev("callkit_end_action", 11000),
    ev("audio_session_interruption", 11100, { explicit: false, data: { interruption: "began" } }),
    ev("audio_session_deactivated", 11101, { explicit: false }),
  ]);
  assert.equal(audio.health, "verified");
  assert.equal(audio.interruptions, 0);
  assert.equal(audio.teardownHealth, "interrupted");
});

// --- Attempt scoping. ---

test("an event with only the Call id reaches the live attempt, not one still tearing down", () => {
  type T = {
    name: string;
    callId: string;
    callSid: string | null;
    callkitUuid: string | null;
    endedAt: number | null;
  };
  const ended: T = { name: "ended", callId: "call-1", callSid: "CA-old", callkitUuid: "UUID-OLD", endedAt: T0 };
  const live: T = { name: "live", callId: "call-1", callSid: null, callkitUuid: null, endedAt: null };

  // Both still open: the old one inside its teardown grace.
  assert.equal(pickTrace([ended, live], [], { callId: "call-1" })?.name, "live");
  assert.equal(pickTrace([live, ended], [], { callId: "call-1" })?.name, "live");
  // Its own late events still find the old attempt by leg id.
  assert.equal(pickTrace([ended, live], [], { callkitUuid: "UUID-OLD" })?.name, "ended");
  // With no newer attempt, a late call-id-only event still reaches the ended one.
  assert.equal(pickTrace([ended], [], { callId: "call-1" })?.name, "ended");
});

test("statistics and native events from the last call never touch the next call's tracker", () => {
  // Two trackers, as two traces have; events routed by leg id (above).
  const old = replay([...LIVE, ev("callkit_end_action", 11000)]).audio;
  const next = replay(LIVE).audio;
  // The old call's late teardown and a getStats() resolving after its end.
  replay(
    [
      ev("audio_session_deactivated", 11200, { explicit: false }),
      ...frozen(12255, 22255, 500),
      ev("call_disconnected", 11201),
    ],
    old
  );
  assert.equal(old.health, "verified", "the old call keeps its own live verdict");
  assert.equal(next.health, "verified");
  assert.equal(next.endingAt, null);
  assert.equal(next.sessionActive, true);
  assert.equal(next.samples.length, LIVE.filter((s) => s.kind === "sample").length);
});
