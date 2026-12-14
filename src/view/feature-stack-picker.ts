import { colorVarForType } from "../plasmid/colors";
import { resolveFeatureShape } from "../plasmid/feature-shapes";
import { formatFeatureTypeLabel } from "../plasmid/feature-types";
import { featureStackAriaLabel, type FeatureStackMember } from "../plasmid/feature-stack";

export interface FeatureStackPickerAction {
  id: string;
  label: string;
  title?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export interface FeatureStackPickerOptions {
  items: FeatureStackMember[];
  selectedId?: string | null;
  title?: string;
  anchor?: HTMLElement | { x: number; y: number } | null;
  container?: HTMLElement | null;
  onSelect: (item: FeatureStackMember) => void;
  getActions?: (item: FeatureStackMember) => FeatureStackPickerAction[];
  onClose?: () => void;
}

export interface FeatureStackPickerHandle {
  el: HTMLElement;
  close: () => void;
}

let featureStackActionDescriptionId = 0;

function anchorPoint(anchor: FeatureStackPickerOptions["anchor"]): { x: number; y: number } {
  if (anchor instanceof HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    return { x: rect.left, y: rect.bottom + 6 };
  }
  if (anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y)) {
    return { x: anchor.x, y: anchor.y };
  }
  return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 3) };
}

/**
 * Read iOS safe-area insets so the picker never
 * lands underneath a notch or home-indicator bezel.
 *
 * We resolve `env(safe-area-inset-*)` by setting it on a throwaway probe
 * element's padding and reading the computed value back. The probe is
 * sized to zero and never inserted into the visible layout. On desktop
 * the env() values resolve to 0px, so the clamp degrades cleanly.
 */
function readSafeAreaInsets(doc: Document): { top: number; bottom: number } {
  try {
    const probe = doc.createElement("div");
    probe.style.cssText = [
      "position:absolute",
      "visibility:hidden",
      "pointer-events:none",
      "padding-top:env(safe-area-inset-top, 0px)",
      "padding-bottom:env(safe-area-inset-bottom, 0px)",
    ].join(";");
    doc.body.appendChild(probe);
    const cs = doc.defaultView?.getComputedStyle(probe);
    const top = cs ? parseFloat(cs.paddingTop) || 0 : 0;
    const bottom = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
    probe.remove();
    return { top, bottom };
  } catch {
    return { top: 0, bottom: 0 };
  }
}

function clampPickerToViewport(
  el: HTMLElement,
  point: { x: number; y: number },
  container?: HTMLElement | null,
): void {
  const margin = 10;
  const doc = el.ownerDocument ?? document;
  // Account for iOS notch / home-indicator. Picker is `position:
  // fixed`, so we shift the effective top/bottom bounds inward by the
  // resolved env() values.
  const insets = readSafeAreaInsets(doc);
  const bounds = container instanceof HTMLElement
    ? container.getBoundingClientRect()
    : {
        left: 0,
        top: 0 + insets.top,
        right: window.innerWidth,
        bottom: window.innerHeight - insets.bottom,
        width: window.innerWidth,
        height: window.innerHeight - insets.top - insets.bottom,
      };
  const maxWidth = Math.max(120, Math.min(360, bounds.width - margin * 2));
  const maxHeight = Math.max(160, Math.min(520, bounds.height - margin * 2));
  el.style.width = `${maxWidth}px`;
  el.style.maxWidth = `${maxWidth}px`;
  el.style.maxHeight = `${maxHeight}px`;
  el.style.left = `${Math.max(margin, point.x)}px`;
  el.style.top = `${Math.max(margin + (container ? 0 : insets.top), point.y)}px`;
  requestAnimationFrame(() => {
    const rect = el.getBoundingClientRect();
    const minLeft = bounds.left + margin;
    const minTop = bounds.top + margin;
    const maxLeft = Math.max(minLeft, bounds.right - rect.width - margin);
    const maxTop = Math.max(minTop, bounds.bottom - rect.height - margin);
    const nextLeft = Math.min(Math.max(minLeft, rect.left), maxLeft);
    const nextTop = Math.min(Math.max(minTop, rect.top), maxTop);
    el.style.left = `${nextLeft}px`;
    el.style.top = `${nextTop}px`;
  });
}

