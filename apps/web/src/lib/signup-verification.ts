import { randomBytes } from "crypto";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { addTrialDays } from "@/lib/billing";
import { getAppUrl } from "@/lib/env";
import { provisionShopDefaults } from "@/lib/shop-provisioning";
import { createSignedToken, readSignedToken } from "@/lib/signed-token";
import {
  DEFAULT_ROOT_DOMAIN,
  SHARED_APP_SUBDOMAIN,
} from "@/lib/tenant-domain";

export const SIGNUP_VERIFICATION_EXPIRY_HOURS = 24;

export function createSignupVerificationToken(): string {
  return randomBytes(32).toString("base64url");
}

export function getSignupVerificationExpiry(): Date {
  const expiresAt = new Date();
  expiresAt.setHours(expiresAt.getHours() + SIGNUP_VERIFICATION_EXPIRY_HOURS);
  return expiresAt;
}

function buildSharedAppUrl(request: NextRequest): string {
  const rootDomain = process.env.ROOT_DOMAIN ?? DEFAULT_ROOT_DOMAIN;
  const url = request.nextUrl.clone();

  if (url.hostname === "localhost" || url.hostname.endsWith(".localhost")) {
    url.hostname = `${SHARED_APP_SUBDOMAIN}.localhost`;
  } else if (url.hostname.endsWith(".lvh.me")) {
    url.hostname = `${SHARED_APP_SUBDOMAIN}.lvh.me`;
  } else {
    url.hostname = `${SHARED_APP_SUBDOMAIN}.${rootDomain}`;
    url.protocol = "https:";
    url.port = "";
  }

  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function getSignupVerificationUrl(
  token: string,
  request?: NextRequest,
): string {
  const base = getAppUrl() || (request ? buildSharedAppUrl(request) : "");
  return `${base}/signup/verify?token=${encodeURIComponent(token)}`;
}

export function buildTenantUrl(
  request: NextRequest,
  subdomain: string,
  path = "/login",
): string {
  const rootDomain = process.env.ROOT_DOMAIN ?? DEFAULT_ROOT_DOMAIN;
  const url = request.nextUrl.clone();

  if (url.hostname === "localhost" || url.hostname.endsWith(".localhost")) {
    url.hostname = `${subdomain}.localhost`;
  } else if (url.hostname.endsWith(".lvh.me")) {
    url.hostname = `${subdomain}.lvh.me`;
  } else {
    url.hostname = `${subdomain}.${rootDomain}`;
    url.protocol = "https:";
    url.port = "";
  }

  url.pathname = path;
  url.search = "";
  return url.toString();
}

export async function isSubdomainTaken(subdomain: string): Promise<boolean> {
  const now = new Date();
  const [shop, pending] = await Promise.all([
    prisma.shop.findUnique({ where: { subdomain }, select: { id: true } }),
    prisma.pendingSignup.findFirst({
      where: { subdomain, expiresAt: { gt: now } },
      select: { id: true },
    }),
  ]);
  return Boolean(shop || pending);
}

type CompleteSignupResult =
  | {
      ok: true;
      shop: { id: string; name: string; subdomain: string; trialEndsAt: Date | null };
      ownerName: string;
      ownerEmail: string;
    }
  | { ok: false; reason: "invalid" | "expired" | "subdomain_taken" };

export async function completeSignupFromToken(token: string): Promise<CompleteSignupResult> {
  const pending = await prisma.pendingSignup.findUnique({ where: { token } });
  if (!pending) {
    return { ok: false, reason: "invalid" };
  }
  if (pending.expiresAt < new Date()) {
    await prisma.pendingSignup.delete({ where: { id: pending.id } }).catch(() => {});
    return { ok: false, reason: "expired" };
  }

  const existingShop = await prisma.shop.findUnique({
    where: { subdomain: pending.subdomain },
    select: { id: true },
  });
  if (existingShop) {
    await prisma.pendingSignup.delete({ where: { id: pending.id } }).catch(() => {});
    return { ok: false, reason: "subdomain_taken" };
  }

  const shop = await createShopWithOwner(
    {
      shopName: pending.shopName,
      subdomain: pending.subdomain,
      ownerName: pending.ownerName,
      email: pending.email,
      passwordHash: pending.passwordHash,
    },
    // They clicked the link in their inbox, so this address is confirmed.
    { emailVerified: true, pendingSignupId: pending.id },
  );

  return {
    ok: true,
    shop: {
      id: shop.id,
      name: shop.name,
      subdomain: shop.subdomain,
      trialEndsAt: shop.trialEndsAt,
    },
    ownerName: pending.ownerName,
    ownerEmail: pending.email,
  };
}

export type NewShopOwner = {
  shopName: string;
  subdomain: string;
  ownerName: string;
  email: string;
  passwordHash: string;
};

/**
 * Creates the shop, its owner and the shop's default settings in one
 * transaction. Throws if the subdomain was taken in the meantime (unique key).
 */
export async function createShopWithOwner(
  owner: NewShopOwner,
  options: { emailVerified: boolean; pendingSignupId?: string },
) {
  return prisma.$transaction(async (tx) => {
    const createdShop = await tx.shop.create({
      data: {
        name: owner.shopName,
        subdomain: owner.subdomain,
        billingStatus: "trialing",
        trialEndsAt: addTrialDays(),
      },
    });

    const user = await tx.user.create({
      data: {
        shopId: createdShop.id,
        email: owner.email,
        passwordHash: owner.passwordHash,
        name: owner.ownerName,
        emailVerifiedAt: options.emailVerified ? new Date() : null,
      },
    });

    await provisionShopDefaults(tx, createdShop.id, owner.shopName, owner.email);
    if (options.pendingSignupId) {
      await tx.pendingSignup.delete({ where: { id: options.pendingSignupId } });
    }
    return { ...createdShop, ownerUserId: user.id };
  });
}

/** Signs the brand-new owner into their shop once, right after sign-up. */
const SIGNUP_LOGIN_TTL_SECONDS = 10 * 60;
/** How long the "confirm your email" link stays valid. */
export const EMAIL_VERIFICATION_TTL_DAYS = 7;

export function createSignupLoginToken(userId: string, shopId: string): string {
  return createSignedToken("signup-login", { u: userId, s: shopId }, SIGNUP_LOGIN_TTL_SECONDS);
}

export function readSignupLoginToken(token: string | null | undefined) {
  const data = readSignedToken(token, "signup-login");
  if (!data || typeof data.u !== "string" || typeof data.s !== "string") return null;
  return { userId: data.u, shopId: data.s };
}

/**
 * The token names the address it was sent to, so a link stops working if the
 * owner's email changes before they click it.
 */
export function createEmailVerificationToken(userId: string, email: string): string {
  return createSignedToken(
    "verify-email",
    { u: userId, e: email },
    EMAIL_VERIFICATION_TTL_DAYS * 24 * 60 * 60,
  );
}

export function readEmailVerificationToken(token: string | null | undefined) {
  const data = readSignedToken(token, "verify-email");
  if (!data || typeof data.u !== "string" || typeof data.e !== "string") return null;
  return { userId: data.u, email: data.e };
}

/** Link to the confirm-email page on the owner's own shop host. */
export function getEmailVerificationUrl(
  request: NextRequest,
  subdomain: string,
  token: string,
): string {
  return `${buildTenantUrl(request, subdomain, "/signup/confirm-email")}?token=${encodeURIComponent(token)}`;
}
