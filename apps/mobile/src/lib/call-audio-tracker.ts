/**
 * A call's audio state and health, driven by its lifecycle.
 *
 * Audio health only means something while a call is live. Phase 0C's R2
 * call showed what happens otherwise: the hang-up began (CallKit end action),
 * iOS deactivated the audio session 194 ms later, and the disconnect was
 * recorded 1 ms after that. Health was still being scored, so the normal
 * teardown read as "failed: audio_session_not_activated" and replaced the
 * call's real verdict, its worst health and its media assessment.
 *
 * Each call trace now has a phase:
 *
 *   ringing     audio health doesn't apply yet ("inactive")
 *   activating  answered or dialled; activation steps are normal
 *   connected   session, device and both media directions are judged
 *   ending      a confirmed termination has begun; active health is frozen
 *   ended       the call is over; late teardown events are still recorded
 *
 * Ending begins at the first termination event attributed to this call by
 * its own identifiers (hang-up request, CallKit end action, decline, cancel,
 * connect timeout, accept failure, connect failure, disconnect), not at the
 * final disconnect callback. An event attributed only by recency
 * (`explicit: false`) never ends a call, so a stale or unrelated
 * termination can't stop health for a newer call. Repeats are harmless: the
 * earliest termination time wins.
 *
 * Active-call health (the verdict, the worst verdict, both media directions)
 * is updated only by events stamped before ending began. That keeps genuine
 * failures that happened before the hang-up, even when their native events
 * are drained after it, and keeps teardown from overwriting anything.
 * Events stamped later update a separate teardown health. Raw events are
 * recorded by the caller either way.
 *
 * Legitimate pauses are told apart from failures. A CallKit hold, an iOS
 * audio interruption, or Twilio reconnecting makes the call "interrupted"
 * with that reason, never "failed": the session and media are expected to
 * stop. A deactivation with no known cause gets AUDIO_SESSION_RECOVERY_MS to
 * come back (a route change, an unannounced interruption) before it counts
 * as lost. When audio resumes, media is judged only from samples taken after
 * it, so the quiet stretch can't read as a stall. A route change (Bluetooth
 * connecting, the speaker) changes none of this: it is recorded, not judged.
 *
 * Scope: one tracker per call attempt (one CallKit UUID / CallSid), owned by
 * that attempt's trace. Nothing here is shared between calls; which trace an
 * event or sample reaches is call-trace-match.ts and call-attribution.ts.
 *
 * Pure, with no React Native imports, so whole event sequences can be
 * replayed in tests. Not tied to Twilio or React Native beyond event names,
 * so it can back a native voice engine's diagnostics later.
 */
import {
  classifyAudioHealth,
  type AudioInterruption,
  worseOf,
  type AudioHealth,
  type AudioHealthReason,
  type DirectionHealth,
  type MediaSample,
} from "./call-health";

export type CallPhase = "ringing" | "activating" | "connected" | "ending" | "ended";

export type AudioTracking = {
  phase: CallPhase;
  /** When a confirmed termination began, and which event began it. */
  endingAt: number | null;
  endingEvent: string | null;

  requestedAt: number | null;
  sessionActive: boolean;
  /** Latest activation. Kept after deactivation: activation timing survives teardown. */
  sessionActivatedAt: number | null;
  firstSessionActivatedAt: number | null;
  sessionDeactivatedAt: number | null;
  deviceEnabled: boolean;
  /** When the native layer last reported the device's state. */
  deviceReportedAt: number | null;
  connectedAt: number | null;
  samples: MediaSample[];
  /** When getStats() began failing, while every read since has failed. */
  statsUnavailableSince: number | null;

  /** An iOS audio interruption in progress: when it began. */
  interruptedSince: number | null;
  /** On hold through CallKit: since when. */
  heldSince: number | null;
  /** Twilio reconnecting: since when. */
  reconnectingSince: number | null;
  /** When the last interruption, hold or reconnect ended. */
  interruptionClearedAt: number | null;
  /** Media is judged from samples at or after this (the last resume). */
  mediaSince: number | null;
  /** Legitimate pauses seen while the call was live. */
  interruptions: number;

  /** Active-call health: the last verdict while the call was live. */
  health: AudioHealth;
  reason: AudioHealthReason;
  inbound: DirectionHealth;
  outbound: DirectionHealth;
  /** The worst active-call verdict, and why. */
  worstHealth: AudioHealth | null;
  worstReason: AudioHealthReason | null;

  /** Health while ending, recorded apart so it never replaces the above. */
  teardownHealth: AudioHealth | null;
  teardownReason: AudioHealthReason | null;
};

export type TrackerEvent = {
  name: string;
  /** Epoch ms the event happened (native events: native clock). */
  at: number;
  data?: Record<string, unknown>;
  /**
   * True when the event was attributed to this call by its own identifiers
   * (CallKit UUID, CallSid, call id). False when it was attributed by
   * recency or time. Only explicit events move the call into ending.
   */
  explicit: boolean;
};

export type TrackerOptions = {
  /** False where session activation can't be observed (Android). */
  sessionTracked: boolean;
  /** Samples kept per call. */
  maxSamples?: number;
};

