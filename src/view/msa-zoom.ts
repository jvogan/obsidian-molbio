/** Fixed is a zero-based column boundary (the right boundary is exclusive). */
export type MsaZoomEdge = { edge: "left" | "right"; fixed: number };
export interface MsaZoomOverview extends HTMLElement {
  beginWindowResize?: (anchor: MsaZoomEdge) => (widthRatio: number) => void;
}

/** Per-view zoom. Keep the user's configured MSA font size as the reset point. */
export function createMsaZoom(
  host: HTMLElement, viewport: HTMLElement, baseSize: number,
  apply: (scale: number, pointerX?: number, anchor?: MsaZoomEdge) => void,
  overview?: MsaZoomOverview,
) {
  const steps = [65, 80, 90, 100, 110, 125, 150, 175, 200];
  const initial = steps.indexOf(100);
  let index = initial;
  const controls = host.createDiv({ cls: "molbio-msa-zoom", attr: { role: "group", "aria-label": "Alignment zoom" } });
  const button = (text: string, label: string) => controls.createEl("button", {
    text, attr: { type: "button", "aria-label": label, title: label },
  });
  const out = button("−", "Zoom out (−)");
  const reset = button("100%", "Reset zoom (0)");
  const plus = button("+", "Zoom in (+)");
  const valid = (i: number) => {
    const px = baseSize * steps[i] / 100;
    return px >= 8 && px <= 26;
  };
  const update = () => {
    out.disabled = !valid(index - 1);
    plus.disabled = !valid(index + 1);
    reset.textContent = steps[index] + "%";
    reset.setAttribute("aria-label", "Reset zoom (0), currently " + reset.textContent);
  };
  const change = (next: number, x?: number, anchor?: MsaZoomEdge) => {
    if (next === index || !valid(next)) return;
    index = next;
    update();
    apply(steps[index] / 100, x, anchor);
  };
  out.addEventListener("click", () => change(index - 1));
  reset.addEventListener("click", () => change(initial));
  plus.addEventListener("click", () => change(index + 1));
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    if (overview?.classList.contains("is-dragging") || !["+", "=", "-", "0"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    change(event.key === "0" ? initial : index + (event.key === "-" ? -1 : 1));
  };
  // Chromium sends Ctrl+wheel for trackpad pinch. The miniature also accepts
  // vertical wheel zoom, leaving horizontal and Shift scrolling to navigation.
  const bindWheel = (target: HTMLElement, miniature: boolean) => {
    let accumulated = 0, last = -Infinity;
    target.addEventListener("wheel", event => {
      if (!event.deltaY || event.defaultPrevented || event.metaKey || event.altKey) return;
      if (!event.ctrlKey && (!miniature || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY))) return;
      if (overview?.classList.contains("is-dragging")) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.timeStamp - last > 250 || event.deltaY * accumulated < 0) accumulated = 0;
      last = event.timeStamp;
      accumulated += event.deltaY * (event.deltaMode === 0 ? 1 : 40);
      if (Math.abs(accumulated) < (event.ctrlKey ? 8 : 40)) return;
      // The overview spans the entire alignment. Its screen X is unrelated
      // to the corresponding X in the detail view. Stay on the current region.
      change(index - Math.sign(accumulated), miniature ? undefined : event.clientX);
      accumulated = 0;
    }, { passive: false });
  };
  viewport.addEventListener("keydown", onKey);
  bindWheel(viewport, false);
  if (overview) {
    overview.addEventListener("keydown", onKey);
    // A wider window corresponds to smaller letters. Always calculate from
    // the initial zoom, so repeats and reversals cannot accumulate rounding.
    overview.beginWindowResize = anchor => {
      const start = index;
      return widthRatio => {
        const requested = steps[start] / Math.max(0.1, widthRatio);
        const nearest = steps.reduce((best, value, i) =>
          valid(i) && Math.abs(value - requested) < Math.abs(steps[best] - requested) ? i : best, start);
        change(nearest, undefined, anchor);
      };
    };
    const plot = overview.querySelector<HTMLElement>(".molbio-msa-overview-plot") ?? overview;
    for (const edge of ["left", "right"]) {
      const grip = overview.ownerDocument.createElement("span");
      grip.className = "molbio-msa-overview-grip";
      grip.dataset.msaEdge = edge;
      grip.setAttribute("aria-hidden", "true");
      grip.title = "Drag inward to zoom in or outward to zoom out";
      plot.appendChild(grip);
    }
    const tip = "Drag an edge to zoom, or use +, − and 0. Scroll vertically or pinch to zoom. Scroll horizontally or Shift-scroll to pan.";
    overview.setAttribute("aria-description", (overview.getAttribute("aria-description") || "") + " " + tip);
    overview.setAttribute("aria-keyshortcuts", "+ - 0");
    const tracks = overview.querySelectorAll<HTMLElement>(".molbio-msa-overview-plot, .molbio-msa-overview-axis");
    for (const track of tracks.length ? Array.from(tracks) : [overview]) {
      track.title = tip;
      bindWheel(track, true);
    }
  }
  update();
  return (size: number) => {
    baseSize = size;
    if (!valid(index)) index = initial;
    update();
    return steps[index] / 100;
  };
}
