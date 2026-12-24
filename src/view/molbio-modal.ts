/**
 * molbio-modal.ts — MolBio modal base class with a11y wired by default.
 *
 * Obsidian's `Modal` does not set any of these by default:
 *   - role="dialog" on the .modal host
 *   - aria-modal="true"
 *   - aria-labelledby linking to the title
 *   - inert on the workspace background while open
 *   - a built-in polite live region for SR announcements
 *
 * Subclasses extend `MolBioModal` instead of Obsidian's `Modal`. The base
 * class handles all of the above in its constructor + onOpen/onClose
 * lifecycle, so subclasses only have to focus on their own content.
 *
 * Subclasses that override `onOpen` / `onClose` MUST call `super.onOpen()`
 * / `super.onClose()` to keep the workspace-inert and live-region wiring
 * intact. Most subclasses do this implicitly via the chained patches that
 * `captureAndRestoreFocus` installs in the base constructor.
 */
import { reportViewFailure } from "./view-action";
import { safeErrorMessage } from "../util/safe-error";
import { App, Modal, type TFile } from "obsidian";
import { captureAndRestoreFocus, setModalTitleHeading } from "./modal-utils";
import { clearObsidianTooltips } from "./tooltip-utils";
import { getMolBioPlugin } from "../plugin-id";
import { pinModalForResize, publishContentInsets } from "./modal-layout-stability";
import { releaseFuzzySourcePickersIn } from "./fuzzy-source-picker-release";
import {
  computeVizCanvasSize,
  type VizCanvasSizeOpts,
} from "./viz-canvas-size";
import {
  disableEmbeddedModalFocusTrap,
  forwardCommandPaletteHotkeys,
  type PageHotkeyHostLike,
  type ModalTabFocusScopeLike,
} from "./embedded-page-focus";

// Re-export so subclasses can `import { VizCanvasSizeOpts } from "./molbio-modal"`
// without having to know about the underlying util module.
export type { VizCanvasSizeOpts, VizCanvasSizeResult } from "./viz-canvas-size";
export { computeVizCanvasSize } from "./viz-canvas-size";

export type MolBioModalSizeTier = "sm" | "md" | "lg" | "canvas";

export interface MolBioModalOptions {
  title: string;
  description?: string;
  /**
   * Stable starting width for the job at hand. Small confirmation/input
   * dialogs should not inherit the same visual footprint as assembly review
   * or alignment canvases. Omit for legacy intrinsic sizing.
   */
  size?: MolBioModalSizeTier;
}

let nextId = 0;
function makeId(prefix: string): string {
  nextId += 1;
  return `${prefix}-${nextId}-${Math.random().toString(36).slice(2, 6)}`;
}

// Obsidian accepts both synchronous and asynchronous opens. A subclass may
// fail after acquiring the workspace, even after a later open has succeeded.
function guardDialogOpen(modal: Modal, release: () => void, shouldReport: () => boolean): void {
  const open = modal.onOpen.bind(modal);
  let latestOpen = 0;
  modal.onOpen = () => {
    const attempt = ++latestOpen;
    const failed = (error: unknown): never => {
      if (attempt === latestOpen) release();
      throw error;
    };
    try {
      const pending = open();
      // A dialog host can ignore the result. Observe failures here while
      // preserving the original rejection for callers that await the open.
      pending?.catch((error: unknown) => {
        if (attempt !== latestOpen) return;
        release();
        // A mounted page handles its own failure inline. A closing dialog has been dismissed.
        if (modal.modalEl?.isConnected && shouldReport()) reportViewFailure("Open dialog", error);
      });
      return pending;
    } catch (error) {
      return failed(error);
    }
  };
}

// Keep the hold on the workspace only while it has dialogs. A plugin reload
// can open a replacement before the previous instance finishes closing.
type DialogWorkspace = Element & {
  __molbioDialogHold?: { count: number; inert: string | null; ariaHidden: string | null };
};

function holdWorkspace(workspace: DialogWorkspace): () => void {
  let state = workspace.__molbioDialogHold;
  if (!state) {
    state = {
      count: 0,
      inert: workspace.getAttribute("inert"),
      ariaHidden: workspace.getAttribute("aria-hidden"),
    };
    workspace.__molbioDialogHold = state;
    if (state.inert === null) workspace.setAttribute("inert", "");
    workspace.setAttribute("aria-hidden", "true");
  }
  state.count++;
  return () => {
    if (workspace.__molbioDialogHold !== state || --state.count > 0) return;
    delete workspace.__molbioDialogHold;
    if (state.inert === null && workspace.getAttribute("inert") === "") workspace.removeAttribute("inert");
    if (workspace.getAttribute("aria-hidden") === "true") {
      if (state.ariaHidden === null) workspace.removeAttribute("aria-hidden");
      else workspace.setAttribute("aria-hidden", state.ariaHidden);
    }
  };
}

/**
 * MolBio modal base class with a11y wired by default.
 *
 * Every modal that extends this gets:
 * - role="dialog" + aria-modal="true" on .modal (the host)
 * - aria-labelledby pointing at the title heading
 * - Optional aria-describedby pointing at a descriptive content node
 * - Workspace background inert/aria-hidden while open (focus trap by spec)
 * - captureAndRestoreFocus opener restore
 * - announce(message) live region for SR users (parallel to new Notice())
 *
 * Subclasses still implement onOpen / onClose; the base class extends both
 * for setup/teardown, so subclasses can override and call super.
 */
export abstract class MolBioModal extends Modal {
  /**
   * Subclass opt-out flag for fixed-aspect modals (e.g. visualizations
   * that have a single intended size). When set to `true`, the modal frame still
   * pins chrome + suppresses default horizontal scrollbars but the resize handle
   * is hidden. Default `false` → every modal is user-resizable.
   *
   * Override via `static FIXED_SIZE = true;` on the subclass.
   */
  static FIXED_SIZE = false;