/** A health change worth recording, active or teardown. */
export type HealthChange = {
  kind: "active" | "teardown";
  phase: CallPhase;
  previous: AudioHealth | null;
  health: AudioHealth;
  reason: AudioHealthReason;
  inbound: DirectionHealth;
  outbound: DirectionHealth;
};

/** Answering or dialling under way: activation steps are expected. */
const ACTIVATING_EVENTS = new Set([
  "answer_requested",
  "answer_requested_in_app",
  "callkit_answer_action",
  "callkit_answer_fulfilled",
  "callkit_start_action",
  "callkit_start_fulfilled",
]);

const CONNECTED_EVENTS = new Set([
  "call_connected",
  "sdk_connected",
  "call_reconnected",
  "sdk_reconnected",
]);

/** A confirmed termination path has begun. */
export const TERMINATION_EVENTS = new Set([
  "hangup_requested",
  "callkit_end_action",
  "invite_rejected_event",
  "connect_timeout",
  "invite_accept_rejected",
  "invite_accept_failed",
  "invite_cancelled",
  "invite_cancelled_event",
  "call_connect_failed",
  "sdk_connect_failure",
  "call_disconnected",
  "sdk_disconnected",
  "trace_finished",
]);

/** Termination events after which the call is over, not just ending. */
const FINAL_EVENTS = new Set([
  "invite_accept_failed",
  "invite_cancelled",
  "invite_cancelled_event",
  "call_connect_failed",
  "sdk_connect_failure",
  "call_disconnected",
  "sdk_disconnected",
  "trace_finished",
]);

const RECONNECTING_EVENTS = new Set(["call_reconnecting", "sdk_reconnecting"]);
const RECONNECTED_EVENTS = new Set(["call_reconnected", "sdk_reconnected"]);

const DEFAULT_MAX_SAMPLES = 60;

export function newAudioTracking(): AudioTracking {
  return {
    phase: "ringing",
    endingAt: null,
    endingEvent: null,
    requestedAt: null,
    sessionActive: false,
    sessionActivatedAt: null,
    firstSessionActivatedAt: null,
    sessionDeactivatedAt: null,
    deviceEnabled: false,
    deviceReportedAt: null,
    connectedAt: null,
    samples: [],
    statsUnavailableSince: null,
    interruptedSince: null,
    heldSince: null,
    reconnectingSince: null,
    interruptionClearedAt: null,
    mediaSince: null,
    interruptions: 0,
    health: "inactive",
    reason: "no_call_audio_requested",
    inbound: "unknown",
    outbound: "unknown",
    worstHealth: null,
    worstReason: null,
    teardownHealth: null,
    teardownReason: null,
  };
}

/** Whether an event at `at` still belongs to the live call. */
export function isBeforeEnding(audio: AudioTracking, at: number): boolean {
  return audio.endingAt === null || at < audio.endingAt;
}

/**
 * Applies one lifecycle or audio event; returns the health changes it caused.
 * Usually none or one; two when it begins ending: a last live verdict as of
 * just before, then teardown.
 */
export function applyAudioEvent(
  audio: AudioTracking,
  event: TrackerEvent,
  options: TrackerOptions
): HealthChange[] {
  const { name, at, data } = event;
  const changes: HealthChange[] = [];

  if (event.explicit && TERMINATION_EVENTS.has(name)) {
    if (audio.endingAt === null) {
      // Health only moves on events and refreshes; a loss whose recovery
      // time ran out since the last one is judged now, while still live.
      const closing = evaluate(audio, at - 1, options);
      if (closing) changes.push(closing);
    }
    if (audio.endingAt === null || at < audio.endingAt) {
      audio.endingAt = at;
      audio.endingEvent = name;
    }
    audio.phase = FINAL_EVENTS.has(name) || audio.phase === "ended" ? "ended" : "ending";
  } else if (audio.endingAt === null) {
    if (CONNECTED_EVENTS.has(name)) audio.phase = "connected";
    else if (ACTIVATING_EVENTS.has(name) && audio.phase === "ringing") audio.phase = "activating";
  }

  const live = isBeforeEnding(audio, at);
  const pauseBegins = (since: number | null) => {
    if (since === null && live) audio.interruptions += 1;
    return since ?? at;
  };
  const resume = () => {
    audio.interruptionClearedAt = at;
    audio.mediaSince = at;
  };

  if (RECONNECTING_EVENTS.has(name)) {
    audio.reconnectingSince = pauseBegins(audio.reconnectingSince);
  } else if (RECONNECTED_EVENTS.has(name) && audio.reconnectingSince !== null) {
    audio.reconnectingSince = null;
    resume();
  }

  switch (name) {
    case "audio_session_interruption":
      if (data?.interruption === "began") {
        audio.interruptedSince = pauseBegins(audio.interruptedSince);
      } else if (data?.interruption === "ended" && audio.interruptedSince !== null) {
        audio.interruptedSince = null;
        resume();
      }
      break;
    case "callkit_set_held_action":
      if (data?.onHold === true) {
        audio.heldSince = pauseBegins(audio.heldSince);
      } else if (data?.onHold === false && audio.heldSince !== null) {
        audio.heldSince = null;
        resume();
      }
      break;
    case "callkit_answer_fulfilled":
    case "callkit_start_fulfilled":
      audio.requestedAt = audio.requestedAt ?? at;
      break;
    case "audio_session_activated":
      if (audio.firstSessionActivatedAt !== null) {
        // Coming back: whatever interrupted it is over, even if iOS never
        // said so, and media starts a fresh baseline.
        audio.interruptedSince = null;
        resume();
      }
      audio.sessionActive = true;
      audio.sessionActivatedAt = at;
      audio.firstSessionActivatedAt = audio.firstSessionActivatedAt ?? at;
      audio.sessionDeactivatedAt = null;
      break;
    case "audio_device_enabled":
      audio.deviceEnabled = data?.enabled === true;
      audio.deviceReportedAt = at;
      break;
    case "audio_session_deactivated":
      audio.sessionActive = false;
      audio.sessionDeactivatedAt = at;
      audio.deviceEnabled = false;
      break;
    case "call_connected":
    case "sdk_connected":
      audio.connectedAt = audio.connectedAt ?? at;
      // Android reports no session events: the request is the connect.
      if (!options.sessionTracked) audio.requestedAt = audio.requestedAt ?? at;
      break;
    default:
      break;
  }
  const change = evaluate(audio, at, options);
  if (change) changes.push(change);
  return changes;
}

