import { NextResponse } from "next/server";
import { canViewFinance } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { commissionSummaryFiltersFrom } from "@/lib/guias/commission-summary";
import { loadCommissionSummary } from "@/lib/guias/commission-summary-data";
import { commissionSummaryWorkbook } from "@/lib/guias/commission-summary-excel";
import { renderCommissionSummaryPdf } from "@/lib/guias/commission-summary-pdf";
import { loadCompany } from "@/lib/guias/company";
import { companyLogo } from "@/lib/guias/corte";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

/** The commissions summary as PDF or Excel, with the same range as the screen. */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !canViewFinance(user)) return NextResponse.json({ error: "Inicie sesión." }, { status: 401 });
  const url = new URL(request.url);
  const params = Object.fromEntries(url.searchParams.entries());
  const format = params.format === "excel" ? "excel" : params.format === "pdf" ? "pdf" : "";
  if (!format) return NextResponse.json({ error: "Elija PDF o Excel." }, { status: 400 });
  const filters = commissionSummaryFiltersFrom(params, today());
  const summary = await loadCommissionSummary(filters);
  const preparedBy = user.name || user.email;
  const preparedOn = today();
  const source = `ACK Guías, ${summary.armadoSource}, QuickBooks`;
  const period = summary.periodLabel.replace(/\s+/g, " ");
  if (format === "excel") {
    const file = await commissionSummaryWorkbook({ summary, preparedBy, preparedOn, source });
    return new NextResponse(new Uint8Array(file), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="ACK Resumen de Comisiones ${period}.xlsx"`,
        "Cache-Control": "private, no-store",
      },
    });
  }
  const company = await loadCompany("ack");
  const pdf = await renderCommissionSummaryPdf({
    summary,
    preparedBy,
    preparedOn,
    source,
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
      "Content-Disposition": `attachment; filename="ACK Resumen de Comisiones ${period}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}
