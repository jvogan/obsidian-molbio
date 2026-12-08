import { alignmentSourcePosition, reverseWrappedAlignmentPosition } from "../plasmid/alignment-render";
import { writeCloningNoteMetadata } from "../cloning-note-metadata";
import type { VaultPlasmid } from "../vault-utils";
import type { VaultRevision } from "../vault-revision";

/** A sequence source shown by the pairwise-alignment modal. */
export interface AlignmentSourceOption {
  /** Stable vault identity used as the native option value. */
  path: string;
  /** Concise human label, with source context only when needed. Outputs (copied FASTA headers, saved notes) use it. */
  label: string;
  /** What the picker shows: the plain name where it does not repeat, and the length ("pUC19 · 2,686 bp"). Display only. */
  pickerLabel?: string;
  /** Parsed plasmid name used for result copy and duplicate detection. */
  name: string;
  /** Note basename, without the Markdown extension. */
  basename: string;
  isPrivate?: boolean;
}

export interface AlignmentSourceRevision {
  role: "A" | "B";
  path: string;
  revision: VaultRevision;
}

export interface PairwiseAlignmentNoteInput {
  title: string;
  modeLabel: string;
  summary: string;
  labelA: string;
  labelB: string;
  alignedA: string;
  alignedB: string;
  /** Source coordinate of the first aligned base of A, and of B; default 1. */
  startA?: number;
  startB?: number;
  sourceNotePaths: readonly string[];
  sourceRevisions?: readonly AlignmentSourceRevision[];
  rotationNote?: string;
  /** The dialog's headline when it names one replaced region; the note says it instead of listing every gap column. */
  replacement?: string;
  /** Circular source lengths for wrapped coordinate readouts. */
  sourceALength?: number;
  sourceBLength?: number;
  endA?: number;
  endB?: number;
  reverseWrappedB?: boolean;
  isPrivate?: boolean;
}

/**
 * Columns per saved block. Below 1,000,000 bp a row has at most 39
 * characters. LV20 measured a 520 px pane's reading view holding 42
 * (a 365 px code box at 8.65 px per character); 36 columns wrapped.
 */
const PAIRWISE_NOTE_COLUMNS = 30;
/** Differences listed above the blocks; the match lines mark every one. */
const PAIRWISE_NOTE_DIFFERENCE_LIMIT = 10;

