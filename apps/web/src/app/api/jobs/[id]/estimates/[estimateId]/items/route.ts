import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireStaffShop } from "@/lib/api-auth";
import { estimateItemsSchema } from "@/lib/estimate-item-schema";
import {
  EstimateError,
  addEstimateItems,
  deliverEstimate,
  publishEstimateJobEvent,
  serializeEstimate,
} from "@/lib/job-estimates";

const addSchema = z.object({
  message: z.string().max(2000).nullable().optional(),
  items: estimateItemsSchema,
});

/** Staff: add items to an estimate the customer hasn't answered, and send them the update. */
export async function POST(
  request: NextRequest,
  { params }: { params: { id: string; estimateId: string } }
) {
  const auth = await requireStaffShop(request);
  if (!auth.ok) return auth.response;

  try {
    const data = addSchema.parse(await request.json());
    const { estimate } = await addEstimateItems({
      shopId: auth.shopId,
      jobId: params.id,
      estimateId: params.estimateId,
      message: data.message,
      items: data.items,
    });
    await publishEstimateJobEvent(auth.shopId, params.id, false);

    // Awaited so staff see which channels actually reached the customer.
    const delivery = await deliverEstimate(estimate, data.items.length).catch((e) => {
      console.error("[estimate] delivery failed:", e);
      return null;
    });
    const fresh = await prisma.jobEstimate.findUniqueOrThrow({
      where: { id: estimate.id },
      include: { items: { orderBy: { sortOrder: "asc" } } },
    });
    return NextResponse.json({ estimate: serializeEstimate(fresh), delivery });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Invalid estimate items", details: error.flatten() }, { status: 400 });
    }
    if (error instanceof EstimateError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error("POST /api/jobs/[id]/estimates/[estimateId]/items error:", error);
    return NextResponse.json({ error: "Failed to add to the estimate" }, { status: 500 });
  }
}
