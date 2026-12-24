// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { msaConsensusComparisonRow, msaComparedSpan, msaResidueSpan, msaLowIdentityRegions, formatMsaPercent, msaPairGapRunColumns, msaReferenceRows, type MsaReferenceRowStats } from '../plasmid/msa-reference-stats.ts';
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
export { msaConsensusComparisonRow, msaResidueSpan, msaComparedSpan, msaOppositeOverhangs, msaLowIdentityRegions, formatMsaLowIdentity, MSA_DIRECT_COMPARISON_THRESHOLD, msaDirectComparison, msaSavedDirectComparisons, msaReferenceRows, formatMsaUncomparedOverhang, formatMsaPercent, type MsaReferenceRowStats, type MsaDirectComparison } from '../plasmid/msa-reference-stats.ts';
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { formatAmbiguousPositions, msaCompareResidues, msaIdentityStats, msaIsDefiniteResidue, type MsaConservationAlphabet } from '../plasmid/msa-conservation.ts';
import type { App, TFile } from 'obsidian';
import type { MsaZoomOverview } from './msa-zoom';

/**
 * The full-width alignment tab registers its opener here, so the dialog, the
 * saved block and the Workbench can open it without importing the view.
 */
let alignmentTabHost: {
  app: App;
  /** Opens or focuses the tab; rejects so the caller can explain a failure. */
  open: (file: TFile, blockBody?: string) => Promise<unknown>;
  /** Opens the tab for a note path and reports any failure itself. */
  openPath: (path: string, blockBody?: string) => void;
} | null = null;

export function setMsaAlignmentTabHost(host: typeof alignmentTabHost): void {
  alignmentTabHost = host;
}

export function msaAlignmentTabHost(): typeof alignmentTabHost {
  return alignmentTabHost;
}

/** Open (or focus) the tab for a saved report; with no block body, its first alignment. */
export async function requestMsaAlignmentTab(file: TFile, blockBody?: string): Promise<void> {
  if (!alignmentTabHost) throw new Error('The alignment tab is not available. Reload MolBio, then try again.');
  await alignmentTabHost.open(file, blockBody);
}

/** Shared alignment cell color modes across Modal, Full-Width Tab, Block, and Workbench. */
export type MsaColorMode = "mismatches" | "residues" | "conservation";

/**
 * Per-residue CSS class for Nucleotide / ClustalX coloring mode.
 * Returns a semantic `.molbio-msa-*` class name without inline theme assumptions.
 */
export function msaResidueColorClass(ch: string, alphabet: MsaConservationAlphabet): string {
  const upper = ch.toUpperCase();
  if (upper === "-" || upper === ".") return "molbio-msa-base-gap";
  if (alphabet === "protein") {
    if ("AVILMFWY".includes(upper)) return "molbio-msa-aa-hydrophobic";
    if ("KRH".includes(upper)) return "molbio-msa-aa-positive";
    if ("DE".includes(upper)) return "molbio-msa-aa-negative";
    if ("STNQ".includes(upper)) return "molbio-msa-aa-polar";
    if (upper === "C") return "molbio-msa-aa-cysteine";
    if (upper === "G") return "molbio-msa-aa-glycine";
    if (upper === "P") return "molbio-msa-aa-proline";
    if (upper === "*") return "molbio-msa-aa-stop";
    return "molbio-msa-base-ambig";
  }
  if (upper === "A") return "molbio-msa-base-A";
  if (upper === "C") return "molbio-msa-base-C";
  if (upper === "G") return "molbio-msa-base-G";
  if (upper === "T" || upper === "U") return "molbio-msa-base-T";
  return "molbio-msa-base-ambig";
}

/**
 * Parse a 1-based inclusive coordinate region string, accepting spaces,
 * thousands commas, and `..`, `-`, en/em dashes, or `:` separators.
 */
export function parseMsaRegionInput(value: string): { start: number; end: number } | null {
  const match = value.trim().match(/^([\d,]+)\s*(?:\.\.|[-\u2013\u2014:])\s*([\d,]+)$/);
  if (!match) return null;
  const start = Number(match[1].replace(/,/g, ""));
  const end = Number(match[2].replace(/,/g, ""));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) return null;
  return { start, end };
}

export interface MsaActionMenuItem {
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  cls?: string;
  passiveHint?: string;
  onClick: (button: HTMLButtonElement) => void;
}

/**
 * Compact disclosure-based dropdown menu (`Copy ▾` / `Export ▾`) that keeps
 * action buttons keyboard-accessible and queryable while cutting toolbar clutter.
 */
export function createMsaActionMenu(
  parent: HTMLElement,
  label: string,
  items: readonly MsaActionMenuItem[],
  opts?: { summaryCls?: string; menuCls?: string },
): { details: HTMLDetailsElement; buttons: Map<string, HTMLButtonElement> } {
  const doc = parent.ownerDocument;
  const details = doc.createElement("details");
  details.className = `molbio-msa-action-menu${opts?.menuCls ? ` ${opts.menuCls}` : ""}`;
  const summary = doc.createElement("summary");
  summary.className = opts?.summaryCls ?? "molbio-msa-copy-btn molbio-msa-action-menu-trigger";
  summary.textContent = label;
  details.appendChild(summary);

  const panel = doc.createElement("div");
  panel.className = "molbio-msa-action-menu-panel";
  panel.setAttribute("role", "menu");
  details.appendChild(panel);

  let listening: Document | null = null;
  let observer: MutationObserver | undefined;
  const closeOutside = (event: Event): void => {
    if (!details.contains(event.target as Node)) close();
  };
  // A pane can move to a different window while the menu is open.
  const syncListeners = (): void => {
    const owner = details.open && details.isConnected ? details.ownerDocument : null;
    if (listening === owner) return;
    observer?.disconnect();
    observer = undefined;
    listening?.removeEventListener("click", closeOutside, true);
    listening?.removeEventListener("focusin", closeOutside, true);
    listening = owner;
    if (!owner) return;
    owner.addEventListener("click", closeOutside, true);
    owner.addEventListener("focusin", closeOutside, true);
    const Observer = owner.defaultView?.MutationObserver;
    if (Observer) {
      observer = new Observer(syncListeners);
      observer.observe(owner, { childList: true, subtree: true });
    }
  };
  const close = (restoreFocus = false): void => {
    if (!details.open) return;
    details.open = false;
    syncListeners();
    if (restoreFocus) summary.focus({ preventScroll: true });
  };
  // In the alignment dialog the menu opens upward inside the scrolling body, which would cut
  // off its first items, so it takes the room above its button and scrolls inside that.
  const fitAboveButton = (): void => {
    const body = details.open ? details.closest(".molbio-msa-form-body") : null;
    if (!body) return;
    const room = details.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
    panel.style.maxHeight = `${Math.max(0, room)}px`;
  };
  details.addEventListener("toggle", () => {
    syncListeners();
    fitAboveButton();
  });
  details.addEventListener("focusout", event => {
    if (!details.contains(event.relatedTarget as Node | null)) close();
  });

  const buttons = new Map<string, HTMLButtonElement>();
  for (const item of items) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = `molbio-msa-action-menu-item${item.cls ? ` ${item.cls}` : ""}`;
    btn.textContent = item.label;
    btn.setAttribute("role", "menuitem");
    if (item.ariaLabel) btn.setAttribute("aria-label", item.ariaLabel);
    if (item.passiveHint) btn.dataset.passiveHint = item.passiveHint;
    if (item.disabled) btn.disabled = true;
    btn.addEventListener("click", () => {
      // Restore focus before invoking actions that may open their own dialog.
      close(true);
      item.onClick(btn);
    });
    panel.appendChild(btn);
    buttons.set(item.label, btn);
  }

  details.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.isComposing && details.open) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  });

  parent.appendChild(details);
  return { details, buttons };
}

