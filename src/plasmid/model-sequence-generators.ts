import type { ModelSequenceCodingContext } from "./model-sequence-context";
import type { MotifConstraint } from "./motif-constraints";
import { parsePrositePattern } from "./prosite-pattern";
import type { Plasmid } from "./types";

export type ModelSequenceProposalModelId =
  | "deterministic-sequence-generator"
  | "evo2-sequence-model"
  | "carbon-500m-sequence-model"
  | "carbon-3b-sequence-model"
  | "carbon-8b-sequence-model"
  | "esm-c-protein-model"
  | "esm3-protein-model";

export type ModelSequenceModelFamily = "builtin" | "evo" | "carbon" | "esm";

export interface ModelSequenceModelMetadata {
  id: ModelSequenceProposalModelId;
  label: string;
  shortLabel: string;
  family: ModelSequenceModelFamily;
  icon: string;
  description: string;
  localModuleRecipe: boolean;
  proteinCodingModel: boolean;
}

export interface ModelSequenceGenerationSelection {
  startBp: number;
  endBp: number;
  sequenceAvailable?: boolean;
  sequencePreview?: string;
  sequencePreviewTruncatedBp?: number;
}

export interface BuildDeterministicModelSequenceProposalInput {
  filePath?: string | null;
  plasmid: (Pick<Plasmid, "name" | "sequence"> & Partial<Pick<Plasmid, "length">>) | null;
  selection?: ModelSequenceGenerationSelection | null;
  codingContext?: ModelSequenceCodingContext | null;
  motifConstraints?: MotifConstraint[];
}

export type BuildDeterministicModelSequenceProposalResult =
  | { ok: true; proposal: Record<string, unknown> }
  | { ok: false; reason: string };

export const MODEL_SEQUENCE_PROPOSAL_MODELS: readonly ModelSequenceModelMetadata[] = [
  {
    id: "deterministic-sequence-generator",
    label: "Deterministic Sequence Generator",
    shortLabel: "Deterministic",
    family: "builtin",
    icon: "test-tube-2",
    description: "Local offline preview generator: makes a repeatable sequence proposal that is not biologically optimized.",
    localModuleRecipe: false,
    proteinCodingModel: false,
  },
  {
    id: "evo2-sequence-model",
    label: "Evo 2 Sequence Model",
    shortLabel: "Evo 2",
    family: "evo",
    icon: "sparkles",
    description: "DNA/RNA sequence proposal adapter for reviewed local Evo 2 runners.",
    localModuleRecipe: true,
    proteinCodingModel: false,
  },
  {
    id: "carbon-500m-sequence-model",
    label: "Carbon 500M Sequence Model",
    shortLabel: "Carbon 500M",
    family: "carbon",
    icon: "dna",
    description: "Small Carbon-family DNA/RNA proposal adapter for quick draft proposals.",
    localModuleRecipe: true,
    proteinCodingModel: false,
  },
  {
    id: "carbon-3b-sequence-model",
    label: "Carbon 3B Sequence Model",
    shortLabel: "Carbon 3B",
    family: "carbon",
    icon: "dna",
    description: "Flagship Carbon-family DNA/RNA proposal adapter.",
    localModuleRecipe: true,
    proteinCodingModel: false,
  },
  {
    id: "carbon-8b-sequence-model",
    label: "Carbon 8B Sequence Model",
    shortLabel: "Carbon 8B",
    family: "carbon",
    icon: "dna",
    description: "Higher-capacity Carbon-family DNA/RNA proposal adapter.",
    localModuleRecipe: true,
    proteinCodingModel: false,
  },
  {
    id: "esm-c-protein-model",
    label: "ESM-C Protein Model",
    shortLabel: "ESM-C",
    family: "esm",
    icon: "brain-circuit",
    description: "ESM Cambrian protein proposal adapter with codon-aware back-translation review.",
    localModuleRecipe: true,
    proteinCodingModel: true,
  },
  {
    id: "esm3-protein-model",
    label: "ESM3 Protein Model",
    shortLabel: "ESM3",
    family: "esm",
    icon: "brain-circuit",
    description: "ESM3 protein generation/repair adapter with codon-aware nucleotide proposal review.",
    localModuleRecipe: true,
    proteinCodingModel: true,
  },
] as const;

