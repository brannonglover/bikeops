import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { readEmailVerificationToken } from "@/lib/signup-verification";

export const dynamic = "force-dynamic";

const schema = z.object({ token: z.string().min(1) });

/**
 * Marks an owner's email as confirmed from the link in their inbox. Needs no
 * session: the signed token is the proof, and it only works while the account
 * still has the address it was sent to.
 */
export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  const data = parsed.success ? readEmailVerificationToken(parsed.data.token) : null;
  if (!data) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const user = await prisma.user.findUnique({
    where: { id: data.userId },
    select: { id: true, email: true, emailVerifiedAt: true },
  });
  if (!user || user.email !== data.email) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  if (!user.emailVerifiedAt) {
    await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
  }

  return NextResponse.json({ ok: true });
}