function strandLabel(strand: number): string {
  if (strand === 1) return "Forward";
  if (strand === -1) return "Reverse";
  return "Unstranded";
}

function shapeGlyph(shape: string): string {
  switch (shape) {
    case "arrow": return "→";
    case "promoter": return "P";
    case "terminator": return "T";
    case "primer": return "↦";
    case "origin": return "ori";
    default: return "▰";
  }
}

function compactActionLabel(label: string): string {
  switch (label) {
    case "Edit": return "✎";
    case "Copy Seq": return "Seq";
    case "Translate": return "AA";
    case "Primer": return "Pr";
    case "Color": return "●";
    case "Reverse": return "↔";
    case "Delete": return "Del";
    default: return label;
  }
}

let activeStackPickerClose: (() => void) | null = null;

export function openFeatureStackPicker(options: FeatureStackPickerOptions): FeatureStackPickerHandle {
  const doc = options.container?.ownerDocument ?? document;
  activeStackPickerClose?.();
  doc.querySelectorAll(".molbio-feature-stack-picker").forEach((el) => el.remove());

  const host = doc.body;
  const opener = options.anchor instanceof HTMLElement
    ? options.anchor
    : options.anchor instanceof Element && typeof (options.anchor as unknown as { focus?: unknown }).focus === "function"
      ? (options.anchor as unknown as HTMLElement)
      : doc.activeElement instanceof HTMLElement
        ? doc.activeElement
        : doc.activeElement instanceof Element && typeof (doc.activeElement as unknown as { focus?: unknown }).focus === "function"
          ? (doc.activeElement as unknown as HTMLElement)
          : null;
  const picker = doc.createElement("div");
  picker.className = "molbio-feature-stack-picker";
  picker.setAttribute("role", "dialog");
  picker.setAttribute("aria-modal", "false");
  picker.setAttribute("aria-label", options.title ?? featureStackAriaLabel(options.items));
  picker.tabIndex = -1;

  const header = picker.createDiv({ cls: "molbio-feature-stack-picker-header" });
  header.createEl("strong", { text: options.title ?? "Overlapping Features" });
  header.createEl("span", {
    cls: "molbio-feature-stack-picker-count",
    text: `${options.items.length} features`,
  });

  const list = picker.createDiv({ cls: "molbio-feature-stack-list" });
  list.setAttribute("role", "listbox");
  const rowButtons: HTMLButtonElement[] = [];
  let closed = false;

  const close = (restoreFocus = true): void => {
    if (closed) return;
    closed = true;
    if (activeStackPickerClose === closeWithoutFocus) activeStackPickerClose = null;
    picker.remove();
    doc.removeEventListener("pointerdown", onDocPointerDown, true);
    doc.removeEventListener("keydown", onDocKeyDown, true);
    options.onClose?.();
    if (restoreFocus && opener?.isConnected) {
      requestAnimationFrame(() => {
        if (!opener.isConnected) return;
        const active = doc.activeElement;
        if (active && active !== doc.body && active !== doc.documentElement && active !== opener) return;
        opener.focus({ preventScroll: true });
      });
    }
  };
  const closeWithoutFocus = (): void => close(false);
  activeStackPickerClose = closeWithoutFocus;

  const setSelected = (targetRow: HTMLButtonElement): void => {
    for (const r of rowButtons) {
      r.setAttribute("aria-selected", r === targetRow ? "true" : "false");
    }
  };

  const focusRow = (idx: number): void => {
    const next = rowButtons[((idx % rowButtons.length) + rowButtons.length) % rowButtons.length];
    if (next) {
      setSelected(next);
      next.focus({ preventScroll: true });
    }
  };

  for (const item of options.items) {
    const feature = item.feature;
    const shape = item.shape ?? resolveFeatureShape(feature);
    const row = doc.createElement("button");
    row.type = "button";
    row.className = "molbio-feature-stack-row";
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", item.id === options.selectedId ? "true" : "false");
    row.setAttribute(
      "aria-label",
      `${feature.name}, ${formatFeatureTypeLabel(feature.type)}, ${feature.start} to ${feature.end}, ${strandLabel(feature.strand)}`,
    );
    row.dataset.featureId = item.id;

    const swatch = row.createSpan({ cls: "molbio-feature-stack-swatch", text: shapeGlyph(shape) });
    swatch.style.background = item.color ?? feature.color ?? `var(${colorVarForType(feature.type)})`;

    const textStack = row.createSpan({ cls: "molbio-feature-stack-text" });
    textStack.createSpan({
      cls: "molbio-feature-stack-name",
      text: feature.name,
    });
    const metaText = `${formatFeatureTypeLabel(feature.type)} · ${feature.start.toLocaleString()}..${feature.end.toLocaleString()} · ${strandLabel(feature.strand)}`;
    textStack.createSpan({
      cls: "molbio-feature-stack-meta",
      text: metaText,
    });

    row.addEventListener("click", () => {
      options.onSelect(item);
      close();
    });
    row.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowDown" || ev.key === "ArrowRight") {
        ev.preventDefault();
        focusRow(rowButtons.indexOf(row) + 1);
      } else if (ev.key === "ArrowUp" || ev.key === "ArrowLeft") {
        ev.preventDefault();
        focusRow(rowButtons.indexOf(row) - 1);
      } else if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        options.onSelect(item);
        close();
      }
    });

    const itemWrapper = doc.createElement("div");
    itemWrapper.className = "molbio-feature-stack-item";
    itemWrapper.appendChild(row);
    rowButtons.push(row);

    const actions = options.getActions?.(item).filter(Boolean) ?? [];
    if (actions.length > 0) {
      const actionRow = doc.createElement("div");
      actionRow.className = "molbio-feature-stack-actions";
      for (const action of actions) {
        const actionBtn = doc.createElement("button");
        actionBtn.type = "button";
        actionBtn.className = "molbio-feature-stack-action";
        if (action.danger) actionBtn.classList.add("is-danger");
        actionBtn.textContent = compactActionLabel(action.label);
        actionBtn.setAttribute("aria-label", action.label);
        if (action.title) {
          const desc = actionRow.createSpan({
            cls: "molbio-sr-only molbio-feature-stack-action-desc",
            text: action.title,
          });
          desc.id = `molbio-feature-stack-action-desc-${++featureStackActionDescriptionId}`;
          actionBtn.setAttribute("aria-describedby", desc.id);
        }
        if (action.disabled) {
          actionBtn.setAttribute("aria-disabled", "true");
        }
        actionBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (action.disabled) return;
          action.onClick();
          close();
        });
        actionRow.appendChild(actionBtn);
      }
      itemWrapper.appendChild(actionRow);
    }
    list.appendChild(itemWrapper);
  }

  function onDocPointerDown(ev: PointerEvent): void {
    if (picker.contains(ev.target as Node)) return;
    close(false);
  }

  function onDocKeyDown(ev: KeyboardEvent): void {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close(true);
    }
  }

  picker.addEventListener("focusout", (ev) => {
    const next = ev.relatedTarget as Node | null;
    if (next && picker.contains(next)) return;
    if (next) close(false);
  });

  host.appendChild(picker);
  clampPickerToViewport(picker, anchorPoint(options.anchor), options.container);
  doc.addEventListener("pointerdown", onDocPointerDown, true);
  doc.addEventListener("keydown", onDocKeyDown, true);
  requestAnimationFrame(() => {
    if (closed || !picker.isConnected) return;
    const selected = rowButtons.find((row) => row.dataset.featureId === options.selectedId);
    (selected ?? rowButtons[0] ?? picker).focus({ preventScroll: true });
  });

  return { el: picker, close: () => close(true) };
}
