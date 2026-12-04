const SENSITIVE_KEYS = new Set([
  "token",
  "accesstoken",
  "authorization",
  "password",
  "secret",
  "cookie",
  "from",
  "to",
  "phone",
  "phonenumber",
  "number",
  "handle",
  "displayname",
  "customername",
  "callername",
  "name",
  "email",
]);
const FREE_TEXT_KEYS = new Set(["message", "error", "detail", "description"]);
const PHONE_LIKE = /\+?\d[\d\s().-]{7,}\d/g;
const JWT_LIKE = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;

/**
 * Drops sensitive keys and masks token-shaped text anywhere, and
 * phone-number-shaped text in free-text fields, in call-trace event data.
 * Mirrors scrubData in apps/mobile/src/lib/call-diagnostics.ts; this copy is
 * the server's own line of defence for whatever an app version sends.
 * Identifiers (uuid, callSid, callId) are left intact — they contain long
 * digit runs of their own and are the point of a trace.
 */
export function scrubData(
  data: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_KEYS.has(lower)) continue;
    out[key] = scrubValue(value, depth, FREE_TEXT_KEYS.has(lower));
  }
  return out;
}

function scrubValue(value: unknown, depth: number, freeText: boolean): unknown {
  if (typeof value === "string") {
    const masked = value.replace(JWT_LIKE, "[token]");
    return freeText ? masked.replace(PHONE_LIKE, "[number]") : masked;
  }
  if (depth >= 3 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item) => scrubValue(item, depth + 1, freeText));
  return scrubData(value as Record<string, unknown>, depth + 1);
}
