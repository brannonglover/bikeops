import { AppState, NativeModules, Platform } from "react-native";
import Constants from "expo-constants";
import { documentDirectory, readAsStringAsync, writeAsStringAsync } from "expo-file-system/legacy";
import { api } from "@/lib/api";
import {
  classifyAudioHealth,
  totalPackets,
  worseOf,
  type AudioHealth,
  type AudioHealthReason,
  type DirectionHealth,
  type MediaSample,
} from "@/lib/call-health";
import {
  attributeSessionEvent,
  audioCallUuidOf,
  type AttributionCandidate,
} from "@/lib/call-attribution";

/**
 * Structured call diagnostics: one trace per call, holding every lifecycle
 * milestone from JS and from the native layer with the identifiers needed to
 * line it up with the server and Twilio.
 *
 * Identifiers a trace collects as they become known:
 *  - callId        our Call row (inbound: from the invite's custom parameter
 *                  or the ring notification; outbound: resolved server-side)
 *  - callSid       the SDK's own leg (inbound direct ring: the child <Client>
 *                  leg; outbound and queue answers: the device's parent leg).
 *                  The server resolves the other leg from the Call row.
 *  - callkitUuid   the CallKit / SDK call UUID
 *
 * Native milestones (PushKit, CallKit actions, audio session, Twilio
 * delegate callbacks) are buffered by the patched SDK — see BikeOpsCallDiag
 * in patches/ — whether or not JS is running, and drained here. Timestamps
 * are epoch milliseconds from each side's wall clock, so JS and native events
 * interleave correctly in one trace.
 *
 * Delivery: a finished trace uploads as soon as its call ends (after a short
 * grace for late native events), in size-capped chunks. Anything not yet
 * delivered — and every unfinished trace, whenever the app leaves the
 * foreground — is kept in a file, so a trace survives no network, sign-out,
 * and the app being killed; sign-in and every return to the foreground retry.
 * Uploads are idempotent: the server upserts by (shop, traceId), and a trace
 * that gains late events is re-sent under the same id, replacing the shorter
 * copy rather than adding a second.
 *
 * Privacy: traces carry identifiers (our call id, CallSids, CallKit UUID),
 * timings, states and error text — never tokens, phone numbers, caller names
 * or audio. Event data is scrubbed on the way in (see scrubData) as a second
 * line behind simply not recording such fields.
 *
 * Diagnostics must never affect a call: every entry point here swallows its
 * own failures.
 */

export type CallDirection = "inbound" | "outbound" | "unknown";

export type CallIds = {
  callId?: string | null;
  callSid?: string | null;
  callkitUuid?: string | null;
};

type TraceEvent = {
  name: string;
  t: number;
  source: "js" | "native";
  appState?: string | null;
  mono?: number;
  data?: Record<string, unknown>;
};

type AudioTracking = {
  requestedAt: number | null;
  sessionActivatedAt: number | null;
  deviceEnabled: boolean;
  /** When the native layer last reported the device's state. */
  deviceReportedAt: number | null;
  connectedAt: number | null;
  samples: MediaSample[];
  /** When getStats() began failing, while every read since has failed. */
  statsUnavailableSince: number | null;
  health: AudioHealth;
  reason: AudioHealthReason;
  inbound: DirectionHealth;
  outbound: DirectionHealth;
  /** The worst health seen once audio was requested, and why. */
  worstHealth: AudioHealth | null;
  worstReason: AudioHealthReason | null;
};

type Trace = {
  traceId: string;
  kind: "call" | "device";
  direction: CallDirection;
  callId: string | null;
  callSid: string | null;
  callkitUuid: string | null;
  startedAt: number;
  updatedAt: number;
  endedAt: number | null;
  endReason: string | null;
  events: TraceEvent[];
  audio: AudioTracking;
  /** Set once the trace has been handed to the upload queue. */
  finished: boolean;
  /** Bumped on every change, so an upload only clears what it actually sent. */
  version: number;
};

type NativeDiagnostic = {
  event: string;
  t: number;
  mono?: number;
  appState?: string | null;
  data?: Record<string, unknown>;
};

const MAX_EVENTS_PER_TRACE = 600;
/**
 * Undelivered traces kept, across restarts. When over, the least useful go
 * first (see uploadPriority) — a failed call's trace is the last to be dropped.
 */
