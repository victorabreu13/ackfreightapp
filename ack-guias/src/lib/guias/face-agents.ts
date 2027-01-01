/**
 * The other companies that can print in the "Issuing Carrier's Agent" box of an AWB. ACK TEAM LLC is the default and is not
 * listed: an AWB with nothing picked prints it. This changes the box only. The AWB stays an ACK AWB everywhere else.
 */
export type FaceAgent = {
  /** Saved on the AWB. */
  key: string;
  name: string;
  /** The address, one entry per printed line. */
  lines: string[];
  /** The line under the address. */
  contact: string;
};

export const FACE_AGENTS: FaceAgent[] = [
  {
    key: "kope",
    name: "KOPE LOGISTICS INC.",
    lines: ["6550 NW 97TH AVE, SUITE 220, DORAL, FL 33178,", "UNITED STATES"],
    contact: "Contact: LEVY MARTINEZ",
  },
];

export function faceAgent(key: string | null | undefined): FaceAgent | null {
  return FACE_AGENTS.find((agent) => agent.key === key) ?? null;
}
