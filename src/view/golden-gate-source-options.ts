/**
 * Bounded source-picker helpers for the Golden Gate modal.
 *
 * Each row's <select> is the hidden value store behind a fuzzy source picker.
 * It does not need 500-1,000 duplicated option nodes in every fragment row
 * while the user edits overhangs. Rows therefore hold a collapsed three-option
 * select and hydrate the shared catalog only when the picker opens.
 */

export interface GoldenGateSourceCatalogInput {
  path: string;
  name: string;
  hasSequence: boolean;
}

export interface GoldenGateSourceOption {
  value: string;
  path: string;
  label: string;
  hasSequence: boolean;
}

export interface GuardedGoldenGateSourceScan<T> {
  load: () => Promise<T>;
  isCurrent: () => boolean;
  onSuccess: (value: T) => void;
  onError: (error: unknown) => void;
}

function isGeneratedFixturePath(path: string): boolean {
  const base = (path.split("/").pop() ?? path).replace(/\.md$/i, "").toLowerCase();
  return base.startsWith("__fixture_")
    || base.startsWith("__test_")
    || base.startsWith("fixture_ui_")
    || base.startsWith("perf-trace-test");
}

export function buildGoldenGateSourceOptionCatalog(
  sources: readonly GoldenGateSourceCatalogInput[],
): GoldenGateSourceOption[] {
  const visible = sources.filter((source) => !isGeneratedFixturePath(source.path));
  const nameCounts = new Map<string, number>();
  for (const source of visible) {
    nameCounts.set(source.name, (nameCounts.get(source.name) ?? 0) + 1);
  }
  return visible.map((source) => {
    const base = (nameCounts.get(source.name) ?? 0) <= 1
      ? source.name
      : `${source.name} — ${source.path}`;
    return {
      value: `vault:${source.path}`,
      path: source.path,
      label: source.hasSequence ? base : `${base} — no sequence`,
      hasSequence: source.hasSequence,
    };
  });
}

/**
 * Settle a vault scan only while the render generation that started it is
 * still current. Golden Gate can repaint in-place when a saved draft is
 * restored, so `isOpen` alone is not sufficient to reject an older scan.
 */
export async function settleGuardedGoldenGateSourceScan<T>(
  scan: GuardedGoldenGateSourceScan<T>,
): Promise<void> {
  try {
    const value = await scan.load();
    if (scan.isCurrent()) scan.onSuccess(value);
  } catch (error) {
    if (scan.isCurrent()) scan.onError(error);
  }
}

function appendOption(
  parent: HTMLSelectElement | DocumentFragment,
  document: Document,
  value: string,
  label: string,
  hasSequence?: boolean,
): HTMLOptionElement {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  option.dataset.fullText = label;
  if (value.startsWith("vault:")) option.dataset.sourcePath = value.slice("vault:".length);
  if (hasSequence !== undefined) {
    option.dataset.sequenceReady = hasSequence ? "true" : "false";
    if (!hasSequence) {
      option.setAttribute("aria-label", `${label}; add sequence before preview`);
    }
  }
  parent.appendChild(option);
  return option;
}

/**
 * Populate a source select. Collapsed mode retains only its current value plus
 * the two fixed actions; hydrated mode materializes the catalog for browsing.
 */
export function populateGoldenGateSourceSelect(
  select: HTMLSelectElement,
  catalog: readonly GoldenGateSourceOption[],
  selectedValue: string,
  hydrated: boolean,
): void {
  const document = select.ownerDocument;
  const options = document.createDocumentFragment();
  appendOption(options, document, "", "Choose source");
  const custom = appendOption(options, document, "custom", "Custom sequence");
  // The fuzzy picker lists this first, above the sorted vault notes.
  custom.dataset.sourcePinned = "true";
  custom.dataset.sourceNote = "Paste DNA bases";

  if (hydrated) {
    for (const source of catalog) {
      appendOption(options, document, source.value, source.label, source.hasSequence);
    }
  } else if (selectedValue.startsWith("vault:")) {
    const source = catalog.find((candidate) => candidate.value === selectedValue);
    appendOption(
      options,
      document,
      selectedValue,
      source?.label ?? selectedValue.slice("vault:".length),
      source?.hasSequence,
    );
  }

  select.replaceChildren(options);
  select.value = selectedValue;
}
