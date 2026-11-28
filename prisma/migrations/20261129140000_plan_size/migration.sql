-- AlterTable
ALTER TABLE "Plan" ADD COLUMN     "size" INTEGER NOT NULL DEFAULT 1;


-- Whole-rig packages already named after their hashrate ("2 GH/s", "5GH") get that size.
UPDATE "Plan" SET "size" = LEAST(1000, GREATEST(1, (substring("name" from '^\s*(\d{1,4})\s*[Gg][Hh]'))::int))
WHERE "sharePct" >= 100 AND "name" ~ '^\s*\d{1,4}\s*[Gg][Hh]';
