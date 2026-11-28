-- AlterTable
ALTER TABLE "EmailOtp" ADD COLUMN     "needEmail" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "needTotp" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "loginSecondStep" TEXT NOT NULL DEFAULT 'EMAIL';


-- Customers who had already turned the authenticator on keep being asked for it.
UPDATE "User" SET "loginSecondStep" = 'BOTH' WHERE "totpEnabledAt" IS NOT NULL;
