-- A coin whose customers must mine on their own pool account (e.g. Bitcoin: pools pay
-- registered accounts, and thresholds are far above what a short contract earns).
ALTER TABLE "Coin" ADD COLUMN "ownPoolRequired" BOOLEAN NOT NULL DEFAULT false;
