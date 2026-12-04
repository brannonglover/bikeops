/**
 * Audio health for a call, kept separate from the call's lifecycle.
 *
 * "Connected" from the Twilio SDK means signalling and the media connection
 * are up. It does not mean the phone's audio is on: on iOS Twilio only turns
 * call audio on when CallKit activates the audio session, and it is only
 * audible once packets actually flow both ways. This classifier answers that
 * second question from what can be observed — the session activating (native
 * diagnostics, iOS only) and packet counters from Call.getStats().
 *
 * Packets, not audio levels, decide health. A caller who says nothing still
 * sends packets, so silence is never mistaken for a broken call; a direction
 * whose counter stops moving is what marks one-way or missing audio. Each
 * direction is judged on its own, so one-way audio says which way.
 *
 * What "verified" does and does not mean: packets are moving both ways at
 * the network layer. It is evidence the media path works, not proof that
 * anyone can hear anything — the phone's output route, volume, or a muted
 * microphone are invisible to it. Nothing here should be presented to a user
 * as "you can hear the caller".
 *
 * Missing statistics are not media failure. When getStats() can't be read,
 * the verdict is "unknown" (reason stats_unavailable), never "degraded".
 *
 * Pure, with no React Native imports, so it can be exercised directly.
 * Phase 0 uses it for diagnostics only; the call UI does not read it yet.
 */

export type AudioHealth = "inactive" | "activating" | "ready" | "verified" | "degraded" | "failed";

export type AudioHealthReason =
  | "no_call_audio_requested"
  | "waiting_for_audio_session"
  | "audio_session_not_activated"
  | "audio_device_disabled"
  | "waiting_for_media_samples"
  | "media_flowing"
  | "no_media_flow"
  | "no_inbound_audio"
  | "no_outbound_audio"
  | "stats_unavailable";

/** One direction of media, judged from its packet counter. */
export type DirectionHealth = "flowing" | "stalled" | "unknown";

/** One reading of the call's cumulative audio packet counters. */
export type MediaSample = {
  /** Epoch milliseconds when the sample was taken. */
  t: number;
  packetsReceived: number;
  packetsSent: number;
};

export type AudioHealthInput = {
  now: number;
  /**
   * When the phone asked for call audio: the CallKit answer or start action
   * being fulfilled. Null before that.
   */
  audioRequestedAt: number | null;
  /**
   * When CallKit reported the audio session active. Null until then — and
   * always null where the platform doesn't report it (Android), which is what
   * `sessionTracked` is for.
   */
  audioSessionActivatedAt: number | null;
  /** Whether Twilio's audio device is enabled, as last reported natively. */
  audioDeviceEnabled: boolean;
  /** False where session activation can't be observed; it is then assumed. */
  sessionTracked: boolean;
  /** When the SDK reported Connected. Null while still connecting. */
  connectedAt: number | null;
  /** Cumulative counters, oldest first. */
  samples: readonly MediaSample[];
  /**
   * When getStats() started failing, if every read since then has failed;
   * null while reads succeed. Optional for callers that don't track it.
   */
  statsUnavailableSince?: number | null;
};

export type AudioHealthResult = {
  health: AudioHealth;
  reason: AudioHealthReason;
  /** Caller → phone: packets this phone receives. */
  inbound: DirectionHealth;
  /** Phone → caller: packets this phone sends. */
  outbound: DirectionHealth;
};

/**
 * How long after asking for call audio the session may take to activate
 * before the call is treated as having no audio path. CallKit normally
 * activates within a second of the action being fulfilled.
 */
export const AUDIO_ACTIVATION_TIMEOUT_MS = 5_000;

/**
 * The span of samples a verdict is drawn from. Long enough that a counter
 * read twice in quick succession can't look stalled, short enough that a
 * call that loses audio is noticed within seconds.
 */
export const MEDIA_WINDOW_MS = 4_000;

/** Packets a direction must move in the window to count as flowing. */
export const MIN_PACKETS_IN_WINDOW = 5;

