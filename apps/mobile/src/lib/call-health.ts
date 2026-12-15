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
 * Packets, not audio levels, decide health. Each direction is judged on its
 * own, so one-way audio says which way. Silence suppression (Opus DTX) drops
 * a quiet direction to a trickle of comfort-noise packets, so a direction
 * counts as flowing on any packet in the window, and only a counter that has
 * not moved at all for STALL_WINDOW_MS marks it stalled.
 *
 * What "verified" does and does not mean: packets are moving both ways at
 * the network layer. It is evidence the media path works, not proof that
 * anyone can hear anything — the phone's output route, volume, or a muted
 * microphone are invisible to it. Nothing here should be presented to a user
 * as "you can hear the caller".
 *
 * Missing statistics are not media failure. When getStats() can't be read,
 * or a report carries no audio track rows for a direction, that direction is
 * "unknown", never "stalled". A counter that is present and reads zero is
 * evidence; a counter that is absent is not.
 *
 * Pure, with no React Native imports, so it can be exercised directly.
 * Phase 0 uses it for diagnostics only; the call UI does not read it yet.
 */

export type AudioHealth =
  | "inactive"
  | "activating"
  | "ready"
  | "verified"
  /** Audio is paused for a known, legitimate reason; not a failure. */
  | "interrupted"
  | "degraded"
  | "failed";

export type AudioHealthReason =
  | "no_call_audio_requested"
  | "waiting_for_audio_session"
  | "waiting_for_audio_device"
  | "audio_session_not_activated"
  | "audio_session_lost"
  /** Deactivated with no known cause, still inside AUDIO_SESSION_RECOVERY_MS. */
  | "audio_session_recovering"
  /** iOS interrupted the session (Siri, an alarm, another app's audio). */
  | "system_interruption"
  /** The call was put on hold through CallKit (e.g. to take a phone call). */
  | "call_on_hold"
  /** Twilio is re-establishing the media connection. */
  | "reconnecting"
  | "audio_device_disabled"
  | "waiting_for_media_samples"
  | "media_flowing"
  | "no_media_flow"
  | "no_inbound_audio"
  | "no_outbound_audio"
  | "stats_unavailable";

/** One direction of media, judged from its packet counter. */
export type DirectionHealth = "flowing" | "stalled" | "unknown";

/**
 * Cumulative packet counters for one direction, per media stream. Keyed by
 * peer connection, track and SSRC, so streams are summed without counting
 * one twice, and a stream that is replaced (new SSRC after a reconnect)
 * starts from zero instead of reading as a counter that went backwards.
 */
export type StreamCounters = Record<string, number>;

/** One reading of the call's audio packet counters. */
export type MediaSample = {
  /** Epoch milliseconds when the sample was taken. */
  t: number;
  /** Per-stream packets received; null when the report had no inbound audio rows. */
  received: StreamCounters | null;
  /** Per-stream packets sent; null when the report had no outbound audio rows. */
  sent: StreamCounters | null;
};

/** A known, legitimate reason the call's audio is paused, and since when. */
export type AudioInterruption = {
  kind: "system_interruption" | "call_on_hold" | "reconnecting";
  since: number;
};

