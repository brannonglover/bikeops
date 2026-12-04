const test = require("node:test");
const assert = require("node:assert/strict");
const { checkPreviewDbIsolation } = require("./check-preview-db-isolation");

const PROD = "prodprodprodprodprod";
const STAGING = "stagestagestagestage";
const SECRET = "s3cretPassw0rd";
const pooler = (ref, port = 6543) =>
  `postgresql://postgres.${ref}:${SECRET}@aws-1-us-west-2.pooler.supabase.com:${port}/postgres?pgbouncer=true`;
const session = (ref) =>
  `postgresql://postgres.${ref}:${SECRET}@aws-1-us-west-2.pooler.supabase.com:5432/postgres`;

const preview = (overrides = {}) => ({
  VERCEL: "1",
  VERCEL_ENV: "preview",
  PRODUCTION_SUPABASE_PROJECT_REF: PROD,
  DATABASE_URL: pooler(STAGING),
  DIRECT_URL: session(STAGING),
  ...overrides,
});

const run = (env) => {
  const errors = [];
  const original = console.log;
  console.log = () => {};
  try {
    const result = checkPreviewDbIsolation({ env });
    if (result.error) errors.push(result.error);
    return { result, errors };
  } finally {
    console.log = original;
  }
};

test("skips builds outside Vercel", () => {
  const { result } = run({ DATABASE_URL: pooler(PROD), DIRECT_URL: session(PROD) });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
});

test("leaves Production builds to check-production-env", () => {
  const { result } = run({
    VERCEL: "1",
    VERCEL_ENV: "production",
    PRODUCTION_SUPABASE_PROJECT_REF: PROD,
    DATABASE_URL: pooler(PROD),
    DIRECT_URL: session(PROD),
  });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
});

test("Production with no ref set on its scope still passes", () => {
  const { result } = run({
    VERCEL: "1",
    VERCEL_ENV: "production",
    DATABASE_URL: pooler(PROD),
    DIRECT_URL: session(PROD),
  });
  assert.equal(result.ok, true);
});

test("passes a Preview build on the staging project", () => {
  const { result } = run(preview());
  assert.equal(result.ok, true);
  assert.equal(result.skipped, undefined);
  assert.equal(result.previewRef, STAGING);
});

test("fails when the production ref is not set", () => {
  const { result } = run(preview({ PRODUCTION_SUPABASE_PROJECT_REF: "" }));
  assert.equal(result.ok, false);
});

test("fails when DATABASE_URL is missing", () => {
  const { result } = run(preview({ DATABASE_URL: undefined }));
  assert.equal(result.ok, false);
});

test("fails when DIRECT_URL is missing", () => {
  const { result } = run(preview({ DIRECT_URL: undefined }));
  assert.equal(result.ok, false);
});

test("fails when DATABASE_URL is production", () => {
  const { result } = run(preview({ DATABASE_URL: pooler(PROD) }));
  assert.equal(result.ok, false);
});

test("fails when only DIRECT_URL is production", () => {
  const { result } = run(preview({ DIRECT_URL: session(PROD) }));
  assert.equal(result.ok, false);
});

test("fails when no ref can be read", () => {
  const { result } = run(
    preview({
      DATABASE_URL: `postgresql://postgres:${SECRET}@example.com:5432/postgres`,
      DIRECT_URL: `postgresql://postgres:${SECRET}@example.com:5432/postgres`,
    })
  );
  assert.equal(result.ok, false);
});

test("reads the ref from a direct db.<ref>.supabase.co host", () => {
  const direct = `postgresql://postgres:${SECRET}@db.${STAGING}.supabase.co:5432/postgres`;
  const { result } = run(preview({ DATABASE_URL: direct, DIRECT_URL: direct }));
  assert.equal(result.ok, true);
});

test("refuses a production direct host", () => {
  const direct = `postgresql://postgres:${SECRET}@db.${PROD}.supabase.co:5432/postgres`;
  const { result } = run(preview({ DATABASE_URL: direct, DIRECT_URL: direct }));
  assert.equal(result.ok, false);
});

test("checks Development builds too", () => {
  const { result } = run(preview({ VERCEL_ENV: "development", PRODUCTION_SUPABASE_PROJECT_REF: "" }));
  assert.equal(result.ok, false);
});

test("treats a Vercel build with no VERCEL_ENV as non-production", () => {
  const { result } = run(preview({ VERCEL_ENV: undefined, DATABASE_URL: pooler(PROD) }));
  assert.equal(result.ok, false);
});

test("honours the explicit bypass", () => {
  const original = console.warn;
  console.warn = () => {};
  try {
    const { result } = run(preview({ SKIP_PREVIEW_DB_ISOLATION: "true", DATABASE_URL: pooler(PROD) }));
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
  } finally {
    console.warn = original;
  }
});

test("never puts a password or URL in its messages", () => {
  for (const env of [
    preview({ DATABASE_URL: pooler(PROD) }),
    preview({ DIRECT_URL: session(PROD) }),
    preview({ PRODUCTION_SUPABASE_PROJECT_REF: "" }),
    preview({ DATABASE_URL: `postgresql://postgres:${SECRET}@example.com/postgres` }),
  ]) {
    const { errors } = run(env);
    assert.equal(errors.length, 1);
    assert.ok(!errors[0].includes(SECRET));
    assert.ok(!errors[0].includes("postgresql://"));
  }
});
