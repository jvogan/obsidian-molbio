/**
 * reconcile-frontmatter-modal.ts — maintenance command.
 *
 * Walks the vault, finds legacy relation values that disagree with a current
 * MolBio key, shows a dry-run preview, and on Apply updates those legacy keys
 * to the current value so older readers see the same relation.
 *
 * Helpers come from `src/molbio-relation-keys.ts`:
 *   - `diagnoseFrontmatterDrift(fm)` — list disagreements with populated current keys.
 *   - `reconcileFrontmatterDrift(fm)` — return a NEW fm with legacy values aligned.
 *
 * This is a maintenance UI — minimal styling, no animations, no persistence.
 */

import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import {
  diagnoseFrontmatterDrift,
  reconcileFrontmatterDrift,
  type FrontmatterDriftEntry,
  type RelationKind,
} from "../molbio-relation-keys";
import { MolBioModal } from "./molbio-modal";
import { safeProcessFrontMatter, SafeProcessConflictError } from "../util/frontmatter-safe";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

interface DriftedFile {
  file: TFile;
  drift: readonly FrontmatterDriftEntry[];
  /**
   * Mtime snapshot at vault-scan time. The reconciliation
   * preview is rendered against this version of the file; if a foreign
   * tool (Obsidian Sync, iCloud, external editor) rewrites the file
   * between scan and Apply, safeProcessFrontMatter throws so we don't
   * project the drift mapping against bytes the user never saw.
   */
  expectedMtime: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class ReconcileFrontmatterModal extends MolBioModal {
  private drifted: DriftedFile[] = [];
  private totalDriftCount = 0;

  constructor(app: App) {
    super(app, { title: "Reconcile graph frontmatter" });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-reconcile-fm-modal");

    // Scan the vault for drifted notes.
    this.drifted = this.scanVault();
    this.totalDriftCount = this.drifted.reduce((sum, d) => sum + d.drift.length, 0);

    if (this.drifted.length === 0) {
      this.renderEmptyState();
    } else {
      this.renderDriftView();
    }
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  // ── Vault scan ─────────────────────────────────────────────────────────────

  private scanVault(): DriftedFile[] {
    const out: DriftedFile[] = [];
    const files = this.app.vault.getMarkdownFiles();
    for (const file of files) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm) continue;
      const drift = diagnoseFrontmatterDrift(fm);
      if (drift.length === 0) continue;
      // Snapshot mtime at scan time. The preview the user
      // confirms is computed against THIS version of the file; any later
      // foreign rewrite invalidates the projection.
      out.push({ file, drift, expectedMtime: file.stat.mtime });
    }
    out.sort((a, b) => a.file.path.localeCompare(b.file.path));
    return out;
  }

  // ── Rendering ──────────────────────────────────────────────────────────────

  private renderEmptyState(): void {
    const { contentEl } = this;
    contentEl.createEl("p", {
      cls: "molbio-reconcile-fm-empty",
      text: "No frontmatter drift found.",
    });
    const footer = contentEl.createDiv({ cls: "molbio-reconcile-fm-footer" });
    const okBtn = footer.createEl("button", {
      cls: "mod-cta",
      text: "Close",
      attr: { type: "button" },
    });
    okBtn.addEventListener("click", () => this.close());
    okBtn.focus();
  }

  private renderDriftView(): void {
    const { contentEl } = this;

    // ── Subtitle ────────────────────────────────────────────────────────────
    const subtitle = contentEl.createEl("p", { cls: "molbio-reconcile-fm-subtitle" });
    const noteWord = this.drifted.length === 1 ? "note has" : "notes have";
    subtitle.setText(
      `${this.drifted.length} ${noteWord} older values that differ from current properties ` +
      `(${this.totalDriftCount} outdated propert${this.totalDriftCount === 1 ? "y" : "ies"} in total).`,
    );

    contentEl.createEl("p", {
      cls: "molbio-reconcile-fm-help",
      text:
        "Apply will update the older values to match the current properties. " +
        "Current properties stay as they are.",
    });

    // ── Scrollable list ─────────────────────────────────────────────────────
    const list = contentEl.createDiv({ cls: "molbio-reconcile-fm-list" });
    for (const item of this.drifted) {
      this.renderRow(list, item);
    }

    // ── Footer ──────────────────────────────────────────────────────────────
    const footer = contentEl.createDiv({ cls: "molbio-reconcile-fm-footer" });
    const cancelBtn = footer.createEl("button", {
      text: "Cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    const applyBtn = footer.createEl("button", {
      cls: "mod-cta",
      text: "Apply",
      attr: { type: "button" },
    });
    applyBtn.addEventListener("click", () => {
      void this.handleApply(applyBtn, cancelBtn);
    });
    applyBtn.focus();
  }

