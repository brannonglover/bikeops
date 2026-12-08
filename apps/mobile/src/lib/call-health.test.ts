/**
 * Run with: npx tsx --test src/lib/call-health.test.ts
 * (call-health.ts is pure, so Node's test runner needs no React Native.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUDIO_ACTIVATION_TIMEOUT_MS,
  AUDIO_DEVICE_GRACE_MS,
  MEDIA_WINDOW_MS,
  STALL_WINDOW_MS,
  classifyAudioHealth,
  mediaFlow,
  sampleFromStatsReport,
  worseOf,
  type AudioHealthInput,
  type MediaSample,
} from "./call-health";

const T0 = 1_000_000;

/** The verdict without the per-direction detail. */
function verdict(i: AudioHealthInput) {
  const { health, reason } = classifyAudioHealth(i);
  return { health, reason };
}

function input(overrides: Partial<AudioHealthInput>): AudioHealthInput {
  return {
    now: T0,
    audioRequestedAt: null,
    audioSessionActivatedAt: null,
    audioDeviceEnabled: false,
    sessionTracked: true,
    connectedAt: null,
    samples: [],
    ...overrides,
  };
}

/** One-stream sample with the given cumulative counters (null = absent). */
function sample(t: number, rx: number | null, tx: number | null): MediaSample {
  return {
    t,
    received: rx === null ? null : { "pc|in|1": rx },
    sent: tx === null ? null : { "pc|out|2": tx },
  };
}

/** Samples every second from T0, with the given per-second packet rates. */
function samples(seconds: number, inRate: number, outRate: number): MediaSample[] {
  return Array.from({ length: seconds + 1 }, (_, i) => sample(T0 + i * 1000, i * inRate, i * outRate));
}

test("inactive before call audio is requested", () => {
  assert.deepEqual(verdict(input({})), {
    health: "inactive",
    reason: "no_call_audio_requested",
  });
});

test("activating while the session is pending, failed once it overruns", () => {
  const pending = classifyAudioHealth(
    input({ audioRequestedAt: T0, now: T0 + AUDIO_ACTIVATION_TIMEOUT_MS - 1 })
  );
  assert.equal(pending.health, "activating");

  const overdue = verdict(input({ audioRequestedAt: T0, now: T0 + AUDIO_ACTIVATION_TIMEOUT_MS }));
  assert.deepEqual(overdue, { health: "failed", reason: "audio_session_not_activated" });
});

test("the device not yet on, just after the session activates, is still activating", () => {
  const base = { audioRequestedAt: T0, audioSessionActivatedAt: T0 + 300, audioDeviceEnabled: false };
  assert.deepEqual(verdict(input({ ...base, now: T0 + 300 })), {
    health: "activating",
    reason: "waiting_for_audio_device",
  });
  assert.deepEqual(verdict(input({ ...base, now: T0 + 300 + AUDIO_DEVICE_GRACE_MS - 1 })), {
    health: "activating",
    reason: "waiting_for_audio_device",
  });
});

test("genuine device failures are not suppressed", () => {
  // Never switched on within the grace period.
  const base = { audioRequestedAt: T0, audioSessionActivatedAt: T0 + 300, audioDeviceEnabled: false };
  assert.deepEqual(verdict(input({ ...base, now: T0 + 300 + AUDIO_DEVICE_GRACE_MS })), {
    health: "failed",
    reason: "audio_device_disabled",
  });
  // Reported off after the session activated: failed at once, grace or not.
  assert.deepEqual(verdict(input({ ...base, now: T0 + 400, audioDeviceReportedAt: T0 + 350 })), {
    health: "failed",
    reason: "audio_device_disabled",
  });
  // Switched off mid-call, long after it was on.
  assert.deepEqual(
    verdict(
      input({
        ...base,
        connectedAt: T0 + 1_100,
        now: T0 + 20_000,
        audioDeviceReportedAt: T0 + 19_000,
      })
    ),
    { health: "failed", reason: "audio_device_disabled" }
  );
  // A report from before this activation doesn't count as one after it.
  assert.equal(
    classifyAudioHealth(input({ ...base, now: T0 + 301, audioDeviceReportedAt: T0 - 5_000 })).health,
    "activating"
  );
});

