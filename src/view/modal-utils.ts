import { writeWithPrivateOwnership } from "../standalone-export-privacy";
/**
 * modal-utils.ts — Shared helpers for Obsidian-Modal a11y wiring.
 *
 * Obsidian's `titleEl` is a generic `<div>` (not a heading), so the first
 * in-body heading in our modals (usually `<h3>`) breaks the screen-reader
 * document outline (h1/h2/h3 → no h2 anchor for the modal). This helper
 * promotes `titleEl` to `role="heading" aria-level="2"` so the outline reads
 * cleanly without changing visual semantics.
 *
 * Usage in a modal's `onOpen()`:
 *   setModalTitleHeading(this.titleEl, "Generate strategy canvas — pET28a");
 */
import { Modal, TFile, type App } from "obsidian";
import * as Obsidian from "obsidian";
import { assertNonInventoryOutputTarget } from "../inventory-stock-constraints";
import { computeVaultRevision } from "../vault-revision";
import { processEditorSafeText } from "../util/editor-safe-write";

let nextConfirmDialogId = 0;

/**
 * Set the modal title text AND promote the wrapper to a level-2 heading for
 * assistive technology. Use this in place of `titleEl.setText(...)` in every
 * MolBio modal whose first in-body heading is `<h3>` (which is most of them,
 * since the visual style for section dividers is h3-sized).
 *
 * Side effects:
 *   - Sets the text on `titleEl`.
 *   - Sets `role="heading"` and `aria-level="2"` on `titleEl`.
 *   - No-ops cleanly when `titleEl` is null/undefined.
 */
export function setModalTitleHeading(
  titleEl: HTMLElement | null | undefined,
  text: string,
): void {
  if (!titleEl) return;
  titleEl.setText(text);
  titleEl.setAttribute("role", "heading");
  titleEl.setAttribute("aria-level", "2");
}

/**
 * Parse a JSON textarea into a typed array with helpful error context.
 *
 * On parse failure, throws a multi-line error message that includes the
 * computed line/column from the parser's "at position N" hint (when
 * available), the expected shape, and the parser's own message. On
 * non-array results, throws a clear shape mismatch message.
 *
 * Used by the freezer/plate/sanger-confirmation board modals which expose
 * a JSON-as-textarea editing surface.
 */
export function parseJsonArray<T>(
  raw: string,
  expectedShape: string,
): T[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const positionMatch = /position\s+(\d+)/i.exec(message);
    let location = "";
    if (positionMatch) {
      const pos = Number(positionMatch[1]);
      const upTo = raw.slice(0, Math.max(0, pos));
      const line = upTo.split("\n").length;
      const col = upTo.length - upTo.lastIndexOf("\n");
      location = ` (line ${line}, column ${col})`;
    }
    throw new Error(
      `Could not parse JSON${location}.\n` +
      `Expected ${expectedShape}.\n` +
      `Parser said: ${message}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Expected a JSON array (${expectedShape}). Got ${parsed === null ? "null" : typeof parsed}.`,
    );
  }
  return parsed as T[];
}

/** A second dialog may be mounted but still waiting for its opening frame. */
function coveredByDialog(modal: Modal, target: HTMLElement): boolean {
  const dialogs = target.ownerDocument.querySelectorAll(".modal-container:not(.is-closing):not([hidden])");
  const top = dialogs[dialogs.length - 1];
  return !!top && top !== modal.containerEl && !top.contains(target);
}

/**
 * When a modal opens, the previously-focused element (the "opener") loses
 * focus to the modal's inner controls. Obsidian doesn't restore opener focus
 * on close, which strands keyboard users at the body after a
 * Digest → Ligation/Gibson handoff chain.
 *
 * This helper wires both `onOpen()` and `onClose()` hooks on a `Modal`:
 *   - In `onOpen`, capture `document.activeElement` as the opener and chain
 *     the modal's original `onOpen` so existing setup still runs.
 *   - In `onClose`, after running the modal's original `onClose`, restore
 *     focus to the captured opener if it's still in the DOM.
 *
 * Call after assigning any instance lifecycle handlers and before `open()`.
 * Subclasses with prototype methods can do this in the constructor.
 */
export function captureAndRestoreFocus(modal: Modal): void {
  // Capture the opener at the moment the modal opens so we restore the
  // element that the user actually came from, not a stale closure.
  let opener: HTMLElement | null = null;
  let ownerDocument: Document | null = null;

  const originalOnOpen = modal.onOpen?.bind(modal);
  const originalOnClose = modal.onClose?.bind(modal);

  modal.onOpen = function patchedOnOpen(): void | Promise<void> {
    ownerDocument =
      (modal.containerEl as HTMLElement | undefined)?.ownerDocument
      ?? (typeof document !== "undefined" ? document : null);
    const active = ownerDocument?.activeElement ?? null;
    const HTMLElementCtor = ownerDocument?.defaultView?.HTMLElement;
    opener = HTMLElementCtor && active instanceof HTMLElementCtor
      ? active
      : null;
    return originalOnOpen?.();
  };

  modal.onClose = function patchedOnClose(): void {
    const result = originalOnClose?.();
    // Restore only if the opener is still attached to the DOM and is
    // still focusable. Use the modal's owner document so a pop-out opener is
    // never tested against (or focused through) the main Obsidian document.
    // We guard with `contains` to avoid throwing on disposed elements and
    // wrap in try/catch in case of detached
    // nodes that pass contains() but are not focusable.
    if (opener && ownerDocument?.contains(opener)) {
      // A new dialog or an explicit handoff may already own focus.
      const active = ownerDocument.activeElement;
      if (active && active !== ownerDocument.body && active !== ownerDocument.documentElement
        && !modal.containerEl?.contains?.(active)) return result;
      if (coveredByDialog(modal, opener)) return result;
      try {
        opener.focus({ preventScroll: true });
      } catch {
        // Swallow — restoring focus is best-effort, never fatal.
      }
    }
    return result;
  };
}

