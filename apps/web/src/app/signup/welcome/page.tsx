"use client";

import Link from "next/link";
import { Loader2 } from "lucide-react";
import { getSession, signIn, useSession } from "next-auth/react";
import { useEffect, useRef, useState } from "react";

/**
 * True once the browser really holds a session. signIn() alone is not enough: a
 * refused CSRF check also reports ok, so the session is read back, and tried
 * once more if it is missing.
 */
async function signInWithToken(token: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    await signIn("signup-token", { token, redirect: false });
    if ((await getSession())?.user) return true;
  }
  return false;
}

/**
 * First stop on the new shop's own subdomain, straight after sign-up. Swaps the
 * one-time token from the sign-up response for a normal session, then opens the
 * shop. If that fails (an old or reused link), the owner signs in as usual.
 */
export default function SignupWelcomePage() {
  const { status } = useSession();
  const [failed, setFailed] = useState(false);

  // The token leaves the address bar below, so a second run of the effect
  // (React does this in development) must not read it as missing.
  const startedRef = useRef(false);

  useEffect(() => {
    // On a brand-new subdomain the first session check also sets the CSRF cookie.
    // Signing in before it returns would race it for that cookie and be refused.
    if (status === "loading" || startedRef.current) return;
    startedRef.current = true;
    const token = new URLSearchParams(window.location.search).get("token");
    // Keep the token out of history and out of anything the page reports.
    window.history.replaceState(null, "", "/signup/welcome");
    if (!token) {
      setFailed(true);
      return;
    }

    signInWithToken(token)
      .then((signedIn) => {
        if (signedIn) window.location.replace("/");
        else setFailed(true);
      })
      .catch(() => setFailed(true));
  }, [status]);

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