export const MODEL_SEQUENCE_RECIPE_IDS = MODEL_SEQUENCE_PROPOSAL_MODELS
  .filter((model) => model.localModuleRecipe)
  .map((model) => model.id);

export const MODEL_SEQUENCE_RECOMMENDED_MODULE_IDS: readonly ModelSequenceProposalModelId[] = [
  "evo2-sequence-model",
  "carbon-3b-sequence-model",
  "esm-c-protein-model",
  "esm3-protein-model",
];

const MODEL_SEQUENCE_METADATA_BY_ID = new Map(
  MODEL_SEQUENCE_PROPOSAL_MODELS.map((model) => [model.id, model]),
);

export function isModelSequenceProposalModelId(value: string): value is ModelSequenceProposalModelId {
  return MODEL_SEQUENCE_METADATA_BY_ID.has(value as ModelSequenceProposalModelId);
}

export function modelSequenceModelMetadata(id: string): ModelSequenceModelMetadata {
  return MODEL_SEQUENCE_METADATA_BY_ID.get(id as ModelSequenceProposalModelId) ?? {
    id: id as ModelSequenceProposalModelId,
    label: id,
    shortLabel: id,
    family: "builtin",
    icon: "cpu",
    description: "Custom sequence proposal adapter.",
    localModuleRecipe: false,
    proteinCodingModel: false,
  };
}

export function isProteinModelSequenceModule(moduleId: string): boolean {
  const known = MODEL_SEQUENCE_METADATA_BY_ID.get(moduleId as ModelSequenceProposalModelId);
  if (known) return known.proteinCodingModel;
  return /\besm\b|esm-|esm_/i.test(moduleId);
}

export function modelSequenceProposalLabel(moduleId: string): string {
  return `${modelSequenceModelMetadata(moduleId).shortLabel} candidate`;
}

export function buildDeterministicModelSequenceProposal(
  input: BuildDeterministicModelSequenceProposalInput,
): BuildDeterministicModelSequenceProposalResult {
  if (!input.plasmid) {
    return { ok: false, reason: "Open a plasmid note before building a deterministic sequence proposal." };
  }
  const plasmid = input.plasmid;
  const hasSequence = !!plasmid.sequence;
  const selection = input.selection ?? null;
  const target = buildDeterministicTarget(input.filePath, plasmid.name, selection);
  const seed = deterministicSeed(input.filePath, plasmid.name, selection, input.codingContext ?? null);

  if (hasSequence) {
    if (!selection) {
      return { ok: false, reason: "Select a sequence range before building a deterministic sequence edit." };
    }
    const length = selectedLength(selection);
    if (length < 1) {
      return { ok: false, reason: "Selected deterministic sequence range must be at least 1 bp." };
    }
    const original = selection.sequenceAvailable === true && selection.sequencePreviewTruncatedBp === 0
      ? normalizeDna(selection.sequencePreview ?? "")
      : "";
    const motifSeededSequence = applyDeterministicMotifConstraints(deterministicDnaSequence(length, seed), {
      motifConstraints: input.motifConstraints ?? [],
      codingContext: input.codingContext ?? null,
    });
    const sequence = input.motifConstraints?.length
      ? motifSeededSequence
      : avoidIdenticalReplacement(motifSeededSequence, original);
    return {
      ok: true,
      proposal: {
        kind: "model-sequence-proposal",
        model: "deterministic-sequence-generator",
        target,
        ...(input.motifConstraints?.length ? { motifConstraints: input.motifConstraints } : {}),
        task: "modify-sequence",
        intent: "modify-sequence",
        instructions: "Built-in offline preview proposal. Review before applying.",
        proposals: [
          {
            label: "Deterministic replacement",
            sequence,
            rationale: input.motifConstraints?.length
              ? "Generated locally from target metadata and the requested motif constraints."
              : "Generated locally from target metadata with no model runtime or network access.",
            confidence: 1,
            warnings: ["Offline preview only; not biologically optimized."],
          },
        ],
        warnings: ["Offline preview generator; connect a sequence model adapter for biological design."],
      },
    };
  }

  const length = Number(plasmid.length);
  if (!Number.isInteger(length) || length < 1) {
    return { ok: false, reason: "Plasmid length is required for deterministic full-sequence generation." };
  }
  return {
    ok: true,
    proposal: {
      kind: "model-sequence-proposal",
      model: "deterministic-sequence-generator",
      target,
      ...(input.motifConstraints?.length ? { motifConstraints: input.motifConstraints } : {}),
      task: "fill-sequence",
      intent: "fill-sequence",
      instructions: "Built-in offline preview proposal. Review before applying.",
      proposals: [
        {
          label: "Deterministic full sequence",
          fullSequence: applyDeterministicMotifConstraints(deterministicDnaSequence(length, seed), {
            motifConstraints: input.motifConstraints ?? [],
            codingContext: input.codingContext ?? null,
          }),
          rationale: input.motifConstraints?.length
            ? "Generated locally from target metadata and the requested motif constraints."
            : "Generated locally from target metadata with no model runtime or network access.",
          confidence: 1,
          warnings: ["Offline preview only; not biologically optimized."],
        },
      ],
      warnings: ["Offline preview generator; connect a sequence model adapter for biological design."],
    },
  };
}

