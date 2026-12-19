/**
 * The name of an airline by its AWB prefix. The prefixes table has the short names (LATAM, Avianca), the Carriers have the
 * names that print on the AWB (SUNRISE AIR CARGO) and a booking email can bring its own. They are separate lists, so a name
 * is the first one found in that order: a carrier with the same prefix names an airline the prefixes table does not know.
 */
export function mergeAirlineNames(
  prefixes: Array<{ prefix: string; airline: string }>,
  carriers: Array<{ prefix: string | null; name: string }>,
  contacts: Array<{ prefix: string; airline: string }> = [],
): Map<string, string> {
  const names = new Map<string, string>();
  const put = (prefix: string | null, name: string) => {
    const key = (prefix ?? "").trim();
    const value = name.trim();
    if (key && value && !names.has(key)) names.set(key, value);
  };
  for (const row of prefixes) put(row.prefix, row.airline);
  for (const row of [...carriers].sort((a, b) => a.name.localeCompare(b.name))) put(row.prefix, row.name);
  for (const row of contacts) put(row.prefix, row.airline);
  return names;
}
