import { circularTitleCrowdedIds, computeLayoutSteps } from "../plasmid/layout";
import type { LayoutOptions, LayoutResult, Plasmid } from "../plasmid/types";
import type { Enzyme, RestrictionSite } from "../plasmid/restrict";

/** Painted px an inside name keeps off the map's centre title. */
export const WORKBENCH_TITLE_CLEARANCE_PX = 12;

/** Maximum complete circular map states retained in the LRU cache. */
export const WORKBENCH_CIRCULAR_LAYOUT_CACHE_MAX = 16;

// Whether a map keeps inside names off its centre title, per map (its size,
// record, cutters and turn, never its selection), with its unselected Fit
// layout.
const titleDecisions = new Map<string, { sequence: string | undefined; on: boolean; layout: LayoutResult }>();
const keepOut = (options: LayoutOptions): LayoutOptions => ({ ...options, circularTitleClearance: WORKBENCH_TITLE_CLEARANCE_PX });

/**
 * At Fit, keeps inside feature and primer names 12 px clear of the centre
 * title when the unselected Fit solve crowds it and the keep-out solve
 * places the same labels (moving only an unplaceable title-overlapping name
 * to the hidden-names note). Selections at Fit reuse that layout if the
 * selected object is already labelled, or fall back to the plain solver to
 * promote a hidden label. Zoomed, panned, and exported layouts use the plain
 * solver directly. `known` is a plain solve the caller already made for these
 * options without a selection, so the first decision does not solve it again.
 */
export function* preferredWorkbenchLayoutSteps(plasmid: Plasmid, options: LayoutOptions, known?: LayoutResult): Generator<void, LayoutResult> {
  const { viewport } = options;
  // A pan below a millionth of a unit is a pinch's rounding left over, not a pan: the view is centred at Fit.
  if (!options.completeCircularLabels || (viewport && (viewport.scale !== 1 || Math.abs(viewport.panX) + Math.abs(viewport.panY) > 1e-6))) {
    return yield* computeLayoutSteps(plasmid, options);
  }
  const { circularLabelSelectedId: selected, ...unselected } = options;
  const { sequence, multipart: _multipart, ...structure } = plasmid;
  const key = layoutKey(structure, sequence?.length ?? -1, unselected);
  let decision = titleDecisions.get(key);
  if (!decision || decision.sequence !== sequence) {
    const plain = known ?? (yield* computeLayoutSteps(plasmid, unselected));
    const crowded = circularTitleCrowdedIds(plain, WORKBENCH_TITLE_CLEARANCE_PX);
    const kept = crowded.length ? (yield* computeLayoutSteps(plasmid, keepOut(unselected))) : null;
    decision = kept && keepsNames(kept, plain, crowded) ? { sequence, on: true, layout: kept } : { sequence, on: false, layout: plain };
    titleDecisions.delete(key);
    titleDecisions.set(key, decision);
    if (titleDecisions.size > WORKBENCH_CIRCULAR_LAYOUT_CACHE_MAX) {
      titleDecisions.delete(titleDecisions.keys().next().value!);
    }
  }
  if (!selected || (decision.on && placesName(decision.layout, selected))) return rebound(decision.layout, plasmid);
  return yield* computeLayoutSteps(plasmid, options);
}

/** A cached solve bound to this plasmid's own feature objects. */
function rebound(cached: LayoutResult, plasmid: Plasmid): LayoutResult {
  return cached.plasmid === plasmid
    && cached.features.every((feature) => feature.source === plasmid.features[feature.yamlIndex])
    ? cached
    : { ...cached, plasmid, features: cached.features.map((feature) => ({
      ...feature, source: plasmid.features[feature.yamlIndex] ?? feature.source,
    })) };
}

/** Whether a solve names this feature, cut or primer. */
function placesName(layout: LayoutResult, id: string): boolean {
  return layout.labels.some((label) => label.featureId === id)
    || layout.enzymeLabels.some((label) => label.restrictId === id || !!label.memberRestrictIds?.includes(id))
    || (layout.primerLabels ?? []).some((label) => label.primerId === id);
}

/** Each name a solve places, as [its feature, cut or primer id, a row with its painted text]. */
function nameRows(layout: LayoutResult): Array<[string, string]> {
  return [
    ...layout.labels.map((label): [string, string] => [label.featureId, JSON.stringify(["f", label.featureId, label.text])]),
    ...layout.enzymeLabels.map((label): [string, string] => [label.restrictId ?? label.enzyme, JSON.stringify(["e",
      label.restrictId ?? label.enzyme, label.text ?? label.enzyme, label.lines ?? [], label.memberRestrictIds ?? []])]),
    ...(layout.enzymeLabelOverflow ?? []).map((more): [string, string] => ["", JSON.stringify(["o", more.text, more.memberRestrictIds])]),
    ...(layout.primerLabels ?? []).map((label): [string, string] => [label.primerId, JSON.stringify(["p", label.primerId, label.text])]),
  ];
}

