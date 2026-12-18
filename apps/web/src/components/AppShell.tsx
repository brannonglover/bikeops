"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Suspense, useState, useEffect } from "react";
import { signOut, useSession } from "next-auth/react";
import { clearAllCachedMessages } from "@/lib/chat-message-store";
import { NAV_LINKS, SidebarNav } from "@/components/SidebarNav";
import { MobileTabBar } from "@/components/MobileTabBar";
import { CustomerMobileNav } from "@/components/CustomerMobileNav";
import { StaffBoardSyncProvider } from "@/contexts/StaffBoardSyncContext";
import { StaffChatAttentionProvider } from "@/contexts/StaffChatAttentionContext";
import { StaffWaitlistAttentionProvider } from "@/contexts/StaffWaitlistAttentionContext";
import { AppFeaturesProvider, useAppFeatures } from "@/contexts/AppFeaturesContext";
import { initNotificationSound } from "@/lib/notificationSound";
import { BrandLogo, BrandingProvider, type BrandingResponse } from "@/components/BrandLogo";
import { VersionUpdateBanner } from "@/components/VersionUpdateBanner";

type BillingStatus = {
  status: string;
  trialEndsAt: string | null;
  billingActive: boolean;
  hasSubscription: boolean;
  billingExempt: boolean;
};

function FeatureRedirector() {
  const pathname = usePathname();
  const router = useRouter();
  const features = useAppFeatures();

  useEffect(() => {
    if (!features.chatEnabled && (pathname === "/chat" || pathname.startsWith("/chat/"))) {
      router.replace("/calendar");
    }
    if (!features.reviewsEnabled && (pathname === "/reviews" || pathname.startsWith("/reviews/"))) {
      router.replace("/settings/appearance");
    }
    if (!features.rentalsEnabled && (pathname === "/rentals" || pathname.startsWith("/rentals/"))) {
      router.replace("/calendar");
    }
  }, [features.chatEnabled, features.reviewsEnabled, features.rentalsEnabled, pathname, router]);

  return null;
}

/**
 * Owners get into their shop before confirming their email; this keeps a quiet
 * reminder up until they do. Staff added by a shop are confirmed already.
 */
function EmailVerificationBanner() {
  const pathname = usePathname();
  const { status } = useSession();
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [sendState, setSendState] = useState<"idle" | "sending" | "sent" | "error">("idle");

  useEffect(() => {
    if (status !== "authenticated") {
      setPendingEmail(null);
      return;
    }
    let cancelled = false;
    fetch("/api/account/email-verification", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { email?: string; verified?: boolean } | null) => {
        if (!cancelled) setPendingEmail(data && data.verified === false ? data.email ?? "" : null);
      })
      .catch(() => {
        if (!cancelled) setPendingEmail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pathname, status]);

  if (pendingEmail === null) return null;

  const resend = async () => {
    setSendState("sending");
    try {
      const response = await fetch("/api/account/email-verification", { method: "POST" });
      setSendState(response.ok ? "sent" : "error");
    } catch {
      setSendState("error");
    }
  };

  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
      <span>
        Please confirm your email
        {pendingEmail ? (
          <>
            {" "}
            (<span className="font-medium">{pendingEmail}</span>)
          </>
        ) : null}
        . We sent you a link.
      </span>
      {sendState === "sent" ? (
        <span className="font-medium">Sent. Check your inbox.</span>
      ) : (
        <button
          type="button"
          onClick={resend}
          disabled={sendState === "sending"}
          className="font-medium underline underline-offset-2 hover:text-sky-700 disabled:opacity-50"
        >
          {sendState === "sending"
            ? "Sending..."
            : sendState === "error"
              ? "Couldn't send. Try again"
              : "Resend email"}
        </button>
      )}
    </div>
  );
}

