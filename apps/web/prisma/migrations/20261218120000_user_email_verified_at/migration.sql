-- Owners now reach their new shop before confirming their email. Every user
-- that exists today confirmed it at sign-up (or was added by a shop), so they
-- start out verified; only new self-serve sign-ups are created with NULL.
ALTER TABLE "User" ADD COLUMN "emailVerifiedAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;
UPDATE "User" SET "emailVerifiedAt" = "createdAt";
