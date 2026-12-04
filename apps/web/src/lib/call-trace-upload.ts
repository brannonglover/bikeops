import { z } from "zod";
import { scrubData } from "@/lib/call-trace-scrub";

/**
 * Validation and storage rules for call traces uploaded by the mobile app
 * (apps/mobile/src/lib/call-diagnostics.ts), kept apart from the route so they
 * can be tested without a database. The route supplies the signed-in staff
 * member and a TraceStore backed by Prisma.
 *
 * Batches are all-or-nothing: one invalid trace fails the whole request with
 * 400, and the app keeps every trace in it to retry later. The current app
 * deletes a trace once a request containing it returns 2xx, so this route
 * must never answer 2xx for a trace it did not keep, except in the two
 * conflict cases below, which retrying could never fix. Per-trace
 * acknowledgements are a planned follow-up (docs: calling-architecture-audit.md).
 */

/** Matches the mobile app's upload cap; anything past it is a bad client. */
export const MAX_TRACES = 25;
/** Native buffer holds 400; JS adds its own. Generous, but bounded. */
export const MAX_EVENTS = 1500;
/**
 * How long traces are kept. Long enough to investigate a bad call reported
 * weeks later; traces are debugging data, not call history (that is Call).
 */
export const RETENTION_DAYS = 90;

const optionalString = (max: number) => z.string().max(max).nullish();

const eventSchema = z.object({
  name: z.string().min(1).max(80),
  t: z.number().finite(),
  source: z.enum(["js", "native"]),
  appState: z.string().max(20).nullish(),
  mono: z.number().finite().nullish(),
  data: z.record(z.string(), z.unknown()).nullish(),
});

/**
 * The app sends "unknown" for its device trace (events that belong to no
 * call) and for a call whose direction was never learned. Stored as null.
 */
const directionSchema = z
  .enum(["inbound", "outbound", "unknown"])
  .nullish()
  .transform((value) => (value === "inbound" || value === "outbound" ? value : null));

const traceSchema = z.object({
  traceId: z.string().min(8).max(64),
  kind: z.enum(["call", "device"]),
  direction: directionSchema,
  platform: z.string().min(1).max(20),
  osVersion: optionalString(40),
  appVersion: optionalString(40),
  callId: optionalString(64),
  callSid: optionalString(64),
  callkitUuid: optionalString(64),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullish(),
  endReason: optionalString(64),
  finalAudioHealth: optionalString(32),
  finalAudioReason: optionalString(64),
  worstAudioHealth: optionalString(32),
  worstAudioReason: optionalString(64),
  inboundMedia: optionalString(16),
  outboundMedia: optionalString(16),
  events: z.array(eventSchema).max(MAX_EVENTS),
});

export const bodySchema = z.object({
  traces: z.array(traceSchema).min(1).max(MAX_TRACES),
});

export type UploadedTrace = z.infer<typeof traceSchema>;

/** A call of the uploader's shop that a trace may be linked to. */
export type CallMatch = {
  id: string;
  twilioParentCallSid: string | null;
  twilioChildCallSid: string | null;
  legCallSids: string[];
};

export type StoredTraceFields = {
  userId: string;
  kind: "call" | "device";
  direction: "inbound" | "outbound" | null;
  platform: string;
  osVersion: string | null;
  appVersion: string | null;
  callId: string | null;
  callSid: string | null;
  twilioParentCallSid: string | null;
  twilioChildCallSid: string | null;
  callkitUuid: string | null;
  startedAt: Date;
  endedAt: Date | null;
  endReason: string | null;
  finalAudioHealth: string | null;
  finalAudioReason: string | null;
  worstAudioHealth: string | null;
  worstAudioReason: string | null;
  inboundMedia: string | null;
  outboundMedia: string | null;
  eventCount: number;
  events: unknown[];
};