  private renderRow(parent: HTMLElement, item: DriftedFile): void {
    const row = parent.createEl("details", { cls: "molbio-reconcile-fm-row" });

    const summary = row.createEl("summary", { cls: "molbio-reconcile-fm-row-summary" });
    summary.createEl("span", {
      cls: "molbio-reconcile-fm-row-name",
      text: item.file.basename,
    });
    const count = item.drift.length;
    summary.createEl("span", {
      cls: "molbio-reconcile-fm-row-count",
      text: `${count} outdated propert${count === 1 ? "y" : "ies"}`,
    });
    summary.createEl("span", {
      cls: "molbio-reconcile-fm-row-toggle",
      text: "Show details",
    });

    // Group drift entries by relation kind so the per-kind breakdown is tidy.
    const byKind = new Map<RelationKind, FrontmatterDriftEntry[]>();
    for (const entry of item.drift) {
      const list = byKind.get(entry.kind) ?? [];
      list.push(entry);
      byKind.set(entry.kind, list);
    }

    const detailList = row.createEl("ul", { cls: "molbio-reconcile-fm-row-details" });
    for (const [kind, entries] of byKind) {
      // Render: "parent: 1 (older: parent → canonical: molbio-parent-notes)"
      // If there are multiple legacy keys for the same kind we list each one.
      for (const entry of entries) {
        const li = detailList.createEl("li", { cls: "molbio-reconcile-fm-row-detail" });
        li.createEl("span", {
          cls: "molbio-reconcile-fm-kind",
          text: `${kind}: `,
        });
        li.createEl("span", {
          cls: "molbio-reconcile-fm-counts",
          text: `${entries.length} `,
        });
        const arrow = li.createEl("span", { cls: "molbio-reconcile-fm-mapping" });
        arrow.appendText("(older: ");
        arrow.createEl("code", { text: entry.legacyKey });
        arrow.appendText(" → canonical: ");
        arrow.createEl("code", { text: entry.canonicalKey });
        arrow.appendText(")");
      }
    }

    const pathLine = row.createEl("p", { cls: "molbio-reconcile-fm-row-path" });
    pathLine.createEl("code", { text: item.file.path });
  }

  // ── Apply ──────────────────────────────────────────────────────────────────

  private async handleApply(
    applyBtn: HTMLButtonElement,
    cancelBtn: HTMLButtonElement,
  ): Promise<void> {
    if (this.drifted.length === 0) {
      notify.ok("No changes needed.");
      this.close();
      return;
    }

    applyBtn.disabled = true;
    cancelBtn.disabled = true;
    applyBtn.setText("Applying…");

    let reconciled = 0;
    let failed = 0;
    let conflicted = 0;
    for (const item of this.drifted) {
      try {
        await safeProcessFrontMatter(
          this.app,
          item.file,
          (fm) => {
            // Keep current values authoritative when updating legacy readers.
            const projected = reconcileFrontmatterDrift(fm);
            for (const key of Object.keys(projected)) {
              (fm as Record<string, unknown>)[key] = projected[key];
            }
          },
          { expectedMtime: item.expectedMtime },
        );
        reconciled++;
      } catch (err) {
        if (err instanceof SafeProcessConflictError) {
          conflicted++;
          console.warn(
            `[MolBio] Reconcile skipped ${item.file.path} — changed externally since preview.`,
          );
          continue;
        }
        failed++;
        console.error(`[MolBio] Reconcile failed for ${item.file.path}:`, err);
      }
    }

    if (reconciled === 0 && conflicted === 0) {
      notify.ok("No changes needed.");
    } else {
      const note = reconciled === 1 ? "note" : "notes";
      const failedSuffix = failed > 0
        ? ` (${failed} failed)`
        : "";
      const conflictSuffix = conflicted > 0
        ? ` (${conflicted} changed externally — re-run to retry)`
        : "";
      notify.ok(`Reconciled ${reconciled} ${note}${failedSuffix}${conflictSuffix}.`);
    }
    this.close();
  }
}
