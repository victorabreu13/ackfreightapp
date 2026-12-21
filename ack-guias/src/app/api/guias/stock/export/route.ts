import { NextResponse } from "next/server";
import { canManageGuias } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { loadAirlineNames } from "@/lib/awb/airline-names-db";
import { STOCK_STATUS_LABEL } from "@/lib/awb/booking";
import { stockWorkbook } from "@/lib/awb/stock-export";
import { prisma } from "@/lib/db";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

/** The available AWB numbers of ACK as an Excel file: all of them, one airline (prefix), or only the ids that were ticked. */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !canManageGuias(user)) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const url = new URL(request.url);
  const prefix = (url.searchParams.get("prefix") ?? "").replace(/\D/g, "").slice(0, 3);
  const ids = (url.searchParams.get("ids") ?? "").split(",").map((id) => id.trim()).filter(Boolean).slice(0, 2000);
  const [rows, airlineOf] = await Promise.all([
    prisma.awbStockNumber.findMany({
      where: { agentKey: "ack", status: "available", ...(prefix ? { prefix } : {}), ...(ids.length ? { id: { in: ids } } : {}) },
      orderBy: [{ prefix: "asc" }, { serial: "asc" }],
      select: { awb: true, prefix: true, status: true },
    }),
    loadAirlineNames(),
  ]);
  const file = await stockWorkbook(rows, airlineOf, STOCK_STATUS_LABEL);
  const scope = ids.length ? "ticked" : prefix ? `${prefix}` : "all";
  return new NextResponse(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="ACK available AWB stock ${scope} ${today()}.xlsx"`,
      "Cache-Control": "private, no-store",
    },
  });
}