/** Database access, always scoped to one shop. */
export type TraceStore = {
  /** Calls of `shopId` with one of these ids, or a parent, child or leg CallSid among these. */
  findCalls(shopId: string, callIds: string[], callSids: string[]): Promise<CallMatch[]>;
  /** Traces of `shopId` already stored under these trace ids. */
  findExisting(
    shopId: string,
    traceIds: string[],
  ): Promise<{ traceId: string; userId: string; kind: string }[]>;
  /** Creates or replaces the trace stored under (shopId, traceId). */
  upsert(shopId: string, traceId: string, fields: StoredTraceFields): Promise<void>;
  /** Deletes traces of `shopId` that started before `before`. */
  prune(shopId: string, before: Date): Promise<void>;
};

export type Logger = Pick<Console, "info" | "warn" | "error">;

export type UploadResult = { status: number; body: Record<string, unknown> };

/** The number of traces a request claimed to carry, read without trusting it. */
export function claimedTraceCount(raw: unknown): number | null {
  const traces = (raw as { traces?: unknown } | null)?.traces;
  return Array.isArray(traces) ? traces.length : null;
}

/**
 * A logged reason a request was refused. Never includes field values, URLs,
 * tokens or phone numbers: only the shop, user, status, counts and the paths
 * and codes of the first few validation failures.
 */
export function logRejectedUpload(
  log: Logger,
  details: {
    reason: "unauthorized" | "invalid_json" | "invalid_payload";
    status: number;
    shopId?: string | null;
    userId?: string | null;
    traceCount: number | null;
    issues?: z.core.$ZodIssue[];
  },
): void {
  log.warn(
    JSON.stringify({
      tag: "[voice] device_trace_rejected",
      reason: details.reason,
      status: details.status,
      shopId: details.shopId ?? null,
      userId: details.userId ?? null,
      traceCount: details.traceCount,
      issues: details.issues?.slice(0, 5).map((issue) => ({
        path: issue.path.map(String).join("."),
        code: issue.code,
      })),
    }),
  );
}

/**
 * Validates and stores a batch for a signed-in staff member of `shopId`.
 *
 * Linking: a call trace is linked to a Call only when that call belongs to
 * the same shop — by our id, or by a CallSid of the call or one of its staff
 * legs. An unverified callId from the device is dropped rather than stored.
 * A device trace is never linked to a call.
 *
 * Ownership: a trace stays with the staff user who first sent it, and keeps
 * its kind: an upload under the same traceId from another user, or of the
 * other kind (a device trace over a call trace, or the reverse), is skipped
 * and logged. Neither can be fixed by retrying, so the request still succeeds.
 */
