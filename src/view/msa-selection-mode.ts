/**
 * msa-selection-mode.ts — MSA selection mode controller.
 *
 * Module-singleton behind the "Sanger read tray":
 *   • Floating tray overlay (starts at the bottom and can move to the top)
 *   • body.molbio-selection-mode-on CSS class gate for chip visibility
 *   • Session-only tray state (sequence payloads never enter settings.json)
 *   • Reads leave the tray only when added to MSA Builder or when the user
 *     confirms discarding them (no timed wipe)
 *
 * Usage:
 *   import { msaSelectionMode } from "./msa-selection-mode";
 *   // In plugin.onload():
 *   msaSelectionMode.bind(plugin);
 *   // In plugin.onunload():
 *   msaSelectionMode.unbind();
 */

import { setIcon } from "obsidian";
import type { App } from "obsidian";
import type { ParsedSequence } from "../plasmid/msa-builder-parse";
import { notify } from "../util/notify";
import { confirmDialog } from "./modal-utils";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SelectedSequence {
  /** Unique key for toggle detection, e.g. "sanger-read:<id>" or "inventory:<id>". */
  id: string;
  name: string;
  sequence: string;
  quality: number[];
  type: string;
  /** Human-readable source label, e.g. "from MyRead.ab1" or "inventory: PLM-001". */
  sourceLabel: string;
  /** Sequence length in bp; 0 for inventory items without known sequence. */
  lengthBp: number;
  /** Explicit user orientation retained when returning to the builder. */
  manualStrand?: ParsedSequence["manualStrand"];
  /** Existing viewer layout retained when returning to the builder. */
  layout?: ParsedSequence["layout"];
  /** Session-only trace bytes for a newly dropped AB1 read. */
  rawBuffer?: ParsedSequence["rawBuffer"];
  /** Existing vault trace path; avoids copying or flattening an AB1 read. */
  vaultFilePath?: ParsedSequence["vaultFilePath"];
  sourceRevision?: ParsedSequence["sourceRevision"];
}

// ─── Constants ────────────────────────────────────────────────────────────────

const SOFT_CAP       = 50;
const HARD_CAP       = 200;
const PER_ITEM_BP    = 50_000;
const TOTAL_BP_WARN  = 500_000;
const TOTAL_BP_HARD  = 1_000_000;
const SERIALIZED_BYTES_HARD = 4 * 1024 * 1024;
const METADATA_CHARS_HARD = 4_096;

function _warn(msg: string): void {
  notify.warn(msg);
}

// ─── Plugin host interface (avoids importing MolBioPlugin → circular dep) ────

interface SelectionModeHost {
  app: App;
  /** Deprecated `selectionCart` settings key, scrubbed on bind. */
  settings: { selectionCart?: unknown };
  saveSettings(): Promise<void>;
}