test("regression: the Phase 0C native event order ends verified, worst never failed", () => {
  // Observed on device (18:12:25 call): answer fulfilled, session activated
  // at +273 ms, device enabled at +273/274 ms, Connected at +1146 ms, then
  // media. JS evaluated after each event, so it saw the session active with
  // the device still off, and the old classifier pinned worst = failed.
  const timeline: { at: number; patch: Partial<AudioHealthInput> }[] = [
    { at: T0, patch: { audioRequestedAt: T0 } },
    { at: T0 + 273, patch: { audioSessionActivatedAt: T0 + 273 } },
    { at: T0 + 274, patch: { audioDeviceEnabled: true, audioDeviceReportedAt: T0 + 274 } },
    { at: T0 + 1_146, patch: { connectedAt: T0 + 1_146 } },
  ];
  let state = input({});
  let worst: ReturnType<typeof worseOf> = null;
  const seen: string[] = [];
  for (const { at, patch } of timeline) {
    state = { ...state, ...patch, now: at };
    const v = classifyAudioHealth(state);
    seen.push(`${v.health}:${v.reason}`);
    worst = worseOf(worst, v);
  }
  const media = Array.from({ length: 6 }, (_, i) =>
    sample(T0 + 2_000 + i * 1000, i * 50, i * 50)
  );
  state = { ...state, samples: media, now: T0 + 7_000 };
  const final = classifyAudioHealth(state);
  worst = worseOf(worst, final);

  assert.deepEqual(seen, [
    "activating:waiting_for_audio_session",
    "activating:waiting_for_audio_device",
    "ready:waiting_for_media_samples",
    "ready:waiting_for_media_samples",
  ]);
  assert.equal(final.health, "verified");
  assert.deepEqual(worst, { health: "ready", reason: "waiting_for_media_samples" });
});

test("worseOf ranks real findings, never the transitional steps", () => {
  assert.equal(worseOf(null, { health: "activating", reason: "waiting_for_audio_device" }), null);
  assert.equal(worseOf(null, { health: "inactive", reason: "no_call_audio_requested" }), null);
  const failed = { health: "failed", reason: "audio_device_disabled" } as const;
  assert.deepEqual(worseOf({ health: "verified", reason: "media_flowing" }, failed), failed);
  // A real failure stays the worst even after the call recovers.
  assert.deepEqual(worseOf(failed, { health: "verified", reason: "media_flowing" }), failed);
});

test("ready until there is a full window of samples", () => {
  const result = verdict(
    input({
      audioRequestedAt: T0,
      audioSessionActivatedAt: T0,
      audioDeviceEnabled: true,
      connectedAt: T0,
      samples: samples(2, 50, 50),
    })
  );
  assert.deepEqual(result, { health: "ready", reason: "waiting_for_media_samples" });
});

const connected = {
  audioRequestedAt: T0,
  audioSessionActivatedAt: T0,
  audioDeviceEnabled: true,
  connectedAt: T0,
};

test("verified when packets flow both ways", () => {
  const result = classifyAudioHealth(input({ ...connected, samples: samples(6, 50, 50) }));
  assert.deepEqual(result, {
    health: "verified",
    reason: "media_flowing",
    inbound: "flowing",
    outbound: "flowing",
  });
});

test("silence suppression: a trickle of comfort-noise packets is still flowing", () => {
  // Opus DTX sends a packet every ~400 ms through silence: about 2-3 a second,
  // and a sample can land between packets. Any packet in the window counts.
  const trickle: MediaSample[] = [0, 1, 1, 2, 2, 2, 3].map((n, i) => sample(T0 + i * 1000, n, i * 50));
  assert.equal(classifyAudioHealth(input({ ...connected, samples: trickle })).health, "verified");
});

test("a quiet window shorter than the stall window is not a stall", () => {
  // Inbound stops for 5 s: too short to call it stalled with DTX in play.
  const pause = [0, 50, 100, 100, 100, 100, 100, 100].map((n, i) => sample(T0 + i * 1000, n, i * 50));
  const result = classifyAudioHealth(input({ ...connected, samples: pause }));
  assert.equal(result.inbound, "unknown");
  assert.equal(result.health, "ready");
  assert.equal(result.reason, "waiting_for_media_samples");
});

test("one-way audio is degraded, naming the missing direction", () => {
  const span = STALL_WINDOW_MS / 1000;
  assert.deepEqual(classifyAudioHealth(input({ ...connected, samples: samples(span, 0, 50) })), {
    health: "degraded",
    reason: "no_inbound_audio",
    inbound: "stalled",
    outbound: "flowing",
  });
  assert.deepEqual(classifyAudioHealth(input({ ...connected, samples: samples(span, 50, 0) })), {
    health: "degraded",
    reason: "no_outbound_audio",
    inbound: "flowing",
    outbound: "stalled",
  });
  assert.deepEqual(classifyAudioHealth(input({ ...connected, samples: samples(span, 0, 0) })), {
    health: "degraded",
    reason: "no_media_flow",
    inbound: "stalled",
    outbound: "stalled",
  });
});