export async function storeTraceUpload(
  input: { shopId: string; userId: string; raw: unknown },
  store: TraceStore,
  log: Logger = console,
): Promise<UploadResult> {
  const { shopId, userId, raw } = input;
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    logRejectedUpload(log, {
      reason: raw === null ? "invalid_json" : "invalid_payload",
      status: 400,
      shopId,
      userId,
      traceCount: claimedTraceCount(raw),
      issues: parsed.error.issues,
    });
    return { status: 400, body: { error: "Invalid diagnostics payload" } };
  }
  const { traces } = parsed.data;

  const callTraces = traces.filter((t) => t.kind === "call");
  const callIds = unique(callTraces.map((t) => t.callId));
  const callSids = unique(callTraces.map((t) => t.callSid));
  const calls =
    callIds.length || callSids.length ? await store.findCalls(shopId, callIds, callSids) : [];

  const existing = await store.findExisting(
    shopId,
    traces.map((t) => t.traceId),
  );
  const existingById = new Map(existing.map((row) => [row.traceId, row]));

  let stored = 0;
  for (const trace of traces) {
    const prior = existingById.get(trace.traceId);
    if (prior && prior.userId !== userId) {
      log.warn(
        JSON.stringify({ tag: "[voice] device_trace_owner_mismatch", shopId, traceId: trace.traceId }),
      );
      continue;
    }
    if (prior && prior.kind !== trace.kind) {
      log.warn(
        JSON.stringify({
          tag: "[voice] device_trace_kind_mismatch",
          shopId,
          traceId: trace.traceId,
          storedKind: prior.kind,
          uploadedKind: trace.kind,
        }),
      );
      continue;
    }

    const call = trace.kind === "call" ? findCall(calls, trace) : undefined;
    const events = trace.events.map((event) =>
      event.data ? { ...event, data: scrubData(event.data) } : event,
    );

    const fields: StoredTraceFields = {
      userId,
      kind: trace.kind,
      direction: trace.direction ?? null,
      platform: trace.platform,
      osVersion: trace.osVersion ?? null,
      appVersion: trace.appVersion ?? null,
      // Only a call verified to be this shop's; the device's claim alone is not stored.
      callId: call?.id ?? null,
      callSid: trace.kind === "call" ? (trace.callSid ?? null) : null,
      twilioParentCallSid: call?.twilioParentCallSid ?? null,
      twilioChildCallSid: call?.twilioChildCallSid ?? null,
      callkitUuid: trace.kind === "call" ? (trace.callkitUuid ?? null) : null,
      startedAt: new Date(trace.startedAt),
      endedAt: trace.endedAt ? new Date(trace.endedAt) : null,
      endReason: trace.endReason ?? null,
      finalAudioHealth: trace.finalAudioHealth ?? null,
      finalAudioReason: trace.finalAudioReason ?? null,
      worstAudioHealth: trace.worstAudioHealth ?? null,
      worstAudioReason: trace.worstAudioReason ?? null,
      inboundMedia: trace.inboundMedia ?? null,
      outboundMedia: trace.outboundMedia ?? null,
      eventCount: events.length,
      events,
    };

    await store.upsert(shopId, trace.traceId, fields);
    stored += 1;

    log.info(
      JSON.stringify({
        tag: "[voice] device_trace",
        shopId,
        userId,
        traceId: trace.traceId,
        kind: trace.kind,
        direction: fields.direction,
        platform: fields.platform,
        appVersion: fields.appVersion,
        callId: fields.callId,
        callIdUnverified: trace.callId != null && fields.callId === null,
        callSid: fields.callSid,
        parentCallSid: fields.twilioParentCallSid,
        childCallSid: fields.twilioChildCallSid,
        callkitUuid: fields.callkitUuid,
        endReason: fields.endReason,
        audioHealth: fields.finalAudioHealth,
        worstAudioHealth: fields.worstAudioHealth,
        worstAudioReason: fields.worstAudioReason,
        inboundMedia: fields.inboundMedia,
        outboundMedia: fields.outboundMedia,
        milestones: milestones(events, Date.parse(trace.startedAt)),
      }),
    );
  }

  // Best effort: a failed prune must not fail an upload that was stored.
  await store
    .prune(shopId, new Date(Date.now() - RETENTION_DAYS * 86_400_000))
    .catch((error) => log.error("[voice] call trace prune failed:", error));

  return { status: 200, body: { ok: true, stored } };
}

function findCall(calls: CallMatch[], trace: UploadedTrace): CallMatch | undefined {
  return (
    calls.find((c) => c.id === trace.callId) ??
    calls.find(
      (c) =>
        trace.callSid != null &&
        (c.twilioParentCallSid === trace.callSid ||
          c.twilioChildCallSid === trace.callSid ||
          c.legCallSids.includes(trace.callSid)),
    )
  );
}

function unique(values: (string | null | undefined)[]): string[] {
  return [
    ...new Set(values.filter((v): v is string => typeof v === "string" && v.length > 0)),
  ];
}

/**
 * The first occurrence of each event, as milliseconds from the trace's start:
 * the call's timeline in one line (answer → fulfilled → audio active → connected).
 */
function milestones(events: { name: string; t: number }[], start: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const event of events) {
    if (!(event.name in out) && Object.keys(out).length < 40) {
      out[event.name] = Math.round(event.t - start);
    }
  }
  return out;
}
