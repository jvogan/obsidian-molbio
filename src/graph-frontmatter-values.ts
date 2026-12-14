/** Read linked values consistently in the graph index and its views. */
export function readStringList(value: unknown): string[] {
  if (value == null) return [];
  if (typeof value === "string") return parseInlineList(value);
  if (Array.isArray(value)) return value.flatMap((entry) => readStringList(entry));
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const candidate =
      readFirstString(obj.path)
      ?? readFirstString(obj.name)
      ?? readFirstString(obj.note)
      ?? readFirstString(obj.target)
      ?? readFirstString(obj.url)
      ?? readFirstString(obj.value);
    return candidate ? [candidate] : [];
  }
  return [];
}

function parseInlineList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/[,;\n]+/)
    .map((part) => part.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim())
    .filter((part) => part.length > 0);
}

export function readFirstString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const cleaned = value.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const candidate = readFirstString(entry);
      if (candidate) return candidate;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      readFirstString(obj.path)
      ?? readFirstString(obj.name)
      ?? readFirstString(obj.note)
      ?? readFirstString(obj.target)
      ?? readFirstString(obj.url)
      ?? readFirstString(obj.value)
    );
  }
  return undefined;
}