function formatNoteCoordinate(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * EMBOSS-style blocks of row A, a match line (`|` match, `.` mismatch, space
 * at a gap) and row B, each row led by its letter and the source coordinate
 * of its first base; plus the differences, with both coordinates.
 */
function pairwiseAlignmentNoteBody(input: PairwiseAlignmentNoteInput): { differences: string[]; blocks: string[] } {
  const { alignedA, alignedB } = input;
  if (alignedA.length === 0) return { differences: ["No aligned columns."], blocks: [] };
  // Bases of each sequence before the current column, in source coordinates.
  let basesA = Math.max(1, input.startA ?? 1) - 1;
  let basesB = input.reverseWrappedB ? 0 : Math.max(1, input.startB ?? 1) - 1;
  const positionB = (position: number) => input.reverseWrappedB && input.startB && input.sourceBLength
    ? reverseWrappedAlignmentPosition(input.startB, position, input.sourceBLength)
    : alignmentSourcePosition(position, input.sourceBLength);
  let differenceCount = 0;
  const listed: string[] = [];
  const rows: Array<{ startA: string; startB: string; rowA: string; match: string; rowB: string }> = [];
  for (let start = 0; start < alignedA.length; start += PAIRWISE_NOTE_COLUMNS) {
    const rowA = alignedA.slice(start, start + PAIRWISE_NOTE_COLUMNS);
    const rowB = alignedB.slice(start, start + PAIRWISE_NOTE_COLUMNS);
    // Rows number bases as the alignment view does, without separators.
    const startA = String(alignmentSourcePosition(basesA + 1, input.sourceALength));
    const startB = String(positionB(basesB + 1));
    let match = "";
    for (let i = 0; i < rowA.length; i++) {
      const a = rowA[i];
      const b = rowB[i] ?? "-";
      if (a !== "-") basesA++;
      if (b !== "-") basesB++;
      match += a === "-" || b === "-" ? " " : a === b ? "|" : ".";
      if (a === b) continue;
      differenceCount++;
      if (listed.length < PAIRWISE_NOTE_DIFFERENCE_LIMIT) {
        // A gap takes the coordinate of the base before it.
        listed.push(`${a}→${b} at A ${formatNoteCoordinate(alignmentSourcePosition(Math.max(basesA, 1), input.sourceALength))} · B ${formatNoteCoordinate(positionB(Math.max(basesB, 1)))}`);
      }
    }
    rows.push({ startA, startB, rowA, match, rowB });
  }
  const width = rows.reduce((max, row) => Math.max(max, row.startA.length, row.startB.length), 1);
  const blocks = rows.flatMap((row, index) => [
    ...(index > 0 ? [""] : []),
    `A ${row.startA.padStart(width)} ${row.rowA}`,
    `${" ".repeat(width + 3)}${row.match}`.trimEnd(),
    `B ${row.startB.padStart(width)} ${row.rowB}`,
  ]);
  const remaining = differenceCount - listed.length;
  const differences = differenceCount === 0
    ? ["No differences."]
    : [
      `${formatNoteCoordinate(differenceCount)} difference${differenceCount === 1 ? "" : "s"}:`,
      ...listed.map((difference) => `- ${difference}`),
      ...(remaining > 0 ? [`- and ${formatNoteCoordinate(remaining)} more.`] : []),
    ];
  return { differences, blocks };
}

/**
 * Serialize a saved alignment with the exact vault notes used to make it. The
 * source notes are listed once, in `molbio-parent-notes`; the reviewed source
 * revisions go in the hidden provenance block that other cloning notes use, so
 * Properties does not show them as raw JSON.
 */
export function buildPairwiseAlignmentNote(input: PairwiseAlignmentNoteInput): string {
  const paths = [...new Set(input.sourceNotePaths.map((path) => path.trim()).filter(Boolean))];
  const frontmatter = [
    "---",
    "type: molbio-operation-report",
    "molbio-kind: operation-report",
    "kind: alignment",
    "molbio-operation: pairwise-alignment",
    "molbio-operation-status: succeeded",
    ...(paths.length > 0 ? [
      "molbio-parent-notes:",
      ...paths.map((path) => `  - ${JSON.stringify(path)}`),
    ] : []),
    ...(input.isPrivate ? ["private: true"] : []),
    "---",
  ];
  const { differences, blocks } = pairwiseAlignmentNoteBody(input);
  const wrappedSpan = (row: string, start?: number, end?: number, reversed = false): string[] =>
    start && end && (reversed ? end > start : end < start) ? [`${row} span ${formatNoteCoordinate(start)}–${formatNoteCoordinate(end)} (wraps).`, ""] : [];
  const note = [
    ...frontmatter,
    "",
    `# ${input.title.replace(/[\r\n]+/g, " ")}`,
    "",
    `${input.modeLabel} · ${input.summary}`,
    "",
    ...(input.rotationNote ? [input.sourceBLength
      ? `${input.rotationNote.replace(/\.$/, "")} (${input.sourceBLength.toLocaleString("en-US")} bp, circular).`
      : input.rotationNote, ""] : []),
    ...wrappedSpan("A", input.startA, input.endA),
    ...wrappedSpan("B", input.startB, input.endB, input.reverseWrappedB),
    ...(input.replacement ? [`${input.replacement}.`] : differences),
    "",
    "```text",
    `A: ${input.labelA.replace(/[\r\n]+/g, " ")}`,
    `B: ${input.labelB.replace(/[\r\n]+/g, " ")}`,
    "",
    ...blocks,
    "```",
    "",
  ].join("\n");
  return input.sourceRevisions?.length
    ? writeCloningNoteMetadata(note, { "molbio-source-revisions": input.sourceRevisions })
    : note;
}

interface AlignmentSourceCandidate extends AlignmentSourceOption {
  parent: string;
  lengthBp: number;
}

function basenameFromPath(path: string): string {
  const leaf = path.split("/").filter(Boolean).pop() ?? path;
  return leaf.replace(/\.md$/i, "") || leaf;
}

function parentFromPath(path: string): string {
  const segments = path.split("/").filter(Boolean);
  segments.pop();
  return segments.join("/") || "Vault root";
}

function countBy<T>(values: readonly T[], keyFor: (value: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    const key = keyFor(value).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Build the pairwise-alignment picker inventory.
 *
 * Alignment cannot run without stored bases, so sequence-less and blank
 * plasmids are omitted instead of being offered as choices that fail after
 * the user presses Align. Paths remain the identity even when two folders
 * contain notes with the same basename.
 */
export function buildAlignmentSourceOptions(
  plasmids: readonly VaultPlasmid[],
): AlignmentSourceOption[] {
  const candidates: AlignmentSourceCandidate[] = plasmids
    .filter((vp) => (
      vp.hasSequence
      && typeof vp.plasmid.sequence === "string"
      && vp.plasmid.sequence.trim().length > 0
    ))
    .map((vp) => {
      const basename = basenameFromPath(vp.path);
      const name = vp.name.trim() || basename;
      return {
        path: vp.path,
        label: name,
        name,
        basename,
        parent: parentFromPath(vp.path),
        isPrivate: vp.isPrivate === true,
        lengthBp: vp.plasmid.sequence!.length,
      };
    });

  const basenameCounts = countBy(candidates, (source) => source.basename);
  const nameCounts = countBy(candidates, (source) => source.name);

  return candidates.map((source) => {
    const duplicateBasename = (basenameCounts.get(source.basename.toLowerCase()) ?? 0) > 1;
    const duplicateName = (nameCounts.get(source.name.toLowerCase()) ?? 0) > 1;
    let label = source.name;
    if (duplicateBasename) {
      label = `${source.name} — ${source.parent}`;
    } else if (duplicateName) {
      label = `${source.name} — ${source.basename}`;
    }
    // The picker only: the note named like its plasmid keeps the plain name (no "pUC19 — pUC19"), and each shows its length.
    const shown = !duplicateBasename && duplicateName && source.basename.toLowerCase() === source.name.toLowerCase()
      ? source.name : label;
    return {
      path: source.path,
      label,
      pickerLabel: `${shown} · ${formatNoteCoordinate(source.lengthBp)} bp`,
      name: source.name,
      basename: source.basename,
      ...(source.isPrivate ? { isPrivate: true } : {}),
    };
  });
}

export interface AlignmentSourceDefaultIndices {
  a: number;
  b: number;
}

/** Pick deterministic defaults from the already-eligible source inventory. */
export function chooseAlignmentSourceDefaultIndices(
  sources: readonly AlignmentSourceOption[],
  activePath: string | null,
): AlignmentSourceDefaultIndices {
  if (sources.length === 0) return { a: -1, b: -1 };

  const testPrefix = /^(__test_|__fixture_|__write_check)/i;
  const activeIndex = activePath === null
    ? -1
    : sources.findIndex((source) => source.path === activePath);
  const firstNormalIndex = sources.findIndex((source) => !testPrefix.test(source.basename));
  const a = activeIndex !== -1
    ? activeIndex
    : firstNormalIndex !== -1
      ? firstNormalIndex
      : 0;

  const nextNormalIndex = sources.findIndex(
    (source, index) => index !== a && !testPrefix.test(source.basename),
  );
  if (nextNormalIndex !== -1) return { a, b: nextNormalIndex };

  const anyOtherIndex = sources.findIndex((_source, index) => index !== a);
  return { a, b: anyOtherIndex !== -1 ? anyOtherIndex : a };
}

/**
 * Return the active plasmid path when Pairwise Alignment can recover it in
 * place by adding bases. Invalid/non-plasmid notes are absent from the vault
 * inventory and therefore never receive a misleading recovery action.
 */
export function findAlignmentRecoveryPath(
  plasmids: readonly VaultPlasmid[],
  activePath: string | null,
): string | null {
  if (!activePath) return null;
  const active = plasmids.find((plasmid) => plasmid.path === activePath);
  if (!active) return null;
  const sequence = active.plasmid.sequence;
  return typeof sequence === "string" && sequence.trim().length > 0
    ? null
    : active.path;
}
