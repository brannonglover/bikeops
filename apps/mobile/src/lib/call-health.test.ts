/**
 * Run with: npx tsx --test src/lib/call-health.test.ts
 * (call-health.ts is pure, so Node's test runner needs no React Native.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUDIO_ACTIVATION_TIMEOUT_MS,
  MEDIA_WINDOW_MS,
  classifyAudioHealth,
  mediaFlow,
  sampleFromStatsReport,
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

/** Samples every second from T0, with the given per-second packet rates. */
function samples(seconds: number, inRate: number, outRate: number): MediaSample[] {
  return Array.from({ length: seconds + 1 }, (_, i) => ({
    t: T0 + i * 1000,
    packetsReceived: i * inRate,
    packetsSent: i * outRate,
  }));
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

test("an active session with Twilio's audio device off is a failure", () => {
  const result = verdict(
    input({ audioRequestedAt: T0, audioSessionActivatedAt: T0 + 300, audioDeviceEnabled: false })
  );
  assert.deepEqual(result, { health: "failed", reason: "audio_device_disabled" });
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

test("a silent caller is still verified: packets flow even without speech", () => {
  // Opus keeps sending (comfort-noise) packets through silence; only a stalled
  // counter counts against the call. Low but non-zero rate here.
  const result = classifyAudioHealth(input({ ...connected, samples: samples(6, 3, 50) }));
  assert.equal(result.health, "verified");
});

test("one-way audio is degraded, naming the missing direction", () => {
  assert.deepEqual(classifyAudioHealth(input({ ...connected, samples: samples(6, 0, 50) })), {
    health: "degraded",
    reason: "no_inbound_audio",
    inbound: "stalled",
    outbound: "flowing",
  });
  assert.deepEqual(classifyAudioHealth(input({ ...connected, samples: samples(6, 50, 0) })), {
    health: "degraded",
    reason: "no_outbound_audio",
    inbound: "flowing",
    outbound: "stalled",
  });
  assert.deepEqual(classifyAudioHealth(input({ ...connected, samples: samples(6, 0, 0) })), {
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

test("mediaFlow needs a full window and never goes negative after a counter reset", () => {
  assert.equal(mediaFlow([{ t: T0, packetsReceived: 0, packetsSent: 0 }]), null);
  assert.equal(mediaFlow(samples(3, 50, 50)), null);

  const reset: MediaSample[] = [
    { t: T0, packetsReceived: 500, packetsSent: 500 },
    { t: T0 + MEDIA_WINDOW_MS, packetsReceived: 10, packetsSent: 10 },
  ];
  assert.deepEqual(mediaFlow(reset), { received: 0, sent: 0, spanMs: MEDIA_WINDOW_MS });
});

test("sampleFromStatsReport sums tracks and tolerates junk", () => {
  const report = {
    localAudioTrackStats: [{ packetsSent: 10 }, { packetsSent: 5 }],
    remoteAudioTrackStats: [{ packetsReceived: 7 }, { packetsReceived: Number.NaN }],
  };
  assert.deepEqual(sampleFromStatsReport(report, 42), {
    t: 42,
    packetsReceived: 7,
    packetsSent: 15,
  });
  assert.deepEqual(sampleFromStatsReport(null, 1), { t: 1, packetsReceived: 0, packetsSent: 0 });
  assert.deepEqual(sampleFromStatsReport({ localAudioTrackStats: "nope" }, 1).packetsSent, 0);
});
