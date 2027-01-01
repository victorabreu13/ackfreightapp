import Link from "next/link";
import { redirect } from "next/navigation";
import { GuiaEyebrow } from "@/components/guia-eyebrow";
import { Button } from "@/components/ui/button";
import { canViewFinance } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { importSalesByCustomer } from "@/server/qb-import-actions";

function one(params: Record<string, string | string[] | undefined>, key: string) {
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

export default async function ImportQuickBooksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getSessionUser();
  if (!user) return null;
  if (!canViewFinance(user)) redirect("/guias?error=The%20accounting%20is%20only%20for%20the%20accounting");
  const params = await searchParams;
  const notice = one(params, "notice");
  const error = one(params, "error");

  return (
    <div className="space-y-6">
      <div>
        <GuiaEyebrow />
        <h1 className="font-display text-4xl">Importar facturas de QuickBooks</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
          Suba el reporte Sales by Customer Detail de QuickBooks en Excel o CSV. La app cruza cada factura por número de factura o por el AWB que aparece en el memo o la descripción, y guarda las líneas y el total. Las filas que no cruzan se listan para revisarlas.
        </p>
        <p className="mt-2 text-sm">
          <Link href="/guias/invoices" className="underline-offset-2 hover:underline">
            Volver a facturas
          </Link>
        </p>
      </div>
      {notice ? <p className="rounded-md bg-secondary px-3 py-2 text-sm">{notice}</p> : null}
      {error ? <p className="rounded-md bg-[#fff1e4] px-3 py-2 text-sm text-stuck">{error}</p> : null}
      <form action={importSalesByCustomer} className="space-y-3 rounded-lg border border-border bg-card p-4">
        <label className="block space-y-1 text-sm">
          Archivo de QuickBooks
          <input name="file" type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" required className="block text-sm" />
        </label>
        <Button type="submit">Importar y cruzar</Button>
      </form>
    </div>
  );
}
