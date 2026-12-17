"use client";

import Image from "next/image";
import Link from "next/link";
import { ArrowRight, Mail } from "lucide-react";
import { FormEvent, useMemo, useState } from "react";
import { trackSignupFailed, trackSignupSubmitted } from "@/lib/signup-tracking";

const ROOT_DOMAIN = process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? "bikeops.co";

function slugifySubdomain(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 30);
}

export default function SignupPage() {
  const [shopName, setShopName] = useState("");
  const [subdomain, setSubdomain] = useState("");
  const [subdomainEdited, setSubdomainEdited] = useState(false);
  const [ownerName, setOwnerName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [pendingSubdomain, setPendingSubdomain] = useState<string | null>(null);
  const [resendMessage, setResendMessage] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendLoading, setResendLoading] = useState(false);

  const previewSubdomain = useMemo(
    () => slugifySubdomain(subdomain || shopName) || "your-shop",
    [shopName, subdomain],
  );

  const handleShopNameChange = (value: string) => {
    setShopName(value);
    if (!subdomainEdited) {
      setSubdomain(slugifySubdomain(value));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const response = await fetch("/api/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shopName,
          subdomain,
          ownerName,
          email,
          password,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error ?? "Could not create your shop.");
        trackSignupFailed("submit", String(response.status));
        return;
      }
      trackSignupSubmitted(subdomain);
      setPendingEmail(data.email ?? email);
      setPendingSubdomain(subdomain);
    } catch {
      setError("Could not create your shop. Please try again.");
      trackSignupFailed("submit", "network");
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (!pendingEmail) return;
    setResendMessage(null);
    setResendError(null);
    setResendLoading(true);

    try {
      const response = await fetch("/api/signup/resend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: pendingEmail,
          ...(pendingSubdomain ? { subdomain: pendingSubdomain } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        setResendError(data?.error ?? "Could not resend confirmation email.");
        return;
      }
      setResendMessage(data?.message ?? "We sent another confirmation email.");
    } catch {
      setResendError("Could not resend confirmation email. Please try again.");
    } finally {
      setResendLoading(false);
    }
  };

  if (pendingEmail) {
    return (
      <main className="min-h-screen w-full bg-mesh px-4 py-10 text-slate-900">
        <div className="mx-auto flex min-h-[calc(100vh-5rem)] max-w-xl flex-col items-center justify-center">
          <div className="w-full rounded-xl border border-slate-200 bg-white p-8 text-center shadow-lg">
            <Mail className="mx-auto mb-4 h-12 w-12 text-slate-700" aria-hidden />
            <h1 className="text-2xl font-semibold">Check your email</h1>
            <p className="mt-3 text-sm leading-6 text-slate-600">
              We sent a confirmation link to{" "}
              <span className="font-medium text-slate-900">{pendingEmail}</span>. Click the link in
              that email to finish creating your workspace.
            </p>
            <p className="mt-4 text-sm text-slate-500">
              The link expires in 24 hours. If you do not see the email, check your spam folder.
            </p>
            <div className="mt-6 space-y-3">
              <button
                type="button"
                onClick={handleResend}
                disabled={resendLoading}
                className="inline-flex w-full items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {resendLoading ? "Sending..." : "Resend confirmation email"}
              </button>
              {resendMessage && (
                <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800" role="status">
                  {resendMessage}
                </p>
              )}
              {resendError && (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
                  {resendError}
                </p>
              )}
            </div>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen w-full bg-mesh px-4 py-8 text-slate-900 sm:py-10">
      <div className="mx-auto grid min-h-[calc(100vh-5rem)] w-full max-w-5xl items-center gap-8 lg:grid-cols-[0.95fr_1.05fr]">
        <section className="space-y-6">
          <Link href="/login" className="inline-flex w-full max-w-md">
            <Image
              src="/bike-ops-logo.png"
              alt="Bike Ops"
              width={640}
              height={320}
              className="h-auto w-full"
              priority
            />
          </Link>
          <div>
            <h1 className="text-4xl font-semibold tracking-normal text-slate-950 sm:text-5xl">
              Create a bike shop workspace
            </h1>
            <p className="mt-4 max-w-xl text-base leading-7 text-slate-600">
              Each shop gets its own subdomain, staff login, booking board, settings,
              templates, and customer history.
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white/80 p-4 text-sm text-slate-700 shadow-sm">
            <span className="font-semibold text-slate-950">Workspace preview:</span>{" "}
            <span className="font-mono text-slate-800">{previewSubdomain}.{ROOT_DOMAIN}</span>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-lg sm:p-8">
          <h2 className="text-xl font-semibold text-slate-950">Start your workspace</h2>
          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            <div>
              <label htmlFor="shopName" className="mb-1 block text-sm font-medium text-slate-700">
                Shop name
              </label>
              <input
                id="shopName"
                type="text"
                value={shopName}
                onChange={(event) => handleShopNameChange(event.target.value)}
                required
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 placeholder-slate-400 focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
                placeholder="Example Bike Shop"
              />
            </div>

            <div>
              <label htmlFor="subdomain" className="mb-1 block text-sm font-medium text-slate-700">
                Subdomain
              </label>
              <div className="flex rounded-lg border border-slate-300 focus-within:border-slate-500 focus-within:ring-1 focus-within:ring-slate-500">
                <input
                  id="subdomain"
                  type="text"
                  value={subdomain}
                  onChange={(event) => {
                    setSubdomainEdited(true);
                    setSubdomain(slugifySubdomain(event.target.value));
                  }}
                  required
                  className="min-w-0 flex-1 rounded-l-lg border-0 px-3 py-2 text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-0"
                  placeholder="example"
                />
                <span className="flex items-center rounded-r-lg border-l border-slate-200 bg-slate-50 px-3 text-sm text-slate-500">
                  .{ROOT_DOMAIN}
                </span>
              </div>
            </div>

            <div>
              <label htmlFor="ownerName" className="mb-1 block text-sm font-medium text-slate-700">
                Your name
              </label>
              <input
                id="ownerName"
                type="text"
                value={ownerName}
                onChange={(event) => setOwnerName(event.target.value)}
                required
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 placeholder-slate-400 focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
                placeholder="Alex Morgan"
              />
            </div>

            <div>
              <label htmlFor="email" className="mb-1 block text-sm font-medium text-slate-700">
                Email
              </label>
              <input
                id="email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 placeholder-slate-400 focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
                placeholder="you@example.com"
              />
            </div>

            <div>
              <label htmlFor="password" className="mb-1 block text-sm font-medium text-slate-700">
                Password
              </label>
              <input
                id="password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 placeholder-slate-400 focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
                placeholder="At least 8 characters"
              />
            </div>

            {error && (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-800 px-4 py-3 font-semibold text-white transition-colors hover:bg-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? "Sending confirmation email..." : "Create workspace"}
              {!loading && <ArrowRight className="h-4 w-4" aria-hidden />}
            </button>
          </form>
        </section>
      </div>
    </main>
  );
}