const MAX_PENDING_UPLOADS = 60;
const MAX_SAMPLES_KEPT = 60;
/**
 * Per request. Vercel rejects bodies over ~4.5 MB; a chunk stays far below,
 * so one heavy trace can't hold the others back.
 */
const MAX_UPLOAD_CHUNK_BYTES = 900_000;
const MAX_TRACES_PER_CHUNK = 10;
/** How long a finished trace still absorbs late events for its call. */
const LATE_EVENT_WINDOW_MS = 15 * 60 * 1000;
const STORE_PATH = documentDirectory ? `${documentDirectory}call-traces-v1.json` : null;
/** Time after a call ends for its last native events and stats to arrive. */
const FINISH_GRACE_MS = 3_000;
/** A trace nobody finished — the app was suspended mid-call, say. */
const STALE_TRACE_MS = 2 * 60 * 60 * 1000;

/**
 * Native events about the shared audio session or the provider, with no call
 * identifiers of their own. Attributed by the audio generation's CallKit UUID
 * when the native layer tags one, else by time only when unambiguous
 * (call-attribution.ts); otherwise they go to the device trace.
 */
const SESSION_WIDE_EVENTS = new Set([
  "audio_session_activated",
  "audio_device_enabled",
  "audio_session_deactivated",
  "audio_session_interruption",
  "audio_route_changed",
  "callkit_provider_created",
  "callkit_provider_reset",
  "voip_push_completion_called",
]);

/** Native events that end a call's trace. */
const NATIVE_TERMINAL_EVENTS = new Set([
  "call_disconnected",
  "call_connect_failed",
  "invite_cancelled",
  "invite_accept_failed",
]);

/** Calls in progress. */
const traces = new Map<string, Trace>();
/** Finished traces still accepting late events, by traceId. */
const recentlyFinished = new Map<string, { trace: Trace; finishedAt: number }>();
/** Undelivered traces by traceId, with the version last queued. */
const pendingUploads = new Map<string, Trace>();
let deviceTrace: Trace | null = null;
let uploading = false;
let flushRequested = false;
let restored = false;
let sequence = 0;