  forwardPagePaletteHotkeys = false;
  protected readonly opts: MolBioModalOptions;
  private titleId: string;
  private descId: string | null = null;
  private descEl: HTMLElement | null = null;
  private liveRegion: HTMLElement | null = null;
  private heldWorkspace: { element: Element; release?: () => void; observer?: MutationObserver } | null = null;
  private initialFocusApplied = false;
  private initialFocusTimer: number | null = null;
  private workflowFocusTimer: number | null = null;
  private cancelHostFocusTimer: (() => void) | null = null;
  private frameSyncRaf = 0;
  private frameObserverRaf: number | null = null;
  private frameSyncTimer: number | null = null;
  private frameResizePointerHandler: ((event: PointerEvent) => void) | null = null;
  private frameResizePin: ReturnType<typeof pinModalForResize> | null = null;
  private frameResizeMaxRestore: (() => void) | null = null;
  /**
   * Page-scale surfaces can reuse a modal's mature rendering/controller logic
   * inside a first-class ItemView. The owning view controls dismissal and the
   * workspace must remain interactive in that presentation.
   */
  private embeddedPageHost: HTMLElement | null = null;
  private embeddedPageMounted = false;
  private restoreEmbeddedPageFocusTrap: (() => void) | null = null;
  /**
   * Monotonic session fence shared by every modal-backed surface.
   *
   * Async modal actions commonly cross a vault read/write or a workspace
   * navigation await. A controller can be closed (or a page view can be
   * unmounted) while that promise is pending. Incrementing this generation
   * at the lifecycle boundaries gives subclasses one authoritative guard for
   * every continuation instead of each workflow inventing a boolean that can
   * go stale after a reopen.
   */
  private modalSessionGeneration = 0;
  private readonly dockedFooterOrigins = new WeakMap<HTMLElement, {
    parent: HTMLElement;
    nextSibling: ChildNode | null;
    width: string;
    marginInlineStart: string;
    marginInlineEnd: string;
  }>();
  private dockedFooterResizeObserver: ResizeObserver | null = null;

  constructor(app: App, opts: MolBioModalOptions) {
    super(app);
    // One backdrop for every plugin dialog, also the fuzzy pickers and the two
    // plain host dialogs, which add the same class (styles.css, "molbio-dialog-layer").
    this.containerEl?.classList?.add("molbio-dialog-layer");
    this.opts = opts;
    captureAndRestoreFocus(this);
    guardDialogOpen(this, () => {
      if (!this.heldWorkspace) return;
      this.releaseWorkspace();
      this.invalidateModalSession();
      this.releaseOpenArtifacts();
    }, () => !this.embeddedPageMounted && !this.isClosing);
    this.titleId = makeId("molbio-modal-title");
    setModalTitleHeading(this.titleEl, opts.title);
    if (this.titleEl) {
      this.titleEl.id = this.titleId;
    }
    if (opts.description) {
      this.descId = makeId("molbio-modal-desc");
    }
    // Wire a11y attrs on the dialog container. Guard `modalEl` so headless
    // test harnesses (which stub `Modal` without a `modalEl`) don't crash
    // on construction.
    const host = this.modalEl as HTMLElement | undefined;
    if (host && typeof host.setAttribute === "function") {
      host.setAttribute("role", "dialog");
      host.setAttribute("aria-modal", "true");
      host.setAttribute("aria-labelledby", this.titleId);
      if (this.descId) {
        host.setAttribute("aria-describedby", this.descId);
      }
      // Apply the framework modal frame class so every MolBio
      // modal inherits three structural rules:
      //   1. No horizontal scrollbar at default size
      //      → overflow-x: hidden on `.modal-content` + padding-right gutter
      //   2. Chrome (X + title) stays pinned
      //      → scroll viewport migrates from `.modal` to `.modal-content`,
      //        so chrome (sibling of `.modal-content`) doesn't drift
      //   3. User can manually resize the modal
      //      → CSS `resize: both` with min-width / min-height / max-width
      //        / max-height floors and ceilings; the .modal must have
      //        `overflow != visible` (we set overflow: hidden) for the
      //        native resize chrome to render
      // Opt-out: subclasses with fixed-aspect visualizations can set
      //   `static FIXED_SIZE = true;` to suppress the resize handle while
      //   still keeping rules 1 + 2.
      if (typeof host.classList?.add === "function") {
        host.classList.add("molbio-modal-frame");
        if (opts.size) {
          host.classList.add(`molbio-modal-frame--size-${opts.size}`);
          host.dataset.molbioSizeTier = opts.size;
        }
        const ctor = this.constructor as typeof MolBioModal & { FIXED_SIZE?: boolean };
        if (ctor.FIXED_SIZE) {
          host.classList.add("molbio-modal-frame--fixed");
        }
      }
    }
  }

  open(): void {
    super.open();
    this.reserveBodyGutter();
    const container = this.containerEl as HTMLElement | undefined;
    const doc = container?.ownerDocument;
    if (!container?.parentElement || !doc) return;
    // Host dialogs can carry a raised layer. New commands must open above it.
    let top = Number.parseInt(doc.defaultView?.getComputedStyle(container).zIndex ?? "", 10) || 0;
    for (const sibling of Array.from(doc.querySelectorAll<HTMLElement>(".modal-container"))) {
      if (sibling === container) continue;
      top = Math.max(top, Number.parseInt(doc.defaultView?.getComputedStyle(sibling).zIndex ?? "", 10) || 0);
    }
    container.style.zIndex = String(top);
    if (container.parentElement.lastElementChild !== container) {
      const active = doc.activeElement as HTMLElement | null;
      container.parentElement.appendChild(container);
      if (active && container.contains(active)) active.focus({ preventScroll: true });
    }
    if (!container.contains(doc.activeElement)) this.modalEl.focus({ preventScroll: true });
  }