export type AudioHealthInput = {
  now: number;
  /**
   * A legitimate pause in progress. While it lasts, a deactivated session or
   * stalled media reads "interrupted", not "failed" or "degraded". A system
   * interruption is excused for SYSTEM_INTERRUPTION_LIMIT_MS only: iOS does
   * not always say when one ends, and one that never ends must not hide a
   * dead call. Hold and reconnecting have their own ends (the user, Twilio).
   */
  interruption?: AudioInterruption | null;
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
  /**
   * When an active session was deactivated, while it stays inactive; null
   * otherwise. Lost once AUDIO_SESSION_RECOVERY_MS passes without it coming
   * back. Callers pass the later of the deactivation and the end of the last
   * interruption, so the recovery time runs from when audio could resume.
   * Deactivation as part of ending a call is teardown, not loss; that split
   * is the caller's (see call-audio-tracker.ts).
   */
  audioSessionLostAt?: number | null;
  /** Whether Twilio's audio device is enabled, as last reported natively. */
  audioDeviceEnabled: boolean;
  /**
   * When the native layer last reported the audio device's state, enabled or
   * not. A report after the session activated is the device's real state; no
   * report since then means Twilio simply hasn't switched it on yet.
   * Optional for callers that don't track it (treated as never reported).
   */
  audioDeviceReportedAt?: number | null;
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
 * How long after the session activates Twilio may take to enable its audio
 * device. Natively the two land 0-1 ms apart (Phase 0C), but JS can evaluate
 * between them; this keeps that gap "activating" instead of "failed".
 */
export const AUDIO_DEVICE_GRACE_MS = 2_000;

/**
 * The span of samples a verdict is drawn from. Long enough that a counter
 * read twice in quick succession can't look stalled, short enough that a
 * call that loses audio is noticed within seconds.
 */
export const MEDIA_WINDOW_MS = 4_000;

/**
 * Packets a direction must move in MEDIA_WINDOW_MS to count as flowing. One:
 * under silence suppression a quiet direction still sends a comfort-noise
 * packet every few hundred milliseconds, and any packet shows the transport
 * works. It shows nothing about whether the audio is audible.
 */
export const MIN_PACKETS_IN_WINDOW = 1;

/**
 * How long a direction's counters must stand completely still before it is
 * called stalled. Longer than MEDIA_WINDOW_MS so a low packet rate, or a
 * sample that lands just before the next packet, can't read as a stall.
 */
export const STALL_WINDOW_MS = 8_000;

/**
 * How long a live call's session may stay deactivated with no known cause
 * before it counts as lost. A route change or a brief system interruption
 * that iOS doesn't announce comes back well within this.
 */
export const AUDIO_SESSION_RECOVERY_MS = 3_000;

/** How long a system interruption is excused (see AudioHealthInput.interruption). */
export const SYSTEM_INTERRUPTION_LIMIT_MS = 30_000;

export function classifyAudioHealth(input: AudioHealthInput): AudioHealthResult {
  const {
    now,
    audioRequestedAt,
    audioSessionActivatedAt,
    audioSessionLostAt = null,
    audioDeviceEnabled,
    audioDeviceReportedAt = null,
    sessionTracked,
    connectedAt,
    samples,
    statsUnavailableSince = null,
    interruption = null,
  } = input;
  const unknown = { inbound: "unknown", outbound: "unknown" } as const;

  const callHasAudio = audioRequestedAt !== null || connectedAt !== null;
  if (
    interruption &&
    callHasAudio &&
    (interruption.kind !== "system_interruption" ||
      now - interruption.since < SYSTEM_INTERRUPTION_LIMIT_MS)
  ) {
    return { health: "interrupted", reason: interruption.kind, ...unknown };
  }

  const sessionActive = sessionTracked ? audioSessionActivatedAt !== null : connectedAt !== null;

  if (!sessionActive) {
    // The call had audio and lost it: a real failure, not slow activation.
    if (sessionTracked && audioSessionLostAt !== null) {
      if (now - audioSessionLostAt < AUDIO_SESSION_RECOVERY_MS) {
        return { health: "interrupted", reason: "audio_session_recovering", ...unknown };
      }
      return { health: "failed", reason: "audio_session_lost", ...unknown };
    }
    if (audioRequestedAt === null) {
      return { health: "inactive", reason: "no_call_audio_requested", ...unknown };
    }
    if (now - audioRequestedAt >= AUDIO_ACTIVATION_TIMEOUT_MS) {
      return { health: "failed", reason: "audio_session_not_activated", ...unknown };
    }
    return { health: "activating", reason: "waiting_for_audio_session", ...unknown };
  }

  if (sessionTracked && !audioDeviceEnabled) {
    // Not enabled yet, with no report since the session came up, and still
    // inside the grace period: a normal step between two native events.
    // A device reported off after activation, or never switched on within
    // the grace period, is a real failure and is never suppressed.
    const activatedAt = audioSessionActivatedAt as number;
    const reportedSinceActivation =
      audioDeviceReportedAt != null && audioDeviceReportedAt >= activatedAt;
    if (!reportedSinceActivation && now - activatedAt < AUDIO_DEVICE_GRACE_MS) {
      return { health: "activating", reason: "waiting_for_audio_device", ...unknown };
    }
    return { health: "failed", reason: "audio_device_disabled", ...unknown };
  }

  if (
    connectedAt !== null &&
    statsUnavailableSince !== null &&
    now - statsUnavailableSince >= MEDIA_WINDOW_MS
  ) {
    return { health: "ready", reason: "stats_unavailable", ...unknown };
  }

  if (connectedAt === null) {
    return { health: "ready", reason: "waiting_for_media_samples", ...unknown };
  }

  const inbound = directionHealth(samples, "received");
  const outbound = directionHealth(samples, "sent");
  const directions = { inbound, outbound };
  if (inbound === "flowing" && outbound === "flowing") {
    return { health: "verified", reason: "media_flowing", ...directions };
  }
  if (inbound === "stalled" && outbound === "stalled") {
    return { health: "degraded", reason: "no_media_flow", ...directions };
  }
  if (inbound === "stalled") {
    return { health: "degraded", reason: "no_inbound_audio", ...directions };
  }
  if (outbound === "stalled") {
    return { health: "degraded", reason: "no_outbound_audio", ...directions };
  }
  // Nothing confirmed either way. Say why: absent counters, or not enough yet.
  const latest = samples[samples.length - 1];
  const absent = latest !== undefined && (latest.received === null || latest.sent === null);
  return {
    health: "ready",
    reason: absent ? "stats_unavailable" : "waiting_for_media_samples",
    ...directions,
  };
}

/** Worse first: what a call's worst-seen health is judged by. */
const HEALTH_SEVERITY: Record<AudioHealth, number> = {
  failed: 5,
  degraded: 4,
  interrupted: 3,
  activating: 3,
  ready: 2,
  verified: 1,
  inactive: 0,
};

/**
 * The worse of a call's worst health so far and a new verdict. "inactive"
 * and "activating" are normal steps, never findings: they are not ranked, so
 * the gap between the session activating and the device switching on can't
 * become a call's lasting verdict. Real failures still rank, and stay.
 */
export function worseOf(
  worst: { health: AudioHealth; reason: AudioHealthReason } | null,
  next: { health: AudioHealth; reason: AudioHealthReason }
): { health: AudioHealth; reason: AudioHealthReason } | null {
  if (next.health === "inactive" || next.health === "activating") return worst;
  if (worst === null || HEALTH_SEVERITY[next.health] > HEALTH_SEVERITY[worst.health]) {
    return { health: next.health, reason: next.reason };
  }
  return worst;
}

type Direction = "received" | "sent";

/**
 * Flowing when the latest MEDIA_WINDOW_MS moved at least MIN_PACKETS_IN_WINDOW
 * packets; stalled only when the counters are present at both ends of a full
 * STALL_WINDOW_MS and moved not at all; otherwise unknown.
 */
function directionHealth(samples: readonly MediaSample[], direction: Direction): DirectionHealth {
  const recent = mediaFlow(samples, MEDIA_WINDOW_MS)?.[direction];
  if (recent == null) return "unknown";
  if (recent >= MIN_PACKETS_IN_WINDOW) return "flowing";
  const long = mediaFlow(samples, STALL_WINDOW_MS)?.[direction];
  return long === 0 ? "stalled" : "unknown";
}

/**
 * Packets moved in each direction between the latest sample and the newest
 * sample at least `windowMs` older, or null when the samples don't span the
 * window. A direction is null when either end has no counters for it.
 *
 * Per stream: a stream present at both ends counts its growth; a stream new
 * since the base (a reconnect's new SSRC) counts everything it has; a stream
 * whose counter went backwards was reset and counts what it has since. A
 * stream that disappeared contributes nothing. Never negative.
 */
export function mediaFlow(
  samples: readonly MediaSample[],
  windowMs: number = MEDIA_WINDOW_MS
): { received: number | null; sent: number | null; spanMs: number } | null {
  if (samples.length < 2) return null;
  const latest = samples[samples.length - 1];
  let base: MediaSample | null = null;
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    if (latest.t - samples[i].t >= windowMs) {
      base = samples[i];
      break;
    }
  }
  if (!base) return null;
  return {
    received: streamDelta(base.received, latest.received),
    sent: streamDelta(base.sent, latest.sent),
    spanMs: latest.t - base.t,
  };
}

