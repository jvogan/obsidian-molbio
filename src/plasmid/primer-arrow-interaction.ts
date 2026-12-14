/**
 * Library primer arrows on the circular and linear maps: a click, Enter or
 * Space selects the primer's binding range, and hover or focus shows its
 * name, strand, range and Tm in the map's hover card. No native SVG <title>:
 * the maps use their own cards.
 */
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";

export interface PrimerArrowInfo {
  primerName: string;
  /** 1-based first base; greater than `end` when the site spans the origin. */
  start: number;
  end: number;
  strand: 1 | -1;
  tm?: number;
}

/** The card's lines under the name: "Reverse primer · 4,559–4,578", then "Tm 58.2 °C". */
export function primerArrowDetail(info: PrimerArrowInfo): string[] {
  const lines = [`${info.strand > 0 ? "Forward" : "Reverse"} primer · ${info.start.toLocaleString("en-US")}–${info.end.toLocaleString("en-US")}`];
  if (info.tm !== undefined && Number.isFinite(info.tm) && info.tm > 0) lines.push(`Tm ${info.tm.toFixed(1)} °C`);
  return lines;
}

let nextCardId = 0;

/** The host's primer card, made on first use; it reuses the feature card's look. */
function primerHoverCard(host: HTMLElement): HTMLDivElement {
  const existing = host.querySelector<HTMLDivElement>(":scope > .molbio-map-primer-hover-card");
  if (existing) return existing;
  const card = host.ownerDocument.createElement("div");
  card.className = "molbio-map-feature-hover-card molbio-map-primer-hover-card";
  card.id = `molbio-map-primer-hover-card-${++nextCardId}`;
  card.setAttribute("role", "tooltip");
  card.hidden = true;
  host.appendChild(card);
  return card;
}

/** Show the card under `anchor`, or above it when the pane has no room below. */
function showPrimerHoverCard(card: HTMLDivElement, anchor: Element, info: PrimerArrowInfo): void {
  const doc = card.ownerDocument;
  const name = doc.createElement("strong");
  name.textContent = info.primerName;
  card.replaceChildren(name, ...primerArrowDetail(info).map((line) => {
    const detail = doc.createElement("span");
    detail.textContent = line;
    return detail;
  }));
  card.hidden = false;
  const parent = (card.offsetParent as HTMLElement | null) ?? card.parentElement;
  if (!parent) return;
  const box = parent.getBoundingClientRect();
  const mark = anchor.getBoundingClientRect();
  const gap = 6;
  const minLeft = parent.scrollLeft + 8;
  const maxLeft = Math.max(minLeft, parent.scrollLeft + parent.clientWidth - card.offsetWidth - 8);
  const left = Math.min(maxLeft, Math.max(minLeft, mark.left - box.left + parent.scrollLeft));
  const below = mark.bottom - box.top + parent.scrollTop + gap;
  const fitsBelow = mark.bottom + gap + card.offsetHeight <= box.top + parent.clientHeight;
  const top = fitsBelow ? below : Math.max(parent.scrollTop + 8, mark.top - box.top + parent.scrollTop - gap - card.offsetHeight);
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
}

/**
 * Make a drawn primer a button. `focusTarget` takes the keyboard stop and the
 * accessible name; every element in `pointerTargets` (the arrow and its
 * transparent hit area) answers hover and click. `anchor` places the card,
 * which lives in the map's own host element.
 */
export function wirePrimerArrow(
  svg: SVGSVGElement,
  info: PrimerArrowInfo,
  focusTarget: SVGElement,
  pointerTargets: readonly SVGElement[],
  anchor: SVGElement,
  onSelect: (startBp: number, endBp: number) => void,
): void {
  const label = [info.primerName, ...primerArrowDetail(info)].join(", ").replace(/ · /g, ", ");
  setSvgAccessibleLabel(focusTarget, label, svg);
  focusTarget.setAttribute("role", "button");
  focusTarget.setAttribute("tabindex", "0");
  focusTarget.setAttribute("focusable", "true");
  const select = () => onSelect(info.start, info.end);
  const show = () => {
    const host = svg.parentElement;
    if (!host || !anchor.isConnected) return;
    const card = primerHoverCard(host);
    showPrimerHoverCard(card, anchor, info);
    focusTarget.setAttribute("aria-describedby", card.id);
  };
  const hide = () => {
    focusTarget.removeAttribute("aria-describedby");
    const card = svg.parentElement?.querySelector<HTMLDivElement>(":scope > .molbio-map-primer-hover-card");
    if (card) card.hidden = true;
  };
  const targets = new Set<EventTarget>([focusTarget, ...pointerTargets]);
  for (const target of targets) {
    const el = target as SVGElement;
    el.classList.add("molbio-cursor-pointer");
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      select();
    });
    el.addEventListener("pointerenter", show);
    el.addEventListener("pointerleave", (event) => {
      if (!targets.has((event as PointerEvent).relatedTarget as EventTarget)) hide();
    });
  }
  focusTarget.addEventListener("focus", show);
  focusTarget.addEventListener("blur", hide);
  focusTarget.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    select();
  });
}