export function deterministicDnaSequence(length: number, seed: string): string {
  const len = Math.max(0, Math.trunc(length));
  const alphabet = "ACGT";
  let state = fnv1a(seed || "molbio-deterministic-sequence-generator");
  let out = "";
  for (let i = 0; i < len; i++) {
    state ^= i + 0x9e3779b9;
    state = Math.imul(state, 1664525) + 1013904223;
    out += alphabet[(state >>> 0) % alphabet.length];
  }
  return out;
}

function buildDeterministicTarget(
  path: string | null | undefined,
  plasmidName: string,
  selection: ModelSequenceGenerationSelection | null,
): Record<string, unknown> {
  const target: Record<string, unknown> = {
    path: path ?? undefined,
    plasmidName,
  };
  if (selection) {
    target.range = {
      start: selection.startBp,
      end: selection.endBp,
    };
  }
  return target;
}

function selectedLength(selection: ModelSequenceGenerationSelection): number {
  if (selection.sequenceAvailable === true && selection.sequencePreviewTruncatedBp === 0) {
    const sequence = normalizeDna(selection.sequencePreview ?? "");
    if (sequence.length > 0) return sequence.length;
  }
  return Math.abs(selection.endBp - selection.startBp) + 1;
}

function deterministicSeed(
  filePath: string | null | undefined,
  plasmidName: string,
  selection: ModelSequenceGenerationSelection | null,
  codingContext: ModelSequenceCodingContext | null,
): string {
  return [
    filePath ?? "",
    plasmidName,
    selection ? `${selection.startBp}:${selection.endBp}` : "full",
    codingContext?.feature.name ?? "",
    codingContext?.codonWindow.sequence ?? "",
  ].join("|");
}

function normalizeDna(sequence: string): string {
  return sequence.replace(/\s+/g, "").toUpperCase().replace(/[^ACGTN]/g, "N");
}

function applyDeterministicMotifConstraints(
  sequence: string,
  input: { motifConstraints: MotifConstraint[]; codingContext: ModelSequenceCodingContext | null },
): string {
  let current = sequence;
  for (const constraint of input.motifConstraints) {
    if (constraint.severity === "warning") continue;
    if (constraint.mode === "avoid") {
      current = breakSimpleDnaMotif(current, concreteDnaMotif(constraint.pattern));
      continue;
    }
    if (constraint.kind === "protein-prosite" && input.codingContext) {
      const motifDna = concreteProteinMotifDna(constraint.pattern);
      if (motifDna && motifDna.length <= current.length) current = spliceAt(current, motifDna, 0);
      continue;
    }
    if (constraint.kind === "dna-iupac" || constraint.kind === "dna-prosite-like") {
      const motifDna = concreteDnaMotif(constraint.pattern);
      if (motifDna && motifDna.length <= current.length) current = spliceAt(current, motifDna, 0);
    }
  }
  return current;
}

const PREFERRED_TEST_CODONS: Record<string, string> = {
  A: "GCT",
  C: "TGT",
  D: "GAT",
  E: "GAA",
  F: "TTT",
  G: "GGT",
  H: "CAT",
  I: "ATT",
  K: "AAA",
  L: "CTG",
  M: "ATG",
  N: "AAT",
  P: "CCT",
  Q: "CAA",
  R: "CGT",
  S: "TCT",
  T: "ACT",
  V: "GTG",
  W: "TGG",
  Y: "TAT",
};

