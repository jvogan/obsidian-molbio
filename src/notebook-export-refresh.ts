/**
 * Generation guard for asynchronous export previews.
 *
 * A checkbox toggle, manual refresh, or modal close invalidates all older
 * scans. Keeping the guard pure and independent of Obsidian makes the
 * superseded/cancelled-refresh contract directly testable.
 */

export interface ExportRefreshGeneration {
  value: number;
}

export function beginExportRefresh(state: ExportRefreshGeneration): number {
  state.value += 1;
  return state.value;
}

export function cancelExportRefresh(state: ExportRefreshGeneration): void {
  state.value += 1;
}

export function isExportRefreshCurrent(
  state: ExportRefreshGeneration,
  generation: number,
): boolean {
  return state.value === generation;
}

/** A staged package is stale only when its sources or privacy inputs change. */
export function isRelevantExportPathChange(
  path: string,
  plannedPaths: ReadonlySet<string>,
  privateReferencePaths: ReadonlySet<string>,
  privacyChanged = false,
): boolean {
  if (privacyChanged) return true;
  const key = path.replace(/\\/g, "/").replace(/^\.\//, "").toLocaleLowerCase("en-US");
  return plannedPaths.has(key) || privateReferencePaths.has(key);
}

export function exportPrivacyChangeMessage(noteName: string, isPrivate: boolean): string {
  const label = noteName.trim() || "A note";
  return `${label} became ${isPrivate ? "private" : "public"} during export; nothing was written. Refresh the preview to re-plan.`;
}

/** Find the source line for a blocked note or artifact target. */
export function findExportReferenceLine(source: string, target: string | undefined): number {
  if (!target?.trim()) return 0;
  const clean = target.trim().replace(/\\ /g, " ");
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // Keep the original target when it is not a valid encoded path.
  }
  const variants = new Set([clean, decoded]);
  for (const candidate of [clean, decoded]) {
    const basename = candidate.replace(/\\/g, "/").split("/").at(-1) ?? candidate;
    variants.add(basename);
    variants.add(basename.replace(/\.(?:md|markdown)$/i, ""));
  }
  const targetKeys = new Set([...variants].map(referenceLineKey).filter(Boolean));
  const lines = source.split(/\r?\n/);
  const referenceLine = lines.findIndex((line) => {
    const wikiLinks = [...line.matchAll(/!?\[\[([^\]]+)\]\]/g)];
    if (wikiLinks.some((match) => referenceLineMatchesTarget(match[1].split("|", 2)[0], targetKeys))) return true;
    const markdownLinks = [...line.matchAll(/!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g)];
    if (markdownLinks.some((match) => referenceLineMatchesTarget(match[1] ?? match[2] ?? "", targetKeys))) return true;
    const relationship = line.match(/^\s*(?:[-*+]\s*)?(?:target|parent|source|href|path|filename|molbio-parent-notes?)\s*:\s*(.*?)\s*$/i);
    if (relationship && referenceLineMatchesTarget(relationship[1], targetKeys)) return true;
    return false;
  });
  if (referenceLine >= 0) return referenceLine;
  const needles = [...variants].map((value) => value.toLocaleLowerCase("en-US")).filter(Boolean);
  const index = lines.findIndex((line) => {
    const candidate = line.toLocaleLowerCase("en-US");
    return needles.some((needle) => candidate.includes(needle));
  });
  return index < 0 ? 0 : index;
}

function referenceLineMatchesTarget(value: string, targetKeys: ReadonlySet<string>): boolean {
  const clean = value.trim().replace(/^["']|["']$/g, "").replace(/\\ /g, " ");
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // Compare the original path if a malformed escape is present.
  }
  const candidates = [clean, decoded].map((candidate) => candidate.replace(/#[^#]*$/, ""));
  for (const candidate of candidates) {
    const basename = candidate.replace(/\\/g, "/").split("/").at(-1) ?? candidate;
    if ([candidate, basename, basename.replace(/\.(?:md|markdown)$/i, "")].some((key) => targetKeys.has(referenceLineKey(key)))) {
      return true;
    }
  }
  return false;
}

function referenceLineKey(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLocaleLowerCase("en-US");
}
