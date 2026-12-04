import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { requireStaffShop } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { logRejectedUpload, storeTraceUpload, type TraceStore } from "@/lib/call-trace-upload";

export const dynamic = "force-dynamic";

/** The CallTrace table, scoped to one shop on every query. */
const prismaTraceStore: TraceStore = {
  async findCalls(shopId, callIds, callSids) {
    const calls = await prisma.call.findMany({
      where: {
        shopId,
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
        legs: { where: { callSid: { not: null } }, select: { callSid: true } },
      },
    });
    return calls.map((call) => ({
      id: call.id,
      twilioParentCallSid: call.twilioParentCallSid,
      twilioChildCallSid: call.twilioChildCallSid,
      legCallSids: call.legs.flatMap((leg) => (leg.callSid ? [leg.callSid] : [])),
    }));
  },
  findExisting(shopId, traceIds) {
    return prisma.callTrace.findMany({
      where: { shopId, traceId: { in: traceIds } },
      select: { traceId: true, userId: true, kind: true },
    });
  },
  async upsert(shopId, traceId, fields) {
    const data = { ...fields, events: fields.events as Prisma.InputJsonValue };
    await prisma.callTrace.upsert({
      where: { shopId_traceId: { shopId, traceId } },
      create: { shopId, traceId, ...data },
      update: data,
    });
  },
  async prune(shopId, before) {
    await prisma.callTrace.deleteMany({ where: { shopId, startedAt: { lt: before } } });
  },
};

/**
 * Receives call traces from the mobile app (see apps/mobile/src/lib/call-diagnostics.ts).
 *
 * Each trace is one device's ordered account of one call, JS and native
 * events together, or the device's own events that belong to no call. Stored
 * per shop and keyed by the device's traceId, so a batch the app re-sends
 * (after a failed upload, or with late events added) replaces rather than
 * duplicates. Validation, linking and ownership rules: src/lib/call-trace-upload.ts.
 *
 * Authorization: staff of the request's shop only (requireStaffShop).
 *
 * Logged as one structured line per stored trace, so the timeline can be
 * read next to the webhook logs, and one line per refused request
 * ("[voice] device_trace_rejected") with the reason and trace count.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireStaffShop(request);
    if (!auth.ok) {
      logRejectedUpload(console, {
        reason: "unauthorized",
        status: auth.response.status,
        traceCount: null,
      });
      return auth.response;
    }

    const raw = await request.json().catch(() => null);
    const result = await storeTraceUpload(
      { shopId: auth.shopId, userId: auth.userId, raw },
      prismaTraceStore,
    );
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    console.error("[voice] diagnostics upload failed:", error);
    return NextResponse.json({ error: "Failed to store diagnostics" }, { status: 500 });
  }
}