test("missing statistics are unknown, never degraded", () => {
  // Stalled-looking samples, but every read for the last window has failed:
  // that says nothing about the media.
  const result = classifyAudioHealth(
    input({
      ...connected,
      now: T0 + 10_000,
      samples: samples(6, 0, 0),
      statsUnavailableSince: T0 + 10_000 - MEDIA_WINDOW_MS,
    })
  );
  assert.deepEqual(result, {
    health: "ready",
    reason: "stats_unavailable",
    inbound: "unknown",
    outbound: "unknown",
  });
  // A single failed read inside the window doesn't override real samples.
  const brief = classifyAudioHealth(
    input({
      ...connected,
      now: T0 + 6_000,
      samples: samples(6, 50, 50),
      statsUnavailableSince: T0 + 5_500,
    })
  );
  assert.equal(brief.health, "verified");
});

test("untracked platforms (Android) treat connected as an active session", () => {
  const result = classifyAudioHealth(
    input({
      sessionTracked: false,
      audioRequestedAt: T0,
      connectedAt: T0,
      samples: samples(6, 50, 50),
    })
  );
  assert.equal(result.health, "verified");
});

test("absent counters are unknown, never stalled; present zeros are evidence", () => {
  const absentIn = Array.from({ length: 10 }, (_, i) => sample(T0 + i * 1000, null, i * 50));
  const result = classifyAudioHealth(input({ ...connected, samples: absentIn }));
  assert.deepEqual(result, {
    health: "ready",
    reason: "stats_unavailable",
    inbound: "unknown",
    outbound: "flowing",
  });
  const allAbsent = Array.from({ length: 10 }, (_, i) => sample(T0 + i * 1000, null, null));
  assert.equal(classifyAudioHealth(input({ ...connected, samples: allAbsent })).health, "ready");

  const zeros = Array.from({ length: 10 }, (_, i) => sample(T0 + i * 1000, 0, i * 50));
  assert.equal(classifyAudioHealth(input({ ...connected, samples: zeros })).reason, "no_inbound_audio");
});

test("mediaFlow needs a full window", () => {
  assert.equal(mediaFlow([sample(T0, 0, 0)]), null);
  assert.equal(mediaFlow(samples(3, 50, 50)), null);
  assert.deepEqual(mediaFlow(samples(4, 50, 10)), { received: 200, sent: 40, spanMs: 4000 });
});

test("mediaFlow handles counter resets and replaced streams without going negative", () => {
  // Same stream, counter reset (500 -> 10): counts the 10 since the reset.
  const reset = [sample(T0, 500, 500), sample(T0 + MEDIA_WINDOW_MS, 10, 10)];
  assert.deepEqual(mediaFlow(reset), { received: 10, sent: 10, spanMs: MEDIA_WINDOW_MS });

  // Reconnect: the old SSRC disappears, a new one starts from zero.
  const replaced: MediaSample[] = [
    { t: T0, received: { "pc|a|111": 900 }, sent: { "pc|b|222": 900 } },
    { t: T0 + MEDIA_WINDOW_MS, received: { "pc|a|333": 40 }, sent: { "pc|b|222": 950 } },
  ];
  assert.deepEqual(mediaFlow(replaced), { received: 40, sent: 50, spanMs: MEDIA_WINDOW_MS });

  // Two distinct inbound streams are summed, each from its own base.
  const two: MediaSample[] = [
    { t: T0, received: { x: 100, y: 5 }, sent: { z: 0 } },
    { t: T0 + MEDIA_WINDOW_MS, received: { x: 150, y: 25 }, sent: { z: 0 } },
  ];
  assert.deepEqual(mediaFlow(two), { received: 70, sent: 0, spanMs: MEDIA_WINDOW_MS });

  // Samples restored from an older build carry no per-stream counters.
  const legacy = [
    { t: T0, packetsReceived: 0, packetsSent: 0 },
    { t: T0 + MEDIA_WINDOW_MS, packetsReceived: 50, packetsSent: 50 },
  ] as unknown as MediaSample[];
  assert.deepEqual(mediaFlow(legacy), { received: null, sent: null, spanMs: MEDIA_WINDOW_MS });
});

