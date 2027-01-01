import { GoogleAuth } from "google-auth-library";
import { parseServiceAccount } from "@/lib/guias/drive";
import { allocateArmadoCosts, armadoRowsFromValues, type ArmadoShare } from "@/lib/guias/armado-uld";

/** The private ACK Armado sheet of Andres, whose Registro tab holds the real BUP cost of each pallet. */
export const ACK_ARMADO_SHEET_ID = "1KIFd1tKcqm8k7ZVz7y1PheFdx-ICGe_gOXFO1rjAdDE";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";

export type ArmadoLoad = { shares: Map<string, ArmadoShare>; source: string; error: string | null };

async function sheetsToken(): Promise<string> {
  const account = parseServiceAccount(process.env.GOOGLE_DRIVE_SA_JSON);
  if (account) {
    // signDriveJwt is Drive-scoped. Sheets needs its own assertion.
    const { createSign } = await import("node:crypto");
    const now = Date.now();
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const claim = Buffer.from(
      JSON.stringify({
        iss: account.client_email,
        scope: SHEETS_SCOPE,
        aud: "https://oauth2.googleapis.com/token",
        iat: Math.floor(now / 1000),
        exp: Math.floor(now / 1000) + 3600,
      }),
    ).toString("base64url");
    const unsigned = `${header}.${claim}`;
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    const assertion = `${unsigned}.${signer.sign(account.private_key).toString("base64url")}`;
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    });
    if (!response.ok) throw new Error(`Sheets token HTTP ${response.status}`);
    const json = (await response.json()) as { access_token?: string };
    if (!json.access_token) throw new Error("Sheets token missing");
    return json.access_token;
  }
  const auth = new GoogleAuth({ scopes: [SHEETS_SCOPE] });
  const token = await auth.getAccessToken();
  if (!token) throw new Error("Sheets token missing");
  return token;
}

/**
 * Reads the real BUP costs from ACK Armado and splits a shared pallet by the chargeable weight of the AWBs.
 * When the sheet cannot be read, the map is empty and the summary flags those BUP costs as pending.
 */
export async function loadArmadoShares(weightOf: (awb: string) => number): Promise<ArmadoLoad> {
  const sheetId = process.env.ACK_ARMADO_SHEET_ID?.trim() || ACK_ARMADO_SHEET_ID;
  try {
    const token = await sheetsToken();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent("Registro!A:V")}`;
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`ACK Armado HTTP ${response.status}`);
    const json = (await response.json()) as { values?: string[][] };
    const rows = armadoRowsFromValues(json.values ?? []);
    return { shares: allocateArmadoCosts(rows, weightOf), source: "ACK Armado", error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : "ACK Armado no respondió";
    const short = /credential|Sheets token|HTTP 40[13]/i.test(message) ? "la hoja no está compartida con esta aplicación" : message;
    return { shares: new Map(), source: "ACK Armado (no leído)", error: short };
  }
}
