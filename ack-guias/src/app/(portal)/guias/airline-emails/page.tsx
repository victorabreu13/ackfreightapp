import { redirect } from "next/navigation";

/** The booking emails of the airlines are now in each carrier. This keeps the old link working. */
export default function AirlineEmailsPage() {
  redirect("/guias/carriers");
}
