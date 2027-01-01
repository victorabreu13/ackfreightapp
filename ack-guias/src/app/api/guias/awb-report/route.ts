import { NextResponse } from "next/server";
import { canReadGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { awbReportFiltersFrom, filterAwbReport, totalsOfReport } from "@/lib/guias/awb-report";
import { loadAwbReportRows } from "@/lib/guias/awb-report-data";
import { awbReportWorkbook } from "@/lib/guias/awb-report-excel";
import { renderAwbReportPdf } from "@/lib/guias/awb-report-pdf";
import { loadCompany } from "@/lib/guias/company";
import { companyLogo } from "@/lib/guias/corte";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

/** The AWB report as PDF or Excel, with the same filters as the screen. */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !canReadGuias(user)) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const url = new URL(request.url);
  const params = Object.fromEntries(url.searchParams.entries());
  const format = params.format === "excel" ? "excel" : params.format === "pdf" ? "pdf" : "";
  if (!format) return NextResponse.json({ error: "Choose PDF or Excel." }, { status: 400 });
  const filters = awbReportFiltersFrom(params, today());
  const rows = filterAwbReport(await loadAwbReportRows(), filters);
  const totals = totalsOfReport(rows);
  const period = `${filters.from} to ${filters.to}`;
  if (format === "excel") {
    const file = await awbReportWorkbook(rows, totals, filters);
    return new NextResponse(new Uint8Array(file), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="ACK AWB report ${period}.xlsx"`,
        "Cache-Control": "private, no-store",
      },
    });
  }
  const company = await loadCompany("ack");
  const pdf = await renderAwbReportPdf({
    filters,
    rows,
    totals,
    company: {
      name: company.letterheadName || company.brandName || "ACK TEAM LLC",
      address: company.address,
      phone: company.phone,
      email: company.opsEmail,
      logo: companyLogo(company),
    },
  });
  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="ACK AWB report ${period}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}
