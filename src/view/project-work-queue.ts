import { viewAction } from "./view-action";
import { parseYaml, type App, type TFile } from "obsidian";
import { collectInventoryFromIndexedNotes, collectInventoryIndex } from "../inventory-index-collector";
import { effectiveCanonicalDirectVerification } from "../notebook-bases-metadata";
import { resolveNotebookEvidenceFile } from "../notebook-evidence-matrix";
import { parseSangerMSAYaml } from "../plasmid/sanger-msa";
import { getMolBioPlugin } from "../plugin-id";
import { teamInventoryAccessMode } from "../team-inventory-access";
import { msaReviewState, readBuiltAgainstPaths, readMolBioFrontmatterRecord, msaReviewRecords, readFlatMsaSnapshot, readVerificationsList, type SangerReviewEvidenceHashes } from "../vault-metadata";
import { getVaultNoteIndex } from "../vault-note-index";
import { extractWorkbenchMsaBlockSlices } from "./molecular-workbench-msa-block-parser";
import { openMolBioNote } from "./molbio-note-navigation";
import { canOpenEvidenceFile } from "./notebook-evidence";
import { parseMsaBlockReviewModel } from "./msa-block-review-model";
import { activatePersistentPageView } from "./page-view-navigation";
import { openSangerTraceImport, SANGER_VERIFY_LABEL } from "./workbench-actions";

export function savedAlignmentForwardLinks(app: App, scopedFiles: readonly TFile[]): Map<string, string[]> {
  const forward = new Map<string, string[]>();
  for (const file of scopedFiles) {
    for (const reference of readBuiltAgainstPaths(app, file)) {
      if (!forward.has(reference)) forward.set(reference, []);
      forward.get(reference)!.push(file.path);
    }
  }
  return forward;
}

export function savedAlignmentPaths(app: App, file: TFile, frontmatter?: Record<string, unknown>, forward: readonly string[] = []): string[] {
  return [...new Set([...readVerificationsList(app, file, frontmatter).msaPaths, ...forward])];
}

interface CheckedAlignment {
  hashes: SangerReviewEvidenceHashes;
  fingerprintsOf(source: string, path: string): ReadonlySet<string>;
}

interface QueueRow {
  file: TFile;
  name: string;
  reason: string;
  label: string;
  stockId?: string;
  reviewPath?: string;
  verifiedWith?(checked: (path: string) => CheckedAlignment | undefined): boolean;
  /** True once Evidence has shown this construct's saved direct verdict to be current. */
  verifiedDirectly?(current: (path: string) => boolean | undefined): boolean;
  run(event: MouseEvent): void | Promise<void>;
}

