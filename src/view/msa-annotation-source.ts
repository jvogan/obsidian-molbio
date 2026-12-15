import type { App, EventRef, TFile } from "obsidian";
import { getMolBioPlugin } from "../plugin-id";
import { plasmidBlockRanges } from "../plasmid/feature-yaml";
import type { MsaSequenceInput } from "../plasmid/msa-input-preparation";
import {
  msaAnnotationPaths, msaSourceInputRevision, msaTranslationPin, projectMsaRowAnnotations,
  resolveMsaRowBindings, sourceRangeForMsaColumns,
  type MsaAnnotationNote, type MsaRowAnnotations, type MsaRowBinding, type MsaRowFrame,
} from "../plasmid/msa-row-annotations";
import { parsePlasmidBlock } from "../plasmid/parse";
import {
  addTranslationPins, MAX_PINS_PER_FILE, pinStoreFor, sameTranslationPin, type StoredTranslationPin,
} from "../plasmid/translation-pins";
import { notify } from "../util/notify";
import { computeVaultRevision } from "../vault-revision";
import { FeatureModal, type FeatureSaveResult } from "./add-feature-modal";

interface FeatureSaveHost {
  recordMsaFeatureSave(file: TFile, result: FeatureSaveResult): Promise<void>;
}

interface SourceNote extends MsaAnnotationNote {
  file: TFile;
}

function parseNote(file: TFile, source: string): SourceNote | null {
  // Both feature saves and the Workbench's pins address a file, not a block ordinal.
  const blocks = plasmidBlockRanges(source);
  const block = blocks.next().value;
  if (!block || !blocks.next().done) return null;
  const parsed = parsePlasmidBlock(source.slice(block.bodyStart, block.bodyEnd));
  return parsed.ok ? { file, plasmid: parsed.plasmid, revision: computeVaultRevision(source) } : null;
}

/** Live annotations for one alignment. The saved rows and report remain unchanged. */
export class MsaAnnotationSource {
  private readonly claims: unknown[];
  private readonly paths: string[];
  private readonly refs: EventRef[] = [];
  private readonly notes = new Map<string, SourceNote>();
  private readonly pending = new Map<string, Promise<SourceNote | null>>();
  private readonly projected = new Map<number, MsaRowAnnotations>();
  private bindings: (MsaRowBinding | null)[] = [];
  private unsubscribe?: () => void;
  private generation = 0;
  private disposed = false;
  ready: Promise<void> = Promise.resolve();

  constructor(
    private readonly app: App,
    private readonly rows: readonly MsaSequenceInput[],
    sourceRevisions: unknown,
    private readonly onChange: () => void,
  ) {
    this.claims = Array.isArray(sourceRevisions)
      ? sourceRevisions.map((source) => source && typeof source === "object" ? { ...source } : source)
      : [];
    this.paths = msaAnnotationPaths(this.claims);
    if (!this.paths.length) return;
    const { vault } = app;
    if (vault.on) {
      this.refs.push(
        vault.on("modify", (file) => this.refreshAffected(file.path)),
        vault.on("create", (file) => this.refreshAffected(file.path)),
        vault.on("delete", (file) => this.refreshAffected(file.path)),
        vault.on("rename", (file, from) => this.refreshAffected(from, file.path)),
      );
    }
    this.unsubscribe = pinStoreFor(app).subscribe((path) => {
      if (this.paths.includes(path) && !this.disposed) this.changed();
    });
    this.refresh(this.paths);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    for (const ref of this.refs.splice(0)) this.app.vault.offref?.(ref);
    this.pending.clear();
    this.notes.clear();
    this.bindings = [];
    this.projected.clear();
  }

  binding(rowIndex: number): MsaRowBinding | null {
    return this.bindings[rowIndex] ?? null;
  }

  annotations(rowIndex: number): MsaRowAnnotations {
    const binding = this.binding(rowIndex);
    if (!binding) return { features: [], translations: [] };
    let cached = this.projected.get(rowIndex);
    if (!cached) {
      cached = projectMsaRowAnnotations(binding, pinStoreFor(this.app).get(binding.path));
      this.projected.set(rowIndex, cached);
    }
    return cached;
  }

  private changed(): void {
    this.projected.clear();
    this.onChange();
  }

  private refreshAffected(...changed: string[]): void {
    this.refresh(this.paths.filter((path) => changed.some((root) => path === root || path.startsWith(root + "/"))));
  }