/** The shared prompt, choice and confirm boxes wear the same frame as the plugin's other dialogs. */
function frameSharedDialog(modal: Modal): void {
  modal.modalEl?.classList?.add("molbio-modal-frame", "molbio-modal-frame--fixed", "molbio-shared-dialog");
}

/** Wait for the host's opening focus, without undoing a later choice or handoff. */
function focusSharedField(modal: Modal, field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): void {
  const doc = field.ownerDocument;
  const openingFocus = doc.activeElement;
  doc.defaultView?.requestAnimationFrame(() => {
    if (!field.isConnected || coveredByDialog(modal, field)) return;
    const active = doc.activeElement;
    if (active && active !== openingFocus && active !== doc.body && active !== doc.documentElement
      && active !== field && active !== modal.modalEl
      && !(modal.containerEl.contains(active) && active.matches(".modal-close-button"))) return;
    field.focus();
    if (field.tagName === "INPUT") (field as HTMLInputElement).select();
  });
}

/**
 * When an importer would create a note that collides with an existing path,
 * ask the user what to do instead of refusing with a Notice. Returns:
 *
 *   - `{ action: "rename", newPath }` → caller should retarget to `newPath`,
 *      which is guaranteed not to exist at the time of resolution.
 *   - `{ action: "overwrite" }` → caller should overwrite the existing file.
 *     The "Overwrite" button requires a second inline confirm step before
 *     this is returned, so accidental clicks can't silently destroy notes.
 *   - `{ action: "cancel" }` → user cancelled (also returned when the modal
 *     is dismissed via the close-X or Esc).
 *
 * The proposed rename target uses the same auto-suffix loop pattern as
 * `sample-plasmid-picker-modal#resolveTargetPath` and `vault-names#findUnusedVaultPath`:
 * `<stem>.md`, `<stem>-2.md`, `<stem>-3.md`, … until an unused name is found.
 *
 * Pattern: collision arbitration belongs in the modal layer, not in the
 * importer body, so all five importers (FASTA / GenBank / AB1 / accession /
 * article) share one consistent UX. Callers do NOT need to wire any Notice
 * fallbacks — this helper owns the failure mode.
 */
