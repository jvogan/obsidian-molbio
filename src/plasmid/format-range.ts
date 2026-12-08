/** Display an inclusive, 1-based span in GenBank coordinate notation. */
const bpNumberFormat = new Intl.NumberFormat();
const genbankBpNumberFormat = new Intl.NumberFormat("en-US");

/** Format one base-pair coordinate using the active locale. */
export function formatBp(value: number): string {
  return Number.isFinite(value) ? bpNumberFormat.format(Math.round(value)) : "0";
}

export function formatBpRange(start: number, end: number): string {
  return `${genbankBpNumberFormat.format(Math.round(start))}..${genbankBpNumberFormat.format(Math.round(end))}`;
}
