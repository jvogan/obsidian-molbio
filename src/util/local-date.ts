/** Calendar date in the user's local time zone. Date-only inputs retain their stated day. */
export function localDate(value: Date | string | number = new Date()): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid date");
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Local calendar date and clock for human-readable timestamps. */
export function localDateTime(value: Date = new Date()): string {
  if (!Number.isFinite(value.getTime())) throw new Error("Invalid date");
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${localDate(value)} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
}

/** Local calendar date and clock for filenames; keeps the UTC offset to disambiguate fall-back hours. */
export function localDateTimeStamp(value: Date = new Date()): string {
  const pad = (part: number) => String(part).padStart(2, "0");
  const offset = -value.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${localDate(value)}T${pad(value.getHours())}-${pad(value.getMinutes())}-${pad(value.getSeconds())}${sign}${pad(Math.floor(Math.abs(offset) / 60))}-${pad(Math.abs(offset) % 60)}`;
}