export function confirmCollision(
  app: App,
  path: string,
  preserveExisting = false,
): Promise<{ action: "overwrite" | "rename" | "cancel"; newPath?: string }> {
  return new Promise((resolve) => {
    const safePath = normalizeVaultWritePath(path);
    const existingAtPath = app.vault.getAbstractFileByPath(safePath);
    const canOverwriteFile = existingAtPath instanceof TFile;

    // Compute the proposed rename target up-front so we can show it to the
    // user as a hint. Mirror the auto-suffix loop in sample-plasmid-picker-modal
    // and vault-names: try -2, -3, … up to 10_000, then checked timestamp
    // suffixes. Every candidate is probed before it is returned so the helper
    // never hands the writer a known-colliding fallback.
    //
    // This initial resolution is purely a UI hint. The actual
    // path returned on click is re-resolved at click time below — otherwise a
    // parallel writer (HTTP bridge, another modal) could grab the suffixed
    // slot between modal-open and click, causing the rename to fail with a
    // generic "File already exists" error.
    const resolveUnusedPath = (): string => {
      return findUnusedCollisionPath(app, safePath);
    };
    const proposedNewPath = resolveUnusedPath();

    let resolved = false;
    const settle = (
      result: { action: "overwrite" | "rename" | "cancel"; newPath?: string },
    ): void => {
      if (resolved) return;
      resolved = true;
      resolve(result);
    };

    const modal = new Modal(app);
    modal.containerEl?.classList?.add("molbio-dialog-layer");
    frameSharedDialog(modal);
    modal.titleEl.setText("File already exists");
    modal.titleEl.setAttribute("role", "heading");
    modal.titleEl.setAttribute("aria-level", "2");

    modal.onOpen = () => {
      const { contentEl } = modal;
      contentEl.empty();
      contentEl.addClass("molbio-collision-modal");

      // Body: explain the conflict and show the proposed rename target.
      const body = contentEl.createDiv({ cls: "molbio-collision-body" });
      body.createEl("p", {
        text: `There's already a ${canOverwriteFile ? "file" : "folder"} at "${safePath}". What would you like to do?`,
      });
      const renameHint = body.createEl("p", {
        cls: "molbio-collision-rename-hint",
        text: `Renaming would save as "${proposedNewPath}".`,
      });
      if (!canOverwriteFile || preserveExisting) {
        body.createEl("p", {
          cls: "molbio-collision-rename-hint",
          text: preserveExisting
            ? "Choose a new name to keep the existing note."
            : "Folder conflicts can only be resolved by choosing a new file name or cancelling.",
        });
      }

      // Buttons row.
      const buttonRow = contentEl.createDiv({ cls: "molbio-collision-buttons" });

      // Button color hierarchy: the primary CTA color (orange in some themes) on
      // the "safe" rename action would mislead users into reading it as "do the
      // impactful thing the user originally asked for." Within `confirmCollision`
      // there's no open-existing branch — the rename is the safe-but-still-an-action
      // path, the overwrite is destructive, and cancel is neutral. So rename
      // gets neutral styling (no `mod-cta`), overwrite keeps the warned
      // treatment, and cancel stays plain. Class hooks `molbio-collision-*-action`
      // let styles.css enforce the hierarchy across themes.
      const renameBtn = buttonRow.createEl("button", {
        cls: "molbio-action-btn molbio-collision-rename-action",
        text: "Use a new name",
        attr: { type: "button" },
      });
      renameBtn.addEventListener("click", () => {
        // Re-resolve the unused path immediately before
        // settling so we don't hand the caller a stale slot that another
        // writer grabbed between modal-open and click.
        const freshPath = resolveUnusedPath();
        // If the click-time resolution differs from the initial hint, briefly
        // surface the new target so the user sees the actual write path
        // (best-effort UI nicety — the resolution is the authoritative value).
        if (freshPath !== proposedNewPath) {
          renameHint.setText(`Renaming would save as "${freshPath}".`);
        }
        settle({ action: "rename", newPath: freshPath });
        modal.close();
      });

      const overwriteBtn = canOverwriteFile && !preserveExisting
        ? buttonRow.createEl("button", {
            cls: "molbio-action-btn mod-warning molbio-collision-overwrite-action",
            text: "Overwrite",
            attr: { type: "button" },
          })
        : null;

      const cancelBtn = buttonRow.createEl("button", {
        cls: "molbio-action-btn molbio-collision-cancel-action",
        text: "Cancel",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        settle({ action: "cancel" });
        modal.close();
      });

      // Overwrite requires a second inline confirm step so a stray click
      // can't silently replace user data.
      const confirmRow = contentEl.createDiv({
        cls: "molbio-collision-confirm-row",
        attr: { role: "region", "aria-live": "polite" },
      });
      confirmRow.hide();

      if (overwriteBtn) {
        overwriteBtn.addEventListener("click", () => {
          // First click: reveal the inline confirm UI. Disable the original
          // buttons so the modal has a single active state at a time.
          confirmRow.empty();
          confirmRow.style.removeProperty("display");
          renameBtn.setAttribute("disabled", "true");
          overwriteBtn.setAttribute("disabled", "true");
          cancelBtn.setAttribute("disabled", "true");

          confirmRow.createEl("p", {
            cls: "molbio-collision-confirm-prompt",
            text: `Are you sure? This will replace "${safePath}".`,
          });
          const confirmButtons = confirmRow.createDiv({
            cls: "molbio-collision-confirm-buttons",
          });
          const confirmYes = confirmButtons.createEl("button", {
            cls: "molbio-action-btn mod-warning",
            text: "Confirm",
            attr: { type: "button" },
          });
          confirmYes.addEventListener("click", () => {
            settle({ action: "overwrite" });
            modal.close();
          });
          const confirmCancel = confirmButtons.createEl("button", {
            cls: "molbio-action-btn",
            text: "Cancel",
            attr: { type: "button" },
          });
          confirmCancel.addEventListener("click", () => {
            // Roll back to the first-stage buttons rather than dismissing
            // the whole modal — user may want to choose Rename instead.
            confirmRow.hide();
            confirmRow.empty();
            renameBtn.removeAttribute("disabled");
            overwriteBtn.removeAttribute("disabled");
            cancelBtn.removeAttribute("disabled");
            renameBtn.focus();
          });
          confirmYes.focus();
        });
      }

      // Default focus: the safe choice (rename) so Enter doesn't destroy data.
      renameBtn.focus();
    };

    modal.onClose = () => {
      modal.contentEl.empty();
      // If the user dismissed the modal without clicking a button (Esc or
      // close-X), treat it as Cancel.
      settle({ action: "cancel" });
    };

    modal.open();
  });
}

export function splitVaultPathExtension(path: string): { stem: string; ext: string } {
  const lastSlash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const hasExtension = dot > lastSlash + 1 && dot < path.length - 1;
  return hasExtension
    ? { stem: path.slice(0, dot), ext: path.slice(dot) }
    : { stem: path, ext: "" };
}

function normalizeVaultWritePath(path: string): string {
  const raw = String(path ?? "")
    .trim()
    .replace(/\\/g, "/");
  if (!raw) throw new Error("Vault path is required.");
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || /[\u0000-\u001F\u007F]/.test(raw)) {
    throw new Error("Vault path must be a safe vault-relative path.");
  }
  const clean = raw.replace(/\/{2,}/g, "/");
  if (!clean) throw new Error("Vault path is required.");
  const segments = clean.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("Vault path must not contain empty, . or .. segments.");
  }
  return clean;
}

function findUnusedCollisionPath(app: App, desiredPath: string): string {
  const safePath = normalizeVaultWritePath(desiredPath);
  if (!app.vault.getAbstractFileByPath(safePath)) return safePath;
  const { stem, ext } = splitVaultPathExtension(safePath);
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!app.vault.getAbstractFileByPath(candidate)) return candidate;
  }
  const stamp = Date.now();
  for (let i = 0; i < 10_000; i++) {
    const suffix = i === 0 ? String(stamp) : `${stamp}-${i + 1}`;
    const candidate = `${stem}-${suffix}${ext}`;
    if (!app.vault.getAbstractFileByPath(candidate)) return candidate;
  }
  throw new Error(`Unable to find an unused vault path for "${safePath}".`);
}

async function ensureVaultParentFolders(app: App, filePath: string): Promise<void> {
  const safePath = normalizeVaultWritePath(filePath);
  const lastSlash = safePath.lastIndexOf("/");
  if (lastSlash <= 0) return;
  const folder = safePath.slice(0, lastSlash);
  const parts = folder.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const existing = app.vault.getAbstractFileByPath(current);
    if (!existing) {
      await app.vault.createFolder(current);
      continue;
    }
    if (existing instanceof TFile) {
      throw new Error(`Cannot create "${safePath}" because "${current}" exists but is not a folder.`);
    }
  }
}

