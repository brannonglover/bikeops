import { NextRequest, NextResponse } from "next/server";
import { encode } from "next-auth/jwt";
import { prisma } from "@/lib/db";
import { getStaffToken } from "@/lib/api-auth";
import { getShopForHost } from "@/lib/shop";
import { requestHost } from "@/lib/request-host";

export const runtime = "nodejs";

const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

/**
 * Trades a still-valid staff app token for a fresh 30-day one.
 *
 * The staff app signs in through mobile-login and sends its token on every
 * request, but route handlers never reissue it, so without this it simply
 * expired 30 days after sign-in — and the app went on showing stale data
 * while every request failed. The new token comes back in the body, like
 * mobile-login's, rather than as a Set-Cookie header the native client may
 * not expose.
 *
 * 401 means the token is expired, revoked by a password reset, or for another
 * shop: the app treats that as signed out.
 */
export async function POST(request: NextRequest) {
  try {
    const token = await getStaffToken(request);
    if (typeof token?.id !== "string" || typeof token.shopId !== "string") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const shop = await getShopForHost(requestHost(request.headers));
    if (!shop || shop.id !== token.shopId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const user = await prisma.user.findFirst({
      where: { id: token.id, shopId: shop.id },
      select: { id: true, email: true, name: true, sessionVersion: true },
    });
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const fresh = await encode({
      token: {
        id: user.id,
        email: user.email,
        name: user.name,
        shopId: shop.id,
        shopSubdomain: shop.subdomain,
        sessionVersion: user.sessionVersion,
      },
      secret: process.env.NEXTAUTH_SECRET!,
      maxAge: SESSION_MAX_AGE,
    });

    return NextResponse.json({
      token: fresh,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        shopId: shop.id,
        shopSubdomain: shop.subdomain,
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Something went wrong. Please try again." },
      { status: 500 }
    );
  }
}