/**
 * Whether the keep-out solve costs no name but those that sat on the title:
 * it places no name the plain solve does not, with the same text, and every
 * name it drops is one of `crowded` (it goes to the hidden-names note).
 */
export function keepsNames(kept: LayoutResult, plain: LayoutResult, crowded: readonly string[]): boolean {
  const plainRows = new Set(nameRows(plain).map(([, row]) => row));
  const keptRows = new Set(nameRows(kept).map(([, row]) => row));
  return [...keptRows].every((row) => plainRows.has(row))
    && nameRows(plain).every(([id, row]) => keptRows.has(row) || crowded.includes(id));
}

/** Every name a solve places, with its painted text, in a stable order. */
export function placedNames(layout: LayoutResult): string {
  const sorted = (rows: unknown[][]) => rows.map((row) => JSON.stringify(row)).sort();
  return JSON.stringify([
    sorted(layout.labels.map((label) => [label.featureId, label.text])),
    sorted(layout.enzymeLabels.map((label) => [label.restrictId ?? label.enzyme, label.text ?? label.enzyme,
      label.lines ?? [], label.memberRestrictIds ?? []])),
    sorted((layout.enzymeLabelOverflow ?? []).map((more) => [more.text, more.memberRestrictIds])),
    sorted((layout.primerLabels ?? []).map((label) => [label.primerId, label.text])),
    layout.hiddenLabelCount ?? 0,
  ]);
}

// These results are read-only to the SVG renderer; selection, hover and control
// culling live on each handle's DOM. A parent and its point mutant share a key,
// so each key keeps a short list of the sequences it was solved for, oldest
// first, and both stay cached within the LRU budget.
const layouts = new Map<string, Array<{ sequence: string | undefined; layout: LayoutResult }>>();
let cachedStates = 0;

interface CachedCompactSitesKey {
  length: number;
  hasWarnings: boolean;
  positions: Int32Array;
  strands: Int8Array;
  siteEnzymes: Enzyme[];
  uniqueEnzymes: Array<{ enzyme: Enzyme; serialized: string }>;
  key: string;
}

const compactSitesKeyCache = new WeakMap<readonly RestrictionSite[], CachedCompactSitesKey>();

