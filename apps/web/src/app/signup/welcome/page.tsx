"use client";

import Link from "next/link";
import { Loader2 } from "lucide-react";
import { signIn } from "next-auth/react";
import { useEffect, useState } from "react";

/**
 * First stop on the new shop's own subdomain, straight after sign-up. Swaps the
 * one-time token from the sign-up response for a normal session, then opens the
 * shop. If that fails (an old or reused link), the owner signs in as usual.
 */
export default function SignupWelcomePage() {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get("token");
    // Keep the token out of history and out of anything the page reports.
    window.history.replaceState(null, "", "/signup/welcome");
    if (!token) {
      setFailed(true);
      return;
    }

    let cancelled = false;
    signIn("signup-token", { token, redirect: false })
      .then((result) => {
        if (cancelled) return;
        if (result?.ok && !result.error) {
          window.location.replace("/");
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="min-h-screen w-full bg-mesh px-4 py-10 text-slate-900">
      <div className="mx-auto flex min-h-[calc(100vh-5rem)] max-w-md flex-col items-center justify-center">
        <div className="w-full rounded-xl border border-slate-200 bg-white p-8 text-center shadow-lg">
          {failed ? (
            <>
              <h1 className="text-xl font-semibold">Your shop is ready</h1>
              <p className="mt-3 text-sm leading-6 text-slate-600">
                Sign in with the email and password you just chose.
              </p>
              <Link
                href="/login"
                className="mt-6 inline-flex w-full items-center justify-center rounded-lg bg-slate-800 px-4 py-3 font-semibold text-white transition-colors hover:bg-slate-900"
              >
                Sign in
              </Link>
            </>
          ) : (
            <>
              <Loader2 className="mx-auto mb-4 h-10 w-10 animate-spin text-slate-600" aria-hidden />
              <h1 className="text-xl font-semibold">Opening your shop</h1>
              <p className="mt-3 text-sm leading-6 text-slate-600">This only takes a moment.</p>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
