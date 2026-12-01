import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireStaffShop } from "@/lib/api-auth";
import { loadTaxSetAside, updateTaxSetAsideRate } from "@/lib/tax-set-aside-server";

export const dynamic = "force-dynamic";

/** 404 when the set-aside is off for the shop, so the stats page shows nothing. */
export async function GET(request: NextRequest) {
  const auth = await requireStaffShop(request);
  if (!auth.ok) return auth.response;
  try {
    const data = await loadTaxSetAside(auth.shopId);
    if (!data) return NextResponse.json({ enabled: false }, { status: 404 });
    return NextResponse.json(data);
  } catch (error) {
    console.error("GET /api/tax-set-aside error:", error);
    return NextResponse.json({ error: "Failed to load tax set-aside" }, { status: 500 });
  }
}

const updateSchema = z.object({ ratePercent: z.number().min(0).max(60) });

export async function PUT(request: NextRequest) {
  const auth = await requireStaffShop(request);
  if (!auth.ok) return auth.response;
  try {
    const { ratePercent } = updateSchema.parse(await request.json());
    if (!(await updateTaxSetAsideRate(auth.shopId, ratePercent))) {
      return NextResponse.json({ error: "Not available for this shop" }, { status: 404 });
    }
    return NextResponse.json(await loadTaxSetAside(auth.shopId));
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Enter a rate between 0% and 60%." }, { status: 400 });
    }
    console.error("PUT /api/tax-set-aside error:", error);
    return NextResponse.json({ error: "Failed to save rate" }, { status: 500 });
  }
}