/**
 * The feature delete confirmation: "Delete sacB (gene)? …". The type tells
 * apart features that share a name, such as a gene and its CDS.
 */
export function featureDeleteMessage(feature: { name?: string; type?: string }): string {
  const name = feature.name?.trim() || "this feature";
  const type = feature.type?.trim();
  return `Delete ${name}${type ? ` (${type})` : ""}? Use Undo to restore it.`;
}

/**
 * a themed, screen-reader-aware replacement for
 * raw `window.confirm()`. Native browser dialogs have:
 *   - alien chrome that doesn't match Obsidian's theme,
 *   - no SR ARIA support (the message isn't reliably announced),
 *   - no theme-aware styling (light/dark/monotone),
 *   - data-loss-by-accident risk (cleared state on Cancel).
 *
 * This helper builds a small `Modal` with:
 *   - a level-2 heading promoted from `titleEl` (via `setModalTitleHeading`),
 *   - a paragraph with the prompt message,
 *   - two right-aligned buttons (Cancel + Confirm),
 *   - Esc-key handler that resolves with `false`,
 *   - default focus on the SAFER button (Cancel) so a hasty Enter doesn't
 *     trigger a destructive action.
 *
 * The promise resolves once: clicking Cancel or pressing Esc resolves with
 * `false`; clicking Confirm resolves with `true`; closing the modal via the
 * close-X also resolves with `false`.
 *
 * Style: pass `destructive: true` to render the confirm button with
 * `mod-warning` so the user gets a visual cue that the action can't be
 * silently undone in the modal itself (callers can still mention Cmd-Z in
 * the message when undo is available).
 */
export function confirmDialog(
  app: App,
  opts: {
    title: string;
    message?: string;
    confirmText?: string;
    cancelText?: string;
    destructive?: boolean;
    /** Optional builder called after the message paragraph to inject custom DOM (e.g. a <ul> path list). */
    content?: (el: HTMLElement) => void;
  },
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const modal = new Modal(app);
    modal.containerEl?.classList?.add("molbio-dialog-layer");
    frameSharedDialog(modal);
    setModalTitleHeading(modal.titleEl, opts.title);
    nextConfirmDialogId += 1;
    const titleId = `molbio-confirm-title-${nextConfirmDialogId}`;
    modal.titleEl.id = titleId;
    modal.modalEl.setAttribute("role", "dialog");
    modal.modalEl.setAttribute("aria-modal", "true");
    modal.modalEl.setAttribute("aria-labelledby", titleId);

    modal.onOpen = () => {
      const { contentEl } = modal;
      contentEl.empty();
      contentEl.addClass("molbio-confirm-modal");

      // Message paragraph. The plain `<p>` text is naturally announced by
      // screen readers when the modal dialog gains focus.
      if (opts.message) {
        contentEl.createEl("p", {
          cls: "molbio-confirm-message",
          text: opts.message,
        });
      }

      if (opts.content) opts.content(contentEl);

      const buttons = contentEl.createDiv({ cls: "molbio-confirm-buttons" });

      const cancelBtn = buttons.createEl("button", {
        text: opts.cancelText ?? "Cancel",
        cls: "molbio-action-btn",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        settle(false);
        modal.close();
      });

      const confirmBtn = buttons.createEl("button", {
        text: opts.confirmText ?? "Confirm",
        cls: opts.destructive ? "molbio-action-btn mod-warning" : "molbio-action-btn mod-cta",
        attr: { type: "button" },
      });
      confirmBtn.addEventListener("click", () => {
        settle(true);
        modal.close();
      });

      // Consume Escape so the host leaves the dialog underneath open.
      modal.scope.register([], "Escape", (event) => {
        event?.preventDefault();
        event?.stopImmediatePropagation();
        modal.close();
        return false;
      });

      // Default focus: the SAFER button. For destructive actions that's
      // Cancel; for benign confirms it's still Cancel by convention (no
      // accidental Enter destroys anything). RAF defers focus until the
      // modal is in the DOM and ready to receive it.
      const view = contentEl.ownerDocument.defaultView;
      if (typeof view?.requestAnimationFrame === "function") {
        view.requestAnimationFrame(() => cancelBtn.focus());
      } else {
        cancelBtn.focus();
      }
    };

    modal.onClose = () => {
      modal.contentEl.empty();
      // Escape or the header close can reach the underlying modal during the
      // same event. Keep its dismissal guard active until that event ends.
      if (!settled) setTimeout(() => settle(false), 0);
    };

    // Install focus capture only after lifecycle handlers exist; otherwise
    // assigning onOpen/onClose above would overwrite the wrapper entirely.
    captureAndRestoreFocus(modal);
    modal.open();
  });
}

/**
 * Themed text-input prompt modal — replaces native `window.prompt()`.
 *
 * Returns a `Promise<string | null>`:
 *   - Resolves with the trimmed input value when the user submits (Enter or
 *     the Submit button), provided the value is non-empty after trimming.
 *   - Resolves with `null` when the user cancels (Escape, Cancel button, or
 *     the modal close-X).
 *
 * Keyboard discipline: Tab cycles between the input and the two buttons;
 * Enter in the input submits (or inserts newline when multiline — Cmd/Ctrl+Enter
 * submits instead); Escape dismisses. Focus returns to the opener after close
 * via `captureAndRestoreFocus`.
 *
 * Extended options:
 *   - `multiline` — render a `<textarea>` instead of `<input>`. Bare Enter
 *     inserts a newline; Cmd/Ctrl+Enter submits.
 *   - `monospace` — apply `molbio-prompt-input-monospace` (monospace font +
 *     pre whitespace) on the input or textarea.
 *   - `rows` — textarea row count (default 8); ignored when `multiline` is false.
 *   - `validate` — called on submit with the raw trimmed value. Return a
 *     non-null string to display an inline error and block resolution; return
 *     `null` to allow the dialog to resolve.
 *   - `suggestions` — existing values offered while typing in a single-line input.
 */
