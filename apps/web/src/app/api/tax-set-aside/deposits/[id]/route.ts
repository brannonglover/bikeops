import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireStaffShop } from "@/lib/api-auth";
import { loadTaxSetAside } from "@/lib/tax-set-aside-server";

export const dynamic = "force-dynamic";

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireStaffShop(request);
  if (!auth.ok) return auth.response;
  try {
    const { id } = await params;
    const deleted = await prisma.taxSetAsideDeposit.deleteMany({
      where: { id, shopId: auth.shopId },
    });
    if (deleted.count === 0) {
      return NextResponse.json({ error: "Deposit not found" }, { status: 404 });
    }
    return NextResponse.json(await loadTaxSetAside(auth.shopId));
  } catch (error) {
    console.error("DELETE /api/tax-set-aside/deposits/[id] error:", error);
    return NextResponse.json({ error: "Failed to delete deposit" }, { status: 500 });
  }
}
