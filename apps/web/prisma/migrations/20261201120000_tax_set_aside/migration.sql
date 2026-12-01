-- AlterTable
ALTER TABLE "AppSettings" ADD COLUMN "incomeTaxSetAsidePercent" DECIMAL(5,2),
ADD COLUMN "incomeTaxSetAsideStartsAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "TaxSetAsideDeposit" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "depositedOn" DATE NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaxSetAsideDeposit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TaxSetAsideDeposit_shopId_depositedOn_idx" ON "TaxSetAsideDeposit"("shopId", "depositedOn");

-- AddForeignKey
ALTER TABLE "TaxSetAsideDeposit" ADD CONSTRAINT "TaxSetAsideDeposit_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Turn the set-aside on for Basement Bike Mechanic (bbm) only, at 25%, counting
-- payments from midnight Dec 1, 2026 in the shop's own timezone. A no-op where
-- there is no bbm shop.
INSERT INTO "AppSettings" ("id", "shopId", "incomeTaxSetAsidePercent", "incomeTaxSetAsideStartsAt", "updatedAt")
SELECT
    'appsettings_' || s."id",
    s."id",
    25,
    ('2026-12-01 00:00:00'::timestamp AT TIME ZONE COALESCE(a."timezone", 'America/New_York')) AT TIME ZONE 'UTC',
    CURRENT_TIMESTAMP
FROM "Shop" s
LEFT JOIN "AppSettings" a ON a."shopId" = s."id"
WHERE s."subdomain" = 'bbm'
ON CONFLICT ("shopId") DO UPDATE SET
    "incomeTaxSetAsidePercent" = EXCLUDED."incomeTaxSetAsidePercent",
    "incomeTaxSetAsideStartsAt" = EXCLUDED."incomeTaxSetAsideStartsAt",
    "updatedAt" = CURRENT_TIMESTAMP;