let promptSuggestionsId = 0;
export function promptDialog(
  app: App,
  opts: {
    title: string;
    message?: string;
    placeholder?: string;
    initialValue?: string;
    submitText?: string;
    cancelText?: string;
    multiline?: boolean;
    monospace?: boolean;
    rows?: number;
    validate?: (val: string) => string | null;
    suggestions?: readonly string[];
  },
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const modal = new Modal(app);
    modal.containerEl?.classList?.add("molbio-dialog-layer");
    frameSharedDialog(modal);
    setModalTitleHeading(modal.titleEl, opts.title);
    let compositionScope: Obsidian.Scope | undefined;

    modal.onOpen = () => {
      const { contentEl } = modal;
      contentEl.empty();
      contentEl.addClass("molbio-prompt-modal");

      if (opts.message) {
        contentEl.createEl("p", {
          cls: "molbio-confirm-message",
          text: opts.message,
        });
      }

      const inputCls = [
        "molbio-prompt-input",
        opts.monospace ? "molbio-prompt-input-monospace" : "",
      ].filter(Boolean).join(" ");

      // Create the correct input element type.
      let inputEl: HTMLInputElement | HTMLTextAreaElement;
      if (opts.multiline) {
        const ta = contentEl.createEl("textarea", {
          cls: inputCls,
          attr: {
            placeholder: opts.placeholder ?? "",
            rows: String(opts.rows ?? 8),
            "aria-label": opts.title,
          },
        });
        ta.value = opts.initialValue ?? "";
        inputEl = ta;
      } else {
        const input = contentEl.createEl("input", {
          type: "text",
          cls: inputCls,
          attr: {
            placeholder: opts.placeholder ?? "",
            value: opts.initialValue ?? "",
            "aria-label": opts.title,
            // A path or file name is not prose: no spelling marks under it.
            ...(/[\\/]|\.[A-Za-z0-9]{1,5}$/.test(opts.initialValue ?? "") ? { spellcheck: "false" } : {}),
          },
        });
        inputEl = input;
        if (opts.suggestions?.length) {
          const listId = `molbio-prompt-suggestions-${++promptSuggestionsId}`;
          input.setAttribute("list", listId);
          const list = contentEl.createEl("datalist", { attr: { id: listId } });
          for (const value of opts.suggestions) list.createEl("option", { attr: { value } });
        }
      }

      // Inline error paragraph — hidden until validation fires.
      const errorEl = contentEl.createEl("p", { cls: "molbio-prompt-error", attr: { role: "alert" } });
      errorEl.hide();

      const trySubmit = () => {
        const val = inputEl.value.trim();
        if (!val) return;
        if (opts.validate) {
          const err = opts.validate(val);
          if (err !== null) {
            errorEl.style.removeProperty("display");
            errorEl.setText(err);
            return;
          }
        }
        errorEl.hide();
        settle(val);
        modal.close();
      };

      inputEl.addEventListener("keydown", (ev) => {
        const key = ev as KeyboardEvent;
        if (key.isComposing || key.keyCode === 229) {
          key.stopPropagation();
          return;
        }
        if (key.key !== "Enter" || (opts.multiline && !key.metaKey && !key.ctrlKey)) return;
        if (!opts.multiline && opts.suggestions?.length) {
          // Let the browser commit a highlighted datalist option first.
          window.setTimeout(trySubmit, 0);
          return;
        }
        key.preventDefault();
        trySubmit();
      });

      const buttons = contentEl.createDiv({ cls: "molbio-confirm-buttons" });

      const cancelBtn = buttons.createEl("button", {
        text: opts.cancelText ?? "Cancel",
        cls: "molbio-action-btn",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        settle(null);
        modal.close();
      });

      const submitBtn = buttons.createEl("button", {
        text: opts.submitText ?? "OK",
        cls: "molbio-action-btn mod-cta",
        attr: { type: "button" },
      });
      submitBtn.addEventListener("click", trySubmit);

      modal.scope.register([], "Escape", () => {
        settle(null);
        modal.close();
        return false;
      });

      focusSharedField(modal, inputEl);
    };

    modal.onClose = () => {
      if (compositionScope) app.keymap.popScope(compositionScope);
      compositionScope = undefined;
      modal.contentEl.empty();
      settle(null);
    };

    captureAndRestoreFocus(modal);
    modal.open();
    // Obsidian handles the modal's own Escape before DOM keydown. A child
    // scope can stop that binding while leaving the native IME action intact.
    if (!settled && app.keymap && typeof Obsidian.Scope === "function") {
      compositionScope = new Obsidian.Scope(modal.scope);
      // A named binding would shadow ordinary Escape in the parent scope.
      compositionScope.register(null, null, (event) => {
        if ((event.isComposing || event.keyCode === 229) && (event.key === "Escape" || event.key === "Enter")) return true;
      });
      app.keymap.pushScope(compositionScope);
    }
  });
}

/**
 * Themed select-from-list prompt modal — for choosing one item from a known
 * set of options. Better UX than `promptDialog` when the candidate values are
 * enumerable (no typos possible, all options visible at a glance).
 *
 * Returns a `Promise<string | null>`:
 *   - Resolves with the selected option value on submit.
 *   - Resolves with `null` on cancel / Escape / close-X.
 */
