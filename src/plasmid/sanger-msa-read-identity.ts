import type { RawLayoutEntry, RawReadEntry } from "./sanger-msa";

interface ReadIdentityInput {
  id?: string;
  file?: string;
  name?: string;
  sequence?: string;
}

/** Explicit row IDs survive renaming/reordering; old file rows use full paths. */
export function assignSangerMsaReadIds(reads: ReadIdentityInput[]): string[] {
  const reserved = new Set<string>();
  for (const read of reads) {
    if (!read.id?.trim()) continue;
    const id = read.id.trim();
    if (reserved.has(id)) throw new Error(`Read id "${id}" is repeated; give each read a different id.`);
    reserved.add(id);
  }
  const bases = reads.map((read) => read.file ?? read.name ?? "read");
  const counts = new Map<string, number>();
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);
  return reads.map((read, index) => {
    if (read.id?.trim()) return read.id.trim();
    let base = bases[index];
    if (!read.file && counts.get(base)! > 1 && read.sequence) {
      // Only legacy duplicate names need this discriminator. The writer
      // persists the result as an explicit ID before any later reordering.
      let hash = 2166136261;
      for (let i = 0; i < read.sequence.length; i++) hash = Math.imul(hash ^ read.sequence.charCodeAt(i), 16777619);
      base += `:${read.sequence.length}:${(hash >>> 0).toString(16)}`;
    }
    let id = base;
    let occurrence = 1;
    while (reserved.has(id)) id = `${base}#${++occurrence}`;
    reserved.add(id);
    return id;
  });
}

export interface SangerMsaReadIdentity {
  id: string;
  layout?: RawLayoutEntry;
  legacyLayoutId?: string;
}

/** Resolve old name/basename layout entries only when exactly one row owns them. */
export function resolveSangerMsaReadIdentities(
  reads: RawReadEntry[],
  layout: RawLayoutEntry[],
): { identities: SangerMsaReadIdentity[]; warnings: string[] } {
  const ids = assignSangerMsaReadIds(reads);
  const aliases = reads.map((read) => read.kind === "inline"
    ? read.name
    : read.file.split(/[/\\]/).pop() ?? read.file);
  const counts = new Map<string, number>();
  for (const alias of aliases) counts.set(alias, (counts.get(alias) ?? 0) + 1);
  const byId = new Map(layout.map((entry) => [entry.id, entry]));
  const warnings: string[] = [];
  const warned = new Set<string>();
  const identities = reads.map((read, index): SangerMsaReadIdentity => {
    const id = ids[index];
    const alias = aliases[index];
    const explicitOwner = reads.findIndex((candidate) => candidate.id === alias);
    const old = explicitOwner !== -1 && explicitOwner !== index ? undefined : byId.get(alias);
    const direct = byId.get(id);
    const ambiguousLegacy = !read.id && id === alias && counts.get(alias)! > 1;
    const resolved = ambiguousLegacy ? undefined : direct;
    if (old && counts.get(alias)! > 1 && !warned.has(alias)
      && !reads.some((candidate) => candidate.id === alias)) {
      warnings.push(`Saved layout "${alias}" matches multiple reads. Set each read's placement and strand again.`);
      warned.add(alias);
    }
    if (old && counts.get(alias) === 1 && alias !== id) {
      return { id, layout: resolved ?? { ...old, id }, legacyLayoutId: alias };
    }
    return { id, layout: resolved };
  });
  return { identities, warnings };
}