  /**
   * Mount this controller as a persistent page without creating a modal
   * container. Subclass onOpen/onClose methods remain the single rendering
   * lifecycle for both the legacy dialog and the first-class workspace view.
   */
  async mountAsPage(host: HTMLElement): Promise<void> {
    if (this.embeddedPageMounted) return;
    this.embeddedPageMounted = true;
    this.embeddedPageHost = host;
    // Keep controller shortcuts available through the page view's keymap
    // scope, but remove Modal's dialog-only tab trap. Its original focus
    // container is the detached `.modal-container`, so leaving it configured
    // causes Obsidian to blur every persistent-page control after focusin.
    const restoreFocusTrap = disableEmbeddedModalFocusTrap(
      this.scope as unknown as ModalTabFocusScopeLike,
    );
    this.restoreEmbeddedPageFocusTrap = restoreFocusTrap;
    this.modalEl.addClass("molbio-embedded-page");
    this.modalEl.setAttribute("role", "region");
    this.modalEl.removeAttribute("aria-modal");
    host.appendChild(this.modalEl);
    await Promise.resolve(this.onOpen());
    // The page keeps this scope pushed while it is active, and a Modal's scope
    // has no parent, so Mod+P never reached the app. Take the command palette's
    // own hotkey here (and only that one) once the page has installed its own
    // keys, so they keep precedence, and release it on unmount.
    if (this.embeddedPageMounted && this.forwardPagePaletteHotkeys) {
      const restorePaletteHotkeys = forwardCommandPaletteHotkeys(
        this.scope,
        this.app as unknown as PageHotkeyHostLike,
      );
      this.restoreEmbeddedPageFocusTrap = () => {
        restorePaletteHotkeys();
        restoreFocusTrap();
      };
    }
  }

  /**
   * Tear down a controller mounted by mountAsPage(). ItemView close paths can
   * race workspace detach/reload, so repeated calls are intentionally safe.
   */
  async unmountFromPage(): Promise<void> {
    if (!this.embeddedPageMounted) return;
    try {
      // Obsidian declares a void hook, but a page controller can return asynchronous cleanup.
      await Promise.resolve(this.onClose());
    } finally {
      this.restoreEmbeddedPageFocusTrap?.();
      this.restoreEmbeddedPageFocusTrap = null;
      this.modalEl.remove();
      this.embeddedPageHost = null;
      this.embeddedPageMounted = false;
    }
  }

  /** True while the controller is hosted by a persistent ItemView. */
  protected get isEmbeddedPageSurface(): boolean {
    return this.embeddedPageMounted;
  }

  /**
   * Page surfaces open entity notes in a sibling tab so their filters,
   * selection, and scroll position survive the handoff.
   */
  protected get preferredNavigationLeafMode(): false | "tab" {
    return this.embeddedPageMounted ? "tab" : false;
  }

  private isClosing = false;
  /** Deferred exit-animation close. Tracked so a reused controller cannot be
   * closed by a timer that belongs to its previous open session. */
  private closeTimer: number | null = null;

  /** Capture the current modal/page session before starting async work. */
  protected captureModalSession(): number {
    return this.modalSessionGeneration;
  }

  /** True only while the captured session is still the active lifecycle. */
  protected isModalSessionCurrent(session: number): boolean {
    if (this.modalSessionGeneration !== session) return false;
    const host = this.modalEl as HTMLElement | undefined;
    // In headless tests `modalEl` can be a lightweight stub without
    // `isConnected`; treat that as connected. In a real modal/page, a forced
    // detach is also a terminal lifecycle even if Obsidian has not called
    // onClose yet.
    if (host && typeof host.isConnected === "boolean" && !host.isConnected) {
      return false;
    }
    return true;
  }

  /** Invalidate all continuations belonging to the current session. */
  protected invalidateModalSession(): void {
    this.modalSessionGeneration += 1;
  }

