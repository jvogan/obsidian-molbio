export const inventoryReason = (value: string): string => value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trim();