function BillingGuard() {
  const pathname = usePathname();
  const router = useRouter();
  const { status } = useSession();
  const [billing, setBilling] = useState<BillingStatus | null>(null);

  useEffect(() => {
    if (status !== "authenticated") {
      setBilling(null);
      return;
    }

    let cancelled = false;
    fetch("/api/billing/status", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!cancelled) setBilling(data);
      })
      .catch(() => {
        if (!cancelled) setBilling(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pathname, status]);

  useEffect(() => {
    if (billing && !billing.billingActive && pathname !== "/billing") {
      router.replace("/billing");
    }
  }, [billing, pathname, router]);

  if (
    !billing ||
    pathname === "/billing" ||
    billing.hasSubscription ||
    billing.billingExempt ||
    (billing.billingActive && !billing.trialEndsAt)
  ) {
    return null;
  }

  const daysLeft = billing.trialEndsAt
    ? Math.max(0, Math.ceil((new Date(billing.trialEndsAt).getTime() - Date.now()) / 86400000))
    : 0;

  return (
    <Link
      href="/billing"
      className="mb-4 block rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 hover:bg-amber-100"
    >
      {daysLeft > 0
        ? `${daysLeft} day${daysLeft === 1 ? "" : "s"} left in your free trial. Add payment details for $39.99/mo.`
        : "Your free trial has ended. Add payment details to continue."}
    </Link>
  );
}

export function AppShell({
  children,
  initialBranding,
}: {
  children: React.ReactNode;
  initialBranding?: BrandingResponse;
}) {
  return (
    <BrandingProvider initialBranding={initialBranding}>
      <AppShellContent>{children}</AppShellContent>
    </BrandingProvider>
  );
}

function AppShellContent({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  // Includes /login/forgot and /login/reset, which signed-out users must reach.
  const isLoginPage = pathname === "/login" || pathname?.startsWith("/login/");
  // Sign-up, its email links and the post-sign-up welcome page, which runs on
  // the new shop's host before the owner has a session.
  const isSignupPage = pathname === "/signup" || pathname?.startsWith("/signup/");
  const isAdminPage = pathname?.startsWith("/admin");
  const isWidgetPage = pathname?.startsWith("/widget");
  const isPublicCustomerPage =
    pathname === "/book" ||
    pathname?.startsWith("/pay/") ||
    pathname?.startsWith("/preferences/") ||
    pathname?.startsWith("/status/") ||
    pathname?.startsWith("/chat/c");
  const isStaffPage =
    !isLoginPage && !isSignupPage && !isAdminPage && !isWidgetPage && !isPublicCustomerPage;
  const { status } = useSession();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    if (isStaffPage && status === "unauthenticated") {
      router.replace(`/login?callbackUrl=${encodeURIComponent(pathname ?? "/")}`);
    }
  }, [isStaffPage, status, router, pathname]);

  useEffect(() => {
    initNotificationSound();
  }, []);

  // Close mobile menu on route change (e.g. after clicking a link)
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  // Prevent body scroll when mobile overlay is open
  useEffect(() => {
    if (mobileMenuOpen) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => {
      document.body.style.overflow = "";
    };
  }, [mobileMenuOpen]);

  if (isLoginPage || isSignupPage || isAdminPage || isWidgetPage) {
    return <>{children}</>;
  }

  if (isPublicCustomerPage) {
    const isChatPage = pathname === "/chat/c";
    const isStatusOrChat = pathname?.startsWith("/status/") || pathname === "/chat/c" || pathname?.startsWith("/pay/");
    return (
      <div className="min-h-screen flex flex-col w-full min-w-0">
        <header className="flex-shrink-0 py-2 px-3 sm:py-3 sm:px-4 flex items-center justify-between gap-2">
          <div className="w-10 flex-shrink-0 flex items-center justify-start">
            {isStatusOrChat && (
              <Suspense fallback={<div className="w-10" />}>
                <CustomerMobileNav />
              </Suspense>
            )}
          </div>
          <div className="flex-1 flex justify-center min-w-0">
            <BrandLogo width={640} height={320} className="h-14 w-auto object-contain sm:h-16 md:h-24" priority />
          </div>
          <div className="w-10 flex-shrink-0 flex items-center justify-end">
            {pathname?.startsWith("/pay/") && status === "authenticated" && (
              <Link
                href="/calendar"
                className="p-2 -mr-2 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700 transition-colors"
                aria-label="Close and return to Job Board"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </Link>
            )}
          </div>
        </header>
        <main
          className={
            isChatPage
              ? "flex-1 flex flex-col min-h-0 w-full min-w-0"
              : "flex-1 flex items-center justify-center p-4 sm:p-6"
          }
        >
          {children}
        </main>
      </div>
    );
  }

  const isStaffChatPage = pathname === "/chat";
  const isStaffWaitlistPage = pathname === "/waitlist";
  const isJobBoardPage = pathname === "/calendar";
  const isFullBleedStaffMain = isJobBoardPage || isStaffChatPage;
  const mobileTitle =
    pathname === "/calendar"
      ? "Jobs"
      : pathname?.startsWith("/settings")
        ? "Settings"
        : NAV_LINKS.find((l) => pathname?.startsWith(l.href))?.label;
  return (
    <AppFeaturesProvider>
      <FeatureRedirector />
      <StaffBoardSyncProvider>
      <StaffWaitlistAttentionProvider syncEnabled={!isStaffWaitlistPage}>
      <StaffChatAttentionProvider syncEnabled={!isStaffChatPage}>
        <div className="flex min-h-screen flex-1 min-w-0 bg-staff-canvas">
          {/* Mobile header - mirrors the native app: logo left, page title centred, menu right */}
          <header className="md:hidden fixed top-0 left-0 right-0 z-40 border-b border-surface-border bg-surface pt-[env(safe-area-inset-top,0px)]">
            <div className="relative flex h-14 items-center justify-between px-4">
              <Link href="/calendar" className="flex h-full items-center" onClick={() => setMobileMenuOpen(false)}>
                <BrandLogo width={240} height={120} className="h-9 w-auto max-w-[6.5rem] object-contain" />
              </Link>
              {mobileTitle && (
                <h1 className="pointer-events-none absolute inset-x-28 truncate text-center text-[1.0625rem] font-bold text-text-heading">
                  {mobileTitle}
                </h1>
              )}
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="p-2 -mr-2 rounded-lg text-text-heading hover:bg-subtle-bg transition-colors touch-manipulation"
                aria-label="Open menu"
                aria-expanded={mobileMenuOpen}
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
            </div>
          </header>

          {/* Mobile overlay when menu open */}
          {mobileMenuOpen && (
            <button
              type="button"
              className="md:hidden fixed inset-0 z-40 bg-black/50 backdrop-blur-sm"
              aria-label="Close menu"
              onClick={() => setMobileMenuOpen(false)}
            />
          )}

          {/* Sidebar - fixed on desktop so it stays put when scrolling; overlay on mobile when open */}
          <aside
            className={`
          fixed inset-y-0 right-0 z-50 md:right-auto md:left-0
          w-72 max-w-[85vw]
          md:left-3 md:top-3 md:bottom-3 md:h-auto md:min-h-0 md:rounded-3xl
          border-r border-slate-600/50 md:border-0
          bg-slate-800/95 backdrop-blur-md shadow-float md:ring-1 md:ring-white/[0.07] flex flex-col
          transform transition-transform duration-200 ease-out
          md:transform-none
          pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] md:pt-0 md:pb-0
          ${mobileMenuOpen ? "translate-x-0" : "translate-x-full !shadow-none md:translate-x-0 md:!shadow-float"}
        `}
          >
            <div className="p-4 py-5 md:py-4 border-b border-slate-600/50 flex items-center justify-between md:justify-center">
              <Link
                href="/"
                className="flex items-center text-white hover:opacity-90 transition-opacity"
                onClick={() => setMobileMenuOpen(false)}
              >
                <BrandLogo
                  width={480}
                  height={240}
                  className="h-16 w-auto object-contain md:h-20"
                  defaultSrc="/bike-ops-logo-white.png"
                />
              </Link>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="md:hidden p-2 -mr-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-600/50"
                aria-label="Close menu"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            {/* Scrolls when the links don't fit (every phone, short laptop screens) */}
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain scrollbar-autohide">
              <SidebarNav onNavigate={() => setMobileMenuOpen(false)} />
            </div>
            <VersionUpdateBanner />
            <div className="p-2 border-t border-slate-600/50 flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  // Cached chat history is per-shop — don't leave it behind
                  // for the next person to sign in on this device.
                  clearAllCachedMessages();
                  signOut({ callbackUrl: "/login" });
                }}
                className="flex-1 rounded-lg px-3 py-2 text-left text-sm text-slate-300 hover:text-white hover:bg-slate-600/50 transition-colors"
              >
                Sign out
              </button>
              <Link
                href="/settings/appearance"
                className="flex-shrink-0 p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-600/50 transition-colors"
                aria-label="Settings"
                onClick={() => setMobileMenuOpen(false)}
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
              </Link>
            </div>
          </aside>

          {/* Main content - offset for mobile header; left margin on desktop for fixed sidebar.
              Desktop insets match the sidebar (top-3 / bottom-3) so the content panel lines up. */}
          <main
            className={`flex flex-1 min-w-0 flex-col px-4 sm:px-6 pt-[calc(4.5rem+env(safe-area-inset-top,0px))] pb-[calc(4.75rem+env(safe-area-inset-bottom,0px))] md:ml-[calc(0.75rem+18rem+1rem)] md:mr-3 md:mt-3 md:mb-3 md:h-[calc(100dvh-1.5rem)] md:min-h-0 md:overflow-hidden md:p-0 ${
              isStaffChatPage ? "h-dvh overflow-hidden" : "min-h-dvh"
            }`}
          >
            <EmailVerificationBanner />
            <BillingGuard />
            <div
              className={
                isFullBleedStaffMain
                  ? "flex min-h-0 flex-1 flex-col"
                  : "flex flex-1 flex-col md:min-h-0 md:overflow-auto scrollbar-autohide md:rounded-3xl md:bg-white md:p-6 md:shadow-float md:ring-1 md:ring-black/[0.04] md:dark:bg-surface md:dark:ring-white/[0.06]"
              }
            >
              {children}
            </div>
          </main>
          <MobileTabBar />
        </div>
      </StaffChatAttentionProvider>
      </StaffWaitlistAttentionProvider>
      </StaffBoardSyncProvider>
    </AppFeaturesProvider>
  );
}
