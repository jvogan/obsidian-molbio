import { reverseComplement } from "../plasmid/bio";
import type { App, KeymapEventHandler, Scope } from "obsidian";
import { msaResiduesThrough, msaSourceResidueNumber, type MsaRowSource } from "./msa-result-overview";

export interface MsaFindHit {
  row: number;
  start: number;
  end: number;
  strand: "forward" | "reverse";
  explicitGaps?: true;
}
interface FindRow { name: string; sequence: string; }
const MAX_HITS = 10_000;

/** Search residue strings, retaining alignment coordinates across gaps. */
export function findMsaMatches(
  rows: readonly FindRow[],
  query: string,
  alphabet: "dna" | "protein",
  bothStrands = false,
): { hits: MsaFindHit[]; truncated: boolean; error?: string } {
  let needle = query.toUpperCase().replace(/\s/g, "").replace(/\./g, "-");
  if (!needle) return { hits: [], truncated: false };
  if (!(alphabet === "dna" ? /^[ACGTURYSWKMBDHVN-]+$/ : /^[A-Z*-]+$/).test(needle)) {
    return { hits: [], truncated: false, error: "Enter sequence letters." };
  }
  if (alphabet === "dna") needle = needle.replace(/U/g, "T");
  const explicitGaps = needle.includes("-");
  const reverse = alphabet === "dna" && bothStrands
    ? needle.split("-").reverse().map(reverseComplement).join("-")
    : needle;
  const words: Array<[string, "forward" | "reverse"]> = [[needle, "forward"]];
  if (reverse !== needle) words.push([reverse, "reverse"]);
  const hits: MsaFindHit[] = [];
  for (let row = 0; row < rows.length; row++) {
    let seq = rows[row].sequence.toUpperCase();
    if (alphabet === "dna") seq = seq.replace(/U/g, "T");
    seq = seq.replace(/\./g, "-");
    const text = explicitGaps ? seq : seq.replace(/-/g, "");
    if (!words.some(([word]) => text.includes(word))) continue;
    // One row map is shared by every occurrence; each hit keeps only bounds.
    const columns: number[] = [];
    for (let col = 0; col < seq.length; col++) {
      if (explicitGaps || seq[col] !== "-") columns.push(col);
    }
    const found: MsaFindHit[] = [];
    for (const [word, strand] of words) {
      let strandCount = 0;
      for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
        found.push({ row, start: columns[at], end: columns[at + word.length - 1], strand, ...(explicitGaps ? { explicitGaps: true as const } : {}) });
        // Each strand contributes at most the first MAX_HITS + 1 candidates;
        // sorting their union still yields the globally earliest MAX_HITS.
        if (++strandCount > MAX_HITS) break;
      }
    }
    found.sort((a, b) => a.start - b.start || (a.strand === "forward" ? -1 : 1));
    for (const hit of found) {
      if (hits.length === MAX_HITS) return { hits, truncated: true };
      hits.push(hit);
    }
  }
  return { hits, truncated: false };
}

export interface MsaFindControl {
  root: HTMLElement;
  current(): MsaFindHit | null;
  focus(): void;
  clear(): void;
  hasQuery(): boolean;
}

export interface MsaFindOptions {
  /** Optional reference row for showing 1-based reference coordinates on each match. */
  referenceRow?: {
    name: string;
    sequence: string;
    source?: MsaRowSource;
    length?: number;
  };
}

/** Format the reference source coordinate(s) spanned by an alignment hit, or "" if only gaps. */
function formatFindReferenceCoords(
  hit: MsaFindHit,
  ref: NonNullable<MsaFindOptions["referenceRow"]>,
): string {
  const totalLen = ref.length ?? msaResiduesThrough(ref.sequence, ref.sequence.length - 1);
  if (totalLen <= 0) return "";
  const first = (hit.start > 0 ? msaResiduesThrough(ref.sequence, hit.start - 1) : 0) + 1;
  const last = msaResiduesThrough(ref.sequence, hit.end);
  if (last < first) return "";
  const startCoord = msaSourceResidueNumber(first, totalLen, ref.source);
  const endCoord = msaSourceResidueNumber(last, totalLen, ref.source);
  return startCoord === endCoord
    ? `${ref.name} ${startCoord.toLocaleString()}`
    : `${ref.name} ${startCoord.toLocaleString()}–${endCoord.toLocaleString()}`;
}

