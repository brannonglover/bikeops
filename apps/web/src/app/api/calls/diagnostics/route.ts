import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { requireStaffShop } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { scrubData } from "@/lib/call-trace-scrub";

export const dynamic = "force-dynamic";

/** Matches the mobile app's upload cap; anything past it is a bad client. */
const MAX_TRACES = 25;
/** Native buffer holds 400; JS adds its own. Generous, but bounded. */
const MAX_EVENTS = 1500;
/**
 * How long traces are kept. Long enough to investigate a bad call reported
 * weeks later; traces are debugging data, not call history (that is Call).
 */
const RETENTION_DAYS = 90;

const optionalString = (max: number) => z.string().max(max).nullish();

const eventSchema = z.object({
  name: z.string().min(1).max(80),
  t: z.number().finite(),
  source: z.enum(["js", "native"]),
  appState: z.string().max(20).nullish(),
  mono: z.number().finite().nullish(),
  data: z.record(z.string(), z.unknown()).nullish(),
});

const traceSchema = z.object({
  traceId: z.string().min(8).max(64),
  kind: z.enum(["call", "device"]),
  direction: z.enum(["inbound", "outbound"]).nullish(),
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

const bodySchema = z.object({
  traces: z.array(traceSchema).min(1).max(MAX_TRACES),
});

/**
 * Receives call traces from the mobile app (see apps/mobile/src/lib/call-diagnostics.ts).
 *
 * Each trace is one device's ordered account of one call, JS and native
 * events together. Stored per shop and keyed by the device's traceId, so a
 * batch the app re-sends (after a failed upload, or with late events added)
 * replaces rather than duplicates.
 *
 * Authorization: staff of the request's shop only (requireStaffShop). A
 * trace is linked to a Call only when that call belongs to the same shop —
 * by our id, or by a CallSid of the call or of one of its staff legs — and an
 * unverified callId from the device is dropped rather than stored. A trace
 * stays with the staff user who first sent it; another user's upload under
 * the same traceId is ignored.
 *
 * Event data is scrubbed again here (sensitive keys, token- and
 * number-shaped text) behind the app's own scrubbing.
 *
 * Also logged as one structured line per trace, so the timeline can be read
 * next to the webhook logs without querying the database.
 *
 * Retention: each upload deletes this shop's traces older than
 * RETENTION_DAYS, so storage is bounded without a separate job.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireStaffShop(request);
    if (!auth.ok) return auth.response;

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid diagnostics payload" },
        { status: 400 },
      );
    }
    const { traces } = parsed.data;

    // One lookup for every call the batch mentions, by our id or by a CallSid
    // of the call or of a staff leg — always within this shop.
    const callIds = unique(traces.map((t) => t.callId));
    const callSids = unique(traces.map((t) => t.callSid));
    const calls =
      callIds.length || callSids.length
        ? await prisma.call.findMany({
            where: {
              shopId: auth.shopId,
              OR: [
                ...(callIds.length ? [{ id: { in: callIds } }] : []),
                ...(callSids.length
                  ? [
                      { twilioParentCallSid: { in: callSids } },
                      { twilioChildCallSid: { in: callSids } },
                      { legs: { some: { callSid: { in: callSids } } } },
                    ]
                  : []),
              ],
            },
            select: {
              id: true,
              twilioParentCallSid: true,
              twilioChildCallSid: true,
              legs: {
                where: { callSid: { not: null } },
                select: { callSid: true },
              },
            },
          })
        : [];

    const existing = await prisma.callTrace.findMany({
      where: {
        shopId: auth.shopId,
        traceId: { in: traces.map((t) => t.traceId) },
      },
      select: { traceId: true, userId: true },
    });
    const ownerOf = new Map(existing.map((row) => [row.traceId, row.userId]));

    let stored = 0;
    for (const trace of traces) {
      const owner = ownerOf.get(trace.traceId);
      if (owner !== undefined && owner !== auth.userId) {
        console.warn(
          JSON.stringify({
            tag: "[voice] device_trace_owner_mismatch",
            shopId: auth.shopId,
            traceId: trace.traceId,
          }),
        );
        continue;
      }

      const call =
        calls.find((c) => c.id === trace.callId) ??
        calls.find(
          (c) =>
            trace.callSid != null &&
            (c.twilioParentCallSid === trace.callSid ||
              c.twilioChildCallSid === trace.callSid ||
              c.legs.some((leg) => leg.callSid === trace.callSid)),
        );

      const events = trace.events.map((event) =>
        event.data ? { ...event, data: scrubData(event.data) } : event,
      );

      const fields = {
        userId: auth.userId,
        kind: trace.kind,
        direction: trace.direction ?? null,
        platform: trace.platform,
        osVersion: trace.osVersion ?? null,
        appVersion: trace.appVersion ?? null,
        // Only a call verified to be this shop's; the device's claim alone
        // is not stored.
        callId: call?.id ?? null,
        callSid: trace.callSid ?? null,
        twilioParentCallSid: call?.twilioParentCallSid ?? null,
        twilioChildCallSid: call?.twilioChildCallSid ?? null,
        callkitUuid: trace.callkitUuid ?? null,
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
        events: events as Prisma.InputJsonValue,
      };

      await prisma.callTrace.upsert({
        where: {
          shopId_traceId: { shopId: auth.shopId, traceId: trace.traceId },
        },
        create: { shopId: auth.shopId, traceId: trace.traceId, ...fields },
        update: fields,
      });
      stored += 1;

      console.info(
        JSON.stringify({
          tag: "[voice] device_trace",
          shopId: auth.shopId,
          userId: auth.userId,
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
    await prisma.callTrace
      .deleteMany({
        where: {
          shopId: auth.shopId,
          startedAt: { lt: new Date(Date.now() - RETENTION_DAYS * 86_400_000) },
        },
      })
      .catch((error) => console.error("[voice] call trace prune failed:", error));

    return NextResponse.json({ ok: true, stored });
  } catch (error) {
    console.error("[voice] diagnostics upload failed:", error);
    return NextResponse.json(
      { error: "Failed to store diagnostics" },
      { status: 500 },
    );
  }
}

function unique(values: (string | null | undefined)[]): string[] {
  return [
    ...new Set(
      values.filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
  ];
}

/**
 * The first occurrence of each event, as milliseconds from the trace's start:
 * the call's timeline in one line (answer → fulfilled → audio active → connected).
 */
function milestones(
  events: { name: string; t: number }[],
  start: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const event of events) {
    if (!(event.name in out) && Object.keys(out).length < 40) {
      out[event.name] = Math.round(event.t - start);
    }
  }
  return out;
}
