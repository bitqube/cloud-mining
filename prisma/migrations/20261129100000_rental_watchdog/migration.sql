-- AlterTable
ALTER TABLE "Rental" ADD COLUMN     "abandonedAt" TIMESTAMP(3),
ADD COLUMN     "idleSince" TIMESTAMP(3),
ADD COLUMN     "issueNotifiedAt" TIMESTAMP(3),
ADD COLUMN     "lastPortSwitchAt" TIMESTAMP(3),
ADD COLUMN     "recentMh" DECIMAL(24,6),
ADD COLUMN     "portsTried" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
ADD COLUMN     "replaceApproved" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "replacedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Slot" ADD COLUMN     "owedMinutes" INTEGER NOT NULL DEFAULT 0;

