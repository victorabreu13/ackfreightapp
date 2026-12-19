-- The stock number held by a booking line.
ALTER TABLE "AwbStockNumber" ADD COLUMN "bookingLineId" TEXT;

-- CreateTable
CREATE TABLE "AirlineBookingContact" (
    "id" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "airline" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AirlineBookingContact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AwbBooking" (
    "id" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "airline" TEXT NOT NULL,
    "requestedById" TEXT,
    "requestedBy" TEXT NOT NULL,
    "requestedEmail" TEXT NOT NULL,
    "toEmails" TEXT NOT NULL,
    "notes" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AwbBooking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AwbBookingLine" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "pieces" INTEGER,
    "kgs" DOUBLE PRECISION NOT NULL,
    "rateRequested" DOUBLE PRECISION,
    "shipDate" DATE,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AwbBookingLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AirlineBookingContact_prefix_email_key" ON "AirlineBookingContact"("prefix", "email");

-- CreateIndex
CREATE INDEX "AirlineBookingContact_prefix_idx" ON "AirlineBookingContact"("prefix");

-- CreateIndex
CREATE INDEX "AwbBooking_createdAt_idx" ON "AwbBooking"("createdAt");

-- CreateIndex
CREATE INDEX "AwbBooking_prefix_idx" ON "AwbBooking"("prefix");

-- CreateIndex
CREATE INDEX "AwbBookingLine_bookingId_idx" ON "AwbBookingLine"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "AwbStockNumber_bookingLineId_key" ON "AwbStockNumber"("bookingLineId");

-- AddForeignKey
ALTER TABLE "AwbBookingLine" ADD CONSTRAINT "AwbBookingLine_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "AwbBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AwbStockNumber" ADD CONSTRAINT "AwbStockNumber_bookingLineId_fkey" FOREIGN KEY ("bookingLineId") REFERENCES "AwbBookingLine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