export function selectDialog(
  app: App,
  opts: {
    title: string;
    message?: string;
    choices: string[];
    submitText?: string;
    cancelText?: string;
    intake?: boolean;
  },
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const modal = new Modal(app);
    modal.containerEl?.classList?.add("molbio-dialog-layer");
    frameSharedDialog(modal);
    setModalTitleHeading(modal.titleEl, opts.title);

    modal.onOpen = () => {
      const { contentEl } = modal;
      contentEl.empty();
      contentEl.addClass("molbio-prompt-modal");

      if (opts.message) {
        contentEl.createEl("p", {
          cls: "molbio-confirm-message",
          text: opts.message,
        });
      }

      const selectEl = contentEl.createEl("select", {
        cls: "molbio-prompt-select",
        attr: { "aria-label": opts.title },
      });
      for (const choice of opts.choices) {
        const opt = selectEl.createEl("option", { text: choice });
        opt.value = choice;
      }

      const buttons = contentEl.createDiv({ cls: "molbio-confirm-buttons" });

      const cancelBtn = buttons.createEl("button", {
        text: opts.cancelText ?? "Cancel",
        cls: "molbio-action-btn",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        settle(null);
        modal.close();
      });

      const submitBtn = buttons.createEl("button", {
        text: opts.submitText ?? (opts.intake ? "Continue" : "Delete"),
        cls: opts.intake ? "molbio-action-btn" : "molbio-action-btn mod-warning",
        attr: { type: "button" },
      });
      submitBtn.disabled = opts.choices.length === 0;
      submitBtn.addEventListener("click", () => {
        settle(selectEl.value);
        modal.close();
      });
      if (opts.intake) {
        selectEl.addEventListener("keydown", event => {
          if (event.key !== "Enter" || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          event.preventDefault();
          event.stopPropagation();
          submitBtn.click();
        });
      }

      modal.scope.register([], "Escape", () => {
        settle(null);
        modal.close();
        return false;
      });

      focusSharedField(modal, selectEl);
    };

    modal.onClose = () => {
      modal.contentEl.empty();
      settle(null);
    };

    captureAndRestoreFocus(modal);
    modal.open();
  });
}

/**
 * Wrap an async button click so the button shows a busy state for its
 * duration. Marks the button logically unavailable, sets `aria-busy="true"`,
 * swaps the label to `busyLabel`, runs the operation, then restores only the
 * busy state owned by this helper in `finally`.
 *
 * Deliberately do not use native `disabled` as the transient busy lock. Form
 * validity listeners may run while the operation awaits and intentionally set
 * `btn.disabled = true`; if the busy helper also owned that same property it
 * could not distinguish its temporary lock from the caller's new gate and
 * would incorrectly re-enable an invalid action on completion. Single-flight
 * protection lives in `BUSY_BUTTONS`, while `aria-disabled` and the busy label
 * communicate the temporary unavailable state.
 *
 * Used by the freezer/plate/sanger-confirmation/auto-annotate modals.
 */
const BUSY_BUTTONS = new WeakSet<HTMLButtonElement>();

/** Let a visible frame paint before starting work that the click does not need. */
export function afterFirstPaint(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let fallback: ReturnType<typeof setTimeout> | null = null;
    let firstFrame: number | null = null;
    let secondFrame: number | null = null;
    const view = typeof window !== "undefined" ? window : undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (fallback !== null) clearTimeout(fallback);
      if (firstFrame !== null) view?.cancelAnimationFrame?.(firstFrame);
      if (secondFrame !== null) view?.cancelAnimationFrame?.(secondFrame);
      resolve();
    };
    // Hidden windows may throttle animation frames indefinitely. The timeout
    // keeps a headless or background Obsidian window functional.
    const raf = view?.requestAnimationFrame?.bind(view);
    fallback = setTimeout(finish, 50);
    if (raf && (typeof document === "undefined" || !document.hidden)) {
      firstFrame = raf(() => {
        if (!settled) secondFrame = raf(finish);
      });
    }
  });
}

export async function withBusyButton(
  btn: HTMLButtonElement,
  busyLabel: string,
  operation: () => Promise<void>,
): Promise<void> {
  // Programmatic shortcuts can reach this helper even while the native
  // disabled button suppresses pointer clicks. Keep one in-flight operation
  // per control so repeated Mod+Enter / key-repeat cannot duplicate a vault
  // write or open the next workflow twice.
  if (
    btn.disabled
    || (btn.getAttribute("aria-disabled") === "true" && btn.getAttribute("data-molbio-footer-busy") !== "true")
    || BUSY_BUTTONS.has(btn)
  ) return;
  // The shared footer owns this button's single-flight state. Its action may
  // still use withBusyButton for the same control; run that operation without
  // taking over the footer's label and ARIA cleanup.
  if (btn.getAttribute("data-molbio-footer-busy") === "true") {
    BUSY_BUTTONS.add(btn);
    try {
      await operation();
    } finally {
      BUSY_BUTTONS.delete(btn);
    }
    return;
  }
  BUSY_BUTTONS.add(btn);
  const originalLabel = btn.textContent ?? "";
  const originalDisabled = btn.disabled;
  const originalAriaDisabled = btn.getAttribute("aria-disabled");
  btn.setAttribute("data-molbio-busy", "true");
  btn.setAttribute("aria-disabled", "true");
  btn.setAttribute("aria-busy", "true");
  btn.setText(busyLabel);
  try {
    await operation();
  } finally {
    BUSY_BUTTONS.delete(btn);
    // Preserve any native validity gate applied while the operation awaited.
    // `originalDisabled` is defensive (the early guard normally makes it
    // false); OR-ing rather than assigning false keeps caller state sovereign.
    btn.disabled = originalDisabled || btn.disabled;
    btn.removeAttribute("data-molbio-busy");
    btn.removeAttribute("aria-busy");
    if (btn.disabled) {
      btn.setAttribute("aria-disabled", "true");
    } else if (originalAriaDisabled === null) {
      btn.removeAttribute("aria-disabled");
    } else {
      btn.setAttribute("aria-disabled", originalAriaDisabled);
    }
    btn.setText(originalLabel);
  }
}

