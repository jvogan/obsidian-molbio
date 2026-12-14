/**
 * Pure rendering-budget helpers shared by the interactive MSA modal, saved
 * reports, and the Molecular Workbench's optional coordinate overview.
 *
 * Alignment computation remains exact and export/copy actions always operate
 * on the complete result. These helpers only bound how many character cells
 * are mounted in the DOM at once.
 */

export const MSA_MODAL_DOM_CELL_BUDGET = 60_000;
export const MSA_SAVED_REPORT_DOM_CELL_BUDGET = 48_000;
export const WORKBENCH_MSA_DOM_CELL_BUDGET = 120_000;

export interface MsaColumnPage {
  start: number;
  end: number;
  columnsPerPage: number;
  pageIndex: number;
  pageCount: number;
  estimatedCells: number;
}

export function estimateMsaDomCells(rowCount: number, columnCount: number): number {
  const rows = Math.max(0, Math.floor(Number.isFinite(rowCount) ? rowCount : 0));
  const columns = Math.max(0, Math.floor(Number.isFinite(columnCount) ? columnCount : 0));
  return rows * columns;
}

/**
 * Return a chunk-aligned, bounded column window.
 *
 * `rowCount` includes consensus/conservation/translation rows that emit one
 * element per column. At least one chunk is shown so the viewer never degrades
 * to an empty report, even when a single unusually wide row exceeds budget.
 */
export function computeMsaColumnPage(
  rowCount: number,
  totalColumns: number,
  requestedStart: number,
  cellBudget: number,
  chunkSize: number,
): MsaColumnPage {
  const total = Math.max(0, Math.floor(Number.isFinite(totalColumns) ? totalColumns : 0));
  const rows = Math.max(1, Math.floor(Number.isFinite(rowCount) ? rowCount : 1));
  const chunk = Math.max(1, Math.floor(Number.isFinite(chunkSize) ? chunkSize : 1));
  const budget = Math.max(rows, Math.floor(Number.isFinite(cellBudget) ? cellBudget : rows));
  const rawColumns = Math.max(1, Math.floor(budget / rows));
  const columnsPerPage = Math.max(
    chunk,
    Math.floor(rawColumns / chunk) * chunk,
  );
  const pageCount = Math.max(1, Math.ceil(total / columnsPerPage));
  const requested = Math.max(0, Math.floor(Number.isFinite(requestedStart) ? requestedStart : 0));
  const pageIndex = Math.max(0, Math.min(pageCount - 1, Math.floor(requested / columnsPerPage)));
  const start = pageIndex * columnsPerPage;
  const end = Math.min(total, start + columnsPerPage);

  return {
    start,
    end,
    columnsPerPage,
    pageIndex,
    pageCount,
    estimatedCells: estimateMsaDomCells(rows, Math.max(0, end - start)),
  };
}

export function workbenchMsaOverviewWithinBudget(
  rowCount: number,
  columnCount: number,
  cellBudget: number = WORKBENCH_MSA_DOM_CELL_BUDGET,
): boolean {
  return estimateMsaDomCells(rowCount, columnCount) <= Math.max(1, cellBudget);
}
