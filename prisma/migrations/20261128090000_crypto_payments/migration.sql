-- BTC and ETH payments through NOWPayments.
ALTER TYPE "PaymentMethod" ADD VALUE 'BTC';
ALTER TYPE "PaymentMethod" ADD VALUE 'ETH';

ALTER TABLE "Payment" ADD COLUMN "payAddress" TEXT;
