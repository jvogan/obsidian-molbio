/**
 * Shared markup and keyboard wiring for the Freezer map and Plate map grids.
 *
 * Each modal fills its own cells; this module draws the column numbers and
 * row letters around them, gives the grid one roving tab stop with arrow-key
 * movement, and keeps a one-line readout under the grid that names the
 * hovered or focused position. The readout carries the full item name, so
 * cells need no tooltip chrome.
 */

export interface WellGridFrame {
  grid: HTMLElement;
  /** Appends one row: its letter header, then a container the caller fills with gridcells. */
  addRow(rowIndex: number): HTMLElement;
}

export function rowLetter(rowIndex: number): string {
  return String.fromCharCode(65 + rowIndex);
}

/**
 * Build an ARIA grid shell. Rows use `display: contents` in CSS, so every
 * header and cell lands on the parent CSS grid while screen readers still
 * read rows, column headers, and row headers.
 */
export function createWellGrid(
  parent: HTMLElement,
  opts: { cls: string; columns: number; ariaLabel: string },
): WellGridFrame {
  const grid = parent.createDiv({ cls: `molbio-wellmap-grid ${opts.cls}` });
  grid.setAttribute("role", "grid");
  grid.setAttribute("aria-label", opts.ariaLabel);
  grid.dataset.columns = String(opts.columns);
  grid.style.setProperty("--molbio-well-columns", String(opts.columns));

  const head = grid.createDiv({ cls: "molbio-wellmap-grid-row", attr: { role: "row" } });
  head.createDiv({ cls: "molbio-wellmap-grid-corner", attr: { "aria-hidden": "true" } });
  for (let col = 1; col <= opts.columns; col++) {
    head.createDiv({ cls: "molbio-wellmap-grid-col-head", text: String(col), attr: { role: "columnheader" } });
  }

  return {
    grid,
    addRow(rowIndex: number): HTMLElement {
      const row = grid.createDiv({ cls: "molbio-wellmap-grid-row", attr: { role: "row" } });
      row.createDiv({ cls: "molbio-wellmap-grid-row-head", text: rowLetter(rowIndex), attr: { role: "rowheader" } });
      return row;
    },
  };
}

/** One legend entry; `swatch` is the modifier class the matching cells carry. */
export interface WellLegendEntry {
  swatch: "is-filled" | "is-empty" | "has-conflict";
  label: string;
}

export function renderWellLegend(parent: HTMLElement, entries: readonly WellLegendEntry[]): HTMLElement {
  // The cells already say "empty" or name their item to screen readers, so
  // the colour key is visual only.
  const legend = parent.createDiv({ cls: "molbio-wellmap-legend", attr: { "aria-hidden": "true" } });
  for (const entry of entries) {
    const item = legend.createSpan({ cls: "molbio-wellmap-legend-item" });
    item.createSpan({ cls: `molbio-wellmap-legend-swatch ${entry.swatch}` });
    item.createSpan({ text: entry.label });
  }
  return legend;
}

function formatDetail(detail: string): string {
  return detail.replace(": ", " · ").replace(/ \| /g, " · ");
}

/**
 * Give the grid one tab stop and move it with the arrow keys, Home, and End
 * (Ctrl/Cmd + Home/End jump to the first or last position). Hovering or
 * focusing a cell writes its detail into `readout`; leaving the grid restores
 * the focused cell's detail, or `idleText` when focus is elsewhere.
 */
export function wireWellGrid(
  grid: HTMLElement,
  readout: HTMLElement,
  detailOf: (cell: HTMLElement) => string,
  idleText: string,
): void {
  const cells = Array.from(grid.querySelectorAll<HTMLElement>('[role="gridcell"]'));
  const columns = Math.max(1, Number(grid.dataset.columns) || 1);
  // The readout sits inside the modal's polite live region; hide it from
  // assistive tech so hovering does not queue announcements. Focused cells
  // announce their own content.
  readout.setAttribute("aria-hidden", "true");
  readout.setText(idleText);
  if (!cells.length) return;

  const start = cells.find((cell) => cell.classList.contains("is-filled")) ?? cells[0];
  for (const cell of cells) cell.tabIndex = cell === start ? 0 : -1;

  // Duck-typed rather than `instanceof HTMLElement`, which fails for nodes
  // that belong to a popout window.
  const cellFrom = (target: EventTarget | null): HTMLElement | null =>
    (target as Element | null)?.closest?.<HTMLElement>('[role="gridcell"]') ?? null;
  const show = (cell: HTMLElement | null): void => {
    readout.setText(cell ? formatDetail(detailOf(cell)) : idleText);
    readout.toggleClass("is-idle", !cell);
  };
  const focusedCell = (): HTMLElement | null => {
    const active = grid.ownerDocument.activeElement;
    return active && grid.contains(active) ? cellFrom(active) : null;
  };
  readout.toggleClass("is-idle", true);

  grid.addEventListener("keydown", (event) => {
    const current = cellFrom(event.target);
    if (!current) return;
    const index = cells.indexOf(current);
    if (index < 0) return;
    const rowStart = index - (index % columns);
    const jump = event.ctrlKey || event.metaKey;
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = index % columns < columns - 1 ? index + 1 : index; break;
      case "ArrowLeft": next = index % columns > 0 ? index - 1 : index; break;
      case "ArrowDown": next = index + columns < cells.length ? index + columns : index; break;
      case "ArrowUp": next = index - columns >= 0 ? index - columns : index; break;
      case "Home": next = jump ? 0 : rowStart; break;
      case "End": next = jump ? cells.length - 1 : Math.min(cells.length - 1, rowStart + columns - 1); break;
      default: return;
    }
    event.preventDefault();
    const target = cells[next];
    if (target === current) return;
    current.tabIndex = -1;
    target.tabIndex = 0;
    target.focus();
  });
  grid.addEventListener("focusin", (event) => show(cellFrom(event.target)));
  grid.addEventListener("focusout", (event) => {
    const next = event.relatedTarget as Node | null;
    if (!next || !grid.contains(next)) show(null);
  });
  grid.addEventListener("pointerover", (event) => {
    const cell = cellFrom(event.target);
    if (cell) show(cell);
  });
  grid.addEventListener("pointerleave", () => show(focusedCell()));
}