// What TwilioVoiceReactNative.m call_getStats resolves on iOS
// ([TwilioVoiceStatsReport jsonWithStatsReportsArray:]): an ARRAY of reports,
// though the SDK's TypeScript declares a single StatsReport.
const iosStats = (sent: number, received: number) => [
  {
    peerConnectionId: "PC-1F0A",
    localAudioTrackStats: [
      {
        codec: "opus",
        packetsLost: 0,
        ssrc: "3519264810",
        timestamp: 1796583145123.4,
        trackId: "8C6C2A1E-local",
        bytesSent: sent * 80,
        packetsSent: sent,
        roundTripTime: 42,
        audioLevel: 1210,
        jitter: 3,
      },
    ],
    remoteAudioTrackStats: [
      {
        codec: "opus",
        packetsLost: 1,
        ssrc: "1170355812",
        timestamp: 1796583145123.4,
        trackId: "5F2D-remote",
        bytesReceived: received * 80,
        packetsReceived: received,
        audioLevel: 3301,
        jitter: 5,
        mos: 4.38,
      },
    ],
    iceCandidateStats: [],
    iceCandidatePairStats: [],
  },
];

// What StatsListenerProxy.onStats resolves on Android: also an array of
// report maps with the same keys.
const androidStats = (sent: number, received: number) => [
  {
    peerConnectionId: "android-pc-0",
    localAudioTrackStats: [
      { codec: "opus", packetsLost: 0, ssrc: "2204", timestamp: 1796583145.123, trackId: "local-audio", bytesSent: sent * 80, packetsSent: sent, audioLevel: 0, jitter: 0, roundTripTime: 61 },
    ],
    remoteAudioTrackStats: [
      { codec: "opus", packetsLost: 0, ssrc: "9931", timestamp: 1796583145.123, trackId: "remote-audio", bytesReceived: received * 80, packetsReceived: received, audioLevel: 0, jitter: 2, mos: 4.4 },
    ],
    iceCandidateStats: [],
    iceCandidatePairStats: [],
  },
];

test("regression: the native iOS array payload is read, not scored as 0/0", () => {
  // Phase 0C: every sample read 0/0 because the array was treated as one report.
  const s = sampleFromStatsReport(iosStats(612, 598), 42);
  assert.deepEqual(s, {
    t: 42,
    received: { "PC-1F0A|5F2D-remote|1170355812": 598 },
    sent: { "PC-1F0A|8C6C2A1E-local|3519264810": 612 },
  });

  // A good call, sampled every second, verifies.
  const good = Array.from({ length: 6 }, (_, i) =>
    sampleFromStatsReport(iosStats(i * 50, i * 50), T0 + i * 1000)
  );
  assert.equal(classifyAudioHealth(input({ ...connected, samples: good })).health, "verified");
});

test("the Android array payload and a single report object read the same way", () => {
  const android = sampleFromStatsReport(androidStats(10, 7), 1);
  assert.deepEqual(android.received, { "android-pc-0|remote-audio|9931": 7 });
  assert.deepEqual(android.sent, { "android-pc-0|local-audio|2204": 10 });

  const single = sampleFromStatsReport(androidStats(10, 7)[0], 1);
  assert.deepEqual(single, android);
});

test("streams are summed once each, and junk is no evidence rather than zero", () => {
  const report = [
    {
      peerConnectionId: "pc",
      localAudioTrackStats: [
        { trackId: "a", ssrc: "1", packetsSent: 10 },
        { trackId: "b", ssrc: "2", packetsSent: 5 },
        // The same stream listed twice is not double-counted.
        { trackId: "a", ssrc: "1", packetsSent: 9 },
      ],
      remoteAudioTrackStats: [{ trackId: "r", ssrc: "3", packetsReceived: Number.NaN }],
    },
  ];
  const s = sampleFromStatsReport(report, 1);
  assert.deepEqual(s.sent, { "pc|a|1": 10, "pc|b|2": 5 });
  assert.equal(s.received, null);

  assert.deepEqual(sampleFromStatsReport(null, 1), { t: 1, received: null, sent: null });
  assert.deepEqual(sampleFromStatsReport([], 1), { t: 1, received: null, sent: null });
  assert.deepEqual(sampleFromStatsReport({ localAudioTrackStats: "nope" }, 1).sent, null);
  // A real zero is kept as a reading.
  const zero = sampleFromStatsReport([{ remoteAudioTrackStats: [{ trackId: "r", packetsReceived: 0 }] }], 1);
  assert.deepEqual(zero.received, { "report0|r|": 0 });
});
