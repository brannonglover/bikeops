import { createHash, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getConfiguredSmsProvider, sendSmsTest } from "@/lib/sms";

export const runtime = "nodejs";

function secretMatches(provided: string | null): boolean {
  const expected = process.env.SMS_TEST_SECRET?.trim();
  if (!expected || !provided) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

/**
 * Test Twilio SMS. GET /api/sms/test?to=%2B1XXXXXXXXXX&secret=...
 * This sends a real text to any number, so it stays off unless SMS_TEST_SECRET
 * is set and matches. A missing setting must never open it.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const to = searchParams.get("to");

  if (!secretMatches(searchParams.get("secret"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const provider = getConfiguredSmsProvider();

  if (!to || to.length < 10) {
    return NextResponse.json(
      {
        error: "Add ?to= with your mobile in E.164, e.g. ?to=%2B15551234567",
      },
      { status: 400 }
    );
  }

  const { ok, error, externalMessageId } = await sendSmsTest(to);

  if (!ok) {
    return NextResponse.json(
      {
        error: error ?? "Send failed",
        hint:
          provider === "twilio"
            ? "Check Twilio logs and that TWILIO_PHONE_NUMBER matches your SMS-capable sender."
            : "Configure TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER first.",
      },
      { status: 500 }
    );
  }

  return NextResponse.json({
    success: true,
    message: `Test SMS sent to ${to} using Twilio.`,
    externalMessageId,
  });
}
