"use client";

import Script from "next/script";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { GOOGLE_ADS_ID, ensureGtag } from "@/lib/signup-tracking";

/**
 * Loads the Google Ads tag on the sign-up form only (app.bikeops.co/signup), and
 * not on localhost or opted-out browsers. The welcome and confirm-email pages run
 * on the new shop's own subdomain, which never gets the tag.
 */
export function GoogleAdsTag() {
  const pathname = usePathname();
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    setEnabled(pathname === "/signup" && ensureGtag());
  }, [pathname]);

  if (!enabled) return null;

  return (
    <Script
      src={`https://www.googletagmanager.com/gtag/js?id=${GOOGLE_ADS_ID}`}
      strategy="afterInteractive"
    />
  );
}
