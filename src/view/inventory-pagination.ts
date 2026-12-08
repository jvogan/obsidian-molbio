/**
 * Pure bounded pagination for Inventory's semantic table.
 *
 * Keeping the slice logic outside the modal makes the 1k/5k/10k behavior
 * directly measurable without constructing thousands of DOM nodes.
 */
export const DEFAULT_INVENTORY_PAGE_SIZE = 200;
export const MIN_INVENTORY_PAGE_SIZE = 100;
export const MAX_INVENTORY_PAGE_SIZE = 250;

export interface InventoryPage<T> {
  rows: T[];
  page: number;
  pageSize: number;
  totalRows: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
  hasPrevious: boolean;
  hasNext: boolean;
}

export interface InventoryPaginationFocusTarget {
  readonly isConnected: boolean;
  focus(options?: FocusOptions): void;
}

export type InventoryPaginationFrameScheduler = (callback: FrameRequestCallback) => number;
export type InventoryPaginationFrameCanceller = (handle: number) => void;

export function paginateInventoryRows<T>(
  rows: readonly T[],
  requestedPage: number,
  requestedPageSize = DEFAULT_INVENTORY_PAGE_SIZE,
): InventoryPage<T> {
  const pageSize = normalizeInventoryPageSize(requestedPageSize);
  const totalRows = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
  const numericPage = Number.isSafeInteger(requestedPage) ? requestedPage : 1;
  const page = Math.min(totalPages, Math.max(1, numericPage));
  const startIndex = totalRows === 0 ? 0 : (page - 1) * pageSize;
  const endIndex = totalRows === 0 ? 0 : Math.min(totalRows, startIndex + pageSize);
  return {
    rows: rows.slice(startIndex, endIndex),
    page,
    pageSize,
    totalRows,
    totalPages,
    startIndex,
    endIndex,
    hasPrevious: page > 1,
    hasNext: page < totalPages,
  };
}

export function normalizeInventoryPageSize(value: number): number {
  if (!Number.isSafeInteger(value)) return DEFAULT_INVENTORY_PAGE_SIZE;
  return Math.min(MAX_INVENTORY_PAGE_SIZE, Math.max(MIN_INVENTORY_PAGE_SIZE, value));
}

/**
 * Hand keyboard focus to the replacement pagination controls after the
 * browser has finished default focus restoration for the removed click
 * target. Two animation frames are deliberate: persistent Obsidian pages can
 * perform their own post-render focus reconciliation on the first frame.
 */
export function scheduleInventoryPaginationFocus(
  target: InventoryPaginationFocusTarget,
  isCurrentRender: () => boolean,
  scheduleFrame: InventoryPaginationFrameScheduler = requestAnimationFrame,
  cancelFrame: InventoryPaginationFrameCanceller = cancelAnimationFrame,
): () => void {
  let cancelled = false;
  let frameHandle: number | null = scheduleFrame(() => {
    frameHandle = null;
    if (cancelled || !isCurrentRender()) return;
    frameHandle = scheduleFrame(() => {
      frameHandle = null;
      if (cancelled || !isCurrentRender() || !target.isConnected) return;
      target.focus({ preventScroll: true });
    });
  });

  return () => {
    cancelled = true;
    if (frameHandle != null) cancelFrame(frameHandle);
    frameHandle = null;
  };
}
