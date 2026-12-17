"use client";

import Script from "next/script";
import { useEffect, useState } from "react";
import { GOOGLE_ADS_ID, ensureGtag } from "@/lib/signup-tracking";

/** Loads the Google Ads tag on sign-up pages only, and not on localhost or opted-out browsers. */
export function GoogleAdsTag() {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    setEnabled(ensureGtag());
  }, []);

  if (!enabled) return null;

  return (
    <Script
      src={`https://www.googletagmanager.com/gtag/js?id=${GOOGLE_ADS_ID}`}
      strategy="afterInteractive"
    />
  );
}
