import { computeSangerDocumentConsensus } from "../../plasmid/sanger-consensus";
export { computeConsensus, computeSangerDocumentConsensus, sangerConsensusSequence, type ConsensusComputationOptions } from "../../plasmid/sanger-consensus";
/**
 * sanger-msa-document.ts — YAML → SangerMSADocument resolver.
 *
 * Performs vault lookups (plasmid note + .ab1 reads) and builds the
 * fully-resolved SangerMSADocument consumed by the view layer.
 */

import { App, parseYaml, TFile } from "obsidian";
import { inspectAb1AllocationClaims, parseAb1, trimByQuality } from "../../plasmid/ab1";
import { STANDARD_CODE, translateFeatureForAction } from "../../plasmid/bio";
import { synthesizeTrace } from "../../plasmid/synth-trace";
import {
  parseSangerMSAYaml,
  isUntrustedSangerRead,
  computeSangerReferenceFingerprint,
  computeSangerReviewedReferenceFingerprint,
  sangerScientificHash,
  sangerReviewedFeatureMaterial,
  emptyAlignment,
  sangerReferencePosition,
  MAX_SANGER_MSA_AB1_SOURCE_BYTES,
  MAX_SANGER_MSA_AB1_TRACE_SAMPLES_PER_CHANNEL,
  MAX_SANGER_MSA_FASTA_SOURCE_CHARS,
  MAX_SANGER_MSA_INLINE_READ_BP,
  nextSangerMsaResolvedTotalBp,
} from "../../plasmid/sanger-msa";
import type {
  SangerMSADocument,
  SangerRead,
  SangerReadTrimSource,
  SangerTemplate,
  SangerTemplateFeature,
  SangerMSAOptions,
  RawReadEntry,
  RawLayoutEntry,
  SangerReadTrimSpec,
  SangerReadTrimRequest,
  TranslationFrame,
  CustomTranslationLane,
} from "../../plasmid/sanger-msa";
import type { Feature } from "../../plasmid/types";
import {
  alignRead,
  alignAllReadsAsync,
  alignReadAsync,
  alignReadOnStrandAsync,
  alignReadOnStrand,
  applyManualOffsetView,
  applyReadCoverage,
  applyReadCoverageAsync,
  type AlignAllReadsAsyncOptions,
} from "./sanger-msa-aligner";
import type { WorkerSmithWatermanOptions } from "../../plasmid/alignment-worker-client";
import { synthConsensusAsync } from "../../plasmid/synth-consensus";
import { countPlasmidSequenceBlocks, parseAb1Buffer, parseNoteForSequences, templateReferenceFromIndexedSequence } from "../../plasmid/vault-sequence-index";
import type { IndexedSequence } from "../../plasmid/vault-sequence-index";
import { resolveSangerMsaReadIdentities } from "../../plasmid/sanger-msa-read-identity";
import { captureSangerSourceRevision, type SangerSourceRevision } from "../../plasmid/sanger-source-revision";
import type { SangerTemplateReference } from "../../plasmid/sanger-msa";
import { computeVaultBinaryRevision, computeVaultRevision } from "../../vault-revision";
import { readFlatMsaSnapshot, readMsaSnapshotFromRecord, msaReviewRecords, type SangerReviewEvidenceHashes } from "../../vault-metadata";
import { extractWorkbenchMsaBlockSlices } from "../molecular-workbench-msa-block-parser";
import { getMolBioPlugin } from "../../plugin-id";

// ─────────────────────────────────────────────────────────────────────────────
// Public entry
// ─────────────────────────────────────────────────────────────────────────────

export interface DocumentBuildResult {
  ok: true;
  doc: SangerMSADocument;
  errors: string[];
}

export interface DocumentBuildError {
  ok: false;
  errors: string[];
  warnings: string[];
}

export type BuildResult = DocumentBuildResult | DocumentBuildError;

type SourceContents = ReadonlyMap<string, string | ArrayBuffer>;

/** A persisted identity wins. Legacy blocks use their stable read inventory, independent of view settings. */
export function sangerReviewBlockId(value: unknown): string {
  const block = value as { blockId?: unknown; buildAttemptId?: unknown; reads?: unknown };
  for (const id of [block?.blockId, block?.buildAttemptId]) {
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return computeVaultRevision(JSON.stringify(block?.reads ?? []));
}

/** Disambiguate copied fences without relying on line numbers, which shift
 * whenever review frontmatter or Markdown is written above the block. */
export function sangerReviewBlocks(source: string) {
  const blocks = extractWorkbenchMsaBlockSlices(source).filter(block => block.kind === "molbio-sanger-msa");
  const ids = blocks.map(block => {
    try { return sangerReviewBlockId(parseYaml(block.body)); }
    catch { return undefined; }
  });
  const counts = new Map<string, number>();
  for (const id of ids) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  return blocks.map((block, index) => {
    const id = ids[index];
    const blockId = id && counts.get(id)! > 1
      ? computeVaultRevision(JSON.stringify([id, index, counts.get(id)])) : id;
    return { ...block, blockId };
  });
}

type ReviewEvidenceCacheEntry = {
  key: string;
  hashes: ReadonlySet<string>;
  references: ReadonlyMap<string, string | undefined>;
};

const MAX_REVIEW_EVIDENCE_CACHE_BLOCKS = 32;
const reviewEvidenceCache = new WeakMap<TFile, Map<string, ReviewEvidenceCacheEntry>>();

class UnsettledEvidenceError extends Error {}

function selfHostedReferenceWitness(source: string, path: string): unknown[] {
  return parseNoteForSequences(source, path).map((entry) => [
    entry.source,
    entry.blockId,
    entry.recordIndex,
    entry.name,
    entry.topology ?? "linear",
    computeVaultRevision(entry.sequence),
    entry.features ?? [],
  ]);
}

/**
 * Summaries use the same full evidence hash as the Sanger view. Only scientific
 * blocks drive the cache: generated review text and frontmatter may change on
 * save without changing the verdict. External source contents and stats remain dependencies.
 */
export async function loadSangerReviewEvidenceHashes(
  app: App, reviewPaths: Iterable<string>, signal?: AbortSignal,
  liveFields?: ReadonlyMap<string, Record<string, unknown>>,
): Promise<SangerReviewEvidenceHashes> {
  const sourceEvidenceHashes = new Set<string>();
  const unsettledPaths = new Set<string>();
  const result = Object.assign(new Map<string, ReadonlySet<string>>(), { sourceEvidenceHashes, unsettledPaths });
  type AlignmentHost = { alignmentClient?: AlignAllReadsAsyncOptions["worker"] };
  const worker = getMolBioPlugin((app as App & {
    plugins?: { plugins?: Record<string, AlignmentHost> };
  }).plugins?.plugins)?.alignmentClient;
  for (const path of new Set(reviewPaths)) {
    if (signal?.aborted) break;
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) continue;
    const fm = liveFields?.get(path) ?? app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm) continue;
    const combined = new Set<string>();
    const snapshots = msaReviewRecords(fm).flatMap(record => readFlatMsaSnapshot(record) ?? []);
    if (!snapshots.length) {
      const legacy = readMsaSnapshotFromRecord(fm);
      if (legacy) snapshots.push(legacy);
    }
    for (const snapshot of snapshots) {
      // No recorded verdict: retain legacy wording. A hashless verdict must still
      // supply an empty evidence set, so summaries fail closed like the open view.
      if (!snapshot.status && !snapshot.evidenceHash && snapshot.evidenceVersion == null) continue;
      const hashes = new Set<string>();
      result.set(path, combined); // Missing, invalid or unreadable blocks verify nothing.
      if (!snapshot?.evidenceHash) continue;
      try {
        const before = { ...file.stat };
        let source: string;
        try {
          source = await app.vault.read(file);
        } catch (err) {
          throw new UnsettledEvidenceError(err instanceof Error ? err.message : String(err));
        }
        if (signal?.aborted || file.stat.mtime !== before.mtime || file.stat.size !== before.size
          || app.vault.getAbstractFileByPath(path) !== file) {
          unsettledPaths.add(path);
          continue;
        }
        const blocks = sangerReviewBlocks(source);
        const matching = blocks.filter(block => !snapshot.blockId || snapshot.blockId === block.blockId);
        if (matching.length !== 1) continue;
        const dependencies = () => (snapshot.reviewedSources ?? []).filter((entry) => entry.path !== path)
          .map((entry) => {
            const current = app.vault.getAbstractFileByPath(entry.path) as TFile | null;
            return [entry.path, current?.stat?.mtime, current?.stat?.size];
          });
        // Read each dependency once per lookup, including a warm cache hit. Stats
        // alone miss replacements copied with their original size and timestamp.
        const dependencyStats = dependencies();
        const sourceContents = new Map<string, string | ArrayBuffer>([[path, source]]);
        const dependenciesByPath = new Map((snapshot.reviewedSources ?? []).filter(entry => entry.path !== path).map(entry => [entry.path, entry]));
        const currentRevisions = new Map<string, string>();
        const revisions = await Promise.all([...dependenciesByPath.values()].map(async entry => {
          const current = app.vault.getAbstractFileByPath(entry.path);
          if (!(current instanceof TFile)) return null;
          if (entry.kind === "binary" && current.stat.size > MAX_SANGER_MSA_AB1_SOURCE_BYTES) throw new Error("Trace source limit exceeded");
          const depBefore = fileState(current);
          let depSource: string | ArrayBuffer;
          try {
            depSource = entry.kind === "binary" ? await app.vault.readBinary(current) : await app.vault.read(current);
          } catch (err) {
            throw new UnsettledEvidenceError(err instanceof Error ? err.message : String(err));
          }
          if (fileStateChanged(current, depBefore, app)) throw new UnsettledEvidenceError(sourceChangedMessage(entry.path));
          sourceContents.set(entry.path, depSource);
          const revision = typeof depSource === "string" ? computeVaultRevision(depSource) : computeVaultBinaryRevision(depSource);
          currentRevisions.set(entry.path, revision);
          return revision;
        }));
        const selfWitness = selfHostedReferenceWitness(source, path);
        const key = JSON.stringify([snapshot.blockId, snapshot.reviewedSpan, snapshot.reviewedSpanLabel, snapshot.reviewedFeature, blocks.map((block) => block.body), selfWitness, dependencyStats, revisions]);
        if (signal?.aborted || file.stat.mtime !== before.mtime || file.stat.size !== before.size
          || app.vault.getAbstractFileByPath(path) !== file
          || JSON.stringify(dependencyStats) !== JSON.stringify(dependencies())) {
          unsettledPaths.add(path);
          continue;
        }
        const checkSources = (references: ReadonlyMap<string, string | undefined>): void => {
          const scientificHash = /^(fnv1a64:[0-9a-f]{16}):/.exec(snapshot.evidenceHash!)?.[1];
          if (!scientificHash || !references.has(scientificHash)) return;
          // Saving rewrites the host and reference Markdown. Only the resolved
          // alignment identifies that reference; a frontmatter alias cannot exempt a read.
          const referencePath = references.get(scientificHash);
          if (snapshot.reviewedSources?.length && snapshot.reviewedSources.every(entry => entry.path === path
            || (entry.kind === "text" && snapshot.reviewedReferenceFingerprint && entry.path === referencePath)
            || currentRevisions.get(entry.path) === entry.revision)) sourceEvidenceHashes.add(snapshot.evidenceHash!);
        };
        const slotKey = snapshot.blockId ?? "__single__";
        const fileCache = reviewEvidenceCache.get(file);
        const held = fileCache?.get(slotKey);
        if (held?.key === key) {
          for (const hash of held.hashes) combined.add(hash);
          checkSources(held.references);
          continue;
        }
        const references = new Map<string, string | undefined>();
        for (const block of matching) {
          const built = await buildSangerMSADocument(block.body, app, signal, sourceContents);
          if (built.ok && !built.doc.missingReadNames?.length) {
            await alignAllReadsAsync(built.doc, { signal, worker });
            const hash = sangerScientificHash(built.doc, snapshot);
            hashes.add(hash);
            references.set(hash, built.doc.template.sourcePath);
          }
        }
        if (signal?.aborted || file.stat.mtime !== before.mtime || file.stat.size !== before.size
          || app.vault.getAbstractFileByPath(path) !== file
          || key !== JSON.stringify([snapshot.blockId, snapshot.reviewedSpan, snapshot.reviewedSpanLabel, snapshot.reviewedFeature, blocks.map((block) => block.body), selfWitness, dependencies(), revisions])) {
          unsettledPaths.add(path);
          hashes.clear();
        } else {
          const entries = fileCache ?? new Map<string, ReviewEvidenceCacheEntry>();
          if (!entries.has(slotKey) && entries.size >= MAX_REVIEW_EVIDENCE_CACHE_BLOCKS) {
            const oldest = entries.keys().next().value;
            if (oldest !== undefined) entries.delete(oldest);
          }
          entries.set(slotKey, { key, hashes, references });
          if (!fileCache) reviewEvidenceCache.set(file, entries);
          for (const hash of hashes) combined.add(hash);
          checkSources(references);
        }
      } catch (err) {
        // A summary cannot claim verification when its evidence cannot be loaded.
        if (err instanceof UnsettledEvidenceError) unsettledPaths.add(path);
        hashes.clear();
      }
    }
  }
  return result;
}