  /**
   * Add the `is-closing` class to the modal container before tear-down so
   * the `molbio-modal-exit` CSS keyframe (in styles.css) can play its
   * 150 ms fade-out before the DOM is actually removed. Without this,
   * modals snap-closed even though the enter animation faded them in.
   *
   * Guards: subclasses that override `close()` and call `super.close()`
   * still get the exit animation. The second-call gate prevents infinite
   * recursion when the deferred close fires.
   */
  close(): void {
    // Persistent pages are dismissed through their workspace tab. Calls from
    // legacy modal action handlers should leave the page mounted behind any
    // note or workflow they open.
    if (this.embeddedPageMounted) return;
    // Fence immediately on the close request, before the 150 ms exit
    // animation, so a pending vault read cannot repaint a closing modal.
    this.invalidateModalSession();
    if (this.isClosing) {
      // Second call — the deferred one. Actually tear down.
      if (this.closeTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(this.closeTimer);
        this.closeTimer = null;
      }
      this.isClosing = false;
      super.close();
      return;
    }
    const container = this.containerEl as HTMLElement | undefined;
    if (!container || typeof container.classList?.add !== "function") {
      super.close();
      return;
    }
    // Respect prefers-reduced-motion: skip the animated close entirely.
    if (typeof window !== "undefined"
        && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      super.close();
      return;
    }
    this.isClosing = true;
    container.classList.add("is-closing");
    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = null;
      this.close();
    }, 150);
  }

  /**
   * Close immediately for modal-to-modal handoffs. The default close() keeps
   * the old dialog alive briefly for its exit animation; handoff flows should
   * not overlap two active dialogs or race workspace inert teardown.
   */
  protected closeNow(): void {
    if (this.embeddedPageMounted) return;
    this.invalidateModalSession();
    if (this.closeTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.isClosing) {
      this.isClosing = false;
    }
    super.close();
  }

  /**
   * Hand off to Add sequence for a plasmid note that has a length but no bases,
   * the one step its workflow needs. The plugin opens the dialog; `onApplied`
   * runs once bases are saved, so a caller can reopen itself on them.
   */
  protected openAddSequence(file: TFile, onApplied?: () => void): void {
    const plugins = (this.app as unknown as {
      plugins?: { plugins?: Record<string, { openAddSequence?: (file: TFile, onApplied?: () => void) => void }> };
    }).plugins?.plugins;
    const plugin = getMolBioPlugin(plugins);
    if (!plugin?.openAddSequence) {
      this.announce("Could not open Add sequence. Check that MolBio is enabled.");
      return;
    }
    this.closeNow();
    plugin.openAddSequence(file, onApplied);
  }

  /**
   * While its scrollbar shows, Chromium clips a `scrollbar-gutter: stable
   * both-edges` body one gutter short on the right, so full-width cards
   * lose their right border. Measure the gutter the body reserves and let
   * styles.css keep the left one as a transparent border beside a
   * right-only gutter: the same content box, clipped at the scrollbar.
   */
  private reserveBodyGutter(): void {
    const frame = this.modalEl as HTMLElement | undefined;
    const body = this.contentEl as HTMLElement | undefined;
    if (!frame?.classList?.contains("molbio-modal-frame") || frame.classList.contains("molbio-modal-frame--gutter")) return;
    if (!body || body.parentElement !== frame) return;
    // clientLeft counts the left gutter too, so take the borders from the style.
    const style = body.ownerDocument?.defaultView?.getComputedStyle(body);
    const borders = style ? (Number.parseFloat(style.borderLeftWidth) || 0) + (Number.parseFloat(style.borderRightWidth) || 0) : 0;
    const gutter = (body.offsetWidth - body.clientWidth - borders) / 2;
    if (!(gutter > 0)) return;
    frame.style.setProperty("--molbio-modal-gutter", `${gutter}px`);
    frame.classList.add("molbio-modal-frame--gutter");
  }

  /**
   * Move a legacy Setting-based action row out of `.modal-content` and into
   * the frame's flex footer band. A trailing `position: sticky` row still
   * overlays the final input when the body is scrolled to its end; docking it
   * as a direct frame child reserves real space and keeps both field and CTA
   * fully visible while resizing.
   */
  protected dockFooterToFrame(footerEl: HTMLElement): void {
    const frame = this.modalEl as HTMLElement | undefined;
    if (!frame?.classList?.contains("molbio-modal-frame")) return;
    if (!this.dockedFooterOrigins.has(footerEl)) {
      const parent = footerEl.parentElement;
      if (parent) {
        this.dockedFooterOrigins.set(footerEl, {
          parent,
          nextSibling: footerEl.nextSibling,
          width: footerEl.style.width,
          marginInlineStart: footerEl.style.marginInlineStart,
          marginInlineEnd: footerEl.style.marginInlineEnd,
        });
      }
    }
    frame
      .querySelectorAll<HTMLElement>(":scope > .molbio-modal-docked-footer")
      .forEach((existing) => {
        if (existing === footerEl) return;
        existing.classList.remove("molbio-modal-docked-footer", "molbio-modal-docked-footer-inset");
        const origin = this.dockedFooterOrigins.get(existing);
        if (origin) {
          existing.style.width = origin.width;
          existing.style.marginInlineStart = origin.marginInlineStart;
          existing.style.marginInlineEnd = origin.marginInlineEnd;
        }
        if (!origin?.parent.isConnected) {
          existing.remove();
          return;
        }
        const anchor = origin.nextSibling;
        if (anchor?.parentNode === origin.parent) {
          origin.parent.insertBefore(existing, anchor);
        } else {
          origin.parent.appendChild(existing);
        }
      });
    footerEl.classList.add("molbio-modal-docked-footer", "molbio-modal-docked-footer-inset");
    frame.appendChild(footerEl);
    // Inset to the content column. The shared footer bar (styles.css,
    // "one footer bar") sets these two variables on the footer itself, so the
    // same margins span the frame's full width there.
    publishContentInsets(this);
    this.dockedFooterResizeObserver?.disconnect();
    if (typeof ResizeObserver !== "undefined") {
      this.dockedFooterResizeObserver = new ResizeObserver(() => publishContentInsets(this));
      this.dockedFooterResizeObserver.observe(this.contentEl);
      this.dockedFooterResizeObserver.observe(footerEl);
    }
  }

  /**
   * Drop what a previous `onOpen()` attached to the dialog host: the frame
   * resize observer and pointer listener, the screen-reader description and
   * live region, and pending frame-sync work. `onClose()` shares it, so a
   * subclass that re-runs its setup (a restored draft, a reset) never
   * stacks a second observer, listener or duplicate `#molbio-modal-desc`.
   */
  private releaseOpenArtifacts(): void {
    if (this.frameSyncRaf !== 0 && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.frameSyncRaf);
      this.frameSyncRaf = 0;
    }
    if (this.frameObserverRaf !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.frameObserverRaf);
      this.frameObserverRaf = null;
    }
    if (this.frameSyncTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.frameSyncTimer);
      this.frameSyncTimer = null;
    }
    this.cancelHostFocusTimer?.();
    this.cancelHostFocusTimer = null;
    const host = this.modalEl as (HTMLElement & { __molbioFrameRO?: ResizeObserver }) | undefined;
    if (host && this.frameResizePointerHandler) {
      host.removeEventListener("pointerdown", this.frameResizePointerHandler);
      this.frameResizePointerHandler = null;
    }
    if (host?.__molbioFrameRO) {
      try { host.__molbioFrameRO.disconnect(); } catch (error) {
        console.warn("[molbio] Could not disconnect the dialog resize observer", safeErrorMessage(error));
      }
      host.__molbioFrameRO = undefined;
    }
    // Remove both nodes from modalEl so a reopen of the same instance never
    // stacks them. Hosts detach the modal before onClose runs, so a node can
    // already be disconnected from the document and still be inside modalEl.
    this.descEl?.remove?.();
    this.descEl = null;
    this.liveRegion?.remove?.();
    this.liveRegion = null;
  }

  private releaseWorkspace(): void {
    this.heldWorkspace?.observer?.disconnect();
    this.heldWorkspace?.release?.();
    this.heldWorkspace = null;
  }

  private watchWorkspace(host: HTMLElement, workspace: Element): void {
    const Observer = host.ownerDocument.defaultView?.MutationObserver;
    if (!Observer) {
      this.heldWorkspace = { element: workspace, release: holdWorkspace(workspace) };
      return;
    }
    // Only observe direct child removals along the dialog's path to the body.
    // Reordering a container in one turn and hiding it both keep the hold.
    const path = new Set<Node>();
    const observer = new Observer((changes) => {
      if (!path.size && host.isConnected) watch();
      else if (changes.some(change => Array.from(change.removedNodes).some(node => path.has(node) || node === this.containerEl))) watch();
    });
    this.heldWorkspace = { element: workspace, observer };
    const watch = () => {
      if (this.heldWorkspace?.observer !== observer) return;
      if (!host.isConnected) {
        this.releaseWorkspace();
        this.invalidateModalSession();
        this.releaseOpenArtifacts();
        return;
      }
      if (host.ownerDocument !== workspace.ownerDocument) {
        this.releaseWorkspace();
        const next = host.ownerDocument.querySelector(".workspace");
        if (next) this.watchWorkspace(host, next);
        return;
      }
      this.heldWorkspace.release ??= holdWorkspace(workspace);
      observer.disconnect();
      path.clear();
      let node: Node = host;
      while (node.parentNode && node !== host.ownerDocument.body) {
        path.add(node);
        node = node.parentNode;
        observer.observe(node, { childList: true });
      }
    };
    // The host can await onOpen before appending its container. Do not
    // block a workspace or invalidate the session before that insertion.
    if (host.isConnected) watch();
    else {
      observer.observe(host.ownerDocument.body, { childList: true });
      // A synchronous adoption into another window skips the old body's mutations.
      queueMicrotask(() => { if (!path.size && host.isConnected) watch(); });
    }
  }

  onOpen(): void {
    // Idempotent: a repeat call replaces, never duplicates, the host wiring.
    this.releaseOpenArtifacts();
    // A plain name: the dialog already announces its title, which some
    // dialogs change after they open. Obsidian 1.15 renamed the button.
    this.modalEl?.querySelector?.(".modal-close-button, .modal-header-button")?.setAttribute("aria-label", "Close");
    // Modal controller instances can be reopened. Never let a deferred close
    // from the previous session dismiss the newly opened dialog.
    if (this.closeTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    this.isClosing = false;
    // Modal instances are reusable. The exit class uses `animation-fill-mode:
    // forwards`, so leaving it on the retained container can reopen the modal
    // at the exit animation's transparent final frame.
    this.containerEl?.classList?.remove("is-closing");
    this.modalSessionGeneration += 1;
    const session = this.captureModalSession();
    // Obsidian mounts its tooltip singleton under <body>, so the bubble can
    // outlive the background control that opened this modal. Clear only that
    // stale instance at the transition; fresh tooltips inside the modal must
    // remain available for icon-only controls.
    clearObsidianTooltips();
    const host = this.modalEl as HTMLElement | undefined;
    const workspace = !this.embeddedPageMounted && host?.ownerDocument?.querySelector(".workspace");
    if (workspace !== this.heldWorkspace?.element) {
      this.releaseWorkspace();
      if (host && workspace) this.watchWorkspace(host, workspace);
    }
    // Build a polite live region for announce() — attached to the dialog
    // host (`modalEl`) rather than `contentEl` so subclasses that call
    // `contentEl.empty()` in their own `onOpen` don't wipe the region.
    // This mirrors what conflict-dashboard already does well (re-attaches
    // its live region across renders), without forcing every subclass to
    // bookkeep that.
    if (host && typeof (host as { createDiv?: unknown }).createDiv === "function") {
      if (!host.hasAttribute("tabindex")) {
        host.setAttribute("tabindex", "-1");
      }
      if (this.descId && this.opts.description) {
        this.descEl = host.createDiv({
          cls: "molbio-modal-desc molbio-sr-only",
          text: this.opts.description,
          attr: { id: this.descId },
        });
      }
      this.liveRegion = host.createDiv({
        cls: "molbio-modal-live molbio-sr-only",
        attr: { role: "status", "aria-live": "polite" },
      });
    }
    const focusDocument = host?.ownerDocument;
    const focusWindow = focusDocument?.defaultView;
    if (host && focusDocument && focusWindow) {
      const background = focusDocument.querySelector(".workspace");
      const focusIsUnclaimed = (): boolean => {
        const active = focusDocument.activeElement;
        return active === null
          || active === focusDocument.body
          || active === focusDocument.documentElement
          || (background?.contains(active) === true && !host.contains(active));
      };
      if (focusIsUnclaimed()) {
        const timer = focusWindow.setTimeout(() => {
          if (!this.isModalSessionCurrent(session)) return;
          this.cancelHostFocusTimer = null;
          if (focusIsUnclaimed()) host.focus({ preventScroll: true });
        }, 0);
        this.cancelHostFocusTimer = () => focusWindow.clearTimeout(timer);
      }
    }
    // Add the description container reference for subclasses if needed.
    if (this.descId && this.contentEl?.dataset) {
      this.contentEl.dataset.molbioDescId = this.descId;
    }
    // frame-width sync.
    //
    // The `.molbio-modal-frame` CSS makes the frame ALLOW growth via
    // `width: max-content` / `min-width: var(--dialog-width)` / a sane
    // max-width ceiling. But Chromium's `max-content` resolves to the
    // frame's flex MIN-content cross-size when children with explicit
    // widths (e.g. `.molbio-sankey-modal { width: 1200px }`) are inside
    // a `align-items: stretch` flex column. The frame ends up at the
    // dialog default (~560px) even when the child wants 1200px, which
    // would produce a horizontal scrollbar.
    //
    // The workaround is purely additive: after the subclass has populated
    // `contentEl` (post super.onOpen + an animation frame so layout settles),
    // measure the content's natural width and, if it exceeds the frame's
    // current width, set an inline `width` on the frame so it grows to
    // fit. Clamped to 95vw so the frame never escapes the viewport. The
    // inline width is removed when the user drags the resize handle
    // (browser writes its own inline width, our handler clears ours).
    //
    // Centralizing this in the base class handles every subclass uniformly
    // and keeps frame widths synced across async subclass renders via
    // ResizeObserver.
    if (!this.embeddedPageMounted && host && this.contentEl && typeof window !== "undefined") {
      const syncFrameWidth = (): void => {
        if (!this.isModalSessionCurrent(session) || !host || !this.contentEl || !host.isConnected) return;
        // Skip if the user has manually resized (any inline width attr that
        // we didn't author). We mark our own inline widths with the
        // data-frame-sync attr so a subsequent sync replaces it; an inline
        // width WITHOUT that attr means the user dragged the resize handle
        // and we should respect their choice.
        if (host.style.width && host.dataset.molbioFrameSync !== "1") return;
        // Measure the natural content width. We use `offsetWidth` (rendered
        // box including content padding+border) instead of `scrollWidth`
        // because subclasses like `.molbio-sankey-modal { width: 1200px }`
        // set an explicit `.modal-content` width — its `scrollWidth` reports
        // the inner children's extent (which can be smaller than the
        // explicit width). `offsetWidth` is the layout-truth value the
        // frame must accommodate.
        // We also union with `scrollWidth` for content that genuinely
        // overflows its own width (rare but possible) so the frame still
        // grows.
        const contentWidth = Math.max(
          this.contentEl.offsetWidth,
          this.contentEl.scrollWidth,
        );
        if (contentWidth <= 0) return;
        const cs = window.getComputedStyle(host);
        const padL = parseFloat(cs.paddingLeft) || 0;
        const padR = parseFloat(cs.paddingRight) || 0;
        const borderL = parseFloat(cs.borderLeftWidth) || 0;
        const borderR = parseFloat(cs.borderRightWidth) || 0;
        // Modal uses `box-sizing: border-box` in Obsidian's app.css, so
        // the inline width we set INCLUDES border + padding. Required
        // outer width = content's outer width + frame padding + frame border.
        const required = contentWidth + padL + padR + borderL + borderR;
        const syncMaxW = Number.parseFloat(host.dataset?.molbioSyncMaxW ?? "");
        const viewportCeiling = Math.min(
          window.innerWidth * 0.95,
          Number.isFinite(syncMaxW) && syncMaxW > 0 ? syncMaxW : 1600,
        );
        const target = Math.min(required, viewportCeiling);
        // Only grow, never shrink — the frame's CSS min-width already
        // floors at Obsidian's dialog default. Compare outer with outer:
        // clientWidth leaves out the border, so a max-width-constrained frame
        // would measure 2px too narrow. And never write a width
        // that is below the one the frame already carries: a window that is
        // narrower than the content would otherwise replace the opening width
        // with its own ceiling and keep it after the window grew again.
        if (target > host.offsetWidth + 1 && !(Number.parseFloat(host.style.width) >= target)) {
          host.style.width = `${Math.round(target)}px`;
          host.dataset.molbioFrameSync = "1";
        }
      };
      // Stash the sync function on the host so we can call it both from
      // microtask (synchronous-ish, fires after subclass onOpen returns)
      // and from RAF (which fires after Obsidian appends the modal to body).
      (host as HTMLElement & { __molbioSyncFrame?: () => void }).__molbioSyncFrame = syncFrameWidth;
      // Initial sync — RAF so the subclass's contentEl population has
      // committed to the DOM and layout has measured.
      this.frameSyncRaf = window.requestAnimationFrame(() => {
        this.frameSyncRaf = 0;
        syncFrameWidth();
      });
      // Belt-and-braces: also schedule via microtask + setTimeout(0) so
      // hidden-window environments (screen-off, background windows, etc.) still
      // get a measurement pass even when Chromium throttles RAF.
      queueMicrotask(syncFrameWidth);
      this.frameSyncTimer = window.setTimeout(() => {
        this.frameSyncTimer = null;
        syncFrameWidth();
      }, 0);
      // Pin before Chromium's native resize changes width: a centred flex
      // child otherwise moves left/top by half the size change. This does
      // not depend on ResizeObserver being available.
      this.frameResizePointerHandler = (ev: PointerEvent) => {
        // Any non-interactive surface inside the bottom-right grip corner
        // (frame, footer bar, footer wrapper, or footerless modal content)
        // initiates native resize and should pin before geometry changes.
        const target = ev.target as Element | null;
        const onInteractiveControl =
          typeof target?.closest === "function"
          && target.closest("button, a, input, select, textarea, summary, [role='button']") !== null;
        if (ev.button !== 0 || onInteractiveControl
          || host.classList.contains("molbio-modal-frame--fixed")
          || host.classList.contains("molbio-embedded-page")) return;
        const rect = host.getBoundingClientRect();
        const inGripZone = ev.clientX >= rect.right - 16 && ev.clientX <= rect.right
          && ev.clientY >= rect.bottom - 16 && ev.clientY <= rect.bottom;
        if (!inGripZone) return;
        if (!this.frameResizePin) {
          const prevMaxW = host.style.getPropertyValue("max-width");
          const prevMaxWPrio = host.style.getPropertyPriority("max-width");
          const prevMaxH = host.style.getPropertyValue("max-height");
          const prevMaxHPrio = host.style.getPropertyPriority("max-height");
          this.frameResizePin = pinModalForResize(host);
          this.frameResizeMaxRestore = () => {
            host.classList.remove("molbio-modal-frame--resize-uncapped");
            if (prevMaxW) host.style.setProperty("max-width", prevMaxW, prevMaxWPrio);
            else host.style.removeProperty("max-width");
            if (prevMaxH) host.style.setProperty("max-height", prevMaxH, prevMaxHPrio);
            else host.style.removeProperty("max-height");
          };
        }
        // Lift preset max-width/max-height caps once the user drags the corner
        // grip so every resizable modal can grow up to the viewport bounds.
        host.classList.add("molbio-modal-frame--resize-uncapped");
        this.frameResizePin.beginDrag();
        host.dataset.molbioFrameSync = "0";
      };
      host.addEventListener("pointerdown", this.frameResizePointerHandler, { passive: true });
      // Re-sync on content size changes (lazy-loaded charts, async data,
      // etc.) but bail if the user has manually resized.
      if (typeof ResizeObserver !== "undefined") {
        const scheduleFrameSync = (): void => {
          if (!this.isModalSessionCurrent(session) || !host || !this.contentEl || !host.isConnected) return;
          if (this.frameObserverRaf !== null) return;
          if (typeof window.requestAnimationFrame !== "function") {
            syncFrameWidth();
            return;
          }
          let completed = false;
          const id = window.requestAnimationFrame(() => {
            completed = true;
            this.frameObserverRaf = null;
            syncFrameWidth();
          });
          if (!completed) this.frameObserverRaf = id;
        };
        const ro = new ResizeObserver(scheduleFrameSync);
        ro.observe(this.contentEl);
        // Stash the observer on the host so onClose can disconnect it.
        (host as HTMLElement & { __molbioFrameRO?: ResizeObserver }).__molbioFrameRO = ro;
      }
    }
  }

  onClose(): void {
    // Invalidate before tearing down focus/inert state. Subclass continuations
    // must stop touching UI as soon as the parent lifecycle ends.
    this.invalidateModalSession();
    this.releaseWorkspace();
    if (this.closeTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    this.isClosing = false;
    this.cancelHostFocusTimer?.();
    this.cancelHostFocusTimer = null;
    if (this.initialFocusTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.initialFocusTimer);
      this.initialFocusTimer = null;
    }
    this.initialFocusApplied = false;
    if (this.workflowFocusTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.workflowFocusTimer);
      this.workflowFocusTimer = null;
    }
    // disconnect the frame-width ResizeObserver and pointer listener.
    this.releaseOpenArtifacts();
    this.frameResizePin?.release();
    this.frameResizePin = null;
    this.frameResizeMaxRestore?.();
    this.frameResizeMaxRestore = null;
    const closedHost = this.modalEl as HTMLElement | undefined;
    if (closedHost?.dataset) {
      delete closedHost.dataset.molbioSyncMaxW;
    }
    this.dockedFooterResizeObserver?.disconnect();
    this.dockedFooterResizeObserver = null;
    // A source picker in this dialog may be watching its name's width; a closed dialog reports no sizes.
    if (typeof closedHost?.querySelectorAll === "function") releaseFuzzySourcePickersIn(closedHost);
  }

  /**
   * Size the modal for a viz/canvas surface.
   *
   * Applies an initial width/height to the `.modal` host (`modalEl`) sized to
   * a fraction of the viewport, capped at a hard ceiling. The matching
   * `maxWidth` / `maxHeight` stop the modal from growing past the ceiling
   * even when the base-class frame-width sync reacts to wide
   * intrinsic children.
   *
   * Subclasses should call this in `onOpen()` AFTER `super.onOpen()` so the
   * a11y wiring and the frame-width sync are installed before we set sizes.
   *
   * The user's native resize-handle drag still wins — Chromium writes its
   * own inline width/height on top of ours, and the frame-sync's pointerdown
   * handler flips `dataset.molbioFrameSync` to "0" so subsequent grow-syncs
   * stay out of the way.
   *
   * Defaults (1100 × 720) suit the large visualization modals
   * (Sankey / PPI / construct-DAG). Subclasses that hold less content can
   * pass a smaller cap (e.g. `{ maxW: 800, maxH: 600 }` for codon-cluster);
   * form-heavy modals can grow taller (e.g. `{ maxH: 800 }` for primer-design).
   */
  protected setVizCanvasSize(opts: VizCanvasSizeOpts = {}): void {
    if (typeof window === "undefined") return;
    const host = this.modalEl as HTMLElement | undefined;
    if (!host || !host.style) return;
    const dims = computeVizCanvasSize(opts, {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    });
    host.style.width = `${Math.round(dims.width)}px`;
    host.style.height = `${Math.round(dims.height)}px`;
    // Keep the hard content cap, but make the ceiling itself viewport-aware.
    // A plain pixel max survives an Electron window resize unchanged: a modal
    // opened at 1440×1000 with `max-height: 560px` could therefore sit partly
    // off-screen after the window was shortened to 520px. CSS min()/vw/vh are
    // re-evaluated by Chromium on every resize, so the frame, pinned title,
    // close button, and native resize grip remain reachable without a JS
    // resize listener fighting a user's manual modal size.
    host.style.maxWidth = `min(${dims.maxWidth}px, calc(100vw - 28px))`;
    host.style.maxHeight = `min(${dims.maxHeight}px, calc(100vh - 16px))`;
    // The same cap as a custom property: a stylesheet that opens dialogs below the
    // window's top edge lowers the viewport part of this ceiling by that margin.
    host.style.setProperty("--molbio-viz-max-h", `${Math.round(dims.maxHeight)}px`);
    // Mark the inline width as framework-managed and record the preset ceiling
    // so automatic width sync respects it without blocking user drag-resize.
    if (host.dataset) {
      host.dataset.molbioFrameSync = "1";
      host.dataset.molbioSyncMaxW = String(Math.round(dims.maxWidth));
    }
  }

  /**
   * Move focus to the first meaningful form control once per modal-open.
   *
   * Async form modals often paint a loading shell first and add their real
   * controls later. Calling this after that control is created gives keyboard
   * users a useful starting point without stealing focus if they already
   * clicked or tabbed elsewhere while the async work was running. Re-renders
   * in the same open session are ignored; `onClose()` resets the guard.
   */
  protected focusInitialControl(
    control: HTMLElement | null | undefined,
    options: { selectText?: boolean } = {},
  ): void {
    const document = control?.ownerDocument;
    if (!control || this.initialFocusApplied || !document || typeof window === "undefined") return;

    this.initialFocusApplied = true;
    this.initialFocusTimer = window.setTimeout(() => {
      this.initialFocusTimer = null;
      const host = this.modalEl as HTMLElement | undefined;
      const usable = (el: HTMLElement | null): el is HTMLElement =>
        el !== null
        && el.isConnected
        && !el.matches(":disabled")
        && !el.closest(".is-hidden, [hidden], [aria-hidden='true']")
        // A stylesheet can fold the control away (display: none).
        && (typeof el.checkVisibility !== "function" || el.checkVisibility());
      const target = usable(control) ? control : this.initialFocusFallback();
      if (!host || !host.isConnected || !usable(target)) {
        this.initialFocusApplied = false;
        return;
      }

      const active = document.activeElement;
      const focusIsPassive =
        active === null
        || active === document.body
        || active === document.documentElement
        || active === host
        || (host.contains(active) && active.matches(".molbio-wizard-step"));
      const focusIsLoadingPlaceholder =
        active !== null
        && host.contains(active)
        && (
          active.matches(":disabled")
          || active.closest(".molbio-modal-loading-panel, .molbio-digest-skeleton") !== null
        );

      // A real control already owns focus, which means the user acted before
      // this deferred callback. Respect that choice and never move it during
      // a subsequent render.
      if (!focusIsPassive && !focusIsLoadingPlaceholder) return;

      // Nobody chose this control: the mark says so until focus moves on.
      target.classList.add("molbio-opening-focus");
      target.addEventListener("blur", () => target.classList.remove("molbio-opening-focus"), { once: true });
      target.focus({ preventScroll: true });
      if (options.selectText && target === control) {
        const selectable = control as HTMLElement & { select?: () => void };
        try { selectable.select?.(); } catch { /* non-text inputs cannot select */ }
      }
    }, 0);
  }

  /**
   * The control `focusInitialControl` falls back to when its own control is
   * not shown as the modal opens. None by default.
   */
  protected initialFocusFallback(): HTMLElement | null {
    return null;
  }

  /**
   * Transfer focus after an intentional wizard/workflow step transition.
   *
   * Unlike `focusInitialControl`, this may run more than once in one modal
   * session (Next, Back, and an explicit draft Restore all create a new user
   * context). The deferred callback only moves focus when the old trigger,
   * BODY, or another stale/hidden element still owns it. If the user reaches a
   * real control in the new step before the callback runs, that choice wins —
   * ordinary async rerenders therefore cannot steal focus.
   */
  protected focusWorkflowTransition(
    container: HTMLElement | null | undefined,
    preferredSelectors: readonly string[] = [
      "input:not([type='hidden']):not(:disabled)",
      "select:not(:disabled)",
      "textarea:not(:disabled)",
      "button:not(:disabled)",
      "h2, h3, h4",
    ],
  ): void {
    const document = container?.ownerDocument;
    if (!container || !document || typeof window === "undefined") return;

    // The previous step's hovered control may have moved or been removed.
    // Obsidian keeps its tooltip outside the modal, so clear it at the source.
    clearObsidianTooltips();

    const activeAtRequest = document.activeElement;
    if (this.workflowFocusTimer !== null) {
      window.clearTimeout(this.workflowFocusTimer);
    }
    this.workflowFocusTimer = window.setTimeout(() => {
      this.workflowFocusTimer = null;
      const host = this.modalEl as HTMLElement | undefined;
      if (
        !host
        || !host.isConnected
        || !container.isConnected
        || container.closest(".is-hidden, [hidden], [aria-hidden='true']")
      ) return;

      const active = document.activeElement;
      const activeIsUnclaimed =
        active === null
        || active === document.body
        || active === document.documentElement;
      const activeIsStale =
        active !== null
        && (
          active === activeAtRequest
          || !active.isConnected
          || !host.contains(active)
          || active.closest(".is-hidden, [hidden], [aria-hidden='true']") !== null
        );

      // A newly focused, visible control inside the dialog means the user
      // already chose where to continue. Respect it instead of rerendering
      // focus back to our preferred target.
      if (!activeIsUnclaimed && !activeIsStale) return;

      const target = preferredSelectors
        .map((selector) => container.querySelector<HTMLElement>(selector))
        .find((candidate): candidate is HTMLElement => Boolean(candidate));
      if (
        !target
        || target.matches(":disabled")
        || target.closest(".is-hidden, [hidden], [aria-hidden='true']")
      ) return;

      if (/^H[1-6]$/.test(target.tagName) && !target.hasAttribute("tabindex")) {
        target.setAttribute("tabindex", "-1");
      }
      clearObsidianTooltips();
      target.focus({ preventScroll: true });
    }, 0);
  }

  /**
   * Announce a transient message to assistive tech via the modal's
   * polite live region. Use in parallel with new Notice() so SR users
   * hear what sighted users see.
   */
  protected announce(msg: string): void {
    if (this.liveRegion) {
      this.liveRegion.textContent = msg;
    }
  }
}
