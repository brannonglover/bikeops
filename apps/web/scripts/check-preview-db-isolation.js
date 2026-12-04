#!/usr/bin/env node
/**
 * Block non-production Vercel builds unless their database is provably not
 * the production Supabase project.
 *
 * Runs before `prisma migrate deploy` (see scripts/prisma.js), so a Preview or
 * Development build that would migrate production stops before touching it.
 *
 * Fails closed. On a non-production Vercel build, every one of these must hold
 * or the build stops:
 *   - PRODUCTION_SUPABASE_PROJECT_REF is set (the ref is not secret);
 *   - DATABASE_URL and DIRECT_URL are both set;
 *   - a Supabase project ref can be read from each of them;
 *   - neither ref is the production ref.
 *
 * Production builds (VERCEL_ENV=production) are not checked here; see
 * check-production-env.js. Builds outside Vercel (no VERCEL / VERCEL_ENV) are
 * skipped, so local `npm run db:migrate` is unaffected. A Vercel build with no
 * VERCEL_ENV is treated as non-production.
 *
 * Emergency bypass: SKIP_PREVIEW_DB_ISOLATION=true. Never set it on a scope
 * whose database might be production.
 *
 * Output never includes a URL, user name or password — only project refs and
 * hosts, which are not secret.
 *
 * Usage: npm run db:check-isolation
 */
const { diagnosePair } = require("./db-url-diagnostics");

/**
 * The Supabase project ref of a connection string: from the pooler user name
 * (postgres.<ref>) or, failing that, a direct host (db.<ref>.supabase.co).
 */
function projectRefOf(raw, diagEntry) {
  if (diagEntry?.projectRef) return diagEntry.projectRef;
  try {
    const host = new URL(raw).hostname;
    const match = /^db\.([a-z0-9]+)\.supabase\.co$/i.exec(host);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function fail(message, exitOnFailure, extra = {}) {
  const full = [
    message,
    "",
    "This build is not production, so it must prove its database is not production before migrating.",
    "Fix in Vercel → bikeopsco → Settings → Environment Variables, on the scope this build uses:",
    "  - PRODUCTION_SUPABASE_PROJECT_REF = the production project ref;",
    "  - DATABASE_URL and DIRECT_URL = the staging (develop) Supabase project.",
    "See docs/staging-environment.md and DEPLOYMENT.md.",
  ].join("\n");
  if (exitOnFailure) {
    console.error(`Error: ${full}`);
    process.exit(1);
  }
  return { ok: false, error: full, ...extra };
}

function checkPreviewDbIsolation(options = {}) {
  const { exitOnFailure = false, env = process.env } = options;
  const vercelEnv = env.VERCEL_ENV?.trim();
  const onVercel = Boolean(env.VERCEL) || Boolean(vercelEnv);

  if (!onVercel) {
    return { ok: true, skipped: true, reason: "not a Vercel build" };
  }
  if (vercelEnv === "production") {
    return { ok: true, skipped: true, reason: "Vercel Production build" };
  }

  const scope = vercelEnv || "(VERCEL_ENV unset)";

  if (env.SKIP_PREVIEW_DB_ISOLATION?.trim().toLowerCase() === "true") {
    console.warn(
      `⚠ SKIP_PREVIEW_DB_ISOLATION=true — skipping the ${scope} database isolation check.`
    );
    return { ok: true, skipped: true, reason: "explicit bypass" };
  }

  const forbiddenRef = env.PRODUCTION_SUPABASE_PROJECT_REF?.trim();
  if (!forbiddenRef) {
    return fail(
      `PRODUCTION_SUPABASE_PROJECT_REF is not set on ${scope}, so this build cannot show its database is not production.`,
      exitOnFailure
    );
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  const directUrl = env.DIRECT_URL?.trim();
  if (!databaseUrl || !directUrl) {
    const missing = [!databaseUrl && "DATABASE_URL", !directUrl && "DIRECT_URL"]
      .filter(Boolean)
      .join(" and ");
    return fail(`${missing} not set on ${scope}.`, exitOnFailure);
  }

  const diag = diagnosePair(databaseUrl, directUrl);
  const refs = {
    DATABASE_URL: projectRefOf(databaseUrl, diag.database),
    DIRECT_URL: projectRefOf(directUrl, diag.direct),
  };

  for (const [name, ref] of Object.entries(refs)) {
    if (!ref) {
      return fail(
        `Could not read a Supabase project ref from ${name} (expected user postgres.<ref> or host db.<ref>.supabase.co).`,
        exitOnFailure
      );
    }
    if (ref === forbiddenRef) {
      return fail(
        `${name} on ${scope} points at the production Supabase project (${forbiddenRef}).`,
        exitOnFailure,
        { forbiddenRef, [name]: ref }
      );
    }
  }

  console.log(
    `✓ ${scope} DATABASE_URL (${refs.DATABASE_URL}) and DIRECT_URL (${refs.DIRECT_URL}) are not production (${forbiddenRef}).`
  );
  return { ok: true, previewRef: refs.DATABASE_URL, directRef: refs.DIRECT_URL, forbiddenRef };
}

if (require.main === module) {
  checkPreviewDbIsolation({ exitOnFailure: true });
}

module.exports = { checkPreviewDbIsolation };
