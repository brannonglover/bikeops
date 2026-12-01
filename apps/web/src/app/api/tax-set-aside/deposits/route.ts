import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireStaffShop } from "@/lib/api-auth";
import { getTaxSetAsideSettings, loadTaxSetAside } from "@/lib/tax-set-aside-server";

export const dynamic = "force-dynamic";

const depositSchema = z.object({
  amount: z.number().positive().max(10_000_000),
  depositedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().trim().max(200).optional().nullable(),
});

/** Records money moved into tax savings. */
export async function POST(request: NextRequest) {
  const auth = await requireStaffShop(request);
  if (!auth.ok) return auth.response;
  try {
    if (!(await getTaxSetAsideSettings(auth.shopId))) {
      return NextResponse.json({ error: "Not available for this shop" }, { status: 404 });
    }
    const { amount, depositedOn, note } = depositSchema.parse(await request.json());
    const date = new Date(`${depositedOn}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) {
      return NextResponse.json({ error: "Enter a valid date." }, { status: 400 });
    }
    await prisma.taxSetAsideDeposit.create({
      data: {
        shopId: auth.shopId,
        amount: Math.round(amount * 100) / 100,
        depositedOn: date,
        note: note || null,
      },
    });
    return NextResponse.json(await loadTaxSetAside(auth.shopId), { status: 201 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Enter an amount and a date." }, { status: 400 });
    }
    console.error("POST /api/tax-set-aside/deposits error:", error);
    return NextResponse.json({ error: "Failed to record deposit" }, { status: 500 });
  }
}