export function classifyAudioHealth(input: AudioHealthInput): AudioHealthResult {
  const {
    now,
    audioRequestedAt,
    audioSessionActivatedAt,
    audioDeviceEnabled,
    sessionTracked,
    connectedAt,
    samples,
    statsUnavailableSince = null,
  } = input;
  const unknown = { inbound: "unknown", outbound: "unknown" } as const;

  const sessionActive = sessionTracked ? audioSessionActivatedAt !== null : connectedAt !== null;

  if (!sessionActive) {
    if (audioRequestedAt === null) {
      return { health: "inactive", reason: "no_call_audio_requested", ...unknown };
    }
    if (now - audioRequestedAt >= AUDIO_ACTIVATION_TIMEOUT_MS) {
      return { health: "failed", reason: "audio_session_not_activated", ...unknown };
    }
    return { health: "activating", reason: "waiting_for_audio_session", ...unknown };
  }

  if (sessionTracked && !audioDeviceEnabled) {
    return { health: "failed", reason: "audio_device_disabled", ...unknown };
  }

  if (
    connectedAt !== null &&
    statsUnavailableSince !== null &&
    now - statsUnavailableSince >= MEDIA_WINDOW_MS
  ) {
    return { health: "ready", reason: "stats_unavailable", ...unknown };
  }

  const flow = mediaFlow(samples);
  if (connectedAt === null || flow === null) {
    return { health: "ready", reason: "waiting_for_media_samples", ...unknown };
  }

  const inbound: DirectionHealth = flow.received >= MIN_PACKETS_IN_WINDOW ? "flowing" : "stalled";
  const outbound: DirectionHealth = flow.sent >= MIN_PACKETS_IN_WINDOW ? "flowing" : "stalled";
  const directions = { inbound, outbound };
  if (inbound === "flowing" && outbound === "flowing") {
    return { health: "verified", reason: "media_flowing", ...directions };
  }
  if (inbound === "stalled" && outbound === "stalled") {
    return { health: "degraded", reason: "no_media_flow", ...directions };
  }
  return inbound === "flowing"
    ? { health: "degraded", reason: "no_outbound_audio", ...directions }
    : { health: "degraded", reason: "no_inbound_audio", ...directions };
}

/**
 * Packets moved in each direction across the most recent MEDIA_WINDOW_MS of
 * samples, or null when the samples don't yet span a full window.
 */
export function mediaFlow(
  samples: readonly MediaSample[]
): { received: number; sent: number; spanMs: number } | null {
  if (samples.length < 2) return null;
  const latest = samples[samples.length - 1];
  // The newest sample at least a full window older than the latest one.
  let base: MediaSample | null = null;
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    if (latest.t - samples[i].t >= MEDIA_WINDOW_MS) {
      base = samples[i];
      break;
    }
  }
  if (!base) return null;
  return {
    // Counters only grow; a reset (new media session after a reconnect) reads
    // as no flow for one window rather than as a negative count.
    received: Math.max(latest.packetsReceived - base.packetsReceived, 0),
    sent: Math.max(latest.packetsSent - base.packetsSent, 0),
    spanMs: latest.t - base.t,
  };
}

/**
 * Sums the per-track counters in a Twilio stats report into one sample.
 * Loosely typed on purpose: this runs on whatever getStats() returned, and a
 * malformed report should produce a zero sample rather than throw mid-call.
 */
export function sampleFromStatsReport(report: unknown, t: number): MediaSample {
  const record = (report ?? {}) as {
    localAudioTrackStats?: { packetsSent?: number }[];
    remoteAudioTrackStats?: { packetsReceived?: number }[];
  };
  const sum = <T>(rows: T[] | undefined, pick: (row: T) => number | undefined) =>
    (Array.isArray(rows) ? rows : []).reduce((total, row) => {
      const value = row && typeof row === "object" ? pick(row) : undefined;
      return total + (typeof value === "number" && Number.isFinite(value) ? value : 0);
    }, 0);
  return {
    t,
    packetsReceived: sum(record.remoteAudioTrackStats, (row) => row.packetsReceived),
    packetsSent: sum(record.localAudioTrackStats, (row) => row.packetsSent),
  };
}
