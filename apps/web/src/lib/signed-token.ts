import { createHmac, timingSafeEqual } from "crypto";

/**
 * Short, self-contained tokens signed with NEXTAUTH_SECRET: `payload.signature`,
 * both base64url. Each carries a purpose so a token minted for one job (signing
 * a new owner in) can never be spent on another (confirming an email).
 */

export type SignedTokenPurpose = "signup-login" | "verify-email";

type Payload = { p: SignedTokenPurpose; exp: number } & Record<string, string | number>;

function secret(): string {
  const value = process.env.NEXTAUTH_SECRET;
  if (!value) throw new Error("NEXTAUTH_SECRET is not set");
  return value;
}

function sign(body: string): string {
  return createHmac("sha256", secret()).update(body).digest("base64url");
}

export function createSignedToken(
  purpose: SignedTokenPurpose,
  data: Record<string, string | number>,
  ttlSeconds: number,
): string {
  const payload: Payload = { ...data, p: purpose, exp: Math.floor(Date.now() / 1000) + ttlSeconds };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body)}`;
}

/** The token's data, or null if it is malformed, forged, expired or for another purpose. */
export function readSignedToken(
  token: string | null | undefined,
  purpose: SignedTokenPurpose,
): Record<string, string | number> | null {
  if (typeof token !== "string") return null;
  const [body, signature, extra] = token.split(".");
  if (!body || !signature || extra !== undefined) return null;

  const expected = Buffer.from(sign(body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  let payload: Payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (payload.p !== purpose) return null;
  if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}