function newTraceId(): string {
  sequence += 1;
  return `${Date.now().toString(36)}-${sequence.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function newAudioTracking(): AudioTracking {
  return {
    requestedAt: null,
    sessionActivatedAt: null,
    deviceEnabled: false,
    deviceReportedAt: null,
    connectedAt: null,
    samples: [],
    statsUnavailableSince: null,
    health: "inactive",
    reason: "no_call_audio_requested",
    inbound: "unknown",
    outbound: "unknown",
    worstHealth: null,
    worstReason: null,
  };
}

function newTrace(kind: Trace["kind"], direction: CallDirection, at: number): Trace {
  return {
    traceId: newTraceId(),
    kind,
    direction,
    callId: null,
    callSid: null,
    callkitUuid: null,
    startedAt: at,
    updatedAt: at,
    endedAt: null,
    endReason: null,
    events: [],
    audio: newAudioTracking(),
    finished: false,
    version: 0,
  };
}

function matches(trace: Trace, ids: CallIds): boolean {
  return Boolean(
    (ids.callkitUuid && trace.callkitUuid === ids.callkitUuid) ||
    (ids.callSid && trace.callSid === ids.callSid) ||
    (ids.callId && trace.callId === ids.callId)
  );
}

function hasAnyId(ids: CallIds): boolean {
  return Boolean(ids.callkitUuid || ids.callSid || ids.callId);
}

function mergeIds(trace: Trace, ids: CallIds): void {
  if (ids.callkitUuid && !trace.callkitUuid) trace.callkitUuid = ids.callkitUuid;
  if (ids.callSid && !trace.callSid) trace.callSid = ids.callSid;
  if (ids.callId && !trace.callId) trace.callId = ids.callId;
}

function findTrace(ids: CallIds): Trace | null {
  if (!hasAnyId(ids)) return null;
  for (const trace of traces.values()) {
    if (!trace.finished && matches(trace, ids)) return trace;
  }
  return findFinishedTrace(ids);
}

/** A trace already finished for these ids, still inside the late-event window. */
function findFinishedTrace(ids: CallIds): Trace | null {
  const now = Date.now();
  for (const [traceId, entry] of recentlyFinished) {
    if (now - entry.finishedAt > LATE_EVENT_WINDOW_MS) {
      recentlyFinished.delete(traceId);
      continue;
    }
    // By leg identifiers only. Our call id is shared by every attempt at the
    // same call (a retried queue answer), so it can't say which one a late
    // event belongs to.
    const trace = entry.trace;
    if (
      (ids.callkitUuid && trace.callkitUuid === ids.callkitUuid) ||
      (ids.callSid && trace.callSid === ids.callSid)
    ) {
      return trace;
    }
  }
  return null;
}

/**
 * Call traces a session-wide native event could belong to: those still open,
 * and those finished inside the late-event window (whose re-upload then
 * carries the late events; see pushEvent).
 */
function sessionCandidates(): AttributionCandidate[] {
  const now = Date.now();
  const out: AttributionCandidate[] = [];
  const add = (trace: Trace) => {
    if (trace.kind !== "call") return;
    out.push({
      traceId: trace.traceId,
      callkitUuid: trace.callkitUuid,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt,
    });
  };
  for (const trace of traces.values()) if (!trace.finished) add(trace);
  for (const entry of recentlyFinished.values()) {
    if (now - entry.finishedAt <= LATE_EVENT_WINDOW_MS) add(entry.trace);
  }
  return out;
}

function traceById(traceId: string): Trace | null {
  return traces.get(traceId) ?? recentlyFinished.get(traceId)?.trace ?? null;
}

/** The call a JS event with no identifiers belongs to: the most recently active one. */
function liveTrace(): Trace | null {
  let latest: Trace | null = null;
  for (const trace of traces.values()) {
    if (trace.finished || trace.endedAt !== null) continue;
    if (!latest || trace.updatedAt > latest.updatedAt) latest = trace;
  }
  return latest;
}

function traceFor(ids: CallIds, direction: CallDirection, at: number): Trace {
  const existing = findTrace(ids);
  if (existing) {
    mergeIds(existing, ids);
    if (existing.direction === "unknown" && direction !== "unknown") {
      existing.direction = direction;
    }
    return existing;
  }
  const created = newTrace("call", direction, at);
  mergeIds(created, ids);
  traces.set(created.traceId, created);
  return created;
}

function deviceBucket(at: number): Trace {
  if (!deviceTrace) deviceTrace = newTrace("device", "unknown", at);
  return deviceTrace;
}

function pushEvent(trace: Trace, event: TraceEvent): void {
  if (event.data) event.data = scrubData(event.data);
  trace.events.push(event);
  if (trace.events.length > MAX_EVENTS_PER_TRACE) {
    trace.events.splice(0, trace.events.length - MAX_EVENTS_PER_TRACE);
  }
  trace.updatedAt = Math.max(trace.updatedAt, event.t);
  trace.version += 1;
  if (trace.finished && trace.kind === "call") {
    // A late event for a call already handed over: send the fuller copy
    // again under the same id, which replaces the earlier one server-side.
    pendingUploads.set(trace.traceId, trace);
    scheduleLateFlush();
  }
}

let lateFlushTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleLateFlush(): void {
  if (lateFlushTimer) return;
  lateFlushTimer = setTimeout(() => {
    lateFlushTimer = null;
    void flushCallDiagnostics();
  }, FINISH_GRACE_MS);
}

/** Keys never kept in event data, whatever recorded them. */
const SENSITIVE_KEYS = new Set([
  "token",
  "accesstoken",
  "authorization",
  "password",
  "secret",
  "cookie",
  "from",
  "to",
  "phone",
  "phonenumber",
  "number",
  "handle",
  "displayname",
  "customername",
  "callername",
  "name",
  "email",
]);
/**
 * Free-text fields, where a phone number can turn up inside a message. Only
 * these are pattern-masked: identifiers (uuid, callSid, callId) contain long
 * digit runs of their own and must stay intact to be useful.
 */
const FREE_TEXT_KEYS = new Set(["message", "error", "detail", "description"]);
const PHONE_LIKE = /\+?\d[\d\s().-]{7,}\d/g;
const JWT_LIKE = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;

/**
 * Drops sensitive keys, masks token-shaped text anywhere and phone-number-
 * shaped text in free-text fields (error messages can quote either).
 * Exported for tests.
 */
export function scrubData(data: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_KEYS.has(lower)) continue;
    out[key] = scrubValue(value, depth, FREE_TEXT_KEYS.has(lower));
  }
  return out;
}

function scrubValue(value: unknown, depth: number, freeText: boolean): unknown {
  if (typeof value === "string") {
    const masked = value.replace(JWT_LIKE, "[token]");
    return freeText ? masked.replace(PHONE_LIKE, "[number]") : masked;
  }
  if (depth >= 3 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1, freeText));
  return scrubData(value as Record<string, unknown>, depth + 1);
}

/** Folds an event into the trace's audio picture and records any change in health. */
function updateAudio(trace: Trace, name: string, at: number, data?: Record<string, unknown>): void {
  const audio = trace.audio;
  switch (name) {
    case "callkit_answer_fulfilled":
    case "callkit_start_fulfilled":
      audio.requestedAt = audio.requestedAt ?? at;
      break;
    case "audio_session_activated":
      audio.sessionActivatedAt = at;
      break;
    case "audio_device_enabled":
      audio.deviceEnabled = data?.enabled === true;
      audio.deviceReportedAt = at;
      break;
    case "audio_session_deactivated":
      audio.sessionActivatedAt = null;
      audio.deviceEnabled = false;
      break;
    case "call_connected":
    case "sdk_connected":
      audio.connectedAt = audio.connectedAt ?? at;
      // Android reports no session events: the request is the connect.
      if (Platform.OS !== "ios") audio.requestedAt = audio.requestedAt ?? at;
      break;
    default:
      break;
  }
  evaluateAudioHealth(trace, at);
}

function evaluateAudioHealth(trace: Trace, at: number): void {
  // Health describes the call while it lasts. Once it has ended, the session
  // deactivating is the normal teardown, not a failure, and must not become
  // the call's verdict or its worst health.
  if (trace.endedAt !== null && at >= trace.endedAt) return;
  const audio = trace.audio;
  const next = classifyAudioHealth({
    now: at,
    audioRequestedAt: audio.requestedAt,
    audioSessionActivatedAt: audio.sessionActivatedAt,
    audioDeviceEnabled: audio.deviceEnabled,
    audioDeviceReportedAt: audio.deviceReportedAt ?? null,
    sessionTracked: Platform.OS === "ios",
    connectedAt: audio.connectedAt,
    samples: audio.samples,
    statsUnavailableSince: audio.statsUnavailableSince,
  });
  if (
    next.health === audio.health &&
    next.reason === audio.reason &&
    next.inbound === audio.inbound &&
    next.outbound === audio.outbound
  ) {
    return;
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
  pushEvent(trace, {
    name: "audio_health_changed",
    t: at,
    source: "js",
    data: {
      previous,
      health: next.health,
      reason: next.reason,
      inbound: next.inbound,
      outbound: next.outbound,
    },
  });
}

/**
 * Records a JS-side milestone. Creates the call's trace on first sight; later
 * events find it by whichever identifier they carry and add the rest.
 */
export function recordCallEvent(
  name: string,
  ids: CallIds,
  options: { direction?: CallDirection; data?: Record<string, unknown> } = {}
): void {
  try {
    const at = Date.now();
    const trace = hasAnyId(ids)
      ? traceFor(ids, options.direction ?? "unknown", at)
      : (liveTrace() ?? deviceBucket(at));
    if (options.direction && trace.direction === "unknown") trace.direction = options.direction;
    pushEvent(trace, {
      name,
      t: at,
      source: "js",
      appState: AppState.currentState ?? null,
      data: options.data,
    });
    updateAudio(trace, name, at, options.data);
  } catch {
    // Diagnostics never get in a call's way.
  }
}

/**
 * Starts a trace before any identifier exists — an outbound dial, before the
 * SDK has handed back a Call. Returns the trace id to attach identifiers to.
 */
export function beginCallTrace(direction: CallDirection, data?: Record<string, unknown>): string {
  const at = Date.now();
  const trace = newTrace("call", direction, at);
  traces.set(trace.traceId, trace);
  pushEvent(trace, { name: "trace_started", t: at, source: "js", data });
  return trace.traceId;
}

/** Adds identifiers to a trace started with beginCallTrace. */
export function attachCallIds(traceId: string, ids: CallIds): void {
  const trace = traces.get(traceId);
  if (!trace) return;
  // Another trace may already have been opened for these ids by a native
  // event that arrived first; fold it in rather than keep two.
  const duplicate = findTrace(ids);
  if (duplicate && duplicate !== trace && !duplicate.finished) {
    duplicate.events.forEach((event) => trace.events.push(event));
    trace.events.sort((a, b) => a.t - b.t);
    traces.delete(duplicate.traceId);
  }
  mergeIds(trace, ids);
}

/** Records a media statistics sample for a connected call. */
export function recordMediaSample(ids: CallIds, sample: MediaSample): void {
  try {
    const trace = findTrace(ids);
    if (!trace) return;
    trace.audio.statsUnavailableSince = null;
    const samples = trace.audio.samples;
    samples.push(sample);
    if (samples.length > MAX_SAMPLES_KEPT) samples.splice(0, samples.length - MAX_SAMPLES_KEPT);
    pushEvent(trace, {
      name: "media_sample",
      t: sample.t,
      source: "js",
      // Totals across streams; null means the report had no counters for
      // that direction (no evidence), as opposed to a real reading of 0.
      data: {
        rx: totalPackets(sample.received),
        tx: totalPackets(sample.sent),
        rxStreams: sample.received ? Object.keys(sample.received).length : 0,
        txStreams: sample.sent ? Object.keys(sample.sent).length : 0,
      },
    });
    evaluateAudioHealth(trace, sample.t);
  } catch {
    // As above.
  }
}

/**
 * Records a statistics read that failed. Kept apart from media samples: a
 * run of these makes the verdict "unknown", never "no audio".
 */
export function recordStatsUnavailable(ids: CallIds, message: string): void {
  try {
    const trace = findTrace(ids);
    if (!trace) return;
    const at = Date.now();
    trace.audio.statsUnavailableSince = trace.audio.statsUnavailableSince ?? at;
    pushEvent(trace, { name: "media_stats_unavailable", t: at, source: "js", data: { message } });
    evaluateAudioHealth(trace, at);
  } catch {
    // As above.
  }
}

/**
 * Re-evaluates a call's audio health against the clock. Health otherwise only
 * moves when an event arrives, and "the session never activated" is precisely
 * the case where none does.
 */
export function refreshAudioHealth(ids: CallIds): void {
  try {
    const trace = findTrace(ids);
    if (trace) evaluateAudioHealth(trace, Date.now());
  } catch {
    // As above.
  }
}

/** The current audio health of a call, for logging alongside JS decisions. */
export function audioHealthFor(ids: CallIds): {
  health: AudioHealth;
  reason: AudioHealthReason;
  inbound: DirectionHealth;
  outbound: DirectionHealth;
} | null {
  const trace = findTrace(ids);
  if (!trace) return null;
  const { health, reason, inbound, outbound } = trace.audio;
  return { health, reason, inbound, outbound };
}

function readNativeIds(data: Record<string, unknown> | undefined): CallIds {
  const pick = (key: string) => (typeof data?.[key] === "string" ? (data[key] as string) : null);
  return { callkitUuid: pick("uuid"), callSid: pick("callSid"), callId: pick("callId") };
}

/**
 * Pulls everything the native layer recorded since the last drain into the
 * traces. iOS only; elsewhere, and on a build without the patch, a no-op.
 */
export async function drainNativeDiagnostics(): Promise<void> {
  const drain = (
    NativeModules.TwilioVoiceReactNative as
      { bikeops_drainDiagnostics?: () => Promise<NativeDiagnostic[]> } | undefined
  )?.bikeops_drainDiagnostics;
  if (Platform.OS !== "ios" || typeof drain !== "function") return;
  try {
    const entries = await drain();
    for (const entry of entries ?? []) {
      if (!entry || typeof entry.event !== "string") continue;
      const at = typeof entry.t === "number" ? entry.t : Date.now();
      const ids = readNativeIds(entry.data);
      let trace: Trace;
      if (hasAnyId(ids)) {
        trace = traceFor(ids, entry.event.startsWith("callkit_start") ? "outbound" : "unknown", at);
        if (entry.event === "invite_received" || entry.event === "voip_push_received") {
          if (trace.direction === "unknown") trace.direction = "inbound";
        }
      } else if (SESSION_WIDE_EVENTS.has(entry.event)) {
        const owner = attributeSessionEvent(
          { t: at, audioCallUuid: audioCallUuidOf(entry.data) },
          sessionCandidates()
        );
        const found = owner ? traceById(owner.traceId) : null;
        trace = found ?? deviceBucket(at);
        if (found && owner) entry.data = { ...entry.data, attributedBy: owner.by };
      } else {
        trace = deviceBucket(at);
      }
      pushEvent(trace, {
        name: entry.event,
        t: at,
        mono: entry.mono,
        source: "native",
        appState: entry.appState ?? null,
        data: entry.data,
      });
      updateAudio(trace, entry.event, at, entry.data);
      if (NATIVE_TERMINAL_EVENTS.has(entry.event) && trace.kind === "call") {
        markEnded(trace, entry.event, at);
      }
    }
  } catch {
    // An old build without the drain method, or a bridge hiccup.
  }
}

function markEnded(trace: Trace, reason: string, at: number): void {
  if (trace.endedAt !== null) return;
  trace.endedAt = at;
  trace.endReason = reason;
  setTimeout(() => {
    void finalize(trace);
  }, FINISH_GRACE_MS);
}

/** Marks a call over from the JS side. Upload follows after a short grace. */
export function finishCallTrace(ids: CallIds, reason: string): void {
  try {
    const trace = findTrace(ids);
    if (!trace) return;
    pushEvent(trace, { name: "trace_finished", t: Date.now(), source: "js", data: { reason } });
    markEnded(trace, reason, Date.now());
  } catch {
    // As above.
  }
}

async function finalize(trace: Trace): Promise<void> {
  if (trace.finished) return;
  await drainNativeDiagnostics();
  trace.finished = true;
  traces.delete(trace.traceId);
  recentlyFinished.set(trace.traceId, { trace, finishedAt: Date.now() });
  pendingUploads.set(trace.traceId, trace);
  // Straight away while the app is still running — usually seconds after the
  // call. The file is written first so a kill mid-upload loses nothing.
  await persist();
  await flushCallDiagnostics();
}

function serialize(trace: Trace) {
  return {
    traceId: trace.traceId,
    kind: trace.kind,
    direction: trace.direction,
    platform: Platform.OS,
    osVersion: String(Platform.Version ?? ""),
    appVersion: Constants.expoConfig?.version ?? null,
    callId: trace.callId,
    callSid: trace.callSid,
    callkitUuid: trace.callkitUuid,
    startedAt: new Date(trace.startedAt).toISOString(),
    endedAt: trace.endedAt ? new Date(trace.endedAt).toISOString() : null,
    endReason: trace.endReason,
    finalAudioHealth: trace.audio.health,
    finalAudioReason: trace.audio.reason,
    worstAudioHealth: trace.audio.worstHealth,
    worstAudioReason: trace.audio.worstReason,
    inboundMedia: trace.audio.inbound,
    outboundMedia: trace.audio.outbound,
    events: trace.events,
  };
}

/** Clean, ended calls first; failures and unknowns last. */
function uploadPriority(trace: Trace): number {
  if (trace.kind === "device") return 0;
  const worst = trace.audio.worstHealth;
  const cleanEnd = trace.endReason === "disconnected" || trace.endReason === "call_disconnected";
  if (cleanEnd && (worst === "verified" || worst === "ready")) return 1;
  return 2;
}

/** Keeps the pending set within its cap, dropping the least useful oldest first. */
function trimPending(): void {
  const overflow = pendingUploads.size - MAX_PENDING_UPLOADS;
  if (overflow <= 0) return;
  const victims = [...pendingUploads.values()]
    .sort((a, b) => uploadPriority(a) - uploadPriority(b) || a.updatedAt - b.updatedAt)
    .slice(0, overflow);
  for (const trace of victims) pendingUploads.delete(trace.traceId);
}

/** Splits serialized traces into request bodies under the size cap. */
function chunk(traces: Trace[]): Trace[][] {
  const chunks: Trace[][] = [];
  let current: Trace[] = [];
  let bytes = 0;
  for (const trace of traces) {
    const size = JSON.stringify(serialize(trace)).length;
    if (
      current.length > 0 &&
      (bytes + size > MAX_UPLOAD_CHUNK_BYTES || current.length >= MAX_TRACES_PER_CHUNK)
    ) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(trace);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

type StoredState = { version: 1; pending: Trace[]; unfinished: Trace[] };

/**
 * Writes undelivered traces, and the calls still in progress, to disk. The
 * in-progress ones matter when the app is killed mid-call: they come back on
 * the next launch, marked as cut off, and upload then.
 */
async function persist(): Promise<void> {
  if (!STORE_PATH) return;
  try {
    trimPending();
    const stored: StoredState = {
      version: 1,
      pending: [...pendingUploads.values()],
      unfinished: [...traces.values()],
    };
    await writeAsStringAsync(STORE_PATH, JSON.stringify(stored));
  } catch {
    // A full disk costs diagnostics, nothing else.
  }
}

/** Loads what a previous run left undelivered. Once per process. */
async function restore(): Promise<void> {
  if (restored || !STORE_PATH) return;
  restored = true;
  try {
    const raw = await readAsStringAsync(STORE_PATH);
    const stored = JSON.parse(raw) as Partial<StoredState>;
    if (stored.version !== 1) return;
    for (const trace of stored.pending ?? []) {
      if (!trace?.traceId || traces.has(trace.traceId)) continue;
      trace.finished = true;
      if (!pendingUploads.has(trace.traceId)) pendingUploads.set(trace.traceId, trace);
    }
    for (const trace of stored.unfinished ?? []) {
      // Still live in memory means the app was never killed; keep that copy.
      if (!trace?.traceId || traces.has(trace.traceId) || pendingUploads.has(trace.traceId))
        continue;
      trace.finished = true;
      trace.endReason = trace.endReason ?? "app_restarted_before_trace_finished";
      pendingUploads.set(trace.traceId, trace);
    }
    trimPending();
  } catch {
    // No file yet, or an unreadable one: start clean.
  }
}

/**
 * Saves in-progress traces when the app leaves the foreground — the moment
 * before iOS may suspend or kill it. CallContext calls this on background.
 */
export async function persistCallDiagnostics(): Promise<void> {
  await drainNativeDiagnostics();
  await persist();
}

/**
 * Uploads finished traces, and the device bucket if it has anything in it.
 * Runs when a call's trace finishes, on sign-in, and whenever the app comes
 * to the foreground, so a trace that failed to upload (no network, signed
 * out) is retried. A request made while an upload is running is not dropped:
 * the running one goes round again when it finishes.
 */
export async function flushCallDiagnostics(): Promise<void> {
  if (uploading) {
    flushRequested = true;
    return;
  }
  uploading = true;
  try {
    await restore();
    do {
      flushRequested = false;
      await flushOnce();
    } while (flushRequested);
  } catch {
    // As above.
  } finally {
    uploading = false;
  }
}

async function flushOnce(): Promise<void> {
  await drainNativeDiagnostics();

  // A trace that has gone quiet for hours was never finished: the app was
  // suspended mid-call or the call outlived JS. Send what there is.
  const now = Date.now();
  for (const trace of [...traces.values()]) {
    if (now - trace.updatedAt > STALE_TRACE_MS) {
      trace.endReason = trace.endReason ?? "stale";
      trace.finished = true;
      traces.delete(trace.traceId);
      pendingUploads.set(trace.traceId, trace);
    }
  }
  if (deviceTrace && deviceTrace.events.length > 0) {
    deviceTrace.finished = true;
    pendingUploads.set(deviceTrace.traceId, deviceTrace);
    deviceTrace = null;
  }
  trimPending();
  if (pendingUploads.size === 0) {
    await persist();
    return;
  }

  // Failures first, so they are the ones that get through on a bad network.
  const ordered = [...pendingUploads.values()].sort(
    (a, b) => uploadPriority(b) - uploadPriority(a) || a.updatedAt - b.updatedAt
  );
  for (const batch of chunk(ordered)) {
    const sentVersions = batch.map((trace) => trace.version);
    try {
      await api.post("/api/calls/diagnostics", { traces: batch.map(serialize) }, { role: "staff" });
    } catch {
      // Keep everything for the next flush; no point trying further chunks.
      break;
    }
    batch.forEach((trace, index) => {
      // Only clear what was sent: a trace that gained events mid-request
      // stays queued and goes again with them.
      if (trace.version === sentVersions[index]) pendingUploads.delete(trace.traceId);
    });
  }
  await persist();
}

/** Identifiers the SDK keeps on private fields; read defensively. */
export function sdkUuidOf(target: unknown): string | null {
  const uuid = (target as { _uuid?: unknown } | null)?._uuid;
  return typeof uuid === "string" ? uuid : null;
}