/** Records a media statistics sample. Late samples never touch active health. */
export function applyMediaSample(
  audio: AudioTracking,
  sample: MediaSample,
  options: TrackerOptions
): HealthChange | null {
  audio.statsUnavailableSince = null;
  audio.samples.push(sample);
  const max = options.maxSamples ?? DEFAULT_MAX_SAMPLES;
  if (audio.samples.length > max) audio.samples.splice(0, audio.samples.length - max);
  return evaluate(audio, sample.t, options);
}

/** Records a failed statistics read: a gap in evidence, never "no audio". */
export function applyStatsUnavailable(
  audio: AudioTracking,
  at: number,
  options: TrackerOptions
): HealthChange | null {
  audio.statsUnavailableSince = audio.statsUnavailableSince ?? at;
  return evaluate(audio, at, options);
}

/** Re-evaluates against the clock ("the session never activated" sends no event). */
export function refreshAudio(
  audio: AudioTracking,
  at: number,
  options: TrackerOptions
): HealthChange | null {
  return evaluate(audio, at, options);
}

/** The legitimate pause in effect, most deliberate first. */
function currentInterruption(audio: AudioTracking): AudioInterruption | null {
  if (audio.heldSince !== null) return { kind: "call_on_hold", since: audio.heldSince };
  if (audio.interruptedSince !== null) {
    return { kind: "system_interruption", since: audio.interruptedSince };
  }
  if (audio.reconnectingSince !== null) {
    return { kind: "reconnecting", since: audio.reconnectingSince };
  }
  return null;
}

function evaluate(audio: AudioTracking, at: number, options: TrackerOptions): HealthChange | null {
  const live = isBeforeEnding(audio, at);
  const lostAt =
    audio.sessionActive || audio.sessionDeactivatedAt === null
      ? null
      : Math.max(audio.sessionDeactivatedAt, audio.interruptionClearedAt ?? -Infinity);
  const since = audio.mediaSince;
  const next = classifyAudioHealth({
    now: at,
    interruption: currentInterruption(audio),
    audioRequestedAt: audio.requestedAt,
    audioSessionActivatedAt: audio.sessionActive ? audio.sessionActivatedAt : null,
    audioSessionLostAt: lostAt,
    audioDeviceEnabled: audio.deviceEnabled,
    audioDeviceReportedAt: audio.deviceReportedAt,
    sessionTracked: options.sessionTracked,
    connectedAt: audio.connectedAt,
    samples: since === null ? audio.samples : audio.samples.filter((s) => s.t >= since),
    statsUnavailableSince: audio.statsUnavailableSince,
  });

  if (!live) {
    if (next.health === audio.teardownHealth && next.reason === audio.teardownReason) return null;
    const previous = audio.teardownHealth;
    audio.teardownHealth = next.health;
    audio.teardownReason = next.reason;
    return { kind: "teardown", phase: audio.phase, previous, ...next };
  }

  if (
    next.health === audio.health &&
    next.reason === audio.reason &&
    next.inbound === audio.inbound &&
    next.outbound === audio.outbound
  ) {
    return null;
  }
  const previous = audio.health;
  audio.health = next.health;
  audio.reason = next.reason;
  audio.inbound = next.inbound;
  audio.outbound = next.outbound;
  const worst = worseOf(
    audio.worstHealth && audio.worstReason
      ? { health: audio.worstHealth, reason: audio.worstReason }
      : null,
    next
  );
  audio.worstHealth = worst?.health ?? null;
  audio.worstReason = worst?.reason ?? null;
  return { kind: "active", phase: audio.phase, previous, ...next };
}