function concreteProteinMotifDna(pattern: string): string | null {
  const parsed = parsePrositePattern(pattern);
  if (!parsed.ok) return null;
  const aminoAcids = parsed.pattern.elements.flatMap((element) =>
    Array.from({ length: element.min }, () => element.allowed[0])
  );
  const codons = aminoAcids.map((aa) => PREFERRED_TEST_CODONS[aa]);
  return codons.every(Boolean) ? codons.join("") : null;
}

const DNA_CODE_ALLOWED: Record<string, string> = {
  A: "A",
  C: "C",
  G: "G",
  T: "T",
  U: "T",
  N: "A",
  R: "A",
  Y: "C",
  W: "A",
  S: "C",
  K: "G",
  M: "A",
  B: "C",
  D: "A",
  H: "A",
  V: "A",
};

function concreteDnaMotif(pattern: string): string | null {
  const source = pattern.replace(/\s+/g, "").toUpperCase().replace(/\.$/, "");
  let body = source;
  if (body.startsWith("<")) body = body.slice(1);
  if (body.endsWith(">")) body = body.slice(0, -1);
  let index = 0;
  let out = "";
  while (index < body.length) {
    if (body[index] === "-") {
      index++;
      continue;
    }
    const parsed = concreteDnaToken(body, index);
    if (!parsed) return null;
    out += parsed.base.repeat(parsed.repeat);
    index = parsed.nextIndex;
  }
  return out || null;
}

function concreteDnaToken(source: string, index: number): { base: string; repeat: number; nextIndex: number } | null {
  const ch = source[index];
  let base: string | null = null;
  let nextIndex = index + 1;
  if (ch === "[") {
    const end = source.indexOf("]", index + 1);
    if (end < 0) return null;
    base = firstConcreteDnaCode(source.slice(index + 1, end));
    nextIndex = end + 1;
  } else if (ch === "{") {
    const end = source.indexOf("}", index + 1);
    if (end < 0) return null;
    const excluded = source.slice(index + 1, end);
    base = "ACGT".split("").find((candidate) => !excluded.includes(candidate)) ?? null;
    nextIndex = end + 1;
  } else {
    base = DNA_CODE_ALLOWED[ch] ?? null;
  }
  if (!base) return null;
  const repetition = concreteDnaRepeat(source, nextIndex);
  return { base, repeat: repetition.repeat, nextIndex: repetition.nextIndex };
}

function concreteDnaRepeat(source: string, index: number): { repeat: number; nextIndex: number } {
  const opener = source[index];
  if (opener !== "(" && opener !== "{") return { repeat: 1, nextIndex: index };
  const closer = opener === "(" ? ")" : "}";
  const end = source.indexOf(closer, index + 1);
  if (end < 0) return { repeat: 1, nextIndex: index };
  const match = /^(\d+)(?:,\d+)?$/.exec(source.slice(index + 1, end));
  if (!match) return opener === "{" ? { repeat: 1, nextIndex: index } : { repeat: 1, nextIndex: end + 1 };
  return { repeat: Math.max(1, Number(match[1])), nextIndex: end + 1 };
}

function firstConcreteDnaCode(codes: string): string | null {
  for (const code of codes) {
    const base = DNA_CODE_ALLOWED[code];
    if (base) return base;
  }
  return null;
}

function spliceAt(sequence: string, insert: string, offset: number): string {
  const start = Math.max(0, Math.min(offset, Math.max(0, sequence.length - insert.length)));
  return `${sequence.slice(0, start)}${insert}${sequence.slice(start + insert.length)}`;
}

function breakSimpleDnaMotif(sequence: string, motif: string | null): string {
  if (!motif) return sequence;
  const index = sequence.indexOf(motif);
  if (index < 0) return sequence;
  const replacement = motif[0] === "A" ? "C" : "A";
  return `${sequence.slice(0, index)}${replacement}${sequence.slice(index + 1)}`;
}

function avoidIdenticalReplacement(candidate: string, original: string): string {
  if (!original || candidate !== original) return candidate;
  const first = candidate[0] ?? "A";
  const replacement = first === "A" ? "C" : "A";
  return `${replacement}${candidate.slice(1)}`;
}

function fnv1a(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
