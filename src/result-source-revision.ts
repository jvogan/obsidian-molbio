import { persistedMultipart } from "./plasmid/multipart";
import { computeVaultRevision, isVaultRevision, type VaultRevision } from "./vault-revision";
import type { Plasmid } from "./plasmid/types";
import { portableSourcePathReason } from "./portable-path";
import { markdownBodyLines } from "./util/markdown-body-lines";
import { randomUUID } from "crypto";

export interface ResultSourceEventStamp { session: string; generation: number }
const sourceSession = randomUUID();
let sourceGeneration = 0;

/** Captures and vault path events share an order, even in the same millisecond.
 * A different plugin session cannot establish ownership of an ID-less path. */
export function nextResultSourceEventStamp(): ResultSourceEventStamp {
  return { session: sourceSession, generation: ++sourceGeneration };
}

/** Scientific input identity, not the whole-note CAS token. It covers only
 * what the recorded computations (digest, primer design) read: the sequence,
 * its length and topology, and each feature's coordinates, strand and type.
 * Renaming the plasmid or a feature, editing feature note prose, recoloring,
 * reordering features or appending activity must not mark a result stale.
 * IDs are excluded because they can be generated lazily without changing the
 * computation's input. Operation parameters and algorithm versions are
 * separate result provenance; an unchanged source does NOT assert that a
 * result is scientifically valid.
 */
export interface ResultSourceRevision {
  version: 1;
  scope: "plasmid-input-v1" | "template-bases-v1";
  path: string;
  /** Stable parent identity; path remains the historical computation location. */
  id?: string;
  /** Order of the exact input capture, retained in saved Activity metadata. */
  capturedAt?: ResultSourceEventStamp;
  revision: VaultRevision;
}

export type ResultSourceObservation = (
  | { state: "available"; revision: VaultRevision }
  | { state: "missing" }
  | { state: "unknown"; reason?: string }) & { currentPath?: string };

/** A historical path can be reused by a different parent. Stable IDs share
 * observations; ID-less captures need their own event order to resolve paths. */
export function resultSourceObservationKey(source: Pick<ResultSourceRevision, "id" | "path" | "capturedAt"> & { scope?: ResultSourceRevision["scope"] }): string {
  return JSON.stringify([source.id ?? null, source.path, source.scope ?? "plasmid-input-v1",
    ...(!source.id ? [source.capturedAt?.session ?? null, source.capturedAt?.generation ?? null] : [])]);
}

export interface ResultSourceAssessment {
  state: "current" | "changed" | "missing" | "unknown";
  label: string;
  description: string;
  reason?: string;
}

export function computeResultSourceRevision(plasmid: Plasmid): VaultRevision {
  const features = plasmid.features
    .map((feature) => [feature.start, feature.end, feature.strand, feature.type] as const)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0));
  return computeVaultRevision(JSON.stringify({
    scope: "plasmid-input-v1",
    sequence: plasmid.sequence ?? null,
    length: plasmid.length,
    topology: plasmid.topology,
    features,
    ...(plasmid.multipart ? { multipart: persistedMultipart(plasmid.multipart) } : {}),
  }));
}

/** The bases, length, topology and parts only. Primer binding depends on the
 * sequence, so adding or editing an annotation does not invalidate a design. */
export function computeTemplateBasesRevision(plasmid: Plasmid): VaultRevision {
  return computeResultSourceRevision({ ...plasmid, features: [] });
}

/** Call on the exact parsed input used for computation, never at save time
 * against a newly read note. Retain its identity to follow later renames. */
export function captureResultSourceRevision(path: string, plasmid: Plasmid, scope: ResultSourceRevision["scope"] = "plasmid-input-v1"): ResultSourceRevision {
  return { version: 1, scope, path, ...(plasmid.id ? { id: plasmid.id } : {}),
    capturedAt: nextResultSourceEventStamp(), revision: computeSourceRevisionForScope(plasmid, scope) };
}

