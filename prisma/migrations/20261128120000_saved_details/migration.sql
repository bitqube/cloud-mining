-- CreateTable
CREATE TABLE "SavedAddress" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "coinId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "label" TEXT,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SavedAddress_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SavedPool" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "coinId" TEXT NOT NULL,
    "label" TEXT,
    "host" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "poolUser" TEXT NOT NULL,
    "poolPass" TEXT NOT NULL DEFAULT 'x',
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SavedPool_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SavedAddress_userId_coinId_idx" ON "SavedAddress"("userId", "coinId");

-- CreateIndex
CREATE UNIQUE INDEX "SavedAddress_userId_coinId_address_key" ON "SavedAddress"("userId", "coinId", "address");

-- CreateIndex
CREATE INDEX "SavedPool_userId_coinId_idx" ON "SavedPool"("userId", "coinId");

-- CreateIndex
CREATE UNIQUE INDEX "SavedPool_userId_coinId_host_port_poolUser_key" ON "SavedPool"("userId", "coinId", "host", "port", "poolUser");

-- AddForeignKey
ALTER TABLE "SavedAddress" ADD CONSTRAINT "SavedAddress_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedPool" ADD CONSTRAINT "SavedPool_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Carry over what customers already used: past orders' payout addresses and pools, the
-- last address per coin (User.payoutAddresses) and the legacy BTQ address.
INSERT INTO "SavedAddress" ("id", "userId", "coinId", "address", "lastUsedAt", "createdAt")
SELECT 'c' || substr(md5(random()::text || a."userId" || a."coinId" || a."address"), 1, 24), a."userId", a."coinId", a."address", max(a."at"), min(a."at")
FROM (
  SELECT "userId", "coinId", "btqAddress" AS "address", "createdAt" AS "at" FROM "Order" WHERE "btqAddress" <> '' AND "poolHost" IS NULL
  UNION ALL
  SELECT u."id", j.key, j.value, CURRENT_TIMESTAMP FROM "User" u, jsonb_each_text(u."payoutAddresses"::jsonb) j WHERE j.value <> ''
  UNION ALL
  SELECT "id", 'BTQ', "btqAddress", "createdAt" FROM "User" WHERE "btqAddress" IS NOT NULL AND "btqAddress" <> ''
) a
GROUP BY a."userId", a."coinId", a."address";

INSERT INTO "SavedPool" ("id", "userId", "coinId", "host", "port", "poolUser", "poolPass", "lastUsedAt", "createdAt")
SELECT 'c' || substr(md5(random()::text || "userId" || "poolHost" || "poolUser"), 1, 24), "userId", "coinId", "poolHost", "poolPort", "poolUser", max(coalesce("poolPass", 'x')), max("createdAt"), min("createdAt")
FROM "Order"
WHERE "poolHost" IS NOT NULL AND "poolPort" IS NOT NULL AND "poolUser" IS NOT NULL
GROUP BY "userId", "coinId", "poolHost", "poolPort", "poolUser";
