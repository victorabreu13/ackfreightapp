-- Line-by-line invoices, client route rates, flat pickup and transfer, and real BUP / QuickBooks totals.
-- Existing shipments keep their numbers. The freight already stored becomes the air-freight line of the invoice
-- the next time the guía is opened or the commissions are loaded. Commissions stay Pendiente until the real costs
-- are confirmed: the old costs were estimates, and a missing cost is never treated as zero.

ALTER TABLE "AcctClient" ADD COLUMN "pickupMode" TEXT NOT NULL DEFAULT 'per_kg';
ALTER TABLE "AcctClient" ADD COLUMN "pickupFlat" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "AcctClient" ADD COLUMN "transferMode" TEXT NOT NULL DEFAULT 'per_kg';
ALTER TABLE "AcctClient" ADD COLUMN "transferFlat" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "AcctShipment" ADD COLUMN "bupCostManual" DOUBLE PRECISION;
ALTER TABLE "AcctShipment" ADD COLUMN "qbInvoiceTotal" DOUBLE PRECISION;
ALTER TABLE "AcctShipment" ADD COLUMN "qbInvoiceSource" TEXT;

ALTER TABLE "Invoice" ADD COLUMN "qboDocNumber" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'app';

CREATE TABLE "ClientRouteRate" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "agentKey" TEXT NOT NULL DEFAULT 'ack',
    "origin" TEXT NOT NULL,
    "dest" TEXT NOT NULL,
    "ratePerKg" DOUBLE PRECISION NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedBy" TEXT,

    CONSTRAINT "ClientRouteRate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ClientRouteRate_clientId_origin_dest_key" ON "ClientRouteRate"("clientId", "origin", "dest");
CREATE INDEX "ClientRouteRate_agentKey_idx" ON "ClientRouteRate"("agentKey");

ALTER TABLE "ClientRouteRate" ADD CONSTRAINT "ClientRouteRate_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "AcctClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ClientRouteRate" ADD CONSTRAINT "ClientRouteRate_agentKey_fkey" FOREIGN KEY ("agentKey") REFERENCES "IssuingAgent"("key") ON DELETE CASCADE ON UPDATE CASCADE;

-- Pacifiko is billed a flat pickup and transfer, handling at $0.20 per kilo, and the AWB fee. The MIA-GUA rate is $1.58.
UPDATE "AcctClient"
SET "pickupMode" = 'flat',
    "pickupFlat" = 75,
    "transferMode" = 'flat',
    "transferFlat" = 75,
    "handlingPerKg" = 0.20,
    "awbFee" = CASE WHEN "awbFee" > 0 THEN "awbFee" ELSE 50 END,
    "chargeBasis" = 'gross'
WHERE UPPER("name") LIKE 'PACIFIKO%';

INSERT INTO "ClientRouteRate" ("id", "clientId", "agentKey", "origin", "dest", "ratePerKg", "updatedAt", "updatedBy")
SELECT 'pacifiko-mia-gua-' || "id", "id", 'ack', 'MIA', 'GUA', 1.58, CURRENT_TIMESTAMP, 'migration'
FROM "AcctClient"
WHERE UPPER("name") LIKE 'PACIFIKO%'
ON CONFLICT ("clientId", "origin", "dest") DO NOTHING;

UPDATE "ClientAgreedRate"
SET "ratePerKg" = 1.58, "updatedAt" = CURRENT_TIMESTAMP, "updatedBy" = 'migration'
WHERE "guiaClientId" IN (
  SELECT "guiaClientId" FROM "AcctClient" WHERE UPPER("name") LIKE 'PACIFIKO%' AND "guiaClientId" IS NOT NULL
);
