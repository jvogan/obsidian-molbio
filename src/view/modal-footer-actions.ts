/**
 * modal-footer-actions.ts — Shared modal footer "next action" component.
 *
 * Many modals (Create plasmid, PCR, Gibson, Ligation, BLAST results, Cloning
 * canvas, Article import, FASTA import, etc.) end in a footer with:
 *
 *   - an optional "Now run X" lead-in line
 *   - one or more primary next-action buttons (`mod-cta`)
 *   - a row of secondary actions
 *   - a "Close" button
 *   - sometimes Cmd/Ctrl+Enter wired to the primary action
 *
 * This component is the shared foundation for those footers: one
 * disabled-state styling, button order, and Notice wording when a
 * command-palette entry isn't registered.
 *
 * Pattern (per caller):
 *
 *   renderModalFooter(this.contentEl, this, {
 *     hintText: "Plasmid created. Now run a tool against it:",
 *     actions: [
 *       { label: "Open in PCR", primary: true,
 *         onClick: () => dispatchCommand(this.app, "open-pcr", "PCR") },
 *       { label: "Find primers",
 *         onClick: () => dispatchCommand(this.app, "find-primers", "Primer finder") },
 *     ],
 *   });
 *
 * The component returns `{ actionsEl, closeBtn }` so callers can override
 * close behavior, disable specific buttons after construction, etc.
 */

import type { App, Modal } from "obsidian";
import { notify } from "../util/notify";
import { setButtonDisabledReason } from "./ui-utils";

/** A single next-action button rendered in the footer row. */
export interface ModalFooterAction {
  /** Visible button label. */
  label: string;
  /** Optional sub-label exposed as passive accessible metadata. */
  description?: string;
  /** When true, the button gets Obsidian's `mod-cta` styling. */
  primary?: boolean;
  /** When true, the button is disabled and not clickable. */
  disabled?: boolean;
  /** Explanation shown in inline disabled-reason text. */
  disabledReason?: string;
  /** Label shown while an asynchronous action is running. */
  busyLabel?: string;
  /** Whether the action still owns its button when asynchronous work finishes. */
  canRestore?: () => boolean;
  /**
   * Click handler. May return a Promise; if it rejects, the error is
   * surfaced through `notify.error` so the user isn't left wondering why
   * nothing happened.
   */
  onClick: () => void | Promise<void>;
}

/** The Mod+Enter handler each modal's current footer registered, so a redraw can replace it. */
const footerShortcuts = new WeakMap<object, unknown>();

/** Options controlling layout, hint copy, and close behavior. */
export interface ModalFooterOptions {
  /** Label for the always-present Close button. Defaults to "Close". */
  closeLabel?: string;
  /**
   * Custom behavior for the Close button. Defaults to `modal.close()`. Use
   * this for modals that need to e.g. save a transient draft before close.
   */
  closeBehavior?: () => void;
  /** The next-action buttons rendered before the Close button. */
  actions?: ModalFooterAction[];
  /**
   * `"grid"` packs actions into a CSS grid (used when there are many
   * actions). `"compact"` is the default flex row. Auto-promoted to `"grid"`
   * when there are more than 3 actions even if the caller didn't ask.
   *
   * NOTE: the actual CSS for the grid layout lives in `styles.css` and is
   * NOT added by this component — it just sets a `data-layout` attribute
   * the stylesheet can target.
   */
  layout?: "compact" | "grid";
  /**
   * Optional one-line lead-in rendered above the action row. Common phrasing:
   *   "Plasmid created. Now run a tool against it:"
   *   "BLAST returned 12 hits. Import one as a feature:"
   */
  hintText?: string;
}

/** Return value of {@link renderModalFooter}. */
export interface ModalFooterRenderResult {
  /** The flex/grid container holding the action buttons + close button. */
  actionsEl: HTMLElement;
  /**
   * The Close button. Callers may rewire its click handler, add classes,
   * or hide it entirely if they need bespoke behavior beyond `closeBehavior`.
   */
  closeBtn: HTMLButtonElement;
}

/**
 * Render a standardized footer with optional hint text, an action row, and
 * a Close button. Idempotent in the sense that calling it twice produces
 * two footers — callers are responsible for choosing the right parent.
 *
 * Keyboard: if there is exactly one primary action and the modal exposes a
 * `scope`, Cmd/Ctrl+Enter triggers that action. Multi-primary callers must
 * wire their own shortcut.
 */