/** Search keyboard handlers are local to the control. */
export function createMsaFind(
  host: HTMLElement,
  rows: readonly FindRow[],
  alphabet: "dna" | "protein",
  onHit: (hit: MsaFindHit | null) => void,
  options?: MsaFindOptions,
): MsaFindControl {
  const root = host.createDiv({ cls: "molbio-msa-find" });
  const input = root.createEl("input", { attr: { type: "search", "aria-label": "Find sequence in alignment", placeholder: "Find sequence (- for gap)" } });
  const hint = "Spaces are ignored. Matches cross gaps unless you type a dash.";
  input.setAttribute("aria-description", alphabet === "dna" ? hint + " T and U match each other." : hint);
  let both: HTMLInputElement | null = null;
  if (alphabet === "dna") {
    const label = root.createEl("label");
    both = label.createEl("input", { attr: { type: "checkbox" } });
    label.append(" Both strands");
  }
  const previous = root.createEl("button", { text: "Previous", attr: { type: "button", "aria-label": "Previous match" } });
  const next = root.createEl("button", { text: "Next", attr: { type: "button", "aria-label": "Next match" } });
  const clear = root.createEl("button", { text: "Clear", attr: { type: "button", "aria-label": "Clear alignment search" } });
  const hintEl = root.createSpan({
    cls: "molbio-msa-find-hint",
    text: alphabet === "dna" ? "Crosses gaps · T=U" : "Crosses gaps",
  });
  void hintEl;
  const status = root.createSpan({ attr: { role: "status", "aria-live": "polite" } });
  let hits: MsaFindHit[] = [];
  let index = -1;
  let truncated = false;
  const current = () => hits[index] ?? null;
  const show = () => {
    const hit = current();
    previous.disabled = next.disabled = !hit;
    clear.disabled = input.value.length === 0;
    const refCoords = hit && options?.referenceRow ? formatFindReferenceCoords(hit, options.referenceRow) : "";
    status.textContent = hit
      ? `${index + 1} of ${hits.length}${truncated ? "+" : ""} · ${rows[hit.row].name} · columns ${hit.start + 1}–${hit.end + 1}${refCoords ? ` · ${refCoords}` : ""}${both?.checked ? ` · ${hit.strand}` : ""}`
      : "";
    onHit(hit);
  };
  const update = () => {
    const result = findMsaMatches(rows, input.value, alphabet, both?.checked);
    hits = result.hits;
    truncated = result.truncated;
    index = hits.length ? 0 : -1;
    show();
    if (!hits.length && input.value.trim()) status.textContent = result.error ?? "No matches";
  };
  const step = (direction: number) => {
    if (!hits.length) return;
    index = (index + direction + hits.length) % hits.length;
    show();
  };
  input.addEventListener("input", update);
  both?.addEventListener("change", update);
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && input.value) {
      event.stopPropagation();
      clearQuery();
    }
  });
  previous.addEventListener("click", () => step(-1));
  next.addEventListener("click", () => step(1));
  const clearQuery = () => {
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  clear.addEventListener("click", () => {
    clearQuery();
    input.focus();
  });
  previous.disabled = next.disabled = clear.disabled = true;
  return { root, current, focus: () => { input.focus(); input.select(); }, clear: clearQuery, hasQuery: () => input.value.length > 0 };
}

/** Scope Mod+F to the alignment surface, leaving other views to Obsidian. */
export function bindMsaFindShortcut(surface: HTMLElement, find: MsaFindControl, app?: App, parent?: Scope): () => void {
  const onKeydown = (event: KeyboardEvent): void => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      find.focus();
    }
  };
  surface.addEventListener("keydown", onKeydown);
  // Obsidian's keymap runs before DOM bubbling. While the alignment has
  // focus, a child scope gets the shortcut and lets other keys reach its parent.
  let active = false;
  let disposed = false;
  let observer: MutationObserver | null = null;
  const scopeParent = parent ?? app?.scope;
  const ScopeCtor = scopeParent?.constructor as (new (parent?: Scope) => Scope) | undefined;
  const scope = app?.keymap && scopeParent && ScopeCtor ? new ScopeCtor(scopeParent) : null;
  let escapeHandler: KeymapEventHandler | undefined;
  const syncEscape = () => {
    if (!scope) return;
    const canClear = find.hasQuery() && find.root.contains(surface.ownerDocument.activeElement);
    if (canClear && !escapeHandler) {
      escapeHandler = scope.register([], "Escape", event => {
        if (event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        find.clear();
        return false;
      });
    } else if (!canClear && escapeHandler) {
      scope.unregister(escapeHandler);
      escapeHandler = undefined;
    }
  };
  const deactivate = () => {
    if (!active || !scope) return;
    app!.keymap.popScope(scope);
    active = false;
    observer?.disconnect();
    observer = null;
  };
  if (scope) {
    scope.register(["Mod"], "f", event => {
      if (event.isComposing) return;
      if (!surface.contains(surface.ownerDocument.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      find.focus();
      return false;
    });
  }
  const onFocusIn = () => {
    if (!scope || disposed) return;
    syncEscape();
    if (active) return;
    app!.keymap.pushScope(scope);
    active = true;
    const Observer = surface.ownerDocument.defaultView?.MutationObserver;
    if (Observer) {
      observer = new Observer(() => { if (!surface.isConnected) deactivate(); });
      observer.observe(surface.ownerDocument, { childList: true, subtree: true });
    }
  };
  const onFocusOut = () => {
    queueMicrotask(() => {
      if (!disposed && !surface.contains(surface.ownerDocument.activeElement)) deactivate();
    });
  };
  find.root.addEventListener("input", syncEscape);
  surface.addEventListener("focusin", onFocusIn);
  surface.addEventListener("focusout", onFocusOut);
  return () => {
    disposed = true;
    deactivate();
    surface.removeEventListener("keydown", onKeydown);
    find.root.removeEventListener("input", syncEscape);
    surface.removeEventListener("focusin", onFocusIn);
    surface.removeEventListener("focusout", onFocusOut);
  };
}

const markedCells = new WeakMap<HTMLElement, HTMLElement[]>();

/** Return the first visible match cell so navigation can reveal it directly. */
export function paintMsaFindHit(root: HTMLElement, hit: MsaFindHit | null): HTMLElement | undefined {
  for (const cell of markedCells.get(root) ?? []) cell.classList.remove("is-msa-find-hit");
  markedCells.delete(root);
  if (!hit) return;
  const marked: HTMLElement[] = [];
  for (const row of Array.from(root.querySelectorAll<HTMLElement>(`[data-msa-find-row="${hit.row}"]`))) {
    for (const cell of Array.from(row.querySelectorAll<HTMLElement>("[data-msa-column]"))) {
      const col = Number(cell.dataset.msaColumn) - 1;
      if (col < hit.start || col > hit.end) continue;
      const actual = cell.dataset.msaResidue ?? cell.textContent;
      if (!hit.explicitGaps && (actual === "-" || actual === ".")) continue;
      cell.classList.add("is-msa-find-hit");
      marked.push(cell);
    }
  }
  if (marked.length) markedCells.set(root, marked);
  return marked[0];
}
