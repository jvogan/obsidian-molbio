const bpNumberFormat = new Intl.NumberFormat();

/** Reuse the bound formatter for fixed-locale coordinates and gel labels. */
export const formatGenBankNumber = new Intl.NumberFormat("en-US").format;

/** Format one base-pair coordinate using the active locale. */
export function formatBp(value: number): string {
  return Number.isFinite(value) ? bpNumberFormat.format(Math.round(value)) : "0";
}

/** Display an inclusive, 1-based span in GenBank coordinate notation. */
export function formatBpRange(start: number, end: number): string {
  return `${formatGenBankNumber(Math.round(start))}..${formatGenBankNumber(Math.round(end))}`;
}
