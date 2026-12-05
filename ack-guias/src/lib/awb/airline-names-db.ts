import { mergeAirlineNames } from "@/lib/awb/airline-names";
import { prisma } from "@/lib/db";

/** The name of every airline the app knows by prefix: the prefixes table, the Carriers and the booking emails. */
export async function loadAirlineNames(): Promise<Map<string, string>> {
  const [prefixes, carriers, contacts] = await Promise.all([
    prisma.airlinePrefix.findMany({ select: { prefix: true, airline: true } }),
    prisma.carrier.findMany({ where: { prefix: { not: null } }, select: { prefix: true, name: true } }),
    prisma.airlineBookingContact.findMany({ select: { prefix: true, airline: true } }),
  ]);
  return mergeAirlineNames(prefixes, carriers, contacts);
}
