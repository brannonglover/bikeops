"use client";

import posthog from "posthog-js";

/**
 * Sign-up funnel tracking for Google Ads and PostHog.
 *
 * The Google tag is loaded only on /signup pages (see src/app/signup/layout.tsx),
 * never on shop workspaces or customer-facing pages. Ad-click IDs (gclid) are
 * stored by the marketing site's tag in a cookie on .bikeops.co, which the tag
 * here reads, so a click on www.bikeops.co is credited when the sign-up finishes
 * on app.bikeops.co.
 */

export const GOOGLE_ADS_ID = process.env.NEXT_PUBLIC_GOOGLE_ADS_ID || "AW-16578987654";

/** Conversion label from Google Ads (Goals → Conversions → the "Sign-up" action → Tag setup). */
const GOOGLE_ADS_SIGNUP_LABEL = process.env.NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_LABEL || "";

const OPT_OUT_COOKIE = "bikeops_posthog_opt_out";

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    dataLayer?: unknown[];
    __bikeopsGtagConfigured?: boolean;
  }
}

/**
 * Sets up the gtag queue and config once. Calls made before gtag.js finishes
 * loading wait in dataLayer, so a conversion fired right after page load is kept.
 */
export function ensureGtag(): boolean {
  if (isAdTrackingSuppressed()) return false;
  window.dataLayer = window.dataLayer || [];
  if (typeof window.gtag !== "function") {
    window.gtag = function gtag() {
      // gtag.js expects the arguments object itself, not an array.
      // eslint-disable-next-line prefer-rest-params
      window.dataLayer!.push(arguments);
    };
  }
  if (!window.__bikeopsGtagConfigured) {
    window.gtag("js", new Date());
    window.gtag("config", GOOGLE_ADS_ID);
    window.__bikeopsGtagConfigured = true;
  }
  return true;
}

/**
 * True on localhost and for browsers that opted out with ?posthog_opt_out=1,
 * so local testing and the team's own test sign-ups are not reported to Google Ads.
 */
export function isAdTrackingSuppressed(): boolean {
  if (typeof window === "undefined") return true;
  const host = window.location.hostname;
  if (host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost")) return true;
  try {
    return document.cookie.split("; ").some((c) => c === `${OPT_OUT_COOKIE}=1`);
  } catch {
    return false;
  }
}

function capturePostHog(event: string, properties: Record<string, unknown>) {
  if (!posthog.__loaded) return;
  // Sent right away rather than batched: a finished sign-up leaves the page at
  // once, and a queued event would be lost with it.
  posthog.capture(
    event,
    { site: "bikeopsco", ...properties },
    { send_instantly: true, transport: "sendBeacon" },
  );
}

/** The visitor typed something into the sign-up form. */
export function trackSignupStarted() {
  capturePostHog("signup_started", {});
}

/** The bot check let the visitor through, or could not load or run for them. */
export function trackSignupBotCheck(result: "passed" | "error") {
  capturePostHog("signup_bot_check", { result });
}

/** The sign-up form was submitted (before the server answers). */
export function trackSignupSubmitted(subdomain: string) {
  capturePostHog("signup_submitted", { shop_subdomain: subdomain });
}

/** `reason` is the API's code (subdomain_taken, bot_check, invalid_email, ...) or "network". */
export function trackSignupFailed(step: "submit" | "verify", reason: string) {
  capturePostHog("signup_failed", { step, reason });
}

/**
 * The shop now exists. This is the Google Ads conversion. It fires once, from
 * the sign-up page, right before the browser leaves for the new shop, so it
 * resolves when Google confirms the hit (or after a second at most) and the
 * page can navigate without cutting it off. transaction_id lets Google drop
 * any duplicate.
 */
export function trackSignupCompleted(shop: { id: string; subdomain?: string }): Promise<void> {
  capturePostHog("signup_completed", { shop_id: shop.id, shop_subdomain: shop.subdomain });

  if (!GOOGLE_ADS_SIGNUP_LABEL || !ensureGtag()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, 1000);
    window.gtag!("event", "conversion", {
      send_to: `${GOOGLE_ADS_ID}/${GOOGLE_ADS_SIGNUP_LABEL}`,
      transaction_id: shop.id,
      event_callback: () => {
        window.clearTimeout(timer);
        resolve();
      },
    });
  });
}
