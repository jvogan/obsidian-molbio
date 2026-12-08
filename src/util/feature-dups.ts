/**
 * feature-dups.ts — Shared duplicate-name resolver for feature-creating modals.
 *
 * Three feature-add surfaces (add-feature-modal, feature-library Add and
 * feature-library Import JSON) need to handle the "this name already exists"
 * case consistently. Appending a second entry with the same name without a
 * prompt would make name-keyed engines (matchFeatureByIdentity, comparison
 * diff, library lookup) silently drop or merge entries the user didn't
 * realize were duplicates.
 *
 * This module unifies the resolution into a single `resolveDuplicateName`
 * helper used by all three modals so the UX is shared.
 *
 * Design:
 *   - Caller passes the proposed name and the array of sibling entries (each
 *     must expose a `name: string`).
 *   - If no name collision exists, returns `{ action: "rename", newName }`
 *     with the trimmed input name so callers always use the resolved value.
 *   - Otherwise, opens a small themed modal asking the user to choose:
 *       Use existing  → returns `{ action: "use-existing" }`
 *                       caller should skip the create and reuse the match
 *       Replace       → returns `{ action: "replace" }`
 *                       caller should overwrite the matching sibling
 *       Rename        → returns `{ action: "rename", newName }` with an
 *                       auto-suffixed alternative the user accepted
 *       Cancel / Esc  → returns `{ action: "cancel" }`
 *
 * The Use-existing / Replace / Rename / Cancel labels map cleanly to all
 * three call sites; callers wire each branch to the matching primitive
 * (skip, splice-replace, or push with a new name). Add-feature only needs
 * Rename / Cancel since same-name+identical-coords is treated as an edit
 * upstream — it can opt out of the extra buttons via `options.allowUseExisting`
 * and `options.allowReplace` (default `false` for both to stay backwards
 * compatible with that flow).
 */

import { App, Modal } from "obsidian";
import { setModalTitleHeading, captureAndRestoreFocus } from "../view/modal-utils";

/** Discriminated union returned by {@link resolveDuplicateName}. */
export type DuplicateNameResolution =
  | { action: "use-existing" }
  | { action: "replace" }
  | { action: "rename"; newName: string }
  | { action: "cancel" };

/** Minimum shape the helper needs from each sibling. */
export interface NamedEntry {
  name: string;
}

export interface ResolveDuplicateNameOptions {
  /**
   * Short label describing the bucket the new entry is being added to,
   * shown in the modal copy (e.g. "feature library", "plasmid"). Defaults
   * to "this list" if omitted.
   */
  contextLabel?: string;
  /**
   * Show the "Use existing" button. Set to `false` for flows where there is
   * no useful "use existing" semantic (e.g. add-feature, which writes into a
   * plasmid block). Default: `true`.
   */
  allowUseExisting?: boolean;
  /**
   * Show the "Replace" button. Set to `false` for flows that don't yet
   * support in-place overwrite. Default: `true`.
   */
  allowReplace?: boolean;
  /**
   * Predicate used to filter the sibling array to entries that count as
   * collisions. Default: case-insensitive trimmed-name equality. Callers
   * with extra constraints (e.g. add-feature's "same name BUT different
   * coords" rule) can pass a stricter predicate.
   */
  isCollision?: (proposed: string, sibling: NamedEntry) => boolean;
}

/**
 * Resolve a proposed name against a list of siblings, prompting the user
 * via a themed modal when a collision is detected. See module header for
 * the full action contract.
 */
export async function resolveDuplicateName(
  app: App,
  proposedName: string,
  existing: ReadonlyArray<NamedEntry>,
  options: ResolveDuplicateNameOptions = {},
): Promise<DuplicateNameResolution> {
  const trimmed = proposedName.trim();
  const lower = trimmed.toLowerCase();
  const isCollision =
    options.isCollision ??
    ((p, s) => s.name.trim().toLowerCase() === p.trim().toLowerCase());

  const collisions = existing.filter((e) => isCollision(trimmed, e));
  if (collisions.length === 0) {
    return { action: "rename", newName: trimmed };
  }

  const suffixed = computeAutoSuffix(trimmed, existing);
  const contextLabel = options.contextLabel ?? "this list";
  const allowUseExisting = options.allowUseExisting !== false;
  const allowReplace = options.allowReplace !== false;

  return new Promise<DuplicateNameResolution>((resolve) => {
    let settled = false;
    const settle = (result: DuplicateNameResolution): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const modal = new Modal(app);
    modal.containerEl?.classList?.add("molbio-dialog-layer");
    captureAndRestoreFocus(modal);
    setModalTitleHeading(modal.titleEl, "Feature name already exists");

    modal.onOpen = () => {
      const { contentEl } = modal;
      contentEl.empty();
      contentEl.addClass("molbio-confirm-modal");
      contentEl.addClass("molbio-dup-name-modal");

      const lead = contentEl.createEl("p", { cls: "molbio-confirm-message" });
      lead.createSpan({ text: `An entry named "` });
      lead.createEl("strong", { text: trimmed });
      lead.createSpan({ text: `" already exists in ${contextLabel}.` });

      contentEl.createEl("p", {
        cls: "molbio-confirm-message",
        text:
          `Renaming would save as "${suffixed}". ` +
          (allowUseExisting ? "Use existing skips this add. " : "") +
          (allowReplace ? "Replace overwrites the match." : ""),
      });

      const buttons = contentEl.createDiv({ cls: "molbio-confirm-buttons" });

      const cancelBtn = buttons.createEl("button", {
        text: "Cancel",
        cls: "molbio-action-btn",
      });
      cancelBtn.addEventListener("click", () => {
        settle({ action: "cancel" });
        modal.close();
      });

      if (allowUseExisting) {
        const useExistingBtn = buttons.createEl("button", {
          text: "Use existing",
          cls: "molbio-action-btn",
        });
        useExistingBtn.addEventListener("click", () => {
          settle({ action: "use-existing" });
          modal.close();
        });
      }

      if (allowReplace) {
        const replaceBtn = buttons.createEl("button", {
          text: "Replace",
          cls: "molbio-action-btn mod-warning",
        });
        replaceBtn.addEventListener("click", () => {
          settle({ action: "replace" });
          modal.close();
        });
      }

      const renameBtn = buttons.createEl("button", {
        text: `Rename to "${suffixed}"`,
        cls: "molbio-action-btn mod-cta",
      });
      renameBtn.addEventListener("click", () => {
        settle({ action: "rename", newName: suffixed });
        modal.close();
      });

      modal.scope.register([], "Escape", () => {
        settle({ action: "cancel" });
        modal.close();
      });

      // Default focus: the safer Rename CTA (matches the auto-suffix flow
      // the original add-feature-modal used, so Enter always picks a
      // non-destructive path).
      requestAnimationFrame(() => {
        renameBtn.focus();
      });
    };

    modal.onClose = () => {
      modal.contentEl.empty();
      settle({ action: "cancel" });
    };

    modal.open();
  });
}

/**
 * Walk `name`, `name-2`, `name-3`, … until a token isn't taken by another
 * sibling. Exposed for callers (e.g. tests) and reused by the modal copy.
 */
export function computeAutoSuffix(
  name: string,
  siblings: ReadonlyArray<NamedEntry>,
): string {
  const taken = new Set<string>();
  for (const s of siblings) taken.add(s.name.trim().toLowerCase());
  if (!taken.has(name.toLowerCase())) return name;
  let suffix = 2;
  while (suffix < 1000) {
    const candidate = `${name}-${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
    suffix += 1;
  }
  return `${name}-${Date.now()}`;
}