export function renderModalFooter(
  parent: HTMLElement,
  modal: Modal,
  opts: ModalFooterOptions,
): ModalFooterRenderResult {
  const actions = opts.actions ?? [];
  const layout: "compact" | "grid" =
    opts.layout ?? (actions.length > 3 ? "grid" : "compact");

  // Single container so the whole footer can be styled / themed centrally.
  // `data-layout` lets styles.css distinguish compact (flex row) from grid.
  const actionsEl = parent.createDiv({
    cls: "molbio-modal-footer-actions",
    attr: { "data-layout": layout },
  });

  // Lead-in copy is rendered before the action row so it reads as a prompt.
  if (opts.hintText) {
    actionsEl.createEl("p", {
      cls: "molbio-modal-footer-hint",
      text: opts.hintText,
    });
  }

  // Inner row that actually holds the buttons. Two layers so the hint can
  // sit above the row without breaking the grid template on the buttons.
  const buttonRow = actionsEl.createDiv({
    cls: "molbio-modal-footer-buttons",
    attr: { "data-layout": layout },
  });

  // Close/Cancel leads the right-aligned cluster: the dismiss sits just left
  // of the primary `mod-cta`, which is bottom-right (the macOS
  // order). A footer with no actions shows Close alone at the right. Returned
  // in the result so callers can override its behavior or label. The DOM
  // is in the order a person sees, so Tab follows it: secondary actions
  // (`data-footer-slot="secondary"`, at the left end), Close, then the primary
  // (`data-footer-slot="primary"`); the marks stay when a caller moves the
  // fill later, so a caller finds a button by its mark, never by position.
  const closeBtn = buttonRow.createEl("button", {
    text: opts.closeLabel ?? "Close",
    cls: "molbio-modal-footer-close",
    attr: { type: "button" },
  });
  closeBtn.addEventListener("click", () => {
    if (opts.closeBehavior) {
      opts.closeBehavior();
    } else {
      modal.close();
    }
  });

  const actionButtons = new Map<ModalFooterAction, HTMLButtonElement>();

  for (const action of actions) {
    // `mod-cta` is Obsidian's house convention for primary actions; reusing
    // it means built-in themes pick up the right accent automatically.
    const cls = ["molbio-modal-footer-action"];
    if (action.primary) cls.push("mod-cta");

    const btn = buttonRow.createEl("button", {
      text: action.label,
      cls: cls.join(" "),
      attr: { type: "button", "data-footer-slot": action.primary ? "primary" : "secondary" },
    });
    if (!action.primary && typeof closeBtn.before === "function") closeBtn.before(btn);
    actionButtons.set(action, btn);

    if (action.disabled) {
      const reason = action.disabledReason ?? action.description ?? "This action is unavailable.";
      const reasonEl = buttonRow.createDiv({
        cls: "molbio-disabled-reason molbio-modal-footer-disabled-reason",
        text: reason,
      });
      setButtonDisabledReason(btn, true, reason, reasonEl);
    } else if (action.description) {
      btn.setAttribute("aria-description", action.description);
      btn.setAttribute("data-full-text", action.description);
    }

    let inFlight = false;
    const runAction = async (): Promise<void> => {
      if (
        action.disabled
        || btn.disabled
        || btn.getAttribute("aria-disabled") === "true"
        || inFlight
      ) return;
      inFlight = true;
      const originalLabel = btn.textContent ?? action.label;
      const originalDisabled = btn.disabled;
      const originalAriaDisabled = btn.getAttribute("aria-disabled");
      // Keep native `disabled` free for caller validity gates that may run
      // during the await. `inFlight` is the single-flight lock; these ARIA /
      // data states communicate that activation is temporarily unavailable.
      btn.setAttribute("data-molbio-busy", "true");
      btn.setAttribute("data-molbio-footer-busy", "true");
      btn.setAttribute("aria-disabled", "true");
      btn.setAttribute("aria-busy", "true");
      const busyLabel = action.busyLabel ?? `${originalLabel}…`;
      btn.setText(busyLabel);
      try {
        await action.onClick();
      } catch (err) {
        notify.error(action.label, err);
      } finally {
        inFlight = false;
        // Never force-enable here. The action object or a form-validity
        // listener may have disabled the control while onClick awaited.
        if (action.canRestore?.() !== false) {
          btn.disabled = originalDisabled || btn.disabled || Boolean(action.disabled);
          btn.removeAttribute("data-molbio-busy");
          btn.removeAttribute("data-molbio-footer-busy");
          btn.removeAttribute("aria-busy");
          if (btn.disabled) {
            btn.setAttribute("aria-disabled", "true");
          } else if (originalAriaDisabled === null) {
            btn.removeAttribute("aria-disabled");
          } else {
            btn.setAttribute("aria-disabled", originalAriaDisabled);
          }
          if (btn.textContent === busyLabel) btn.setText(originalLabel);
        }
      }
    };

    btn.addEventListener("click", () => {
      void runAction();
    });
  }

  // Optional Cmd/Ctrl+Enter shortcut for the primary action. Only wires up
  // when there's exactly one primary, to avoid ambiguous "which primary"
  // behavior in multi-primary footers (caller must register their own). A
  // primary that starts disabled still counts: the keypress checks the button
  // state when it fires, so the shortcut works once the action is enabled.
  const primaries = actions.filter((a) => a.primary);
  // Modal.scope is the per-modal Obsidian keymap. We register defensively
  // because the typed surface for `scope.register` is stable but if a
  // future Obsidian release shifts the signature, we'd rather miss the
  // shortcut than crash the modal.
  const scope = (modal as unknown as {
    scope?: {
      register?: (
        modifiers: string[],
        key: string,
        handler: (ev: KeyboardEvent) => boolean | void,
      ) => unknown;
      unregister?: (handler: unknown) => void;
    };
  }).scope;
  // A footer drawn again on the same modal replaces the shortcut of the one it
  // replaced; otherwise the older handler, holding a removed button, answers first.
  const earlier = footerShortcuts.get(modal);
  if (earlier !== undefined) scope?.unregister?.(earlier);
  footerShortcuts.delete(modal);
  if (primaries.length === 1) {
    if (scope?.register) {
      const shortcut = scope.register(["Mod"], "Enter", () => {
        const primary = primaries[0];
        const primaryBtn = actionButtons.get(primary);
        // The button filled at the press runs: a caller may move the fill
        // to its own button in this row (Digest's Ligate). A stub element
        // without classList keeps the primary.
        const btn = primaryBtn?.classList?.contains("mod-cta") === false
          ? buttonRow.querySelector<HTMLButtonElement>("button.mod-cta:not(:disabled)")
          : primaryBtn;
        if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
        // Route the shortcut through the real button so pointer and keyboard
        // activation share one single-flight/busy implementation.
        btn.click();
        return false;
      });
      if (shortcut !== undefined) footerShortcuts.set(modal, shortcut);
    }
  }

  // A footer rendered into the scrolling modal body (`.modal-content`) is
  // unreachable on tall modals. `position: sticky` does NOT pin a *trailing*
  // element: its containing block is its own tiny wrapper, so the
  // Close/primary action scrolls below the fold. When the modal uses the shared
  // `.molbio-modal-frame` (a flex column: title / scrolling content / footer),
  // relocate the footer to a direct flex-0 child of the frame, OUTSIDE the
  // scroller, so it is permanently pinned to the modal bottom. Idempotent:
  // strip any prior relocated footer first so re-renders never stack footers.
  const frameEl = (modal as unknown as { modalEl?: HTMLElement }).modalEl ?? null;
  if (frameEl && frameEl.classList.contains("molbio-modal-frame")) {
    frameEl
      .querySelectorAll(":scope > .molbio-modal-footer-actions")
      .forEach((el) => el.remove());
    frameEl.appendChild(actionsEl);
  }

  return { actionsEl, closeBtn };
}

/**
 * Fire an Obsidian command by its short id (without the `molbio:` prefix).
 *
 * Encapsulates the Create-then-Dispatch pattern used by importer modals:
 * the user clicks "Open in PCR" in the post-import footer, we look up the
 * registered command, and either run it or fall back to a polite notice.
 *
 * @param app             Obsidian App instance (needed for the commands API).
 * @param commandShortId  e.g. "open-pcr" — the prefix `molbio:` is added.
 * @param fallbackLabel   Human-readable label for the notice when not found.
 * @returns true when the command was found and executed; false otherwise.
 */
export function dispatchCommand(
  app: App,
  commandShortId: string,
  fallbackLabel?: string,
): boolean {
  // `app.commands` isn't part of Obsidian's public type surface but the
  // shape has been stable since 0.x. We cast through `unknown` so callers
  // don't have to.
  const commands = (app as unknown as {
    commands?: { executeCommandById?: (id: string) => boolean };
  }).commands;
  const fullId = `molbio:${commandShortId}`;
  if (commands?.executeCommandById?.(fullId)) return true;
  console.warn(`[modal-footer-actions] command not found: ${commandShortId}`);
  notify.warn(`Couldn't open ${fallbackLabel ?? commandShortId}`);
  return false;
}
