/**
 * i18n no-op pass-through. Establishes the API surface so future
 * translation passes have a single chokepoint. Today every call returns
 * English unchanged; the wrappers exist so new code can route through
 * them without behavior change.
 */
export function t(
  key: string,
  fallback: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) return fallback;
  return fallback.replace(/\{(\w+)\}/g, (_, k) =>
    String(vars[k] ?? `{${k}}`),
  );
}

export function plural(
  n: number,
  forms: { one: string; other: string; few?: string; many?: string },
): string {
  // Intl.PluralRules with the host locale; falls back to English rules.
  const rules = new Intl.PluralRules(undefined);
  const category = rules.select(n);
  return forms[category as keyof typeof forms] ?? forms.other;
}

export function countLabel(n: number, one: string, other: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : other}`;
}

export function num(n: number): string {
  return new Intl.NumberFormat(undefined).format(n);
}

export function num2(n: number, fractionDigits: number): string {
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(n);
}

export function date(
  d: Date | number,
  opts?: Intl.DateTimeFormatOptions,
): string {
  return new Intl.DateTimeFormat(undefined, opts ?? { dateStyle: "medium" })
    .format(d);
}

export function dateTime(d: Date | number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
}

export function rel(deltaMs: number): string {
  // Intl.RelativeTimeFormat with "narrow" style → "5d", "3 mo"
  const rtf = new Intl.RelativeTimeFormat(undefined, { style: "short" });
  const sec = Math.round(deltaMs / 1000);
  if (Math.abs(sec) < 60) return rtf.format(sec, "second");
  if (Math.abs(sec) < 3600) return rtf.format(Math.round(sec / 60), "minute");
  if (Math.abs(sec) < 86400) return rtf.format(Math.round(sec / 3600), "hour");
  if (Math.abs(sec) < 86400 * 30) return rtf.format(Math.round(sec / 86400), "day");
  if (Math.abs(sec) < 86400 * 365) return rtf.format(Math.round(sec / (86400 * 30)), "month");
  return rtf.format(Math.round(sec / (86400 * 365)), "year");
}
