import { NextRequest, NextResponse } from "next/server";
import { requireStaffShop } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { sendOwnerEmailConfirmation } from "@/lib/email";
import {
  createEmailVerificationToken,
  getEmailVerificationUrl,
} from "@/lib/signup-verification";

export const dynamic = "force-dynamic";

/** Whether the signed-in user still needs to confirm their email (drives the in-app banner). */
export async function GET(request: NextRequest) {
  const auth = await requireStaffShop(request);
  if (!auth.ok) return auth.response;

  const user = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: { email: true, emailVerifiedAt: true, shopId: true },
  });
  if (!user || user.shopId !== auth.shopId) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  return NextResponse.json({ email: user.email, verified: user.emailVerifiedAt !== null });
}

/** Sends the confirmation email again. Only to the user's own address, and only while unconfirmed. */
export async function POST(request: NextRequest) {
  const auth = await requireStaffShop(request);
  if (!auth.ok) return auth.response;

  const user = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: { id: true, email: true, name: true, emailVerifiedAt: true, shopId: true },
  });
  if (!user || user.shopId !== auth.shopId) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }
  if (user.emailVerifiedAt) {
    return NextResponse.json({ ok: true, alreadyVerified: true });
  }

  const result = await sendOwnerEmailConfirmation({
    ownerName: user.name ?? "there",
    ownerEmail: user.email,
    shopName: auth.shop.name,
    confirmUrl: getEmailVerificationUrl(
      request,
      auth.shop.subdomain,
      createEmailVerificationToken(user.id, user.email),
    ),
  });
  if (!result.ok) {
    console.error("POST /api/account/email-verification send failed:", result.error);
    return NextResponse.json(
      { error: "Could not send the email right now. Please try again in a minute." },
      { status: 503 },
    );
  }

  return NextResponse.json({ ok: true });
}
