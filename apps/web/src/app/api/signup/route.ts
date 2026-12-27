import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { waitUntil } from "@vercel/functions";
import { z } from "zod";
import {
  isReservedSubdomain,
  normalizeShopSubdomain,
} from "@/lib/tenant-domain";
import { sendOwnerEmailConfirmation, sendPlatformSignupNotification } from "@/lib/email";
import {
  isSubdomainTaken,
  buildTenantUrl,
  completeSignupFromToken,
  createShopWithOwner,
  createSignupLoginToken,
  createEmailVerificationToken,
  getEmailVerificationUrl,
} from "@/lib/signup-verification";
import { getRequestClientIp, getTurnstileSecretKey, verifyTurnstileToken } from "@/lib/turnstile";
import { TURNSTILE_SIGNUP_ACTION } from "@/lib/turnstile-action";

export const dynamic = "force-dynamic";

const signupSchema = z.object({
  shopName: z.string().trim().min(2, "Shop name is required").max(120),
  subdomain: z
    .string()
    .trim()
    .min(3, "Subdomain must be at least 3 characters")
    .max(30, "Subdomain must be 30 characters or less")
    .transform(normalizeShopSubdomain)
    .refine((value) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value), {
      message: "Use only letters, numbers, and hyphens",
    })
    .refine((value) => !isReservedSubdomain(value), {
      message: "That subdomain is reserved",
    }),
  ownerName: z.string().trim().min(2, "Your name is required").max(120),
  email: z.string().trim().email("A valid email is required").transform((value) => value.toLowerCase()),
  password: z.string().min(8, "Password must be at least 8 characters").max(128),
  turnstileToken: z.string().optional(),
});

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON in request body" }, { status: 400 });
  }

  const parsed = signupSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? "Invalid signup details";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const { shopName, subdomain, ownerName, email, password, turnstileToken } = parsed.data;

  // The shop now exists the moment the form is sent, with no email step in
  // between, so the bot check is what keeps scripts from minting shops. It is
  // skipped only where Turnstile is not configured (local development).
  if (getTurnstileSecretKey()) {
    const check = await verifyTurnstileToken(
      turnstileToken,
      getRequestClientIp(request),
      TURNSTILE_SIGNUP_ACTION,
    );
    if (!check.ok) {
      return NextResponse.json(
        { error: "We could not confirm you are human. Please try again." },
        { status: 403 },
      );
    }
  }

  if (await isSubdomainTaken(subdomain)) {
    return NextResponse.json({ error: "That subdomain is already taken" }, { status: 409 });
  }

  const passwordHash = await bcrypt.hash(password, 12);

  let shop: Awaited<ReturnType<typeof createShopWithOwner>>;
  try {
    shop = await createShopWithOwner(
      { shopName, subdomain, ownerName, email, passwordHash },
      { emailVerified: false },
    );
  } catch (error) {
    // Two people claiming the same subdomain at once: the unique key decides.
    if ((error as { code?: string })?.code === "P2002") {
      return NextResponse.json({ error: "That subdomain is already taken" }, { status: 409 });
    }
    console.error("POST /api/signup create error:", error);
    return NextResponse.json({ error: "Could not create your shop" }, { status: 500 });
  }

  const loginUrl = buildTenantUrl(request, shop.subdomain, "/login");
  const loginToken = createSignupLoginToken(shop.ownerUserId, shop.id);
  const welcomeUrl = `${buildTenantUrl(request, shop.subdomain, "/signup/welcome")}?token=${encodeURIComponent(loginToken)}`;
  const confirmUrl = getEmailVerificationUrl(
    request,
    shop.subdomain,
    createEmailVerificationToken(shop.ownerUserId, email),
  );

  // Neither email holds up the owner: they are already in their shop.
  // waitUntil keeps the function alive until both have gone out.
  waitUntil(
    Promise.allSettled([
      sendOwnerEmailConfirmation({ ownerName, ownerEmail: email, shopName, confirmUrl }).then(
        (result) => {
          if (!result.ok) console.error("[Signup] Confirmation email failed:", result.error);
        },
      ),
      sendPlatformSignupNotification({
        shopName: shop.name,
        subdomain: shop.subdomain,
        ownerName,
        ownerEmail: email,
        trialEndsAt: shop.trialEndsAt,
        loginUrl,
      }),
    ]).then((results) => {
      for (const r of results) {
        if (r.status === "rejected") console.error("[Signup] Email failed:", r.reason);
      }
    }),
  );

  return NextResponse.json(
    {
      shop: { id: shop.id, name: shop.name, subdomain: shop.subdomain },
      welcomeUrl,
    },
    { status: 201 },
  );
}

/**
 * Confirms a link from the old flow, where the shop was only created once the
 * owner clicked through from their inbox. Kept so links already sent still work.
 */
const verifySchema = z.object({
  token: z.string().min(1),
});

export async function PUT(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON in request body" }, { status: 400 });
  }

  const parsed = verifySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const result = await completeSignupFromToken(parsed.data.token);
  if (!result.ok) {
    const status =
      result.reason === "expired" ? 410 : result.reason === "subdomain_taken" ? 409 : 400;
    return NextResponse.json({ error: result.reason }, { status });
  }

  const loginUrl = buildTenantUrl(request, result.shop.subdomain, "/login");

  void sendPlatformSignupNotification({
    shopName: result.shop.name,
    subdomain: result.shop.subdomain,
    ownerName: result.ownerName,
    ownerEmail: result.ownerEmail,
    trialEndsAt: result.shop.trialEndsAt,
    loginUrl,
  }).catch((err) => console.error("[Signup] Platform notification email failed:", err));

  return NextResponse.json({
    shop: {
      id: result.shop.id,
      name: result.shop.name,
      subdomain: result.shop.subdomain,
    },
    loginUrl,
  });
}
