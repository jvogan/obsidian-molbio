import type { SangerSourceRevision } from "../../plasmid/sanger-source-revision";
import type { SangerMsaLayoutWriteReceipt } from "./persist-manual-offsets";

/** A save can replace the whole Markdown block after its tracks rebuilt. */
export interface SangerMsaFocusReturn {
  prepare(receipt: SangerMsaLayoutWriteReceipt): void;
  commit(receipt: SangerMsaLayoutWriteReceipt): void;
  cancel(): void;
}

interface FocusReturnTicket {
  root: HTMLElement;
  owner: Element;
  sourcePath: string;
  readId: string;
  activeSelector: string;
  returnSelector: string;
  receipt?: SangerMsaLayoutWriteReceipt;
  committed: boolean;
  replacement?: HTMLElement;
  cancel(): void;
  restore(): void;
}

const pendingFocus = new WeakMap<Document, FocusReturnTicket>();
const SLIDER = ".molbio-smsa-drag-handle[role='slider']";
const READ_TRACK = ".molbio-smsa-read-track[data-read-id]";
const POSITION_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", "Enter", "Escape"]);
const normalizeBody = (body: string): string => body.replace(/\r\n?/g, "\n").trim();

function focusOwner(root: HTMLElement): Element | null {
  return root.closest(".markdown-embed")
    ?? root.closest(".markdown-preview-view, .markdown-source-view")
    ?? root.closest(".workspace-leaf-content");
}

function elementTarget(target: EventTarget | null): Element | null {
  return target && typeof (target as Element).closest === "function" ? target as Element : null;
}

function focusTarget(root: HTMLElement, readId: string, selector: string): HTMLElement | undefined {
  const row = Array.from(root.querySelectorAll<HTMLElement>(READ_TRACK))
    .find((candidate) => candidate.dataset.readId === readId);
  const control = row?.querySelector<HTMLElement>(selector);
  if (!control?.isConnected || control.tabIndex < 0 || control.matches(":disabled")
    || control.closest("[hidden], [inert], [aria-hidden='true']")) return undefined;
  const style = control.ownerDocument.defaultView?.getComputedStyle(control);
  if (style?.visibility === "hidden" || style?.visibility === "collapse" || style?.display === "none") return undefined;
  return Array.from(control.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0)
    ? control : undefined;
}

export interface SangerMsaFocusReturnTarget {
  /** Control that must own focus when the write is queued. */
  activeSelector: string;
  /** Same-read control that receives focus in the confirmed replacement. */
  returnSelector: string;
}

/** Arm only for the expected control that currently owns focus in this viewer. */
export function captureSangerMsaFocusReturn(
  root: HTMLElement,
  sourcePath: string | undefined,
  target: SangerMsaFocusReturnTarget = { activeSelector: SLIDER, returnSelector: SLIDER },
): SangerMsaFocusReturn | null {
  if (!sourcePath || !root.isConnected) return null;
  const owner = focusOwner(root);
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const activeControl = doc.activeElement?.closest(target.activeSelector);
  const readId = activeControl?.closest<HTMLElement>(READ_TRACK)?.dataset.readId;
  if (!owner || !win || !activeControl || !readId || !root.contains(activeControl)) return null;
  pendingFocus.get(doc)?.cancel();
  const cleanups: (() => void)[] = [];
  const ticket: FocusReturnTicket = {
    root, owner, sourcePath, readId, ...target, committed: false,
    cancel() {
      if (pendingFocus.get(doc) !== ticket) return;
      pendingFocus.delete(doc);
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
    restore() {
      if (pendingFocus.get(doc) !== ticket || !ticket.committed || !ticket.receipt) return;
      const replacement = ticket.replacement;
      if (!owner.isConnected) { ticket.cancel(); return; }
      if (!replacement?.isConnected || root.isConnected || focusOwner(replacement) !== owner) return;
      const active = doc.activeElement;
      if (active && active !== doc.body && active !== doc.documentElement) return;
      const next = focusTarget(replacement, readId, ticket.returnSelector);
      if (!next) return;
      ticket.cancel();
      next.focus({ preventScroll: true });
    },
  };
  pendingFocus.set(doc, ticket);

  const ownsControl = (eventTarget: EventTarget | null): boolean => {
    const element = elementTarget(eventTarget);
    const control = element?.closest(ticket.activeSelector) ?? element?.closest(ticket.returnSelector);
    return Boolean(control && root.contains(control)
      && control.closest<HTMLElement>(READ_TRACK)?.dataset.readId === readId);
  };
  const listen = (target: EventTarget, name: string, listener: EventListener) => {
    target.addEventListener(name, listener, true);
    cleanups.push(() => target.removeEventListener(name, listener, true));
  };
  listen(doc, "focusin", (event) => {
    // Removing a focused subtree can leave BODY active without user input.
    if (event.target !== doc.body && event.target !== doc.documentElement && !ownsControl(event.target)) ticket.cancel();
  });
  for (const name of ["pointerdown", "mousedown", "touchstart"]) {
    listen(doc, name, (event) => { if (!ownsControl(event.target)) ticket.cancel(); });
  }
  listen(doc, "keydown", (event) => {
    if (!ownsControl(event.target) || !POSITION_KEYS.has((event as KeyboardEvent).key)) ticket.cancel();
  });
  for (const name of ["beforeinput", "input", "wheel"]) listen(doc, name, () => ticket.cancel());
  listen(win, "blur", (event) => { if (event.target === win) ticket.cancel(); });
  const observer = new win.MutationObserver(() => ticket.restore());
  observer.observe(owner, { childList: true, subtree: true });
  cleanups.push(() => observer.disconnect());
  // Expiration only discards the ticket; it never initiates focus changes.
  const timer = win.setTimeout(() => ticket.cancel(), 15_000);
  cleanups.push(() => win.clearTimeout(timer));

  return {
    prepare(receipt) {
      if (pendingFocus.get(doc) !== ticket || receipt.sourcePath !== sourcePath) return;
      ticket.receipt = { ...receipt };
      ticket.committed = false;
      ticket.replacement = undefined;
    },
    commit(receipt) {
      if (pendingFocus.get(doc) !== ticket || ticket.receipt?.sourceRevision !== receipt.sourceRevision) return;
      ticket.committed = true;
      ticket.restore();
    },
    cancel: ticket.cancel,
  };
}

/** Called by the replacement mount with the exact saved source it loaded. */
export function restoreSangerMsaFocusReturn(
  root: HTMLElement,
  sourcePath: string | undefined,
  sourceRevision: SangerSourceRevision | undefined,
  blockBody: string | undefined,
  sectionInfo: { lineStart: number; lineEnd: number } | null | undefined,
): void {
  const ticket = pendingFocus.get(root.ownerDocument);
  const receipt = ticket?.receipt;
  if (!ticket || !receipt || sourcePath !== ticket.sourcePath
    || sourceRevision?.path !== sourcePath || sourceRevision.revision !== receipt.sourceRevision
    || blockBody === undefined || normalizeBody(blockBody) !== normalizeBody(receipt.blockBody)
    || !sectionInfo || sectionInfo.lineStart !== receipt.lineStart || sectionInfo.lineEnd !== receipt.lineEnd
    || focusOwner(root) !== ticket.owner || !focusTarget(root, ticket.readId, ticket.returnSelector)) return;
  ticket.replacement = root;
  ticket.restore();
}