function streamDelta(
  base: StreamCounters | null | undefined,
  latest: StreamCounters | null | undefined
): number | null {
  // Samples persisted by older builds have no per-stream counters.
  if (!isCounters(base) || !isCounters(latest)) return null;
  let total = 0;
  for (const [key, value] of Object.entries(latest)) {
    const before = base[key];
    total += before === undefined || value < before ? value : value - before;
  }
  return total;
}

function isCounters(value: unknown): value is StreamCounters {
  return value !== null && typeof value === "object";
}

/** Sum of a direction's counters across streams, for logs; null when absent. */
export function totalPackets(counters: StreamCounters | null | undefined): number | null {
  if (!isCounters(counters)) return null;
  return Object.values(counters).reduce((sum, value) => sum + value, 0);
}

/**
 * Reads Call.getStats() into one sample. Loosely typed on purpose: the SDK
 * declares a single StatsReport, but both native modules resolve an array of
 * them (one per peer connection), and a malformed report must produce
 * "no evidence" rather than throw mid-call. Accepts either shape.
 *
 * A direction is null unless at least one audio track row carries a finite,
 * non-negative counter for it; a row reading 0 is kept, since zero is a valid
 * reading. The same stream listed twice is taken once (its highest reading).
 */
export function sampleFromStatsReport(stats: unknown, t: number): MediaSample {
  const reports = Array.isArray(stats) ? stats : stats && typeof stats === "object" ? [stats] : [];
  const received: StreamCounters = {};
  const sent: StreamCounters = {};
  reports.forEach((report, reportIndex) => {
    if (!report || typeof report !== "object") return;
    const r = report as Record<string, unknown>;
    const pc =
      typeof r.peerConnectionId === "string" && r.peerConnectionId
        ? r.peerConnectionId
        : `report${reportIndex}`;
    collect(r.remoteAudioTrackStats, "packetsReceived", pc, received);
    collect(r.localAudioTrackStats, "packetsSent", pc, sent);
  });
  return {
    t,
    received: Object.keys(received).length ? received : null,
    sent: Object.keys(sent).length ? sent : null,
  };
}

function collect(
  rows: unknown,
  field: "packetsReceived" | "packetsSent",
  pc: string,
  into: StreamCounters
): void {
  if (!Array.isArray(rows)) return;
  rows.forEach((row, rowIndex) => {
    if (!row || typeof row !== "object") return;
    const r = row as Record<string, unknown>;
    const value = r[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;
    const track = typeof r.trackId === "string" ? r.trackId : "";
    const ssrc = typeof r.ssrc === "string" || typeof r.ssrc === "number" ? String(r.ssrc) : "";
    const key = track || ssrc ? `${pc}|${track}|${ssrc}` : `${pc}|#${rowIndex}`;
    into[key] = Math.max(into[key] ?? 0, value);
  });
}
