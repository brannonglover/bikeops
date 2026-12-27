import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { waitUntil } from "@vercel/functions";
import { z } from "zod";
import {
  isReservedSubdomain,
  normalizeShopSubdomain,
} from "@/lib/tenant-domain";
import { prisma } from "@/lib/db";
import {
  sendOwnerEmailConfirmation,
  sendPlatformSignupNotification,
  sendSignupVerificationEmail,
} from "@/lib/email";
import { logSignupAttempt } from "@/lib/signup-log";
import {
  isSubdomainTaken,
  buildTenantUrl,
  completeSignupFromToken,
  createShopWithOwner,
  createSignupLoginToken,
  createEmailVerificationToken,
  createSignupVerificationToken,
  getEmailVerificationUrl,
  getSignupVerificationExpiry,
  getSignupVerificationUrl,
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
  // The web form always sends this (null until the check passes); the phone app
  // never does.
  turnstileToken: z.string().nullish(),
});

type SignupDetails = z.infer<typeof signupSchema>;

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON in request body" }, { status: 400 });
  }

  const fields = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const client = "turnstileToken" in fields ? "web" : "app";
  const triedSubdomain =
    typeof fields.subdomain === "string" ? fields.subdomain.slice(0, 40) : undefined;
  const fail = (status: number, reason: string, error: string) => {
    logSignupAttempt(request, { client, outcome: "failed", reason, subdomain: triedSubdomain });
    return NextResponse.json({ error, reason }, { status });
  };

  const parsed = signupSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(
      400,
      `invalid_${String(issue?.path[0] ?? "details")}`,
      issue?.message ?? "Invalid signup details",
    );
  }

  const { shopName, subdomain, ownerName, email, password, turnstileToken } = parsed.data;

  if (client === "app") return startEmailedSignup(request, parsed.data, fail);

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
      return fail(403, "bot_check", "We could not confirm you are human. Please try again.");
    }
  }

  if (await isSubdomainTaken(subdomain)) {
    return fail(409, "subdomain_taken", "That subdomain is already taken");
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
      return fail(409, "subdomain_taken", "That subdomain is already taken");
    }
    console.error("POST /api/signup create error:", error);
    return fail(500, "server_error", "Could not create your shop");
  }

  logSignupAttempt(request, { client, outcome: "shop_created", subdomain: shop.subdomain });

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
 * Sign-up from the phone app, which cannot show the bot check. The shop is only
 * created once the owner opens the link in their inbox, and that step is what
 * keeps scripts out here. The response shape is what released app versions read.
 */
async function startEmailedSignup(
  request: NextRequest,
  details: SignupDetails,
  fail: (status: number, reason: string, error: string) => NextResponse,
) {
  const { shopName, subdomain, ownerName, email, password } = details;

  if (await isSubdomainTaken(subdomain)) {
    return fail(409, "subdomain_taken", "That subdomain is already taken");
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const token = createSignupVerificationToken();

  try {
    await prisma.$transaction(async (tx) => {
      await tx.pendingSignup.deleteMany({ where: { OR: [{ email }, { subdomain }] } });
      await tx.pendingSignup.create({
        data: {
          token,
          shopName,
          subdomain,
          ownerName,
          email,
          passwordHash,
          expiresAt: getSignupVerificationExpiry(),
        },
      });
    });
  } catch (error) {
    console.error("POST /api/signup pending create error:", error);
    return fail(500, "server_error", "Could not start signup");
  }

  const emailResult = await sendSignupVerificationEmail({
    ownerName,
    ownerEmail: email,
    shopName,
    verificationUrl: getSignupVerificationUrl(token, request),
  });
  if (!emailResult.ok) {
    await prisma.pendingSignup.deleteMany({ where: { token } }).catch(() => {});
    return fail(
      503,
      "email_failed",
      "Could not send verification email. Please check your email address and try again.",
    );
  }

  logSignupAttempt(request, { client: "app", outcome: "confirmation_sent", subdomain });
  return NextResponse.json(
    {
      message: "Check your email to confirm your address and finish creating your workspace.",
      email,
    },
    { status: 202 },
  );
}

/**
 * Finishes a sign-up from its emailed link: the phone app's, and any web link
 * sent before the web form started creating shops straight away.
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
    logSignupAttempt(request, { client: "email_link", outcome: "failed", reason: result.reason });
    const status =
      result.reason === "expired" ? 410 : result.reason === "subdomain_taken" ? 409 : 400;
    return NextResponse.json({ error: result.reason }, { status });
  }

  logSignupAttempt(request, {
    client: "email_link",
    outcome: "shop_created",
    subdomain: result.shop.subdomain,
  });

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