export function projectWorkQueue(
  app: App,
  entries: readonly { file: TFile; status: string; needsReview: boolean }[],
  resources: {
    constructs: readonly { file: TFile; name: string }[];
    stocks: readonly { file: TFile; name: string }[];
  },
  inScope: (path: string) => boolean,
  deletedPath?: string,
) {
  const rows: QueueRow[] = [];
  const reviewInputs = new Map<string, string[]>();
  /** Constructs whose saved direct verdict says verified: what Evidence needs to say whether it still stands, and what it depends on. */
  const directInputs = new Map<string, { note: { path: string; frontmatter: Record<string, unknown> | undefined }; paths: string[] }>();
  const dependencies = new Set<string>();
  for (const { file, status, needsReview } of entries) {
    const draft = status.toLowerCase() === "draft";
    if (!needsReview && !draft) continue;
    rows.push({ file, name: file.basename, reason: draft ? "Draft" : "Needs review", label: draft ? "Open draft" : "Review entry",
      run: async (event) => {
        if (draft) {
          await openMolBioNote(app, file, event);
        } else {
          const { openNotebookIndexModal } = await import("./notebook-index-modal");
          openNotebookIndexModal(app).showProjectEntryReview(file);
        }
      } });
  }

  const index = getVaultNoteIndex(app);
  const indexed = index?.readyState && (resources.constructs.length || resources.stocks.length) ? index.allEntries() : undefined;
  if (resources.constructs.length && indexed) {
    const forwardReviews = savedAlignmentForwardLinks(app, indexed
      .filter(({ file }) => file.extension.toLowerCase() === "md" && file.path !== deletedPath && inScope(file.path))
      .map(({ file }) => file));
    for (const { file, name } of resources.constructs) {
      const entry = index?.get(file.path);
      if (!entry?.hasPlasmidBlock || !entry.sequencePresent || entry.mtime !== file.stat.mtime || entry.size !== file.stat.size) continue;
      const fm = entry.frontmatter ?? undefined;
      // A saved direct verdict clears the row only while Evidence finds its trace and reference unchanged, so the row waits for that check.
      const direct = effectiveCanonicalDirectVerification(fm) === "verified" ? readMolBioFrontmatterRecord(fm).verification : undefined;
      if (direct?.traceFile) {
        const trace = resolveNotebookEvidenceFile(app, direct.traceFile, file.path)?.path ?? direct.traceFile;
        const paths = [...new Set([file.path, trace, ...(direct.reviewedSources ?? []).map((source) => source.path)])].sort();
        paths.forEach((path) => dependencies.add(path));
        if (paths.every(inScope)) directInputs.set(file.path, { note: { path: file.path, frontmatter: fm }, paths });
      }
      const canReview = (review: TFile) => {
        if (!inScope(review.path) || !readBuiltAgainstPaths(app, review).includes(file.path)) return false;
        const host = index?.get(review.path);
        if (!host || host.file !== review || host.mtime !== review.stat.mtime || host.size !== review.stat.size) return false;
        return extractWorkbenchMsaBlockSlices(host.sourceText ?? "").some((block) => {
          try {
            if (block.kind === "molbio-msa") return parseMsaBlockReviewModel(block.body).ok;
            if (block.kind !== "molbio-sanger-msa" || /^ *# buildRejected: true\r?$/m.test(block.body)) return false;
            const parsed = parseSangerMSAYaml(parseYaml(block.body));
            if (!parsed.ok) return false;
            const { template, templateReference, templateSource } = parsed.yaml;
            if (!template) return false;
            if (templateReference) return templateReference.path === file.path;
            if (templateSource && /^[ACGTNRYSWKMBDHV]{10,}$/i.test(template.replace(/\s/g, ""))) return false;
            if (template.includes("/") || /\.md$/i.test(template)) return template === file.path || `${template}.md` === file.path;
            return template.toLowerCase() === file.basename.toLowerCase()
              && indexed.filter(({ file: candidate }) => candidate.extension === "md"
                && candidate.basename.toLowerCase() === template.toLowerCase()).length === 1;
          } catch {
            return false;
          }
        });
      };
      const paths = savedAlignmentPaths(app, file, fm, forwardReviews.get(file.path));
      const reviews = [...paths].flatMap((path) => {
        dependencies.add(path);
        const review = path === deletedPath ? null : app.vault.getFileByPath(path);
        if (!review || !canReview(review)) return [];
        const snapshots = msaReviewRecords(app.metadataCache.getFileCache(review)?.frontmatter ?? {}).map(readFlatMsaSnapshot);
        const paths = snapshots.flatMap(snapshot => snapshot?.reviewedSources?.map(source => source.path) ?? []);
        for (const source of paths) dependencies.add(source);
        if (snapshots.some(snapshot => snapshot?.status === "verified")) {
          reviewInputs.set(path, [...new Set([path, file.path, ...paths])].sort());
        }
        return [review];
      });
      const review = reviews[0];
      rows.push({ file, name, reason: "Sequence verification needed", label: review ? "Review saved alignment" : SANGER_VERIFY_LABEL,
        reviewPath: review?.path,
        ...(directInputs.has(file.path) ? { verifiedDirectly: (current: (path: string) => boolean | undefined) => current(file.path) === true } : {}),
        verifiedWith: (checked) => {
          const source = entry.sourceText;
          if (source === undefined) return false;
          let fingerprints: ReadonlySet<string> | undefined;
          return reviews.some(({ path }) => {
            const result = checked(path);
            return result && msaReviewState(app, path, file.path, undefined,
              () => fingerprints ??= result.fingerprintsOf(source, file.path), result.hashes) === "verified";
          });
        },
        run: async (event) => {
          if (review && await canOpenEvidenceFile(app, review, inScope) && canReview(review)) {
            await openMolBioNote(app, review, event);
          } else if (await canOpenEvidenceFile(app, file, inScope)) {
            openSangerTraceImport(app, file);
          }
        } });
    }
  }

  if (resources.stocks.length) {
    const inventory = indexed ? collectInventoryFromIndexedNotes(app, indexed.filter(({ path }) => path !== deletedPath))
      : collectInventoryIndex(app);
    const restock = new Map(inventory.needsRestock.map((item) => [item.path, item]));
    const teamMode = teamInventoryAccessMode(app.vault);
    for (const { file, name } of resources.stocks) {
      const item = restock.get(file.path);
      if (!item) continue;
      const label = teamMode === "unavailable" ? "Check team connection" : teamMode === "follower" ? "Request restock" : "Update stock";
      const reason = item.status === "low" ? "Stock running low" : `Stock ${item.status}`;
      rows.push({ file, name, reason, label, stockId: item.id,
        run: () => {
          const mode = teamInventoryAccessMode(app.vault);
          if (mode === "follower" || mode === "unavailable") {
            const plugins = (app as App & { plugins?: { plugins?: Record<string, {
              openTeamInventoryModal?: (target?: { stock: { path: string; kind: "restock" } }) => Promise<void>;
            }> } }).plugins?.plugins;
            return getMolBioPlugin(plugins)?.openTeamInventoryModal?.(mode === "follower" ? { stock: { path: file.path, kind: "restock" } } : undefined);
          } else {
            return activatePersistentPageView(app.workspace, "molbio-inventory-view").then((leaf) => {
              (leaf as { view?: { updateStock?: (path: string, id: string) => void } }).view?.updateStock?.(file.path, item.id);
            });
          }
        } });
    }
  }
  return { rows, reviewInputs, directInputs, dependencies };
}

export function renderProjectWorkQueue(el: HTMLElement, rows: readonly QueueRow[]): void {
  const section = el.createDiv({ cls: "molbio-project-work-queue" });
  section.createEl("h5", { text: "Work queue from entries and links" });
  if (!rows.length) {
    section.createDiv({ cls: "molbio-project-entries-empty", text: "No open work found." });
    return;
  }
  const names = new Map<string, number>();
  for (const { name } of rows) names.set(name, (names.get(name) ?? 0) + 1);
  const list = section.createEl("ul");
  for (const item of rows) {
    const { file, name, reason, label } = item;
    const row = list.createEl("li");
    const subject = names.get(name) === 1 ? name : file.path;
    row.createSpan({ text: `${subject} · ${reason}` });
    const button = row.createEl("button", { text: label, attr: { type: "button", "aria-label": `${label} — ${subject}` } });
    button.dataset.projectFocus = `queue:${file.path}:${reason}`;
    button.addEventListener("click", viewAction(label, (event: MouseEvent) => item.run(event)));
  }
}