  private refresh(paths: string[]): void {
    if (this.disposed || !paths.length) return;
    const generation = ++this.generation;
    // Keep unrelated in-flight reads. A second edit supersedes the first read
    // for its path, and only a complete set can establish unique row matches.
    for (const path of paths) this.pending.set(path, this.read(path));
    const requested = [...this.pending.keys()];
    this.ready = Promise.all(this.pending.values()).then((notes) => {
      if (this.disposed || generation !== this.generation) return;
      this.pending.clear();
      notes.forEach((note, i) => {
        if (note) this.notes.set(requested[i], note);
        else this.notes.delete(requested[i]);
      });
      this.bindings = resolveMsaRowBindings(this.rows, this.claims, this.notes);
      // A legacy claim was verified against the exact note. Remember its
      // biology for this session so adding a feature keeps that row live.
      for (const binding of this.bindings) {
        if (binding) binding.source.inputRevision ??= msaSourceInputRevision(binding.plasmid, binding.source.range);
      }
      this.changed();
    });
  }

  private async read(path: string): Promise<SourceNote | null> {
    const { vault } = this.app;
    try {
      const file = vault.getAbstractFileByPath(path);
      if (!file || "children" in file || file.path !== path) return null;
      const source = await vault.read(file as TFile);
      if (this.disposed || file.path !== path || vault.getAbstractFileByPath(path) !== file) return null;
      return parseNote(file as TFile, source);
    } catch {
      // Missing, inaccessible and malformed notes leave their rows read-only.
      return null;
    }
  }

  private checkSource(
    index: number, binding: MsaRowBinding, file: TFile, current: SourceNote | null,
  ): asserts current is SourceNote {
    const { path, plasmid } = binding;
    if (this.binding(index)?.source !== binding.source || !current || current.file !== file
      || this.app.vault.getAbstractFileByPath(path) !== file || file.path !== path
      || current.plasmid.id !== plasmid.id || current.plasmid.topology !== plasmid.topology
      || current.plasmid.sequence !== plasmid.sequence) {
      this.refresh([path]);
      throw new Error("The alignment source changed. Review the source note and selection again.");
    }
  }

  /** Re-read before acting, even when a vault event has not reached this view yet. */
  private async withSource(index: number, act: (binding: MsaRowBinding, file: TFile) => void): Promise<void> {
    const binding = this.binding(index);
    const file = binding && this.notes.get(binding.path)?.file;
    if (!binding || !file) throw new Error("Select a row linked to an unchanged plasmid note.");
    const current = await this.read(binding.path);
    if (this.pending.has(binding.path)) throw new Error("The source note is changing. Review the selection again.");
    this.checkSource(index, binding, file, current);
    act({ ...binding, plasmid: current.plasmid, revision: current.revision }, file);
  }

  addFeature(index: number, start: number, end: number, onSaved?: () => void): Promise<void> {
    return this.withSource(index, (binding, file) => {
      const range = sourceRangeForMsaColumns(binding, start, end);
      if (!range) throw new Error("Select bases in the source row to add a feature.");
      const registry = (this.app as App & { plugins?: { plugins?: Record<string, FeatureSaveHost> } }).plugins?.plugins;
      const plugin = getMolBioPlugin(registry);
      if (!plugin?.recordMsaFeatureSave) throw new Error("The feature editor is unavailable. Reopen the alignment.");
      new FeatureModal({
        app: this.app, file, plasmidLength: binding.plasmid.length, topology: binding.plasmid.topology,
        defaultStart: range.start, defaultEnd: range.end, defaultStrand: range.strand === 1 ? "+" : "-",
        reviewedSource: {
          path: binding.path,
          validate: (source) => this.checkSource(index, binding, file, parseNote(file, source)),
        },
        onSaved: (result) => {
          void plugin.recordMsaFeatureSave(file, result).catch((err) => notify.error("Record feature save", err));
          if (!this.disposed) onSaved?.();
        },
      }).open();
    });
  }

  pin(index: number, start: number, end: number, frames: readonly MsaRowFrame[]): Promise<void> {
    return this.withSource(index, (binding) => {
      const pins = frames.map((frame) => msaTranslationPin(binding, start, end, frame))
        .filter((pin): pin is StoredTranslationPin => pin !== null);
      if (!pins.length) throw new Error("Select a complete codon in the chosen reading frame.");
      const result = addTranslationPins(pinStoreFor(this.app), binding.path, binding.plasmid, pins);
      if (result === "limit") throw new Error(`Each note holds up to ${MAX_PINS_PER_FILE} translations. Unpin some before adding these frames.`);
      if (result === "stale") throw new Error("The saved pins belong to a different sequence. Review them in the Workbench.");
    });
  }

  unpin(index: number, pin: StoredTranslationPin): Promise<void> {
    return this.withSource(index, (binding) => {
      const store = pinStoreFor(this.app);
      const current = projectMsaRowAnnotations(binding, store.get(binding.path));
      if (!current.translations.some((item) => sameTranslationPin(item.pin, pin))
        || !store.change(binding.path, binding.plasmid, { remove: pin })) {
        throw new Error("This translation is no longer pinned to the selected source.");
      }
    });
  }
}
