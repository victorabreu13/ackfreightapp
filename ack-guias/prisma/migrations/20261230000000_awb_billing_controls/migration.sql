-- New billing fields are optional so existing AWBs, invoices and pickups stay as they are.

ALTER TABLE "AirWaybillDocument" ADD COLUMN "issuedAt" TIMESTAMP(3);
ALTER TABLE "AirWaybillDocument" ADD COLUMN "bookedBy" TEXT;
ALTER TABLE "AirWaybillDocument" ADD COLUMN "dgSpotRate" DOUBLE PRECISION;
ALTER TABLE "AirWaybillDocument" ADD COLUMN "unFee" DOUBLE PRECISION;
ALTER TABLE "AirWaybillDocument" ADD COLUMN "qboChargeableWeight" DOUBLE PRECISION;
ALTER TABLE "AirWaybillDocument" ADD COLUMN "chwChangedAfterInvoice" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AirWaybillDocument" ADD COLUMN "airlineInvoiceTotal" DOUBLE PRECISION;

ALTER TABLE "AcctClient" ADD COLUMN "paymentTerms" TEXT;
ALTER TABLE "AcctClient" ADD COLUMN "paymentTermsDays" INTEGER;
ALTER TABLE "AcctClient" ADD COLUMN "invoiceGrouping" TEXT NOT NULL DEFAULT 'one';

-- IVI Logistics is billed one invoice per AWB.
UPDATE "AcctClient" SET "invoiceGrouping" = 'one' WHERE UPPER("name") LIKE '%IVI%';

ALTER TABLE "AcctShipment" ADD COLUMN "airlineInvoiceTotal" DOUBLE PRECISION;

ALTER TABLE "PickupRequest" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'open';
ALTER TABLE "PickupRequest" ADD COLUMN "cancelledAt" TIMESTAMP(3);
ALTER TABLE "PickupRequest" ADD COLUMN "wfsReceiptRef" TEXT;
ALTER TABLE "PickupRequest" ADD COLUMN "driverInvoiceRef" TEXT;

CREATE TABLE "InvoiceAwb" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "guiaId" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "awb" TEXT NOT NULL,

    CONSTRAINT "InvoiceAwb_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InvoiceAwb_guiaId_key" ON "InvoiceAwb"("guiaId");
CREATE UNIQUE INDEX "InvoiceAwb_shipmentId_key" ON "InvoiceAwb"("shipmentId");
CREATE INDEX "InvoiceAwb_invoiceId_idx" ON "InvoiceAwb"("invoiceId");
CREATE INDEX "Invoice_client_status_idx" ON "Invoice"("client", "status");

ALTER TABLE "InvoiceAwb" ADD CONSTRAINT "InvoiceAwb_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Company defaults for new issues. Existing shipments keep the amounts they already have.
INSERT INTO "AcctSetting" ("key", "value", "updatedAt") VALUES ('aesFee', 35, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "AcctSetting" ("key", "value", "updatedAt") VALUES ('defaultAwbFee', 50, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "AcctSetting" ("key", "value", "updatedAt") VALUES ('unFee', 100, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
