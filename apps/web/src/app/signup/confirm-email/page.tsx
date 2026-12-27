"use client";

import Link from "next/link";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type State = "loading" | "done" | "invalid";

/** Opened from the "Confirm your email" link sent after sign-up. */
export default function ConfirmEmailPage() {
  const [state, setState] = useState<State>("loading");

  // Runs once: the token leaves the address bar, so a second run would miss it.
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    const token = new URLSearchParams(window.location.search).get("token");
    window.history.replaceState(null, "", "/signup/confirm-email");
    if (!token) {
      setState("invalid");
      return;
    }

    fetch("/api/signup/confirm-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    })
      .then((response) => setState(response.ok ? "done" : "invalid"))
      .catch(() => setState("invalid"));
  }, []);

  return (
    <main className="min-h-screen w-full bg-mesh px-4 py-10 text-slate-900">
      <div className="mx-auto flex min-h-[calc(100vh-5rem)] max-w-md flex-col items-center justify-center">
        <div className="w-full rounded-xl border border-slate-200 bg-white p-8 text-center shadow-lg">
          {state === "loading" && (
            <>
              <Loader2 className="mx-auto mb-4 h-10 w-10 animate-spin text-slate-600" aria-hidden />
              <h1 className="text-xl font-semibold">Confirming your email</h1>
            </>
          )}
          {state === "done" && (
            <>
              <CheckCircle2 className="mx-auto mb-4 h-12 w-12 text-emerald-600" aria-hidden />
              <h1 className="text-xl font-semibold">Email confirmed</h1>
              <p className="mt-3 text-sm leading-6 text-slate-600">Thanks. You&apos;re all set.</p>
            </>
          )}
          {state === "invalid" && (
            <>
              <XCircle className="mx-auto mb-4 h-12 w-12 text-red-600" aria-hidden />
              <h1 className="text-xl font-semibold">This link didn&apos;t work</h1>
              <p className="mt-3 text-sm leading-6 text-slate-600">
                It may have expired. Open your shop and use &ldquo;Resend email&rdquo; on the
                banner at the top to get a new one.
              </p>
            </>
          )}
          {state !== "loading" && (
            <Link
              href="/"
              className="mt-6 inline-flex w-full items-center justify-center rounded-lg bg-slate-800 px-4 py-3 font-semibold text-white transition-colors hover:bg-slate-900"
            >
              Open your shop
            </Link>
          )}
        </div>
      </div>
    </main>
  );
}
