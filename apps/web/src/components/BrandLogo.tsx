"use client";

import Image from "next/image";
import { createContext, useContext, useEffect, useMemo, useState } from "react";

const DEFAULT_LOGO = "/bike-ops-logo.png";

type BrandLogoProps = {
  className: string;
  width: number;
  height: number;
  priority?: boolean;
  defaultSrc?: string;
};

export type BrandingResponse = {
  logoUrl?: string | null;
  logoAlt?: string | null;
};

const BrandingContext = createContext<BrandingResponse>({});

export function BrandingProvider({
  children,
  initialBranding,
}: {
  children: React.ReactNode;
  initialBranding?: BrandingResponse;
}) {
  const [branding, setBranding] = useState<BrandingResponse>(initialBranding ?? {});

  useEffect(() => {
    let cancelled = false;
    const loadBranding = () => {
      fetch("/api/settings/branding", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: BrandingResponse | null) => {
          if (!cancelled && data) setBranding(data);
        })
        .catch(() => {});
    };

    loadBranding();
    window.addEventListener("bikeops:branding-updated", loadBranding);

    return () => {
      cancelled = true;
      window.removeEventListener("bikeops:branding-updated", loadBranding);
    };
  }, []);

  const value = useMemo(() => branding, [branding]);

  return <BrandingContext.Provider value={value}>{children}</BrandingContext.Provider>;
}

export function BrandLogo({ className, width, height, priority, defaultSrc = DEFAULT_LOGO }: BrandLogoProps) {
  const branding = useContext(BrandingContext);
  const src = branding.logoUrl || defaultSrc;
  const isDefaultLogo = src === DEFAULT_LOGO || src === defaultSrc;

  return (
    <Image
      src={src}
      alt={branding.logoAlt || "Bike Ops"}
      width={width}
      height={height}
      className={className}
      priority={priority}
      unoptimized={!isDefaultLogo}
    />
  );
}

/** Bike Ops logo in the marketing site's colours: navy and blue, or white and sky blue in dark mode. */
export function BikeOpsLogo({ className, sizes }: { className: string; sizes: string }) {
  const shared = { width: 1582, height: 416, sizes, priority: true };

  return (
    <>
      <Image {...shared} alt="Bike Ops" src="/bike-ops-logo-navy.png" className={`${className} dark:hidden`} />
      <Image {...shared} alt="Bike Ops" src="/bike-ops-logo-light.png" className={`${className} hidden dark:block`} />
    </>
  );
}

/** Logo for the sign-in and password pages. Shops with their own logo still see theirs. */
export function SignInLogo() {
  const branding = useContext(BrandingContext);

  if (branding.logoUrl) {
    return (
      <div className="mb-5 flex h-40 items-center justify-center sm:h-48">
        <BrandLogo width={800} height={400} className="h-40 w-auto max-w-full object-contain sm:h-48" priority />
      </div>
    );
  }

  return (
    <div className="mb-8 mt-2 flex justify-center">
      <BikeOpsLogo className="h-auto w-60 max-w-full" sizes="240px" />
    </div>
  );
}
