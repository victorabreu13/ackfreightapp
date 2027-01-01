import assert from "node:assert/strict";
import test from "node:test";
import {
  AES_FEE,
  DEFAULT_AWB_FEE,
  UN_FEE,
  aesAmount,
  awbFeeAmount,
  chwDiffers,
  clientIsUnconfirmed,
  invoiceGroupingOf,
  issueBlockReason,
  issuedWithoutInvoice,
  overdueUninvoiced,
  paymentStatus,
  pickupNeedsBillingReview,
  pickupStatusLabel,
  unFeeAmount,
} from "@/lib/guias/billing-rules";

test("Por confirmar and a blank client cannot be issued, and a booking name is required", () => {
  assert.equal(clientIsUnconfirmed("Por confirmar"), true);
  assert.equal(clientIsUnconfirmed("PACIFIKO"), false);
  assert.match(issueBlockReason({ client: "Por confirmar", bookedBy: "Ana", dg: false, unNumbers: "", dgSpotRate: null, hasRate: true }) ?? "", /Por confirmar/);
  assert.match(issueBlockReason({ client: "PACIFIKO", bookedBy: "", dg: false, unNumbers: "", dgSpotRate: null, hasRate: true }) ?? "", /booking/);
  assert.equal(issueBlockReason({ client: "PACIFIKO", bookedBy: "Ana", dg: false, unNumbers: "", dgSpotRate: null, hasRate: true }), null);
});

test("DG needs a UN number and a confirmed SPOT rate, and does not use the contract rate check alone", () => {
  assert.match(issueBlockReason({ client: "PACIFIKO", bookedBy: "Ana", dg: true, unNumbers: "", dgSpotRate: 2.1, hasRate: true }) ?? "", /UN/);
  assert.match(issueBlockReason({ client: "PACIFIKO", bookedBy: "Ana", dg: true, unNumbers: "UN3481", dgSpotRate: null, hasRate: true }) ?? "", /SPOT/);
  assert.equal(issueBlockReason({ client: "PACIFIKO", bookedBy: "Ana", dg: true, unNumbers: "UN3481", dgSpotRate: 2.4, hasRate: false }), null);
});

test("AES is 35 when the AWB has an ITN, and the AWB fee falls back to the company default", () => {
  assert.equal(AES_FEE, 35);
  assert.equal(DEFAULT_AWB_FEE, 50);
  assert.equal(UN_FEE, 100);
  assert.equal(aesAmount("X2026"), AES_FEE);
  assert.equal(aesAmount(""), 0);
  assert.equal(awbFeeAmount(45, 10), 45);
  assert.equal(awbFeeAmount(0, 25), 25);
  assert.equal(awbFeeAmount(0), 50);
  assert.equal(unFeeAmount(true, null, 40), 40);
  assert.equal(unFeeAmount(true, null), 100);
  assert.equal(unFeeAmount(false, 40, 40), 0);
});

test("IVI is always one AWB per invoice, and other clients can keep several", () => {
  assert.equal(invoiceGroupingOf("IVI Logistics", "several"), "one");
  assert.equal(invoiceGroupingOf("PACIFIKO", "several"), "several");
  assert.equal(invoiceGroupingOf("PACIFIKO", "one"), "one");
});

test("issued without invoice, the 24 hour mark, CHW differences and payment status", () => {
  assert.equal(issuedWithoutInvoice({ status: "issued" }), true);
  assert.equal(issuedWithoutInvoice({ status: "issued", invoiceNumber: "3001" }), false);
  const issued = new Date("2026-12-01T00:00:00Z");
  assert.equal(overdueUninvoiced(issued, null, new Date("2026-12-01T12:00:00Z")), false);
  assert.equal(overdueUninvoiced(issued, null, new Date("2026-12-02T00:00:00Z")), true);
  assert.equal(chwDiffers(100, 100), false);
  assert.equal(chwDiffers(100, 104), true);
  assert.equal(paymentStatus({ status: "draft", invoiced: false, paid: false }), "Draft");
  assert.equal(paymentStatus({ status: "issued", invoiced: true, paid: true }), "Pagada");
});

test("a cancelled pickup with a warehouse receipt, a WFS receipt or a driver invoice is marked for billing review", () => {
  assert.equal(pickupNeedsBillingReview({ status: "cancelled", receiptCount: 1 }), true);
  assert.equal(pickupNeedsBillingReview({ status: "cancelled", receiptCount: 0, wfsReceiptRef: "WFS-9" }), true);
  assert.equal(pickupNeedsBillingReview({ status: "cancelled", receiptCount: 0 }), false);
  assert.equal(pickupStatusLabel({ status: "cancelled", receiptCount: 0, driverInvoiceRef: "DRV-1" }), "Servicio realizado - revisar facturación");
});
