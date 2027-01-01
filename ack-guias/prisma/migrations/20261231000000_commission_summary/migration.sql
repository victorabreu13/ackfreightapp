-- Commissions summary: optional claim and real trip costs, client payments, and the audit of a commission payout.
-- Existing rows stay as they are. New columns are nullable or have a default.

ALTER TABLE "AcctShipment" ADD COLUMN "airlineClaimOpen" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AcctShipment" ADD COLUMN "airlineClaimNote" TEXT;
ALTER TABLE "AcctShipment" ADD COLUMN "tripPickupCost" DOUBLE PRECISION;
ALTER TABLE "AcctShipment" ADD COLUMN "tripTransferCost" DOUBLE PRECISION;

ALTER TABLE "AcctSplit" ADD COLUMN "paidRef" TEXT;
ALTER TABLE "AcctSplit" ADD COLUMN "payoutId" TEXT;

CREATE TABLE "ClientPayment" (
    "id" TEXT NOT NULL,
    "paidOn" DATE NOT NULL,
    "client" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "reference" TEXT,
    "invoices" TEXT NOT NULL,
    "note" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientPayment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CommissionPayout" (
    "id" TEXT NOT NULL,
    "paidOn" DATE NOT NULL,
    "reference" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "preparedBy" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommissionPayout_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CommissionPayoutLine" (
    "id" TEXT NOT NULL,
    "payoutId" TEXT NOT NULL,
    "splitId" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "awb" TEXT NOT NULL,
    "payee" TEXT NOT NULL,
    "pct" DOUBLE PRECISION NOT NULL,
    "profit" DOUBLE PRECISION NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "CommissionPayoutLine_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ClientPayment_paidOn_idx" ON "ClientPayment"("paidOn");
CREATE INDEX "ClientPayment_client_idx" ON "ClientPayment"("client");
CREATE INDEX "CommissionPayout_paidOn_idx" ON "CommissionPayout"("paidOn");
CREATE INDEX "CommissionPayoutLine_payoutId_idx" ON "CommissionPayoutLine"("payoutId");
CREATE INDEX "CommissionPayoutLine_splitId_idx" ON "CommissionPayoutLine"("splitId");
CREATE INDEX "AcctSplit_payoutId_idx" ON "AcctSplit"("payoutId");

ALTER TABLE "AcctSplit" ADD CONSTRAINT "AcctSplit_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "CommissionPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CommissionPayoutLine" ADD CONSTRAINT "CommissionPayoutLine_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "CommissionPayout"("id") ON DELETE CASCADE ON UPDATE CASCADE;
