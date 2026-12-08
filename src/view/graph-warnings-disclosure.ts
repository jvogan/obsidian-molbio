/**
 * graph-warnings-disclosure.ts
 *
 * Collapsed `<details>` that lists graph or loader warnings on request. The
 * summary reads "N warnings". The list scrolls inside a bounded box (styles
 * cap it near 12rem) and renders at most `maxItems` rows plus an "N more"
 * row, so a vault with hundreds of missing links cannot push a graph below
 * the fold. A visually hidden live region announces the count only, never
 * the list itself.
 *
 * The helper uses plain DOM calls (no Obsidian element helpers) so the
 * graph modal, the Visualize Hub, and node tests can all mount it.
 */

/** Maximum warning rows rendered before the "N more" row. */
export const GRAPH_WARNINGS_MAX_ITEMS = 200;

export interface GraphWarningsDisclosureOptions {
  /** Extra class names on the wrapper, for placement-specific styles. */
  cls?: string;
  /** Row cap; defaults to GRAPH_WARNINGS_MAX_ITEMS. */
  maxItems?: number;
  /** Live-region text for a non-zero count. Defaults to "N warnings". */
  announce?: (count: number) => string;
  /** Summary text for a non-zero count, e.g. "N missing links". Defaults to "N warnings". */
  summary?: (count: number) => string;
}

export interface GraphWarningsDisclosure {
  /** Wrapper holding the `<details>` and the live region. Hidden at zero. */
  readonly el: HTMLDivElement;
  readonly details: HTMLDetailsElement;
  /** Replace the warning list. Identical lists skip the DOM rebuild. */
  update(warnings: readonly string[]): void;
  isOpen(): boolean;
  setOpen(open: boolean): void;
  destroy(): void;
}

/** "1 warning", "108 warnings", "1,204 warnings". */
export function warningCountLabel(count: number): string {
  return `${count.toLocaleString()} warning${count === 1 ? "" : "s"}`;
}

export function createGraphWarningsDisclosure(
  parent: HTMLElement,
  options: GraphWarningsDisclosureOptions = {},
): GraphWarningsDisclosure {
  const doc = parent.ownerDocument;
  const maxItems = Math.max(1, Math.floor(options.maxItems ?? GRAPH_WARNINGS_MAX_ITEMS));
  const announceText = options.announce ?? warningCountLabel;
  const summaryLabel = options.summary ?? warningCountLabel;

  const wrap = doc.createElement("div");
  wrap.className = ["molbio-graph-warnings", options.cls ?? ""].join(" ").trim();
  wrap.hidden = true;

  const details = doc.createElement("details");
  details.className = "molbio-graph-warnings-details";
  const summary = doc.createElement("summary");
  summary.className = "molbio-graph-warnings-summary";
  const chevron = doc.createElement("span");
  chevron.className = "molbio-graph-warnings-chevron";
  chevron.setAttribute("aria-hidden", "true");
  const summaryText = doc.createElement("span");
  summaryText.className = "molbio-graph-warnings-summary-text";
  summary.append(chevron, summaryText);

  // A scrollable region must be keyboard reachable, so the list takes focus
  // and arrow keys scroll it.
  const list = doc.createElement("ul");
  list.className = "molbio-graph-warnings-list";
  list.setAttribute("tabindex", "0");
  list.setAttribute("aria-label", "Warnings");
  details.append(summary, list);

  // The live region sits outside <details>: content inside a closed
  // disclosure is not rendered, so screen readers would skip it.
  const live = doc.createElement("span");
  live.className = "molbio-sr-only";
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");
  live.setAttribute("aria-atomic", "true");

  wrap.append(details, live);
  parent.appendChild(wrap);

  let rendered: readonly string[] | null = null;
  let announcedCount = -1;

  const sameList = (next: readonly string[]): boolean => {
    if (!rendered) return false;
    if (rendered === next) return true;
    if (rendered.length !== next.length) return false;
    for (let i = 0; i < next.length; i += 1) {
      if (rendered[i] !== next[i]) return false;
    }
    return true;
  };

  const renderList = (warnings: readonly string[]): void => {
    list.replaceChildren();
    const shown = Math.min(warnings.length, maxItems);
    for (let i = 0; i < shown; i += 1) {
      const item = doc.createElement("li");
      item.className = "molbio-graph-warnings-item";
      item.textContent = warnings[i];
      list.appendChild(item);
    }
    const rest = warnings.length - shown;
    if (rest > 0) {
      const more = doc.createElement("li");
      more.className = "molbio-graph-warnings-more";
      more.textContent = `${rest.toLocaleString()} more`;
      list.appendChild(more);
    }
  };

  return {
    el: wrap,
    details,
    update(warnings: readonly string[]): void {
      const count = warnings.length;
      wrap.hidden = count === 0;
      if (count === 0) details.open = false;
      summaryText.textContent = summaryLabel(count);
      if (count !== announcedCount) {
        announcedCount = count;
        live.textContent = count > 0 ? announceText(count) : "";
      }
      if (sameList(warnings)) return;
      rendered = [...warnings];
      renderList(rendered);
    },
    isOpen(): boolean {
      return details.open;
    },
    setOpen(open: boolean): void {
      details.open = open;
    },
    destroy(): void {
      wrap.remove();
      rendered = null;
    },
  };
}
