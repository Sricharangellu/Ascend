/**
 * Cash counting by denomination at register close (Lightspeed parity).
 *
 * The cashier counts each note/coin; the server — not the client — turns the
 * counts into the counted total, so the stored total always equals the stored
 * breakdown and the variance is computed from what was actually counted.
 */
import { HttpError } from "../../shared/http.js";

export interface Denomination {
  valueCents: number;
  kind: "note" | "coin";
  label: string;
}

export interface DenominationCount {
  valueCents: number;
  count: number;
}

const usd: Denomination[] = [
  { valueCents: 10000, kind: "note", label: "$100" },
  { valueCents: 5000, kind: "note", label: "$50" },
  { valueCents: 2000, kind: "note", label: "$20" },
  { valueCents: 1000, kind: "note", label: "$10" },
  { valueCents: 500, kind: "note", label: "$5" },
  { valueCents: 200, kind: "note", label: "$2" },
  { valueCents: 100, kind: "note", label: "$1" },
  { valueCents: 100, kind: "coin", label: "$1 coin" },
  { valueCents: 50, kind: "coin", label: "50¢" },
  { valueCents: 25, kind: "coin", label: "25¢" },
  { valueCents: 10, kind: "coin", label: "10¢" },
  { valueCents: 5, kind: "coin", label: "5¢" },
  { valueCents: 1, kind: "coin", label: "1¢" },
];

const DENOMINATIONS: Record<string, Denomination[]> = {
  // USD has both a $1 note and a $1 coin; they tally to the same value, so the
  // count payload is keyed by value and the UI shows them as one $1 row.
  USD: usd.filter((d) => !(d.kind === "coin" && d.valueCents === 100)),
  CAD: [
    { valueCents: 10000, kind: "note", label: "$100" },
    { valueCents: 5000, kind: "note", label: "$50" },
    { valueCents: 2000, kind: "note", label: "$20" },
    { valueCents: 1000, kind: "note", label: "$10" },
    { valueCents: 500, kind: "note", label: "$5" },
    { valueCents: 200, kind: "coin", label: "$2" },
    { valueCents: 100, kind: "coin", label: "$1" },
    { valueCents: 25, kind: "coin", label: "25¢" },
    { valueCents: 10, kind: "coin", label: "10¢" },
    { valueCents: 5, kind: "coin", label: "5¢" },
  ],
  EUR: [
    { valueCents: 50000, kind: "note", label: "€500" },
    { valueCents: 20000, kind: "note", label: "€200" },
    { valueCents: 10000, kind: "note", label: "€100" },
    { valueCents: 5000, kind: "note", label: "€50" },
    { valueCents: 2000, kind: "note", label: "€20" },
    { valueCents: 1000, kind: "note", label: "€10" },
    { valueCents: 500, kind: "note", label: "€5" },
    { valueCents: 200, kind: "coin", label: "€2" },
    { valueCents: 100, kind: "coin", label: "€1" },
    { valueCents: 50, kind: "coin", label: "50c" },
    { valueCents: 20, kind: "coin", label: "20c" },
    { valueCents: 10, kind: "coin", label: "10c" },
    { valueCents: 5, kind: "coin", label: "5c" },
    { valueCents: 2, kind: "coin", label: "2c" },
    { valueCents: 1, kind: "coin", label: "1c" },
  ],
  GBP: [
    { valueCents: 5000, kind: "note", label: "£50" },
    { valueCents: 2000, kind: "note", label: "£20" },
    { valueCents: 1000, kind: "note", label: "£10" },
    { valueCents: 500, kind: "note", label: "£5" },
    { valueCents: 200, kind: "coin", label: "£2" },
    { valueCents: 100, kind: "coin", label: "£1" },
    { valueCents: 50, kind: "coin", label: "50p" },
    { valueCents: 20, kind: "coin", label: "20p" },
    { valueCents: 10, kind: "coin", label: "10p" },
    { valueCents: 5, kind: "coin", label: "5p" },
    { valueCents: 2, kind: "coin", label: "2p" },
    { valueCents: 1, kind: "coin", label: "1p" },
  ],
  AUD: [
    { valueCents: 10000, kind: "note", label: "$100" },
    { valueCents: 5000, kind: "note", label: "$50" },
    { valueCents: 2000, kind: "note", label: "$20" },
    { valueCents: 1000, kind: "note", label: "$10" },
    { valueCents: 500, kind: "note", label: "$5" },
    { valueCents: 200, kind: "coin", label: "$2" },
    { valueCents: 100, kind: "coin", label: "$1" },
    { valueCents: 50, kind: "coin", label: "50c" },
    { valueCents: 20, kind: "coin", label: "20c" },
    { valueCents: 10, kind: "coin", label: "10c" },
    { valueCents: 5, kind: "coin", label: "5c" },
  ],
};

export const SUPPORTED_DENOMINATION_CURRENCIES = Object.keys(DENOMINATIONS);

/** The note/coin set for a currency (largest first). Unknown currencies get USD's. */
export function denominationsFor(currency: string | undefined): { currency: string; denominations: Denomination[] } {
  const code = (currency ?? "USD").toUpperCase();
  return DENOMINATIONS[code] ? { currency: code, denominations: DENOMINATIONS[code] } : { currency: "USD", denominations: DENOMINATIONS["USD"]! };
}

/** A count no real till holds — guards against typos like 10000 twenties. */
const MAX_PIECES_PER_DENOMINATION = 100_000;

/**
 * Validate a denomination breakdown and return its total plus a normalized,
 * de-zeroed, largest-first copy for storage. Throws 400 on bad input.
 */
export function tallyDenominations(lines: DenominationCount[]): { totalCents: number; lines: DenominationCount[] } {
  const seen = new Set<number>();
  let total = 0;
  for (const l of lines) {
    if (!Number.isInteger(l.valueCents) || l.valueCents <= 0) {
      throw new HttpError(400, "validation_error", "denomination value must be a positive whole number of cents");
    }
    if (!Number.isInteger(l.count) || l.count < 0 || l.count > MAX_PIECES_PER_DENOMINATION) {
      throw new HttpError(400, "validation_error", `count for ${l.valueCents}¢ must be a whole number between 0 and ${MAX_PIECES_PER_DENOMINATION}`);
    }
    if (seen.has(l.valueCents)) {
      throw new HttpError(400, "validation_error", `denomination ${l.valueCents}¢ listed twice`);
    }
    seen.add(l.valueCents);
    total += l.valueCents * l.count;
  }
  if (!Number.isSafeInteger(total)) throw new HttpError(400, "validation_error", "counted total is out of range");
  const normalized = lines.filter((l) => l.count > 0).sort((a, b) => b.valueCents - a.valueCents);
  return { totalCents: total, lines: normalized };
}