function compactRestrictionSitesKey(sites: readonly RestrictionSite[]): string {
  const len = sites.length;
  if (len === 0) return "[]";

  const cached = compactSitesKeyCache.get(sites);
  if (cached && cached.length === len && !cached.hasWarnings) {
    let unchanged = true;
    for (let i = 0; i < cached.uniqueEnzymes.length; i++) {
      const entry = cached.uniqueEnzymes[i];
      if (JSON.stringify(entry.enzyme) !== entry.serialized) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) {
      for (let i = 0; i < len; i++) {
        const s = sites[i];
        if (
          s.position !== cached.positions[i]
          || s.strand !== cached.strands[i]
          || s.enzyme !== cached.siteEnzymes[i]
          || s.methylationWarnings !== undefined
        ) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) return cached.key;
  }

  const definitionJsonParts: string[] = [];
  const definitionIndexes = new Map<string, number>();
  const objectIndexes = new Map<Enzyme, number>();
  const uniqueEnzymes: Array<{ enzyme: Enzyme; serialized: string }> = [];
  const positions = new Int32Array(len);
  const strands = new Int8Array(len);
  const siteEnzymes = new Array<Enzyme>(len);
  const siteParts = new Array<string>(len);
  let hasWarnings = false;

  for (let i = 0; i < len; i++) {
    const site = sites[i];
    const { enzyme, position, strand, methylationWarnings } = site;
    positions[i] = position;
    strands[i] = strand;
    siteEnzymes[i] = enzyme;

    let index = objectIndexes.get(enzyme);
    if (index === undefined) {
      const serialized = JSON.stringify(enzyme);
      index = definitionIndexes.get(serialized);
      if (index === undefined) {
        index = definitionJsonParts.length;
        definitionJsonParts.push(serialized);
        definitionIndexes.set(serialized, index);
      }
      objectIndexes.set(enzyme, index);
      uniqueEnzymes.push({ enzyme, serialized });
    }

    if (methylationWarnings !== undefined) {
      hasWarnings = true;
      siteParts[i] = `${index}:${position}:${strand}:${JSON.stringify(methylationWarnings)}`;
    } else {
      siteParts[i] = `${index}:${position}:${strand}`;
    }
  }

  const key = `${definitionJsonParts.join(",")}\x1e${siteParts.join("|")}`;
  compactSitesKeyCache.set(sites, {
    length: len,
    hasWarnings,
    positions,
    strands,
    siteEnzymes,
    uniqueEnzymes,
    key,
  });
  return key;
}

function layoutKey(structure: Omit<Plasmid, "sequence">, length: number, options: LayoutOptions): string {
  const { precomputedRestrictionSites: sites, ...otherOptions } = options;
  if (!sites) return JSON.stringify([structure, length, options]);
  return `${JSON.stringify([structure, length, otherOptions])}\x1d${compactRestrictionSitesKey(sites)}`;
}

/** Exact site values without repeating an enzyme definition at every cut. */
export function compactRestrictionSites(sites: readonly RestrictionSite[]): unknown[] {
  // The same enzyme object occurs at thousands of sites. Serialize each
  // definition once, retaining exact site fields and their order in the key.
  const definitions: Enzyme[] = [];
  const definitionIndexes = new Map<string, number>();
  const objectIndexes = new Map<Enzyme, number>();
  const compactSites = sites.map(({ enzyme, ...site }) => {
    let index = objectIndexes.get(enzyme);
    if (index === undefined) {
      const key = JSON.stringify(enzyme);
      index = definitionIndexes.get(key);
      if (index === undefined) {
        index = definitions.length;
        definitions.push(enzyme);
        definitionIndexes.set(key, index);
      }
      objectIndexes.set(enzyme, index);
    }
    return [index, site];
  });
  return [definitions, compactSites];
}

// The rings compact maps chose, by record, pane, turn, name widths, cutters and primers, the last 64: a pane the
// map had before, or the record mounted again, picks with no new solve.
export const workbenchCircularRingPicks = new Map<string, number>();

export function clearWorkbenchCircularLayoutCache(): void {
  workbenchCircularRingPicks.clear();
  layouts.clear();
  titleDecisions.clear();
  cachedStates = 0;
}

export function workbenchCircularLayout(plasmid: Plasmid, options: LayoutOptions): LayoutResult {
  const steps = workbenchCircularLayoutSteps(plasmid, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function* workbenchCircularLayoutSteps(plasmid: Plasmid, options: LayoutOptions, known?: LayoutResult): Generator<void, LayoutResult> {
  // Exact values, rather than a hash or array identity, cover every input read
  // by computeLayout (including measured fonts, viewport, custom enzyme cut
  // definitions, precomputed sites and primers). This also detects in-place
  // edits. Equal-valued snapshots may be different source objects, so rebind
  // their source references without solving the geometry or labels again.
  // The sequence stays out of the key: a genome would allocate a multi-megabyte
  // key on every call. Each entry keeps the sequence it was solved for and a
  // hit needs that exact string, which is a pointer check for a shared one.
  // Part projections already carry every painted coordinate/name/id. The
  // persisted qualifier bag and binding are not layout inputs; keep them off
  // pan/zoom cache-key serialization.
  const { sequence, multipart: _multipart, ...structure } = plasmid;
  const key = layoutKey(structure, sequence?.length ?? -1, options);
  yield;
  let entries = layouts.get(key) ?? [];
  const index = entries.findIndex((entry) => entry.sequence === sequence);
  let layout: LayoutResult;
  if (index >= 0) {
    layout = rebound(entries.splice(index, 1)[0].layout, plasmid);
  } else {
    layout = yield* preferredWorkbenchLayoutSteps(plasmid, options, known);
    // Another sliced map may have completed this same key while we yielded.
    entries = layouts.get(key) ?? [];
    const concurrentIndex = entries.findIndex((entry) => entry.sequence === sequence);
    if (concurrentIndex >= 0) entries.splice(concurrentIndex, 1);
    else cachedStates++;
  }
  entries.push({ sequence, layout });
  layouts.delete(key);
  layouts.set(key, entries);
  while (cachedStates > WORKBENCH_CIRCULAR_LAYOUT_CACHE_MAX) {
    const [oldestKey, oldest] = layouts.entries().next().value!;
    oldest.shift();
    cachedStates--;
    if (oldest.length === 0) layouts.delete(oldestKey);
  }
  return layout;
}
