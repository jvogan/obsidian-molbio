import type { VaultPlasmid } from "../vault-utils";

/** PCR can only operate on a template with real, non-whitespace sequence. */
export function isPcrSourceEligible(source: VaultPlasmid | null | undefined): boolean {
  return typeof source?.plasmid.sequence === "string"
    && source.plasmid.sequence.trim().length > 0;
}

export function pcrSourceOptionLabel(
  source: VaultPlasmid,
  includePath = false,
): string {
  const name = includePath ? `${source.name} — ${source.path}` : source.name;
  return isPcrSourceEligible(source) ? name : `${name} — no sequence`;
}

/**
 * Resolve a caller-suggested template by exact path only. A missing or
 * sequence-less path deliberately returns -1 so the modal can keep Run PCR
 * disabled until the user makes an explicit replacement choice.
 */
export function pickPcrSuggestedSourceIndex(
  sources: readonly VaultPlasmid[],
  suggestedPath: string,
): number {
  return sources.findIndex(
    (source) => source.path === suggestedPath && isPcrSourceEligible(source),
  );
}

/** Empty selection must stay empty; Number("") would silently choose row zero. */
export function pcrSourceIndexFromSelectValue(
  value: string,
  sources: readonly VaultPlasmid[],
): number {
  if (!/^\d+$/.test(value)) return -1;
  const index = Number(value);
  return Number.isSafeInteger(index) && isPcrSourceEligible(sources[index]) ? index : -1;
}

/**
 * Prefer the active eligible note, then a non-test eligible note, then the
 * first eligible note. Returning -1 keeps the empty-state branch explicit.
 */
export function pickPcrSourceIndex(
  sources: readonly VaultPlasmid[],
  activePath: string | null,
  activeName: string | null,
): number {
  const eligibleAt = (predicate: (source: VaultPlasmid) => boolean): number =>
    sources.findIndex((source) => isPcrSourceEligible(source) && predicate(source));

  if (activePath !== null) {
    const byPath = eligibleAt((source) => source.path === activePath);
    if (byPath !== -1) return byPath;
  }
  if (activeName !== null) {
    const byName = eligibleAt((source) => source.name === activeName);
    if (byName !== -1) return byName;
  }

  const testPrefix = /^(__test_|__fixture_|__write_check)/i;
  const ordinary = eligibleAt((source) => !testPrefix.test(source.name));
  return ordinary !== -1 ? ordinary : eligibleAt(() => true);
}