export function normalizeResultSourceRevision(value: unknown): ResultSourceRevision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || (raw.scope !== "plasmid-input-v1" && raw.scope !== "template-bases-v1")
    || typeof raw.path !== "string" || !raw.path.trim()
    || raw.path !== raw.path.trim() || raw.path.includes("\\") || portableSourcePathReason(raw.path)
    || !isVaultRevision(raw.revision)) return undefined;
  const id = typeof raw.id === "string" && raw.id.trim() && !/[\x00-\x1f\x7f]/.test(raw.id) ? raw.id.trim() : undefined;
  const stamp = raw.capturedAt as Partial<ResultSourceEventStamp> | null | undefined;
  const capturedAt = stamp && typeof stamp.session === "string" && stamp.session.length > 0 && stamp.session.length <= 128
    && !/[\x00-\x1f\x7f]/.test(stamp.session) && Number.isSafeInteger(stamp.generation) && stamp.generation! > 0
    ? { session: stamp.session, generation: stamp.generation! } : undefined;
  return { version: 1, scope: raw.scope, path: raw.path, ...(id ? { id } : {}),
    ...(capturedAt ? { capturedAt } : {}), revision: raw.revision };
}

/** Read the captured input from a structured operation report. */
export function resultSourceFromNote(source: string): ResultSourceRevision | undefined {
  if (!/(?:`{3,}|~{3,})[ \t]*json\b/i.test(source)) return undefined;
  let opening: { marker: string; bodyStart: number } | undefined;
  for (const line of markdownBodyLines(source)) {
    if (line.contained || line.block !== "code") continue;
    if (line.fenceStart !== undefined) {
      const marker = line.content.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
      opening = marker && /^json(?:\s|$)/i.test(line.fenceStart)
        ? { marker, bodyStart: line.end }
        : undefined;
      continue;
    }
    if (!opening) continue;
    const closing = line.content.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
    if (!closing?.startsWith(opening.marker)) continue;
    try {
      const revision = normalizeResultSourceRevision(
        JSON.parse(source.slice(opening.bodyStart, line.start))?.source_revision,
      );
      if (revision) return revision;
    } catch { /* Unrelated JSON cells are not provenance. */ }
    opening = undefined;
  }
  return undefined;
}

export function assessResultSourceRevision(
  source: ResultSourceRevision | undefined,
  observation?: ResultSourceObservation,
  context: { canRecompute?: boolean; sourcePath?: string } = {},
): ResultSourceAssessment {
  const canRecompute = context.canRecompute !== false;
  if (!source) return { state: "unknown", label: context.sourcePath ? `Source: ${context.sourcePath}` : "Source not tracked",
    description: context.sourcePath ? "The source note is recorded; its scientific input revision was not captured."
      : `This result has no scientific input revision.${canRecompute ? " Recompute to record one." : ""}` };
  if (!observation || observation.state === "unknown") {
    const reason = observation?.reason ?? "The source could not be checked";
    return { state: "unknown", label: "Source not checked", reason,
      description: `${reason}. Its current state is unknown.` };
  }
  if (observation.state === "missing") return { state: "missing", label: "Source missing",
    description: canRecompute ? "The source note could not be found. Restore it or recompute before using this result."
      : "The source note could not be found. Restore it before using this result." };
  if (source.revision !== observation.revision) return { state: "changed", label: canRecompute ? "Source changed · recompute" : "Source changed",
    description: `The source molecule differs from the input used for this result.${canRecompute ? " Recompute before using it." : ""}` };
  return { state: "current", label: "Source unchanged",
    description: "The source molecule matches the captured scientific input. This is not a validation of the result." };
}

/** Digest validity follows bases and topology; feature-dependent results retain the broader scope. */
export function computeSourceRevisionForScope(plasmid: Plasmid, scope: ResultSourceRevision["scope"]): VaultRevision {
  return scope === "template-bases-v1" ? computeTemplateBasesRevision(plasmid) : computeResultSourceRevision(plasmid);
}
