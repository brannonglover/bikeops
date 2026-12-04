-- CreateTable
CREATE TABLE "CallTrace" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "traceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "direction" TEXT,
    "platform" TEXT NOT NULL,
    "osVersion" TEXT,
    "appVersion" TEXT,
    "callId" TEXT,
    "callSid" TEXT,
    "twilioParentCallSid" TEXT,
    "twilioChildCallSid" TEXT,
    "callkitUuid" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "endReason" TEXT,
    "finalAudioHealth" TEXT,
    "finalAudioReason" TEXT,
    "worstAudioHealth" TEXT,
    "worstAudioReason" TEXT,
    "inboundMedia" TEXT,
    "outboundMedia" TEXT,
    "eventCount" INTEGER NOT NULL,
    "events" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CallTrace_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CallTrace_shopId_traceId_key" ON "CallTrace"("shopId", "traceId");

-- CreateIndex
CREATE INDEX "CallTrace_shopId_startedAt_idx" ON "CallTrace"("shopId", "startedAt");

-- CreateIndex
CREATE INDEX "CallTrace_shopId_callId_idx" ON "CallTrace"("shopId", "callId");

-- CreateIndex
CREATE INDEX "CallTrace_shopId_callSid_idx" ON "CallTrace"("shopId", "callSid");

-- AddForeignKey
ALTER TABLE "CallTrace" ADD CONSTRAINT "CallTrace_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE CASCADE ON UPDATE CASCADE;