/**
 * Collapsible N×N pairwise identity matrix panel shared by MsaModal and MsaAlignmentView.
 * Accepts precomputed names + identities matrix (0..1 or null) and copy/export callbacks.
 */
export function renderMsaIdentityMatrixPanel(
  parent: HTMLElement,
  matrix: { names: readonly string[]; identities: readonly (readonly (number | null)[])[] },
  callbacks: { onCopyCsv: () => void; onExportCsv: (button: HTMLButtonElement) => void },
): HTMLDetailsElement | null {
  if (matrix.names.length < 2) return null;
  const doc = parent.ownerDocument;
  const details = doc.createElement("details");
  details.className = "molbio-msa-matrix-details molbio-msa-logo-details";
  const summary = doc.createElement("summary");
  summary.className = "molbio-msa-section-header";
  const heading = doc.createElement("h4");
  heading.textContent = `Pairwise identity matrix (${matrix.names.length}×${matrix.names.length})`;
  summary.appendChild(heading);
  details.appendChild(summary);

  const body = doc.createElement("div");
  body.className = "molbio-msa-matrix-body";
  details.appendChild(body);

  let built = false;
  const buildOnce = (): void => {
    if (built || !details.open) return;
    built = true;
    const actions = doc.createElement("div");
    actions.className = "molbio-msa-matrix-actions";
    const copyBtn = doc.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "molbio-msa-copy-btn";
    copyBtn.textContent = "Copy CSV";
    copyBtn.addEventListener("click", () => callbacks.onCopyCsv());
    actions.appendChild(copyBtn);

    const exportBtn = doc.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "molbio-msa-copy-btn";
    exportBtn.textContent = "Export CSV";
    exportBtn.addEventListener("click", () => callbacks.onExportCsv(exportBtn));
    actions.appendChild(exportBtn);
    body.appendChild(actions);

    const wrap = doc.createElement("div");
    wrap.className = "molbio-msa-matrix-scroll";
    const table = doc.createElement("table");
    table.className = "molbio-msa-matrix-table";
    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");
    const corner = doc.createElement("th");
    corner.textContent = "Sequence";
    headRow.appendChild(corner);
    for (const name of matrix.names) {
      const th = doc.createElement("th");
      th.textContent = name;
      th.dataset.fullText = name;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = doc.createElement("tbody");
    matrix.names.forEach((rowName, i) => {
      const tr = doc.createElement("tr");
      const rowHead = doc.createElement("th");
      rowHead.scope = "row";
      rowHead.textContent = rowName;
      rowHead.dataset.fullText = rowName;
      tr.appendChild(rowHead);
      matrix.names.forEach((_, j) => {
        const td = doc.createElement("td");
        const value = matrix.identities[i]?.[j];
        if (i === j) {
          td.className = "molbio-msa-matrix-cell is-diagonal";
          td.textContent = "100.0%";
        } else if (value === null || value === undefined) {
          td.className = "molbio-msa-matrix-cell is-empty";
          td.textContent = "—";
        } else {
          const pct = value * 100;
          const tier = pct >= 95 ? "is-id-high" : pct >= 75 ? "is-id-med" : "is-id-low";
          td.className = `molbio-msa-matrix-cell ${tier}`;
          td.textContent = formatMsaPercent(value);
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    body.appendChild(wrap);
  };
  details.addEventListener("toggle", buildOnce);
  parent.appendChild(details);
  return details;
}

/** What the Identity column measures, for its tooltip and the saved table. */
export const MSA_ROW_IDENTITY_NOTE = 'Matching positions over the positions where the row and the reference both have a residue. Gaps are counted apart, in the Gap column.';

/**
 * One row's agreement with its comparator where both have a residue, as the
 * dialog and the tab show it: `matches` of `compared` positions. Gap columns
 * are counted apart (Gap nt), so an intact parent lacking its construct's
 * insert reads 100%, not the compared-span identity that `msaReferenceRows`
 * keeps for the engine. The bridge and saved table name that
 * figure Identity with gaps.
 */
export function msaRowBaseIdentity(row: string, comparator: string, alphabet: MsaConservationAlphabet = 'dna'): { matches: number; compared: number } {
  let matches = 0, compared = 0;
  const length = Math.min(row.length, comparator.length);
  for (let col = 0; col < length; col++) {
    const a = row[col], b = comparator[col];
    if (a === '-' || a === '.' || b === '-' || b === '.') continue;
    const comparison = msaCompareResidues(a, b, alphabet);
    if (comparison === null) continue;
    compared++;
    if (comparison) matches++;
  }
  return { matches, compared };
}

/** The fraction `msaRowBaseIdentity` gives; 0 with no position to compare. */
export function msaBaseIdentityFraction(identity: { matches: number; compared: number }): number {
  return identity.compared ? identity.matches / identity.compared : 0;
}

/** Bridge row names match the dialog and saved table; engine statistics stay intact. */
export function msaBridgeRows(
  aligned: Parameters<typeof msaReferenceRows>[0],
  alphabet: MsaConservationAlphabet = 'dna',
  consensus?: string,
): (Omit<MsaReferenceRowStats, 'identity' | 'comparedPositions'> & { identity: number | null; identityWithGaps: number; identityWithGapsComparedPositions: number })[] {
  const comparator = consensus ?? aligned[0]?.sequence ?? '';
  return msaReferenceRows(aligned, alphabet, consensus).map((row, index) => {
    const base = msaRowBaseIdentity(aligned[index].sequence, comparator, alphabet);
    const { identity, comparedPositions, ...stats } = row;
    return { ...stats, identityWithGaps: identity, identityWithGapsComparedPositions: comparedPositions, identity: base.compared ? msaBaseIdentityFraction(base) : null };
  });
}

/** "2,686 of 2,686 aligned bases match (100.0%)". */
export function formatMsaBaseIdentity(identity: { matches: number; compared: number }, alphabet: MsaConservationAlphabet): string {
  return `${identity.matches.toLocaleString()} of ${identity.compared.toLocaleString()} aligned ${alphabet === 'protein' ? 'residues' : 'bases'} match (${formatMsaPercent(msaBaseIdentityFraction(identity))})`;
}

/** The Identity cell: the percentage, or "—" where the row and its comparator share no column with a residue in both. */
export function formatMsaRowIdentity(identity: { matches: number; compared: number }): string {
  return identity.compared ? formatMsaPercent(msaBaseIdentityFraction(identity)) : '—';
}

/** Why an Identity cell reads "—". */
export function formatMsaNoComparison(name: string, comparator: string, alphabet: MsaConservationAlphabet, ambiguousPositions = 0): string {
  return `Nothing to compare: no column where ${name} and ${comparator} both have a ${ambiguousPositions ? 'definite ' : ''}${alphabet === 'protein' ? 'residue' : 'base'}.`;
}

/** Ambiguous columns and shared-gap columns carry no positive conservation evidence. */
export function msaConservationIdentity(result: { identity: number; conservation: readonly number[] }): number | null {
  return result.conservation.some(score => score > 0) ? result.identity : null;
}

export interface MsaAgreement {
  /** Every row holds a residue in every column, so the fully conserved fraction is the rows' agreement. */
  conserved: boolean;
  /** "99.96% of columns match in every row", or the differences by kind and row. */
  text: string;
}

/**
 * The headline's agreement, shared by the dialog, the tab and the PDF. Rows
 * that all hold a residue in every column agree or differ base
 * against base only, so their fully conserved fraction is the figure. Rows
 * that cover different spans get no fraction (a column every row covers can
 * be rare or absent): the text counts substitutions against the comparator,
 * names the row pairs that differ where the comparator has no definite
 * residue (an insert against a parent gapped there), and names each row's
 * insertions and deletions, as the Gap column counts them.
 */
type MsaAgreementRow = { name: string; sequence: string; circular?: boolean; orientation?: string; rotation?: number };

/**
 * A row's own base number at alignment column `column`, undoing a strand flip
 * or an origin shift; null at a gap, and for a region row ("name (101..400)"),
 * whose numbers this cannot know.
 */
function msaRowNumberAt(row: MsaAgreementRow, column: number): number | null {
  if (/\(\d+(?:\.\.|[:-])\d+\)$/.test(row.name)) return null;
  const residue = msaResidueNumberAt(row.sequence, column);
  if (residue === null) return null;
  return msaSourceResidueNumber(residue, msaResiduesThrough(row.sequence, row.sequence.length - 1),
    { reverse: row.orientation === 'reverse-complement', rotation: row.rotation ?? 0 });
}

/** Where one gap run sits, in the numbering of the sequence that has its bases: "Product 421..1,152", or columns for the consensus. */
function msaGapRunPlace(run: { first: number; last: number }, holder: MsaAgreementRow | null): string {
  if (!holder) return `columns ${(run.first + 1).toLocaleString()}..${(run.last + 1).toLocaleString()}`;
  let from = msaRowNumberAt(holder, run.first), to = msaRowNumberAt(holder, run.last);
  if (from === null || to === null) return '';
  if (holder.orientation === 'reverse-complement') [from, to] = [to, from];
  return `${holder.name} ${from === to ? from.toLocaleString() : `${from.toLocaleString()}..${to.toLocaleString()}`}`;
}

/** When the comparator is ambiguous, disagreeing definite calls can still
 * be explored. Neither call is a known substitution against the comparator. */
export function msaReadConflicts(
  rows: readonly { sequence: string }[], alphabet: MsaConservationAlphabet, comparator: string,
): Uint8Array {
  const conflicts = new Uint8Array(comparator.length);
  for (let col = 0; col < comparator.length; col++) {
    const ref = comparator[col];
    if (ref === '-' || ref === '.' || msaIsDefiniteResidue(ref, alphabet)) continue;
    let first: string | undefined;
    for (const row of rows) {
      const ch = row.sequence[col];
      if (!ch || !msaIsDefiniteResidue(ch, alphabet)) continue;
      if (first && msaCompareResidues(first, ch, alphabet) === false) {
        conflicts[col] = 1;
        break;
      }
      first = ch;
    }
  }
  return conflicts;
}

export function msaAgreement(
  result: { aligned: readonly MsaAgreementRow[]; alphabet: MsaConservationAlphabet; consensus: string; identity: number; conservation?: readonly number[]; ambiguousPositions?: number } & MsaComparison,
  rowStats: readonly MsaReferenceRowStats[] = msaReferenceRows(result.aligned, result.alphabet, msaComparisonConsensus(result)),
): MsaAgreement {
  const { aligned, alphabet } = result;
  const length = result.consensus.length;
  const isGap = (char: string | undefined): boolean => char === undefined || char === '-' || char === '.';
  const unavailable = () => ({ conserved: false, text: `no comparable columns${formatAmbiguousPositions(result.ambiguousPositions)}` });
  const hasEvidence = () => result.conservation
    ? result.conservation.some(score => score > 0)
    : msaIdentityStats(aligned.map(row => row.sequence), alphabet).informativePositions > 0;
  if (aligned.length < 2 || aligned.every((row) => !/[-.]/.test(row.sequence) && row.sequence.length >= length)) {
    // Identity excludes ambiguous columns. Report definite disagreements in
    // those columns even when every remaining column agrees.
    if (aligned.length >= 3 && result.comparedWith !== 'consensus') {
      const conflicts = msaReadConflicts(aligned, alphabet, aligned[0].sequence);
      const col = conflicts.indexOf(1);
      if (col >= 0) {
        const calls = aligned.filter(row => msaIsDefiniteResidue(row.sequence[col], alphabet));
        const other = calls.find(row => msaCompareResidues(row.sequence[col], calls[0].sequence[col], alphabet) === false)!;
        const count = conflicts.reduce((total, value) => total + value, 0);
        const more = count > 1 ? ' · ' + count.toLocaleString() + ' conflicting columns in total' : '';
        const detail = calls[0].name + ' and ' + other.name + ' differ at column ' + (col + 1).toLocaleString()
          + ' where ' + aligned[0].name + ' is ambiguous' + more;
        const identity = hasEvidence() ? formatMsaPercent(result.identity) + ' of unambiguous columns match' : 'No fully resolved columns';
        return { conserved: false, text: detail + ' · ' + identity + formatAmbiguousPositions(result.ambiguousPositions) };
      }
    }
    // A masked third row can exclude a definite reference substitution from
    // the all-row fraction. Keep the comparison visible beside that fraction.
    if (result.ambiguousPositions && result.identity === 1) {
      const changes = rowStats.reduce((total, row) => total + row.substitutions, 0);
      if (changes) return { conserved: false, text: changes.toLocaleString() + (changes === 1 ? ' substitution' : ' substitutions')
        + ' in partially resolved columns · All unambiguous columns match' + formatAmbiguousPositions(result.ambiguousPositions) };
    }
    return hasEvidence() ? { conserved: true, text: `${formatMsaPercent(result.identity)} of columns match in every row${formatAmbiguousPositions(result.ambiguousPositions)}` } : unavailable();
  }
  const consensus = msaComparisonConsensus(result);
  const comparator = consensus === undefined ? aligned[0] : msaConsensusComparisonRow(aligned, consensus);
  const comparatorName = consensus === undefined ? aligned[0].name : 'the consensus';
  const compared = consensus === undefined ? aligned.slice(1) : aligned;
  const unit = msaResidueUnit(alphabet), residue = alphabet === 'protein' ? 'residue' : 'base';
  const substituted = rowStats.filter((row) => row.substitutions > 0);
  const substitutions = substituted.reduce((sum, row) => sum + row.substitutions, 0);
  // One substitution says where: its column and the row's own base number.
  const lone = substitutions === 1 ? aligned.find((row) => row.name === substituted[0].name) : undefined;
  let loneColumn = -1;
  if (lone) {
    const [from, to] = msaComparedSpan(lone, comparator, alphabet);
    for (let col = from; col <= to && loneColumn < 0; col++) {
      const base = lone.sequence[col]?.toUpperCase(), ref = comparator.sequence[col]?.toUpperCase();
      if (!isGap(base) && !isGap(ref) && msaCompareResidues(base, ref, alphabet) === false) loneColumn = col;
    }
  }
  const loneNumber = lone && loneColumn >= 0 ? msaRowNumberAt(lone, loneColumn) : null;
  const parts = [substitutions === 0 ? 'no substitutions in any row'
    : substituted.length === 1 ? `${substitutions.toLocaleString()} ${substitutions === 1 ? 'substitution' : 'substitutions'} in ${substituted[0].name}`
      + (loneColumn >= 0 ? `, at column ${(loneColumn + 1).toLocaleString()}${loneNumber === null ? '' : ` (${lone!.name} ${loneNumber.toLocaleString()})`}` : '')
      : `${substitutions.toLocaleString()} substitutions across ${substituted.length} rows`];
  // Where the comparator has no definite residue, two rows can still differ; no row's substitutions count it.
  const definite = (char: string | undefined): boolean => !isGap(char) && msaIsDefiniteResidue(alphabet === 'dna' && char!.toUpperCase() === 'U' ? 'T' : char!, alphabet);
  const pairs = new Map<number, { names: string[]; count: number; columns: number[] }>();
  let ambiguousComparator = false;
  for (let col = 0; col < length; col++) {
    const at = comparator.sequence[col];
    if (definite(at)) continue;
    for (let a = 0; a < compared.length; a++) {
      if (!definite(compared[a].sequence[col])) continue;
      for (let b = a + 1; b < compared.length; b++) {
        if (!definite(compared[b].sequence[col]) || msaCompareResidues(compared[a].sequence[col], compared[b].sequence[col], alphabet) !== false) continue;
        const key = a * compared.length + b;
        let pair = pairs.get(key);
        if (!pair) {
          pair = { names: [compared[a].name, compared[b].name], count: 0, columns: [] };
          pairs.set(key, pair);
        }
        pair.count++;
        if (pair.columns.length < 3) pair.columns.push(col + 1);
        if (!isGap(at)) ambiguousComparator = true;
      }
    }
  }
  if (pairs.size) {
    const named = [...pairs.values()].slice(0, 2).map(({ names, count, columns }) => `${names[0]} and ${names[1]} differ at ${count === 1
      ? `column ${columns[0].toLocaleString()}`
      : `${count.toLocaleString()} columns (${columns.map((column) => column.toLocaleString()).join(', ')}${count > 3 ? ', …' : ''})`}`);
    if (pairs.size > 2) named.push(`${(pairs.size - 2).toLocaleString()} more row pairs differ`);
    parts.push(`${named.join('; ')}, where ${comparatorName} has no ${ambiguousComparator ? 'definite ' : ''}${residue}`);
  }
  const indels = compared.flatMap((row) => {
    const columns = msaPairGapRunColumns([comparator, row], alphabet);
    const runs = { insertions: columns.filter((run) => run.kind === 'insertions').map((run) => run.length),
      deletions: columns.filter((run) => run.kind === 'deletions').map((run) => run.length) };
    const kinds = (['insertions', 'deletions'] as const).filter((kind) => runs[kind].length).map((kind) => {
      const total = runs[kind].reduce((sum, run) => sum + run, 0);
      return runs[kind].length === 1 ? `a ${total.toLocaleString()} ${unit} ${kind.slice(0, -1)}` : `${runs[kind].length.toLocaleString()} ${kind} (${total.toLocaleString()} ${unit})`;
    });
    // One run of each kind says where, in the numbering of the sequence that has its bases.
    const places = runs.insertions.length <= 1 && runs.deletions.length <= 1
      ? (['insertions', 'deletions'] as const).flatMap((kind) => columns.filter((run) => run.kind === kind))
        .map((run) => msaGapRunPlace(run, run.kind === 'insertions' ? row : consensus === undefined ? aligned[0] : null)) : [];
    const place = places.length && places.every(Boolean) ? `, at ${places.join(' and ')}` : '';
    return kinds.length ? [`${row.name} carries ${kinds.join(' and ')} against ${comparatorName}${place}`] : [];
  });
  const comparableRows = consensus === undefined ? rowStats.slice(1) : rowStats;
  if (!pairs.size && !indels.length && !comparableRows.some(row => row.comparedPositions > 0) && !hasEvidence()) return unavailable();
  parts.push(...(indels.length > 3 ? [`indels in ${indels.length.toLocaleString()} rows (Gap column)`] : indels));
  return { conserved: false, text: parts.join('; ') };
}

/** What the saved table's Identity with gaps column measures: Identity, with the gap positions kept in the denominator. */
export const MSA_ROW_IDENTITY_WITH_GAPS_NOTE = 'Matching positions over every compared position, counting a gap opposite a definite residue as a difference. Shared gaps and ambiguous positions are excluded.';

/** What the Coverage column measures. */
export const MSA_ROW_COVERAGE_NOTE = 'Reference residues from the row\'s first residue to its last, over all reference residues.';

/** A result aligned with no reference row says so; its rows are then compared with the consensus. */
export interface MsaComparison {
  comparedWith?: 'consensus';
}

/** The consensus every row is compared with, or undefined when row 1 is the reference. */
export function msaComparisonConsensus(result: { consensus: string } & MsaComparison): string | undefined {
  return result.comparedWith === 'consensus' ? result.consensus : undefined;
}

/** Rows aligned in run order `order` (input indices by run position), put back in input order. */
export function msaRowsFromRunOrder<T>(rows: readonly T[], order: readonly number[]): T[] {
  const out: T[] = new Array(rows.length);
  order.forEach((input, at) => { out[input] = rows[at]; });
  return out;
}

/** The one line shown wherever identity is, when an alignment has no reference row. */
export const MSA_CONSENSUS_COMPARISON_NOTE = 'No reference: each row is compared with the consensus.';

/** A reference note's wording for a run compared with the consensus: the same rules, with the consensus in the reference's place. */
export function msaConsensusWording(note: string): string {
  return note.replace(/[Rr]eference/g, (word) => word[0] === 'R' ? 'Consensus' : 'consensus');
}

/** The Identity or Coverage note, led by the consensus line when there is no reference row. */
export function msaComparisonNote(note: string, consensus: boolean): string {
  return consensus ? `${MSA_CONSENSUS_COMPARISON_NOTE} ${msaConsensusWording(note)}` : note;
}

/**
 * The order rows are aligned in with no reference: longest first, then by
 * sequence, then by name. Row 1 anchors strand and origin, so the order rows
 * were added changes neither the columns nor any number.
 */
export function msaNoReferenceOrder(rows: readonly { name: string; sequence: string }[]): number[] {
  const clean = rows.map((row) => row.sequence.toUpperCase().replace(/[\s.-]/g, ''));
  const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
  return rows.map((_, index) => index).sort((a, b) => clean[b].length - clean[a].length
    || compare(clean[a], clean[b]) || compare(rows[a].name, rows[b].name));
}

/** The unit for residue counts: "nt" for nucleotides, "aa" for protein. */
export function msaResidueUnit(alphabet: MsaConservationAlphabet): 'nt' | 'aa' {
  return alphabet === 'protein' ? 'aa' : 'nt';
}

/** "1 substitution, 57 nt in gaps": one row's differences from the reference, by kind. */
export function formatMsaReferenceDifferences(row: { substitutions: number; gaps: number }, unit: string): string {
  return `${row.substitutions.toLocaleString()} ${row.substitutions === 1 ? 'substitution' : 'substitutions'}, ${row.gaps.toLocaleString()} ${unit} in gaps`;
}

/**
 * The 1-based residue number of `row` at alignment column `column` (0-based),
 * or null where the row has a gap. Leading residues are counted from the row's
 * first residue in the alignment.
 */
export function msaResidueNumberAt(row: string, column: number): number | null {
  const at = row[column];
  if (at === undefined || at === '-' || at === '.') return null;
  return msaResiduesThrough(row, column);
}

/** Where a row's residues came from: a source range, a strand flip, an origin shift. */
export interface MsaRowSource {
  range?: { start: number; end: number };
  reverse?: boolean;
  /** Residues moved from the oriented row's start to its end. */
  rotation?: number;
  circular?: boolean;
}

/**
 * The source base number of residue `residue` (1-based) of a row holding
 * `length` residues: undo the rotation, then the reverse complement, then
 * count from the range start, wrapping a range that crosses the origin.
 */
export function msaSourceResidueNumber(residue: number, length: number, source?: MsaRowSource): number {
  if (!source || length <= 0) return residue;
  let index = (residue - 1 + (source.rotation ?? 0)) % length;
  if (source.reverse) index = length - 1 - index;
  const range = source.range;
  if (!range) return index + 1;
  // A wrapped range holds (sourceLength - start + 1) + end residues.
  const sourceLength = range.start <= range.end ? Infinity : length + range.start - 1 - range.end;
  return ((range.start - 1 + index) % sourceLength) + 1;
}

/** How many residues `row` has in columns 0..column (0-based, inclusive). */
export function msaResiduesThrough(row: string, column: number): number {
  let count = 0;
  for (let col = 0; col <= column && col < row.length; col++) {
    const ch = row[col];
    if (ch !== '-' && ch !== '.') count++;
  }
  return count;
}

/**
 * One flag per full-alignment column, independent of the mounted DOM window.
 * Given the consensus, each row's span is where it is compared with the consensus.
 */
export function msaOverviewColumns(rows: readonly { sequence: string; circular?: boolean }[], alphabet: MsaConservationAlphabet = 'dna', consensus?: string): { mismatch: boolean; gap: boolean }[] {
  const length = Math.max(0, ...rows.map(row => row.sequence.length));
  const comparison = consensus === undefined ? null : msaConsensusComparisonRow(rows, consensus);
  const spans = rows.map((row, index) => comparison ? msaComparedSpan(row, comparison, alphabet)
    : index ? msaComparedSpan(row, rows[0], alphabet) : msaResidueSpan(row.sequence));
  // The reference's own end gaps count wherever a row is compared beyond them.
  if (!comparison) for (const [start, end] of spans.slice(1)) if (start <= end) spans[0] = [spans[0][0] < 0 ? start : Math.min(spans[0][0], start), Math.max(spans[0][1], end)];
  return Array.from({ length }, (_, col) => {
    const symbols = rows.map(row => (row.sequence[col] ?? '-').toUpperCase());
    const residues = symbols.filter(symbol => symbol !== '-' && symbol !== '.');
    const definite = residues.filter(symbol => msaIsDefiniteResidue(symbol, alphabet));
    // A gap inside a row's compared span; outside it the row does not cover the column.
    const gap = symbols.some((symbol, row) => (symbol === '-' || symbol === '.') && col >= spans[row][0] && col <= spans[row][1]);
    return { mismatch: definite.some(symbol => msaCompareResidues(symbol, definite[0], alphabet) === false), gap };
  });
}

/** Rows drawn as their own track; the rest share one "+N rows" track. */
export const MSA_OVERVIEW_MAX_TRACKS = 10;
const TRACK_PX = 8;
const TRACK_GAP_PX = 4;
const TRACK_PAD_PX = 3;

export interface MsaOverviewTrack {
  /** The row's name, or "+N rows" for the folded track. */
  label: string;
  /** Row indices drawn on this track. */
  rows: number[];
  /** First and last residue column, 0-based and inclusive; -1 when the track has no residue. */
  first: number;
  last: number;
  /** Runs of columns, as [start, end), where the track has a residue; gaps break the runs. */
  coverage: [number, number][];
  /** Runs of columns, as [start, end), where a row's residue differs from the reference's residue (or the consensus's). */
  differences: [number, number][];
  conflicts?: [number, number][];
  lowIdentityRegions?: [number, number][];
}

/**
 * One track per row, reference first; rows past `maxTracks` fold into one
 * track. Given the consensus, every row's differences are from the consensus.
 */
export function msaOverviewTracks(
  rows: readonly { name?: string; sequence: string; circular?: boolean }[],
  alphabet: MsaConservationAlphabet = 'dna',
  maxTracks = MSA_OVERVIEW_MAX_TRACKS,
  consensus?: string,
): MsaOverviewTrack[] {
  const reference = consensus === undefined ? rows[0] : msaConsensusComparisonRow(rows, consensus);
  const compared = (index: number): boolean => consensus !== undefined || index > 0;
  const unresolved = msaReadConflicts(rows, alphabet, reference?.sequence ?? "");
  const length = Math.max(0, ...rows.map(row => row.sequence.length));
  const isGap = (symbol: string) => symbol === '-' || symbol === '.';
  const groups = rows.length > maxTracks
    ? [...rows.slice(0, maxTracks).map((_, index) => [index]), rows.slice(maxTracks).map((_, index) => maxTracks + index)]
    : rows.map((_, index) => [index]);
  const runs = (flags: Uint8Array): [number, number][] => {
    const out: [number, number][] = [];
    for (let start = 0; start < length;) {
      if (!flags[start]) { start++; continue; }
      let end = start + 1;
      while (end < length && flags[end]) end++;
      out.push([start, end]);
      start = end;
    }
    return out;
  };
  return groups.map((members) => {
    let first = -1, last = -1;
    const covered = new Uint8Array(length);
    const differs = new Uint8Array(length);
    const disputed = new Uint8Array(length);
    const lowIdentity = new Uint8Array(length);
    for (const index of members) {
      const { sequence, circular } = rows[index];
      if (compared(index) && reference) {
        const wraps = circular === true && reference.circular === true;
        for (const [start, end] of msaLowIdentityRegions(sequence, reference.sequence, alphabet, wraps)) lowIdentity.fill(1, start, end);
      }
      for (let col = 0; col < sequence.length; col++) {
        if (isGap(sequence[col])) continue;
        covered[col] = 1;
        if (first < 0 || col < first) first = col;
        last = Math.max(last, col);
        // A gap is not a substitution: it shows as a break in the grey track.
        if (unresolved[col] && msaIsDefiniteResidue(sequence[col], alphabet)) disputed[col] = 1;
        const ref = reference?.sequence[col] ?? '-';
        if (compared(index) && !isGap(ref) && msaCompareResidues(sequence[col], ref, alphabet) === false) differs[col] = 1;
      }
    }
    const label = members[0] >= maxTracks ? `+${members.length} rows` : rows[members[0]].name ?? `Row ${members[0] + 1}`;
    const lowIdentityRegions = runs(lowIdentity);
    const conflicts = runs(disputed);
    return { label, rows: members, first, last, coverage: runs(covered), differences: runs(differs),
      ...(conflicts.length ? { conflicts } : {}),
      ...(lowIdentityRegions.length ? { lowIdentityRegions } : {}) };
  });
}

/** About eight labelled columns at round steps: 1, 2 or 5 times a power of ten. */
function msaOverviewAxisStep(length: number): number {
  const raw = Math.max(1, length / 8);
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map(multiple => multiple * power).find(step => step >= raw) ?? 10 * power;
}

/**
 * SVG stays sharp at narrow widths; each marked column contributes to a run.
 * `windowColumns` sizes the cursor to the visible columns; a host that resizes
 * dispatches `msa-window-columns` with the new count. `perRow` draws one track
 * per row over a column axis, like a mini-map; the dialog keeps two
 * lanes. `consensus` marks differences from it, for an alignment with no reference.
 */
function* buildMsaOverview(
  doc: Document,
  rows: readonly { name?: string; sequence: string; circular?: boolean }[],
  onColumn: (column: number) => void,
  alphabet: MsaConservationAlphabet = 'dna',
  options: { windowColumns?: number; perRow?: boolean; consensus?: string } = {},
): Generator<void, HTMLElement> {
  const { consensus } = options;
  const columns = options.perRow ? [] : msaOverviewColumns(rows, alphabet, consensus);
  const length = options.perRow ? Math.max(0, ...rows.map(row => row.sequence.length)) : columns.length;
  const host = doc.createElement('div');
  host.className = 'molbio-msa-overview';
  host.tabIndex = 0;
  host.setAttribute('role', 'slider');
  host.setAttribute('aria-label', options.perRow
    ? `Alignment overview: one track per sequence, with its differences from the ${consensus === undefined ? 'reference' : 'consensus'} marked. Choose a column.`
    : 'Alignment overview: substitutions above, gaps below. Choose a column.');
  host.setAttribute('aria-valuemin', '1');
  host.setAttribute('aria-description', 'Drag the visible region to pan. Use arrow keys, Page Up, Page Down, Home or End to scroll.');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const mark = (kind: string, x: number, width: number, y: number, height: number): SVGRectElement => {
    const rect = doc.createElementNS(ns, 'rect');
    rect.dataset.kind = kind;
    rect.setAttribute('x', String(x));
    rect.setAttribute('width', String(width));
    rect.setAttribute('y', String(y));
    rect.setAttribute('height', String(height));
    rect.setAttribute('vector-effect', 'non-scaling-stroke');
    return rect;
  };
  // Tracks and their column axis share a scale. The names and legend are inert.
  let plot: HTMLElement = host;
  let axis: HTMLElement | undefined;
  let svgHeight = 24;
  if (options.perRow) {
    const tracks = msaOverviewTracks(rows, alphabet, MSA_OVERVIEW_MAX_TRACKS, consensus);
    svgHeight = TRACK_PAD_PX * 2 + tracks.length * TRACK_PX + Math.max(0, tracks.length - 1) * TRACK_GAP_PX;
    host.classList.add('is-per-row');
    const gutter = host.appendChild(doc.createElement('div'));
    gutter.className = 'molbio-msa-overview-gutter';
    plot = host.appendChild(doc.createElement('div'));
    plot.className = 'molbio-msa-overview-plot';
    svg.style.height = `${svgHeight}px`;
    tracks.forEach((track, index) => {
      const y = TRACK_PAD_PX + index * (TRACK_PX + TRACK_GAP_PX);
      const label = gutter.appendChild(doc.createElement('div'));
      label.className = 'molbio-msa-overview-track-label';
      label.textContent = track.label;
      label.title = track.label;
      const group = svg.appendChild(doc.createElementNS(ns, 'g'));
      group.dataset.overviewRow = String(index);
      for (const [start, end] of track.coverage) group.appendChild(mark('track', start, end - start, y, TRACK_PX));
      for (const [start, end] of track.differences) group.appendChild(mark('difference', start, end - start, y, TRACK_PX));
      for (const [start, end] of track.conflicts ?? []) group.appendChild(mark('conflict', start, end - start, y, TRACK_PX));
      for (const [start, end] of track.lowIdentityRegions ?? []) group.appendChild(mark('low-identity', start, end - start, y, TRACK_PX));
    });
    const caption = host.appendChild(doc.createElement('div'));
    caption.className = 'molbio-msa-overview-axis-caption';
    caption.textContent = 'Column';
    axis = host.appendChild(doc.createElement('div'));
    axis.className = 'molbio-msa-overview-axis';
    const step = msaOverviewAxisStep(length);
    // A label centred on its column; one too close to the right end would be cut.
    for (let column = step; column <= length && (column - 0.5) / length <= 0.97; column += step) {
      const label = axis.appendChild(doc.createElement('span'));
      label.className = 'molbio-msa-overview-axis-label';
      label.style.left = `${(((column - 0.5) / length) * 100).toFixed(3)}%`;
      label.textContent = column.toLocaleString();
    }
    const Observer = doc.defaultView?.ResizeObserver;
    if (Observer) new Observer(([entry]) => {
      const bounds = entry.target.getBoundingClientRect();
      if (!bounds.width) return;
      // Visibility keeps skipped labels measurable when the pane grows again.
      let nextLeft = bounds.left;
      for (const label of Array.from(entry.target.querySelectorAll('span'))) {
        const rect = label.getBoundingClientRect();
        const fits = rect.left >= nextLeft && rect.right <= bounds.right;
        label.style.visibility = fits ? '' : 'hidden';
        if (fits) nextLeft = rect.right + 8;
      }
    }).observe(axis);
    const legend = host.appendChild(doc.createElement('div'));
    legend.className = 'molbio-msa-overview-legend';
    const hasLowIdentity = tracks.some((track) => (track.lowIdentityRegions?.length ?? 0) > 0);
    legend.textContent = `Gray: aligned sequence · Red: substitution · Break: gap${hasLowIdentity ? " · Shaded: low identity" : ""}`;
    if (tracks.some(track => track.conflicts?.length)) legend.textContent += ' · Orange marks disagreements at ambiguous positions';
  } else {
    const reference = consensus === undefined ? rows[0] : msaConsensusComparisonRow(rows, consensus);
    for (const row of consensus === undefined ? rows.slice(1) : rows) {
      const wraps = row.circular === true && reference.circular === true;
      for (const [start, end] of msaLowIdentityRegions(row.sequence, reference.sequence, alphabet, wraps)) {
        svg.appendChild(mark('low-identity', start, end - start, 0, 24));
      }
    }
    let marks = 0;
    for (const kind of ['mismatch', 'gap'] as const) {
      for (let start = 0; start < length;) {
        if (!columns[start][kind]) { start++; continue; }
        let end = start + 1;
        while (end < length && columns[end][kind]) end++;
        svg.appendChild(mark(kind, start, end - start, kind === 'mismatch' ? 2 : 14, 8));
        start = end;
        if (++marks % 32 === 0) yield;
      }
    }
  }
  svg.setAttribute('viewBox', `0 0 ${Math.max(1, length)} ${svgHeight}`);
  const cursor = doc.createElementNS(ns, 'rect');
  cursor.classList.add('molbio-msa-overview-cursor');
  cursor.setAttribute('height', String(svgHeight));
  svg.appendChild(cursor);
  if (options.perRow) {
    const selected = doc.createElementNS(ns, 'rect');
    selected.classList.add('molbio-msa-overview-selection');
    selected.setAttribute('height', String(TRACK_PAD_PX));
    svg.appendChild(selected);
  }
  plot.appendChild(svg);
  bindOverviewNavigation(host, plot, axis, cursor, length, options.windowColumns, onColumn);
  return host;
}

/** Share a first visible column with the grid without changing its selection. */
function bindOverviewNavigation(
  host: MsaZoomOverview, plot: HTMLElement, axis: HTMLElement | undefined, cursor: SVGRectElement,
  length: number, windowColumns: number | undefined, onColumn: (column: number) => void,
): void {
  const legend = host.querySelector(".molbio-msa-overview-legend");
  const visibleRange = legend?.insertBefore(host.ownerDocument.createElement("span"), legend.firstChild);
  if (visibleRange) visibleRange.className = "molbio-msa-overview-visible";
  let visible = 0;
  let first = 0;
  let reported = 0;
  let wheelRemainder = 0;
  const maxFirst = () => Math.max(0, length - Math.max(1, visible));
  const clamp = (column: number) => Math.max(0, Math.min(maxFirst(), Math.floor(column)));
  const update = (column: number) => {
    // A resize can report the new origin before it reports the narrower window.
    reported = column;
    first = clamp(column);
    cursor.setAttribute('x', String(first));
    if (visible) {
      plot.style.setProperty("--msa-window-start", first * 100 / length + "%");
      plot.style.setProperty("--msa-window-end", (first + visible) * 100 / length + "%");
    }
    if (visibleRange) visibleRange.textContent = visible ? "Viewing " + (first + 1).toLocaleString() + "–" + (first + visible).toLocaleString() : "";
    host.setAttribute('aria-valuenow', String(first + 1));
    host.setAttribute('aria-valuetext', !length ? 'No columns' : visible > 1
      ? `Columns ${first + 1}–${first + visible} of ${length}`
      : `Column ${first + 1} of ${length}`);
  };
  const setWindow = (columns?: number) => {
    // Until the grid is measured, retain the single-column navigation mode.
    visible = columns === undefined ? 0 : Math.min(length, Math.max(1, Math.floor(columns)));
    cursor.setAttribute('width', String(visible || Math.max(1, length / 500)));
    host.setAttribute('aria-valuemax', String(maxFirst() + 1));
    update(reported);
  };
  setWindow(windowColumns);
  host.addEventListener('msa-column-visible', event => {
    const column = (event as CustomEvent<number>).detail;
    if (Number.isFinite(column) && column !== reported) {
      wheelRemainder = 0;
      update(column);
    }
  });
  host.addEventListener('msa-window-columns', event => {
    const columns = (event as CustomEvent<number>).detail;
    if (Number.isFinite(columns) && columns > 0 && Math.min(columns, length) !== visible) setWindow(columns);
  });
  const choose = (column: number) => {
    const target = clamp(column);
    if (target === first) return;
    update(target);
    onColumn(target);
  };

  const dragEvents = ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'];
  let drag: {
    id: number; x: number; origin: number; scale: number; owner: EventTarget;
    resize?: (dx: number) => void;
  } | undefined;
  let handledPress = false;
  const point = (event: MouseEvent) => {
    // The modal's plot includes the host border. Map the painted track itself.
    const painted = cursor.ownerSVGElement?.getBoundingClientRect();
    const rect = painted?.width ? painted : plot.getBoundingClientRect();
    const x = event.clientX - rect.left;
    if (x < 0 || x >= rect.width) return;
    const scale = length / rect.width;
    return { column: x * scale, scale };
  };
  const press = (event: PointerEvent) => {
    if (event.button !== 0 || event.ctrlKey || drag) return;
    const edge = (event.target as HTMLElement).dataset?.msaEdge;
    const resizing = (edge === "left" || edge === "right") && visible > 0 && !!host.beginWindowResize;
    if (!resizing && !maxFirst()) return;
    if (event.pointerType === 'touch' && !event.isPrimary) return;
    const hit = point(event);
    if (!hit) return;
    event.preventDefault();
    host.classList.add('is-pointer');
    host.focus({ preventScroll: true });
    wheelRemainder = 0;
    // An overview of a long alignment may have a subpixel viewport.
    const padding = Math.max(0, ((event.pointerType === 'touch' ? 20 : 8) * hit.scale - visible) / 2);
    // When a window is only a few pixels wide the two grips shift inward
    // at the ends. Keep the space between them usable as a pan target.
    const inset = 26 * hit.scale;
    const center = Math.max(inset, Math.min(length - inset, first + visible / 2));
    const betweenGrips = host.beginWindowResize && Math.abs(hit.column - center) < 9 * hit.scale;
    const grabbed = event.currentTarget === plot && visible > 0 &&
      (event.target === cursor || betweenGrips || (hit.column >= first - padding && hit.column < first + visible + padding));
    const origin = grabbed || resizing ? first : clamp(hit.column);
    try {
      host.setPointerCapture?.(event.pointerId);
    } catch {
      // A moving pane can lose capture. Its document can still receive the drag.
    }
    const owner = host.hasPointerCapture?.(event.pointerId) || !host.isConnected ? host : host.ownerDocument;
    drag = { id: event.pointerId, x: event.clientX, origin, scale: hit.scale, owner };
    if (resizing) {
      // Preserve a usable movement range even for a subpixel window.
      const pixels = Math.max(32, visible / hit.scale);
      const resize = host.beginWindowResize!({ edge, fixed: edge === "left" ? first + visible : first });
      drag.resize = dx => resize(1 + (edge === "left" ? -dx : dx) / pixels);
      host.classList.add("is-resizing");
    }
    for (const type of dragEvents) owner.addEventListener(type, track, true);
    // A modal can also handle Escape through its own keymap before DOM events.
    host.ownerDocument.defaultView?.addEventListener("keydown", cancelDrag, true);
    host.ownerDocument.defaultView?.addEventListener("blur", stop);
    handledPress = true;
    host.classList.add('is-dragging');
    const ViewEvent = host.ownerDocument.defaultView?.CustomEvent ?? CustomEvent;
    host.dispatchEvent(new ViewEvent("msa-overview-grab", { detail: abortGesture }));
    choose(origin);
  };
  const stop = () => {
    if (!drag) return;
    const { id, owner } = drag;
    drag = undefined;
    for (const type of dragEvents) owner.removeEventListener(type, track, true);
    host.ownerDocument.defaultView?.removeEventListener("keydown", cancelDrag, true);
    host.ownerDocument.defaultView?.removeEventListener("blur", stop);
    host.classList.remove('is-dragging', 'is-resizing');
    if (host.hasPointerCapture?.(id)) host.releasePointerCapture(id);
    const ViewEvent = host.ownerDocument.defaultView?.Event ?? Event;
    host.dispatchEvent(new ViewEvent('msa-overview-release'));
  };
  const abortGesture = () => {
    drag?.resize?.(0);
    stop();
  };
  const cancelDrag = (event: KeyboardEvent) => {
    if (!drag || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    abortGesture();
  };
  const track = (event: Event) => {
    const { pointerId, clientX } = event as PointerEvent;
    if (!drag || pointerId !== drag.id) return;
    if (event.type === 'pointermove' || event.type === 'pointerup') {
      // Use the original grab point even across scroll echoes and clamped edges.
      if (drag.resize) drag.resize(clientX - drag.x);
      else choose(drag.origin + Math.round((clientX - drag.x) * drag.scale));
    } else {
      if (event.type === "pointercancel") drag.resize?.(0);
      handledPress = false;
    }
    if (event.type !== 'pointermove') stop();
  };
  host.addEventListener('blur', () => {
    host.classList.remove('is-pointer');
    stop();
  });

  const wheel = (event: WheelEvent) => {
    if (drag || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !maxFirst()) return;
    // Leave vertical scrolling to the pane. Shift also works on a one-axis wheel.
    if (!event.shiftKey && Math.abs(event.deltaX) < Math.abs(event.deltaY)) return;
    const delta = event.shiftKey && Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    if (!delta || (delta < 0 ? first === 0 : first === maxFirst())) return;
    const page = visible || 100;
    const width = cursor.ownerSVGElement?.getBoundingClientRect().width || plot.getBoundingClientRect().width;
    if (width <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (wheelRemainder * delta < 0) wheelRemainder = 0;
    const columnsPerUnit = event.deltaMode === event.DOM_DELTA_PAGE ? page
      : event.deltaMode === event.DOM_DELTA_LINE ? 1 : page / width;
    wheelRemainder += delta * columnsPerUnit;
    const step = Math.trunc(wheelRemainder);
    wheelRemainder -= step;
    choose(first + step);
  };
  for (const control of axis ? [plot, axis] : [plot]) {
    control.addEventListener('pointerdown', press);
    control.addEventListener('click', event => {
      // The click following release must not seek a second time at the grab offset.
      if (handledPress) { handledPress = false; return; }
      const hit = point(event);
      if (hit && event.button === 0 && !event.ctrlKey) choose(hit.column);
    });
    control.addEventListener('wheel', wheel, { passive: false });
  }

  host.addEventListener('keydown', event => {
    host.classList.remove('is-pointer');
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (drag && event.key === 'Escape') return cancelDrag(event);
    if (drag || !maxFirst()) return;
    const page = visible || 100;
    const targets: Record<string, number> = {
      ArrowLeft: first - 1, ArrowRight: first + 1, ArrowDown: first - 1, ArrowUp: first + 1,
      PageUp: first - page, PageDown: first + page, Home: 0, End: maxFirst(),
    };
    if (typeof targets[event.key] !== 'number') return;
    event.preventDefault();
    event.stopPropagation();
    wheelRemainder = 0;
    choose(targets[event.key]);
  });
}

/** Existing callers can still build a small overview synchronously. */
export function createMsaOverview(...args: Parameters<typeof buildMsaOverview>): HTMLElement {
  const steps = buildMsaOverview(...args);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** The dialog yields between SVG batches as well as between character batches. */
export async function createMsaOverviewYielding(yieldControl: () => Promise<void>, ...args: Parameters<typeof buildMsaOverview>): Promise<HTMLElement> {
  const steps = buildMsaOverview(...args);
  let step = steps.next();
  while (!step.done) { await yieldControl(); step = steps.next(); }
  return step.value;
}