function serializedItemBytes(item: SelectedSequence): number {
  try {
    // JSON.stringify(ArrayBuffer) produces `{}`, but the cart owns the actual
    // in-memory trace until it returns to the builder. Count it against the
    // session cap rather than allowing AB1 buffers to bypass that guard.
    const metadataBytes = new TextEncoder().encode(JSON.stringify(item)).byteLength;
    const rawBufferBytes = item.rawBuffer instanceof ArrayBuffer
      ? item.rawBuffer.byteLength
      : 0;
    return metadataBytes + rawBufferBytes;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function selectedSequenceProblem(item: SelectedSequence): string | null {
  if (!item || typeof item !== "object") return "The selected item is invalid";
  if (typeof item.id !== "string" || !item.id.trim()) return "The selected item has no stable ID";
  if (typeof item.name !== "string" || !item.name.trim()) return "The selected item has no name";
  if (typeof item.sequence !== "string") return "The selected item has no readable sequence";
  if (!Array.isArray(item.quality) || item.quality.some((value) => !Number.isFinite(value))) {
    return "The selected item's quality values are invalid";
  }
  if (typeof item.type !== "string" || typeof item.sourceLabel !== "string") {
    return "The selected item's source metadata is invalid";
  }
  if (
    item.manualStrand !== undefined
    && item.manualStrand !== null
    && item.manualStrand !== 1
    && item.manualStrand !== -1
  ) {
    return "The selected item's orientation is invalid";
  }
  if (item.rawBuffer !== undefined && !(item.rawBuffer instanceof ArrayBuffer)) {
    return "The selected item's trace data is invalid";
  }
  if (
    item.vaultFilePath !== undefined
    && (typeof item.vaultFilePath !== "string" || !item.vaultFilePath.trim())
  ) {
    return "The selected item's trace path is invalid";
  }
  if (
    item.id.length + item.name.length + item.type.length + item.sourceLabel.length
      > METADATA_CHARS_HARD
  ) {
    return "The selected item's labels exceed the metadata limit";
  }
  if (item.sequence.length > PER_ITEM_BP || item.lengthBp > PER_ITEM_BP) {
    return `"${item.name}" exceeds the 50 kbp per-item limit`;
  }
  if (item.quality.length > PER_ITEM_BP) {
    return `"${item.name}" exceeds the per-item quality-data limit`;
  }
  if (!Number.isSafeInteger(item.lengthBp) || item.lengthBp < 0) {
    return `"${item.name}" has an invalid sequence length`;
  }
  return null;
}

// ─── Controller ───────────────────────────────────────────────────────────────

class MSASelectionModeController {
  active = false;
  items: SelectedSequence[] = [];

  private host: SelectionModeHost | null = null;
  private cartEl: HTMLElement | null = null;
  private cartLayoutObserver: MutationObserver | null = null;
  private cartLayoutSyncFrame: number | null = null;
  private cartLayoutSyncQueued = false;
  private confirmingDiscard = false;

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  bind(host: SelectionModeHost): void {
    this.host = host;
    this.items = [];
    // Tray state is strictly session-only; scrub any persisted `selectionCart`
    // entry on bind rather than hydrating sequence or quality payloads from settings.
    this.saveCart();
  }

  unbind(): void {
    this.deactivateMode(true);
    this.host = null;
  }

  // ── Mode toggle ────────────────────────────────────────────────────────────

  toggleMode(): Promise<void> | void {
    return this.active ? this.closeTray() : this.activateMode();
  }

  /** Close the tray. Reads in it are discarded only after the user confirms. */
  async closeTray(): Promise<void> {
    if (this.items.length > 0 && this.host) {
      if (this.confirmingDiscard) return;
      this.confirmingDiscard = true;
      try {
        const n = this.items.length;
        const discard = await confirmDialog(this.host.app, {
          title: "Discard selected reads?",
          message: `Remove ${n} read${n === 1 ? "" : "s"} from the Sanger read tray? Reads already in MSA Builder stay.`,
          confirmText: "Discard reads",
          cancelText: "Keep reads",
          destructive: true,
        });
        if (!discard || !this.active) return;
      } finally {
        this.confirmingDiscard = false;
      }
    }
    this.items = [];
    this.saveCart();
    this.deactivateMode(false);
  }

  /**
   * Enter selection mode, optionally carrying work that already exists in a
   * builder into the floating cart. Seeded rows are merged by id so changing
   * collection surfaces never turns into an implicit destructive reset.
   */
  activateMode(seedItems: SelectedSequence[] = []): void {
    if (seedItems.length > 0) {
      const existingIds = new Set(this.items.map((item) => item.id));
      let skipped = 0;

      for (const item of seedItems) {
        if (existingIds.has(item.id)) continue;
        if (this.selectionLimitProblem(item)) {
          skipped++;
          continue;
        }
        this.items.push(item);
        existingIds.add(item.id);
      }

      this.saveCart();
      if (skipped > 0) {
        _warn(`${skipped} existing builder row${skipped === 1 ? " was" : "s were"} not added because the selection limit was reached`);
      }
    }

    this.active = true;
    document.body.classList.add("molbio-selection-mode-on");
    this.buildCart();
  }

  /**
   * Escape closes the tray as Close does, but only when the key is pressed in the tray or with
   * nothing focused. A dialog, a menu, a text field, or the note editor keeps its own Escape: the
   * tray never takes it to ask whether to discard reads.
   */
  handleKeydown(event: KeyboardEvent): Promise<void> | void {
    if (!this.active || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (document.querySelector(".modal-container, .menu")) return;
    const target = event.target as Element | null;
    if (target?.closest?.("input, textarea, select, .cm-editor, [contenteditable]:not([contenteditable='false'])")) return;
    const inTray = !!target && !!this.cartEl?.contains?.(target);
    const nothingFocused = !target || target === document.body || target === document.documentElement;
    if (!inTray && !nothingFocused) return;
    return this.closeTray();
  }

  /** Deactivate mode. Pass clearItems=false to preserve the cart across modal transitions. */
  deactivateMode(clearItems: boolean): void {
    this.active = false;
    document.body.classList.remove("molbio-selection-mode-on");
    if (clearItems) {
      this.items = [];
      this.saveCart();
    }
    this.destroyCart();
  }

  // ── Item management ────────────────────────────────────────────────────────

  /**
   * Toggle an item in the cart.
   * Returns "added" / "removed" / "blocked" (cap/bp guard triggered, item unchanged).
   */
  toggleItem(item: SelectedSequence): "added" | "removed" | "blocked" {
    const idx = this.items.findIndex((i) => i.id === item.id);

    if (idx >= 0) {
      this.items.splice(idx, 1);
      this.updateCart();
      this.saveCart();
      return "removed";
    }

    const problem = this.selectionLimitProblem(item);
    if (problem) {
      _warn(problem);
      return "blocked";
    }

    this.items.push(item);

    // Soft cap warning (fires exactly at the threshold)
    if (this.items.length === SOFT_CAP) {
      _warn(`The Sanger read tray holds ${SOFT_CAP} or more sequences. Building the alignment can take longer.`);
    }

    this.updateCart();
    this.saveCart();
    return "added";
  }

  hasItem(id: string): boolean {
    return this.items.some((i) => i.id === id);
  }

  private selectionLimitProblem(item: SelectedSequence): string | null {
    const itemProblem = selectedSequenceProblem(item);
    if (itemProblem) return itemProblem;
    if (this.items.length >= HARD_CAP) {
      return `The Sanger read tray is full (${HARD_CAP} reads)`;
    }
    const totalBp = this.items.reduce((sum, current) => sum + current.sequence.length, 0);
    if (totalBp + item.sequence.length > TOTAL_BP_HARD) {
      return "The Sanger read tray holds up to 1 Mbp of sequence";
    }
    const totalBytes = this.items.reduce(
      (sum, current) => sum + serializedItemBytes(current),
      0,
    );
    if (totalBytes + serializedItemBytes(item) > SERIALIZED_BYTES_HARD) {
      return "The Sanger read tray holds up to 4 MiB of reads";
    }
    return null;
  }

  // ── Transfer to MSA Builder ────────────────────────────────────────────────

  async transferToMsaBuilder(): Promise<void> {
    if (!this.host) return;
    if (this.items.length === 0) return;

    const totalBp = this.items.reduce((sum, i) => sum + i.lengthBp, 0);
    if (totalBp > TOTAL_BP_WARN) {
      const mbp = (totalBp / 1_000_000).toFixed(2);
      const ok = await confirmDialog(this.host.app, {
        title: "Large alignment",
        message: `This selection contains ${mbp} Mbp and may render slowly.`,
        confirmText: "Continue anyway",
        cancelText: "Cancel",
        destructive: true,
      });
      if (!ok) return;
    }

    const transferable = this.items.filter((item) => item.sequence.trim().length > 0);
    const skipped = this.items.filter((item) => item.sequence.trim().length === 0);
    if (transferable.length === 0) {
      _warn(
        `${skipped.length} selected item${skipped.length === 1 ? " has" : "s have"} no sequence; nothing was transferred and the selection was retained`,
      );
      return;
    }

    const seqs: ParsedSequence[] = transferable
      .map((i) => ({
        id: i.id,
        name: i.name,
        sequence: i.sequence,
        quality: i.quality,
        type: (i.type as "AB1" | "FASTA" | "GenBank" | "SEQ") || "FASTA",
        sourceLabel: i.sourceLabel,
        manualStrand: i.manualStrand,
        layout: i.layout ? { ...i.layout } : undefined,
        rawBuffer: i.rawBuffer,
        vaultFilePath: i.vaultFilePath,
        sourceRevision: i.sourceRevision,
      }));

    const { openMsaBuilderModal } = await import("./msa-builder-modal");
    openMsaBuilderModal(this.host.app, seqs);

    const transferredIds = new Set(transferable.map((item) => item.id));
    this.items = this.items.filter((item) => !transferredIds.has(item.id));
    this.saveCart();
    if (skipped.length > 0) {
      _warn(
        `${transferable.length} transferred; ${skipped.length} skipped because no sequence was available. Skipped items remain selected`,
      );
      this.updateCart();
    } else {
      notify.ok(`${transferable.length} sequence${transferable.length === 1 ? "" : "s"} transferred to MSA Builder`);
      this.deactivateMode(false);
    }
  }

  /** The empty tray's way back: open MSA Builder and leave the tray. */
  private async openBuilderEmpty(): Promise<void> {
    if (!this.host) return;
    const app = this.host.app;
    this.deactivateMode(false);
    const { openMsaBuilderModal } = await import("./msa-builder-modal");
    openMsaBuilderModal(app);
  }

  // ── Cart DOM ───────────────────────────────────────────────────────────────

  private buildCart(): void {
    if (this.cartEl) return;

    const el = document.createElement("div");
    el.classList.add("molbio-selection-cart");
    el.setAttribute("role", "complementary");
    el.setAttribute("aria-label", "Sanger read tray");

    document.body.appendChild(el);
    this.cartEl = el;

    this.updateCart();
    syncSelectionCartLayoutClasses(el);

    const doc = el.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const ObserverCtor = doc?.defaultView?.MutationObserver
      ?? (typeof MutationObserver !== "undefined" ? MutationObserver : null);
    if (ObserverCtor && doc?.body) {
      this.cartLayoutObserver = new ObserverCtor((records) => {
        const currentCart = this.cartEl;
        if (!currentCart) return;
        const hasExternalMutation = records.some((record) => {
          const target = record.target;
          return target !== currentCart && !currentCart.contains?.(target);
        });
        if (hasExternalMutation) this.scheduleCartLayoutSync();
      });
      this.cartLayoutObserver.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden", "class"],
      });
    }
  }

  private scheduleCartLayoutSync(): void {
    const cartEl = this.cartEl;
    if (!cartEl || this.cartLayoutSyncFrame !== null || this.cartLayoutSyncQueued) return;
    const doc = cartEl.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
    if (typeof win?.requestAnimationFrame === "function") {
      this.cartLayoutSyncFrame = win.requestAnimationFrame(() => {
        this.cartLayoutSyncFrame = null;
        if (this.cartEl) syncSelectionCartLayoutClasses(this.cartEl);
      });
      return;
    }
    this.cartLayoutSyncQueued = true;
    queueMicrotask(() => {
      this.cartLayoutSyncQueued = false;
      if (this.cartEl) syncSelectionCartLayoutClasses(this.cartEl);
    });
  }

  private destroyCart(): void {
    if (this.cartLayoutObserver) {
      this.cartLayoutObserver.disconnect();
      this.cartLayoutObserver = null;
    }
    if (this.cartLayoutSyncFrame !== null) {
      const doc = this.cartEl?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
      const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
      win?.cancelAnimationFrame?.(this.cartLayoutSyncFrame);
      this.cartLayoutSyncFrame = null;
    }
    this.cartLayoutSyncQueued = false;
    if (!this.cartEl) return;
    this.cartEl.remove();
    this.cartEl = null;
  }

  private updateCart(): void {
    if (!this.cartEl) return;
    const el = this.cartEl;

    // Clear and rebuild
    while (el.firstChild) el.removeChild(el.firstChild);

    // ── Header ──────────────────────────────────────────────────────────────
    const header = el.createDiv({ cls: "molbio-selection-cart-header" });

    const titleEl = header.createDiv({ cls: "molbio-selection-cart-title" });
    const titleIcon = titleEl.createSpan({ cls: "molbio-selection-cart-title-icon" });
    setIcon(titleIcon, "mouse-pointer-2");
    titleEl.createSpan({ text: "Sanger read tray" });

    // Keep the position on the tray itself, which survives a change to its contents.
    const moveBtn = header.createEl("button", {
      cls: "clickable-icon molbio-selection-cart-move-btn",
      attr: { type: "button" },
    });
    const syncMoveButton = () => {
      const atTop = el.classList.contains("molbio-selection-cart--top");
      const label = atTop ? "Move Sanger read tray to bottom" : "Move Sanger read tray to top";
      moveBtn.setAttribute("aria-label", label);
      moveBtn.dataset.passiveHint = label;
      setIcon(moveBtn, atTop ? "arrow-down" : "arrow-up");
    };
    syncMoveButton();
    moveBtn.addEventListener("click", () => {
      el.classList.toggle("molbio-selection-cart--top");
      syncMoveButton();
    });

    const closeBtn = header.createEl("button", {
      cls: "molbio-selection-cart-cancel-btn",
      attr: {
        "aria-label": "Close Sanger read tray",
        type: "button",
      },
    });
    closeBtn.dataset.passiveHint = "Close Sanger read tray";
    const closeIcon = closeBtn.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(closeIcon, "x");
    closeBtn.createSpan({ text: "Close" });
    closeBtn.addEventListener("click", () => void this.closeTray());

    // ── Counter chip ─────────────────────────────────────────────────────────
    const totalBp = this.items.reduce((sum, i) => sum + i.lengthBp, 0);
    const counterText =
      this.items.length === 0
        ? "Open Inventory or an existing Sanger MSA to add reads, or return to MSA Builder"
        : `${this.items.length} selected · ${totalBp < 1000 ? `${totalBp.toLocaleString()} bp` : `${(totalBp / 1000).toFixed(1)} kbp`} total`;
    el.createDiv({ cls: "molbio-selection-cart-counter", text: counterText });
    if (this.items.length === 0) {
      const openBtn = el.createDiv({ cls: "molbio-selection-cart-empty-actions" })
        .createEl("button", {
          cls: "molbio-selection-cart-add-btn mod-cta",
          text: "Open MSA Builder",
          attr: { type: "button" },
        });
      openBtn.addEventListener("click", () => void this.openBuilderEmpty());
    }

    // ── Item list ────────────────────────────────────────────────────────────
    if (this.items.length > 0) {
      const list = el.createDiv({ cls: "molbio-selection-cart-list" });
      list.setAttribute("role", "list");

      for (const item of this.items) {
        const row = list.createDiv({
          cls: "molbio-selection-cart-item",
          attr: { role: "listitem" },
        });

        const info = row.createDiv({ cls: "molbio-selection-cart-item-info" });
        info.createSpan({
          cls: "molbio-selection-cart-item-name",
          text: item.name,
        });
        info.createSpan({
          cls: "molbio-selection-cart-item-source",
          text: item.sourceLabel,
        });

        const right = row.createDiv({ cls: "molbio-selection-cart-item-right" });

        if (item.lengthBp > 0) {
          right.createSpan({
            cls: "molbio-selection-cart-item-bp",
            text: `${item.lengthBp.toLocaleString()} bp`,
          });
        }

        const removeBtn = right.createEl("button", {
          cls: "molbio-selection-cart-item-remove",
          attr: {
            "aria-label": `Remove ${item.name}`,
            type: "button",
          },
        });
        removeBtn.dataset.passiveHint = "Remove";
        const removeIcon = removeBtn.createSpan({ attr: { "aria-hidden": "true" } });
        setIcon(removeIcon, "x");

        const capturedId = item.id;
        removeBtn.addEventListener("click", () => {
          this.items = this.items.filter((i) => i.id !== capturedId);
          this.updateCart();
          this.saveCart();
          this.syncChips();
        });
      }
    }

    // ── Footer ───────────────────────────────────────────────────────────────
    // An empty tray already offers "Open MSA Builder"; a second, disabled filled button would sit under it.
    if (this.items.length > 0) {
      const footer = el.createDiv({ cls: "molbio-selection-cart-footer" });
      const addBtn = footer.createEl("button", {
        cls: "molbio-selection-cart-add-btn mod-cta",
        text: "Add to MSA Builder",
        attr: { type: "button" },
      });
      addBtn.addEventListener("click", () => {
        if (this.items.length === 0) return;
        void this.transferToMsaBuilder();
      });
    }

    // Sync chip states in case the cart was rebuilt after a remove
    this.syncChips();
    syncSelectionCartLayoutClasses(el);
  }

  // ── Chip sync ─────────────────────────────────────────────────────────────

  syncChips(): void {
    document
      .querySelectorAll<HTMLElement>(".molbio-selection-chip")
      .forEach((chip) => {
        const id = chip.dataset.selectionId;
        if (!id) return;
        const selected = this.hasItem(id);
        chip.classList.toggle("is-selected", selected);
        chip.setAttribute("aria-pressed", String(selected));
        chip.setAttribute(
          "aria-label",
          selected ? "Remove from Sanger read tray" : "Add to Sanger read tray",
        );
        chip.dataset.passiveHint = selected ? "Remove from Sanger read tray" : "Add to Sanger read tray";
      });
  }

  // ── Persistence ───────────────────────────────────────────────────────────

  private saveCart(): void {
    if (!this.host) return;
    if (this.host.settings.selectionCart === undefined) return;
    this.host.settings.selectionCart = undefined;
    void this.host.saveSettings();
  }
}

// ─── Module singleton ─────────────────────────────────────────────────────────

export const msaSelectionMode = new MSASelectionModeController();

// Register on globalThis so modules that can't statically import this file
// (e.g. sanger-msa/index.ts whose test bundles don't have a full obsidian stub)
// can still access the controller at runtime via __molbioMSASelMode.
(globalThis as Record<string, unknown>).__molbioMSASelMode = msaSelectionMode;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Sync floating tray layout and visibility classes from current document state. */
export function syncSelectionCartLayoutClasses(
  cartEl: HTMLElement,
  doc: Document = cartEl.ownerDocument,
): void {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  const hasInDoc = typeof targetDoc?.querySelector === "function"
    ? (selector: string) => Boolean(targetDoc.querySelector(selector))
    : () => false;
  const hasList = typeof cartEl.querySelector === "function"
    ? Boolean(cartEl.querySelector(".molbio-selection-cart-list"))
    : false;

  cartEl.classList.toggle("is-beside-plasmid-view", hasInDoc(".molbio-plasmid-view"));
  cartEl.classList.toggle("is-empty", !hasList);

  const hasModal = hasInDoc(".modal-container .modal");
  const modalHasChips = hasModal && hasInDoc(".modal-container .molbio-selection-chip");
  cartEl.classList.toggle("is-hidden-for-modal", hasModal && !modalHasChips);
  cartEl.classList.toggle(
    "is-hidden-for-edit-sheet",
    hasInDoc(".molbio-seq-edit-sheet:not([hidden])"),
  );
}

/** Extract a display name from a vault path (strips directory + extension). */
export function sourceBaseName(vaultPath: string): string {
  return (
    vaultPath
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") ?? vaultPath
  );
}