interface CollisionWriteOptions {
  /** Preserve caller-owned fields from the confirmed destination inside its atomic overwrite. */
  transformOverwrite?: (currentSource: string, replacement: string) => string;
  /** Never replace an existing file: a taken path offers a new name or Cancel. */
  createOnly?: boolean;
  /** Existing notes the collision dialog must preserve. */
  protectedFiles?: readonly (TFile | undefined)[];
  /** Check the caller's current state after confirmation, before writing. */
  canWrite?: () => boolean | Promise<boolean>;
  /**
   * Wrap the direct write (not the private-ownership route) so the caller can do
   * work that must succeed or be undone with it. `canWrite` runs inside the
   * wrapper, so a refusal undoes that work too.
   */
  commit?: (write: () => Promise<void>) => Promise<void>;
}

/** Thrown inside a `commit` wrapper when `canWrite` refuses, so the wrapper undoes its own work. */
class CollisionWriteRefused extends Error {
  constructor() {
    super("The note changed before it could be saved.");
  }
}

/** Run one write through `canWrite` and `commit`; false means `canWrite` refused. */
async function commitCollisionWrite(
  options: CollisionWriteOptions | undefined,
  write: () => Promise<void>,
  wrap = true,
): Promise<boolean> {
  const guarded = async () => {
    if (options?.canWrite && !await options.canWrite()) throw new CollisionWriteRefused();
    await write();
  };
  try {
    await (wrap && options?.commit ? options.commit(guarded) : guarded());
    return true;
  } catch (error) {
    if (error instanceof CollisionWriteRefused) return false;
    throw error;
  }
}

/**
 * Write a note from a modal, asking the user what to do when the path is
 * taken instead of throwing `'File already exists: ${path}'` and showing a
 * toast with no rename/overwrite/cancel choice.
 *
 * This shared helper:
 *   1. Ensures the parent folder chain exists (matches the legacy
 *      `ensureFolder` behavior).
 *   2. If the path is free, creates the file and returns the path.
 *   3. If the path is taken, surfaces `confirmCollision`:
 *        - "rename" → writes to the auto-suffixed path and returns it.
 *        - "overwrite" → updates the reviewed file through the editor-safe
 *          writer and returns the original path.
 *        - "cancel" → returns `null` so the caller can early-return
 *          without firing a notify.error toast.
 *
 * Callers should treat `null` as "user cancelled, do nothing" — no toast,
 * no exception. A non-null string is the actual path that was written
 * (which may differ from `desiredPath` if the user chose Rename).
 */
export async function writeVaultTextWithCollisionPrompt(
  app: App,
  desiredPath: string,
  content: string,
  options?: CollisionWriteOptions,
): Promise<string | null> {
  return writeVaultTextWithCollisionPromptBuilt(app, desiredPath, () => content, undefined, options);
}

/**
 * Collision-safe text writer whose content can depend on the final path.
 * Importers use this so a Rename decision updates the embedded note identity
 * while retaining the same compare-and-swap overwrite protection as the
 * fixed-content helper above.
 * Create-only callers can choose a new name or cancel when a path is taken.
 * A direct write can be wrapped at commit time, after any collision prompt.
 */