/**
 * Build a SangerMSADocument from a codeblock source string.
 */
export async function buildSangerMSADocument(
  source: string,
  app: App,
  signal?: AbortSignal,
  sourceContents?: SourceContents,
): Promise<BuildResult> {
  // A comment remains valid before directives, document starts and flow maps.
  if (/^ *# buildRejected: true\r?$/m.test(source)) {
    return { ok: false, errors: ["This alignment build was rejected; rebuild it from the current source files."], warnings: [] };
  }
  // ── 1. Parse YAML ─────────────────────────────────────────────────────────
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (e) {
    return {
      ok: false,
      errors: [`YAML parse error: ${e instanceof Error ? e.message : String(e)}`],
      warnings: [],
    };
  }

  const parseResult = parseSangerMSAYaml(raw);
  if (!parseResult.ok) {
    return { ok: false, errors: parseResult.errors, warnings: parseResult.warnings };
  }

  const { yaml, warnings } = parseResult;

  if (signal?.aborted) {
    return { ok: false, errors: ["Aborted"], warnings };
  }

  // ── 2. Resolve template (skip when consensusOnly — derived from reads) ────
  let template: SangerTemplate | null = null;

  if (yaml.template !== null) {
    // When templateSource is present, the template field is an inline DNA sequence —
    // no vault lookup needed (the anchor chooser embeds sequences directly).
    if (yaml.templateReference) {
      const templateResult = await resolveTemplateReference(yaml.templateReference, app, sourceContents);
      if (!templateResult.ok) return { ok: false, errors: [templateResult.error], warnings };
      template = templateResult.template;
    } else if (yaml.templateSource) {
      const inlineSeq = yaml.template.replace(/\s/g, "").toUpperCase();
      const INLINE_DNA_RE = /^[ACGTNRYSWKMBDHV]+$/;
      if (INLINE_DNA_RE.test(inlineSeq) && inlineSeq.length >= 10) {
        const readAnchor = yaml.templateSource === "read" || yaml.templateSource.startsWith("read:");
        const anchorName = yaml.templateSource.slice(5).trim();
        const displayName = yaml.templateName
          ?? (readAnchor ? anchorName || "Reference read"
            : yaml.templateSource === "synthesized" ? "Synthesized consensus"
            : "External template");
        template = {
          templateSource: yaml.templateSource === "synthesized" ? "synthesized"
            : readAnchor ? "read" : "inline",
          ...(readAnchor ? {
            ...yaml.templateOrigin, sourceReadIds: yaml.templateOrigin?.sourceReadIds?.length
              ? yaml.templateOrigin.sourceReadIds : anchorName ? [anchorName] : [],
          } : {}),
          name:       displayName,
          sequence:   inlineSeq,
          topology:   "linear",
          features:   [],
          sourcePath: "",
        };
      } else {
        // Fall back to vault lookup if it doesn't look like DNA
        const templateResult = await resolveTemplate(yaml.template, app, sourceContents);
        if (!templateResult.ok) {
          return { ok: false, errors: [templateResult.error], warnings };
        }
        template = templateResult.template;
      }
    } else {
      const templateResult = await resolveTemplate(yaml.template, app, sourceContents);
      if (!templateResult.ok) {
        return { ok: false, errors: [templateResult.error], warnings };
      }
      template = templateResult.template;
    }
  }

  if (signal?.aborted) {
    return { ok: false, errors: ["Aborted"], warnings };
  }

  if (template && template.sequence.length > MAX_SANGER_MSA_INLINE_READ_BP) {
    return {
      ok: false,
      errors: [`Template contains ${template.sequence.length} bp; maximum is ${MAX_SANGER_MSA_INLINE_READ_BP} bp`],
      warnings,
    };
  }

  // ── 3. Resolve reads ──────────────────────────────────────────────────────
  const reads: SangerRead[] = [];
  const errors: string[] = [];
  const missingReadNames: string[] = [];
  const missingReadPaths: string[] = [];
  let resolvedTotalBp = 0;

  const readIdentities = resolveSangerMsaReadIdentities(yaml.reads, yaml.layout);
  warnings.push(...readIdentities.warnings);
  for (const [readIndex, rawRead] of yaml.reads.entries()) {
    if (signal?.aborted) {
      return { ok: false, errors: ["Aborted"], warnings };
    }

    const identity = readIdentities.identities[readIndex];

    const readResult = await resolveRead(
      { ...rawRead, id: identity.id },
      yaml.options,
      identity.layout,
      app,
      sourceContents,
    );

    if (readResult.ok) {
      if (rawRead.sourceRevision && readResult.read.sourceRevision?.revision !== rawRead.sourceRevision) {
        return { ok: false, errors: [`${rawRead.kind === "inline" ? "Read" : rawRead.file} changed since this build; rebuild the alignment from the current source files.`], warnings };
      }
      try {
        // Interactive trim retains the complete resolved source in trimSource.
        // Charge that source before slicing so partial/all-base trims cannot
        // bypass the aggregate memory boundary.
        resolvedTotalBp = nextSangerMsaResolvedTotalBp(resolvedTotalBp, readResult.read.sequence.length);
      } catch (error) {
        return {
          ok: false,
          errors: [error instanceof Error ? error.message : String(error)],
          warnings,
        };
      }
      const restored = restorePersistedReadTrim(readResult.read, identity.layout?.trim);
      if (!restored.ok) return { ok: false, errors: [restored.error], warnings };
      const resolvedRead = restored.read;
      resolvedRead.legacyLayoutId = identity.legacyLayoutId;
      reads.push(resolvedRead);
      if (readResult.warnings.length > 0) warnings.push(...readResult.warnings);
      if (restored.warning) warnings.push(restored.warning);
    } else {
      if (readResult.resourceLimit || readResult.staleSource) {
        return { ok: false, errors: [readResult.error], warnings };
      }
      errors.push(readResult.error);
      // Every listed read must resolve and parse before this document can
      // certify a verdict. Preserve survivors, but name every skipped source.
      missingReadNames.push(rawRead.name ?? (rawRead.kind === "inline" ? identity.id : fileBasename(rawRead.file)));
      if (rawRead.kind !== "inline") missingReadPaths.push(rawRead.file);
    }
  }

  if (reads.length === 0 && errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  // Non-fatal read errors surfaced as warnings so the block still renders
  if (errors.length > 0) warnings.push(...errors.map(e => `Read skipped: ${e}`));

  // ── 4. Consensus-only mode: derive synthetic template from reads ───────────
  if (template === null) {
    try {
      template = await computeConsensusTemplate(reads, signal);
      if (!template.sequence) return { ok: false, errors: ["No trusted reads are available to synthesize a reference."], warnings };
    } catch (err) {
      if (signal?.aborted) return { ok: false, errors: ["Aborted"], warnings };
      throw err;
    }
  }

  if (yaml.referenceFingerprint
    && yaml.referenceFingerprint !== computeSangerReferenceFingerprint(template)) {
    for (const read of reads) read.manualOffset = null;
    yaml.options.customTranslations = [];
    warnings.push("The reference changed. Saved read offsets and reference translations were cleared; reads will align again.");
  }

  for (const lane of yaml.options.customTranslations) {
    if (lane.sourceKind === "read" && lane.sourceReadId == null && lane.sourceIndex != null) {
      lane.sourceReadId = readIdentities.identities[lane.sourceIndex]?.id;
    }
  }
  const doc: SangerMSADocument = {
    blockId: sangerReviewBlockId(raw),
    blockRevision: computeVaultRevision(source.replace(/\r\n?/g, "\n").trim()),
    template,
    reads,
    ...(missingReadNames.length ? { missingReadNames } : {}),
    ...(missingReadPaths.length ? { missingReadPaths } : {}),
    options: yaml.options,
    warnings,
  };

  return { ok: true, doc, errors };
}

// ─────────────────────────────────────────────────────────────────────────────
// Template resolver
// ─────────────────────────────────────────────────────────────────────────────

async function readSourceText(app: App, file: TFile, sources?: SourceContents): Promise<string> {
  const held = sources?.get(file.path);
  return typeof held === "string" ? held : app.vault.read(file);
}

async function readSourceBinary(app: App, file: TFile, sources?: SourceContents): Promise<ArrayBuffer> {
  const held = sources?.get(file.path);
  return held instanceof ArrayBuffer ? held : app.vault.readBinary(file);
}

type TemplateResult = { ok: true; template: SangerTemplate } | { ok: false; error: string };

function fileState(file: TFile): { path: string; mtime: number; size: number } {
  return { path: file.path, mtime: file.stat?.mtime ?? 0, size: file.stat?.size ?? 0 };
}

function fileStateChanged(file: TFile, before: ReturnType<typeof fileState>, app: App): boolean {
  const after = fileState(file);
  return before.path !== after.path || before.mtime !== after.mtime || before.size !== after.size
    || app.vault.getAbstractFileByPath(before.path) !== file;
}

function sourceChangedMessage(path: string): string {
  return `Source "${path}" changed while loading. Reload the alignment to use its current contents.`;
}

function indexedTemplate(entry: IndexedSequence, revision?: SangerSourceRevision): SangerTemplate {
  const features: SangerTemplateFeature[] = (entry.features ?? []).map((feature) => ({
    ...feature,
    strand: feature.strand ?? 0,
    kind: String(feature.type ?? "misc_feature"),
  }));
  return {
    templateSource: revision?.kind === "binary" ? "read" : "vault",
    name: entry.name,
    sequence: entry.sequence,
    topology: entry.topology ?? "linear",
    features,
    sourcePath: entry.notePath,
    sourceReference: templateReferenceFromIndexedSequence(entry),
    sourceRevision: revision,
    signalFingerprint: revision?.signalFingerprint,
  };
}

/** A second record at the same address prevents resolution even if its bases differ. */
function hasUniqueReferenceIdentity(entry: IndexedSequence, entries: readonly IndexedSequence[]): boolean {
  return !entry.ambiguousRecordIdentity && !entries.some((other) => other !== entry && other.source === entry.source
    && other.blockId === entry.blockId && other.recordIndex === entry.recordIndex);
}

/**
 * The reviewed-reference fingerprint of each sequence this note supplies,
 * resolved as resolveTemplateReference resolves it. A saved review is about
 * this note only while its fingerprint is among them.
 */
export function sangerReferenceFingerprints(source: string, path: string, reviewedDoc?: SangerMSADocument): Set<string> {
  const entries = parseNoteForSequences(source, path);
  const fingerprints = new Set<string>();
  for (const entry of entries) {
    if (!hasUniqueReferenceIdentity(entry, entries)) continue;
    const template = indexedTemplate(entry);
    if ((reviewedDoc?.reviewSnapshot?.reviewedFeature || reviewedDoc?.reviewSnapshot?.reviewedSpanLabel) &&
        JSON.stringify(sangerReviewedFeatureMaterial(template, reviewedDoc.reviewSnapshot))
          !== JSON.stringify(sangerReviewedFeatureMaterial(reviewedDoc.template, reviewedDoc.reviewSnapshot))) continue;
    fingerprints.add(computeSangerReviewedReferenceFingerprint(template));
  }
  return fingerprints;
}

/**
 * The annotations of the one sequence in this note with the given
 * reviewed-reference fingerprint, or null when it cannot be uniquely resolved.
 * A save compares them, so prose around the block may change under it but a
 * moved feature may not.
 */
export function sangerReviewedReferenceAnnotations(source: string, path: string, fingerprint: string): string | null {
  const entries = parseNoteForSequences(source, path);
  const matches = entries.filter(entry => computeSangerReviewedReferenceFingerprint(indexedTemplate(entry)) === fingerprint);
  if (matches.length !== 1 || !hasUniqueReferenceIdentity(matches[0], entries)) return null;
  return JSON.stringify(indexedTemplate(matches[0]).features);
}

export async function resolveTemplateReference(reference: SangerTemplateReference, app: App, sourceContents?: SourceContents): Promise<TemplateResult> {
  const file = app.vault.getAbstractFileByPath(reference.path);
  if (!(file instanceof TFile)) return { ok: false, error: `Reference note "${reference.path}" was not found. Choose it again in MSA Builder.` };
  const before = fileState(file);
  try {
    let entries: IndexedSequence[];
    let revision: SangerSourceRevision;
    if (reference.source === "ab1") {
      if (before.size > MAX_SANGER_MSA_AB1_SOURCE_BYTES) return { ok: false, error: `Reference "${reference.path}" exceeds the AB1 source limit` };
      const bytes = await readSourceBinary(app, file, sourceContents);
      if (fileStateChanged(file, before, app)) return { ok: false, error: sourceChangedMessage(before.path) };
      if (bytes.byteLength > MAX_SANGER_MSA_AB1_SOURCE_BYTES) return { ok: false, error: `Reference "${reference.path}" exceeds the AB1 source limit` };
      entries = parseAb1Buffer(bytes, before.path);
      revision = captureSangerSourceRevision(before.path, bytes, before, entries[0]?.sourceRevision);
    } else {
      const source = await readSourceText(app, file, sourceContents);
      if (fileStateChanged(file, before, app)) return { ok: false, error: sourceChangedMessage(before.path) };
      entries = parseNoteForSequences(source, before.path);
      revision = captureSangerSourceRevision(before.path, source, before);
    }
    const candidates = entries.filter((entry) => entry.source === reference.source
      && entry.blockId === reference.blockId && entry.recordIndex === reference.recordIndex);
    if (candidates.length !== 1 || candidates[0]?.ambiguousRecordIdentity) {
      return { ok: false, error: candidates.length > 1 || candidates[0]?.ambiguousRecordIdentity
        ? `Reference blocks in "${reference.path}" share the same name or id. Give them distinct names or ids, then choose the reference again.`
        : `The selected reference block in "${reference.path}" was removed, renamed, or is invalid. Choose the reference again in MSA Builder.` };
    }
    return { ok: true, template: indexedTemplate(candidates[0], revision) };
  } catch (error) {
    return { ok: false, error: `Cannot load reference "${reference.path}": ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function resolveTemplate(name: string, app: App, sourceContents?: SourceContents): Promise<TemplateResult> {
  const isPath = name.includes("/") || name.toLowerCase().endsWith(".md");
  const exact = isPath
    ? [app.vault.getAbstractFileByPath(name), app.vault.getAbstractFileByPath(`${name}.md`)].find((entry) => entry instanceof TFile)
    : null;
  const candidates = exact instanceof TFile ? [exact]
    : isPath ? [] : app.vault.getMarkdownFiles().filter((file) => file.basename.toLowerCase() === name.toLowerCase());
  if (candidates.length === 0) return { ok: false, error: `Template "${name}" not found in vault (no matching .md note)` };
  if (candidates.length !== 1) return { ok: false, error: `More than one note is named "${name}". Choose the exact reference in MSA Builder.` };
  const file = candidates[0];
  const before = fileState(file);
  try {
    const source = await readSourceText(app, file, sourceContents);
    if (fileStateChanged(file, before, app)) return { ok: false, error: sourceChangedMessage(before.path) };
    if (countPlasmidSequenceBlocks(source) > 1) return { ok: false, error: `Template "${name}" has multiple plasmid blocks. Choose the reference block in MSA Builder.` };
    const entries = parseNoteForSequences(source, before.path).filter((entry) => entry.source === "plasmid-codeblock");
    if (entries.length === 0) return { ok: false, error: `Template "${name}" has no valid plasmid sequence. Add a sequence to its plasmid block.` };
    if (entries.length !== 1) return { ok: false, error: `Template "${name}" has multiple plasmid blocks. Choose the reference block in MSA Builder.` };
    return { ok: true, template: indexedTemplate(entries[0], captureSangerSourceRevision(before.path, source, before)) };
  } catch (error) {
    return { ok: false, error: `Cannot read template note "${name}": ${error instanceof Error ? error.message : String(error)}` };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Consensus template (consensusOnly mode)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Derive a synthetic template from loaded reads (consensus-only mode).
 *
 * Thin wrapper around `synthConsensus` (canonical algorithm in
 * `src/plasmid/synth-consensus.ts`). Keep source metadata for deduplication.
 *
 * Empty-input fallback keeps the "ATCG" sentinel so downstream
 * consumers that assert `sequence.length > 0` keep working.
 */
async function computeConsensusTemplate(reads: SangerRead[], signal?: AbortSignal): Promise<SangerTemplate> {
  if (reads.length === 0) {
    return { name: "Consensus (from reads)", sequence: "ATCG", topology: "linear", features: [], sourcePath: "" };
  }
  const consensus = await synthConsensusAsync(reads.map(read => ({
    ...read, untrusted: read.trace?.untrusted || read.sourceRevision?.untrusted,
    signalFingerprint: read.signalFingerprint ?? read.trace?.signalFingerprint,
  })), signal);
  return {
    templateSource: "synthesized",
    name:       "Consensus (from reads)",
    sequence:   consensus,
    topology:   "linear",
    features:   [],
    sourcePath: "",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Read resolver
// ─────────────────────────────────────────────────────────────────────────────

interface ReadOk    { ok: true;  read: SangerRead; warnings: string[] }
interface ReadError { ok: false; error: string; resourceLimit?: boolean; staleSource?: boolean }

async function resolveRead(
  raw: RawReadEntry,
  options: SangerMSAOptions,
  layoutEntry: RawLayoutEntry | undefined,
  app: App,
  sourceContents?: SourceContents,
): Promise<ReadOk | ReadError> {
  if (raw.kind === "inline") return resolveInlineRead(raw, options, layoutEntry);
  if (raw.kind === "fasta")  return resolveFastaRead(raw, options, layoutEntry, app, sourceContents);
  return resolveAb1Read(raw, options, layoutEntry, app, sourceContents);
}

function resolveInlineRead(
  raw: Extract<RawReadEntry, { kind: "inline" }>,
  options: SangerMSAOptions,
  layout: RawLayoutEntry | undefined,
): ReadOk {
  const seq     = raw.sequence.toUpperCase();
  const quality = new Array<number>(seq.length).fill(-1);
  return {
    ok:   true,
    read: buildRead({ id: raw.id!, name: raw.name, sequence: seq, quality, trace: null, layout, options }),
    warnings: [],
  };
}

async function resolveFastaRead(
  raw: Extract<RawReadEntry, { kind: "fasta" }>,
  options: SangerMSAOptions,
  layout: RawLayoutEntry | undefined,
  app: App,
  sourceContents?: SourceContents,
): Promise<ReadOk | ReadError> {
  const file = app.vault.getAbstractFileByPath(raw.file);
  if (!(file instanceof TFile)) {
    const missingName = raw.name ?? fileBasename(raw.file);
    return { ok: false, error: `Read missing: ${missingName} (${raw.file})` };
  }

  if (typeof file.stat?.size === "number" && file.stat.size > MAX_SANGER_MSA_FASTA_SOURCE_CHARS) {
    return {
      ok: false,
      error: `"${raw.file}" exceeds the ${MAX_SANGER_MSA_FASTA_SOURCE_CHARS}-character FASTA source limit`,
      resourceLimit: true,
    };
  }

  let content: string;
  const before = fileState(file);
  try {
    content = await readSourceText(app, file, sourceContents);
  } catch (e) {
    return { ok: false, error: `Cannot read file "${raw.file}": ${e instanceof Error ? e.message : String(e)}` };
  }
  if (fileStateChanged(file, before, app)) return { ok: false, error: sourceChangedMessage(before.path), staleSource: true };
  if (content.length > MAX_SANGER_MSA_FASTA_SOURCE_CHARS) {
    return {
      ok: false,
      error: `"${raw.file}" exceeds the ${MAX_SANGER_MSA_FASTA_SOURCE_CHARS}-character FASTA source limit`,
      resourceLimit: true,
    };
  }

  const seq = parseFastaSequence(content);
  if (!seq) {
    return { ok: false, error: `"${raw.file}" contains no valid FASTA sequence` };
  }

  const upperSeq = seq.toUpperCase();
  if (!VALID_DNA_RE.test(upperSeq)) {
    return { ok: false, error: `"${raw.file}": sequence must be A/C/G/T/N only` };
  }
  if (upperSeq.length > MAX_SANGER_MSA_INLINE_READ_BP) {
    return {
      ok: false,
      error: `"${raw.file}" contains ${upperSeq.length} bp; maximum is ${MAX_SANGER_MSA_INLINE_READ_BP} bp`,
      resourceLimit: true,
    };
  }

  const name    = raw.name ?? fileBasename(raw.file);
  const quality = new Array<number>(upperSeq.length).fill(-1);
  return {
    ok:   true,
    read: buildRead({ id: raw.id!, name, sequence: upperSeq, quality, trace: null, layout, options,
      sourcePath: before.path, sourceRevision: captureSangerSourceRevision(before.path, content, before) }),
    warnings: [],
  };
}

async function resolveAb1Read(
  raw: Extract<RawReadEntry, { kind: "ab1" }>,
  options: SangerMSAOptions,
  layout: RawLayoutEntry | undefined,
  app: App,
  sourceContents?: SourceContents,
): Promise<ReadOk | ReadError> {
  const file = app.vault.getAbstractFileByPath(raw.file);
  if (!(file instanceof TFile)) {
    const missingName = raw.name ?? fileBasename(raw.file);
    return { ok: false, error: `Read missing: ${missingName} (${raw.file})` };
  }


  // TFile.stat is available before loading file contents. Reject oversized
  // chromatograms here so a hostile or accidental huge file cannot force the
  // full ArrayBuffer allocation merely to reach the post-read guard below.
  if (typeof file.stat?.size === "number" && file.stat.size > MAX_SANGER_MSA_AB1_SOURCE_BYTES) {
    return {
      ok: false,
      error: `"${raw.file}" exceeds the ${MAX_SANGER_MSA_AB1_SOURCE_BYTES}-byte AB1 source limit`,
      resourceLimit: true,
    };
  }

  let buf: ArrayBuffer;
  const before = fileState(file);
  try {
    buf = await readSourceBinary(app, file, sourceContents);
  } catch (e) {
    return { ok: false, error: `Cannot read .ab1 file "${raw.file}": ${e instanceof Error ? e.message : String(e)}` };
  }
  if (fileStateChanged(file, before, app)) return { ok: false, error: sourceChangedMessage(before.path), staleSource: true };
  if (buf.byteLength > MAX_SANGER_MSA_AB1_SOURCE_BYTES) {
    return {
      ok: false,
      error: `"${raw.file}" exceeds the ${MAX_SANGER_MSA_AB1_SOURCE_BYTES}-byte AB1 source limit`,
      resourceLimit: true,
    };
  }
  const claims = inspectAb1AllocationClaims(buf);
  if (claims.baseCallCount > MAX_SANGER_MSA_INLINE_READ_BP) {
    return {
      ok: false,
      error: `"${raw.file}" declares ${claims.baseCallCount} base calls; maximum is ${MAX_SANGER_MSA_INLINE_READ_BP}`,
      resourceLimit: true,
    };
  }
  const largestTraceClaim = claims.dataChannels.reduce(
    (largest, channel) => Math.max(largest, channel.sampleCount),
    0,
  );
  if (largestTraceClaim > MAX_SANGER_MSA_AB1_TRACE_SAMPLES_PER_CHANNEL) {
    return {
      ok: false,
      error: `"${raw.file}" declares ${largestTraceClaim} trace samples in one channel; maximum is ${MAX_SANGER_MSA_AB1_TRACE_SAMPLES_PER_CHANNEL}`,
      resourceLimit: true,
    };
  }

  const trace = parseAb1(buf);
  if (!trace.ok || trace.errors.length > 0) {
    return {
      ok: false,
      error: `"${raw.file}" ABIF parse error: ${trace.errors.join("; ")}`,
    };
  }

  if (trace.baseCalls.length === 0) {
    return { ok: false, error: `"${raw.file}" has no base calls (PBAS tag missing or empty)` };
  }
  if (trace.baseCalls.length > MAX_SANGER_MSA_INLINE_READ_BP) {
    return {
      ok: false,
      error: `"${raw.file}" contains ${trace.baseCalls.length} called bases; maximum is ${MAX_SANGER_MSA_INLINE_READ_BP}`,
      resourceLimit: true,
    };
  }

  const rawSeq     = trace.baseCalls.map(c => c.base.toUpperCase()).join("");
  const rawQuality = trace.baseCalls.map(c => c.quality);
  const hasQuality = rawQuality.some(q => q > 0);

  let sequence  = rawSeq;
  let quality   = rawQuality;
  let leftTrim  = 0;
  let rightTrim = 0;
  // Collected during trim so we can surface warnings alongside parser warnings.
  const trimWarnings: string[] = [];

  if (options.autoTrim && hasQuality) {
    const trim = trimByQuality(rawQuality, options.qualityThreshold);
    if (trim.end > trim.start) {
      leftTrim  = trim.start;
      rightTrim = rawSeq.length - trim.end;
      sequence  = rawSeq.slice(trim.start, trim.end);
      quality   = rawQuality.slice(trim.start, trim.end);
    } else {
      // If quality-trim would remove every base (common with noisy Sanger reads:
      // a mean Q of about 8–11 is far below the default threshold of 20), returning
      // an error would leave the user with no data and no chromatogram. Fall back
      // to the untrimmed read so the row + trace strip still render, and surface a
      // warning so the user knows what happened.
      trimWarnings.push(
        `"${raw.file}": auto-trim (Q≥${options.qualityThreshold}) would remove all bases; using untrimmed read`,
      );
    }
  }

  if (sequence.length === 0) {
    return { ok: false, error: `"${raw.file}" has no called bases` };
  }

  const warnings: string[] = [];
  if (!hasQuality) warnings.push(`"${raw.file}" has no Phred quality scores`);
  warnings.push(...trimWarnings);
  warnings.push(...trace.warnings.map(w => `"${raw.file}": ${w}`));

  const name = raw.name ?? (trace.sampleName || fileBasename(raw.file));
  return {
    ok: true,
    read: buildRead({
      id:        raw.id!,
      name,
      sequence:  sequence.toUpperCase(),
      quality:   hasQuality ? quality : new Array<number>(sequence.length).fill(-1),
      trace,
      layout,
      options,
      leftTrim,
      rightTrim,
      // Surface the vault path on the SangerRead so the ⚓ Re-anchor handler can
      // recover the source file and re-emit a `- file: <path>` entry (instead of
      // inline-flattening, which would drop the chromatogram on the second Build).
      sourcePath: before.path,
      sourceRevision: captureSangerSourceRevision(before.path, buf, before, trace),
    }),
    warnings,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-row trace default for .ab1 reads.
 *
 * `options.showTraces` defaults to `true` at the doc-options level (see
 * `DEFAULT_OPTIONS` in `src/plasmid/sanger-msa.ts`). The per-row
 * `viewState.showTrace` default is derived from the source-file kind rather
 * than from whether a trace blob was parsed:
 *
 *   • Reads sourced from an `.ab1` / `.abi` vault path → trace ON by default
 *   • Reads with a parsed `trace` blob (defensive overlap) → trace ON
 *   • Inline / FASTA reads (no trace, no .ab1 path) → OFF
 *
 * An explicit `layout.showTrace` (user-saved per-row state) always wins.
 */
export function defaultShowTrace(args: {
  layoutShowTrace?: boolean | undefined;
  sourcePath?: string | undefined;
  hasTrace: boolean;
  optionsShowTraces: boolean;
}): boolean {
  // User-saved per-row state wins (used by ⚓ Re-anchor / Build).
  if (args.layoutShowTrace !== undefined) return args.layoutShowTrace;

  const sp = (args.sourcePath ?? "").toLowerCase();
  const sourceIsAb1 = sp.endsWith(".ab1") || sp.endsWith(".abi");

  // .ab1 reads OR reads with a parsed trace default to options.showTraces.
  // Everything else (inline / FASTA / no trace) defaults to off.
  if (sourceIsAb1 || args.hasTrace) return args.optionsShowTraces;
  return false;
}

function buildRead(args: {
  id:       string;
  name:     string;
  sequence: string;
  quality:  number[];
  trace:    import("../../plasmid/ab1").Ab1ParseResult | null;
  layout?:  RawLayoutEntry;
  options:  SangerMSAOptions;
  leftTrim?:  number;
  rightTrim?: number;
  /** Original vault path (e.g. `Sanger/MSA/read-01.ab1`). Surfaced on
   *  SangerRead so ⚓ Re-anchor can re-emit a `- file:` entry. */
  sourcePath?: string;
  sourceRevision?: SangerSourceRevision;
}): SangerRead {
  const { id, name, sequence, quality, trace, layout, options } = args;

  // Sequence-only evidence remains sequence-only by default. An idealized
  // trace is available only through the explicit document option and remains
  // marked `synthesized`, so it can never be mistaken for measured .ab1 data.
  const effectiveTrace = trace ?? (
    options.synthesizeSequenceTraces
      ? synthesizeTrace(sequence, quality)
      : null
  );

  // See defaultShowTrace() for the precedence rules. A synthesized
  // trace counts as present here so it honors the note's `showTraces` flag (off
  // by default, on when the document opts in) — same default as a measured trace.
  const showTrace = defaultShowTrace({
    layoutShowTrace: layout?.showTrace,
    sourcePath: args.sourcePath,
    hasTrace: effectiveTrace !== null,
    optionsShowTraces: options.showTraces,
  });

  return {
    id,
    name,
    sequence,
    quality,
    trace: effectiveTrace,
    signalFingerprint: trace?.signalFingerprint,
    sourcePath:    args.sourcePath,
    sourceRevision: args.sourceRevision,
    strand:        layout?.strand ?? 1,
    manualStrand:  layout?.strand ?? null,
    manualOffset:  layout?.manualOffset ?? null,
    alignment:     emptyAlignment(),
    traceLeftTrim: args.leftTrim ?? 0,
    viewState: {
      showTrace,
      // Unset unless the note says so: a read that does not align then starts collapsed.
      ...(layout?.collapsed === undefined ? {} : { collapsed: layout.collapsed }),
      hidden:    layout?.hidden    ?? false,
      trim:      null,
    },
  };
}

/** Capture trim identity once per read/source, then reuse it across Apply calls. */
function trimSourceForRead(read: SangerRead): SangerReadTrimSource {
  if (read.trimSource) return read.trimSource;
  const sequenceRevision = computeVaultRevision(read.sequence);
  return {
    sequence: read.sequence,
    quality: [...read.quality],
    traceLeftTrim: read.traceLeftTrim,
    sourceRevision: read.sourceRevision?.revision ?? sequenceRevision,
    sequenceRevision,
  };
}

/**
 * Restore one persisted interactive trim without running the synchronous
 * aligner. The normal worker-backed alignment pipeline receives the sliced
 * called bases immediately afterward, so reopening does not align twice.
 */
export function restorePersistedReadTrim(
  read: SangerRead,
  trim: SangerReadTrimSpec | undefined,
): { ok: true; read: SangerRead; warning?: string } | { ok: false; read: SangerRead; error: string } {
  if (!trim) return { ok: true, read };
  const source = trimSourceForRead(read);
  if (trim.sourceRevision !== source.sourceRevision
    || trim.sequenceRevision !== source.sequenceRevision
    || trim.sourceLength !== source.sequence.length) {
    return {
      ok: false,
      read,
      error: `Saved trim for read "${read.name}" belongs to different source evidence. Restore the original source and reopen, or remove the layout trim explicitly and reapply it to the current read.`,
    };
  }
  const start = Math.min(trim.offset5p, source.sequence.length);
  const end = Math.max(start, source.sequence.length - trim.offset3p);
  const retained = end - start;
  if (retained <= 0) {
    return {
      ok: true,
      read: {
        ...read,
        sequence: "",
        quality: [],
        traceLeftTrim: source.traceLeftTrim + start,
        trimSource: source,
        viewState: { ...read.viewState, trim: { ...trim } },
      },
      warning:
        trim.offset5p + trim.offset3p === source.sequence.length
          ? `Saved trim for read "${read.name}" removes all called bases; it remains empty until Reset or reapply.`
          : `Saved trim for read "${read.name}" no longer fits the current source; it remains empty until Reset or reapply.`,
    };
  }
  return {
    ok: true,
    read: {
      ...read,
      sequence: source.sequence.slice(start, end),
      quality: source.quality.slice(start, end),
      traceLeftTrim: source.traceLeftTrim + start,
      trimSource: source,
      viewState: {
        ...read.viewState,
        trim: { ...trim },
      },
    },
  };
}

const VALID_DNA_RE = /^[ACGTNacgtn]+$/;

function parseFastaSequence(content: string): string | null {
  const lines = content.split(/\r?\n/);
  const seqLines: string[] = [];
  let inSeq = false;
  for (const line of lines) {
    if (line.startsWith(">")) {
      if (inSeq && seqLines.length > 0) break;
      inSeq = true;
      continue;
    }
    if (inSeq && line.trim()) seqLines.push(line.trim());
  }
  const seq = seqLines.join("").toUpperCase();
  return seq.length > 0 ? seq : null;
}

function fileBasename(path: string): string {
  return path.split(/[/\\]/).pop() ?? path;
}

// ─────────────────────────────────────────────────────────────────────────────
// Translation utility
// ─────────────────────────────────────────────────────────────────────────────

const COMP: Record<string, string> = { A: "T", T: "A", C: "G", G: "C", N: "N" };

function reverseComplement(seq: string): string {
  const upper = seq.toUpperCase();
  let rc = "";
  for (let i = upper.length - 1; i >= 0; i--) {
    rc += COMP[upper[i]] ?? "N";
  }
  return rc;
}

function translateCodon(codon: string): string {
  const upper = codon.toUpperCase();
  if (/N/i.test(upper)) return "X";
  return STANDARD_CODE[upper] ?? "X";
}

export interface TranslatedCodon {
  start: number;  // 1-based template position, inclusive
  end: number;    // 1-based template position, inclusive
  aa: string;     // 1-letter AA code, "X" for ambiguous, "*" for stop
  codon: string;  // e.g., "ATG"
  isStop: boolean;
  sourceColumns?: number[]; // exact 1-based aligned/source columns when non-contiguous
}

/**
 * Translate template sequence in a given reading frame.
 * Returns one entry per codon, with 1-based template coordinates.
 * For negative frames, coordinates are on the forward strand (start < end always).
 */
export function translateTemplate(
  seq: string,
  frame: Exclude<TranslationFrame, "all" | "off">,
): TranslatedCodon[] {
  const upper = seq.toUpperCase();
  const len = upper.length;
  const result: TranslatedCodon[] = [];

  if (frame > 0) {
    // Forward strand: frame 1=offset 0, frame 2=offset 1, frame 3=offset 2
    const offset = (frame as number) - 1;
    for (let i = offset; i + 2 < len; i += 3) {
      const codon = upper.slice(i, i + 3);
      const aa = translateCodon(codon);
      const start = i + 1;
      const end = i + 3;
      result.push({ start, end, aa, codon, isStop: aa === "*", sourceColumns: [start, start + 1, end] });
    }
  } else {
    // Reverse strand: reverse complement, then translate
    const rc = reverseComplement(upper);
    // frame -1=offset 0, frame -2=offset 1, frame -3=offset 2
    const offset = Math.abs(frame) - 1;
    for (let i = offset; i + 2 < rc.length; i += 3) {
      const codon = rc.slice(i, i + 3);
      const aa = translateCodon(codon);
      // Convert RC coordinates back to forward strand template (1-based)
      // RC[i] = complement(seq[len-1-i]), so codon [i..i+2] in RC
      // corresponds to template positions [len-1-i, len-1-(i+1), len-1-(i+2)] = [len-i-1..len-i-3] (0-based)
      // = [len-i-2..len-i] (1-based), start = len-i-2, end = len-i
      const end   = len - i;
      const start = len - i - 2;
      result.push({ start, end, aa, codon, isStop: aa === "*", sourceColumns: [start, start + 1, end] });
    }
  }

  return result;
}

/** A codon of a template CDS, numbered from the CDS's first codon. */
export interface FeatureTranslatedCodon extends TranslatedCodon {
  /** 1-based residue number within the CDS. */
  residue: number;
}

/**
 * Translate a template CDS on its own strand from its first base, the way a
 * reader of the annotation would: plus-strand codons run left to right,
 * minus-strand codons right to left on the complement. An origin-wrapping
 * feature is read across the origin; a codon split by the origin is counted
 * but not returned, because it has no single place to draw.
 */
export function translateTemplateFeature(
  sequence: string,
  feature: Pick<SangerTemplateFeature, "start" | "end" | "strand" | "notes">,
): FeatureTranslatedCodon[] {
  return resolveTemplateFeatureTranslation(sequence, feature).codons;
}

/** Shared by trace reviews and saved MSA blocks. Uncertain CDS context never
 * becomes an ordinary-triplet protein claim in the annotated lane. */
export function resolveTemplateFeatureTranslation(
  sequence: string,
  feature: Pick<SangerTemplateFeature, "start" | "end" | "strand" | "notes">,
  topology: "linear" | "circular" = "circular",
): { codons: FeatureTranslatedCodon[]; unavailableReason?: string } {
  if (feature.strand !== 1 && feature.strand !== -1) return { codons: [], unavailableReason: "unstranded CDS" };
  const upper = sequence.toUpperCase();
  const len = upper.length;
  const { start, end } = feature;
  if (!len || !Number.isInteger(start) || !Number.isInteger(end)
    || start < 1 || start > len || end < 1 || end > len || (start > end && topology !== "circular")) {
    return { codons: [], unavailableReason: "invalid CDS coordinates" };
  }
  const codingFeature: Feature = { ...feature, name: "CDS", type: "CDS" };
  const translated = translateFeatureForAction({
    name: "Template", sequence: upper, length: len, topology, features: [codingFeature],
  }, codingFeature);
  if (!translated.ok) return { codons: [], unavailableReason: /transl_table/.test(translated.message)
    ? "unsupported genetic code" : "invalid CDS metadata" };
  // A partial end that still matches its import translates under the CDS
  // rules, as the Translate action does. Once the location moved, the frame
  // is unknown, so the lane shows a reason instead of a protein.
  if (translated.appliedRules.partial3 === null) {
    return { codons: [], unavailableReason: "partial CDS location changed" };
  }
  const positions: number[] = [];
  if (start <= end) {
    for (let pos = start; pos <= end; pos++) positions.push(pos);
  } else {
    for (let pos = start; pos <= len; pos++) positions.push(pos);
    for (let pos = 1; pos <= end; pos++) positions.push(pos);
  }
  if (feature.strand === -1) positions.reverse();
  const result: FeatureTranslatedCodon[] = [];
  const offset = translated.appliedRules.codonStart - 1;
  for (let i = offset; i + 2 < positions.length; i += 3) {
    const columns = positions.slice(i, i + 3);
    const lo = Math.min(...columns);
    const hi = Math.max(...columns);
    if (hi - lo !== 2) continue;
    const forward = upper.slice(lo - 1, hi);
    const codon = feature.strand === -1 ? reverseComplement(forward) : forward;
    const residue = (i - offset) / 3 + 1;
    const aa = translated.protein[residue - 1];
    result.push({
      start: lo,
      end: hi,
      aa,
      codon,
      isStop: aa === "*",
      sourceColumns: [lo, lo + 1, hi],
      residue,
    });
  }
  return { codons: result };
}

// ─────────────────────────────────────────────────────────────────────────────
// Custom translation lanes
// ─────────────────────────────────────────────────────────────────────────────

/** Why a custom lane couldn't be resolved against the doc. */
export type CustomLaneError =
  | "out-of-range"
  | "missing-read"
  | "empty-region"
  | "consensus-no-reads";

export interface ResolvedCustomLane {
  /** The lane definition. */
  lane: CustomTranslationLane;
  /**
   * Clamped 1-based template start / end after intersecting with the source's
   * valid range. May be smaller than lane.startBp/endBp.
   */
  effectiveStartBp: number;
  effectiveEndBp:   number;
  /** Display label resolved from `lane.label` or auto-generated. */
  displayLabel: string;
  /** Short tag describing the source ("Template" / "Consensus" / "Read 2: name"). */
  sourceTag: string;
  /** Translated codons in template coordinates. */
  codons: TranslatedCodon[];
  /** Set if the lane couldn't be resolved cleanly; codons may be empty. */
  error?: CustomLaneError;
}

/** Supported consensus deletions consume columns but no translated bases. */
export function consensusTranslationBases(
  consensus: string | Pick<ReturnType<typeof computeSangerDocumentConsensus>, "bases" | "insertions">,
  startBp = 1, endBp?: number,
): { bases: string; sourceColumns: number[] } {
  const text = typeof consensus === "string" ? consensus : consensus.bases.slice(startBp - 1, endBp);
  const inserted = new Map(typeof consensus === "string" ? [] : consensus.insertions.map(run => [run.after, run.bases]));
  const bases: string[] = [];
  const sourceColumns: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const pos = startBp + i;
    for (const call of text[i] + (endBp == null || pos < endBp ? inserted.get(pos) ?? "" : "")) {
      if (call === "-") continue;
      bases.push(/^[ACGTN]$/i.test(call) ? call.toUpperCase() : "N");
      sourceColumns.push(pos);
    }
  }
  return { bases: bases.join(""), sourceColumns };
}

/**
 * Extract the bases (in template coordinates) covered by a custom translation lane.
 *
 * Consensus and read lanes omit supported deletions. Read lanes retain the
 * oriented read's insertion bases and missing coverage, and return a separate
 * reference-column projection so an indel cannot silently repair its frame.
 */
export function getCustomLaneBases(
  doc: {
    template: SangerTemplate;
    reads: SangerRead[];
    options?: Pick<SangerMSAOptions, "consensusMode" | "consensusOnly">;
    differenceDecisions?: SangerMSADocument["differenceDecisions"];
  },
  lane: CustomTranslationLane,
): { bases: string; sourceColumns?: number[]; error?: CustomLaneError } {
  const templateLen = doc.template.sequence.length;
  const start = Math.max(1, lane.startBp);
  const end   = Math.min(templateLen, lane.endBp);
  if (end < start) {
    return { bases: "", error: "out-of-range" };
  }

  if (lane.sourceKind === "template") {
    return { bases: doc.template.sequence.slice(start - 1, end).toUpperCase() };
  }

  if (lane.sourceKind === "consensus") {
    if (doc.reads.length === 0) {
      return { bases: "N".repeat(end - start + 1), error: "consensus-no-reads" };
    }
    return consensusTranslationBases(computeSangerDocumentConsensus(doc), start, end);
  }

  // sourceKind === "read"
  const idx = lane.sourceReadId == null ? lane.sourceIndex ?? -1
    : doc.reads.findIndex(read => read.id === lane.sourceReadId);
  if (idx < 0 || idx >= doc.reads.length) {
    return { bases: "N".repeat(end - start + 1), error: "missing-read" };
  }
  const read = doc.reads[idx];
  // Translate the oriented read's bases, retaining insertions and omitting
  // deletions. Keep the reference projection separately from the reading frame.
  const bases: string[] = [];
  const sourceColumns: number[] = [];
  const a = read.alignment;
  const alignedBases = new Map<number, string[]>();
  if (a.templateStart > 0 && a.alignedTemplate.length > 0) {
    let templatePos = a.templateStart;
    for (let i = 0; i < a.alignedTemplate.length; i++) {
      const t = a.alignedTemplate[i];
      const r = a.alignedRead[i];
      const referencePos = sangerReferencePosition(a, t === "-" ? templatePos - 1 : templatePos);
      if (referencePos >= start && (t === "-" ? referencePos < end : referencePos <= end)) {
        const calls = alignedBases.get(referencePos) ?? [];
        if (r !== "-") calls.push((r || "N").toUpperCase());
        alignedBases.set(referencePos, calls);
      }
      if (t !== "-") templatePos++;
    }
  }
  // A wrapped read keeps its oriented traversal across the origin only when the
  // selected interval is the whole circular template. Any other interval is a
  // linear region: its start anchors the frame, including positions without calls.
  const wholeTemplate = start === 1 && end === templateLen;
  const first = wholeTemplate && a.templateEnd > templateLen && a.templateStart >= start && a.templateStart <= end
    ? a.templateStart : start;
  for (let i = 0; i <= end - start; i++) {
    const pos = start + ((first - start + i) % (end - start + 1));
    for (const base of alignedBases.get(pos) ?? ["N"]) {
      bases.push(base);
      sourceColumns.push(pos);
    }
  }
  return { bases: bases.join(""), sourceColumns };
}

/**
 * Resolve a custom translation lane against the document: extract bases,
 * apply the reading frame, translate codon-by-codon, and produce
 * `TranslatedCodon`s in template coordinates ready for the renderer.
 */
export function resolveCustomTranslationLane(
  doc: { template: SangerTemplate; reads: SangerRead[] },
  lane: CustomTranslationLane,
): ResolvedCustomLane {
  const templateLen = doc.template.sequence.length;
  const effectiveStartBp = Math.max(1, Math.min(templateLen, lane.startBp));
  const effectiveEndBp   = Math.max(effectiveStartBp, Math.min(templateLen, lane.endBp));
  const frame = lane.frame ?? 1;

  const sourceTag = computeSourceTag(doc, lane);
  const displayLabel = lane.label && lane.label.length > 0
    ? lane.label
    : `${sourceTag} ${effectiveStartBp}–${effectiveEndBp} (frame ${frame})`;

  const { bases, sourceColumns: baseColumns, error } = getCustomLaneBases(doc, lane);
  if (bases.length === 0 || (error === "out-of-range")) {
    return {
      lane,
      effectiveStartBp,
      effectiveEndBp,
      displayLabel,
      sourceTag,
      codons: [],
      error: error ?? "empty-region",
    };
  }

  const codons: TranslatedCodon[] = [];
  const orientedBases = frame < 0 ? reverseComplement(bases) : bases;
  const columns = baseColumns ?? Array.from({ length: bases.length }, (_, i) => effectiveStartBp + i);
  if (frame < 0) columns.reverse();
  const offset = Math.abs(frame) - 1;
  for (let i = offset; i + 2 < orientedBases.length; i += 3) {
    const codon = orientedBases.slice(i, i + 3);
    const aa = translateCodon(codon);
    const sourceColumns = columns.slice(i, i + 3);
    const codonStart = Math.min(...sourceColumns);
    codons.push({
      start: codonStart,
      end:   Math.max(...sourceColumns),
      aa,
      codon,
      isStop: aa === "*",
      sourceColumns,
    });
  }

  const out: ResolvedCustomLane = {
    lane,
    effectiveStartBp,
    effectiveEndBp,
    displayLabel,
    sourceTag,
    codons,
  };
  if (error !== undefined) out.error = error;
  return out;
}

/** Build the short "source" tag shown in the lane's name panel. */
function computeSourceTag(
  doc:  { reads: SangerRead[] },
  lane: CustomTranslationLane,
): string {
  if (lane.sourceKind === "template")  return "Template";
  if (lane.sourceKind === "consensus") return "Consensus";
  // read
  const idx = lane.sourceReadId == null ? lane.sourceIndex ?? -1
    : doc.reads.findIndex(read => read.id === lane.sourceReadId);
  const read = idx >= 0 && idx < doc.reads.length ? doc.reads[idx] : undefined;
  if (!read) return lane.sourceReadId ? `Missing read: ${lane.sourceReadId}` : `Read ${idx + 1}`;
  return `Read ${idx + 1}: ${read.name}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Mismatch type classification
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Classify a single-nucleotide substitution as a transition or transversion.
 *
 * Transitions: purine↔purine (A↔G) or pyrimidine↔pyrimidine (C↔T).
 * Transversions: everything else (purine↔pyrimidine).
 */
export function classifyMismatch(tBase: string, rBase: string): "transition" | "transversion" {
  const t = tBase.toUpperCase();
  const r = rBase.toUpperCase();
  const purines     = new Set(["A", "G"]);
  const pyrimidines = new Set(["C", "T"]);
  if (
    (purines.has(t)     && purines.has(r)) ||
    (pyrimidines.has(t) && pyrimidines.has(r))
  ) {
    return "transition";
  }
  return "transversion";
}

// ─────────────────────────────────────────────────────────────────────────────
// Read strand flip
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Produce a new SangerRead with its displayed alignment strand flipped.
 *
 * The called-base sequence, quality array, and chromatogram always remain in
 * raw sequencer order. Reverse orientation is represented solely by
 * `alignment.readReversed`, which keeps base/quality/trace coordinates in one
 * stable frame.
 *
 * - Re-aligns the immutable sequence in the opposite orientation.
 * - Persists the explicit orientation via `.manualStrand`.
 * - Returns a new SangerRead; the original is not mutated.
 */
export function flipReadStrand(read: SangerRead, template: SangerTemplate): SangerRead {
  const newStrand: 1 | -1 = read.strand === 1 ? -1 : 1;
  const aligned = alignReadOnStrand(read.sequence, template.sequence, newStrand, template.topology,
    read.trace && !read.trace.synthesized && !isUntrustedSangerRead(read) ? read.quality : undefined);

  return {
    ...read,
    strand:        newStrand,
    manualStrand:  newStrand,
    alignment:     applyReadCoverage(aligned.result, { ...read, manualStrand: newStrand, manualOffset: null }, template),
    manualOffset:  null,   // old manual offset is invalid after a strand flip
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Consensus sequence computation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Derive alignment span length from read extents (for consensus-only mode with no template).
 */
export function deriveLengthFromReads(reads: SangerRead[]): number {
  let maxEnd = 0;
  for (const read of reads) {
    if (read.viewState.hidden) continue;
    if (read.alignment.templateEnd > maxEnd) maxEnd = read.alignment.templateEnd;
  }
  // Fallback to longest sequence if no alignment data
  if (maxEnd === 0) {
    for (const read of reads) {
      if (read.sequence.length > maxEnd) maxEnd = read.sequence.length;
    }
  }
  return Math.max(maxEnd, 1);
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-read interactive trim
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Apply 5'/3' offset trim (and optional phredMin) to a single read,
 * then re-align the trimmed sequence to the template.
 *
 * Returns a NEW SangerRead; the input is not mutated.
 * phredMin in the trim spec is informational (used by the Auto button via
 * trimByQuality); the manual Apply path uses only offset5p/offset3p.
 */
export function applyReadTrim(
  read:     SangerRead,
  trim:     SangerReadTrimRequest,
  template: SangerTemplate,
  autoOrient = true,
): SangerRead {
  const source = read.trimSource ?? {
    ...trimSourceForRead(read),
    ...(read.manualOffset != null && {
      originalPlacement: { offset: read.manualOffset, manualStrand: read.manualStrand },
    }),
  };
  const len = source.sequence.length;
  const offset5p = Math.max(0, Math.min(len, Math.trunc(trim.offset5p)));
  const offset3p = Math.max(0, Math.min(len - offset5p, Math.trunc(trim.offset3p)));
  const end = Math.max(offset5p, len - offset3p);
  const trimmedSeq  = source.sequence.slice(offset5p, end);
  const trimmedQual = source.quality.slice(offset5p, end);

  const quality = read.trace && !read.trace.synthesized && !isUntrustedSangerRead(read) ? trimmedQual : undefined;
  // A manual coordinate belongs to a particular aligned call. Drop it when
  // either aligned terminus is removed, or a reset restores earlier calls.
  const left = (source.traceLeftTrim ?? 0) + offset5p - (read.traceLeftTrim ?? 0);
  const right = read.sequence.length - left - trimmedSeq.length;
  const a = read.alignment;
  const original = source.originalPlacement;
  const restoreOriginal = offset5p === 0 && offset3p === 0 && original
    && original.manualStrand === read.manualStrand
    && (read.manualOffset == null || read.manualOffset === original.offset);
  const changedTerminus = !a || left < 0 || right < 0 || (a.readReversed ? right : left) >= a.readStart
    || (a.readReversed ? left : right) > read.sequence.length - a.readEnd;
  const manualOffset = restoreOriginal ? original.offset : changedTerminus ? null : read.manualOffset;
  const { result, strand } = read.manualStrand === 1 || read.manualStrand === -1
    ? alignReadOnStrand(trimmedSeq, template.sequence, read.manualStrand, template.topology, quality)
    : alignRead(trimmedSeq, template.sequence, autoOrient, template.topology, quality);
  const aligned = trimmedSeq.length > 0
    ? (
        manualOffset !== null && result.templateStart > 0
          ? applyManualOffsetView(
              result,
              manualOffset - result.templateStart,
              template.sequence,
              trimmedSeq.length,
            )
          : result
      )
    : emptyAlignment();

  const trimmed: SangerRead = {
    ...read,
    manualOffset,
    sequence:  trimmedSeq,
    quality:   trimmedQual,
    strand,
    alignment: aligned,
    traceLeftTrim: source.traceLeftTrim + offset5p,
    trimSource: source,
    viewState: {
      ...read.viewState,
      trim: {
        offset5p,
        offset3p,
        phredMin: trim.phredMin,
        sourceRevision: source.sourceRevision,
        sequenceRevision: source.sequenceRevision,
        sourceLength: source.sequence.length,
      },
    },
  };
  trimmed.alignment = applyReadCoverage(aligned, trimmed, template, undefined, undefined, autoOrient);
  trimmed.strand = trimmed.alignment.readReversed ? -1 : 1;
  return trimmed;
}

/** Cancellable interactive counterpart; only the alignment work is asynchronous. */
export async function applyReadTrimAsync(
  read: SangerRead, trim: SangerReadTrimRequest, template: SangerTemplate,
  options: WorkerSmithWatermanOptions & { autoOrient?: boolean } = {},
): Promise<SangerRead> {
  if (options.signal?.aborted) throw new DOMException("Trim aborted", "AbortError");
  // Reuse the immutable trim projection without running a synchronous DP.
  const trimmed = applyReadTrim(read, trim, { ...template, sequence: "" }, options.autoOrient);
  const quality = trimmed.trace && !trimmed.trace.synthesized && !isUntrustedSangerRead(trimmed) ? trimmed.quality : undefined;
  const aligned = read.manualStrand === 1 || read.manualStrand === -1
    ? await alignReadOnStrandAsync(trimmed.sequence, template.sequence, read.manualStrand, options.worker, options.signal, template.topology, quality)
    : await alignReadAsync(trimmed.sequence, template.sequence, options.autoOrient ?? true, options.worker, options.signal, template.topology, quality);
  if (options.signal?.aborted) throw new DOMException("Trim aborted", "AbortError");
  const alignment = trimmed.manualOffset !== null && aligned.result.templateStart > 0
    ? applyManualOffsetView(aligned.result, trimmed.manualOffset - aligned.result.templateStart, template.sequence, trimmed.sequence.length)
    : aligned.result;
  const covered = await applyReadCoverageAsync(alignment, trimmed, template, options);
  return { ...trimmed, strand: covered.readReversed ? -1 : 1, alignment: covered };
}

export async function resetReadTrimAsync(
  read: SangerRead, template: SangerTemplate, options: WorkerSmithWatermanOptions & { autoOrient?: boolean } = {},
): Promise<SangerRead> {
  if (!read.trimSource) return resetReadTrim(read, template, options.autoOrient);
  const reset = await applyReadTrimAsync(read, { offset5p: 0, offset3p: 0, phredMin: 0 }, template, options);
  const { trimSource: _discarded, ...rest } = reset;
  return { ...rest, viewState: { ...reset.viewState, trim: null } };
}

/**
 * Restore the immutable pre-trim called bases and retain explicit strand choices.
 * A changed aligned terminus invalidates the previous manual start.
 */
export function resetReadTrim(read: SangerRead, template: SangerTemplate, autoOrient = true): SangerRead {
  const source = read.trimSource;
  if (!source) {
    return {
      ...read,
      viewState: { ...read.viewState, trim: null },
    };
  }
  const reset = applyReadTrim(read, { offset5p: 0, offset3p: 0, phredMin: 0 }, template, autoOrient);
  const { trimSource: _discarded, ...rest } = reset;
  return { ...rest, viewState: { ...reset.viewState, trim: null } };
}

/**
 * Compute 5'/3' trim offsets for a read using trimByQuality, returning
 * offset5p and offset3p relative to the read's current sequence.
 */
export function autoTrimOffsets(
  quality:  number[],
  phredMin: number,
): { offset5p: number; offset3p: number } {
  const range = trimByQuality(quality, phredMin);
  return {
    offset5p: range.start,
    offset3p: quality.length - range.end,
  };
}
