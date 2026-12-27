/**
 * One line in the server logs per sign-up attempt, so "did anyone try?" has an
 * answer even when the attempt fails or the browser blocks analytics. Search
 * the Vercel logs for "[signup]". Never add the email, name, password or IP.
 */

export type SignupAttempt = {
  /** The web form, the phone app, or a confirmation link from an email. */
  client: "web" | "app" | "email_link";
  outcome: "shop_created" | "confirmation_sent" | "failed";
  /** Why it failed; also returned to the client as `reason`. */
  reason?: string;
  subdomain?: string;
};

export function logSignupAttempt(
  request: { headers: { get(name: string): string | null } },
  attempt: SignupAttempt,
): void {
  console.log(
    "[signup]",
    JSON.stringify({ ...attempt, country: request.headers.get("x-vercel-ip-country") ?? undefined }),
  );
}