export async function writeVaultTextWithCollisionPromptBuilt(
  app: App,
  desiredPath: string,
  buildContent: (resolvedPath: string) => string | Promise<string>,
  ownership?: import("../standalone-export-privacy").PrivateWriteOwner,
  options?: CollisionWriteOptions,
): Promise<string | null> {
  const targetPath = normalizeVaultWritePath(desiredPath);
  // Ensure the entire parent chain exists before we try to write — same
  // multi-segment loop the legacy `ensureFolder` helpers used, with an
  // explicit file-as-folder guard for clearer, non-destructive failures.
  await ensureVaultParentFolders(app, targetPath);

  const createOnly = options?.createOnly === true;
  const existing = app.vault.getAbstractFileByPath(targetPath);
  if (createOnly || !existing) {
    let path = targetPath;
    while (true) {
      if (createOnly && app.vault.getAbstractFileByPath(path)) {
        const decision = await confirmCollision(app, targetPath, true);
        if (decision.action !== "rename" || !decision.newPath) return null;
        path = decision.newPath;
      }
      const target = path;
      const content = await buildContent(target);
      if (createOnly && app.vault.getAbstractFileByPath(target)) continue;
      try {
        const created = ownership
          ? await commitCollisionWrite(options, async () => { await writeWithPrivateOwnership(app, ownership, { path: target, content }); }, false)
          : await commitCollisionWrite(options, async () => { await app.vault.create(target, content); });
        return created ? target : null;
      } catch (error) {
        if (!createOnly || !app.vault.getAbstractFileByPath(target)) throw error;
      }
    }
  }

  // Capture the exact existing bytes before asking the user. Confirmation can
  // remain open while another editor changes the target; overwrite must be a
  // compare-and-swap against what the user actually reviewed.
  const protects = (file: TFile) => options?.protectedFiles?.some((protectedFile) =>
    file === protectedFile || targetPath === protectedFile?.path) ?? false;
  const preserveExisting = existing instanceof TFile && protects(existing);
  const overwriteRevision = !preserveExisting && existing instanceof TFile
    ? computeVaultRevision(await app.vault.read(existing))
    : null;

  const decision = await confirmCollision(app, targetPath, preserveExisting);
  if (decision.action === "cancel") return null;

  if (decision.action === "rename" && decision.newPath) {
    const renamePath = normalizeVaultWritePath(decision.newPath);
    await ensureVaultParentFolders(app, renamePath);
    // `confirmCollision` picks an unused suffix at the time of resolution.
    // Re-check just in case another process created the file in the
    // intervening millisecond; if it did, resolve another checked slot.
    const finalPath = app.vault.getAbstractFileByPath(renamePath)
      ? findUnusedCollisionPath(app, targetPath)
      : renamePath;
    await ensureVaultParentFolders(app, finalPath);
    const content = await buildContent(finalPath);
    const created = ownership
      ? await commitCollisionWrite(options, async () => { await writeWithPrivateOwnership(app, ownership, { path: finalPath, content }); }, false)
      : await commitCollisionWrite(options, async () => { await app.vault.create(finalPath, content); });
    return created ? finalPath : null;
  }

  if (decision.action === "overwrite") {
    const latest = app.vault.getAbstractFileByPath(targetPath);
    if (latest instanceof TFile && protects(latest)) return null;
    if (latest instanceof TFile && latest === existing && latest.path === targetPath && overwriteRevision) {
      const content = await buildContent(targetPath);
      const transform = (currentSource: string) => {
        const currentRevision = computeVaultRevision(currentSource);
        if (currentRevision !== overwriteRevision) {
          const error = new Error(
            `Cannot overwrite "${targetPath}" because it changed while the confirmation was open. Review the latest file and try again.`,
          ) as Error & { code?: string };
          error.code = "REVISION_CONFLICT";
          throw error;
        }
        assertNonInventoryOutputTarget(app.vault, targetPath, currentSource);
        return options?.transformOverwrite ? options.transformOverwrite(currentSource, content) : content;
      };
      const written = ownership
        ? await commitCollisionWrite(options, async () => { await writeWithPrivateOwnership(app, ownership, { path: targetPath, content }, { overwrite: { file: latest, transform } }); }, false)
        : await commitCollisionWrite(options, async () => { await processEditorSafeText(app, latest, targetPath, transform); });
      return written ? targetPath : null;
    }
    throw new Error(`Cannot overwrite "${targetPath}" because it was removed, moved, or replaced.`);
  }

  return null;
}

/**
 * Discriminated-union envelope returned by {@link safeWriteVault}. Callers can
 * exhaustively pattern-match on `status` instead of doing string-vs-null checks
 * on the underlying `writeVaultTextWithCollisionPrompt` return value.
 *
 * - `created`   → file did not exist; written at `path`.
 * - `renamed`   → user chose Rename in the collision prompt; written at
 *                  `path` (the auto-suffixed slot), where the originally
 *                  requested location is `requested`.
 * - `overwrote` → user chose Overwrite in the collision prompt; the existing
 *                  file at `path` was replaced in place.
 * - `cancelled` → user dismissed the collision prompt (or pressed Esc).
 * - `error`     → an unexpected exception was thrown while writing; `error`
 *                  is the raw thrown value so the caller can surface it via
 *                  `notify.error(...)`.
 */
export type SafeWriteResult =
  | { status: "created"; path: string }
  | { status: "renamed"; path: string; requested: string }
  | { status: "overwrote"; path: string }
  | { status: "cancelled" }
  | { status: "error"; error: unknown };

/**
 * Higher-level wrapper around {@link writeVaultTextWithCollisionPrompt} that
 * returns a discriminated-union envelope — easier for callers than the bare
 * `string | null` return type, because each branch carries the metadata that
 * branch needs (e.g. the requested path for `renamed`, the thrown value for
 * `error`).
 *
 * Why a separate helper instead of reworking the existing function: the
 * existing `writeVaultTextWithCollisionPrompt` is called from many sites
 * across the plugin; bumping its return type would force a large coordinated
 * migration. `safeWriteVault` is purely additive — callers can adopt it
 * gradually wherever the discriminated form is more ergonomic.
 *
 * Examples:
 *   const r = await safeWriteVault(app, "Plasmids/pUC19.md", content);
 *   if (r.status === "renamed") {
 *     notify.createdNote(displayName, r.path, r.requested);
 *   } else if (r.status === "created") {
 *     notify.createdNote(displayName, r.path);
 *   } else if (r.status === "overwrote") {
 *     notify.createdNote(displayName, r.path);
 *   } else if (r.status === "error") {
 *     notify.error("Save plasmid note", r.error);
 *   }
 *   // status === "cancelled" → no toast, no exception, just return.
 *
 * A name collision always asks the user, through the underlying helper.
 */
export async function safeWriteVault(
  app: App,
  path: string,
  content: string,
): Promise<SafeWriteResult> {
  // Peek at the vault BEFORE the write so we can distinguish "created" from
  // "overwrote" — both paths return `desiredPath` from
  // `writeVaultTextWithCollisionPrompt`, so the bare return type can't tell
  // them apart on its own.
  try {
    const targetPath = normalizeVaultWritePath(path);
    const preexisting = app.vault.getAbstractFileByPath(targetPath) !== null;
    const result = await writeVaultTextWithCollisionPrompt(app, targetPath, content);
    if (result === null) {
      return { status: "cancelled" };
    }
    if (result !== targetPath) {
      return { status: "renamed", path: result, requested: targetPath };
    }
    // Same path returned → either the slot was free (created) or the user
    // chose Overwrite (overwrote). Disambiguate via the pre-write snapshot.
    return preexisting
      ? { status: "overwrote", path: targetPath }
      : { status: "created", path: targetPath };
  } catch (error) {
    return { status: "error", error };
  }
}
